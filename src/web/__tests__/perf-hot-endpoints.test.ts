/**
 * 后端性能回归（冷启动懒加载 + 慢读接口缓存）：
 * 1. 导入解析/图谱/诊断/项目理解模块不触发 `typescript` 运行时加载，真正解析时才加载；
 * 2. GET /api/tasks/:id/outcome、GET /api/workspaces/:id/preflight 在同一写版本内命中只读响应缓存，
 *    任何写库后立即失效并返回新数据（不能返回旧值）；
 * 3. GET /api/code-index 按工作区 id 直接解析（不依赖 listWorkspaces），未知 id 仍 404；
 * 4. GET /api/sessions/:id/git/status 不做整响应缓存：磁盘上新写入的改动下一次查询立即可见。
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { startWebServer, RunningWebServer } from '../server';
import { SessionRow, Workspace } from '../types';

jest.setTimeout(60000);

let tmpBase = '';
let srv: RunningWebServer;
let seq = 0;

beforeAll(async () => {
  tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'starup-perf-endpoints-'));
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

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
}

function mkWorkspace(id: string, dir: string, name: string): Omit<Workspace, 'git' | 'sessionCount' | 'isDefault'> {
  const now = Date.now();
  return { id, name, path: dir, baseBranch: null, color: null, gitHabit: '', createdAt: now, updatedAt: now };
}

function mkTask(id: string, over: Partial<SessionRow> = {}): SessionRow {
  const now = Date.now();
  const boardId = srv.store.listBoardRows()[0]?.id ?? null;
  return {
    id,
    kind: 'task',
    title: `性能回归任务 ${id}`,
    description: '慢接口缓存失效回归',
    workspaceId: 'ws-default-test',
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

async function getApi(urlPath: string): Promise<{ status: number; cache: string | null; body: any }> {
  const res = await fetch(`${srv.url}${urlPath}`);
  const text = await res.text();
  let body: any = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  return { status: res.status, cache: res.headers.get('x-starup-cache'), body };
}

describe('typescript 运行时按需加载', () => {
  test('导入解析/图谱/诊断/项目理解模块不加载 typescript，解析时才加载', () => {
    jest.resetModules();
    let loads = 0;
    jest.doMock('typescript', () => {
      loads += 1;
      return jest.requireActual('typescript');
    });
    try {
      const parser = require('../codeIndexParser');
      require('../codeIndexGraph');
      require('../codeIntelligence');
      require('../../core/project/AdvancedProjectUnderstanding');
      expect(loads).toBe(0);

      const data = parser.parseSourceFile('sample.ts', 'typescript', 'export function hello(): number { return 1; }\n', 48, 1);
      expect(loads).toBe(1);
      expect(data.parseError).toBeUndefined();
      expect(data.symbols.some((s: any) => s.name === 'hello' && s.kind === 'function' && s.exported)).toBe(true);
    } finally {
      jest.dontMock('typescript');
      jest.resetModules();
    }
  });
});

describe('outcome / preflight 只读响应缓存与失效', () => {
  test('outcome 同版本命中缓存，写库后立即失效并返回新数据', async () => {
    const dir = path.join(tmpBase, 'outcome-ws');
    fs.mkdirSync(dir, { recursive: true });
    srv.store.insertWorkspace(mkWorkspace('ws-outcome', dir, '成果缓存工作区'));
    srv.store.insertSession(
      mkTask('perf-outcome-task', { workspaceId: 'ws-outcome', workspacePath: dir, cwd: dir, branch: 'main', baseBranch: 'main' })
    );

    const first = await getApi('/api/tasks/perf-outcome-task/outcome');
    expect(first.status).toBe(200);
    expect(first.cache).toBe('miss');
    expect(first.body.outcome.delivery).toBeNull();

    const second = await getApi('/api/tasks/perf-outcome-task/outcome');
    expect(second.status).toBe(200);
    expect(second.cache).toBe('hit');
    expect(second.body).toEqual(first.body);

    // 任何写库都让写版本递增：下一次读取必须重新计算并看到新交付记录（不能命中旧响应）。
    srv.store.upsertTaskDelivery({
      taskId: 'perf-outcome-task',
      status: 'done',
      lastAction: 'commit',
      commit: 'abc1234',
      mergeCommit: null,
      mergedAt: null,
      branch: 'main',
      baseBranch: 'main',
      error: null,
      attempts: 1,
      pushedAt: null,
      updatedAt: Date.now(),
    });
    const third = await getApi('/api/tasks/perf-outcome-task/outcome');
    expect(third.status).toBe(200);
    expect(third.cache).toBe('miss');
    expect(third.body.outcome.delivery).toMatchObject({ status: 'done', action: 'commit', commit: 'abc1234' });

    // 不存在任务仍 404，且不被缓存成 200。
    const missing = await getApi('/api/tasks/perf-no-such-task/outcome');
    expect(missing.status).toBe(404);
  });

  test('preflight 同版本命中缓存，写库失效后重新探测文件系统', async () => {
    const dir = path.join(tmpBase, 'preflight-ws');
    fs.mkdirSync(dir, { recursive: true });
    const ws = mkWorkspace('ws-preflight', dir, '预检缓存工作区');
    srv.store.insertWorkspace(ws);

    const first = await getApi('/api/workspaces/ws-preflight/preflight');
    expect(first.status).toBe(200);
    expect(first.cache).toBe('miss');
    expect(first.body.workspaceName).toBe('预检缓存工作区');
    expect(first.body.checks.find((c: any) => c.id === 'package').status).toBe('warn');

    const second = await getApi('/api/workspaces/ws-preflight/preflight');
    expect(second.status).toBe(200);
    expect(second.cache).toBe('hit');
    expect(second.body).toEqual(first.body);

    // 磁盘外部变化（新增 package.json）+ 一次写库：下一次预检必须重新探测并反映新文件。
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'preflight-cache', scripts: { test: 'jest' } }), 'utf8');
    srv.store.updateWorkspace({ ...ws, name: '预检缓存工作区（改名）', updatedAt: Date.now() });
    const third = await getApi('/api/workspaces/ws-preflight/preflight');
    expect(third.status).toBe(200);
    expect(third.cache).toBe('miss');
    expect(third.body.workspaceName).toBe('预检缓存工作区（改名）');
    expect(third.body.checks.find((c: any) => c.id === 'package').status).toBe('pass');
    expect(third.body.scripts).toContain('test');

    const missing = await getApi('/api/workspaces/no-such-workspace/preflight');
    expect(missing.status).toBe(404);
  });
});

describe('code-index 工作区解析与 git/status 可见性', () => {
  test('code-index 按工作区 id 直接解析，未知 id 404，绝对目录仍可作为工作区', async () => {
    const dir = path.join(tmpBase, 'codeindex-ws');
    fs.mkdirSync(dir, { recursive: true });
    srv.store.insertWorkspace(mkWorkspace('ws-codeindex', dir, '索引解析工作区'));

    const byId = await getApi('/api/code-index?workspaceId=ws-codeindex');
    expect(byId.status).toBe(200);
    expect(byId.body.workspaceId).toBe('ws-codeindex');
    expect(byId.body.workspaceName).toBe('索引解析工作区');
    expect(byId.body.indexed).toBe(false);

    const missing = await getApi('/api/code-index?workspaceId=no-such-workspace');
    expect(missing.status).toBe(404);

    const byDir = await getApi(`/api/code-index?workspaceId=${encodeURIComponent(dir)}`);
    expect(byDir.status).toBe(200);
    // 路径与已登记工作区相同 → 解析为该工作区（与旧实现一致）。
    expect(byDir.body.workspaceId).toBe('ws-codeindex');

    // 未登记的绝对目录 → 以目录本身作为工作区 id 直接索引。
    const standalone = path.join(tmpBase, 'codeindex-standalone');
    fs.mkdirSync(standalone, { recursive: true });
    const absDir = await getApi(`/api/code-index?workspaceId=${encodeURIComponent(standalone)}`);
    expect(absDir.status).toBe(200);
    expect(absDir.body.workspaceId).toBe(standalone);
  });

  test('git/status 不做整响应缓存：磁盘上新改动下一次查询立即可见', async () => {
    const repoDir = path.join(tmpBase, 'git-status-repo');
    fs.mkdirSync(repoDir, { recursive: true });
    git(repoDir, ['init', '-b', 'main']);
    git(repoDir, ['config', 'user.name', 'StarUp Tester']);
    git(repoDir, ['config', 'user.email', 'tester@starup.local']);
    fs.writeFileSync(path.join(repoDir, 'README.md'), 'hello\n', 'utf8');
    git(repoDir, ['add', '-A']);
    git(repoDir, ['commit', '-m', 'init']);

    srv.store.insertWorkspace(mkWorkspace('ws-git-status', repoDir, 'Git 状态工作区'));
    srv.store.insertSession(
      mkTask('perf-git-task', {
        workspaceId: 'ws-git-status',
        workspacePath: repoDir,
        cwd: repoDir,
        branch: 'main',
        baseBranch: 'main',
      })
    );

    // 不加响应缓存：两次查询都必须走真实 git 探测，没有 X-StarUp-Cache 标记。
    const first = await getApi('/api/sessions/perf-git-task/git/status');
    expect(first.status).toBe(200);
    expect(first.cache).toBeNull();
    expect(first.body.dirty).toBe(false);
    expect(first.body.currentBranch).toBe('main');

    fs.writeFileSync(path.join(repoDir, 'brand-new.txt'), '新文件\n', 'utf8');
    const second = await getApi('/api/sessions/perf-git-task/git/status');
    expect(second.status).toBe(200);
    expect(second.cache).toBeNull();
    expect(second.body.dirty).toBe(true);
    expect(second.body.changedFiles.some((f: any) => f.path === 'brand-new.txt')).toBe(true);
  });
});
