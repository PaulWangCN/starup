/**
 * 计划阶段推导（planPhases）与版本连续性回归测试：
 * - 纯只读推导：plan_revisions + 当前 task_plans/plan_steps + task_runs + task_events → PlanPhase[]；
 * - 编排器真实流程：首次规划 → 验收未通过自动返工 → 再次归档重规划（phases 始终保留旧图）；
 * - 规划提交连续失败暂停（lastPlanFailure 进入 pauseReason/error）与 retry 后版本单调递增。
 * 不调用大模型：FakeRunner 只替代模型回合，hook 全部走编排器真实实现。
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { WebStore } from '../store';
import { buildPlanPhases } from '../planPhases';
import { buildReviewCriteria } from '../reviewCriteria';
import { WorkflowOrchestrator, type WorkflowRunnerLike } from '../orchestrator';
import type { WorkflowHookContext, WorkflowHooks, WorkflowRunInfo, WorkflowTurnResult } from '../runner';
import type { PlanRevisionStep, PlanStep, SessionRow, TaskEvent, TaskPlan, TaskRun } from '../types';

jest.setTimeout(60000);

let tmpRoot = '';
const savedDefaultWs = process.env.STARUP_DEFAULT_WORKSPACE_ROOT;
const cleanups: Array<() => void> = [];

beforeAll(() => {
  tmpRoot = fs.mkdtempSync(path.join(process.env.STARUP_TEST_TMP || os.tmpdir(), 'starup-plan-phases-'));
  process.env.STARUP_DEFAULT_WORKSPACE_ROOT = path.join(tmpRoot, 'default-workspace');
});

afterEach(() => {
  while (cleanups.length) {
    try {
      cleanups.pop()!();
    } catch {
      /* ignore */
    }
  }
});

afterAll(() => {
  if (savedDefaultWs === undefined) delete process.env.STARUP_DEFAULT_WORKSPACE_ROOT;
  else process.env.STARUP_DEFAULT_WORKSPACE_ROOT = savedDefaultWs;
  try {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
});

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

interface Env {
  dir: string;
  cwd: string;
  store: WebStore;
}

function setup(name: string): Env {
  const dir = fs.mkdtempSync(path.join(tmpRoot, `${name}-`));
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
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      /* ignore */
    }
  });
  return { dir, cwd, store };
}

function makeTaskRow(store: WebStore, id: string, cwd: string, overrides: Partial<SessionRow> = {}): SessionRow {
  const now = Date.now();
  const row: SessionRow = {
    id,
    kind: 'task',
    title: `阶段测试任务 ${id}`,
    description: '计划阶段推导测试',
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
    createdAt: now,
    updatedAt: now,
    lastMessageAt: now,
    ...overrides,
  };
  store.createTask(row, now);
  return row;
}

// ---------------------------------------------------------------- 直接落库夹具

const T0 = 1_800_000_000_000;

function putPlan(store: WebStore, taskId: string, overrides: Partial<TaskPlan> = {}): TaskPlan {
  const plan: TaskPlan = {
    taskId,
    summary: '计划摘要',
    status: 'executing',
    pauseReason: null,
    pauseKind: null,
    error: null,
    runCount: 0,
    version: 1,
    approvedAt: T0,
    acceptedAt: null,
    reworkCount: 0,
    createdAt: T0,
    updatedAt: T0,
    ...overrides,
  };
  store.upsertTaskPlan(plan);
  return plan;
}

function putStep(store: WebStore, taskId: string, seq: number, overrides: Partial<PlanStep> = {}): PlanStep {
  const step: PlanStep = {
    id: `${taskId}-step-${seq}`,
    taskId,
    seq,
    title: `步骤 ${seq}`,
    description: `步骤 ${seq} 描述`,
    instruction: `执行步骤 ${seq}`,
    agentId: 'dyn-agent-a',
    modelConfigId: null,
    modelId: null,
    dependsOn: [],
    acceptance: [`验收 ${seq}`],
    status: 'pending',
    attempts: 0,
    output: null,
    error: null,
    sessionId: null,
    startedAt: null,
    finishedAt: null,
    updatedAt: T0,
    ...overrides,
  };
  store.insertPlanStep(step);
  return step;
}

function putRev(
  store: WebStore,
  taskId: string,
  version: number,
  kind: 'submitted' | 'edited' | 'approved' | 'feedback',
  createdAt: number,
  overrides: Partial<{ summary: string; steps: PlanRevisionStep[]; comment: string }> = {}
): void {
  store.insertPlanRevision({
    id: `rev-${taskId}-${version}-${kind}-${createdAt}`,
    taskId,
    version,
    kind,
    createdAt,
    summary: overrides.summary ?? `计划 v${version}`,
    steps: overrides.steps ?? [],
    comment: overrides.comment ?? '',
  });
}

function revStep(id: string, seq: number, overrides: Partial<PlanRevisionStep> = {}): PlanRevisionStep {
  return {
    id,
    seq,
    title: `步骤 ${seq}`,
    description: `描述 ${seq}`,
    instruction: `指令 ${seq}`,
    agentId: 'dyn-agent-a',
    acceptance: [`验收 ${seq}`],
    ...overrides,
  };
}

function putRun(store: WebStore, taskId: string, id: string, overrides: Partial<TaskRun> = {}): TaskRun {
  const run: TaskRun = {
    id,
    taskId,
    stepId: null,
    stageId: 'in_progress',
    agentId: 'builtin-assistant',
    kind: 'plan',
    status: 'completed',
    sessionId: `sess-${id}`,
    error: null,
    summary: null,
    startedAt: T0,
    finishedAt: T0 + 1000,
    ...overrides,
  };
  store.insertTaskRun(run);
  return run;
}

