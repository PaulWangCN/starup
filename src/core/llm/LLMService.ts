import { LLMConfig, ConversationMessage, LLMProtocol } from '../../types';
import { logger } from '../../utils/Logger';
import { randomUUID } from 'crypto';
import {
  LLMHttpError,
  LLMRequestError,
  LLMRequestPolicyOverrides,
  abortError,
  isAbortLike,
  isPermanentRateLimitError,
  isTransientNetworkError,
  parseRetryAfter,
  resolveLLMRequestPolicy,
  retryDelayMs,
  sleepAbortable,
  streamErrorRateLimitStatus,
} from './requestPolicy';
import {
  acquireRateLimitSlot,
  noteRateLimit,
  noteRateLimitSuccess,
  RateLimitWaitReason,
} from './rateLimitGate';
import {
  StreamDegenerationGuard,
  classifySseLine,
  formatToolArgumentDegenerationError,
} from './streamHealth';
import type { ThinkingEffort } from '../../shared/apiTypes';
import {
  applyAnthropicThinking,
  applyGeminiThinking,
  applyOpenAIReasoning,
  mapAnthropicStopReason,
  mapGeminiFinishReason,
  mapOllamaDoneReason,
  normalizeThinkingEffort,
  ollamaThinkValue,
} from './reasoning';

export interface LLMUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  prompt_cache_hit_tokens?: number;
  prompt_cache_miss_tokens?: number;
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
  prompt_cache_hit_tokens_details?: { cached_tokens?: number };
  prompt_tokens_details?: { cached_tokens?: number };
  completion_tokens_details?: { reasoning_tokens?: number };
  [key: string]: any;
}

export interface LLMStreamCallbacks {
  onChunk?: (chunk: string) => void;
  onReasoning?: (chunk: string) => void;
  onUsage?: (usage: LLMUsage) => void;
}

export interface LLMRequestOptions {
  maxTokens?: number;
  temperature?: number;
  signal?: AbortSignal;
  /** 仅对支持的模型透传 thinking 参数；默认不发送。 */
  thinking?: boolean;
  /** 会话级思考强度；'auto' 或缺省表示不发送任何思考参数，跟随供应商默认。 */
  reasoningEffort?: ThinkingEffort;
  /** 韧性策略覆盖（默认见 requestPolicy.ts；也可用 STARUP_LLM_* 环境变量覆盖）。 */
  maxRetries?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  requestTimeoutMs?: number;
  streamIdleTimeoutMs?: number;
  /** 共享限流门控的供应商标识；缺省用 LLMConfig.rateLimitKey，再缺省按 provider + baseUrl + model 推导。 */
  rateLimitKey?: string;
  /**
   * 429 限流长等待的累计上限（毫秒）；0 或不传 = 不设上限，一直等待并重试，直到成功或调用方中止。
   * 仅统计真正处于冷却等待中的时间，不包含请求执行时间。
   */
  rateLimitMaxWaitMs?: number;
  /** 进入限流冷却等待时回调（同一段等待只回调一次；恢复时回调 onRateLimitResumed）。 */
  onRateLimitWait?: (notice: RateLimitWaitEvent) => void;
  onRateLimitResumed?: (notice: RateLimitResumeEvent) => void;
}

export interface RateLimitWaitEvent {
  providerKey: string;
  reason: RateLimitWaitReason;
  /** 进入等待时预计的等待时长（毫秒）；冷却可能被其他并发请求延长。 */
  waitMs: number;
  /** 进入等待时预计的恢复时间戳。 */
  resumeAt: number;
  /** 已发出的请求尝试序号（从 0 开始）。 */
  attempt: number;
}

export interface RateLimitResumeEvent {
  providerKey: string;
  attempt: number;
  /** 本次实际等待了多久（毫秒）。 */
  waitedMs: number;
}

export interface LLMResult {
  content: string;
  tool_calls?: any[];
  reasoning_content?: string;
  usage?: LLMUsage;
  /** 模型结束原因：length 表示达到输出上限被截断；stop / tool_calls 等为正常结束。 */
  finish_reason?: string;
}

type CompatMessage = ConversationMessage & { reasoning_content?: string; name?: string };

/** 一次请求尝试的上下文：内部超时/调用方中止合并后的 signal，以及流空闲计时器控制。 */
interface LLMAttemptContext {
  signal: AbortSignal;
  /**
   * 收到响应头时调用：把超时切换为“流空闲超时”并开始计时；
   * 之后仅在收到真实 SSE data 且产出有效增量（正文/思考/工具参数/用量/结束原因）时重臂；
   * keepalive、注释、空行一律不重臂。
   */
  armIdle: () => void;
  /** 标记已向调用方 callbacks 输出过内容：此后失败不再自动重试。 */
  markOutput: () => void;
}

/** 包装流式回调：任何向外的 chunk / reasoning 输出都会先标记 emitted，防止重试重复输出。 */
function markOutputCallbacks(cb: LLMStreamCallbacks | undefined, mark: () => void): LLMStreamCallbacks | undefined {
  if (!cb) return undefined;
  return {
    onChunk: cb.onChunk ? (chunk: string) => { if (chunk) mark(); cb.onChunk!(chunk); } : undefined,
    onReasoning: cb.onReasoning ? (chunk: string) => { if (chunk) mark(); cb.onReasoning!(chunk); } : undefined,
    onUsage: cb.onUsage ? (usage: LLMUsage) => cb.onUsage!(usage) : undefined,
  };
}

function providerName(provider: string): string {
  switch (provider) {
    case 'deepseek': return 'DeepSeek';
    case 'opencode-go': return 'OpenCode Go';
    case 'openai': return 'OpenAI';
    case 'anthropic': return 'Anthropic Claude';
    case 'google':
    case 'gemini': return 'Google Gemini';
    case 'ollama': return 'Ollama';
    case 'azure':
    case 'azure-openai': return 'Azure OpenAI';
    case 'openrouter': return 'OpenRouter';
    case 'alibaba-cn':
    case 'dashscope': return '阿里云百炼';
    case 'siliconflow-cn':
    case 'siliconflow': return '硅基流动';
    case 'moonshotai-cn':
    case 'moonshot': return 'Kimi / Moonshot';
    case 'zhipuai':
    case 'zhipu': return '智谱 GLM';
    case 'minimax': return 'MiniMax';
    case 'volcengine': return '火山方舟';
    default: return provider || '模型服务';
  }
}

/** 兼容旧导出：把配置里的 Base URL 归一化为 Chat Completions / Ollama 完整地址。 */
export function resolveChatUrl(provider: string, baseUrl?: string | null): string {
  let root = (baseUrl || '').trim();
  if (!root) {
    if (provider === 'opencode-go') return 'https://opencode.ai/inference/go/openai/v1/chat/completions';
    if (provider === 'openai') return 'https://api.openai.com/v1/chat/completions';
    if (provider === 'ollama') return 'http://localhost:11434/api/chat';
    return 'https://api.deepseek.com/v1/chat/completions';
  }
  root = root.replace(/\/+$/, '');
  if (provider === 'ollama') {
    if (/\/api\/chat$/i.test(root)) return root;
    return `${root}/api/chat`;
  }
  if (/\/chat\/completions$/i.test(root)) return root;
  return `${root}/chat/completions`;
}

function extractErrorDetail(error: any): string {
  if (!error) return 'Unknown error';
  if (error.name === 'AbortError') return 'Request aborted';
  if (error.code === 'ECONNABORTED') return 'Request timeout';
  const cause = error.cause;
  const causeCode = cause?.code || cause?.errno;
  const message = error.message || String(error);
  if (causeCode && !message.includes(String(causeCode))) return `${message} (${causeCode})`;
  return message;
}

function errorFromBody(status: number, bodyText: string): string {
  try {
    const data = JSON.parse(bodyText);
    const err = data?.error;
    const msg = typeof err === 'string' ? err : err?.message || data?.message || data?.detail || bodyText;
    return `HTTP ${status}: ${typeof msg === 'string' ? msg : JSON.stringify(msg)}`;
  } catch {
    const snippet = bodyText.trim().slice(0, 500);
    return `HTTP ${status}${snippet ? `: ${snippet}` : ''}`;
  }
}

function pickDeltaText(value: any): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    return value
      .map((part) => (typeof part === 'string' ? part : typeof part?.text === 'string' ? part.text : ''))
      .join('');
  }
  return '';
}

