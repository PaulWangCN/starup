/**
 * 只读子代理委派（delegate_task）测试：真实 WebRunner + WorkflowOrchestrator + SQLite + 本地 OpenAI 兼容 SSE Mock。
 * 覆盖：策略/白名单、工作流 step/review 暴露范围、子会话隔离与动态专家物化、子会话模型用量归因、超时与错误降级。
 */
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { WebStore } from '../store';
import { McpManager } from '../mcp';
import { WebRunner, DELEGATION_LIMITS } from '../runner';
import { createWebApp } from '../app';
import { assessToolCall, AUTO_TOOLS } from '../policy';
import { DELEGATE_READONLY_TOOL_NAMES, DELEGATE_TASK_TOOL_DEF, isBuiltinToolName } from '../tools';

jest.setTimeout(90000);

// 只读白名单（canonical 名）；旧名 read_file/grep_search 经 canonicalToolName 归一后同样命中
const WHITELIST = ['read', 'glob', 'grep', 'list_dir', 'code_search', 'code_references', 'code_context', 'code_diagnostics', 'code_impact', 'load_skill', 'memory_search', 'fetch_url', 'web_search', 'web_fetch'];
const NEVER_FOR_CHILD = [
  'delegate_task',
  'write',
  'edit',
  'bash',
  'write_file',
  'edit_file',
  'exec_command',
  'memory_save',
  'save_artifact',
  'save_browser_evidence',
  'submit_plan',
  'report_review',
  'start_task',
  'submit_step',
  'submit_review',
];

let tmpBase = '';
let workspaceDir = '';
let store: WebStore;
let mcp: McpManager;
let runner: WebRunner;
let server: http.Server;
let mockServer: http.Server;
let base = '';
let providerId = '';

type Scenario = 'delegate' | 'timeout' | 'chat-delegate' | 'legacy-agent' | 'task-reuse';
let scenario: Scenario = 'delegate';
const calls: any[] = [];
const delegateResults: string[] = [];
const childForbiddenRejections: string[] = [];
const DELEGATION_EXPERT_PROMPT = '你是只读调研子代理：只读阅读 README.md 并给出带证据的结论，不修改任何文件，不执行命令，结论需注明依据行号。';
const CHAT_EXPERT_PROMPT = '你是代码考古专家：只读核对仓库文档与实现，用证据回答，不修改任何文件，不执行命令。';
const TASK_EXPERT_PROMPT = '你是任务代码考古专家：只读核对仓库文档与实现，用证据回答，不修改任何文件，不执行命令。';
const TASK_EXPERT_PROMPT_B = '你是任务文档核对专家：只读核对 README.md 与仓库约定，按证据列出结论，不修改任何文件。';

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

function sseResponse(chunks: any[]) {
  return chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n';
}

function toolResponse(name: string, args: Record<string, unknown>) {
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

function textResponse(text: string) {
  return sseResponse([
    { choices: [{ delta: { content: text }, finish_reason: null }] },
    { choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } },
  ]);
}

function isChildPayload(payload: any): boolean {
  const sys = payload?.messages?.[0]?.content;
  return typeof sys === 'string' && sys.includes('通过 delegate_task 委派的只读子代理');
}

function toolNames(payload: any): string[] {
  return (payload?.tools || []).map((t: any) => t?.function?.name).filter(Boolean);
}

