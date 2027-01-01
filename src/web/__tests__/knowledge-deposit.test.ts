/**
 * 知识库沉淀测试（文本附件 → file 文档 / 手动笔记 → manual 文档 + HTTP 接口）：
 * - `depositAttachmentToKnowledge`：文本附件正文进知识库并可被 FTS 检索；同一附件重复沉淀幂等（同 doc id、created=false）；
 *   删除会话（触发 chat-attachments 目录清理）后已沉淀文档仍可读；图片附件被拒绝；草稿附件也能沉淀；
 * - `addManualKnowledge`：手动笔记创建成功并可检索、标题缺省取首行；空内容被拒绝；
 * - HTTP：POST /api/knowledge、POST /api/knowledge/from-attachment、GET /api/knowledge/:id?offset=&length= 分片读取。
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { WebStore } from '../store';
import { ChatMediaService } from '../chatMedia';
import {
  KNOWLEDGE_MANUAL_MAX_CHARS,
  addManualKnowledge,
  defaultManualTitle,
  depositAttachmentToKnowledge,
  knowledgeSnippet,
} from '../knowledgeDeposit';
import { startWebServer, type RunningWebServer } from '../server';
import type { SessionRow } from '../types';

jest.setTimeout(30000);

function sessionRow(id: string, tmp: string): SessionRow {
  const at = Date.now();
  return {
    id,
    kind: 'chat',
    title: '知识沉淀测试会话',
    description: '',
    workspaceId: 'ws-test',
    workspacePath: tmp,
    agentId: 'builtin-assistant',
    agentName: '总控助手',
    agentIcon: 'assistant',
    agentColor: '#2c5f63',
    cwd: tmp,
    isolation: false,
    gitMode: 'direct',
    branch: null,
    baseBranch: null,
    worktreeId: null,
    modelConfigId: null,
    modelId: null,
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
    createdAt: at,
    updatedAt: at,
    lastMessageAt: at,
  };
}

interface Env {
  tmp: string;
  store: WebStore;
  media: ChatMediaService;
  cleanup: () => void;
}

function makeEnv(prefix = 'starup-knowledge-deposit-'): Env {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const store = new WebStore(tmp);
  const media = new ChatMediaService(store);
  return {
    tmp,
    store,
    media,
    cleanup: () => {
      try {
        store.close();
      } catch {
        /* ignore */
      }
      try {
        fs.rmSync(tmp, { recursive: true, force: true });
      } catch {
        /* Windows 句柄延迟释放时忽略 */
      }
    },
  };
}

const PNG_DATA_URL = `data:image/png;base64,${Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from('fakepngbytes', 'ascii'),
]).toString('base64')}`;

