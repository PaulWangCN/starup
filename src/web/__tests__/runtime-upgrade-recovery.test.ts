/**
 * 版本升级后的首次启动收敛：上一版本（含没有 runtime_claims 的旧同进程版本）被打断的活跃计划
 * 按「更新中断」一次性收敛并自动续跑；同一版本内的崩溃重启仍按 runtime_error 等人工重试。
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { WebStore } from '../store';
import { WebRunner, type WorkflowTurnResult } from '../runner';
import { WorkflowOrchestrator, type WorkflowRunnerLike } from '../orchestrator';
import { ensureDefaultBoard } from '../boards';
import { INTERRUPTED_BY_UPDATE_PAUSE_KIND } from '../taskPhase';
import type { SessionRow, TaskPlan } from '../types';

jest.setTimeout(30000);

const cleanups: Array<() => void> = [];

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function setup(name: string): { store: WebStore; cwd: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `starup-upgrade-recovery-${name}-`));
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
    title: `升级恢复测试任务 ${id}`,
    description: '升级恢复测试任务',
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

function putPlan(store: WebStore, taskId: string): TaskPlan {
  const at = Date.now();
  const plan: TaskPlan = {
    taskId,
    summary: '执行中',
    status: 'executing',
    pauseReason: null,
    pauseKind: null,
    error: null,
    runCount: 1,
    version: 1,
    approvedAt: at,
    acceptedAt: null,
    reworkCount: 0,
    createdAt: at,
    updatedAt: at,
  };
  store.upsertTaskPlan(plan);
  return plan;
}

class StubRunner implements WorkflowRunnerLike {
  workflowHooks: any = null;
  calls: Array<{ sessionId: string; mode: string; directive: string }> = [];
  notifications: Array<{ entity: string; id?: string }> = [];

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
    this.calls.push({
      sessionId,
      mode: wf.mode,
      directive: (opts.systemDirective ?? '').trim(),
    });
    return { runId: `stub-run-${this.calls.length}`, result: Promise.resolve({ status: 'completed' } as WorkflowTurnResult) };
  }

  stopSession(): { ok: true; stopping: boolean } {
    return { ok: true, stopping: true };
  }

  notify(entity: 'sessions' | 'tasks' = 'tasks', id?: string): void {
    this.notifications.push({ entity, id });
  }
}

describe('升级后的首次启动：打断计划按「更新中断」收敛并自动续跑', () => {
  test('fromUpgrade=true：活跃计划 relabel 为 interrupted_by_update 并自动续跑', async () => {
    const { store, cwd } = setup('from-upgrade');
    createTask(store, 't-up', cwd);
    putPlan(store, 't-up');
    const runner = new StubRunner(store);
    const orch = new WorkflowOrchestrator(store, runner, { listLiveRuntimeIds: () => [] });

    orch.recoverInterrupted({ fromUpgrade: true });
    await sleep(20);

    const plan = store.getTaskPlan('t-up');
    // 自动续跑会重新进入执行态（不再是 runtime_error 等人工重试）。
    expect(plan?.pauseKind).not.toBe('runtime_error');
    expect(runner.calls.length).toBeGreaterThanOrEqual(1);
    expect(runner.calls[0].directive).toMatch(/自动继续/);
    const events = store.listTaskEvents('t-up');
    expect(events.some((e) => String(e.title ?? '').includes('升级'))).toBe(true);
    expect(events.some((e) => String(e.title ?? '').includes('更新中断，已自动继续'))).toBe(true);
  });

  test('fromUpgrade 缺省（同版本崩溃重启）：仍按 runtime_error 等人工重试，不自动续跑', async () => {
    const { store, cwd } = setup('same-version');
    createTask(store, 't-crash', cwd);
    putPlan(store, 't-crash');
    const runner = new StubRunner(store);
    const orch = new WorkflowOrchestrator(store, runner, { listLiveRuntimeIds: () => [] });

    orch.recoverInterrupted();
    await sleep(20);

    const plan = store.getTaskPlan('t-crash');
    expect(plan?.status).toBe('paused');
    expect(plan?.pauseKind).toBe('runtime_error');
    expect(runner.calls.length).toBe(0);
  });

  test('fromUpgrade=true 也不碰被存活 runtime 认领的任务', async () => {
    const { store, cwd } = setup('live-claim');
    createTask(store, 't-live', cwd);
    putPlan(store, 't-live');
    store.claimTaskForRuntime('rt-live', 't-live', 'run-live');
    const runner = new StubRunner(store);
    const orch = new WorkflowOrchestrator(store, runner, { listLiveRuntimeIds: () => ['rt-live'] });

    orch.recoverInterrupted({ fromUpgrade: true });
    await sleep(20);

    expect(store.getTaskPlan('t-live')?.status).toBe('executing');
    expect(runner.calls.length).toBe(0);
  });
});

describe('排空收尾栅栏', () => {
  test('finish-tasks 等 run 收尾栅栏归零后才 resolve（不会在 onTaskRunSettled 之前关运行时）', async () => {
    const { store } = setup('settle-barrier');
    const runner = new WebRunner(store, {} as any, () => undefined, { runtimeId: 'rt-settle' });
    (runner as any).settlePending = 1;
    let resolved = false;
    void runner.beginDrain({ mode: 'finish-tasks', quietMs: 5 }).then(() => {
      resolved = true;
    });
    await sleep(60);
    expect(resolved).toBe(false);
    (runner as any).settlePending = 0;
    (runner as any).scheduleDrainCheck();
    await sleep(40);
    expect(resolved).toBe(true);
  });
});
