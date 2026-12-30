/**
 * 任务开工前同步远端基线回归测试（真实 Git + 临时目录）：
 * - 远端 origin/<base> 快进领先本地时，worktree 以远端 tip 为基座（本地 base ref 不被移动）；
 * - fetch 失败（远端不可达/凭据/超时）降级为本地基线并给出提示，不阻断 worktree 创建；
 * - 无 origin remote 时不做任何 fetch，也不产生提示；
 * - 本地与远端分叉时沿用本地基线并提示交付可能需处理冲突。
 */
import { execFileSync, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { WebStore } from '../store';
import { syncBaseForWorktree } from '../git';
import { cleanupWorktree, provisionWorktree } from '../workspaces';

jest.setTimeout(120_000);

let tmp = '';
let gitConfig = '';

function gitEnv(): NodeJS.ProcessEnv {
  return { ...process.env, GIT_CONFIG_GLOBAL: gitConfig, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' };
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

function configRepo(dir: string): void {
  git(dir, ['config', 'user.name', 'Starup Tester']);
  git(dir, ['config', 'user.email', 'tester@starup.local']);
  git(dir, ['config', 'core.autocrlf', 'false']);
}

interface Ctx {
  dir: string;
  origin: string;
  repo: string;
  store: WebStore;
  worktreeRoot: string;
}

/** 临时仓库夹具：有 remote 时建 bare origin + clone（已推 master）；无 remote 时仅本地 init。 */
function setup(name: string, opts: { remote?: boolean } = {}): Ctx {
  const dir = fs.mkdtempSync(path.join(tmp, `${name}-`));
  const repo = path.join(dir, 'repo');
  const origin = path.join(dir, 'origin.git');
  if (opts.remote !== false) {
    git(dir, ['init', '-q', '--bare', '-b', 'master', origin]);
    git(dir, ['clone', '-q', origin, repo]);
    configRepo(repo);
    writeRel(repo, 'README.md', '# base sync fixture\n');
    commitIn(repo, 'init fixture');
    git(repo, ['push', '-q', '-u', 'origin', 'master']);
  } else {
    fs.mkdirSync(repo, { recursive: true });
    git(repo, ['init', '-q', '-b', 'master']);
    configRepo(repo);
    writeRel(repo, 'README.md', '# base sync fixture\n');
    commitIn(repo, 'init fixture');
  }
  const worktreeRoot = path.join(dir, 'wts');
  const store = new WebStore(path.join(dir, 'data'));
  store.setSetting('worktree_root', worktreeRoot);
  return { dir, origin, repo, store, worktreeRoot };
}

/** 另一个开发者：从 origin clone 一份，提交并推回 origin/master，返回新提交 sha。 */
function pushFromOtherClone(ctx: Ctx, rel: string, content: string, message: string): string {
  const other = path.join(ctx.dir, 'other-dev');
  git(ctx.dir, ['clone', '-q', ctx.origin, other]);
  configRepo(other);
  writeRel(other, rel, content);
  commitIn(other, message);
  git(other, ['push', '-q', 'origin', 'master']);
  return git(other, ['rev-parse', 'HEAD']);
}

function provision(ctx: Ctx, sessionId: string, title: string) {
  return provisionWorktree(ctx.store, {
    sessionId,
    workspaceId: 'ws-base-sync',
    repoRoot: ctx.repo,
    baseBranch: 'master',
    title,
  });
}

beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'starup-base-sync-'));
  gitConfig = path.join(tmp, 'empty.gitconfig');
  fs.writeFileSync(gitConfig, '');
});

