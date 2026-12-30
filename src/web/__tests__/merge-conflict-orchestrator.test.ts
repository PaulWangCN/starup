/**
 * 编排器合并冲突自动处置测试（真实 WebStore + 真实 DeliveryManager + 临时 Git 仓库 + StubRunner）：
 * 1) 冲突回调触发一次 runConflictResolveTurn 且入参完整；
 * 2) 处理中重复回调不重复通知（去重）；
 * 3) onTaskRunSettled 后自动 delivery.retry 重试交付；
 * 4) 连续冲突达到 3 次上限后停手，追加人工提示消息并记录任务事件；
 * 5) 交付成功后清理冲突状态与轮次计数。
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { WebStore } from '../store';
import { MAX_MERGE_AI_ROUNDS, WorkflowOrchestrator, type WorkflowRunnerLike } from '../orchestrator';
import type { MergeConflictInfo } from '../delivery';
import type { WorkflowHooks, WorkflowTurnResult } from '../runner';
import type { SessionRow, TaskEvent, TaskPlan } from '../types';

jest.setTimeout(240000);

let tmpRoot = '';
let emptyGitConfig = '';
let stubSeq = 0;
const ORIGINAL_ENV: Record<string, string | undefined> = {};
const contexts: Ctx[] = [];

interface Ctx {
  dir: string;
  repo: string;
  originDir: string;
  store: WebStore;
  orch: WorkflowOrchestrator;
  runner: StubRunner;
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_CONFIG_GLOBAL: emptyGitConfig, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' },
  }).trim();
}

function writeRel(dir: string, rel: string, content: string): void {
  const p = path.join(dir, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content, 'utf8');
}

function commitIn(dir: string, message: string): void {
  git(dir, ['add', '-A']);
  git(dir, ['-c', 'commit.gpgsign=false', 'commit', '-q', '-m', message]);
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitFor<T>(fn: () => T | null | undefined | false, ms = 60000, label = '条件'): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`等待${label}超时`);
    await sleep(20);
  }
}

function taskRow(id: string, cwd: string, extra: Partial<SessionRow> = {}): SessionRow {
  const now = Date.now();
  return {
    id,
    kind: 'task',
    title: `合并冲突编排测试任务 ${id}`,
    description: '合并冲突自动处置编排测试',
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
    taskStatus: 'done',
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
    ...extra,
  };
}

function planRow(taskId: string, acceptedAt: number): TaskPlan {
  const now = Date.now();
  return {
    taskId,
    summary: '合并冲突自动处置编排测试计划',
    status: 'completed',
    pauseReason: null,
    pauseKind: null,
    error: null,
    runCount: 1,
    version: 1,
    approvedAt: now - 1000,
    acceptedAt,
    reworkCount: 0,
    autoReworkCount: 0,
    feedback: null,
    degraded: false,
    schedulingVersion: 2,
    createdAt: now - 2000,
    updatedAt: now,
  };
}

/** 伪 Runner：只实现合并冲突回合，可控制回合结束时机与任务分支提交。 */
class StubRunner implements WorkflowRunnerLike {
  workflowHooks: WorkflowHooks | null = null;
  onTaskRunSettled?: (taskId: string) => void;
  isTaskBusy?: (taskId: string) => boolean;
  resolveTaskRunMode?: (taskId: string) => 'merge' | undefined;
  conflictTurns: Array<{ taskId: string; info: MergeConflictInfo }> = [];
  onConflictTurn?: (taskId: string, info: MergeConflictInfo) => void | Promise<void>;
  /** true 时 runConflictResolveTurn 的 result 由测试 releaseTurn() 才 resolve。 */
  holdTurns = false;
  private pendingResolvers: Array<() => void> = [];

  constructor(private readonly store: WebStore) {}

  async createWorkflowSession(): Promise<SessionRow> {
    throw new Error('本测试不应创建步骤会话');
  }

  async runWorkflowTurn(): Promise<{ runId: string; result: Promise<WorkflowTurnResult> }> {
    throw new Error('本测试不应启动普通工作流回合');
  }

  stopSession(): { ok: true; stopping: boolean } {
    return { ok: true, stopping: true };
  }

