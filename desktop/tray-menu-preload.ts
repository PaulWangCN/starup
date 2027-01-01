/**
 * StarUp 桌面端自绘托盘菜单预加载脚本（sandbox: true）。
 * 只通过 contextBridge 暴露经过白名单约束的最小桥接 API（window.starupTrayMenu），
 * 不暴露 ipcRenderer / require / fs。
 *
 * IPC 约定（与主进程托盘菜单窗口协作）：
 * - 主进程 → 页面：'tray-menu:update'（payload = { theme: 'light' | 'dark', items: Array<{ type: 'separator' } | { type: 'item', id: string, label: string }> }）
 * - 页面 → 主进程：'tray-menu:ready'、'tray-menu:action'（仅 'show' | 'check-updates' | 'quit-stop-tasks' | 'quit'）、'tray-menu:close'
 * - 页面 → 主进程 invoke：'tray-menu:measure'（{ width, height }，数值有限并 clamp 到 1..2000）
 */
import { contextBridge, ipcRenderer } from 'electron';

/** 托盘菜单允许触发的动作白名单。 */
const TRAY_MENU_ACTIONS = ['show', 'check-updates', 'quit-stop-tasks', 'quit'] as const;
type TrayMenuAction = (typeof TRAY_MENU_ACTIONS)[number];

/** 菜单窗口尺寸：必须有限，并 clamp 到 1..2000 的整数像素。 */
function clampMenuDimension(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 1;
  const rounded = Math.round(value);
  if (rounded < 1) return 1;
  if (rounded > 2000) return 2000;
  return rounded;
}

function sanitizeMenuDimension(input: unknown): { width: number; height: number } {
  const record = input && typeof input === 'object' && !Array.isArray(input) ? (input as Record<string, unknown>) : {};
  return {
    width: clampMenuDimension(record.width),
    height: clampMenuDimension(record.height),
  };
}

function sanitizeTrayMenuAction(id: unknown): TrayMenuAction | null {
  if (typeof id !== 'string') return null;
  return (TRAY_MENU_ACTIONS as readonly string[]).includes(id) ? (id as TrayMenuAction) : null;
}

const bridge = {
  /** 订阅主进程推送的菜单更新（主题 + 菜单项），返回取消订阅函数。 */
  onUpdate: (handler: (payload: unknown) => void): (() => void) => {
    if (typeof handler !== 'function') return () => undefined;
    const listener = (_event: unknown, payload: unknown) => {
      if (!payload || typeof payload !== 'object') return;
      try {
        handler(payload);
      } catch {
        /* 页面回调异常不影响主进程 */
      }
    };
    ipcRenderer.on('tray-menu:update', listener);
    return () => {
      ipcRenderer.removeListener('tray-menu:update', listener);
    };
  },

  /** 页面就绪：通知主进程可以推送主题与菜单项。 */
  ready: (): void => {
    ipcRenderer.send('tray-menu:ready');
  },

  /** 渲染后上报内容尺寸（documentElement 尺寸），主进程据此调整菜单窗口大小。 */
  measure: (size?: { width?: number; height?: number }): Promise<unknown> =>
    ipcRenderer.invoke('tray-menu:measure', sanitizeMenuDimension(size)),

  /** 选择菜单项：仅允许白名单动作，其它 id 直接丢弃。 */
  select: (id: string): void => {
    const action = sanitizeTrayMenuAction(id);
    if (!action) return;
    ipcRenderer.send('tray-menu:action', action);
  },

  /** 请求关闭菜单窗口（Escape / 失焦）。 */
  close: (): void => {
    ipcRenderer.send('tray-menu:close');
  },
};

try {
  contextBridge.exposeInMainWorld('starupTrayMenu', Object.freeze(bridge));
} catch {
  /* contextIsolation 未启用时不应发生；静默失败不阻断页面 */
}
