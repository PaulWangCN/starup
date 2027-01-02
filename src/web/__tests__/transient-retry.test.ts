/**
 * 瞬时网络错误自动重试 1 次测试（不发真实网络请求；端到端用例只连本机模拟供应商）：
 * - 纯逻辑 withTransientNetworkRetry：瞬时错误重试 1 次成功 / 重试仍失败抛出 / 非瞬时错误不重试 /
 *   中止与停止不重试 / 等待可被 signal 立即打断
 * - 真实 HTTP 链路：首次连接被对端断开（fetch failed）后自动重试一次并成功输出，不落错误消息
 */
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import {
  TRANSIENT_RETRY_DELAY_ENV,
  TRANSIENT_RETRY_DELAY_MS,
  TRANSIENT_RETRY_MAX_RETRIES,
  LLMHttpError,
  isTransientNetworkError,
  resolveTransientRetryDelayMs,
  sleepAbortable,
  withTransientNetworkRetry,
} from '../../core/llm/requestPolicy';
import { RunningWebServer, startWebServer } from '../server';

// ---------------------------------------------------------------------------
// 纯逻辑：withTransientNetworkRetry
// ---------------------------------------------------------------------------

function fetchFailedError(): any {
  const cause: any = new Error('Connect Timeout Error (attempted address: example.invalid:443, timeout: 10000ms)');
  cause.code = 'UND_ERR_CONNECT_TIMEOUT';
  const err: any = new TypeError('fetch failed');
  err.cause = cause;
  return err;
}

