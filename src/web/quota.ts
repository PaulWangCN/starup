import { createHash } from 'crypto';
import { WebStore } from './store';
import { ProviderRecord, QuotaErrorView, QuotaStatusResponse, QuotaWindowView } from './types';

/** OpenCode Go 套餐额度接口（官方只读接口）。 */
export const OPENCODE_GO_USAGE_URL = 'https://opencode.ai/inference/go/v1/usage';
const OPENCODE_GO_ADAPTER = 'opencode-go' as const;
const WINDOW_KEYS = ['rolling', 'weekly', 'monthly'] as const;
const WINDOW_STATUSES = new Set(['ok', 'rate-limited']);
const SUPPORTED_ORIGIN = 'https://opencode.ai';
const SUPPORTED_PATH_PREFIXES = ['/inference/go', '/zen/go'];

const DEFAULT_SUCCESS_TTL_MS = 60_000;
const DEFAULT_FAILURE_TTL_MS = 30_000;
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_RESPONSE_BYTES = 256 * 1024;
const REQUEST_USER_AGENT = (() => {
  try {
    const version = require('../../package.json').version;
    return `StarUp/${version || '3.0.0'}`;
  } catch {
    return 'StarUp/3.0.0';
  }
})();

const ERROR_MESSAGES = {
  key_missing: '该厂家配置未填写 API Key',
  unauthorized: 'API Key 无效或已过期',
  no_subscription: '该账号未开通 OpenCode Go 套餐',
  forbidden: '无权访问额度接口',
  rate_limited: '查询过于频繁，请稍后再试',
  network: '无法连接额度接口，请检查网络',
  timeout: '额度接口请求超时',
  bad_response: '额度接口返回了无法识别的数据',
  too_large: '额度接口返回内容过大',
  http_error: (status: number) => `额度接口返回错误（HTTP ${status}）`,
} as const;

/** 判断模型配置是否属于支持额度查询的 OpenCode Go（含旧版 zen/go 地址）。 */
export function isOpencodeGoConfig(rec: { provider?: string | null; baseUrl?: string | null } | null | undefined): boolean {
  if (!rec) return false;
  if (rec.provider === 'opencode-go') return true;
  const baseUrl = typeof rec.baseUrl === 'string' ? rec.baseUrl.trim() : '';
  if (!baseUrl) return false;
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    return false;
  }
  if (url.origin !== SUPPORTED_ORIGIN) return false;
  return SUPPORTED_PATH_PREFIXES.some((prefix) => url.pathname.startsWith(prefix));
}

export type QuotaUsageParseResult =
  | { ok: true; windows: QuotaWindowView[] }
  | { ok: false; error: QuotaErrorView };

function badResponse(message: string = ERROR_MESSAGES.bad_response): { ok: false; error: QuotaErrorView } {
  return { ok: false, error: { code: 'bad_response', message } };
}

function parsePercent(raw: unknown): number | null {
  let n: number;
  if (typeof raw === 'number') n = raw;
  else if (typeof raw === 'string') {
    const s = raw.trim();
    if (!s) return null;
    n = Number(s);
  } else return null;
  if (!Number.isFinite(n) || n < 0 || n > 100) return null;
  const rounded = Math.round(n * 10) / 10;
  return rounded === 0 ? 0 : rounded;
}

function parseResetsAt(raw: unknown): { ok: true; value: string | null } | { ok: false } {
  if (raw === undefined || raw === null) return { ok: true, value: null };
  if (typeof raw !== 'string') return { ok: false };
  const s = raw.trim();
  if (!s) return { ok: true, value: null };
  if (!Number.isFinite(Date.parse(s))) return { ok: false };
  return { ok: true, value: s };
}

function parseWindowStatus(raw: unknown): { ok: true; value?: 'ok' | 'rate-limited' } | { ok: false } {
  if (raw === undefined) return { ok: true };
  if (typeof raw === 'string' && WINDOW_STATUSES.has(raw)) return { ok: true, value: raw as 'ok' | 'rate-limited' };
  return { ok: false };
}

