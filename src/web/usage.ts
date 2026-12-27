import { randomUUID } from 'crypto';
import { WebStore, StoredUsage } from './store';
import { SessionUsageTotals, UsageRecord, UsageSummary } from './types';
import { estimateTextTokens } from './context';

export interface RawUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  prompt_cache_hit_tokens?: number;
  prompt_cache_miss_tokens?: number;
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
  prompt_tokens_details?: { cached_tokens?: number };
  completion_tokens_details?: { reasoning_tokens?: number };
  [key: string]: unknown;
}

export interface TokenBreakdown {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  cachedTokens: number;
  reasoningTokens: number;
}

export function normalizeUsage(raw: RawUsage | undefined | null, fallback?: { promptText?: string; completionText?: string }): TokenBreakdown & { estimated: boolean } {
  const r = raw || {};
  let prompt = toNum(r.prompt_tokens ?? r.input_tokens);
  let completion = toNum(r.completion_tokens ?? r.output_tokens);
  let total = toNum(r.total_tokens);
  let estimated = false;
  if (prompt === 0 && fallback?.promptText) {
    prompt = estimateTextTokens(fallback.promptText);
    estimated = true;
  }
  if (completion === 0 && fallback?.completionText) {
    completion = estimateTextTokens(fallback.completionText);
    estimated = true;
  }
  if (total === 0) total = prompt + completion;
  if (prompt === 0 && completion === 0 && total > 0) {
    // 某些兼容网关只给 total
    prompt = total;
  }
  const cached = toNum(r.prompt_cache_hit_tokens ?? r.cache_read_input_tokens ?? r.prompt_tokens_details?.cached_tokens);
  let reasoning = toNum(r.completion_tokens_details?.reasoning_tokens);
  if (!reasoning && typeof r.reasoning_tokens === 'number') reasoning = toNum(r.reasoning_tokens);
  return { promptTokens: prompt, completionTokens: completion, totalTokens: total, cachedTokens: Math.min(cached, prompt || cached), reasoningTokens: reasoning, estimated };
}

function toNum(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
}

export interface UsageContext {
  sessionId?: string | null;
  runId?: string | null;
  taskId?: string | null;
  agentId?: string | null;
  configId?: string | null;
  provider: string;
  model: string;
  protocol: string;
  source?: string;
  /** 模型配置中的参考价格（美元 / 百万 tokens）。 */
  pricing?: { inputPrice?: number; outputPrice?: number; cacheReadPrice?: number } | null;
  usage?: RawUsage | null;
  fallbackText?: { promptText?: string; completionText?: string };
}

/** 根据模型参考价格计算本次调用成本；缺少输入或输出单价时视为未定价。 */
export function computeCost(tokens: TokenBreakdown, pricing?: UsageContext['pricing']): { costUsd: number; priced: boolean } {
  const input = Number(pricing?.inputPrice);
  const output = Number(pricing?.outputPrice);
  if (!Number.isFinite(input) || !Number.isFinite(output) || input < 0 || output < 0) return { costUsd: 0, priced: false };
  const cachePrice = Number.isFinite(Number(pricing?.cacheReadPrice)) && Number(pricing?.cacheReadPrice) >= 0 ? Number(pricing?.cacheReadPrice) : input;
  const uncachedPrompt = Math.max(0, tokens.promptTokens - tokens.cachedTokens);
  const cost = (uncachedPrompt * input + tokens.cachedTokens * cachePrice + tokens.completionTokens * output) / 1_000_000;
  return { costUsd: Math.round(cost * 1e8) / 1e8, priced: true };
}

export function toPublicUsage(row: StoredUsage): UsageRecord {
  const { priced: _priced, ...rest } = row;
  return { ...rest, priced: _priced };
}

export function emptyUsageTotals(): SessionUsageTotals {
  return { calls: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0, cachedTokens: 0, reasoningTokens: 0, costUsd: 0, pricedCalls: 0, unpricedCalls: 0 };
}

/** 把若干条用量记录聚合为会话/单轮汇总（纯函数）。 */
export function summarizeUsageTotals(
  rows: Array<Pick<UsageRecord, 'promptTokens' | 'completionTokens' | 'totalTokens' | 'cachedTokens' | 'reasoningTokens' | 'costUsd' | 'priced'>>
): SessionUsageTotals {
  const totals = emptyUsageTotals();
  for (const r of rows) {
    totals.calls += 1;
    totals.promptTokens += r.promptTokens || 0;
    totals.completionTokens += r.completionTokens || 0;
    totals.totalTokens += r.totalTokens || 0;
    totals.cachedTokens += r.cachedTokens || 0;
    totals.reasoningTokens += r.reasoningTokens || 0;
    totals.costUsd += r.costUsd || 0;
    if (r.priced) totals.pricedCalls += 1;
    else totals.unpricedCalls += 1;
  }
  totals.costUsd = Math.round(totals.costUsd * 1e8) / 1e8;
  return totals;
}

