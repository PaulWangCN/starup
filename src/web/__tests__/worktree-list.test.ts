import { execFileSync, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { WebStore } from '../store';
import { WebRunner } from '../runner';
import {
  cleanupWorktree, getManagedWorktree, listManagedWorktrees, measureWorktreeSizes, worktreeInfo, worktreeSummary,
} from '../workspaces';
import type { Board, SessionRow, WorktreeRecord } from '../types';

let tmp = '';
let gitConfig = '';
let store = new WebStore(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'starup-worktree-list-open-')), 'temp-data'));
let closeStores: WebStore[] = [];

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_CONFIG_GLOBAL: gitConfig, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' },
  }).trim();
}

function freshStore(name: string): WebStore {
  const next = new WebStore(path.join(tmp, name));
  closeStores.push(next);
  return next;
}

function makeTask(name: string) {
  const repo = path.join(tmp, name);
  fs.mkdirSync(repo, { recursive: true });
  git(repo, ['init', '-q', '-b', 'master']);
  git(repo, ['config', 'user.name', 'Starup Tester']);
  git(repo, ['config', 'user.email', 'tester@starup.local']);
  git(repo, ['config', 'core.autocrlf', 'false']);
  fs.writeFileSync(path.join(repo, 'README.md'), '# fixture\n');
  git(repo, ['add', '-A']);
  git(repo, ['-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'init']);
  const workspace = { id: `ws-${name}`, name, path: repo, baseBranch: 'master', color: null, createdAt: 1, updatedAt: 1 };
  store.insertWorkspace(workspace);
  const boardId = name === 'alpha' ? 'board-default' : `board-${name}`;
  const board: Board = {
    id: boardId, name, description: '', icon: 'list', color: '#666', isDefault: name === 'alpha', builtin: false,
    stages: [{ id: 'todo', name: '待办', color: '#666', kind: 'execution', description: '', agentId: null, autoAdvance: true }],
    agentIds: [], coordinatorAgentId: null, autoFlow: false, planApproval: 'auto',
    maxSteps: 8, maxAttempts: 3, maxRuns: 1, createdAt: 1, updatedAt: 1,
  };
  if (name === 'alpha') store.updateBoard(board); else store.insertBoard(board);
  const worktreeDir = path.join(tmp, 'wts', name);
  const branch = `starup/${name}`;
  git(repo, ['worktree', 'add', '-q', '-b', branch, worktreeDir, 'master']);
  const id = `task-${name}`;
  const rec: WorktreeRecord = {
    id: `wt-${name}`, sessionId: id, repoRoot: repo, repoName: name, path: worktreeDir,
    branch, baseBranch: 'master', createdAt: 1, removedAt: null,
  };
  store.insertWorktree(rec);
  const now = Math.floor(Date.now() / 1000) + (name === 'alpha' ? 2 : name === 'missing' ? 1 : 0);
  const row: SessionRow = {
    id, kind: 'task', title: name, description: '', workspaceId: workspace.id, workspacePath: repo,
    agentId: 'builtin-assistant', agentName: '总控助手', agentIcon: 'assistant', agentColor: '#666', cwd: worktreeDir,
    isolation: true, gitMode: 'worktree', branch, baseBranch: 'master', worktreeId: rec.id,
    modelConfigId: null, modelId: null, boardId, parentTaskId: null, planStepId: null,
    autoFlow: false, taskStatus: 'todo', taskOrder: null, statusChangedAt: null,
    parentSessionId: null, budgetMaxCostUsd: 0, budgetMaxTokens: 0,
    budgetMaxWallMinutes: 0, archivedAt: null, createdAt: now, updatedAt: now, lastMessageAt: now,
  };
  store.createTask(row, now);
  return { id, repo, rec, worktreeDir, branch, row };
}

beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'starup-worktree-list-'));
  gitConfig = path.join(tmp, 'empty.gitconfig');
  fs.writeFileSync(gitConfig, '');
});

beforeEach(() => {
  store = freshStore(`data-${Date.now()}-${Math.random().toString(16).slice(2)}`);
});

afterEach(() => {
  for (const db of closeStores.splice(0).reverse()) db.close();
});

