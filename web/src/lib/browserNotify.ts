/// <reference lib="dom" />
/**
 * Web 控制台浏览器通知（仅非桌面端；桌面端由 Electron 原生通知承担）。
 *
 * - `decideBrowserNotifications`：纯函数，按稳定 key 去重并返回规范化条目、本次应通知条目与新的已见 key 集合；
 *   仅当页面隐藏（hidden）且用户已开启（enabled）且权限为 granted 时产生通知。
 * - `readBrowserNotifyEnabled` / `writeBrowserNotifyEnabled`：`localStorage['starup.browserNotify']`，默认 off。
 * - `showBrowserNotification`：发送浏览器 Notification，点击时聚焦窗口并跳转：
 *   targetKind==='chat' && sessionId → /chat/:sessionId；否则有 taskId → /tasks/:taskId；再否则 /inbox。
 * - 所有浏览器 API 访问都做存在性判断，异常一律吞掉，不影响主流程。
 */
import { navigate } from '../router';

export const BROWSER_NOTIFY_STORAGE_KEY = 'starup.browserNotify';
export const BROWSER_NOTIFY_TITLE_MAX = 120;
export const BROWSER_NOTIFY_BODY_MAX = 240;
export const BROWSER_NOTIFY_DEFAULT_TITLE = 'StarUp · 待你处理';

export interface BrowserNotifyItem {
  /** 稳定去重 key（默认取 id） */
  key: string;
  id: string;
  title: string;
  body: string;
  taskId?: string;
  sessionId?: string;
  targetKind?: 'task' | 'chat';
}

export interface BrowserNotifyOptions {
  /** 页面是否处于隐藏状态（document.visibilityState === 'hidden'） */
  hidden?: boolean;
  /** 用户是否已开启浏览器通知 */
  enabled?: boolean;
  /** 当前通知权限（'granted' 才允许发送） */
  permission?: string | null;
}

export interface BrowserNotifyDecision {
  /** 规范化后的当前快照（按 key 去重） */
  items: BrowserNotifyItem[];
  /** 本次应弹出的通知（按快照顺序，仅新 key） */
  notifications: BrowserNotifyItem[];
  /** 收敛后的已见 key 集合（仅包含当前快照中的 key） */
  nextSeenKeys: string[];
}

function toTrimmedString(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return '';
}

function singleLine(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

/** 按 Unicode 码点截断，超长时保留末尾省略号。 */
export function truncateBrowserNotifyText(text: string, max: number): string {
  const chars = Array.from(text);
  if (!Number.isFinite(max) || max <= 0) return '';
  if (chars.length <= max) return text;
  if (max === 1) return '…';
  return chars.slice(0, max - 1).join('').trimEnd() + '…';
}

/** 从 `GET /api/inbox` 的 InboxView 取扁平的条目列表：优先 items，否则展开 groups[].items。 */
export function collectBrowserInboxItems(view: unknown): unknown[] {
  if (!view || typeof view !== 'object') return [];
  const record = view as { items?: unknown; groups?: unknown };
  if (Array.isArray(record.items)) return record.items;
  if (!Array.isArray(record.groups)) return [];
  const flat: unknown[] = [];
  for (const group of record.groups) {
    if (!group || typeof group !== 'object') continue;
    const items = (group as { items?: unknown }).items;
    if (Array.isArray(items)) flat.push(...items);
  }
  return flat;
}

/** 规范化收件箱条目：跳过无效项、按 key 去重、折叠空白并截断（标题 120 / 正文 240）。 */
export function normalizeBrowserNotifyItems(
  items: unknown,
  options: { titleMax?: number; bodyMax?: number; fallbackTitle?: string } = {},
): BrowserNotifyItem[] {
  if (!Array.isArray(items)) return [];
  const titleMax = options.titleMax && options.titleMax > 0 ? options.titleMax : BROWSER_NOTIFY_TITLE_MAX;
  const bodyMax = options.bodyMax && options.bodyMax > 0 ? options.bodyMax : BROWSER_NOTIFY_BODY_MAX;
  const fallbackTitle = options.fallbackTitle || BROWSER_NOTIFY_DEFAULT_TITLE;

  const seen = new Set<string>();
  const normalized: BrowserNotifyItem[] = [];
  for (const raw of items) {
    if (!raw || typeof raw !== 'object') continue;
    const record = raw as Record<string, unknown>;
    const id = toTrimmedString(record.id);
    if (!id) continue;
    const key = toTrimmedString(record.key) || id;
    if (seen.has(key)) continue;
    seen.add(key);

    const taskTitle = singleLine(toTrimmedString(record.taskTitle));
    const summary = singleLine(toTrimmedString(record.summary));
    const detail = singleLine(toTrimmedString(record.detail));
    const titleSource = taskTitle || summary || detail || fallbackTitle;
    const bodySource = summary && summary !== titleSource ? summary : detail !== titleSource ? detail : '';
    const taskId = toTrimmedString(record.taskId);
    const sessionId = toTrimmedString(record.sessionId);
    const targetKind =
      record.targetKind === 'chat' ? 'chat' : record.targetKind === 'task' ? 'task' : undefined;

    const item: BrowserNotifyItem = {
      key,
      id,
      title: truncateBrowserNotifyText(titleSource, titleMax),
      body: truncateBrowserNotifyText(bodySource, bodyMax),
    };
    if (taskId) item.taskId = taskId;
    if (sessionId) item.sessionId = sessionId;
    if (targetKind) item.targetKind = targetKind;
    normalized.push(item);
  }
  return normalized;
}

/**
 * 决定本次快照应弹哪些浏览器通知。
 * 仅当 hidden === true && enabled === true && permission === 'granted' 时为「不在 prevSeenKeys 中」的新 key 产生通知；
 * nextSeenKeys 始终收敛为当前快照的 key（目消失后再出现可重新通知）。
 */
export function decideBrowserNotifications(
  prevSeenKeys: Iterable<string> | null | undefined,
  items: unknown,
  options: BrowserNotifyOptions | null | undefined = {},
): BrowserNotifyDecision {
  const normalized = normalizeBrowserNotifyItems(items);
  const seen = new Set<string>();
  if (prevSeenKeys) {
    for (const key of prevSeenKeys) {
      if (typeof key === 'string' && key) seen.add(key);
    }
  }
  const nextSeenKeys = normalized.map((item) => item.key);
  const allow = options?.hidden === true && options?.enabled === true && options?.permission === 'granted';
  const notifications = allow ? normalized.filter((item) => !seen.has(item.key)) : [];
  return { items: normalized, notifications, nextSeenKeys };
}

/** 计算通知点击后的跳转路径。 */
export function browserNotificationTarget(
  item: Pick<BrowserNotifyItem, 'targetKind' | 'sessionId' | 'taskId'> | null | undefined,
): string {
  if (!item) return '/inbox';
  if (item.targetKind === 'chat' && item.sessionId) return `/chat/${encodeURIComponent(item.sessionId)}`;
  if (item.taskId) return `/tasks/${encodeURIComponent(item.taskId)}`;
  return '/inbox';
}

/** 读取用户偏好：默认 off；存储不可用时返回 false。 */
export function readBrowserNotifyEnabled(): boolean {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return false;
    return window.localStorage.getItem(BROWSER_NOTIFY_STORAGE_KEY) === 'on';
  } catch {
    return false;
  }
}

