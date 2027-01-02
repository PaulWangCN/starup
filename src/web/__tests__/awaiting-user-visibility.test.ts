/**
 * 「总控输出方案/文本后静默结束 → 任务不得静默等待」可见性回归：
 * - plan.pauseKind='awaiting_user' 与 pending ask_user 问题在任务阶段与收件箱中显式呈现；
 * - orchestrator.onTaskRunSettled(completed) 在总控纯文本收尾时标记 awaiting_user；
 * - 新总控回合开始与重启恢复对 awaiting_user 的处理。
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { WebStore } from '../store';
import { buildInbox } from '../inbox';
import { buildPhaseInfo, computePhase } from '../taskPhase';
import { WorkflowOrchestrator, type WorkflowRunnerLike } from '../orchestrator';
import type { WorkflowHooks, WorkflowTurnResult } from '../runner';
import type { SessionRow, TaskPlan, WorkflowWorker } from '../types';

let tmpDir = '';
let store: WebStore;

function createTask(id: string, title: string, taskStatus = 'in_progress'): SessionRow {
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

function insertQuestion(id: string, taskId: string, title: string, detail = '', options: string[] = []): void {
  const at = Date.now();
  store.insertQuestion({
    id,
    taskId,
    sessionId: taskId,
    runId: null,
    agentName: '总控',
    title,
    detail,
    options,
    allowMultiple: false,
    allowFreeText: true,
    status: 'pending',
    selected: [],
    answerText: '',
    createdAt: at,
    answeredAt: null,
  });
}

function insertWorker(id: string, taskId: string, status: WorkflowWorker['status']): void {
  const at = Date.now();
  store.insertWorker({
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
    mergedAt: null,
  });
}

class StubRunner implements WorkflowRunnerLike {
  workflowHooks: WorkflowHooks | null = null;
  onTaskRunSettled?: (taskId: string, result?: WorkflowTurnResult) => void;
  isDraining?: () => boolean;
  notifications: Array<{ entity: string; id?: string }> = [];

  async createWorkflowSession(): Promise<SessionRow> {
    throw new Error('测试不使用 createWorkflowSession');
  }

  async runWorkflowTurn(): Promise<{ runId: string; result: Promise<WorkflowTurnResult> }> {
    return { runId: 'stub-run', result: Promise.resolve({ status: 'completed' }) };
  }

  stopSession(): { ok: true; stopping: boolean } {
    return { ok: true, stopping: false };
  }

  notify(entity: 'sessions' | 'tasks', id?: string): void {
    this.notifications.push({ entity, id });
  }
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(process.env.STARUP_TEST_TMP || os.tmpdir(), 'starup-awaiting-user-'));
  store = new WebStore(path.join(tmpDir, 'data'));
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
    /* ignore */
  }
});

describe('任务阶段：等待回复/等待回答可见', () => {
  test('plan.pauseKind=awaiting_user → computePhase attention kind=reply、waitingOnYou=true、状态含等你回复', () => {
    createTask('t-reply', '等回复任务');
    setPlan('t-reply', { status: 'executing', pauseKind: 'awaiting_user', pauseReason: '方案 A/B 请确认用哪个' });
    const row = store.getSessionRow('t-reply')!;
    const info = computePhase({
      row,
      stage: null,
      plan: store.getTaskPlan('t-reply'),
      steps: [],
      pendingApprovals: 0,
    });
    expect(info.phase).toBe('developing');
    expect(info.waitingOnYou).toBe(true);
    expect(info.attention?.kind).toBe('reply');
    expect(info.attention?.title).toBe('总控在等你回复');
    expect(info.attention?.detail).toContain('方案 A/B');
    expect(info.statusText).toContain('等你回复');
    expect(info.hint).toContain('回复');
  });

  test('pending ask_user 问题 → attention kind=question、waitingOnYou=true、状态含等你回答', () => {
    createTask('t-q', '等回答任务');
    setPlan('t-q', { status: 'executing' });
    insertQuestion('q-1', 't-q', '选哪个方案？', '背景说明', ['A', 'B']);
    const info = buildPhaseInfo(store, store.getSessionRow('t-q')!);
    expect(info.phase).toBe('developing');
    expect(info.waitingOnYou).toBe(true);
    expect(info.attention?.kind).toBe('question');
    expect(info.attention?.title).toBe('总控在等你回答');
    expect(info.attention?.detail).toContain('1 个问题');
    expect(info.statusText).toContain('等你回答');
    expect(info.hint).toContain('回答');
  });

  test('无 awaiting_user 标记的 executing 计划保持原语义：无 attention、不等待你', () => {
    createTask('t-normal', '正常任务');
    setPlan('t-normal', { status: 'executing' });
    const info = buildPhaseInfo(store, store.getSessionRow('t-normal')!);
    expect(info.attention).toBeNull();
    expect(info.waitingOnYou).toBe(false);
    expect(info.statusText).toBe('总控执行中');
  });
});