  notify(): void {
    /* no-op */
  }

  async runConflictResolveTurn(
    taskId: string,
    info: MergeConflictInfo
  ): Promise<{ runId: string; messageId: string; result: Promise<WorkflowTurnResult> }> {
    this.conflictTurns.push({ taskId, info: { ...info, conflictFiles: [...info.conflictFiles] } });
    const message = this.store.addMessage(taskId, {
      role: 'user',
      content: `【自动通知 · 合并冲突】请解决 ${info.conflictFiles.join('、')} 的冲突并提交到任务分支 ${info.taskBranch}`,
    });
    if (this.onConflictTurn) await this.onConflictTurn(taskId, info);
    let resolveResult!: (r: WorkflowTurnResult) => void;
    const result = new Promise<WorkflowTurnResult>((resolve) => {
      resolveResult = resolve;
    });
    const finish = () => {
      resolveResult({ status: 'completed' as const });
      // 模拟真实 Runner：回合结束（run.resolveDone 之后）经 setImmediate 触发 onTaskRunSettled。
      setImmediate(() => {
        try {
          this.onTaskRunSettled?.(taskId);
        } catch {
          /* ignore */
        }
      });
    };
    if (this.holdTurns) this.pendingResolvers.push(finish);
    else finish();
    return { runId: `stub-merge-run-${++stubSeq}`, messageId: message.id, result };
  }

  releaseTurn(): void {
    const finish = this.pendingResolvers.shift();
    if (finish) finish();
  }

  releaseAllTurns(): void {
    while (this.pendingResolvers.length) this.releaseTurn();
  }
}

function setup(name: string): Ctx {
  const dir = fs.mkdtempSync(path.join(tmpRoot, `${name}-`));
  const originDir = path.join(dir, 'origin.git');
  const repo = path.join(dir, 'repo');
  git(dir, ['init', '-q', '--bare', '-b', 'master', originDir]);
  git(dir, ['clone', '-q', originDir, repo]);
  git(repo, ['config', 'user.name', 'Starup Tester']);
  git(repo, ['config', 'user.email', 'tester@starup.local']);
  git(repo, ['config', 'core.autocrlf', 'false']);
  writeRel(repo, 'README.md', '# merge conflict orchestrator fixture\n');
  commitIn(repo, 'init fixture');
  git(repo, ['push', '-q', '-u', 'origin', 'master']);

  const store = new WebStore(path.join(dir, 'data'));
  const runner = new StubRunner(store);
  const orch = new WorkflowOrchestrator(store, runner);
  const ctx: Ctx = { dir, repo, originDir, store, orch, runner };
  contexts.push(ctx);
  return ctx;
}

/** 构造必然冲突的交付场景：任务分支与主仓 master 改同一行，且都已推送/提交。 */
function seedMergeConflict(
  ctx: Ctx,
  taskId: string
): { task: SessionRow; wtDir: string; branch: string; taskTip: string } {
  writeRel(ctx.repo, 'shared.txt', 'line1\n');
  commitIn(ctx.repo, 'add shared');
  git(ctx.repo, ['push', '-q', 'origin', 'master']);

  const branch = `starup/task-${taskId}`;
  const wtDir = path.join(ctx.dir, `wt-${taskId}`);
  git(ctx.repo, ['worktree', 'add', '-q', '-b', branch, wtDir, 'master']);
  const worktreeId = `wt-${taskId}`;
  ctx.store.insertWorktree({
    id: worktreeId,
    sessionId: taskId,
    repoRoot: ctx.repo,
    repoName: 'repo',
    path: wtDir,
    branch,
    baseBranch: 'master',
    createdAt: Date.now(),
    removedAt: null,
  });
  const task = taskRow(taskId, ctx.repo, {
    gitMode: 'worktree',
    isolation: true,
    worktreeId,
    branch,
    baseBranch: 'master',
    cwd: wtDir,
  });
  ctx.store.createTask(task, Date.now());
  ctx.store.upsertTaskPlan(planRow(taskId, Date.now()));

  writeRel(wtDir, 'shared.txt', 'task change\n');
  commitIn(wtDir, 'task edit shared');
  const taskTip = git(wtDir, ['rev-parse', 'HEAD']);

  // 另一任务已先把同一行改成别的内容并推送到 origin
  writeRel(ctx.repo, 'shared.txt', 'other task change\n');
  commitIn(ctx.repo, 'other task edit shared');
  git(ctx.repo, ['push', '-q', 'origin', 'master']);
  return { task, wtDir, branch, taskTip };
}

