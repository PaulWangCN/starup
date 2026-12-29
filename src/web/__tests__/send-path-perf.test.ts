/**
 * 对话发送链路的重复计算收敛（回归测试，不访问外网）：
 * - 一次普通单轮对话发送，服务端最多触发 3 次 contextService.build
 *   （beginRun 初始用量 / executeRun 开场 / run 收尾用量；旧实现为 6 次，含开场重复两次与模型返回后的重复构建）；
 * - 同一消息版本内重复读取消息快照（GET /messages）与上下文（GET /context），上下文构建命中消息缓存，
 *   不再每次请求都重复扫描消息表与逐字符估算 token；
 * - 第二次发送（消息版本变化）后缓存正确失效，仍只做常量次数的读取。
 */
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { startWebServer, RunningWebServer } from '../server';
import { WebStore } from '../store';
import { WebContextService } from '../context';

jest.setTimeout(60_000);

// ---------------------------------------------------------------------------
// 模拟 OpenAI 兼容供应商：流式主对话返回带 usage 的 SSE，非流式辅助调用返回 JSON
// ---------------------------------------------------------------------------

let mockServer: http.Server;
let mockPort = 0;

function sseTextReply(text: string): string {
  const chunk = (delta: any, finish: string | null = null, extra: any = {}) =>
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

function jsonCompletion(content: string): string {
  return JSON.stringify({
    id: 'chatcmpl-mock',
    object: 'chat.completion',
    created: 1,
    model: 'mock-model',
    choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 24, completion_tokens: 8, total_tokens: 32 },
  });
}

async function startMockProvider(): Promise<void> {
  mockServer = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(Buffer.from(c)));
    req.on('end', () => {
      let body: any = {};
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      } catch {
        body = {};
      }
      if (body.stream) {
        res.statusCode = 200;
        res.setHeader('content-type', 'text/event-stream; charset=utf-8');
        res.setHeader('cache-control', 'no-cache');
        res.end(sseTextReply('好的，已收到。'));
        return;
      }
      // 非流式辅助调用（标题总结 / 记忆提炼等）：返回空 JSON 数组，不产生额外副作用。
      res.statusCode = 200;
      res.setHeader('content-type', 'application/json; charset=utf-8');
      res.end(jsonCompletion('[]'));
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

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function api(srv: RunningWebServer, method: string, urlPath: string, body?: unknown): Promise<{ status: number; data: any }> {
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

/** 建工作区 + 模拟供应商 + 一个非默认标题的对话（跳过自动标题，减少测量噪声）。 */
async function createChat(srv: RunningWebServer): Promise<string> {
  const wsPath = path.join(tmpBase, `ws-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
  fs.mkdirSync(wsPath, { recursive: true });
  const ws = await api(srv, 'POST', '/api/workspaces', { path: wsPath });
  if (ws.status !== 201) throw new Error(`创建工作区失败：${ws.status} ${JSON.stringify(ws.data)}`);
  const provider = await api(srv, 'POST', '/api/providers', {
    name: '发送链路性能模拟供应商',
    provider: 'openai',
    baseUrl: `http://127.0.0.1:${mockPort}/v1`,
    apiKey: 'sk-mock-send-perf',
    defaultModel: 'mock-model',
    models: [{ id: 'mock-model', source: 'manual' }],
    maxTokens: 512,
  });
  if (provider.status !== 201) throw new Error(`创建模型配置失败：${provider.status} ${JSON.stringify(provider.data)}`);
  const session = await api(srv, 'POST', '/api/sessions', {
    workspaceId: ws.data.workspace.id,
    agentId: 'builtin-assistant',
    isolation: false,
  });
  if (session.status !== 201) throw new Error(`创建会话失败：${session.status} ${JSON.stringify(session.data)}`);
  const sid = session.data.session.id as string;
  const renamed = await api(srv, 'PATCH', `/api/sessions/${sid}`, { title: '发送链路性能回归' });
  if (renamed.status !== 200) throw new Error(`重命名会话失败：${renamed.status} ${JSON.stringify(renamed.data)}`);
  return sid;
}

/** 等本轮运行结束并且收尾写入（用量快照、invalidate 等）落定：计数连续两个 100ms 窗口不再变化。 */
async function waitRunSettled(srv: RunningWebServer, sid: string, probe: () => number): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline && srv.runner.isSessionRunning(sid)) await sleep(20);
  let prev = -1;
  let stable = 0;
  const until = Date.now() + 4_000;
  while (Date.now() < until) {
    await sleep(100);
    const now = probe();
    if (now === prev) stable += 1;
    else {
      prev = now;
      stable = 0;
    }
    if (stable >= 2 && !srv.runner.isSessionRunning(sid)) break;
  }
}