/**
 * 解析 OpenCode Go 额度响应体：{ usage: { rolling, weekly, monthly } }。
 * 任何已出现的窗口字段非法都视为整体坏响应；至少要有 1 个有效窗口。
 */
export function parseOpencodeGoUsage(payload: unknown): QuotaUsageParseResult {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return badResponse();
  const usage = (payload as Record<string, unknown>).usage;
  if (!usage || typeof usage !== 'object' || Array.isArray(usage)) return badResponse();
  const rawUsage = usage as Record<string, unknown>;
  const windows: QuotaWindowView[] = [];
  for (const key of WINDOW_KEYS) {
    const rawWindow = rawUsage[key];
    if (rawWindow === undefined || rawWindow === null) continue;
    if (typeof rawWindow !== 'object' || Array.isArray(rawWindow)) return badResponse();
    const w = rawWindow as Record<string, unknown>;
    const percent = parsePercent(w.percent);
    if (percent === null) return badResponse();
    const resetsAt = parseResetsAt(w.resetsAt);
    if (!resetsAt.ok) return badResponse();
    const status = parseWindowStatus(w.status);
    if (!status.ok) return badResponse();
    const view: QuotaWindowView = { key, percent, resetsAt: resetsAt.value };
    if (status.value !== undefined) view.status = status.value;
    windows.push(view);
  }
  if (windows.length === 0) return badResponse();
  return { ok: true, windows };
}

export interface QuotaServiceOptions {
  fetchImpl?: typeof fetch;
  now?: () => number;
  successTtlMs?: number;
  failureTtlMs?: number;
  timeoutMs?: number;
  maxResponseBytes?: number;
}

export interface QuotaStatusQuery {
  configId?: string | null;
  refresh?: boolean;
}

interface QuotaCacheEntry {
  /** 密钥内存指纹（SHA-256），不存明文。 */
  fingerprint: string;
  windows: QuotaWindowView[];
  fetchedAt: number | null;
  error: QuotaErrorView | null;
  /** 本条结果（成功或失败）的缓存过期时间。 */
  expiresAt: number;
}

interface QuotaFetchResult {
  ok: boolean;
  windows: QuotaWindowView[];
  fetchedAt: number | null;
  error: QuotaErrorView | null;
}

type BodyRead =
  | { kind: 'ok'; text: string }
  | { kind: 'too_large' }
  | { kind: 'read_error' };

function fingerprintKey(key: string): string {
  return createHash('sha256').update(key).digest('hex');
}

function cloneWindows(windows: QuotaWindowView[]): QuotaWindowView[] {
  return windows.map((w) => ({ ...w }));
}

function headerValue(headers: any, name: string): string | null {
  if (!headers) return null;
  if (typeof headers.get === 'function') {
    const v = headers.get(name);
    return v === undefined || v === null ? null : String(v);
  }
  const lower = name.toLowerCase();
  for (const k of Object.keys(headers)) {
    if (k.toLowerCase() === lower) {
      const v = headers[k];
      return v === undefined || v === null ? null : String(v);
    }
  }
  return null;
}

async function readLimitedBody(res: any, maxBytes: number): Promise<BodyRead> {
  const declared = headerValue(res?.headers, 'content-length');
  if (declared !== null) {
    const n = Number(declared);
    if (Number.isFinite(n) && n > maxBytes) return { kind: 'too_large' };
  }
  const body = res?.body;
  if (body && typeof body.getReader === 'function') {
    const reader = body.getReader();
    const chunks: Buffer[] = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value as Uint8Array);
        total += chunk.byteLength;
        if (total > maxBytes) {
          try {
            await reader.cancel();
          } catch {
            /* ignore */
          }
          return { kind: 'too_large' };
        }
        chunks.push(chunk);
      }
    } catch {
      return { kind: 'read_error' };
    }
    return { kind: 'ok', text: Buffer.concat(chunks).toString('utf8') };
  }
  if (typeof res?.text === 'function') {
    try {
      const text = await res.text();
      if (typeof text !== 'string') return { kind: 'read_error' };
      if (Buffer.byteLength(text, 'utf8') > maxBytes) return { kind: 'too_large' };
      return { kind: 'ok', text };
    } catch {
      return { kind: 'read_error' };
    }
  }
  return { kind: 'read_error' };
}