/** 返回 null 表示挂起不响应（模拟只读子代理卡死，用于超时测试）。 */
function decide(payload: any): { body: string } | null {
  const tools = toolNames(payload);
  const messages: any[] = payload.messages || [];
  const last = messages[messages.length - 1];
  const lastRole = last?.role;
  const lastContent = typeof last?.content === 'string' ? last.content : '';

  if (tools.includes('submit_plan')) {
    if (lastRole === 'tool') return { body: textResponse('计划已提交。') };
    return {
      body: toolResponse('submit_plan', {
        summary: '只读子代理委派测试计划：一个调研步骤',
        steps: [
          {
            title: '调研步骤（主流程）',
            description: '由主 Agent 自行决定是否委派只读子代理',
            instruction: '按需调用 delegate_task，然后给出结论。',
            agentId: 'builtin-assistant',
            dependsOn: [],
            acceptance: ['主流程完成'],
          },
        ],
      }),
    };
  }
  if (tools.includes('report_review')) {
    if (lastRole === 'tool') return { body: textResponse('验收结论已提交。') };
    return { body: toolResponse('report_review', { passed: true, summary: '核对通过。', grades: [{ criteriaId: 'step-1-c1', passed: true, evidence: '主流程已完成并给出结论' }], issues: [] }) };
  }
  if (isChildPayload(payload)) {
    if (scenario === 'timeout') return null;
    const toolMsgs = messages.filter((m: any) => m.role === 'tool');
    if (toolMsgs.length === 0) {
      // 故意“幻觉”调用写入工具：必须被策略层硬拒绝，文件不得落盘。
      return { body: toolResponse('write_file', { path: 'HACKED_BY_CHILD.md', content: 'should never be written' }) };
    }
    if (toolMsgs.length === 1) {
      childForbiddenRejections.push(String(toolMsgs[0].content ?? ''));
      return { body: toolResponse('read_file', { path: 'README.md' }) };
    }
    childForbiddenRejections.push(String(toolMsgs[1].content ?? ''));
    return { body: textResponse('结论：README.md 的内容为 DELEGATION_README_OK（依据：README.md:1）。') };
  }
  if (tools.includes('delegate_task')) {
    if (scenario === 'task-reuse') {
      const toolMsgs = messages.filter((m: any) => m.role === 'tool');
      if (toolMsgs.length >= 3) {
        for (const m of toolMsgs) delegateResults.push(String(m.content ?? ''));
        return { body: textResponse('任务步骤完成：已按任务级专家复用完成委派。') };
      }
      const args =
        toolMsgs.length < 2
          ? { label: '任务考古专家', systemPrompt: TASK_EXPERT_PROMPT, task: '只读阅读 README.md 并给出带证据的结论' }
          : { label: '任务考古专家', systemPrompt: TASK_EXPERT_PROMPT_B, task: '只读核对 README.md 与仓库约定并给出结论' };
      return { body: toolResponse('delegate_task', args) };
    }
    if (lastRole === 'tool') {
      delegateResults.push(lastContent);
      if (scenario === 'timeout' && lastContent.includes('systemPrompt 过短')) {
        // 第一次委派：参数非法 → 明确错误文本且不建子会话；第二次：无 agentId 继承当前模型，子运行挂起触发超时
        return { body: toolResponse('delegate_task', { label: '慢速只读调研', task: '只读读取 README.md 并总结' }) };
      }
      return { body: textResponse('主流程完成：已收到委派结果。') };
    }
    if (scenario === 'legacy-agent') {
      // Agent 管理已删除：显式传入的历史/未知 agentId 统一下线回退总控（不再报「Agent 不存在」）
      return { body: toolResponse('delegate_task', { label: '旧 Agent 回退', task: '只读读取 README.md', agentId: 'agent-does-not-exist' }) };
    }
    return {
      body: toolResponse(
        'delegate_task',
        scenario === 'delegate'
          ? { label: '调研 README', task: '只读阅读 README.md 并给出带证据的结论', systemPrompt: DELEGATION_EXPERT_PROMPT }
          : scenario === 'chat-delegate'
            ? { label: '代码考古专家', systemPrompt: CHAT_EXPERT_PROMPT, task: '只读阅读 README.md 并给出带证据的结论' }
          : { label: '错误参数', task: '只读读取 README.md', systemPrompt: '太短' }
      ),
    };
  }
  if (lastRole === 'tool') return { body: textResponse('步骤完成。') };
  return { body: textResponse('无需操作，直接完成。') };
}

