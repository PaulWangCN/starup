import { randomUUID } from 'crypto';
import { ConversationContentPart, ConversationMessage } from '../types';
import { WebStore, StoredSessionContext } from './store';
import { resolveEffectiveModel } from './providers';
import { inferModelContextWindow, resolveModelWindow } from './modelCatalog';
import { CompactionRecord, ModelRef, SessionContextView, UiAttachment, UiMessage } from './types';
import { formatTextAttachmentBlock, missingTextAttachmentBlock } from '../shared/pastedText';
import {
  AcpService,
  acpRefId,
  formatAcpBlockSummary,
  formatAcpTokens,
} from './acp';

export type WebChatMessage = ConversationMessage & { reasoning_content?: string; name?: string };

export interface ModelContextInfo {
  model: string;
  provider: string;
  configId: string | null;
  contextWindow: number;
  maxOutputTokens: number;
  threshold: number;
  modelRef: ModelRef | null;
}

const DEFAULT_CONTEXT_WINDOW = 128000;
const DEFAULT_MAX_OUTPUT = 8192;
/** 单张图片的保守上下文预算（tokens）；用于阈值判断与压缩统计，不表示上游账单绝对值。 */
export const IMAGE_TOKEN_ESTIMATE = 800;

/** 提取协议无关内容中的纯文本；图片块与 base64 不进入 token 文本估算或摘要。 */
export function contentText(content: string | ConversationContentPart[] | null | undefined): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((p): p is Extract<ConversationContentPart, { type: 'text' }> => p.type === 'text')
    .map((p) => p.text || '')
    .join('\n');
}

function imageCount(content: string | ConversationContentPart[] | null | undefined): number {
  if (!Array.isArray(content)) return 0;
  return content.filter((p) => p.type === 'image_url').length;
}

export function estimateContentTokens(content: string | ConversationContentPart[] | null | undefined): number {
  if (typeof content === 'string') return estimateTextTokens(content || '');
  if (!Array.isArray(content)) return 0;
  let total = 0;
  for (const part of content) {
    if (part.type === 'text') total += estimateTextTokens(part.text || '');
    else if (part.type === 'image_url') total += IMAGE_TOKEN_ESTIMATE;
  }
  return total;
}

/** 粗略 token 估算：中文约 1 token/字，其他字符约 4 字符/token（与 DSH 的估算口径一致）。 */
export function estimateTextTokens(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  let other = 0;
  // 热路径：每轮上下文组装都会对整段提示词/工具结果/推理文本估算 token。
  // 用 charCodeAt 循环替代 for..of（避免逐码点分配字符串与迭代器），代理对按一个补充平面字符计入。
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        cjk += 1;
        i += 1;
        continue;
      }
    }
    if (code >= 0x2e80) cjk += 1;
    else other += 1;
  }
  return Math.ceil(cjk * 1.05 + other / 4);
}

/** 单条消息的基础 token 和（不含末尾整体 1.05 系数），供 estimateChatTokens 与会话视图分摊复用。 */
function messageTokenSum(m: WebChatMessage): number {
  let total = 6;
  total += estimateContentTokens(m.content);
  if (m.reasoning_content) total += estimateTextTokens(m.reasoning_content);
  if (m.tool_calls && m.tool_calls.length) total += estimateTextTokens(JSON.stringify(m.tool_calls));
  if (m.name) total += estimateTextTokens(m.name);
  return total;
}

export function estimateChatTokens(messages: WebChatMessage[]): number {
  let total = 0;
  for (const m of messages) {
    total += messageTokenSum(m);
  }
  return Math.ceil(total * 1.05);
}

/** 根据模型名推断上下文窗口（目录未命中时的兜底；目录与显式覆盖见 modelCatalog.ts）。 */
export function inferContextWindow(model: string): number {
  return inferModelContextWindow(model);
}

