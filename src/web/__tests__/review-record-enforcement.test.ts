/**
 * 只读验证子代理（review 模式）「强制提交 record_verification」回归测试（不访问外网、不调用真实大模型）：
 * 真实 WebRunner + 真实 executeRun 主循环 + 本地 OpenAI 兼容 SSE Mock HTTP。
 *
 * 覆盖：
 * - review 回合模型第一次只输出纯文本（把结论写在正文里）→ 收到系统提醒后调用 record_verification 提交通过结论；
 *   提醒只注入本次 run 的模型上下文、不落 messages 表；任务最终通过只读验证进入待验收；
 * - review 回合模型始终只输出文本、从不调用 record_verification → run 以 error 结束（不是 completed），
 *   错误文案明确（已提醒 N 次仍未提交），且不会产生任何验证记录；
 * - 对照组：review 回合先成功调用 record_verification 再用文本收尾 → 不触发续推（无提醒事件、无提醒提示）。
 */
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { startWebServer, RunningWebServer } from '../server';
import { MAX_REVIEW_RECORD_NUDGES } from '../runner';
import { COORDINATOR_AGENT_ID } from '../roles';

jest.setTimeout(90000);

// ---------------------------------------------------------------------------
// 模拟 OpenAI 兼容供应商（SSE Mock）
// ---------------------------------------------------------------------------

interface MockReply {
  sseText: string;
}

let mockServer: http.Server;
let mockPort = 0;
let received: any[] = [];
/** 每个用例可替换的响应选择器：返回本次请求的 SSE 响应。 */
let onRequest: (payload: any, tools: string[]) => MockReply = () => textReply('结束。');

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
        // 会话标题 / 记忆提炼等辅助调用不走流式：返回合法的 chat.completion JSON。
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
      const reply = onRequest(parsed, toolNames(parsed));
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

async function waitFor<T>(label: string, fn: () => T | undefined | false | Promise<T | undefined | false>, timeoutMs = 30000, everyMs = 50): Promise<T> {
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

/** 创建临时工作区（非 Git 目录）+ OpenAI 兼容模拟供应商并激活。 */
async function setupWorkspaceAndProvider(srv: RunningWebServer): Promise<{ workspaceId: string }> {
  const wsPath = path.join(tmpBase, `ws-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
  fs.mkdirSync(wsPath, { recursive: true });
  const ws = await api(srv, 'POST', '/api/workspaces', { path: wsPath });
  if (ws.status !== 201) throw new Error(`创建工作区失败：${ws.status} ${JSON.stringify(ws.data)}`);
  const provider = await api(srv, 'POST', '/api/providers', {
    name: '验证强制提交模拟供应商',
    provider: 'openai',
    baseUrl: `http://127.0.0.1:${mockPort}/v1`,
    apiKey: 'sk-mock-review-record',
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

function messagesOf(req: any): any[] {
  return Array.isArray(req?.body?.messages) ? req.body.messages : [];
}

/** 请求体（onRequest 回调拿到的就是请求体本身）里的消息列表。 */
function payloadMessages(payload: any): any[] {
  return Array.isArray(payload?.messages) ? payload.messages : [];
}

/** 本次运行期间发给只读验证子代理（含 record_verification 工具）的流式模型请求。 */
function reviewRequests(): any[] {
  return received.filter((r) => r.body?.stream === true && toolNames(r.body).includes('record_verification'));
}

/** 本次运行期间发给总控的流式模型请求。 */
function coordinatorRequests(): any[] {
  return received.filter((r) => r.body?.stream === true && toolNames(r.body).includes('dispatch_worker'));
}

/** 上下文中注入的系统提醒条数（role:'system'，不落库，只在本次 run 内有效）。 */
function reminderCount(req: any): number {
  return messagesOf(req).filter((m) => m?.role === 'system' && String(m?.content ?? '').includes('[系统提醒]')).length;
}

/** 本次请求上下文里是否已带有 [系统提醒]（review 强制提交的系统续推提示）。 */
function hasReminder(messages: any[]): boolean {
  return messages.some((m) => m?.role === 'system' && String(m?.content ?? '').includes('[系统提醒]'));
}

// ---------------------------------------------------------------------------
// review 回合 Mock 判定辅助
// ---------------------------------------------------------------------------

const REMINDER_PREFIX = '[系统提醒]';
/** 模型只想「用正文写结论」时的纯文本回复（不应落库、不应作为最终答复）。 */
const REVIEW_PLAIN_TEXT = '验证结论（纯文本）：我核对了当前改动与命令输出，认为满足验收标准，可以通过。';

const PASSING_VERIFICATION_ARGS = {
  passed: true,
  summary: '只读验证通过：改动符合任务目标，验证命令通过。',
  findings: [],
  commands: [{ command: 'npm test', exitCode: 0, evidence: 'all tests passed' }],
};

function lastUserIndex(messages: any[]): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === 'user') return i;
  }
  return -1;
}

