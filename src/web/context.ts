import { randomUUID } from 'crypto';
import { ConversationMessage } from '../types';
import { WebStore, StoredSessionContext } from './store';
import { resolveEffectiveModel } from './providers';
import { CompactionRecord, ModelRef, SessionContextView, UiMessage } from './types';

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

/** 粗略 token 估算：中文约 1 token/字，其他字符约 4 字符/token（与 DSH 的估算口径一致）。 */
export function estimateTextTokens(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  let other = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) || 0;
    if (code >= 0x2e80) cjk += 1;
    else other += 1;
  }
  return Math.ceil(cjk * 1.05 + other / 4);
}

export function estimateChatTokens(messages: WebChatMessage[]): number {
  let total = 0;
  for (const m of messages) {
    total += 6;
    total += estimateTextTokens(m.content || '');
    if (m.reasoning_content) total += estimateTextTokens(m.reasoning_content);
    if (m.tool_calls && m.tool_calls.length) total += estimateTextTokens(JSON.stringify(m.tool_calls));
    if (m.name) total += estimateTextTokens(m.name);
  }
  return Math.ceil(total * 1.05);
}

/** 根据模型名推断上下文窗口（可在模型配置里显式覆盖）。 */
export function inferContextWindow(model: string): number {
  const id = (model || '').toLowerCase();
  if (!id) return DEFAULT_CONTEXT_WINDOW;
  if (/gemini/.test(id)) return 1_000_000;
  if (/claude/.test(id)) return 200_000;
  if (/deepseek/.test(id)) return /coder/.test(id) ? 65_536 : 128_000;
  if (/qwen.*long/.test(id)) return 1_000_000;
  if (/qwen|qwq/.test(id)) return 131_072;
  if (/kimi|moonshot|glm|zhipu|doubao|seed|ernie|hunyuan|minimax|abab|step-|yi-/.test(id)) return 128_000;
  if (/gpt-3\.5/.test(id)) return 16_385;
  if (/gpt-4\.1|gpt-4o|gpt-4-turbo|gpt-5|o1|o3|o4/.test(id)) return 128_000;
  if (/gpt-4|gpt-3|text-davinci/.test(id)) return 8_192;
  if (/llama|mistral|mixtral|codestral|command-r|grok/.test(id)) return 128_000;
  return DEFAULT_CONTEXT_WINDOW;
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
  const contextWindow = modelRef?.contextWindow || inferContextWindow(eff.model);
  const maxOutputTokens = modelRef?.maxOutputTokens || eff.record.maxTokens || DEFAULT_MAX_OUTPUT;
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

/** 把数据库里保存的消息展开成模型请求格式（assistant.toolCalls → tool_calls + tool 结果）。 */
export function expandStoredMessages(messages: UiMessage[]): WebChatMessage[] {
  const out: WebChatMessage[] = [];
  for (const m of messages) {
    if (m.role === 'user') {
      out.push({ role: 'user', content: m.content, timestamp: m.createdAt });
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
    const text = (m.content || '').replace(/\s+/g, ' ').trim();
    return `[工具结果] ${text.length > 500 ? `${text.slice(0, 500)}…` : text}`;
  }
  const who = m.role === 'user' ? '用户' : '助手';
  const parts: string[] = [];
  if (m.content && m.content.trim()) parts.push(m.content.trim());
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

export class WebContextService {
  constructor(private readonly store: WebStore, private readonly compactionModel = 'cm') {}

  private messages(sessionId: string): UiMessage[] {
    return this.store.listMessages(sessionId);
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
    if (overhead.toolDefs && overhead.toolDefs.length) n += estimateTextTokens(JSON.stringify(overhead.toolDefs));
    return Math.ceil(n * 1.05);
  }

  /** 组装真正发给模型的上下文与当前会话上下文状态（不调用任何模型）。 */
  build(
    sessionId: string,
    opts: { overhead?: ContextOverhead; info?: ModelContextInfo; historyLimit?: number } = {}
  ): { messages: WebChatMessage[]; rawMessages: WebChatMessage[]; meta: ModelContextInfo; view: SessionContextView } {
    const all = this.messages(sessionId);
    const ctx = this.store.getSessionContext(sessionId);
    const meta = opts.info || resolveModelContext(this.store, sessionId);
    const start = this.retainedStart(all, ctx);
    const retained = start > 0 ? all.slice(start) : all;
    const rawMessages = expandStoredMessages(all);
    const expandedAll = expandStoredMessages(retained);
    const summary = ctx?.summary || '';
    const messages: WebChatMessage[] = [];
    if (summary) messages.push({ role: 'user', content: SUMMARY_HEADER + summary, timestamp: ctx?.updatedAt || Date.now() });
    messages.push(...expandedAll);
    const summaryTokens = summary ? estimateTextTokens(summary) : 0;
    const rawTokens = estimateChatTokens(rawMessages) + this.overheadTokens(opts.overhead);
    const estimatedTokens = estimateChatTokens(messages) + this.overheadTokens(opts.overhead);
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
    };
    return { messages, rawMessages, meta, view };
  }

  status(sessionId: string, opts: { overhead?: ContextOverhead; info?: ModelContextInfo } = {}): SessionContextView {
    return this.build(sessionId, opts).view;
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

    // 选择保留的尾部：至少保留最后 2 条消息；预算约为窗口的 20%，最多 24000 tokens，并且不超过阈值的一半。
    const keepBudget = Math.max(1024, Math.min(24_000, Math.floor(meta.contextWindow * 0.2)));
    let keepTokens = 0;
    let splitIndex = all.length;
    const expanded = expandStoredMessages(all);
    const perMessageTokens = new Map<string, number>();
    // 逐条计算每条原始消息展开后的 token
    {
      let cursor = 0;
      for (const m of all) {
        const expandedOne = expandStoredMessages([m]);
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
    const transcript = expandStoredMessages(slice);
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

  /** 若达到阈值且开启自动压缩则压缩；失败不抛出，返回原因。 */
  async maybeCompact(
    sessionId: string,
    summarize: SummarizeFn,
    opts: { overhead?: ContextOverhead; info?: ModelContextInfo; signal?: AbortSignal } = {}
  ): Promise<CompactionOutcome & { attempted: boolean }> {
    const before = this.build(sessionId, opts).view;
    if (!before.autoCompact) return { compacted: false, attempted: false, view: before };
    if (before.estimatedTokens < before.threshold) return { compacted: false, attempted: false, view: before };
    const res = await this.compact(sessionId, summarize, { ...opts, mode: 'auto' });
    return { ...res, attempted: true };
  }

  /** 清空会话摘要（原始消息仍在，仅恢复完整上下文）。 */
  reset(sessionId: string): void {
    this.store.deleteSessionContext(sessionId);
  }
}
