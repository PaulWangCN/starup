/**
 * 桌面顺手包 · 收件箱桌面通知纯逻辑（不依赖 electron 运行时，可离线单测）。
 *
 * 语义：
 * - normalizeInboxItems：把任意来源的收件箱条目规范化（id/key 去重、title/body 折叠空白并截断）。
 * - decideInboxNotifications：仅在窗口隐藏/未聚焦且未静音时，为「不在已见集合中的 key」产生通知；
 *   nextSeenKeys 始终收敛为当前快照的 key，因此条目消失后会从见证集合移除，再次出现时可重新通知。
 * - createInboxNotifier：组合上述逻辑并调用注入的 notify；点击通知时显示/聚焦主窗口；
 *   若注入 openTarget(item) 则按条目目标直达（任务/会话），否则回退 openInbox(item)；
 *   notify 抛错或返回 false（Notification 不支持等）时安全降级，不影响主进程。
 */

export const INBOX_NOTIFICATION_TITLE_MAX = 120;
export const INBOX_NOTIFICATION_BODY_MAX = 240;
export const DEFAULT_INBOX_NOTIFICATION_TITLE = '新收件箱事项';

export interface InboxNotificationItem {
  /** 稳定去重 key（默认取 id，也允许条目显式提供） */
  key: string;
  id: string;
  title: string;
  body: string;
  /** 归属任务 id（点击通知后发送 open-task:<id>） */
  taskId?: string;
  /** 对话类条目（targetKind==='chat'）所属会话 id（点击通知后发送 open-session:<id>） */
  sessionId?: string;
  /** 条目归属目标；缺省按任务处理 */
  targetKind?: 'task' | 'chat';
}

export interface NormalizeInboxOptions {
  titleMax?: number;
  bodyMax?: number;
  fallbackTitle?: string;
}

function toTrimmedString(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return '';
}

