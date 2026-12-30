/**
 * 控制台对话多模态：图片附件的落盘/元数据/上下文展开、四协议编码、语音配置与转写服务。
 */
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { WebStore } from '../store';
import { McpManager } from '../mcp';
import { WebRunner } from '../runner';
import { createWebApp } from '../app';
import { WebContextService, estimateContentTokens, expandStoredMessages } from '../context';
import { SpeechService } from '../speech';
import {
  anthropicUserBlocks,
  contentTextOnly,
  geminiContentParts,
  ollamaImages,
  openAIContent,
} from '../../core/llm/LLMService';
import { ConversationContentPart } from '../../types';
import { BadRequestError, UiMessage } from '../types';

jest.setTimeout(30000);

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4, 5, 6, 7, 8]);

describe('LLM 四协议多模态编码', () => {
  const dataUrl = `data:image/png;base64,${PNG.toString('base64')}`;
  const parts: ConversationContentPart[] = [
    { type: 'text', text: '看看这张截图' },
    { type: 'image_url', image_url: { url: dataUrl } },
  ];

  test('OpenAI 兼容：user 编码为 content parts，assistant 只保留文本', () => {
    expect(openAIContent(parts, 'user')).toEqual([
      { type: 'text', text: '看看这张截图' },
      { type: 'image_url', image_url: { url: dataUrl, detail: 'auto' } },
    ]);
    expect(openAIContent(parts, 'assistant')).toBe('看看这张截图');
    expect(openAIContent('纯文本', 'user')).toBe('纯文本');
  });

  test('Anthropic：data URL 转为 base64 image block，远程 URL 用 url source', () => {
    expect(anthropicUserBlocks(parts)).toEqual([
      { type: 'text', text: '看看这张截图' },
      {
        type: 'image',
        source: { type: 'base64', media_type: 'image/png', data: PNG.toString('base64') },
      },
    ]);
    const remote = anthropicUserBlocks([
      { type: 'image_url', image_url: { url: 'https://example.com/a.jpg' } },
    ]);
    expect(remote).toEqual([
      { type: 'image', source: { type: 'url', url: 'https://example.com/a.jpg' } },
    ]);
  });

  test('Gemini：inlineData 使用 mimeType + data', () => {
    expect(geminiContentParts(parts)).toEqual([
      { text: '看看这张截图' },
      { inlineData: { mimeType: 'image/png', data: PNG.toString('base64') } },
    ]);
  });

  test('Ollama：同级 images 为裸 base64，content 不含 data URL', () => {
    expect(ollamaImages(parts)).toEqual([PNG.toString('base64')]);
    expect(contentTextOnly(parts)).toBe('看看这张截图');
    expect(contentTextOnly(parts)).not.toContain('base64');
  });

  test('非法 data URL 被安全忽略，不会把原文当图片发送', () => {
    const bad: ConversationContentPart[] = [
      { type: 'image_url', image_url: { url: 'data:image/png;base64,***bad***' } },
    ];
    expect(openAIContent(bad, 'user')).toBe('');
    expect(anthropicUserBlocks(bad)).toEqual([]);
    expect(geminiContentParts(bad)).toEqual([]);
    expect(ollamaImages(bad)).toEqual([]);
  });
});

