import type { WebStore } from './store';
import { builtinAgentId, BUILTIN_ROLE_TEMPLATES } from './roles';
import { ensureDefaultBoard } from './boards';
import { ensureDefaultWorkspace } from './workspaces';
import type { Agent } from './types';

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

export function ensureSeeded(store: WebStore): void {
  seedBuiltinAgents(store);
  ensureDefaultBoard(store);
  ensureDefaultWorkspace(store);
}
