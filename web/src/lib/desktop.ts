/**
 * 桌面端桥接与跨页面“新建对话”信号的轻量封装。
 *
 * 约定：`window.starupDesktop` 存在即桌面模式；浏览器（含 SSR / 测试环境）中
 * `window` 可能不存在，所有导出函数都必须安全降级，不抛异常。
 */

/** 首启引导结束 / 桌面菜单要求自动打开“新建对话”弹窗的会话级标记 */
export const PENDING_NEW_CHAT_KEY = 'starup.pendingNewChat';

/** 已挂载的对话页监听该窗口事件以立即打开“新建对话”弹窗（同页场景 navigate 不会触发重挂载） */
export const DESKTOP_NEW_CHAT_EVENT = 'starup:new-chat';

function hasWindow(): boolean {
  return typeof window !== 'undefined';
}

/**
 * 读取桌面桥。要求关键方法存在且为函数，避免 preload 版本不匹配时把页面弄崩。
 * 非桌面 / 桥不完整时返回 null。
 */
export function getDesktopBridge(): StarUpDesktopBridge | null {
  if (!hasWindow()) return null;
  try {
    const bridge = window.starupDesktop;
    if (!bridge || typeof bridge !== 'object') return null;
    if (typeof bridge.pickDirectory !== 'function' || typeof bridge.onCommand !== 'function') return null;
    return bridge;
  } catch {
    return null;
  }
}

/** 当前是否运行在 Electron 桌面端（`window.starupDesktop` 可用）。 */
export function isDesktop(): boolean {
  return getDesktopBridge() !== null;
}

/**
 * 调用原生目录选择器。非桌面环境返回 null；桌面端用户取消也返回 null。
 * 桥调用失败（IPC 异常）会向上抛出，由调用方展示错误。
 */
export async function pickNativeDirectory(options?: { title?: string; defaultPath?: string }): Promise<string | null> {
  const bridge = getDesktopBridge();
  if (!bridge) return null;
  const picked = await bridge.pickDirectory(options);
  return typeof picked === 'string' && picked.length > 0 ? picked : null;
}

/** 在系统文件管理器中打开数据目录；非桌面或桥不支持时返回 false。 */
export async function openDesktopDataDir(): Promise<boolean> {
  const bridge = getDesktopBridge();
  if (!bridge || typeof bridge.openDataDir !== 'function') return false;
  const ok = await bridge.openDataDir();
  return ok !== false;
}

/** 在系统文件管理器中打开日志目录；非桌面或桥不支持时返回 false。 */
export async function openDesktopLogsDir(): Promise<boolean> {
  const bridge = getDesktopBridge();
  if (!bridge || typeof bridge.openLogsDir !== 'function') return false;
  const ok = await bridge.openLogsDir();
  return ok !== false;
}

function getUpdateBridge(): StarUpDesktopBridge | null {
  const bridge = getDesktopBridge();
  if (!bridge || typeof bridge.getUpdateState !== 'function') return null;
  return bridge;
}

/** 读取当前更新状态快照；非桌面或桥不支持更新时返回 null。 */
export async function getDesktopUpdateState(): Promise<StarUpUpdateState | null> {
  const bridge = getUpdateBridge();
  if (!bridge) return null;
  return bridge.getUpdateState();
}

/**
 * 检查更新；非桌面或桥不支持更新时返回 null。
 * 更新检查不会弹原生对话框，结果统一通过返回的 UpdateState 与 onUpdateState 事件呈现。
 */
export async function checkDesktopUpdates(options?: { manual?: boolean }): Promise<StarUpUpdateState | null> {
  const bridge = getUpdateBridge();
  if (!bridge || typeof bridge.checkForUpdates !== 'function') return null;
  return bridge.checkForUpdates(options);
}

/** 开始 / 继续下载更新安装包；非桌面或桥不支持时返回 null。 */
export async function startDesktopUpdateDownload(): Promise<StarUpUpdateState | null> {
  const bridge = getUpdateBridge();
  if (!bridge || typeof bridge.startUpdateDownload !== 'function') return null;
  return bridge.startUpdateDownload();
}

/** 暂停更新下载（保留断点）；非桌面或桥不支持时返回 null。 */
export async function pauseDesktopUpdateDownload(): Promise<StarUpUpdateState | null> {
  const bridge = getUpdateBridge();
  if (!bridge || typeof bridge.pauseUpdateDownload !== 'function') return null;
  return bridge.pauseUpdateDownload();
}

/** 应用已下载的更新；非桌面或桥不支持时返回 null。 */
export async function applyDesktopUpdate(): Promise<StarUpUpdateApplyResult | null> {
  const bridge = getUpdateBridge();
  if (!bridge || typeof bridge.applyUpdate !== 'function') return null;
  return bridge.applyUpdate();
}

/** 订阅主进程推送的更新状态；非桌面或桥不支持时返回空取消函数。 */
export function onDesktopUpdateState(handler: (state: StarUpUpdateState) => void): () => void {
  const bridge = getUpdateBridge();
  if (!bridge || typeof bridge.onUpdateState !== 'function') return () => undefined;
  try {
    const unsubscribe = bridge.onUpdateState(handler);
    return typeof unsubscribe === 'function' ? unsubscribe : () => undefined;
  } catch {
    return () => undefined;
  }
}

/** 订阅主进程菜单命令；非桌面或桥不支持时返回空取消函数。 */
export function onDesktopCommand(handler: (command: StarUpDesktopCommand) => void): () => void {
  const bridge = getDesktopBridge();
  if (!bridge || typeof bridge.onCommand !== 'function') return () => undefined;
  try {
    const unsubscribe = bridge.onCommand(handler);
    return typeof unsubscribe === 'function' ? unsubscribe : () => undefined;
  } catch {
    return () => undefined;
  }
}

/** 仅写入会话级标记（不派发事件），用于引导关闭后由新挂载的对话页消费。 */
export function markPendingNewChat(): void {
  if (!hasWindow()) return;
  try {
    window.sessionStorage.setItem(PENDING_NEW_CHAT_KEY, '1');
  } catch {
    /* 隐私模式等场景下 sessionStorage 不可用：静默降级，不阻断主流程 */
  }
}

/** 读取并清除“新建对话”标记；存在时返回 true。 */
export function consumePendingNewChat(): boolean {
  if (!hasWindow()) return false;
  try {
    if (window.sessionStorage.getItem(PENDING_NEW_CHAT_KEY) !== '1') return false;
    window.sessionStorage.removeItem(PENDING_NEW_CHAT_KEY);
    return true;
  } catch {
    return false;
  }
}

/**
 * 请求打开“新建对话”：写 sessionStorage 标记并派发窗口事件。
 * - 未在对话页：随后 navigate('/chat')，对话页挂载时消费标记；
 * - 已在对话页：事件立即触发现有实例调用 openCreate() 并清除标记。
 */
export function requestNewChat(): void {
  markPendingNewChat();
  if (!hasWindow()) return;
  try {
    window.dispatchEvent(new Event(DESKTOP_NEW_CHAT_EVENT));
  } catch {
    /* 极端环境下派发失败时仍保留标记，供对话页下次挂载消费 */
  }
}