export function computeThreshold(window: number, maxOutput: number): number {
  const safeWindow = Math.max(2048, window || DEFAULT_CONTEXT_WINDOW);
  const out = Math.max(512, Math.min(maxOutput || DEFAULT_MAX_OUTPUT, Math.floor(safeWindow * 0.25)));
  const buffer = Math.min(20_000, Math.floor(safeWindow * 0.15));
  return Math.max(Math.floor(safeWindow * 0.5), safeWindow - out - buffer);
}

export function autoCompactEnabled(store: WebStore): boolean {
  return store.getSetting('autoCompact') !== '0';
}

export function resolveModelContext(store: WebStore, sessionId: string): ModelContextInfo {
  const row = store.getSessionRow(sessionId);
  const eff = row ? resolveEffectiveModel(store, row) : null;
  if (!eff) {
    const window = DEFAULT_CONTEXT_WINDOW;
    return {
      model: row?.modelId || store.getSetting('default_model') || '',
      provider: '',
      configId: null,
      contextWindow: window,
      maxOutputTokens: DEFAULT_MAX_OUTPUT,
      threshold: computeThreshold(window, DEFAULT_MAX_OUTPUT),
      modelRef: null,
    };
  }
  const modelRef = eff.record.models.find((m) => m.id === eff.model) || null;
  // 优先级：模型显式覆盖 > 内置模型目录（随包快照）> 启发式推断 / 供应商 maxTokens。
  const resolved = resolveModelWindow(eff.model, modelRef, {
    provider: eff.record.provider,
    providerId: eff.record.id,
    baseUrl: eff.record.baseUrl,
    fallbackMaxOutputTokens: eff.record.maxTokens,
  });
  const contextWindow = resolved.contextWindow;
  const maxOutputTokens = resolved.maxOutputTokens;
  return {
    model: eff.model,
    provider: eff.record.provider,
    configId: eff.record.id,
    contextWindow,
    maxOutputTokens,
    threshold: computeThreshold(contextWindow, maxOutputTokens),
    modelRef,
  };
}

export type ImageResolver = (attachment: UiAttachment) => string | null;
export type TextResolver = (attachment: UiAttachment) => string | null;

/**
 * 把数据库里保存的消息展开成模型请求格式（assistant.toolCalls → tool_calls + tool 结果）。
 * 带图片的用户消息在此时才读取附件 data URL 并组装协议无关内容块；文本附件在此时读成文本块（超长截断）；
 * 摘要/占位路径不读取二进制。
 */
export function expandStoredMessages(
  messages: UiMessage[],
  resolveImage?: ImageResolver,
  resolveText?: TextResolver
): WebChatMessage[] {
  const out: WebChatMessage[] = [];
  for (const m of messages) {
    if (m.role === 'user') {
      const allAttachments = m.attachments || [];
      const images = allAttachments.filter((a) => a.kind === 'image');
      const textAttachments = allAttachments.filter((a) => a.kind === 'text');
      const textBlocks = textAttachments.map((a) => {
        const content = resolveText ? resolveText(a) : null;
        return typeof content === 'string'
          ? formatTextAttachmentBlock(a.name, content)
          : missingTextAttachmentBlock(a.name);
      });
      if (images.length) {
        const parts: ConversationContentPart[] = [];
        for (const a of images) {
          const url = resolveImage ? resolveImage(a) : null;
          if (url) parts.push({ type: 'image_url', image_url: { url } });
        }
        for (const block of textBlocks) parts.push({ type: 'text', text: block });
        if (m.content) parts.push({ type: 'text', text: m.content });
        if (!parts.length) parts.push({ type: 'text', text: '（用户发送了图片，但附件文件当前不可用）' });
        out.push({ role: 'user', content: parts, timestamp: m.createdAt });
      } else if (textBlocks.length) {
        // 仅文本附件（无图片）：用户消息 content 直接是字符串 = 文本附件块 + 可选正文，纯文本协议与摘要路径都能直接复用。
        const content = textBlocks.join('\n\n');
        out.push({
          role: 'user',
          content: m.content ? `${content}\n\n${m.content}` : content,
          timestamp: m.createdAt,
        });
      } else {
        out.push({ role: 'user', content: m.content, timestamp: m.createdAt });
      }
      continue;
    }
    if (m.role !== 'assistant') continue;
    const calls = m.toolCalls || [];
    const msg: WebChatMessage = {
      role: 'assistant',
      content: m.content || '',
      timestamp: m.createdAt,
    };
    if (m.reasoning) msg.reasoning_content = m.reasoning;
    if (calls.length) {
      msg.tool_calls = calls.map((tc) => ({
        id: tc.id,
        type: 'function',
        function: { name: tc.name, arguments: tc.arguments },
      }));
    }
    out.push(msg);
    for (const tc of calls) {
      const raw = (tc.result || '').trim();
      let content: string;
      if (tc.success === false) content = raw && raw !== '工具执行失败' ? `工具执行失败：${raw}` : raw || '工具执行失败';
      else content = raw || '（执行成功，无输出）';
      out.push({ role: 'tool', tool_call_id: tc.id, content, timestamp: m.createdAt });
    }
  }
  return out;
}

