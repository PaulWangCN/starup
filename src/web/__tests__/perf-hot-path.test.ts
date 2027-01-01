/**
 * 后端热路径性能相关的回归测试（性能优化新增，不改既有测试）：
 * 1. 只读列表接口的 ETag / If-None-Match 304 协商缓存（含写后失效）；
 * 2. WebStore.listSessionRows 的写版本派生缓存与浅拷贝隔离；
 * 3. getGitInfo 合并式 git 探测在普通仓库 / 子目录 / 空仓库 / 分离 HEAD / 非仓库下的语义。
 */
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { WebStore } from '../store';
import { startWebServer, RunningWebServer } from '../server';
import { getGitInfo } from '../git';
import { SessionRow } from '../types';

jest.setTimeout(60000);

let tmpBase = '';
let srv: RunningWebServer;
let seq = 0;

beforeAll(async () => {
  tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'starup-perf-hot-'));
  srv = await startWebServer({ port: 0, host: '127.0.0.1', dataDir: path.join(tmpBase, 'data'), apiOnly: true });
});

afterAll(async () => {
  try {
    await srv.close();
  } catch {
    /* already closed */
  }
  try {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  } catch {
    /* Windows 文件句柄延迟释放时忽略临时目录清理失败 */
  }
});

function mkTask(id: string, over: Partial<SessionRow> = {}): SessionRow {
  const now = Date.now();
  const boardId = srv.store.listBoardRows()[0]?.id ?? null;
  return {
    id,
    kind: 'task',
    title: `热路径测试任务 ${id}`,
    description: 'ETag / 派生缓存测试',
    workspaceId: 'ws-perf',
    workspacePath: tmpBase,
    agentId: 'agent-perf',
    agentName: 'Tester',
    agentIcon: '',
    agentColor: '#888888',
    cwd: tmpBase,
    isolation: false,
    gitMode: 'direct',
    branch: null,
    baseBranch: null,
    worktreeId: null,
    modelConfigId: null,
    modelId: null,
    taskStatus: 'in_progress',
    taskOrder: seq++,
    statusChangedAt: now,
    boardId,
    autoFlow: false,
    parentTaskId: null,
    planStepId: null,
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

function rawGet(urlPath: string, headers: Record<string, string> = {}): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const u = new URL(`${srv.url}${urlPath}`);
    const req = http.get(
      { hostname: u.hostname, port: Number(u.port), path: u.pathname + u.search, headers: { 'Accept-Encoding': 'identity', ...headers } },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
      }
    );
    req.on('error', reject);
  });
}

describe('只读接口的 ETag 协商缓存（304）', () => {
  test('/api/tasks 返回强 ETag 与 Cache-Control: no-cache，If-None-Match 命中返回空 304', async () => {
    srv.store.insertSession(mkTask('etag-task-1', { title: 'ETag 版本一' }));
    const first = await rawGet('/api/tasks');
    expect(first.status).toBe(200);
    const etag = String(first.headers.etag || '');
    expect(etag).toMatch(/^"[A-Za-z0-9_-]+"$/);
    expect(first.headers['cache-control']).toBe('no-cache');
    expect(JSON.parse(first.body.toString('utf8')).tasks.map((t: any) => t.id)).toContain('etag-task-1');

    const second = await rawGet('/api/tasks', { 'If-None-Match': etag });
    expect(second.status).toBe(304);
    expect(second.body.length).toBe(0);
    expect(second.headers.etag).toBe(etag);
    expect(second.headers['cache-control']).toBe('no-cache');

    // 弱比较：W/"..." 前缀同样命中；多值列表里包含当前 ETag 也命中。
    const weak = await rawGet('/api/tasks', { 'If-None-Match': `W/${etag}` });
    expect(weak.status).toBe(304);
    expect(weak.body.length).toBe(0);
    const list = await rawGet('/api/tasks', { 'If-None-Match': `"other", ${etag}` });
    expect(list.status).toBe(304);
    const miss = await rawGet('/api/tasks', { 'If-None-Match': '"definitely-not-it"' });
    expect(miss.status).toBe(200);
    expect(miss.body.length).toBeGreaterThan(0);
  });

  test('写入后 ETag 变化，旧 If-None-Match 重新拿到 200 与新内容', async () => {
    const before = await rawGet('/api/tasks');
    const etagOld = String(before.headers.etag);
    srv.store.updateSession('etag-task-1', { title: 'ETag 版本二（写入后必须失效）' });
    const stale = await rawGet('/api/tasks', { 'If-None-Match': etagOld });
    expect(stale.status).toBe(200);
    const etagNew = String(stale.headers.etag);
    expect(etagNew).not.toBe(etagOld);
    expect(JSON.parse(stale.body.toString('utf8')).tasks.find((t: any) => t.id === 'etag-task-1').title).toBe('ETag 版本二（写入后必须失效）');
    const fresh = await rawGet('/api/tasks', { 'If-None-Match': etagNew });
    expect(fresh.status).toBe(304);
    expect(fresh.body.length).toBe(0);
  });

  test('304 同样用于 /api/sessions 与详情端点，且与 gzip 协商共存', async () => {
    for (const p of ['/api/sessions', '/api/sessions/etag-task-1']) {
      const first = await rawGet(p, { 'Accept-Encoding': 'gzip' });
      expect(first.status).toBe(200);
      const etag = String(first.headers.etag || '');
      expect(etag.length).toBeGreaterThan(2);
      const revalidate = await rawGet(p, { 'Accept-Encoding': 'gzip', 'If-None-Match': etag });
      expect(revalidate.status).toBe(304);
      expect(revalidate.body.length).toBe(0);
      expect(revalidate.headers.etag).toBe(etag);
    }
  });
});

