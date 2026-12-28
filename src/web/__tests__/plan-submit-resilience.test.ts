/**
 * 计划提交稳健性端到端测试：真实 WebRunner + WorkflowOrchestrator + SQLite，
 * 只把大模型替换成本地 OpenAI 兼容 SSE Mock，不访问外网。
 *
 * 覆盖：
 * - 规划 run 的 maxTokens 预算（大输出窗口模型放大到 32768；小窗口模型保持上限 4096）
 * - submit_plan 参数含裸控制字符/换行时自动修复并成功提交
 * - 截断在 steps 尾部时恢复出完整步骤
 * - 截断无法恢复且连续失败 3 次时暂停规划，pause 原因含最后错误，且每次失败都有任务事件
 * - 字段/schema 校验失败（summary 为空、steps 为空）同样计数，累计 3 次暂停并带最后原因
 */
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { WebStore } from '../store';
import { McpManager } from '../mcp';
import { WebRunner } from '../runner';
import { createWebApp } from '../app';

jest.setTimeout(90000);

let tmpBase = '';
let dataDir = '';
let workspaceDir = '';
let workspaceId = '';
let store: WebStore;
let mcp: McpManager;
let runner: WebRunner;
let server: http.Server;
let mockServer: http.Server;
let base = '';
let mockBase = '';
let providerA = '';
let providerB = '';
const requests: any[] = [];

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

/** 原样发送 tool_call 参数字符串（不经 JSON.stringify），用于模拟控制字符/截断参数。 */
function rawToolResponse(name: string, rawArgs: string, finishReason = 'tool_calls'): string {
  return sseResponse([
    {
      choices: [
        {
          delta: {
            tool_calls: [
              { index: 0, id: `call_${name}_${Math.random().toString(36).slice(2, 8)}`, type: 'function', function: { name, arguments: rawArgs } },
            ],
          },
          finish_reason: finishReason,
        },
      ],
    },
    { choices: [{ delta: {}, finish_reason: finishReason }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } },
  ]);
}

type PlanStep = { raw: string | null; finishReason?: string };

/** 当前规划场景的响应队列：每次规划请求（tools 含 submit_plan）取一条；队列耗尽后回文本结束本轮。 */
let planQueue: Array<PlanStep | 'text'> = [];
/** 当前场景中是否在队列耗尽后继续返回文本（默认 true）。 */
let planQueueAll: Array<PlanStep> = [];
let planQueueAllMode = false;

function planningStep(raw: string, finishReason = 'tool_calls'): PlanStep {
  return { raw, finishReason };
}

function decide(payload: any): string {
  const tools: string[] = (payload.tools || []).map((t: any) => t?.function?.name).filter(Boolean);
  if (tools.includes('submit_plan')) {
    if (planQueueAllMode) {
      const idx = planCallsSeen;
      planCallsSeen += 1;
      const step = planQueueAll[Math.min(idx, planQueueAll.length - 1)];
      return rawToolResponse('submit_plan', step.raw as string, step.finishReason || 'tool_calls');
    }
    const next = planQueue.shift() ?? 'text';
    if (next === 'text') return textResponse('计划已提交，本轮结束。');
    return rawToolResponse('submit_plan', next.raw as string, next.finishReason || 'tool_calls');
  }
  if (tools.includes('report_review')) {
    return textResponse('验收结束。');
  }
  return textResponse('结束。');
}

let planCallsSeen = 0;

function validPlanArgs(marker: string): any {
  return {
    summary: `规划提交测试计划：写入 ${marker}`,
    steps: [
      {
        title: `创建 ${marker}`,
        description: '在任务工作目录写入标记文件',
        instruction: `调用 write_file 创建 ${marker}，内容为 done。`,
        agentId: 'builtin-assistant',
        dependsOn: [],
        acceptance: [`${marker} 存在且内容为 done`],
      },
    ],
  };
}

function planningPayloads(): any[] {
  return requests.filter((p) => (p.tools || []).some((t: any) => t?.function?.name === 'submit_plan'));
}

async function createTaskForPlan(title: string): Promise<string> {
  const created = await api('POST', '/tasks', {
    title,
    description: `端到端规划提交测试：${title}`,
    agentId: 'builtin-assistant',
    workspaceId,
    boardId: 'board-default',
    isolation: false,
    autoFlow: true,
  });
  expect(created.status).toBe(201);
  return created.data.task.id;
}

