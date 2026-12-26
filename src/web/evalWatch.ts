/**
 * 持续回归 v1：定时评测计划与回归告警。
 *
 * 设计边界：
 * - 计划只负责「按时触发一轮回归门评测（trigger='gate'）」，不自己执行命令——执行、基线与结论都在 EvalService；
 * - 本服务按最终 EvalRun 收口：pass 解决全部活跃告警；blocked 解决 run_failed 并 upsert regression；
 *   inconclusive 只解决 run_failed；运行器失败（failed / waitForRun 抛错）累加连续失败并 upsert run_failed，连续 5 次自动暂停。
 * - 同一计划同一时刻最多一轮由本服务管理的运行；同一工作区已有评测在跑时（EvalService 抛 409）不计数、不写库、下个 tick 重试。
 * - 全部状态落在 SQLite（eval_schedules / eval_alerts），服务重启后计划、告警与自动暂停状态都还在。
 * - 不调用模型、不新增依赖。
 */
import { v4 as uuid } from 'uuid';
import { WebStore } from './store';
import type { EvalScheduleRecord } from './store';
import { BadRequestError, ConflictError, NotFoundError } from './types';
import type {
  EvalAlert,
  EvalAlertKind,
  EvalAlertList,
  EvalAlertStatus,
  EvalGateVerdict,
  EvalRun,
  EvalRunSummary,
  EvalSchedule,
  EvalScheduleCreateInput,
  EvalScheduleList,
  EvalScheduleTriggerType,
  EvalScheduleUpdateInput,
} from './types';
import { nextCronAfter, normalizeIntervalMinutes, parseCron, validateCron } from './cron';

// ---------------------------------------------------------------- 常量

/** 连续基础设施失败达到该次数后自动暂停计划（与定时任务/夜航口径一致）。 */
export const EVAL_SCHEDULE_AUTO_PAUSE_AFTER = 5;
/** 巡检间隔默认 5 秒（与定时任务一致）。 */
export const EVAL_WATCH_DEFAULT_TICK_MS = 5000;
/** 计划名称最大长度。 */
export const EVAL_SCHEDULE_NAME_MAX = 80;
/** 告警/错误原因最大长度（含截断省略号）。 */
export const EVAL_WATCH_ERROR_MAX = 500;
/** 告警列表默认/最大条数。 */
export const EVAL_ALERT_DEFAULT_LIMIT = 50;
export const EVAL_ALERT_MAX_LIMIT = 100;

const ACTIVE_STATUSES: EvalAlertStatus[] = ['open', 'acknowledged'];

// ---------------------------------------------------------------- 最小评测服务接口（真实 EvalService 可直接传入）

export interface EvalWatchRunStartInput {
  workspaceId: string;
  trigger: 'gate';
}

export interface EvalWatchRunStartResult {
  runId: string;
  run: EvalRunSummary;
}

export interface EvalWatchEvalService {
  startRun(input: EvalWatchRunStartInput): Promise<EvalWatchRunStartResult>;
  waitForRun(runId: string): Promise<EvalRun>;
}

export interface EvalWatchOptions {
  /** 巡检间隔毫秒，默认 5000。 */
  tickMs?: number;
  /** 时钟注入（测试用），默认 Date.now。 */
  now?: () => number;
}

export interface EvalAlertListOptions {
  workspaceId?: string;
  /** 数字或数字字符串；缺省/NaN → 50，钳制 1..100。 */
  limit?: number | string | null;
  activeOnly?: boolean;
}

type EvalAlertStats = Pick<
  EvalAlert,
  'total' | 'passed' | 'failed' | 'error' | 'skipped' | 'regressions' | 'passRate' | 'baselineRunId'
>;

// ---------------------------------------------------------------- 纯辅助

function isPlainObject(value: unknown): value is Record<string, any> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function asObject(value: unknown): Record<string, any> {
  if (!isPlainObject(value)) throw new BadRequestError('请求体必须是对象');
  return value;
}

/** 截断并清理错误/原因文本（总长不超过 max，含省略号）。 */
function clipText(raw: unknown, max: number, fallback = ''): string {
  let s = typeof raw === 'string' ? raw : raw instanceof Error ? raw.message || raw.name : raw == null ? '' : String(raw);
  s = s.trim();
  if (!s) s = fallback;
  if (s.length <= max) return s;
  return s.slice(0, Math.max(0, max - 1)) + '…';
}

