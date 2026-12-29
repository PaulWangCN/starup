// 新建会话弹窗的默认选中逻辑（纯函数，便于单测）。
// 弹窗可能在会话 / 工作区列表尚未加载完成时打开（例如首启引导结束后自动弹出）：
// 数据晚到后需要补全默认项，同时不能覆盖用户已经手动改过的选择。
import type { Workspace } from '../types';

/** 默认工作区：isDefault 优先，其次列表第一个；列表尚未加载时返回空串。 */
export function pickDefaultWorkspaceId(workspaces: readonly Workspace[]): string {
  return (workspaces.find((w) => w.isDefault) ?? workspaces[0])?.id ?? '';
}

/**
 * 依据当前已加载的工作区列表解析下一次选中的工作区：
 * - 当前选择仍有效（工作区存在）→ 保留，用户手动选择不会被覆盖；
 * - 列表尚为空（加载中）→ 保持现状，不误清空也不提前报错；
 * - 否则回填默认工作区。
 */
export function resolveWorkspaceSelection(current: string, workspaces: readonly Workspace[]): string {
  if (workspaces.length === 0) return current;
  if (current && workspaces.some((w) => w.id === current)) return current;
  return pickDefaultWorkspaceId(workspaces);
}
