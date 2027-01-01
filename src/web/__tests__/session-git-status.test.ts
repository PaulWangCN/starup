/**
 * 会话 Git 状态（sessionGitStatus）回归：
 * 1. 会话 cwd 不在任何 Git 仓库内时用纯 JS 向上查 `.git`，不 spawn 任何 git 子进程，并返回既有「非仓库」视图；
 * 2. 真实仓库（根目录 / 子目录 / linked worktree 的 `.git` 文件）仍返回正确的 isRepo / branch / head / changedFiles；
 * 3. worktree 字段（isWorktree / worktreePath / worktreeBranch / baseBranch / worktreeExists / worktreeRemovedAt / merged）保持不变；
 * 4. `.git` 存在但无效时仍回退为 git 的判定结果（不误判为仓库）。
 */
import * as childProcess from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { WebStore } from '../store';
import { sessionGitStatus } from '../workspaces';
import type { SessionRow, WorktreeRecord } from '../types';

// Node 的 child_process 导出属性不可重定义（jest.spyOn 会报 Cannot redefine property），
// 因此在模块级包一层可断言的 spawn：默认透传真实实现，需要证明「不 spawn」时替换为抛错实现。
jest.mock('child_process', () => {
  const actual = jest.requireActual('child_process');
  return { ...actual, spawn: jest.fn(actual.spawn) };
});

const spawnMock = childProcess.spawn as unknown as jest.Mock;
const actualSpawn = jest.requireActual('child_process').spawn as typeof childProcess.spawn;

let tmp = '';
let gitConfig = '';
let store: WebStore;
let savedEnv: Record<string, string | undefined> = {};

/** 用隔离的全局 git 配置执行 fixture 命令，避免受本机 gitconfig（钩子、签名等）影响。 */
function git(cwd: string, args: string[]): string {
  return childProcess
    .execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      env: { ...process.env, GIT_CONFIG_GLOBAL: gitConfig, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' },
    })
    .trim();
}

function makeSession(over: Partial<SessionRow> & { cwd: string }): SessionRow {
  const now = 1_700_000_000_000;
  return {
    id: 'sess-git-status',
    kind: 'task',
    title: 'git 状态回归',
    description: '',
    workspaceId: 'ws-git-status',
    workspacePath: over.cwd,
    agentId: 'builtin-assistant',
    agentName: '总控助手',
    agentIcon: '',
    agentColor: '#666666',
    isolation: false,
    gitMode: 'direct',
    branch: null,
    baseBranch: null,
    worktreeId: null,
    modelConfigId: null,
    modelId: null,
    taskStatus: 'in_progress',
    taskOrder: null,
    statusChangedAt: null,
    boardId: null,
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
    ...over,
  };
}

/** 建一个 main 分支上有一个提交的临时仓库。 */
function makeRepo(name: string): string {
  const repo = path.join(tmp, name);
  fs.mkdirSync(repo, { recursive: true });
  git(repo, ['init', '-q', '-b', 'main']);
  git(repo, ['config', 'user.name', 'StarUp Tester']);
  git(repo, ['config', 'user.email', 'tester@starup.local']);
  git(repo, ['config', 'core.autocrlf', 'false']);
  fs.writeFileSync(path.join(repo, 'README.md'), 'hello\n', 'utf8');
  git(repo, ['add', '-A']);
  git(repo, ['-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'init']);
  return repo;
}

/** 断言「非仓库」视图的既有形状（不改字段集合）。 */
function expectNonRepoView(view: Awaited<ReturnType<typeof sessionGitStatus>>, baseBranch: string | null): void {
  expect(view).toEqual({
    isRepo: false,
    repoRoot: null,
    currentBranch: null,
    head: null,
    dirty: false,
    changedFiles: [],
    ahead: null,
    isWorktree: false,
    worktreePath: null,
    worktreeBranch: null,
    baseBranch,
    worktreeExists: false,
    worktreeRemovedAt: null,
    merged: null,
  });
}

beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'starup-session-git-status-'));
  gitConfig = path.join(tmp, 'empty.gitconfig');
  fs.writeFileSync(gitConfig, '', 'utf8');
  for (const key of ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'GIT_DIR']) {
    savedEnv[key] = process.env[key];
  }
  process.env.GIT_CONFIG_GLOBAL = gitConfig;
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  // GIT_DIR 会让 git 跳过仓库发现，快速路径也会回退到 spawn git；测试里统一清掉。
  delete process.env.GIT_DIR;
  store = new WebStore(path.join(tmp, 'data'));
});

afterAll(() => {
  try {
    store.close();
  } catch {
    /* already closed */
  }
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch {
    /* Windows 文件句柄延迟释放时忽略临时目录清理失败 */
  }
});

