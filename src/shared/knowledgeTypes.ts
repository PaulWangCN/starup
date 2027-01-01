/**
 * 统一知识库（web / file / manual）的共享纯类型（前后端共用）。
 *
 * 约定：只允许 `export interface` / `export type`，不得引入任何运行时值、Node 或浏览器依赖。
 */

/** 知识来源类型：联网搜索结果（web）/ 本地附件（file）/ 手工录入（manual）。 */
export type KnowledgeSourceType = 'web' | 'file' | 'manual';

/** 文档状态：有效 / 死链 / 内容已变化 / 未能验证（网络错误等）/ 用户手动失效。 */
export type KnowledgeDocStatus = 'valid' | 'dead' | 'changed' | 'unverified' | 'manual_invalid';

/** 查询缓存状态：有效 / 已过期（待复验）/ 用户手动失效。 */
export type KnowledgeQueryStatus = 'valid' | 'stale' | 'manual_invalid';

/** 知识文档摘要（列表项，不含正文）。 */
export interface KnowledgeDocumentSummary {
  id: string;
  sourceType: KnowledgeSourceType;
  /** 去重键：web=规范化 URL、file=附件引用、manual=调用方稳定引用。 */
  sourceRef: string;
  /** 原始 URL（web 来源）；其余来源为空串。 */
  url: string;
  title: string;
  snippet: string;
  source: string;
  publishedAt: string | null;
  status: KnowledgeDocStatus;
  contentHash: string | null;
  /** 正文文件相对路径（`<docId>.txt`，相对 dataDir/knowledge）；无正文为 null。 */
  bodyFile: string | null;
  bodyChars: number;
  createdAt: number;
  updatedAt: number;
  lastCheckedAt: number | null;
  lastUsedAt: number | null;
  /** 文档有效期（0 = 不过期，file/manual 默认 0）。 */
  expiresAt: number;
}

/** 查询缓存摘要（一次联网搜索的查询结果集，按 cache_key 去重）。 */
export interface KnowledgeQuerySummary {
  id: string;
  query: string;
  site: string | null;
  freshness: string | null;
  provider: string;
  resultCount: number;
  validCount: number;
  status: KnowledgeQueryStatus;
  createdAt: number;
  lastHitAt: number | null;
  lastVerifiedAt: number | null;
  expiresAt: number;
}

/** 查询⇄文档关联项（link JOIN doc；文档状态与复验信息都在文档层）。 */
export interface KnowledgeQueryItem {
  id: string;
  queryId: string;
  docId: string;
  rank: number;
  title: string;
  snippet: string;
  source: string;
  publishedAt: string | null;
  url: string;
  sourceType: KnowledgeSourceType;
  status: KnowledgeDocStatus;
  contentHash: string | null;
  lastCheckedAt: number | null;
  bodyFile: string | null;
}

/** GET /api/knowledge 列表响应。 */
export interface KnowledgeListResponse {
  total: number;
  documents: KnowledgeDocumentSummary[];
}

/** GET /api/knowledge/:id 详情响应（文档 + 正文切片）。 */
export interface KnowledgeDocumentDetailResponse {
  document: KnowledgeDocumentSummary;
  body: string;
  bodyTruncated: boolean;
  totalChars: number;
}