function mergeEvents(store: WebStore, taskId: string): TaskEvent[] {
  return store.listTaskEvents(taskId).filter((e) => e.payload?.kind === 'merge_conflict');
}

function userMessages(store: WebStore, taskId: string) {
  return store.listMessages(taskId).filter((m) => m.role === 'user');
}

/** 读取编排器私有合并冲突状态（仅测试断言用）。 */
function mergeState(orch: WorkflowOrchestrator) {
  const anyOrch = orch as any;
  return {
    pending: anyOrch.pendingMergeConflicts as Map<string, MergeConflictInfo>,
    rounds: anyOrch.mergeConflictRounds as Map<string, number>,
    assisting: anyOrch.mergeAssisting as Set<string>,
    settling: anyOrch.mergeSettling as Set<string>,
    lastSettled: anyOrch.mergeLastSettled as Map<string, string>,
  };
}

/** 模拟 DeliveryManager 再次触发合并冲突回调（走真实 onMergeConflict 回调入口）。 */
function replayMergeConflict(ctx: Ctx, taskId: string, info: MergeConflictInfo): void {
  const delivery = ctx.orch.delivery as any;
  const replay =
    typeof delivery.safeMergeConflict === 'function'
      ? () => delivery.safeMergeConflict(taskId, { ...info, conflictFiles: [...info.conflictFiles] })
      : () => delivery.onMergeConflict?.(taskId, { ...info, conflictFiles: [...info.conflictFiles] });
  replay();
  replay();
}

function resolveOnTaskBranch(wtDir: string, commitMsg = 'resolve conflict with master'): void {
  writeRel(wtDir, 'shared.txt', 'other task change\n');
  commitIn(wtDir, commitMsg);
}

beforeAll(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'starup-merge-orch-'));
  emptyGitConfig = path.join(tmpRoot, 'empty-gitconfig');
  fs.writeFileSync(emptyGitConfig, '', 'utf8');
  for (const key of ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'GIT_TERMINAL_PROMPT']) {
    ORIGINAL_ENV[key] = process.env[key];
  }
  process.env.GIT_CONFIG_GLOBAL = emptyGitConfig;
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  process.env.GIT_TERMINAL_PROMPT = '0';
});

afterEach(async () => {
  while (contexts.length) {
    const ctx = contexts.pop()!;
    try {
      ctx.runner.holdTurns = false;
      ctx.runner.releaseAllTurns();
    } catch {
      /* ignore */
    }
    try {
      await ctx.orch.delivery.waitForIdle();
    } catch {
      /* ignore */
    }
    try {
      ctx.store.close();
    } catch {
      /* ignore */
    }
    try {
      fs.rmSync(ctx.dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 120 });
    } catch {
      /* ignore */
    }
  }
});

afterAll(() => {
  for (const key of Object.keys(ORIGINAL_ENV)) {
    const v = ORIGINAL_ENV[key];
    if (v === undefined) delete process.env[key];
    else process.env[key] = v;
  }
  try {
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 8, retryDelay: 120 });
  } catch {
    /* ignore */
  }
});

