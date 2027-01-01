/**
 * 看板任务新编排（总控直驱 + 按需派发子代理）回归测试。
 * 真实 WorkflowOrchestrator + WebStore + 临时 Git 仓库；FakeRunner 只替代模型调用与工作流会话创建，
 * 所有工作流 hook（dispatch_worker / wait_worker / merge_worker / complete_task 等）都走编排器真实实现，不调用大模型。
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { WebStore } from '../store';
import { WorkflowOrchestrator, type WorkflowRunnerLike } from '../orchestrator';
import type { WorkflowHookContext, WorkflowHooks, WorkflowRunInfo, WorkflowTurnResult } from '../runner';
import type { PlanRevision, PlanStep, SessionRow, TaskEvent, TaskPlan, UiMessage, WorkflowWorker } from '../types';
import { COORDINATOR_AGENT_ID } from '../roles';
import { ensureDefaultBoard } from '../boards';
import { cleanupWorktree, provisionWorktree } from '../workspaces';

// 用例在临时仓库里真实跑 git worktree / 提交 / 合并，全量并行跑时放宽等待与用例超时。
jest.setTimeout(120000);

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

async function waitFor(fn: () => boolean, timeoutMs = 15000, label = '条件'): Promise<void> {
  const start = Date.now();
  while (!fn()) {
    if (Date.now() - start > timeoutMs) throw new Error(`等待${label}超时`);
    await sleep(10);
  }
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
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
    description: '总控直驱编排测试任务',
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

interface TurnReply {
  status?: WorkflowTurnResult['status'];
  error?: string;
  text?: string;
}

interface TurnCall {
  sessionId: string;
  session: SessionRow;
  /** 传给模型的文本（用户原话 + 系统指令）；纯系统触发时只有系统指令。 */
  prompt: string;
  /** 用户原话（role:'user' 落库的原文）；纯系统触发时为 null。 */
  content: string | null;
  /** 本轮系统指令（不落库，拼入 system prompt）。 */
  directive: string;
  /** 无用户原话时落库的 role:'system' 记录消息。 */
  record: string;
  wf: WorkflowRunInfo;
  runId: string;
  ctx: WorkflowHookContext;
  index: number;
}

type OnTurn = (call: TurnCall) => Promise<TurnReply | void> | TurnReply | void;

/** 伪会话/伪运行 id 全局递增：同一个数据库上新建多个 FakeRunner（模拟重启）也不会主键冲突。 */
let fakeIdSeq = 0;

/** 伪 Runner：只做会话落库与「执行测试回调 + 写最终回复」，模型输出全部由 onTurn 决定。 */
class FakeRunner implements WorkflowRunnerLike {
  workflowHooks: WorkflowHooks | null = null;
  calls: TurnCall[] = [];
  stoppedSessions: string[] = [];
  onAutoFlowTask?: (taskId: string) => void;
  onTaskStageChanged?: (taskId: string, from: string | null, to: string, row: SessionRow) => void;
  isTaskBusy?: (taskId: string) => boolean;
  onTaskRunSettled?: (taskId: string) => void;
  runConflictResolveTurn?: WorkflowRunnerLike['runConflictResolveTurn'];
  resolveTaskRunMode?: WorkflowRunnerLike['resolveTaskRunMode'];
  onDeliveredTaskMessage?: WorkflowRunnerLike['onDeliveredTaskMessage'];
  onAwaitingAcceptanceMessage?: WorkflowRunnerLike['onAwaitingAcceptanceMessage'];
  /** 同一时刻在跑的子代理回合数峰值（用于证明并行）。 */
  activeWorkers = 0;
  maxConcurrentWorkers = 0;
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
      title: typeof opts.title === 'string' ? opts.title : `子代理会话 ${seq}`,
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
    content: string | null,
    wf: WorkflowRunInfo,
    opts: { attachmentIds?: string[]; systemDirective?: string; systemRecord?: string } = {}
  ): Promise<{ runId: string; result: Promise<WorkflowTurnResult>; message?: UiMessage; eventSeq?: number }> {
    const session = this.store.getSessionRow(sessionId);
    if (!session) throw new Error(`workflow session missing: ${sessionId}`);
    const runId = `fake-run-${++fakeIdSeq}`;
    const text = typeof content === 'string' ? content.trim() : '';
    const directive = (opts.systemDirective ?? '').trim();
    const record = (opts.systemRecord ?? '').trim();
    const message = text
      ? this.store.addMessage(sessionId, { role: 'user', content: text })
      : record
        ? this.store.addMessage(sessionId, { role: 'system', content: record })
        : undefined;
    const ctx: WorkflowHookContext = {
      taskId: wf.taskId,
      runId,
      agentId: session.agentId,
      stageId: wf.stageId,
      stepId: wf.stepId,
    };
    const call: TurnCall = {
      sessionId,
      session,
      // 模型可见输入：用户原话（若有，此时 Runner 不再落 systemRecord）/ 无用户原话时的系统记录 / 本轮系统指令
      prompt: [text, text ? '' : record, directive].filter(Boolean).join('\n'),
      content,
      directive,
      record,
      wf,
      runId,
      ctx,
      index: this.calls.length,
    };
    this.calls.push(call);
    const isWorker = wf.mode === 'worker';
    if (isWorker) {
      this.activeWorkers += 1;
      if (this.activeWorkers > this.maxConcurrentWorkers) this.maxConcurrentWorkers = this.activeWorkers;
    }
    let reply: TurnReply = {};
    const isReview = wf.mode === 'review';
    const reviewsBefore = isReview ? this.store.listTaskArtifacts(wf.taskId).filter((a) => a.type === 'review').length : 0;
    try {
      reply = (await this.onTurn(call)) ?? {};
      // 只读验证回合：测试未显式调用 recordVerification 时，默认提交一份通过的验证结论，
      // 让非验证主题的用例聚焦自身断言；验证门禁/返工用例可自行在 onTurn 里调用 hooks.recordVerification。
      if (isReview && reply.status !== 'failed') {
        const reviewsAfter = this.store.listTaskArtifacts(wf.taskId).filter((a) => a.type === 'review').length;
        const hook = this.workflowHooks?.recordVerification;
        if (reviewsAfter === reviewsBefore && typeof hook === 'function') {
          await hook(call.ctx, {
            passed: true,
            summary: '只读验证通过：改动与任务目标一致，验证命令通过。',
            findings: [],
            commands: [{ command: 'npm test', exitCode: 0, evidence: 'all tests passed' }],
          });
        }
      }
    } finally {
      if (isWorker) this.activeWorkers -= 1;
    }
    if (reply.text !== undefined) {
      this.store.addMessage(sessionId, { role: 'assistant', content: reply.text });
    }
    const result: WorkflowTurnResult = {
      status: reply.status ?? 'completed',
      ...(reply.error ? { error: reply.error } : {}),
    };
    return { runId, result: Promise.resolve(result), message, eventSeq: 0 };
  }

  stopSession(sessionId: string): { ok: true; stopping: boolean } {
    this.stoppedSessions.push(sessionId);
    return { ok: true, stopping: true };
  }

  notify(): void {
    /* no-op */
  }
}

async function waitIdle(orch: WorkflowOrchestrator, taskId: string, timeoutMs = 30000): Promise<void> {
  const start = Date.now();
  while (orch.getWorkflow(taskId).running) {
    if (Date.now() - start > timeoutMs) throw new Error('等待编排器空闲超时');
    await sleep(10);
  }
}

async function waitWorker(
  orch: WorkflowOrchestrator,
  taskId: string,
  workerId: string,
  statuses: WorkflowWorker['status'][],
  timeoutMs = 20000
): Promise<WorkflowWorker> {
  const start = Date.now();
  for (;;) {
    const w = orch.getWorkflow(taskId).workers.find((x) => x.id === workerId);
    if (w && statuses.includes(w.status)) return w;
    if (Date.now() - start > timeoutMs) {
      throw new Error(`等待子代理 ${workerId} 进入状态 ${statuses.join('/')} 超时，当前 ${w?.status ?? '不存在'}`);
    }
    await sleep(10);
  }
}

function eventsOf(store: WebStore, taskId: string, type: string): TaskEvent[] {
  return store.listTaskEvents(taskId).filter((e) => e.type === type);
}

function hookCtx(taskId: string, stepId: string | null = null): WorkflowHookContext {
  return { taskId, runId: 'fake-run-coordinator', agentId: COORDINATOR_AGENT_ID, stageId: 'stage-in_progress', stepId };
}

const T0 = 1_800_000_000_000;

// ------------------------------------------------------------------ 总控直驱：启动与视图

describe('总控直驱：启动与工作流视图', () => {
  test('start 立即以 coordinator 模式在后台启动总控，运行中拒绝重复启动，视图反映计划与阶段', async () => {
    const { store, cwd } = setup('start');
    const taskId = 'task-start';
    createTask(store, taskId, cwd);
    const gate = deferred<TurnReply>();
    const runner = new FakeRunner(store, async (call) => {
      if (call.wf.mode === 'coordinator') return gate.promise;
      return {};
    });
    const orch = new WorkflowOrchestrator(store, runner);

    const view = orch.start(taskId);
    expect(runner.calls).toHaveLength(1);
    expect(runner.calls[0].wf).toMatchObject({ mode: 'coordinator', taskId, stepId: null });
    expect(runner.calls[0].content).toBeNull();
    expect(runner.calls[0].directive).toContain('开始任务');
    expect(view.running).toBe(true);
    expect(view.canPause).toBe(true);
    expect(view.canStart).toBe(false);
    expect(view.plan?.status).toBe('executing');
    expect(view.plan?.version).toBe(1);
    expect(view.phase).toBe('developing');
    expect(view.steps).toEqual([]);
    expect(view.phases).toEqual([]);
    expect(view.stepsTotal).toBe(0);
    expect(view.stepsCompleted).toBe(0);
    expect(view.stepsFailed).toBe(0);
    expect(() => orch.start(taskId)).toThrow(/任务工作流正在运行中/);

    gate.resolve({ text: '任务已完成，汇报如下…' });
    await waitIdle(orch, taskId);
    const after = orch.getWorkflow(taskId);
    expect(after.running).toBe(false);
    expect(after.plan?.status).toBe('executing');
    expect(after.canStart).toBe(true);
  });

  test('start 校验：已完成/已取消/已验收的阶段拒绝启动；总控运行失败只记录失败事件不把计划标为失败', async () => {
    const { store, cwd } = setup('start-guard');
    const runner = new FakeRunner(store, () => ({ status: 'failed', error: '模型调用失败：连接超时' }));
    const orch = new WorkflowOrchestrator(store, runner);

    createTask(store, 'task-done', cwd, { taskStatus: 'done' });
    expect(() => orch.start('task-done')).toThrow(/任务已完成，不能再次启动自动流程/);
    createTask(store, 'task-cancelled', cwd, { taskStatus: 'cancelled' });
    expect(() => orch.start('task-cancelled')).toThrow(/任务已取消/);
    createTask(store, 'task-accepted', cwd);
    store.upsertTaskPlan({
      taskId: 'task-accepted',
      status: 'completed',
      summary: '',
      version: 1,
      runCount: 0,
      acceptedAt: T0,
      createdAt: T0,
      updatedAt: T0,
    } as TaskPlan);
    expect(() => orch.start('task-accepted')).toThrow(/任务已验收交付，无需再次启动/);

    createTask(store, 'task-fail', cwd);
    orch.start('task-fail');
    await waitIdle(orch, 'task-fail');
    const wf = orch.getWorkflow('task-fail');
    expect(wf.plan?.status).toBe('executing');
    expect(wf.running).toBe(false);
    const stoppedEvents = store.listTaskEvents('task-fail').filter((e) => e.title === '总控运行未正常完成');
    expect(stoppedEvents).toHaveLength(1);
    expect(stoppedEvents[0].detail).toContain('模型调用失败');
    expect(stoppedEvents[0].status).toBe('failed');
  });

  test('getWorkflow 的 steps/phases 恒为空：旧计划步骤与归档修订只是历史数据，不进入工作流视图', () => {
    const { store, cwd } = setup('legacy-view');
    const taskId = 'task-legacy';
    createTask(store, taskId, cwd);
    store.upsertTaskPlan({
      taskId,
      status: 'executing',
      summary: '旧计划：模块 A/B 分工并由独立评审验收',
      version: 3,
      runCount: 2,
      approvedAt: T0,
      autoReworkCount: 2,
      feedback: '旧反馈',
      degraded: true,
      schedulingVersion: 2,
      createdAt: T0,
      updatedAt: T0,
    } as TaskPlan);
    store.insertPlanStep({
      id: 'step-legacy-1',
      taskId,
      seq: 1,
      title: '旧步骤一',
      description: '旧描述',
      instruction: '旧指令',
      agentId: 'builtin-assistant',
      acceptance: ['旧验收'],
      status: 'completed',
      attempts: 1,
      output: '旧产出',
      error: null,
      sessionId: null,
      startedAt: T0,
      finishedAt: T0 + 1,
      updatedAt: T0 + 1,
    } as unknown as PlanStep);
    store.insertPlanRevision({
      id: 'rev-legacy-1',
      taskId,
      version: 2,
      kind: 'feedback',
      summary: '旧归档计划',
      steps: [],
      comment: '旧归档',
      createdAt: T0,
    } as PlanRevision);
    const runner = new FakeRunner(store, () => ({}));
    const orch = new WorkflowOrchestrator(store, runner);
    const wf = orch.getWorkflow(taskId);
    expect(wf.steps).toEqual([]);
    expect(wf.phases).toEqual([]);
    expect(wf.stepsTotal).toBe(0);
    expect(wf.stepsCompleted).toBe(0);
    expect(wf.stepsFailed).toBe(0);
    expect(wf.activeStepTitle).toBeNull();
    expect(wf.activeStepSeq).toBeNull();
    expect(wf.plan?.version).toBe(3);
    expect(wf.plan?.summary).toContain('旧计划');
    expect(wf.phase).toBe('developing');
    // autoReworkCount / degraded 与计划保持一致（供任务页展示验证轮次与「验收当前交付」豁免标记）
    expect(wf.autoReworkCount).toBe(2);
    expect(wf.degraded).toBe(true);
    expect(wf.verificationDecision).toBeNull();
    expect(wf.parallelLimit).toBe(3);
  });
});

