/**
 * 联网搜索本地缓存的后端接线测试：
 * - `createSearchCacheBackend`：lookup / save / hit 与条目有效性判定；
 * - `revalidateSearchCacheEntry`：404→dead、内容 hash 变化→changed、网络错误→unverified、
 *   手动失效项跳过、valid_count 与条目状态（valid / stale）汇总；
 * - HTTP 路由：/api/web-search/engines、/api/search-cache 列表 / 详情 / 复验 / 手动失效 / 删除。
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { WebStore } from '../store';
import { cacheKeyFor } from '../searchCache';
import {
  SEARCH_CACHE_HASH_PREFIX_BYTES,
  createSearchCacheBackend,
  loadSearchCacheDetail,
  revalidateSearchCacheEntry,
} from '../searchCacheBackend';
import { startWebServer, type RunningWebServer } from '../server';
import type { Resolver, WebTransport, WebTransportRequest, WebTransportResponse } from '../webSearch';

jest.setTimeout(30000);

const DAY = 24 * 60 * 60 * 1000;
const NOW = 1_800_000_000_000;

/** 公网解析结果（离线测试不触发真实 DNS）。 */
const publicResolver: Resolver = async () => [{ address: '93.184.216.34', family: 4 }];

function sha256Prefix(input: string | Buffer): string {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input, 'utf8');
  return createHash('sha256').update(buf.subarray(0, SEARCH_CACHE_HASH_PREFIX_BYTES)).digest('hex');
}

/** 记录请求并按路径返回假响应的传输层；`throwOn` 里的路径直接抛网络错误。 */
function makeFakeTransport(
  routes: Record<string, { status: number; body?: string }>,
  throwOn: string[] = []
): { transport: WebTransport; calls: string[] } {
  const calls: string[] = [];
  const transport: WebTransport = {
    async request(req: WebTransportRequest): Promise<WebTransportResponse> {
      const { pathname } = req.url;
      calls.push(pathname);
      if (throwOn.includes(pathname)) {
        const err: any = new Error('socket hang up');
        err.code = 'ECONNRESET';
        throw err;
      }
      const route = routes[pathname];
      if (!route) {
        const err: any = new Error(`unexpected ${req.url.href}`);
        err.code = 'ENOTFOUND';
        throw err;
      }
      const body = Buffer.from(route.body ?? '', 'utf8');
      return {
        status: route.status,
        statusText: String(route.status),
        headers: { 'content-type': 'text/html; charset=utf-8' },
        body,
        truncated: false,
        bytesRead: body.length,
      };
    },
  };
  return { transport, calls };
}

