/**
 * 总控直驱 + 子代理（worker）工作流的端到端测试：真实 WebRunner + WorkflowOrchestrator + SQLite，
 * 只把大模型替换成本地 OpenAI 兼容 SSE Mock，不访问外网。
 *
 * 新架构不再有固定计划步骤 / 计划审批 / 独立评审 / 自动返工 / 降级门禁：
 * - 内置总控独享 dispatch_worker / wait_worker / merge_worker / complete_task 等协作工具；
 * - worker 是独立会话，Git 仓库中拿到独立 worktree + 分支，完成后由总控合并回任务目录；
 * - 总控调用 complete_task 后任务进入待验收；用户验收只标记状态（不执行任何 git 写入），
 *   需要提交/合并/推送时再显式触发交付动作（POST /api/tasks/:id/deliver/:action）。
 */
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { WebStore } from '../store';
import { McpManager } from '../mcp';
import { WebRunner } from '../runner';
import { createWebApp } from '../app';

jest.setTimeout(120000);

let tmpBase = '';
let dataDir = '';
let store: WebStore;
let mcp: McpManager;
let runner: WebRunner;
let server: http.Server;
let mockServer: http.Server;
let base = '';
let providerId = '';
const requests: any[] = [];
let activeTaskId = '';
// 模拟 CI 全新 runner：没有全局 Git 身份（提交/合并必须由产品代码兜底身份，或用显式 -c 身份）。
const ORIGINAL_GIT_ENV: Record<string, string | undefined> = {};

type Scenario = 'worker-git' | 'worker-shared' | 'pause-resume' | 'rework' | 'budget' | 'cancel';
let scenario: Scenario = 'worker-git';

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** 在指定目录执行 git 并返回去掉首尾空白的 stdout（继承 beforeAll 里的空 git 配置环境）。 */
function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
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

async function waitFor<T>(fn: () => Promise<T | null | undefined | false>, timeoutMs = 30000, label = ''): Promise<T> {
  const started = Date.now();
  let last: any = null;
  while (Date.now() - started < timeoutMs) {
    last = await fn();
    if (last) return last as T;
    await sleep(80);
  }
  throw new Error(`waitFor 超时${label ? `（${label}）` : ''}，最后结果：${JSON.stringify(last)}`);
}

async function waitWorkflow(taskId: string, pred: (w: any) => boolean, timeoutMs = 30000, label = ''): Promise<any> {
  let last: any = null;
  try {
    return await waitFor(async () => {
      const res = await api('GET', `/tasks/${taskId}/workflow`);
      const w = res.data?.workflow;
      if (w) last = w;
      return w && pred(w) ? w : null;
    }, timeoutMs, label);
  } catch (e: any) {
    const events = store
      .listTaskEvents(taskId)
      .slice(-8)
      .map((ev: any) => `${ev.type}/${ev.status}:${ev.title}${ev.detail ? ` — ${String(ev.detail).slice(0, 160)}` : ''}`);
    const messages = store
      .listMessages(taskId)
      .slice(-6)
      .map((m: any) => `${m.role}:${String(m.content ?? '').slice(0, 200)}`);
    const lastReq: any = requests[requests.length - 1];
    const reqTrace = (lastReq?.messages || []).slice(-8).map((m: any) => ({
      role: m.role,
      keys: Object.keys(m),
      toolCalls: Array.isArray(m.toolCalls) ? m.toolCalls.map((x: any) => ({ n: x.name, a: String(x.arguments).slice(0, 80) })) : undefined,
      tool_calls: Array.isArray(m.tool_calls)
        ? m.tool_calls.map((x: any) => ({ fn: x.function?.name ?? x.name, a: String(x.function?.arguments ?? x.arguments).slice(0, 80) }))
        : undefined,
      content: String(m.content ?? '').slice(0, 180),
    }));
    throw new Error(
      `${e.message}; workflow=${JSON.stringify({
        plan: last?.plan && { status: last.plan.status, pauseKind: last.plan.pauseKind, error: last.plan.error, summary: last.plan.summary },
        phase: last?.phase,
        currentStage: last?.currentStage?.kind,
        running: last?.running,
        workers: last?.workers?.map((x: any) => ({ status: x.status, error: x.error, report: x.report })),
      })}; events=${JSON.stringify(events)}; messages=${JSON.stringify(messages)}; requestCount=${requests.length}; reqTrace=${JSON.stringify(reqTrace)}`
    );
  }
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

/** 当前这一轮（最后一条 user 消息之后）已经发生的工具调用；同时提取本轮系统指令（system prompt 的「本轮系统指令」块）。 */
function currentTurn(messages: any[]): { calls: Array<{ name: string; args: any }>; lastUser: string; directive: string } {
  const sysText = String(messages[0]?.content ?? '');
  const marker = '## 本轮系统指令';
  const directive = sysText.includes(marker) ? sysText.slice(sysText.indexOf(marker)) : '';
  let lastUserIdx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === 'user') {
      lastUserIdx = i;
      break;
    }
  }
  const lastUser = lastUserIdx >= 0 ? String(messages[lastUserIdx]?.content ?? '') : '';
  const calls: Array<{ name: string; args: any }> = [];
  for (let i = lastUserIdx + 1; i < messages.length; i++) {
    const m = messages[i];
    // 持久化/API 里的助手消息用 toolCalls，而模型请求体（OpenAI 协议）用 tool_calls + function 包装。
    const rawCalls = Array.isArray(m?.toolCalls)
      ? m.toolCalls
      : Array.isArray(m?.tool_calls)
      ? m.tool_calls
      : [];
    if (m?.role !== 'assistant' || rawCalls.length === 0) continue;
    for (const tc of rawCalls) {
      let args: any = {};
      try {
        args = JSON.parse(String(tc?.arguments ?? tc?.function?.arguments ?? '{}'));
      } catch {
        /* 保持空参数 */
      }
      calls.push({ name: String(tc?.name ?? tc?.function?.name ?? ''), args });
    }
  }
  return { calls, lastUser, directive };
}

function extractWorkerId(_messages: any[]): string {
  // 工具结果不落 messages 表；从编排器持久化的 worker 记录取当前任务已派发的子代理 id。
  const workers = store.listWorkers(activeTaskId);
  return workers.length ? workers[workers.length - 1].id : '';
}

function toolNames(payload: any): string[] {
  return (payload.tools || []).map((t: any) => String(t?.function?.name ?? '')).filter(Boolean);
}