function singleLine(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

function normalizeMax(value: unknown, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  const n = Math.floor(value);
  return n > 0 ? n : fallback;
}

/** 按 Unicode 码点截断，超长时保留末尾省略号 */
export function truncateNotificationText(text: string, max: number): string {
  const chars = Array.from(text);
  if (max <= 0) return '';
  if (chars.length <= max) return text;
  if (max === 1) return '…';
  return chars.slice(0, max - 1).join('').trimEnd() + '…';
}

/** 规范化收件箱条目：跳过无效条目、按稳定 key 去重，截断 title/body */
export function normalizeInboxItems(items: unknown, options: NormalizeInboxOptions = {}): InboxNotificationItem[] {
  if (!Array.isArray(items)) return [];
  const titleMax = normalizeMax(options.titleMax, INBOX_NOTIFICATION_TITLE_MAX);
  const bodyMax = normalizeMax(options.bodyMax, INBOX_NOTIFICATION_BODY_MAX);
  const fallbackTitle = singleLine(toTrimmedString(options.fallbackTitle)) || DEFAULT_INBOX_NOTIFICATION_TITLE;

  const seen = new Set<string>();
  const normalized: InboxNotificationItem[] = [];

  for (const raw of items) {
    if (!raw || typeof raw !== 'object') continue;
    const record = raw as Record<string, unknown>;
    const id = toTrimmedString(record.id);
    if (!id) continue;
    const explicitKey = toTrimmedString(record.key);
    const key = explicitKey || id;
    if (seen.has(key)) continue;
    seen.add(key);

    const title = singleLine(toTrimmedString(record.title));
    const body = singleLine(toTrimmedString(record.body));
    const item: InboxNotificationItem = {
      key,
      id,
      title: truncateNotificationText(title || fallbackTitle, titleMax),
      body: truncateNotificationText(body, bodyMax),
    };
    // 跳转目标字段：仅在存在时附带，保持旧条目的结构不变
    const taskId = singleLine(toTrimmedString(record.taskId));
    if (taskId) item.taskId = taskId;
    const sessionId = singleLine(toTrimmedString(record.sessionId));
    if (sessionId) item.sessionId = sessionId;
    if (record.targetKind === 'task' || record.targetKind === 'chat') item.targetKind = record.targetKind;
    normalized.push(item);
  }

  return normalized;
}

export interface DecideInboxNotificationsInput {
  items: unknown;
  seenKeys?: Iterable<string> | null;
  muted?: boolean;
  windowBackgrounded?: boolean;
}

export interface InboxNotificationDecision {
  /** 规范化后的当前快照 */
  items: InboxNotificationItem[];
  /** 本次应弹出的通知（按快照顺序） */
  notifications: InboxNotificationItem[];
  /** 收敛后的见证集合：仅包含当前快照中仍存在的 key */
  nextSeenKeys: string[];
}

/** 决定本次快照应弹哪些通知，并返回收敛后的见证集合 */
export function decideInboxNotifications(input: DecideInboxNotificationsInput | null | undefined): InboxNotificationDecision {
  const items = normalizeInboxItems(input?.items);
  const seen = new Set<string>();
  if (input?.seenKeys) {
    for (const key of input.seenKeys) {
      if (typeof key === 'string' && key) seen.add(key);
    }
  }
  const nextSeenKeys = items.map((item) => item.key);
  const allowNotify = input?.windowBackgrounded === true && input?.muted !== true;
  const notifications = allowNotify ? items.filter((item) => !seen.has(item.key)) : [];
  return { items, notifications, nextSeenKeys };
}

export interface InboxNotificationOptions {
  silent: boolean;
  onClick: () => void;
}

export type InboxNotifyFn = (item: InboxNotificationItem, options: InboxNotificationOptions) => unknown;

export interface InboxNotifierDeps {
  /** 展示系统通知；返回 false 表示当前环境不支持（安全降级），抛错同样被吞掉 */
  notify: InboxNotifyFn;
  /** 显示并聚焦主窗口 */
  showWindow: () => void;
  /** 触发打开收件箱（如发送 desktop:command 'open-inbox'）；可选，收到点击的条目 */
  openInbox?: (item: InboxNotificationItem) => void;
  /** 按条目打开目标（任务/会话）；可选，缺省回退到 openInbox(item) */
  openTarget?: (item: InboxNotificationItem) => void;
}

export interface InboxNotifierSnapshot {
  items: unknown;
  muted?: boolean;
  silent?: boolean;
  windowBackgrounded?: boolean;
}

export interface InboxNotifier {
  /** 处理一次收件箱快照，返回本次实际成功触发的通知项 */
  handleSnapshot(snapshot: InboxNotifierSnapshot | null | undefined): InboxNotificationItem[];
  /** 当前见证集合（调试/测试用） */
  getSeenKeys(): string[];
  /** 清空见证集合（例如用户重置偏好/重新登录） */
  reset(): void;
}

export function createInboxNotifier(deps: InboxNotifierDeps | null | undefined): InboxNotifier {
  let seenKeys = new Set<string>();

  const activate = (item: InboxNotificationItem): void => {
    try {
      if (deps && typeof deps.showWindow === 'function') deps.showWindow();
    } catch {
      // 聚焦失败不影响打开收件箱
    }
    try {
      if (deps && typeof deps.openTarget === 'function') deps.openTarget(item);
      else if (deps && typeof deps.openInbox === 'function') deps.openInbox(item);
    } catch {
      // 通知点击回调中的异常不外抛
    }
  };

  const handleSnapshot = (snapshot: InboxNotifierSnapshot | null | undefined): InboxNotificationItem[] => {
    const decision = decideInboxNotifications({
      items: snapshot?.items,
      seenKeys,
      muted: snapshot?.muted,
      windowBackgrounded: snapshot?.windowBackgrounded,
    });
    seenKeys = new Set(decision.nextSeenKeys);

    const delivered: InboxNotificationItem[] = [];
    const silent = snapshot?.silent === true;
    for (const item of decision.notifications) {
      if (!deps || typeof deps.notify !== 'function') break;
      try {
        let activated = false;
        const onClick = (): void => {
          if (activated) return;
          activated = true;
          activate(item);
        };
        const result = deps.notify(item, { silent, onClick });
        if (result !== false) delivered.push(item);
      } catch {
        // Notification 不支持 / 构造失败：安全降级，不影响后续条目
      }
    }
    return delivered;
  };

  return {
    handleSnapshot,
    getSeenKeys: () => Array.from(seenKeys),
    reset: () => {
      seenKeys = new Set<string>();
    },
  };
}