describe('createSearchCacheBackend：查询 / 写入 / 命中', () => {
  let tmp: string;
  let store: WebStore;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'starup-search-cache-backend-'));
    store = new WebStore(tmp);
  });

  afterEach(() => {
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
  });

  test('saveCache 落库条目与结果项；lookupCache 只返回有效项（rank 顺序、source 兜底 provider）', () => {
    const backend = createSearchCacheBackend(store);
    const entryId = backend.saveCache(
      {
        query: 'StarUp 缓存',
        provider: 'bing-rss',
        results: [
          { title: 'Alpha', url: 'https://a.example/1', snippet: 'sa', source: 'bing-rss', publishedAt: '2026-01-02' },
          { title: 'Beta', url: 'https://b.example/2', snippet: 'sb', pageText: 'Beta 正文摘录' },
        ],
      },
      NOW
    );
    expect(entryId).toBeTruthy();

    const entry = store.getSearchCacheEntry(entryId) as any;
    expect(entry).toMatchObject({
      query: 'StarUp 缓存',
      provider: 'bing-rss',
      status: 'valid',
      resultCount: 2,
      validCount: 2,
      expiresAt: NOW + 7 * DAY,
    });
    // createdAt / lastVerifiedAt 由 store 用真实时间写入（不复用调用方时钟）
    expect(typeof entry.createdAt).toBe('number');
    expect(typeof entry.lastVerifiedAt).toBe('number');
    expect(entry.cacheKey).toBeUndefined(); // 摘要类型不含 cacheKey，按缓存键查询走 getSearchCacheEntryByKey

    const items = store.getSearchCacheItems(entryId);
    expect(items.map((i) => [i.rank, i.source, i.publishedAt])).toEqual([
      [0, 'bing-rss', '2026-01-02'],
      [1, 'bing-rss', null],
    ]);
    // pageText 落到 dataDir/search-cache；仅存相对路径
    expect(items[1].bodyFile).toBeTruthy();
    expect(fs.existsSync(path.join(tmp, 'search-cache', items[1].bodyFile as string))).toBe(true);
    // 保存时不预置内容哈希（摘录文本与复验抓到的原始 HTML 不可比）
    expect(items.map((i) => i.contentHash)).toEqual([null, null]);

    // 归一化后的等价查询命中同一条目
    const hit = backend.lookupCache({ query: '  starup   缓存/ ' }, NOW + 1000);
    expect(hit).toMatchObject({ entryId, createdAt: entry.createdAt, lastVerifiedAt: entry.lastVerifiedAt });
    expect(hit?.results.map((r) => r.url)).toEqual(['https://a.example/1', 'https://b.example/2']);
    expect(hit?.results[0]).toMatchObject({ title: 'Alpha', snippet: 'sa', publishedAt: '2026-01-02', source: 'bing-rss' });
    expect(hit?.results[1].publishedAt).toBeUndefined();

    // 一项失效后不再出现在命中结果；全部失效则整条未命中
    store.setSearchCacheItemStatus(items[0].id, 'dead', NOW + 2000);
    expect(backend.lookupCache({ query: 'StarUp 缓存' }, NOW + 2000)?.results.map((r) => r.url)).toEqual([
      'https://b.example/2',
    ]);
    store.setSearchCacheItemStatus(items[1].id, 'changed', NOW + 2000);
    expect(backend.lookupCache({ query: 'StarUp 缓存' }, NOW + 2000)).toBeNull();
  });

  test('过期 / 非 valid 条目不被命中；markCacheHit 记录命中时间；同键再次 saveCache 复用条目并替换结果项', () => {
    const backend = createSearchCacheBackend(store);
    const input = {
      query: 'cache me',
      freshness: 'month',
      provider: 'duckduckgo' as const,
      results: [{ title: 'One', url: 'https://c.example/1', snippet: 's1', source: 'duckduckgo' as const }],
    };
    const entryId = backend.saveCache(input, NOW);
    const entry = store.getSearchCacheEntry(entryId) as any;
    expect(entry.expiresAt).toBe(NOW + 30 * DAY);

    expect(backend.lookupCache({ query: 'cache me', freshness: 'month' }, NOW + 1000)).not.toBeNull();
    // 超过 TTL → 未命中
    expect(backend.lookupCache({ query: 'cache me', freshness: 'month' }, NOW + 31 * DAY)).toBeNull();
    // freshness 参与缓存键
    expect(backend.lookupCache({ query: 'cache me' }, NOW + 1000)).toBeNull();

    expect(backend.markCacheHit(entryId, NOW + 4321)).toBeUndefined();
    expect((store.getSearchCacheEntry(entryId) as any).lastHitAt).toBe(NOW + 4321);

    store.setSearchCacheEntryStatus(entryId, 'stale');
    expect(backend.lookupCache({ query: 'cache me', freshness: 'month' }, NOW + 1000)).toBeNull();
    store.setSearchCacheEntryStatus(entryId, 'manual_invalid');
    expect(backend.lookupCache({ query: 'cache me', freshness: 'month' }, NOW + 1000)).toBeNull();
    store.setSearchCacheEntryStatus(entryId, 'valid');

    // 同键再次写入：复用条目 id，旧结果项被替换
    const again = backend.saveCache(
      {
        query: 'cache me',
        freshness: 'month',
        provider: 'bing-rss',
        results: [
          { title: 'New1', url: 'https://d.example/1', snippet: 'n1', source: 'bing-rss' },
          { title: 'New2', url: 'https://d.example/2', snippet: 'n2', source: 'bing-rss' },
        ],
      },
      NOW + 5000
    );
    expect(again).toBe(entryId);
    const refreshed = store.getSearchCacheEntry(entryId) as any;
    expect(refreshed).toMatchObject({ resultCount: 2, validCount: 2, provider: 'bing-rss', status: 'valid' });
    expect(refreshed.expiresAt).toBe(NOW + 5000 + 30 * DAY);
    expect(store.getSearchCacheEntryByKey(cacheKeyFor({ query: 'cache me', freshness: 'month' }))?.id).toBe(entryId);
  });

  test('freshness=day/week 的 TTL 为 0：不落库（不写入立即过期的垃圾条目）', () => {
    const backend = createSearchCacheBackend(store);
    for (const freshness of ['day', 'week']) {
      const entryId = backend.saveCache(
        {
          query: `no cache ${freshness}`,
          freshness,
          provider: 'bing-rss',
          results: [{ title: 'X', url: 'https://x.example/1', snippet: 'x', source: 'bing-rss' }],
        },
        NOW
      );
      expect(entryId).toBe('');
      expect(backend.lookupCache({ query: `no cache ${freshness}`, freshness }, NOW + 1)).toBeNull();
      expect(store.getSearchCacheEntryByKey(cacheKeyFor({ query: `no cache ${freshness}`, freshness }))).toBeNull();
    }
    expect(store.countSearchCacheEntries({})).toBe(0);
  });
});

