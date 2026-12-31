/**
 * 「从此处分叉对话」入口的可见性与动作描述（纯函数，便于单测）。
 * 只有普通对话（chat）支持分叉：任务会话（task）上层不传 onFork，分叉按钮随之整体不渲染；
 * 普通对话加载中 / 运行中仍渲染按钮，但禁用并用 forkDisabledReason 作为悬停提示。
 */

/** 未禁用时的悬停提示。 */
export const FORK_DEFAULT_TITLE = '从此处分叉对话：新建一个分支对话，只保留截至这条消息的历史';

export function canForkSession(session: { kind?: string } | null | undefined): boolean {
  return !!session && session.kind === 'chat';
}

/** 分叉按钮的渲染描述：不返回 null 才渲染按钮；onPress 已绑定好目标消息。 */
export interface ForkAction {
  label: string;
  title: string;
  disabled: boolean;
  onPress: () => void;
}

/**
 * 解出分叉按钮的渲染描述：没有 onFork（任务会话 / 非普通对话）时返回 null → 不渲染按钮。
 * 传入的 forking / forkDisabledReason 决定禁用态与悬停提示。
 */
export function buildForkAction<M>(opts: {
  message: M;
  onFork?: (message: M) => void;
  forking?: boolean;
  forkDisabledReason?: string | null;
}): ForkAction | null {
  const { message, onFork, forking = false, forkDisabledReason = null } = opts;
  if (!onFork) return null;
  return {
    label: '从此处分叉对话',
    title: forkDisabledReason || FORK_DEFAULT_TITLE,
    disabled: !!forkDisabledReason || forking,
    onPress: () => onFork(message),
  };
}
