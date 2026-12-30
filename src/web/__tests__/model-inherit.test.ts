/**
 * 模型一致性回归：任务与其全部子代理使用的模型必须与「开启任务的会话」一致。
 * - 创建任务（看板直接新建）：把当时的有效模型（全局默认）固化到任务行，之后切换全局默认不漂移；
 * - 对话转任务：会话显式选择的模型覆盖保留；会话未覆盖时固化当时全局默认；
 * - 任务子代理 worker（dispatch_worker）：继承任务会话的模型；
 * - delegate_task 只读子代理：继承父会话/任务模型；显式 agentId 的动态专家仍按自身绑定模型（有意例外）。
 * 不调用真实大模型（只读子代理用本地 OpenAI 兼容 SSE Mock），不访问外网。
 */
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { WebStore } from '../store';
import { McpManager } from '../mcp';
import { WebRunner } from '../runner';
import { WorkflowOrchestrator } from '../orchestrator';
import { activateProvider, createProvider, deleteProvider, resolveEffectiveModel, updateProvider } from '../providers';

jest.setTimeout(60000);

const EXPERT_PROMPT =
  '你是只读调研子代理：只读阅读 README.md 并给出带证据的结论，不修改任何文件，不执行命令，结论需注明依据行号。';

let tmpRoot = '';
let mockServer: http.Server;
let mockPort = 0;
const llmRequests: any[] = [];
const cleanups: Array<() => void | Promise<void>> = [];

function sseText(text: string): string {
  return (
    `data: ${JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: null }] })}\n\n` +
    `data: ${JSON.stringify({
      choices: [{ delta: {}, finish_reason: 'stop' }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    })}\n\n` +
    'data: [DONE]\n\n'
  );
}

beforeAll(async () => {
  tmpRoot = fs.mkdtempSync(path.join(process.env.STARUP_TEST_TMP || os.tmpdir(), 'starup-model-inherit-'));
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
      llmRequests.push(payload);
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      res.end(sseText('只读结论：README.md:1 已核对（MODEL_INHERIT_OK）。'));
    });
  });
  await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', () => resolve()));
  mockPort = (mockServer.address() as any).port;
});

afterEach(async () => {
  while (cleanups.length) {
    try {
      await cleanups.pop()!();
    } catch {
      /* ignore */
    }
  }
});

afterAll(async () => {
  await new Promise<void>((resolve) => {
    try {
      mockServer.close(() => resolve());
      (mockServer as any).closeAllConnections?.();
    } catch {
      resolve();
    }
  });
  try {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
});

interface Env {
  store: WebStore;
  runner: WebRunner;
  cwd: string;
  workspaceId: string;
  p1: { id: string };
  p2: { id: string };
}

function setup(label: string): Env {
  const dir = fs.mkdtempSync(path.join(tmpRoot, `${label}-`));
  const cwd = path.join(dir, 'workspace');
  fs.mkdirSync(cwd, { recursive: true });
  fs.writeFileSync(path.join(cwd, 'README.md'), 'MODEL_INHERIT_OK\n', 'utf8');
  const store = new WebStore(path.join(dir, 'data'));
  const mcp = new McpManager(store, () => undefined);
  const runner = new WebRunner(store, mcp, () => undefined);
  cleanups.push(async () => {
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
    try {
      store.close();
    } catch {
      /* ignore */
    }
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      /* ignore */
    }
  });
  const baseUrl = `http://127.0.0.1:${mockPort}/v1`;
  const p1 = createProvider(store, {
    name: '继承测试-模型A',
    provider: 'deepseek',
    baseUrl,
    apiKey: 'sk-model-inherit-a',
    models: [{ id: 'model-a', name: 'Model A' }],
    defaultModel: 'model-a',
  });
  const p2 = createProvider(store, {
    name: '继承测试-模型B',
    provider: 'deepseek',
    baseUrl,
    apiKey: 'sk-model-inherit-b',
    models: [{ id: 'model-b', name: 'Model B' }],
    defaultModel: 'model-b',
  });
  const workspaceId = `ws-${label}`;
  store.insertWorkspace({
    id: workspaceId,
    name: `继承测试工作区 ${label}`,
    path: cwd,
    baseBranch: null,
    color: '#2c5f63',
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });
  return { store, runner, cwd, workspaceId, p1, p2 };
}

