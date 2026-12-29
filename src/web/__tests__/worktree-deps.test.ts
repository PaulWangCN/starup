/**
 * Worktree 依赖共享与安全清理回归测试（真实 Git + 临时目录）：
 * - 新建会话/并行步骤 worktree 自动挂接主仓 node_modules（仅当被 git 忽略），build/test 可找到工具链；
 * - 清理 worktree（会话清理 / 步骤清理 / 旧数据里手工建的 junction）只解除链接本身，绝不删除主仓依赖；
 * - 仓库未忽略 node_modules 时不建立链接，避免污染工作树状态。
 */
import { execFileSync, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { WebStore } from '../store';
import { cleanupStepWorkspace, cleanupWorktree, createStepWorkspace, provisionWorktree } from '../workspaces';
import { ensureWorktreeDepsIgnored, isLinkedWorktreeDeps } from '../worktreeDeps';

jest.setTimeout(90000);

let tmp = '';
let gitConfig = '';

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_CONFIG_GLOBAL: gitConfig, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' },
  }).trim();
}

function makeRepo(name: string, opts: { ignoreNodeModules?: boolean } = {}): string {
  const repo = path.join(tmp, name);
  fs.mkdirSync(repo, { recursive: true });
  git(repo, ['init', '-q', '-b', 'master']);
  git(repo, ['config', 'user.name', 'Starup Tester']);
  git(repo, ['config', 'user.email', 'tester@starup.local']);
  git(repo, ['config', 'core.autocrlf', 'false']);
  if (opts.ignoreNodeModules !== false) fs.writeFileSync(path.join(repo, '.gitignore'), 'node_modules/\n');
  fs.writeFileSync(path.join(repo, 'README.md'), '# fixture\n');
  git(repo, ['add', '-A']);
  git(repo, ['-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'init']);
  // 依赖目录在首次提交之后才生成，保证未被忽略的仓库也不会把它提交进版本库。
  fs.mkdirSync(path.join(repo, 'node_modules', 'sentinel-pkg'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'node_modules', 'sentinel-pkg', 'index.js'), 'module.exports = 42;\n');
  return repo;
}

function sentinel(repo: string): boolean {
  return fs.existsSync(path.join(repo, 'node_modules', 'sentinel-pkg', 'index.js'));
}

beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'starup-worktree-deps-'));
  gitConfig = path.join(tmp, 'empty.gitconfig');
  fs.writeFileSync(gitConfig, '');
});

afterAll(() => {
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('worktree 依赖共享与安全清理', () => {
  test('并行步骤 worktree 自动挂接 node_modules 且不污染 git 状态；清理后主仓依赖完好、分支已删', async () => {
    const repo = makeRepo('step-repo');
    const dir = path.join(tmp, 'step-wts', 's1');
    const branch = 'starup-step-deps-1';
    await createStepWorkspace(repo, { dir, branch, baseCommit: 'HEAD' });
    try {
      expect(isLinkedWorktreeDeps(dir)).toBe(true);
      expect(fs.readFileSync(path.join(dir, 'node_modules', 'sentinel-pkg', 'index.js'), 'utf8')).toContain('42');
      expect(git(dir, ['status', '--porcelain'])).toBe('');
    } finally {
      await cleanupStepWorkspace(repo, { dir, branch });
    }
    expect(fs.existsSync(dir)).toBe(false);
    expect(sentinel(repo)).toBe(true);
    expect(git(repo, ['branch', '--list', branch])).toBe('');
  });

  test('会话 worktree provisionWorktree 自动挂接依赖；cleanupWorktree 强清不删除主仓 node_modules 内容', async () => {
    const repo = makeRepo('session-repo');
    const store = new WebStore(path.join(tmp, 'data-session'));
    try {
      store.setSetting('worktree_root', path.join(tmp, 'session-wts'));
      const rec = await provisionWorktree(store, {
        sessionId: '11111111-1111-1111-1111-111111111111',
        workspaceId: 'ws-session',
        repoRoot: repo,
        baseBranch: 'master',
        title: '依赖共享',
      });
      expect(isLinkedWorktreeDeps(rec.path)).toBe(true);
      expect(git(rec.path, ['status', '--porcelain'])).toBe('');
      expect(fs.readFileSync(path.join(rec.path, 'node_modules', 'sentinel-pkg', 'index.js'), 'utf8')).toContain('42');

      await cleanupWorktree(store, rec.id, { force: true, deleteBranch: true });
      expect(fs.existsSync(rec.path)).toBe(false);
      // 主仓真实 node_modules 内容必须完好，不能被 worktree 清理跟随链接清空
      expect(sentinel(repo)).toBe(true);
      expect(store.getWorktreeRecord(rec.id)?.removedAt).toBeTruthy();
    } finally {
      store.close();
    }
  });

  test('旧数据里手工建的 node_modules junction：清理时先解除链接，主仓依赖仍完好', async () => {
    const repo = makeRepo('legacy-repo');
    const dir = path.join(tmp, 'legacy-wt', 'old1');
    const branch = 'starup-step-legacy';
    // 模拟修复前创建的 worktree：手工 git worktree add，没有自动挂接；随后人工建 junction 共享依赖
    git(repo, ['worktree', 'add', '-q', '-b', branch, dir, 'master']);
    fs.symlinkSync(path.join(repo, 'node_modules'), path.join(dir, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
    expect(isLinkedWorktreeDeps(dir)).toBe(true);

    await cleanupStepWorkspace(repo, { dir, branch });
    expect(fs.existsSync(dir)).toBe(false);
    expect(sentinel(repo)).toBe(true);
  });

  test('仓库未忽略 node_modules 时不建立链接，避免把共享依赖当作未跟踪改动', async () => {
    const repo = makeRepo('no-ignore-repo', { ignoreNodeModules: false });
    const dir = path.join(tmp, 'no-ignore-wt', 's1');
    const branch = 'starup-step-no-ignore';
    await createStepWorkspace(repo, { dir, branch, baseCommit: 'HEAD' });
    try {
      expect(isLinkedWorktreeDeps(dir)).toBe(false);
      expect(fs.existsSync(path.join(dir, 'node_modules'))).toBe(false);
      expect(git(dir, ['status', '--porcelain'])).toBe('');
    } finally {
      await cleanupStepWorkspace(repo, { dir, branch });
    }
    expect(sentinel(repo)).toBe(true);
  });

  test('非目录的 node_modules 不被目录忽略规则命中时，补写 worktree 本地 exclude 保持状态干净', () => {
    const repo = makeRepo('ignore-repo');
    fs.rmSync(path.join(repo, 'node_modules'), { recursive: true, force: true });
    // 用同名普通文件模拟 POSIX 目录符号链接（Git 视为非目录）：`.gitignore` 的 `node_modules/` 不会命中它。
    fs.writeFileSync(path.join(repo, 'node_modules'), 'not-a-real-dir\n');
    expect(git(repo, ['status', '--porcelain'])).toBe('?? node_modules');
    expect(spawnSync('git', ['check-ignore', '-q', '--', 'node_modules'], { cwd: repo }).status).toBe(1);

    expect(ensureWorktreeDepsIgnored(repo)).toBe(true);
    expect(spawnSync('git', ['check-ignore', '-q', '--', 'node_modules'], { cwd: repo }).status).toBe(0);
    expect(git(repo, ['status', '--porcelain'])).toBe('');
  });
});
