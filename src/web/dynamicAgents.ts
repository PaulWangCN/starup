import { createHash } from 'node:crypto';
import type { Agent, Board } from './types';
import type { WebStore } from './store';

/**
 * 动态专家（约定式 Agent 的核心）：
 * - 系统不再预置一堆角色模板，只保留总控助手；
 * - 主控在任务规划里用 `subagents` / `reviewer` 内联定义本次任务需要的专家；
 * - 主控在普通对话或任务步骤里可用 `delegate_task.systemPrompt` 临时定义只读子代理；
 * - 动态 Agent 落库后 origin='dynamic'、sourceTaskId 指向归属（任务 id 或 `session:<会话 id>`），
 *   id 由归属 + key 确定性推导，任务/会话删除时自动清理，不出现在常规 Agent 列表里。
 */

export const MAX_TASK_SUBAGENTS = 4;
export const DYNAMIC_ROLE_MAX_SYSTEM_PROMPT = 6000;
export const DYNAMIC_ROLE_MIN_SYSTEM_PROMPT = 20;
export const DYNAMIC_ROLE_MAX_NAME = 40;
export const DYNAMIC_ROLE_MAX_DESCRIPTION = 240;
export const REVIEWER_KEY = 'reviewer';

const RESERVED_KEYS = new Set(['main', 'coordinator', 'assistant', 'self', 'reviewer', 'leader', '总控', '主控']);
const PALETTE = ['#2c5f63', '#3f7a83', '#6b8e5a', '#a37b4f', '#8a6f9e', '#b06a5a'];

export interface DynamicAgentDefinition {
  key: string;
  name: string;
  description: string;
  systemPrompt: string;
  icon?: string;
  color?: string;
}

export interface ParsedTaskSubagents {
  subagents: DynamicAgentDefinition[];
  reviewer: DynamicAgentDefinition | null;
  errors: string[];
}

export interface MaterializeDynamicAgentInput {
  scope: 'task' | 'session';
  /** 归属 id：任务 id，或会话 id（scope='session' 时）。 */
  sourceId: string;
  key: string;
  name: string;
  description?: string;
  systemPrompt: string;
  icon?: string;
  color?: string;
}

function clip(value: unknown, max: number): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

function hashOf(...parts: string[]): string {
  return createHash('sha1').update(parts.join('|')).digest('hex').slice(0, 12);
}

function hexColor(value: unknown): string | null {
  return typeof value === 'string' && /^#[0-9a-fA-F]{6}$/.test(value.trim()) ? value.trim().toLowerCase() : null;
}

/** 把模型随手写的 key 归一为小写字母/数字/-/_；不合法返回空串。 */
export function normalizeAgentKey(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '-')
    .replace(/[^a-z0-9_-]/g, '')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return /^[a-z0-9][a-z0-9_-]{0,39}$/.test(cleaned) ? cleaned : '';
}

export function isReservedAgentKey(key: string): boolean {
  return RESERVED_KEYS.has(key);
}

/** 确定性推导动态 Agent 的 id；同一归属 + key 永远得到同一个 id（可幂等重建）。 */
export function dynamicAgentId(scope: 'task' | 'session', sourceId: string, key: string): string {
  return `dyn-${scope}-${hashOf(scope, sourceId, key)}`;
}

function parseDefinition(
  raw: unknown,
  fixedKey: string | null,
  errors: string[],
  label: string
): DynamicAgentDefinition | null {
  if (!raw || typeof raw !== 'object') {
    errors.push(`${label} 必须是对象`);
    return null;
  }
  const obj = raw as Record<string, unknown>;
  const key = fixedKey ?? normalizeAgentKey(obj.key);
  if (!key) {
    errors.push(`${label} 缺少合法的 key（小写字母/数字/-/_，1-40 字符）`);
    return null;
  }
  if (!fixedKey && isReservedAgentKey(key)) {
    errors.push(`${label} 的 key「${key}」是保留字；主控自己完成请直接使用 agentKey:"main"`);
    return null;
  }
  const systemPrompt = clip(obj.systemPrompt, DYNAMIC_ROLE_MAX_SYSTEM_PROMPT);
  if (systemPrompt.length < DYNAMIC_ROLE_MIN_SYSTEM_PROMPT) {
    errors.push(`${label}「${key}」缺少 systemPrompt（至少 ${DYNAMIC_ROLE_MIN_SYSTEM_PROMPT} 字符，写清专长、职责与输出要求）`);
    return null;
  }
  const name = clip(obj.name, DYNAMIC_ROLE_MAX_NAME) || key;
  const description = clip(obj.description, DYNAMIC_ROLE_MAX_DESCRIPTION);
  return {
    key,
    name,
    description,
    systemPrompt,
    icon: clip(obj.icon, 8) || undefined,
    color: hexColor(obj.color) ?? undefined,
  };
}

/**
 * 解析 submit_plan 里的内联专家定义。容错：非法条目写入 errors 并跳过，
 * 调用方决定是整单拒绝还是退回主控/给出提示；不会抛异常。
 */
