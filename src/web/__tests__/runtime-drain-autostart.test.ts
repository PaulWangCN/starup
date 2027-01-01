/**
 * 运行时排空（drain）+ 更新中断自动恢复 + 自动启动冻结（不访问外网、不调用真实模型）。
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { WebStore } from '../store';
import { WebRunner } from '../runner';
import type { WorkflowTurnResult } from '../runner';
import { WorkflowOrchestrator, type WorkflowRunnerLike } from '../orchestrator';
import { ensureDefaultBoard } from '../boards';
import { computePhase, isFailurePause, FAILURE_PAUSE_KINDS } from '../taskPhase';
import {
  INTERRUPTED_BY_UPDATE_HALF_BAKED_NOTE,
  INTERRUPTED_BY_UPDATE_HALF_BAKED_REASON,
  INTERRUPTED_BY_UPDATE_PAUSE_KIND,
  INTERRUPTED_BY_UPDATE_REASON,
} from '../taskPhase';
import { buildTaskTrace } from '../trace';
import { ConflictError } from '../types';
import type { SessionRow, TaskPlan } from '../types';

jest.setTimeout(30000);

const cleanups: Array<() => void> = [];

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function setup(name: string): { store: WebStore; cwd: string; dir: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `starup-drain-${name}-`));
  const cwd = path.join(dir, 'repo');
  fs.mkdirSync(cwd, { recursive: true });
  const store = new WebStore(path.join(dir, 'data'));
  ensureDefaultBoard(store);
  cleanups.push(() => {
    try {
      store.close();
    } catch {
      /* ignore */
    }
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      /* ignore */
    }
  });
  return { store, cwd, dir };
}

afterEach(() => {
  while (cleanups.length) {
    try {
      cleanups.pop()!();
    } catch {
      /* ignore */
    }
  }
});

function createTask(store: WebStore, id: string, cwd: string, patch: Partial<SessionRow> = {}): SessionRow {
  const at = Date.now();
  const row: SessionRow = {
    id,
    kind: 'task',
    title: `排空测试任务 ${id}`,
    description: '运行时排空与更新恢复测试任务',
    workspaceId: 'ws-test',
    workspacePath: cwd,
    agentId: 'builtin-assistant',
    agentName: '总控助手',
    agentIcon: 'assistant',
    agentColor: '#2c5f63',
    cwd,
    isolation: false,
    gitMode: 'direct',
    branch: null,
    baseBranch: null,
    worktreeId: null,
    modelConfigId: null,
    modelId: null,
    taskStatus: 'in_progress',
    taskOrder: null,
    statusChangedAt: null,
    boardId: 'board-default',
    autoFlow: false,
    parentTaskId: null,
    planStepId: null,
    parentSessionId: null,
    budgetMaxCostUsd: 0,
    budgetMaxTokens: 0,
    budgetMaxWallMinutes: 0,
    archivedAt: null,
    createdAt: at,
    updatedAt: at,
    lastMessageAt: at,
    ...patch,
  };
  store.createTask(row, at);
  return row;
}

function putPlan(store: WebStore, taskId: string, patch: Partial<TaskPlan> = {}): TaskPlan {
  const at = Date.now();
  const plan: TaskPlan = {
    taskId,
    summary: '执行中',
    status: 'executing',
    pauseReason: null,
    pauseKind: null,
    error: null,
    runCount: 0,
    version: 1,
    approvedAt: at,
    acceptedAt: null,
    reworkCount: 0,
    createdAt: at,
    updatedAt: at,
    ...patch,
  };
  store.upsertTaskPlan(plan);
  return plan;
}

/** 注入到 runner.runs 的最小 run 替身（只含排空路径用到的字段）。 */
function fakeRun(runId: string, claimTaskId: string | null): any {
  const controller = new AbortController();
  return {
    runId,
    controller,
    stopRequested: false,
    done: Promise.resolve(),
    resolveDone: () => undefined,
    outcome: Promise.resolve({ status: 'completed' } as WorkflowTurnResult),
    resolveOutcome: () => undefined,
    claimTaskId,
    maxIterations: 1,
    terminalToolSuccess: false,
    steerQueue: [],
  };
}

