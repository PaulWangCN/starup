/**
 * 对话体验增强测试（不访问外网、不调用真实大模型）：
 * - 思考强度在 OpenAI 兼容 / Anthropic / Gemini / Ollama 协议间的纯映射
 * - 会话级思考强度接口与会话隔离
 * - SSE 实时推送 token 用量与上下文占比；消息接口返回会话/单轮用量快照
 * - 推理模型只输出思考、或正文被长度截断时同轮自动续写并合并为一条完整回复
 * - 最大推理轮数默认 120、可配置（8–500）并真正生效
 */
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { startWebServer, RunningWebServer } from '../server';
import {
  DEFAULT_MAX_ITERATIONS,
  MAX_ITERATIONS_SETTING_KEY,
  MAX_MAX_ITERATIONS,
  MIN_MAX_ITERATIONS,
  resolveMaxIterations,
} from '../runner';
import {
  applyAnthropicThinking,
  applyGeminiThinking,
  applyOpenAIReasoning,
  mapAnthropicStopReason,
  mapGeminiFinishReason,
  mapOllamaDoneReason,
  ollamaThinkValue,
} from '../../core/llm/reasoning';

jest.setTimeout(60000);

// ---------------------------------------------------------------------------
// 模拟 OpenAI 兼容供应商
// ---------------------------------------------------------------------------

interface MockReply {
  sseText: string;
}

let mockServer: http.Server;
let mockPort = 0;
let queue: MockReply[] = [];
let received: any[] = [];
let fallbackFactory: (index: number) => MockReply = () => textReply('默认回复');

function chunk(delta: any, finish: string | null = null, extra: any = {}): string {
  return `data: ${JSON.stringify({
    id: 'chatcmpl-mock',
    object: 'chat.completion.chunk',
    created: 1,
    model: 'mock-model',
    choices: [{ index: 0, delta, finish_reason: finish }],
    ...extra,
  })}\n\n`;
}

function textReply(text: string, finish: 'stop' | 'length' = 'stop', reasoning?: string): MockReply {
  const parts: string[] = [];
  if (reasoning) parts.push(chunk({ role: 'assistant', reasoning_content: reasoning }, null));
  parts.push(chunk({ role: 'assistant', content: text }, null));
  parts.push(chunk({}, finish, { usage: { prompt_tokens: 12, completion_tokens: 6, total_tokens: 18 } }));
  parts.push('data: [DONE]\n\n');
  return { sseText: parts.join('') };
}

function reasoningOnlyReply(reasoning: string): MockReply {
  return {
    sseText: [
      chunk({ role: 'assistant', reasoning_content: reasoning }, null),
      chunk({}, 'length', { usage: { prompt_tokens: 12, completion_tokens: 6, total_tokens: 18 } }),
      'data: [DONE]\n\n',
    ].join(''),
  };
}

function toolCallReply(id: string, name: string, args: any): MockReply {
  return {
    sseText: [
      chunk({ role: 'assistant', tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: '' } }] }, null),
      chunk({ tool_calls: [{ index: 0, function: { arguments: JSON.stringify(args) } }] }, null),
      chunk({}, 'tool_calls', { usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 } }),
      'data: [DONE]\n\n',
    ].join(''),
  };
}

async function startMockProvider(): Promise<void> {
  mockServer = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(Buffer.from(c)));
    req.on('end', () => {
      let parsed: any = null;
      try {
        parsed = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      } catch {
        parsed = {};
      }
      const index = received.length;
      received.push({ url: req.url, body: parsed });
      const reply = queue.shift() ?? fallbackFactory(index);
      res.statusCode = 200;
      res.setHeader('content-type', 'text/event-stream; charset=utf-8');
      res.setHeader('cache-control', 'no-cache');
      res.end(reply.sseText);
    });
  });
  await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', () => resolve()));
  mockPort = (mockServer.address() as any).port;
}

async function stopMockProvider(): Promise<void> {
  (mockServer as any).closeAllConnections?.();
  await new Promise<void>((resolve) => mockServer.close(() => resolve()));
}

// ---------------------------------------------------------------------------
// 服务与 API 辅助
// ---------------------------------------------------------------------------

let tmpBase = '';
const servers: RunningWebServer[] = [];

