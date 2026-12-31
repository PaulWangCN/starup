/**
 * 系统消息角色（role:'system'）回归测试：
 * - 用户原话（addInstruction）逐字落 role:'user'，不被系统文案包裹；
 * - start 等纯系统触发不写 role:'user' 消息，经 systemDirective + role:'system' 记录生效；
 * - 一次性迁移：旧版以系统模板前缀开头的 role:'user' 存量消息改为 role:'system'；
 * - context 展开 system 消息为 role:'system'，ACP 标签 type=system，且不误当成用户消息。
 */
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { WebStore } from '../store';
import { WebContextService, expandStoredMessages } from '../context';
import { WorkflowOrchestrator, type WorkflowRunnerLike } from '../orchestrator';
import { startWebServer, type RunningWebServer } from '../server';
import type { WorkflowHooks, WorkflowRunInfo, WorkflowTurnResult } from '../runner';
import type { SessionRow, UiMessage } from '../types';
import { COORDINATOR_AGENT_ID } from '../roles';

jest.setTimeout(60000);

const tmpRoot = fs.mkdtempSync(path.join(process.env.STARUP_TEST_TMP || os.tmpdir(), 'starup-system-role-'));
const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length) {
    try {
      cleanups.pop()!();
    } catch {
      /* ignore */
    }
  }
});

afterAll(() => {
  try {
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 120 });
  } catch {
    /* ignore */
  }
});

function makeDir(name: string): string {
  const dir = fs.mkdtempSync(path.join(tmpRoot, `${name}-`));
  cleanups.push(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 120 });
    } catch {
      /* ignore */
    }
  });
  return dir;
}

function makeStore(dir: string): WebStore {
  const store = new WebStore(path.join(dir, 'data'));
  cleanups.push(() => {
    try {
      store.close();
    } catch {
      /* ignore */
    }
  });
  return store;
}

function createTask(store: WebStore, id: string, cwd: string): SessionRow {
  const now = Date.now();
  const row: SessionRow = {
    id,
    kind: 'task',
    title: `系统消息角色测试 ${id}`,
    description: '系统消息角色测试',
    workspaceId: 'ws-test',
    workspacePath: cwd,
    agentId: COORDINATOR_AGENT_ID,
    agentName: '总控助手',
    agentIcon: 'assistant',
    agentColor: '#2c5f63',
    cwd,
    isolation: false,
    gitMode: 'direct',
    branch: null,
    baseBranch: null,
    worktreeId: null,
    modelConfigId: null,
    modelId: null,
    taskStatus: 'in_progress',
    taskOrder: null,
    statusChangedAt: null,
    boardId: 'board-default',
    autoFlow: false,
    parentTaskId: null,
    planStepId: null,
    parentSessionId: null,
    budgetMaxCostUsd: 0,
    budgetMaxTokens: 0,
    budgetMaxWallMinutes: 0,
    archivedAt: null,
    createdAt: now,
    updatedAt: now,
    lastMessageAt: now,
  };
  store.createTask(row, now);
  return row;
}

interface StubCall {
  sessionId: string;
  content: string | null;
  directive: string;
  record: string;
}

/** 极简伪 Runner：按真实契约落库消息，回合立即完成。 */
class StubRunner implements WorkflowRunnerLike {
  workflowHooks: WorkflowHooks | null = null;
  calls: StubCall[] = [];
  constructor(private readonly store: WebStore) {}

  async createWorkflowSession(): Promise<SessionRow> {
    throw new Error('本用例不创建子会话');
  }

  async runWorkflowTurn(
    sessionId: string,
    content: string | null,
    _wf: WorkflowRunInfo,
    opts: { attachmentIds?: string[]; systemDirective?: string; systemRecord?: string } = {}
  ): Promise<{ runId: string; result: Promise<WorkflowTurnResult>; message?: UiMessage; eventSeq: number }> {
    const text = typeof content === 'string' ? content.trim() : '';
    const directive = (opts.systemDirective ?? '').trim();
    const record = (opts.systemRecord ?? '').trim();
    this.calls.push({ sessionId, content, directive, record });
    const message = text
      ? this.store.addMessage(sessionId, { role: 'user', content: text })
      : record
        ? this.store.addMessage(sessionId, { role: 'system', content: record })
        : undefined;
    return {
      runId: `stub-${this.calls.length}`,
      result: Promise.resolve({ status: 'completed' } as WorkflowTurnResult),
      message,
      eventSeq: 0,
    };
  }