test('createTask：把创建时的有效模型（全局默认）固化到任务行，之后切换全局默认不漂移', async () => {
  const { store, runner, workspaceId, p1, p2 } = setup('create-task');
  activateProvider(store, p1.id, 'model-a');
  const created = await runner.createTask({
    workspaceId,
    title: '固化模型任务',
    // 不传 description：避免创建任务时触发后台运行，干扰模型请求断言
    description: '',
    isolation: false,
    autoFlow: false,
  });
  const taskId = created.task.id;
  const row = store.getSessionRow(taskId)!;
  expect(row.modelConfigId).toBe(p1.id);
  expect(row.modelId).toBe('model-a');

  // 切换全局默认后，任务会话仍使用开启它时的模型
  activateProvider(store, p2.id, 'model-b');
  const eff = resolveEffectiveModel(store, store.getSessionRow(taskId)!);
  expect(eff?.record.id).toBe(p1.id);
  expect(eff?.model).toBe('model-a');
  expect(eff?.source).toBe('session');
});

test('对话转任务：会话显式选择的模型覆盖被保留为任务模型', async () => {
  const { store, runner, workspaceId, p2 } = setup('chat-override');
  const chat = await runner.createChatSession({ workspaceId, isolation: false });
  await runner.setSessionModel(chat.id, { configId: p2.id, model: 'model-b' });
  const started = await runner.startTaskFromChat(chat.id, {
    title: '带模型覆盖的任务',
    goal: '目标',
    autoStart: false,
  });
  expect(started.task.id).toBe(chat.id);
  const row = store.getSessionRow(chat.id)!;
  expect(row.kind).toBe('task');
  expect(row.taskStatus).toBe('in_progress');
  expect(row.modelConfigId).toBe(p2.id);
  expect(row.modelId).toBe('model-b');
  expect(resolveEffectiveModel(store, row)?.model).toBe('model-b');
});

test('对话转任务：会话未显式选模型时固化当时全局默认，之后切换全局默认不漂移', async () => {
  const { store, runner, workspaceId, p1, p2 } = setup('chat-default');
  activateProvider(store, p1.id, 'model-a');
  const chat = await runner.createChatSession({ workspaceId, isolation: false });
  const started = await runner.startTaskFromChat(chat.id, {
    title: '默认模型任务',
    goal: '目标',
    autoStart: false,
  });
  const row = store.getSessionRow(started.task.id)!;
  expect(row.modelConfigId).toBe(p1.id);
  expect(row.modelId).toBe('model-a');

  activateProvider(store, p2.id, 'model-b');
  expect(resolveEffectiveModel(store, store.getSessionRow(started.task.id)!)?.model).toBe('model-a');
});

