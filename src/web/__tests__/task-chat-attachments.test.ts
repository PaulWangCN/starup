/**
 * 任务会话（kind=task）的对话附件与运行控制端到端契约测试（不访问外网、不调用真实大模型）。
 *
 * 任务页复用对话页 Composer 后，前端按任务会话 id（taskId 即 session id）调用现有会话接口：
 * - 草稿读取/保存、草稿附件添加/读回/删除；
 * - 发送前上传图片/文本附件，带 attachmentIds 发送消息，消息回读带 attachments，附件字节可取回；
 * - 运行中插话（带附件）与停止运行。
 *
 * 使用真实 startWebServer + 临时 dataDir + 本地 mock OpenAI 兼容供应商（与 steer-message.test.ts 同一套写法）。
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

// 1x1 透明 PNG（最小合法位图），与 session-draft.test.ts 一致。
const PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const PNG_DATA_URL = `data:image/png;base64,${PNG_BASE64}`;
const PNG_BYTES = Buffer.from(PNG_BASE64, 'base64');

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

/**
 * 建工作区 + 模拟供应商（激活为全局默认）+ 一个 kind=task 的任务会话。
 * autoFlow=false 且描述为空：建卡不发消息、不启动自动流程，后续对话由测试显式发起。
 */
async function createTaskSession(srv: RunningWebServer, title: string): Promise<string> {
  const wsPath = path.join(tmpBase, `ws-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
  fs.mkdirSync(wsPath, { recursive: true });
  const ws = await api(srv, 'POST', '/api/workspaces', { path: wsPath });
  if (ws.status !== 201) throw new Error(`创建工作区失败：${ws.status} ${JSON.stringify(ws.data)}`);
  const provider = await api(srv, 'POST', '/api/providers', {
    name: '任务会话附件模拟供应商',
    provider: 'openai',
    baseUrl: `http://127.0.0.1:${mockPort}/v1`,
    apiKey: 'sk-mock-task-chat',
    defaultModel: 'mock-model',
    models: [{ id: 'mock-model', source: 'manual' }],
    maxTokens: 512,
  });
  if (provider.status !== 201) throw new Error(`创建模型配置失败：${provider.status} ${JSON.stringify(provider.data)}`);
  const activated = await api(srv, 'POST', `/api/providers/${provider.data.provider.id}/activate`, { model: 'mock-model' });
  if (activated.status !== 200) throw new Error(`激活模型配置失败：${activated.status} ${JSON.stringify(activated.data)}`);
  const created = await api(srv, 'POST', '/api/tasks', {
    workspaceId: ws.data.workspace.id,
    title,
    description: '',
    autoFlow: false,
    isolation: false,
  });
  if (created.status !== 201) throw new Error(`创建任务失败：${created.status} ${JSON.stringify(created.data)}`);
  const taskId = created.data.task.id as string;
  const detail = await api(srv, 'GET', `/api/sessions/${taskId}`);
  if (detail.status !== 200 || detail.data?.session?.kind !== 'task') {
    throw new Error(`任务会话不是 kind=task：${detail.status} ${JSON.stringify(detail.data)}`);
  }
  return taskId;
}

/** 等本轮运行结束（runs 表清空）后稍等收尾写入落定。 */
async function waitRunEnd(srv: RunningWebServer, sid: string): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline && srv.runner.isSessionRunning(sid)) await sleep(20);
  if (srv.runner.isSessionRunning(sid)) throw new Error('等待运行结束超时');
  await sleep(80);
}

beforeAll(async () => {
  tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'starup-task-chat-'));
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

// ---------------------------------------------------------------------------
// 1. 任务会话草稿：文字草稿 + 草稿附件（图片）
// ---------------------------------------------------------------------------

