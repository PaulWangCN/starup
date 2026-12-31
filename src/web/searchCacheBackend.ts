/**
 * 联网搜索本地缓存的存储侧接线：
 * - `createSearchCacheBackend`：把 `WebStore` 的 search_cache_* 表接到 `WebSearchService` 的
 *   `SearchCacheBackend` 契约（查缓存 / 写缓存 / 记命中）；
 * - `revalidateSearchCacheEntry`：对条目下的结果项做轻度在线复验（GET 前 4KB，内容哈希对比），
 *   按 `decideItemStatus` 判定 dead / changed / unverified / valid 并写回，最后汇总条目状态；
 * - `loadSearchCacheDetail`：条目 + 结果项的详情视图（API 与复验共用）。
 *
 * 安全边界：复验复用 `safeFetch`（协议 / 主机名 / DNS 解析后校验全部地址 / 固定 IP / 重定向逐跳校验），
 * 不引入新的抓取路径；手动失效（`manual_invalid`）的结果项与条目不会被自动复活。
 */
import { createHash } from 'node:crypto';
import type { WebStore, SearchCacheItemInput } from './store';
import type { SearchCacheBackend, SearchResultItem, WebSearchEngineId, Resolver, WebTransport } from './webSearch';
import { safeFetch } from './webSearch';
import { cacheKeyFor, decideItemStatus, isEntryUsable, ttlMsFor } from './searchCache';
import type {
  SearchCacheDetailResponse,
  SearchCacheItem,
  SearchCacheItemStatus,
} from '../shared/searchCacheTypes';

/** 复验单项的轻量抓取参数：只要前 4KB 用于哈希对比。 */
export const SEARCH_CACHE_REVALIDATE_TIMEOUT_MS = 8000;
export const SEARCH_CACHE_REVALIDATE_RANGE = 'bytes=0-4095';
export const SEARCH_CACHE_REVALIDATE_MAX_BYTES = 8192;
/** 内容哈希只取响应体前 4KB，避免整页下载。 */
export const SEARCH_CACHE_HASH_PREFIX_BYTES = 4096;
/** 复验并发上限（条目下结果项可能是十条上下，逐条串行过慢，过大则对目标站点不友好）。 */
export const SEARCH_CACHE_REVALIDATE_CONCURRENCY = 4;

function sha256Prefix(buf: Buffer | null | undefined, maxBytes = SEARCH_CACHE_HASH_PREFIX_BYTES): string | null {
  if (!buf || !buf.length) return null;
  try {
    const slice = buf.subarray(0, maxBytes);
    if (!slice.length) return null;
    return createHash('sha256').update(slice).digest('hex');
  } catch {
    return null;
  }
}