async function createAutoTask(title: string): Promise<{ taskId: string; wsDir: string; stepId: string }> {
  // 每个任务使用独立工作区目录（同一路径不能重复注册工作区）
  const wsDir = path.join(tmpBase, `ws-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
  fs.mkdirSync(wsDir, { recursive: true });
  fs.writeFileSync(path.join(wsDir, 'README.md'), 'DELEGATION_README_OK\n', 'utf8');
  const wsRes = await api('POST', '/workspaces', { path: wsDir, name: `委派测试工作区-${title}` });
  expect(wsRes.status).toBe(201);
  const wsId = wsRes.data.workspace.id;
  const body: any = {
    title,
    agentId: 'builtin-assistant',
    workspaceId: wsId,
    boardId: 'board-default',
    isolation: false,
    autoFlow: false,
  };
  const created = await api('POST', '/tasks', body);
  expect(created.status).toBe(201);
  const taskId = created.data.task.id;
  // 总控+worker 新架构下任务不再走计划/步骤门禁；delegate_task 仍保留在任务内「工作流步骤会话」
  // （隐藏 step 会话）这条兼容链路上：创建一个任务级 step 会话并发起主流程运行，由它调用 delegate_task。
  const taskRow = store.getSessionRow(taskId)!;
  const stepRow = await runner.createWorkflowSession(taskRow, {
    agentId: 'builtin-assistant',
    title: '调研步骤',
    description: '只读子代理委派兼容用例的父步骤',
  });
  const sent = await api('POST', `/sessions/${stepRow.id}/messages`, {
    content: '按需调用 delegate_task 获取只读调研结论，然后给出最终答复。',
  });
  expect(sent.status).toBe(202);
  await waitFor(async () => {
    if (runner.isSessionRunning(stepRow.id)) return false;
    const msgs = store.listMessages(stepRow.id);
    return msgs.some((m) => m.role === 'assistant' && String(m.content || '').trim().length > 0);
  }, 30000);
  return { taskId, wsDir, stepId: stepRow.id };
}

beforeAll(async () => {
  const tmpRoot = process.env.STARUP_TEST_TMP || os.tmpdir();
  fs.mkdirSync(tmpRoot, { recursive: true });
  tmpBase = fs.mkdtempSync(path.join(tmpRoot, 'starup-delegation-'));
  const dataDir = path.join(tmpBase, 'data');
  workspaceDir = path.join(tmpBase, 'workspace');
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.writeFileSync(path.join(workspaceDir, 'README.md'), 'DELEGATION_README_OK\n', 'utf8');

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
      calls.push(payload);
      const reply = decide(payload);
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      if (!reply) {
        // 保持连接不发送任何 chunk，直到客户端中止（超时由 runner 侧 stopSession 触发）。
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
    name: 'Mock Delegation LLM',
    provider: 'deepseek',
    baseUrl: `http://127.0.0.1:${mockPort}/v1`,
    apiKey: 'sk-mock-delegation-test',
    models: [{ id: 'mock-chat', name: 'Mock Chat' }],
    defaultModel: 'mock-chat',
  });
  // 本文件用例通过「停在 plan_review → 手动批准」驱动委派流程：显式切到先审计划模式，保持原有语义。
  const strictPlan = await api('PUT', '/settings', { planApprovalDefault: 'always' });
  expect(strictPlan.status).toBe(200);
  expect(created.status).toBe(201);
  providerId = created.data.provider.id;
  const activated = await api('POST', `/providers/${providerId}/activate`, { model: 'mock-chat' });
  expect(activated.status).toBe(200);

  // Agent 管理已删除：长期 Agent 写接口返回 404，只读子代理由主控用 delegate_task.systemPrompt 现场定义动态专家
  expect((await api('POST', '/agents', { name: '只读调研子代理' })).status).toBe(404);
  const agents = await api('GET', '/agents');
  expect(agents.status).toBe(200);
  expect(agents.data.agents.map((a: any) => a.id)).toEqual(['builtin-assistant']);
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

