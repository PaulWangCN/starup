/**
 * 4.0 人机协作闭环后端测试：
 * - ask_user：真实 WebRunner + 本地 OpenAI 兼容 Mock，验证挂起、校验、回答后原地继续、取消、过期；
 * - 改动页行内批注：CRUD、仅未发送可删、发送后进入任务补充要求/时间线；
 * - 策略层自动放行但只读子代理不可用。
 */
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { WebStore } from '../store';
import { McpManager } from '../mcp';
import { WebRunner, parseAskUserArgs } from '../runner';
import { createWebApp } from '../app';
import { WorkflowOrchestrator } from '../orchestrator';
import { assessToolCall } from '../policy';
import { ASK_USER_TOOL_DEF, DELEGATE_READONLY_TOOL_NAMES, isBuiltinToolName } from '../tools';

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
const capturedRequests: any[] = [];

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

async function createChat(title: string): Promise<string> {
  const created = await api('POST', '/sessions', {
    workspaceId,
    agentId: 'builtin-assistant',
    title,
    isolation: false,
  });
  expect(created.status).toBe(201);
  return created.data.session.id;
}

async function startAsk(title: string): Promise<{ sessionId: string; question: any }> {
  const sessionId = await createChat(title);
  const sent = await api('POST', `/sessions/${sessionId}/messages`, { content: '请帮我决定方案' });
  expect(sent.status).toBe(202);
  const question = await waitFor(async () => {
    const res = await api('GET', `/questions?status=pending&sessionId=${sessionId}`);
    return res.data.questions?.[0] || null;
  });
  return { sessionId, question };
}

beforeAll(async () => {
  tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'starup-collab-'));
  const dataDir = path.join(tmpBase, 'data');
  const wsDir = path.join(tmpBase, 'workspace');
  fs.mkdirSync(wsDir, { recursive: true });
  fs.writeFileSync(path.join(wsDir, 'README.md'), '协作测试工作区\n', 'utf8');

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
      capturedRequests.push(payload);
      const tools: string[] = (payload.tools || []).map((t: any) => t?.function?.name).filter(Boolean);
      const messages: any[] = payload.messages || [];
      const last = messages[messages.length - 1];
      let reply: string;
      if (tools.includes('ask_user') && last?.role !== 'tool' && !messages.some((m) => m.role === 'assistant')) {
        if (tools.includes('ask_user')) requestedToolNames.push(...tools);
        reply = toolResponse('ask_user', {
          title: '数据库迁移采用哪种策略？',
          detail: '方案 A 风险低但需要停机几分钟；方案 B 在线迁移但实现成本更高。我建议方案 A。',
          options: ['方案 A：停机窗口迁移', '方案 B：在线双写迁移'],
          allowMultiple: false,
          allowFreeText: true,
        });
      } else if (last?.role === 'tool') {
        const content = String(last.content || '');
        reply = textResponse(content.includes('取消了') ? '好的，已取消等待，当前需要你先确定方向后再继续。' : '收到你的回答，已按该方案继续执行。');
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
    name: 'Mock Collaboration LLM',
    provider: 'deepseek',
    baseUrl: `http://127.0.0.1:${mockPort}/v1`,
    apiKey: 'sk-mock-collaboration-test',
    models: [{ id: 'mock-chat', name: 'Mock Chat' }],
    defaultModel: 'mock-chat',
  });
  expect(created.status).toBe(201);
  const activated = await api('POST', `/providers/${created.data.provider.id}/activate`, { model: 'mock-chat' });
  expect(activated.status).toBe(200);
  const ws = await api('POST', '/workspaces', { path: wsDir, name: '协作测试工作区' });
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

