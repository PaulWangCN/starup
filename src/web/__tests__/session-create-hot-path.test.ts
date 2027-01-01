/**
 * 新建会话热路径回归（真实 Git + 临时目录）：
 * - 新建 worktree 会话（看板任务创建时立即建 worktree）的创建路径不调用 `git status`（刚签出 worktree 的首次 status 会因 racy-git
 *   对全部跟踪文件做内容校验，冷读慢的机器上可达数秒）；依赖挂接改用 check-ignore 判定忽略。
 * - 新鲜期内会话详情/消息快照直接给已知状态（干净、分支与基线同提交），不触发实时 worktree 探测；
 *   后台预热完成后恢复实时探测（改动文件后详情立即变脏）。
 * - repoLockKeyFor 对同一仓库目录的重复解析命中短期缓存；isBranchMerged 单次 merge-base 判定。
 */
import * as cp from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { WebStore } from '../store';
import { WebRunner } from '../runner';
import { repoLockKeyFor } from '../repoLock';
import { isBranchMerged } from '../git';

jest.mock('child_process', () => {
  const actual = jest.requireActual('child_process');
  return {
    ...actual,
    spawn: jest.fn((...args: any[]) => (actual.spawn as any)(...args)),
    spawnSync: jest.fn((...args: any[]) => (actual.spawnSync as any)(...args)),
    execFileSync: jest.fn((...args: any[]) => (actual.execFileSync as any)(...args)),
  };
});

type CpMock = { spawn: jest.Mock; spawnSync: jest.Mock; execFileSync: jest.Mock };
const cpMock = cp as unknown as CpMock;
// 模块导出对象（与 runner 等模块 require 到的同一个对象）；用它 spy 被替换的导出函数。
// eslint-disable-next-line @typescript-eslint/no-var-requires
const workspacesModule = require('../workspaces') as typeof import('../workspaces');

jest.setTimeout(60000);

let tmp = '';
let gitConfig = '';

function git(cwd: string, args: string[]): string {
  return cp.execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_CONFIG_GLOBAL: gitConfig, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' },
  }).trim();
}

function makeRepo(name: string): string {
  const repo = path.join(tmp, name);
  fs.mkdirSync(repo, { recursive: true });
  git(repo, ['init', '-q', '-b', 'master']);
  git(repo, ['config', 'user.name', 'Starup Tester']);
  git(repo, ['config', 'user.email', 'tester@starup.local']);
  git(repo, ['config', 'core.autocrlf', 'false']);
  fs.writeFileSync(path.join(repo, '.gitignore'), 'node_modules/\n');
  fs.writeFileSync(path.join(repo, 'README.md'), '# hot path fixture\n');
  git(repo, ['add', '-A']);
  git(repo, ['-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'init']);
  fs.mkdirSync(path.join(repo, 'node_modules', 'sentinel-pkg'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'node_modules', 'sentinel-pkg', 'index.js'), 'module.exports = 42;\n');
  return repo;
}

function clearCpMocks(): void {
  cpMock.spawn.mockClear();
  cpMock.spawnSync.mockClear();
  cpMock.execFileSync.mockClear();
}

beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'starup-session-hot-path-'));
  gitConfig = path.join(tmp, 'empty.gitconfig');
  fs.writeFileSync(gitConfig, '');
});