function lastUserText(messages: any[]): string {
  const idx = lastUserIndex(messages);
  return idx >= 0 ? String(messages[idx]?.content ?? '') : '';
}

/** 最后一条 user 消息之后是否已经出现过指定工具调用。 */
function toolCalledAfterLastUser(messages: any[], toolName: string): boolean {
  const idx = lastUserIndex(messages);
  for (let i = idx + 1; i < messages.length; i++) {
    const raw = Array.isArray(messages[i]?.tool_calls) ? messages[i].tool_calls : [];
    for (const tc of raw) {
      if (String(tc?.function?.name ?? tc?.name ?? '') === toolName) return true;
    }
  }
  return false;
}

/** 总控：先 submit_verification 提交只读验证（通过后留验证记录），再 complete_task 收口，最后用纯文本收尾。 */
function coordinatorMock(label: { calls: number }): MockReply {
  label.calls += 1;
  if (label.calls === 1) return toolCallReply('call_submit_verification_1', 'submit_verification', {});
  if (label.calls === 2) return toolCallReply('call_complete_task_1', 'complete_task', { summary: '完成任务并通过只读验证' });
  return textReply('任务已完成，等待你验收。');
}

// ---------------------------------------------------------------------------
// 生命周期
// ---------------------------------------------------------------------------

