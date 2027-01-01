/**
 * 运行韧性与上下文治理测试：
 * - LLM 请求策略（重试/退避/4xx 不重试/中止/超时/流式不重放）
 * - runGuard 重复调用指纹与熔断
 * - AGENTS.md 分层发现、越界防护、预算与缓存
 * - 系统提示词稳定前缀拼装
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { LLMService, LLMRequestOptions } from '../../core/llm/LLMService';
import {
  DEFAULT_LLM_REQUEST_POLICY,
  LLMHttpError,
  LLMRequestError,
  isRetryableHttpStatus,
  isTransientNetworkError,
  parseRetryAfter,
  resolveLLMRequestPolicy,
  retryDelayMs,
  sleepAbortable,
} from '../../core/llm/requestPolicy';
import {
  RUN_GUARD_DEFAULTS,
  RUN_GUARD_SETTING_KEY,
  RunGuard,
  normalizeToolArguments,
  resolveRunGuardConfig,
  toolCallFingerprint,
} from '../runGuard';
import {
  AGENT_DOCS_BUDGET_CHARS,
  AgentDocTracker,
  agentDocsTargetForToolCall,
  clearAgentDocsCache,
  discoverAgentDocs,
  discoverWorkspaceAgentDocs,
  formatAgentDocsBlock,
  isPathInsideWorkspace,
  nestedAgentDocDirs,
} from '../agentDocs';
import { composeSystemPrompt, systemPromptSectionOrder } from '../promptAssembly';

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

const FAST: LLMRequestOptions = {
  maxRetries: 2,
  baseDelayMs: 1,
  maxDelayMs: 2,
  requestTimeoutMs: 3000,
  streamIdleTimeoutMs: 3000,
};

const MSGS: any[] = [{ role: 'user', content: 'ping' }];

function normHeaders(headers: Record<string, string> = {}): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) out[k.toLowerCase()] = v;
  return out;
}

function jsonResponse(data: any, status = 200, headers: Record<string, string> = {}): any {
  const text = typeof data === 'string' ? data : JSON.stringify(data);
  const lower = normHeaders(headers);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (k: string) => lower[String(k).toLowerCase()] ?? null },
    text: async () => text,
    json: async () => JSON.parse(text),
  };
}

interface SseOptions {
  status?: number;
  headers?: Record<string, string>;
  /** 读取完 chunks 后抛出的错误。 */
  failAfter?: any;
  /** chunks 读完后挂起直到 signal 中止。 */
  hang?: boolean;
  signal?: AbortSignal;
}

function sseResponse(chunks: string[], opts: SseOptions = {}): any {
  const enc = new TextEncoder();
  const status = opts.status ?? 200;
  const lower = normHeaders({ 'content-type': 'text/event-stream', ...(opts.headers || {}) });
  let i = 0;
  const abortLike = () => Object.assign(new Error('This operation was aborted'), { name: 'AbortError' });
  const reader = {
    read: async () => {
      if (i < chunks.length) return { value: enc.encode(chunks[i++]), done: false };
      if (opts.hang) {
        return new Promise((_resolve, reject) => {
          const sig = opts.signal;
          if (!sig) return;
          if (sig.aborted) reject(abortLike());
          else sig.addEventListener('abort', () => reject(abortLike()), { once: true });
        });
      }
      if (opts.failAfter) throw opts.failAfter;
      return { value: undefined, done: true };
    },
    cancel: async () => undefined,
  };
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (k: string) => lower[String(k).toLowerCase()] ?? null },
    body: { getReader: () => reader },
    text: async () => chunks.join(''),
    json: async () => JSON.parse(chunks.join('')),
  };
}

type Handler = (call: number, init: any) => any;

let originalFetch: any;
let fetchMock: jest.Mock;
let calls: Array<{ url: string; init: any }>;

function installFetch(handler: Handler): void {
  calls = [];
  fetchMock = jest.fn(async (url: any, init?: any) => {
    calls.push({ url: String(url), init });
    return handler(calls.length, init);
  });
  (global as any).fetch = fetchMock;
}

function openaiService(extra: Record<string, any> = {}): LLMService {
  return new LLMService({
    provider: 'deepseek',
    protocol: 'openai',
    apiKey: 'test-key',
    baseUrl: 'https://mock.local/v1',
    model: 'deepseek-chat',
    ...extra,
  } as any);
}

beforeAll(() => {
  originalFetch = (global as any).fetch;
});
afterAll(() => {
  (global as any).fetch = originalFetch;
});
beforeEach(() => {
  for (const key of Object.keys(process.env)) {
    if (key.startsWith('STARUP_LLM_')) delete process.env[key];
  }
});
afterEach(() => {
  jest.restoreAllMocks();
  (global as any).fetch = originalFetch;
});

const tmpRoots: string[] = [];
function makeTmpWorkspace(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'starup-agents-'));
  tmpRoots.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of tmpRoots) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