function coordinatorTurn(
  turn: { calls: Array<{ name: string; args: any }>; lastUser: string; directive: string },
  messages: any[]
): { sse: string; delayMs: number } {
  const names = turn.calls.map((c) => c.name);
  if (scenario === 'worker-git') {
    // dispatch → wait → 先尝试 complete_task（应被「成果尚未合并」拦下）→ merge → submit_verification → complete_task → 最终文本
    if (names.length === 0) return { sse: toolResponse('dispatch_worker', { name: '实现子代理', role: '实现', task: '在任务工作目录创建 WORKER_DONE.md，内容为 done by worker。完成后汇报。' }), delayMs: 0 };
    if (names.length === 1) return { sse: toolResponse('wait_worker', { timeout_seconds: 20 }), delayMs: 0 };
    if (names.length === 2) return { sse: toolResponse('complete_task', { summary: '子代理已完成，准备提交验收' }), delayMs: 0 };
    if (names.length === 3) return { sse: toolResponse('merge_worker', { worker_id: extractWorkerId(messages) }), delayMs: 0 };
    if (names.length === 4) return { sse: toolResponse('submit_verification', {}), delayMs: 0 };
    if (names.length === 5) {
      return { sse: toolResponse('complete_task', { summary: '子代理已实现 WORKER_DONE.md，成果已合并回任务工作目录并核对内容。' }), delayMs: 0 };
    }
    return { sse: textResponse('任务完成：已派发子代理实现、合并成果并确认文件内容。'), delayMs: 0 };
  }
  if (scenario === 'worker-shared') {
    if (names.length === 0) return { sse: toolResponse('dispatch_worker', { name: '共享目录子代理', role: '实现', task: '在任务工作目录创建 SHARED_DONE.md，内容为 done shared。完成后汇报。' }), delayMs: 0 };
    if (names.length === 1) return { sse: toolResponse('wait_worker', { timeout_seconds: 20 }), delayMs: 0 };
    if (names.length === 2) return { sse: toolResponse('submit_verification', {}), delayMs: 0 };
    if (names.length === 3) return { sse: toolResponse('complete_task', { summary: '共享工作目录子代理已完成 SHARED_DONE.md，无需合并。' }), delayMs: 0 };
    return { sse: textResponse('任务完成：共享目录中的子代理成果已就绪。'), delayMs: 0 };
  }
  if (scenario === 'rework') {
    const verifyThenComplete = (summary: string, doneText: string) => {
      if (names.length === 0) return { sse: toolResponse('submit_verification', {}), delayMs: 0 };
      if (names.length === 1) return { sse: toolResponse('complete_task', { summary }), delayMs: 0 };
      return { sse: textResponse(doneText), delayMs: 0 };
    };
    if (turn.directive.includes('打回了当前交付') || turn.directive.includes('在验收前查看')) {
      return verifyThenComplete('已按打回意见补充边界检查并复验。', '已按打回意见完成修改与复验。');
    }
    // 按新提示词：总控不再用 submit_report 提前宣布完成；先 submit_verification 提交只读验证，complete_task 收口后由系统自动发出完成通知。
    return verifyThenComplete('初版工作总结已提交，等待验收。', '初版完成。');
  }
  if (scenario === 'pause-resume') {
    if (turn.directive.includes('继续推进这个任务')) {
      if (names.length === 0) return { sse: toolResponse('submit_verification', {}), delayMs: 0 };
      if (names.length === 1) return { sse: toolResponse('complete_task', { summary: '继续后完成剩余工作并核对结果。' }), delayMs: 0 };
      return { sse: textResponse('继续执行后已完成任务。'), delayMs: 0 };
    }
    // 首次运行故意延迟响应，留出暂停/取消窗口
    return { sse: textResponse('（延迟的总控回合，应在暂停/取消时被中止）'), delayMs: 2500 };
  }
  if (scenario === 'budget') {
    return { sse: textResponse('本轮仅返回文本，用于消耗预算额度。'), delayMs: 0 };
  }
  // cancel 场景由 pause-resume 分支覆盖；此处兜底
  return { sse: textResponse('（延迟的总控回合，应在取消时被中止）'), delayMs: 2500 };
}

function workerTurn(turn: { calls: Array<{ name: string; args: any }> }, messages: any[]): { sse: string; delayMs: number } {
  const names = turn.calls.map((c) => c.name);
  if (names.length === 0) {
    const file = scenario === 'worker-shared' ? 'SHARED_DONE.md' : 'WORKER_DONE.md';
    const content = scenario === 'worker-shared' ? 'done shared\n' : 'done by worker\n';
    return { sse: toolResponse('write', { file_path: file, content }), delayMs: 0 };
  }
  void messages;
  return { sse: textResponse('已完成文件写入并自行核对内容，汇报完毕。'), delayMs: 0 };
}

/** 只读验证子代理回合：提交结构化验证结论（record_verification）并通过门禁。 */
function reviewTurn(turn: { calls: Array<{ name: string; args: any }> }): { sse: string; delayMs: number } {
  const names = turn.calls.map((c) => c.name);
  if (!names.includes('record_verification')) {
    return {
      sse: toolResponse('record_verification', {
        passed: true,
        summary: '只读验证通过：改动与任务目标一致，验证命令通过。',
        findings: [],
        commands: [{ command: 'npm test', exitCode: 0, evidence: 'all tests passed' }],
      }),
      delayMs: 0,
    };
  }
  return { sse: textResponse('验证完成：结论已提交。'), delayMs: 0 };
}

function planMock(payload: any): { sse: string; delayMs: number } {
  const messages: any[] = Array.isArray(payload.messages) ? payload.messages : [];
  const turn = currentTurn(messages);
  if (toolNames(payload).includes('record_verification')) return reviewTurn(turn);
  if (toolNames(payload).includes('dispatch_worker')) return coordinatorTurn(turn, messages);
  return workerTurn(turn, messages);
}

beforeAll(async () => {
  const tmpRoot = process.env.STARUP_TEST_TMP || os.tmpdir();
  fs.mkdirSync(tmpRoot, { recursive: true });
  tmpBase = fs.mkdtempSync(path.join(tmpRoot, 'starup-workflow-'));
  dataDir = path.join(tmpBase, 'data');
  for (const key of ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM']) ORIGINAL_GIT_ENV[key] = process.env[key];
  const emptyGitConfig = path.join(tmpBase, 'empty-gitconfig');
  fs.writeFileSync(emptyGitConfig, '');
  process.env.GIT_CONFIG_GLOBAL = emptyGitConfig;
  process.env.GIT_CONFIG_NOSYSTEM = '1';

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
      requests.push(payload);
      if (payload.stream !== true) {
        // 记忆提炼等辅助调用不走流式：返回合法的 chat.completion JSON，避免测试产生无关的解析错误日志。
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'mock-completion',
            object: 'chat.completion',
            choices: [
              { index: 0, message: { role: 'assistant', content: '无新增长期记忆。' }, finish_reason: 'stop' },
            ],
            usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
          })
        );
        return;
      }
      const planned = planMock(payload);
      const send = () => {
        if (res.writableEnded || res.destroyed) return;
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
        res.end(planned.sse);
      };
      if (planned.delayMs > 0) setTimeout(send, planned.delayMs);
      else send();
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
    name: 'Mock DeepSeek',
    provider: 'deepseek',
    baseUrl: `http://127.0.0.1:${mockPort}/v1`,
    apiKey: 'sk-mock-workflow-test',
    models: [{ id: 'mock-chat', name: 'Mock Chat' }],
    defaultModel: 'mock-chat',
  });
  expect(created.status).toBe(201);
  providerId = created.data.provider.id;
  const activated = await api('POST', `/providers/${providerId}/activate`, { model: 'mock-chat' });
  expect(activated.status).toBe(200);
});