/** 最小 Runner 桩：记录总控调用并立即完成；可配置排空/冻结开关与排空拒绝。 */
class StubRunner implements WorkflowRunnerLike {
  workflowHooks: any = null;
  calls: Array<{ sessionId: string; mode: string; directive: string; record: string }> = [];
  notifications: Array<{ entity: string; id?: string }> = [];
  draining = false;
  frozen = false;
  deferred: string[] = [];
  drainTimedOut: string[] = [];
  rejectWithDrain = false;

  constructor(private readonly store: WebStore) {}

  async createWorkflowSession(taskRow: SessionRow, opts: any): Promise<SessionRow> {
    return { ...taskRow, id: `stub-step-${opts.title ?? 'x'}`, kind: 'step', parentTaskId: taskRow.id };
  }

  async runWorkflowTurn(
    sessionId: string,
    _content: string | null,
    wf: { mode: string; taskId?: string },
    opts: { systemDirective?: string; systemRecord?: string } = {}
  ): Promise<{ runId: string; result: Promise<WorkflowTurnResult> }> {
    if (this.rejectWithDrain) throw new ConflictError('运行时正在排空（应用更新中），暂不启动新的运行');
    this.calls.push({
      sessionId,
      mode: wf.mode,
      directive: (opts.systemDirective ?? '').trim(),
      record: (opts.systemRecord ?? '').trim(),
    });
    return { runId: `stub-run-${this.calls.length}`, result: Promise.resolve({ status: 'completed' } as WorkflowTurnResult) };
  }

  stopSession(): { ok: true; stopping: boolean } {
    return { ok: true, stopping: true };
  }

  notify(entity: 'sessions' | 'tasks' = 'tasks', id?: string): void {
    this.notifications.push({ entity, id });
  }

  isDraining(): boolean {
    return this.draining;
  }

  isAutoStartFrozen(): boolean {
    return this.frozen;
  }

  deferAutoStart(taskId: string): number {
    if (!this.deferred.includes(taskId)) this.deferred.push(taskId);
    return this.deferred.length;
  }

  wasDrainTimeoutInterrupted(taskId: string): boolean {
    return this.drainTimedOut.includes(taskId);
  }
}

// ------------------------------------------------------------------ WebRunner 排空与门禁

