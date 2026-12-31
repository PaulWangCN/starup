/**
 * 对话分叉测试（WebStore.forkSession + POST /api/sessions/:id/fork）。
 * 不调用大模型、不访问外网；仅使用本地临时数据目录。
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { startWebServer, RunningWebServer } from '../server';
import { WebStore, StoredSessionRow } from '../store';
import { sessionDirName } from '../chatMedia';

jest.setTimeout(60000);

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'starup-fork-'));

afterAll(() => {
  try {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
});

// 1x1 透明 PNG（最小合法位图）
const PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const PNG_BYTES = Buffer.from(PNG_BASE64, 'base64');
const PNG_DATA_URL = `data:image/png;base64,${PNG_BASE64}`;

function baseSession(id: string, extra: Partial<StoredSessionRow> = {}): StoredSessionRow {
  const now = 1_700_000_000_000;
  return {
    id,
    kind: 'chat',
    title: `源对话 ${id}`,
    description: '',
    workspaceId: 'ws-1',
    workspacePath: '/tmp/ws-1',
    agentId: 'builtin-assistant',
    agentName: '总控助手',
    agentIcon: '🤖',
    agentColor: '#6c8cff',
    cwd: '/tmp/ws-1',
    isolation: false,
    gitMode: 'direct',
    branch: null,
    baseBranch: null,
    worktreeId: null,
    modelConfigId: null,
    modelId: null,
    thinkingEffort: 'auto',
    allowConsultExec: false,
    taskStatus: null,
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
    ...extra,
  };
}

/** 直接插入 4 条消息（user/assistant/user/assistant），第二条带附件。返回消息 id 列表。 */
function seedMessages(store: WebStore, sessionId: string): string[] {
  const dir = path.join(store.dataDir, 'chat-attachments', sessionDirName(sessionId));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'att-text.txt'), '文本附件内容');
  fs.writeFileSync(path.join(dir, 'att-img.png'), PNG_BYTES);
  store.insertAttachment({
    id: `${sessionId}-att-text`,
    sessionId,
    messageId: null,
    kind: 'text',
    mime: 'text/plain',
    name: '笔记.txt',
    size: Buffer.byteLength('文本附件内容'),
    fileName: `${sessionDirName(sessionId)}/att-text.txt`,
    createdAt: 1,
  });
  store.insertAttachment({
    id: `${sessionId}-att-img`,
    sessionId,
    messageId: null,
    kind: 'image',
    mime: 'image/png',
    name: '截图.png',
    size: PNG_BYTES.length,
    fileName: `${sessionDirName(sessionId)}/att-img.png`,
    createdAt: 2,
  });
  const m1 = store.addMessage(sessionId, {
    role: 'user',
    content: '第一问',
    attachmentIds: [`${sessionId}-att-text`, `${sessionId}-att-img`],
  });
  const m2 = store.addMessage(sessionId, {
    role: 'assistant',
    content: '第一答',
    reasoning: '先想一想',
    finishReason: 'stop',
    runId: 'run-1',
  });
  const m3 = store.addMessage(sessionId, { role: 'user', content: '第二问' });
  const m4 = store.addMessage(sessionId, { role: 'assistant', content: '第二答', runId: 'run-2', stopped: true });
  return [m1.id, m2.id, m3.id, m4.id];
}

function errorText(fn: () => unknown): string {
  try {
    fn();
  } catch (err: any) {
    return `${err?.status ?? err?.statusCode ?? ''} ${err?.message ?? String(err)}`;
  }
  return '';
}

