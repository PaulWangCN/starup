/**
 * StarUp 桌面端主进程（Electron）。
 *
 * 设计要点：
 * - 不再在 Electron 主进程内启动 Web 服务：通过 RuntimeHost 以独立常驻 runtime 进程
 *   （process.execPath + ELECTRON_RUN_AS_NODE=1）拉起或复用本地服务（与 Web 控制台共用 src/web/server.ts），
 *   runtime 只监听 127.0.0.1 的随机空闲端口，stdout/stderr 重定向到 LOGS_DIR/runtime.log；
 * - 桌面令牌持久化在 USER_DATA_DIR/desktop.token（0600），首次导航用 ?desktop_token 换成
 *   HttpOnly + SameSite=Strict Cookie，渲染层脚本拿不到令牌；渲染页面启用 contextIsolation + sandbox；
 * - 数据、日志与窗口状态统一保存在系统用户数据目录（Windows: %APPDATA%\StarUp，macOS: ~/Library/Application Support/StarUp）；
 * - 退出界面（关窗口 / 托盘退出）不再关闭运行时：任务继续在常驻 runtime 中运行，下次启动复用同一 runtime；
 *   升级后新版本 runtime 启动时会自动给旧版本发 drain（老任务在旧进程跑完、新任务进新版本）；
 * - 「退出并停止全部任务」才会结束 runtime 后再退出界面；不依赖系统 Node 或命令行。
 */
import {
  app,
  BrowserWindow,
  Menu,
  Notification,
  dialog,
  ipcMain,
  nativeImage,
  nativeTheme,
  net,
  powerSaveBlocker,
  safeStorage,
  screen,
  session,
  shell,
  Tray,
} from 'electron';
import type { IpcMainEvent, IpcMainInvokeEvent, MenuItemConstructorOptions, Rectangle } from 'electron';
import { execFile, spawn } from 'child_process';
import type { ChildProcess } from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import * as util from 'util';
import { createInboxNotifier, normalizeInboxItems } from './inbox-notify';
import { createPresenceController } from './presence';
import { RuntimeHttpClient } from './runtimeClient';
import {
  DEFAULT_DESKTOP_PREFERENCES,
  loadDesktopPreferences,
  sanitizeDesktopPreferences,
  saveDesktopPreferences,
  type DesktopPreferences,
} from './preferences';
import { UpdateManager } from './update-manager';
import { createUpdateFetch } from './update-fetch';
import {
  buildMacMenuTemplate,
  buildPopupMenuTemplate,
  isDesktopMenuName,
  type DesktopMenuActions,
} from './menu';
import {
  UpdateError,
  compareSemver,
  parseSemver,
  type UpdateInstallPlan,
  type UpdateState,
} from './updater';
import {
  decideUpdateInstall,
  normalizeUpdateTimingStrategy,
  sanitizeQuietHours,
  DEFAULT_PAUSE_WAIT_TIMEOUT_MS,
  type UpdateTimingStrategy,
} from './updateStrategy';
import {
  canAutoReplaceMacApp,
  launchMacHelper,
  launchWindowsInstaller,
  prepareMacAutoReplace,
} from './update-install';
import {
  TRAY_FALLBACK_ICON_PNG_BASE64,
  TRAY_TOOLTIP,
  buildBackgroundHint,
  buildTrayMenuTemplate,
  createTrayHintTracker,
  decideWindowCloseAction,
  pickFirstExistingPath,
  resolveTrayHintMarkerPath,
  shouldResizeTrayIcon,
  trayIconCandidates,
  trayIconSize,
  type TrayHintTracker,
} from './tray';
import {
  clampTrayMenuSize,
  computeTrayMenuPlacement,
  isTrayMenuAction,
  resolveTrayMenuTheme,
  trayMenuRenderItems,
  type TrayMenuPoint,
} from './trayMenu';
import {
  DISABLED_SHORTCUT_SUFFIX,
  STARUP_AUMID,
  buildShortcutScriptArgs,
  buildShortcutScriptEnv,
  planNotifyIdentityRepair,
  type NotifyIdentityPlan,
} from './notify-identity';
import {
  describeRuntimeStartupFailure,
  runRuntimeStartup,
  runtimeFailurePageUrl,
  type RuntimeStartupFailureInfo,
  type RuntimeStartupOutcome,
} from './runtimeStartup';
// 运行期从已编译的 dist/web/runtimeHost.js 加载（与 Web 控制台共用同一份服务实现）：
// 由 RuntimeHost 以独立常驻 runtime 进程（ELECTRON_RUN_AS_NODE）拉起或复用本地服务。
// 桌面独立 tsconfig 的 rootDir 为 desktop，因此这里用局部接口描述所需契约，避免把后端整棵依赖树纳入编译。
interface RuntimeLaunchSpec {
  command: string;
  args: string[];
  env?: NodeJS.ProcessEnv;
  cwd?: string;
}

interface RuntimeInstanceLike {
  id: string;
  version: string;
  pid: number;
  port: number;
  url: string;
  state: string;
  executablePath?: string;
}

interface EnsureRuntimeResult {
  runtimeId: string;
  version: string;
  url: string;
  port: number;
  reused: boolean;
  drained: string[];
  instance: RuntimeInstanceLike;
}

interface RuntimeDrainAttempt {
  runtimeId: string;
  version: string;
  url: string;
  ok: boolean;
  status?: number;
  error?: string;
}

interface RuntimeHostLike {
  ensureRuntime(): Promise<EnsureRuntimeResult>;
  drainAll(
    mode?: 'finish-tasks' | 'pause-at-boundary',
    filter?: (instance: RuntimeInstanceLike) => boolean
  ): Promise<RuntimeDrainAttempt[]>;
  listLive(): RuntimeInstanceLike[];
}

interface RuntimeHostModule {
  RuntimeHost: new (options: Record<string, unknown>) => RuntimeHostLike;
  nodeRuntimeLaunchSpec: (
    bundleDir: string,
    args: string[],
    env?: NodeJS.ProcessEnv,
    execPath?: string
  ) => RuntimeLaunchSpec;
}

const { RuntimeHost, nodeRuntimeLaunchSpec } = require('../web/runtimeHost') as RuntimeHostModule;

interface RuntimeEngineModule {
  ensureRuntimeEngine: (options: {
    sourceDir: string;
    engineRoot: string;
    engineKey: string;
    executableName: string;
  }) => { dir: string; executablePath: string; created: boolean };
  runtimeEngineKey: (electronVersion?: string) => string;
  isRuntimeEngineExecutable: (executablePath: string | undefined | null, engineRoot: string) => boolean;
}

const { ensureRuntimeEngine, runtimeEngineKey, isRuntimeEngineExecutable } =
  require('./runtimeEngine') as RuntimeEngineModule;

/** 打包态：runtime 是否已从安装目录之外的引擎副本启动（决定 Windows 上 rolling 是否可信）。 */
let runtimeEngineIsolated = false;

const APP_NAME = 'StarUp';
const TITLE_BAR_HEIGHT = 40;
const TITLE_BAR_COLORS = {
  dark: { color: '#151518', symbolColor: '#f1f1f3' },
  light: { color: '#f2f2f4', symbolColor: '#17171b' },
} as const;
const APP_ID = 'com.starup.desktop';
const APP_VERSION: string = (() => {
  try {
    return String(require('../../package.json').version || '0.0.0');
  } catch {
    try {
      return app.getVersion();
    } catch {
      return '0.0.0';
    }
  }
})();
const IS_DEV = !app.isPackaged;
const IS_E2E = process.env.STARUP_DESKTOP_E2E === '1';
const UPDATE_REPO = process.env.STARUP_UPDATE_REPO || 'PaulWangCN/starup';
const UPDATE_API_BASE = (process.env.STARUP_UPDATE_API_BASE || 'https://api.github.com').replace(/\/+$/, '');
const RELEASES_URL = `https://github.com/${UPDATE_REPO}/releases`;
const UPDATE_DOWNLOAD_BASE =
  process.env.STARUP_UPDATE_DOWNLOAD_BASE || `https://github.com/${UPDATE_REPO}/releases/download`;
const UPDATE_AUTO_DOWNLOAD = process.env.STARUP_UPDATE_AUTO_DOWNLOAD !== '0';

app.setName(APP_NAME);
app.setAppUserModelId(APP_ID);

// 用户数据目录：开发、测试与正式版都可覆盖；正式版固定为 <appData>/StarUp（macOS 为 ~/Library/Application Support/StarUp）。
const USER_DATA_DIR = process.env.STARUP_DESKTOP_USER_DATA
  ? path.resolve(process.env.STARUP_DESKTOP_USER_DATA)
  : path.join(app.getPath('appData'), APP_NAME);
try {
  fs.mkdirSync(USER_DATA_DIR, { recursive: true });
  app.setPath('userData', USER_DATA_DIR);
} catch {
  /* 极少数只读环境：沿用 Electron 默认 userData */
}
const DATA_DIR = process.env.STARUP_DESKTOP_DATA_DIR
  ? path.resolve(process.env.STARUP_DESKTOP_DATA_DIR)
  : path.join(USER_DATA_DIR, 'data');
const LOGS_DIR = path.join(USER_DATA_DIR, 'logs');
const LOG_FILE = path.join(LOGS_DIR, 'main.log');
const WINDOW_STATE_FILE = path.join(USER_DATA_DIR, 'window-state.json');
const DESKTOP_PREFERENCES_FILE = path.join(USER_DATA_DIR, 'desktop-preferences.json');
const DESKTOP_TOKEN_FILE = path.join(USER_DATA_DIR, 'desktop.token');
const RUNTIME_LOG_FILE = path.join(LOGS_DIR, 'runtime.log');
const UPDATE_DIR = path.join(USER_DATA_DIR, 'updates');

// 调试端口仅用于开发/验收（配合 STARUP_DESKTOP_E2E），正式使用不会打开。
if (IS_DEV && process.env.STARUP_DESKTOP_DEBUG_PORT) {
  const debugPort = Number(process.env.STARUP_DESKTOP_DEBUG_PORT);
  if (Number.isInteger(debugPort) && debugPort > 0 && debugPort < 65536) {
    app.commandLine.appendSwitch('remote-debugging-port', String(debugPort));
    app.commandLine.appendSwitch('remote-debugging-address', '127.0.0.1');
  }
}

// ------------------------------------------------------------ 日志（控制台 + 用户数据目录 logs/main.log）
let loggingReady = false;
function setupLogging(): void {
  if (loggingReady) return;
  loggingReady = true;
  try {
    fs.mkdirSync(LOGS_DIR, { recursive: true });
    // 启动时轮转超过 5MB 的旧日志，保留一份 main.log.1
    try {
      const stat = fs.statSync(LOG_FILE);
      if (stat.size > 5 * 1024 * 1024) fs.renameSync(LOG_FILE, `${LOG_FILE}.1`);
    } catch {
      /* 文件不存在即首次启动 */
    }
  } catch {
    /* 日志目录不可写时忽略文件日志 */
  }
  const levels = ['log', 'info', 'warn', 'error'] as const;
  for (const level of levels) {
    const original = console[level].bind(console);
    (console as any)[level] = (...args: unknown[]) => {
      original(...args);
      try {
        if (!loggingReady) return;
        const line = `[${new Date().toISOString()}] [${level}] ${util.format(...args)}\n`;
        fs.appendFileSync(LOG_FILE, line, 'utf8');
      } catch {
        /* 写日志失败不影响主流程 */
      }
    };
  }
}
setupLogging();

process.on('uncaughtException', (err) => {
  try {
    console.error('[desktop] uncaughtException:', err);
  } catch {
    /* ignore */
  }
});
process.on('unhandledRejection', (reason) => {
  try {
    console.error('[desktop] unhandledRejection:', reason);
  } catch {
    /* ignore */
  }
});

// ------------------------------------------------------------ 单实例
const gotLock = IS_E2E || process.env.STARUP_DESKTOP_ALLOW_MULTI === '1' ? true : app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
}