test('dispatch_worker：worker 会话继承任务会话的模型（任务有覆盖时与任务一致）', async () => {
  const { store, runner, workspaceId, p1, p2 } = setup('worker');
  activateProvider(store, p1.id, 'model-a');
  const created = await runner.createTask({
    workspaceId,
    title: 'worker 继承任务模型',
    // 不传 description：避免创建任务时触发后台运行，干扰模型请求断言
    description: '',
    isolation: false,
    autoFlow: false,
  });
  const taskId = created.task.id;
  await runner.setSessionModel(taskId, { configId: p2.id, model: 'model-b' });
  const orch = new WorkflowOrchestrator(store, runner);
  // 不真正调用模型：worker 回合用桩结果替身，只验证会话创建时继承的模型
  (runner as any).runWorkflowTurn = async () => ({
    runId: 'run-stub',
    result: Promise.resolve({ status: 'completed' as const }),
  });
  const hooks = runner.workflowHooks!;
  const taskRow = store.getSessionRow(taskId)!;
  const dispatched = await hooks.dispatchWorker!(
    { taskId, runId: 'run-1', agentId: 'builtin-assistant', stageId: taskRow.taskStatus, stepId: null },
    { name: '实现', role: '实现子代理', task: '做一个示例改动' }
  );
  expect(dispatched.success).toBe(true);
  const workers = orch.getWorkflow(taskId).workers;
  expect(workers).toHaveLength(1);
  const sessionId = workers[0].sessionId!;
  expect(sessionId).toBeTruthy();
  const workerRow = store.getSessionRow(sessionId)!;
  expect(workerRow.kind).toBe('step');
  expect(workerRow.modelConfigId).toBe(p2.id);
  expect(workerRow.modelId).toBe('model-b');
  const eff = resolveEffectiveModel(store, workerRow);
  expect(eff?.record.id).toBe(p2.id);
  expect(eff?.model).toBe('model-b');

  // 历史任务（无固化覆盖）时 worker 取任务此刻的有效模型（切换后的全局默认）
  activateProvider(store, p1.id, 'model-a');
  const legacy = await runner.createTask({
    workspaceId,
    title: '历史任务无固化',
    description: '',
    isolation: false,
    autoFlow: false,
  });
  const legacyId = legacy.task.id;
  // 模拟旧版本创建、没有模型固化的任务行
  store.updateSession(legacyId, { modelConfigId: null, modelId: null, updatedAt: Date.now() });
  const legacyRow = store.getSessionRow(legacyId)!;
  const h2 = runner.workflowHooks!;
  const d2 = await h2.dispatchWorker!(
    { taskId: legacyId, runId: 'run-2', agentId: 'builtin-assistant', stageId: legacyRow.taskStatus, stepId: null },
    { name: '实现', role: '实现子代理', task: '历史任务的示例改动' }
  );
  expect(d2.success).toBe(true);
  const w2 = orch.getWorkflow(legacyId).workers;
  const w2Row = store.getSessionRow(w2[0].sessionId!)!;
  expect(w2Row.modelConfigId).toBe(p1.id);
  expect(w2Row.modelId).toBe('model-a');
});

test('delegate_task：只读子代理继承任务会话模型（任务 → 子代理一致）', async () => {
  const { store, runner, workspaceId, p1, p2 } = setup('delegate');
  activateProvider(store, p1.id, 'model-a');
  const created = await runner.createTask({
    workspaceId,
    title: '委派继承模型',
    // 不传 description：避免创建任务时触发后台运行，干扰模型请求断言
    description: '',
    isolation: false,
    autoFlow: false,
  });
  const taskId = created.task.id;
  await runner.setSessionModel(taskId, { configId: p2.id, model: 'model-b' });
  const parentRow = store.getSessionRow(taskId)!;
  llmRequests.length = 0;
  const res = await (runner as any).delegateTask(
    parentRow,
    { label: '只读核对', task: '只读核对 README.md 并给出结论', systemPrompt: EXPERT_PROMPT },
    undefined,
    new AbortController().signal
  );
  expect(res.success).toBe(true);
  expect(res.meta?.childModel).toBe('model-b');
  const child = store.getSessionRow(res.meta.childSessionId)!;
  expect(child.kind).toBe('step');
  expect(child.modelConfigId).toBe(p2.id);
  expect(child.modelId).toBe('model-b');
  expect(resolveEffectiveModel(store, child)?.model).toBe('model-b');
  expect(llmRequests.length).toBeGreaterThanOrEqual(1);
  for (const payload of llmRequests) expect(payload.model).toBe('model-b');
});