describe('revalidateSearchCacheEntry：结果项复验与条目汇总', () => {
  let tmp: string;
  let store: WebStore;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'starup-search-cache-revalidate-'));
    store = new WebStore(tmp);
  });

  afterEach(() => {
    try {
      store.close();
    } catch {
      /* ignore */
    }
    try {
      fs.rmSync(tmp, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  });

  const STABLE_BODY = '<html><body>stable content</body></html>';

  function seedEntry(query: string, items: Parameters<WebStore['insertSearchCacheItems']>[1]) {
    const { entry } = store.upsertSearchCacheEntry({
      cacheKey: cacheKeyFor({ query }),
      query,
      provider: 'bing-rss',
      expiresAt: NOW + 7 * DAY,
    });
    store.insertSearchCacheItems(entry.id, items);
    return entry.id;
  }

  test('404→dead、内容变化→changed、一致→valid、网络错误→unverified；手动失效项跳过', async () => {
    const entryId = seedEntry('revalidate mix', [
      { rank: 0, title: 'gone', url: 'https://a.example/gone', snippet: '', source: 'bing-rss', contentHash: 'stale-hash' },
      { rank: 1, title: 'changed', url: 'https://a.example/changed', snippet: '', source: 'bing-rss', contentHash: sha256Prefix('old body') },
      { rank: 2, title: 'same', url: 'https://a.example/same', snippet: '', source: 'bing-rss', contentHash: sha256Prefix(STABLE_BODY) },
      { rank: 3, title: 'neterr', url: 'https://a.example/neterr', snippet: '', source: 'bing-rss', contentHash: null },
      { rank: 4, title: 'manual', url: 'https://a.example/manual', snippet: '', source: 'bing-rss', status: 'manual_invalid' },
    ]);
    const { transport, calls } = makeFakeTransport(
      {
        '/gone': { status: 404, body: 'not found' },
        '/changed': { status: 200, body: '<html><body>brand new content</body></html>' },
        '/same': { status: 200, body: STABLE_BODY },
      },
      ['/neterr']
    );
    const checkedAt = NOW + 60_000;
    const detail = await revalidateSearchCacheEntry(store, entryId, {
      resolver: publicResolver,
      transport,
      now: () => checkedAt,
    });
    expect(detail).not.toBeNull();
    const items = detail!.items;
    expect(items.map((i) => i.title)).toEqual(['gone', 'changed', 'same', 'neterr', 'manual']);
    expect(items.map((i) => i.status)).toEqual(['dead', 'changed', 'valid', 'unverified', 'manual_invalid']);
    // 每项都带上了本次复验时间；手动失效项不参与复验（时间与状态保持原样）
    expect(items.slice(0, 4).map((i) => i.lastCheckedAt)).toEqual([checkedAt, checkedAt, checkedAt, checkedAt]);
    expect(items[4].lastCheckedAt).toBeNull();
    expect(calls).not.toContain('/manual');
    expect(calls.sort()).toEqual(['/changed', '/gone', '/neterr', '/same']);
    // 非 2xx 的项保留上一次哈希，不写入本次响应体哈希
    expect(items[0].contentHash).toBe('stale-hash');
    // 2xx 且内容变化：哈希更新为新内容哈希
    expect(items[1].contentHash).toBe(sha256Prefix('<html><body>brand new content</body></html>'));
    expect(items[2].contentHash).toBe(sha256Prefix(STABLE_BODY));
    // 网络错误：没有可比内容，哈希保持为空
    expect(items[3].contentHash).toBeNull();

    // 条目汇总：1 条有效 → status valid，lastVerifiedAt 更新，resultCount/validCount 重算
    expect(detail!.entry).toMatchObject({
      id: entryId,
      status: 'valid',
      resultCount: 5,
      validCount: 1,
      lastVerifiedAt: checkedAt,
    });
  });

  test('全部结果项失效 → 条目状态汇总为 stale', async () => {
    const entryId = seedEntry('revalidate all dead', [
      { rank: 0, title: 'gone1', url: 'https://a.example/404-a', snippet: '', source: 'bing-rss' },
      { rank: 1, title: 'gone2', url: 'https://a.example/410-b', snippet: '', source: 'bing-rss' },
    ]);
    const { transport } = makeFakeTransport({
      '/404-a': { status: 404, body: 'gone' },
      '/410-b': { status: 410, body: 'deleted' },
    });
    const detail = await revalidateSearchCacheEntry(store, entryId, {
      resolver: publicResolver,
      transport,
      now: () => NOW + 10,
    });
    expect(detail!.items.map((i) => i.status)).toEqual(['dead', 'dead']);
    expect(detail!.entry).toMatchObject({ status: 'stale', validCount: 0, resultCount: 2, lastVerifiedAt: NOW + 10 });
  });

  test('条目不存在返回 null；手动失效条目复验后仍保持 manual_invalid', async () => {
    expect(await revalidateSearchCacheEntry(store, 'no-such-entry')).toBeNull();

    const entryId = seedEntry('revalidate manual', [
      { rank: 0, title: 'same', url: 'https://a.example/same', snippet: '', source: 'bing-rss', contentHash: sha256Prefix(STABLE_BODY) },
    ]);
    store.setSearchCacheEntryStatus(entryId, 'manual_invalid');
    const { transport } = makeFakeTransport({ '/same': { status: 200, body: STABLE_BODY } });
    const detail = await revalidateSearchCacheEntry(store, entryId, {
      resolver: publicResolver,
      transport,
      now: () => NOW + 20,
    });
    // 条目级手动失效不会因复验被自动复活，但项状态与校验时间仍会更新
    expect(detail!.entry).toMatchObject({ status: 'manual_invalid', validCount: 1, lastVerifiedAt: NOW + 20 });
    expect(detail!.items[0]).toMatchObject({ status: 'valid', lastCheckedAt: NOW + 20 });
  });

  test('复核沿用配置的 proxyUrl：请求经代理出站，而不是直连目标站点', async () => {
    const entryId = seedEntry('revalidate via proxy', [
      { rank: 0, title: 'proxied', url: 'https://a.example/proxied', snippet: '', source: 'bing-rss' },
    ]);
    const seen: Array<{ proxy?: { host: string; port: number } }> = [];
    const transport: WebTransport = {
      async request(req) {
        seen.push({ proxy: req.proxy });
        const body = Buffer.from('hello proxied', 'utf8');
        return {
          status: 200,
          statusText: '200',
          headers: { 'content-type': 'text/html; charset=utf-8' },
          body,
          truncated: false,
          bytesRead: body.length,
        };
      },
    };
    const detail = await revalidateSearchCacheEntry(store, entryId, {
      resolver: publicResolver,
      transport,
      proxyUrl: 'http://127.0.0.1:7890',
      now: () => NOW + 30,
    });
    expect(detail!.items[0].status).toBe('valid');
    expect(seen).toHaveLength(1);
    expect(seen[0].proxy).toMatchObject({ host: '127.0.0.1', port: 7890 });
  });

  test('loadSearchCacheDetail 返回条目与结果项；不存在返回 null', () => {
    const entryId = seedEntry('detail me', [
      { rank: 0, title: 'd1', url: 'https://d.example/1', snippet: 's', source: 'bing-rss' },
    ]);
    const detail = loadSearchCacheDetail(store, entryId);
    expect(detail!.entry.query).toBe('detail me');
    expect(detail!.items).toHaveLength(1);
    expect(loadSearchCacheDetail(store, 'missing')).toBeNull();
  });
});

