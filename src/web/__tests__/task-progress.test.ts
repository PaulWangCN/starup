/**
 * 任务进度（TaskProgress）统一契约回归：
 * - computeTaskProgress 纯函数：旧 steps 优先 / workers 次之 / 无工作单元时 active→动画条、否则 0%；
 *   待验收与已交付 100%；已取消隐藏；暂停或等待用户不显示 indeterminate；百分比封顶 99。
 * - 真实 WebStore + WebRunner：listTaskSummaries 批量推导顶层 progress 与 workflow.progress（无计划的任务也有进度）。
 * - 真实 WebStore + WorkflowOrchestrator：getWorkflow 返回 progress。
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { WebStore } from '../store';
import { WebRunner, type WorkflowHooks, type WorkflowTurnResult } from '../runner';
import { WorkflowOrchestrator, type WorkflowRunnerLike } from '../orchestrator';
import { computeTaskProgress, type TaskProgressInput } from '../taskProgress';
import type { PlanStep, SessionRow, TaskPlan, WorkerStatus, WorkflowWorker } from '../types';

function workers(...statuses: WorkerStatus[]): Array<{ status: WorkerStatus }> {
  return statuses.map((status) => ({ status }));
}

function input(over: Partial<TaskProgressInput> = {}): TaskProgressInput {
  return {
    phase: 'developing',
    stepsTotal: 0,
    stepsCompleted: 0,
    workers: [],
    ...over,
  };
}

describe('computeTaskProgress：纯函数规则', () => {
  test('旧计划步骤优先：developing 用 steps 的完成比与标签', () => {
    const progress = computeTaskProgress(
      input({
        stepsTotal: 5,
        stepsCompleted: 3,
        // 有 steps 时忽略 workers
        workers: workers('reported', 'running'),
        planStatus: 'executing',
      })
    );
    expect(progress).toEqual({
      percent: 60,
      visible: true,
      indeterminate: false,
      completed: 3,
      total: 5,
      source: 'steps',
      label: '步骤 3/5 已完成',
    });
  });

  test('workers 进度：reported/merged 计完成，进行中 worker 不显示 indeterminate', () => {
    const running = computeTaskProgress(
      input({ workers: workers('reported', 'running'), planStatus: 'executing' })
    );
    expect(running).toEqual({
      percent: 50,
      visible: true,
      indeterminate: false,
      completed: 1,
      total: 2,
      source: 'workers',
      label: '子代理 1/2 已完成',
    });

    const justStarted = computeTaskProgress(
      input({ workers: workers('queued', 'running'), runsActive: true })
    );
    expect(justStarted).toEqual({
      percent: 0,
      visible: true,
      indeterminate: false,
      completed: 0,
      total: 2,
      source: 'workers',
      label: '子代理 0/2 已完成',
    });
  });

  test('workers reported/merged 计完成，failed/stopped/idle 不计完成', () => {
    const progress = computeTaskProgress(
      input({ workers: workers('reported', 'merged', 'reported', 'failed') })
    );
    expect(progress).toEqual({
      percent: 75,
      visible: true,
      indeterminate: false,
      completed: 3,
      total: 4,
      source: 'workers',
      label: '子代理 3/4 已完成',
    });
  });

  test('无工作单元但真正在跑（runsActive / 计划 planning|executing|review）→ indeterminate 动画条', () => {
    const cases: Array<Partial<TaskProgressInput>> = [
      { planStatus: 'planning' },
      { planStatus: 'executing' },
      { planStatus: 'review' },
      { planStatus: 'idle', runsActive: true },
      { planStatus: null, runsActive: true },
    ];
    for (const over of cases) {
      expect(computeTaskProgress(input(over))).toEqual({
        percent: null,
        visible: true,
        indeterminate: true,
        completed: 0,
        total: 0,
        source: 'none',
        label: null,
      });
    }
  });

  test('无工作单元且未开始 / 非运行态 → 0% 确定进度', () => {
    for (const over of [{}, { planStatus: 'idle' as const }, { planStatus: 'paused' as const }, { planStatus: 'idle' as const, runsActive: false }]) {
      expect(computeTaskProgress(input(over))).toEqual({
        percent: 0,
        visible: true,
        indeterminate: false,
        completed: 0,
        total: 0,
        source: 'none',
        label: null,
      });
    }
  });

  test('暂停（pauseKind）或等待用户时不显示 indeterminate', () => {
    for (const over of [
      { planStatus: 'executing' as const, pauseKind: 'manual' as const },
      { planStatus: 'executing' as const, pauseKind: 'awaiting_user' as const },
      { planStatus: 'executing' as const, pauseKind: 'plan_review' as const, waitingOnYou: true },
      { planStatus: 'executing' as const, runsActive: true, waitingOnYou: true },
      { planStatus: 'executing' as const, runsActive: true, pauseKind: 'manual' as const },
    ]) {
      const progress = computeTaskProgress(input(over));
      expect(progress.indeterminate).toBe(false);
      expect(progress.percent).toBe(0);
      expect(progress.visible).toBe(true);
      expect(progress.source).toBe('none');
    }
  });

  test('待验收 / 已交付：100%，优先 steps，其次 workers，最后 phase', () => {
    expect(
      computeTaskProgress(
        input({ phase: 'awaiting_acceptance', stepsTotal: 2, stepsCompleted: 1, workers: workers('reported') })
      )
    ).toEqual({
      percent: 100,
      visible: true,
      indeterminate: false,
      completed: 1,
      total: 2,
      source: 'steps',
      label: '步骤 1/2 已完成',
    });

    expect(
      computeTaskProgress(
        input({ phase: 'awaiting_acceptance', workers: workers('reported', 'merged', 'running') })
      )
    ).toEqual({
      percent: 100,
      visible: true,
      indeterminate: false,
      completed: 2,
      total: 3,
      source: 'workers',
      label: '子代理 2/3 已完成',
    });

    expect(computeTaskProgress(input({ phase: 'delivered' }))).toEqual({
      percent: 100,
      visible: true,
      indeterminate: false,
      completed: 0,
      total: 0,
      source: 'phase',
      label: null,
    });

    expect(
      computeTaskProgress(input({ phase: 'delivered', workers: workers('merged') }))
    ).toEqual({
      percent: 100,
      visible: true,
      indeterminate: false,
      completed: 1,
      total: 1,
      source: 'workers',
      label: '子代理 1/1 已完成',
    });
  });

  test('已取消：隐藏进度条（即使有 steps / workers）', () => {
    expect(
      computeTaskProgress(
        input({
          phase: 'cancelled',
          stepsTotal: 3,
          stepsCompleted: 2,
          workers: workers('running', 'reported'),
          planStatus: 'executing',
          runsActive: true,
        })
      )
    ).toEqual({
      percent: null,
      visible: false,
      indeterminate: false,
      completed: 0,
      total: 0,
      source: 'none',
      label: null,
    });
  });

  test('进行中 total / percent 封顶 99（四舍五入取整）', () => {
    // steps 全部完成但阶段仍是 developing：不能提前显示 100%
    expect(
      computeTaskProgress(input({ stepsTotal: 3, stepsCompleted: 3, planStatus: 'executing' }))
    ).toMatchObject({ percent: 99, completed: 3, total: 3, source: 'steps', indeterminate: false, visible: true });

    // workers 全部 reported/merged 但任务尚未进入待验收
    expect(
      computeTaskProgress(input({ workers: workers('reported', 'merged'), planStatus: 'executing' }))
    ).toMatchObject({ percent: 99, completed: 2, total: 2, source: 'workers', indeterminate: false });

    // 2/3 → 67
    expect(
      computeTaskProgress(input({ workers: workers('reported', 'merged', 'running') }))
    ).toMatchObject({ percent: 67, completed: 2, total: 3 });
  });
});

// ------------------------------------------------------------------ 真实 store / runner / orchestrator 夹具

let tmpDir = '';
let store: WebStore;
let runner: WebRunner;

function createTask(id: string, title = `进度测试任务 ${id}`, taskStatus = 'in_progress'): void {
  const at = Date.now();
  const row: SessionRow = {
    id,
    kind: 'task',
    title,
    description: '',
    workspaceId: 'ws-test',
    workspacePath: tmpDir,
    agentId: 'builtin-assistant',
    agentName: '总控助手',
    agentIcon: 'assistant',
    agentColor: '#2c5f63',
    cwd: tmpDir,
    isolation: false,
    gitMode: 'direct',
    branch: null,
    baseBranch: null,
    worktreeId: null,
    modelConfigId: null,
    modelId: null,
    taskStatus,
    taskOrder: null,
    statusChangedAt: null,
    boardId: null,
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
}

function setPlan(taskId: string, patch: Partial<TaskPlan>): void {
  const at = Date.now();
  store.upsertTaskPlan({
    taskId,
    summary: '',
    status: 'executing',
    pauseReason: null,
    pauseKind: null,
    error: null,
    runCount: 0,
    version: 1,
    approvedAt: at,
    acceptedAt: null,
    reworkCount: 0,
    autoReworkCount: 0,
    feedback: null,
    degraded: false,
    schedulingVersion: 0,
    createdAt: at,
    updatedAt: at,
    ...patch,
  });
}

function addWorker(id: string, taskId: string, status: WorkerStatus): void {
  const at = Date.now();
  const worker: WorkflowWorker = {
    id,
    taskId,
    name: `子代理 ${id}`,
    role: '实现',
    status,
    sessionId: null,
    cwd: tmpDir,
    branch: null,
    worktreePath: null,
    report: null,
    error: null,
    createdAt: at,
    updatedAt: at,
    mergedAt: status === 'merged' ? at : null,
  };
  store.insertWorker(worker);
}

function addStep(id: string, taskId: string, seq: number, status: PlanStep['status']): void {
  const at = Date.now();
  store.insertPlanStep({
    id,
    taskId,
    seq,
    title: `步骤 ${seq}`,
    description: '',
    instruction: '实现',
    agentId: 'builtin-assistant',
    modelConfigId: null,
    modelId: null,
    dependsOn: [],
    acceptance: [],
    status,
    attempts: 0,
    output: null,
    error: null,
    sessionId: null,
    startedAt: null,
    finishedAt: null,
    updatedAt: at,
  });
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(process.env.STARUP_TEST_TMP || os.tmpdir(), 'starup-task-progress-'));
  store = new WebStore(path.join(tmpDir, 'data'));
  runner = new WebRunner(store, {} as any, () => undefined);
});

afterEach(() => {
  try {
    store.close();
  } catch {
    /* ignore */
  }
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    /* Windows 文件句柄延迟释放时忽略临时目录清理失败 */
  }
});