function putEvent(
  store: WebStore,
  taskId: string,
  type: TaskEvent['type'],
  startedAt: number,
  payload: Record<string, any> = {}
): TaskEvent {
  return store.insertTaskEvent({
    id: `evt-${taskId}-${startedAt}-${Math.random().toString(36).slice(2, 8)}`,
    taskId,
    type,
    phase: 'feedback',
    actorKind: 'user',
    actorName: '你',
    title: '事件',
    detail: '',
    status: 'info',
    parentId: null,
    runId: null,
    startedAt,
    endedAt: startedAt,
    artifactId: null,
    payload,
  });
}

// ================================================================ 直接落库推导

test('首次规划：phases 只有当前阶段，步骤与运行归属正确', () => {
  const { store } = setup('first');
  const taskId = 'task-first';
  makeTaskRow(store, taskId, '/tmp/nowhere-first');
  putPlan(store, taskId, { version: 1, summary: '首次计划摘要', createdAt: T0 });
  const s1 = putStep(store, taskId, 1, { status: 'completed', attempts: 1, sessionId: 'sess-s1', startedAt: T0 + 200, finishedAt: T0 + 400 });
  const s2 = putStep(store, taskId, 2, { dependsOn: [s1.id], status: 'running', attempts: 1, sessionId: 'sess-s2', startedAt: T0 + 500 });
  putRev(store, taskId, 1, 'submitted', T0 + 10, {
    summary: '首次计划摘要',
    steps: [
      revStep(s1.id, 1, { status: 'pending' }),
      revStep(s2.id, 2, { status: 'pending', dependsOn: [s1.id] }),
    ],
  });
  putRun(store, taskId, 'run-plan-1', { kind: 'plan', startedAt: T0 - 100, finishedAt: T0 + 5, summary: '规划完成' });
  putRun(store, taskId, 'run-s1', { kind: 'step', stepId: s1.id, status: 'completed', startedAt: T0 + 200, finishedAt: T0 + 400 });
  putRun(store, taskId, 'run-s2', { kind: 'step', stepId: s2.id, status: 'running', startedAt: T0 + 500, finishedAt: null });

  const phases = buildPlanPhases(store, taskId);
  expect(phases).toHaveLength(1);
  const cur = phases[0];
  expect(cur).toMatchObject({
    version: 1,
    kind: 'initial',
    reason: 'first',
    reasonLabel: '首次规划',
    summary: '首次计划摘要',
    active: true,
    endedAt: null,
    createdAt: T0,
  });
  expect(cur.steps.map((s) => s.id)).toEqual([s1.id, s2.id]);
  expect(cur.steps[1].dependsOn).toEqual([s1.id]);
  expect(cur.steps.map((s) => s.status)).toEqual(['completed', 'running']);
  const runIds = cur.runs.map((r) => r.id).sort();
  expect(runIds).toEqual(['run-plan-1', 'run-s1', 'run-s2']);
});

test('重规划占位（steps 为空）：旧阶段仍保留完整步骤图与运行，当前占位阶段可见', () => {
  const { store } = setup('placeholder');
  const taskId = 'task-placeholder';
  makeTaskRow(store, taskId, '/tmp/nowhere-ph');
  const future = T0 + 10_000;
  putPlan(store, taskId, { version: 2, summary: '', status: 'planning', approvedAt: null, createdAt: future });
  // 旧 v1 计划执行到一半被归档（快照带完整执行字段）
  putRev(store, taskId, 1, 'submitted', T0 + 10, {
    summary: '旧计划 v1',
    steps: [revStep('v1-s1', 1), revStep('v1-s2', 2, { dependsOn: ['v1-s1'] })],
  });
  putRev(store, taskId, 1, 'feedback', future - 500, {
    summary: '旧计划 v1',
    comment: '自动返工：机器验证未通过：测试失败，请修复后重跑全部用例',
    steps: [
      revStep('v1-s1', 1, {
        status: 'completed',
        sessionId: 'sess-v1-s1',
        attempts: 1,
        startedAt: T0 + 100,
        finishedAt: T0 + 200,
        updatedAt: T0 + 200,
        error: null,
        dependsOn: [],
      }),
      revStep('v1-s2', 2, {
        status: 'failed',
        sessionId: 'sess-v1-s2',
        attempts: 2,
        startedAt: T0 + 300,
        finishedAt: T0 + 450,
        updatedAt: T0 + 460,
        error: '命令退出码非零',
        dependsOn: ['v1-s1'],
      }),
    ],
  });
  putRun(store, taskId, 'run-plan-v1', { kind: 'plan', startedAt: T0 - 50, finishedAt: T0 + 20 });
  putRun(store, taskId, 'run-v1-s1', { kind: 'step', stepId: 'v1-s1', status: 'completed', startedAt: T0 + 100, finishedAt: T0 + 200 });
  putRun(store, taskId, 'run-v1-s2', { kind: 'step', stepId: 'v1-s2', status: 'failed', startedAt: T0 + 300, finishedAt: T0 + 450, error: '命令退出码非零' });
  putRun(store, taskId, 'run-plan-v2', { kind: 'plan', status: 'running', startedAt: future + 20, finishedAt: null });

  const phases = buildPlanPhases(store, taskId);
  expect(phases).toHaveLength(2);
  const [hist, cur] = phases;
  expect(hist).toMatchObject({
    version: 1,
    active: false,
    reason: 'auto_rework',
    reasonLabel: '自动返工',
    endedAt: future,
    summary: '旧计划 v1',
  });
  expect(hist.comment).toContain('自动返工');
  expect(hist.comment).toContain('机器验证未通过');
  expect(hist.steps).toHaveLength(2);
  expect(hist.steps[0]).toMatchObject({
    id: 'v1-s1',
    status: 'completed',
    dependsOn: [],
    acceptance: ['验收 1'],
    sessionId: 'sess-v1-s1',
    attempts: 1,
    startedAt: T0 + 100,
    finishedAt: T0 + 200,
    updatedAt: T0 + 200,
    output: null,
  });
  expect(hist.steps[1]).toMatchObject({
    id: 'v1-s2',
    status: 'failed',
    dependsOn: ['v1-s1'],
    acceptance: ['验收 2'],
    sessionId: 'sess-v1-s2',
    attempts: 2,
    error: '命令退出码非零',
  });
  expect(hist.runs.map((r) => r.id).sort()).toEqual(['run-plan-v1', 'run-v1-s1', 'run-v1-s2']);

  expect(cur).toMatchObject({
    version: 2,
    active: true,
    endedAt: null,
    summary: '',
    createdAt: future,
    reason: 'auto_rework',
    reasonLabel: '自动返工',
  });
  expect(cur.steps).toEqual([]);
  expect(cur.runs.map((r) => r.id)).toEqual(['run-plan-v2']);
  // 任何时刻 phases 至少包含最新可用步骤；总运行不重复归属
  const allRunIds = phases.flatMap((p) => p.runs.map((r) => r.id));
  expect(new Set(allRunIds).size).toBe(allRunIds.length);
  expect(allRunIds.sort()).toEqual(store.listTaskRuns(taskId).map((r) => r.id).sort());
});