export function parseTaskSubagents(rawSubagents: unknown, rawReviewer: unknown): ParsedTaskSubagents {
  const errors: string[] = [];
  const subagents: DynamicAgentDefinition[] = [];
  if (rawSubagents !== undefined && rawSubagents !== null) {
    if (!Array.isArray(rawSubagents)) {
      errors.push('subagents 必须是数组');
    } else {
      const seen = new Set<string>();
      rawSubagents.slice(0, MAX_TASK_SUBAGENTS + 2).forEach((item, index) => {
        if (subagents.length >= MAX_TASK_SUBAGENTS) {
          errors.push(`subagents 最多 ${MAX_TASK_SUBAGENTS} 个，多余的定义已忽略`);
          return;
        }
        const def = parseDefinition(item, null, errors, `subagents[${index}]`);
        if (!def) return;
        if (seen.has(def.key)) {
          errors.push(`subagents 的 key 重复：${def.key}（已忽略后者）`);
          return;
        }
        seen.add(def.key);
        subagents.push(def);
      });
    }
  }
  let reviewer: DynamicAgentDefinition | null = null;
  if (rawReviewer !== undefined && rawReviewer !== null) {
    reviewer = parseDefinition(rawReviewer, REVIEWER_KEY, errors, 'reviewer');
  }
  return { subagents, reviewer, errors };
}

/** 创建或更新一个动态 Agent；sourceTaskId 由 scope/sourceId 统一生成。 */
export function materializeDynamicAgent(store: WebStore, input: MaterializeDynamicAgentInput): Agent {
  const key = input.key;
  const id = dynamicAgentId(input.scope, input.sourceId, key);
  const existing = store.getAgentRow(id);
  const sourceTaskId = input.scope === 'task' ? input.sourceId : `session:${input.sourceId}`;
  const fallbackColor = PALETTE[parseInt(hashOf(id).slice(0, 2), 16) % PALETTE.length];
  const row: Agent = {
    id,
    name: clip(input.name, DYNAMIC_ROLE_MAX_NAME) || clip(key, DYNAMIC_ROLE_MAX_NAME) || '专家',
    description: clip(input.description ?? '', DYNAMIC_ROLE_MAX_DESCRIPTION),
    icon: clip(input.icon, 8) || '✦',
    color: hexColor(input.color) ?? fallbackColor,
    systemPrompt: clip(input.systemPrompt, DYNAMIC_ROLE_MAX_SYSTEM_PROMPT),
    modelConfigId: null,
    modelId: null,
    enabled: true,
    skillIds: [],
    mcpServerIds: [],
    builtin: false,
    roleKey: null,
    origin: 'dynamic',
    sourceTaskId,
    createdAt: existing?.createdAt ?? Date.now(),
    updatedAt: Date.now(),
  };
  if (existing) store.updateAgent(row);
  else store.insertAgent(row);
  return row;
}

/** 任务级动态专家：归属 sourceTaskId === taskId。 */
export function getTaskDynamicAgent(store: WebStore, taskId: string, key: string): Agent | null {
  const agent = store.getAgentRow(dynamicAgentId('task', taskId, key));
  if (!agent) return null;
  if (agent.origin !== 'dynamic' || agent.sourceTaskId !== taskId) return null;
  return agent;
}

/** 会话级动态专家（对话里用 delegate_task.systemPrompt 临时生成的只读子代理）。 */
export function getSessionDynamicAgent(store: WebStore, sessionId: string, key: string): Agent | null {
  const agent = store.getAgentRow(dynamicAgentId('session', sessionId, key));
  if (!agent) return null;
  if (agent.origin !== 'dynamic' || agent.sourceTaskId !== `session:${sessionId}`) return null;
  return agent;
}

export function isTaskDynamicAgent(agent: Agent | null | undefined, taskId: string): boolean {
  return !!agent && agent.origin === 'dynamic' && agent.sourceTaskId === taskId;
}

export function isSessionDynamicAgent(agent: Agent | null | undefined, sessionId: string): boolean {
  return !!agent && agent.origin === 'dynamic' && agent.sourceTaskId === `session:${sessionId}`;
}

/** 某个任务可用的 Agent：看板显式成员，或主控为本任务动态生成的专家（启用状态）。 */
export function isAgentAvailableForTask(
  store: WebStore,
  board: Board,
  taskId: string,
  agentId: string
): boolean {
  const agent = store.getAgentRow(agentId);
  if (!agent || !agent.enabled) return false;
  if (isTaskDynamicAgent(agent, taskId)) return true;
  return board.agentIds.includes(agentId);
}