/** 解析 data:image/...;base64,... 为协议所需的裸 base64 与 MIME；非法/远程 URL 返回 null。 */
function parseImageDataUrl(url: string): { mimeType: string; data: string } | null {
  if (typeof url !== 'string') return null;
  const match = /^data:(image\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/.exec(url);
  if (!match) return null;
  const data = match[2].replace(/\s+/g, '');
  if (!data) return null;
  return { mimeType: match[1].toLowerCase(), data };
}

export function contentTextOnly(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return content == null ? '' : String(content);
  return content
    .map((p: any) => (p?.type === 'text' ? String(p.text ?? '') : ''))
    .filter(Boolean)
    .join('\n');
}

/** OpenAI 兼容 content：普通消息保持字符串；仅 user 的图文内容转成 content parts。 */
export function openAIContent(content: unknown, role: string): any {
  if (!Array.isArray(content)) return content == null ? '' : content;
  if (role !== 'user') return contentTextOnly(content);
  const parts: any[] = [];
  for (const p of content as any[]) {
    if (p?.type === 'text') {
      if (p.text) parts.push({ type: 'text', text: String(p.text) });
    } else if (p?.type === 'image_url' && p.image_url?.url) {
      const url = String(p.image_url.url);
      if (parseImageDataUrl(url) || /^https?:\/\//i.test(url)) {
        parts.push({ type: 'image_url', image_url: { url, detail: 'auto' } });
      }
    }
  }
  return parts.length ? parts : '';
}

/** Anthropic user blocks：图片必须走 base64 source（data URL 解析成 media_type + data）。 */
export function anthropicUserBlocks(content: unknown): any[] {
  if (!Array.isArray(content)) {
    const text = typeof content === 'string' ? content : contentTextOnly(content);
    return text ? [{ type: 'text', text }] : [];
  }
  const blocks: any[] = [];
  for (const p of content as any[]) {
    if (p?.type === 'text' && p.text) {
      blocks.push({ type: 'text', text: String(p.text) });
    } else if (p?.type === 'image_url' && p.image_url?.url) {
      const url = String(p.image_url.url);
      const parsed = parseImageDataUrl(url);
      if (parsed) {
        blocks.push({ type: 'image', source: { type: 'base64', media_type: parsed.mimeType, data: parsed.data } });
      } else if (/^https?:\/\//i.test(url)) {
        blocks.push({ type: 'image', source: { type: 'url', url } });
      }
    }
  }
  return blocks;
}

/** Gemini 的 parts：图片是 inlineData {mimeType, data}，不是 OpenAI 的 image_url。 */
export function geminiContentParts(content: unknown): any[] {
  if (!Array.isArray(content)) {
    const text = typeof content === 'string' ? content : contentTextOnly(content);
    return text ? [{ text }] : [];
  }
  const parts: any[] = [];
  for (const p of content as any[]) {
    if (p?.type === 'text' && p.text) parts.push({ text: String(p.text) });
    else if (p?.type === 'image_url' && p.image_url?.url) {
      const parsed = parseImageDataUrl(String(p.image_url.url));
      if (parsed) parts.push({ inlineData: { mimeType: parsed.mimeType, data: parsed.data } });
    }
  }
  return parts;
}

/** Ollama /api/chat：content 是文字字符串，图片放同级 images 数组且不带 data: 前缀。 */
export function ollamaImages(content: unknown): string[] {
  if (!Array.isArray(content)) return [];
  const images: string[] = [];
  for (const p of content as any[]) {
    if (p?.type === 'image_url' && p.image_url?.url) {
      const parsed = parseImageDataUrl(String(p.image_url.url));
      if (parsed) images.push(parsed.data);
    }
  }
  return images;
}

function parseArgs(raw: unknown): Record<string, any> {
  if (raw && typeof raw === 'object') return raw as Record<string, any>;
  if (typeof raw !== 'string' || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : { value: parsed };
  } catch {
    return { _raw: raw };
  }
}

function compactToolCalls(raw: any[] | undefined): any[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  return raw.map((tc, idx) => ({
    id: tc.id || `call_${Date.now()}_${idx}`,
    type: tc.type || 'function',
    function: {
      name: tc.function?.name || '',
      arguments: typeof tc.function?.arguments === 'string' ? tc.function.arguments : JSON.stringify(tc.function?.arguments ?? {}),
    },
  }));
}

function compactAnthropicUsage(input: any, output: any): LLMUsage | undefined {
  if (!input && !output) return undefined;
  const cacheRead = Number(input?.cache_read_input_tokens || 0);
  const cacheWrite = Number(input?.cache_creation_input_tokens || 0);
  const fresh = Number(input?.input_tokens || 0);
  const prompt = fresh + cacheRead + cacheWrite;
  const completion = Number(output?.output_tokens ?? input?.output_tokens ?? 0);
  if (!prompt && !completion && !cacheRead) return undefined;
  return {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: prompt + completion,
    cache_read_input_tokens: cacheRead,
    cache_creation_input_tokens: cacheWrite,
    prompt_cache_hit_tokens: cacheRead,
  };
}

function compactGeminiUsage(meta: any): LLMUsage | undefined {
  if (!meta) return undefined;
  const prompt = Number(meta.promptTokenCount || 0);
  const thoughts = Number(meta.thoughtsTokenCount || 0);
  const completion = Number(meta.candidatesTokenCount || 0) + thoughts;
  if (!prompt && !completion) return undefined;
  const cached = Number(meta.cachedContentTokenCount || 0);
  return {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: Number(meta.totalTokenCount || prompt + completion),
    ...(cached ? { prompt_cache_hit_tokens: cached } : {}),
    ...(thoughts ? { completion_tokens_details: { reasoning_tokens: thoughts } } : {}),
  };
}

function protocolOf(cfg: LLMConfig): LLMProtocol {
  if (cfg.protocol) return cfg.protocol;
  const p = String(cfg.provider || '');
  if (p === 'anthropic') return 'anthropic';
  if (p === 'google' || p === 'gemini') return 'gemini';
  if (p === 'ollama') return 'ollama';
  return 'openai';
}

/** OpenAI 兼容 Chat Completions 的 JSON 提取（非流式 / 被网关忽略 stream 时共用）。 */
function parseOpenAIJson(data: any): LLMResult {
  const choice = data?.choices?.[0];
  const msg = choice?.message || {};
  const reasoning = pickDeltaText(msg.reasoning_content ?? msg.reasoning);
  const content = typeof msg.content === 'string' ? msg.content : pickDeltaText(msg.content);
  return {
    content,
    tool_calls: msg.tool_calls?.length ? msg.tool_calls : undefined,
    ...(reasoning ? { reasoning_content: reasoning } : {}),
    ...(data?.usage ? { usage: data.usage } : {}),
    ...(typeof choice?.finish_reason === 'string' && choice.finish_reason ? { finish_reason: choice.finish_reason } : {}),
  };
}

/**
 * LLM 服务：原生 fetch 实现四种协议 —— OpenAI 兼容 Chat Completions、Anthropic Messages、
 * Google Gemini generateContent、Ollama。统一输出 content / tool_calls / reasoning / usage，
 * 支持流式（SSE）、工具调用增量合并与 AbortSignal。所有协议差异收敛在此文件。
 */
export class LLMService {
  private config!: LLMConfig;
  /** 未显式传入 sessionId 时的兜底会话头：同一实例内保持稳定。 */
  private readonly fallbackSessionId = `ses_starup_${randomUUID().replace(/-/g, '')}`;

  constructor(config: LLMConfig) {
    this.updateConfig(config);
  }

  updateConfig(config: Partial<LLMConfig>): void {
    this.config = { ...(this.config || ({} as LLMConfig)), ...config };
  }

  /** 发送对话请求（非流式） */
  async chat(messages: ConversationMessage[], tools?: any[], options?: LLMRequestOptions): Promise<LLMResult> {
    const protocol = protocolOf(this.config);
    if (protocol === 'anthropic') return this.callAnthropic(messages, tools, options, undefined);
    if (protocol === 'gemini') return this.callGemini(messages, tools, options, undefined);
    if (protocol === 'ollama') return this.callOllama(messages, tools, options, undefined);
    return this.fetchOpenAICompatible(messages, tools, options, undefined);
  }

  /** 发送对话请求（SSE 流式）；无流式响应体时自动回退到完整 JSON。 */
  async chatStream(messages: ConversationMessage[], tools?: any[], callbacks?: LLMStreamCallbacks, options?: LLMRequestOptions): Promise<LLMResult> {
    const protocol = protocolOf(this.config);
    if (protocol === 'anthropic') return this.callAnthropic(messages, tools, options, callbacks || {});
    if (protocol === 'gemini') return this.callGemini(messages, tools, options, callbacks || {});
    if (protocol === 'ollama') return this.callOllama(messages, tools, options, callbacks || {});
    return this.fetchOpenAICompatible(messages, tools, options, callbacks);
  }

  // ---------------------------------------------------------------------------
  // OpenAI 兼容协议
  // ---------------------------------------------------------------------------
  /**
   * 统一请求韧性：超时 + 重试 + 退避。attempt 内部使用 ctx.signal 发起 fetch / 读取流；
   * 每次重试都会重新调用 attempt（因此 fetch、body reader、decoder 都必须是 attempt 内的新对象）。
   *
   * 429 限流不走普通重试预算：进入供应商级冷却队列长期等待，可被另外的并发请求延长冷却，
   * 但不会因为“重试次数用完”而让对话 / 任务失败。只有用户中止、累计等待超上限或永久性额度错误才结束。
   */
  private async withRequestPolicy<T>(
    label: string,
    options: LLMRequestOptions | undefined,
    attempt: (ctx: LLMAttemptContext) => Promise<T>
  ): Promise<T> {
    const policy = resolveLLMRequestPolicy(options);
    const callerSignal = options?.signal;
    const rateLimitKey =
      options?.rateLimitKey || this.config.rateLimitKey || `${this.config.provider}|${this.config.baseUrl || ''}|${this.config.model || ''}`;
    const rateLimitMaxWaitMs =
      options?.rateLimitMaxWaitMs !== undefined && Number.isFinite(options.rateLimitMaxWaitMs) && options.rateLimitMaxWaitMs > 0
        ? Math.floor(options.rateLimitMaxWaitMs)
        : 0;
    let emitted = false;
    /** 常规可重试错误（5xx / 网络 / 超时）已使用的重试次数；429 限流不占用该预算。 */
    let retryCount = 0;
    let attemptOrdinal = 0;
    /** 已经因限流冷却实际等待的总时长（毫秒）。 */
    let rateLimitWaitedMs = 0;
    for (;;) {
      if (callerSignal?.aborted) throw abortError(callerSignal);
      let pendingWait: RateLimitWaitEvent | null = null;
      let waitStartedAt = 0;
      const releaseSlot = await acquireRateLimitSlot(rateLimitKey, callerSignal, (notice) => {
        if (pendingWait) return;
        pendingWait = {
          providerKey: notice.providerKey,
          reason: notice.reason,
          waitMs: notice.waitMs,
          resumeAt: notice.resumeAt,
          attempt: attemptOrdinal,
        };
        waitStartedAt = Date.now();
        options?.onRateLimitWait?.({ ...pendingWait });
      });
      if (pendingWait) {
        const waitedMs = Math.max(0, Date.now() - waitStartedAt);
        rateLimitWaitedMs += waitedMs;
        options?.onRateLimitResumed?.({ providerKey: rateLimitKey, attempt: attemptOrdinal, waitedMs });
      }
      const ctrl = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      let timedOut = false;
      let timeoutMessage = '';
      let timeoutMs = policy.requestTimeoutMs;
      const arm = (ms: number, kind: 'request' | 'stream') => {
        timeoutMs = ms;
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => {
          timedOut = true;
          timeoutMessage =
            kind === 'stream'
              ? `${label} Stream API timeout: 流式响应超过 ${ms}ms 未收到新数据`
              : `${label} API timeout: 请求超过 ${ms}ms 未收到响应`;
          ctrl.abort();
        }, Math.max(1, ms));
        (timer as any).unref?.();
      };
      const onCallerAbort = () => ctrl.abort();
      if (callerSignal) callerSignal.addEventListener('abort', onCallerAbort, { once: true });
      arm(policy.requestTimeoutMs, 'request');
      const ctx: LLMAttemptContext = {
        signal: ctrl.signal,
        armIdle: () => arm(policy.streamIdleTimeoutMs, 'stream'),
        markOutput: () => { emitted = true; },
      };
      let failure: LLMRequestError | null = null;
      let succeeded = false;
      let result: T | undefined;
      try {
        result = await attempt(ctx);
        succeeded = true;
      } catch (raw: any) {
        if (callerSignal?.aborted) throw isAbortLike(raw) ? abortError(callerSignal) : raw;
        if (timedOut) {
          failure = new LLMRequestError(timeoutMessage || `${label} API timeout: ${timeoutMs}ms`, { retryable: true });
        } else if (isAbortLike(raw)) {
          // 非本策略发起的 AbortError（例如上层取消）：不重试，保持原样。
          throw raw;
        } else if (raw instanceof LLMRequestError) {
          failure = raw;
        } else {
          failure = new LLMRequestError(`${label} API error: ${extractErrorDetail(raw)}`, {
            retryable: isTransientNetworkError(raw),
            cause: raw,
          });
        }
      } finally {
        releaseSlot();
        if (timer) clearTimeout(timer);
        if (callerSignal) callerSignal.removeEventListener('abort', onCallerAbort);
      }
      if (succeeded) {
        noteRateLimitSuccess(rateLimitKey);
        return result as T;
      }
      if (!failure) throw new LLMRequestError(`${label} API error: unknown failure`);
      // ---- 429 限流：长等待通道，不计入 maxRetries ----
      if (failure.status === 429 && !emitted) {
        if (isPermanentRateLimitError(failure)) {
          const permanent = new LLMRequestError(`${failure.message}（账户额度不足或计费受限，不自动重试）`, {
            retryable: false,
            status: failure.status,
          });
          logger.error('LLMService', permanent.message);
          throw permanent;
        }
        if (rateLimitMaxWaitMs > 0 && rateLimitWaitedMs >= rateLimitMaxWaitMs) {
          const exhausted = new LLMRequestError(
            `${failure.message}（限流累计等待已达上限 ${Math.round(rateLimitMaxWaitMs / 1000)}s，停止本轮）`,
            { retryable: false, status: failure.status }
          );
          logger.error('LLMService', exhausted.message);
          throw exhausted;
        }
        const delay = noteRateLimit(rateLimitKey, failure instanceof LLMHttpError ? failure.retryAfterMs : undefined);
        logger.warn(
          'LLMService',
          `${label} 触发限流（429），已进入长等待：约 ${Math.max(1, Math.ceil(delay / 1000))}s 后自动重试（第 ${attemptOrdinal + 1} 次；可随时中止，不计入常规重试上限）`
        );
        attemptOrdinal += 1;
        continue;
      }
      const canRetry = failure.retryable && retryCount < policy.maxRetries && !emitted;
      if (!canRetry) {
        let finalError = failure;
        if (failure.retryable && emitted) {
          finalError = new LLMRequestError(`${failure.message}（流式响应已输出部分内容，为避免重复输出不自动重试）`, {
            retryable: false,
            status: failure.status,
          });
        }
        logger.error('LLMService', finalError.message);
        throw finalError;
      }
      retryCount += 1;
      attemptOrdinal += 1;
      const delay = retryDelayMs(retryCount - 1, policy, failure instanceof LLMHttpError ? failure.retryAfterMs : undefined);
      logger.warn(
        'LLMService',
        `${label} 请求失败，将在 ${delay}ms 后进行第 ${retryCount}/${policy.maxRetries} 次重试：${failure.message}`
      );
      await sleepAbortable(delay, callerSignal);
    }
  }

  /** 发起一次 POST：转换网络错误、重置空闲计时，非 2xx 统一抛 LLMHttpError。 */
  private async postLLM(
    url: string,
    headers: Record<string, string>,
    payload: unknown,
    label: string,
    ctx: LLMAttemptContext
  ): Promise<Response> {
    let response: Response;
    try {
      response = await fetch(url, { method: 'POST', headers, body: JSON.stringify(payload), signal: ctx.signal });
    } catch (error: any) {
      if (ctx.signal.aborted || isAbortLike(error)) throw error;
      throw new LLMRequestError(`${label} API error: ${extractErrorDetail(error)}`, {
        retryable: isTransientNetworkError(error),
        cause: error,
      });
    }
    ctx.armIdle();
    if (!response.ok) {
      const bodyText = await response.text().catch(() => '');
      throw new LLMHttpError(`${label} API error: ${errorFromBody(response.status, bodyText)}`, {
        status: response.status,
        retryAfterMs: parseRetryAfter(response.headers.get('retry-after')),
      });
    }
    return response;
  }

  /** 非流式响应 JSON 解析：中止原样抛出，其余包装为 LLMRequestError。 */
  private async readLLMJson(response: Response, label: string, ctx: LLMAttemptContext): Promise<any> {
    try {
      return await response.json();
    } catch (error: any) {
      if (ctx.signal.aborted || isAbortLike(error)) throw error;
      throw new LLMRequestError(`${label} API error: 响应不是合法 JSON（${extractErrorDetail(error)}）`, {
        retryable: isTransientNetworkError(error),
        cause: error,
      });
    }
  }

  private buildPayload(
    messages: ConversationMessage[],
    tools?: any[],
    options?: LLMRequestOptions
  ): { payload: Record<string, any>; applied: string[] } {
    const cfg = this.config;
    const payload: Record<string, any> = {
      model: cfg.model,
      messages: (messages as CompatMessage[]).map((m) => {
        const out: Record<string, any> = { role: m.role, content: openAIContent(m.content, m.role) };
        if (m.tool_calls && m.tool_calls.length > 0) {
          out.tool_calls = m.tool_calls.map((tc: any) => ({
            id: tc.id,
            type: tc.type || 'function',
            function: { name: tc.function?.name, arguments: tc.function?.arguments ?? '' },
          }));
        }
        if (m.tool_call_id) out.tool_call_id = m.tool_call_id;
        if (m.name) out.name = m.name;
        if (m.role === 'assistant' && m.reasoning_content) out.reasoning_content = m.reasoning_content;
        // DeepSeek 等思考模型在工具调用轮次后要求 assistant.content 至少为空串，保留现状
        return out;
      }),
      temperature: options?.temperature !== undefined ? options.temperature : cfg.temperature ?? 0.7,
      max_tokens: options?.maxTokens ?? cfg.maxTokens ?? 4096,
    };
    if (tools && tools.length > 0) payload.tools = tools;
    let applied: string[] = [];
    const effort = normalizeThinkingEffort(options?.reasoningEffort);
    if (effort !== 'auto') {
      applied = applyOpenAIReasoning(payload, { provider: cfg.provider, model: cfg.model, baseUrl: cfg.baseUrl }, effort);
    } else if (options?.thinking) {
      payload.thinking = { type: 'enabled' };
      applied = ['thinking'];
    }
    return { payload, applied };
  }

  private async fetchOpenAICompatible(
    messages: ConversationMessage[],
    tools: any[] | undefined,
    options: LLMRequestOptions | undefined,
    callbacks: LLMStreamCallbacks | undefined
  ): Promise<LLMResult> {
    const cfg = this.config;
    const label = providerName(cfg.provider);
    const stream = !!callbacks;
    const url = resolveChatUrl(cfg.provider, cfg.baseUrl);
    const { payload, applied } = this.buildPayload(messages, tools, options);
    const optionalFields = new Set(applied);
    if (stream) payload.stream = true;
    if (cfg.provider === 'openrouter') payload.usage = { include: true };
    if (
      stream &&
      (cfg.provider === 'openai' ||
        cfg.provider === 'deepseek' ||
        /api\.openai\.com|api\.deepseek\.com/i.test(cfg.baseUrl || ''))
    ) {
      // OpenAI / DeepSeek 流式默认不带 usage，显式要求在最后一个 chunk 返回真实 token 用量。
      payload.stream_options = { include_usage: true };
      optionalFields.add('stream_options');
    }
    if (cfg.provider === 'openai' && /^o\d|^gpt-5/i.test(cfg.model) && payload.max_tokens) {
      // 新推理模型使用 max_completion_tokens
      payload.max_completion_tokens = payload.max_tokens;
      delete payload.max_tokens;
    }
    return this.withRequestPolicy<LLMResult>(label, options, async (ctx) => {
      const outCallbacks = markOutputCallbacks(callbacks, ctx.markOutput);
      let response: Response;
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        Accept: stream ? 'text/event-stream' : 'application/json',
        'User-Agent': 'StarUp/3.0.0',
      };
      if (cfg.apiKey) {
        if (cfg.provider === 'azure' || cfg.provider === 'azure-openai' || cfg.provider === 'azure-ai-foundry') headers['api-key'] = cfg.apiKey;
        else headers.Authorization = `Bearer ${cfg.apiKey}`;
      }
      // OpenCode Go：要求客户端自报身份，并为每个会话发送稳定的路由/缓存头。
      if (cfg.provider === 'opencode-go') headers['x-opencode-session'] = cfg.sessionId || this.fallbackSessionId;
      if (cfg.provider === 'openrouter') {
        headers['HTTP-Referer'] = 'https://starup.local';
        headers['X-Title'] = 'StarUp';
      }
      // 思考强度 / 流式用量属于可选能力：部分严格校验的兼容网关会以 400 拒绝未知字段，
      // 此时去掉这些可选字段重试一次，保证不因“可选项”让整次对话失败。
      for (let attempt = 0; ; attempt++) {
        try {
          response = await fetch(url, { method: 'POST', headers, body: JSON.stringify(payload), signal: ctx.signal });
        } catch (error: any) {
          if (ctx.signal.aborted || isAbortLike(error)) throw error;
          throw new LLMRequestError(`${label} API error: ${extractErrorDetail(error)}`, {
            retryable: isTransientNetworkError(error),
            cause: error,
          });
        }
        // 已收到响应头：切换为流空闲超时（读取响应体/流期间每读一次都会重新计时）。
        ctx.armIdle();
        if (response.ok) break;
        const bodyText = await response.text().catch(() => '');
        if (response.status === 400 && attempt === 0 && optionalFields.size > 0) {
          const droppable = [...optionalFields].filter((key) => key in payload);
          if (droppable.length > 0) {
            for (const key of droppable) delete payload[key];
            continue;
          }
        }
        throw new LLMHttpError(`${label} API error: ${errorFromBody(response.status, bodyText)}`, {
          status: response.status,
          retryAfterMs: parseRetryAfter(response.headers.get('retry-after')),
        });
      }

      if (!stream) {
        let data: any;
        try {
          data = await response.json();
        } catch (error: any) {
          if (ctx.signal.aborted || isAbortLike(error)) throw error;
          throw new LLMRequestError(`${label} API error: 响应不是合法 JSON（${extractErrorDetail(error)}）`, {
            retryable: isTransientNetworkError(error),
            cause: error,
          });
        }
        return parseOpenAIJson(data);
      }

      const contentType = response.headers.get('content-type') || '';
      if (contentType.includes('application/json') && !contentType.includes('event-stream')) {
        let data: any;
        try {
          data = await response.json();
        } catch (error: any) {
          if (ctx.signal.aborted || isAbortLike(error)) throw error;
          throw new LLMRequestError(`${label} Stream API error: ${extractErrorDetail(error)}`, {
            retryable: isTransientNetworkError(error),
            cause: error,
          });
        }
        const parsed = parseOpenAIJson(data);
        if (parsed.reasoning_content) outCallbacks?.onReasoning?.(parsed.reasoning_content);
        if (parsed.content) outCallbacks?.onChunk?.(parsed.content);
        if (parsed.usage) outCallbacks?.onUsage?.(parsed.usage);
        return parsed;
      }
      return this.readOpenAISSE(response, label, outCallbacks!, ctx);
    });
  }

  private async readOpenAISSE(response: Response, label: string, callbacks: LLMStreamCallbacks, ctx: LLMAttemptContext): Promise<LLMResult> {
    if (!response.body) throw new LLMRequestError(`${label} Stream API error: 响应没有可读的流`, { retryable: false });
    const reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buffer = '';
    let content = '';
    let reasoning = '';
    let usage: LLMUsage | undefined;
    let finishReason = '';
    const toolCalls: any[] = [];
    /** 每个工具调用索引一个重复退化守卫（只保留尾部窗口，按增量检测）。 */
    const argGuards = new Map<number, StreamDegenerationGuard>();

    type SseApplyOutcome = { done: boolean; effective: boolean };
    const applyData = (dataText: string): SseApplyOutcome => {
      const none: SseApplyOutcome = { done: false, effective: false };
      const trimmed = dataText.trim();
      if (!trimmed) return none;
      if (trimmed === '[DONE]') return { done: true, effective: false };
      let data: any;
      try { data = JSON.parse(trimmed); } catch { return none; }
      if (data?.error) {
        const err = data.error;
        const errMessage = typeof err === 'string' ? err : err.message || JSON.stringify(err);
        const rateLimitStatus = streamErrorRateLimitStatus(err) ?? streamErrorRateLimitStatus(errMessage);
        throw new LLMRequestError(`${label} Stream API error: ${errMessage}`, {
          retryable: !!rateLimitStatus,
          ...(rateLimitStatus ? { status: rateLimitStatus } : {}),
        });
      }
      // 只要解析出真实增量（正文/思考/工具参数/用量/结束原因）就返回 effective=true，供空闲计时器重臂。
      let effective = false;
      // 部分 OpenAI 兼容服务把 usage 放在顶层；也兼容 Responses 风格 response.completed 事件
      const usageObj = data?.usage || data?.response?.usage;
      if (usageObj) {
        usage = usageObj;
        callbacks.onUsage?.(usageObj);
        effective = true;
      }
      const choice = data?.choices?.[0];
      const delta = choice?.delta ?? choice?.message;
      if (choice && typeof choice.finish_reason === 'string' && choice.finish_reason) {
        finishReason = choice.finish_reason;
        effective = true;
      }
      if (delta) {
        const piece = pickDeltaText(delta.content);
        if (piece) { content += piece; callbacks.onChunk?.(piece); effective = true; }
        const reasonPiece = pickDeltaText(delta.reasoning_content ?? delta.reasoning);
        if (reasonPiece) { reasoning += reasonPiece; callbacks.onReasoning?.(reasonPiece); effective = true; }
        if (Array.isArray(delta.tool_calls)) {
          for (const part of delta.tool_calls) {
            const index = typeof part.index === 'number' ? part.index : toolCalls.length;
            const existing = toolCalls[index] || (toolCalls[index] = { id: '', type: 'function', function: { name: '', arguments: '' } });
            if (part.id) existing.id = part.id;
            if (part.type) existing.type = part.type;
            if (part.function) {
              if (part.function.name) {
                if (!existing.function.name) existing.function.name = part.function.name;
                else if (!existing.function.name.endsWith(part.function.name)) existing.function.name += part.function.name;
                effective = true;
              }
              if (part.function.arguments) {
                existing.function.arguments += part.function.arguments;
                effective = true;
                // 工具参数重复退化检测：命中即中止（不可重试），避免把退化内容当正常参数执行。
                let guard = argGuards.get(index);
                if (!guard) {
                  guard = new StreamDegenerationGuard();
                  argGuards.set(index, guard);
                }
                const hit = guard.append(part.function.arguments);
                if (hit) throw new LLMRequestError(formatToolArgumentDegenerationError(label, hit), { retryable: false });
              }
            }
          }
        }
      }
      return { done: false, effective };
    };

    try {
      let done = false;
      while (!done) {
        // 不在每次 reader.read() 前重臂：只有真实 data 产出有效增量才重臂，
        // 避免供应商只发 keepalive / 注释 / 空行时把空闲超时无限续命。
        const { value, done: streamDone } = await reader.read();
        if (streamDone) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() ?? '';
        for (const rawLine of lines) {
          const cls = classifySseLine(rawLine);
          if (cls.kind !== 'data' || !cls.data) continue;
          const outcome = applyData(cls.data);
          if (outcome.effective) ctx.armIdle();
          if (outcome.done) { done = true; break; }
        }
      }
      if (!done) {
        buffer += decoder.decode();
        for (const rawLine of buffer.split(/\r?\n/)) {
          const cls = classifySseLine(rawLine);
          if (cls.kind !== 'data' || !cls.data) continue;
          if (applyData(cls.data).done) break;
        }
      }
      // 流结束时补检：退化刚好在结束时才攒够窗口时也要报错。
      for (const guard of argGuards.values()) {
        const hit = guard.finish();
        if (hit) throw new LLMRequestError(formatToolArgumentDegenerationError(label, hit), { retryable: false });
      }
      if (done) { try { await reader.cancel(); } catch { /* ignore */ } }
    } catch (error: any) {
      try { await reader.cancel(); } catch { /* ignore */ }
      if (ctx.signal.aborted || isAbortLike(error)) throw error;
      if (error instanceof LLMRequestError) throw error;
      if (String(error?.message || '').startsWith(`${label} Stream API error`)) {
        throw new LLMRequestError(String(error.message), { retryable: false, cause: error });
      }
      const detail = extractErrorDetail(error);
      throw new LLMRequestError(`${label} Stream API error: ${detail}`, {
        retryable: isTransientNetworkError(error),
        cause: error,
      });
    }

    return {
      content,
      tool_calls: compactToolCalls(toolCalls.filter(Boolean)),
      ...(reasoning ? { reasoning_content: reasoning } : {}),
      ...(usage ? { usage } : {}),
      ...(finishReason ? { finish_reason: finishReason } : {}),
    };
  }

  // ---------------------------------------------------------------------------
  // Anthropic Messages API
  // ---------------------------------------------------------------------------
  private anthropicUrl(): string {
    const root = (this.config.baseUrl || 'https://api.anthropic.com').trim().replace(/\/+$/, '');
    const base = /\/v1$/i.test(root) ? root : `${root}/v1`;
    return `${base.replace(/\/messages$/i, '')}/messages`;
  }

  private buildAnthropicPayload(messages: ConversationMessage[], tools: any[] | undefined, options: LLMRequestOptions | undefined, stream: boolean): Record<string, any> {
    const cfg = this.config;
    const maxTokens = options?.maxTokens ?? cfg.maxTokens ?? 4096;
    const systemParts: string[] = [];
    const out: any[] = [];
    const pushMessage = (role: 'user' | 'assistant', blocks: any[]) => {
      if (!blocks.length) return;
      const last = out[out.length - 1];
      if (last && last.role === role) {
        // Anthropic 要求 user/assistant 交替：相邻同角色合并
        if (typeof last.content === 'string' && blocks.every((b) => b.type === 'text')) {
          last.content = [last.content, ...blocks.map((b) => b.text)].filter(Boolean).join('\n\n');
        } else if (Array.isArray(last.content)) {
          last.content.push(...blocks);
        } else {
          last.content = [{ type: 'text', text: last.content }, ...blocks];
        }
        return;
      }
      if (blocks.every((b) => b.type === 'text')) out.push({ role, content: blocks.map((b) => b.text).join('\n\n') });
      else out.push({ role, content: blocks });
    };
    for (const raw of messages as CompatMessage[]) {
      if (raw.role === 'system') {
        const text = typeof raw.content === 'string' ? raw.content : pickDeltaText(raw.content);
        if (text) systemParts.push(text);
        continue;
      }
      if (raw.role === 'tool') {
        pushMessage('user', [{ type: 'tool_result', tool_use_id: raw.tool_call_id || '', content: typeof raw.content === 'string' ? raw.content : JSON.stringify(raw.content ?? '') }]);
        continue;
      }
      if (raw.role === 'assistant') {
        const blocks: any[] = [];
        if (raw.content) blocks.push({ type: 'text', text: typeof raw.content === 'string' ? raw.content : pickDeltaText(raw.content) });
        for (const tc of raw.tool_calls || []) {
          blocks.push({ type: 'tool_use', id: tc.id || `call_${randomUUID().slice(0, 8)}`, name: tc.function?.name || '', input: parseArgs(tc.function?.arguments) });
        }
        pushMessage('assistant', blocks.length ? blocks : [{ type: 'text', text: '（继续）' }]);
        continue;
      }
      const blocks = anthropicUserBlocks(raw.content);
      pushMessage('user', blocks.length ? blocks : [{ type: 'text', text: '（空消息）' }]);
    }
    // Anthropic 协议约束：messages 必须非空、首条必须是 user、不能以 assistant 收尾（会被当作预填，开启 thinking 时直接 400）。
    // system 角色消息会被提升进 system 字段，可能把 out 变成空/以 assistant 开头/以 assistant 结尾——这里统一用中立占位补齐，
    // 占位不是用户发言，只是协议所需的 user 轮次。
    if (!out.length) out.push({ role: 'user', content: '（请按系统提示继续）' });
    else if (out[0].role !== 'user') out.unshift({ role: 'user', content: '（请按系统提示继续）' });
    if (out[out.length - 1].role !== 'user') out.push({ role: 'user', content: '（请按系统提示继续）' });
    const payload: Record<string, any> = { model: cfg.model, max_tokens: maxTokens, messages: out };
    if (systemParts.length) payload.system = systemParts.join('\n\n');
    if (options?.temperature !== undefined || cfg.temperature !== undefined) payload.temperature = options?.temperature ?? cfg.temperature;
    if (tools && tools.length > 0) {
      payload.tools = tools.filter((t) => t?.function?.name).map((t) => ({
        name: t.function.name,
        description: t.function.description || '',
        input_schema: t.function.parameters || { type: 'object', properties: {} },
      }));
    }
    if (stream) payload.stream = true;
    const effort = normalizeThinkingEffort(options?.reasoningEffort);
    if (effort !== 'auto') applyAnthropicThinking(payload, effort);
    return payload;
  }

  private async callAnthropic(messages: ConversationMessage[], tools: any[] | undefined, options: LLMRequestOptions | undefined, callbacks: LLMStreamCallbacks | undefined): Promise<LLMResult> {
    const cfg = this.config;
    const label = providerName(cfg.provider);
    const stream = !!callbacks;
    const url = this.anthropicUrl();
    const payload = this.buildAnthropicPayload(messages, tools, options, stream);
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: stream ? 'text/event-stream' : 'application/json',
      'anthropic-version': '2023-06-01',
      'user-agent': 'StarUp/3.0.0',
    };
    if (cfg.apiKey) {
      headers['x-api-key'] = cfg.apiKey;
      // 第三方 Anthropic 兼容网关常要求 Bearer；官方端点仅用 x-api-key
      if (cfg.provider !== 'anthropic' && !/api\.anthropic\.com/i.test(url)) headers.Authorization = `Bearer ${cfg.apiKey}`;
    }
    return this.withRequestPolicy<LLMResult>(label, options, async (ctx) => {
      const outCallbacks = markOutputCallbacks(callbacks, ctx.markOutput);
      const response = await this.postLLM(url, headers, payload, label, ctx);
      if (!stream) {
        const data = await this.readLLMJson(response, label, ctx);
        let content = '';
        let reasoning = '';
        const toolCalls: any[] = [];
        for (const block of data?.content || []) {
          if (block.type === 'text') content += block.text || '';
          else if (block.type === 'thinking') reasoning += block.thinking || '';
          else if (block.type === 'tool_use') {
            toolCalls.push({ id: block.id, type: 'function', function: { name: block.name, arguments: JSON.stringify(block.input ?? {}) } });
          }
        }
        const finishReason = mapAnthropicStopReason(data?.stop_reason);
        return {
          content,
          tool_calls: toolCalls.length ? toolCalls : undefined,
          ...(reasoning ? { reasoning_content: reasoning } : {}),
          usage: compactAnthropicUsage(data?.usage, data?.usage),
          ...(finishReason ? { finish_reason: finishReason } : {}),
        };
      }
      if (!response.body) throw new LLMRequestError(`${label} Stream API error: 响应没有可读的流`, { retryable: false });
      const reader = response.body.getReader();
      const decoder = new TextDecoder('utf-8');
      let buffer = '';
      let content = '';
      let reasoning = '';
      let inputUsage: any = null;
      let outputUsage: any = null;
      let stopReason: string | undefined;
      const toolBlocks: Record<number, { id: string; name: string; arguments: string }> = {};
      /** 每个工具块索引一个重复退化守卫。 */
      const toolArgGuards: Record<number, StreamDegenerationGuard> = {};
      const applyData = (dataText: string): boolean => {
        const trimmed = dataText.trim();
        if (!trimmed) return false;
        let data: any;
        try { data = JSON.parse(trimmed); } catch { return false; }
        if (data.type === 'error' || data.error) {
          const err = data.error;
          const errType = String(err?.type || '');
          const rateLimitStatus = streamErrorRateLimitStatus(err) ?? streamErrorRateLimitStatus(typeof err === 'string' ? err : err?.message || '');
          throw new LLMRequestError(
            `${label} Stream API error: ${typeof err === 'string' ? err : err?.message || JSON.stringify(err)}`,
            {
              retryable: !!rateLimitStatus || /overloaded|api_error|rate_limit|timeout/i.test(errType),
              ...(rateLimitStatus ? { status: rateLimitStatus } : {}),
            }
          );
        }
        // 仅真实增量 / 用量 / 结束原因返回 true，供空闲计时器重臂（ping 等心跳事件返回 false）。
        let effective = false;
        if (data.type === 'message_start') {
          if (data.message?.usage) { inputUsage = data.message.usage; effective = true; }
        } else if (data.type === 'content_block_start') {
          const block = data.content_block || {};
          if (block.type === 'tool_use') {
            toolBlocks[data.index] = { id: block.id || `call_${Date.now()}_${data.index}`, name: block.name || '', arguments: '' };
            effective = true;
          } else if (block.type === 'text' && block.text) { content += block.text; outCallbacks?.onChunk?.(block.text); effective = true; }
          else if (block.type === 'thinking' && block.thinking) { reasoning += block.thinking; outCallbacks?.onReasoning?.(block.thinking); effective = true; }
        } else if (data.type === 'content_block_delta') {
          const delta = data.delta || {};
          if (delta.type === 'text_delta' && delta.text) { content += delta.text; outCallbacks?.onChunk?.(delta.text); effective = true; }
          else if (delta.type === 'thinking_delta' && delta.thinking) { reasoning += delta.thinking; outCallbacks?.onReasoning?.(delta.thinking); effective = true; }
          else if (delta.type === 'input_json_delta') {
            const tb = toolBlocks[data.index] || (toolBlocks[data.index] = { id: `call_${Date.now()}_${data.index}`, name: '', arguments: '' });
            const piece = delta.partial_json || '';
            if (piece) {
              tb.arguments += piece;
              effective = true;
              let guard = toolArgGuards[data.index];
              if (!guard) {
                guard = new StreamDegenerationGuard();
                toolArgGuards[data.index] = guard;
              }
              const hit = guard.append(piece);
              if (hit) throw new LLMRequestError(formatToolArgumentDegenerationError(label, hit), { retryable: false });
            }
          }
        } else if (data.type === 'message_delta') {
          if (data.usage) { outputUsage = data.usage; effective = true; }
          if (data.delta?.stop_reason) { stopReason = mapAnthropicStopReason(data.delta.stop_reason); effective = true; }
        }
        return effective;
      };
      try {
        let finished = false;
        while (!finished) {
          // 仅真实 data 且产出有效增量才重臂（ping 事件 / keepalive 注释不重臂）。
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split(/\r?\n/);
          buffer = lines.pop() ?? '';
          for (const rawLine of lines) {
            const cls = classifySseLine(rawLine);
            if (cls.kind !== 'data' || !cls.data) continue;
            const dataText = cls.data.trimStart();
            if (applyData(dataText)) ctx.armIdle();
            if (dataText.includes('"message_stop"')) { finished = true; break; }
          }
        }
        if (!finished) {
          buffer += decoder.decode();
          for (const rawLine of buffer.split(/\r?\n/)) {
            const cls = classifySseLine(rawLine);
            if (cls.kind === 'data' && cls.data) applyData(cls.data);
          }
        } else {
          try { await reader.cancel(); } catch { /* ignore */ }
        }
        for (const key of Object.keys(toolArgGuards)) {
          const hit = toolArgGuards[Number(key)].finish();
          if (hit) throw new LLMRequestError(formatToolArgumentDegenerationError(label, hit), { retryable: false });
        }
      } catch (error: any) {
        try { await reader.cancel(); } catch { /* ignore */ }
        if (ctx.signal.aborted || isAbortLike(error)) throw error;
        if (error instanceof LLMRequestError) throw error;
        if (String(error?.message || '').startsWith(`${label} Stream API error`)) {
          throw new LLMRequestError(String(error.message), { retryable: false, cause: error });
        }
        const detail = extractErrorDetail(error);
        throw new LLMRequestError(`${label} Stream API error: ${detail}`, {
          retryable: isTransientNetworkError(error),
          cause: error,
        });
      }
      const toolCalls = Object.keys(toolBlocks)
        .sort((a, b) => Number(a) - Number(b))
        .map((k) => ({ id: toolBlocks[Number(k)].id, type: 'function', function: { name: toolBlocks[Number(k)].name, arguments: toolBlocks[Number(k)].arguments || '{}' } }))
        .filter((tc) => tc.function.name);
      const usage = compactAnthropicUsage(inputUsage, outputUsage || inputUsage);
      if (usage) outCallbacks?.onUsage?.(usage);
      return {
        content,
        tool_calls: toolCalls.length ? toolCalls : undefined,
        ...(reasoning ? { reasoning_content: reasoning } : {}),
        ...(usage ? { usage } : {}),
        ...(stopReason ? { finish_reason: stopReason } : {}),
      };
    });
  }

  // ---------------------------------------------------------------------------
  // Google Gemini generateContent API
  // ---------------------------------------------------------------------------
  private geminiUrl(model: string, stream: boolean): { url: string; headers: Record<string, string> } {
    const cfg = this.config;
    const root = (cfg.baseUrl || 'https://generativelanguage.googleapis.com/v1beta').trim().replace(/\/+$/, '');
    const method = stream ? 'streamGenerateContent' : 'generateContent';
    const url = `${root}/models/${encodeURIComponent(model)}:${method}${stream ? '?alt=sse' : ''}`;
  const headers: Record<string, string> = { 'Content-Type': 'application/json', 'User-Agent': 'StarUp/3.0.0' };
    if (cfg.apiKey) {
      if (/generativelanguage\.googleapis\.com/i.test(root)) headers['x-goog-api-key'] = cfg.apiKey;
      else headers.Authorization = `Bearer ${cfg.apiKey}`;
    }
    return { url, headers };
  }

  private buildGeminiPayload(messages: ConversationMessage[], tools: any[] | undefined, options: LLMRequestOptions | undefined): Record<string, any> {
    const cfg = this.config;
    const systemParts: string[] = [];
    const contents: any[] = [];
    const toolNameById = new Map<string, string>();
    const push = (role: 'user' | 'model', parts: any[]) => {
      if (!parts.length) return;
      const last = contents[contents.length - 1];
      if (last && last.role === role) last.parts.push(...parts);
      else contents.push({ role, parts });
    };
    for (const raw of messages as CompatMessage[]) {
      if (raw.role === 'system') {
        const text = typeof raw.content === 'string' ? raw.content : pickDeltaText(raw.content);
        if (text) systemParts.push(text);
        continue;
      }
      if (raw.role === 'tool') {
        const name = toolNameById.get(String(raw.tool_call_id || '')) || 'tool_result';
        push('user', [{ functionResponse: { name, response: { result: typeof raw.content === 'string' ? raw.content : JSON.stringify(raw.content ?? '') } } }]);
        continue;
      }
      if (raw.role === 'assistant') {
        const parts: any[] = [];
        if (raw.content) parts.push({ text: typeof raw.content === 'string' ? raw.content : pickDeltaText(raw.content) });
        for (const tc of raw.tool_calls || []) {
          const name = tc.function?.name || '';
          if (tc.id) toolNameById.set(tc.id, name);
          parts.push({ functionCall: { name, args: parseArgs(tc.function?.arguments) } });
        }
        push('model', parts.length ? parts : [{ text: '（继续）' }]);
        continue;
      }
      const parts = geminiContentParts(raw.content);
      push('user', parts.length ? parts : [{ text: '（空消息）' }]);
    }
    // Gemini 要求 contents 非空且首轮为 user、末轮不能是 model（否则被当作预填）：system 消息提升进 systemInstruction 后
    // 可能出现空/以 model 开头/以 model 结尾，统一用中立占位补齐（占位不是用户发言，只是协议所需的 user 轮次）。
    if (!contents.length) contents.push({ role: 'user', parts: [{ text: '（请按系统提示继续）' }] });
    else {
      if (contents[0].role !== 'user') contents.unshift({ role: 'user', parts: [{ text: '（请按系统提示继续）' }] });
      if (contents[contents.length - 1].role !== 'user') contents.push({ role: 'user', parts: [{ text: '（请按系统提示继续）' }] });
    }
    const isGemma = /gemma/i.test(cfg.model);
    const payload: Record<string, any> = {
      contents,
      generationConfig: {
        temperature: options?.temperature ?? cfg.temperature ?? 0.7,
        maxOutputTokens: options?.maxTokens ?? cfg.maxTokens ?? 4096,
      },
    };
    if (systemParts.length && !isGemma) payload.systemInstruction = { parts: [{ text: systemParts.join('\n\n') }] };
    if (tools && tools.length > 0) {
      payload.tools = [{ functionDeclarations: tools.filter((t) => t?.function?.name).map((t) => ({
        name: t.function.name,
        description: t.function.description || '',
        parameters: t.function.parameters || { type: 'object', properties: {} },
      })) }];
    }
    const effort = normalizeThinkingEffort(options?.reasoningEffort);
    if (effort !== 'auto') applyGeminiThinking(payload.generationConfig, effort);
    return payload;
  }

  private parseGeminiParts(parts: any[], toolCalls: any[]): { text: string; thought: string } {
    let text = '';
    let thought = '';
    for (const part of parts || []) {
      if (typeof part?.text === 'string' && part.text) {
        if (part.thought === true) thought += part.text;
        else text += part.text;
      }
      if (part?.functionCall?.name) {
        const fc = part.functionCall;
        toolCalls.push({ id: `call_${fc.name}_${Date.now()}_${toolCalls.length}`, type: 'function', function: { name: fc.name, arguments: JSON.stringify(fc.args ?? {}) } });
      }
    }
    return { text, thought };
  }

  private async callGemini(messages: ConversationMessage[], tools: any[] | undefined, options: LLMRequestOptions | undefined, callbacks: LLMStreamCallbacks | undefined): Promise<LLMResult> {
    const cfg = this.config;
    const label = providerName(cfg.provider);
    const stream = !!callbacks;
    const { url, headers } = this.geminiUrl(cfg.model, stream);
    const payload = this.buildGeminiPayload(messages, tools, options);
    return this.withRequestPolicy<LLMResult>(label, options, async (ctx) => {
      const outCallbacks = markOutputCallbacks(callbacks, ctx.markOutput);
      const response = await this.postLLM(url, headers, payload, label, ctx);
      if (!stream) {
        const data = await this.readLLMJson(response, label, ctx);
        const toolCalls: any[] = [];
        let content = '';
        let reasoning = '';
        let finishReason: string | undefined;
        for (const cand of data?.candidates || []) {
          const parsed = this.parseGeminiParts(cand?.content?.parts || [], toolCalls);
          content += parsed.text;
          reasoning += parsed.thought;
          const mapped = mapGeminiFinishReason(cand?.finishReason);
          if (mapped && mapped !== 'stop') finishReason = mapped;
          else if (mapped && !finishReason) finishReason = mapped;
        }
        return {
          content,
          tool_calls: toolCalls.length ? toolCalls : undefined,
          ...(reasoning ? { reasoning_content: reasoning } : {}),
          usage: compactGeminiUsage(data?.usageMetadata),
          ...(finishReason ? { finish_reason: finishReason } : {}),
        };
      }
      if (!response.body) throw new LLMRequestError(`${label} Stream API error: 响应没有可读的流`, { retryable: false });
      const reader = response.body.getReader();
      const decoder = new TextDecoder('utf-8');
      let buffer = '';
      let content = '';
      let reasoning = '';
      let usage: LLMUsage | undefined;
      let finishReason: string | undefined;
      const toolCalls: any[] = [];
      const applyData = (dataText: string): boolean => {
        const trimmed = dataText.trim();
        if (!trimmed || trimmed === '[DONE]') return false;
        let data: any;
        try { data = JSON.parse(trimmed); } catch { return false; }
        if (data?.error) {
          const err = data.error;
          const status = String(err?.status || '');
          const rateLimitStatus = streamErrorRateLimitStatus(err) ?? streamErrorRateLimitStatus(String(err?.message || ''));
          throw new LLMRequestError(
            `${label} Stream API error: ${typeof err === 'string' ? err : err?.message || JSON.stringify(err)}`,
            {
              retryable: /UNAVAILABLE|INTERNAL|RESOURCE_EXHAUSTED|DEADLINE_EXCEEDED/i.test(status),
              ...(rateLimitStatus ? { status: rateLimitStatus } : {}),
            }
          );
        }
        let effective = false;
        for (const cand of data?.candidates || []) {
          const toolsBefore = toolCalls.length;
          const parsed = this.parseGeminiParts(cand?.content?.parts || [], toolCalls);
          if (toolCalls.length > toolsBefore) effective = true;
          if (parsed.text) { content += parsed.text; outCallbacks?.onChunk?.(parsed.text); effective = true; }
          if (parsed.thought) { reasoning += parsed.thought; outCallbacks?.onReasoning?.(parsed.thought); effective = true; }
          const mapped = mapGeminiFinishReason(cand?.finishReason);
          if (mapped && mapped !== 'stop') { finishReason = mapped; effective = true; }
          else if (mapped && !finishReason) { finishReason = mapped; effective = true; }
        }
        const u = compactGeminiUsage(data?.usageMetadata);
        if (u) { usage = u; outCallbacks?.onUsage?.(u); effective = true; }
        return effective;
      };
      try {
        let done = false;
        while (!done) {
          // 仅真实 data 且产出有效增量才重臂。
          const { value, done: streamDone } = await reader.read();
          if (streamDone) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split(/\r?\n/);
          buffer = lines.pop() ?? '';
          for (const rawLine of lines) {
            const cls = classifySseLine(rawLine);
            if (cls.kind !== 'data' || !cls.data) continue;
            const dataText = cls.data.trimStart();
            if (applyData(dataText)) ctx.armIdle();
            if (dataText.trim() === '[DONE]') { done = true; break; }
          }
        }
        if (!done) {
          buffer += decoder.decode();
          for (const rawLine of buffer.split(/\r?\n/)) {
            const cls = classifySseLine(rawLine);
            if (cls.kind === 'data' && cls.data) applyData(cls.data);
          }
        }
      } catch (error: any) {
        try { await reader.cancel(); } catch { /* ignore */ }
        if (ctx.signal.aborted || isAbortLike(error)) throw error;
        if (error instanceof LLMRequestError) throw error;
        if (String(error?.message || '').startsWith(`${label} Stream API error`)) {
          throw new LLMRequestError(String(error.message), { retryable: false, cause: error });
        }
        const detail = extractErrorDetail(error);
        throw new LLMRequestError(`${label} Stream API error: ${detail}`, {
          retryable: isTransientNetworkError(error),
          cause: error,
        });
      }
      return {
        content,
        tool_calls: toolCalls.length ? toolCalls : undefined,
        ...(reasoning ? { reasoning_content: reasoning } : {}),
        ...(usage ? { usage } : {}),
        ...(finishReason ? { finish_reason: finishReason } : {}),
      };
    });
  }

  // ---------------------------------------------------------------------------
  // Ollama /api/chat（原生协议）
  // ---------------------------------------------------------------------------
  private ollamaUrl(): string {
    return resolveChatUrl('ollama', this.config.baseUrl);
  }

  private buildOllamaMessages(messages: ConversationMessage[]): any[] {
    const nameById = new Map<string, string>();
    return messages.map((m) => {
      if (m.role === 'tool') {
        return { role: 'tool', content: m.content ?? '', ...(m.tool_call_id ? { tool_name: nameById.get(m.tool_call_id) || m.tool_call_id } : {}) };
      }
      const out: any = {
        role: m.role,
        content: Array.isArray(m.content) ? contentTextOnly(m.content) : m.content ?? '',
      };
      if (m.role === 'user') {
        const images = ollamaImages(m.content);
        if (images.length) out.images = images;
      }
      if (m.role === 'assistant' && m.tool_calls?.length) {
        out.tool_calls = m.tool_calls.map((tc: any) => {
          if (tc.id) nameById.set(tc.id, tc.function?.name || '');
          return { function: { name: tc.function?.name || '', arguments: parseArgs(tc.function?.arguments) } };
        });
      }
      return out;
    });
  }

  private mapOllamaUsage(data: any): LLMUsage | undefined {
    if (!data || (data.prompt_eval_count === undefined && data.eval_count === undefined)) return undefined;
    const prompt = Number(data.prompt_eval_count || 0);
    const completion = Number(data.eval_count || 0);
    return { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion };
  }

  private async callOllama(messages: ConversationMessage[], tools?: any[], options?: LLMRequestOptions, callbacks?: LLMStreamCallbacks): Promise<LLMResult> {
    const url = this.ollamaUrl();
    const stream = !!callbacks;
    const payload: Record<string, any> = {
      model: this.config.model,
      messages: this.buildOllamaMessages(messages),
      stream,
      options: { temperature: options?.temperature ?? this.config.temperature ?? 0.7 },
    };
    if (options?.maxTokens) payload.options.num_predict = options.maxTokens;
    if (tools && tools.length > 0) payload.tools = tools;
    const think = ollamaThinkValue(this.config.model, normalizeThinkingEffort(options?.reasoningEffort));
    if (think !== undefined) payload.think = think;
    return this.withRequestPolicy<LLMResult>('Ollama', options, async (ctx) => {
      const outCallbacks = markOutputCallbacks(callbacks, ctx.markOutput);
      const response = await this.postLLM(url, { 'Content-Type': 'application/json' }, payload, 'Ollama', ctx);
      if (!stream) {
        const data = await this.readLLMJson(response, 'Ollama', ctx);
        const usage = this.mapOllamaUsage(data);
        const doneReason = mapOllamaDoneReason(data?.done_reason);
        return {
          content: data?.message?.content || '',
          tool_calls: compactToolCalls(Array.isArray(data?.message?.tool_calls) ? data.message.tool_calls : undefined),
          ...(data?.message?.thinking ? { reasoning_content: data.message.thinking } : {}),
          ...(usage ? { usage } : {}),
          ...(doneReason ? { finish_reason: doneReason } : {}),
        };
      }
      if (!response.body) throw new LLMRequestError('Ollama Stream API error: 响应没有可读的流', { retryable: false });
      const reader = response.body.getReader();
      const decoder = new TextDecoder('utf-8');
      let buffer = '';
      let content = '';
      let reasoning = '';
      let usage: LLMUsage | undefined;
      let finishReason: string | undefined;
      const toolCalls: any[] = [];
      try {
        let finished = false;
        while (!finished) {
          // 仅解析出有效增量（正文/思考/工具调用/用量）的行才重臂；空行与空内容心跳不重臂。
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split(/\r?\n/);
          buffer = lines.pop() ?? '';
          for (const rawLine of lines) {
            const line = rawLine.trim();
            if (!line) continue;
            let data: any;
            try { data = JSON.parse(line); } catch { continue; }
            if (data.error) {
              const errMessage = typeof data.error === 'string' ? data.error : data.error.message || JSON.stringify(data.error);
              const rateLimitStatus = streamErrorRateLimitStatus(data.error) ?? streamErrorRateLimitStatus(errMessage);
              throw new LLMRequestError(`Ollama Stream API error: ${errMessage}`, {
                retryable: !!rateLimitStatus,
                ...(rateLimitStatus ? { status: rateLimitStatus } : {}),
              });
            }
            let effective = false;
            const piece: string = data.message?.content || '';
            if (piece) { content += piece; outCallbacks?.onChunk?.(piece); effective = true; }
            const thought: string = data.message?.thinking || '';
            if (thought) { reasoning += thought; outCallbacks?.onReasoning?.(thought); effective = true; }
            if (Array.isArray(data.message?.tool_calls)) {
              for (const tc of data.message.tool_calls) toolCalls.push({ id: tc.id || `call_ollama_${toolCalls.length}`, type: 'function', function: { name: tc.function?.name || '', arguments: typeof tc.function?.arguments === 'string' ? tc.function.arguments : JSON.stringify(tc.function?.arguments ?? {}) } });
              if (data.message.tool_calls.length > 0) effective = true;
            }
            const u = this.mapOllamaUsage(data);
            if (u) { usage = u; outCallbacks?.onUsage?.(u); effective = true; }
            if (effective) ctx.armIdle();
            if (data.done === true) {
              const mapped = mapOllamaDoneReason(data.done_reason);
              if (mapped) finishReason = mapped;
              finished = true;
              break;
            }
          }
        }
        if (finished) { try { await reader.cancel(); } catch { /* ignore */ } }
      } catch (error: any) {
        try { await reader.cancel(); } catch { /* ignore */ }
        if (ctx.signal.aborted || isAbortLike(error)) throw error;
        if (error instanceof LLMRequestError) throw error;
        if (String(error?.message || '').startsWith('Ollama Stream API error')) {
          throw new LLMRequestError(String(error.message), { retryable: false, cause: error });
        }
        throw new LLMRequestError(`Ollama Stream API error: ${extractErrorDetail(error)}`, {
          retryable: isTransientNetworkError(error),
          cause: error,
        });
      }
      return {
        content,
        tool_calls: compactToolCalls(toolCalls),
        ...(reasoning ? { reasoning_content: reasoning } : {}),
        ...(usage ? { usage } : {}),
        ...(finishReason ? { finish_reason: finishReason } : {}),
      };
    });
  }
}