/** 写入用户偏好（'on' | 'off'）；存储不可用时静默忽略。 */
export function writeBrowserNotifyEnabled(enabled: boolean): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    window.localStorage.setItem(BROWSER_NOTIFY_STORAGE_KEY, enabled ? 'on' : 'off');
  } catch {
    /* 隐私模式等存储不可用场景：静默降级 */
  }
}

/** 当前环境是否支持浏览器 Notification。 */
export function browserNotificationSupported(): boolean {
  try {
    return typeof window !== 'undefined' && typeof window.Notification === 'function';
  } catch {
    return false;
  }
}

/** 当前通知权限：不支持时返回 'unsupported'。 */
export function currentNotificationPermission(): NotificationPermission | 'unsupported' {
  try {
    if (typeof window === 'undefined' || typeof window.Notification !== 'function') return 'unsupported';
    return window.Notification.permission;
  } catch {
    return 'unsupported';
  }
}

/** 请求通知权限（必须在用户手势中调用）；失败/不支持返回 'denied'。 */
export async function requestBrowserNotificationPermission(): Promise<NotificationPermission | 'unsupported'> {
  try {
    if (typeof window === 'undefined' || typeof window.Notification !== 'function') return 'unsupported';
    if (window.Notification.permission !== 'default') return window.Notification.permission;
    return await window.Notification.requestPermission();
  } catch {
    return 'denied';
  }
}

/**
 * 弹出浏览器通知；点击时关闭通知、聚焦窗口并跳转到条目目标。
 * 环境不支持、权限未授予或构造失败时返回 false（安全降级，不抛错）。
 */
export function showBrowserNotification(item: BrowserNotifyItem | null | undefined): boolean {
  if (!item || typeof item !== 'object') return false;
  try {
    if (typeof window === 'undefined' || typeof window.Notification !== 'function') return false;
    if (window.Notification.permission !== 'granted') return false;
    const notification = new window.Notification(item.title || BROWSER_NOTIFY_DEFAULT_TITLE, {
      body: item.body || '',
      tag: item.key,
    });
    notification.onclick = () => {
      try {
        notification.close();
      } catch {
        /* 关闭失败不影响跳转 */
      }
      try {
        window.focus();
      } catch {
        /* 聚焦失败不影响跳转 */
      }
      try {
        navigate(browserNotificationTarget(item));
      } catch {
        /* 路由异常不影响主流程 */
      }
    };
    return true;
  } catch {
    return false;
  }
}
