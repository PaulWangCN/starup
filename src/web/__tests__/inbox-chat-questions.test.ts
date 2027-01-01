/**
 * 普通对话页 ask_user 提问进入收件箱回归：
 * - kind === 'chat' 会话的 pending 提问进入 waiting 分组，带 targetKind='chat' 与 sessionId；
 * - 提问被回答 / 取消后条目消失；
 * - 会话已归档 / 不存在的 pending 提问不展示；
 * - 历史脏数据：taskId 为空但会话已是 task（或 step 指向父任务）的提问按任务归属补算，归入对应任务的 waiting 条目；
 * - 任务提问保持原有行为（总控在等你回答、taskId 为任务 id）：进行中与已完成（仍有待答提问 → attention question）任务提问展示，已取消任务提问不展示；
 * - 原有 awaiting_user（waiting:<taskId>）逻辑不受影响。
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { WebStore } from '../store';
import { buildInbox } from '../inbox';
import type { SessionRow, TaskPlan } from '../types';

let tmpDir = '';
let store: WebStore;

function makeSession(id: string, kind: SessionRow['kind'], title: string, extra: Partial<SessionRow> = {}): SessionRow {
  const at = Date.now();
  return {
    id,
    kind,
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
    taskStatus: kind === 'task' ? 'in_progress' : null,
    taskOrder: null,
    statusChangedAt: null,
    boardId: kind === 'task' ? 'board-default' : null,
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
    ...extra,
  };
}

function createChat(id: string, title: string, extra: Partial<SessionRow> = {}): SessionRow {
  const row = makeSession(id, 'chat', title, extra);
  store.insertSession(row);
  return row;
}

function createTask(id: string, title: string, taskStatus = 'in_progress'): SessionRow {
  const row = makeSession(id, 'task', title, { taskStatus });
  store.createTask(row, Date.now());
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

function insertQuestion(params: {
  id: string;
  taskId: string | null;
  sessionId: string;
  title: string;
  detail?: string;
  options?: string[];
  createdAt?: number;
}): void {
  store.insertQuestion({
    id: params.id,
    taskId: params.taskId,
    sessionId: params.sessionId,
    runId: null,
    agentName: 'AI',
    title: params.title,
    detail: params.detail ?? '',
    options: params.options ?? [],
    allowMultiple: false,
    allowFreeText: true,
    status: 'pending',
    selected: [],
    answerText: '',
    createdAt: params.createdAt ?? Date.now(),
    answeredAt: null,
  });
}

function waitingItems() {
  return buildInbox(store).groups.find((g) => g.key === 'waiting')?.items ?? [];
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(process.env.STARUP_TEST_TMP || os.tmpdir(), 'starup-inbox-chat-q-'));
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

test('普通对话会话的 pending 提问进入 waiting 分组，带 targetKind=chat 与 sessionId', () => {
  createChat('chat-1', '  需求讨论  ');
  insertQuestion({
    id: 'q-chat',
    taskId: null,
    sessionId: 'chat-1',
    title: '选哪个方案？',
    detail: '背景说明',
    options: ['方案 A', '方案 B'],
    createdAt: 10_000,
  });

  const view = buildInbox(store);
  const waiting = view.groups.find((g) => g.key === 'waiting')!;
  expect(waiting.count).toBe(1);
  const item = waiting.items[0];
  expect(item.id).toBe('question:q-chat');
  expect(item.group).toBe('waiting');
  expect(item.targetKind).toBe('chat');
  expect(item.sessionId).toBe('chat-1');
  // 兼容旧消费方：taskId 填会话 id；标题取会话标题并去空白
  expect(item.taskId).toBe('chat-1');
  expect(item.taskTitle).toBe('需求讨论');
  expect(item.summary).toBe('AI 在等你回答：选哪个方案？');
  expect(item.detail).toContain('背景说明');
  expect(item.detail).toContain('选项：方案 A / 方案 B');
  expect(item.createdAt).toBe(10_000);
});

test('对话标题为空时回退为「对话」', () => {
  createChat('chat-untitled', '   ');
  insertQuestion({ id: 'q-untitled', taskId: null, sessionId: 'chat-untitled', title: '确认吗？' });
  const item = waitingItems().find((i) => i.id === 'question:q-untitled')!;
  expect(item.taskTitle).toBe('对话');
  expect(item.detail).toBe('');
});

test('对话提问被回答或取消后条目消失', () => {
  createChat('chat-2', '方案讨论');
  insertQuestion({ id: 'q-answered', taskId: null, sessionId: 'chat-2', title: '要继续吗？', createdAt: 1 });
  insertQuestion({ id: 'q-cancelled', taskId: null, sessionId: 'chat-2', title: '取消测试', createdAt: 2 });
  expect(waitingItems().map((i) => i.id).sort()).toEqual(['question:q-answered', 'question:q-cancelled']);

  store.answerQuestion('q-answered', { status: 'answered', selected: [], answerText: '继续', answeredAt: Date.now() });
  expect(waitingItems().map((i) => i.id)).toEqual(['question:q-cancelled']);

  store.answerQuestion('q-cancelled', { status: 'cancelled', answeredAt: Date.now() });
  expect(waitingItems()).toHaveLength(0);
  expect(buildInbox(store).total).toBe(0);
});

test('已归档 / 不存在的会话、以及非 chat 会话的 pending 提问不再按对话提问展示', () => {
  createChat('chat-archived', '已归档对话');
  store.setSessionArchived('chat-archived', Date.now());
  insertQuestion({ id: 'q-archived', taskId: null, sessionId: 'chat-archived', title: '归档后不应出现' });

  // 不存在的会话
  insertQuestion({ id: 'q-ghost', taskId: null, sessionId: 'chat-missing', title: '会话已删除' });

  // 非 chat 的会话（task / step）且 taskId 为空的提问按任务归属补算（见下一条用例），不按对话提问展示
  expect(waitingItems()).toHaveLength(0);
  expect(buildInbox(store).total).toBe(0);
});

test('历史脏数据：taskId 为空但会话已是 task（对话中被提升为任务后提问）→ 归入该任务的 waiting 条目', () => {
  createTask('task-promoted', '被提升的任务');
  setPlan('task-promoted', { status: 'executing', pauseKind: 'awaiting_user', pauseReason: '等你' });
  insertQuestion({ id: 'q-promoted', taskId: null, sessionId: 'task-promoted', title: '采用哪种方案？', detail: '提升后提问' });

  const view = buildInbox(store);
  const items = view.groups.find((g) => g.key === 'waiting')!.items;
  // 有 pending 提问时只展示提问条目，不再重复加 awaiting_user 条目
  expect(items.map((i) => i.id)).toEqual(['question:q-promoted']);
  const item = items[0];
  expect(item.taskId).toBe('task-promoted');
  expect(item.taskTitle).toBe('被提升的任务');
  expect(item.summary).toBe('总控在等你回答：采用哪种方案？');
  expect(item.detail).toContain('提升后提问');
  expect(item.targetKind).toBeUndefined();
  expect(view.total).toBe(1);
});

test('历史脏数据：step 会话（taskId 为空）的提问归入父任务；父任务已关闭则不展示', () => {
  createTask('task-parent', '父任务');
  setPlan('task-parent', { status: 'executing' });
  const step = makeSession('step-1', 'step', '步骤', { parentTaskId: 'task-parent' });
  store.insertSession(step);
  insertQuestion({ id: 'q-step', taskId: null, sessionId: 'step-1', title: '步骤里要确认什么？' });
  expect(waitingItems().map((i) => i.id)).toEqual(['question:q-step']);
  expect(waitingItems()[0].taskId).toBe('task-parent');
  expect(waitingItems()[0].taskTitle).toBe('父任务');
  expect(waitingItems()[0].summary).toBe('总控在等你回答：步骤里要确认什么？');

  // 已取消任务视为关闭：它的历史提问同样不展示
  createTask('task-cancelled-parent', '已取消父任务', 'cancelled');
  setPlan('task-cancelled-parent', { status: 'cancelled' });
  store.insertSession(makeSession('step-2', 'step', '步骤2', { parentTaskId: 'task-cancelled-parent' }));
  insertQuestion({ id: 'q-step-closed', taskId: null, sessionId: 'step-2', title: '已关闭任务的提问' });
  expect(waitingItems().map((i) => i.id)).toEqual(['question:q-step']);
});

test('任务提问保持原有行为：已完成但有待答提问的任务必须展示，已取消任务提问不展示', () => {
  createTask('task-open', '等待回答任务');
  setPlan('task-open', { status: 'executing' });
  insertQuestion({
    id: 'q-task',
    taskId: 'task-open',
    sessionId: 'task-open',
    title: '采用哪种迁移方案？',
    detail: '影响面不同',
    options: ['停机', '双写'],
  });

  // 已完成任务仍有 pending 提问：computePhase 产出 attention kind=question，任务不算关闭，必须让用户看到
  createTask('task-done-question', '已完成待答任务', 'done');
  setPlan('task-done-question', { status: 'completed', acceptedAt: 40_000 });
  store.upsertTaskDelivery({
    taskId: 'task-done-question',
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
  insertQuestion({ id: 'q-done', taskId: 'task-done-question', sessionId: 'task-done-question', title: '冲突方案选哪个？' });

  createTask('task-cancelled', '已取消任务', 'cancelled');
  setPlan('task-cancelled', { status: 'cancelled' });
  insertQuestion({ id: 'q-cancelled-task', taskId: 'task-cancelled', sessionId: 'task-cancelled', title: '取消任务提问' });

  const items = waitingItems();
  expect(items.map((i) => i.id).sort()).toEqual(['question:q-done', 'question:q-task']);
  const item = items.find((i) => i.id === 'question:q-task')!;
  expect(item.taskId).toBe('task-open');
  expect(item.taskTitle).toBe('等待回答任务');
  expect(item.summary).toBe('总控在等你回答：采用哪种迁移方案？');
  expect(item.detail).toContain('影响面不同');
  expect(item.detail).toContain('选项：停机 / 双写');
  // 任务提问不设 targetKind='chat'，也不带 sessionId
  expect(item.targetKind).not.toBe('chat');
  expect(item.sessionId).toBeUndefined();
  const doneItem = items.find((i) => i.id === 'question:q-done')!;
  expect(doneItem.taskId).toBe('task-done-question');
  expect(doneItem.taskTitle).toBe('已完成待答任务');
  expect(doneItem.summary).toBe('总控在等你回答：冲突方案选哪个？');
  expect(buildInbox(store).total).toBe(2);
});

test('原有 awaiting_user 逻辑不受影响：对话提问与任务等待回复可同时出现', () => {
  createTask('t-wait', '等待回复任务');
  setPlan('t-wait', { status: 'executing', pauseKind: 'awaiting_user', pauseReason: '请确认是否按方案 A 实施', updatedAt: 30_000 });

  // 同任务同时有 pending 提问时仍只显示提问条目
  createTask('t-both', '同任务不重复');
  setPlan('t-both', { status: 'executing', pauseKind: 'awaiting_user', pauseReason: '等你' });
  insertQuestion({ id: 'q-both', taskId: 't-both', sessionId: 't-both', title: '确认吗？' });

  createChat('chat-wait', '对话等待');
  insertQuestion({ id: 'q-chat-wait', taskId: null, sessionId: 'chat-wait', title: '对话里的问题' });

  const items = waitingItems();
  expect(items.map((i) => i.id).sort()).toEqual(['question:q-both', 'question:q-chat-wait', 'waiting:t-wait']);
  const wItem = items.find((i) => i.id === 'waiting:t-wait')!;
  expect(wItem.summary).toBe('总控在等你回复');
  expect(wItem.taskTitle).toBe('等待回复任务');
  expect(wItem.targetKind).toBeUndefined();
  const chatItem = items.find((i) => i.id === 'question:q-chat-wait')!;
  expect(chatItem.targetKind).toBe('chat');
  expect(chatItem.sessionId).toBe('chat-wait');
});
