/**
 * 会话输入框草稿（服务端持久化）：按会话保存/读回/清空、校验、级联清理，以及重启服务后仍能恢复。
 * 不调用大模型、不访问外网；仅使用本地临时数据目录。
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { startWebServer, RunningWebServer } from '../server';
import { WebStore } from '../store';
import { MAX_CHAT_DRAFT_CHARS } from '../../shared/chatDraft';

jest.setTimeout(60000);

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'starup-draft-'));

afterAll(() => {
  try {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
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

async function startServer(tag: string): Promise<RunningWebServer> {
  const dataDir = path.join(tmpRoot, tag);
  fs.mkdirSync(dataDir, { recursive: true });
  return startWebServer({ port: 0, host: '127.0.0.1', dataDir, apiOnly: true });
}

async function createChatSession(srv: RunningWebServer, tag: string): Promise<string> {
  const wsPath = path.join(tmpRoot, `${tag}-ws`);
  fs.mkdirSync(wsPath, { recursive: true });
  const ws = await api(srv, 'POST', '/api/workspaces', { path: wsPath });
  if (ws.status !== 201) throw new Error(`创建工作区失败：${ws.status} ${JSON.stringify(ws.data)}`);
  const session = await api(srv, 'POST', '/api/sessions', {
    workspaceId: ws.data.workspace.id,
    agentId: 'builtin-assistant',
    title: '草稿测试会话',
    isolation: false,
  });
  if (session.status !== 201) throw new Error(`创建会话失败：${session.status} ${JSON.stringify(session.data)}`);
  return session.data.session.id as string;
}

describe('会话草稿 API：读回 / 清空 / 校验 / 跨会话隔离', () => {
  let srv: RunningWebServer;
  let sessionId = '';
  let otherSessionId = '';

  beforeAll(async () => {
    srv = await startServer('api');
    sessionId = await createChatSession(srv, 'a');
    otherSessionId = await createChatSession(srv, 'b');
  });

  afterAll(async () => {
    await srv.close();
  });

  test('新会话草稿为空；PUT 后按会话读回，多行与首尾空白原样保留', async () => {
    expect((await api(srv, 'GET', `/api/sessions/${sessionId}/draft`)).data).toEqual({ draft: '', attachments: [] });

    const text = '  第一行\n\n第二行  \n';
    const put = await api(srv, 'PUT', `/api/sessions/${sessionId}/draft`, { text });
    expect(put.status).toBe(200);
    expect(put.data).toEqual({ ok: true });
    expect((await api(srv, 'GET', `/api/sessions/${sessionId}/draft`)).data).toEqual({ draft: text, attachments: [] });

    // 另一个会话互不串扰
    expect((await api(srv, 'GET', `/api/sessions/${otherSessionId}/draft`)).data).toEqual({ draft: '', attachments: [] });
    await api(srv, 'PUT', `/api/sessions/${otherSessionId}/draft`, { text: '另一会话' });
    expect((await api(srv, 'GET', `/api/sessions/${sessionId}/draft`)).data).toEqual({ draft: text, attachments: [] });
    expect((await api(srv, 'GET', `/api/sessions/${otherSessionId}/draft`)).data).toEqual({ draft: '另一会话', attachments: [] });
  });

  test('草稿只是草稿：不写入消息列表，也不改变会话标题', async () => {
    const messages = await api(srv, 'GET', `/api/sessions/${sessionId}/messages`);
    expect(messages.status).toBe(200);
    expect(messages.data.messages ?? []).toHaveLength(0);
    const session = await api(srv, 'GET', `/api/sessions/${sessionId}`);
    expect(session.data.session.title).toBe('草稿测试会话');
  });

  test('PUT 空文本等价于清空草稿', async () => {
    const put = await api(srv, 'PUT', `/api/sessions/${sessionId}/draft`, { text: '' });
    expect(put.status).toBe(200);
    expect((await api(srv, 'GET', `/api/sessions/${sessionId}/draft`)).data).toEqual({ draft: '', attachments: [] });
    // 另一个会话不受影响
    expect((await api(srv, 'GET', `/api/sessions/${otherSessionId}/draft`)).data).toEqual({ draft: '另一会话', attachments: [] });
  });

  test('非法输入被拒绝：缺 text / 非字符串 / 超过上限 → 400；未知会话 → 404', async () => {
    const missing = await api(srv, 'PUT', `/api/sessions/${sessionId}/draft`, {});
    expect(missing.status).toBe(400);
    const wrongType = await api(srv, 'PUT', `/api/sessions/${sessionId}/draft`, { text: 123 });
    expect(wrongType.status).toBe(400);
    const tooLong = await api(srv, 'PUT', `/api/sessions/${sessionId}/draft`, {
      text: 'x'.repeat(MAX_CHAT_DRAFT_CHARS + 1),
    });
    expect(tooLong.status).toBe(400);
    expect(String(tooLong.data?.error ?? '')).toContain(String(MAX_CHAT_DRAFT_CHARS));
    // 超长请求不应破坏已保存的草稿
    await api(srv, 'PUT', `/api/sessions/${sessionId}/draft`, { text: '保留的草稿' });
    expect(
      (await api(srv, 'PUT', `/api/sessions/${sessionId}/draft`, { text: 'y'.repeat(MAX_CHAT_DRAFT_CHARS + 1) }))
        .status,
    ).toBe(400);
    expect((await api(srv, 'GET', `/api/sessions/${sessionId}/draft`)).data).toEqual({
      draft: '保留的草稿',
      attachments: [],
    });

    // 边界：正好等于上限可以保存
    const exact = 'z'.repeat(MAX_CHAT_DRAFT_CHARS);
    expect((await api(srv, 'PUT', `/api/sessions/${sessionId}/draft`, { text: exact })).status).toBe(200);
    expect((await api(srv, 'GET', `/api/sessions/${sessionId}/draft`)).data.draft.length).toBe(MAX_CHAT_DRAFT_CHARS);

    expect((await api(srv, 'GET', '/api/sessions/no-such-session/draft')).status).toBe(404);
    expect((await api(srv, 'PUT', '/api/sessions/no-such-session/draft', { text: 'x' })).status).toBe(404);
  });

  test('删除会话时级联清理草稿', async () => {
    await api(srv, 'PUT', `/api/sessions/${sessionId}/draft`, { text: '待删会话的草稿' });
    expect((await api(srv, 'DELETE', `/api/sessions/${sessionId}`)).status).toBe(200);
    // 会话已不存在，草稿接口 404；存储层也不残留草稿行
    expect((await api(srv, 'GET', `/api/sessions/${sessionId}/draft`)).status).toBe(404);
    expect(srv.store.getSessionDraft(sessionId)).toBe('');
  });
});

describe('会话草稿：服务重启后仍可恢复（桌面端每次重启 origin 变化，不能只靠 localStorage）', () => {
  test('关闭服务再以同一数据目录启动，草稿原样读回', async () => {
    const srv1 = await startServer('restart');
    const sessionId = await createChatSession(srv1, 'restart');
    await api(srv1, 'PUT', `/api/sessions/${sessionId}/draft`, { text: '重启前写下的草稿' });
    await srv1.close();

    const srv2 = await startServer('restart');
    try {
      expect((await api(srv2, 'GET', `/api/sessions/${sessionId}/draft`)).data).toEqual({
        draft: '重启前写下的草稿',
        attachments: [],
      });
    } finally {
      await srv2.close();
    }
  });
});

describe('会话草稿附件 API：添加 / 顺序 / 校验 / 删除 / 清空 / 级联 / 重启恢复', () => {
  // 1x1 透明 PNG（最小合法位图），用于验证图片草稿附件的保存与取回。
  const PNG_BASE64 =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const PNG_DATA_URL = `data:image/png;base64,${PNG_BASE64}`;
  const PNG_BYTES = Buffer.from(PNG_BASE64, 'base64');

  let srv: RunningWebServer;

  beforeAll(async () => {
    srv = await startServer('draft-attachments');
  });

  afterAll(async () => {
    await srv.close();
  });

  async function readDraft(sessionId: string): Promise<{ draft: string; attachments: any[] }> {
    return (await api(srv, 'GET', `/api/sessions/${sessionId}/draft`)).data;
  }

  async function addImage(sessionId: string, name = '测试图片.png') {
    return api(srv, 'POST', `/api/sessions/${sessionId}/draft/attachments`, { dataUrl: PNG_DATA_URL, name });
  }

  async function addText(sessionId: string, text: string, name = '粘贴文本-20261230-000000.txt') {
    return api(srv, 'POST', `/api/sessions/${sessionId}/draft/attachments`, { kind: 'text', text, name });
  }

  test('添加图片与文本附件：按添加顺序列出、内容可取回、与文字草稿互不影响、跨会话隔离', async () => {
    const sid = await createChatSession(srv, 'att-basic');
    const other = await createChatSession(srv, 'att-basic-other');

    const img = await addImage(sid);
    expect(img.status).toBe(201);
    expect(img.data.ok).toBe(true);
    expect(img.data.attachment).toMatchObject({ kind: 'image', mime: 'image/png', size: PNG_BYTES.length });
    expect(img.data.attachment.id).toBeTruthy();
    expect(img.data.attachment.name).toBe('测试图片.png');

    const txt = await addText(sid, '第一行\n第二行 long pasted text');
    expect(txt.status).toBe(201);
    expect(txt.data.attachment).toMatchObject({ kind: 'text', mime: 'text/plain' });
    expect(txt.data.attachment.name.endsWith('.txt')).toBe(true);

    // 文字草稿单独保存，不影响附件；空文字也不清附件
    await api(srv, 'PUT', `/api/sessions/${sid}/draft`, { text: '文字草稿' });
    let data = await readDraft(sid);
    expect(data.draft).toBe('文字草稿');
    expect(data.attachments.map((a) => a.id)).toEqual([img.data.attachment.id, txt.data.attachment.id]);
    await api(srv, 'PUT', `/api/sessions/${sid}/draft`, { text: '' });
    data = await readDraft(sid);
    expect(data.draft).toBe('');
    expect(data.attachments).toHaveLength(2);

    // 取回图片字节与文本内容
    const imgRes = await fetch(`${srv.url}/api/draft-attachments/${img.data.attachment.id}`);
    expect(imgRes.status).toBe(200);
    expect(imgRes.headers.get('content-type')).toContain('image/png');
    expect(Buffer.from(await imgRes.arrayBuffer()).equals(PNG_BYTES)).toBe(true);
    const txtRes = await fetch(`${srv.url}/api/draft-attachments/${txt.data.attachment.id}`);
    expect(txtRes.status).toBe(200);
    expect(txtRes.headers.get('content-type')).toContain('text/plain');
    expect(await txtRes.text()).toBe('第一行\n第二行 long pasted text');

    // 跨会话隔离：另一个会话的草稿附件为空，且不能用它的会话 id 删除本会话附件
    expect((await readDraft(other)).attachments).toEqual([]);
    const cross = await api(srv, 'DELETE', `/api/sessions/${other}/draft/attachments/${img.data.attachment.id}`);
    expect(cross.status).toBe(404);
    expect((await readDraft(sid)).attachments).toHaveLength(2);

    // 草稿附件不进入消息列表
    const messages = await api(srv, 'GET', `/api/sessions/${sid}/messages`);
    expect(messages.data.messages ?? []).toHaveLength(0);
  });

  test('校验：非法图片、超大内容、空文本、未知会话均被拒绝且不产生草稿附件', async () => {
    const sid = await createChatSession(srv, 'att-validate');
    const badImage = await api(srv, 'POST', `/api/sessions/${sid}/draft/attachments`, {
      dataUrl: `data:image/png;base64,${Buffer.from('<svg></svg>').toString('base64')}`,
    });
    expect(badImage.status).toBe(400);
    const badBase64 = await api(srv, 'POST', `/api/sessions/${sid}/draft/attachments`, {
      dataUrl: 'data:image/png;base64,@@@',
    });
    expect(badBase64.status).toBe(400);
    const emptyText = await addText(sid, '   ');
    expect(emptyText.status).toBe(400);
    const hugeText = await addText(sid, 'x'.repeat(256 * 1024 + 1));
    expect(hugeText.status).toBe(400);
    expect((await readDraft(sid)).attachments).toEqual([]);

    expect(
      (
        await api(srv, 'POST', '/api/sessions/no-such-session/draft/attachments', { dataUrl: PNG_DATA_URL })
      ).status,
    ).toBe(404);
    expect((await api(srv, 'DELETE', '/api/sessions/no-such-session/draft/attachments')).status).toBe(404);
    expect((await api(srv, 'DELETE', '/api/sessions/no-such-session/draft/attachments/x')).status).toBe(404);
    expect((await api(srv, 'GET', '/api/draft-attachments/no-such-attachment')).status).toBe(404);
  });

  test('数量上限：图片与文本附件合计最多 6 个，移除一个后可再添加', async () => {
    const sid = await createChatSession(srv, 'att-limit');
    const ids: string[] = [];
    for (let i = 0; i < 6; i += 1) {
      const res = i % 2 === 0 ? await addImage(sid, `p${i}.png`) : await addText(sid, `文本 ${i}`);
      expect(res.status).toBe(201);
      ids.push(res.data.attachment.id);
    }
    const seventh = await addText(sid, '第七个');
    expect(seventh.status).toBe(400);
    expect(String(seventh.data?.error ?? '')).toContain('6');
    expect((await readDraft(sid)).attachments).toHaveLength(6);

    expect((await api(srv, 'DELETE', `/api/sessions/${sid}/draft/attachments/${ids[0]}`)).status).toBe(200);
    expect((await readDraft(sid)).attachments.map((a) => a.id)).toEqual(ids.slice(1));
    expect((await addImage(sid, '补充.png')).status).toBe(201);
    expect((await readDraft(sid)).attachments).toHaveLength(6);
  });

  test('删除单个附件与清空附件：服务端记录与内容一并失效，文字草稿保留', async () => {
    const sid = await createChatSession(srv, 'att-delete');
    const a = await addImage(sid);
    const b = await addText(sid, '要清空的文本');
    const c = await addImage(sid, '要清空的图片.png');
    await api(srv, 'PUT', `/api/sessions/${sid}/draft`, { text: '保留的文字' });

    expect((await api(srv, 'DELETE', `/api/sessions/${sid}/draft/attachments/${a.data.attachment.id}`)).status).toBe(200);
    let data = await readDraft(sid);
    expect(data.attachments.map((x) => x.id)).toEqual([b.data.attachment.id, c.data.attachment.id]);
    expect((await fetch(`${srv.url}/api/draft-attachments/${a.data.attachment.id}`)).status).toBe(404);

    const cleared = await api(srv, 'DELETE', `/api/sessions/${sid}/draft/attachments`);
    expect(cleared.status).toBe(200);
    expect(cleared.data).toEqual({ ok: true, removed: 2 });
    data = await readDraft(sid);
    expect(data.draft).toBe('保留的文字');
    expect(data.attachments).toEqual([]);
    expect((await fetch(`${srv.url}/api/draft-attachments/${b.data.attachment.id}`)).status).toBe(404);
    expect((await fetch(`${srv.url}/api/draft-attachments/${c.data.attachment.id}`)).status).toBe(404);

    // 已清空后再清空是幂等的
    expect((await api(srv, 'DELETE', `/api/sessions/${sid}/draft/attachments`)).data).toEqual({ ok: true, removed: 0 });
  });

  test('删除会话时级联清理草稿附件（记录与内容均失效）', async () => {
    const sid = await createChatSession(srv, 'att-cascade');
    const a = await addImage(sid);
    const b = await addText(sid, '随会话删除');
    expect((await api(srv, 'DELETE', `/api/sessions/${sid}`)).status).toBe(200);
    expect((await api(srv, 'GET', `/api/sessions/${sid}/draft`)).status).toBe(404);
    expect(srv.store.listDraftAttachments(sid)).toEqual([]);
    expect((await fetch(`${srv.url}/api/draft-attachments/${a.data.attachment.id}`)).status).toBe(404);
    expect((await fetch(`${srv.url}/api/draft-attachments/${b.data.attachment.id}`)).status).toBe(404);
  });

  test('服务重启后草稿附件（图片与文本）连同顺序一起恢复', async () => {
    const srv1 = await startServer('draft-att-restart');
    const sid = await createChatSession(srv1, 'att-restart');
    const post = (body: any) => api(srv1, 'POST', `/api/sessions/${sid}/draft/attachments`, body);
    const a = await post({ dataUrl: PNG_DATA_URL, name: '重启图片.png' });
    const b = await post({ kind: 'text', text: '重启前的文本附件', name: '重启文本.txt' });
    const c = await post({ dataUrl: PNG_DATA_URL, name: '第二张.png' });
    await api(srv1, 'PUT', `/api/sessions/${sid}/draft`, { text: '重启前的文字' });
    expect([a.status, b.status, c.status]).toEqual([201, 201, 201]);
    await srv1.close();

    const srv2 = await startServer('draft-att-restart');
    try {
      const res = await api(srv2, 'GET', `/api/sessions/${sid}/draft`);
      expect(res.status).toBe(200);
      expect(res.data.draft).toBe('重启前的文字');
      expect(res.data.attachments.map((x: any) => x.id)).toEqual([
        a.data.attachment.id,
        b.data.attachment.id,
        c.data.attachment.id,
      ]);
      expect(res.data.attachments.map((x: any) => x.kind)).toEqual(['image', 'text', 'image']);
      const img = await fetch(`${srv2.url}/api/draft-attachments/${a.data.attachment.id}`);
      expect(img.status).toBe(200);
      expect(Buffer.from(await img.arrayBuffer()).equals(PNG_BYTES)).toBe(true);
      const txt = await fetch(`${srv2.url}/api/draft-attachments/${b.data.attachment.id}`);
      expect(await txt.text()).toBe('重启前的文本附件');
    } finally {
      await srv2.close();
    }
  });
});

describe('WebStore 草稿读写', () => {
  test('saveSessionDraft 覆盖写入、空文本删除；重新打开数据库仍保留', () => {
    const dataDir = path.join(tmpRoot, 'store');
    const store = new WebStore(dataDir);
    try {
      expect(store.getSessionDraft('sess-1')).toBe('');
      store.saveSessionDraft('sess-1', '第一版');
      store.saveSessionDraft('sess-1', '第二版');
      expect(store.getSessionDraft('sess-1')).toBe('第二版');
      store.saveSessionDraft('sess-1', '');
      expect(store.getSessionDraft('sess-1')).toBe('');
      store.saveSessionDraft('sess-1', '保留');
      store.deleteSessionDraft('sess-1');
      expect(store.getSessionDraft('sess-1')).toBe('');
      store.saveSessionDraft('sess-1', '重开后仍在');
    } finally {
      store.close();
    }
    const reopened = new WebStore(dataDir);
    try {
      expect(reopened.getSessionDraft('sess-1')).toBe('重开后仍在');
    } finally {
      reopened.close();
    }
  });
});