test('多阶段：首次 → 验收打回（手动返工）→ 自动返工，版本/原因/时间/依赖/运行归属正确', () => {
  const { store } = setup('multi');
  const taskId = 'task-multi';
  makeTaskRow(store, taskId, '/tmp/nowhere-multi');
  const t1 = T0 + 0; // v1 placeholder created
  const t2 = T0 + 1_000; // v1 archive -> v2 placeholder
  const t3 = T0 + 2_000; // v2 archive -> v3 placeholder
  const t4 = T0 + 3_000; // v3 submitted
  const longComment = '验收打回：' + '缺少对核心逻辑的回归测试与边界用例说明，'.repeat(12);
  putPlan(store, taskId, { version: 3, summary: '第三次计划：补齐测试与边界', status: 'review', createdAt: t3 });
  putStep(store, taskId, 1, { id: 'v3-s1', status: 'completed', attempts: 1, startedAt: t3 + 10, finishedAt: t3 + 50, sessionId: 'sess-v3-s1' });
  putStep(store, taskId, 2, { id: 'v3-s2', status: 'completed', attempts: 1, dependsOn: ['v3-s1'], startedAt: t3 + 60, finishedAt: t3 + 90, sessionId: 'sess-v3-s2' });

  putRev(store, taskId, 1, 'submitted', t1, {
    summary: '首次计划 v1',
    steps: [revStep('v1-s1', 1), revStep('v1-s2', 2, { dependsOn: ['v1-s1'] })],
  });
  putRev(store, taskId, 1, 'feedback', t2 - 100, {
    summary: '首次计划 v1',
    comment: longComment,
    steps: [
      revStep('v1-s1', 1, { status: 'completed', attempts: 1, startedAt: t1 + 10, finishedAt: t1 + 40, sessionId: 's-v1-1' }),
      revStep('v1-s2', 2, { status: 'completed', attempts: 1, startedAt: t1 + 50, finishedAt: t1 + 90, sessionId: 's-v1-2', dependsOn: ['v1-s1'] }),
    ],
  });
  putRev(store, taskId, 2, 'submitted', t2 + 100, {
    summary: '第二次计划 v2',
    steps: [revStep('v2-s1', 1), revStep('v2-s2', 2, { dependsOn: ['v2-s1'] })],
  });
  putRev(store, taskId, 2, 'feedback', t3 - 100, {
    summary: '第二次计划 v2',
    comment: '自动返工：验收未通过（自动）：类型检查失败',
    steps: [
      revStep('v2-s1', 1, { status: 'completed', attempts: 1, startedAt: t2 + 130, finishedAt: t2 + 170, sessionId: 's-v2-1' }),
      revStep('v2-s2', 2, { status: 'failed', attempts: 2, startedAt: t2 + 180, finishedAt: t2 + 290, sessionId: 's-v2-2', error: '类型错误', dependsOn: ['v2-s1'] }),
    ],
  });

  putRun(store, taskId, 'run-plan-1', { kind: 'plan', startedAt: t1 + 5, finishedAt: t1 + 80 });
  putRun(store, taskId, 'run-v1-s1', { kind: 'step', stepId: 'v1-s1', status: 'completed', startedAt: t1 + 10, finishedAt: t1 + 40 });
  putRun(store, taskId, 'run-v1-s2', { kind: 'step', stepId: 'v1-s2', status: 'completed', startedAt: t1 + 50, finishedAt: t1 + 90 });
  putRun(store, taskId, 'run-plan-2', { kind: 'plan', startedAt: t2 + 5, finishedAt: t2 + 80 });
  putRun(store, taskId, 'run-v2-s1', { kind: 'step', stepId: 'v2-s1', status: 'completed', startedAt: t2 + 130, finishedAt: t2 + 170 });
  putRun(store, taskId, 'run-v2-s2', { kind: 'step', stepId: 'v2-s2', status: 'failed', startedAt: t2 + 180, finishedAt: t2 + 290, error: '类型错误' });
  putRun(store, taskId, 'run-plan-3', { kind: 'plan', startedAt: t3 + 5, finishedAt: t3 + 80 });
  putRun(store, taskId, 'run-v3-s1', { kind: 'step', stepId: 'v3-s1', status: 'completed', startedAt: t3 + 10, finishedAt: t3 + 50 });
  putRun(store, taskId, 'run-v3-s2', { kind: 'step', stepId: 'v3-s2', status: 'completed', startedAt: t3 + 60, finishedAt: t3 + 90 });
  putRun(store, taskId, 'run-review-3', { kind: 'review', stepId: null, startedAt: t3 + 100, finishedAt: t3 + 150 });

  const phases = buildPlanPhases(store, taskId);
  expect(phases.map((p) => p.version)).toEqual([1, 2, 3]);
  expect(phases.map((p) => p.active)).toEqual([false, false, true]);
  expect(phases.map((p) => p.kind)).toEqual(['initial', 'replan', 'replan']);

  const [p1, p2, p3] = phases;
  expect(p1.reason).toBe('rework');
  expect(p1.reasonLabel).toBe('手动返工');
  expect(p1.comment.startsWith('验收打回')).toBe(true);
  expect(p1.comment.length).toBeLessThanOrEqual(121);
  expect(p1.comment.endsWith('…')).toBe(true);
  expect(p1.endedAt).toBe(t2 + 100);
  expect(p1.steps.map((s) => s.id)).toEqual(['v1-s1', 'v1-s2']);
  expect(p1.steps[1].dependsOn).toEqual(['v1-s1']);
  expect(p1.runs.map((r) => r.id).sort()).toEqual(['run-plan-1', 'run-v1-s1', 'run-v1-s2']);

  expect(p2.reason).toBe('auto_rework');
  expect(p2.reasonLabel).toBe('自动返工');
  expect(p2.comment).toContain('自动返工');
  expect(p2.createdAt).toBe(t2 + 100);
  expect(p2.endedAt).toBe(t3);
  expect(p2.steps[1]).toMatchObject({ id: 'v2-s2', status: 'failed', attempts: 2, error: '类型错误', sessionId: 's-v2-2' });
  expect(p2.runs.map((r) => r.id).sort()).toEqual(['run-plan-2', 'run-v2-s1', 'run-v2-s2']);

  expect(p3.reason).toBe('auto_rework');
  expect(p3.createdAt).toBe(t3);
  expect(p3.endedAt).toBeNull();
  expect(p3.summary).toBe('第三次计划：补齐测试与边界');
  expect(p3.steps.map((s) => s.id)).toEqual(['v3-s1', 'v3-s2']);
  expect(p3.runs.map((r) => r.id).sort()).toEqual(['run-plan-3', 'run-review-3', 'run-v3-s1', 'run-v3-s2']);
});