afterAll(() => {
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('开工前同步远端基线', () => {
  test('远端 origin/master 快进领先：worktree 基于远端最新提交开工，本地 master ref 不被移动', async () => {
    const ctx = setup('remote-ahead');
    const localMasterBefore = git(ctx.repo, ['rev-parse', 'refs/heads/master']);
    const remoteTip = pushFromOtherClone(ctx, 'remote-only.txt', 'from remote\n', 'remote new commit');
    expect(remoteTip).not.toBe(localMasterBefore);

    const rec = await provision(ctx, '11111111-1111-1111-1111-111111111111', '远端领先任务');
    try {
      expect(rec.baseSync?.fetched).toBe(true);
      expect(rec.baseSync?.usedRemote).toBe(true);
      expect(rec.baseSync?.baseCommit).toBe(remoteTip);
      expect(rec.baseSync?.note).toContain('已同步远端 origin/master');
      expect(rec.baseSync?.note).toContain(remoteTip.slice(0, 8));
      // worktree 的 HEAD 即远端最新提交，且文件内容来自远端
      expect(git(rec.path, ['rev-parse', 'HEAD'])).toBe(remoteTip);
      expect(fs.readFileSync(path.join(rec.path, 'remote-only.txt'), 'utf8')).toContain('from remote');
      // 本地基线分支保持不动（只让 worktree 基于远端 tip，不改写本地 ref）
      expect(git(ctx.repo, ['rev-parse', 'refs/heads/master'])).toBe(localMasterBefore);
    } finally {
      await cleanupWorktree(ctx.store, rec.id, { force: true, deleteBranch: true });
      ctx.store.close();
    }
  });

  test('fetch 失败（origin 不可达）：仍按本地基线成功创建 worktree，并给出降级提示', async () => {
    const ctx = setup('fetch-fail');
    const localTip = git(ctx.repo, ['rev-parse', 'refs/heads/master']);
    // 把 origin 指到不存在的裸仓库路径：fetch 必然失败（不存在的路径，不依赖网络或凭据）
    git(ctx.repo, ['remote', 'set-url', 'origin', path.join(ctx.dir, 'missing-origin.git')]);
    expect(gitTry(ctx.repo, ['fetch', '--no-tags', 'origin', 'master']).code).not.toBe(0);

    const rec = await provision(ctx, '22222222-2222-2222-2222-222222222222', '取远端失败任务');
    try {
      expect(rec.baseSync?.fetched).toBe(false);
      expect(rec.baseSync?.usedRemote).toBe(false);
      expect(rec.baseSync?.baseCommit).toBeNull();
      expect(rec.baseSync?.note).toContain('未能从 origin 获取最新 master');
      expect(rec.baseSync?.note).toContain('本地基线');
      // worktree 正常创建并基于本地 master
      expect(git(rec.path, ['rev-parse', 'HEAD'])).toBe(localTip);
      expect(fs.readFileSync(path.join(rec.path, 'README.md'), 'utf8')).toContain('base sync fixture');
    } finally {
      await cleanupWorktree(ctx.store, rec.id, { force: true, deleteBranch: true });
      ctx.store.close();
    }
  });

  test('无 origin remote：不 fetch、不提示，worktree 基于本地 master 正常创建', async () => {
    const ctx = setup('no-origin', { remote: false });
    const localTip = git(ctx.repo, ['rev-parse', 'refs/heads/master']);

    // 直接调用：无 origin 时零 fetch、零提示
    const sync = await syncBaseForWorktree(ctx.repo, 'master');
    expect(sync).toEqual({ baseCommit: null, fetched: false, usedRemote: false, note: null });

    const rec = await provision(ctx, '33333333-3333-3333-3333-333333333333', '无远端任务');
    try {
      expect(rec.baseSync).toBeUndefined();
      expect(rec.baseSync?.note ?? null).toBeNull();
      expect(git(rec.path, ['rev-parse', 'HEAD'])).toBe(localTip);
      expect(fs.readFileSync(path.join(rec.path, 'README.md'), 'utf8')).toContain('base sync fixture');
    } finally {
      await cleanupWorktree(ctx.store, rec.id, { force: true, deleteBranch: true });
      ctx.store.close();
    }
  });

  test('本地 master 与 origin/master 分叉：沿用本地基线并提示可能需处理冲突', async () => {
    const ctx = setup('diverged');
    // 远端有他人的新提交
    const remoteTip = pushFromOtherClone(ctx, 'remote-only.txt', 'from remote\n', 'remote new commit');
    // 本地 master 也有独立提交（改不同文件，保证是真分叉而非快进）
    writeRel(ctx.repo, 'local-only.txt', 'from local\n');
    commitIn(ctx.repo, 'local commit');
    const localTip = git(ctx.repo, ['rev-parse', 'refs/heads/master']);
    expect(localTip).not.toBe(remoteTip);

    const rec = await provision(ctx, '44444444-4444-4444-4444-444444444444', '分叉任务');
    try {
      expect(rec.baseSync?.fetched).toBe(true);
      expect(rec.baseSync?.usedRemote).toBe(false);
      expect(rec.baseSync?.baseCommit).toBeNull();
      expect(rec.baseSync?.note).toContain('已分叉');
      expect(rec.baseSync?.note).toContain('本地基线');
      expect(git(rec.path, ['rev-parse', 'HEAD'])).toBe(localTip);
      expect(fs.existsSync(path.join(rec.path, 'local-only.txt'))).toBe(true);
      expect(fs.existsSync(path.join(rec.path, 'remote-only.txt'))).toBe(false);
    } finally {
      await cleanupWorktree(ctx.store, rec.id, { force: true, deleteBranch: true });
      ctx.store.close();
    }
  });

  test('本地领先远端：沿用本地基线且不产生提示噪声', async () => {
    const ctx = setup('local-ahead');
    writeRel(ctx.repo, 'local-only.txt', 'from local\n');
    commitIn(ctx.repo, 'local commit ahead');
    const localTip = git(ctx.repo, ['rev-parse', 'refs/heads/master']);

    const rec = await provision(ctx, '55555555-5555-5555-5555-555555555555', '本地领先任务');
    try {
      expect(rec.baseSync).toBeUndefined();
      expect(git(rec.path, ['rev-parse', 'HEAD'])).toBe(localTip);
    } finally {
      await cleanupWorktree(ctx.store, rec.id, { force: true, deleteBranch: true });
      ctx.store.close();
    }
  });
});