describe('WebRunner 排空（drain）门禁与收尾', () => {
  function makeRunner(store: WebStore, runtimeId: string): WebRunner {
    return new WebRunner(store, {} as any, () => undefined, { runtimeId });
  }

  test('finish-tasks：await 活跃 run 结束 resolve；已认领任务放行、未认领新任务与普通会话被拒', async () => {
    const { store } = setup('finish-tasks');
    const runner = makeRunner(store, 'rt-old');
    store.claimTaskForRuntime('rt-old', 'task-a', 'run-1');
    (runner as any).runs.set('task-a', fakeRun('run-1', 'task-a'));

    let resolved = false;
    void runner.beginDrain({ mode: 'finish-tasks', quietMs: 15 }).then(() => {
      resolved = true;
    });
    await sleep(40);
    expect(resolved).toBe(false);
    expect(runner.isDraining()).toBe(true);
    const state = runner.getDrainState();
    expect(state.draining).toBe(true);
    expect(state.mode).toBe('finish-tasks');
    expect(state.activeRuns).toBe(1);
    expect(state.activeTaskIds).toEqual(['task-a']);

    // 已由本 runtime 认领 → 放行；未认领 → 拒绝
    expect(runner.drainGateReason('task-a')).toBeNull();
    expect(runner.drainGateReason('task-new')).toMatch(/运行时正在排空/);
    expect(runner.drainGateReason(null)).toMatch(/运行时正在排空/);

    // 幂等：重复 beginDrain 不会换模式
    void runner.beginDrain({ mode: 'pause-at-boundary', quietMs: 0 });
    expect(runner.getDrainState().mode).toBe('finish-tasks');

    // 活跃 run 结束 → 静默窗口后 resolve，并释放本 runtime 的认领
    (runner as any).runs.delete('task-a');
    (runner as any).scheduleDrainCheck();
    await sleep(50);
    expect(resolved).toBe(true);
    expect(store.getTaskClaim('task-a')).toBeNull();
  });

  test('pause-at-boundary：全部拒绝（含已认领任务），立即中止活跃 run，run 结束后 resolve', async () => {
    const { store } = setup('pause-boundary');
    const runner = makeRunner(store, 'rt-pause');
    store.claimTaskForRuntime('rt-pause', 'task-a', 'run-1');
    const run = fakeRun('run-1', 'task-a');
    (runner as any).runs.set('task-a', run);
    expect(runner.drainGateReason('task-a')).toBeNull(); // 未排空时放行

    let resolved = false;
    void runner.beginDrain({ mode: 'pause-at-boundary', quietMs: 10 }).then(() => {
      resolved = true;
    });
    expect(run.stopRequested).toBe(true);
    expect(run.controller.signal.aborted).toBe(true);
    await sleep(25);
    expect(resolved).toBe(false);
    expect(runner.drainGateReason('task-a')).toMatch(/运行时正在排空/);

    (runner as any).runs.delete('task-a');
    (runner as any).scheduleDrainCheck();
    await sleep(40);
    expect(resolved).toBe(true);
  });

  test('beginRun 入口：排空时抛 ConflictError（文案含「运行时正在排空」）且不启动 run', async () => {
    const { store, cwd } = setup('beginrun-gate');
    const row = createTask(store, 'task-gate', cwd);
    const runner = makeRunner(store, 'rt-gate');
    await runner.beginDrain({ mode: 'finish-tasks', quietMs: 0 });
    expect(runner.isDraining()).toBe(true);
    expect(() =>
      (runner as any).beginRun(row, 'run-x', 'msg-x', { mode: 'coordinator', taskId: row.id, stageId: 'in_progress', stepId: null })
    ).toThrow(/运行时正在排空/);
    expect(runner.getStatus().activeRuns).toBe(0);
    expect(runner.isSessionRunning(row.id)).toBe(false);
  });

  test('超时强杀：强制 abort 活跃 run、标记可能半成品并把任务置为 interrupted_by_update 暂停', async () => {
    const { store } = setup('timeout');
    createTask(store, 'task-kill', path.join(os.tmpdir(), 'starup-drain-timeout-cwd'));
    putPlan(store, 'task-kill', { status: 'executing' });
    const runner = makeRunner(store, 'rt-timeout');
    const run = fakeRun('run-1', 'task-kill');
    (runner as any).runs.set('task-kill', run);

    let resolved = false;
    void runner.beginDrain({ mode: 'finish-tasks', timeoutMs: 25, quietMs: 5000 }).then(() => {
      resolved = true;
    });
    await sleep(80);
    expect(resolved).toBe(true);
    expect(run.stopRequested).toBe(true);
    expect(run.controller.signal.aborted).toBe(true);
    expect(runner.wasDrainTimeoutInterrupted('task-kill')).toBe(true);
    const plan = store.getTaskPlan('task-kill')!;
    expect(plan.status).toBe('paused');
    expect(plan.pauseKind).toBe('interrupted_by_update');
    expect(plan.pauseReason).toContain('可能半成品');
    expect(plan.pauseReason).toContain(INTERRUPTED_BY_UPDATE_HALF_BAKED_NOTE);
    const events = store.listTaskEvents('task-kill');
    expect(events.some((e) => e.payload?.kind === 'runtime_drain_timeout' && e.payload?.autoResume === true)).toBe(true);
  });

  test('getRuntimeControl 提供 RuntimeControl 契约（status / isDraining / beginDrain）', async () => {
    const { store } = setup('control');
    const runner = makeRunner(store, 'rt-ctl');
    const control = runner.getRuntimeControl({ version: '9.9.9' });
    expect(control.runtimeId).toBe('rt-ctl');
    expect(control.version).toBe('9.9.9');
    expect(control.isDraining()).toBe(false);
    expect(control.getStatus()).toEqual({ activeRuns: 0, activeTaskIds: [] });
    await control.beginDrain({ mode: 'finish-tasks' });
    expect(control.isDraining()).toBe(true);
  });
});