  stopSession(): { ok: true; stopping: boolean } {
    return { ok: true, stopping: false };
  }

  notify(): void {
    /* noop */
  }
}

async function tick(ms = 15): Promise<void> {
  await new Promise((r) => setTimeout(r, ms));
}

describe('用户原话保真与纯系统触发', () => {
  test('addInstruction 空闲时：用户原文逐字落 role:user，无前后缀；系统说明走 systemDirective', async () => {
    const dir = makeDir('instruction');
    const store = makeStore(dir);
    const taskId = 'task-instruction';
    createTask(store, taskId, dir);
    const runner = new StubRunner(store);
    const orch = new WorkflowOrchestrator(store, runner);

    const raw = '第一行要求：保留内部  空格\n第二行：不要改写标点！';
    orch.addInstruction(taskId, raw);
    await tick();

    expect(runner.calls).toHaveLength(1);
    expect(runner.calls[0].content).toBe(raw);
    // 系统说明只进 directive，不包裹用户原文
    expect(runner.calls[0].directive).toContain('补充了要求');
    expect(runner.calls[0].directive).not.toContain(raw);
    expect(runner.calls[0].record).toBe('');
    const msgs = store.listMessages(taskId);
    const userMsgs = msgs.filter((m) => m.role === 'user');
    expect(userMsgs).toHaveLength(1);
    expect(userMsgs[0].content).toBe(raw);
    expect(msgs.some((m) => m.role === 'system')).toBe(false);
  });

  test('start 不产生 role:user 消息：经 systemDirective 驱动，并落一条 role:system 记录', async () => {
    const dir = makeDir('start');
    const store = makeStore(dir);
    const taskId = 'task-start';
    createTask(store, taskId, dir);
    const runner = new StubRunner(store);
    const orch = new WorkflowOrchestrator(store, runner);

    orch.start(taskId);
    await tick();

    expect(runner.calls).toHaveLength(1);
    expect(runner.calls[0].content).toBeNull();
    expect(runner.calls[0].directive).toContain('开始任务');
    expect(runner.calls[0].record).toContain('开始任务');
    const msgs = store.listMessages(taskId);
    expect(msgs.filter((m) => m.role === 'user')).toHaveLength(0);
    expect(msgs.filter((m) => m.role === 'system')).toHaveLength(1);
    expect(msgs[0].content).toBe(runner.calls[0].record);
  });
});

describe('一次性迁移：旧前缀 user 消息转为 system', () => {
  test('幂等迁移把旧模板前缀的 role:user 存量消息改为 system，不改真实用户消息', () => {
    const dir = makeDir('migration');
    const store = makeStore(dir);
    const sessionId = 'task-legacy';
    createTask(store, sessionId, dir);
    const legacy = [
      '【开始任务】请现在开始推进这个任务…',
      '【继续任务】用户要求继续推进这个任务。',
      '【重试任务】用户要求重试推进这个任务。',
      '【继续修复】只读验证已连续 3 轮未通过…',
      '【打回重做】用户没有通过当前交付…',
      '【补充要求】用户在任务进行中补充了以下要求：\n加日志',
      '【验收后反馈】用户此前已经验收当前交付…',
      '【验收阶段反馈】用户在验收前查看了当前交付…',
      '【自动通知 · 合并冲突】交付时发生冲突…',
    ];
    for (const c of legacy) store.addMessage(sessionId, { role: 'user', content: c });
    const realUser = '这是我的原始补充要求，不能被吞掉';
    store.addMessage(sessionId, { role: 'user', content: realUser });
    store.addMessage(sessionId, { role: 'assistant', content: '收到' });

    // 模拟升级前的库：清掉迁移标记后重新打开 store 触发一次性迁移
    store.setSetting('migration_system_role_messages', null);
    store.close();
    const reopened = new WebStore(path.join(dir, 'data'));
    cleanups.push(() => {
      try {
        reopened.close();
      } catch {
        /* ignore */
      }
    });

    const msgs = reopened.listMessages(sessionId);
    for (let i = 0; i < legacy.length; i += 1) {
      expect(msgs[i].role).toBe('system');
      expect(msgs[i].content).toBe(legacy[i]);
    }
    const userMsg = msgs.find((m) => m.content === realUser);
    expect(userMsg?.role).toBe('user');
    expect(msgs[msgs.length - 1].role).toBe('assistant');
    expect(reopened.getSetting('migration_system_role_messages')).toBeTruthy();
  });
});

