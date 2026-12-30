/**
 * 对话输入框草稿：按会话持久化的纯逻辑（前后端共用；无运行期依赖、不使用 DOM/Node API）。
 *
 * 分两层：
 * - 本地缓存（本文件的 `readChatDraft` / `writeChatDraft` / `clearChatDraft`，浏览器 localStorage）：
 *   即时镜像，切页面/切会话回来同步恢复；键为 `starup.draft.<sessionId>`，输入变化整体覆盖写入，
 *   发送成功或文本清空时删除条目。所有访问吞掉异常（隐私模式、配额超限、数据损坏），持久化失败不影响输入与发送。
 * - 服务端持久化（`session_drafts` 表 + `/api/sessions/:id/draft`）：跨重启、跨端可靠；
 *   桌面端每次启动用随机端口导致 origin 变化，仅靠 localStorage 无法在重启后恢复。
 */

/** 草稿键前缀，与其它 `starup.*` 本地设置保持同一命名风格。 */
export const CHAT_DRAFT_KEY_PREFIX = 'starup.draft.';

/**
 * 单个会话草稿的最大字符数（UTF-16 码元）。超过后不再写入，避免一条草稿占满 localStorage 配额，
 * 连带拖垮其它设置项；输入框内容本身仍保留在内存里。
 */
export const MAX_CHAT_DRAFT_CHARS = 200_000;

/** 仅需 localStorage 的三个只读/写入方法，便于测试注入内存实现。 */
export interface DraftStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** 会话 ID → 草稿存储键。 */
export function chatDraftKey(sessionId: string): string {
  return `${CHAT_DRAFT_KEY_PREFIX}${sessionId}`;
}

/** 判断一个本地存储键是否为会话草稿键。 */
export function isChatDraftKey(key: string): boolean {
  return key.startsWith(CHAT_DRAFT_KEY_PREFIX) && key.length > CHAT_DRAFT_KEY_PREFIX.length;
}

/** 从草稿键还原会话 ID（非草稿键返回 null）。 */
export function sessionIdFromDraftKey(key: string): string | null {
  if (!isChatDraftKey(key)) return null;
  return key.slice(CHAT_DRAFT_KEY_PREFIX.length);
}

/**
 * 读取会话草稿原文；无草稿、会话 ID 为空、存储不可用或数据异常时返回空字符串。
 * 不裁剪空白：草稿按用户输入的原样恢复。
 */
export function readChatDraft(storage: DraftStorage | null | undefined, sessionId: string): string {
  if (!storage || !sessionId) return '';
  try {
    const raw = storage.getItem(chatDraftKey(sessionId));
    return typeof raw === 'string' ? raw : '';
  } catch {
    return '';
  }
}

/**
 * 写入会话草稿。空文本等价于清除该会话条目。
 * 返回是否已落盘；存储不可用、配额超限或超过 {@link MAX_CHAT_DRAFT_CHARS} 时返回 false（不抛错）。
 */
export function writeChatDraft(
  storage: DraftStorage | null | undefined,
  sessionId: string,
  text: string,
): boolean {
  if (!storage || !sessionId) return false;
  try {
    if (!text) {
      storage.removeItem(chatDraftKey(sessionId));
      return true;
    }
    if (text.length > MAX_CHAT_DRAFT_CHARS) return false;
    storage.setItem(chatDraftKey(sessionId), text);
    return true;
  } catch {
    return false;
  }
}

/** 清除指定会话的草稿条目；存储不可用时静默忽略。 */
export function clearChatDraft(storage: DraftStorage | null | undefined, sessionId: string): void {
  if (!storage || !sessionId) return;
  try {
    storage.removeItem(chatDraftKey(sessionId));
  } catch {
    // ignore
  }
}

/** 服务端草稿拉回后的对齐决策。 */
export type ServerDraftReconcileDecision = 'in-sync' | 'keep-local' | 'adopt-server';

/**
 * 服务端草稿拉回后如何与本地对齐：
 * - `localEdited`（拉取期间本地发生过编辑/发送清空）或 `localText` 非空：不用服务端覆盖本地，
 *   两端不一致时返回 `keep-local` 并应把本地版本补写回服务端（优先保住用户输入）；
 * - 本地为空且服务端有草稿（首次打开、桌面端换 origin 重启、换端）：`adopt-server`；
 * - 两端一致（含都为空）：`in-sync`。
 */
export function decideServerDraftReconcile(
  localText: string,
  serverText: string,
  localEdited: boolean,
): ServerDraftReconcileDecision {
  if (localEdited || localText) {
    return localText === serverText ? 'in-sync' : 'keep-local';
  }
  return serverText ? 'adopt-server' : 'in-sync';
}
