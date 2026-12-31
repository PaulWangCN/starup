/**
 * StarUp 5.0 定时任务服务（Schedules）。
 *
 * 设计取舍：
 * - 只做「触发 + 审计 + 失败自动暂停」，不引入第二个任务执行器：到点仍通过
 *   runner.createTask / runner.createChatSession + runner.sendMessage 走与手动创建完全一致的链路。
 * - 全程本机时区、5 秒巡检；离线期间错过多次只补跑一次；单次任务触发后自动停用。
 * - 连续失败达到 AUTO_PAUSE_AFTER 次自动暂停，避免无人值守时反复失败烧模型费用。
 * - 可选 autoApprovePlan：任务进入 plan_review 后由本服务自动批准（复用 orchestrator.approvePlan）。
 * - 可选 gateCommand（前置检查脚本）：真正创建任务/发起对话前先在工作区执行，退出码 0 才继续；
 *   非 0 / 超时 / 执行出错则记一条 skipped 运行并跳过本次，不消耗模型额度、不计入连续失败。
 */
import { WebStore } from './store';
import {
  BadRequestError,
  ConflictError,
  NotFoundError,
  Schedule,
  ScheduleInput,
  ScheduleMeta,
  ScheduleRun,
  ScheduleRunStatus,
  ScheduleRunTrigger,
  ScheduleTarget,
  ScheduleTriggerType,
} from './types';
import { nextCronAfter, normalizeIntervalMinutes, validateCron } from './cron';
import { ensureDefaultWorkspace } from './workspaces';
import { getGitInfo } from './git';
import { COORDINATOR_AGENT_ID } from './roles';
import { coordinatorAgentView } from './agents';
import { runControlledExec, type ControlledExecResult } from './sandbox';

export interface ScheduleRunnerLike {
  createTask(body: any): Promise<{ task: { id: string; title?: string }; runId?: string | null }>;
  createChatSession(body: any): Promise<{ id: string; title?: string }>;
  sendMessage(id: string, content: string, opts?: any): Promise<any>;
  deleteSession(id: string): Promise<any>;
}

export interface ScheduleOrchestratorLike {
  getWorkflow(taskId: string): any;
  approvePlan(taskId: string): any;
}

/** 前置检查脚本的受控执行函数签名（默认 sandbox.runControlledExec；测试可注入等价桩）。 */
export type ScheduleGateExecFn = (opts: {
  command: string;
  cwd: string;
  timeoutMs: number;
  maxOutput: number;
}) => Promise<ControlledExecResult>;

/** 连续失败达到此次数后自动暂停。 */
export const SCHEDULE_AUTO_PAUSE_AFTER = 5;
/** 前置检查脚本的单次执行超时（毫秒）。 */
export const SCHEDULE_GATE_TIMEOUT_MS = 60_000;
const TICK_MS = 5000;
const MAX_PROMPT_CHARS = 20000;
const MAX_NAME_CHARS = 120;
/** 前置检查脚本内容上限。 */
const MAX_GATE_COMMAND_CHARS = 2000;
/** 前置检查输出采集上限（只需看尾部摘要）。 */
const GATE_MAX_OUTPUT = 4000;
/** 跳过运行记录里 error 的长度上限。 */
const GATE_ERROR_MAX_CHARS = 500;
/** 自动批准只检查每个定时任务最近这些运行。 */
const APPROVAL_LOOKBACK_RUNS = 20;

function isTriggerType(v: unknown): v is ScheduleTriggerType {
  return v === 'once' || v === 'interval' || v === 'cron';
}

function errText(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error ?? '未知错误');
  const text = raw.trim() || '未知错误';
  return text.length > 1000 ? `${text.slice(0, 1000)}…` : text;
}

function localStamp(ms: number): string {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function fallbackName(prompt: string): string {
  const first = prompt.split(/\r?\n/).map((l) => l.trim()).find(Boolean) || prompt.trim();
  return first.length > 60 ? `${first.slice(0, 60)}…` : first;
}

function scheduleName(raw: unknown, prompt: string): string {
  if (raw === undefined || raw === null || raw === '') return fallbackName(prompt);
  if (typeof raw !== 'string') throw new BadRequestError('任务名称必须是字符串');
  const name = raw.trim();
  if (!name) return fallbackName(prompt);
  if (name.length > MAX_NAME_CHARS) throw new BadRequestError(`任务名称过长（最多 ${MAX_NAME_CHARS} 字符）`);
  return name;
}

function parsePrompt(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim()) throw new BadRequestError('请填写每次运行要交给 Agent 的任务内容');
  const prompt = raw.trim();
  if (prompt.length > MAX_PROMPT_CHARS) throw new BadRequestError(`任务内容过长（最多 ${MAX_PROMPT_CHARS} 字符）`);
  return prompt;
}