async function waitWorkflow(taskId: string, pred: (w: any) => boolean, timeoutMs = 30000): Promise<any> {
  return waitFor(async () => {
    const res = await api('GET', `/tasks/${taskId}/workflow`);
    const w = res.data?.workflow;
    return w && pred(w) ? w : null;
  }, timeoutMs);
}

beforeAll(async () => {
  const tmpRoot = process.env.STARUP_TEST_TMP || os.tmpdir();
  fs.mkdirSync(tmpRoot, { recursive: true });
  tmpBase = fs.mkdtempSync(path.join(tmpRoot, 'starup-plan-submit-'));
  dataDir = path.join(tmpBase, 'data');
  workspaceDir = path.join(tmpBase, 'workspace');
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.writeFileSync(path.join(workspaceDir, 'README.md'), '# plan submit test\n', 'utf8');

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
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      res.end(decide(payload));
    });
  });
  await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', () => resolve()));
  const mockPort = (mockServer.address() as any).port;
  mockBase = `http://127.0.0.1:${mockPort}/v1`;

  store = new WebStore(dataDir);
  const noop = () => undefined;
  mcp = new McpManager(store, noop);
  runner = new WebRunner(store, mcp, noop);
  const ctx = createWebApp(store, mcp, runner, { apiOnly: true });
  server = http.createServer(ctx.app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  base = `http://127.0.0.1:${(server.address() as any).port}/api`;

  // 大输出窗口模型：maxOutputTokens=64000 → 规划预算应为 32768。
  const createdA = await api('POST', '/providers', {
    name: 'Mock Plan 64K',
    provider: 'deepseek',
    baseUrl: mockBase,
    apiKey: 'sk-mock-plan-submit-test-a',
    models: [{ id: 'mock-chat', name: 'Mock Chat 64K', maxOutputTokens: 64000 }],
    defaultModel: 'mock-chat',
  });
  expect(createdA.status).toBe(201);
  providerA = createdA.data.provider.id;
  expect((await api('POST', `/providers/${providerA}/activate`, { model: 'mock-chat' })).status).toBe(200);

  // 小输出窗口模型：maxOutputTokens=4096 → 规划预算保持上限 4096（不会超过模型能力）。
  const createdB = await api('POST', '/providers', {
    name: 'Mock Plan 4K',
    provider: 'deepseek',
    baseUrl: mockBase,
    apiKey: 'sk-mock-plan-submit-test-b',
    models: [{ id: 'mock-small', name: 'Mock Small 4K', maxOutputTokens: 4096 }],
    defaultModel: 'mock-small',
  });
  expect(createdB.status).toBe(201);
  providerB = createdB.data.provider.id;

  // 计划需要人工确认：便于在 plan_review 停留并观察提交结果。
  const strictPlan = await api('PUT', '/settings', { planApprovalDefault: 'always' });
  expect(strictPlan.status).toBe(200);
  await api('POST', '/providers/' + providerA + '/activate', { model: 'mock-chat' });

  const wsRes = await api('POST', '/workspaces', { path: workspaceDir, name: '规划提交测试工作区' });
  expect(wsRes.status).toBe(201);
  workspaceId = wsRes.data.workspace.id;
});

