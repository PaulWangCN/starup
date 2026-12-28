/**
 * 内置模型目录解析（上下文窗口 / 最大输出 / 参考价格）。
 *
 * - 纯函数模块：不依赖 Node API、文件系统或网络；后端与前端共用同一份随包快照 `./modelCatalogData`。
 * - 解析优先级：用户显式值 > 内置目录（按 provider + model 匹配，支持日期后缀 / `-latest` 归一）> 启发式推断。
 * - 价格单位：美元 / 百万 tokens。目录里没有的模型明确返回 `source: 'unknown'`，绝不猜价。
 * - 快照由 `scripts/build-model-catalog.cjs` 在构建期生成；运行时绝不读取 DSH 目录或访问网络。
 */
import {
  MODEL_CATALOG,
  MODEL_CATALOG_ENDPOINTS,
  MODEL_CATALOG_GENERATED_AT,
  type ModelCatalogCost,
  type ModelCatalogModel,
  type ModelCatalogPricing,
  type ModelCatalogRateSet,
} from './modelCatalogData';

export { MODEL_CATALOG_GENERATED_AT };
export type { ModelCatalogModel, ModelCatalogPricing } from './modelCatalogData';

export const DEFAULT_CONTEXT_WINDOW = 128_000;
export const DEFAULT_MAX_OUTPUT_TOKENS = 8_192;

/** 用于在目录里定位模型的上下文信息（三者都可缺省，按可用信息依次尝试）。 */
export interface ModelCatalogQuery {
  /** 供应商类型（StarUp 的 `record.provider`，如 `opencode-go`、`openai`、`openai-compatible`）。 */
  provider?: string | null;
  /** 供应商配置 id（用户自定义的 `provider_configs.id`，有时与预设同名）。 */
  providerId?: string | null;
  /** 实际请求地址；自定义配置经此按 host + 路径前缀识别目录。 */
  baseUrl?: string | null;
}

export interface CatalogModelMatch {
  provider: string;
  modelId: string;
  model: ModelCatalogModel;
}

export interface ModelRefLike {
  contextWindow?: number | null;
  maxOutputTokens?: number | null;
  inputPrice?: number | null;
  outputPrice?: number | null;
  cacheReadPrice?: number | null;
  cacheWritePrice?: number | null;
}

// ---------------------------------------------------------------------------
// provider / model 定位
// ---------------------------------------------------------------------------

/** 历史/别名 → 目录 key（大小写不敏感）。 */
const PROVIDER_ALIASES: Record<string, string> = {
  gemini: 'google',
  togetherai: 'together',
  'together-ai': 'together',
  'fireworks-ai': 'fireworks',
  moonshot: 'moonshotai-cn',
  'moonshot-ai': 'moonshotai',
};

interface ParsedBaseUrl {
  host: string;
  path: string;
}

function parseBaseUrl(baseUrl: string | null | undefined): ParsedBaseUrl | null {
  const raw = (baseUrl || '').trim();
  if (!raw) return null;
  try {
    const u = new URL(raw.includes('://') ? raw : `https://${raw}`);
    return { host: u.hostname.toLowerCase(), path: u.pathname.replace(/\/+$/, '').toLowerCase() || '/' };
  } catch {
    return null;
  }
}

function hostMatches(pattern: string, host: string): boolean {
  if (!pattern.includes('*')) return pattern === host;
  const re = new RegExp(
    '^' +
      pattern
        .split('*')
        .map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
        .join('[^.]+') +
      '$'
  );
  return re.test(host);
}

function pathMatches(pathname: string, hintPath: string): boolean {
  if (!hintPath || hintPath === '/') return true;
  return pathname === hintPath || pathname.startsWith(`${hintPath}/`);
}

function providerExists(key: string): boolean {
  return Object.prototype.hasOwnProperty.call(MODEL_CATALOG, key);
}