export class UsageService {
  constructor(private readonly store: WebStore) {}

  record(input: UsageContext): UsageRecord {
    const tokens = normalizeUsage(input.usage, input.fallbackText);
    const { costUsd, priced } = computeCost(tokens, input.pricing);
    const row: StoredUsage = {
      id: randomUUID(),
      sessionId: input.sessionId ?? null,
      runId: input.runId ?? null,
      taskId: input.taskId ?? null,
      agentId: input.agentId ?? null,
      configId: input.configId ?? null,
      provider: input.provider || '',
      model: input.model || '',
      protocol: input.protocol || 'openai',
      promptTokens: tokens.promptTokens,
      completionTokens: tokens.completionTokens,
      totalTokens: tokens.totalTokens,
      cachedTokens: tokens.cachedTokens,
      reasoningTokens: tokens.reasoningTokens,
      costUsd,
      priced,
      source: input.source || 'chat',
      createdAt: Date.now(),
    };
    this.store.insertUsage(row);
    return toPublicUsage(row);
  }

  summary(days = 30, now = Date.now()): UsageSummary {
    const safeDays = Math.min(Math.max(Math.floor(days) || 30, 1), 365);
    const since = now - safeDays * 86_400_000;
    const rows = this.store.listUsageSince(since);
    const totals = { calls: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0, cachedTokens: 0, reasoningTokens: 0, costUsd: 0, pricedCalls: 0, unpricedCalls: 0 };
    const models = new Map<string, UsageSummary['byModel'][number]>();
    const sources = new Map<string, UsageSummary['bySource'][number]>();
    const daysMap = new Map<string, UsageSummary['byDay'][number]>();
    let todayStart = new Date(now);
    todayStart.setHours(0, 0, 0, 0);
    const today = { calls: 0, totalTokens: 0, costUsd: 0 };
    for (const r of rows) {
      totals.calls += 1;
      totals.promptTokens += r.promptTokens;
      totals.completionTokens += r.completionTokens;
      totals.totalTokens += r.totalTokens;
      totals.cachedTokens += r.cachedTokens;
      totals.reasoningTokens += r.reasoningTokens;
      totals.costUsd += r.costUsd;
      if (r.priced) totals.pricedCalls += 1;
      else totals.unpricedCalls += 1;
      const mk = `${r.provider}\u0000${r.model}`;
      const m = models.get(mk) || { provider: r.provider, model: r.model, calls: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0, costUsd: 0 };
      m.calls += 1;
      m.promptTokens += r.promptTokens;
      m.completionTokens += r.completionTokens;
      m.totalTokens += r.totalTokens;
      m.costUsd += r.costUsd;
      models.set(mk, m);
      const s = sources.get(r.source) || { source: r.source, calls: 0, totalTokens: 0, costUsd: 0 };
      s.calls += 1;
      s.totalTokens += r.totalTokens;
      s.costUsd += r.costUsd;
      sources.set(r.source, s);
      const day = new Date(r.createdAt).toISOString().slice(0, 10);
      const d = daysMap.get(day) || { day, calls: 0, totalTokens: 0, promptTokens: 0, completionTokens: 0, costUsd: 0 };
      d.calls += 1;
      d.totalTokens += r.totalTokens;
      d.promptTokens += r.promptTokens;
      d.completionTokens += r.completionTokens;
      d.costUsd += r.costUsd;
      daysMap.set(day, d);
      if (r.createdAt >= todayStart.getTime()) {
        today.calls += 1;
        today.totalTokens += r.totalTokens;
        today.costUsd += r.costUsd;
      }
    }
    totals.costUsd = Math.round(totals.costUsd * 1e8) / 1e8;
    const compactions = this.store.listSessionContexts();
    const compactionsTotal = compactions.reduce((a, c) => a + c.compactions, 0);
    const tokensSaved = compactions.reduce((a, c) => a + c.tokensSaved, 0);
    const memories = this.store.listMemories({ limit: 2000 });
    const memoryUses = memories.reduce((a, m) => a + m.useCount, 0);
    return {
      days: safeDays,
      since,
      totals,
      today,
      byModel: [...models.values()].sort((a, b) => b.totalTokens - a.totalTokens),
      bySource: [...sources.values()].sort((a, b) => b.totalTokens - a.totalTokens),
      byDay: [...daysMap.values()].sort((a, b) => a.day.localeCompare(b.day)),
      recent: this.store.listRecentUsage(30).map(toPublicUsage),
      savings: { compactions: compactionsTotal, tokensSaved, memories: memories.length, memoryUses },
    };
  }
}
