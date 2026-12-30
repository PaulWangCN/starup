/**
 * 厂商模型目录实时发现：
 * - DeepSeek 预设不再是 V3/R1 旧模型，而是当前参考列表（并明确标注预设非实时）；
 * - /models 返回的模型 ID、上下文、最大输出、能力与价格被归一化，非对话模型被过滤；
 * - 未保存配置也能用填写的 Key 或同目标已存 Key 实时拉取；
 * - 刷新已保存配置时远程目录权威，移除已下线预设、保留手动模型并回退默认模型。
 */
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { WebStore } from '../store';
import { McpManager } from '../mcp';
import { WebRunner } from '../runner';
import { createWebApp } from '../app';
import {
  createProvider,
  discoverProviderModels,
  fetchRemoteModels,
  refreshProviderModels,
  remoteCapabilities,
} from '../providers';
import { getPreset } from '../providerCatalog';

jest.setTimeout(30000);

const VENDOR_MODELS = [
  {
    id: 'deepseek-v4.1-flash',
    object: 'model',
    display_name: 'DeepSeek V4.1 Flash 1214',
    context_window: 1_048_576,
    max_output_tokens: 393_216,
    supports_tools: true,
    supports_reasoning: true,
    effort: { supported: true },
    pricing: { input_per_million: 0.14, output_per_million: 0.28 },
  },
  {
    id: 'deepseek-v4-pro',
    object: 'model',
    display_name: 'DeepSeek V4 Pro 0813',
    context_window: 1_048_576,
    max_output_tokens: 393_216,
    pricing: { input_per_million: 0.55, output_per_million: 2.19 },
  },
  // 非对话模型与重复条目应被忽略
  { id: 'deepseek-embedding-v2', object: 'model' },
  { id: 'deepseek-tts-1', object: 'model' },
  { id: 'deepseek-v4.1-flash', object: 'model', display_name: '重复条目' },
];

let tmpBase = '';
let dataDir = '';
let store: WebStore;
let mcp: McpManager;
let runner: WebRunner;
let server: http.Server;
let ctx: ReturnType<typeof createWebApp>;
let base = '';
let mockServer: http.Server;
let mockBase = '';
let mockPort = 0;
const seenAuth: Array<string | undefined> = [];

