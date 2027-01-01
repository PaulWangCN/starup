/**
 * 任务页「确认完成」（强制收口）回归：
 * - forceComplete 无条件把任务置为已完成：执行中 / 暂停 / review_failed / 待验收 / 已取消 / 还没有 plan 行；
 * - 幂等：重复调用不重复写事件、不报错；
 * - 迟到回写防护：在途总控回合结束回调、只读验证回合落库、子代理结束回调都不会把已完成任务改回非完成态；
 * - HTTP：POST /api/tasks/:id/force-complete 返回 workflow，随后 GET 仍能读到已完成阶段。
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { WebStore } from '../store';
import { ensureDefaultBoard } from '../boards';
import { WorkflowOrchestrator, type WorkflowRunnerLike } from '../orchestrator';
import { startWebServer, type RunningWebServer } from '../server';
import type { WorkflowHookContext, WorkflowHooks, WorkflowRunInfo, WorkflowTurnResult } from '../runner';
import type { SessionRow, TaskPlan, UiMessage, WorkflowWorker } from '../types';
import { COORDINATOR_AGENT_ID } from '../roles';
import { MAX_VERIFICATION_ROUNDS } from '../verificationRecord';

jest.setTimeout(60000);

let tmpDir = '';
let store: WebStore;
let seq = 0;

function createTaskRow(id: string, title: string, taskStatus: string | null): SessionRow {
  const at = Date.now();
  return {
    id,
    kind: 'task',
    title,
    description: '',
    workspaceId: 'ws-test',
    workspacePath: tmpDir,
    agentId: 'builtin-assistant',
    agentName: '总控助手',
    agentIcon: 'assistant',
    agentColor: '#2c5f63',
    cwd: tmpDir,
    isolation: false,
    gitMode: 'direct',
    branch: null,
    baseBranch: null,
    worktreeId: null,
    modelConfigId: null,
    modelId: null,
    taskStatus,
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
    createdAt: at,
    updatedAt: at,
    lastMessageAt: at,
  };
}

function createTask(id: string, title: string, taskStatus = 'in_progress'): SessionRow {
  const row = createTaskRow(id, title, taskStatus);
  store.createTask(row, row.createdAt);
  return row;
}

function setPlan(taskId: string, patch: Partial<TaskPlan>): void {
  const at = Date.now();
  store.upsertTaskPlan({
    taskId,
    summary: '',
    status: 'executing',
    pauseReason: null,
    pauseKind: null,
    error: null,
    runCount: 0,
    version: 1,
    approvedAt: at,
    acceptedAt: null,
    reworkCount: 0,
    autoReworkCount: 0,
    feedback: null,
    degraded: false,
    schedulingVersion: 0,
    createdAt: at,
    updatedAt: at,
    ...patch,
  });
}

function stepSession(taskRow: SessionRow, id: string, title: string): SessionRow {
  const at = Date.now();
  const row: SessionRow = {
    ...taskRow,
    id,
    kind: 'step',
    title,
    description: '',
    planStepId: null,
    taskStatus: null,
    boardId: null,
    parentTaskId: taskRow.id,
    createdAt: at,
    updatedAt: at,
    lastMessageAt: at,
  };
  store.insertSession(row);
  return row;
}

function insertWorker(id: string, taskId: string, patch: Partial<WorkflowWorker> = {}): void {
  const at = Date.now();
  store.insertWorker({
    id,
    taskId,
    name: `子代理 ${id}`,
    role: '实现',
    status: 'running',
    sessionId: null,
    cwd: tmpDir,
    branch: null,
    worktreePath: null,
    report: null,
    error: null,
    createdAt: at,
    updatedAt: at,
    mergedAt: null,
    ...patch,
  });
}

/** 伪 Runner：回合可被挂起（模拟在途运行），由测试手动放行；记录 stopSession 调用。 */
class HeldRunner implements WorkflowRunnerLike {
  workflowHooks: WorkflowHooks | null = null;
  onTaskRunSettled?: (taskId: string, result?: WorkflowTurnResult) => void;
  runs: Array<{ sessionId: string; mode: string; content: string | null; directive: string }> = [];
  stopped: string[] = [];
  private held: Array<{ sessionId: string; mode: string; stepId: string | null; resolve: (r: WorkflowTurnResult) => void }> = [];

