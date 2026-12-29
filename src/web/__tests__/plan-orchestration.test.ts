/**
 * 计划编排增强回归测试（A 动态专家分工 / B 步骤完成自检 / C 验证失败自动返工与降级门禁 / D DAG 并行）。
 * 真实 WorkflowOrchestrator + WebStore + 临时 Git 仓库；FakeRunner 只替代模型调用与工作流会话创建，
 * 所有 hook（submit_plan / report_review）仍走编排器真实实现，不调用大模型。
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { WebStore } from '../store';
import { buildReviewCriteria, DEFAULT_REVIEW_CRITERION, splitReviewGradesBlock } from '../reviewCriteria';
import { WorkflowOrchestrator, type WorkflowRunnerLike } from '../orchestrator';
import { dynamicAgentId } from '../dynamicAgents';
import type { WorkflowHookContext, WorkflowHooks, WorkflowRunInfo, WorkflowTurnResult } from '../runner';
import type { SessionRow, TaskEvent, TaskPlan } from '../types';

// D 组用例在临时仓库里真实跑 git worktree / 合并，全量并行跑时单例可达 60s 以上，放宽等待与用例超时。
jest.setTimeout(180000);

let tmpRoot = '';
const savedDefaultWs = process.env.STARUP_DEFAULT_WORKSPACE_ROOT;
const cleanups: Array<() => void> = [];

beforeAll(() => {
  tmpRoot = fs.mkdtempSync(path.join(process.env.STARUP_TEST_TMP || os.tmpdir(), 'starup-plan-orch-'));
  process.env.STARUP_DEFAULT_WORKSPACE_ROOT = path.join(tmpRoot, 'default-workspace');
});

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
  if (savedDefaultWs === undefined) delete process.env.STARUP_DEFAULT_WORKSPACE_ROOT;
  else process.env.STARUP_DEFAULT_WORKSPACE_ROOT = savedDefaultWs;
  try {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
});

// ------------------------------------------------------------------ 基础设施

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function writeFile(dir: string, rel: string, content: string): void {
  const p = path.join(dir, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content, 'utf8');
}

function readFile(dir: string, rel: string): string {
  return fs.readFileSync(path.join(dir, rel), 'utf8');
}

interface Env {
  dir: string;
  cwd: string;
  store: WebStore;
}

function setup(name: string, opts: { git?: boolean } = {}): Env {
  const dir = fs.mkdtempSync(path.join(tmpRoot, `${name}-`));
  const cwd = path.join(dir, 'repo');
  fs.mkdirSync(cwd, { recursive: true });
  if (opts.git !== false) {
    writeFile(cwd, 'README.md', '# plan orchestration fixture\n');
    git(cwd, ['init', '-b', 'main']);
    git(cwd, ['config', 'user.name', 'Starup Tester']);
    git(cwd, ['config', 'user.email', 'tester@starup.local']);
    git(cwd, ['config', 'core.autocrlf', 'false']);
    git(cwd, ['add', '-A']);
    git(cwd, ['-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'init fixture']);
  }
  const store = new WebStore(path.join(dir, 'data'));
  cleanups.push(() => {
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
  return { dir, cwd, store };
}

function createTask(store: WebStore, id: string, cwd: string, overrides: Partial<SessionRow> = {}): SessionRow {
  const now = Date.now();
  const row: SessionRow = {
    id,
    kind: 'task',
    title: `编排测试任务 ${id}`,
    description: '计划编排测试任务',
    workspaceId: 'ws-test',
    workspacePath: cwd,
    agentId: 'builtin-assistant',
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
    ...overrides,
  };
  store.createTask(row, now);
  return row;
}

/** 当前计划每条验收标准的逐条结果（测试夹具）：默认全部通过；failed=true 时全部未通过并附未达标证据。 */
function reviewGrades(store: WebStore, taskId: string, failed = false, evidence?: string) {
  return buildReviewCriteria(store.listPlanSteps(taskId)).map((c) => ({
    criteriaId: c.criteriaId,
    passed: !failed,
    evidence: evidence ?? (failed ? `未满足该条款：${c.text}` : `已核对 ${c.criteriaId} 对应产物与命令输出`),
  }));
}

interface TurnCall {
  sessionId: string;
  session: SessionRow;
  prompt: string;
  wf: WorkflowRunInfo;
  runId: string;
  ctx: WorkflowHookContext;
  index: number;
}

interface TurnReply {
  status?: WorkflowTurnResult['status'];
  error?: string;
  text?: string;
}

type OnTurn = (call: TurnCall) => Promise<TurnReply | void> | TurnReply | void;

/** 伪会话/伪运行 id 全局递增：同一个数据库上新建多个 FakeRunner（模拟重启）也不会主键冲突。 */
let fakeIdSeq = 0;

/** 伪 Runner：只做会话落库与「执行测试回调 + 写最终回复」，模型输出全部由 onTurn 决定。 */
class FakeRunner implements WorkflowRunnerLike {
  workflowHooks: WorkflowHooks | null = null;
  calls: TurnCall[] = [];
  /** 同一时刻在跑的步骤回合数峰值（用于证明并行/串行）。 */
  activeSteps = 0;
  maxConcurrentSteps = 0;
  constructor(
    private readonly store: WebStore,
    public onTurn: OnTurn
  ) {}

  async createWorkflowSession(
    taskRow: SessionRow,
    opts: Parameters<WorkflowRunnerLike['createWorkflowSession']>[1]
  ): Promise<SessionRow> {
    const agentId = String(opts.agentId ?? '');
    const agent = this.store.getAgentRow(agentId);
    const now = Date.now();
    const seq = ++fakeIdSeq;
    const id = `fake-wf-session-${seq}`;
    const row: SessionRow = {
      ...taskRow,
      id,
      kind: 'step',
      title: typeof opts.title === 'string' ? opts.title : `步骤会话 ${seq}`,
      description: typeof opts.description === 'string' ? opts.description : '',
      agentId,
      agentName: agent?.name ?? agentId,
      agentIcon: agent?.icon ?? 'assistant',
      agentColor: agent?.color ?? '#2c5f63',
      cwd: opts.cwd ?? taskRow.cwd,
      isolation: false,
      branch: opts.branch !== undefined ? opts.branch : taskRow.branch,
      worktreeId: opts.worktreeId !== undefined ? opts.worktreeId : taskRow.worktreeId,
      gitMode: opts.gitMode ?? taskRow.gitMode,
      modelConfigId: opts.modelConfigId ?? null,
      modelId: opts.modelId ?? null,
      taskStatus: null,
      taskOrder: null,
      statusChangedAt: null,
      parentTaskId: taskRow.id,
      planStepId: opts.planStepId ?? null,
      autoFlow: false,
      createdAt: now,
      updatedAt: now,
      lastMessageAt: now,
    };
    this.store.insertSession(row);
    return row;
  }

  async runWorkflowTurn(
    sessionId: string,
    content: string,
    wf: WorkflowRunInfo
  ): Promise<{ runId: string; result: Promise<WorkflowTurnResult> }> {
    const session = this.store.getSessionRow(sessionId);
    if (!session) throw new Error(`workflow session missing: ${sessionId}`);
    const runId = `fake-run-${++fakeIdSeq}`;
    const ctx: WorkflowHookContext = {
      taskId: wf.taskId,
      runId,
      agentId: session.agentId,
      stageId: wf.stageId,
      stepId: wf.stepId,
    };
    const call: TurnCall = { sessionId, session, prompt: content, wf, runId, ctx, index: this.calls.length };
    this.calls.push(call);
    const isStep = wf.mode === 'step';
    if (isStep) {
      this.activeSteps += 1;
      if (this.activeSteps > this.maxConcurrentSteps) this.maxConcurrentSteps = this.activeSteps;
    }
    let reply: TurnReply = {};
    try {
      reply = (await this.onTurn(call)) ?? {};
    } finally {
      if (isStep) this.activeSteps -= 1;
    }
    if (reply.text !== undefined) {
      this.store.addMessage(sessionId, { role: 'assistant', content: reply.text });
    }
    const result: WorkflowTurnResult = {
      status: reply.status ?? 'completed',
      ...(reply.error ? { error: reply.error } : {}),
    };
    return { runId, result: Promise.resolve(result) };
  }