describe('搜索缓存 HTTP 接口（/api/search-cache 与 /api/web-search/engines）', () => {
  let tmpBase = '';
  let srv: RunningWebServer;

  beforeAll(async () => {
    tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'starup-search-cache-api-'));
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

  function seed(query: string, items: Parameters<WebStore['insertSearchCacheItems']>[1]) {
    const { entry } = srv.store.upsertSearchCacheEntry({
      cacheKey: cacheKeyFor({ query }),
      query,
      provider: 'bing-rss',
      expiresAt: Date.now() + 7 * DAY,
    });
    srv.store.insertSearchCacheItems(entry.id, items);
    return entry.id;
  }

  test('引擎健康接口返回各引擎快照；列表 / 详情 / 404 均 no-store', async () => {
    const engines = await call('GET', '/api/web-search/engines');
    expect(engines.status).toBe(200);
    expect(engines.cacheControl).toBe('no-store');
    expect(Array.isArray(engines.body.engines)).toBe(true);
    expect(engines.body.engines.length).toBeGreaterThanOrEqual(3);
    expect(typeof engines.body.generatedAt).toBe('number');
    expect(engines.body.engines.map((e: any) => e.engine)).toContain('bing-rss');

    const entryId = seed('api list query', [
      { rank: 0, title: '接口 alpha', url: 'https://api.example/1', snippet: '接口摘要', source: 'bing-rss' },
      { rank: 1, title: '接口 beta', url: 'https://api.example/2', snippet: '接口摘要 2', source: 'bing-rss' },
    ]);

    const list = await call('GET', '/api/search-cache?query=api%20list');
    expect(list.status).toBe(200);
    expect(list.cacheControl).toBe('no-store');
    expect(list.body.total).toBe(1);
    expect(list.body.entries).toHaveLength(1);
    expect(list.body.entries[0]).toMatchObject({ id: entryId, query: 'api list query', resultCount: 2, validCount: 2, status: 'valid' });

    const filtered = await call('GET', '/api/search-cache?status=stale');
    expect(filtered.body.total).toBe(0);
    const badStatus = await call('GET', '/api/search-cache?status=bogus');
    expect(badStatus.status).toBe(400);

    const detail = await call('GET', `/api/search-cache/${entryId}`);
    expect(detail.status).toBe(200);
    expect(detail.cacheControl).toBe('no-store');
    expect(detail.body.entry.id).toBe(entryId);
    expect(detail.body.items.map((i: any) => i.title)).toEqual(['接口 alpha', '接口 beta']);

    const missing = await call('GET', '/api/search-cache/no-such-entry');
    expect(missing.status).toBe(404);
    expect(String(missing.body.error)).toContain('不存在');
  });

  test('手动失效 / 恢复条目与结果项；非法 status 400；删除返回 deleted', async () => {
    const entryId = seed('api status query', [
      { rank: 0, title: '项一', url: 'https://s.example/1', snippet: 's1', source: 'bing-rss' },
      { rank: 1, title: '项二', url: 'https://s.example/2', snippet: 's2', source: 'bing-rss' },
    ]);
    const items = srv.store.getSearchCacheItems(entryId);

    const badBody = await call('POST', `/api/search-cache/${entryId}/status`, { status: 'dead' });
    expect(badBody.status).toBe(400);
    const noEntry = await call('POST', '/api/search-cache/missing-entry/status', { status: 'manual_invalid' });
    expect(noEntry.status).toBe(404);

    const invalidated = await call('POST', `/api/search-cache/${entryId}/status`, { status: 'manual_invalid' });
    expect(invalidated.status).toBe(200);
    expect(invalidated.body.entry.status).toBe('manual_invalid');
    const restored = await call('POST', `/api/search-cache/${entryId}/status`, { status: 'valid' });
    expect(restored.body.entry.status).toBe('valid');

    // 结果项手动失效：返回所属条目详情，validCount 随之减少
    const itemBad = await call('POST', `/api/search-cache/items/${items[0].id}/status`, { status: 'dead' });
    expect(itemBad.status).toBe(400);
    const itemOk = await call('POST', `/api/search-cache/items/${items[0].id}/status`, { status: 'manual_invalid' });
    expect(itemOk.status).toBe(200);
    expect(itemOk.body.entry.id).toBe(entryId);
    expect(itemOk.body.entry.validCount).toBe(1);
    expect(itemOk.body.items.map((i: any) => i.status)).toEqual(['manual_invalid', 'valid']);
    const itemMissing = await call('POST', '/api/search-cache/items/no-such-item/status', { status: 'valid' });
    expect(itemMissing.status).toBe(404);

    // 无结果项的条目可直接复验：validCount=0 → 条目汇总为 stale（不发任何网络请求）
    const emptyId = seed('api revalidate empty', []);
    const revalidated = await call('POST', `/api/search-cache/${emptyId}/revalidate`);
    expect(revalidated.status).toBe(200);
    expect(revalidated.body.entry).toMatchObject({ id: emptyId, status: 'stale', validCount: 0 });
    expect(typeof revalidated.body.entry.lastVerifiedAt).toBe('number');
    const revalidateMissing = await call('POST', '/api/search-cache/missing-entry/revalidate');
    expect(revalidateMissing.status).toBe(404);

    const del = await call('DELETE', `/api/search-cache/${entryId}`);
    expect(del.status).toBe(200);
    expect(del.body).toEqual({ deleted: true });
    expect((await call('GET', `/api/search-cache/${entryId}`)).status).toBe(404);
    const delAgain = await call('DELETE', `/api/search-cache/${entryId}`);
    expect(delAgain.body).toEqual({ deleted: false });
  });
});
