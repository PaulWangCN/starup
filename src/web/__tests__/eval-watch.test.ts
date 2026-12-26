/**
 * 持续回归（v1）：定时评测计划、回归告警与中断运行恢复测试。
 *
 * 全部离线：真实临时 WebStore + 可控桩评测服务（deferred waitForRun）；HTTP 用例复用 createWebApp 并注入同一桩。
 * 不调用模型、不触碰用户数据目录。时间全部由注入时钟或显式 nowMs 决定，轮询等待用 waitFor 而非固定 sleep 假设。
 */
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { createWebApp, type WebAppContext } from '../app';
import { EvalService, recoverInterruptedEvalRuns, type EvalExecFn } from '../eval';
import {
  EVAL_SCHEDULE_AUTO_PAUSE_AFTER,
  EvalWatchService,
  type EvalWatchEvalService,
  type EvalWatchRunStartInput,
  type EvalWatchRunStartResult,
} from '../evalWatch';
import { McpManager } from '../mcp';
import { WebRunner } from '../runner';
import { WebStore } from '../store';
import {
  BadRequestError,
  ConflictError,
  NotFoundError,
  type EvalAlert,
  type EvalGateVerdict,
  type EvalItemDelta,
  type EvalItemStatus,
  type EvalRun,
  type EvalRunItem,
  type EvalRunSummary,
  type EvalSchedule,
  type EvalScheduleCreateInput,
} from '../types';

jest.setTimeout(60000);

const NOW = 1_800_000_000_000;

let tmpBase = '';
let seq = 0;
const stores: WebStore[] = [];

beforeAll(() => {
  tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'starup-eval-watch-'));
});

afterAll(() => {
  for (const s of stores) {
    try {
      s.close();
    } catch {
      /* ignore */
    }
  }
  try {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  } catch {
    /* Windows 句柄延迟释放时忽略临时目录清理失败 */
  }
});

function rmQuiet(p: string): void {
  try {
    fs.rmSync(p, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}

function freshStore(label: string): WebStore {
  seq += 1;
  const store = new WebStore(path.join(tmpBase, `${label}-${seq}`));
  stores.push(store);
  return store;
}

function addWorkspace(store: WebStore, id: string, name = `工作区 ${id}`): string {
  store.insertWorkspace({
    id,
    name,
    path: path.join(tmpBase, `ws-${id}`),
    baseBranch: null,
    color: '#2c5f63',
    createdAt: NOW,
    updatedAt: NOW,
  });
  return id;
}

// ---------------------------------------------------------------- 异步夹具

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (v: T) => void;
  reject: (e: unknown) => void;
}

function deferred<T = void>(): Deferred<T> {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** 轮询等待条件成立（默认 3s）；只用于等待可控桩的异步收口，不做固定时长的时序假设。 */
async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 3000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) return;
    await new Promise<void>((r) => setTimeout(r, 5));
  }
  throw new Error('waitFor timed out');
}

// ---------------------------------------------------------------- 运行夹具

function makeRunSummary(id: string, workspaceId: string, over: Partial<EvalRunSummary> = {}): EvalRunSummary {
  return {
    id,
    workspaceId,
    trigger: 'gate',
    status: 'running',
    startedAt: NOW,
    endedAt: null,
    durationMs: null,
    total: 0,
    passed: 0,
    failed: 0,
    error: 0,
    skipped: 0,
    passRate: null,
    baselineRunId: null,
    baselineSource: 'none',
    regressions: 0,
    fixed: 0,
    same: 0,
    newCases: 0,
    verdict: 'inconclusive',
    verdictReason: '',
    ...over,
  };
}

function completedRun(id: string, workspaceId: string, verdict: EvalGateVerdict, over: Partial<EvalRun> = {}): EvalRun {
  const blocked = verdict === 'blocked';
  return {
    ...makeRunSummary(id, workspaceId, {
      status: 'completed',
      endedAt: NOW + 1000,
      durationMs: 1000,
      total: 4,
      passed: blocked ? 3 : 4,
      failed: blocked ? 1 : 0,
      error: 0,
      skipped: 0,
      passRate: blocked ? 0.75 : 1,
      baselineRunId: 'baseline-1',
      baselineSource: 'previous',
      regressions: blocked ? 1 : 0,
      fixed: 0,
      same: blocked ? 3 : 4,
      newCases: 0,
      verdict,
      verdictReason: blocked ? '检测到 1 条回退：用例 A' : verdict === 'pass' ? '零回退' : '没有可用基线',
    }),
    ...over,
    items: [],
  };
}

function failedRun(id: string, workspaceId: string, reason = '执行器崩溃', over: Partial<EvalRun> = {}): EvalRun {
  return {
    ...makeRunSummary(id, workspaceId, {
      status: 'failed',
      endedAt: NOW + 500,
      durationMs: 500,
      total: 2,
      passed: 1,
      failed: 0,
      error: 0,
      skipped: 1,
      passRate: 0.5,
      baselineRunId: null,
      baselineSource: 'none',
      regressions: 0,
      fixed: 0,
      same: 0,
      newCases: 0,
      verdict: 'inconclusive',
      verdictReason: reason,
    }),
    ...over,
    items: [],
  };
}

interface PendingRun {
  id: string;
  workspaceId: string;
  deferred: Deferred<EvalRun>;
  summary: EvalRunSummary;
}

/** 可控评测服务桩：记录 startRun 调用；waitForRun 返回测试手动收口的 deferred。 */
class StubEvalService implements EvalWatchEvalService {
  startCalls: Array<{ workspaceId: string; trigger: string }> = [];
  waitCalls: string[] = [];
  pending: PendingRun[] = [];
  /** 若设置，startRun 会先 await 它（用于模拟慢启动/并发）。 */
  startGate: Deferred<void> | null = null;
  /** 返回非空值则本次 startRun 抛出该错误（callIndex 从 1 开始）。 */
  startErrorFor: ((input: EvalWatchRunStartInput, callIndex: number) => unknown) | null = null;
  private seq = 0;
  private byId = new Map<string, PendingRun>();

  async startRun(input: EvalWatchRunStartInput): Promise<EvalWatchRunStartResult> {
    this.startCalls.push({ workspaceId: input.workspaceId, trigger: input.trigger });
    const callIndex = this.startCalls.length;
    if (this.startGate) await this.startGate.promise;
    if (this.startErrorFor) {
      const err = this.startErrorFor(input, callIndex);
      if (err) throw err;
    }
    this.seq += 1;
    const id = `run-${this.seq}`;
    const summary = makeRunSummary(id, input.workspaceId, { trigger: input.trigger });
    const d = deferred<EvalRun>();
    const p: PendingRun = { id, workspaceId: input.workspaceId, deferred: d, summary };
    this.pending.push(p);
    this.byId.set(id, p);
    return { runId: id, run: summary };
  }

  async waitForRun(runId: string): Promise<EvalRun> {
    this.waitCalls.push(runId);
    const p = this.byId.get(runId);
    if (!p) throw new Error(`stub: unknown run ${runId}`);
    return p.deferred.promise;
  }

  last(): PendingRun {
    const p = this.pending[this.pending.length - 1];
    if (!p) throw new Error('stub: no pending run');
    return p;
  }

  finish(p: PendingRun, run: EvalRun): void {
    p.deferred.resolve(run);
  }

  failWait(p: PendingRun, err: unknown): void {
    p.deferred.reject(err);
  }
}

interface Ctx {
  store: WebStore;
  stub: StubEvalService;
  svc: EvalWatchService;
  events: string[];
  clock: () => number;
  setClock: (t: number) => void;
  advance: (ms: number) => void;
}

function setup(label: string): Ctx {
  const store = freshStore(label);
  addWorkspace(store, 'ws-1', '主工作区');
  addWorkspace(store, 'ws-2', '第二工作区');
  const stub = new StubEvalService();
  let clock = NOW;
  const events: string[] = [];
  const svc = new EvalWatchService(store, stub, (ws) => events.push(ws), { now: () => clock });
  return {
    store,
    stub,
    svc,
    events,
    clock: () => clock,
    setClock: (t) => {
      clock = t;
    },
    advance: (ms) => {
      clock += ms;
    },
  };
}

function mkInterval(ctx: Ctx, minutes = 5, extra: Partial<EvalScheduleCreateInput> = {}): EvalSchedule {
  return ctx.svc.createSchedule({ workspaceId: 'ws-1', triggerType: 'interval', intervalMinutes: minutes, ...extra });
}

type SettleOutcome = EvalRun | { reject: unknown } | { resolveNull: true };

/**
 * 把时钟拨到计划的下一次到期时刻 → tick 触发 → 用 build 收口本轮运行（默认 completed+pass）→ 等待 running 释放。
 * 只适用于当前只有该计划到期的场景。
 */
async function fireAndSettle(
  ctx: Ctx,
  scheduleId: string,
  build: (runId: string, dueAt: number, workspaceId: string) => SettleOutcome = (runId, _due, ws) =>
    completedRun(runId, ws, 'pass')
): Promise<{ runId: string; dueAt: number }> {
  const rec = ctx.svc.getSchedule(scheduleId);
  if (!rec || rec.nextRunAt === null) throw new Error('fireAndSettle: schedule has no nextRunAt');
  const dueAt = rec.nextRunAt;
  ctx.setClock(dueAt);
  const before = ctx.stub.startCalls.length;
  const triggered = await ctx.svc.tick();
  expect(triggered).toContain(scheduleId);
  expect(ctx.stub.startCalls.length).toBe(before + 1);
  const p = ctx.stub.last();
  const outcome = build(p.id, dueAt, p.workspaceId);
  if (outcome && typeof outcome === 'object' && 'reject' in outcome) {
    ctx.stub.failWait(p, (outcome as { reject: unknown }).reject);
  } else if (outcome && typeof outcome === 'object' && 'resolveNull' in outcome) {
    p.deferred.resolve(null as unknown as EvalRun);
  } else {
    ctx.stub.finish(p, outcome as EvalRun);
  }
  await waitFor(() => ctx.svc.getSchedule(scheduleId)?.running === false);
  return { runId: p.id, dueAt };
}

/** 独立插入一条告警（用于列表/确认/删除等纯查询与状态机测试）。 */
function insertAlert(store: WebStore, over: Partial<EvalAlert> = {}): EvalAlert {
  seq += 1;
  const base: EvalAlert = {
    id: `alert-${seq}`,
    workspaceId: 'ws-1',
    scheduleId: 'sched-x',
    scheduleName: '计划 X',
    kind: 'regression',
    status: 'open',
    runId: `run-x-${seq}`,
    reason: '回归门禁未通过',
    total: 4,
    passed: 3,
    failed: 1,
    error: 0,
    skipped: 0,
    regressions: 1,
    passRate: 0.75,
    baselineRunId: 'base-1',
    openedAt: NOW,
    updatedAt: NOW,
    acknowledgedAt: null,
    resolvedAt: null,
    resolvedRunId: null,
  };
  const row: EvalAlert = { ...base, ...over };
  store.insertEvalAlert(row);
  return row;
}

/** 本地时区下严格晚于 after 的下一个 HH:MM（可选限定星期几 0=周日..6=周六）。 */
function expectedNextClockTime(
  after: number,
  hours: number,
  minutes: number,
  weekdays: number[] | null = null
): number {
  const d = new Date(after);
  d.setSeconds(0, 0);
  d.setMinutes(d.getMinutes() + 1);
  for (let i = 0; i < 60 * 24 * 400; i += 1) {
    if (
      d.getHours() === hours &&
      d.getMinutes() === minutes &&
      (!weekdays || weekdays.includes(d.getDay()))
    ) {
      return d.getTime();
    }
    d.setMinutes(d.getMinutes() + 1);
  }
  throw new Error('expectedNextClockTime: no match');
}

// ================================================================ 1. 创建校验

describe('createSchedule 校验与默认值', () => {
  test('缺/未知工作区 NotFound；非对象输入、非法 trigger、非法 interval（0/越界/小数/缺失）BadRequest', () => {
    const ctx = setup('create-invalid');
    expect(() => ctx.svc.createSchedule(undefined as any)).toThrow(BadRequestError);
    expect(() => ctx.svc.createSchedule(null as any)).toThrow(BadRequestError);
    expect(() => ctx.svc.createSchedule([] as any)).toThrow(BadRequestError);

    for (const workspaceId of ['', '   ', 'no-such-ws']) {
      expect(() => ctx.svc.createSchedule({ workspaceId, triggerType: 'interval', intervalMinutes: 5 })).toThrow(
        NotFoundError
      );
      try {
        ctx.svc.createSchedule({ workspaceId, triggerType: 'interval', intervalMinutes: 5 });
      } catch (err: any) {
        expect(err.message).toContain('工作区不存在');
      }
    }
    for (const triggerType of ['manual', 'gate', 'INTERVAL', '', undefined, 5]) {
      expect(() =>
        ctx.svc.createSchedule({ workspaceId: 'ws-1', triggerType, intervalMinutes: 5 } as any)
      ).toThrow(BadRequestError);
    }

    for (const intervalMinutes of [0, -1, 1.5, 525601, 1000000, undefined, null, NaN, Infinity, 'abc']) {
      expect(() =>
        ctx.svc.createSchedule({ workspaceId: 'ws-1', triggerType: 'interval', intervalMinutes } as any)
      ).toThrow(BadRequestError);
    }

    // 边界：1 分钟与 525600 分钟可接受
    const one = ctx.svc.createSchedule({ workspaceId: 'ws-1', triggerType: 'interval', intervalMinutes: 1 });
    expect(one.intervalMinutes).toBe(1);
    expect(one.nextRunAt).toBe(NOW + 60000);
    const max = ctx.svc.createSchedule({ workspaceId: 'ws-2', triggerType: 'interval', intervalMinutes: 525600 });
    expect(max.intervalMinutes).toBe(525600);
    expect(max.nextRunAt).toBe(NOW + 525600 * 60000);
    expect(max.cronExpr).toBeNull();
    expect(max.workspaceName).toBe('第二工作区');
    expect(max.enabled).toBe(true);
    expect(max.running).toBe(false);
    expect(max.lastRunId).toBeNull();
    expect(max.lastVerdict).toBeNull();
    expect(max.consecutiveFailures).toBe(0);
    expect(max.autoPausedAt).toBeNull();
    expect(ctx.events).toEqual(['ws-1', 'ws-2']);
  });

  test('cron：非法表达式 400；规范 expr；nextRunAt 是严格晚于 now 的下一次本机时区匹配时刻', () => {
    const ctx = setup('create-cron');
    for (const bad of ['', '   ', 'abc', '* * * *', '61 * * * *', '0 25 * * *', '0 0 32 * *', '0 0 * 13 *', '0 0 * * 8', '0 0 * * * *']) {
      expect(() => ctx.svc.createSchedule({ workspaceId: 'ws-1', triggerType: 'cron', cronExpr: bad })).toThrow(
        BadRequestError
      );
    }
    expect(() => ctx.svc.createSchedule({ workspaceId: 'ws-1', triggerType: 'cron' } as any)).toThrow(BadRequestError);
    expect(() => ctx.svc.createSchedule({ workspaceId: 'ws-1', triggerType: 'cron', cronExpr: 123 as any })).toThrow(
      BadRequestError
    );

    const s = ctx.svc.createSchedule({
      workspaceId: 'ws-1',
      triggerType: 'cron',
      cronExpr: '  30   9 * * 1-5 ',
      intervalMinutes: 99,
    } as any);
    expect(s.triggerType).toBe('cron');
    expect(s.cronExpr).toBe('30 9 * * 1-5');
    // 非当前 trigger 的字段必须置 null
    expect(s.intervalMinutes).toBeNull();
    expect(s.nextRunAt).toBe(expectedNextClockTime(NOW, 9, 30, [1, 2, 3, 4, 5]));
    expect(s.nextRunAt as number).toBeGreaterThan(NOW);
    expect((s.nextRunAt as number) % 60000).toBe(0);
    expect(s.name).toBe('定时回归（30 9 * * 1-5）');

    // 每天 00:00 的 cron 也能正确解析
    const daily = ctx.svc.createSchedule({ workspaceId: 'ws-2', triggerType: 'cron', cronExpr: '0 0 * * *' });
    expect(daily.nextRunAt).toBe(expectedNextClockTime(NOW, 0, 0));
    expect(daily.workspaceId).toBe('ws-2');
  });

  test('name：默认名、自定义 trim、空白回落默认、超长 80/81 边界、非字符串 400', () => {
    const ctx = setup('create-name');
    const defInterval = mkInterval(ctx, 15);
    expect(defInterval.name).toBe('定时回归（每 15 分钟）');
    const custom = mkInterval(ctx, 15, { name: '  夜间回归  ' });
    expect(custom.name).toBe('夜间回归');
    const blank = mkInterval(ctx, 7, { name: '   ' });
    expect(blank.name).toBe('定时回归（每 7 分钟）');
    const nullName = mkInterval(ctx, 8, { name: null as any });
    expect(nullName.name).toBe('定时回归（每 8 分钟）');

    const len80 = 'a'.repeat(80);
    expect(mkInterval(ctx, 5, { name: len80 }).name).toBe(len80);
    expect(() => mkInterval(ctx, 5, { name: 'a'.repeat(81) })).toThrow(BadRequestError);
    expect(() => mkInterval(ctx, 5, { name: ' x '.repeat(30) })).toThrow(BadRequestError);
    for (const name of [123, {}, []]) {
      expect(() => mkInterval(ctx, 5, { name: name as any })).toThrow(BadRequestError);
    }
    const cronDef = ctx.svc.createSchedule({ workspaceId: 'ws-1', triggerType: 'cron', cronExpr: '0 9 * * 1-5' });
    expect(cronDef.name).toBe('定时回归（0 9 * * 1-5）');
  });

  test('enabled=false 时 nextRunAt=null 但配置已校验；显式启用后按 now 排期；enabled 非布尔 400', () => {
    const ctx = setup('create-enabled');
    const disabled = mkInterval(ctx, 10, { enabled: false });
    expect(disabled.enabled).toBe(false);
    expect(disabled.nextRunAt).toBeNull();
    expect(disabled.intervalMinutes).toBe(10);
    expect(disabled.autoPausedAt).toBeNull();
    expect(() => mkInterval(ctx, 10, { enabled: 'yes' as any })).toThrow(BadRequestError);
    // 禁用计划也必须通过配置校验
    expect(() =>
      ctx.svc.createSchedule({ workspaceId: 'ws-1', triggerType: 'cron', cronExpr: 'bad expr', enabled: false })
    ).toThrow(BadRequestError);

    ctx.setClock(NOW + 500_000);
    const enabled = ctx.svc.updateSchedule(disabled.id, { enabled: true });
    expect(enabled.enabled).toBe(true);
    expect(enabled.nextRunAt).toBe(NOW + 500_000 + 10 * 60000);
    expect(ctx.svc.listSchedules('ws-1').find((x) => x.id === disabled.id)?.nextRunAt).toBe(NOW + 500_000 + 600000);
  });
});

