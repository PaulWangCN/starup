import { execFileSync, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { WebStore } from '../store';
import type { SessionRow, TaskPlan } from '../types';
import { DeliveryManager, toDeliveryView, type DeliveryEvent, type MergeConflictInfo } from '../delivery';
import { createStepWorkspace } from '../workspaces';

// 交付用例在临时仓库里真实跑 git（commit / merge / push 冲突与并发），全量并行跑时单例可能超过 30s。
jest.setTimeout(120_000);

const NOW = 1_800_000_000_000;
const ORIGINAL_ENV: Record<string, string | undefined> = {};
let tmpRoot = '';
let emptyGitConfig = '';
const contexts: Ctx[] = [];

interface Ctx {
  name: string;
  dir: string;
  originDir: string;
  repo: string;
  store: WebStore;
  delivery: DeliveryManager;
  events: Array<{ taskId: string; e: DeliveryEvent }>;
  changes: string[];
}

function gitEnv(): NodeJS.ProcessEnv {
  return { ...process.env, GIT_CONFIG_GLOBAL: emptyGitConfig, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' };
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: gitEnv() }).trim();
}

function gitTry(cwd: string, args: string[]): { code: number; stdout: string; stderr: string } {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', env: gitEnv() });
  return { code: r.status ?? -1, stdout: (r.stdout || '').trim(), stderr: (r.stderr || '').trim() };
}

function writeRel(dir: string, rel: string, content: string): void {
  const p = path.join(dir, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content, 'utf8');
}

function readRel(dir: string, rel: string): string {
  return fs.readFileSync(path.join(dir, rel), 'utf8');
}

function commitIn(dir: string, message: string): void {
  git(dir, ['add', '-A']);
  git(dir, ['-c', 'commit.gpgsign=false', 'commit', '-q', '-m', message]);
}

function setup(
  name: string,
  opts: { remote?: boolean; onMergeConflict?: (taskId: string, info: MergeConflictInfo) => void } = {}
): Ctx {
  const dir = fs.mkdtempSync(path.join(tmpRoot, `${name}-`));
  const repo = path.join(dir, 'repo');
  const originDir = path.join(dir, 'origin.git');
  const remote = opts.remote !== false;
  if (remote) {
    git(dir, ['init', '-q', '--bare', '-b', 'master', originDir]);
    git(dir, ['clone', '-q', originDir, repo]);
    git(repo, ['config', 'user.name', 'Starup Tester']);
    git(repo, ['config', 'user.email', 'tester@starup.local']);
    git(repo, ['config', 'core.autocrlf', 'false']);
    writeRel(repo, 'README.md', '# delivery fixture\n');
    commitIn(repo, 'init fixture');
    git(repo, ['push', '-q', '-u', 'origin', 'master']);
  } else {
    fs.mkdirSync(repo, { recursive: true });
    git(repo, ['init', '-q', '-b', 'master']);
    git(repo, ['config', 'user.name', 'Starup Tester']);
    git(repo, ['config', 'user.email', 'tester@starup.local']);
    git(repo, ['config', 'core.autocrlf', 'false']);
    writeRel(repo, 'README.md', '# delivery fixture\n');
    commitIn(repo, 'init fixture');
  }
  const store = new WebStore(path.join(dir, 'data'));
  const events: Array<{ taskId: string; e: DeliveryEvent }> = [];
  const changes: string[] = [];
  const delivery = new DeliveryManager({
    store,
    now: () => Date.now(),
    emitEvent: (taskId, e) => {
      events.push({ taskId, e: { ...e } });
    },
    onChange: (taskId) => {
      changes.push(taskId);
    },
    onMergeConflict: opts.onMergeConflict,
  });
  const ctx: Ctx = { name, dir, originDir, repo, store, delivery, events, changes };
  contexts.push(ctx);
  return ctx;
}

function planRow(taskId: string, acceptedAt: number | null): TaskPlan {
  return {
    taskId,
    summary: '交付测试计划',
    status: 'completed',
    pauseReason: null,
    pauseKind: null,
    error: null,
    runCount: 1,
    version: 1,
    approvedAt: NOW - 1000,
    acceptedAt,
    reworkCount: 0,
    autoReworkCount: 0,
    feedback: null,
    degraded: false,
    schedulingVersion: 2,
    createdAt: NOW - 2000,
    updatedAt: NOW,
  };
}

function baseTaskRow(id: string, cwd: string, overrides: Partial<SessionRow> = {}): SessionRow {
  const now = Date.now();
  return {
    id,
    kind: 'task',
    title: `交付测试任务 ${id}`,
    description: '验收后自动交付测试',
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
    ...overrides,
  };
}

interface WorktreeTask {
  task: SessionRow;
  wtDir: string;
  branch: string;
  worktreeId: string;
}

function createWorktreeTask(
  ctx: Ctx,
  id: string,
  opts: { branchName?: string; acceptedAt?: number | null } = {}
): WorktreeTask {
  const branch = opts.branchName ?? `starup/task-${id}`;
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
  const task = baseTaskRow(id, ctx.repo, {
    gitMode: 'worktree',
    isolation: true,
    worktreeId,
    branch,
    baseBranch: 'master',
    cwd: wtDir,
  });
  ctx.store.createTask(task, Date.now());
  ctx.store.upsertTaskPlan(planRow(id, opts.acceptedAt === undefined ? NOW : opts.acceptedAt));
  return { task, wtDir, branch, worktreeId };
}

function createDirectTask(ctx: Ctx, id: string, opts: { acceptedAt?: number | null } = {}): SessionRow {
  const task = baseTaskRow(id, ctx.repo, { gitMode: 'direct', isolation: false, cwd: ctx.repo });
  ctx.store.createTask(task, Date.now());
  ctx.store.upsertTaskPlan(planRow(id, opts.acceptedAt === undefined ? NOW : opts.acceptedAt));
  return task;
}

function worktreeCount(ctx: Ctx): number {
  const out = git(ctx.repo, ['worktree', 'list', '--porcelain']);
  return (out.match(/^worktree /gm) || []).length;
}

