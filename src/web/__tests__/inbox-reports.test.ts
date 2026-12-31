/**
 * 收件箱「总控汇报」消项回归：
 * - 已读汇报不进入收件箱；
 * - 已完成且无任何待处理事项（无待答提问 / 待审批 / 交付失败）的任务，以及已取消任务的遗留汇报（read_at 为空）不再显示；
 * - 已完成但仍有待处理事项（attention 非空，例如待答提问）的任务不算关闭，未读汇报照常进入收件箱；
 * - 待验收 / 进行中任务的未读汇报仍保留；
 * - markReportsReadByTask 只标记该任务的未读汇报；
 * - 最新 100 条的截断发生在过滤之后。
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { WebStore } from '../store';
import { buildInbox } from '../inbox';
import type { SessionRow, TaskPlan } from '../types';

let tmpDir = '';
let store: WebStore;

function createTask(id: string, title: string, taskStatus: string): void {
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

function addReport(id: string, taskId: string, createdAt: number): void {
  store.insertReport({ id, taskId, title: `汇报 ${id}`, summary: `摘要 ${id}`, body: null, createdAt, readAt: null });
}

function addPendingQuestion(id: string, taskId: string): void {
  store.insertQuestion({
    id,
    taskId,
    sessionId: taskId,
    runId: null,
    agentName: '总控',
    title: `问题 ${id}`,
    detail: '',
    options: [],
    allowMultiple: false,
    allowFreeText: true,
    status: 'pending',
    selected: [],
    answerText: '',
    createdAt: Date.now(),
    answeredAt: null,
  });
}

function reportItems() {
  return buildInbox(store).groups.find((g) => g.key === 'report')?.items ?? [];
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(process.env.STARUP_TEST_TMP || os.tmpdir(), 'starup-inbox-reports-'));
  store = new WebStore(path.join(tmpDir, 'data'));
  // WebStore 初始种子已创建默认看板（board-default），直接复用其内置阶段。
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

test('已读汇报与已完成（无待处理）/已取消任务的遗留汇报不进入收件箱；待验收与进行中任务的未读汇报保留', () => {
  const base = 10_000;

  createTask('task-awaiting', '待验收任务', 'done');
  setPlan('task-awaiting', { status: 'completed' });
  addReport('rep-awaiting', 'task-awaiting', base + 1);

  createTask('task-developing', '进行中任务', 'in_progress');
  setPlan('task-developing', { status: 'executing' });
  addReport('rep-developing', 'task-developing', base + 2);
  addReport('rep-read', 'task-developing', base + 3);
  store.markReportRead('rep-read');

  // 已完成且无任何 attention（交付已成功、无待答提问/审批）：视为已关闭，遗留汇报不再展示
  createTask('task-done-closed', '已完成任务', 'done');
  setPlan('task-done-closed', { status: 'completed', acceptedAt: base + 100 });
  store.upsertTaskDelivery({
    taskId: 'task-done-closed',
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
    updatedAt: base + 100,
  });
  addReport('rep-done-legacy', 'task-done-closed', base + 4);

  createTask('task-cancelled', '已取消任务', 'cancelled');
  setPlan('task-cancelled', { status: 'cancelled' });
  addReport('rep-cancelled-legacy', 'task-cancelled', base + 5);

  const view = buildInbox(store);
  const reportGroup = view.groups.find((g) => g.key === 'report');
  expect(reportGroup?.items.map((it) => it.reportId).sort()).toEqual(['rep-awaiting', 'rep-developing']);
  expect(reportGroup?.count).toBe(2);
  expect(view.total).toBe(2);
  // 收件箱消项不改写原始汇报：任务页仍能读到全部汇报
  expect(store.listReports('task-done-closed')).toHaveLength(1);
  expect(store.listReports('task-cancelled')).toHaveLength(1);
});

test('已完成但仍有待处理事项（attention kind=question）的任务不算关闭：未读汇报仍进入收件箱', () => {
  createTask('task-done-attention', '已完成但待答任务', 'done');
  setPlan('task-done-attention', { status: 'completed', acceptedAt: 60_000 });
  store.upsertTaskDelivery({
    taskId: 'task-done-attention',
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
    updatedAt: 60_000,
  });
  addPendingQuestion('q-done-attention', 'task-done-attention');
  addReport('rep-done-attention', 'task-done-attention', 60_001);

  const items = reportItems();
  expect(items.map((it) => it.reportId)).toEqual(['rep-done-attention']);

  // 回答提问后 attention 消失 → 任务视为关闭，汇报不再展示
  store.answerQuestion('q-done-attention', { status: 'answered', selected: [], answerText: '好', answeredAt: Date.now() });
  expect(reportItems()).toHaveLength(0);
});

test('markReportsReadByTask 只标记该任务的未读汇报，其他任务不受影响', () => {
  createTask('task-a', '任务 A', 'done');
  setPlan('task-a', { status: 'completed' });
  addReport('rep-a1', 'task-a', 20_001);
  addReport('rep-a2', 'task-a', 20_002);

  createTask('task-b', '任务 B', 'done');
  setPlan('task-b', { status: 'completed' });
  addReport('rep-b1', 'task-b', 20_003);

  expect(reportItems().map((it) => it.reportId).sort()).toEqual(['rep-a1', 'rep-a2', 'rep-b1']);

  expect(store.markReportsReadByTask('task-a')).toBe(2);
  expect(store.listReports('task-a').every((r) => r.readAt != null)).toBe(true);
  expect(store.listReports('task-b')[0].readAt).toBeNull();
  expect(reportItems().map((it) => it.reportId)).toEqual(['rep-b1']);
  expect(store.markReportsReadByTask('task-a')).toBe(0);
});

test('收件箱汇报最多 100 条的截断在过滤之后生效', () => {
  createTask('task-active', '进行中任务', 'in_progress');
  setPlan('task-active', { status: 'executing' });
  createTask('task-closed', '已交付任务', 'done');
  setPlan('task-closed', { status: 'completed', acceptedAt: 999_999 });
  store.upsertTaskDelivery({
    taskId: 'task-closed',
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
    updatedAt: 999_999,
  });

  // 120 条已交付任务的新汇报不应挤掉进行中任务的未读汇报
  for (let i = 0; i < 120; i += 1) addReport(`closed-${i}`, 'task-closed', 50_000 + i);
  for (let i = 0; i < 105; i += 1) addReport(`active-${i}`, 'task-active', 10_000 + i);

  const items = reportItems();
  expect(items).toHaveLength(100);
  expect(items.every((it) => it.taskId === 'task-active')).toBe(true);
});