test('delegate_task：显式传 agentId 的动态专家仍使用其绑定模型（有意例外，不被任务模型覆盖）', async () => {
  const { store, runner, workspaceId, p1, p2 } = setup('delegate-agent');
  activateProvider(store, p1.id, 'model-a');
  const created = await runner.createTask({
    workspaceId,
    title: '委派显式专家',
    description: '任务描述',
    isolation: false,
    autoFlow: false,
  });
  const taskId = created.task.id;
  await runner.setSessionModel(taskId, { configId: p2.id, model: 'model-b' });
  const now = Date.now();
  store.insertAgent({
    id: 'dyn-bound-expert',
    name: '绑定模型的动态专家',
    description: '测试用动态专家（绑定模型 A）',
    icon: '✦',
    color: '#123456',
    systemPrompt: EXPERT_PROMPT,
    modelConfigId: p1.id,
    modelId: 'model-a',
    enabled: true,
    mcpServerIds: [],
    builtin: false,
    roleKey: 'dyn-bound-expert',
    origin: 'dynamic',
    sourceTaskId: taskId,
    createdAt: now,
    updatedAt: now,
  });
  const parentRow = store.getSessionRow(taskId)!;
  llmRequests.length = 0;
  const res = await (runner as any).delegateTask(
    parentRow,
    { label: '绑定专家', task: '只读核对 README.md 并给出结论', agentId: 'dyn-bound-expert' },
    undefined,
    new AbortController().signal
  );
  expect(res.success).toBe(true);
  expect(res.meta?.childModel).toBe('model-a');
  const child = store.getSessionRow(res.meta.childSessionId)!;
  expect(child.agentId).toBe('dyn-bound-expert');
  expect(child.modelConfigId).toBeNull();
  expect(child.modelId).toBeNull();
  expect(llmRequests.length).toBeGreaterThanOrEqual(1);
  for (const payload of llmRequests) expect(payload.model).toBe('model-a');
});

test('子代理模型：绑定后 delegate_task 只读子代理（不传 agentId）用绑定模型，任务本身模型不变', async () => {
  const { store, runner, workspaceId, p1, p2 } = setup('delegate-subagent');
  activateProvider(store, p1.id, 'model-a');
  const created = await runner.createTask({
    workspaceId,
    title: '委派使用子代理模型',
    // 不传 description：避免创建任务时触发父会话运行，干扰模型请求断言
    description: '',
    isolation: false,
    autoFlow: false,
  });
  const taskId = created.task.id;
  await runner.setSessionModel(taskId, { configId: p2.id, model: 'model-b' });
  // 子代理模型绑定到 p1/model-a（与任务模型 p2/model-b 不同）
  store.setSetting('subagent_model_config_id', p1.id);
  store.setSetting('subagent_model_id', 'model-a');
  const parentRow = store.getSessionRow(taskId)!;

  // requestedSystemPrompt 分支
  llmRequests.length = 0;
  const res = await (runner as any).delegateTask(
    parentRow,
    { label: '只读核对', task: '只读核对 README.md 并给出结论', systemPrompt: EXPERT_PROMPT },
    undefined,
    new AbortController().signal
  );
  expect(res.success).toBe(true);
  expect(res.meta?.childModel).toBe('model-a');
  const child = store.getSessionRow(res.meta.childSessionId)!;
  expect(child.modelConfigId).toBe(p1.id);
  expect(child.modelId).toBe('model-a');
  expect(resolveEffectiveModel(store, child)?.model).toBe('model-a');
  expect(llmRequests.length).toBeGreaterThanOrEqual(1);
  for (const payload of llmRequests) expect(payload.model).toBe('model-a');

  // 默认分支（不传 agentId 也不传 systemPrompt）
  llmRequests.length = 0;
  const res2 = await (runner as any).delegateTask(
    parentRow,
    { label: '默认分支核对', task: '只读核对 README.md 并给出结论' },
    undefined,
    new AbortController().signal
  );
  expect(res2.success).toBe(true);
  expect(res2.meta?.childModel).toBe('model-a');
  const child2 = store.getSessionRow(res2.meta.childSessionId)!;
  expect(child2.modelConfigId).toBe(p1.id);
  expect(child2.modelId).toBe('model-a');
  expect(llmRequests.length).toBeGreaterThanOrEqual(1);
  for (const payload of llmRequests) expect(payload.model).toBe('model-a');

  // 任务本身模型不变
  const taskRow = store.getSessionRow(taskId)!;
  expect(taskRow.modelConfigId).toBe(p2.id);
  expect(taskRow.modelId).toBe('model-b');
});

