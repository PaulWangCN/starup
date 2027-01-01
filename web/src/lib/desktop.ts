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
 * 是否启用自绘标题条：桌面端 Windows / Linux 且 preload 暴露了对应桥能力。
 * macOS 使用原生标题栏与原生应用菜单，Web 控制台保持原有侧栏品牌头。
 */
export function hasDesktopTitleBar(bridge: StarUpDesktopBridge | null = getDesktopBridge()): bridge is StarUpDesktopBridge {
  if (!bridge) return false;
  if (bridge.platform !== 'win32' && bridge.platform !== 'linux') return false;
  return (
    typeof bridge.showAppMenu === 'function' &&
    typeof bridge.setTitleBarTheme === 'function' &&
    typeof bridge.windowControl === 'function' &&
    typeof bridge.onWindowState === 'function'
  );
}

/** 在标题条按钮下方弹出原生菜单；坐标相对窗口内容区。非桌面/桥不完整时静默忽略。 */
export function showDesktopAppMenu(name: 'file' | 'help', x: number, y: number): void {
  const bridge = getDesktopBridge();
  if (!hasDesktopTitleBar(bridge)) return;
  try {
    bridge.showAppMenu(name, x, y);
  } catch {
    /* 菜单弹出失败不影响页面 */
  }
}

/** 同步界面主题到主进程（Windows 标题栏覆盖层）；非桌面返回 false。 */
export async function syncDesktopTitleBarTheme(theme: 'dark' | 'light'): Promise<boolean> {
  const bridge = getDesktopBridge();
  if (!hasDesktopTitleBar(bridge)) return false;
  try {
    return (await bridge.setTitleBarTheme(theme)) === true;
  } catch {
    return false;
  }
}

/** 自绘窗口按钮控制（Linux）；非桌面或失败时返回 null。 */
export async function controlDesktopWindow(
  action: 'minimize' | 'maximize' | 'close'
): Promise<{ maximized: boolean } | null> {
  const bridge = getDesktopBridge();
  if (!hasDesktopTitleBar(bridge)) return null;
  try {
    return await bridge.windowControl(action);
  } catch {
    return null;
  }
}

