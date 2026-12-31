/**
 * 全局搜索（命令面板 ⌘K 数据源）回归：
 * - WebStore.searchAll：任务/会话标题与描述命中、消息（content / reasoning / tool_calls）命中、
 *   中文子串命中、LIKE 通配符（% _ \）转义不误匹配、limit 截断与「标题命中在前、消息按时间倒序」排序；
 * - 可见口径：归档对话与隐藏步骤会话（kind='step'）不参与，归档任务仍保留（看板口径）；
 * - GET /api/search：q 空/过长 → 400，limit 夹取，响应契约 { query, total, items }。
 */
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { WebStore } from '../store';
import { McpManager } from '../mcp';
import { WebRunner } from '../runner';
import { createWebApp } from '../app';
import type { SearchResponse, SessionRow } from '../types';

let tmpDir = '';
let store: WebStore;

function makeSession(id: string, kind: SessionRow['kind'], title: string, extra: Partial<SessionRow> = {}): SessionRow {
  const at = 1_700_000_000_000;
  return {
    id,
    kind,
    title,
    description: '',
    workspaceId: 'ws-test',
    workspacePath: tmpDir,
    agentId: 'builtin-assistant',
    agentName: '总控助手',
    agentIcon: 'assistant',
    agentColor: '#2c5f63',
    cwd: tmpDir,
    isolation: false,
    gitMode: 'direct',
    branch: null,
    baseBranch: null,
    worktreeId: null,
    modelConfigId: null,
    modelId: null,
    taskStatus: kind === 'task' ? 'in_progress' : null,
    taskOrder: null,
    statusChangedAt: null,
    boardId: kind === 'task' ? 'board-default' : null,
    autoFlow: false,
    parentTaskId: null,
    planStepId: null,
    parentSessionId: null,
    budgetMaxCostUsd: 0,
    budgetMaxTokens: 0,
    budgetMaxWallMinutes: 0,
    archivedAt: null,
    createdAt: at,
    updatedAt: at,
    lastMessageAt: at,
    ...extra,
  };
}

function createChat(id: string, title: string, extra: Partial<SessionRow> = {}): SessionRow {
  const row = makeSession(id, 'chat', title, extra);
  store.insertSession(row);
  return row;
}

function createTask(id: string, title: string, extra: Partial<SessionRow> = {}): SessionRow {
  const row = makeSession(id, 'task', title, extra);
  store.createTask(row, 1_700_000_000_000);
  return row;
}

function createStep(id: string, title: string): SessionRow {
  const row = makeSession(id, 'step', title);
  store.insertSession(row);
  return row;
}

function cleanupStore(): void {
  try {
    store.close();
  } catch {
    /* ignore */
  }
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}

