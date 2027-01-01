import { randomUUID as uuid } from 'crypto';
import { WebStore } from './store';
import {
  Agent,
  BadRequestError,
  HttpError,
  ModelRef,
  ModelsSource,
  ModelSource,
  NotFoundError,
  ProviderConfig,
  ProviderProtocol,
  ProviderRecord,
  SessionRow,
  WebProviderKind,
} from './types';
import { getPreset, inferProtocol, providerLabel } from './providerCatalog';
import { resolveModelPricing, resolveModelWindow, type ModelCatalogQuery } from './modelCatalog';

/** 向后兼容的默认地址（仅作兜底；完整目录见 providerCatalog.ts）。 */
export const PROVIDER_DEFAULTS: Record<string, { label: string; baseUrl: string }> = {
  deepseek: { label: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1' },
  'opencode-go': { label: 'OpenCode Go', baseUrl: 'https://opencode.ai/inference/go/openai/v1' },
  openai: { label: 'OpenAI', baseUrl: 'https://api.openai.com/v1' },
  anthropic: { label: 'Anthropic Claude', baseUrl: 'https://api.anthropic.com' },
  google: { label: 'Google Gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta' },
  ollama: { label: 'Ollama', baseUrl: 'http://localhost:11434' },
};

const PROTOCOLS: ProviderProtocol[] = ['openai', 'anthropic', 'gemini', 'ollama'];
const MODEL_SOURCES: ModelSource[] = ['vendor-api', 'preset', 'manual'];
const MODELS_SOURCES: ModelsSource[] = ['vendor-api', 'preset', 'manual', 'unknown'];
const USER_AGENT = (() => {
  try {
    const version = require('../../package.json').version;
    return `StarUp/${version || '3.0.0'}`;
  } catch {
    return 'StarUp/3.0.0';
  }
})();

export function isProviderProtocol(v: unknown): v is ProviderProtocol {
  return typeof v === 'string' && (PROTOCOLS as string[]).includes(v);
}

/** 供应商标识不再局限于两家：任意合法的小写标识（预设 id 或自定义）都可保存。 */
export function isProviderKind(v: unknown): v is WebProviderKind {
  return typeof v === 'string' && /^[a-z0-9][a-z0-9._-]{0,63}$/i.test(v);
}

export function defaultBaseUrl(kind: WebProviderKind): string {
  return getPreset(kind)?.baseUrl || PROVIDER_DEFAULTS[kind]?.baseUrl || 'http://localhost:8080/v1';
}

/** 把用户填写的 Base URL 归一化：OpenAI 兼容去掉末尾的 /chat/completions；其他协议只去尾斜杠。 */
export function normalizeApiRoot(provider: string, baseUrl: string | undefined | null, protocol?: ProviderProtocol): string {
  const proto = protocol || getPreset(provider)?.protocol || inferProtocol(provider);
  let root = (baseUrl || '').trim();
  if (!root) {
    root = getPreset(provider)?.baseUrl || PROVIDER_DEFAULTS[provider]?.baseUrl || (proto === 'openai' ? 'https://api.openai.com/v1' : '');
  }
  root = root.replace(/\/+$/, '');
  if (proto === 'openai') {
    root = root.replace(/\/chat\/completions$/i, '');
    root = root.replace(/\/models$/i, '');
  } else if (proto === 'ollama') {
    root = root.replace(/\/api\/chat$/i, '');
  } else if (proto === 'gemini') {
    root = root.replace(/\/models$/i, '');
  }
  return root.replace(/\/+$/, '');
}

/** 厂家模型目录地址（兼容旧调用，默认 OpenAI 兼容协议）。 */
export function modelsEndpoint(provider: string, baseUrl: string | undefined | null): string {
  const root = normalizeApiRoot(provider, baseUrl);
  if (provider === 'opencode-go') {
    if (/\/openai\/v1$/i.test(root)) return root.replace(/\/openai\/v1$/i, '/v1/models');
    if (/\/go\/v1$/i.test(root)) return `${root}/models`;
    if (/\/inference\/go$/i.test(root)) return `${root}/v1/models`;
    return `${root}/models`;
  }
  return `${root}/models`;
}

export function maskApiKey(key: string): string {
  if (!key) return '';
  if (key.length <= 8) return '••••••••';
  return `${key.slice(0, 4)}••••${key.slice(-4)}`;
}

export function toPublicProvider(rec: ProviderRecord): ProviderConfig {
  const { apiKey, ...rest } = rec;
  return {
    ...rest,
    apiKeyMasked: maskApiKey(apiKey),
    hasApiKey: !!apiKey,
  };
}

function optionalNumber(v: unknown, min: number, max: number): number | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  const n = Number(v);
  if (!Number.isFinite(n) || n < min || n > max) return undefined;
  return n;
}