function transcriptLine(m: WebChatMessage): string {
  if (m.role === 'tool') {
    const text = contentText(m.content).replace(/\s+/g, ' ').trim();
    return `[工具结果] ${text.length > 500 ? `${text.slice(0, 500)}…` : text}`;
  }
  const who = m.role === 'user' ? '用户' : '助手';
  const parts: string[] = [];
  const text = contentText(m.content).trim();
  if (text) parts.push(text);
  const images = imageCount(m.content);
  if (images) parts.push(images === 1 ? '[图片]' : `[图片×${images}]`);
  if (m.tool_calls && m.tool_calls.length) {
    const names = m.tool_calls.map((tc) => tc.function?.name || tc.id).join('、');
    parts.push(`（调用了工具：${names}）`);
  }
  if (!parts.length) return '';
  return `【${who}】${parts.join(' ')}`;
}

export function buildCompactionPrompt(previousSummary: string, transcript: WebChatMessage[]): WebChatMessage[] {
  const system = [
    '你是 StarUp 的会话压缩器。你的唯一任务是把较早的对话压缩成一份可长期沿用的中文工作摘要，供后续继续开发时参考。',
    '要求：',
    '1. 只输出摘要正文，不要调用工具，不要寒暄，不要复述本提示。',
    '2. 必须保留：用户的总体目标与明确约束、已确认的决定及理由、已修改或创建的文件路径、运行过的关键命令与结果、遇到的问题与解决方式、尚未解决的问题与下一步。',
    '3. 保留精确的标识符、路径、版本号、数字、报错信息；不要编造未出现的信息。',
    '4. 若给出“已有摘要”，把它与新对话合并去重，保持时间顺序与因果关系，不要丢失其中仍然有效的信息。',
    '5. 用 Markdown 小标题组织，控制在 1200 字以内；信息密度优先。',
  ].join('\n');
  const body = [
    previousSummary ? `## 已有摘要\n${previousSummary}` : '',
    '## 需要压缩的对话记录',
    transcript
      .map(transcriptLine)
      .filter(Boolean)
      .join('\n')
      .slice(0, 120_000),
  ]
    .filter(Boolean)
    .join('\n\n');
  return [
    { role: 'system', content: system, timestamp: Date.now() },
    { role: 'user', content: body, timestamp: Date.now() },
  ];
}

export interface CompactionOutcome {
  compacted: boolean;
  reason?: string;
  record?: CompactionRecord;
  view: SessionContextView;
}

export type SummarizeFn = (messages: WebChatMessage[], signal?: AbortSignal) => Promise<{ content: string }>;