// ================================================================ 2. 更新

describe('updateSchedule 与白名单', () => {
  test('未知 id NotFound；非对象 400；name 空串/超长拒绝；合法改名 trim；未知字段被忽略', () => {
    const ctx = setup('update-basic');
    const s = mkInterval(ctx, 5, { name: '原名' });
    expect(() => ctx.svc.updateSchedule('no-such-id', { name: 'x' })).toThrow(NotFoundError);
    try {
      ctx.svc.updateSchedule('no-such-id', { name: 'x' });
    } catch (err: any) {
      expect(err.message).toBe('定时回归计划不存在');
    }
    expect(() => ctx.svc.updateSchedule(s.id, null as any)).toThrow(BadRequestError);
    expect(() => ctx.svc.updateSchedule(s.id, [] as any)).toThrow(BadRequestError);

    for (const name of ['', '   ', 'a'.repeat(81), 123, null]) {
      expect(() => ctx.svc.updateSchedule(s.id, { name } as any)).toThrow(BadRequestError);
    }
    // 非法值不应写入
    expect(ctx.svc.getSchedule(s.id)!.name).toBe('原名');

    ctx.advance(1000);
    const renamed = ctx.svc.updateSchedule(s.id, {
      name: '  新名字  ',
      // 以下全部是白名单外字段，应被忽略
      id: 'hacked',
      workspaceId: 'ws-2',
      createdAt: 1,
      consecutiveFailures: 99,
      lastError: '注入',
      nextRunAt: 1,
    } as any);
    expect(renamed.id).toBe(s.id);
    expect(renamed.workspaceId).toBe('ws-1');
    expect(renamed.name).toBe('新名字');
    expect(renamed.createdAt).toBe(NOW);
    expect(renamed.updatedAt).toBe(NOW + 1000);
    expect(renamed.consecutiveFailures).toBe(0);
    expect(renamed.lastError).toBeNull();
    expect(renamed.nextRunAt).toBe(NOW + 5 * 60000);
    expect(renamed.workspaceName).toBe('主工作区');
    expect(ctx.events).toEqual(['ws-1', 'ws-1']);
  });

  test('禁用清空 nextRunAt 与 autoPausedAt；自动暂停后仅改名保持暂停；重新启用清计数/lastError 并按 now 重排', async () => {
    const ctx = setup('update-pause');
    const s = mkInterval(ctx, 10);
    ctx.stub.startErrorFor = () => new BadRequestError('该工作区没有启用的评测用例');
    for (let i = 0; i < EVAL_SCHEDULE_AUTO_PAUSE_AFTER; i += 1) {
      ctx.setClock(ctx.svc.getSchedule(s.id)!.nextRunAt as number);
      expect(await ctx.svc.tick()).toEqual([]);
    }
    let cur = ctx.svc.getSchedule(s.id)!;
    expect(EVAL_SCHEDULE_AUTO_PAUSE_AFTER).toBe(5);
    expect(cur.enabled).toBe(false);
    expect(cur.nextRunAt).toBeNull();
    expect(cur.autoPausedAt).toBe(ctx.clock());
    expect(cur.consecutiveFailures).toBe(5);

    // 仅改名：保持暂停与自动暂停标记、失败计数
    ctx.advance(60_000);
    const onlyName = ctx.svc.updateSchedule(s.id, { name: '改个名' });
    expect(onlyName.name).toBe('改个名');
    expect(onlyName.enabled).toBe(false);
    expect(onlyName.nextRunAt).toBeNull();
    expect(onlyName.autoPausedAt).toBe(cur.autoPausedAt);
    expect(onlyName.consecutiveFailures).toBe(5);

    // 显式手动停用：清 autoPausedAt，但保留连续失败计数
    ctx.advance(60_000);
    const manualOff = ctx.svc.updateSchedule(s.id, { enabled: false });
    expect(manualOff.enabled).toBe(false);
    expect(manualOff.nextRunAt).toBeNull();
    expect(manualOff.autoPausedAt).toBeNull();
    expect(manualOff.consecutiveFailures).toBe(5);

    // 手动重新启用：清 autoPausedAt / consecutiveFailures / lastError，从 now 重新排期
    ctx.setClock(NOW + 10_000_000);
    ctx.stub.startErrorFor = null;
    const reenabled = ctx.svc.updateSchedule(s.id, { enabled: true });
    expect(reenabled.enabled).toBe(true);
    expect(reenabled.autoPausedAt).toBeNull();
    expect(reenabled.consecutiveFailures).toBe(0);
    expect(reenabled.lastError).toBeNull();
    expect(reenabled.nextRunAt).toBe(NOW + 10_000_000 + 10 * 60000);

    // 重新启用后到点可正常触发
    ctx.setClock(reenabled.nextRunAt as number);
    expect(await ctx.svc.tick()).toEqual([s.id]);
    expect(ctx.svc.getSchedule(s.id)!.running).toBe(true);
    ctx.stub.finish(ctx.stub.last(), completedRun(ctx.stub.last().id, 'ws-1', 'pass'));
    await waitFor(() => ctx.svc.getSchedule(s.id)!.running === false);
    expect(ctx.svc.getSchedule(s.id)!.lastVerdict).toBe('pass');
  });

  test('切换 triggerType 缺字段 400；带字段成功并清空另一字段、重算 nextRunAt；非当前 trigger 字段被忽略', () => {
    const ctx = setup('update-trigger');
    const a = mkInterval(ctx, 5);
    // interval → cron 但不给 cronExpr
    expect(() => ctx.svc.updateSchedule(a.id, { triggerType: 'cron' })).toThrow(BadRequestError);
    // 仍是 interval，原值未变
    expect(ctx.svc.getSchedule(a.id)!.triggerType).toBe('interval');
    expect(ctx.svc.getSchedule(a.id)!.cronExpr).toBeNull();

    // interval 换间隔：从 now 重算
    ctx.advance(30_000);
    const t1 = NOW + 30_000;
    const changedInterval = ctx.svc.updateSchedule(a.id, { intervalMinutes: 20, cronExpr: '0 9 * * *' });
    expect(changedInterval.triggerType).toBe('interval');
    expect(changedInterval.intervalMinutes).toBe(20);
    expect(changedInterval.cronExpr).toBeNull();
    expect(changedInterval.nextRunAt).toBe(t1 + 20 * 60000);

    // 相同 triggerType 且不带间隔字段：可用现有值
    ctx.setClock(t1 + 1000);
    const sameType = ctx.svc.updateSchedule(a.id, { triggerType: 'interval' });
    expect(sameType.intervalMinutes).toBe(20);
    expect(sameType.nextRunAt).toBe(t1 + 1000 + 20 * 60000);

    // interval → cron 带合法 cronExpr（忽略同时传入的 intervalMinutes）
    ctx.setClock(NOW);
    const toCron = ctx.svc.updateSchedule(a.id, {
      triggerType: 'cron',
      cronExpr: '  0   12 * * * ',
      intervalMinutes: 99,
    });
    expect(toCron.triggerType).toBe('cron');
    expect(toCron.cronExpr).toBe('0 12 * * *');
    expect(toCron.intervalMinutes).toBeNull();
    expect(toCron.nextRunAt).toBe(expectedNextClockTime(NOW, 12, 0));

    // cron → interval 但不给 intervalMinutes
    expect(() => ctx.svc.updateSchedule(a.id, { triggerType: 'interval' })).toThrow(BadRequestError);
    expect(() => ctx.svc.updateSchedule(a.id, { triggerType: 'interval', intervalMinutes: 0 })).toThrow(BadRequestError);
    expect(ctx.svc.getSchedule(a.id)!.triggerType).toBe('cron');

    // cron → interval 带 intervalMinutes（忽略 cronExpr）
    ctx.setClock(NOW + 5000);
    const back = ctx.svc.updateSchedule(a.id, { triggerType: 'interval', intervalMinutes: 15 });
    expect(back.triggerType).toBe('interval');
    expect(back.intervalMinutes).toBe(15);
    expect(back.cronExpr).toBeNull();
    expect(back.nextRunAt).toBe(NOW + 5000 + 15 * 60000);

    // 非法 triggerType / 非法 cron 更新均为 400
    expect(() => ctx.svc.updateSchedule(a.id, { triggerType: 'nightly' as any })).toThrow(BadRequestError);
    expect(() => ctx.svc.updateSchedule(a.id, { triggerType: 'cron', cronExpr: '99 * * * *' })).toThrow(BadRequestError);
    expect(() => ctx.svc.updateSchedule(a.id, { intervalMinutes: 1.2 })).toThrow(BadRequestError);
    expect(ctx.svc.getSchedule(a.id)!.intervalMinutes).toBe(15);

    // cron 计划仅改 cronExpr：规范化并重算；仅给 intervalMinutes（未切 triggerType）时忽略非当前字段
    const c = ctx.svc.createSchedule({ workspaceId: 'ws-1', triggerType: 'cron', cronExpr: '0 9 * * *' });
    ctx.setClock(NOW + 10_000);
    const newCron = ctx.svc.updateSchedule(c.id, { cronExpr: '\t15  6 * * * ' });
    expect(newCron.cronExpr).toBe('15 6 * * *');
    expect(newCron.triggerType).toBe('cron');
    expect(newCron.nextRunAt).toBe(expectedNextClockTime(NOW + 10_000, 6, 15));
    const ignored = ctx.svc.updateSchedule(c.id, { intervalMinutes: 7 });
    expect(ignored.triggerType).toBe('cron');
    expect(ignored.intervalMinutes).toBeNull();
    expect(ignored.cronExpr).toBe('15 6 * * *');
    expect(ignored.nextRunAt).toBe(expectedNextClockTime(NOW + 10_000, 6, 15));

    // 停用的计划改配置：字段更新但 nextRunAt 保持 null
    const off = mkInterval(ctx, 5, { enabled: false });
    const offChanged = ctx.svc.updateSchedule(off.id, { intervalMinutes: 30 });
    expect(offChanged.intervalMinutes).toBe(30);
    expect(offChanged.enabled).toBe(false);
    expect(offChanged.nextRunAt).toBeNull();
  });

  test('改名会刷新该计划全部告警（含历史）的 scheduleName；不影响其他计划', () => {
    const ctx = setup('update-alert-name');
    const s = mkInterval(ctx, 5, { name: '旧名字' });
    const other = mkInterval(ctx, 5, { name: '别的计划' });
    const a1 = insertAlert(ctx.store, { scheduleId: s.id, scheduleName: '旧名字', status: 'acknowledged', acknowledgedAt: NOW });
    const a2 = insertAlert(ctx.store, { scheduleId: s.id, scheduleName: '旧名字', status: 'resolved', kind: 'run_failed' });
    const a3 = insertAlert(ctx.store, { scheduleId: other.id, scheduleName: '别的计划' });

    ctx.advance(2000);
    ctx.svc.updateSchedule(s.id, { name: ' 新名字 ' });
    expect(ctx.store.getEvalAlertRow(a1.id)!.scheduleName).toBe('新名字');
    expect(ctx.store.getEvalAlertRow(a2.id)!.scheduleName).toBe('新名字');
    expect(ctx.store.getEvalAlertRow(a3.id)!.scheduleName).toBe('别的计划');
    // 快照的统计、状态与时间语义不被改名破坏
    expect(ctx.store.getEvalAlertRow(a1.id)).toMatchObject({
      status: 'acknowledged',
      acknowledgedAt: NOW,
      openedAt: NOW,
      updatedAt: NOW,
    });
    const listed = ctx.svc.listAlerts();
    expect(listed.alerts.every((a) => typeof a.scheduleName === 'string')).toBe(true);
    expect(listed.alerts.find((a) => a.id === a1.id)!.scheduleName).toBe('新名字');
  });
});

// ================================================================ 3. tick 调度