function parseRunAt(raw: unknown, now: number): number {
  let n: number;
  if (typeof raw === 'number') {
    n = raw;
  } else if (typeof raw === 'string' && raw.trim()) {
    const text = raw.trim();
    n = /^\d+$/.test(text) ? Number(text) : Date.parse(text);
  } else {
    throw new BadRequestError('请填写单次执行时间');
  }
  if (!Number.isFinite(n) || n <= 0) throw new BadRequestError('单次执行时间不是合法时间');
  const ts = Math.floor(n);
  if (ts <= now) throw new BadRequestError('单次执行时间必须晚于当前时间');
  return ts;
}

function optionalBool(v: unknown, field: string): boolean | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'boolean') throw new BadRequestError(`${field} 必须是布尔值`);
  return v;
}

/** 前置检查脚本：去首尾空白；空 / null / undefined → ''（不启用）；非字符串或过长报 BadRequest。 */
function parseGateCommand(raw: unknown): string {
  if (raw === undefined || raw === null) return '';
  if (typeof raw !== 'string') throw new BadRequestError('前置检查脚本必须是字符串');
  const command = raw.trim();
  if (!command) return '';
  if (command.length > MAX_GATE_COMMAND_CHARS) {
    throw new BadRequestError(`前置检查脚本过长（最多 ${MAX_GATE_COMMAND_CHARS} 字符）`);
  }
  return command;
}

/** 输出压成单行并保留尾部，保证写进运行历史的 error ≤ 500 字。 */
function gateErrorDigest(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  if (!flat) return '';
  return flat.length > GATE_ERROR_MAX_CHARS ? `…${flat.slice(flat.length - (GATE_ERROR_MAX_CHARS - 1))}` : flat;
}

/** 一次前置检查的结论：passed=false 时 summary/error 用于 skipped 运行记录。 */
interface GateVerdict {
  passed: boolean;
  summary: string;
  error: string | null;
}

interface TriggerFields {
  triggerType: ScheduleTriggerType;
  cronExpr: string | null;
  intervalMinutes: number | null;
  runAt: number | null;
  nextRunAt: number;
}

export class ScheduleService {
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;
  private tickBusy = false;
  /** 正在执行（创建目标/发起对话）中的定时任务，防止同一任务并发触发。 */
  private readonly running = new Set<string>();
  /** 已经成功调用过自动批准的 taskId，避免工作流状态未及时刷新时重复调用。 */
  private readonly approvedTasks = new Set<string>();
  /** 前置检查脚本执行器：默认走受控执行，测试可注入桩或直接覆盖该字段。 */
  gateExec: ScheduleGateExecFn;

  constructor(
    private readonly store: WebStore,
    private readonly runner: ScheduleRunnerLike,
    private readonly orchestrator: ScheduleOrchestratorLike,
    private readonly onChange: (entity: string, id?: string) => void = () => {},
    private readonly tickMs = TICK_MS,
    options: { gateExec?: ScheduleGateExecFn } = {}
  ) {
    this.gateExec = options.gateExec ?? runControlledExec;
  }