test('子代理模型：绑定后 dispatch_worker 创建的 worker 会话用绑定模型', async () => {
  const { store, runner, workspaceId, p1, p2 } = setup('worker-subagent');
  activateProvider(store, p1.id, 'model-a');
  const created = await runner.createTask({
    workspaceId,
    title: 'worker 使用子代理模型',
    // 不传 description：避免创建任务时触发父会话运行，干扰模型请求断言
    description: '',
    isolation: false,
    autoFlow: false,
  });
  const taskId = created.task.id;
  // 子代理模型绑定到 p2/model-b（与任务模型 p1/model-a 不同）
  store.setSetting('subagent_model_config_id', p2.id);
  store.setSetting('subagent_model_id', 'model-b');
  const orch = new WorkflowOrchestrator(store, runner);
  (runner as any).runWorkflowTurn = async () => ({
    runId: 'run-stub',
    result: Promise.resolve({ status: 'completed' as const }),
  });
  const hooks = runner.workflowHooks!;
  const taskRow = store.getSessionRow(taskId)!;
  const dispatched = await hooks.dispatchWorker!(
    { taskId, runId: 'run-1', agentId: 'builtin-assistant', stageId: taskRow.taskStatus, stepId: null },
    { name: '实现', role: '实现子代理', task: '做一个示例改动' }
  );
  expect(dispatched.success).toBe(true);
  const workers = orch.getWorkflow(taskId).workers;
  expect(workers).toHaveLength(1);
  const workerRow = store.getSessionRow(workers[0].sessionId!)!;
  expect(workerRow.kind).toBe('step');
  expect(workerRow.modelConfigId).toBe(p2.id);
  expect(workerRow.modelId).toBe('model-b');
  expect(resolveEffectiveModel(store, workerRow)?.model).toBe('model-b');
  // 任务本身模型不变
  const afterTask = store.getSessionRow(taskId)!;
  expect(afterTask.modelConfigId).toBe(p1.id);
  expect(afterTask.modelId).toBe('model-a');
});

test('子代理模型：绑定失效（模型被移除或配置被删除）时 delegate_task 回退继承任务模型', async () => {
  const { store, runner, workspaceId, p1, p2 } = setup('delegate-subagent-fallback');
  activateProvider(store, p2.id, 'model-b');
  const created = await runner.createTask({
    workspaceId,
    title: '委派回退继承',
    // 不传 description：避免创建任务时触发父会话运行，干扰模型请求断言
    description: '',
    isolation: false,
    autoFlow: false,
  });
  const taskId = created.task.id;
  store.setSetting('subagent_model_config_id', p1.id);
  store.setSetting('subagent_model_id', 'model-a');
  const parentRow = store.getSessionRow(taskId)!;
  const delegateOnce = async (label: string) => {
    llmRequests.length = 0;
    const res = await (runner as any).delegateTask(
      parentRow,
      { label, task: '只读核对 README.md 并给出结论', systemPrompt: EXPERT_PROMPT },
      undefined,
      new AbortController().signal
    );
    expect(res.success).toBe(true);
    return { res, child: store.getSessionRow(res.meta.childSessionId)! };
  };

  // 绑定有效：用绑定模型 model-a
  const bound = await delegateOnce('绑定有效');
  expect(bound.res.meta?.childModel).toBe('model-a');
  expect(bound.child.modelConfigId).toBe(p1.id);
  expect(bound.child.modelId).toBe('model-a');
  for (const payload of llmRequests) expect(payload.model).toBe('model-a');

  // 模型被移除：回退继承任务模型 model-b
  updateProvider(store, p1.id, { models: [{ id: 'model-other', name: 'Other' }], defaultModel: 'model-other' });
  const removed = await delegateOnce('模型被移除');
  expect(removed.res.meta?.childModel).toBe('model-b');
  expect(removed.child.modelConfigId).toBe(p2.id);
  expect(removed.child.modelId).toBe('model-b');
  for (const payload of llmRequests) expect(payload.model).toBe('model-b');

  // 配置被删除：同样回退继承任务模型 model-b
  deleteProvider(store, p1.id);
  const deleted = await delegateOnce('配置被删除');
  expect(deleted.res.meta?.childModel).toBe('model-b');
  expect(deleted.child.modelConfigId).toBe(p2.id);
  expect(deleted.child.modelId).toBe('model-b');
  for (const payload of llmRequests) expect(payload.model).toBe('model-b');
});