describe('tick 调度、失败计数与自动暂停', () => {
  test('未到期不触发；到期触发 gate 运行并推进 lastRunAt/lastRunId/nextRunAt，返回 id；onChange 恰好一次', async () => {
    const ctx = setup('tick-due');
    const s = mkInterval(ctx, 5);
    expect(ctx.events).toEqual(['ws-1']);
    expect(s.nextRunAt).toBe(NOW + 300_000);

    expect(await ctx.svc.tick(NOW)).toEqual([]);
    expect(await ctx.svc.tick(NOW + 299_999)).toEqual([]);
    expect(ctx.stub.startCalls).toEqual([]);
    expect(ctx.events).toEqual(['ws-1']);

    const due = NOW + 300_000;
    ctx.setClock(due);
    expect(await ctx.svc.tick()).toEqual([s.id]);
    expect(ctx.stub.startCalls).toEqual([{ workspaceId: 'ws-1', trigger: 'gate' }]);
    expect(ctx.events).toEqual(['ws-1', 'ws-1']);

    const cur = ctx.svc.getSchedule(s.id)!;
    expect(cur.running).toBe(true);
    expect(cur.lastRunAt).toBe(due);
    expect(cur.lastRunId).toBe('run-1');
    expect(cur.nextRunAt).toBe(due + 300_000);
    expect(cur.lastError).toBeNull();
    // 摘要尚未收口：lastVerdict 保持上一次（null）
    expect(cur.lastVerdict).toBeNull();
    expect(cur.consecutiveFailures).toBe(0);
    expect(ctx.store.getEvalRunSummary('run-1')).toBeNull(); // 桩不写数据库，仅用于确认 runId 来自桩

    // 同刻再 tick：未到期，不重复触发
    expect(await ctx.svc.tick(due)).toEqual([]);
    expect(ctx.stub.startCalls.length).toBe(1);

    // 收口
    ctx.stub.finish(ctx.stub.last(), completedRun('run-1', 'ws-1', 'pass'));
    await waitFor(() => ctx.svc.getSchedule(s.id)!.running === false);
    expect(ctx.svc.getSchedule(s.id)!.lastVerdict).toBe('pass');
    expect(ctx.stub.waitCalls).toEqual(['run-1']);
  });

  test('cron 计划到点触发后 nextRunAt 推进到下一次 cron 时刻', async () => {
    const ctx = setup('tick-cron');
    // 固定时钟为本地 08:00:00，保证下一次 09:00 是当天
    const base = new Date(2030, 0, 15, 8, 0, 0, 0).getTime();
    ctx.setClock(base);
    const s = ctx.svc.createSchedule({ workspaceId: 'ws-1', triggerType: 'cron', cronExpr: '0 9 * * *' });
    const first = s.nextRunAt as number;
    expect(first).toBe(new Date(2030, 0, 15, 9, 0, 0, 0).getTime());

    const { runId, dueAt } = await fireAndSettle(ctx, s.id, (id, _due, ws) => completedRun(id, ws, 'pass'));
    expect(runId).toBe('run-1');
    expect(dueAt).toBe(first);
    const cur = ctx.svc.getSchedule(s.id)!;
    expect(cur.nextRunAt).toBe(new Date(2030, 0, 16, 9, 0, 0, 0).getTime());
    expect(cur.lastRunAt).toBe(first);
    expect(cur.lastVerdict).toBe('pass');
    expect(ctx.stub.startCalls).toEqual([{ workspaceId: 'ws-1', trigger: 'gate' }]);
  });

  test('同一计划运行中再次到期被跳过（nextRunAt 不变）；完成后恢复触发', async () => {
    const ctx = setup('tick-running-skip');
    const s = mkInterval(ctx, 5);
    ctx.setClock(NOW + 300_000);
    expect(await ctx.svc.tick()).toEqual([s.id]);
    const pending = ctx.stub.last();
    const nextAt = NOW + 600_000;
    expect(ctx.svc.getSchedule(s.id)!.nextRunAt).toBe(nextAt);

    ctx.setClock(nextAt + 10);
    expect(await ctx.svc.tick()).toEqual([]);
    expect(ctx.stub.startCalls.length).toBe(1);
    expect(ctx.svc.getSchedule(s.id)!.nextRunAt).toBe(nextAt);
    expect(ctx.svc.getSchedule(s.id)!.running).toBe(true);

    ctx.stub.finish(pending, completedRun(pending.id, 'ws-1', 'pass'));
    await waitFor(() => ctx.svc.getSchedule(s.id)!.running === false);

    // 仍停留在 nextAt 之后：下一个 tick 立刻补上这一次（错过只补一次）
    expect(await ctx.svc.tick()).toEqual([s.id]);
    expect(ctx.stub.startCalls.length).toBe(2);
    expect(ctx.svc.getSchedule(s.id)!.lastRunId).toBe('run-2');
    const second = ctx.stub.last();
    ctx.stub.finish(second, completedRun(second.id, 'ws-1', 'pass'));
    await waitFor(() => ctx.svc.getSchedule(s.id)!.running === false);
  });

  test('同工作区 ConflictError（含 status=409 错误）不推进、不计数、不写库、不广播；下个 tick 重试成功', async () => {
    const ctx = setup('tick-conflict');
    const s = mkInterval(ctx, 5);
    const due = NOW + 300_000;
    const before = ctx.svc.getSchedule(s.id)!;
    expect(ctx.events).toEqual(['ws-1']);

    // 409 ConflictError：跳过
    ctx.stub.startErrorFor = () => new ConflictError('该工作区已有评测在运行');
    ctx.setClock(due);
    expect(await ctx.svc.tick()).toEqual([]);
    let cur = ctx.svc.getSchedule(s.id)!;
    expect(cur.nextRunAt).toBe(due);
    expect(cur.consecutiveFailures).toBe(0);
    expect(cur.lastError).toBeNull();
    expect(cur.lastRunAt).toBeNull();
    expect(cur.lastRunId).toBeNull();
    expect(cur.updatedAt).toBe(before.updatedAt);
    expect(ctx.events).toEqual(['ws-1']);

    // 非 ConflictError 实例但带 status=409：同样跳过
    ctx.stub.startErrorFor = () => Object.assign(new Error('workspace busy'), { status: 409 });
    expect(await ctx.svc.tick()).toEqual([]);
    cur = ctx.svc.getSchedule(s.id)!;
    expect(cur.nextRunAt).toBe(due);
    expect(cur.consecutiveFailures).toBe(0);
    expect(cur.lastError).toBeNull();
    expect(cur.updatedAt).toBe(before.updatedAt);
    expect(ctx.events).toEqual(['ws-1']);

    // 冲突解除后同一时刻重试成功
    ctx.stub.startErrorFor = null;
    expect(await ctx.svc.tick()).toEqual([s.id]);
    expect(ctx.stub.startCalls.length).toBe(3);
    cur = ctx.svc.getSchedule(s.id)!;
    expect(cur.running).toBe(true);
    expect(cur.lastRunId).toBe('run-1');
    expect(cur.nextRunAt).toBe(due + 300_000);
    expect(ctx.events).toEqual(['ws-1', 'ws-1']);
    expect(ctx.svc.listAlerts().activeCount).toBe(0);
    ctx.stub.finish(ctx.stub.last(), completedRun('run-1', 'ws-1', 'pass'));
    await waitFor(() => ctx.svc.getSchedule(s.id)!.running === false);
  });

  test('启动失败（BadRequest 等）累计连续失败、写 lastError 与 nextRunAt；第 5 次自动暂停且不产生告警；重新启用后恢复', async () => {
    const ctx = setup('tick-start-fail');
    const s = mkInterval(ctx, 5);
    ctx.stub.startErrorFor = () => new BadRequestError('该工作区没有启用的评测用例');

    for (let i = 1; i <= 4; i += 1) {
      const due = (ctx.svc.getSchedule(s.id)!.nextRunAt as number) || NOW + i * 300_000;
      ctx.setClock(due);
      expect(await ctx.svc.tick()).toEqual([]);
      const cur = ctx.svc.getSchedule(s.id)!;
      expect(cur.consecutiveFailures).toBe(i);
      expect(cur.enabled).toBe(true);
      expect(cur.nextRunAt).toBe(due + 300_000);
      expect(cur.lastRunAt).toBe(due);
      expect(cur.lastRunId).toBeNull();
      expect(cur.lastError).toBe('该工作区没有启用的评测用例');
      expect(cur.autoPausedAt).toBeNull();
      expect(cur.lastVerdict).toBeNull();
      expect(cur.running).toBe(false);
    }
    expect(ctx.events.length).toBe(5); // 创建 + 4 次启动失败（各广播一次）

    // 第 5 次：自动暂停
    const due5 = ctx.svc.getSchedule(s.id)!.nextRunAt as number;
    ctx.setClock(due5);
    expect(await ctx.svc.tick()).toEqual([]);
    const paused = ctx.svc.getSchedule(s.id)!;
    expect(paused.consecutiveFailures).toBe(5);
    expect(paused.enabled).toBe(false);
    expect(paused.nextRunAt).toBeNull();
    expect(paused.autoPausedAt).toBe(due5);
    expect(paused.lastRunAt).toBe(due5);
    expect(paused.lastError).toBe('该工作区没有启用的评测用例');
    expect(ctx.events.length).toBe(6);
    expect(ctx.stub.startCalls.length).toBe(5);

    // 暂停后到点也不再触发
    expect(await ctx.svc.tick(due5 + 3600_000)).toEqual([]);
    expect(ctx.stub.startCalls.length).toBe(5);
    // 启动失败不创建 run_failed 告警（没有 runId 可指）
    expect(ctx.svc.listAlerts().activeCount).toBe(0);
    expect(ctx.svc.listAlerts().alerts).toEqual([]);

    // 手动重新启用：重置计数与错误，从 now 重排
    ctx.setClock(due5 + 5000);
    const reset = ctx.svc.updateSchedule(s.id, { enabled: true });
    expect(reset.enabled).toBe(true);
    expect(reset.consecutiveFailures).toBe(0);
    expect(reset.lastError).toBeNull();
    expect(reset.autoPausedAt).toBeNull();
    expect(reset.nextRunAt).toBe(due5 + 5000 + 300_000);

    ctx.stub.startErrorFor = null;
    expect(await ctx.svc.tick(reset.nextRunAt as number)).toEqual([s.id]);
    expect(ctx.svc.getSchedule(s.id)!.running).toBe(true);
    expect(ctx.svc.getSchedule(s.id)!.lastRunId).toBe('run-1');
    expect(ctx.svc.getSchedule(s.id)!.lastError).toBeNull();
    ctx.stub.finish(ctx.stub.last(), completedRun('run-1', 'ws-1', 'pass'));
    await waitFor(() => ctx.svc.getSchedule(s.id)!.running === false);
  });

  test('任意 Error 与超长错误文本：截断 500（含省略号）并计数；cron 下次无法计算时停用该计划', async () => {
    const ctx = setup('tick-start-fail-edge');
    ctx.stub.startErrorFor = () => new Error('x'.repeat(800));
    const s = mkInterval(ctx, 1);
    ctx.setClock(NOW + 60000);
    expect(await ctx.svc.tick()).toEqual([]);
    const cur = ctx.svc.getSchedule(s.id)!;
    expect(cur.consecutiveFailures).toBe(1);
    expect(cur.enabled).toBe(true);
    expect(cur.lastError!.length).toBe(500);
    expect(cur.lastError!.endsWith('…')).toBe(true);
    expect(cur.nextRunAt).toBe(NOW + 60000 + 60000);

    // 2) cron 计划被推进到 2097 年（之后 5 年内没有 2 月 29 日）：视为配置错误，本次失败并停用
    ctx.svc.updateSchedule(s.id, { enabled: false }); // 停掉前面的 1 分钟计划，避免在 2097 年一并触发
    ctx.setClock(NOW);
    const c = ctx.svc.createSchedule({ workspaceId: 'ws-2', triggerType: 'cron', cronExpr: '0 0 29 2 *' });
    const rec = ctx.store.getEvalScheduleRecord(c.id)!;
    const brokenAt = new Date(2097, 2, 1, 0, 0, 0, 0).getTime(); // 2097-03-01 本地
    expect(rec.nextRunAt as number).toBeLessThan(brokenAt);
    ctx.store.updateEvalSchedule({ ...rec, nextRunAt: brokenAt, enabled: true });
    ctx.setClock(brokenAt);
    const callsBefore = ctx.stub.startCalls.length;
    expect(await ctx.svc.tick()).toEqual([]);
    expect(ctx.stub.startCalls.length).toBe(callsBefore);
    const broken = ctx.svc.getSchedule(c.id)!;
    expect(broken.enabled).toBe(false);
    expect(broken.nextRunAt).toBeNull();
    expect(broken.autoPausedAt).toBe(brokenAt);
    expect(broken.consecutiveFailures).toBe(1);
    expect(broken.lastRunAt).toBe(brokenAt);
    expect(broken.lastError).toMatch(/Cron/);
    expect(broken.lastError).toContain('5 年');
    expect(ctx.svc.listAlerts({ workspaceId: 'ws-2' }).alerts).toEqual([]);
  });

  test('防重入：并发 tick 第二次立即返回 []；不同计划可并发启动并各自推进', async () => {
    const ctx = setup('tick-reentrant');
    const s1 = mkInterval(ctx, 1, { workspaceId: 'ws-1' });
    const s2 = mkInterval(ctx, 1, { workspaceId: 'ws-2' });
    const due = NOW + 60000;
    expect(s1.nextRunAt).toBe(due);
    expect(s2.nextRunAt).toBe(due);

    ctx.stub.startGate = deferred<void>();
    ctx.setClock(due);
    const p1 = ctx.svc.tick();
    const reentrant = await ctx.svc.tick();
    expect(reentrant).toEqual([]);

    ctx.stub.startGate.resolve();
    const first = await p1;
    expect(first.slice().sort()).toEqual([s1.id, s2.id].sort());
    // 两个计划同刻到期：启动先后取决于并列排序，按 workspaceId 归一后比较
    expect(ctx.stub.startCalls.slice().sort((a, b) => a.workspaceId.localeCompare(b.workspaceId))).toEqual([
      { workspaceId: 'ws-1', trigger: 'gate' },
      { workspaceId: 'ws-2', trigger: 'gate' },
    ]);
    expect(ctx.svc.getSchedule(s1.id)!.running).toBe(true);
    expect(ctx.svc.getSchedule(s2.id)!.running).toBe(true);
    expect(ctx.svc.getSchedule(s1.id)!.nextRunAt).toBe(due + 60000);
    expect(ctx.svc.getSchedule(s2.id)!.nextRunAt).toBe(due + 60000);

    // 两个计划各自收口（不同 schedule 可并发）
    const p1Run = ctx.stub.pending.find((p) => p.workspaceId === 'ws-1')!;
    const p2Run = ctx.stub.pending.find((p) => p.workspaceId === 'ws-2')!;
    expect(p1Run.workspaceId).toBe('ws-1');
    expect(p2Run.workspaceId).toBe('ws-2');
    ctx.stub.finish(p2Run, completedRun(p2Run.id, 'ws-2', 'pass'));
    ctx.stub.finish(p1Run, completedRun(p1Run.id, 'ws-1', 'pass'));
    await waitFor(() => !ctx.svc.getSchedule(s1.id)!.running && !ctx.svc.getSchedule(s2.id)!.running);
    expect(ctx.svc.getSchedule(s1.id)!.lastVerdict).toBe('pass');
    expect(ctx.svc.getSchedule(s2.id)!.lastVerdict).toBe('pass');
  });

  test('start(true) 安装 unref 定时器并立即触发一次；start(false) 不装定时器但手动 tick 可用；stop 清理不留定时器', async () => {
    const ctx = setup('timer');
    const s = mkInterval(ctx, 1);
    ctx.setClock(NOW + 60000); // 已到期

    // autoStart=false：不装定时器，手动 tick 仍可触发
    ctx.svc.start(false);
    expect((ctx.svc as any).timer).toBeNull();
    expect(ctx.stub.startCalls.length).toBe(0);

    // 启动：立即触发一次 + 按 tickMs 巡检；unref 不阻止进程退出
    ctx.svc.start(true);
    expect((ctx.svc as any).timer).not.toBeNull();
    expect((ctx.svc as any).timer.hasRef?.()).toBe(false);
    await waitFor(() => ctx.stub.startCalls.length === 1);
    expect(ctx.svc.getSchedule(s.id)!.running).toBe(true);

    // 重复 start 不重复安装定时器
    const timer = (ctx.svc as any).timer;
    ctx.svc.start(true);
    expect((ctx.svc as any).timer).toBe(timer);

    // 收口第一轮；时钟停在 nextRunAt 之前，定时器巡检不应再触发
    const run1 = ctx.stub.last();
    ctx.stub.finish(run1, completedRun(run1.id, 'ws-1', 'pass'));
    await waitFor(() => ctx.svc.getSchedule(s.id)!.running === false);
    await new Promise<void>((r) => setTimeout(r, 30));
    expect(ctx.stub.startCalls.length).toBe(1);

    // stop 后定时器清空且不再自动触发
    ctx.svc.stop();
    expect((ctx.svc as any).timer).toBeNull();
    ctx.setClock(ctx.svc.getSchedule(s.id)!.nextRunAt as number);
    await new Promise<void>((r) => setTimeout(r, 30));
    expect(ctx.stub.startCalls.length).toBe(1);

    // 手动 tick 仍可用
    expect(await ctx.svc.tick()).toEqual([s.id]);
    const run2 = ctx.stub.last();
    ctx.stub.finish(run2, completedRun(run2.id, 'ws-1', 'pass'));
    await waitFor(() => ctx.svc.getSchedule(s.id)!.running === false);

    // 用短间隔验证定时器确实会周期巡检（不依赖固定等待：用 waitFor 等条件成立）
    ctx.svc.stop();
    const ctx2 = setup('timer-short');
    const tickMs = 10;
    let shortClock = NOW;
    const svc2 = new EvalWatchService(ctx2.store, ctx2.stub, () => undefined, {
      tickMs,
      now: () => shortClock,
    });
    const s2 = svc2.createSchedule({ workspaceId: 'ws-1', triggerType: 'interval', intervalMinutes: 1 });
    shortClock = NOW + 60000; // 计划到点；下一次排期 NOW+120000 仍在未来，只会触发一次
    try {
      svc2.start(true);
      await waitFor(() => ctx2.stub.startCalls.length === 1, 2000);
      expect((svc2 as any).timer.hasRef?.()).toBe(false);
    } finally {
      svc2.stop();
      expect((svc2 as any).timer).toBeNull();
      const pending = ctx2.stub.pending[0];
      if (pending) {
        ctx2.stub.finish(pending, completedRun(pending.id, 'ws-1', 'pass'));
        await waitFor(() => svc2.getSchedule(s2.id)!.running === false);
      }
    }
  });
});