  stopSession(_sessionId: string): { ok: true; stopping: boolean } {
    void _sessionId;
    return { ok: true, stopping: true };
  }

  notify(): void {
    /* no-op */
  }
}

async function waitIdle(orch: WorkflowOrchestrator, taskId: string, timeoutMs = 120000): Promise<void> {
  const start = Date.now();
  while (orch.getWorkflow(taskId).running) {
    if (Date.now() - start > timeoutMs) throw new Error('等待编排器空闲超时');
    await sleep(10);
  }
}

async function startAndWait(orch: WorkflowOrchestrator, taskId: string): Promise<void> {
  orch.start(taskId);
  await waitIdle(orch, taskId);
}

function eventsOf(store: WebStore, taskId: string, type: string): TaskEvent[] {
  return store.listTaskEvents(taskId).filter((e) => e.type === type);
}

// ------------------------------------------------------------------ 计划夹具

const VALID_EXPERT_PROMPT = '你是资深实现工程师：按步骤说明修改代码并运行验证，如实汇报未完成项并提供可复验证据。';
const VALID_REVIEWER_PROMPT = '你是独立评审官：只读核对执行者产出与验收标准，逐项核查证据；任何未完成项都必须给出未通过结论。';

function experts(): any {
  return {
    subagents: [
      { key: 'impl-a', name: '模块A实现工程师', description: '实现模块 A', systemPrompt: VALID_EXPERT_PROMPT },
      { key: 'impl-b', name: '模块B实现工程师', description: '实现模块 B', systemPrompt: VALID_EXPERT_PROMPT },
    ],
    reviewer: { name: '独立评审官', description: '只读验收', systemPrompt: VALID_REVIEWER_PROMPT },
  };
}

/** 3 步串行复杂计划：A、B 由动态专家实现，最后一步由总控集成汇总。 */
function sequentialComplexPlan(): any {
  return {
    summary: '复杂任务：由动态专家分别实现模块 A/B，总控负责集成汇总。',
    ...experts(),
    steps: [
      {
        title: '实现模块 A 的解析逻辑',
        description: '改动解析模块',
        instruction: '在仓库中新增 a.txt 并写入内容 A，完成后汇报。',
        agentKey: 'impl-a',
        acceptance: ['a.txt 存在且内容为 A'],
      },
      {
        title: '实现模块 B 的渲染逻辑',
        description: '改动渲染模块',
        instruction: '在仓库中新增 b.txt 并写入内容 B，完成后汇报。',
        agentKey: 'impl-b',
        dependsOn: ['step-1'],
        acceptance: ['b.txt 存在且内容为 B'],
      },
      {
        title: '集成与汇总改动',
        description: '总控负责集成收尾',
        instruction: '确认模块 A/B 产出已合并，整理交付总结。',
        agentKey: 'main',
        dependsOn: ['step-1', 'step-2'],
      },
    ],
  };
}

/** 3 步并行复杂计划：A、B 无依赖可并行，总控最后集成。 */
function parallelComplexPlan(): any {
  const base = sequentialComplexPlan();
  base.summary = '复杂任务：模块 A/B 并行实现，总控负责集成汇总。';
  base.steps[1] = { ...base.steps[1], dependsOn: [] };
  return base;
}

/** 2 步简单计划：允许总控自己执行（约定：1–2 步不强制分工）。 */
function simplePlan(): any {
  return {
    summary: '简单任务：写入实现文件并完成集成收尾。',
    steps: [
      {
        title: '实现核心功能逻辑并写入文件',
        description: '新增实现文件',
        instruction: '在仓库中新增 impl.txt，完成后汇报。',
        agentKey: 'main',
      },
      {
        title: '集成与汇总',
        description: '收尾',
        instruction: '确认实现文件已落地，整理交付总结。',
        agentKey: 'main',
        dependsOn: ['step-1'],
      },
    ],
  };
}

/** 1 步简单计划（用于自动返工的降级门禁测试）。 */
function oneStepPlan(): any {
  return {
    summary: '单步修复计划：写入成果文件并重新交付。',
    steps: [
      {
        title: '实现核心功能并写入成果文件',
        description: '写入成果文件',
        instruction: '在仓库中新增 work.txt 并写入 done，完成后汇报。',
        agentKey: 'main',
      },
    ],
  };
}

// ------------------------------------------------------------------ A. 动态专家分工