function parseJson(text: string): unknown {
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return undefined;
  }
}

/**
 * 默认模型厂家的套餐额度查询服务（当前仅适配 OpenCode Go）。
 * 只读：不写 settings / 不落库，仅在进程内缓存最近一次结果。
 */
export class QuotaService {
  private readonly store: WebStore;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly successTtlMs: number;
  private readonly failureTtlMs: number;
  private readonly timeoutMs: number;
  private readonly maxResponseBytes: number;
  private readonly cache = new Map<string, QuotaCacheEntry>();
  private readonly inFlight = new Map<string, Promise<QuotaFetchResult>>();

  constructor(store: WebStore, options: QuotaServiceOptions = {}) {
    this.store = store;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? (() => Date.now());
    this.successTtlMs = Math.max(1, options.successTtlMs ?? DEFAULT_SUCCESS_TTL_MS);
    this.failureTtlMs = Math.max(1, options.failureTtlMs ?? DEFAULT_FAILURE_TTL_MS);
    this.timeoutMs = Math.max(1, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    this.maxResponseBytes = Math.max(1, options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES);
  }

  async getStatus(query: QuotaStatusQuery = {}): Promise<QuotaStatusResponse> {
    const rec = this.resolveConfig(query.configId);
    if (!rec) {
      return { supported: false, adapter: null, target: null, windows: [], fetchedAt: null, error: null };
    }
    const target: QuotaStatusResponse['target'] = {
      configId: rec.id,
      name: rec.name,
      provider: rec.provider,
      model: rec.defaultModel || rec.models?.[0]?.id || null,
    };
    if (!isOpencodeGoConfig(rec)) {
      return { supported: false, adapter: null, target, windows: [], fetchedAt: null, error: null };
    }
    const key = typeof rec.apiKey === 'string' ? rec.apiKey.trim() : '';
    if (!key) {
      return {
        supported: true,
        adapter: OPENCODE_GO_ADAPTER,
        target,
        windows: [],
        fetchedAt: null,
        error: { code: 'key_missing', message: ERROR_MESSAGES.key_missing },
      };
    }
    const fingerprint = fingerprintKey(key);
    if (!query.refresh) {
      const cached = this.cache.get(rec.id);
      if (cached && cached.fingerprint === fingerprint && this.now() < cached.expiresAt) {
        return {
          supported: true,
          adapter: OPENCODE_GO_ADAPTER,
          target,
          windows: cloneWindows(cached.windows),
          fetchedAt: cached.fetchedAt,
          error: cached.error,
        };
      }
    }
    const inflightKey = `${rec.id}:${fingerprint}`;
    let pending = this.inFlight.get(inflightKey);
    if (!pending) {
      pending = this.runFetch(rec.id, fingerprint, key).finally(() => {
        if (this.inFlight.get(inflightKey) === pending) this.inFlight.delete(inflightKey);
      });
      this.inFlight.set(inflightKey, pending);
    }
    const result = await pending;
    return {
      supported: true,
      adapter: OPENCODE_GO_ADAPTER,
      target,
      windows: cloneWindows(result.windows),
      fetchedAt: result.fetchedAt,
      error: result.error,
    };
  }

  private resolveConfig(configId?: string | null): ProviderRecord | null {
    const providers = this.store.listProviderRecords();
    if (configId) return providers.find((p) => p.id === configId) || null;
    if (providers.length === 0) return null;
    const defaultId = this.store.getSetting('default_config_id');
    if (defaultId) {
      const found = providers.find((p) => p.id === defaultId);
      if (found) return found;
    }
    return providers[0];
  }

  private async runFetch(configId: string, fingerprint: string, key: string): Promise<QuotaFetchResult> {
    let outcome: { ok: true; windows: QuotaWindowView[] } | { ok: false; error: QuotaErrorView };
    try {
      outcome = await this.requestUsage(key);
    } catch {
      outcome = { ok: false, error: { code: 'network', message: ERROR_MESSAGES.network } };
    }
    const doneAt = this.now();
    const prev = this.cache.get(configId);
    const sameKey = !!prev && prev.fingerprint === fingerprint;
    if (outcome.ok) {
      const windows = cloneWindows(outcome.windows);
      this.cache.set(configId, {
        fingerprint,
        windows,
        fetchedAt: doneAt,
        error: null,
        expiresAt: doneAt + this.successTtlMs,
      });
      return { ok: true, windows, fetchedAt: doneAt, error: null };
    }
    const windows = sameKey ? cloneWindows(prev!.windows) : [];
    const fetchedAt = sameKey ? prev!.fetchedAt : null;
    this.cache.set(configId, {
      fingerprint,
      windows,
      fetchedAt,
      error: outcome.error,
      expiresAt: doneAt + this.failureTtlMs,
    });
    return { ok: false, windows, fetchedAt, error: outcome.error };
  }

  private fail(code: QuotaErrorView['code'], message: string, status?: number): { ok: false; error: QuotaErrorView } {
    const error: QuotaErrorView = { code, message };
    if (status !== undefined) error.status = status;
    return { ok: false, error };
  }

  private async requestUsage(key: string): Promise<{ ok: true; windows: QuotaWindowView[] } | { ok: false; error: QuotaErrorView }> {
    const headers: Record<string, string> = {
      authorization: `Bearer ${key}`,
      accept: 'application/json',
      'user-agent': REQUEST_USER_AGENT,
    };
    const init: any = { method: 'GET', headers, redirect: 'manual' };
    if (typeof AbortSignal !== 'undefined' && typeof (AbortSignal as any).timeout === 'function') {
      init.signal = AbortSignal.timeout(this.timeoutMs);
    }
    let res: any;
    try {
      res = await this.fetchImpl(OPENCODE_GO_USAGE_URL, init);
    } catch (e: any) {
      if (e?.name === 'TimeoutError' || e?.name === 'AbortError') {
        return this.fail('network', ERROR_MESSAGES.timeout);
      }
      return this.fail('network', ERROR_MESSAGES.network);
    }
    const status = typeof res?.status === 'number' ? res.status : 0;
    if (status === 401) return this.fail('unauthorized', ERROR_MESSAGES.unauthorized, 401);
    if (status === 403) {
      const body = await readLimitedBody(res, this.maxResponseBytes);
      let noSubscription = false;
      if (body.kind === 'ok') {
        const data: any = parseJson(body.text);
        if (data && typeof data === 'object' && data.error && typeof data.error === 'object' && data.error.type === 'EntitlementError') {
          noSubscription = true;
        }
      }
      if (noSubscription) return this.fail('no_subscription', ERROR_MESSAGES.no_subscription, 403);
      return this.fail('forbidden', ERROR_MESSAGES.forbidden, 403);
    }
    if (status === 429) return this.fail('rate_limited', ERROR_MESSAGES.rate_limited, 429);
    if (status < 200 || status >= 300) return this.fail('http_error', ERROR_MESSAGES.http_error(status), status);
    const body = await readLimitedBody(res, this.maxResponseBytes);
    if (body.kind === 'too_large') return this.fail('bad_response', ERROR_MESSAGES.too_large);
    if (body.kind === 'read_error') return this.fail('network', ERROR_MESSAGES.network);
    const data = parseJson(body.text);
    if (data === undefined) return this.fail('bad_response', ERROR_MESSAGES.bad_response);
    const parsed = parseOpencodeGoUsage(data);
    if (!parsed.ok) return parsed;
    return { ok: true, windows: parsed.windows };
  }
}