async function api(srv: RunningWebServer, method: string, urlPath: string, body?: any): Promise<{ status: number; data: any }> {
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

async function startServer(tag: string): Promise<RunningWebServer> {
  const dataDir = path.join(tmpBase, `${tag}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
  fs.mkdirSync(dataDir, { recursive: true });
  const srv = await startWebServer({ port: 0, host: '127.0.0.1', dataDir, apiOnly: true });
  servers.push(srv);
  return srv;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor<T>(label: string, fn: () => T | undefined | false, timeoutMs = 20000, everyMs = 40): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastErr: any;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value as T;
    } catch (e) {
      lastErr = e;
    }
    await sleep(everyMs);
  }
  throw new Error(`等待超时：${label}${lastErr ? `（${lastErr?.message || lastErr}）` : ''}`);
}

interface SseCollector {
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
  return { events, stop: () => ac.abort() };
}

async function bootstrapChat(srv: RunningWebServer, root: string): Promise<{ workspaceId: string; sessionId: string }> {
  const wsPath = path.join(root, 'ws');
  fs.mkdirSync(wsPath, { recursive: true });
  const ws = await api(srv, 'POST', '/api/workspaces', { path: wsPath });
  if (ws.status !== 201) throw new Error(`创建工作区失败：${ws.status} ${JSON.stringify(ws.data)}`);
  const provider = await api(srv, 'POST', '/api/providers', {
    name: '对话体验模拟供应商',
    provider: 'openai',
    baseUrl: `http://127.0.0.1:${mockPort}/v1`,
    apiKey: 'sk-mock-chat-experience',
    defaultModel: 'mock-model',
    models: [{ id: 'mock-model', source: 'manual' }],
    maxTokens: 512,
  });
  if (provider.status !== 201) throw new Error(`创建模型配置失败：${provider.status} ${JSON.stringify(provider.data)}`);
  const session = await api(srv, 'POST', '/api/sessions', {
    workspaceId: ws.data.workspace.id,
    agentId: 'builtin-assistant',
    title: '对话体验测试',
    isolation: false,
  });
  if (session.status !== 201) throw new Error(`创建会话失败：${session.status} ${JSON.stringify(session.data)}`);
  return { workspaceId: ws.data.workspace.id, sessionId: session.data.session.id };
}

async function sendAndWait(
  srv: RunningWebServer,
  sessionId: string,
  content: string
): Promise<{ runId: string; events: any[]; end: any; view: any }> {
  const sse = await openSessionEvents(srv, sessionId);
  const res = await api(srv, 'POST', `/api/sessions/${sessionId}/messages`, { content });
  expect(res.status).toBe(202);
  const runId = res.data.runId;
  const end = await waitFor('run_end', () => sse.events().find((e) => e.type === 'run_end' && e.runId === runId));
  // 给收尾的用量与 refresh 广播一点时间
  await sleep(50);
  const events = sse.events();
  sse.stop();
  const view = await api(srv, 'GET', `/api/sessions/${sessionId}/messages`);
  expect(view.status).toBe(200);
  return { runId, events, end, view: view.data };
}

const ORIGINAL_ENV: Record<string, string | undefined> = {};
const ENV_KEYS = ['STARUP_LLM_PROVIDER_CONCURRENCY'];

beforeAll(async () => {
  for (const key of ENV_KEYS) ORIGINAL_ENV[key] = process.env[key];
  process.env.STARUP_LLM_PROVIDER_CONCURRENCY = '3';
  tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'starup-chat-exp-'));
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
  received = [];
  fallbackFactory = () => textReply('默认回复');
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

// ---------------------------------------------------------------------------
// 纯函数：思考强度协议映射
// ---------------------------------------------------------------------------