  async createWorkflowSession(taskRow: SessionRow, opts: { title?: unknown }): Promise<SessionRow> {
    return stepSession(taskRow, `fake-session-${++seq}`, typeof opts?.title === 'string' ? opts.title : '子会话');
  }

  async runWorkflowTurn(
    sessionId: string,
    content: string | null,
    wf: WorkflowRunInfo,
    opts: { systemDirective?: string; systemRecord?: string } = {}
  ): Promise<{ runId: string; result: Promise<WorkflowTurnResult>; message?: UiMessage; eventSeq: number }> {
    const mode = wf?.mode ?? 'coordinator';
    const text = typeof content === 'string' ? content.trim() : '';
    const record = (opts.systemRecord ?? '').trim();
    this.runs.push({ sessionId, mode, content, directive: (opts.systemDirective ?? '').trim() });
    let resolve: (r: WorkflowTurnResult) => void = () => undefined;
    const result = new Promise<WorkflowTurnResult>((r) => {
      resolve = r;
    });
    this.held.push({ sessionId, mode, stepId: wf?.stepId ?? null, resolve });
    const message = text
      ? store.addMessage(sessionId, { role: 'user', content: text })
      : record
        ? store.addMessage(sessionId, { role: 'system', content: record })
        : undefined;
    return { runId: `held-run-${++seq}`, result, message, eventSeq: 0 };
  }

  /** 放行第 index 个被挂起的回合（默认第一个匹配 mode 的回合）。 */
  release(mode: string, result: WorkflowTurnResult = { status: 'completed' }): { sessionId: string; stepId: string | null } {
    const idx = this.held.findIndex((h) => h.mode === mode);
    if (idx < 0) throw new Error(`没有被挂起的 ${mode} 回合`);
    const [h] = this.held.splice(idx, 1);
    h.resolve(result);
    return { sessionId: h.sessionId, stepId: h.stepId };
  }

  pending(mode: string): number {
    return this.held.filter((h) => h.mode === mode).length;
  }

  /** 查看某个 mode 最早一个挂起回合的会话 id / stepId（不放行）。 */
  peek(mode: string): { sessionId: string; stepId: string | null } | null {
    const h = this.held.find((x) => x.mode === mode);
    return h ? { sessionId: h.sessionId, stepId: h.stepId } : null;
  }

  stopSession(sessionId: string): { ok: true; stopping: boolean } {
    this.stopped.push(sessionId);
    return { ok: true, stopping: true };
  }

  notify(): void {
    /* noop */
  }
}

function setupOrch(): { runner: HeldRunner; orch: WorkflowOrchestrator } {
  const runner = new HeldRunner();
  const orch = new WorkflowOrchestrator(store, runner);
  return { runner, orch };
}

async function waitFor(predicate: () => boolean, label = '条件', timeoutMs = 20000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`等待超时：${label}`);
}

async function settleTicks(ticks = 8): Promise<void> {
  for (let i = 0; i < ticks; i += 1) await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setTimeout(resolve, 0));
  for (let i = 0; i < ticks; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

function forceEvents(taskId: string) {
  return store.listTaskEvents(taskId).filter((e) => e.payload?.kind === 'force_complete');
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(process.env.STARUP_TEST_TMP || os.tmpdir(), 'starup-force-complete-'));
  store = new WebStore(path.join(tmpDir, 'data'));
  ensureDefaultBoard(store);
});

afterEach(() => {
  try {
    store.close();
  } catch {
    /* ignore */
  }
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  } catch {
    /* ignore */
  }
});

