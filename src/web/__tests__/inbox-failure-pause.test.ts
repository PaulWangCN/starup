/**
 * 收件箱「等你回复」派生失败暂停待办回归：
 * - 未关闭任务（developing）处于失败暂停（runtime_error / plan_failed / step_failed 等 FAILURE_PAUSE_KINDS）时，
 *   收件箱给出 id='failpause:<taskId>' 的 waiting 派生条目，带任务名、失败标题与暂停原因；
 * - 已完成/已验收（关闭）与已取消任务不出现；
 * - 同任务有 pending 提问时只展示提问条目，不重复出 failpause 条目；
 * - 已完成任务的交付失败派生条目（delivery:<taskId>）不受影响、也不会与 failpause 重复；
 * - 清空 pauseKind（重试/继续）后条目消失。
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { WebStore } from '../store';
import { buildInbox } from '../inbox';
import type { InboxItem } from '../types';
import type { PauseKind, SessionRow, TaskPlan } from '../types';

let tmpDir = '';
let store: WebStore;

function createTask(id: string, title: string, taskStatus = 'in_progress'): void {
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

function insertQuestion(id: string, taskId: string, title: string): void {
  store.insertQuestion({
    id,
    taskId,
    sessionId: taskId,
    runId: null,
    agentName: '总控',
    title,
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

function waitingItems(): InboxItem[] {
  return buildInbox(store).groups.find((g) => g.key === 'waiting')?.items ?? [];
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(process.env.STARUP_TEST_TMP || os.tmpdir(), 'starup-inbox-failpause-'));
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

test('失败暂停的在办任务进入 waiting：带任务名、失败标题与暂停原因', () => {
  createTask('t-runtime', '网络超时任务');
  setPlan('t-runtime', {
    status: 'paused',
    pauseKind: 'runtime_error',
    pauseReason: 'OpenCode Go API error: fetch failed (UND_ERR_CONNECT_TIMEOUT)',
    error: 'OpenCode Go API error: fetch failed (UND_ERR_CONNECT_TIMEOUT)',
    updatedAt: 20_000,
  });

  const items = waitingItems();
  const item = items.find((i) => i.id === 'failpause:t-runtime');
  expect(item).toBeDefined();
  expect(item!.group).toBe('waiting');
  expect(item!.taskId).toBe('t-runtime');
  expect(item!.taskTitle).toBe('网络超时任务');
  expect(item!.summary).toBe('任务执行出错，等你处理：工作流执行出错');
  expect(item!.detail).toContain('UND_ERR_CONNECT_TIMEOUT');
  expect(item!.createdAt).toBe(20_000);
});

test('其它失败暂停（plan_failed / step_failed / review_error / review_failed / budget）同样派生并映射标题', () => {
  const cases: Array<[string, PauseKind, string]> = [
    ['t-plan-failed', 'plan_failed', '计划生成失败'],
    ['t-step-failed', 'step_failed', '步骤执行失败'],
    ['t-review-error', 'review_error', '验证执行出错'],
    ['t-review-failed', 'review_failed', '验证未通过，需要返工'],
    ['t-budget', 'budget', '已达到自动执行上限'],
  ];
  for (const [id, kind, title] of cases) {
    createTask(id, `任务 ${id}`);
    setPlan(id, { status: 'paused', pauseKind: kind, pauseReason: `${kind} 原因` });
  }
  const items = waitingItems();
  for (const [id, , title] of cases) {
    const item = items.find((i) => i.id === `failpause:${id}`);
    expect(item).toBeDefined();
    expect(item!.summary).toBe(`任务执行出错，等你处理：${title}`);
    expect(item!.detail).toContain('原因');
  }
});

test('无 pauseReason/error 时用默认待处理说明；awaiting_user 不派生 failpause', () => {
  createTask('t-bare', '无原因失败');
  setPlan('t-bare', { status: 'paused', pauseKind: 'runtime_error' });

  createTask('t-await', '等回复任务');
  setPlan('t-await', { status: 'paused', pauseKind: 'awaiting_user', pauseReason: '等你确认方案' });

  const items = waitingItems();
  const bare = items.find((i) => i.id === 'failpause:t-bare');
  expect(bare).toBeDefined();
  expect(bare!.detail).toBe('任务执行出错并已暂停；到任务页查看详情后重试或取消。');
  expect(items.some((i) => i.id === 'failpause:t-await')).toBe(false);
  expect(items.some((i) => i.id === 'waiting:t-await')).toBe(true);
});

test('已验收/已完成与已取消任务不派生；同任务有 pending 提问时不重复；清空 pauseKind 后消失', () => {
  // 已完成且已验收：关闭任务 → 不出现
  createTask('t-done', '已完成任务', 'done');
  setPlan('t-done', {
    status: 'paused',
    pauseKind: 'runtime_error',
    pauseReason: '历史残留',
    acceptedAt: 30_000,
  });

  // 已取消（阶段取消）→ 不出现
  createTask('t-cancelled', '已取消任务', 'cancelled');
  setPlan('t-cancelled', { status: 'paused', pauseKind: 'runtime_error', pauseReason: '历史残留' });

  // 取消计划状态 → 不出现
  createTask('t-plan-cancelled', '计划已取消');
  setPlan('t-plan-cancelled', { status: 'cancelled', pauseKind: 'runtime_error', pauseReason: '历史残留' });

  // 同任务有 pending 提问：只展示提问条目
  createTask('t-question', '有提问的失败任务');
  setPlan('t-question', { status: 'paused', pauseKind: 'runtime_error', pauseReason: '网络错误' });
  insertQuestion('q-failpause', 't-question', '继续吗？');

  // 失败暂停在办任务：出现，清空 pauseKind 后消失
  createTask('t-retry', '可重试任务');
  setPlan('t-retry', { status: 'paused', pauseKind: 'runtime_error', pauseReason: '连接超时' });

  let items = waitingItems();
  expect(items.some((i) => i.taskId === 't-done' && i.id !== 'failpause:t-done')).toBe(false);
  expect(items.some((i) => i.id === 'failpause:t-done')).toBe(false);
  expect(items.some((i) => i.id === 'failpause:t-cancelled')).toBe(false);
  expect(items.some((i) => i.taskId === 't-cancelled')).toBe(false);
  expect(items.some((i) => i.taskId === 't-plan-cancelled')).toBe(false);
  expect(items.some((i) => i.id === 'failpause:t-question')).toBe(false);
  expect(items.some((i) => i.id === 'question:q-failpause')).toBe(true);
  expect(items.filter((i) => i.taskId === 't-question')).toHaveLength(1);
  expect(items.some((i) => i.id === 'failpause:t-retry')).toBe(true);

  // 重试后（pauseKind 清空、计划回到 executing）派生条目消失
  setPlan('t-retry', { status: 'executing', pauseKind: null, pauseReason: null, error: null });
  items = waitingItems();
  expect(items.some((i) => i.id === 'failpause:t-retry')).toBe(false);
});

test('已完成任务的交付失败派生条目（delivery）不受影响，也不产生 failpause 条目', () => {
  createTask('t-delivery', '交付失败任务', 'done');
  setPlan('t-delivery', {
    status: 'completed',
    acceptedAt: 40_000,
    pauseKind: 'runtime_error',
    pauseReason: '历史残留',
  });
  store.upsertTaskDelivery({
    taskId: 't-delivery',
    status: 'failed',
    lastAction: 'merge',
    commit: 'abc123',
    mergeCommit: null,
    mergedAt: null,
    branch: null,
    baseBranch: null,
    error: '合并冲突',
    attempts: 1,
    pushedAt: null,
    updatedAt: 41_000,
  });

  const items = waitingItems();
  const delivery = items.find((i) => i.id === 'delivery:t-delivery');
  expect(delivery).toBeDefined();
  expect(delivery!.summary).toContain('交付失败');
  expect(items.some((i) => i.id === 'failpause:t-delivery')).toBe(false);
  expect(items.filter((i) => i.taskId === 't-delivery')).toHaveLength(1);
});
