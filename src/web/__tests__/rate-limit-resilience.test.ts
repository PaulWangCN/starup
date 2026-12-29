/**
 * 429 限流自愈测试（不访问外网、不调用真实大模型）：
 * - 限流门控：冷却等待、并发槽位、成功后逐步恢复并发
 * - 真实 HTTP 链路：供应商返回 429 后对话不结束，自动等待并继续输出
 * - 等待期间 GET /messages 暴露 rateLimit、SSE 推送 rate_limit_wait / rate_limit_resumed
 * - 预算时长扣除限流等待
 * - 服务重启后自动续跑等待中的普通对话；看板任务的活跃计划统一暂停为运行时中断并收口等待记录，待用户手动继续
 */
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { WebStore } from '../store';
import { budgetStatus } from '../budget';
import { startWebServer, RunningWebServer } from '../server';
import { WorkflowOrchestrator } from '../orchestrator';
import {
  acquireRateLimitSlot,
  getRateLimitGateSnapshot,
  noteRateLimit,
  noteRateLimitSuccess,
  resetRateLimitGates,
} from '../../core/llm/rateLimitGate';

jest.setTimeout(60000);

// ---------------------------------------------------------------------------
// 模拟 OpenAI 兼容供应商
// ---------------------------------------------------------------------------

interface MockReply {
  status: number;
  headers?: Record<string, string>;
  body?: any;
  sseText?: string;
}

let mockServer: http.Server;
let mockPort = 0;
let queue: MockReply[] = [];
let received: any[] = [];
let defaultText = '默认回复';