test('策略与工具定义：delegate_task 在 step/review/chat 自动放行，plan 硬拒绝；只读白名单不含写入/执行/递归工具', () => {
  // 工具定义与内置工具表
  expect(DELEGATE_TASK_TOOL_DEF.function.name).toBe('delegate_task');
  expect(isBuiltinToolName('delegate_task')).toBe(true);
  expect(AUTO_TOOLS.has('delegate_task')).toBe(true);
  // 只读白名单：仅只读检索工具，不含写入/执行/编排/委派
  expect([...DELEGATE_READONLY_TOOL_NAMES].sort()).toEqual([...WHITELIST].sort());
  for (const forbidden of NEVER_FOR_CHILD) {
    expect(DELEGATE_READONLY_TOOL_NAMES.has(forbidden)).toBe(false);
  }

  // 执行/验收/对话阶段：自动放行（约定式：普通对话也能现场生成只读临时专家）
  for (const mode of ['step', 'review', 'chat'] as const) {
    const a = assessToolCall('delegate_task', { label: '调研', task: '只读查看' }, mode, {
      categories: {},
      tools: { delegate_task: 'auto' },
    } as any);
    expect(a.effect).toBe('auto');
    expect(a.hardDeny).toBeUndefined();
  }
  // 规划阶段与只读子代理：策略层硬拒绝（工具集也不暴露）
  for (const mode of ['plan', 'delegate'] as const) {
    const a = assessToolCall('delegate_task', { label: '调研', task: '只读查看' }, mode, {
      categories: {},
      tools: { delegate_task: 'auto' },
    } as any);
    expect(a.effect).toBe('deny');
    expect(a.hardDeny).toBeTruthy();
  }

  // 只读子代理模式（delegate）：白名单工具自动放行；其余一律硬拒绝（不受用户策略影响）
  const permissive: any = { categories: {}, tools: {} };
  const denyAll: any = { categories: {}, tools: {} };
  for (const allowed of WHITELIST) {
    const a = assessToolCall(allowed, {}, 'delegate', permissive);
    expect(a.effect).toBe('auto');
    expect(a.hardDeny).toBeUndefined();
  }
  for (const forbidden of [...NEVER_FOR_CHILD, 'mcp__github__create_issue', 'memory_save']) {
    const a = assessToolCall(forbidden, {}, 'delegate', denyAll);
    expect(a.effect).toBe('deny');
    expect(a.hardDeny).toContain('只读子代理只能调用只读检索工具');
  }
});

