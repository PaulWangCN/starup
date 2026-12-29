/**
 * 约定式 Agent 单元测试：
 * - 只播种总控助手，默认看板不再预置 QA；
 * - 旧版内置角色一次性彻底删除（会话/计划/记录改指总控、定时与夜航清空绑定），用户自建 Agent 保留；
 * - submit_plan 内联专家的解析校验、任务级物化、幂等与删除清理；
 * - 对话委派临时专家的会话级物化与清理。
 * 不调用真实大模型、不访问网络。
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { WebStore } from '../store';
import { ensureSeeded } from '../seed';
import { getAgent, isRuntimeDynamicAgent, listAgents, listAgentTemplates, resolveRuntimeAgent } from '../agents';
import { BUILTIN_ROLE_TEMPLATES } from '../roles';
import {
  MAX_TASK_SUBAGENTS,
  REVIEWER_KEY,
  normalizeAgentKey,
  parseTaskSubagents,
  materializeTaskSubagents,
  materializeTaskReviewer,
  materializeSessionDelegationAgent,
  materializeTaskDelegationAgent,
  resolveTaskSubagentAgentId,
  resolveTaskReviewerAgentId,
  getTaskReviewerDynamicAgent,
  isTaskReviewerDynamicAgent,
  getTaskDynamicAgent,
  getSessionDynamicAgent,
  isAgentAvailableForTask,
  listDynamicAgentsForSource,
  type DynamicAgentDefinition,
} from '../dynamicAgents';
import type { Agent, SessionRow } from '../types';

let tmpBase = '';
let store: WebStore;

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

function legacyAgent(id: string, roleKey: string, name: string): Agent {
  return {
    id,
    name,
    description: `${name}（旧版内置）`,
    icon: '◆',
    color: '#888888',
    systemPrompt: `${name}的系统提示词`,
    modelConfigId: null,
    modelId: null,
    enabled: true,
    skillIds: [],
    mcpServerIds: [],
    builtin: true,
    roleKey,
    origin: 'builtin',
    sourceTaskId: null,
    createdAt: 1000,
    updatedAt: 1000,
  };
}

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
  expect(listAgentTemplates().map((t) => t.key)).toEqual(['assistant']);
  const rows = listAgents(store);
  expect(rows.map((a) => a.id)).toEqual(['builtin-assistant']);
  expect(rows[0].origin).toBe('builtin');
  expect(rows[0].roleKey).toBe('assistant');
  const board = store.getBoardRow('board-default')!;
  expect(board.agentIds).toEqual(['builtin-assistant']);
  expect(board.coordinatorAgentId).toBe('builtin-assistant');
  // 模板数据不含密钥/内部字段泄漏
  expect(JSON.stringify(listAgentTemplates())).not.toContain('apiKey');
});

test('旧版升级：旧内置角色彻底删除，会话/步骤/运行/用量/记忆/快照改指总控、定时与夜航清空绑定，用户 Agent 保留', () => {
  // 模拟升级前的库：清掉迁移标记，放入旧内置角色 + 各表对它们的引用
  store.setSetting('migration_2_8_dynamic_roles', null);
  store.setSetting('migration_2_9_purge_legacy_roles', null);
  const qa = legacyAgent('builtin-qa-engineer', 'qa-engineer', '测试工程师');
  const architect = legacyAgent('builtin-architect', 'architect', '架构师');
  store.insertAgent(qa);
  store.insertAgent(architect);
  const userCreated = (() => {
    const a = legacyAgent('agent-user-custom', '', '我的长期 Agent');
    a.builtin = false;
    a.roleKey = null;
    a.origin = 'user';
    store.insertAgent(a);
    return a;
  })();

  const board = store.getBoardRow('board-default')!;
  const stages = board.stages.map((s, i) =>
    i === 0 ? { ...s, agentId: 'builtin-qa-engineer' } : s
  );
  const reviewStageIndex = stages.findIndex((s) => s.kind === 'review');
  if (reviewStageIndex >= 0) stages[reviewStageIndex] = { ...stages[reviewStageIndex], agentId: 'builtin-architect' };
  store.updateBoard({
    ...board,
    agentIds: ['builtin-assistant', 'builtin-qa-engineer', 'builtin-architect', userCreated.id],
    stages,
    coordinatorAgentId: 'builtin-qa-engineer',
    updatedAt: Date.now(),
  });
  // 历史会话引用了被移除的架构师
  store.insertSession(sessionRow('legacy-session-1', 'chat', 'builtin-architect'));
  const now = Date.now();
  store.insertPlanStep({
    id: 'step-legacy',
    taskId: 'task-legacy',
    seq: 1,
    title: '旧步骤',
    description: '',
    instruction: '实现',
    agentId: 'builtin-architect',
    modelConfigId: null,
    modelId: null,
    dependsOn: [],
    acceptance: [],
    status: 'pending',
    attempts: 0,
    output: null,
    error: null,
    sessionId: 'legacy-session-1',
    startedAt: null,
    finishedAt: null,
    updatedAt: now,
  });
  store.insertTaskRun({
    id: 'run-legacy',
    taskId: 'task-legacy',
    stepId: 'step-legacy',
    stageId: 'develop',
    agentId: 'builtin-qa-engineer',
    kind: 'step',
    status: 'completed',
    sessionId: 'legacy-session-1',
    error: null,
    summary: null,
    startedAt: now,
    finishedAt: now,
  });
  store.insertPlanRevision({
    id: 'rev-legacy',
    taskId: 'task-legacy',
    version: 1,
    kind: 'submitted',
    summary: '',
    steps: [
      {
        id: 'step-legacy',
        seq: 1,
        title: '旧步骤',
        description: '',
        instruction: '实现',
        agentId: 'builtin-architect',
        acceptance: [],
      },
    ],
    comment: '',
    createdAt: now,
  });
  store.insertUsage({
    id: 'usage-legacy',
    sessionId: 'legacy-session-1',
    runId: 'run-legacy',
    taskId: 'task-legacy',
    agentId: 'builtin-qa-engineer',
    configId: null,
    provider: 'test',
    model: 'test-model',
    protocol: 'openai',
    promptTokens: 10,
    completionTokens: 5,
    totalTokens: 15,
    cachedTokens: 0,
    reasoningTokens: 0,
    costUsd: 0,
    priced: false,
    source: 'chat',
    createdAt: now,
  });
  store.insertMemory({
    id: 'mem-legacy',
    title: '旧角色记忆',
    content: '内容',
    scope: 'user',
    category: 'fact',
    tags: [],
    pinned: false,
    enabled: true,
    source: 'manual',
    confidence: 1,
    sessionId: 'legacy-session-1',
    workspaceId: null,
    agentId: 'builtin-qa-engineer',
    createdAt: now,
    updatedAt: now,
    lastUsedAt: null,
    useCount: 0,
  });
  store.insertNightJob({
    id: 'job-legacy',
    title: '旧夜航',
    prompt: '做',
    workspaceId: null,
    workspaceName: null,
    agentId: 'builtin-qa-engineer',
    scheduledFor: now,
    status: 'queued',
    taskId: null,
    taskTitle: null,
    taskPhase: null,
    taskPhaseLabel: null,
    autoApprovePlan: false,
    askFallback: 'inherit',
    error: '',
    createdAt: now,
    startedAt: null,
    finishedAt: null,
  });
  store.insertSchedule({
    id: 'sched-legacy',
    name: '旧定时',
    prompt: '做',
    triggerType: 'cron',
    cronExpr: '0 9 * * *',
    intervalMinutes: null,
    runAt: null,
    nextRunAt: now + 60000,
    enabled: true,
    autoPaused: false,
    target: 'task',
    workspaceId: null,
    workspaceName: null,
    agentId: 'builtin-qa-engineer',
    agentName: null,
    isolation: false,
    autoApprovePlan: false,
    lastRunAt: null,
    lastStatus: null,
    lastError: null,
    consecutiveFailures: 0,
    createdAt: now,
    updatedAt: now,
  });

  ensureSeeded(store);

  const after = store.getBoardRow('board-default')!;
  expect(after.agentIds).toEqual(['builtin-assistant', userCreated.id]);
  expect(after.coordinatorAgentId).toBe('builtin-assistant');
  expect(after.stages[0].agentId).toBeNull();
  if (reviewStageIndex >= 0) expect(after.stages[reviewStageIndex].agentId).toBeNull();
  // 旧内置角色全部彻底删除，不再有「已停用」的遗留行
  expect(store.getAgentRow('builtin-qa-engineer')).toBeNull();
  expect(store.getAgentRow('builtin-architect')).toBeNull();
  expect(store.listAgentRows().map((a) => a.id).sort()).toEqual(['agent-user-custom', 'builtin-assistant']);
  // 用户自建 Agent 不受影响
  expect(store.getAgentRow(userCreated.id)?.enabled).toBe(true);
  // Agent 管理已删除：历史长期 Agent 行保留在库中但只读目录不暴露；旧 agentId 在运行时与展示统一回退总控
  expect(listAgents(store).map((a) => a.id)).toEqual(['builtin-assistant']);
  expect(getAgent(store, userCreated.id).id).toBe('builtin-assistant');
  expect(resolveRuntimeAgent(store, userCreated.id).id).toBe('builtin-assistant');
  expect(resolveRuntimeAgent(store, 'builtin-qa-engineer').id).toBe('builtin-assistant');
  expect(resolveRuntimeAgent(store, null).id).toBe('builtin-assistant');
  expect(isRuntimeDynamicAgent(store, userCreated.id)).toBe(false);
  // 会话与计划改指总控，历史页签不丢名称、回滚旧计划仍可执行
  const session = store.getSessionRow('legacy-session-1')!;
  expect(session.agentId).toBe('builtin-assistant');
  expect(session.agentName).toBe('总控助手');
  expect(store.listPlanSteps('task-legacy')[0].agentId).toBe('builtin-assistant');
  expect(store.listTaskRuns('task-legacy')[0].agentId).toBe('builtin-assistant');
  expect(store.listPlanRevisions('task-legacy')[0].steps[0].agentId).toBe('builtin-assistant');
  expect(store.listUsageBySession('legacy-session-1')[0].agentId).toBe('builtin-assistant');
  expect(store.getMemory('mem-legacy')!.agentId).toBe('builtin-assistant');
  // 定时与夜航清空绑定（执行时回退默认总控）
  expect(store.getScheduleRow('sched-legacy')!.agentId).toBeNull();
  expect(store.getNightJob('job-legacy')!.agentId).toBeNull();
  // 迁移标记落库，重复执行幂等
  expect(store.getSetting('migration_2_9_purge_legacy_roles')).toBeTruthy();
  const before = JSON.stringify([store.listBoardRows(), store.listAgentRows()]);
  ensureSeeded(store);
  expect(JSON.stringify([store.listBoardRows(), store.listAgentRows()])).toBe(before);
  expect(store.getAgentRow('builtin-qa-engineer')).toBeNull();
});

test('parseTaskSubagents：合法定义解析与 name 回退，非法/保留字/过短/重复/超限均产出可读错误', () => {
  const ok = parseTaskSubagents(
    [
      { key: ' db-expert ', name: '数据库架构师', description: ' 模型设计 ', systemPrompt: VALID_PROMPT_A, color: '#AABBCC' },
      { key: 'security', systemPrompt: VALID_PROMPT_B },
    ],
    { name: '独立评审官', systemPrompt: VALID_PROMPT_B }
  );
  expect(ok.errors).toEqual([]);
  expect(ok.subagents).toHaveLength(2);
  expect(ok.subagents[0]).toMatchObject({
    key: 'db-expert',
    name: '数据库架构师',
    description: '模型设计',
    color: '#aabbcc',
  });
  // name 缺省回退 key；非法颜色忽略
  expect(ok.subagents[1]).toMatchObject({ key: 'security', name: 'security' });
  expect(ok.subagents[1].color).toBeUndefined();
  // reviewer 固定 key，name 缺省回退
  expect(ok.reviewer).toMatchObject({ key: REVIEWER_KEY, name: '独立评审官' });
  const reviewerDefault = parseTaskSubagents(undefined, { systemPrompt: VALID_PROMPT_A });
  expect(reviewerDefault.errors).toEqual([]);
  expect(reviewerDefault.reviewer?.key).toBe(REVIEWER_KEY);

  // 非数组
  const notArray = parseTaskSubagents('db-expert', null);
  expect(notArray.subagents).toEqual([]);
  expect(notArray.errors.join('\n')).toContain('subagents 必须是数组');

  // 保留 key、非法 key、过短提示词、非对象、重复 key
  const bad = parseTaskSubagents(
    [
      'not-an-object',
      { key: 'reviewer', systemPrompt: VALID_PROMPT_A },
      { key: '中文', systemPrompt: VALID_PROMPT_A },
      { key: 'short', systemPrompt: '太短' },
      { key: 'dup', systemPrompt: VALID_PROMPT_A },
      { key: 'dup', systemPrompt: VALID_PROMPT_B },
    ],
    { systemPrompt: 'short' }
  );
  expect(bad.subagents.map((s) => s.key)).toEqual(['dup']);
  expect(bad.reviewer).toBeNull();
  const joined = bad.errors.join('\n');
  const reserved = parseTaskSubagents([{ key: 'main', systemPrompt: VALID_PROMPT_A }], null);
  expect(reserved.subagents).toEqual([]);
  expect(reserved.errors.join('\n')).toContain('保留字');
  expect(joined).toContain('缺少合法的 key');
  expect(joined).toContain('至少 20 字符');
  expect(joined).toContain('必须是对象');
  expect(joined).toContain('key 重复：dup');
  expect(joined).toContain('reviewer「reviewer」缺少 systemPrompt');

  // 超过上限：最多 4 个，多余忽略并报错
  const many = Array.from({ length: MAX_TASK_SUBAGENTS + 2 }, (_, i) => ({
    key: `expert-${i}`,
    systemPrompt: VALID_PROMPT_A,
  }));
  const limited = parseTaskSubagents(many, null);
  expect(limited.subagents).toHaveLength(MAX_TASK_SUBAGENTS);
  expect(limited.errors.join('\n')).toContain(`subagents 最多 ${MAX_TASK_SUBAGENTS} 个`);
});

test('normalizeAgentKey：归一化小写/空格/符号并截断，非法返回空串', () => {
  expect(normalizeAgentKey(' DB Expert! ')).toBe('db-expert');
  expect(normalizeAgentKey('--API_Reviewer--')).toBe('api_reviewer');
  expect(normalizeAgentKey('中文专家')).toBe('');
  expect(normalizeAgentKey(123)).toBe('');
  expect(normalizeAgentKey('a'.repeat(60))).toHaveLength(40);
});

test('任务级动态专家：确定性 id、幂等物化、仅在任务内可用、删除任务后自动清理', () => {
  const taskId = 'task-dyn-1';
  store.insertSession(sessionRow(taskId, 'task', 'builtin-assistant', { taskStatus: 'in_progress' }));
  const defs: DynamicAgentDefinition[] = [
    { key: 'db-expert', name: '数据库架构师', description: '模型设计', systemPrompt: VALID_PROMPT_A },
    { key: 'security', name: '安全审计专家', description: '只读审计', systemPrompt: VALID_PROMPT_B },
  ];
  const map1 = materializeTaskSubagents(store, taskId, defs);
  expect(map1.size).toBe(2);
  const dbId = map1.get('db-expert')!;
  expect(dbId).toMatch(/^dyn-task-[0-9a-f]{12}$/);
  // 同一归属 + key 永远得到同一个 id
  const map2 = materializeTaskSubagents(store, taskId, defs);
  expect(map2.get('db-expert')).toBe(dbId);
  expect(listDynamicAgentsForSource(store, taskId)).toHaveLength(2);
  const reviewerId = materializeTaskReviewer(store, taskId, { key: REVIEWER_KEY, name: '独立评审官', description: '', systemPrompt: VALID_PROMPT_B });
  expect(reviewerId).toBe(materializeTaskReviewer(store, taskId, { key: REVIEWER_KEY, name: '独立评审官', description: '', systemPrompt: VALID_PROMPT_B }));
  expect(listDynamicAgentsForSource(store, taskId)).toHaveLength(3);

  const db = getTaskDynamicAgent(store, taskId, 'db-expert')!;
  expect(db).toMatchObject({
    id: dbId,
    name: '数据库架构师',
    origin: 'dynamic',
    sourceTaskId: taskId,
    enabled: true,
    builtin: false,
    modelConfigId: null,
    modelId: null,
  });
  expect(db.systemPrompt).toBe(VALID_PROMPT_A);
  // 其它任务查不到本任务的专家
  expect(getTaskDynamicAgent(store, 'task-other', 'db-expert')).toBeNull();
  // 常规列表不展示动态专家；includeDynamic 才展示
  expect(listAgents(store).some((a) => a.id === dbId)).toBe(false);
  expect(listAgents(store, { includeDynamic: true }).some((a) => a.id === dbId)).toBe(true);
  // 运行时解析：仍有效的动态专家保留原身份；历史长期 Agent（升级用例留下的 agent-user-custom）回退总控
  expect(resolveRuntimeAgent(store, dbId).id).toBe(dbId);
  expect(isRuntimeDynamicAgent(store, dbId)).toBe(true);
  expect(resolveRuntimeAgent(store, 'agent-user-custom').id).toBe('builtin-assistant');
  // 任务可用性：本任务的动态专家与看板成员可用，其它任务的动态专家不可用
  const board = store.getBoardRow('board-default')!;
  expect(isAgentAvailableForTask(store, board, taskId, dbId)).toBe(true);
  expect(isAgentAvailableForTask(store, board, 'task-other', dbId)).toBe(false);
  expect(isAgentAvailableForTask(store, board, taskId, 'builtin-assistant')).toBe(true);
  expect(isAgentAvailableForTask(store, board, taskId, 'missing-agent')).toBe(false);

  // 删除任务会话 → 任务级动态专家一并清理（用户自建/总控不受影响）
  store.deleteSession(taskId);
  expect(listDynamicAgentsForSource(store, taskId)).toEqual([]);
  expect(store.getAgentRow('builtin-assistant')).toBeTruthy();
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
  expect(listDynamicAgentsForSource(store, `session:${sessionId}`)).toHaveLength(2);
  expect(getSessionDynamicAgent(store, sessionId, 'missing')).toBeNull();
  // 另一个会话的同名专家互不影响
  store.insertSession(sessionRow('session-dyn-2', 'chat', 'builtin-assistant'));
  const b = materializeSessionDelegationAgent(store, 'session-dyn-2', { label: '代码考古专家', systemPrompt: VALID_PROMPT_A });
  expect(b.id).not.toBe(a1.id);

  store.deleteSession(sessionId);
  expect(listDynamicAgentsForSource(store, `session:${sessionId}`)).toEqual([]);
  expect(listDynamicAgentsForSource(store, 'session:session-dyn-2')).toHaveLength(1);
  store.deleteSession('session-dyn-2');
  expect(listDynamicAgentsForSource(store, 'session:session-dyn-2')).toEqual([]);
});

test('任务内专家复用解析与物化：省略 systemPrompt 按名称/key 复用、已有 reviewer 复用、key 冲突不同定义后缀新建不覆盖', () => {
  const taskId = 'task-reuse-1';
  store.insertSession(sessionRow(taskId, 'task', 'builtin-assistant', { taskStatus: 'in_progress' }));
  const first = materializeTaskSubagents(store, taskId, [
    { key: 'db-expert', name: '数据库架构师', description: '模型设计', systemPrompt: VALID_PROMPT_A },
  ]);
  const firstId = first.get('db-expert')!;
  const reviewerId = materializeTaskReviewer(store, taskId, {
    key: REVIEWER_KEY,
    name: '独立评审官',
    description: '只读验收',
    systemPrompt: VALID_PROMPT_B,
  });
  expect(getTaskReviewerDynamicAgent(store, taskId)?.id).toBe(reviewerId);
  expect(isTaskReviewerDynamicAgent(store.getAgentRow(reviewerId), taskId)).toBe(true);
  expect(resolveTaskReviewerAgentId(store, taskId, {
    key: REVIEWER_KEY,
    name: '独立评审官',
    description: '',
    systemPrompt: VALID_PROMPT_B,
  })).toBe(reviewerId);

  // 省略 systemPrompt：按 key/name 复用已有专家；reviewer 省略时复用已有 reviewer
  const existing = listDynamicAgentsForSource(store, taskId);
  const parsed = parseTaskSubagents([{ key: 'db-expert', name: '数据库架构师' }], null, { taskId, existing });
  expect(parsed.errors).toEqual([]);
  expect(parsed.subagents).toHaveLength(1);
  expect(parsed.subagents[0]).toMatchObject({
    key: 'db-expert',
    name: '数据库架构师',
    systemPrompt: VALID_PROMPT_A,
  });
  expect(parsed.reviewer).toMatchObject({
    key: REVIEWER_KEY,
    name: '独立评审官',
    systemPrompt: VALID_PROMPT_B,
  });
  // 只写 name 省略 key 与 systemPrompt 也能按名称复用并还原 key
  const byName = parseTaskSubagents([{ name: '数据库架构师' }], null, { taskId, existing });
  expect(byName.errors).toEqual([]);
  expect(byName.subagents[0].key).toBe('db-expert');
  // 省略 systemPrompt 但没有同名/同 key 专家时仍报错，不会凭空创建空提示词专家
  const missing = parseTaskSubagents([{ key: 'new-one', name: '不存在的专家' }], null, { taskId, existing });
  expect(missing.subagents).toEqual([]);
  expect(missing.errors.join('\n')).toContain('缺少 systemPrompt');
  // 已有上下文缺失时（不传 existing）仍按原规则报错
  const noContext = parseTaskSubagents([{ key: 'db-expert', name: '数据库架构师' }], null);
  expect(noContext.subagents).toEqual([]);
  expect(noContext.errors.join('\n')).toContain('缺少 systemPrompt');

  // 物化复用：同名+同提示词不新增行，id 保持不变
  const map2 = materializeTaskSubagents(store, taskId, parsed.subagents);
  expect(map2.get('db-expert')).toBe(firstId);
  expect(listDynamicAgentsForSource(store, taskId)).toHaveLength(2);
  expect(materializeTaskReviewer(store, taskId, parsed.reviewer!)).toBe(reviewerId);
  expect(listDynamicAgentsForSource(store, taskId)).toHaveLength(2);

  // key 冲突且定义不同：确定性后缀新建，不覆盖旧专家
  const changed = { key: 'db-expert', name: '数据库架构师', description: '新模型设计', systemPrompt: VALID_PROMPT_B };
  const newId = resolveTaskSubagentAgentId(store, taskId, changed);
  expect(newId).not.toBe(firstId);
  expect(newId).toBe(resolveTaskSubagentAgentId(store, taskId, changed));
  const map3 = materializeTaskSubagents(store, taskId, [changed]);
  expect(map3.get('db-expert')).toBe(newId);
  expect(store.getAgentRow(firstId)!.systemPrompt).toBe(VALID_PROMPT_A);
  expect(store.getAgentRow(newId)!.systemPrompt).toBe(VALID_PROMPT_B);
  expect(listDynamicAgentsForSource(store, taskId)).toHaveLength(3);
  // 重复物化相同新定义：复用后缀专家，不再增加行
  expect(materializeTaskSubagents(store, taskId, [changed]).get('db-expert')).toBe(newId);
  expect(listDynamicAgentsForSource(store, taskId)).toHaveLength(3);

  // 任务删除级联清理任务内专家
  store.deleteSession(taskId);
  expect(listDynamicAgentsForSource(store, taskId)).toEqual([]);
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
  expect(listDynamicAgentsForSource(store, taskId)).toHaveLength(1);

  // 不同提示词：新建任务级专家，不覆盖已有专家
  const another = materializeTaskDelegationAgent(store, taskId, { label: '任务考古专家', systemPrompt: VALID_PROMPT_B });
  expect(another.id).not.toBe(first.id);
  expect(another.sourceTaskId).toBe(taskId);
  expect(listDynamicAgentsForSource(store, taskId)).toHaveLength(2);
  expect(store.getAgentRow(first.id)!.systemPrompt).toBe(VALID_PROMPT_A);
  expect(another.id).toMatch(/^dyn-task-[0-9a-f]{12}$/);

  // 另一个任务不共享本任务专家
  const other = materializeTaskDelegationAgent(store, otherTaskId, { label: '任务考古专家', systemPrompt: VALID_PROMPT_A });
  expect(other.id).not.toBe(first.id);
  expect(other.sourceTaskId).toBe(otherTaskId);
  expect(listDynamicAgentsForSource(store, taskId)).toHaveLength(2);
  expect(listDynamicAgentsForSource(store, otherTaskId)).toHaveLength(1);
  // 常规 Agent 列表不展示任务级临时专家
  expect(listAgents(store).some((a) => a.id === first.id)).toBe(false);

  store.deleteSession(taskId);
  expect(listDynamicAgentsForSource(store, taskId)).toEqual([]);
  expect(listDynamicAgentsForSource(store, otherTaskId)).toHaveLength(1);
  store.deleteSession(otherTaskId);
  expect(listDynamicAgentsForSource(store, otherTaskId)).toEqual([]);
});
