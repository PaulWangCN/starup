/**
 * 编排器合并冲突自动处置测试（真实 WebStore + 真实 DeliveryManager + 临时 Git 仓库 + FakeRunner）：
 * 自动通知消息进入对话、tip 前进自动重试成功、tip 未变不重试、3 轮上限、回调不抛错、
 * 用户手动 merge 回合复用判定且不误触发正常自动续跑。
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

jest.setTimeout(120000);

let tmpRoot = '';
let emptyGitConfig = '';
const ORIGINAL_ENV: Record<string, string | undefined> = {};
const contexts: Ctx[] = [];

interface Ctx {
  dir: string;
  repo: string;
  originDir: string;
  store: WebStore;
  orch: WorkflowOrchestrator;
  runner: FakeRunner;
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

async function waitFor<T>(fn: () => T | null | undefined | false, ms = 20000, label = '条件'): Promise<T> {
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
    title: `合并冲突测试任务 ${id}`,
    description: '合并冲突自动处置测试',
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
    summary: '合并冲突自动处置测试计划',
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

let fakeSeq = 0;

/** 伪 Runner：只实现合并冲突回合（写通知消息 + 调用测试回调解决/不解决冲突）。 */
class FakeRunner implements WorkflowRunnerLike {
  workflowHooks: WorkflowHooks | null = null;
  onTaskRunSettled?: (taskId: string) => void;
  resolveTaskRunMode?: (taskId: string) => 'merge' | undefined;
  conflictTurns: Array<{ taskId: string; info: MergeConflictInfo }> = [];
  onConflictTurn?: (taskId: string, info: MergeConflictInfo) => void | Promise<void>;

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
    // 模拟真实 Runner：run 结束后经 setImmediate 触发 onTaskRunSettled。
    setImmediate(() => {
      try {
        this.onTaskRunSettled?.(taskId);
      } catch {
        /* ignore */
      }
    });
    return {
      runId: `fake-merge-run-${++fakeSeq}`,
      messageId: message.id,
      result: Promise.resolve({ status: 'completed' as const }),
    };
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
  writeRel(repo, 'README.md', '# merge conflict assist fixture\n');
  commitIn(repo, 'init fixture');
  git(repo, ['push', '-q', '-u', 'origin', 'master']);

  const store = new WebStore(path.join(dir, 'data'));
  const runner = new FakeRunner(store);
  const orch = new WorkflowOrchestrator(store, runner);
  const ctx: Ctx = { dir, repo, originDir, store, orch, runner };
  contexts.push(ctx);
  return ctx;
}

function createWorktreeTask(ctx: Ctx, id: string): { task: SessionRow; wtDir: string; branch: string } {
  const branch = `starup/task-${id}`;
  const wtDir = path.join(ctx.dir, `wt-${id}`);
  git(ctx.repo, ['worktree', 'add', '-q', '-b', branch, wtDir, 'master']);
  const worktreeId = `wt-${id}`;
  ctx.store.insertWorktree({
    id: worktreeId,
    sessionId: id,
    repoRoot: ctx.repo,
    repoName: 'repo',
    path: wtDir,
    branch,
    baseBranch: 'master',
    createdAt: Date.now(),
    removedAt: null,
  });
  const task = taskRow(id, ctx.repo, {
    gitMode: 'worktree',
    isolation: true,
    worktreeId,
    branch,
    baseBranch: 'master',
    cwd: wtDir,
  });
  ctx.store.createTask(task, Date.now());
  ctx.store.upsertTaskPlan(planRow(id, Date.now()));
  return { task, wtDir, branch };
}

/** 构造必然冲突的交付场景：任务分支与主仓 master 改同一行，且都已提交（master 已推送）。 */
function seedMergeConflict(ctx: Ctx, taskId: string): { task: SessionRow; wtDir: string; branch: string; taskTip: string } {
  writeRel(ctx.repo, 'shared.txt', 'line1\n');
  commitIn(ctx.repo, 'add shared');
  git(ctx.repo, ['push', '-q', 'origin', 'master']);

  const { task, wtDir, branch } = createWorktreeTask(ctx, taskId);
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

beforeAll(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'starup-merge-assist-'));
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

