/**
 * 总控（coordinator）模式「模型只输出纯文本就静默结束本轮」修复的回归测试（不访问外网、不调用真实大模型）：
 * - 总控回合中模型连续返回不带工具调用的纯文本（如「这轮只读了文件，下一轮我会继续」）：
 *   同一 run 内自动续推，最多 MAX_COORDINATOR_YIELD_CONTINUES 次；续推提示只注入模型上下文、不落库；
 *   进度汇报不拼进最终答复；run 内续推耗尽后仍以未完成信号纯文本收尾，由编排器兜底发起一轮【继续任务】总控；
 * - 续推后模型改为调用 complete_task：续推生效、plan.status='completed'，之后不再续推；
 * - 本轮已成功调用 complete_task 后再输出纯文本：属于正常收尾，不续推；
 * - 对照组：非 coordinator 的普通对话返回纯文本不会触发续推（只有 1 次模型请求）。
 */
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { startWebServer, RunningWebServer } from '../server';
import { MAX_COORDINATOR_YIELD_CONTINUES } from '../runner';

jest.setTimeout(60000);

// ---------------------------------------------------------------------------
// 模拟 OpenAI 兼容供应商（与 chat-experience.test.ts 同一套 SSE 框架）
// ---------------------------------------------------------------------------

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

