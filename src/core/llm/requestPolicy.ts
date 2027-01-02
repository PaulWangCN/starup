/**
 * LLM 请求韧性策略：统一处理超时、可重试错误、Retry-After 与指数退避抖动。
 *
 * 约定：
 * - 只有明确标记 `retryable` 的错误才会重试：网络层错误（fetch 抛错 / socket hang up / ECONNRESET 等）、
 *   HTTP 5xx、超时；其余 4xx、响应格式错误、协议级错误一律不重试。
 * - HTTP 429 限流走「长等待」通道（见 rateLimitGate.ts）：不计入 maxRetries，按供应商共享冷却与
 *   Retry-After 持续等待并重试，直到成功、调用方中止或累计等待超过 rateLimitMaxWaitMs。
 *   账户额度不足 / 计费受限（insufficient_quota 等）属于永久性错误，不无限等待。
 * - 调用方 signal 中止立即停止，保持 AbortError 语义；内部超时 signal 与之隔离，超时才会重试。
 * - 流式请求：一旦向 callbacks 输出过内容（`emitted`）就不再重试，避免把已显示的文本再输出一遍。
 */

export interface LLMRequestPolicy {
  /** 首次失败后的最大重试次数（不含首次请求）。 */
  maxRetries: number;
  /** 指数退避基数（毫秒）。 */
  baseDelayMs: number;
  /** 单次退避上限（毫秒）。 */
  maxDelayMs: number;
  /** 单次请求超时（从发起到收到响应头；毫秒）。 */
  requestTimeoutMs: number;
  /** 流式响应空闲超时（超过该时间没有收到任何新数据；毫秒）。 */
  streamIdleTimeoutMs: number;
}

export const DEFAULT_LLM_REQUEST_POLICY: LLMRequestPolicy = {
  maxRetries: 3,
  baseDelayMs: 500,
  maxDelayMs: 8000,
  requestTimeoutMs: 180_000,
  streamIdleTimeoutMs: 120_000,
};

/** 请求策略的环境变量覆盖（每次调用时读取，便于测试与运维现场调整）。 */
export const LLM_POLICY_ENV = {
  maxRetries: 'STARUP_LLM_MAX_RETRIES',
  baseDelayMs: 'STARUP_LLM_RETRY_BASE_MS',
  maxDelayMs: 'STARUP_LLM_RETRY_MAX_DELAY_MS',
  requestTimeoutMs: 'STARUP_LLM_REQUEST_TIMEOUT_MS',
  streamIdleTimeoutMs: 'STARUP_LLM_STREAM_IDLE_TIMEOUT_MS',
} as const;

export type LLMRequestPolicyOverrides = Partial<LLMRequestPolicy>;

function envNumber(name: string): number | undefined {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return undefined;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}

function positive(value: number | undefined, fallback: number, min = 1): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return fallback;
  return Math.max(min, Math.floor(value));
}

/** 合并默认值 → 环境变量 → 调用方覆盖，得到本次请求的最终策略。 */
export function resolveLLMRequestPolicy(overrides?: LLMRequestPolicyOverrides | null): LLMRequestPolicy {
  const o = overrides || {};
  const maxRetriesRaw = o.maxRetries ?? envNumber(LLM_POLICY_ENV.maxRetries);
  const maxRetries =
    maxRetriesRaw !== undefined && Number.isFinite(maxRetriesRaw) && maxRetriesRaw >= 0
      ? Math.min(10, Math.floor(maxRetriesRaw))
      : DEFAULT_LLM_REQUEST_POLICY.maxRetries;
  const baseDelayMs = positive(o.baseDelayMs ?? envNumber(LLM_POLICY_ENV.baseDelayMs), DEFAULT_LLM_REQUEST_POLICY.baseDelayMs);
  const maxDelayMs = Math.max(baseDelayMs, positive(o.maxDelayMs ?? envNumber(LLM_POLICY_ENV.maxDelayMs), DEFAULT_LLM_REQUEST_POLICY.maxDelayMs));
  const requestTimeoutMs = positive(o.requestTimeoutMs ?? envNumber(LLM_POLICY_ENV.requestTimeoutMs), DEFAULT_LLM_REQUEST_POLICY.requestTimeoutMs, 10);
  const streamIdleTimeoutMs = positive(o.streamIdleTimeoutMs ?? envNumber(LLM_POLICY_ENV.streamIdleTimeoutMs), DEFAULT_LLM_REQUEST_POLICY.streamIdleTimeoutMs, 10);
  return { maxRetries, baseDelayMs, maxDelayMs, requestTimeoutMs, streamIdleTimeoutMs };
}