export function sanitizeModels(raw: unknown): ModelRef[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: ModelRef[] = [];
  for (const item of raw) {
    let id = '';
    let name: string | undefined;
    if (typeof item === 'string') id = item.trim();
    else if (item && typeof item === 'object') {
      const obj = item as Record<string, unknown>;
      id = String(obj.id ?? '').trim();
      if (typeof obj.name === 'string' && obj.name.trim()) name = obj.name.trim();
    }
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const input = typeof item === 'object' && item ? (item as Record<string, unknown>) : {};
    const model: ModelRef = { id };
    if (name) model.name = name;
    const ctx = optionalNumber(input.contextWindow, 1024, 20_000_000);
    if (ctx !== undefined) model.contextWindow = Math.floor(ctx);
    const maxOut = optionalNumber(input.maxOutputTokens, 1, 2_000_000);
    if (maxOut !== undefined) model.maxOutputTokens = Math.floor(maxOut);
    const inPrice = optionalNumber(input.inputPrice, 0, 100_000);
    if (inPrice !== undefined) model.inputPrice = inPrice;
    const outPrice = optionalNumber(input.outputPrice, 0, 100_000);
    if (outPrice !== undefined) model.outputPrice = outPrice;
    const cachePrice = optionalNumber(input.cacheReadPrice, 0, 100_000);
    if (cachePrice !== undefined) model.cacheReadPrice = cachePrice;
    const cacheWritePrice = optionalNumber(input.cacheWritePrice, 0, 100_000);
    if (cacheWritePrice !== undefined) model.cacheWritePrice = cacheWritePrice;
    if (Array.isArray(input.capabilities)) {
      const caps = [...new Set(input.capabilities.map((c) => String(c).trim()).filter(Boolean))].slice(0, 12);
      if (caps.length) model.capabilities = caps;
    }
    if (typeof input.visionOverride === 'boolean') model.visionOverride = input.visionOverride;
    if (MODEL_SOURCES.includes(input.source as ModelSource)) model.source = input.source as ModelSource;
    out.push(model);
  }
  return out;
}

function parseModelsSource(v: unknown): ModelsSource | undefined {
  return MODELS_SOURCES.includes(v as ModelsSource) ? (v as ModelsSource) : undefined;
}

function parseTimestamp(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : null;
}

function inferModelsSource(models: ModelRef[], fallback: ModelsSource = 'manual'): ModelsSource {
  if (models.some((m) => m.source === 'vendor-api')) return 'vendor-api';
  if (models.some((m) => m.source === 'preset')) return 'preset';
  if (models.length > 0) return 'manual';
  return fallback;
}

function stampModelSources(models: ModelRef[], source: ModelsSource): ModelRef[] {
  if (source !== 'vendor-api' && source !== 'preset' && source !== 'manual') return models;
  return models.map((m) => (m.source ? m : { ...m, source }));
}

export function normalizeBaseForStore(provider: WebProviderKind, baseUrl: string | undefined | null, _protocol?: ProviderProtocol): string {
  const trimmed = (baseUrl || '').trim();
  if (!trimmed) return defaultBaseUrl(provider);
  return trimmed.replace(/\/+$/, '');
}

function parseTemperature(v: unknown, fallback: number): number {
  if (v === undefined || v === null || v === '') return fallback;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0 || n > 2) throw new BadRequestError('temperature 必须是 0 到 2 之间的数字');
  return n;
}

function parseMaxTokens(v: unknown, fallback: number): number {
  if (v === undefined || v === null || v === '') return fallback;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 1 || n > 2000000) throw new BadRequestError('maxTokens 必须是正整数');
  return Math.floor(n);
}

export function getDefaultState(store: WebStore): { defaultConfigId: string | null; defaultModel: string | null } {
  const providers = store.listProviderRecords();
  if (providers.length === 0) return { defaultConfigId: null, defaultModel: null };
  let id = store.getSetting('default_config_id');
  let rec = id ? providers.find((p) => p.id === id) : undefined;
  if (!rec) {
    rec = providers.find((p) => !p.requiresApiKey || p.apiKey) || providers[0];
    id = rec.id;
    store.setSetting('default_config_id', rec.id);
    store.setSetting('default_model', rec.defaultModel || rec.models[0]?.id || '');
  }
  let model = store.getSetting('default_model');
  if (model === null) {
    model = rec.defaultModel || rec.models[0]?.id || '';
    store.setSetting('default_model', model);
  }
  return { defaultConfigId: rec.id, defaultModel: model || null };
}

function resolveProtocol(body: any, provider: string, fallback?: ProviderProtocol): ProviderProtocol {
  if (body?.protocol !== undefined && body.protocol !== '') {
    if (!isProviderProtocol(body.protocol)) throw new BadRequestError('protocol 必须是 openai、anthropic、gemini 或 ollama');
    return body.protocol;
  }
  const preset = getPreset(provider);
  if (preset) return preset.protocol;
  if (fallback) return fallback;
  return inferProtocol(provider);
}