describe('收件箱「等你回复」分组', () => {
  test('包含 awaiting_user 任务与 pending 问题；已完成但仍待处理（待答提问）的必须展示、已完成无待处理与已取消跳过；清空后消失；同任务不重复', () => {
    createTask('t-wait', '等待回复任务');
    setPlan('t-wait', { status: 'executing', pauseKind: 'awaiting_user', pauseReason: '请确认是否按方案 A 实施', updatedAt: 30_000 });

    createTask('t-question', '等待回答任务');
    setPlan('t-question', { status: 'executing' });
    insertQuestion('q-inbox', 't-question', '采用哪种迁移方案？', '影响面不同', ['停机', '双写']);

    createTask('t-both', '同任务不重复');
    setPlan('t-both', { status: 'executing', pauseKind: 'awaiting_user', pauseReason: '等你' });
    insertQuestion('q-both', 't-both', '确认吗？');

    // 已完成任务仍有待答提问（attention kind=question）：不算关闭，提问必须进入收件箱；
    // 同任务虽有历史 awaiting_user 暂停，但已有提问条目，不重复出 waiting 条目。
    createTask('t-done-question', '已完成待答', 'done');
    setPlan('t-done-question', { status: 'completed', acceptedAt: 40_000, pauseKind: 'awaiting_user', pauseReason: '历史' });
    store.upsertTaskDelivery({
      taskId: 't-done-question',
      status: 'done',
      lastAction: 'commit',
      commit: 'abc123',
      mergeCommit: null,
      mergedAt: null,
      branch: null,
      baseBranch: null,
      error: null,
      attempts: 1,
      pushedAt: null,
      updatedAt: 40_000,
    });
    insertQuestion('q-done', 't-done-question', '已完成任务遗留提问');

    // 已完成且无任何 attention（无待答提问 / 待审批 / 交付失败）：视为已关闭，
    // 即使计划上残留 awaiting_user 暂停标记也不进入收件箱。
    createTask('t-done-idle', '已完成无待办', 'done');
    setPlan('t-done-idle', { status: 'completed', acceptedAt: 40_000, pauseKind: 'awaiting_user', pauseReason: '历史' });

    createTask('t-cancelled', '已取消', 'cancelled');
    setPlan('t-cancelled', { status: 'cancelled', pauseKind: 'awaiting_user', pauseReason: '历史' });

    const view = buildInbox(store);
    const waiting = view.groups.find((g) => g.key === 'waiting')!;
    expect(waiting.label).toBe('等你回复');
    expect(waiting.items.map((i) => i.id).sort()).toEqual([
      'question:q-both',
      'question:q-done',
      'question:q-inbox',
      'waiting:t-wait',
    ]);
    expect(waiting.count).toBe(4);
    expect(view.total).toBeGreaterThanOrEqual(4);
    const doneQItem = waiting.items.find((i) => i.id === 'question:q-done')!;
    expect(doneQItem.taskId).toBe('t-done-question');
    expect(doneQItem.summary).toContain('总控在等你回答');

    const qItem = waiting.items.find((i) => i.id === 'question:q-inbox')!;
    expect(qItem.taskTitle).toBe('等待回答任务');
    expect(qItem.summary).toContain('总控在等你回答');
    expect(qItem.detail).toContain('影响面不同');
    expect(qItem.detail).toContain('停机');
    const wItem = waiting.items.find((i) => i.id === 'waiting:t-wait')!;
    expect(wItem.summary).toBe('总控在等你回复');
    expect(wItem.detail).toContain('方案 A');

    // 清空 pauseKind 后条目消失
    const plan = store.getTaskPlan('t-wait')!;
    store.upsertTaskPlan({ ...plan, pauseKind: null, pauseReason: null, updatedAt: Date.now() });
    const after = buildInbox(store).groups.find((g) => g.key === 'waiting')!;
    expect(after.items.some((i) => i.taskId === 't-wait')).toBe(false);
  });
});

