/**
 * 运行中插话（steer）后端回归测试（不访问外网、不调用真实大模型）：
 * - 运行中调用 steerMessage / POST /api/sessions/:id/steer：消息同步落库、返回 mode:'steered'、
 *   广播 SSE user_message 事件，并在当前 run 的下一次模型调用前进入上下文（不中止正在进行的模型流）；
 * - 当前无活跃 run 时回退为普通发送：返回 mode:'sent'（含 runId / eventSeq）并启动 run；
 * - 会话不存在返回 404；非法参数返回 400。
 *
 * mock 供应商：流式主对话按调用次序返回「已收到第N次请求。」，非流式辅助调用返回空 JSON。
 * 第一轮流式请求可以被 gate 挂住，用来在模型流进行中发起插话。
 */
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { startWebServer, RunningWebServer } from '../server';

jest.setTimeout(60_000);

// ---------------------------------------------------------------------------
// 模拟 OpenAI 兼容供应商
// ---------------------------------------------------------------------------

let mockServer: http.Server;
let mockPort = 0;
/** 全部流式模型调用的请求体（按调用顺序）。 */
let streamBodies: any[] = [];
let streamCount = 0;
/** 挂住下一个到达的流式请求，直到 release()。 */
let streamGate: { hit: () => void; wait: Promise<void> } | null = null;

function armGate(): { hit: Promise<void>; release: () => void } {
  let hitResolve!: () => void;
  let releaseResolve!: () => void;
  const hit = new Promise<void>((resolve) => {
    hitResolve = resolve;
  });
  const wait = new Promise<void>((resolve) => {
    releaseResolve = resolve;
  });
  streamGate = { hit: () => hitResolve(), wait };
  return {
    hit,
    release: () => {
      streamGate = null;
      releaseResolve();
    },
  };
}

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
      void (async () => {
        let body: any = {};
        try {
          body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        } catch {
          body = {};
        }
        if (!body.stream) {
          // 非流式辅助调用（标题总结 / 记忆提炼等）：返回空 JSON 数组，不产生额外副作用。
          res.statusCode = 200;
          res.setHeader('content-type', 'application/json; charset=utf-8');
          res.end(jsonCompletion('[]'));
          return;
        }
        streamBodies.push(body);
        streamCount += 1;
        const n = streamCount;
        if (streamGate) {
          const gate = streamGate;
          gate.hit();
          await gate.wait;
        }
        res.statusCode = 200;
        res.setHeader('content-type', 'text/event-stream; charset=utf-8');
        res.setHeader('cache-control', 'no-cache');
        res.end(sseTextReply(`已收到第${n}次请求。`));
      })().catch(() => {
        try {
          res.statusCode = 500;
          res.end();
        } catch {
          /* ignore */
        }
      });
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

/** 建工作区 + 模拟供应商 + 一个重命名过的对话（跳过自动标题，减少辅助调用噪声）。 */
async function createChat(srv: RunningWebServer): Promise<string> {
  const wsPath = path.join(tmpBase, `ws-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
  fs.mkdirSync(wsPath, { recursive: true });
  const ws = await api(srv, 'POST', '/api/workspaces', { path: wsPath });
  if (ws.status !== 201) throw new Error(`创建工作区失败：${ws.status} ${JSON.stringify(ws.data)}`);
  const provider = await api(srv, 'POST', '/api/providers', {
    name: '运行中插话模拟供应商',
    provider: 'openai',
    baseUrl: `http://127.0.0.1:${mockPort}/v1`,
    apiKey: 'sk-mock-steer',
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
  const renamed = await api(srv, 'PATCH', `/api/sessions/${sid}`, { title: '运行中插话回归' });
  if (renamed.status !== 200) throw new Error(`重命名会话失败：${renamed.status} ${JSON.stringify(renamed.data)}`);
  return sid;
}

/** 等本轮运行结束（runs 表清空）后稍等收尾写入落定。 */
async function waitRunEnd(srv: RunningWebServer, sid: string): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline && srv.runner.isSessionRunning(sid)) await sleep(20);
  if (srv.runner.isSessionRunning(sid)) throw new Error('等待运行结束超时');
  await sleep(80);
}

beforeAll(async () => {
  tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'starup-steer-'));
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