let mainWindow: BrowserWindow | null = null;
/** 当前常驻 runtime（url / 端口 / 实例 id）；null 表示尚未就绪。 */
let runtime: { runtimeId: string; version: string; url: string; port: number; reused: boolean } | null = null;
/** 宿主侧 runtime 编排对象（启动时创建；退出、停止任务或查询状态时复用）。 */
let runtimeHost: RuntimeHostLike | null = null;
let desktopToken = '';
let runtimeStarting = false;
let runtimeStartError = '';
let cleanedUp = false;
let stoppingRuntime = false;
// 托盘与关闭到后台：isQuitting 为 true 时表示真正退出，close 事件放行；
// mainWindowHidden 记录用户已把窗口隐藏到后台（避免 ready-to-show / 启动流程把窗口又显示出来）。
let tray: Tray | null = null;
let isQuitting = false;
let mainWindowHidden = false;
let trayHintTracker: TrayHintTracker | null = null;
// 自绘托盘菜单（Windows）：透明无边框窗口随光标弹出；macOS 原生 NSMenu、Linux 原生 setContextMenu。
let trayMenuWindow: BrowserWindow | null = null;
let trayMenuWindowReady = false;
let trayMenuPendingUpdate = false;
let trayMenuIpcRegistered = false;
let trayMenuFallbackNative = false;
let trayMenuAnchor: TrayMenuPoint | null = null;
let trayUiTheme: 'light' | 'dark' | null = null;

// ------------------------------------------------------------ 桌面顺手包（防休眠 / 收件箱通知 / 偏好）
let desktopPreferences: DesktopPreferences = { ...DEFAULT_DESKTOP_PREFERENCES };
let runningTaskCount = 0;
const liveNotifications = new Set<Notification>();

const presenceController = createPresenceController({
  start: (kind) => powerSaveBlocker.start(kind),
  stop: (id) => {
    powerSaveBlocker.stop(id);
  },
  isSupported: () =>
    Boolean(powerSaveBlocker) &&
    typeof powerSaveBlocker.start === 'function' &&
    typeof powerSaveBlocker.stop === 'function',
});

function showAndFocusMainWindow(): void {
  mainWindowHidden = false;
  const win = mainWindow;
  if (!win || win.isDestroyed()) return;
  try {
    if (win.isMinimized()) win.restore();
    if (!win.isVisible()) win.show();
    win.focus();
  } catch {
    /* 聚焦失败不影响其它动作 */
  }
}

function isMainWindowBackgrounded(): boolean {
  const win = mainWindow;
  if (!win || win.isDestroyed()) return true;
  try {
    return !win.isVisible() || !win.isFocused();
  } catch {
    return true;
  }
}

const inboxNotifier = createInboxNotifier({
  notify: (item, options) =>
    presentNotification({
      title: item.title,
      body: item.body,
      silent: options.silent === true,
      onClick: () => options.onClick(),
    }),
  showWindow: () => showAndFocusMainWindow(),
  // 点击通知直达：对话提问（targetKind==='chat' 且带 sessionId）→ 会话；否则带 taskId → 任务；再否则收件箱
  openTarget: (item) => {
    if (item.targetKind === 'chat' && item.sessionId) sendCommand(`open-session:${item.sessionId}`);
    else if (item.taskId) sendCommand(`open-task:${item.taskId}`);
    else if (item.sessionId) sendCommand(`open-session:${item.sessionId}`);
    else sendCommand('open-inbox');
  },
  openInbox: () => sendCommand('open-inbox'),
});

function applyPresence(): boolean {
  return presenceController.update({
    runningTaskCount,
    enabled: desktopPreferences.preventSleep === true,
  });
}

function releasePresence(): void {
  runningTaskCount = 0;
  presenceController.dispose();
}

function savePreferencesPatch(patch: unknown): DesktopPreferences {
  const safePatch: Partial<DesktopPreferences> = {};
  if (patch && typeof patch === 'object' && !Array.isArray(patch)) {
    const record = patch as Record<string, unknown>;
    if (typeof record.preventSleep === 'boolean') safePatch.preventSleep = record.preventSleep;
    if (typeof record.inboxNotifications === 'boolean') safePatch.inboxNotifications = record.inboxNotifications;
    if (typeof record.inboxNotificationsSilent === 'boolean') {
      safePatch.inboxNotificationsSilent = record.inboxNotificationsSilent;
    }
  }
  const next = sanitizeDesktopPreferences({ ...desktopPreferences, ...safePatch });
  desktopPreferences = saveDesktopPreferences(DESKTOP_PREFERENCES_FILE, next);
  applyPresence();
  return { ...desktopPreferences };
}

function iconPath(): string | undefined {
  const candidates = IS_DEV
    ? [path.join(app.getAppPath(), 'build', 'icon.png'), path.join(app.getAppPath(), 'build', 'icon.ico')]
    : [path.join(process.resourcesPath, 'icon.png'), path.join(process.resourcesPath, 'icon.ico')];
  for (const p of candidates) {
    try {
      if (fs.existsSync(p)) return p;
    } catch {
      /* ignore */
    }
  }
  return undefined;
}

/** 通知使用的应用图标：Windows 优先 .ico，其余平台优先 .png；都没有时回退窗口图标解析结果。 */
function resolveNotificationIcon(): string | undefined {
  try {
    const candidates = trayIconCandidates({
      platform: process.platform,
      isDev: IS_DEV,
      appPath: app.getAppPath(),
      resourcesPath: process.resourcesPath,
    });
    const file = pickFirstExistingPath(candidates);
    if (file) return file;
  } catch {
    /* 候选解析失败时回退窗口图标 */
  }
  return iconPath();
}

interface DesktopNotificationOptions {
  title: string;
  body: string;
  silent?: boolean;
  onClick?: () => void;
}

/**
 * 统一的系统通知入口：带上 StarUp 图标（Windows 顶栏名称/图标另由 AUMID 快捷方式决定，见 ensureWindowsNotifyIdentity），
 * 点击后执行回调；不支持或失败时返回 false，由调用方决定降级方式。
 */
function presentNotification(options: DesktopNotificationOptions): boolean {
  try {
    if (typeof Notification.isSupported === 'function' && !Notification.isSupported()) return false;
    const icon = resolveNotificationIcon();
    const notification = new Notification({
      title: options.title,
      body: options.body,
      silent: options.silent === true,
      ...(icon ? { icon } : {}),
    });
    liveNotifications.add(notification);
    let released = false;
    const release = (): void => {
      if (released) return;
      released = true;
      liveNotifications.delete(notification);
    };
    notification.on('click', () => {
      release();
      try {
        if (typeof options.onClick === 'function') options.onClick();
      } catch {
        /* 点击回调异常不影响主进程 */
      }
    });
    notification.on('close', release);
    notification.on('failed', release);
    notification.show();
    return true;
  } catch {
    return false;
  }
}

// ------------------------------------------------------------ 系统托盘（关闭到后台）
function loadTrayImage(): Electron.NativeImage | null {
  try {
    const candidates = trayIconCandidates({
      platform: process.platform,
      isDev: IS_DEV,
      appPath: app.getAppPath(),
      resourcesPath: process.resourcesPath,
    });
    const file = pickFirstExistingPath(candidates);
    if (file) {
      let image = nativeImage.createFromPath(file);
      if (!image.isEmpty()) {
        if (shouldResizeTrayIcon(process.platform, file)) {
          const size = trayIconSize(process.platform);
          image = image.resize({ width: size, height: size });
        }
        if (!image.isEmpty()) return image;
      }
    }
  } catch (err) {
    console.warn('[desktop] 加载托盘图标失败：', err);
  }
  try {
    const fallback = nativeImage.createFromBuffer(Buffer.from(TRAY_FALLBACK_ICON_PNG_BASE64, 'base64'));
    if (!fallback.isEmpty()) return fallback;
  } catch (err) {
    console.warn('[desktop] 托盘兜底图标不可用：', err);
  }
  return null;
}

function isTrayReady(): boolean {
  return tray !== null && !tray.isDestroyed();
}

function destroyTray(): void {
  const current = tray;
  tray = null;
  if (!current) return;
  try {
    if (!current.isDestroyed()) current.destroy();
  } catch {
    /* 托盘销毁失败不影响退出 */
  }
}

function buildTrayContextMenu(): Menu {
  const template: MenuItemConstructorOptions[] = buildTrayMenuTemplate().map((entry) => {
    if (entry.type === 'separator') return { type: 'separator' as const };
    if (entry.id === 'show') {
      return { label: entry.label, click: () => showAndFocusMainWindow() };
    }
    if (entry.id === 'check-updates') {
      return {
        label: entry.label,
        click: () => {
          showAndFocusMainWindow();
          sendCommand('check-updates');
        },
      };
    }
    if (entry.id === 'quit-stop-tasks') {
      return { label: entry.label, click: () => void stopRuntimeAndQuit() };
    }
    return {
      label: entry.label,
      click: () => {
        // 托盘「退出 StarUp」只退出界面：置退出标志后走 app.quit → before-quit 清理界面侧资源，
        // 常驻 runtime 与后台任务继续运行（下次启动复用同一 runtime）。
        isQuitting = true;
        app.quit();
      },
    };
  });
  return Menu.buildFromTemplate(template);
}

// ------------------------------------------------------------ 自绘托盘菜单（Windows）
/** 自绘菜单页面：编译产物优先（dist/desktop），开发态回退到仓库里的 desktop/tray-menu.html。 */
function resolveTrayMenuPage(): string {
  const compiled = path.join(__dirname, 'tray-menu.html');
  try {
    if (fs.existsSync(compiled)) return compiled;
  } catch {
    /* 忽略探测失败，继续回退 */
  }
  return path.join(app.getAppPath(), 'desktop', 'tray-menu.html');
}

/** 只接受自绘菜单窗口自身 webContents 发来的 IPC，其它来源一律忽略。 */
function isTrayMenuSender(event: IpcMainEvent | IpcMainInvokeEvent): boolean {
  const win = trayMenuWindow;
  if (!win || win.isDestroyed()) return false;
  return event.sender === win.webContents;
}

function destroyTrayMenuWindow(): void {
  const win = trayMenuWindow;
  trayMenuWindow = null;
  trayMenuWindowReady = false;
  trayMenuPendingUpdate = false;
  trayMenuAnchor = null;
  if (win && !win.isDestroyed()) {
    try {
      win.destroy();
    } catch {
      /* 销毁失败不影响退出 */
    }
  }
}

function hideTrayMenu(): void {
  const win = trayMenuWindow;
  if (!win || win.isDestroyed()) return;
  try {
    if (win.isVisible()) win.hide();
  } catch {
    /* 隐藏失败不影响主流程 */
  }
}

/** 自绘窗口不可用（创建/加载失败）时降级回原生托盘右键菜单。 */
function fallbackToNativeTrayMenu(): void {
  if (trayMenuFallbackNative) return;
  trayMenuFallbackNative = true;
  console.warn('[desktop] 自绘托盘菜单不可用，降级为原生托盘菜单');
  try {
    if (tray && !tray.isDestroyed()) tray.setContextMenu(buildTrayContextMenu());
  } catch (err) {
    console.warn('[desktop] 设置原生托盘菜单失败：', err);
  }
}

function sendTrayMenuUpdate(): void {
  const win = trayMenuWindow;
  if (!win || win.isDestroyed()) return;
  try {
    win.webContents.send('tray-menu:update', {
      theme: resolveTrayMenuTheme({ uiTheme: trayUiTheme, systemPrefersDark: nativeTheme.shouldUseDarkColors }),
      items: trayMenuRenderItems(),
    });
    trayMenuPendingUpdate = false;
  } catch (err) {
    console.warn('[desktop] 推送自绘托盘菜单内容失败：', err);
  }
}