describe('A. 复杂任务强制动态专家分工', () => {
  test('A1 全总控、无专家无评审的复杂计划被拒：同轮给出可执行提示，连续 3 次后暂停规划', async () => {
    const { cwd, store } = setup('a1', { git: false });
    const taskId = 'task-a1';
    createTask(store, taskId, cwd);
    const attempts: Array<{ success: boolean; result?: string; error?: string }> = [];
    const runner = new FakeRunner(store, (call) => {
      if (call.wf.mode !== 'plan') throw new Error('A1 不应进入步骤/验收阶段');
      const bad = {
        summary: '复杂任务但没有分工',
        steps: [
          { title: '实现功能一', description: '', instruction: '实现功能一', agentKey: 'main' },
          { title: '实现功能二', description: '', instruction: '实现功能二', agentKey: 'main' },
          { title: '实现功能三', description: '', instruction: '实现功能三', agentKey: 'main' },
        ],
      };
      for (let i = 0; i < 3; i++) {
        attempts.push(runner.workflowHooks!.submitPlan(call.ctx, bad));
      }
      return { text: '计划已提交。' };
    });
    const orch = new WorkflowOrchestrator(store, runner);
    await startAndWait(orch, taskId);

    expect(attempts).toHaveLength(3);
    expect(attempts[0].success).toBe(false);
    expect(attempts[0].error).toContain('复杂任务');
    expect(attempts[0].error).toContain('subagents');
    expect(attempts[0].error).toContain('reviewer');
    expect(attempts[0].error).toContain('剩余 2 次机会');
    expect(attempts[0].error).toContain('总控');
    expect(attempts[1].success).toBe(false);
    expect(attempts[1].error).toContain('剩余 1 次机会');
    expect(attempts[2].success).toBe(true);
    expect(attempts[2].result).toContain('已暂停');

    const wf = orch.getWorkflow(taskId);
    expect(wf.plan?.status).toBe('paused');
    expect(wf.plan?.pauseKind).toBe('plan_failed');
    expect(wf.plan?.pauseReason ?? '').toContain('不符合复杂任务分工要求');
    expect(wf.steps).toHaveLength(0);
    expect(runner.calls.filter((c) => c.wf.mode === 'plan')).toHaveLength(1);
    // 无效计划不留下动态专家残留
    expect(store.listAgentRows().filter((a) => a.origin === 'dynamic')).toHaveLength(0);
  });

  test('A2 合规复杂计划：实现步骤落到 dyn-task-* 专家、会话 agentId/agentName 正确、独立 reviewer 验收、依赖串行', async () => {
    const { cwd, store } = setup('a2', { git: false });
    const taskId = 'task-a2';
    createTask(store, taskId, cwd);
    const runner = new FakeRunner(store, (call) => {
      if (call.wf.mode === 'plan') {
        const res = runner.workflowHooks!.submitPlan(call.ctx, sequentialComplexPlan());
        expect(res.success).toBe(true);
        return { text: '计划已提交。' };
      }
      if (call.wf.mode === 'review') {
        const res = runner.workflowHooks!.reportReview(call.ctx, {
          passed: true,
          summary: '验收通过：a.txt 与 b.txt 均已落地且内容正确。',
          grades: reviewGrades(store, taskId),
        });
        expect(res.success).toBe(true);
        return { text: '验收通过。' };
      }
      const step = call.session.planStepId ? store.getPlanStep(call.session.planStepId) : null;
      expect(step).not.toBeNull();
      if (step!.seq === 1) {
        writeFile(call.session.cwd, 'a.txt', 'A');
        return { text: '已完成模块 A 的实现并写入 a.txt。' };
      }
      if (step!.seq === 2) {
        // 依赖 step-1：执行到 B 时 A 的产物必须已经落地
        expect(fs.existsSync(path.join(call.session.cwd, 'a.txt'))).toBe(true);
        writeFile(call.session.cwd, 'b.txt', 'B');
        return { text: '已完成模块 B 的实现并写入 b.txt。' };
      }
      expect(step!.seq).toBe(3);
      expect(fs.existsSync(path.join(call.session.cwd, 'a.txt'))).toBe(true);
      expect(fs.existsSync(path.join(call.session.cwd, 'b.txt'))).toBe(true);
      return { text: '已完成集成与汇总改动。' };
    });
    const orch = new WorkflowOrchestrator(store, runner);
    await startAndWait(orch, taskId);

    const wf = orch.getWorkflow(taskId);
    expect(wf.plan?.status).toBe('completed');
    expect(wf.currentStage?.kind).toBe('done');
    expect(wf.autoReworkCount).toBe(0);
    expect(wf.steps).toHaveLength(3);

    const implA = dynamicAgentId('task', taskId, 'impl-a');
    const implB = dynamicAgentId('task', taskId, 'impl-b');
    const reviewer = dynamicAgentId('task', taskId, 'reviewer');
    expect(implA.startsWith('dyn-task-')).toBe(true);
    expect(wf.steps[0].agentId).toBe(implA);
    expect(wf.steps[1].agentId).toBe(implB);
    expect(wf.steps[2].agentId).toBe('builtin-assistant');
    expect(wf.steps.map((s) => s.status)).toEqual(['completed', 'completed', 'completed']);

    // 步骤会话 agentId/agentName 与动态专家一致
    const s1 = store.getSessionRow(wf.steps[0].sessionId!)!;
    const s2 = store.getSessionRow(wf.steps[1].sessionId!)!;
    const s3 = store.getSessionRow(wf.steps[2].sessionId!)!;
    expect(s1.kind).toBe('step');
    expect(s1.agentId).toBe(implA);
    expect(s1.agentName).toBe('模块A实现工程师');
    expect(s2.agentId).toBe(implB);
    expect(s2.agentName).toBe('模块B实现工程师');
    expect(s3.agentId).toBe('builtin-assistant');

    // 独立 reviewer 的动态专家会话
    const reviewCalls = runner.calls.filter((c) => c.wf.mode === 'review');
    // 默认看板有「验证中 / 交付检查」两个评审阶段，均应由同一个动态 reviewer 承担
    expect(reviewCalls.length).toBeGreaterThanOrEqual(1);
    expect(reviewCalls.every((c) => c.session.agentId === reviewer)).toBe(true);
    expect(reviewCalls[0].session.agentId).toBe(reviewer);
    expect(reviewCalls[0].session.agentName).toBe('独立评审官');

    // 有依赖关系时保持串行（B 依赖 A，集成依赖 A/B）
    expect(runner.maxConcurrentSteps).toBe(1);
    expect(readFile(cwd, 'a.txt')).toBe('A');
    expect(readFile(cwd, 'b.txt')).toBe('B');
  });

  test('A3 复杂计划把实现步骤交给总控或 reviewer 时被拒并给出原因', async () => {
    const { cwd, store } = setup('a3', { git: false });
    const taskId = 'task-a3';
    createTask(store, taskId, cwd);
    const reviewerId = dynamicAgentId('task', taskId, 'reviewer');
    const errors: string[] = [];
    let planTurns = 0;
    const runner = new FakeRunner(store, (call) => {
      if (call.wf.mode === 'plan') {
        planTurns += 1;
        if (planTurns > 1) {
          // 自动返工触发的重规划：直接手动暂停，避免测试无限循环
          orch.pause(taskId);
          return { text: '规划中断。' };
        }
        // 非法 1：通过 agentId 直接把实现步骤交给动态 reviewer
        const toReviewer = sequentialComplexPlan();
        toReviewer.steps[0] = { ...toReviewer.steps[0], agentKey: '', agentId: reviewerId };
        errors.push(String(runner.workflowHooks!.submitPlan(call.ctx, toReviewer).error ?? ''));
        // 非法 2：实现步骤全部由总控自己执行
        const allMain = sequentialComplexPlan();
        allMain.steps[0] = { ...allMain.steps[0], agentKey: 'main' };
        allMain.steps[1] = { ...allMain.steps[1], agentKey: 'main' };
        errors.push(String(runner.workflowHooks!.submitPlan(call.ctx, allMain).error ?? ''));
        // 第三次提交合规计划，本轮不再暂停
        const ok = runner.workflowHooks!.submitPlan(call.ctx, sequentialComplexPlan());
        expect(ok.success).toBe(true);
        return { text: '计划已提交。' };
      }
      if (call.wf.mode === 'step') {
        const step = call.session.planStepId ? store.getPlanStep(call.session.planStepId) : null;
        if (step && step.seq <= 2) writeFile(call.session.cwd, `${step.seq}.txt`, String(step.seq));
        return { text: step && step.seq <= 2 ? '已完成实现并写入文件。' : '已完成集成与汇总。' };
      }
      // 让验收失败 → 自动返工 → 第 2 次规划时暂停
      runner.workflowHooks!.reportReview(call.ctx, {
        passed: false,
        summary: '验收未通过：等待补充测试',
        grades: reviewGrades(store, taskId, true),
        issues: ['缺少单元测试'],
      });
      return { text: '验收未通过。' };
    });
    const orch = new WorkflowOrchestrator(store, runner);
    await startAndWait(orch, taskId);

    expect(errors).toHaveLength(2);
    expect(errors[0]).toContain('reviewer');
    expect(errors[0]).toContain('只读验证/评审');
    expect(errors[1]).toContain('总控自己执行');
    const wf = orch.getWorkflow(taskId);
    // 第三次提交的合规计划已执行 3 个步骤，验收失败后自动返工、进入第 2 次规划再被手动暂停
    expect(wf.plan?.autoReworkCount).toBe(1);
    expect(wf.plan?.pauseKind).toBe('manual');
    expect(eventsOf(store, taskId, 'step_finished').filter((e) => e.status === 'done')).toHaveLength(3);
    const planCalls = runner.calls.filter((c) => c.wf.mode === 'plan');
    expect(planCalls).toHaveLength(2);
    expect(planCalls[1].prompt).toContain('验收未通过：等待补充测试');
  });

  test('A4 已有任务专家复用：重规划可直接引用已有专家 ID、省略 systemPrompt 按名称复用、复用已有 reviewer，重提计划不新增专家行', async () => {
    const { cwd, store } = setup('a4', { git: false });
    const taskId = 'task-a4';
    createTask(store, taskId, cwd);
    const implA = dynamicAgentId('task', taskId, 'impl-a');
    const implB = dynamicAgentId('task', taskId, 'impl-b');
    const reviewer = dynamicAgentId('task', taskId, 'reviewer');
    let planTurns = 0;
    let reviewTurns = 0;
    const planPrompts: string[] = [];
    const secondSubmits: Array<{ success: boolean; error?: string }> = [];
    let runner!: FakeRunner;
    runner = new FakeRunner(store, (call) => {
      if (call.wf.mode === 'plan') {
        planTurns += 1;
        planPrompts.push(call.prompt);
        if (planTurns === 1) {
          const res = runner.workflowHooks!.submitPlan(call.ctx, sequentialComplexPlan());
          expect(res.success).toBe(true);
          return { text: '计划已提交。' };
        }
        // 第二次规划：步骤直接引用已有专家 ID；subagents 省略 systemPrompt 按名称复用；
        // 省略 reviewer 复用已有 reviewer；且有步骤未被 subagents 列出（引用已有专家 ID）。
        const base = sequentialComplexPlan();
        const reusePlan = {
          summary: '复用已有专家与已有 reviewer 的复杂计划。',
          subagents: [{ key: 'impl-a', name: '模块A实现工程师' }],
          steps: [
            { ...base.steps[0], agentKey: '', agentId: implA, dependsOn: [] },
            { ...base.steps[1], agentKey: '', agentId: implB, dependsOn: ['step-1'] },
            { ...base.steps[2], agentKey: 'main', dependsOn: ['step-1', 'step-2'] },
          ],
        };
        const res = runner.workflowHooks!.submitPlan(call.ctx, reusePlan);
        secondSubmits.push({ success: res.success, error: res.error });
        return { text: '复用计划已提交。' };
      }
      if (call.wf.mode === 'step') {
        const step = call.session.planStepId ? store.getPlanStep(call.session.planStepId) : null;
        if (step && step.seq <= 2) {
          writeFile(call.session.cwd, `${step.seq}.txt`, String(step.seq));
          return { text: '已完成实现并写入文件。' };
        }
        return { text: '已完成集成与汇总。' };
      }
      reviewTurns += 1;
      if (reviewTurns === 1) {
        const res = runner.workflowHooks!.reportReview(call.ctx, {
          passed: false,
          summary: '验收未通过：需要复跑复用计划',
          grades: reviewGrades(store, taskId, true),
          issues: ['请基于已有专家重新规划'],
        });
        expect(res.success).toBe(true);
        return { text: '验收未通过。' };
      }
      const res = runner.workflowHooks!.reportReview(call.ctx, {
        passed: true,
        summary: '复用计划验收通过。',
        grades: reviewGrades(store, taskId),
      });
      expect(res.success).toBe(true);
      return { text: '验收通过。' };
    });
    const orch = new WorkflowOrchestrator(store, runner);
    await startAndWait(orch, taskId);

    expect(planTurns).toBe(2);
    expect(secondSubmits).toHaveLength(1);
    expect(secondSubmits[0].success).toBe(true);
    // 规划提示词列出本任务已有动态专家并要求优先复用
    expect(planPrompts[1]).toContain('本任务已有动态专家');
    expect(planPrompts[1]).toContain('优先复用');
    expect(planPrompts[1]).toContain('模块A实现工程师');
    expect(planPrompts[1]).toContain(implA);
    expect(planPrompts[1]).toContain('已有 reviewer');

    const wf = orch.getWorkflow(taskId);
    expect(wf.plan?.status).toBe('completed');
    expect(wf.currentStage?.kind).toBe('done');
    expect(wf.autoReworkCount).toBe(1);
    expect(wf.steps.map((s) => s.status)).toEqual(['completed', 'completed', 'completed']);
    // 复用已有专家与 reviewer：重提计划后仍是原来的 3 条动态专家行，无重复行
    const dynamic = store
      .listAgentRows()
      .filter((a) => a.origin === 'dynamic' && a.sourceTaskId === taskId);
    expect(dynamic.map((a) => a.id).sort()).toEqual([implA, implB, reviewer].sort());
    expect(wf.steps[0].agentId).toBe(implA);
    expect(wf.steps[1].agentId).toBe(implB);
    const reviewCalls = runner.calls.filter((c) => c.wf.mode === 'review');
    expect(reviewCalls.length).toBeGreaterThanOrEqual(2);
    expect(reviewCalls.every((c) => c.session.agentId === reviewer)).toBe(true);
  });
});