describe('context：system 消息原样展开且不误当用户消息', () => {
  test('expandStoredMessages 把 system 原样展开为 role:system（不带附件逻辑）', () => {
    const ts = 1000;
    const out = expandStoredMessages([
      { id: 'm1', role: 'system', content: '系统记录', createdAt: ts },
      { id: 'm2', role: 'user', content: '用户原话', createdAt: ts + 1 },
    ]);
    expect(out).toHaveLength(2);
    expect(out[0]).toMatchObject({ role: 'system', content: '系统记录' });
    expect(out[1]).toMatchObject({ role: 'user', content: '用户原话' });
  });

  test('build：system 消息带 ACP type=system 标签，不改变消息总数与用户消息语义', () => {
    const dir = makeDir('context');
    const store = makeStore(dir);
    const sessionId = 'task-context';
    createTask(store, sessionId, dir);
    const sys = store.addMessage(sessionId, { role: 'system', content: '系统记录说明' });
    const usr = store.addMessage(sessionId, { role: 'user', content: '真实用户消息' });

    const ctx = new WebContextService(store);
    const built = ctx.build(sessionId);
    expect(built.messages).toHaveLength(2);
    expect(built.messages[0].role).toBe('system');
    expect(String(built.messages[0].content)).toMatch(/^<acp [^>]*type="system">m\d+<\/acp>/);
    expect(built.messages[1].role).toBe('user');
    expect(String(built.messages[1].content)).toMatch(/<acp [^>]*type="user">/);
    expect(built.view.totalMessages).toBe(2);
    // ACP 引用：两条消息各一条引用，system 也有稳定引用编号
    const refs = ctx.acpService.view(sessionId);
    expect(refs.refCount).toBe(2);
    expect(store.listMessages(sessionId).map((m) => m.id)).toEqual([sys.id, usr.id]);
  });

  test('planAutoAcpRange：仅 system 消息的会话也能规划压缩区间（不再因缺用户消息直接返回 null）', () => {
    const dir = makeDir('acp-plan');
    const store = makeStore(dir);
    const sessionId = 'task-sys-only';
    createTask(store, sessionId, dir);
    for (let i = 0; i < 4; i += 1) {
      store.addMessage(sessionId, { role: 'system', content: `系统记录 ${i}：` + '上下文内容'.repeat(120) });
    }
    const ctx = new WebContextService(store);
    const plan = ctx.planAutoAcpRange(sessionId, { contextWindow: 4096, minKeepMessages: 1 });
    expect(plan).not.toBeNull();
    expect(plan!.refCount).toBeGreaterThanOrEqual(2);
    // 最新一条 system 指令必须保留在压缩区间之外
    const view = ctx.acpService.view(sessionId);
    expect(plan!.endRef).toBeLessThan(view.refCount);
  });
});

