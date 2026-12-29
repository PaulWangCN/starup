/**
 * 只读热路径缓存（写版本失效 + gzip）回归测试。
 * 关键不变量：同一版本内命中缓存；任何 WebStore 写入后下一次读取必须立即看到新数据；
 * 不缓存非 200 响应；大响应可按 Accept-Encoding 返回 gzip。
 */
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import * as zlib from 'zlib';
import { WebStore } from '../store';
import { startWebServer, RunningWebServer } from '../server';
import { SessionRow } from '../types';

jest.setTimeout(30000);

let tmpBase = '';
let srv: RunningWebServer;
let seq = 0;

beforeAll(async () => {
  tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'starup-read-cache-'));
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
    title: `缓存测试任务 ${id}`,
    description: '只读缓存失效测试',
    workspaceId: 'ws-cache',
    workspacePath: tmpBase,
    agentId: 'agent-cache',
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

async function getApi(urlPath: string): Promise<{ status: number; cache: string | null; body: any; etag: string | null }> {
  const res = await fetch(`${srv.url}${urlPath}`);
  const text = await res.text();
  let body: any = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  return { status: res.status, cache: res.headers.get('x-starup-cache'), body, etag: res.headers.get('etag') };
}

function rawGet(urlPath: string, headers: Record<string, string> = {}): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const u = new URL(`${srv.url}${urlPath}`);
    const req = http.get({ hostname: u.hostname, port: Number(u.port), path: u.pathname + u.search, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
  });
}