// ------------------------------------------------------------------ B. 步骤完成自检

describe('B. 步骤完成自检（防「报喜不报忧」）', () => {
  test('B1 实现步骤声称完成但零改动：自检拦截 → 同会话追问仍无有效改动 → 判失败并自动返工重规划', async () => {
    const { cwd, store } = setup('b1', { git: true });
    const taskId = 'task-b1';
    createTask(store, taskId, cwd);
    let planTurns = 0;
    const stepLog: Array<{ planRound: number; seq: number; sessionId: string; prompt: string }> = [];
    const runner = new FakeRunner(store, (call) => {
      if (call.wf.mode === 'plan') {
        planTurns += 1;
        const res =
          planTurns === 1
            ? runner.workflowHooks!.submitPlan(call.ctx, sequentialComplexPlan())
            : runner.workflowHooks!.submitPlan(call.ctx, simplePlan());
        expect(res.success).toBe(true);
        return { text: '计划已提交。' };
      }
      if (call.wf.mode === 'review') {
        const res = runner.workflowHooks!.reportReview(call.ctx, {
          passed: true,
          summary: '验收通过：实现文件已落地，集成汇总完整。',
          grades: reviewGrades(store, taskId),
        });
        expect(res.success).toBe(true);
        return { text: '验收通过。' };
      }
      const step = call.session.planStepId ? store.getPlanStep(call.session.planStepId) : null;
      expect(step).not.toBeNull();
      stepLog.push({ planRound: planTurns, seq: step!.seq, sessionId: call.sessionId, prompt: call.prompt });
      if (planTurns === 1) {
        // 第一轮：实现步骤声称完成但不产生任何文件改动（含自检追问轮）
        return { text: '已完成实现。' };
      }
      if (step!.seq === 1) {
        writeFile(call.session.cwd, 'impl.txt', 'impl');
        return { text: '已完成实现并写入 impl.txt。' };
      }
      return { text: '已完成集成与汇总。' };
    });
    const orch = new WorkflowOrchestrator(store, runner);
    await startAndWait(orch, taskId);

    const wf = orch.getWorkflow(taskId);
    expect(wf.plan?.status).toBe('completed');
    expect(wf.autoReworkCount).toBe(1);
    expect(wf.feedback ?? '').toContain('自检未通过');
    expect(wf.feedback ?? '').toContain('没有任何文件改动');
    expect(wf.steps).toHaveLength(2);
    expect(wf.steps.every((s) => s.status === 'completed')).toBe(true);

    // 自检事件：首次失败 → 纠正轮仍失败（final）
    const verifications = eventsOf(store, taskId, 'step_verification');
    const firstFail = verifications.find((e) => e.status === 'failed' && (e.payload as any)?.final !== true);
    const finalFail = verifications.find((e) => (e.payload as any)?.final === true);
    expect(firstFail).toBeDefined();
    expect((firstFail!.payload as any).reason).toContain('没有任何文件改动');
    expect(finalFail).toBeDefined();
    expect((finalFail!.payload as any).changed).toBe(false);

    // 同一会话追加了一次纠正提示
    const plan1StepCalls = stepLog.filter((s) => s.planRound === 1 && s.seq === 1);
    expect(plan1StepCalls).toHaveLength(2);
    expect(plan1StepCalls[0].sessionId).toBe(plan1StepCalls[1].sessionId);
    expect(plan1StepCalls[0].prompt).not.toContain('【系统自检未通过】');
    expect(plan1StepCalls[1].prompt).toContain('【系统自检未通过】');
    expect(plan1StepCalls[1].prompt).toContain('没有任何文件改动');

    // 重规划提示词带上了上一次自动返工反馈
    const plan2Call = runner.calls.filter((c) => c.wf.mode === 'plan')[1];
    expect(plan2Call.prompt).toContain('上一次自动返工反馈');
    expect(plan2Call.prompt).toContain('自检未通过');
    expect(plan2Call.prompt).toContain('当前已是第 1 次自动返工');

    // 自动返工事件 source=step
    const reworks = eventsOf(store, taskId, 'rework_requested');
    expect(reworks).toHaveLength(1);
    expect((reworks[0].payload as any).source).toBe('step');
    expect((reworks[0].payload as any).autoReworkCount).toBe(1);
    expect(readFile(cwd, 'impl.txt')).toBe('impl');
  });

  test('B2 实现步骤在自检追问后产生真实改动则放行，不触发返工', async () => {
    const { cwd, store } = setup('b2', { git: true });
    const taskId = 'task-b2';
    createTask(store, taskId, cwd);
    const runner = new FakeRunner(store, (call) => {
      if (call.wf.mode === 'plan') {
        const res = runner.workflowHooks!.submitPlan(call.ctx, sequentialComplexPlan());
        expect(res.success).toBe(true);
        return { text: '计划已提交。' };
      }
      if (call.wf.mode === 'review') {
        runner.workflowHooks!.reportReview(call.ctx, { passed: true, summary: '验收通过。', grades: reviewGrades(store, taskId) });
        return { text: '验收通过。' };
      }
      const step = call.session.planStepId ? store.getPlanStep(call.session.planStepId) : null;
      if (!step) throw new Error('步骤缺失');
      // 步骤 1 首轮只读不写，被自检追问后才真正修改文件；其余步骤正常写文件
      if (step.seq === 2) {
        writeFile(call.session.cwd, 'b.txt', 'B');
        return { text: '已完成模块 B 的实现并写入 b.txt。' };
      }
      if (step.seq === 3) return { text: '已完成集成与汇总改动。' };
      // seq 1
      if (!call.prompt.includes('【系统自检未通过】')) return { text: '已完成实现。' };
      writeFile(call.session.cwd, 'a.txt', 'A');
      return { text: '已完成实现并写入 a.txt。' };
    });
    const orch = new WorkflowOrchestrator(store, runner);
    await startAndWait(orch, taskId);

    const wf = orch.getWorkflow(taskId);
    expect(wf.plan?.status).toBe('completed');
    expect(wf.autoReworkCount).toBe(0);
    expect(eventsOf(store, taskId, 'rework_requested')).toHaveLength(0);
    const verifications = eventsOf(store, taskId, 'step_verification');
    const passed = verifications.find((e) => e.status === 'done');
    expect(passed).toBeDefined();
    expect((passed!.payload as any).changed).toBe(true);
    expect(readFile(cwd, 'a.txt')).toBe('A');
  });

  test('B3 完成总结里明写「尚未完成」即使有文件改动也判未通过', async () => {
    const { cwd, store } = setup('b3', { git: false });
    const taskId = 'task-b3';
    createTask(store, taskId, cwd);
    let planTurns = 0;
    const runner = new FakeRunner(store, (call) => {
      if (call.wf.mode === 'plan') {
        planTurns += 1;
        if (planTurns > 1) {
          orch.pause(taskId);
          return { text: '规划中断。' };
        }
        const res = runner.workflowHooks!.submitPlan(call.ctx, sequentialComplexPlan());
        expect(res.success).toBe(true);
        return { text: '计划已提交。' };
      }
      if (call.wf.mode === 'review') {
        runner.workflowHooks!.reportReview(call.ctx, {
          passed: false,
          summary: '验收未通过：实现未完成',
          grades: reviewGrades(store, taskId, true),
          issues: ['步骤未完成'],
        });
        return { text: '验收未通过。' };
      }
      const step = call.session.planStepId ? store.getPlanStep(call.session.planStepId) : null;
      if (!step) throw new Error('步骤缺失');
      return { text: '只完成只读调研，尚未完成实现。' };
    });
    const orch = new WorkflowOrchestrator(store, runner);
    await startAndWait(orch, taskId);

    const wf = orch.getWorkflow(taskId);
    // 步骤 1 自检未通过 → 自动返工 → 第 2 次规划被暂停
    expect(wf.plan?.pauseKind).toBe('manual');
    expect(wf.autoReworkCount).toBe(1);
    const verifications = eventsOf(store, taskId, 'step_verification');
    expect(verifications.length).toBeGreaterThanOrEqual(1);
    expect(String((verifications[0].payload as any).reason)).toContain('未完成');
    expect(wf.feedback ?? '').toContain('自检未通过');
  });
});