test('delegate_task：只读子代理独立运行、动态专家物化、白名单工具、用量归因与事件可观测', async () => {
  scenario = 'delegate';
  calls.length = 0;
  delegateResults.length = 0;
  childForbiddenRejections.length = 0;
  const { taskId, wsDir, stepId } = await createAutoTask('委派测试-只读子代理');

  // 主流程拿到回传结论：明确标记仅供参考，并包含子代理读到的证据
  expect(delegateResults.length).toBe(1);
  const got = delegateResults[0];
  expect(got).toContain('只读子代理结论（仅供参考，主 Agent 需自行核实）');
  expect(got).toContain('DELEGATION_README_OK');
  // 动态专家：由 delegate_task.systemPrompt 现场定义，名称取 label；模型继承父步骤（全局默认）
  expect(got).toContain('子代理: 调研 README');
  expect(got).toContain('模型: mock-chat');

  // 子代理“幻觉”调用写入工具被策略层硬拒绝；文件没有落盘
  expect(childForbiddenRejections.length).toBe(2);
  expect(childForbiddenRejections[0]).toContain('只读子代理只能调用只读检索工具');
  // 旧名 write_file 经 canonical 归一后仍被识别并拒绝，文案使用 canonical 名 write
  expect(childForbiddenRejections[0]).toContain('禁止调用 write');
  expect(childForbiddenRejections[0]).not.toContain('write_file');
  expect(childForbiddenRejections[1]).toContain('DELEGATION_README_OK');
  expect(fs.existsSync(path.join(wsDir, 'HACKED_BY_CHILD.md'))).toBe(false);

  // 请求侧证据：主流程 step 暴露 delegate_task；子代理不暴露且其工具集仅白名单
  const childCalls = calls.filter(isChildPayload);
  expect(childCalls.length).toBeGreaterThanOrEqual(3);
  for (const p of childCalls) {
    expect(p.model).toBe('mock-chat');
    const names = toolNames(p);
    // 只读子代理拿到 canonical 工具定义；list_dir 仅保留为过渡兼容名不再暴露给模型
    expect(names).toEqual(expect.arrayContaining(['read', 'glob', 'grep', 'memory_search']));
    expect(names).not.toContain('list_dir');
    for (const legacy of ['read_file', 'write_file', 'edit_file', 'grep_search', 'exec_command']) {
      expect(names).not.toContain(legacy);
    }
    for (const n of names) expect(WHITELIST).toContain(n);
    for (const f of NEVER_FOR_CHILD) expect(names).not.toContain(f);
    // 子代理绝不递归获得委派能力
    expect(names).not.toContain('delegate_task');
  }
  const parentStepCall = calls.find((p) => !isChildPayload(p) && toolNames(p).includes('delegate_task'));
  expect(parentStepCall).toBeTruthy();
  expect(parentStepCall.model).toBe('mock-chat');
  // 只有父步骤主流程能发起委派；只读子代理/被委派出的会话工具集里没有 delegate_task 之外的编排工具
  const parentStepCalls = calls.filter((p) => !isChildPayload(p));
  for (const p of parentStepCalls) {
    const names = toolNames(p);
    expect(names).not.toContain('submit_plan');
    expect(names).not.toContain('report_review');
  }

  // 隐藏子会话：kind='step'，标题带前缀，挂在父任务/父步骤下，且不进入计划步骤列表
  const children = store.listChildSessions(taskId).filter((s) => s.title.startsWith('[只读子代理]'));
  expect(children.length).toBe(1);
  const child = children[0];
  expect(child.kind).toBe('step');
  expect(child.title).toBe('[只读子代理] 调研 README');
  expect(child.parentTaskId).toBe(taskId);
  const parentStepRow = store.getSessionRow(stepId)!;
  expect(parentStepRow.kind).toBe('step');
  expect(parentStepRow.parentTaskId).toBe(taskId);
  // 新架构下任务不再生成计划步骤：子会话仍挂在任务/父步骤下但不进入计划步骤列表
  expect(child.planStepId ?? null).toBe(parentStepRow.planStepId ?? null);
  // 动态专家：按 delegate_task.systemPrompt 物化为任务级动态专家（origin='dynamic'、归属本任务），
  // 默认 Agent 列表不暴露它，includeDynamic=1 才可见；总控仍是唯一常驻成员。
  expect(child.agentId).toMatch(/^dyn-task-[0-9a-f]{12}$/);
  const dynExperts = store.listAgentRows().filter((a) => a.origin === 'dynamic' && a.sourceTaskId === taskId);
  expect(dynExperts.map((a) => a.id)).toEqual([child.agentId]);
  expect(dynExperts[0].systemPrompt).toBe(DELEGATION_EXPERT_PROMPT);
  expect(child.agentName).toBe('调研 README');
  expect((await api('GET', '/agents')).data.agents.map((a: any) => a.id)).toEqual(['builtin-assistant']);
  expect(
    (await api('GET', '/agents?includeDynamic=1')).data.agents.some((a: any) => a.id === child.agentId && a.origin === 'dynamic')
  ).toBe(true);
  expect(child.cwd).toBe(wsDir);
  const steps = store.listPlanSteps(taskId);
  expect(steps.length).toBe(0);
  expect(steps.some((s: any) => String(s.title).includes('只读子代理'))).toBe(false);
  // 子会话消息与主会话隔离：主步骤里看不到子代理的过程消息，子会话保存了带证据的最终结论
  const childMsgs = store.listMessages(child.id);
  expect(childMsgs.some((m) => m.role === 'assistant' && String(m.content).includes('DELEGATION_README_OK'))).toBe(true);
  const delegationEvent = store.listTaskEvents(taskId).find((e) => e.type === 'tool_call' && (e.payload as any)?.tool === 'delegate_task')!;
  const parentStep = store.getSessionRow(String((delegationEvent.payload as any).parentSessionId))!;
  expect(parentStep).toBeTruthy();
  expect(parentStep.kind).toBe('step');
  expect(parentStep.id).not.toBe(child.id);
  expect(store.listMessages(parentStep.id).some((m) => String(m.content).includes('结论：README.md 的内容为 DELEGATION_README_OK'))).toBe(false);
  // 主流程结束后无残留运行（父子都已收尾）
  await waitFor(async () => !runner.isSessionRunning(stepId), 15000);
  expect(
    store.listMessages(stepId).some((m) => m.role === 'assistant' && String(m.content || '').includes('主流程完成'))
  ).toBe(true);
  expect((runner as any).runs.has(child.id)).toBe(false);

  // 用量：子调用以子会话记录并归到当前 taskId，source='delegation'
  const usage = store.listUsageByTask(taskId);
  const delegated = usage.filter((u) => u.source === 'delegation');
  expect(delegated.length).toBeGreaterThanOrEqual(3);
  for (const u of delegated) {
    expect(u.sessionId).toBe(child.id);
    expect(u.taskId).toBe(taskId);
    expect(u.model).toBe('mock-chat');
    expect(u.totalTokens).toBeGreaterThan(0);
  }
  expect(usage.some((u) => u.source !== 'delegation' && u.sessionId === child.id)).toBe(false);

  // 任务事件时间线：tool_call 记录 label、子 Agent/模型、耗时、摘要与子会话 id
  const events = store.listTaskEvents(taskId).filter((e) => e.type === 'tool_call' && (e.payload as any)?.tool === 'delegate_task');
  expect(events.length).toBe(1);
  const ev = events[0];
  expect(ev.title).toBe('只读子代理委派：调研 README');
  expect(ev.status).toBe('done');
  expect(ev.detail).toContain('只读子代理结论（仅供参考，主 Agent 需自行核实）');
  const pl: any = ev.payload;
  expect(pl.delegation).toBe(true);
  expect(pl.readonly).toBe(true);
  expect(pl.label).toBe('调研 README');
  expect(pl.parentSessionId).toBe(parentStep.id);
  expect(pl.childSessionId).toBe(child.id);
  expect(pl.childAgentId).toBe(child.agentId);
  expect(pl.childAgentName).toBe('调研 README');
  expect(pl.childModel).toBe('mock-chat');
  expect(pl.turns).toBe(3);
  expect(typeof pl.durationMs).toBe('number');
  expect(pl.durationMs).toBeGreaterThanOrEqual(0);
  expect(String(pl.summary)).toContain('DELEGATION_README_OK');
  expect(ev.endedAt).toBeGreaterThanOrEqual(ev.startedAt);
});