describe('派生读缓存与写版本失效', () => {
  test('同一版本内命中缓存，写入后立即失效并返回新数据（/api/tasks）', async () => {
    const first = await getApi('/api/tasks');
    expect(first.status).toBe(200);
    expect(first.body.tasks.map((t: any) => t.id)).not.toContain('cache-task-1');

    const second = await getApi('/api/tasks');
    expect(second.status).toBe(200);
    expect(second.cache).toBe('hit');
    expect(second.body).toEqual(first.body);

    srv.store.insertSession(mkTask('cache-task-1', { title: '写入后应立即可见的新任务' }));
    const third = await getApi('/api/tasks');
    expect(third.status).toBe(200);
    expect(third.cache).toBe('miss');
    expect(third.body.tasks.map((t: any) => t.id)).toContain('cache-task-1');
    expect(third.body.tasks.find((t: any) => t.id === 'cache-task-1').title).toBe('写入后应立即可见的新任务');

    const fourth = await getApi('/api/tasks');
    expect(fourth.cache).toBe('hit');
  });

  test('收件箱 / 指标 / 看板的聚合视图随写入失效', async () => {
    const inbox1 = await getApi('/api/inbox');
    expect(inbox1.status).toBe(200);
    expect(inbox1.cache).toBe('miss');
    const inbox2 = await getApi('/api/inbox');
    expect(inbox2.cache).toBe('hit');
    expect(inbox2.body).toEqual(inbox1.body);

    const metrics1 = await getApi('/api/metrics');
    expect(metrics1.status).toBe(200);
    expect(metrics1.cache).toBe('miss');
    expect((await getApi('/api/metrics')).cache).toBe('hit');
    const totalBefore = metrics1.body.tasks.total;

    const boards1 = await getApi('/api/boards');
    expect(boards1.status).toBe(200);
    expect((await getApi('/api/boards')).cache).toBe('hit');

    srv.store.insertSession(mkTask('cache-task-2', { title: '新增任务后指标应加一' }));
    const metrics2 = await getApi('/api/metrics');
    expect(metrics2.cache).toBe('miss');
    expect(metrics2.body.tasks.total).toBe(totalBefore + 1);
    expect((await getApi('/api/metrics')).cache).toBe('hit');

    // 写版本变化会让包括看板在内的全部派生缓存整体失效；看板任务计数随新任务变化，重新计算后再次可命中。
    const boards2 = await getApi('/api/boards');
    expect(boards2.cache).toBe('miss');
    expect(boards2.status).toBe(200);
    expect(boards2.body.boards.length).toBe(boards1.body.boards.length);
    expect((await getApi('/api/boards')).cache).toBe('hit');
  });

  test('任务/会话详情与工作流缓存会在更新后失效', async () => {
    srv.store.insertSession(mkTask('cache-task-3', { title: '详情缓存旧标题' }));
    const detail1 = await getApi('/api/sessions/cache-task-3');
    expect(detail1.status).toBe(200);
    expect(detail1.body.session.title).toBe('详情缓存旧标题');
    expect((await getApi('/api/sessions/cache-task-3')).cache).toBe('hit');

    srv.store.updateSession('cache-task-3', { title: '详情缓存新标题' });
    const detail2 = await getApi('/api/sessions/cache-task-3');
    expect(detail2.cache).toBe('miss');
    expect(detail2.body.session.title).toBe('详情缓存新标题');

    const workflow1 = await getApi('/api/tasks/cache-task-3/workflow');
    expect(workflow1.status).toBe(200);
    expect((await getApi('/api/tasks/cache-task-3/workflow')).cache).toBe('hit');
    srv.store.upsertTaskPlan({
      taskId: 'cache-task-3',
      summary: '缓存失效后的新计划',
      status: 'paused',
      pauseReason: '计划待确认',
      pauseKind: 'plan_review',
      error: null,
      runCount: 0,
      version: 1,
      approvedAt: null,
      acceptedAt: null,
      reworkCount: 0,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    const workflow2 = await getApi('/api/tasks/cache-task-3/workflow');
    expect(workflow2.cache).toBe('miss');
    expect(workflow2.body.workflow.plan.summary).toBe('缓存失效后的新计划');
  });

  test('非 200 响应不进入缓存，404 后恢复也不返回旧错误', async () => {
    const missing = await getApi('/api/sessions/no-such-session');
    expect(missing.status).toBe(404);
    expect(missing.cache).toBeNull();
    srv.store.insertSession(mkTask('cache-task-4', { title: '先 404 后创建' }));
    const created = await getApi('/api/sessions/cache-task-4');
    expect(created.status).toBe(200);
    expect(created.body.session.title).toBe('先 404 后创建');
  });
});

describe('响应压缩', () => {
  test('大于阈值的只读响应按 Accept-Encoding 返回 gzip，且内容与明文 JSON 一致', async () => {
    // 触发超过 32KB 的大响应；标题重复足够长以便压缩收益明显。
    srv.store.insertSession(mkTask('cache-big-1', { title: `大响应测试 ${'可压缩内容'.repeat(4000)}` }));
    srv.store.insertSession(mkTask('cache-big-2', { title: '触发新写版本' }));

    const plain = await rawGet('/api/tasks', { 'Accept-Encoding': 'identity' });
    expect(plain.status).toBe(200);
    expect(plain.headers['content-encoding']).toBeUndefined();
    expect(String(plain.headers.vary || '')).toContain('Accept-Encoding');
    expect(plain.body.length).toBeGreaterThan(32 * 1024);

    const zipped = await rawGet('/api/tasks', { 'Accept-Encoding': 'gzip' });
    expect(zipped.status).toBe(200);
    expect(zipped.headers['content-encoding']).toBe('gzip');
    expect(zipped.body.length).toBeLessThan(plain.body.length / 2);
    expect(JSON.parse(zlib.gunzipSync(zipped.body).toString('utf8'))).toEqual(JSON.parse(plain.body.toString('utf8')));
  });

  test('gzip;q=0 时退回明文', async () => {
    const res = await rawGet('/api/tasks', { 'Accept-Encoding': 'gzip;q=0, identity' });
    expect(res.status).toBe(200);
    expect(res.headers['content-encoding']).toBeUndefined();
    expect(res.body.length).toBeGreaterThan(32 * 1024);
  });
});

describe('WebStore 派生读版本', () => {
  test('readThrough 在同一写版本复用结果，任意写入后重新计算', () => {
    const store = new WebStore(path.join(tmpBase, `store-${Date.now()}`));
    try {
      let builds = 0;
      const v0 = store.readVersion;
      const a = store.readThrough('k', () => ({ n: ++builds }));
      const b = store.readThrough('k', () => ({ n: ++builds }));
      expect(a).toBe(b);
      expect(builds).toBe(1);
      store.setSetting('cache_test_key', '1');
      expect(store.readVersion).toBeGreaterThan(v0);
      const c = store.readThrough('k', () => ({ n: ++builds }));
      expect(c).not.toBe(a);
      expect(c.n).toBe(2);
    } finally {
      store.close();
    }
  });
});
