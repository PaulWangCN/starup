/**
 * StarUp 桌面端（Electron preload）桥接契约。
 *
 * preload 通过 contextBridge 在 `window.starupDesktop` 上暴露这些能力；
 * 浏览器 Web 模式下该对象不存在，所有调用方都必须先做存在性判断
 * （统一走 `web/src/lib/desktop.ts` 的封装）。
 */

/**
 * 桌面原生菜单 / 托盘向渲染层下发的命令：
 * - new-chat / open-settings / open-inbox / open-models：页面导航与快捷动作；
 * - show-update：打开更新中心（主进程已完成检查或静默发现更新时）；
 * - check-updates：打开更新中心并发起一次手动检查（菜单「检查更新…」）。
 */
type StarUpDesktopCommand =
  | 'new-chat'
  | 'open-settings'
  | 'open-inbox'
  | 'open-models'
  | 'show-update'
  | 'check-updates'
  /** 通知/命令点击直达：目标为任务主页 #/tasks/:taskId */
  | `open-task:${string}`
  /** 通知/命令点击直达：目标为对话会话 #/chat/:sessionId */
  | `open-session:${string}`;

/** 桌面端更新的生命周期阶段。 */
type StarUpUpdatePhase =
  | 'idle'
  | 'checking'
  | 'available'
  | 'downloading'
  | 'verifying'
  | 'paused'
  | 'ready'
  | 'installing'
  | 'up-to-date'
  | 'error';

/** 更新安装方式：Windows 静默安装 / macOS 应用内替换 / macOS DMG 引导 / 不支持。 */
type StarUpUpdateInstallMode = 'silent' | 'auto-replace' | 'guided-dmg' | 'none';

/** 更新失败归类；error 状态下由主进程给出，可能缺失。 */
type StarUpUpdateErrorCode = 'network' | 'asset' | 'integrity' | 'permission' | 'install' | 'io' | 'unknown';

/**
 * 主进程维护并广播给渲染层的完整更新状态快照。
 * 渲染层只读展示；所有变更通过 check / download / pause / apply 动作触发。
 */
interface StarUpUpdateState {
  phase: StarUpUpdatePhase;
  currentVersion: string;
  latestVersion?: string;
  releaseName?: string;
  /** GitHub Release 正文，可能含 Markdown，最长约 6000 字 */
  releaseNotes?: string;
  /** https://github.com/PaulWangCN/starup/releases/tag/v... */
  releaseUrl?: string;
  publishedAt?: string;
  assetName?: string;
  assetSize?: number;
  sha512?: string;
  downloadedBytes: number;
  /** 0..100 */
  percent: number;
  bytesPerSecond?: number;
  etaSeconds?: number;
  error?: string;
  errorCode?: StarUpUpdateErrorCode;
  checkedAt?: number;
  readyAt?: number;
  platform: string;
  arch: string;
  installMode?: StarUpUpdateInstallMode;
  canInstall: boolean;
  canPause: boolean;
  canResume: boolean;
  supportsAutoUpdate: boolean;
  /** 主进程给出的补充说明（如无可用安装包、macOS 建议移入「应用程序」等） */
  notice?: string;
  /** 自动安装调度状态（ready 阶段的等待原因与取消状态；主进程下发） */
  schedule?: StarUpUpdateSchedule;
}

/** `applyUpdate()` 的返回结构；action 说明主进程实际采取的安装动作。 */
interface StarUpUpdateApplyResult {
  ok: boolean;
  action?: 'restarting' | 'opened' | 'manual' | 'unavailable';
  error?: string;
}

/** 更新安装时机策略：rolling 不中断任务 / immediate 先暂停任务 / idle-window 等空窗 / quiet-hours 仅静默时段。 */
type StarUpUpdateStrategy = 'rolling' | 'immediate' | 'idle-window' | 'quiet-hours';

/** 静默更新时段（HH:MM，可跨零点，如 22:00–02:00）。 */
interface StarUpUpdateQuietHours {
  start: string;
  end: string;
}

/** 更新时机策略完整配置（保存在桌面偏好里）。 */
interface StarUpUpdatePolicy {
  strategy: StarUpUpdateStrategy;
  quietHours: StarUpUpdateQuietHours;
}

/** 自动安装等待状态（主进程调度器给出，随更新状态快照下发）。 */
interface StarUpUpdateSchedule {
  strategy: StarUpUpdateStrategy;
  /** 是否正在等待安装时机（等待任务结束 / 任务到安全点 / 静默时段）。 */
  waiting: boolean;
  /** 等待原因：pausing=等任务在安全点暂停；idle=等任务结束；quiet-hours=等静默时段。 */
  reason: 'none' | 'pausing' | 'idle' | 'quiet-hours';
  /** 最近一次查询到的运行中任务数。 */
  activeRuns: number;
  /** 预计开始安装的时间戳（quiet-hours 等）。 */
  until?: number;
  /** 面向用户的等待说明。 */
  message?: string;
  /** 用户已取消本轮自动安装等待。 */
  cancelled: boolean;
}