describe('非仓库目录不启动 git 子进程', () => {
  afterEach(() => {
    spawnMock.mockReset();
    spawnMock.mockImplementation(actualSpawn);
  });

  test('普通目录与其子目录：不 spawn git，返回既有非仓库视图', async () => {
    const plain = path.join(tmp, 'plain-project');
    const nested = path.join(plain, 'src', 'deep');
    fs.mkdirSync(nested, { recursive: true });
    spawnMock.mockClear();

    spawnMock.mockImplementation(() => {
      throw new Error('非仓库目录不应 spawn 任何子进程');
    });
    const rootView = await sessionGitStatus(store, makeSession({ cwd: plain, baseBranch: 'main' }));
    expectNonRepoView(rootView, 'main');
    const nestedView = await sessionGitStatus(store, makeSession({ cwd: nested }));
    expectNonRepoView(nestedView, null);
    expect(spawnMock).not.toHaveBeenCalled();
  });

  test('会话 cwd 不存在或不是目录时同样不 spawn', async () => {
    const plain = path.join(tmp, 'plain-file');
    fs.mkdirSync(plain, { recursive: true });
    const filePath = path.join(plain, 'note.txt');
    fs.writeFileSync(filePath, 'not a dir\n', 'utf8');
    spawnMock.mockClear();

    spawnMock.mockImplementation(() => {
      throw new Error('不存在的目录不应 spawn 任何子进程');
    });
    expectNonRepoView(await sessionGitStatus(store, makeSession({ cwd: path.join(tmp, 'no-such-dir') })), null);
    expectNonRepoView(await sessionGitStatus(store, makeSession({ cwd: filePath })), null);
    expect(spawnMock).not.toHaveBeenCalled();
  });
});

