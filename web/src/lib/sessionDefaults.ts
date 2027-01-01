// 新会话弹窗的工作区选中逻辑（纯函数，便于单测）。
// 新会话必须先明确选择工作区：不自动预选任何默认 / 第一个工作区，也不在列表晚到时回填；
// 仅在调用方显式传入的初始工作区仍有效时选中它。
import type { Workspace } from '../types';

/**
 * 依据当前选择与已加载的工作区列表解析下一次选中的工作区：
 * - 当前选择仍有效（工作区存在）→ 保留，用户手动选择不会被覆盖；
 * - 否则返回空串：绝不回填默认 / 第一个工作区，由用户显式选择。
 */
export function resolveWorkspaceSelection(current: string, workspaces: readonly Workspace[]): string {
  if (current && workspaces.some((w) => w.id === current)) return current;
  return '';
}

/**
 * 解析弹窗打开时的初始工作区：
 * - initial（例如当前停留会话所属的工作区）在列表中存在 → 选中它；
 * - 否则返回空串（包括列表尚为空、initial 为空或已失效）。
 */
export function resolveInitialWorkspaceId(
  initial: string | undefined,
  workspaces: readonly Workspace[],
): string {
  if (initial && workspaces.some((w) => w.id === initial)) return initial;
  return '';
}