test('旧数据兼容：revision 缺 dependsOn/status/sessionId/attempts/error/时间字段时按关联运行推断', () => {
  const { store } = setup('legacy');
  const taskId = 'task-legacy';
  makeTaskRow(store, taskId, '/tmp/nowhere-legacy');
  const now = T0 + 5_000;
  putPlan(store, taskId, { version: 2, summary: '', status: 'planning', createdAt: now });
  // 旧版归档只有基础字段
  putRev(store, taskId, 1, 'feedback', now - 1000, {
    summary: '旧版归档计划',
    comment: '验收打回：重新规划',
    steps: [revStep('old-1', 1), revStep('old-2', 2), revStep('old-3', 3)],
  });
  // old-1 有完成的运行；old-2 有失败的运行；old-3 无运行
  putRun(store, taskId, 'r-old-1', { kind: 'step', stepId: 'old-1', status: 'completed', startedAt: T0 + 100, finishedAt: T0 + 150 });
  putRun(store, taskId, 'r-old-2', { kind: 'step', stepId: 'old-2', status: 'failed', startedAt: T0 + 200, finishedAt: T0 + 260 });
  const phases = buildPlanPhases(store, taskId);
  expect(phases).toHaveLength(2);
  const old = phases[0];
  expect(old.active).toBe(false);
  expect(old.reason).toBe('rework');
  expect(old.reasonLabel).toBe('手动返工');
  expect(old.steps.map((s) => s.id)).toEqual(['old-1', 'old-2', 'old-3']);
  const [o1, o2, o3] = old.steps;
  expect(o1).toMatchObject({ status: 'completed', dependsOn: [], attempts: 1, output: null, sessionId: 'sess-r-old-1' });
  expect(o1.startedAt).not.toBeNull();
  expect(o1.finishedAt).not.toBeNull();
  expect(o2).toMatchObject({ status: 'failed', dependsOn: [], attempts: 1, sessionId: 'sess-r-old-2' });
  expect(o3).toMatchObject({ status: 'pending', dependsOn: [], attempts: 0 });
  expect(o3.startedAt).toBeNull();
  expect(typeof o3.updatedAt).toBe('number');
  expect(old.runs.map((r) => r.id).sort()).toEqual(['r-old-1', 'r-old-2']);
  const cur = phases[1];
  expect(cur.active).toBe(true);
  expect(cur.version).toBe(2);
  expect(cur.steps).toEqual([]);
});

