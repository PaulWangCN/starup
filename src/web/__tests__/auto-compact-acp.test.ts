/**
 * 系统级 ACP 兜底自动压缩集成测试（不访问外网、不调用真实大模型）：
 * - 上下文达到自动压缩阈值时，Runner 调用辅助模型把较早区间写成 ACP 压缩块（原始消息保留、可展开）；
 * - 模型返回的摘要以「第一行主题 + 摘要正文」写入块，并记入上下文视图；
 * - autoCompact 关闭时不触发系统兜底压缩。
 */
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { startWebServer, RunningWebServer } from '../server';

jest.setTimeout(60000);

let mockServer: http.Server;
let mockPort = 0;
let received: any[] = [];
let utilityReply = '前期对话\n\n## 摘要\n系统自动压缩测试摘要。';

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

function sseText(text: string): string {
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
      let parsed: any = {};
      try {
        parsed = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      } catch {
        parsed = {};
      }
      received.push(parsed);
      if (parsed.stream) {
        res.statusCode = 200;
        res.setHeader('content-type', 'text/event-stream; charset=utf-8');
        res.setHeader('cache-control', 'no-cache');
        res.end(sseText('好的，已处理。'));
        return;
      }
      res.statusCode = 200;
      res.setHeader('content-type', 'application/json; charset=utf-8');
      res.end(
        JSON.stringify({
          id: 'chatcmpl-mock',
          object: 'chat.completion',
          created: 1,
          model: 'mock-model',
          choices: [{ index: 0, message: { role: 'assistant', content: utilityReply }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
        })
      );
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

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor<T>(label: string, fn: () => T | undefined | false, timeoutMs = 20000, everyMs = 40): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value as T;
    await sleep(everyMs);
  }
  throw new Error(`等待超时：${label}`);
}

async function startServer(tag: string): Promise<RunningWebServer> {
  const dataDir = path.join(tmpBase, `${tag}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
  fs.mkdirSync(dataDir, { recursive: true });
  const srv = await startWebServer({ port: 0, host: '127.0.0.1', dataDir, apiOnly: true });
  servers.push(srv);
  return srv;
}

async function bootstrap(srv: RunningWebServer): Promise<string> {
  const wsPath = path.join(tmpBase, `ws-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
  fs.mkdirSync(wsPath, { recursive: true });
  const ws = await api(srv, 'POST', '/api/workspaces', { path: wsPath });
  expect(ws.status).toBe(201);
  const provider = await api(srv, 'POST', '/api/providers', {
    name: '自动压缩模拟供应商',
    provider: 'openai',
    baseUrl: `http://127.0.0.1:${mockPort}/v1`,
    apiKey: 'sk-mock-auto-compact',
    defaultModel: 'mock-model',
    models: [{ id: 'mock-model', source: 'manual', contextWindow: 3000 }],
    maxTokens: 512,
  });
  expect(provider.status).toBe(201);
  const session = await api(srv, 'POST', '/api/sessions', {
    workspaceId: ws.data.workspace.id,
    agentId: 'builtin-assistant',
    title: '自动压缩测试',
    isolation: false,
  });
  expect(session.status).toBe(201);
  return session.data.session.id as string;
}

/** 写入四条历史消息（每条约 530 tokens），使上下文超过 3000 窗口的自动压缩阈值（约 2038 tokens）。 */
function seedHistory(srv: RunningWebServer, sessionId: string): void {
  for (let i = 0; i < 2; i++) {
    srv.store.addMessage(sessionId, { role: 'user', content: `历史问题${i}：` + '背景'.repeat(250) });
    srv.store.addMessage(sessionId, { role: 'assistant', content: `历史回答${i}：` + '说明'.repeat(250) });
  }
}

async function sendAndWait(srv: RunningWebServer, sessionId: string, content: string): Promise<void> {
  const eventsRes = await fetch(`${srv.url}/api/sessions/${sessionId}/events?after=0`);
  expect(eventsRes.status).toBe(200);
  const reader = eventsRes.body!.getReader();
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
      /* ignore */
    }
  })();
  try {
    const res = await api(srv, 'POST', `/api/sessions/${sessionId}/messages`, { content });
    expect(res.status).toBe(202);
    const runId = res.data.runId;
    await waitFor('run_end', () => {
      for (const block of buffer.split('\n\n')) {
        for (const line of block.split('\n')) {
          if (!line.startsWith('data: ')) continue;
          try {
            const ev = JSON.parse(line.slice(6));
            if (ev.type === 'run_end' && ev.runId === runId) return true;
          } catch {
            /* ignore */
          }
        }
      }
      return false;
    });
    await sleep(50);
  } finally {
    try {
      await reader.cancel();
    } catch {
      /* ignore */
    }
  }
}

beforeAll(async () => {
  tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'starup-auto-compact-'));
  await startMockProvider();
});

afterAll(async () => {
  await stopMockProvider();
  try {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
});

beforeEach(() => {
  received = [];
  utilityReply = '前期对话\n\n## 摘要\n系统自动压缩测试摘要。';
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

describe('系统级 ACP 兜底自动压缩', () => {
  test('达到阈值时系统调用辅助模型生成 ACP 压缩块，原始消息保留', async () => {
    const srv = await startServer('auto-on');
    const sessionId = await bootstrap(srv);
    seedHistory(srv, sessionId);
    await sendAndWait(srv, sessionId, '请继续。');

    const summaryCalls = received.filter(
      (b) => !b.stream && Array.isArray(b.messages) && String(b.messages[0]?.content || '').includes('会话压缩器')
    );
    expect(summaryCalls.length).toBeGreaterThanOrEqual(1);
    expect(String(summaryCalls[0].messages[1].content)).toContain('需要压缩的对话记录');

    const ctx = await api(srv, 'GET', `/api/sessions/${sessionId}/context`);
    expect(ctx.status).toBe(200);
    const acp = ctx.data.context.acp;
    expect(acp.activeBlocks).toBeGreaterThanOrEqual(1);
    const block = acp.blocks[0];
    expect(block.topic).toBe('前期对话');
    expect(block.summary).toContain('系统自动压缩测试摘要');
    expect(block.startRef).toBe('m00001');
    expect(block.endRef).toBe('m00003');
    expect(block.active).toBe(true);

    // 原始消息仍全部保留在会话历史里，可展开还原
    const messages = await api(srv, 'GET', `/api/sessions/${sessionId}/messages`);
    expect(messages.status).toBe(200);
    const list = messages.data.messages || messages.data;
    expect(Array.isArray(list)).toBe(true);
    expect(JSON.stringify(list)).toContain('历史问题0');

    // 主模型请求里看到的是压缩块摘要投影
    const mainCall = received.filter((b) => b.stream).pop();
    expect(JSON.stringify(mainCall.messages)).toContain('[Compressed conversation section] — 前期对话');
  });

  test('autoCompact 关闭时不触发系统兜底压缩', async () => {
    const srv = await startServer('auto-off');
    srv.store.setSetting('autoCompact', '0');
    const sessionId = await bootstrap(srv);
    seedHistory(srv, sessionId);
    await sendAndWait(srv, sessionId, '请继续。');

    const summaryCalls = received.filter(
      (b) => !b.stream && Array.isArray(b.messages) && String(b.messages[0]?.content || '').includes('会话压缩器')
    );
    expect(summaryCalls).toHaveLength(0);
    const ctx = await api(srv, 'GET', `/api/sessions/${sessionId}/context`);
    expect(ctx.data.context.acp.activeBlocks).toBe(0);
  });
});