describe('WebStore.searchAll', () => {
  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(process.env.STARUP_TEST_TMP || os.tmpdir(), 'starup-search-'));
    store = new WebStore(path.join(tmpDir, 'data'));
  });

  afterEach(() => cleanupStore());

  test('任务与对话的标题命中：任务归 task、未归档对话归 session', () => {
    createTask('task-1', '修复登录超时问题');
    createChat('chat-1', '登录方案讨论');

    const hits = store.searchAll('登录');
    expect(hits.map((h) => `${h.kind}:${h.id}`).sort()).toEqual(['session:chat-1', 'task:task-1']);

    const task = hits.find((h) => h.kind === 'task')!;
    expect(task.sessionId).toBe('task-1');
    expect(task.title).toBe('修复登录超时问题');
    expect(task.snippet).toContain('登录');
    expect(task.at).toBeGreaterThan(0);

    const session = hits.find((h) => h.kind === 'session')!;
    expect(session.sessionId).toBe('chat-1');
  });

  test('描述命中也能搜到，snippet 取描述命中附近片段', () => {
    createChat('chat-desc', '日常排查', { description: '这条对话在查支付回调签名失败的问题，附带了日志片段。' });

    const hits = store.searchAll('支付回调');
    expect(hits).toHaveLength(1);
    expect(hits[0].kind).toBe('session');
    expect(hits[0].id).toBe('chat-desc');
    expect(hits[0].snippet).toContain('支付回调');
  });

  test('消息正文 / 推理 / 工具调用命中：带 role、sessionId、会话标题与片段', () => {
    createChat('chat-msg', '接口联调');
    const userMsg = store.addMessage('chat-msg', { role: 'user', content: '请把 build 脚本里的 --frozen-lockfile 去掉' });
    const reasoningMsg = store.addMessage('chat-msg', {
      role: 'assistant',
      content: '好的，我来处理。',
      reasoning: '先确认 frozen-lockfile 是否是构建失败的根因',
    });
    const toolMsg = store.addMessage('chat-msg', {
      role: 'assistant',
      content: '',
      toolCalls: [{ id: 'tc-1', name: 'bash', arguments: '{"command":"npm run build:frozen-lockfile"}' }],
    });

    const hits = store.searchAll('frozen-lockfile');
    expect(hits.map((h) => h.id).sort()).toEqual([userMsg.id, reasoningMsg.id, toolMsg.id].sort());
    for (const hit of hits) {
      expect(hit.kind).toBe('message');
      expect(hit.sessionId).toBe('chat-msg');
      expect(hit.title).toBe('接口联调');
      expect(hit.role).toBe(hit.id === userMsg.id ? 'user' : 'assistant');
      expect(hit.snippet).toContain('frozen-lockfile');
      expect(hit.at).toBeGreaterThan(0);
    }
  });

  test('中文子串直接命中（无需分词）', () => {
    createChat('chat-zh', '需求讨论');
    store.addMessage('chat-zh', { role: 'user', content: '把上下文压缩阈值调高一点，避免长对话频繁摘要' });

    const hits = store.searchAll('上下文压缩阈值');
    expect(hits).toHaveLength(1);
    expect(hits[0].kind).toBe('message');
    expect(hits[0].snippet).toContain('上下文压缩阈值');
  });

  test('snippet 把换行压成空格并在超长时截断', () => {
    createChat('chat-long', '长消息');
    const content = `${'前言内容。'.repeat(40)}\n\n关键目标：重构搜索模块\n${'后续内容。'.repeat(40)}`;
    store.addMessage('chat-long', { role: 'assistant', content });

    const hits = store.searchAll('关键目标');
    expect(hits).toHaveLength(1);
    const snippet = hits[0].snippet;
    expect(snippet).not.toContain('\n');
    expect(snippet).toContain('关键目标：重构搜索模块');
    // 片段正文 ≤ 120 字（两端的省略号不计）
    expect(snippet.replace(/^…|…$/g, '').length).toBeLessThanOrEqual(120);
    expect(snippet.startsWith('…')).toBe(true);
    expect(snippet.endsWith('…')).toBe(true);
  });

  test('LIKE 通配符 % 与 _ 被转义，不会误匹配', () => {
    createChat('chat-pct', '进度 100% 完成');
    createChat('chat-pct-other', '进度 100 完成');
    createChat('chat-underscore', 'user_name 配置说明');
    createChat('chat-underscore-other', 'userXname 配置说明');

    expect(store.searchAll('100%').map((h) => h.id)).toEqual(['chat-pct']);
    expect(store.searchAll('user_name').map((h) => h.id)).toEqual(['chat-underscore']);
  });

  test('反斜杠同样按字面匹配，不被当成转义符', () => {
    createChat('chat-slash', '路径 C:\\temp\\logs 的清理');
    createChat('chat-slash-other', '路径 C:temp logs 的清理');

    expect(store.searchAll('C:\\temp').map((h) => h.id)).toEqual(['chat-slash']);
  });

  test('排序与截断：标题命中在前，其后消息按时间倒序，总条数受 limit 限制', () => {
    createTask('task-a', '批量整理脚本');
    createChat('chat-b', '批量整理第二档');
    const m1 = store.addMessage('chat-b', { role: 'user', content: '批量整理第一批消息' });
    const m2 = store.addMessage('chat-b', { role: 'assistant', content: '批量整理第二批消息' });
    const m3 = store.addMessage('chat-b', { role: 'user', content: '批量整理第三批消息' });

    const limited = store.searchAll('批量整理', 3);
    expect(limited).toHaveLength(3);
    expect(limited.slice(0, 2).map((h) => `${h.kind}:${h.id}`).sort()).toEqual([
      'session:chat-b',
      'task:task-a',
    ]);
    expect(limited[2].kind).toBe('message');
    // 消息按 created_at 倒序：同毫秒内按 position 倒序，最后写入的排最前
    expect(limited[2].id).toBe(m3.id);

    const all = store.searchAll('批量整理', 20);
    const messages = all.filter((h) => h.kind === 'message');
    expect(messages.map((h) => h.id)).toEqual([m3.id, m2.id, m1.id]);
    expect(all.slice(0, 2).every((h) => h.kind !== 'message')).toBe(true);
  });

  test('可见口径：归档对话与隐藏步骤会话不参与，归档任务仍保留（看板口径）', () => {
    createChat('chat-archived', '归档的搜索测试', { archivedAt: 1_700_000_100_000 });
    createStep('step-hidden', '隐藏步骤的搜索测试');
    store.addMessage('step-hidden', { role: 'user', content: '步骤会话内部消息：搜索测试' });
    createTask('task-archived', '归档任务的搜索测试', { archivedAt: 1_700_000_100_000 });

    const hits = store.searchAll('搜索测试');
    expect(hits.map((h) => `${h.kind}:${h.id}`)).toEqual(['task:task-archived']);
  });

  test('空查询返回空列表；limit 非法值按 1..50 夹取', () => {
    createChat('chat-1', '搜索边界');
    expect(store.searchAll('   ')).toEqual([]);
    expect(store.searchAll('搜索边界', 0)).toHaveLength(1);
    expect(store.searchAll('搜索边界', 999)).toHaveLength(1);
  });
});