describe('ask_user 工具与问答 API', () => {
  test('参数校验：标题必填、选项裁剪去重、无选项时不能禁止自由输入', () => {
    expect(parseAskUserArgs({ title: '' }).ok).toBe(false);
    expect(parseAskUserArgs({ title: '选哪个？', options: [], allowFreeText: false }).ok).toBe(false);
    const parsed = parseAskUserArgs({
      title: '  选哪个？  ',
      detail: '背景',
      options: ['A', 'A', '  ', 'B', 'C'],
      allowMultiple: true,
      allowFreeText: false,
    });
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.value.title).toBe('选哪个？');
      expect(parsed.value.options).toEqual(['A', 'B', 'C']);
      expect(parsed.value.allowMultiple).toBe(true);
      expect(parsed.value.allowFreeText).toBe(false);
    }
    expect(ASK_USER_TOOL_DEF.function.name).toBe('ask_user');
    expect(isBuiltinToolName('ask_user')).toBe(true);
    expect(DELEGATE_READONLY_TOOL_NAMES.has('ask_user')).toBe(false);
  });

  test('策略层：对话/规划/执行/验收自动放行；只读子代理模式硬拒绝', () => {
    for (const mode of ['chat', 'plan', 'step', 'review'] as const) {
      const a = assessToolCall('ask_user', { title: '确认范围？' }, mode, {
        read: 'auto',
        write: 'ask',
        exec: 'ask',
        network: 'ask',
        publish: 'ask',
        secrets: 'ask',
        delete: 'ask',
      } as any);
      expect(a.effect).toBe('auto');
      expect(a.actionKey).toBe('auto:ask_user');
    }
    const denied = assessToolCall('ask_user', { title: '确认范围？' }, 'delegate', {
      read: 'auto',
      write: 'ask',
      exec: 'ask',
      network: 'ask',
      publish: 'ask',
      secrets: 'ask',
      delete: 'ask',
    } as any);
    expect(denied.hardDeny || denied.effect === 'deny').toBeTruthy();
  });

  test('Agent 提问进入待回答列表；错误回答被拒绝；回答后本轮原地继续并收到选择与补充', async () => {
    const { sessionId, question } = await startAsk('问答闭环');
    expect(question.title).toBe('数据库迁移采用哪种策略？');
    expect(question.options).toEqual(['方案 A：停机窗口迁移', '方案 B：在线双写迁移']);
    expect(question.status).toBe('pending');
    expect(question.taskId).toBeNull();
    expect(requestedToolNames).toContain('ask_user');

    // 已挂起等待用户，不应生成助手最终回复
    const before = await api('GET', `/sessions/${sessionId}/messages`);
    expect((before.data.messages || []).some((m: any) => m.role === 'assistant' && m.content.includes('收到你的回答'))).toBe(false);

    // 校验：不存在的选项 / 单选多选 / 空回答
    expect((await api('POST', `/questions/${question.id}/answer`, { selected: ['方案 C'] })).status).toBe(400);
    expect((await api('POST', `/questions/${question.id}/answer`, { selected: ['方案 A：停机窗口迁移', '方案 B：在线双写迁移'] })).status).toBe(400);
    expect((await api('POST', `/questions/${question.id}/answer`, { selected: [], text: '   ' })).status).toBe(400);
    expect(store.getQuestion(question.id)?.status).toBe('pending');

    // 合法回答：选中 A + 补充文本
    const answered = await api('POST', `/questions/${question.id}/answer`, {
      selected: ['方案 A：停机窗口迁移'],
      text: '注意兼容旧数据',
    });
    expect(answered.status).toBe(200);
    expect(answered.data.question.status).toBe('answered');
    expect(answered.data.question.selected).toEqual(['方案 A：停机窗口迁移']);
    expect(answered.data.question.answerText).toBe('注意兼容旧数据');
    expect(answered.data.question.answeredAt).toBeGreaterThan(0);

    // 同一问题不能重复回答
    expect((await api('POST', `/questions/${question.id}/answer`, { text: '重复' })).status).toBe(409);

    // 本轮运行恢复并最终生成助手回复，且工具结果包含用户选择与补充说明
    await waitFor(async () => {
      const res = await api('GET', `/sessions/${sessionId}/messages`);
      const hasFinal = (res.data.messages || []).some((m: any) => m.role === 'assistant' && m.content.includes('收到你的回答'));
      const running = (await api('GET', `/sessions/${sessionId}`)).data.session?.running;
      return hasFinal && !running ? true : null;
    });
    const toolMsg = [...capturedRequests]
      .reverse()
      .flatMap((p) => (p.messages || []) as any[])
      .find((m) => m.role === 'tool');
    expect(toolMsg?.content).toContain('方案 A：停机窗口迁移');
    expect(toolMsg?.content).toContain('注意兼容旧数据');
    expect(store.listQuestions({ sessionId, status: 'pending' })).toHaveLength(0);
    expect(store.listQuestions({ sessionId, status: 'answered' })).toHaveLength(1);
  });

  test('取消提问：问题标记已取消，Agent 收到取消原因并完成本轮', async () => {
    const { sessionId, question } = await startAsk('取消提问');
    const cancelled = await api('POST', `/questions/${question.id}/cancel`);
    expect(cancelled.status).toBe(200);
    expect(cancelled.data.question.status).toBe('cancelled');
    // 已取消的问题不能再回答
    expect((await api('POST', `/questions/${question.id}/answer`, { text: '晚到答案' })).status).toBe(409);
    await waitFor(async () => {
      const res = await api('GET', `/sessions/${sessionId}/messages`);
      const hasFinal = (res.data.messages || []).some((m: any) => m.role === 'assistant' && m.content.includes('已取消等待'));
      const running = (await api('GET', `/sessions/${sessionId}`)).data.session?.running;
      return hasFinal && !running ? true : null;
    });
    const toolMsg = [...capturedRequests]
      .reverse()
      .flatMap((p) => (p.messages || []) as any[])
      .find((m) => m.role === 'tool');
    expect(toolMsg?.content).toContain('取消了这次提问');
  });

  test('没有挂起运行的问题（如服务重启遗留）：回答返回 409 并标记取消；启动清理会取消遗留 pending', async () => {
    const stale = {
      id: 'q-stale-test',
      taskId: null,
      sessionId: 'session-not-running',
      runId: null,
      agentName: '测试 Agent',
      title: '遗留问题',
      detail: '',
      options: ['是', '否'],
      allowMultiple: false,
      allowFreeText: true,
      status: 'pending' as const,
      selected: [],
      answerText: '',
      createdAt: Date.now(),
      answeredAt: null,
    };
    store.insertQuestion(stale);
    const res = await api('POST', `/questions/${stale.id}/answer`, { selected: ['是'] });
    expect(res.status).toBe(409);
    expect(store.getQuestion(stale.id)?.status).toBe('cancelled');

    store.insertQuestion({ ...stale, id: 'q-stale-test-2', title: '重启遗留' });
    expect(store.expireStaleQuestions()).toBeGreaterThanOrEqual(1);
    expect(store.getQuestion('q-stale-test-2')?.status).toBe('cancelled');
    expect(store.listQuestions({ status: 'pending' }).some((q) => q.id === 'q-stale-test-2')).toBe(false);
  });
});

