/**
 * 「总控仅输出未完成信号文本 → 编排器自动续推」回归：
 * - 未完成信号（尚未/还没/未完成/下一轮/下一步/接下来我/稍后我/我这就/待办…）命中且未达上限：
 *   不设置 pauseKind='awaiting_user'，改为在下一宏任务发起新一轮总控（经 systemDirective 下发续推指令，不写 user 消息），
 *   并记录 payload.kind='yield_auto_continue' 的事件（attempt 递增）；
 * - 连续自动续推达到 MAX_YIELD_AUTO_CONTINUES 次后仍 yield → 沿用原逻辑标记 awaiting_user 并记「总控在等你回复」；
 * - 正常纯文本收尾（如「方案如下…请确认是否按此执行。」）不命中信号，直接 awaiting_user；
 * - 附加守卫：像在向用户提问/请求确认（looksLikeAwaitingUserReply）的文本即使命中未完成信号也不续推；
 * - start / resume / retry 等用户主动发起的一轮会清零该任务的自动续推计数；
 * - plan completed / 有 running worker / 有 pending 提问等既有守卫保持不变。
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { WebStore } from '../store';
import { ensureDefaultBoard } from '../boards';
import {
  MAX_YIELD_AUTO_CONTINUES,
  UNFINISHED_YIELD_SIGNAL,
  YIELD_AUTO_CONTINUE_PROMPT,
  WorkflowOrchestrator,
  looksLikeAwaitingUserReply,
  type WorkflowRunnerLike,
} from '../orchestrator';
import type { WorkflowHooks, WorkflowTurnResult } from '../runner';
import type { SessionRow, TaskPlan, UiMessage, WorkflowWorker } from '../types';

let tmpDir = '';
let store: WebStore;

function createTask(id: string, title: string, taskStatus = 'in_progress'): SessionRow {
  const at = Date.now();
  const row: SessionRow = {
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
  store.createTask(row, at);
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

function addAssistant(taskId: string, content: string): void {
  store.addMessage(taskId, { role: 'assistant', content });
}

function insertQuestion(id: string, taskId: string, title: string): void {
  const at = Date.now();
  store.insertQuestion({
    id,
    taskId,
    sessionId: taskId,
    runId: null,
    agentName: '总控',
    title,
    detail: '',
    options: [],
    allowMultiple: false,
    allowFreeText: true,
    status: 'pending',
    selected: [],
    answerText: '',
    createdAt: at,
    answeredAt: null,
  });
}

function insertWorker(id: string, taskId: string, status: WorkflowWorker['status']): void {
  const at = Date.now();
  store.insertWorker({
    id,
    taskId,
    name: `子代理 ${id}`,
    role: '实现',
    status,
    sessionId: null,
    cwd: tmpDir,
    branch: null,
    worktreePath: null,
    report: null,
    error: null,
    createdAt: at,
    updatedAt: at,
    mergedAt: null,
  });
}

/** 模拟真实 Runner：按契约落库（用户原话→user、系统记录→system），再返回可立即 settle 的结果句柄。 */
class StubRunner implements WorkflowRunnerLike {
  workflowHooks: WorkflowHooks | null = null;
  onTaskRunSettled?: (taskId: string, result?: WorkflowTurnResult) => void;
  runs: Array<{ sessionId: string; content: string | null; directive: string; record: string }> = [];

  async createWorkflowSession(): Promise<SessionRow> {
    throw new Error('测试不使用 createWorkflowSession');
  }

  async runWorkflowTurn(
    sessionId: string,
    content: string | null,
    _wf?: unknown,
    opts: { attachmentIds?: string[]; systemDirective?: string; systemRecord?: string } = {}
  ): Promise<{ runId: string; result: Promise<WorkflowTurnResult>; message?: UiMessage; eventSeq: number }> {
    const text = typeof content === 'string' ? content.trim() : '';
    const directive = (opts.systemDirective ?? '').trim();
    const record = (opts.systemRecord ?? '').trim();
    this.runs.push({ sessionId, content, directive, record });
    const message = text
      ? store.addMessage(sessionId, { role: 'user', content: text })
      : record
        ? store.addMessage(sessionId, { role: 'system', content: record })
        : undefined;
    return {
      runId: `stub-run-${this.runs.length}`,
      result: Promise.resolve({ status: 'completed' } as WorkflowTurnResult),
      message,
      eventSeq: 0,
    };
  }

  stopSession(): { ok: true; stopping: boolean } {
    return { ok: true, stopping: false };
  }

  notify(): void {
    /* noop */
  }
}