function errorText(err: unknown, fallback = '未知错误'): string {
  const raw =
    err instanceof Error ? err.message || err.name : typeof err === 'string' ? err : err == null ? '' : String(err);
  return clipText(raw, EVAL_WATCH_ERROR_MAX, fallback);
}

function isConflictError(err: unknown): boolean {
  if (err instanceof ConflictError) return true;
  const anyErr = err as any;
  return (
    !!anyErr &&
    typeof anyErr === 'object' &&
    (anyErr.status === 409 || anyErr.statusCode === 409 || anyErr.name === 'ConflictError')
  );
}

function isTriggerType(value: unknown): value is EvalScheduleTriggerType {
  return value === 'interval' || value === 'cron';
}

function defaultScheduleName(triggerType: EvalScheduleTriggerType, intervalMinutes: number | null, cronExpr: string | null): string {
  if (triggerType === 'interval') return `定时回归（每 ${intervalMinutes ?? 1} 分钟）`;
  return `定时回归（${cronExpr ?? ''}）`;
}

function pickAlertStats(run: EvalRunSummary): EvalAlertStats {
  return {
    total: Number(run.total) || 0,
    passed: Number(run.passed) || 0,
    failed: Number(run.failed) || 0,
    error: Number(run.error) || 0,
    skipped: Number(run.skipped) || 0,
    regressions: Number(run.regressions) || 0,
    passRate: typeof run.passRate === 'number' && Number.isFinite(run.passRate) ? run.passRate : null,
    baselineRunId: run.baselineRunId ?? null,
  };
}

function emptyAlertStats(): EvalAlertStats {
  return {
    total: 0,
    passed: 0,
    failed: 0,
    error: 0,
    skipped: 0,
    regressions: 0,
    passRate: null,
    baselineRunId: null,
  };
}

// ---------------------------------------------------------------- 服务

export class EvalWatchService {
  private readonly store: WebStore;
  private readonly evalService: EvalWatchEvalService;
  private readonly onChange: (workspaceId: string) => void;
  private readonly tickMs: number;
  private readonly nowFn: () => number;

  private timer: NodeJS.Timeout | null = null;
  private tickInFlight = false;
  /** 已成功启动且尚未收口的运行：scheduleId → runId。 */
  private readonly running = new Map<string, string>();
  /** 正在 await startRun 的计划（防止同一计划并发启动两轮）。 */
  private readonly starting = new Set<string>();

  constructor(
    store: WebStore,
    evalService: EvalWatchEvalService,
    onChange: (workspaceId: string) => void = () => {},
    opts: EvalWatchOptions = {}
  ) {
    this.store = store;
    this.evalService = evalService;
    this.onChange = typeof onChange === 'function' ? onChange : () => {};
    const tickMs = Number(opts?.tickMs);
    this.tickMs = Number.isFinite(tickMs) && tickMs > 0 ? Math.max(1, Math.floor(tickMs)) : EVAL_WATCH_DEFAULT_TICK_MS;
    this.nowFn = typeof opts?.now === 'function' ? opts.now : () => Date.now();
  }

  // ------------------------------------------------------------ 生命周期

