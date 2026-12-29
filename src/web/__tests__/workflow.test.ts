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
let mockBase = '';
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

const INLINE_DB_PROMPT = '你是数据库架构师：负责本任务的数据模型与迁移设计，给出可验证的表结构与迁移步骤，不改动业务代码之外的文件。';
const INLINE_REVIEWER_PROMPT = '你是独立评审官：只读复核执行者产出与验收标准，逐条核对证据，发现缺口时明确列出修改点。';
let inlineTeamScenario = false;
/** 任务内专家复用场景：first 先内联定义专家+reviewer；second 重规划时按名称复用已有专家、省略 reviewer 复用已有 reviewer，并新增不同定义的专家。 */
let reusePlanPhase: 'first' | 'second' | null = null;
const INLINE_DB_PROMPT_V2 = '你是数据库架构师（第二版）：只读复核第一版数据模型与迁移步骤，逐条列出缺口并给出可验证的补充清单。';

function decide(payload: any): string {
  const tools: string[] = (payload.tools || []).map((t: any) => t?.function?.name).filter(Boolean);
  const messages: any[] = payload.messages || [];
  const last = messages[messages.length - 1];
  const lastRole = last?.role;
  if (tools.includes('submit_plan')) {
    if (lastRole === 'tool') return textResponse('计划已提交。');
    if (reusePlanPhase === 'first') {
      return toolResponse('submit_plan', {
        summary: '首次计划：内联定义数据库专家与独立评审，供后续重规划复用。',
        subagents: [
          {
            key: 'db-expert',
            name: '数据库架构师',
            description: '负责数据模型与迁移设计',
            systemPrompt: INLINE_DB_PROMPT,
          },
        ],
        reviewer: { name: '独立评审官', description: '只读复核交付证据', systemPrompt: INLINE_REVIEWER_PROMPT },
        steps: [
          {
            title: '输出数据模型说明',
            description: '按数据库专家视角输出模型说明',
            instruction: '调用 write_file 创建 INLINE_TEAM_DONE.md，内容为 done。',
            agentKey: 'db-expert',
            dependsOn: [],
            acceptance: ['INLINE_TEAM_DONE.md 存在且内容为 done'],
          },
        ],
      });
    }
    if (reusePlanPhase === 'second') {
      return toolResponse('submit_plan', {
        summary: '重规划：按名称复用已有数据库专家与已有 reviewer，并为不同定义新建专家。',
        subagents: [
          // 同 key 但定义（提示词）不同 → 用确定性后缀新建，不覆盖旧专家
          { key: 'db-expert', name: '数据库架构师', description: '第二版只读复核专家', systemPrompt: INLINE_DB_PROMPT_V2 },
          // 省略 systemPrompt → 按名称复用已有任务专家（同名 + 同提示词）
          { key: 'reuse-expert', name: '数据库架构师' },
        ],
        // 省略 reviewer → 复用本任务已有 reviewer
        steps: [
          {
            title: '修复数据模型缺口',
            description: '按第二版数据库专家视角补充缺口清单',
            instruction: '只读复核 INLINE_TEAM_DONE.md 并列出缺口。',
            agentKey: 'db-expert',
            dependsOn: [],
            acceptance: ['缺口清单已列出'],
          },
          {
            title: '补充复用专家说明',
            description: '复用已有数据库架构师补充模型说明',
            instruction: '复用已有专家补充模型说明。',
            agentKey: 'reuse-expert',
            dependsOn: [],
            acceptance: ['说明已补充'],
          },
          {
            title: '集成汇总',
            description: '汇总两个专家的产出',
            instruction: '汇总结果并给出最终说明。',
            agentKey: 'main',
            dependsOn: ['step-1', 'step-2'],
            acceptance: ['已汇总'],
          },
        ],
      });
    }
    if (inlineTeamScenario) {
      return toolResponse('submit_plan', {
        summary: '约定式专家计划：主控按需定义数据库专家与独立评审。',
        subagents: [
          {
            key: 'db-expert',
            name: '数据库架构师',
            description: '负责数据模型与迁移设计',
            systemPrompt: INLINE_DB_PROMPT,
          },
        ],
        reviewer: { name: '独立评审官', description: '只读复核交付证据', systemPrompt: INLINE_REVIEWER_PROMPT },
        steps: [
          {
            title: '输出数据模型说明',
            description: '按数据库专家视角输出模型说明',
            instruction: '调用 write_file 创建 INLINE_TEAM_DONE.md，内容为 done。',
            agentKey: 'db-expert',
            dependsOn: [],
            acceptance: ['INLINE_TEAM_DONE.md 存在且内容为 done'],
          },
        ],
      });
    }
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
    return toolResponse('report_review', { passed: true, summary: '已核对文件写入结果，验收通过。', grades: [{ criteriaId: 'step-1-c1', passed: true, evidence: '已核对产物文件存在且内容为 done' }], issues: [] });
  }
  if (lastRole === 'tool') return textResponse('步骤完成：已创建 WORKFLOW_DONE.md，并确认内容为 done。');
  return toolResponse('write_file', { path: inlineTeamScenario ? 'INLINE_TEAM_DONE.md' : 'WORKFLOW_DONE.md', content: 'done\n' });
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
  mockBase = `http://127.0.0.1:${mockPort}/v1`;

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
  // 本文件的端到端用例覆盖「用户显式要求计划先确认」的门控流程；交互式风险驱动默认值（auto）由 security.test.ts 覆盖。
  const strictPlan = await api('PUT', '/settings', { planApprovalDefault: 'always' });
  expect(strictPlan.status).toBe(200);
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

test('看板只读总览、只读内置总控 Agent 与长期 Agent 写接口下线', async () => {
  const boardRes = await api('GET', '/boards');
  expect(boardRes.status).toBe(200);
  const boards = boardRes.data.boards;
  expect(boards.length).toBeGreaterThanOrEqual(1);
  const def = boards.find((b: any) => b.isDefault) ?? boards[0];
  expect(def.stages.map((s: any) => s.kind)).toEqual(
    expect.arrayContaining(['discussion', 'planning', 'execution', 'review', 'testing', 'done', 'cancelled'])
  );
  expect(def.coordinatorAgentId).toBe('builtin-assistant');
  // 约定大于配置：默认看板只保留总控，不再预置 QA 角色；子专家由主控在任务中按需生成。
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

test('任务预算护栏：执行中超 Token 上限自动暂停并保存检查点，调高预算后可继续完成', async () => {
  const wsDir = path.join(tmpBase, 'budget-workspace');
  fs.mkdirSync(wsDir, { recursive: true });
  fs.writeFileSync(path.join(wsDir, 'README.md'), '# budget test\n', 'utf8');
  execFileSync('git', ['init'], { cwd: wsDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'core.autocrlf', 'false'], { cwd: wsDir, stdio: 'ignore' });
  const wsRes = await api('POST', '/workspaces', { path: wsDir, name: '预算测试工作区' });
  expect(wsRes.status).toBe(201);

  // Mock 每次调用 15 tokens：规划消耗 15 后不超 16，执行第一步第二次调用后累计 30 超限。
  const created = await api('POST', '/tasks', {
    title: '预算护栏测试任务',
    description: '创建说明文件并验证预算暂停与恢复',
    agentId: 'builtin-assistant',
    workspaceId: wsRes.data.workspace.id,
    boardId: 'board-default',
    isolation: false,
    autoFlow: true,
    budgetMaxTokens: 16,
  });
  expect(created.status).toBe(201);
  const taskId = created.data.task.id;

  const planned = await waitFor(async () => {
    const w = (await api('GET', `/tasks/${taskId}/workflow`)).data.workflow;
    return w && w.plan && w.plan.pauseKind === 'plan_review' ? w : null;
  }, 30000);
  expect(planned.budget.exceeded).toBe(false);
  expect(planned.budget.spentTokens).toBe(15);
  expect(planned.budget.maxTokens).toBe(16);
  expect(planned.budget.configured).toBe(true);

  // 批准计划开始执行；第二次模型调用后超限，应在执行工具前暂停。
  const approved = await api('POST', `/tasks/${taskId}/plan/approve`);
  expect(approved.status).toBe(200);
  const paused = await waitFor(async () => {
    const w = (await api('GET', `/tasks/${taskId}/workflow`)).data.workflow;
    return w && w.plan && w.plan.pauseKind === 'budget' && !w.running ? w : null;
  }, 30000);
  expect(paused.plan.status).toBe('paused');
  expect(paused.budget.exceeded).toBe(true);
  expect(paused.budget.spentTokens).toBe(30);
  expect(paused.budget.tokenRatio).toBeGreaterThanOrEqual(1);
  expect(paused.budget.reasons.join('|')).toContain('Token 已达上限');
  expect(fs.existsSync(path.join(wsDir, 'WORKFLOW_DONE.md'))).toBe(false);
  expect(paused.checkpoints.some((c: any) => c.kind === 'budget')).toBe(true);
  expect(paused.steps.find((s: any) => s.status === 'running')).toBeUndefined();
  const pausedStep = paused.steps.find((s: any) => s.status === 'failed');
  expect(pausedStep).toBeTruthy();
  expect(String(pausedStep.error || '')).toContain('任务预算已触发');
  const failedRun = paused.runs.find((r: any) => r.status === 'failed');
  expect(failedRun).toBeTruthy();
  expect(String(failedRun.error || '')).toContain('任务预算已触发');
  // 参数仍校验
  expect((await api('PATCH', `/tasks/${taskId}`, { budgetMaxTokens: -1 })).status).toBe(400);
  expect((await api('PATCH', `/tasks/${taskId}`, { budgetMaxTokens: 1.5 })).status).toBe(400);

  // 预算未提高前：继续/批准都应被拒绝，不产生新调用。
  const stillBlocked = await api('POST', `/tasks/${taskId}/plan/approve`);
  expect(stillBlocked.status).toBe(400);
  expect(String(stillBlocked.data.error || stillBlocked.data.message)).toContain('预算仍不够');
  const startBlocked = await api('POST', `/tasks/${taskId}/workflow/start`);
  expect(startBlocked.status).toBe(400);

  // 调高 Token 上限后继续：进入步骤执行并完成整条流水线。
  const raised = await api('PATCH', `/tasks/${taskId}`, { budgetMaxTokens: 5000 });
  expect(raised.status).toBe(200);
  const resumed = await api('POST', `/tasks/${taskId}/workflow/start`);
  expect(resumed.status).toBe(200);
  const done = await waitFor(async () => {
    const w = (await api('GET', `/tasks/${taskId}/workflow`)).data.workflow;
    return w && w.plan && w.plan.status === 'completed' && w.currentStage?.kind === 'done' ? w : null;
  }, 30000);
  expect(done.budget.exceeded).toBe(false);
  expect(done.budget.maxTokens).toBe(5000);
  expect(done.budget.spentTokens).toBeGreaterThan(30);
  expect(done.plan.pauseKind).toBeNull();
  expect(fs.readFileSync(path.join(wsDir, 'WORKFLOW_DONE.md'), 'utf8')).toBe('done\n');
  expect(done.checkpoints.some((c: any) => c.kind === 'budget')).toBe(true);
});

test('计划确认模式下规划越线即进入预算暂停，且手动压缩/提交信息草稿不得绕过预算', async () => {
  const wsDir = path.join(tmpBase, 'budget-plan-workspace');
  fs.mkdirSync(wsDir, { recursive: true });
  execFileSync('git', ['init'], { cwd: wsDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'core.autocrlf', 'false'], { cwd: wsDir, stdio: 'ignore' });
  const wsRes = await api('POST', '/workspaces', { path: wsDir, name: '规划预算测试工作区' });
  expect(wsRes.status).toBe(201);
  const ws = wsRes.data.workspace;
  const created = await api('POST', '/tasks', {
    title: '规划越线预算测试',
    description: '验证规划轮超限后状态、检查点与旁路入口',
    agentId: 'builtin-assistant',
    workspaceId: ws.id,
    boardId: 'board-default',
    isolation: false,
    autoFlow: true,
    budgetMaxTokens: 10,
  });
  expect(created.status).toBe(201);
  const taskId = created.data.task.id;

  const paused = await waitFor(async () => {
    const w = (await api('GET', `/tasks/${taskId}/workflow`)).data.workflow;
    return w && w.plan && w.plan.pauseKind === 'budget' && !w.running ? w : null;
  }, 30000);
  expect(paused.plan.status).toBe('paused');
  expect(paused.plan.approvedAt ?? null).toBeNull();
  expect(paused.budget.exceeded).toBe(true);
  expect(paused.budget.spentTokens).toBe(15);
  expect(paused.budget.reasons.join('|')).toContain('Token 已达上限');
  expect(paused.checkpoints.some((c: any) => c.kind === 'budget')).toBe(true);
  // 预算未提高前，批准计划必须被拒绝
  const approveBlocked = await api('POST', `/tasks/${taskId}/plan/approve`);
  expect(approveBlocked.status).toBe(400);
  expect(String(approveBlocked.data.error || approveBlocked.data.message)).toContain('预算仍不够');

  // 超限任务上的手动压缩与提交信息草稿必须在调用模型前拒绝，且不增加 Mock 请求
  const beforeCalls = requests.length;
  const draft = await api('POST', `/sessions/${taskId}/git/draft-commit`);
  expect(draft.status).toBe(400);
  expect(String(draft.data.error || draft.data.message)).toContain('任务预算已触发');
  const compact = await api('POST', `/sessions/${taskId}/compact`);
  expect(compact.status).toBe(400);
  expect(String(compact.data.error || compact.data.message)).toContain('任务预算已触发');
  expect(requests.length).toBe(beforeCalls);
});

test('非 Git 工作区预算暂停：不虚报已保存检查点，并明确提示无法快照', async () => {
  const plainDir = path.join(tmpBase, 'budget-plain-workspace');
  fs.mkdirSync(plainDir, { recursive: true });
  const wsRes = await api('POST', '/workspaces', { path: plainDir, name: '预算非 Git 测试工作区' });
  expect(wsRes.status).toBe(201);
  const created = await api('POST', '/tasks', {
    title: '非 Git 预算暂停测试',
    description: '验证无法快照时的暂停文案',
    agentId: 'builtin-assistant',
    workspaceId: wsRes.data.workspace.id,
    boardId: 'board-default',
    isolation: false,
    autoFlow: true,
    budgetMaxTokens: 10,
  });
  expect(created.status).toBe(201);
  const taskId = created.data.task.id;
  const paused = await waitFor(async () => {
    const w = (await api('GET', `/tasks/${taskId}/workflow`)).data.workflow;
    return w && w.plan && w.plan.pauseKind === 'budget' && !w.running ? w : null;
  }, 30000);
  expect(paused.checkpoints.some((c: any) => c.kind === 'budget')).toBe(false);
  expect(paused.checkpoints.length).toBe(0);
  expect(paused.pauseReason).toContain('任务预算已触发');
  expect(paused.pauseReason).toContain('无法自动保存检查点');
  expect(paused.pauseReason).not.toContain('已自动保存检查点');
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

test('步骤级模型覆盖：执行步骤使用指定模型，校验完整并汇总步骤用量', async () => {
  const cheap = await api('POST', '/providers', {
    name: 'Mock Cheap',
    provider: 'deepseek',
    baseUrl: mockBase,
    apiKey: 'sk-mock-cheap',
    models: [{ id: 'mock-cheap', name: 'Mock Cheap', inputPrice: 1, outputPrice: 1 }],
    defaultModel: 'mock-cheap',
  });
  expect(cheap.status).toBe(201);
  const cheapProviderId = cheap.data.provider.id;
  const wsList = await api('GET', '/workspaces');
  const ws = wsList.data.workspaces[0];
  const created = await api('POST', '/tasks', {
    title: '步骤模型覆盖测试',
    description: '验证步骤级模型路由与用量汇总',
    agentId: 'builtin-assistant',
    workspaceId: ws.id,
    isolation: false,
    autoFlow: true,
  });
  expect(created.status).toBe(201);
  const taskId = created.data.task.id;
  const pending = await waitFor(async () => {
    const w = (await api('GET', `/tasks/${taskId}/workflow`)).data.workflow;
    return w?.plan?.pauseKind === 'plan_review' && w.steps?.length ? w : null;
  }, 20000);
  const step = pending.steps[0];
  expect(step.modelConfigId).toBeNull();
  expect(step.modelId).toBeNull();

  const stepBody = (s: any, extra: any = {}) => ({
    id: s.id,
    title: s.title,
    agentId: s.agentId,
    instruction: s.instruction,
    acceptance: s.acceptance,
    ...extra,
  });
  // 只填配置不填模型：拒绝，避免“看起来绑定了却静默回退”。
  const half = await api('PUT', `/tasks/${taskId}/plan`, {
    steps: [stepBody(step, { modelConfigId: cheapProviderId, modelId: '' })],
  });
  expect(half.status).toBe(400);
  // 不存在的供应商配置同样拒绝。
  const ghost = await api('PUT', `/tasks/${taskId}/plan`, {
    steps: [stepBody(step, { modelConfigId: 'ghost-provider', modelId: 'mock-cheap' })],
  });
  expect(ghost.status).toBe(400);

  const setOverride = await api('PUT', `/tasks/${taskId}/plan`, {
    steps: [stepBody(step, { modelConfigId: cheapProviderId, modelId: 'mock-cheap' })],
  });
  expect(setOverride.status).toBe(200);
  expect(setOverride.data.workflow.steps[0].modelConfigId).toBe(cheapProviderId);
  expect(setOverride.data.workflow.steps[0].modelId).toBe('mock-cheap');
  // 清空两项恢复继承，再重新绑定，验证字段可双向编辑。
  const cleared = await api('PUT', `/tasks/${taskId}/plan`, {
    steps: [stepBody(step, { modelConfigId: '', modelId: '' })],
  });
  expect(cleared.status).toBe(200);
  expect(cleared.data.workflow.steps[0].modelConfigId).toBeNull();
  expect(cleared.data.workflow.steps[0].modelId).toBeNull();
  const rebound = await api('PUT', `/tasks/${taskId}/plan`, {
    steps: [stepBody(step, { modelConfigId: cheapProviderId, modelId: 'mock-cheap' })],
  });
  expect(rebound.status).toBe(200);

  const before = requests.length;
  const approved = await api('POST', `/tasks/${taskId}/plan/approve`);
  expect(approved.status).toBe(200);
  const done = await waitFor(async () => {
    const w = (await api('GET', `/tasks/${taskId}/workflow`)).data.workflow;
    return w && w.plan && w.plan.status === 'completed' && w.currentStage?.kind === 'done' && !w.running ? w : null;
  }, 30000);
  // 规划与评审仍走全局默认模型；只有挂了步骤覆盖的执行请求走 mock-cheap。
  const stepRequests = requests.slice(before).filter((r) => r.model === 'mock-cheap');
  expect(stepRequests.length).toBeGreaterThan(0);
  for (const req of stepRequests) {
    const names = (req.tools || []).map((t: any) => t.function?.name);
    expect(names).not.toContain('submit_plan');
    expect(names).not.toContain('report_review');
  }
  const usage = done.stepUsage?.[step.id];
  expect(usage).toBeTruthy();
  expect(usage.calls).toBeGreaterThan(0);
  expect(usage.totalTokens).toBeGreaterThan(0);
  expect(usage.costUsd).toBeGreaterThan(0);
});

test('约定式专家：主控在计划里内联定义 subagents/reviewer，任务结束时自动清理', async () => {
  inlineTeamScenario = true;
  try {
    const dir = path.join(tmpBase, `ws-inline-team-${Date.now()}`);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'README.md'), '# inline team workspace\n', 'utf8');
    const wsRes = await api('POST', '/workspaces', { path: dir, name: '约定式专家测试工作区' });
    expect(wsRes.status).toBe(201);
    const workspaceId = wsRes.data.workspace.id;
    const before = requests.length;
    const created = await api('POST', '/tasks', {
      title: '约定式专家测试任务',
      description: '按需生成数据库专家与独立评审，完成任务',
      agentId: 'builtin-assistant',
      workspaceId,
      isolation: false,
      autoFlow: true,
    });
    expect(created.status).toBe(201);
    const taskId = created.data.task.id;

    const pending = await waitFor(async () => {
      const w = (await api('GET', `/tasks/${taskId}/workflow`)).data.workflow;
      return w && w.plan && w.plan.pauseKind === 'plan_review' && w.steps?.length ? w : null;
    }, 30000);

    // 步骤引用 agentKey → 物化为任务级动态专家（确定性 id、origin='dynamic'、归属本任务）
    const stepAgentId: string = pending.steps[0].agentId;
    expect(stepAgentId).toMatch(/^dyn-task-[0-9a-f]{12}$/);
    const dirAgents = pending.agents.filter((a: any) => a.origin === 'dynamic');
    expect(dirAgents.map((a: any) => a.name).sort()).toEqual(['数据库架构师', '独立评审官'].sort());
    expect(dirAgents.every((a: any) => a.sourceTaskId === taskId && a.enabled)).toBe(true);
    expect(dirAgents.find((a: any) => a.id === stepAgentId)?.systemPrompt).toBe(INLINE_DB_PROMPT);
    // 常规 Agent 列表不展示动态专家，includeDynamic=1 才可见
    const plain = (await api('GET', '/agents')).data.agents;
    expect(plain.some((a: any) => a.name === '数据库架构师')).toBe(false);
    const withDynamic = (await api('GET', '/agents?includeDynamic=1')).data.agents;
    expect(withDynamic.some((a: any) => a.name === '数据库架构师' && a.origin === 'dynamic')).toBe(true);

    const approved = await api('POST', `/tasks/${taskId}/plan/approve`);
    expect(approved.status).toBe(200);
    const done = await waitFor(async () => {
      const w = (await api('GET', `/tasks/${taskId}/workflow`)).data.workflow;
      return w && w.plan && w.plan.status === 'completed' && w.currentStage?.kind === 'done' && !w.running ? w : null;
    }, 30000);
    expect(fs.readFileSync(path.join(dir, 'INLINE_TEAM_DONE.md'), 'utf8')).toBe('done\n');
    expect(done.steps[0].status).toBe('completed');

    // 内联专家提示词真正进入执行/评审系统提示
    const prompts = requests.slice(before).map((r: any) => String(r.messages?.[0]?.content ?? ''));
    expect(prompts.some((p: string) => p.includes(INLINE_DB_PROMPT))).toBe(true);
    expect(prompts.some((p: string) => p.includes(INLINE_REVIEWER_PROMPT))).toBe(true);
    // 执行步骤会话挂载动态专家
    const stepRun = done.runs.find((r: any) => r.kind === 'step');
    expect(stepRun?.agentId).toBe(stepAgentId);

    // 任务删除后动态专家自动清理
    const del = await api('DELETE', `/sessions/${taskId}`);
    expect(del.status).toBe(200);
    const after = (await api('GET', '/agents?includeDynamic=1')).data.agents;
    expect(after.some((a: any) => a.origin === 'dynamic' && a.sourceTaskId === taskId)).toBe(false);
  } finally {
    inlineTeamScenario = false;
  }
});

test('任务内专家复用（API 层）：重规划复用已有专家与 reviewer、不同定义后缀新建、删除任务级联清理', async () => {
  reusePlanPhase = 'first';
  try {
    const dir = path.join(tmpBase, `ws-reuse-${Date.now()}`);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'README.md'), '# reuse team workspace\n', 'utf8');
    const wsRes = await api('POST', '/workspaces', { path: dir, name: '任务内复用测试工作区' });
    expect(wsRes.status).toBe(201);
    const workspaceId = wsRes.data.workspace.id;
    const created = await api('POST', '/tasks', {
      title: '任务内专家复用测试任务',
      description: '先定义专家，再重规划复用已有专家与 reviewer',
      agentId: 'builtin-assistant',
      workspaceId,
      isolation: false,
      autoFlow: true,
    });
    expect(created.status).toBe(201);
    const taskId = created.data.task.id;

    const first = await waitFor(async () => {
      const w = (await api('GET', `/tasks/${taskId}/workflow`)).data.workflow;
      return w && w.plan && w.plan.pauseKind === 'plan_review' && w.steps?.length === 1 && !w.running ? w : null;
    }, 30000);
    const firstDyn = first.agents.filter((a: any) => a.origin === 'dynamic');
    expect(firstDyn.map((a: any) => a.name).sort()).toEqual(['数据库架构师', '独立评审官'].sort());
    const dbExpert = firstDyn.find((a: any) => a.name === '数据库架构师');
    const reviewer = firstDyn.find((a: any) => a.name === '独立评审官');
    expect(dbExpert.systemPrompt).toBe(INLINE_DB_PROMPT);
    expect(reviewer.systemPrompt).toBe(INLINE_REVIEWER_PROMPT);
    expect(first.steps[0].agentId).toBe(dbExpert.id);

    // 重规划：真实 API 触发主控重写计划
    const beforeReplan = requests.length;
    reusePlanPhase = 'second';
    const regen = await api('POST', `/tasks/${taskId}/plan/regenerate`, { feedback: '复用已有专家与 reviewer，补充不同定义的专家' });
    expect(regen.status).toBe(200);

    const second = await waitFor(async () => {
      const w = (await api('GET', `/tasks/${taskId}/workflow`)).data.workflow;
      return w && w.plan && w.plan.pauseKind === 'plan_review' && w.plan.version > first.plan.version && w.steps?.length === 3 && !w.running ? w : null;
    }, 30000);

    // 规划提示词列出本任务已有动态专家并要求优先复用
    const replanPrompts = requests
      .slice(beforeReplan)
      .map((r: any) => (r.messages || []).map((m: any) => String(m?.content ?? '')).join('\n'));
    expect(replanPrompts.some((p: string) => p.includes('本任务已有动态专家') && p.includes('优先复用'))).toBe(true);
    expect(replanPrompts.some((p: string) => p.includes(dbExpert.id) && p.includes('数据库架构师'))).toBe(true);

    // 现有专家行保留（未被覆盖）＋ 同 key 不同定义用确定性后缀新建 1 条：共 3 条，无重复行
    const afterDyn = second.agents.filter((a: any) => a.origin === 'dynamic');
    expect(afterDyn).toHaveLength(3);
    expect(afterDyn.every((a: any) => a.sourceTaskId === taskId)).toBe(true);
    const dbAfter = afterDyn.find((a: any) => a.id === dbExpert.id);
    expect(dbAfter.systemPrompt).toBe(INLINE_DB_PROMPT);
    const reviewerAfter = afterDyn.find((a: any) => a.id === reviewer.id);
    expect(reviewerAfter.systemPrompt).toBe(INLINE_REVIEWER_PROMPT);
    const v2Experts = afterDyn.filter((a: any) => a.systemPrompt === INLINE_DB_PROMPT_V2);
    expect(v2Experts).toHaveLength(1);
    expect(v2Experts[0].id).not.toBe(dbExpert.id);
    expect(v2Experts[0].id).toMatch(/^dyn-task-[0-9a-f]{12}$/);
    // 同名 + 同提示词的复用专家没有新建重复行（名称仍只有一条系统提示词为 INLINE_DB_PROMPT 的专家）
    expect(afterDyn.filter((a: any) => a.systemPrompt === INLINE_DB_PROMPT)).toHaveLength(1);

    // 步骤负责人：第 1 步为新定义专家（后缀新建），第 2 步复用已有专家，第 3 步为总控；reviewer 仍是原 reviewer
    expect(second.steps[0].agentId).toBe(v2Experts[0].id);
    expect(second.steps[1].agentId).toBe(dbExpert.id);
    expect(second.steps[2].agentId).toBe('builtin-assistant');

    // 已有 reviewer 被复用：仍是同一 id / 同一提示词，且没有新增 reviewer 行
    expect(afterDyn.filter((a: any) => a.systemPrompt === INLINE_REVIEWER_PROMPT).map((a: any) => a.id)).toEqual([reviewer.id]);

    // 确认动态专家确实落在同一个任务归属下，随后删除任务级联清理全部任务级动态专家
    const stored = store.listAgentRows().filter((a) => a.origin === 'dynamic' && a.sourceTaskId === taskId);
    expect(stored.map((a) => a.id).sort()).toEqual(afterDyn.map((a: any) => a.id).sort());
    const del = await api('DELETE', `/sessions/${taskId}`);
    expect(del.status).toBe(200);
    const remaining = store.listAgentRows().filter((a) => a.origin === 'dynamic' && a.sourceTaskId === taskId);
    expect(remaining).toHaveLength(0);
    const agentsAfter = (await api('GET', '/agents?includeDynamic=1')).data.agents;
    expect(agentsAfter.some((a: any) => a.origin === 'dynamic' && a.sourceTaskId === taskId)).toBe(false);
  } finally {
    reusePlanPhase = null;
  }
});
