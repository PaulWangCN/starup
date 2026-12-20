import type { WebStore } from './store';
import { builtinAgentId, BUILTIN_ROLE_TEMPLATES } from './roles';
import { ensureDefaultBoard } from './boards';
import { ensureDefaultWorkspace } from './workspaces';
import type { Agent } from './types';

/** 在代理数据为空或旧版本时补齐内置角色；已有内置角色不会被覆盖。 */
export function seedBuiltinAgents(store: WebStore): void {
  const existing = new Map(store.listAgentRows().map((a) => [a.id, a]));
  const now = Date.now();
  BUILTIN_ROLE_TEMPLATES.forEach((tpl, index) => {
    const id = builtinAgentId(tpl.key);
    if (existing.has(id)) return;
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
      createdAt: now + index,
      updatedAt: now + index,
    };
    store.insertAgent(agent);
  });
}

export function ensureSeeded(store: WebStore): void {
  seedBuiltinAgents(store);
  ensureDefaultBoard(store);
  ensureDefaultWorkspace(store);
}
