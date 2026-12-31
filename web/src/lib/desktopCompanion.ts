/**
 * 桌面顺手包（运行中任务防休眠 + 收件箱桌面通知）的渲染层纯逻辑。
 *
 * 不依赖 DOM / Electron / React：既可被渲染层组件复用，也可被
 * src/web/__tests__/desktop-companion.test.ts 通过 require 直接加载做离线单测。
 * 本文件自包含类型，不依赖 web/src/types/desktop.d.ts 的全局声明。
 */

/** 桌面顺手包偏好（与 desktop/preferences.ts 的 DesktopPreferences 字段一致）。 */
export interface DesktopCompanionPreferences {
  /** 有运行中任务时阻止系统休眠 */
  preventSleep: boolean;
  /** 新收件箱事项触发桌面通知 */
  inboxNotifications: boolean;
  /** 桌面通知静音（不播放提示音） */
  inboxNotificationsSilent: boolean;
}

export type DesktopCompanionPreferenceKey = keyof DesktopCompanionPreferences;

/** 与 desktop/preferences.ts 的 DEFAULT_DESKTOP_PREFERENCES 保持一致。 */
export const DEFAULT_DESKTOP_COMPANION_PREFERENCES: Readonly<DesktopCompanionPreferences> = Object.freeze({
  preventSleep: true,
  inboxNotifications: true,
  inboxNotificationsSilent: false,
});

/** 通知标题/正文上限（与主进程 desktop/inbox-notify.ts 保持一致）。 */
export const COMPANION_INBOX_TITLE_MAX = 120;
export const COMPANION_INBOX_BODY_MAX = 240;
/** 单次快照最多上报条数（与 preload 的 50 条上限一致）。 */
export const COMPANION_INBOX_LIMIT = 50;
/** 去重 key / id 最长字符数（与 preload 的 200 上限一致）。 */
export const COMPANION_INBOX_KEY_MAX = 200;
/** 运行中任务数上限（与主进程 / preload 的 0..1000 裁剪一致）。 */
export const COMPANION_RUNNING_TASKS_MAX = 1000;
/** 渲染层上报轮询周期：窗口隐藏时也照常轮询。 */
export const COMPANION_POLL_INTERVAL_MS = 8000;
export const COMPANION_DEFAULT_INBOX_TITLE = '新收件箱事项';

/** 跨 IPC 上报的收件箱条目（id/key/title/body 以及可选的跳转目标字段）。 */
export interface DesktopInboxSnapshotItem {
  id: string;
  key: string;
  title: string;
  body: string;
  /** 归属任务 id（点击通知后直达 #/tasks/:taskId） */
  taskId?: string;
  /** 对话类条目（targetKind==='chat'）所属会话 id（点击通知后直达 #/chat/:sessionId） */
  sessionId?: string;
  /** 条目归属目标；缺省按任务处理 */
  targetKind?: 'task' | 'chat';
}

export interface CollectInboxOptions {
  limit?: number;
  titleMax?: number;
  bodyMax?: number;
}

function toText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return '';
}