function registerTrayMenuIpc(): void {
  if (trayMenuIpcRegistered) return;
  trayMenuIpcRegistered = true;

  // 菜单页面已加载并可接收 update 消息。
  ipcMain.on('tray-menu:ready', (event: IpcMainEvent) => {
    if (!isTrayMenuSender(event)) return;
    trayMenuWindowReady = true;
    if (trayMenuPendingUpdate) sendTrayMenuUpdate();
  });

  // 页面量好自身尺寸后请求定位并显示：按光标点所在显示器的工作区计算位置。
  ipcMain.handle('tray-menu:measure', async (event: IpcMainInvokeEvent, payload: unknown) => {
    if (!isTrayMenuSender(event)) return false;
    const win = trayMenuWindow;
    if (!win || win.isDestroyed()) return false;
    const record =
      payload && typeof payload === 'object' && !Array.isArray(payload) ? (payload as Record<string, unknown>) : {};
    const size = clampTrayMenuSize({
      width: typeof record.width === 'number' ? record.width : undefined,
      height: typeof record.height === 'number' ? record.height : undefined,
    });
    let cursor: TrayMenuPoint = trayMenuAnchor || { x: 0, y: 0 };
    if (!trayMenuAnchor) {
      try {
        const point = screen.getCursorScreenPoint();
        cursor = { x: Math.round(point.x), y: Math.round(point.y) };
      } catch {
        /* 光标不可用时退回已记录锚点/原点 */
      }
    }
    let workArea: Rectangle = { x: 0, y: 0, width: 0, height: 0 };
    try {
      workArea = screen.getDisplayNearestPoint(cursor).workArea;
    } catch {
      try {
        workArea = screen.getPrimaryDisplay().workArea;
      } catch {
        /* 显示器信息不可用时保持空工作区，位置退化为夹紧到该区域 */
      }
    }
    const placement = computeTrayMenuPlacement({ anchor: cursor, size, workArea, prefer: 'above-right' });
    try {
      win.setBounds({ x: placement.x, y: placement.y, width: size.width, height: size.height });
      win.show();
      win.focus();
    } catch (err) {
      console.warn('[desktop] 显示自绘托盘菜单失败：', err);
      return false;
    }
    return true;
  });

  // 菜单动作：先收起菜单再执行原动作。
  ipcMain.on('tray-menu:action', (event: IpcMainEvent, action: unknown) => {
    if (!isTrayMenuSender(event)) return;
    if (!isTrayMenuAction(action)) return;
    hideTrayMenu();
    if (action === 'show') {
      showAndFocusMainWindow();
      return;
    }
    if (action === 'check-updates') {
      showAndFocusMainWindow();
      sendCommand('check-updates');
      return;
    }
    if (action === 'quit-stop-tasks') {
      void stopRuntimeAndQuit();
      return;
    }
    // 「退出 StarUp」只退出界面：置退出标志后走 app.quit → before-quit 清理界面侧资源，后台任务继续运行。
    isQuitting = true;
    app.quit();
  });

  ipcMain.on('tray-menu:close', (event: IpcMainEvent) => {
    if (!isTrayMenuSender(event)) return;
    hideTrayMenu();
  });
}

/** 懒创建自绘托盘菜单窗口（透明无边框）；创建失败时返回 null 并降级原生菜单。 */
function ensureTrayMenuWindow(): BrowserWindow | null {
  if (trayMenuWindow && !trayMenuWindow.isDestroyed()) return trayMenuWindow;
  if (trayMenuFallbackNative) return null;
  try {
    registerTrayMenuIpc();
    const win = new BrowserWindow({
      show: false,
      frame: false,
      transparent: true,
      backgroundColor: '#00000000',
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      acceptFirstMouse: true,
      hasShadow: false,
      roundedCorners: false,
      webPreferences: {
        preload: path.join(__dirname, 'tray-menu-preload.js'),
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        spellcheck: false,
        devTools: IS_DEV,
        backgroundThrottling: false,
      },
    });
    trayMenuWindow = win;
    trayMenuWindowReady = false;
    win.on('blur', () => hideTrayMenu());
    win.on('closed', () => {
      if (trayMenuWindow === win) {
        trayMenuWindow = null;
        trayMenuWindowReady = false;
        trayMenuPendingUpdate = false;
        trayMenuAnchor = null;
      }
    });
    win.webContents.on('did-fail-load', (_event, code, description, _validatedURL, isMainFrame) => {
      if (isMainFrame === false) return;
      if (trayMenuWindow !== win) return;
      console.warn(`[desktop] 自绘托盘菜单加载失败（${code} ${description}）`);
      destroyTrayMenuWindow();
      fallbackToNativeTrayMenu();
    });
    void win.loadFile(resolveTrayMenuPage()).catch((err) => {
      if (trayMenuWindow !== win) return;
      console.warn('[desktop] 自绘托盘菜单加载失败：', err);
      destroyTrayMenuWindow();
      fallbackToNativeTrayMenu();
    });
    return win;
  } catch (err) {
    console.warn('[desktop] 创建自绘托盘菜单窗口失败：', err);
    trayMenuWindow = null;
    trayMenuWindowReady = false;
    trayMenuPendingUpdate = false;
    fallbackToNativeTrayMenu();
    return null;
  }
}

/**
 * Windows 右键托盘时弹出（或复用）自绘菜单：记录光标锚点并推送内容。
 * 其它平台不走这里：macOS 用原生 NSMenu；Linux 不支持 Tray 的 right-click 事件（@platform darwin,win32），
 * 菜单仍由系统原生 setContextMenu（AppIndicator / DBusMenu）承担。
 */
function showTrayMenu(): void {
  if (process.platform !== 'win32') return;
  try {
    const point = screen.getCursorScreenPoint();
    trayMenuAnchor = { x: Math.round(point.x), y: Math.round(point.y) };
  } catch {
    trayMenuAnchor = null;
  }
  const win = ensureTrayMenuWindow();
  if (!win) return;
  if (trayMenuWindowReady) {
    sendTrayMenuUpdate();
  } else {
    trayMenuPendingUpdate = true;
  }
}

function createTray(): void {
  if (isTrayReady()) return;
  const image = loadTrayImage();
  if (!image) {
    console.warn('[desktop] 无法加载托盘图标，关闭窗口将退回为直接退出');
    return;
  }
  try {
    const created = new Tray(image);
    created.setToolTip(TRAY_TOOLTIP);
    if (process.platform === 'win32') {
      // Windows：右键弹出透明无边框窗口自绘的菜单（含「退出 StarUp」）；
      // 左键单击或双击托盘图标恢复主窗口；自绘不可用时降级为原生菜单。
      created.on('right-click', () => {
        if (trayMenuFallbackNative) return;
        showTrayMenu();
      });
      created.on('click', () => showAndFocusMainWindow());
      created.on('double-click', () => showAndFocusMainWindow());
    } else {
      // macOS：原生 NSMenu。Linux：Electron 的 Tray 不支持 right-click 事件（仅 darwin,win32），
      // 且 AppIndicator/DBusMenu 只能通过 setContextMenu 提供菜单，因此保留原生系统菜单。
      created.setContextMenu(buildTrayContextMenu());
      if (process.platform !== 'darwin') {
        created.on('click', () => showAndFocusMainWindow());
        created.on('double-click', () => showAndFocusMainWindow());
      }
    }
    created.on('balloon-click', () => showAndFocusMainWindow());
    tray = created;
    console.log('[desktop] 系统托盘已就绪：关闭窗口将隐藏到后台，右键托盘菜单可退出');
  } catch (err) {
    tray = null;
    console.warn('[desktop] 创建托盘图标失败，关闭窗口将退回为直接退出：', err);
  }
}

/** 首次隐藏到后台时提示一次如何彻底退出；通知不可用时回退托盘气泡（仅 Windows），失败不影响主流程。 */
function showBackgroundHintOnce(): void {
  try {
    if (!trayHintTracker) trayHintTracker = createTrayHintTracker(resolveTrayHintMarkerPath(USER_DATA_DIR));
    if (!trayHintTracker.claim()) return;
    const { title, body } = buildBackgroundHint(process.platform);
    if (
      presentNotification({
        title,
        body,
        onClick: () => showAndFocusMainWindow(),
      })
    ) {
      return;
    }
    try {
      if (process.platform === 'win32' && isTrayReady()) {
        tray!.displayBalloon({ iconType: 'info', title, content: body });
      }
    } catch {
      /* 气泡提示失败不影响关闭到后台 */
    }
  } catch {
    /* 提示失败不影响关闭到后台 */
  }
}

// ------------------------------------------------------------ 窗口状态
interface WindowState {
  width: number;
  height: number;
  x?: number;
  y?: number;
  isMaximized?: boolean;
}

function intersectsAnyDisplay(bounds: Rectangle): boolean {
  try {
    return screen.getAllDisplays().some((d) => {
      const w = d.workArea;
      return (
        bounds.x < w.x + w.width - 80 &&
        bounds.x + bounds.width > w.x + 80 &&
        bounds.y < w.y + w.height - 80 &&
        bounds.y + bounds.height > w.y + 40
      );
    });
  } catch {
    return true;
  }
}

function loadWindowState(): WindowState {
  const fallback: WindowState = { width: 1380, height: 880 };
  const sizeEnv = process.env.STARUP_DESKTOP_WINDOW_SIZE;
  if (sizeEnv && /^\d{3,4}x\d{3,4}$/.test(sizeEnv)) {
    const [w, h] = sizeEnv.split('x').map(Number);
    return { width: Math.max(960, Math.min(4000, w)), height: Math.max(640, Math.min(3000, h)) };
  }
  if (IS_E2E) return fallback;
  try {
    if (!fs.existsSync(WINDOW_STATE_FILE)) return fallback;
    const raw = JSON.parse(fs.readFileSync(WINDOW_STATE_FILE, 'utf8'));
    const width = Math.max(960, Math.min(5000, Number(raw.width) || fallback.width));
    const height = Math.max(640, Math.min(3500, Number(raw.height) || fallback.height));
    const state: WindowState = { width, height, isMaximized: Boolean(raw.isMaximized) };
    if (Number.isFinite(Number(raw.x)) && Number.isFinite(Number(raw.y))) {
      const bounds = { x: Math.round(Number(raw.x)), y: Math.round(Number(raw.y)), width, height };
      if (intersectsAnyDisplay(bounds)) {
        state.x = bounds.x;
        state.y = bounds.y;
      }
    }
    return state;
  } catch {
    return fallback;
  }
}

function saveWindowState(): void {
  if (IS_E2E || !mainWindow || mainWindow.isDestroyed()) return;
  try {
    const bounds = mainWindow.getNormalBounds();
    const state = {
      x: bounds.x,
      y: bounds.y,
      width: bounds.width,
      height: bounds.height,
      isMaximized: mainWindow.isMaximized(),
    };
    fs.writeFileSync(WINDOW_STATE_FILE, JSON.stringify(state), 'utf8');
  } catch {
    /* ignore */
  }
}

// ------------------------------------------------------------ 应用内更新
function currentMacBundlePath(): string {
  // app.getPath('exe') 在 macOS 为 <StarUp.app>/Contents/MacOS/StarUp。
  return path.resolve(path.dirname(app.getPath('exe')), '../..');
}

function canAutoReplaceCurrentMacApp(): boolean {
  return canAutoReplaceMacApp({
    bundlePath: currentMacBundlePath(),
    packaged: app.isPackaged,
    platform: process.platform,
    homeDir: app.getPath('home'),
  });
}

/**
 * 真正执行安装。Windows 启动静默 NSIS 升级；macOS 位于可写应用程序目录时启动退出后自替换助手，
 * 否则打开 DMG 引导用户拖拽。返回后调用方（UpdateManager）会更新状态。
 */
async function performUpdateInstall(plan: UpdateInstallPlan): Promise<{ action: 'restarting' | 'opened' | 'manual' }> {
  if (plan.mode === 'silent') {
    if (process.platform !== 'win32') throw new UpdateError('install', '当前系统不支持 Windows 静默安装');
    await launchWindowsInstaller(plan.filePath);
    console.log(`[desktop] 已启动 Windows 静默安装程序：${plan.assetName}`);
    // 给安装器留出启动时间，再走正常退出流程；NSIS 会等待旧进程退出后覆盖并重启。
    setTimeout(() => app.quit(), 450);
    return { action: 'restarting' };
  }
  if (plan.mode === 'auto-replace') {
    if (process.platform !== 'darwin') throw new UpdateError('install', '当前系统不支持 macOS 自助替换');
    const prepared = await prepareMacAutoReplace({
      dmgPath: plan.filePath,
      appPath: currentMacBundlePath(),
      updateDir: UPDATE_DIR,
      version: plan.version,
      pid: process.pid,
    });
    await launchMacHelper(prepared.scriptPath);
    console.log(`[desktop] 已启动 macOS 更新助手：${prepared.scriptPath}`);
    setTimeout(() => app.quit(), 650);
    return { action: 'restarting' };
  }
  if (plan.mode === 'guided-dmg') {
    if (process.platform !== 'darwin') throw new UpdateError('install', '当前系统不支持 DMG 引导安装');
    const error = await shell.openPath(plan.filePath);
    if (error) throw new UpdateError('install', `无法打开安装包：${error}`);
    return { action: 'opened' };
  }
  throw new UpdateError('install', '当前平台暂不支持应用内安装更新');
}