/** 返回目录里可能匹配的 provider key，按可信度排序（具体路径 > 唯一 host > provider 类型/别名 > 配置 id）。 */
export function catalogProviderCandidates(query: ModelCatalogQuery = {}): string[] {
  const out: string[] = [];
  const push = (key: string | null | undefined) => {
    if (!key) return;
    const k = key.trim().toLowerCase();
    if (!k || out.includes(k) || !providerExists(k)) return;
    out.push(k);
  };
  const parsed = parseBaseUrl(query.baseUrl);

  if (parsed) {
    // MODEL_CATALOG_ENDPOINTS 已按路径长度倒序排列；带路径的线索优先，host-only（path='/'）兜底。
    for (const hint of MODEL_CATALOG_ENDPOINTS) {
      if (!hint.path || hint.path === '/') continue;
      if (!hostMatches(hint.host, parsed.host)) continue;
      if (pathMatches(parsed.path, hint.path)) push(hint.provider);
    }
    for (const hint of MODEL_CATALOG_ENDPOINTS) {
      if (hint.path !== '/') continue;
      if (hostMatches(hint.host, parsed.host)) push(hint.provider);
    }
  }

  const kindRaw = (query.provider || '').trim().toLowerCase();
  if (kindRaw) {
    const mapped = PROVIDER_ALIASES[kindRaw] ?? kindRaw;
    if (mapped === 'opencode') {
      // StarUp 的 opencode 预设指向 OpenCode Zen（/zen/v1），与目录里的 OpenCode inference（/inference）不是同一价目；
      // 仅当实际地址指向 /inference 时才按目录 opencode 识别。
      if (parsed && pathMatches(parsed.path, '/inference')) push('opencode');
    } else {
      push(mapped);
    }
  }

  const idRaw = (query.providerId || '').trim().toLowerCase();
  if (idRaw) push(PROVIDER_ALIASES[idRaw] ?? idRaw);

  return out;
}

/** 当前配置在目录里对应的 provider key（用于 UI 展示来源；未匹配返回 null）。 */
export function resolveCatalogProvider(query: ModelCatalogQuery = {}): string | null {
  return catalogProviderCandidates(query)[0] ?? null;
}

const lowerModelMaps = new Map<string, Map<string, ModelCatalogModel>>();

function catalogModelsByLowerId(provider: string): Map<string, ModelCatalogModel> {
  let map = lowerModelMaps.get(provider);
  if (!map) {
    map = new Map();
    const models = MODEL_CATALOG[provider]?.models || {};
    for (const model of Object.values(models)) {
      if (model && typeof model.id === 'string') map.set(model.id.toLowerCase(), model);
    }
    lowerModelMaps.set(provider, map);
  }
  return map;
}

/** 模型 id 归一候选：原样 → 去尾部日期后缀 → 去 `-latest`。 */
export function modelIdCandidates(modelId: string | null | undefined): string[] {
  const base = (modelId || '').trim().toLowerCase();
  if (!base) return [];
  const out: string[] = [base];
  const push = (v: string) => {
    if (v && !out.includes(v)) out.push(v);
  };
  const noDate = base.replace(/(?:[-@])(\d{8}|\d{4}-\d{2}-\d{2})$/, '');
  push(noDate);
  push(noDate.replace(/-latest$/, ''));
  push(base.replace(/-latest$/, ''));
  return out;
}