// ------------------------------------------------------------------ 更新中断与自动恢复

describe('recoverInterrupted：存活 runtime 跳过 + interrupted_by_update 自动续跑', () => {
  test('仍由存活 runtime 认领的任务整任务跳过；死 runtime 的按原逻辑收尾', () => {
    const { store, cwd } = setup('live-skip');
    createTask(store, 'task-live', cwd);
    putPlan(store, 'task-live', { status: 'executing' });
    store.claimTaskForRuntime('rt-live', 'task-live', 'run-live');
    store.insertWorker({
      id: 'w-live',
      taskId: 'task-live',
      name: '子代理 A',
      role: '实现',
      status: 'running',
      sessionId: null,
      cwd,
      branch: null,
      worktreePath: null,
      report: null,
      error: null,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      mergedAt: null,
    });
    createTask(store, 'task-dead', cwd);
    putPlan(store, 'task-dead', { status: 'executing' });
    store.claimTaskForRuntime('rt-dead', 'task-dead', 'run-dead');

    const stub = new StubRunner(store);
    const orch = new WorkflowOrchestrator(store, stub, { listLiveRuntimeIds: () => ['rt-live'] });
    orch.recoverInterrupted({ now: Date.now() });

    // 存活 runtime 仍负责：计划、worker 都不动
    expect(store.getTaskPlan('task-live')!.status).toBe('executing');
    expect(store.getTaskPlan('task-live')!.pauseKind).toBeNull();
    expect(store.getWorker('w-live')!.status).toBe('running');
    // 死 runtime：按原逻辑暂停为 runtime_error
    expect(store.getTaskPlan('task-dead')!.status).toBe('paused');
    expect(store.getTaskPlan('task-dead')!.pauseKind).toBe('runtime_error');
    expect(stub.calls).toHaveLength(0);
  });

  test('paused + interrupted_by_update 不覆盖，收尾后自动续跑并写「更新中断，已自动继续」事件', async () => {
    const { store, cwd } = setup('auto-resume');
    createTask(store, 'task-u', cwd);
    putPlan(store, 'task-u', {
      status: 'paused',
      pauseKind: 'interrupted_by_update',
      pauseReason: INTERRUPTED_BY_UPDATE_REASON,
    });
    store.claimTaskForRuntime('rt-dead', 'task-u', 'run-u');
    const stub = new StubRunner(store);
    const orch = new WorkflowOrchestrator(store, stub, { listLiveRuntimeIds: () => [] });
    orch.recoverInterrupted({ now: Date.now() });
    await sleep(20);

    expect(stub.calls).toHaveLength(1);
    expect(stub.calls[0].mode).toBe('coordinator');
    expect(stub.calls[0].directive).toContain('自动继续');
    expect(stub.calls[0].directive).not.toContain('可能半成品');
    const plan = store.getTaskPlan('task-u')!;
    expect(plan.status).toBe('executing');
    expect(plan.pauseKind).toBeNull();
    const events = store.listTaskEvents('task-u');
    expect(events.some((e) => e.title === '更新中断，已自动继续' && e.payload?.autoResumed === true)).toBe(true);
  });

  test('半成品标记（pauseReason 含「可能半成品」）会在续跑的 systemDirective 里带上检查提示', async () => {
    const { store, cwd } = setup('half-baked');
    createTask(store, 'task-h', cwd);
    putPlan(store, 'task-h', {
      status: 'paused',
      pauseKind: 'interrupted_by_update',
      pauseReason: INTERRUPTED_BY_UPDATE_HALF_BAKED_REASON,
    });
    const stub = new StubRunner(store);
    const orch = new WorkflowOrchestrator(store, stub, { listLiveRuntimeIds: () => [] });
    orch.recoverInterrupted({ now: Date.now() });
    await sleep(20);
    expect(stub.calls).toHaveLength(1);
    expect(stub.calls[0].directive).toContain(INTERRUPTED_BY_UPDATE_HALF_BAKED_NOTE);
  });

  test('busy 的 interrupted_by_update 任务跳过自动续跑（保持暂停态）', async () => {
    const { store, cwd } = setup('busy-skip');
    createTask(store, 'task-busy', cwd);
    putPlan(store, 'task-busy', {
      status: 'paused',
      pauseKind: 'interrupted_by_update',
      pauseReason: INTERRUPTED_BY_UPDATE_REASON,
    });
    const stub = new StubRunner(store);
    const orch = new WorkflowOrchestrator(store, stub, { listLiveRuntimeIds: () => [] });
    (orch as any).busy.add('task-busy');
    orch.recoverInterrupted({ now: Date.now() });
    await sleep(20);
    expect(stub.calls).toHaveLength(0);
    expect(store.getTaskPlan('task-busy')!.pauseKind).toBe('interrupted_by_update');
  });

  test('撞上「运行时正在排空」拒绝：计划记为 paused + interrupted_by_update 并带 autoResume 事件', async () => {
    const { store, cwd } = setup('drain-reject');
    createTask(store, 'task-r', cwd);
    putPlan(store, 'task-r', { status: 'executing' });
    const stub = new StubRunner(store);
    stub.rejectWithDrain = true;
    stub.draining = true;
    const orch = new WorkflowOrchestrator(store, stub, { listLiveRuntimeIds: () => [] });
    orch.resume('task-r');
    await sleep(30);
    const plan = store.getTaskPlan('task-r')!;
    expect(plan.status).toBe('paused');
    expect(plan.pauseKind).toBe('interrupted_by_update');
    expect(plan.pauseReason).toBe(INTERRUPTED_BY_UPDATE_REASON);
    const events = store.listTaskEvents('task-r');
    const ev = events.find((e) => e.payload?.pauseKind === 'interrupted_by_update' && e.payload?.autoResume === true);
    expect(ev).toBeTruthy();
    expect(ev!.title).toContain('应用更新');
    expect(ev!.status).toBe('waiting');
    // 失败类文案不应出现（它是暂停，不是失败）
    expect(events.some((e) => e.title === '总控运行启动失败')).toBe(false);
  });
});

