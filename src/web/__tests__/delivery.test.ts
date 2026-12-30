/**
 * 按需 git 交付动作（DeliveryManager.startAction）集成测试：真实临时仓库里跑 git。
 *
 * 动作化后不再有「验收后自动交付」：不清理 worktree/分支、无合并冲突自动追问回调、无 start/retry。
 * 基础动作语义（commit / merge / push / needsConfirmation / 单飞）已由 delivery-actions.test.ts 覆盖，
 * 这里只补它未覆盖的部分：
 * - 主仓不在基线分支或有未提交改动时用 update-ref CAS 推进基线、不破坏用户工作树；
 * - 多任务并发 merge 串行合并且不丢提交；
 * - 无远端时的本地合并、已合并分支的幂等合并、无 origin 时 push 被拒；
 * - 推送失败后再次 push 幂等成功（不重复合并/提交）；direct 模式 commit → merge → push 与失败恢复；
 * - task_deliveries 字段持久化、视图映射、重启收口与删除清理。
 */
import { execFileSync, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { WebStore } from '../store';
import type { SessionRow, TaskPlan } from '../types';
import { DeliveryManager, toDeliveryView, type DeliveryEvent } from '../delivery';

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
  });
  const ctx: Ctx = { name, dir, originDir, repo, store, delivery, events, changes };
  contexts.push(ctx);
  return ctx;
}

