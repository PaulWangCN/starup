/**
 * 子代理工具调用结构化元数据（SubagentToolMeta）测试：真实 WebRunner + WorkflowOrchestrator + SQLite + 本地 Mock LLM。
 * 覆盖：
 * - delegate_task 成功与失败（超时）都在落库消息 toolCalls、SSE tool_call_end 与实时 LiveToolCall 携带 kind:'delegate'；
 * - dispatch_worker 在落库消息 toolCalls、SSE tool_call_end、LiveToolCall 携带 kind:'worker' 与 workerId/sessionId；
 * - 既有 task_events（delegation / worker_dispatch）字段保持不变。
 */
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { WebStore } from '../store';
import { McpManager } from '../mcp';
import { WebRunner, DELEGATION_LIMITS } from '../runner';
import { createWebApp } from '../app';

jest.setTimeout(90000);

let tmpBase = '';
let store: WebStore;
let mcp: McpManager;
let runner: WebRunner;
let server: http.Server;
let mockServer: http.Server;
let base = '';
let providerId = '';
let scenario: 'delegate' | 'delegate-timeout' | 'worker' = 'delegate';
const createdTaskIds: string[] = [];
const delegatedResults: string[] = [];

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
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

function sseResponse(chunks: any[]): string {
  return chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n';
}

function textResponse(text: string): string {
  return sseResponse([
    { choices: [{ delta: { content: text }, finish_reason: null }] },
    { choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } },
  ]);
}