function setupOrch() {
  const runner = new StubRunner();
  const orch = new WorkflowOrchestrator(store, runner);
  return { runner, orch };
}

/** 轮询等待条件成立（每次让出一个 setImmediate 宏任务）；不依赖固定 sleep 时长。 */
async function waitFor(predicate: () => boolean, label = '条件', maxTicks = 500): Promise<void> {
  for (let i = 0; i < maxTicks; i += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error(`等待超时：${label}`);
}

/** 让出若干宏任务 / 0ms 定时器，用于确认「不应发生」的异步动作确实没有发生。 */
async function settleTicks(ticks = 6): Promise<void> {
  for (let i = 0; i < ticks; i += 1) await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setTimeout(resolve, 0));
  for (let i = 0; i < ticks; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(process.env.STARUP_TEST_TMP || os.tmpdir(), 'starup-yield-auto-'));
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
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
});

describe('未完成信号正则', () => {
  test.each([
    '当前尚未完成迁移，下一轮我会继续处理。',
    '改动还没合并，稍后我会继续。',
    '这个任务未完成，下一步继续。',
    '接下来我会补充单元测试。',
    '我这就开始修改相关文件。',
    '剩余待办：补充回归测试。',
  ])('命中未完成信号：%s', (text) => {
    expect(UNFINISHED_YIELD_SIGNAL.test(text)).toBe(true);
  });

  test.each([
    '方案如下：先改 A 再改 B。请确认是否按此执行。',
    '已全部完成并通过验证，请验收。',
    '修改已完成，所有测试通过。',
  ])('不误命中正常纯文本收尾：%s', (text) => {
    expect(UNFINISHED_YIELD_SIGNAL.test(text)).toBe(false);
  });
});

describe('附加守卫：像在向用户提问/请求确认的文本不自动续推', () => {
  test.each([
    '方案如下：先改 A 再改 B。请确认是否按此执行。',
    '两种实现都可行，你更倾向哪一种？',
    '当前尚未完成，请确认是否按此方案继续。',
    '请提供目标环境的访问地址，我再继续下一轮。',
  ])('looksLikeAwaitingUserReply 命中：%s', (text) => {
    expect(looksLikeAwaitingUserReply(text)).toBe(true);
  });

  test('进度/陈述型文本不像在等用户回复', () => {
    expect(looksLikeAwaitingUserReply('已完成改动并通过类型检查，接下来继续合并子代理成果。')).toBe(false);
    expect(looksLikeAwaitingUserReply('目前尚未完成修改，下一轮我会继续处理。')).toBe(false);
    expect(looksLikeAwaitingUserReply('')).toBe(false);
  });
});

