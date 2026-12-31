/**
 * 联网搜索本地缓存：纯逻辑（键归一化、TTL 分层、状态判定、FTS/LIKE 查询构造）。
 *
 * 本文件不碰数据库与文件系统，便于单测与后续在 WebSearchService / Runner 中复用；
 * 持久化由 `store.ts` 的 search_cache_* 表与 `dataDir/search-cache/` 正文文件负责。
 */
import { createHash } from 'node:crypto';
import type {
  SearchCacheEntryStatus,
  SearchCacheItemStatus,
} from '../shared/searchCacheTypes';

/** 缓存键前缀：归一化规则变更时递增，天然让旧键失效（旧条目仍可由清理逻辑删除）。 */
export const SEARCH_CACHE_KEY_VERSION = 'sc1';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/** 无 freshness 的普通查询默认缓存 7 天。 */
export const SEARCH_CACHE_DEFAULT_TTL_MS = 7 * DAY_MS;
/** month 结果集缓存 30 天。 */
export const SEARCH_CACHE_MONTH_TTL_MS = 30 * DAY_MS;
/** year 结果集缓存 180 天。 */
export const SEARCH_CACHE_YEAR_TTL_MS = 180 * DAY_MS;

const VALID_FRESHNESS = new Set(['day', 'week', 'month', 'year']);

/**
 * 归一化查询串：小写、压缩空白、去尾斜杠。
 * 归一化让 `NPM  安装` / `npm 安装/` 命中同一缓存键。
 */
