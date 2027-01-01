/**
 * 知识库后端接线测试（web 搜索 → 知识库适配 / 文档复验 / HTTP 接口）：
 * - `createKnowledgeCacheBackend`：lookup / save / hit、按规范化 URL 去重的文档、查询缓存有效性判定；
 * - `revalidateKnowledgeDocument`：404→dead、内容 hash 变化→changed、网络错误→unverified、
 *   手动失效不复活、引用查询的 valid_count 与 last_verified_at 联动；
 * - HTTP 路由：/api/web-search/engines、/api/knowledge 列表 / 详情 / 复验 / 手动失效 / 删除。
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { WebStore } from '../store';
import { cacheKeyFor } from '../knowledge';
import {
  KNOWLEDGE_HASH_PREFIX_BYTES,
  createKnowledgeCacheBackend,
  loadKnowledgeDetail,
  revalidateKnowledgeDocument,
} from '../knowledgeBackend';
import { startWebServer, type RunningWebServer } from '../server';
import type { Resolver, WebTransport, WebTransportRequest, WebTransportResponse } from '../webSearch';

jest.setTimeout(30000);

const DAY = 24 * 60 * 60 * 1000;
const NOW = 1_800_000_000_000;

/** 公网解析结果（离线测试不触发真实 DNS）。 */
const publicResolver: Resolver = async () => [{ address: '93.184.216.34', family: 4 }];

function sha256Prefix(input: string | Buffer): string {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input, 'utf8');
  const prefix = KNOWLEDGE_HASH_PREFIX_BYTES;
  return createHash('sha256').update(buf.subarray(0, prefix)).digest('hex');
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