describe('编排器：未完成信号文本触发自动续推', () => {
  test('命中未完成信号：不标记 awaiting_user，续推一轮并记录 yield_auto_continue 事件', async () => {
    createTask('t-yield', '未完成信号');
    setPlan('t-yield', { status: 'executing' });
    addAssistant('t-yield', '目前尚未完成修改，下一轮我会继续处理。');
    const { runner, orch } = setupOrch();

    runner.onTaskRunSettled!('t-yield', { status: 'completed' });
    // 触发时不直接写 awaiting_user，且不在 settle 回调内同步重入新回合
    expect(store.getTaskPlan('t-yield')!.pauseKind).toBeNull();
    const events0 = store.listTaskEvents('t-yield').filter((e) => e.payload?.kind === 'yield_auto_continue');
    expect(events0).toHaveLength(1);
    expect(events0[0].payload?.attempt).toBe(1);
    expect(events0[0].title).toBe('总控仅输出文本，自动续推继续推进');
    expect(events0[0].status).toBe('info');
    expect(events0[0].type).toBe('info');
    expect(events0[0].phase).toBe('execute');
    expect(events0[0].actorKind).toBe('system');
    expect(events0[0].actorName).toBe('编排器');
    expect(events0[0].detail).toContain('尚未完成');

    await waitFor(() => runner.runs.length === 1, '自动续推发起 runWorkflowTurn');
    await waitFor(() => !orch.getWorkflow('t-yield').running, '续推回合结束、busy 释放');

    expect(runner.runs[0].sessionId).toBe('t-yield');
    // 自动续推走系统通道：不写 user 消息（content=null），指令放 systemDirective
    expect(runner.runs[0].content).toBeNull();
    expect(runner.runs[0].directive).toBe(YIELD_AUTO_CONTINUE_PROMPT);
    expect(runner.runs[0].directive).not.toContain('【继续任务】');
    expect(runner.runs[0].record).toBe('');
    expect(store.getTaskPlan('t-yield')!.pauseKind).toBeNull();
    expect(store.getTaskPlan('t-yield')!.status).toBe('executing');
    expect(store.listTaskEvents('t-yield').some((e) => e.title === '总控在等你回复')).toBe(false);
  });

  test('正常纯文本收尾（请确认是否按此执行）不触发续推，直接 awaiting_user', async () => {
    createTask('t-normal', '正常收尾');
    setPlan('t-normal', { status: 'executing' });
    addAssistant('t-normal', '方案如下：先改 A 再改 B。请确认是否按此执行。');
    const { runner } = setupOrch();

    runner.onTaskRunSettled!('t-normal', { status: 'completed' });
    const plan = store.getTaskPlan('t-normal')!;
    expect(plan.pauseKind).toBe('awaiting_user');
    expect(plan.pauseReason).toContain('方案如下');
    expect(plan.error).toBeNull();

    await settleTicks();
    expect(runner.runs).toHaveLength(0);
    const events = store.listTaskEvents('t-normal');
    expect(events.some((e) => e.payload?.kind === 'yield_auto_continue')).toBe(false);
    expect(events.some((e) => e.title === '总控在等你回复')).toBe(true);
  });

  test('命中未完成信号但同时像在向用户提问/请求确认 → 不续推，直接 awaiting_user', async () => {
    createTask('t-ask-signal', '未完成信号但在问用户');
    setPlan('t-ask-signal', { status: 'executing' });
    addAssistant('t-ask-signal', '目前尚未完成，请确认是否按此方案继续？');
    const { runner } = setupOrch();
    expect(UNFINISHED_YIELD_SIGNAL.test('目前尚未完成，请确认是否按此方案继续？')).toBe(true);
    expect(looksLikeAwaitingUserReply('目前尚未完成，请确认是否按此方案继续？')).toBe(true);

    runner.onTaskRunSettled!('t-ask-signal', { status: 'completed' });
    const plan = store.getTaskPlan('t-ask-signal')!;
    expect(plan.pauseKind).toBe('awaiting_user');
    expect(plan.pauseReason).toContain('尚未完成');

    await settleTicks();
    expect(runner.runs).toHaveLength(0);
    const events = store.listTaskEvents('t-ask-signal');
    expect(events.some((e) => e.payload?.kind === 'yield_auto_continue')).toBe(false);
    expect(events.some((e) => e.title === '总控在等你回复')).toBe(true);
  });
});

describe('编排器：自动续推上限与计数重置', () => {
  test('连续 yield 3 次：前 2 次自动续推（attempt 1、2），第 3 次落到 awaiting_user', async () => {
    createTask('t-cap', '续推上限');
    setPlan('t-cap', { status: 'executing' });
    addAssistant('t-cap', '目前尚未完成，下一轮我会继续修改。');
    const { runner, orch } = setupOrch();

    runner.onTaskRunSettled!('t-cap', { status: 'completed' });
    await waitFor(() => runner.runs.length === 1 && !orch.getWorkflow('t-cap').running, '第 1 次自动续推');
    expect(store.getTaskPlan('t-cap')!.pauseKind).toBeNull();

    addAssistant('t-cap', '改动还没完成，下一步继续验证。');
    runner.onTaskRunSettled!('t-cap', { status: 'completed' });
    await waitFor(() => runner.runs.length === 2 && !orch.getWorkflow('t-cap').running, '第 2 次自动续推');
    expect(store.getTaskPlan('t-cap')!.pauseKind).toBeNull();

    addAssistant('t-cap', '仍未完成，稍后我会继续。');
    runner.onTaskRunSettled!('t-cap', { status: 'completed' });
    const plan = store.getTaskPlan('t-cap')!;
    expect(plan.pauseKind).toBe('awaiting_user');
    expect(plan.pauseReason).toContain('仍未完成');

    await settleTicks();
    expect(runner.runs).toHaveLength(MAX_YIELD_AUTO_CONTINUES);
    expect(runner.runs.every((r) => r.content === null && r.directive === YIELD_AUTO_CONTINUE_PROMPT)).toBe(true);
    const events = store.listTaskEvents('t-cap');
    expect(events.filter((e) => e.payload?.kind === 'yield_auto_continue').map((e) => e.payload?.attempt)).toEqual([1, 2]);
    expect(events.some((e) => e.title === '总控在等你回复')).toBe(true);
  });

  test.each(['start', 'resume', 'retry'] as const)(
    '用户主动 %s 后计数清零：耗尽后再 yield 仍可自动续推',
    async (method) => {
      const taskId = `t-reset-${method}`;
      createTask(taskId, `重置计数-${method}`);
      setPlan(taskId, { status: 'executing' });
      addAssistant(taskId, '尚未完成，下一轮我会继续。');
      const { runner, orch } = setupOrch();

      runner.onTaskRunSettled!(taskId, { status: 'completed' });
      await waitFor(() => runner.runs.length === 1 && !orch.getWorkflow(taskId).running, '第 1 次续推');
      addAssistant(taskId, '还没做完，下一步继续。');
      runner.onTaskRunSettled!(taskId, { status: 'completed' });
      await waitFor(() => runner.runs.length === 2 && !orch.getWorkflow(taskId).running, '第 2 次续推');
      addAssistant(taskId, '仍未完成，稍后我会继续。');
      runner.onTaskRunSettled!(taskId, { status: 'completed' });
      expect(store.getTaskPlan(taskId)!.pauseKind).toBe('awaiting_user');
      expect(runner.runs).toHaveLength(2);

      // 用户主动发起新一轮（非 autoContinue 路径）：计数清零
      expect(orch[method](taskId).taskId).toBe(taskId);
      await waitFor(() => runner.runs.length === 3 && !orch.getWorkflow(taskId).running, '用户主动发起的一轮结束');

      addAssistant(taskId, '还未完成，下一轮我会继续合并并验证。');
      runner.onTaskRunSettled!(taskId, { status: 'completed' });
      await waitFor(() => runner.runs.length === 4 && !orch.getWorkflow(taskId).running, '重置后的自动续推');
      const attempts = store
        .listTaskEvents(taskId)
        .filter((e) => e.payload?.kind === 'yield_auto_continue')
        .map((e) => e.payload?.attempt);
      expect(attempts).toEqual([1, 2, 1]);
      expect(store.getTaskPlan(taskId)!.pauseKind).toBeNull();
      expect(runner.runs[3].content).toBeNull();
      expect(runner.runs[3].directive).toBe(YIELD_AUTO_CONTINUE_PROMPT);
    }
  );
});