describe('listTaskSummaries：批量推导顶层 progress', () => {
  test('步骤 / 子代理 / 无计划 / 待验收 / 已交付 / 取消 / 暂停 的进度与 workflow.progress', async () => {
    createTask('t-steps');
    setPlan('t-steps', { status: 'executing' });
    addStep('s-1', 't-steps', 1, 'completed');
    addStep('s-2', 't-steps', 2, 'pending');

    createTask('t-workers');
    setPlan('t-workers', { status: 'executing' });
    addWorker('w-1', 't-workers', 'reported');
    addWorker('w-2', 't-workers', 'running');

    // 无计划、无 worker：按未开始的 0% 处理，workflow 仍为 null
    createTask('t-idle');

    createTask('t-accept');
    setPlan('t-accept', { status: 'completed' });
    addWorker('w-3', 't-accept', 'merged');

    createTask('t-delivered');
    setPlan('t-delivered', { status: 'completed', acceptedAt: Date.now() });

    createTask('t-cancelled');
    setPlan('t-cancelled', { status: 'cancelled' });
    addWorker('w-4', 't-cancelled', 'stopped');

    createTask('t-paused');
    setPlan('t-paused', { status: 'executing', pauseKind: 'manual', pauseReason: '用户暂停' });

    const summaries = await runner.listTaskSummaries();
    const byId = new Map(summaries.map((s) => [s.id, s]));

    const steps = byId.get('t-steps')!;
    expect(steps.progress).toEqual({
      percent: 50,
      visible: true,
      indeterminate: false,
      completed: 1,
      total: 2,
      source: 'steps',
      label: '步骤 1/2 已完成',
    });
    expect(steps.workflow?.progress).toEqual(steps.progress);
    expect(steps.workflow?.stepsTotal).toBe(2);
    expect(steps.workflow?.stepsCompleted).toBe(1);

    const workerTask = byId.get('t-workers')!;
    expect(workerTask.progress).toEqual({
      percent: 50,
      visible: true,
      indeterminate: false,
      completed: 1,
      total: 2,
      source: 'workers',
      label: '子代理 1/2 已完成',
    });
    expect(workerTask.workflow?.progress).toEqual(workerTask.progress);

    const idle = byId.get('t-idle')!;
    expect(idle.workflow).toBeNull();
    expect(idle.progress).toEqual({
      percent: 0,
      visible: true,
      indeterminate: false,
      completed: 0,
      total: 0,
      source: 'none',
      label: null,
    });

    const accept = byId.get('t-accept')!;
    expect(accept.progress).toEqual({
      percent: 100,
      visible: true,
      indeterminate: false,
      completed: 1,
      total: 1,
      source: 'workers',
      label: '子代理 1/1 已完成',
    });
    expect(accept.workflow?.progress).toEqual(accept.progress);

    const delivered = byId.get('t-delivered')!;
    expect(delivered.progress).toEqual({
      percent: 100,
      visible: true,
      indeterminate: false,
      completed: 0,
      total: 0,
      source: 'phase',
      label: null,
    });
    expect(delivered.workflow?.progress).toEqual(delivered.progress);

    const cancelled = byId.get('t-cancelled')!;
    expect(cancelled.progress).toEqual({
      percent: null,
      visible: false,
      indeterminate: false,
      completed: 0,
      total: 0,
      source: 'none',
      label: null,
    });
    expect(cancelled.workflow?.progress).toEqual(cancelled.progress);

    const paused = byId.get('t-paused')!;
    expect(paused.progress).toEqual({
      percent: 0,
      visible: true,
      indeterminate: false,
      completed: 0,
      total: 0,
      source: 'none',
      label: null,
    });
  });
});

