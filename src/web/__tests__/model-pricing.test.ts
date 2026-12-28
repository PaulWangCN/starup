/**
 * 内置模型目录（随包快照）与计费解析：
 * - opencode-go/deepseek-v4.1-flash 没有 contextWindow 字段时，解析为目录的 1,000,000 / 384,000，压缩阈值 730,000；
 * - 显式覆盖优先于目录，未知模型回退启发式并明确未定价（不猜价）；
 * - 用量记账自动按目录价（含缓存写）计价，显式参考价优先覆盖；
 * - 刷新厂商模型目录时保留用户手工覆盖并补全目录里的上下文字段；
 * - 全程离线（本地回环 mock 目录），不读写真实用户目录。
 */
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { WebStore } from '../store';
import type { SessionRow } from '../types';
import { computeThreshold, resolveModelContext } from '../context';
import {
  MODEL_CATALOG_GENERATED_AT,
  inferModelContextWindow,
  resolveModelPricing,
  resolveModelWindow,
} from '../modelCatalog';
import { computeCost, normalizeUsage, UsageService } from '../usage';
import { createProvider, refreshProviderModels } from '../providers';

jest.setTimeout(30000);

const OPENCODE_QUERY = {
  provider: 'opencode-go',
  providerId: 'opencode-go',
  baseUrl: 'https://opencode.ai/inference/go/openai/v1',
};

function sessionRow(id: string, overrides: Partial<SessionRow> = {}): SessionRow {
  const now = Date.now();
  return {
    id,
    kind: 'chat',
    title: '模型目录与计费单测',
    description: '',
    workspaceId: 'ws-test',
    workspacePath: '/tmp/ws',
    agentId: 'builtin-assistant',
    agentName: '总控助手',
    agentIcon: 'assistant',
    agentColor: '#000',
    cwd: '/tmp/ws',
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
    archivedAt: null,
    createdAt: now,
    updatedAt: now,
    lastMessageAt: now,
    budgetMaxCostUsd: 0,
    budgetMaxTokens: 0,
    budgetMaxWallMinutes: 0,
    ...overrides,
  };
}