// ---------------------------------------------------------------------------
// 1. requestPolicy 纯函数
// ---------------------------------------------------------------------------
describe('requestPolicy 纯函数', () => {
  it('默认策略与覆盖解析：默认值、环境变量、options 优先级与边界', () => {
    expect(DEFAULT_LLM_REQUEST_POLICY).toMatchObject({
      maxRetries: 3,
      baseDelayMs: 500,
      maxDelayMs: 8000,
      requestTimeoutMs: 180_000,
      streamIdleTimeoutMs: 120_000,
    });
    expect(resolveLLMRequestPolicy()).toEqual(DEFAULT_LLM_REQUEST_POLICY);
    process.env.STARUP_LLM_MAX_RETRIES = '1';
    process.env.STARUP_LLM_REQUEST_TIMEOUT_MS = '2500';
    process.env.STARUP_LLM_STREAM_IDLE_TIMEOUT_MS = '1500';
    process.env.STARUP_LLM_RETRY_BASE_MS = 'abc';
    expect(resolveLLMRequestPolicy()).toMatchObject({
      maxRetries: 1,
      baseDelayMs: 500,
      requestTimeoutMs: 2500,
      streamIdleTimeoutMs: 1500,
    });
    // options 覆盖 env；maxRetries=0 合法（不重试）；负数回退；超长截断到 10
    expect(resolveLLMRequestPolicy({ maxRetries: 0, requestTimeoutMs: 42 })).toMatchObject({
      maxRetries: 0,
      requestTimeoutMs: 42,
    });
    expect(resolveLLMRequestPolicy({ maxRetries: 99 }).maxRetries).toBe(10);
    expect(resolveLLMRequestPolicy({ maxRetries: -1 }).maxRetries).toBe(3);
    expect(resolveLLMRequestPolicy({ baseDelayMs: 0 }).baseDelayMs).toBe(500);
    // maxDelayMs 不会低于 baseDelayMs
    expect(resolveLLMRequestPolicy({ baseDelayMs: 1000, maxDelayMs: 10 }).maxDelayMs).toBe(1000);
  });

  it('429 与 5xx 可重试，其余 4xx 不重试', () => {
    expect(isRetryableHttpStatus(429)).toBe(true);
    for (const s of [500, 502, 503, 504, 599]) expect(isRetryableHttpStatus(s)).toBe(true);
    for (const s of [400, 401, 403, 404, 409, 422, 600]) expect(isRetryableHttpStatus(s)).toBe(false);
  });

  it('Retry-After 解析秒数与 HTTP-date，等待优先尊重并封顶', () => {
    expect(parseRetryAfter('2')).toBe(2000);
    expect(parseRetryAfter(' 0.5 ')).toBe(500);
    const now = Date.parse('2026-01-01T00:00:00Z');
    expect(parseRetryAfter('Thu, 01 Jan 2026 00:00:03 GMT', now)).toBe(3000);
    expect(parseRetryAfter('garbage')).toBeNull();
    expect(parseRetryAfter(null)).toBeNull();
    const policy = resolveLLMRequestPolicy({ baseDelayMs: 500, maxDelayMs: 8000 });
    expect(retryDelayMs(0, policy, 2500)).toBe(2500);
    // Retry-After 过大时封顶 30s，避免无限等待
    expect(retryDelayMs(0, policy, 999_999)).toBe(30_000);
    // 无 Retry-After：指数退避 + 抖动，封顶 maxDelayMs
    const noJitter = () => 0.5; // jitter = 1 + 0 = 1
    expect(retryDelayMs(0, policy, null, noJitter)).toBe(500);
    expect(retryDelayMs(1, policy, null, noJitter)).toBe(1000);
    expect(retryDelayMs(3, policy, null, noJitter)).toBe(4000);
    expect(retryDelayMs(10, policy, null, noJitter)).toBe(8000);
    // 抖动范围 ±25%
    expect(retryDelayMs(0, policy, null, () => 0)).toBe(375);
    expect(retryDelayMs(0, policy, null, () => 1)).toBe(625);
  });

  it('网络错误识别：fetch failed/ECONNRESET/socket hang up 可重试，普通错误不重试', () => {
    const withCause = Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } });
    expect(isTransientNetworkError(withCause)).toBe(true);
    expect(isTransientNetworkError(Object.assign(new Error('x'), { code: 'ECONNRESET' }))).toBe(true);
    expect(isTransientNetworkError(new Error('socket hang up'))).toBe(true);
    expect(isTransientNetworkError(new Error('other side closed'))).toBe(true);
    expect(isTransientNetworkError(new Error('401 Unauthorized'))).toBe(false);
    expect(isTransientNetworkError(new LLMRequestError('bad', { retryable: false }))).toBe(false);
    expect(isTransientNetworkError(null)).toBe(false);
  });

  it('sleepAbortable 在 signal 中止时立即以 AbortError 拒绝', async () => {
    const ctrl = new AbortController();
    const started = Date.now();
    const p = sleepAbortable(5000, ctrl.signal);
    setTimeout(() => ctrl.abort(), 10);
    await expect(p).rejects.toMatchObject({ name: 'AbortError' });
    expect(Date.now() - started).toBeLessThan(1000);
  });
});