export function createProvider(store: WebStore, body: any): ProviderConfig {
  const name = String(body?.name ?? '').trim();
  if (!name) throw new BadRequestError('请填写配置名称');
  if (!isProviderKind(body?.provider)) throw new BadRequestError('请选择模型供应商（provider 为小写标识）');
  const provider = body.provider as WebProviderKind;
  const preset = getPreset(provider);
  if (!preset) throw new BadRequestError(`未知的模型供应商「${provider}」，请从内置目录中选择`);
  const protocol = resolveProtocol(body, provider);
  const requiresApiKey = body?.requiresApiKey !== undefined && body?.requiresApiKey !== '' ? !!body.requiresApiKey : preset ? preset.requiresApiKey : protocol !== 'ollama';
  const now = Date.now();
  let models = sanitizeModels(body.models);
  let modelsSource: ModelsSource;
  if (models.length === 0 && preset) {
    models = sanitizeModels(preset.models).map((m) => ({ ...m, source: 'preset' as const }));
    modelsSource = 'preset';
  } else {
    modelsSource = parseModelsSource(body.modelsSource) ?? inferModelsSource(models, 'manual');
    models = stampModelSources(models, modelsSource);
  }
  let defaultModel = typeof body.defaultModel === 'string' ? body.defaultModel.trim() : '';
  if (!defaultModel && models.length > 0) defaultModel = models[0].id;
  if (defaultModel && !models.some((m) => m.id === defaultModel)) {
    models = [{ id: defaultModel, source: 'manual' }, ...models];
  }
  const modelsFetchedAt = modelsSource === 'vendor-api' ? parseTimestamp(body.modelsFetchedAt) ?? now : null;
  const rec: ProviderRecord = {
    id: uuid(),
    name,
    provider,
    protocol,
    requiresApiKey,
    baseUrl: normalizeBaseForStore(provider, body.baseUrl, protocol),
    apiKey: typeof body.apiKey === 'string' ? body.apiKey.trim() : '',
    models,
    defaultModel,
    modelsSource,
    modelsFetchedAt,
    temperature: parseTemperature(body.temperature, 0.7),
    maxTokens: parseMaxTokens(body.maxTokens, 4096),
    createdAt: now,
    updatedAt: now,
  };
  store.insertProvider(rec);
  if (!store.getSetting('default_config_id')) {
    store.setSetting('default_config_id', rec.id);
    store.setSetting('default_model', rec.defaultModel || '');
  }
  return toPublicProvider(rec);
}

export function updateProvider(store: WebStore, id: string, body: any): ProviderConfig {
  const current = store.getProviderRecord(id);
  if (!current) throw new NotFoundError('模型配置不存在');
  const provider = body.provider !== undefined ? body.provider : current.provider;
  if (!isProviderKind(provider)) throw new BadRequestError('请选择模型供应商（provider 为小写标识）');
  const preset = getPreset(provider);
  if (!preset) throw new BadRequestError(`未知的模型供应商「${provider}」，请从内置目录中选择`);
  const name = body.name !== undefined ? String(body.name).trim() : current.name;
  if (!name) throw new BadRequestError('请填写配置名称');
  const protocol = body.protocol !== undefined && body.protocol !== '' ? resolveProtocol(body, provider, current.protocol) : provider !== current.provider && preset ? preset.protocol : current.protocol;
  const requiresApiKey = body.requiresApiKey !== undefined && body.requiresApiKey !== '' ? !!body.requiresApiKey : provider !== current.provider && preset ? preset.requiresApiKey : current.requiresApiKey;
  const providerChanged = provider !== current.provider;
  let baseUrl = current.baseUrl;
  if (body.baseUrl !== undefined) baseUrl = normalizeBaseForStore(provider, body.baseUrl, protocol);
  else if (provider !== current.provider) baseUrl = defaultBaseUrl(provider);
  const modelsProvided = body.models !== undefined || (providerChanged && !!preset);
  let models: ModelRef[];
  if (body.models !== undefined) models = sanitizeModels(body.models);
  else if (providerChanged && preset) models = sanitizeModels(preset.models).map((m) => ({ ...m, source: 'preset' as const }));
  else models = current.models.map((m) => ({ ...m }));
  let modelsSource: ModelsSource;
  if (body.modelsSource !== undefined) {
    modelsSource = parseModelsSource(body.modelsSource) ?? current.modelsSource ?? inferModelsSource(models, 'unknown');
  } else if (modelsProvided) {
    modelsSource = inferModelsSource(models, providerChanged ? 'preset' : 'manual');
  } else {
    modelsSource = current.modelsSource ?? 'unknown';
  }
  if (modelsProvided) models = stampModelSources(models, modelsSource);
  let defaultModel = body.defaultModel !== undefined ? String(body.defaultModel ?? '').trim() : current.defaultModel;
  if (defaultModel && !models.some((m) => m.id === defaultModel)) {
    models = [{ id: defaultModel, source: 'manual' }, ...models];
  }
  if (!defaultModel && models.length > 0) defaultModel = models[0].id;
  const modelsFetchedAt =
    modelsSource === 'vendor-api'
      ? parseTimestamp(body.modelsFetchedAt) ?? current.modelsFetchedAt ?? Date.now()
      : null;
  let apiKey = current.apiKey;
  if (typeof body.apiKey === 'string' && body.apiKey.trim()) apiKey = body.apiKey.trim();
  const next: ProviderRecord = {
    ...current,
    name,
    provider,
    protocol,
    requiresApiKey,
    baseUrl,
    apiKey,
    models,
    defaultModel,
    modelsSource,
    modelsFetchedAt,
    temperature: parseTemperature(body.temperature, current.temperature),
    maxTokens: parseMaxTokens(body.maxTokens, current.maxTokens),
    updatedAt: Date.now(),
  };
  store.updateProvider(next);
  const def = getDefaultState(store);
  if (def.defaultConfigId === id && (body.defaultModel !== undefined || body.models !== undefined || body.provider !== undefined || body.protocol !== undefined)) {
    const fallbackModel = next.defaultModel || next.models[0]?.id || '';
    const currentModel = store.getSetting('default_model');
    if (!body.defaultModel || !currentModel || !next.models.some((m) => m.id === currentModel)) {
      store.setSetting('default_model', fallbackModel);
    } else {
      store.setSetting('default_model', String(body.defaultModel).trim());
    }
  }
  return toPublicProvider(next);
}

