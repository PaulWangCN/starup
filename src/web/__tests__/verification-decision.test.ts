/**
 * 只读验证连续 3 轮未通过后的用户决策闭环：状态机、事件、汇报与挂起 ask_user 时的推进。
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { WebStore } from '../store';
import { COMPLETION_REPORT_TITLE, WorkflowOrchestrator, type WorkflowRunnerLike } from '../orchestrator';
import type { WorkflowHookContext, WorkflowHooks, WorkflowRunInfo, WorkflowTurnResult } from '../runner';
import type { SessionRow } from '../types';
import { COORDINATOR_AGENT_ID } from '../roles';
import { MAX_VERIFICATION_ROUNDS } from '../verificationRecord';

jest.setTimeout(120000);

let tmpRoot = '';
const cleanups: Array<() => void> = [];

beforeAll(() => {
  tmpRoot = fs.mkdtempSync(path.join(process.env.STARUP_TEST_TMP || os.tmpdir(), 'starup-verify-decision-'));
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
  try {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
});

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function writeFile(dir: string, rel: string, content: string): void {
  const p = path.join(dir, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content, 'utf8');
}

function setup(name: string): { cwd: string; store: WebStore } {
  const dir = fs.mkdtempSync(path.join(tmpRoot, `${name}-`));
  const cwd = path.join(dir, 'repo');
  fs.mkdirSync(cwd, { recursive: true });
  writeFile(cwd, 'README.md', '# verification decision fixture\n');
  git(cwd, ['init', '-b', 'main']);
  git(cwd, ['config', 'user.name', 'Starup Tester']);
  git(cwd, ['config', 'user.email', 'tester@starup.local']);
  git(cwd, ['config', 'core.autocrlf', 'false']);
  git(cwd, ['add', '-A']);
  git(cwd, ['-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'init fixture']);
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
  return { cwd, store };
}

function createTask(store: WebStore, id: string, cwd: string): SessionRow {
  const t = Date.now();
  const row: SessionRow = {
    id,
    kind: 'task',
    title: `验证决策任务 ${id}`,
    description: '实现一个小功能并通过验证',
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
    createdAt: t,
    updatedAt: t,
    lastMessageAt: t,
  };
  store.createTask(row, t);
  return row;
}

function hookCtx(taskId: string): WorkflowHookContext {
  return { taskId, runId: 'fake-run-coordinator', agentId: COORDINATOR_AGENT_ID, stageId: 'stage-in_progress', stepId: null };
}

function failArgs(): Record<string, unknown> {
  return {
    passed: false,
    summary: '发现 1 个未解决的重要问题。',
    findings: [
      {
        severity: 'important',
        file: 'src/a.ts',
        line: 12,
        title: '缺少边界检查',
        evidence: 'diff: if (x > 0) 未处理 x === 0',
        suggestion: '补齐 x===0 分支',
      },
    ],
    commands: [{ command: 'npm test', exitCode: 1, evidence: '1 failing' }],
  };
}

let fakeSeq = 0;

function stepSession(taskRow: SessionRow, store: WebStore, id: string, title: string): SessionRow {
  const row: SessionRow = {
    ...taskRow,
    id,
    kind: 'step',
    title,
    description: '',
    planStepId: null,
    taskStatus: null,
    taskOrder: null,
    statusChangedAt: null,
    parentTaskId: taskRow.id,
    autoFlow: false,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    lastMessageAt: Date.now(),
  };
  store.insertSession(row);
  return row;
}

/** 伪 Runner：review 回合提交未通过的验证结论；总控回合按契约落库消息并记录输入。 */
class DecisionRunner implements WorkflowRunnerLike {
  workflowHooks: WorkflowHooks | null = null;
  reviewCalls: number = 0;
  coordinatorCalls: Array<{ content: string | null; directive: string; record: string; wf: WorkflowRunInfo }> = [];
  stopped: string[] = [];
  constructor(protected readonly store: WebStore) {}

  async createWorkflowSession(taskRow: SessionRow, opts: any): Promise<SessionRow> {
    return stepSession(taskRow, this.store, `decision-review-${++fakeSeq}`, typeof opts?.title === 'string' ? opts.title : '验证会话');
  }

