import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { WebStore } from '../store';
import {
  buildFtsQuery,
  buildLikePattern,
  cacheKeyFor,
  decideItemStatus,
  isEntryUsable,
  normalizeFreshness,
  normalizeSearchQuery,
  ttlMsFor,
} from '../searchCache';

const DAY = 24 * 60 * 60 * 1000;

describe('联网搜索本地缓存：WebStore 表与方法', () => {
  let tmp: string;
  let store: WebStore;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'starup-search-cache-'));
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

  const rawDb = (): DatabaseSync => new DatabaseSync(store.dbPath);

  test('建表：entries / items / FTS5 虚拟表均存在，cache_key 唯一', () => {
    const db = rawDb();
    try {
      const names = (
        db.prepare("SELECT name FROM sqlite_master WHERE type IN ('table') AND name LIKE 'search_cache_%'").all() as Array<{
          name: string;
        }>
      ).map((r) => r.name);
      expect(names).toEqual(
        expect.arrayContaining(['search_cache_entries', 'search_cache_items', 'search_cache_fts'])
      );
      const now = Date.now();
      const a = store.upsertSearchCacheEntry({ cacheKey: 'k-1', query: 'q', provider: 'bing-rss', expiresAt: now + DAY });
      expect(a.created).toBe(true);
      expect(a.entry.id).toBeTruthy();
      // 直接塞重复 cache_key 必须被 UNIQUE 约束拒绝
      expect(() =>
        db
          .prepare(
            "INSERT INTO search_cache_entries (id, cache_key, query, provider, created_at, expires_at) VALUES ('dup', 'k-1', 'q', 'bing-rss', 1, 2)"
          )
          .run()
      ).toThrow();
    } finally {
      db.close();
    }
  });

  test('upsert 去重：同 cacheKey 复用 id，更新字段并替换旧 items 与正文文件', () => {
    const now = Date.now();
    const first = store.upsertSearchCacheEntry({
      cacheKey: 'sc1:abc',
      query: 'StarUp 缓存',
      site: 'docs.example.com',
      freshness: 'month',
      provider: 'bing-rss',
      expiresAt: now + 30 * DAY,
    });
    expect(first.created).toBe(true);
    expect(first.entry.status).toBe('valid');
    expect(first.entry.resultCount).toBe(0);

    store.insertSearchCacheItems(first.entry.id, [
      { rank: 0, title: '旧标题 alpha', url: 'https://a.example/1', snippet: '旧摘要', body: '旧正文' },
      { rank: 1, title: '旧标题 beta', url: 'https://a.example/2', snippet: '旧摘要 2', body: '旧正文 2' },
    ]);
    const oldItems = store.getSearchCacheItems(first.entry.id);
    expect(oldItems).toHaveLength(2);
    const oldBody = oldItems[0].bodyFile as string;
    const oldAbs = path.join(tmp, 'search-cache', oldBody);
    expect(fs.existsSync(oldAbs)).toBe(true);
    expect(store.getSearchCacheEntry(first.entry.id)?.resultCount).toBe(2);
    expect(store.getSearchCacheEntry(first.entry.id)?.validCount).toBe(2);

    const second = store.upsertSearchCacheEntry({
      cacheKey: 'sc1:abc',
      query: 'StarUp 缓存 新版',
      provider: 'brave',
      expiresAt: now + 60 * DAY,
    });
    expect(second.created).toBe(false);
    expect(second.entry.id).toBe(first.entry.id);
    expect(second.entry.query).toBe('StarUp 缓存 新版');
    expect(second.entry.provider).toBe('brave');
    expect(second.entry.site).toBeNull();
    expect(second.entry.expiresAt).toBe(now + 60 * DAY);
    expect(second.entry.resultCount).toBe(0);
    // 旧 items 已被清空，旧正文文件已被清理
    expect(store.getSearchCacheItems(first.entry.id)).toHaveLength(0);
    expect(fs.existsSync(oldAbs)).toBe(false);
    // 重新插入的新 items 生效
    store.insertSearchCacheItems(first.entry.id, [
      { rank: 0, title: '新标题 gamma', url: 'https://b.example/1', snippet: '新摘要', body: '新正文' },
    ]);
    expect(store.getSearchCacheItems(first.entry.id).map((i) => i.title)).toEqual(['新标题 gamma']);
  });

  test('items 与正文文件：相对路径为 <entryId>/<itemId>.txt，正文写入 dataDir/search-cache', () => {
    const now = Date.now();
    const { entry } = store.upsertSearchCacheEntry({
      cacheKey: 'sc1:items',
      query: 'starup 安装',
      provider: 'bing-rss',
      expiresAt: now + DAY,
    });
    const inserted = store.insertSearchCacheItems(entry.id, [
      {
        rank: 0,
        title: 'StarUp 安装指南',
        url: 'https://docs.example.com/install',
        snippet: '使用 npm 安装 starup',
        source: 'bing-rss',
        publishedAt: '2026-01-02',
        contentHash: 'sha256:aaa',
        lastCheckedAt: now,
        body: '完整正文内容',
      },
      { rank: 1, title: '无正文条目', url: 'https://docs.example.com/other', snippet: '无正文' },
    ]);
    expect(inserted).toHaveLength(2);
    const items = store.getSearchCacheItems(entry.id);
    expect(items.map((i) => i.rank)).toEqual([0, 1]);

    const withBody = items[0];
    expect(withBody.entryId).toBe(entry.id);
    expect(withBody.status).toBe('valid');
    expect(withBody.source).toBe('bing-rss');
    expect(withBody.publishedAt).toBe('2026-01-02');
    expect(withBody.contentHash).toBe('sha256:aaa');
    expect(withBody.lastCheckedAt).toBe(now);
    // bodyFile 只存相对路径（不含数据目录绝对路径与 `..`）
    expect(withBody.bodyFile).toBe(`${entry.id}/${withBody.id}.txt`);
    expect(withBody.bodyFile?.includes('..')).toBe(false);
    const abs = path.join(tmp, 'search-cache', withBody.bodyFile as string);
    expect(fs.readFileSync(abs, 'utf8')).toBe('完整正文内容');
    // 无正文 → 不写文件
    expect(items[1].bodyFile).toBeNull();
    // getSearchCacheItem 单查
    expect(store.getSearchCacheItem(withBody.id)?.title).toBe('StarUp 安装指南');
    expect(store.getSearchCacheItem('missing-id')).toBeNull();
  });

  test('查询过滤：FTS + LIKE 命中 query / 标题 / 摘要 / URL，中文短词走 LIKE 回退，状态可过滤', () => {
    const now = Date.now();
    const a = store.upsertSearchCacheEntry({ cacheKey: 'k-a', query: 'starup cache', provider: 'bing-rss', expiresAt: now + DAY });
    store.insertSearchCacheItems(a.entry.id, [
      { title: 'StarUp Cache Design', url: 'https://docs.example.com/cache', snippet: '本地缓存设计说明' },
    ]);
    const b = store.upsertSearchCacheEntry({ cacheKey: 'k-b', query: '联网搜索 缓存', provider: 'bing-rss', expiresAt: now + DAY });
    store.insertSearchCacheItems(b.entry.id, [
      { title: '搜索结果本地缓存', url: 'https://example.org/search', snippet: '缓存条目状态流转' },
    ]);
    const c = store.upsertSearchCacheEntry({ cacheKey: 'k-c', query: '无关查询', provider: 'duckduckgo', expiresAt: now + DAY });
    store.insertSearchCacheItems(c.entry.id, [{ title: '其他内容', url: 'https://other.example/x', snippet: '没有关键词' }]);
    store.setSearchCacheEntryStatus(c.entry.id, 'stale');

    // 英文关键词：命中 query 与标题
    const en = store.listSearchCacheEntries({ query: 'starup' });
    expect(en.map((e) => e.id)).toEqual([a.entry.id]);
    expect(store.countSearchCacheEntries({ query: 'starup' })).toBe(1);

    // 中文命中条目 query / items 摘要
    expect(store.listSearchCacheEntries({ query: '联网搜索' }).map((e) => e.id)).toEqual([b.entry.id]);
    expect(store.listSearchCacheEntries({ query: '状态流转' }).map((e) => e.id)).toEqual([b.entry.id]);

    // URL 片段
    expect(store.listSearchCacheEntries({ query: 'example.org' }).map((e) => e.id)).toEqual([b.entry.id]);

    // 单字短词：FTS 不适用 → LIKE 回退仍可命中
    expect(store.listSearchCacheEntries({ query: '缓' }).map((e) => e.id).sort()).toEqual([a.entry.id, b.entry.id].sort());

    // 状态过滤
    expect(store.listSearchCacheEntries({ status: 'stale' }).map((e) => e.id)).toEqual([c.entry.id]);
    expect(store.countSearchCacheEntries({ status: 'valid' })).toBe(2);
    expect(store.countSearchCacheEntries({ status: 'valid', query: 'starup' })).toBe(1);

    // 无命中
    expect(store.listSearchCacheEntries({ query: '完全不存在的词' })).toEqual([]);
    expect(store.countSearchCacheEntries({ query: '完全不存在的词' })).toBe(0);
    expect(store.countSearchCacheEntries()).toBe(3);

    // limit / offset
    const all = store.listSearchCacheEntries({ limit: 2 });
    expect(all).toHaveLength(2);
    expect(store.listSearchCacheEntries({ limit: 2, offset: 2 })).toHaveLength(1);
  });

  test('状态流转：条目/结果项状态、命中时间与 valid_count 重算', () => {
    const now = Date.now();
    const { entry } = store.upsertSearchCacheEntry({
      cacheKey: 'k-status',
      query: '状态',
      provider: 'bing-rss',
      expiresAt: now + DAY,
    });
    const items = store.insertSearchCacheItems(entry.id, [
      { title: 'A', url: 'https://a.example/1', snippet: 'a' },
      { title: 'B', url: 'https://b.example/2', snippet: 'b' },
    ]);
    expect(store.markSearchCacheHit(entry.id, now + 5)).toBe(true);
    expect(store.getSearchCacheEntry(entry.id)?.lastHitAt).toBe(now + 5);
    expect(store.markSearchCacheHit('missing', now)).toBe(false);

    expect(store.setSearchCacheItemStatus(items[0].id, 'dead', now + 10)).toBe(true);
    expect(store.getSearchCacheItem(items[0].id)?.status).toBe('dead');
    expect(store.getSearchCacheItem(items[0].id)?.lastCheckedAt).toBe(now + 10);
    expect(store.getSearchCacheEntry(entry.id)?.validCount).toBe(1);
    expect(store.getSearchCacheEntry(entry.id)?.resultCount).toBe(2);

    // 不传 at 时不改写 last_checked_at
    expect(store.setSearchCacheItemStatus(items[1].id, 'manual_invalid')).toBe(true);
    expect(store.getSearchCacheItem(items[1].id)?.lastCheckedAt).toBeNull();
    expect(store.getSearchCacheEntry(entry.id)?.validCount).toBe(0);

    expect(store.setSearchCacheEntryStatus(entry.id, 'stale')).toBe(true);
    expect(store.getSearchCacheEntry(entry.id)?.status).toBe('stale');
    expect(isEntryUsable(store.getSearchCacheEntry(entry.id), now + 1)).toBe(false);
    expect(store.setSearchCacheEntryStatus(entry.id, 'valid')).toBe(true);
    expect(isEntryUsable(store.getSearchCacheEntry(entry.id), now + 1)).toBe(true);
    expect(isEntryUsable(store.getSearchCacheEntry(entry.id), now + DAY + 1)).toBe(false);

    expect(() => store.setSearchCacheEntryStatus(entry.id, 'bogus' as never)).toThrow();
    expect(() => store.setSearchCacheItemStatus(items[0].id, 'bogus' as never)).toThrow();
    expect(store.setSearchCacheEntryStatus('missing', 'stale')).toBe(false);
    expect(store.setSearchCacheItemStatus('missing', 'dead')).toBe(false);
    expect(store.getSearchCacheEntry('missing')).toBeNull();
  });

  test('删除条目：连带 items、FTS 行与正文文件一并清理', () => {
    const db = rawDb();
    try {
      const now = Date.now();
      const keep = store.upsertSearchCacheEntry({
        cacheKey: 'k-keep',
        query: 'keep me',
        provider: 'bing-rss',
        expiresAt: now + DAY,
      });
      store.insertSearchCacheItems(keep.entry.id, [
        { title: '保留条目', url: 'https://keep.example/1', snippet: 'keep' },
      ]);
      const target = store.upsertSearchCacheEntry({
        cacheKey: 'k-del',
        query: 'delete target',
        provider: 'bing-rss',
        expiresAt: now + DAY,
      });
      const items = store.insertSearchCacheItems(target.entry.id, [
        { title: 'Delete Target Alpha', url: 'https://del.example/1', snippet: '待删除 alpha', body: '正文一' },
        { title: 'Delete Target Beta', url: 'https://del.example/2', snippet: '待删除 beta', body: '正文二' },
      ]);
      const dir = path.join(tmp, 'search-cache', target.entry.id);
      expect(fs.existsSync(dir)).toBe(true);
      expect(items[0].bodyFile).toBeTruthy();
      const countFts = (entryId: string): number =>
        (db.prepare('SELECT COUNT(*) AS n FROM search_cache_fts WHERE entry_id = ?').get(entryId) as { n: number }).n;
      expect(countFts(target.entry.id)).toBe(2);

      expect(store.deleteSearchCacheEntry(target.entry.id)).toBe(true);
      expect(store.getSearchCacheEntry(target.entry.id)).toBeNull();
      expect(store.getSearchCacheItems(target.entry.id)).toEqual([]);
      expect(store.getSearchCacheItem(items[0].id)).toBeNull();
      // 正文目录整目录删除
      expect(fs.existsSync(dir)).toBe(false);
      // FTS 行同步删除，且不再被检索命中
      expect(countFts(target.entry.id)).toBe(0);
      expect(store.listSearchCacheEntries({ query: 'Delete Target Alpha' })).toEqual([]);
      // 其它条目不受影响
      expect(store.listSearchCacheEntries({ query: 'keep me' }).map((e) => e.id)).toEqual([keep.entry.id]);
      // 重复删除返回 false
      expect(store.deleteSearchCacheEntry(target.entry.id)).toBe(false);
      expect(store.deleteSearchCacheEntry('not-exist')).toBe(false);
    } finally {
      db.close();
    }
  });

  test('路径越界校验：恶意 item id 不会写到 search-cache 目录之外', () => {
    const now = Date.now();
    const { entry } = store.upsertSearchCacheEntry({
      cacheKey: 'k-safe',
      query: 'safe',
      provider: 'bing-rss',
      expiresAt: now + DAY,
    });
    const inserted = store.insertSearchCacheItems(entry.id, [
      { id: '../../escape', title: 'evil', url: 'https://evil.example/', snippet: 'x', body: '越界正文' },
    ]);
    expect(inserted[0].id).not.toBe('../../escape');
    const bodyFile = inserted[0].bodyFile as string;
    expect(bodyFile.startsWith(`${entry.id}/`)).toBe(true);
    expect(bodyFile.includes('..')).toBe(false);
    expect(fs.existsSync(path.join(tmp, 'search-cache', bodyFile))).toBe(true);
    expect(fs.existsSync(path.join(tmp, 'escape.txt'))).toBe(false);
  });
});

