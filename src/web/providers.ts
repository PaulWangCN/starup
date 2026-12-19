import { v4 as uuid } from 'uuid';
import { WebStore } from './store';
import {
  Agent,
  BadRequestError,
  HttpError,
  ModelRef,
  NotFoundError,
  ProviderConfig,
  ProviderRecord,
  SessionRow,
  WebProviderKind,
} from './types';

export const PROVIDER_DEFAULTS: Record<WebProviderKind, { label: string; baseUrl: string }> = {
  deepseek: { label: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1' },
  'opencode-go': { label: 'OpenCode Go', baseUrl: 'https://opencode.ai/inference/go/openai/v1' },
};

export function isProviderKind(v: unknown): v is WebProviderKind {
  return v === 'deepseek' || v === 'opencode-go';
}

export function defaultBaseUrl(kind: WebProviderKind): string {
  return PROVIDER_DEFAULTS[kind].baseUrl;
}

/** 把用户填写的 Base URL 归一化为 OpenAI 兼容根（末尾无斜杠，不含 /chat/completions）。 */
export function normalizeApiRoot(provider: string, baseUrl: string | undefined | null): string {
  let root = (baseUrl || '').trim();
  if (!root) {
    root = provider === 'opencode-go' ? PROVIDER_DEFAULTS['opencode-go'].baseUrl : provider === 'openai' ? 'https://api.openai.com/v1' : PROVIDER_DEFAULTS.deepseek.baseUrl;
  }
  root = root.replace(/\/+$/, '');
  root = root.replace(/\/chat\/completions$/i, '');
  root = root.replace(/\/models$/i, '');
  return root.replace(/\/+$/, '');
}

/** Chat Completions 完整地址。 */
export function chatCompletionsUrl(provider: string, baseUrl: string | undefined | null): string {
  const root = normalizeApiRoot(provider, baseUrl);
  if (/\/chat\/completions$/i.test(root)) return root;
  return `${root}/chat/completions`;
}

/** 厂家模型目录地址（OpenCode Go 的模型目录不在 /openai/v1 下）。 */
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
    out.push(name ? { id, name } : { id });
  }
  return out;
}