// ---------------------------------------------------------------------------
// 2. LLMService 统一请求策略（mock fetch）
// ---------------------------------------------------------------------------
describe('LLMService 重试与超时', () => {
  it('429 → 500 → 200：自动重试并成功，共 3 次请求', async () => {
    installFetch((call) => {
      if (call === 1) return jsonResponse({ error: { message: 'rate limited' } }, 429);
      if (call === 2) return jsonResponse({ error: { message: 'bad gateway' } }, 500);
      return jsonResponse({ choices: [{ message: { role: 'assistant', content: 'ok' } }] });
    });
    const result = await openaiService().chat(MSGS, undefined, FAST);
    expect(result.content).toBe('ok');
    expect(calls).toHaveLength(3);
    expect(calls[0].url).toContain('https://mock.local/v1');
  });

  it('持续 503 超过重试次数后抛错，最多 maxRetries+1 次请求', async () => {
    installFetch(() => jsonResponse({ error: 'unavailable' }, 503));
    const err = await openaiService()
      .chat(MSGS, undefined, { ...FAST, maxRetries: 3 })
      .catch((e) => e);
    expect(err).toBeInstanceOf(LLMRequestError);
    expect(err.status).toBe(503);
    expect(calls).toHaveLength(4);
  });

  it.each([400, 401, 403, 404, 422])('HTTP %i 不重试并保留状态码', async (status) => {
    installFetch(() => jsonResponse({ error: { message: 'nope' } }, status));
    const err = await openaiService().chat(MSGS, undefined, FAST).catch((e) => e);
    expect(err).toBeInstanceOf(LLMHttpError);
    expect(err.status).toBe(status);
    expect(err.retryable).toBe(false);
    expect(calls).toHaveLength(1);
  });

  it('尊重 Retry-After（秒）：按响应头等待而不是立即重试', async () => {
    installFetch((call) => {
      if (call === 1) return jsonResponse({ error: 'slow down' }, 429, { 'Retry-After': '0.06' });
      return jsonResponse({ choices: [{ message: { content: 'ok' } }] });
    });
    const started = Date.now();
    const result = await openaiService().chat(MSGS, undefined, { ...FAST });
    expect(result.content).toBe('ok');
    expect(calls).toHaveLength(2);
    expect(Date.now() - started).toBeGreaterThanOrEqual(45);
  });

  it('网络错误（fetch failed + ECONNRESET / socket hang up）自动重试后成功', async () => {
    installFetch((call) => {
      if (call === 1) {
        throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } });
      }
      if (call === 2) throw new Error('socket hang up');
      return jsonResponse({ choices: [{ message: { content: 'recovered' } }] });
    });
    const result = await openaiService().chat(MSGS, undefined, FAST);
    expect(result.content).toBe('recovered');
    expect(calls).toHaveLength(3);
  });

  it('调用方 signal 已中止：不发起请求并保持 AbortError', async () => {
    installFetch(() => jsonResponse({ choices: [{ message: { content: 'never' } }] }));
    const ctrl = new AbortController();
    ctrl.abort();
    const err = await openaiService().chat(MSGS, undefined, { ...FAST, signal: ctrl.signal }).catch((e) => e);
    expect(err.name).toBe('AbortError');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('请求进行中 signal 中止：立即停止、不重试并保持 AbortError', async () => {
    const ctrl = new AbortController();
    installFetch((_call, init) => {
      return new Promise((_resolve, reject) => {
        const abort = () => reject(Object.assign(new Error('This operation was aborted'), { name: 'AbortError' }));
        if (init.signal.aborted) abort();
        else init.signal.addEventListener('abort', abort, { once: true });
      });
    });
    const p = openaiService().chat(MSGS, undefined, { ...FAST, maxRetries: 3, signal: ctrl.signal });
    setTimeout(() => ctrl.abort(), 15);
    const err = await p.catch((e) => e);
    expect(err.name).toBe('AbortError');
    expect(calls).toHaveLength(1);
  });

  it('重试退避等待期间 signal 中止：立即停止等待、不发起下一次请求', async () => {
    const ctrl = new AbortController();
    installFetch(() => jsonResponse({ error: 'busy' }, 503, { 'Retry-After': '5' }));
    const started = Date.now();
    const p = openaiService().chat(MSGS, undefined, { ...FAST, maxRetries: 3, signal: ctrl.signal });
    setTimeout(() => ctrl.abort(), 20);
    const err = await p.catch((e) => e);
    expect(err.name).toBe('AbortError');
    expect(calls).toHaveLength(1);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('单次请求超时：清晰的 timeout 错误，按策略重试', async () => {
    installFetch((_call, init) => {
      return new Promise((_resolve, reject) => {
        const abort = () => reject(Object.assign(new Error('This operation was aborted'), { name: 'AbortError' }));
        if (init.signal.aborted) abort();
        else init.signal.addEventListener('abort', abort, { once: true });
      });
    });
    const err = await openaiService()
      .chat(MSGS, undefined, { ...FAST, maxRetries: 1, requestTimeoutMs: 25 })
      .catch((e) => e);
    expect(err).toBeInstanceOf(LLMRequestError);
    expect(err.message).toContain('timeout');
    expect(err.message).toContain('请求超过 25ms');
    expect(calls).toHaveLength(2);
  });

  it('流空闲超时：收到响应头后长期无数据时以流 timeout 错误结束', async () => {
    installFetch((_call, init) =>
      sseResponse(['data: {"choices":[{"delta":{"content":"a"}}]}\n\n'], { hang: true, signal: init.signal })
    );
    const chunks: string[] = [];
    const err = await openaiService()
      .chatStream(MSGS, undefined, { onChunk: (c) => chunks.push(c) }, { ...FAST, maxRetries: 3, streamIdleTimeoutMs: 30 })
      .catch((e) => e);
    expect(chunks).toEqual(['a']);
    // 已输出过内容：即使失败可重试，也不重放流
    expect(calls).toHaveLength(1);
    expect(err).toBeInstanceOf(LLMRequestError);
    expect(err.retryable).toBe(false);
    expect(err.message).toContain('已输出部分内容');
  });

  it('流式响应在输出任何内容前失败：允许重试，重试时新建 reader/decoder 并正常输出', async () => {
    installFetch((call) => {
      if (call === 1) return jsonResponse({ error: 'busy' }, 503);
      return sseResponse([
        'data: {"choices":[{"delta":{"content":"你"}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"好"}}]}\n\n',
        'data: [DONE]\n\n',
      ]);
    });
    const chunks: string[] = [];
    const result = await openaiService().chatStream(MSGS, undefined, { onChunk: (c) => chunks.push(c) }, FAST);
    expect(result.content).toBe('你好');
    expect(chunks).toEqual(['你', '好']);
    expect(calls).toHaveLength(2);
  });

  it('流式响应输出部分内容后连接中断：不重放造成重复输出，并抛出清晰错误', async () => {
    installFetch(() =>
      sseResponse(['data: {"choices":[{"delta":{"content":"第一段"}}]}\n\n'], {
        failAfter: Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }),
      })
    );
    const chunks: string[] = [];
    const err = await openaiService()
      .chatStream(MSGS, undefined, { onChunk: (c) => chunks.push(c) }, { ...FAST, maxRetries: 3 })
      .catch((e) => e);
    expect(chunks).toEqual(['第一段']);
    expect(calls).toHaveLength(1);
    expect(err).toBeInstanceOf(LLMRequestError);
    expect(err.retryable).toBe(false);
    expect(err.message).toContain('已输出部分内容');
  });

  it.each([
    {
      protocol: 'openai',
      provider: 'deepseek',
      body: { choices: [{ message: { role: 'assistant', content: 'pong' } }] },
    },
    {
      protocol: 'anthropic',
      provider: 'anthropic',
      body: { content: [{ type: 'text', text: 'pong' }], stop_reason: 'end_turn' },
    },
    {
      protocol: 'gemini',
      provider: 'gemini',
      body: { candidates: [{ content: { parts: [{ text: 'pong' }] } }] },
    },
    {
      protocol: 'ollama',
      provider: 'ollama',
      body: { message: { role: 'assistant', content: 'pong' }, done: true },
    },
  ])('四种协议统一走重试策略：$protocol 在 500 后重试成功', async ({ protocol, provider, body }) => {
    installFetch((call) => {
      if (call === 1) return jsonResponse({ error: 'server overloaded' }, 500);
      return jsonResponse(body);
    });
    const svc = new LLMService({
      provider: provider as any,
      protocol: protocol as any,
      apiKey: 'test-key',
      baseUrl: 'https://mock.local',
      model: 'test-model',
    } as any);
    const result = await svc.chat(MSGS, undefined, FAST);
    expect(result.content).toBe('pong');
    expect(calls).toHaveLength(2);
  });

  it('四种协议对 401 均不重试', async () => {
    for (const protocol of ['openai', 'anthropic', 'gemini', 'ollama'] as const) {
      installFetch(() => jsonResponse({ error: { message: 'unauthorized' } }, 401));
      const svc = new LLMService({
        provider: 'custom',
        protocol,
        apiKey: 'test-key',
        baseUrl: 'https://mock.local',
        model: 'test-model',
      } as any);
      const err = await svc.chat(MSGS, undefined, FAST).catch((e) => e);
      expect(err).toBeInstanceOf(LLMHttpError);
      expect(err.status).toBe(401);
      expect(calls).toHaveLength(1);
    }
  });
});