describe('searchCache 纯函数：cacheKey / TTL / 状态判定 / FTS 与 LIKE 构造', () => {
  test('查询归一化与 cacheKey 稳定性', () => {
    expect(normalizeSearchQuery('  NPM   安装/ ')).toBe('npm 安装');
    expect(normalizeSearchQuery('StarUp///')).toBe('starup');
    expect(normalizeFreshness('MONTH')).toBe('month');
    expect(normalizeFreshness('decade')).toBeNull();
    expect(normalizeFreshness(undefined)).toBeNull();

    // 大小写、空白、尾斜杠归一化后同键
    const k1 = cacheKeyFor({ query: 'StarUp  Cache/' });
    const k2 = cacheKeyFor({ query: '  starup cache  ' });
    expect(k1).toBe(k2);
    expect(k1).toMatch(/^sc1:[0-9a-f]{40}$/);

    // site / freshness 参与键值
    expect(cacheKeyFor({ query: 'starup cache', site: 'docs.python.org' })).not.toBe(k1);
    expect(cacheKeyFor({ query: 'starup cache', freshness: 'month' })).not.toBe(k1);
    // 非法 freshness / 空 site 视同未指定
    expect(cacheKeyFor({ query: 'starup cache', freshness: 'bogus', site: '' })).toBe(k1);
    // site 归一化：大小写与尾斜杠
    expect(cacheKeyFor({ query: 'q', site: 'Docs.Example.com/' })).toBe(cacheKeyFor({ query: 'q', site: 'docs.example.com' }));
    // 非法 freshness 归一化后与 month 不同
    expect(cacheKeyFor({ query: 'q', freshness: 'month' })).not.toBe(cacheKeyFor({ query: 'q', freshness: 'bogus' }));
  });

  test('ttlMsFor：分层 TTL，day/week 返回 0 表示不缓存', () => {
    expect(ttlMsFor()).toBe(7 * DAY);
    expect(ttlMsFor(null)).toBe(7 * DAY);
    expect(ttlMsFor('bogus')).toBe(7 * DAY);
    expect(ttlMsFor('day')).toBe(0);
    expect(ttlMsFor('week')).toBe(0);
    expect(ttlMsFor('month')).toBe(30 * DAY);
    expect(ttlMsFor('MONTH')).toBe(30 * DAY);
    expect(ttlMsFor('year')).toBe(180 * DAY);
  });

  test('isEntryUsable：仅 valid 且 now < expiresAt 可用', () => {
    expect(isEntryUsable({ status: 'valid', expiresAt: 1000 }, 999)).toBe(true);
    expect(isEntryUsable({ status: 'valid', expiresAt: 1000 }, 1000)).toBe(false);
    expect(isEntryUsable({ status: 'stale', expiresAt: 1000 }, 1)).toBe(false);
    expect(isEntryUsable({ status: 'manual_invalid', expiresAt: 1000 }, 1)).toBe(false);
    expect(isEntryUsable({ status: 'valid', expiresAt: 0 }, 1)).toBe(false);
    expect(isEntryUsable(null, 1)).toBe(false);
  });

  test('decideItemStatus：404/410/451 → dead，hash 变化 → changed，网络错误 → unverified，manual_invalid 保持', () => {
    expect(decideItemStatus({ prevStatus: 'valid', httpStatus: 404 })).toBe('dead');
    expect(decideItemStatus({ prevStatus: 'valid', httpStatus: 410 })).toBe('dead');
    expect(decideItemStatus({ prevStatus: 'valid', httpStatus: 451 })).toBe('dead');
    expect(decideItemStatus({ prevStatus: 'valid', httpStatus: 200, contentHash: 'b', prevHash: 'a' })).toBe('changed');
    expect(decideItemStatus({ prevStatus: 'changed', httpStatus: 200, contentHash: 'a', prevHash: 'a' })).toBe('valid');
    expect(decideItemStatus({ prevStatus: 'valid', error: new Error('ETIMEDOUT') })).toBe('unverified');
    expect(decideItemStatus({ prevStatus: 'dead', error: 'network' })).toBe('unverified');
    expect(decideItemStatus({ prevStatus: 'valid', httpStatus: 503 })).toBe('unverified');
    expect(decideItemStatus({ prevStatus: 'valid', httpStatus: 200, contentHash: 'a', prevHash: 'a' })).toBe('valid');
    expect(decideItemStatus({ prevStatus: 'valid', httpStatus: 200 })).toBe('valid');
    // 用户手动失效不自动复活
    expect(decideItemStatus({ prevStatus: 'manual_invalid', httpStatus: 200, contentHash: 'x', prevHash: 'y' })).toBe(
      'manual_invalid'
    );
    expect(decideItemStatus({ prevStatus: 'manual_invalid', httpStatus: 404 })).toBe('manual_invalid');
  });

  test('buildFtsQuery：安全转义 FTS5 语法，短词返回 null 回退 LIKE', () => {
    expect(buildFtsQuery('starup cache')).toBe('"starup"* "cache"*');
    expect(buildFtsQuery('  StarUp   Cache/ ')).toBe('"starup"* "cache"*');
    // 双引号不在词字符内：按分隔符切分后分别加引号，不会破坏 FTS 语法
    expect(buildFtsQuery('ab"cd')).toBe('"ab" "cd"');
    // FTS 运算符按普通词处理（全被引号包成短语）
    expect(buildFtsQuery('foo OR bar AND NOT baz')).toBe('"foo"* "or" "bar"* "and"* "not"* "baz"*');
    // 空串 / 全单字短词不生成 FTS 查询（调用方走 LIKE 回退）
    expect(buildFtsQuery('')).toBeNull();
    expect(buildFtsQuery('   ')).toBeNull();
    expect(buildFtsQuery(' 缓 ')).toBeNull();
    // 中英文混合
    expect(buildFtsQuery('starup 缓存')).toBe('"starup"* "缓存"');
  });

  test('buildLikePattern：转义 LIKE 通配符与反斜杠', () => {
    expect(buildLikePattern('StarUp')).toBe('%starup%');
    expect(buildLikePattern('50% off_now')).toBe('%50\\% off\\_now%');
    expect(buildLikePattern('c:\\path')).toBe('%c:\\\\path%');
    expect(buildLikePattern('  ')).toBe('%%');
  });
});