describe('forceComplete：任意状态都能无条件收口', () => {
  test('执行中（总控回合在途）：停会话、置为已完成并移到 done 阶段；迟到回合回调不回退状态', async () => {
    createTask('t-running', '执行中任务');
    setPlan('t-running', { status: 'executing' });
    const { runner, orch } = setupOrch();
    orch.start('t-running');
    await waitFor(() => runner.runs.length === 1, '总控回合已启动');
    expect(orch.getWorkflow('t-running').running).toBe(true);

    const wf = orch.forceComplete('t-running');

    expect(wf.plan?.status).toBe('completed');
    expect(typeof wf.acceptedAt).toBe('number');
    expect(wf.plan?.pauseKind).toBeNull();
    expect(wf.plan?.pauseReason).toBeNull();
    expect(wf.plan?.error).toBeNull();
    expect(wf.phase).toBe('done');
    expect(wf.currentStage?.kind).toBe('done');
    expect(store.getSessionRow('t-running')?.taskStatus).toBe('done');
    expect(runner.stopped).toContain('t-running');
    // 强制收口不执行任何 git 交付动作
    expect(store.getTaskDelivery('t-running')).toBeNull();
    const acceptedAt = store.getTaskPlan('t-running')!.acceptedAt;
    const ev = forceEvents('t-running');
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({
      type: 'accepted',
      phase: 'accept',
      actorKind: 'user',
      actorName: '你',
      title: '已确认完成（强制收口）',
      status: 'done',
    });
    expect(ev[0].detail).toContain('强制');

    // 迟到回写：总控回合结束回调 + 自动续推 / 等你回复路径都不得把任务改回非完成态
    store.addMessage('t-running', { role: 'assistant', content: '尚未完成，下一轮我会继续处理。' });
    runner.onTaskRunSettled!('t-running', { status: 'completed' });
    runner.release('coordinator', { status: 'stopped' });
    await waitFor(() => !orch.getWorkflow('t-running').running, '在途回合结束、busy 释放');
    await settleTicks();

    const plan = store.getTaskPlan('t-running')!;
    expect(plan.status).toBe('completed');
    expect(plan.acceptedAt).toBe(acceptedAt);
    expect(plan.pauseKind).toBeNull();
    expect(store.getSessionRow('t-running')?.taskStatus).toBe('done');
    expect(runner.runs).toHaveLength(1);
    expect(store.listTaskEvents('t-running').some((e) => e.payload?.kind === 'yield_auto_continue')).toBe(false);
    expect(store.listTaskEvents('t-running').some((e) => e.title === '总控在等你回复')).toBe(false);
    expect(forceEvents('t-running')).toHaveLength(1);
  });

  test('暂停（manual）：直接收口为已完成', () => {
    createTask('t-paused', '暂停任务');
    setPlan('t-paused', { status: 'executing' });
    const { orch } = setupOrch();
    orch.pause('t-paused', '先停一下');
    expect(store.getTaskPlan('t-paused')!.status).toBe('paused');

    const wf = orch.forceComplete('t-paused');
    expect(wf.plan?.status).toBe('completed');
    expect(wf.plan?.pauseKind).toBeNull();
    expect(wf.acceptedAt).not.toBeNull();
    expect(wf.currentStage?.kind).toBe('done');
  });

  test('验证连续未通过（review_failed 决策态）：收口后不再显示决策、轮次归零', () => {
    createTask('t-review-failed', '验证未通过任务');
    setPlan('t-review-failed', {
      status: 'paused',
      pauseKind: 'review_failed',
      pauseReason: '只读验证连续 3 轮未通过',
      error: 'src/a.ts:12 缺少边界检查',
      autoReworkCount: MAX_VERIFICATION_ROUNDS,
    });
    const { orch } = setupOrch();
    expect(orch.getWorkflow('t-review-failed').verificationDecision).not.toBeNull();

    const wf = orch.forceComplete('t-review-failed');
    expect(wf.plan?.status).toBe('completed');
    expect(wf.plan?.pauseKind).toBeNull();
    expect(wf.plan?.pauseReason).toBeNull();
    expect(wf.plan?.error).toBeNull();
    expect(wf.autoReworkCount).toBe(0);
    expect(wf.verificationDecision).toBeNull();
    expect(wf.currentStage?.kind).toBe('done');
  });

  test('待验收（completed 未验收、阶段已在 done）：补写 acceptedAt 并标记汇报已读', () => {
    createTask('t-awaiting', '待验收任务', 'done');
    setPlan('t-awaiting', { status: 'completed', degraded: true, summary: '总控总结' });
    const at = Date.now();
    store.insertReport({
      id: 'rep-awaiting',
      taskId: 't-awaiting',
      title: '任务完成，等你验收',
      summary: '等待你验收',
      body: null,
      createdAt: at,
      readAt: null,
    });
    const { orch } = setupOrch();

    const wf = orch.forceComplete('t-awaiting');
    expect(wf.plan?.status).toBe('completed');
    expect(wf.plan?.degraded).toBe(false);
    expect(typeof wf.acceptedAt).toBe('number');
    expect(wf.currentStage?.kind).toBe('done');
    expect(wf.phase).toBe('done');
    expect(store.listReports('t-awaiting').every((r) => r.readAt != null)).toBe(true);
    expect(forceEvents('t-awaiting')).toHaveLength(1);
  });

  test('已取消（cancelled 阶段 + cancelled 计划）：同样可以确认完成', () => {
    createTask('t-cancelled', '已取消任务', 'cancelled');
    setPlan('t-cancelled', { status: 'cancelled' });
    const { orch } = setupOrch();

    const wf = orch.forceComplete('t-cancelled');
    expect(wf.plan?.status).toBe('completed');
    expect(typeof wf.acceptedAt).toBe('number');
    expect(wf.currentStage?.kind).toBe('done');
    expect(store.getSessionRow('t-cancelled')?.taskStatus).toBe('done');
  });

  test('还没有 plan 行：按 ensurePlan 语义补建计划并直接置为已完成', () => {
    createTask('t-no-plan', '无计划任务');
    expect(store.getTaskPlan('t-no-plan')).toBeNull();
    const { orch } = setupOrch();

    const wf = orch.forceComplete('t-no-plan');
    const plan = store.getTaskPlan('t-no-plan');
    expect(plan).not.toBeNull();
    expect(plan!.status).toBe('completed');
    expect(typeof plan!.acceptedAt).toBe('number');
    expect(wf.currentStage?.kind).toBe('done');
  });

  test('幂等：已完成的任务再次确认完成不重复写事件、不改 acceptedAt', () => {
    createTask('t-idempotent', '幂等任务');
    setPlan('t-idempotent', { status: 'completed', acceptedAt: 1700000000000 });
    store.updateTask('t-idempotent', { status: 'done' });
    const { orch } = setupOrch();
    const before = store.listTaskEvents('t-idempotent').length;

    const wf = orch.forceComplete('t-idempotent');
    expect(wf.plan?.status).toBe('completed');
    expect(wf.plan?.acceptedAt).toBe(1700000000000);
    expect(store.listTaskEvents('t-idempotent').length).toBe(before);
    expect(forceEvents('t-idempotent')).toHaveLength(0);

    // 再次调用：正常验收过的（accept() 写的 acceptedAt）也按幂等处理
    createTask('t-accepted', '已验收任务', 'done');
    setPlan('t-accepted', { status: 'completed', acceptedAt: 1700000001234 });
    const wf2 = orch.forceComplete('t-accepted');
    expect(wf2.plan?.acceptedAt).toBe(1700000001234);
    expect(forceEvents('t-accepted')).toHaveLength(0);
  });

  test('任务不存在 / 非看板任务：沿用 requireTask 语义抛 404', () => {
    const { orch } = setupOrch();
    expect(() => orch.forceComplete('nope')).toThrow(/任务不存在/);
    const chat = createTaskRow('chat-1', '普通对话', null);
    store.insertSession({ ...chat, kind: 'chat', boardId: null });
    expect(() => orch.forceComplete('chat-1')).toThrow(/任务不存在/);
  });
});