afterAll(() => {
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('会话列表的工作树摘要不替代实时状态', () => {
  test('列表不调用 Git，缺失目录仍可识别，独立会话详情与工作树管理实时检查', async () => {
    const a = makeTask('alpha');
    const b = makeTask('missing');
    const c = makeTask('removed');
    fs.rmSync(b.worktreeDir, { recursive: true, force: true });
    store.markWorktreeRemoved(c.rec.id, 123);
    const runner = new WebRunner(store, {} as never);
    const records = store.listWorktreeRecords();
    const summaryFields = records.map(worktreeSummary);
    expect(summaryFields.find(w => w.id === a.rec.id)?.exists).toBe(true);
    expect(summaryFields.find(w => w.id === b.rec.id)?.exists).toBe(false);
    expect(summaryFields.find(w => w.id === c.rec.id)?.exists).toBe(false);
    for (const w of summaryFields) {
      expect(w).not.toHaveProperty('dirty');
      expect(w).not.toHaveProperty('merged');
    }

    // 返回对象与接口合同保持不变；这些基础字段不触发 git。
    const list = await runner.listTasks();
    expect(list.map(t => t.id).sort()).toEqual([a.id, b.id, c.id].sort());
    expect(await runner.listSessions('task', undefined, { includeArchived: true })).toEqual(list);
    for (const t of list) {
      expect(t.worktree?.dirty).toBeUndefined();
      expect(t.worktree?.merged).toBeUndefined();
      expect(t.worktree?.branch).toBe(t.branch);
    }
    expect(list.map(t => t.worktree?.exists)).toEqual(list.map(t => t.id === a.id));
  });

  test('真实 Git 状态变化立即反映在详情，列表不提供陈旧判定；清理仍拒绝未提交更改', async () => {
    const a = makeTask('dirty');
    const runner = new WebRunner(store, {} as never);
    const clean = await runner.getSession(a.id);
    expect(clean.worktree).toMatchObject({ exists: true, dirty: false, merged: true });
    const added = path.join(a.worktreeDir, 'uncommitted.txt');
    fs.writeFileSync(added, 'pending\n');
    const dirty = await runner.getSession(a.id);
    expect(dirty.worktree).toMatchObject({ exists: true, dirty: true, merged: true });
    expect((await runner.listTasks())[0].worktree?.dirty).toBeUndefined();
    expect(await runner.getSession(a.id)).toEqual(dirty);
    await expect(cleanupWorktree(store, a.rec.id)).rejects.toThrow(/未提交/);
    // 外部修改 Git 指针，移除刚才删掉的任务的摘要不需要读取实时变更；详情比缓存优先。
    fs.unlinkSync(added);
    expect((await runner.getSession(a.id)).worktree?.dirty).toBe(false);
    fs.writeFileSync(added, 'again\n');
    const beforeCleanup = await runner.getSession(a.id);
    const cleaned = await cleanupWorktree(store, a.rec.id, { force: true });
    expect(cleaned.removed).toBe(true);
    expect(beforeCleanup.worktree?.dirty).toBe(true);
    expect((await runner.getSession(a.id)).worktree).toMatchObject({ exists: false, removedAt: expect.any(Number) });
    expect((await listManagedWorktrees(store)).find(w => w.id === a.rec.id)?.status).toBe('removed');
    expect((await runner.listTasks())[0].worktree?.dirty).toBeUndefined();
  });

  test('另一个 WebStore 打开的数据库写入可见，不缓存旧摘要', async () => {
    const a = makeTask('shared');
    const second = new WebStore(store.dataDir);
    try {
      const entries = store.listWorktreeRecords();
      expect(worktreeSummary(entries[0]).exists).toBe(true);
      second.markWorktreeRemoved(a.rec.id, Date.now());
      expect(store.listWorktreeRecords()[0].removedAt).not.toBeNull();
      expect(worktreeSummary(store.listWorktreeRecords()[0])).toMatchObject({ id: a.rec.id, exists: false });
      expect((await worktreeInfo(store.listWorktreeRecords()[0], false)).exists).toBe(false);
    } finally { second.close(); }
  });

  test('有未合并提交的工作树仍被默认清理拒绝，强制清理成功', async () => {
    const a = makeTask('unmerged');
    fs.writeFileSync(path.join(a.worktreeDir, 'new.txt'), 'ready\n');
    git(a.worktreeDir, ['add', '-A']);
    git(a.worktreeDir, ['-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'branch work']);
    const check = await worktreeInfo(a.rec, false);
    expect(check).toMatchObject({ dirty: false, merged: false, exists: true });
    expect(worktreeSummary(a.rec)).not.toHaveProperty('merged');
    await expect(cleanupWorktree(store, a.rec.id)).rejects.toThrow(/尚未合并/);
    expect((await cleanupWorktree(store, a.rec.id, { force: true })).removed).toBe(true);
    expect(spawnSync('git', ['-C', a.repo, 'rev-parse', '--verify', `refs/heads/${a.branch}`]).status).toBe(0);
  });

  test('受管列表默认零 git/磁盘探测，详情与显式 probe 才返回实时状态', async () => {
    const a = makeTask('fast');
    fs.writeFileSync(path.join(a.worktreeDir, 'pending.txt'), 'pending\n');

    const quick = await listManagedWorktrees(store);
    expect(quick.find(w => w.id === a.rec.id)).toMatchObject({
      status: 'active', exists: true, dirty: null, merged: null, sizeBytes: null, sessionTitle: 'fast', sessionExists: true,
    });

    const detail = await getManagedWorktree(store, a.rec.id);
    expect(detail).toMatchObject({ status: 'active', exists: true, dirty: true, merged: true, sessionTitle: 'fast' });
    expect(detail.sizeBytes).toBeGreaterThan(0);
    const lean = await getManagedWorktree(store, a.rec.id, { includeSize: false });
    expect(lean).toMatchObject({ status: 'active', dirty: true, merged: true });
    expect(lean).not.toHaveProperty('sizeBytes');
    expect((await measureWorktreeSizes(store))[a.rec.id]).toBeGreaterThan(0);

    const probed = await listManagedWorktrees(store, { probe: true });
    expect(probed.find(w => w.id === a.rec.id)).toMatchObject({ dirty: true, merged: true });
    expect(probed.find(w => w.id === a.rec.id)?.sizeBytes).toBeGreaterThan(0);

    await expect(getManagedWorktree(store, 'missing-id')).rejects.toThrow(/记录不存在/);
  });
});
