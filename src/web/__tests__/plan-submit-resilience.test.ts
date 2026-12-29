/**
 * 总控直驱 + 按需子代理的端到端测试：真实 WebRunner + WorkflowOrchestrator + SQLite，
 * 只把大模型替换成本地 OpenAI 兼容 SSE Mock，不访问外网。
 *
 * 覆盖：
 * - 任务创建（autoFlow）后自动启动总控 run：工具集包含 dispatch_worker / wait_worker / merge_worker /
 *   submit_report / complete_task 等，且不再提供 submit_plan / report_review
 * - 总控 dispatch_worker → 子代理在独立 run 中完成工作并汇报 → wait_worker → list_workers →
 *   merge_worker → submit_report → complete_task 的完整链路
 * - submit_report 参数含裸控制字符时自动修复并成功保存汇报；随后 complete_task 完成并进入待验收
 * - complete_task 参数截断/非法 JSON 不执行工具、不把任务误标完成
 * - 旧 submit_plan / report_review 被编排器拒绝并回传结构化错误；不产生计划/评审/步骤/阶段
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
/** 本文件各用例创建的任务，用于 afterEach 收口残留运行。 */
const createdTaskIds: string[] = [];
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

function toolResponse(name: string, args: any, finishReason = 'tool_calls'): string {
  return rawToolResponse(name, JSON.stringify(args), finishReason);
}

function toolNames(payload: any): string[] {
  return (payload.tools || []).map((t: any) => t?.function?.name).filter(Boolean) as string[];
}

/** 每个场景可替换的 Mock 响应函数。 */
let onRequest: (payload: any, tools: string[]) => string = () => textResponse('结束。');

function coordinatorPayloads(): any[] {
  return requests.filter((p) => toolNames(p).includes('dispatch_worker'));
}

async function createAutoTask(title: string): Promise<string> {
  const created = await api('POST', '/tasks', {
    title,
    description: `端到端总控直驱测试：${title}`,
    agentId: 'builtin-assistant',
    workspaceId,
    boardId: 'board-default',
    isolation: false,
    autoFlow: true,
  });
  expect(created.status).toBe(201);
  createdTaskIds.push(created.data.task.id);
  return created.data.task.id;
}

async function waitWorkflow(taskId: string, pred: (w: any) => boolean, timeoutMs = 30000): Promise<any> {
  return waitFor(async () => {
    const res = await api('GET', `/tasks/${taskId}/workflow`);
    const w = res.data?.workflow;
    return w && pred(w) ? w : null;
  }, timeoutMs);
}

async function waitIdle(taskId: string, timeoutMs = 30000): Promise<any> {
  return waitWorkflow(taskId, (w) => !w.running, timeoutMs);
}