// ---------------------------------------------------------------------------
// 3. runGuard 重复调用守卫
// ---------------------------------------------------------------------------
describe('runGuard 重复调用指纹与熔断', () => {
  it('默认语义：前两次正常执行，第 3 次起拦截，第 5 次熔断', () => {
    expect(RUN_GUARD_SETTING_KEY).toBe('loop_guard');
    expect(RUN_GUARD_DEFAULTS).toEqual({ warnAt: 3, terminateAt: 5 });
    const guard = new RunGuard();
    const args = '{"path":"src/a.ts"}';
    expect(guard.inspect('read_file', args).action).toBe('execute');
    expect(guard.inspect('read_file', args).action).toBe('execute');
    const third: any = guard.inspect('read_file', args);
    expect(third.action).toBe('block');
    expect(third.count).toBe(3);
    expect(third.message).toContain('read_file');
    expect(third.message).toContain('3 次');
    expect(third.message).toContain('改变策略');
    expect(third.message).toContain('当前阻塞');
    expect(guard.inspect('read_file', args).action).toBe('block');
    const fifth: any = guard.inspect('read_file', args);
    expect(fifth.action).toBe('terminate');
    expect(fifth.count).toBe(5);
    expect(fifth.message).toContain('本轮运行已终止');
    expect(guard.inspect('read_file', args).action).toBe('terminate');
  });

  it('规范化参数：对象键顺序与空白不影响指纹，数组顺序/值不同即不同指纹', () => {
    expect(normalizeToolArguments(' {"b": 2, "a": 1} ')).toBe(normalizeToolArguments('{"a":1,"b":2}'));
    expect(normalizeToolArguments('{"a":{"y":1,"x":2}}')).toBe('{"a":{"x":2,"y":1}}');
    expect(normalizeToolArguments('{"a":[1,2]}')).not.toBe(normalizeToolArguments('{"a":[2,1]}'));
    expect(normalizeToolArguments('')).toBe('{}');
    expect(normalizeToolArguments(undefined)).toBe('{}');
    expect(normalizeToolArguments('{not json')).toBe('{not json');
    expect(toolCallFingerprint('read_file', '{"a":1}')).not.toBe(toolCallFingerprint('write_file', '{"a":1}'));
    expect(toolCallFingerprint('read_file', '{"a":1}')).toBe(toolCallFingerprint('read_file', '{"a": 1}'));

    const guard = new RunGuard();
    // 同参数不同键顺序 → 同一指纹
    expect(guard.inspect('read_file', '{"path":"a.ts","limit":10}').action).toBe('execute');
    expect(guard.inspect('read_file', '{"limit":10,"path":"a.ts"}').action).toBe('execute');
    expect(guard.inspect('read_file', '{"path":"a.ts","limit":10}').action).toBe('block');
    // 参数不同 → 独立计数
    expect(guard.inspect('read_file', '{"path":"b.ts"}').action).toBe('execute');
    expect(guard.inspect('read_file', '{"path":"a.ts","limit":11}').action).toBe('execute');
    // 不同工具同名参数 → 独立计数
    expect(guard.inspect('grep_search', '{"path":"a.ts"}').action).toBe('execute');
    expect(guard.countOf('read_file', '{"path":"b.ts"}')).toBe(1);
  });

  it('同一工具反复失败且参数相同：同样被拦截与熔断（计数与成败无关）', () => {
    const guard = new RunGuard();
    const args = '{"command":"npm test"}';
    // 前两次执行（可能都失败），第 3 次失败重试被拦截
    expect(guard.inspect('exec_command', args).action).toBe('execute');
    expect(guard.inspect('exec_command', args).action).toBe('execute');
    expect(guard.inspect('exec_command', args).action).toBe('block');
    expect(guard.inspect('exec_command', args).action).toBe('block');
    expect(guard.inspect('exec_command', args).action).toBe('terminate');
  });

  it('中间穿插其他调用不会清零计数', () => {
    const guard = new RunGuard();
    expect(guard.inspect('exec_command', '{"command":"ls"}').action).toBe('execute');
    expect(guard.inspect('read_file', '{"path":"a"}').action).toBe('execute');
    expect(guard.inspect('exec_command', '{"command":"ls"}').action).toBe('execute');
    expect(guard.inspect('grep_search', '{"pattern":"x"}').action).toBe('execute');
    expect(guard.inspect('exec_command', '{"command":"ls"}').action).toBe('block');
  });

  it('resolveRunGuardConfig：支持数字/JSON/别名，越界与非法值回退并保证 warnAt < terminateAt', () => {
    expect(resolveRunGuardConfig(undefined)).toEqual({ warnAt: 3, terminateAt: 5 });
    expect(resolveRunGuardConfig('')).toEqual({ warnAt: 3, terminateAt: 5 });
    expect(resolveRunGuardConfig('{"warnAt":2,"terminateAt":4}')).toEqual({ warnAt: 2, terminateAt: 4 });
    expect(resolveRunGuardConfig('{"warn":2,"maxRepeats":6}')).toEqual({ warnAt: 2, terminateAt: 6 });
    expect(resolveRunGuardConfig('7')).toEqual({ warnAt: 3, terminateAt: 7 });
    expect(resolveRunGuardConfig(4)).toEqual({ warnAt: 3, terminateAt: 4 });
    expect(resolveRunGuardConfig({ terminateAt: 10 })).toEqual({ warnAt: 3, terminateAt: 10 });
    expect(resolveRunGuardConfig('{"warnAt":10,"terminateAt":4}')).toEqual({ warnAt: 3, terminateAt: 4 });
    expect(resolveRunGuardConfig({ warnAt: -3, terminateAt: 2 })).toEqual({ warnAt: 1, terminateAt: 2 });
    expect(resolveRunGuardConfig({ terminateAt: 100 })).toEqual({ warnAt: 3, terminateAt: 50 });
    expect(resolveRunGuardConfig({ terminateAt: 1 })).toEqual({ warnAt: 1, terminateAt: 2 });
    expect(resolveRunGuardConfig('garbage')).toEqual({ warnAt: 3, terminateAt: 5 });
    expect(resolveRunGuardConfig({ warnAt: 'x', terminateAt: null })).toEqual({ warnAt: 3, terminateAt: 5 });
  });

  it('自定义阈值生效；快照导出与恢复保持计数', () => {
    const custom = new RunGuard({ warnAt: 1, terminateAt: 2 });
    expect(custom.inspect('exec_command', '{"command":"ls"}').action).toBe('block');
    expect(custom.inspect('exec_command', '{"command":"ls"}').action).toBe('terminate');

    const a = new RunGuard();
    a.inspect('read_file', '{"path":"a"}');
    a.inspect('read_file', '{"path":"a"}');
    const snap = a.snapshot();
    expect(snap.version).toBe(1);
    expect(Object.values(snap.counts)).toEqual([2]);
    const restored = new RunGuard();
    restored.restore(snap);
    // 恢复后第 3 次直接拦截，不会从头计数再次执行
    expect(restored.countOf('read_file', '{"path":"a"}')).toBe(2);
    expect(restored.inspect('read_file', '{"path":"a"}').action).toBe('block');
    // 非法快照忽略
    restored.restore({ version: 1, counts: { x: NaN as any } });
    restored.restore(null);
    restored.restore({} as any);
  });
});

