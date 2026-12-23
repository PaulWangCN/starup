/**
 * 研发流水线自动编排的端到端测试：真实 WebRunner + WorkflowOrchestrator + SQLite，
 * 只把大模型替换成本地 OpenAI 兼容 SSE Mock，不访问外网。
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

jest.setTimeout(90000);

let tmpBase = '';
let dataDir = '';
let workspaceDir = '';
let store: WebStore;
let mcp: McpManager;
let runner: WebRunner;
let server: http.Server;
let mockServer: http.Server;
let base = '';
let providerId = '';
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

function sse(res: http.ServerResponse, chunks: any[]): void {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
  for (const chunk of chunks) {
    res.write(`data: ${JSON.stringify(chunk)}\n\n`);
  }
  res.write('data: [DONE]\n\n');
  res.end();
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

function sseResponse(chunks: any[]) {
  return chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n';
}

function decide(payload: any): string {
  const tools: string[] = (payload.tools || []).map((t: any) => t?.function?.name).filter(Boolean);
  const messages: any[] = payload.messages || [];
  const last = messages[messages.length - 1];
  const lastRole = last?.role;
  if (tools.includes('submit_plan')) {
    if (lastRole === 'tool') return textResponse('计划已提交。');
    return toolResponse('submit_plan', {
      summary: '端到端测试计划：生成一个说明文件，再做测试与复查。',
      steps: [
        {
          title: '创建说明文件',
          description: '在任务工作目录创建工作流程说明文件',
          instruction: '调用 write_file 创建 WORKFLOW_DONE.md，内容为 done。',
          agentId: 'builtin-assistant',
          dependsOn: [],
          acceptance: ['WORKFLOW_DONE.md 存在且内容为 done'],
        },
      ],
    });
  }
  if (tools.includes('report_review')) {
    if (lastRole === 'tool') return textResponse('验收结论已提交。');
    return toolResponse('report_review', { passed: true, summary: '已核对文件写入结果，验收通过。', issues: [] });
  }
  if (lastRole === 'tool') return textResponse('步骤完成：已创建 WORKFLOW_DONE.md，并确认内容为 done。');
  return toolResponse('write_file', { path: 'WORKFLOW_DONE.md', content: 'done\n' });
}

beforeAll(async () => {
  const tmpRoot = process.env.STARUP_TEST_TMP || os.tmpdir();
  fs.mkdirSync(tmpRoot, { recursive: true });
  tmpBase = fs.mkdtempSync(path.join(tmpRoot, 'starup-workflow-'));
  dataDir = path.join(tmpBase, 'data');
  workspaceDir = path.join(tmpBase, 'workspace');
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.writeFileSync(path.join(workspaceDir, 'README.md'), '# workflow test\n', 'utf8');
  // 工作区是一个 Git 仓库时，编排器每一步前后会自动保存检查点；这里用于端到端验证。
  execFileSync('git', ['init'], { cwd: workspaceDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'core.autocrlf', 'false'], { cwd: workspaceDir, stdio: 'ignore' });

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
  try {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
});

test('看板与内置角色种子、Agent 模板与看板 CRUD 生效', async () => {
  const boardRes = await api('GET', '/boards');
  expect(boardRes.status).toBe(200);
  const boards = boardRes.data.boards;
  expect(boards.length).toBeGreaterThanOrEqual(1);
  const def = boards.find((b: any) => b.isDefault) ?? boards[0];
  expect(def.stages.map((s: any) => s.kind)).toEqual(
    expect.arrayContaining(['discussion', 'planning', 'execution', 'review', 'testing', 'done', 'cancelled'])
  );
  expect(def.coordinatorAgentId).toBe('builtin-assistant');
  expect(def.agentIds).toEqual(expect.arrayContaining(['builtin-assistant', 'builtin-qa-engineer']));
  expect(def.agentIds.length).toBeLessThanOrEqual(2);
  expect(def.autoFlow).toBe(true);
  expect(def.planApproval).toBe('always');

  const agents = await api('GET', '/agents');
  expect(agents.status).toBe(200);
  const list = agents.data.agents;
  for (const id of ['builtin-assistant', 'builtin-product-manager', 'builtin-architect', 'builtin-frontend-engineer', 'builtin-backend-engineer', 'builtin-qa-engineer', 'builtin-security-engineer']) {
    expect(list.some((a: any) => a.id === id && a.builtin)).toBe(true);
  }

  const tpl = await api('GET', '/agent-templates');
  expect(tpl.status).toBe(200);
  expect(tpl.data.templates.map((t: any) => t.key)).toEqual(expect.arrayContaining(['assistant', 'backend-engineer', 'qa-engineer']));
  expect(JSON.stringify(tpl.data)).not.toContain('apiKey');

  // 看板 CRUD 与自定义阶段
  const newBoard = await api('POST', '/boards', {
    name: '测试看板',
    autoFlow: false,
  });
  expect(newBoard.status).toBe(201);
  const boardId = newBoard.data.board.id;
  const renamed = await api('PUT', `/boards/${boardId}`, { name: '测试看板改名' });
  expect(renamed.status).toBe(200);
  expect(renamed.data.board.name).toBe('测试看板改名');
  const del = await api('DELETE', `/boards/${boardId}`);
  expect(del.status).toBe(200);
  const gone = await api('GET', `/boards/${boardId}`);
  expect(gone.status).toBe(404);
});

test('任务自动编排：规划 → 执行步骤 → 人工确认门 → 双阶段验收 → 完成', async () => {
  const wsRes = await api('POST', '/workspaces', { path: workspaceDir, name: '流程测试工作区' });
  expect(wsRes.status).toBe(201);
  const workspaceId = wsRes.data.workspace.id;
  const boardId = 'board-default';

  const created = await api('POST', '/tasks', {
    title: '自动流转测试任务',
    description: '创建一个说明文件并验收',
    agentId: 'builtin-assistant',
    workspaceId,
    boardId,
    isolation: false,
    autoFlow: true,
  });
  expect(created.status).toBe(201);
  const taskId = created.data.task.id;
  expect(created.data.task.task.status).toBe('discussion');
  expect(created.data.task.autoFlow).toBe(true);

  // 自动从需求澄清进入规划；计划生成后停在「计划待确认」，不会直接改代码
  const pending = await waitFor(async () => {
    const w = (await api('GET', `/tasks/${taskId}/workflow`)).data.workflow;
    return w && w.plan && w.plan.pauseKind === 'plan_review' && w.currentStage?.kind === 'planning' ? w : null;
  }, 30000);
  expect(pending.plan.status).toBe('paused');
  expect(pending.plan.approvedAt).toBeNull();
  expect(pending.plan.summary).toContain('端到端测试计划');
  expect(pending.steps.length).toBe(1);
  expect(pending.steps[0].status).toBe('pending');
  expect(pending.steps[0].agentId).toBe('builtin-assistant');
  expect(fs.existsSync(path.join(workspaceDir, 'WORKFLOW_DONE.md'))).toBe(false);
  expect(pending.artifacts.some((a: any) => a.type === 'plan')).toBe(true);
  expect(pending.runs.some((r: any) => r.kind === 'plan' && r.status === 'completed')).toBe(true);
  expect(pending.canStart).toBe(true);
  expect(pending.canPause).toBe(false);
  expect(pending.phase).toBe('plan_review');
  expect(pending.waitingOnYou).toBe(true);
  expect(requests.length).toBeGreaterThanOrEqual(1);

  // 计划版本快照
  const revs = await api('GET', `/tasks/${taskId}/plan/revisions`);
  expect(revs.status).toBe(200);
  expect(revs.data.revisions.some((r: any) => r.kind === 'submitted' && r.version === pending.plan.version)).toBe(true);
  const submittedArtifact = pending.artifacts.find((a: any) => a.type === 'plan');
  expect(submittedArtifact.content).toContain('创建说明文件');

  // 用户编辑计划：标题、说明、验收标准可改，版本递增并留存快照
  const edited = await api('PUT', `/tasks/${taskId}/plan`, {
    comment: '补充一个更清晰的标题',
    steps: pending.steps.map((s: any) => ({
      id: s.id,
      title: '创建说明文件（已确认）',
      description: s.description,
      instruction: s.instruction,
      agentId: s.agentId,
      acceptance: s.acceptance,
    })),
  });
  expect(edited.status).toBe(200);
  expect(edited.data.workflow.plan.version).toBe(pending.plan.version + 1);
  expect(edited.data.workflow.steps[0].title).toBe('创建说明文件（已确认）');
  expect(edited.data.workflow.steps[0].status).toBe('pending');
  expect(edited.data.workflow.plan.pauseKind).toBe('plan_review');

  // 任务详情附带工作流摘要：仍停在计划待确认
  const detail = await api('GET', `/sessions/${taskId}`);
  expect(detail.status).toBe(200);
  expect(detail.data.session.workflow).toBeTruthy();
  expect(detail.data.session.workflow.stepsTotal).toBe(1);
  expect(detail.data.session.workflow.stepsCompleted).toBe(0);
  expect(detail.data.session.workflow.phase).toBe('plan_review');
  expect(detail.data.session.task.waitingOnYou).toBe(true);

  // 人工批准计划：执行 → QA 验收 → 交付检查 → 自动完成（待你验收）
  const approved = await api('POST', `/tasks/${taskId}/plan/approve`);
  expect(approved.status).toBe(200);
  const done = await waitFor(async () => {
    const w = (await api('GET', `/tasks/${taskId}/workflow`)).data.workflow;
    return w && w.plan && w.plan.status === 'completed' && w.currentStage?.kind === 'done' ? w : null;
  }, 30000);
  expect(done.currentStage.kind).toBe('done');
  expect(done.plan.pauseKind).toBeNull();
  expect(done.plan.approvedAt).toBeGreaterThan(0);
  expect(done.phase).toBe('awaiting_acceptance');
  expect(done.acceptedAt).toBeNull();
  expect(fs.readFileSync(path.join(workspaceDir, 'WORKFLOW_DONE.md'), 'utf8')).toBe('done\n');
  const kinds = done.runs.map((r: any) => `${r.kind}:${r.stageId}:${r.status}`);
  expect(kinds).toEqual(
    expect.arrayContaining([
      'plan:todo:completed',
      'step:in_progress:completed',
      'review:to_test:completed',
      'review:testing:completed',
    ])
  );

  // 统一任务事件流：计划提交/编辑/批准/步骤/验收都有记录
  const evs = await api('GET', `/tasks/${taskId}/events`);
  expect(evs.status).toBe(200);
  const types = evs.data.events.map((e: any) => e.type);
  expect(types).toEqual(
    expect.arrayContaining([
      'task_created',
      'plan_submitted',
      'plan_edited',
      'plan_approved',
      'step_started',
      'step_finished',
      'review_submitted',
      'stage_changed',
    ])
  );

  // 验收：只有用户显式接受后才进入「已交付」
  const inboxBefore = await api('GET', '/inbox');
  expect(inboxBefore.data.groups.find((g: any) => g.key === 'acceptance').items.some((i: any) => i.taskId === taskId)).toBe(true);
  const accepted = await api('POST', `/tasks/${taskId}/accept`);
  expect(accepted.status).toBe(200);
  expect(accepted.data.workflow.phase).toBe('delivered');
  expect(accepted.data.workflow.acceptedAt).toBeGreaterThan(0);
  const inboxAfter = await api('GET', '/inbox');
  expect(inboxAfter.data.groups.find((g: any) => g.key === 'acceptance').items.some((i: any) => i.taskId === taskId)).toBe(false);

  // 任务会话消息里保留任务完成后会话可继续聊（任务仍在，状态为 done）
  const finalDetail = await api('GET', `/sessions/${taskId}`);
  expect(finalDetail.data.session.task.status).toBe('done');
  expect(finalDetail.data.session.workflow.status).toBe('completed');

  // 2.3 检查点：步骤先后自动留档、不动 HEAD；回滚能恢复文件并删除检查点之后的多余改动；
  // 回滚前自动备份，使回滚本身也可撤销。
  const auto = done.checkpoints ?? [];
  const before = auto.find((c: any) => c.kind === 'before_step');
  const after = auto.find((c: any) => c.kind === 'after_step');
  expect(before).toBeTruthy();
  expect(after).toBeTruthy();
  expect(before.completedThrough).toBe(0);
  expect(after.completedThrough).toBe(1);
  expect(after.files).toEqual(expect.arrayContaining(['WORKFLOW_DONE.md']));
  expect(after.commit).not.toBe(before.commit);
  const branchBefore = execFileSync('git', ['symbolic-ref', '--short', 'HEAD'], { cwd: workspaceDir, encoding: 'utf8' }).trim();
  const manual = await api('POST', `/tasks/${taskId}/checkpoints`, { label: '验收后手动快照' });
  expect(manual.status).toBe(201);
  const manualCp = manual.data.workflow.checkpoints.find((c: any) => c.label === '验收后手动快照');
  expect(manualCp.kind).toBe('manual');
  fs.writeFileSync(path.join(workspaceDir, 'WORKFLOW_DONE.md'), 'broken later change\n');
  fs.writeFileSync(path.join(workspaceDir, 'LATER_EXTRA.md'), 'should be removed\n');
  const rolled = await api('POST', `/tasks/${taskId}/checkpoints/${manualCp.id}/rollback`);
  expect(rolled.status).toBe(200);
  expect(fs.readFileSync(path.join(workspaceDir, 'WORKFLOW_DONE.md'), 'utf8')).toBe('done\n');
  expect(fs.existsSync(path.join(workspaceDir, 'LATER_EXTRA.md'))).toBe(false);
  expect(execFileSync('git', ['symbolic-ref', '--short', 'HEAD'], { cwd: workspaceDir, encoding: 'utf8' }).trim()).toBe(branchBefore);
  expect(rolled.data.workflow.plan.status).toBe('paused');
  expect(rolled.data.workflow.currentStage.kind).toBe('execution');
  const backup = rolled.data.workflow.checkpoints.find((c: any) => c.kind === 'pre_rollback');
  expect(backup).toBeTruthy();
  expect(rolled.data.workflow.checkpoints.some((c: any) => c.id === manualCp.id)).toBe(true);
  const restoreRollback = await api('POST', `/tasks/${taskId}/checkpoints/${backup.id}/rollback`);
  expect(restoreRollback.status).toBe(200);
  expect(fs.readFileSync(path.join(workspaceDir, 'WORKFLOW_DONE.md'), 'utf8')).toBe('broken later change\n');
  expect(fs.existsSync(path.join(workspaceDir, 'LATER_EXTRA.md'))).toBe(true);
  const checkpointEvents = (await api('GET', `/tasks/${taskId}/events`)).data.events.map((e: any) => e.type);
  expect(checkpointEvents).toEqual(expect.arrayContaining(['checkpoint_created', 'checkpoint_restored']));

  // 历史记录包含自动流转过程
  const history = await api('GET', `/tasks/${taskId}/history`);
  expect(history.status).toBe(200);
  const toStatuses = history.data.history.map((h: any) => h.toStatus);
  expect(toStatuses).toEqual(expect.arrayContaining(['in_progress', 'to_test', 'testing', 'done']));
});

test('任务取消：停止自动流程并移动到取消阶段', async () => {
  const wsList = await api('GET', '/workspaces');
  const ws = wsList.data.workspaces.find((w: any) => w.name === '流程测试工作区');
  expect(ws).toBeTruthy();
  const created = await api('POST', '/tasks', {
    title: '取消测试任务',
    description: '等待取消',
    agentId: 'builtin-assistant',
    workspaceId: ws.id,
    isolation: false,
    autoFlow: false,
  });
  expect(created.status).toBe(201);
  const taskId = created.data.task.id;
  const canceled = await api('POST', `/tasks/${taskId}/workflow/cancel`);
  expect(canceled.status).toBe(200);
  const wfc = await waitFor(async () => {
    const w = (await api('GET', `/tasks/${taskId}/workflow`)).data.workflow;
    return w && w.currentStage?.kind === 'cancelled' && !w.running ? w : null;
  }, 15000);
  expect(wfc.plan?.status ?? 'cancelled').toBe('cancelled');
  expect(wfc.canCancel).toBe(false);
  const detail = await api('GET', `/sessions/${taskId}`);
  expect(detail.data.session.task.status).toBe('cancelled');
});

test('无效配置不产生脏任务：未知看板、看板外 Agent、缺工作区', async () => {
  const badBoard = await api('POST', '/tasks', { title: '坏看板', agentId: 'builtin-assistant', workspaceId: 'nope', boardId: 'nope' });
  expect(badBoard.status).toBe(400);

  const wsList = await api('GET', '/workspaces');
  const ws = wsList.data.workspaces[0];
  const badAgent = await api('POST', '/tasks', { title: '坏Agent', agentId: 'ghost-agent', workspaceId: ws.id });
  expect(badAgent.status).toBe(400);

  const noTitle = await api('POST', '/tasks', { title: '   ', agentId: 'builtin-assistant', workspaceId: ws.id });
  expect(noTitle.status).toBe(400);
});

test('可自定义看板：允许同时省略验收与测试阶段，并校验阶段顺序', async () => {
  const stage = (id: string, kind: string, name: string, autoAdvance = false) => ({
    id,
    kind,
    name,
    description: '',
    agentId: null,
    autoAdvance,
  });
  const badOrder = await api('POST', '/boards', {
    name: '非法看板',
    stages: [stage('a', 'discussion', '讨论'), stage('b', 'execution', '执行'), stage('c', 'planning', '规划'), stage('d', 'done', '完成'), stage('e', 'cancelled', '取消')],
  });
  expect(badOrder.status).toBe(400);

  const created = await api('POST', '/boards', {
    name: '精简五阶段看板',
    stages: [stage('say', 'discussion', '讨论'), stage('plan', 'planning', '排期'), stage('run', 'execution', '开发'), stage('ship', 'done', '完成'), stage('drop', 'cancelled', '取消')],
  });
  expect(created.status).toBe(201);
  const board = created.data.board;
  expect(board.stages.map((s: any) => s.kind)).toEqual(['discussion', 'planning', 'execution', 'done', 'cancelled']);

  const updated = await api('PATCH', `/boards/${board.id}`, {
    name: '精简看板改名',
    stages: board.stages.map((s: any) => (s.kind === 'execution' ? { ...s, name: '开发执行', autoAdvance: true } : s)),
  });
  expect(updated.status).toBe(200);
  expect(updated.data.board.stages.find((s: any) => s.kind === 'execution').name).toBe('开发执行');
  expect(updated.data.board.stages.find((s: any) => s.kind === 'execution').autoAdvance).toBe(true);

  const removed = await api('DELETE', `/boards/${board.id}`);
  expect(removed.status).toBe(200);
});
