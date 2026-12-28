/**
 * 新对话自动标题（不访问外网、不调用真实大模型）：
 * - 纯函数：默认标题判断、首条消息兜底标题、模型返回标题清洗、对话片段截取
 * - 集成：新建对话（默认标题「新对话」）首轮沟通后自动总结标题（先兜底后模型总结），
 *   用户手动命名不会被覆盖；辅助模型失败时保留兜底标题。
 */
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { startWebServer, RunningWebServer } from '../server';
import {
  AUTO_CHAT_TITLE_MAX_CHARS,
  buildChatTitleExcerpt,
  fallbackChatTitleFromMessage,
  isDefaultChatTitle,
  normalizeAutoChatTitle,
} from '../runner';

jest.setTimeout(60000);

// ---------------------------------------------------------------------------
// 模拟 OpenAI 兼容供应商：流式（主对话）返回 SSE，非流式（标题总结 / 记忆提炼）返回 JSON
// ---------------------------------------------------------------------------

const TITLE_MARKER = '为这段新对话总结一个简洁的中文标题';

let mockServer: http.Server;
let mockPort = 0;
/** 非流式标题请求的返回内容 */
let titleReplyContent = '排查登录接口超时';
let titleDelayMs = 0;
let titleMode: 'ok' | 'fail' = 'ok';
/** 收到的标题总结请求 prompt（仅标题类非流式请求） */
let titlePrompts: string[] = [];
/** 收到的流式请求数（主对话） */
let streamRequests = 0;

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

function jsonCompletion(content: string, usage = { prompt_tokens: 30, completion_tokens: 8, total_tokens: 38 }): string {
  return JSON.stringify({
    id: 'chatcmpl-mock',
    object: 'chat.completion',
    created: 1,
    model: 'mock-model',
    choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
    usage,
  });
}

function bodyText(body: any): string {
  const parts = Array.isArray(body?.messages) ? body.messages : [];
  return parts
    .map((m: any) => (typeof m?.content === 'string' ? m.content : JSON.stringify(m?.content ?? '')))
    .join('\n');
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
        streamRequests += 1;
        res.statusCode = 200;
        res.setHeader('content-type', 'text/event-stream; charset=utf-8');
        res.setHeader('cache-control', 'no-cache');
        res.end(sseTextReply('好的，我来帮你看看。'));
        return;
      }
      const text = bodyText(body);
      if (text.includes(TITLE_MARKER)) {
        titlePrompts.push(text);
        const respond = () => {
          if (titleMode === 'fail') {
            res.statusCode = 401;
            res.setHeader('content-type', 'application/json; charset=utf-8');
            res.end(JSON.stringify({ error: { message: 'mock unauthorized' } }));
            return;
          }
          res.statusCode = 200;
          res.setHeader('content-type', 'application/json; charset=utf-8');
          res.end(jsonCompletion(titleReplyContent));
        };
        if (titleDelayMs > 0) setTimeout(respond, titleDelayMs);
        else respond();
        return;
      }
      // 其它非流式辅助调用（如记忆提炼）：返回空 JSON 数组，不产生记忆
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

