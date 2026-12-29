/**
 * 审批执行说明（approval rationale）测试（不访问外网、不调用真实大模型）：
 * - approvals 表用 ensureColumn 迁移补列，旧数据读取默认为 null
 * - insertApproval / getApproval / listApprovals 保存并返回 rationale（可选，旧调用不传时为 null）
 * - runner 的说明提取规则：正文优先、仅思考时回退、长度截断、空则 null
 * - 走一次需要审批的真实工具调用：审批记录带本轮输出说明，且经 /api/approvals 与 /api/inbox 透出
 */
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { DatabaseSync } from 'node:sqlite';
import { startWebServer, RunningWebServer } from '../server';
import { WebStore } from '../store';
import { ApprovalRequest } from '../types';
import {
  APPROVAL_RATIONALE_CONTENT_LIMIT,
  APPROVAL_RATIONALE_REASONING_LIMIT,
  extractApprovalRationale,
} from '../runner';
import { savePolicy } from '../policy';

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

function textReply(text: string): MockReply {
  return {
    sseText: [
      chunk({ role: 'assistant', content: text }, null),
      chunk({}, 'stop', { usage: { prompt_tokens: 12, completion_tokens: 6, total_tokens: 18 } }),
      'data: [DONE]\n\n',
    ].join(''),
  };
}

/** 一轮里同时输出说明文字（或仅思考）并请求一个需要审批的工具调用。 */
function explainThenToolReply(
  id: string,
  name: string,
  args: any,
  opts: { content?: string; reasoning?: string }
): MockReply {
  const parts: string[] = [];
  if (opts.reasoning) parts.push(chunk({ role: 'assistant', reasoning_content: opts.reasoning }, null));
  parts.push(
    chunk(
      {
        role: 'assistant',
        ...(opts.content ? { content: opts.content } : {}),
        tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: '' } }],
      },
      null
    )
  );
  parts.push(chunk({ tool_calls: [{ index: 0, function: { arguments: JSON.stringify(args) } }] }, null));
  parts.push(chunk({}, 'tool_calls', { usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 } }));
  parts.push('data: [DONE]\n\n');
  return { sseText: parts.join('') };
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
    name: '审批说明模拟供应商',
    provider: 'openai',
    baseUrl: `http://127.0.0.1:${mockPort}/v1`,
    apiKey: 'sk-mock-approval-rationale',
    defaultModel: 'mock-model',
    models: [{ id: 'mock-model', source: 'manual' }],
    maxTokens: 512,
  });
  if (provider.status !== 201) throw new Error(`创建模型配置失败：${provider.status} ${JSON.stringify(provider.data)}`);
  const session = await api(srv, 'POST', '/api/sessions', {
    workspaceId: ws.data.workspace.id,
    agentId: 'builtin-assistant',
    title: '审批说明测试',
    isolation: false,
  });
  if (session.status !== 201) throw new Error(`创建会话失败：${session.status} ${JSON.stringify(session.data)}`);
  // 此用例覆盖写入审批链路；普通咨询只读，未规划的对话任务也不授予写工具。
  const taskSessionId = session.data.session.id;
  const promoted = await api(srv, 'POST', `/api/sessions/${taskSessionId}/start-task`, {
    title: '审批说明链路', goal: '验证审批说明', acceptance: ['审批通过并写入'], autoStart: false,
  });
  if (promoted.status !== 201) throw new Error(`创建审批任务失败：${promoted.status} ${JSON.stringify(promoted.data)}`);
  // 这条用例只验证审批生命周期；在真实 chat 任务会话里模拟规划后的 step 工具集。
  const row = srv.store.getSessionRow(taskSessionId)!;
  const original = (srv.runner as any).buildToolset.bind(srv.runner) as (...args: unknown[]) => unknown;
  (srv.runner as any).buildToolset = (
    _r: unknown, agent: any, _wf: any, runId: string, readonly: boolean,
  ) => original(
    { ...row, kind: 'step', parentTaskId: taskSessionId }, agent,
    { mode: 'step', taskId: taskSessionId, stageId: row.taskStatus!, stepId: 'approval-rationale' },
    runId, readonly, false, false, true,
  );
  return { workspaceId: ws.data.workspace.id, sessionId: taskSessionId };
}

const ORIGINAL_ENV: Record<string, string | undefined> = {};
const ENV_KEYS = ['STARUP_LLM_PROVIDER_CONCURRENCY'];

beforeAll(async () => {
  for (const key of ENV_KEYS) ORIGINAL_ENV[key] = process.env[key];
  process.env.STARUP_LLM_PROVIDER_CONCURRENCY = '3';
  tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'starup-approval-rationale-'));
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
// 1. 说明提取纯函数
// ---------------------------------------------------------------------------