function sseText(text: string): string {
  const chunk = (delta: any, finish: string | null, extra: any = {}) =>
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

function okReply(text: string): MockReply {
  return { status: 200, sseText: sseText(text) };
}

function limitedReply(): MockReply {
  return {
    status: 429,
    headers: { 'content-type': 'application/json', 'retry-after': '1' },
    body: { error: { message: 'Rate limit reached for requests', type: 'rate_limit_error', code: 'rate_limit_exceeded' } },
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
      const reply = queue.shift() ?? okReply(defaultText);
      res.statusCode = reply.status;
      const headers: Record<string, string> = reply.status === 200
        ? { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' }
        : { 'content-type': 'application/json', ...(reply.headers || {}) };
      for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
      if (reply.status === 200 && parsed?.stream !== true) {
        res.setHeader('content-type', 'application/json');
        res.end(
          JSON.stringify({
            id: 'chatcmpl-mock',
            object: 'chat.completion',
            created: 1,
            model: 'mock-model',
            choices: [{ index: 0, message: { role: 'assistant', content: reply.sseText ? '' : defaultText }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 8, completion_tokens: 2, total_tokens: 10 },
          })
        );
      } else if (reply.status === 200) res.end(reply.sseText ?? sseText(defaultText));
      else res.end(JSON.stringify(reply.body ?? { error: { message: 'error' } }));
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

async function api(
  srv: RunningWebServer,
  method: string,
  urlPath: string,
  body?: any
): Promise<{ status: number; data: any }> {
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

async function startServer(dataDir: string): Promise<RunningWebServer> {
  const srv = await startWebServer({ port: 0, host: '127.0.0.1', dataDir, apiOnly: true });
  servers.push(srv);
  return srv;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor<T>(
  label: string,
  fn: () => T | undefined | false | Promise<T | undefined | false>,
  timeoutMs = 20000,
  everyMs = 40
): Promise<T> {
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

/** 新建工作区 + 本地模拟供应商 + 激活默认模型，并创建一个直连对话会话。 */
async function bootstrapChat(srv: RunningWebServer, root: string): Promise<{ workspaceId: string; sessionId: string }> {
  const wsPath = path.join(root, 'ws');
  fs.mkdirSync(wsPath, { recursive: true });
  const ws = await api(srv, 'POST', '/api/workspaces', { path: wsPath });
  if (ws.status !== 201) throw new Error(`创建工作区失败：${ws.status} ${JSON.stringify(ws.data)}`);
  const provider = await api(srv, 'POST', '/api/providers', {
    name: '限流模拟供应商',
    provider: 'openai',
    baseUrl: `http://127.0.0.1:${mockPort}/v1`,
    apiKey: 'sk-mock-rate-limit-test',
    defaultModel: 'mock-model',
    models: [{ id: 'mock-model', source: 'manual' }],
    maxTokens: 512,
  });
  if (provider.status !== 201) throw new Error(`创建模型配置失败：${provider.status} ${JSON.stringify(provider.data)}`);
  const session = await api(srv, 'POST', '/api/sessions', {
    workspaceId: ws.data.workspace.id,
    agentId: 'builtin-assistant',
    title: '限流自愈测试',
    isolation: false,
  });
  if (session.status !== 201) throw new Error(`创建会话失败：${session.status} ${JSON.stringify(session.data)}`);
  return { workspaceId: ws.data.workspace.id, sessionId: session.data.session.id };
}

interface SseCollector {
  text: () => string;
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
  return { text: () => buffer, events, stop: () => ac.abort() };
}

// ---------------------------------------------------------------------------
// 生命周期
// ---------------------------------------------------------------------------

const ORIGINAL_ENV: Record<string, string | undefined> = {};
const ENV_KEYS = [
  'STARUP_LLM_PROVIDER_CONCURRENCY',
  'STARUP_LLM_RATE_LIMIT_BASE_MS',
  'STARUP_LLM_RATE_LIMIT_MAX_COOLDOWN_MS',
  'STARUP_LLM_RATE_LIMIT_MAX_RETRY_AFTER_MS',
];

beforeAll(async () => {
  for (const key of ENV_KEYS) ORIGINAL_ENV[key] = process.env[key];
  process.env.STARUP_LLM_PROVIDER_CONCURRENCY = '3';
  process.env.STARUP_LLM_RATE_LIMIT_BASE_MS = '60';
  process.env.STARUP_LLM_RATE_LIMIT_MAX_COOLDOWN_MS = '400';
  process.env.STARUP_LLM_RATE_LIMIT_MAX_RETRY_AFTER_MS = '1000';
  tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'starup-ratelimit-'));
  await startMockProvider();
});

afterAll(async () => {
  for (const key of ENV_KEYS) {
    if (ORIGINAL_ENV[key] === undefined) delete process.env[key];
    else process.env[key] = ORIGINAL_ENV[key];
  }
  resetRateLimitGates();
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
  defaultText = '默认回复';
  resetRateLimitGates();
  process.env.STARUP_LLM_PROVIDER_CONCURRENCY = '3';
  // 单元用例会临时改限流参数；每个用例前恢复基线，避免污染后续端到端用例。
  process.env.STARUP_LLM_RATE_LIMIT_BASE_MS = '60';
  process.env.STARUP_LLM_RATE_LIMIT_MAX_COOLDOWN_MS = '400';
  process.env.STARUP_LLM_RATE_LIMIT_MAX_RETRY_AFTER_MS = '1000';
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
// 限流门控单元测试
// ---------------------------------------------------------------------------

describe('rateLimitGate', () => {
  test('noteRateLimit 指数退避并受上限与 maxRetryAfter 约束，冷却期间 acquire 回调等待通知', async () => {
    process.env.STARUP_LLM_RATE_LIMIT_BASE_MS = '40';
    process.env.STARUP_LLM_RATE_LIMIT_MAX_COOLDOWN_MS = '200';
    process.env.STARUP_LLM_RATE_LIMIT_MAX_RETRY_AFTER_MS = '1000';
    const d1 = noteRateLimit('unit-a');
    expect(d1).toBeGreaterThanOrEqual(30);
    expect(d1).toBeLessThanOrEqual(60);
    const snap1 = getRateLimitGateSnapshot('unit-a');
    // 一次限流后并发上限从 3 降到 2，连续两次后降到 1
    expect(snap1?.limit).toBe(2);
    expect(snap1!.cooldownRemainingMs).toBeGreaterThan(0);
    const d2 = noteRateLimit('unit-a');
    expect(d2).toBeGreaterThanOrEqual(d1);
    expect(getRateLimitGateSnapshot('unit-a')?.consecutiveRateLimits).toBe(2);
    // Retry-After 很大时按上限钳制
    const dRetry = noteRateLimit('unit-b', 4200);
    expect(dRetry).toBeGreaterThanOrEqual(1000);
    expect(dRetry).toBeLessThanOrEqual(1100);

    const notices: any[] = [];
    const t0 = Date.now();
    const release = await acquireRateLimitSlot('unit-a', undefined, (n) => notices.push(n));
    expect(notices).toHaveLength(1);
    expect(notices[0].reason).toBe('rate_limit');
    expect(notices[0].waitMs).toBeGreaterThan(0);
    expect(notices[0].resumeAt).toBeGreaterThanOrEqual(t0);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(50);
    release();
    release(); // 幂等，不应把 active 减成负数
    expect(getRateLimitGateSnapshot('unit-a')?.active).toBe(0);
    expect(getRateLimitGateSnapshot('unit-a')?.limit).toBe(1);
  });

  test('并发槽位：达到上限后排队，释放后立即放行；成功调用在冷却结束后逐步恢复并发数', async () => {
    process.env.STARUP_LLM_PROVIDER_CONCURRENCY = '1';
    process.env.STARUP_LLM_RATE_LIMIT_BASE_MS = '10';
    process.env.STARUP_LLM_RATE_LIMIT_MAX_COOLDOWN_MS = '10';
    const release1 = await acquireRateLimitSlot('unit-c');
    let secondAcquired = false;
    const second = acquireRateLimitSlot('unit-c').then((release) => {
      secondAcquired = true;
      return release;
    });
    await sleep(220);
    expect(secondAcquired).toBe(false);
    release1();
    const release2 = await second;
    release2();

    // 另一把 key：并发上限 2，触发一次限流后降到 1；冷却结束并连续成功 4 次后恢复
    process.env.STARUP_LLM_PROVIDER_CONCURRENCY = '2';
    noteRateLimit('unit-e');
    expect(getRateLimitGateSnapshot('unit-e')?.limit).toBe(1);
    await sleep(30);
    for (let i = 0; i < 4; i++) noteRateLimitSuccess('unit-e');
    const snap = getRateLimitGateSnapshot('unit-e')!;
    expect(snap.limit).toBe(2);
    expect(snap.maxLimit).toBe(2);
    process.env.STARUP_LLM_PROVIDER_CONCURRENCY = '3';
  });

  test('caller 中止时 acquire 立即抛 AbortError，不进入等待', async () => {
    noteRateLimit('unit-d');
    const ac = new AbortController();
    ac.abort();
    await expect(acquireRateLimitSlot('unit-d', ac.signal)).rejects.toMatchObject({ name: 'AbortError' });
  });
});

// ---------------------------------------------------------------------------
// 端到端：429 自动等待，不结束对话
// ---------------------------------------------------------------------------

describe('429 自愈：对话链路', () => {
  test('供应商连续两次 429（含 Retry-After）后自动继续输出；等待可观测、SSE 有事件、结束后不失败', async () => {
    const srv = await startServer(path.join(tmpBase, 'chat-recover-data'));
    const { sessionId } = await bootstrapChat(srv, path.join(tmpBase, 'chat-recover'));
    const sse = await openSessionEvents(srv, sessionId);
    try {
      await waitFor('SSE 握手', () => sse.text().includes('connected'));
      queue.push(limitedReply(), limitedReply(), okReply('限流已恢复，任务继续完成。'));
      const send = await api(srv, 'POST', `/api/sessions/${sessionId}/messages`, { content: '请完成这个长任务' });
      expect([201, 202]).toContain(send.status);

      // 等待期间：对话仍在运行，限流信息透出给前端，没有失败消息
      const waiting = await waitFor('429 等待态出现', async () => {
        const m = await api(srv, 'GET', `/api/sessions/${sessionId}/messages`);
        return m.data?.rateLimit ? m.data : undefined;
      });
      expect(waiting.running).toBe(true);
      expect(waiting.rateLimit.providerKey).toBeTruthy();
      expect(waiting.rateLimit.attempt).toBeGreaterThanOrEqual(1);
      // waitMs 是 acquire 时刻的剩余冷却（总冷却可能已被事件循环延迟消耗掉一部分），
      // 因此断言三者自洽且仍有正等待，而不是断言剩余窗口必须大于某个固定值。
      expect(waiting.rateLimit.waitMs).toBeGreaterThan(0);
      expect(waiting.rateLimit.resumeAt - waiting.rateLimit.startedAt).toBe(waiting.rateLimit.waitMs);
      expect(waiting.rateLimit.resumeAt).toBeGreaterThanOrEqual(waiting.rateLimit.startedAt);
      expect(JSON.stringify(waiting.messages)).not.toContain('Rate limit reached');
      // SSE：至少有一次 rate_limit_wait，且不是 run_end/failed
      await waitFor('SSE rate_limit_wait', () => sse.events().some((e) => e.type === 'rate_limit_wait'));
      const waitEvt = sse.events().find((e) => e.type === 'rate_limit_wait');
      expect(waitEvt.waitMs).toBeGreaterThan(0);
      expect(waitEvt.resumeAt).toBeGreaterThan(0);
      expect(sse.events().some((e) => e.type === 'run_end')).toBe(false);

      // 最终应得到正常 assistant 回复，两次 429 都未结束对话
      const done = await waitFor('对话正常结束', async () => {
        const m = await api(srv, 'GET', `/api/sessions/${sessionId}/messages`);
        const assistants = (m.data.messages || []).filter((x: any) => x.role === 'assistant');
        return !m.data.running && assistants.length > 0 ? m.data : undefined;
      }, 30000);
      const assistants = done.messages.filter((x: any) => x.role === 'assistant');
      const final = assistants[assistants.length - 1];
      expect(String(final.content || '')).toContain('限流已恢复，任务继续完成。');
      expect(final.error || null).toBeNull();
      expect(done.rateLimit || null).toBeNull();
      expect(JSON.stringify(done.messages)).not.toContain('Rate limit reached');
      await waitFor('SSE 出现 rate_limit_resumed 与 run_end', () => {
        const types = sse.events().map((e) => e.type);
        return types.includes('rate_limit_resumed') && types.includes('run_end');
      });
      // 请求次数：2 次 429 + 1 次成功；429 不占用常规重试上限
      const chatCalls = received.filter((r) => String(r.url).includes('/chat/completions'));
      expect(chatCalls.length).toBeGreaterThanOrEqual(3);
      expect(srv.store.getOpenRateLimitWaits()).toHaveLength(0);
      // 账本里应至少留有一条已恢复收口的等待记录
      const rows = (srv.store as any).db
        ? ((srv.store as any).db.prepare('SELECT outcome, ended_at FROM rate_limit_waits').all() as any[])
        : [];
      if (rows.length > 0) {
        expect(rows.every((r) => r.ended_at !== null)).toBe(true);
        expect(rows.some((r) => r.outcome === 'resumed')).toBe(true);
      }
    } finally {
      sse.stop();
    }
  }, 60000);
});

// ---------------------------------------------------------------------------
// 服务重启恢复
// ---------------------------------------------------------------------------

describe('429 自愈：服务重启恢复', () => {
  test('会话在限流等待中停机：重启后自动继续同一请求，无需手动重试', async () => {
    const dataDir = path.join(tmpBase, 'restart-chat-data');
    const root = path.join(tmpBase, 'restart-chat');
    const srv1 = await startServer(dataDir);
    const { sessionId } = await bootstrapChat(srv1, root);
    // 历史对话：已有用户消息（上次运行尚未产出任何 assistant 内容）
    srv1.store.addMessage(sessionId, {
      role: 'user',
      content: '请完成重启后仍要继续的任务',
      runId: 'old-run',
    } as any);
    await srv1.close();
    servers.pop();
    const now = Date.now();
    // store 随服务关闭释放：用同一数据目录的新连接写入"停机时仍未收口"的等待记录
    const rawStore = new WebStore(dataDir);
    const waitId = rawStore.beginRateLimitWait({
      sessionId,
      runId: 'old-run',
      taskId: null,
      providerKey: 'mock-provider',
      sessionKind: 'chat',
      attempt: 0,
      reason: 'rate_limit',
      startedAt: now - 1500,
      resumeAt: now + 6000,
    });
    rawStore.close();
    expect(waitId).toBeGreaterThan(0);

    queue.push(okReply('重启后续跑成功。'));
    const srv2 = await startServer(dataDir);
    const resumed = await waitFor('重启后自动产出回复', async () => {
      const m = await api(srv2, 'GET', `/api/sessions/${sessionId}/messages`);
      const assistants = (m.data.messages || []).filter((x: any) => x.role === 'assistant');
      return !m.data.running && assistants.length > 0 ? m.data : undefined;
    }, 30000);
    const last = resumed.messages.filter((x: any) => x.role === 'assistant').pop();
    expect(String(last.content || '')).toContain('重启后续跑成功。');
    expect(srv2.store.getOpenRateLimitWaits()).toHaveLength(0);
    expect(received.length).toBeGreaterThanOrEqual(1);
  }, 45000);

  test('看板任务在 429 等待中重启：活跃计划统一按运行时中断暂停并收口等待记录，不自动续跑，待用户手动继续', async () => {
    const srv = await startServer(path.join(tmpBase, 'restart-task-data'));
    const wsPath = path.join(tmpBase, 'restart-task-ws');
    fs.mkdirSync(wsPath, { recursive: true });
    // 预先配置可用模型：若恢复逻辑误把暂停的任务当普通会话直接续跑，会真实发起模型请求，测试即可捕获
    const provider = await api(srv, 'POST', '/api/providers', {
      name: '重启恢复模拟供应商',
      provider: 'openai',
      baseUrl: `http://127.0.0.1:${mockPort}/v1`,
      apiKey: 'sk-mock-restart-task',
      defaultModel: 'mock-model',
      models: [{ id: 'mock-model', source: 'manual' }],
      maxTokens: 512,
    });
    expect(provider.status).toBe(201);
    const activated = await api(srv, 'POST', `/api/providers/${provider.data.provider.id}/activate`, { model: 'mock-model' });
    expect(activated.status).toBe(200);
    const ws = await api(srv, 'POST', '/api/workspaces', { path: wsPath });
    expect(ws.status).toBe(201);
    const workspaceId = ws.data.workspace.id;
    const mkTask = async (title: string): Promise<string> => {
      const created = await api(srv, 'POST', '/api/tasks', {
        title,
        agentId: 'builtin-assistant',
        workspaceId,
        boardId: 'board-default',
        isolation: false,
        autoFlow: false,
      });
      expect(created.status).toBe(201);
      return created.data.task.id;
    };
    const limitedTask = await mkTask('限流等待中的任务');
    const activeTask = await mkTask('执行中的任务');
    const awaitingTask = await mkTask('已完成等待验收的任务');
    const t = Date.now();
    const planBase = {
      summary: '执行中',
      status: 'executing' as const,
      pauseReason: null,
      pauseKind: null,
      error: null,
      runCount: 0,
      createdAt: t,
      version: 1,
      approvedAt: null,
      acceptedAt: null,
      reworkCount: 0,
    };
    for (const taskId of [limitedTask, activeTask]) {
      srv.store.upsertTaskPlan({ ...planBase, taskId, updatedAt: t });
      // 真实看板任务的总控会话里留有用户消息；恢复逻辑不得拿它直接 beginRun
      srv.store.addMessage(taskId, { role: 'user', content: '【开始任务】请现在开始推进这个任务。' });
    }
    // 已完成的任务停在待验收：重启恢复不应改写它
    srv.store.upsertTaskPlan({
      ...planBase,
      taskId: awaitingTask,
      status: 'completed',
      summary: '已写入交付物并完成自检',
      updatedAt: t,
    });
    srv.store.beginRateLimitWait({
      sessionId: limitedTask,
      runId: 'old-task-run',
      taskId: limitedTask,
      providerKey: 'mock-provider',
      sessionKind: 'task',
      startedAt: t - 1000,
      resumeAt: t + 10000,
    });
    const orchestrator = new WorkflowOrchestrator(srv.store, srv.runner as any);
    const startSpy = jest.spyOn(orchestrator, 'start').mockImplementation(() => ({} as any));
    try {
      // 与 startWebServer 相同的启动顺序：先收尾编排器运行态，再收口限流等待
      orchestrator.recoverInterrupted();
      await new Promise((resolve) => setImmediate(resolve));
      // 新架构下重启不自动续跑任何任务：限流等待中 / 执行中都统一暂停为运行时中断，等待用户手动继续
      expect(startSpy).not.toHaveBeenCalled();
      for (const taskId of [limitedTask, activeTask]) {
        const plan = srv.store.getTaskPlan(taskId)!;
        expect(plan.status).toBe('paused');
        expect(plan.pauseKind).toBe('runtime_error');
        expect(plan.pauseReason).toContain('服务重启中断了自动流程');
        expect(plan.error).toBe('服务重启中断');
        const failureEvents = srv.store
          .listTaskEvents(taskId)
          .filter((e) => e.type === 'failure' && e.payload?.pauseKind === 'runtime_error');
        expect(failureEvents).toHaveLength(1);
        expect(failureEvents[0].payload).toMatchObject({ autoResume: false });
        expect(srv.store.listTaskEvents(taskId).filter((e) => e.type === 'resumed')).toHaveLength(0);
      }
      // 待验收的已完成任务不受重启恢复影响
      const awaitingPlan = srv.store.getTaskPlan(awaitingTask)!;
      expect(awaitingPlan.status).toBe('completed');
      expect(awaitingPlan.pauseKind).toBeNull();
      expect(srv.store.listTaskEvents(awaitingTask).filter((e) => e.type === 'failure')).toHaveLength(0);

      // 收口停机时遗留的限流等待记录；不得把已暂停的任务当普通会话直接 beginRun（绕过状态机）
      const requestsBefore = received.length;
      const resumed = srv.runner.recoverRateLimitedSessions();
      expect(resumed).not.toContain(limitedTask);
      expect(srv.store.getOpenRateLimitWaits()).toHaveLength(0);
      await sleep(500);
      const limitedPlan = srv.store.getTaskPlan(limitedTask)!;
      expect(limitedPlan.status).toBe('paused');
      expect(limitedPlan.pauseKind).toBe('runtime_error');
      expect(startSpy).not.toHaveBeenCalled();
      expect(srv.store.listTaskEvents(limitedTask).filter((e) => e.type === 'rate_limit')).toHaveLength(0);
      expect(srv.store.listMessages(limitedTask).filter((m) => m.role === 'assistant')).toHaveLength(0);
      expect(received.length).toBe(requestsBefore);
    } finally {
      startSpy.mockRestore();
    }
  }, 45000);

  test('重启恢复的会话若已无用户消息或会话不存在，仅收口等待记录不崩溃', async () => {
    const dataDir = path.join(tmpBase, 'restart-edge-data');
    const srv1 = await startServer(dataDir);
    await srv1.close();
    servers.pop();
    const now = Date.now();
    const rawStore = new WebStore(dataDir);
    rawStore.beginRateLimitWait({
      sessionId: 'session-that-does-not-exist',
      runId: 'ghost-run',
      providerKey: 'mock-provider',
      sessionKind: 'chat',
      startedAt: now - 1000,
      resumeAt: now + 1000,
    });
    rawStore.close();
    const srv2 = await startServer(dataDir);
    expect(srv2.store.getOpenRateLimitWaits()).toHaveLength(0);
  }, 30000);
});

// ---------------------------------------------------------------------------
// 预算：等待时间不计入执行时长
// ---------------------------------------------------------------------------

describe('限流等待不计入任务时长预算', () => {
  test('预算时长扣除 task 运行区间与限流等待区间的交集（含尚未结束的等待）', async () => {
    const srv = await startServer(path.join(tmpBase, 'budget-data'));
    const wsPath = path.join(tmpBase, 'budget-ws');
    fs.mkdirSync(wsPath, { recursive: true });
    const ws = await api(srv, 'POST', '/api/workspaces', { path: wsPath });
    const created = await api(srv, 'POST', '/api/tasks', {
      title: '预算扣除验证',
      agentId: 'builtin-assistant',
      workspaceId: ws.data.workspace.id,
      boardId: 'board-default',
      isolation: false,
      autoFlow: false,
    });
    expect(created.status).toBe(201);
    const taskId = created.data.task.id;
    const now = 1_800_000_000_000;
    // 运行 10 分钟（now-10min → now，仍在运行），期间两次限流等待共 4 分钟（3 分钟已收口 + 1 分钟仍未收口）
    const w1 = srv.store.beginRateLimitWait({ sessionId: taskId, runId: 'r-budget', taskId, startedAt: now - 8 * 60000, resumeAt: now - 5 * 60000 });
    srv.store.endRateLimitWait(w1, now - 5 * 60000, 'resumed');
    srv.store.beginRateLimitWait({ sessionId: taskId, runId: 'r-budget', taskId, startedAt: now - 60000, resumeAt: now + 120000 });
    // 等待区间之外的另一个运行区间不应重复扣减
    const w3 = srv.store.beginRateLimitWait({ sessionId: taskId, runId: 'r-budget', taskId, startedAt: now - 12 * 60000, resumeAt: now - 11 * 60000 });
    srv.store.endRateLimitWait(w3, now - 11 * 60000, 'resumed');
    srv.store.insertTaskRun({
      id: 'run-budget-1',
      taskId,
      stepId: null,
      stageId: 'develop',
      agentId: 'builtin-assistant',
      kind: 'step',
      status: 'running',
      sessionId: null,
      error: null,
      summary: null,
      startedAt: now - 10 * 60000,
      finishedAt: null,
    });
    const row = srv.store.getSessionRow(taskId)!;
    // 限流等待区间：[-12,-11]、[-8,-5]、[-1,+2]（分钟），运行区间 [-10,0] → 只扣相交部分 3+1 = 4 分钟
    const status = budgetStatus(srv.store, { ...row, budgetMaxWallMinutes: 10, budgetMaxTokens: 0, budgetMaxCostUsd: 0 } as any, now);
    expect(status.rateLimitWaitMs).toBe(4 * 60000);
    expect(status.spentMinutes).toBeCloseTo(6, 5);
    expect(status.exceeded).toBe(false);
    expect(status.timeRatio).toBeCloseTo(0.6, 5);
    // 未定价调用不应影响仅含时长上限的预算判断
    expect(status.reasons).toEqual([]);
  }, 30000);
});