test('delegate_task：参数非法与子代理超时均降级为错误文本，主流程不崩溃且不残留 run；未指定 agentId 时继承当前模型', async () => {
  const prevTimeout = DELEGATION_LIMITS.timeoutMs;
  // 子代理超时不能设得太短：并行负载下 350ms 可能还来不及发出首个模型请求，
  // 会导致“超时子会话已收到请求”的断言偶发失败。这里给足启动时间，超时仍由不响应的 mock 触发。
  DELEGATION_LIMITS.timeoutMs = 3000;
  try {
    scenario = 'timeout';
    calls.length = 0;
    delegateResults.length = 0;
    const { taskId, stepId } = await createAutoTask('委派测试-错误与超时');

    // 两次委派都失败，但主流程继续并最终完成
    expect(delegateResults.length).toBe(2);
    expect(delegateResults[0]).toContain('参数 systemPrompt 过短');
    expect(delegateResults[0]).not.toContain('只读子代理结论');
    expect(delegateResults[1]).toContain('只读子代理「慢速只读调研」执行超时');
    // 主流程在两次委派失败后仍正常收尾，不残留运行
    expect(runner.isSessionRunning(stepId)).toBe(false);
    expect(
      store.listMessages(stepId).some((m) => m.role === 'assistant' && String(m.content || '').includes('主流程完成'))
    ).toBe(true);

    // 参数非法的委派不会建出子会话
    const children = store.listChildSessions(taskId).filter((s) => s.title.startsWith('[只读子代理]'));
    expect(children.length).toBe(1);
    expect(children[0].title).toBe('[只读子代理] 慢速只读调研');
    // 未指定 agentId：继承父步骤/会话模型（总控身份 + 全局默认模型），而不是子 Agent 的绑定模型
    expect(children[0].agentId).toBe('builtin-assistant');
    expect(children[0].agentName).toBe('总控助手');
    const childCalls = calls.filter(isChildPayload);
    expect(childCalls.length).toBeGreaterThanOrEqual(1);
    for (const p of childCalls) {
      expect(p.model).toBe('mock-chat');
      for (const n of toolNames(p)) expect(WHITELIST).toContain(n);
      expect(toolNames(p)).not.toContain('delegate_task');
    }
    // 超时/启动失败都写入时间线事件，且不残留运行
    const events = store.listTaskEvents(taskId).filter((e) => e.type === 'tool_call' && (e.payload as any)?.tool === 'delegate_task');
    expect(events.length).toBe(2);
    expect(events[0].detail).toContain('未启动或启动失败');
    expect(events[0].payload.childSessionId).toBeUndefined();
    expect(events[1].detail).toContain('执行超时');
    expect(events[1].payload.childSessionId).toBe(children[0].id);
    await waitFor(async () => !(runner as any).runs.has(children[0].id), 5000);
    expect((runner as any).runs.has(children[0].id)).toBe(false);
    // 超时子会话没有成功回传结论（不产生成功事件）
    expect(delegateResults[1]).not.toContain('只读子代理结论（仅供参考');
  } finally {
    DELEGATION_LIMITS.timeoutMs = prevTimeout;
  }
});

