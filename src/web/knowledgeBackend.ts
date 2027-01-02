/**
 * 知识库（web / file / manual）的存储侧接线：
 * - `createKnowledgeCacheBackend`：把 `WebStore` 的 knowledge_* 表接到 `WebSearchService` 的
 *   `SearchCacheBackend` 契约（查缓存 / 写缓存 / 记命中）；
 * - `loadKnowledgeDetail`：文档 + 正文切片（API 与复验共用）；
 * - `revalidateKnowledgeDocument`：对 web 来源文档做轻度在线复验（GET 前 4KB，内容哈希对比），
 *   按 `decideDocStatus` 判定 dead / changed / unverified / valid 并写回；引用它的查询缓存同步刷新。
 *
 * 安全边界：复验复用 `safeFetch`（协议 / 主机名 / DNS 解析后校验全部地址 / 固定 IP / 重定向逐跳校验），
 * 不引入新的抓取路径；手动失效（`manual_invalid`）的文档不会被自动复活。
 */
import { createHash } from 'node:crypto';
import type { WebStore } from './store';
import type { SearchCacheBackend, SearchResultItem, WebSearchEngineId, Resolver, WebTransport } from './webSearch';
import { defaultResolver, resolverForProxy, safeFetch } from './webSearch';
import { cacheKeyFor, canonicalizeUrl, decideDocStatus, isQueryUsable, ttlMsFor } from './knowledge';
import type {
  KnowledgeDocumentDetailResponse,
  KnowledgeDocumentSummary,
  KnowledgeQueryItem,
} from '../shared/knowledgeTypes';

/** 复验单篇文档的轻量抓取参数：只要前 4KB 用于哈希对比。 */
export const KNOWLEDGE_REVALIDATE_TIMEOUT_MS = 8000;
export const KNOWLEDGE_REVALIDATE_RANGE = 'bytes=0-4095';
export const KNOWLEDGE_REVALIDATE_MAX_BYTES = 8192;
/** 内容哈希只取响应体前 4KB，避免整页下载。 */
export const KNOWLEDGE_HASH_PREFIX_BYTES = 4096;
/** 复验并发上限（多篇文档并发复验时使用）。 */
export const KNOWLEDGE_REVALIDATE_CONCURRENCY = 4;

function sha256Prefix(buf: Buffer | null | undefined, maxBytes = KNOWLEDGE_HASH_PREFIX_BYTES): string | null {
  if (!buf || !buf.length) return null;
  try {
    const slice = buf.subarray(0, maxBytes);
    if (!slice.length) return null;
    return createHash('sha256').update(slice).digest('hex');
  } catch {
    return null;
  }
}

/** 关联项 → 搜索结果项（只保留可复用字段；无来源时用查询缓存的 provider 兜底）。 */
function toSearchResultItem(item: KnowledgeQueryItem, fallbackSource: string): SearchResultItem {
  const source = String(item.source || fallbackSource || '');
  return {
    title: item.title,
    url: item.url,
    snippet: item.snippet,
    publishedAt: item.publishedAt ?? undefined,
    source: source as WebSearchEngineId,
  };
}

/**
 * 用 `WebStore` 实现联网搜索的查询缓存后端（底层为统一知识库）：
 * - `lookupCache`：按缓存键取查询缓存，仅当缓存仍可用（valid 且未过期）且至少有一篇有效文档时返回；
 * - `saveCache`：upsert 查询缓存 + 逐项 upsert web 文档（body=pageText，content_hash 留空作复验基线）并写关联项；
 * - `markCacheHit`：记录查询缓存命中时间，并刷新命中文档的 last_used_at（不改状态）。
 */
