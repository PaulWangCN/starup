// 新建会话弹窗的默认选中逻辑（纯函数，便于单测）。
// 弹窗可能在会话 / 工作区 / Agent 列表尚未加载完成时打开（例如首启引导结束后自动弹出）：
// 数据晚到后需要补全默认项，同时不能覆盖用户已经手动改过的选择。
import type { Agent, Workspace } from '../types';

export interface SessionSelection {
  workspaceId: string;
  agentId: string;
}

export const EMPTY_SESSION_SELECTION: SessionSelection = { workspaceId: '', agentId: '' };

export interface SessionSelectionSources {
  workspaces: Workspace[];
  agents: Agent[];
  /** 入口指定的优先 Agent（例如从 Agent 页发起对话）；未启用或不存在时回退到总控助手，其次第一个启用 Agent。 */
  initialAgentId?: string | null;
}

/** 默认工作区：isDefault 优先，其次列表第一个；列表尚未加载时返回空串。 */
export function pickDefaultWorkspaceId(workspaces: readonly Workspace[]): string {
  return (workspaces.find((w) => w.isDefault) ?? workspaces[0])?.id ?? '';
}

/** 总控助手（系统内置默认 Agent）：约定式默认由它处理，用户可在新建对话时改选其他长期 Agent。 */
export function isAssistantAgent(agent: Pick<Agent, 'id' | 'builtin' | 'roleKey'>): boolean {
  return agent.id === 'builtin-assistant' || (!!agent.builtin && agent.roleKey === 'assistant');
}

/** 默认 Agent：initialAgentId（仅启用中）优先，其次总控助手，再次第一个启用 Agent；无可用项时返回空串。 */
export function pickDefaultAgentId(agents: readonly Agent[], initialAgentId?: string | null): string {
  const enabled = agents.filter((a) => a.enabled);
  if (enabled.length === 0) return '';
  if (initialAgentId && enabled.some((a) => a.id === initialAgentId)) return initialAgentId;
  return (enabled.find(isAssistantAgent) ?? enabled[0]).id;
}

/**
 * 依据当前已加载的工作区 / Agent 列表解析下一次选中状态：
 * - 当前选择仍有效（工作区存在、Agent 存在且启用）→ 保留，用户手动选择不会被覆盖；
 * - 对应列表尚为空（加载中）→ 保持现状，不误清空也不提前报错；
 * - 否则回填默认工作区 / 默认 Agent。
 */
export function resolveSessionSelection(
  current: SessionSelection,
  { workspaces, agents, initialAgentId }: SessionSelectionSources,
): SessionSelection {
  const workspaceId = resolveWorkspaceId(current.workspaceId, workspaces);
  const agentId = resolveAgentId(current.agentId, agents, initialAgentId);
  return workspaceId === current.workspaceId && agentId === current.agentId
    ? current
    : { workspaceId, agentId };
}

function resolveWorkspaceId(current: string, workspaces: readonly Workspace[]): string {
  if (workspaces.length === 0) return current;
  if (current && workspaces.some((w) => w.id === current)) return current;
  return pickDefaultWorkspaceId(workspaces);
}

function resolveAgentId(current: string, agents: readonly Agent[], initialAgentId?: string | null): string {
  if (agents.length === 0) return current;
  const enabled = agents.filter((a) => a.enabled);
  // 列表已加载但没有任何启用中的 Agent：清掉失效选择，由界面提示去启用 Agent。
  if (enabled.length === 0) return '';
  if (current && enabled.some((a) => a.id === current)) return current;
  return pickDefaultAgentId(agents, initialAgentId);
}