describe('编排器：总控纯文本结束标记等你回复', () => {
  function setupOrch() {
    const runner = new StubRunner();
    const orch = new WorkflowOrchestrator(store, runner);
    return { runner, orch };
  }

  test('onTaskRunSettled(completed) 标记 awaiting_user 并记录摘要与事件', () => {
    createTask('t-yield', '纯文本收尾');
    setPlan('t-yield', { status: 'executing' });
    store.addMessage('t-yield', { role: 'assistant', content: '方案如下：先改 A 再改 B。请确认是否按此执行。' });
    const { runner } = setupOrch();
    runner.onTaskRunSettled!('t-yield', { status: 'completed' });
    const plan = store.getTaskPlan('t-yield')!;
    expect(plan.pauseKind).toBe('awaiting_user');
    expect(plan.status).toBe('executing');
    expect(plan.pauseReason).toContain('方案如下');
    expect(plan.error).toBeNull();
    const events = store.listTaskEvents('t-yield').filter((e) => e.type === 'info' && e.status === 'waiting');
    expect(events.some((e) => e.title === '总控在等你回复')).toBe(true);
  });

  test('plan completed / 有 active worker / 有 pending 提问时 completed 结果都不设置 awaiting_user', () => {
    const { runner } = setupOrch();

    createTask('t-done', '已完成');
    setPlan('t-done', { status: 'completed' });
    runner.onTaskRunSettled!('t-done', { status: 'completed' });
    expect(store.getTaskPlan('t-done')!.pauseKind).toBeNull();

    createTask('t-worker', '有子代理');
    setPlan('t-worker', { status: 'executing' });
    insertWorker('wrk-active', 't-worker', 'running');
    runner.onTaskRunSettled!('t-worker', { status: 'completed' });
    expect(store.getTaskPlan('t-worker')!.pauseKind).toBeNull();

    createTask('t-ask', '有提问');
    setPlan('t-ask', { status: 'executing' });
    insertQuestion('q-ask', 't-ask', '确认？');
    runner.onTaskRunSettled!('t-ask', { status: 'completed' });
    expect(store.getTaskPlan('t-ask')!.pauseKind).toBeNull();
  });

  test('onTaskRunSettled(error) 把在办计划暂停为 paused+runtime_error、记唯一 failure 事件并通知（不再静默停在 executing）', () => {
    const { runner } = setupOrch();
    createTask('t-failed', '出错结束');
    setPlan('t-failed', { status: 'executing' });
    runner.notifications.length = 0;

    runner.onTaskRunSettled!('t-failed', {
      status: 'error',
      error: 'OpenCode Go API error: fetch failed (UND_ERR_CONNECT_TIMEOUT)',
    });
    const plan = store.getTaskPlan('t-failed')!;
    expect(plan.status).toBe('paused');
    expect(plan.pauseKind).toBe('runtime_error');
    expect(plan.pauseReason).toContain('fetch failed');
    expect(plan.error).toContain('UND_ERR_CONNECT_TIMEOUT');

    const failure = store.listTaskEvents('t-failed').filter((e) => e.type === 'failure');
    expect(failure).toHaveLength(1);
    expect(failure[0].status).toBe('failed');
    expect(failure[0].payload?.pauseKind).toBe('runtime_error');
    expect(failure[0].detail).toContain('fetch failed');
    expect(runner.notifications.some((n) => n.entity === 'tasks' && n.id === 't-failed')).toBe(true);

    // 任务阶段给出失败 attention（前端渲染可重试的失败卡片）
    const info = buildPhaseInfo(store, store.getSessionRow('t-failed')!);
    expect(info.phase).toBe('developing');
    expect(info.waitingOnYou).toBe(true);
    expect(info.attention?.kind).toBe('failure');
    expect(info.attention?.title).toBe('工作流执行出错');

    // 重复 settle（已有 pauseKind）不覆盖原因、不重复记事件
    runner.onTaskRunSettled!('t-failed', { status: 'error', error: 'second failure' });
    const again = store.getTaskPlan('t-failed')!;
    expect(again.pauseReason).toContain('fetch failed');
    expect(again.pauseReason).not.toContain('second failure');
    expect(store.listTaskEvents('t-failed').filter((e) => e.type === 'failure')).toHaveLength(1);
  });

  test('onTaskRunSettled(failed) 无 error 文本时使用默认暂停说明', () => {
    const { runner } = setupOrch();
    createTask('t-failed-default', 'failed 无错误文本');
    setPlan('t-failed-default', { status: 'executing' });
    runner.onTaskRunSettled!('t-failed-default', { status: 'failed' });
    const plan = store.getTaskPlan('t-failed-default')!;
    expect(plan.status).toBe('paused');
    expect(plan.pauseKind).toBe('runtime_error');
    expect(plan.pauseReason).toBe('总控运行出错，可点击重试继续');
    expect(plan.error).toBe('总控运行出错，可点击重试继续');
  });

  test('失败收口守卫：已验收/计划已完成/计划已取消/已有 pauseKind/有 pending 提问/活跃子代理/终态阶段 都不误标 runtime_error', () => {
    const { runner } = setupOrch();

    createTask('t-accepted', '已验收');
    setPlan('t-accepted', { status: 'executing', acceptedAt: 50_000 });
    runner.onTaskRunSettled!('t-accepted', { status: 'error', error: 'x' });
    expect(store.getTaskPlan('t-accepted')!.pauseKind).toBeNull();

    createTask('t-plan-done', '计划已完成');
    setPlan('t-plan-done', { status: 'completed' });
    runner.onTaskRunSettled!('t-plan-done', { status: 'error', error: 'x' });
    expect(store.getTaskPlan('t-plan-done')!.pauseKind).toBeNull();

    createTask('t-plan-cancelled', '计划已取消');
    setPlan('t-plan-cancelled', { status: 'cancelled' });
    runner.onTaskRunSettled!('t-plan-cancelled', { status: 'error', error: 'x' });
    expect(store.getTaskPlan('t-plan-cancelled')!.pauseKind).toBeNull();

    createTask('t-has-pause', '已有暂停');
    setPlan('t-has-pause', { status: 'executing', pauseKind: 'awaiting_user', pauseReason: '等你确认方案' });
    runner.onTaskRunSettled!('t-has-pause', { status: 'error', error: 'x' });
    const kept = store.getTaskPlan('t-has-pause')!;
    expect(kept.pauseKind).toBe('awaiting_user');
    expect(kept.pauseReason).toBe('等你确认方案');
    expect(store.listTaskEvents('t-has-pause').filter((e) => e.type === 'failure')).toHaveLength(0);

    createTask('t-pending-q', '待答提问');
    setPlan('t-pending-q', { status: 'executing' });
    insertQuestion('q-fail', 't-pending-q', '确认？');
    runner.onTaskRunSettled!('t-pending-q', { status: 'error', error: 'x' });
    expect(store.getTaskPlan('t-pending-q')!.pauseKind).toBeNull();

    createTask('t-active-worker', '活跃子代理');
    setPlan('t-active-worker', { status: 'executing' });
    insertWorker('wrk-fail-active', 't-active-worker', 'running');
    runner.onTaskRunSettled!('t-active-worker', { status: 'error', error: 'x' });
    expect(store.getTaskPlan('t-active-worker')!.pauseKind).toBeNull();

    createTask('t-stage-done', '阶段已完成', 'done');
    setPlan('t-stage-done', { status: 'executing' });
    runner.onTaskRunSettled!('t-stage-done', { status: 'error', error: 'x' });
    expect(store.getTaskPlan('t-stage-done')!.pauseKind).toBeNull();

    createTask('t-stage-cancelled', '阶段已取消', 'cancelled');
    setPlan('t-stage-cancelled', { status: 'executing' });
    runner.onTaskRunSettled!('t-stage-cancelled', { status: 'error', error: 'x' });
    expect(store.getTaskPlan('t-stage-cancelled')!.pauseKind).toBeNull();
  });

  test('预算拦截（BUDGET_EXCEEDED 前缀）不误标 runtime_error 失败暂停', () => {
    const { runner } = setupOrch();
    createTask('t-budget-block', '预算拦截');
    setPlan('t-budget-block', { status: 'executing' });
    runner.onTaskRunSettled!('t-budget-block', {
      status: 'error',
      error: '__STARUP_BUDGET_EXCEEDED__任务预算已触发：Token 预算已用尽',
    });
    const plan = store.getTaskPlan('t-budget-block')!;
    expect(plan.pauseKind).toBeNull();
    expect(plan.status).toBe('executing');
    expect(store.listTaskEvents('t-budget-block').filter((e) => e.type === 'failure')).toHaveLength(0);
  });

  test('排空中（isDraining）优先标「更新中断」，不标 runtime_error', () => {
    const runner = new StubRunner();
    runner.isDraining = () => true;
    new WorkflowOrchestrator(store, runner);
    createTask('t-drain', '排空中出错');
    setPlan('t-drain', { status: 'executing' });
    runner.onTaskRunSettled!('t-drain', { status: 'error', error: 'boom' });
    const plan = store.getTaskPlan('t-drain')!;
    expect(plan.pauseKind).toBe('interrupted_by_update');
    expect(store.listTaskEvents('t-drain').filter((e) => e.payload?.pauseKind === 'runtime_error')).toHaveLength(0);
  });

  test('coordinatorTurnStarted 清除 awaiting_user 等待态', () => {
    createTask('t-turn', '新回合');
    setPlan('t-turn', { status: 'executing', pauseKind: 'awaiting_user', pauseReason: '等你确认' });
    const { runner } = setupOrch();
    runner.workflowHooks!.coordinatorTurnStarted!({
      taskId: 't-turn',
      runId: 'r-1',
      agentId: 'builtin-assistant',
      stageId: 'in_progress',
      stepId: null,
    });
    const plan = store.getTaskPlan('t-turn')!;
    expect(plan.pauseKind).toBeNull();
    expect(plan.pauseReason).toBeNull();
  });

  test('recoverInterrupted 保留 awaiting_user 等待态，不覆盖为 runtime_error', () => {
    createTask('t-restart', '重启保持');
    setPlan('t-restart', { status: 'executing', pauseKind: 'awaiting_user', pauseReason: '等你确认方案' });
    const { orch } = setupOrch();
    orch.recoverInterrupted({ now: Date.now() });
    const plan = store.getTaskPlan('t-restart')!;
    expect(plan.pauseKind).toBe('awaiting_user');
    expect(plan.pauseReason).toBe('等你确认方案');
    expect(plan.status).toBe('executing');
    const runtimeEvents = store.listTaskEvents('t-restart').filter((e) => e.payload?.pauseKind === 'runtime_error');
    expect(runtimeEvents).toHaveLength(0);
  });
});