// ================================================================ 4. finalize 四类结果

describe('finalize：按最终结论更新计划与告警', () => {
  test('completed + pass：解决全部活跃告警（regression 与 run_failed），重置连续失败与 lastError，lastVerdict=pass', async () => {
    const ctx = setup('finalize-pass');
    const s = mkInterval(ctx, 10);

    // 1) blocked → regression open
    const blocked = await fireAndSettle(ctx, s.id, (id, _due, ws) => completedRun(id, ws, 'blocked'));
    let alerts = ctx.svc.listAlerts().alerts;
    expect(alerts.map((a) => a.kind)).toEqual(['regression']);
    const regressionId = alerts[0].id;
    expect(alerts[0].status).toBe('open');

    // 确认回退告警
    ctx.advance(1000);
    const ackedAt = ctx.clock();
    const acked = ctx.svc.ackAlert(regressionId);
    expect(acked.status).toBe('acknowledged');
    expect(acked.acknowledgedAt).toBe(ackedAt);

    // 2) failed → run_failed open，regression 仍在，连续失败 1
    const failed = await fireAndSettle(ctx, s.id, (id, _due, ws) => failedRun(id, ws, '执行器异常退出'));
    alerts = ctx.svc.listAlerts().alerts;
    expect(alerts.length).toBe(2);
    expect(alerts.map((a) => a.kind).sort()).toEqual(['regression', 'run_failed']);
    expect(ctx.svc.getSchedule(s.id)!.consecutiveFailures).toBe(1);
    expect(ctx.svc.getSchedule(s.id)!.lastError).toBe('执行器异常退出');
    expect(ctx.svc.getSchedule(s.id)!.lastVerdict).toBe('inconclusive');
    expect(alerts.find((a) => a.kind === 'regression')!.status).toBe('acknowledged');
    const runFailedId = alerts.find((a) => a.kind === 'run_failed')!.id;
    expect(alerts.find((a) => a.id === runFailedId)!.status).toBe('open');

    // 3) pass → 两条活跃告警都 resolved，resolvedRunId = 本轮 runId
    const passed = await fireAndSettle(ctx, s.id, (id, _due, ws) => completedRun(id, ws, 'pass'));
    const cur = ctx.svc.getSchedule(s.id)!;
    expect(cur.running).toBe(false);
    expect(cur.lastVerdict).toBe('pass');
    expect(cur.consecutiveFailures).toBe(0);
    expect(cur.lastError).toBeNull();
    expect(cur.lastRunId).toBe(passed.runId);
    expect(cur.lastRunAt).toBe(passed.dueAt);
    expect(cur.enabled).toBe(true);
    expect(cur.autoPausedAt).toBeNull();

    const all = ctx.svc.listAlerts();
    expect(all.activeCount).toBe(0);
    expect(all.alerts.length).toBe(2);
    expect(all.alerts.every((a) => a.status === 'resolved')).toBe(true);
    expect(all.alerts.every((a) => a.resolvedRunId === passed.runId)).toBe(true);
    expect(all.alerts.every((a) => a.resolvedAt === passed.dueAt && a.updatedAt === passed.dueAt)).toBe(true);
    const reg = all.alerts.find((a) => a.id === regressionId)!;
    expect(reg.acknowledgedAt).toBe(ackedAt); // 保留确认历史
    expect(reg.openedAt).toBe(blocked.dueAt);
    expect(reg.runId).toBe(blocked.runId); // 统计与证据保留原样
    expect(reg.regressions).toBe(1);
    expect(reg.passRate).toBe(0.75);
    const rf = all.alerts.find((a) => a.id === runFailedId)!;
    expect(rf.kind).toBe('run_failed');
    expect(rf.runId).toBe(failed.runId);
    expect(rf.acknowledgedAt).toBeNull();
    expect(ctx.svc.listAlerts({ activeOnly: true })).toEqual({ alerts: [], activeCount: 0 });
  });

  test('completed + blocked：新建 regression 告警字段正确；连续 blocked 原地更新并保留 acknowledged/openedAt；同时解决活跃 run_failed', async () => {
    const ctx = setup('finalize-blocked');
    const s = mkInterval(ctx, 10, { name: '夜间回归计划' });

    // 1) 首次 blocked
    const first = await fireAndSettle(ctx, s.id, (id, _due, ws) =>
      completedRun(id, ws, 'blocked', {
        total: 4,
        passed: 3,
        failed: 1,
        error: 0,
        skipped: 0,
        regressions: 1,
        passRate: 0.75,
        baselineRunId: 'base-1',
        verdictReason: '检测到 1 条回退：用例 A',
      })
    );
    let alerts = ctx.svc.listAlerts().alerts;
    expect(alerts.length).toBe(1);
    const alertId = alerts[0].id;
    expect(alerts[0]).toMatchObject({
      id: alertId,
      workspaceId: 'ws-1',
      scheduleId: s.id,
      scheduleName: '夜间回归计划',
      kind: 'regression',
      status: 'open',
      runId: first.runId,
      reason: '检测到 1 条回退：用例 A',
      total: 4,
      passed: 3,
      failed: 1,
      error: 0,
      skipped: 0,
      regressions: 1,
      passRate: 0.75,
      baselineRunId: 'base-1',
      openedAt: first.dueAt,
      updatedAt: first.dueAt,
      acknowledgedAt: null,
      resolvedAt: null,
      resolvedRunId: null,
    });
    let cur = ctx.svc.getSchedule(s.id)!;
    expect(cur.lastVerdict).toBe('blocked');
    expect(cur.consecutiveFailures).toBe(0);
    expect(cur.lastError).toBeNull();
    expect(cur.running).toBe(false);
    expect(cur.lastRunId).toBe(first.runId);

    // 确认告警
    ctx.advance(1000);
    const ackAt = ctx.clock();
    ctx.svc.ackAlert(alertId);

    // 2) 连续 blocked（不同统计与原因）：原地更新，保留 acknowledged/openedAt/acknowledgedAt
    const second = await fireAndSettle(ctx, s.id, (id, _due, ws) =>
      completedRun(id, ws, 'blocked', {
        total: 6,
        passed: 4,
        failed: 1,
        error: 1,
        skipped: 0,
        regressions: 2,
        passRate: 4 / 6,
        baselineRunId: 'base-2',
        verdictReason: '检测到 2 条回退：用例 A、用例 B',
      })
    );
    alerts = ctx.svc.listAlerts().alerts;
    expect(alerts.length).toBe(1);
    expect(alerts[0].id).toBe(alertId);
    expect(alerts[0]).toMatchObject({
      status: 'acknowledged',
      openedAt: first.dueAt,
      acknowledgedAt: ackAt,
      updatedAt: second.dueAt,
      runId: second.runId,
      reason: '检测到 2 条回退：用例 A、用例 B',
      total: 6,
      passed: 4,
      failed: 1,
      error: 1,
      skipped: 0,
      regressions: 2,
      baselineRunId: 'base-2',
      resolvedAt: null,
      resolvedRunId: null,
    });
    expect(alerts[0].passRate).toBeCloseTo(4 / 6, 6);

    // 3) 先 failed 产生 run_failed，再 blocked：run_failed 被恢复，regression 继续原地更新且仍为 acknowledged
    const failed = await fireAndSettle(ctx, s.id, (id, _due, ws) => failedRun(id, ws, '执行器异常'));
    expect(ctx.svc.getSchedule(s.id)!.consecutiveFailures).toBe(1);
    alerts = ctx.svc.listAlerts().alerts;
    expect(alerts.length).toBe(2);
    const runFailedId = alerts.find((a) => a.kind === 'run_failed')!.id;
    expect(alerts.find((a) => a.kind === 'run_failed')!.status).toBe('open');

    const fourth = await fireAndSettle(ctx, s.id, (id, _due, ws) =>
      completedRun(id, ws, 'blocked', { verdictReason: '检测到 3 条回退' })
    );
    alerts = ctx.svc.listAlerts().alerts;
    expect(alerts.length).toBe(2);
    const all = ctx.svc.listAlerts();
    expect(all.activeCount).toBe(1);
    const reg = all.alerts.find((a) => a.id === alertId)!;
    expect(reg.status).toBe('acknowledged');
    expect(reg.openedAt).toBe(first.dueAt);
    expect(reg.acknowledgedAt).toBe(ackAt);
    expect(reg.runId).toBe(fourth.runId);
    expect(reg.reason).toBe('检测到 3 条回退');
    expect(reg.updatedAt).toBe(fourth.dueAt);
    expect(reg.resolvedRunId).toBeNull();
    const rf = all.alerts.find((a) => a.id === runFailedId)!;
    expect(rf.kind).toBe('run_failed');
    expect(rf.status).toBe('resolved');
    expect(rf.resolvedAt).toBe(fourth.dueAt);
    expect(rf.resolvedRunId).toBe(fourth.runId);
    expect(rf.updatedAt).toBe(fourth.dueAt);
    cur = ctx.svc.getSchedule(s.id)!;
    expect(cur.lastVerdict).toBe('blocked');
    expect(cur.consecutiveFailures).toBe(0);
    expect(cur.lastError).toBeNull();
    expect(cur.enabled).toBe(true);
    expect(ctx.stub.waitCalls.length).toBe(4);
  });

  test('completed + blocked 空 verdictReason 使用默认原因「回归门禁未通过」，超长原因截断 500', async () => {
    const ctx = setup('finalize-blocked-reason');
    const s = mkInterval(ctx, 10);
    await fireAndSettle(ctx, s.id, (id, _due, ws) => completedRun(id, ws, 'blocked', { verdictReason: '   ' }));
    expect(ctx.svc.listAlerts().alerts[0].reason).toBe('回归门禁未通过');

    const long = await fireAndSettle(ctx, s.id, (id, _due, ws) =>
      completedRun(id, ws, 'blocked', { verdictReason: 'R'.repeat(700) })
    );
    const alert = ctx.svc.listAlerts().alerts[0];
    expect(alert.resolvedAt).toBeNull();
    expect(alert.reason.length).toBe(500);
    expect(alert.reason.endsWith('…')).toBe(true);
    expect(alert.openedAt).not.toBe(long.dueAt); // 同一条告警被更新而非重建
  });

  test('completed + inconclusive：只解决 run_failed，不建 regression、不动既有 regression、重置 failures', async () => {
    const ctx = setup('finalize-inconclusive');
    const s = mkInterval(ctx, 10, { workspaceId: 'ws-1' });

    const blocked = await fireAndSettle(ctx, s.id, (id, _due, ws) => completedRun(id, ws, 'blocked'));
    const failed = await fireAndSettle(ctx, s.id, (id, _due, ws) => failedRun(id, ws, '运行器失败'));
    let alerts = ctx.svc.listAlerts().alerts;
    expect(alerts.length).toBe(2);
    const regBefore = alerts.find((a) => a.kind === 'regression')!;
    const rfBefore = alerts.find((a) => a.kind === 'run_failed')!;
    expect(rfBefore.status).toBe('open');
    expect(ctx.svc.getSchedule(s.id)!.consecutiveFailures).toBe(1);

    const inc = await fireAndSettle(ctx, s.id, (id, _due, ws) =>
      completedRun(id, ws, 'inconclusive', { verdictReason: '没有可用基线' })
    );
    const cur = ctx.svc.getSchedule(s.id)!;
    expect(cur.lastVerdict).toBe('inconclusive');
    expect(cur.consecutiveFailures).toBe(0);
    expect(cur.lastError).toBeNull();
    expect(cur.running).toBe(false);
    expect(cur.enabled).toBe(true);

    alerts = ctx.svc.listAlerts().alerts;
    expect(alerts.length).toBe(2);
    const regAfter = alerts.find((a) => a.id === regBefore.id)!;
    expect(regAfter).toEqual(regBefore); // 既有 regression 完全未动
    expect(regAfter.status).toBe('open');
    expect(regAfter.runId).toBe(blocked.runId);
    expect(regAfter.updatedAt).toBe(blocked.dueAt);
    const rfAfter = alerts.find((a) => a.id === rfBefore.id)!;
    expect(rfAfter.status).toBe('resolved');
    expect(rfAfter.resolvedAt).toBe(inc.dueAt);
    expect(rfAfter.resolvedRunId).toBe(inc.runId);
    expect(rfAfter.updatedAt).toBe(inc.dueAt);
    expect(rfAfter.runId).toBe(failed.runId);
    const list = ctx.svc.listAlerts();
    expect(list.activeCount).toBe(1);
    expect(list.alerts.filter((a) => a.kind === 'regression').length).toBe(1);
    expect(list.alerts.filter((a) => a.kind === 'run_failed').length).toBe(1);

    // 首次运行即 inconclusive：不创建任何告警
    ctx.svc.updateSchedule(s.id, { enabled: false }); // 避免同刻与 s2 一并触发
    const s2 = ctx.svc.createSchedule({ workspaceId: 'ws-2', triggerType: 'interval', intervalMinutes: 10 });
    await fireAndSettle(ctx, s2.id, (id, _due, ws) =>
      completedRun(id, ws, 'inconclusive', { verdictReason: '没有可用基线' })
    );
    expect(ctx.svc.getSchedule(s2.id)!.lastVerdict).toBe('inconclusive');
    expect(ctx.svc.getSchedule(s2.id)!.consecutiveFailures).toBe(0);
    expect(ctx.svc.listAlerts({ workspaceId: 'ws-2' })).toEqual({ alerts: [], activeCount: 0 });
    expect(ctx.svc.listAlerts({ workspaceId: 'ws-1' }).activeCount).toBe(1);
  });

  test('failed：新建/原地更新 run_failed（保留 acknowledged），保留 regression；连续 5 次自动暂停', async () => {
    const ctx = setup('finalize-failed');
    const s = mkInterval(ctx, 10);

    // 1) 首次 failed，verdictReason 为空 → 默认原因
    const f1 = await fireAndSettle(ctx, s.id, (id, _due, ws) => failedRun(id, ws, ''));
    let alerts = ctx.svc.listAlerts().alerts;
    expect(alerts.length).toBe(1);
    const alertId = alerts[0].id;
    expect(alerts[0]).toMatchObject({
      workspaceId: 'ws-1',
      scheduleId: s.id,
      scheduleName: s.name,
      kind: 'run_failed',
      status: 'open',
      runId: f1.runId,
      reason: '评测运行失败',
      total: 2,
      passed: 1,
      failed: 0,
      error: 0,
      skipped: 1,
      regressions: 0,
      passRate: 0.5,
      baselineRunId: null,
      openedAt: f1.dueAt,
      updatedAt: f1.dueAt,
      acknowledgedAt: null,
      resolvedAt: null,
      resolvedRunId: null,
    });
    let cur = ctx.svc.getSchedule(s.id)!;
    expect(cur.lastVerdict).toBe('inconclusive');
    expect(cur.consecutiveFailures).toBe(1);
    expect(cur.lastError).toBe('评测运行失败');
    expect(cur.enabled).toBe(true);
    expect(cur.autoPausedAt).toBeNull();
    expect(cur.nextRunAt).toBe(f1.dueAt + 10 * 60000);

    // 2) 确认后再次 failed（超长原因）：同一告警原地更新，保持 acknowledged/openedAt，原因截断
    ctx.advance(1000);
    const ackAt = ctx.clock();
    ctx.svc.ackAlert(alertId);
    const f2 = await fireAndSettle(ctx, s.id, (id, _due, ws) => failedRun(id, ws, 'E'.repeat(700)));
    alerts = ctx.svc.listAlerts().alerts;
    expect(alerts.length).toBe(1);
    expect(alerts[0].id).toBe(alertId);
    expect(alerts[0].status).toBe('acknowledged');
    expect(alerts[0].acknowledgedAt).toBe(ackAt);
    expect(alerts[0].openedAt).toBe(f1.dueAt);
    expect(alerts[0].updatedAt).toBe(f2.dueAt);
    expect(alerts[0].runId).toBe(f2.runId);
    expect(alerts[0].reason.length).toBe(500);
    expect(alerts[0].reason.endsWith('…')).toBe(true);
    expect(alerts[0].resolvedAt).toBeNull();
    expect(alerts[0].resolvedRunId).toBeNull();
    cur = ctx.svc.getSchedule(s.id)!;
    expect(cur.consecutiveFailures).toBe(2);
    expect(cur.lastError).toBe(alerts[0].reason);
    expect(cur.enabled).toBe(true);

    // 3) 第 3、4 次 failed：仍在运行，未暂停
    await fireAndSettle(ctx, s.id, (id, _due, ws) => failedRun(id, ws, '失败 3'));
    await fireAndSettle(ctx, s.id, (id, _due, ws) => failedRun(id, ws, '失败 4'));
    cur = ctx.svc.getSchedule(s.id)!;
    expect(cur.consecutiveFailures).toBe(4);
    expect(cur.enabled).toBe(true);
    expect(cur.nextRunAt).not.toBeNull();
    expect(cur.autoPausedAt).toBeNull();

    // 4) 第 5 次 failed：自动暂停；告警仍原地更新
    const f5 = await fireAndSettle(ctx, s.id, (id, _due, ws) => failedRun(id, ws, '失败 5'));
    cur = ctx.svc.getSchedule(s.id)!;
    expect(cur.consecutiveFailures).toBe(5);
    expect(cur.enabled).toBe(false);
    expect(cur.nextRunAt).toBeNull();
    expect(cur.autoPausedAt).toBe(f5.dueAt);
    expect(cur.lastError).toBe('失败 5');
    expect(cur.lastVerdict).toBe('inconclusive');
    expect(cur.running).toBe(false);
    alerts = ctx.svc.listAlerts().alerts;
    expect(alerts.length).toBe(1);
    expect(alerts[0].id).toBe(alertId);
    expect(alerts[0].status).toBe('acknowledged');
    expect(alerts[0].runId).toBe(f5.runId);
    expect(alerts[0].reason).toBe('失败 5');
    expect(alerts[0].updatedAt).toBe(f5.dueAt);
    expect(ctx.svc.listAlerts().activeCount).toBe(1);

    // 暂停后到点不再触发
    const callsBefore = ctx.stub.startCalls.length;
    expect(await ctx.svc.tick(f5.dueAt + 10 * 60000 + 1)).toEqual([]);
    expect(ctx.stub.startCalls.length).toBe(callsBefore);

    // 5) regression 告警在 failed 后必须保留（不做任何 resolve/更新）
    const s2 = ctx.svc.createSchedule({ workspaceId: 'ws-2', triggerType: 'interval', intervalMinutes: 10 });
    const blocked = await fireAndSettle(ctx, s2.id, (id, _due, ws) => completedRun(id, ws, 'blocked'));
    const regBefore = ctx.svc.listAlerts({ workspaceId: 'ws-2' }).alerts[0];
    expect(regBefore.kind).toBe('regression');
    expect(regBefore.status).toBe('open');
    const failed2 = await fireAndSettle(ctx, s2.id, (id, _due, ws) => failedRun(id, ws, '运行器失败'));
    const ws2Alerts = ctx.svc.listAlerts({ workspaceId: 'ws-2' }).alerts;
    expect(ws2Alerts.length).toBe(2);
    expect(ctx.svc.listAlerts({ workspaceId: 'ws-2' }).activeCount).toBe(2);
    const regAfter = ws2Alerts.find((a) => a.kind === 'regression')!;
    expect(regAfter).toEqual(regBefore);
    expect(regAfter.status).toBe('open');
    expect(regAfter.runId).toBe(blocked.runId);
    expect(regAfter.resolvedAt).toBeNull();
    const rfAfter = ws2Alerts.find((a) => a.kind === 'run_failed')!;
    expect(rfAfter.status).toBe('open');
    expect(rfAfter.runId).toBe(failed2.runId);
    expect(ctx.svc.getSchedule(s2.id)!.consecutiveFailures).toBe(1);
    expect(ctx.svc.getSchedule(s2.id)!.enabled).toBe(true);
  });

  test('waitForRun 抛异常或返回 null：走基础设施失败路径（累加、run_failed、可自动暂停），running 总被释放', async () => {
    const ctx = setup('finalize-wait-error');
    const s = mkInterval(ctx, 10);

    // 1) 等待抛异常 → run_failed 告警（runId 指向本轮），计数 1
    const r1 = await fireAndSettle(ctx, s.id, () => ({ reject: new Error('wait 通道断开') }));
    let alerts = ctx.svc.listAlerts().alerts;
    expect(alerts.length).toBe(1);
    const alertId = alerts[0].id;
    expect(alerts[0]).toMatchObject({
      kind: 'run_failed',
      status: 'open',
      runId: r1.runId,
      reason: 'wait 通道断开',
      total: 0,
      passed: 0,
      failed: 0,
      error: 0,
      skipped: 0,
      regressions: 0,
      passRate: null,
      baselineRunId: null,
      openedAt: r1.dueAt,
      updatedAt: r1.dueAt,
    });
    let cur = ctx.svc.getSchedule(s.id)!;
    expect(cur.running).toBe(false);
    expect(cur.consecutiveFailures).toBe(1);
    expect(cur.lastError).toBe('wait 通道断开');
    expect(cur.lastVerdict).toBe('inconclusive');
    expect(cur.enabled).toBe(true);

    // 2) 随后 pass：run_failed 被恢复，计数清零
    const r2 = await fireAndSettle(ctx, s.id, (id, _due, ws) => completedRun(id, ws, 'pass'));
    alerts = ctx.svc.listAlerts().alerts;
    expect(alerts[0].id).toBe(alertId);
    expect(alerts[0].status).toBe('resolved');
    expect(alerts[0].resolvedRunId).toBe(r2.runId);
    expect(alerts[0].resolvedAt).toBe(r2.dueAt);
    cur = ctx.svc.getSchedule(s.id)!;
    expect(cur.consecutiveFailures).toBe(0);
    expect(cur.lastError).toBeNull();
    expect(cur.lastVerdict).toBe('pass');
    expect(ctx.svc.listAlerts().activeCount).toBe(0);

    // 3) waitForRun resolve null：视作失败，新建 run_failed（默认原因、空统计），不崩溃
    const r3 = await fireAndSettle(ctx, s.id, () => ({ resolveNull: true }));
    alerts = ctx.svc.listAlerts().alerts;
    expect(alerts.length).toBe(2);
    const nullAlert = alerts.find((a) => a.status === 'open')!;
    expect(nullAlert.kind).toBe('run_failed');
    expect(nullAlert.runId).toBe(r3.runId);
    expect(nullAlert.reason).toBe('评测运行失败');
    expect(nullAlert.total).toBe(0);
    expect(nullAlert.passRate).toBeNull();
    expect(nullAlert.openedAt).toBe(r3.dueAt);
    cur = ctx.svc.getSchedule(s.id)!;
    expect(cur.running).toBe(false);
    expect(cur.consecutiveFailures).toBe(1);
    expect(cur.lastError).toBe('评测运行失败');
    expect(cur.lastVerdict).toBe('inconclusive');
    expect(cur.enabled).toBe(true);

    // 4) 连续等待异常：第 5 次（含之前的 1 次计数）自动暂停
    let lastDue = 0;
    for (let i = 2; i <= 5; i += 1) {
      const r = await fireAndSettle(ctx, s.id, () => ({ reject: new Error(`等待失败 #${i}`) }));
      lastDue = r.dueAt;
      const sc = ctx.svc.getSchedule(s.id)!;
      expect(sc.consecutiveFailures).toBe(i);
      expect(sc.running).toBe(false);
    }
    cur = ctx.svc.getSchedule(s.id)!;
    expect(cur.consecutiveFailures).toBe(5);
    expect(cur.enabled).toBe(false);
    expect(cur.nextRunAt).toBeNull();
    expect(cur.autoPausedAt).toBe(lastDue);
    expect(cur.lastError).toBe('等待失败 #5');
    expect(ctx.svc.listAlerts().activeCount).toBe(1); // 仍是同一条 run_failed 告警（null 时新建后被原地更新）
    const open = ctx.svc.listAlerts().alerts.find((a) => a.status === 'open')!;
    expect(open.runId).toBe(ctx.stub.last().id);
    // 共 7 轮运行（r1 异常、r2 pass、r3 null、第 2..5 次异常），每轮都 waitForRun 一次
    expect(ctx.stub.waitCalls.length).toBe(7);
  });

  test('计划在运行中被删除：finalize 不崩溃、不再写告警/计划、不改动其他计划；启动期间被删除同样收口', async () => {
    const ctx = setup('finalize-deleted');
    const s = mkInterval(ctx, 10, { workspaceId: 'ws-1' });
    const other = mkInterval(ctx, 60, { workspaceId: 'ws-2' });
    const otherBefore = ctx.svc.getSchedule(other.id)!;

    // A) 运行启动成功后、收口前删除计划
    ctx.setClock(s.nextRunAt as number);
    expect(await ctx.svc.tick()).toEqual([s.id]);
    const p = ctx.stub.last();
    expect(p.workspaceId).toBe('ws-1');
    expect(ctx.svc.getSchedule(s.id)!.running).toBe(true);
    expect(ctx.svc.deleteSchedule(s.id)).toEqual({ ok: true });
    expect(ctx.svc.getSchedule(s.id)).toBeNull();
    const eventsAfterDelete = ctx.events.length;

    ctx.stub.finish(p, completedRun(p.id, 'ws-1', 'blocked'));
    await waitFor(() => (ctx.svc as any).running.size === 0);
    // finalize 不再广播（changed=false），也不再创建告警
    expect(ctx.events.length).toBe(eventsAfterDelete);
    expect(ctx.svc.listSchedules().map((x) => x.id)).toEqual([other.id]);
    expect(ctx.svc.listAlerts({ workspaceId: 'ws-1' })).toEqual({ alerts: [], activeCount: 0 });
    expect(ctx.svc.getSchedule(other.id)).toEqual(otherBefore);

    // B) startRun 挂起期间删除计划
    const s2 = mkInterval(ctx, 10, { workspaceId: 'ws-1' });
    const due2 = s2.nextRunAt as number;
    ctx.setClock(due2);
    ctx.stub.startGate = deferred<void>();
    const callsBefore = ctx.stub.startCalls.length;
    const tickPromise = ctx.svc.tick();
    await waitFor(() => ctx.stub.startCalls.length === callsBefore + 1);
    // 该计划已被 starting 占用：并发的 runNow 被 409 拒绝
    await expect(ctx.svc.runNow(s2.id)).rejects.toThrow('该定时回归正在运行');
    expect(ctx.svc.deleteSchedule(s2.id)).toEqual({ ok: true });
    ctx.stub.startGate.resolve();
    ctx.stub.startGate = null;
    expect(await tickPromise).toEqual([]);
    const p2 = ctx.stub.last();
    // 运行已被评测服务启动：仍由本服务管理直至收口，但不再写计划/告警
    expect((ctx.svc as any).running.get(s2.id)).toBe(p2.id);
    ctx.stub.finish(p2, completedRun(p2.id, 'ws-1', 'regression' as any));
    await waitFor(() => (ctx.svc as any).running.size === 0);
    expect(ctx.svc.listSchedules().map((x) => x.id)).toEqual([other.id]);
    expect(ctx.svc.listAlerts({ workspaceId: 'ws-1' })).toEqual({ alerts: [], activeCount: 0 });
    expect(ctx.svc.getSchedule(other.id)).toEqual(otherBefore);

    // C) 失败运行在计划删除后收口：同样不写告警
    const s3 = mkInterval(ctx, 10, { workspaceId: 'ws-1' });
    ctx.setClock(s3.nextRunAt as number);
    expect(await ctx.svc.tick()).toEqual([s3.id]);
    const p3 = ctx.stub.last();
    ctx.svc.deleteSchedule(s3.id);
    ctx.stub.failWait(p3, new Error('运行器崩溃'));
    await waitFor(() => (ctx.svc as any).running.size === 0);
    expect(ctx.svc.listAlerts({ workspaceId: 'ws-1' })).toEqual({ alerts: [], activeCount: 0 });
    expect(ctx.svc.listSchedules().map((x) => x.id)).toEqual([other.id]);
  });
});