function planRow(taskId: string): TaskPlan {
  return {
    taskId,
    summary: 'git 交付动作测试计划',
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
    title: `交付动作测试任务 ${id}`,
    description: '按需 git 交付动作测试',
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

function createWorktreeTask(ctx: Ctx, id: string): WorktreeTask {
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
  const task = baseTaskRow(id, ctx.repo, {
    gitMode: 'worktree',
    isolation: true,
    worktreeId,
    branch,
    baseBranch: 'master',
    cwd: wtDir,
  });
  ctx.store.createTask(task, Date.now());
  ctx.store.upsertTaskPlan(planRow(id));
  return { task, wtDir, branch, worktreeId };
}

function createDirectTask(ctx: Ctx, id: string): SessionRow {
  const task = baseTaskRow(id, ctx.repo, { gitMode: 'direct', isolation: false, cwd: ctx.repo });
  ctx.store.createTask(task, Date.now());
  ctx.store.upsertTaskPlan(planRow(id));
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

/** merge 动作（worktree 模式、无 git 习惯约定 → 带 confirmed 直接执行）。 */
async function mergeTask(ctx: Ctx, taskId: string): Promise<void> {
  const res = await ctx.delivery.startAction(taskId, 'merge', { confirmed: true });
  expect(res.started).toBe(true);
  await ctx.delivery.waitForIdle(taskId);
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

describe('merge 动作：主仓状态保护与并发串行（worktree 模式）', () => {
  test('主仓不在基线分支或有未提交改动：用 update-ref 推进基线，不破坏用户工作树，保留 worktree 与任务分支', async () => {
    const ctx = setup('dirty');
    // 场景一：主仓切到 feature-local 且有已跟踪修改 + 未跟踪文件
    const t1 = createWorktreeTask(ctx, 'task-dirty-0001');
    writeRel(t1.wtDir, 'task-file.txt', 'from task one\n');
    commitIn(t1.wtDir, 'task one commit');
    git(ctx.repo, ['checkout', '-q', '-b', 'feature-local']);
    writeRel(ctx.repo, 'README.md', '# locally edited by user\n');
    writeRel(ctx.repo, 'notes-untracked.txt', 'keep me\n');
    const originBefore = git(ctx.originDir, ['rev-parse', 'master']);

    await mergeTask(ctx, t1.task.id);
    const v1 = ctx.delivery.getDelivery(t1.task.id)!;
    expect(v1.status).toBe('done');
    expect(v1.error).toBeNull();
    expect(v1.action).toBe('merge');
    expect(v1.commit).toBe(git(t1.wtDir, ['rev-parse', 'HEAD']));
    expect(v1.mergeCommit).toMatch(/^[0-9a-f]{40}$/);
    expect(v1.mergedAt).toBeGreaterThan(0);
    expect(v1.pushedAt).toBeNull();
    // 基线分支前进（本地，不推送）
    const masterAfter = git(ctx.repo, ['rev-parse', 'master']);
    expect(masterAfter).toBe(v1.mergeCommit);
    expect(git(ctx.originDir, ['rev-parse', 'master'])).toBe(originBefore);
    expect(git(ctx.repo, ['show', 'master:task-file.txt'])).toBe('from task one');
    expect(git(ctx.repo, ['rev-parse', 'master^{tree}'])).not.toBe('');
    // 用户当前分支与未提交改动完好保留
    expect(git(ctx.repo, ['symbolic-ref', '--short', 'HEAD'])).toBe('feature-local');
    expect(readRel(ctx.repo, 'README.md')).toBe('# locally edited by user\n');
    expect(readRel(ctx.repo, 'notes-untracked.txt')).toBe('keep me\n');
    const status1 = git(ctx.repo, ['status', '--porcelain']);
    expect(status1).toContain('README.md');
    expect(status1).toContain('notes-untracked.txt');
    // 动作化后不清理任务 worktree 与分支
    expect(fs.existsSync(t1.wtDir)).toBe(true);
    expect(git(ctx.repo, ['branch', '--list', t1.branch])).toContain(t1.branch);
    expect(git(ctx.repo, ['branch', '--list', 'feature-local'])).toContain('feature-local');
    expect(integrationEntries(ctx)).toEqual([]);

    // 场景二：主仓就在 master 但工作树脏（README 的未提交修改与任务改动无关）
    git(ctx.repo, ['checkout', '-q', '-f', 'master']);
    fs.rmSync(path.join(ctx.repo, 'notes-untracked.txt'), { force: true });
    expect(git(ctx.repo, ['status', '--porcelain'])).toBe('');
    const t2 = createWorktreeTask(ctx, 'task-dirty-0002');
    writeRel(t2.wtDir, 'second.txt', 'from task two\n');
    commitIn(t2.wtDir, 'task two commit');
    writeRel(ctx.repo, 'README.md', '# dirty on master\n');

    await mergeTask(ctx, t2.task.id);
    const v2 = ctx.delivery.getDelivery(t2.task.id)!;
    expect(v2.status).toBe('done');
    expect(v2.error).toBeNull();
    expect(v2.mergeCommit).toBe(git(ctx.repo, ['rev-parse', 'master']));
    expect(git(ctx.originDir, ['rev-parse', 'master'])).toBe(originBefore);
    expect(git(ctx.repo, ['show', 'master:second.txt'])).toBe('from task two');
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
    expect(fs.existsSync(t2.wtDir)).toBe(true);
    expect(git(ctx.repo, ['branch', '--list', t2.branch])).toContain(t2.branch);
    expect(eventsFor(ctx, t1.task.id).concat(eventsFor(ctx, t2.task.id)).some((e) => e.type === 'failure')).toBe(false);
  });

  test('并发：两个任务同时 merge 都成功，master 串行包含两者，无关任务 worktree 不受影响', async () => {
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

    const ra = await ctx.delivery.startAction(a.task.id, 'merge', { confirmed: true });
    const rb = await ctx.delivery.startAction(b.task.id, 'merge', { confirmed: true });
    expect(ra.started).toBe(true);
    expect(rb.started).toBe(true);
    await Promise.all([ctx.delivery.waitForIdle(a.task.id), ctx.delivery.waitForIdle(b.task.id)]);

    const va = ctx.delivery.getDelivery(a.task.id)!;
    const vb = ctx.delivery.getDelivery(b.task.id)!;
    expect(va.status).toBe('done');
    expect(vb.status).toBe('done');
    expect(va.error).toBeNull();
    expect(vb.error).toBeNull();
    expect(va.attempts).toBe(1);
    expect(vb.attempts).toBe(1);
    expect(va.mergeCommit).toMatch(/^[0-9a-f]{40}$/);
    expect(vb.mergeCommit).toMatch(/^[0-9a-f]{40}$/);
    expect(va.mergeCommit).not.toBe(vb.mergeCommit);
    expect(va.pushedAt).toBeNull();
    expect(vb.pushedAt).toBeNull();

    // 本地 master 串行包含两个任务的全部改动（含 B 的未提交改动被自动提交）
    const finalMaster = git(ctx.repo, ['rev-parse', 'master']);
    // 后完成合并的那个 merge commit 就是当前 master（并发顺序不确定，二者之一）
    expect([va.mergeCommit, vb.mergeCommit]).toContain(finalMaster);
    expect(git(ctx.repo, ['show', 'master:a.txt'])).toBe('from A');
    expect(git(ctx.repo, ['show', 'master:b.txt'])).toBe('from B');
    expect(git(ctx.repo, ['show', 'master:b-uncommitted.txt'])).toBe('from B uncommitted');
    // 两个任务的提交都是最终 master 的祖先且互不相同（串行合并，不丢提交）
    for (const sha of [va.commit!, vb.commit!, va.mergeCommit!, vb.mergeCommit!]) {
      expect(gitTry(ctx.repo, ['merge-base', '--is-ancestor', sha, 'master']).code).toBe(0);
    }
    expect(git(ctx.repo, ['rev-list', '--merges', '--count', 'master'])).toBe('2');
    const subjects = git(ctx.repo, ['log', '--format=%s', 'master']);
    expect(subjects).toContain('task-aaa');
    expect(subjects).toContain('task-bbb');

    // 没有 index.lock / 失败事件
    expect(ctx.events.filter((x) => x.e.type === 'failure')).toEqual([]);
    expect(fs.existsSync(path.join(git(ctx.repo, ['rev-parse', '--path-format=absolute', '--git-common-dir']), 'index.lock'))).toBe(false);

    // 动作化后 A/B 的 worktree 与分支也保留；未参与交付的 C 完好保留
    expect(fs.existsSync(a.wtDir)).toBe(true);
    expect(fs.existsSync(b.wtDir)).toBe(true);
    expect(git(ctx.repo, ['branch', '--list', a.branch])).toContain(a.branch);
    expect(git(ctx.repo, ['branch', '--list', b.branch])).toContain(b.branch);
    expect(fs.existsSync(c.wtDir)).toBe(true);
    expect(git(ctx.repo, ['rev-parse', `refs/heads/${c.branch}`])).toBe(cTip);
    expect(git(c.wtDir, ['status', '--porcelain'])).toBe('');
    const wtList = git(ctx.repo, ['worktree', 'list', '--porcelain']);
    expect(wtList).toContain('wt-task-cccc-0001');
    expect(wtList).toContain('wt-task-aaaa-0001');
    expect(git(ctx.repo, ['status', '--porcelain'])).toBe('');
    expect(integrationEntries(ctx)).toEqual([]);
    expect(worktreeCount(ctx)).toBe(4);
  });
});

describe('无远端、幂等合并与推送失败恢复', () => {
  test('无远端：merge 到本地 master 后 done，不抛错；无 origin 时 push 返回 started=false 且不写状态', async () => {
    const ctx = setup('noremote', { remote: false });
    const t = createWorktreeTask(ctx, 'task-local-0001');
    writeRel(t.wtDir, 'local.txt', 'local only\n');
    commitIn(t.wtDir, 'local change');
    const masterBefore = git(ctx.repo, ['rev-parse', 'master']);

    await mergeTask(ctx, t.task.id);
    const view = ctx.delivery.getDelivery(t.task.id)!;
    expect(view.status).toBe('done');
    expect(view.error).toBeNull();
    expect(view.action).toBe('merge');
    expect(view.pushedAt).toBeNull();
    expect(view.mergeCommit).toBe(git(ctx.repo, ['rev-parse', 'master']));
    expect(view.mergeCommit).not.toBe(masterBefore);
    expect(git(ctx.repo, ['show', 'master:local.txt'])).toBe('local only');
    expect(git(ctx.repo, ['rev-list', '--merges', '--count', 'master'])).toBe('1');
    const delivered = eventsFor(ctx, t.task.id).find((e) => e.type === 'delivered');
    expect(delivered?.title).toBe('合并完成');
    expect(delivered?.detail).toContain('未推送远端');
    expect(eventsFor(ctx, t.task.id).some((e) => e.type === 'failure')).toBe(false);
    // 动作化后不清理 worktree 与分支
    expect(fs.existsSync(t.wtDir)).toBe(true);
    expect(git(ctx.repo, ['branch', '--list', t.branch])).toContain(t.branch);

    // push：未配置 origin → started=false，不写交付状态
    const attemptsBefore = ctx.delivery.getDelivery(t.task.id)!.attempts;
    const push = await ctx.delivery.startAction(t.task.id, 'push', { confirmed: true });
    expect(push.started).toBe(false);
    expect(push.reason || '').toContain('origin');
    expect(ctx.delivery.getDelivery(t.task.id)!.attempts).toBe(attemptsBefore);
    expect(ctx.delivery.getDelivery(t.task.id)!.status).toBe('done');
  });

  test('分支已合入 master：再次 merge 幂等返回 done 并提示无需重复合并，不再产生合并提交', async () => {
    const ctx = setup('already-merged');
    const t = createWorktreeTask(ctx, 'task-noop-0001');
    writeRel(t.wtDir, 'merged.txt', 'merged earlier\n');
    commitIn(t.wtDir, 'merged change');
    git(ctx.repo, ['-c', 'commit.gpgsign=false', 'merge', '-q', '--no-ff', '--no-edit', t.branch]);
    const masterBefore = git(ctx.repo, ['rev-parse', 'master']);
    const mergesBefore = git(ctx.repo, ['rev-list', '--merges', '--count', 'master']);

    await mergeTask(ctx, t.task.id);
    const view = ctx.delivery.getDelivery(t.task.id)!;
    expect(view.status).toBe('done');
    expect(view.error).toBeNull();
    expect(view.mergeCommit).toBe(masterBefore);
    expect(view.commit).toBe(git(t.wtDir, ['rev-parse', 'HEAD']));
    expect(git(ctx.repo, ['rev-parse', 'master'])).toBe(masterBefore);
    expect(git(ctx.repo, ['rev-list', '--merges', '--count', 'master'])).toBe(mergesBefore);
    const ev = eventsFor(ctx, t.task.id).find((e) => e.type === 'delivered');
    expect(ev?.detail).toContain('无需重复合并');
    expect(fs.existsSync(t.wtDir)).toBe(true);
    expect(git(ctx.repo, ['branch', '--list', t.branch])).toContain(t.branch);
    expect(integrationEntries(ctx)).toEqual([]);
  });

  test('推送失败：failed 且本地已合并；恢复远端后再次 push 幂等成功，不重复合并', async () => {
    const ctx = setup('pushfail');
    const { task, wtDir, branch } = createWorktreeTask(ctx, 'task-push-0001');
    writeRel(wtDir, 'p.txt', 'push me\n');
    commitIn(wtDir, 'task change');

    // 先合并到本地 master（不推送）
    await mergeTask(ctx, task.id);
    const merged = ctx.delivery.getDelivery(task.id)!;
    expect(merged.status).toBe('done');
    const localMaster = git(ctx.repo, ['rev-parse', 'master']);
    expect(merged.mergeCommit).toBe(localMaster);

    // 远端地址损坏 → push 失败
    const realOrigin = git(ctx.repo, ['remote', 'get-url', 'origin']);
    git(ctx.repo, ['remote', 'set-url', 'origin', path.join(ctx.dir, 'no-such-origin.git')]);
    const p1 = await ctx.delivery.startAction(task.id, 'push', { confirmed: true });
    expect(p1.started).toBe(true);
    await ctx.delivery.waitForIdle(task.id);

    let view = ctx.delivery.getDelivery(task.id)!;
    expect(view.status).toBe('failed');
    expect(view.action).toBe('push');
    expect(view.error).toContain('推送失败');
    expect(view.pushedAt).toBeNull();
    expect(view.mergeCommit).toBe(localMaster);
    expect(git(ctx.repo, ['rev-parse', 'master'])).toBe(localMaster);
    expect(git(ctx.repo, ['rev-list', '--merges', '--count', 'master'])).toBe('1');
    expect(git(ctx.repo, ['show', 'master:p.txt'])).toBe('push me');
    expect(git(ctx.repo, ['status', '--porcelain'])).toBe('');
    expect(git(ctx.originDir, ['rev-parse', 'master'])).not.toBe(localMaster);
    expect(fs.existsSync(wtDir)).toBe(true);
    expect(git(ctx.repo, ['branch', '--list', branch])).not.toBe('');
    expect(integrationEntries(ctx)).toEqual([]);
    const failEv = eventsFor(ctx, task.id).find((e) => e.type === 'failure');
    expect(failEv?.detail).toContain('合并结果已保存在本地 master');

    // 恢复远端 URL 后再次 push
    git(ctx.repo, ['remote', 'set-url', 'origin', realOrigin]);
    const p2 = await ctx.delivery.startAction(task.id, 'push', { confirmed: true });
    expect(p2.started).toBe(true);
    expect(p2.delivery?.attempts).toBe(3);
    await ctx.delivery.waitForIdle(task.id);

    view = ctx.delivery.getDelivery(task.id)!;
    expect(view.status).toBe('done');
    expect(view.error).toBeNull();
    expect(view.action).toBe('push');
    expect(view.pushedAt).toBeGreaterThan(0);
    expect(view.attempts).toBe(3);
    // 没有重复 merge：master 未移动、merge 数量仍为 1
    expect(view.mergeCommit).toBe(localMaster);
    expect(git(ctx.repo, ['rev-parse', 'master'])).toBe(localMaster);
    expect(git(ctx.repo, ['rev-list', '--merges', '--count', 'master'])).toBe('1');
    expect(git(ctx.originDir, ['rev-parse', 'master'])).toBe(localMaster);
    expect(git(ctx.originDir, ['show', 'master:p.txt'])).toBe('push me');
    // 动作化后 push 成功也不清理任务 worktree 与分支
    expect(fs.existsSync(wtDir)).toBe(true);
    expect(git(ctx.repo, ['branch', '--list', branch])).toContain(branch);
    expect(integrationEntries(ctx)).toEqual([]);
    expect(eventsFor(ctx, task.id).some((e) => e.type === 'delivered' && e.title === '推送完成')).toBe(true);
  });
});

describe('direct 模式交付动作与 task_deliveries 存储', () => {
  test('direct：commit → merge → push；push 失败保留本地提交，恢复远端后再 push 成功且不重复提交', async () => {
    const ctx = setup('directflow');
    const task = createDirectTask(ctx, 'task-direct-0001');
    writeRel(ctx.repo, 'direct-committed.txt', 'committed\n');
    commitIn(ctx.repo, 'direct committed change');
    writeRel(ctx.repo, 'direct-uncommitted.txt', 'uncommitted\n');
    const headBefore = git(ctx.repo, ['rev-parse', 'HEAD']);

    // commit：把未提交改动补提交到当前分支
    const c = await ctx.delivery.startAction(task.id, 'commit', { commitMessage: 'chore: direct 补充提交' });
    expect(c.started).toBe(true);
    await ctx.delivery.waitForIdle(task.id);
    let view = ctx.delivery.getDelivery(task.id)!;
    expect(view.status).toBe('done');
    expect(view.action).toBe('commit');
    expect(view.error).toBeNull();
    expect(view.branch).toBe('master');
    expect(view.baseBranch).toBe('master');
    const headAfterCommit = git(ctx.repo, ['rev-parse', 'HEAD']);
    expect(view.commit).toBe(headAfterCommit);
    expect(headAfterCommit).not.toBe(headBefore);
    expect(git(ctx.repo, ['status', '--porcelain'])).toBe('');
    expect(git(ctx.repo, ['log', '-1', '--format=%s'])).toBe('chore: direct 补充提交');
    expect(git(ctx.repo, ['rev-list', '--merges', '--count', 'master'])).toBe('0');

    // merge：direct 模式当前分支即基线，记录合并结果（不推送）
    await mergeTask(ctx, task.id);
    view = ctx.delivery.getDelivery(task.id)!;
    expect(view.status).toBe('done');
    expect(view.action).toBe('merge');
    expect(view.commit).toBe(headAfterCommit);
    expect(view.mergeCommit).toBe(headAfterCommit);
    expect(view.mergedAt).toBeGreaterThan(0);
    expect(view.pushedAt).toBeNull();
    expect(git(ctx.repo, ['rev-parse', 'HEAD'])).toBe(headAfterCommit);
    expect(git(ctx.originDir, ['rev-parse', 'master'])).not.toBe(headAfterCommit);

    // push 失败：远端地址损坏 → failed，本地提交保留
    const realOrigin = git(ctx.repo, ['remote', 'get-url', 'origin']);
    git(ctx.repo, ['remote', 'set-url', 'origin', path.join(ctx.dir, 'missing-origin.git')]);
    const p1 = await ctx.delivery.startAction(task.id, 'push', { confirmed: true });
    expect(p1.started).toBe(true);
    await ctx.delivery.waitForIdle(task.id);
    view = ctx.delivery.getDelivery(task.id)!;
    expect(view.status).toBe('failed');
    expect(view.error).toContain('推送失败');
    const head1 = git(ctx.repo, ['rev-parse', 'HEAD']);
    expect(view.commit).toBe(head1);
    expect(head1).toBe(headAfterCommit);
    expect(git(ctx.originDir, ['rev-parse', 'master'])).not.toBe(head1);

    // 恢复远端后再次 push 成功：不重复提交
    git(ctx.repo, ['remote', 'set-url', 'origin', realOrigin]);
    const p2 = await ctx.delivery.startAction(task.id, 'push', { confirmed: true });
    expect(p2.started).toBe(true);
    await ctx.delivery.waitForIdle(task.id);
    view = ctx.delivery.getDelivery(task.id)!;
    expect(view.status).toBe('done');
    expect(view.error).toBeNull();
    expect(view.pushedAt).toBeGreaterThan(0);
    expect(view.commit).toBe(head1);
    expect(git(ctx.repo, ['rev-parse', 'HEAD'])).toBe(head1);
    // init + direct committed change + 交付补提交 = 3；再次 push 不会新增提交
    expect(git(ctx.repo, ['rev-list', '--count', 'master'])).toBe('3');
    expect(git(ctx.originDir, ['rev-parse', 'master'])).toBe(head1);
    expect(git(ctx.originDir, ['show', 'master:direct-committed.txt'])).toBe('committed');
    expect(git(ctx.originDir, ['show', 'master:direct-uncommitted.txt'])).toBe('uncommitted');
  });

  test('task_deliveries 持久化、读版本失效、视图映射、重启收口与删除清理', async () => {
    const ctx = setup('persist');
    const before = ctx.store.readVersion;
    ctx.store.upsertTaskDelivery({
      taskId: 't1',
      status: 'merging',
      lastAction: 'merge',
      commit: null,
      mergeCommit: null,
      mergedAt: null,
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
      lastAction: 'merge',
      commit: null,
      mergeCommit: null,
      mergedAt: null,
      branch: 'starup/x',
      baseBranch: 'master',
      error: null,
      attempts: 2,
      pushedAt: null,
      updatedAt: 111,
    });
    expect(toDeliveryView(row)).toEqual({
      status: 'merging',
      action: 'merge',
      commit: null,
      mergeCommit: null,
      mergedAt: null,
      pushedAt: null,
      error: null,
      attempts: 2,
      conflictAttempts: 0,
      conflictFiles: [],
      branch: 'starup/x',
      baseBranch: 'master',
      updatedAt: 111,
    });
    expect(toDeliveryView(null)).toBeNull();
    expect(ctx.store.listTaskDeliveries().map((r) => r.taskId)).toEqual(['t1']);

    // upsert 更新（含新的 mergeCommit / mergedAt / lastAction 字段）
    ctx.store.upsertTaskDelivery({
      ...row,
      status: 'done',
      lastAction: 'merge',
      commit: 'abc123',
      mergeCommit: 'def789',
      mergedAt: 444,
      pushedAt: 222,
      error: null,
      updatedAt: 333,
    });
    const done = ctx.store.getTaskDelivery('t1')!;
    expect(done.status).toBe('done');
    expect(done.lastAction).toBe('merge');
    expect(done.commit).toBe('abc123');
    expect(done.mergeCommit).toBe('def789');
    expect(done.mergedAt).toBe(444);
    expect(done.pushedAt).toBe(222);
    expect(done.attempts).toBe(2);
    expect(ctx.store.listTaskDeliveries()).toHaveLength(1);

    // 重启收口：新 Manager 构造时把进行中状态标为 failed（保留 commit/attempts），终态不动
    ctx.store.upsertTaskDelivery({
      taskId: 't2',
      status: 'pushing',
      lastAction: 'push',
      commit: 'foo456',
      mergeCommit: 'bar456',
      mergedAt: 555,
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
      lastAction: 'commit',
      commit: null,
      mergeCommit: null,
      mergedAt: null,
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
    expect(t2.error).toContain('pushing');
    expect(t2.error).toContain('重新触发交付动作');
    expect(t2.commit).toBe('foo456');
    expect(t2.mergeCommit).toBe('bar456');
    expect(t2.mergedAt).toBe(555);
    expect(t2.action).toBe('push');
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
      lastAction: 'push',
      commit: 'x',
      mergeCommit: null,
      mergedAt: null,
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



