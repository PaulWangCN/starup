/**
 * 输入框粘贴长文本 → 文本文件附件（后端）：
 * 上传/读回、参数校验、附件数量上限、纯文本模型发送与重试、上下文展开（含截断与缺失占位）。
 */
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { WebStore } from '../store';
import { McpManager } from '../mcp';
import { WebRunner } from '../runner';
import { createWebApp } from '../app';
import { WebContextService, expandStoredMessages } from '../context';
import { ConversationContentPart } from '../../types';
import {
  MAX_ATTACHMENTS_PER_MESSAGE,
  MAX_TEXT_ATTACHMENT_BYTES,
  MAX_TEXT_ATTACHMENT_INJECT_CHARS,
  formatTextAttachmentBlock,
  missingTextAttachmentBlock,
} from '../../shared/pastedText';

jest.setTimeout(30000);

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4, 5, 6, 7, 8]);

describe('文本文件附件：HTTP API 与上下文展开', () => {
  let tmp: string;
  let dataDir: string;
  let store: WebStore;
  let mcp: McpManager;
  let runner: WebRunner;
  let server: http.Server;
  let base: string;
  let workspaceId: string;
  const agentId = 'builtin-assistant';
  let sessionA: string;
  let sessionB: string;
  let sessionC: string;

  async function api(method: string, p: string, body?: any): Promise<{ status: number; data: any }> {
    const res = await fetch(`${base}${p}`, {
      method,
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let data: any = text;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      /* raw text/binary */
    }
    return { status: res.status, data };
  }

  async function uploadText(sessionId: string, text: unknown, name?: unknown, extra: Record<string, unknown> = {}) {
    const body: Record<string, unknown> = { kind: 'text', text, ...extra };
    if (name !== undefined) body.name = name;
    return api('POST', `/sessions/${sessionId}/attachments`, body);
  }

  async function uploadImage(sessionId: string, name = 'shot.png') {
    return api('POST', `/sessions/${sessionId}/attachments`, {
      dataUrl: `data:image/png;base64,${PNG.toString('base64')}`,
      name,
    });
  }

  async function newSession(title: string): Promise<string> {
    const res = await api('POST', '/sessions', { workspaceId, agentId, title, isolation: false });
    expect(res.status).toBe(201);
    return res.data.session.id;
  }

  const resolveText = (a: { id: string }) => runner.mediaService.textForAttachment(a.id);
  const resolveImage = (a: { id: string }) => runner.mediaService.dataUrlForAttachment(a.id);

  beforeAll(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'starup-text-attachment-'));
    dataDir = path.join(tmp, 'data');
    const workspaceDir = path.join(tmp, 'workspace');
    fs.mkdirSync(workspaceDir, { recursive: true });
    process.env.STARUP_DEFAULT_WORKSPACE_ROOT = workspaceDir;
    store = new WebStore(dataDir);
    mcp = new McpManager(store, () => undefined);
    runner = new WebRunner(store, mcp, () => undefined);
    const ctx = createWebApp(store, mcp, runner, { apiOnly: true });
    server = http.createServer(ctx.app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    base = `http://127.0.0.1:${(server.address() as any).port}/api`;
    const ws = await api('GET', '/workspaces');
    workspaceId = (ws.data.workspaces.find((w: any) => w.isDefault) || ws.data.workspaces[0]).id;
    sessionA = await newSession('文本附件 A');
    sessionB = await newSession('文本附件 B');
    sessionC = await newSession('文本附件 C');
  });

  afterAll(async () => {
    try {
      await mcp.shutdown();
    } catch {
      /* ignore */
    }
    try {
      await runner.shutdown();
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
    try {
      store.close();
    } catch {
      /* ignore */
    }
    delete process.env.STARUP_DEFAULT_WORKSPACE_ROOT;
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  test('上传文本附件：kind/mime/size/name 正确，GET 以 text/plain 读回原文', async () => {
    const content = '第一行\n第二行：粘贴的长文本内容';
    const up = await uploadText(sessionA, content, '笔记');
    expect(up.status).toBe(201);
    expect(up.data.attachment).toMatchObject({
      kind: 'text',
      mime: 'text/plain',
      name: '笔记.txt',
      size: Buffer.byteLength(content, 'utf8'),
    });
    expect(up.data.attachment.id).toBeTruthy();
    expect(JSON.stringify(up.data)).not.toContain('第一行');
    const id = up.data.attachment.id;
    expect(store.getAttachmentRecord(id)?.kind).toBe('text');
    expect(runner.mediaService.kindForAttachment(id)).toBe('text');
    expect(runner.mediaService.textForAttachment(id)).toBe(content);

    const res = await fetch(`${base}/chat/attachments/${id}`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('cache-control')).toContain('private');
    expect(res.headers.get('content-disposition')).toBe(
      `inline; filename*=UTF-8''${encodeURIComponent('笔记.txt')}`
    );
    expect(await res.text()).toBe(content);

    // 不带 kind、只带 text 字符串也走文本附件（前端新契约）；图片旧契约 { dataUrl, name } 保持不变。
    const byShape = await api('POST', `/sessions/${sessionA}/attachments`, { text: '无 kind 字段的内容', name: 'alt.txt' });
    expect(byShape.status).toBe(201);
    expect(byShape.data.attachment).toMatchObject({ kind: 'text', mime: 'text/plain', name: 'alt.txt' });

    const img = await uploadImage(sessionA, 'shot.png');
    expect(img.status).toBe(201);
    expect(img.data.attachment).toMatchObject({ kind: 'image', mime: 'image/png', size: PNG.length });
    expect(runner.mediaService.kindForAttachment(img.data.attachment.id)).toBe('image');
    expect(runner.mediaService.textForAttachment(img.data.attachment.id)).toBeNull();
    expect(runner.mediaService.kindForAttachment('no-such-id')).toBeNull();
    const binary = await fetch(`${base}/chat/attachments/${img.data.attachment.id}`);
    expect(binary.status).toBe(200);
    expect(binary.headers.get('content-type')).toBe('image/png');
    expect(binary.headers.get('content-disposition')).toBeNull();
    expect(Buffer.from(await binary.arrayBuffer()).equals(PNG)).toBe(true);
  });

  test('文件名：缺省/空白回退，路径与控制字符清理，无扩展名补 .txt，已有扩展名保留，响应头防注入', async () => {
    const noName = await uploadText(sessionA, '内容 A');
    expect(noName.status).toBe(201);
    expect(noName.data.attachment.name).toBe('粘贴文本.txt');

    const blankName = await uploadText(sessionA, '内容 B', '   ');
    expect(blankName.status).toBe(201);
    expect(blankName.data.attachment.name).toBe('粘贴文本.txt');

    const sanitized = await uploadText(sessionA, '内容 C', '../../秘密 笔记.md');
    expect(sanitized.status).toBe(201);
    expect(sanitized.data.attachment.name).toBe('秘密 笔记.md');

    const ext = await uploadText(sessionA, '内容 D', 'noext');
    expect(ext.status).toBe(201);
    expect(ext.data.attachment.name).toBe('noext.txt');

    const txt = await uploadText(sessionA, '内容 E', '记录.TXT');
    expect(txt.status).toBe(201);
    expect(txt.data.attachment.name).toBe('记录.TXT');

    // 文件名里的引号与控制字符：存储名去掉控制字符，Content-Disposition 里引号替换为下划线后再编码。
    const tricky = await uploadText(sessionA, '内容 F', 'a"b\r\nc.txt');
    expect(tricky.status).toBe(201);
    expect(tricky.data.attachment.name).toBe('a"bc.txt');
    const res = await fetch(`${base}/chat/attachments/${tricky.data.attachment.id}`);
    expect(res.status).toBe(200);
    const disposition = res.headers.get('content-disposition') || '';
    expect(disposition).not.toContain('"');
    expect(disposition).not.toContain('\n');
    expect(disposition).toBe(`inline; filename*=UTF-8''${encodeURIComponent('a_bc.txt')}`);
  });

  test('非法输入被拒：空文本 / 纯空白 / 非字符串 / NUL / 超 256KB / 会话不存在', async () => {
    expect((await uploadText(sessionA, '')).status).toBe(400);
    expect((await uploadText(sessionA, '  \n\t  ')).status).toBe(400);
    const nonString = await uploadText(sessionA, 123);
    expect(nonString.status).toBe(400);
    expect(String(nonString.data.error)).toContain('text');
    const missing = await api('POST', `/sessions/${sessionA}/attachments`, { kind: 'text' });
    expect(missing.status).toBe(400);
    const nul = await uploadText(sessionA, 'a\u0000b');
    expect(nul.status).toBe(400);

    const over = await uploadText(sessionA, 'a'.repeat(MAX_TEXT_ATTACHMENT_BYTES + 1));
    expect(over.status).toBe(400);
    expect(String(over.data.error)).toContain('256KB');

    // 按 UTF-8 字节而非字符数判定：8.7 万中文字符（26 万+ 字节）即超限。
    const multiByte = '中'.repeat(Math.floor(MAX_TEXT_ATTACHMENT_BYTES / 3) + 1);
    expect(multiByte.length).toBeLessThan(MAX_TEXT_ATTACHMENT_BYTES);
    expect((await uploadText(sessionA, multiByte)).status).toBe(400);

    const noSession = await uploadText('no-such-session', 'hello');
    expect(noSession.status).toBe(404);
  });

  test('恰好 256KB（UTF-8 字节）的文本可以保存', async () => {
    const text = 'a'.repeat(MAX_TEXT_ATTACHMENT_BYTES);
    const up = await uploadText(sessionA, text);
    expect(up.status).toBe(201);
    expect(up.data.attachment.size).toBe(MAX_TEXT_ATTACHMENT_BYTES);
    expect(runner.mediaService.textForAttachment(up.data.attachment.id)).toBe(text);
  });

  test('expandStoredMessages：仅文本附件消息 content 为字符串，并注入带文件名的文本块', async () => {
    const up = await uploadText(sessionB, 'alpha\nbeta', 'notes.txt');
    expect(up.status).toBe(201);
    const msg = store.addMessage(sessionB, { role: 'user', content: '', attachmentIds: [up.data.attachment.id] });
    expect(msg.attachments?.[0]).toMatchObject({ kind: 'text', name: 'notes.txt' });
    const userMsg = store.listMessages(sessionB).find((m) => m.id === msg.id)!;
    const expanded = expandStoredMessages([userMsg], undefined, resolveText);
    expect(expanded).toHaveLength(1);
    expect(typeof expanded[0].content).toBe('string');
    expect(expanded[0].content).toBe(formatTextAttachmentBlock('notes.txt', 'alpha\nbeta'));
    expect(expanded[0].content).toContain('[文本附件：notes.txt]');

    // 有正文：文本附件块在前，正文在后，中间空行分隔。
    const withBody = await uploadText(sessionB, 'only-content', 'body.txt');
    const msgWithBody = store.addMessage(sessionB, {
      role: 'user',
      content: '请帮我总结',
      attachmentIds: [withBody.data.attachment.id],
    });
    const expandedBody = expandStoredMessages([store.getMessage(msgWithBody.id)!], undefined, resolveText);
    expect(expandedBody[0].content).toBe(
      `${formatTextAttachmentBlock('body.txt', 'only-content')}\n\n请帮我总结`
    );
  });

  test('expandStoredMessages：多个文本附件按附件顺序拼接，块间空行分隔', async () => {
    const first = await uploadText(sessionB, 'first content', 'first.txt');
    const second = await uploadText(sessionB, 'second content', 'second.txt');
    const msg = store.addMessage(sessionB, {
      role: 'user',
      content: '',
      attachmentIds: [second.data.attachment.id, first.data.attachment.id],
    });
    const expanded = expandStoredMessages([store.getMessage(msg.id)!], undefined, resolveText);
    expect(expanded[0].content).toBe(
      [
        formatTextAttachmentBlock('second.txt', 'second content'),
        formatTextAttachmentBlock('first.txt', 'first content'),
      ].join('\n\n')
    );
  });

  test('expandStoredMessages：图片 + 文本附件时先放图片块，再放文本块，最后放正文', async () => {
    const img = await uploadImage(sessionB, 'mix.png');
    const txt = await uploadText(sessionB, 'mixed text', 'mix.txt');
    // 附件顺序故意把文本放前面，展开后仍应图片在前。
    const msg = store.addMessage(sessionB, {
      role: 'user',
      content: '看看附件',
      attachmentIds: [txt.data.attachment.id, img.data.attachment.id],
    });
    const expanded = expandStoredMessages([store.getMessage(msg.id)!], resolveImage, resolveText);
    expect(Array.isArray(expanded[0].content)).toBe(true);
    const parts = expanded[0].content as ConversationContentPart[];
    expect(parts).toEqual([
      { type: 'image_url', image_url: { url: `data:image/png;base64,${PNG.toString('base64')}` } },
      { type: 'text', text: formatTextAttachmentBlock('mix.txt', 'mixed text') },
      { type: 'text', text: '看看附件' },
    ]);

    // 无正文时同样保留图片 + 文本块，不追加空正文块。
    const img2 = await uploadImage(sessionB, 'mix2.png');
    const txt2 = await uploadText(sessionB, 'no body text', 'nobody.txt');
    const msgNoBody = store.addMessage(sessionB, {
      role: 'user',
      content: '',
      attachmentIds: [img2.data.attachment.id, txt2.data.attachment.id],
    });
    const partsNoBody = expandStoredMessages([store.getMessage(msgNoBody.id)!], resolveImage, resolveText)[0]
      .content as ConversationContentPart[];
    expect(partsNoBody).toHaveLength(2);
    expect(partsNoBody[0].type).toBe('image_url');
    expect(partsNoBody[1]).toEqual({ type: 'text', text: formatTextAttachmentBlock('nobody.txt', 'no body text') });
  });

  test('expandStoredMessages：超长文本按 MAX_TEXT_ATTACHMENT_INJECT_CHARS 截断并带提示', async () => {
    const content = 'A'.repeat(MAX_TEXT_ATTACHMENT_INJECT_CHARS) + 'TAIL_MARKER';
    const up = await uploadText(sessionB, content, 'long.txt');
    expect(up.status).toBe(201);
    const msg = store.addMessage(sessionB, { role: 'user', content: '', attachmentIds: [up.data.attachment.id] });
    const expanded = expandStoredMessages([store.getMessage(msg.id)!], undefined, resolveText);
    const text = expanded[0].content as string;
    expect(typeof text).toBe('string');
    expect(text.startsWith('[文本附件：long.txt]\n')).toBe(true);
    expect(text).toContain('A'.repeat(MAX_TEXT_ATTACHMENT_INJECT_CHARS));
    expect(text).not.toContain('TAIL_MARKER');
    expect(text).toContain(`已截断；原文共 ${content.length} 字符`);
    expect(text.endsWith('\n[/文本附件：long.txt]')).toBe(true);
  });

  test('expandStoredMessages：文本附件文件缺失时给占位块（与无解析器一致），旧图片缺失占位保持不变', async () => {
    const up = await uploadText(sessionB, 'temporary content', 'lost.txt');
    expect(up.status).toBe(201);
    const id = up.data.attachment.id;
    const msg = store.addMessage(sessionB, { role: 'user', content: '', attachmentIds: [id] });
    const record = store.getAttachmentRecord(id)!;
    fs.rmSync(path.join(dataDir, 'chat-attachments', record.fileName), { force: true });
    expect(runner.mediaService.textForAttachment(id)).toBeNull();
    const userMsg = store.getMessage(msg.id)!;
    const withResolver = expandStoredMessages([userMsg], undefined, resolveText);
    expect(withResolver[0].content).toBe(missingTextAttachmentBlock('lost.txt'));
    const withoutResolver = expandStoredMessages([userMsg]);
    expect(withoutResolver[0].content).toBe(missingTextAttachmentBlock('lost.txt'));

    // 旧图片附件缺失时的既有占位文案不能变。
    const img = await uploadImage(sessionB, 'missing.png');
    const imageMsg = store.addMessage(sessionB, { role: 'user', content: '', attachmentIds: [img.data.attachment.id] });
    const fallback = expandStoredMessages([store.getMessage(imageMsg.id)!], () => null);
    expect(fallback[0].content).toEqual([{ type: 'text', text: '（用户发送了图片，但附件文件当前不可用）' }]);
    const oldKind = store.getMessage(imageMsg.id)!.attachments![0];
    expect(oldKind.kind).toBe('image');
  });

  test('WebContextService 注入文本解析器：runner.contextService 与显式构造都能展开文本附件', async () => {
    const up = await uploadText(sessionC, '上下文注入的文本', 'ctx.txt');
    expect(up.status).toBe(201);
    store.addMessage(sessionC, { role: 'user', content: '', attachmentIds: [up.data.attachment.id] });
    const viaRunner = runner.contextService.build(sessionC);
    const expectedBlock = `\n${formatTextAttachmentBlock('ctx.txt', '上下文注入的文本')}`;
    expect(viaRunner.messages[viaRunner.messages.length - 1].content).toMatch(
      new RegExp(`^<acp tokens="\\d+" type="user">m\\d+</acp>${expectedBlock.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`)
    );
    const svc = new WebContextService(store, 'cm', resolveImage, resolveText);
    const viaService = svc.build(sessionC);
    expect(viaService.messages[viaService.messages.length - 1].content).toMatch(
      new RegExp(`^<acp tokens="\\d+" type="user">m\\d+</acp>${expectedBlock.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`)
    );
  });

  describe('发送与重试：纯文本模型下的视觉校验与附件上限', () => {
    let providerId: string;

    beforeAll(async () => {
      const prov = await api('POST', '/providers', {
        name: '纯文本模型（文本附件测试）',
        provider: 'openai',
        apiKey: 'sk-test-key',
        defaultModel: 'text-only-model',
        models: [{ id: 'text-only-model', name: '纯文本', capabilities: ['text'] }],
        baseUrl: 'http://127.0.0.1:9/v1',
      });
      expect(prov.status).toBe(201);
      providerId = prov.data.provider.id;
    });

    afterAll(async () => {
      await api('DELETE', `/providers/${providerId}`);
    });

    test('仅文本附件 + 空正文可发送成功，不要求视觉模型；同一模型下图片附件仍被拦截', async () => {
      const sid = await newSession('文本附件发送');
      const up = await uploadText(sid, '日志第 1 行\n日志第 2 行', 'server.log');
      expect(up.status).toBe(201);
      const send = await api('POST', `/sessions/${sid}/messages`, {
        content: '',
        attachmentIds: [up.data.attachment.id],
      });
      expect(send.status).toBe(202);
      expect(send.data.message.content).toBe('');
      expect(send.data.message.attachments).toEqual([
        expect.objectContaining({ id: up.data.attachment.id, kind: 'text', mime: 'text/plain', name: 'server.log' }),
      ]);
      // 数据库回读 kind 仍为 text（attachmentRow 不能把 text 回写成 image）。
      expect(store.getMessage(send.data.message.id)?.attachments?.[0].kind).toBe('text');
      expect(store.listMessages(sid).find((m) => m.id === send.data.message.id)?.attachments?.[0].kind).toBe('text');
      expect(store.getAttachmentRecord(up.data.attachment.id)?.messageId).toBe(send.data.message.id);
      await api('POST', `/sessions/${sid}/stop`, {});

      // 图片附件在纯文本模型上仍被视觉校验拦截，且不绑定附件。
      const sid2 = await newSession('图片校验');
      const img = await uploadImage(sid2, 'unsupported.png');
      expect(img.status).toBe(201);
      const blocked = await api('POST', `/sessions/${sid2}/messages`, {
        content: '',
        attachmentIds: [img.data.attachment.id],
      });
      expect(blocked.status).toBe(400);
      expect(String(blocked.data.error)).toContain('未标记图片理解能力');
      expect(store.getAttachmentRecord(img.data.attachment.id)?.messageId).toBeNull();
    });

    test('单条消息附件上限 6（图片 + 文本共用）；重复/跨会话/已绑定保持原语义', async () => {
      const sid = await newSession('附件上限');
      const texts: string[] = [];
      for (let i = 0; i < MAX_ATTACHMENTS_PER_MESSAGE; i++) {
        const up = await uploadText(sid, `text ${i}`, `t${i}.txt`);
        expect(up.status).toBe(201);
        texts.push(up.data.attachment.id);
      }
      const img = await uploadImage(sid, 'i0.png');
      expect(img.status).toBe(201);

      const tooMany = await api('POST', `/sessions/${sid}/messages`, {
        content: '太多附件',
        attachmentIds: [...texts, img.data.attachment.id],
      });
      expect(tooMany.status).toBe(400);
      expect(String(tooMany.data.error)).toContain(`最多附带 ${MAX_ATTACHMENTS_PER_MESSAGE} 个附件`);

      const dup = await api('POST', `/sessions/${sid}/messages`, {
        content: '重复',
        attachmentIds: [texts[0], texts[0]],
      });
      expect(dup.status).toBe(400);
      expect(String(dup.data.error)).toContain('重复');

      const other = await newSession('附件跨会话');
      const cross = await api('POST', `/sessions/${other}/messages`, {
        content: '跨会话',
        attachmentIds: [texts[0]],
      });
      expect(cross.status).toBe(400);
      expect(String(cross.data.error)).toContain('不属于当前会话');

      // 6 个文本附件（无图片）可以发送——纯文本模型不要求视觉能力。
      const ok = await api('POST', `/sessions/${sid}/messages`, { content: '', attachmentIds: texts });
      expect(ok.status).toBe(202);
      expect(ok.data.message.attachments).toHaveLength(MAX_ATTACHMENTS_PER_MESSAGE);
      await api('POST', `/sessions/${sid}/stop`, {});

      // 已绑定附件不能重复使用（用 store 绑定，避免与运行中会话的冲突校验混淆）。
      const sidBound = await newSession('附件已绑定');
      const bound = await uploadText(sidBound, 'bound content', 'bound.txt');
      store.addMessage(sidBound, { role: 'user', content: '占用', attachmentIds: [bound.data.attachment.id] });
      const reuse = await api('POST', `/sessions/${sidBound}/messages`, {
        content: '再次使用',
        attachmentIds: [bound.data.attachment.id],
      });
      expect(reuse.status).toBe(400);
      expect(String(reuse.data.error)).toContain('已经随其它消息发送');
      expect(String(reuse.data.error)).toContain('不能重复使用');
    });

    test('retryLast：仅文本附件消息不触发视觉校验；含图片附件仍要求视觉模型', async () => {
      const sid = await newSession('重试文本附件');
      const up = await uploadText(sid, 'retry text', 'retry.txt');
      store.addMessage(sid, { role: 'user', content: '', attachmentIds: [up.data.attachment.id] });
      const retry = await api('POST', `/sessions/${sid}/retry`, {});
      expect(retry.status).toBe(202);
      await api('POST', `/sessions/${sid}/stop`, {});

      const sid2 = await newSession('重试图片附件');
      const img = await uploadImage(sid2, 'retry.png');
      store.addMessage(sid2, { role: 'user', content: '', attachmentIds: [img.data.attachment.id] });
      const blocked = await api('POST', `/sessions/${sid2}/retry`, {});
      expect(blocked.status).toBe(400);
      expect(String(blocked.data.error)).toContain('未标记图片理解能力');
    });
  });
});