describe('executeRun 运行期临时注入为 role:system', () => {
  let mockServer: http.Server;
  let mockPort = 0;
  let replies: string[] = [];
  let received: any[] = [];
  const servers: RunningWebServer[] = [];

  function chunk(delta: any, finish: string | null = null): string {
    return `data: ${JSON.stringify({
      id: 'chatcmpl-mock',
      object: 'chat.completion.chunk',
      created: 1,
      model: 'mock-model',
      choices: [{ index: 0, delta, finish_reason: finish }],
      usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 },
    })}\n\n`;
  }
  function sse(delta: any, finish: string): string {
    return [chunk(delta, null), chunk({}, finish), 'data: [DONE]\n\n'].join('');
  }
  function reasoningOnly(text: string): string {
    return sse({ role: 'assistant', reasoning_content: text }, 'length');
  }
  function textReply(text: string): string {
    return sse({ role: 'assistant', content: text }, 'stop');
  }

  beforeAll(async () => {
    mockServer = http.createServer((req, res) => {
      const bufs: Buffer[] = [];
      req.on('data', (c) => bufs.push(Buffer.from(c)));
      req.on('end', () => {
        let body: any = {};
        try {
          body = JSON.parse(Buffer.concat(bufs).toString('utf8') || '{}');
        } catch {
          body = {};
        }
        received.push(body);
        res.statusCode = 200;
        res.setHeader('content-type', body.stream === true ? 'text/event-stream; charset=utf-8' : 'application/json; charset=utf-8');
        if (body.stream !== true) {
          res.end(
            JSON.stringify({
              id: 'mock-completion',
              object: 'chat.completion',
              choices: [{ index: 0, message: { role: 'assistant', content: '对话标题' }, finish_reason: 'stop' }],
              usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
            })
          );
          return;
        }
        res.end(replies.shift() ?? textReply('默认回复'));
      });
    });
    await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', () => resolve()));
    mockPort = (mockServer.address() as any).port;
  });

  afterAll(async () => {
    (mockServer as any).closeAllConnections?.();
    await new Promise<void>((resolve) => mockServer.close(() => resolve()));
  });

  afterEach(async () => {
    while (servers.length) {
      try {
        await servers.pop()!.close();
      } catch {
        /* ignore */
      }
    }
  });

  async function api(srv: RunningWebServer, method: string, urlPath: string, body?: any): Promise<any> {
    const res = await fetch(srv.url + urlPath, {
      method,
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return res.json();
  }

  test('自动续写提示以 role:system 注入模型上下文，不冒充用户消息、不落库', async () => {
    const dir = makeDir('runtime');
    const wsDir = path.join(dir, 'ws');
    fs.mkdirSync(wsDir, { recursive: true });
    const srv = await startWebServer({ port: 0, host: '127.0.0.1', dataDir: path.join(dir, 'data'), apiOnly: true });
    servers.push(srv);
    const ws = await api(srv, 'POST', '/api/workspaces', { path: wsDir });
    const provider = await api(srv, 'POST', '/api/providers', {
      name: '系统注入模拟供应商',
      provider: 'openai',
      baseUrl: `http://127.0.0.1:${mockPort}/v1`,
      apiKey: 'sk-mock-system-role',
      defaultModel: 'mock-model',
      models: [{ id: 'mock-model', source: 'manual' }],
      maxTokens: 512,
    });
    await api(srv, 'POST', `/api/providers/${provider.provider.id}/activate`, { model: 'mock-model' });
    const session = await api(srv, 'POST', '/api/sessions', {
      workspaceId: ws.workspace.id,
      agentId: 'builtin-assistant',
      title: '运行期注入测试',
      isolation: false,
    });
    const sessionId = session.session.id as string;

    replies = [reasoningOnly('先分析一下……'), textReply('这是最终答复。')];
    received = [];
    const sent = await api(srv, 'POST', `/api/sessions/${sessionId}/messages`, { content: '帮我回答' });
    expect(sent.ok).toBe(true);
    const deadline = Date.now() + 20000;
    let detail: any = null;
    while (Date.now() < deadline) {
      detail = await api(srv, 'GET', `/api/sessions/${sessionId}`);
      const assistants = (detail.messages || []).filter((m: any) => m.role === 'assistant');
      if (assistants.some((m: any) => m.content === '这是最终答复。')) break;
      await tick(50);
    }
    const streamReqs = received.filter((r) => r.stream === true);
    expect(streamReqs.length).toBeGreaterThanOrEqual(2);
    const second = streamReqs[1].messages as any[];
    const hint = second.find((m) => m.role === 'system' && String(m.content ?? '').includes('只输出了思考过程'));
    expect(hint).toBeTruthy();
    expect(second.some((m) => m.role === 'user' && String(m.content ?? '').includes('只输出了思考过程'))).toBe(false);
    // 运行期注入不落库：会话消息里没有续写提示
    const stored = srv.store.listMessages(sessionId);
    expect(stored.some((m) => String(m.content ?? '').includes('只输出了思考过程'))).toBe(false);
    const finalAssistant = stored.filter((m) => m.role === 'assistant').pop();
    expect(finalAssistant?.content).toBe('这是最终答复。');
  });
});