test('同版本修订去重：edited 修订不产生重复历史阶段；计划调整原因正确', () => {
  const { store } = setup('edited');
  const taskId = 'task-edited';
  makeTaskRow(store, taskId, '/tmp/nowhere-edit');
  putPlan(store, taskId, { version: 2, summary: '调整后的计划', status: 'executing', createdAt: T0 + 2000 });
  putStep(store, taskId, 1, { id: 'e2-s1', status: 'pending' });
  putRev(store, taskId, 1, 'submitted', T0 + 10, { summary: '原始计划 v1', steps: [revStep('e1-s1', 1)] });
  putRev(store, taskId, 1, 'feedback', T0 + 1000, {
    summary: '原始计划 v1',
    comment: '验收打回：补充第三步',
    steps: [revStep('e1-s1', 1, { status: 'completed', attempts: 1 })],
  });
  putRev(store, taskId, 2, 'submitted', T0 + 1500, { summary: '调整后的计划', steps: [revStep('e2-s1', 1)] });
  putRev(store, taskId, 2, 'edited', T0 + 2000, { summary: '调整后的计划', comment: '手动编辑计划步骤', steps: [revStep('e2-s1', 1)] });
  const phases = buildPlanPhases(store, taskId);
  expect(phases.map((p) => p.version)).toEqual([1, 2]);
  expect(phases[0].active).toBe(false);
  expect(phases[0].reasonLabel).toBe('手动返工');
  expect(phases[1].active).toBe(true);
  expect(phases[1].reason).toBe('edit');
  expect(phases[1].reasonLabel).toBe('计划调整');
  expect(phases[1].steps.map((s) => s.id)).toEqual(['e2-s1']);
});

test('旧数据版本冲突：占位 plan.version 与含步骤的同版本修订冲突时仍保留旧步骤可见', () => {
  const { store } = setup('collision');
  const taskId = 'task-collision';
  makeTaskRow(store, taskId, '/tmp/nowhere-collision');
  // 旧实现：重规划占位 plan.version 重置为 1，已有 feedback 修订 v1 带完整步骤
  putPlan(store, taskId, { version: 1, summary: '', status: 'planning', createdAt: T0 + 3000 });
  putRev(store, taskId, 1, 'submitted', T0 + 10, { summary: '旧计划 v1', steps: [revStep('c-s1', 1)] });
  putRev(store, taskId, 1, 'feedback', T0 + 2000, {
    summary: '旧计划 v1',
    comment: '自动返工：步骤失败',
    steps: [
      revStep('c-s1', 1, { status: 'completed', attempts: 1 }),
      revStep('c-s2', 2, { status: 'failed', attempts: 1, dependsOn: ['c-s1'] }),
    ],
  });
  const phases = buildPlanPhases(store, taskId);
  // 同版本修订不单独成为历史阶段；当前占位 steps 为空时用该修订的步骤作为当前步骤展示
  expect(phases).toHaveLength(1);
  expect(phases[0].active).toBe(true);
  expect(phases[0].reasonLabel).toBe('自动返工');
  expect(phases[0].steps.map((s) => s.id)).toEqual(['c-s1', 'c-s2']);
  expect(phases[0].steps[1]).toMatchObject({ status: 'failed', attempts: 1, dependsOn: ['c-s1'] });
});

test('无当前计划但存在归档修订时：最后一份可用快照作为活动阶段', () => {
  const { store } = setup('noplan');
  const taskId = 'task-noplan';
  makeTaskRow(store, taskId, '/tmp/nowhere-noplan');
  putRev(store, taskId, 1, 'submitted', T0 + 10, { summary: '唯一计划', steps: [revStep('n-s1', 1)] });
  const phases = buildPlanPhases(store, taskId);
  expect(phases).toHaveLength(1);
  expect(phases[0]).toMatchObject({ version: 1, active: true, endedAt: null, summary: '唯一计划' });
  expect(phases[0].steps.map((s) => s.id)).toEqual(['n-s1']);
  expect(buildPlanPhases(store, 'missing-task')).toEqual([]);
});

test('task_events 的 rework_requested / plan_regenerated 用于推断当前占位阶段原因', () => {
  const { store } = setup('events');
  const taskId = 'task-events';
  makeTaskRow(store, taskId, '/tmp/nowhere-events');
  putPlan(store, taskId, { version: 2, summary: '', status: 'planning', createdAt: T0 + 5000 });
  putRev(store, taskId, 1, 'submitted', T0 + 10, { summary: 'v1', steps: [revStep('ev-s1', 1)] });
  putEvent(store, taskId, 'rework_requested', T0 + 4000, { auto: true, autoReworkCount: 1 });
  const auto = buildPlanPhases(store, taskId);
  expect(auto).toHaveLength(2);
  expect(auto[1].reason).toBe('auto_rework');
  expect(auto[1].reasonLabel).toBe('自动返工');

  // 重新规划事件：plan_regenerated → 手动重写
  const taskId2 = 'task-events-2';
  makeTaskRow(store, taskId2, '/tmp/nowhere-events2');
  putPlan(store, taskId2, { version: 2, summary: '', status: 'planning', createdAt: T0 + 5000 });
  putRev(store, taskId2, 1, 'submitted', T0 + 10, { summary: 'v1', steps: [revStep('ev2-s1', 1)] });
  putEvent(store, taskId2, 'plan_regenerated', T0 + 4500, {});
  const regen = buildPlanPhases(store, taskId2);
  expect(regen[1].reason).toBe('regenerate');
  expect(regen[1].reasonLabel).toBe('手动重写');

  // 无事件无归档反馈 → 重试规划
  const taskId3 = 'task-events-3';
  makeTaskRow(store, taskId3, '/tmp/nowhere-events3');
  putPlan(store, taskId3, { version: 2, summary: '', status: 'planning', pauseKind: 'plan_failed', createdAt: T0 + 5000 });
  putRev(store, taskId3, 1, 'submitted', T0 + 10, { summary: 'v1', steps: [revStep('ev3-s1', 1)] });
  const retry = buildPlanPhases(store, taskId3);
  expect(retry[1].reason).toBe('retry');
  expect(retry[1].reasonLabel).toBe('重试规划');
});

