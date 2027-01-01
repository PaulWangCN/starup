/**
 * StarUp 桌面端预加载脚本（sandbox: true）。
 * 只通过 contextBridge 暴露经过白名单约束的最小桥接 API，不暴露 ipcRenderer / require / fs。
 */
import { contextBridge, ipcRenderer } from 'electron';
import type { DesktopPreferences } from './preferences';

interface DesktopInfo {
  platform?: string;
  arch?: string;
  version?: string;
}

interface DesktopInboxItemInput {
  id?: string | number;
  key?: string | number;
  title?: string;
  body?: string;
  taskId?: string;
  sessionId?: string;
  targetKind?: string;
}

interface SanitizedInboxItem {
  id: string;
  key?: string;
  title?: string;
  body?: string;
  taskId?: string;
  sessionId?: string;
  targetKind?: 'task' | 'chat';
}

function sanitizeTaskActivityCount(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0;
  return Math.min(1000, Math.max(0, Math.trunc(value)));
}

function boundedString(value: unknown, max: number): string | undefined {
  if (typeof value === 'string') return value.slice(0, max);
  if (typeof value === 'number' && Number.isFinite(value)) return String(value).slice(0, max);
  return undefined;
}

function sanitizeInboxItems(input: unknown): SanitizedInboxItem[] {
  if (!Array.isArray(input)) return [];
  const safe: SanitizedInboxItem[] = [];
  for (const raw of input.slice(0, 50)) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const record = raw as Record<string, unknown>;
    const id = boundedString(record.id, 200);
    if (!id || !id.trim()) continue;
    const item: SanitizedInboxItem = { id };
    const key = boundedString(record.key, 200);
    if (key && key.trim()) item.key = key;
    const title = boundedString(record.title, 500);
    if (title !== undefined) item.title = title;
    const body = boundedString(record.body, 2000);
    if (body !== undefined) item.body = body;
    // 跳转目标字段：仅保留安全字符串（<=200）与已知枚举，供通知点击直达任务/会话
    const taskId = boundedString(record.taskId, 200);
    if (taskId && taskId.trim()) item.taskId = taskId;
    const sessionId = boundedString(record.sessionId, 200);
    if (sessionId && sessionId.trim()) item.sessionId = sessionId;
    if (record.targetKind === 'task' || record.targetKind === 'chat') item.targetKind = record.targetKind;
    safe.push(item);
  }
  return safe;
}

function sanitizePreferencePatch(input: unknown): Partial<DesktopPreferences> {
  const safe: Partial<DesktopPreferences> = {};
  if (!input || typeof input !== 'object' || Array.isArray(input)) return safe;
  const record = input as Record<string, unknown>;
  if (typeof record.preventSleep === 'boolean') safe.preventSleep = record.preventSleep;
  if (typeof record.inboxNotifications === 'boolean') safe.inboxNotifications = record.inboxNotifications;
  if (typeof record.inboxNotificationsSilent === 'boolean') {
    safe.inboxNotificationsSilent = record.inboxNotificationsSilent;
  }
  return safe;
}

/** 更新安装时机策略（与 desktop/updateStrategy.ts 的 UpdateTimingStrategy 一致）。 */
type UpdateTimingStrategyValue = 'rolling' | 'immediate' | 'idle-window' | 'quiet-hours';
const UPDATE_TIMING_STRATEGIES: readonly UpdateTimingStrategyValue[] = [
  'rolling',
  'immediate',
  'idle-window',
  'quiet-hours',
];

interface UpdatePolicyPatch {
  strategy?: UpdateTimingStrategyValue;
  quietHours?: { start?: string; end?: string };
}

function sanitizeClockValue(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return /^([01]?\d|2[0-3]):[0-5]\d$/.test(trimmed) ? trimmed : undefined;
}

/** 仅保留合法策略与 HH:MM 时刻；其余字段丢弃（主进程还会再 sanitize 一次）。 */
function sanitizeUpdatePolicyPatch(input: unknown): UpdatePolicyPatch {
  const safe: UpdatePolicyPatch = {};
  if (!input || typeof input !== 'object' || Array.isArray(input)) return safe;
  const record = input as Record<string, unknown>;
  if (typeof record.strategy === 'string' && (UPDATE_TIMING_STRATEGIES as readonly string[]).includes(record.strategy)) {
    safe.strategy = record.strategy as UpdateTimingStrategyValue;
  }
  const quiet = record.quietHours;
  if (quiet && typeof quiet === 'object' && !Array.isArray(quiet)) {
    const q = quiet as Record<string, unknown>;
    const start = sanitizeClockValue(q.start);
    const end = sanitizeClockValue(q.end);
    if (start !== undefined || end !== undefined) {
      safe.quietHours = { ...(start !== undefined ? { start } : {}), ...(end !== undefined ? { end } : {}) };
    }
  }
  return safe;
}

