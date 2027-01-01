/**
 * 「新建对话不建 worktree，开始开发（对话转任务）时才建」回归（真实 Git + 临时目录）：
 * - 新建普通对话（isolation 默认 true）不创建 worktree：无 worktree 记录、无目录/分支，会话为 direct；
 * - 对话转任务（startTaskFromChat）按隔离意向补建 worktree 并回填会话行（cwd/branch/baseBranch/worktreeId/gitMode）；
 * - isolation=false 的对话转任务后仍直接运行，不建 worktree、不报错；
 * - provisionWorktree 失败时抛可读错误，对话仍是 chat，且无残留 worktree 记录/目录/分支；
 * - 提升失败（promoteChatToTask 返回 null）时回滚刚补建的 worktree（记录/目录/分支），对话仍是 chat；
 * - 新建任务（createTask，对应新建任务弹窗路径）仍在创建时立即建 worktree；
 * - 并发调用 startTaskFromChat 只提升一次，不会留下多条 worktree 记录。
 */
import * as cp from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { WebStore } from '../store';
import { WebRunner } from '../runner';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const workspacesModule = require('../workspaces') as typeof import('../workspaces');

jest.setTimeout(60000);

let tmp = '';
let gitConfig = '';

function git(cwd: string, args: string[]): string {
  return cp
    .execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, GIT_CONFIG_GLOBAL: gitConfig, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' },
    })
    .trim();
}

function makeRepo(name: string): string {
  const repo = path.join(tmp, name);
  fs.mkdirSync(repo, { recursive: true });
  git(repo, ['init', '-q', '-b', 'master']);
  git(repo, ['config', 'user.name', 'Starup Tester']);
  git(repo, ['config', 'user.email', 'tester@starup.local']);
  git(repo, ['config', 'core.autocrlf', 'false']);
  fs.writeFileSync(path.join(repo, '.gitignore'), 'node_modules/\n');
  fs.writeFileSync(path.join(repo, 'README.md'), '# deferred worktree fixture\n');
  git(repo, ['add', '-A']);
  git(repo, ['-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'init']);
  fs.mkdirSync(path.join(repo, 'node_modules', 'sentinel-pkg'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'node_modules', 'sentinel-pkg', 'index.js'), 'module.exports = 42;\n');
  return repo;
}

function samePath(a: string, b: string): boolean {
  return path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
}

function listBranchNames(repo: string): string[] {
  return git(repo, ['branch', '--list', '--format=%(refname:short)'])
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
}

interface Ctx {
  repo: string;
  worktreeRoot: string;
  store: WebStore;
  runner: WebRunner;
  workspaceId: string;
}

function setup(name: string, opts: { worktreeRoot?: (repo: string) => string } = {}): Ctx {
  const repo = makeRepo(name);
  const worktreeRoot = opts.worktreeRoot ? opts.worktreeRoot(repo) : path.join(tmp, `${name}-wts`);
  const store = new WebStore(path.join(tmp, `${name}-data`));
  store.setSetting('worktree_root', worktreeRoot);
  const runner = new WebRunner(store, {} as never);
  const workspaceId = `ws-${name}`;
  store.insertWorkspace({
    id: workspaceId,
    name,
    path: repo,
    baseBranch: null,
    color: null,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });
  return { repo, worktreeRoot, store, runner, workspaceId };
}

function activeWorktrees(store: WebStore, sessionId?: string) {
  return store
    .listWorktreeRecords()
    .filter((w) => w.removedAt === null && (sessionId === undefined || w.sessionId === sessionId));
}

function closeCtx(ctx: Ctx): void {
  try {
    ctx.store.close();
  } catch {
    /* ignore */
  }
}

beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'starup-worktree-deferred-'));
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

