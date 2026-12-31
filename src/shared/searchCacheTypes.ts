/**
 * 联网搜索本地缓存的共享纯类型（前后端共用）。
 *
 * 约定：只允许 `export interface` / `export type`，不得引入任何运行时值、Node 或浏览器依赖。
 */

/** 缓存条目（一次查询的结果集）状态：有效 / 已过期（待复验）/ 用户手动失效。 */
export type SearchCacheEntryStatus = 'valid' | 'stale' | 'manual_invalid';

/** 单条结果项状态：有效 / 已死链 / 内容已变化 / 未能验证（网络错误等）/ 用户手动失效。 */
export type SearchCacheItemStatus = 'valid' | 'dead' | 'changed' | 'unverified' | 'manual_invalid';

/** 缓存条目列表摘要（不含结果项）。 */
export interface SearchCacheEntrySummary {
  id: string;
  query: string;
  site: string | null;
  freshness: string | null;
  provider: string;
  resultCount: number;
  validCount: number;
  status: SearchCacheEntryStatus;
  createdAt: number;
  lastHitAt: number | null;
  lastVerifiedAt: number | null;
  expiresAt: number;
}

/** 缓存条目下的一条结果项。 */
export interface SearchCacheItem {
  id: string;
  entryId: string;
  rank: number;
  title: string;
  url: string;
  snippet: string;
  source: string;
  publishedAt: string | null;
  status: SearchCacheItemStatus;
  contentHash: string | null;
  lastCheckedAt: number | null;
  bodyFile: string | null;
}

/** GET /api/search-cache 列表响应。 */
export interface SearchCacheListResponse {
  total: number;
  entries: SearchCacheEntrySummary[];
}

/** GET /api/search-cache/:id 详情响应。 */
export interface SearchCacheDetailResponse {
  entry: SearchCacheEntrySummary;
  items: SearchCacheItem[];
}
