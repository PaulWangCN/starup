/**
 * 会话消息快照归一（纯函数，供 useChatSession 在权威快照到达时复用旧消息对象）。
 *
 * 服务端每次 `GET /api/sessions/:id/messages` 都返回全新的消息对象；直接 `setMessages(snap.messages)`
 * 会让全部历史消息的引用变化，`MessageItem` 的 React.memo 全部失效并整列重渲染。
 * 这里按消息 id 对齐，内容完全一致时保留旧对象引用，并尽量沿用旧的数组引用，
 * 只在真正有增删改时产生新数组。
 */
import type { UiAttachment, UiMessage, UiToolCall } from '../types';

function sameToolCall(a: UiToolCall, b: UiToolCall): boolean {
  return (
    a.id === b.id &&
    a.name === b.name &&
    a.arguments === b.arguments &&
    (a.result ?? null) === (b.result ?? null) &&
    (a.success ?? null) === (b.success ?? null) &&
    (a.durationMs ?? null) === (b.durationMs ?? null)
  );
}

function sameAttachment(a: UiAttachment, b: UiAttachment): boolean {
  return (
    a.id === b.id &&
    a.kind === b.kind &&
    a.mime === b.mime &&
    a.name === b.name &&
    a.size === b.size &&
    a.createdAt === b.createdAt
  );
}

/** 比较两条消息的可展示内容是否完全一致（缺省值与显式 null/undefined 视为等价）。 */
export function sameMessage(a: UiMessage, b: UiMessage): boolean {
  if (a === b) return true;
  if (
    a.id !== b.id ||
    a.role !== b.role ||
    a.content !== b.content ||
    (a.reasoning ?? null) !== (b.reasoning ?? null) ||
    a.createdAt !== b.createdAt ||
    (a.runId ?? null) !== (b.runId ?? null) ||
    !!a.stopped !== !!b.stopped ||
    !!a.isError !== !!b.isError ||
    (a.finishReason ?? null) !== (b.finishReason ?? null)
  ) {
    return false;
  }
  const at = a.toolCalls ?? [];
  const bt = b.toolCalls ?? [];
  if (at.length !== bt.length) return false;
  for (let i = 0; i < at.length; i++) {
    if (!sameToolCall(at[i], bt[i])) return false;
  }
  const aa = a.attachments ?? [];
  const ba = b.attachments ?? [];
  if (aa.length !== ba.length) return false;
  for (let i = 0; i < aa.length; i++) {
    if (!sameAttachment(aa[i], ba[i])) return false;
  }
  return true;
}

/**
 * 把服务端快照归一到当前列表：
 * - 内容一致的消息复用 `prev` 中的旧对象引用（memo 命中）；
 * - 顺序与引用完全相同时直接返回 `prev`（React 跳过 setState 引起的重渲染）；
 * - 否则返回新模式的新数组（仅变化的位置换成新对象）。
 */
export function reconcileMessages(prev: UiMessage[], next: UiMessage[]): UiMessage[] {
  if (prev.length === 0) return next;
  const prevById = new Map<string, UiMessage>();
  for (const m of prev) prevById.set(m.id, m);
  let identical = prev.length === next.length;
  const out = new Array<UiMessage>(next.length);
  for (let i = 0; i < next.length; i++) {
    const candidate = next[i];
    const old = prevById.get(candidate.id);
    if (old && sameMessage(old, candidate)) {
      out[i] = old;
      if (prev[i] !== old) identical = false;
    } else {
      out[i] = candidate;
      identical = false;
    }
  }
  return identical ? prev : out;
}