test('冲突回调触发一次 runConflictResolveTurn，且入参含 conflictFiles/baseBranch/baseTip/taskBranch', async () => {
  const ctx = setup('notify-once');
  const { task, wtDir, branch, taskTip } = seedMergeConflict(ctx, 'task-orch-notify-01');
  const masterBefore = git(ctx.repo, ['rev-parse', 'master']);
  ctx.runner.onConflictTurn = () => resolveOnTaskBranch(wtDir);

  ctx.orch.delivery.start(task.id);
  await waitFor(() => ctx.runner.conflictTurns.length >= 1, 45000, '自动通知回合');
  expect(ctx.runner.conflictTurns).toHaveLength(1);
  expect(ctx.runner.conflictTurns[0].taskId).toBe(task.id);
  expect(ctx.runner.conflictTurns[0].info).toEqual({
    taskId: task.id,
    baseBranch: 'master',
    baseTip: masterBefore,
    taskBranch: branch,
    workDir: wtDir,
    taskTip,
    repoRoot: ctx.repo,
    conflictFiles: ['shared.txt'],
    // 基线相对任务分支多出的提交摘要（冲突上下文）
    baseCommits: [
      {
        sha: git(ctx.repo, ['log', '-1', '--format=%h', masterBefore]),
        author: 'Starup Tester',
        subject: 'other task edit shared',
      },
    ],
    baseCommitCount: 1,
  });

  await waitFor(() => ctx.orch.delivery.getDelivery(task.id)?.status === 'done', 60000, '交付完成');
  await ctx.orch.delivery.waitForIdle(task.id);

  // 仅触发一次自动通知，通知消息进入任务对话
  expect(ctx.runner.conflictTurns).toHaveLength(1);
  const notifyMsgs = userMessages(ctx.store, task.id).filter((m) => m.content.includes('【自动通知 · 合并冲突】'));
  expect(notifyMsgs).toHaveLength(1);

  // 任务事件：记录已自动通知，payload 含完整冲突上下文与轮次
  const events = mergeEvents(ctx.store, task.id);
  const notified = events.filter((e) => e.payload?.autoNotified === true);
  expect(notified).toHaveLength(1);
  expect(notified[0].payload?.conflictFiles).toEqual(['shared.txt']);
  expect(notified[0].payload?.baseBranch).toBe('master');
  expect(notified[0].payload?.baseTip).toBe(masterBefore);
  expect(notified[0].payload?.taskBranch).toBe(branch);
  expect(notified[0].payload?.taskTip).toBe(taskTip);
  expect(notified[0].payload?.round).toBe(1);
});

test('处理中的重复冲突回调被去重：不重复通知、不增加事件与轮次', async () => {
  const ctx = setup('dedupe-assisting');
  const { task, wtDir } = seedMergeConflict(ctx, 'task-orch-dedupe-01');
  ctx.runner.holdTurns = true;
  ctx.runner.onConflictTurn = () => resolveOnTaskBranch(wtDir);

  ctx.orch.delivery.start(task.id);
  await waitFor(() => ctx.runner.conflictTurns.length >= 1, 45000, '首轮自动通知');
  const info = ctx.runner.conflictTurns[0].info;
  const state = mergeState(ctx.orch);
  // 处理中：已登记待处理冲突与轮次 1，并标记自动协助中
  expect(state.assisting.has(task.id)).toBe(true);
  expect(state.pending.has(task.id)).toBe(true);
  expect(state.rounds.get(task.id)).toBe(1);
  expect(mergeEvents(ctx.store, task.id)).toHaveLength(1);

  // 同一冲突在处理中重复回调两次（走真实 onMergeConflict 回调入口）
  replayMergeConflict(ctx, task.id, info);
  await sleep(150);

  // 去重：不再调用 runConflictResolveTurn，不新增事件、消息与轮次
  expect(ctx.runner.conflictTurns).toHaveLength(1);
  expect(mergeEvents(ctx.store, task.id)).toHaveLength(1);
  expect(state.rounds.get(task.id)).toBe(1);
  expect(state.assisting.has(task.id)).toBe(true);
  expect(
    userMessages(ctx.store, task.id).filter((m) => m.content.includes('【自动通知 · 合并冲突】'))
  ).toHaveLength(1);

  // 放行回合：仅此一个回合，随后自动重试交付成功
  ctx.runner.holdTurns = false;
  ctx.runner.releaseTurn();
  await waitFor(() => ctx.orch.delivery.getDelivery(task.id)?.status === 'done', 60000, '交付完成');
  await ctx.orch.delivery.waitForIdle(task.id);
  expect(ctx.orch.delivery.getDelivery(task.id)!.attempts).toBe(2);
  expect(ctx.runner.conflictTurns).toHaveLength(1);
});