// ---------------------------------------------------------------------------
// 4. agentDocs：AGENTS.md 分层发现
// ---------------------------------------------------------------------------
describe('agentDocs 工作区约定文档', () => {
  beforeEach(() => clearAgentDocsCache());

  it('根 AGENTS.md 优先；仅当 AGENTS.md 不存在时回退 CLAUDE.md；AGENTS.local.md 永不读取', () => {
    const ws = makeTmpWorkspace();
    fs.writeFileSync(path.join(ws, 'AGENTS.md'), 'ROOT-AGENTS 规则');
    fs.writeFileSync(path.join(ws, 'CLAUDE.md'), 'ROOT-CLAUDE 旧规则');
    fs.writeFileSync(path.join(ws, 'AGENTS.local.md'), 'SECRET-LOCAL 个人覆盖');
    const bundle = discoverAgentDocs(ws);
    expect(bundle.docs.map((d) => d.path)).toEqual(['AGENTS.md']);
    expect(bundle.docs[0].content).toBe('ROOT-AGENTS 规则');
    expect(bundle.docs[0].size).toBeGreaterThan(0);
    expect(bundle.chars).toBe('ROOT-AGENTS 规则'.length);
    expect(bundle.text).toContain('## 工作区约定文档');
    expect(bundle.text).toContain('ROOT-AGENTS 规则');
    expect(bundle.text).toContain('来源：工作区文件 AGENTS.md');
    expect(bundle.text).not.toContain('SECRET-LOCAL');
    expect(bundle.text).not.toContain('ROOT-CLAUDE');

    // 删除 AGENTS.md 后回退 CLAUDE.md
    fs.unlinkSync(path.join(ws, 'AGENTS.md'));
    clearAgentDocsCache();
    const fallback = discoverAgentDocs(ws);
    expect(fallback.docs.map((d) => d.path)).toEqual(['CLAUDE.md']);
    expect(fallback.docs[0].content).toBe('ROOT-CLAUDE 旧规则');
    expect(fallback.text).not.toContain('SECRET-LOCAL');

    // 仅有 AGENTS.local.md 时不读取，也无 CLAUDE.md 时为空
    fs.unlinkSync(path.join(ws, 'CLAUDE.md'));
    clearAgentDocsCache();
    const empty = discoverAgentDocs(ws);
    expect(empty.docs).toEqual([]);
    expect(empty.chars).toBe(0);
    expect(empty.text).toBe('');
  });

  it('嵌套 AGENTS.md 按「根 → 子目录」顺序加载；目标目录/文件都可触发祖先加载', () => {
    const ws = makeTmpWorkspace();
    fs.mkdirSync(path.join(ws, 'src', 'web'), { recursive: true });
    fs.writeFileSync(path.join(ws, 'AGENTS.md'), 'ROOT-DOC');
    fs.writeFileSync(path.join(ws, 'src', 'AGENTS.md'), 'SRC-DOC');
    fs.writeFileSync(path.join(ws, 'src', 'web', 'AGENTS.md'), 'WEB-DOC');
    fs.writeFileSync(path.join(ws, 'src', 'web', 'CLAUDE.md'), 'WEB-CLAUDE-IGNORED');

    const bundle = discoverAgentDocs(ws, { targetPath: path.join('src', 'web', 'runner.ts') });
    expect(bundle.docs.map((d) => d.path)).toEqual(['AGENTS.md', 'src/AGENTS.md', 'src/web/AGENTS.md']);
    const text = bundle.text;
    expect(text.indexOf('ROOT-DOC')).toBeGreaterThan(-1);
    expect(text.indexOf('ROOT-DOC')).toBeLessThan(text.indexOf('SRC-DOC'));
    expect(text.indexOf('SRC-DOC')).toBeLessThan(text.indexOf('WEB-DOC'));
    expect(text).not.toContain('WEB-CLAUDE-IGNORED');
    expect(bundle.docs[2].depth).toBe(2);

    expect(nestedAgentDocDirs(ws, 'src/web/runner.ts')).toEqual(['src', 'src/web']);
    expect(nestedAgentDocDirs(ws, 'src/web/')).toEqual(['src', 'src/web']);
    // 目录本身存在时（src/web 是目录）同样按目录处理
    expect(nestedAgentDocDirs(ws, path.join('src', 'web'))).toEqual(['src', 'src/web']);
    expect(nestedAgentDocDirs(ws, 'src/web/AGENTS.md')).toEqual(['src', 'src/web']);
    expect(nestedAgentDocDirs(ws, 'README.md')).toEqual([]);
  });

  it('绝对路径与 `..` 越界不会读取工作区外文档（仅保留根文档）', () => {
    const parent = makeTmpWorkspace();
    const ws = path.join(parent, 'ws');
    const outside = path.join(parent, 'outside');
    fs.mkdirSync(ws);
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(ws, 'AGENTS.md'), 'WS-ROOT');
    fs.writeFileSync(path.join(outside, 'AGENTS.md'), 'OUTSIDE-SECRET');

    const viaRelative = discoverAgentDocs(ws, { targetPath: path.join('..', 'outside', 'file.ts') });
    expect(viaRelative.docs.map((d) => d.path)).toEqual(['AGENTS.md']);
    expect(viaRelative.text).not.toContain('OUTSIDE-SECRET');

    const viaAbsolute = discoverAgentDocs(ws, { targetPath: path.join(outside, 'file.ts') });
    expect(viaAbsolute.docs.map((d) => d.path)).toEqual(['AGENTS.md']);
    expect(viaAbsolute.text).not.toContain('OUTSIDE-SECRET');

    const viaRootAbs = discoverAgentDocs(ws, { targetPath: path.join(ws, 'src', 'x.ts') });
    expect(viaRootAbs.docs.map((d) => d.path)).toEqual(['AGENTS.md']);

    // 路径辅助函数：前缀相似的兄弟目录不算工作区内
    expect(isPathInsideWorkspace(ws, path.join(ws, 'a.ts'))).toBe(true);
    expect(isPathInsideWorkspace(ws, ws)).toBe(true);
    expect(isPathInsideWorkspace(ws, outside)).toBe(false);
    expect(isPathInsideWorkspace(ws, path.join(parent, 'ws-evil', 'a.ts'))).toBe(false);
    expect(isPathInsideWorkspace(ws, path.join(ws, '..', 'outside', 'AGENTS.md'))).toBe(false);
    expect(nestedAgentDocDirs(ws, path.join(outside, 'x.ts'))).toEqual([]);
    expect(nestedAgentDocDirs(ws, '../outside/x.ts')).toEqual([]);
  });

  it('符号链接/junction 逃出工作区时拒绝读取', () => {
    const parent = makeTmpWorkspace();
    const ws = path.join(parent, 'ws');
    const outside = path.join(parent, 'outside');
    fs.mkdirSync(ws);
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(ws, 'AGENTS.md'), 'WS-ROOT');
    fs.writeFileSync(path.join(outside, 'AGENTS.md'), 'OUTSIDE-SECRET');
    try {
      fs.symlinkSync(outside, path.join(ws, 'linked'), 'junction');
    } catch {
      return; // 平台不支持时跳过
    }
    const bundle = discoverAgentDocs(ws, { targetPath: path.join('linked', 'file.ts') });
    expect(bundle.docs.map((d) => d.path)).toEqual(['AGENTS.md']);
    expect(bundle.text).not.toContain('OUTSIDE-SECRET');
  });

  it('总预算与单文件预算：超限即截断并标注，不超出预算', () => {
    const ws = makeTmpWorkspace();
    fs.mkdirSync(path.join(ws, 'sub'));
    fs.writeFileSync(path.join(ws, 'AGENTS.md'), 'A'.repeat(100));
    fs.writeFileSync(path.join(ws, 'sub', 'AGENTS.md'), 'B'.repeat(100));

    const totalLimited = discoverAgentDocs(ws, { targetPath: 'sub/x.ts', budgetChars: 130, maxFileChars: 1000 });
    expect(totalLimited.docs.map((d) => d.chars)).toEqual([100, 30]);
    expect(totalLimited.chars).toBe(130);
    expect(totalLimited.docs[1].truncated).toBe(true);
    expect(totalLimited.truncated).toBe(true);
    expect(totalLimited.text).toContain('已截断');
    expect(totalLimited.text).not.toContain('B'.repeat(31));

    // 单文件上限
    const fileLimited = discoverAgentDocs(ws, { targetPath: 'sub/x.ts', budgetChars: 12000, maxFileChars: 10 });
    expect(fileLimited.docs.map((d) => d.chars)).toEqual([10, 10]);
    expect(fileLimited.docs.every((d) => d.truncated)).toBe(true);
    expect(fileLimited.docs[0].originalChars).toBe(100);

    // 根文档已耗尽总预算时不再读取嵌套文档
    const rootOnly = discoverAgentDocs(ws, { targetPath: 'sub/x.ts', budgetChars: 50, maxFileChars: 1000 });
    expect(rootOnly.docs.map((d) => d.path)).toEqual(['AGENTS.md']);
    expect(rootOnly.docs[0].chars).toBe(50);
    expect(rootOnly.truncated).toBe(true);
  });

  it('内容缓存按 mtime+size 失效：文件修改后重新读取', () => {
    const ws = makeTmpWorkspace();
    fs.writeFileSync(path.join(ws, 'AGENTS.md'), 'VERSION-ONE');
    expect(discoverAgentDocs(ws).docs[0].content).toBe('VERSION-ONE');
    expect(discoverAgentDocs(ws).docs[0].content).toBe('VERSION-ONE');
    fs.writeFileSync(path.join(ws, 'AGENTS.md'), 'VERSION-TWO-LONGER');
    // 大小变化必然失效；若文件系统时间戳粒度较粗也不会读到旧内容
    expect(discoverAgentDocs(ws).docs[0].content).toBe('VERSION-TWO-LONGER');
  });

  it('discoverWorkspaceAgentDocs：扫描返回文档列表与合并字符数，跳过 node_modules', () => {
    const ws = makeTmpWorkspace();
    fs.mkdirSync(path.join(ws, 'src', 'web'), { recursive: true });
    fs.mkdirSync(path.join(ws, 'node_modules', 'pkg'), { recursive: true });
    fs.mkdirSync(path.join(ws, '.hidden'), { recursive: true });
    fs.writeFileSync(path.join(ws, 'AGENTS.md'), 'ROOT');
    fs.writeFileSync(path.join(ws, 'src', 'AGENTS.md'), 'SRC-1');
    fs.writeFileSync(path.join(ws, 'src', 'web', 'AGENTS.md'), 'WEB-22');
    fs.writeFileSync(path.join(ws, 'node_modules', 'AGENTS.md'), 'NM');
    fs.writeFileSync(path.join(ws, 'node_modules', 'pkg', 'AGENTS.md'), 'NM2');
    fs.writeFileSync(path.join(ws, '.hidden', 'AGENTS.md'), 'HIDDEN');
    const result = discoverWorkspaceAgentDocs(ws);
    expect(result.docs.map((d) => d.path).sort()).toEqual(['AGENTS.md', 'src/AGENTS.md', 'src/web/AGENTS.md']);
    expect(result.totalChars).toBe('ROOT'.length + 'SRC-1'.length + 'WEB-22'.length);
    expect(result.charBudget).toBe(AGENT_DOCS_BUDGET_CHARS);
    expect(result.truncated).toBe(false);
    const web = result.docs.find((d) => d.path === 'src/web/AGENTS.md')!;
    expect(web.size).toBe(6);
    expect(web.chars).toBe(6);
    expect(web.depth).toBe(2);
  });

  it('AgentDocTracker：根文档先注入、嵌套按需增量注入且不重复，共享预算', () => {
    const ws = makeTmpWorkspace();
    fs.mkdirSync(path.join(ws, 'src', 'web'), { recursive: true });
    fs.writeFileSync(path.join(ws, 'AGENTS.md'), 'ROOT-DOC');
    fs.writeFileSync(path.join(ws, 'src', 'AGENTS.md'), 'SRC-DOC');
    fs.writeFileSync(path.join(ws, 'src', 'web', 'AGENTS.md'), 'WEB-DOC');

    const tracker = new AgentDocTracker(ws);
    const root = tracker.injectForRoot();
    expect(root.docs.map((d) => d.path)).toEqual(['AGENTS.md']);
    expect(root.block).toContain('ROOT-DOC');
    expect(root.block).not.toContain('SRC-DOC');

    const web = tracker.injectForTarget(path.join('src', 'web', 'runner.ts'));
    expect(web.docs.map((d) => d.path)).toEqual(['src/AGENTS.md', 'src/web/AGENTS.md']);
    expect(web.block.indexOf('SRC-DOC')).toBeLessThan(web.block.indexOf('WEB-DOC'));
    expect(web.block).toContain('按需加载');
    expect(tracker.injectedPaths).toEqual(['AGENTS.md', 'src/AGENTS.md', 'src/web/AGENTS.md']);

    // 同一目标 / 子集再次访问：不重复注入
    expect(tracker.injectForTarget('src/web/other.ts').block).toBe('');
    expect(tracker.injectForTarget('src/index.ts').block).toBe('');
    // 更深的子目录：只补未注入的
    fs.mkdirSync(path.join(ws, 'src', 'web', 'deep'));
    fs.writeFileSync(path.join(ws, 'src', 'web', 'deep', 'AGENTS.md'), 'DEEP-DOC');
    fs.writeFileSync(path.join(ws, 'src', 'web', 'deep', 'a.ts'), '//');
    const deep = tracker.injectForTarget('src/web/deep/a.ts');
    expect(deep.docs.map((d) => d.path)).toEqual(['src/web/deep/AGENTS.md']);
    // 越界目标不读取任何新文档
    expect(tracker.injectForTarget('../outside/x.ts').block).toBe('');
  });

  it('AgentDocTracker：未先注入根时按需注入也保证根在前；预算跨根与嵌套共享', () => {
    const ws = makeTmpWorkspace();
    fs.mkdirSync(path.join(ws, 'sub'));
    fs.writeFileSync(path.join(ws, 'AGENTS.md'), 'R'.repeat(20));
    fs.writeFileSync(path.join(ws, 'sub', 'AGENTS.md'), 'S'.repeat(30));

    const ordered = new AgentDocTracker(ws);
    const first = ordered.injectForTarget('sub/file.ts');
    expect(first.docs.map((d) => d.path)).toEqual(['AGENTS.md', 'sub/AGENTS.md']);

    const limited = new AgentDocTracker(ws, { budgetChars: 25, maxFileChars: 100 });
    expect(limited.injectForTarget('sub/file.ts').docs.map((d) => [d.path, d.chars, d.truncated])).toEqual([
      ['AGENTS.md', 20, false],
      ['sub/AGENTS.md', 5, true],
    ]);
    expect(limited.usedChars).toBe(25);
    expect(limited.remainingChars).toBe(0);
  });

  it('工具名 → 目标路径提取与块格式化', () => {
    expect(agentDocsTargetForToolCall('read', '{"file_path":"src/a.ts"}')).toBe('src/a.ts');
    expect(agentDocsTargetForToolCall('write', JSON.stringify({ file_path: 'src/b.ts', content: 'x' }))).toBe('src/b.ts');
    expect(agentDocsTargetForToolCall('edit', { file_path: 'src/c.ts' })).toBe('src/c.ts');
    expect(agentDocsTargetForToolCall('code_context', '{"file":"src/d.ts"}')).toBe('src/d.ts');
    expect(agentDocsTargetForToolCall('glob', '{"pattern":"*.ts","path":"."}')).toBe('.');
    expect(agentDocsTargetForToolCall('bash', '{"command":"ls"}')).toBeNull();
    expect(agentDocsTargetForToolCall('read', '{broken')).toBeNull();
    expect(agentDocsTargetForToolCall('read', '{}')).toBeNull();
    expect(agentDocsTargetForToolCall('read', '{"file_path":"   "}')).toBeNull();
    expect(agentDocsTargetForToolCall('read_file', '{"path":"src/a.ts"}')).toBeNull();
    expect(agentDocsTargetForToolCall('list_dir', '{"path":"."}')).toBeNull();
    expect(formatAgentDocsBlock([])).toBe('');
  });
});

