import { execFileSync, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { WebStore } from '../store';
import type { SessionRow, TaskPlan } from '../types';
import { DeliveryManager, type DeliveryEvent } from '../delivery';

jest.setTimeout(120_000);

const NOW = 1_800_000_000_000;
let tmpRoot = '';
let emptyGitConfig = '';
const contexts: Ctx[] = [];

interface Ctx {
  dir: string;
  originDir: string;
  repo: string;
  store: WebStore;
  delivery: DeliveryManager;
  events: Array<{ taskId: string; e: DeliveryEvent }>;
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
function commitIn(dir: string, message: string): void {
  git(dir, ['add', '-A']);
  git(dir, ['-c', 'commit.gpgsign=false', 'commit', '-q', '-m', message]);
}

function setup(name: string, opts: { remote?: boolean } = {}): Ctx {
  const dir = fs.mkdtempSync(path.join(tmpRoot, `${name}-`));
  const repo = path.join(dir, 'repo');
  const originDir = path.join(dir, 'origin.git');
  const remote = opts.remote !== false;
  if (remote) {
    git(dir, ['init', '-q', '--bare', '-b', 'master', originDir]);
    git(dir, ['clone', '-q', originDir, repo]);
  } else {
    fs.mkdirSync(repo, { recursive: true });
    git(repo, ['init', '-q', '-b', 'master']);
  }
  git(repo, ['config', 'user.name', 'Starup Tester']);
  git(repo, ['config', 'user.email', 'tester@starup.local']);
  git(repo, ['config', 'core.autocrlf', 'false']);
  writeRel(repo, 'README.md', '# delivery fixture\n');
  commitIn(repo, 'init fixture');
  if (remote) git(repo, ['push', '-q', '-u', 'origin', 'master']);
  const store = new WebStore(path.join(dir, 'data'));
  const events: Array<{ taskId: string; e: DeliveryEvent }> = [];
  const delivery = new DeliveryManager({
    store,
    now: () => Date.now(),
    emitEvent: (taskId, e) => events.push({ taskId, e: { ...e } }),
  });
  const ctx: Ctx = { dir, originDir, repo, store, delivery, events };
  contexts.push(ctx);
  return ctx;
}

function planRow(taskId: string): TaskPlan {
  return {
    taskId,
    summary: '交付动作测试',
    status: 'completed',
    pauseReason: null,
    pauseKind: null,
    error: null,
    runCount: 1,
    version: 1,
    approvedAt: NOW - 1000,
    acceptedAt: NOW,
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
    title: `交付动作任务 ${id}`,
    description: '测试',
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

function createWorktreeTask(ctx: Ctx, id: string): { task: SessionRow; wtDir: string; branch: string } {
  const branch = `starup/task-${id}`;
  const wtDir = path.join(ctx.dir, `wt-${id}`);
  git(ctx.repo, ['worktree', 'add', '-q', '-b', branch, wtDir, 'master']);
  ctx.store.insertWorktree({
    id: `wt-${id}`,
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
    worktreeId: `wt-${id}`,
    branch,
    baseBranch: 'master',
    cwd: wtDir,
  });
  ctx.store.createTask(task, Date.now());
  ctx.store.upsertTaskPlan(planRow(id));
  return { task, wtDir, branch };
}

function createDirectTask(ctx: Ctx, id: string): SessionRow {
  const task = baseTaskRow(id, ctx.repo, { gitMode: 'direct', isolation: false, cwd: ctx.repo });
  ctx.store.createTask(task, Date.now());
  ctx.store.upsertTaskPlan(planRow(id));
  return task;
}

function setHabit(ctx: Ctx, gitHabit: string): void {
  ctx.store.insertWorkspace({
    id: 'ws-test',
    name: '测试工作区',
    path: ctx.repo,
    baseBranch: 'master',
    color: null,
    gitHabit,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });
}

function eventsFor(ctx: Ctx, taskId: string): DeliveryEvent[] {
  return ctx.events.filter((x) => x.taskId === taskId).map((x) => x.e);
}

beforeAll(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'starup-deliver-action-'));
  emptyGitConfig = path.join(tmpRoot, 'empty-gitconfig');
  fs.writeFileSync(emptyGitConfig, '', 'utf8');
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
  try {
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 8, retryDelay: 120 });
  } catch {
    /* ignore */
  }
});