describe('WebStore.forkSession：存储层对话分叉', () => {
  function openStore(tag: string): WebStore {
    const dir = path.join(tmpRoot, tag);
    fs.mkdirSync(dir, { recursive: true });
    return new WebStore(dir);
  }

  test('按 messageId 截断复制：只复制截至该消息（含）的历史，后续消息不复制；源会话不变', () => {
    const store = openStore('store-truncate');
    try {
      const source = baseSession('src-1', {
        description: '对话描述',
        modelConfigId: 'cfg-1',
        modelId: 'model-1',
        thinkingEffort: 'high',
        workspaceId: 'ws-9',
        workspacePath: '/tmp/ws-9',
        cwd: '/tmp/ws-9',
        agentId: 'agent-9',
        agentName: '专家',
        agentIcon: '🧭',
        agentColor: '#123456',
      });
      store.insertSession(source);
      const [, m2] = seedMessages(store, 'src-1');
      const before = store.getSessionRow('src-1');

      const now = 1_800_000_000_000;
      const forked = store.forkSession('src-1', m2, { now });

      // 新会话字段：复制对话配置，不继承任务状态 / 预算 / 分支 / worktree / 归档
      expect(forked.id).not.toBe('src-1');
      expect(forked.kind).toBe('chat');
      expect(forked.title).toBe('源对话 src-1（分支）');
      expect(forked.description).toBe('对话描述');
      expect(forked.workspaceId).toBe('ws-9');
      expect(forked.workspacePath).toBe('/tmp/ws-9');
      expect(forked.agentId).toBe('agent-9');
      expect(forked.agentName).toBe('专家');
      expect(forked.agentIcon).toBe('🧭');
      expect(forked.agentColor).toBe('#123456');
      expect(forked.modelConfigId).toBe('cfg-1');
      expect(forked.modelId).toBe('model-1');
      expect(forked.thinkingEffort).toBe('high');
      expect(forked.cwd).toBe('/tmp/ws-9');
      expect(forked.isolation).toBe(false);
      expect(forked.gitMode).toBe('direct');
      expect(forked.branch).toBeNull();
      expect(forked.baseBranch).toBeNull();
      expect(forked.worktreeId).toBeNull();
      expect(forked.taskStatus).toBeNull();
      expect(forked.boardId).toBeNull();
      expect(forked.autoFlow).toBe(false);
      expect(forked.parentTaskId).toBeNull();
      expect(forked.planStepId).toBeNull();
      expect(forked.budgetMaxCostUsd).toBe(0);
      expect(forked.budgetMaxTokens).toBe(0);
      expect(forked.budgetMaxWallMinutes).toBe(0);
      expect(forked.archivedAt).toBeNull();
      expect(forked.createdAt).toBe(now);
      expect(forked.updatedAt).toBe(now);
      expect(forked.lastMessageAt).toBe(now);

      // 截断复制：只到第二条消息
      const msgs = store.listMessages(forked.id);
      expect(msgs.map((m) => m.content)).toEqual(['第一问', '第一答']);
      expect(msgs.map((m) => m.role)).toEqual(['user', 'assistant']);
      expect(msgs[1].reasoning).toBe('先想一想');
      expect(msgs[1].finishReason).toBe('stop');
      // 新 id、清空 runId、保留 stopped/isError
      const forkedIds = msgs.map((m) => m.id);
      expect(new Set(forkedIds).size).toBe(2);
      expect(forkedIds).not.toContain(m2);
      expect(forkedIds.some((id) => id.startsWith('src-1') && !id.includes('-att-'))).toBe(false);
      expect(msgs[1].runId).toBeUndefined();
      // position 顺序保留：1,2
      const rawPositions = (store as any).stmt('SELECT position FROM messages WHERE session_id = ? ORDER BY position ASC').all(forked.id);
      expect(rawPositions.map((r: any) => r.position)).toEqual([1, 2]);

      // 源会话不变
      expect(store.listMessages('src-1').map((m) => m.content)).toEqual(['第一问', '第一答', '第二问', '第二答']);
      const after = store.getSessionRow('src-1');
      expect(after).toEqual(before);

      // 附件：新记录 + 新文件（内容一致），源附件仍在
      const srcAtts = store.listMessages('src-1')[0].attachments ?? [];
      const forkAtts = msgs[0].attachments ?? [];
      expect(srcAtts).toHaveLength(2);
      expect(forkAtts).toHaveLength(2);
      expect(forkAtts.map((a) => a.name)).toEqual(['笔记.txt', '截图.png']);
      expect(forkAtts.map((a) => a.kind)).toEqual(['text', 'image']);
      expect(forkAtts.map((a) => a.mime)).toEqual(['text/plain', 'image/png']);
      expect(forkAtts.map((a) => a.id)).not.toEqual(srcAtts.map((a) => a.id));
      const forkText = store.getAttachmentRecord(forkAtts[0].id) as any;
      const forkImg = store.getAttachmentRecord(forkAtts[1].id) as any;
      expect(forkText.sessionId).toBe(forked.id);
      expect(forkText.fileName.startsWith(`${sessionDirName(forked.id)}/`)).toBe(true);
      expect(fs.readFileSync(path.join(store.dataDir, 'chat-attachments', forkText.fileName), 'utf8')).toBe('文本附件内容');
      expect(fs.readFileSync(path.join(store.dataDir, 'chat-attachments', forkImg.fileName)).equals(PNG_BYTES)).toBe(true);
      // 源附件文件与记录未被破坏
      const srcText = store.getAttachmentRecord(srcAtts[0].id) as any;
      expect(fs.readFileSync(path.join(store.dataDir, 'chat-attachments', srcText.fileName), 'utf8')).toBe('文本附件内容');

      // 第三、四条消息未复制（它们的 runId 也不出现在新会话）
      const forkRaw = (store as any).stmt('SELECT run_id FROM messages WHERE session_id = ?').all(forked.id);
      expect(forkRaw.every((r: any) => r.run_id === null)).toBe(true);
    } finally {
      store.close();
    }
  });

  test('缺省 messageId 复制全部消息（含附件与顺序）', () => {
    const store = openStore('store-all');
    try {
      store.insertSession(baseSession('src-all'));
      seedMessages(store, 'src-all');
      const forked = store.forkSession('src-all');
      const msgs = store.listMessages(forked.id);
      expect(msgs.map((m) => m.content)).toEqual(['第一问', '第一答', '第二问', '第二答']);
      expect(msgs.map((m) => m.role)).toEqual(['user', 'assistant', 'user', 'assistant']);
      expect(msgs[3].stopped).toBe(true);
      expect(msgs[3].runId).toBeUndefined();
      expect(msgs[0].attachments ?? []).toHaveLength(2);
      expect(msgs[1].attachments ?? []).toHaveLength(0);
      const rawPositions = (store as any).stmt('SELECT position FROM messages WHERE session_id = ? ORDER BY position ASC').all(forked.id);
      expect(rawPositions.map((r: any) => r.position)).toEqual([1, 2, 3, 4]);
      // 源会话消息仍是 4 条且 id 未变
      expect(store.listMessages('src-all').map((m) => m.content)).toEqual(['第一问', '第一答', '第二问', '第二答']);
    } finally {
      store.close();
    }
  });

  test('空会话也能分叉：新会话无消息；源会话用独立 worktree 时新会话不继承分支 / worktree，cwd 回退到工作区目录', () => {
    const store = openStore('store-empty');
    try {
      store.insertSession(baseSession('src-empty'));
      const forked = store.forkSession('src-empty');
      expect(store.listMessages(forked.id)).toEqual([]);
      expect(forked.title).toBe('源对话 src-empty（分支）');

      store.insertSession(
        baseSession('src-wt', {
          workspacePath: '/tmp/ws-root',
          cwd: '/tmp/worktrees/wt-1',
          isolation: true,
          gitMode: 'worktree',
          branch: 'feat/x',
          baseBranch: 'main',
          worktreeId: 'wt-1',
        }),
      );
      const wtFork = store.forkSession('src-wt');
      expect(wtFork.cwd).toBe('/tmp/ws-root');
      expect(wtFork.isolation).toBe(false);
      expect(wtFork.gitMode).toBe('direct');
      expect(wtFork.branch).toBeNull();
      expect(wtFork.baseBranch).toBeNull();
      expect(wtFork.worktreeId).toBeNull();
    } finally {
      store.close();
    }
  });

  test('标题过长截断：整体不超过 120 字符并以（分支）结尾', () => {
    const store = openStore('store-title');
    try {
      const longTitle = '很长的标题'.repeat(40);
      store.insertSession(baseSession('src-long', { title: longTitle }));
      const forked = store.forkSession('src-long');
      expect(forked.title.length).toBeLessThanOrEqual(120);
      expect(forked.title.endsWith('（分支）')).toBe(true);
      expect(forked.title.startsWith('很长的标题')).toBe(true);
    } finally {
      store.close();
    }
  });

  test('错误：会话不存在 → 404；非 chat 会话 → 409；messageId 不存在或属于其它会话 → 400', () => {
    const store = openStore('store-errors');
    try {
      store.insertSession(baseSession('src-err'));
      const [m1] = seedMessages(store, 'src-err');
      store.insertSession(baseSession('src-other'));
      const [otherMsg] = seedMessages(store, 'src-other');
      store.insertSession(baseSession('task-1', { kind: 'task', taskStatus: 'discussion', boardId: 'board-1' }));
      store.insertSession(baseSession('step-1', { kind: 'step' }));

      expect(errorText(() => store.forkSession('no-such-session'))).toContain('404');
      expect(errorText(() => store.forkSession('task-1'))).toContain('409');
      expect(errorText(() => store.forkSession('step-1'))).toContain('409');
      expect(errorText(() => store.forkSession('src-err', 'no-such-message'))).toContain('400');
      expect(errorText(() => store.forkSession('src-err', otherMsg))).toContain('400');
      expect(errorText(() => store.forkSession('src-err', 123 as any))).toContain('400');

      // 失败的调用不产生半成品会话
      const count = (store as any).stmt('SELECT COUNT(*) AS c FROM sessions').get().c;
      expect(count).toBe(4);
      // 合法 messageId 仍可正常分叉
      const ok = store.forkSession('src-err', m1);
      expect(store.listMessages(ok.id)).toHaveLength(1);
    } finally {
      store.close();
    }
  });
});