const updateManager = new UpdateManager({
  currentVersion: APP_VERSION,
  platform: process.platform,
  arch: process.arch,
  repo: UPDATE_REPO,
  apiBase: UPDATE_API_BASE,
  releasesUrl: RELEASES_URL,
  downloadBase: UPDATE_DOWNLOAD_BASE,
  updateDir: UPDATE_DIR,
  // 按系统代理选择传输栈：有代理时走 Electron net.fetch（Chromium 网络栈，遵循系统代理与系统证书），
  // 否则回退 Node 全局 fetch。session.defaultSession 与 net.fetch 保持惰性求值（updateManager 在模块顶层创建）。
  fetchImpl: createUpdateFetch({
    netFetch: (url, init) => net.fetch(url, init),
    resolveProxy: (url) => session.defaultSession.resolveProxy(url),
    nodeFetch: (url, init) => fetch(url, init as any),
  }),
  autoDownload: UPDATE_AUTO_DOWNLOAD,
  canAutoReplaceMac: canAutoReplaceCurrentMacApp,
  onState: (state) => handleUpdateStateChange(state),
  performInstall: performUpdateInstall,
});

// ------------------------------------------------------------ 更新时机调度（rolling / immediate / idle-window / quiet-hours）
interface UpdateScheduleSnapshot {
  strategy: UpdateTimingStrategy;
  waiting: boolean;
  reason: 'none' | 'pausing' | 'idle' | 'quiet-hours';
  activeRuns: number;
  until?: number;
  message?: string;
  cancelled: boolean;
}

/** 调度轮询间隔：ready 阶段每隔这么久查询一次 runtime status 并按策略决策。 */
const UPDATE_SCHEDULE_EVAL_MS = 1500;
/** immediate 模式等待任务到安全点的上限（毫秒）；可用环境变量覆盖便于验收。 */
const UPDATE_PAUSE_WAIT_TIMEOUT_MS = (() => {
  const env = Number(process.env.STARUP_UPDATE_PAUSE_TIMEOUT_MS);
  return Number.isFinite(env) && env >= 500 ? env : DEFAULT_PAUSE_WAIT_TIMEOUT_MS;
})();
/** 自动安装连续失败上限：超过后停止自动重试，交给用户手动安装。 */
const UPDATE_AUTO_INSTALL_MAX_ATTEMPTS = 3;

let updateSchedule: UpdateScheduleSnapshot = {
  strategy: DEFAULT_DESKTOP_PREFERENCES.updateStrategy,
  waiting: false,
  reason: 'none',
  activeRuns: 0,
  cancelled: false,
};
let updateScheduleTimer: NodeJS.Timeout | null = null;
let updateScheduleEvaluating = false;
let updatePauseRequestedAt: number | null = null;
let updateAutostartFrozen = false;
let updateAutoInstallCancelled = false;
let updateAutoInstalling = false;
let updateAutoInstallAttempts = 0;
let lastUpdatePhase: UpdateState['phase'] = 'idle';

/**
 * 生效的更新策略：Windows 打包态的 NSIS 安装器会结束/占用安装目录里的同名 StarUp.exe。
 * 正常情况下 runtime 已从 `<DATA_DIR>/runtimes/engine/` 的引擎副本启动（runtimeEngineIsolated=true），
 * rolling 成立；只有引擎副本没建成、runtime 仍跑在安装目录 exe 上时，才把 rolling 降级为
 * immediate（先 pause-at-boundary 让任务在安全点暂停，新版 runtime 启动后自动继续）。
 * 需要强制 rolling 可用环境变量 STARUP_UPDATE_ALLOW_ROLLING_ON_WIN=1。
 */
function effectiveUpdateStrategy(strategy: UpdateTimingStrategy): UpdateTimingStrategy {
  if (
    strategy === 'rolling' &&
    process.platform === 'win32' &&
    app.isPackaged &&
    !runtimeEngineIsolated &&
    process.env.STARUP_UPDATE_ALLOW_ROLLING_ON_WIN !== '1'
  ) {
    return 'immediate';
  }
  return strategy;
}

function currentUpdatePolicy(): { strategy: UpdateTimingStrategy; quietHours: { start: string; end: string } } {
  return {
    strategy: effectiveUpdateStrategy(normalizeUpdateTimingStrategy(desktopPreferences.updateStrategy)),
    quietHours: sanitizeQuietHours({
      start: desktopPreferences.updateQuietStart,
      end: desktopPreferences.updateQuietEnd,
    }),
  };
}

/** 推送给渲染层的更新状态快照：附带当前自动安装调度状态（schedule）。 */
function publishUpdateState(state: UpdateState = updateManager.getState()): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('desktop:update-state', { ...state, schedule: { ...updateSchedule } });
  }
}

function sendUpdateState(): void {
  publishUpdateState(updateManager.getState());
}

function stopUpdateScheduler(): void {
  if (updateScheduleTimer) {
    clearTimeout(updateScheduleTimer);
    updateScheduleTimer = null;
  }
}

function scheduleUpdateEvaluation(delayMs = UPDATE_SCHEDULE_EVAL_MS): void {
  if (updateScheduleTimer) return;
  const timer = setTimeout(() => {
    updateScheduleTimer = null;
    void evaluateUpdateSchedule();
  }, Math.max(0, delayMs));
  (timer as any).unref?.();
  updateScheduleTimer = timer;
}

/** 更新侧为 idle-window 冻结过自动启动时解冻（失败/404 容忍，不阻塞后续流程）。 */
async function unfreezeAutostartIfNeeded(): Promise<void> {
  if (!updateAutostartFrozen) return;
  updateAutostartFrozen = false;
  const client = createRuntimeClient();
  if (!client) return;
  try {
    await client.setAutostartFrozen(false);
  } catch {
    /* 旧 runtime 无 autostart 路由或网络失败：按不支持容忍 */
  }
}

function resetUpdateWaitState(keepAttempts = false): void {
  updatePauseRequestedAt = null;
  updateAutoInstallCancelled = false;
  if (!keepAttempts) updateAutoInstallAttempts = 0;
  updateSchedule = {
    strategy: currentUpdatePolicy().strategy,
    waiting: false,
    reason: 'none',
    activeRuns: updateSchedule.activeRuns,
    cancelled: false,
  };
}

/**
 * 更新状态变化入口（UpdateManager onState）：
 * - 进入 ready：重置本轮等待状态并按策略启动调度（自动安装）；
 * - 离开 ready：停表、解冻自动启动、清空等待状态；
 * - 其它变化：照常把快照（含 schedule）推给渲染层。
 */
function handleUpdateStateChange(state: UpdateState): void {
  const prev = lastUpdatePhase;
  lastUpdatePhase = state.phase;
  if (state.phase === prev) {
    publishUpdateState(state);
    return;
  }
  if (state.phase === 'ready') {
    const fromApply = prev === 'verifying' || prev === 'installing';
    if (!fromApply) resetUpdateWaitState();
    else {
      updatePauseRequestedAt = null;
      updateAutoInstallCancelled = false;
    }
    updateAutoInstalling = false;
    stopUpdateScheduler();
    updateSchedule = {
      strategy: currentUpdatePolicy().strategy,
      waiting: false,
      reason: 'none',
      activeRuns: updateSchedule.activeRuns,
      cancelled: updateAutoInstallCancelled,
    };
    publishUpdateState(state);
    // 稍等片刻再首轮评估：让渲染层先展示「已就绪」与任务数文案。
    scheduleUpdateEvaluation(600);
    return;
  }
  if (prev === 'ready') {
    stopUpdateScheduler();
    void unfreezeAutostartIfNeeded();
    resetUpdateWaitState();
  }
  publishUpdateState(state);
}

/** 仅 silent / auto-replace 会自行重启并安装；guided-dmg（打开安装包）交给用户手动完成。 */
function isSelfInstallingState(state: UpdateState): boolean {
  return state.installMode === 'silent' || state.installMode === 'auto-replace';
}

async function runScheduledAutoInstall(): Promise<void> {
  if (updateAutoInstalling) return;
  if (updateAutoInstallAttempts >= UPDATE_AUTO_INSTALL_MAX_ATTEMPTS) {
    updateAutoInstallCancelled = true;
    stopUpdateScheduler();
    updateSchedule = {
      ...updateSchedule,
      waiting: false,
      reason: 'none',
      cancelled: true,
      message: '自动安装多次未成功，请在更新中心手动重试',
    };
    publishUpdateState();
    return;
  }
  updateAutoInstalling = true;
  updateAutoInstallAttempts += 1;
  stopUpdateScheduler();
  try {
    await unfreezeAutostartIfNeeded();
    updateSchedule = { ...updateSchedule, waiting: false, reason: 'none', message: updateSchedule.message };
    publishUpdateState();
    const result = await updateManager.applyUpdate();
    if (!result.ok) {
      console.warn('[desktop] 自动安装更新失败：', result.error);
      updateAutoInstalling = false;
      if (updateManager.getState().phase === 'ready') scheduleUpdateEvaluation(3000);
    }
  } catch (err) {
    console.warn('[desktop] 自动安装更新异常：', err);
    updateAutoInstalling = false;
    if (updateManager.getState().phase === 'ready') scheduleUpdateEvaluation(3000);
  }
}

/** 评估一次更新时机：查询 runtime status → 纯函数决策 → 执行动作并推进等待状态。 */
async function evaluateUpdateSchedule(): Promise<void> {
  if (updateScheduleEvaluating) return;
  updateScheduleEvaluating = true;
  let shouldContinue = false;
  try {
    const state = updateManager.getState();
    if (state.phase !== 'ready' || !isSelfInstallingState(state)) {
      if (state.phase !== 'ready') await unfreezeAutostartIfNeeded();
      const idle: UpdateScheduleSnapshot = {
        strategy: currentUpdatePolicy().strategy,
        waiting: false,
        reason: 'none',
        activeRuns: updateSchedule.activeRuns,
        cancelled: updateAutoInstallCancelled,
      };
      if (JSON.stringify(idle) !== JSON.stringify(updateSchedule)) {
        updateSchedule = idle;
        publishUpdateState(state);
      }
      return;
    }
    const client = createRuntimeClient();
    let activeRuns = 0;
    if (client) {
      try {
        const status = await client.status();
        activeRuns = status ? status.activeRuns : 0;
      } catch {
        activeRuns = 0;
      }
    }
    const policy = currentUpdatePolicy();
    const decision = decideUpdateInstall({
      strategy: policy.strategy,
      activeRuns,
      now: Date.now(),
      quietHours: policy.quietHours,
      pauseRequestedAt: updatePauseRequestedAt,
      pauseTimeoutMs: UPDATE_PAUSE_WAIT_TIMEOUT_MS,
      autostartFrozen: updateAutostartFrozen,
      cancelled: updateAutoInstallCancelled,
    });

    if (decision.action === 'pause-tasks') {
      let ok = false;
      if (client) {
        try {
          ok = await client.drain(decision.drainMode ?? 'pause-at-boundary');
        } catch {
          ok = false;
        }
      }
      updatePauseRequestedAt = Date.now();
      if (!ok) console.warn('[desktop] 请求 runtime 让任务在安全点暂停失败（超时后将直接安装）');
    } else if (decision.action === 'freeze-autostart') {
      updateAutostartFrozen = true;
      if (client) {
        try {
          await client.setAutostartFrozen(true);
        } catch {
          /* 404 / 网络失败：按不支持容忍，继续按 activeRuns 轮询等待 */
        }
      }
    } else if (decision.action === 'cancel') {
      if (decision.autostartFrozen === false) await unfreezeAutostartIfNeeded();
    }

    const reason: UpdateScheduleSnapshot['reason'] =
      decision.action === 'pause-tasks' || decision.action === 'wait-paused'
        ? 'pausing'
        : decision.action === 'freeze-autostart' || decision.action === 'wait-idle'
          ? 'idle'
          : decision.action === 'wait-quiet'
            ? 'quiet-hours'
            : 'none';
    const next: UpdateScheduleSnapshot = {
      strategy: policy.strategy,
      waiting: !decision.install && decision.action !== 'cancel',
      reason,
      activeRuns,
      cancelled: decision.action === 'cancel' ? true : updateAutoInstallCancelled,
      ...(decision.until !== undefined ? { until: decision.until } : {}),
      ...(decision.message ? { message: decision.message } : {}),
    };
    if (JSON.stringify(next) !== JSON.stringify(updateSchedule)) {
      updateSchedule = next;
      publishUpdateState(state);
    }
    if (decision.install) {
      await runScheduledAutoInstall();
      return;
    }
    shouldContinue = decision.action !== 'cancel';
  } catch (err) {
    console.warn('[desktop] 评估更新安装时机失败：', err);
    shouldContinue = updateManager.getState().phase === 'ready';
  } finally {
    updateScheduleEvaluating = false;
  }
  if (shouldContinue) scheduleUpdateEvaluation();
}