afterEach(() => {
  planQueue = [];
  planQueueAll = [];
  planQueueAllMode = false;
  planCallsSeen = 0;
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
  try {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
});

test('规划 run 显式放大 maxTokens 预算（64000 窗口 → 32768）并正常提交计划', async () => {
  requests.length = 0;
  planQueue = [planningStep(JSON.stringify(validPlanArgs('PLAN_BUDGET_OK.md')))];
  const taskId = await createTaskForPlan('规划预算放大测试');
  const w = await waitWorkflow(taskId, (x) => x.plan && x.plan.pauseKind === 'plan_review' && x.steps.length === 1);
  expect(w.steps[0].title).toBe('创建 PLAN_BUDGET_OK.md');
  expect(w.plan.summary).toContain('规划提交测试计划');
  const plans = planningPayloads();
  expect(plans.length).toBeGreaterThanOrEqual(1);
  expect(plans[0].max_tokens).toBe(32768);
  // 成功路径 plan_submitted 事件行为不变
  const evs = await api('GET', `/tasks/${taskId}/events`);
  const submitted = (evs.data.events || []).filter((e: any) => e.type === 'plan_submitted');
  expect(submitted.length).toBe(1);
  // 成功后编排器随 run 结束自动进入 phases
  const wf = await api('GET', `/tasks/${taskId}/workflow`);
  expect(Array.isArray(wf.data.workflow.phases)).toBe(true);
  expect(wf.data.workflow.phases.length).toBeGreaterThanOrEqual(1);
});

test('submit_plan 参数含裸换行/制表符控制字符时自动修复并成功提交', async () => {
  requests.length = 0;
  // 故意在 JSON 字符串字面量中放裸换行与裸制表符（非法 JSON）
  const raw =
    '{"summary":"控制字符修复测试：' +
    '第一行\n第二行\t含制表符",' +
    '"steps":[{"title":"控制字符步骤","description":"描述含\n换行","instruction":"调用 write_file 创建 CONTROL_CHAR_OK.md，内容为 done。","agentId":"builtin-assistant","dependsOn":[],"acceptance":["CONTROL_CHAR_OK.md 存在"]}]}';
  planQueue = [planningStep(raw)];
  const taskId = await createTaskForPlan('控制字符参数自动修复测试');
  const w = await waitWorkflow(taskId, (x) => x.plan && x.plan.pauseKind === 'plan_review' && x.steps.length === 1);
  expect(w.plan.status).toBe('paused');
  expect(w.plan.pauseKind).toBe('plan_review');
  expect(w.steps[0].title).toBe('控制字符步骤');
  expect(w.plan.summary).toContain('控制字符修复测试');
  expect(w.plan.summary).toContain('第一行');
  expect(w.plan.summary).toContain('第二行');
  expect(w.plan.summary).toContain('含制表符');
  expect(w.steps[0].description).toContain('换行');
  // 参数被自动修复后照样留下 plan_submitted 事件，且没有「计划提交失败」事件
  const evs = await api('GET', `/tasks/${taskId}/events`);
  expect((evs.data.events || []).some((e: any) => e.type === 'plan_submitted')).toBe(true);
  expect((evs.data.events || []).filter((e: any) => e.type === 'tool_call' && e.payload?.planSubmit === true)).toHaveLength(0);
});

test('submit_plan 输出在 steps 数组中间被截断时可恢复：丢弃半截步骤并提交完整步骤', async () => {
  requests.length = 0;
  const raw =
    '{"summary":"截断恢复测试：保留完整步骤",' +
    '"steps":[' +
    '{"title":"步骤一","description":"完整的一步","instruction":"调用 write_file 创建 TRUNC_OK.md，内容为 done。","agentId":"builtin-assistant","dependsOn":[],"acceptance":["TRUNC_OK.md 存在"]},' +
    '{"title":"步骤二","description":"这一步在输出中被截断';
  planQueue = [planningStep(raw, 'length')];
  const taskId = await createTaskForPlan('截断恢复测试');
  const w = await waitWorkflow(taskId, (x) => x.plan && x.plan.pauseKind === 'plan_review' && x.steps.length === 1);
  expect(w.steps.length).toBe(1);
  expect(w.steps[0].title).toBe('步骤一');
  expect(w.plan.summary).toBe('截断恢复测试：保留完整步骤');
  expect(w.plan.pauseKind).toBe('plan_review');
  // 提交的修订快照含完整字段（被丢弃的半截步骤没有进入计划）
  const revs = await api('GET', `/tasks/${taskId}/plan/revisions`);
  const submitted = (revs.data.revisions || []).filter((r: any) => r.kind === 'submitted');
  expect(submitted.length).toBe(1);
  expect(submitted[0].steps).toHaveLength(1);
  expect(submitted[0].steps[0].title).toBe('步骤一');
  expect(submitted[0].steps[0].status).toBe('pending');
  expect(Array.isArray(submitted[0].steps[0].dependsOn)).toBe(true);
});

test('截断不可恢复且连续失败 3 次：规划暂停，pause 原因含最后错误，每次失败都有任务事件', async () => {
  requests.length = 0;
  // 被截断在 summary 中间（没有可保留的 steps），每次参数不同以绕过 RunGuard 重复调用拦截。
  planQueueAllMode = true;
  planQueueAll = [
    planningStep('{"summary":"被截断的摘要A', 'length'),
    planningStep('{"summary":"被截断的摘要BB', 'length'),
    planningStep('{"summary":"被截断的摘要CCC', 'length'),
  ];
  const taskId = await createTaskForPlan('截断不可恢复测试');
  const w = await waitWorkflow(taskId, (x) => x.plan && x.plan.status === 'paused' && x.plan.pauseKind === 'plan_failed', 30000);
  expect(w.plan.error).toContain('工具参数在输出中被截断');
  expect(w.plan.pauseReason).toContain('计划提交连续失败');
  expect(w.plan.pauseReason).toContain('工具参数在输出中被截断');
  expect(w.plan.pauseReason).toContain('finish_reason=length');
  // 3 次失败后立刻结束本轮（不会继续空转）
  const plans = planningPayloads();
  expect(plans.length).toBe(3);
  // 第 3 次失败后任务继续推进（paused）而不是保持 running
  const runs = w.runs.filter((r: any) => r.kind === 'plan');
  expect(runs.length).toBe(1);
  // 暂停时编排器会中止在途运行，因此状态可能是 stopped
  expect(['completed', 'failed', 'stopped']).toContain(runs[0].status);
  // 任务事件：每次失败一条，前两次「计划提交失败」，第三次「计划提交连续失败，规划已暂停」
  const evs = await api('GET', `/tasks/${taskId}/events`);
  const failures = (evs.data.events || []).filter((e: any) => e.type === 'tool_call' && e.payload?.planSubmit === true);
  expect(failures.length).toBe(3);
  expect(failures.map((e: any) => e.payload.attempt)).toEqual([1, 2, 3]);
  expect(failures.every((e: any) => e.payload.failureKind === 'truncated')).toBe(true);
  expect(failures.every((e: any) => e.phase === 'plan' && e.status === 'failed' && e.actorKind === 'tool')).toBe(true);
  expect(failures[0].title).toBe('计划提交失败');
  expect(failures[1].title).toBe('计划提交失败');
  expect(failures[2].title).toBe('计划提交连续失败，规划已暂停');
  expect(String(failures[2].detail || '')).toContain('工具参数在输出中被截断');
  // 图不归零：失败占位阶段 phases 可见
  expect(Array.isArray(w.phases)).toBe(true);
  expect(w.phases.length).toBeGreaterThanOrEqual(1);
});

test('字段/schema 校验失败同样计入失败预算：3 次后暂停并带最后具体原因', async () => {
  requests.length = 0;
  planQueueAllMode = true;
  const step = validPlanArgs('VALIDATION_NEVER_OK.md').steps[0];
  planQueueAll = [
    planningStep(JSON.stringify({ summary: '', steps: [step] })),
    planningStep(JSON.stringify({ summary: '有摘要但缺步骤', steps: [] })),
    planningStep(JSON.stringify({ summary: '   ', steps: [{ ...step, title: '另一个步骤' }] })),
  ];
  const taskId = await createTaskForPlan('字段校验失败计数测试');
  const w = await waitWorkflow(taskId, (x) => x.plan && x.plan.status === 'paused' && x.plan.pauseKind === 'plan_failed', 30000);
  expect(w.plan.pauseReason).toContain('计划提交连续失败');
  expect(w.plan.pauseReason).toContain('summary 不能为空');
  expect(w.plan.error).toContain('summary 不能为空');
  const plans = planningPayloads();
  expect(plans.length).toBe(3);
  const evs = await api('GET', `/tasks/${taskId}/events`);
  const failures = (evs.data.events || []).filter((e: any) => e.type === 'tool_call' && e.payload?.planSubmit === true);
  expect(failures.length).toBe(3);
  expect(failures.map((e: any) => e.payload.attempt)).toEqual([1, 2, 3]);
  expect(failures.every((e: any) => e.payload.failureKind === 'validation')).toBe(true);
  expect(failures[0].detail).toContain('summary 不能为空');
  expect(failures[1].detail).toContain('steps 至少需要 1 个可执行步骤');
  expect(failures[2].title).toBe('计划提交连续失败，规划已暂停');
  expect(String(failures[2].detail)).toContain('summary 不能为空');
  expect(w.plan.status).toBe('paused');
  expect(w.plan.pauseKind).toBe('plan_failed');
});

test('小输出窗口模型（4096）的规划预算保持模型上限 4096', async () => {
  expect((await api('POST', `/providers/${providerB}/activate`, { model: 'mock-small' })).status).toBe(200);
  try {
    requests.length = 0;
    planQueue = [planningStep(JSON.stringify(validPlanArgs('PLAN_SMALL_OK.md')))];
    const taskId = await createTaskForPlan('规划预算小窗口测试');
    const w = await waitWorkflow(taskId, (x) => x.plan && x.plan.pauseKind === 'plan_review' && x.steps.length === 1);
    expect(w.steps[0].title).toBe('创建 PLAN_SMALL_OK.md');
    const plans = planningPayloads();
    expect(plans.length).toBeGreaterThanOrEqual(1);
    expect(plans[0].max_tokens).toBe(4096);
  } finally {
    await api('POST', `/providers/${providerA}/activate`, { model: 'mock-chat' });
  }
});