export function createKnowledgeCacheBackend(store: WebStore): SearchCacheBackend {
  return {
    lookupCache(input, nowMs) {
      const key = cacheKeyFor({ query: input.query, site: input.site, freshness: input.freshness });
      const query = store.getKnowledgeQueryByKey(key);
      if (!query) return null;
      if (!isQueryUsable(query, nowMs)) return null;
      const items = store
        .getKnowledgeQueryItems(query.id)
        .filter((item) => item.status === 'valid')
        .sort((a, b) => a.rank - b.rank);
      const results = items.map((item) => toSearchResultItem(item, query.provider));
      if (!results.length) return null;
      return {
        entryId: query.id,
        createdAt: query.createdAt,
        lastVerifiedAt: query.lastVerifiedAt,
        results,
      };
    },
    saveCache(input, nowMs) {
      const ttlMs = ttlMsFor(input.freshness);
      // TTL 为 0（day/week）：结果时效太短，不落库，避免写入即过期的垃圾条目。
      if (ttlMs <= 0) return '';
      const key = cacheKeyFor({ query: input.query, site: input.site, freshness: input.freshness });
      const provider = String(input.provider ?? '');
      const expiresAt = nowMs + ttlMs;
      const { query } = store.upsertKnowledgeQuery({
        cacheKey: key,
        query: String(input.query ?? ''),
        site: input.site ?? null,
        freshness: input.freshness ?? null,
        provider,
        expiresAt,
      });
      const origin = {
        provider,
        query: String(input.query ?? ''),
        site: input.site ?? null,
        freshness: input.freshness ?? null,
      };
      const items = (input.results || []).map((item, index) => {
        const url = String(item?.url ?? '');
        const title = String(item?.title ?? '');
        const source = String(item?.source ?? provider);
        // 去重键：规范化 URL；URL 为空时退化为标题 / 位次，避免把无关结果合并成同一篇文档。
        const sourceRef = canonicalizeUrl(url) || (title.trim() ? `title:${title.trim().toLowerCase()}` : `${key}#${index}`);
        return {
          rank: index,
          title,
          snippet: String(item?.snippet ?? ''),
          source,
          publishedAt: item?.publishedAt ?? null,
          doc: {
            sourceType: 'web' as const,
            sourceRef,
            url,
            title,
            snippet: String(item?.snippet ?? ''),
            source,
            publishedAt: item?.publishedAt ?? null,
            // 保存时的正文是可读摘录（已截断），与复验抓到的原始 HTML 不可比：不预置内容哈希，
            // 第一次复验记录基线哈希，之后复验才能发现内容变化。
            body: typeof item?.pageText === 'string' && item.pageText ? item.pageText : null,
            origin,
            expiresAt,
            lastUsedAt: nowMs,
          },
        };
      });
      if (items.length) store.insertKnowledgeQueryItems(query.id, items);
      return query.id;
    },
    markCacheHit(entryId, nowMs) {
      store.markKnowledgeQueryHit(entryId, nowMs);
      for (const item of store.getKnowledgeQueryItems(entryId)) {
        store.markKnowledgeDocumentUsed(item.docId, nowMs);
      }
    },
  };
}

/** 文档详情正文分片参数：缺省按 `sliceBody` 默认（offset=0、length=4000、上限 20000）。 */
export interface KnowledgeDetailSlice {
  offset?: number;
  length?: number;
}

/** 文档详情：文档摘要 + 正文切片（默认前 4000 字，可传 offset/length 读分片）；文档不存在返回 null。 */
export function loadKnowledgeDetail(
  store: WebStore,
  docId: string,
  slice: KnowledgeDetailSlice = {}
): KnowledgeDocumentDetailResponse | null {
  const document = store.getKnowledgeDocument(String(docId ?? ''));
  if (!document) return null;
  const bodySlice = store.readKnowledgeBody(document.id, { offset: slice.offset, length: slice.length });
  return {
    document,
    body: bodySlice?.text ?? '',
    bodyTruncated: !!bodySlice?.truncated,
    totalChars: bodySlice?.totalChars ?? 0,
  };
}

export interface KnowledgeRevalidateDeps {
  /** DNS 解析器（测试注入；默认走 safeFetch 的真实解析）。 */
  resolver?: Resolver;
  /** HTTP 传输（测试注入；默认走 safeFetch 的真实传输）。 */
  transport?: WebTransport;
  /** 出站代理（来自联网搜索配置的 proxyUrl；留空表示直连）。 */
  proxyUrl?: string;
  /** 时钟（测试注入；默认 Date.now）。 */
  now?: () => number;
}