/** 缓存结果项 → 搜索结果项（只保留可复用字段；无来源时用条目 provider 兜底）。 */
function toSearchResultItem(item: SearchCacheItem, fallbackSource: string): SearchResultItem {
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
 * 用 `WebStore` 实现搜索缓存后端：
 * - `lookupCache`：按缓存键取条目，仅当条目仍可用（valid 且未过期）且至少有一条有效结果项时返回；
 * - `saveCache`：upsert 条目 + 依序写入结果项（rank 即数组下标，source 缺省取 provider）；
 * - `markCacheHit`：记录命中时间（不改状态）。
 */
export function createSearchCacheBackend(store: WebStore): SearchCacheBackend {
  return {
    lookupCache(input, nowMs) {
      const key = cacheKeyFor({ query: input.query, site: input.site, freshness: input.freshness });
      const entry = store.getSearchCacheEntryByKey(key);
      if (!entry) return null;
      if (!isEntryUsable(entry, nowMs)) return null;
      const items = store
        .getSearchCacheItems(entry.id)
        .filter((item) => item.status === 'valid')
        .sort((a, b) => a.rank - b.rank);
      const results = items.map((item) => toSearchResultItem(item, entry.provider));
      if (!results.length) return null;
      return {
        entryId: entry.id,
        createdAt: entry.createdAt,
        lastVerifiedAt: entry.lastVerifiedAt,
        results,
      };
    },
    saveCache(input, nowMs) {
      const ttlMs = ttlMsFor(input.freshness);
      // TTL 为 0（day/week）：结果时效太短，不落库，避免写入即过期的垃圾条目。
      if (ttlMs <= 0) return '';
      const key = cacheKeyFor({ query: input.query, site: input.site, freshness: input.freshness });
      const { entry } = store.upsertSearchCacheEntry({
        cacheKey: key,
        query: String(input.query ?? ''),
        site: input.site ?? null,
        freshness: input.freshness ?? null,
        provider: String(input.provider ?? ''),
        expiresAt: nowMs + ttlMs,
      });
      const provider = String(input.provider ?? '');
      const items: SearchCacheItemInput[] = (input.results || []).map((item, index) => ({
        rank: index,
        title: String(item?.title ?? ''),
        url: String(item?.url ?? ''),
        snippet: String(item?.snippet ?? ''),
        source: String(item?.source ?? provider),
        publishedAt: item?.publishedAt ?? null,
        status: 'valid' as SearchCacheItemStatus,
        // 保存时的正文是可读摘录（已截断），与复验抓到的原始 HTML 不可比，因此不预置哈希：
        // 第一次复验记录基线哈希，之后复验才能发现内容变化。
        contentHash: null,
        lastCheckedAt: null,
        body: typeof item?.pageText === 'string' && item.pageText ? item.pageText : null,
      }));
      if (items.length) store.insertSearchCacheItems(entry.id, items);
      return entry.id;
    },
    markCacheHit(entryId, nowMs) {
      store.markSearchCacheHit(entryId, nowMs);
    },
  };
}

/** 条目 + 结果项详情；条目不存在返回 null。 */
export function loadSearchCacheDetail(store: WebStore, entryId: string): SearchCacheDetailResponse | null {
  const entry = store.getSearchCacheEntry(String(entryId ?? ''));
  if (!entry) return null;
  return { entry, items: store.getSearchCacheItems(entry.id) };
}

export interface SearchCacheRevalidateDeps {
  /** DNS 解析器（测试注入；默认走 safeFetch 的真实解析）。 */
  resolver?: Resolver;
  /** HTTP 传输（测试注入；默认走 safeFetch 的真实传输）。 */
  transport?: WebTransport;
  /** 出站代理（来自联网搜索配置的 proxyUrl；留空表示直连）。 */
  proxyUrl?: string;
  /** 时钟（测试注入；默认 Date.now）。 */
  now?: () => number;
}

/** 复验单个结果项并写回状态 / 哈希 / 校验时间。 */
async function revalidateItem(
  store: WebStore,
  item: SearchCacheItem,
  deps: SearchCacheRevalidateDeps,
  now: () => number
): Promise<void> {
  let httpStatus: number | null = null;
  let contentHash: string | null = null;
  let error: unknown = null;
  try {
    const res = await safeFetch(item.url, {
      method: 'GET',
      headers: { range: SEARCH_CACHE_REVALIDATE_RANGE },
      maxBytes: SEARCH_CACHE_REVALIDATE_MAX_BYTES,
      timeoutMs: SEARCH_CACHE_REVALIDATE_TIMEOUT_MS,
      proxyUrl: deps.proxyUrl ?? '',
      ...(deps.resolver ? { resolver: deps.resolver } : {}),
      ...(deps.transport ? { transport: deps.transport } : {}),
    });
    httpStatus = res.status;
    if (httpStatus >= 200 && httpStatus < 300) contentHash = sha256Prefix(res.body);
  } catch (err) {
    error = err;
  }
  const status = decideItemStatus({
    prevStatus: item.status,
    httpStatus,
    contentHash: contentHash ?? undefined,
    prevHash: item.contentHash,
    error,
  });
  try {
    store.setSearchCacheItemCheck(item.id, {
      status,
      // 仅 2xx 才有可比的内容哈希；失败/非 2xx 时保留上一次哈希，等下次复验再比。
      contentHash: contentHash ?? item.contentHash,
      checkedAt: now(),
    });
  } catch {
    /* 单项写回失败不影响其余项与条目汇总 */
  }
}

/**
 * 复验一个缓存条目：对其下非 `manual_invalid` 的结果项并发（≤4）做轻度在线检查，
 * 写回各项状态与内容哈希，更新条目 `lastVerifiedAt` 并按有效项数量汇总条目状态
 * （有效项为 0 → `stale`，否则 `valid`；条目已被用户手动失效时保持 `manual_invalid`）。
 * 条目不存在返回 null。
 */
export async function revalidateSearchCacheEntry(
  store: WebStore,
  entryId: string,
  deps: SearchCacheRevalidateDeps = {}
): Promise<SearchCacheDetailResponse | null> {
  const id = String(entryId ?? '');
  const entry = store.getSearchCacheEntry(id);
  if (!entry) return null;
  const now = deps.now ?? (() => Date.now());
  const items = store.getSearchCacheItems(id);
  // 手动失效的结果项不参与自动复验（保持用户结论）；非法 URL 无法复验，跳过并保留原状态。
  const targets = items.filter((item) => item.status !== 'manual_invalid' && /^https?:\/\//i.test(item.url));

  let cursor = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const index = cursor;
      cursor += 1;
      if (index >= targets.length) return;
      await revalidateItem(store, targets[index], deps, now);
    }
  };
  const workerCount = Math.min(SEARCH_CACHE_REVALIDATE_CONCURRENCY, targets.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));

  const verifiedAt = now();
  try {
    store.touchSearchCacheEntryVerified(id, verifiedAt);
  } catch {
    /* 时间戳写回失败不影响复验结果 */
  }
  const refreshed = store.getSearchCacheEntry(id);
  if (refreshed && refreshed.status !== 'manual_invalid') {
    try {
      store.setSearchCacheEntryStatus(id, refreshed.validCount > 0 ? 'valid' : 'stale');
    } catch {
      /* 状态汇总失败时保留原状态（valid_count 已重算） */
    }
  }
  return loadSearchCacheDetail(store, id);
}