// ------------------------------------------------------------------ orchestrator.getWorkflow

class StubRunner implements WorkflowRunnerLike {
  workflowHooks: WorkflowHooks | null = null;

  async createWorkflowSession(): Promise<SessionRow> {
    throw new Error('测试不使用 createWorkflowSession');
  }

  async runWorkflowTurn(): Promise<{ runId: string; result: Promise<WorkflowTurnResult> }> {
    return { runId: 'stub-run', result: Promise.resolve({ status: 'completed' }) };
  }

  stopSession(): { ok: true; stopping: boolean } {
    return { ok: true, stopping: false };
  }

  notify(_entity: 'sessions' | 'tasks', _id?: string): void {
    /* no-op */
  }
}

describe('orchestrator.getWorkflow：返回 progress', () => {
  test('workers 进度 / 无工作单元 active→indeterminate / 取消隐藏', () => {
    const orch = new WorkflowOrchestrator(store, new StubRunner());

    createTask('wf-workers');
    setPlan('wf-workers', { status: 'executing' });
    addWorker('wf-w-1', 'wf-workers', 'reported');
    addWorker('wf-w-2', 'wf-workers', 'running');
    const withWorkers = orch.getWorkflow('wf-workers');
    expect(withWorkers.steps).toEqual([]);
    expect(withWorkers.progress).toEqual({
      percent: 50,
      visible: true,
      indeterminate: false,
      completed: 1,
      total: 2,
      source: 'workers',
      label: '子代理 1/2 已完成',
    });

    createTask('wf-active');
    setPlan('wf-active', { status: 'executing' });
    expect(orch.getWorkflow('wf-active').progress).toEqual({
      percent: null,
      visible: true,
      indeterminate: true,
      completed: 0,
      total: 0,
      source: 'none',
      label: null,
    });

    createTask('wf-cancelled');
    setPlan('wf-cancelled', { status: 'cancelled' });
    expect(orch.getWorkflow('wf-cancelled').progress).toEqual({
      percent: null,
      visible: false,
      indeterminate: false,
      completed: 0,
      total: 0,
      source: 'none',
      label: null,
    });
  });
});