describe('depositAttachmentToKnowledge：文本附件沉淀为 file 知识', () => {
  test('文本附件沉淀后可被正文 FTS 检索；重复沉淀幂等（同 doc id / created=false 并刷新正文）', () => {
    const { tmp, store, media, cleanup } = makeEnv();
    try {
      store.insertSession(sessionRow('sess-deposit', tmp));
      const att = media.saveText('sess-deposit', { text: '第一版正文 alphaunique', name: '会议纪要' });
      const first = depositAttachmentToKnowledge(store, media, att.id);
      expect(first.created).toBe(true);
      expect(first.document).toMatchObject({
        sourceType: 'file',
        sourceRef: `attachment:${att.id}`,
        title: '会议纪要.txt',
        source: 'upload',
        status: 'valid',
        url: '',
        expiresAt: 0,
      });
      expect(first.document.bodyChars).toBe('第一版正文 alphaunique'.length);
      expect(first.document.snippet).toBe('第一版正文 alphaunique');
      expect(store.readKnowledgeBody(first.document.id)?.text).toBe('第一版正文 alphaunique');
      expect(store.listKnowledgeDocuments({ query: 'alphaunique' }).map((d) => d.id)).toEqual([first.document.id]);

      // 同附件再次沉淀：复用同一文档，created=false；改写附件原文后正文应被刷新
      const record = store.getAttachmentRecord(att.id) as NonNullable<ReturnType<WebStore['getAttachmentRecord']>>;
      fs.writeFileSync(path.join(tmp, 'chat-attachments', record.fileName), '第二版正文 betarefreshword', 'utf8');
      const again = depositAttachmentToKnowledge(store, media, att.id);
      expect(again.created).toBe(false);
      expect(again.document.id).toBe(first.document.id);
      expect(store.countKnowledgeDocuments({ sourceType: 'file' })).toBe(1);
      expect(store.readKnowledgeBody(first.document.id)?.text).toBe('第二版正文 betarefreshword');
      expect(store.listKnowledgeDocuments({ query: 'betarefreshword' }).map((d) => d.id)).toEqual([
        first.document.id,
      ]);
      expect(store.listKnowledgeDocuments({ query: 'alphaunique' })).toHaveLength(0);
    } finally {
      cleanup();
    }
  });

  test('删除会话（清理 chat-attachments）后已沉淀知识仍可读；草稿文本附件也能沉淀', () => {
    const { tmp, store, media, cleanup } = makeEnv();
    try {
      store.insertSession(sessionRow('sess-gone', tmp));
      const sent = media.saveText('sess-gone', { text: '会话删除后仍可读的知识 survivafterdelete', name: 'keep.txt' });
      const { document } = depositAttachmentToKnowledge(store, media, sent.id);
      store.deleteSession('sess-gone');
      // 原附件记录与磁盘文件已随会话清理
      expect(store.getAttachmentRecord(sent.id)).toBeNull();
      const body = store.readKnowledgeBody(document.id);
      expect(body?.text).toBe('会话删除后仍可读的知识 survivafterdelete');
      expect(store.listKnowledgeDocuments({ query: 'survivafterdelete' }).map((d) => d.id)).toEqual([document.id]);

      store.insertSession(sessionRow('sess-draft', tmp));
      const draft = media.saveDraftText('sess-draft', { text: '草稿附件正文 draftonlyword', name: '草稿笔记' });
      const fromDraft = depositAttachmentToKnowledge(store, media, draft.id);
      expect(fromDraft.created).toBe(true);
      expect(fromDraft.document).toMatchObject({ sourceType: 'file', sourceRef: `attachment:${draft.id}` });
      expect(store.listKnowledgeDocuments({ query: 'draftonlyword' }).map((d) => d.id)).toEqual([
        fromDraft.document.id,
      ]);
    } finally {
      cleanup();
    }
  });

  test('图片附件被拒绝（400）、不存在的附件 404、空 attachmentId 400', () => {
    const { tmp, store, media, cleanup } = makeEnv();
    try {
      store.insertSession(sessionRow('sess-img', tmp));
      const image = media.saveImage('sess-img', { dataUrl: PNG_DATA_URL, name: 'shot.png' });
      expect(() => depositAttachmentToKnowledge(store, media, image.id)).toThrow(/仅文本附件可沉淀为知识/);
      expect(store.countKnowledgeDocuments({ sourceType: 'file' })).toBe(0);
      expect(() => depositAttachmentToKnowledge(store, media, 'no-such-attachment')).toThrow(/附件不存在/);
      expect(() => depositAttachmentToKnowledge(store, media, '')).toThrow(/缺少 attachmentId/);
    } finally {
      cleanup();
    }
  });
});

describe('addManualKnowledge：手动笔记（manual 来源）', () => {
  test('创建成功并可被检索；标题缺省取正文首行前 40 字；空内容被拒绝', () => {
    const { store, cleanup } = makeEnv('starup-knowledge-manual-');
    try {
      const doc = addManualKnowledge(store, { title: ' 发布流程 ', content: '先跑测试\n再打 tag\n最后推送' });
      expect(doc).toMatchObject({
        sourceType: 'manual',
        title: '发布流程',
        source: 'manual',
        status: 'valid',
        expiresAt: 0,
        url: '',
      });
      expect(doc.sourceRef).toMatch(/^manual:/);
      expect(doc.snippet).toBe('先跑测试 再打 tag 最后推送');
      expect(store.readKnowledgeBody(doc.id)?.text).toBe('先跑测试\n再打 tag\n最后推送');
      expect(store.listKnowledgeDocuments({ sourceType: 'manual', query: 'manualonlyword' })).toHaveLength(0);

      const untitled = addManualKnowledge(store, {
        content: `${'长'.repeat(60)}\n第二行 manualtitlefallback`,
      });
      expect(untitled.title).toBe('长'.repeat(40));
      expect(untitled.sourceRef).not.toBe(doc.sourceRef);
      expect(store.listKnowledgeDocuments({ query: 'manualtitlefallback' }).map((d) => d.id)).toEqual([untitled.id]);

      expect(() => addManualKnowledge(store, { content: '   \n\t ' })).toThrow(/笔记内容不能为空/);
      expect(() => addManualKnowledge(store, {})).toThrow(/笔记内容不能为空/);
      expect(store.countKnowledgeDocuments({ sourceType: 'manual' })).toBe(2);

      // 超长正文截断并注明（截断说明追加在 200KB 之后，分片读取尾部可见）
      const note = '\n\n…（正文超过 200KB，已截断）';
      const huge = addManualKnowledge(store, { content: 'x'.repeat(KNOWLEDGE_MANUAL_MAX_CHARS + 50) });
      expect(huge.bodyChars).toBe(KNOWLEDGE_MANUAL_MAX_CHARS + note.length);
      const tail = store.readKnowledgeBody(huge.id, { offset: KNOWLEDGE_MANUAL_MAX_CHARS, length: 200 });
      expect(tail?.text).toBe(note);
      expect(tail?.totalChars).toBe(KNOWLEDGE_MANUAL_MAX_CHARS + note.length);
    } finally {
      cleanup();
    }
  });

  test('工具函数：snippet / defaultManualTitle 边界', () => {
    expect(knowledgeSnippet('  a\n\nb  ')).toBe('a b');
    expect(knowledgeSnippet('z'.repeat(250)).length).toBe(200);
    expect(defaultManualTitle('')).toBe('未命名笔记');
    expect(defaultManualTitle('\n\n  第一行内容  \n第二行')).toBe('第一行内容');
  });
});