export interface ContextOverhead {
  systemPrompt?: string;
  toolDefs?: unknown[];
}

const SUMMARY_HEADER = '[历史会话摘要] 以下是本会话较早内容的压缩记录，仅作为已发生事实的背景；继续以原始消息中的最新用户要求为准。\n\n';

/** expandStoredMessages 会把一条 UiMessage 展开成多少条 WebChatMessage（用于定位保留区起点，无需真的展开）。 */
function expandedMessageCount(m: UiMessage): number {
  if (m.role === 'user') return 1;
  if (m.role !== 'assistant') return 0;
  return 1 + (m.toolCalls || []).length;
}

// 工具定义列表在一次运行内是稳定引用，避免每一轮都对整个 toolDefs 做 JSON.stringify + 逐字符估算。
const toolDefsTokenCache = new WeakMap<object, number>();

/** 单条原始消息的展开结果与逐条 token 和（消息行写入后不再修改，可按 id 复用）。 */
interface CachedMessageExpansion {
  expandedCount: number;
  raw: WebChatMessage[];
  tokenSums: number[];
}

interface SessionMessageBundle {
  version: number;
  all: UiMessage[];
  rawMessages: WebChatMessage[];
  /** 与 all 一一对应：每条原始消息展开后的条数。 */
  expandedCounts: number[];
  /** 与 rawMessages 一一对应：每条展开后消息的 messageTokenSum。 */
  tokenSums: number[];
  /** 与 rawMessages 一一对应：稳定分配的 ACP 引用编号（mNNNNN）。 */
  refNos: number[];
  perMessage: Map<string, CachedMessageExpansion>;
}

/** 上下文消息缓存保留的会话数：同一实例服务多个会话（对话/任务步骤/并行子代理）时够用，又不会无界增长。 */
const CONTEXT_CACHE_SESSIONS = 8;

export class WebContextService {
  /** 按会话消息版本缓存的展开结果与逐条 token 估算；见 WebStore.messageVersion。 */
  private sessionCache = new Map<string, SessionMessageBundle>();
  readonly acpService: AcpService;

  constructor(
    private readonly store: WebStore,
    private readonly compactionModel = 'cm',
    private readonly imageResolver?: ImageResolver,
    private readonly textResolver?: TextResolver
  ) {
    this.acpService = new AcpService(store);
  }

  private expand(messages: UiMessage[]): WebChatMessage[] {
    return expandStoredMessages(messages, this.imageResolver, this.textResolver);
  }

  private messages(sessionId: string): UiMessage[] {
    return this.store.listMessages(sessionId);
  }

  /**
   * 取某会话的消息展开结果与逐条 token 和。同一消息版本内直接复用，避免每次 build 都全量
   * listMessages + 展开 + 逐字符估算 token；消息新增/删除导致版本变化时，只对未缓存的 id 重新展开与估算，
   * 历史消息复用已有条目（消息行一经写入不再修改）。
   */
  private sessionMessages(sessionId: string): SessionMessageBundle {
    const version = this.store.messageVersion(sessionId);
    const cached = this.sessionCache.get(sessionId);
    if (cached && cached.version === version) {
      // 刷新 LRU 顺序
      this.sessionCache.delete(sessionId);
      this.sessionCache.set(sessionId, cached);
      return cached;
    }
    const all = this.messages(sessionId);
    const prev = cached?.perMessage;
    const perMessage = new Map<string, CachedMessageExpansion>();
    const rawMessages: WebChatMessage[] = [];
    const expandedCounts: number[] = [];
    const tokenSums: number[] = [];
    const refParts: Array<{ messageId: string; partIndex: number; partCount: number; tokens: number }> = [];
    for (const m of all) {
      let entry = prev?.get(m.id);
      if (!entry) {
        const raw = this.expand([m]);
        entry = {
          expandedCount: expandedMessageCount(m),
          raw,
          tokenSums: raw.map((rm) => messageTokenSum(rm)),
        };
      }
      perMessage.set(m.id, entry);
      expandedCounts.push(entry.expandedCount);
      for (let partIndex = 0; partIndex < entry.raw.length; partIndex++) {
        rawMessages.push(entry.raw[partIndex]);
        const tokens = entry.tokenSums[partIndex] ?? 0;
        tokenSums.push(tokens);
        refParts.push({ messageId: m.id, partIndex, partCount: entry.raw.length, tokens });
      }
    }
    const refNos = this.store.ensureAcpMessageRefs(sessionId, refParts);
    const bundle: SessionMessageBundle = { version, all, rawMessages, expandedCounts, tokenSums, refNos, perMessage };
    this.sessionCache.delete(sessionId);
    this.sessionCache.set(sessionId, bundle);
    while (this.sessionCache.size > CONTEXT_CACHE_SESSIONS) {
      const oldest = this.sessionCache.keys().next().value;
      if (oldest === undefined) break;
      this.sessionCache.delete(oldest);
    }
    return bundle;
  }