/** 取消当前自动安装等待：停止调度、解冻自动启动，并把取消状态推给渲染层。 */
function cancelUpdateAutoInstallWait(): UpdateScheduleSnapshot {
  updateAutoInstallCancelled = true;
  stopUpdateScheduler();
  if (updateAutostartFrozen) {
    // 先同步翻状态再异步解冻，保证返回的等待状态立即为「取消」
    void unfreezeAutostartIfNeeded();
  }
  updateSchedule = {
    ...updateSchedule,
    waiting: false,
    reason: 'none',
    cancelled: true,
    message: '已取消自动安装，稍后可手动安装更新',
    until: undefined,
  };
  publishUpdateState();
  return { ...updateSchedule };
}

/** 更新策略变更后：重置等待状态，若更新处于 ready 则按新策略重新调度。 */
function applyUpdatePolicyChange(): void {
  stopUpdateScheduler();
  updatePauseRequestedAt = null;
  updateAutoInstallCancelled = false;
  updateAutoInstallAttempts = 0;
  if (desktopPreferences.updateStrategy !== 'idle-window') {
    void unfreezeAutostartIfNeeded();
  }
  updateSchedule = {
    strategy: currentUpdatePolicy().strategy,
    waiting: false,
    reason: 'none',
    activeRuns: updateSchedule.activeRuns,
    cancelled: false,
  };
  publishUpdateState();
  if (updateManager.getState().phase === 'ready') scheduleUpdateEvaluation(0);
}

/** 保存更新策略补丁（strategy / quietHours）到桌面偏好，返回保存后的完整策略。 */
function saveUpdatePolicyPatch(patch: unknown): {
  strategy: UpdateTimingStrategy;
  quietHours: { start: string; end: string };
} {
  const record = patch && typeof patch === 'object' && !Array.isArray(patch) ? (patch as Record<string, unknown>) : {};
  const current = currentUpdatePolicy();
  const nextStrategy =
    typeof record.strategy === 'string' ? normalizeUpdateTimingStrategy(record.strategy) : current.strategy;
  const quietPatch =
    record.quietHours && typeof record.quietHours === 'object' && !Array.isArray(record.quietHours)
      ? (record.quietHours as Record<string, unknown>)
      : {};
  const quiet = sanitizeQuietHours({
    start: typeof quietPatch.start === 'string' ? quietPatch.start : current.quietHours.start,
    end: typeof quietPatch.end === 'string' ? quietPatch.end : current.quietHours.end,
  });
  desktopPreferences = saveDesktopPreferences(DESKTOP_PREFERENCES_FILE, {
    ...desktopPreferences,
    updateStrategy: nextStrategy,
    updateQuietStart: quiet.start,
    updateQuietEnd: quiet.end,
  });
  applyUpdatePolicyChange();
  return currentUpdatePolicy();
}

/**
 * 用户手动点击安装（更新中心主按钮）：
 * immediate 策略下先请求 runtime 让运行中任务在安全点暂停并等待（上限 UPDATE_PAUSE_WAIT_TIMEOUT_MS），
 * 其余策略直接安装（rolling 新版本启动时旧 runtime 自然收尾、idle-window/quiet-hours 的手动点击视为立即执行）。
 */
async function manualApplyUpdate(): Promise<{
  ok: boolean;
  action?: 'restarting' | 'opened' | 'manual' | 'unavailable';
  error?: string;
}> {
  stopUpdateScheduler();
  updateAutoInstallCancelled = true;
  updateAutoInstalling = true;
  try {
    const policy = currentUpdatePolicy();
    const client = createRuntimeClient();
    if (policy.strategy === 'immediate' && client) {
      try {
        const status = await client.status();
        if (status && status.activeRuns > 0) {
          await client.drain('pause-at-boundary');
          const deadline = Date.now() + UPDATE_PAUSE_WAIT_TIMEOUT_MS;
          while (Date.now() < deadline) {
            const next = await client.status();
            if (!next || next.activeRuns <= 0) break;
            await new Promise<void>((resolve) => setTimeout(resolve, 500));
          }
        }
      } catch (err) {
        console.warn('[desktop] 手动安装前暂停任务失败（继续安装）：', err);
      }
    }
    await unfreezeAutostartIfNeeded();
    return await updateManager.applyUpdate();
  } finally {
    updateAutoInstalling = false;
  }
}

let updateAutoCheckStarted = false;
function startAutoUpdateChecks(): void {
  if (updateAutoCheckStarted) return;
  updateAutoCheckStarted = true;
  if (process.env.STARUP_UPDATE_DISABLE_AUTOCHECK === '1') return;
  const envInterval = Number(process.env.STARUP_UPDATE_CHECK_INTERVAL_MS);
  if (IS_E2E && (!Number.isFinite(envInterval) || envInterval <= 0)) return;
  const interval = Number.isFinite(envInterval) && envInterval >= 200 ? envInterval : 6 * 60 * 60 * 1000;
  const envDelay = Number(process.env.STARUP_UPDATE_CHECK_DELAY_MS);
  const delay = process.env.STARUP_UPDATE_CHECK_DELAY_MS !== undefined && Number.isFinite(envDelay) && envDelay >= 0 ? envDelay : 8000;
  const tick = () => {
    const phase = updateManager.getState().phase;
    if (phase === 'idle' || phase === 'up-to-date' || phase === 'error') {
      void updateManager.checkForUpdates({ manual: false });
    }
  };
  const firstTimer = setTimeout(() => {
    tick();
    const intervalTimer = setInterval(tick, interval);
    if (typeof (intervalTimer as any).unref === 'function') (intervalTimer as any).unref();
  }, Math.min(delay, 2_147_000_000));
  if (typeof (firstTimer as any).unref === 'function') (firstTimer as any).unref();
}

function messageBox(options: Electron.MessageBoxOptions): Promise<Electron.MessageBoxReturnValue> {
  return mainWindow && !mainWindow.isDestroyed()
    ? dialog.showMessageBox(mainWindow, options)
    : dialog.showMessageBox(options);
}

async function openExternal(url: string): Promise<boolean> {
  try {
    const parsed = new URL(url);
    if (!['https:', 'http:', 'mailto:'].includes(parsed.protocol)) return false;
    await shell.openExternal(parsed.toString());
    return true;
  } catch {
    return false;
  }
}

async function showAbout(): Promise<void> {
  await messageBox({
    type: 'info',
    title: `关于 ${APP_NAME}`,
    message: `${APP_NAME} ${APP_VERSION}`,
    detail: [
      '面向全栈开发工程师的 AI 开发团队桌面控制台。',
      '',
      `系统：${process.platform === 'darwin' ? 'macOS' : process.platform === 'win32' ? 'Windows' : process.platform} ${process.arch}`,
      `Electron ${process.versions.electron} · Chromium ${process.versions.chrome} · Node ${process.versions.node}`,
      `数据目录：${DATA_DIR}`,
      '',
      '以同一份本地服务驱动，所有项目数据都保存在这台电脑上。',
    ].join('\n'),
    buttons: ['好的'],
    defaultId: 0,
    noLink: true,
  });
}

// ------------------------------------------------------------ IPC 白名单（只服务主窗口同源页面）
function isTrustedEvent(event: IpcMainInvokeEvent | IpcMainEvent): boolean {
  if (!runtime || !mainWindow || mainWindow.isDestroyed()) return false;
  if (event.sender !== mainWindow.webContents) return false;
  try {
    const frameUrl = (event as any).senderFrame?.url || event.sender.getURL();
    if (typeof frameUrl !== 'string' || !frameUrl) return false;
    return new URL(frameUrl).origin === new URL(runtime.url).origin;
  } catch {
    return false;
  }
}

/**
 * 启动失败诊断页（与加载页同为 data:text/html 文档）只能调用重试/退出两个 IPC：
 * 此时 runtime 尚未就绪，不能用要求同源的 isTrustedEvent，改为校验同一主窗口 + data 页面。
 */
function isRuntimeFailurePageEvent(event: IpcMainInvokeEvent): boolean {
  if (!mainWindow || mainWindow.isDestroyed()) return false;
  if (event.sender !== mainWindow.webContents) return false;
  try {
    const frameUrl = (event as any).senderFrame?.url || event.sender.getURL();
    return typeof frameUrl === 'string' && frameUrl.startsWith('data:text/html');
  } catch {
    return false;
  }
}