/** 只读验证子代理回合：提交通过的 record_verification 结论，随后用纯文本收尾。 */
function verificationReplies(callId: string): MockReply[] {
  return [
    toolCallReply(callId, 'record_verification', {
      passed: true,
      summary: '只读验证通过：改动符合任务目标，验证命令通过。',
      findings: [],
      commands: [{ command: 'npm test', exitCode: 0, evidence: '全部通过' }],
    }),
    textReply('验证结论已提交。'),
  ];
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
        // 会话标题 / 记忆提炼等辅助调用不走流式：返回合法的 chat.completion JSON，避免无关解析错误。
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

async function waitFor<T>(label: string, fn: () => T | undefined | false | Promise<T | undefined | false>, timeoutMs = 20000, everyMs = 40): Promise<T> {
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

/** 创建临时工作区（非 Git 目录）+ OpenAI 兼容模拟供应商并激活。 */
async function setupWorkspaceAndProvider(srv: RunningWebServer): Promise<{ workspaceId: string }> {
  const wsPath = path.join(tmpBase, `ws-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
  fs.mkdirSync(wsPath, { recursive: true });
  const ws = await api(srv, 'POST', '/api/workspaces', { path: wsPath });
  if (ws.status !== 201) throw new Error(`创建工作区失败：${ws.status} ${JSON.stringify(ws.data)}`);
  const provider = await api(srv, 'POST', '/api/providers', {
    name: '总控续推模拟供应商',
    provider: 'openai',
    baseUrl: `http://127.0.0.1:${mockPort}/v1`,
    apiKey: 'sk-mock-coordinator-yield',
    defaultModel: 'mock-model',
    models: [{ id: 'mock-model', source: 'manual' }],
    maxTokens: 512,
  });
  if (provider.status !== 201) throw new Error(`创建模型配置失败：${provider.status} ${JSON.stringify(provider.data)}`);
  const activated = await api(srv, 'POST', `/api/providers/${provider.data.provider.id}/activate`, { model: 'mock-model' });
  if (activated.status !== 200) throw new Error(`激活模型配置失败：${activated.status} ${JSON.stringify(activated.data)}`);
  return { workspaceId: ws.data.workspace.id };
}

/** 创建任务（autoFlow=false，无描述避免立即发消息）并显式启动总控流程。 */
async function createCoordinatorTask(srv: RunningWebServer, workspaceId: string, title: string): Promise<string> {
  const created = await api(srv, 'POST', '/api/tasks', {
    workspaceId,
    title,
    description: '',
    autoFlow: false,
    isolation: false,
  });
  if (created.status !== 201) throw new Error(`创建任务失败：${created.status} ${JSON.stringify(created.data)}`);
  const taskId = created.data.task.id as string;
  const started = await api(srv, 'POST', `/api/tasks/${taskId}/workflow/start`);
  if (started.status !== 200) throw new Error(`启动总控失败：${started.status} ${JSON.stringify(started.data)}`);
  return taskId;
}

async function workflowOf(srv: RunningWebServer, taskId: string): Promise<any> {
  const res = await api(srv, 'GET', `/api/tasks/${taskId}/workflow`);
  expect(res.status).toBe(200);
  return res.data?.workflow;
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

function hintCount(req: any): number {
  // 运行期续推提示改为 role:'system' 注入（不再冒充用户消息）。
  return messagesOf(req).filter((m) => m?.role === 'system' && String(m?.content ?? '').includes('[自动续推]')).length;
}

const YIELD_HINT_PREFIX = '[自动续推]';

beforeAll(async () => {
  tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'starup-coordinator-yield-'));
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

// ---------------------------------------------------------------------------
// 总控静默收尾自动续推
// ---------------------------------------------------------------------------

describe('总控（coordinator）静默收尾自动续推', () => {
  test('常量：最多自动续推 2 次', () => {
    expect(MAX_COORDINATOR_YIELD_CONTINUES).toBe(2);
  });

  test('连续纯文本：同一 run 内自动续推至多 2 次，耗尽后由编排器【继续任务】再续推一轮，随后 complete_task 收尾', async () => {
    const srv = await startServer('yield-exhaust');
    const { workspaceId } = await setupWorkspaceAndProvider(srv);
    const replies = [
      '这轮只读了文件，还没写入，下一轮我会继续修改。',
      '第二轮仍然只做了检查，下一轮我会写代码。',
      '第三轮还是只汇报进度，下一轮我会运行测试。',
    ];
    const finalText = '全部完成并通过验证。';
    queue = [
      ...replies.map((t) => textReply(t)),
      // run1 续推 2 次耗尽后以未完成信号纯文本收尾 → 编排器兜底用【继续任务】再开一轮总控，
      // 这次模型先 submit_verification 提交只读验证（通过后留验证记录），再 complete_task 收口
      toolCallReply('call_submit_verification_after_yield', 'submit_verification', {}),
      ...verificationReplies('call_record_verification_1'),
      toolCallReply('call_complete_after_yield', 'complete_task', { summary: '已完成：修复并验证通过。' }),
      textReply(finalText),
    ];

    const taskId = await createCoordinatorTask(srv, workspaceId, '总控纯文本自动续推');

    const w = await waitFor('等待总控自动续推并完成任务', async () => {
      const wf = await workflowOf(srv, taskId);
      return wf && !wf.running && wf.plan?.status === 'completed' ? wf : false;
    });
    expect(String(w.plan.summary)).toContain('已完成：修复并验证通过');

    const coordReqs = coordinatorRequests();
    // run1：初始 1 次 + 最多 MAX_COORDINATOR_YIELD_CONTINUES 次自动续推；run2（编排器【继续任务】）：submit_verification + complete_task + 收尾纯文本
    expect(coordReqs).toHaveLength(1 + MAX_COORDINATOR_YIELD_CONTINUES + 3);
    const run1 = coordReqs.slice(0, 1 + MAX_COORDINATOR_YIELD_CONTINUES);
    const run2 = coordReqs.slice(1 + MAX_COORDINATOR_YIELD_CONTINUES);

    // 首次请求不含续推提示；第 2/3 次请求的上下文中带有系统续推提示（role:'system'，不落库）。
    expect(hintCount(run1[0])).toBe(0);
    for (let i = 1; i < run1.length; i += 1) {
      expect(hintCount(run1[i])).toBe(i);
      const lastHint = [...messagesOf(run1[i])].reverse().find((m) => m?.role === 'system' && String(m?.content ?? '').includes(YIELD_HINT_PREFIX));
      expect(String(lastHint?.content ?? '')).toContain(YIELD_HINT_PREFIX);
      expect(String(lastHint?.content ?? '')).toContain('不是新的用户需求');
      // 上一轮进度文本作为 in-run assistant 消息进入续推上下文
      expect(
        messagesOf(run1[i]).some((m) => m?.role === 'assistant' && m?.content === replies[i - 1])
      ).toBe(true);
    }

    // run2 由编排器发起：续推指令经 systemDirective 拼入系统提示词（不落 user 消息），且不继承上一 run 的 run 内续推提示
    const run2Sys = String(messagesOf(run2[0]).find((m: any) => m?.role === 'system')?.content ?? '');
    expect(run2Sys).toContain('## 本轮系统指令');
    expect(run2Sys).toContain('没有调用 complete_task');
    expect(run2Sys).not.toContain('【继续任务】');
    expect(messagesOf(run2[0]).some((m: any) => m?.role === 'user')).toBe(false);
    expect(hintCount(run2[0])).toBe(0);
    expect(hintCount(run2[1])).toBe(0);
    expect(hintCount(run2[2])).toBe(0);

    // 续推提示与中间进度汇报都不落库：只落 run1 最后一次进度文本 + 收尾文本。
    const msgs = srv.store.listMessages(taskId);
    expect(msgs.some((m: any) => String(m.content ?? '').includes(YIELD_HINT_PREFIX))).toBe(false);
    const plainAssistants = msgs.filter(
      (m: any) => m.role === 'assistant' && !(Array.isArray(m.toolCalls) && m.toolCalls.length > 0)
    );
    expect(plainAssistants.map((m: any) => m.content)).toEqual([replies[replies.length - 1], finalText]);
    // 进度汇报不拼进最终答复
    expect(String(plainAssistants[0].content)).not.toContain('这轮只读了文件');
    expect(String(plainAssistants[1].content)).toBe(finalText);

    // run1 每次自动续推都记录一条可观测事件（attempt 1、2）
    const yieldEvents = srv.store
      .listTaskEvents(taskId)
      .filter((e: any) => e.payload?.kind === 'coordinator_yield_auto_continue');
    expect(yieldEvents).toHaveLength(MAX_COORDINATOR_YIELD_CONTINUES);
    expect(yieldEvents.map((e: any) => e.payload?.attempt)).toEqual([1, 2]);
    expect(yieldEvents.every((e: any) => e.title === '总控仅输出文本，已自动续推')).toBe(true);
    expect(yieldEvents.every((e: any) => e.type === 'info' && e.phase === 'execute' && e.actorKind === 'system')).toBe(true);
    expect(String(yieldEvents[0].detail)).toContain('这轮只读了文件');

    // 编排器兜底：检测到未完成信号后自动发起 1 轮【继续任务】并记录事件
    const orchEvents = srv.store
      .listTaskEvents(taskId)
      .filter((e: any) => e.payload?.kind === 'yield_auto_continue');
    expect(orchEvents).toHaveLength(1);
    expect(orchEvents[0].payload?.attempt).toBe(1);
    expect(orchEvents[0].title).toBe('总控仅输出文本，自动续推继续推进');

    // 总控提示词已加固：明确「只输出方案/进度汇报不算推进」
    const systemMsg = messagesOf(coordReqs[0]).find((m) => m?.role === 'system');
    expect(String(systemMsg?.content ?? '')).toContain('总控工作模式');
    expect(String(systemMsg?.content ?? '')).toContain('只输出方案/进度汇报都不算推进');
  });

  test('续推后模型改为调用 complete_task：续推生效、计划完成，之后不再续推', async () => {
    const srv = await startServer('yield-then-complete');
    const { workspaceId } = await setupWorkspaceAndProvider(srv);
    const progressText = '本轮只读取了文件，下一轮我会开始写入并运行验证。';
    queue = [
      textReply(progressText),
      toolCallReply('call_submit_verification_2', 'submit_verification', {}),
      ...verificationReplies('call_record_verification_2'),
      toolCallReply('call_complete_1', 'complete_task', { summary: '已完成：修改文件并运行验证通过。' }),
      textReply('任务已完成并通过验证。'),
    ];

    const taskId = await createCoordinatorTask(srv, workspaceId, '续推后完成任务');
    const w = await waitFor('等待总控完成并提交验收', async () => {
      const wf = await workflowOf(srv, taskId);
      return wf && !wf.running && wf.plan?.status === 'completed' ? wf : false;
    });
    expect(String(w.plan.summary)).toContain('已完成：修改文件并运行验证通过');

    const coordReqs = coordinatorRequests();
    // 1 次纯文本 → 1 次续推后调用 submit_verification → complete_task → 1 次收尾纯文本（已调用收尾工具，不再续推）
    expect(coordReqs).toHaveLength(4);
    expect(hintCount(coordReqs[1])).toBe(1);
    // 后续请求仍带着同一条续推提示（历史上下文），但 complete_task 成功后不再追加新的续推提示
    expect(hintCount(coordReqs[2])).toBe(1);
    expect(hintCount(coordReqs[3])).toBe(1);
    expect(
      messagesOf(coordReqs[3]).some((m: any) => m?.role === 'tool' && String(m?.content ?? '').includes('待用户验收'))
    ).toBe(true);

    const yieldEvents = srv.store
      .listTaskEvents(taskId)
      .filter((e: any) => e.payload?.kind === 'coordinator_yield_auto_continue');
    expect(yieldEvents).toHaveLength(1);
    expect(yieldEvents[0].payload?.attempt).toBe(1);

    // 续推提示不落库；最终只落一条纯文本 assistant 消息（收尾文本）
    const msgs = srv.store.listMessages(taskId);
    expect(msgs.some((m: any) => String(m.content ?? '').includes(YIELD_HINT_PREFIX))).toBe(false);
    const assistants = msgs.filter((m: any) => m.role === 'assistant' && !m.toolCalls);
    expect(assistants).toHaveLength(1);
    expect(assistants[0].content).toBe('任务已完成并通过验证。');
    // 之后没有多余的模型请求（不会出现第 5 次请求）
    await sleep(150);
    expect(coordinatorRequests()).toHaveLength(4);
  });

  test('本轮已成功调用 complete_task 后再输出纯文本：不续推', async () => {
    const srv = await startServer('complete-then-text');
    const { workspaceId } = await setupWorkspaceAndProvider(srv);
    queue = [
      toolCallReply('call_submit_verification_3', 'submit_verification', {}),
      ...verificationReplies('call_record_verification_3'),
      toolCallReply('call_complete_2', 'complete_task', { summary: '全部完成并验证通过。' }),
      textReply('全部完成，已通过验证。'),
    ];

    const taskId = await createCoordinatorTask(srv, workspaceId, '完成后纯文本收尾');
    const w = await waitFor('等待总控完成并提交验收', async () => {
      const wf = await workflowOf(srv, taskId);
      return wf && !wf.running && wf.plan?.status === 'completed' ? wf : false;
    });
    expect(String(w.plan.summary)).toContain('全部完成并验证通过');

    const coordReqs = coordinatorRequests();
    expect(coordReqs).toHaveLength(3);
    expect(coordReqs.every((r) => hintCount(r) === 0)).toBe(true);
    const yieldEvents = srv.store
      .listTaskEvents(taskId)
      .filter((e: any) => e.payload?.kind === 'coordinator_yield_auto_continue');
    expect(yieldEvents).toHaveLength(0);

    const msgs = srv.store.listMessages(taskId);
    const assistants = msgs.filter((m: any) => m.role === 'assistant' && !m.toolCalls);
    expect(assistants).toHaveLength(1);
    expect(assistants[0].content).toBe('全部完成，已通过验证。');
    await sleep(150);
    expect(coordinatorRequests()).toHaveLength(3);
  });

  test('验证连续 3 轮未通过已暂停、等待任务页用户决策时：纯文本收尾不再自动续推', async () => {
    const srv = await startServer('verification-cap-no-continue');
    const { workspaceId } = await setupWorkspaceAndProvider(srv);
    const created = await api(srv, 'POST', '/api/tasks', {
      workspaceId,
      title: '验证达上限等待用户决策',
      description: '',
      autoFlow: false,
      isolation: false,
    });
    expect(created.status).toBe(201);
    const taskId = created.data.task.id as string;
    // 计划置为「只读验证连续 3 轮未通过、暂停等待任务页三选一」的决策态
    const at = Date.now();
    srv.store.upsertTaskPlan({
      taskId,
      summary: '',
      status: 'paused',
      pauseReason: '只读验证连续 3 轮未通过，已暂停并在任务页等待你选择',
      pauseKind: 'review_failed',
      error: '验证未通过',
      runCount: 0,
      version: 1,
      approvedAt: at,
      acceptedAt: null,
      reworkCount: 0,
      autoReworkCount: 3,
      feedback: null,
      degraded: false,
      schedulingVersion: 0,
      createdAt: at,
      updatedAt: at,
    });
    queue = [
      textReply('验证连续 3 轮未通过，已按门禁结束本轮，等待你在任务页选择：继续修复、打回重做或验收当前交付。'),
    ];
    const turn = await srv.runner.runWorkflowTurn(
      taskId,
      null,
      {
        mode: 'coordinator',
        taskId,
        stageId: 'in_progress',
        stepId: null,
      },
      {
        // 总控轮次只经 systemDirective 驱动，不向任务对话落 role:'system' 记录。
        systemDirective: '按提示修复未解决问题后重新验证。',
      }
    );
    const out = await turn.result;
    expect(out.status).toBe('completed');
    await sleep(150);
    // 门禁决策态下不注入 [自动续推]、不再逼模型调用 complete_task / ask_user
    const coordReqs = coordinatorRequests();
    expect(coordReqs).toHaveLength(1);
    expect(hintCount(coordReqs[0])).toBe(0);
    const yieldEvents = srv.store
      .listTaskEvents(taskId)
      .filter((e: any) => e.payload?.kind === 'coordinator_yield_auto_continue');
    expect(yieldEvents).toHaveLength(0);
    const msgs = srv.store.listMessages(taskId);
    const assistants = msgs.filter((m: any) => m.role === 'assistant' && !m.toolCalls);
    expect(assistants).toHaveLength(1);
    expect(String(assistants[0].content)).toContain('等待你在任务页选择');
    // 计划保持等待决策的暂停态（不会落到 awaiting_user / executing）
    const wf = await workflowOf(srv, taskId);
    expect(wf.plan?.status).toBe('paused');
    expect(wf.plan?.pauseKind).toBe('review_failed');
    expect(wf.verificationDecision).toMatchObject({ rounds: 3, max: 3 });
  });

  test('对照组：非 coordinator 的普通对话返回纯文本不会触发续推（请求次数为 1）', async () => {
    const srv = await startServer('chat-control');
    const wsPath = path.join(tmpBase, `ws-chat-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
    fs.mkdirSync(wsPath, { recursive: true });
    const ws = await api(srv, 'POST', '/api/workspaces', { path: wsPath });
    expect(ws.status).toBe(201);
    const provider = await api(srv, 'POST', '/api/providers', {
      name: '普通对话模拟供应商',
      provider: 'openai',
      baseUrl: `http://127.0.0.1:${mockPort}/v1`,
      apiKey: 'sk-mock-chat-control',
      defaultModel: 'mock-model',
      models: [{ id: 'mock-model', source: 'manual' }],
      maxTokens: 512,
    });
    expect(provider.status).toBe(201);
    await api(srv, 'POST', `/api/providers/${provider.data.provider.id}/activate`, { model: 'mock-model' });

    const session = await api(srv, 'POST', '/api/sessions', {
      workspaceId: ws.data.workspace.id,
      agentId: 'builtin-assistant',
      title: '普通对话对照',
      isolation: false,
    });
    expect(session.status).toBe(201);
    const sessionId = session.data.session.id as string;

    queue = [textReply('这是普通对话的纯文本回复，不会触发总控续推。')];
    const sse = await openSessionEvents(srv, sessionId);
    const sent = await api(srv, 'POST', `/api/sessions/${sessionId}/messages`, { content: '你好，介绍一下你自己' });
    expect(sent.status).toBe(202);
    const runId = sent.data.runId;
    const end = await waitFor('等待普通对话 run_end', () =>
      sse.events().find((e) => e.type === 'run_end' && e.runId === runId)
    );
    await sleep(50);
    const events = sse.events();
    sse.stop();
    expect(end.status).toBe('completed');

    const streamReqs = received.filter((r) => r.body?.stream === true);
    expect(streamReqs).toHaveLength(1);
    expect(streamReqs[0].body.messages.some((m: any) => String(m?.content ?? '').includes(YIELD_HINT_PREFIX))).toBe(false);
    // 普通对话不会注入总控工作模式提示
    const sys = streamReqs[0].body.messages.find((m: any) => m?.role === 'system');
    expect(String(sys?.content ?? '')).not.toContain('总控工作模式');
    expect(events.some((e: any) => e.type === 'text_delta')).toBe(true);

    const view = await api(srv, 'GET', `/api/sessions/${sessionId}/messages`);
    const assistants = view.data.messages.filter((m: any) => m.role === 'assistant');
    expect(assistants).toHaveLength(1);
    expect(assistants[0].content).toBe('这是普通对话的纯文本回复，不会触发总控续推。');
  });
});