// ---------------------------------------------------------------------------
// 5. promptAssembly：稳定前缀 + 动态块在后
// ---------------------------------------------------------------------------
describe('promptAssembly 系统提示词拼装', () => {
  it('静态提示在前（稳定前缀不被改写），AGENTS.md 与记忆按顺序追加在后', () => {
    const staticPrompt = '## 角色\n你是 StarUp。\n\n## 安全\n不得泄露凭据。';
    const composed = composeSystemPrompt(staticPrompt, { agentDocs: 'DOCS-BLOCK', memory: 'MEMORY-BLOCK' });
    expect(composed.startsWith(staticPrompt + '\n\n')).toBe(true);
    expect(composed).toBe(`${staticPrompt}\n\nDOCS-BLOCK\n\nMEMORY-BLOCK`);
    expect(systemPromptSectionOrder(staticPrompt, { agentDocs: 'DOCS-BLOCK', memory: 'MEMORY-BLOCK' })).toEqual([
      'static',
      'agentDocs',
      'memory',
    ]);
    // 动态块变化不影响静态前缀（KV / prompt cache 可复用前缀）
    const changed = composeSystemPrompt(staticPrompt, { agentDocs: 'DOCS-BLOCK', memory: 'MEMORY-V2' });
    expect(changed.startsWith(staticPrompt)).toBe(true);
    const idxStaticEnd = staticPrompt.length;
    expect(changed.slice(0, idxStaticEnd)).toBe(composed.slice(0, idxStaticEnd));
  });

  it('空动态块被跳过；仅静态时原样返回；不再自动注入 repoMap', () => {
    const staticPrompt = 'STATIC-PROMPT';
    expect(composeSystemPrompt(staticPrompt)).toBe(staticPrompt);
    expect(composeSystemPrompt(staticPrompt, { agentDocs: '', memory: '   ' })).toBe(staticPrompt);
    expect(composeSystemPrompt(staticPrompt, { agentDocs: '  DOCS  ', memory: '', extra: ['', 'EXTRA'] })).toBe(
      `${staticPrompt}\n\nDOCS\n\nEXTRA`
    );
    const composed = composeSystemPrompt(staticPrompt, { agentDocs: 'DOCS', memory: 'MEM' });
    expect(composed).not.toContain('仓库地图');
    expect(systemPromptSectionOrder(staticPrompt, {})).toEqual(['static']);
  });
});
