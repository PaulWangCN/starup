import type { WebStore } from './store';
import {
  COORDINATOR_AGENT_ID,
  COORDINATOR_ROLE_KEY,
  builtinAgentId,
  BUILTIN_ROLE_TEMPLATES,
  LEGACY_BUILTIN_AGENT_IDS,
} from './roles';
import { ensureDefaultBoard } from './boards';
import { ensureDefaultWorkspace } from './workspaces';
import type { Agent } from './types';

/** 2.9：旧内置角色不再“停用保留”，而是彻底删除并把所有引用改指总控助手。 */
const LEGACY_PURGE_KEY = 'migration_2_9_purge_legacy_roles';

/**
 * 确保系统内置 Agent（仅总控助手）存在，并且每次启动都用 roles.ts 的人设覆盖库中记录：
 * 总控是只读的内置成员，库里历史遗留的编辑（名称/描述/图标/提示词）、模型绑定、私有技能/MCP 勾选都不再生效。
 * 技能与 MCP 在运行时直接取全局启用项，因此这里把旧勾选清空。
 */
export function seedBuiltinAgents(store: WebStore): void {
  const now = Date.now();
  BUILTIN_ROLE_TEMPLATES.forEach((tpl, index) => {
    const id = builtinAgentId(tpl.key);
    const existing = store.getAgentRow(id);
    if (!existing) {
      const agent: Agent = {
        id,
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
        roleKey: tpl.key,
        origin: 'builtin',
        sourceTaskId: null,
        createdAt: now + index,
        updatedAt: now + index,
      };
      store.insertAgent(agent);
      return;
    }
    const normalized: Agent = {
      ...existing,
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
      roleKey: tpl.key,
      origin: 'builtin',
      sourceTaskId: null,
    };
    if (JSON.stringify(normalized) !== JSON.stringify(existing)) {
      store.updateAgent({ ...normalized, updatedAt: now + index });
    }
  });
}

/**
 * 一次性升级（2.9 彻底删除旧内置角色）：
 * - 旧版预置的 8 个内置角色（产品/架构/前端/后端/测试/安全/文档/运维）以及任何非总控的内置 Agent 全部删除；
 * - 从所有看板的成员池、阶段默认人选、总控里摘除这些旧内置角色（用户自建 Agent 保留）；
 * - 会话、计划步骤、任务运行、用量归因、记忆、定时/夜航计划里的引用改指总控助手或清空，不留悬空引用；
 * - 计划历史快照里的 agentId 一并改写，回滚旧版本仍可执行。
 */
export function purgeLegacyBuiltinAgents(store: WebStore): void {
  if (store.getSetting(LEGACY_PURGE_KEY)) return;
  const legacy = new Set(LEGACY_BUILTIN_AGENT_IDS);
  for (const agent of store.listAgentRows()) {
    if (agent.builtin && agent.id !== COORDINATOR_AGENT_ID) legacy.add(agent.id);
  }
  for (const board of store.listBoardRows()) {
    const touchesTeam = board.agentIds.some((id) => legacy.has(id));
    const touchesStages = board.stages.some((s) => s.agentId && legacy.has(s.agentId));
    const touchesCoordinator = !!board.coordinatorAgentId && legacy.has(board.coordinatorAgentId);
    if (!touchesTeam && !touchesStages && !touchesCoordinator) continue;
    const agentIds = board.agentIds.filter((id) => !legacy.has(id));
    const stages = board.stages.map((s) => (s.agentId && legacy.has(s.agentId) ? { ...s, agentId: null } : s));
    let coordinatorAgentId = board.coordinatorAgentId;
    if (coordinatorAgentId && legacy.has(coordinatorAgentId)) {
      coordinatorAgentId = agentIds.includes(COORDINATOR_AGENT_ID) ? COORDINATOR_AGENT_ID : agentIds[0] ?? null;
    }
    store.updateBoard({ ...board, agentIds, stages, coordinatorAgentId, updatedAt: Date.now() });
  }
  const assistant = store.getAgentRow(COORDINATOR_AGENT_ID);
  const tpl = BUILTIN_ROLE_TEMPLATES.find((t) => t.key === COORDINATOR_ROLE_KEY);
  store.purgeLegacyAgents([...legacy], {
    id: COORDINATOR_AGENT_ID,
    name: assistant?.name ?? tpl?.name ?? '总控助手',
    icon: assistant?.icon ?? tpl?.icon ?? '🧭',
    color: assistant?.color ?? tpl?.color ?? '#2c5f63',
  });
  store.setSetting(LEGACY_PURGE_KEY, String(Date.now()));
}

export function ensureSeeded(store: WebStore): void {
  seedBuiltinAgents(store);
  purgeLegacyBuiltinAgents(store);
  ensureDefaultBoard(store);
  ensureDefaultWorkspace(store);
}