// ================================================================ 5. runNow

describe('runNow 手动立即运行', () => {
  test('未知计划 404；返回运行中摘要与 running=true；运行中再次 runNow 409、tick 跳过；完成后可再次运行', async () => {
    const ctx = setup('runnow-basic');
    await expect(ctx.svc.runNow('no-such-id')).rejects.toThrow(NotFoundError);
    await expect(ctx.svc.runNow('')).rejects.toThrow('定时回归计划不存在');

    const s = mkInterval(ctx, 10);
    const first = await ctx.svc.runNow(s.id);
    expect(first.runId).toBe('run-1');
    expect(first.run.trigger).toBe('gate');
    expect(first.run.workspaceId).toBe('ws-1');
    expect(first.run.status).toBe('running');
    expect(ctx.stub.startCalls).toEqual([{ workspaceId: 'ws-1', trigger: 'gate' }]);
    expect(ctx.events).toEqual(['ws-1', 'ws-1']);

    let cur = ctx.svc.getSchedule(s.id)!;
    expect(cur.running).toBe(true);
    expect(cur.lastRunId).toBe('run-1');
    expect(cur.lastRunAt).toBe(NOW);
    expect(cur.lastError).toBeNull();
    expect(cur.nextRunAt).toBe(NOW + 600000); // 未到期计划排期不变
    expect(ctx.stub.waitCalls).toEqual(['run-1']);

    // 运行中再次 runNow（含被服务提前写成 running 的状态）：409
    await expect(ctx.svc.runNow(s.id)).rejects.toThrow(ConflictError);
    try {
      await ctx.svc.runNow(s.id);
    } catch (err: any) {
      expect(err.message).toBe('该定时回归正在运行');
    }
    expect(ctx.stub.startCalls.length).toBe(1);

    // 运行中即使到点，tick 也跳过且不改 nextRunAt
    const due = NOW + 600000;
    ctx.setClock(due);
    expect(await ctx.svc.tick()).toEqual([]);
    expect(ctx.stub.startCalls.length).toBe(1);
    expect(ctx.svc.getSchedule(s.id)!.nextRunAt).toBe(due);

    // 收口为 blocked → 生成 regression 告警，running 释放
    const pending = ctx.stub.last();
    ctx.stub.finish(pending, completedRun('run-1', 'ws-1', 'blocked'));
    await waitFor(() => ctx.svc.getSchedule(s.id)!.running === false);
    cur = ctx.svc.getSchedule(s.id)!;
    expect(cur.lastVerdict).toBe('blocked');
    expect(ctx.svc.listAlerts().activeCount).toBe(1);
    expect(ctx.svc.listAlerts().alerts[0].runId).toBe('run-1');

    // 完成后可再次运行 → pass 恢复告警
    const second = await ctx.svc.runNow(s.id);
    expect(second.runId).toBe('run-2');
    expect(ctx.svc.getSchedule(s.id)!.running).toBe(true);
    expect(ctx.svc.getSchedule(s.id)!.lastRunId).toBe('run-2');
    ctx.stub.finish(ctx.stub.last(), completedRun('run-2', 'ws-1', 'pass'));
    await waitFor(() => ctx.svc.getSchedule(s.id)!.running === false);
    expect(ctx.svc.getSchedule(s.id)!.lastVerdict).toBe('pass');
    expect(ctx.svc.listAlerts().activeCount).toBe(0);
    expect(ctx.svc.listAlerts().alerts[0].resolvedRunId).toBe('run-2');
  });

  test('disabled 计划可手动运行且 nextRunAt 保持 null；到期计划手动运行把 nextRunAt 推到 now 之后（interval 与 cron）', async () => {
    const ctx = setup('runnow-schedule');
    // 1) 停用计划
    const disabled = mkInterval(ctx, 5, { workspaceId: 'ws-2', enabled: false });
    const r1 = await ctx.svc.runNow(disabled.id);
    expect(r1.runId).toBe('run-1');
    let d = ctx.svc.getSchedule(disabled.id)!;
    expect(d.running).toBe(true);
    expect(d.enabled).toBe(false);
    expect(d.nextRunAt).toBeNull();
    expect(d.lastRunId).toBe('run-1');
    expect(d.lastRunAt).toBe(NOW);
    ctx.stub.finish(ctx.stub.last(), completedRun('run-1', 'ws-2', 'pass'));
    await waitFor(() => ctx.svc.getSchedule(disabled.id)!.running === false);
    d = ctx.svc.getSchedule(disabled.id)!;
    expect(d.enabled).toBe(false);
    expect(d.nextRunAt).toBeNull();

    // 2) 到期（已过期）的 interval 计划：手动运行后 nextRunAt = now + interval，随后的 tick 不会重复触发
    const duePlan = mkInterval(ctx, 10, { workspaceId: 'ws-1' });
    expect(duePlan.nextRunAt).toBe(NOW + 600000);
    const late = NOW + 600000 + 1234;
    ctx.setClock(late);
    const r2 = await ctx.svc.runNow(duePlan.id);
    expect(r2.runId).toBe('run-2');
    let dueCur = ctx.svc.getSchedule(duePlan.id)!;
    expect(dueCur.running).toBe(true);
    expect(dueCur.nextRunAt).toBe(late + 600000);
    expect(dueCur.lastRunAt).toBe(late);
    expect(dueCur.lastRunId).toBe('run-2');
    expect(await ctx.svc.tick(late)).toEqual([]);
    expect(ctx.stub.startCalls.length).toBe(2);
    ctx.stub.finish(ctx.stub.last(), completedRun('run-2', 'ws-1', 'pass'));
    await waitFor(() => ctx.svc.getSchedule(duePlan.id)!.running === false);

    // 3) 未到期的计划：nextRunAt 不变
    const futurePlan = mkInterval(ctx, 10, { workspaceId: 'ws-1' });
    const futureNext = futurePlan.nextRunAt as number;
    ctx.setClock(late + 1000);
    const r3 = await ctx.svc.runNow(futurePlan.id);
    expect(r3.runId).toBe('run-3');
    expect(ctx.svc.getSchedule(futurePlan.id)!.nextRunAt).toBe(futureNext);
    await waitFor(() => true);
    ctx.stub.finish(ctx.stub.last(), completedRun('run-3', 'ws-1', 'pass'));
    await waitFor(() => ctx.svc.getSchedule(futurePlan.id)!.running === false);

    // 4) 到期的 cron 计划：手动运行后 nextRunAt 推进到下一次 cron 时刻
    ctx.svc.updateSchedule(duePlan.id, { enabled: false });
    ctx.svc.updateSchedule(futurePlan.id, { enabled: false });
    const base = new Date(2030, 0, 15, 8, 0, 0, 0).getTime();
    ctx.setClock(base);
    const cron = ctx.svc.createSchedule({ workspaceId: 'ws-1', triggerType: 'cron', cronExpr: '0 9 * * *' });
    const cronDue = cron.nextRunAt as number;
    expect(cronDue).toBe(new Date(2030, 0, 15, 9, 0, 0, 0).getTime());
    ctx.setClock(cronDue + 500);
    const r4 = await ctx.svc.runNow(cron.id);
    expect(r4.runId).toBe('run-4');
    const cronCur = ctx.svc.getSchedule(cron.id)!;
    expect(cronCur.nextRunAt).toBe(new Date(2030, 0, 16, 9, 0, 0, 0).getTime());
    expect(cronCur.nextRunAt as number).toBeGreaterThan(ctx.clock());
    expect(await ctx.svc.tick(cronDue + 500)).toEqual([]);
    expect(ctx.stub.startCalls.length).toBe(4);
    ctx.stub.finish(ctx.stub.last(), completedRun('run-4', 'ws-1', 'pass'));
    await waitFor(() => ctx.svc.getSchedule(cron.id)!.running === false);
  });

  test('startRun 抛错（409/400）原样抛出且不写计划；startRun 挂起期间并发 runNow 被 409 拒绝', async () => {
    const ctx = setup('runnow-errors');
    const s = mkInterval(ctx, 5);
    const before = ctx.svc.getSchedule(s.id)!;

    // 1) 挂起期间并发调用
    ctx.stub.startGate = deferred<void>();
    const p1 = ctx.svc.runNow(s.id);
    await waitFor(() => ctx.stub.startCalls.length === 1);
    await expect(ctx.svc.runNow(s.id)).rejects.toThrow('该定时回归正在运行');
    expect(ctx.stub.startCalls.length).toBe(1);
    ctx.stub.startGate.resolve();
    ctx.stub.startGate = null;
    const first = await p1;
    expect(first.runId).toBe('run-1');
    expect(ctx.svc.getSchedule(s.id)!.running).toBe(true);
    ctx.stub.finish(ctx.stub.last(), completedRun('run-1', 'ws-1', 'pass'));
    await waitFor(() => ctx.svc.getSchedule(s.id)!.running === false);
    const afterFirst = ctx.svc.getSchedule(s.id)!;

    // 2) startRun 抛 ConflictError：原样抛出，计划不变、不广播
    const eventsBefore = ctx.events.length;
    ctx.stub.startErrorFor = () => new ConflictError('该工作区已有评测在运行');
    await expect(ctx.svc.runNow(s.id)).rejects.toThrow(ConflictError);
    let cur = ctx.svc.getSchedule(s.id)!;
    expect(cur.running).toBe(false);
    expect(cur.lastRunId).toBe(afterFirst.lastRunId);
    expect(cur.lastRunAt).toBe(afterFirst.lastRunAt);
    expect(cur.lastError).toBeNull();
    expect(cur.updatedAt).toBe(afterFirst.updatedAt);
    expect(ctx.events.length).toBe(eventsBefore);

    // 3) startRun 抛 BadRequestError：原样抛出，计划不变
    ctx.stub.startErrorFor = () => new BadRequestError('该工作区没有启用的评测用例');
    await expect(ctx.svc.runNow(s.id)).rejects.toThrow(BadRequestError);
    await expect(ctx.svc.runNow(s.id)).rejects.toThrow('该工作区没有启用的评测用例');
    cur = ctx.svc.getSchedule(s.id)!;
    expect(cur.running).toBe(false);
    expect(cur.lastRunId).toBe(afterFirst.lastRunId);
    expect(cur.lastError).toBeNull();
    expect(ctx.events.length).toBe(eventsBefore);

    // 4) 失败后 starting 已释放：冲突解除即可再次运行
    ctx.stub.startErrorFor = null;
    const third = await ctx.svc.runNow(s.id);
    expect(third.runId).toBe('run-2');
    expect(ctx.svc.getSchedule(s.id)!.running).toBe(true);
    ctx.stub.finish(ctx.stub.last(), completedRun('run-2', 'ws-1', 'pass'));
    await waitFor(() => ctx.svc.getSchedule(s.id)!.running === false);
    // 之前未到期的排期保持原值（未发生重复推进）
    expect(ctx.svc.getSchedule(s.id)!.nextRunAt).toBe(before.nextRunAt);
  });
});