  async runWorkflowTurn(
    sessionId: string,
    content: string | null,
    wf: WorkflowRunInfo,
    opts: { attachmentIds?: string[]; systemDirective?: string; systemRecord?: string } = {}
  ): Promise<{ runId: string; result: Promise<WorkflowTurnResult>; message?: any; eventSeq?: number }> {
    const runId = `decision-run-${++fakeSeq}`;
    if (wf.mode === 'review') {
      this.reviewCalls += 1;
      const ctx: WorkflowHookContext = { taskId: wf.taskId, runId, agentId: COORDINATOR_AGENT_ID, stageId: wf.stageId, stepId: wf.stepId };
      await this.workflowHooks!.recordVerification!(ctx, failArgs());
      return { runId, result: Promise.resolve({ status: 'completed' } as WorkflowTurnResult), message: undefined, eventSeq: 0 };
    }
    const text = typeof content === 'string' ? content.trim() : '';
    const directive = (opts.systemDirective ?? '').trim();
    const record = (opts.systemRecord ?? '').trim();
    this.coordinatorCalls.push({ content, directive, record, wf });
    // 与真实 Runner 契约一致：有用户原话落 role:'user'；只有显式 systemRecord 才落 role:'system'（总控轮次不传）；
    // 纯 systemDirective 驱动时本轮不写任何消息。
    const message = text
      ? this.store.addMessage(sessionId, { role: 'user', content: text })
      : record
        ? this.store.addMessage(sessionId, { role: 'system', content: record })
        : undefined;
    return { runId, result: Promise.resolve({ status: 'completed' } as WorkflowTurnResult), message, eventSeq: 0 };
  }

  stopSession(sessionId: string): { ok: true; stopping: boolean } {
    this.stopped.push(sessionId);
    return { ok: true, stopping: true };
  }

  notify(): void {
    /* no-op */
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitUntil(check: () => boolean, label: string, timeoutMs = 15000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await sleep(10);
  }
  throw new Error(`等待超时：${label}`);
}

/**
 * 伪 Runner：第一个总控回合内连续 3 次提交都被验证门禁拒绝，随后像挂起在 ask_user 上一样让本轮不结束；
 * 只有 stopSession 之后的 cancelPendingQuestionsForSession 才释放挂起的回合（模拟真实 Runner 取消 pending 问题后结束本轮）。
 */
class SuspendedRunner extends DecisionRunner {
  cancelQuestionCalls: Array<{ sessionId: string; reason?: string }> = [];
  private hanging: ((r: WorkflowTurnResult) => void) | null = null;
  constructor(
    store: WebStore,
    private readonly cwd: string
  ) {
    super(store);
  }

  override async runWorkflowTurn(
    sessionId: string,
    content: string | null,
    wf: WorkflowRunInfo,
    opts: { attachmentIds?: string[]; systemDirective?: string; systemRecord?: string } = {}
  ): Promise<{ runId: string; result: Promise<WorkflowTurnResult>; message?: any; eventSeq?: number }> {
    if (wf.mode === 'review') return super.runWorkflowTurn(sessionId, content, wf, opts);
    const runId = `suspended-run-${++fakeSeq}`;
    const text = typeof content === 'string' ? content.trim() : '';
    const directive = (opts.systemDirective ?? '').trim();
    const record = (opts.systemRecord ?? '').trim();
    this.coordinatorCalls.push({ content, directive, record, wf });
    const message = text
      ? this.store.addMessage(sessionId, { role: 'user', content: text })
      : record
        ? this.store.addMessage(sessionId, { role: 'system', content: record })
        : undefined;
    if (this.coordinatorCalls.length === 1) {
      const ctx: WorkflowHookContext = { taskId: wf.taskId, runId, agentId: COORDINATOR_AGENT_ID, stageId: wf.stageId, stepId: wf.stepId };
      for (let i = 1; i <= MAX_VERIFICATION_ROUNDS; i += 1) {
        writeFile(this.cwd, `src/change-${i}.ts`, `export const v = ${i};\n`);
        const res = await this.workflowHooks!.completeTask!(ctx, { summary: `第 ${i} 次提交` });
        if (res.success) throw new Error('预期验证门禁拒绝完成');
      }
      const result = new Promise<WorkflowTurnResult>((resolve) => {
        this.hanging = resolve;
      });
      return { runId, result, message, eventSeq: 0 };
    }
    return { runId, result: Promise.resolve({ status: 'completed' } as WorkflowTurnResult), message, eventSeq: 0 };
  }

