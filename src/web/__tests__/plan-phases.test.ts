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

// ================================================================ 真实编排器 + FakeRunner

interface TurnCall {
  session: SessionRow;
  prompt: string;
  wf: WorkflowRunInfo;
  ctx: WorkflowHookContext;
  runId: string;
}

type OnTurn = (call: TurnCall) => Promise<{ text?: string; status?: WorkflowTurnResult['status']; error?: string } | void> | { text?: string; status?: WorkflowTurnResult['status']; error?: string } | void;

let fakeSeq = 0;

class FakeRunner implements WorkflowRunnerLike {
  workflowHooks: WorkflowHooks | null = null;
  calls: TurnCall[] = [];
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
    const row: SessionRow = {
      ...taskRow,
      id: `fake-ph-session-${seq}`,
      kind: 'step',
      title: typeof opts.title === 'string' ? opts.title : `步骤会话 ${seq}`,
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
    const runId = `fake-ph-run-${++fakeSeq}`;
    const ctx: WorkflowHookContext = {
      taskId: wf.taskId,
      runId,
      agentId: session.agentId,
      stageId: wf.stageId,
      stepId: wf.stepId,
    };
    const call: TurnCall = { session, prompt: content, wf, ctx, runId };
    this.calls.push(call);
    const reply = (await this.onTurn(call)) ?? {};
    if (reply.text !== undefined) this.store.addMessage(sessionId, { role: 'assistant', content: reply.text });
    const result: WorkflowTurnResult = {
      status: reply.status ?? 'completed',
      ...(reply.error ? { error: reply.error } : {}),
    };
    return { runId, result: Promise.resolve(result) };
  }

  stopSession(_sessionId: string): { ok: true; stopping: boolean } {
    void _sessionId;
    return { ok: true, stopping: true };
  }

  notify(): void {
    /* no-op */
  }
}

async function waitIdle(orch: WorkflowOrchestrator, taskId: string, timeoutMs = 30000): Promise<void> {
  const start = Date.now();
  while (orch.getWorkflow(taskId).running) {
    if (Date.now() - start > timeoutMs) throw new Error('等待编排器空闲超时');
    await sleep(10);
  }
}

async function waitFor<T>(fn: () => T | null | undefined | false, timeoutMs = 20000): Promise<T> {
  const start = Date.now();
  while (true) {
    const out = fn();
    if (out) return out;
    if (Date.now() - start > timeoutMs) throw new Error('waitFor 超时');
    await sleep(10);
  }
}

function submit(runner: FakeRunner, ctx: WorkflowHookContext, plan: any): { success: boolean; result?: string; error?: string } {
  return runner.workflowHooks!.submitPlan(ctx, plan);
}

function oneStepPlan(summary: string, extra: Partial<{ title: string }> = {}): any {
  return {
    summary,
    steps: [
      {
        title: extra.title ?? '写入文件并验证',
        description: '新增成果文件',
        instruction: '在仓库根目录新增 result.txt，内容为 ok，完成后汇报。',
        agentKey: 'main',
        acceptance: ['result.txt 存在且内容为 ok'],
      },
    ],
  };
}

/** 当前计划每条验收标准的逐条结果（测试夹具）：默认全部通过；failed=true 时全部未通过并附未达标证据。 */
function reviewGrades(store: WebStore, taskId: string, failed = false, evidence?: string) {
  return buildReviewCriteria(store.listPlanSteps(taskId)).map((c) => ({
    criteriaId: c.criteriaId,
    passed: !failed,
    evidence: evidence ?? (failed ? `未满足该条款：${c.text}` : `已核对 ${c.criteriaId} 对应产物与命令输出`),
  }));
}