/** 可重试的 HTTP 状态码：429 限流与 5xx 服务端错误；其余 4xx 属于调用方/鉴权问题，不重试。 */
export function isRetryableHttpStatus(status: number): boolean {
  return status === 429 || (status >= 500 && status <= 599);
}

/**
 * 429 里的永久性错误：账户余额/额度彻底耗尽或计费受限，继续等待没有意义，应尽快把原因告诉用户。
 * 注意：普通限流文案里的 "rate limit" / "quota"（如 RPM/TPM 配额）不算永久性错误。
 */
export function isPermanentRateLimitError(error: { message?: string } | null | undefined): boolean {
  const text = String(error?.message || '');
  return /insufficient[ _]quota|insufficient[ _]balance|billing[_ ](hard[_ ]limit|not[_ ]active)|exceeded your current quota|check your plan and billing|余额不足|欠费|账户.*(额度|余额).*(不足|耗尽|用尽)/i.test(text);
}

/**
 * 从流式响应里携带的错误帧（HTTP 状态已是 200）推断出等价的 429 语义。
 * OpenAI 兼容、Anthropic、Gemini 的限流错误帧应进入与 HTTP 429 相同的门控与长等待通道。
 */
export function streamErrorRateLimitStatus(err: any): number | undefined {
  if (!err) return undefined;
  if (typeof err === 'object') {
    const status = Number(err.status ?? err.statusCode ?? err.code);
    if (status === 429) return 429;
  }
  const code = typeof err === 'object' ? String(err.code ?? err.type ?? err.status ?? '') : '';
  const message = typeof err === 'string' ? err : String(err.message ?? '');
  if (/rate[_ ]?limit|too[_ ]many[_ ]requests|resource[_ ]exhausted|quota[_ ]exceeded[^]*?(rpm|tpm|per minute|retry)|too many requests|请求过于频繁|限流/i.test(`${code} ${message}`)) {
    return 429;
  }
  return undefined;
}

/** 解析 Retry-After（秒数或 HTTP-date），返回毫秒；无法解析返回 null。 */
export function parseRetryAfter(value: string | null | undefined, now: number = Date.now()): number | null {
  if (!value) return null;
  const text = String(value).trim();
  if (!text) return null;
  if (/^\d+(\.\d+)?$/.test(text)) return Math.max(0, Math.round(Number(text) * 1000));
  const at = Date.parse(text);
  if (!Number.isFinite(at)) return null;
  return Math.max(0, at - now);
}

/** Retry-After 的等待上限：即使服务端要求更久，也不让一次运行无限挂起。 */
export const RETRY_AFTER_MAX_MS = 30_000;

/**
 * 计算第 `attempt` 次失败后（从 0 开始）的等待时间。
 * - 有 Retry-After 时优先尊重它（上限 RETRY_AFTER_MAX_MS）；
 * - 否则指数退避：base * 2^attempt，封顶 maxDelayMs，并加 ±25% 抖动避免惊群。
 */
export function retryDelayMs(
  attempt: number,
  policy: LLMRequestPolicy,
  retryAfterMs?: number | null,
  random: () => number = Math.random
): number {
  if (retryAfterMs !== undefined && retryAfterMs !== null && Number.isFinite(retryAfterMs) && retryAfterMs >= 0) {
    return Math.min(RETRY_AFTER_MAX_MS, Math.round(retryAfterMs));
  }
  const exp = Math.min(policy.maxDelayMs, policy.baseDelayMs * Math.pow(2, Math.max(0, attempt)));
  const jitter = 1 + (random() * 2 - 1) * 0.25;
  return Math.max(0, Math.round(Math.min(policy.maxDelayMs, exp * jitter)));
}