beforeEach(() => {
  streamBodies = [];
  streamCount = 0;
  streamGate = null;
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

describe('运行中插话（steer）', () => {
  test('运行中插话：落库 / mode=steered / SSE 可见 / 下一次模型调用上下文包含插话', async () => {
    const srv = await startServer('steering');
    const sid = await createChat(srv);
    const events: any[] = [];
    const unsubscribe = srv.runner.subscribeEvents(sid, 0, (ev) => events.push(ev));
    const gate = armGate();
    try {
      const send = await api(srv, 'POST', `/api/sessions/${sid}/messages`, { content: '先帮我梳理这个项目。' });
      expect(send.status).toBe(202);
      // 等第一次模型流请求到达 mock 供应商（此时 run 处于进行中）
      await gate.hit;
      expect(srv.runner.isSessionRunning(sid)).toBe(true);

      const steerText = '顺便也检查一下测试覆盖率';
      const steer = await api(srv, 'POST', `/api/sessions/${sid}/steer`, { content: steerText });
      expect(steer.status).toBe(202);
      expect(steer.data.ok).toBe(true);
      expect(steer.data.mode).toBe('steered');
      expect(steer.data.message.role).toBe('user');
      expect(steer.data.message.content).toBe(steerText);

      // 同步落库：插话消息立即出现在消息列表里，且当前 run 仍在运行（未中止模型流）
      const mid = await api(srv, 'GET', `/api/sessions/${sid}/messages`);
      expect(mid.status).toBe(200);
      expect(mid.data.messages.some((m: any) => m.role === 'user' && m.content === steerText)).toBe(true);
      expect(srv.runner.isSessionRunning(sid)).toBe(true);

      // SSE 事件流里能看到 user_message 事件
      expect(events.some((e) => e.type === 'user_message' && e.message?.content === steerText)).toBe(true);

      // 放行第一次模型流：最终回复落库后不结束 run，而是进入下一轮回应插话
      gate.release();
      await waitRunEnd(srv, sid);

      // 两次模型调用：第一次尚未包含插话，第二次（插话注入后重建上下文）包含插话内容
      expect(streamBodies.length).toBe(2);
      expect(JSON.stringify(streamBodies[0].messages)).not.toContain(steerText);
      expect(JSON.stringify(streamBodies[1].messages)).toContain(steerText);

      // 消息顺序按落库位置：首条用户消息 → 插话（模型流进行中同步落库）→ 第一次回复 → 对插话的回应
      const final = await api(srv, 'GET', `/api/sessions/${sid}/messages`);
      expect(final.status).toBe(200);
      const msgs = final.data.messages.filter((m: any) => m.role === 'user' || m.role === 'assistant');
      expect(msgs.map((m: any) => m.role)).toEqual(['user', 'user', 'assistant', 'assistant']);
      expect(msgs[0].content).toBe('先帮我梳理这个项目。');
      expect(msgs[1].content).toBe(steerText);
      expect(msgs[2].content).toContain('已收到第1次请求');
      expect(msgs[3].content).toContain('已收到第2次请求');
      // 注入后的上下文顺序：原用户消息 → 插话 → 第一次回复
      const second = streamBodies[1].messages.filter((m: any) => m.role === 'user' || m.role === 'assistant');
      const secondText = JSON.stringify(second);
      expect(secondText.indexOf('先帮我梳理这个项目。')).toBeLessThan(secondText.indexOf(steerText));
      expect(secondText.indexOf(steerText)).toBeLessThan(secondText.indexOf('已收到第1次请求'));
      // 整个 run 正常完成（run_start → … → run_end completed），插话没有另起一个 run
      const runStarts = events.filter((e) => e.type === 'run_start');
      expect(runStarts.length).toBe(1);
      const runEnd = events.find((e) => e.type === 'run_end');
      expect(runEnd?.status).toBe('completed');
    } finally {
      gate.release();
      unsubscribe();
    }
  });

  test('未运行时调用 steer：回退为立即发送（mode=sent 并启动 run）', async () => {
    const srv = await startServer('sent');
    const sid = await createChat(srv);
    const res = await api(srv, 'POST', `/api/sessions/${sid}/steer`, { content: '没有运行的时候也要能发消息' });
    expect(res.status).toBe(202);
    expect(res.data.ok).toBe(true);
    expect(res.data.mode).toBe('sent');
    expect(typeof res.data.runId).toBe('string');
    expect(typeof res.data.eventSeq).toBe('number');
    expect(res.data.eventSeq).toBeGreaterThan(0);
    expect(res.data.message.content).toBe('没有运行的时候也要能发消息');

    await waitRunEnd(srv, sid);
    const list = await api(srv, 'GET', `/api/sessions/${sid}/messages`);
    expect(list.status).toBe(200);
    expect(list.data.messages.map((m: any) => m.role)).toEqual(['user', 'assistant']);
    expect(list.data.messages[0].content).toBe('没有运行的时候也要能发消息');
    expect(list.data.messages[1].content).toContain('已收到第1次请求');
    expect(streamBodies.length).toBe(1);
  });

  test('校验与错误：会话不存在 404；运行中空内容 400 且不落库', async () => {
    const srv = await startServer('validate');
    const missing = await api(srv, 'POST', '/api/sessions/no-such-session/steer', { content: '你好' });
    expect(missing.status).toBe(404);

    const sid = await createChat(srv);
    const gate = armGate();
    try {
      const send = await api(srv, 'POST', `/api/sessions/${sid}/messages`, { content: '开始处理' });
      expect(send.status).toBe(202);
      await gate.hit;

      const empty = await api(srv, 'POST', `/api/sessions/${sid}/steer`, { content: '   ' });
      expect(empty.status).toBe(400);
      const notString = await api(srv, 'POST', `/api/sessions/${sid}/steer`, { content: 123 });
      expect(notString.status).toBe(400);

      const mid = await api(srv, 'GET', `/api/sessions/${sid}/messages`);
      expect(mid.data.messages.map((m: any) => m.role)).toEqual(['user']);
      expect(srv.runner.isSessionRunning(sid)).toBe(true);
    } finally {
      gate.release();
    }
    await waitRunEnd(srv, sid);
  });
});
