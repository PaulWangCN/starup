import { WebStore } from './store';
import { Agent, AgentRoleTemplate, NotFoundError } from './types';
import { listSkills } from './skills';
import {
  BUILTIN_ROLE_TEMPLATES,
  COORDINATOR_AGENT_ID,
  COORDINATOR_ROLE_KEY,
  coordinatorTemplate,
} from './roles';

/**
 * Agent 只读视图（约定式，删除 Agent 管理后）：
 * - 系统唯一常驻成员是内置只读的总控助手 builtin-assistant：名称/描述/图标/提示词永远来自 roles.ts，
 *   忽略库中的旧编辑与模型绑定；技能与 MCP 直接取全局启用项。
 * - 其余 Agent 只由总控按任务/会话动态生成（origin='dynamic'），默认不出现在列表里，
 *   需要时传 `{ includeDynamic: true }`。
 * - 历史遗留的用户自建 Agent 行保留在库中不物理删除，但不再对外暴露；旧 agentId 在运行时与展示统一回退总控。
 */
function agentView(store: WebStore, a: Agent): Agent {
  const sessionCount = store.countSessionsByAgent(a.id);
  const boardRef = store
    .listBoardRows()
    .some(
      (b) =>
        b.agentIds.includes(a.id) ||
        b.coordinatorAgentId === a.id ||
        b.stages.some((s) => s.agentId === a.id)
    );
  return { ...a, sessionCount, referenced: sessionCount > 0 || boardRef || a.builtin };
}

/** 总控的基础身份（只读模板，不触碰数据库/技能扫描）；模型留空，技能与 MCP 由调用方按全局启用项补齐或运行时直接取用。 */
function coordinatorIdentity(): Agent {
  const tpl = coordinatorTemplate();
  return {
    id: COORDINATOR_AGENT_ID,
    name: tpl.name,
    description: tpl.description,
    icon: tpl.icon,
    color: tpl.color,
    systemPrompt: tpl.systemPrompt,
    modelConfigId: null,
    modelId: null,
    enabled: true,
    skillIds: [],
    mcpServerIds: [],
    builtin: true,
    roleKey: COORDINATOR_ROLE_KEY,
    origin: 'builtin',
    sourceTaskId: null,
    createdAt: 0,
    updatedAt: 0,
  };
}

/**
 * 总控助手的只读视图：人设永远以 roles.ts 为准，模型留空（走会话覆盖 > 全局默认），
 * skillIds / mcpServerIds 返回当前全局启用项（供只读 API 展示）。
 */
export function coordinatorAgentView(store: WebStore): Agent {
  const base = coordinatorIdentity();
  const row = store.getAgentRow(COORDINATOR_AGENT_ID);
  const skillIds = listSkills(store)
    .filter((s) => s.enabled && s.effective)
    .map((s) => s.id);
  const mcpServerIds = store
    .listMcpRows()
    .filter((m) => m.enabled)
    .map((m) => m.id);
  return {
    ...base,
    skillIds,
    mcpServerIds,
    createdAt: row?.createdAt ?? 0,
    updatedAt: row?.updatedAt ?? 0,
    sessionCount: store.countSessionsByAgent(COORDINATOR_AGENT_ID),
    referenced: true,
  };
}

/** 只读列表：总控助手 +（可选）动态专家。历史遗留 Agent 行不再返回，也不会被物理删除。 */
export function listAgents(store: WebStore, opts: { includeDynamic?: boolean } = {}): Agent[] {
  const coordinator = coordinatorAgentView(store);
  if (!opts.includeDynamic) return [coordinator];
  const dynamic = store
    .listAgentRows()
    .filter((a) => a.origin === 'dynamic')
    .map((a) => agentView(store, a));
  return [coordinator, ...dynamic];
}

/** 只读获取：总控、动态专家可读；历史静态 Agent 的 id 回退总控；其余视为不存在。 */
export function getAgent(store: WebStore, id: string): Agent {
  const key = typeof id === 'string' ? id.trim() : '';
  if (key === COORDINATOR_AGENT_ID) return coordinatorAgentView(store);
  const row = key ? store.getAgentRow(key) : null;
  if (!row) throw new NotFoundError('Agent 不存在');
  if (row.origin === 'dynamic') return agentView(store, row);
  return coordinatorAgentView(store);
}

/**
 * 运行时解析执行 Agent：
 * - 仍是有效的动态专家（origin='dynamic' 且启用）→ 保留该专家；
 * - 其余任何 id（总控自身、旧内置角色、已下线的用户自建 Agent、空值）→ 统一回退总控助手。
 * 返回的总控身份是只读模板：模型由会话覆盖 > 全局默认解析，技能/MCP 由工具集按全局启用项注入。
 */
export function resolveRuntimeAgent(store: WebStore, agentId: string | null | undefined): Agent {
  const id = typeof agentId === 'string' ? agentId.trim() : '';
  if (id && id !== COORDINATOR_AGENT_ID) {
    const row = store.getAgentRow(id);
    if (row && row.origin === 'dynamic' && row.enabled) return row;
  }
  return coordinatorIdentity();
}

/** 该 id 是否指向仍有效的动态专家（历史旧 agentId 判断展示时回退总控）。 */
export function isRuntimeDynamicAgent(store: WebStore, agentId: string | null | undefined): boolean {
  const id = typeof agentId === 'string' ? agentId.trim() : '';
  if (!id) return false;
  const row = store.getAgentRow(id);
  return !!row && row.origin === 'dynamic' && row.enabled;
}

/** 展示用 Agent 解析：动态专家保留原身份，其余统一显示为总控助手。 */
export function displayAgentFor(store: WebStore, agentId: string | null | undefined): Agent {
  return resolveRuntimeAgent(store, agentId);
}

/** 只读模板（保留导出供只读工具/文档使用；不再提供可写的模板路由）。 */
export function listAgentTemplates(): AgentRoleTemplate[] {
  return BUILTIN_ROLE_TEMPLATES.map((t) => ({ ...t, suggestedSkillIds: [...(t.suggestedSkillIds ?? [])] }));
}

/** MCP 被删除时，把各 agent 的 mcpServerIds 中的引用摘掉，避免悬空 ID。 */
export function detachMcpFromAgents(store: WebStore, mcpId: string): void {
  for (const a of store.listAgentRows()) {
    if (a.mcpServerIds.includes(mcpId)) {
      store.updateAgent({ ...a, mcpServerIds: a.mcpServerIds.filter((x) => x !== mcpId), updatedAt: Date.now() });
    }
  }
}