export function normalizeBaseForStore(provider: WebProviderKind, baseUrl: string | undefined | null): string {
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
    rec = providers[0];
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

export function createProvider(store: WebStore, body: any): ProviderConfig {
  const name = String(body?.name ?? '').trim();
  if (!name) throw new BadRequestError('请填写配置名称');
  if (!isProviderKind(body?.provider)) throw new BadRequestError('仅支持 deepseek 与 opencode-go 两种厂家');
  const provider = body.provider as WebProviderKind;
  const now = Date.now();
  let models = sanitizeModels(body.models);
  let defaultModel = typeof body.defaultModel === 'string' ? body.defaultModel.trim() : '';
  if (!defaultModel && models.length > 0) defaultModel = models[0].id;
  if (defaultModel && !models.some((m) => m.id === defaultModel)) {
    models = [{ id: defaultModel }, ...models];
  }
  const rec: ProviderRecord = {
    id: uuid(),
    name,
    provider,
    baseUrl: normalizeBaseForStore(provider, body.baseUrl),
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
  if (!isProviderKind(provider)) throw new BadRequestError('仅支持 deepseek 与 opencode-go 两种厂家');
  const name = body.name !== undefined ? String(body.name).trim() : current.name;
  if (!name) throw new BadRequestError('请填写配置名称');
  let baseUrl = current.baseUrl;
  if (body.baseUrl !== undefined) baseUrl = normalizeBaseForStore(provider, body.baseUrl);
  else if (provider !== current.provider) baseUrl = defaultBaseUrl(provider);
  let models = body.models !== undefined ? sanitizeModels(body.models) : current.models;
  let defaultModel = body.defaultModel !== undefined ? String(body.defaultModel ?? '').trim() : current.defaultModel;
  // 若填写了默认模型但不在列表内，保留并补入列表（允许手填模型 ID）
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
  if (def.defaultConfigId === id && (body.defaultModel !== undefined || body.models !== undefined)) {
    const fallbackModel = next.defaultModel || next.models[0]?.id || '';
    const currentModel = store.getSetting('default_model');
    // 仅当旧默认模型被移除/未指定时跟随 provider.defaultModel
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

/** 调用厂家 /models 目录。失败抛出带中文说明的 HttpError。 */
export async function fetchRemoteModels(rec: ProviderRecord): Promise<ModelRef[]> {
  if (!rec.apiKey) throw new HttpError(400, '尚未填写 API Key，无法访问模型目录');
  const url = modelsEndpoint(rec.provider, rec.baseUrl);
  let res: Response;
  try {
    res = await fetch(url, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${rec.apiKey}`,
        Accept: 'application/json',
        'User-Agent': 'StarUp/2.0.0',
      },
      signal: AbortSignal.timeout(25000),
    });
  } catch (e: any) {
    const reason = e?.name === 'TimeoutError' ? '请求超时（25 秒）' : e?.cause?.code || e?.message || String(e);
    throw new HttpError(502, `无法连接 ${PROVIDER_DEFAULTS[rec.provider].label} 模型目录：${reason}`);
  }
  const text = await res.text();
  let data: any = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  if (!res.ok) {
    let detail = '';
    if (data) {
      detail =
        typeof data.error === 'string'
          ? data.error
          : data.error?.message || data.message || data.msg || '';
    }
    if (!detail) detail = text.slice(0, 300);
    if (res.status === 401) {
      throw new HttpError(502, `${PROVIDER_DEFAULTS[rec.provider].label} 鉴权失败（401）：API Key 无效、已过期或填写错误${detail ? ` · ${detail}` : ''}`);
    }
    if (res.status === 403) {
      throw new HttpError(502, `${PROVIDER_DEFAULTS[rec.provider].label} 拒绝访问（403）：该 API Key 没有对应订阅权限 / EntitlementError${detail ? ` · ${detail}` : ''}`);
    }
    if (res.status === 404) {
      throw new HttpError(502, `模型目录地址不存在（404）：${url}${detail ? ` · ${detail}` : ''}`);
    }
    throw new HttpError(502, `${PROVIDER_DEFAULTS[rec.provider].label} 返回错误（HTTP ${res.status}）${detail ? `：${detail}` : ''}`);
  }
  const rawList = Array.isArray(data?.data) ? data.data : Array.isArray(data) ? data : Array.isArray(data?.models) ? data.models : null;
  if (!rawList) throw new HttpError(502, '模型目录返回了无法识别的格式（期望 OpenAI list 结构 { object: "list", data: [...] }）');
  const models = sanitizeModels(rawList);
  if (models.length === 0) throw new HttpError(502, '连接成功，但模型目录为空');
  return models;
}

export interface EffectiveModel {
  record: ProviderRecord;
  model: string;
  configName: string;
  source: 'session' | 'agent' | 'global';
}

/** 会话覆盖 > Agent 指定 > 全局默认；没有可用 Key/模型时返回 null。 */
export function resolveEffectiveModel(
  store: WebStore,
  session: Pick<SessionRow, 'modelConfigId' | 'modelId' | 'agentId'> | null,
  agentOverride?: Agent | null
): EffectiveModel | null {
  const pick = (configId: string | null | undefined, modelId: string | null | undefined, source: EffectiveModel['source']): EffectiveModel | null => {
    if (!configId || !modelId) return null;
    const record = store.getProviderRecord(configId);
    if (!record || !record.apiKey) return null;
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

/** 首次启动：把 .env 的 DeepSeek / OpenCode Go 配置导入 web.db（只做一次）。 */
export function importEnvProviderIfNeeded(store: WebStore, env: NodeJS.ProcessEnv = process.env): boolean {
  if (store.getSetting('env_import_done') === '1') return false;
  store.setSetting('env_import_done', '1');
  if (store.listProviderRecords().length > 0) return false;
  const apiKey = (env.LLM_API_KEY || '').trim();
  if (!apiKey) return false;
  const rawProvider = (env.LLM_PROVIDER || 'deepseek').trim().toLowerCase();
  if (rawProvider !== 'deepseek' && rawProvider !== 'opencode-go') return false;
  const provider = rawProvider as WebProviderKind;
  const model = (env.LLM_MODEL || '').trim();
  const baseUrl = (env.LLM_BASE_URL || '').trim() || defaultBaseUrl(provider);
  const rec: ProviderRecord = {
    id: uuid(),
    name: `${PROVIDER_DEFAULTS[provider].label}（来自 .env）`,
    provider,
    baseUrl: normalizeBaseForStore(provider, baseUrl),
    apiKey,
    models: model ? [{ id: model }] : [],
    defaultModel: model,
    temperature: 0.7,
    maxTokens: 4096,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  store.insertProvider(rec);
  store.setSetting('default_config_id', rec.id);
  store.setSetting('default_model', model);
  return true;
}