export function deleteProvider(store: WebStore, id: string): { ok: true; defaultConfigId: string | null; defaultModel: string | null } {
  const rec = store.getProviderRecord(id);
  if (!rec) throw new NotFoundError('模型配置不存在');
  const wasDefault = store.getSetting('default_config_id') === id;
  store.deleteProvider(id);
  if (wasDefault) {
    const remaining = store.listProviderRecords();
    if (remaining.length > 0) {
      store.setSetting('default_config_id', remaining[0].id);
      store.setSetting('default_model', remaining[0].defaultModel || remaining[0].models[0]?.id || '');
    } else {
      store.setSetting('default_config_id', '');
      store.setSetting('default_model', '');
    }
  }
  const def = getDefaultState(store);
  return { ok: true, defaultConfigId: def.defaultConfigId, defaultModel: def.defaultModel };
}

export function activateProvider(store: WebStore, id: string, modelArg?: unknown): { ok: true; defaultConfigId: string; defaultModel: string | null } {
  const rec = store.getProviderRecord(id);
  if (!rec) throw new NotFoundError('模型配置不存在');
  const requested = typeof modelArg === 'string' ? modelArg.trim() : '';
  const model = requested || rec.defaultModel || rec.models[0]?.id || '';
  if (requested && requested !== rec.defaultModel) {
    const models = rec.models.some((m) => m.id === requested) ? rec.models : [{ id: requested, source: 'manual' as const }, ...rec.models];
    store.updateProvider({ ...rec, defaultModel: requested, models, updatedAt: Date.now() });
  }
  store.setSetting('default_config_id', id);
  store.setSetting('default_model', model);
  return { ok: true, defaultConfigId: id, defaultModel: model || null };
}

function remoteDetail(data: any, text: string): string {
  if (data) {
    return typeof data.error === 'string' ? data.error : data.error?.message || data.message || data.msg || data.detail || '';
  }
  return text.slice(0, 300);
}

/** 明显不是对话模型的条目（嵌入、语音、图像/视频生成等），从可用模型里剔除。 */
const NON_CHAT_MODEL_RE = /(?:^|[-_/.:])(?:embed(?:ding)?s?|tts|whisper|transcrib\w*|speech|moderation|rerank(?:er)?|dall-?e|imagen|image(?:-generation)?|sora|audio|realtime|live)(?:[-_/.:]|$)/i;

function nonChatModel(id: string, raw?: any): boolean {
  if (!id) return true;
  if (NON_CHAT_MODEL_RE.test(id)) return true;
  const type = String(raw?.type ?? raw?.model_type ?? '').trim().toLowerCase();
  if (type && type !== 'model' && type !== 'llm' && /(embed|rerank|moderation|speech|tts|whisper|transcrib|audio|image|video)/.test(type)) return true;
  const outMods = Array.isArray(raw?.output_modalities) ? raw.output_modalities : raw?.architecture?.output_modalities;
  if (Array.isArray(outMods) && outMods.length > 0 && !outMods.some((x: any) => String(x).toLowerCase() === 'text')) return true;
  return false;
}

function firstPositiveNumber(...values: unknown[]): number | undefined {
  for (const value of values) {
    if (value === undefined || value === null || value === '') continue;
    const n = Number(value);
    if (Number.isFinite(n) && n > 0) return Math.floor(n);
  }
  return undefined;
}

/**
 * 统一换算为 USD / 百万 tokens。
 * OpenRouter 风格的 prompt/completion 是「每 token」美元；input/output_per_million 等字段已经是「每百万」。
 */
function pricePerMillion(value: unknown, unit: 'per-token' | 'per-million'): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return undefined;
  return unit === 'per-token' ? Number((n * 1_000_000).toPrecision(12)) : n;
}

export function remoteCapabilities(raw: any): string[] {
  const caps = new Set<string>();
  const add = (value: unknown): void => {
    const s = String(value).trim().toLowerCase().replace(/[_\s]+/g, '-');
    if (!s) return;
    const alias =
      s === 'function-calling' || s === 'tool-calling' || s === 'tool-use' || s === 'tools'
        ? 'tools'
        : s === 'thinking' || s === 'reasoning'
          ? 'reasoning'
          : s === 'vision' || s === 'multimodal' || s === 'image' || s === 'images' || s === 'image-input' || s === 'vision-input' || s === 'visual'
            ? 'vision'
            : s === 'text' || s === 'text-only' || s === 'textonly'
              ? 'text-only'
              : s;
    if (['tools', 'reasoning', 'vision', 'coding', 'structured-outputs', 'json-mode', 'text-only'].includes(alias)) caps.add(alias);
  };
  const declared = raw?.capabilities;
  if (Array.isArray(declared)) declared.forEach(add);
  else if (declared && typeof declared === 'object') {
    for (const key of Object.keys(declared)) {
      const val = (declared as any)[key];
      if (val === true || (val && typeof val === 'object' && (val as any).supported === true)) add(key);
    }
  }
  for (const key of ['reasoning', 'reasoning_supported', 'supports_reasoning', 'thinking']) {
    const val = raw?.[key];
    if (val === true || (val && typeof val === 'object' && (val as any).supported === true)) add('reasoning');
  }
  // DeepSeek 官方 /models 用 effort 对象声明可调推理强度，等同支持思考模式。
  if (raw?.effort && typeof raw.effort === 'object') add('reasoning');
  for (const key of ['supports_tools', 'tool_use', 'function_calling', 'function_call']) {
    if (raw?.[key] === true) add('tools');
  }
  if (raw?.supports_structured_outputs === true || raw?.structured_outputs === true) add('structured-outputs');
  if (raw?.vision === true || raw?.supports_vision === true || raw?.supports_vision_input === true) add('vision');
  // 输入模态声明（input_modalities / modalities.input）是“明确支持 / 明确纯文本”的权威来源；
  // 只有 tools / reasoning 这类功能特性标签时不能推断为纯文本模型。
  const inputMods = [raw?.input_modalities, raw?.inputModalities, raw?.architecture?.input_modalities, raw?.modalities?.input, raw?.capabilities?.input]
    .find((value): value is unknown[] => Array.isArray(value));
  if (inputMods) {
    const names = inputMods.map((x) => String(x).trim().toLowerCase());
    if (names.some((x) => x === 'image' || x === 'images' || x === 'vision')) add('vision');
    else if (names.some((x) => x === 'text')) add('text-only');
  }
  // 同时出现 vision 与 text-only 时以支持为准（有些目录会把 text 也列成能力标签）。
  if (caps.has('vision')) caps.delete('text-only');
  return [...caps].slice(0, 12);
}