test('merge 回合结束触发 onTaskRunSettled 后自动调用 delivery.retry 重试交付', async () => {
  const ctx = setup('settled-retry');
  const { task, wtDir } = seedMergeConflict(ctx, 'task-orch-settled-01');
  ctx.runner.onConflictTurn = () => {
    /* 第 1 轮不提交：保留待处理冲突，等待回合结束后的 onTaskRunSettled 判定 */
  };

  ctx.orch.delivery.start(task.id);
  await waitFor(
    () => mergeEvents(ctx.store, task.id).some((e) => e.payload?.reason === 'tip_unchanged'),
    45000,
    'tip 未变事件'
  );
  await ctx.orch.delivery.waitForIdle(task.id);
  await waitFor(() => !mergeState(ctx.orch).settling.has(task.id), 15000, '首轮判定结束');
  expect(ctx.orch.delivery.getDelivery(task.id)!.status).toBe('failed');
  expect(ctx.orch.delivery.getDelivery(task.id)!.attempts).toBe(1);
  expect(ctx.runner.conflictTurns).toHaveLength(1);
  expect(ctx.runner.resolveTaskRunMode?.(task.id)).toBe('merge');

  // 用户/总控在任务分支上提交解决冲突后，runner 触发 onTaskRunSettled
  resolveOnTaskBranch(wtDir, 'manual resolve conflict');
  const retrySpy = jest.spyOn(ctx.orch.delivery, 'retry');
  try {
    ctx.runner.onTaskRunSettled?.(task.id);
    await waitFor(() => retrySpy.mock.calls.length >= 1, 30000, '自动调用 delivery.retry');
    await waitFor(() => ctx.orch.delivery.getDelivery(task.id)?.status === 'done', 60000, '自动重试交付完成');
    await ctx.orch.delivery.waitForIdle(task.id);

    expect(retrySpy).toHaveBeenCalledTimes(1);
    expect(retrySpy).toHaveBeenCalledWith(task.id);
    expect((retrySpy.mock.results[0].value as { started: boolean }).started).toBe(true);
    expect(ctx.orch.delivery.getDelivery(task.id)!.attempts).toBe(2);
    expect(mergeEvents(ctx.store, task.id).some((e) => e.payload?.retried === true)).toBe(true);
    // 同一回合不会因后续信号重复调用 retry
    await sleep(250);
    expect(retrySpy).toHaveBeenCalledTimes(1);
  } finally {
    retrySpy.mockRestore();
  }
});

