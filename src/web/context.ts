import { ConversationContentPart, ConversationMessage } from '../types';
import { WebStore, StoredSessionContext } from './store';
import { resolveEffectiveModel } from './providers';
import { resolveModelWindow } from './modelCatalog';
import { ModelRef, SessionContextView, UiAttachment, UiMessage } from './types';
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

/** 自动压缩阈值最多取上下文窗口的 75%（同时受输出 token 安全余量约束）。 */
export const AUTO_COMPACT_WINDOW_RATIO = 0.75;

export function computeThreshold(window: number, maxOutput: number): number {
  const safeWindow = Math.max(2048, window || DEFAULT_CONTEXT_WINDOW);
  const out = Math.max(512, Math.min(maxOutput || DEFAULT_MAX_OUTPUT, Math.floor(safeWindow * 0.25)));
  const buffer = Math.min(20_000, Math.floor(safeWindow * 0.15));
  const safe = Math.max(Math.floor(safeWindow * 0.5), safeWindow - out - buffer);
  return Math.min(safe, Math.floor(safeWindow * AUTO_COMPACT_WINDOW_RATIO));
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
    if (m.role === 'system') {
      // 系统记录/指令原样以 role:'system' 进入模型上下文（不带附件逻辑，不计作「用户」消息）。
      out.push({ role: 'system', content: m.content, timestamp: m.createdAt });
      continue;
    }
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

export interface ContextOverhead {
  systemPrompt?: string;
  toolDefs?: unknown[];
}

const SUMMARY_HEADER = '[历史会话摘要] 以下是本会话较早内容的压缩记录，仅作为已发生事实的背景；继续以原始消息中的最新用户要求为准。\n\n';

/** 系统兜底自动压缩：生成摘要的上限与最小可压缩区间（tokens）。 */
export const ACP_AUTO_SUMMARY_MAX_CHARS = 4000;
const AUTO_COMPACT_MIN_RANGE_TOKENS = 200;

/**
 * 系统兜底 ACP 压缩所用的摘要提示词：把较早的对话记录交给辅助模型，
 * 输出「第一行主题 + 摘要正文」，由 Runner 写入 ACP 压缩块（原始消息保留，可展开）。
 */
export function buildAcpAutoSummaryPrompt(transcript: string): WebChatMessage[] {
  const system = [
    '你是 StarUp 的会话压缩器。请把下面这段较早的对话记录压缩成一个可供后续继续开发参考的 ACP 压缩块。',
    '输出格式严格为：',
    '第一行：主题（不超过 24 个字，纯文本，不要编号或「主题：」前缀）',
    '从下一行起：摘要正文（可用 Markdown 小标题）',
    '要求：',
    '1. 只输出压缩结果，不要调用工具、不要寒暄、不要复述本提示、不要用代码块包裹。',
    '2. 必须保留：用户的总体目标与明确约束、已确认的决定及理由、已修改或创建的文件路径、运行过的关键命令与结果、遇到的问题与解决方式、尚未解决的问题与下一步。',
    '3. 保留精确的标识符、路径、版本号、数字、报错信息；不要编造未出现的信息。',
    '4. 摘要控制在 1200 字以内，信息密度优先；以后需要原文时可以通过 decompress 展开。',
  ].join('\n');
  const body = `## 需要压缩的对话记录（较早的部分）\n${transcript.trim().slice(0, 120_000)}`;
  return [
    { role: 'system', content: system, timestamp: Date.now() },
    { role: 'user', content: body, timestamp: Date.now() },
  ];
}

/** 解析自动压缩摘要：第一行是主题，其余是摘要正文；不符合格式时回退为通用主题 + 全文摘要。 */
export function parseAcpAutoSummary(raw: string): { topic: string; summary: string } | null {
  let text = String(raw || '').replace(/\r\n?/g, '\n').trim();
  if (!text) return null;
  text = text.replace(/^```[a-zA-Z]*\s*\n?/, '').replace(/\n?```\s*$/, '').trim();
  if (!text) return null;
  const lines = text.split('\n');
  let idx = 0;
  while (idx < lines.length && !lines[idx].trim()) idx++;
  if (idx >= lines.length) return null;
  const first = lines[idx]
    .trim()
    .replace(/^(主题|title|topic)\s*[:：]\s*/i, '')
    .replace(/^#{1,6}\s*/, '')
    .trim();
  const rest = lines.slice(idx + 1).join('\n').trim();
  let topic = first;
  let summary = rest;
  if (!summary || first.length > 60) {
    // 模型没有按「第一行主题、其余摘要」输出：整段当作摘要，主题用通用标题。
    topic = '较早对话摘要';
    summary = text;
  } else if (!topic) {
    topic = '较早对话摘要';
  }
  summary = summary.slice(0, ACP_AUTO_SUMMARY_MAX_CHARS).trim();
  if (summary.length < 8) return null;
  return { topic: topic.slice(0, 120), summary };
}

/** 系统兜底自动压缩挑出的引用区间（完整消息边界、无活跃块覆盖）。 */
export interface AutoAcpRangePlan {
  startRef: number;
  endRef: number;
  refCount: number;
  tokensBefore: number;
}

export interface AutoAcpPlanOptions {
  contextWindow?: number;
  keepTailRatio?: number;
  maxKeepTokens?: number;
  minKeepMessages?: number;
}

/** expandStoredMessages 会把一条 UiMessage 展开成多少条 WebChatMessage（用于定位保留区起点，无需真的展开）。 */
function expandedMessageCount(m: UiMessage): number {
  if (m.role === 'user' || m.role === 'system') return 1;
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
   * 系统兜底自动压缩挑选区间：从最早的未被活跃块覆盖的消息开始，
   * 到保留尾部（约窗口 20%、最多 24000 tokens、至少最近 2 条消息）之前结束；
   * 不跨越活跃块、不覆盖最新用户消息或最新消息片段，起止都落在完整消息边界上。
   * 找不到可压缩区间（或区间太小）时返回 null。
   */
  planAutoAcpRange(sessionId: string, opts: AutoAcpPlanOptions = {}): AutoAcpRangePlan | null {
    const bundle = this.sessionMessages(sessionId);
    const n = bundle.all.length;
    if (!n) return null;
    const window = Math.max(2048, opts.contextWindow || DEFAULT_CONTEXT_WINDOW);
    const keepRatio = opts.keepTailRatio ?? 0.2;
    const keepBudget = Math.max(1024, Math.min(opts.maxKeepTokens ?? 24_000, Math.floor(window * keepRatio)));
    const minKeep = Math.max(1, Math.floor(opts.minKeepMessages ?? 2));
    const starts: number[] = new Array(n);
    const ends: number[] = new Array(n);
    const tokenSums: number[] = new Array(n);
    let cursor = 0;
    for (let i = 0; i < n; i++) {
      const count = bundle.expandedCounts[i] || 0;
      starts[i] = cursor;
      ends[i] = cursor + count - 1;
      let tokens = 0;
      for (let k = 0; k < count; k++) tokens += bundle.tokenSums[cursor + k] || 0;
      tokenSums[i] = tokens;
      cursor += count;
    }
    let latestUserIdx = -1;
    // 最近一条系统记录/指令消息（仅用于会话完全没有 user 消息时的保护边界，不能覆盖最新用户消息的保护）。
    let latestInstructionIdx = -1;
    let latestIdx = -1;
    for (let i = 0; i < n; i++) {
      if (!bundle.expandedCounts[i]) continue;
      latestIdx = i;
      if (bundle.all[i].role === 'user') {
        latestUserIdx = i;
        latestInstructionIdx = i;
      } else if (bundle.all[i].role === 'system') {
        latestInstructionIdx = i;
      }
    }
    if (latestIdx < 0) return null;
    // 保护边界：只要存在 user 消息，最新用户消息必须留在压缩区间之外（即使其后又追加了 system 记录/提醒）；
    // 仅当会话完全没有 user 消息时，才退回最新系统记录，再退回最新消息。
    const latestProtectedIdx = latestUserIdx >= 0 ? latestUserIdx : latestInstructionIdx >= 0 ? latestInstructionIdx : latestIdx;
    // 保留尾部：至少最近 minKeep 条消息，按 keepBudget 向前扩展。
    let keepStart = n;
    let keepTokens = 0;
    let keepCount = 0;
    for (let i = n - 1; i >= 0; i--) {
      const tokens = tokenSums[i] || 0;
      if (keepCount >= minKeep && keepTokens + tokens > keepBudget) break;
      keepTokens += tokens;
      keepCount += 1;
      keepStart = i;
    }
    // 最新用户消息必须保留在上下文中；最新消息片段也受 ACP 保护，区间必须在它们之前结束。
    const endLimit = Math.min(keepStart - 1, latestProtectedIdx - 1, latestIdx - 1);
    if (endLimit < 0) return null;
    const active = this.store.listAcpBlocks(sessionId).filter((b) => b.active);
    const refStartOf = (i: number): number => {
      const count = bundle.expandedCounts[i] || 0;
      return count > 0 ? bundle.refNos[starts[i]] || 0 : 0;
    };
    const refEndOf = (i: number): number => {
      const count = bundle.expandedCounts[i] || 0;
      return count > 0 ? bundle.refNos[ends[i]] || 0 : 0;
    };
    const isCovered = (i: number): boolean => {
      const a = refStartOf(i);
      const b = refEndOf(i);
      if (!a || !b) return false;
      return active.some((blk) => a <= blk.endRef && b >= blk.startRef);
    };
    let s = 0;
    while (s <= endLimit) {
      while (s <= endLimit && ((bundle.expandedCounts[s] || 0) === 0 || isCovered(s))) s++;
      if (s > endLimit) return null;
      let e = s;
      while (e + 1 <= endLimit && !isCovered(e + 1)) e++;
      while (e >= s && (bundle.expandedCounts[e] || 0) === 0) e--;
      if (e >= s) {
        let refCount = 0;
        let tokensBefore = 0;
        let startRef = 0;
        let endRef = 0;
        for (let i = s; i <= e; i++) {
          const count = bundle.expandedCounts[i] || 0;
          if (!count) continue;
          refCount += count;
          tokensBefore += tokenSums[i] || 0;
          if (!startRef) startRef = refStartOf(i);
          endRef = refEndOf(i);
        }
        if (startRef && endRef && refCount >= 2 && tokensBefore >= AUTO_COMPACT_MIN_RANGE_TOKENS) {
          return { startRef, endRef, refCount, tokensBefore };
        }
      }
      // 当前空闲段太小：继续看下一个被活跃块隔开的空闲段。
      s = e + 1;
    }
    return null;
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
        m.role === 'tool' ? `tool:${toolNames.get(m.tool_call_id || '') || 'result'}` : m.role === 'system' ? 'system' : m.role === 'assistant' ? 'assistant' : 'user';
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

  /** 清空会话摘要（原始消息仍在，仅恢复完整上下文）。 */
  reset(sessionId: string): void {
    this.acpService.restoreAll(sessionId);
    this.store.deleteSessionContext(sessionId);
  }
}