// ------------------------------------------------------------------ pauseKind 归类

describe('interrupted_by_update 归类为「暂停而不是失败」', () => {
  test('isFailurePause / FAILURE_PAUSE_KINDS / computePhase / trace', () => {
    expect(isFailurePause('interrupted_by_update')).toBe(false);
    expect(FAILURE_PAUSE_KINDS).not.toContain(INTERRUPTED_BY_UPDATE_PAUSE_KIND);

    const phase = computePhase({
      row: { title: 't', taskStatus: 'in_progress', statusChangedAt: null, createdAt: 1, updatedAt: 2, autoFlow: false } as any,
      stage: { id: 'in_progress', name: '执行中', kind: 'active' } as any,
      plan: {
        status: 'paused',
        pauseKind: 'interrupted_by_update',
        pauseReason: INTERRUPTED_BY_UPDATE_REASON,
        acceptedAt: null,
        error: null,
      } as any,
      steps: [],
      pendingApprovals: 0,
    });
    expect(phase.waitingOnYou).toBe(false);
    expect(phase.attention?.kind).toBe('paused');
    expect(phase.statusText).toContain('应用更新');
    expect(phase.statusText).not.toContain('失败');

    const { store, cwd } = setup('trace-kind');
    createTask(store, 'task-t', cwd);
    putPlan(store, 'task-t', {
      status: 'paused',
      pauseKind: 'interrupted_by_update',
      pauseReason: INTERRUPTED_BY_UPDATE_REASON,
    });
    const trace = buildTaskTrace(store, 'task-t');
    expect(trace.outcome).toBe('paused');
    expect(trace.failureKind ?? null).toBeNull();
  });
});

