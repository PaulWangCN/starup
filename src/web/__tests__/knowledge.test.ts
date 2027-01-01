import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { WebStore } from '../store';
import {
  buildFtsQuery,
  buildLikePattern,
  cacheKeyFor,
  canonicalizeUrl,
  decideDocStatus,
  isQueryUsable,
  normalizeFreshness,
  normalizeSearchQuery,
  sliceBody,
  ttlMsFor,
} from '../knowledge';

const DAY = 24 * 60 * 60 * 1000;

function makeStore(prefix = 'starup-knowledge-'): { tmp: string; store: WebStore; cleanup: () => void } {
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

describe('知识库：WebStore 表结构与方法', () => {
  test('建表：knowledge_* 表与 FTS5 存在，旧 search_cache_* 表不存在，唯一约束生效', () => {
    const { store, cleanup } = makeStore();
    const db = new DatabaseSync(store.dbPath);
    try {
      const names = (
        db.prepare("SELECT name FROM sqlite_master WHERE type IN ('table') AND name LIKE 'knowledge_%'").all() as Array<{
          name: string;
        }>
      ).map((r) => r.name);
      expect(names).toEqual(
        expect.arrayContaining(['knowledge_documents', 'knowledge_fts', 'knowledge_queries', 'knowledge_query_items'])
      );
      const legacy = db
        .prepare("SELECT name FROM sqlite_master WHERE type IN ('table') AND name LIKE 'search_cache_%'")
        .all() as Array<{ name: string }>;
      expect(legacy).toEqual([]);
      const now = Date.now();
      const { document, created } = store.upsertKnowledgeDocument({
        sourceType: 'web',
        sourceRef: 'https://dedupe.example/a',
        url: 'https://dedupe.example/a',
        title: 'A',
        expiresAt: now + DAY,
      });
      expect(created).toBe(true);
      expect(document.id).toBeTruthy();
      // (source_type, source_ref) 唯一：直接塞重复引用必须被拒绝
      expect(() =>
        db
          .prepare(
            "INSERT INTO knowledge_documents (id, source_type, source_ref, created_at, updated_at) VALUES ('dup', 'web', 'https://dedupe.example/a', 1, 2)"
          )
          .run()
      ).toThrow();
      // knowledge_queries.cache_key 唯一
      store.upsertKnowledgeQuery({ cacheKey: 'k-1', query: 'q', provider: 'bing-rss', expiresAt: now + DAY });
      expect(() =>
        db
          .prepare(
            "INSERT INTO knowledge_queries (id, cache_key, query, provider, created_at, expires_at) VALUES ('dup2', 'k-1', 'q', 'bing-rss', 1, 2)"
          )
          .run()
      ).toThrow();
    } finally {
      db.close();
      cleanup();
    }
  });

  test('文档 upsert：按 (source_type, source_ref) 去重合并，保留 id 与复验基线，正文与 FTS 同步', () => {
    const { tmp, store, cleanup } = makeStore();
    try {
      const first = store.upsertKnowledgeDocument({
        sourceType: 'web',
        sourceRef: 'https://a.example/doc',
        url: 'https://a.example/doc',
        title: '旧标题',
        snippet: '旧摘要',
        source: 'bing-rss',
        contentHash: 'sha256:keep-me',
        lastCheckedAt: 111,
        body: '第一版正文 tokonealpha',
        origin: { provider: 'bing-rss' },
        expiresAt: Date.now() + DAY,
      });
      expect(first.created).toBe(true);
      expect(first.document.bodyChars).toBe('第一版正文 tokonealpha'.length);
      expect(first.document.bodyFile).toBe(`${first.document.id}.txt`);
      const file = path.join(tmp, 'knowledge', `${first.document.id}.txt`);
      expect(fs.readFileSync(file, 'utf8')).toBe('第一版正文 tokonealpha');
      // 正文进了 FTS：只出现在正文里的词可被搜到
      expect(store.listKnowledgeDocuments({ query: 'tokonealpha' }).map((d) => d.id)).toEqual([first.document.id]);
      expect(store.countKnowledgeDocuments({ query: 'tokonealpha' })).toBe(1);

      // 同一 (source_type, source_ref) 再次 upsert：合并到同一篇文档
      const second = store.upsertKnowledgeDocument({
        sourceType: 'web',
        sourceRef: 'https://a.example/doc',
        url: 'https://a.example/doc',
        title: '新标题',
        snippet: '新摘要',
        source: 'brave',
        body: '第二版正文 tokbetabeta',
        expiresAt: Date.now() + 2 * DAY,
      });
      expect(second.created).toBe(false);
      expect(second.document.id).toBe(first.document.id);
      expect(second.document.title).toBe('新标题');
      expect(second.document.snippet).toBe('新摘要');
      expect(second.document.source).toBe('brave');
      // id / created_at / 复验基线（content_hash 与 last_checked_at）不被重复写入覆盖
      expect(second.document.createdAt).toBe(first.document.createdAt);
      expect(second.document.contentHash).toBe('sha256:keep-me');
      expect(second.document.lastCheckedAt).toBe(111);
      expect(second.document.updatedAt).toBeGreaterThanOrEqual(first.document.updatedAt);
      expect(fs.readFileSync(file, 'utf8')).toBe('第二版正文 tokbetabeta');
      // FTS 已重建：新正文词可搜到，旧正文词搜不到
      expect(store.listKnowledgeDocuments({ query: 'tokbetabeta' }).map((d) => d.id)).toEqual([first.document.id]);
      expect(store.listKnowledgeDocuments({ query: 'tokonealpha' })).toEqual([]);
      expect(store.listKnowledgeDocuments({ query: '新摘要' }).map((d) => d.id)).toEqual([first.document.id]);
    } finally {
      cleanup();
    }
  });

  test('正文 FTS + 子串回退：只出现在 body 的词走 FTS 命中，单字短词走 LIKE 命中标题/摘要/URL', () => {
    const { store, cleanup } = makeStore();
    try {
      const bodyOnly = store.upsertKnowledgeDocument({
        sourceType: 'web',
        sourceRef: 'https://zebra.example/x',
        url: 'https://zebra.example/x',
        title: 'Zebra 文档',
        snippet: '只有摘要',
        body: '正文里独有的词 quokkazebra 以及其他内容',
      }).document;
      const plain = store.upsertKnowledgeDocument({
        sourceType: 'manual',
        sourceRef: 'manual:note-1',
        title: '手工笔记',
        snippet: '缓存条目状态流转说明',
        body: '无关正文',
      }).document;
      // 仅出现在正文的词：LIKE 覆盖不到 title/snippet/url，只能靠 FTS 命中
      expect(store.listKnowledgeDocuments({ query: 'quokkazebra' }).map((d) => d.id)).toEqual([bodyOnly.id]);
      // 中文短语在摘要里：LIKE 回退命中
      expect(store.listKnowledgeDocuments({ query: '状态流转' }).map((d) => d.id)).toEqual([plain.id]);
      // 单字短词：FTS 不适用（buildFtsQuery 返回 null），LIKE 仍命中摘要
      expect(buildFtsQuery('转')).toBeNull();
      expect(store.listKnowledgeDocuments({ query: '转' }).map((d) => d.id)).toEqual([plain.id]);
      // 无命中
      expect(store.countKnowledgeDocuments({ query: '完全不存在的词zzz' })).toBe(0);
    } finally {
      cleanup();
    }
  });

  test('正文文件与 readKnowledgeBody：相对路径 <docId>.txt、越界 id 被拒绝、切片与 truncated', () => {
    const { tmp, store, cleanup } = makeStore();
    try {
      const long = 'x'.repeat(5000);
      const { document } = store.upsertKnowledgeDocument({
        sourceType: 'web',
        sourceRef: 'https://body.example/long',
        url: 'https://body.example/long',
        title: '长正文',
        body: long,
      });
      expect(document.bodyFile).toBe(`${document.id}.txt`);
      expect(document.bodyChars).toBe(5000);
      expect(fs.existsSync(path.join(tmp, 'knowledge', `${document.id}.txt`))).toBe(true);
      // 默认切片 4000 字、truncated
      const head = store.readKnowledgeBody(document.id);
      expect(head).toMatchObject({ totalChars: 5000, offset: 0, length: 4000, truncated: true });
      expect(head?.text.length).toBe(4000);
      // 指定 offset / length
      const tail = store.readKnowledgeBody(document.id, { offset: 4990, length: 100 });
      expect(tail).toMatchObject({ offset: 4990, truncated: false });
      expect(tail?.text.length).toBe(10);
      // 无正文文档：bodyFile 为 null，切片为空串
      const empty = store.upsertKnowledgeDocument({
        sourceType: 'manual',
        sourceRef: 'manual:empty-body',
        title: '无正文',
      }).document;
      expect(empty.bodyFile).toBeNull();
      expect(empty.bodyChars).toBe(0);
      expect(store.readKnowledgeBody(empty.id)).toMatchObject({ text: '', totalChars: 0, truncated: false });
      expect(store.readKnowledgeBody('missing-id')).toBeNull();
      // 恶意显式 id 被拒绝（不会写到 knowledge 目录之外）
      const evil = store.upsertKnowledgeDocument({
        id: '../../escape',
        sourceType: 'web',
        sourceRef: 'https://evil.example/1',
        url: 'https://evil.example/1',
        title: 'evil',
        body: '越界正文',
      }).document;
      expect(evil.id).not.toBe('../../escape');
      expect(String(evil.bodyFile).includes('..')).toBe(false);
      expect(fs.existsSync(path.join(tmp, 'escape.txt'))).toBe(false);
      expect(fs.existsSync(path.join(tmp, 'knowledge', String(evil.bodyFile)))).toBe(true);
    } finally {
      cleanup();
    }
  });

  test('列表过滤与分页：来源类型 / 状态 / 关键词与 limit-offset', () => {
    const { store, cleanup } = makeStore();
    try {
      const web = store.upsertKnowledgeDocument({
        sourceType: 'web',
        sourceRef: 'https://filter.example/1',
        url: 'https://filter.example/1',
        title: 'StarUp 网络文档',
        status: 'valid',
      }).document;
      const file = store.upsertKnowledgeDocument({
        sourceType: 'file',
        sourceRef: 'file:notes/design.md',
        title: '设计说明文件',
        snippet: '来自附件',
        status: 'changed',
      }).document;
      const manual = store.upsertKnowledgeDocument({
        sourceType: 'manual',
        sourceRef: 'manual:note-2',
        title: '手工条目',
        status: 'manual_invalid',
      }).document;

      expect(store.listKnowledgeDocuments({ sourceType: 'file' }).map((d) => d.id)).toEqual([file.id]);
      expect(store.countKnowledgeDocuments({ sourceType: 'web' })).toBe(1);
      expect(store.listKnowledgeDocuments({ status: 'changed' }).map((d) => d.id)).toEqual([file.id]);
      expect(store.listKnowledgeDocuments({ status: 'manual_invalid' }).map((d) => d.id)).toEqual([manual.id]);
      expect(store.listKnowledgeDocuments({ query: 'starup' }).map((d) => d.id)).toEqual([web.id]);
      expect(store.countKnowledgeDocuments({ status: 'valid', query: 'starup' })).toBe(1);
      expect(store.countKnowledgeDocuments()).toBe(3);
      expect(store.listKnowledgeDocuments({ limit: 2 })).toHaveLength(2);
      expect(store.listKnowledgeDocuments({ limit: 2, offset: 2 })).toHaveLength(1);
      // 按 updated_at 倒序：刚写的手工条目在最前
      expect(store.listKnowledgeDocuments({ limit: 1 })[0].id).toBe(manual.id);
    } finally {
      cleanup();
    }
  });

  test('查询缓存与关联项：同一 URL 两次入缓存只留一篇文档，rank 顺序与计数正确', () => {
    const { store, cleanup } = makeStore();
    try {
      const now = Date.now();
      const q1 = store.upsertKnowledgeQuery({
        cacheKey: 'sc1:q1',
        query: 'starup 安装',
        provider: 'bing-rss',
        expiresAt: now + DAY,
      });
      expect(q1.created).toBe(true);
      expect(q1.query.status).toBe('valid');
      const url = 'https://docs.example.com/install';
      const ref = canonicalizeUrl(url);
      const inserted = store.insertKnowledgeQueryItems(q1.query.id, [
        {
          rank: 0,
          doc: {
            sourceType: 'web',
            sourceRef: ref,
            url,
            title: 'StarUp 安装指南',
            snippet: '使用 npm 安装',
            source: 'bing-rss',
            publishedAt: '2026-01-02',
            body: '完整正文内容',
          },
        },
        {
          rank: 1,
          doc: {
            sourceType: 'web',
            sourceRef: canonicalizeUrl('https://docs.example.com/other'),
            url: 'https://docs.example.com/other',
            title: '其他文档',
            snippet: '其他摘要',
            source: 'bing-rss',
          },
        },
      ]);
      expect(inserted).toHaveLength(2);
      const items = store.getKnowledgeQueryItems(q1.query.id);
      expect(items.map((i) => i.rank)).toEqual([0, 1]);
      expect(items[0]).toMatchObject({
        queryId: q1.query.id,
        url,
        title: 'StarUp 安装指南',
        snippet: '使用 npm 安装',
        source: 'bing-rss',
        publishedAt: '2026-01-02',
        sourceType: 'web',
        status: 'valid',
      });
      expect(items[0].bodyFile).toBe(`${items[0].docId}.txt`);
      expect(store.getKnowledgeQuery(q1.query.id)).toMatchObject({ resultCount: 2, validCount: 2 });

      // 第二个查询命中同一 URL（含 utm 跟踪参数与大小写/尾斜杠差异）→ 复用同一篇文档
      const q2 = store.upsertKnowledgeQuery({
        cacheKey: 'sc1:q2',
        query: 'starup 安装 教程',
        provider: 'brave',
        expiresAt: now + DAY,
      });
      const second = store.insertKnowledgeQueryItems(q2.query.id, [
        {
          rank: 0,
          doc: {
            sourceType: 'web',
            sourceRef: canonicalizeUrl('https://DOCS.example.com/install/?utm_source=x#frag'),
            url: 'https://DOCS.example.com/install/?utm_source=x#frag',
            title: 'StarUp 安装指南（重复抓取）',
            source: 'brave',
          },
        },
      ]);
      expect(second[0].docId).toBe(items[0].docId);
      expect(store.countKnowledgeDocuments({ sourceType: 'web' })).toBe(2);
      expect(store.getKnowledgeQueryItems(q2.query.id).map((i) => i.docId)).toEqual([items[0].docId]);
      // 同一查询内重复的 docId 只保留先出现的一条
      const q3 = store.upsertKnowledgeQuery({
        cacheKey: 'sc1:q3',
        query: '重复项',
        provider: 'bing-rss',
        expiresAt: now + DAY,
      });
      store.insertKnowledgeQueryItems(q3.query.id, [
        { docId: items[0].docId, rank: 0, title: '第一次' },
        { docId: items[0].docId, rank: 1, title: '第二次应被忽略' },
      ]);
      const q3Items = store.getKnowledgeQueryItems(q3.query.id);
      expect(q3Items).toHaveLength(1);
      expect(q3Items[0].title).toBe('第一次');
      expect(q3Items[0].rank).toBe(0);

      // 同一 cacheKey 再次 upsert：复用 id，清空旧关联项（文档保留在知识库）
      const again = store.upsertKnowledgeQuery({
        cacheKey: 'sc1:q1',
        query: 'starup 安装 新版',
        provider: 'brave',
        expiresAt: now + 2 * DAY,
      });
      expect(again.created).toBe(false);
      expect(again.query.id).toBe(q1.query.id);
      expect(again.query).toMatchObject({ query: 'starup 安装 新版', provider: 'brave', resultCount: 0, validCount: 0 });
      expect(store.getKnowledgeQueryItems(q1.query.id)).toEqual([]);
      expect(store.countKnowledgeDocuments({ sourceType: 'web' })).toBe(2);
      expect(store.countKnowledgeDocuments()).toBe(2);

      // 不存在的 query / doc
      expect(() => store.insertKnowledgeQueryItems('missing-query', [])).toThrow();
      expect(() => store.insertKnowledgeQueryItems(q1.query.id, [{ docId: 'missing-doc' }])).toThrow();
    } finally {
      cleanup();
    }
  });

  test('状态流转：文档状态联动查询 valid_count，命中 / 使用时间与查询状态方法', () => {
    const { store, cleanup } = makeStore();
    try {
      const now = Date.now();
      const q1 = store.upsertKnowledgeQuery({ cacheKey: 'k-s1', query: '状态一', provider: 'bing-rss', expiresAt: now + DAY }).query;
      const q2 = store.upsertKnowledgeQuery({ cacheKey: 'k-s2', query: '状态二', provider: 'bing-rss', expiresAt: now + DAY }).query;
      const docA = store.upsertKnowledgeDocument({
        sourceType: 'web',
        sourceRef: 'https://s.example/a',
        url: 'https://s.example/a',
        title: 'A',
        body: 'a body',
      }).document;
      const docB = store.upsertKnowledgeDocument({
        sourceType: 'web',
        sourceRef: 'https://s.example/b',
        url: 'https://s.example/b',
        title: 'B',
      }).document;
      // A 被两个查询引用、B 只被 q1 引用
      store.insertKnowledgeQueryItems(q1.id, [{ docId: docA.id, rank: 0 }, { docId: docB.id, rank: 1 }]);
      store.insertKnowledgeQueryItems(q2.id, [{ docId: docA.id, rank: 0 }]);
      expect(store.getKnowledgeQuery(q1.id)).toMatchObject({ resultCount: 2, validCount: 2 });
      expect(store.getKnowledgeQuery(q2.id)).toMatchObject({ resultCount: 1, validCount: 1 });

      // 文档失效：引用它的查询 valid_count 同步下降
      expect(store.setKnowledgeDocumentStatus(docA.id, 'dead', now + 10)).toBe(true);
      expect(store.getKnowledgeDocument(docA.id)).toMatchObject({ status: 'dead', lastCheckedAt: now + 10 });
      expect(store.getKnowledgeQuery(q1.id)).toMatchObject({ resultCount: 2, validCount: 1 });
      expect(store.getKnowledgeQuery(q2.id)).toMatchObject({ resultCount: 1, validCount: 0 });

      // 不传 at 时不改写 last_checked_at
      expect(store.setKnowledgeDocumentStatus(docB.id, 'manual_invalid')).toBe(true);
      expect(store.getKnowledgeDocument(docB.id)?.lastCheckedAt).toBeNull();
      expect(store.getKnowledgeQuery(q1.id)?.validCount).toBe(0);

      // 复验写回：COALESCE 哈希（空值保留原哈希）
      expect(store.setKnowledgeDocumentCheck(docA.id, { status: 'valid', contentHash: 'sha256:new', checkedAt: now + 20 })).toBe(true);
      expect(store.getKnowledgeDocument(docA.id)).toMatchObject({
        status: 'valid',
        contentHash: 'sha256:new',
        lastCheckedAt: now + 20,
      });
      expect(store.getKnowledgeQuery(q2.id)?.validCount).toBe(1);
      expect(store.setKnowledgeDocumentCheck(docA.id, { status: 'unverified', contentHash: null, checkedAt: now + 30 })).toBe(true);
      expect(store.getKnowledgeDocument(docA.id)).toMatchObject({ status: 'unverified', contentHash: 'sha256:new' });

      // 使用时间 / 命中时间 / 查询状态与校验时间
      expect(store.markKnowledgeDocumentUsed(docA.id, now + 40)).toBe(true);
      expect(store.getKnowledgeDocument(docA.id)?.lastUsedAt).toBe(now + 40);
      expect(store.markKnowledgeDocumentUsed('missing', now)).toBe(false);
      expect(store.markKnowledgeQueryHit(q1.id, now + 50)).toBe(true);
      expect(store.getKnowledgeQuery(q1.id)?.lastHitAt).toBe(now + 50);
      expect(store.markKnowledgeQueryHit('missing', now)).toBe(false);
      expect(store.touchKnowledgeQueryVerified(q1.id, now + 60)).toBe(true);
      expect(store.getKnowledgeQuery(q1.id)?.lastVerifiedAt).toBe(now + 60);
      expect(store.setKnowledgeQueryStatus(q1.id, 'stale')).toBe(true);
      expect(isQueryUsable(store.getKnowledgeQuery(q1.id), now + 1)).toBe(false);
      expect(store.setKnowledgeQueryStatus(q1.id, 'valid')).toBe(true);
      expect(isQueryUsable(store.getKnowledgeQuery(q1.id), now + 1)).toBe(true);
      expect(isQueryUsable(store.getKnowledgeQuery(q1.id), now + DAY + 1)).toBe(false);

      // 非法状态抛错；不存在的 id 返回 false / null
      expect(() => store.setKnowledgeDocumentStatus(docA.id, 'bogus' as never)).toThrow();
      expect(() => store.setKnowledgeQueryStatus(q1.id, 'bogus' as never)).toThrow();
      expect(store.setKnowledgeDocumentStatus('missing', 'dead')).toBe(false);
      expect(store.setKnowledgeQueryStatus('missing', 'stale')).toBe(false);
      expect(store.getKnowledgeDocument('missing')).toBeNull();
      expect(store.getKnowledgeQuery('missing')).toBeNull();
      expect(store.getKnowledgeQueryByKey('')).toBeNull();
    } finally {
      cleanup();
    }
  });

  test('删除：文档带走 FTS 行、查询关联与正文文件并重算计数；查询只删关联、文档保留', () => {
    const { tmp, store, cleanup } = makeStore();
    const db = new DatabaseSync(store.dbPath);
    try {
      const now = Date.now();
      const keep = store.upsertKnowledgeDocument({
        sourceType: 'web',
        sourceRef: 'https://keep.example/1',
        url: 'https://keep.example/1',
        title: '保留文档',
        body: '保留正文 keepwordalpha',
      }).document;
      const target = store.upsertKnowledgeDocument({
        sourceType: 'web',
        sourceRef: 'https://del.example/1',
        url: 'https://del.example/1',
        title: 'Delete Target Alpha',
        body: '待删除正文 delwordalpha',
      }).document;
      const query = store.upsertKnowledgeQuery({ cacheKey: 'k-del', query: 'delete', provider: 'bing-rss', expiresAt: now + DAY }).query;
      store.insertKnowledgeQueryItems(query.id, [{ docId: keep.id, rank: 0 }, { docId: target.id, rank: 1 }]);
      expect(store.getKnowledgeQuery(query.id)).toMatchObject({ resultCount: 2, validCount: 2 });
      const countFts = (docId: string): number =>
        (db.prepare('SELECT COUNT(*) AS n FROM knowledge_fts WHERE doc_id = ?').get(docId) as { n: number }).n;
      expect(countFts(target.id)).toBe(1);
      const bodyAbs = path.join(tmp, 'knowledge', `${target.id}.txt`);
      expect(fs.existsSync(bodyAbs)).toBe(true);

      expect(store.deleteKnowledgeDocument(target.id)).toBe(true);
      expect(store.getKnowledgeDocument(target.id)).toBeNull();
      expect(fs.existsSync(bodyAbs)).toBe(false);
      expect(countFts(target.id)).toBe(0);
      expect(store.listKnowledgeDocuments({ query: 'delwordalpha' })).toEqual([]);
      expect(store.getKnowledgeQuery(query.id)).toMatchObject({ resultCount: 1, validCount: 1 });
      expect(store.getKnowledgeQueryItems(query.id).map((i) => i.docId)).toEqual([keep.id]);
      expect(store.deleteKnowledgeDocument(target.id)).toBe(false);
      expect(store.deleteKnowledgeDocument('not-exist')).toBe(false);

      // 删查询缓存：只清关联，文档仍在知识库
      expect(store.deleteKnowledgeQuery(query.id)).toBe(true);
      expect(store.getKnowledgeQuery(query.id)).toBeNull();
      expect(store.getKnowledgeQueryItems(query.id)).toEqual([]);
      expect(store.getKnowledgeDocument(keep.id)).not.toBeNull();
      expect(store.listKnowledgeDocuments({ query: 'keepwordalpha' }).map((d) => d.id)).toEqual([keep.id]);
      expect(store.deleteKnowledgeQuery(query.id)).toBe(false);
    } finally {
      db.close();
      cleanup();
    }
  });

  test('旧库迁移（幂等）：search_cache_* → knowledge_*，URL 去重、正文搬家入 FTS、旧表与旧目录已删除', () => {
    const { tmp, store, cleanup } = makeStore('starup-knowledge-migrate-');
    try {
      const dbPath = store.dbPath;
      store.close();
      // 造旧库：search_cache_entries / items / fts + <dataDir>/search-cache 下的旧正文文件
      const raw = new DatabaseSync(dbPath);
      raw.exec(`
        CREATE TABLE search_cache_entries (
          id TEXT PRIMARY KEY, cache_key TEXT NOT NULL UNIQUE, query TEXT NOT NULL, site TEXT, freshness TEXT,
          provider TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'valid', created_at INTEGER NOT NULL,
          last_hit_at INTEGER, last_verified_at INTEGER, expires_at INTEGER NOT NULL DEFAULT 0,
          result_count INTEGER NOT NULL DEFAULT 0, valid_count INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE search_cache_items (
          id TEXT PRIMARY KEY, entry_id TEXT NOT NULL, rank INTEGER NOT NULL DEFAULT 0, title TEXT NOT NULL DEFAULT '',
          url TEXT NOT NULL DEFAULT '', snippet TEXT NOT NULL DEFAULT '', source TEXT NOT NULL DEFAULT '',
          published_at TEXT, status TEXT NOT NULL DEFAULT 'valid', content_hash TEXT, last_checked_at INTEGER, body_file TEXT
        );
        CREATE VIRTUAL TABLE search_cache_fts USING fts5(query, title, snippet, url, item_id UNINDEXED, entry_id UNINDEXED);
      `);
      const insertEntry = raw.prepare(
        'INSERT INTO search_cache_entries (id, cache_key, query, site, freshness, provider, status, created_at, last_hit_at, last_verified_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
      );
      insertEntry.run('e1', 'sc1:e1', 'starup migrate', null, null, 'bing-rss', 'valid', 1000, 1100, 1200, 5000);
      insertEntry.run('e2', 'sc1:e2', 'second query', 'docs.example.com', 'month', 'duckduckgo', 'stale', 2000, null, null, 6000);
      const insertItem = raw.prepare(
        'INSERT INTO search_cache_items (id, entry_id, rank, title, url, snippet, source, published_at, status, content_hash, last_checked_at, body_file) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
      );
      insertItem.run('i1', 'e1', 0, 'Alpha', 'https://shared.example/page/?utm_source=x', 'shared snippet', 'bing-rss', '2026-01-02', 'valid', 'sha256:h1', 1300, 'e1/i1.txt');
      insertItem.run('i2', 'e1', 1, 'Beta', 'https://beta.example/x', 'beta snippet', 'bing-rss', null, 'dead', null, null, null);
      insertItem.run('i3', 'e2', 0, 'Alpha again', 'https://SHARED.example/page', 'other snippet', 'duckduckgo', null, 'dead', null, 1400, 'e2/i3.txt');
      raw.close();
      const legacyDir = path.join(tmp, 'search-cache', 'e1');
      fs.mkdirSync(legacyDir, { recursive: true });
      fs.mkdirSync(path.join(tmp, 'search-cache', 'e2'), { recursive: true });
      fs.writeFileSync(path.join(tmp, 'search-cache', 'e1', 'i1.txt'), '旧正文 migonebody', 'utf8');
      fs.writeFileSync(path.join(tmp, 'search-cache', 'e2', 'i3.txt'), '旧正文 migtwobody', 'utf8');

      // 重新打开 store → 触发迁移
      const migrated = new WebStore(tmp);
      try {
        const check = new DatabaseSync(migrated.dbPath);
        try {
          const legacy = check
            .prepare("SELECT name FROM sqlite_master WHERE name LIKE 'search_cache_%'")
            .all() as Array<{ name: string }>;
          expect(legacy).toEqual([]);
        } finally {
          check.close();
        }
        expect(fs.existsSync(path.join(tmp, 'search-cache'))).toBe(false);
        // 查询缓存：保留 id / cache_key / 状态
        expect(migrated.getKnowledgeQuery('e1')).toMatchObject({
          id: 'e1',
          query: 'starup migrate',
          provider: 'bing-rss',
          status: 'valid',
          createdAt: 1000,
          lastHitAt: 1100,
          lastVerifiedAt: 1200,
          expiresAt: 5000,
          resultCount: 2,
          validCount: 1,
        });
        expect(migrated.getKnowledgeQuery('e2')).toMatchObject({ status: 'stale', site: 'docs.example.com', freshness: 'month' });
        expect(migrated.getKnowledgeQueryByKey('sc1:e1')?.id).toBe('e1');
        // 文档：同一 URL（含 utm / 大小写差异）合并为一篇；状态取最可用；正文搬到 dataDir/knowledge
        expect(migrated.countKnowledgeDocuments()).toBe(2);
        const shared = migrated.getKnowledgeDocumentByRef('web', canonicalizeUrl('https://shared.example/page/'));
        expect(shared).not.toBeNull();
        expect(shared).toMatchObject({ sourceType: 'web', status: 'valid', contentHash: 'sha256:h1', lastCheckedAt: 1300 });
        expect(shared?.bodyFile).toBe(`${shared?.id}.txt`);
        expect(fs.readFileSync(path.join(tmp, 'knowledge', `${shared?.id}.txt`), 'utf8')).toBe('旧正文 migonebody');
        expect(migrated.listKnowledgeDocuments({ query: 'migonebody' }).map((d) => d.id)).toEqual([shared?.id]);
        // 关联项：i3 指向同一篇共享文档
        const e1Items = migrated.getKnowledgeQueryItems('e1');
        expect(e1Items.map((i) => [i.rank, i.title, i.status])).toEqual([
          [0, 'Alpha', 'valid'],
          [1, 'Beta', 'dead'],
        ]);
        expect(migrated.getKnowledgeQueryItems('e2').map((i) => i.docId)).toEqual([shared?.id]);
        expect(migrated.getKnowledgeQueryItems('e2')[0].status).toBe('valid');

        // 幂等：再次初始化不重复迁移、不动数据
        migrated.close();
        const again = new WebStore(tmp);
        expect(again.countKnowledgeDocuments()).toBe(2);
        expect(again.getKnowledgeQueryItems('e1')).toHaveLength(2);
        expect(again.getKnowledgeQueryItems('e2')).toHaveLength(1);
        expect(fs.readFileSync(path.join(tmp, 'knowledge', `${shared?.id}.txt`), 'utf8')).toBe('旧正文 migonebody');
        again.close();
      } finally {
        try {
          migrated.close();
        } catch {
          /* 已关闭 */
        }
      }
    } finally {
      cleanup();
    }
  });

  test('新库（无旧表）初始化不触发迁移、不报错', () => {
    const { tmp, store, cleanup } = makeStore('starup-knowledge-fresh-');
    try {
      expect(store.countKnowledgeDocuments()).toBe(0);
      expect(fs.existsSync(path.join(tmp, 'search-cache'))).toBe(false);
      expect(fs.existsSync(path.join(tmp, 'knowledge'))).toBe(false);
    } finally {
      cleanup();
    }
  });
});

describe('knowledge 纯函数：cacheKey / TTL / 状态判定 / URL 规范化 / 正文切片 / FTS 与 LIKE 构造', () => {
  test('查询归一化与 cacheKey 稳定性（版本仍为 sc1）', () => {
    expect(normalizeSearchQuery('  NPM   安装/ ')).toBe('npm 安装');
    expect(normalizeSearchQuery('StarUp///')).toBe('starup');
    expect(normalizeFreshness('MONTH')).toBe('month');
    expect(normalizeFreshness('decade')).toBeNull();
    expect(normalizeFreshness(undefined)).toBeNull();

    const k1 = cacheKeyFor({ query: 'StarUp  Cache/' });
    const k2 = cacheKeyFor({ query: '  starup cache  ' });
    expect(k1).toBe(k2);
    expect(k1).toMatch(/^sc1:[0-9a-f]{40}$/);
    expect(cacheKeyFor({ query: 'starup cache', site: 'docs.python.org' })).not.toBe(k1);
    expect(cacheKeyFor({ query: 'starup cache', freshness: 'month' })).not.toBe(k1);
    expect(cacheKeyFor({ query: 'starup cache', freshness: 'bogus', site: '' })).toBe(k1);
    expect(cacheKeyFor({ query: 'q', site: 'Docs.Example.com/' })).toBe(
      cacheKeyFor({ query: 'q', site: 'docs.example.com' })
    );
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

  test('isQueryUsable：仅 valid 且 now < expiresAt 可用', () => {
    expect(isQueryUsable({ status: 'valid', expiresAt: 1000 }, 999)).toBe(true);
    expect(isQueryUsable({ status: 'valid', expiresAt: 1000 }, 1000)).toBe(false);
    expect(isQueryUsable({ status: 'stale', expiresAt: 1000 }, 1)).toBe(false);
    expect(isQueryUsable({ status: 'manual_invalid', expiresAt: 1000 }, 1)).toBe(false);
    expect(isQueryUsable({ status: 'valid', expiresAt: 0 }, 1)).toBe(false);
    expect(isQueryUsable(null, 1)).toBe(false);
  });

  test('decideDocStatus：404/410/451 → dead，hash 变化 → changed，网络错误 → unverified，manual_invalid 保持', () => {
    expect(decideDocStatus({ prevStatus: 'valid', httpStatus: 404 })).toBe('dead');
    expect(decideDocStatus({ prevStatus: 'valid', httpStatus: 410 })).toBe('dead');
    expect(decideDocStatus({ prevStatus: 'valid', httpStatus: 451 })).toBe('dead');
    expect(decideDocStatus({ prevStatus: 'valid', httpStatus: 200, contentHash: 'b', prevHash: 'a' })).toBe('changed');
    expect(decideDocStatus({ prevStatus: 'changed', httpStatus: 200, contentHash: 'a', prevHash: 'a' })).toBe('valid');
    expect(decideDocStatus({ prevStatus: 'valid', error: new Error('ETIMEDOUT') })).toBe('unverified');
    expect(decideDocStatus({ prevStatus: 'dead', error: 'network' })).toBe('unverified');
    expect(decideDocStatus({ prevStatus: 'valid', httpStatus: 503 })).toBe('unverified');
    expect(decideDocStatus({ prevStatus: 'valid', httpStatus: 200, contentHash: 'a', prevHash: 'a' })).toBe('valid');
    expect(decideDocStatus({ prevStatus: 'valid', httpStatus: 200 })).toBe('valid');
    // 用户手动失效不自动复活
    expect(decideDocStatus({ prevStatus: 'manual_invalid', httpStatus: 200, contentHash: 'x', prevHash: 'y' })).toBe(
      'manual_invalid'
    );
    expect(decideDocStatus({ prevStatus: 'manual_invalid', httpStatus: 404 })).toBe('manual_invalid');
  });

  test('canonicalizeUrl：小写 scheme/host、去 hash、去 utm_* 等跟踪参数、去尾斜杠', () => {
    expect(canonicalizeUrl('HTTPS://Docs.Example.COM/Guide/?utm_source=x&utm_medium=y&page=2#section')).toBe(
      'https://docs.example.com/Guide?page=2'
    );
    expect(canonicalizeUrl('https://example.com/a/b/')).toBe('https://example.com/a/b');
    expect(canonicalizeUrl('https://example.com/')).toBe('https://example.com');
    expect(canonicalizeUrl('https://example.com/x?gclid=abc&fbclid=def&id=7')).toBe('https://example.com/x?id=7');
    expect(canonicalizeUrl('https://example.com/a?utm_campaign=z')).toBe('https://example.com/a');
    expect(canonicalizeUrl('')).toBe('');
    expect(canonicalizeUrl('Not A Url#frag')).toBe('not a url');
    // 同一页面的不同写法归一到同一去重键
    expect(canonicalizeUrl('https://Example.com/p?utm_term=t#top')).toBe(canonicalizeUrl('https://example.com/p/'));
  });

  test('sliceBody：默认 4000、上限 20000、offset 钳制、truncated 标记', () => {
    const body = 'a'.repeat(30000);
    expect(sliceBody(body)).toMatchObject({ offset: 0, length: 4000, totalChars: 30000, truncated: true });
    expect(sliceBody(body).text.length).toBe(4000);
    expect(sliceBody(body, 0, 999999)).toMatchObject({ length: 20000, truncated: true });
    expect(sliceBody('short text').text).toBe('short text');
    expect(sliceBody('short text')).toMatchObject({ totalChars: 10, truncated: false });
    expect(sliceBody('abcdef', -5, -1)).toMatchObject({ text: 'abcdef', offset: 0, length: 4000, truncated: false });
    expect(sliceBody('abcdef', 2, 2)).toMatchObject({ text: 'cd', offset: 2, length: 2, truncated: true });
    expect(sliceBody(null)).toMatchObject({ text: '', totalChars: 0, truncated: false });
  });

  test('buildFtsQuery：安全转义 FTS5 语法，短词返回 null 回退 LIKE', () => {
    expect(buildFtsQuery('starup cache')).toBe('"starup"* "cache"*');
    expect(buildFtsQuery('  StarUp   Cache/ ')).toBe('"starup"* "cache"*');
    expect(buildFtsQuery('ab"cd')).toBe('"ab" "cd"');
    expect(buildFtsQuery('foo OR bar AND NOT baz')).toBe('"foo"* "or" "bar"* "and"* "not"* "baz"*');
    expect(buildFtsQuery('')).toBeNull();
    expect(buildFtsQuery('   ')).toBeNull();
    expect(buildFtsQuery(' 缓 ')).toBeNull();
    expect(buildFtsQuery('starup 缓存')).toBe('"starup"* "缓存"');
  });

  test('buildLikePattern：转义 LIKE 通配符与反斜杠', () => {
    expect(buildLikePattern('StarUp')).toBe('%starup%');
    expect(buildLikePattern('50% off_now')).toBe('%50\\% off\\_now%');
    expect(buildLikePattern('a\\b')).toBe('%a\\\\b%');
  });
});