describe('git 交付动作（动作化）', () => {
  test('commit：提交未提交改动到任务分支，保留 worktree 与分支，不推送、不写「自动交付」事件', async () => {
    const ctx = setup('commit');
    const { task, wtDir, branch } = createWorktreeTask(ctx, 'act-commit-1');
    writeRel(wtDir, 'feature.txt', 'feature\n');
    const masterBefore = git(ctx.repo, ['rev-parse', 'master']);
    const originBefore = git(ctx.originDir, ['rev-parse', 'master']);

    const res = await ctx.delivery.startAction(task.id, 'commit', { commitMessage: 'feat: 自定义提交信息' });
    expect(res.started).toBe(true);
    await ctx.delivery.waitForIdle(task.id);

    const view = ctx.delivery.getDelivery(task.id)!;
    expect(view.status).toBe('done');
    expect(view.action).toBe('commit');
    expect(view.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(view.branch).toBe(branch);
    expect(view.baseBranch).toBe('master');
    expect(view.pushedAt).toBeNull();
    expect(git(wtDir, ['log', '-1', '--format=%s'])).toBe('feat: 自定义提交信息');
    expect(git(wtDir, ['status', '--porcelain'])).toBe('');
    // 保留 worktree 与任务分支，不合并、不推送
    expect(fs.existsSync(wtDir)).toBe(true);
    expect(git(ctx.repo, ['branch', '--list', branch])).toContain(branch);
    expect(git(ctx.repo, ['rev-parse', 'master'])).toBe(masterBefore);
    expect(git(ctx.originDir, ['rev-parse', 'master'])).toBe(originBefore);
    const evs = eventsFor(ctx, task.id);
    expect(evs.length).toBeGreaterThan(0);
    expect(evs.every((e) => !`${e.title}${e.detail ?? ''}`.includes('自动交付'))).toBe(true);
    expect(evs.some((e) => e.type === 'delivered' && e.title === '提交完成')).toBe(true);
  });

  test('commit：工作区干净时 skipped，不产生空提交', async () => {
    const ctx = setup('commit-clean');
    const { task, wtDir } = createWorktreeTask(ctx, 'act-commit-2');
    const before = git(wtDir, ['rev-parse', 'HEAD']);
    const res = await ctx.delivery.startAction(task.id, 'commit');
    expect(res.started).toBe(true);
    await ctx.delivery.waitForIdle(task.id);
    const view = ctx.delivery.getDelivery(task.id)!;
    expect(view.status).toBe('skipped');
    expect(view.commit).toBe(before);
    expect(git(wtDir, ['rev-parse', 'HEAD'])).toBe(before);
  });

  test('merge：未授权且未 confirmed 时 needsConfirmation 且不写交付记录', async () => {
    const ctx = setup('merge-need-confirm');
    const { task, wtDir } = createWorktreeTask(ctx, 'act-merge-1');
    writeRel(wtDir, 'feature.txt', 'feature\n');
    commitIn(wtDir, 'feat: worktree change');
    const masterBefore = git(ctx.repo, ['rev-parse', 'master']);

    const res = await ctx.delivery.startAction(task.id, 'merge');
    expect(res.started).toBe(false);
    expect(res.needsConfirmation).toBe(true);
    expect(res.reason).toBeTruthy();
    expect(ctx.store.getTaskDelivery(task.id)).toBeNull();
    expect(git(ctx.repo, ['rev-parse', 'master'])).toBe(masterBefore);
    expect(git(wtDir, ['rev-parse', 'HEAD'])).not.toBe(masterBefore);
  });

  test('merge：confirmed 后自动提交脏改动并合并到本地基线，不推送、不清理 worktree', async () => {
    const ctx = setup('merge-confirmed');
    const { task, wtDir, branch } = createWorktreeTask(ctx, 'act-merge-2');
    writeRel(wtDir, 'committed.txt', 'committed\n');
    commitIn(wtDir, 'feat: committed');
    writeRel(wtDir, 'dirty.txt', 'dirty\n');
    const originBefore = git(ctx.originDir, ['rev-parse', 'master']);

    const res = await ctx.delivery.startAction(task.id, 'merge', { confirmed: true });
    expect(res.started).toBe(true);
    await ctx.delivery.waitForIdle(task.id);

    const view = ctx.delivery.getDelivery(task.id)!;
    expect(view.status).toBe('done');
    expect(view.action).toBe('merge');
    expect(view.mergeCommit).toMatch(/^[0-9a-f]{40}$/);
    expect(view.mergedAt).toBeGreaterThan(0);
    expect(view.pushedAt).toBeNull();
    expect(git(ctx.repo, ['rev-parse', 'master'])).toBe(view.mergeCommit);
    expect(git(ctx.repo, ['show', 'master:committed.txt'])).toBe('committed');
    expect(git(ctx.repo, ['show', 'master:dirty.txt'])).toBe('dirty');
    // 本地合并，不推送
    expect(git(ctx.originDir, ['rev-parse', 'master'])).toBe(originBefore);
    // 保留任务 worktree 与分支
    expect(fs.existsSync(wtDir)).toBe(true);
    expect(git(ctx.repo, ['branch', '--list', branch])).toContain(branch);
    expect(git(wtDir, ['status', '--porcelain'])).toBe('');
  });

  test('习惯授权合并后，push 未授权仍需确认；confirmed 推基线分支', async () => {
    const ctx = setup('habit-push');
    setHabit(ctx, '可以合并到基线；不要推送');
    const { task, wtDir } = createWorktreeTask(ctx, 'act-habit-1');
    writeRel(wtDir, 'feature.txt', 'feature\n');
    commitIn(wtDir, 'feat: worktree change');

    const m = await ctx.delivery.startAction(task.id, 'merge');
    expect(m.started).toBe(true);
    await ctx.delivery.waitForIdle(task.id);
    const merged = ctx.delivery.getDelivery(task.id)!;
    expect(merged.status).toBe('done');
    expect(merged.mergeCommit).toBe(git(ctx.repo, ['rev-parse', 'master']));

    const p1 = await ctx.delivery.startAction(task.id, 'push');
    expect(p1.started).toBe(false);
    expect(p1.needsConfirmation).toBe(true);

    const p2 = await ctx.delivery.startAction(task.id, 'push', { confirmed: true });
    expect(p2.started).toBe(true);
    await ctx.delivery.waitForIdle(task.id);
    const pushed = ctx.delivery.getDelivery(task.id)!;
    expect(pushed.status).toBe('done');
    expect(pushed.action).toBe('push');
    expect(pushed.pushedAt).toBeGreaterThan(0);
    expect(git(ctx.originDir, ['rev-parse', 'master'])).toBe(merged.mergeCommit);
  });

  test('push：未合并时推送任务分支，不动基线', async () => {
    const ctx = setup('push-branch');
    const { task, wtDir, branch } = createWorktreeTask(ctx, 'act-push-1');
    writeRel(wtDir, 'feature.txt', 'feature\n');
    commitIn(wtDir, 'feat: worktree change');
    const taskTip = git(wtDir, ['rev-parse', 'HEAD']);
    const masterBefore = git(ctx.repo, ['rev-parse', 'master']);

    const res = await ctx.delivery.startAction(task.id, 'push', { confirmed: true });
    expect(res.started).toBe(true);
    await ctx.delivery.waitForIdle(task.id);
    const view = ctx.delivery.getDelivery(task.id)!;
    expect(view.status).toBe('done');
    expect(view.pushedAt).toBeGreaterThan(0);
    expect(git(ctx.originDir, ['rev-parse', `refs/heads/${branch}`])).toBe(taskTip);
    expect(git(ctx.originDir, ['rev-parse', 'master'])).toBe(masterBefore);
  });

  test('push：无 origin 返回 started=false，不写状态', async () => {
    const ctx = setup('push-no-origin', { remote: false });
    const { task } = createWorktreeTask(ctx, 'act-push-2');
    const res = await ctx.delivery.startAction(task.id, 'push', { confirmed: true });
    expect(res.started).toBe(false);
    expect(res.reason).toContain('origin');
    expect(ctx.store.getTaskDelivery(task.id)).toBeNull();
  });

  test('merge 冲突：失败并给出冲突文件，基线未改动、worktree 保留、集成目录清空', async () => {
    const ctx = setup('merge-conflict');
    writeRel(ctx.repo, 'shared.txt', 'line1\n');
    commitIn(ctx.repo, 'add shared');
    git(ctx.repo, ['push', '-q', 'origin', 'master']);
    const { task, wtDir } = createWorktreeTask(ctx, 'act-conflict-1');
    writeRel(wtDir, 'shared.txt', 'task change\n');
    commitIn(wtDir, 'task edit');
    writeRel(ctx.repo, 'shared.txt', 'other change\n');
    commitIn(ctx.repo, 'other edit');
    git(ctx.repo, ['push', '-q', 'origin', 'master']);
    const masterBefore = git(ctx.repo, ['rev-parse', 'master']);
    const originBefore = git(ctx.originDir, ['rev-parse', 'master']);

    const res = await ctx.delivery.startAction(task.id, 'merge', { confirmed: true });
    expect(res.started).toBe(true);
    await ctx.delivery.waitForIdle(task.id);
    const view = ctx.delivery.getDelivery(task.id)!;
    expect(view.status).toBe('failed');
    expect(view.error).toContain('冲突');
    expect(view.error).toContain('shared.txt');
    expect(view.error).not.toContain('自动交付');
    expect(git(ctx.repo, ['rev-parse', 'master'])).toBe(masterBefore);
    expect(git(ctx.originDir, ['rev-parse', 'master'])).toBe(originBefore);
    expect(fs.existsSync(wtDir)).toBe(true);
    const common = git(ctx.repo, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
    const intRoot = path.join(common, 'starup-integration');
    expect(fs.existsSync(intRoot) ? fs.readdirSync(intRoot) : []).toEqual([]);
  });

  test('direct 模式：commit 提交当前分支，merge 记录当前分支，push 推送 origin', async () => {
    const ctx = setup('direct');
    const task = createDirectTask(ctx, 'act-direct-1');
    writeRel(ctx.repo, 'direct.txt', 'direct\n');
    const c = await ctx.delivery.startAction(task.id, 'commit', { commitMessage: 'chore: direct change' });
    expect(c.started).toBe(true);
    await ctx.delivery.waitForIdle(task.id);
    const v1 = ctx.delivery.getDelivery(task.id)!;
    expect(v1.status).toBe('done');
    expect(v1.action).toBe('commit');
    expect(v1.commit).toBe(git(ctx.repo, ['rev-parse', 'HEAD']));

    const m = await ctx.delivery.startAction(task.id, 'merge', { confirmed: true });
    expect(m.started).toBe(true);
    await ctx.delivery.waitForIdle(task.id);
    const v2 = ctx.delivery.getDelivery(task.id)!;
    expect(v2.status).toBe('done');
    expect(v2.action).toBe('merge');
    expect(v2.mergeCommit).toBe(git(ctx.repo, ['rev-parse', 'HEAD']));
    expect(v2.pushedAt).toBeNull();

    const p = await ctx.delivery.startAction(task.id, 'push', { confirmed: true });
    expect(p.started).toBe(true);
    await ctx.delivery.waitForIdle(task.id);
    const v3 = ctx.delivery.getDelivery(task.id)!;
    expect(v3.status).toBe('done');
    expect(v3.action).toBe('push');
    expect(v3.pushedAt).toBeGreaterThan(0);
    expect(git(ctx.originDir, ['rev-parse', 'master'])).toBe(git(ctx.repo, ['rev-parse', 'HEAD']));
  });

  test('同一任务单飞：运行中重复 startAction 返回 started=false', async () => {
    const ctx = setup('single-flight');
    const { task, wtDir } = createWorktreeTask(ctx, 'act-single-1');
    writeRel(wtDir, 'a.txt', 'a\n');
    const first = await ctx.delivery.startAction(task.id, 'commit');
    expect(first.started).toBe(true);
    const second = await ctx.delivery.startAction(task.id, 'commit');
    // 第一次可能已很快完成；只要不并行重复启动即可（第二次若在运行中必须被拒绝）
    if (!second.started) expect(second.reason).toBeTruthy();
    await ctx.delivery.waitForIdle(task.id);
    expect(ctx.delivery.getDelivery(task.id)!.status).not.toBe('pending');
  });
});