describe('GET /api/search', () => {
  let mcp: McpManager;
  let runner: WebRunner;
  let server: http.Server;
  let base = '';

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(process.env.STARUP_TEST_TMP || os.tmpdir(), 'starup-search-api-'));
    store = new WebStore(path.join(tmpDir, 'data'));
    mcp = new McpManager(store, () => undefined);
    runner = new WebRunner(store, mcp, () => undefined);
    const ctx = createWebApp(store, mcp, runner, { apiOnly: true });
    server = http.createServer(ctx.app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as any).port}/api`;
  });

  afterAll(async () => {
    try {
      await mcp.shutdown();
    } catch {
      /* ignore */
    }
    try {
      runner.codeIndexService.close();
    } catch {
      /* ignore */
    }
    await new Promise<void>((resolve) => {
      try {
        server.close(() => resolve());
        (server as any).closeAllConnections?.();
      } catch {
        resolve();
      }
    });
    cleanupStore();
  });

  test('返回 { query, total, items }，total 为实际返回条数', async () => {
    createTask('task-api', '接口搜索验证');
    createChat('chat-api', '接口搜索验证对话');
    store.addMessage('chat-api', { role: 'user', content: '消息里的接口搜索验证' });

    const res = await fetch(`${base}/search?q=${encodeURIComponent(' 接口搜索 ') }`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as SearchResponse;
    expect(body.query).toBe('接口搜索');
    expect(body.total).toBe(body.items.length);
    expect(body.items.length).toBeGreaterThanOrEqual(3);
    expect(body.items.slice(0, 2).every((it) => it.kind !== 'message')).toBe(true);
    expect(body.items.some((it) => it.kind === 'message' && it.role === 'user')).toBe(true);
  });

  test('limit 截断生效，超出 1..50 的值被夹取', async () => {
    createTask('task-l1', '限额测试一');
    createChat('chat-l2', '限额测试二');
    createChat('chat-l3', '限额测试三');

    const one = (await (await fetch(`${base}/search?q=${encodeURIComponent('限额测试')}&limit=1`)).json()) as SearchResponse;
    expect(one.items).toHaveLength(1);
    expect(one.total).toBe(1);

    const huge = (await (await fetch(`${base}/search?q=${encodeURIComponent('限额测试')}&limit=999`)).json()) as SearchResponse;
    expect(huge.items).toHaveLength(3);
    expect(huge.total).toBe(3);
  });

  test('q 为空 / 只有空白 / 超过 200 字符 → 400；limit 非数字 → 400', async () => {
    const missing = await fetch(`${base}/search`);
    expect(missing.status).toBe(400);
    const blank = await fetch(`${base}/search?q=${encodeURIComponent('   ')}`);
    expect(blank.status).toBe(400);
    const tooLong = await fetch(`${base}/search?q=${encodeURIComponent('长'.repeat(201))}`);
    expect(tooLong.status).toBe(400);
    const badLimit = await fetch(`${base}/search?q=${encodeURIComponent('任意')}&limit=abc`);
    expect(badLimit.status).toBe(400);

    const ok = await fetch(`${base}/search?q=${encodeURIComponent('长'.repeat(200))}`);
    expect(ok.status).toBe(200);
  });
});