describe('WebStore.listSessionRows 派生缓存', () => {
  test('同版本重复读不重查，写入后立即可见，返回对象是浅拷贝', () => {
    const store = new WebStore(path.join(tmpBase, `store-${Date.now()}`));
    try {
      store.insertSession(mkTaskShared('rows-1', { title: '行缓存任务 A' }));
      const first = store.listSessionRows('task');
      const second = store.listSessionRows('task');
      expect(second.map((r) => r.id)).toEqual(first.map((r) => r.id));
      expect(first.find((r) => r.id === 'rows-1')?.title).toBe('行缓存任务 A');

      // 调用方原地修改返回值不得污染后续调用。
      const target = first.find((r) => r.id === 'rows-1');
      if (target) target.title = '被调用方改掉了';
      const third = store.listSessionRows('task');
      expect(third.find((r) => r.id === 'rows-1')?.title).toBe('行缓存任务 A');

      // 写入后（db.version 变化）缓存失效并读到新行。
      store.insertSession(mkTaskShared('rows-2', { title: '行缓存任务 B' }));
      const afterInsert = store.listSessionRows('task');
      expect(afterInsert.map((r) => r.id)).toContain('rows-2');
      expect(afterInsert.length).toBe(first.length + 1);

      // 不同过滤条件互不串数据。
      const byWs = store.listSessionRows('task', 'no-such-workspace');
      expect(byWs.length).toBe(0);
      expect(store.listSessionRows('task').length).toBe(afterInsert.length);

      // 单行读取不经过缓存，更新后立即返回新值。
      store.updateSession('rows-1', { title: '更新后的标题' });
      expect(store.getSessionRow('rows-1')?.title).toBe('更新后的标题');
      expect(store.listSessionRows('task').find((r) => r.id === 'rows-1')?.title).toBe('更新后的标题');
    } finally {
      store.close();
    }
  });
});

function mkTaskShared(id: string, over: Partial<SessionRow> = {}): SessionRow {
  const now = Date.now();
  return {
    id,
    kind: 'task',
    title: `行缓存任务 ${id}`,
    description: '',
    workspaceId: 'ws-rows',
    workspacePath: tmpBase,
    agentId: 'agent-perf',
    agentName: 'Tester',
    agentIcon: '',
    agentColor: '#888888',
    cwd: tmpBase,
    isolation: false,
    gitMode: 'direct',
    branch: null,
    baseBranch: null,
    worktreeId: null,
    modelConfigId: null,
    modelId: null,
    taskStatus: 'in_progress',
    taskOrder: seq++,
    statusChangedAt: now,
    boardId: null,
    autoFlow: false,
    parentTaskId: null,
    planStepId: null,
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

describe('getGitInfo 合并探测语义', () => {
  const git = (cwd: string, args: string[]): string => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();

  test('非仓库 / 普通仓库 / 子目录 / 空仓库 / 分离 HEAD / 配置基线', async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'starup-gitinfo-'));
    try {
      const plain = path.join(base, 'plain');
      fs.mkdirSync(plain);
      const plainInfo = await getGitInfo(plain);
      expect(plainInfo).toEqual({ isRepo: false, hasCommits: false, repoRoot: null, currentBranch: null, effectiveBaseBranch: null, canWorktree: false });

      const normal = path.join(base, 'normal');
      fs.mkdirSync(normal);
      git(normal, ['init', '-q']);
      const unbornInfo = await getGitInfo(normal);
      expect(unbornInfo.isRepo).toBe(true);
      expect(unbornInfo.hasCommits).toBe(false);
      expect(unbornInfo.canWorktree).toBe(false);
      // 空仓库下 currentBranch 仍返回 symbolic-ref 指向的默认分支（保留旧语义）。
      expect(unbornInfo.currentBranch).toBe(git(normal, ['symbolic-ref', '--short', 'HEAD']));
      expect(unbornInfo.repoRoot).toBe(fs.realpathSync.native(normal));

      fs.writeFileSync(path.join(normal, 'a.txt'), 'a');
      git(normal, ['add', '.']);
      git(normal, ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init']);
      git(normal, ['branch', 'base-branch']);
      const info = await getGitInfo(normal);
      expect(info.isRepo).toBe(true);
      expect(info.hasCommits).toBe(true);
      expect(info.currentBranch).toBe(git(normal, ['symbolic-ref', '--short', 'HEAD']));
      expect(info.effectiveBaseBranch).toBe(info.currentBranch);
      expect(info.canWorktree).toBe(true);
      expect(info.repoRoot).toBe(fs.realpathSync.native(normal));

      const sub = path.join(normal, 'src');
      fs.mkdirSync(sub);
      const subInfo = await getGitInfo(sub);
      expect(subInfo.repoRoot).toBe(fs.realpathSync.native(normal));
      expect(subInfo.currentBranch).toBe(info.currentBranch);

      // 配置了存在的基础分支 → 优先于当前分支；不存在的 → 回退当前分支。
      const withBase = await getGitInfo(normal, 'base-branch');
      expect(withBase.effectiveBaseBranch).toBe('base-branch');
      const withMissingBase = await getGitInfo(normal, 'no-such-branch');
      expect(withMissingBase.effectiveBaseBranch).toBe(info.currentBranch);

      git(normal, ['checkout', '-q', '--detach', 'HEAD']);
      const detachedInfo = await getGitInfo(normal);
      expect(detachedInfo.isRepo).toBe(true);
      expect(detachedInfo.hasCommits).toBe(true);
      expect(detachedInfo.currentBranch).toBeNull();
      expect(detachedInfo.effectiveBaseBranch).toBeNull();
      expect(detachedInfo.canWorktree).toBe(false);
    } finally {
      try {
        fs.rmSync(base, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
  });
});
