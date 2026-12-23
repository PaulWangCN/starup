import { v4 as uuid } from 'uuid';
import { WebStore } from './store';
import {
  Agent,
  BadRequestError,
  HttpError,
  ModelRef,
  NotFoundError,
  ProviderConfig,
  ProviderProtocol,
  ProviderRecord,
  SessionRow,
  WebProviderKind,
} from './types';
import { getPreset, inferProtocol, providerLabel } from './providerCatalog';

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

/** Chat Completions 完整地址（OpenAI 兼容协议）。 */
export function chatCompletionsUrl(provider: string, baseUrl: string | undefined | null): string {
  const root = normalizeApiRoot(provider, baseUrl, 'openai');
  if (/\/chat\/completions$/i.test(root)) return root;
  return `${root}/chat/completions`;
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
    if (Array.isArray(input.capabilities)) {
      const caps = [...new Set(input.capabilities.map((c) => String(c).trim()).filter(Boolean))].slice(0, 12);
      if (caps.length) model.capabilities = caps;
    }
    out.push(model);
  }
  return out;
}

export function normalizeBaseForStore(provider: WebProviderKind, baseUrl: string | undefined | null, protocol?: ProviderProtocol): string {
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
  if (models.length === 0 && preset) models = sanitizeModels(preset.models);
  let defaultModel = typeof body.defaultModel === 'string' ? body.defaultModel.trim() : '';
  if (!defaultModel && models.length > 0) defaultModel = models[0].id;
  if (defaultModel && !models.some((m) => m.id === defaultModel)) {
    models = [{ id: defaultModel }, ...models];
  }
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
  let baseUrl = current.baseUrl;
  if (body.baseUrl !== undefined) baseUrl = normalizeBaseForStore(provider, body.baseUrl, protocol);
  else if (provider !== current.provider) baseUrl = defaultBaseUrl(provider);
  let models = body.models !== undefined ? sanitizeModels(body.models) : current.models;
  let defaultModel = body.defaultModel !== undefined ? String(body.defaultModel ?? '').trim() : current.defaultModel;
  if (defaultModel && !models.some((m) => m.id === defaultModel)) {
    models = [{ id: defaultModel }, ...models];
  }
  if (!defaultModel && models.length > 0) defaultModel = models[0].id;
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
    const models = rec.models.some((m) => m.id === requested) ? rec.models : [{ id: requested }, ...rec.models];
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

/** 调用厂家模型目录（按协议分派）。失败抛出带中文说明的 HttpError。 */
export async function fetchRemoteModels(rec: ProviderRecord): Promise<ModelRef[]> {
  if (rec.requiresApiKey && !rec.apiKey) throw new HttpError(400, '尚未填写 API Key，无法访问模型目录');
  const label = providerLabel(rec.provider);
  const protocol: ProviderProtocol = rec.protocol || inferProtocol(rec.provider);
  const root = normalizeApiRoot(rec.provider, rec.baseUrl, protocol);
  let url = '';
  const headers: Record<string, string> = { Accept: 'application/json', 'User-Agent': 'StarUp/2.5.0' };
  if (protocol === 'anthropic') {
    url = /\/v1$/i.test(root) ? `${root}/models` : `${root}/v1/models`;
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
    const models = sanitizeModels(rawList.map((m: any) => ({ id: String(m?.name || m?.model || '').trim(), name: m?.details?.family ? `${m.details.family}${m.details.parameter_size ? ` · ${m.details.parameter_size}` : ''}` : undefined })));
    if (!models.length) throw new HttpError(502, '连接成功，但 Ollama 尚未拉取任何模型（先运行 ollama pull <模型>）');
    return models;
  }
  if (protocol === 'gemini') {
    const rawList = Array.isArray(data?.models) ? data.models : null;
    if (!rawList) throw new HttpError(502, 'Gemini 返回了无法识别的模型列表（期望 { models: [...] }）');
    const list = rawList
      .filter((m: any) => !Array.isArray(m?.supportedGenerationMethods) || m.supportedGenerationMethods.includes('generateContent'))
      .map((m: any) => ({
        id: String(m?.name || '').replace(/^models\//, ''),
        name: m?.displayName,
        contextWindow: typeof m?.inputTokenLimit === 'number' ? m.inputTokenLimit : undefined,
        maxOutputTokens: typeof m?.outputTokenLimit === 'number' ? m.outputTokenLimit : undefined,
      }));
    const models = sanitizeModels(list);
    if (!models.length) throw new HttpError(502, '连接成功，但模型目录为空');
    return models;
  }
  const rawList = Array.isArray(data?.data) ? data.data : Array.isArray(data) ? data : Array.isArray(data?.models) ? data.models : null;
  if (!rawList) throw new HttpError(502, '模型目录返回了无法识别的格式（期望 { object: "list", data: [...] } 或 Gemini / Ollama 格式）');
  const list = rawList.map((m: any) => {
    if (typeof m === 'string') return { id: m };
    return {
      id: m?.id ?? m?.name ?? m?.model,
      name: m?.display_name ?? m?.displayName ?? undefined,
      contextWindow: m?.context_length ?? m?.context_window ?? m?.inputTokenLimit ?? undefined,
      maxOutputTokens: m?.max_output_tokens ?? m?.outputTokenLimit ?? undefined,
      inputPrice: m?.pricing?.prompt !== undefined ? Number(m.pricing.prompt) * (Number.isFinite(Number(m.pricing.prompt)) && Number(m.pricing.prompt) < 1 ? 1_000_000 : 1) : undefined,
      outputPrice: m?.pricing?.completion !== undefined ? Number(m.pricing.completion) * (Number.isFinite(Number(m.pricing.completion)) && Number(m.pricing.completion) < 1 ? 1_000_000 : 1) : undefined,
    };
  });
  const models = sanitizeModels(list);
  if (models.length === 0) throw new HttpError(502, '连接成功，但模型目录为空');
  return models;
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
    if (a) return a;
  }
  if (!cache.def) cache.def = getDefaultState(store);
  if (!cache.def.defaultConfigId || !cache.def.defaultModel) return null;
  return pick(cache.def.defaultConfigId, cache.def.defaultModel, 'global');
}

/** 会话覆盖 > Agent 指定 > 全局默认；需要 Key 的配置缺 Key 时跳过，本地/无鉴权网关允许空 Key。 */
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
    if (a) return a;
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
 * 轻量辅助调用（上下文压缩、记忆提炼、提交信息起草）使用的模型。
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
