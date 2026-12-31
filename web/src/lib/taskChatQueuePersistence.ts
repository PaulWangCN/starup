/**
 * 运行中排队消息的浏览器侧持久化包装（localStorage 即时镜像）：
 * 把安全获取的 `window.localStorage` 与 File 附件读取回调接到纯逻辑 `taskChatQueueStorage`，
 * 供任务页（TaskPage，scope='task'）与对话页（ChatPanel，scope='chat'）共用。
 * 所有操作容错降级：无 window / localStorage 被禁用 / 配额超限时静默失败，不阻断发送流程。
 */
import type { TaskQueuedMessage } from './taskChatQueue';
import {
  clearStoredQueue,
  deserializeQueue,
  readStoredQueue,
  serializeQueue,
  writeStoredQueue,
  type QueueScope,
  type StorageLike,
  type StoredQueueAttachment,
} from './taskChatQueueStorage';

/** 安全获取 localStorage；不可用（无 window、被禁用、访问抛错）时返回 null。 */
export function queueBrowserStorage(): StorageLike | null {
  try {
    if (typeof window === 'undefined') return null;
    return window.localStorage;
  } catch {
    return null;
  }
}

/** 读取已持久化的排队队列（还原 File 附件）；无记录或损坏时返回空数组。 */
export function readPersistedQueue(scope: QueueScope, scopeId: string): TaskQueuedMessage<File>[] {
  return deserializeQueue(readStoredQueue(queueBrowserStorage(), scope, scopeId));
}

/** 清除已持久化的排队队列（队列已清空、全部发送完成或任务/会话失效时调用）。 */
export function clearPersistedQueue(scope: QueueScope, scopeId: string): void {
  clearStoredQueue(queueBrowserStorage(), scope, scopeId);
}

/** 把单个附件读成可持久化记录：图片转 dataURL，其余按文本读取；失败返回 null。 */
export async function readAttachmentForQueue(file: File): Promise<StoredQueueAttachment | null> {
  try {
    const type = typeof file.type === 'string' ? file.type : '';
    const name = typeof file.name === 'string' ? file.name : '';
    if (type.startsWith('image/')) {
      const dataUrl = await readFileAsDataUrl(file);
      if (!dataUrl.startsWith('data:image/')) return null;
      return { kind: 'image', name, dataUrl };
    }
    const text = await file.text();
    return { kind: 'text', name, text };
  } catch {
    return null;
  }
}

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    if (typeof FileReader === 'function') {
      const reader = new FileReader();
      reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '');
      reader.onerror = () => reject(reader.error ?? new Error('附件读取失败'));
      reader.onabort = () => reject(new Error('附件读取已取消'));
      reader.readAsDataURL(file);
      return;
    }
    // 测试环境没有 FileReader：尝试用 arrayBuffer 手工拼 dataURL。
    if (typeof file.arrayBuffer === 'function' && typeof btoa === 'function') {
      void file
        .arrayBuffer()
        .then((buf) => {
          const bytes = new Uint8Array(buf);
          let binary = '';
          for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
          resolve(`data:${file.type || 'application/octet-stream'};base64,${btoa(binary)}`);
        })
        .catch(() => reject(new Error('附件读取失败')));
      return;
    }
    reject(new Error('附件读取不可用'));
  });
}

/** 每个作用域最近一次持久化序号：慢的旧序列化结果不能覆盖新队列。 */
const persistSeqByScope = new Map<string, number>();

/**
 * 持久化当前排队队列（异步序列化附件）：空队列直接清除条目。
 * 返回是否落盘；storage 不可用 / 配额超限 / 被更新的队列覆盖时返回 false，不抛错。
 */
export async function persistQueue(
  scope: QueueScope,
  scopeId: string,
  items: ReadonlyArray<TaskQueuedMessage<File>>,
  storage: StorageLike | null = queueBrowserStorage(),
): Promise<boolean> {
  if (!scopeId || !storage) return false;
  const scopeKey = `${scope}:${scopeId}`;
  const seq = (persistSeqByScope.get(scopeKey) ?? 0) + 1;
  persistSeqByScope.set(scopeKey, seq);
  if (!Array.isArray(items) || items.length === 0) {
    clearStoredQueue(storage, scope, scopeId);
    return true;
  }
  const stored = await serializeQueue(items, readAttachmentForQueue);
  if (persistSeqByScope.get(scopeKey) !== seq) return false;
  if (stored.length === 0) {
    clearStoredQueue(storage, scope, scopeId);
    return true;
  }
  return writeStoredQueue(storage, scope, scopeId, stored);
}
