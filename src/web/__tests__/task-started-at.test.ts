/**
 * 任务计时起点（真正开工时刻 startedAt）契约回归：
 * - deriveTaskStartedAt 纯函数：候选（首条 user 消息 / 计划创建 / 最早运行开始）取最小、clamp 到 >= createdAt、无候选为 null；
 * - WebStore.getTaskStartedAt / listTaskStartedAt：先创建后开工只算开工时刻，仅 plan/run 时取最小，全无为 null，
 *   assistant/system 消息不当作开工，会话 createdAt 之前的候选被 clamp；
 * - WebRunner.getSession / listSessions / listTaskSummaries 与 WorkflowOrchestrator.getWorkflow 统一下发 startedAt。
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { WebStore, deriveTaskStartedAt } from '../store';
import { WebRunner, type WorkflowHooks, type WorkflowTurnResult } from '../runner';
import { WorkflowOrchestrator, type WorkflowRunnerLike } from '../orchestrator';
import type { SessionRow, TaskPlan, TaskRun } from '../types';

const T0 = 1_600_000_000_000;

function makeRow(id: string, kind: SessionRow['kind'], createdAt: number): SessionRow {
  return {
    id,
    kind,
    title: `测试 ${id}`,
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
    taskStatus: kind === 'task' ? 'in_progress' : null,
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
    createdAt,
    updatedAt: createdAt,
    lastMessageAt: createdAt,
  };
}

function createTask(id: string, createdAt = T0): void {
  store.createTask(makeRow(id, 'task', createdAt), createdAt);
}

function setPlan(taskId: string, createdAt: number, patch: Partial<TaskPlan> = {}): void {
  store.upsertTaskPlan({
    taskId,
    summary: '',
    status: 'executing',
    pauseReason: null,
    pauseKind: null,
    error: null,
    runCount: 0,
    version: 1,
    approvedAt: createdAt,
    acceptedAt: null,
    reworkCount: 0,
    autoReworkCount: 0,
    feedback: null,
    degraded: false,
    schedulingVersion: 0,
    createdAt,
    updatedAt: createdAt,
    ...patch,
  });
}

function addRun(taskId: string, id: string, startedAt: number): void {
  const run: TaskRun = {
    id,
    taskId,
    stepId: null,
    stageId: 'in_progress',
    agentId: 'builtin-assistant',
    kind: 'plan',
    status: 'completed',
    sessionId: null,
    error: null,
    summary: null,
    startedAt,
    finishedAt: startedAt + 1_000,
  };
  store.insertTaskRun(run);
}

let tmpDir = '';
let store: WebStore;
let runner: WebRunner;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(process.env.STARUP_TEST_TMP || os.tmpdir(), 'starup-task-started-at-'));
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

describe('deriveTaskStartedAt：纯函数口径', () => {
  test('候选取 >0 有限最小值', () => {
    expect(deriveTaskStartedAt(T0, [T0 + 5000, T0 + 2000, T0 + 9000])).toBe(T0 + 2000);
    expect(deriveTaskStartedAt(T0, [T0 + 1000])).toBe(T0 + 1000);
  });

  test('候选早于会话创建时刻时 clamp 到 createdAt（先取候选最小值再 clamp）', () => {
    expect(deriveTaskStartedAt(T0, [T0 - 5000, T0 - 1])).toBe(T0);
    expect(deriveTaskStartedAt(T0, [T0 - 5000, T0 + 3000])).toBe(T0);
    expect(deriveTaskStartedAt(T0, [T0 + 3000, T0 + 4000])).toBe(T0 + 3000);
  });

  test('无候选 / 非法候选（null、undefined、NaN、0、负数）返回 null 或忽略', () => {
    expect(deriveTaskStartedAt(T0, [])).toBeNull();
    expect(deriveTaskStartedAt(T0, [null, undefined, Number.NaN, 0, -1])).toBeNull();
    expect(deriveTaskStartedAt(T0, [null, Number.POSITIVE_INFINITY, T0 + 7])).toBe(T0 + 7);
  });

  test('会话 createdAt 缺失时直接用候选', () => {
    expect(deriveTaskStartedAt(null, [T0 + 100])).toBe(T0 + 100);
    expect(deriveTaskStartedAt(undefined, [])).toBeNull();
  });
});

describe('WebStore.getTaskStartedAt：先创建后开工 / plan / run / 无记录', () => {
  test('先创建后开工：返回任务会话首条 user 消息的 created_at（不把等待时间算进来）', () => {
    createTask('t-late', T0);
    // 非 user 角色消息不算开工
    store.addMessage('t-late', { role: 'system', content: '系统记录' });
    expect(store.getTaskStartedAt('t-late')).toBeNull();

    const first = store.addMessage('t-late', { role: 'user', content: '开始吧' });
    const second = store.addMessage('t-late', { role: 'user', content: '再补一句' });
    expect(first.createdAt).toBeGreaterThan(T0);
    expect(store.getTaskStartedAt('t-late')).toBe(first.createdAt);
    expect(second.createdAt).toBeGreaterThanOrEqual(first.createdAt);
  });

  test('只有计划 / 只有运行 / 三者并存取最小值', () => {
    createTask('t-plan', T0);
    setPlan('t-plan', T0 + 60_000);
    expect(store.getTaskStartedAt('t-plan')).toBe(T0 + 60_000);

    createTask('t-run', T0);
    addRun('t-run', 'run-1', T0 + 30_000);
    addRun('t-run', 'run-2', T0 + 90_000);
    expect(store.getTaskStartedAt('t-run')).toBe(T0 + 30_000);

    createTask('t-min', T0);
    store.addMessage('t-min', { role: 'user', content: 'hi' }); // Date.now()，远大于 T0
    setPlan('t-min', T0 + 60_000);
    addRun('t-min', 'run-min', T0 + 30_000);
    expect(store.getTaskStartedAt('t-min')).toBe(T0 + 30_000);
  });

  test('无任何开工记录（无消息、无计划、无运行）返回 null；早于创建时刻的记录被 clamp', () => {
    createTask('t-empty', T0);
    expect(store.getTaskStartedAt('t-empty')).toBeNull();

    createTask('t-early', T0);
    setPlan('t-early', T0 - 5_000);
    addRun('t-early', 'run-early', T0 - 1_000);
    expect(store.getTaskStartedAt('t-early')).toBe(T0);
  });

  test('listTaskStartedAt 批量结果与单条派生一致（无记录任务为 null，非任务会话不入表）', () => {
    createTask('b-late', T0);
    store.addMessage('b-late', { role: 'user', content: 'hi' });
    createTask('b-plan', T0);
    setPlan('b-plan', T0 + 1234);
    createTask('b-empty', T0);
    store.insertSession(makeRow('chat-1', 'chat', T0));

    const batch = store.listTaskStartedAt();
    expect(batch.get('b-late') ?? null).toBe(store.getTaskStartedAt('b-late'));
    expect(batch.get('b-plan')).toBe(T0 + 1234);
    expect(batch.get('b-empty')).toBeNull();
    expect(batch.has('chat-1')).toBe(false);
  });

  test('同一写版本内批量结果随写入更新（无陈旧缓存）', () => {
    createTask('b-fresh', T0);
    expect(store.listTaskStartedAt().get('b-fresh')).toBeNull();
    addRun('b-fresh', 'run-fresh', T0 + 500);
    expect(store.listTaskStartedAt().get('b-fresh')).toBe(T0 + 500);
  });
});

describe('视图下发：SessionDetail / TaskSummary / WorkflowView 统一带 startedAt', () => {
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

  test('getSession / listSessions / listTaskSummaries / getWorkflow', async () => {
    createTask('v-late', T0);
    const first = store.addMessage('v-late', { role: 'user', content: '开工' });
    createTask('v-empty', T0);
    store.insertSession(makeRow('v-chat', 'chat', T0));

    const session = await runner.getSession('v-late');
    expect(session.createdAt).toBe(T0); // 创建时间语义不变
    expect(session.startedAt).toBe(first.createdAt);

    const emptySession = await runner.getSession('v-empty');
    expect(emptySession.startedAt).toBeNull();
    expect(emptySession.createdAt).toBe(T0);

    const chatSession = await runner.getSession('v-chat');
    expect(chatSession.startedAt).toBeNull();

    const listed = await runner.listSessions('task');
    const listedById = new Map(listed.map((s) => [s.id, s]));
    expect(listedById.get('v-late')?.startedAt).toBe(first.createdAt);
    expect(listedById.get('v-empty')?.startedAt).toBeNull();

    const summaries = await runner.listTaskSummaries();
    const summaryById = new Map(summaries.map((s) => [s.id, s]));
    expect(summaryById.get('v-late')?.createdAt).toBe(T0);
    expect(summaryById.get('v-late')?.startedAt).toBe(first.createdAt);
    expect(summaryById.get('v-empty')?.startedAt).toBeNull();

    const orch = new WorkflowOrchestrator(store, new StubRunner());
    expect(orch.getWorkflow('v-late').startedAt).toBe(first.createdAt);
    expect(orch.getWorkflow('v-empty').startedAt).toBeNull();
  });

  test('867b0020 场景复现：先创建、隔 8h54m 才收到首条用户消息，计时起点取首条用户消息而不是 createdAt', () => {
    const WAIT_MS = (8 * 60 + 54) * 60 * 1000; // 8 小时 54 分等待
    const created = Date.now() - WAIT_MS;
    const taskId = 'task-867b0020';
    store.createTask(makeRow(taskId, 'task', created), created);
    const first = store.addMessage(taskId, { role: 'user', content: '开始' });
    const startedAt = store.getTaskStartedAt(taskId);
    // 起点是首条 user 消息，而不是 8h54m 前的 createdAt
    expect(startedAt).toBe(first.createdAt);
    expect(startedAt).not.toBe(created);
    expect(startedAt! - created).toBeGreaterThanOrEqual(WAIT_MS);
  });
});