// ------------------------------------------------------------------ 自动启动冻结

describe('自动启动冻结（更新时机策略）', () => {
  function makeRunner(store: WebStore, calls: string[]): WebRunner {
    const runner = new WebRunner(store, {} as any, () => undefined, { runtimeId: 'rt-freeze' });
    (runner as any).runWorkflowTurn = async (sessionId: string) => {
      calls.push(sessionId);
      const result: WorkflowTurnResult = { status: 'completed' };
      return { runId: `r-${calls.length}`, result: Promise.resolve(result), eventSeq: 0 };
    };
    return runner;
  }

  test('冻结时 autoFlow 不启动只入队；解冻后按序补启动；手动启动不受影响', async () => {
    const { store, cwd } = setup('autostart-freeze');
    createTask(store, 'task-a', cwd);
    createTask(store, 'task-b', cwd);
    createTask(store, 'task-c', cwd);
    const calls: string[] = [];
    const runner = makeRunner(store, calls);
    const orch = new WorkflowOrchestrator(store, runner as any);
    void orch;

    expect(runner.setAutoStartFrozen(true)).toEqual({ frozen: true, pending: 0 });
    expect(runner.isAutoStartFrozen()).toBe(true);

    runner.onAutoFlowTask!('task-a');
    runner.onAutoFlowTask!('task-b');
    await sleep(20);
    expect(calls).toEqual([]);
    expect(runner.listPendingAutoStart()).toEqual(['task-a', 'task-b']);

    // 冻结不阻止用户手动启动
    orch.start('task-c');
    await sleep(20);
    expect(calls).toEqual(['task-c']);

    // 解冻 → 按序补启动待启动任务
    expect(runner.setAutoStartFrozen(false)).toEqual({ frozen: false, pending: 0 });
    await sleep(40);
    expect(calls).toEqual(['task-c', 'task-a', 'task-b']);
    expect(runner.listPendingAutoStart()).toEqual([]);
  });

  test('POST /api/runtime/autostart 返回 {frozen,pending}，status 路由报告运行时信息', async () => {
    const { store } = setup('runtime-routes');
    const runner = new WebRunner(store, {} as any, () => undefined, { runtimeId: 'rt-route' });
    const express: any = require('express');
    const { registerRuntimeRoutes } = require('../runtimeRoutes');
    const app = express();
    app.use(express.json());
    registerRuntimeRoutes(app, {
      runtimeId: 'rt-route',
      version: '0.0.0-test',
      control: runner.getRuntimeControl(),
      setAutoStartFrozen: (frozen: boolean) => runner.setAutoStartFrozen(frozen),
      isAutoStartFrozen: () => runner.isAutoStartFrozen(),
      listPendingAutoStart: () => runner.listPendingAutoStart(),
    });
    const server: any = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    try {
      const port = server.address().port;
      const post = async (body: any) => {
        const res = await fetch(`http://127.0.0.1:${port}/api/runtime/autostart`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
        return { status: res.status, json: (await res.json()) as any };
      };
      let r = await post({ frozen: true });
      expect(r.status).toBe(200);
      expect(r.json).toEqual({ frozen: true, pending: 0 });
      runner.deferAutoStart('task-p1');
      r = await post({ frozen: false });
      expect(r.json).toEqual({ frozen: false, pending: 0 });
      expect((await post({ frozen: 'yes' })).status).toBe(400);
      const status: any = await fetch(`http://127.0.0.1:${port}/api/runtime/status`).then((x) => x.json());
      expect(status.runtimeId).toBe('rt-route');
      expect(status.draining).toBe(false);
      expect(status.activeRuns).toBe(0);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