/** 订阅窗口最大化状态变化；非桌面返回空取消函数。 */
export function onDesktopWindowState(handler: (state: { maximized: boolean }) => void): () => void {
  const bridge = getDesktopBridge();
  if (!hasDesktopTitleBar(bridge)) return () => undefined;
  try {
    const unsubscribe = bridge.onWindowState(handler);
    return typeof unsubscribe === 'function' ? unsubscribe : () => undefined;
  } catch {
    return () => undefined;
  }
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

/** 桌面顺手包偏好默认值（与主进程 DEFAULT_DESKTOP_PREFERENCES 保持一致）。 */
export const DEFAULT_STARUP_DESKTOP_PREFERENCES: Readonly<StarUpDesktopPreferences> = Object.freeze({
  preventSleep: true,
  inboxNotifications: true,
  inboxNotificationsSilent: false,
});

function sanitizeDesktopPreferencePatch(input: unknown): Partial<StarUpDesktopPreferences> {
  const safe: Partial<StarUpDesktopPreferences> = {};
  if (!input || typeof input !== 'object' || Array.isArray(input)) return safe;
  const record = input as Record<string, unknown>;
  if (typeof record.preventSleep === 'boolean') safe.preventSleep = record.preventSleep;
  if (typeof record.inboxNotifications === 'boolean') safe.inboxNotifications = record.inboxNotifications;
  if (typeof record.inboxNotificationsSilent === 'boolean') {
    safe.inboxNotificationsSilent = record.inboxNotificationsSilent;
  }
  return safe;
}

function normalizeDesktopPreferences(input: unknown): StarUpDesktopPreferences {
  return { ...DEFAULT_STARUP_DESKTOP_PREFERENCES, ...sanitizeDesktopPreferencePatch(input) };
}

function normalizeTaskActivityCount(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0;
  return Math.min(1000, Math.max(0, Math.trunc(value)));
}

/** 上报运行中任务数；非桌面或桥不支持时安全降级返回 false。 */
export async function setDesktopTaskActivity(runningTaskCount: number): Promise<boolean> {
  const bridge = getDesktopBridge();
  if (!bridge || typeof bridge.setTaskActivity !== 'function') return false;
  try {
    return (await bridge.setTaskActivity(normalizeTaskActivityCount(runningTaskCount))) === true;
  } catch {
    return false;
  }
}

/** 推送收件箱快照；非桌面、桥不支持或调用失败时返回 0。 */
export async function pushDesktopInboxItems(items: StarUpInboxSnapshotItem[]): Promise<number> {
  const bridge = getDesktopBridge();
  if (!bridge || typeof bridge.pushInboxItems !== 'function') return 0;
  try {
    const safe = Array.isArray(items) ? items.slice(0, 50) : [];
    const delivered = await bridge.pushInboxItems(safe);
    return typeof delivered === 'number' && Number.isFinite(delivered) && delivered > 0 ? Math.floor(delivered) : 0;
  } catch {
    return 0;
  }
}

/** 读取桌面顺手包偏好；非桌面或桥不支持时返回默认值。 */
export async function getDesktopPreferences(): Promise<StarUpDesktopPreferences> {
  const bridge = getDesktopBridge();
  if (!bridge || typeof bridge.getDesktopPreferences !== 'function') {
    return { ...DEFAULT_STARUP_DESKTOP_PREFERENCES };
  }
  try {
    return normalizeDesktopPreferences(await bridge.getDesktopPreferences());
  } catch {
    return { ...DEFAULT_STARUP_DESKTOP_PREFERENCES };
  }
}

/** 保存桌面顺手包偏好；非桌面或桥不支持时安全降级为「默认值 + 已裁剪补丁」。 */
export async function setDesktopPreferences(
  patch: Partial<StarUpDesktopPreferences>
): Promise<StarUpDesktopPreferences> {
  const safePatch = sanitizeDesktopPreferencePatch(patch);
  const fallback: StarUpDesktopPreferences = { ...DEFAULT_STARUP_DESKTOP_PREFERENCES, ...safePatch };
  const bridge = getDesktopBridge();
  if (!bridge || typeof bridge.setDesktopPreferences !== 'function') return fallback;
  try {
    return normalizeDesktopPreferences(await bridge.setDesktopPreferences(safePatch));
  } catch {
    return fallback;
  }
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

/** 桌面端默认更新时机策略（与主进程 desktop/updateStrategy.ts 保持一致）。 */
export const DEFAULT_STARUP_UPDATE_POLICY: Readonly<StarUpUpdatePolicy> = Object.freeze({
  strategy: 'rolling',
  quietHours: { start: '02:00', end: '06:00' },
});

const UPDATE_STRATEGIES: ReadonlyArray<StarUpUpdateStrategy> = ['rolling', 'immediate', 'idle-window', 'quiet-hours'];
const CLOCK_RE = /^([01]?\d|2[0-3]):[0-5]\d$/;

function normalizeUpdatePolicy(input: unknown): StarUpUpdatePolicy {
  const record = input && typeof input === 'object' && !Array.isArray(input) ? (input as Record<string, unknown>) : {};
  const strategy =
    typeof record.strategy === 'string' && (UPDATE_STRATEGIES as readonly string[]).includes(record.strategy)
      ? (record.strategy as StarUpUpdateStrategy)
      : DEFAULT_STARUP_UPDATE_POLICY.strategy;
  const quietRaw =
    record.quietHours && typeof record.quietHours === 'object' && !Array.isArray(record.quietHours)
      ? (record.quietHours as Record<string, unknown>)
      : {};
  const start = typeof quietRaw.start === 'string' && CLOCK_RE.test(quietRaw.start.trim())
    ? quietRaw.start.trim()
    : DEFAULT_STARUP_UPDATE_POLICY.quietHours.start;
  const end = typeof quietRaw.end === 'string' && CLOCK_RE.test(quietRaw.end.trim())
    ? quietRaw.end.trim()
    : DEFAULT_STARUP_UPDATE_POLICY.quietHours.end;
  return { strategy, quietHours: start === end ? { ...DEFAULT_STARUP_UPDATE_POLICY.quietHours } : { start, end } };
}

/** 读取桌面端更新时机策略；非桌面或桥不支持时返回默认值（rolling）。 */
export async function getDesktopUpdatePolicy(): Promise<StarUpUpdatePolicy> {
  const bridge = getUpdateBridge();
  if (!bridge || typeof bridge.getUpdatePolicy !== 'function') {
    return {
      strategy: DEFAULT_STARUP_UPDATE_POLICY.strategy,
      quietHours: { ...DEFAULT_STARUP_UPDATE_POLICY.quietHours },
    };
  }
  try {
    return normalizeUpdatePolicy(await bridge.getUpdatePolicy());
  } catch {
    return {
      strategy: DEFAULT_STARUP_UPDATE_POLICY.strategy,
      quietHours: { ...DEFAULT_STARUP_UPDATE_POLICY.quietHours },
    };
  }
}

/** 保存桌面端更新时机策略；非桌面或桥不支持时回退为「默认值 + 已裁剪补丁」。 */
export async function setDesktopUpdatePolicy(patch: {
  strategy?: StarUpUpdateStrategy;
  quietHours?: Partial<StarUpUpdateQuietHours>;
}): Promise<StarUpUpdatePolicy> {
  const safePatch: { strategy?: StarUpUpdateStrategy; quietHours?: Partial<StarUpUpdateQuietHours> } = {};
  if (patch && typeof patch === 'object') {
    if (patch.strategy && UPDATE_STRATEGIES.includes(patch.strategy)) safePatch.strategy = patch.strategy;
    if (patch.quietHours && typeof patch.quietHours === 'object') {
      const quiet: Partial<StarUpUpdateQuietHours> = {};
      if (typeof patch.quietHours.start === 'string' && CLOCK_RE.test(patch.quietHours.start.trim())) {
        quiet.start = patch.quietHours.start.trim();
      }
      if (typeof patch.quietHours.end === 'string' && CLOCK_RE.test(patch.quietHours.end.trim())) {
        quiet.end = patch.quietHours.end.trim();
      }
      if (quiet.start !== undefined || quiet.end !== undefined) safePatch.quietHours = quiet;
    }
  }
  const fallback = normalizeUpdatePolicy({
    strategy: safePatch.strategy ?? DEFAULT_STARUP_UPDATE_POLICY.strategy,
    quietHours: { ...DEFAULT_STARUP_UPDATE_POLICY.quietHours, ...(safePatch.quietHours ?? {}) },
  });
  const bridge = getUpdateBridge();
  if (!bridge || typeof bridge.setUpdatePolicy !== 'function') return fallback;
  try {
    return normalizeUpdatePolicy(await bridge.setUpdatePolicy(safePatch));
  } catch {
    return fallback;
  }
}

/** 取消当前自动安装等待；非桌面或桥不支持时返回 null。 */
export async function cancelDesktopUpdateAutoInstall(): Promise<StarUpUpdateSchedule | null> {
  const bridge = getUpdateBridge();
  if (!bridge || typeof bridge.cancelUpdateAutoInstall !== 'function') return null;
  try {
    const result = await bridge.cancelUpdateAutoInstall();
    return result && typeof result === 'object' ? (result as StarUpUpdateSchedule) : null;
  } catch {
    return null;
  }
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