// ================================================================ 新编排器：总控直驱，不再产生计划阶段
//
// 旧工作流（固定步骤 / 计划归档重规划 / 自动返工 / 降级门禁）已移除：
// - 仍保留 buildPlanPhases 只读推导历史 plan_revisions（上面第一组用例），供历史数据接口使用；
// - 但 getWorkflow().steps / phases 在新编排器下恒为空数组，新流程全程不写 plan_steps / plan_revisions，
//   也不再把旧 submit_plan / report_review 当作规划/评审入口。

interface TurnCall {
  session: SessionRow;
  sessionId: string;
  prompt: string;
  wf: WorkflowRunInfo;
  ctx: WorkflowHookContext;
  runId: string;
}

type TurnReply = { text?: string; status?: WorkflowTurnResult['status']; error?: string };
type OnTurn = (call: TurnCall) => Promise<TurnReply | void> | TurnReply | void;

let fakeSeq = 0;

/** 伪 Runner：只做会话落库、回合回调与最终回复，模型输出全部由 onTurn 决定。 */
class FakeRunner implements WorkflowRunnerLike {
  workflowHooks: WorkflowHooks | null = null;
  calls: TurnCall[] = [];
  stoppedSessions: string[] = [];
  onAutoFlowTask?: (taskId: string) => void;
  onTaskStageChanged?: (taskId: string, from: string | null, to: string, row: SessionRow) => void;
  isTaskBusy?: (taskId: string) => boolean;
  onTaskRunSettled?: (taskId: string) => void;
  runConflictResolveTurn?: WorkflowRunnerLike['runConflictResolveTurn'];
  resolveTaskRunMode?: WorkflowRunnerLike['resolveTaskRunMode'];
  constructor(
    private readonly store: WebStore,
    public onTurn: OnTurn
  ) {}

  async createWorkflowSession(
    taskRow: SessionRow,
    opts: Parameters<WorkflowRunnerLike['createWorkflowSession']>[1]
  ): Promise<SessionRow> {
    const agentId = String(opts.agentId ?? '');
    const agent = this.store.getAgentRow(agentId);
    const now = Date.now();
    const seq = ++fakeSeq;
    const id = `ph-fake-session-${seq}`;
    const row: SessionRow = {
      ...taskRow,
      id,
      kind: 'step',
      title: typeof opts.title === 'string' ? opts.title : `子代理会话 ${seq}`,
      description: typeof opts.description === 'string' ? opts.description : '',
      agentId,
      agentName: agent?.name ?? agentId,
      agentIcon: agent?.icon ?? 'assistant',
      agentColor: agent?.color ?? '#2c5f63',
      cwd: opts.cwd ?? taskRow.cwd,
      isolation: false,
      branch: opts.branch !== undefined ? opts.branch : taskRow.branch,
      worktreeId: opts.worktreeId !== undefined ? opts.worktreeId : taskRow.worktreeId,
      gitMode: opts.gitMode ?? taskRow.gitMode,
      modelConfigId: opts.modelConfigId ?? null,
      modelId: opts.modelId ?? null,
      taskStatus: null,
      taskOrder: null,
      statusChangedAt: null,
      parentTaskId: taskRow.id,
      planStepId: opts.planStepId ?? null,
      autoFlow: false,
      createdAt: now,
      updatedAt: now,
      lastMessageAt: now,
    };
    this.store.insertSession(row);
    return row;
  }

  async runWorkflowTurn(
    sessionId: string,
    content: string,
    wf: WorkflowRunInfo
  ): Promise<{ runId: string; result: Promise<WorkflowTurnResult> }> {
    const session = this.store.getSessionRow(sessionId);
    if (!session) throw new Error(`workflow session missing: ${sessionId}`);
    const runId = `ph-fake-run-${++fakeSeq}`;
    const ctx: WorkflowHookContext = {
      taskId: wf.taskId,
      runId,
      agentId: session.agentId,
      stageId: wf.stageId,
      stepId: wf.stepId,
    };
    const call: TurnCall = { sessionId, session, prompt: content, wf, runId, ctx };
    this.calls.push(call);
    let reply: TurnReply = {};
    try {
      reply = (await this.onTurn(call)) ?? {};
    } catch (e) {
      reply = { status: 'failed', error: e instanceof Error ? e.message : String(e) };
    }
    if (reply.text !== undefined) {
      this.store.addMessage(sessionId, { role: 'assistant', content: reply.text });
    }
    const result: WorkflowTurnResult = {
      status: reply.status ?? 'completed',
      ...(reply.error ? { error: reply.error } : {}),
    };
    return { runId, result: Promise.resolve(result) };
  }

  stopSession(sessionId: string): { ok: true; stopping: boolean } {
    this.stoppedSessions.push(sessionId);
    return { ok: true, stopping: true };
  }

  notify(): void {
    /* no-op */
  }
}

async function waitIdle(orch: WorkflowOrchestrator, taskId: string, timeoutMs = 15000): Promise<void> {
  const start = Date.now();
  while (orch.getWorkflow(taskId).running) {
    if (Date.now() - start > timeoutMs) throw new Error('等待编排器空闲超时');
    await sleep(10);
  }
}

function hookCtxFor(taskId: string, stageId = 'in_progress'): WorkflowHookContext {
  return { taskId, runId: 'ph-fake-run-ctx', agentId: 'builtin-assistant', stageId, stepId: null };
}

function taskEventTitles(store: WebStore, taskId: string): string[] {
  return store.listTaskEvents(taskId).map((e) => e.title);
}