/** 错误是否由中止导致（调用方中止、内部超时中止，或 undici 的 AbortError / CanceledError）。 */
export function isAbortLike(error: any): boolean {
  if (!error) return false;
  return error.name === 'AbortError' || error.name === 'CanceledError' || error.code === 'ERR_CANCELED' || error.code === 'ABORT_ERR';
}

/** 构造/复用 AbortError，保持调用方与上层对 `error.name === 'AbortError'` 的判断。 */
export function abortError(signal?: AbortSignal): any {
  const reason: any = signal?.reason;
  if (reason && (reason.name === 'AbortError' || isAbortLike(reason))) return reason;
  if (reason instanceof Error) {
    try {
      reason.name = 'AbortError';
      return reason;
    } catch {
      /* ignore */
    }
  }
  const err: any = new Error('This operation was aborted');
  err.name = 'AbortError';
  err.code = 'ABORT_ERR';
  return err;
}

const TRANSIENT_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ECONNABORTED',
  'ETIMEDOUT',
  'EPIPE',
  'EAI_AGAIN',
  'ENOTFOUND',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'UND_ERR_SOCKET',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_CLOSED',
]);

/**
 * 判断一个底层异常是否属于可重试的网络错误。
 * 覆盖 Node fetch/undici（TypeError: fetch failed + cause.code）、原始 socket 错误（socket hang up / ECONNRESET）、
 * 以及超时/连接类错误码。不把普通业务/协议错误当作网络错误。
 */
export function isTransientNetworkError(error: any): boolean {
  if (!error) return false;
  const codes: string[] = [];
  const collect = (e: any, depth: number): void => {
    if (!e || depth > 4) return;
    const code = e.code ?? e.errno;
    if (typeof code === 'string' || typeof code === 'number') codes.push(String(code));
    if (e.cause && e.cause !== e) collect(e.cause, depth + 1);
    if (Array.isArray(e.errors)) for (const sub of e.errors.slice(0, 4)) collect(sub, depth + 1);
  };
  collect(error, 0);
  if (codes.some((c) => TRANSIENT_CODES.has(c))) return true;
  const message = String(error.message || error);
  if (/socket hang up|other side closed|ECONNRESET|EPIPE|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|network (error|timeout)|fetch failed|terminated/i.test(message)) {
    return true;
  }
  // undici 在连接被对端关闭时可能抛出无 code 的 TypeError("terminated") / TypeError("fetch failed")。
  if (error.name === 'TypeError' && error.cause) return isTransientNetworkError(error.cause);
  return false;
}

/** 带可重试标记的 LLM 请求错误：统一错误消息与重试语义。 */
export class LLMRequestError extends Error {
  readonly retryable: boolean;
  readonly status?: number;
  constructor(message: string, opts: { retryable?: boolean; status?: number; cause?: unknown } = {}) {
    super(message);
    this.name = 'LLMRequestError';
    this.retryable = !!opts.retryable;
    if (opts.status !== undefined) this.status = opts.status;
    if (opts.cause !== undefined) (this as any).cause = opts.cause;
  }
}

/** HTTP 响应错误：仅 429/5xx 标记为可重试，并携带 Retry-After（毫秒）。 */
export class LLMHttpError extends LLMRequestError {
  readonly retryAfterMs?: number;
  constructor(message: string, opts: { status: number; retryAfterMs?: number | null }) {
    super(message, { retryable: isRetryableHttpStatus(opts.status), status: opts.status });
    this.name = 'LLMHttpError';
    if (opts.retryAfterMs !== undefined && opts.retryAfterMs !== null) this.retryAfterMs = opts.retryAfterMs;
  }
}

