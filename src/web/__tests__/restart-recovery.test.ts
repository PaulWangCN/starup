/**
 * 服务重启恢复（不访问外网、不调用真实模型）：
 * 新架构去掉了自动续跑 / 超窗裁决 / 10 分钟崩溃熔断。重启后的契约是：
 * - 清理上一进程遗留的运行态：running/queued 的 worker 置 failed，running 的 task_run 置 failed；
 * - 仍活跃的计划暂停为 paused/runtime_error，并写明原因与「点击重试继续」，不自动启动任何运行；
 * - 已完成 / 待验收 / 已验收 / 已取消 / 用户手动暂停的计划保持原样；
 * - 用户显式点重试时由总控（coordinator）重新开始一轮，历史失败 worker 不自动重放也不删除。
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { WebStore } from '../store';
import { McpManager } from '../mcp';
import { WorkflowOrchestrator, type WorkflowRunnerLike } from '../orchestrator';
import { WebRunner } from '../runner';
import type { WorkflowTurnResult } from '../runner';
import type { SessionRow, TaskPlan, TaskRun, WorkflowWorker } from '../types';

jest.setTimeout(30000);

const cleanups: Array<() => void> = [];
let seq = 0;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function immediate(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function setup(name: string): { store: WebStore; cwd: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `starup-restart-${name}-`));
  const cwd = path.join(dir, 'repo');
  fs.mkdirSync(cwd, { recursive: true });
  const store = new WebStore(path.join(dir, 'data'));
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
  return { store, cwd };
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
    title: `重启恢复测试 ${id}`,
    description: '重启恢复测试',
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

function putRun(store: WebStore, patch: Partial<TaskRun> & { id: string; taskId: string }): TaskRun {
  const at = Date.now();
  const run: TaskRun = {
    id: patch.id,
    taskId: patch.taskId,
    stepId: patch.stepId ?? null,
    stageId: patch.stageId ?? 'in_progress',
    agentId: patch.agentId ?? 'builtin-assistant',
    kind: patch.kind ?? 'step',
    status: patch.status ?? 'running',
    sessionId: patch.sessionId ?? null,
    error: patch.error ?? null,
    summary: patch.summary ?? null,
    startedAt: patch.startedAt ?? at,
    finishedAt: patch.finishedAt ?? null,
  };
  store.insertTaskRun(run);
  return run;
}

function putWorker(store: WebStore, patch: Partial<WorkflowWorker> & { id: string; taskId: string }): WorkflowWorker {
  const at = Date.now();
  const worker: WorkflowWorker = {
    id: patch.id,
    taskId: patch.taskId,
    name: patch.name ?? `子代理 ${patch.id}`,
    role: patch.role ?? '实现',
    status: patch.status ?? 'running',
    sessionId: patch.sessionId ?? null,
    cwd: patch.cwd ?? '',
    branch: patch.branch ?? null,
    worktreePath: patch.worktreePath ?? null,
    report: patch.report ?? null,
    error: patch.error ?? null,
    createdAt: patch.createdAt ?? at,
    updatedAt: patch.updatedAt ?? at,
    mergedAt: patch.mergedAt ?? null,
  };
  store.insertWorker(worker);
  return worker;
}

/** 最小 Runner 桩：记录总控调用并立即返回完成结果，不创建子代理、不调用模型。 */
class StubRunner implements WorkflowRunnerLike {
  workflowHooks: any = null;
  calls: Array<{ sessionId: string; mode: string; stepId: string | null; content: string | null; directive: string; record: string }> = [];
  notifications: Array<{ entity: string; id?: string }> = [];

  async createWorkflowSession(taskRow: SessionRow, opts: any): Promise<SessionRow> {
    const at = Date.now();
    const id = `stub-session-${++seq}`;
    const row: SessionRow = {
      ...taskRow,
      id,
      kind: 'step',
      title: String(opts.title ?? id),
      description: String(opts.description ?? ''),
      agentId: String(opts.agentId ?? 'builtin-assistant'),
      taskStatus: null,
      taskOrder: null,
      statusChangedAt: null,
      parentTaskId: taskRow.id,
      planStepId: opts.planStepId ?? null,
      cwd: String(opts.cwd ?? taskRow.cwd),
      autoFlow: false,
      createdAt: at,
      updatedAt: at,
      lastMessageAt: at,
    };
    this.store.insertSession(row);
    return row;
  }

