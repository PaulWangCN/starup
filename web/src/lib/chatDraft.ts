/**
 * 对话输入框草稿的浏览器本地缓存包装（localStorage 即时镜像）：把 `window.localStorage` 安全地传给共享纯逻辑，
 * 让 Composer 与页面在访问存储本身抛错（隐私模式等）时也能无感降级。
 * 跨重启/换端的持久层是服务端 `session_drafts`（API：`GET/PUT /api/sessions/:id/draft`，见 web/src/api.ts）。
 */
import {
  clearChatDraft,
  readChatDraft,
  writeChatDraft,
  type DraftStorage,
} from '../../../src/shared/chatDraft';

/** 安全获取 localStorage；不可用（无 window、被禁用、访问抛错）时返回 null。 */
function draftStorage(): DraftStorage | null {
  try {
    if (typeof window === 'undefined') return null;
    return window.localStorage;
  } catch {
    return null;
  }
}

/** 读取会话草稿；未传会话 ID 或读取失败时返回空字符串。 */
export function readSessionDraft(sessionId: string | null | undefined): string {
  if (!sessionId) return '';
  return readChatDraft(draftStorage(), sessionId);
}

/** 写回会话草稿（空文本即清除条目）；返回是否落盘，失败不抛错。 */
export function writeSessionDraft(sessionId: string | null | undefined, text: string): boolean {
  if (!sessionId) return false;
  return writeChatDraft(draftStorage(), sessionId, text);
}

/** 清除会话草稿（会话被删除时调用）。 */
export function clearSessionDraft(sessionId: string | null | undefined): void {
  if (!sessionId) return;
  clearChatDraft(draftStorage(), sessionId);
}
