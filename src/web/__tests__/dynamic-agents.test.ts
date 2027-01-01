/**
 * 约定式 Agent 单元测试：
 * - 只播种总控助手，默认看板不再预置多角色；
 * - delegate_task 临时专家的会话级/任务级物化、复用、隔离与删除清理。
 * 不调用真实大模型、不访问网络。
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { WebStore } from '../store';
import { listAgents } from '../agents';
import { BUILTIN_ROLE_TEMPLATES } from '../roles';
import {
  materializeSessionDelegationAgent,
  materializeTaskDelegationAgent,
} from '../dynamicAgents';
import type { Agent, SessionRow } from '../types';

let tmpBase = '';
let store: WebStore;

function dynamicAgentsFor(sourceTaskId: string): Agent[] {
  return store.listAgentRows().filter((a) => a.origin === 'dynamic' && a.sourceTaskId === sourceTaskId);
}

beforeAll(() => {
  const tmpRoot = process.env.STARUP_TEST_TMP || os.tmpdir();
  fs.mkdirSync(tmpRoot, { recursive: true });
  tmpBase = fs.mkdtempSync(path.join(tmpRoot, 'starup-dynamic-agents-'));
  store = new WebStore(path.join(tmpBase, 'data'));
});

afterAll(() => {
  try {
    store.close();
  } catch {
    /* ignore */
  }
  try {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
});

function sessionRow(id: string, kind: 'chat' | 'task', agentId: string, extra: Partial<SessionRow> = {}): SessionRow {
  const now = Date.now();
  return {
    id,
    kind,
    title: `会话 ${id}`,
    description: '',
    workspaceId: 'ws-test',
    workspacePath: tmpBase,
    agentId,
    agentName: '总控助手',
    agentIcon: '◎',
    agentColor: '#2c5f63',
    cwd: tmpBase,
    isolation: false,
    gitMode: 'direct',
    branch: null,
    baseBranch: null,
    worktreeId: null,
    modelConfigId: null,
    modelId: null,
    taskStatus: null,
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
    createdAt: now,
    updatedAt: now,
    lastMessageAt: now,
    ...extra,
  };
}

const VALID_PROMPT_A = '你是数据库架构师：负责本任务的数据模型设计，给出可验证的迁移步骤与回滚方案。';
const VALID_PROMPT_B = '你是安全审计专家：只读检查本次改动的权限边界与外部输入，按严重级别列出问题与证据。';

test('约定大于配置：只播种总控助手，默认看板与模板都不再预置多角色', () => {
  expect(BUILTIN_ROLE_TEMPLATES.map((t) => t.key)).toEqual(['assistant']);
  const rows = listAgents(store);
  expect(rows.map((a) => a.id)).toEqual(['builtin-assistant']);
  expect(rows[0].origin).toBe('builtin');
  expect(rows[0].roleKey).toBe('assistant');
  const board = store.getBoardRow('board-default')!;
  expect(board.agentIds).toEqual(['builtin-assistant']);
  expect(board.coordinatorAgentId).toBe('builtin-assistant');
});