async function api(
  srv: RunningWebServer,
  method: string,
  urlPath: string,
  body?: any,
): Promise<{ status: number; data: any }> {
  const res = await fetch(srv.url + urlPath, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data: any = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  return { status: res.status, data };
}

describe('POST /api/sessions/:id/fork：HTTP 契约', () => {
  let srv: RunningWebServer;
  let workspaceId = '';
  let workspacePath = '';

  beforeAll(async () => {
    fs.mkdirSync(path.join(tmpRoot, 'http-data'), { recursive: true });
    srv = await startWebServer({
      port: 0,
      host: '127.0.0.1',
      dataDir: path.join(tmpRoot, 'http-data'),
      apiOnly: true,
    });
    workspacePath = path.join(tmpRoot, 'http-ws');
    fs.mkdirSync(workspacePath, { recursive: true });
    const ws = await api(srv, 'POST', '/api/workspaces', { path: workspacePath });
    if (ws.status !== 201) throw new Error(`创建工作区失败：${ws.status} ${JSON.stringify(ws.data)}`);
    workspaceId = ws.data.workspace.id;
  });

  afterAll(async () => {
    await srv.close();
  });

  async function createChat(title: string): Promise<string> {
    const res = await api(srv, 'POST', '/api/sessions', {
      workspaceId,
      title,
      isolation: false,
    });
    if (res.status !== 201) throw new Error(`创建会话失败：${res.status} ${JSON.stringify(res.data)}`);
    return res.data.session.id as string;
  }

  /** 上传两个附件（文本 + 图片）并写入 4 条消息，返回消息 id 列表。 */
  async function seed(sessionId: string): Promise<string[]> {
    const txt = await api(srv, 'POST', `/api/sessions/${sessionId}/attachments`, {
      kind: 'text',
      text: '插件的说明文字',
      name: '说明.txt',
    });
    expect(txt.status).toBe(201);
    const img = await api(srv, 'POST', `/api/sessions/${sessionId}/attachments`, {
      dataUrl: PNG_DATA_URL,
      name: '截图.png',
    });
    expect(img.status).toBe(201);
    const m1 = srv.store.addMessage(sessionId, {
      role: 'user',
      content: '第一问',
      attachmentIds: [txt.data.attachment.id, img.data.attachment.id],
    });
    const m2 = srv.store.addMessage(sessionId, { role: 'assistant', content: '第一答' });
    const m3 = srv.store.addMessage(sessionId, { role: 'user', content: '第二问' });
    const m4 = srv.store.addMessage(sessionId, { role: 'assistant', content: '第二答' });
    return [m1.id, m2.id, m3.id, m4.id];
  }

  test('按 messageId 分叉：201 返回新会话，消息与附件（含文件内容）复制，源会话不变', async () => {
    const source = await createChat('接口分叉源');
    const [, m2] = await seed(source);

    const res = await api(srv, 'POST', `/api/sessions/${source}/fork`, { messageId: m2 });
    expect(res.status).toBe(201);
    const session = res.data.session;
    expect(session.id).toBeTruthy();
    expect(session.id).not.toBe(source);
    expect(session.kind).toBe('chat');
    expect(session.title).toBe('接口分叉源（分支）');
    expect(session.workspaceId).toBe(workspaceId);
    expect(session.running).toBe(false);

    const forked = await api(srv, 'GET', `/api/sessions/${session.id}/messages`);
    expect(forked.status).toBe(200);
    expect(forked.data.messages.map((m: any) => m.content)).toEqual(['第一问', '第一答']);
    expect(forked.data.messages.map((m: any) => m.role)).toEqual(['user', 'assistant']);
    const atts = forked.data.messages[0].attachments ?? [];
    expect(atts.map((a: any) => a.name)).toEqual(['说明.txt', '截图.png']);

    // 附件文件已复制到新会话目录，可正常取回
    const txtRes = await fetch(`${srv.url}/api/chat/attachments/${atts[0].id}`);
    expect(txtRes.status).toBe(200);
    expect(await txtRes.text()).toBe('插件的说明文字');
    const imgRes = await fetch(`${srv.url}/api/chat/attachments/${atts[1].id}`);
    expect(imgRes.status).toBe(200);
    expect(Buffer.from(await imgRes.arrayBuffer()).equals(PNG_BYTES)).toBe(true);

    // 源会话消息未变
    const srcMsgs = await api(srv, 'GET', `/api/sessions/${source}/messages`);
    expect(srcMsgs.data.messages.map((m: any) => m.content)).toEqual(['第一问', '第一答', '第二问', '第二答']);
    // 新会话出现在会话列表里
    const list = await api(srv, 'GET', '/api/sessions?kind=chat');
    expect(list.data.sessions.some((s: any) => s.id === session.id)).toBe(true);
  });

  test('缺省 messageId（空 body）复制全部消息', async () => {
    const source = await createChat('全量分叉源');
    await seed(source);
    const res = await api(srv, 'POST', `/api/sessions/${source}/fork`, {});
    expect(res.status).toBe(201);
    expect(res.data.session.title).toBe('全量分叉源（分支）');
    const forked = await api(srv, 'GET', `/api/sessions/${res.data.session.id}/messages`);
    expect(forked.data.messages.map((m: any) => m.content)).toEqual(['第一问', '第一答', '第二问', '第二答']);
  });

  test('错误：未知会话 404、messageId 不属于该会话 400、messageId 类型非法 400、非 chat 会话 409', async () => {
    const source = await createChat('错误分支源');
    const msgs = await seed(source);
    const other = await createChat('另一个对话');
    const otherMsgs = await seed(other);

    expect((await api(srv, 'POST', '/api/sessions/no-such-session/fork', {})).status).toBe(404);
    expect((await api(srv, 'POST', `/api/sessions/${source}/fork`, { messageId: 'no-such-msg' })).status).toBe(400);
    expect((await api(srv, 'POST', `/api/sessions/${source}/fork`, { messageId: otherMsgs[0] })).status).toBe(400);
    expect((await api(srv, 'POST', `/api/sessions/${source}/fork`, { messageId: 42 })).status).toBe(400);
    // 失败后源会话与消息数都不变
    expect((await api(srv, 'GET', `/api/sessions/${source}/messages`)).data.messages.map((m: any) => m.id)).toEqual(msgs);

    const task = await api(srv, 'POST', '/api/tasks', {
      workspaceId,
      title: '任务会话不可分叉',
      description: '',
      autoFlow: false,
      isolation: false,
    });
    expect(task.status).toBe(201);
    expect((await api(srv, 'POST', `/api/sessions/${task.data.task.id}/fork`, {})).status).toBe(409);
  });

  test('删除源会话后，分叉会话的附件仍可读取（文件已复制到新会话目录）', async () => {
    const source = await createChat('待删源');
    const [, m2] = await seed(source);
    const res = await api(srv, 'POST', `/api/sessions/${source}/fork`, { messageId: m2 });
    expect(res.status).toBe(201);
    const newId = res.data.session.id;
    expect((await api(srv, 'DELETE', `/api/sessions/${source}`)).status).toBe(200);
    const forked = await api(srv, 'GET', `/api/sessions/${newId}/messages`);
    expect(forked.data.messages.map((m: any) => m.content)).toEqual(['第一问', '第一答']);
    const atts = forked.data.messages[0].attachments ?? [];
    const txtRes = await fetch(`${srv.url}/api/chat/attachments/${atts[0].id}`);
    expect(txtRes.status).toBe(200);
    expect(await txtRes.text()).toBe('插件的说明文字');
  });
});