function deferred<T = void>(): { promise: Promise<T>; resolve: (v: T) => void } {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

test('编排器：自动返工归档完整快照且版本连续，重规划占位期间 phases 保留旧图', async () => {
  const { store, cwd } = setup('orch-replan');
  const taskId = 'task-orch-replan';
  makeTaskRow(store, taskId, cwd);

  let planCalls = 0;
  let reviewCalls = 0;
  const planGate = deferred();
  const runner: FakeRunner = new FakeRunner(store, async (call) => {
    if (call.wf.mode === 'plan') {
      const idx = planCalls++;
      if (idx === 0) {
        const r = submit(runner, call.ctx, {
          summary: '首次计划：创建两个文件并汇总',
          steps: [
            { title: '创建文件 A', description: '写入 a.txt', instruction: '在仓库根目录新增 a.txt，内容为 a。', agentKey: 'main', acceptance: ['a.txt 存在'] },
            {
              title: '创建文件 B',
              description: '写入 b.txt',
              instruction: '在仓库根目录新增 b.txt，内容为 b。',
              agentKey: 'main',
              dependsOn: ['step-1'],
              acceptance: ['b.txt 存在'],
            },
          ],
        });
        expect(r.success).toBe(true);
        return { text: '计划已提交。' };
      }
      if (idx === 1) {
        await planGate.promise;
        const r = submit(runner, call.ctx, {
          summary: '第二次计划：补全校验后重新落地',
          steps: [
            { title: '补全校验并写入', description: '写入 c.txt', instruction: '在仓库根目录新增 c.txt，内容为 c。', agentKey: 'main', acceptance: ['c.txt 存在'] },
          ],
        });
        expect(r.success).toBe(true);
        return { text: '新计划已提交。' };
      }
      return { text: '本轮不再提交计划。' };
    }
    if (call.wf.mode === 'step') {
      const step = call.session.planStepId ? store.getPlanStep(call.session.planStepId) : null;
      fs.writeFileSync(path.join(call.session.cwd, `step-${step?.seq ?? 'x'}.txt`), 'ok', 'utf8');
      return { text: '已完成步骤并写入成果文件，已运行验证确认文件存在。' };
    }
    const rIdx = reviewCalls++;
    const verdict = rIdx === 0 ? { passed: false, summary: '验收未通过：缺少校验说明', issues: ['缺少校验说明'] } : { passed: false, summary: '复核仍未通过：缺少边界用例', issues: ['缺少边界用例'] };
    const res = runner.workflowHooks!.reportReview(call.ctx, { ...verdict, grades: reviewGrades(store, taskId, true) });
    expect(res.success).toBe(true);
    return { text: '已提交验收结论。' };
  });
  const orch = new WorkflowOrchestrator(store, runner);
  orch.start(taskId);

  // 等待第二次规划 run 开始（此时 v1 已归档、v2 占位已建立）
  await waitFor(() => planCalls >= 2);
  await waitFor(() => {
    const wf = orch.getWorkflow(taskId);
    return wf.plan && wf.plan.version === 2 && wf.plan.status === 'planning';
  });
  const mid = orch.getWorkflow(taskId);
  expect(mid.phases).toHaveLength(2);
  expect(mid.phases[0]).toMatchObject({
    version: 1,
    active: false,
    reason: 'auto_rework',
    reasonLabel: '自动返工',
    summary: '首次计划：创建两个文件并汇总',
  });
  expect(mid.phases[0].comment).toContain('自动返工');
  expect(mid.phases[0].endedAt).toBe(mid.phases[1].createdAt);
  expect(mid.phases[0].steps).toHaveLength(2);
  expect(mid.phases[0].steps[0].status).toBe('completed');
  expect(mid.phases[0].steps[1].status).toBe('completed');
  expect(mid.phases[0].steps[1].dependsOn).toEqual([mid.phases[0].steps[0].id]);
  expect(mid.phases[0].steps[0].sessionId).toBeTruthy();
  expect(mid.phases[0].steps[0].attempts).toBeGreaterThanOrEqual(1);
  expect(typeof mid.phases[0].steps[0].startedAt).toBe('number');
  expect(typeof mid.phases[0].steps[0].finishedAt).toBe('number');
  expect(typeof mid.phases[0].steps[0].updatedAt).toBe('number');
  // 占位阶段：当前步骤为空，但旧图仍在 phases 中
  expect(mid.phases[1]).toMatchObject({ version: 2, active: true, endedAt: null, reason: 'auto_rework' });
  expect(mid.phases[1].steps).toEqual([]);
  expect(mid.steps).toEqual([]);

  planGate.resolve();
  await waitIdle(orch, taskId);

  // 第二次计划 v2 也被归档（v2 feedback），第三次占位 v3 未提交计划 → plan_failed 暂停
  const finalWf = orch.getWorkflow(taskId);
  expect(finalWf.plan?.pauseKind).toBe('plan_failed');
  expect(finalWf.phases.map((p) => p.version)).toEqual([1, 2, 3]);
  expect(finalWf.phases.map((p) => p.active)).toEqual([false, false, true]);
  expect(finalWf.phases[1].active).toBe(false);
  expect(finalWf.phases[1].steps).toHaveLength(1);
  expect(finalWf.phases[1].steps[0].status).toBe('completed');
  expect(finalWf.phases[1].summary).toBe('第二次计划：补全校验后重新落地');
  expect(finalWf.phases[2].active).toBe(true);
  expect(finalWf.phases[2].steps).toEqual([]);
  expect(finalWf.phases[2].version).toBe(3);

  // plan_revisions 完整快照：版本 [1,1,2,2]，无重复提交版本；归档步骤带执行字段
  const revs = store.listPlanRevisions(taskId);
  expect(revs.map((r) => `${r.version}:${r.kind}`)).toEqual(['1:submitted', '1:feedback', '2:submitted', '2:feedback']);
  const archivedV1 = revs.find((r) => r.version === 1 && r.kind === 'feedback')!;
  expect(archivedV1.comment).toContain('自动返工');
  expect(archivedV1.steps).toHaveLength(2);
  for (const s of archivedV1.steps) {
    expect(Array.isArray(s.acceptance)).toBe(true);
    expect(s.status).toBe('completed');
    expect(typeof s.sessionId).toBe('string');
    expect(s.attempts).toBeGreaterThanOrEqual(1);
    expect(typeof s.startedAt).toBe('number');
    expect(typeof s.finishedAt).toBe('number');
    expect(typeof s.updatedAt).toBe('number');
    expect(s.error).toBeNull();
  }
  expect(archivedV1.steps[1].dependsOn).toEqual([archivedV1.steps[0].id]);
  const archivedV2 = revs.find((r) => r.version === 2 && r.kind === 'feedback')!;
  expect(archivedV2.steps).toHaveLength(1);
  expect(archivedV2.steps[0].status).toBe('completed');

  // 运行归属完整且不重复：所有 task_runs 恰好出现在一个 phase
  const allPhaseRuns = finalWf.phases.flatMap((p) => p.runs.map((r) => r.id));
  const storedRuns = store.listTaskRuns(taskId);
  expect(allPhaseRuns.length).toBe(new Set(allPhaseRuns).size);
  expect(allPhaseRuns.sort()).toEqual(storedRuns.map((r) => r.id).sort());
  // 每个阶段的 step 运行按 stepId 归到对应阶段
  for (const phase of finalWf.phases) {
    const ids = new Set(phase.steps.map((s) => s.id));
    for (const r of phase.runs) if (r.kind === 'step' && r.stepId) expect(ids.has(r.stepId)).toBe(true);
  }

  // plan_submitted 事件版本与此一致
  const submittedEvents = store
    .listTaskEvents(taskId)
    .filter((e) => e.type === 'plan_submitted' && e.title.startsWith('已生成执行计划'));
  expect(submittedEvents.map((e) => e.title)).toEqual([expect.stringContaining('v1'), expect.stringContaining('v2')]);
});

test('编排器：规划提交连续失败 3 次暂停并携带最后原因；retry 后版本基于历史最大修订递增', async () => {
  const { store, cwd } = setup('orch-retry');
  const taskId = 'task-orch-retry';
  makeTaskRow(store, taskId, cwd);

  let planCalls = 0;
  const runner: FakeRunner = new FakeRunner(store, async (call) => {
    if (call.wf.mode === 'plan') {
      const idx = planCalls++;
      if (idx === 0) {
        // 模拟 runner 在解析/截断失败时通知编排器（与真实 runner 的 failPlanSubmit 路径一致）
        const reasons = [
          '工具参数在输出中被截断：缺少闭合括号',
          '缺少闭合引号（第 1925 个字符附近）',
          '工具参数在输出中被截断：steps 数组中途结束',
        ];
        const results = reasons.map((reason) => runner.workflowHooks!.notePlanSubmitFailure!(call.ctx, { kind: 'truncated', reason }));
        expect(results[0].success).toBe(false);
        expect(results[0].error).toContain('剩余 2 次机会');
        expect(results[1].success).toBe(false);
        expect(results[1].error).toContain('剩余 1 次机会');
        expect(results[2].success).toBe(true);
        return { text: '已暂停。' };
      }
      if (idx === 1) {
        const r = submit(runner, call.ctx, oneStepPlan('重试后的计划 v4：写入 result.txt'));
        expect(r.success).toBe(true);
        return { text: '计划已提交。' };
      }
      return { text: '本轮不再提交计划。' };
    }
    if (call.wf.mode === 'step') {
      fs.writeFileSync(path.join(call.session.cwd, 'result.txt'), 'ok', 'utf8');
      return { text: '已完成步骤并验证结果文件存在。' };
    }
    const r = runner.workflowHooks!.reportReview(call.ctx, { passed: false, summary: '仍未通过', issues: ['缺少测试'], grades: reviewGrades(store, taskId, true) });
    expect(r.success).toBe(true);
    return { text: '已提交验收结论。' };
  });
  const orch = new WorkflowOrchestrator(store, runner);
  orch.start(taskId);
  await waitIdle(orch, taskId);

  const paused = orch.getWorkflow(taskId);
  expect(paused.plan).toMatchObject({ status: 'paused', pauseKind: 'plan_failed', version: 1 });
  expect(paused.plan?.pauseReason).toContain('计划提交连续失败');
  expect(paused.plan?.pauseReason).toContain('steps 数组中途结束');
  expect(paused.plan?.error ?? '').toContain('工具参数在输出中被截断');
  expect(paused.steps).toEqual([]);
  expect(paused.phases).toHaveLength(1);
  expect(paused.phases[0]).toMatchObject({ version: 1, active: true, steps: [] });
  const failEvents = store.listTaskEvents(taskId).filter((e) => e.type === 'tool_call' && e.payload?.planSubmit === true);
  expect(failEvents).toHaveLength(3);
  expect(failEvents.map((e) => e.title)).toEqual([
    '计划提交失败',
    '计划提交失败',
    '计划提交连续失败，规划已暂停',
  ]);
  expect(failEvents.every((e) => e.status === 'failed' && e.phase === 'plan' && e.actorKind === 'tool')).toBe(true);
  expect(failEvents.map((e) => e.payload.attempt)).toEqual([1, 2, 3]);
  expect(failEvents.every((e) => e.payload.failureKind === 'truncated')).toBe(true);

  // 旧数据：任务已有历史修订 v3（例如旧版实现遗留），但当前 plan v1 无步骤且暂停 plan_failed
  putRev(store, taskId, 3, 'submitted', Date.now() - 5000, {
    summary: '历史遗留计划 v3',
    steps: [revStep('legacy-3-s1', 1)],
  });
  const beforeRetry = orch.getWorkflow(taskId);
  expect(beforeRetry.phases.map((p) => p.version)).toEqual([1]);
  expect(beforeRetry.phases[0].steps).toEqual([]);

  // retry：清掉旧 plan 后重新规划，占位版本不得回退到 1/2，必须是历史最大修订 + 1 = 4
  orch.retry(taskId);
  await waitIdle(orch, taskId);

  const after = orch.getWorkflow(taskId);
  const revs = store.listPlanRevisions(taskId);
  expect(revs.map((r) => `${r.version}:${r.kind}`)).toEqual(['3:submitted', '4:submitted', '4:feedback']);
  expect(revs.find((r) => r.version === 4 && r.kind === 'submitted')?.summary).toBe('重试后的计划 v4：写入 result.txt');
  expect(revs.find((r) => r.version === 4 && r.kind === 'submitted')?.steps).toHaveLength(1);
  const submittedTitles = store
    .listTaskEvents(taskId)
    .filter((e) => e.type === 'plan_submitted' && e.title.startsWith('已生成执行计划'))
    .map((e) => e.title);
  expect(submittedTitles).toEqual([expect.stringContaining('v4')]);
  // 当前占位 v5（v4 归档后），历史 v3/v4 均保留；最终因未提交计划暂停
  expect(after.plan?.pauseKind).toBe('plan_failed');
  expect(after.plan?.version).toBe(5);
  expect(after.phases.map((p) => p.version)).toEqual([3, 4, 5]);
  expect(after.phases[0].steps.map((s) => s.id)).toEqual(['legacy-3-s1']);
  expect(after.phases[1].steps).toHaveLength(1);
  expect(after.phases[1].steps[0].status).toBe('completed');
  expect(after.phases[2].active).toBe(true);
  expect(after.phases[2].steps).toEqual([]);
  // 版本严格递增且 plan_steps 已清空（暂停占位）
  const revVersions = revs.map((r) => r.version);
  expect(revVersions).toEqual([...revVersions].sort((a, b) => a - b));
  expect(store.listPlanSteps(taskId)).toEqual([]);
});

test('编排器：重规划占位期间若历史同版本修订带步骤，重启恢复/规划失败时旧步骤仍保留在 phases', async () => {
  const { store, cwd } = setup('orch-legacy');
  const taskId = 'task-orch-legacy';
  makeTaskRow(store, taskId, cwd);
  // 旧数据现场：plan v1 是空占位（旧版重规划重置版本），revision v1 feedback 带完整步骤
  putPlan(store, taskId, { version: 1, summary: '', status: 'planning', approvedAt: null, createdAt: T0 + 3000 });
  putRev(store, taskId, 1, 'submitted', T0 + 10, { summary: '旧计划', steps: [revStep('l-s1', 1), revStep('l-s2', 2)] });
  putRev(store, taskId, 1, 'feedback', T0 + 2000, {
    summary: '旧计划',
    comment: '自动返工：步骤失败',
    steps: [revStep('l-s1', 1, { status: 'completed', attempts: 1 }), revStep('l-s2', 2, { status: 'failed', attempts: 1, dependsOn: ['l-s1'], error: '失败' })],
  });
  const phases = orchPhases(store, taskId);
  // 同版本冲突且当前 steps 为空：旧修订步骤直接作为活动阶段展示，图不归零
  expect(phases).toHaveLength(1);
  expect(phases[0].active).toBe(true);
  expect(phases[0].steps.map((s) => s.id)).toEqual(['l-s1', 'l-s2']);
  expect(phases[0].steps[0].status).toBe('completed');
  expect(phases[0].steps[1].status).toBe('failed');
  expect(phases[0].steps[1].dependsOn).toEqual(['l-s1']);
});

function orchPhases(store: WebStore, taskId: string) {
  return new WorkflowOrchestrator(store, new FakeRunner(store, () => ({}))).getWorkflow(taskId).phases;
}