beforeAll(async () => {
  const tmpRoot = process.env.STARUP_TEST_TMP || os.tmpdir();
  fs.mkdirSync(tmpRoot, { recursive: true });
  tmpBase = fs.mkdtempSync(path.join(tmpRoot, 'starup-coordinator-'));
  dataDir = path.join(tmpBase, 'data');
  workspaceDir = path.join(tmpBase, 'workspace');
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.writeFileSync(path.join(workspaceDir, 'README.md'), '# coordinator execution test\n', 'utf8');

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
      const tools = toolNames(payload);
      let body: string;
      try {
        body = onRequest(payload, tools);
      } catch (e) {
        body = textResponse(`mock error: ${e instanceof Error ? e.message : String(e)}`);
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      res.end(body);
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

  const createdA = await api('POST', '/providers', {
    name: 'Mock Coordinator 64K',
    provider: 'deepseek',
    baseUrl: mockBase,
    apiKey: 'sk-mock-coordinator-test-a',
    models: [{ id: 'mock-chat', name: 'Mock Chat 64K', maxOutputTokens: 64000 }],
    defaultModel: 'mock-chat',
  });
  expect(createdA.status).toBe(201);
  providerA = createdA.data.provider.id;
  expect((await api('POST', `/providers/${providerA}/activate`, { model: 'mock-chat' })).status).toBe(200);

  const wsRes = await api('POST', '/workspaces', { path: workspaceDir, name: '总控直驱测试工作区' });
  expect(wsRes.status).toBe(201);
  workspaceId = wsRes.data.workspace.id;
});

afterEach(async () => {
  onRequest = () => textResponse('结束。');
  // 收口本用例创建但仍在运行的任务：避免残留总控 run 继续打 mock、污染后续用例计数与超时。
  for (const id of createdTaskIds) {
    try {
      if (runner.isSessionRunning(id)) runner.stopSession(id);
    } catch {
      /* ignore */
    }
  }
  for (const id of createdTaskIds) {
    const started = Date.now();
    while (runner.isSessionRunning(id) && Date.now() - started < 5000) await sleep(50);
  }
  createdTaskIds.length = 0;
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

test('总控启动后工具集切换为直驱工具；dispatch → worker 汇报 → wait/list → merge → submit_report → complete_task 全链路', async () => {
  requests.length = 0;
  const coordTools: string[][] = [];
  const workerTools: string[][] = [];
  let coordCalls = 0;
  let workerCalls = 0;

  onRequest = (payload, tools) => {
    if (tools.includes('dispatch_worker')) {
      coordTools.push(tools);
      coordCalls += 1;
      if (coordCalls === 1) {
        return toolResponse('dispatch_worker', { name: '实现文件', role: '编码子代理', task: '在任务工作目录创建 hello.txt，内容为 hello from worker。完成后汇报。' });
      }
      if (coordCalls === 2) return toolResponse('wait_worker', { timeout_seconds: 20 });
      if (coordCalls === 3) return toolResponse('list_workers', {});
      if (coordCalls === 4) {
        const m = JSON.stringify(payload.messages || []).match(/wrk-[0-9a-f]{8}/);
        expect(m).toBeTruthy();
        return toolResponse('merge_worker', { worker_id: m![0] });
      }
      if (coordCalls === 5) return toolResponse('submit_report', { title: '完成实现', summary: '已创建 hello.txt 并验证内容' });
      if (coordCalls === 6) return toolResponse('complete_task', { summary: '创建 hello.txt 并验证通过' });
      return textResponse('任务已完成，等待你验收。');
    }
    if (tools.includes('write') && tools.includes('edit') && tools.includes('bash')) {
      workerTools.push(tools);
      workerCalls += 1;
      if (workerCalls === 1) return toolResponse('write', { file_path: 'hello.txt', content: 'hello from worker\n' });
      return textResponse('已写入 hello.txt，内容为 hello from worker。');
    }
    return textResponse('结束。');
  };

  const taskId = await createAutoTask('总控直驱全链路');
  const wf = await waitWorkflow(
    taskId,
    // 等 run 真正结束：complete_task 之后总控还会再发一轮总结，不能只看落库谓词。
    (w) => !w.running && w.plan?.status === 'completed' && w.workers.length === 1 && w.workers[0].status === 'merged' && w.reports.length === 1
  );

  // 总控工具集：直驱工具齐全，不再暴露旧工作流工具
  expect(coordTools.length).toBeGreaterThanOrEqual(7);
  expect(coordTools[0]).toEqual(
    expect.arrayContaining([
      'read', 'write', 'edit', 'bash',
      'dispatch_worker', 'message_worker', 'wait_worker', 'list_workers', 'merge_worker', 'stop_worker',
      'submit_report', 'complete_task', 'save_artifact',
    ])
  );
  expect(coordTools[0]).not.toContain('submit_plan');
  expect(coordTools[0]).not.toContain('report_review');
  expect(coordinatorPayloads().some((p) => toolNames(p).includes('submit_plan'))).toBe(false);
  // 子代理 run 只拿基础工具，不暴露总控编排工具
  expect(workerTools.length).toBeGreaterThanOrEqual(2);
  expect(workerTools[0]).toEqual(expect.arrayContaining(['read', 'write', 'edit', 'bash']));
  for (const forbidden of ['dispatch_worker', 'merge_worker', 'complete_task', 'submit_report', 'submit_plan', 'report_review']) {
    expect(workerTools[0]).not.toContain(forbidden);
  }

  // 工作流视图：steps/phases 恒空，子代理与汇报落库
  expect(wf.phase).toBe('awaiting_acceptance');
  expect(wf.steps).toEqual([]);
  expect(wf.phases).toEqual([]);
  expect(wf.stepsTotal).toBe(0);
  expect(wf.stepsCompleted).toBe(0);
  expect(wf.activeStepTitle).toBeNull();
  const worker = wf.workers[0];
  expect(worker.name).toBe('实现文件');
  expect(worker.role).toBe('编码子代理');
  expect(worker.report).toContain('已写入 hello.txt');
  expect(worker.branch).toBeFalsy();
  expect(wf.reports[0].title).toBe('完成实现');
  expect(wf.reports[0].summary).toContain('hello.txt');
  expect(fs.readFileSync(path.join(workspaceDir, 'hello.txt'), 'utf8')).toBe('hello from worker\n');

  // 任务事件：派发 / 子代理完成汇报 / 合并 / 汇报 / 完成，且没有旧规划、评审事件
  const events = store.listTaskEvents(taskId);
  expect(events.some((e) => e.title.includes('派发子代理「实现文件」'))).toBe(true);
  expect(events.some((e) => e.title.includes('子代理「实现文件」完成并汇报'))).toBe(true);
  // 共享工作目录路径直接标记 merged，不产生 worker_merged 事件；子代理运行事件与汇报事件仍应落库
  expect(events.some((e) => e.payload?.kind === 'worker_event')).toBe(true);
  expect(events.some((e) => e.payload?.kind === 'report')).toBe(true);
  expect(events.some((e) => e.payload?.kind === 'task_completed')).toBe(true);
  expect(events.filter((e) => (['plan_submitted', 'review_submitted'] as string[]).includes(e.type as string))).toHaveLength(0);
  expect(store.listPlanSteps(taskId)).toEqual([]);
  expect(store.listPlanRevisions(taskId)).toEqual([]);

  // 现有接口读取一致
  const res = await api('GET', `/tasks/${taskId}/workflow`);
  expect(res.status).toBe(200);
  expect(res.data.workflow.workers).toHaveLength(1);
  expect(res.data.workflow.workers[0].status).toBe('merged');
});

test('submit_report 参数含裸控制字符自动修复并保存汇报；complete_task 正常收口，验收接口可用', async () => {
  requests.length = 0;
  let coordCalls = 0;
  const rawReportArgs = '{"title":"完成\t汇报","summary":"第一行\n第二行","body":"细节\t说明\n第二行"}';

  onRequest = (payload, tools) => {
    if (!tools.includes('dispatch_worker')) return textResponse('结束。');
    coordCalls += 1;
    if (coordCalls === 1) return rawToolResponse('submit_report', rawReportArgs);
    if (coordCalls === 2) {
      // 上一轮工具结果里应带有自动修复说明，且汇报工具确实成功执行
      const seen = JSON.stringify(payload.messages || []);
      expect(seen).toContain('已自动修复参数');
      expect(seen).toContain('已向用户收件箱提交汇报');
      return toolResponse('complete_task', { summary: '汇报完成并确认交付' });
    }
    return textResponse('已完成并汇报。');
  };

  const taskId = await createAutoTask('汇报参数容错');
  const wf = await waitWorkflow(taskId, (w) => !w.running && w.plan?.status === 'completed' && w.reports.length === 1);
  expect(wf.phase).toBe('awaiting_acceptance');
  expect(wf.reports[0].title).toContain('完成');
  expect(wf.reports[0].title).toContain('汇报');
  expect(wf.reports[0].summary).toContain('第一行');
  expect(wf.reports[0].summary).toContain('第二行');
  expect(wf.reports[0].body).toContain('细节');
  expect(wf.reports[0].body).toContain('说明');
  expect(wf.plan?.summary).toBe('汇报完成并确认交付');
  const completed = store.listTaskEvents(taskId).find((e) => e.payload?.kind === 'task_completed');
  expect(completed).toBeTruthy();
  expect(completed!.title).toBe('总控确认任务完成，等待用户验收');

  // 待验收阶段可正常验收；验收后进入已交付
  const inboxBefore = await api('GET', '/inbox');
  expect(inboxBefore.status).toBe(200);
  const inboxReports = (view: any) =>
    (view?.groups || [])
      .flatMap((g: any) => g.items || [])
      .filter((it: any) => it.group === 'report' && it.taskId === taskId);
  expect(inboxReports(inboxBefore.data)).toHaveLength(1);

  const accepted = await api('POST', `/tasks/${taskId}/workflow/accept`, {});
  expect(accepted.status).toBe(200);
  expect(accepted.data.workflow.plan.acceptedAt).toBeTruthy();
  expect(accepted.data.workflow.phase).toBe('delivered');

  // 验收通过后该任务的总控汇报标记已读并从收件箱消失（任务页的 reports 仍保留）
  expect(store.listReports(taskId)).toHaveLength(1);
  expect(store.listReports(taskId)[0].readAt).toBeTruthy();
  const inboxAfter = await api('GET', '/inbox');
  expect(inboxAfter.status).toBe(200);
  expect(inboxReports(inboxAfter.data)).toHaveLength(0);
  expect(accepted.data.workflow.reports).toHaveLength(1);
});

test('complete_task 参数被截断或为非法 JSON 时不执行工具、不把任务误标为完成', async () => {
  requests.length = 0;
  let coordCalls = 0;

  onRequest = (payload, tools) => {
    if (!tools.includes('dispatch_worker')) return textResponse('结束。');
    coordCalls += 1;
    if (coordCalls === 1) return rawToolResponse('complete_task', '{"summary": "还没写完', 'length');
    if (coordCalls === 2) {
      // 第一次非法参数不能把任务标完成
      expect(store.getTaskPlan(taskId)?.status).toBe('executing');
      return rawToolResponse('complete_task', '{"summary":', 'tool_calls');
    }
    if (coordCalls === 3) {
      const seen = JSON.stringify(payload.messages || []);
      expect(seen).toMatch(/工具参数在输出中被截断|工具参数不是合法的 JSON/);
      expect(store.getTaskPlan(taskId)?.status).toBe('executing');
      return textResponse('参数不完整，暂不完成任务。');
    }
    return textResponse('结束。');
  };

  const taskId = await createAutoTask('完成参数截断');
  // 真实新建任务初始阶段即执行中（phase=developing）；总控直驱时 plan.status 直接进入 executing
  await waitWorkflow(taskId, (w) => w.plan?.status === 'executing');
  // 让总控 run 完整跑完三轮
  await waitFor(async () => {
    const w = (await api('GET', `/tasks/${taskId}/workflow`)).data.workflow;
    return !w.running && coordCalls >= 3;
  });
  const wf = await waitIdle(taskId);
  expect(wf.plan?.status).toBe('executing');
  expect(store.listTaskEvents(taskId).some((e) => e.payload?.kind === 'task_completed')).toBe(false);
  expect(coordinatorPayloads().slice(0, 1)[0]).toBeTruthy();
});

test('旧 submit_plan / report_review 被编排器拒绝：回传结构化错误，不产生计划步骤、阶段或评审事件', async () => {
  requests.length = 0;
  let coordCalls = 0;

  onRequest = (payload, tools) => {
    if (!tools.includes('dispatch_worker')) return textResponse('结束。');
    coordCalls += 1;
    if (coordCalls === 1) {
      return toolResponse('submit_plan', {
        summary: '旧规划入口应被拒绝',
        steps: [
          {
            title: '不应存在的步骤',
            description: '旧计划残留',
            instruction: '写文件',
            agentId: 'builtin-assistant',
            dependsOn: [],
            acceptance: [],
          },
        ],
      });
    }
    if (coordCalls === 2) {
      const seen = JSON.stringify(payload.messages || []);
      expect(seen).toContain('不再使用计划审批');
      expect(seen).toContain('派发子代理');
      return toolResponse('report_review', { passed: true, summary: '旧评审入口应被拒绝' });
    }
    if (coordCalls === 3) {
      const seen = JSON.stringify(payload.messages || []);
      expect(seen).toContain('不再使用独立评审阶段');
      return textResponse('旧工具不可用，本轮结束。');
    }
    return textResponse('结束。');
  };

  const taskId = await createAutoTask('旧工具拒绝');
  const wf = await waitWorkflow(taskId, (w) => w.plan?.status === 'executing');
  await waitFor(async () => coordCalls >= 3, 30000);
  const idle = await waitIdle(taskId);

  expect(idle.plan?.status).toBe('executing');
  expect(idle.steps).toEqual([]);
  expect(idle.phases).toEqual([]);
  expect(idle.stepsTotal).toBe(0);
  expect(idle.workers).toEqual([]);
  expect(idle.reports).toEqual([]);
  expect(store.listPlanSteps(taskId)).toEqual([]);
  expect(store.listPlanRevisions(taskId)).toEqual([]);
  const events = store.listTaskEvents(taskId);
  expect(events.filter((e) => (['plan_submitted', 'review_submitted'] as string[]).includes(e.type as string))).toHaveLength(0);
  expect(events.filter((e) => (['plan', 'review'] as string[]).includes(e.phase as string))).toHaveLength(0);
  expect(events.some((e) => e.payload?.kind === 'task_completed')).toBe(false);
  // 旧工具从未进入总控工具集
  expect(coordinatorPayloads().every((p) => !toolNames(p).includes('submit_plan') && !toolNames(p).includes('report_review'))).toBe(true);
});