describe('withTransientNetworkRetry', () => {
  test('默认参数：最多重试 1 次，等待 4000ms', () => {
    expect(TRANSIENT_RETRY_MAX_RETRIES).toBe(1);
    expect(TRANSIENT_RETRY_DELAY_MS).toBe(4000);
  });

  test('瞬时网络错误第 1 次失败、第 2 次成功：最终成功且只重试一次', async () => {
    let calls = 0;
    const retries: any[] = [];
    const result = await withTransientNetworkRetry(
      async () => {
        calls += 1;
        if (calls === 1) throw fetchFailedError();
        return 'ok';
      },
      { delayMs: 1, onRetry: (info) => retries.push(info) }
    );
    expect(result).toBe('ok');
    expect(calls).toBe(2);
    expect(retries).toHaveLength(1);
    expect(retries[0].attempt).toBe(1);
    expect(retries[0].maxRetries).toBe(1);
    expect(retries[0].delayMs).toBe(1);
    expect(isTransientNetworkError(retries[0].error)).toBe(true);
  });

  test('重试仍失败：不再继续，抛出最后一次的错误（共 2 次调用）', async () => {
    let calls = 0;
    const first = fetchFailedError();
    const second = fetchFailedError();
    second.message = 'fetch failed (second)';
    await expect(
      withTransientNetworkRetry(
        async () => {
          calls += 1;
          throw calls === 1 ? first : second;
        },
        { delayMs: 1 }
      )
    ).rejects.toBe(second);
    expect(calls).toBe(2);
  });

  test('非瞬时错误（401 鉴权/HTTP 错误）不重试，立即抛出', async () => {
    let calls = 0;
    const authError = new LLMHttpError('401 Unauthorized: invalid api key', { status: 401 });
    const retries: any[] = [];
    await expect(
      withTransientNetworkRetry(
        async () => {
          calls += 1;
          throw authError;
        },
        { delayMs: 1, onRetry: (info) => retries.push(info) }
      )
    ).rejects.toBe(authError);
    expect(calls).toBe(1);
    expect(retries).toHaveLength(0);
  });

  test('中止类错误（AbortError / CanceledError）不重试，原样抛出', async () => {
    for (const make of [
      () => Object.assign(new Error('aborted'), { name: 'AbortError' }),
      () => Object.assign(new Error('canceled'), { name: 'CanceledError' }),
      () => Object.assign(new Error('canceled'), { code: 'ERR_CANCELED' }),
    ]) {
      let calls = 0;
      const err = make();
      await expect(
        withTransientNetworkRetry(
          async () => {
            calls += 1;
            throw err;
          },
          { delayMs: 1 }
        )
      ).rejects.toBe(err);
      expect(calls).toBe(1);
    }
  });

  test('用户已请求停止（isStopped）时不重试，原样抛出', async () => {
    let calls = 0;
    const err = fetchFailedError();
    await expect(
      withTransientNetworkRetry(
        async () => {
          calls += 1;
          throw err;
        },
        { delayMs: 1, isStopped: () => true }
      )
    ).rejects.toBe(err);
    expect(calls).toBe(1);
  });

  test('等待期间 signal 中止：立即以 AbortError 结束，不再发起重试', async () => {
    const ac = new AbortController();
    let calls = 0;
    const started = Date.now();
    const pending = withTransientNetworkRetry(
      async () => {
        calls += 1;
        setTimeout(() => ac.abort(), 15);
        throw fetchFailedError();
      },
      { delayMs: 10_000, signal: ac.signal }
    );
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(calls).toBe(1);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  test('等待期间收到停止请求：等待结束后不再重试，以 AbortError 结束', async () => {
    let calls = 0;
    let stopChecks = 0;
    let err: any;
    try {
      await withTransientNetworkRetry(
        async () => {
          calls += 1;
          throw fetchFailedError();
        },
        {
          delayMs: 5,
          // 第 1 次（决定是否重试前）未停止；等待结束后的第 2 次检查发现已停止
          isStopped: () => {
            stopChecks += 1;
            return stopChecks > 1;
          },
        }
      );
    } catch (e) {
      err = e;
    }
    expect(calls).toBe(1);
    expect(stopChecks).toBeGreaterThanOrEqual(2);
    expect(err?.name).toBe('AbortError');
  });

  test('sleepAbortable 在 signal 已中止时立即 reject AbortError', async () => {
    const ac = new AbortController();
    ac.abort();
    await expect(sleepAbortable(10_000, ac.signal)).rejects.toMatchObject({ name: 'AbortError' });
  });

  test('resolveTransientRetryDelayMs 读取环境变量覆盖，非法值回退默认', () => {
    const prev = process.env[TRANSIENT_RETRY_DELAY_ENV];
    try {
      delete process.env[TRANSIENT_RETRY_DELAY_ENV];
      expect(resolveTransientRetryDelayMs()).toBe(TRANSIENT_RETRY_DELAY_MS);
      process.env[TRANSIENT_RETRY_DELAY_ENV] = '25';
      expect(resolveTransientRetryDelayMs()).toBe(25);
      process.env[TRANSIENT_RETRY_DELAY_ENV] = '0';
      expect(resolveTransientRetryDelayMs()).toBe(0);
      process.env[TRANSIENT_RETRY_DELAY_ENV] = 'not-a-number';
      expect(resolveTransientRetryDelayMs()).toBe(TRANSIENT_RETRY_DELAY_MS);
    } finally {
      if (prev === undefined) delete process.env[TRANSIENT_RETRY_DELAY_ENV];
      else process.env[TRANSIENT_RETRY_DELAY_ENV] = prev;
    }
  });
});

// ---------------------------------------------------------------------------
// 端到端：首次请求连接被对端断开（fetch failed）后自动重试一次并成功
// ---------------------------------------------------------------------------

jest.setTimeout(60000);

interface MockReply {
  /** reset=true 时直接断开连接（模拟瞬时网络错误），不返回任何响应。 */
  reset?: boolean;
  text?: string;
}

let mockServer: http.Server;
let mockPort = 0;
let queue: MockReply[] = [];
let requestCount = 0;

function sseText(text: string): string {
  const chunk = (delta: any, finish: string | null, extra: any = {}) =>
    `data: ${JSON.stringify({
      id: 'chatcmpl-mock',
      object: 'chat.completion.chunk',
      created: 1,
      model: 'mock-model',
      choices: [{ index: 0, delta, finish_reason: finish }],
      ...extra,
    })}\n\n`;
  return [
    chunk({ role: 'assistant', content: text }, null),
    chunk({}, 'stop', { usage: { prompt_tokens: 12, completion_tokens: 6, total_tokens: 18 } }),
    'data: [DONE]\n\n',
  ].join('');
}

async function startMockProvider(): Promise<void> {
  mockServer = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(Buffer.from(c)));
    req.on('end', () => {
      requestCount += 1;
      const reply = queue.shift() ?? { text: '默认回复' };
      if (reply.reset) {
        // 模拟连接被对端中途断开：undici 侧表现为 TypeError: fetch failed。
        req.socket.destroy();
        return;
      }
      res.statusCode = 200;
      res.setHeader('content-type', 'text/event-stream; charset=utf-8');
      res.setHeader('cache-control', 'no-cache');
      res.end(sseText(reply.text ?? '默认回复'));
    });
  });
  await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', () => resolve()));
  mockPort = (mockServer.address() as any).port;
}

async function stopMockProvider(): Promise<void> {
  (mockServer as any).closeAllConnections?.();
  await new Promise<void>((resolve) => mockServer.close(() => resolve()));
}

let tmpBase = '';
const servers: RunningWebServer[] = [];

async function api(
  srv: RunningWebServer,
  method: string,
  urlPath: string,
  body?: any
): Promise<{ status: number; data: any }> {
  const res = await fetch(srv.url + urlPath, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data: any = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  return { status: res.status, data };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor<T>(
  label: string,
  fn: () => T | undefined | false | Promise<T | undefined | false>,
  timeoutMs = 45000,
  everyMs = 30
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value as T;
    await sleep(everyMs);
  }
  throw new Error(`等待超时：${label}`);
}

const ENV_KEYS = ['STARUP_LLM_MAX_RETRIES', TRANSIENT_RETRY_DELAY_ENV];
const ORIGINAL_ENV: Record<string, string | undefined> = {};

beforeAll(async () => {
  for (const key of ENV_KEYS) ORIGINAL_ENV[key] = process.env[key];
  tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'starup-transient-retry-'));
  await startMockProvider();
});