// ================================================================ 6. 告警查询、确认与删除计划

describe('listAlerts / ackAlert / deleteSchedule', () => {
  test('listAlerts：排序 updatedAt DESC, openedAt DESC；limit 默认 50、钳制 1..100；activeOnly；activeCount 独立；workspace 过滤', () => {
    const ctx = setup('alerts-list');
    const a1 = insertAlert(ctx.store, { workspaceId: 'ws-1', status: 'open', kind: 'regression', updatedAt: 100, openedAt: 10 });
    const a2 = insertAlert(ctx.store, { workspaceId: 'ws-1', status: 'acknowledged', kind: 'run_failed', updatedAt: 200, openedAt: 20, acknowledgedAt: 150 });
    const a3 = insertAlert(ctx.store, { workspaceId: 'ws-1', status: 'resolved', kind: 'regression', updatedAt: 300, openedAt: 30, resolvedAt: 300, resolvedRunId: 'r3' });
    const a4 = insertAlert(ctx.store, { workspaceId: 'ws-1', status: 'open', kind: 'regression', updatedAt: 200, openedAt: 40 });
    const a5 = insertAlert(ctx.store, { workspaceId: 'ws-2', status: 'open', kind: 'run_failed', updatedAt: 400, openedAt: 50 });
    const a6 = insertAlert(ctx.store, { workspaceId: 'ws-2', status: 'resolved', kind: 'regression', updatedAt: 500, openedAt: 60, resolvedAt: 500, resolvedRunId: 'r6' });

    const ids = (r: { alerts: EvalAlert[] }) => r.alerts.map((a) => a.id);

    // 缺省：之后由 updatedAt DESC、再 openedAt DESC；activeCount 为全局活跃数（open + acknowledged）
    const all = ctx.svc.listAlerts();
    expect(ids(all)).toEqual([a6.id, a5.id, a3.id, a4.id, a2.id, a1.id]);
    expect(all.activeCount).toBe(4); // a1, a2, a4, a5
    expect(all.alerts.every((a) => typeof a.scheduleName === 'string' && a.scheduleName.length > 0)).toBe(true);

    // workspace 过滤：只含该工作区告警，activeCount 同为该工作区口径（不受 limit 影响）
    const ws1 = ctx.svc.listAlerts({ workspaceId: 'ws-1' });
    expect(ids(ws1)).toEqual([a3.id, a4.id, a2.id, a1.id]);
    expect(ws1.activeCount).toBe(3);
    const ws2 = ctx.svc.listAlerts({ workspaceId: 'ws-2' });
    expect(ids(ws2)).toEqual([a6.id, a5.id]);
    expect(ws2.activeCount).toBe(1);

    // limit 钳制与默认
    expect(ids(ctx.svc.listAlerts({ limit: 2 }))).toEqual([a6.id, a5.id]);
    expect(ctx.svc.listAlerts({ limit: 2 }).activeCount).toBe(4);
    expect(ids(ctx.svc.listAlerts({ limit: 0 }))).toEqual([a6.id]);
    expect(ids(ctx.svc.listAlerts({ limit: -5 }))).toEqual([a6.id]);
    expect(ctx.svc.listAlerts({ limit: 1000 }).alerts.length).toBe(6);
    expect(ids(ctx.svc.listAlerts({ limit: '2' as any }))).toEqual([a6.id, a5.id]);
    expect(ctx.svc.listAlerts({ limit: NaN }).alerts.length).toBe(6);
    expect(ctx.svc.listAlerts({ limit: undefined }).alerts.length).toBe(6);
    expect(ctx.svc.listAlerts({ limit: 'abc' as any }).alerts.length).toBe(6);
    expect(ctx.svc.listAlerts({ limit: '' as any }).alerts.length).toBe(6);

    // activeOnly：只含 open/acknowledged；activeCount 不受 limit/activeOnly 影响
    const active = ctx.svc.listAlerts({ activeOnly: true });
    expect(ids(active)).toEqual([a5.id, a4.id, a2.id, a1.id]);
    expect(active.activeCount).toBe(4);
    const activeWs1Limited = ctx.svc.listAlerts({ workspaceId: 'ws-1', activeOnly: true, limit: 1 });
    expect(ids(activeWs1Limited)).toEqual([a4.id]);
    expect(activeWs1Limited.activeCount).toBe(3);
    expect(ctx.svc.listAlerts({ limit: 1, activeOnly: true }).activeCount).toBe(4);

    // workspaceId 空串视为未传；未知 workspace 返回空但 activeCount 为 0
    expect(ids(ctx.svc.listAlerts({ workspaceId: '' }))).toHaveLength(6);
    expect(ctx.svc.listAlerts({ workspaceId: '   ' }).activeCount).toBe(4);
    expect(ctx.svc.listAlerts({ workspaceId: 'no-such-ws' })).toEqual({ alerts: [], activeCount: 0 });
    // 不传参等价于空对象
    expect(ids(ctx.svc.listAlerts({}))).toEqual(ids(all));

    // 上限 100：插入 105 条已恢复告警后，默认 50、最大 100
    for (let i = 0; i < 105; i += 1) {
      insertAlert(ctx.store, {
        workspaceId: 'ws-2',
        status: 'resolved',
        kind: 'regression',
        updatedAt: 1000 + i,
        openedAt: 1000 + i,
        resolvedAt: 1000 + i,
        resolvedRunId: 'rx',
      });
    }
    expect(ctx.svc.listAlerts({ workspaceId: 'ws-2' }).alerts.length).toBe(50);
    expect(ctx.svc.listAlerts({ workspaceId: 'ws-2', limit: 1000 }).alerts.length).toBe(100);
    expect(ctx.svc.listAlerts({ workspaceId: 'ws-2', limit: 101 }).alerts.length).toBe(100);
    expect(ctx.svc.listAlerts({ workspaceId: 'ws-2', limit: 100 }).alerts.length).toBe(100);
    expect(ctx.svc.listAlerts({ workspaceId: 'ws-2' }).activeCount).toBe(1); // a5
    expect(ctx.svc.listAlerts({ workspaceId: 'ws-2', activeOnly: true, limit: 1 }).alerts[0].id).toBe(a5.id);
    expect(ctx.svc.listAlerts({ workspaceId: 'ws-2', activeOnly: true, limit: 1 }).activeCount).toBe(1);
  });

  test('ackAlert：open → acknowledged（写 acknowledgedAt/updatedAt=now 并 onChange）；已确认幂等；resolved → 400；未知 → 404', () => {
    const ctx = setup('alerts-ack');
    const open = insertAlert(ctx.store, { workspaceId: 'ws-1', status: 'open', openedAt: NOW - 50, updatedAt: NOW - 50 });
    const resolved = insertAlert(ctx.store, {
      workspaceId: 'ws-1',
      status: 'resolved',
      openedAt: NOW - 100,
      updatedAt: NOW - 10,
      resolvedAt: NOW - 10,
      resolvedRunId: 'r-old',
    });
    expect(ctx.events).toEqual([]);

    ctx.advance(5000);
    const ackedAt = ctx.clock();
    const acked = ctx.svc.ackAlert(open.id);
    expect(acked).toMatchObject({
      id: open.id,
      status: 'acknowledged',
      openedAt: NOW - 50,
      acknowledgedAt: ackedAt,
      updatedAt: ackedAt,
      resolvedAt: null,
      resolvedRunId: null,
    });
    expect(ctx.events).toEqual(['ws-1']);
    expect(ctx.store.getEvalAlertRow(open.id)).toEqual(acked);

    // 已确认：幂等返回，不改 acknowledgedAt/updatedAt，不重复广播
    ctx.advance(5000);
    const again = ctx.svc.ackAlert(open.id);
    expect(again).toEqual(acked);
    expect(again.acknowledgedAt).toBe(ackedAt);
    expect(again.updatedAt).toBe(ackedAt);
    expect(ctx.events).toEqual(['ws-1']);

    // 已恢复：400，且不改库
    const beforeResolved = ctx.store.getEvalAlertRow(resolved.id)!;
    expect(() => ctx.svc.ackAlert(resolved.id)).toThrow(BadRequestError);
    try {
      ctx.svc.ackAlert(resolved.id);
    } catch (err: any) {
      expect(err.message).toBe('告警已恢复，无需确认');
    }
    expect(ctx.store.getEvalAlertRow(resolved.id)).toEqual(beforeResolved);
    expect(ctx.events).toEqual(['ws-1']);

    // 未知 id
    for (const id of ['no-such-alert', '', '   ']) {
      expect(() => ctx.svc.ackAlert(id)).toThrow(NotFoundError);
    }
    try {
      ctx.svc.ackAlert('no-such-alert');
    } catch (err: any) {
      expect(err.message).toBe('告警不存在');
    }
  });

  test('deleteSchedule：把该计划活跃告警（open/acknowledged、两种 kind）置 resolved 且 resolvedRunId=null；历史与已恢复告警保留；列表不含已删计划', () => {
    const ctx = setup('delete-schedule');
    const p1 = mkInterval(ctx, 5, { workspaceId: 'ws-1', name: '待删除计划' });
    const p2 = mkInterval(ctx, 5, { workspaceId: 'ws-2', name: '保留计划' });

    const activeAck = insertAlert(ctx.store, {
      workspaceId: 'ws-1',
      scheduleId: p1.id,
      scheduleName: '待删除计划',
      kind: 'regression',
      status: 'acknowledged',
      acknowledgedAt: NOW + 5,
      updatedAt: NOW + 5,
      openedAt: NOW - 500,
      runId: 'run-a',
    });
    const activeOpen = insertAlert(ctx.store, {
      workspaceId: 'ws-1',
      scheduleId: p1.id,
      scheduleName: '待删除计划',
      kind: 'run_failed',
      status: 'open',
      updatedAt: NOW + 6,
      openedAt: NOW - 400,
      runId: 'run-b',
    });
    const oldResolved = insertAlert(ctx.store, {
      workspaceId: 'ws-1',
      scheduleId: p1.id,
      scheduleName: '待删除计划',
      kind: 'regression',
      status: 'resolved',
      openedAt: NOW - 5000,
      updatedAt: NOW - 100,
      acknowledgedAt: NOW - 4000,
      resolvedAt: NOW - 100,
      resolvedRunId: 'run-old',
      runId: 'run-old',
    });
    const p2Active = insertAlert(ctx.store, {
      workspaceId: 'ws-2',
      scheduleId: p2.id,
      scheduleName: '保留计划',
      kind: 'regression',
      status: 'open',
      openedAt: NOW - 50,
      updatedAt: NOW - 50,
      runId: 'run-p2',
    });

    expect(ctx.svc.listSchedules().map((s) => s.id).sort()).toEqual([p1.id, p2.id].sort());
    expect(ctx.svc.listSchedules('ws-1').map((s) => s.id)).toEqual([p1.id]);

    ctx.setClock(NOW + 10_000);
    const eventsBefore = ctx.events.length;
    expect(ctx.svc.deleteSchedule(p1.id)).toEqual({ ok: true });
    expect(ctx.events.length).toBe(eventsBefore + 1);
    expect(ctx.events[ctx.events.length - 1]).toBe('ws-1');

    // 计划已删：列表/单个查询都不再出现
    expect(ctx.svc.getSchedule(p1.id)).toBeNull();
    expect(ctx.svc.listSchedules().map((s) => s.id)).toEqual([p2.id]);
    expect(ctx.svc.listSchedules('ws-1')).toEqual([]);

    // 活跃告警（两种 kind、混合状态）被收口：resolved / resolvedRunId=null / 时间=now
    const now = ctx.clock();
    const ackAfter = ctx.store.getEvalAlertRow(activeAck.id)!;
    expect(ackAfter).toMatchObject({
      status: 'resolved',
      resolvedAt: now,
      resolvedRunId: null,
      updatedAt: now,
      openedAt: activeAck.openedAt,
      acknowledgedAt: activeAck.acknowledgedAt,
      runId: 'run-a',
    });
    const openAfter = ctx.store.getEvalAlertRow(activeOpen.id)!;
    expect(openAfter).toMatchObject({
      status: 'resolved',
      resolvedAt: now,
      resolvedRunId: null,
      updatedAt: now,
      openedAt: activeOpen.openedAt,
      acknowledgedAt: null,
      runId: 'run-b',
    });

    // 历史保留：已恢复告警原样不动；该计划共 3 条告警仍在库中
    expect(ctx.store.getEvalAlertRow(oldResolved.id)).toEqual(oldResolved);
    const listed = ctx.svc.listAlerts();
    expect(listed.alerts.length).toBe(4);
    expect(listed.alerts.filter((a) => a.scheduleId === p1.id).length).toBe(3);
    expect(listed.activeCount).toBe(1); // 仅剩 ws-2 的 p2Active
    expect(listed.alerts.find((a) => a.id === p2Active.id)).toEqual(p2Active);
    expect(ctx.svc.listAlerts({ workspaceId: 'ws-1' })).toMatchObject({ activeCount: 0 });
    expect(ctx.svc.listAlerts({ workspaceId: 'ws-1', activeOnly: true }).alerts).toEqual([]);
    expect(ctx.svc.listAlerts({ workspaceId: 'ws-1' }).alerts.every((a) => a.status === 'resolved')).toBe(true);

    // 幂等边界：再次删除 → 404，不重复广播
    const ev = ctx.events.length;
    expect(() => ctx.svc.deleteSchedule(p1.id)).toThrow(NotFoundError);
    try {
      ctx.svc.deleteSchedule(p1.id);
    } catch (err: any) {
      expect(err.message).toBe('定时回归计划不存在');
    }
    expect(ctx.events.length).toBe(ev);
    expect(() => ctx.svc.deleteSchedule('')).toThrow(NotFoundError);

    // 删除第二个计划：其活跃告警同样收口（resolvedRunId=null），之后 activeCount=0
    ctx.setClock(NOW + 20_000);
    expect(ctx.svc.deleteSchedule(p2.id)).toEqual({ ok: true });
    expect(ctx.events[ctx.events.length - 1]).toBe('ws-2');
    expect(ctx.store.getEvalAlertRow(p2Active.id)).toMatchObject({
      status: 'resolved',
      resolvedAt: NOW + 20_000,
      resolvedRunId: null,
      updatedAt: NOW + 20_000,
    });
    expect(ctx.svc.listSchedules()).toEqual([]);
    expect(ctx.svc.listAlerts().activeCount).toBe(0);
    expect(ctx.svc.listAlerts().alerts.length).toBe(4);
  });
});