  isHanging(): boolean {
    return this.hanging !== null;
  }

  cancelPendingQuestionsForSession(sessionId: string, reason?: string): number {
    this.cancelQuestionCalls.push({ sessionId, reason });
    if (this.hanging) {
      const resolve = this.hanging;
      this.hanging = null;
      resolve({ status: 'stopped' });
    }
    return 1;
  }
}

async function driveToCap(cwd: string, taskId: string, runner: DecisionRunner): Promise<void> {
  const h = runner.workflowHooks!;
  for (let i = 1; i <= MAX_VERIFICATION_ROUNDS; i += 1) {
    writeFile(cwd, `src/change-${i}.ts`, `export const v = ${i};\n`);
    const res = await h.completeTask!(hookCtx(taskId), { summary: `第 ${i} 次提交` });
    expect(res.success).toBe(false);
  }
}

describe('验证连续 3 轮未通过后的用户决策', () => {
  test('决策态才暴露 verificationDecision；autoReworkCount 返回真实值；pauseReason 指向任务页三选一', async () => {
    const { store, cwd } = setup('decision-view');
    const taskId = 'task-decision-view';
    createTask(store, taskId, cwd);
    const runner = new DecisionRunner(store);
    const orch = new WorkflowOrchestrator(store, runner);
    const h = runner.workflowHooks!;

    writeFile(cwd, 'src/one.ts', 'export const one = 1;\n');
    expect((await h.completeTask!(hookCtx(taskId), { summary: '第 1 次提交' })).success).toBe(false);
    const wf1 = orch.getWorkflow(taskId);
    expect(wf1.autoReworkCount).toBe(1);
    expect(wf1.verificationDecision).toBeNull();

    writeFile(cwd, 'src/two.ts', 'export const two = 2;\n');
    expect((await h.completeTask!(hookCtx(taskId), { summary: '第 2 次提交' })).success).toBe(false);
    const wf2 = orch.getWorkflow(taskId);
    expect(wf2.autoReworkCount).toBe(2);
    expect(wf2.verificationDecision).toBeNull();

    writeFile(cwd, 'src/three.ts', 'export const three = 3;\n');
    expect((await h.completeTask!(hookCtx(taskId), { summary: '第 3 次提交' })).success).toBe(false);
    const wf3 = orch.getWorkflow(taskId);
    expect(wf3.autoReworkCount).toBe(3);
    expect(wf3.plan?.status).toBe('paused');
    expect(wf3.plan?.pauseKind).toBe('review_failed');
    expect(wf3.verificationDecision).toEqual({
      rounds: MAX_VERIFICATION_ROUNDS,
      max: MAX_VERIFICATION_ROUNDS,
      unresolvedCount: 1,
      summary: '发现 1 个未解决的重要问题。',
    });
    expect(wf3.pauseReason).toContain('任务页');
    expect(wf3.pauseReason).toContain('继续修复');
    expect(wf3.pauseReason).toContain('打回重做');
    expect(wf3.pauseReason).toContain('验收当前交付');
    expect(wf3.pauseReason).not.toContain('点击「继续」');
  });

  test('继续修复：复位轮次与暂停态、记录用户决策事件，并把未解决 findings 交给总控逐条修复', async () => {
    const { store, cwd } = setup('decision-continue');
    const taskId = 'task-decision-continue';
    createTask(store, taskId, cwd);
    const runner = new DecisionRunner(store);
    const orch = new WorkflowOrchestrator(store, runner);
    await driveToCap(cwd, taskId, runner);
    expect(runner.coordinatorCalls).toHaveLength(0);

    const wf = await orch.continueAfterVerificationCap(taskId);
    expect(wf.plan?.status).toBe('executing');
    expect(wf.plan?.pauseKind).toBeNull();
    expect(wf.plan?.pauseReason).toBeNull();
    expect(wf.plan?.error).toBeNull();
    expect(wf.autoReworkCount).toBe(0);
    expect(wf.verificationDecision).toBeNull();
    expect(store.getSessionRow(taskId)?.taskStatus).toBe('in_progress');

    expect(runner.coordinatorCalls).toHaveLength(1);
    // 纯系统触发：不写任何消息（任务对话里没有 role:'system'），findings 只走 systemDirective
    const call0 = runner.coordinatorCalls[0];
    expect(call0.content).toBeNull();
    expect(call0.directive).toContain('继续完成修复');
    expect(call0.directive).toContain('src/a.ts:12 — 缺少边界检查');
    expect(call0.directive).not.toContain('【继续修复】');
    expect(call0.directive).not.toContain('打回重做');
    expect(call0.record).toBe('');
    expect(store.listMessages(taskId).filter((m) => m.role === 'user')).toHaveLength(0);
    expect(store.listMessages(taskId).filter((m) => m.role === 'system')).toHaveLength(0);

    const decisionEvent = store.listTaskEvents(taskId).find((e) => e.payload?.kind === 'verification_decision');
    expect(decisionEvent?.type).toBe('resumed');
    expect(decisionEvent?.actorKind).toBe('user');
    expect(decisionEvent?.payload).toMatchObject({ decision: 'continue', rounds: 3, unresolvedImportant: 1 });
    await waitUntil(() => !orch.getWorkflow(taskId).running, '继续修复后总控回合结束');
  });

  test('打回重做：同样复位并记打回事件；有 reason 时用户原话逐字落 user 消息、无 reason 用默认系统指令', async () => {
    const { store, cwd } = setup('decision-rework');
    const taskId = 'task-decision-rework';
    createTask(store, taskId, cwd);
    const runner = new DecisionRunner(store);
    const orch = new WorkflowOrchestrator(store, runner);
    await driveToCap(cwd, taskId, runner);

    const wf = await orch.reworkAfterVerificationCap(taskId, '请先补齐错误处理与文档');
    expect(wf.plan?.status).toBe('executing');
    expect(wf.plan?.pauseKind).toBeNull();
    expect(wf.plan?.error).toBeNull();
    expect(wf.autoReworkCount).toBe(0);
    expect(wf.verificationDecision).toBeNull();
    const reworkCall = runner.coordinatorCalls[0];
    // 有用户原话：原文逐个字符落 role:'user'，系统说明与 findings 走 systemDirective
    expect(reworkCall.content).toBe('请先补齐错误处理与文档');
    expect(reworkCall.directive).toContain('打回重做');
    expect(reworkCall.directive).toContain('src/a.ts:12 — 缺少边界检查');
    expect(reworkCall.directive).not.toContain('请先补齐错误处理与文档');
    const reworkUserMsg = store.listMessages(taskId).find((m) => m.role === 'user');
    expect(reworkUserMsg?.content).toBe('请先补齐错误处理与文档');
    const ev = store.listTaskEvents(taskId).find((e) => e.payload?.kind === 'verification_decision');
    expect(ev?.type).toBe('rework_requested');
    expect(ev?.actorKind).toBe('user');
    expect(ev?.payload).toMatchObject({ decision: 'rework', rounds: 3, unresolvedImportant: 1 });
    await waitUntil(() => !orch.getWorkflow(taskId).running, '打回重做后总控回合结束');

    // reason 为空：使用默认打回文案
    const second = setup('decision-rework-default');
    const taskId2 = 'task-decision-rework-default';
    createTask(second.store, taskId2, second.cwd);
    const runner2 = new DecisionRunner(second.store);
    const orch2 = new WorkflowOrchestrator(second.store, runner2);
    await driveToCap(second.cwd, taskId2, runner2);
    const wf2 = await orch2.reworkAfterVerificationCap(taskId2);
    expect(wf2.autoReworkCount).toBe(0);
    // 无 reason：纯系统触发（不写任何消息），默认文案在 systemDirective 中
    expect(runner2.coordinatorCalls[0].content).toBeNull();
    expect(runner2.coordinatorCalls[0].directive).toContain('打回重做');
    expect(runner2.coordinatorCalls[0].directive).toContain('当前交付未通过只读验证');
    expect(runner2.coordinatorCalls[0].record).toBe('');
    expect(second.store.listMessages(taskId2).filter((m) => m.role === 'user')).toHaveLength(0);
    expect(second.store.listMessages(taskId2).filter((m) => m.role === 'system')).toHaveLength(0);
    await waitUntil(() => !orch2.getWorkflow(taskId2).running, '打回重做（默认文案）后总控回合结束');
  });

  test('未处于决策态时三个动作都抛 BadRequestError，不改变计划也不启动总控', async () => {
    const { store, cwd } = setup('decision-invalid');
    const taskId = 'task-decision-invalid';
    createTask(store, taskId, cwd);
    const runner = new DecisionRunner(store);
    const orch = new WorkflowOrchestrator(store, runner);
    const h = runner.workflowHooks!;

    writeFile(cwd, 'src/one.ts', 'export const one = 1;\n');
    expect((await h.completeTask!(hookCtx(taskId), { summary: '第 1 次提交' })).success).toBe(false);
    await expect(orch.continueAfterVerificationCap(taskId)).rejects.toThrow(/不在「只读验证连续未通过/);
    await expect(orch.reworkAfterVerificationCap(taskId)).rejects.toThrow(/不在「只读验证连续未通过/);
    await expect(orch.acceptCurrentDelivery(taskId)).rejects.toThrow(/不在「只读验证连续未通过/);
    expect(store.getTaskPlan(taskId)?.autoReworkCount).toBe(1);
    expect(store.getTaskPlan(taskId)?.pauseKind).toBeNull();
    expect(runner.coordinatorCalls).toHaveLength(0);
  });

  test('验收当前交付（豁免门禁）：不跑验证不改代码，写未通过验证的完成汇报与审计事件，随后 accept() 正常', async () => {
    const { store, cwd } = setup('decision-accept');
    const taskId = 'task-decision-accept';
    createTask(store, taskId, cwd);
    const runner = new DecisionRunner(store);
    const orch = new WorkflowOrchestrator(store, runner);
    await driveToCap(cwd, taskId, runner);
    const reviewsBefore = runner.reviewCalls;
    const filesBefore = fs.readdirSync(path.join(cwd, 'src')).sort();

    const wf = await orch.acceptCurrentDelivery(taskId);
    expect(runner.reviewCalls).toBe(reviewsBefore);
    expect(fs.readdirSync(path.join(cwd, 'src')).sort()).toEqual(filesBefore);
    expect(wf.phase).toBe('awaiting_acceptance');
    expect(wf.plan?.status).toBe('completed');
    expect(wf.plan?.pauseKind).toBeNull();
    expect(wf.plan?.pauseReason).toBeNull();
    expect(wf.plan?.error).toBeNull();
    expect(wf.plan?.degraded).toBe(true);
    expect(wf.autoReworkCount).toBe(0);
    expect(wf.verificationDecision).toBeNull();
    expect(store.getSessionRow(taskId)?.taskStatus).toBe('done');

    const reports = store.listReports(taskId).filter((r) => r.title === COMPLETION_REPORT_TITLE);
    expect(reports).toHaveLength(1);
    const report = reports[0];
    expect(report.summary).toContain('只读验证连续 3 轮未通过');
    expect(report.summary).toContain('1 项未解决');
    expect(report.summary).toContain('本次交付未通过只读验证');
    expect(report.summary).not.toContain('已通过只读验证');
    expect(report.body).toContain('本次交付未通过只读验证');
    expect(report.body).toContain('发现 1 个未解决的重要问题。');
    expect(report.body).toContain('src/a.ts:12');
    expect(report.body).not.toContain('已通过只读验证');

    const events = store.listTaskEvents(taskId);
    const completedEvent = events.find((e) => e.payload?.kind === 'task_completed');
    expect(completedEvent?.payload).toMatchObject({
      kind: 'task_completed',
      reportId: report.id,
      verificationOverride: true,
    });
    const overrideEvent = events.find((e) => e.payload?.kind === 'verification_override');
    expect(overrideEvent?.title).toBe('你决定验收当前交付（豁免验证门禁）');
    expect(overrideEvent?.actorKind).toBe('user');
    expect(overrideEvent?.payload).toMatchObject({ kind: 'verification_override', rounds: 3, unresolvedImportant: 1 });

    // 已由用户豁免进入 completed 后模型再调 complete_task：门禁前早退 success:true，不重复发完成通知
    const again = await runner.workflowHooks!.completeTask!(hookCtx(taskId), { summary: '再提交一次' });
    expect(again.success).toBe(true);
    expect(again.result).toContain('用户已在任务页决定验收当前交付');
    expect(again.result).not.toContain('系统已向用户收件箱发送');
    expect(store.listReports(taskId).filter((r) => r.title === COMPLETION_REPORT_TITLE)).toHaveLength(1);
    expect(runner.reviewCalls).toBe(reviewsBefore);

    // accept() 后阶段直接为 done（已完成）；验收只标记状态，不执行任何 git 写入、不写 task_deliveries
    const accepted = orch.accept(taskId);
    expect(accepted.plan?.acceptedAt).toBeGreaterThan(0);
    expect(accepted.phase).toBe('done');
    expect(store.listTaskEvents(taskId).filter((e) => e.type === 'accepted')).toHaveLength(1);
    await orch.delivery.waitForIdle(taskId);
    expect(orch.getWorkflow(taskId).phase).toBe('done');
    expect(store.getTaskDelivery(taskId)).toBeNull();
  });

  test('总控挂起在 ask_user（busy）时决策不抛 ConflictError：停止运行、取消 pending 问题，等 busy 释放后再推进', async () => {
    const { store, cwd } = setup('decision-busy');
    const taskId = 'task-decision-busy';
    createTask(store, taskId, cwd);
    const runner = new SuspendedRunner(store, cwd);
    const orch = new WorkflowOrchestrator(store, runner);
    orch.start(taskId);
    await waitUntil(() => runner.isHanging(), '总控首回合验证连续 3 轮未通过并挂起在 ask_user');

    const paused = orch.getWorkflow(taskId);
    expect(paused.running).toBe(true);
    expect(paused.plan?.status).toBe('paused');
    expect(paused.plan?.pauseKind).toBe('review_failed');
    expect(paused.autoReworkCount).toBe(MAX_VERIFICATION_ROUNDS);
    expect(paused.verificationDecision).not.toBeNull();

    const wf = await orch.continueAfterVerificationCap(taskId);
    expect(runner.stopped).toContain(taskId);
    expect(runner.cancelQuestionCalls).toHaveLength(1);
    expect(runner.cancelQuestionCalls[0].sessionId).toBe(taskId);
    expect(wf.plan?.status).toBe('executing');
    expect(wf.plan?.pauseKind).toBeNull();
    expect(wf.autoReworkCount).toBe(0);
    expect(runner.coordinatorCalls).toHaveLength(2);
    expect(runner.coordinatorCalls[1].directive).toContain('继续完成修复');
    await waitUntil(() => !orch.getWorkflow(taskId).running, '决策后总控回合结束');
  });

  test('总控挂起时验收当前交付：取消 pending 问题、不跑验证不改代码，进入待验收并可正常 accept()', async () => {
    const { store, cwd } = setup('decision-busy-accept');
    const taskId = 'task-decision-busy-accept';
    createTask(store, taskId, cwd);
    const runner = new SuspendedRunner(store, cwd);
    const orch = new WorkflowOrchestrator(store, runner);
    orch.start(taskId);
    await waitUntil(() => runner.isHanging(), '总控首回合验证连续 3 轮未通过并挂起在 ask_user');
    const reviewsBefore = runner.reviewCalls;
    const filesBefore = fs.readdirSync(path.join(cwd, 'src')).sort();

    const wf = await orch.acceptCurrentDelivery(taskId);
    expect(runner.cancelQuestionCalls).toHaveLength(1);
    expect(runner.cancelQuestionCalls[0].sessionId).toBe(taskId);
    expect(runner.reviewCalls).toBe(reviewsBefore);
    expect(fs.readdirSync(path.join(cwd, 'src')).sort()).toEqual(filesBefore);
    expect(runner.coordinatorCalls).toHaveLength(1);
    expect(wf.phase).toBe('awaiting_acceptance');
    expect(wf.plan?.status).toBe('completed');
    expect(wf.plan?.degraded).toBe(true);
    expect(wf.autoReworkCount).toBe(0);
    expect(wf.verificationDecision).toBeNull();
    await waitUntil(() => !orch.getWorkflow(taskId).running, '验收当前交付后 busy 释放');

    const report = store.listReports(taskId).find((r) => r.title === COMPLETION_REPORT_TITLE);
    expect(report).toBeTruthy();
    expect(report!.summary).toContain('本次交付未通过只读验证');
    const accepted = orch.accept(taskId);
    expect(accepted.plan?.acceptedAt).toBeGreaterThan(0);
    expect(accepted.phase).toBe('done');
    await orch.delivery.waitForIdle(taskId);
    expect(orch.getWorkflow(taskId).phase).toBe('done');
    expect(store.getTaskDelivery(taskId)).toBeNull();
  });
});