afterAll(() => {
  try {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch {
    /* ignore */
  }
});

test('新建任务（worktree）不触发首次 git status：创建响应与首次消息快照走已知状态，预热完成后恢复实时探测', async () => {
  const repo = makeRepo('hot-repo');
  const store = new WebStore(path.join(tmp, 'data-hot'));
  const runner = new WebRunner(store, {} as never);
  const worktreeInfoSpy = jest.spyOn(workspacesModule, 'worktreeInfo');
  try {
    store.setSetting('worktree_root', path.join(tmp, 'wts-hot'));
    const workspaceId = 'ws-hot';
    store.insertWorkspace({
      id: workspaceId,
      name: 'hot',
      path: repo,
      baseBranch: null,
      color: null,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });

    clearCpMocks();
    // 普通对话创建不再建 worktree（延迟到「开始开发」）；创建阶段立即建 worktree 的是看板任务。
    const created = await runner.createTask({
      workspaceId,
      title: '热路径任务',
      description: '',
      isolation: true,
      autoFlow: false,
    });
    const detail = created.task;
    const syncCalls: string[][] = [...cpMock.spawnSync.mock.calls, ...cpMock.execFileSync.mock.calls].map((c) =>
      (Array.isArray(c[1]) ? c[1] : []).map(String)
    );
    expect(detail.gitMode).toBe('worktree');
    expect(detail.worktree).toMatchObject({ exists: true, dirty: false, merged: true });
    expect(detail.worktree?.path).toBe(detail.cwd);
    // 创建路径：没有 git status（挂接依赖改用 check-ignore），也没有实时 worktree 探测
    expect(syncCalls.filter((args) => args.includes('status'))).toEqual([]);
    expect(syncCalls.some((args) => args.includes('check-ignore'))).toBe(true);
    expect(worktreeInfoSpy).not.toHaveBeenCalled();

    // 紧随其后的首屏消息快照同样不触发实时探测（否则会撞上首次 status 的数秒校验）
    const view = await runner.getMessagesView(detail.id);
    expect(view.session.worktree).toMatchObject({ exists: true, dirty: false, merged: true });
    expect(worktreeInfoSpy).not.toHaveBeenCalled();

    // 后台预热完成后恢复实时探测：改动文件后详情立刻变脏
    const worktreeId = detail.worktree!.id;
    let resumed = false;
    for (let i = 0; i < 400; i++) {
      if (!(runner as any).freshWorktrees.has(worktreeId)) {
        resumed = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(resumed).toBe(true);
    worktreeInfoSpy.mockClear();
    const live = await runner.getSession(detail.id);
    expect(worktreeInfoSpy).toHaveBeenCalledTimes(1);
    expect(live.worktree).toMatchObject({ exists: true, dirty: false, merged: true });
    fs.writeFileSync(path.join(detail.cwd, 'change.txt'), 'x\n');
    const dirty = await runner.getSession(detail.id);
    expect(dirty.worktree).toMatchObject({ dirty: true, merged: true });

    await runner.cleanupSessionWorktree(detail.id, { force: true, deleteBranch: true });
    expect(fs.existsSync(detail.cwd)).toBe(false);
    // 依赖链接解除后清理不得伤及主仓 node_modules
    expect(fs.existsSync(path.join(repo, 'node_modules', 'sentinel-pkg', 'index.js'))).toBe(true);
  } finally {
    worktreeInfoSpy.mockRestore();
    try {
      store.close();
    } catch {
      /* ignore */
    }
  }
});

test('repoLockKeyFor 对同一仓库目录的重复解析命中短期缓存，只 spawn 一次 git', async () => {
  const repo = makeRepo('lock-cache-repo');
  clearCpMocks();
  const first = await repoLockKeyFor(repo);
  const second = await repoLockKeyFor(repo);
  expect(first).toBe(second);
  expect(first.startsWith('git:')).toBe(true);
  expect(cpMock.spawn.mock.calls.length).toBe(1);
});

test('isBranchMerged 单次 merge-base 判定：已合并 / 未合并 / 缺失分支语义不变', async () => {
  const repo = makeRepo('merged-repo');
  git(repo, ['checkout', '-q', '-b', 'feature']);
  fs.writeFileSync(path.join(repo, 'feature.txt'), 'feature\n');
  git(repo, ['add', '-A']);
  git(repo, ['-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'feature work']);
  git(repo, ['checkout', '-q', 'master']);

  expect(await isBranchMerged(repo, 'master', 'master')).toBe(true);
  expect(await isBranchMerged(repo, 'feature', 'master')).toBe(false);
  clearCpMocks();
  expect(await isBranchMerged(repo, 'no-such-branch', 'master')).toBe(false);
  expect(await isBranchMerged(repo, 'master', 'no-such-branch')).toBe(false);
  // 缺失分支也只启动一次 git（不再先 refExists 两次）
  expect(cpMock.spawn.mock.calls.length).toBe(2);
});
