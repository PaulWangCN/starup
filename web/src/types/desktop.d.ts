/**
 * StarUp 桌面端（Electron preload）桥接契约。
 *
 * preload 通过 contextBridge 在 `window.starupDesktop` 上暴露这些能力；
 * 浏览器 Web 模式下该对象不存在，所有调用方都必须先做存在性判断
 * （统一走 `web/src/lib/desktop.ts` 的封装）。
 */

/** 桌面原生菜单 / 托盘向渲染层下发的命令（当前主进程发送 new-chat / open-settings，其余为兼容保留）。 */
type StarUpDesktopCommand = 'new-chat' | 'open-settings' | 'open-inbox' | 'open-models';

/** `checkForUpdates` 的返回结构。非 silent 模式下 available / up-to-date 由主进程弹原生对话框，error 只返回错误。 */
interface StarUpUpdateResult {
  status: 'available' | 'up-to-date' | 'error';
  currentVersion: string;
  latestVersion?: string;
  releaseUrl?: string;
  releaseName?: string;
  notes?: string;
  /** 非 silent 检查失败时的错误说明 */
  error?: string;
  /** 旧版主进程：是否已打开下载 / 发布页；新版契约不返回该字段（原生弹窗已处理） */
  opened?: boolean;
}

interface StarUpDesktopBridge {
  platform: 'win32' | 'darwin' | 'linux';
  arch: string;
  version: string;
  /** 打开系统原生目录选择器；用户取消时返回 null */
  pickDirectory(options?: { title?: string; defaultPath?: string }): Promise<string | null>;
  /** 在系统文件管理器中打开数据目录；成功与否以布尔值返回 */
  openDataDir(): Promise<boolean>;
  /** 在系统文件管理器中打开日志目录；成功与否以布尔值返回 */
  openLogsDir(): Promise<boolean>;
  checkForUpdates(options?: { silent?: boolean }): Promise<StarUpUpdateResult>;
  /** 订阅主进程命令，返回取消订阅函数 */
  onCommand(handler: (command: StarUpDesktopCommand) => void): () => void;
}

interface Window {
  /** 仅在 Electron 桌面端由 preload 注入；浏览器中为 undefined */
  starupDesktop?: StarUpDesktopBridge;
}