function registerIpc(): void {
  // 运行时启动失败诊断页：重试启动（重新走 createRuntimeHost + ensureRuntime，失败刷新诊断页）。
  ipcMain.handle('desktop:runtime-retry', async (event) => {
    if (!isRuntimeFailurePageEvent(event)) throw new Error('拒绝未授权的调用');
    if (runtimeStarting) return { ok: false, error: '正在启动本地工作台，请稍候…' };
    if (runtime) return { ok: true };
    const ok = await retryRuntimeStartup();
    return ok ? { ok: true } : { ok: false, error: runtimeStartError || '本地工作台运行时未能启动' };
  });

  // 运行时启动失败诊断页：退出 StarUp。
  ipcMain.handle('desktop:runtime-quit', async (event) => {
    if (!isRuntimeFailurePageEvent(event)) throw new Error('拒绝未授权的调用');
    isQuitting = true;
    app.quit();
    return true;
  });

  // 同步暴露只读版本信息给 preload（不包含令牌与路径）
  ipcMain.on('desktop:sync-info', (event: IpcMainEvent) => {
    event.returnValue = {
      platform: process.platform,
      arch: process.arch,
      version: APP_VERSION,
    };
  });

  // 顶部标题条的「文件 / 帮助」按钮：在按钮下方弹出原生菜单（Windows / Linux）。
  ipcMain.on('desktop:menu-popup', (event: IpcMainEvent, payload: unknown) => {
    if (!isTrustedEvent(event) || !mainWindow || mainWindow.isDestroyed()) return;
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return;
    const record = payload as Record<string, unknown>;
    if (!isDesktopMenuName(record.name)) return;
    const rawX = typeof record.x === 'number' && Number.isFinite(record.x) ? record.x : 0;
    const rawY = typeof record.y === 'number' && Number.isFinite(record.y) ? record.y : 0;
    const zoom = mainWindow.webContents.getZoomFactor() || 1;
    const clamp = (value: number) => Math.min(100000, Math.max(0, Math.round(value)));
    const x = clamp(rawX * zoom);
    const y = clamp(rawY * zoom);
    const template = buildPopupMenuTemplate(record.name, menuActions());
    Menu.buildFromTemplate(template).popup({ window: mainWindow, x, y });
  });

  // 渲染层主题变化时同步 Windows 标题栏覆盖层颜色。
  ipcMain.handle('desktop:titlebar-theme', async (event, theme: unknown) => {
    if (!isTrustedEvent(event)) throw new Error('拒绝未授权的调用');
    if (theme !== 'dark' && theme !== 'light') return false;
    // 记录界面主题，供 Windows 自绘托盘菜单跟随。
    trayUiTheme = theme;
    if (process.platform !== 'win32' || !mainWindow || mainWindow.isDestroyed()) return false;
    mainWindow.setTitleBarOverlay(titleBarOverlay(theme));
    return true;
  });

  // Linux 自绘窗口按钮（Windows 使用系统覆盖层，macOS 使用原生红绿灯）。
  ipcMain.handle('desktop:window-control', async (event, action: unknown) => {
    if (!isTrustedEvent(event)) throw new Error('拒绝未授权的调用');
    if (!mainWindow || mainWindow.isDestroyed()) return { maximized: false };
    if (action === 'minimize') {
      mainWindow.minimize();
      return { maximized: mainWindow.isMaximized() };
    }
    if (action === 'maximize') {
      if (mainWindow.isMaximized()) mainWindow.unmaximize();
      else mainWindow.maximize();
      const maximized = mainWindow.isMaximized();
      notifyWindowState();
      return { maximized };
    }
    if (action === 'close') {
      mainWindow.close();
      return { maximized: false };
    }
    return { maximized: mainWindow.isMaximized() };
  });

  ipcMain.handle('desktop:pick-directory', async (event, options: any) => {
    if (!isTrustedEvent(event)) throw new Error('拒绝未授权的调用');
    if (!mainWindow || mainWindow.isDestroyed()) return null;
    const title =
      options && typeof options.title === 'string' && options.title.trim()
        ? options.title.trim().slice(0, 100)
        : '选择项目目录';
    let defaultPath: string | undefined;
    if (options && typeof options.defaultPath === 'string' && path.isAbsolute(options.defaultPath)) {
      try {
        if (fs.statSync(options.defaultPath).isDirectory()) defaultPath = options.defaultPath;
      } catch {
        /* 无效默认路径则忽略 */
      }
    }
    if (!defaultPath) {
      try {
        defaultPath = app.getPath('documents');
      } catch {
        /* ignore */
      }
    }
    const result = await dialog.showOpenDialog(mainWindow, {
      title,
      defaultPath,
      buttonLabel: '选择此目录',
      properties: ['openDirectory', 'createDirectory', 'promptToCreate'],
    });
    if (result.canceled || !result.filePaths.length) return null;
    return result.filePaths[0];
  });

  const openDirectory = async (event: IpcMainInvokeEvent, dir: string): Promise<boolean> => {
    if (!isTrustedEvent(event)) throw new Error('拒绝未授权的调用');
    try {
      fs.mkdirSync(dir, { recursive: true });
      const error = await shell.openPath(dir);
      if (error) {
        console.warn('[desktop] shell.openPath 失败：', error);
        return false;
      }
      return true;
    } catch (err) {
      console.warn('[desktop] 打开目录失败：', err);
      return false;
    }
  };

  ipcMain.handle('desktop:open-data-dir', (event) => openDirectory(event, DATA_DIR));
  ipcMain.handle('desktop:open-logs-dir', (event) => openDirectory(event, LOGS_DIR));

  ipcMain.handle('desktop:update-state', async (event) => {
    if (!isTrustedEvent(event)) throw new Error('拒绝未授权的调用');
    return { ...updateManager.getState(), schedule: { ...updateSchedule } };
  });

  ipcMain.handle('desktop:update-check', async (event, options: any) => {
    if (!isTrustedEvent(event)) throw new Error('拒绝未授权的调用');
    return updateManager.checkForUpdates({ manual: Boolean(options && options.manual) });
  });

  ipcMain.handle('desktop:update-download', async (event) => {
    if (!isTrustedEvent(event)) throw new Error('拒绝未授权的调用');
    // 下载是长任务：立即返回「downloading」快照，让渲染层解除按钮忙碌态并可随时暂停；
    // 后续进度与完成/失败状态全部通过 desktop:update-state 推送。
    if (updateManager.getState().phase !== 'downloading') {
      void updateManager.startDownload();
    }
    return updateManager.getState();
  });

  ipcMain.handle('desktop:update-pause', async (event) => {
    if (!isTrustedEvent(event)) throw new Error('拒绝未授权的调用');
    return updateManager.pauseDownload();
  });

  ipcMain.handle('desktop:update-apply', async (event) => {
    if (!isTrustedEvent(event)) throw new Error('拒绝未授权的调用');
    return manualApplyUpdate();
  });

  ipcMain.handle('desktop:update-policy-get', async (event) => {
    if (!isTrustedEvent(event)) throw new Error('拒绝未授权的调用');
    return currentUpdatePolicy();
  });

  ipcMain.handle('desktop:update-policy-set', async (event, patch: unknown) => {
    if (!isTrustedEvent(event)) throw new Error('拒绝未授权的调用');
    return saveUpdatePolicyPatch(patch);
  });

  ipcMain.handle('desktop:update-cancel-wait', async (event) => {
    if (!isTrustedEvent(event)) throw new Error('拒绝未授权的调用');
    return cancelUpdateAutoInstallWait();
  });

  // 旧渲染层/兼容调用：同一状态机，不再产生原生弹窗。
  ipcMain.handle('desktop:check-for-updates', async (event, options: any) => {
    if (!isTrustedEvent(event)) throw new Error('拒绝未授权的调用');
    return updateManager.checkForUpdates({ manual: !(options && options.silent) });
  });

  ipcMain.handle('desktop:task-activity', async (event, count: unknown) => {
    if (!isTrustedEvent(event)) throw new Error('拒绝未授权的调用');
    if (typeof count !== 'number' || !Number.isInteger(count) || count < 0 || count > 1000) {
      throw new Error('拒绝无效的任务活动计数');
    }
    runningTaskCount = count;
    return applyPresence();
  });

  ipcMain.handle('desktop:inbox-snapshot', async (event, items: unknown) => {
    if (!isTrustedEvent(event)) throw new Error('拒绝未授权的调用');
    if (!Array.isArray(items)) return 0;
    const normalized = normalizeInboxItems(items.slice(0, 50));
    const delivered = inboxNotifier.handleSnapshot({
      items: normalized,
      muted: desktopPreferences.inboxNotifications !== true,
      silent: desktopPreferences.inboxNotificationsSilent === true,
      windowBackgrounded: isMainWindowBackgrounded(),
    });
    return delivered.length;
  });

  ipcMain.handle('desktop:preferences-get', async (event) => {
    if (!isTrustedEvent(event)) throw new Error('拒绝未授权的调用');
    return { ...desktopPreferences };
  });

  ipcMain.handle('desktop:preferences-set', async (event, patch: unknown) => {
    if (!isTrustedEvent(event)) throw new Error('拒绝未授权的调用');
    return savePreferencesPatch(patch);
  });
}

function sendCommand(command: string): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.webContents.send('desktop:command', command);
}

// ------------------------------------------------------------ 应用菜单
function menuActions(): DesktopMenuActions {
  return {
    newChat: () => sendCommand('new-chat'),
    openSettings: () => sendCommand('open-settings'),
    checkUpdates: () => sendCommand('check-updates'),
    openDataDir: () => {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      void shell.openPath(DATA_DIR);
    },
    openLogsDir: () => {
      fs.mkdirSync(LOGS_DIR, { recursive: true });
      void shell.openPath(LOGS_DIR);
    },
    showAbout: () => void showAbout(),
  };
}

function titleBarOverlay(theme: 'dark' | 'light') {
  return { ...TITLE_BAR_COLORS[theme], height: TITLE_BAR_HEIGHT };
}

function notifyWindowState(): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.webContents.send('desktop:window-state', { maximized: mainWindow.isMaximized() });
}

function buildMenu(): void {
  if (process.platform === 'darwin') {
    Menu.setApplicationMenu(Menu.buildFromTemplate(buildMacMenuTemplate(menuActions())));
    return;
  }
  // Windows / Linux 不再常驻原生菜单栏：由标题条中的「文件」「帮助」按钮按需弹出。
  Menu.setApplicationMenu(null);
}

// ------------------------------------------------------------ 加载页（服务启动期间）
function loadingPage(): string {
  const html = [
    '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">',
    '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'">',
    '<meta name="color-scheme" content="dark"><title>StarUp</title>',
    '<style>',
    'html,body{height:100%;margin:0;background:#0b0d13;color:#e8ecf4;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif;}',
    '.wrap{height:100%;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:18px;}',
    '.mark{width:64px;height:64px;border-radius:18px;background:linear-gradient(135deg,#4678ee,#7c5cf5);display:flex;align-items:center;justify-content:center;box-shadow:0 16px 48px rgba(70,120,238,.35);}',
    '.mark svg{width:38px;height:38px;}',
    '.title{font-size:22px;font-weight:700;letter-spacing:.02em;}',
    '.sub{font-size:13px;color:#8f9bb3;display:flex;align-items:center;gap:10px;}',
    '.spinner{width:14px;height:14px;border-radius:50%;border:2px solid rgba(143,155,179,.28);border-top-color:#7ea2ff;animation:spin .8s linear infinite;}',
    '@keyframes spin{to{transform:rotate(360deg)}}',
    '</style></head><body><div class="wrap">',
    '<div class="mark"><svg viewBox="0 0 32 32" fill="none"><path d="M16 4l3.1 8.9L28 16l-8.9 3.1L16 28l-3.1-8.9L4 16l8.9-3.1z" fill="white"/></svg></div>',
    '<div class="title">StarUp</div>',
    '<div class="sub"><span class="spinner"></span><span>正在启动本地工作台…</span></div>',
    `</div></body></html>`,
  ].join('');
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}

// ------------------------------------------------------------ 会话安全策略
function configureSession(): void {
  const ses = session.defaultSession;
  const appOrigin = () => {
    try {
      return runtime ? new URL(runtime.url).origin : '';
    } catch {
      return '';
    }
  };
  const trusted = (url: string | undefined): boolean => {
    if (!url) return false;
    try {
      return new URL(url).origin === appOrigin();
    } catch {
      return false;
    }
  };
  const allowedPermissions = new Set(['media', 'notifications', 'clipboard-sanitized-write', 'fullscreen']);
  ses.setPermissionRequestHandler((_wc, permission, callback, details) => {
    const origin = (details as any)?.requestingUrl || (details as any)?.securityOrigin || '';
    callback(Boolean(appOrigin()) && trusted(origin) && allowedPermissions.has(permission));
  });
  ses.setPermissionCheckHandler((_wc, permission, requestingOrigin) => {
    return Boolean(appOrigin()) && trusted(requestingOrigin) && allowedPermissions.has(permission);
  });
  ses.webRequest.onHeadersReceived((details, callback) => {
    const headers = details.responseHeaders || {};
    const isApp = Boolean(runtime) && details.url.startsWith(`${runtime!.url}/`);
    const hasCsp = Object.keys(headers).some((k) => k.toLowerCase() === 'content-security-policy');
    if (isApp && !hasCsp) {
      headers['Content-Security-Policy'] = [
        [
          "default-src 'self'",
          "script-src 'self'",
          "style-src 'self' 'unsafe-inline'",
          "img-src 'self' data: blob: https:",
          "media-src 'self' blob: data:",
          "font-src 'self' data:",
          "connect-src 'self'",
          "worker-src 'self' blob:",
          "frame-src 'none'",
          "object-src 'none'",
          "base-uri 'self'",
          "form-action 'self'",
        ].join('; '),
      ];
    }
    callback({ responseHeaders: headers });
  });
}

