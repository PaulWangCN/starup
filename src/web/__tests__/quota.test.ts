/**
 * 默认厂家套餐额度查询（OpenCode Go）：
 * - 解析规则（percent / resetsAt / status / 缺窗口 / 整体无效）
 * - 支持判定与默认配置解析（只读，不写 settings）
 * - 请求形状与错误语义（401 / 403 / 429 / 5xx / 网络 / 坏响应）
 * - 进程内缓存（成功 60s / 失败 30s）、refresh、key 变更失效、并发去重、失败保留旧成功数据
 * - 响应与错误消息绝不包含 API Key 或响应正文
 */
import { OPENCODE_GO_USAGE_URL, QuotaService, isOpencodeGoConfig, parseOpencodeGoUsage } from '../quota';
import { WebStore } from '../store';

const SECRET_KEY = 'sk-secret-quota-key-9f3c7d';
const SECRET_BODY_MARKER = 'internal-upstream-body-marker';

function provider(overrides: Record<string, any> = {}): any {
  return {
    id: 'cfg-opencode',
    name: 'OpenCode Go 套餐',
    provider: 'opencode-go',
    protocol: 'openai',
    baseUrl: 'https://opencode.ai/inference/go/openai/v1',
    apiKey: SECRET_KEY,
    requiresApiKey: true,
    models: [{ id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash' }],
    defaultModel: 'deepseek-v4.1-flash',
    temperature: 0.7,
    maxTokens: 4096,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

function fakeStore(providers: any[], settings: Record<string, string> = {}) {
  const map = new Map(Object.entries(settings));
  const writes: Array<{ key: string; value: string | null }> = [];
  const store = {
    getSetting: (k: string) => (map.has(k) ? map.get(k)! : null),
    setSetting: (k: string, v: string | null) => {
      writes.push({ key: k, value: v });
      if (v === null) map.delete(k);
      else map.set(k, v);
    },
    listProviderRecords: () => providers,
    getProviderRecord: (id: string) => providers.find((p) => p.id === id) ?? null,
  } as unknown as WebStore;
  return { store, writes, map };
}

function bodyResponse(status: number, body: unknown, headers: Record<string, string> = {}): any {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  const lower: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) lower[k.toLowerCase()] = v;
  return {
    status,
    headers: {
      get: (name: string) => {
        const v = lower[String(name).toLowerCase()];
        return v === undefined ? null : v;
      },
    },
    text: async () => text,
  };
}

const VALID_USAGE = {
  usage: {
    rolling: { percent: 12.34, resetsAt: '2027-01-02T20:00:00.000Z', status: 'ok' },
    weekly: { percent: '45.67', resetsAt: '2027-01-05T00:00:00.000Z', status: 'rate-limited' },
    monthly: { percent: 100, resetsAt: null, status: 'ok' },
  },
};

describe('isOpencodeGoConfig 支持判定', () => {
  test('provider=opencode-go 直接支持（无论 baseUrl）', () => {
    expect(isOpencodeGoConfig({ provider: 'opencode-go', baseUrl: 'https://example.com/v1' })).toBe(true);
    expect(isOpencodeGoConfig({ provider: 'opencode-go', baseUrl: '' })).toBe(true);
  });

  test('baseUrl origin 为 https://opencode.ai 且 pathname 以 /inference/go 或 /zen/go 开头', () => {
    expect(isOpencodeGoConfig({ provider: 'openai', baseUrl: 'https://opencode.ai/inference/go/openai/v1' })).toBe(true);
    expect(isOpencodeGoConfig({ provider: 'openai', baseUrl: 'https://opencode.ai/zen/go/v1' })).toBe(true);
    expect(isOpencodeGoConfig({ provider: 'custom', baseUrl: 'https://opencode.ai/zen/go' })).toBe(true);
  });

  test('其它地址不支持', () => {
    expect(isOpencodeGoConfig({ provider: 'openai', baseUrl: 'http://opencode.ai/inference/go/v1' })).toBe(false);
    expect(isOpencodeGoConfig({ provider: 'openai', baseUrl: 'https://opencode.ai.evil.com/inference/go/v1' })).toBe(false);
    expect(isOpencodeGoConfig({ provider: 'openai', baseUrl: 'https://opencode.ai/other/go/v1' })).toBe(false);
    expect(isOpencodeGoConfig({ provider: 'openai', baseUrl: 'https://api.openai.com/v1' })).toBe(false);
    expect(isOpencodeGoConfig({ provider: 'openai', baseUrl: 'not a url' })).toBe(false);
    expect(isOpencodeGoConfig({ provider: 'deepseek', baseUrl: '' })).toBe(false);
    expect(isOpencodeGoConfig(null)).toBe(false);
  });
});

describe('parseOpencodeGoUsage 解析', () => {
  test('合法响应：固定顺序 rolling → weekly → monthly，percent 保留 1 位小数', () => {
    const parsed = parseOpencodeGoUsage(VALID_USAGE);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.windows).toEqual([
      { key: 'rolling', percent: 12.3, resetsAt: '2027-01-02T20:00:00.000Z', status: 'ok' },
      { key: 'weekly', percent: 45.7, resetsAt: '2027-01-05T00:00:00.000Z', status: 'rate-limited' },
      { key: 'monthly', percent: 100, resetsAt: null, status: 'ok' },
    ]);
  });

  test('数字字符串 percent 可解析，resetsAt / status 缺省合法', () => {
    const parsed = parseOpencodeGoUsage({
      usage: {
        rolling: { percent: ' 7 ', resetsAt: '' },
        weekly: { percent: '0.04', resetsAt: undefined },
        monthly: { percent: '99.96', resetsAt: null },
      },
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.windows).toEqual([
      { key: 'rolling', percent: 7, resetsAt: null },
      { key: 'weekly', percent: 0, resetsAt: null },
      { key: 'monthly', percent: 100, resetsAt: null },
    ]);
    expect('status' in parsed.windows[0]).toBe(false);
  });

  test('percent 越界或非数字视为坏响应', () => {
    for (const percent of [-0.1, 100.1, 101, '-5', '101', 'abc', '', null, undefined, NaN, Infinity, true, {}]) {
      const parsed = parseOpencodeGoUsage({ usage: { rolling: { percent, resetsAt: null } } });
      expect(parsed.ok).toBe(false);
      if (!parsed.ok) expect(parsed.error.code).toBe('bad_response');
    }
  });

  test('非法 status 视为坏响应', () => {
    for (const status of ['limited', 'OK', '', true, 1]) {
      const parsed = parseOpencodeGoUsage({ usage: { rolling: { percent: 1, resetsAt: null, status } } });
      expect(parsed.ok).toBe(false);
    }
  });

  test('非法 resetsAt 视为坏响应；空串/缺省为 null', () => {
    for (const resetsAt of ['not-a-date', '2027-13-99', 12345, {}]) {
      const parsed = parseOpencodeGoUsage({ usage: { rolling: { percent: 1, resetsAt } } });
      expect(parsed.ok).toBe(false);
    }
    const ok = parseOpencodeGoUsage({ usage: { rolling: { percent: 1, resetsAt: '' } } });
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(ok.windows[0].resetsAt).toBeNull();
  });

  test('缺窗口时省略缺失项，顺序仍固定', () => {
    const parsed = parseOpencodeGoUsage({ usage: { weekly: { percent: 50, resetsAt: null } } });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.windows).toEqual([{ key: 'weekly', percent: 50, resetsAt: null }]);
    const two = parseOpencodeGoUsage({ usage: { monthly: { percent: 1 }, weekly: { percent: 2 } } });
    expect(two.ok).toBe(true);
    if (two.ok) expect(two.windows.map((w) => w.key)).toEqual(['weekly', 'monthly']);
  });

  test('无有效窗口或整体结构无效 → bad_response', () => {
    const bads: unknown[] = [
      null,
      undefined,
      'text',
      [],
      42,
      {},
      { usage: null },
      { usage: [] },
      { usage: {} },
      { usage: { rolling: null, weekly: 'x' } },
      { usage: { rolling: { percent: 10 }, weekly: { percent: 200 } } },
    ];
    for (const bad of bads) {
      const parsed = parseOpencodeGoUsage(bad);
      expect(parsed.ok).toBe(false);
      if (!parsed.ok) {
        expect(parsed.error.code).toBe('bad_response');
        expect(parsed.error.message).not.toContain(SECRET_KEY);
      }
    }
  });
});

interface FetchCall {
  url: string;
  init: any;
}

function makeHarness(
  responders: Array<(call: FetchCall) => any>,
  storeOpts: { providers?: any[]; settings?: Record<string, string>; options?: Record<string, any> } = {}
) {
  const providers = storeOpts.providers ?? [provider()];
  const { store, writes, map } = fakeStore(providers, storeOpts.settings ?? {});
  const calls: FetchCall[] = [];
  let clock = 1_000_000;
  const fetchImpl = jest.fn(async (url: any, init: any) => {
    const call: FetchCall = { url: String(url), init };
    calls.push(call);
    const responder = responders[Math.min(calls.length - 1, responders.length - 1)];
    return responder(call);
  });
  const svc = new QuotaService(store, {
    fetchImpl: fetchImpl as any,
    now: () => clock,
    ...(storeOpts.options ?? {}),
  });
  return {
    svc,
    calls,
    writes,
    map,
    providers,
    advance: (ms: number) => {
      clock += ms;
    },
    now: () => clock,
  };
}

const OK_JSON = () => bodyResponse(200, VALID_USAGE);

describe('QuotaService 基础行为', () => {
  test('非支持厂家：supported=false、adapter=null、不发请求、target 不含密钥与 baseUrl', async () => {
    const h = makeHarness([OK_JSON], {
      providers: [provider({ id: 'cfg-ds', name: 'DeepSeek', provider: 'deepseek', baseUrl: 'https://api.deepseek.com/v1', apiKey: 'sk-deepseek-secret' })],
    });
    const res = await h.svc.getStatus();
    expect(h.calls).toHaveLength(0);
    expect(res).toEqual({
      supported: false,
      adapter: null,
      target: { configId: 'cfg-ds', name: 'DeepSeek', provider: 'deepseek', model: 'deepseek-v4.1-flash' },
      windows: [],
      fetchedAt: null,
      error: null,
    });
    const text = JSON.stringify(res);
    expect(text).not.toContain('sk-deepseek-secret');
    expect(text).not.toContain('api.deepseek.com');
  });

  test('没有任何模型配置：supported=false、target=null', async () => {
    const h = makeHarness([OK_JSON], { providers: [] });
    const res = await h.svc.getStatus();
    expect(h.calls).toHaveLength(0);
    expect(res).toEqual({ supported: false, adapter: null, target: null, windows: [], fetchedAt: null, error: null });
  });

  test('key 缺失：supported=true、不发请求、error=key_missing', async () => {
    const h = makeHarness([OK_JSON], { providers: [provider({ apiKey: '   ' })] });
    const res = await h.svc.getStatus();
    expect(h.calls).toHaveLength(0);
    expect(res.supported).toBe(true);
    expect(res.adapter).toBe('opencode-go');
    expect(res.windows).toEqual([]);
    expect(res.fetchedAt).toBeNull();
    expect(res.error).toEqual({ code: 'key_missing', message: '该厂家配置未填写 API Key' });
  });

  test('默认配置解析：default_config_id 优先；找不到回退第一条；不写 settings', async () => {
    const first = provider({ id: 'cfg-a', name: 'A', apiKey: '' });
    const second = provider({ id: 'cfg-b', name: 'B', apiKey: SECRET_KEY });
    const h1 = makeHarness([OK_JSON], { providers: [first, second], settings: { default_config_id: 'cfg-b' } });
    const res1 = await h1.svc.getStatus();
    expect(res1.target?.configId).toBe('cfg-b');
    expect(h1.writes).toEqual([]);
    expect(h1.map.get('default_config_id')).toBe('cfg-b');

    const h2 = makeHarness([OK_JSON], { providers: [first, second], settings: { default_config_id: 'missing-id' } });
    const res2 = await h2.svc.getStatus();
    expect(res2.target?.configId).toBe('cfg-a');
    expect(h2.writes).toEqual([]);

    const h3 = makeHarness([OK_JSON], { providers: [first, second], options: {} });
    await h3.svc.getStatus();
    expect(h3.writes).toEqual([]);
  });

  test('显式 configId 选择指定配置；未知 configId 返回不支持且不发请求', async () => {
    const a = provider({ id: 'cfg-a', name: 'A', provider: 'deepseek', baseUrl: 'https://api.deepseek.com/v1', apiKey: 'sk-a' });
    const b = provider({ id: 'cfg-b', name: 'B' });
    const h = makeHarness([OK_JSON], { providers: [a, b], settings: { default_config_id: 'cfg-a' } });
    const res = await h.svc.getStatus({ configId: 'cfg-b' });
    expect(res.supported).toBe(true);
    expect(res.target?.configId).toBe('cfg-b');
    expect(h.calls).toHaveLength(1);

    const unknown = await h.svc.getStatus({ configId: 'nope' });
    expect(unknown).toEqual({ supported: false, adapter: null, target: null, windows: [], fetchedAt: null, error: null });
    expect(h.calls).toHaveLength(1);
  });

  test('成功路径：URL、请求头、Bearer、重定向策略、三窗口与 fetchedAt', async () => {
    const h = makeHarness([OK_JSON], { settings: { default_config_id: 'cfg-opencode' } });
    const res = await h.svc.getStatus();
    expect(h.calls).toHaveLength(1);
    const { url, init } = h.calls[0];
    expect(url).toBe(OPENCODE_GO_USAGE_URL);
    expect(url).toBe('https://opencode.ai/inference/go/v1/usage');
    expect(init.method).toBe('GET');
    expect(init.redirect).toBe('manual');
    expect(init.signal).toBeDefined();
    expect(Object.keys(init.headers).sort()).toEqual(['accept', 'authorization', 'user-agent']);
    expect(init.headers.authorization).toBe(`Bearer ${SECRET_KEY}`);
    expect(init.headers.accept).toBe('application/json');
    expect(init.headers['user-agent']).toMatch(/^StarUp\//);

    expect(res.supported).toBe(true);
    expect(res.adapter).toBe('opencode-go');
    expect(res.target).toEqual({
      configId: 'cfg-opencode',
      name: 'OpenCode Go 套餐',
      provider: 'opencode-go',
      model: 'deepseek-v4.1-flash',
    });
    expect(res.windows).toEqual([
      { key: 'rolling', percent: 12.3, resetsAt: '2027-01-02T20:00:00.000Z', status: 'ok' },
      { key: 'weekly', percent: 45.7, resetsAt: '2027-01-05T00:00:00.000Z', status: 'rate-limited' },
      { key: 'monthly', percent: 100, resetsAt: null, status: 'ok' },
    ]);
    expect(res.fetchedAt).toBe(h.now());
    expect(res.error).toBeNull();
    const text = JSON.stringify(res);
    expect(text).not.toContain(SECRET_KEY);
    expect(text).not.toContain('opencode.ai');
    expect(text).not.toContain('Bearer');
  });

  test('响应与错误消息不含 API Key / 响应正文', async () => {
    const bodies = [
      () => bodyResponse(401, { error: { message: `${SECRET_BODY_MARKER} ${SECRET_KEY}` } }),
      () => bodyResponse(403, { error: { type: 'EntitlementError', message: SECRET_BODY_MARKER } }),
      () => bodyResponse(403, { error: { type: 'OtherError', message: SECRET_BODY_MARKER } }),
      () => bodyResponse(429, { message: SECRET_BODY_MARKER }),
      () => bodyResponse(500, { message: SECRET_BODY_MARKER }),
      () => bodyResponse(200, { usage: { rolling: { percent: 'bad', debug: SECRET_BODY_MARKER } } }),
      () => bodyResponse(200, `${SECRET_BODY_MARKER} not json`),
    ];
    for (const responder of bodies) {
      const h = makeHarness([responder]);
      const res = await h.svc.getStatus();
      expect(res.error).not.toBeNull();
      const text = JSON.stringify(res);
      expect(text).not.toContain(SECRET_KEY);
      expect(text).not.toContain(SECRET_BODY_MARKER);
      expect(text).not.toContain('Bearer');
      expect(/[A-Za-z0-9_-]{20,}/.test(res.error!.message.replace(/OpenCode Go|API Key/g, ''))).toBe(false);
    }
  });
});

describe('QuotaService 错误映射', () => {
  test('401 → unauthorized', async () => {
    const h = makeHarness([() => bodyResponse(401, { error: { message: SECRET_BODY_MARKER } })]);
    const res = await h.svc.getStatus();
    expect(res.windows).toEqual([]);
    expect(res.fetchedAt).toBeNull();
    expect(res.error).toEqual({ code: 'unauthorized', message: 'API Key 无效或已过期', status: 401 });
    expect(res.supported).toBe(true);
    expect(res.adapter).toBe('opencode-go');
  });

  test('403 且 body.error.type === EntitlementError → no_subscription', async () => {
    const h = makeHarness([() => bodyResponse(403, { error: { type: 'EntitlementError', message: SECRET_BODY_MARKER } })]);
    const res = await h.svc.getStatus();
    expect(res.error).toEqual({ code: 'no_subscription', message: '该账号未开通 OpenCode Go 套餐', status: 403 });
  });

  test('403 其它 body（含非 JSON / 空 body）→ forbidden', async () => {
    for (const body of [{ error: { type: 'Forbidden' } }, 'not-json', '', { error: 'EntitlementError' }]) {
      const h = makeHarness([() => bodyResponse(403, body)]);
      const res = await h.svc.getStatus();
      expect(res.error?.code).toBe('forbidden');
      expect(res.error?.status).toBe(403);
      expect(res.error?.message).not.toContain(SECRET_BODY_MARKER);
    }
  });

  test('429 → rate_limited；其它非 2xx → http_error 带 status', async () => {
    const h1 = makeHarness([() => bodyResponse(429, { message: SECRET_BODY_MARKER })]);
    const r1 = await h1.svc.getStatus();
    expect(r1.error).toEqual({ code: 'rate_limited', message: '查询过于频繁，请稍后再试', status: 429 });

    for (const status of [400, 404, 500, 502, 503]) {
      const h = makeHarness([() => bodyResponse(status, { message: SECRET_BODY_MARKER })]);
      const r = await h.svc.getStatus();
      expect(r.error).toEqual({ code: 'http_error', message: `额度接口返回错误（HTTP ${status}）`, status });
      expect(r.windows).toEqual([]);
      expect(r.fetchedAt).toBeNull();
    }
  });

  test('网络异常/超时 → network，消息不含底层错误文本', async () => {
    const h1 = makeHarness([() => Promise.reject(new Error(`${SECRET_BODY_MARKER} ${SECRET_KEY}`))]);
    const r1 = await h1.svc.getStatus();
    expect(r1.error).toEqual({ code: 'network', message: '无法连接额度接口，请检查网络' });

    const timeoutErr: any = new Error(SECRET_BODY_MARKER);
    timeoutErr.name = 'TimeoutError';
    const h2 = makeHarness([() => Promise.reject(timeoutErr)]);
    const r2 = await h2.svc.getStatus();
    expect(r2.error).toEqual({ code: 'network', message: '额度接口请求超时' });
    expect(JSON.stringify(r2)).not.toContain(SECRET_BODY_MARKER);
  });

  test('坏响应：非法 JSON / 无有效窗口 / 超 256KB → bad_response', async () => {
    const h1 = makeHarness([() => bodyResponse(200, 'not json at all')]);
    expect((await h1.svc.getStatus()).error?.code).toBe('bad_response');

    const h2 = makeHarness([() => bodyResponse(200, { usage: {} })]);
    expect((await h2.svc.getStatus()).error?.code).toBe('bad_response');

    const h3 = makeHarness([() => bodyResponse(200, VALID_USAGE, { 'content-length': String(256 * 1024 + 1) })]);
    const r3 = await h3.svc.getStatus();
    expect(r3.error?.code).toBe('bad_response');
    expect(r3.error?.message).toBe('额度接口返回内容过大');

    const huge = JSON.stringify({ usage: { rolling: { percent: 1, resetsAt: null, pad: 'x'.repeat(256 * 1024) } } });
    const h4 = makeHarness([() => bodyResponse(200, huge)]);
    const r4 = await h4.svc.getStatus();
    expect(r4.error?.code).toBe('bad_response');
    expect(r4.error?.message).toBe('额度接口返回内容过大');

    // 恰好未超限的响应仍可解析
    const h5 = makeHarness([() => bodyResponse(200, VALID_USAGE, { 'content-length': String(256 * 1024) })]);
    expect((await h5.svc.getStatus()).error).toBeNull();
  });
});

describe('QuotaService 缓存与去重', () => {
  test('成功缓存 60s 命中不重复请求；refresh 绕过缓存；TTL 过期后重新请求', async () => {
    const h = makeHarness([OK_JSON, OK_JSON, OK_JSON]);
    const r1 = await h.svc.getStatus();
    const r2 = await h.svc.getStatus();
    expect(h.calls).toHaveLength(1);
    expect(r2.windows).toEqual(r1.windows);
    expect(r2.fetchedAt).toBe(r1.fetchedAt);

    h.advance(59_999);
    await h.svc.getStatus();
    expect(h.calls).toHaveLength(1);

    h.advance(1);
    await h.svc.getStatus();
    expect(h.calls).toHaveLength(2);

    // refresh=1 立刻绕过缓存
    await h.svc.getStatus({ refresh: true });
    expect(h.calls).toHaveLength(3);

    await h.svc.getStatus({ refresh: true });
    expect(h.calls).toHaveLength(4);
  });

  test('失败缓存 30s：期间不重复请求，过期后重新请求；成功后可恢复', async () => {
    const h = makeHarness([() => bodyResponse(500, {}), () => bodyResponse(500, {}), OK_JSON]);
    const r1 = await h.svc.getStatus();
    expect(r1.error?.code).toBe('http_error');
    await h.svc.getStatus();
    expect(h.calls).toHaveLength(1);

    h.advance(29_999);
    await h.svc.getStatus();
    expect(h.calls).toHaveLength(1);

    h.advance(1);
    const r2 = await h.svc.getStatus();
    expect(h.calls).toHaveLength(2);
    expect(r2.error?.code).toBe('http_error');

    await h.svc.getStatus({ refresh: true });
    expect(h.calls).toHaveLength(3);
    const r3 = await h.svc.getStatus();
    expect(r3.error).toBeNull();
    expect(r3.windows).toHaveLength(3);
    expect(r3.fetchedAt).toBe(h.now());
  });

  test('成功后再失败：保留旧 windows / fetchedAt 并返回 error', async () => {
    const h = makeHarness([OK_JSON, () => bodyResponse(429, {})]);
    const ok = await h.svc.getStatus();
    expect(ok.windows).toHaveLength(3);
    const successAt = ok.fetchedAt;

    h.advance(5_000);
    const failed = await h.svc.getStatus({ refresh: true });
    expect(failed.windows).toEqual(ok.windows);
    expect(failed.fetchedAt).toBe(successAt);
    expect(failed.error?.code).toBe('rate_limited');

    // 失败缓存期内也保留旧数据
    h.advance(1_000);
    const cachedFailure = await h.svc.getStatus();
    expect(h.calls).toHaveLength(2);
    expect(cachedFailure.windows).toEqual(ok.windows);
    expect(cachedFailure.fetchedAt).toBe(successAt);
    expect(cachedFailure.error?.code).toBe('rate_limited');
  });

  test('key 变更使缓存失效；新 key 失败时不沿用旧 key 的成功数据', async () => {
    const rec = provider();
    const h = makeHarness([OK_JSON, () => bodyResponse(401, {}), OK_JSON], { providers: [rec] });
    const first = await h.svc.getStatus();
    expect(first.windows).toHaveLength(3);
    expect(h.calls[0].init.headers.authorization).toBe(`Bearer ${SECRET_KEY}`);

    rec.apiKey = 'sk-new-key-rotated';
    const second = await h.svc.getStatus();
    expect(h.calls).toHaveLength(2);
    expect(h.calls[1].init.headers.authorization).toBe('Bearer sk-new-key-rotated');
    expect(second.error?.code).toBe('unauthorized');
    expect(second.windows).toEqual([]);
    expect(second.fetchedAt).toBeNull();
    expect(JSON.stringify(second)).not.toContain('sk-new-key-rotated');
    expect(JSON.stringify(second)).not.toContain(SECRET_KEY);

    // key 再次变回原值也应视为新指纹，重新请求
    rec.apiKey = SECRET_KEY;
    await h.svc.getStatus();
    expect(h.calls).toHaveLength(3);
  });

  test('成功缓存后 key 被清空：返回 key_missing 且不发请求、不返回旧窗口', async () => {
    const rec = provider();
    const h = makeHarness([OK_JSON], { providers: [rec] });
    await h.svc.getStatus();
    rec.apiKey = '';
    const res = await h.svc.getStatus();
    expect(h.calls).toHaveLength(1);
    expect(res.error?.code).toBe('key_missing');
    expect(res.windows).toEqual([]);
    expect(res.fetchedAt).toBeNull();
  });

  test('同目标并发请求去重（含 refresh 并发）只发一次请求', async () => {
    let resolveFetch!: (v: any) => void;
    const deferred = new Promise((resolve) => {
      resolveFetch = resolve;
    });
    const h = makeHarness([() => deferred as any]);
    const p1 = h.svc.getStatus();
    const p2 = h.svc.getStatus();
    const p3 = h.svc.getStatus({ refresh: true });
    expect(h.calls).toHaveLength(1);
    resolveFetch(bodyResponse(200, VALID_USAGE));
    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    expect(h.calls).toHaveLength(1);
    for (const r of [r1, r2, r3]) {
      expect(r.error).toBeNull();
      expect(r.windows).toHaveLength(3);
    }
    // 返回的窗口是副本，外部修改不影响缓存
    r1.windows[0].percent = 999;
    const r4 = await h.svc.getStatus();
    expect(r4.windows[0].percent).toBe(12.3);
  });

  test('可注入 TTL 与超时时间（options 生效）', async () => {
    const h = makeHarness([OK_JSON, OK_JSON], { options: { successTtlMs: 100, failureTtlMs: 50, timeoutMs: 1234 } });
    await h.svc.getStatus();
    h.advance(99);
    await h.svc.getStatus();
    expect(h.calls).toHaveLength(1);
    h.advance(1);
    await h.svc.getStatus();
    expect(h.calls).toHaveLength(2);
  });
});
