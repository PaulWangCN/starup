/**
 * 多人协作适配（交付侧）测试：
 * - 推送失败分类（classifyPushFailure / buildPushFailureMessages）
 * - 冲突通知消息构造（buildConflictResolveMessage：基线新增提交摘要）
 * - 主仓进行中的人工 git 操作检测（detectGitOperationInProgress）
 * - 交付集成：远端钩子拒绝 → 准确分类文案；主仓处于进行中 git 操作 → 安全中止且不改动仓库
 */
import { execFileSync, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { WebStore } from '../store';
import type { SessionRow, TaskPlan } from '../types';
import { DeliveryManager, type MergeConflictInfo } from '../delivery';
import { buildPushFailureMessages, classifyPushFailure } from '../pushFailure';
import { detectGitOperationInProgress } from '../gitOpState';
import { buildConflictResolveMessage } from '../conflictPrompt';

jest.setTimeout(120_000);

const NOW = 1_800_000_000_000;
const ORIGINAL_ENV: Record<string, string | undefined> = {};
let tmpRoot = '';
let emptyGitConfig = '';
const contexts: Ctx[] = [];

interface Ctx {
  dir: string;
  originDir: string;
  repo: string;
  store: WebStore;
  delivery: DeliveryManager;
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

function setup(name: string): Ctx {
  const dir = fs.mkdtempSync(path.join(tmpRoot, `${name}-`));
  const repo = path.join(dir, 'repo');
  const originDir = path.join(dir, 'origin.git');
  git(dir, ['init', '-q', '--bare', '-b', 'master', originDir]);
  git(dir, ['clone', '-q', originDir, repo]);
  git(repo, ['config', 'user.name', 'Starup Tester']);
  git(repo, ['config', 'user.email', 'tester@starup.local']);
  git(repo, ['config', 'core.autocrlf', 'false']);
  writeRel(repo, 'README.md', '# push failure fixture\n');
  commitIn(repo, 'init fixture');
  git(repo, ['push', '-q', '-u', 'origin', 'master']);
  const store = new WebStore(path.join(dir, 'data'));
  const delivery = new DeliveryManager({ store, now: () => Date.now() });
  const ctx: Ctx = { dir, originDir, repo, store, delivery };
  contexts.push(ctx);
  return ctx;
}

function planRow(taskId: string): TaskPlan {
  return {
    taskId,
    summary: '推送失败/交付守卫测试计划',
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
    title: `交付测试任务 ${id}`,
    description: '交付侧多人协作适配测试',
    workspaceId: 'ws-test',
    workspacePath: cwd,
    agentId: 'builtin-assistant',
    agentName: '总控助手',
    agentIcon: 'assistant',
    agentColor: '#2c5f63',
    cwd,
    isolation: true,
    gitMode: 'worktree',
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

/** 创建基于本地 master 的任务 worktree，提交一处不冲突的改动，返回任务与 worktree。 */
function createWorktreeTaskWithChange(ctx: Ctx, id: string): { task: SessionRow; wtDir: string; branch: string } {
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
  const task = baseTaskRow(id, ctx.repo, { worktreeId, branch, baseBranch: 'master', cwd: wtDir });
  ctx.store.createTask(task, Date.now());
  ctx.store.upsertTaskPlan(planRow(id));
  writeRel(wtDir, 'feature.txt', `feature from ${id}\n`);
  commitIn(wtDir, 'feat: task change');
  return { task, wtDir, branch };
}

function installPreReceiveHook(ctx: Ctx, script: string): void {
  const hook = path.join(ctx.originDir, 'hooks', 'pre-receive');
  fs.writeFileSync(hook, `#!/bin/sh\n${script}\n`, 'utf8');
  try {
    fs.chmodSync(hook, 0o755);
  } catch {
    /* Windows 无需可执行位 */
  }
}

beforeAll(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'starup-push-fail-'));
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

describe('classifyPushFailure：推送失败分类', () => {
  test.each([
    ['! [rejected] master -> master (non-fast-forward)', 'non-fast-forward'],
    ['! [rejected] master -> master (fetch first)', 'non-fast-forward'],
    ['Updates were rejected because the remote contains work that you do not have locally.', 'non-fast-forward'],
    ['! [remote rejected] master -> master (pre-receive hook declined)\nremote: error: GH006: Protected branch update failed for refs/heads/master', 'protected'],
    ['remote: error: protected branch hook declined', 'protected'],
    ["fatal: Authentication failed for 'https://github.com/acme/repo.git/'", 'auth'],
    ['remote: Invalid username or token. Password authentication is not supported.', 'auth'],
    ["fatal: unable to access 'https://github.com/acme/repo.git/': Could not resolve host: github.com", 'network'],
    ['fatal: the remote end hung up unexpectedly', 'network'],
    ["fatal: 'no-such-origin.git' does not appear to be a git repository", 'other'],
    ['', 'other'],
  ])('分类 %#：%s → %s', (text, expected) => {
    const cls = classifyPushFailure(text, '');
    expect(cls.kind).toBe(expected);
    expect(cls.label.length).toBeGreaterThan(0);
    expect(cls.hint.length).toBeGreaterThan(0);
  });

  test('non-fast-forward 优先于 protected：钩子输出同时带 non-fast-forward 字样时归为 non-ff', () => {
    const out = '! [remote rejected] master -> master (pre-receive hook declined)\nerror: non-fast-forward';
    expect(classifyPushFailure(out, '').kind).toBe('non-fast-forward');
  });
});

describe('buildPushFailureMessages：分类文案', () => {
  const saved = '合并结果已保存在本地 master（abc12345）';

  test('non-fast-forward（worktree 模式）：提示直接重试会重新合并，不应强推', () => {
    const msg = buildPushFailureMessages(classifyPushFailure('non-fast-forward', ''), 'detail', saved);
    expect(msg.error).toContain('远端有新提交');
    expect(msg.error).toContain('重新合并');
    expect(msg.error).toContain(saved);
  });

  test('non-fast-forward（direct 模式）：提示先同步远端，不出现「重新合并」', () => {
    const msg = buildPushFailureMessages(classifyPushFailure('fetch first', ''), 'detail', '提交已保存在本地分支 master（abc12345）', {
      direct: true,
    });
    expect(msg.error).toContain('同步远端');
    expect(msg.error).not.toContain('重新合并');
    expect(msg.error).toContain('不要强制推送');
  });

  test('protected：提示分支保护/策略，重试不会自动解决', () => {
    const msg = buildPushFailureMessages(classifyPushFailure('protected branch', ''), 'detail', saved);
    expect(msg.error).toContain('分支保护');
    expect(msg.error).toContain('重试不会自动解决');
  });

  test('auth / network：分别指向凭据与网络', () => {
    const auth = buildPushFailureMessages(classifyPushFailure('Authentication failed', ''), 'detail', saved);
    expect(auth.error).toContain('凭据');
    const net = buildPushFailureMessages(classifyPushFailure('Could not resolve host', ''), 'detail', saved);
    expect(net.error).toContain('网络');
  });

  test('other：保持原有通用文案（兼容既有断言）', () => {
    const msg = buildPushFailureMessages(classifyPushFailure('weird output', ''), 'detail', saved);
    expect(msg.error).toBe(`推送失败：detail。${saved}，修复网络或凭据后重试即可，不会重复合并`);
    expect(msg.eventDetail).toBe(`推送失败：detail\n${saved}，可直接重试。`);
  });
});

describe('buildConflictResolveMessage：冲突通知带基线新增提交摘要', () => {
  const baseInfo: MergeConflictInfo = {
    taskId: 'task-1',
    baseBranch: 'master',
    baseTip: 'a'.repeat(40),
    taskBranch: 'starup/task-1',
    workDir: '/tmp/wt',
    taskTip: 'b'.repeat(40),
    repoRoot: '/tmp/repo',
    conflictFiles: ['shared.txt'],
  };

  test('带 baseCommits 时消息含「基线新增的提交」小节与摘要', () => {
    const { text, baseCommits, baseCommitCount } = buildConflictResolveMessage({
      ...baseInfo,
      baseCommits: [{ sha: 'abc1234', author: 'Alice', subject: 'feat: remote work' }],
      baseCommitCount: 1,
    });
    expect(text).toContain('## 基线新增的提交（供判断冲突上下文）');
    expect(text).toContain('- abc1234 Alice: feat: remote work');
    expect(baseCommits).toHaveLength(1);
    expect(baseCommitCount).toBe(1);
  });

  test('不带 baseCommits 时不追加该小节（向后兼容）', () => {
    const { text, baseCommits, baseCommitCount } = buildConflictResolveMessage(baseInfo);
    expect(text).not.toContain('基线新增的提交');
    expect(baseCommits).toEqual([]);
    expect(baseCommitCount).toBe(0);
  });

  test('超过 8 条只列前 8 条，计数保留总数', () => {
    const many = Array.from({ length: 12 }, (_, i) => ({ sha: `sha${i}`, author: 'A', subject: `commit ${i}` }));
    const { text, baseCommits, baseCommitCount } = buildConflictResolveMessage({
      ...baseInfo,
      baseCommits: many,
      baseCommitCount: 12,
    });
    expect(baseCommits).toHaveLength(8);
    expect(baseCommitCount).toBe(12);
    expect(text).toContain('- sha0 A: commit 0');
    expect(text).toContain('- sha7 A: commit 7');
    expect(text).not.toContain('- sha8 A: commit 8');
  });
});

describe('detectGitOperationInProgress：主仓进行中的人工 git 操作', () => {
  function tempRepo(name: string): { repo: string; gitDir: string } {
    const dir = fs.mkdtempSync(path.join(tmpRoot, `${name}-`));
    git(dir, ['init', '-q', '-b', 'master']);
    git(dir, ['config', 'user.name', 'Starup Tester']);
    git(dir, ['config', 'user.email', 'tester@starup.local']);
    writeRel(dir, 'a.txt', 'a\n');
    commitIn(dir, 'init');
    const gitDir = path.resolve(dir, git(dir, ['rev-parse', '--path-format=absolute', '--git-dir']).split(/\r?\n/)[0]);
    return { repo: dir, gitDir };
  }

  test('干净仓库返回 null；各类状态文件映射为对应 kind', async () => {
    const { repo, gitDir } = tempRepo('gitop');
    expect(await detectGitOperationInProgress(repo)).toBeNull();

    const rebaseMerge = path.join(gitDir, 'rebase-merge');
    fs.mkdirSync(rebaseMerge, { recursive: true });
    expect((await detectGitOperationInProgress(repo))?.kind).toBe('rebase');
    fs.rmSync(rebaseMerge, { recursive: true, force: true });

    const rebaseApply = path.join(gitDir, 'rebase-apply');
    fs.mkdirSync(rebaseApply, { recursive: true });
    expect((await detectGitOperationInProgress(repo))?.kind).toBe('rebase');
    fs.writeFileSync(path.join(rebaseApply, 'applying'), '', 'utf8');
    expect((await detectGitOperationInProgress(repo))?.kind).toBe('am');
    fs.rmSync(rebaseApply, { recursive: true, force: true });

    fs.writeFileSync(path.join(gitDir, 'MERGE_HEAD'), '0'.repeat(40) + '\n', 'utf8');
    expect((await detectGitOperationInProgress(repo))?.kind).toBe('merge');
    fs.rmSync(path.join(gitDir, 'MERGE_HEAD'), { force: true });

    fs.writeFileSync(path.join(gitDir, 'CHERRY_PICK_HEAD'), '0'.repeat(40) + '\n', 'utf8');
    expect((await detectGitOperationInProgress(repo))?.kind).toBe('cherry-pick');
    fs.writeFileSync(path.join(gitDir, 'REVERT_HEAD'), '0'.repeat(40) + '\n', 'utf8');
    expect((await detectGitOperationInProgress(repo))?.kind).toBe('revert');
    fs.rmSync(path.join(gitDir, 'REVERT_HEAD'), { force: true });
    fs.rmSync(path.join(gitDir, 'CHERRY_PICK_HEAD'), { force: true });

    fs.writeFileSync(path.join(gitDir, 'BISECT_LOG'), 'git bisect start\n', 'utf8');
    expect((await detectGitOperationInProgress(repo))?.kind).toBe('bisect');
    fs.rmSync(path.join(gitDir, 'BISECT_LOG'), { force: true });
    expect(await detectGitOperationInProgress(repo)).toBeNull();
  });

  test('真实冲突 merge 进行中：检测为 merge，中止后恢复 null', async () => {
    const { repo } = tempRepo('gitop-real');
    writeRel(repo, 'a.txt', 'master side\n');
    commitIn(repo, 'master edit');
    git(repo, ['checkout', '-q', '-b', 'feature', 'HEAD~1']);
    writeRel(repo, 'a.txt', 'feature side\n');
    commitIn(repo, 'feature edit');
    const merge = gitTry(repo, ['merge', 'master']);
    expect(merge.code).not.toBe(0);
    expect((await detectGitOperationInProgress(repo))?.kind).toBe('merge');
    git(repo, ['merge', '--abort']);
    expect(await detectGitOperationInProgress(repo)).toBeNull();
  });
});

describe('交付集成：推送失败分类与进行中 git 操作守卫', () => {
  test('远端钩子以分支保护拒绝推送：merge 成功、push failed，文案指向分支保护而非网络/凭据', async () => {
    const ctx = setup('protected');
    const { task, wtDir, branch } = createWorktreeTaskWithChange(ctx, 'task-protected-1');
    installPreReceiveHook(ctx, 'echo "error: GH006: Protected branch update failed for refs/heads/master" >&2\nexit 1');
    // 显式动作：先 merge（本地成功），再 push（被远端拒绝）
    const merged = await ctx.delivery.startAction(task.id, 'merge', { confirmed: true });
    expect(merged.started).toBe(true);
    await ctx.delivery.waitForIdle(task.id);
    expect(ctx.delivery.getDelivery(task.id)?.status).toBe('done');
    const pushed = await ctx.delivery.startAction(task.id, 'push', { confirmed: true });
    expect(pushed.started).toBe(true);
    await ctx.delivery.waitForIdle(task.id);
    const view = ctx.delivery.getDelivery(task.id);
    expect(view?.status).toBe('failed');
    expect(view?.action).toBe('push');
    expect(view?.error || '').toContain('分支保护');
    // 合并结果仍保存在本地 master；动作化后不清理任务分支与 worktree
    expect(view?.mergeCommit).toBe(git(ctx.repo, ['rev-parse', 'master']));
    expect(git(ctx.repo, ['rev-parse', '--verify', `refs/heads/${branch}`]).length).toBeGreaterThan(0);
    expect(fs.existsSync(wtDir)).toBe(true);
  });

  test('远端拒绝且输出含 non-fast-forward：文案提示远端有新提交、重试会重新合并', async () => {
    const ctx = setup('nonff');
    const { task } = createWorktreeTaskWithChange(ctx, 'task-nonff-1');
    installPreReceiveHook(ctx, 'echo "! [rejected] master -> master (non-fast-forward)" >&2\nexit 1');
    const merged = await ctx.delivery.startAction(task.id, 'merge', { confirmed: true });
    expect(merged.started).toBe(true);
    await ctx.delivery.waitForIdle(task.id);
    const pushed = await ctx.delivery.startAction(task.id, 'push', { confirmed: true });
    expect(pushed.started).toBe(true);
    await ctx.delivery.waitForIdle(task.id);
    const view = ctx.delivery.getDelivery(task.id);
    expect(view?.status).toBe('failed');
    expect(view?.error || '').toContain('远端有新提交');
    expect(view?.error || '').not.toContain('修复网络或凭据');
  });

  test('主仓处于进行中的 rebase：交付动作安全中止并提示，任务分支与 base 不被改动', async () => {
    const ctx = setup('gitop-guard');
    const { task, wtDir, branch } = createWorktreeTaskWithChange(ctx, 'task-gitop-1');
    const masterBefore = git(ctx.repo, ['rev-parse', 'master']);
    const taskBefore = git(wtDir, ['rev-parse', 'HEAD']);
    // 模拟主仓有进行中的人工操作：git 的 rebase-merge 状态目录
    fs.mkdirSync(path.join(ctx.repo, '.git', 'rebase-merge'), { recursive: true });

    const first = await ctx.delivery.startAction(task.id, 'merge', { confirmed: true });
    expect(first.started).toBe(true);
    await ctx.delivery.waitForIdle(task.id);

    const view = ctx.delivery.getDelivery(task.id);
    expect(view?.status).toBe('failed');
    expect(view?.error || '').toContain('进行中的 git 操作');
    expect(view?.error || '').toContain('rebase');
    // 仓库未被改动：base、任务分支、任务 worktree 均保持原样
    expect(git(ctx.repo, ['rev-parse', 'master'])).toBe(masterBefore);
    expect(git(wtDir, ['rev-parse', 'HEAD'])).toBe(taskBefore);
    expect(fs.existsSync(wtDir)).toBe(true);
    expect(git(ctx.repo, ['rev-parse', '--verify', `refs/heads/${branch}`])).toBe(taskBefore);
    // 主仓状态目录未被清理（交付没有吞掉用户的人工操作状态）
    expect(fs.existsSync(path.join(ctx.repo, '.git', 'rebase-merge'))).toBe(true);
    // 中止后清除状态，重新触发 merge 动作可以完成（幂等可恢复）
    fs.rmSync(path.join(ctx.repo, '.git', 'rebase-merge'), { recursive: true, force: true });
    const retry = await ctx.delivery.startAction(task.id, 'merge', { confirmed: true });
    expect(retry.started).toBe(true);
    await ctx.delivery.waitForIdle(task.id);
    const done = ctx.delivery.getDelivery(task.id);
    expect(done?.status).toBe('done');
    expect(done?.mergeCommit).toBe(git(ctx.repo, ['rev-parse', 'master']));
  });
});