  private retainedStart(messages: UiMessage[], ctx: StoredSessionContext | null): number {
    if (!ctx || (!ctx.summary && !ctx.cutoffMessageId)) return 0;
    if (ctx.cutoffMessageId) {
      const idx = messages.findIndex((m) => m.id === ctx.cutoffMessageId);
      if (idx >= 0) return idx;
    }
    return Math.max(0, Math.min(ctx.cutoffPosition || 0, messages.length));
  }

  private overheadTokens(overhead?: ContextOverhead): number {
    if (!overhead) return 0;
    let n = 0;
    if (overhead.systemPrompt) n += estimateTextTokens(overhead.systemPrompt) + 6;
    if (overhead.toolDefs && overhead.toolDefs.length) {
      let cached = toolDefsTokenCache.get(overhead.toolDefs);
      if (cached === undefined) {
        cached = estimateTextTokens(JSON.stringify(overhead.toolDefs));
        toolDefsTokenCache.set(overhead.toolDefs, cached);
      }
      n += cached;
    }
    return Math.ceil(n * 1.05);
  }

  /** 组装真正发给模型的上下文与当前会话上下文状态（不调用任何模型）。 */
  build(
    sessionId: string,
    opts: { overhead?: ContextOverhead; info?: ModelContextInfo; historyLimit?: number } = {}
  ): { messages: WebChatMessage[]; rawMessages: WebChatMessage[]; meta: ModelContextInfo; view: SessionContextView } {
    // 消息读取、展开与逐条 token 估算按会话消息版本缓存：同一版本内重复 build（一次发送会触发多次）不再全量重算。
    const bundle = this.sessionMessages(sessionId);
    const all = bundle.all;
    const ctx = this.store.getSessionContext(sessionId);
    const meta = opts.info || resolveModelContext(this.store, sessionId);
    const start = this.retainedStart(all, ctx);
    // 保留区只是 rawMessages 的后缀：按每条原始消息的展开条数累计偏移切分。
    let coveredCount = 0;
    for (let i = 0; i < start && i < all.length; i++) coveredCount += bundle.expandedCounts[i];
    const summary = ctx?.summary || '';
    const summaryMessage: WebChatMessage | null = summary
      ? { role: 'user', content: SUMMARY_HEADER + summary, timestamp: ctx?.updatedAt || Date.now() }
      : null;
    const summaryTokens = summary ? estimateTextTokens(summary) : 0;
    const overhead = this.overheadTokens(opts.overhead);

    // ACP 投影：活跃压缩块覆盖的消息片段由摘要消息替代；其余每条消息片段带稳定 mNNNNN 标签。
    // 原始消息始终保留在 messages 表中，解压/压缩只改变这里的投影结果。
    const activeBlocks = this.store.listAcpBlocks(sessionId).filter((b) => b.active);
    const blockAnchors = new Map<number, (typeof activeBlocks)[number]>();
    const coveredIndexes = new Set<number>();
    for (const block of activeBlocks) {
      let anchor = -1;
      for (let i = coveredCount; i < bundle.rawMessages.length; i++) {
        const ref = bundle.refNos[i];
        if (ref >= block.startRef && ref <= block.endRef) {
          if (anchor < 0) anchor = i;
          coveredIndexes.add(i);
        }
      }
      if (anchor >= 0 && !blockAnchors.has(anchor)) blockAnchors.set(anchor, block);
    }
    const toolNames = new Map<string, string>();
    for (const raw of bundle.rawMessages) {
      if (raw.role === 'assistant' && raw.tool_calls) {
        for (const tc of raw.tool_calls) {
          if (tc.id) toolNames.set(tc.id, tc.function?.name || 'tool');
        }
      }
    }
    const messages: WebChatMessage[] = [];
    if (summaryMessage) messages.push(summaryMessage);
    for (let i = coveredCount; i < bundle.rawMessages.length; i++) {
      const anchorBlock = blockAnchors.get(i);
      if (anchorBlock) {
        messages.push({ role: 'user', content: formatAcpBlockSummary(anchorBlock), timestamp: anchorBlock.createdAt });
      }
      if (coveredIndexes.has(i)) continue;
      const raw = bundle.rawMessages[i];
      const refNo = bundle.refNos[i] || 0;
      if (!refNo) {
        messages.push(raw);
        continue;
      }
      const tokens = bundle.tokenSums[i] || 0;
      const rawType = raw.role === 'tool' ? `tool:${toolNames.get(raw.tool_call_id || '') || 'result'}` : raw.role;
      const safeType = rawType.replace(/[^A-Za-z0-9_.:-]/g, '_');
      const tag = `<acp tokens="${formatAcpTokens(tokens)}" type="${safeType}">${acpRefId(refNo)}</acp>`;
      const content = Array.isArray(raw.content)
        ? [{ type: 'text' as const, text: tag }, ...raw.content]
        : `${tag}\n${raw.content || ''}`;
      const copy: WebChatMessage = { ...raw, content };
      if (Array.isArray(raw.content)) copy.content = content as any;
      messages.push(copy);
    }
    const rawTokens = estimateChatTokens(bundle.rawMessages) + overhead;
    const estimatedTokens = estimateChatTokens(messages) + overhead;
    const view: SessionContextView = {
      sessionId,
      model: meta.model,
      contextWindow: meta.contextWindow,
      maxOutputTokens: meta.maxOutputTokens,
      threshold: meta.threshold,
      autoCompact: autoCompactEnabled(this.store),
      estimatedTokens,
      rawTokens,
      usagePercent: Math.min(999, Math.round((estimatedTokens / Math.max(1, meta.threshold)) * 100)),
      contextPercent: Math.min(999, Math.round((estimatedTokens / Math.max(1, meta.contextWindow)) * 100)),
      summary,
      summaryTokens,
      summaryUpdatedAt: ctx?.updatedAt || null,
      cutoffMessageId: ctx?.cutoffMessageId || null,
      coveredMessages: summary ? start : 0,
      totalMessages: all.length,
      compactions: ctx?.compactions || 0,
      tokensSaved: ctx?.tokensSaved || 0,
      history: this.store.listCompactions(sessionId, opts.historyLimit || 20).map(({ summary: _s, ...rest }) => rest),
      updatedAt: ctx?.updatedAt || null,
      acp: this.acpService.view(sessionId),
    };
    return { messages, rawMessages: bundle.rawMessages.slice(), meta, view };
  }