// ------------------------------------------------------------------ 子代理（worker）生命周期

describe('子代理（worker）：派发、隔离工作树、汇报与合并', () => {
  test('dispatch_worker 在 Git 仓库创建独立 worktree/分支；完成后汇报；未合并前拒绝 complete_task；merge_worker 合并回任务工作目录并清理隔离工作树', async () => {
    const { store, cwd } = setup('worker-git');
    const taskId = 'task-git';
    createTask(store, taskId, cwd);
    const runner = new FakeRunner(store, async (call) => {
      if (call.wf.mode === 'worker') {
        writeFile(call.session.cwd, 'worker.txt', 'from worker\n');
        writeFile(call.session.cwd, 'src/nested.txt', 'nested\n');
        return { text: '已完成：新增 worker.txt 与 src/nested.txt，未运行测试。' };
      }
      return { text: '总控结束' };
    });
    const orch = new WorkflowOrchestrator(store, runner);
    const h = runner.workflowHooks!;

    const dispatched = await h.dispatchWorker!(hookCtx(taskId), {
      name: '实现 A',
      role: '实现子代理',
      task: '在仓库中新增 worker.txt 与 src/nested.txt',
    });
    expect(dispatched.success).toBe(true);
    expect(dispatched.result).toContain('已派发子代理「实现 A」');
    expect(dispatched.result).toContain('独立分支');

    const list = orch.getWorkflow(taskId).workers;
    expect(list).toHaveLength(1);
    const w = list[0];
    expect(w.name).toBe('实现 A');
    expect(w.role).toBe('实现子代理');
    expect(w.taskId).toBe(taskId);
    expect(w.sessionId).toBeTruthy();
    expect(w.status === 'queued' || w.status === 'running').toBe(true);
    expect(w.branch).toMatch(/^starup-worker-/);
    expect(w.worktreePath).toBeTruthy();
    expect(w.worktreePath).not.toBe(cwd);
    expect(fs.existsSync(w.worktreePath!)).toBe(true);
    expect(git(cwd, ['branch', '--list', w.branch!])).toContain(w.branch!);
    const worktreeName = path.basename(w.worktreePath!);
    expect(git(cwd, ['worktree', 'list'])).toContain(worktreeName);
    // 子代理会话确实落在隔离工作树
    expect(runner.calls[0].wf).toMatchObject({ mode: 'worker', taskId, stepId: w.id });
    expect(runner.calls[0].prompt).toContain('你是总控为任务派发的子代理「实现 A」（实现子代理）');
    expect(runner.calls[0].prompt).toContain('独立工作树');
    expect(runner.calls[0].session.cwd).toBe(w.worktreePath);
    expect(runner.calls[0].session.gitMode).toBe('worktree');
    // 子代理是隐藏子会话：派发工单以 role:'system' 记录落库（不冒充用户发言），内容仍进入模型上下文
    expect(runner.calls[0].content).toBeNull();
    expect(runner.calls[0].record).toContain('你是总控为任务派发的子代理「实现 A」（实现子代理）');
    const workerMsgs = store.listMessages(w.sessionId!);
    expect(workerMsgs[0].role).toBe('system');
    expect(workerMsgs.some((m) => m.role === 'user')).toBe(false);

    const reported = await waitWorker(orch, taskId, w.id, ['reported']);
    expect(reported.report).toContain('已完成：新增 worker.txt');
    expect(reported.error).toBeNull();
    // 隔离期间任务工作目录还没有子代理改动
    expect(fs.existsSync(path.join(cwd, 'worker.txt'))).toBe(false);
    expect(fs.existsSync(path.join(cwd, 'src', 'nested.txt'))).toBe(false);

    // 已汇报但尚未合并回任务工作目录：complete_task 必须拒绝
    const blocked = await h.completeTask!(hookCtx(taskId), { summary: '已完成' });
    expect(blocked.success).toBe(false);
    expect(blocked.error).toContain('尚未合并回任务工作目录');
    expect(blocked.error).toContain('merge_worker');

    const merged = await h.mergeWorker!(hookCtx(taskId), { worker_id: w.id });
    expect(merged.success).toBe(true);
    expect(merged.result).toContain('合并');
    expect(readFile(cwd, 'worker.txt')).toBe('from worker\n');
    expect(readFile(cwd, 'src/nested.txt')).toBe('nested\n');
    expect(git(cwd, ['log', '--format=%s', '-3'])).toContain('StarUp: 合并子代理「实现 A」');
    expect(git(cwd, ['show', '--stat', '--format=', 'HEAD'])).toContain('worker.txt');
    // 合并后清理隔离工作树与分支
    const after = orch.getWorkflow(taskId).workers[0];
    expect(after.status).toBe('merged');
    expect(after.mergedAt).toBeGreaterThan(0);
    expect(fs.existsSync(w.worktreePath!)).toBe(false);
    expect(git(cwd, ['branch', '--list', w.branch!])).toBe('');
    expect(git(cwd, ['worktree', 'list'])).not.toContain(worktreeName);

    // 事件流：派发 → 完成并汇报 → 合并
    const titles = store.listTaskEvents(taskId).map((e) => e.title);
    expect(titles).toContain('派发子代理「实现 A」');
    expect(titles).toContain('子代理「实现 A」完成并汇报');
    expect(titles).toContain('已合并子代理「实现 A」');
    const mergedEvent = store.listTaskEvents(taskId).find((e) => e.payload?.kind === 'worker_merged');
    expect(mergedEvent?.payload).toMatchObject({
      kind: 'worker_merged',
      workerId: w.id,
      branch: w.branch,
      interaction: 'merge',
      direction: 'worker_to_controller',
    });

    // 补上总控自身改动后先提交只读验证，再完成任务 → 待用户验收
    writeFile(cwd, 'coordinator.txt', 'coordinator summary\n');
    const verified = await h.submitVerification!(hookCtx(taskId), {});
    expect(verified.success).toBe(true);
    const done = await h.completeTask!(hookCtx(taskId), { summary: '已完成模块实现，子代理改动已合并并通过检查。' });
    expect(done.success).toBe(true);
    expect(done.result).toContain('已标记为完成并进入待用户验收');
    const wf = orch.getWorkflow(taskId);
    expect(wf.plan?.status).toBe('completed');
    expect(wf.plan?.summary).toContain('已完成模块实现');
    expect(wf.phase).toBe('awaiting_acceptance');
    expect(store.getSessionRow(taskId)?.taskStatus).toBe('done');
    const completedEvent = store.listTaskEvents(taskId).find((e) => e.payload?.kind === 'task_completed');
    expect(completedEvent?.phase).toBe('accept');
    expect(completedEvent?.title).toBe('总控确认任务完成，等待用户验收');

    // 确认完成只标记状态：阶段进入 done（已完成），不执行任何 git 写入、不写 task_deliveries
    const headBeforeAccept = git(cwd, ['rev-parse', 'HEAD']);
    const accepted = orch.forceComplete(taskId);
    expect(accepted.plan?.acceptedAt).toBeGreaterThan(0);
    expect(accepted.phase).toBe('done');
    await orch.delivery.waitForIdle(taskId);
    const acceptedEvents = eventsOf(store, taskId, 'accepted');
    expect(acceptedEvents).toHaveLength(1);
    expect(acceptedEvents[0].title).toBe('已确认完成（强制收口）');
    expect(acceptedEvents[0].detail).toContain('不执行任何 git 操作，代码保留在任务分支/工作树');
    expect(acceptedEvents[0].detail).not.toContain('自动交付');
    const wfAfterAccept = orch.getWorkflow(taskId);
    expect(wfAfterAccept.phase).toBe('done');
    expect(store.getTaskDelivery(taskId)).toBeNull();
    expect(wfAfterAccept.delivery ?? null).toBeNull();
    // 验收不提交：HEAD 不变，未提交的 coordinator.txt 仍留在工作区
    expect(git(cwd, ['rev-parse', 'HEAD'])).toBe(headBeforeAccept);
    expect(git(cwd, ['status', '--porcelain'])).toContain('coordinator.txt');

    // 已验收后不能再次启动、完成任务或合并
    expect(() => orch.start(taskId)).toThrow(/任务已验收交付/);
    const doneAgain = await h.completeTask!(hookCtx(taskId), { summary: '重复完成' });
    expect(doneAgain.success).toBe(false);
    expect(doneAgain.error).toContain('已经验收交付');
    const mergeAgain = await h.mergeWorker!(hookCtx(taskId), { worker_id: w.id });
    expect(mergeAgain.success).toBe(false);
  });

  test('merge_worker 冲突时中止合并、任务工作目录保持原样、子代理保持 reported 并提示冲突文件；解除冲突后可重新合并', async () => {
    const { store, cwd } = setup('worker-conflict');
    const taskId = 'task-conflict';
    createTask(store, taskId, cwd);
    const runner = new FakeRunner(store, async (call) => {
      if (call.wf.mode === 'worker') {
        writeFile(call.session.cwd, 'README.md', 'worker side change\n');
        return { text: '已按子代理方案修改 README.md' };
      }
      return { text: '总控结束' };
    });
    const orch = new WorkflowOrchestrator(store, runner);
    const h = runner.workflowHooks!;

    const res = await h.dispatchWorker!(hookCtx(taskId), { name: '实现 B', task: '修改 README.md' });
    expect(res.success).toBe(true);
    const w = orch.getWorkflow(taskId).workers[0];
    await waitWorker(orch, taskId, w.id, ['reported']);

    // 子代理分支创建后，任务工作目录在同一文件上提交了另一份改动
    writeFile(cwd, 'README.md', 'task side change\n');
    git(cwd, ['add', '-A']);
    git(cwd, ['-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'task side change']);

    const merged = await h.mergeWorker!(hookCtx(taskId), { worker_id: w.id });
    expect(merged.success).toBe(false);
    expect(merged.error).toContain('合并子代理「实现 B」发生冲突');
    expect(merged.error).toContain('README.md');
    expect(merged.error).toContain('已自动中止合并');
    // 任务工作目录保持任务侧改动，且不残留 MERGE_HEAD / 冲突标记
    expect(readFile(cwd, 'README.md')).toBe('task side change\n');
    expect(git(cwd, ['status', '--porcelain'])).toBe('');
    let mergeHead = '';
    try {
      mergeHead = git(cwd, ['rev-parse', '--verify', '-q', 'MERGE_HEAD']);
    } catch {
      mergeHead = '';
    }
    expect(mergeHead).toBe('');
    // 子代理仍为 reported，隔离工作树与分支保留以便重试
    const afterConflict = orch.getWorkflow(taskId).workers[0];
    expect(afterConflict.status).toBe('reported');
    expect(afterConflict.mergedAt).toBeNull();
    expect(fs.existsSync(w.worktreePath!)).toBe(true);
    expect(git(cwd, ['branch', '--list', w.branch!])).toContain(w.branch!);
    const conflictEvent = store.listTaskEvents(taskId).find((e) => e.payload?.kind === 'worker_merge_conflict');
    expect(conflictEvent).toBeTruthy();
    expect(conflictEvent!.title).toBe('合并子代理「实现 B」失败');
    expect(conflictEvent!.payload).toMatchObject({
      kind: 'worker_merge_conflict',
      workerId: w.id,
      conflictFiles: ['README.md'],
      interaction: 'merge_conflict',
      direction: 'worker_to_controller',
    });

    // 仍不能完成任务
    const blocked = await h.completeTask!(hookCtx(taskId), { summary: '试图跳过冲突' });
    expect(blocked.success).toBe(false);
    expect(blocked.error).toContain('尚未合并回任务工作目录');

    // 总控阅读双方改动后协调（这里模拟子代理撤回冲突改动）：在子代理 worktree 把 README 恢复为基线后再合并
    writeFile(w.worktreePath!, 'README.md', '# plan orchestration fixture\n');
    const retried = await h.mergeWorker!(hookCtx(taskId), { worker_id: w.id });
    expect(retried.success).toBe(true);
    expect(readFile(cwd, 'README.md')).toBe('task side change\n');
    expect(orch.getWorkflow(taskId).workers[0].status).toBe('merged');
    expect(fs.existsSync(w.worktreePath!)).toBe(false);
  });

  test('非 Git 目录自动回退共享任务工作目录：merge_worker 无需合并，complete_task 允许直接完成', async () => {
    const { store, cwd } = setup('worker-nogit', { git: false });
    const taskId = 'task-nogit';
    createTask(store, taskId, cwd);
    const runner = new FakeRunner(store, async (call) => {
      if (call.wf.mode === 'worker') {
        writeFile(call.session.cwd, 'shared.txt', 'written in shared dir\n');
        return { text: '已写入 shared.txt' };
      }
      return { text: '总控结束' };
    });
    const orch = new WorkflowOrchestrator(store, runner);
    const h = runner.workflowHooks!;

    const res = await h.dispatchWorker!(hookCtx(taskId), { name: '共享目录子代理', task: '写 shared.txt' });
    expect(res.success).toBe(true);
    expect(res.result).toContain('与任务共享工作目录');
    const w = orch.getWorkflow(taskId).workers[0];
    expect(w.branch).toBeNull();
    expect(w.worktreePath).toBeNull();
    expect(w.cwd).toBe(cwd);
    expect(runner.calls[0].session.cwd).toBe(cwd);
    expect(runner.calls[0].prompt).toContain('共享任务工作目录');
    const dispatchEvent = store.listTaskEvents(taskId).find((e) => e.title === '派发子代理「共享目录子代理」');
    expect(dispatchEvent?.detail).toContain('共享任务工作目录');

    await waitWorker(orch, taskId, w.id, ['reported']);
    expect(readFile(cwd, 'shared.txt')).toBe('written in shared dir\n');

    const merged = await h.mergeWorker!(hookCtx(taskId), { worker_id: w.id });
    expect(merged.success).toBe(true);
    expect(merged.result).toContain('不需要合并');
    expect(orch.getWorkflow(taskId).workers[0].status).toBe('merged');

    const verified = await h.submitVerification!(hookCtx(taskId), {});
    expect(verified.success).toBe(true);
    const done = await h.completeTask!(hookCtx(taskId), { summary: '共享目录改动已直接生效并验证。' });
    expect(done.success).toBe(true);
    const wf = orch.getWorkflow(taskId);
    expect(wf.plan?.status).toBe('completed');
    expect(wf.phase).toBe('awaiting_acceptance');
  });

  test('merge_worker 在子代理运行中拒绝；stop_worker 停止运行中的子代理后 merge 报告无成果可合并；message_worker 重新唤醒停止的子代理', async () => {
    const { store, cwd } = setup('worker-stop');
    const taskId = 'task-stop';
    createTask(store, taskId, cwd);
    const gate = deferred<TurnReply>();
    let workerTurns = 0;
    const runner = new FakeRunner(store, async (call) => {
      if (call.wf.mode === 'worker') {
        workerTurns += 1;
        if (workerTurns === 1) return gate.promise;
        return { text: '按新消息重新完成并汇报' };
      }
      return {};
    });
    const orch = new WorkflowOrchestrator(store, runner);
    const h = runner.workflowHooks!;

    const res = await h.dispatchWorker!(hookCtx(taskId), { name: '临时子代理', task: '先做第一步' });
    expect(res.success).toBe(true);
    const w = orch.getWorkflow(taskId).workers[0];
    await waitWorker(orch, taskId, w.id, ['running']);
    expect(orch.getWorkflow(taskId).running).toBe(true);
    expect(orch.getWorkflow(taskId).running).toBe(true);

    const early = await h.mergeWorker!(hookCtx(taskId), { worker_id: w.id });
    expect(early.success).toBe(false);
    expect(early.error).toContain('仍在运行');

    const stopped = await h.stopWorker!(hookCtx(taskId), { worker_id: w.id, reason: '方向不对，先停止' });
    expect(stopped.success).toBe(true);
    expect(stopped.result).toContain('已停止子代理「临时子代理」');
    const afterStop = orch.getWorkflow(taskId).workers[0];
    expect(afterStop.status).toBe('stopped');
    expect(afterStop.error).toBe('方向不对，先停止');
    expect(runner.stoppedSessions).toContain(w.sessionId);
    const stopEvent = store.listTaskEvents(taskId).find((e) => e.title === '子代理「临时子代理」已停止');
    expect(stopEvent?.detail).toBe('方向不对，先停止');

    // 已停止的 worker 不再阻塞运行视图（除非有 running/queued）
    const again = await h.stopWorker!(hookCtx(taskId), { worker_id: w.id, reason: '重复停止' });
    expect(again.success).toBe(true);
    expect(again.result).toContain('无需停止');
    expect(again.result).toContain('stopped');

    // 迟到的回合结束（真实 Runner 会因停止返回 stopped）不应把状态改回 reported
    gate.resolve({ status: 'stopped', error: '运行被停止' });
    await sleep(30);
    expect(orch.getWorkflow(taskId).workers[0].status).toBe('stopped');

    // 停止后的子代理不再处于 running/queued，merge_worker 不会报“仍在运行”；但没有可合并的分支改动用例改为共享目录验证
    // 这里用 message_worker 唤醒它，立即开始新一轮并汇报
    const msg = await h.messageWorker!(hookCtx(taskId), { worker_id: w.id, message: '换一个方向重做' });
    expect(msg.success).toBe(true);
    expect(msg.result).toContain('已向子代理「临时子代理」发送新消息并开始新一轮工作');
    const reported = await waitWorker(orch, taskId, w.id, ['reported']);
    expect(reported.report).toContain('按新消息重新完成并汇报');
    expect(workerTurns).toBe(2);
    expect(runner.calls[runner.calls.length - 1].prompt).toBe('换一个方向重做');
  });

  test('message_worker：运行中消息进入队列，本轮结束后自动开始下一轮；已汇报的子代理立即开始新一轮', async () => {
    const { store, cwd } = setup('worker-queue');
    const taskId = 'task-queue';
    createTask(store, taskId, cwd);
    const gates: Array<ReturnType<typeof deferred<TurnReply>>> = [];
    let workerTurns = 0;
    const runner = new FakeRunner(store, async (call) => {
      if (call.wf.mode === 'worker') {
        workerTurns += 1;
        if (workerTurns <= 2) {
          const gate = deferred<TurnReply>();
          gates.push(gate);
          return gate.promise;
        }
        return { text: '第三轮直接完成并汇报' };
      }
      return {};
    });
    const orch = new WorkflowOrchestrator(store, runner);
    const h = runner.workflowHooks!;

    const res = await h.dispatchWorker!(hookCtx(taskId), { name: '队列子代理', task: '第一轮任务' });
    expect(res.success).toBe(true);
    const w = orch.getWorkflow(taskId).workers[0];
    await waitFor(() => gates.length === 1, 5000, '第一轮开始');

    const queued = await h.messageWorker!(hookCtx(taskId), { worker_id: w.id, message: '补充要求：加上测试' });
    expect(queued.success).toBe(true);
    expect(queued.result).toContain('队列');
    expect(workerTurns).toBe(1);

    gates[0].resolve({ text: '第一轮完成' });
    await waitFor(() => workerTurns === 2 && gates.length === 2, 5000, '第二轮开始');
    expect(runner.calls[runner.calls.length - 1].prompt).toBe('补充要求：加上测试');
    expect(orch.getWorkflow(taskId).workers[0].status).toBe('running');

    gates[1].resolve({ text: '第二轮完成' });
    const reported = await waitWorker(orch, taskId, w.id, ['reported']);
    expect(reported.report).toBe('第二轮完成');

    const immediate = await h.messageWorker!(hookCtx(taskId), { worker_id: w.id, message: '最后再确认一次' });
    expect(immediate.success).toBe(true);
    expect(immediate.result).toContain('开始新一轮工作');
    await waitFor(() => orch.getWorkflow(taskId).workers[0].report === '第三轮直接完成并汇报', 5000, '第三轮汇报');
    expect(orch.getWorkflow(taskId).workers[0].status).toBe('reported');
    expect(workerTurns).toBe(3);

    const missing = await h.messageWorker!(hookCtx(taskId), { worker_id: 'wrk-missing', message: '你好' });
    expect(missing.success).toBe(false);
    expect(missing.error).toContain('子代理不存在或不属于当前任务');
    const empty = await h.messageWorker!(hookCtx(taskId), { worker_id: w.id, message: '  ' });
    expect(empty.success).toBe(false);
    expect(empty.error).toContain('message 不能为空');
  });

  test('总控↔子代理交互事件：派发、排队消息、立即消息、汇报、合并均携带 kind/interaction/direction 契约并保留原字段', async () => {
    const { store, cwd } = setup('worker-signals');
    const taskId = 'task-signals';
    createTask(store, taskId, cwd);
    const gates: Array<ReturnType<typeof deferred<TurnReply>>> = [];
    let workerTurns = 0;
    const runner = new FakeRunner(store, async (call) => {
      if (call.wf.mode === 'worker') {
        workerTurns += 1;
        if (workerTurns <= 2) {
          const gate = deferred<TurnReply>();
          gates.push(gate);
          return gate.promise;
        }
        return { text: '第三轮完成并汇报' };
      }
      return {};
    });
    const orch = new WorkflowOrchestrator(store, runner);
    const h = runner.workflowHooks!;
    const events = () => store.listTaskEvents(taskId);

    const dispatched = await h.dispatchWorker!(hookCtx(taskId), {
      name: '信号子代理',
      role: '验证子代理',
      task: '检查总控与子代理交互事件信号',
    });
    expect(dispatched.success).toBe(true);
    const w = orch.getWorkflow(taskId).workers[0];
    const dispatchEvent = events().find((e) => e.payload?.kind === 'worker_dispatch');
    expect(dispatchEvent).toBeTruthy();
    expect(dispatchEvent!.title).toBe('派发子代理「信号子代理」');
    expect(dispatchEvent!.payload).toMatchObject({
      kind: 'worker_dispatch',
      workerId: w.id,
      name: '信号子代理',
      role: '验证子代理',
      sessionId: null,
      branch: w.branch,
      worktreePath: w.worktreePath,
      cwd: w.cwd,
      interaction: 'dispatch',
      direction: 'controller_to_worker',
    });

    // 运行中发消息：进入队列，记录 waiting 事件
    await waitFor(() => gates.length === 1, 5000, '第一轮开始');
    const queuedMsg = '补充要求：记录交互事件';
    const queued = await h.messageWorker!(hookCtx(taskId), { worker_id: w.id, message: queuedMsg });
    expect(queued.success).toBe(true);
    const queuedEvent = events().find((e) => e.payload?.kind === 'worker_message' && e.payload?.queued === true);
    expect(queuedEvent).toBeTruthy();
    expect(queuedEvent!).toMatchObject({
      type: 'info',
      phase: 'execute',
      actorKind: 'agent',
      actorName: '总控',
      status: 'waiting',
      title: '向子代理「信号子代理」发送消息（排队）',
    });
    expect(queuedEvent!.detail).toContain(queuedMsg);
    expect(queuedEvent!.payload).toMatchObject({
      kind: 'worker_message',
      workerId: w.id,
      workerName: '信号子代理',
      interaction: 'message',
      direction: 'controller_to_worker',
      queued: true,
      message: queuedMsg,
    });

    gates[0].resolve({ text: '第一轮完成' });
    await waitFor(() => workerTurns === 2 && gates.length === 2, 5000, '第二轮开始');
    gates[1].resolve({ text: '第二轮完成并汇报' });
    const reported = await waitWorker(orch, taskId, w.id, ['reported']);
    expect(reported.report).toBe('第二轮完成并汇报');
    const reportEvent = events().find(
      (e) =>
        e.payload?.kind === 'worker_event' &&
        e.title === '子代理「信号子代理」完成并汇报' &&
        e.payload?.report === '第二轮完成并汇报'
    );
    expect(reportEvent).toBeTruthy();
    expect(reportEvent!.payload).toMatchObject({
      kind: 'worker_event',
      workerId: w.id,
      workerName: '信号子代理',
      workerStatus: 'reported',
      sessionId: w.sessionId,
      interaction: 'report',
      direction: 'worker_to_controller',
    });
    expect(reportEvent!.payload.report).toContain('第二轮完成并汇报');

    // 已汇报（非运行中）发消息：立即开始新一轮，记录 running 事件
    const immediateMsg = '最后再确认一次';
    const immediate = await h.messageWorker!(hookCtx(taskId), { worker_id: w.id, message: immediateMsg });
    expect(immediate.success).toBe(true);
    await waitFor(() => orch.getWorkflow(taskId).workers[0].report === '第三轮完成并汇报', 5000, '第三轮汇报');
    const immediateEvent = events().find((e) => e.payload?.kind === 'worker_message' && e.payload?.queued === false);
    expect(immediateEvent).toBeTruthy();
    expect(immediateEvent!).toMatchObject({
      type: 'info',
      phase: 'execute',
      actorKind: 'agent',
      actorName: '总控',
      status: 'running',
      title: '向子代理「信号子代理」发送消息',
    });
    expect(immediateEvent!.detail).toContain(immediateMsg);
    expect(immediateEvent!.payload).toMatchObject({
      kind: 'worker_message',
      workerId: w.id,
      workerName: '信号子代理',
      interaction: 'message',
      direction: 'controller_to_worker',
      queued: false,
      message: immediateMsg,
    });

    // 合并成功：成果回传（worker_to_controller），worker_merged 与合并通知事件都带交互元数据
    const merged = await h.mergeWorker!(hookCtx(taskId), { worker_id: w.id });
    expect(merged.success).toBe(true);
    const mergedEvent = events().find((e) => e.payload?.kind === 'worker_merged');
    expect(mergedEvent?.payload).toMatchObject({
      kind: 'worker_merged',
      workerId: w.id,
      branch: w.branch,
      interaction: 'merge',
      direction: 'worker_to_controller',
    });
    const mergedNotify = events().find(
      (e) => e.payload?.kind === 'worker_event' && e.title === '子代理「信号子代理」已合并回任务工作目录'
    );
    expect(mergedNotify?.payload).toMatchObject({
      kind: 'worker_event',
      workerId: w.id,
      workerStatus: 'merged',
      sessionId: w.sessionId,
      interaction: 'merge',
      direction: 'worker_to_controller',
    });

    // 失败路径（空消息、已合并子代理）不产生额外的 worker_message 事件
    const messageEventsBeforeFailures = events().filter((e) => e.payload?.kind === 'worker_message').length;
    const empty = await h.messageWorker!(hookCtx(taskId), { worker_id: w.id, message: '  ' });
    expect(empty.success).toBe(false);
    const afterMerged = await h.messageWorker!(hookCtx(taskId), { worker_id: w.id, message: '还能继续吗' });
    expect(afterMerged.success).toBe(false);
    expect(afterMerged.error).toContain('已经合并');
    expect(events().filter((e) => e.payload?.kind === 'worker_message')).toHaveLength(messageEventsBeforeFailures);
  });

  test('worker_start_failed 事件保留 workerId 并携带 interaction/direction 元数据', async () => {
    const { store, cwd } = setup('worker-start-failed');
    const taskId = 'task-start-failed';
    createTask(store, taskId, cwd);
    const runner = new FakeRunner(store, async () => ({}));
    runner.createWorkflowSession = async () => {
      throw new Error('模拟子代理启动失败');
    };
    const orch = new WorkflowOrchestrator(store, runner);
    const h = runner.workflowHooks!;

    const res = await h.dispatchWorker!(hookCtx(taskId), { name: '启动失败子代理', task: '任务无法启动' });
    expect(res.success).toBe(false);
    expect(res.error).toContain('子代理启动失败');
    const failEvent = store.listTaskEvents(taskId).find((e) => e.payload?.kind === 'worker_start_failed');
    expect(failEvent).toBeTruthy();
    expect(failEvent!.payload).toMatchObject({
      kind: 'worker_start_failed',
      workerId: orch.getWorkflow(taskId).workers[0].id,
      workerName: '启动失败子代理',
      interaction: 'start_failed',
      direction: 'worker_to_controller',
    });
  });

  test('wait_worker：等待运行中的子代理完成并返回状态与汇报；超时返回可再次等待；list_workers 展示全部子代理', async () => {
    const { store, cwd } = setup('worker-wait');
    const taskId = 'task-wait';
    createTask(store, taskId, cwd);
    const gate = deferred<TurnReply>();
    const runner = new FakeRunner(store, async (call) => {
      if (call.wf.mode === 'worker') return gate.promise;
      return {};
    });
    const orch = new WorkflowOrchestrator(store, runner);
    const h = runner.workflowHooks!;

    expect(await h.listWorkers!(hookCtx(taskId), {})).toMatchObject({
      success: true,
      result: '当前任务还没有派发过子代理。',
    });
    const none = await h.waitWorkers!(hookCtx(taskId), { timeout_seconds: 1 });
    expect(none.success).toBe(true);
    expect(none.result).toBe('当前没有子代理。');

    const res = await h.dispatchWorker!(hookCtx(taskId), { name: '等待子代理', role: '验证子代理', task: '运行检查' });
    expect(res.success).toBe(true);
    const w = orch.getWorkflow(taskId).workers[0];
    await waitWorker(orch, taskId, w.id, ['running']);

    const t0 = Date.now();
    const timedOut = await h.waitWorkers!(hookCtx(taskId), { worker_ids: [w.id], timeout_seconds: 1 });
    expect(Date.now() - t0).toBeGreaterThanOrEqual(900);
    expect(timedOut.success).toBe(true);
    expect(timedOut.result).toContain('等待超时，仍有子代理在运行；可再次调用 wait_worker 继续等待');
    expect(timedOut.result).toContain('[wrk-');
    expect(timedOut.result).toContain('等待子代理');
    expect(timedOut.result).toContain('验证子代理');
    expect(timedOut.result).toContain('运行中');

    const listing = await h.listWorkers!(hookCtx(taskId), {});
    expect(listing.success).toBe(true);
    expect(listing.result).toContain('等待子代理');
    expect(listing.result).toContain('运行中');

    gate.resolve({ text: '检查通过：所有用例均通过' });
    const t1 = Date.now();
    const done = await h.waitWorkers!(hookCtx(taskId), { worker_ids: [w.id], timeout_seconds: 10 });
    expect(Date.now() - t1).toBeLessThan(5000);
    expect(done.success).toBe(true);
    expect(done.result).not.toContain('等待超时');
    expect(done.result).toContain('已汇报（待合并）');
    expect(done.result).toContain('检查通过：所有用例均通过');
    expect(done.result).toContain(w.cwd);

    // 已无运行中子代理：不带 id 调用立即返回并说明
    const idle = await h.waitWorkers!(hookCtx(taskId), { timeout_seconds: 5 });
    expect(idle.success).toBe(true);
    expect(idle.result).toContain('当前没有运行中的子代理');
    expect(idle.result).toContain('已汇报（待合并）');

    const bad = await h.waitWorkers!(hookCtx(taskId), { worker_ids: ['wrk-missing'] });
    expect(bad.success).toBe(false);
    expect(bad.error).toContain('子代理不存在或不属于当前任务');
  });

  test('dispatch_worker：参数校验、并发上限 8、同名子代理自动追加序号、运行失败状态与重新发消息恢复', async () => {
    const { store, cwd } = setup('worker-limits');
    const taskId = 'task-limits';
    createTask(store, taskId, cwd);
    const gates: Array<ReturnType<typeof deferred<TurnReply>>> = [];
    let mode: 'hold' | 'fail-once' = 'hold';
    let failOnceDone = false;
    const runner = new FakeRunner(store, async (call) => {
      if (call.wf.mode === 'worker') {
        if (mode === 'fail-once') {
          if (!failOnceDone) {
            failOnceDone = true;
            return { status: 'failed', error: '模型调用失败：连接超时' };
          }
          return { text: '重试后完成并汇报' };
        }
        const gate = deferred<TurnReply>();
        gates.push(gate);
        return gate.promise;
      }
      return {};
    });
    const orch = new WorkflowOrchestrator(store, runner);
    const h = runner.workflowHooks!;

    const noTask = await h.dispatchWorker!(hookCtx(taskId), { name: '空任务' });
    expect(noTask.success).toBe(false);
    expect(noTask.error).toContain('task 不能为空');

    orch.start(taskId);
    await waitIdle(orch, taskId);
    for (let i = 0; i < 8; i += 1) {
      const r = await h.dispatchWorker!(hookCtx(taskId), { name: '同名子代理', task: `任务 ${i + 1}` });
      expect(r.success).toBe(true);
    }
    await waitFor(() => gates.length === 8, 5000, '8 个子代理开始运行');
    const workers = orch.getWorkflow(taskId).workers;
    expect(workers).toHaveLength(8);
    const names = workers.map((w) => w.name);
    expect(names[0]).toBe('同名子代理');
    expect(new Set(names).size).toBe(8);
    expect(names[1]).toBe('同名子代理 #2');
    expect(runner.maxConcurrentWorkers).toBeGreaterThanOrEqual(2);
    const over = await h.dispatchWorker!(hookCtx(taskId), { name: '第九个', task: '超出上限' });
    expect(over.success).toBe(false);
    expect(over.error).toContain('同时运行的子代理已达上限（8）');

    orch.cancel(taskId);
    for (const g of gates) g.resolve({ status: 'stopped', error: '任务已取消' });
    await sleep(40);
    for (const w of orch.getWorkflow(taskId).workers) {
      expect(w.status).toBe('stopped');
      expect(w.error).toBe('任务已取消');
    }
    expect(orch.getWorkflow(taskId).plan?.status).toBe('cancelled');

    // 失败路径与恢复
    mode = 'fail-once';
    createTask(store, 'task-fail-worker', cwd);
    const failTask = 'task-fail-worker';
    const fr = await h.dispatchWorker!(hookCtx(failTask), { name: '失败后重试', task: '第一次会失败' });
    expect(fr.success).toBe(true);
    const fw = orch.getWorkflow(failTask).workers[0];
    const failed = await waitWorker(orch, failTask, fw.id, ['failed']);
    expect(failed.error).toContain('模型调用失败：连接超时');
    const failureEvent = store.listTaskEvents(failTask).find((e) => e.title === '子代理「失败后重试」运行失败');
    expect(failureEvent?.status).toBe('failed');
    expect(failureEvent?.type).toBe('failure');

    // 失败不会阻塞 complete_task（没有运行中/待合并分支的子代理）
    const listing = await h.listWorkers!(hookCtx(failTask), {});
    expect(listing.result).toContain('失败');
    expect(listing.result).toContain('模型调用失败');

    const retryMsg = await h.messageWorker!(hookCtx(failTask), { worker_id: fw.id, message: '再试一次' });
    expect(retryMsg.success).toBe(true);
    const recovered = await waitWorker(orch, failTask, fw.id, ['reported']);
    expect(recovered.report).toBe('重试后完成并汇报');
    expect(recovered.error).toBeNull();
  });
});

// ------------------------------------------------------------------ 旧工作流能力已移除

describe('旧工作流能力已移除：submit_plan / report_review / 固定步骤 / 自动返工 / 降级门禁', () => {
  test('save_artifact 仍可用并校验类型与落库', async () => {
    const { store, cwd } = setup('artifact-hook');
    const taskId = 'task-artifact-hook';
    createTask(store, taskId, cwd);
    const runner = new FakeRunner(store, () => ({}));
    const orch = new WorkflowOrchestrator(store, runner);
    const h = runner.workflowHooks!;
    expect(orch).toBeTruthy();
    // 被拒绝的提交不会创建/改动任务计划
    expect(store.getTaskPlan(taskId)).toBeNull();
    const saved = await h.saveArtifact!(hookCtx(taskId), { type: 'note', title: '验证记录', content: '测试全部通过' });
    expect(saved.success).toBe(true);
    expect(saved.result).toContain('产物「验证记录」已保存');
    const badType = await h.saveArtifact!(hookCtx(taskId), { type: 'unknown', title: 'x', content: 'y' });
    expect(badType.success).toBe(false);
    expect(badType.error).toContain('type 必须是');
    expect(store.listTaskArtifacts(taskId).map((a) => a.title)).toEqual(['验证记录']);
  });

  test('旧执行入口（规划/固定步骤/DAG/评审/返工/降级门禁）在编排器上已不存在；仅有总控直驱入口', async () => {
    const { store, cwd } = setup('legacy-methods');
    const taskId = 'task-legacy-methods';
    createTask(store, taskId, cwd);
    const runner = new FakeRunner(store, () => ({ text: '总控自行完成' }));
    const orch = new WorkflowOrchestrator(store, runner);
    const legacy = orch as unknown as Record<string, unknown>;
    for (const name of [
      'planFlow',
      'executeSteps',
      'runParallelWave',
      'runOneStep',
      'reviewFlow',
      'autoRework',
      'degradedGate',
      'archivePlanForReplan',
      'verifyStepCompletion',
      'planSteps',
    ]) {
      expect(legacy[name]).toBeUndefined();
    }
    for (const name of ['submitPlan', 'reportReview']) {
      expect((runner.workflowHooks as unknown as Record<string, unknown>)[name]).toBeUndefined();
    }
    orch.start(taskId);
    await waitIdle(orch, taskId);
    expect(runner.calls).toHaveLength(1);
    expect(runner.calls[0].wf.mode).toBe('coordinator');
    expect(runner.calls[0].sessionId).toBe(taskId);
    expect(runner.calls[0].prompt).not.toContain('submit_plan');
    expect(runner.calls[0].prompt).not.toContain('report_review');
    expect(store.listPlanSteps(taskId)).toEqual([]);
    expect(orch.getWorkflow(taskId).steps).toEqual([]);
    expect(orch.getWorkflow(taskId).phases).toEqual([]);
  });

  test('save_artifact 仍可用并校验类型', async () => {
    const { store, cwd } = setup('legacy-save-artifact');
    const taskId = 'task-legacy-save-artifact';
    createTask(store, taskId, cwd);
    const runner = new FakeRunner(store, () => ({}));
    new WorkflowOrchestrator(store, runner);
    const h = runner.workflowHooks!;
    const saved = await h.saveArtifact!(hookCtx(taskId), { type: 'note', title: '验证记录', content: '测试全部通过' });
    expect(saved.success).toBe(true);
    expect(saved.result).toContain('产物「验证记录」已保存');
    const badType = await h.saveArtifact!(hookCtx(taskId), { type: 'unknown', title: 'x', content: 'y' });
    expect(badType.success).toBe(false);
    expect(badType.error).toContain('type 必须是');
    expect(store.listTaskArtifacts(taskId).map((a) => a.title)).toEqual(['验证记录']);
    expect(store.listPlanSteps(taskId)).toEqual([]);
    expect(store.getTaskPlan(taskId)).toBeNull();
  });
});

// ------------------------------------------------------------------ 暂停 / 恢复 / 中断 / 人工阶段切换

describe('暂停、恢复、重试、取消与中断恢复', () => {
  test('pause 停止总控与运行中子代理并记录手动暂停；resume / retry 以 coordinator 模式重新驱动；cancel 停止全部并标记取消', async () => {
    const { store, cwd } = setup('pause-resume');
    const taskId = 'task-pause';
    createTask(store, taskId, cwd);
    const coordGates: Array<ReturnType<typeof deferred<TurnReply>>> = [];
    const workerGates: Array<ReturnType<typeof deferred<TurnReply>>> = [];
    const runner = new FakeRunner(store, async (call) => {
      if (call.wf.mode === 'coordinator') {
        const g = deferred<TurnReply>();
        coordGates.push(g);
        return g.promise;
      }
      const wg = deferred<TurnReply>();
      workerGates.push(wg);
      return wg.promise;
    });
    const orch = new WorkflowOrchestrator(store, runner);
    const h = runner.workflowHooks!;

    orch.start(taskId);
    await waitFor(() => coordGates.length === 1, 5000, '总控启动');
    const dispatched = await h.dispatchWorker!(hookCtx(taskId), { name: '运行中的子代理', task: '长任务' });
    expect(dispatched.success).toBe(true);
    const worker = orch.getWorkflow(taskId).workers[0];
    await waitFor(() => workerGates.length === 1, 5000, '子代理启动');
    expect(worker.status).toBe('running');

    const paused = orch.pause(taskId, '用户手动暂停');
    expect(paused.plan?.status).toBe('paused');
    expect(paused.plan?.pauseKind).toBe('manual');
    expect(paused.plan?.pauseReason).toBe('用户手动暂停');
    expect(paused.workers[0].status).toBe('stopped');
    expect(paused.workers[0].error).toContain('任务已暂停');
    expect(runner.stoppedSessions).toContain(taskId);
    expect(runner.stoppedSessions).toContain(worker.sessionId);
    const pausedEvent = eventsOf(store, taskId, 'paused');
    expect(pausedEvent).toHaveLength(1);
    expect(pausedEvent[0].title).toBe('已暂停');
    expect(pausedEvent[0].detail).toBe('用户手动暂停');
    // 被停止的总控/子代理回合收口后，暂停的任务处于空闲状态，可以补充要求（空闲时立即驱动总控）
    coordGates[0].resolve({ status: 'stopped', error: '运行被停止' });
    workerGates[0].resolve({ status: 'stopped', error: '运行被停止' });
    await waitIdle(orch, taskId);
    // 暂停后可以补充要求（空闲时立即驱动总控）
    const added = orch.addInstruction(taskId, '顺便补充 README');
    expect(added.running).toBe(true);
    await waitFor(() => coordGates.length === 2, 5000, '补充要求后总控启动');
    const addCall = runner.calls[runner.calls.length - 1];
    expect(addCall.content).toBe('顺便补充 README');
    expect(addCall.directive).toContain('补充');
    expect(addCall.directive).not.toContain('顺便补充 README');
    // 运行中再补充要求只记录指令，不启动新一轮
    const waiting = orch.addInstruction(taskId, '运行中的要求');
    expect(coordGates).toHaveLength(2);
    const instrEvents = eventsOf(store, taskId, 'instruction_added');
    expect(instrEvents).toHaveLength(2);
    expect(instrEvents[1].status).toBe('waiting');

    // 停顿以进入 resume 场景
    orch.pause(taskId);
    expect(orch.getWorkflow(taskId).plan?.pauseKind).toBe('manual');
    coordGates[1].resolve({ status: 'stopped', error: '运行被停止' });
    await waitIdle(orch, taskId);
    orch.resume(taskId);
    await waitFor(() => coordGates.length === 3, 5000, 'resume 后总控启动');
    const resumeCall = runner.calls[runner.calls.length - 1];
    expect(resumeCall.wf.mode).toBe('coordinator');
    expect(resumeCall.content).toBeNull();
    expect(resumeCall.directive).toContain('继续推进');
    expect(orch.getWorkflow(taskId).plan?.status).toBe('executing');

    // 运行中 resume/retry/cancel 的冲突与取消
    expect(() => orch.resume(taskId)).toThrow(/任务工作流正在运行中/);
    expect(() => orch.retry(taskId)).toThrow(/任务工作流正在运行中/);

    const cancelled = orch.cancel(taskId);
    expect(cancelled.plan?.status).toBe('cancelled');
    expect(cancelled.phase).toBe('cancelled');
    expect(store.getSessionRow(taskId)?.taskStatus).toBe('cancelled');
    expect(eventsOf(store, taskId, 'cancelled')).toHaveLength(1);
    // 取消后不能启动/完成（已取消任务只能用任务页「确认完成」强制收口，见 force-complete.test.ts）
    // cancel 只停止在途会话；busy 在回合 Promise settle 后释放，先让被取消的总控回合收口再验证取消态拒绝
    coordGates[2].resolve({ status: 'stopped', error: '任务已取消' });
    await waitIdle(orch, taskId);
    expect(() => orch.start(taskId)).toThrow(/任务已取消/);
    const doneAfterCancel = await h.completeTask!(hookCtx(taskId), { summary: '取消后完成' });
    expect(doneAfterCancel.success).toBe(false);
    expect(doneAfterCancel.error).toContain('任务已取消');

    // 释放所有等待的回合（被停止的回合返回 stopped），状态不应被迟到结果改写
    for (const g of coordGates) g.resolve({ status: 'stopped', error: '任务已取消' });
    for (const g of workerGates) g.resolve({ status: 'stopped', error: '运行被停止' });
    await sleep(40);
    expect(orch.getWorkflow(taskId).plan?.status).toBe('cancelled');
    expect(orch.getWorkflow(taskId).workers[0].status).toBe('stopped');
  });

  test('retry 从暂停状态重新以 coordinator 模式驱动任务（不再重规划/建计划版本）', async () => {
    const { store, cwd } = setup('retry');
    const taskId = 'task-retry';
    createTask(store, taskId, cwd);
    const gates: Array<ReturnType<typeof deferred<TurnReply>>> = [];
    const runner = new FakeRunner(store, async (call) => {
      if (call.wf.mode === 'coordinator') {
        const g = deferred<TurnReply>();
        gates.push(g);
        return g.promise;
      }
      return {};
    });
    const orch = new WorkflowOrchestrator(store, runner);
    orch.start(taskId);
    await waitFor(() => gates.length === 1, 5000, '首次总控启动');
    orch.pause(taskId, '手动暂停');
    gates[0].resolve({ status: 'stopped', error: '运行被停止' });
    await waitIdle(orch, taskId);
    expect(store.getTaskPlan(taskId)?.version).toBe(1);

    orch.retry(taskId);
    await waitFor(() => gates.length === 2, 5000, '重试总控启动');
    const retryCall = runner.calls[runner.calls.length - 1];
    expect(retryCall.wf.mode).toBe('coordinator');
    expect(retryCall.content).toBeNull();
    expect(retryCall.directive).toContain('重试推进');
    expect(store.getTaskPlan(taskId)?.status).toBe('executing');
    expect(store.getTaskPlan(taskId)?.version).toBe(1);
    expect(eventsOf(store, taskId, 'rework_requested')).toHaveLength(0);
    gates[1].resolve({ text: '重试完成' });
    await waitIdle(orch, taskId);
    expect(orch.getWorkflow(taskId).steps).toEqual([]);
    expect(orch.getWorkflow(taskId).phases).toEqual([]);
  });

  test('recoverInterrupted：把悬空的 running 子代理与运行标为中断，活跃计划暂停为 runtime_error 等待重试', async () => {
    const { store, cwd } = setup('recover');
    const taskId = 'task-recover';
    createTask(store, taskId, cwd);
    const runner = new FakeRunner(store, () => ({}));
    const orch = new WorkflowOrchestrator(store, runner);
    store.upsertTaskPlan({
      taskId,
      status: 'executing',
      summary: '进行中的任务',
      version: 1,
      runCount: 0,
      approvedAt: T0,
      createdAt: T0,
      updatedAt: T0,
    } as TaskPlan);
    store.insertWorker({
      id: 'wrk-recover',
      taskId,
      name: '被中断的子代理',
      role: '执行子代理',
      status: 'running',
      sessionId: 'fake-session-recover',
      cwd,
      branch: null,
      worktreePath: null,
      report: null,
      error: null,
      createdAt: T0,
      updatedAt: T0,
      mergedAt: null,
    });
    store.insertTaskRun({
      id: 'run-recover',
      taskId,
      stepId: null,
      stageId: 'in_progress',
      agentId: 'builtin-assistant',
      kind: 'step',
      status: 'running',
      sessionId: taskId,
      error: null,
      summary: null,
      startedAt: T0,
      finishedAt: null,
    });

    orch.recoverInterrupted({ now: T0 + 1000 });

    const w = orch.getWorkflow(taskId).workers[0];
    expect(w.status).toBe('failed');
    expect(w.error).toBe('服务重启中断');
    expect(w.report).toBeNull();
    const workerEvent = store.listTaskEvents(taskId).find((e) => e.title === '子代理「被中断的子代理」因服务重启中断');
    expect(workerEvent?.type).toBe('failure');
    expect(workerEvent?.status).toBe('failed');

    const run = store.listTaskRuns(taskId).find((r) => r.id === 'run-recover');
    expect(run?.status).toBe('failed');
    expect(run?.error).toBe('服务重启中断');

    const wf = orch.getWorkflow(taskId);
    expect(wf.plan?.status).toBe('paused');
    expect(wf.plan?.pauseKind).toBe('runtime_error');
    expect(wf.plan?.pauseReason).toContain('服务重启中断');
    expect(wf.plan?.error).toBe('服务重启中断');
    expect(wf.running).toBe(false);
    const pauseEvent = store.listTaskEvents(taskId).find((e) => e.title === '服务重启中断，已暂停等待重试');
    expect(pauseEvent?.type).toBe('failure');
    expect(pauseEvent?.payload).toMatchObject({ pauseKind: 'runtime_error', autoResume: false });

    // 恢复后总控可以重试继续（从暂停状态进入 coordinator 运行）
    const retryRunner = new FakeRunner(store, () => ({ text: '已从中断恢复并继续' }));
    const orch2 = new WorkflowOrchestrator(store, retryRunner);
    orch2.retry(taskId);
    expect(retryRunner.calls[0].content).toBeNull();
    expect(retryRunner.calls[0].directive).toContain('重试推进');
    await waitIdle(orch2, taskId);
    expect(store.getTaskPlan(taskId)?.status).toBe('executing');
    expect(store.getTaskPlan(taskId)?.pauseKind).toBeNull();
    expect(store.listPlanSteps(taskId)).toEqual([]);
  });

  test('recoverInterrupted 不覆盖已完成/已验收/已取消计划，也不重复中断非 running 子代理', () => {
    const { store, cwd } = setup('recover-idle');
    const runner = new FakeRunner(store, () => ({}));
    const orch = new WorkflowOrchestrator(store, runner);
    for (const [taskId, status, acceptedAt] of [
      ['task-rec-done', 'completed', null],
      ['task-rec-accepted', 'completed', T0 + 5],
      ['task-rec-cancelled', 'cancelled', null],
    ] as Array<[string, string, number | null]>) {
      createTask(store, taskId, cwd);
      store.upsertTaskPlan({
        taskId,
        status,
        summary: '',
        version: 1,
        runCount: 0,
        acceptedAt,
        createdAt: T0,
        updatedAt: T0,
      } as TaskPlan);
      store.insertWorker({
        id: `wrk-${taskId}`,
        taskId,
        name: '已汇报子代理',
        role: '执行子代理',
        status: 'reported',
        sessionId: null,
        cwd,
        branch: null,
        worktreePath: null,
        report: '已汇报',
        error: null,
        createdAt: T0,
        updatedAt: T0,
        mergedAt: null,
      });
    }
    orch.recoverInterrupted({ now: T0 + 1000 });
    for (const taskId of ['task-rec-done', 'task-rec-accepted', 'task-rec-cancelled']) {
      const plan = store.getTaskPlan(taskId);
      expect(plan?.pauseKind ?? null).toBeNull();
      expect(plan?.status).not.toBe('paused');
      expect(orch.getWorkflow(taskId).workers[0].status).toBe('reported');
    }
  });

  test('人工拖动阶段：done 自动置完成，cancelled 停止总控与子代理并取消，其他阶段在未验收时暂停计划', async () => {
    const { store, cwd } = setup('manual-stage');
    const runner = new FakeRunner(store, () => ({}));
    const orch = new WorkflowOrchestrator(store, runner);
    const h = runner.workflowHooks!;

    // 已完成 → 手动拖回执行中：未验收时暂停计划并记录 gate 原因
    createTask(store, 'task-stage-pause', cwd, { taskStatus: 'in_progress' });
    store.upsertTaskPlan({
      taskId: 'task-stage-pause',
      status: 'executing',
      summary: '',
      version: 1,
      runCount: 0,
      approvedAt: T0,
      createdAt: T0,
      updatedAt: T0,
    } as TaskPlan);
    runner.onTaskStageChanged!('task-stage-pause', 'done', 'in_progress', store.getSessionRow('task-stage-pause')!);
    const pausedPlan = store.getTaskPlan('task-stage-pause')!;
    expect(pausedPlan.status).toBe('paused');
    expect(pausedPlan.pauseKind).toBe('gate');
    expect(pausedPlan.pauseReason).toContain('已手动调整到');

    // 进行中 → 手动拖到 done：计划置 completed 进入待验收
    createTask(store, 'task-stage-done', cwd, { taskStatus: 'done' });
    store.upsertTaskPlan({
      taskId: 'task-stage-done',
      status: 'executing',
      summary: '',
      version: 1,
      runCount: 0,
      approvedAt: T0,
      createdAt: T0,
      updatedAt: T0,
    } as TaskPlan);
    runner.onTaskStageChanged!('task-stage-done', 'in_progress', 'done', store.getSessionRow('task-stage-done')!);
    expect(store.getTaskPlan('task-stage-done')?.status).toBe('completed');
    expect(orch.getWorkflow('task-stage-done').phase).toBe('awaiting_acceptance');

    // 已验收任务被拖到 done 不覆盖 acceptedAt
    createTask(store, 'task-stage-accepted', cwd, { taskStatus: 'done' });
    store.upsertTaskPlan({
      taskId: 'task-stage-accepted',
      status: 'completed',
      summary: '',
      version: 1,
      runCount: 0,
      acceptedAt: T0 + 9,
      createdAt: T0,
      updatedAt: T0,
    } as TaskPlan);
    runner.onTaskStageChanged!('task-stage-accepted', 'in_progress', 'done', store.getSessionRow('task-stage-accepted')!);
    expect(store.getTaskPlan('task-stage-accepted')?.acceptedAt).toBe(T0 + 9);

    // 手动拖到 cancelled：停止运行中的子代理并取消计划
    createTask(store, 'task-stage-cancel', cwd, { taskStatus: 'in_progress' });
    store.upsertTaskPlan({
      taskId: 'task-stage-cancel',
      status: 'executing',
      summary: '',
      version: 1,
      runCount: 0,
      approvedAt: T0,
      createdAt: T0,
      updatedAt: T0,
    } as TaskPlan);
    const workerGate = deferred<TurnReply>();
    runner.onTurn = async (call) => {
      if (call.wf.mode === 'coordinator') return {};
      return workerGate.promise;
    };
    await h.dispatchWorker!(hookCtx('task-stage-cancel'), { name: '待取消子代理', task: '长任务' });
    await waitFor(() => runner.calls.some((c) => c.wf.mode === 'worker'), 5000, '派发子代理');
    store.updateTask('task-stage-cancel', { status: 'cancelled' });
    runner.onTaskStageChanged!('task-stage-cancel', 'in_progress', 'cancelled', store.getSessionRow('task-stage-cancel')!);
    expect(store.getTaskPlan('task-stage-cancel')?.status).toBe('cancelled');
    expect(orch.getWorkflow('task-stage-cancel').workers[0].status).toBe('stopped');
    expect(orch.getWorkflow('task-stage-cancel').plan?.status).toBe('cancelled');
    workerGate.resolve({ status: 'stopped', error: '任务已取消' });
    await sleep(20);
  });

  test('checkpoint 在存在运行中子代理时拒绝；空闲时允许创建与回滚检查点', async () => {
    const { store, cwd } = setup('checkpoints');
    const taskId = 'task-ckpt';
    createTask(store, taskId, cwd);
    const gate = deferred<TurnReply>();
    const runner = new FakeRunner(store, async (call) => {
      if (call.wf.mode === 'worker') return gate.promise;
      return {};
    });
    const orch = new WorkflowOrchestrator(store, runner);
    const h = runner.workflowHooks!;

    writeFile(cwd, 'notes.txt', 'v1\n');
    const wf0 = await orch.createCheckpoint(taskId, { label: '初始' });
    expect(wf0.checkpoints.length).toBeGreaterThanOrEqual(1);
    const cp0 = wf0.checkpoints[0];

    const res = await h.dispatchWorker!(hookCtx(taskId), { name: '阻塞检查点的子代理', task: '长任务' });
    expect(res.success).toBe(true);
    await waitFor(() => runner.calls.some((c) => c.wf.mode === 'worker'), 5000, '子代理启动');
    await expect(orch.createCheckpoint(taskId, { label: '运行中' })).rejects.toThrow(/任务正在运行/);

    orch.pause(taskId, '暂停以回滚');
    gate.resolve({ status: 'stopped', error: '任务已暂停' });
    await sleep(20);

    writeFile(cwd, 'notes.txt', 'v2\n');
    const wfBack = await orch.rollbackCheckpoint(taskId, cp0.id);
    expect(readFile(cwd, 'notes.txt')).toBe('v1\n');
    // 回滚前自动创建的 checkpoint 可回滚回 v2
    const backup = wfBack.checkpoints.find((c) => c.kind === 'pre_rollback');
    expect(backup).toBeTruthy();
    expect(backup!.id).not.toBe(cp0.id);
    await orch.rollbackCheckpoint(taskId, backup!.id);
    expect(readFile(cwd, 'notes.txt')).toBe('v2\n');
  });

  test('任务阶段模型：默认看板只有 执行中/已完成/已取消；旧阶段任务按计划状态迁移；阶段不再产出验证中/需求澄清', async () => {
    const { store, cwd } = setup('stage-migration');
    const def = store.getBoardRow('board-default')!;
    expect(def.stages.map((s) => s.id)).toEqual(['in_progress', 'done', 'cancelled']);
    expect(def.stages.map((s) => s.kind)).toEqual(['execution', 'done', 'cancelled']);

    // 模拟旧版默认看板：含 需求澄清/计划待确认/执行中/验证中/交付检查/已完成/已取消
    const legacyStages = [
      { id: 'discussion', name: '需求澄清', color: '#6c8cff', kind: 'discussion' as const, description: '', agentId: null, autoAdvance: false },
      { id: 'todo', name: '计划待确认', color: '#e0a84f', kind: 'planning' as const, description: '', agentId: null, autoAdvance: true },
      { id: 'in_progress', name: '执行中', color: '#4fb8d8', kind: 'execution' as const, description: '', agentId: null, autoAdvance: true },
      { id: 'to_test', name: '验证中', color: '#d47df0', kind: 'review' as const, description: '', agentId: null, autoAdvance: true },
      { id: 'testing', name: '交付检查', color: '#f08a5d', kind: 'testing' as const, description: '', agentId: null, autoAdvance: true },
      { id: 'done', name: '已完成', color: '#58c08a', kind: 'done' as const, description: '', agentId: null, autoAdvance: false },
      { id: 'cancelled', name: '已取消', color: '#7a8296', kind: 'cancelled' as const, description: '', agentId: null, autoAdvance: false },
    ];
    store.updateBoard({ ...def, stages: legacyStages });
    createTask(store, 'task-old-discussion', cwd, { taskStatus: 'discussion' });
    createTask(store, 'task-old-todo', cwd, { taskStatus: 'todo' });
    createTask(store, 'task-old-review', cwd, { taskStatus: 'to_test' });
    createTask(store, 'task-old-testing', cwd, { taskStatus: 'testing' });
    createTask(store, 'task-old-completed', cwd, { taskStatus: 'discussion' });
    store.upsertTaskPlan({
      taskId: 'task-old-completed', status: 'completed', summary: '', version: 1, runCount: 0, acceptedAt: null,
      approvedAt: T0, createdAt: T0, updatedAt: T0,
    } as TaskPlan);
    createTask(store, 'task-old-cancelled', cwd, { taskStatus: 'to_test' });
    store.upsertTaskPlan({
      taskId: 'task-old-cancelled', status: 'cancelled', summary: '', version: 1, runCount: 0, acceptedAt: null,
      approvedAt: T0, createdAt: T0, updatedAt: T0,
    } as TaskPlan);
    createTask(store, 'task-old-accepted', cwd, { taskStatus: 'done' });
    store.upsertTaskPlan({
      taskId: 'task-old-accepted', status: 'completed', summary: '', version: 1, runCount: 0, acceptedAt: T0 + 5,
      approvedAt: T0, createdAt: T0, updatedAt: T0,
    } as TaskPlan);

    ensureDefaultBoard(store);
    const upgraded = store.getBoardRow('board-default')!;
    expect(upgraded.stages.map((s) => s.id)).toEqual(['in_progress', 'done', 'cancelled']);
    expect(store.getSessionRow('task-old-discussion')?.taskStatus).toBe('in_progress');
    expect(store.getSessionRow('task-old-todo')?.taskStatus).toBe('in_progress');
    expect(store.getSessionRow('task-old-review')?.taskStatus).toBe('in_progress');
    expect(store.getSessionRow('task-old-testing')?.taskStatus).toBe('in_progress');
    expect(store.getSessionRow('task-old-completed')?.taskStatus).toBe('done');
    expect(store.getSessionRow('task-old-cancelled')?.taskStatus).toBe('cancelled');
    expect(store.getSessionRow('task-old-accepted')?.taskStatus).toBe('done');

    const orch = new WorkflowOrchestrator(store, new FakeRunner(store, () => ({})));
    expect(orch.getWorkflow('task-old-discussion').phase).toBe('developing');
    expect(orch.getWorkflow('task-old-review').phase).toBe('developing');
    expect(orch.getWorkflow('task-old-completed').phase).toBe('awaiting_acceptance');
    expect(orch.getWorkflow('task-old-cancelled').phase).toBe('cancelled');
    // 旧数据只有 acceptedAt、没有交付记录：已验收即「已完成」（done）
    expect(orch.getWorkflow('task-old-accepted').phase).toBe('done');
  });
});

// ------------------------------------------------------------------ 验收后继续反馈

describe('验收后继续反馈：回执后仍可在原任务中继续修改', () => {
  test('已完成任务收到反馈即重开：保留 worktree 与任务分支、清理旧交付记录、总控继续修改并再次验收（验收不写 git）', async () => {
    const { dir, cwd, store } = setup('feedback-worktree');
    store.setSetting('worktree_root', path.join(dir, 'wts'));
    const taskId = 'task-feedback';
    const initialRec = await provisionWorktree(store, {
      sessionId: taskId,
      workspaceId: 'ws-test',
      repoRoot: cwd,
      baseBranch: 'main',
      title: '验收后反馈任务',
    });
    createTask(store, taskId, initialRec.path, {
      gitMode: 'worktree',
      workspacePath: cwd,
      branch: initialRec.branch,
      baseBranch: initialRec.baseBranch,
      worktreeId: initialRec.id,
      isolation: true,
    });
    const runner = new FakeRunner(store, async (call) => {
      if (call.sessionId === taskId && call.wf.mode === 'coordinator' && call.directive.includes('已经验收当前交付')) {
        writeFile(call.session.cwd, 'tone.txt', 'tone v2\n');
      }
      return { text: '总控已处理' };
    });
    const orch = new WorkflowOrchestrator(store, runner);
    const h = runner.workflowHooks!;

    writeFile(initialRec.path, 'tone.txt', 'tone v1\n');
    expect((await h.submitVerification!(hookCtx(taskId), {})).success).toBe(true);
    const done1 = await h.completeTask!(hookCtx(taskId), { summary: '第一版已完成' });
    expect(done1.success).toBe(true);
    const accepted1 = orch.forceComplete(taskId);
    expect(accepted1.phase).toBe('done');
    await orch.delivery.waitForIdle(taskId);
    // 确认完成只标记状态：不提交、不合并，改动仍留在任务分支工作树，基线不受影响
    expect(store.getTaskDelivery(taskId)).toBeNull();
    expect(orch.getWorkflow(taskId).phase).toBe('done');
    expect(git(initialRec.path, ['status', '--porcelain'])).toContain('tone.txt');
    expect(fs.existsSync(initialRec.path)).toBe(true);
    expect(store.getWorktreeRecord(initialRec.id)?.removedAt).toBeNull();
    expect(git(cwd, ['branch', '--list', initialRec.branch])).toContain(initialRec.branch);
    expect(git(cwd, ['ls-tree', '-r', '--name-only', 'main'])).not.toContain('tone.txt');

    expect(runner.onDeliveredTaskMessage).toBeTruthy();
    const handled = await runner.onDeliveredTaskMessage!(taskId, '语气不对，请更简洁一点');
    // 用户原话逐字落库，不被系统文案包裹
    expect(handled.message.role).toBe('user');
    expect(handled.message.content).toBe('语气不对，请更简洁一点');
    expect(runner.calls[runner.calls.length - 1].directive).toContain('已经验收当前交付');
    expect(runner.calls[runner.calls.length - 1].directive).not.toContain('语气不对');
    expect(store.listMessages(taskId).some((m) => m.role === 'system')).toBe(false);
    await waitIdle(orch, taskId);

    const wf = orch.getWorkflow(taskId);
    expect(wf.phase).toBe('developing');
    expect(wf.plan?.acceptedAt).toBeNull();
    expect(wf.plan?.reworkCount).toBe(1);
    expect(store.getTaskDelivery(taskId)).toBeNull();
    const reopened = store.getSessionRow(taskId)!;
    expect(reopened.taskStatus).toBe('in_progress');
    // 旧 worktree 未被清理，重开时直接复用同一隔离工作树（不重建）
    expect(reopened.worktreeId).toBe(initialRec.id);
    const fresh = store.getWorktreeRecord(reopened.worktreeId!)!;
    expect(fresh).toBeTruthy();
    expect(fresh.removedAt).toBeNull();
    expect(reopened.cwd).toBe(fresh.path);
    expect(fs.existsSync(fresh.path)).toBe(true);
    expect(git(cwd, ['ls-tree', '-r', '--name-only', 'main'])).not.toContain('tone.txt');
    expect(readFile(fresh.path, 'tone.txt')).toBe('tone v2\n');
    const feedbackEvents = eventsOf(store, taskId, 'rework_requested');
    expect(feedbackEvents).toHaveLength(1);
    expect(feedbackEvents[0].detail).toContain('语气不对');

    expect((await h.submitVerification!(hookCtx(taskId), {})).success).toBe(true);
    const done2 = await h.completeTask!(hookCtx(taskId), { summary: '已按反馈调整语气' });
    expect(done2.success).toBe(true);
    expect(orch.getWorkflow(taskId).phase).toBe('awaiting_acceptance');
    const accepted2 = orch.forceComplete(taskId);
    expect(accepted2.plan?.acceptedAt).toBeGreaterThan(0);
    // 再次确认完成同样只标记状态：不提交、不合并，基线不受影响
    expect(accepted2.phase).toBe('done');
    await orch.delivery.waitForIdle(taskId);
    expect(store.getTaskDelivery(taskId)).toBeNull();
    expect(fs.existsSync(fresh.path)).toBe(true);
    expect(git(cwd, ['ls-tree', '-r', '--name-only', 'main'])).not.toContain('tone.txt');

    // 需要交付时显式触发动作：commit 把未提交改动提交到任务分支（验收本身从不提交）
    const committed = await orch.delivery.startAction(taskId, 'commit');
    expect(committed.started).toBe(true);
    await orch.delivery.waitForIdle(taskId);
    expect(orch.delivery.getDelivery(taskId)?.status).toBe('done');
    expect(orch.delivery.getDelivery(taskId)?.action).toBe('commit');
    expect(git(fresh.path, ['status', '--porcelain'])).toBe('');

    // merge（confirmed，未约定 git 习惯）把任务分支合并到基线，仍保留 worktree
    const merged = await orch.delivery.startAction(taskId, 'merge', { confirmed: true });
    expect(merged.started).toBe(true);
    await orch.delivery.waitForIdle(taskId);
    const deliverView = orch.delivery.getDelivery(taskId)!;
    expect(deliverView.status).toBe('done');
    expect(deliverView.action).toBe('merge');
    expect(git(cwd, ['show', 'main:tone.txt'])).toBe('tone v2');
    expect(fs.existsSync(fresh.path)).toBe(true);
    expect(git(cwd, ['branch', '--list', initialRec.branch])).toContain(initialRec.branch);
  });

  test('待验收任务在对话中提出反馈：回到执行中、标记汇报已读并交给总控继续修改', async () => {
    const { store, cwd } = setup('awaiting-feedback');
    const taskId = 'task-awaiting-feedback';
    createTask(store, taskId, cwd);
    const runner = new FakeRunner(store, async (call) => {
      if (call.sessionId === taskId && call.wf.mode === 'coordinator' && call.directive.includes('在验收前查看')) {
        writeFile(call.session.cwd, 'tone.txt', 'tone v2\n');
      }
      return { text: '总控已处理' };
    });
    const orch = new WorkflowOrchestrator(store, runner);
    const h = runner.workflowHooks!;
    expect((await h.submitVerification!(hookCtx(taskId), {})).success).toBe(true);
    const done = await h.completeTask!(hookCtx(taskId), { summary: '初版已完成' });
    expect(done.success).toBe(true);
    expect(orch.getWorkflow(taskId).phase).toBe('awaiting_acceptance');
    store.insertReport({
      id: 'rep-awaiting-1',
      taskId,
      title: '初版汇报',
      summary: '初版已完成，请验收',
      body: null,
      createdAt: Date.now(),
      readAt: null,
    });
    expect(store.listReports(taskId)[0].readAt).toBeNull();

    expect(runner.onAwaitingAcceptanceMessage).toBeTruthy();
    const handled = await runner.onAwaitingAcceptanceMessage!(taskId, '输出语气再简洁一点');
    expect(handled.message.role).toBe('user');
    expect(handled.message.content).toBe('输出语气再简洁一点');
    const wf = orch.getWorkflow(taskId);
    expect(wf.phase).toBe('developing');
    expect(wf.plan?.status).toBe('executing');
    expect(wf.plan?.acceptedAt).toBeNull();
    expect(wf.plan?.reworkCount).toBe(1);
    expect(store.getSessionRow(taskId)?.taskStatus).toBe('in_progress');
    // 用户已经在对话里回应：待验收汇报视为已处理，收件箱不再显示
    expect(store.listReports(taskId)[0].readAt).toBeTruthy();
    await waitIdle(orch, taskId);
    const feedbackEvents = eventsOf(store, taskId, 'rework_requested');
    expect(feedbackEvents).toHaveLength(1);
    expect(feedbackEvents[0].detail).toContain('语气再简洁一点');
    expect(readFile(cwd, 'tone.txt')).toBe('tone v2\n');
  });

  test('待验收任务追加补充说明：同样回到执行中并标记汇报已读', async () => {
    const { store, cwd } = setup('awaiting-instruction');
    const taskId = 'task-awaiting-instruction';
    createTask(store, taskId, cwd);
    const runner = new FakeRunner(store, () => ({ text: '已纳入补充要求' }));
    const orch = new WorkflowOrchestrator(store, runner);
    const h = runner.workflowHooks!;
    expect((await h.submitVerification!(hookCtx(taskId), {})).success).toBe(true);
    const done = await h.completeTask!(hookCtx(taskId), { summary: '初版完成' });
    expect(done.success).toBe(true);
    store.insertReport({
      id: 'rep-awaiting-2',
      taskId,
      title: '初版汇报',
      summary: '初版已完成，请验收',
      body: null,
      createdAt: Date.now(),
      readAt: null,
    });
    expect(orch.getWorkflow(taskId).phase).toBe('awaiting_acceptance');

    const added = orch.addInstruction(taskId, '再补充一条说明');
    expect(added.phase).toBe('developing');
    expect(added.plan?.status).toBe('executing');
    expect(added.plan?.acceptedAt).toBeNull();
    expect(added.plan?.reworkCount).toBe(1);
    expect(store.getSessionRow(taskId)?.taskStatus).toBe('in_progress');
    expect(store.listReports(taskId)[0].readAt).toBeTruthy();
    const lastCall = runner.calls[runner.calls.length - 1];
    expect(lastCall.content).toBe('再补充一条说明');
    expect(lastCall.directive).toContain('补充');
    expect(lastCall.directive).not.toContain('再补充一条说明');
    await waitIdle(orch, taskId);
  });

  test('git 交付动作进行中、已归档、已取消任务拒绝验收后反馈，且不破坏已有状态', async () => {
    const { store, cwd } = setup('feedback-guard');
    const taskId = 'task-feedback-guard';
    createTask(store, taskId, cwd);
    const runner = new FakeRunner(store, () => ({ text: 'ok' }));
    const orch = new WorkflowOrchestrator(store, runner);
    const h = runner.workflowHooks!;
    expect((await h.submitVerification!(hookCtx(taskId), {})).success).toBe(true);
    const done = await h.completeTask!(hookCtx(taskId), { summary: '完成' });
    expect(done.success).toBe(true);
    orch.forceComplete(taskId);

    const spy = jest.spyOn(orch.delivery, 'isRunning').mockReturnValue(true);
    await expect(orch.continueAfterAcceptance(taskId, '反馈')).rejects.toThrow(/git 交付动作正在进行中/);
    expect(store.getTaskPlan(taskId)?.acceptedAt).not.toBeNull();
    spy.mockRestore();
    await orch.delivery.waitForIdle(taskId);

    store.updateSession(taskId, { archivedAt: Date.now() });
    await expect(orch.continueAfterAcceptance(taskId, '反馈')).rejects.toThrow(/已归档/);
    store.updateSession(taskId, { archivedAt: null });

    store.updateTask(taskId, { status: 'cancelled' });
    await expect(orch.continueAfterAcceptance(taskId, '反馈')).rejects.toThrow(/任务已取消/);
    expect(store.getTaskPlan(taskId)?.acceptedAt).not.toBeNull();
  });

  test('已完成（done）任务继续反馈：回到执行中（developing）、acceptedAt 清空、旧交付复位，可再次完成并验收回到 done', async () => {
    const { store, cwd } = setup('done-feedback');
    const taskId = 'task-done-feedback';
    createTask(store, taskId, cwd);
    const runner = new FakeRunner(store, async (call) => {
      if (call.sessionId === taskId && call.wf.mode === 'coordinator' && call.directive.includes('已经验收当前交付')) {
        writeFile(call.session.cwd, 'extra.txt', 'feedback change\n');
      }
      return { text: '总控已处理反馈' };
    });
    const orch = new WorkflowOrchestrator(store, runner);
    const h = runner.workflowHooks!;

    // 完成 → 验收：阶段立即 done（已完成）；确认完成只标记状态，不执行任何 git 写入
    writeFile(cwd, 'first.txt', 'v1\n');
    expect((await h.submitVerification!(hookCtx(taskId), {})).success).toBe(true);
    const done1 = await h.completeTask!(hookCtx(taskId), { summary: '第一版完成' });
    expect(done1.success).toBe(true);
    expect(orch.getWorkflow(taskId).phase).toBe('awaiting_acceptance');
    const accepted1 = orch.forceComplete(taskId);
    expect(accepted1.phase).toBe('done');
    await orch.delivery.waitForIdle(taskId);
    expect(orch.getWorkflow(taskId).phase).toBe('done');
    expect(store.getTaskPlan(taskId)?.acceptedAt).not.toBeNull();
    expect(store.getTaskDelivery(taskId)).toBeNull();
    expect(git(cwd, ['status', '--porcelain'])).toContain('first.txt');

    // 已完成任务继续反馈：重开回到执行中，acceptedAt 清空、旧交付记录复位
    await orch.continueAfterAcceptance(taskId, '再补一个 extra.txt');
    const reopened = orch.getWorkflow(taskId);
    expect(reopened.phase).toBe('developing');
    expect(reopened.plan?.status).toBe('executing');
    expect(reopened.plan?.acceptedAt).toBeNull();
    expect(reopened.plan?.reworkCount).toBe(1);
    expect(store.getTaskDelivery(taskId)).toBeNull();
    expect(store.getSessionRow(taskId)?.taskStatus).toBe('in_progress');
    await waitIdle(orch, taskId);
    expect(readFile(cwd, 'extra.txt')).toBe('feedback change\n');
    const afterFeedback = orch.getWorkflow(taskId);
    expect(afterFeedback.phase).toBe('developing');
    expect(afterFeedback.plan?.acceptedAt).toBeNull();

    // 可继续推进：再次完成 → 待你验收 → 验收 → done
    expect((await h.submitVerification!(hookCtx(taskId), {})).success).toBe(true);
    const done2 = await h.completeTask!(hookCtx(taskId), { summary: '按反馈补充 extra.txt' });
    expect(done2.success).toBe(true);
    expect(orch.getWorkflow(taskId).phase).toBe('awaiting_acceptance');
    const accepted2 = orch.forceComplete(taskId);
    expect(accepted2.phase).toBe('done');
    await orch.delivery.waitForIdle(taskId);
    expect(orch.getWorkflow(taskId).phase).toBe('done');
    expect(store.getTaskDelivery(taskId)).toBeNull();
  });

  test('worktree 已被清理后已完成任务继续反馈：重建隔离 worktree 并由总控在新工作树继续执行', async () => {
    const { dir, cwd, store } = setup('done-feedback-wt-clean');
    store.setSetting('worktree_root', path.join(dir, 'wts'));
    const taskId = 'task-done-feedback-cleaned';
    const initialRec = await provisionWorktree(store, {
      sessionId: taskId,
      workspaceId: 'ws-test',
      repoRoot: cwd,
      baseBranch: 'main',
      title: '清理后反馈任务',
    });
    createTask(store, taskId, initialRec.path, {
      gitMode: 'worktree',
      workspacePath: cwd,
      branch: initialRec.branch,
      baseBranch: initialRec.baseBranch,
      worktreeId: initialRec.id,
      isolation: true,
    });
    const runner = new FakeRunner(store, async (call) => {
      if (call.sessionId === taskId && call.wf.mode === 'coordinator' && call.directive.includes('已经验收当前交付')) {
        writeFile(call.session.cwd, 'recovered.txt', 'feedback after cleanup\n');
      }
      return { text: '总控已处理反馈' };
    });
    const orch = new WorkflowOrchestrator(store, runner);
    const h = runner.workflowHooks!;

    // 完成 → 验收：阶段 done；确认完成只标记状态，不执行任何 git 写入（worktree 与任务分支保留待按需交付）
    writeFile(initialRec.path, 'first.txt', 'v1\n');
    expect((await h.submitVerification!(hookCtx(taskId), {})).success).toBe(true);
    const done1 = await h.completeTask!(hookCtx(taskId), { summary: '第一版完成' });
    expect(done1.success).toBe(true);
    const accepted1 = orch.forceComplete(taskId);
    expect(accepted1.phase).toBe('done');
    await orch.delivery.waitForIdle(taskId);
    expect(orch.getWorkflow(taskId).phase).toBe('done');
    expect(orch.getWorkflow(taskId).plan?.acceptedAt).not.toBeNull();
    expect(store.getTaskDelivery(taskId)).toBeNull();
    expect(git(initialRec.path, ['status', '--porcelain'])).toContain('first.txt');

    // 模拟交付/用户清理掉 worktree：removedAt 非空、目录已不存在
    const cleaned = await cleanupWorktree(store, initialRec.id, { force: true });
    expect(cleaned.removed).toBe(true);
    expect(store.getWorktreeRecord(initialRec.id)?.removedAt).not.toBeNull();
    expect(fs.existsSync(initialRec.path)).toBe(false);

    // 已完成任务继续反馈：不抛错，任务重开并重建隔离 worktree
    await orch.continueAfterAcceptance(taskId, 'worktree 被清理了，请继续补充 recovered.txt');
    const reopened = orch.getWorkflow(taskId);
    expect(reopened.phase).toBe('developing');
    expect(reopened.plan?.status).toBe('executing');
    expect(reopened.plan?.acceptedAt).toBeNull();
    expect(reopened.plan?.reworkCount).toBe(1);
    expect(store.getTaskDelivery(taskId)).toBeNull();
    const rowAfter = store.getSessionRow(taskId)!;
    expect(rowAfter.taskStatus).toBe('in_progress');
    // 新 worktree 已重建并绑回会话（不再是已清理的旧记录）
    expect(rowAfter.worktreeId).toBeTruthy();
    expect(rowAfter.worktreeId).not.toBe(initialRec.id);
    const fresh = store.getWorktreeRecord(rowAfter.worktreeId!)!;
    expect(fresh).toBeTruthy();
    expect(fresh.removedAt).toBeNull();
    expect(fresh.path).not.toBe(initialRec.path);
    expect(fs.existsSync(fresh.path)).toBe(true);
    expect(rowAfter.cwd).toBe(fresh.path);
    expect(rowAfter.branch).toBe(fresh.branch);

    // 总控回合实际在新 worktree 里执行并写入文件，事件已记录
    await waitIdle(orch, taskId);
    expect(readFile(fresh.path, 'recovered.txt')).toBe('feedback after cleanup\n');
    const feedbackEvents = eventsOf(store, taskId, 'rework_requested');
    expect(feedbackEvents).toHaveLength(1);
    expect(feedbackEvents[0].detail).toContain('worktree 被清理');
    const afterFeedback = orch.getWorkflow(taskId);
    expect(afterFeedback.phase).toBe('developing');
    expect(afterFeedback.plan?.acceptedAt).toBeNull();
  });
});

// ------------------------------------------------------------------ 验收只改状态 + 按需 git 交付动作（git_deliver）

describe('验收只改状态与按需 git 交付动作（git_deliver 工具）', () => {
  /** 带 origin 远端的仓库 + 隔离 worktree 任务，便于验证 commit / merge / push 三个动作。 */
  async function worktreeTaskWithOrigin(
    name: string,
    taskId: string
  ): Promise<{
    dir: string;
    cwd: string;
    origin: string;
    store: WebStore;
    orch: WorkflowOrchestrator;
    hooks: WorkflowHooks;
    rec: { id: string; path: string; branch: string; baseBranch: string };
  }> {
    const { dir, cwd, store } = setup(name);
    const origin = path.join(dir, 'origin.git');
    git(dir, ['init', '-q', '--bare', '-b', 'main', origin]);
    git(cwd, ['remote', 'add', 'origin', origin]);
    git(cwd, ['push', '-q', '-u', 'origin', 'main']);
    store.setSetting('worktree_root', path.join(dir, 'wts'));
    const rec = await provisionWorktree(store, {
      sessionId: taskId,
      workspaceId: 'ws-test',
      repoRoot: cwd,
      baseBranch: 'main',
      title: 'git 交付动作任务',
    });
    createTask(store, taskId, rec.path, {
      gitMode: 'worktree',
      workspacePath: cwd,
      branch: rec.branch,
      baseBranch: rec.baseBranch,
      worktreeId: rec.id,
      isolation: true,
    });
    const runner = new FakeRunner(store, () => ({ text: '总控已处理' }));
    const orch = new WorkflowOrchestrator(store, runner);
    return { dir, cwd, origin, store, orch, hooks: runner.workflowHooks!, rec };
  }

  function commitIn(dir: string, message: string): void {
    git(dir, ['add', '-A']);
    git(dir, ['-c', 'commit.gpgsign=false', 'commit', '-q', '-m', message]);
  }

  test('验收只写 acceptedAt 与 accepted 事件：不执行任何 git 写入、不产生交付记录，worktree 与任务分支保留', async () => {
    const { dir, cwd, store } = setup('accept-no-git');
    store.setSetting('worktree_root', path.join(dir, 'wts'));
    const taskId = 'task-accept-state';
    const rec = await provisionWorktree(store, {
      sessionId: taskId,
      workspaceId: 'ws-test',
      repoRoot: cwd,
      baseBranch: 'main',
      title: '验收只改状态',
    });
    createTask(store, taskId, rec.path, {
      gitMode: 'worktree',
      workspacePath: cwd,
      branch: rec.branch,
      baseBranch: rec.baseBranch,
      worktreeId: rec.id,
      isolation: true,
    });
    const runner = new FakeRunner(store, () => ({ text: '总控已处理' }));
    const orch = new WorkflowOrchestrator(store, runner);
    const h = runner.workflowHooks!;

    writeFile(rec.path, 'feature.txt', 'feature v1\n');
    commitIn(rec.path, 'feat: feature v1');
    writeFile(rec.path, 'notes.txt', 'uncommitted notes\n');
    expect((await h.submitVerification!(hookCtx(taskId), {})).success).toBe(true);
    const done = await h.completeTask!(hookCtx(taskId), { summary: '已完成 feature.txt 并运行验证' });
    expect(done.success).toBe(true);
    expect(orch.getWorkflow(taskId).phase).toBe('awaiting_acceptance');

    const wtHeadBefore = git(rec.path, ['rev-parse', 'HEAD']);
    const wtStatusBefore = git(rec.path, ['status', '--porcelain']);
    const mainHeadBefore = git(cwd, ['rev-parse', 'main']);
    const mainTreeBefore = git(cwd, ['rev-parse', 'main^{tree}']);

    const accepted = orch.forceComplete(taskId);
    expect(accepted.plan?.acceptedAt).toBeGreaterThan(0);
    expect(accepted.phase).toBe('done');
    await orch.delivery.waitForIdle(taskId);

    // 验收只标记状态：不写 task_deliveries、不 commit / merge，未提交改动仍留在任务工作树
    expect(store.getTaskDelivery(taskId)).toBeNull();
    expect(accepted.delivery ?? null).toBeNull();
    expect(git(rec.path, ['rev-parse', 'HEAD'])).toBe(wtHeadBefore);
    expect(git(rec.path, ['status', '--porcelain'])).toBe(wtStatusBefore);
    expect(git(rec.path, ['status', '--porcelain'])).toContain('notes.txt');
    expect(git(cwd, ['rev-parse', 'main'])).toBe(mainHeadBefore);
    expect(git(cwd, ['rev-parse', 'main^{tree}'])).toBe(mainTreeBefore);
    expect(orch.getWorkflow(taskId).phase).toBe('done');
    // worktree 与任务分支保留
    expect(fs.existsSync(rec.path)).toBe(true);
    expect(store.getWorktreeRecord(rec.id)?.removedAt).toBeNull();
    expect(git(cwd, ['branch', '--list', rec.branch])).toContain(rec.branch);
    expect(git(cwd, ['worktree', 'list'])).toContain(path.basename(rec.path));
    // 收口事件说明只标记状态、不执行 git 操作
    const acceptedEvents = eventsOf(store, taskId, 'accepted');
    expect(acceptedEvents).toHaveLength(1);
    expect(acceptedEvents[0].title).toBe('已确认完成（强制收口）');
    expect(acceptedEvents[0].detail).toContain('不执行任何 git 操作，代码保留在任务分支/工作树');
    expect(acceptedEvents[0].detail).not.toContain('自动交付');

    // 成果事实包反映代码当前位置与改动概况（验收未提交，未提交改动仍为 dirty）
    const outcome = await orch.getOutcome(taskId);
    expect(outcome.taskId).toBe(taskId);
    expect(outcome.acceptedAt).toBeGreaterThan(0);
    expect(outcome.delivery).toBeNull();
    expect(outcome.git).toMatchObject({
      branch: rec.branch,
      baseBranch: 'main',
      worktreePath: rec.path,
      workDir: rec.path,
      workDirExists: true,
      dirty: true,
      commitsAhead: 1,
      hasOrigin: false,
    });
    expect(outcome.git?.filesChanged).toBeGreaterThan(0);
    expect(outcome.verification?.passed).toBe(true);
    expect(outcome.habit).toEqual({ source: 'none', text: '', allowsMerge: false, allowsPush: false, requiresPush: false });

    // 需要交付时显式触发：commit 把未提交改动提交到任务分支，基线仍不动，worktree 与任务分支保留
    const started = await orch.delivery.startAction(taskId, 'commit');
    expect(started.started).toBe(true);
    await orch.delivery.waitForIdle(taskId);
    const delivery = store.getTaskDelivery(taskId);
    expect(delivery?.status).toBe('done');
    expect(delivery?.lastAction).toBe('commit');
    expect(delivery?.commit).toBe(git(rec.path, ['rev-parse', 'HEAD']));
    expect(delivery?.commit).not.toBe(wtHeadBefore);
    expect(delivery?.mergedAt ?? null).toBeNull();
    expect(git(rec.path, ['status', '--porcelain'])).toBe('');
    expect(git(rec.path, ['show', 'HEAD:notes.txt'])).toBe('uncommitted notes');
    expect(git(cwd, ['rev-parse', 'main'])).toBe(mainHeadBefore);
    expect(git(cwd, ['rev-parse', 'main^{tree}'])).toBe(mainTreeBefore);
    const outcomeAfter = await orch.getOutcome(taskId);
    expect(outcomeAfter.delivery?.action).toBe('commit');
    expect(outcomeAfter.git).toMatchObject({ dirty: false, commitsAhead: 2 });
  });

  test('git_deliver：无 git 习惯约定时 merge / push 被拒并提示先 ask_user；confirmed 后成功', async () => {
    const { cwd, origin, store, orch, hooks, rec } = await worktreeTaskWithOrigin('git-deliver-none', 'task-gd-1');
    const taskId = 'task-gd-1';

    // 非法 action 直接拒绝
    const bad = await hooks.gitDeliver!(hookCtx(taskId), { action: 'bogus' });
    expect(bad.success).toBe(false);
    expect(bad.error).toContain('commit / merge / push');

    // commit 不需要确认
    writeFile(rec.path, 'deliver.txt', 'deliver v1\n');
    const committed = await hooks.gitDeliver!(hookCtx(taskId), { action: 'commit', commit_message: 'feat: git_deliver 提交' });
    expect(committed.success).toBe(true);
    expect(committed.result).toContain('交付动作 commit 完成');
    expect(git(rec.path, ['log', '-1', '--format=%s'])).toBe('feat: git_deliver 提交');
    expect(store.getTaskDelivery(taskId)?.status).toBe('done');

    const mainBefore = git(cwd, ['rev-parse', 'main']);
    const originBefore = git(origin, ['rev-parse', 'main']);

    // merge：无约定未带 confirmed → 被拒（needsConfirmation），不写交付状态、不改基线
    const m1 = await hooks.gitDeliver!(hookCtx(taskId), { action: 'merge' });
    expect(m1.success).toBe(false);
    expect(m1.error).toContain('未约定 git 交付习惯');
    expect(m1.error).toContain('ask_user');
    expect(m1.error).toContain('confirmed: true');
    expect(git(cwd, ['rev-parse', 'main'])).toBe(mainBefore);
    expect(store.getTaskDelivery(taskId)?.attempts).toBe(1);

    // push：无约定未带 confirmed → 同样被拒
    const p1 = await hooks.gitDeliver!(hookCtx(taskId), { action: 'push' });
    expect(p1.success).toBe(false);
    expect(p1.error).toContain('ask_user');
    expect(p1.error).toContain('confirmed: true');
    expect(git(origin, ['rev-parse', 'main'])).toBe(originBefore);
    expect(store.getTaskDelivery(taskId)?.attempts).toBe(1);

    // 用户同意后带 confirmed 的 merge 成功：本地基线更新、不推送、worktree 保留
    const m2 = await hooks.gitDeliver!(hookCtx(taskId), { action: 'merge', confirmed: true });
    expect(m2.success).toBe(true);
    expect(m2.result).toContain('交付动作 merge 完成');
    expect(git(cwd, ['show', 'main:deliver.txt'])).toBe('deliver v1');
    expect(git(origin, ['rev-parse', 'main'])).toBe(originBefore);
    expect(store.getTaskDelivery(taskId)?.status).toBe('done');
    expect(store.getTaskDelivery(taskId)?.lastAction).toBe('merge');
    expect(fs.existsSync(rec.path)).toBe(true);
    expect(git(cwd, ['branch', '--list', rec.branch])).toContain(rec.branch);

    // confirmed 的 push 成功：已合并 → 推送基线分支
    const p2 = await hooks.gitDeliver!(hookCtx(taskId), { action: 'push', confirmed: true });
    expect(p2.success).toBe(true);
    expect(p2.result).toContain('交付动作 push 完成');
    expect(git(origin, ['rev-parse', 'main'])).toBe(git(cwd, ['rev-parse', 'main']));
    expect(store.getTaskDelivery(taskId)?.pushedAt).toBeGreaterThan(0);
    await orch.delivery.waitForIdle(taskId);
  });

  test('git_deliver：工作区 git 习惯授权后 merge / push 无需 confirmed', async () => {
    const { cwd, origin, store, hooks, rec } = await worktreeTaskWithOrigin('git-deliver-habit', 'task-gd-2');
    const taskId = 'task-gd-2';
    store.insertWorkspace({
      id: 'ws-test',
      name: '授权合并推送工作区',
      path: cwd,
      baseBranch: 'main',
      color: null,
      gitHabit: '可以直接合并并推送到 origin',
      createdAt: 1,
      updatedAt: 1,
    });
    writeFile(rec.path, 'habit.txt', 'habit v1\n');
    commitIn(rec.path, 'feat: habit change');

    const m = await hooks.gitDeliver!(hookCtx(taskId), { action: 'merge' });
    expect(m.success).toBe(true);
    expect(git(cwd, ['show', 'main:habit.txt'])).toBe('habit v1');
    expect(git(origin, ['rev-parse', 'main'])).not.toBe(git(cwd, ['rev-parse', 'main']));

    const p = await hooks.gitDeliver!(hookCtx(taskId), { action: 'push' });
    expect(p.success).toBe(true);
    expect(git(origin, ['rev-parse', 'main'])).toBe(git(cwd, ['rev-parse', 'main']));
  });
});