export function normalizeSearchQuery(query: unknown): string {
  return String(query ?? '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\/+$/, '')
    .trim();
}

/** 归一化 site 过滤（host / `*.github.com` 形式）：小写、去空白、去尾斜杠；空值归一为 null。 */
export function normalizeSearchSite(site: unknown): string | null {
  const raw = String(site ?? '')
    .toLowerCase()
    .replace(/\s+/g, '')
    .replace(/\/+$/, '');
  return raw ? raw : null;
}

/** 归一化 freshness：仅接受 day/week/month/year（大小写不敏感），其余视为未指定。 */
export function normalizeFreshness(freshness: unknown): 'day' | 'week' | 'month' | 'year' | null {
  const raw = String(freshness ?? '')
    .trim()
    .toLowerCase();
  return VALID_FRESHNESS.has(raw) ? (raw as 'day' | 'week' | 'month' | 'year') : null;
}

export interface SearchCacheKeyInput {
  query: string;
  site?: string | null;
  freshness?: string | null;
}

/**
 * 缓存键：归一化 query + site + freshness 的稳定 sha1（`sc1:<hex>`）。
 * 同 key 的条目在库里唯一（`search_cache_entries.cache_key UNIQUE`），命中后复用同一 id。
 */
export function cacheKeyFor(input: SearchCacheKeyInput): string {
  const payload = JSON.stringify([
    normalizeSearchQuery(input.query),
    normalizeSearchSite(input.site),
    normalizeFreshness(input.freshness),
  ]);
  const hex = createHash('sha1').update(payload, 'utf8').digest('hex');
  return `${SEARCH_CACHE_KEY_VERSION}:${hex}`;
}

/**
 * 分层 TTL（毫秒）；返回 0 表示「不缓存」（结果时效太短，落库的新鲜度风险高于收益，调用方应直接请求上游）。
 * - day / week → 0（不缓存）
 * - month → 30 天
 * - year → 180 天
 * - 无/非法 freshness → 7 天
 */
export function ttlMsFor(freshness?: string | null): number {
  const normalized = normalizeFreshness(freshness);
  if (normalized === 'day' || normalized === 'week') return 0;
  if (normalized === 'month') return SEARCH_CACHE_MONTH_TTL_MS;
  if (normalized === 'year') return SEARCH_CACHE_YEAR_TTL_MS;
  return SEARCH_CACHE_DEFAULT_TTL_MS;
}

/** 条目是否可直接复用：状态 valid 且未到过期时间（expiresAt <= 0 视为立即过期）。 */
export function isEntryUsable(
  entry: { status: SearchCacheEntryStatus | string; expiresAt: number } | null | undefined,
  now: number
): boolean {
  if (!entry) return false;
  if (entry.status !== 'valid') return false;
  const expiresAt = Number(entry.expiresAt);
  if (!Number.isFinite(expiresAt) || expiresAt <= 0) return false;
  return now < expiresAt;
}

export interface DecideItemStatusInput {
  /** 上一次落库的状态；缺省按「从未验证过」处理。 */
  prevStatus?: SearchCacheItemStatus | string | null;
  /** 复验得到的 HTTP 状态码；网络层失败时缺省。 */
  httpStatus?: number | null;
  /** 本次抓取正文计算出的内容哈希。 */
  contentHash?: string | null;
  /** 上次落库的内容哈希。 */
  prevHash?: string | null;
  /** 网络/超时/DNS 等错误（只要存在且没有 httpStatus，即视为「仅网络错误」）。 */
  error?: unknown;
}

/** 已死链的 HTTP 状态码：404 不存在、410 已删除、451 法律不可用。 */
const DEAD_HTTP_STATUS = new Set([404, 410, 451]);

/**
 * 结果项状态判定（纯函数，优先级从上到下）：
 * 1. `manual_invalid` 保持不变（用户手动失效不自动复活）；
 * 2. HTTP 404 / 410 / 451 → `dead`；
 * 3. 仅网络错误（无 httpStatus）或其余非 2xx 状态 → `unverified`（暂时无法判定，保留上次结论给调用方参考）；
 * 4. 正文 hash 变化（两次都有 hash 且不同）→ `changed`；
 * 5. 成功且 hash 一致（或双方均无 hash）→ `valid`。
 */
export function decideItemStatus(input: DecideItemStatusInput): SearchCacheItemStatus {
  const prev = input.prevStatus ? String(input.prevStatus) : '';
  if (prev === 'manual_invalid') return 'manual_invalid';

  const status = typeof input.httpStatus === 'number' && Number.isFinite(input.httpStatus) ? input.httpStatus : null;
  if (status !== null) {
    if (DEAD_HTTP_STATUS.has(status)) return 'dead';
    if (status < 200 || status >= 300) return 'unverified';
  } else if (input.error !== undefined && input.error !== null && input.error !== false) {
    // 没有 HTTP 状态码且明确有错误：无法确认页面状态。
    return 'unverified';
  }

  const prevHash = typeof input.prevHash === 'string' && input.prevHash ? input.prevHash : null;
  const nextHash = typeof input.contentHash === 'string' && input.contentHash ? input.contentHash : null;
  if (prevHash && nextHash && prevHash !== nextHash) return 'changed';
  return 'valid';
}

/**
 * 把用户查询转成安全的 FTS5 MATCH 查询串。
 *
 * 每个词用双引号包成短语（内部 `"` 双写转义），因此 FTS5 的运算符（AND/OR/NOT/NEAR/`-`/`:`/`*` 等）
 * 全部按字面处理，不会被注入语法；长度 ≥ 3 的词追加前缀通配 `*` 以提升召回。
 * 返回 null 表示该查询不适合 FTS（空串、全为 1 字符短词）——调用方应回退到 LIKE / 子串匹配。
 */
export function buildFtsQuery(query: unknown): string | null {
  const normalized = normalizeSearchQuery(query);
  if (!normalized) return null;
  const tokens = normalized
    .split(/[^\p{L}\p{N}_.-]+/u)
    .map((t) => t.trim())
    .filter((t) => t.length > 0 && /[\p{L}\p{N}]/u.test(t));
  if (!tokens.length) return null;
  // 全是单字符短词：前缀索引收益低、噪声大，交给 LIKE 回退。
  if (tokens.every((t) => t.length < 2)) return null;
  const parts: string[] = [];
  const seen = new Set<string>();
  for (const token of tokens) {
    if (seen.has(token)) continue;
    seen.add(token);
    const quoted = `"${token.replace(/"/g, '""')}"`;
    parts.push(token.length >= 3 ? `${quoted}*` : quoted);
  }
  if (!parts.length) return null;
  return parts.join(' ');
}

/**
 * 生成 SQLite LIKE 的包含匹配模式（配合 `LIKE ? ESCAPE '\'`）：
 * 小写、压缩空白，并把 `\`、`%`、`_` 用反斜杠转义，用户输入不被当作通配符。
 */
export function buildLikePattern(query: unknown): string {
  const normalized = normalizeSearchQuery(query);
  const escaped = normalized.replace(/[\\%_]/g, (ch) => `\\${ch}`);
  return `%${escaped}%`;
}
