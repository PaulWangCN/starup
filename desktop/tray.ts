/**
 * 桌面端托盘与关闭行为纯逻辑（不依赖 electron 运行时，可离线单测）。
 *
 * 约定：
 * - 点击窗口关闭按钮（Windows 右上角 X / macOS 红色按钮）默认只把窗口隐藏到后台，
 *   应用与本地服务继续运行；只有真正退出（托盘菜单「退出 StarUp」、Cmd+Q、菜单退出、
 *   更新安装重启）才放行窗口关闭；
 * - 托盘图标不可用时降级回「关闭即退出」，避免窗口被隐藏后用户无法恢复；
 * - 首次隐藏到后台时提示一次如何彻底退出（标记持久化在 userData）。
 */
import * as fs from 'fs';
import * as path from 'path';

// ------------------------------------------------------------ 关闭动作判定
export type WindowCloseAction = 'hide' | 'close';

export interface WindowCloseDecisionInput {
  /** 应用是否处于真正的退出流程（before-quit / 托盘退出 / 更新重启）。 */
  isQuitting: boolean;
  /** 托盘是否可用；显式 false 时隐藏后无法恢复，退化为真正关闭。省略按可用处理。 */
  trayAvailable?: boolean;
}

export function decideWindowCloseAction(input: WindowCloseDecisionInput): WindowCloseAction {
  if (input.isQuitting) return 'close';
  if (input.trayAvailable === false) return 'close';
  return 'hide';
}

// ------------------------------------------------------------ 托盘菜单与文案
export const TRAY_TOOLTIP = 'StarUp';

export type TrayMenuAction = 'show' | 'check-updates' | 'quit-stop-tasks' | 'quit';

export type TrayMenuEntry =
  | { type: 'separator' }
  | { type: 'item'; id: TrayMenuAction; label: string };

const TRAY_MENU: ReadonlyArray<TrayMenuEntry> = Object.freeze([
  Object.freeze({ type: 'item' as const, id: 'show' as const, label: '显示主窗口' }),
  Object.freeze({ type: 'item' as const, id: 'check-updates' as const, label: '检查更新…' }),
  Object.freeze({ type: 'separator' as const }),
  Object.freeze({ type: 'item' as const, id: 'quit-stop-tasks' as const, label: '退出并停止全部任务' }),
  Object.freeze({ type: 'item' as const, id: 'quit' as const, label: '退出 StarUp' }),
]);

/**
 * 托盘（Windows 通知区 / macOS 菜单栏）右键菜单模板；
 * 顺序：显示主窗口、检查更新…、退出并停止全部任务、退出 StarUp（只退出界面，后台任务继续运行）。
 */
export function buildTrayMenuTemplate(): TrayMenuEntry[] {
  return TRAY_MENU.map((entry) => (entry.type === 'separator' ? { type: 'separator' } : { type: 'item', id: entry.id, label: entry.label }));
}

/** 首次隐藏到后台时的提示文案（按平台给出退出方式）。 */
export function buildBackgroundHint(platform: string): { title: string; body: string } {
  const title = 'StarUp 仍在后台运行';
  const body =
    platform === 'darwin'
      ? '任务与本地服务会继续进行。「退出 StarUp」只关闭界面（后台任务继续运行）；需要连任务一起停止时，请点击菜单栏中的 StarUp 图标并选择「退出并停止全部任务」。'
      : '任务与本地服务会继续进行。右键点击系统托盘中的 StarUp 图标：「退出 StarUp」只关闭界面（后台任务继续运行），「退出并停止全部任务」会先停止任务再退出。';
  return { title, body };
}

// ------------------------------------------------------------ 托盘图标
export interface TrayIconCandidateInput {
  platform: string;
  isDev: boolean;
  /** 开发态仓库根目录（app.getAppPath()）。 */
  appPath: string;
  /** 打包态资源目录（process.resourcesPath）。 */
  resourcesPath: string;
}

/**
 * 托盘图标候选路径（按优先级）：
 * - 开发态：<appPath>/build/icon.*；打包态：<resourcesPath>/icon.*（与 electron-builder extraResources 对应）；
 * - Windows 优先 .ico（多尺寸清晰），其它平台优先 .png。
 */