test('冲突后自动通知总控：merge 回合消息进入任务对话，tip 前进后自动重试交付成功', async () => {
  const ctx = setup('auto-retry-ok');
  const { task, wtDir, branch, taskTip } = seedMergeConflict(ctx, 'task-assist-ok-01');
  const masterBefore = git(ctx.repo, ['rev-parse', 'master']);

  ctx.runner.onConflictTurn = (_taskId, info) => {
    // 解决冲突：把任务分支的 shared.txt 对齐到 master 版本并提交到任务分支（tip 前进）。
    expect(info.conflictFiles).toEqual(['shared.txt']);
    writeRel(wtDir, 'shared.txt', 'other task change\n');
    commitIn(wtDir, 'resolve conflict with master');
  };

  ctx.orch.delivery.start(task.id);
  await waitFor(() => ctx.orch.delivery.getDelivery(task.id)?.status === 'failed', 15000, '交付首次失败');
  await waitFor(() => ctx.orch.delivery.getDelivery(task.id)?.status === 'done', 20000, '自动重试交付完成');
  await ctx.orch.delivery.waitForIdle(task.id);

  // 自动通知回合只触发一次，上下文完整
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

  // 自动通知消息（merge 提示）已进入任务对话
  const msgs = userMessages(ctx.store, task.id);
  expect(msgs.some((m) => m.content.includes('【自动通知 · 合并冲突】'))).toBe(true);

  // 任务事件：先记录「已自动通知总控」，再记录「已自动重试交付」
  const mEvents = mergeEvents(ctx.store, task.id);
  expect(mEvents.some((e) => e.payload?.autoNotified === true && e.payload?.conflictFiles?.[0] === 'shared.txt')).toBe(true);
  expect(mEvents.some((e) => e.payload?.retried === true)).toBe(true);

  // 交付成功：attempts 增加一次（首次失败 + 自动重试），master 与 origin 都已包含合并结果
  const view = ctx.orch.delivery.getDelivery(task.id)!;
  expect(view.status).toBe('done');
  expect(view.attempts).toBe(2);
  expect(git(ctx.repo, ['rev-parse', 'master'])).not.toBe(masterBefore);
  expect(git(ctx.originDir, ['rev-parse', 'master'])).toBe(git(ctx.repo, ['rev-parse', 'master']));
});

test('tip 未变：回合结束不自动重试，仅记录事件且不误触发正常自动续跑', async () => {
  const ctx = setup('tip-unchanged');
  const { task } = seedMergeConflict(ctx, 'task-assist-noop-01');
  ctx.runner.onConflictTurn = () => {
    /* 回合结束但未提交任何改动：任务分支 tip 保持不变 */
  };

  ctx.orch.delivery.start(task.id);
  await waitFor(() => mergeEvents(ctx.store, task.id).some((e) => e.payload?.reason === 'tip_unchanged'), 15000, 'tip 未变事件');
  await sleep(300);
  await ctx.orch.delivery.waitForIdle(task.id);

  const view = ctx.orch.delivery.getDelivery(task.id)!;
  expect(view.status).toBe('failed');
  expect(view.attempts).toBe(1);
  expect(ctx.runner.conflictTurns).toHaveLength(1);
  const mEvents = mergeEvents(ctx.store, task.id);
  // 恰好一次：自动通知（第 1 轮）；没有 retried=true 的事件
  expect(mEvents.filter((e) => e.payload?.autoNotified === true)).toHaveLength(1);
  expect(mEvents.some((e) => e.payload?.retried === true)).toBe(false);
  // 待处理冲突仍保留：用户下一条消息以 merge 模式运行，且不会走正常自动续跑（没有 run_plan/step 事件）
  expect(ctx.runner.resolveTaskRunMode?.(task.id)).toBe('merge');
  // 显式再触发一次 onTaskRunSettled：存在待处理冲突时只做冲突判定，不触发总控正常续跑
  const launchSpy = jest.spyOn(ctx.orch as any, 'launchCoordinator');
  ctx.runner.onTaskRunSettled?.(task.id);
  await sleep(100);
  expect(launchSpy).not.toHaveBeenCalled();
  expect(ctx.orch.delivery.getDelivery(task.id)!.status).toBe('failed');
  expect(ctx.orch.delivery.getDelivery(task.id)!.attempts).toBe(1);
  expect(ctx.runner.conflictTurns).toHaveLength(1);
  launchSpy.mockRestore();
});