test('Git 工作区新建普通对话（isolation 默认 true）不建 worktree，也不调用 provisionWorktree', async () => {
  const ctx = setup('chat-create');
  const provisionSpy = jest.spyOn(workspacesModule, 'provisionWorktree');
  try {
    const detail = await ctx.runner.createChatSession({ workspaceId: ctx.workspaceId, title: '聊聊需求' });
    expect(provisionSpy).not.toHaveBeenCalled();

    const row = ctx.store.getSessionRow(detail.id)!;
    expect(row.kind).toBe('chat');
    expect(row.gitMode).toBe('direct');
    expect(row.isolation).toBe(true); // 隔离意向位保留，供开始开发时使用
    expect(samePath(row.cwd, ctx.repo)).toBe(true);
    expect(row.branch).toBe('master');
    expect(row.baseBranch).toBe('master');
    expect(row.worktreeId).toBeNull();

    expect(detail.gitMode).toBe('direct');
    expect(detail.worktree).toBeNull();
    expect(detail.isolation).toBe(true);

    expect(ctx.store.listWorktreeRecords()).toHaveLength(0);
    expect(fs.existsSync(ctx.worktreeRoot)).toBe(false);
    // 主仓库没有多出 worktree（git worktree add 未执行）
    expect(git(ctx.repo, ['worktree', 'list', '--porcelain']).match(/^worktree /gm)).toHaveLength(1);
    expect(listBranchNames(ctx.repo)).toEqual(['master']);
  } finally {
    provisionSpy.mockRestore();
    closeCtx(ctx);
  }
});

test('该对话开始开发（startTaskFromChat）时才建 worktree 并回填会话行', async () => {
  const ctx = setup('chat-promote');
  try {
    const chat = await ctx.runner.createChatSession({ workspaceId: ctx.workspaceId, title: '实现新功能' });
    expect(chat.gitMode).toBe('direct');

    const started = await ctx.runner.startTaskFromChat(chat.id, {
      title: '实现新功能',
      goal: '在隔离工作区完成改动',
      autoStart: false,
    });
    expect(started.task.id).toBe(chat.id);
    expect(started.task.kind).toBe('task');
    expect(started.task.gitMode).toBe('worktree');

    const row = ctx.store.getSessionRow(chat.id)!;
    expect(row.kind).toBe('task');
    expect(row.gitMode).toBe('worktree');
    expect(row.isolation).toBe(true);
    expect(row.worktreeId).toBeTruthy();
    const rec = ctx.store.getWorktreeRecord(row.worktreeId as string)!;
    expect(rec.sessionId).toBe(chat.id);
    expect(rec.removedAt).toBeNull();
    expect(row.cwd).toBe(rec.path);
    expect(row.branch).toBe(rec.branch);
    expect(row.baseBranch).toBe(rec.baseBranch);
    expect(fs.existsSync(rec.path)).toBe(true);
    expect(git(rec.path, ['rev-parse', '--abbrev-ref', 'HEAD'])).toBe(rec.branch);
    expect(activeWorktrees(ctx.store, chat.id)).toHaveLength(1);
    // 主仓库工作区保持原样（分支与目录未动）
    expect(git(ctx.repo, ['rev-parse', '--abbrev-ref', 'HEAD'])).toBe('master');
    expect(git(ctx.repo, ['status', '--porcelain'])).toBe('');
  } finally {
    closeCtx(ctx);
  }
});

test('isolation=false 的对话开始开发后仍直接运行，不建 worktree 也不报错', async () => {
  const ctx = setup('chat-direct');
  try {
    const chat = await ctx.runner.createChatSession({
      workspaceId: ctx.workspaceId,
      title: '直接运行对话',
      isolation: false,
    });
    const started = await ctx.runner.startTaskFromChat(chat.id, { title: '直接运行任务', autoStart: false });
    expect(started.task.kind).toBe('task');
    expect(started.task.gitMode).toBe('direct');

    const row = ctx.store.getSessionRow(chat.id)!;
    expect(row.kind).toBe('task');
    expect(row.gitMode).toBe('direct');
    expect(row.isolation).toBe(false);
    expect(row.worktreeId).toBeNull();
    expect(samePath(row.cwd, ctx.repo)).toBe(true);
    expect(ctx.store.listWorktreeRecords()).toHaveLength(0);
    expect(git(ctx.repo, ['worktree', 'list', '--porcelain']).match(/^worktree /gm)).toHaveLength(1);
  } finally {
    closeCtx(ctx);
  }
});