function hookCtx(taskId: string, stepId: string | null = null): WorkflowHookContext {
  return { taskId, runId: `run-${taskId}`, agentId: COORDINATOR_AGENT_ID, stageId: 'in_progress', stepId };
}

describe('forceComplete 之后的迟到回写（只读验证 / 子代理 / 完成通知）', () => {
  test('在途只读验证迟到提交「未通过」：不累加轮次、不把任务写回 review_failed 暂停态', async () => {
    createTask('t-verify', '验证中的任务');
    setPlan('t-verify', { status: 'executing', autoReworkCount: MAX_VERIFICATION_ROUNDS - 1 });
    const { runner, orch } = setupOrch();
    fs.writeFileSync(path.join(tmpDir, 'change.ts'), 'export const v = 1;\n');

    const completing = runner.workflowHooks!.completeTask!(hookCtx('t-verify'), { summary: '完成改动' });
    await waitFor(() => runner.pending('review') === 1, '只读验证回合已启动');
    expect(orch.getWorkflow('t-verify').running).toBe(true);

    const wf = orch.forceComplete('t-verify');
    expect(wf.plan?.status).toBe('completed');
    // 在途的只读验证子代理会话已被要求停止（它自己的收尾会把运行记录 mark 为结束）
    const reviewer = runner.peek('review')!;
    expect(runner.stopped).toContain(reviewer.sessionId);

    // 验证子代理迟到提交「未通过」结论并结束回合
    const recorded = await runner.workflowHooks!.recordVerification!(
      hookCtx('t-verify', reviewer.stepId),
      {
        passed: false,
        summary: '发现 1 个未解决的重要问题。',
        findings: [
          { severity: 'important', file: 'src/a.ts', line: 12, title: '缺少边界检查', evidence: 'diff: 未处理 x === 0' },
        ],
        commands: [{ command: 'npm test', exitCode: 1, evidence: '1 failing' }],
      }
    );
    expect(recorded.success).toBe(true);
    runner.release('review');
    const res = await completing;
    expect(res.success).toBe(false);

    const plan = store.getTaskPlan('t-verify')!;
    expect(plan.status).toBe('completed');
    expect(plan.pauseKind).toBeNull();
    expect(plan.pauseReason).toBeNull();
    expect(plan.error).toBeNull();
    expect(plan.autoReworkCount).toBe(0);
    expect(plan.acceptedAt).not.toBeNull();
    expect(store.getSessionRow('t-verify')?.taskStatus).toBe('done');
    expect(store.listTaskEvents('t-verify').some((e) => e.title === '验证连续未通过，已暂停等待你决策')).toBe(false);
    await waitFor(() => !orch.getWorkflow('t-verify').running, '验证回合收尾');
  });

  test('在途只读验证迟到通过：不再补写完成状态、不重复发完成通知', async () => {
    createTask('t-verify-pass', '验证通过迟到');
    setPlan('t-verify-pass', { status: 'executing' });
    const { runner, orch } = setupOrch();
    fs.writeFileSync(path.join(tmpDir, 'change2.ts'), 'export const v = 2;\n');

    const completing = runner.workflowHooks!.completeTask!(hookCtx('t-verify-pass'), { summary: '完成改动' });
    await waitFor(() => runner.pending('review') === 1, '只读验证回合已启动');
    orch.forceComplete('t-verify-pass');
    const acceptedAt = store.getTaskPlan('t-verify-pass')!.acceptedAt;

    const reviewer = runner.peek('review')!;
    await runner.workflowHooks!.recordVerification!(hookCtx('t-verify-pass', reviewer.stepId), {
      passed: true,
      summary: '只读验证通过：改动与任务目标一致。',
      findings: [],
      commands: [{ command: 'npm test', exitCode: 0, evidence: 'all tests passed' }],
    });
    runner.release('review');
    const res = await completing;
    expect(res.success).toBe(false);
    expect(String(res.error)).toContain('确认完成');

    const plan = store.getTaskPlan('t-verify-pass')!;
    expect(plan.status).toBe('completed');
    expect(plan.acceptedAt).toBe(acceptedAt);
    expect(store.listReports('t-verify-pass')).toHaveLength(0);
    expect(store.listTaskEvents('t-verify-pass').some((e) => e.title === '总控确认任务完成，等待用户验收')).toBe(false);
    expect(forceEvents('t-verify-pass')).toHaveLength(1);
  });

  test('总控 complete_task 在收口后迟到调用：被拒、不改状态、不重复发完成通知', async () => {
    createTask('t-late-complete', '迟到完成');
    setPlan('t-late-complete', { status: 'completed', acceptedAt: null, pauseKind: null });
    const { runner, orch } = setupOrch();
    orch.forceComplete('t-late-complete');
    const acceptedAt = store.getTaskPlan('t-late-complete')!.acceptedAt;

    const res = await runner.workflowHooks!.completeTask!(hookCtx('t-late-complete'), { summary: '迟到的完成调用' });
    expect(res.success).toBe(false);
    expect(store.getTaskPlan('t-late-complete')!.acceptedAt).toBe(acceptedAt);
    expect(store.listReports('t-late-complete')).toHaveLength(0);
    expect(store.listTaskEvents('t-late-complete').some((e) => e.title === '总控确认任务完成，等待用户验收')).toBe(false);
  });

  test('在途子代理：收口时被停止，迟到的完成回调也不把它改回「已汇报」', async () => {
    createTask('t-worker', '子代理任务');
    setPlan('t-worker', { status: 'executing' });
    const { runner, orch } = setupOrch();

    const dispatched = await runner.workflowHooks!.dispatchWorker!(hookCtx('t-worker'), {
      task: '实现一个小功能',
      name: '实现子代理',
    });
    expect(dispatched.success).toBe(true);
    await waitFor(() => runner.pending('worker') === 1, '子代理回合已启动');
    const workers = store.listWorkers('t-worker');
    expect(workers).toHaveLength(1);
    expect(workers[0].status).toBe('running');

    orch.forceComplete('t-worker');
    expect(store.getWorker(workers[0].id)!.status).toBe('stopped');
    expect(runner.stopped).toContain(workers[0].sessionId as string);

    // 子代理回合迟到结束（completed）：停止标记优先，仍为 stopped、不写汇报、不影响任务状态
    store.addMessage(workers[0].sessionId as string, { role: 'assistant', content: '我已完成全部改动。' });
    runner.release('worker', { status: 'completed' });
    await settleTicks();

    const worker = store.getWorker(workers[0].id)!;
    expect(worker.status).toBe('stopped');
    expect(worker.report).toBeNull();
    const plan = store.getTaskPlan('t-worker')!;
    expect(plan.status).toBe('completed');
    expect(plan.acceptedAt).not.toBeNull();
    expect(plan.pauseKind).toBeNull();
    expect(store.getSessionRow('t-worker')?.taskStatus).toBe('done');
  });
});