test(`连续冲突达到 ${MAX_MERGE_AI_ROUNDS} 次上限后停手：追加人工提示消息并记录任务事件`, async () => {
  const ctx = setup('rounds-cap');
  const { task, wtDir } = seedMergeConflict(ctx, 'task-orch-cap-01');
  ctx.runner.onConflictTurn = () => {
    // 每轮都提交仍与 master 冲突的改动：tip 前进触发自动重试，但重试仍会冲突。
    const round = ctx.runner.conflictTurns.length;
    writeRel(wtDir, 'shared.txt', `task round ${round}\n`);
    commitIn(wtDir, `task round ${round}`);
  };

  ctx.orch.delivery.start(task.id);
  await waitFor(
    () =>
      userMessages(ctx.store, task.id).some((m) =>
        m.content.includes('【自动通知 · 合并冲突需在对话中与总控一起处理】')
      ),
    120000,
    '人工处理提示消息'
  );
  const turnsAtLimit = ctx.runner.conflictTurns.length;
  const attemptsAtLimit = ctx.orch.delivery.getDelivery(task.id)!.attempts;
  // 停手后不再继续自动通知/自动重试
  await sleep(600);
  await ctx.orch.delivery.waitForIdle(task.id);

  expect(MAX_MERGE_AI_ROUNDS).toBe(3);
  expect(turnsAtLimit).toBe(3);
  expect(ctx.runner.conflictTurns).toHaveLength(3);
  expect(attemptsAtLimit).toBe(4); // 首次失败 + 3 次自动重试
  const view = ctx.orch.delivery.getDelivery(task.id)!;
  expect(view.status).toBe('failed');
  expect(view.attempts).toBe(4);

  // 任务事件：前 3 轮标记已自动通知，达上限后记录 autoNotified=false 且含冲突文件
  const events = mergeEvents(ctx.store, task.id);
  expect(events.filter((e) => e.payload?.autoNotified === true)).toHaveLength(3);
  const capped = events.filter((e) => e.payload?.autoNotified === false);
  expect(capped).toHaveLength(1);
  expect(capped[0].payload?.round).toBe(3);
  expect(capped[0].payload?.conflictFiles).toEqual(['shared.txt']);
  expect(capped[0].title).toContain('未自动通知');
  expect(capped[0].detail || '').toContain('shared.txt');

  // 会话中恰好追加一条人工处理提示，不再产生第 4 条自动通知
  const manual = userMessages(ctx.store, task.id).filter((m) =>
    m.content.includes('【自动通知 · 合并冲突需在对话中与总控一起处理】')
  );
  expect(manual).toHaveLength(1);
  expect(manual[0].content).toContain('自动处理已停止：自动通知已达 3 轮上限');
  expect(manual[0].content).toContain('请在下方任务对话中与总控沟通冲突点与取舍');
  expect(manual[0].content).toContain('再重试交付');
  expect(manual[0].content).toContain('shared.txt');
  expect(manual[0].content).toContain('master');
  expect(
    userMessages(ctx.store, task.id).filter((m) => m.content.includes('【自动通知 · 合并冲突】'))
  ).toHaveLength(3);

  // 待处理冲突与轮次保留，等待人工处理后重试
  const state = mergeState(ctx.orch);
  expect(state.pending.has(task.id)).toBe(true);
  expect(state.rounds.get(task.id)).toBe(3);
  expect(state.assisting.has(task.id)).toBe(false);
  expect(ctx.runner.resolveTaskRunMode?.(task.id)).toBe('merge');
});

test('交付成功后（done/delivered）清理冲突状态与自动通知轮次计数', async () => {
  const ctx = setup('cleanup-on-success');
  const { task, wtDir } = seedMergeConflict(ctx, 'task-orch-clean-01');
  let roundsDuringTurn = -1;
  let pendingDuringTurn = false;
  ctx.runner.onConflictTurn = () => {
    const state = mergeState(ctx.orch);
    roundsDuringTurn = state.rounds.get(task.id) ?? -1;
    pendingDuringTurn = state.pending.has(task.id);
    resolveOnTaskBranch(wtDir);
  };

  ctx.orch.delivery.start(task.id);
  await waitFor(() => ctx.orch.delivery.getDelivery(task.id)?.status === 'done', 60000, '交付完成');
  await ctx.orch.delivery.waitForIdle(task.id);
  await waitFor(() => !mergeState(ctx.orch).settling.has(task.id), 15000, '收尾判定完成');

  // 冲突处理进行中确实登记了待处理冲突与轮次计数（第 1 轮）
  expect(pendingDuringTurn).toBe(true);
  expect(roundsDuringTurn).toBe(1);

  // 交付成功：记录 delivered 事件
  const view = ctx.orch.delivery.getDelivery(task.id)!;
  expect(view.status).toBe('done');
  expect(view.attempts).toBe(2);
  const delivered = ctx.store.listTaskEvents(task.id).filter((e) => e.type === 'delivered');
  expect(delivered.length).toBeGreaterThanOrEqual(1);

  // 冲突状态与计数已清理
  const state = mergeState(ctx.orch);
  expect(state.pending.has(task.id)).toBe(false);
  expect(state.rounds.has(task.id)).toBe(false);
  expect(state.lastSettled.has(task.id)).toBe(false);
  expect(state.assisting.has(task.id)).toBe(false);
  expect(state.settling.has(task.id)).toBe(false);
  // 后续用户消息不再强制 merge 模式，任务也不处于忙碌态
  expect(ctx.runner.resolveTaskRunMode?.(task.id)).toBeUndefined();
  expect(ctx.runner.isTaskBusy?.(task.id)).toBe(false);
});