function makeStore(prefix = 'starup-knowledge-be-'): { tmp: string; store: WebStore; cleanup: () => void } {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const store = new WebStore(tmp);
  return {
    tmp,
    store,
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

describe('createKnowledgeCacheBackend：查询 / 写入 / 命中', () => {
  test('saveCache 落库查询缓存与 web 文档；lookupCache 只返回有效文档（rank 顺序、source 兜底 provider）', () => {
    const { tmp, store, cleanup } = makeStore();
    try {
      const backend = createKnowledgeCacheBackend(store);
      const queryId = backend.saveCache(
        {
          query: 'StarUp 知识库',
          provider: 'bing-rss',
          results: [
            { title: 'Alpha', url: 'https://a.example/1', snippet: 'sa', source: 'bing-rss', publishedAt: '2026-01-02' },
            { title: 'Beta', url: 'https://b.example/2', snippet: 'sb', pageText: 'Beta 正文摘录 bodywordbeta' },
          ],
        },
        NOW
      );
      expect(queryId).toBeTruthy();

      const query = store.getKnowledgeQuery(queryId) as any;
      expect(query).toMatchObject({
        query: 'StarUp 知识库',
        provider: 'bing-rss',
        status: 'valid',
        resultCount: 2,
        validCount: 2,
        expiresAt: NOW + 7 * DAY,
      });
      // createdAt / lastVerifiedAt 由 store 用真实时间写入（不复用调用方时钟）
      expect(typeof query.createdAt).toBe('number');
      expect(typeof query.lastVerifiedAt).toBe('number');

      const items = store.getKnowledgeQueryItems(queryId);
      expect(items.map((i) => [i.rank, i.source, i.publishedAt])).toEqual([
        [0, 'bing-rss', '2026-01-02'],
        [1, 'bing-rss', null],
      ]);
      // 文档是 web 来源、按规范化 URL 作去重键；pageText 落到 dataDir/knowledge，仅存相对路径
      const betaDoc = store.getKnowledgeDocument(items[1].docId) as any;
      expect(betaDoc).toMatchObject({
        sourceType: 'web',
        sourceRef: 'https://b.example/2',
        url: 'https://b.example/2',
        title: 'Beta',
        snippet: 'sb',
        status: 'valid',
        bodyChars: 'Beta 正文摘录 bodywordbeta'.length,
      });
      expect(betaDoc.bodyFile).toBe(`${betaDoc.id}.txt`);
      expect(fs.existsSync(path.join(tmp, 'knowledge', betaDoc.bodyFile as string))).toBe(true);
      // 保存时不预置内容哈希（摘录文本与复验抓到的原始 HTML 不可比）
      expect(items.map((i) => i.contentHash)).toEqual([null, null]);
      // 正文进 FTS：只出现在正文里的词可检索到
      expect(store.listKnowledgeDocuments({ query: 'bodywordbeta' }).map((d) => d.id)).toEqual([betaDoc.id]);
      expect(store.listKnowledgeDocuments({ sourceType: 'web' }).length).toBe(2);

      // 归一化后的等价查询命中同一条查询缓存
      const hit = backend.lookupCache({ query: '  starup   知识库/ ' }, NOW + 1000);
      expect(hit).toMatchObject({ entryId: queryId, createdAt: query.createdAt, lastVerifiedAt: query.lastVerifiedAt });
      expect(hit?.results.map((r) => r.url)).toEqual(['https://a.example/1', 'https://b.example/2']);
      expect(hit?.results[0]).toMatchObject({
        title: 'Alpha',
        snippet: 'sa',
        publishedAt: '2026-01-02',
        source: 'bing-rss',
      });
      expect(hit?.results[1].publishedAt).toBeUndefined();

      // 文档失效后不再出现在命中结果；全部失效则整条未命中
      store.setKnowledgeDocumentStatus(items[0].docId, 'dead', NOW + 2000);
      expect(backend.lookupCache({ query: 'StarUp 知识库' }, NOW + 2000)?.results.map((r) => r.url)).toEqual([
        'https://b.example/2',
      ]);
      store.setKnowledgeDocumentStatus(items[1].docId, 'changed', NOW + 2000);
      expect(backend.lookupCache({ query: 'StarUp 知识库' }, NOW + 2000)).toBeNull();
    } finally {
      cleanup();
    }
  });

  test('同一 URL 两次入缓存只留一篇知识文档（跨查询共用、去重键规范化），各自 rank 与查询计数正确', () => {
    const { store, cleanup } = makeStore();
    try {
      const backend = createKnowledgeCacheBackend(store);
      const firstId = backend.saveCache(
        {
          query: 'starup 安装',
          provider: 'bing-rss',
          results: [{ title: '安装指南', url: 'https://docs.example.com/install', snippet: 's1', source: 'bing-rss' }],
        },
        NOW
      );
      const secondId = backend.saveCache(
        {
          query: 'starup 安装 教程',
          provider: 'brave-html',
          results: [
            {
              title: '安装指南（另一来源）',
              url: 'https://DOCS.example.com/install/?utm_source=brave#top',
              snippet: 's2',
              source: 'brave-html',
            },
            { title: '其他', url: 'https://other.example/x', snippet: 's3', source: 'brave-html' },
          ],
        },
        NOW + 10
      );
      expect(store.countKnowledgeDocuments({ sourceType: 'web' })).toBe(2);
      const firstItems = store.getKnowledgeQueryItems(firstId);
      const secondItems = store.getKnowledgeQueryItems(secondId);
      expect(firstItems).toHaveLength(1);
      expect(secondItems.map((i) => i.rank)).toEqual([0, 1]);
      // 规范化 URL 相同 → 同一篇文档
      expect(secondItems[0].docId).toBe(firstItems[0].docId);
      expect(secondItems[0].docId).not.toBe(secondItems[1].docId);
      // 文档只存一份，两个查询各自有自己的展示文本（link 上的 title/snippet）
      expect(firstItems[0].title).toBe('安装指南');
      expect(secondItems[0].title).toBe('安装指南（另一来源）');
      expect(store.getKnowledgeQuery(firstId)).toMatchObject({ resultCount: 1, validCount: 1 });
      expect(store.getKnowledgeQuery(secondId)).toMatchObject({ resultCount: 2, validCount: 2 });
      // 两边的缓存命中都返回同一篇共享文档（URL 取文档层最新写入的原始形态）
      const sharedDoc = store.getKnowledgeDocument(firstItems[0].docId) as any;
      expect(sharedDoc.sourceRef).toBe('https://docs.example.com/install');
      expect(sharedDoc.url).toBe('https://DOCS.example.com/install/?utm_source=brave#top');
      expect(backend.lookupCache({ query: 'starup 安装' }, NOW + 100)?.results.map((r) => r.url)).toEqual([sharedDoc.url]);
      expect(backend.lookupCache({ query: 'starup 安装 教程' }, NOW + 100)?.results).toHaveLength(2);
    } finally {
      cleanup();
    }
  });

  test('过期 / 非 valid 查询缓存不被命中；markCacheHit 记查询命中与文档使用时间；同键再次 saveCache 复用并替换关联', () => {
    const { store, cleanup } = makeStore();
    try {
      const backend = createKnowledgeCacheBackend(store);
      const queryId = backend.saveCache(
        {
          query: 'cache me',
          freshness: 'month',
          provider: 'duckduckgo',
          results: [{ title: 'One', url: 'https://c.example/1', snippet: 's1', source: 'duckduckgo' }],
        },
        NOW
      );
      const query = store.getKnowledgeQuery(queryId) as any;
      expect(query.expiresAt).toBe(NOW + 30 * DAY);

      expect(backend.lookupCache({ query: 'cache me', freshness: 'month' }, NOW + 1000)).not.toBeNull();
      // 超过 TTL → 未命中
      expect(backend.lookupCache({ query: 'cache me', freshness: 'month' }, NOW + 31 * DAY)).toBeNull();
      // freshness 参与缓存键
      expect(backend.lookupCache({ query: 'cache me' }, NOW + 1000)).toBeNull();

      const docId = store.getKnowledgeQueryItems(queryId)[0].docId;
      expect(store.getKnowledgeDocument(docId)?.lastUsedAt).toBe(NOW);
      backend.markCacheHit(queryId, NOW + 4321);
      expect((store.getKnowledgeQuery(queryId) as any).lastHitAt).toBe(NOW + 4321);
      expect(store.getKnowledgeDocument(docId)?.lastUsedAt).toBe(NOW + 4321);

      store.setKnowledgeQueryStatus(queryId, 'stale');
      expect(backend.lookupCache({ query: 'cache me', freshness: 'month' }, NOW + 1000)).toBeNull();
      store.setKnowledgeQueryStatus(queryId, 'manual_invalid');
      expect(backend.lookupCache({ query: 'cache me', freshness: 'month' }, NOW + 1000)).toBeNull();
      store.setKnowledgeQueryStatus(queryId, 'valid');

      // 同键再次写入：复用查询缓存 id，旧关联被替换（文档仍留在知识库）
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
      expect(again).toBe(queryId);
      const refreshed = store.getKnowledgeQuery(queryId) as any;
      expect(refreshed).toMatchObject({ resultCount: 2, validCount: 2, provider: 'bing-rss', status: 'valid' });
      expect(refreshed.expiresAt).toBe(NOW + 5000 + 30 * DAY);
      expect(store.getKnowledgeQueryByKey(cacheKeyFor({ query: 'cache me', freshness: 'month' }))?.id).toBe(queryId);
      expect(store.countKnowledgeDocuments()).toBe(3);
    } finally {
      cleanup();
    }
  });

  test('freshness=day/week 的 TTL 为 0：不落库（不写入立即过期的垃圾条目）', () => {
    const { store, cleanup } = makeStore();
    try {
      const backend = createKnowledgeCacheBackend(store);
      for (const freshness of ['day', 'week']) {
        const queryId = backend.saveCache(
          {
            query: `no cache ${freshness}`,
            freshness,
            provider: 'bing-rss',
            results: [{ title: 'X', url: 'https://x.example/1', snippet: 'x', source: 'bing-rss' }],
          },
          NOW
        );
        expect(queryId).toBe('');
        expect(backend.lookupCache({ query: `no cache ${freshness}`, freshness }, NOW + 1)).toBeNull();
        expect(store.getKnowledgeQueryByKey(cacheKeyFor({ query: `no cache ${freshness}`, freshness }))).toBeNull();
      }
      expect(store.countKnowledgeDocuments()).toBe(0);
    } finally {
      cleanup();
    }
  });
});

interface SeedDoc {
  title: string;
  url: string;
  contentHash?: string | null;
  status?: 'valid' | 'dead' | 'changed' | 'unverified' | 'manual_invalid';
  sourceType?: 'web' | 'file' | 'manual';
  body?: string | null;
}

/** 造一条查询缓存 + 若干文档（web 默认，按 URL 去重）。 */
function seedQuery(store: WebStore, query: string, docs: SeedDoc[]): { queryId: string; docIds: string[] } {
  const { query: q } = store.upsertKnowledgeQuery({
    cacheKey: cacheKeyFor({ query }),
    query,
    provider: 'bing-rss',
    expiresAt: NOW + 7 * DAY,
  });
  const items = store.insertKnowledgeQueryItems(
    q.id,
    docs.map((d, index) => ({
      rank: index,
      doc: {
        sourceType: d.sourceType ?? ('web' as const),
        sourceRef: d.sourceType && d.sourceType !== 'web' ? `${d.sourceType}:${d.title}` : d.url,
        url: d.url,
        title: d.title,
        snippet: '',
        source: 'bing-rss',
        contentHash: d.contentHash ?? null,
        status: d.status,
        body: d.body ?? null,
      },
    }))
  );
  return { queryId: q.id, docIds: items.map((i) => i.docId) };
}

describe('revalidateKnowledgeDocument：文档级复验与查询计数联动', () => {
  const STABLE_BODY = '<html><body>stable content</body></html>';

  test('404→dead、内容变化→changed、一致→valid、网络错误→unverified；手动失效文档跳过', async () => {
    const { store, cleanup } = makeStore('starup-knowledge-revalidate-');
    try {
      const { queryId, docIds } = seedQuery(store, 'revalidate mix', [
        { title: 'gone', url: 'https://a.example/gone', contentHash: 'stale-hash' },
        { title: 'changed', url: 'https://a.example/changed', contentHash: sha256Prefix('old body') },
        { title: 'same', url: 'https://a.example/same', contentHash: sha256Prefix(STABLE_BODY) },
        { title: 'neterr', url: 'https://a.example/neterr', contentHash: null },
        { title: 'manual', url: 'https://a.example/manual', status: 'manual_invalid' },
      ]);
      expect(store.getKnowledgeQuery(queryId)).toMatchObject({ resultCount: 5, validCount: 4 });
      const { transport, calls } = makeFakeTransport(
        {
          '/gone': { status: 404, body: 'not found' },
          '/changed': { status: 200, body: '<html><body>brand new content</body></html>' },
          '/same': { status: 200, body: STABLE_BODY },
        },
        ['/neterr']
      );
      const checkedAt = NOW + 60_000;
      const deps = { resolver: publicResolver, transport, now: () => checkedAt };
      for (const docId of docIds) {
        const detail = await revalidateKnowledgeDocument(store, docId, deps);
        expect(detail).not.toBeNull();
      }

      const status = (i: number) => store.getKnowledgeDocument(docIds[i])?.status;
      expect([0, 1, 2, 3, 4].map(status)).toEqual(['dead', 'changed', 'valid', 'unverified', 'manual_invalid']);
      // 手动失效文档不参与在线复验，状态与校验时间保持原样
      expect(calls).not.toContain('/manual');
      expect(calls.sort()).toEqual(['/changed', '/gone', '/neterr', '/same']);
      expect([0, 1, 2, 3].map((i) => store.getKnowledgeDocument(docIds[i])?.lastCheckedAt)).toEqual([
        checkedAt,
        checkedAt,
        checkedAt,
        checkedAt,
      ]);
      expect(store.getKnowledgeDocument(docIds[4])?.lastCheckedAt).toBeNull();
      // 非 2xx 保留上一次哈希；2xx 且内容变化 → 哈希更新为新内容哈希；网络错误保持空哈希
      expect(store.getKnowledgeDocument(docIds[0])?.contentHash).toBe('stale-hash');
      expect(store.getKnowledgeDocument(docIds[1])?.contentHash).toBe(
        sha256Prefix('<html><body>brand new content</body></html>')
      );
      expect(store.getKnowledgeDocument(docIds[2])?.contentHash).toBe(sha256Prefix(STABLE_BODY));
      expect(store.getKnowledgeDocument(docIds[3])?.contentHash).toBeNull();
      // 引用这些文档的查询缓存：valid_count 重算（只剩 same 有效）与 last_verified_at 更新
      expect(store.getKnowledgeQuery(queryId)).toMatchObject({
        resultCount: 5,
        validCount: 1,
        lastVerifiedAt: checkedAt,
      });
    } finally {
      cleanup();
    }
  });

  test('全部文档失效 → 引用它的查询 validCount 归零（查询状态本身不被改写）', async () => {
    const { store, cleanup } = makeStore('starup-knowledge-revalidate-');
    try {
      const { queryId, docIds } = seedQuery(store, 'revalidate all dead', [
        { title: 'gone1', url: 'https://a.example/404-a' },
        { title: 'gone2', url: 'https://a.example/410-b' },
      ]);
      const { transport } = makeFakeTransport({
        '/404-a': { status: 404, body: 'gone' },
        '/410-b': { status: 410, body: 'deleted' },
      });
      for (const docId of docIds) {
        const detail = await revalidateKnowledgeDocument(store, docId, {
          resolver: publicResolver,
          transport,
          now: () => NOW + 10,
        });
        expect(detail?.document.status).toBe('dead');
        expect(detail?.document.lastCheckedAt).toBe(NOW + 10);
      }
      expect(store.getKnowledgeQuery(queryId)).toMatchObject({
        status: 'valid',
        resultCount: 2,
        validCount: 0,
        lastVerifiedAt: NOW + 10,
      });
    } finally {
      cleanup();
    }
  });

  test('文档不存在返回 null；手动失效与非 web 来源（file/manual）不发在线请求', async () => {
    const { store, cleanup } = makeStore('starup-knowledge-revalidate-');
    try {
      expect(await revalidateKnowledgeDocument(store, 'no-such-doc')).toBeNull();

      const { docIds } = seedQuery(store, 'revalidate skipped', [
        { title: 'manual invalid', url: 'https://a.example/manual', status: 'manual_invalid' },
        { title: 'file doc', url: 'https://a.example/file', sourceType: 'file', body: '附件正文' },
        { title: 'manual doc', url: '', sourceType: 'manual' },
      ]);
      const seen: string[] = [];
      const transport: WebTransport = {
        async request(req) {
          seen.push(req.url.pathname);
          const body = Buffer.from('should not be fetched', 'utf8');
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
      for (const docId of docIds) {
        const detail = await revalidateKnowledgeDocument(store, docId, {
          resolver: publicResolver,
          transport,
          now: () => NOW + 20,
        });
        expect(detail).not.toBeNull();
      }
      expect(seen).toEqual([]);
      expect(store.getKnowledgeDocument(docIds[0])).toMatchObject({ status: 'manual_invalid', lastCheckedAt: null });
      expect(store.getKnowledgeDocument(docIds[1])).toMatchObject({ status: 'valid', lastCheckedAt: null });
    } finally {
      cleanup();
    }
  });

  test('复核沿用配置的 proxyUrl：请求经代理出站，而不是直连目标站点', async () => {
    const { store, cleanup } = makeStore('starup-knowledge-revalidate-');
    try {
      const { docIds } = seedQuery(store, 'revalidate via proxy', [
        { title: 'proxied', url: 'https://a.example/proxied' },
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
      const detail = await revalidateKnowledgeDocument(store, docIds[0], {
        resolver: publicResolver,
        transport,
        proxyUrl: 'http://127.0.0.1:7890',
        now: () => NOW + 30,
      });
      expect(detail?.document.status).toBe('valid');
      expect(detail?.document.lastCheckedAt).toBe(NOW + 30);
      expect(seen).toHaveLength(1);
      expect(seen[0].proxy).toMatchObject({ host: '127.0.0.1', port: 7890 });
    } finally {
      cleanup();
    }
  });

  test('loadKnowledgeDetail 返回文档与正文切片；不存在返回 null', () => {
    const { store, cleanup } = makeStore('starup-knowledge-revalidate-');
    try {
      const { document } = store.upsertKnowledgeDocument({
        sourceType: 'web',
        sourceRef: 'https://detail.example/1',
        url: 'https://detail.example/1',
        title: '详情文档',
        body: 'y'.repeat(5000),
      });
      const detail = loadKnowledgeDetail(store, document.id);
      expect(detail?.document.id).toBe(document.id);
      expect(detail?.totalChars).toBe(5000);
      expect(detail?.body.length).toBe(4000);
      expect(detail?.bodyTruncated).toBe(true);
      const small = store.upsertKnowledgeDocument({
        sourceType: 'manual',
        sourceRef: 'manual:small',
        title: '短正文',
        body: '短正文内容',
      }).document;
      expect(loadKnowledgeDetail(store, small.id)).toMatchObject({
        body: '短正文内容',
        bodyTruncated: false,
        totalChars: 5,
      });
      expect(loadKnowledgeDetail(store, 'missing')).toBeNull();
    } finally {
      cleanup();
    }
  });
});

describe('知识库 HTTP 接口（/api/knowledge 与 /api/web-search/engines）', () => {
  let tmpBase = '';
  let srv: RunningWebServer;

  beforeAll(async () => {
    tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'starup-knowledge-api-'));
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

  test('引擎健康；列表支持关键词（覆盖正文）/ 来源类型 / 状态过滤，详情与 404 均 no-store', async () => {
    const engines = await call('GET', '/api/web-search/engines');
    expect(engines.status).toBe(200);
    expect(engines.cacheControl).toBe('no-store');
    expect(Array.isArray(engines.body.engines)).toBe(true);
    expect(engines.body.engines.length).toBeGreaterThanOrEqual(3);
    expect(typeof engines.body.generatedAt).toBe('number');
    expect(engines.body.engines.map((e: any) => e.engine)).toContain('bing-rss');

    const { docIds } = seedQuery(srv.store, 'api list query', [
      { title: '接口 alpha', url: 'https://api.example/1', body: '正文独有词 apibodyalpha' },
      { title: '接口 beta', url: 'https://api.example/2' },
    ]);

    const list = await call('GET', '/api/knowledge?query=alpha');
    expect(list.status).toBe(200);
    expect(list.cacheControl).toBe('no-store');
    expect(list.body.total).toBe(1);
    expect(list.body.documents).toHaveLength(1);
    expect(list.body.documents[0]).toMatchObject({
      id: docIds[0],
      title: '接口 alpha',
      sourceType: 'web',
      status: 'valid',
    });

    // 只出现在正文 body 的词：FTS 命中
    const byBody = await call('GET', '/api/knowledge?query=apibodyalpha');
    expect(byBody.status).toBe(200);
    expect(byBody.body.documents.map((d: any) => d.id)).toEqual([docIds[0]]);

    // 来源类型 / 状态过滤与非法参数
    const webOnly = await call('GET', '/api/knowledge?sourceType=web');
    expect(webOnly.body.total).toBeGreaterThanOrEqual(2);
    const fileOnly = await call('GET', '/api/knowledge?sourceType=file');
    expect(fileOnly.body.total).toBe(0);
    expect((await call('GET', '/api/knowledge?status=bogus')).status).toBe(400);
    expect((await call('GET', '/api/knowledge?sourceType=bogus')).status).toBe(400);

    const detail = await call('GET', `/api/knowledge/${docIds[0]}`);
    expect(detail.status).toBe(200);
    expect(detail.cacheControl).toBe('no-store');
    expect(detail.body.document.id).toBe(docIds[0]);
    expect(String(detail.body.body)).toContain('apibodyalpha');
    expect(detail.body.bodyTruncated).toBe(false);
    expect(detail.body.totalChars).toBe('正文独有词 apibodyalpha'.length);

    const missing = await call('GET', '/api/knowledge/no-such-doc');
    expect(missing.status).toBe(404);
    expect(String(missing.body.error)).toContain('不存在');
  });

  test('手动失效 / 恢复（联动查询计数）、复验与删除', async () => {
    const { queryId, docIds } = seedQuery(srv.store, 'api status query', [
      { title: '项一', url: 'https://s.example/1' },
      { title: '项二', url: 'https://s.example/2' },
    ]);
    expect(srv.store.getKnowledgeQuery(queryId)).toMatchObject({ resultCount: 2, validCount: 2 });

    expect((await call('POST', `/api/knowledge/${docIds[0]}/status`, { status: 'dead' })).status).toBe(400);
    expect((await call('POST', '/api/knowledge/missing-doc/status', { status: 'manual_invalid' })).status).toBe(404);

    const invalidated = await call('POST', `/api/knowledge/${docIds[0]}/status`, { status: 'manual_invalid' });
    expect(invalidated.status).toBe(200);
    expect(invalidated.cacheControl).toBe('no-store');
    expect(invalidated.body.document).toMatchObject({ id: docIds[0], status: 'manual_invalid' });
    expect(srv.store.getKnowledgeQuery(queryId)?.validCount).toBe(1);

    const restored = await call('POST', `/api/knowledge/${docIds[0]}/status`, { status: 'valid' });
    expect(restored.body.document.status).toBe('valid');
    expect(srv.store.getKnowledgeQuery(queryId)?.validCount).toBe(2);

    // 复验：用「无 URL 的 web 文档」避免真实联网请求
    const offline = srv.store.upsertKnowledgeDocument({
      sourceType: 'web',
      sourceRef: 'web:offline-no-url',
      url: '',
      title: '无链接文档',
    }).document;
    const revalidated = await call('POST', `/api/knowledge/${offline.id}/revalidate`);
    expect(revalidated.status).toBe(200);
    expect(revalidated.cacheControl).toBe('no-store');
    expect(revalidated.body.document.id).toBe(offline.id);
    expect((await call('POST', '/api/knowledge/missing-doc/revalidate')).status).toBe(404);

    const del = await call('DELETE', `/api/knowledge/${docIds[0]}`);
    expect(del.status).toBe(200);
    expect(del.cacheControl).toBe('no-store');
    expect(del.body).toEqual({ deleted: true });
    expect((await call('GET', `/api/knowledge/${docIds[0]}`)).status).toBe(404);
    expect((await call('DELETE', `/api/knowledge/${docIds[0]}`)).body).toEqual({ deleted: false });
    expect(srv.store.getKnowledgeQuery(queryId)).toMatchObject({ resultCount: 1, validCount: 1 });
  });
});