function integrationEntries(ctx: Ctx): string[] {
  const common = git(ctx.repo, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  const root = path.join(common, 'starup-integration');
  try {
    return fs.readdirSync(root);
  } catch {
    return [];
  }
}

function eventsFor(ctx: Ctx, taskId: string): DeliveryEvent[] {
  return ctx.events.filter((x) => x.taskId === taskId).map((x) => x.e);
}

/** 构造必然冲突的交付场景：任务分支与主仓 master 改同一行，且都已提交（master 已推送）。 */
function seedMergeConflict(
  ctx: Ctx,
  taskId: string
): { task: SessionRow; wtDir: string; branch: string; taskTip: string; masterBefore: string; originBefore: string } {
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
  const masterBefore = git(ctx.repo, ['rev-parse', 'master']);
  const originBefore = git(ctx.originDir, ['rev-parse', 'master']);
  return { task, wtDir, branch, taskTip, masterBefore, originBefore };
}

beforeAll(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'starup-delivery-'));
  emptyGitConfig = path.join(tmpRoot, 'empty-gitconfig');
  fs.writeFileSync(emptyGitConfig, '', 'utf8');
  for (const key of ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'GIT_TERMINAL_PROMPT']) {
    ORIGINAL_ENV[key] = process.env[key];
  }
  process.env.GIT_CONFIG_GLOBAL = emptyGitConfig;
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  process.env.GIT_TERMINAL_PROMPT = '0';
});