/** 为任务物化 submit_plan 的内联专家，返回 key -> agentId 映射。 */
export function materializeTaskSubagents(
  store: WebStore,
  taskId: string,
  defs: DynamicAgentDefinition[]
): Map<string, string> {
  const map = new Map<string, string>();
  for (const def of defs) {
    const agent = materializeDynamicAgent(store, {
      scope: 'task',
      sourceId: taskId,
      key: def.key,
      name: def.name,
      description: def.description,
      systemPrompt: def.systemPrompt,
      icon: def.icon,
      color: def.color,
    });
    map.set(def.key, agent.id);
  }
  return map;
}

/** 为任务物化评审专家；返回 agentId。 */
export function materializeTaskReviewer(store: WebStore, taskId: string, def: DynamicAgentDefinition): string {
  return materializeDynamicAgent(store, {
    scope: 'task',
    sourceId: taskId,
    key: REVIEWER_KEY,
    name: def.name || '评审专家',
    description: def.description,
    systemPrompt: def.systemPrompt,
    icon: def.icon,
    color: def.color,
  }).id;
}

/**
 * 普通对话 / 步骤里的临时只读专家：主控通过 delegate_task.systemPrompt 现场给提示词，
 * key 由 label + systemPrompt 摘要派生（同提示词复用、不同专家互不覆盖），会话删除时自动清理。
 */
export function materializeSessionDelegationAgent(
  store: WebStore,
  sessionId: string,
  input: { label: string; systemPrompt: string }
): Agent {
  const base = normalizeAgentKey(input.label) || 'expert';
  const key = `delegate-${base}`.slice(0, 30).replace(/-+$/g, '') + `-${hashOf(input.label, input.systemPrompt).slice(0, 4)}`;
  return materializeDynamicAgent(store, {
    scope: 'session',
    sourceId: sessionId,
    key,
    name: input.label || '临时专家',
    description: '主控在对话中按需生成的临时只读专家（只读检索 / 核对证据）',
    systemPrompt: input.systemPrompt,
    icon: '✦',
  });
}

/**
 * 任务级临时只读专家：主控在任务对话 / 步骤 / 评审会话里通过 delegate_task.systemPrompt 现场定义。
 * - 任务内复用：先在本任务已有动态专家（含计划阶段内联定义的专家）里找同提示词，找到即复用（同标签优先）；
 *   同提示词不会重复创建，也不按会话重复创建；
 * - 定义不同（提示词不同）才新建：key 由 label + 提示词摘要确定性推导，冲突时追加确定性递增后缀，绝不覆盖旧专家；
 * - 归属 sourceTaskId === taskId，任务删除时随任务一并清理。
 * 普通对话（无任务归属）仍走 materializeSessionDelegationAgent 的会话级物化。
 */
export function materializeTaskDelegationAgent(
  store: WebStore,
  taskId: string,
  input: { label: string; systemPrompt: string }
): Agent {
  const label = clip(input.label, DYNAMIC_ROLE_MAX_NAME) || '临时专家';
  const systemPrompt = clip(input.systemPrompt, DYNAMIC_ROLE_MAX_SYSTEM_PROMPT);
  const existing = listDynamicAgentsForSource(store, taskId)
    .filter((a) => a.origin === 'dynamic')
    .sort((a, b) => a.createdAt - b.createdAt);
  // 1) 同提示词优先复用：先找同名/同标签的专家，再退回最早创建的已有专家（含计划定义的专家）。
  const samePrompt = existing.filter((a) => a.systemPrompt === systemPrompt);
  if (samePrompt.length > 0) {
    return samePrompt.find((a) => a.name === label) ?? samePrompt[0];
  }
  // 2) 不能复用才新建：按 label + 提示词摘要推导确定性 key；同 key 已被不同定义占用时递增后缀，不覆盖旧专家。
  const base = (normalizeAgentKey(input.label) || 'expert').slice(0, 20).replace(/-+$/g, '') || 'expert';
  const suffix = hashOf(label, systemPrompt).slice(0, 8);
  const baseKey = `delegate-${base}`.slice(0, 30).replace(/-+$/g, '');
  let attempt = 1;
  let key = `${baseKey}-${suffix}`.slice(0, 40);
  for (;;) {
    const occupied = store.getAgentRow(dynamicAgentId('task', taskId, key));
    if (!occupied) break;
    if (occupied.origin === 'dynamic' && occupied.sourceTaskId === taskId && occupied.systemPrompt === systemPrompt) {
      return occupied;
    }
    attempt += 1;
    key = `${baseKey}-${suffix}-${attempt}`.slice(0, 40);
  }
  return materializeDynamicAgent(store, {
    scope: 'task',
    sourceId: taskId,
    key,
    name: label,
    description: '主控在任务中按需生成的临时只读专家（只读检索 / 核对证据；同提示词优先复用）',
    systemPrompt,
    icon: '✦',
  });
}

/** 某个归属下当前存在的动态 Agent（按创建顺序）。 */
export function listDynamicAgentsForSource(store: WebStore, sourceTaskId: string): Agent[] {
  return store.listAgentRows().filter((a) => a.origin === 'dynamic' && a.sourceTaskId === sourceTaskId);
}