  /**
   * autoStart=false 不装定时器（手动 tick() 仍可用）；true 时按 tickMs 定时巡检并立即触发一次（不阻塞调用方）。
   */
  start(autoStart = true): void {
    if (!autoStart) return;
    if (this.timer) return;
    this.timer = setInterval(() => {
      this.tick().catch(() => undefined);
    }, this.tickMs);
    this.timer.unref?.();
    this.tick().catch(() => undefined);
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private now(): number {
    const t = this.nowFn();
    return typeof t === 'number' && Number.isFinite(t) ? t : Date.now();
  }

  private notify(workspaceId: string): void {
    try {
      this.onChange(workspaceId);
    } catch {
      /* 广播失败不影响调度与持久化 */
    }
  }

  private enrich(rec: EvalScheduleRecord, workspaceName?: string | null): EvalSchedule {
    let name: string | null;
    if (workspaceName !== undefined) {
      name = workspaceName;
    } else {
      const ws = this.store.getWorkspaceRow(rec.workspaceId);
      name = ws ? ws.name : null;
    }
    return { ...rec, workspaceName: name ?? null, running: this.running.has(rec.id) };
  }

  // ------------------------------------------------------------ 计划 CRUD

  createSchedule(input: EvalScheduleCreateInput): EvalSchedule {
    const body = asObject(input);
    const now = this.now();

    const workspaceIdRaw = body.workspaceId;
    const workspaceId = typeof workspaceIdRaw === 'string' ? workspaceIdRaw.trim() : '';
    const ws = workspaceId ? this.store.getWorkspaceRow(workspaceId) : null;
    if (!ws) throw new NotFoundError('工作区不存在');

    if (!isTriggerType(body.triggerType)) {
      throw new BadRequestError('触发方式只能是 interval（固定间隔）或 cron');
    }
    const triggerType = body.triggerType;

    let enabled = true;
    if (body.enabled !== undefined && body.enabled !== null) {
      if (typeof body.enabled !== 'boolean') throw new BadRequestError('enabled 必须是布尔值');
      enabled = body.enabled;
    }

    let cronExpr: string | null = null;
    let intervalMinutes: number | null = null;
    let computedNext: number;
    if (triggerType === 'interval') {
      intervalMinutes = normalizeIntervalMinutes(body.intervalMinutes);
      computedNext = now + intervalMinutes * 60000;
    } else {
      const rawCron = typeof body.cronExpr === 'string' ? body.cronExpr : '';
      const parsed = validateCron(rawCron, now);
      cronExpr = parsed.expr;
      computedNext = parsed.nextRunAt;
    }

    let name: string;
    if (body.name === undefined || body.name === null) {
      name = defaultScheduleName(triggerType, intervalMinutes, cronExpr);
    } else if (typeof body.name !== 'string') {
      throw new BadRequestError('计划名称必须是字符串');
    } else {
      const trimmed = body.name.trim();
      name = trimmed || defaultScheduleName(triggerType, intervalMinutes, cronExpr);
      if (name.length > EVAL_SCHEDULE_NAME_MAX) {
        throw new BadRequestError(`计划名称不能超过 ${EVAL_SCHEDULE_NAME_MAX} 个字符`);
      }
    }

    const rec: EvalScheduleRecord = {
      id: `evsched-${uuid()}`,
      workspaceId: ws.id,
      name,
      triggerType,
      cronExpr,
      intervalMinutes,
      enabled,
      nextRunAt: enabled ? computedNext : null,
      lastRunAt: null,
      lastRunId: null,
      lastVerdict: null,
      lastError: null,
      consecutiveFailures: 0,
      autoPausedAt: null,
      createdAt: now,
      updatedAt: now,
    };
    this.store.insertEvalSchedule(rec);
    this.notify(rec.workspaceId);
    return this.enrich(rec, ws.name);
  }

  updateSchedule(id: string, patch: EvalScheduleUpdateInput): EvalSchedule {
    const scheduleId = typeof id === 'string' ? id.trim() : '';
    const cur = scheduleId ? this.store.getEvalScheduleRecord(scheduleId) : null;
    if (!cur) throw new NotFoundError('定时回归计划不存在');
    const body = asObject(patch);
    const now = this.now();

    const next: EvalScheduleRecord = { ...cur, updatedAt: now };

    // 名称：白名单字段；改为空串拒绝（与默认名区分，避免误清空）。
    let nameChanged = false;
    if (body.name !== undefined) {
      if (typeof body.name !== 'string') throw new BadRequestError('计划名称必须是字符串');
      const name = body.name.trim();
      if (!name) throw new BadRequestError('计划名称不能为空');
      if (name.length > EVAL_SCHEDULE_NAME_MAX) {
        throw new BadRequestError(`计划名称不能超过 ${EVAL_SCHEDULE_NAME_MAX} 个字符`);
      }
      if (name !== cur.name) {
        next.name = name;
        nameChanged = true;
      }
    }

    // 启停参数
    let enabledGiven: boolean | undefined;
    if (body.enabled !== undefined) {
      if (typeof body.enabled !== 'boolean') throw new BadRequestError('enabled 必须是布尔值');
      enabledGiven = body.enabled;
    }

    // 触发配置：仅白名单中的 triggerType / intervalMinutes / cronExpr 生效，其余字段忽略。
    let finalType: EvalScheduleTriggerType = cur.triggerType;
    if (body.triggerType !== undefined) {
      if (!isTriggerType(body.triggerType)) {
        throw new BadRequestError('触发方式只能是 interval（固定间隔）或 cron');
      }
      finalType = body.triggerType;
    }
    const triggerTouched =
      body.triggerType !== undefined || body.intervalMinutes !== undefined || body.cronExpr !== undefined;
    const enabling = enabledGiven === true && !cur.enabled;
    const needsCompute = triggerTouched || enabling;

    let computedNext: number | null = null;
    if (needsCompute) {
      if (finalType === 'interval') {
        if (body.intervalMinutes === undefined && cur.triggerType !== 'interval') {
          throw new BadRequestError('切换到固定间隔触发时必须提供 intervalMinutes');
        }
        const source = body.intervalMinutes !== undefined ? body.intervalMinutes : cur.intervalMinutes;
        const minutes = normalizeIntervalMinutes(source);
        next.triggerType = 'interval';
        next.intervalMinutes = minutes;
        next.cronExpr = null;
        computedNext = now + minutes * 60000;
      } else {
        if (body.cronExpr === undefined && cur.triggerType !== 'cron') {
          throw new BadRequestError('切换到 Cron 触发时必须提供 cronExpr');
        }
        const source = body.cronExpr !== undefined ? body.cronExpr : cur.cronExpr;
        if (typeof source !== 'string' || !source.trim()) {
          throw new BadRequestError('请填写 Cron 表达式（5 个字段：分 时 日 月 周）');
        }
        const parsed = validateCron(source, now);
        next.triggerType = 'cron';
        next.cronExpr = parsed.expr;
        next.intervalMinutes = null;
        computedNext = parsed.nextRunAt;
      }
    }

    if (enabledGiven === false) {
      // 显式手动停用：清掉自动暂停标记（连续失败计数保留，手动重新启用时一并清零）。
      next.enabled = false;
      next.nextRunAt = null;
      next.autoPausedAt = null;
    } else if (enabledGiven === true) {
      next.enabled = true;
      if (!cur.enabled) {
        // 手动重新启用：重置连续失败与自动暂停状态，从 now 重新排期。
        next.autoPausedAt = null;
        next.consecutiveFailures = 0;
        next.lastError = null;
        next.nextRunAt = computedNext;
      } else if (triggerTouched) {
        next.nextRunAt = computedNext;
      }
    } else if (triggerTouched && cur.enabled) {
      next.nextRunAt = computedNext;
    }

    this.store.updateEvalSchedule(next);
    if (nameChanged) this.store.updateEvalAlertScheduleName(next.id, next.name);
    this.notify(next.workspaceId);
    return this.enrich(next);
  }

  deleteSchedule(id: string): { ok: true } {
    const scheduleId = typeof id === 'string' ? id.trim() : '';
    const cur = scheduleId ? this.store.getEvalScheduleRecord(scheduleId) : null;
    if (!cur) throw new NotFoundError('定时回归计划不存在');
    const now = this.now();
    // 计划删除后仍可能有本服务管理的运行在收口：finalize 发现计划不存在只释放内存状态，不再写库。
    this.store.deleteEvalScheduleWithAlertCleanup(cur.id, now);
    this.notify(cur.workspaceId);
    return { ok: true };
  }

  /** 单个计划（实时附带 workspaceName 与 running）。 */
  getSchedule(id: string): EvalSchedule | null {
    const scheduleId = typeof id === 'string' ? id.trim() : '';
    if (!scheduleId) return null;
    const rec = this.store.getEvalScheduleRecord(scheduleId);
    if (!rec) return null;
    return this.enrich(rec);
  }

  /** 列表（可按工作区过滤）；按 nextRunAt 升序（未排期在后）、updatedAt 降序；join 工作区名，无 N+1。 */
  listSchedules(workspaceId?: string): EvalSchedule[] {
    const wsId = typeof workspaceId === 'string' && workspaceId.trim() ? workspaceId.trim() : undefined;
    return this.store.listEvalScheduleRecords(wsId).map((rec) => this.enrich(rec, rec.workspaceName));
  }

  // ------------------------------------------------------------ 调度：tick / runNow

  private computeNextRunAt(
    schedule: EvalScheduleRecord,
    now: number
  ): { ok: true; nextRunAt: number } | { ok: false; error: string } {
    try {
      if (schedule.triggerType === 'interval') {
        const minutes = normalizeIntervalMinutes(schedule.intervalMinutes);
        return { ok: true, nextRunAt: now + minutes * 60000 };
      }
      const expr = schedule.cronExpr;
      if (typeof expr !== 'string' || !expr.trim()) return { ok: false, error: '缺少 Cron 表达式' };
      const fields = parseCron(expr);
      const nextRunAt = nextCronAfter(fields, now);
      if (nextRunAt === null || !Number.isFinite(nextRunAt)) {
        return { ok: false, error: 'Cron 表达式在未来 5 年内没有可执行时间' };
      }
      return { ok: true, nextRunAt };
    } catch (err) {
      return { ok: false, error: errorText(err, '定时配置无效') };
    }
  }

  /**
   * 巡检一次：到点且启用的计划启动一轮回归门评测；返回本次成功触发的 scheduleId（按 nextRunAt 升序）。
   * 重入保护：上一次 tick 尚未结束时直接返回 []。
   */
  async tick(nowMs?: number): Promise<string[]> {
    if (this.tickInFlight) return [];
    this.tickInFlight = true;
    const triggered: string[] = [];
    try {
      const now = typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : this.now();
      const due = this.store.listDueEvalScheduleRecords(now);
      for (const dueRow of due) {
        const schedule = this.store.getEvalScheduleRecord(dueRow.id);
        if (!schedule || !schedule.enabled || schedule.nextRunAt === null || schedule.nextRunAt > now) continue;
        if (this.running.has(schedule.id) || this.starting.has(schedule.id)) continue;

        const next = this.computeNextRunAt(schedule, now);
        if (!next.ok) {
          // 配置已不可能再产生下一次触发：记为一次启动失败并停用（无运行、无告警）。
          this.recordStartFailure(schedule, next.error, now, null);
          continue;
        }

        let runId = '';
        this.starting.add(schedule.id);
        try {
          const res = await this.evalService.startRun({ workspaceId: schedule.workspaceId, trigger: 'gate' });
          runId = String(res?.runId ?? '');
          if (!runId) throw new Error('评测服务未返回运行 ID');
          this.running.set(schedule.id, runId);
        } catch (err) {
          if (isConflictError(err)) {
            // 同一工作区已有评测在跑：不计数、不写库、不广播，下个 tick 重试。
            continue;
          }
          const latest = this.store.getEvalScheduleRecord(schedule.id);
          if (!latest) continue;
          this.recordStartFailure(latest, errorText(err, '评测运行启动失败'), now, next.nextRunAt);
          continue;
        } finally {
          this.starting.delete(schedule.id);
        }

        const latest = this.store.getEvalScheduleRecord(schedule.id);
        if (!latest) {
          // 启动期间计划被删除：只在后台收口运行并释放 running，不再写计划/告警。
          void this.finalize(schedule.id, runId, schedule.workspaceId);
          continue;
        }
        const updated: EvalScheduleRecord = {
          ...latest,
          nextRunAt: latest.enabled ? next.nextRunAt : null,
          lastRunAt: now,
          lastRunId: runId,
          lastError: null,
          updatedAt: now,
        };
        this.store.updateEvalSchedule(updated);
        this.notify(updated.workspaceId);
        triggered.push(schedule.id);
        void this.finalize(schedule.id, runId, updated.workspaceId);
      }
    } catch {
      /* 巡检内部异常（如存储抖动）不得造成未处理拒绝；下个 tick 继续 */
    } finally {
      this.tickInFlight = false;
    }
    return triggered;
  }

  /** 启动失败收口：连续失败 +1；达上限自动暂停；不创建 run_failed 告警（没有 runId 可指）。 */
  private recordStartFailure(
    schedule: EvalScheduleRecord,
    message: string,
    now: number,
    nextRunAt: number | null
  ): EvalScheduleRecord {
    const failures = (Number(schedule.consecutiveFailures) || 0) + 1;
    const lastError = clipText(message, EVAL_WATCH_ERROR_MAX, '评测运行启动失败');
    const configBroken = nextRunAt === null;
    const disable = failures >= EVAL_SCHEDULE_AUTO_PAUSE_AFTER || configBroken;
    const updated: EvalScheduleRecord = {
      ...schedule,
      enabled: disable ? false : schedule.enabled,
      nextRunAt: disable ? null : nextRunAt,
      lastRunAt: now,
      lastError,
      consecutiveFailures: failures,
      autoPausedAt: disable ? now : schedule.autoPausedAt,
      updatedAt: now,
    };
    this.store.updateEvalSchedule(updated);
    this.notify(schedule.workspaceId);
    return updated;
  }

  /**
   * 手动立即运行一次（trigger 仍为 gate）：返回运行中摘要，不等待完成。
   * 到期计划被手动触发时把自动排期推到 now 之后，避免紧接着重复自动触发；disabled 计划 nextRunAt 保持 null。
   */
  async runNow(id: string): Promise<{ runId: string; run: EvalRunSummary }> {
    const scheduleId = typeof id === 'string' ? id.trim() : '';
    const cur = scheduleId ? this.store.getEvalScheduleRecord(scheduleId) : null;
    if (!cur) throw new NotFoundError('定时回归计划不存在');
    if (this.running.has(cur.id) || this.starting.has(cur.id)) {
      throw new ConflictError('该定时回归正在运行');
    }

    const now = this.now();
    this.starting.add(cur.id);
    let res: EvalWatchRunStartResult;
    try {
      res = await this.evalService.startRun({ workspaceId: cur.workspaceId, trigger: 'gate' });
    } finally {
      this.starting.delete(cur.id);
    }
    const runId = String(res?.runId ?? '');
    if (!runId) throw new Error('评测服务未返回运行 ID');

    const latest = this.store.getEvalScheduleRecord(cur.id);
    if (!latest) {
      // 启动期间计划被删除：运行仍会继续，但本服务不再有可写的计划/告警。
      return { runId, run: res.run };
    }

    this.running.set(latest.id, runId);
    let nextRunAt = latest.nextRunAt;
    if (!latest.enabled) {
      nextRunAt = null;
    } else if (nextRunAt !== null && nextRunAt <= now) {
      const computed = this.computeNextRunAt(latest, now);
      nextRunAt = computed.ok ? computed.nextRunAt : null;
    }
    const updated: EvalScheduleRecord = {
      ...latest,
      nextRunAt,
      lastRunAt: now,
      lastRunId: runId,
      lastError: null,
      updatedAt: now,
    };
    this.store.updateEvalSchedule(updated);
    this.notify(updated.workspaceId);
    void this.finalize(latest.id, runId, updated.workspaceId);
    return { runId, run: res.run };
  }

  // ------------------------------------------------------------ finalize：按最终结论写计划与告警

  private async finalize(scheduleId: string, runId: string, workspaceId: string): Promise<void> {
    let run: EvalRun | null = null;
    let waitError: string | null = null;
    try {
      const waited = await this.evalService.waitForRun(runId);
      run = waited ?? null;
    } catch (err) {
      waitError = errorText(err, '评测运行失败');
    }

    let changed = false;
    let targetWorkspace = workspaceId;
    try {
      const schedule = this.store.getEvalScheduleRecord(scheduleId);
      if (schedule) {
        targetWorkspace = schedule.workspaceId;
        changed = this.applyFinalOutcome(schedule, run, waitError, runId);
      }
    } catch {
      /* 收口写库异常不得造成未处理拒绝；running 在 finally 释放，下个 tick 不受影响 */
    } finally {
      if (this.running.get(scheduleId) === runId) this.running.delete(scheduleId);
      if (changed) this.notify(targetWorkspace);
    }
  }

  /** 写入最终结论；返回是否确有变更（计划仍存在时恒为 true）。 */
  private applyFinalOutcome(
    schedule: EvalScheduleRecord,
    run: EvalRun | null,
    waitError: string | null,
    fallbackRunId: string
  ): boolean {
    const now = this.now();
    const base: EvalScheduleRecord = { ...schedule, updatedAt: now };

    // 1) 等待异常 / 无结果：视作基础设施失败
    if (waitError !== null || !run) {
      const reason = clipText(waitError ?? '评测运行失败', EVAL_WATCH_ERROR_MAX, '评测运行失败');
      return this.commitRunFailure(base, {
        runId: run?.id || fallbackRunId,
        stats: run ? pickAlertStats(run) : emptyAlertStats(),
        reason,
        now,
      });
    }

    // 2) 运行器级失败：结论不可知；不 resolve regression，只 upsert run_failed
    if (run.status === 'failed') {
      const reason = clipText(
        typeof run.verdictReason === 'string' && run.verdictReason.trim() ? run.verdictReason : '评测运行失败',
        EVAL_WATCH_ERROR_MAX,
        '评测运行失败'
      );
      return this.commitRunFailure(base, {
        runId: run.id || fallbackRunId,
        stats: pickAlertStats(run),
        reason,
        now,
      });
    }

    // 3) 未收敛（waitForRun 返回了非终态）：不得当成通过，按基础设施失败收口
    if (run.status !== 'completed') {
      const reason = clipText(
        typeof run.verdictReason === 'string' && run.verdictReason.trim()
          ? run.verdictReason
          : '评测运行未正常结束',
        EVAL_WATCH_ERROR_MAX,
        '评测运行未正常结束'
      );
      return this.commitRunFailure(base, {
        runId: run.id || fallbackRunId,
        stats: pickAlertStats(run),
        reason,
        now,
      });
    }

    const completedRunId = run.id || fallbackRunId;

    // 4) completed + pass：全部活跃告警（regression / run_failed）恢复
    if (run.verdict === 'pass') {
      this.store.updateEvalSchedule({
        ...base,
        lastVerdict: 'pass',
        consecutiveFailures: 0,
        lastError: null,
      });
      this.resolveActiveAlerts(schedule, null, now, completedRunId);
      return true;
    }

    // 5) completed + blocked：先恢复 run_failed（异常已结束），再 upsert regression（不动已有 regression 的确认状态）
    if (run.verdict === 'blocked') {
      this.store.updateEvalSchedule({
        ...base,
        lastVerdict: 'blocked',
        consecutiveFailures: 0,
        lastError: null,
      });
      this.resolveActiveAlerts(schedule, ['run_failed'], now, completedRunId);
      const reason = clipText(
        typeof run.verdictReason === 'string' && run.verdictReason.trim() ? run.verdictReason : '回归门禁未通过',
        EVAL_WATCH_ERROR_MAX,
        '回归门禁未通过'
      );
      this.upsertAlert(schedule, 'regression', completedRunId, pickAlertStats(run), reason, now);
      return true;
    }

    // 6) completed + inconclusive（及未知结论）：只恢复 run_failed；不建 regression，不 resolve 既有 regression
    this.store.updateEvalSchedule({
      ...base,
      lastVerdict: 'inconclusive' as EvalGateVerdict,
      consecutiveFailures: 0,
      lastError: null,
    });
    this.resolveActiveAlerts(schedule, ['run_failed'], now, completedRunId);
    return true;
  }

  /** 运行器级失败的统一收口：累加连续失败、写 run_failed 告警、达上限自动暂停；保留 regression 告警。 */
  private commitRunFailure(
    base: EvalScheduleRecord,
    input: { runId: string; stats: EvalAlertStats; reason: string; now: number }
  ): boolean {
    const { runId, stats, reason, now } = input;
    const failures = (Number(base.consecutiveFailures) || 0) + 1;
    const autoPause = failures >= EVAL_SCHEDULE_AUTO_PAUSE_AFTER;
    this.store.updateEvalSchedule({
      ...base,
      lastError: reason,
      lastVerdict: 'inconclusive',
      consecutiveFailures: failures,
      enabled: autoPause ? false : base.enabled,
      nextRunAt: autoPause ? null : base.nextRunAt,
      autoPausedAt: autoPause ? now : base.autoPausedAt,
    });
    this.upsertAlert(base, 'run_failed', runId, stats, reason, now);
    return true;
  }

  /** 把某计划仍活跃的告警批量置 resolved（历史保留）。kinds=null 表示两种类型都处理。 */
  private resolveActiveAlerts(
    schedule: EvalScheduleRecord,
    kinds: EvalAlertKind[] | null,
    now: number,
    resolvedRunId: string | null
  ): number {
    const active = this.store.listActiveEvalAlertsForSchedule(schedule.id);
    let count = 0;
    for (const alert of active) {
      if (!ACTIVE_STATUSES.includes(alert.status)) continue;
      if (kinds && !kinds.includes(alert.kind)) continue;
      this.store.updateEvalAlert({
        ...alert,
        scheduleName: schedule.name,
        status: 'resolved',
        resolvedAt: now,
        resolvedRunId,
        updatedAt: now,
      });
      count += 1;
    }
    return count;
  }

  /** 同一计划同一类型同时只有一条活跃告警：存在则原地更新（保留 status/openedAt/acknowledgedAt），不存在则新建 open。 */
  private upsertAlert(
    schedule: EvalScheduleRecord,
    kind: EvalAlertKind,
    runId: string,
    stats: EvalAlertStats,
    reason: string,
    now: number
  ): void {
    const existing = this.store.findActiveEvalAlert(schedule.id, kind);
    if (existing) {
      this.store.updateEvalAlert({
        ...existing,
        scheduleName: schedule.name,
        runId,
        reason,
        total: stats.total,
        passed: stats.passed,
        failed: stats.failed,
        error: stats.error,
        skipped: stats.skipped,
        regressions: stats.regressions,
        passRate: stats.passRate,
        baselineRunId: stats.baselineRunId,
        updatedAt: now,
      });
      return;
    }
    this.store.insertEvalAlert({
      id: `evalert-${uuid()}`,
      workspaceId: schedule.workspaceId,
      scheduleId: schedule.id,
      scheduleName: schedule.name,
      kind,
      status: 'open',
      runId,
      reason,
      total: stats.total,
      passed: stats.passed,
      failed: stats.failed,
      error: stats.error,
      skipped: stats.skipped,
      regressions: stats.regressions,
      passRate: stats.passRate,
      baselineRunId: stats.baselineRunId,
      openedAt: now,
      updatedAt: now,
      acknowledgedAt: null,
      resolvedAt: null,
      resolvedRunId: null,
    });
  }

  // ------------------------------------------------------------ 告警查询与确认

  listAlerts(opts: EvalAlertListOptions = {}): EvalAlertList {
    const o = isPlainObject(opts) ? opts : {};
    const wsRaw = o.workspaceId;
    const workspaceId = typeof wsRaw === 'string' && wsRaw.trim() ? wsRaw.trim() : undefined;

    const rawLimit = o.limit;
    let parsedLimit: number;
    if (typeof rawLimit === 'number') parsedLimit = rawLimit;
    else if (typeof rawLimit === 'string' && rawLimit.trim() !== '') parsedLimit = Number(rawLimit);
    else parsedLimit = NaN;
    const limit = Number.isFinite(parsedLimit)
      ? Math.min(EVAL_ALERT_MAX_LIMIT, Math.max(1, Math.trunc(parsedLimit)))
      : EVAL_ALERT_DEFAULT_LIMIT;

    const alerts = this.store.listEvalAlerts({ workspaceId, limit, activeOnly: !!o.activeOnly });
    const activeCount = this.store.countActiveEvalAlerts(workspaceId);
    return { alerts, activeCount };
  }

  ackAlert(id: string): EvalAlert {
    const alertId = typeof id === 'string' ? id.trim() : '';
    const alert = alertId ? this.store.getEvalAlertRow(alertId) : null;
    if (!alert) throw new NotFoundError('告警不存在');
    if (alert.status === 'resolved') throw new BadRequestError('告警已恢复，无需确认');
    if (alert.status === 'acknowledged') return alert;
    const now = this.now();
    const next: EvalAlert = {
      ...alert,
      status: 'acknowledged',
      acknowledgedAt: now,
      updatedAt: now,
    };
    this.store.updateEvalAlert(next);
    this.notify(next.workspaceId);
    return next;
  }
}