  status(sessionId: string, opts: { overhead?: ContextOverhead; info?: ModelContextInfo } = {}): SessionContextView {
    return this.build(sessionId, opts).view;
  }

  /**
   * 还原一段引用区间内的原始消息为可读文本（decompress full / toFile 使用）。
   * 只读取消息与引用表，不改变任何状态、不调用模型。
   */
  renderRefRange(sessionId: string, startRef: number, endRef: number): string {
    const bundle = this.sessionMessages(sessionId);
    const toolNames = new Map<string, string>();
    for (const raw of bundle.rawMessages) {
      if (raw.role === 'assistant' && raw.tool_calls) {
        for (const tc of raw.tool_calls) {
          if (tc.id) toolNames.set(tc.id, tc.function?.name || 'tool');
        }
      }
    }
    const blocks: string[] = [];
    for (let i = 0; i < bundle.rawMessages.length; i++) {
      const ref = bundle.refNos[i];
      if (!(ref >= startRef && ref <= endRef)) continue;
      const m = bundle.rawMessages[i];
      const roleLabel =
        m.role === 'tool' ? `tool:${toolNames.get(m.tool_call_id || '') || 'result'}` : m.role === 'assistant' ? 'assistant' : 'user';
      const lines: string[] = [`### ${acpRefId(ref)} · ${roleLabel}`];
      const body = contentText(m.content).trim();
      if (body) lines.push(body);
      if (m.reasoning_content) lines.push(`（推理）\n${m.reasoning_content}`);
      if (m.tool_calls && m.tool_calls.length) {
        for (const tc of m.tool_calls) {
          const fn = tc.function?.name || tc.id || 'tool';
          lines.push(`（工具调用 ${tc.id || ''}）${fn}(${tc.function?.arguments || ''})`);
        }
      }
      if (!body && !m.tool_calls?.length) lines.push('（空）');
      blocks.push(lines.join('\n'));
    }
    return blocks.join('\n\n');
  }