test('开始开发时 provisionWorktree 失败：抛可读错误，对话仍是 chat，无残留 worktree 记录/目录/分支', async () => {
  // worktree 根目录放在仓库内部 → provisionWorktree 在建目录/分支前就拒绝，失败无副作用。
  const ctx = setup('chat-provision-fail', {
    worktreeRoot: (repo) => {
      const inside = path.join(repo, 'nested-wts');
      fs.mkdirSync(inside, { recursive: true });
      return inside;
    },
  });
  try {
    const chat = await ctx.runner.createChatSession({ workspaceId: ctx.workspaceId, title: '会失败的开发' });
    expect(ctx.store.getSessionRow(chat.id)!.kind).toBe('chat');

    await expect(
      ctx.runner.startTaskFromChat(chat.id, { title: '会失败的任务', autoStart: false })
    ).rejects.toThrow(/Worktree 根目录位于 Git 仓库内/);

    const row = ctx.store.getSessionRow(chat.id)!;
    expect(row.kind).toBe('chat');
    expect(row.gitMode).toBe('direct');
    expect(row.isolation).toBe(true);
    expect(row.worktreeId).toBeNull();
    expect(samePath(row.cwd, ctx.repo)).toBe(true);
    expect(row.taskStatus).toBeNull();
    expect(ctx.store.listWorktreeRecords()).toHaveLength(0);
    expect(listBranchNames(ctx.repo)).toEqual(['master']);
    expect(git(ctx.repo, ['worktree', 'list', '--porcelain']).match(/^worktree /gm)).toHaveLength(1);
    expect(fs.existsSync(ctx.worktreeRoot) ? fs.readdirSync(ctx.worktreeRoot) : []).toEqual([]);
  } finally {
    closeCtx(ctx);
  }
});

test('提升失败（promoteChatToTask 返回 null）时回滚刚补建的 worktree：对话仍是 chat，无残留记录/目录/分支', async () => {
  const ctx = setup('chat-promote-rollback');
  try {
    const chat = await ctx.runner.createChatSession({ workspaceId: ctx.workspaceId, title: '提升失败回滚' });
    const promoteSpy = jest.spyOn(ctx.store, 'promoteChatToTask').mockReturnValueOnce(null);
    try {
      await expect(
        ctx.runner.startTaskFromChat(chat.id, { title: '提升失败任务', autoStart: false })
      ).rejects.toThrow(/对话状态已变化/);
    } finally {
      promoteSpy.mockRestore();
    }
    // 补建的 worktree 已被回滚：没有活跃记录，目录与分支都被清掉
    expect(activeWorktrees(ctx.store, chat.id)).toHaveLength(0);
    const all = ctx.store.listWorktreeRecords().filter((w) => w.sessionId === chat.id);
    expect(all.length).toBeLessThanOrEqual(1);
    for (const rec of all) {
      expect(rec.removedAt).not.toBeNull();
      expect(fs.existsSync(rec.path)).toBe(false);
      expect(listBranchNames(ctx.repo)).not.toContain(rec.branch);
    }
    const row = ctx.store.getSessionRow(chat.id)!;
    expect(row.kind).toBe('chat');
    expect(row.gitMode).toBe('direct');
    expect(row.worktreeId).toBeNull();
    expect(samePath(row.cwd, ctx.repo)).toBe(true);
    expect(git(ctx.repo, ['worktree', 'list', '--porcelain']).match(/^worktree /gm)).toHaveLength(1);
    // 回滚不伤主仓依赖
    expect(fs.existsSync(path.join(ctx.repo, 'node_modules', 'sentinel-pkg', 'index.js'))).toBe(true);

    // 回滚后同一对话仍可正常开始开发
    const retried = await ctx.runner.startTaskFromChat(chat.id, { title: '重试成功任务', autoStart: false });
    expect(retried.task.kind).toBe('task');
    expect(retried.task.gitMode).toBe('worktree');
    const promoted = ctx.store.getSessionRow(chat.id)!;
    expect(promoted.kind).toBe('task');
    expect(activeWorktrees(ctx.store, chat.id)).toHaveLength(1);
  } finally {
    closeCtx(ctx);
  }
});