/** 桌面顺手包偏好（保存到 USER_DATA_DIR/desktop-preferences.json）。 */
interface StarUpDesktopPreferences {
  /** 有运行中任务时阻止系统休眠 */
  preventSleep: boolean;
  /** 新收件箱事项触发桌面通知 */
  inboxNotifications: boolean;
  /** 桌面通知静音（不播放提示音） */
  inboxNotificationsSilent: boolean;
}

/** 收件箱快照条目；仅 id/key/title/body 与 taskId/sessionId/targetKind 会跨 IPC，主进程按稳定 key 去重。 */
interface StarUpInboxSnapshotItem {
  id: string | number;
  key?: string | number;
  title?: string;
  body?: string;
  /** 归属任务 id（通知点击直达任务） */
  taskId?: string;
  /** 对话类条目所属会话 id（通知点击直达对话） */
  sessionId?: string;
  /** 条目归属目标；缺省按任务处理 */
  targetKind?: 'task' | 'chat';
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
  /** 上报当前运行中任务数（主进程裁剪为 0..1000 整数）；返回当前是否持有防休眠 blocker */
  setTaskActivity(runningTaskCount: number): Promise<boolean>;
  /** 推送收件箱快照（最多 50 条）；返回本次实际弹出的桌面通知数 */
  pushInboxItems(items: StarUpInboxSnapshotItem[]): Promise<number>;
  /** 读取桌面顺手包偏好 */
  getDesktopPreferences(): Promise<StarUpDesktopPreferences>;
  /** 更新桌面顺手包偏好（仅已知布尔键生效），返回保存后的完整偏好 */
  setDesktopPreferences(patch: Partial<StarUpDesktopPreferences>): Promise<StarUpDesktopPreferences>;
  /** 获取当前更新状态快照（含已下载完成、可安装的更新） */
  getUpdateState(): Promise<StarUpUpdateState>;
  /** 检查更新；manual=false 时用于后台静默检查，manual=true 用于用户主动检查 */
  checkForUpdates(options?: { manual?: boolean }): Promise<StarUpUpdateState>;
  /** 开始 / 继续下载待更新安装包（重复调用安全，支持断点续传） */
  startUpdateDownload(): Promise<StarUpUpdateState>;
  /** 暂停下载并保留已下载部分 */
  pauseUpdateDownload(): Promise<StarUpUpdateState>;
  /** 校验并应用已下载的更新（Windows 静默安装 / macOS 替换或打开 DMG） */
  applyUpdate(): Promise<StarUpUpdateApplyResult>;
  /** 读取更新安装时机策略（rolling / immediate / idle-window / quiet-hours）与静默时段 */
  getUpdatePolicy(): Promise<StarUpUpdatePolicy>;
  /** 修改更新安装时机策略与静默时段，返回保存后的完整策略 */
  setUpdatePolicy(patch: { strategy?: StarUpUpdateStrategy; quietHours?: Partial<StarUpUpdateQuietHours> }): Promise<StarUpUpdatePolicy>;
  /** 取消当前自动安装等待（解冻自动启动 / 停止等待空窗或静默时段），返回最新等待状态 */
  cancelUpdateAutoInstall(): Promise<StarUpUpdateSchedule>;
  /** 订阅主进程推送的更新状态，返回取消订阅函数 */
  onUpdateState(handler: (state: StarUpUpdateState) => void): () => void;
  /** 订阅主进程命令，返回取消订阅函数 */
  onCommand(handler: (command: StarUpDesktopCommand) => void): () => void;
  /** 弹出顶部标题条「文件 / 帮助」菜单（x/y 为相对内容区的 CSS 像素） */
  showAppMenu(name: 'file' | 'help', x: number, y: number): void;
  /** 同步 Windows 标题栏覆盖层颜色；其他平台返回 false */
  setTitleBarTheme(theme: 'dark' | 'light'): Promise<boolean>;
  /** 自绘窗口按钮（Linux）：最小化 / 最大化切换 / 关闭 */
  windowControl(action: 'minimize' | 'maximize' | 'close'): Promise<{ maximized: boolean }>;
  /** 订阅窗口最大化状态变化，返回取消订阅函数 */
  onWindowState(handler: (state: { maximized: boolean }) => void): () => void;
}

interface Window {
  /** 仅在 Electron 桌面端由 preload 注入；浏览器中为 undefined */
  starupDesktop?: StarUpDesktopBridge;
}