test('delegate_task：显式旧 agentId 统一下线回退总控（不再报 Agent 不存在），不物化动态专家', async () => {
  scenario = 'legacy-agent';
  calls.length = 0;
  delegateResults.length = 0;
  try {
    const { taskId } = await createAutoTask('委派测试-旧 Agent 回退总控');
    expect(delegateResults.length).toBe(1);
    const got = delegateResults[0];
    expect(got).toContain('只读子代理结论（仅供参考，主 Agent 需自行核实）');
    expect(got).toContain('DELEGATION_README_OK');
    expect(got).toContain('子代理: 总控助手');
    expect(got).toContain('模型: mock-chat');
    expect(got).not.toContain('不存在');

    const children = store.listChildSessions(taskId).filter((s) => s.title.startsWith('[只读子代理]'));
    expect(children.length).toBe(1);
    expect(children[0].agentId).toBe('builtin-assistant');
    expect(children[0].agentName).toBe('总控助手');
    // 旧 agentId 不会被物化成动态专家
    expect(store.listAgentRows().filter((a) => a.origin === 'dynamic' && a.sourceTaskId === taskId)).toEqual([]);
    // 仍写入时间线事件（可观测）与用量归因
    const events = store.listTaskEvents(taskId).filter((e) => e.type === 'tool_call' && (e.payload as any)?.tool === 'delegate_task');
    expect(events.length).toBe(1);
    expect((events[0].payload as any).childAgentId).toBe('builtin-assistant');
    expect((events[0].payload as any).childAgentName).toBe('总控助手');
    expect(store.listUsageByTask(taskId).some((u) => u.source === 'delegation' && u.model === 'mock-chat')).toBe(true);
  } finally {
    scenario = 'delegate';
  }
});

test('对话中按需生成临时专家：delegate_task 在普通对话可用、动态 Agent 会话级物化并在会话删除后清理', async () => {
  scenario = 'chat-delegate';
  calls.length = 0;
  delegateResults.length = 0;
  try {
    const wsDir = path.join(tmpBase, `ws-chat-${Date.now()}`);
    fs.mkdirSync(wsDir, { recursive: true });
    fs.writeFileSync(path.join(wsDir, 'README.md'), 'CHAT_DELEGATION_README_OK\n', 'utf8');
    const wsRes = await api('POST', '/workspaces', { path: wsDir, name: '对话委派工作区' });
    expect(wsRes.status).toBe(201);
    const wsId = wsRes.data.workspace.id;
    const created = await api('POST', '/sessions', { title: '对话委派测试', workspaceId: wsId, agentId: 'builtin-assistant', isolation: false });
    expect(created.status).toBe(201);
    const sessionId = created.data.session.id;
    const sent = await api('POST', `/sessions/${sessionId}/messages`, { content: '请只读查看 README.md 并给出带证据的结论' });
    expect(sent.status).toBe(202);
    const final = await waitFor(async () => {
      const view = (await api('GET', `/sessions/${sessionId}/messages`)).data;
      const done =
        view.running === false &&
        view.messages.some((m: any) => m.role === 'assistant' && String(m.content || '').includes('主流程完成'));
      return done ? view : null;
    }, 30000);
    expect(final.session).toBeTruthy();
    // 主对话的工具列表包含 delegate_task；系统提示带「按需生成临时专家」约定
    const mainPayloads = calls.filter((p) => !isChildPayload(p));
    // 首个主请求可能是无工具的辅助请求（如记忆提炼），这里定位真正带工具的主对话请求
    const mainWithTools = mainPayloads.find((p) => toolNames(p).includes('delegate_task'));
    expect(mainWithTools).toBeTruthy();
    expect(String(mainWithTools?.messages?.[0]?.content ?? '')).toContain('按需生成临时专家');
    // 委派结果回传主对话
    expect(delegateResults.length).toBe(1);
    expect(delegateResults[0]).toContain('只读子代理结论');
    expect(delegateResults[0]).toContain('DELEGATION_README_OK');
    // 动态专家：includeDynamic 可见、默认列表不可见；来源为 session:<id>
    const defaultAgents = (await api('GET', '/agents')).data.agents;
    expect(defaultAgents.some((a: any) => a.name === '代码考古专家')).toBe(false);
    const allAgents = (await api('GET', '/agents?includeDynamic=1')).data.agents;
    const dyn = allAgents.find((a: any) => a.name === '代码考古专家');
    expect(dyn).toBeTruthy();
    expect(dyn.origin).toBe('dynamic');
    expect(dyn.sourceTaskId).toBe(`session:${sessionId}`);
    expect(dyn.systemPrompt).toBe(CHAT_EXPERT_PROMPT);
    // 子会话挂在对话下（parentSessionId）
    const child = store.listSessionRows().find((s) => s.parentSessionId === sessionId);
    expect(child).toBeTruthy();
    expect(child!.title).toBe('[只读子代理] 代码考古专家');
    // 会话删除后：临时专家与子会话一并清理
    const del = await api('DELETE', `/sessions/${sessionId}`);
    expect(del.status).toBe(200);
    expect((await api('GET', '/agents?includeDynamic=1')).data.agents.some((a: any) => a.name === '代码考古专家')).toBe(false);
    expect(store.listSessionRows().some((s) => s.parentSessionId === sessionId)).toBe(false);
  } finally {
    scenario = 'delegate';
  }
});