  /**
   * 把保留区之前的一段消息压缩进滚动摘要。压缩范围从当前摘要边界到“保留尾部”的起点；
   * 每条消息都是完整消息，因此不会把 assistant(tool_calls) 与 tool 结果拆开。
   */
  async compact(
    sessionId: string,
    summarize: SummarizeFn,
    opts: { mode?: 'auto' | 'manual'; overhead?: ContextOverhead; info?: ModelContextInfo; signal?: AbortSignal; maxSummaryInputTokens?: number } = {}
  ): Promise<CompactionOutcome> {
    const startedAt = Date.now();
    const all = this.messages(sessionId);
    const ctx = this.store.getSessionContext(sessionId);
    const meta = opts.info || resolveModelContext(this.store, sessionId);
    const start = this.retainedStart(all, ctx);
    const viewBefore = this.build(sessionId, { overhead: opts.overhead, info: meta }).view;
    if (!all.length) return { compacted: false, reason: '会话还没有消息', view: viewBefore };
    // 活跃 ACP 压缩块与旧版滚动摘要互斥：旧版摘要会整段替换消息，叠加 ACP 投影会让摘要与原文重复。
    if (viewBefore.acp?.activeBlocks) {
      return {
        compacted: false,
        reason: '当前已有活跃的 ACP 压缩块；请先展开全部原文（或让模型继续用 compress 管理），再使用旧版滚动总结',
        view: viewBefore,
      };
    }

    // 选择保留的尾部：至少保留最后 2 条消息；预算约为窗口的 20%，最多 24000 tokens，并且不超过阈值的一半。
    const keepBudget = Math.max(1024, Math.min(24_000, Math.floor(meta.contextWindow * 0.2)));
    let keepTokens = 0;
    let splitIndex = all.length;
    const expanded = this.expand(all);
    const perMessageTokens = new Map<string, number>();
    // 逐条计算每条原始消息展开后的 token
    {
      let cursor = 0;
      for (const m of all) {
        const expandedOne = this.expand([m]);
        const countForMessage = Math.max(1, expandedOne.length);
        perMessageTokens.set(m.id, estimateChatTokens(expanded.slice(cursor, cursor + countForMessage)));
        cursor += countForMessage;
      }
    }
    for (let i = all.length - 1; i >= start; i--) {
      const t = perMessageTokens.get(all[i].id) || 0;
      const remaining = all.length - i;
      if (remaining > 2 && keepTokens + t > keepBudget) {
        splitIndex = i + 1;
        break;
      }
      keepTokens += t;
      splitIndex = i;
    }
    // 保留区不能超过总长度；整段历史都在保留预算内时无需（也不应）压缩。
    if (splitIndex <= start || splitIndex >= all.length) {
      return { compacted: false, reason: '当前没有可压缩的早期消息（需要更多对话）', view: viewBefore };
    }

    const slice = all.slice(start, splitIndex);
    const transcript = this.expand(slice);
    const prompt = buildCompactionPrompt(ctx?.summary || '', transcript);
    let raw = '';
    try {
      const res = await summarize(prompt, opts.signal);
      raw = String(res?.content || '').trim();
    } catch (e: any) {
      return { compacted: false, reason: `摘要生成失败：${e?.message || String(e)}`, view: viewBefore };
    }
    raw = raw.replace(/^```(?:markdown|md)?\s*\n?/i, '').replace(/\n?```\s*$/i, '').trim();
    if (!raw) return { compacted: false, reason: '模型返回了空摘要，已保留原上下文', view: viewBefore };
    if (raw.length > 16_000) raw = raw.slice(0, 16_000) + '\n…（摘要已截断）';

    const firstKept = all[splitIndex];
    const now = Date.now();
    const savedRow = this.store.upsertSessionContext(sessionId, {
      summary: raw,
      summaryTokens: estimateTextTokens(raw),
      cutoffMessageId: firstKept.id,
      cutoffPosition: splitIndex,
      compactions: (ctx?.compactions || 0) + 1,
      tokensSaved: ctx?.tokensSaved || 0,
      lastModel: meta.model,
      updatedAt: now,
    });
    const viewAfterRaw = this.build(sessionId, { overhead: opts.overhead, info: meta }).view;
    // 摘要比原文还占空间时不做无意义的压缩，回滚并保留完整原始消息（避免越压越长）。
    if (viewAfterRaw.estimatedTokens >= viewBefore.estimatedTokens) {
      if (ctx) this.store.upsertSessionContext(sessionId, ctx);
      else this.store.deleteSessionContext(sessionId);
      return {
        compacted: false,
        reason: `压缩未减少上下文占用（${viewBefore.estimatedTokens} → ${viewAfterRaw.estimatedTokens} tokens），已保留原始消息`,
        view: viewBefore,
      };
    }
    const deltaSaved = Math.max(0, viewBefore.estimatedTokens - viewAfterRaw.estimatedTokens);
    this.store.upsertSessionContext(sessionId, { tokensSaved: savedRow.tokensSaved + deltaSaved, updatedAt: now });
    // 重新读取一次，让返回给前端的视图带上累计节省的 tokens。
    const viewAfter = this.build(sessionId, { overhead: opts.overhead, info: meta }).view;
    const record: CompactionRecord = {
      id: randomUUID(),
      sessionId,
      mode: opts.mode || 'auto',
      model: meta.model || this.compactionModel,
      tokensBefore: viewBefore.estimatedTokens,
      tokensAfter: viewAfter.estimatedTokens,
      savedTokens: deltaSaved,
      summarizedMessages: slice.length,
      keptMessages: all.length - splitIndex,
      durationMs: Date.now() - startedAt,
      createdAt: now,
    };
    this.store.insertCompaction({ ...record, summary: raw });
    return { compacted: true, record, view: viewAfter };
  }

  /** 清空会话摘要（原始消息仍在，仅恢复完整上下文）。 */
  reset(sessionId: string): void {
    this.acpService.restoreAll(sessionId);
    this.store.deleteSessionContext(sessionId);
  }
}