afterAll(async () => {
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
  for (const key of Object.keys(ORIGINAL_GIT_ENV)) {
    const value = ORIGINAL_GIT_ENV[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
});

async function createWorkspace(name: string, git: boolean): Promise<{ dir: string; id: string }> {
  const dir = fs.mkdtempSync(path.join(tmpBase, `${name}-`));
  if (git) {
    fs.writeFileSync(path.join(dir, 'README.md'), '# workflow test\n', 'utf8');
    execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['config', 'core.autocrlf', 'false'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['-c', 'user.name=StarUp', '-c', 'user.email=starup@local', 'commit', '-m', '初始提交'], {
      cwd: dir,
      stdio: 'ignore',
    });
  }
  const res = await api('POST', '/workspaces', { path: dir, name: `${name}-${Date.now()}` });
  expect(res.status).toBe(201);
  return { dir, id: res.data.workspace.id };
}

async function createTask(workspaceId: string, opts: Record<string, unknown>): Promise<string> {
  const res = await api('POST', '/tasks', {
    workspaceId,
    autoFlow: true,
    isolation: false,
    ...opts,
  });
  expect(res.status).toBe(201);
  activeTaskId = res.data.task.id;
  return activeTaskId;
}

test('看板只读总览、只读内置总控 Agent 与长期 Agent 写接口下线', async () => {
  const boardRes = await api('GET', '/boards');
  expect(boardRes.status).toBe(200);
  const boards = boardRes.data.boards;
  expect(boards.length).toBeGreaterThanOrEqual(1);
  const def = boards.find((b: any) => b.isDefault) ?? boards[0];
  expect(def.stages.map((s: any) => s.id)).toEqual(['in_progress', 'done', 'cancelled']);
  expect(def.stages.map((s: any) => s.kind)).toEqual(['execution', 'done', 'cancelled']);
  expect(def.coordinatorAgentId).toBe('builtin-assistant');
  // 约定大于配置：默认看板只保留总控，不再预置 QA 角色；子专家由主控在任务中按需派发/生成。
  expect(def.agentIds).toEqual(['builtin-assistant']);
  expect(def.autoFlow).toBe(true);
  expect(def.planApproval).toBe('auto');

  const agents = await api('GET', '/agents');
  expect(agents.status).toBe(200);
  const list = agents.data.agents;
  expect(list.map((a: any) => a.id)).toEqual(['builtin-assistant']);
  expect(list[0].origin).toBe('builtin');
  expect(list[0].builtin).toBe(true);

  // Agent 管理已删除：长期 Agent 写接口与只读模板路由全部下线（404），总控不可改名/停用/删除/重置
  expect((await api('POST', '/agents', { name: '测试助手' })).status).toBe(404);
  expect((await api('PUT', '/agents/builtin-assistant', { name: '总控改名' })).status).toBe(404);
  expect((await api('PATCH', '/agents/builtin-assistant', { enabled: false })).status).toBe(404);
  expect((await api('DELETE', '/agents/builtin-assistant')).status).toBe(404);
  expect((await api('POST', '/agents/builtin-assistant/reset')).status).toBe(404);
  expect((await api('GET', '/agent-templates')).status).toBe(404);

  // 看板配置已收口为只读总览：不允许从 HTTP 侧新建、改名或删除。
  expect((await api('POST', '/boards', { name: '测试看板' })).status).toBe(404);
  expect((await api('PUT', `/boards/${def.id}`, { name: '测试看板改名' })).status).toBe(404);
  expect((await api('PATCH', `/boards/${def.id}`, { autoFlow: false })).status).toBe(404);
  expect((await api('DELETE', `/boards/${def.id}`)).status).toBe(404);
  expect((await api('GET', `/boards/${def.id}`)).status).toBe(404);
});

test('总控派发隔离子代理：工人 worktree 写入 → 未合并拦下 complete_task → 合并成果 → 待验收 → 验收只标记状态（git 改动按需触发）', async () => {
  scenario = 'worker-git';
  const requestStart = requests.length;
  const ws = await createWorkspace('worker-git', true);
  const taskId = await createTask(ws.id, {
    title: '总控派发子代理并合并成果',
    description: '请派发一个子代理在任务工作目录创建 WORKER_DONE.md，等待它完成、合并成果并提交验收。',
  });

  const w = await waitWorkflow(
    taskId,
    (v) =>
      v.plan?.status === 'completed' &&
      v.phase === 'awaiting_acceptance' &&
      v.currentStage?.id === 'done' &&
      !v.running &&
      v.workers?.length === 1 &&
      v.workers[0].status === 'merged',
    40000,
    '等待总控完成 worker 流程'
  );
  expect(w.plan.acceptedAt).toBeNull();
  expect(w.plan.summary).toContain('WORKER_DONE.md');
  const worker = w.workers[0];
  expect(worker.name).toBe('实现子代理');
  expect(worker.branch).toBeTruthy();
  expect(worker.worktreePath).toBeTruthy();
  expect(worker.mergedAt).toBeGreaterThan(0);
  expect(worker.report).toContain('已完成文件写入');
  // 成果已真实合入任务工作目录
  expect(fs.readFileSync(path.join(ws.dir, 'WORKER_DONE.md'), 'utf8')).toBe('done by worker\n');

  const events = store.listTaskEvents(taskId);
  expect(events.some((e: any) => e.payload?.kind === 'worker_merged')).toBe(true);
  expect(events.some((e: any) => e.payload?.kind === 'worker_event' && e.payload?.workerStatus === 'reported')).toBe(true);

  // 第一次 complete_task 被「尚有成果未合并」拦下，总控收到错误并改为先 merge_worker。
  // 工具结果只进入模型上下文（不落 messages 表），所以从随后发往模型的请求里核对。
  const toolResults = requests
    .slice(requestStart)
    .flatMap((p: any) => (Array.isArray(p.messages) ? p.messages : []))
    .filter((m: any) => m.role === 'tool')
    .map((m: any) => String(m.content ?? ''));
  expect(toolResults.some((t: string) => t.includes('尚未合并'))).toBe(true);

  // 总控与 worker 的工具集分离：旧工作流工具不再暴露
  const batch = requests.slice(requestStart);
  const isCoordinator = (p: any) => toolNames(p).includes('dispatch_worker');
  const coord = batch.filter(isCoordinator);
  const workerReqs = batch.filter((p: any) => toolNames(p).includes('write') && !isCoordinator(p));
  expect(coord.length).toBeGreaterThan(0);
  expect(workerReqs.length).toBeGreaterThan(0);
  expect(toolNames(coord[0]).sort()).toEqual(
    expect.arrayContaining(['dispatch_worker', 'message_worker', 'wait_worker', 'list_workers', 'merge_worker', 'stop_worker', 'submit_report', 'complete_task'])
  );
  expect(toolNames(coord[0])).not.toContain('submit_plan');
  expect(toolNames(coord[0])).not.toContain('report_review');
  expect(toolNames(workerReqs[0])).not.toContain('dispatch_worker');
  expect(toolNames(workerReqs[0])).not.toContain('submit_plan');
  expect(toolNames(workerReqs[0])).not.toContain('complete_task');

  // 确认完成只标记状态：进入 done（已完成），不执行任何 git 写入、不写 task_deliveries
  const headBeforeAccept = git(ws.dir, ['rev-parse', 'HEAD']);
  const statusBeforeAccept = git(ws.dir, ['status', '--porcelain']);
  // 子代理成果已由 merge_worker 提交到任务分支（WORKER_DONE.md 在 HEAD 中），工作区干净
  expect(git(ws.dir, ['show', 'HEAD:WORKER_DONE.md'])).toBe('done by worker');
  expect(statusBeforeAccept).toBe('');
  const accepted = await api('POST', `/tasks/${taskId}/force-complete`);
  expect(accepted.status).toBe(200);
  expect(accepted.data.workflow.plan.acceptedAt).toBeGreaterThan(0);
  expect(accepted.data.workflow.phase).toBe('done');
  expect(accepted.data.workflow.delivery ?? null).toBeNull();
  expect(store.getTaskDelivery(taskId)).toBeNull();
  expect(git(ws.dir, ['rev-parse', 'HEAD'])).toBe(headBeforeAccept);
  expect(git(ws.dir, ['status', '--porcelain'])).toBe(statusBeforeAccept);
  const acceptedEvents = store.listTaskEvents(taskId).filter((e: any) => e.type === 'accepted');
  expect(acceptedEvents).toHaveLength(1);
  expect(acceptedEvents[0].title).toBe('已确认完成（强制收口）');
  expect(acceptedEvents[0].detail).toContain('不执行任何 git 操作，代码保留在任务分支/工作树');
  expect(acceptedEvents[0].detail).not.toContain('自动交付');
  // 成果事实包：代码仍在任务工作目录（当前分支），工作区干净，收口后没有任何交付记录
  const outcomeBefore = await api('GET', `/tasks/${taskId}/outcome`);
  expect(outcomeBefore.status).toBe(200);
  expect(outcomeBefore.data.outcome.acceptedAt).toBeGreaterThan(0);
  expect(outcomeBefore.data.outcome.delivery).toBeNull();
  expect(outcomeBefore.data.outcome.git).toMatchObject({ dirty: false, commitsAhead: 0, hasOrigin: false });
  expect(outcomeBefore.data.outcome.git.workDir).toBe(ws.dir);

  // 检查点仍在 Git 任务工作区生效：手动快照 → 回滚并自动备份 → 再还原，事件可追溯。
  const manual = await api('POST', `/tasks/${taskId}/checkpoints`, { label: '交付后手动快照' });
  expect(manual.status).toBe(201);
  const manualCp = manual.data.workflow.checkpoints.find((c: any) => c.label === '交付后手动快照');
  expect(manualCp).toBeTruthy();
  const rolled = await api('POST', `/tasks/${taskId}/checkpoints/${manualCp.id}/rollback`);
  expect(rolled.status).toBe(200);
  const backup = rolled.data.workflow.checkpoints.find((c: any) => c.kind === 'pre_rollback');
  expect(backup).toBeTruthy();
  const restore = await api('POST', `/tasks/${taskId}/checkpoints/${backup.id}/rollback`);
  expect(restore.status).toBe(200);
  const checkpointEvents = (await api('GET', `/tasks/${taskId}/events`)).data.events.map((e: any) => e.type);
  expect(checkpointEvents).toEqual(expect.arrayContaining(['checkpoint_created', 'checkpoint_restored']));

  // 需要交付时显式触发动作：写入新改动后 commit 提交当前分支改动（无需确认），不改变验收状态
  fs.writeFileSync(path.join(ws.dir, 'AFTER_ACCEPT.md'), 'after accept\n', 'utf8');
  const headBeforeDeliver = git(ws.dir, ['rev-parse', 'HEAD']);
  const committed = await api('POST', `/tasks/${taskId}/deliver/commit`, { commit_message: 'feat: 验收后按需提交' });
  expect(committed.status).toBe(200);
  expect(committed.data.delivery.status).toBe('done');
  expect(committed.data.delivery.action).toBe('commit');
  expect(committed.data.delivery.commit).not.toBe(headBeforeDeliver);
  expect(committed.data.delivery.commit).toBe(git(ws.dir, ['rev-parse', 'HEAD']));
  expect(git(ws.dir, ['log', '-1', '--format=%s'])).toBe('feat: 验收后按需提交');
  expect(git(ws.dir, ['status', '--porcelain'])).toBe('');
  expect(committed.data.outcome.git.dirty).toBe(false);
  expect(committed.data.outcome.delivery.action).toBe('commit');
  expect(git(ws.dir, ['show', 'HEAD:AFTER_ACCEPT.md'])).toBe('after accept');
});

test('非 Git 工作区回退共享目录：worker 直接写任务目录，branch 为空时无需合并即可完成', async () => {
  scenario = 'worker-shared';
  const ws = await createWorkspace('worker-shared', false);
  const taskId = await createTask(ws.id, {
    title: '共享目录子代理',
    description: '派发一个子代理创建 SHARED_DONE.md，等待完成并提交验收。',
  });

  const w = await waitWorkflow(
    taskId,
    (v) =>
      v.plan?.status === 'completed' &&
      v.phase === 'awaiting_acceptance' &&
      !v.running &&
      v.workers?.length === 1 &&
      v.workers[0].status === 'reported',
    40000,
    '等待共享目录 worker 完成'
  );
  const worker = w.workers[0];
  expect(worker.branch).toBeNull();
  expect(worker.worktreePath).toBeNull();
  expect(worker.cwd).toBe(ws.dir);
  expect(worker.report).toContain('已完成文件写入');
  expect(fs.readFileSync(path.join(ws.dir, 'SHARED_DONE.md'), 'utf8')).toBe('done shared\n');
  const events = store.listTaskEvents(taskId);
  expect(events.filter((e: any) => e.payload?.kind === 'worker_merged')).toHaveLength(0);
});

test('暂停与继续：运行中暂停会停止总控并保留 paused/manual，把后续指令发回总控后可直接完成任务', async () => {
  scenario = 'pause-resume';
  const ws = await createWorkspace('pause-resume', false);
  const requestStart = requests.length;
  const taskId = await createTask(ws.id, {
    title: '暂停后继续',
    description: '先延迟运行，验证暂停与继续。',
  });
  await waitFor(async () => requests.length > requestStart, 15000, '等待总控首次模型请求');

  const paused = await api('POST', `/tasks/${taskId}/workflow/pause`, { reason: '用户暂时离开' });
  expect(paused.status).toBe(200);
  expect(paused.data.workflow.plan?.status).toBe('paused');
  expect(paused.data.workflow.plan?.pauseKind).toBe('manual');
  expect(paused.data.workflow.plan?.pauseReason).toBeTruthy();
  const afterPause = await waitWorkflow(taskId, (v) => !v.running, 15000, '等待暂停收口');
  expect(afterPause.plan?.status).toBe('paused');
  expect(store.listTaskEvents(taskId).some((e: any) => e.type === 'paused')).toBe(true);

  const resumeStart = requests.length;
  const resumed = await api('POST', `/tasks/${taskId}/workflow/resume`);
  expect(resumed.status).toBe(200);
  const done = await waitWorkflow(
    taskId,
    (v) => v.plan?.status === 'completed' && v.phase === 'awaiting_acceptance' && !v.running,
    30000,
    '等待继续后的总控完成'
  );
  expect(done.plan.pauseKind).toBeNull();
  expect(done.plan.pauseReason).toBeNull();
  expect(done.plan.summary).toContain('继续后完成');
  const resumeReqs = requests.slice(resumeStart);
  // resume 为系统触发：指令经本轮系统提示词的「本轮系统指令」块下发，不再写 role:'user' 消息
  expect(
    resumeReqs.some((p: any) =>
      (p.messages || []).some((m: any) => m.role === 'system' && String(m.content ?? '').includes('用户要求继续推进这个任务'))
    )
  ).toBe(true);
});

test('打回重做：人工打回清空验收状态、计数递增，并把打回原因作为新指令交给总控再次完成', async () => {
  scenario = 'rework';
  const ws = await createWorkspace('rework', false);
  const taskId = await createTask(ws.id, { title: '打回重做', description: '先完成初版，再验证人工打回。' });
  await waitWorkflow(
    taskId,
    (v) => v.plan?.status === 'completed' && v.phase === 'awaiting_acceptance' && !v.running,
    30000,
    '等待初版完成'
  );
  expect(store.getTaskPlan(taskId)?.summary).toContain('初版');
  const inboxReports = (view: any) =>
    (view?.groups || [])
      .flatMap((g: any) => g.items || [])
      .filter((it: any) => it.group === 'report' && it.taskId === taskId);
  const inboxAfterComplete = inboxReports((await api('GET', '/inbox')).data);
  // 完成通知由系统在只读验证通过、进入待验收后自动插入（固定标题便于识别）
  expect(inboxAfterComplete).toHaveLength(1);
  expect(inboxAfterComplete[0].summary).toBe('任务完成，等你验收');
  expect(inboxAfterComplete[0].detail).toContain('初版工作总结已提交，等待验收。');

  const reworkStart = requests.length;
  const reworked = await api('POST', `/tasks/${taskId}/workflow/rework`, { reason: '补充边界检查并复验' });
  expect(reworked.status).toBe(200);
  expect(reworked.data.workflow.plan?.reworkCount).toBe(1);
  expect(reworked.data.workflow.plan?.acceptedAt).toBeNull();
  expect(reworked.data.workflow.plan?.status).toBe('executing');
  // 打回即视为用户已处理上一条总控汇报：汇报标记已读、收件箱消项
  expect(store.listReports(taskId)[0].readAt).toBeTruthy();
  expect(inboxReports((await api('GET', '/inbox')).data)).toHaveLength(0);

  const done = await waitWorkflow(
    taskId,
    (v) =>
      v.plan?.status === 'completed' &&
      v.phase === 'awaiting_acceptance' &&
      !v.running &&
      v.plan?.reworkCount === 1 &&
      String(v.plan?.summary ?? '').includes('打回意见'),
    30000,
    '等待打回后的总控完成'
  );
  expect(done.plan.summary).toContain('已按打回意见');
  // 打回后重新完成：系统再发一条未读的待验收通知（旧汇报保持已读）
  const reportsAfterRework = store.listReports(taskId);
  expect(reportsAfterRework).toHaveLength(2);
  expect(reportsAfterRework[0].title).toBe('任务完成，等你验收');
  expect(reportsAfterRework[0].readAt).toBeNull();
  expect(reportsAfterRework[0].summary).toContain('已按打回意见');
  expect(reportsAfterRework[1].readAt).toBeTruthy();
  const inboxAfterRework = inboxReports((await api('GET', '/inbox')).data);
  expect(inboxAfterRework).toHaveLength(1);
  expect(inboxAfterRework[0].summary).toBe('任务完成，等你验收');
  const reworkReqs = requests.slice(reworkStart);
  expect(
    reworkReqs.some((p: any) => {
      const msgs = p.messages || [];
      // 用户原话逐字落 role:'user'；打回说明经本轮系统提示词下发
      const strip = (c: unknown) => String(c ?? '').replace(/^<acp[^>]*>m\d+<\/acp>\n/, '');
      return (
        msgs.some((m: any) => m.role === 'user' && strip(m.content) === '补充边界检查并复验') &&
        msgs.some((m: any) => m.role === 'system' && String(m.content ?? '').includes('打回了当前交付'))
      );
    })
  ).toBe(true);
});

test('待验收阶段在概览对话发消息：任务切回执行中、收件箱汇报消失，总控按反馈继续并重新提交验收', async () => {
  scenario = 'rework';
  const ws = await createWorkspace('awaiting-chat', false);
  const taskId = await createTask(ws.id, {
    title: '待验收对话反馈',
    description: '初版完成后在概览对话里提出修改，任务应回到执行中并重新提交验收。',
  });
  await waitWorkflow(
    taskId,
    (v) => v.plan?.status === 'completed' && v.phase === 'awaiting_acceptance' && !v.running,
    30000,
    '等待初版完成'
  );
  const inboxReports = (view: any) =>
    (view?.groups || [])
      .flatMap((g: any) => g.items || [])
      .filter((it: any) => it.group === 'report' && it.taskId === taskId);
  expect(inboxReports((await api('GET', '/inbox')).data)).toHaveLength(1);

  const sendStart = requests.length;
  const sent = await api('POST', `/sessions/${taskId}/messages`, { content: '请把语气改得更简洁一点' });
  expect(sent.status).toBe(202);
  // 发送反馈后任务立即离开待验收：回到执行中并清空待验收状态
  const afterSend = await api('GET', `/tasks/${taskId}/workflow`);
  expect(afterSend.data.workflow.phase).toBe('developing');
  expect(afterSend.data.workflow.plan.status).toBe('executing');
  expect(afterSend.data.workflow.plan.acceptedAt).toBeNull();
  expect(afterSend.data.workflow.currentStage?.kind).toBe('execution');
  expect(afterSend.data.workflow.plan.reworkCount).toBe(1);
  // 用户在对话里回应后，上一条待验收的汇报标记已读并从收件箱消失
  expect(store.listReports(taskId)[0].readAt).toBeTruthy();
  expect(inboxReports((await api('GET', '/inbox')).data)).toHaveLength(0);

  const done = await waitWorkflow(
    taskId,
    (v) =>
      v.plan?.status === 'completed' &&
      v.phase === 'awaiting_acceptance' &&
      !v.running &&
      v.plan?.reworkCount === 1,
    30000,
    '等待验收阶段反馈后的总控完成'
  );
  expect(done.plan.summary).toContain('已按打回意见');
  const feedbackReqs = requests.slice(sendStart);
  expect(
    feedbackReqs.some((p: any) => {
      const msgs = p.messages || [];
      const strip = (c: unknown) => String(c ?? '').replace(/^<acp[^>]*>m\d+<\/acp>\n/, '');
      return (
        msgs.some((m: any) => m.role === 'user' && strip(m.content) === '请把语气改得更简洁一点') &&
        msgs.some((m: any) => m.role === 'system' && String(m.content ?? '').includes('在验收前查看'))
      );
    })
  ).toBe(true);
});

test('取消任务：停止运行中的总控并移动取消阶段，已取消任务不能再次启动', async () => {
  scenario = 'cancel';
  const ws = await createWorkspace('cancel', false);
  const requestStart = requests.length;
  const taskId = await createTask(ws.id, { title: '取消运行中任务', description: '运行中取消。' });
  await waitFor(async () => requests.length > requestStart, 15000, '等待总控首次模型请求');

  const canceled = await api('POST', `/tasks/${taskId}/workflow/cancel`);
  expect(canceled.status).toBe(200);
  expect(canceled.data.workflow.plan?.status).toBe('cancelled');
  expect(canceled.data.workflow.currentStage?.kind).toBe('cancelled');
  const wfc = await waitWorkflow(taskId, (v) => v.currentStage?.kind === 'cancelled' && !v.running, 15000, '等待取消收口');
  expect(wfc.canCancel).toBe(false);
  expect(wfc.canStart).toBe(false);
  expect(store.listTaskEvents(taskId).some((e: any) => e.type === 'cancelled')).toBe(true);
  const detail = await api('GET', `/sessions/${taskId}`);
  expect(detail.data.session.task.status).toBe('cancelled');
  const again = await api('POST', `/tasks/${taskId}/workflow/start`);
  expect(again.status).toBe(400);
});

test('预算护栏：Token 超限后预算视图标红，继续推进在模型调用前被拦截，不再消耗请求', async () => {
  scenario = 'budget';
  const ws = await createWorkspace('budget', false);
  const taskId = await createTask(ws.id, {
    title: '预算拦截',
    description: '第一轮返回文本消耗预算，第二轮应被预算拦截。',
    budgetMaxTokens: 10,
  });
  const firstRun = await waitWorkflow(
    taskId,
    (v) => !v.running && !!v.budget?.exceeded && (v.budget?.spentTokens ?? 0) >= 15,
    30000,
    '等待首轮消耗并触发预算'
  );
  expect(firstRun.budget.exceeded).toBe(true);
  expect(firstRun.budget.reasons.length).toBeGreaterThan(0);
  expect(firstRun.plan?.status).toBe('executing');

  const requestCountBefore = requests.length;
  const errorsBefore = store.listMessages(taskId).filter((m: any) => m.role === 'error').length;
  const resumed = await api('POST', `/tasks/${taskId}/workflow/resume`);
  expect(resumed.status).toBe(200);
  await waitFor(
    async () => {
      const msgs = store.listMessages(taskId);
      const errors = msgs.filter((m: any) => m.role === 'error');
      return errors.length > errorsBefore && errors.some((m: any) => String(m.content ?? '').includes('任务预算已触发'));
    },
    20000,
    '等待预算拦截错误写入会话'
  );
  const settled = await waitWorkflow(taskId, (v) => !v.running, 15000, '等待被拦截的总控回合收口');
  expect(settled.budget.exceeded).toBe(true);
  // 预算拦截发生在真正调用模型之前：不会产生新的模型请求
  expect(requests.length).toBe(requestCountBefore);
});

test('辅助模型设置：可绑定独立模型、缺省回退全局默认、未知配置被拒绝', async () => {
  // 创建第二个模型配置作为辅助模型
  const created = await api('POST', '/providers', {
    name: 'Mock Utility',
    provider: 'deepseek',
    baseUrl: 'http://127.0.0.1:9/v1',
    apiKey: '',
    requiresApiKey: false,
    models: [{ id: 'mock-utility', name: 'Mock Utility' }],
    defaultModel: 'mock-utility',
  });
  expect(created.status).toBe(201);
  const utilityProviderId = created.data.provider.id;

  // 默认：未绑定辅助模型，解析为全局默认
  const before = await api('GET', '/settings');
  expect(before.status).toBe(200);
  expect(before.data.utilityModelConfigId).toBe('');
  expect(before.data.utilityModelResolved?.configId).toBe(providerId);
  expect(before.data.utilityModelResolved?.source).toBe('default');

  // 绑定后立即解析为独立辅助模型
  const bound = await api('PUT', '/settings', {
    utilityModelConfigId: utilityProviderId,
    utilityModelId: 'mock-utility',
  });
  expect(bound.status).toBe(200);
  expect(bound.data.utilityModelConfigId).toBe(utilityProviderId);
  expect(bound.data.utilityModelId).toBe('mock-utility');
  expect(bound.data.utilityModelResolved).toEqual({
    configId: utilityProviderId,
    model: 'mock-utility',
    source: 'utility',
  });
  const persisted = await api('GET', '/settings');
  expect(persisted.data.utilityModelResolved.source).toBe('utility');

  // 仅传一半或未知配置：一半视为清空回退；未知配置 400 且不破坏已有绑定
  const half = await api('PUT', '/settings', { utilityModelConfigId: providerId, utilityModelId: '' });
  expect(half.status).toBe(200);
  expect(half.data.utilityModelConfigId).toBe('');
  expect(half.data.utilityModelResolved.source).toBe('default');

  const unknown = await api('PUT', '/settings', {
    utilityModelConfigId: 'ghost-provider',
    utilityModelId: 'ghost-model',
  });
  expect(unknown.status).toBe(400);
  const afterUnknown = await api('GET', '/settings');
  expect(afterUnknown.data.utilityModelConfigId).toBe('');
  const unknownModel = await api('PUT', '/settings', {
    utilityModelConfigId: utilityProviderId,
    utilityModelId: 'ghost-model',
  });
  expect(unknownModel.status).toBe(400);
  expect(String(unknownModel.data.error || unknownModel.data.message)).toContain('辅助模型不在所选配置');
  const afterUnknownModel = await api('GET', '/settings');
  expect(afterUnknownModel.data.utilityModelConfigId).toBe('');

  // 无 Key 也可先保存绑定（与原模型配置约定一致）
  const rebound = await api('PUT', '/settings', {
    utilityModelConfigId: utilityProviderId,
    utilityModelId: 'mock-utility',
  });
  expect(rebound.status).toBe(200);
  const cleared = await api('PUT', '/settings', { utilityModelConfigId: '', utilityModelId: '' });
  expect(cleared.status).toBe(200);
  expect(cleared.data.utilityModelResolved.source).toBe('default');
});

test('子代理模型设置：可绑定独立模型、缺省无解析、未知配置/模型被拒绝、仅传一半清空', async () => {
  // 创建第二个模型配置作为子代理模型
  const created = await api('POST', '/providers', {
    name: 'Mock Subagent',
    provider: 'deepseek',
    baseUrl: 'http://127.0.0.1:9/v1',
    apiKey: '',
    requiresApiKey: false,
    models: [{ id: 'mock-subagent', name: 'Mock Subagent' }],
    defaultModel: 'mock-subagent',
  });
  expect(created.status).toBe(201);
  const subagentProviderId = created.data.provider.id;

  // 默认：未绑定子代理模型，解析为 null
  const before = await api('GET', '/settings');
  expect(before.status).toBe(200);
  expect(before.data.subagentModelConfigId).toBe('');
  expect(before.data.subagentModelId).toBe('');
  expect(before.data.subagentModelResolved).toBeNull();

  // 绑定后立即解析为独立子代理模型，并持久化
  const bound = await api('PUT', '/settings', {
    subagentModelConfigId: subagentProviderId,
    subagentModelId: 'mock-subagent',
  });
  expect(bound.status).toBe(200);
  expect(bound.data.subagentModelConfigId).toBe(subagentProviderId);
  expect(bound.data.subagentModelId).toBe('mock-subagent');
  expect(bound.data.subagentModelResolved).toEqual({
    configId: subagentProviderId,
    model: 'mock-subagent',
    source: 'subagent',
  });
  const persisted = await api('GET', '/settings');
  expect(persisted.data.subagentModelConfigId).toBe(subagentProviderId);
  expect(persisted.data.subagentModelId).toBe('mock-subagent');
  expect(persisted.data.subagentModelResolved.source).toBe('subagent');

  // 未知配置 400，已有绑定不被破坏
  const unknown = await api('PUT', '/settings', {
    subagentModelConfigId: 'ghost-provider',
    subagentModelId: 'ghost-model',
  });
  expect(unknown.status).toBe(400);
  expect(String(unknown.data.error || unknown.data.message)).toContain('子代理模型配置不存在');
  const afterUnknown = await api('GET', '/settings');
  expect(afterUnknown.data.subagentModelConfigId).toBe(subagentProviderId);

  // 未知模型 400，已有绑定不被破坏
  const unknownModel = await api('PUT', '/settings', {
    subagentModelConfigId: subagentProviderId,
    subagentModelId: 'ghost-model',
  });
  expect(unknownModel.status).toBe(400);
  expect(String(unknownModel.data.error || unknownModel.data.message)).toContain('子代理模型不在所选配置');
  const afterUnknownModel = await api('GET', '/settings');
  expect(afterUnknownModel.data.subagentModelConfigId).toBe(subagentProviderId);

  // 仅传一半视为清空
  const half = await api('PUT', '/settings', { subagentModelConfigId: subagentProviderId, subagentModelId: '' });
  expect(half.status).toBe(200);
  expect(half.data.subagentModelConfigId).toBe('');
  expect(half.data.subagentModelId).toBe('');
  expect(half.data.subagentModelResolved).toBeNull();

  // 重新绑定后显式清空
  const rebound = await api('PUT', '/settings', {
    subagentModelConfigId: subagentProviderId,
    subagentModelId: 'mock-subagent',
  });
  expect(rebound.status).toBe(200);
  const cleared = await api('PUT', '/settings', { subagentModelConfigId: '', subagentModelId: '' });
  expect(cleared.status).toBe(200);
  expect(cleared.data.subagentModelConfigId).toBe('');
  expect(cleared.data.subagentModelId).toBe('');
  expect(cleared.data.subagentModelResolved).toBeNull();
});

test('无效配置不产生脏任务：未知工作区、空标题；传入的旧 Agent 字段被按总控处理而非报错', async () => {
  const wsList = await api('GET', '/workspaces');
  const ws = wsList.data.workspaces[0];
  const badBoard = await api('POST', '/tasks', { title: '坏看板', workspaceId: 'nope', boardId: 'nope' });
  expect(badBoard.status).toBe(400);
  const badWorkspace = await api('POST', '/tasks', { title: '坏工作区', workspaceId: 'nope' });
  expect(badWorkspace.status).toBe(400);

  const noTitle = await api('POST', '/tasks', { title: '   ', agentId: 'builtin-assistant', workspaceId: ws.id });
  expect(noTitle.status).toBe(400);

  // 新建任务固定由内置总控承担：历史 agentId 不再作为校验门槛，也不会创建脏任务。
});

test('git 交付习惯与按需交付路由：GET/PUT git-habit、GET outcome、POST deliver/:action 的确认门禁与 409/400/404', async () => {
  scenario = 'worker-shared';
  const ws = await createWorkspace('git-habit-routes', true);

  // 默认无约定：来源 none、均未授权
  const h0 = await api('GET', `/workspaces/${ws.id}/git-habit`);
  expect(h0.status).toBe(200);
  expect(h0.data.habit).toEqual({ source: 'none', text: '', allowsMerge: false, allowsPush: false, requiresPush: false });

  // 工作区根 AGENTS.md 的 git 小节自动成为约定
  fs.writeFileSync(path.join(ws.dir, 'AGENTS.md'), '# 约定\n\n## 提交与合并\n- 可以合并到基线\n- 不要推送\n', 'utf8');
  const h1 = await api('GET', `/workspaces/${ws.id}/git-habit`);
  expect(h1.status).toBe(200);
  expect(h1.data.habit).toMatchObject({ source: 'agents_md', allowsMerge: true, allowsPush: false });
  expect(h1.data.habit.text).toContain('可以合并到基线');

  // 工作区设置覆盖 AGENTS.md；非字符串 text → 400
  expect((await api('PUT', `/workspaces/${ws.id}/git-habit`, { text: 123 })).status).toBe(400);
  expect((await api('PUT', `/workspaces/ghost/git-habit`, { text: '可以合并' })).status).toBe(404);
  const put = await api('PUT', `/workspaces/${ws.id}/git-habit`, { text: '可以合并，可以推送到 origin' });
  expect(put.status).toBe(200);
  expect(put.data.habit).toMatchObject({
    source: 'workspace',
    text: '可以合并，可以推送到 origin',
    allowsMerge: true,
    allowsPush: true,
  });
  const h2 = await api('GET', `/workspaces/${ws.id}/git-habit`);
  expect(h2.data.habit).toMatchObject({ source: 'workspace', allowsMerge: true, allowsPush: true });

  // 成果事实包：新建任务可读，默认干净、无交付记录
  // 不带 description 且 autoFlow:false：避免触发对话消息/自动流程，路由用例只验证 HTTP 契约
  const created = await api('POST', '/tasks', {
    title: '按需交付路由',
    workspaceId: ws.id,
    agentId: 'builtin-assistant',
    isolation: false,
    autoFlow: false,
  });
  expect(created.status).toBe(201);
  const taskId = created.data.task.id as string;
  const out0 = await api('GET', `/tasks/${taskId}/outcome`);
  expect(out0.status).toBe(200);
  expect(out0.data.outcome.taskId).toBe(taskId);
  expect(out0.data.outcome.acceptedAt).toBeNull();
  expect(out0.data.outcome.delivery).toBeNull();
  expect(out0.data.outcome.habit).toMatchObject({ source: 'workspace', allowsPush: true });
  // AGENTS.md 刚写入、尚未提交 → 工作区 dirty；改动统计只算已跟踪文件差异（无已跟踪改动）
  expect(out0.data.outcome.git).toMatchObject({ dirty: true, commitsAhead: 0, hasOrigin: false, filesChanged: 0 });
  expect((await api('GET', '/tasks/ghost-task/outcome')).status).toBe(404);

  // 不支持的动作 → 400；不存在的任务 → 404
  expect((await api('POST', `/tasks/${taskId}/deliver/bogus`, {})).status).toBe(400);
  expect((await api('POST', '/tasks/ghost-task/deliver/commit', {})).status).toBe(404);

  // commit 无需确认：提交工作区改动并返回最新交付状态与成果事实包
  fs.writeFileSync(path.join(ws.dir, 'route.txt'), 'route change\n', 'utf8');
  const committed = await api('POST', `/tasks/${taskId}/deliver/commit`, { commit_message: 'feat: 路由提交' });
  expect(committed.status).toBe(200);
  expect(committed.data.delivery).toMatchObject({ status: 'done', action: 'commit' });
  expect(committed.data.delivery.commit).toBe(git(ws.dir, ['rev-parse', 'HEAD']));
  expect(git(ws.dir, ['log', '-1', '--format=%s'])).toBe('feat: 路由提交');
  expect(git(ws.dir, ['status', '--porcelain'])).toBe('');
  expect(committed.data.outcome.git.dirty).toBe(false);
  expect(committed.data.outcome.delivery.action).toBe('commit');

  // 已授权的工作区：merge 无需 confirmed 直接成功（direct 模式记录当前分支）
  const merged = await api('POST', `/tasks/${taskId}/deliver/merge`, {});
  expect(merged.status).toBe(200);
  expect(merged.data.delivery).toMatchObject({ status: 'done', action: 'merge' });
  expect(merged.data.delivery.mergedAt).toBeGreaterThan(0);

  // 无 origin 时 push 无法启动 → 409 且说明原因
  const noOriginPush = await api('POST', `/tasks/${taskId}/deliver/push`, { confirmed: true });
  expect(noOriginPush.status).toBe(409);
  expect(String(noOriginPush.data.error || '')).toContain('origin');

  // 未约定 git 习惯的工作区：merge / push 未带 confirmed → 409（needsConfirmation 原因），不带任何 git 写入
  const plain = await createWorkspace('git-deliver-plain', true);
  const plainTask = await api('POST', '/tasks', {
    title: '未约定习惯的交付',
    workspaceId: plain.id,
    agentId: 'builtin-assistant',
    isolation: false,
    autoFlow: false,
  });
  expect(plainTask.status).toBe(201);
  const plainId = plainTask.data.task.id as string;
  fs.writeFileSync(path.join(plain.dir, 'plain.txt'), 'plain change\n', 'utf8');
  const plainHead = git(plain.dir, ['rev-parse', 'HEAD']);
  const refusedMerge = await api('POST', `/tasks/${plainId}/deliver/merge`, {});
  expect(refusedMerge.status).toBe(409);
  expect(String(refusedMerge.data.error || '')).toContain('未约定 git 交付习惯');
  expect(String(refusedMerge.data.error || '')).toContain('confirmed');
  expect(store.getTaskDelivery(plainId)).toBeNull();
  expect(git(plain.dir, ['rev-parse', 'HEAD'])).toBe(plainHead);
  const refusedPush = await api('POST', `/tasks/${plainId}/deliver/push`, {});
  expect(refusedPush.status).toBe(409);
  expect(String(refusedPush.data.error || '')).toContain('工作区未约定 git 交付习惯');
  expect(store.getTaskDelivery(plainId)).toBeNull();

  // 带 confirmed 的 merge 成功：先自动提交脏改动再记录合并（本地，不推送）
  const confirmedMerge = await api('POST', `/tasks/${plainId}/deliver/merge`, { confirmed: true });
  expect(confirmedMerge.status).toBe(200);
  expect(confirmedMerge.data.delivery).toMatchObject({ status: 'done', action: 'merge' });
  expect(git(plain.dir, ['show', `HEAD:plain.txt`])).toBe('plain change');
});