/** 按 provider 信息在快照里查找模型；找不到返回 null（调用方自行回退启发式或标未定价）。 */
export function findCatalogModel(modelId: string | null | undefined, query: ModelCatalogQuery = {}): CatalogModelMatch | null {
  const ids = modelIdCandidates(modelId);
  if (!ids.length) return null;
  for (const provider of catalogProviderCandidates(query)) {
    const map = catalogModelsByLowerId(provider);
    for (const id of ids) {
      const model = map.get(id);
      if (model) return { provider, modelId: model.id, model };
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// 输入模态（内置已知清单）
// ---------------------------------------------------------------------------

export type ModelInputModality = 'text' | 'image';

/**
 * 内置目录声明的输入模态（模型未收录或未声明时返回 null，不推断）。
 * 只用于“已知支持”的提示；没有收录或未声明图片不代表模型不支持图片。
 */
export function resolveCatalogInputModalities(
  modelId: string | null | undefined,
  query: ModelCatalogQuery = {}
): ModelInputModality[] | null {
  const match = findCatalogModel(modelId, query);
  const declared = match?.model.inputModalities;
  if (!Array.isArray(declared) || declared.length === 0) return null;
  const out = declared.filter((m): m is ModelInputModality => m === 'text' || m === 'image');
  return out.length ? out : null;
}

// ---------------------------------------------------------------------------
// 上下文窗口
// ---------------------------------------------------------------------------

export type ModelWindowSource = 'explicit' | 'catalog' | 'inferred';

/** 根据模型名推断上下文窗口（目录未命中时的兜底；可在模型配置里显式覆盖）。 */
export function inferModelContextWindow(model: string): number {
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

function positiveNumber(v: unknown): number | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

export interface ResolveModelWindowOptions extends ModelCatalogQuery {
  /** 供应商配置上的 maxTokens（模型/目录都没给 maxOutput 时的兜底）。 */
  fallbackMaxOutputTokens?: number | null;
}

export interface ResolvedModelWindow {
  contextWindow: number;
  maxOutputTokens: number;
  contextSource: ModelWindowSource;
  maxOutputSource: ModelWindowSource;
  catalogProvider: string | null;
  catalogModel: string | null;
}

/**
 * 解析单个模型最终生效的上下文窗口与最大输出：
 * 显式 modelRef.contextWindow/maxOutputTokens > 内置目录 > 供应商 fallbackMaxOutputTokens / 启发式 / 默认值。
 */
export function resolveModelWindow(
  modelId: string | null | undefined,
  modelRef?: ModelRefLike | null,
  query: ResolveModelWindowOptions = {}
): ResolvedModelWindow {
  const explicitWindow = positiveNumber(modelRef?.contextWindow);
  const explicitMax = positiveNumber(modelRef?.maxOutputTokens);
  const match = findCatalogModel(modelId, {
    provider: query.provider,
    providerId: query.providerId,
    baseUrl: query.baseUrl,
  });
  const catalogWindow = positiveNumber(match?.model.contextWindow);
  const catalogMax = positiveNumber(match?.model.maxTokens);
  const contextSource: ModelWindowSource = explicitWindow !== undefined ? 'explicit' : catalogWindow !== undefined ? 'catalog' : 'inferred';
  const maxOutputSource: ModelWindowSource = explicitMax !== undefined ? 'explicit' : catalogMax !== undefined ? 'catalog' : 'inferred';
  const fallbackMax = positiveNumber(query.fallbackMaxOutputTokens);
  return {
    contextWindow: explicitWindow ?? catalogWindow ?? inferModelContextWindow(modelId || ''),
    maxOutputTokens: explicitMax ?? catalogMax ?? fallbackMax ?? DEFAULT_MAX_OUTPUT_TOKENS,
    contextSource,
    maxOutputSource,
    catalogProvider: match?.provider ?? null,
    catalogModel: match?.modelId ?? null,
  };
}

// ---------------------------------------------------------------------------
// 价格解析
// ---------------------------------------------------------------------------

export type ModelPricingSource = 'explicit' | 'catalog' | 'unknown';
export type ModelPricingPhase = 'base' | 'peak' | 'offPeak';

export interface ResolvedModelPricing {
  /** 美元 / 百万 tokens；未定价时四项均为 null。 */
  input: number | null;
  output: number | null;
  cacheRead: number | null;
  cacheWrite: number | null;
  source: ModelPricingSource;
  billingMode: string | null;
  /** 命中的目录价时段：基准 / 峰时 / 谷时。 */
  phase: ModelPricingPhase;
  catalogProvider: string | null;
  catalogModel: string | null;
  checkedAt: string | null;
  sourceUrl: string | null;
}

function priceNumber(v: unknown): number | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}

function pickDefined(set: ModelCatalogRateSet | undefined): Partial<Record<'input' | 'output' | 'cacheRead' | 'cacheWrite', number>> {
  const out: Partial<Record<'input' | 'output' | 'cacheRead' | 'cacheWrite', number>> = {};
  if (!set) return out;
  for (const key of ['input', 'output', 'cacheRead', 'cacheWrite'] as const) {
    const v = priceNumber(set[key]);
    if (v !== undefined) out[key] = v;
  }
  return out;
}

/** 目录价时段判断：UTC 周一至周五、窗口 [start, end) 内为峰时；周末全天谷时。 */
export function isPeakAt(pricing: ModelCatalogPricing | null | undefined, atMs: number): boolean {
  const schedule = pricing?.schedule;
  if (!schedule || schedule.kind !== 'utc-weekdays') return false;
  const date = new Date(atMs);
  const day = date.getUTCDay(); // 0 = 周日
  if (day === 0 || day === 6) return false;
  const hour = date.getUTCHours() + date.getUTCMinutes() / 60 + date.getUTCSeconds() / 3600;
  for (const win of schedule.windows || []) {
    const start = Number(win[0]);
    const end = Number(win[1]);
    if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
    if (start <= end) {
      if (hour >= start && hour < end) return true;
    } else if (hour >= start || hour < end) {
      return true;
    }
  }
  return false;
}

interface SelectedCatalogRates {
  rates: Partial<Record<'input' | 'output' | 'cacheRead' | 'cacheWrite', number>>;
  phase: ModelPricingPhase;
  billingMode: string | null;
  checkedAt: string | null;
  sourceUrl: string | null;
}

function selectHistoryRates(entries: NonNullable<ModelCatalogPricing['rateHistory']> | undefined, atMs: number) {
  if (!entries || !entries.length) return null;
  // rateHistory 记录“某时刻之前适用”的历史价；取 at 之后最早的边界对应的那一段，没有则用当前基准价。
  let best: { at: number; entry: (typeof entries)[number] } | null = null;
  for (const entry of entries) {
    const t = Date.parse(entry.before);
    if (!Number.isFinite(t) || t <= atMs) continue;
    if (!best || t < best.at) best = { at: t, entry };
  }
  return best ? pickDefined(best.entry) : null;
}

function selectCatalogRates(model: ModelCatalogModel, atMs: number): SelectedCatalogRates {
  const pricing = model.pricing;
  const cost: ModelCatalogCost = model.cost || {};
  let rates = pickDefined(cost);
  let phase: ModelPricingPhase = 'base';
  const history = selectHistoryRates(pricing?.rateHistory, atMs);
  if (history) rates = { ...rates, ...history };
  if (pricing?.peak && pricing?.offPeak) {
    const peak = isPeakAt(pricing, atMs);
    const override = pickDefined(peak ? pricing.peak : pricing.offPeak);
    rates = { ...rates, ...override };
    phase = peak ? 'peak' : 'offPeak';
  }
  return {
    rates,
    phase,
    billingMode: pricing?.billingMode ?? null,
    checkedAt: pricing?.checkedAt ?? null,
    sourceUrl: pricing?.sourceUrl ?? null,
  };
}

/**
 * 解析模型最终生效的参考价格（美元 / 百万 tokens）。
 *
 * - 显式价格字段（modelRef.inputPrice/outputPrice/cacheReadPrice/cacheWritePrice）优先，可只覆盖部分字段，其余回退目录；
 * - 目录按当前时间（`at`，默认 now）选择历史价 / 峰谷价；
 * - 缓存读价缺失时回退输入价；缓存写价缺失时也回退输入价（与旧版把全部 prompt 按输入价计的口径一致）；
 * - 最终缺少输入或输出价则 `source: 'unknown'`，四项均为 null（调用方不得按 0 计价）。
 */
export function resolveModelPricing(
  provider: string | null | undefined,
  modelId: string | null | undefined,
  modelRef?: ModelRefLike | null,
  at?: number | Date | null,
  query: ModelCatalogQuery = {}
): ResolvedModelPricing {
  const atMs = at instanceof Date ? at.getTime() : typeof at === 'number' && Number.isFinite(at) ? at : Date.now();
  const match = findCatalogModel(modelId, {
    provider: provider ?? query.provider ?? null,
    providerId: query.providerId,
    baseUrl: query.baseUrl,
  });

  const explicit = {
    input: priceNumber(modelRef?.inputPrice),
    output: priceNumber(modelRef?.outputPrice),
    cacheRead: priceNumber(modelRef?.cacheReadPrice),
    cacheWrite: priceNumber(modelRef?.cacheWritePrice),
  };
  const hasExplicit = explicit.input !== undefined || explicit.output !== undefined || explicit.cacheRead !== undefined || explicit.cacheWrite !== undefined;

  const catalog = match ? selectCatalogRates(match.model, atMs) : null;
  const mergedInput = explicit.input ?? catalog?.rates.input;
  const mergedOutput = explicit.output ?? catalog?.rates.output;

  let source: ModelPricingSource = 'unknown';
  if (mergedInput !== undefined && mergedOutput !== undefined) {
    if (hasExplicit) source = 'explicit';
    else if (catalog?.rates.input !== undefined && catalog?.rates.output !== undefined) source = 'catalog';
  }

  const base: Omit<ResolvedModelPricing, 'input' | 'output' | 'cacheRead' | 'cacheWrite' | 'source'> = {
    billingMode: catalog?.billingMode ?? null,
    phase: catalog?.phase ?? 'base',
    catalogProvider: match?.provider ?? null,
    catalogModel: match?.modelId ?? null,
    checkedAt: catalog?.checkedAt ?? null,
    sourceUrl: catalog?.sourceUrl ?? null,
  };

  if (source === 'unknown' || mergedInput === undefined || mergedOutput === undefined) {
    return { input: null, output: null, cacheRead: null, cacheWrite: null, source: 'unknown', ...base };
  }

  return {
    input: mergedInput,
    output: mergedOutput,
    cacheRead: explicit.cacheRead ?? catalog?.rates.cacheRead ?? mergedInput,
    cacheWrite: explicit.cacheWrite ?? catalog?.rates.cacheWrite ?? mergedInput,
    source,
    ...base,
  };
}

/**
 * 目录快照里某个模型的显示名（用于 UI 展示）；未命中返回 null。
 */
export function catalogModelDisplayName(modelId: string | null | undefined, query: ModelCatalogQuery = {}): string | null {
  const match = findCatalogModel(modelId, query);
  return match?.model.name || null;
}