/** 复验单篇文档（仅 web 来源且 http(s) URL）并写回状态 / 哈希 / 校验时间。 */
async function revalidateDocument(
  store: WebStore,
  document: KnowledgeDocumentSummary,
  deps: KnowledgeRevalidateDeps,
  now: () => number
): Promise<void> {
  let httpStatus: number | null = null;
  let contentHash: string | null = null;
  let error: unknown = null;
  try {
    // 与联网搜索一致：配了代理且未显式注入 resolver 时，目标域名走代理 DoH，避免本地 DNS 污染。
    // 显式注入 resolver/transport（测试替身）时不做真实 DoH；真实网络下才启用代理 DoH。
    const resolver =
      deps.resolver ?? (deps.transport ? undefined : resolverForProxy(deps.proxyUrl ?? '', undefined, defaultResolver()));
    const res = await safeFetch(document.url, {
      method: 'GET',
      headers: { range: KNOWLEDGE_REVALIDATE_RANGE },
      maxBytes: KNOWLEDGE_REVALIDATE_MAX_BYTES,
      timeoutMs: KNOWLEDGE_REVALIDATE_TIMEOUT_MS,
      proxyUrl: deps.proxyUrl ?? '',
      ...(resolver ? { resolver } : {}),
      ...(deps.transport ? { transport: deps.transport } : {}),
    });
    httpStatus = res.status;
    if (httpStatus >= 200 && httpStatus < 300) contentHash = sha256Prefix(res.body);
  } catch (err) {
    error = err;
  }
  const status = decideDocStatus({
    prevStatus: document.status,
    httpStatus,
    contentHash: contentHash ?? undefined,
    prevHash: document.contentHash,
    error,
  });
  try {
    store.setKnowledgeDocumentCheck(document.id, {
      status,
      // 仅 2xx 才有可比的内容哈希；失败 / 非 2xx 时保留上一次哈希，等下次复验再比。
      contentHash: contentHash ?? document.contentHash,
      checkedAt: now(),
    });
  } catch {
    /* 写回失败不影响调用方读取结果 */
  }
}

/**
 * 复验一篇知识库文档：
 * - 仅 `source_type='web'`、非 `manual_invalid` 且 URL 为 http(s) 的文档走在线抓取（并发 ≤4，沿用 safeFetch）；
 *   其余来源（file / manual）与手动失效的文档不发网络请求；
 * - 写回文档状态 / 哈希 / 校验时间（文档状态变化会同步重算引用它的查询缓存的 valid_count）；
 * - 最后给引用该文档的查询缓存写入 last_verified_at（命中缓存时据此标注「已复核」）。
 * 文档不存在返回 null。
 */
export async function revalidateKnowledgeDocument(
  store: WebStore,
  docId: string,
  deps: KnowledgeRevalidateDeps = {}
): Promise<KnowledgeDocumentDetailResponse | null> {
  const id = String(docId ?? '');
  const document = store.getKnowledgeDocument(id);
  if (!document) return null;
  const now = deps.now ?? (() => Date.now());
  const targets =
    document.sourceType === 'web' && document.status !== 'manual_invalid' && /^https?:\/\//i.test(document.url)
      ? [document]
      : [];

  let cursor = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const index = cursor;
      cursor += 1;
      if (index >= targets.length) return;
      await revalidateDocument(store, targets[index], deps, now);
    }
  };
  const workerCount = Math.min(KNOWLEDGE_REVALIDATE_CONCURRENCY, targets.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));

  const verifiedAt = now();
  for (const queryId of store.listKnowledgeQueryIdsForDocument(id)) {
    try {
      store.touchKnowledgeQueryVerified(queryId, verifiedAt);
    } catch {
      /* 时间戳写回失败不影响复验结果 */
    }
  }
  return loadKnowledgeDetail(store, id);
}