function toolResponse(name: string, args: Record<string, unknown>): string {
  return sseResponse([
    {
      choices: [
        {
          delta: {
            tool_calls: [
              { index: 0, id: `call_${name}_${Math.random().toString(36).slice(2, 8)}`, type: 'function', function: { name, arguments: JSON.stringify(args) } },
            ],
          },
          finish_reason: 'tool_calls',
        },
      ],
    },
    { choices: [{ delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } },
  ]);
}

function toolNames(payload: any): string[] {
  return (payload?.tools || []).map((t: any) => t?.function?.name).filter(Boolean) as string[];
}

function isChildPayload(payload: any): boolean {
  const sys = payload?.messages?.[0]?.content;
  return typeof sys === 'string' && sys.includes('通过 delegate_task 委派的只读子代理');
}

const DELEGATE_CHILD_PROMPT = '你是只读调研子代理：只读阅读 README.md 并给出带证据的结论，不修改任何文件，不执行命令，结论需注明依据行号。';

function decide(payload: any): { body: string } | null {
  const tools = toolNames(payload);
  const messages: any[] = payload?.messages || [];
  const lastRole = messages[messages.length - 1]?.role;
  const lastContent = typeof messages[messages.length - 1]?.content === 'string' ? messages[messages.length - 1].content : '';

  if (scenario === 'worker') {
    if (tools.includes('dispatch_worker')) {
      const toolMsgs = messages.filter((m: any) => m.role === 'tool');
      if (toolMsgs.length === 0) {
        return { body: toolResponse('dispatch_worker', { name: '实现文件', role: '编码子代理', task: '读取 README.md 并汇报。' }) };
      }
      return { body: textResponse('已派发子代理，等待它汇报。') };
    }
    if (tools.includes('write') && tools.includes('edit') && tools.includes('bash')) {
      return { body: textResponse('子代理完成：无需改动。') };
    }
    return { body: textResponse('结束。') };
  }

  if (isChildPayload(payload)) {
    if (scenario === 'delegate-timeout') return null;
    const toolMsgs = messages.filter((m: any) => m.role === 'tool');
    if (toolMsgs.length === 0) return { body: toolResponse('read', { file_path: 'README.md' }) };
    return { body: textResponse('结论：README.md 的内容为 SUBAGENT_META_OK（依据：README.md:1）。') };
  }
  if (tools.includes('delegate_task')) {
    if (lastRole === 'tool') {
      delegatedResults.push(lastContent);
      return { body: textResponse('主流程完成：已收到委派结果。') };
    }
    const label = scenario === 'delegate-timeout' ? '慢速只读调研' : '调研 README';
    return {
      body: toolResponse('delegate_task', {
        label,
        task: '只读阅读 README.md 并给出带证据的结论',
        systemPrompt: DELEGATE_CHILD_PROMPT,
      }),
    };
  }
  return { body: textResponse('结束。') };
}

async function createTaskWithStep(title: string): Promise<{ taskId: string; wsDir: string; stepId: string }> {
  const wsDir = path.join(tmpBase, `ws-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
  fs.mkdirSync(wsDir, { recursive: true });
  fs.writeFileSync(path.join(wsDir, 'README.md'), 'SUBAGENT_META_OK\n', 'utf8');
  const wsRes = await api('POST', '/workspaces', { path: wsDir, name: `子代理元数据工作区-${title}` });
  expect(wsRes.status).toBe(201);
  const created = await api('POST', '/tasks', {
    title,
    description: `子代理元数据测试：${title}`,
    agentId: 'builtin-assistant',
    workspaceId: wsRes.data.workspace.id,
    boardId: 'board-default',
    isolation: false,
    autoFlow: false,
  });
  expect(created.status).toBe(201);
  const taskId = created.data.task.id;
  createdTaskIds.push(taskId);
  const taskRow = store.getSessionRow(taskId)!;
  const stepRow = await runner.createWorkflowSession(taskRow, {
    agentId: 'builtin-assistant',
    title: '调研步骤',
    description: '子代理元数据测试父步骤',
  });
  return { taskId, wsDir, stepId: stepRow.id };
}

async function sendStepMessage(stepId: string): Promise<void> {
  const sent = await api('POST', `/sessions/${stepId}/messages`, { content: '调用 delegate_task 获取只读调研结论后给出最终答复。' });
  expect(sent.status).toBe(202);
}

/** 订阅步骤会话事件并在 tool_call_end 同步抓取实时 LiveToolCall 快照（此时 live 尚未清理）。 */
function watchStep(stepId: string): { events: any[]; liveSnapshots: any[]; stop: () => void } {
  const events: any[] = [];
  const liveSnapshots: any[] = [];
  const stop = runner.subscribeEvents(stepId, 0, (ev: any) => {
    events.push(ev);
    if (ev.type === 'tool_call_end') {
      const live = (runner as any).live?.get(stepId);
      const tc = live?.toolCalls?.find((t: any) => t.id === ev.id);
      if (tc) liveSnapshots.push(JSON.parse(JSON.stringify(tc)));
    }
  });
  return { events, liveSnapshots, stop };
}

async function waitStepFinished(stepId: string): Promise<void> {
  await waitFor(async () => {
    if (runner.isSessionRunning(stepId)) return false;
    const msgs = store.listMessages(stepId);
    return msgs.some((m) => m.role === 'assistant' && String(m.content || '').includes('主流程完成'));
  }, 30000);
}

function findToolCallMessage(sessionId: string, toolName: string): { msg: any; tc: any } {
  for (const m of store.listMessages(sessionId)) {
    for (const tc of m.toolCalls || []) {
      if (tc.name === toolName) return { msg: m, tc };
    }
  }
  throw new Error(`未找到 ${sessionId} 的 ${toolName} 工具调用消息`);
}

beforeAll(async () => {
  const tmpRoot = process.env.STARUP_TEST_TMP || os.tmpdir();
  fs.mkdirSync(tmpRoot, { recursive: true });
  tmpBase = fs.mkdtempSync(path.join(tmpRoot, 'starup-subagent-meta-'));
  const dataDir = path.join(tmpBase, 'data');
  const workspaceDir = path.join(tmpBase, 'workspace');
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.writeFileSync(path.join(workspaceDir, 'README.md'), 'SUBAGENT_META_OK\n', 'utf8');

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
      const reply = decide(payload);
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      if (!reply) {
        res.flushHeaders?.();
        return;
      }
      res.end(reply.body);
    });
  });
  await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', () => resolve()));
  const mockPort = (mockServer.address() as any).port;

  store = new WebStore(dataDir);
  const noop = () => undefined;
  mcp = new McpManager(store, noop);
  runner = new WebRunner(store, mcp, noop);
  const ctx = createWebApp(store, mcp, runner, { apiOnly: true });
  server = http.createServer(ctx.app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  base = `http://127.0.0.1:${(server.address() as any).port}/api`;

  const created = await api('POST', '/providers', {
    name: 'Mock Subagent Meta LLM',
    provider: 'deepseek',
    baseUrl: `http://127.0.0.1:${mockPort}/v1`,
    apiKey: 'sk-mock-subagent-meta-test',
    models: [{ id: 'mock-chat', name: 'Mock Chat' }],
    defaultModel: 'mock-chat',
  });
  expect(created.status).toBe(201);
  providerId = created.data.provider.id;
  expect((await api('POST', `/providers/${providerId}/activate`, { model: 'mock-chat' })).status).toBe(200);
});

afterEach(async () => {
  // 收口本用例创建但仍运行的会话（总能控 / 子代理），避免残留运行污染后续用例。
  for (const taskId of createdTaskIds) {
    const ids = new Set<string>([taskId]);
    try {
      for (const w of store.listWorkers(taskId)) if (w.sessionId) ids.add(w.sessionId);
      for (const s of store.listChildSessions(taskId)) ids.add(s.id);
    } catch {
      /* ignore */
    }
    for (const id of ids) {
      try {
        if (runner.isSessionRunning(id)) runner.stopSession(id);
      } catch {
        /* ignore */
      }
    }
    for (const id of ids) {
      const started = Date.now();
      while (runner.isSessionRunning(id) && Date.now() - started < 5000) await sleep(50);
    }
  }
  createdTaskIds.length = 0;
  delegatedResults.length = 0;
  scenario = 'delegate';
});

afterAll(async () => {
  DELEGATION_LIMITS.timeoutMs = 120_000;
  try {
    await runner.shutdown();
  } catch {
    /* ignore */
  }
  try {
    await mcp.shutdown();
  } catch {
    /* ignore */
  }
  await new Promise<void>((resolve) => {
    try {
      server.close(() => resolve());
      (server as any).closeAllConnections?.();
    } catch {
      resolve();
    }
  });
  await new Promise<void>((resolve) => {
    try {
      mockServer.close(() => resolve());
      (mockServer as any).closeAllConnections?.();
    } catch {
      resolve();
    }
  });
  try {
    store.close();
  } catch {
    /* ignore */
  }
  try {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
});

// ==== TESTS ====

test('delegate_task 成功：落库 toolCalls、SSE tool_call_end、实时 LiveToolCall 均携带结构化 subagent（kind=delegate）', async () => {
  scenario = 'delegate';
  const { taskId, stepId } = await createTaskWithStep('子代理元数据-委派成功');
  const watcher = watchStep(stepId);
  await sendStepMessage(stepId);
  await waitStepFinished(stepId);
  watcher.stop();

  expect(delegatedResults.length).toBe(1);
  expect(delegatedResults[0]).toContain('SUBAGENT_META_OK');

  const child = store.listChildSessions(taskId).find((s) => s.title === '[只读子代理] 调研 README');
  expect(child).toBeTruthy();
  const childId = child!.id;

  // 落库消息：UiToolCall.subagent 结构化关联子会话
  const { tc } = findToolCallMessage(stepId, 'delegate_task');
  expect(tc.success).toBe(true);
  expect(tc.subagent).toEqual({
    kind: 'delegate',
    label: '调研 README',
    role: null,
    agentName: '调研 README',
    model: 'mock-chat',
    sessionId: childId,
    workerId: null,
    turns: expect.any(Number),
    durationMs: expect.any(Number),
  });
  expect(tc.subagent.turns).toBeGreaterThanOrEqual(2);
  expect(tc.subagent.durationMs).toBeGreaterThanOrEqual(0);

  // SSE tool_call_end 事件携带 subagent
  const endEv = watcher.events.find((e) => e.type === 'tool_call_end' && e.name === 'delegate_task');
  expect(endEv).toBeTruthy();
  expect(endEv.success).toBe(true);
  expect(endEv.subagent).toMatchObject({
    kind: 'delegate',
    label: '调研 README',
    agentName: '调研 README',
    model: 'mock-chat',
    sessionId: childId,
  });
  expect(endEv.subagent.turns).toBe(tc.subagent.turns);
  expect(typeof endEv.subagent.durationMs).toBe('number');

  // 实时 LiveToolCall 同一对象在 tool_call_end 时刻已带 subagent
  const liveSnap = watcher.liveSnapshots.find((s) => s.name === 'delegate_task');
  expect(liveSnap).toBeTruthy();
  expect(liveSnap.subagent).toMatchObject({ kind: 'delegate', label: '调研 README', sessionId: childId });

  // assistant_message 事件落库消息同样携带 subagent
  const assistantEv = watcher.events.find(
    (e) => e.type === 'assistant_message' && (e.message?.toolCalls || []).some((t: any) => t.name === 'delegate_task')
  );
  expect(assistantEv).toBeTruthy();
  const evTc = assistantEv.message.toolCalls.find((t: any) => t.name === 'delegate_task');
  expect(evTc.subagent.sessionId).toBe(childId);

  // 既有 task_events 的 delegation 字段保持不变
  const delegationEvent = store.listTaskEvents(taskId).find((e) => e.type === 'tool_call' && (e.payload as any)?.tool === 'delegate_task')!;
  const pl: any = delegationEvent.payload;
  expect(pl.delegation).toBe(true);
  expect(pl.readonly).toBe(true);
  expect(pl.label).toBe('调研 README');
  expect(pl.childSessionId).toBe(childId);
  expect(pl.childAgentName).toBe('调研 README');
  expect(pl.childModel).toBe('mock-chat');
  expect(typeof pl.turns).toBe('number');
  expect(String(pl.summary)).toContain('SUBAGENT_META_OK');
});

test('delegate_task 失败（子代理超时）：只要 meta 存在，toolCalls / SSE 仍携带 kind=delegate 的 subagent', async () => {
  const prevTimeout = DELEGATION_LIMITS.timeoutMs;
  DELEGATION_LIMITS.timeoutMs = 2500;
  try {
    scenario = 'delegate-timeout';
    const { taskId, stepId } = await createTaskWithStep('子代理元数据-委派超时');
    const watcher = watchStep(stepId);
    await sendStepMessage(stepId);
    await waitStepFinished(stepId);
    watcher.stop();

    expect(delegatedResults.length).toBe(1);
    expect(delegatedResults[0]).toContain('执行超时');

    const child = store.listChildSessions(taskId).find((s) => s.title === '[只读子代理] 慢速只读调研');
    expect(child).toBeTruthy();
    const childId = child!.id;

    const { tc } = findToolCallMessage(stepId, 'delegate_task');
    expect(tc.success).toBe(false);
    expect(tc.subagent).toMatchObject({
      kind: 'delegate',
      label: '慢速只读调研',
      model: 'mock-chat',
      sessionId: childId,
    });
    expect(tc.subagent.agentName).toBe(child!.agentName);
    expect(typeof tc.subagent.durationMs).toBe('number');

    const endEv = watcher.events.find((e) => e.type === 'tool_call_end' && e.name === 'delegate_task');
    expect(endEv).toBeTruthy();
    expect(endEv.success).toBe(false);
    expect(endEv.subagent).toMatchObject({ kind: 'delegate', label: '慢速只读调研', sessionId: childId });
  } finally {
    DELEGATION_LIMITS.timeoutMs = prevTimeout;
  }
});

test('dispatch_worker：落库 toolCalls、SSE tool_call_end、实时 LiveToolCall 均携带结构化 subagent（kind=worker + workerId/sessionId）', async () => {
  scenario = 'worker';
  const wsDir = path.join(tmpBase, `ws-worker-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
  fs.mkdirSync(wsDir, { recursive: true });
  const wsRes = await api('POST', '/workspaces', { path: wsDir, name: '子代理元数据-worker 工作区' });
  expect(wsRes.status).toBe(201);
  const created = await api('POST', '/tasks', {
    title: '子代理元数据-派发 worker',
    description: '派发一个子代理读取 README 并汇报。',
    agentId: 'builtin-assistant',
    workspaceId: wsRes.data.workspace.id,
    boardId: 'board-default',
    isolation: false,
    autoFlow: false,
  });
  expect(created.status).toBe(201);
  const taskId = created.data.task.id;
  createdTaskIds.push(taskId);

  // 先订阅事件流再触发总控 run，以便同步抓取 liveState.toolCalls 中的 LiveToolCall 快照。
  const events: any[] = [];
  const liveSnapshots: any[] = [];
  const unsub = runner.subscribeEvents(taskId, 0, (ev: any) => {
    events.push(ev);
    if (ev.type === 'tool_call_end') {
      const live = (runner as any).live?.get(taskId);
      const tc = live?.toolCalls?.find((t: any) => t.id === ev.id);
      if (tc) liveSnapshots.push(JSON.parse(JSON.stringify(tc)));
    }
  });
  runner.onAutoFlowTask?.(taskId);

  const found = await waitFor(async () => {
    if (runner.isSessionRunning(taskId)) return false;
    for (const m of store.listMessages(taskId)) {
      for (const tc of m.toolCalls || []) {
        if (tc.name === 'dispatch_worker' && tc.subagent) return { msg: m, tc };
      }
    }
    return false;
  }, 30000);

  const worker = store.listWorkers(taskId)[0];
  expect(worker).toBeTruthy();
  expect(worker.sessionId).toBeTruthy();
  // 等待子代理会话收口，避免跨用例残留
  await waitFor(async () => !runner.isSessionRunning(worker.sessionId!), 15000);
  unsub();

  // 落库消息：UiToolCall.subagent 关联 worker 记录
  expect(found.tc.success).toBe(true);
  expect(found.tc.subagent).toEqual({
    kind: 'worker',
    label: '实现文件',
    role: '编码子代理',
    agentName: '实现文件',
    model: 'mock-chat',
    sessionId: worker.sessionId,
    workerId: worker.id,
    turns: null,
    durationMs: null,
  });

  // SSE tool_call_end 事件携带同一份 subagent
  const endEv = events.find((e) => e.type === 'tool_call_end' && e.name === 'dispatch_worker');
  expect(endEv).toBeTruthy();
  expect(endEv.success).toBe(true);
  expect(endEv.subagent).toMatchObject({
    kind: 'worker',
    label: '实现文件',
    role: '编码子代理',
    workerId: worker.id,
    sessionId: worker.sessionId,
  });

  // 实时 LiveToolCall 在 tool_call_end 时刻已带 subagent
  const liveSnap = liveSnapshots.find((s) => s.name === 'dispatch_worker');
  expect(liveSnap).toBeTruthy();
  expect(liveSnap.subagent).toMatchObject({ kind: 'worker', workerId: worker.id, sessionId: worker.sessionId });

  // assistant_message 事件落库消息同样携带 subagent
  const assistantEv = events.find(
    (e) => e.type === 'assistant_message' && (e.message?.toolCalls || []).some((t: any) => t.name === 'dispatch_worker')
  );
  expect(assistantEv).toBeTruthy();
  const evTc = assistantEv.message.toolCalls.find((t: any) => t.name === 'dispatch_worker');
  expect(evTc.subagent.workerId).toBe(worker.id);

  // 既有 task_events 的 worker_dispatch payload 保持不变
  const dispatchEvent = store.listTaskEvents(taskId).find((e) => e.payload?.kind === 'worker_dispatch')!;
  expect(dispatchEvent).toBeTruthy();
  expect(dispatchEvent.payload.workerId).toBe(worker.id);
  expect(dispatchEvent.payload.name).toBe('实现文件');
});
