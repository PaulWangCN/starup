/**
 * 端到端回归：任务执行中总控调用 ask_user 挂起提问时，任务对外表现为「待你处理」。
 * 真实链路：WebStore + McpManager + WebRunner + WorkflowOrchestrator + createWebApp + 本地 Mock LLM。
 * - 用例 1：挂起后 GET /tasks?summary=1、GET /sessions/:id、GET /inbox 一致呈现 question attention；
 * - 用例 2：回答后 pending 问题清空、question attention 消失、收件箱 waiting 分组条目消失。
 */
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { WebStore } from '../store';
import { McpManager } from '../mcp';
import { WebRunner } from '../runner';
import { createWebApp } from '../app';
import { WorkflowOrchestrator } from '../orchestrator';

jest.setTimeout(90000);

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

let tmpBase = '';
let store: WebStore;
let mcp: McpManager;
let runner: WebRunner;
let orchestrator: WorkflowOrchestrator;
let server: http.Server;
let mockServer: http.Server;
let base = '';
let workspaceId = '';
const requestedToolNames: string[] = [];

const ASK_TITLE = '数据库迁移采用哪种策略？';
const ASK_OPTIONS = ['方案 A：停机窗口迁移', '方案 B：在线双写迁移'];

function sseResponse(chunks: any[]): string {
  return chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n';
}

function toolResponse(name: string, args: Record<string, unknown>): string {
  return sseResponse([
    {
      choices: [
        {
          delta: {
            tool_calls: [
              { index: 0, id: `call_${name}`, type: 'function', function: { name, arguments: JSON.stringify(args) } },
            ],
          },
          finish_reason: 'tool_calls',
        },
      ],
    },
    { choices: [{ delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } },
  ]);
}

function textResponse(text: string): string {
  return sseResponse([
    { choices: [{ delta: { content: text }, finish_reason: null }] },
    { choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } },
  ]);
}

async function api(method: string, urlPath: string, body?: any): Promise<{ status: number; data: any }> {
  const res = await fetch(base + urlPath, {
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

async function waitFor<T>(fn: () => Promise<T | null | undefined | false>, timeoutMs = 30000): Promise<T> {
  const started = Date.now();
  let last: any = null;
  while (Date.now() - started < timeoutMs) {
    last = await fn();
    if (last) return last as T;
    await sleep(80);
  }
  throw new Error(`waitFor 超时，最后结果：${JSON.stringify(last)}`);
}

function waitingItems(inbox: any): any[] {
  const group = (inbox?.groups || []).find((g: any) => g.key === 'waiting');
  return group?.items || [];
}

beforeAll(async () => {
  tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'starup-task-ask-'));
  const dataDir = path.join(tmpBase, 'data');
  const wsDir = path.join(tmpBase, 'workspace');
  fs.mkdirSync(wsDir, { recursive: true });
  fs.writeFileSync(path.join(wsDir, 'README.md'), '任务待你处理回归工作区\n', 'utf8');

  mockServer = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      if (!req.url || !req.url.includes('/chat/completions') || req.method !== 'POST') {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'not found' }));
        return;
      }
      let payload: any = {};
      try {
        payload = JSON.parse(raw || '{}');
      } catch {
        /* ignore */
      }
      const tools: string[] = (payload.tools || []).map((t: any) => t?.function?.name).filter(Boolean);
      const messages: any[] = payload.messages || [];
      const last = messages[messages.length - 1];
      let reply: string;
      if (tools.includes('ask_user') && last?.role !== 'tool' && !messages.some((m) => m.role === 'assistant')) {
        requestedToolNames.push(...tools);
        reply = toolResponse('ask_user', {
          title: ASK_TITLE,
          detail: '方案 A 风险低但需要停机几分钟；方案 B 在线迁移但实现成本更高。我建议方案 A。',
          options: ASK_OPTIONS,
          allowMultiple: false,
          allowFreeText: true,
        });
      } else if (last?.role === 'tool') {
        reply = textResponse('收到回答，继续执行。');
      } else {
        reply = textResponse('普通回复。');
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      res.end(reply);
    });
  });
  await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', () => resolve()));
  const mockPort = (mockServer.address() as any).port;

  store = new WebStore(dataDir);
  const noop = () => undefined;
  mcp = new McpManager(store, noop);
  runner = new WebRunner(store, mcp, noop);
  orchestrator = new WorkflowOrchestrator(store, runner);
  const ctx = createWebApp(store, mcp, runner, { apiOnly: true, orchestrator });
  server = http.createServer(ctx.app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  base = `http://127.0.0.1:${(server.address() as any).port}/api`;

  const created = await api('POST', '/providers', {
    name: 'Mock Task Ask LLM',
    provider: 'deepseek',
    baseUrl: `http://127.0.0.1:${mockPort}/v1`,
    apiKey: 'sk-mock-task-ask-test',
    models: [{ id: 'mock-chat', name: 'Mock Chat' }],
    defaultModel: 'mock-chat',
  });
  expect(created.status).toBe(201);
  const activated = await api('POST', `/providers/${created.data.provider.id}/activate`, { model: 'mock-chat' });
  expect(activated.status).toBe(200);
  const ws = await api('POST', '/workspaces', { path: wsDir, name: '任务待你处理回归工作区' });
  expect(ws.status).toBe(201);
  workspaceId = ws.data.workspace.id;
});

