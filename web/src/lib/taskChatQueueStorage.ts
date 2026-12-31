/**
 * 任务页 / 对话页「运行中排队消息」的浏览器本地持久化纯逻辑（无 React / 无 DOM 全局依赖，storage 注入便于测试）：
 * - 按作用域隔离存储键：任务页 `starup.queue.v1.task.<taskId>`，对话页 `starup.queue.v1.chat.<sessionId>`。
 * - 附件（图片 dataURL / 文本）序列化为 JSON 可存记录；读回时还原为 File（无 File / atob 环境回退为类 File 对象）。
 * - 读写清除全部容错：storage 为 null、JSON 损坏、字段非法、QuotaExceeded 等均静默降级、不抛错。
 */
import type { TaskQueuedMessage } from './taskChatQueue';

export const QUEUE_STORAGE_KEY_PREFIX = 'starup.queue.v1.';
export const QUEUE_STORAGE_VERSION = 1;

export type QueueScope = 'task' | 'chat';

/** 仅需 localStorage 的三个方法，便于测试注入内存实现。 */
export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export type StoredQueueAttachment =
  | { kind: 'image'; name: string; dataUrl: string }
  | { kind: 'text'; name: string; text: string };

export interface StoredQueuedMessage {
  id: string;
  text: string;
  createdAt: number;
  attachments: StoredQueueAttachment[];
}

export interface QueueStorageEnvelope {
  v: typeof QUEUE_STORAGE_VERSION;
  items: StoredQueuedMessage[];
}

/** 数量与长度上限：普通截图 dataURL 约 0.2–1M 字符，总上限 2M 字符避免占满 localStorage。 */
export const MAX_QUEUE_ITEMS = 20;
export const MAX_ATTACHMENT_CHARS = 1_000_000;
export const MAX_TOTAL_CHARS = 2_000_000;
export const MAX_ATTACHMENT_NAME_CHARS = 255;

export type QueueAttachmentReader = (
  file: File,
) =>
  | Promise<StoredQueueAttachment | null | undefined>
  | StoredQueueAttachment
  | null
  | undefined;

export function queueStorageKey(scope: QueueScope, scopeId: string): string {
  return `${QUEUE_STORAGE_KEY_PREFIX}${scope}.${scopeId}`;
}