describe('新编排器：steps / phases 恒空，旧计划历史不再进入工作流视图', () => {
  test('库中已有旧 plan_steps 与 plan_revisions 时，getWorkflow 仍返回空 steps / 空 phases，旧数据保持原样', async () => {
    const { store, cwd } = setup('legacy-hidden');
    const taskId = 'task-legacy-hidden';
    makeTaskRow(store, taskId, cwd);
    putPlan(store, taskId, { version: 2, status: 'executing', summary: '旧计划 v2', autoReworkCount: 2, degraded: true, createdAt: T0 });
    const s1 = putStep(store, taskId, 1, { id: 'hidden-s1', status: 'failed', title: '旧步骤一' });
    putStep(store, taskId, 2, { id: 'hidden-s2', status: 'pending', dependsOn: [s1.id], title: '旧步骤二' });
    putRev(store, taskId, 1, 'submitted', T0 + 10, {
      summary: '旧计划 v1',
      steps: [revStep('hidden-r1', 1), revStep('hidden-r2', 2, { dependsOn: ['hidden-r1'] })],
    });
    putRev(store, taskId, 1, 'feedback', T0 + 500, { comment: '自动返工：历史原因', steps: [revStep('hidden-r1', 1)] });
    putRev(store, taskId, 2, 'submitted', T0 + 900, { summary: '旧计划 v2', steps: [revStep('hidden-s1', 1), revStep('hidden-s2', 2)] });
    // 历史遗留的失败类事件与旧规划运行也不应让新视图“复活”阶段
    putEvent(store, taskId, 'rework_requested', T0 + 800, { auto: true, autoReworkCount: 2 });

    const runner = new FakeRunner(store, () => ({ text: '收到，开始处理。' }));
    const orch = new WorkflowOrchestrator(store, runner);
    orch.start(taskId);
    await waitIdle(orch, taskId);

    const wf = orch.getWorkflow(taskId);
    expect(wf.steps).toEqual([]);
    expect(wf.phases).toEqual([]);
    expect(wf.stepsTotal).toBe(0);
    expect(wf.stepsCompleted).toBe(0);
    expect(wf.stepsFailed).toBe(0);
    expect(wf.activeStepTitle).toBeNull();
    expect(wf.activeStepSeq).toBeNull();
    expect(wf.autoReworkCount).toBe(0);
    expect(wf.degraded).toBe(false);
    expect(wf.workers).toEqual([]);
    expect(wf.reports).toEqual([]);
    // 计划记录本身不被重建/升级：仍为原来的 v2 与 2 条历史步骤
    expect(wf.plan?.version).toBe(2);
    expect(wf.plan?.status).toBe('executing');
    expect(store.listPlanSteps(taskId)).toHaveLength(2);
    expect(store.listPlanRevisions(taskId)).toHaveLength(3);
    // 旧的只读推导函数仍可用于历史数据展示（不依赖 getWorkflow）
    expect(buildPlanPhases(store, taskId).length).toBeGreaterThanOrEqual(1);
  });

  test('总控直驱全流程（start → pause → retry → complete_task → accept → 人工打回 → 再完成）不产生任何计划版本、步骤或自动返工', async () => {
    const { store, cwd } = setup('no-phases-flow');
    const taskId = 'task-no-phases-flow';
    makeTaskRow(store, taskId, cwd, { taskStatus: 'in_progress' });
    let h: WorkflowHooks;
    let turn = 0;
    const runner = new FakeRunner(store, async (call) => {
      turn += 1;
      if (turn === 1) return { text: '先做一轮检查，暂不确认完成。' };
      if (call.prompt.includes('【重新处理】') || call.prompt.includes('打回重做')) {
        await h.submitReport!(call.ctx, { title: '重新处理完成', summary: '已按打回意见修改' });
      }
      const done = await h.completeTask!(call.ctx, { summary: turn === 2 ? '重试回合完成任务' : '打回后重新完成任务' });
      expect(done.success).toBe(true);
      return { text: '任务完成。' };
    });
    const orch = new WorkflowOrchestrator(store, runner);
    h = runner.workflowHooks!;

    // 1) 启动：coordinator 模式，执行中，无版本、无步骤、无阶段
    orch.start(taskId);
    await waitIdle(orch, taskId);
    expect(runner.calls).toHaveLength(1);
    expect(runner.calls[0].wf.mode).toBe('coordinator');
    expect(runner.calls[0].prompt).toContain('【开始任务】');
    let wf = orch.getWorkflow(taskId);
    expect(wf.plan?.version).toBe(1);
    expect(wf.plan?.status).toBe('executing');
    expect(wf.phase).toBe('developing');
    expect(wf.steps).toEqual([]);
    expect(wf.phases).toEqual([]);
    expect(wf.autoReworkCount).toBe(0);
    expect(wf.degraded).toBe(false);

    // 2) 暂停：不改版本、不归档、不生成阶段
    orch.pause(taskId, '先停一下');
    wf = orch.getWorkflow(taskId);
    expect(wf.plan?.status).toBe('paused');
    expect(wf.plan?.pauseKind).toBe('manual');
    expect(wf.steps).toEqual([]);
    expect(wf.phases).toEqual([]);
    expect(store.listPlanRevisions(taskId)).toEqual([]);

    // 3) 重试：以 coordinator 模式续推，不重新规划
    orch.retry(taskId);
    await waitIdle(orch, taskId);
    expect(runner.calls).toHaveLength(2);
    expect(runner.calls[1].wf.mode).toBe('coordinator');
    expect(runner.calls[1].prompt).toContain('【重试任务】');
    wf = orch.getWorkflow(taskId);
    expect(wf.plan?.status).toBe('completed');
    expect(wf.plan?.version).toBe(1);
    expect(wf.phase).toBe('awaiting_acceptance');
    expect(wf.steps).toEqual([]);
    expect(wf.phases).toEqual([]);
    expect(store.listPlanRevisions(taskId)).toEqual([]);
    expect(store.listPlanSteps(taskId)).toEqual([]);

    // 4) 验收：不归档、不生成新阶段
    wf = orch.accept(taskId);
    expect(wf.phase).toBe('delivered');
    expect(wf.plan?.acceptedAt).toBeTruthy();
    expect(wf.plan?.version).toBe(1);
    expect(wf.steps).toEqual([]);
    expect(wf.phases).toEqual([]);
    expect(store.listPlanRevisions(taskId)).toEqual([]);

    // 5) 人工打回：只递增 reworkCount 并重新驱动总控，不进入自动返工/降级门禁/版本递增
    orch.rework(taskId, '请补充 README 说明');
    await waitIdle(orch, taskId);
    expect(runner.calls).toHaveLength(3);
    expect(runner.calls[2].wf.mode).toBe('coordinator');
    expect(runner.calls[2].prompt).toContain('【打回重做】');
    expect(runner.calls[2].prompt).toContain('请补充 README 说明');
    wf = orch.getWorkflow(taskId);
    expect(wf.plan?.status).toBe('completed');
    expect(wf.plan?.version).toBe(1);
    expect(wf.plan?.reworkCount).toBe(1);
    expect(wf.plan?.autoReworkCount ?? 0).toBe(0);
    expect(wf.plan?.degraded ?? false).toBe(false);
    expect(wf.autoReworkCount).toBe(0);
    expect(wf.degraded).toBe(false);
    expect(wf.phases).toEqual([]);
    expect(wf.steps).toEqual([]);
    expect(store.listPlanRevisions(taskId)).toEqual([]);
    expect(store.listPlanSteps(taskId)).toEqual([]);
    expect(wf.reports.map((r) => r.title)).toEqual(['重新处理完成']);

    // 事件中只有人工打回，没有自动返工/计划提交/评审/阶段推进
    const types = store.listTaskEvents(taskId).map((e) => e.type as string);
    expect(types).toContain('rework_requested');
    expect(types.filter((t) => t === 'rework_requested')).toHaveLength(1);
    // 旧步进/评审/自动返工/降级事件一个都不能出现
    for (const legacy of [
      'review_submitted',
      'plan_regenerated',
      'plan_edited',
      'step_started',
      'step_finished',
      'step_verification',
      'degraded_passed',
      'degraded_failed',
    ]) {
      expect(types).not.toContain(legacy);
    }
    // 新架构不再投影“提交执行计划（0 步）”之类不存在的规划回合
    const planSubmitted = store.listTaskEvents(taskId).filter((e) => e.type === 'plan_submitted');
    expect(planSubmitted).toHaveLength(0);
    expect(types).not.toContain('plan_approved');
  });

  test('旧 submit_plan / report_review 钩子被拒绝：不写 plan_revisions / steps，不进入 plan_failed 暂停，不产生评审事件', async () => {
    const { store, cwd } = setup('reject-old');
    const taskId = 'task-reject-old';
    makeTaskRow(store, taskId, cwd, { taskStatus: 'in_progress' });
    const runner = new FakeRunner(store, () => ({ text: '本轮结束。' }));
    const orch = new WorkflowOrchestrator(store, runner);
    const h = runner.workflowHooks!;
    orch.start(taskId);
    await waitIdle(orch, taskId);
    const before = orch.getWorkflow(taskId);
    expect(before.plan?.status).toBe('executing');
    expect(before.plan?.version).toBe(1);

    const ctx = hookCtxFor(taskId);
    // 连续 4 次旧 submit_plan（超过旧 MAX_INVALID_PLAN_ATTEMPTS=3）：仍只是被拒绝，不暂停、不累计 plan_failed
    for (let i = 0; i < 4; i += 1) {
      const res = await h.submitPlan!(ctx, {
        summary: `旧计划 ${i + 1}`,
        steps: [
          {
            title: '不应存在的步骤',
            description: '旧工作流残留',
            instruction: '创建文件',
            agentId: 'builtin-assistant',
            dependsOn: [],
            acceptance: [],
          },
        ],
      });
      expect(res.success).toBe(false);
      expect(res.error).toMatch(/不再使用计划审批/);
      expect(res.error).toContain('派发子代理');
    }
    const review = await h.reportReview!(ctx, { passed: false, summary: '旧评审入口' });
    expect(review.success).toBe(false);
    expect(review.error).toMatch(/不再使用独立评审阶段/);

    const after = orch.getWorkflow(taskId);
    expect(after.plan?.status).toBe('executing');
    expect(after.plan?.pauseKind ?? null).toBeNull();
    expect(after.plan?.version).toBe(1);
    expect(after.plan?.autoReworkCount ?? 0).toBe(0);
    expect(after.steps).toEqual([]);
    expect(after.phases).toEqual([]);
    expect(after.phase).toBe('developing');
    expect(store.listPlanRevisions(taskId)).toEqual([]);
    expect(store.listPlanSteps(taskId)).toEqual([]);
    const events = store.listTaskEvents(taskId);
    expect(events.filter((e) => (e.type as string) === 'plan_submit_failed')).toHaveLength(0);
    expect(events.filter((e) => (e.type as string) === 'review_submitted')).toHaveLength(0);
    expect(events.filter((e) => e.type === 'rework_requested')).toHaveLength(0);
    expect(events.filter((e) => (e.phase as string) === 'plan' || (e.phase as string) === 'review')).toHaveLength(0);
  });
});
