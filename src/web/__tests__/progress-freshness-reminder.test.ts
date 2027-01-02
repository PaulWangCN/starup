/**
 * 进度清单保鲜提醒（D）端到端回归（本地模拟供应商，不访问外网）：
 * - 总控任务连续 PROGRESS_FRESHNESS_STEP_LIMIT 步未调用 update_progress 且清单仍有未完成项时，
 *   追加一次性系统提醒（只进本次 run 的模型上下文、不落库），并记一条任务事件；
 * - 成功调用 update_progress 后计数与提醒状态重置（必须再连续 12 步才会再次提醒）；
 * - 清单全部已完成时即使连续 12 步不更新也不提醒。
 */
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { startWebServer, RunningWebServer } from '../server';
import { PROGRESS_FRESHNESS_STEP_LIMIT, progressFreshnessReminderText } from '../runner';
import type { TaskProgressItem } from '../types';

jest.setTimeout(120000);

interface MockReply {
  sseText: string;
}

let mockServer: http.Server;
let mockPort = 0;
let queue: MockReply[] = [];
let received: any[] = [];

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

function textReply(text: string): MockReply {
  return {
    sseText: [
      chunk({ role: 'assistant', content: text }, null),
      chunk({}, 'stop', { usage: { prompt_tokens: 12, completion_tokens: 6, total_tokens: 18 } }),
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
      received.push({ url: req.url, body: parsed });
      if (parsed.stream !== true) {
        res.statusCode = 200;
        res.setHeader('content-type', 'application/json; charset=utf-8');
        res.end(
          JSON.stringify({
            id: 'mock-completion',
            object: 'chat.completion',
            choices: [{ index: 0, message: { role: 'assistant', content: '无新增长期记忆。' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
          })
        );
        return;
      }
      const reply = queue.shift() ?? textReply('默认回复');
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

async function waitFor<T>(label: string, fn: () => T | undefined | false | Promise<T | undefined | false>, timeoutMs = 60000, everyMs = 40): Promise<T> {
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
function toolNames(payload: any): string[] {
  return (payload?.tools || []).map((t: any) => String(t?.function?.name ?? '')).filter(Boolean);
}

/** 本次运行期间发给总控（coordinator 工具集）的模型请求。 */
function coordinatorRequests(): any[] {
  return received.filter((r) => r.body?.stream === true && toolNames(r.body).includes('dispatch_worker'));
}

function messagesOf(req: any): any[] {
  return Array.isArray(req?.body?.messages) ? req.body.messages : [];
}

/** 某次请求上下文里被注入的进度保鲜提醒条数（role:'system'，不落库）。 */
function freshnessReminderCount(req: any): number {
  return messagesOf(req).filter((m) => m?.role === 'system' && String(m?.content ?? '').includes('[进度保鲜提醒]')).length;
}

async function setupWorkspaceAndProvider(srv: RunningWebServer): Promise<{ workspaceId: string }> {
  const wsPath = path.join(tmpBase, `ws-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
  fs.mkdirSync(wsPath, { recursive: true });
  const ws = await api(srv, 'POST', '/api/workspaces', { path: wsPath });
  if (ws.status !== 201) throw new Error(`创建工作区失败：${ws.status} ${JSON.stringify(ws.data)}`);
  const provider = await api(srv, 'POST', '/api/providers', {
    name: '进度保鲜模拟供应商',
    provider: 'openai',
    baseUrl: `http://127.0.0.1:${mockPort}/v1`,
    apiKey: 'sk-mock-progress-freshness',
    defaultModel: 'mock-model',
    models: [{ id: 'mock-model', source: 'manual' }],
    maxTokens: 512,
  });
  if (provider.status !== 201) throw new Error(`创建模型配置失败：${provider.status} ${JSON.stringify(provider.data)}`);
  const activated = await api(srv, 'POST', `/api/providers/${provider.data.provider.id}/activate`, { model: 'mock-model' });
  if (activated.status !== 200) throw new Error(`激活模型配置失败：${activated.status} ${JSON.stringify(activated.data)}`);
  return { workspaceId: ws.data.workspace.id };
}

async function createCoordinatorTask(srv: RunningWebServer, workspaceId: string, title: string): Promise<string> {
  const created = await api(srv, 'POST', '/api/tasks', {
    workspaceId,
    title,
    description: '',
    autoFlow: false,
    isolation: false,
  });
  if (created.status !== 201) throw new Error(`创建任务失败：${created.status} ${JSON.stringify(created.data)}`);
  return created.data.task.id as string;
}

async function startTask(srv: RunningWebServer, taskId: string): Promise<void> {
  const started = await api(srv, 'POST', `/api/tasks/${taskId}/workflow/start`);
  if (started.status !== 200) throw new Error(`启动总控失败：${started.status} ${JSON.stringify(started.data)}`);
}

/** i 号 glob 回复（参数互不相同，避免被重复调用守卫拦截）。 */
function globReply(i: number): MockReply {
  return toolCallReply(`call_glob_${i}`, 'glob', { pattern: `probe_${i}_*.txt` });
}

function progressItems(): TaskProgressItem[] {
  return [
    { title: '实现', status: 'active', done: 0, total: 1, weight: 1 },
    { title: '测试', status: 'pending', done: 0, total: 1, weight: 1 },
  ];
}

beforeAll(async () => {
  tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'starup-progress-freshness-'));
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
  queue = [];
  received = [];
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

describe('进度清单保鲜提醒', () => {
  test('常量与提醒文案：12 步阈值 + 中文一次性提醒', () => {
    expect(PROGRESS_FRESHNESS_STEP_LIMIT).toBe(12);
    const text = progressFreshnessReminderText({ steps: 12, done: 1, total: 3 });
    expect(text).toContain('[进度保鲜提醒]');
    expect(text).toContain('你已连续 12 步没有调用 update_progress');
    expect(text).toContain('当前清单 1/3 项完成');
    expect(text).toContain('update_progress');
    expect(text).toContain('不是新的用户需求');
  });

  test('连续 12 步未调用 update_progress 注入一次性提醒；成功更新后计数重置、同一 run 不重复提醒', async () => {
    const srv = await startServer('freshness-remind');
    const { workspaceId } = await setupWorkspaceAndProvider(srv);
    const taskId = await createCoordinatorTask(srv, workspaceId, '进度清单保鲜提醒');
    srv.store.setTaskProgressItems(taskId, progressItems());

    // 请求顺序：6×glob → update_progress（计数重置）→ 12×glob（触发提醒）→ 2×glob（不重复提醒）→ 默认文本
    const replies: MockReply[] = [];
    for (let i = 0; i < 6; i += 1) replies.push(globReply(i));
    replies.push(toolCallReply('call_update_progress_1', 'update_progress', { items: progressItems() }));
    for (let i = 6; i < 18; i += 1) replies.push(globReply(i));
    replies.push(globReply(18));
    replies.push(globReply(19));
    queue = replies;
    await startTask(srv, taskId);

    const reqs = await waitFor('等待第 13 步后的模型请求（含提醒）', () => {
      const list = coordinatorRequests();
      return list.length >= 22 ? list : false;
    });

    // 前 19 次请求（请求 1..19 对应 6 glob + 1 update + 12 glob 的工具返回）都没有提醒：
    // 若 update_progress 后没有重置计数，请求 18 就会带上提醒。
    for (let i = 0; i < 19; i += 1) expect(freshnessReminderCount(reqs[i])).toBe(0);

    // 第 20 次请求（第 12 个 glob 的工具结果之后）起注入提醒，且同一 run 内只有一条。
    for (const i of [19, 20, 21]) {
      expect(freshnessReminderCount(reqs[i])).toBe(1);
      const reminder = messagesOf(reqs[i]).find(
        (m: any) => m?.role === 'system' && String(m?.content ?? '').includes('[进度保鲜提醒]')
      );
      const content = String(reminder?.content ?? '');
      expect(content).toContain('你已连续 12 步没有调用 update_progress');
      expect(content).toContain('当前清单 0/2 项完成');
      expect(content).toContain('不是新的用户需求');
    }

    // 提醒只进本次 run 的模型上下文，不落库
    expect(srv.store.listMessages(taskId).some((m: any) => String(m.content ?? '').includes('[进度保鲜提醒]'))).toBe(false);
    // 可观测：一条任务事件记录本次提醒
    const events = srv.store.listTaskEvents(taskId).filter((e: any) => e.payload?.kind === 'progress_freshness_reminder');
    expect(events).toHaveLength(1);
    expect(events[0].title).toContain('进度清单已连续 12 步未更新');
    expect(events[0].payload).toMatchObject({ steps: 12, done: 0, total: 2 });

    // 收尾：清空回复队列并暂停任务，避免后台运行继续消耗请求
    queue = [];
    await api(srv, 'POST', `/api/tasks/${taskId}/workflow/pause`, { reason: '测试收尾' });
    await waitFor(
      '等待任务暂停后运行结束',
      async () => {
        const res = await api(srv, 'GET', `/api/tasks/${taskId}/workflow`);
        return !!res.data?.workflow && !res.data.workflow.running;
      },
      15000
    );
  });

  test('清单全部已完成（无未完成项）时连续 12 步不更新也不提醒', async () => {
    const srv = await startServer('freshness-all-done');
    const { workspaceId } = await setupWorkspaceAndProvider(srv);
    const taskId = await createCoordinatorTask(srv, workspaceId, '清单全部完成不提醒');
    srv.store.setTaskProgressItems(taskId, [{ title: '实现', status: 'done', done: 1, total: 1, weight: 1 }]);

    queue = Array.from({ length: 14 }, (_, i) => globReply(i));
    await startTask(srv, taskId);

    const reqs = await waitFor('等待连续 14 步 glob 后的模型请求', () => {
      const list = coordinatorRequests();
      return list.length >= 15 ? list : false;
    });
    for (const req of reqs.slice(0, 15)) expect(freshnessReminderCount(req)).toBe(0);
    const events = srv.store.listTaskEvents(taskId).filter((e: any) => e.payload?.kind === 'progress_freshness_reminder');
    expect(events).toHaveLength(0);

    queue = [];
    await api(srv, 'POST', `/api/tasks/${taskId}/workflow/pause`, { reason: '测试收尾' });
    await waitFor(
      '等待任务暂停后运行结束',
      async () => {
        const res = await api(srv, 'GET', `/api/tasks/${taskId}/workflow`);
        return !!res.data?.workflow && !res.data.workflow.running;
      },
      15000
    );
  });
});