describe('仓库存在时保持原有 git 判定', () => {
  test('仓库根目录：isRepo / repoRoot / branch / head / changedFiles 正确', async () => {
    const repo = makeRepo('repo-root');
    const head = git(repo, ['rev-parse', '--short', 'HEAD']);
    // 一个已跟踪文件的改动 + 一个未跟踪文件；core.quotepath=false 由 execGit 统一注入。
    fs.writeFileSync(path.join(repo, 'README.md'), 'hello changed\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'brand-new.txt'), '新文件\n', 'utf8');

    const view = await sessionGitStatus(store, makeSession({ cwd: repo, baseBranch: 'main' }));
    expect(view.isRepo).toBe(true);
    expect(view.repoRoot).toBe(fs.realpathSync.native(repo));
    expect(view.currentBranch).toBe('main');
    expect(view.head).toBe(head);
    expect(view.head).toMatch(/^[0-9a-f]{7,}$/);
    expect(view.dirty).toBe(true);
    expect(view.changedFiles).toEqual(
      expect.arrayContaining([
        { status: ' M', path: 'README.md' },
        { status: '??', path: 'brand-new.txt' },
      ])
    );
    expect(view.changedFiles).toHaveLength(2);
    expect(view.ahead).toBeNull();
    expect(view.isWorktree).toBe(false);
    expect(view.worktreePath).toBeNull();
    expect(view.worktreeBranch).toBeNull();
    expect(view.worktreeExists).toBe(false);
    expect(view.worktreeRemovedAt).toBeNull();
    expect(view.merged).toBeNull();
  });

  test('仓库子目录：repoRoot 指向仓库根，分支与改动列表与根目录一致', async () => {
    const repo = makeRepo('repo-subdir');
    const sub = path.join(repo, 'packages', 'app');
    fs.mkdirSync(sub, { recursive: true });
    fs.writeFileSync(path.join(sub, 'index.ts'), 'export const x = 1;\n', 'utf8');

    const view = await sessionGitStatus(store, makeSession({ cwd: sub }));
    expect(view.isRepo).toBe(true);
    expect(view.repoRoot).toBe(fs.realpathSync.native(repo));
    expect(view.currentBranch).toBe('main');
    expect(view.dirty).toBe(true);
    // git status --porcelain 对未跟踪的新目录折叠为目录项。
    expect(view.changedFiles).toEqual([{ status: '??', path: 'packages/' }]);
  });

  test('干净仓库：dirty=false、changedFiles 为空', async () => {
    const repo = makeRepo('repo-clean');
    const view = await sessionGitStatus(store, makeSession({ cwd: repo }));
    expect(view.isRepo).toBe(true);
    expect(view.dirty).toBe(false);
    expect(view.changedFiles).toEqual([]);
  });

  test('无效 .git 标记仍交给 git 判定并回退为非仓库（不误判）', async () => {
    const fake = path.join(tmp, 'broken-git-marker');
    fs.mkdirSync(fake, { recursive: true });
    // 形如 linked worktree 的 gitfile，但指向不存在的 gitdir。
    fs.writeFileSync(path.join(fake, '.git'), 'gitdir: /no/such/gitdir\n', 'utf8');

    spawnMock.mockClear();
    const view = await sessionGitStatus(store, makeSession({ cwd: fake }));
    expectNonRepoView(view, null);
    // 找到 `.git` 标记时仍交给 git 自己判定（4 条并行探测命令），不靠快速路径下结论。
    expect(spawnMock).toHaveBeenCalled();
  });
});

describe('worktree 字段保持', () => {
  function setupWorktree(name: string): { repo: string; worktreeDir: string; branch: string; rec: WorktreeRecord } {
    const repo = makeRepo(`${name}-repo`);
    const worktreeDir = path.join(tmp, 'wts', name);
    fs.mkdirSync(path.dirname(worktreeDir), { recursive: true });
    const branch = `starup/${name}`;
    git(repo, ['worktree', 'add', '-q', '-b', branch, worktreeDir, 'main']);
    const rec: WorktreeRecord = {
      id: `wt-${name}`,
      sessionId: null,
      repoRoot: repo,
      repoName: `${name}-repo`,
      path: worktreeDir,
      branch,
      baseBranch: 'main',
      createdAt: 1_700_000_000_000,
      removedAt: null,
    };
    store.insertWorktree(rec);
    return { repo, worktreeDir, branch, rec };
  }

  test('linked worktree（.git 是文件）：isRepo/branch 正确，worktree 字段完整且 merged=false', async () => {
    const { repo, worktreeDir, branch, rec } = setupWorktree('linked');
    // linked worktree 的 `.git` 是文件而不是目录——快速路径必须能识别它。
    expect(fs.statSync(path.join(worktreeDir, '.git')).isFile()).toBe(true);
    // 在 worktree 分支上新增一个未合入 main 的提交，验证 merged=false 的判定仍走真实 git。
    fs.writeFileSync(path.join(worktreeDir, 'work.txt'), 'work\n', 'utf8');
    git(worktreeDir, ['add', '-A']);
    git(worktreeDir, ['-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'worktree commit']);

    const session = makeSession({
      cwd: worktreeDir,
      isolation: true,
      gitMode: 'worktree',
      branch,
      baseBranch: 'main',
      worktreeId: rec.id,
    });
    const view = await sessionGitStatus(store, session);
    expect(view.isRepo).toBe(true);
    expect(view.repoRoot).toBe(fs.realpathSync.native(worktreeDir));
    expect(view.currentBranch).toBe(branch);
    expect(view.head).toBe(git(worktreeDir, ['rev-parse', '--short', 'HEAD']));
    expect(view.isWorktree).toBe(true);
    expect(view.worktreePath).toBe(worktreeDir);
    expect(view.worktreeBranch).toBe(branch);
    expect(view.baseBranch).toBe('main');
    expect(view.worktreeExists).toBe(true);
    expect(view.worktreeRemovedAt).toBeNull();
    expect(view.merged).toBe(false);

    // worktree 内新文件 → 改动列表可见（分支仍是 worktree 分支）。
    fs.writeFileSync(path.join(worktreeDir, 'dirty.txt'), 'x\n', 'utf8');
    const dirtyView = await sessionGitStatus(store, session);
    expect(dirtyView.dirty).toBe(true);
    expect(dirtyView.changedFiles).toEqual([{ status: '??', path: 'dirty.txt' }]);
    expect(dirtyView.currentBranch).toBe(branch);
    // 主仓库目录本身不受影响。
    expect(git(repo, ['status', '--porcelain'])).toBe('');
  });

  test('worktree 已移除且目录不存在：worktreeExists=false、merged=null、保留 worktreeRemovedAt', async () => {
    const { rec } = setupWorktree('removed');
    const removedAt = 1_700_000_123_456;
    const removedRec: WorktreeRecord = {
      ...rec,
      id: 'wt-removed-gone',
      path: path.join(tmp, 'wts', 'removed-gone'),
      branch: 'starup/removed-gone',
      removedAt,
    };
    store.insertWorktree(removedRec);

    // 会话 cwd 是一个非仓库目录，worktree 记录已标记移除。
    const plain = path.join(tmp, 'plain-for-removed-wt');
    fs.mkdirSync(plain, { recursive: true });
    const view = await sessionGitStatus(
      store,
      makeSession({
        cwd: plain,
        isolation: true,
        gitMode: 'worktree',
        branch: removedRec.branch,
        baseBranch: 'main',
        worktreeId: removedRec.id,
      })
    );
    expect(view.isRepo).toBe(false);
    expect(view.isWorktree).toBe(true);
    expect(view.worktreePath).toBe(removedRec.path);
    expect(view.worktreeBranch).toBe('starup/removed-gone');
    expect(view.baseBranch).toBe('main');
    expect(view.worktreeExists).toBe(false);
    expect(view.worktreeRemovedAt).toBe(removedAt);
    expect(view.merged).toBeNull();
  });
});
