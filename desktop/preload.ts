/**
 * StarUp 桌面端预加载脚本（sandbox: true）。
 * 只通过 contextBridge 暴露经过白名单约束的最小桥接 API，不暴露 ipcRenderer / require / fs。
 */
import { contextBridge, ipcRenderer } from 'electron';

interface DesktopInfo {
  platform?: string;
  arch?: string;
  version?: string;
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
};

try {
  contextBridge.exposeInMainWorld('starupDesktop', Object.freeze(bridge));
} catch {
  /* contextIsolation 未启用时不应发生；静默失败不阻断页面 */
}