  async runWorkflowTurn(
    sessionId: string,
    content: string | null,
    wf: { mode: string; stepId?: string | null },
    opts: { attachmentIds?: string[]; systemDirective?: string; systemRecord?: string } = {}
  ): Promise<{ runId: string; result: Promise<WorkflowTurnResult> }> {
    this.calls.push({
      sessionId,
      mode: wf.mode,
      stepId: wf.stepId ?? null,
      content,
      directive: (opts.systemDirective ?? '').trim(),
      record: (opts.systemRecord ?? '').trim(),
    });
    const result: WorkflowTurnResult = { status: 'completed' };
    return { runId: `stub-run-${++seq}`, result: Promise.resolve(result) };
  }

  stopSession(): { ok: true; stopping: boolean } {
    return { ok: true, stopping: true };
  }

  notify(entity = 'tasks', id?: string): void {
    this.notifications.push({ entity, id });
  }

  constructor(private readonly store: WebStore) {}
}

describe('recoverInterrupted：重启收尾，不自动续跑', () => {
  test('运行中/排队 worker 与 running run 统一标中断，活跃计划暂停 runtime_error，不自动 start/resume/retry', async () => {
    const { store, cwd } = setup('interrupt');
    const taskId = 'task-interrupted';
    createTask(store, taskId, cwd);
    const nowMs = Date.now();
    putPlan(store, taskId, { status: 'executing', updatedAt: nowMs - 5000 });
    putWorker(store, { id: 'wrk-running', taskId, status: 'running', sessionId: 'worker-session-1', updatedAt: nowMs - 4000 });
    putWorker(store, { id: 'wrk-queued', taskId, status: 'queued', updatedAt: nowMs - 4000 });
    putWorker(store, { id: 'wrk-reported', taskId, status: 'reported', report: '已汇报，等待合并', updatedAt: nowMs - 3000 });
    putRun(store, { id: 'run-running', taskId, status: 'running', startedAt: nowMs - 4000 });
    putRun(store, { id: 'run-completed', taskId, status: 'completed', startedAt: nowMs - 9000, finishedAt: nowMs - 8000 });

    const stub = new StubRunner(store);
    const orch = new WorkflowOrchestrator(store, stub as any);
    const startSpy = jest.spyOn(orch, 'start');
    const resumeSpy = jest.spyOn(orch, 'resume');
    const retrySpy = jest.spyOn(orch, 'retry');
    try {
      orch.recoverInterrupted({ now: nowMs });
      await immediate();
      await sleep(10);
      expect(startSpy).not.toHaveBeenCalled();
      expect(resumeSpy).not.toHaveBeenCalled();
      expect(retrySpy).not.toHaveBeenCalled();
      expect(stub.calls).toHaveLength(0);

      const running = store.getWorker('wrk-running')!;
      expect(running.status).toBe('failed');
      expect(running.error).toBe('服务重启中断');
      expect(running.updatedAt).toBeGreaterThanOrEqual(nowMs);
      const queued = store.getWorker('wrk-queued')!;
      expect(queued.status).toBe('failed');
      expect(queued.error).toBe('服务重启中断');
      const reported = store.getWorker('wrk-reported')!;
      expect(reported.status).toBe('reported');
      expect(reported.error).toBeNull();

      const run = store.getTaskRun('run-running')!;
      expect(run.status).toBe('failed');
      expect(run.error).toBe('服务重启中断');
      expect(run.finishedAt).toBe(run.startedAt);
      const completedRun = store.getTaskRun('run-completed')!;
      expect(completedRun.status).toBe('completed');
      expect(completedRun.error).toBeNull();

      const plan = store.getTaskPlan(taskId)!;
      expect(plan.status).toBe('paused');
      expect(plan.pauseKind).toBe('runtime_error');
      expect(plan.pauseReason).toBe('服务重启中断了自动流程，可点击重试继续');
      expect(plan.error).toBe('服务重启中断');
      expect(plan.updatedAt).toBeGreaterThanOrEqual(nowMs);

      const events = store.listTaskEvents(taskId);
      expect(events.some((e) => e.type === 'resumed')).toBe(false);
      const interrupted = events.filter((e) => e.type === 'failure' && e.payload?.pauseKind === 'runtime_error');
      expect(interrupted).toHaveLength(1);
      expect(interrupted[0].title).toContain('服务重启中断');
      expect(interrupted[0].payload).toMatchObject({ autoResume: false });
      const workerFailures = events.filter((e) => e.type === 'failure' && e.payload?.kind === 'worker_event');
      expect(workerFailures.map((e) => e.payload?.workerId).sort()).toEqual(['wrk-queued', 'wrk-running']);
      expect(workerFailures.every((e) => e.payload?.workerStatus === 'failed')).toBe(true);
    } finally {
      startSpy.mockRestore();
      resumeSpy.mockRestore();
      retrySpy.mockRestore();
    }
  });

  test('待验收/已验收/已取消/手动暂停的计划保持原样，无残留运行态时不触碰任何任务', async () => {
    const { store, cwd } = setup('idle');
    const nowMs = Date.now();
    createTask(store, 'task-awaiting', cwd);
    putPlan(store, 'task-awaiting', { status: 'completed', summary: '等待验收', updatedAt: nowMs - 1000 });
    createTask(store, 'task-accepted', cwd);
    putPlan(store, 'task-accepted', { status: 'completed', summary: '已验收', acceptedAt: nowMs - 1000, updatedAt: nowMs - 1000 });
    putWorker(store, { id: 'wrk-accepted', taskId: 'task-accepted', status: 'merged' });
    createTask(store, 'task-cancelled', cwd);
    putPlan(store, 'task-cancelled', { status: 'cancelled', updatedAt: nowMs - 1000 });
    createTask(store, 'task-manual-pause', cwd);
    putPlan(store, 'task-manual-pause', {
      status: 'paused',
      pauseKind: 'manual',
      pauseReason: '用户手动暂停',
      error: null,
      updatedAt: nowMs - 1000,
    });

    const stub = new StubRunner(store);
    const orch = new WorkflowOrchestrator(store, stub as any);
    orch.recoverInterrupted({ now: nowMs });
    await immediate();

    expect(store.getTaskPlan('task-awaiting')).toMatchObject({ status: 'completed', pauseKind: null, error: null, summary: '等待验收' });
    expect(store.getTaskPlan('task-accepted')).toMatchObject({ status: 'completed', acceptedAt: nowMs - 1000, error: null });
    expect(store.getWorker('wrk-accepted')?.status).toBe('merged');
    expect(store.getTaskPlan('task-cancelled')).toMatchObject({ status: 'cancelled', error: null });
    expect(store.getTaskPlan('task-manual-pause')).toMatchObject({
      status: 'paused',
      pauseKind: 'manual',
      pauseReason: '用户手动暂停',
      error: null,
      updatedAt: nowMs - 1000,
    });
    for (const id of ['task-awaiting', 'task-accepted', 'task-cancelled', 'task-manual-pause']) {
      expect(store.listTaskEvents(id)).toHaveLength(0);
    }
    expect(stub.notifications).toHaveLength(0);
    expect(stub.calls).toHaveLength(0);
  });

  test('中断后用户显式重试：清空暂停与错误并只启动一轮 coordinator，历史失败 worker 保留且不自动重放', async () => {
    const { store, cwd } = setup('retry');
    const taskId = 'task-retry';
    createTask(store, taskId, cwd);
    putPlan(store, taskId, {
      status: 'paused',
      pauseKind: 'runtime_error',
      pauseReason: '服务重启中断了自动流程，可点击重试继续',
      error: '服务重启中断',
    });
    putWorker(store, { id: 'wrk-old', taskId, status: 'failed', error: '服务重启中断', report: null });

    const stub = new StubRunner(store);
    const orch = new WorkflowOrchestrator(store, stub as any);
    const view = orch.retry(taskId);
    await immediate();
    await sleep(10);

    expect(view.plan?.status).toBe('executing');
    expect(view.plan?.pauseKind).toBeNull();
    expect(view.plan?.pauseReason).toBeNull();
    expect(view.plan?.error).toBeNull();
    expect(stub.calls).toHaveLength(1);
    expect(stub.calls[0]).toMatchObject({ sessionId: taskId, mode: 'coordinator', stepId: null });
    // 纯系统触发：不写 user 消息（content=null），重试指令走 systemDirective，并落简洁 system 记录
    expect(stub.calls[0].content).toBeNull();
    expect(stub.calls[0].directive).toContain('重试推进');
    expect(stub.calls[0].record).toContain('重试');

    const workers = store.listWorkers(taskId);
    expect(workers).toHaveLength(1);
    expect(workers[0]).toMatchObject({ id: 'wrk-old', status: 'failed', error: '服务重启中断' });
    const after = orch.getWorkflow(taskId);
    expect(after.running).toBe(false);
    expect(after.plan?.status).toBe('executing');
    expect(after.plan?.pauseKind).toBeNull();
  });

  test('限流等待恢复：停机遗留的任务/步骤会话 open wait 只收口为 interrupted，绝不直接 beginRun 绕过状态机', async () => {
    const { store, cwd } = setup('rate-limit-wait');
    const taskId = 'task-wait';
    const task = createTask(store, taskId, cwd);
    // 步骤/子代理会话（kind='step'，归属于任务）同样不能被当作普通对话直接续跑。
    store.insertSession({ ...task, id: 'step-wait', kind: 'step', title: '步骤会话', parentTaskId: taskId, planStepId: null });
    putPlan(store, taskId, { status: 'executing' });

    const startedAt = Date.now() - 5000;
    const resumeAt = startedAt + 60000;
    const taskWaitId = store.beginRateLimitWait({
      sessionId: taskId,
      runId: 'run-task-wait',
      taskId,
      providerKey: 'mock-provider',
      sessionKind: 'task',
      attempt: 1,
      startedAt,
      resumeAt,
    });
    const stepWaitId = store.beginRateLimitWait({
      sessionId: 'step-wait',
      runId: 'run-step-wait',
      taskId,
      providerKey: 'mock-provider',
      sessionKind: 'step',
      attempt: 1,
      startedAt,
      resumeAt,
    });
    const orphanWaitId = store.beginRateLimitWait({
      sessionId: 'ghost-session',
      runId: 'run-ghost',
      providerKey: 'mock-provider',
      startedAt,
      resumeAt,
    });

    const mcp = new McpManager(store, () => undefined);
    const runner = new WebRunner(store, mcp, () => undefined);
    const beginSpy = jest.spyOn(runner as any, 'beginRun');
    try {
      const resumed = runner.recoverRateLimitedSessions();
      await immediate();
      // 任务会话、步骤会话与不存在的会话都只收口等待行，绝不直接 beginRun 绕过状态机。
      expect(resumed).toEqual([]);
      expect(beginSpy).not.toHaveBeenCalled();
    } finally {
      beginSpy.mockRestore();
      await runner.shutdown().catch(() => undefined);
      await mcp.shutdown().catch(() => undefined);
    }

    expect(store.getOpenRateLimitWaits()).toEqual([]);
    const waits = store.listRateLimitWaitsForTask(taskId);
    expect(waits.map((w) => w.id).sort()).toEqual([taskWaitId, stepWaitId].sort());
    expect(waits.every((w) => w.ended_at != null && w.outcome === 'interrupted')).toBe(true);
    const ghost = store.getOpenRateLimitWaits().find((w) => w.id === orphanWaitId);
    expect(ghost).toBeUndefined();

    // 计划状态未被 runner 擅自改动；任务由 orchestrator.recoverInterrupted 统一处理。
    expect(store.getTaskPlan(taskId)).toMatchObject({ status: 'executing', pauseKind: null, error: null });
    expect(store.listTaskEvents(taskId).filter((e) => e.type === 'resumed')).toEqual([]);
    expect(store.listWorkers(taskId)).toEqual([]);
  });
});
