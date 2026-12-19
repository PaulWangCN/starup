import { v4 as uuid } from 'uuid';
import { WebStore } from './store';
import { BadRequestError, ConflictError, Agent, NotFoundError } from './types';
import { listSkills } from './skills';

function stringList(v: unknown, field: string): string[] {
  if (!Array.isArray(v)) throw new BadRequestError(`${field} 必须是字符串数组`);
  const out: string[] = [];
  for (const item of v) {
    if (typeof item !== 'string') throw new BadRequestError(`${field} 必须是字符串数组`);
    const s = item.trim();
    if (s && !out.includes(s)) out.push(s);
  }
  return out;
}

function agentView(store: WebStore, a: Agent): Agent {
  const sessionCount = store.countSessionsByAgent(a.id);
  return { ...a, sessionCount, referenced: sessionCount > 0 };
}

export function listAgents(store: WebStore): Agent[] {
  return store.listAgentRows().map((a) => agentView(store, a));
}

export function getAgent(store: WebStore, id: string): Agent {
  const a = store.getAgentRow(id);
  if (!a) throw new NotFoundError('Agent 不存在');
  return agentView(store, a);
}

export function buildAgentRow(store: WebStore, body: any, existing?: Agent): Agent {
  const name = typeof body?.name === 'string' ? body.name.trim() : existing?.name ?? '';
  if (!name) throw new BadRequestError('请填写 Agent 名称');
  if (name.length > 60) throw new BadRequestError('Agent 名称最多 60 字符');
  const description = body?.description !== undefined ? String(body.description ?? '').trim() : existing?.description ?? '';
  const icon = body?.icon !== undefined ? String(body.icon ?? '').trim() || '🤖' : existing?.icon ?? '🤖';
  const color = body?.color !== undefined ? String(body.color ?? '').trim() || '#6366f1' : existing?.color || '#6366f1';
  const systemPrompt = body?.systemPrompt !== undefined ? String(body.systemPrompt ?? '') : existing?.systemPrompt ?? '';
  const enabled = typeof body?.enabled === 'boolean' ? body.enabled : existing?.enabled ?? true;

  let modelConfigId: string | null = existing?.modelConfigId ?? null;
  let modelId: string | null = existing?.modelId ?? null;
  if (body?.modelConfigId !== undefined) {
    modelConfigId = body.modelConfigId === null || body.modelConfigId === '' ? null : String(body.modelConfigId);
    if (modelConfigId === null) {
      modelId = null;
    } else if (body?.modelId !== undefined) {
      modelId = body.modelId === null || body.modelId === '' ? null : String(body.modelId).trim();
    } else if (existing?.modelConfigId !== modelConfigId) {
      modelId = null;
    }
  }
  if (body?.modelId !== undefined && modelConfigId !== null) {
    modelId = body.modelId === null || body.modelId === '' ? null : String(body.modelId).trim();
  }
  if (modelConfigId !== null) {
    const provider = store.getProviderRecord(modelConfigId);
    if (!provider) throw new BadRequestError('指定的模型配置不存在');
    if (!modelId) throw new BadRequestError('指定模型配置时，必须同时填写模型 ID');
  } else {
    modelId = null;
  }

  // Agent.skillIds 只保存“私有 Skill”的勾选；公共 Skill 由生效逻辑动态下发，不落库到 Agent。
  const allSkills = listSkills(store);
  const currentSkills = new Set(allSkills.map((s) => s.id));
  const publicSkillIds = new Set(allSkills.filter((s) => s.scope === 'public').map((s) => s.id));
  const normalSkillIds = new Set(allSkills.filter((s) => s.scope !== 'public').map((s) => s.id));
  let skillIds: string[];
  if (body?.skillIds !== undefined) {
    skillIds = stringList(body.skillIds, 'skillIds');
    const unknown = skillIds.filter((id) => !currentSkills.has(id));
    if (unknown.length > 0) throw new BadRequestError(`skill 不存在：${unknown.join('、')}`);
    const publicPicked = skillIds.filter((id) => publicSkillIds.has(id));
    if (publicPicked.length > 0) {
      throw new BadRequestError(`公共 Skill 会自动下发到所有 Agent，无需勾选：${publicPicked.join('、')}`);
    }
  } else if (existing) {
    // 清理历史遗留或已删除/已转为公共的引用
    skillIds = existing.skillIds.filter((id) => normalSkillIds.has(id));
  } else {
    // 新建 agent 默认勾选全局已启用的私有 skills；公共 skills 会自动下发
    skillIds = allSkills.filter((s) => s.enabled && s.scope !== 'public').map((s) => s.id);
  }

  const currentMcps = new Set(store.listMcpRows().map((m) => m.id));
  let mcpServerIds: string[];
  if (body?.mcpServerIds !== undefined) {
    mcpServerIds = stringList(body.mcpServerIds, 'mcpServerIds');
    const unknown = mcpServerIds.filter((id) => !currentMcps.has(id));
    if (unknown.length > 0) throw new BadRequestError(`MCP 服务不存在：${unknown.join('、')}`);
  } else {
    mcpServerIds = existing?.mcpServerIds ?? [];
  }

  const now = Date.now();
  return {
    id: existing?.id ?? uuid(),
    name,
    description,
    icon,
    color,
    systemPrompt,
    modelConfigId,
    modelId,
    enabled,
    skillIds,
    mcpServerIds,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  };
}

export function createAgent(store: WebStore, body: any): Agent {
  const row = buildAgentRow(store, body);
  store.insertAgent(row);
  return getAgent(store, row.id);
}

export function updateAgent(store: WebStore, id: string, body: any): Agent {
  const existing = store.getAgentRow(id);
  if (!existing) throw new NotFoundError('Agent 不存在');
  // 只更新传入字段：buildAgentRow 已按 body 缺省回退到 existing
  const row = buildAgentRow(store, body ?? {}, existing);
  store.updateAgent(row);
  return getAgent(store, id);
}

export function deleteAgent(store: WebStore, id: string): { ok: true } {
  const existing = store.getAgentRow(id);
  if (!existing) throw new NotFoundError('Agent 不存在');
  const count = store.countSessionsByAgent(id);
  if (count > 0) {
    throw new ConflictError(`该 Agent 正被 ${count} 个会话引用，不能删除；可以改为停用，或先删除相关会话/任务。`);
  }
  store.deleteAgent(id);
  return { ok: true };
}

/** MCP 被删除时，把各 agent 的 mcpServerIds 中的引用摘掉，避免悬空 ID。 */
export function detachMcpFromAgents(store: WebStore, mcpId: string): void {
  for (const a of store.listAgentRows()) {
    if (a.mcpServerIds.includes(mcpId)) {
      store.updateAgent({ ...a, mcpServerIds: a.mcpServerIds.filter((x) => x !== mcpId), updatedAt: Date.now() });
    }
  }
}