function singleLine(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

function positiveInt(value: unknown, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  const n = Math.floor(value);
  return n > 0 ? n : fallback;
}

function sliceCodepoints(text: string, max: number): string {
  const chars = Array.from(text);
  if (chars.length <= max) return text;
  return chars.slice(0, Math.max(0, max)).join('');
}

/** 按 Unicode 码点截断，超长时保留末尾省略号（与主进程通知截断一致）。 */
export function truncateCompanionText(text: string, max: number): string {
  const chars = Array.from(text);
  if (!Number.isFinite(max) || max <= 0) return '';
  if (chars.length <= max) return text;
  if (max === 1) return '…';
  return chars.slice(0, max - 1).join('').trimEnd() + '…';
}

/**
 * 从后端 `GET /api/inbox` 的 InboxView 提取桌面通知快照：
 * - 遍历 groups[].items，按稳定 id 去重（先出现者优先），跨组同样去重；
 * - title 取 taskTitle → summary → detail → 默认标题，body 取 summary（不与 title 重复时）→ detail；
 * - 空白折叠为单行，按 Unicode 码点截断（标题 120 / 正文 240，超长带省略号）；
 * - 跳过无有效 id 的条目，最多返回 50 条；非法输入一律返回空数组。
 */
export function collectInboxSnapshot(view: unknown, options: CollectInboxOptions = {}): DesktopInboxSnapshotItem[] {
  const limit = positiveInt(options.limit, COMPANION_INBOX_LIMIT);
  const titleMax = positiveInt(options.titleMax, COMPANION_INBOX_TITLE_MAX);
  const bodyMax = positiveInt(options.bodyMax, COMPANION_INBOX_BODY_MAX);
  if (!view || typeof view !== 'object' || Array.isArray(view)) return [];
  const groups = (view as { groups?: unknown }).groups;
  if (!Array.isArray(groups)) return [];

  const seen = new Set<string>();
  const items: DesktopInboxSnapshotItem[] = [];

  for (const group of groups) {
    if (items.length >= limit) break;
    if (!group || typeof group !== 'object' || Array.isArray(group)) continue;
    const rawItems = (group as { items?: unknown }).items;
    if (!Array.isArray(rawItems)) continue;

    for (const raw of rawItems) {
      if (items.length >= limit) break;
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
      const record = raw as Record<string, unknown>;
      const idText = singleLine(toText(record.id));
      if (!idText) continue;
      if (seen.has(idText)) continue;
      seen.add(idText);

      const key = sliceCodepoints(idText, COMPANION_INBOX_KEY_MAX);
      const taskTitle = singleLine(toText(record.taskTitle));
      const summary = singleLine(toText(record.summary));
      const detail = singleLine(toText(record.detail));
      const titleSource = taskTitle || summary || detail || COMPANION_DEFAULT_INBOX_TITLE;
      const bodySource = summary && summary !== titleSource ? summary : detail !== titleSource ? detail : '';

      const item: DesktopInboxSnapshotItem = {
        id: key,
        key,
        title: truncateCompanionText(titleSource, titleMax),
        body: truncateCompanionText(bodySource, bodyMax),
      };
      // 跳转目标：仅在存在时附带，保持旧条目的结构不变
      const taskId = sliceCodepoints(singleLine(toText(record.taskId)), COMPANION_INBOX_KEY_MAX);
      if (taskId) item.taskId = taskId;
      const sessionId = sliceCodepoints(singleLine(toText(record.sessionId)), COMPANION_INBOX_KEY_MAX);
      if (sessionId) item.sessionId = sessionId;
      if (record.targetKind === 'task' || record.targetKind === 'chat') item.targetKind = record.targetKind;
      items.push(item);
    }
  }

  return items;
}

/**
 * 从 `GET /api/tasks` 返回的 Session[] 统计运行中任务数：
 * 只认 `running === true`（字符串 "true"、数字 1 等非布尔值不算）；
 * 相同 id 只计一次；非数组 / 非法输入返回 0；结果裁剪到 0..1000。
 */
export function countRunningTasks(sessions: unknown): number {
  if (!Array.isArray(sessions)) return 0;
  const seen = new Set<string>();
  let count = 0;
  for (const raw of sessions) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const record = raw as Record<string, unknown>;
    if (record.running !== true) continue;
    const id = singleLine(toText(record.id));
    if (id) {
      if (seen.has(id)) continue;
      seen.add(id);
    }
    count += 1;
    if (count >= COMPANION_RUNNING_TASKS_MAX) return COMPANION_RUNNING_TASKS_MAX;
  }
  return count;
}

/** 偏好字段白名单裁剪：只保留三个已知键的布尔值，其余（未知键/非布尔/非对象）丢弃。 */
export function sanitizeDesktopCompanionPreferences(input: unknown): Partial<DesktopCompanionPreferences> {
  const safe: Partial<DesktopCompanionPreferences> = {};
  if (!input || typeof input !== 'object' || Array.isArray(input)) return safe;
  const record = input as Record<string, unknown>;
  if (typeof record.preventSleep === 'boolean') safe.preventSleep = record.preventSleep;
  if (typeof record.inboxNotifications === 'boolean') safe.inboxNotifications = record.inboxNotifications;
  if (typeof record.inboxNotificationsSilent === 'boolean') {
    safe.inboxNotificationsSilent = record.inboxNotificationsSilent;
  }
  return safe;
}

/** 把任意来源的偏好规范化为完整偏好：默认值 + 白名单裁剪后的补丁。 */
export function resolveDesktopCompanionPreferences(input: unknown): DesktopCompanionPreferences {
  return { ...DEFAULT_DESKTOP_COMPANION_PREFERENCES, ...sanitizeDesktopCompanionPreferences(input) };
}

/**
 * 桌面桥是否具备上报运行任务数与收件箱快照的能力。
 * 旧版 preload 缺少这些方法时退回普通 Web 行为（不轮询、不上报）。
 */
export function isDesktopCompanionSupported(bridge: unknown): boolean {
  if (!bridge || typeof bridge !== 'object') return false;
  const candidate = bridge as { setTaskActivity?: unknown; pushInboxItems?: unknown };
  return typeof candidate.setTaskActivity === 'function' && typeof candidate.pushInboxItems === 'function';
}