export function trayIconCandidates(input: TrayIconCandidateInput): string[] {
  const base = input.isDev ? path.join(input.appPath, 'build') : input.resourcesPath;
  const files =
    input.platform === 'win32' ? ['icon.ico', 'icon.png'] : ['icon.png', 'icon.ico'];
  return files.map((file) => path.join(base, file));
}

/** 按候选顺序返回第一个存在的文件；都不存在返回 null。 */
export function pickFirstExistingPath(
  candidates: readonly string[],
  exists: (file: string) => boolean = (file) => {
    try {
      return fs.existsSync(file);
    } catch {
      return false;
    }
  }
): string | null {
  for (const candidate of candidates) {
    try {
      if (candidate && exists(candidate)) return candidate;
    } catch {
      /* 单个候选探测失败继续下一个 */
    }
  }
  return null;
}

/** 托盘图标目标像素：macOS 菜单栏 16，Windows 托盘 PNG 用 32（系统按 DPI 缩放）。 */
export function trayIconSize(platform: string): number {
  return platform === 'darwin' ? 16 : 32;
}

/** Windows 的 .ico 自带多尺寸，直接使用；其余位图统一缩放到托盘尺寸。 */
export function shouldResizeTrayIcon(platform: string, filePath: string): boolean {
  return !(platform === 'win32' && /\.ico$/i.test(filePath || ''));
}

// ------------------------------------------------------------ 首次隐藏提示去重
export const TRAY_HINT_MARKER_FILENAME = 'tray-hint-shown';

export function resolveTrayHintMarkerPath(userDataDir: string): string {
  const dir = typeof userDataDir === 'string' ? userDataDir.trim() : '';
  return path.join(dir || '.', TRAY_HINT_MARKER_FILENAME);
}

export interface TrayHintTrackerDeps {
  exists?: (file: string) => boolean;
  writeMarker?: (file: string) => void;
}

export interface TrayHintTracker {
  /** 第一次调用返回 true（本轮应弹提示），之后与本进程内都返回 false。 */
  claim(): boolean;
}

/**
 * 首次隐藏提示去重：标记文件已存在或本进程已提示过则返回 false；
 * 写入标记失败不影响本进程内「只提示一次」的语义，绝不抛错。
 */
export function createTrayHintTracker(
  markerPath: string,
  deps: TrayHintTrackerDeps = {}
): TrayHintTracker {
  const safePath = typeof markerPath === 'string' ? markerPath.trim() : '';
  const exists =
    deps.exists ||
    ((file: string) => {
      try {
        return fs.existsSync(file);
      } catch {
        return false;
      }
    });
  const writeMarker =
    deps.writeMarker ||
    ((file: string) => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, new Date().toISOString(), 'utf8');
    });
  let claimed = false;
  return {
    claim(): boolean {
      if (claimed) return false;
      claimed = true;
      if (!safePath) return true;
      try {
        if (exists(safePath)) return false;
      } catch {
        /* 读失败按尚未提示处理 */
      }
      try {
        writeMarker(safePath);
      } catch {
        /* 写失败不阻断提示，也不影响本进程内只提示一次 */
      }
      return true;
    },
  };
}

// ------------------------------------------------------------ 兜底图标
/**
 * 所有图标候选都不存在时使用的 16×16 RGBA PNG（圆角渐变方块 + 白色星芒），base64 内嵌，
 * 保证裁剪/缺资源环境下托盘图标仍有内容而不是空图。
 */
export const TRAY_FALLBACK_ICON_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAA00lEQVR42qXT62rCQBQE4Hm7ihRFlOI9jVWj9RZjRfQ98qKBPWf/jSy4IBJTY+b/t8MeGHwcDWp/Jq0fTPaZGDb2hs1Y2NoJ2zthZyv82gi7a2F/JRz8CkdLyYKFpGGk8JglMIOFMIyUk7mmKNl8jzmdaYYKmPOpElVw9KNEFbycKFGEfZ7hVajEf9gnD2++lXgF+zzirXug6M8+ec0Ox4ESRQcranY4GSvx6rXz8GFkiSr4OLTEbRhv4dPAZrit6h3Mc9+mcJN0q3LDKNPs8KVncQU4WslrhQaWJwAAAABJRU5ErkJggg==';