test('会话级临时专家：同 label+提示词复用 id、不同提示词互不覆盖，删除会话后清理', () => {
  const sessionId = 'session-dyn-1';
  store.insertSession(sessionRow(sessionId, 'chat', 'builtin-assistant'));
  const a1 = materializeSessionDelegationAgent(store, sessionId, { label: '代码考古专家', systemPrompt: VALID_PROMPT_A });
  const a2 = materializeSessionDelegationAgent(store, sessionId, { label: '代码考古专家', systemPrompt: VALID_PROMPT_A });
  expect(a2.id).toBe(a1.id);
  expect(a1.id).toMatch(/^dyn-session-[0-9a-f]{12}$/);
  expect(a1.origin).toBe('dynamic');
  expect(a1.sourceTaskId).toBe(`session:${sessionId}`);
  expect(a1.name).toBe('代码考古专家');
  expect(a1.icon).toBe('✦');
  const other = materializeSessionDelegationAgent(store, sessionId, { label: '代码考古专家', systemPrompt: VALID_PROMPT_B });
  expect(other.id).not.toBe(a1.id);
  expect(dynamicAgentsFor(`session:${sessionId}`)).toHaveLength(2);
  // 另一个会话的同名专家互不影响
  store.insertSession(sessionRow('session-dyn-2', 'chat', 'builtin-assistant'));
  const b = materializeSessionDelegationAgent(store, 'session-dyn-2', { label: '代码考古专家', systemPrompt: VALID_PROMPT_A });
  expect(b.id).not.toBe(a1.id);

  store.deleteSession(sessionId);
  expect(dynamicAgentsFor(`session:${sessionId}`)).toEqual([]);
  expect(dynamicAgentsFor('session:session-dyn-2')).toHaveLength(1);
  store.deleteSession('session-dyn-2');
  expect(dynamicAgentsFor('session:session-dyn-2')).toEqual([]);
});

test('任务级 delegate_task 临时专家：同提示词复用同一任务专家、不同提示词新建、跨任务隔离并随任务删除清理', () => {
  const taskId = 'task-delegate-reuse-1';
  const otherTaskId = 'task-delegate-reuse-2';
  store.insertSession(sessionRow(taskId, 'task', 'builtin-assistant', { taskStatus: 'in_progress' }));
  store.insertSession(sessionRow(otherTaskId, 'task', 'builtin-assistant', { taskStatus: 'in_progress' }));

  const first = materializeTaskDelegationAgent(store, taskId, { label: '任务考古专家', systemPrompt: VALID_PROMPT_A });
  const again = materializeTaskDelegationAgent(store, taskId, { label: '任务考古专家', systemPrompt: VALID_PROMPT_A });
  expect(again.id).toBe(first.id);
  expect(first.origin).toBe('dynamic');
  expect(first.sourceTaskId).toBe(taskId);
  expect(first.roleKey).toBeTruthy();
  // 同提示词换标签也复用同一任务专家（不按会话/标签重复建行）
  const samePromptOtherLabel = materializeTaskDelegationAgent(store, taskId, { label: '换一个标签', systemPrompt: VALID_PROMPT_A });
  expect(samePromptOtherLabel.id).toBe(first.id);
  expect(dynamicAgentsFor(taskId)).toHaveLength(1);

  // 不同提示词：新建任务级专家，不覆盖已有专家
  const another = materializeTaskDelegationAgent(store, taskId, { label: '任务考古专家', systemPrompt: VALID_PROMPT_B });
  expect(another.id).not.toBe(first.id);
  expect(another.sourceTaskId).toBe(taskId);
  expect(dynamicAgentsFor(taskId)).toHaveLength(2);
  expect(store.getAgentRow(first.id)!.systemPrompt).toBe(VALID_PROMPT_A);
  expect(another.id).toMatch(/^dyn-task-[0-9a-f]{12}$/);

  // 另一个任务不共享本任务专家
  const other = materializeTaskDelegationAgent(store, otherTaskId, { label: '任务考古专家', systemPrompt: VALID_PROMPT_A });
  expect(other.id).not.toBe(first.id);
  expect(other.sourceTaskId).toBe(otherTaskId);
  expect(dynamicAgentsFor(taskId)).toHaveLength(2);
  expect(dynamicAgentsFor(otherTaskId)).toHaveLength(1);
  // 常规 Agent 列表不展示任务级临时专家
  expect(listAgents(store).some((a) => a.id === first.id)).toBe(false);

  store.deleteSession(taskId);
  expect(dynamicAgentsFor(taskId)).toEqual([]);
  expect(dynamicAgentsFor(otherTaskId)).toHaveLength(1);
  store.deleteSession(otherTaskId);
  expect(dynamicAgentsFor(otherTaskId)).toEqual([]);
});