describe('控制台图片附件与语音 HTTP API', () => {
  let tmp: string;
  let dataDir: string;
  let store: WebStore;
  let mcp: McpManager;
  let runner: WebRunner;
  let server: http.Server;
  let base: string;
  let workspaceId: string;
  let agentId: string;
  let sessionA: string;
  let sessionB: string;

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

  async function upload(sessionId: string, dataUrl: string, name = 'shot.png') {
    return api('POST', `/sessions/${sessionId}/attachments`, { dataUrl, name });
  }

  beforeAll(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'starup-multimodal-'));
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
    // Agent 管理已删除：长期 Agent 写接口返回 404；新会话固定由内置总控承担
    expect((await api('POST', '/agents', { name: '多模态测试助手' })).status).toBe(404);
    agentId = 'builtin-assistant';
    const a = await api('POST', '/sessions', { workspaceId, agentId, title: '图片会话 A', isolation: false });
    const b = await api('POST', '/sessions', { workspaceId, agentId, title: '图片会话 B', isolation: false });
    expect(a.status).toBe(201);
    expect(b.status).toBe(201);
    expect(a.data.session.agentId).toBe('builtin-assistant');
    expect(b.data.session.agentName).toBe('总控助手');
    sessionA = a.data.session.id;
    sessionB = b.data.session.id;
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

  test('上传图片只保存元数据与磁盘文件，GET 返回原始二进制；SVG/伪造 base64 被拒绝', async () => {
    const up = await upload(sessionA, `data:image/png;base64,${PNG.toString('base64')}`, '../../截图.png');
    expect(up.status).toBe(201);
    expect(up.data.attachment).toMatchObject({ kind: 'image', mime: 'image/png', size: PNG.length, name: '截图.png' });
    expect(up.data.attachment.id).toBeTruthy();
    expect(JSON.stringify(up.data)).not.toContain(PNG.toString('base64'));

    const binary = await fetch(`${base}/chat/attachments/${up.data.attachment.id}`);
    expect(binary.status).toBe(200);
    expect(binary.headers.get('content-type')).toBe('image/png');
    expect(binary.headers.get('x-content-type-options')).toBe('nosniff');
    expect(Buffer.from(await binary.arrayBuffer()).equals(PNG)).toBe(true);

    // 数据库消息表没有图片 base64 字段；未绑定附件可被同一会话消息绑定，且不可重复使用。
    const stored = store.addMessage(sessionA, {
      role: 'user',
      content: '帮我看看',
      attachmentIds: [up.data.attachment.id],
    });
    expect(stored.attachments?.length).toBe(1);
    expect(JSON.stringify(stored)).not.toContain(PNG.toString('base64'));
    expect(() =>
      store.addMessage(sessionA, { role: 'user', content: '重复', attachmentIds: [up.data.attachment.id] })
    ).toThrow(/不可用或已绑定其它消息/);

    const svg = await upload(
      sessionA,
      `data:image/svg+xml;base64,${Buffer.from('<svg onload="alert(1)"/>').toString('base64')}`,
      'x.svg'
    );
    expect(svg.status).toBe(400);
    const bad = await upload(sessionA, 'data:image/png;base64,@@@', 'bad.png');
    expect(bad.status).toBe(400);
    const missing = await upload('no-such-session', `data:image/png;base64,${PNG.toString('base64')}`);
    expect(missing.status).toBe(404);
    const noBinary = await fetch(`${base}/chat/attachments/no-such-id`);
    expect(noBinary.status).toBe(404);
  });

  test('上下文展开：仅调用模型前才读取 data URL，图片以协议无关块交给编码器', async () => {
    const dataUrl = `data:image/png;base64,${PNG.toString('base64')}`;
    const up = await upload(sessionB, dataUrl, 'context.png');
    expect(up.status).toBe(201);
    const msg = store.addMessage(sessionB, {
      role: 'user',
      content: '',
      attachmentIds: [up.data.attachment.id],
    });
    const svc = new WebContextService(store, 'cm', (att) => runner.mediaService.dataUrlForAttachment(att.id));
    const built = svc.build(sessionB);
    const last = built.messages[built.messages.length - 1];
    expect(Array.isArray(last.content)).toBe(true);
    const parts = last.content as ConversationContentPart[];
    // ACP 主动上下文压缩会为每条消息前置稳定引用标签，原多模态内容保持其后。
    expect(parts[0]).toMatchObject({ type: 'text', text: expect.stringMatching(/^<acp tokens="\d+" type="user">m\d+<\/acp>$/) });
    expect(parts[1]).toEqual({
      type: 'image_url',
      image_url: { url: dataUrl },
    });
    const userMsg: UiMessage = store.listMessages(sessionB).find((m) => m.id === msg.id)!;
    expect(userMsg.content).toBe('');
    expect(userMsg.attachments?.[0].id).toBe(up.data.attachment.id);
    expect(estimateContentTokens(last.content)).toBe(estimateContentTokens([parts[0]]) + 800);

    // 附件不可用时不泄漏 base64，仅给文字占位；保存的消息仍保留文本。
    const fallback = expandStoredMessages([userMsg], () => null);
    expect(fallback[0].content).toEqual([
      { type: 'text', text: '（用户发送了图片，但附件文件当前不可用）' },
    ]);
  });

  test('同一条消息附带多张图片时保持 attachmentIds 的发送顺序', async () => {
    const dataUrl = `data:image/png;base64,${PNG.toString('base64')}`;
    const first = await upload(sessionA, dataUrl, 'first.png');
    const second = await upload(sessionA, dataUrl, 'second.png');
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    const msg = store.addMessage(sessionA, {
      role: 'user',
      content: '按顺序对比',
      attachmentIds: [second.data.attachment.id, first.data.attachment.id],
    });
    const expected = [second.data.attachment.id, first.data.attachment.id];
    expect(msg.attachments?.map((a) => a.id)).toEqual(expected);
    expect(store.getMessage(msg.id)?.attachments?.map((a) => a.id)).toEqual(expected);
    expect(store.listMessages(sessionA).find((m) => m.id === msg.id)?.attachments?.map((a) => a.id)).toEqual(expected);
  });

  test('OpenCode Go 的 deepseek-v4.1-flash 只带 tools/reasoning 功能标签时仍按多模态放行', async () => {
    const dataUrl = `data:image/png;base64,${PNG.toString('base64')}`;
    const prov = await api('POST', '/providers', {
      name: 'OpenCode Go 多模态',
      provider: 'opencode-go',
      apiKey: 'sk-test-key',
      defaultModel: 'deepseek-v4.1-flash',
      models: [{ id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash 1214', capabilities: ['tools', 'reasoning'] }],
      baseUrl: 'http://127.0.0.1:9/v1',
    });
    expect(prov.status).toBe(201);
    const sess = await api('POST', '/sessions', { workspaceId, agentId, title: '多模态放行 A', isolation: false });
    expect(sess.status).toBe(201);
    const sid = sess.data.session.id;
    const up = await upload(sid, dataUrl, 'vision.png');
    expect(up.status).toBe(201);
    const send = await api('POST', `/sessions/${sid}/messages`, {
      content: '看看这张图',
      attachmentIds: [up.data.attachment.id],
    });
    expect(send.status).toBe(202);
    await api('POST', `/sessions/${sid}/stop`, {});
    const removed = await api('DELETE', `/providers/${prov.data.provider.id}`);
    expect(removed.status).toBe(200);
  });

  test('用户手动标记支持图片时，覆盖厂商 text-only 声明并放行', async () => {
    const dataUrl = `data:image/png;base64,${PNG.toString('base64')}`;
    const prov = await api('POST', '/providers', {
      name: '手动支持图片',
      provider: 'openai',
      apiKey: 'sk-test-key',
      defaultModel: 'manual-vision-model',
      models: [{ id: 'manual-vision-model', name: '用户确认支持图片', capabilities: ['text-only'], visionOverride: true }],
      baseUrl: 'http://127.0.0.1:9/v1',
    });
    expect(prov.status).toBe(201);
    expect(prov.data.provider.models[0].visionOverride).toBe(true);
    const sess = await api('POST', '/sessions', { workspaceId, agentId, title: '多模态手动覆盖 A', isolation: false });
    expect(sess.status).toBe(201);
    const sid = sess.data.session.id;
    const up = await upload(sid, dataUrl, 'manual-yes.png');
    expect(up.status).toBe(201);
    const send = await api('POST', `/sessions/${sid}/messages`, {
      content: '看看这张图',
      attachmentIds: [up.data.attachment.id],
    });
    expect(send.status).toBe(202);
    await api('POST', `/sessions/${sid}/stop`, {});
    const removed = await api('DELETE', `/providers/${prov.data.provider.id}`);
    expect(removed.status).toBe(200);
  });

  test('用户手动标记不支持图片时，即使能力标签含 vision 也拦截', async () => {
    const dataUrl = `data:image/png;base64,${PNG.toString('base64')}`;
    const prov = await api('POST', '/providers', {
      name: '手动不支持图片',
      provider: 'openai',
      apiKey: 'sk-test-key',
      defaultModel: 'manual-no-vision-model',
      models: [{ id: 'manual-no-vision-model', name: '用户确认不支持图片', capabilities: ['vision'], visionOverride: false }],
      baseUrl: 'http://127.0.0.1:9/v1',
    });
    expect(prov.status).toBe(201);
    expect(prov.data.provider.models[0].visionOverride).toBe(false);
    const sess = await api('POST', '/sessions', { workspaceId, agentId, title: '多模态手动覆盖 B', isolation: false });
    expect(sess.status).toBe(201);
    const sid = sess.data.session.id;
    const up = await upload(sid, dataUrl, 'manual-no.png');
    expect(up.status).toBe(201);
    const send = await api('POST', `/sessions/${sid}/messages`, {
      content: '看看这张图',
      attachmentIds: [up.data.attachment.id],
    });
    expect(send.status).toBe(400);
    expect(String(send.data.error)).toContain('手动标记为不支持图片');
    expect(store.getAttachmentRecord(up.data.attachment.id)?.messageId).toBeNull();
    const removed = await api('DELETE', `/providers/${prov.data.provider.id}`);
    expect(removed.status).toBe(200);
  });

  test('同步后的 text-only 标签不覆盖内置目录已知的多模态模型（OpenCode Go deepseek-v4.1-flash）', async () => {
    const dataUrl = `data:image/png;base64,${PNG.toString('base64')}`;
    const prov = await api('POST', '/providers', {
      name: 'OpenCode Go 同步标签',
      provider: 'opencode-go',
      apiKey: 'sk-test-key',
      defaultModel: 'deepseek-v4.1-flash',
      models: [{ id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash 1214', capabilities: ['tools', 'reasoning', 'text-only'] }],
      baseUrl: 'http://127.0.0.1:9/v1',
    });
    expect(prov.status).toBe(201);
    const sess = await api('POST', '/sessions', { workspaceId, agentId, title: '多模态放行 C', isolation: false });
    expect(sess.status).toBe(201);
    const sid = sess.data.session.id;
    const up = await upload(sid, dataUrl, 'catalog-image.png');
    expect(up.status).toBe(201);
    const send = await api('POST', `/sessions/${sid}/messages`, {
      content: '看看这张图',
      attachmentIds: [up.data.attachment.id],
    });
    expect(send.status).toBe(202);
    await api('POST', `/sessions/${sid}/stop`, {});
    const removed = await api('DELETE', `/providers/${prov.data.provider.id}`);
    expect(removed.status).toBe(200);
  });

  test('能力标签只有功能项、目录也未收录的模型按未知放行（不误报纯文本）', async () => {
    const dataUrl = `data:image/png;base64,${PNG.toString('base64')}`;
    const prov = await api('POST', '/providers', {
      name: '未知能力模型',
      provider: 'openai',
      apiKey: 'sk-test-key',
      defaultModel: 'mystery-model',
      models: [{ id: 'mystery-model', name: '未收录模型', capabilities: ['tools', 'reasoning'] }],
      baseUrl: 'http://127.0.0.1:9/v1',
    });
    expect(prov.status).toBe(201);
    const sess = await api('POST', '/sessions', { workspaceId, agentId, title: '多模态放行 B', isolation: false });
    expect(sess.status).toBe(201);
    const sid = sess.data.session.id;
    const up = await upload(sid, dataUrl, 'unknown.png');
    expect(up.status).toBe(201);
    const send = await api('POST', `/sessions/${sid}/messages`, {
      content: '看看这张图',
      attachmentIds: [up.data.attachment.id],
    });
    expect(send.status).toBe(202);
    await api('POST', `/sessions/${sid}/stop`, {});
    const removed = await api('DELETE', `/providers/${prov.data.provider.id}`);
    expect(removed.status).toBe(200);
  });

  test('模型能力三态：明确不支持 vision 时拦截图片消息，不消耗运行也不丢失附件', async () => {
    const prov = await api('POST', '/providers', {
      name: '纯文本模型',
      provider: 'openai',
      apiKey: 'sk-test-key',
      defaultModel: 'text-only-model',
      models: [{ id: 'text-only-model', name: '纯文本', capabilities: ['text'] }],
      baseUrl: 'http://127.0.0.1:9/v1',
    });
    expect(prov.status).toBe(201);
    const up = await upload(sessionA, `data:image/png;base64,${PNG.toString('base64')}`, 'unsupported.png');
    expect(up.status).toBe(201);
    const send = await api('POST', `/sessions/${sessionA}/messages`, {
      content: '',
      attachmentIds: [up.data.attachment.id],
    });
    expect(send.status).toBe(400);
    expect(String(send.data.error)).toContain('未标记图片理解能力');
    // 被拒绝后附件仍未绑定，可切换模型后继续使用。
    expect(store.getAttachmentRecord(up.data.attachment.id)?.messageId).toBeNull();
  });

  test('语音配置：无 Key 可保存、密钥脱敏、browser 模式转写给出引导', async () => {
    const initial = await api('GET', '/speech/config');
    expect(initial.status).toBe(200);
    expect(initial.data.config).toMatchObject({ provider: 'browser', language: 'zh-CN', configured: true });

    const saved = await api('PUT', '/speech/config', {
      provider: 'openai-compatible',
      baseUrl: 'https://api.example.com/v1/',
      model: 'whisper-1',
      language: 'zh-CN',
      apiKey: 'sk-speech-secret-987654',
    });
    expect(saved.status).toBe(200);
    expect(saved.data.config.hasApiKey).toBe(true);
    expect(saved.data.config.apiKeyMasked).toBe('••••7654');
    expect(JSON.stringify(saved.data)).not.toContain('sk-speech-secret-987654');
    expect(saved.data.config.baseUrl).toBe('https://api.example.com/v1');

    const browser = await api('PUT', '/speech/config', { provider: 'browser' });
    expect(browser.status).toBe(200);
    const transcribe = await api('POST', '/speech/transcribe', {
      audioBase64: Buffer.from('audio').toString('base64'),
      mimeType: 'audio/webm',
    });
    expect(transcribe.status).toBe(400);
    expect(String(transcribe.data.error)).toContain('浏览器听写');
    const invalid = await api('PUT', '/speech/config', { provider: 'other' });
    expect(invalid.status).toBe(400);
  });

  test('SpeechService 服务端转写：multipart 调 OpenAI 兼容端点并映射错误', async () => {
    const svc = new SpeechService(store, (async (url: any, init: any) => {
      expect(String(url)).toBe('https://stt.example.com/v1/audio/transcriptions');
      expect(init.method).toBe('POST');
      expect(init.headers.Authorization).toBe('Bearer sk-stt-key');
      expect(init.body instanceof FormData).toBe(true);
      return new Response(JSON.stringify({ text: '你好，世界', model: 'whisper-1' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as any);
    svc.updateConfig({
      provider: 'openai-compatible',
      baseUrl: 'https://stt.example.com/v1',
      model: 'whisper-1',
      apiKey: 'sk-stt-key',
      language: 'zh-CN',
    });
    const ok = await svc.transcribe({ audioBase64: Buffer.from('webm-bytes').toString('base64'), mimeType: 'audio/webm;codecs=opus' });
    expect(ok).toMatchObject({ ok: true, text: '你好，世界', provider: 'openai-compatible' });

    const deny = new SpeechService(store, (async () =>
      new Response(JSON.stringify({ error: { message: 'invalid key' } }), { status: 401 })) as any);
    await expect(
      deny.transcribe({ audioBase64: Buffer.from('webm').toString('base64'), mimeType: 'audio/webm' })
    ).rejects.toThrow(/鉴权失败/);
    await expect(
      svc.transcribe({ audioBase64: Buffer.from('wav').toString('base64'), mimeType: 'video/mp4' })
    ).rejects.toThrow(BadRequestError);
  });
});