describe('改动页 Diff 行内批注', () => {
  let taskId = '';

  beforeAll(async () => {
    const created = await api('POST', '/tasks', {
      title: '批注测试任务',
      description: '用于验证行内批注回传',
      agentId: 'builtin-assistant',
      workspaceId,
      boardId: 'board-default',
      isolation: false,
      autoFlow: false,
    });
    expect(created.status).toBe(201);
    taskId = created.data.task.id;
  });

  test('新增校验：空文件/非法行号/空内容/超长内容被拒绝；合法批注默认 open', async () => {
    expect((await api('POST', `/tasks/${taskId}/review-comments`, { filePath: '', lineNo: 1, body: 'x' })).status).toBe(400);
    expect((await api('POST', `/tasks/${taskId}/review-comments`, { filePath: 'src/a.ts', lineNo: 0, body: 'x' })).status).toBe(400);
    expect((await api('POST', `/tasks/${taskId}/review-comments`, { filePath: 'src/a.ts', lineNo: 1, body: '   ' })).status).toBe(400);
    expect((await api('POST', `/tasks/${taskId}/review-comments`, { filePath: 'src/a.ts', lineNo: 1, body: 'x'.repeat(2001) })).status).toBe(400);
    expect((await api('POST', `/tasks/${taskId}/review-comments`, { filePath: 'src/a.ts', lineNo: 1, side: 'weird', body: 'x' })).status).toBe(400);
    const ok = await api('POST', `/tasks/${taskId}/review-comments`, {
      filePath: 'src\\web\\sample.ts',
      lineNo: 12,
      side: 'new',
      lineText: 'const value = compute();',
      body: '这里没有处理空值',
    });
    expect(ok.status).toBe(201);
    expect(ok.data.comment.filePath).toBe('src/web/sample.ts');
    expect(ok.data.comment.status).toBe('open');
    expect(ok.data.comment.id).toMatch(/^rc-/);
  });

  test('未发送批注可删除；发送后不能删除并出现在任务时间线', async () => {
    // 清理上一个用例留下的未发送批注，保证本用例只验证自己的批注
    const pre = await api('GET', `/tasks/${taskId}/review-comments?status=open`);
    for (const c of pre.data.comments || []) {
      await api('DELETE', `/tasks/${taskId}/review-comments/${c.id}`);
    }
    const first = await api('POST', `/tasks/${taskId}/review-comments`, {
      filePath: 'src/a.ts',
      lineNo: 10,
      lineText: 'let retry = 3;',
      body: '重试次数应该可配置',
    });
    const second = await api('POST', `/tasks/${taskId}/review-comments`, {
      filePath: 'src/b.ts',
      lineNo: 20,
      side: 'old',
      lineText: 'oldLine();',
      body: '这条先不发',
    });
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);

    const del = await api('DELETE', `/tasks/${taskId}/review-comments/${second.data.comment.id}`);
    expect(del.status).toBe(200);

    // 指定不存在的 id 不发送，批注仍为 open
    const badSend = await api('POST', `/tasks/${taskId}/review-comments/send`, { ids: ['rc-not-exist'] });
    expect(badSend.status).toBe(400);
    expect(store.getReviewComment(first.data.comment.id)?.status).toBe('open');

    const sent = await api('POST', `/tasks/${taskId}/review-comments/send`, { ids: [first.data.comment.id] });
    expect(sent.status).toBe(200);
    expect(sent.data.mode).toBe('instruction');
    expect(sent.data.sent).toBe(1);
    expect(sent.data.instruction).toContain('src/a.ts:10');
    expect(sent.data.instruction).toContain('let retry = 3;');
    expect(sent.data.instruction).toContain('重试次数应该可配置');
    expect(store.getReviewComment(first.data.comment.id)?.status).toBe('sent');
    expect(store.getReviewComment(first.data.comment.id)?.sentAt).toBeGreaterThan(0);

    // 已进入补充要求与任务事件
    const instructions = store.listInstructions(taskId);
    expect(instructions.some((i) => i.content.includes('重试次数应该可配置'))).toBe(true);
    const events = store.listTaskEvents(taskId, 0);
    expect(events.some((e) => e.title.includes('已发送 1 条代码评审批注'))).toBe(true);

    const delSent = await api('DELETE', `/tasks/${taskId}/review-comments/${first.data.comment.id}`);
    expect(delSent.status).toBe(409);
    const again = await api('POST', `/tasks/${taskId}/review-comments/send`, {});
    expect(again.status).toBe(400);

    const list = await api('GET', `/tasks/${taskId}/review-comments`);
    expect(list.status).toBe(200);
    expect(list.data.comments).toHaveLength(1);
    expect(list.data.comments[0].status).toBe('sent');
  });

  test('待验收/已交付任务：发送批注走 rework，重新进入修复流程', async () => {
    const created = await api('POST', '/tasks', {
      title: '已交付任务批注',
      description: '用于验证打回分支',
      agentId: 'builtin-assistant',
      workspaceId,
      boardId: 'board-default',
      isolation: false,
      autoFlow: false,
    });
    expect(created.status).toBe(201);
    const deliveredTaskId = created.data.task.id;
    // 构造“计划已完成、阶段为 done”的待验收态，再 spy 掉真正的 launch 流程，只验证编排分支。
    store.upsertTaskPlan({
      taskId: deliveredTaskId,
      summary: '已完成',
      status: 'completed',
      pauseReason: null,
      pauseKind: null,
      error: null,
      runCount: 0,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      version: 1,
      approvedAt: null,
      acceptedAt: null,
      reworkCount: 0,
    });
    store.updateTask(deliveredTaskId, { status: 'done' });
    // 批注列表是用户原文（由 Runner 落 role:'user' 消息），处理指令走 systemDirective；这里只验证编排分支，拦下真正的总控启动。
    const launchSpy = jest.spyOn(orchestrator as any, 'launchCoordinator').mockImplementation(() => undefined);
    try {
      const c = await api('POST', `/tasks/${deliveredTaskId}/review-comments`, {
        filePath: 'src/c.ts',
        lineNo: 3,
        body: '异常分支要补测试',
      });
      expect(c.status).toBe(201);
      const sent = await api('POST', `/tasks/${deliveredTaskId}/review-comments/send`, {});
      expect(sent.status).toBe(200);
      expect(sent.data.mode).toBe('rework');
      expect(sent.data.sent).toBe(1);
      expect(store.getTaskPlan(deliveredTaskId)?.reworkCount).toBe(1);
      expect(store.getTaskPlan(deliveredTaskId)?.status).toBe('executing');
      expect(launchSpy).toHaveBeenCalledTimes(1);
      const input = launchSpy.mock.calls[0][1] as any;
      // 用户原文 = 批注列表本身，逐字落 role:'user' 消息，不含系统引导语
      expect(input.userText).toBe('- src/c.ts:3（新增行）\n  批注：异常分支要补测试');
      expect(input.userText).not.toContain('用户在改动页留下了');
      expect(input.systemDirective).toContain('用户在改动页留下了 1 条代码评审批注');
      expect(input.systemDirective).toContain('src/c.ts:3');
      expect(input.systemDirective).toContain('异常分支要补测试');
      // 总控轮次不传 systemRecord：任务对话里不再落 role:'system' 记录
      expect(input.systemRecord).toBeUndefined();
      // launch 被 mock，用户消息由 Runner 落库，此处不应由编排器直接写消息
      const msgs = store.listMessages(deliveredTaskId);
      expect(msgs.some((m) => m.role === 'user' && m.content.includes('批注'))).toBe(false);
      expect(msgs.some((m) => m.role === 'user' && m.content.includes('异常分支要补测试'))).toBe(false);
      expect(store.getReviewComment(c.data.comment.id)?.status).toBe('sent');
    } finally {
      launchSpy.mockRestore();
    }
  });
});