describe('HTTP POST /api/tasks/:id/force-complete', () => {
  test('返回 workflow 且随后 GET 仍是已完成阶段；幂等；不存在 / 非任务 404', async () => {
    const srv = await startWebServer({ port: 0, host: '127.0.0.1', dataDir: path.join(tmpDir, 'srv'), apiOnly: true });
    try {
      const st = srv.store;
      const row = createTaskRow('http-force-1', 'HTTP 强制收口任务', 'in_progress');
      st.createTask(row, row.createdAt);
      st.upsertTaskPlan({
        taskId: 'http-force-1',
        summary: '等收口',
        status: 'paused',
        pauseReason: '总控在等你回复',
        pauseKind: 'awaiting_user',
        error: null,
        runCount: 1,
        version: 1,
        approvedAt: row.createdAt,
        acceptedAt: null,
        reworkCount: 0,
        autoReworkCount: 0,
        feedback: null,
        degraded: false,
        schedulingVersion: 0,
        createdAt: row.createdAt,
        updatedAt: row.createdAt,
      });
      const chat = createTaskRow('http-chat-1', '普通对话', null);
      st.insertSession({ ...chat, kind: 'chat', boardId: null });

      const res = await fetch(`${srv.url}/api/tasks/http-force-1/force-complete`, { method: 'POST' });
      expect(res.status).toBe(200);
      const body: any = await res.json();
      expect(body.workflow.plan.status).toBe('completed');
      expect(body.workflow.plan.pauseKind).toBeNull();
      expect(typeof body.workflow.acceptedAt).toBe('number');
      expect(body.workflow.currentStage.kind).toBe('done');
      expect(body.workflow.phase).toBe('done');

      const got = await fetch(`${srv.url}/api/tasks/http-force-1/workflow`);
      expect(got.status).toBe(200);
      const wf: any = ((await got.json()) as any).workflow;
      expect(wf.currentStage.kind).toBe('done');
      expect(wf.plan.status).toBe('completed');
      expect(wf.phase).toBe('done');
      expect(st.getSessionRow('http-force-1')?.taskStatus).toBe('done');

      // 幂等：再点一次仍 200，不重复写事件
      const again = await fetch(`${srv.url}/api/tasks/http-force-1/force-complete`, { method: 'POST' });
      expect(again.status).toBe(200);
      expect(st.listTaskEvents('http-force-1').filter((e) => e.payload?.kind === 'force_complete')).toHaveLength(1);

      const missing = await fetch(`${srv.url}/api/tasks/does-not-exist/force-complete`, { method: 'POST' });
      expect(missing.status).toBe(404);
      const chatRes = await fetch(`${srv.url}/api/tasks/http-chat-1/force-complete`, { method: 'POST' });
      expect(chatRes.status).toBe(404);
    } finally {
      await srv.close();
    }
  });
});