describe('知识库沉淀 HTTP 接口', () => {
  let tmpBase = '';
  let srv: RunningWebServer;

  beforeAll(async () => {
    tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'starup-knowledge-deposit-api-'));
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
      /* Windows 文件句柄延迟释放时忽略 */
    }
  });

  async function call(
    method: string,
    urlPath: string,
    body?: unknown
  ): Promise<{ status: number; body: any; cacheControl: string | null }> {
    const res = await fetch(`${srv.url}${urlPath}`, {
      method,
      headers: body === undefined ? undefined : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let parsed: any = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = text;
    }
    return { status: res.status, body: parsed, cacheControl: res.headers.get('cache-control') };
  }

  test('POST /api/knowledge 创建手动笔记并可检索；空内容 400；详情支持 offset/length 分片', async () => {
    const content = '接口笔记正文 httpnoteunique 第二段内容';
    const created = await call('POST', '/api/knowledge', { title: '接口笔记', content });
    expect(created.status).toBe(201);
    expect(created.cacheControl).toBe('no-store');
    expect(created.body.document).toMatchObject({ sourceType: 'manual', title: '接口笔记', status: 'valid' });

    const found = await call('GET', '/api/knowledge?sourceType=manual&query=httpnoteunique');
    expect(found.body.total).toBe(1);
    expect(found.body.documents[0].id).toBe(created.body.document.id);

    expect((await call('POST', '/api/knowledge', { content: '' })).status).toBe(400);
    expect((await call('POST', '/api/knowledge', { content: '   ' })).status).toBe(400);

    // 正文分片：offset=5&length=4 读中间一段；offset 读末尾时不再截断
    const docId = created.body.document.id as string;
    const slice = await call('GET', `/api/knowledge/${docId}?offset=5&length=4`);
    expect(slice.status).toBe(200);
    expect(slice.cacheControl).toBe('no-store');
    expect(slice.body.body).toBe(content.slice(5, 9));
    expect(slice.body.totalChars).toBe(content.length);
    expect(slice.body.bodyTruncated).toBe(true);
    const tail = await call('GET', `/api/knowledge/${docId}?offset=${content.length - 3}&length=50`);
    expect(tail.body.body).toBe(content.slice(-3));
    expect(tail.body.bodyTruncated).toBe(false);
    // 缺省（不传 offset/length）仍是前 4000 字整段
    const whole = await call('GET', `/api/knowledge/${docId}`);
    expect(whole.body.body).toBe(content);
    expect(whole.body.bodyTruncated).toBe(false);
  });

  test('POST /api/knowledge/from-attachment：文本附件沉淀（201→200 幂等）；图片 400；不存在 404', async () => {
    srv.store.insertSession(sessionRow('sess-http', tmpBase));
    const upload = await call('POST', '/api/sessions/sess-http/attachments', {
      kind: 'text',
      text: '上传附件正文 httpattachunique',
      name: '上传笔记',
    });
    expect(upload.status).toBe(201);
    const attachmentId = upload.body.attachment.id as string;

    const first = await call('POST', '/api/knowledge/from-attachment', { attachmentId });
    expect(first.status).toBe(201);
    expect(first.cacheControl).toBe('no-store');
    expect(first.body.created).toBe(true);
    expect(first.body.document).toMatchObject({
      sourceType: 'file',
      sourceRef: `attachment:${attachmentId}`,
      title: '上传笔记.txt',
      source: 'upload',
    });
    const listed = await call('GET', '/api/knowledge?query=httpattachunique');
    expect(listed.body.documents.map((d: any) => d.id)).toEqual([first.body.document.id]);

    const second = await call('POST', '/api/knowledge/from-attachment', { attachmentId });
    expect(second.status).toBe(200);
    expect(second.body.created).toBe(false);
    expect(second.body.document.id).toBe(first.body.document.id);

    const image = await call('POST', '/api/sessions/sess-http/attachments', { dataUrl: PNG_DATA_URL, name: 'x.png' });
    expect(image.status).toBe(201);
    const rejected = await call('POST', '/api/knowledge/from-attachment', { attachmentId: image.body.attachment.id });
    expect(rejected.status).toBe(400);
    expect(String(rejected.body.error)).toContain('仅文本附件可沉淀为知识');

    expect((await call('POST', '/api/knowledge/from-attachment', {})).status).toBe(400);
    expect((await call('POST', '/api/knowledge/from-attachment', { attachmentId: 'missing-att' })).status).toBe(404);
  });
});