let info: DesktopInfo = {};
try {
  const sync = ipcRenderer.sendSync('desktop:sync-info');
  if (sync && typeof sync === 'object') info = sync as DesktopInfo;
} catch {
  /* 极端情况下退回当前进程可见信息 */
}

const bridge = {
  platform: String(info.platform || process.platform || 'unknown'),
  arch: String(info.arch || process.arch || 'unknown'),
  version: String(info.version || '0.0.0'),

  /** 打开系统原生目录选择器；返回绝对路径，取消时返回 null。 */
  pickDirectory: (options?: { title?: string; defaultPath?: string }): Promise<string | null> => {
    const safe =
      options && typeof options === 'object'
        ? {
            title: typeof options.title === 'string' ? options.title.slice(0, 100) : undefined,
            defaultPath: typeof options.defaultPath === 'string' ? options.defaultPath : undefined,
          }
        : {};
    return ipcRenderer.invoke('desktop:pick-directory', safe);
  },

  /** 用系统文件管理器打开数据目录。 */
  openDataDir: (): Promise<boolean> => ipcRenderer.invoke('desktop:open-data-dir'),

  /** 用系统文件管理器打开日志目录。 */
  openLogsDir: (): Promise<boolean> => ipcRenderer.invoke('desktop:open-logs-dir'),

  /** 运行时启动失败诊断页：重试启动本地工作台；成功后主进程会把窗口导航到工作台。 */
  retryRuntimeStartup: (): Promise<{ ok: boolean; error?: string }> => ipcRenderer.invoke('desktop:runtime-retry'),

  /** 运行时启动失败诊断页：退出 StarUp。 */
  quitApp: (): Promise<boolean> => ipcRenderer.invoke('desktop:runtime-quit'),

  /** 上报当前运行中任务数（裁剪到 0..1000 整数），用于运行期间防止系统休眠。 */
  setTaskActivity: (runningTaskCount: number): Promise<boolean> =>
    ipcRenderer.invoke('desktop:task-activity', sanitizeTaskActivityCount(runningTaskCount)),

  /**
   * 推送收件箱快照（最多 50 条，仅保留 id/key/title/body 与 taskId/sessionId/targetKind 白名单字段）。
   * 主进程按稳定 key 去重，仅在窗口隐藏/未聚焦时通知；返回实际弹出的通知数。
   */
  pushInboxItems: (items: DesktopInboxItemInput[]): Promise<number> =>
    ipcRenderer.invoke('desktop:inbox-snapshot', sanitizeInboxItems(items)),

  /** 读取桌面顺手包偏好。 */
  getDesktopPreferences: (): Promise<DesktopPreferences> => ipcRenderer.invoke('desktop:preferences-get'),

  /** 更新桌面顺手包偏好（仅接受已知布尔键），返回保存后的完整偏好。 */
  setDesktopPreferences: (patch?: Partial<DesktopPreferences>): Promise<DesktopPreferences> =>
    ipcRenderer.invoke('desktop:preferences-set', sanitizePreferencePatch(patch)),

  /** 获取当前更新状态快照（含已下载完成、可安装的更新）。 */
  getUpdateState: (): Promise<any> => ipcRenderer.invoke('desktop:update-state'),

  /** 手动或静默检查更新；返回最新 UpdateState。 */
  checkForUpdates: (options?: { manual?: boolean }): Promise<any> =>
    ipcRenderer.invoke('desktop:update-check', { manual: options?.manual !== false }),

  /** 开始/继续下载当前待更新安装包；重复调用安全。 */
  startUpdateDownload: (): Promise<any> => ipcRenderer.invoke('desktop:update-download'),

  /** 暂停下载并保留已下载部分以便续传。 */
  pauseUpdateDownload: (): Promise<any> => ipcRenderer.invoke('desktop:update-pause'),

  /**
   * 校验并安装已下载的更新。
   * 返回 { ok, action?: 'restarting' | 'opened' | 'manual' | 'unavailable', error?: string }。
   */
  applyUpdate: (): Promise<any> => ipcRenderer.invoke('desktop:update-apply'),

  /** 读取更新安装时机策略（rolling / immediate / idle-window / quiet-hours）与静默时段。 */
  getUpdatePolicy: (): Promise<any> => ipcRenderer.invoke('desktop:update-policy-get'),

  /** 修改更新安装时机策略与静默时段；返回保存后的完整策略。 */
  setUpdatePolicy: (patch?: { strategy?: string; quietHours?: { start?: string; end?: string } }): Promise<any> =>
    ipcRenderer.invoke('desktop:update-policy-set', sanitizeUpdatePolicyPatch(patch)),

  /** 取消当前的自动安装等待（解冻自动启动 / 停止等待空窗或静默时段）；返回最新等待状态。 */
  cancelUpdateAutoInstall: (): Promise<any> => ipcRenderer.invoke('desktop:update-cancel-wait'),

  /** 订阅更新状态变化，返回取消订阅函数。页面重载后应重新调用 getUpdateState。 */
  onUpdateState: (handler: (state: any) => void): (() => void) => {
    if (typeof handler !== 'function') return () => undefined;
    const listener = (_event: unknown, state: unknown) => {
      if (!state || typeof state !== 'object') return;
      try {
        handler(state);
      } catch {
        /* 页面回调异常不影响主进程 */
      }
    };
    ipcRenderer.on('desktop:update-state', listener);
    return () => {
      ipcRenderer.removeListener('desktop:update-state', listener);
    };
  },

  /** 订阅主进程菜单命令（'new-chat' | 'open-settings'），返回取消订阅函数。 */
  onCommand: (handler: (command: string) => void): (() => void) => {
    if (typeof handler !== 'function') return () => undefined;
    const listener = (_event: unknown, command: unknown) => {
      if (typeof command === 'string') {
        try {
          handler(command);
        } catch {
          /* 页面回调异常不影响主进程 */
        }
      }
    };
    ipcRenderer.on('desktop:command', listener);
    return () => {
      ipcRenderer.removeListener('desktop:command', listener);
    };
  },

  /** 弹出顶部标题条的「文件 / 帮助」菜单（坐标相对内容区 CSS 像素）。 */
  showAppMenu: (name: 'file' | 'help', x: number, y: number): void => {
    if (name !== 'file' && name !== 'help') return;
    const safeX = typeof x === 'number' && Number.isFinite(x) ? Math.min(100000, Math.max(0, x)) : 0;
    const safeY = typeof y === 'number' && Number.isFinite(y) ? Math.min(100000, Math.max(0, y)) : 0;
    ipcRenderer.send('desktop:menu-popup', { name, x: safeX, y: safeY });
  },

  /** 通知主进程当前界面主题，用于同步 Windows 标题栏覆盖层颜色。 */
  setTitleBarTheme: (theme: 'dark' | 'light'): Promise<boolean> => {
    if (theme !== 'dark' && theme !== 'light') return Promise.resolve(false);
    return ipcRenderer.invoke('desktop:titlebar-theme', theme);
  },

  /** Linux 自绘窗口按钮：最小化 / 最大化切换 / 关闭，返回当前最大化状态。 */
  windowControl: (action: 'minimize' | 'maximize' | 'close'): Promise<{ maximized: boolean }> => {
    if (action !== 'minimize' && action !== 'maximize' && action !== 'close') {
      return Promise.resolve({ maximized: false });
    }
    return ipcRenderer.invoke('desktop:window-control', action);
  },

  /** 订阅窗口最大化状态变化，返回取消订阅函数。 */
  onWindowState: (handler: (state: { maximized: boolean }) => void): (() => void) => {
    if (typeof handler !== 'function') return () => undefined;
    const listener = (_event: unknown, state: unknown) => {
      if (!state || typeof state !== 'object') return;
      try {
        handler({ maximized: Boolean((state as { maximized?: unknown }).maximized) });
      } catch {
        /* 页面回调异常不影响主进程 */
      }
    };
    ipcRenderer.on('desktop:window-state', listener);
    return () => {
      ipcRenderer.removeListener('desktop:window-state', listener);
    };
  },
};

try {
  contextBridge.exposeInMainWorld('starupDesktop', Object.freeze(bridge));
} catch {
  /* contextIsolation 未启用时不应发生；静默失败不阻断页面 */
}
