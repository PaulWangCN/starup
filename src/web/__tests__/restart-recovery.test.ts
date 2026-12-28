/**
 * 重启自动续跑 + 10 分钟崩溃循环熔断（不访问外网、不调用真实模型）：
 * - 真实 WorkflowOrchestrator + 临时 WebStore，spy start；
 * - 窗内活跃任务自动续跑并记录 resumed 事件（payload.auto / attempt / windowMs）；
 * - 超窗任务仍 paused/runtime_error；最近 run/step 活动可把任务拉回窗内；
 * - 10 分钟内自动恢复 >=2 次且无新用户消息 → 熔断为 paused 并说明原因；新用户消息后恢复；
 * - 已完成步骤不重跑：真实 start() 只执行当前（原 running）步骤。
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { WebStore } from '../store';
import {
  DEFAULT_CIRCUIT_THRESHOLD,
  DEFAULT_CIRCUIT_WINDOW_MS,
  DEFAULT_RESUME_WINDOW_MS,
  WorkflowOrchestrator,
  type WorkflowRunnerLike,
} from '../orchestrator';
import type { WorkflowTurnResult } from '../runner';
import type { PlanStep, SessionRow, TaskPlan, TaskRun } from '../types';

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

function createTask(store: WebStore, id: string, cwd: string): SessionRow {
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

function putStep(store: WebStore, taskId: string, id: string, seqNo: number, patch: Partial<PlanStep> = {}): PlanStep {
  const at = Date.now();
  const step: PlanStep = {
    id,
    taskId,
    seq: seqNo,
    title: `步骤 ${seqNo} 实现`,
    description: `步骤 ${seqNo} 实现`,
    instruction: `完成步骤 ${seqNo}`,
    agentId: 'builtin-assistant',
    modelConfigId: null,
    modelId: null,
    dependsOn: [],
    acceptance: [`步骤 ${seqNo} 验收`],
    status: 'pending',
    attempts: 0,
    output: null,
    error: null,
    sessionId: null,
    startedAt: null,
    finishedAt: null,
    updatedAt: at,
    ...patch,
  };
  store.insertPlanStep(step);
  return step;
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

/** 最小 Runner 桩：只负责创建伪会话与返回完成结果，不调用任何模型。 */
class StubRunner implements WorkflowRunnerLike {
  workflowHooks: any = null;
  calls: Array<{ sessionId: string; mode: string; stepId: string | null; content: string }> = [];