afterAll(async () => {
  for (const key of ENV_KEYS) {
    if (ORIGINAL_ENV[key] === undefined) delete process.env[key];
    else process.env[key] = ORIGINAL_ENV[key];
  }
  await stopMockProvider();
  try {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  } catch {
    /* Windows 偶发占用，临时目录失败不影响结论 */
  }
});

beforeEach(() => {
  queue = [];
  requestCount = 0;
});

afterEach(async () => {
  while (servers.length > 0) {
    const srv = servers.pop()!;
    try {
      await srv.close();
    } catch {
      /* ignore */
    }
  }
});

interface SseCollector {
  text: () => string;
  events: () => any[];
  stop: () => void;
}

async function openSessionEvents(srv: RunningWebServer, sessionId: string): Promise<SseCollector> {
  const ac = new AbortController();
  const res = await fetch(`${srv.url}/api/sessions/${sessionId}/events?after=0`, { signal: ac.signal });
  if (res.status !== 200) throw new Error(`SSE 握手失败：${res.status}`);
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  void (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
      }
    } catch {
      /* 主动中止 */
    }
  })();
  const events = () => {
    const list: any[] = [];
    for (const block of buffer.split('\n\n')) {
      for (const line of block.split('\n')) {
        if (!line.startsWith('data: ')) continue;
        try {
          list.push(JSON.parse(line.slice(6)));
        } catch {
          /* ignore */
        }
      }
    }
    return list;
  };
  return { text: () => buffer, events, stop: () => ac.abort() };
}

describe('runner 瞬时网络错误自动重试', () => {
  test('首次请求连接被断开（fetch failed）后自动重试 1 次并成功，不落错误消息', async () => {
    process.env.STARUP_LLM_MAX_RETRIES = '0';
    process.env[TRANSIENT_RETRY_DELAY_ENV] = '20';
    const srv = await startWebServer({ port: 0, host: '127.0.0.1', dataDir: path.join(tmpBase, 'data'), apiOnly: true });
    servers.push(srv);
    const wsPath = path.join(tmpBase, 'ws');
    fs.mkdirSync(wsPath, { recursive: true });
    const ws = await api(srv, 'POST', '/api/workspaces', { path: wsPath });
    expect(ws.status).toBe(201);
    const provider = await api(srv, 'POST', '/api/providers', {
      name: '瞬时错误模拟供应商',
      provider: 'openai',
      baseUrl: `http://127.0.0.1:${mockPort}/v1`,
      apiKey: 'sk-mock-transient-test',
      defaultModel: 'mock-model',
      models: [{ id: 'mock-model', source: 'manual' }],
      maxTokens: 512,
    });
    expect(provider.status).toBe(201);
    const session = await api(srv, 'POST', '/api/sessions', {
      workspaceId: ws.data.workspace.id,
      agentId: 'builtin-assistant',
      title: '瞬时网络重试测试',
      isolation: false,
    });
    expect(session.status).toBe(201);
    const sessionId = session.data.session.id;

    // 第 1 次调用直接断连（瞬时网络错误），第 2 次正常返回。
    const sse = await openSessionEvents(srv, sessionId);
    try {
      await waitFor('SSE 握手', () => sse.text().includes('connected'));
      queue.push({ reset: true }, { text: '重试后成功输出。' });
      const send = await api(srv, 'POST', `/api/sessions/${sessionId}/messages`, { content: '你好' });
      expect([201, 202]).toContain(send.status);

      const done = await waitFor(
        '对话正常结束',
        async () => {
          const m = await api(srv, 'GET', `/api/sessions/${sessionId}/messages`);
          const assistants = (m.data.messages || []).filter((x: any) => x.role === 'assistant');
          return !m.data.running && assistants.length > 0 ? m.data : undefined;
        },
        30000
      );
      const assistants = done.messages.filter((x: any) => x.role === 'assistant');
      const final = assistants[assistants.length - 1];
      expect(String(final.content || '')).toContain('重试后成功输出。');
      // 重试成功不应落错误消息，也不残留半截输出。
      expect(done.messages.filter((x: any) => x.role === 'error')).toHaveLength(0);
      expect(String(final.content || '')).not.toContain('重试后成功输出。重试后成功输出。');
      // 请求次数：1 次断连 + 1 次重试成功（内部重试已由 STARUP_LLM_MAX_RETRIES=0 关闭）。
      expect(requestCount).toBe(2);
      // SSE：自动重试对前端可见（model_retry 事件），且本轮以正常结束收口。
      await waitFor('SSE 出现 model_retry 与 run_end', () => {
        const types = sse.events().map((e: any) => e.type);
        return types.includes('model_retry') && types.includes('run_end');
      });
      const retryEvt = sse.events().find((e: any) => e.type === 'model_retry');
      expect(retryEvt).toMatchObject({ attempt: 1, maxRetries: 1 });
      expect(typeof retryEvt.message).toBe('string');
      expect(retryEvt.message).toContain('自动重试');
      expect(sse.events().some((e: any) => e.type === 'text_delta' && String(e.delta).includes('重试后成功输出。'))).toBe(true);
    } finally {
      sse.stop();
    }
  });
});