// ================================================================ 7. 启动恢复

describe('recoverInterruptedEvalRuns 启动恢复', () => {
  test('running 行 → failed/inconclusive，endedAt/durationMs/统计按 items 重算；completed/failed 行不动；二次调用返回 0；随后可重新 startRun', async () => {
    const store = freshStore('recover');
    const wsDir = path.join(tmpBase, 'recover-ws');
    fs.mkdirSync(wsDir, { recursive: true });
    const wsId = 'ws-recover';
    store.insertWorkspace({
      id: wsId,
      name: '恢复工作区',
      path: wsDir,
      baseBranch: null,
      color: '#2c5f63',
      createdAt: NOW,
      updatedAt: NOW,
    });

    const mkItem = (
      caseId: string,
      position: number,
      status: EvalItemStatus,
      delta: EvalItemDelta,
      baselineStatus: EvalItemStatus | null = null
    ): EvalRunItem & { timeoutMs: number } => ({
      caseId,
      position,
      timeoutMs: 120000,
      title: `用例 ${caseId}`,
      command: 'echo ok',
      cwd: '.',
      status,
      exitCode: status === 'passed' ? 0 : status === 'failed' ? 1 : null,
      durationMs: status === 'skipped' ? null : 10,
      outputExcerpt: '',
      error: status === 'error' ? '执行器异常' : null,
      baselineStatus,
      delta,
    });

    // 遗留 running：初始统计故意写成“全部 passed”的错误值，恢复必须按 items 重算
    store.insertEvalRun(
      makeRunSummary('run-interrupted', wsId, {
        startedAt: 1000,
        total: 4,
        passed: 4,
        failed: 0,
        error: 0,
        skipped: 0,
        passRate: 1,
        verdict: 'pass',
        verdictReason: '',
      }),
      [
        mkItem('c1', 0, 'passed', 'same', 'passed'),
        mkItem('c2', 1, 'failed', 'regression', 'passed'),
        mkItem('c3', 2, 'error', 'unknown', null),
        mkItem('c4', 3, 'skipped', 'unknown', null),
      ]
    );

    // 已完成行（应原样不动）
    store.insertEvalRun(
      {
        ...makeRunSummary('run-completed', wsId, {
          status: 'completed',
          startedAt: 100,
          endedAt: 500,
          durationMs: 400,
          total: 1,
          passed: 1,
          passRate: 1,
          verdict: 'pass',
          verdictReason: '零回退',
          baselineSource: 'previous',
          baselineRunId: 'run-older',
        }),
      },
      []
    );
    // 已失败行（应原样不动）
    store.insertEvalRun(
      {
        ...makeRunSummary('run-failed', wsId, {
          status: 'failed',
          startedAt: 200,
          endedAt: 300,
          durationMs: 100,
          total: 1,
          skipped: 1,
          verdict: 'inconclusive',
          verdictReason: '原始失败原因',
        }),
      },
      []
    );

    const completedBefore = store.getEvalRunSummary('run-completed')!;
    const failedBefore = store.getEvalRunSummary('run-failed')!;
    expect(store.hasRunningEvalRun(wsId)).toBe(true);
    expect(store.listRunningEvalRuns().map((r) => r.id)).toEqual(['run-interrupted']);

    // 恢复
    expect(recoverInterruptedEvalRuns(store, 10_000)).toBe(1);
    const recovered = store.getEvalRunSummary('run-interrupted')!;
    expect(recovered).toMatchObject({
      id: 'run-interrupted',
      workspaceId: wsId,
      trigger: 'gate',
      status: 'failed',
      startedAt: 1000,
      endedAt: 10_000,
      durationMs: 9_000,
      total: 4,
      passed: 1,
      failed: 1,
      error: 1,
      skipped: 1,
      passRate: 0.25,
      regressions: 1,
      fixed: 0,
      same: 1,
      newCases: 0,
      verdict: 'inconclusive',
      verdictReason: '运行中断：服务重启，评测未完成',
    });
    // items 本身不被改写：未执行条目保持 skipped，不得当作 passed
    const items = store.listEvalRunItems('run-interrupted');
    expect(items.map((it) => it.status)).toEqual(['passed', 'failed', 'error', 'skipped']);
    expect(items.filter((it) => it.status === 'passed').length).toBe(1);

    // 已完成 / 已失败行不动
    expect(store.getEvalRunSummary('run-completed')).toEqual(completedBefore);
    expect(store.getEvalRunSummary('run-failed')).toEqual(failedBefore);

    // 幂等：第二次没有 running 行可恢复，返回 0，也不改任何行
    expect(recoverInterruptedEvalRuns(store, 20_000)).toBe(0);
    expect(store.getEvalRunSummary('run-interrupted')).toEqual(recovered);
    expect(store.listRunningEvalRuns()).toEqual([]);
    expect(store.hasRunningEvalRun(wsId)).toBe(false);

    // 启动恢复不会让遗留 running 永久阻塞新评测：真实 EvalService 在同一工作区可再次 startRun
    const passedExec: EvalExecFn = async () =>
      ({
        success: true,
        stdout: 'ok',
        stderr: '',
        metadata: {
          backend: 'local',
          backendSetting: 'local',
          exitCode: 0,
          signal: null,
          durationMs: 1,
          timedOut: false,
          aborted: false,
          truncated: false,
        },
      }) as any;
    const svc = new EvalService(store, { exec: passedExec });
    const created = await svc.createCase({ workspaceId: wsId, title: '恢复后用例', command: 'echo ok' });
    expect(created.workspaceId).toBe(wsId);
    const started = await svc.startRun({ workspaceId: wsId, trigger: 'manual' });
    expect(started.runId).not.toBe('run-interrupted');
    expect(started.run.status).toBe('running');
    const finished = await svc.waitForRun(started.runId);
    expect(finished.status).toBe('completed');
    expect(finished.total).toBe(1);
    expect(finished.passed).toBe(1);
    expect(finished.passRate).toBe(1);
    // 恢复后的历史行仍是 failed/inconclusive
    expect(store.getEvalRunSummary('run-interrupted')!.status).toBe('failed');
    expect(store.getEvalRunSummary('run-interrupted')!.verdict).toBe('inconclusive');
  });
});

// ================================================================ 8. HTTP 路由