  async createWorkflowSession(taskRow: SessionRow, opts: any): Promise<SessionRow> {
    const at = Date.now();
    const agent = this.store.getAgentRow(String(opts.agentId ?? ''));
    const id = `stub-session-${++seq}`;
    const row: SessionRow = {
      ...taskRow,
      id,
      kind: 'step',
      title: String(opts.title ?? id),
      description: String(opts.description ?? ''),
      agentId: String(opts.agentId ?? ''),
      agentName: agent?.name ?? String(opts.agentId ?? ''),
      taskStatus: null,
      taskOrder: null,
      statusChangedAt: null,
      parentTaskId: taskRow.id,
      planStepId: opts.planStepId ?? null,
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
    content: string,
    wf: { mode: string; stepId?: string | null }
  ): Promise<{ runId: string; result: Promise<WorkflowTurnResult> }> {
    this.calls.push({ sessionId, mode: wf.mode, stepId: wf.stepId ?? null, content });
    if (wf.mode === 'step') {
      this.store.addMessage(sessionId, { role: 'assistant', content: '步骤已实现并核对完成，相关文件已更新。' });
    }
    const result: WorkflowTurnResult = { status: 'completed' };
    return { runId: `stub-run-${++seq}`, result: Promise.resolve(result) };
  }

  stopSession(): { ok: true; stopping: boolean } {
    return { ok: true, stopping: true };
  }

  notify(): void {
    /* no-op */
  }

  constructor(private readonly store: WebStore) {}
}

describe('recoverInterrupted：重启自动续跑', () => {
  test('窗内活跃任务自动续跑：收尾 running run/步骤，resumed 事件标注 auto/attempt/windowMs，setImmediate 调 start', async () => {
    const { store, cwd } = setup('resume');
    const taskId = 'task-resume';
    createTask(store, taskId, cwd);
    const nowMs = Date.now();
    putPlan(store, taskId, { status: 'executing', updatedAt: nowMs - 5000 });
    putStep(store, taskId, 's1', 1, { status: 'completed', attempts: 1, output: '步骤一已完成', startedAt: nowMs - 9000, finishedAt: nowMs - 8000, updatedAt: nowMs - 8000 });
    putStep(store, taskId, 's2', 2, { status: 'running', attempts: 1, startedAt: nowMs - 4000, updatedAt: nowMs - 4000, dependsOn: ['s1'] });
    putRun(store, { id: 'run-1', taskId, stepId: 's2', status: 'running', startedAt: nowMs - 4000 });

    const orch = new WorkflowOrchestrator(store, new StubRunner(store) as any);
    const startSpy = jest.spyOn(orch, 'start').mockImplementation(() => ({}) as any);
    try {
      orch.recoverInterrupted();
      expect(startSpy).not.toHaveBeenCalled();
      await immediate();
      expect(startSpy).toHaveBeenCalledTimes(1);
      expect(startSpy).toHaveBeenCalledWith(taskId);

      const plan = store.getTaskPlan(taskId)!;
      expect(plan.status).toBe('executing');
      expect(plan.pauseKind).toBeNull();
      expect(plan.pauseReason).toBeNull();
      expect(plan.error).toBeNull();

      const run = store.getTaskRun('run-1')!;
      expect(run.status).toBe('failed');
      expect(run.error).toBe('服务重启中断');
      expect(run.finishedAt).toBe(run.startedAt);

      const steps = store.listPlanSteps(taskId);
      expect(steps.find((s) => s.id === 's1')!.status).toBe('completed');
      const s2 = steps.find((s) => s.id === 's2')!;
      expect(s2.status).toBe('pending');
      expect(s2.startedAt).toBeNull();
      expect(s2.finishedAt).toBeNull();

      const resumed = store.listTaskEvents(taskId).filter((e) => e.type === 'resumed');
      expect(resumed).toHaveLength(1);
      expect(resumed[0].phase).toBe('system');
      expect(resumed[0].actorKind).toBe('system');
      expect(resumed[0].payload).toMatchObject({
        auto: true,
        reason: 'restart',
        attempt: 1,
        windowMs: DEFAULT_RESUME_WINDOW_MS,
      });
      expect(DEFAULT_RESUME_WINDOW_MS).toBe(24 * 60 * 60 * 1000);
      expect(DEFAULT_CIRCUIT_WINDOW_MS).toBe(10 * 60 * 1000);
      expect(DEFAULT_CIRCUIT_THRESHOLD).toBe(2);
    } finally {
      startSpy.mockRestore();
    }
  });

  test('超窗不续跑：仍 paused/runtime_error；最近 run 活动可把任务拉回窗内；窗口可注入', async () => {
    const { store, cwd } = setup('window');
    const nowMs = Date.now();
    const day = 24 * 60 * 60 * 1000;

    createTask(store, 'task-stale', cwd);
    putPlan(store, 'task-stale', { status: 'executing', updatedAt: nowMs - day - 60 * 1000 });

    createTask(store, 'task-custom-window', cwd);
    putPlan(store, 'task-custom-window', { status: 'executing', updatedAt: nowMs - 2 * 60 * 60 * 1000 });

    const orch = new WorkflowOrchestrator(store, new StubRunner(store) as any);
    const startSpy = jest.spyOn(orch, 'start').mockImplementation(() => ({}) as any);
    try {
      // 注入 1h 续跑窗：25h 前与 2h 前的活跃任务都在窗外 → 不续跑，暂停为 runtime_error
      orch.recoverInterrupted({ now: nowMs, resumeWindowMs: 60 * 60 * 1000 });
      await immediate();
      expect(startSpy).not.toHaveBeenCalled();
      const stale = store.getTaskPlan('task-stale')!;
      expect(stale.status).toBe('paused');
      expect(stale.pauseKind).toBe('runtime_error');
      expect(stale.pauseReason).toContain('服务重启中断了自动流程');
      expect(store.listTaskEvents('task-stale').some((e) => e.type === 'resumed')).toBe(false);
      const custom = store.getTaskPlan('task-custom-window')!;
      expect(custom.status).toBe('paused');
      expect(custom.pauseKind).toBe('runtime_error');

      // 默认 24h 窗口：plan 很旧但最近 run 活动在 2h 前 → 仍在窗内，自动续跑
      createTask(store, 'task-recent-run', cwd);
      putPlan(store, 'task-recent-run', { status: 'executing', updatedAt: nowMs - day - 60 * 1000 });
      putRun(store, {
        id: 'run-recent',
        taskId: 'task-recent-run',
        status: 'completed',
        startedAt: nowMs - 2 * 60 * 60 * 1000,
        finishedAt: nowMs - 2 * 60 * 60 * 1000 + 1000,
      });
      orch.recoverInterrupted({ now: nowMs });
      await immediate();
      expect(startSpy).toHaveBeenCalledTimes(1);
      expect(startSpy).toHaveBeenCalledWith('task-recent-run');
      const recent = store.getTaskPlan('task-recent-run')!;
      expect(recent.status).toBe('executing');
      expect(recent.pauseReason).toBeNull();
      expect(store.listTaskEvents('task-recent-run').find((e) => e.type === 'resumed')!.payload.windowMs).toBe(DEFAULT_RESUME_WINDOW_MS);
      // 已暂停的 task-stale / task-custom-window 不是活跃任务，不会被再次拉起
      expect(startSpy).not.toHaveBeenCalledWith('task-stale');
      expect(startSpy).not.toHaveBeenCalledWith('task-custom-window');
    } finally {
      startSpy.mockRestore();
    }
  });
});

describe('recoverInterrupted：10 分钟崩溃循环熔断', () => {
  test('10 分钟内自动恢复 2 次后第三次熔断为 paused，pauseReason 明确；新用户消息后恢复', async () => {
    const { store, cwd } = setup('breaker');
    const taskId = 'task-loop';
    createTask(store, taskId, cwd);
    putPlan(store, taskId, { status: 'executing', updatedAt: Date.now() });
    const orch = new WorkflowOrchestrator(store, new StubRunner(store) as any);
    const startSpy = jest.spyOn(orch, 'start').mockImplementation(() => ({}) as any);
    try {
      orch.recoverInterrupted();
      await immediate();
      expect(startSpy).toHaveBeenCalledTimes(1);

      await sleep(3);
      orch.recoverInterrupted();
      await immediate();
      expect(startSpy).toHaveBeenCalledTimes(2);
      let resumed = store.listTaskEvents(taskId).filter((e) => e.type === 'resumed');
      expect(resumed).toHaveLength(2);
      expect(resumed.map((e) => e.payload.attempt)).toEqual([1, 2]);
      expect(store.getTaskPlan(taskId)!.status).toBe('executing');

      await sleep(3);
      orch.recoverInterrupted();
      await immediate();
      // 第三次不调用 start，熔断为 paused/runtime_error
      expect(startSpy).toHaveBeenCalledTimes(2);
      const paused = store.getTaskPlan(taskId)!;
      expect(paused.status).toBe('paused');
      expect(paused.pauseKind).toBe('runtime_error');
      expect(paused.pauseReason).toBe('10 分钟内已自动恢复 2 次且无新用户消息，已熔断，请手动重试');
      expect(paused.error).toBe(paused.pauseReason);
      const events = store.listTaskEvents(taskId);
      expect(events.filter((e) => e.type === 'resumed')).toHaveLength(2);
      const breakerEvent = events.find((e) => e.payload?.autoResumeCircuitBroken === true);
      expect(breakerEvent).toBeTruthy();
      expect(breakerEvent!.type).toBe('failure');
      expect(breakerEvent!.payload.recentAutoResumes).toBe(2);
      expect(breakerEvent!.payload.circuitThreshold).toBe(DEFAULT_CIRCUIT_THRESHOLD);

      // 熔断后用户发新消息（模拟用户点击重试，任务再次活跃并又遇重启）→ 计数清零并自动续跑
      await sleep(5);
      store.addMessage(taskId, { role: 'user', content: '请继续重试' });
      const active = store.getTaskPlan(taskId)!;
      store.upsertTaskPlan({ ...active, status: 'executing', pauseKind: null, pauseReason: null, error: null, updatedAt: Date.now() });
      orch.recoverInterrupted();
      await immediate();
      expect(startSpy).toHaveBeenCalledTimes(3);
      resumed = store.listTaskEvents(taskId).filter((e) => e.type === 'resumed');
      expect(resumed).toHaveLength(3);
      expect(resumed[2].payload.attempt).toBe(1);
      const recovered = store.getTaskPlan(taskId)!;
      expect(recovered.status).toBe('executing');
      expect(recovered.pauseKind).toBeNull();
    } finally {
      startSpy.mockRestore();
    }
  });

  test('熔断窗口与阈值可注入：窗外事件不计入，阈值 1 时已有 1 次即熔断', async () => {
    const { store, cwd } = setup('breaker-opts');
    const at = Date.now();
    const insertAutoResume = (taskId: string, startedAt: number, attempt: number): void => {
      store.insertTaskEvent({
        id: `evt-${taskId}-${attempt}`,
        taskId,
        type: 'resumed',
        phase: 'system',
        actorKind: 'system',
        actorName: '编排器',
        title: '服务重启后自动续跑',
        detail: '',
        status: 'done',
        parentId: null,
        runId: null,
        startedAt,
        endedAt: null,
        artifactId: null,
        payload: { auto: true, reason: 'restart', attempt, windowMs: DEFAULT_RESUME_WINDOW_MS },
      });
    };

    createTask(store, 'task-old-events', cwd);
    putPlan(store, 'task-old-events', { status: 'executing', updatedAt: at });
    insertAutoResume('task-old-events', at - 20 * 60 * 1000, 1);
    insertAutoResume('task-old-events', at - 19 * 60 * 1000, 2);

    const orch = new WorkflowOrchestrator(store, new StubRunner(store) as any);
    const startSpy = jest.spyOn(orch, 'start').mockImplementation(() => ({}) as any);
    try {
      // 默认 10 分钟窗口：20/19 分钟前的事件不计入 → task-old-events 自动续跑（新事件 attempt=1）
      orch.recoverInterrupted({ now: at });
      await immediate();
      expect(startSpy).toHaveBeenCalledWith('task-old-events');
      expect(store.listTaskEvents('task-old-events').filter((e) => e.type === 'resumed').map((e) => e.payload.attempt)).toEqual([1, 2, 1]);

      // 注入 30 分钟窗口：task-old-events 的 2 条旧事件 + 本次事件都在窗内 → 熔断
      orch.recoverInterrupted({ now: at + 1000, circuitWindowMs: 30 * 60 * 1000 });
      await immediate();
      const paused = store.getTaskPlan('task-old-events')!;
      expect(paused.status).toBe('paused');
      expect(paused.pauseReason).toBe('30 分钟内已自动恢复 3 次且无新用户消息，已熔断，请手动重试');

      // 注入阈值 1：窗内已有 1 次自动恢复且无新用户消息 → 首次检查即熔断
      createTask(store, 'task-threshold', cwd);
      putPlan(store, 'task-threshold', { status: 'executing', updatedAt: at });
      insertAutoResume('task-threshold', at - 1000, 1);
      orch.recoverInterrupted({ now: at + 1000, circuitThreshold: 1 });
      await immediate();
      const paused2 = store.getTaskPlan('task-threshold')!;
      expect(paused2.status).toBe('paused');
      expect(paused2.pauseKind).toBe('runtime_error');
      expect(paused2.pauseReason).toBe('10 分钟内已自动恢复 1 次且无新用户消息，已熔断，请手动重试');
    } finally {
      startSpy.mockRestore();
    }
  });
});

describe('recoverInterrupted：续跑语义', () => {
  test('已完成步骤不重跑：真实 start() 只重跑原 running 的当前步骤', async () => {
    const { store, cwd } = setup('steps');
    const taskId = 'task-steps';
    createTask(store, taskId, cwd);
    const at = Date.now();
    putPlan(store, taskId, { status: 'executing', approvedAt: at - 10000, updatedAt: at - 2000 });
    const s1Finished = at - 8000;
    putStep(store, taskId, 's1', 1, {
      status: 'completed',
      attempts: 1,
      output: '步骤一已完成',
      startedAt: at - 9000,
      finishedAt: s1Finished,
      updatedAt: s1Finished,
      sessionId: 'orig-s1-session',
    });
    putStep(store, taskId, 's2', 2, {
      status: 'running',
      attempts: 1,
      startedAt: at - 1500,
      updatedAt: at - 1500,
      dependsOn: ['s1'],
    });
    putRun(store, { id: 'run-s2', taskId, stepId: 's2', status: 'running', startedAt: at - 1500 });

    const runner = new StubRunner(store);
    const orch = new WorkflowOrchestrator(store, runner as any);
    orch.recoverInterrupted();

    // 等当前步骤完成并等编排器空闲（后续验收阶段因桩未提交结论会暂停，不影响步骤断言）
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline && store.getPlanStep('s2')!.status !== 'completed') {
      await sleep(20);
    }
    while (Date.now() < deadline && orch.getWorkflow(taskId).running) {
      await sleep(20);
    }

    const s2 = store.getPlanStep('s2')!;
    expect(s2.status).toBe('completed');
    expect(s2.attempts).toBe(2);
    expect(s2.output).toContain('相关文件已更新');
    const s1 = store.getPlanStep('s1')!;
    expect(s1.status).toBe('completed');
    expect(s1.attempts).toBe(1);
    expect(s1.output).toBe('步骤一已完成');
    expect(s1.finishedAt).toBe(s1Finished);
    expect(s1.sessionId).toBe('orig-s1-session');

    const stepCalls = runner.calls.filter((c) => c.mode === 'step');
    expect(stepCalls).toHaveLength(1);
    expect(stepCalls[0].stepId).toBe('s2');
    expect(runner.calls.some((c) => c.stepId === 's1')).toBe(false);
    const resumed = store.listTaskEvents(taskId).filter((e) => e.type === 'resumed');
    expect(resumed).toHaveLength(1);
    expect(resumed[0].payload).toMatchObject({ auto: true, reason: 'restart', attempt: 1 });
  });
});