// ------------------------------------------------------------------ C. 自动返工 + 降级门禁

describe('C. 验证失败自动返工（上限 3 次）与降级门禁', () => {
  function writeBuildPkg(cwd: string, buildOk: boolean): void {
    writeFile(
      cwd,
      'package.json',
      JSON.stringify(
        {
          name: 'starup-degraded-fixture',
          private: true,
          version: '1.0.0',
          scripts: {
            build: 'node build.js',
            test: 'node -e "process.exit(1)"',
          },
        },
        null,
        2
      ) + '\n'
    );
    writeFile(cwd, 'build.js', buildOk ? "console.log('build ok');\n" : "console.error('build broken');\nprocess.exit(1);\n");
    // 提交构建夹具，避免实现步骤写成未纳入版本库的脏文件
    git(cwd, ['add', '-A']);
    git(cwd, ['-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'add build fixture']);
  }

  test('C1 评审失败自动返工（不暂停）→ 反馈持久化 + 跨实例重启仍生效 → 3 次后降级门禁仅编译通过并交付', async () => {
    const { cwd, store } = setup('c1', { git: true });
    writeBuildPkg(cwd, true);
    const taskId = 'task-c1';
    createTask(store, taskId, cwd);

    // ---- 第一段：review 失败 → 自动返工 → 第二次规划时手动暂停（模拟重启）
    let planTurns1 = 0;
    let runner1!: FakeRunner;
    runner1 = new FakeRunner(store, (call) => {
      if (call.wf.mode === 'plan') {
        planTurns1 += 1;
        if (planTurns1 === 1) {
          const res = runner1.workflowHooks!.submitPlan(call.ctx, oneStepPlan());
          expect(res.success).toBe(true);
          return { text: '计划已提交。' };
        }
        // 第 2 次规划（自动返工触发的重规划）时暂停
        orch1.pause(taskId);
        return { text: '规划被暂停。' };
      }
      if (call.wf.mode === 'step') {
        writeFile(call.session.cwd, 'work.txt', `round-${planTurns1}`);
        return { text: '已完成实现并写入 work.txt。' };
      }
      const res = runner1.workflowHooks!.reportReview(call.ctx, {
        passed: false,
        summary: '验收未通过：缺少单元测试',
        grades: reviewGrades(store, taskId, true),
        issues: ['需要补充针对 work.txt 的单元测试'],
      });
      expect(res.success).toBe(true);
      return { text: '验收未通过。' };
    });
    const orch1 = new WorkflowOrchestrator(store, runner1);
    await startAndWait(orch1, taskId);

    const wf1 = orch1.getWorkflow(taskId);
    expect(wf1.plan?.status).toBe('paused');
    expect(wf1.plan?.pauseKind).toBe('manual');
    expect(wf1.plan?.autoReworkCount).toBe(1);
    expect(wf1.plan?.feedback ?? '').toContain('验收未通过：缺少单元测试');
    expect(wf1.currentStage?.kind).toBe('execution');
    // 没有停在 review_failed 等用户
    expect(eventsOf(store, taskId, 'rework_requested')).toHaveLength(1);
    expect((eventsOf(store, taskId, 'rework_requested')[0].payload as any).source).toBe('review');

    // ---- 第二段：全新 runner + 全新 orchestrator（同一数据库）继续，证明反馈与计数跨重启持久化
    let planTurns2 = 0;
    const planPrompts2: string[] = [];
    let runner2!: FakeRunner;
    runner2 = new FakeRunner(store, (call) => {
      if (call.wf.mode === 'plan') {
        planTurns2 += 1;
        planPrompts2.push(call.prompt);
        const res = runner2.workflowHooks!.submitPlan(call.ctx, oneStepPlan());
        expect(res.success).toBe(true);
        return { text: '计划已提交。' };
      }
      if (call.wf.mode === 'step') {
        writeFile(call.session.cwd, 'work.txt', `round2-${planTurns2}`);
        return { text: '已完成实现并写入 work.txt。' };
      }
      const res = runner2.workflowHooks!.reportReview(call.ctx, {
        passed: false,
        summary: '验收未通过：缺少单元测试',
        grades: reviewGrades(store, taskId, true),
        issues: ['需要补充针对 work.txt 的单元测试'],
      });
      expect(res.success).toBe(true);
      return { text: '验收未通过。' };
    });
    const orch2 = new WorkflowOrchestrator(store, runner2);
    await startAndWait(orch2, taskId);

    // 重启后的第一次规划提示词带上了上一次返工反馈
    expect(planPrompts2[0]).toContain('上一次自动返工反馈');
    expect(planPrompts2[0]).toContain('验收未通过：缺少单元测试');
    expect(planPrompts2[0]).toContain('当前已是第 1 次自动返工');
    expect(planTurns2).toBe(3); // 第 2、3 次自动返工各重规划一次，第 4 次评审失败进入降级门禁

    const wf2 = orch2.getWorkflow(taskId);
    expect(wf2.plan?.status).toBe('completed');
    expect(wf2.currentStage?.kind).toBe('done');
    expect(wf2.plan?.degraded).toBe(true);
    expect(wf2.degraded).toBe(true);
    expect(wf2.autoReworkCount).toBe(3);
    expect(wf2.maxAutoRework).toBe(3);
    expect(wf2.feedback ?? '').toContain('验收未通过：缺少单元测试');

    // rework_requested 恰好 3 次（每次 autoReworkCount 递增到 3 为止）
    const reworks = eventsOf(store, taskId, 'rework_requested');
    expect(reworks).toHaveLength(3);
    expect(reworks.map((e) => (e.payload as any).autoReworkCount)).toEqual([1, 2, 3]);
    expect(reworks.every((e) => (e.payload as any).auto === true && (e.payload as any).maxAutoRework === 3)).toBe(true);

    // 第 4 次评审失败后进入降级门禁：只跑编译类命令（build），不跑会失败的 test
    const degradedPassed = eventsOf(store, taskId, 'degraded_passed');
    expect(degradedPassed).toHaveLength(1);
    const dp = degradedPassed[0].payload as any;
    expect(dp.degraded).toBe(true);
    expect(dp.mode).toBe('compile');
    expect(dp.source).toBe('review');
    expect(Array.isArray(dp.checks)).toBe(true);
    expect(dp.checks.length).toBe(1);
    expect(dp.checks[0].label).toBe('npm run build');
    expect(dp.checks[0].ok).toBe(true);
    expect(eventsOf(store, taskId, 'degraded_failed')).toHaveLength(0);
    // 评审运行 4 次（3 次失败 + 第 4 次进入降级前的那次；降级后不再评审）
    expect(runner1.calls.filter((c) => c.wf.mode === 'review')).toHaveLength(1);
    expect(runner2.calls.filter((c) => c.wf.mode === 'review')).toHaveLength(3);
  });

  test('C2 降级门禁编译失败：记录失败证据并暂停等待人工处理，不标记降级交付', async () => {
    const { cwd, store } = setup('c2', { git: true });
    writeBuildPkg(cwd, false);
    const taskId = 'task-c2';
    createTask(store, taskId, cwd);
    const t = Date.now();
    const seededPlan: TaskPlan = {
      taskId,
      summary: '已批准的存量计划（自动返工已达上限）',
      status: 'executing',
      pauseReason: null,
      pauseKind: null,
      error: null,
      runCount: 0,
      version: 2,
      approvedAt: t,
      acceptedAt: null,
      reworkCount: 3,
      autoReworkCount: 3,
      feedback: '前 3 次自动返工均未通过评审：缺少单元测试',
      degraded: false,
      schedulingVersion: 2,
      createdAt: t,
      updatedAt: t,
    };
    store.upsertTaskPlan(seededPlan);
    store.insertPlanStep({
      id: 'seed-step-1',
      taskId,
      seq: 1,
      title: '实现核心功能并写入成果文件',
      description: '写入成果文件',
      instruction: '在仓库中新增 work.txt 并写入 done，完成后汇报。',
      agentId: 'builtin-assistant',
      modelConfigId: null,
      modelId: null,
      dependsOn: [],
      acceptance: [],
      status: 'pending',
      attempts: 0,
      output: null,
      error: null,
      sessionId: null,
      startedAt: null,
      finishedAt: null,
      updatedAt: t,
    });

    let runner!: FakeRunner;
    runner = new FakeRunner(store, (call) => {
      if (call.wf.mode === 'step') {
        writeFile(call.session.cwd, 'work.txt', 'done');
        return { text: '已完成实现并写入 work.txt。' };
      }
      if (call.wf.mode === 'review') {
        runner.workflowHooks!.reportReview(call.ctx, {
          passed: false,
          summary: '验收未通过：缺少单元测试',
          grades: reviewGrades(store, taskId, true),
          issues: ['需要补充单元测试'],
        });
        return { text: '验收未通过。' };
      }
      throw new Error('C2 已达到返工上限，不应再次规划');
    });
    const orch = new WorkflowOrchestrator(store, runner);
    await startAndWait(orch, taskId);

    const wf = orch.getWorkflow(taskId);
    expect(wf.plan?.status).toBe('paused');
    expect(wf.plan?.pauseKind).toBe('review_failed');
    expect(wf.plan?.degraded).not.toBe(true);
    expect(wf.autoReworkCount).toBe(3);
    expect(wf.plan?.pauseReason ?? '').toContain('降级验收仍未通过');
    expect(wf.plan?.pauseReason ?? '').toContain('npm run build');
    expect(eventsOf(store, taskId, 'degraded_failed')).toHaveLength(1);
    expect(eventsOf(store, taskId, 'degraded_passed')).toHaveLength(0);
    // 达到上限后不再产生新的 rework_requested / 规划运行
    expect(eventsOf(store, taskId, 'rework_requested')).toHaveLength(0);
    expect(runner.calls.filter((c) => c.wf.mode === 'plan')).toHaveLength(0);
    expect(wf.currentStage?.kind).toBe('review');
    // 第 3 次返工的反馈仍在
    expect(wf.feedback ?? '').toContain('缺少单元测试');
  });
});

// ------------------------------------------------------------------ D. DAG 并行执行

describe('D. DAG 并行执行与隔离合并', () => {
  test('D1 两个无依赖步骤真正并发（隔离 worktree）→ 串行合并回任务工作树 → 集成步骤看到双方产物 → 清理临时 worktree/分支', async () => {
    const { cwd, store } = setup('d1', { git: true });
    const taskId = 'task-d1';
    createTask(store, taskId, cwd, { isolation: true });
    let arrived = 0;
    let releaseBarrier!: () => void;
    const barrier = new Promise<void>((resolve) => {
      releaseBarrier = resolve;
    });
    const stepCwds: Record<number, string> = {};
    let runner!: FakeRunner;
    runner = new FakeRunner(store, async (call) => {
      if (call.wf.mode === 'plan') {
        const res = runner.workflowHooks!.submitPlan(call.ctx, parallelComplexPlan());
        expect(res.success).toBe(true);
        return { text: '计划已提交。' };
      }
      if (call.wf.mode === 'review') {
        const res = runner.workflowHooks!.reportReview(call.ctx, {
          passed: true,
          summary: '验收通过：A、B 已合并，集成步骤确认了双方产物。',
          grades: reviewGrades(store, taskId),
        });
        expect(res.success).toBe(true);
        return { text: '验收通过。' };
      }
      const step = call.session.planStepId ? store.getPlanStep(call.session.planStepId) : null;
      if (!step) throw new Error('步骤缺失');
      stepCwds[step.seq] = call.session.cwd;
      if (step.seq === 1 || step.seq === 2) {
        // 两个步骤必须同时在跑：若被串行调度，第一个会等栅栏超时失败
        arrived += 1;
        if (arrived === 2) releaseBarrier();
        await Promise.race([
          barrier,
          new Promise<void>((_, reject) => setTimeout(() => reject(new Error('并行栅栏超时：步骤未并发执行')), 8000)),
        ]);
        if (step.seq === 1) writeFile(call.session.cwd, 'a.txt', 'A');
        else writeFile(call.session.cwd, 'b.txt', 'B');
        return { text: step.seq === 1 ? '已完成模块 A 的实现并写入 a.txt。' : '已完成模块 B 的实现并写入 b.txt。' };
      }
      // 集成步骤在任务工作树执行，必须看到双方已经合并的产物
      expect(path.resolve(call.session.cwd)).toBe(path.resolve(cwd));
      expect(readFile(cwd, 'a.txt')).toBe('A');
      expect(readFile(cwd, 'b.txt')).toBe('B');
      return { text: '已完成集成与汇总改动。' };
    });
    const orch = new WorkflowOrchestrator(store, runner);
    await startAndWait(orch, taskId);

    const wf = orch.getWorkflow(taskId);
    expect(wf.plan?.status).toBe('completed');
    expect(wf.autoReworkCount).toBe(0);
    expect(wf.steps.map((s) => s.status)).toEqual(['completed', 'completed', 'completed']);
    expect(runner.maxConcurrentSteps).toBe(2);

    // 并行步骤各自在独立 worktree 中执行；集成步骤回到任务工作树
    expect(path.resolve(stepCwds[1])).not.toBe(path.resolve(cwd));
    expect(path.resolve(stepCwds[2])).not.toBe(path.resolve(cwd));
    expect(path.resolve(stepCwds[1])).not.toBe(path.resolve(stepCwds[2]));
    expect(path.resolve(stepCwds[3])).toBe(path.resolve(cwd));
    const s1 = store.getSessionRow(wf.steps[0].sessionId!)!;
    const s2 = store.getSessionRow(wf.steps[1].sessionId!)!;
    expect(s1.branch ?? '').toMatch(/^starup-step-/);
    expect(s2.branch ?? '').toMatch(/^starup-step-/);
    expect(s1.branch).not.toBe(s2.branch);

    // 合并后的任务工作树有双方产物、无冲突、无临时 worktree/分支残留
    expect(readFile(cwd, 'a.txt')).toBe('A');
    expect(readFile(cwd, 'b.txt')).toBe('B');
    const worktrees = git(cwd, ['worktree', 'list', '--porcelain'])
      .split(/\r?\n/)
      .filter((l) => l.startsWith('worktree '));
    expect(worktrees).toHaveLength(1);
    expect(git(cwd, ['branch', '--list', 'starup-step-*'])).toBe('');
    expect(eventsOf(store, taskId, 'info').some((e) => (e.payload as any)?.parallel === true)).toBe(true);
    expect(eventsOf(store, taskId, 'rework_requested')).toHaveLength(0);
  });

  test('D2 并行步骤修改同一文件导致合并冲突：失败步骤进入自动返工，重规划后完成且无冲突残留', async () => {
    const { cwd, store } = setup('d2', { git: true });
    const taskId = 'task-d2';
    createTask(store, taskId, cwd, { isolation: true });
    let planTurns = 0;
    const conflictPlan = () => {
      const base = parallelComplexPlan();
      base.steps[0] = { ...base.steps[0], title: '实现模块 X 的配置写入', instruction: '在仓库中写入 shared.txt 内容 X' };
      base.steps[1] = { ...base.steps[1], title: '实现模块 Y 的配置写入', instruction: '在仓库中写入 shared.txt 内容 Y' };
      base.steps[2] = { ...base.steps[2], instruction: '确认两个模块的写入已合并，整理交付总结。' };
      return base;
    };
    let runner!: FakeRunner;
    runner = new FakeRunner(store, (call) => {
      if (call.wf.mode === 'plan') {
        planTurns += 1;
        if (planTurns === 1) {
          const res = runner.workflowHooks!.submitPlan(call.ctx, conflictPlan());
          expect(res.success).toBe(true);
        } else {
          // 冲突后重规划为 1 步简单计划：解决冲突并写入解决标记
          const res = runner.workflowHooks!.submitPlan(call.ctx, {
            summary: '修复并行合并冲突并重新交付。',
            steps: [
              {
                title: '修复合并冲突并写入解决文件',
                description: '处理 shared.txt 合并冲突',
                instruction: '在仓库中新增 resolved.txt 并写入 resolved。',
                agentKey: 'main',
              },
            ],
          });
          expect(res.success).toBe(true);
        }
        return { text: '计划已提交。' };
      }
      if (call.wf.mode === 'review') {
        const res = runner.workflowHooks!.reportReview(call.ctx, {
          passed: true,
          summary: '验收通过：冲突已解决，交付物完整。',
          grades: reviewGrades(store, taskId),
        });
        expect(res.success).toBe(true);
        return { text: '验收通过。' };
      }
      const step = call.session.planStepId ? store.getPlanStep(call.session.planStepId) : null;
      if (!step) throw new Error('步骤缺失');
      if (planTurns === 1) {
        if (step.seq === 1) {
          writeFile(call.session.cwd, 'shared.txt', 'X\n');
          return { text: '已完成模块 X 的配置写入（shared.txt = X）。' };
        }
        if (step.seq === 2) {
          writeFile(call.session.cwd, 'shared.txt', 'Y\n');
          return { text: '已完成模块 Y 的配置写入（shared.txt = Y）。' };
        }
        throw new Error('D2 第一轮计划不应执行到集成步骤（合并应已冲突失败）');
      }
      writeFile(call.session.cwd, 'resolved.txt', 'resolved');
      return { text: '已完成冲突修复并写入 resolved.txt。' };
    });
    const orch = new WorkflowOrchestrator(store, runner);
    await startAndWait(orch, taskId);

    const wf = orch.getWorkflow(taskId);
    expect(wf.plan?.status).toBe('completed');
    expect(wf.autoReworkCount).toBe(1);
    expect(planTurns).toBe(2);
    expect(wf.steps.map((s) => s.status)).toEqual(['completed']);

    const reworks = eventsOf(store, taskId, 'rework_requested');
    expect(reworks).toHaveLength(1);
    expect((reworks[0].payload as any).source).toBe('step');
    expect(reworks[0].title).toContain('自动返工（第 1 次）');
    expect(wf.feedback ?? '').toContain('并行步骤执行失败');

    const mergeFail = eventsOf(store, taskId, 'step_verification').find((e) => (e.payload as any)?.reason === 'merge_conflict');
    expect(mergeFail).toBeDefined();
    expect(String(mergeFail!.title)).toContain('合并失败');
    // 冲突证据写入失败步骤
    expect(String(wf.feedback ?? '')).toContain('发生冲突');

    // 无冲突残留、临时 worktree/分支已清理
    expect(git(cwd, ['diff', '--name-only', '--diff-filter=U'])).toBe('');
    const status = git(cwd, ['status', '--porcelain']);
    expect(status).not.toMatch(/^(UU|AA|DD|AU|UA|DU|UD) /m);
    expect(readFile(cwd, 'shared.txt')).toBe('X\n');
    expect(readFile(cwd, 'resolved.txt')).toBe('resolved');
    const worktrees = git(cwd, ['worktree', 'list', '--porcelain'])
      .split(/\r?\n/)
      .filter((l) => l.startsWith('worktree '));
    expect(worktrees).toHaveLength(1);
    expect(git(cwd, ['branch', '--list', 'starup-step-*'])).toBe('');
  });

  test('D3 非 Git 工作目录无法隔离：回退串行执行并写回退事件', async () => {
    const { cwd, store } = setup('d3', { git: false });
    const taskId = 'task-d3';
    createTask(store, taskId, cwd, { isolation: true });
    let runner!: FakeRunner;
    runner = new FakeRunner(store, (call) => {
      if (call.wf.mode === 'plan') {
        const res = runner.workflowHooks!.submitPlan(call.ctx, parallelComplexPlan());
        expect(res.success).toBe(true);
        return { text: '计划已提交。' };
      }
      if (call.wf.mode === 'review') {
        const res = runner.workflowHooks!.reportReview(call.ctx, {
          passed: true,
          summary: '验收通过：串行落地的产物完整。',
          grades: reviewGrades(store, taskId),
        });
        expect(res.success).toBe(true);
        return { text: '验收通过。' };
      }
      const step = call.session.planStepId ? store.getPlanStep(call.session.planStepId) : null;
      if (!step) throw new Error('步骤缺失');
      expect(path.resolve(call.session.cwd)).toBe(path.resolve(cwd));
      if (step.seq === 1) {
        writeFile(call.session.cwd, 'a.txt', 'A');
        return { text: '已完成模块 A 的实现并写入 a.txt。' };
      }
      if (step.seq === 2) {
        expect(fs.existsSync(path.join(cwd, 'a.txt'))).toBe(true);
        writeFile(call.session.cwd, 'b.txt', 'B');
        return { text: '已完成模块 B 的实现并写入 b.txt。' };
      }
      expect(fs.existsSync(path.join(cwd, 'a.txt'))).toBe(true);
      expect(fs.existsSync(path.join(cwd, 'b.txt'))).toBe(true);
      return { text: '已完成集成与汇总改动。' };
    });
    const orch = new WorkflowOrchestrator(store, runner);
    await startAndWait(orch, taskId);

    const wf = orch.getWorkflow(taskId);
    expect(wf.plan?.status).toBe('completed');
    expect(wf.steps.map((s) => s.status)).toEqual(['completed', 'completed', 'completed']);
    // 非 Git 回退：所有步骤串行在任务工作目录执行
    expect(runner.maxConcurrentSteps).toBe(1);
    expect(readFile(cwd, 'a.txt')).toBe('A');
    expect(readFile(cwd, 'b.txt')).toBe('B');
    const fallback = eventsOf(store, taskId, 'info').find((e) => (e.payload as any)?.parallelFallback === true);
    expect(fallback).toBeDefined();
    expect(String((fallback!.payload as any).reason)).toContain('Git');
    expect(wf.autoReworkCount).toBe(0);
  });
});

// ------------------------------------------------------------------ E. 结构化验收（逐条 grades）

describe('E. 结构化验收：稳定编号的验收标准与逐条 grades', () => {
  test('E1 评审 prompt 列出各步骤验收标准编号；非法 grades 被拒；失败条款与证据进入产物、事件与自动返工反馈', async () => {
    const { cwd, store } = setup('e1', { git: false });
    const taskId = 'task-e1';
    createTask(store, taskId, cwd);
    let planTurns = 0;
    const reviewPrompts: string[] = [];
    const rejections: Array<{ success: boolean; error?: string }> = [];
    let runner!: FakeRunner;
    runner = new FakeRunner(store, (call) => {
      if (call.wf.mode === 'plan') {
        planTurns += 1;
        if (planTurns > 1) {
          // 自动返工触发的重规划：直接手动暂停，避免测试无限循环
          orch.pause(taskId);
          return { text: '规划中断。' };
        }
        const res = runner.workflowHooks!.submitPlan(call.ctx, sequentialComplexPlan());
        expect(res.success).toBe(true);
        return { text: '计划已提交。' };
      }
      if (call.wf.mode === 'step') {
        const step = call.session.planStepId ? store.getPlanStep(call.session.planStepId) : null;
        if (step && step.seq <= 2) writeFile(call.session.cwd, `${step.seq}.txt`, String(step.seq));
        return { text: step && step.seq <= 2 ? '已完成实现并写入文件。' : '已完成集成与汇总。' };
      }
      // review 回合：先提交多种非法 grades，验证全部被拒且不会写入结论
      reviewPrompts.push(call.prompt);
      const hook = runner.workflowHooks!;
      const valid = [
        { criteriaId: 'step-1-c1', passed: true, evidence: 'a.txt 存在且内容为 A（已读取文件）' },
        { criteriaId: 'step-2-c1', passed: false, evidence: 'b.txt 不存在：目录中缺少渲染产物' },
        { criteriaId: 'step-3-c1', passed: true, evidence: '集成汇总说明完整，无遗留项' },
      ];
      rejections.push(hook.reportReview(call.ctx, { passed: false, summary: '缺 grades' }));
      rejections.push(
        hook.reportReview(call.ctx, { passed: false, summary: '重复', grades: [valid[0], valid[0], valid[1], valid[2]] })
      );
      rejections.push(
        hook.reportReview(call.ctx, {
          passed: false,
          summary: '多余',
          grades: [...valid, { criteriaId: 'step-9-c1', passed: true, evidence: '自造编号' }],
        })
      );
      rejections.push(
        hook.reportReview(call.ctx, {
          passed: false,
          summary: '非布尔',
          grades: [valid[0], { criteriaId: 'step-2-c1', passed: 'no', evidence: 'b.txt 不存在' }, valid[2]],
        })
      );
      rejections.push(
        hook.reportReview(call.ctx, {
          passed: false,
          summary: '无证据',
          grades: [valid[0], { criteriaId: 'step-2-c1', passed: false, evidence: '  ' }, valid[2]],
        })
      );
      rejections.push(hook.reportReview(call.ctx, { passed: true, summary: '总体与逐条不一致', grades: valid }));
      // 非法提交不占用本轮结论：随后提交合规的逐条结果
      const ok = hook.reportReview(call.ctx, {
        passed: false,
        summary: '验收未通过：B 产物缺失',
        grades: valid,
        issues: ['补齐 b.txt'],
      });
      expect(ok.success).toBe(true);
      return { text: '验收未通过。' };
    });
    const orch = new WorkflowOrchestrator(store, runner);
    await startAndWait(orch, taskId);

    // 1) 评审 prompt 带稳定编号的验收标准（无验收标准的步骤回退 c1 默认条款）
    expect(reviewPrompts.length).toBeGreaterThanOrEqual(1);
    const prompt = reviewPrompts[0];
    expect(prompt).toContain('各步骤验收标准');
    expect(prompt).toContain('step-1-c1：a.txt 存在且内容为 A');
    expect(prompt).toContain('step-2-c1：b.txt 存在且内容为 B');
    expect(prompt).toContain(`step-3-c1：${DEFAULT_REVIEW_CRITERION}`);
    expect(prompt).toContain('grades');

    // 2) 缺失/重复/多余/非布尔/无证据/总体不一致全部被拒，并给出可执行提示
    expect(rejections.every((r) => r.success === false)).toBe(true);
    expect(rejections[0].error ?? '').toContain('grades 缺失');
    expect(rejections[1].error ?? '').toContain('重复');
    expect(rejections[2].error ?? '').toContain('未知或多余');
    expect(rejections[3].error ?? '').toContain('passed 必须是 true 或 false');
    expect(rejections[4].error ?? '').toContain('缺少 evidence');
    expect(rejections[5].error ?? '').toContain('不一致');

    // 3) 未过条款连同证据进入自动返工反馈
    const wf = orch.getWorkflow(taskId);
    expect(wf.autoReworkCount).toBe(1);
    expect(wf.feedback ?? '').toContain('[step-2-c1] b.txt 存在且内容为 B');
    expect(wf.feedback ?? '').toContain('b.txt 不存在：目录中缺少渲染产物');

    // 4) review_submitted 事件 payload 带逐条结果与未过条款
    const ev = eventsOf(store, taskId, 'review_submitted')[0];
    expect(ev.status).toBe('failed');
    const payload = ev.payload as any;
    expect(payload.passed).toBe(false);
    expect(payload.totalCriteria).toBe(3);
    expect(payload.passedCriteria).toBe(2);
    expect(payload.failedCriteriaIds).toEqual(['step-2-c1']);
    expect(payload.grades).toHaveLength(3);
    expect(payload.grades[1]).toMatchObject({
      criteriaId: 'step-2-c1',
      passed: false,
      evidence: 'b.txt 不存在：目录中缺少渲染产物',
    });
    expect(String(ev.detail)).toContain('**未通过条款**');
    expect(String(ev.detail)).toContain('[step-2-c1]');

    // 5) 验证产物文本带未过条款与证据，且结构化逐条结果可回读
    const artifact = wf.artifacts.find((a) => a.type === 'review')!;
    expect(artifact.title).toContain('验收未通过');
    const parsed = splitReviewGradesBlock(artifact.content);
    expect(parsed.grades.map((g) => `${g.criteriaId}:${g.passed}`)).toEqual(['step-1-c1:true', 'step-2-c1:false', 'step-3-c1:true']);
    expect(parsed.grades[1].evidence).toBe('b.txt 不存在：目录中缺少渲染产物');
    expect(parsed.body).toContain('**未通过条款**');
    expect(parsed.body).not.toContain('starup-review-grades');
  });
});

describe('E. 结构化验收 · 逐条全部通过', () => {
  test('E2 逐条全部通过且 passed=true：验收通过并保留逐条结果（无未通过条款）', async () => {
    const { cwd, store } = setup('e2', { git: false });
    const taskId = 'task-e2';
    createTask(store, taskId, cwd);
    let runner!: FakeRunner;
    runner = new FakeRunner(store, (call) => {
      if (call.wf.mode === 'plan') {
        const res = runner.workflowHooks!.submitPlan(call.ctx, simplePlan());
        expect(res.success).toBe(true);
        return { text: '计划已提交。' };
      }
      if (call.wf.mode === 'review') {
        // simplePlan 两步都没有写验收标准：逐条条款回退为每步各一条默认条款 c1
        const res = runner.workflowHooks!.reportReview(call.ctx, {
          passed: true,
          summary: '验收通过：实现文件已落地且集成完整。',
          grades: reviewGrades(store, taskId),
        });
        expect(res.success).toBe(true);
        return { text: '验收通过。' };
      }
      const step = call.session.planStepId ? store.getPlanStep(call.session.planStepId) : null;
      if (step && step.seq === 1) writeFile(call.session.cwd, 'impl.txt', 'impl');
      return { text: '已完成本步骤。' };
    });
    const orch = new WorkflowOrchestrator(store, runner);
    await startAndWait(orch, taskId);

    const wf = orch.getWorkflow(taskId);
    expect(wf.plan?.status).toBe('completed');
    expect(wf.autoReworkCount).toBe(0);
    const artifact = wf.artifacts.find((a) => a.type === 'review')!;
    expect(artifact.title).toContain('验收通过');
    const parsed = splitReviewGradesBlock(artifact.content);
    expect(parsed.grades.map((g) => g.criteriaId)).toEqual(['step-1-c1', 'step-2-c1']);
    expect(parsed.grades.every((g) => g.passed)).toBe(true);
    expect(parsed.body).not.toContain('**未通过条款**');
    const ev = eventsOf(store, taskId, 'review_submitted')[0];
    expect((ev.payload as any).failedCriteriaIds).toEqual([]);
    expect((ev.payload as any).grades).toHaveLength(2);
  });
});