describe('任务会话草稿（kind=task）', () => {
  test('任务会话没有被限制草稿：文字草稿可保存读回，草稿附件可添加 / 读回 / 删除', async () => {
    const srv = await startServer('task-draft');
    const taskId = await createTaskSession(srv, '任务页草稿契约');

    // 新任务会话草稿为空
    expect((await api(srv, 'GET', `/api/sessions/${taskId}/draft`)).data).toEqual({ draft: '', attachments: [] });

    // PUT 文字草稿并读回（任务会话不被限制）
    const put = await api(srv, 'PUT', `/api/sessions/${taskId}/draft`, { text: '任务页草稿\n第二行' });
    expect(put.status).toBe(200);
    expect(put.data).toEqual({ ok: true });
    expect((await api(srv, 'GET', `/api/sessions/${taskId}/draft`)).data).toEqual({
      draft: '任务页草稿\n第二行',
      attachments: [],
    });

    // POST 草稿图片附件
    const img = await api(srv, 'POST', `/api/sessions/${taskId}/draft/attachments`, {
      dataUrl: PNG_DATA_URL,
      name: '任务草稿图.png',
    });
    expect(img.status).toBe(201);
    expect(img.data.ok).toBe(true);
    expect(img.data.attachment).toMatchObject({
      kind: 'image',
      mime: 'image/png',
      size: PNG_BYTES.length,
      name: '任务草稿图.png',
    });
    expect(img.data.attachment.id).toBeTruthy();

    // GET /draft 能读回附件，且与文字草稿互不影响
    const draft = await api(srv, 'GET', `/api/sessions/${taskId}/draft`);
    expect(draft.status).toBe(200);
    expect(draft.data.draft).toBe('任务页草稿\n第二行');
    expect(draft.data.attachments.map((a: any) => a.id)).toEqual([img.data.attachment.id]);

    // 草稿附件字节可取回（输入框恢复草稿时用）
    const res = await fetch(`${srv.url}/api/draft-attachments/${img.data.attachment.id}`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('image/png');
    expect(Buffer.from(await res.arrayBuffer()).equals(PNG_BYTES)).toBe(true);

    // DELETE 单个草稿附件：列表清空、内容失效、文字草稿保留
    const del = await api(srv, 'DELETE', `/api/sessions/${taskId}/draft/attachments/${img.data.attachment.id}`);
    expect(del.status).toBe(200);
    const after = await api(srv, 'GET', `/api/sessions/${taskId}/draft`);
    expect(after.data.attachments).toEqual([]);
    expect(after.data.draft).toBe('任务页草稿\n第二行');
    expect((await fetch(`${srv.url}/api/draft-attachments/${img.data.attachment.id}`)).status).toBe(404);
  });
});

// ---------------------------------------------------------------------------
// 2. 任务会话：上传附件、带附件发消息、消息回读与字节取回
// ---------------------------------------------------------------------------

describe('任务会话消息与附件（kind=task）', () => {
  test('上传图片与文本附件 → 带 attachmentIds 发送 → 消息回读带 attachments → 附件字节可取回', async () => {
    const srv = await startServer('task-send');
    const taskId = await createTaskSession(srv, '任务页带附件发消息');

    const upImg = await api(srv, 'POST', `/api/sessions/${taskId}/attachments`, {
      dataUrl: PNG_DATA_URL,
      name: '发送图.png',
    });
    expect(upImg.status).toBe(201);
    expect(upImg.data.ok).toBe(true);
    expect(upImg.data.attachment).toMatchObject({
      kind: 'image',
      mime: 'image/png',
      size: PNG_BYTES.length,
      name: '发送图.png',
    });
    const upTxt = await api(srv, 'POST', `/api/sessions/${taskId}/attachments`, {
      kind: 'text',
      text: '第一行\n第二行 long pasted text',
      name: '说明.txt',
    });
    expect(upTxt.status).toBe(201);
    expect(upTxt.data.attachment).toMatchObject({ kind: 'text', mime: 'text/plain', name: '说明.txt' });
    const imgId = upImg.data.attachment.id as string;
    const txtId = upTxt.data.attachment.id as string;

    // 带附件发送消息
    const send = await api(srv, 'POST', `/api/sessions/${taskId}/messages`, {
      content: '看下这两个附件',
      attachmentIds: [imgId, txtId],
    });
    expect(send.status).toBe(202);
    expect(send.data.ok).toBe(true);
    expect(typeof send.data.runId).toBe('string');
    expect(send.data.message.role).toBe('user');
    expect(send.data.message.content).toBe('看下这两个附件');
    expect(send.data.message.attachments.map((a: any) => a.id)).toEqual([imgId, txtId]);

    // 消息列表回读：用户消息带 attachments 且 id 对应
    const list = await api(srv, 'GET', `/api/sessions/${taskId}/messages`);
    expect(list.status).toBe(200);
    const userMsg = list.data.messages.find((m: any) => m.role === 'user');
    expect(userMsg).toBeTruthy();
    expect(userMsg.content).toBe('看下这两个附件');
    expect(userMsg.attachments.map((a: any) => a.id)).toEqual([imgId, txtId]);

    // 附件字节可取回
    const imgRes = await fetch(`${srv.url}/api/chat/attachments/${imgId}`);
    expect(imgRes.status).toBe(200);
    expect(imgRes.headers.get('content-type')).toBe('image/png');
    expect(Buffer.from(await imgRes.arrayBuffer()).equals(PNG_BYTES)).toBe(true);
    const txtRes = await fetch(`${srv.url}/api/chat/attachments/${txtId}`);
    expect(txtRes.status).toBe(200);
    expect(txtRes.headers.get('content-type')).toContain('text/plain');
    expect(await txtRes.text()).toBe('第一行\n第二行 long pasted text');

    // 等本轮模型运行结束（mock 立即回复）：模型请求里确实带上了图片内容块与文本附件
    await waitRunEnd(srv, taskId);
    expect(streamBodies.length).toBeGreaterThanOrEqual(1);
    const firstRequest = JSON.stringify(streamBodies[0].messages);
    expect(firstRequest).toContain('image_url');
    expect(firstRequest).toContain('看下这两个附件');
  });
});

// ---------------------------------------------------------------------------
// 3. 任务会话运行中插话（带附件）
// ---------------------------------------------------------------------------

describe('任务会话运行中控制', () => {
  test('运行中 POST /steer 带附件：返回 mode=steered，同步落库并在下一次模型调用前注入上下文', async () => {
    const srv = await startServer('task-steer');
    const taskId = await createTaskSession(srv, '任务页运行中插话');

    // 插话要带的图片附件先上传（与消息附件同一套接口）
    const up = await api(srv, 'POST', `/api/sessions/${taskId}/attachments`, {
      dataUrl: PNG_DATA_URL,
      name: '插话截图.png',
    });
    expect(up.status).toBe(201);
    const attachmentId = up.data.attachment.id as string;

    const events: any[] = [];
    const unsubscribe = srv.runner.subscribeEvents(taskId, 0, (ev) => events.push(ev));
    const gate = armGate();
    try {
      const send = await api(srv, 'POST', `/api/sessions/${taskId}/messages`, { content: '先帮我梳理这个任务。' });
      expect(send.status).toBe(202);
      // 等第一次模型流请求到达 mock 供应商（此时 run 处于进行中）
      await gate.hit;
      expect(srv.runner.isSessionRunning(taskId)).toBe(true);

      const steerText = '顺便也看一下这张截图';
      const steer = await api(srv, 'POST', `/api/sessions/${taskId}/steer`, {
        content: steerText,
        attachmentIds: [attachmentId],
      });
      expect(steer.status).toBe(202);
      expect(steer.data.ok).toBe(true);
      expect(steer.data.mode).toBe('steered');
      expect(steer.data.message.role).toBe('user');
      expect(steer.data.message.content).toBe(steerText);
      expect(steer.data.message.attachments.map((a: any) => a.id)).toEqual([attachmentId]);

      // 同步落库：插话消息（含附件）立即出现在消息列表里，当前 run 仍在进行
      const mid = await api(srv, 'GET', `/api/sessions/${taskId}/messages`);
      expect(mid.status).toBe(200);
      const steerMsg = mid.data.messages.find((m: any) => m.role === 'user' && m.content === steerText);
      expect(steerMsg).toBeTruthy();
      expect(steerMsg.attachments.map((a: any) => a.id)).toEqual([attachmentId]);
      expect(srv.runner.isSessionRunning(taskId)).toBe(true);

      // SSE 事件流里能看到 user_message 事件
      expect(events.some((e) => e.type === 'user_message' && e.message?.content === steerText)).toBe(true);

      // 放行第一次模型流：插话在下一轮模型调用前注入上下文
      gate.release();
      await waitRunEnd(srv, taskId);

      expect(streamBodies.length).toBeGreaterThanOrEqual(2);
      expect(JSON.stringify(streamBodies[0].messages)).not.toContain(steerText);
      const steeredIdx = streamBodies.findIndex((b) => JSON.stringify(b.messages).includes(steerText));
      expect(steeredIdx).toBeGreaterThan(0);
      // 注入后的上下文里，插话消息带着图片内容块（data URL）
      expect(JSON.stringify(streamBodies[steeredIdx].messages)).toContain('image_url');

      // 消息顺序：原用户消息 → 插话（模型流进行中同步落库）→ 助手回复
      const final = await api(srv, 'GET', `/api/sessions/${taskId}/messages`);
      expect(final.status).toBe(200);
      const speakers = final.data.messages.filter((m: any) => m.role === 'user' || m.role === 'assistant');
      expect(speakers.slice(0, 2).map((m: any) => m.role)).toEqual(['user', 'user']);
      expect(speakers[0].content).toBe('先帮我梳理这个任务。');
      expect(speakers[1].content).toBe(steerText);
      expect(speakers[1].attachments.map((a: any) => a.id)).toEqual([attachmentId]);
      expect(speakers.some((m: any) => m.role === 'assistant' && String(m.content).includes('已收到第'))).toBe(true);
    } finally {
      gate.release();
      unsubscribe();
    }
  });

  test('运行中 POST /stop 能停止任务会话的运行，重复 stop 幂等', async () => {
    const srv = await startServer('task-stop');
    const taskId = await createTaskSession(srv, '任务页停止运行');

    const events: any[] = [];
    const unsubscribe = srv.runner.subscribeEvents(taskId, 0, (ev) => events.push(ev));
    const gate = armGate();
    try {
      const send = await api(srv, 'POST', `/api/sessions/${taskId}/messages`, { content: '开始一个会挂起的回复' });
      expect(send.status).toBe(202);
      await gate.hit;
      expect(srv.runner.isSessionRunning(taskId)).toBe(true);

      const stop = await api(srv, 'POST', `/api/sessions/${taskId}/stop`, {});
      expect(stop.status).toBe(200);
      expect(stop.data).toEqual({ ok: true, stopping: true });

      gate.release();
      await waitRunEnd(srv, taskId);
      expect(srv.runner.isSessionRunning(taskId)).toBe(false);
      const runEnd = events.find((e) => e.type === 'run_end');
      expect(runEnd?.status).toBe('stopped');

      // 已无活跃运行时再次 stop：幂等返回 stopping=false
      const again = await api(srv, 'POST', `/api/sessions/${taskId}/stop`, {});
      expect(again.status).toBe(200);
      expect(again.data).toEqual({ ok: true, stopping: false });
    } finally {
      gate.release();
      unsubscribe();
    }
  });
});
