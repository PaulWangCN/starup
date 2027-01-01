/**
 * 知识库沉淀：把对话里的文本附件（file 来源）与手动笔记（manual 来源）写入统一知识库。
 *
 * - 正文写入知识库自己的 `dataDir/knowledge/<docId>.txt`（经 `store.upsertKnowledgeDocument`），
 *   不依赖 chat-attachments 原文件：删除会话 / 附件后文档仍可读；
 * - 幂等：附件沉淀以 `file` + `attachment:<attachmentId>` 为去重键，重复沉淀复用同一文档并刷新正文。
 */
import { randomUUID } from 'node:crypto';
import { BadRequestError, NotFoundError } from './types';
import type { WebStore } from './store';
import type { ChatMediaService } from './chatMedia';
import type { KnowledgeDocumentSummary } from '../shared/knowledgeTypes';

/** 手动笔记正文上限（字符）：超出截断并注明。 */
export const KNOWLEDGE_MANUAL_MAX_CHARS = 200 * 1024;
/** snippet 取正文前多少字。 */
export const KNOWLEDGE_SNIPPET_CHARS = 200;
/** 手动笔记缺省标题最多取多少字。 */
export const KNOWLEDGE_MANUAL_TITLE_CHARS = 40;

/** 正文摘录：压缩空白后取前 N 字（列表展示用）。 */
export function knowledgeSnippet(body: unknown, maxChars = KNOWLEDGE_SNIPPET_CHARS): string {
  const compact = String(body ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!compact) return '';
  return compact.length > maxChars ? compact.slice(0, maxChars) : compact;
}

/** 手动笔记缺省标题：取正文首行，压缩空白后截前 40 字；无可用文字时给兜底标题。 */
export function defaultManualTitle(content: unknown): string {
  const firstLine = String(content ?? '')
    .split(/\r?\n/)
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .find((line) => line.length > 0);
  if (!firstLine) return '未命名笔记';
  return firstLine.length > KNOWLEDGE_MANUAL_TITLE_CHARS
    ? firstLine.slice(0, KNOWLEDGE_MANUAL_TITLE_CHARS)
    : firstLine;
}

export interface KnowledgeDepositResult {
  document: KnowledgeDocumentSummary;
  /** true = 新建文档；false = 复用同 source_ref 的已有文档并刷新内容。 */
  created: boolean;
}

/**
 * 把对话附件沉淀为知识库 file 文档（仅文本附件；图片 → 400）。
 * 先查已发送附件（message_attachments），找不到再查草稿附件（draft_attachments）。
 * 同 `attachment:<id>` 重复沉淀复用同一文档并刷新正文（幂等）。
 */
export function depositAttachmentToKnowledge(
  store: WebStore,
  mediaService: ChatMediaService,
  attachmentId: unknown
): KnowledgeDepositResult {
  const id = typeof attachmentId === 'string' ? attachmentId.trim() : '';
  if (!id) throw new BadRequestError('缺少 attachmentId');

  const sent = store.getAttachmentRecord(id);
  const draft = sent ? null : store.getDraftAttachment(id);
  const record = sent ?? draft;
  if (!record) throw new NotFoundError('附件不存在');
  if (record.kind !== 'text') throw new BadRequestError('仅文本附件可沉淀为知识');

  const { attachment, buffer } = sent ? mediaService.readAttachment(id) : mediaService.readDraftAttachment(id);
  const body = buffer.toString('utf8');
  if (!body.trim()) throw new BadRequestError('附件内容为空，无法沉淀为知识');

  const title = (attachment.name || '').trim() || '文本附件';
  return store.upsertKnowledgeDocument({
    sourceType: 'file',
    sourceRef: `attachment:${attachment.id}`,
    url: '',
    title,
    snippet: knowledgeSnippet(body),
    source: 'upload',
    body,
    origin: {
      sessionId: attachment.sessionId,
      attachmentId: attachment.id,
      fileName: attachment.name,
      mime: attachment.mime,
      size: attachment.size,
    },
    expiresAt: 0,
  });
}

export interface ManualKnowledgeInput {
  title?: unknown;
  content?: unknown;
  source?: unknown;
}

/**
 * 新建手动笔记（manual 来源）：正文必填非空，超过 200KB 字符截断并在正文末尾注明；
 * 标题缺省取正文首行 / 前 40 字；每次新建独立 source_ref（`manual:<uuid>`），不做去重合并。
 */
export function addManualKnowledge(store: WebStore, input: ManualKnowledgeInput): KnowledgeDocumentSummary {
  const raw = typeof input?.content === 'string' ? input.content : '';
  if (!raw.trim()) throw new BadRequestError('笔记内容不能为空');
  let body = raw;
  if (body.length > KNOWLEDGE_MANUAL_MAX_CHARS) {
    body = `${body.slice(0, KNOWLEDGE_MANUAL_MAX_CHARS)}\n\n…（正文超过 200KB，已截断）`;
  }
  const explicitTitle = typeof input?.title === 'string' ? input.title.replace(/\s+/g, ' ').trim() : '';
  const title = explicitTitle || defaultManualTitle(raw);
  const source = typeof input?.source === 'string' && input.source.trim() ? input.source.trim() : 'manual';
  const { document } = store.upsertKnowledgeDocument({
    sourceType: 'manual',
    sourceRef: `manual:${randomUUID()}`,
    url: '',
    title,
    snippet: knowledgeSnippet(raw),
    source,
    body,
    expiresAt: 0,
  });
  return document;
}