beforeAll(async () => {
  tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'starup-review-record-'));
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
  received = [];
  onRequest = () => textReply('结束。');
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
describe('只读验证（review）强制提交 record_verification', () => {
  test('常量：同一 run 内最多强制续推 2 次', () => {
    expect(MAX_REVIEW_RECORD_NUDGES).toBe(2);
  });

  test('纯文本结论 → 系统提醒后调用 record_verification 提交通过结论 → 进入待验收', async () => {
    const srv = await startServer('nudge-then-submit');
    const { workspaceId } = await setupWorkspaceAndProvider(srv);
    const coord = { calls: 0 };
    onRequest = (payload, tools) => {
      const messages = payloadMessages(payload);
      if (tools.includes('record_verification')) {
        if (toolCalledAfterLastUser(messages, 'record_verification')) return textReply('验证结论已提交。');
        if (hasReminder(messages)) {
          return toolCallReply('call_record_verification_nudged', 'record_verification', PASSING_VERIFICATION_ARGS);
        }
        return textReply(REVIEW_PLAIN_TEXT);
      }
      if (tools.includes('dispatch_worker')) return coordinatorMock(coord);
      return textReply('结束。');
    };

    const taskId = await createCoordinatorTask(srv, workspaceId, '验证纯文本提醒后提交');
    const wf = await waitFor('等待验证通过进入待验收', async () => {
      const w = await workflowOf(srv, taskId);
      return w && !w.running && w.plan?.status === 'completed' ? w : false;
    });
    expect(wf.phase).toBe('awaiting_acceptance');

    // 验证结论确实由 record_verification 落库（passed=true）
    const submitted = srv.store.listTaskEvents(taskId).filter((e: any) => e.type === 'review_submitted');
    expect(submitted).toHaveLength(1);
    expect(submitted[0].payload?.passed).toBe(true);

    // 强制续推事件：一次（attempt 1），phase=verify
    const nudges = srv.store.listTaskEvents(taskId).filter((e: any) => e.payload?.kind === 'review_record_auto_continue');
    expect(nudges).toHaveLength(1);
    expect(nudges[0].payload?.attempt).toBe(1);
    expect(nudges[0].type).toBe('info');
    expect(nudges[0].phase).toBe('verify');
    expect(nudges[0].actorKind).toBe('system');
    expect(nudges[0].actorName).toBe('编排器');
    expect(nudges[0].title).toBe('验证子代理仅输出文本，已提醒调用 record_verification');
    expect(String(nudges[0].detail)).toContain('纯文本');

    // 模型请求：首次纯文本 → 第 2 次带系统提醒并改为调用 record_verification → 第 3 次收尾文本
    const reqs = reviewRequests();
    expect(reqs).toHaveLength(3);
    expect(reminderCount(reqs[0])).toBe(0);
    expect(reminderCount(reqs[1])).toBe(1);
    const hint = [...messagesOf(reqs[1])].reverse().find((m: any) => m?.role === 'system' && String(m?.content ?? '').includes(REMINDER_PREFIX));
    expect(String(hint?.content ?? '')).toContain(REMINDER_PREFIX);
    expect(String(hint?.content ?? '')).toContain('record_verification');
    expect(String(hint?.content ?? '')).toContain('不是新的用户需求');
    // 上一轮的纯文本结论作为 in-run assistant 消息进入续推上下文
    expect(messagesOf(reqs[1]).some((m: any) => m?.role === 'assistant' && m?.content === REVIEW_PLAIN_TEXT)).toBe(true);
    expect(reminderCount(reqs[2])).toBe(1);
    // 总控：submit_verification + complete_task + 收尾文本 3 次请求，不受 review 续推逻辑影响
    expect(coordinatorRequests()).toHaveLength(3);

    // 提醒与中间纯文本结论都不落库：只落 record_verification 工具消息与最终收尾文本
    const run = srv.store.listTaskRuns(taskId).find((r: any) => r.kind === 'review');
    expect(run).toBeTruthy();
    const sessMsgs = srv.store.listMessages(String(run!.sessionId));
    expect(sessMsgs.some((m: any) => String(m.content ?? '').includes(REMINDER_PREFIX))).toBe(false);
    expect(sessMsgs.some((m: any) => String(m.content ?? '').includes('验证结论（纯文本）'))).toBe(false);
    expect(sessMsgs.some((m: any) => m.role === 'assistant' && m.content === '验证结论已提交。')).toBe(true);
  });
  test('先成功调用 record_verification 再文本收尾：不触发续推（无提醒事件与提醒提示）', async () => {
    const srv = await startServer('direct-submit');
    const { workspaceId } = await setupWorkspaceAndProvider(srv);
    const coord = { calls: 0 };
    onRequest = (payload, tools) => {
      const messages = payloadMessages(payload);
      if (tools.includes('record_verification')) {
        if (!toolCalledAfterLastUser(messages, 'record_verification')) {
          return toolCallReply('call_record_verification_1', 'record_verification', PASSING_VERIFICATION_ARGS);
        }
        return textReply('验证结论已提交。');
      }
      if (tools.includes('dispatch_worker')) return coordinatorMock(coord);
      return textReply('结束。');
    };

    const taskId = await createCoordinatorTask(srv, workspaceId, '验证直接提交');
    const wf = await waitFor('等待验证通过进入待验收', async () => {
      const w = await workflowOf(srv, taskId);
      return w && !w.running && w.plan?.status === 'completed' ? w : false;
    });
    expect(wf.phase).toBe('awaiting_acceptance');

    const events = srv.store.listTaskEvents(taskId);
    const submitted = events.filter((e: any) => e.type === 'review_submitted');
    expect(submitted).toHaveLength(1);
    expect(submitted[0].payload?.passed).toBe(true);
    expect(events.filter((e: any) => e.payload?.kind === 'review_record_auto_continue')).toHaveLength(0);

    // 正常收尾：2 次模型请求（record_verification + 文本），全程没有系统提醒
    const reqs = reviewRequests();
    expect(reqs).toHaveLength(2);
    for (const r of reqs) expect(reminderCount(r)).toBe(0);
    const run = srv.store.listTaskRuns(taskId).find((r: any) => r.kind === 'review');
    expect(run).toBeTruthy();
    expect(run!.status).not.toBe('failed');
    expect(srv.store.listMessages(String(run!.sessionId)).some((m: any) => m.role === 'error')).toBe(false);
  });

  test('始终只输出文本、从不调用 record_verification：run 以 error 结束且不产生验证记录', async () => {
    const srv = await startServer('never-submit');
    const { workspaceId } = await setupWorkspaceAndProvider(srv);
    const created = await api(srv, 'POST', '/api/tasks', {
      workspaceId,
      title: '验证始终纯文本',
      description: '',
      autoFlow: false,
      isolation: false,
    });
    expect(created.status).toBe(201);
    const taskId = created.data.task.id as string;
    onRequest = (_payload, tools) => {
      if (tools.includes('record_verification')) return textReply(REVIEW_PLAIN_TEXT);
      return textReply('结束。');
    };

    const taskRow = srv.store.getSessionRow(taskId);
    expect(taskRow).toBeTruthy();
    const reviewer = await srv.runner.createWorkflowSession(taskRow!, {
      agentId: COORDINATOR_AGENT_ID,
      title: '只读验证 · 第 1 轮',
      description: '只读验证子代理（review 模式）',
      cwd: taskRow!.cwd,
      branch: taskRow!.branch ?? null,
      gitMode: 'direct',
      worktreeId: taskRow!.worktreeId ?? null,
      modelConfigId: null,
      modelId: null,
    });
    const turn = await srv.runner.runWorkflowTurn(reviewer.id, '请只读验证当前改动并调用 record_verification 提交本轮结论。', {
      mode: 'review',
      taskId,
      stageId: taskRow!.taskStatus,
      stepId: reviewer.id,
    });
    const out = await turn.result;

    // 不是 completed：以 error 结束，文案明确
    expect(out.status).toBe('error');
    expect(String(out.error ?? '')).toContain('验证子代理未调用 record_verification 提交结构化验证结论');
    expect(String(out.error ?? '')).toContain(`已提醒 ${MAX_REVIEW_RECORD_NUDGES} 次仍未提交`);

    // 1 次初始 + 最多 MAX_REVIEW_RECORD_NUDGES 次提醒；每次提醒都进入下一轮模型上下文
    const reqs = reviewRequests();
    expect(reqs).toHaveLength(1 + MAX_REVIEW_RECORD_NUDGES);
    expect(reminderCount(reqs[0])).toBe(0);
    for (let i = 1; i < reqs.length; i += 1) expect(reminderCount(reqs[i])).toBe(i);

    // 提醒事件逐次落库；不产生任何验证提交记录 / 验证产物
    const nudges = srv.store.listTaskEvents(taskId).filter((e: any) => e.payload?.kind === 'review_record_auto_continue');
    expect(nudges).toHaveLength(MAX_REVIEW_RECORD_NUDGES);
    expect(nudges.map((e: any) => e.payload?.attempt)).toEqual([1, 2]);
    expect(srv.store.listTaskEvents(taskId).filter((e: any) => e.type === 'review_submitted')).toHaveLength(0);
    expect(srv.store.listTaskArtifacts(taskId).filter((a: any) => a.type === 'review')).toHaveLength(0);

    // 错误消息落库（role=error），提醒本身不落库
    const msgs = srv.store.listMessages(reviewer.id);
    const errMsg = msgs.find((m: any) => m.role === 'error');
    expect(errMsg).toBeTruthy();
    expect(String(errMsg!.content)).toContain(`已提醒 ${MAX_REVIEW_RECORD_NUDGES} 次仍未提交`);
    expect(msgs.some((m: any) => String(m.content ?? '').includes(REMINDER_PREFIX))).toBe(false);
  });
});