beforeAll(async () => {
  tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'starup-send-perf-'));
  await startMockProvider();
});

afterAll(async () => {
  await stopMockProvider();
  try {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  } catch {
    /* Windows 偶发占用，临时目录失败不影响结论 */
  }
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

describe('对话发送链路的重复计算收敛', () => {
  test('单轮发送最多 3 次上下文构建；GET messages / context 复用消息缓存', async () => {
    const srv = await startServer('single');
    const sid = await createChat(srv);
    const buildSpy = jest.spyOn(WebContextService.prototype, 'build');
    const listSpy = jest.spyOn(WebStore.prototype, 'listMessages');
    try {
      const send = await api(srv, 'POST', `/api/sessions/${sid}/messages`, { content: '你好，帮我看看这个项目。' });
      expect(send.status).toBe(202);
      await waitRunSettled(srv, sid, () => buildSpy.mock.calls.length + listSpy.mock.calls.length);

      // 旧实现：6 次 build、7 次 listMessages；现在：beginRun 用量 + 开场 + 收尾用量 = 3 次 build，
      // listMessages = 开场构建（未命中）+ run 内记忆检索 + 收尾构建（新助手消息使版本变化）= 3 次。
      expect(buildSpy.mock.calls.length).toBeLessThanOrEqual(3);
      expect(listSpy.mock.calls.length).toBeLessThanOrEqual(3);

      const listBefore = listSpy.mock.calls.length;
      const buildBefore = buildSpy.mock.calls.length;

      const snap1 = await api(srv, 'GET', `/api/sessions/${sid}/messages`);
      expect(snap1.status).toBe(200);
      expect(snap1.data.messages.map((m: any) => m.role)).toEqual(['user', 'assistant']);
      const ctxRes = await api(srv, 'GET', `/api/sessions/${sid}/context`);
      expect(ctxRes.status).toBe(200);
      expect(ctxRes.data.context.totalMessages).toBe(2);
      const snap2 = await api(srv, 'GET', `/api/sessions/${sid}/messages`);
      expect(snap2.status).toBe(200);

      // 每次请求各触发一次 status→build（均命中缓存）；listMessages 只在 GET 消息快照时读取一次响应体，
      // 消息版本未变时上下文构建不再重复扫表（旧实现每次 GET 都会额外多扫 1 次）。
      expect(buildSpy.mock.calls.length - buildBefore).toBe(3);
      expect(listSpy.mock.calls.length - listBefore).toBeLessThanOrEqual(2);
    } finally {
      buildSpy.mockRestore();
      listSpy.mockRestore();
    }
  });

  test('第二次发送：消息版本变化使缓存失效，但仍只做常量次数的读取与构建', async () => {
    const srv = await startServer('second');
    const sid = await createChat(srv);
    const buildSpy = jest.spyOn(WebContextService.prototype, 'build');
    const listSpy = jest.spyOn(WebStore.prototype, 'listMessages');
    try {
      const first = await api(srv, 'POST', `/api/sessions/${sid}/messages`, { content: '第一问' });
      expect(first.status).toBe(202);
      await waitRunSettled(srv, sid, () => buildSpy.mock.calls.length + listSpy.mock.calls.length);
      const buildAfterFirst = buildSpy.mock.calls.length;
      const listAfterFirst = listSpy.mock.calls.length;
      expect(buildAfterFirst).toBeLessThanOrEqual(3);
      expect(listAfterFirst).toBeLessThanOrEqual(3);

      const second = await api(srv, 'POST', `/api/sessions/${sid}/messages`, { content: '第二问' });
      expect(second.status).toBe(202);
      await waitRunSettled(srv, sid, () => buildSpy.mock.calls.length + listSpy.mock.calls.length);
      expect(buildSpy.mock.calls.length - buildAfterFirst).toBeLessThanOrEqual(3);
      expect(listSpy.mock.calls.length - listAfterFirst).toBeLessThanOrEqual(3);

      const snap = await api(srv, 'GET', `/api/sessions/${sid}/messages`);
      expect(snap.status).toBe(200);
      expect(snap.data.messages.map((m: any) => m.role)).toEqual(['user', 'assistant', 'user', 'assistant']);
      expect(snap.data.usage.context.totalMessages).toBe(4);
      // 两次回复内容与估算 token 对齐（缓存复用不能改变结果）
      expect(String(snap.data.messages[1].content)).toContain('好的，已收到');
      expect(snap.data.usage.context.estimatedTokens).toBeGreaterThan(0);
    } finally {
      buildSpy.mockRestore();
      listSpy.mockRestore();
    }
  });
});