describe('内置模型目录：上下文窗口与定价解析', () => {
  let tmpDir = '';
  let store: WebStore;

  beforeAll(() => {
    const root = process.env.STARUP_TEST_TMP || os.tmpdir();
    fs.mkdirSync(root, { recursive: true });
    tmpDir = fs.mkdtempSync(path.join(root, 'starup-pricing-'));
    store = new WebStore(path.join(tmpDir, 'data'));
  });

  afterAll(() => {
    try { store.close(); } catch { /* ignore */ }
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  test('快照带生成日期，opencode-go 含 deepseek-v4.1-flash 的 1M 上下文与价格', () => {
    expect(typeof MODEL_CATALOG_GENERATED_AT).toBe('string');
    expect(MODEL_CATALOG_GENERATED_AT.length).toBeGreaterThan(0);
    const resolved = resolveModelWindow('deepseek-v4.1-flash', {}, OPENCODE_QUERY);
    expect(resolved).toMatchObject({
      contextWindow: 1_000_000,
      maxOutputTokens: 384_000,
      contextSource: 'catalog',
      maxOutputSource: 'catalog',
      catalogProvider: 'opencode-go',
      catalogModel: 'deepseek-v4.1-flash',
    });
  });

  test('会话上下文解析与压缩阈值使用目录窗口（1,000,000 → 730,000）', () => {
    const provider = createProvider(store, {
      name: 'OpenCode Go 测试',
      provider: 'opencode-go',
      protocol: 'openai',
      baseUrl: OPENCODE_QUERY.baseUrl,
      apiKey: 'sk-test',
      requiresApiKey: true,
      models: [{ id: 'deepseek-v4.1-flash', source: 'vendor-api' }],
      defaultModel: 'deepseek-v4.1-flash',
    });
    store.insertSession(sessionRow('ctx-opencode', { modelConfigId: provider.id, modelId: 'deepseek-v4.1-flash' }));
    const info = resolveModelContext(store, 'ctx-opencode');
    expect(info.contextWindow).toBe(1_000_000);
    expect(info.maxOutputTokens).toBe(384_000);
    expect(info.threshold).toBe(730_000);
    expect(computeThreshold(1_000_000, 384_000)).toBe(730_000);
  });

  test('显式上下文/价格覆盖优先于目录；未知模型回退启发式且未定价', () => {
    const explicitWindow = resolveModelWindow(
      'deepseek-v4.1-flash',
      { contextWindow: 200_000, maxOutputTokens: 64_000 },
      OPENCODE_QUERY
    );
    expect(explicitWindow.contextWindow).toBe(200_000);
    expect(explicitWindow.maxOutputTokens).toBe(64_000);
    expect(explicitWindow.contextSource).toBe('explicit');
    expect(explicitWindow.maxOutputSource).toBe('explicit');

    const explicitPrice = resolveModelPricing('anthropic', 'claude-sonnet-5', { inputPrice: 1.1, outputPrice: 2.2 }, Date.UTC(2026, 11, 26, 12), {
      provider: 'anthropic',
      providerId: 'anthropic',
    });
    expect(explicitPrice).toMatchObject({ input: 1.1, output: 2.2, cacheRead: 0.2, cacheWrite: 2.5, source: 'explicit' });

    // 没有 provider/模型上下文时，启发式兜底仍是 deepseek → 128,000
    expect(inferModelContextWindow('deepseek-v4.1-flash')).toBe(128_000);
    const fallback = resolveModelWindow('deepseek-v4.1-flash', null);
    expect(fallback.contextWindow).toBe(128_000);
    expect(fallback.contextSource).toBe('inferred');

    const unknown = resolveModelPricing('openai', 'totally-unknown-model-zz', null, Date.UTC(2026, 11, 26, 12), {
      provider: 'openai',
      providerId: 'openai',
    });
    expect(unknown.source).toBe('unknown');
    expect(unknown.input).toBeNull();
    expect(unknown.output).toBeNull();
    expect(unknown.cacheRead).toBeNull();
    expect(unknown.cacheWrite).toBeNull();
  });

  test('opencode-go 目录峰谷价按 UTC 时段选择（不猜价，未命中则未定价）', () => {
    // 2026-12-26 12:00 UTC 为周六 → 谷时基础价
    const offPeak = resolveModelPricing('opencode-go', 'deepseek-v4.1-flash', null, Date.UTC(2026, 11, 26, 12), OPENCODE_QUERY);
    expect(offPeak).toMatchObject({
      input: 0.15,
      output: 0.6,
      cacheRead: 0.003,
      cacheWrite: 0,
      source: 'catalog',
      billingMode: 'utc-peak',
      phase: 'offPeak',
      checkedAt: '2026-10-03',
    });
    // 2026-12-28 02:00 UTC 为周一 01–04 UTC 峰时窗口 → 2×
    const peak = resolveModelPricing('opencode-go', 'deepseek-v4.1-flash', null, Date.UTC(2026, 11, 28, 2), OPENCODE_QUERY);
    expect(peak).toMatchObject({
      input: 0.3,
      output: 1.2,
      cacheRead: 0.006,
      cacheWrite: 0,
      source: 'catalog',
      phase: 'peak',
    });
  });

  test('computeCost 计入缓存写；缺失输入/输出价视为未定价', () => {
    const tokens = { promptTokens: 1000, completionTokens: 500, totalTokens: 1500, cachedTokens: 200, cacheWriteTokens: 300, reasoningTokens: 0 };
    const priced = computeCost(tokens, { inputPrice: 2, outputPrice: 10, cacheReadPrice: 0.2, cacheWritePrice: 2.5 });
    // (500*2 + 200*0.2 + 300*2.5 + 500*10) / 1e6
    expect(priced.priced).toBe(true);
    expect(priced.costUsd).toBeCloseTo(0.00679, 8);
    // 缓存写价缺省回退输入价
    const fallbackWrite = computeCost(tokens, { inputPrice: 2, outputPrice: 10, cacheReadPrice: 0.2 });
    expect(fallbackWrite.costUsd).toBeCloseTo((500 * 2 + 200 * 0.2 + 300 * 2 + 500 * 10) / 1e6, 8);
    expect(computeCost(tokens, { outputPrice: 10 })).toEqual({ costUsd: 0, priced: false });
    expect(computeCost(tokens, null)).toEqual({ costUsd: 0, priced: false });
  });

  test('normalizeUsage 保留 Anthropic cache_creation_input_tokens / cache_write_tokens', () => {
    const u = normalizeUsage({
      input_tokens: 1000,
      output_tokens: 500,
      cache_read_input_tokens: 200,
      cache_creation_input_tokens: 300,
      total_tokens: 1500,
    } as any);
    expect(u.promptTokens).toBe(1000);
    expect(u.completionTokens).toBe(500);
    expect(u.cachedTokens).toBe(200);
    expect(u.cacheWriteTokens).toBe(300);
    const v = normalizeUsage({ prompt_tokens: 500, completion_tokens: 100, cache_write_tokens: 300, prompt_tokens_details: { cached_tokens: 400 } } as any);
    // 缓存写不能超过未缓存输入部分（500 - 400）
    expect(v.cachedTokens).toBe(400);
    expect(v.cacheWriteTokens).toBe(100);
  });

  test('UsageService.record 按目录自动计价（含缓存写）；手动覆盖优先；未知模型标记未定价', () => {
    const usage = new UsageService(store);
    const autoProvider = createProvider(store, {
      name: 'Anthropic 自动目录价',
      provider: 'anthropic',
      protocol: 'anthropic',
      apiKey: 'sk-test',
      requiresApiKey: true,
      models: [{ id: 'claude-sonnet-5', source: 'vendor-api' }],
      defaultModel: 'claude-sonnet-5',
    });
    const rawUsage = {
      input_tokens: 1000,
      output_tokens: 500,
      cache_read_input_tokens: 200,
      cache_creation_input_tokens: 300,
    };
    const auto = usage.record({
      configId: autoProvider.id,
      provider: 'anthropic',
      model: 'claude-sonnet-5',
      protocol: 'anthropic',
      usage: rawUsage,
    });
    // 目录价：输入 2、输出 10、缓存读 0.2、缓存写 2.5（美元/百万 tokens）
    expect(auto.pricingSource).toBe('catalog');
    expect(auto.priced).toBe(true);
    expect(auto.cacheWriteTokens).toBe(300);
    expect(auto.costUsd).toBeCloseTo((500 * 2 + 200 * 0.2 + 300 * 2.5 + 500 * 10) / 1e6, 8);

    // 用户手动覆盖（配置里的模型字段）优先于目录
    const manualProvider = createProvider(store, {
      name: 'Anthropic 手动参考价',
      provider: 'anthropic',
      protocol: 'anthropic',
      apiKey: 'sk-test',
      requiresApiKey: true,
      models: [{ id: 'claude-sonnet-5', source: 'vendor-api', inputPrice: 1, outputPrice: 2, cacheReadPrice: 0.1, cacheWritePrice: 3 }],
      defaultModel: 'claude-sonnet-5',
    });
    const manual = usage.record({
      configId: manualProvider.id,
      provider: 'anthropic',
      model: 'claude-sonnet-5',
      protocol: 'anthropic',
      usage: rawUsage,
    });
    expect(manual.pricingSource).toBe('explicit');
    expect(manual.priced).toBe(true);
    expect(manual.costUsd).toBeCloseTo((500 * 1 + 200 * 0.1 + 300 * 3 + 500 * 2) / 1e6, 8);

    // 未知模型且没有手填价格：不得猜价
    const unknown = usage.record({
      configId: manualProvider.id,
      provider: 'anthropic',
      model: 'my-private-model-zz',
      protocol: 'anthropic',
      usage: rawUsage,
    });
    expect(unknown.pricingSource).toBe('unknown');
    expect(unknown.priced).toBe(false);
    expect(unknown.costUsd).toBe(0);

    // 汇总按模型标记来源（同一模型同时有目录价与手动覆盖 → mixed）
    const summary = usage.summary(30);
    expect(summary.byModel.find((m) => m.model === 'claude-sonnet-5')?.pricingSource).toBe('mixed');
    expect(summary.byModel.find((m) => m.model === 'my-private-model-zz')?.pricingSource).toBe('unknown');
  });

  test('刷新厂商模型目录：补全目录上下文字段，保留已有模型的手工覆盖', async () => {
    const mockServer = http.createServer((req, res) => {
      if (req.url === '/v1/models') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            object: 'list',
            data: [{ id: 'deepseek-v4.1-flash' }, { id: 'deepseek-v4-pro' }],
          })
        );
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'not found' }));
    });
    await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', () => resolve()));
    try {
      const port = (mockServer.address() as any).port;
      const created = createProvider(store, {
        name: 'OpenCode Go 刷新测试',
        provider: 'opencode-go',
        protocol: 'openai',
        baseUrl: `http://127.0.0.1:${port}/v1`,
        apiKey: 'sk-remote',
        requiresApiKey: true,
        models: [
          { id: 'deepseek-v4.1-flash', source: 'vendor-api', contextWindow: 64_000, inputPrice: 0.5, cacheReadPrice: 0.01 },
          { id: 'custom-local-model', source: 'manual', contextWindow: 32_000 },
        ],
        defaultModel: 'deepseek-v4.1-flash',
      });
      const refreshed = await refreshProviderModels(store, created.id);
      expect(refreshed.remoteCount).toBe(2);
      const flash = refreshed.provider.models.find((m) => m.id === 'deepseek-v4.1-flash');
      // 用户手工覆盖保留
      expect(flash?.contextWindow).toBe(64_000);
      expect(flash?.inputPrice).toBe(0.5);
      expect(flash?.cacheReadPrice).toBe(0.01);
      expect(flash?.maxOutputTokens).toBe(384_000);
      expect(flash?.source).toBe('vendor-api');
      // 新出现 / 未覆盖的模型由内置目录补全上下文字段
      const pro = refreshed.provider.models.find((m) => m.id === 'deepseek-v4-pro');
      expect(pro?.contextWindow).toBe(1_000_000);
      expect(pro?.maxOutputTokens).toBe(384_000);
      // 手工添加的模型在刷新后仍在
      expect(refreshed.provider.models.find((m) => m.id === 'custom-local-model')?.contextWindow).toBe(32_000);
      // 磁盘记录与返回值一致
      const stored = store.getProviderRecord(created.id);
      expect(stored?.models.find((m) => m.id === 'deepseek-v4.1-flash')?.contextWindow).toBe(64_000);
      expect(stored?.models.find((m) => m.id === 'deepseek-v4.1-flash')?.inputPrice).toBe(0.5);
    } finally {
      await new Promise<void>((resolve) => mockServer.close(() => resolve()));
    }
  });
});