/** 把各厂商 /models 的条目归一为 ModelRef（source 由 finalizeVendorModels 统一标记）。 */
function mapRemoteModel(raw: any): Record<string, unknown> | null {
  if (typeof raw === 'string') {
    const id = raw.trim().replace(/^models\//, '');
    return id && !nonChatModel(id) ? { id } : null;
  }
  if (!raw || typeof raw !== 'object') return null;
  const id = String(raw.id ?? raw.name ?? raw.model ?? '').trim().replace(/^models\//, '');
  if (!id || nonChatModel(id, raw)) return null;
  const rawName = raw.display_name ?? raw.displayName ?? (typeof raw.name === 'string' && raw.name !== id && raw.name !== `models/${id}` ? raw.name : undefined);
  const name = typeof rawName === 'string' && rawName.trim() && rawName.trim() !== id ? rawName.trim() : undefined;
  const contextWindow = firstPositiveNumber(raw.context_window, raw.context_length, raw.contextWindow, raw.inputTokenLimit, raw.max_context_length, raw.top_provider?.context_length);
  const maxOutputTokens = firstPositiveNumber(raw.max_output_tokens, raw.maxOutputTokens, raw.outputTokenLimit, raw.top_provider?.max_completion_tokens);
  const pricing = raw.pricing;
  const inputPrice = pricing
    ? pricing.prompt !== undefined
      ? pricePerMillion(pricing.prompt, 'per-token')
      : pricePerMillion(pricing.input_per_million ?? pricing.input, 'per-million')
    : undefined;
  const outputPrice = pricing
    ? pricing.completion !== undefined
      ? pricePerMillion(pricing.completion, 'per-token')
      : pricePerMillion(pricing.output_per_million ?? pricing.output, 'per-million')
    : undefined;
  const capabilities = remoteCapabilities(raw);
  return { id, name, contextWindow, maxOutputTokens, inputPrice, outputPrice, capabilities };
}

function catalogQueryFor(rec: Pick<ProviderRecord, 'provider' | 'id' | 'baseUrl'>): ModelCatalogQuery {
  return { provider: rec.provider, providerId: rec.id, baseUrl: rec.baseUrl };
}

/** 远程条目没给上下文字段时，用内置模型目录补全（远程 / 显式值优先；目录也没有则保持缺省，由运行时继续推断）。 */
function withCatalogWindow(model: ModelRef, rec: Pick<ProviderRecord, 'provider' | 'id' | 'baseUrl'>): ModelRef {
  const resolved = resolveModelWindow(model.id, model, { ...catalogQueryFor(rec) });
  const out: ModelRef = { ...model };
  if (out.contextWindow == null && resolved.contextSource === 'catalog') out.contextWindow = resolved.contextWindow;
  if (out.maxOutputTokens == null && resolved.maxOutputSource === 'catalog') out.maxOutputTokens = resolved.maxOutputTokens;
  return out;
}

function finalizeVendorModels(rawList: any[], rec: Pick<ProviderRecord, 'provider' | 'id' | 'baseUrl'>): ModelRef[] {
  const mapped = rawList.map((m) => mapRemoteModel(m)).filter((m): m is Record<string, unknown> => !!m);
  return sanitizeModels(mapped).map((m) => ({ ...withCatalogWindow(m, rec), source: 'vendor-api' as const }));
}

const PRICE_FIELDS = ['inputPrice', 'outputPrice', 'cacheReadPrice', 'cacheWritePrice'] as const;

/**
 * 合并刷新结果与旧记录：厂商返回的字段为准，但旧记录里不是目录回填得出的显式值（上下文 / 价格）视为用户覆盖并保留；
 * 旧值是目录价/推断值时允许被新的厂商值或目录值刷新。
 */
function mergeRefreshedModel(prev: ModelRef | undefined, fresh: ModelRef, query: ModelCatalogQuery): ModelRef {
  const out: ModelRef = { ...fresh };
  if (!prev) return out;
  // 用户手动指定的图片能力覆盖属于显式选择：厂商 /models 只给能力标签，不能覆盖它。
  if (prev.visionOverride !== undefined) out.visionOverride = prev.visionOverride;
  const window = resolveModelWindow(fresh.id, null, query);
  const catalogCtx = window.contextSource === 'catalog' ? window.contextWindow : undefined;
  const catalogMax = window.maxOutputSource === 'catalog' ? window.maxOutputTokens : undefined;
  if (prev.contextWindow != null && (out.contextWindow == null || (prev.contextWindow !== out.contextWindow && prev.contextWindow !== catalogCtx))) {
    out.contextWindow = prev.contextWindow;
  }
  if (prev.maxOutputTokens != null && (out.maxOutputTokens == null || (prev.maxOutputTokens !== out.maxOutputTokens && prev.maxOutputTokens !== catalogMax))) {
    out.maxOutputTokens = prev.maxOutputTokens;
  }
  const pricing = resolveModelPricing(query.provider, fresh.id, null, Date.now(), query);
  const catalogPrice = {
    inputPrice: pricing.input,
    outputPrice: pricing.output,
    cacheReadPrice: pricing.cacheRead,
    cacheWritePrice: pricing.cacheWrite,
  };
  for (const key of PRICE_FIELDS) {
    const old = prev[key];
    if (old == null) continue;
    const next = fresh[key];
    if (next == null) { out[key] = old; continue; }
    if (old !== next && (catalogPrice[key] == null || old !== catalogPrice[key])) out[key] = old;
  }
  return out;
}

/** 同 id 的手工模型叠加到厂商条目上：用户填写的窗口 / 价格优先。 */
function overlayManualOverride(base: ModelRef, manual: ModelRef): ModelRef {
  const out: ModelRef = { ...base };
  if (manual.name) out.name = manual.name;
  if (manual.contextWindow != null) out.contextWindow = manual.contextWindow;
  if (manual.maxOutputTokens != null) out.maxOutputTokens = manual.maxOutputTokens;
  for (const key of PRICE_FIELDS) {
    if (manual[key] != null) out[key] = manual[key];
  }
  if (manual.capabilities?.length) out.capabilities = manual.capabilities;
  if (manual.visionOverride !== undefined) out.visionOverride = manual.visionOverride;
  return out;
}

/** 调用厂家模型目录（按协议分派）。失败抛出带中文说明的 HttpError。 */
export async function fetchRemoteModels(rec: ProviderRecord): Promise<ModelRef[]> {
  if (rec.requiresApiKey && !rec.apiKey) throw new HttpError(400, '尚未填写 API Key，无法访问模型目录');
  const label = providerLabel(rec.provider);
  const protocol: ProviderProtocol = rec.protocol || inferProtocol(rec.provider);
  const root = normalizeApiRoot(rec.provider, rec.baseUrl, protocol);
  let url = '';
  const headers: Record<string, string> = { Accept: 'application/json', 'User-Agent': USER_AGENT };
  if (protocol === 'anthropic') {
    url = /\/v1$/i.test(root) ? `${root}/models?limit=1000` : `${root}/v1/models?limit=1000`;
    if (rec.apiKey) headers['x-api-key'] = rec.apiKey;
    headers['anthropic-version'] = '2023-06-01';
  } else if (protocol === 'gemini') {
    url = `${root}/models?pageSize=1000`;
    if (rec.apiKey) headers['x-goog-api-key'] = rec.apiKey;
  } else if (protocol === 'ollama') {
    url = `${root}/api/tags`;
  } else {
    url = modelsEndpoint(rec.provider, rec.baseUrl);
    if ((rec.provider === 'azure' || rec.provider === 'azure-openai' || rec.provider === 'azure-ai-foundry') && rec.apiKey) headers['api-key'] = rec.apiKey;
    else if (rec.apiKey) headers.Authorization = `Bearer ${rec.apiKey}`;
  }
  let res: Response;
  try {
    res = await fetch(url, { method: 'GET', headers, signal: AbortSignal.timeout(25000) });
  } catch (e: any) {
    const reason = e?.name === 'TimeoutError' ? '请求超时（25 秒）' : e?.cause?.code || e?.message || String(e);
    throw new HttpError(502, `无法连接 ${label} 模型目录：${reason}`);
  }
  const text = await res.text();
  let data: any = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  if (!res.ok) {
    const detail = remoteDetail(data, text);
    if (res.status === 401) throw new HttpError(502, `${label} 鉴权失败（401）：API Key 无效、已过期或填写错误${detail ? ` · ${detail}` : ''}`);
    if (res.status === 403) throw new HttpError(502, `${label} 拒绝访问（403）：该 API Key 没有对应权限${detail ? ` · ${detail}` : ''}`);
    if (res.status === 404) throw new HttpError(502, `模型目录地址不存在（404）：${url}${detail ? ` · ${detail}` : ''}`);
    throw new HttpError(502, `${label} 返回错误（HTTP ${res.status}）${detail ? `：${detail}` : ''}`);
  }
  if (protocol === 'ollama') {
    const rawList = Array.isArray(data?.models) ? data.models : null;
    if (!rawList) throw new HttpError(502, 'Ollama 返回了无法识别的模型列表（期望 { models: [{ name }] }）');
    const models = sanitizeModels(
      rawList
        .filter((m: any) => !nonChatModel(String(m?.name || m?.model || ''), m))
        .map((m: any) => ({
          id: String(m?.name || m?.model || '').trim(),
          name: m?.details?.family ? `${m.details.family}${m.details.parameter_size ? ` · ${m.details.parameter_size}` : ''}` : undefined,
        }))
    ).map((m) => ({ ...m, source: 'vendor-api' as const }));
    if (!models.length) throw new HttpError(502, '连接成功，但 Ollama 尚未拉取任何对话模型（先运行 ollama pull <模型>）');
    return models;
  }
  if (protocol === 'gemini') {
    const rawList = Array.isArray(data?.models) ? data.models : null;
    if (!rawList) throw new HttpError(502, 'Gemini 返回了无法识别的模型列表（期望 { models: [...] }）');
    const list = rawList.filter((m: any) => !Array.isArray(m?.supportedGenerationMethods) || m.supportedGenerationMethods.includes('generateContent'));
    const models = finalizeVendorModels(list, rec);
    if (!models.length) throw new HttpError(502, '连接成功，但 Gemini 模型目录中没有可用于对话的模型');
    return models;
  }
  const rawList = Array.isArray(data?.data) ? data.data : Array.isArray(data) ? data : Array.isArray(data?.models) ? data.models : null;
  if (!rawList) throw new HttpError(502, '模型目录返回了无法识别的格式（期望 { object: "list", data: [...] } 或 Gemini / Ollama 格式）');
  const models = finalizeVendorModels(rawList, rec);
  if (models.length === 0) throw new HttpError(502, '连接成功，但厂商模型目录中没有可用于对话的模型');
  return models;
}

export interface DiscoveredModels {
  models: ModelRef[];
  fetchedAt: number;
}

/**
 * 为尚未保存或编辑中的配置实时拉取厂商模型目录。
 * 仅当 provider / protocol / baseUrl 与已存配置完全一致时才复用其已存 API Key，
 * 避免把旧 Key 发往新地址。结果不写入数据库。
 */
export async function discoverProviderModels(store: WebStore, body: any = {}): Promise<DiscoveredModels> {
  const provider = String(body?.provider ?? '').trim();
  if (!isProviderKind(provider)) throw new BadRequestError('请选择有效的模型供应商');
  const preset = getPreset(provider);
  const protocol = resolveProtocol(body, provider);
  const baseUrl = body?.baseUrl !== undefined ? normalizeBaseForStore(provider, body.baseUrl, protocol) : defaultBaseUrl(provider);
  const existing = typeof body?.providerId === 'string' && body.providerId ? store.getProviderRecord(body.providerId) : null;
  const sameTarget =
    !!existing &&
    existing.provider === provider &&
    existing.protocol === protocol &&
    normalizeBaseForStore(existing.provider, existing.baseUrl, existing.protocol) === baseUrl;
  const requiresApiKey =
    body?.requiresApiKey !== undefined && body?.requiresApiKey !== ''
      ? !!body.requiresApiKey
      : sameTarget
        ? existing!.requiresApiKey
        : preset
          ? preset.requiresApiKey
          : protocol !== 'ollama';
  const suppliedKey = typeof body?.apiKey === 'string' ? body.apiKey.trim() : '';
  const apiKey = suppliedKey || (sameTarget ? existing!.apiKey : '');
  const rec: ProviderRecord = {
    id: existing?.id ?? 'discover',
    name: typeof body?.name === 'string' && body.name.trim() ? body.name.trim() : existing?.name ?? providerLabel(provider),
    provider,
    baseUrl,
    apiKey,
    models: [],
    defaultModel: '',
    protocol,
    requiresApiKey,
    temperature: 0.7,
    maxTokens: 4096,
    createdAt: 0,
    updatedAt: 0,
  };
  const models = await fetchRemoteModels(rec);
  return { models, fetchedAt: Date.now() };
}

export interface RefreshedModels {
  provider: ProviderRecord;
  fetchedAt: number;
  remoteCount: number;
}

/**
 * 用厂商 /models 的实时结果刷新已保存配置：
 * 远程条目权威，删除已下线/已停用的旧预设模型，只保留用户手工添加（source=manual）的条目；
 * 若原默认模型已不在新列表，自动回退到厂商返回的首个模型，并同步全局默认模型。
 */
export async function refreshProviderModels(store: WebStore, id: string): Promise<RefreshedModels> {
  const rec = store.getProviderRecord(id);
  if (!rec) throw new NotFoundError('模型配置不存在');
  const remote = await fetchRemoteModels(rec);
  const now = Date.now();
  const query = catalogQueryFor(rec);
  const previous = new Map(rec.models.map((m) => [m.id, m]));
  // 刷新时保留已有模型上的手工覆盖（上下文 / 价格），不被厂商目录或内置目录回填覆盖。
  const merged = remote.map((fresh) => mergeRefreshedModel(previous.get(fresh.id), fresh, query));
  const manual = rec.models.filter((m) => m.source === 'manual');
  for (const m of manual) {
    const idx = merged.findIndex((x) => x.id === m.id);
    if (idx >= 0) merged[idx] = overlayManualOverride(merged[idx], m);
    else merged.push(m);
  }
  let defaultModel = rec.defaultModel;
  if (!defaultModel || !merged.some((m) => m.id === defaultModel)) defaultModel = remote[0]?.id || merged[0]?.id || '';
  const updated: ProviderRecord = {
    ...rec,
    models: merged,
    defaultModel,
    modelsSource: 'vendor-api',
    modelsFetchedAt: now,
    updatedAt: now,
  };
  store.updateProvider(updated);
  if (store.getSetting('default_config_id') === id) {
    const globalModel = store.getSetting('default_model');
    if (!globalModel || !merged.some((m) => m.id === globalModel)) store.setSetting('default_model', defaultModel);
  }
  return { provider: updated, fetchedAt: now, remoteCount: remote.length };
}

export interface EffectiveModel {
  record: ProviderRecord;
  model: string;
  configName: string;
  source: 'session' | 'agent' | 'global';
}

/** 请求内的只读解析快照：列表渲染用，避免每行重复查供应商、Agent 与全局默认。 */
export interface ModelLookupCache {
  providers: Map<string, ProviderRecord>;
  agents: Map<string, Agent>;
  def?: { defaultConfigId: string | null; defaultModel: string | null };
}

export function createModelLookupCache(store: WebStore): ModelLookupCache {
  return {
    providers: new Map(store.listProviderRecords().map((p) => [p.id, p])),
    agents: new Map(store.listAgentRows().map((a) => [a.id, a])),
  };
}

export function resolveEffectiveModelBatch(
  store: WebStore,
  cache: ModelLookupCache,
  session: Pick<SessionRow, 'modelConfigId' | 'modelId' | 'agentId'> | null,
  agentOverride?: Agent | null
): EffectiveModel | null {
  const pick = (configId: string | null | undefined, modelId: string | null | undefined, source: EffectiveModel['source']): EffectiveModel | null => {
    if (!configId || !modelId) return null;
    const record = cache.providers.get(configId);
    if (!record || (record.requiresApiKey && !record.apiKey)) return null;
    return { record, model: modelId, configName: record.name, source };
  };
  if (session) {
    const s = pick(session.modelConfigId, session.modelId, 'session');
    if (s) return s;
    const agent = agentOverride !== undefined ? agentOverride : cache.agents.get(session.agentId) ?? null;
    const a = pick(agent?.modelConfigId, agent?.modelId, 'agent');
    // 总控助手与历史旧 Agent 忽略库中模型绑定，只按「会话覆盖 > 全局默认」解析；只有动态专家保留绑定能力。
    if (a && agent && agent.origin === 'dynamic') return a;
  }
  if (!cache.def) cache.def = getDefaultState(store);
  if (!cache.def.defaultConfigId || !cache.def.defaultModel) return null;
  return pick(cache.def.defaultConfigId, cache.def.defaultModel, 'global');
}

/** 会话覆盖 > 动态专家指定 > 全局默认；总控/旧 Agent 的库内模型绑定被忽略。需要 Key 的配置缺 Key 时跳过，本地/无鉴权网关允许空 Key。 */
export function resolveEffectiveModel(
  store: WebStore,
  session: Pick<SessionRow, 'modelConfigId' | 'modelId' | 'agentId'> | null,
  agentOverride?: Agent | null
): EffectiveModel | null {
  const pick = (configId: string | null | undefined, modelId: string | null | undefined, source: EffectiveModel['source']): EffectiveModel | null => {
    if (!configId || !modelId) return null;
    const record = store.getProviderRecord(configId);
    if (!record || (record.requiresApiKey && !record.apiKey)) return null;
    return { record, model: modelId, configName: record.name, source };
  };
  if (session) {
    const s = pick(session.modelConfigId, session.modelId, 'session');
    if (s) return s;
    const agent = agentOverride !== undefined ? agentOverride : store.getAgentRow(session.agentId);
    const a = pick(agent?.modelConfigId, agent?.modelId, 'agent');
    // 总控助手与历史旧 Agent 忽略库中模型绑定，只按「会话覆盖 > 全局默认」解析；只有动态专家保留绑定能力。
    if (a && agent && agent.origin === 'dynamic') return a;
  }
  const def = getDefaultState(store);
  if (!def.defaultConfigId || !def.defaultModel) return null;
  return pick(def.defaultConfigId, def.defaultModel, 'global');
}

export interface UtilityModel {
  record: ProviderRecord;
  configId: string;
  model: string;
  source: 'utility' | 'default';
}

/**
 * AI 辅助功能（会话标题生成、上下文压缩、记忆提炼、提交信息起草）使用的模型。
 * 优先取系统设置中指定的「辅助模型」，未指定或配置失效时退回全局默认模型。
 */
export function resolveUtilityModel(store: WebStore): UtilityModel | null {
  const cfgId = store.getSetting('utility_model_config_id');
  const model = store.getSetting('utility_model_id');
  if (cfgId && model) {
    const record = store.getProviderRecord(cfgId);
    const modelStillExists = !!record && Array.isArray(record.models) && record.models.some((m: any) => m && m.id === model);
    if (record && modelStillExists && (!record.requiresApiKey || record.apiKey)) {
      return { record, configId: cfgId, model, source: 'utility' };
    }
  }
  const def = getDefaultState(store);
  if (!def.defaultConfigId || !def.defaultModel) return null;
  const record = store.getProviderRecord(def.defaultConfigId);
  if (!record || (record.requiresApiKey && !record.apiKey)) return null;
  return { record, configId: def.defaultConfigId, model: def.defaultModel, source: 'default' };
}

export interface SubagentModel {
  record: ProviderRecord;
  configId: string;
  model: string;
  source: 'subagent';
}

/**
 * 子代理模型：系统设置中单独指定的「子代理模型」，用于 dispatch_worker 派发的 worker 会话
 * 与 delegate_task 只读子代理。只有配置存在、模型仍在配置模型列表中且（需要 Key 时）已配置 Key 时生效；
 * 未绑定或绑定失效时返回 null，由调用方回退继承任务/父会话模型。
 */
export function resolveSubagentModel(store: WebStore): SubagentModel | null {
  const cfgId = store.getSetting('subagent_model_config_id');
  const model = store.getSetting('subagent_model_id');
  if (!cfgId || !model) return null;
  const record = store.getProviderRecord(cfgId);
  const modelStillExists = !!record && Array.isArray(record.models) && record.models.some((m: any) => m && m.id === model);
  if (!record || !modelStillExists || (record.requiresApiKey && !record.apiKey)) return null;
  return { record, configId: cfgId, model, source: 'subagent' };
}