// ---------------------------------------------------------------------------
// Session 执行循环内的「瞬时网络错误自动重试 1 次」
// ---------------------------------------------------------------------------
// LLMService 内部已有请求级重试（默认 3 次，指数退避）；这里的兜底重试发生在更外层（runner 的
// 单次模型调用），专门针对「请求级重试也撑不过去」的连接类瞬时故障（如 UND_ERR_CONNECT_TIMEOUT）：
// 只补 1 次、等 4 秒（给网络恢复留时间，避免和内部重试一样密集），仍失败就按原有错误路径收口。

/** 瞬时网络错误兜底重试的最大次数（不含首次调用）。 */
export const TRANSIENT_RETRY_MAX_RETRIES = 1;
/** 瞬时网络错误兜底重试前的等待时间（毫秒）。 */
export const TRANSIENT_RETRY_DELAY_MS = 4000;
/** 兜底重试等待时间的环境变量覆盖（测试与现场运维调参）。 */
export const TRANSIENT_RETRY_DELAY_ENV = 'STARUP_TRANSIENT_RETRY_DELAY_MS';

/** 读取兜底重试的等待时间：环境变量（非负整数毫秒）优先，否则默认 4000ms。 */
export function resolveTransientRetryDelayMs(): number {
  const raw = process.env[TRANSIENT_RETRY_DELAY_ENV];
  if (raw === undefined || raw === '') return TRANSIENT_RETRY_DELAY_MS;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : TRANSIENT_RETRY_DELAY_MS;
}

export interface TransientRetryOptions {
  /** 最多重试次数（不含首次），默认 TRANSIENT_RETRY_MAX_RETRIES。 */
  maxRetries?: number;
  /** 重试前等待时间（毫秒），默认 TRANSIENT_RETRY_DELAY_MS。 */
  delayMs?: number;
  /** 调用方中止信号：等待期间中止立即以 AbortError 结束，不再重试。 */
  signal?: AbortSignal;
  /** 额外的停止判断（例如 runner 的停止请求）：返回 true 时不重试（等待后再判断一次）。 */
  isStopped?: () => boolean;
  /** 每次决定重试时回调一次（用于通知用户与复位流式累积状态）；attempt 从 1 开始。 */
  onRetry?: (info: { attempt: number; maxRetries: number; delayMs: number; error: unknown }) => void;
}

/**
 * 带「瞬时网络错误自动重试」的执行包装：仅当异常满足 isTransientNetworkError 且不是中止/停止时
 * 才等待后重试；中止类错误、非瞬时错误、重试次数用尽一律原样抛出（由调用方走原有失败/停止路径）。
 * 等待期间 signal 中止会立即以 AbortError 结束。
 */
export async function withTransientNetworkRetry<T>(
  run: (attempt: number) => Promise<T>,
  options: TransientRetryOptions = {}
): Promise<T> {
  const maxRetries = Math.max(0, Math.floor(options.maxRetries ?? TRANSIENT_RETRY_MAX_RETRIES));
  const delayMs = Math.max(0, Math.floor(options.delayMs ?? TRANSIENT_RETRY_DELAY_MS));
  for (let attempt = 0; ; attempt++) {
    try {
      return await run(attempt);
    } catch (error: any) {
      const stopped = () => options.isStopped?.() === true;
      const canRetry =
        attempt < maxRetries &&
        !isAbortLike(error) &&
        !stopped() &&
        !options.signal?.aborted &&
        isTransientNetworkError(error);
      if (!canRetry) throw error;
      try {
        options.onRetry?.({ attempt: attempt + 1, maxRetries, delayMs, error });
      } catch {
        /* 通知回调失败不影响重试 */
      }
      // 等待期间 signal 中止会以 AbortError 抛出，由上层走停止路径。
      await sleepAbortable(delayMs, options.signal);
      if (stopped() || options.signal?.aborted) throw abortError(options.signal);
    }
  }
}

/** 可被中止的等待：调用方 signal 中止时立即以 AbortError 结束。 */
export function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError(signal));
      return;
    }
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      fn();
    };
    const onAbort = () => finish(() => reject(abortError(signal)));
    const timer = setTimeout(() => finish(resolve), Math.max(0, ms));
    (timer as any).unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