  /** 启动 5 秒巡检；测试可传 autoStart=false 后手动调用 tick()。 */
  start(autoStart = true): void {
    if (!autoStart || this.timer || this.stopped) return;
    this.timer = setInterval(() => {
      void this.tick().catch(() => {
        /* 巡检失败不终止进程，下一周期重试 */
      });
    }, this.tickMs);
    this.timer.unref?.();
    setImmediate(() => {
      void this.tick().catch(() => {});
    });
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private emit(entity: string, id?: string): void {
    try {
      this.onChange(entity, id);
    } catch {
      /* 广播失败不影响调度 */
    }
  }

  private emitSchedule(id?: string): void {
    this.emit('schedules', id);
  }

  meta(): ScheduleMeta {
    let timezone = 'UTC';
    try {
      timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
    } catch {
      /* 忽略 */
    }
    return { timezone, autoPauseAfter: SCHEDULE_AUTO_PAUSE_AFTER };
  }

  private enrich(row: Schedule): Schedule {
    let workspaceName: string | null = null;
    if (row.workspaceId) {
      workspaceName = this.store.getWorkspaceRow(row.workspaceId)?.name ?? null;
    } else {
      try {
        workspaceName = ensureDefaultWorkspace(this.store).name;
      } catch {
        workspaceName = null;
      }
    }
    // 定时任务固定由内置只读总控执行：历史旧 agentId 的展示统一回退总控。
    const coordinator = coordinatorAgentView(this.store);
    return { ...row, agentId: COORDINATOR_AGENT_ID, workspaceName, agentName: coordinator.name };
  }

  listSchedules(): Schedule[] {
    return this.store.listScheduleRows().map((s) => this.enrich(s));
  }

  getSchedule(id: string): Schedule {
    const row = this.store.getScheduleRow(id);
    if (!row) throw new NotFoundError('定时任务不存在');
    return this.enrich(row);
  }

  listRuns(scheduleId?: string, limit = 50): ScheduleRun[] {
    if (scheduleId) {
      if (!this.store.getScheduleRow(scheduleId)) throw new NotFoundError('定时任务不存在');
      return this.store.listScheduleRuns(scheduleId, limit);
    }
    return this.store.listScheduleRuns(undefined, limit);
  }

  /** 解析/校验工作区：未指定时落到默认工作区（不存在会自动创建）。 */
  private resolveWorkspace(workspaceId: unknown): { id: string | null; path: string; baseBranch: string | null } {
    if (typeof workspaceId === 'string' && workspaceId.trim()) {
      const ws = this.store.getWorkspaceRow(workspaceId.trim());
      if (!ws) throw new BadRequestError('指定的工作区不存在');
      return { id: ws.id, path: ws.path, baseBranch: ws.baseBranch ?? null };
    }
    if (workspaceId !== undefined && workspaceId !== null && workspaceId !== '') {
      throw new BadRequestError('workspaceId 必须是字符串');
    }
    const ws = ensureDefaultWorkspace(this.store);
    return { id: null, path: ws.path, baseBranch: ws.baseBranch ?? null };
  }

  private async canWorktree(ws: { path: string; baseBranch: string | null }): Promise<boolean> {
    try {
      const git = await getGitInfo(ws.path, ws.baseBranch);
      return !!(git.isRepo && git.hasCommits && git.effectiveBaseBranch && git.repoRoot);
    } catch {
      return false;
    }
  }


  /** 根据触发类型与字段计算下一次触发时间（严格晚于 now）。 */
  private async computeTrigger(
    triggerType: ScheduleTriggerType,
    input: { cronExpr?: unknown; intervalMinutes?: unknown; runAt?: unknown },
    now: number
  ): Promise<TriggerFields> {
    if (triggerType === 'cron') {
      if (typeof input.cronExpr !== 'string' || !input.cronExpr.trim()) {
        throw new BadRequestError('请填写 Cron 表达式（分 时 日 月 周）');
      }
      const { expr, nextRunAt } = validateCron(input.cronExpr, now);
      return { triggerType, cronExpr: expr, intervalMinutes: null, runAt: null, nextRunAt };
    }
    if (triggerType === 'interval') {
      const minutes = normalizeIntervalMinutes(input.intervalMinutes);
      return { triggerType, cronExpr: null, intervalMinutes: minutes, runAt: null, nextRunAt: now + minutes * 60000 };
    }
    const runAt = parseRunAt(input.runAt, now);
    return { triggerType, cronExpr: null, intervalMinutes: null, runAt, nextRunAt: runAt };
  }

  async createSchedule(input: ScheduleInput & Record<string, any>): Promise<Schedule> {
    const body: any = input || {};
    const now = Date.now();
    const prompt = parsePrompt(body.prompt);
    const name = scheduleName(body.name, prompt);
    if (body.triggerType === undefined || body.triggerType === null || body.triggerType === '') {
      throw new BadRequestError('请选择触发方式：单次 / 固定间隔 / Cron');
    }
    if (!isTriggerType(body.triggerType)) throw new BadRequestError('触发方式只能是 once、interval 或 cron');
    const triggerType = body.triggerType;
    const trigger = await this.computeTrigger(triggerType, body, now);

    let target: ScheduleTarget = 'task';
    if (body.target !== undefined && body.target !== null && body.target !== '') {
      if (body.target !== 'task' && body.target !== 'chat') throw new BadRequestError('运行目标只能是 task（看板任务）或 chat（新对话）');
      target = body.target;
    }
    const workspaceId = typeof body.workspaceId === 'string' ? body.workspaceId.trim() || null : null;
    if (body.workspaceId !== undefined && body.workspaceId !== null && typeof body.workspaceId !== 'string') {
      throw new BadRequestError('workspaceId 必须是字符串');
    }
    const ws = this.resolveWorkspace(workspaceId);
    // Agent 管理已删除：定时任务固定由内置总控执行，忽略请求传入的 agentId。
    const agentId = COORDINATOR_AGENT_ID;
    // 无人值守失败关闭：定时任务默认不自动批准计划，必须由用户显式开启 autoApprovePlan。
    const autoApprovePlan = optionalBool(body.autoApprovePlan, 'autoApprovePlan') ?? false;
    // 前置检查脚本：可选，空串表示不启用。
    const gateCommand = parseGateCommand(body.gateCommand);

    let isolation: boolean;
    if (target === 'chat') {
      isolation = false;
    } else {
      const explicit = optionalBool(body.isolation, 'isolation');
      if (explicit === true) {
        if (!(await this.canWorktree(ws))) {
          throw new BadRequestError('该工作区不是 Git 仓库或尚无提交，不能开启隔离工作树；请关闭隔离后重试');
        }
        isolation = true;
      } else if (explicit === false) {
        isolation = false;
      } else {
        isolation = await this.canWorktree(ws);
      }
    }

    const schedule: Schedule = {
      id: `sch-${now.toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
      name,
      prompt,
      ...trigger,
      enabled: true,
      autoPaused: false,
      target,
      workspaceId,
      workspaceName: null,
      agentId,
      agentName: null,
      isolation,
      autoApprovePlan,
      gateCommand,
      lastRunAt: null,
      lastStatus: null,
      lastError: null,
      consecutiveFailures: 0,
      createdAt: now,
      updatedAt: now,
    };
    this.store.insertSchedule(schedule);
    this.emitSchedule(schedule.id);
    return this.enrich(schedule);
  }

  async updateSchedule(id: string, input: Partial<ScheduleInput> & Record<string, any>): Promise<Schedule> {
    const cur = this.store.getScheduleRow(id);
    if (!cur) throw new NotFoundError('定时任务不存在');
    const body: any = input || {};
    const now = Date.now();
    const patch: Partial<Schedule> = { updatedAt: now };

    if (body.prompt !== undefined) patch.prompt = parsePrompt(body.prompt);
    const finalPrompt = patch.prompt ?? cur.prompt;
    if (body.name !== undefined) patch.name = scheduleName(body.name, finalPrompt);

    if (body.target !== undefined && body.target !== null && body.target !== '') {
      if (body.target !== 'task' && body.target !== 'chat') throw new BadRequestError('运行目标只能是 task（看板任务）或 chat（新对话）');
      patch.target = body.target;
    }
    const finalTarget = patch.target ?? cur.target;

    if (body.workspaceId !== undefined) {
      if (body.workspaceId !== null && typeof body.workspaceId !== 'string') throw new BadRequestError('workspaceId 必须是字符串');
      patch.workspaceId = typeof body.workspaceId === 'string' ? body.workspaceId.trim() || null : null;
    }
    const workspaceChanged = patch.workspaceId !== undefined && patch.workspaceId !== cur.workspaceId;
    const ws = this.resolveWorkspace(patch.workspaceId !== undefined ? patch.workspaceId : cur.workspaceId);
    if (patch.workspaceId !== undefined) patch.workspaceId = ws.id;

    // 定时任务固定使用内置总控，忽略请求传入的 agentId；历史旧绑定在展示与运行时回退总控。
    patch.agentId = COORDINATOR_AGENT_ID;

    const autoApprove = optionalBool(body.autoApprovePlan, 'autoApprovePlan');
    if (autoApprove !== undefined) patch.autoApprovePlan = autoApprove;

    // 前置检查脚本：传空串 / null 即清空；未传则保持原值。
    if (body.gateCommand !== undefined) patch.gateCommand = parseGateCommand(body.gateCommand);

    // 隔离策略：chat 永远不隔离；task 按显式值 / 自动探测 / 保留原值。
    if (finalTarget === 'chat') {
      patch.isolation = false;
    } else {
      const explicit = optionalBool(body.isolation, 'isolation');
      if (explicit === true) {
        if (!(await this.canWorktree(ws))) {
          throw new BadRequestError('该工作区不是 Git 仓库或尚无提交，不能开启隔离工作树；请关闭隔离后重试');
        }
        patch.isolation = true;
      } else if (explicit === false) {
        patch.isolation = false;
      } else if (cur.target !== 'task' || workspaceChanged) {
        const oldIsolation = cur.target === 'task' && cur.isolation;
        if (oldIsolation && workspaceChanged) {
          if (!(await this.canWorktree(ws))) {
            throw new BadRequestError('目标工作区不支持隔离工作树，请先关闭隔离工作树后再切换工作区');
          }
          patch.isolation = true;
        } else {
          patch.isolation = await this.canWorktree(ws);
        }
      }
    }

    // 触发字段与启停：只有变更触发配置或启停状态时才重算 nextRunAt，重命名/改 prompt 不扰动节奏。
    const triggerTouched =
      body.triggerType !== undefined ||
      body.cronExpr !== undefined ||
      body.intervalMinutes !== undefined ||
      body.runAt !== undefined;
    let finalTriggerType = cur.triggerType;
    if (body.triggerType !== undefined && body.triggerType !== null && body.triggerType !== '') {
      if (!isTriggerType(body.triggerType)) throw new BadRequestError('触发方式只能是 once、interval 或 cron');
      finalTriggerType = body.triggerType;
      if (finalTriggerType !== cur.triggerType) patch.triggerType = finalTriggerType;
    }
    const enabledGiven = optionalBool(body.enabled, 'enabled');
    if (enabledGiven === false) {
      patch.enabled = false;
      patch.autoPaused = false;
      patch.nextRunAt = null;
    }

    if (triggerTouched || enabledGiven === true) {
      const finalEnabled = enabledGiven === true ? true : enabledGiven === false ? false : cur.enabled;
      const source = {
        cronExpr: body.cronExpr !== undefined ? body.cronExpr : cur.cronExpr,
        intervalMinutes: body.intervalMinutes !== undefined ? body.intervalMinutes : cur.intervalMinutes,
        runAt: body.runAt !== undefined ? body.runAt : cur.runAt,
      };
      // 无论最终是否启用都先校验触发配置，避免保存一个永远算不出下次时间的坏任务。
      const trigger = await this.computeTrigger(finalTriggerType, source, now);
      patch.triggerType = trigger.triggerType;
      patch.cronExpr = trigger.cronExpr;
      patch.intervalMinutes = trigger.intervalMinutes;
      patch.runAt = trigger.runAt;
      if (finalEnabled) {
        patch.enabled = true;
        patch.nextRunAt = trigger.nextRunAt;
        if (!cur.enabled || enabledGiven === true) {
          patch.autoPaused = false;
          patch.consecutiveFailures = 0;
          patch.lastError = null;
        }
      } else {
        patch.nextRunAt = null;
      }
    } else if (enabledGiven === false) {
      patch.nextRunAt = null;
    }

    const next = this.store.updateScheduleRow(id, patch);
    if (!next) throw new NotFoundError('定时任务不存在');
    this.emitSchedule(id);
    return this.enrich(next);
  }

  pauseSchedule(id: string): Schedule {
    const cur = this.store.getScheduleRow(id);
    if (!cur) throw new NotFoundError('定时任务不存在');
    if (!cur.enabled && !cur.nextRunAt && !cur.autoPaused) return this.enrich(cur);
    const next = this.store.updateScheduleRow(id, {
      enabled: false,
      autoPaused: false,
      nextRunAt: null,
      updatedAt: Date.now(),
    });
    if (!next) throw new NotFoundError('定时任务不存在');
    this.emitSchedule(id);
    return this.enrich(next);
  }

  async resumeSchedule(id: string): Promise<Schedule> {
    const cur = this.store.getScheduleRow(id);
    if (!cur) throw new NotFoundError('定时任务不存在');
    if (cur.enabled) return this.enrich(cur);
    const now = Date.now();
    const trigger = await this.computeTrigger(
      cur.triggerType,
      { cronExpr: cur.cronExpr, intervalMinutes: cur.intervalMinutes, runAt: cur.runAt },
      now
    );
    const next = this.store.updateScheduleRow(id, {
      ...trigger,
      enabled: true,
      autoPaused: false,
      nextRunAt: trigger.nextRunAt,
      consecutiveFailures: 0,
      lastError: null,
      updatedAt: now,
    });
    if (!next) throw new NotFoundError('定时任务不存在');
    this.emitSchedule(id);
    return this.enrich(next);
  }

  removeSchedule(id: string): void {
    const cur = this.store.getScheduleRow(id);
    if (!cur) throw new NotFoundError('定时任务不存在');
    if (this.running.has(id)) throw new ConflictError('定时任务正在运行，请稍候再删除');
    this.store.deleteScheduleRow(id);
    this.emitSchedule(id);
  }

  /** 手动立即运行一次：不改 nextRunAt / enabled，运行记录 trigger=manual。 */
  async runNow(id: string): Promise<ScheduleRun> {
    const cur = this.store.getScheduleRow(id);
    if (!cur) throw new NotFoundError('定时任务不存在');
    if (this.running.has(id)) throw new ConflictError('该定时任务正在运行，请稍候再试');
    const run = await this.execute(cur, 'manual', Date.now());
    if (!run) throw new ConflictError('该定时任务正在运行，请稍候再试');
    return run;
  }

  /** 巡检入口：可在测试中传入固定 now；返回本轮执行产生的运行记录（便于断言）。 */
  async tick(now = Date.now()): Promise<ScheduleRun[]> {
    if (this.stopped || this.tickBusy) return [];
    this.tickBusy = true;
    const results: ScheduleRun[] = [];
    try {
      await this.reconcileAutoApprovals();
      const due = this.store.listDueScheduleRows(now);
      for (const s of due) {
        if (!s.enabled || s.nextRunAt === null) continue;
        if (this.running.has(s.id)) continue;
        if (!isTriggerType(s.triggerType)) continue;
        // 先推进 nextRunAt / 消耗单次任务，再执行；离线错过多次只补跑一次。
        const patch: Partial<Schedule> = { updatedAt: Date.now() };
        if (s.triggerType === 'once') {
          patch.enabled = false;
          patch.autoPaused = false;
          patch.nextRunAt = null;
        } else if (s.triggerType === 'interval') {
          const intervalMs = Math.max(1, Number(s.intervalMinutes) || 1) * 60000;
          const anchor = s.nextRunAt ?? now;
          const missed = Math.floor(Math.max(0, now - anchor) / intervalMs) + 1;
          patch.nextRunAt = anchor + missed * intervalMs;
        } else {
          const nextAt = s.cronExpr ? nextCronAfter(s.cronExpr, now) : null;
          if (nextAt === null) {
            patch.enabled = false;
            patch.nextRunAt = null;
            patch.lastError = 'Cron 表达式在未来 5 年内没有可执行时间，任务已自动停用';
          } else {
            patch.nextRunAt = nextAt;
          }
        }
        this.store.updateScheduleRow(s.id, patch);
        this.emitSchedule(s.id);
        if (patch.enabled === false && patch.lastError) {
          const run = this.store.getScheduleRow(s.id);
          if (run) this.store.insertScheduleRun(this.buildRun(run, 'schedule', s.nextRunAt, 'failed', Date.now(), Date.now(), null, null, patch.lastError));
          continue;
        }
        const run = await this.execute(s, 'schedule', s.nextRunAt ?? now);
        if (run) results.push(run);
      }
    } finally {
      this.tickBusy = false;
    }
    return results;
  }

  /** 自动批准：仅对开启 autoApprovePlan 且启用的定时任务的近期 task 运行生效。 */
  private async reconcileAutoApprovals(): Promise<void> {
    const rows = this.store.listScheduleRows().filter((s) => s.enabled && s.autoApprovePlan && s.target === 'task');
    for (const s of rows) {
      let runs: ScheduleRun[];
      try {
        runs = this.store.listScheduleRuns(s.id, APPROVAL_LOOKBACK_RUNS);
      } catch {
        continue;
      }
      for (const run of runs) {
        if (!run.taskId || this.approvedTasks.has(run.taskId)) continue;
        let wf: any;
        try {
          wf = this.orchestrator.getWorkflow(run.taskId);
        } catch {
          continue;
        }
        if (wf?.phase === 'plan_review' && wf.plan?.pauseKind === 'plan_review' && !wf.plan?.approvedAt) {
          try {
            this.orchestrator.approvePlan(run.taskId);
            this.approvedTasks.add(run.taskId);
            this.emitSchedule(s.id);
          } catch (e) {
            if (!(e instanceof ConflictError)) {
              // 其它错误留给下一轮重试；ConflictError 通常是并发已批准/正在运行，下一轮会看到新状态。
            }
          }
        }
      }
    }
  }

  private buildRun(
    s: Schedule,
    trigger: ScheduleRunTrigger,
    scheduledFor: number,
    status: ScheduleRunStatus,
    startedAt: number,
    finishedAt: number,
    sessionId: string | null,
    taskId: string | null,
    error: string | null,
    summary = ''
  ): ScheduleRun {
    return {
      id: `sr-${startedAt.toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
      scheduleId: s.id,
      scheduleName: s.name,
      trigger,
      status,
      target: s.target,
      scheduledFor,
      startedAt,
      finishedAt,
      sessionId,
      taskId,
      autoApprovePlan: s.autoApprovePlan,
      summary,
      error,
    };
  }

  /**
   * 执行前置检查脚本：在工作区目录以受控执行跑 gateCommand。
   * 返回 null 表示未配置检查（直接放行）；任何失败都被折成 passed=false，不向上抛错。
   */
  private async checkGate(s: Schedule): Promise<GateVerdict | null> {
    const command = (s.gateCommand || '').trim();
    if (!command) return null;

    let cwd: string;
    try {
      cwd = this.resolveWorkspace(s.workspaceId).path;
    } catch (e) {
      return {
        passed: false,
        summary: '前置检查未能定位工作区，已跳过本次运行',
        error: gateErrorDigest(`无法解析工作区目录：${errText(e)}`),
      };
    }

    let outcome: ControlledExecResult;
    try {
      outcome = await this.gateExec({ command, cwd, timeoutMs: SCHEDULE_GATE_TIMEOUT_MS, maxOutput: GATE_MAX_OUTPUT });
    } catch (e) {
      return { passed: false, summary: '前置检查执行出错，已跳过本次运行', error: gateErrorDigest(errText(e)) };
    }

    const meta = outcome?.metadata;
    const rawExit = meta?.exitCode;
    const exitCode = typeof rawExit === 'number' && Number.isFinite(rawExit) ? rawExit : null;
    const output = [String(outcome?.stderr ?? '').trim(), String(outcome?.stdout ?? '').trim()].filter(Boolean).join('\n');
    const detail = output || String(outcome?.error ?? '').trim();

    if (meta?.timedOut) {
      const seconds = Math.round(SCHEDULE_GATE_TIMEOUT_MS / 1000);
      return {
        passed: false,
        summary: `前置检查超时（${seconds} 秒），已跳过本次运行`,
        error: gateErrorDigest(detail || `命令执行超时（${SCHEDULE_GATE_TIMEOUT_MS}ms）`),
      };
    }
    if (exitCode === 0) return { passed: true, summary: '前置检查通过', error: null };
    if (exitCode === null) {
      return {
        passed: false,
        summary: '前置检查执行出错，已跳过本次运行',
        error: gateErrorDigest(detail || '前置检查未能正常执行'),
      };
    }
    return {
      passed: false,
      summary: `前置检查未通过（退出码 ${exitCode}），已跳过本次运行`,
      error: gateErrorDigest(detail || `命令退出码 ${exitCode}`),
    };
  }

  /**
   * 真正执行一次运行：创建任务/对话并写入 ScheduleRun 与任务状态。
   * 返回 null 表示该 schedule 正在运行（仅定时触发会走到这里）。
   */
  private async execute(s: Schedule, trigger: ScheduleRunTrigger, scheduledFor: number): Promise<ScheduleRun | null> {
    if (this.running.has(s.id)) return null;
    this.running.add(s.id);
    const startedAt = Date.now();
    const stamp = localStamp(startedAt);
    const title = `${s.name} · ${stamp}`.slice(0, 190);
    let sessionId: string | null = null;
    let taskId: string | null = null;
    let summary = '';
    try {
      // 前置检查：未配置（null）或退出码 0 才继续；否则记一条 skipped 并跳过本次。
      const gate = await this.checkGate(s);
      if (gate && !gate.passed) {
        const finishedAt = Date.now();
        const run = this.buildRun(s, trigger, scheduledFor, 'skipped', startedAt, finishedAt, null, null, gate.error, gate.summary);
        try {
          this.store.insertScheduleRun(run);
          // 跳过不消耗模型额度：不改 consecutiveFailures、不触发自动暂停，也不清空既有失败计数。
          this.store.updateScheduleRow(s.id, {
            lastRunAt: startedAt,
            lastStatus: 'skipped',
            lastError: null,
            updatedAt: finishedAt,
          });
        } catch {
          /* 审计/状态写入失败不掩盖跳过结果，也不应被外层 catch 误记为失败 */
        }
        this.emitSchedule(s.id);
        return run;
      }

      if (s.target === 'task') {
        const result = await this.runner.createTask({
          title,
          description: s.prompt,
          workspaceId: s.workspaceId || undefined,
          agentId: COORDINATOR_AGENT_ID,
          isolation: s.isolation,
          autoFlow: true,
        });
        taskId = result?.task?.id ?? null;
        if (!taskId) throw new Error('创建任务后未返回任务 ID');
        summary = `已创建任务「${result.task.title || title}」`;
      } else {
        const chat = await this.runner.createChatSession({
          title,
          workspaceId: s.workspaceId || undefined,
          agentId: COORDINATOR_AGENT_ID,
          isolation: false,
        });
        sessionId = chat?.id ?? null;
        if (!sessionId) throw new Error('创建对话后未返回会话 ID');
        try {
          await this.runner.sendMessage(sessionId, s.prompt);
        } catch (e) {
          // 发起失败时清理刚建的空对话，避免每次失败都在列表里留下垃圾。
          try {
            await this.runner.deleteSession(sessionId);
          } catch {
            /* 清理失败不影响原始错误 */
          }
          sessionId = null;
          throw e;
        }
        summary = '已发起对话';
      }

      const finishedAt = Date.now();
      const run = this.buildRun(s, trigger, scheduledFor, 'started', startedAt, finishedAt, sessionId, taskId, null, summary);
      this.store.insertScheduleRun(run);
      this.store.updateScheduleRow(s.id, {
        lastRunAt: startedAt,
        lastStatus: 'started',
        lastError: null,
        consecutiveFailures: 0,
        autoPaused: false,
        updatedAt: finishedAt,
      });
      this.emitSchedule(s.id);
      if (taskId) {
        this.emit('tasks', taskId);
        this.emit('sessions', taskId);
        this.emit('workflow', taskId);
      }
      if (sessionId) this.emit('sessions', sessionId);
      return run;
    } catch (e) {
      const finishedAt = Date.now();
      const message = errText(e);
      const run = this.buildRun(s, trigger, scheduledFor, 'failed', startedAt, finishedAt, sessionId, taskId, message);
      try {
        this.store.insertScheduleRun(run);
      } catch {
        /* 审计写入失败不掩盖原始错误 */
      }
      const current = this.store.getScheduleRow(s.id) ?? s;
      const failures = (current.consecutiveFailures || 0) + 1;
      const patch: Partial<Schedule> = {
        lastRunAt: startedAt,
        lastStatus: 'failed',
        lastError: message,
        consecutiveFailures: failures,
        updatedAt: finishedAt,
      };
      if (current.enabled && failures >= SCHEDULE_AUTO_PAUSE_AFTER) {
        patch.enabled = false;
        patch.autoPaused = true;
        patch.nextRunAt = null;
      }
      this.store.updateScheduleRow(s.id, patch);
      this.emitSchedule(s.id);
      return run;
    } finally {
      this.running.delete(s.id);
    }
  }
}