afterAll(async () => {
  try {
    await runner?.shutdown?.();
  } catch {
    /* ignore */
  }
  try {
    await mcp?.shutdown?.();
  } catch {
    /* ignore */
  }
  await new Promise<void>((resolve) => {
    if (!server) return resolve();
    try {
      server.close(() => resolve());
      (server as any).closeAllConnections?.();
    } catch {
      resolve();
    }
  });
  await new Promise<void>((resolve) => {
    if (!mockServer) return resolve();
    try {
      mockServer.close(() => resolve());
      (mockServer as any).closeAllConnections?.();
    } catch {
      resolve();
    }
  });
  try {
    store?.close?.();
  } catch {
    /* ignore */
  }
  try {
    if (tmpBase) fs.rmSync(tmpBase, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch {
    /* Windows 上 SQLite/WAL 句柄可能稍晚释放，不影响测试结果 */
  }
});

describe('任务执行中 ask_user → 任务进入「待你处理」', () => {
  let taskId = '';

  // 两个用例共享同一任务状态：先挂起提问 → 断言 → 再回答 → 断言，避免并行竞态。
  test('挂起提问：任务 summary 的 phase=developing、waitingOnYou、attention.kind=question；会话与收件箱一致', async () => {
    const created = await api('POST', '/tasks', {
      title: '待你处理回归任务',
      workspaceId,
      agentId: 'builtin-assistant',
      boardId: 'board-default',
      autoFlow: false,
      isolation: false,
    });
    expect(created.status).toBe(201);
    taskId = created.data.task.id;

    const started = await api('POST', `/tasks/${taskId}/workflow/start`, {});
    expect(started.status).toBe(200);

    const question = await waitFor(async () => {
      const res = await api('GET', `/questions?status=pending&taskId=${taskId}`);
      return res.data.questions?.[0] || null;
    });
    expect(question.taskId).toBe(taskId);
    expect(question.sessionId).toBe(taskId);
    expect(question.title).toBe(ASK_TITLE);
    expect(question.options).toEqual(ASK_OPTIONS);
    expect(requestedToolNames).toContain('ask_user');

    // 看板 summary 接口：卡片应进入「待你处理」
    const list = await api('GET', '/tasks?summary=1');
    expect(list.status).toBe(200);
    const summary = (list.data.tasks || []).find((t: any) => t.id === taskId);
    expect(summary).toBeTruthy();
    expect(summary.task.phase).toBe('developing');
    expect(summary.task.waitingOnYou).toBe(true);
    expect(summary.task.attention?.kind).toBe('question');
    expect(summary.task.attention?.title).toContain('等你回答');

    // 任务页会话详情：同样呈现 waitingOnYou + question attention
    const detail = await api('GET', `/sessions/${taskId}`);
    expect(detail.status).toBe(200);
    expect(detail.data.session.task.waitingOnYou).toBe(true);
    expect(detail.data.session.task.attention?.kind).toBe('question');
    expect(detail.data.session.task.attention?.title).toContain('等你回答');

    // 收件箱 waiting 分组包含 question:<qid>
    const inbox = await api('GET', '/inbox');
    expect(inbox.status).toBe(200);
    const waiting = waitingItems(inbox.data);
    const item = waiting.find((i: any) => i.id === `question:${question.id}`);
    expect(item).toBeTruthy();
    expect(item.taskId).toBe(taskId);
    expect(item.summary).toContain(ASK_TITLE);
  });

  test('回答后恢复：pending 问题清空、question attention 消失、收件箱条目消失', async () => {
    expect(taskId).toBeTruthy();
    const pendingBefore = await api('GET', `/questions?status=pending&taskId=${taskId}`);
    const qid = pendingBefore.data.questions?.[0]?.id;
    expect(qid).toBeTruthy();

    const answered = await api('POST', `/questions/${qid}/answer`, { selected: [ASK_OPTIONS[0]] });
    expect(answered.status).toBe(200);
    expect(answered.data.question.status).toBe('answered');

    // pending 问题清空
    await waitFor(async () => {
      const res = await api('GET', `/questions?status=pending&taskId=${taskId}`);
      return (res.data.questions || []).length === 0 ? true : null;
    });

    // question attention 消失（之后可能是 reply 等待态，属正常行为，不断言 waitingOnYou 为 false）
    await waitFor(async () => {
      const detail = await api('GET', `/sessions/${taskId}`);
      const task = detail.data.session?.task;
      return task && task.attention?.kind !== 'question' && !(task.waitingOnYou === true && task.attention?.kind === 'question')
        ? true
        : null;
    });

    // 收件箱 waiting 分组不再含 question:<qid>
    await waitFor(async () => {
      const inbox = await api('GET', '/inbox');
      const waiting = waitingItems(inbox.data);
      return waiting.some((i: any) => i.id === `question:${qid}`) ? null : true;
    });

    // 回答后本轮继续执行并产生助手文本（mock 收到 tool 后回文本）
    await waitFor(async () => {
      const detail = await api('GET', `/sessions/${taskId}`);
      return detail.data.session?.running ? null : true;
    });
  });
});