describe('编排器：既有守卫与续推失败回退', () => {
  test('plan completed / 有 running worker / 有 pending 提问：不续推也不标记 awaiting_user', async () => {
    const { runner, orch } = setupOrch();

    createTask('t-completed', 'plan 已完成');
    setPlan('t-completed', { status: 'completed' });
    addAssistant('t-completed', '尚未完成，下一轮我会继续。');
    runner.onTaskRunSettled!('t-completed', { status: 'completed' });

    createTask('t-worker', '有运行中子代理');
    setPlan('t-worker', { status: 'executing' });
    insertWorker('wrk-yield', 't-worker', 'running');
    addAssistant('t-worker', '尚未完成，下一轮我会继续。');
    runner.onTaskRunSettled!('t-worker', { status: 'completed' });

    createTask('t-question', '有待回答问题');
    setPlan('t-question', { status: 'executing' });
    insertQuestion('q-yield', 't-question', '选哪个方案？');
    addAssistant('t-question', '尚未完成，下一轮我会继续。');
    runner.onTaskRunSettled!('t-question', { status: 'completed' });

    await settleTicks();

    for (const id of ['t-completed', 't-worker', 't-question']) {
      expect(store.getTaskPlan(id)!.pauseKind).toBeNull();
      expect(store.listTaskEvents(id).some((e) => e.payload?.kind === 'yield_auto_continue')).toBe(false);
    }
    expect(runner.runs).toHaveLength(0);
    expect(orch.getWorkflow('t-completed').running).toBe(false);
  });

  test('续推发起抛错（如 busy）时回退为原本的 awaiting_user 标记路径', async () => {
    createTask('t-fallback', '续推失败回退');
    setPlan('t-fallback', { status: 'executing' });
    addAssistant('t-fallback', '尚未完成，下一轮我会继续。');
    const { runner, orch } = setupOrch();

    runner.onTaskRunSettled!('t-fallback', { status: 'completed' });
    // 模拟 setImmediate 到点前 busy 被占用 → beginCoordinatorFlow 抛 ConflictError → 回退原 awaiting_user 路径
    (orch as any).busy.add('t-fallback');
    await settleTicks();
    (orch as any).busy.delete('t-fallback');

    expect(runner.runs).toHaveLength(0);
    const plan = store.getTaskPlan('t-fallback')!;
    expect(plan.pauseKind).toBe('awaiting_user');
    expect(plan.pauseReason).toContain('尚未完成');
    const events = store.listTaskEvents('t-fallback');
    expect(events.some((e) => e.payload?.kind === 'yield_auto_continue' && e.payload?.attempt === 1)).toBe(true);
    expect(events.some((e) => e.title === '总控在等你回复')).toBe(true);
  });
});