describe('HTTP：/api/eval-schedules 与 /api/eval-alerts', () => {
  let httpTmp = '';
  let httpStore: WebStore;
  let httpStub: StubEvalService;
  let httpServer: http.Server | null = null;
  let httpCtx: WebAppContext | null = null;
  let httpRunner: WebRunner | null = null;
  let httpOrigin = '';
  let httpBase = '';
  let sseReq: http.ClientRequest | null = null;

  beforeEach(async () => {
    seq += 1;
    httpTmp = path.join(tmpBase, `http-${seq}`);
    fs.mkdirSync(httpTmp, { recursive: true });
    httpStore = new WebStore(path.join(httpTmp, 'data'));
    addWorkspace(httpStore, 'ws-1', 'HTTP 工作区');
    addWorkspace(httpStore, 'ws-2', 'HTTP 工作区二');
    httpStub = new StubEvalService();
    const mcp = new McpManager(httpStore, () => undefined);
    httpRunner = new WebRunner(httpStore, mcp, () => undefined);
    httpCtx = createWebApp(httpStore, mcp, httpRunner, {
      apiOnly: true,
      evalService: httpStub as unknown as EvalService,
    });
    httpServer = http.createServer(httpCtx.app);
    await new Promise<void>((resolve) => httpServer!.listen(0, '127.0.0.1', resolve));
    const addr = httpServer.address() as any;
    httpOrigin = `http://127.0.0.1:${addr.port}`;
    httpBase = `${httpOrigin}/api`;
  });

  afterEach(async () => {
    try {
      sseReq?.destroy();
    } catch {
      /* ignore */
    }
    sseReq = null;
    try {
      httpCtx?.closeSse();
    } catch {
      /* ignore */
    }
    if (httpServer) {
      const srv = httpServer;
      httpServer = null;
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
    try {
      await (httpRunner as any)?.shutdown?.();
    } catch {
      /* ignore */
    }
    httpRunner = null;
    httpCtx = null;
    try {
      httpStore.close();
    } catch {
      /* ignore */
    }
    rmQuiet(httpTmp);
  });

  async function call(method: string, pathname: string, payload?: unknown): Promise<{ status: number; body: any; headers: Headers }> {
    const res = await fetch(`${httpBase}${pathname}`, {
      method,
      headers: payload !== undefined ? { 'Content-Type': 'application/json' } : undefined,
      body: payload !== undefined ? JSON.stringify(payload) : undefined,
    });
    const text = await res.text();
    let body: any = text;
    try {
      body = JSON.parse(text);
    } catch {
      /* keep text */
    }
    return { status: res.status, body, headers: res.headers };
  }

  test('GET/POST /api/eval-schedules：200/404/400/201 与返回形状、no-store、广播 evals', async () => {
    const chunks: string[] = [];
    sseReq = http.get(`${httpOrigin}/api/events`, (res) => {
      res.setEncoding('utf8');
      res.on('data', (c: string) => chunks.push(c));
    });
    sseReq.on('error', () => undefined);
    await waitFor(() => chunks.join('').includes(': connected'));

    const empty = await call('GET', '/eval-schedules');
    expect(empty.status).toBe(200);
    expect(empty.body).toEqual({ schedules: [] });
    expect(empty.headers.get('cache-control') || '').toContain('no-store');
    expect((await call('GET', '/eval-schedules?workspaceId=')).body).toEqual({ schedules: [] });
    expect((await call('GET', '/eval-schedules?workspaceId=ws-2')).body).toEqual({ schedules: [] });

    // 校验：未知工作区 404；非法 trigger / interval / cron 400
    const missingWs = await call('POST', '/eval-schedules', { workspaceId: 'no-such-ws', triggerType: 'interval', intervalMinutes: 5 });
    expect(missingWs.status).toBe(404);
    expect(missingWs.body.error).toContain('工作区不存在');
    const noWs = await call('POST', '/eval-schedules', { triggerType: 'interval', intervalMinutes: 5 });
    expect(noWs.status).toBe(404);
    expect((await call('POST', '/eval-schedules', { workspaceId: 'ws-1', triggerType: 'manual' })).status).toBe(400);
    expect((await call('POST', '/eval-schedules', { workspaceId: 'ws-1', triggerType: 'interval', intervalMinutes: 0 })).status).toBe(400);
    expect((await call('POST', '/eval-schedules', { workspaceId: 'ws-1', triggerType: 'interval', intervalMinutes: 1.5 })).status).toBe(400);
    expect((await call('POST', '/eval-schedules', { workspaceId: 'ws-1', triggerType: 'cron', cronExpr: 'bad cron' })).status).toBe(400);
    expect((await call('POST', '/eval-schedules', { workspaceId: 'ws-1', triggerType: 'interval', intervalMinutes: 5, name: 'n'.repeat(81) })).status).toBe(400);
    // 请求体不是普通对象时按空对象处理（缺 workspaceId → 404），不崩溃
    expect((await call('POST', '/eval-schedules', [])).status).toBe(404);
    // JSON 原始值（字符串/数字等）被 express.json 严格模式拒绝 → 400
    expect((await call('POST', '/eval-schedules', 'hello')).status).toBe(400);

    // 创建
    const created = await call('POST', '/eval-schedules', {
      workspaceId: 'ws-1',
      name: '  接口定时回归  ',
      triggerType: 'interval',
      intervalMinutes: 15,
    });
    expect(created.status).toBe(201);
    const schedule = created.body.schedule;
    expect(schedule).toMatchObject({
      workspaceId: 'ws-1',
      workspaceName: 'HTTP 工作区',
      name: '接口定时回归',
      triggerType: 'interval',
      intervalMinutes: 15,
      cronExpr: null,
      enabled: true,
      lastRunAt: null,
      lastRunId: null,
      lastVerdict: null,
      lastError: null,
      consecutiveFailures: 0,
      autoPausedAt: null,
      running: false,
    });
    expect(typeof schedule.id).toBe('string');
    expect(typeof schedule.nextRunAt).toBe('number');
    expect(schedule.nextRunAt).toBeGreaterThan(Date.now() - 1000);

    // 默认名 + cron + 禁用
    const cron = await call('POST', '/eval-schedules', { workspaceId: 'ws-2', triggerType: 'cron', cronExpr: '0 9 * * 1-5' });
    expect(cron.status).toBe(201);
    expect(cron.body.schedule.name).toBe('定时回归（0 9 * * 1-5）');
    expect(cron.body.schedule.cronExpr).toBe('0 9 * * 1-5');
    expect(cron.body.schedule.intervalMinutes).toBeNull();
    expect(cron.body.schedule.workspaceName).toBe('HTTP 工作区二');
    const disabled = await call('POST', '/eval-schedules', { workspaceId: 'ws-1', triggerType: 'interval', intervalMinutes: 5, enabled: false });
    expect(disabled.status).toBe(201);
    expect(disabled.body.schedule.enabled).toBe(false);
    expect(disabled.body.schedule.nextRunAt).toBeNull();

    // 列表形状与过滤（按 nextRunAt 升序，禁用未排期在后）
    const list = await call('GET', '/eval-schedules');
    expect(list.status).toBe(200);
    expect(list.body.schedules.map((s: any) => s.id)).toEqual([schedule.id, cron.body.schedule.id, disabled.body.schedule.id]);
    expect(list.headers.get('cache-control') || '').toContain('no-store');
    expect(list.body.schedules[0]).toEqual({ ...schedule });
    const ws2List = await call('GET', '/eval-schedules?workspaceId=ws-2');
    expect(ws2List.body.schedules.map((s: any) => s.id)).toEqual([cron.body.schedule.id]);

    // 创建触发了 SSE 广播
    await waitFor(() => chunks.join('').includes('"entity":"evals"'));
    expect(chunks.join('')).toContain('"id":"ws-1"');
  });

  test('PATCH / DELETE / run 与告警全链路：200/202/409、告警确认/恢复、删除收口', async () => {
    const created = await call('POST', '/eval-schedules', {
      workspaceId: 'ws-1',
      name: '链路计划',
      triggerType: 'interval',
      intervalMinutes: 10,
    });
    expect(created.status).toBe(201);
    const id = created.body.schedule.id;

    // PATCH：200 更新、400 非法值、404 未知 id
    const patched = await call('PATCH', `/eval-schedules/${id}`, { name: '链路计划改名', intervalMinutes: 20 });
    expect(patched.status).toBe(200);
    expect(patched.body.schedule).toMatchObject({ id, name: '链路计划改名', intervalMinutes: 20, enabled: true });
    expect(typeof patched.body.schedule.nextRunAt).toBe('number');
    expect((await call('PATCH', `/eval-schedules/${id}`, { triggerType: 'cron' })).status).toBe(400);
    expect((await call('PATCH', `/eval-schedules/${id}`, { enabled: 'no' })).status).toBe(400);
    expect((await call('PATCH', `/eval-schedules/${id}`, { name: '' })).status).toBe(400);
    expect((await call('PATCH', '/eval-schedules/no-such-id', { name: 'x' })).status).toBe(404);
    expect((await call('PATCH', '/eval-schedules/no-such-id', { name: 'x' })).body.error).toContain('定时回归计划不存在');

    // 未知计划立即运行 → 404
    expect((await call('POST', '/eval-schedules/no-such-id/run')).status).toBe(404);

    // POST run → 202 {runId, run}，running=true
    const run1 = await call('POST', `/eval-schedules/${id}/run`);
    expect(run1.status).toBe(202);
    expect(run1.body.runId).toBe('run-1');
    expect(run1.body.run).toMatchObject({ id: 'run-1', workspaceId: 'ws-1', trigger: 'gate', status: 'running' });
    let listed = await call('GET', '/eval-schedules?workspaceId=ws-1');
    expect(listed.body.schedules[0].running).toBe(true);
    expect(listed.body.schedules[0].lastRunId).toBe('run-1');
    // 定时服务的 now 是真实时钟（Date.now），与桩摘要里固定的 startedAt 无关
    expect(typeof listed.body.schedules[0].lastRunAt).toBe('number');
    expect(Math.abs(listed.body.schedules[0].lastRunAt - Date.now())).toBeLessThan(60_000);

    // 运行中再次 POST run → 409
    const conflict = await call('POST', `/eval-schedules/${id}/run`);
    expect(conflict.status).toBe(409);
    expect(conflict.body.error).toContain('该定时回归正在运行');
    expect(httpStub.startCalls.length).toBe(1);

    // 收口为 blocked → 等轮询看到 running=false 且出现 regression 告警
    httpStub.finish(httpStub.last(), completedRun('run-1', 'ws-1', 'blocked', { verdictReason: '检测到 1 条回退：接口用例' }));
    await waitFor(async () => {
      const r = await call('GET', '/eval-schedules?workspaceId=ws-1');
      return r.body.schedules[0].running === false;
    });
    listed = await call('GET', '/eval-schedules?workspaceId=ws-1');
    expect(listed.body.schedules[0]).toMatchObject({ lastVerdict: 'blocked', consecutiveFailures: 0, lastError: null, autoPausedAt: null });

    const alerts1 = await call('GET', '/eval-alerts');
    expect(alerts1.status).toBe(200);
    expect(alerts1.headers.get('cache-control') || '').toContain('no-store');
    expect(alerts1.body.activeCount).toBe(1);
    expect(alerts1.body.alerts.length).toBe(1);
    const alert = alerts1.body.alerts[0];
    expect(alert).toMatchObject({
      workspaceId: 'ws-1',
      scheduleId: id,
      scheduleName: '链路计划改名',
      kind: 'regression',
      status: 'open',
      runId: 'run-1',
      reason: '检测到 1 条回退：接口用例',
      total: 4,
      passed: 3,
      failed: 1,
      error: 0,
      skipped: 0,
      regressions: 1,
      passRate: 0.75,
      baselineRunId: 'baseline-1',
      acknowledgedAt: null,
      resolvedAt: null,
      resolvedRunId: null,
    });
    expect(typeof alert.id).toBe('string');
    expect(typeof alert.openedAt).toBe('number');
    expect(alert.updatedAt).toBe(alert.openedAt);

    // 查询参数：activeOnly=1 / true 只返回活跃；=0/false 含全部；workspace 过滤；limit 交给服务
    expect((await call('GET', '/eval-alerts?activeOnly=1')).body.alerts.length).toBe(1);
    expect((await call('GET', '/eval-alerts?activeOnly=true')).body.alerts.length).toBe(1);
    expect((await call('GET', '/eval-alerts?activeOnly=0')).body.alerts.length).toBe(1);
    expect((await call('GET', '/eval-alerts?workspaceId=ws-2')).body).toEqual({ alerts: [], activeCount: 0 });
    expect((await call('GET', '/eval-alerts?workspaceId=')).body.activeCount).toBe(1);
    expect((await call('GET', '/eval-alerts?limit=1')).body.alerts.length).toBe(1);
    expect((await call('GET', '/eval-alerts?limit=1')).body.activeCount).toBe(1);
    expect((await call('GET', '/eval-alerts?activeOnly=1&limit=1')).body.activeCount).toBe(1);

    // 确认告警：200 → acknowledged；再次确认 200 幂等；未知 404
    const acked = await call('POST', `/eval-alerts/${alert.id}/ack`);
    expect(acked.status).toBe(200);
    expect(acked.body.alert).toMatchObject({ id: alert.id, status: 'acknowledged', acknowledgedAt: expect.any(Number) });
    const firstAckAt = acked.body.alert.acknowledgedAt;
    const ackedAgain = await call('POST', `/eval-alerts/${alert.id}/ack`);
    expect(ackedAgain.status).toBe(200);
    expect(ackedAgain.body.alert).toMatchObject({ id: alert.id, status: 'acknowledged', acknowledgedAt: firstAckAt, updatedAt: acked.body.alert.updatedAt });
    expect((await call('POST', '/eval-alerts/no-such-alert/ack')).status).toBe(404);

    // 第二轮 pass → 告警自动恢复；activeOnly=1 返回空而全量仍含历史
    const run2 = await call('POST', `/eval-schedules/${id}/run`);
    expect(run2.status).toBe(202);
    expect(run2.body.runId).toBe('run-2');
    httpStub.finish(httpStub.last(), completedRun('run-2', 'ws-1', 'pass'));
    await waitFor(async () => {
      const r = await call('GET', '/eval-alerts?activeOnly=1');
      return r.body.activeCount === 0 && r.body.alerts.length === 0;
    });
    const allResolved = await call('GET', '/eval-alerts');
    expect(allResolved.body.alerts.length).toBe(1);
    expect(allResolved.body.alerts[0]).toMatchObject({ id: alert.id, status: 'resolved', resolvedRunId: 'run-2', acknowledgedAt: firstAckAt });
    expect(typeof allResolved.body.alerts[0].resolvedAt).toBe('number');
    await waitFor(async () => {
      const r = await call('GET', '/eval-schedules?workspaceId=ws-1');
      return r.body.schedules[0].running === false;
    });
    expect((await call('GET', '/eval-schedules?workspaceId=ws-1')).body.schedules[0]).toMatchObject({ lastVerdict: 'pass', consecutiveFailures: 0 });

    // 已恢复告警再确认 → 400
    const ackResolved = await call('POST', `/eval-alerts/${alert.id}/ack`);
    expect(ackResolved.status).toBe(400);
    expect(ackResolved.body.error).toContain('告警已恢复');

    // 第三轮 blocked → 新告警；随后 DELETE 计划 → 活跃告警收口为 resolved（resolvedRunId=null），历史保留
    const run3 = await call('POST', `/eval-schedules/${id}/run`);
    expect(run3.status).toBe(202);
    httpStub.finish(httpStub.last(), completedRun('run-3', 'ws-1', 'blocked', { verdictReason: '第二次回退' }));
    await waitFor(async () => {
      const r = await call('GET', '/eval-alerts?activeOnly=1');
      return r.body.activeCount === 1 && r.body.alerts.length === 1;
    });
    const secondAlert = (await call('GET', '/eval-alerts?activeOnly=1')).body.alerts[0];
    expect(secondAlert.id).not.toBe(alert.id);
    expect(secondAlert).toMatchObject({ status: 'open', runId: 'run-3', reason: '第二次回退', scheduleName: '链路计划改名' });

    const removed = await call('DELETE', `/eval-schedules/${id}`);
    expect(removed.status).toBe(200);
    expect(removed.body).toEqual({ ok: true });
    expect((await call('GET', '/eval-schedules')).body.schedules.filter((s: any) => s.id === id)).toEqual([]);
    const afterDelete = await call('GET', '/eval-alerts');
    expect(afterDelete.body.activeCount).toBe(0);
    expect(afterDelete.body.alerts.length).toBe(2);
    expect(afterDelete.body.alerts.every((a: any) => a.status === 'resolved')).toBe(true);
    const secondAfter = afterDelete.body.alerts.find((a: any) => a.id === secondAlert.id);
    expect(secondAfter).toMatchObject({ status: 'resolved', resolvedRunId: null });
    expect(typeof secondAfter.resolvedAt).toBe('number');
    expect(afterDelete.body.alerts.find((a: any) => a.id === alert.id)).toMatchObject({ resolvedRunId: 'run-2' });

    // 已删除计划：再次 DELETE / PATCH / run 都是 404
    expect((await call('DELETE', `/eval-schedules/${id}`)).status).toBe(404);
    expect((await call('PATCH', `/eval-schedules/${id}`, { name: 'x' })).status).toBe(404);
    expect((await call('POST', `/eval-schedules/${id}/run`)).status).toBe(404);
  });

  test('HTTP 边界：筛选与参数、数组请求体、cron 计划、确认未知 id', async () => {
    const cron = await call('POST', '/eval-schedules', {
      workspaceId: 'ws-1',
      triggerType: 'cron',
      cronExpr: '  15  6 * * * ',
      enabled: false,
    });
    expect(cron.status).toBe(201);
    expect(cron.body.schedule).toMatchObject({ triggerType: 'cron', cronExpr: '15 6 * * *', intervalMinutes: null, enabled: false, nextRunAt: null, running: false });
    expect(cron.body.schedule.name).toBe('定时回归（15 6 * * *）');
    // 启用 → nextRunAt 为本地下一次 06:15（严格晚于现在）
    const enabled = await call('PATCH', `/eval-schedules/${cron.body.schedule.id}`, { enabled: true });
    expect(enabled.status).toBe(200);
    expect(enabled.body.schedule.enabled).toBe(true);
    expect(enabled.body.schedule.nextRunAt).toBeGreaterThan(Date.now() - 1000);
    expect(enabled.body.schedule.nextRunAt % 60000).toBe(0);
    // 切换回 interval
    const switched = await call('PATCH', `/eval-schedules/${cron.body.schedule.id}`, { triggerType: 'interval', intervalMinutes: 3 });
    expect(switched.status).toBe(200);
    expect(switched.body.schedule).toMatchObject({ triggerType: 'interval', intervalMinutes: 3, cronExpr: null, enabled: true });
    expect(switched.body.schedule.nextRunAt).toBeGreaterThan(Date.now() - 1000);

    // 列表过滤：未知 workspace 返回空数组而不是错误
    expect((await call('GET', '/eval-schedules?workspaceId=no-such-ws')).body).toEqual({ schedules: [] });
    // 告警筛选：空库
    expect((await call('GET', '/eval-alerts')).body).toEqual({ alerts: [], activeCount: 0 });
    expect((await call('GET', '/eval-alerts?workspaceId=ws-1&limit=abc&activeOnly=true')).body).toEqual({ alerts: [], activeCount: 0 });
    // 删除后 404；未知告警确认 404
    expect((await call('DELETE', `/eval-schedules/${cron.body.schedule.id}`)).status).toBe(200);
    expect((await call('DELETE', `/eval-schedules/${cron.body.schedule.id}`)).status).toBe(404);
    expect((await call('POST', '/eval-alerts/unknown/ack')).status).toBe(404);
    // 空/数组请求体的 PATCH 不崩溃，按空补丁返回当前计划
    const extra = await call('POST', '/eval-schedules', { workspaceId: 'ws-2', triggerType: 'interval', intervalMinutes: 5 });
    expect(extra.status).toBe(201);
    const patchEmpty = await call('PATCH', `/eval-schedules/${extra.body.schedule.id}`, []);
    expect(patchEmpty.status).toBe(200);
    expect(patchEmpty.body.schedule).toMatchObject({ id: extra.body.schedule.id, name: '定时回归（每 5 分钟）', intervalMinutes: 5 });
  });
});