export function isQueueStorageKey(key: string): boolean {
  return key.startsWith(QUEUE_STORAGE_KEY_PREFIX) && key.length > QUEUE_STORAGE_KEY_PREFIX.length;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeAttachmentName(value: unknown): string {
  return typeof value === 'string' ? value.slice(0, MAX_ATTACHMENT_NAME_CHARS) : '';
}

const IMAGE_DATA_URL_PATTERN = /^data:(image\/[a-z0-9.+-]+);base64,/i;

function normalizeStoredAttachment(value: unknown): StoredQueueAttachment | null {
  if (!isRecord(value)) return null;
  if (value.kind === 'image') {
    const dataUrl = value.dataUrl;
    if (typeof dataUrl !== 'string' || dataUrl.length > MAX_ATTACHMENT_CHARS) return null;
    if (!IMAGE_DATA_URL_PATTERN.test(dataUrl)) return null;
    return { kind: 'image', name: normalizeAttachmentName(value.name), dataUrl };
  }
  if (value.kind === 'text') {
    const text = value.text;
    if (typeof text !== 'string' || text.length > MAX_ATTACHMENT_CHARS) return null;
    return { kind: 'text', name: normalizeAttachmentName(value.name), text };
  }
  return null;
}

function normalizeStoredMessage(value: unknown): StoredQueuedMessage | null {
  if (!isRecord(value)) return null;
  if (typeof value.id !== 'string' || value.id.length === 0) return null;
  if (typeof value.text !== 'string') return null;
  if (typeof value.createdAt !== 'number' || !Number.isFinite(value.createdAt)) return null;
  const rawAttachments = value.attachments;
  if (rawAttachments !== undefined && !Array.isArray(rawAttachments)) return null;
  const attachments: StoredQueueAttachment[] = [];
  if (Array.isArray(rawAttachments)) {
    for (const raw of rawAttachments) {
      const att = normalizeStoredAttachment(raw);
      if (att) attachments.push(att);
    }
  }
  if (value.text.length === 0 && attachments.length === 0) return null;
  return { id: value.id, text: value.text, createdAt: value.createdAt, attachments };
}

function normalizeStoredList(values: ReadonlyArray<unknown>): StoredQueuedMessage[] {
  const out: StoredQueuedMessage[] = [];
  const seenIds = new Set<string>();
  for (const value of values) {
    const item = normalizeStoredMessage(value);
    if (!item || seenIds.has(item.id)) continue;
    seenIds.add(item.id);
    out.push(item);
    if (out.length >= MAX_QUEUE_ITEMS) break;
  }
  return out;
}

/** 读取并校验已存储队列；损坏 JSON、版本不符、非数组、非法项均过滤，异常时返回空数组。 */
export function readStoredQueue(
  storage: StorageLike | null | undefined,
  scope: QueueScope,
  scopeId: string,
): StoredQueuedMessage[] {
  if (!storage || !scopeId) return [];
  try {
    const raw = storage.getItem(queueStorageKey(scope, scopeId));
    if (typeof raw !== 'string' || raw.length === 0) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return [];
    if (parsed.v !== QUEUE_STORAGE_VERSION || !Array.isArray(parsed.items)) return [];
    return normalizeStoredList(parsed.items);
  } catch {
    return [];
  }
}

/**
 * 写入已存储队列：逐项/逐附件校验过滤，超过数量上限从队尾截断，序列化后超过总长度上限继续从队尾丢弃。
 * 空队列等同于清除条目。返回是否成功落盘；storage 不可用 / 配额超限时返回 false（不抛错）。
 */
export function writeStoredQueue(
  storage: StorageLike | null | undefined,
  scope: QueueScope,
  scopeId: string,
  items: ReadonlyArray<StoredQueuedMessage>,
): boolean {
  if (!storage || !scopeId) return false;
  const key = queueStorageKey(scope, scopeId);
  try {
    const normalized = normalizeStoredList(Array.isArray(items) ? items : []);
    if (normalized.length === 0) {
      storage.removeItem(key);
      return true;
    }
    let envelope: QueueStorageEnvelope = { v: QUEUE_STORAGE_VERSION, items: normalized };
    let serialized = JSON.stringify(envelope);
    while (envelope.items.length > 0 && serialized.length > MAX_TOTAL_CHARS) {
      envelope = { v: QUEUE_STORAGE_VERSION, items: envelope.items.slice(0, -1) };
      serialized = JSON.stringify(envelope);
    }
    if (envelope.items.length === 0) {
      storage.removeItem(key);
      return true;
    }
    storage.setItem(key, serialized);
    return true;
  } catch {
    return false;
  }
}

/** 清除指定作用域的排队队列；storage 不可用或清除失败时静默忽略。 */
export function clearStoredQueue(
  storage: StorageLike | null | undefined,
  scope: QueueScope,
  scopeId: string,
): void {
  if (!storage || !scopeId) return;
  try {
    storage.removeItem(queueStorageKey(scope, scopeId));
  } catch {
    // ignore
  }
}

/**
 * 把内存队列序列化为可存储记录：附件读取通过注入的 readAttachment 完成（不硬编码 FileReader），
 * 读取失败或超限的单个附件跳过并保留该消息项；消息数超过上限从队尾截断。
 */
export async function serializeQueue(
  items: ReadonlyArray<TaskQueuedMessage<File>>,
  readAttachment: QueueAttachmentReader,
): Promise<StoredQueuedMessage[]> {
  const out: StoredQueuedMessage[] = [];
  if (!Array.isArray(items)) return out;
  for (const item of items) {
    if (out.length >= MAX_QUEUE_ITEMS) break;
    if (!item || typeof item.id !== 'string' || item.id.length === 0) continue;
    const text = typeof item.text === 'string' ? item.text : '';
    const createdAt =
      typeof item.createdAt === 'number' && Number.isFinite(item.createdAt) ? item.createdAt : Date.now();
    const attachments: StoredQueueAttachment[] = [];
    if (typeof readAttachment === 'function' && Array.isArray(item.attachments)) {
      for (const file of item.attachments) {
        if (!file) continue;
        let encoded: unknown;
        try {
          encoded = await readAttachment(file);
        } catch {
          continue;
        }
        const normalized = normalizeStoredAttachment(encoded);
        if (normalized) attachments.push(normalized);
      }
    }
    if (text.length === 0 && attachments.length === 0) continue;
    out.push({ id: item.id, text, createdAt, attachments });
  }
  return out;
}

interface RestoredFileSpec {
  name: string;
  type: string;
  size: number;
  text: string;
  dataUrl?: string;
}

function makeFallbackFile(spec: RestoredFileSpec): File {
  const base: Record<string, unknown> = {
    name: spec.name,
    type: spec.type,
    size: spec.size,
    lastModified: 0,
    text: () => Promise.resolve(spec.text),
  };
  if (spec.dataUrl !== undefined) base.dataUrl = spec.dataUrl;
  return base as unknown as File;
}

function createFileFromParts(
  parts: Array<string | Uint8Array<ArrayBuffer>>,
  name: string,
  type: string,
): File | null {
  try {
    if (typeof File !== 'function') return null;
    return new File(parts, name, { type });
  } catch {
    return null;
  }
}

/** 复制成独立的 Uint8Array<ArrayBuffer>（跨 DOM / Node 的 File 构造类型兼容，且不共享原缓冲）。 */
function copyToUint8Array(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const copy = new Uint8Array(new ArrayBuffer(bytes.byteLength));
  copy.set(bytes);
  return copy;
}

function parseImageDataUrl(dataUrl: string): { type: string; bytes: Uint8Array } | null {
  const match = /^data:(image\/[a-z0-9.+-]+);base64,([\s\S]*)$/i.exec(dataUrl);
  if (!match) return null;
  const type = match[1].toLowerCase();
  try {
    if (typeof atob !== 'function') return null;
    const binary = atob(match[2].replace(/\s+/g, ''));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return { type, bytes };
  } catch {
    return null;
  }
}

function restoreTextFile(name: string, text: string): File {
  const fileName = name || 'attachment.txt';
  const file = createFileFromParts([text], fileName, 'text/plain');
  if (file && typeof file.text === 'function') return file;
  return makeFallbackFile({ name: fileName, type: 'text/plain', size: text.length, text });
}

function restoreImageFile(name: string, dataUrl: string): File {
  const fileName = name || 'image';
  const parsed = parseImageDataUrl(dataUrl);
  if (parsed) {
    const file = createFileFromParts([copyToUint8Array(parsed.bytes)], fileName, parsed.type);
    if (file && typeof file.text === 'function') return file;
  }
  return makeFallbackFile({
    name: fileName,
    type: parsed?.type ?? 'image/png',
    size: parsed?.bytes.length ?? 0,
    text: '',
    dataUrl,
  });
}

/** 把存储记录还原为内存队列（File 附件）；非法记录/异常项被跳过，不抛错。 */
export function deserializeQueue(stored: ReadonlyArray<StoredQueuedMessage>): TaskQueuedMessage<File>[] {
  const out: TaskQueuedMessage<File>[] = [];
  if (!Array.isArray(stored)) return out;
  for (const raw of stored) {
    const item = normalizeStoredMessage(raw);
    if (!item) continue;
    const attachments: File[] = [];
    for (const attachment of item.attachments) {
      try {
        if (attachment.kind === 'text') {
          attachments.push(restoreTextFile(attachment.name, attachment.text));
        } else {
          attachments.push(restoreImageFile(attachment.name, attachment.dataUrl));
        }
      } catch {
        // ignore invalid attachment
      }
    }
    out.push({ id: item.id, text: item.text, attachments, createdAt: item.createdAt });
  }
  return out;
}