test(`自动通知上限 ${MAX_MERGE_AI_ROUNDS} 轮：占满后停手并提示用户人工解决冲突后重试交付`, async () => {
  const ctx = setup('rounds-limit');
  const { task, wtDir } = seedMergeConflict(ctx, 'task-assist-limit-01');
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
    90000,
    '人工处理提示'
  );
  await sleep(500);
  await ctx.orch.delivery.waitForIdle(task.id);

  // 恰好自动通知 3 轮，不再继续循环
  expect(MAX_MERGE_AI_ROUNDS).toBe(3);
  expect(ctx.runner.conflictTurns).toHaveLength(3);
  const view = ctx.orch.delivery.getDelivery(task.id)!;
  expect(view.status).toBe('failed');
  expect(view.attempts).toBe(4); // 首次 + 3 次自动重试

  // 超限事件：不再自动通知，并明确冲突文件
  const mEvents = mergeEvents(ctx.store, task.id);
  expect(mEvents.filter((e) => e.payload?.autoNotified === true)).toHaveLength(3);
  const over = mEvents.filter((e) => e.payload?.autoNotified === false);
  expect(over).toHaveLength(1);
  expect(over[0].payload?.round).toBe(3);
  expect(over[0].payload?.conflictFiles).toEqual(['shared.txt']);
  expect(over[0].detail || '').toContain('shared.txt');

  // 面向用户的人工处理提示已追加到任务会话，且交付保持 failed（不自动重试）
  const manual = userMessages(ctx.store, task.id).find((m) =>
    m.content.includes('【自动通知 · 合并冲突需在对话中与总控一起处理】')
  );
  expect(manual).toBeTruthy();
  expect(manual!.content).toContain('自动处理已停止：自动通知已达 3 轮上限');
  expect(manual!.content).toContain('shared.txt');
  expect(manual!.content).toContain('master');
  expect(manual!.content).toContain('请在下方任务对话中与总控沟通冲突点与取舍');
  expect(manual!.content).toContain('再重试交付');
});

test('回调不抛错：runConflictResolveTurn 抛错时降级记录事件并提示用户，不产生未处理拒绝', async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (e: unknown) => unhandled.push(e);
  process.on('unhandledRejection', onUnhandled);
  try {
    const ctx = setup('callback-throw');
    const { task } = seedMergeConflict(ctx, 'task-assist-throw-01');
    ctx.runner.onConflictTurn = () => {
      throw new Error('模拟总控自动处理故障');
    };

    ctx.orch.delivery.start(task.id);
    await waitFor(
      () => mergeEvents(ctx.store, task.id).some((e) => e.payload?.degraded === true),
      15000,
      '降级事件'
    );
    await sleep(200);
    await ctx.orch.delivery.waitForIdle(task.id);

    // 交付状态与事件不受回调异常影响：仍为 failed、attempts 未增加（tip 未变不重试）
    const view = ctx.orch.delivery.getDelivery(task.id)!;
    expect(view.status).toBe('failed');
    expect(view.attempts).toBe(1);
    expect(ctx.runner.conflictTurns).toHaveLength(1);
    const degraded = mergeEvents(ctx.store, task.id).find((e) => e.payload?.degraded === true)!;
    expect(degraded.type).toBe('failure');
    expect(degraded.detail || '').toContain('模拟总控自动处理故障');
    // 降级提示用户人工处理
    const manual = userMessages(ctx.store, task.id).find((m) =>
      m.content.includes('【自动通知 · 合并冲突需在对话中与总控一起处理】')
    );
    expect(manual).toBeTruthy();
    expect(manual!.content).toContain('自动处理已停止：自动处理失败：模拟总控自动处理故障');
    expect(manual!.content).toContain('请在下方任务对话中与总控沟通冲突点与取舍');
    expect(manual!.content).toContain('再重试交付');
    // 无未处理拒绝
    expect(unhandled).toEqual([]);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

test('用户手动 merge 回合复用同一判定：提交解决冲突后经 onTaskRunSettled 自动重试成功', async () => {
  const ctx = setup('manual-merge-turn');
  const { task, wtDir } = seedMergeConflict(ctx, 'task-assist-manual-01');
  ctx.runner.onConflictTurn = () => {
    /* 第 1 轮自动协助不提交：保留待处理冲突，交由用户手动 merge 回合 */
  };

  ctx.orch.delivery.start(task.id);
  await waitFor(() => mergeEvents(ctx.store, task.id).some((e) => e.payload?.reason === 'tip_unchanged'), 15000, 'tip 未变');
  expect(ctx.runner.resolveTaskRunMode?.(task.id)).toBe('merge');
  expect(ctx.orch.delivery.getDelivery(task.id)!.status).toBe('failed');

  // 用户在任务对话中手动解决冲突并提交到任务分支（非自动协助中）
  writeRel(wtDir, 'shared.txt', 'other task change\n');
  commitIn(wtDir, 'manual resolve conflict');
  ctx.runner.onTaskRunSettled?.(task.id);

  await waitFor(() => ctx.orch.delivery.getDelivery(task.id)?.status === 'done', 20000, '手动回合后自动重试交付完成');
  await ctx.orch.delivery.waitForIdle(task.id);

  const view = ctx.orch.delivery.getDelivery(task.id)!;
  expect(view.status).toBe('done');
  expect(view.attempts).toBe(2);
  // 交付成功后冲突状态清理：下一条用户消息不再强制 merge 模式
  expect(ctx.runner.resolveTaskRunMode?.(task.id)).toBeUndefined();
});