test('并发调用 startTaskFromChat 只提升一次，不产生多条 worktree 记录', async () => {
  const ctx = setup('chat-concurrent');
  try {
    const chat = await ctx.runner.createChatSession({ workspaceId: ctx.workspaceId, title: '并发开发' });
    const results = await Promise.allSettled([
      ctx.runner.startTaskFromChat(chat.id, { title: '并发开发', autoStart: false }),
      ctx.runner.startTaskFromChat(chat.id, { title: '并发开发', autoStart: false }),
    ]);
    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(String(rejected[0].reason?.message || rejected[0].reason)).toMatch(/无法转成任务/);
    const row = ctx.store.getSessionRow(chat.id)!;
    expect(row.kind).toBe('task');
    expect(row.gitMode).toBe('worktree');
    expect(activeWorktrees(ctx.store, chat.id)).toHaveLength(1);
    expect(
      listBranchNames(ctx.repo).filter((b) => b.startsWith('starup/') && b.includes(chat.id.replace(/-/g, '').slice(0, 6)))
    ).toHaveLength(1);
  } finally {
    closeCtx(ctx);
  }
});

test('旧版本创建时就带 worktree 的对话：开始开发沿用原 worktree，不重复创建', async () => {
  const ctx = setup('chat-legacy-worktree');
  try {
    const chat = await ctx.runner.createChatSession({ workspaceId: ctx.workspaceId, title: '旧版隔离对话' });
    // 模拟旧版本行为：对话创建时就已建好 worktree 并回填会话行
    const legacy = await workspacesModule.provisionWorktree(ctx.store, {
      sessionId: chat.id,
      workspaceId: ctx.workspaceId,
      repoRoot: ctx.repo,
      baseBranch: 'master',
      title: '旧版隔离对话',
    });
    ctx.store.updateSession(chat.id, {
      cwd: legacy.path,
      branch: legacy.branch,
      baseBranch: legacy.baseBranch,
      worktreeId: legacy.id,
      gitMode: 'worktree',
      isolation: true,
    });

    const started = await ctx.runner.startTaskFromChat(chat.id, { title: '沿用旧 worktree', autoStart: false });
    expect(started.task.gitMode).toBe('worktree');
    const row = ctx.store.getSessionRow(chat.id)!;
    expect(row.kind).toBe('task');
    expect(row.worktreeId).toBe(legacy.id);
    expect(row.cwd).toBe(legacy.path);
    expect(row.branch).toBe(legacy.branch);
    const recs = ctx.store.listWorktreeRecords().filter((w) => w.sessionId === chat.id);
    expect(recs.map((r) => r.id)).toEqual([legacy.id]);
    expect(listBranchNames(ctx.repo).filter((b) => b !== 'master')).toEqual([legacy.branch]);
  } finally {
    closeCtx(ctx);
  }
});

test('新建任务（createTask，对应新建任务弹窗路径）仍在创建时立即建 worktree', async () => {
  const ctx = setup('task-create');
  try {
    const created = await ctx.runner.createTask({
      workspaceId: ctx.workspaceId,
      title: '新建任务直接隔离',
      description: '',
      isolation: true,
      autoFlow: false,
    });
    const task = created.task;
    expect(task.kind).toBe('task');
    expect(task.gitMode).toBe('worktree');
    expect(task.worktree).toBeTruthy();

    const row = ctx.store.getSessionRow(task.id)!;
    expect(row.kind).toBe('task');
    expect(row.gitMode).toBe('worktree');
    expect(row.isolation).toBe(true);
    expect(row.worktreeId).toBeTruthy();
    const rec = ctx.store.getWorktreeRecord(row.worktreeId as string)!;
    expect(rec.sessionId).toBe(task.id);
    expect(rec.removedAt).toBeNull();
    expect(samePath(row.cwd, rec.path)).toBe(true);
    expect(fs.existsSync(rec.path)).toBe(true);
    expect(git(rec.path, ['rev-parse', '--abbrev-ref', 'HEAD'])).toBe(rec.branch);
    expect(activeWorktrees(ctx.store, task.id)).toHaveLength(1);
  } finally {
    closeCtx(ctx);
  }
});