/** 建工作区 + 模拟供应商 + 一个标题留空的新对话（标题应为默认「新对话」）。 */
async function bootstrapChat(srv: RunningWebServer, root: string): Promise<{ sessionId: string }> {
  const wsPath = path.join(root, `ws-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
  fs.mkdirSync(wsPath, { recursive: true });
  const ws = await api(srv, 'POST', '/api/workspaces', { path: wsPath });
  if (ws.status !== 201) throw new Error(`创建工作区失败：${ws.status} ${JSON.stringify(ws.data)}`);
  const provider = await api(srv, 'POST', '/api/providers', {
    name: '自动标题模拟供应商',
    provider: 'openai',
    baseUrl: `http://127.0.0.1:${mockPort}/v1`,
    apiKey: 'sk-mock-auto-title',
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
  expect(session.data.session.title).toBe('新对话');
  return { sessionId: session.data.session.id };
}

async function getSessionTitle(srv: RunningWebServer, sessionId: string): Promise<string> {
  const res = await api(srv, 'GET', `/api/sessions/${sessionId}`);
  expect(res.status).toBe(200);
  return res.data.session.title as string;
}

const ORIGINAL_ENV: Record<string, string | undefined> = {};
const ENV_KEYS = ['STARUP_LLM_PROVIDER_CONCURRENCY'];

beforeAll(async () => {
  for (const key of ENV_KEYS) ORIGINAL_ENV[key] = process.env[key];
  process.env.STARUP_LLM_PROVIDER_CONCURRENCY = '3';
  tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'starup-auto-title-'));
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
  titleReplyContent = '排查登录接口超时';
  titleDelayMs = 0;
  titleMode = 'ok';
  titlePrompts = [];
  streamRequests = 0;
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
// 纯函数
// ---------------------------------------------------------------------------

describe('自动标题纯函数', () => {
  test('默认标题判断：仅空标题或「新对话」视为可自动生成', () => {
    expect(isDefaultChatTitle('新对话')).toBe(true);
    expect(isDefaultChatTitle('')).toBe(true);
    expect(isDefaultChatTitle('   ')).toBe(true);
    expect(isDefaultChatTitle(null)).toBe(true);
    expect(isDefaultChatTitle('排查登录接口超时')).toBe(false);
    expect(isDefaultChatTitle('新对话 2')).toBe(false);
  });

  test('首条消息兜底标题：去 Markdown / 压缩空白 / 超长截断加省略号', () => {
    expect(fallbackChatTitleFromMessage('')).toBe('');
    expect(fallbackChatTitleFromMessage('   ')).toBe('');
    expect(fallbackChatTitleFromMessage('帮我排查一下登录接口超时的问题')).toBe('帮我排查一下登录接口超时的问题');
    expect(fallbackChatTitleFromMessage('## 排查登录超时\n\n第一行之后的内容')).toBe('排查登录超时 第一行之后的内容');
    const long = '一'.repeat(AUTO_CHAT_TITLE_MAX_CHARS + 10);
    const title = fallbackChatTitleFromMessage(long);
    expect(title.length).toBe(AUTO_CHAT_TITLE_MAX_CHARS + 1);
    expect(title.endsWith('…')).toBe(true);
  });

  test('模型返回标题清洗：去代码块、前缀、引号、句末标点，只取第一行', () => {
    expect(normalizeAutoChatTitle('')).toBe('');
    expect(normalizeAutoChatTitle('   ')).toBe('');
    expect(normalizeAutoChatTitle('标题：排查登录接口超时')).toBe('排查登录接口超时');
    expect(normalizeAutoChatTitle('会话标题:「排查登录接口超时」。')).toBe('排查登录接口超时');
    expect(normalizeAutoChatTitle('「优化部署脚本」。\n\n说明：这句不该出现')).toBe('优化部署脚本');
    expect(normalizeAutoChatTitle('```\n修复构建失败\n```')).toBe('修复构建失败');
    expect(normalizeAutoChatTitle('Title: "Fix build failure"')).toBe('Fix build failure');
    expect(normalizeAutoChatTitle('\n\n')).toBe('');
    const long = normalizeAutoChatTitle('一'.repeat(AUTO_CHAT_TITLE_MAX_CHARS + 10));
    expect(long.length).toBe(AUTO_CHAT_TITLE_MAX_CHARS + 1);
    expect(long.endsWith('…')).toBe(true);
  });

  test('对话片段截取：最多 3 条用户/助手消息，跳过空内容', () => {
    const excerpt = buildChatTitleExcerpt([
      { role: 'user', content: '帮我排查登录超时' },
      { role: 'assistant', content: '   ' },
      { role: 'assistant', content: '先看下日志' },
      { role: 'error', content: '出错' },
      { role: 'user', content: '好的' },
    ]);
    expect(excerpt).toBe('用户：帮我排查登录超时\n助手：先看下日志\n用户：好的');
  });
});

// ---------------------------------------------------------------------------
// 集成
// ---------------------------------------------------------------------------

describe('新对话自动标题', () => {
  test('首轮沟通后自动总结标题：先落库兜底标题，再用辅助模型总结覆盖', async () => {
    const srv = await startServer('auto');
    const { sessionId } = await bootstrapChat(srv, tmpBase);
    titleDelayMs = 400;
    titleReplyContent = '排查登录接口超时';

    const sent = await api(srv, 'POST', `/api/sessions/${sessionId}/messages`, { content: '帮我排查一下登录接口超时的问题' });
    expect(sent.status).toBe(202);

    // 兜底标题同步生效：列表里不再是「新对话」（不等模型返回）
    const immediate = await api(srv, 'GET', '/api/sessions?includeArchived=true');
    const listed = immediate.data.sessions.find((s: any) => s.id === sessionId);
    expect(listed.title).toBe('帮我排查一下登录接口超时的问题');

    // 辅助模型总结完成后覆盖为更简洁的标题
    const finalTitle = await waitFor('标题被总结', async () => {
      const t = await getSessionTitle(srv, sessionId);
      return t === '排查登录接口超时' ? t : undefined;
    });
    expect(finalTitle).toBe('排查登录接口超时');
    expect(titlePrompts.length).toBeGreaterThanOrEqual(1);
    expect(titlePrompts[0]).toContain('帮我排查一下登录接口超时的问题');
    // 标题总结是独立于流式主对话的非流式调用
    expect(streamRequests).toBeGreaterThanOrEqual(1);

    // 列表接口同步返回新标题
    const after = await api(srv, 'GET', '/api/sessions?includeArchived=true');
    expect(after.data.sessions.find((s: any) => s.id === sessionId).title).toBe('排查登录接口超时');
  });

  test('用户已手动命名的对话：首轮沟通不触发自动标题，标题保持不变', async () => {
    const srv = await startServer('renamed');
    const { sessionId } = await bootstrapChat(srv, tmpBase);
    const renamed = await api(srv, 'PATCH', `/api/sessions/${sessionId}`, { title: '我的自定义标题' });
    expect(renamed.status).toBe(200);
    titleReplyContent = '不该出现的自动标题';

    const sent = await api(srv, 'POST', `/api/sessions/${sessionId}/messages`, { content: '帮我看下这个报错' });
    expect(sent.status).toBe(202);
    await waitFor('主对话运行结束', async () => {
      const view = await api(srv, 'GET', `/api/sessions/${sessionId}/messages`);
      return view.data.running === false ? true : undefined;
    });
    await sleep(150);

    expect(await getSessionTitle(srv, sessionId)).toBe('我的自定义标题');
    expect(titlePrompts).toEqual([]);
  });

  test('辅助模型不可用（标题请求失败）：保留首条消息兜底标题，不影响对话', async () => {
    const srv = await startServer('fallback');
    const { sessionId } = await bootstrapChat(srv, tmpBase);
    titleMode = 'fail';

    const sent = await api(srv, 'POST', `/api/sessions/${sessionId}/messages`, { content: '检查一下依赖版本是否过旧' });
    expect(sent.status).toBe(202);
    const fallback = await waitFor('兜底标题生效', async () => {
      const t = await getSessionTitle(srv, sessionId);
      return t === '检查一下依赖版本是否过旧' ? t : undefined;
    });
    expect(fallback).toBe('检查一下依赖版本是否过旧');
    await waitFor('标题请求已发出并被拒绝', () => (titlePrompts.length >= 1 ? true : undefined));
    await waitFor('主对话运行结束', async () => {
      const view = await api(srv, 'GET', `/api/sessions/${sessionId}/messages`);
      return view.data.running === false ? true : undefined;
    });
    await sleep(200);

    // 标题请求被拒绝后不会覆盖兜底标题，对话本身不受影响
    expect(await getSessionTitle(srv, sessionId)).toBe('检查一下依赖版本是否过旧');
    const view2 = await api(srv, 'GET', `/api/sessions/${sessionId}/messages`);
    const assistant = [...view2.data.messages].reverse().find((m: any) => m.role === 'assistant');
    expect(assistant?.content).toContain('好的，我来帮你看看');
  });
});