describe('extractApprovalRationale', () => {
  it('优先使用正文并清理首尾空白', () => {
    expect(
      extractApprovalRationale({ content: '  我要写入说明文件，便于后续核对。 \n', reasoning: '先想一想' })
    ).toBe('我要写入说明文件，便于后续核对。');
  });

  it('正文为空或只有空白时回退到思考内容', () => {
    expect(extractApprovalRationale({ content: '   \n', reasoning: '  因为需要落盘记录，所以先写入文件。 ' })).toBe(
      '因为需要落盘记录，所以先写入文件。'
    );
    expect(extractApprovalRationale({ reasoning: '只有思考内容。' })).toBe('只有思考内容。');
  });

  it('超长正文截断到上限并保留开头', () => {
    const out = extractApprovalRationale({ content: '开头说明：' + 'a'.repeat(3000) + '结尾' });
    expect(out).not.toBeNull();
    expect(out!.length).toBe(APPROVAL_RATIONALE_CONTENT_LIMIT);
    expect(out!.startsWith('开头说明：')).toBe(true);
    expect(out!.endsWith('…')).toBe(true);
  });

  it('超长思考内容截断到上限并保留结尾', () => {
    const out = extractApprovalRationale({ reasoning: '思路开始：' + 'b'.repeat(3000) + '结论是关键' });
    expect(out).not.toBeNull();
    expect(out!.length).toBe(APPROVAL_RATIONALE_REASONING_LIMIT);
    expect(out!.startsWith('…')).toBe(true);
    expect(out!.endsWith('结论是关键')).toBe(true);
  });

  it('两者皆空或缺失时返回 null', () => {
    expect(extractApprovalRationale(null)).toBeNull();
    expect(extractApprovalRationale(undefined)).toBeNull();
    expect(extractApprovalRationale({})).toBeNull();
    expect(extractApprovalRationale({ content: '  \n', reasoning: ' \t ' })).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// 2. Store 迁移与 CRUD
// ---------------------------------------------------------------------------

function approvalFixture(overrides: Partial<ApprovalRequest> = {}): ApprovalRequest {
  return {
    id: 'appr-fixture-1',
    taskId: null,
    sessionId: 'sess-fixture',
    runId: 'run-fixture',
    agentName: '总控助手',
    toolName: 'write_file',
    actionKey: 'write:file',
    category: 'write',
    title: '写入 notes.txt',
    detail: '在工作区写入 notes.txt',
    target: 'notes.txt',
    effect: 'ask',
    risk: 'medium',
    status: 'pending',
    decisionNote: '',
    createdAt: 1700000000000,
    decidedAt: null,
    ...overrides,
  };
}

describe('approvals.rationale 迁移与 CRUD', () => {
  it('旧库没有 rationale 列时自动补列，旧行读取为 null，并保留后续写入与更新', () => {
    const dataDir = path.join(tmpBase, `legacy-store-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
    const first = new WebStore(dataDir);
    first.close();

    // 模拟旧版本数据库：去掉 rationale 列并写入一条旧审批。
    const raw = new DatabaseSync(path.join(dataDir, 'web.db'));
    raw.exec('ALTER TABLE approvals DROP COLUMN rationale');
    raw
      .prepare(
        `INSERT INTO approvals (id, task_id, session_id, run_id, agent_name, tool_name, action_key, category, title, detail, target, effect, risk, status, decision_note, created_at, decided_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        'legacy-appr',
        null,
        'legacy-session',
        null,
        '总控助手',
        'write_file',
        'write:file',
        'write',
        '旧审批',
        '旧审批详情',
        'a.txt',
        'ask',
        'medium',
        'pending',
        '',
        1000,
        null
      );
    raw.close();

    const store = new WebStore(dataDir);
    try {
      const migratedCols = store.listApprovals({}).map((a) => a.rationale);
      expect(Array.isArray(migratedCols)).toBe(true);
      const legacy = store.getApproval('legacy-appr');
      expect(legacy).not.toBeNull();
      expect(legacy!.rationale).toBeNull();
      expect(legacy!.title).toBe('旧审批');

      // 新调用带说明
      store.insertApproval(approvalFixture({ id: 'appr-with-rationale', rationale: '先写记录，便于后续核对。' }));
      const withRationale = store.getApproval('appr-with-rationale');
      expect(withRationale!.rationale).toBe('先写记录，便于后续核对。');
      expect(store.listApprovals({ status: 'pending' }).find((a) => a.id === 'appr-with-rationale')!.rationale).toBe(
        '先写记录，便于后续核对。'
      );

      // 旧调用不传 rationale 时落为 null
      store.insertApproval(approvalFixture({ id: 'appr-without-rationale' }));
      expect(store.getApproval('appr-without-rationale')!.rationale).toBeNull();

      // 更新状态不影响已有说明
      const updated = store.updateApproval('appr-with-rationale', {
        status: 'approved',
        decisionNote: '同意',
        decidedAt: 1700000001000,
      });
      expect(updated!.status).toBe('approved');
      expect(updated!.rationale).toBe('先写记录，便于后续核对。');
    } finally {
      store.close();
    }

    // 再次打开确认列确实存在于表结构中
    const reopened = new DatabaseSync(path.join(dataDir, 'web.db'));
    try {
      const cols = reopened.prepare('PRAGMA table_info(approvals)').all() as Array<{ name: string }>;
      expect(cols.some((c) => c.name === 'rationale')).toBe(true);
    } finally {
      reopened.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 3. Runner → Store → API → Inbox 全链路
// ---------------------------------------------------------------------------

describe('审批记录携带 Agent 本轮执行说明（全链路）', () => {
  it('本轮正文作为说明：审批、收件箱与决定响应均返回 rationale', async () => {
    const srv = await startServer('content-flow');
    savePolicy(srv.store, { write: 'ask' });
    const { workspaceId, sessionId } = await bootstrapChat(srv, path.join(tmpBase, 'content-flow'));
    const wsPath = path.join(tmpBase, 'content-flow', 'ws');
    expect(workspaceId).toBeTruthy();
    const sse = await openSessionEvents(srv, sessionId);
    try {
      const rationaleText = '先把结果写入 note.txt，方便你直接查看交付内容。';
      queue = [
        explainThenToolReply('call_write', 'write', { file_path: 'note.txt', content: 'hello' }, { content: rationaleText }),
        textReply('已完成写入。'),
      ];
      const res = await api(srv, 'POST', `/api/sessions/${sessionId}/messages`, { content: '请把结果写入 note.txt' });
      expect(res.status).toBe(202);
      const runId = res.data.runId as string;

      const pending = await waitFor('审批进入待处理', () =>
        srv.store.listApprovals({ status: 'pending', sessionId }).find((a) => a.toolName === 'write')
      );
      expect(pending.rationale).toBe(rationaleText);

      const listRes = await api(srv, 'GET', '/api/approvals?status=pending');
      expect(listRes.status).toBe(200);
      expect(listRes.data.approvals.find((a: ApprovalRequest) => a.id === pending.id)!.rationale).toBe(rationaleText);

      const inboxRes = await api(srv, 'GET', '/api/inbox');
      expect(inboxRes.status).toBe(200);
      const items = (inboxRes.data.groups || []).flatMap((g: any) => g.items || []) as any[];
      const inboxItem = items.find((it: any) => it.group === 'approval' && it.approvalId === pending.id);
      expect(inboxItem).toBeTruthy();
      expect(inboxItem.rationale).toBe(rationaleText);

      const decide = await api(srv, 'POST', `/api/approvals/${pending.id}`, { decision: 'approve_once', note: '' });
      expect(decide.status).toBe(200);
      expect(decide.data.approval.status).toBe('approved');
      expect(decide.data.approval.rationale).toBe(rationaleText);

      const end = await waitFor('run_end', () => sse.events().find((e) => e.type === 'run_end' && e.runId === runId));
      expect(end).toBeTruthy();
      await waitFor('文件已写入', () => fs.existsSync(path.join(wsPath, 'note.txt')));
      expect(fs.readFileSync(path.join(wsPath, 'note.txt'), 'utf8')).toBe('hello');
    } finally {
      sse.stop();
    }
  });

  it('正文为空时回退到本轮思考内容', async () => {
    const srv = await startServer('reasoning-flow');
    savePolicy(srv.store, { write: 'ask' });
    const { sessionId } = await bootstrapChat(srv, path.join(tmpBase, 'reasoning-flow'));
    const wsPath = path.join(tmpBase, 'reasoning-flow', 'ws');
    const sse = await openSessionEvents(srv, sessionId);
    try {
      const reasoningText = '用户需要交付结果落盘，写入 note.txt 是最直接的记录方式，之后我会汇报结果。';
      queue = [
        explainThenToolReply('call_write', 'write', { file_path: 'note.txt', content: 'hello' }, { reasoning: reasoningText }),
        textReply('已完成写入。'),
      ];
      const res = await api(srv, 'POST', `/api/sessions/${sessionId}/messages`, { content: '请把结果写入 note.txt' });
      expect(res.status).toBe(202);
      const runId = res.data.runId as string;

      const pending = await waitFor('审批进入待处理', () =>
        srv.store.listApprovals({ status: 'pending', sessionId }).find((a) => a.toolName === 'write')
      );
      expect(pending.rationale).toBe(reasoningText);

      const inboxRes = await api(srv, 'GET', '/api/inbox');
      const items = (inboxRes.data.groups || []).flatMap((g: any) => g.items || []) as any[];
      const inboxItem = items.find((it: any) => it.group === 'approval' && it.approvalId === pending.id);
      expect(inboxItem.rationale).toBe(reasoningText);

      const decide = await api(srv, 'POST', `/api/approvals/${pending.id}`, { decision: 'approve_once', note: '' });
      expect(decide.status).toBe(200);
      await waitFor('run_end', () => sse.events().find((e) => e.type === 'run_end' && e.runId === runId));
      await waitFor('文件已写入', () => fs.existsSync(path.join(wsPath, 'note.txt')));
    } finally {
      sse.stop();
    }
  });
});