describe('reasoning effort 协议映射', () => {
  test('OpenAI 兼容：DeepSeek / OpenRouter / 通义 / 通用网关 / OpenAI 推理模型', () => {
    const dsOn: any = {};
    expect(applyOpenAIReasoning(dsOn, { provider: 'deepseek', model: 'deepseek-reasoner' }, 'high')).toEqual(['thinking']);
    expect(dsOn.thinking).toEqual({ type: 'enabled' });
    const dsOff: any = {};
    applyOpenAIReasoning(dsOff, { provider: 'custom', model: 'deepseek-v4', baseUrl: 'https://api.deepseek.com/v1' }, 'off');
    expect(dsOff.thinking).toEqual({ type: 'disabled' });

    const orHigh: any = {};
    expect(applyOpenAIReasoning(orHigh, { provider: 'openrouter', model: 'x/y' }, 'medium')).toEqual(['reasoning']);
    expect(orHigh.reasoning).toEqual({ effort: 'medium' });
    const orOff: any = {};
    applyOpenAIReasoning(orOff, { provider: 'openrouter', model: 'x/y' }, 'off');
    expect(orOff.reasoning).toEqual({ enabled: false });

    const dash: any = {};
    expect(applyOpenAIReasoning(dash, { provider: 'alibaba-cn', model: 'qwen3' }, 'low')).toEqual(['enable_thinking']);
    expect(dash.enable_thinking).toBe(true);

    const genericAuto: any = {};
    expect(applyOpenAIReasoning(genericAuto, { provider: 'custom', model: 'mock-model' }, 'auto')).toEqual([]);
    expect(genericAuto).toEqual({});
    const genericOff: any = {};
    expect(applyOpenAIReasoning(genericOff, { provider: 'custom', model: 'mock-model' }, 'off')).toEqual([]);
    expect(genericOff).toEqual({});
    const genericHigh: any = {};
    expect(applyOpenAIReasoning(genericHigh, { provider: 'custom', model: 'mock-model' }, 'high')).toEqual(['reasoning_effort']);
    expect(genericHigh.reasoning_effort).toBe('high');

    const gpt5Off: any = {};
    applyOpenAIReasoning(gpt5Off, { provider: 'openai', model: 'gpt-5' }, 'off');
    expect(gpt5Off.reasoning_effort).toBe('minimal');
    const o3Off: any = {};
    applyOpenAIReasoning(o3Off, { provider: 'openai', model: 'o3-mini' }, 'off');
    expect(o3Off.reasoning_effort).toBeUndefined();
    const o3Low: any = {};
    applyOpenAIReasoning(o3Low, { provider: 'custom', model: 'o4-mini' }, 'low');
    expect(o3Low.reasoning_effort).toBe('low');
  });

  test('Anthropic / Gemini / Ollama 与结束原因归一', () => {
    const anth: any = { max_tokens: 4096, temperature: 0.7, top_p: 0.9 };
    applyAnthropicThinking(anth, 'high');
    expect(anth.thinking).toEqual({ type: 'enabled', budget_tokens: 6144 });
    expect(anth.max_tokens).toBe(8192);
    expect(anth.temperature).toBeUndefined();
    expect(anth.top_p).toBeUndefined();
    const anthOff: any = { max_tokens: 8192 };
    applyAnthropicThinking(anthOff, 'off');
    expect(anthOff.thinking).toEqual({ type: 'disabled' });
    const anthAuto: any = { max_tokens: 4096 };
    applyAnthropicThinking(anthAuto, 'auto');
    expect(anthAuto).toEqual({ max_tokens: 4096 });

    const gem: any = {};
    applyGeminiThinking(gem, 'medium');
    expect(gem.thinkingConfig).toEqual({ thinkingBudget: 4096, includeThoughts: true });
    const gemOff: any = {};
    applyGeminiThinking(gemOff, 'off');
    expect(gemOff.thinkingConfig).toEqual({ thinkingBudget: 0 });

    expect(ollamaThinkValue('qwen3:8b', 'auto')).toBeUndefined();
    expect(ollamaThinkValue('qwen3:8b', 'off')).toBe(false);
    expect(ollamaThinkValue('qwen3:8b', 'high')).toBe(true);
    expect(ollamaThinkValue('gpt-oss:20b', 'low')).toBe('low');

    expect(mapAnthropicStopReason('max_tokens')).toBe('length');
    expect(mapAnthropicStopReason('end_turn')).toBe('stop');
    expect(mapGeminiFinishReason('MAX_TOKENS')).toBe('length');
    expect(mapGeminiFinishReason('SAFETY')).toBe('content_filter');
    expect(mapOllamaDoneReason('length')).toBe('length');
    expect(mapOllamaDoneReason('stop')).toBe('stop');
  });

  test('resolveMaxIterations：默认 120，可配置并钳制在 8–500', () => {
    expect(DEFAULT_MAX_ITERATIONS).toBe(120);
    const fake = (value: string | null) => ({ getSetting: (key: string) => (key === MAX_ITERATIONS_SETTING_KEY ? value : null) });
    expect(resolveMaxIterations(fake(null))).toBe(120);
    expect(resolveMaxIterations(fake('abc'))).toBe(120);
    expect(resolveMaxIterations(fake('24'))).toBe(24);
    expect(resolveMaxIterations(fake('3'))).toBe(MIN_MAX_ITERATIONS);
    expect(resolveMaxIterations(fake('9999'))).toBe(MAX_MAX_ITERATIONS);
  });
});

// ---------------------------------------------------------------------------
// 集成：实时用量、思考强度、自动续写、最大轮次
// ---------------------------------------------------------------------------