// ------------------------------------------------------------ 主窗口
function createWindow(): BrowserWindow {
  const state = loadWindowState();
  mainWindowHidden = false;
  const isMac = process.platform === 'darwin';
  const isWindows = process.platform === 'win32';
  const win = new BrowserWindow({
    width: state.width,
    height: state.height,
    ...(state.x !== undefined && state.y !== undefined ? { x: state.x, y: state.y } : {}),
    minWidth: 960,
    minHeight: 640,
    show: false,
    title: APP_NAME,
    backgroundColor: '#0b0d13',
    icon: iconPath(),
    // Windows / Linux 使用自绘标题条：隐藏原生菜单栏，Windows 用原生窗口按钮覆盖层，
    // Linux 无边框并由渲染层提供最小化/最大化/关闭按钮；macOS 保留原生红绿灯。
    autoHideMenuBar: true,
    ...(isMac
      ? { titleBarStyle: 'hiddenInset' as const, trafficLightPosition: { x: 16, y: 16 } }
      : isWindows
        ? { titleBarStyle: 'hidden' as const, titleBarOverlay: titleBarOverlay('dark') }
        : { frame: false }),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      spellcheck: false,
      webviewTag: false,
      // 关闭到后台后窗口隐藏，禁止 Chromium 节流渲染层定时器，保证 SSE/轮询与任务状态上报继续工作。
      backgroundThrottling: false,
      devTools: IS_DEV || process.env.STARUP_DESKTOP_E2E === '1',
    },
  });
  mainWindow = win;
  win.on('maximize', notifyWindowState);
  win.on('unmaximize', notifyWindowState);
  win.once('ready-to-show', () => {
    if (!win.isDestroyed() && !mainWindowHidden) {
      win.show();
      if (state.isMaximized) win.maximize();
    }
  });
  win.on('close', (event) => {
    saveWindowState();
    const action = decideWindowCloseAction({ isQuitting, trayAvailable: isTrayReady() });
    if (action === 'close') {
      mainWindowHidden = false;
      return;
    }
    // 关闭按钮只隐藏窗口：应用、本地服务与运行中的任务继续在后台运行，托盘菜单「退出 StarUp」才真正退出。
    event.preventDefault();
    mainWindowHidden = true;
    try {
      if (win.isMinimized()) win.restore();
      win.hide();
    } catch (err) {
      console.warn('[desktop] 隐藏主窗口失败：', err);
    }
    console.log('[desktop] 主窗口已隐藏到后台；可通过托盘右键菜单「退出 StarUp」彻底退出');
    showBackgroundHintOnce();
  });
  win.on('closed', () => {
    if (mainWindow === win) {
      mainWindow = null;
      mainWindowHidden = false;
    }
    runningTaskCount = 0;
    applyPresence();
  });
  win.on('unresponsive', () => console.warn('[desktop] 窗口无响应'));
  win.webContents.on('render-process-gone', (_e, details) => {
    console.error('[desktop] 渲染进程退出：', details.reason, details.exitCode);
    if (details.reason !== 'clean-exit' && !cleanedUp) {
      dialog.showErrorBox('StarUp 页面异常退出', `页面进程意外退出（${details.reason}）。\n请重新启动 StarUp；如反复出现，请查看日志：\n${LOGS_DIR}`);
    }
  });
  win.webContents.on('will-attach-webview', (event) => event.preventDefault());
  win.webContents.on('will-navigate', (event, url) => {
    if (runtime) {
      try {
        if (new URL(url).origin === new URL(runtime.url).origin) return;
      } catch {
        /* fallthrough */
      }
    }
    event.preventDefault();
    if (/^https?:\/\//i.test(url) || url.startsWith('mailto:')) void openExternal(url);
  });
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (runtime) {
      try {
        if (new URL(url).origin === new URL(runtime.url).origin) {
          void win.loadURL(url);
          return { action: 'deny' };
        }
      } catch {
        /* fallthrough */
      }
    }
    if (/^https?:\/\//i.test(url) || url.startsWith('mailto:')) void openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('before-input-event', (event, input) => {
    const key = (input.key || '').toLowerCase();
    const modifier = input.control || input.meta;
    // Windows / Linux 没有常驻原生菜单，快捷键在这里补齐；macOS 由应用菜单的 accelerator 处理。
    if (!isMac && input.type === 'keyDown' && modifier && !input.alt && !input.shift) {
      if (key === 'n') {
        event.preventDefault();
        sendCommand('new-chat');
        return;
      }
      if (key === ',') {
        event.preventDefault();
        sendCommand('open-settings');
        return;
      }
    }
    if (!IS_DEV && process.env.STARUP_DESKTOP_E2E !== '1') {
      const block =
        key === 'f12' ||
        (modifier && input.shift && (key === 'i' || key === 'j' || key === 'c')) ||
        (input.control && key === 'u');
      if (block) event.preventDefault();
    }
  });
  return win;
}

// ------------------------------------------------------------ 静态加密主密钥（safeStorage）
const MASTER_KEY_FILE = path.join(USER_DATA_DIR, 'master.key');

function bestEffortChmod(file: string): void {
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    /* Windows 上 chmod 只是尽力而为；DPAPI 加密本身已绑定当前用户 */
  }
}

/** 旧版本/CLI 在数据目录生成的 32 字节十六进制密钥（存在且合法时沿用，保证历史密文可解密）。 */
function readLegacyKeyFile(): string | null {
  try {
    const raw = fs.readFileSync(path.join(DATA_DIR, '.secret.key'), 'utf8').trim();
    return /^[0-9a-fA-F]{64}$/.test(raw) ? raw.toLowerCase() : null;
  } catch {
    return null;
  }
}

/**
 * 用 Electron safeStorage（Windows DPAPI / macOS Keychain）保护静态加密主密钥：
 * - 首次启动生成随机 32 字节密钥，加密后写入 <userData>/master.key（base64 密文，权限 0600）；
 * - 若数据目录已有 .secret.key，则优先用它作为主密钥再加密保存，避免旧密文失效；
 * - safeStorage 不可用、密文损坏或任何异常时返回 null，由 server 回退到数据目录密钥文件。
 */
function resolveDesktopMasterKey(): { masterKey: string; masterKeySource: 'safeStorage' } | null {
  try {
    if (!safeStorage.isEncryptionAvailable()) {
      console.warn('[desktop] safeStorage 不可用，主密钥回退到数据目录 .secret.key');
      return null;
    }
    let masterKey: string | null = null;
    try {
      const stored = fs.readFileSync(MASTER_KEY_FILE, 'utf8').trim();
      const decrypted = safeStorage.decryptString(Buffer.from(stored, 'base64')).trim();
      if (/^[0-9a-fA-F]{64}$/.test(decrypted)) masterKey = decrypted.toLowerCase();
      else console.warn('[desktop] master.key 内容无效，将重新生成');
    } catch {
      /* 首次启动尚无 master.key */
    }
    if (!masterKey) {
      masterKey = readLegacyKeyFile() || crypto.randomBytes(32).toString('hex');
      const sealed = safeStorage.encryptString(masterKey);
      fs.mkdirSync(USER_DATA_DIR, { recursive: true });
      const tmp = `${MASTER_KEY_FILE}.tmp`;
      fs.writeFileSync(tmp, sealed.toString('base64'), { mode: 0o600 });
      bestEffortChmod(tmp);
      fs.renameSync(tmp, MASTER_KEY_FILE);
      bestEffortChmod(MASTER_KEY_FILE);
    }
    return { masterKey, masterKeySource: 'safeStorage' };
  } catch (err: any) {
    console.warn('[desktop] safeStorage 主密钥初始化失败，回退到数据目录 .secret.key：', err?.message || err);
    return null;
  }
}

// ------------------------------------------------------------ Windows 通知身份（AUMID 快捷方式）
function listStartMenuShortcuts(dir: string): string[] {
  const out: string[] = [];
  const walk = (current: string, depth: number): void => {
    if (depth > 3) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full, depth + 1);
      else if (entry.isFile() && /\.lnk$/i.test(entry.name)) out.push(full);
    }
  };
  walk(dir, 0);
  return out;
}

function readShortcutBytes(file: string): Buffer | null {
  try {
    return fs.readFileSync(file);
  } catch {
    return null;
  }
}

let notifyIdentityChecked = false;

/**
 * Windows 通知身份自愈（best-effort，不阻断启动）：
 * toast 顶栏的应用名称与图标来自「AUMID 相同的开始菜单快捷方式」。若别的快捷方式（例如指向 dev electron.exe 的
 * Electron.lnk）也声明了 com.starup.desktop，Windows 会把通知归到它名下；开始菜单缺少带 AUMID 的 StarUp 快捷方式时
 * 也会回退到进程 exe 的元数据（显示 Electron）。这里把用户级开始菜单里这类冲突快捷方式重命名为 .disabled（可逆），
 * 并在没有任何带 AUMID 的 StarUp 快捷方式时补建一条。非 Windows / E2E / 任一步失败都只写日志并跳过。
 */
function ensureWindowsNotifyIdentity(): void {
  if (notifyIdentityChecked) return;
  notifyIdentityChecked = true;
  if (process.platform !== 'win32' || IS_E2E || !gotLock) return;
  let plan: NotifyIdentityPlan | null = null;
  try {
    plan = planNotifyIdentityRepair({
      platform: process.platform,
      isE2E: IS_E2E,
      isPackaged: app.isPackaged,
      execPath: process.execPath,
      appPath: app.getAppPath(),
      iconFile: resolveNotificationIcon(),
      env: process.env,
      listShortcuts: listStartMenuShortcuts,
      readFile: readShortcutBytes,
    });
  } catch (err) {
    console.warn('[desktop] 检查 Windows 通知身份失败：', err);
    return;
  }
  if (!plan) return;

  for (const file of plan.disable) {
    try {
      const disabledPath = `${file}${DISABLED_SHORTCUT_SUFFIX}`;
      try {
        if (fs.existsSync(disabledPath)) fs.rmSync(disabledPath, { force: true });
      } catch {
        /* 旧备份清理失败不阻断重命名 */
      }
      fs.renameSync(file, disabledPath);
      console.log(`[desktop] 已停用抢占通知身份的快捷方式：${file} → ${path.basename(disabledPath)}`);
    } catch (err) {
      console.warn(`[desktop] 停用冲突快捷方式失败：${file}`, err);
    }
  }
  if (plan.unmanaged.length > 0) {
    console.warn(
      `[desktop] 系统级开始菜单存在占用 ${STARUP_AUMID} 的快捷方式（无写权限，未处理）：${plan.unmanaged.join('；')}`
    );
  }
  const createPlan = plan.create;
  if (!createPlan) return;
  try {
    execFile(
      'powershell.exe',
      buildShortcutScriptArgs(),
      {
        env: { ...process.env, ...buildShortcutScriptEnv(createPlan) },
        timeout: 30000,
        windowsHide: true,
        maxBuffer: 1024 * 1024,
      },
      (error, _stdout, stderr) => {
        if (error) {
          const detail = stderr ? `（${String(stderr).trim().slice(0, 300)}）` : '';
          console.warn(`[desktop] 补建通知身份快捷方式失败：${error.message || error}${detail}`);
          return;
        }
        console.log(`[desktop] 已注册 StarUp 通知身份快捷方式：${createPlan.lnkPath}`);
      }
    );
  } catch (err) {
    console.warn('[desktop] 启动通知身份注册脚本失败：', err);
  }
}

// ------------------------------------------------------------ 桌面令牌与常驻 runtime
/**
 * 桌面令牌持久化到 USER_DATA_DIR/desktop.token（权限 0600）：
 * 复用同一 runtime 实例与后续启动必须共用同一令牌（runtime 的鉴权中间件只认启动时的 authToken）。
 */
function loadOrCreateDesktopToken(): string {
  try {
    const raw = fs.readFileSync(DESKTOP_TOKEN_FILE, 'utf8').trim();
    if (/^[0-9a-f]{64}$/.test(raw)) {
      bestEffortChmod(DESKTOP_TOKEN_FILE);
      return raw;
    }
  } catch {
    /* 首次启动尚无令牌文件 */
  }
  const token = crypto.randomBytes(32).toString('hex');
  try {
    fs.mkdirSync(USER_DATA_DIR, { recursive: true });
    const tmp = `${DESKTOP_TOKEN_FILE}.tmp`;
    fs.writeFileSync(tmp, token, { mode: 0o600 });
    bestEffortChmod(tmp);
    fs.renameSync(tmp, DESKTOP_TOKEN_FILE);
    bestEffortChmod(DESKTOP_TOKEN_FILE);
  } catch (err) {
    console.warn('[desktop] 持久化桌面令牌失败，使用本次启动的临时令牌：', err);
  }
  return token;
}

/** 启动常驻 runtime 时轮转超过 5MB 的旧日志（保留一份 runtime.log.1）。 */
function rotateRuntimeLog(): void {
  try {
    fs.mkdirSync(LOGS_DIR, { recursive: true });
    const stat = fs.statSync(RUNTIME_LOG_FILE);
    if (stat.size > 5 * 1024 * 1024) fs.renameSync(RUNTIME_LOG_FILE, `${RUNTIME_LOG_FILE}.1`);
  } catch {
    /* 文件不存在或日志目录不可写：忽略 */
  }
}

/**
 * 以独立 detached 进程启动 runtime（process.execPath + ELECTRON_RUN_AS_NODE=1），
 * stdout/stderr 追加写入 LOGS_DIR/runtime.log，父进程退出后 runtime 仍在后台运行。
 */
function spawnRuntimeProcess(spec: RuntimeLaunchSpec): ChildProcess {
  let logFd: number | null = null;
  try {
    fs.mkdirSync(LOGS_DIR, { recursive: true });
    logFd = fs.openSync(RUNTIME_LOG_FILE, 'a');
  } catch {
    logFd = null;
  }
  try {
    const child = spawn(spec.command, spec.args, {
      env: spec.env ?? process.env,
      cwd: spec.cwd,
      detached: true,
      stdio: ['ignore', logFd === null ? 'ignore' : logFd, logFd === null ? 'ignore' : logFd],
      windowsHide: true,
    });
    // 出错时只记日志，由 RuntimeHost 的启动轮询统一超时报错。
    child.on('error', (err) => console.warn('[desktop] runtime 进程启动出错：', err));
    child.unref();
    return child;
  } finally {
    if (logFd !== null) {
      try {
        fs.closeSync(logFd);
      } catch {
        /* 关闭父进程持有的日志句柄失败不影响子进程 */
      }
    }
  }
}

/**
 * runtime 进程使用的可执行文件：
 * - 打包态：先把 Electron 引擎复制到 `<DATA_DIR>/runtimes/engine/<engineKey>/`（安装目录之外），
 *   安装器替换安装目录/结束同名 StarUp.exe 时不会波及仍在跑的旧 runtime（rolling 的前提）；
 * - 开发态或复制失败：回退 process.execPath。
 */