test('任务步骤内 delegate_task 复用任务级动态专家：同提示词/同标签复用同一专家、无重复行，不同提示词才新建，任务删除清理', async () => {
  scenario = 'task-reuse';
  calls.length = 0;
  delegateResults.length = 0;
  try {
    const { taskId } = await createAutoTask('委派测试-任务级专家复用');
    // 步骤内连续 3 次 delegate_task：前两次同标签同提示词，第三次同标签不同提示词
    expect(delegateResults.length).toBe(3);
    for (const r of delegateResults) expect(r).toContain('只读子代理结论');

    // 任务级动态专家：同提示词复用 1 条 + 不同提示词新建 1 条，共 2 条；归属 sourceTaskId=taskId
    const taskAgents = store
      .listAgentRows()
      .filter((a) => a.origin === 'dynamic' && a.sourceTaskId === taskId);
    expect(taskAgents).toHaveLength(2);
    expect(taskAgents.every((a) => a.id.startsWith('dyn-task-'))).toBe(true);
    expect(taskAgents.filter((a) => a.systemPrompt === TASK_EXPERT_PROMPT)).toHaveLength(1);
    expect(taskAgents.filter((a) => a.systemPrompt === TASK_EXPERT_PROMPT_B)).toHaveLength(1);
    const reusedExpert = taskAgents.find((a) => a.systemPrompt === TASK_EXPERT_PROMPT)!;
    expect(reusedExpert.name).toBe('任务考古专家');
    expect(reusedExpert.sourceTaskId).toBe(taskId);
    // 任务内专家没有按会话重复创建（不存在这类 session:<id> 动态专家）
    expect(
      store
        .listAgentRows()
        .filter(
          (a) =>
            a.origin === 'dynamic' &&
            String(a.sourceTaskId ?? '').startsWith('session:') &&
            (a.systemPrompt === TASK_EXPERT_PROMPT || a.systemPrompt === TASK_EXPERT_PROMPT_B)
        )
    ).toHaveLength(0);
    // 每个子会话仍独立挂在任务步骤下
    const children = store.listChildSessions(taskId).filter((s) => s.title.startsWith('[只读子代理]'));
    expect(children).toHaveLength(3);
    expect(children.every((c) => c.parentTaskId === taskId)).toBe(true);

    // 普通对话仍为 session:<id> 的会话级专家（由上一条测试覆盖），不受任务级复用影响；
    // 删除任务后任务级动态专家一并清理
    const del = await api('DELETE', `/sessions/${taskId}`);
    expect(del.status).toBe(200);
    expect(
      store.listAgentRows().filter((a) => a.origin === 'dynamic' && a.sourceTaskId === taskId)
    ).toHaveLength(0);
  } finally {
    scenario = 'delegate';
  }
});