describe('对话实时用量与思考强度', () => {
  test('SSE 推送 usage 事件、消息接口返回用量快照，思考强度随请求生效且仅影响该会话', async () => {
    const srv = await startServer('usage');
    const { sessionId } = await bootstrapChat(srv, tmpBase);

    queue = [textReply('你好，我是 StarUp'), textReply('第二轮回复'), textReply('关闭思考后的回复')];
    const first = await sendAndWait(srv, sessionId, '第一轮');
    expect(first.end.status).toBe('completed');
    // 请求体：显式要求流式 usage（OpenAI 兼容协议）
    expect(received[0].body.stream).toBe(true);
    expect(received[0].body.stream_options).toEqual({ include_usage: true });
    expect(received[0].body.reasoning_effort).toBeUndefined();

    const usageEvents = first.events.filter((e) => e.type === 'usage');
    expect(usageEvents.length).toBeGreaterThanOrEqual(2);
    const last = usageEvents[usageEvents.length - 1].usage;
    expect(last.session.totalTokens).toBe(18);
    expect(last.session.calls).toBe(1);
    expect(last.run.totalTokens).toBe(18);
    expect(last.runId).toBe(first.runId);
    expect(last.lastCall.model).toBe('mock-model');
    expect(last.context.contextWindow).toBeGreaterThan(0);
    expect(typeof last.context.contextPercent).toBe('number');
    expect(last.context.estimatedTokens).toBeGreaterThan(0);

    expect(first.view.usage.session.totalTokens).toBe(18);
    expect(first.view.usage.run.totalTokens).toBe(18);
    expect(first.view.usage.lastCall.model).toBe('mock-model');
    expect(first.view.session.thinkingEffort).toBe('auto');
    const assistant = [...first.view.messages].reverse().find((m: any) => m.role === 'assistant');
    expect(assistant.content).toBe('你好，我是 StarUp');
    expect(assistant.finishReason).toBe('stop');

    // 思考强度：非法值 400 / 不存在 404 / 合法值持久化
    expect((await api(srv, 'POST', `/api/sessions/${sessionId}/thinking`, { effort: 'max' })).status).toBe(400);
    expect((await api(srv, 'POST', `/api/sessions/no-such/thinking`, { effort: 'high' })).status).toBe(404);
    const setHigh = await api(srv, 'POST', `/api/sessions/${sessionId}/thinking`, { effort: 'high' });
    expect(setHigh.status).toBe(200);
    expect(setHigh.data.session.thinkingEffort).toBe('high');
    expect((await api(srv, 'GET', `/api/sessions/${sessionId}`)).data.session.thinkingEffort).toBe('high');

    // 第二轮：high 生效，本轮 run 用量独立累计，会话累计叠加
    const second = await sendAndWait(srv, sessionId, '第二轮');
    expect(second.end.status).toBe('completed');
    expect(received[1].body.reasoning_effort).toBe('high');
    const last2 = second.view.usage;
    expect(last2.run.totalTokens).toBe(18);
    expect(last2.run.calls).toBe(1);
    expect(last2.session.totalTokens).toBe(36);
    expect(last2.session.calls).toBe(2);

    // 关闭思考：OpenAI 兼容非 GPT-5 模型不发送该字段
    const setOff = await api(srv, 'POST', `/api/sessions/${sessionId}/thinking`, { effort: 'off' });
    expect(setOff.status).toBe(200);
    expect(setOff.data.session.thinkingEffort).toBe('off');
    const third = await sendAndWait(srv, sessionId, '第三轮');
    expect(third.end.status).toBe('completed');
    expect(received[2].body.reasoning_effort).toBeUndefined();
    expect(third.view.usage.session.totalTokens).toBe(54);

    // 会话隔离：另一个会话默认仍是 auto
    const other = await api(srv, 'POST', '/api/sessions', {
      workspaceId: (await api(srv, 'GET', '/api/sessions/' + sessionId)).data.session.workspaceId,
      agentId: 'builtin-assistant',
      title: '另一个会话',
      isolation: false,
    });
    expect(other.status).toBe(201);
    expect(other.data.session.thinkingEffort).toBe('auto');
  });

  test('推理模型只输出思考时同轮自动续写，最终只落一条完整回复', async () => {
    const srv = await startServer('continue-thinking');
    const { sessionId } = await bootstrapChat(srv, tmpBase);
    queue = [reasoningOnlyReply('先分析一下用户的问题……'), textReply('这是最终答复。')];
    const r = await sendAndWait(srv, sessionId, '帮我回答一个问题');
    expect(r.end.status).toBe('completed');
    expect(received).toHaveLength(2);
    // 第二次请求带上了续写提示，且仍是同一轮工具循环
    const secondMessages = received[1].body.messages as any[];
    expect(secondMessages.some((m) => m.role === 'system' && /只输出了思考过程/.test(String(m.content)))).toBe(true);
    const assistants = r.view.messages.filter((m: any) => m.role === 'assistant');
    expect(assistants).toHaveLength(1);
    expect(assistants[0].content).toBe('这是最终答复。');
    expect(assistants[0].reasoning).toContain('先分析一下用户的问题');
    expect(assistants[0].finishReason).toBe('stop');
    // 自动续写提示不进入可见消息记录
    expect(r.view.messages.some((m: any) => /只输出了思考过程/.test(String(m.content)))).toBe(false);
    expect(r.view.messages.some((m: any) => m.role === 'error')).toBe(false);
    expect(r.view.messages.filter((m: any) => m.role === 'user')).toHaveLength(1);
    // 用量覆盖两次模型调用
    expect(r.view.usage.run.calls).toBe(2);
    expect(r.view.usage.run.totalTokens).toBe(36);
  });

  test('正文被长度上限截断时自动续写并拼接为同一条回复', async () => {
    const srv = await startServer('continue-length');
    const { sessionId } = await bootstrapChat(srv, tmpBase);
    queue = [textReply('第一部分，', 'length'), textReply('第二部分完成。', 'stop')];
    const r = await sendAndWait(srv, sessionId, '写一段话');
    expect(r.end.status).toBe('completed');
    expect(received).toHaveLength(2);
    const secondMessages = received[1].body.messages as any[];
    expect(secondMessages.some((m) => m.role === 'system' && /长度上限/.test(String(m.content)))).toBe(true);
    expect(secondMessages.some((m) => m.role === 'assistant' && m.content === '第一部分，')).toBe(true);
    const assistants = r.view.messages.filter((m: any) => m.role === 'assistant');
    expect(assistants).toHaveLength(1);
    expect(assistants[0].content).toBe('第一部分，第二部分完成。');
    expect(assistants[0].finishReason).toBe('stop');
  });

  test('只输出思考且自动续写次数耗尽后明确报错，而不是静默空白', async () => {
    const srv = await startServer('continue-exhausted');
    const { sessionId } = await bootstrapChat(srv, tmpBase);
    queue = [reasoningOnlyReply('想1'), reasoningOnlyReply('想2'), reasoningOnlyReply('想3'), reasoningOnlyReply('想4')];
    const r = await sendAndWait(srv, sessionId, '回答我');
    expect(r.end.status).toBe('error');
    expect(received).toHaveLength(4); // 初始 1 次 + 最多 3 次自动续写
    const errors = r.view.messages.filter((m: any) => m.role === 'error');
    expect(errors).toHaveLength(1);
    expect(errors[0].content).toMatch(/只输出了思考过程/);
    expect(errors[0].content).toMatch(/自动续写 3 次/);
  });
});

