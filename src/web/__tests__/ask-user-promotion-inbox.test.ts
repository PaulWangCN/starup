/**
 * 回归：对话 run 内 start_task 把会话提升为 task 后，同一 run 内的 ask_user / 待审批动作
 * 必须归属到任务（task_id = 会话自身 id），收件箱（buildInbox）收得到；
 * 历史 task_id 为空的提问在 task 会话上应回退归到该任务；
 * ask_user 落库时要发出覆盖收件箱的失效通知。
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
import { buildInbox } from '../inbox';
import type { SessionRow } from '../types';

jest.setTimeout(90_000);

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitFor<T>(fn: () => Promise<T | null | undefined | false>, timeoutMs = 20_000): Promise<T> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const v = await fn();
    if (v) return v as T;
    await sleep(50);
  }
  throw new Error('waitFor 超时');
}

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

describe('对话内提升为任务后的提问/审批归属与收件箱', () => {
  type Scenario = 'promote-ask' | 'promote-approval' | null;
  const TASK_TITLE = '提升后的任务标题';

  let tmpBase = '';
  let store: WebStore;
  let mcp: McpManager;
  let runner: WebRunner;
  let orchestrator: WorkflowOrchestrator;
  let server: http.Server;
  let mockServer: http.Server;
  let base = '';
  let workspaceId = '';
  let scenario: Scenario = null;
  let activeSessionId = '';
  // runner 发出的失效通知（与 server.ts 中 onInvalidate → broadcast 等价）
  const invalidations: Array<{ entity: string; id?: string }> = [];
  // mock 在某轮响应「发起 ask_user」时记录的失效通知长度：之后的通知都发生在 ask_user 落库前后
  let askTurnMark = -1;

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

  beforeAll(async () => {
    tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'starup-ask-promotion-'));
    const dataDir = path.join(tmpBase, 'data');
    const wsDir = path.join(tmpBase, 'workspace');
    fs.mkdirSync(wsDir, { recursive: true });
    fs.writeFileSync(path.join(wsDir, 'README.md'), '转任务提问回归工作区\n', 'utf8');

    mockServer = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        let payload: any = {};
        try {
          payload = JSON.parse(raw || '{}');
        } catch {
          /* ignore */
        }
        const names: string[] = (payload.tools || []).map((t: any) => t?.function?.name).filter(Boolean);
        const messages: any[] = payload.messages || [];
        const last = messages[messages.length - 1];
        const lastContent = String(last?.content ?? '');
        let reply = textResponse('收到。');
        if (scenario === 'promote-ask') {
          if (last?.role === 'tool' && lastContent.includes('任务 ID：')) {
            // 对话已在本 run 内被提升为 task：同一 run 继续调用 ask_user
            askTurnMark = invalidations.length;
            reply = toolResponse('ask_user', {
              title: '采用哪个方案？',
              detail: '方案 A 更快，方案 B 更稳。',
              options: ['方案 A', '方案 B'],
              allowMultiple: false,
              allowFreeText: true,
            });
          } else if (last?.role === 'tool') {
            reply = textResponse('收到你的回答，已按该方案继续。');
          } else if (names.includes('start_task')) {
            reply = toolResponse('start_task', {
              title: TASK_TITLE,
              goal: '把当前对话提升为任务并继续',
              acceptance: ['任务建立成功'],
            });
          }
        } else if (scenario === 'promote-approval') {
          if (last?.role === 'tool' && lastContent.includes('任务 ID：')) {
            // 同一 run 内调用需审批的 bash（咨询轮逐条审批）
            reply = toolResponse('bash', { command: 'node -v', description: '查看 Node 版本' });
          } else if (last?.role === 'tool') {
            reply = textResponse('已停止，不再执行。');
          } else if (names.includes('start_task')) {
            reply = toolResponse('start_task', {
              title: TASK_TITLE,
              goal: '把当前对话提升为任务并继续',
              acceptance: ['任务建立成功'],
            });
          }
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
    runner = new WebRunner(store, mcp, (entity, id) => {
      invalidations.push({ entity, id });
    });
    orchestrator = new WorkflowOrchestrator(store, runner);
    // 不自动拉起总控流程：本文件只验证同一 run 内的提问/审批归属与收件箱
    runner.onAutoFlowTask = () => undefined;
    const ctx = createWebApp(store, mcp, runner, { apiOnly: true, orchestrator } as any);
    server = http.createServer(ctx.app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    base = `http://127.0.0.1:${(server.address() as any).port}/api`;

    const created = await api('POST', '/providers', {
      name: 'Mock Promotion LLM',
      provider: 'deepseek',
      baseUrl: `http://127.0.0.1:${mockPort}/v1`,
      apiKey: 'sk-mock-promotion-test',
      models: [{ id: 'mock-chat', name: 'Mock Chat' }],
      defaultModel: 'mock-chat',
    });
    expect(created.status).toBe(201);
    expect((await api('POST', `/providers/${created.data.provider.id}/activate`, { model: 'mock-chat' })).status).toBe(200);
    const ws = await api('POST', '/workspaces', { path: wsDir, name: '转任务提问回归工作区' });
    expect(ws.status).toBe(201);
    workspaceId = ws.data.workspace.id;
  });

  afterEach(async () => {
    scenario = null;
    askTurnMark = -1;
    invalidations.length = 0;
    if (activeSessionId) {
      const sid = activeSessionId;
      activeSessionId = '';
      try {
        if (runner.isSessionRunning(sid)) runner.stopSession(sid);
      } catch {
        /* ignore */
      }
      try {
        await waitFor(async () => !runner.isSessionRunning(sid), 10_000);
      } catch {
        /* ignore */
      }
      try {
        for (const q of store.listQuestions({ status: 'pending', sessionId: sid })) {
          store.answerQuestion(q.id, { status: 'cancelled', answeredAt: Date.now() });
        }
      } catch {
        /* ignore */
      }
    }
  });

  afterAll(async () => {
    try {
      await runner?.shutdown?.();
    } catch {
      /* ignore */
    }
    try {
      runner?.codeIndexService?.close?.();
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

  it('对话 run 内先 start_task 提升再 ask_user：提问 task_id 归任务、收件箱 waiting 可见、落库发出收件箱失效通知', async () => {
    scenario = 'promote-ask';
    const sid = await createChat('原始对话标题');
    activeSessionId = sid;
    const started = await runner.sendMessage(sid, '需求已确认，请把当前对话转成任务并问我一个问题');
    expect(started.runId).toBeTruthy();

    const question = await waitFor(async () => store.listQuestions({ status: 'pending', sessionId: sid })[0] ?? null);
    // 会话已被同一 run 内的 start_task 提升为 task，提问仍由同一 run 产生
    expect(store.getSessionRow(sid)?.kind).toBe('task');
    expect(store.getSessionRow(sid)?.title).toBe(TASK_TITLE);
    expect(question.sessionId).toBe(sid);
    expect(question.runId).toBe(started.runId);
    // 1) 提问归属任务：task_id = 会话/任务自身 id
    expect(question.taskId).toBe(sid);
    expect(question.title).toBe('采用哪个方案？');

    // 收件箱 waiting 分组可见，且 total 计入
    const view = buildInbox(store);
    const waiting = view.groups.find((g) => g.key === 'waiting')!;
    const item = waiting.items.find((i) => i.id === `question:${question.id}`);
    expect(item).toBeDefined();
    expect(item!.taskId).toBe(sid);
    expect(item!.taskTitle).toBe(TASK_TITLE);
    expect(item!.summary).toBe('总控在等你回答：采用哪个方案？');
    expect(item!.targetKind).toBeUndefined();
    expect(item!.sessionId).toBeUndefined();
    expect(waiting.count).toBeGreaterThanOrEqual(1);
    expect((view.items ?? []).some((i) => i.id === `question:${question.id}`)).toBe(true);
    expect(view.total).toBeGreaterThanOrEqual(1);
    expect(view.total).toBe(view.groups.reduce((n, g) => n + g.count, 0));

    // 4) ask_user 落库时发出覆盖收件箱的失效通知：entity='inbox'，或使收件箱订阅方刷新的任务失效（tasks + 任务 id）
    expect(askTurnMark).toBeGreaterThanOrEqual(0);
    const afterAsk = invalidations.slice(askTurnMark);
    expect(afterAsk.some((e) => e.entity === 'inbox' || (e.entity === 'tasks' && e.id === sid))).toBe(true);

    // 回答后本轮原地继续并收尾，收件箱条目消失
    const answered = await runner.answerQuestion(question.id, { selected: ['方案 A'] });
    expect(answered.status).toBe('answered');
    await waitFor(async () => !runner.isSessionRunning(sid));
    const after = buildInbox(store);
    expect(
      after.groups.find((g) => g.key === 'waiting')?.items.some((i) => i.id === `question:${question.id}`)
    ).toBe(false);
  });

  it('对话 run 内先 start_task 提升再触发需审批动作：pending 审批 task_id 归任务并进入收件箱待批准分组', async () => {
    scenario = 'promote-approval';
    const sid = await createChat('原始对话标题-b');
    activeSessionId = sid;
    const started = await runner.sendMessage(sid, '需求已确认，请把当前对话转成任务后查看 Node 版本');
    expect(started.runId).toBeTruthy();

    const approval = await waitFor(async () => store.listApprovals({ status: 'pending', sessionId: sid })[0] ?? null);
    expect(store.getSessionRow(sid)?.kind).toBe('task');
    // 2) 审批归属任务
    expect(approval.sessionId).toBe(sid);
    expect(approval.runId).toBe(started.runId);
    expect(approval.toolName).toBe('bash');
    expect(approval.taskId).toBe(sid);

    const view = buildInbox(store);
    const approvalGroup = view.groups.find((g) => g.key === 'approval')!;
    const item = approvalGroup.items.find((i) => i.id === `approval:${approval.id}`);
    expect(item).toBeDefined();
    expect(item!.taskId).toBe(sid);
    expect(item!.taskTitle).toBe(TASK_TITLE);

    // 拒绝审批让本 run 自然收尾
    const decided = await runner.decideApproval(approval.id, { decision: 'deny', note: '回归测试拒绝执行' });
    expect(decided.status).toBe('denied');
    await waitFor(async () => !runner.isSessionRunning(sid));
    expect(store.listApprovals({ status: 'pending', sessionId: sid })).toHaveLength(0);
  });
});

describe('buildInbox 对 taskId 为空的历史提问按会话种类回退归属', () => {
  let dir = '';
  let s: WebStore;

  function makeSession(id: string, kind: SessionRow['kind'], title: string): SessionRow {
    const at = Date.now();
    return {
      id,
      kind,
      title,
      description: '',
      workspaceId: 'ws-test',
      workspacePath: dir,
      agentId: 'builtin-assistant',
      agentName: '总控助手',
      agentIcon: 'assistant',
      agentColor: '#2c5f63',
      cwd: dir,
      isolation: false,
      gitMode: 'direct',
      branch: null,
      baseBranch: null,
      worktreeId: null,
      modelConfigId: null,
      modelId: null,
      taskStatus: kind === 'task' ? 'in_progress' : null,
      taskOrder: null,
      statusChangedAt: null,
      boardId: kind === 'task' ? 'board-default' : null,
      autoFlow: false,
      parentTaskId: null,
      planStepId: null,
      parentSessionId: null,
      budgetMaxCostUsd: 0,
      budgetMaxTokens: 0,
      budgetMaxWallMinutes: 0,
      archivedAt: null,
      createdAt: at,
      updatedAt: at,
      lastMessageAt: at,
    };
  }

  function insertRawQuestion(id: string, taskId: string | null, sessionId: string, title: string): void {
    s.insertQuestion({
      id,
      taskId,
      sessionId,
      runId: null,
      agentName: '总控',
      title,
      detail: '',
      options: [],
      allowMultiple: false,
      allowFreeText: true,
      status: 'pending',
      selected: [],
      answerText: '',
      createdAt: 10_000,
      answeredAt: null,
    });
  }

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'starup-inbox-dirty-q-'));
    s = new WebStore(path.join(dir, 'data'));
  });

  afterEach(() => {
    try {
      s.close();
    } catch {
      /* ignore */
    }
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  });

  it('3) task 类型会话上 task_id 为空的历史 pending 提问回退归到该任务，进入 waiting 分组并计入 total', () => {
    s.createTask(makeSession('task-dirty', 'task', '历史脏数据任务'), Date.now());
    insertRawQuestion('q-dirty', null, 'task-dirty', '历史遗留问题');

    const view = buildInbox(s);
    const waiting = view.groups.find((g) => g.key === 'waiting')!;
    expect(waiting.count).toBe(1);
    const item = waiting.items[0];
    expect(item.id).toBe('question:q-dirty');
    expect(item.group).toBe('waiting');
    expect(item.taskId).toBe('task-dirty');
    expect(item.taskTitle).toBe('历史脏数据任务');
    expect(item.summary).toBe('总控在等你回答：历史遗留问题');
    expect(item.targetKind).toBeUndefined();
    expect(item.sessionId).toBeUndefined();
    expect(view.total).toBe(1);
  });

  it('chat 类型会话上 task_id 为空的提问仍按对话提问展示（原有行为不变）', () => {
    s.insertSession(makeSession('chat-plain', 'chat', '普通对话'));
    insertRawQuestion('q-chat', null, 'chat-plain', '对话里的问题');

    const view = buildInbox(s);
    const waiting = view.groups.find((g) => g.key === 'waiting')!;
    expect(waiting.count).toBe(1);
    const item = waiting.items[0];
    expect(item.id).toBe('question:q-chat');
    expect(item.taskId).toBe('chat-plain');
    expect(item.targetKind).toBe('chat');
    expect(item.sessionId).toBe('chat-plain');
    expect(item.summary).toBe('AI 在等你回答：对话里的问题');
    expect(view.total).toBe(1);
  });
});