function runtimeExecutablePath(): string {
  // 只有 Windows 打包态需要副本：NSIS 安装器会结束/占用安装目录的 StarUp.exe；
  // macOS 替换 .app 后旧进程仍可继续运行（POSIX 允许已打开的可执行文件被替换），不需要复制。
  if (!app.isPackaged || process.platform !== 'win32') return process.execPath;
  try {
    const engine = ensureRuntimeEngine({
      sourceDir: path.dirname(process.execPath),
      engineRoot: path.join(DATA_DIR, 'runtimes', 'engine'),
      engineKey: runtimeEngineKey(process.versions.electron),
      executableName: path.basename(process.execPath),
    });
    if (engine.created) console.log(`[desktop] 已复制 runtime 引擎副本：${engine.dir}`);
    runtimeEngineIsolated = true;
    return engine.executablePath;
  } catch (err) {
    runtimeEngineIsolated = false;
    console.warn('[desktop] 复制 runtime 引擎副本失败，回退安装目录可执行文件：', err);
    return process.execPath;
  }
}

/**
 * 创建 RuntimeHost：版本化快照来源为当前安装包根目录（app.getAppPath()，打包态即 app.asar），
 * 主密钥与桌面令牌只通过环境变量传给 runtime（命令行不出现密钥）。
 */
function createRuntimeHost(masterKey: { masterKey: string; masterKeySource: 'safeStorage' } | null): RuntimeHostLike {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ELECTRON_RUN_AS_NODE: '1',
    STARUP_DESKTOP_TOKEN: desktopToken,
    ...(masterKey
      ? { STARUP_MASTER_KEY: masterKey.masterKey, STARUP_MASTER_KEY_SOURCE: masterKey.masterKeySource }
      : {}),
  };
  const sourceRoot = process.env.STARUP_RUNTIME_SOURCE_ROOT
    ? path.resolve(process.env.STARUP_RUNTIME_SOURCE_ROOT)
    : app.getAppPath();
  return new RuntimeHost({
    dataDir: DATA_DIR,
    version: APP_VERSION,
    sourceRoot,
    desktopToken,
    host: '127.0.0.1',
    port: 0,
    log: (message: string) => console.warn(message),
    launch: (bundleDir: string, args: string[]) => {
      const spec = nodeRuntimeLaunchSpec(bundleDir, [...args, '--desktop'], env, runtimeExecutablePath());
      return spawnRuntimeProcess(spec);
    },
  });
}

/** 桌面令牌 + runtime 根地址构造控制接口客户端；runtime 未就绪时返回 null。 */
function createRuntimeClient(): RuntimeHttpClient | null {
  if (!runtime || !desktopToken) return null;
  return new RuntimeHttpClient({ baseUrl: runtime.url, desktopToken });
}

/**
 * 托盘「退出并停止全部任务」：先让常驻 runtime 进入 pause-at-boundary drain（运行中任务在安全点暂停），
 * 等 runtime 进程退出（最多 10 秒），仍在则强制结束其 pid，最后退出界面。
 */
async function stopRuntimeAndQuit(): Promise<void> {
  if (stoppingRuntime) return;
  stoppingRuntime = true;
  console.log('[desktop] 退出并停止全部任务：请求 runtime 暂停任务并停止…');
  try {
    if (runtime) {
      const client = new RuntimeHttpClient({ baseUrl: runtime.url, desktopToken });
      await client.drain('pause-at-boundary', 8000);
    } else if (runtimeHost) {
      await runtimeHost.drainAll('pause-at-boundary');
    }
  } catch (err) {
    console.warn('[desktop] 通知 runtime 停止失败，将直接结束进程：', err);
  }
  const host = runtimeHost;
  const deadline = Date.now() + 10_000;
  while (host && Date.now() < deadline) {
    let live: RuntimeInstanceLike[] = [];
    try {
      live = host.listLive();
    } catch {
      live = [];
    }
    if (live.length === 0) break;
    await new Promise<void>((resolve) => setTimeout(resolve, 300));
  }
  try {
    for (const inst of host ? host.listLive() : []) {
      try {
        process.kill(inst.pid);
        console.log(`[desktop] 强制结束 runtime 进程 pid=${inst.pid}`);
      } catch {
        /* 进程已退出或无权限，忽略 */
      }
    }
  } catch {
    /* 列出实例失败不影响退出 */
  }
  isQuitting = true;
  app.quit();
}

// ------------------------------------------------------------ 运行时启动失败的诊断降级
function describeStartupFailure(error: unknown): RuntimeStartupFailureInfo {
  return describeRuntimeStartupFailure({
    error,
    dataDir: DATA_DIR,
    logsDir: LOGS_DIR,
    version: APP_VERSION,
  });
}

/** 把诊断页（data URL）载入主窗口；失败只记日志，不抛异常。 */
async function showRuntimeFailurePage(win: BrowserWindow | null, failure: RuntimeStartupFailureInfo): Promise<void> {
  if (!win || win.isDestroyed()) return;
  try {
    await win.loadURL(runtimeFailurePageUrl(failure));
  } catch (err) {
    console.error('[desktop] 加载运行时启动失败诊断页失败：', err);
  }
}

/** 运行时就绪后的应用导航与尾部启动逻辑（boot 与诊断页重试共用）。 */
async function navigateToApp(win: BrowserWindow): Promise<void> {
  if (!runtime || win.isDestroyed()) return;
  // 用持久化令牌导航；后端校验后写入 HttpOnly Cookie 并 302 去掉地址栏中的令牌。
  const bootUrl = `${runtime.url}/?desktop_token=${encodeURIComponent(desktopToken)}`;
  try {
    await win.loadURL(bootUrl);
  } catch (err: any) {
    // 主动取消的导航（如同时发起下一次 loadURL）可忽略；其他错误记录并展示日志入口。
    console.warn('[desktop] 加载工作台失败：', err?.message || err);
    if (!win.isDestroyed()) {
      await messageBox({ type: 'error', title: 'StarUp', message: '加载工作台页面失败', detail: `请查看日志：${LOGS_DIR}\n${err?.message || ''}`, buttons: ['好的'], noLink: true });
    }
  }
  sendUpdateState();
  startAutoUpdateChecks();
}

/**
 * 启动常驻 runtime 并导航到工作台（boot 与诊断页「重试启动」共用）。
 * 失败时不再弹窗退出：记录完整错误（含 stack）并把诊断页载入窗口（可重试 / 退出），应用保持存活。
 * 返回是否成功进入应用。
 */
async function startRuntimeAndNavigate(
  win: BrowserWindow,
  options: { showLoadingPage?: boolean } = {}
): Promise<boolean> {
  if (runtimeStarting) return false;
  runtimeStarting = true;
  runtimeStartError = '';
  if (options.showLoadingPage) {
    try {
      await win.loadURL(loadingPage());
    } catch {
      /* 加载页失败不阻断重试 */
    }
  }
  let outcome: RuntimeStartupOutcome<EnsureRuntimeResult>;
  try {
    const masterKey = resolveDesktopMasterKey();
    const host = createRuntimeHost(masterKey);
    runtimeHost = host;
    // 复用同版本常驻 runtime；否则拉起新版本 runtime 并自动给旧版本发 drain(finish-tasks)。
    outcome = await runRuntimeStartup(
      () => host.ensureRuntime(),
      (error) => describeStartupFailure(error)
    );
  } catch (error) {
    outcome = { ok: false, failure: describeStartupFailure(error), error };
  }
  runtimeStarting = false;
  if (!outcome.ok) {
    runtimeStartError = outcome.failure.message;
    const detail = outcome.error instanceof Error && outcome.error.stack ? outcome.error.stack : outcome.error;
    console.error('[desktop] 运行时启动失败：', detail);
    await showRuntimeFailurePage(win, outcome.failure);
    return false;
  }
  const ensured = outcome.runtime;
  // 隔离判定以事实为准：复用已存活实例（本次没有 launch）时，从实例记录里的可执行文件路径判断
  // 它是否跑在 <DATA_DIR>/runtimes/engine 的引擎副本上（Windows 打包态 rolling 的前提）。
  runtimeEngineIsolated = isRuntimeEngineExecutable(
    ensured.instance?.executablePath,
    path.join(DATA_DIR, 'runtimes', 'engine')
  );
  runtime = {
    runtimeId: ensured.runtimeId,
    version: ensured.version,
    url: ensured.url,
    port: ensured.port,
    reused: ensured.reused,
  };
  console.log(
    `[desktop] StarUp ${APP_VERSION} 运行时已${ensured.reused ? '复用' : '启动'}：${ensured.url}` +
      `（runtimeId=${ensured.runtimeId}，数据目录：${DATA_DIR}）`
  );
  if (ensured.drained.length > 0) {
    console.log(`[desktop] 已通知旧版本 runtime 跑完手上任务后退出：${ensured.drained.join(', ')}`);
  }
  await navigateToApp(win);
  return true;
}

/**
 * 诊断页「重试启动」：重新走 createRuntimeHost + ensureRuntime；
 * 失败时刷新诊断页错误信息，绝不抛未捕获异常。
 */
async function retryRuntimeStartup(): Promise<boolean> {
  const win = mainWindow;
  if (!win || win.isDestroyed() || runtimeStarting) return false;
  if (runtime) {
    await navigateToApp(win);
    return true;
  }
  return startRuntimeAndNavigate(win, { showLoadingPage: true });
}

// ------------------------------------------------------------ 启动与退出
async function boot(): Promise<void> {
  await app.whenReady();
  if (!gotLock) return;
  ensureWindowsNotifyIdentity();
  desktopPreferences = loadDesktopPreferences(DESKTOP_PREFERENCES_FILE);
  trayHintTracker = createTrayHintTracker(resolveTrayHintMarkerPath(USER_DATA_DIR));
  runningTaskCount = 0;
  applyPresence();
  if (process.platform === 'darwin') {
    try {
      app.setAboutPanelOptions({
        applicationName: APP_NAME,
        applicationVersion: APP_VERSION,
        version: APP_VERSION,
        copyright: '本地优先的 AI 开发团队控制台',
      });
    } catch {
      /* ignore */
    }
  }
  desktopToken = loadOrCreateDesktopToken();
  rotateRuntimeLog();
  let win: BrowserWindow;
  try {
    win = createWindow();
  } catch (err) {
    console.error('[desktop] 创建窗口失败：', err);
    dialog.showErrorBox('StarUp 启动失败', `无法创建应用窗口。\n${(err as Error)?.message || err}`);
    app.quit();
    return;
  }
  registerIpc();
  configureSession();
  buildMenu();
  createTray();
  try {
    await win.loadURL(loadingPage());
  } catch {
    /* 加载页失败不阻断启动 */
  }
  if (!win.isVisible() && !mainWindowHidden) win.show();

  await startRuntimeAndNavigate(win);
}

/**
 * 退出界面时的清理（同步）：只释放界面侧持有的资源。
 * 常驻 runtime 不在此时关闭——任务继续在后台运行，下次启动会复用同一 runtime；
 * 需要连任务一起停止时走「退出并停止全部任务」（见 stopRuntimeAndQuit）。
 */
function cleanup(): void {
  if (cleanedUp) return;
  cleanedUp = true;
  releasePresence();
}

if (gotLock) {
  app.on('second-instance', () => {
    showAndFocusMainWindow();
  });

  app.on('before-quit', () => {
    // 进入真实退出流程：放行窗口关闭并移除托盘；不阻塞等待、不关闭常驻 runtime。
    isQuitting = true;
    destroyTray();
    destroyTrayMenuWindow();
    cleanup();
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });

  app.on('activate', () => {
    // macOS：点击 Dock 图标时恢复已隐藏的主窗口；窗口确实不存在时才重建。
    if (mainWindow && !mainWindow.isDestroyed()) {
      showAndFocusMainWindow();
      return;
    }
    if (runtime) {
      const win = createWindow();
      void win.loadURL(`${runtime.url}/`);
    }
  });

  app
    .whenReady()
    .then(() => boot())
    .catch((err) => {
      console.error('[desktop] 启动异常：', err);
      try {
        dialog.showErrorBox('StarUp 启动失败', `${err?.message || err}\n\n日志目录：${LOGS_DIR}`);
      } catch {
        /* ignore */
      }
      app.quit();
    });
}

export { parseSemver, compareSemver };