afterEach(() => {
  while (contexts.length) {
    const ctx = contexts.pop()!;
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

describe('验收后自动交付（worktree 模式）', () => {
  test('基础交付：自动提交未提交改动 → 合并到 master → 推送 origin → 清理任务与步骤 worktree 和分支', async () => {
    const ctx = setup('basic');
    const { task, wtDir, branch, worktreeId } = createWorktreeTask(ctx, 'task-basic-0001');
    // 已提交改动 + 未提交改动（交付应把未提交部分补一次提交）
    writeRel(wtDir, 'feature.txt', 'feature from task\n');
    commitIn(wtDir, 'feat: committed change');
    writeRel(wtDir, 'uncommitted.txt', 'uncommitted change\n');

    // 遗留的并行步骤 worktree / 分支 / 步骤会话记录（交付完成后应一并清理）
    const common = git(ctx.repo, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
    const taskShort = task.id.slice(0, 8);
    const stepDir = path.join(common, 'starup-step-worktrees', taskShort, 'step-1-aaaaaaaa');
    const stepBranch = `starup-step-${taskShort}-1-aaaaaaaa`;
    await createStepWorkspace(ctx.repo, { dir: stepDir, branch: stepBranch, baseCommit: 'HEAD' });
    expect(fs.existsSync(stepDir)).toBe(true);
    const stepRow = baseTaskRow('step-basic-1', ctx.repo, {
      kind: 'step',
      parentTaskId: task.id,
      cwd: stepDir,
      branch: stepBranch,
      gitMode: 'worktree',
      worktreeId: null,
      taskStatus: null,
      taskOrder: null,
      statusChangedAt: null,
    });
    ctx.store.insertSession(stepRow);

    const masterBefore = git(ctx.repo, ['rev-parse', 'master']);
    const originBefore = git(ctx.originDir, ['rev-parse', 'master']);
    expect(masterBefore).toBe(originBefore);

    ctx.delivery.start(task.id);
    expect(ctx.delivery.isRunning(task.id)).toBe(true);
    // 同任务单飞：重复 start 不重复执行
    ctx.delivery.start(task.id);
    await ctx.delivery.waitForIdle(task.id);
    expect(ctx.delivery.isRunning(task.id)).toBe(false);

    // 终态幂等：done 之后 start 不再执行
    const eventsAfterDone = ctx.events.length;
    ctx.delivery.start(task.id);
    await new Promise((r) => setTimeout(r, 30));
    expect(ctx.events.length).toBe(eventsAfterDone);

    const view = ctx.delivery.getDelivery(task.id)!;
    expect(view).not.toBeNull();
    expect(view.status).toBe('done');
    expect(view.error).toBeNull();
    expect(view.attempts).toBe(1);
    expect(view.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(view.branch).toBe(branch);
    expect(view.baseBranch).toBe('master');
    expect(view.pushedAt).toBeGreaterThan(0);
    expect(view.updatedAt).toBeGreaterThan(0);

    // origin master 包含已提交与未提交两部分改动
    const originMaster = git(ctx.originDir, ['rev-parse', 'master']);
    expect(originMaster).toBe(view.commit);
    expect(git(ctx.repo, ['rev-parse', 'master'])).toBe(view.commit);
    expect(git(ctx.originDir, ['show', 'master:feature.txt'])).toBe('feature from task');
    expect(git(ctx.originDir, ['show', 'master:uncommitted.txt'])).toBe('uncommitted change');

    // 主仓在 master、工作树干净，HEAD 是 --no-ff 合并提交
    expect(git(ctx.repo, ['symbolic-ref', '--short', 'HEAD'])).toBe('master');
    expect(git(ctx.repo, ['status', '--porcelain'])).toBe('');
    const parents = git(ctx.repo, ['rev-list', '--parents', '-n', '1', 'master']).split(/\s+/);
    expect(parents).toHaveLength(3);
    expect(parents[1]).toBe(masterBefore);
    expect(git(ctx.repo, ['log', '-1', '--format=%s', 'master'])).toContain(`合并交付 ${taskShort}`);
    expect(git(ctx.repo, ['log', '-1', '--format=%s', parents[2]])).toContain(`验收交付 ${taskShort}`);
    expect(git(ctx.repo, ['rev-list', '--merges', '--count', 'master'])).toBe('1');

    // 清理：任务 worktree、分支、步骤 worktree、步骤分支、集成临时目录
    expect(fs.existsSync(wtDir)).toBe(false);
    expect(ctx.store.getWorktreeRecord(worktreeId)!.removedAt).not.toBeNull();
    expect(git(ctx.repo, ['branch', '--list', branch])).toBe('');
    expect(fs.existsSync(stepDir)).toBe(false);
    expect(git(ctx.repo, ['branch', '--list', stepBranch])).toBe('');
    expect(worktreeCount(ctx)).toBe(1);
    expect(integrationEntries(ctx)).toEqual([]);

    // 事件与状态通知
    const evs = eventsFor(ctx, task.id);
    expect(evs.some((e) => e.type === 'delivered' && e.status === 'done' && e.title === '自动交付完成')).toBe(true);
    expect(evs.some((e) => e.title === '自动交付：提交任务改动')).toBe(true);
    expect(evs.some((e) => e.title === '自动交付：合并到 master')).toBe(true);
    expect(evs.some((e) => e.title === '自动交付：推送到 origin/master')).toBe(true);
    expect(evs.some((e) => e.type === 'failure')).toBe(false);
    expect(ctx.changes.filter((id) => id === task.id).length).toBeGreaterThanOrEqual(4);
  });

  test('冲突：交付 failed 且不污染主仓与 base，修复后 retry 成功', async () => {
    const ctx = setup('conflict');
    writeRel(ctx.repo, 'shared.txt', 'line1\n');
    commitIn(ctx.repo, 'add shared');
    git(ctx.repo, ['push', '-q', 'origin', 'master']);

    const { task, wtDir, branch } = createWorktreeTask(ctx, 'task-conflict-01');
    writeRel(wtDir, 'shared.txt', 'task change\n');
    commitIn(wtDir, 'task edit shared');
    const taskTip = git(wtDir, ['rev-parse', 'HEAD']);

    // 另一任务已先把同一行改成别的内容并推送到 origin
    writeRel(ctx.repo, 'shared.txt', 'other task change\n');
    commitIn(ctx.repo, 'other task edit shared');
    git(ctx.repo, ['push', '-q', 'origin', 'master']);
    const masterBefore = git(ctx.repo, ['rev-parse', 'master']);
    const originBefore = git(ctx.originDir, ['rev-parse', 'master']);

    ctx.delivery.start(task.id);
    await ctx.delivery.waitForIdle(task.id);

    let view = ctx.delivery.getDelivery(task.id)!;
    expect(view.status).toBe('failed');
    expect(view.error).toContain('shared.txt');
    expect(view.error).toContain('合并到 master 发生冲突：shared.txt');
    expect(view.error).toContain('已通知总控在任务对话中自动处理');
    expect(view.error).toContain('未被改动');
    expect(view.error).not.toContain('需人工解决冲突后重试');
    expect(view.attempts).toBe(1);
    expect(view.pushedAt).toBeNull();
    expect(view.commit).toBeNull();

    // 主仓 master、origin、工作树、当前分支都未被改动
    expect(git(ctx.repo, ['rev-parse', 'master'])).toBe(masterBefore);
    expect(git(ctx.originDir, ['rev-parse', 'master'])).toBe(originBefore);
    expect(git(ctx.repo, ['status', '--porcelain'])).toBe('');
    expect(git(ctx.repo, ['symbolic-ref', '--short', 'HEAD'])).toBe('master');
    expect(readRel(ctx.repo, 'shared.txt')).toBe('other task change\n');
    // 任务分支 tip 未被改动，任务 worktree 保留且无冲突残留
    expect(git(ctx.repo, ['rev-parse', `refs/heads/${branch}`])).toBe(taskTip);
    expect(fs.existsSync(wtDir)).toBe(true);
    expect(git(wtDir, ['status', '--porcelain'])).toBe('');
    expect(fs.existsSync(path.join(wtDir, '.git', 'MERGE_HEAD'))).toBe(false);
    expect(worktreeCount(ctx)).toBe(2); // 主仓 + 任务 worktree；集成临时 worktree 已移除
    expect(integrationEntries(ctx)).toEqual([]);
    const failEv = eventsFor(ctx, task.id).find((e) => e.type === 'failure');
    expect(failEv).toBeTruthy();
    expect(failEv!.status).toBe('failed');
    expect(failEv!.detail).toContain('shared.txt');

    // 修复前重试：仍是 failed，attempts 递增
    const retry1 = ctx.delivery.retry(task.id);
    expect(retry1.started).toBe(true);
    expect(retry1.delivery?.status).toBe('pending');
    await ctx.delivery.waitForIdle(task.id);
    view = ctx.delivery.getDelivery(task.id)!;
    expect(view.status).toBe('failed');
    expect(view.attempts).toBe(2);
    expect(view.error).toContain('shared.txt');
    expect(view.error).toContain('已通知总控在任务对话中自动处理');
    expect(view.error).not.toContain('需人工解决冲突后重试');

    // 人工在任务 worktree 内合并 master 解决冲突
    const mergeTry = gitTry(wtDir, ['-c', 'commit.gpgsign=false', 'merge', '--no-edit', 'master']);
    expect(mergeTry.code).not.toBe(0);
    writeRel(wtDir, 'shared.txt', 'resolved combined change\n');
    commitIn(wtDir, 'resolve conflict with master');

    const retry2 = ctx.delivery.retry(task.id);
    expect(retry2.started).toBe(true);
    await ctx.delivery.waitForIdle(task.id);

    view = ctx.delivery.getDelivery(task.id)!;
    expect(view.status).toBe('done');
    expect(view.error).toBeNull();
    expect(view.pushedAt).toBeGreaterThan(0);
    expect(view.attempts).toBe(3);
    expect(git(ctx.originDir, ['show', 'master:shared.txt'])).toBe('resolved combined change');
    expect(git(ctx.repo, ['rev-parse', 'master'])).toBe(view.commit);
    expect(git(ctx.originDir, ['rev-parse', 'master'])).toBe(view.commit);
    expect(git(ctx.repo, ['status', '--porcelain'])).toBe('');
    expect(fs.existsSync(wtDir)).toBe(false);
    expect(git(ctx.repo, ['branch', '--list', branch])).toBe('');
    expect(worktreeCount(ctx)).toBe(1);

    // 已 done 的任务拒绝 retry（不抛错，返回 started:false 与原因）
    const retry3 = ctx.delivery.retry(task.id);
    expect(retry3.started).toBe(false);
    expect(retry3.delivery?.status).toBe('done');
    expect(retry3.reason).toContain('仅失败状态可重试');
    // 不存在的任务
    expect(ctx.delivery.retry('no-such-task').started).toBe(false);
    expect(ctx.delivery.getDelivery('no-such-task')).toBeNull();
  });

  describe('冲突回调 onMergeConflict', () => {
    test('回调收到完整 MergeConflictInfo，回调时交付已 failed，主仓/base/任务分支未被改动', async () => {
      const calls: Array<{
        taskId: string;
        info: MergeConflictInfo;
        statusAtCall: string | null;
        failuresAtCall: number;
        deliveredAtCall: number;
        integrationAtCall: string[];
        mergeHeadAtCall: boolean;
      }> = [];
      const ctx = setup('conflict-cb', {
        onMergeConflict: (taskId, info) => {
          calls.push({
            taskId,
            info: { ...info, conflictFiles: [...info.conflictFiles] },
            statusAtCall: ctx.delivery.getDelivery(taskId)?.status ?? null,
            failuresAtCall: eventsFor(ctx, taskId).filter((e) => e.type === 'failure').length,
            deliveredAtCall: eventsFor(ctx, taskId).filter((e) => e.type === 'delivered').length,
            integrationAtCall: integrationEntries(ctx),
            mergeHeadAtCall: fs.existsSync(path.join(ctx.repo, '.git', 'MERGE_HEAD')),
          });
        },
      });
      const { task, wtDir, branch, taskTip, masterBefore, originBefore } = seedMergeConflict(ctx, 'task-conflict-cb1');

      ctx.delivery.start(task.id);
      await ctx.delivery.waitForIdle(task.id);

      // 回调只触发一次，且 info 完整
      expect(calls).toHaveLength(1);
      const call = calls[0];
      expect(call.taskId).toBe(task.id);
      expect(call.info).toEqual({
        taskId: task.id,
        baseBranch: 'master',
        baseTip: masterBefore,
        taskBranch: branch,
        workDir: wtDir,
        taskTip,
        repoRoot: ctx.repo,
        conflictFiles: ['shared.txt'],
        // 基线相对任务分支多出的提交：另一个任务对 master 的提交（冲突上下文摘要）
        baseCommits: [
          {
            sha: git(ctx.repo, ['log', '-1', '--format=%h', masterBefore]),
            author: 'Starup Tester',
            subject: 'other task edit shared',
          },
        ],
        baseCommitCount: 1,
      });
      // 先 fail 再回调：回调发生时状态已落盘、失败事件已发出、没有 delivered、集成 worktree 已移除
      expect(call.statusAtCall).toBe('failed');
      expect(call.failuresAtCall).toBe(1);
      expect(call.deliveredAtCall).toBe(0);
      expect(call.integrationAtCall).toEqual([]);
      expect(call.mergeHeadAtCall).toBe(false);

      // 交付终态仍为 failed，文案为新文案
      const view = ctx.delivery.getDelivery(task.id)!;
      expect(view.status).toBe('failed');
      expect(view.attempts).toBe(1);
      expect(view.commit).toBeNull();
      expect(view.pushedAt).toBeNull();
      expect(view.error).toContain('合并到 master 发生冲突：shared.txt');
      expect(view.error).toContain('已通知总控在任务对话中自动处理');
      expect(view.error).not.toContain('需人工解决冲突后重试');

      // 主仓工作树、base、origin/base、任务分支 tip 均未被改动
      expect(git(ctx.repo, ['rev-parse', 'master'])).toBe(masterBefore);
      expect(git(ctx.originDir, ['rev-parse', 'master'])).toBe(originBefore);
      expect(git(ctx.repo, ['status', '--porcelain'])).toBe('');
      expect(git(ctx.repo, ['symbolic-ref', '--short', 'HEAD'])).toBe('master');
      expect(readRel(ctx.repo, 'shared.txt')).toBe('other task change\n');
      expect(git(ctx.repo, ['rev-parse', `refs/heads/${branch}`])).toBe(taskTip);
      expect(git(wtDir, ['rev-parse', 'HEAD'])).toBe(taskTip);
      expect(readRel(wtDir, 'shared.txt')).toBe('task change\n');
      expect(fs.existsSync(wtDir)).toBe(true);
      expect(git(wtDir, ['status', '--porcelain'])).toBe('');
      expect(fs.existsSync(path.join(wtDir, '.git', 'MERGE_HEAD'))).toBe(false);
      expect(worktreeCount(ctx)).toBe(2); // 主仓 + 任务 worktree；集成临时 worktree 已移除
      expect(integrationEntries(ctx)).toEqual([]);

      // 事件仍完整：恰好一条 failure，无 delivered
      const evs = eventsFor(ctx, task.id);
      expect(evs.filter((e) => e.type === 'failure')).toHaveLength(1);
      expect(evs.some((e) => e.type === 'delivered')).toBe(false);
    });

    test('回调抛错：交付仍为 failed、事件与仓库隔离不受影响，retry 再次冲突仍会通知', async () => {
      const seen: string[] = [];
      const ctx = setup('conflict-cb-throw', {
        onMergeConflict: (taskId) => {
          seen.push(taskId);
          throw new Error('总控回调炸了');
        },
      });
      const { task, wtDir, branch, taskTip, masterBefore, originBefore } = seedMergeConflict(ctx, 'task-conflict-cb2');

      ctx.delivery.start(task.id);
      await ctx.delivery.waitForIdle(task.id);

      expect(seen).toEqual([task.id]);
      let view = ctx.delivery.getDelivery(task.id)!;
      expect(view.status).toBe('failed');
      expect(view.attempts).toBe(1);
      expect(view.commit).toBeNull();
      expect(view.pushedAt).toBeNull();
      expect(view.error).toContain('合并到 master 发生冲突：shared.txt');
      expect(view.error).toContain('已通知总控在任务对话中自动处理');
      expect(view.error).not.toContain('需人工解决冲突后重试');
      expect(view.error).not.toContain('自动交付异常');
      expect(view.error).not.toContain('总控回调炸了');

      // 回调异常没有污染事件流：仍恰好一条正常的 failure 事件
      const evs = eventsFor(ctx, task.id);
      expect(evs.filter((e) => e.type === 'failure')).toHaveLength(1);
      expect(evs.some((e) => e.type === 'delivered')).toBe(false);
      expect(evs.some((e) => (e.detail || '').includes('总控回调炸了'))).toBe(false);

      // 仓库隔离仍然成立
      expect(git(ctx.repo, ['rev-parse', 'master'])).toBe(masterBefore);
      expect(git(ctx.originDir, ['rev-parse', 'master'])).toBe(originBefore);
      expect(git(ctx.repo, ['status', '--porcelain'])).toBe('');
      expect(git(ctx.repo, ['rev-parse', `refs/heads/${branch}`])).toBe(taskTip);
      expect(fs.existsSync(wtDir)).toBe(true);
      expect(git(wtDir, ['status', '--porcelain'])).toBe('');
      expect(worktreeCount(ctx)).toBe(2);
      expect(integrationEntries(ctx)).toEqual([]);

      // 回调异常不阻塞后续重试：再次冲突仍是 failed 并再次通知
      const retry = ctx.delivery.retry(task.id);
      expect(retry.started).toBe(true);
      await ctx.delivery.waitForIdle(task.id);
      view = ctx.delivery.getDelivery(task.id)!;
      expect(view.status).toBe('failed');
      expect(view.attempts).toBe(2);
      expect(view.error).toContain('合并到 master 发生冲突：shared.txt');
      expect(seen).toEqual([task.id, task.id]);
    });

    test('仅在合并冲突时触发：成功交付与非冲突失败都不调用回调', async () => {
      const calls: string[] = [];
      const ctx = setup('conflict-cb-none', {
        onMergeConflict: (taskId) => {
          calls.push(taskId);
        },
      });
      const ok = createWorktreeTask(ctx, 'task-nocb-0001');
      writeRel(ok.wtDir, 'ok.txt', 'no conflict\n');
      commitIn(ok.wtDir, 'ok change');
      ctx.delivery.start(ok.task.id);
      await ctx.delivery.waitForIdle(ok.task.id);
      expect(ctx.delivery.getDelivery(ok.task.id)!.status).toBe('done');
      expect(calls).toEqual([]);

      // 非冲突失败（未验收）同样不触发
      const unacc = createWorktreeTask(ctx, 'task-nocb-0002', { acceptedAt: null });
      ctx.delivery.start(unacc.task.id);
      await ctx.delivery.waitForIdle(unacc.task.id);
      expect(ctx.delivery.getDelivery(unacc.task.id)!.status).toBe('failed');
      expect(calls).toEqual([]);
    });
  });

  test('主仓不在 base 分支或有未提交改动：不破坏用户工作树，用 update-ref 推进 base', async () => {
    const ctx = setup('dirty');
    // 场景一：主仓切到 feature-local 且有已跟踪修改 + 未跟踪文件
    const t1 = createWorktreeTask(ctx, 'task-dirty-0001');
    writeRel(t1.wtDir, 'task-file.txt', 'from task one\n');
    commitIn(t1.wtDir, 'task one commit');
    git(ctx.repo, ['checkout', '-q', '-b', 'feature-local']);
    writeRel(ctx.repo, 'README.md', '# locally edited by user\n');
    writeRel(ctx.repo, 'notes-untracked.txt', 'keep me\n');

    ctx.delivery.start(t1.task.id);
    await ctx.delivery.waitForIdle(t1.task.id);
    const v1 = ctx.delivery.getDelivery(t1.task.id)!;
    expect(v1.status).toBe('done');
    expect(v1.error).toBeNull();
    expect(v1.commit).toMatch(/^[0-9a-f]{40}$/);
    // base 分支前进并已推送
    expect(git(ctx.repo, ['rev-parse', 'master'])).toBe(v1.commit);
    expect(git(ctx.originDir, ['rev-parse', 'master'])).toBe(v1.commit);
    expect(git(ctx.repo, ['show', 'master:task-file.txt'])).toBe('from task one');
    // 用户当前分支与未提交改动完好保留
    expect(git(ctx.repo, ['symbolic-ref', '--short', 'HEAD'])).toBe('feature-local');
    expect(readRel(ctx.repo, 'README.md')).toBe('# locally edited by user\n');
    expect(readRel(ctx.repo, 'notes-untracked.txt')).toBe('keep me\n');
    const status1 = git(ctx.repo, ['status', '--porcelain']);
    expect(status1).toContain('README.md');
    expect(status1).toContain('notes-untracked.txt');
    // 任务 worktree 与分支仍被清理
    expect(fs.existsSync(t1.wtDir)).toBe(false);
    expect(git(ctx.repo, ['branch', '--list', t1.branch])).toBe('');
    expect(git(ctx.repo, ['branch', '--list', 'feature-local'])).toContain('feature-local');

    // 场景二：主仓就在 master 但工作树脏（README 的未提交修改与任务改动无关）
    git(ctx.repo, ['checkout', '-q', '-f', 'master']);
    fs.rmSync(path.join(ctx.repo, 'notes-untracked.txt'), { force: true });
    expect(git(ctx.repo, ['status', '--porcelain'])).toBe('');
    const t2 = createWorktreeTask(ctx, 'task-dirty-0002');
    writeRel(t2.wtDir, 'second.txt', 'from task two\n');
    commitIn(t2.wtDir, 'task two commit');
    writeRel(ctx.repo, 'README.md', '# dirty on master\n');

    ctx.delivery.start(t2.task.id);
    await ctx.delivery.waitForIdle(t2.task.id);
    const v2 = ctx.delivery.getDelivery(t2.task.id)!;
    expect(v2.status).toBe('done');
    expect(v2.error).toBeNull();
    expect(git(ctx.repo, ['rev-parse', 'master'])).toBe(v2.commit);
    expect(git(ctx.originDir, ['rev-parse', 'master'])).toBe(v2.commit);
    expect(git(ctx.originDir, ['show', 'master:second.txt'])).toBe('from task two');
    // 未提交修改仍在，且 master 上的 README 仍是原始版本
    expect(git(ctx.repo, ['symbolic-ref', '--short', 'HEAD'])).toBe('master');
    expect(readRel(ctx.repo, 'README.md')).toBe('# dirty on master\n');
    expect(git(ctx.repo, ['show', 'master:README.md'])).toBe('# delivery fixture');
    // update-ref 不触碰工作树：用户改动保留；新提交里的 second.txt 未在脏工作树落地，
    // 因此 index 相对新 HEAD 显示为未暂存的删除（D），由用户后续 checkout/reset 同步。
    const status2 = git(ctx.repo, ['status', '--porcelain']);
    expect(status2).toContain('README.md');
    expect(status2).toContain('D  second.txt');
    expect(fs.existsSync(path.join(ctx.repo, 'second.txt'))).toBe(false);
    expect(fs.existsSync(path.join(ctx.repo, 'README.md'))).toBe(true);
    expect(fs.existsSync(t2.wtDir)).toBe(false);
    expect(git(ctx.repo, ['branch', '--list', t2.branch])).toBe('');
    expect(eventsFor(ctx, t1.task.id).concat(eventsFor(ctx, t2.task.id)).some((e) => e.type === 'failure')).toBe(false);
  });

  test('并发：两个任务同时验收交付都成功，master 历史串行包含两者，无关任务 worktree 不受影响', async () => {
    const ctx = setup('concurrent');
    const a = createWorktreeTask(ctx, 'task-aaaa-0001');
    const b = createWorktreeTask(ctx, 'task-bbbb-0001');
    const c = createWorktreeTask(ctx, 'task-cccc-0001');
    writeRel(a.wtDir, 'a.txt', 'from A\n');
    commitIn(a.wtDir, 'a commit');
    writeRel(b.wtDir, 'b.txt', 'from B\n');
    commitIn(b.wtDir, 'b commit');
    writeRel(b.wtDir, 'b-uncommitted.txt', 'from B uncommitted\n');
    const cTip = git(c.wtDir, ['rev-parse', 'HEAD']);

    ctx.delivery.start(a.task.id);
    ctx.delivery.start(b.task.id);
    // 两个都启动后再重复 start 一次（幂等）
    ctx.delivery.start(a.task.id);
    ctx.delivery.start(b.task.id);
    await Promise.all([ctx.delivery.waitForIdle(a.task.id), ctx.delivery.waitForIdle(b.task.id)]);

    const va = ctx.delivery.getDelivery(a.task.id)!;
    const vb = ctx.delivery.getDelivery(b.task.id)!;
    expect(va.status).toBe('done');
    expect(vb.status).toBe('done');
    expect(va.error).toBeNull();
    expect(vb.error).toBeNull();
    expect(va.attempts).toBe(1);
    expect(vb.attempts).toBe(1);
    expect(va.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(vb.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(va.commit).not.toBe(vb.commit);
    expect(va.pushedAt).toBeGreaterThan(0);
    expect(vb.pushedAt).toBeGreaterThan(0);

    // origin 与本地 master 一致，包含两个任务的全部改动
    const finalMaster = git(ctx.originDir, ['rev-parse', 'master']);
    expect(git(ctx.repo, ['rev-parse', 'master'])).toBe(finalMaster);
    expect(git(ctx.originDir, ['show', 'master:a.txt'])).toBe('from A');
    expect(git(ctx.originDir, ['show', 'master:b.txt'])).toBe('from B');
    expect(git(ctx.originDir, ['show', 'master:b-uncommitted.txt'])).toBe('from B uncommitted');
    // 两个交付的合并提交都是最终 master 的祖先且互不相同（串行合并，不丢提交）
    for (const sha of [va.commit!, vb.commit!]) {
      expect(gitTry(ctx.originDir, ['merge-base', '--is-ancestor', sha, 'master']).code).toBe(0);
    }
    expect(git(ctx.repo, ['rev-list', '--merges', '--count', 'master'])).toBe('2');
    const subjects = git(ctx.repo, ['log', '--format=%s', 'master']);
    expect(subjects).toContain('task-aaa');
    expect(subjects).toContain('task-bbb');

    // 没有 index.lock / ENOENT 类失败
    expect(ctx.events.filter((x) => x.e.type === 'failure')).toEqual([]);
    expect(fs.existsSync(path.join(git(ctx.repo, ['rev-parse', '--path-format=absolute', '--git-common-dir']), 'index.lock'))).toBe(false);

    // A/B 的 worktree 与分支已清理；未参与交付的 C 完好保留
    expect(fs.existsSync(a.wtDir)).toBe(false);
    expect(fs.existsSync(b.wtDir)).toBe(false);
    expect(git(ctx.repo, ['branch', '--list', a.branch])).toBe('');
    expect(git(ctx.repo, ['branch', '--list', b.branch])).toBe('');
    expect(fs.existsSync(c.wtDir)).toBe(true);
    expect(git(ctx.repo, ['rev-parse', `refs/heads/${c.branch}`])).toBe(cTip);
    expect(git(c.wtDir, ['status', '--porcelain'])).toBe('');
    const wtList = git(ctx.repo, ['worktree', 'list', '--porcelain']);
    expect(wtList).toContain('wt-task-cccc-0001');
    expect(wtList).not.toContain('wt-task-aaaa-0001');
    expect(wtList).not.toContain('wt-task-bbbb-0001');
    expect(git(ctx.repo, ['status', '--porcelain'])).toBe('');
    expect(integrationEntries(ctx)).toEqual([]);
  });

  test('推送失败：failed 且本地已合并；恢复远端后 retry 幂等复用 merge commit 并推送成功', async () => {
    const ctx = setup('pushfail');
    const { task, wtDir, branch } = createWorktreeTask(ctx, 'task-push-0001');
    writeRel(wtDir, 'p.txt', 'push me\n');
    commitIn(wtDir, 'task change');
    const realOrigin = git(ctx.repo, ['remote', 'get-url', 'origin']);
    const brokenUrl = path.join(ctx.dir, 'no-such-origin.git');
    git(ctx.repo, ['remote', 'set-url', 'origin', brokenUrl]);

    ctx.delivery.start(task.id);
    await ctx.delivery.waitForIdle(task.id);

    let view = ctx.delivery.getDelivery(task.id)!;
    expect(view.status).toBe('failed');
    expect(view.error).toContain('推送失败');
    expect(view.error).toContain('重试');
    expect(view.pushedAt).toBeNull();
    const localMaster = git(ctx.repo, ['rev-parse', 'master']);
    expect(view.commit).toBe(localMaster);
    expect(git(ctx.repo, ['rev-list', '--merges', '--count', 'master'])).toBe('1');
    expect(git(ctx.repo, ['show', 'master:p.txt'])).toBe('push me');
    expect(git(ctx.repo, ['status', '--porcelain'])).toBe('');
    // origin 未收到推送；任务 worktree 在失败时不清理
    expect(git(ctx.originDir, ['rev-parse', 'master'])).not.toBe(localMaster);
    expect(fs.existsSync(wtDir)).toBe(true);
    expect(git(ctx.repo, ['branch', '--list', branch])).not.toBe('');
    expect(integrationEntries(ctx)).toEqual([]);
    expect(worktreeCount(ctx)).toBe(2);
    // fetch 失败不致命，记一条提示
    expect(eventsFor(ctx, task.id).some((e) => e.type === 'info' && /fetch origin 失败/.test(e.detail || ''))).toBe(true);
    const failEv = eventsFor(ctx, task.id).find((e) => e.type === 'failure');
    expect(failEv?.detail).toContain('合并结果已保存在本地 master');

    // 恢复远端 URL 后重试
    git(ctx.repo, ['remote', 'set-url', 'origin', realOrigin]);
    const retry = ctx.delivery.retry(task.id);
    expect(retry.started).toBe(true);
    expect(retry.delivery?.attempts).toBe(2);
    await ctx.delivery.waitForIdle(task.id);

    view = ctx.delivery.getDelivery(task.id)!;
    expect(view.status).toBe('done');
    expect(view.error).toBeNull();
    expect(view.pushedAt).toBeGreaterThan(0);
    expect(view.attempts).toBe(2);
    // 没有重复 merge：同一 merge commit、merge 数量仍为 1、master 未移动
    expect(view.commit).toBe(localMaster);
    expect(git(ctx.repo, ['rev-parse', 'master'])).toBe(localMaster);
    expect(git(ctx.repo, ['rev-list', '--merges', '--count', 'master'])).toBe('1');
    expect(git(ctx.originDir, ['rev-parse', 'master'])).toBe(localMaster);
    expect(git(ctx.originDir, ['show', 'master:p.txt'])).toBe('push me');
    // done 后清理完成
    expect(fs.existsSync(wtDir)).toBe(false);
    expect(git(ctx.repo, ['branch', '--list', branch])).toBe('');
    expect(worktreeCount(ctx)).toBe(1);
    expect(integrationEntries(ctx)).toEqual([]);
    expect(eventsFor(ctx, task.id).some((e) => e.type === 'delivered' && e.status === 'done')).toBe(true);
  });

  test('无远端：合并到本地 master 后 done，不抛错；无改动或已合并：skipped；未验收 start 失败', async () => {
    // a) 无远端
    const ctx = setup('noremote', { remote: false });
    const t = createWorktreeTask(ctx, 'task-local-0001');
    writeRel(t.wtDir, 'local.txt', 'local only\n');
    commitIn(t.wtDir, 'local change');
    const masterBefore = git(ctx.repo, ['rev-parse', 'master']);
    ctx.delivery.start(t.task.id);
    await ctx.delivery.waitForIdle(t.task.id);
    const view = ctx.delivery.getDelivery(t.task.id)!;
    expect(view.status).toBe('done');
    expect(view.error).toBeNull();
    expect(view.pushedAt).toBeNull();
    expect(view.commit).toBe(git(ctx.repo, ['rev-parse', 'master']));
    expect(view.commit).not.toBe(masterBefore);
    expect(git(ctx.repo, ['show', 'master:local.txt'])).toBe('local only');
    expect(git(ctx.repo, ['rev-list', '--merges', '--count', 'master'])).toBe('1');
    const delivered = eventsFor(ctx, t.task.id).find((e) => e.type === 'delivered');
    expect(delivered?.detail).toContain('未配置远端');
    expect(delivered?.detail).toContain('仅合并到本地 master');
    expect(eventsFor(ctx, t.task.id).some((e) => e.type === 'failure')).toBe(false);
    expect(fs.existsSync(t.wtDir)).toBe(false);
    expect(git(ctx.repo, ['branch', '--list', t.branch])).toBe('');
    expect(worktreeCount(ctx)).toBe(1);

    // b) 有远端但无改动 → skipped
    const ctx2 = setup('nochange');
    const t1 = createWorktreeTask(ctx2, 'task-noop-0001');
    const originBefore = git(ctx2.originDir, ['rev-parse', 'master']);
    ctx2.delivery.start(t1.task.id);
    await ctx2.delivery.waitForIdle(t1.task.id);
    let v = ctx2.delivery.getDelivery(t1.task.id)!;
    expect(v.status).toBe('skipped');
    expect(v.error).toBeNull();
    expect(v.pushedAt).toBeNull();
    expect(v.commit).toBeNull();
    expect(v.attempts).toBe(1);
    expect(v.branch).toBe(t1.branch);
    expect(v.baseBranch).toBe('master');
    expect(git(ctx2.originDir, ['rev-parse', 'master'])).toBe(originBefore);
    expect(git(ctx2.repo, ['rev-parse', 'master'])).toBe(originBefore);
    const skipEv = eventsFor(ctx2, t1.task.id).find((e) => e.title === '无改动无需交付');
    expect(skipEv).toBeTruthy();
    expect(skipEv!.type).toBe('info');
    expect(skipEv!.status).toBe('done');
    expect(eventsFor(ctx2, t1.task.id).some((e) => e.type === 'failure')).toBe(false);
    // skipped 不清理 worktree
    expect(fs.existsSync(t1.wtDir)).toBe(true);
    // skipped 之后 start 不再重跑
    ctx2.delivery.start(t1.task.id);
    await new Promise((r) => setTimeout(r, 30));
    expect(ctx2.delivery.getDelivery(t1.task.id)!.attempts).toBe(1);

    // c) 分支已被合入 master 且无新提交 → skipped
    const t2 = createWorktreeTask(ctx2, 'task-noop-0002');
    writeRel(t2.wtDir, 'merged.txt', 'merged earlier\n');
    commitIn(t2.wtDir, 'merged change');
    git(ctx2.repo, ['-c', 'commit.gpgsign=false', 'merge', '-q', '--no-ff', '--no-edit', t2.branch]);
    ctx2.delivery.start(t2.task.id);
    await ctx2.delivery.waitForIdle(t2.task.id);
    v = ctx2.delivery.getDelivery(t2.task.id)!;
    expect(v.status).toBe('skipped');
    expect(v.error).toBeNull();

    // d) 未验收通过的任务：start 记 failed，retry 拒绝并说明原因
    const t3 = createWorktreeTask(ctx2, 'task-unacc-0001', { acceptedAt: null });
    ctx2.delivery.start(t3.task.id);
    await ctx2.delivery.waitForIdle(t3.task.id);
    v = ctx2.delivery.getDelivery(t3.task.id)!;
    expect(v.status).toBe('failed');
    expect(v.error).toContain('尚未验收通过');
    expect(v.attempts).toBe(1);
    const rt = ctx2.delivery.retry(t3.task.id);
    expect(rt.started).toBe(false);
    expect(rt.delivery?.status).toBe('failed');
    expect(rt.reason).toContain('尚未验收通过');
    // 未验收任务没有产生提交：master 仍等于 t2 手动合并后的 tip
    expect(git(ctx2.repo, ['branch', '--list', t3.branch])).not.toBe('');
  });
});

describe('验收后自动交付（direct 模式与存储）', () => {
  test('direct 模式：提交 + 推送到当前分支；无改动任务 skipped', async () => {
    const ctx = setup('direct');
    const task = createDirectTask(ctx, 'task-direct-0001');
    writeRel(ctx.repo, 'direct-committed.txt', 'committed\n');
    commitIn(ctx.repo, 'direct committed change');
    writeRel(ctx.repo, 'direct-uncommitted.txt', 'uncommitted\n');
    const headBefore = git(ctx.repo, ['rev-parse', 'HEAD']);

    ctx.delivery.start(task.id);
    await ctx.delivery.waitForIdle(task.id);
    const view = ctx.delivery.getDelivery(task.id)!;
    expect(view.status).toBe('done');
    expect(view.error).toBeNull();
    expect(view.pushedAt).toBeGreaterThan(0);
    expect(view.attempts).toBe(1);
    expect(view.branch).toBe('master');
    expect(view.baseBranch).toBe('master');
    const headAfter = git(ctx.repo, ['rev-parse', 'HEAD']);
    expect(view.commit).toBe(headAfter);
    expect(headAfter).not.toBe(headBefore);
    // 工作树干净；未提交改动被补提交；没有多余 merge commit
    expect(git(ctx.repo, ['status', '--porcelain'])).toBe('');
    expect(git(ctx.repo, ['log', '-1', '--format=%s'])).toContain('验收交付 task-dir');
    expect(git(ctx.repo, ['rev-list', '--merges', '--count', 'master'])).toBe('0');
    expect(git(ctx.repo, ['log', '--format=%s', '-2'])).toContain('direct committed change');
    // 已推送到 origin
    expect(git(ctx.originDir, ['rev-parse', 'master'])).toBe(headAfter);
    expect(git(ctx.originDir, ['show', 'master:direct-committed.txt'])).toBe('committed');
    expect(git(ctx.originDir, ['show', 'master:direct-uncommitted.txt'])).toBe('uncommitted');
    expect(eventsFor(ctx, task.id).some((e) => e.type === 'delivered' && e.status === 'done')).toBe(true);

    // 第二个 direct 任务：无任何改动 → skipped，不重复推送
    const task2 = createDirectTask(ctx, 'task-direct-0002');
    const originBefore = git(ctx.originDir, ['rev-parse', 'master']);
    ctx.delivery.start(task2.id);
    await ctx.delivery.waitForIdle(task2.id);
    const v2 = ctx.delivery.getDelivery(task2.id)!;
    expect(v2.status).toBe('skipped');
    expect(v2.error).toBeNull();
    expect(v2.pushedAt).toBeNull();
    expect(v2.commit).toBeNull();
    expect(git(ctx.originDir, ['rev-parse', 'master'])).toBe(originBefore);
    expect(eventsFor(ctx, task2.id).some((e) => e.type === 'failure')).toBe(false);
  });

  test('direct 模式推送失败：提交保留在本地，重试成功且不重复提交', async () => {
    const ctx = setup('directfail');
    const task = createDirectTask(ctx, 'task-direct-fail');
    writeRel(ctx.repo, 'df.txt', 'hello\n');
    commitIn(ctx.repo, 'df commit');
    writeRel(ctx.repo, 'df2.txt', 'uncommitted before delivery\n');
    const realOrigin = git(ctx.repo, ['remote', 'get-url', 'origin']);
    git(ctx.repo, ['remote', 'set-url', 'origin', path.join(ctx.dir, 'missing-origin.git')]);

    ctx.delivery.start(task.id);
    await ctx.delivery.waitForIdle(task.id);
    let view = ctx.delivery.getDelivery(task.id)!;
    expect(view.status).toBe('failed');
    expect(view.error).toContain('推送失败');
    const head1 = git(ctx.repo, ['rev-parse', 'HEAD']);
    expect(view.commit).toBe(head1);
    expect(git(ctx.originDir, ['rev-parse', 'master'])).not.toBe(head1);

    git(ctx.repo, ['remote', 'set-url', 'origin', realOrigin]);
    const retry = ctx.delivery.retry(task.id);
    expect(retry.started).toBe(true);
    await ctx.delivery.waitForIdle(task.id);
    view = ctx.delivery.getDelivery(task.id)!;
    expect(view.status).toBe('done');
    expect(view.error).toBeNull();
    expect(view.pushedAt).toBeGreaterThan(0);
    expect(view.commit).toBe(head1);
    expect(git(ctx.repo, ['rev-parse', 'HEAD'])).toBe(head1);
    // init + df commit + 交付补提交 = 3；重试不会新增提交
    expect(git(ctx.repo, ['rev-list', '--count', 'master'])).toBe('3');
    expect(git(ctx.originDir, ['rev-parse', 'master'])).toBe(head1);
    expect(git(ctx.originDir, ['show', 'master:df.txt'])).toBe('hello');
    expect(git(ctx.originDir, ['show', 'master:df2.txt'])).toBe('uncommitted before delivery');
  });

  test('task_deliveries 持久化、读版本失效、视图映射、重启收口与删除清理', async () => {
    const ctx = setup('persist');
    const before = ctx.store.readVersion;
    ctx.store.upsertTaskDelivery({
      taskId: 't1',
      status: 'merging',
      commit: null,
      branch: 'starup/x',
      baseBranch: 'master',
      error: null,
      attempts: 2,
      pushedAt: null,
      updatedAt: 111,
    });
    expect(ctx.store.readVersion).toBeGreaterThan(before);
    const row = ctx.store.getTaskDelivery('t1')!;
    expect(row).toMatchObject({
      taskId: 't1',
      status: 'merging',
      commit: null,
      branch: 'starup/x',
      baseBranch: 'master',
      error: null,
      attempts: 2,
      pushedAt: null,
      updatedAt: 111,
    });
    expect(toDeliveryView(row)).toEqual({
      status: 'merging',
      commit: null,
      pushedAt: null,
      error: null,
      attempts: 2,
      branch: 'starup/x',
      baseBranch: 'master',
      updatedAt: 111,
    });
    expect(toDeliveryView(null)).toBeNull();
    expect(ctx.store.listTaskDeliveries().map((r) => r.taskId)).toEqual(['t1']);

    // upsert 更新
    ctx.store.upsertTaskDelivery({ ...row, status: 'done', commit: 'abc123', pushedAt: 222, error: null, updatedAt: 333 });
    const done = ctx.store.getTaskDelivery('t1')!;
    expect(done.status).toBe('done');
    expect(done.commit).toBe('abc123');
    expect(done.pushedAt).toBe(222);
    expect(done.attempts).toBe(2);
    expect(ctx.store.listTaskDeliveries()).toHaveLength(1);

    // 重启收口：新 Manager 构造时把进行中状态标为 failed（保留 commit/attempts），终态不动
    ctx.store.upsertTaskDelivery({
      taskId: 't2',
      status: 'pushing',
      commit: 'def456',
      branch: 'starup/y',
      baseBranch: 'master',
      error: null,
      attempts: 1,
      pushedAt: null,
      updatedAt: 5,
    });
    ctx.store.upsertTaskDelivery({
      taskId: 't3',
      status: 'skipped',
      commit: null,
      branch: null,
      baseBranch: 'master',
      error: null,
      attempts: 1,
      pushedAt: null,
      updatedAt: 6,
    });
    const dm2 = new DeliveryManager({ store: ctx.store });
    const t2 = dm2.getDelivery('t2')!;
    expect(t2.status).toBe('failed');
    expect(t2.error).toContain('未完成');
    expect(t2.error).toContain('重试');
    expect(t2.commit).toBe('def456');
    expect(t2.attempts).toBe(1);
    expect(t2.pushedAt).toBeNull();
    expect(ctx.store.getTaskDelivery('t1')!.status).toBe('done');
    expect(dm2.getDelivery('t3')!.status).toBe('skipped');
    expect(dm2.getDelivery('missing')).toBeNull();
    expect(dm2.isRunning('t2')).toBe(false);
    await dm2.waitForIdle();

    // 删除会话时一并删除交付记录
    const task = createDirectTask(ctx, 'task-cleanup-01');
    ctx.store.upsertTaskDelivery({
      taskId: task.id,
      status: 'done',
      commit: 'x',
      branch: null,
      baseBranch: 'master',
      error: null,
      attempts: 1,
      pushedAt: 1,
      updatedAt: 1,
    });
    expect(ctx.store.getTaskDelivery(task.id)).not.toBeNull();
    ctx.store.deleteSession(task.id);
    expect(ctx.store.getTaskDelivery(task.id)).toBeNull();
  });
});