describe('最大推理轮数', () => {
  test('设置接口校验范围并持久化；调低后真实在 N 轮时停止并说明可调高', async () => {
    const srv = await startServer('max-iterations');
    const { sessionId } = await bootstrapChat(srv, tmpBase);

    const initial = await api(srv, 'GET', '/api/settings');
    expect(initial.data.maxIterations).toBe(DEFAULT_MAX_ITERATIONS);
    expect((await api(srv, 'PUT', '/api/settings', { maxIterations: 7 })).status).toBe(400);
    expect((await api(srv, 'PUT', '/api/settings', { maxIterations: 501 })).status).toBe(400);
    expect((await api(srv, 'PUT', '/api/settings', { maxIterations: 12.5 })).status).toBe(400);
    expect((await api(srv, 'PUT', '/api/settings', { maxIterations: 'abc' })).status).toBe(400);
    const saved = await api(srv, 'PUT', '/api/settings', { maxIterations: 8 });
    expect(saved.status).toBe(200);
    expect(saved.data.maxIterations).toBe(8);
    expect((await api(srv, 'GET', '/api/settings')).data.maxIterations).toBe(8);

    // 每轮都返回不同参数的工具调用，避免重复调用守卫提前熔断
    fallbackFactory = (index) => toolCallReply(`call_${index}`, 'read', { file_path: `missing-${index}` });
    const r = await sendAndWait(srv, sessionId, '一直调用工具');
    expect(r.end.status).toBe('error');
    expect(received).toHaveLength(8);
    const errors = r.view.messages.filter((m: any) => m.role === 'error');
    expect(errors).toHaveLength(1);
    expect(errors[0].content).toContain('最大推理轮数（8 轮）');
    expect(errors[0].content).toContain('继续');
  });
});