async function api(method: string, urlPath: string, body?: any): Promise<{ status: number; data: any }> {
  const res = await fetch(base + urlPath, {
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

beforeAll(async () => {
  mockServer = http.createServer((req, res) => {
    if (req.url === '/v1/models') {
      seenAuth.push(req.headers.authorization);
      if (req.headers.authorization === 'Bearer sk-revoked') {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Authentication Fails' } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ object: 'list', data: VENDOR_MODELS }));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'not found' }));
  });
  await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', () => resolve()));
  mockPort = (mockServer.address() as any).port;
  mockBase = `http://127.0.0.1:${mockPort}/v1`;

  const tmpRoot = process.env.STARUP_TEST_TMP || os.tmpdir();
  fs.mkdirSync(tmpRoot, { recursive: true });
  tmpBase = fs.mkdtempSync(path.join(tmpRoot, 'starup-models-'));
  dataDir = path.join(tmpBase, 'data');
  store = new WebStore(dataDir);
  const noop = () => undefined;
  mcp = new McpManager(store, noop);
  runner = new WebRunner(store, mcp, noop);
  ctx = createWebApp(store, mcp, runner, { apiOnly: true });
  server = http.createServer(ctx.app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  base = `http://127.0.0.1:${(server.address() as any).port}/api`;
});

afterAll(async () => {
  try {
    ctx?.closeSse();
  } catch {
    /* ignore */
  }
  try {
    await runner?.shutdown();
  } catch {
    /* ignore */
  }
  try {
    await mcp?.shutdown();
  } catch {
    /* ignore */
  }
  await new Promise<void>((resolve) => {
    try {
      server?.close(() => resolve());
      (server as any)?.closeAllConnections?.();
    } catch {
      resolve();
    }
  });
  await new Promise<void>((resolve) => {
    try {
      mockServer?.close(() => resolve());
      (mockServer as any)?.closeAllConnections?.();
    } catch {
      resolve();
    }
  });
  try {
    store?.close();
  } catch {
    /* ignore */
  }
  try {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
});

describe('DeepSeek 预设与模型目录发现', () => {
  test('DeepSeek 预设使用当前模型，不再把 V3/R1 旧模型当作默认可用列表', () => {
    const preset = getPreset('deepseek');
    expect(preset).toBeTruthy();
    const ids = preset!.models.map((m) => m.id);
    expect(ids).toEqual(['deepseek-flash', 'deepseek-v4-pro']);
    expect(ids).not.toContain('deepseek-chat');
    expect(ids).not.toContain('deepseek-reasoner');
    expect(preset!.models[0].name).toContain('V4.1');
    expect(preset!.models[0].contextWindow).toBe(1_048_576);
    expect(preset!.models[0].maxOutputTokens).toBe(393_216);
    expect(preset!.notes).toContain('/models');
  });

  test('创建配置时未显式提供模型会带出预设参考模型并标记 source=preset', () => {
    const created = createProvider(store, {
      name: 'DeepSeek 预设兜底',
      provider: 'deepseek',
      baseUrl: mockBase,
      apiKey: 'sk-test',
    });
    expect(created.modelsSource).toBe('preset');
    expect(created.modelsFetchedAt).toBeNull();
    expect(created.models.map((m) => m.id)).toEqual(['deepseek-flash', 'deepseek-v4-pro']);
    expect(created.models.every((m) => m.source === 'preset')).toBe(true);
    store.deleteProvider(created.id);
  });

  test('fetchRemoteModels 归一化 DeepSeek /models 元数据并过滤非对话模型', async () => {
    const created = createProvider(store, {
      name: 'DeepSeek 实时',
      provider: 'deepseek',
      baseUrl: mockBase,
      apiKey: 'sk-live',
      models: [{ id: 'placeholder', source: 'manual' }],
    });
    const rec = store.getProviderRecord(created.id)!;
    seenAuth.length = 0;
    const models = await fetchRemoteModels(rec);
    expect(seenAuth).toEqual(['Bearer sk-live']);
    expect(models.map((m) => m.id)).toEqual(['deepseek-v4.1-flash', 'deepseek-v4-pro']);
    expect(models.every((m) => m.source === 'vendor-api')).toBe(true);
    expect(models[0]).toMatchObject({
      id: 'deepseek-v4.1-flash',
      name: 'DeepSeek V4.1 Flash 1214',
      contextWindow: 1_048_576,
      maxOutputTokens: 393_216,
      inputPrice: 0.14,
      outputPrice: 0.28,
    });
    expect(models[0].capabilities).toEqual(expect.arrayContaining(['tools', 'reasoning']));
    expect(models[1].inputPrice).toBe(0.55);
    expect(models[1].outputPrice).toBe(2.19);
    store.deleteProvider(created.id);
  });

  test('能力归一：image 输入模态 / vision 同义标签归为 vision，显式纯文本输入模态归为 text-only', () => {
    expect(remoteCapabilities({ capabilities: ['tools', 'reasoning'] })).toEqual(['tools', 'reasoning']);
    expect(remoteCapabilities({ capabilities: ['image-input', 'tools'] })).toEqual(['vision', 'tools']);
    expect(remoteCapabilities({ input_modalities: ['text', 'image'], supports_tools: true })).toEqual(expect.arrayContaining(['vision', 'tools']));
    expect(remoteCapabilities({ input_modalities: ['text'], capabilities: ['reasoning'] })).toEqual(expect.arrayContaining(['text-only', 'reasoning']));
    expect(remoteCapabilities({ input_modalities: ['text', 'image'], capabilities: ['text'] })).toEqual(expect.arrayContaining(['vision']));
    expect(remoteCapabilities({ input_modalities: ['text', 'image'], capabilities: ['text'] })).not.toContain('text-only');
  });

  test('401 会转换成带厂商名称与原因的 502，不会静默返回空列表', async () => {
    const created = createProvider(store, {
      name: 'DeepSeek 失效 Key',
      provider: 'deepseek',
      baseUrl: mockBase,
      apiKey: 'sk-revoked',
      models: [{ id: 'x', source: 'manual' }],
    });
    await expect(fetchRemoteModels(store.getProviderRecord(created.id)!)).rejects.toMatchObject({
      status: 502,
      message: expect.stringContaining('DeepSeek 鉴权失败（401）'),
    });
    store.deleteProvider(created.id);
  });

  test('未保存配置的实时发现只需填写的 Key；同目标可复用已存 Key，改地址不会外发旧 Key', async () => {
    const noStoredKey = await discoverProviderModels(store, {
      provider: 'deepseek',
      protocol: 'openai',
      baseUrl: mockBase,
      apiKey: 'sk-discover',
    });
    expect(noStoredKey.models.map((m) => m.id)).toEqual(['deepseek-v4.1-flash', 'deepseek-v4-pro']);
    expect(noStoredKey.fetchedAt).toBeGreaterThan(0);
    expect(store.listProviderRecords().length).toBe(0);

    const created = await api('POST', '/providers', {
      name: 'DeepSeek 同目标复用',
      provider: 'deepseek',
      baseUrl: mockBase,
      apiKey: 'sk-saved',
      models: [{ id: 'deepseek-chat', source: 'preset' }],
      modelsSource: 'preset',
    });
    expect(created.status).toBe(201);
    const id = created.data.provider.id;
    seenAuth.length = 0;
    const reused = await discoverProviderModels(store, {
      providerId: id,
      provider: 'deepseek',
      protocol: 'openai',
      baseUrl: mockBase,
    });
    expect(reused.models.length).toBe(2);
    expect(seenAuth).toEqual(['Bearer sk-saved']);

    // 即使 body 忘了传 apiKey，换到另一个地址也不能把旧 Key 发出去（无 Key 直接 400）。
    await expect(
      discoverProviderModels(store, {
        providerId: id,
        provider: 'deepseek',
        protocol: 'openai',
        baseUrl: 'http://127.0.0.1:9/v1',
      }),
    ).rejects.toMatchObject({ status: 400, message: expect.stringContaining('API Key') });

    const removed = await api('DELETE', `/providers/${id}`);
    expect(removed.status).toBe(200);
  });

  test('POST /refresh-models：远程列表权威，移除已下线预设、保留手动模型并回退默认模型', async () => {
    const created = await api('POST', '/providers', {
      name: 'DeepSeek 待刷新',
      provider: 'deepseek',
      baseUrl: mockBase,
      apiKey: 'sk-refresh',
      models: [
        { id: 'deepseek-chat', name: 'DeepSeek V3', source: 'preset' },
        { id: 'deepseek-reasoner', name: 'DeepSeek R1', source: 'preset' },
        { id: 'my-finetune', name: '我的微调模型', source: 'manual' },
      ],
      defaultModel: 'deepseek-chat',
      modelsSource: 'preset',
    });
    expect(created.status).toBe(201);
    const id = created.data.provider.id;
    const activated = await api('POST', `/providers/${id}/activate`, { model: 'deepseek-chat' });
    expect(activated.status).toBe(200);
    expect(activated.data.defaultModel).toBe('deepseek-chat');

    const refreshed = await api('POST', `/providers/${id}/refresh-models`);
    expect(refreshed.status).toBe(200);
    expect(refreshed.data.remoteCount).toBe(2);
    const provider = refreshed.data.provider;
    expect(provider).toMatchObject({
      id,
      modelsSource: 'vendor-api',
      defaultModel: 'deepseek-v4.1-flash',
    });
    expect(provider.models.map((m: any) => m.id)).toEqual([
      'deepseek-v4.1-flash',
      'deepseek-v4-pro',
      'my-finetune',
    ]);
    expect(provider.models[0].source).toBe('vendor-api');
    expect(provider.models[2].source).toBe('manual');
    expect(typeof provider.modelsFetchedAt).toBe('number');

    const list = await api('GET', '/providers');
    expect(list.data.defaultModel).toBe('deepseek-v4.1-flash');
    expect(list.data.defaultConfigId).toBe(id);
    expect(list.data.providers.find((p: any) => p.id === id).modelsSource).toBe('vendor-api');

    // 直接调用刷新也应保持相同语义
    const again = await refreshProviderModels(store, id);
    expect(again.remoteCount).toBe(2);
    expect(again.provider.models.map((m) => m.id)).toEqual([
      'deepseek-v4.1-flash',
      'deepseek-v4-pro',
      'my-finetune',
    ]);
    await api('DELETE', `/providers/${id}`);
  });

  test('refresh-models 保留用户手动指定的图片能力覆盖（visionOverride）', async () => {
    const created = await api('POST', '/providers', {
      name: '保留图片能力覆盖',
      provider: 'opencode-go',
      baseUrl: mockBase,
      apiKey: 'sk-vision',
      models: [
        { id: 'deepseek-v4.1-flash', source: 'manual', visionOverride: true },
        { id: 'deepseek-v4-pro', source: 'manual', visionOverride: false },
      ],
      defaultModel: 'deepseek-v4.1-flash',
      modelsSource: 'manual',
    });
    expect(created.status).toBe(201);
    const id = created.data.provider.id;
    const refreshed = await api('POST', `/providers/${id}/refresh-models`);
    expect(refreshed.status).toBe(200);
    const flash = refreshed.data.provider.models.find((m: any) => m.id === 'deepseek-v4.1-flash');
    const pro = refreshed.data.provider.models.find((m: any) => m.id === 'deepseek-v4-pro');
    expect(flash).toMatchObject({ source: 'vendor-api', visionOverride: true });
    expect(pro).toMatchObject({ source: 'vendor-api', visionOverride: false });
    await api('DELETE', `/providers/${id}`);
  });
});
