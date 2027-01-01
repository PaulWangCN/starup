import Database, { type SqliteDatabase, type SqliteStatement } from '../core/persistence/sqlite';
import * as fs from 'fs';
import * as path from 'path';
import { v4 as uuid } from 'uuid';
import { normalizeThinkingEffort } from '../core/llm/reasoning';
import {
  Agent,
  AgentQuestion,
  AgentQuestionStatus,
  ApprovalRequest,
  ApprovalStatus,
  BadRequestError,
  ConflictError,
  NotFoundError,
  Board,
  BoardStage,
  McpServerRow,
  McpTransport,
  ModelRef,
  PauseKind,
  PlanStatus,
  PlanStep,
  ProductMetricsDismissal,
  ProviderConfig,
  ProviderRecord,
  SessionKind,
  SessionRow,
  StoredAttachment,
  StepStatus,
  TaskArtifact,
  DeliveryReceipt,
  DeliveryReceiptStatus,
  ReceiptCheck,
  TaskCheckpoint,
  CheckpointKind,
  TaskEvent,
  TaskEventPhase,
  TaskEventType,
  TaskHistoryEntry,
  TaskInstruction,
  TaskPlan,
  TaskReport,
  WorkflowWorker,
  WorkerStatus,
  ThinkingEffort,
  TaskReviewComment,
  ReviewCommentSide,
  ReviewCommentStatus,
  PlanRevision,
  CompactionRecord,
  MemoryArchiveEntry,
  MemoryCategory,
  MemoryRecord,
  MemoryScope,
  ProviderProtocol,
  Schedule,
  ScheduleRun,
  TaskRun,
  TaskStatus,
  UiMessage,
  UiToolCall,
  UiAttachment,
  WorkflowRunKind,
  UsageRecord,
  WebProviderKind,
  Workspace,
  WorktreeRecord,
  EvolutionPreferenceRow,
  EvolutionProposalRow,
  EvolutionVersionRow,
  EvolutionEventRow,
  RateLimitWaitRow,
  HookAuditRecord,
  HookAuditStatus,
  HookEvent,
  TraceFailureKind,
  DeliveryStatus,
  DeliveryAction,
  SearchHit,
} from './types';
import type { BrowserEvidence } from './browserEvidence';

/** 任务按需 git 交付动作的持久状态（`task_deliveries` 表；验收本身不写入）。 */
export interface TaskDeliveryRow {
  taskId: string;
  status: DeliveryStatus;
  /** 最近一次执行的交付动作（commit / merge / push）。 */
  lastAction: DeliveryAction | null;
  /** 任务分支上已提交的 commit。 */
  commit: string | null;
  /** 合并到基线分支后的提交 sha。 */
  mergeCommit: string | null;
  mergedAt: number | null;
  branch: string | null;
  baseBranch: string | null;
  error: string | null;
  attempts: number;
  /** 合并冲突自动处理已尝试的次数（兼容旧行/旧写入方可省略，读取时归一为 0）。 */
  conflictAttempts?: number;
  /** 合并冲突涉及的文件（兼容旧行/旧写入方可省略，读取时归一为 []）。 */
  conflictFiles?: string[];
  pushedAt: number | null;
  updatedAt: number;
}
import {
  ApprovalGrant,
  ApprovalGrantContext,
  ApprovalGrantScope,
  grantMatchesContext,
  isGrantActive,
} from './approvalGrants';
import { removeSessionAttachmentDir, sessionDirName } from './chatMedia';
import { createSecretBox, SECRET_ALGO, SecretBox, type SecretKeySource } from './secrets';
import type { ExecAuditEvent } from './sandbox';
import { buildFtsQuery, buildLikePattern, canonicalizeUrl, sliceBody } from './knowledge';
import type {
  KnowledgeDocStatus,
  KnowledgeDocumentSummary,
  KnowledgeQueryItem,
  KnowledgeQueryStatus,
  KnowledgeQuerySummary,
  KnowledgeSourceType,
} from '../shared/knowledgeTypes';

/** `knowledge_documents` 行：统一知识库文档（web / file / manual），按 (source_type, source_ref) 去重。 */
interface KnowledgeDocumentRow {
  id: string;
  source_type: string;
  source_ref: string;
  url: string;
  title: string;
  snippet: string;
  source: string;
  published_at: string | null;
  status: string;
  content_hash: string | null;
  body_file: string | null;
  body_chars: number;
  origin_json: string | null;
  created_at: number;
  updated_at: number;
  last_checked_at: number | null;
  last_used_at: number | null;
  expires_at: number;
}

/** `knowledge_queries` 行：联网搜索查询缓存条目（一次查询的结果集，cache_key 唯一）。 */
interface KnowledgeQueryRow {
  id: string;
  cache_key: string;
  query: string;
  site: string | null;
  freshness: string | null;
  provider: string;
  status: string;
  created_at: number;
  last_hit_at: number | null;
  last_verified_at: number | null;
  expires_at: number;
  result_count: number;
  valid_count: number;
}

/** `knowledge_query_items` 联查归属文档后的行：文档状态与复验结论都取自 `knowledge_documents`。 */
interface KnowledgeQueryItemRow {
  id: string;
  query_id: string;
  doc_id: string;
  rank: number;
  title: string;
  snippet: string;
  source: string;
  published_at: string | null;
  url: string;
  source_type: string;
  status: string;
  content_hash: string | null;
  last_checked_at: number | null;
  body_file: string | null;
}

/** `upsertKnowledgeDocument` 的输入：`body` 为正文全文，由 store 落到 dataDir/knowledge/ 并只存相对路径。 */
export interface KnowledgeDocumentInput {
  /** 可选显式 id（默认生成 uuid；须匹配 [A-Za-z0-9_-]{1,64}）。 */
  id?: string;
  sourceType: KnowledgeSourceType;
  /** 去重键：web=规范化 URL、file=附件引用、manual=调用方稳定引用。 */
  sourceRef: string;
  url?: string | null;
  title?: string;
  snippet?: string;
  source?: string;
  publishedAt?: string | null;
  status?: KnowledgeDocStatus;
  contentHash?: string | null;
  lastCheckedAt?: number | null;
  /** 正文全文（纯文本）；空串/缺省时不写正文文件。 */
  body?: string | null;
  /** 来源元数据（provider / query / site / freshness 等），序列化为 origin_json。 */
  origin?: unknown;
  /** 文档有效期（0 = 不过期，file/manual 默认 0）。 */
  expiresAt?: number | null;
  lastUsedAt?: number | null;
}

/** `upsertKnowledgeQuery` 的输入。 */
export interface KnowledgeQueryInput {
  cacheKey: string;
  query: string;
  site?: string | null;
  freshness?: string | null;
  provider: string;
  expiresAt: number;
}

/** `insertKnowledgeQueryItems` 的输入项：已有文档给 `docId`，新文档就地 `doc` upsert。 */
export interface KnowledgeQueryItemInput {
  /** link 的显式 id（默认生成 uuid；须匹配 [A-Za-z0-9_-]{1,64}）。 */
  id?: string;
  docId?: string;
  doc?: KnowledgeDocumentInput;
  rank?: number;
  title?: string;
  snippet?: string;
  source?: string;
  publishedAt?: string | null;
}

const KNOWLEDGE_SOURCE_TYPES: KnowledgeSourceType[] = ['web', 'file', 'manual'];
const KNOWLEDGE_DOC_STATUS: KnowledgeDocStatus[] = ['valid', 'dead', 'changed', 'unverified', 'manual_invalid'];
const KNOWLEDGE_QUERY_STATUS: KnowledgeQueryStatus[] = ['valid', 'stale', 'manual_invalid'];

/**
 * 存储层会话行：在对外 SessionRow 之上保留旧库兼容列 `allow_consult_exec`。
 * 该列只为兼容旧 SQLite 数据库保留读写（不删列、不清洗已存数据），不再对外暴露，
 * 也不参与「普通咨询是否可执行受控命令」的判定（普通 chat 会话恒定开启）。
 */
export interface StoredSessionRow extends SessionRow {
  allowConsultExec?: boolean;
}

export interface StoredSessionContext {
  sessionId: string;
  summary: string;
  summaryTokens: number;
  cutoffMessageId: string | null;
  cutoffPosition: number;
  compactions: number;
  tokensSaved: number;
  lastModel: string;
  updatedAt: number;
}

export interface StoredCompaction extends CompactionRecord {
  summary: string;
}

/** ACP 消息片段引用：给每条实际发给模型的消息片段分配稳定、递增的 mNNNNN 标签。 */
export interface StoredAcpRef {
  sessionId: string;
  messageId: string;
  partIndex: number;
  partCount: number;
  refNo: number;
  tokens: number;
  createdAt: number;
}

/** ACP 压缩块：模型主动压缩一段消息引用后的摘要，原文仍保留在 messages 表中可恢复。 */
export interface StoredAcpBlock {
  sessionId: string;
  seq: number;
  topic: string;
  summary: string;
  tier: number;
  active: boolean;
  startRef: number;
  endRef: number;
  tokensBefore: number;
  tokensAfter: number;
  createdAt: number;
  updatedAt: number;
  restoredAt: number | null;
}

export interface StoredUsage extends UsageRecord {
  priced: boolean;
}

export interface UsageInsert extends Omit<StoredUsage, 'priced'> {
  priced?: boolean;
}

export interface MessageInput {
  role: 'user' | 'assistant' | 'system' | 'error';
  content: string;
  reasoning?: string | null;
  /** 模型结束原因（length 表示输出被长度上限截断）。 */
  finishReason?: string | null;
  runId?: string | null;
  stopped?: boolean;
  isError?: boolean;
  toolCalls?: UiToolCall[];
  attachmentIds?: string[];
}

export interface StoredAcceptanceReport {
  id: string;
  token: string;
  taskId: string;
  title: string;
  html: string;
  markdown: string;
  createdAt: number;
}

export interface WebStoreOptions {
  /** 32 字节主密钥（hex/base64）；不传则使用数据目录 .secret.key（首次自动生成）。 */
  masterKey?: string | Buffer;
  /** 主密钥来源标记（Electron safeStorage 解出时传 'safeStorage'）。 */
  masterKeySource?: 'masterKey' | 'safeStorage';
}

export interface SecretStatus {
  atRest: string;
  keySource: SecretKeySource;
  keyWarning?: string;
}

export interface ExecAuditInput extends ExecAuditEvent {
  workspaceId?: string | null;
  sessionId?: string | null;
  taskId?: string | null;
}

export interface ExecAuditRecord {
  id: string;
  ts: number;
  workspaceId: string | null;
  sessionId: string | null;
  taskId: string | null;
  command: string;
  backend: string;
  exitCode: number | null;
  durationMs: number;
  timedOut: boolean;
}

export interface HookTrustRecord {
  workspaceId: string;
  enabled: boolean;
  manifestHash: string | null;
  enabledAt: number | null;
  updatedAt: number | null;
}

export interface HookAuditInput {
  workspaceId?: string | null;
  hookId: string;
  hookName?: string;
  event: HookEvent;
  sessionId?: string | null;
  taskId?: string | null;
  runId?: string | null;
  toolName?: string | null;
  command: string;
  status: HookAuditStatus;
  exitCode?: number | null;
  durationMs?: number;
  outputExcerpt?: string;
  reason?: string;
}

interface StoredMessageRow {
  id: string;
  session_id: string;
  role: 'user' | 'assistant' | 'system' | 'error';
  content: string;
  reasoning: string | null;
  finish_reason: string | null;
  tool_calls: string | null;
  created_at: number;
  run_id: string | null;
  stopped: number;
  is_error: number;
  position: number;
}

function parseJson<T>(raw: unknown, fallback: T): T {
  if (raw === null || raw === undefined) return fallback;
  if (typeof raw !== 'string') return (raw as T) ?? fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

/**
 * 事件流的轻量摘要（不带 payload）。供只需要少量事件类型的派生聚合（如进化样本）使用，
 * 避免把整张 task_events 表的全部列与 payload 都反序列化到 JS。
 */
export interface TaskEventBrief {
  taskId: string;
  type: TaskEvent['type'];
  status: TaskEvent['status'];
  detail: string;
  title: string;
  startedAt: number;
}

// ------------------------------------------------------------ 全局搜索（纯文本辅助）
const SEARCH_SNIPPET_CHARS = 120;

/** SQLite LIKE 模式转义：`\`、`%`、`_` 都用反斜杠转义（配合 `ESCAPE '\'`），用户输入不被当作通配符。 */
function escapeLikePattern(text: string): string {
  return text.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

/**
 * 生成命中摘要片段：换行/连续空白压成单个空格，取命中位置附近不超过 120 字的窗口，
 * 首尾被截断时补 `…`；文本里找不到命中（如命中发生在标题、摘录取描述）时取开头片段。
 */
function buildSearchSnippet(rawText: string, query: string, maxLen: number = SEARCH_SNIPPET_CHARS): string {
  const text = String(rawText ?? '').replace(/\s+/g, ' ').trim();
  if (!text) return '';
  if (text.length <= maxLen) return text;
  const at = query ? text.toLowerCase().indexOf(query.toLowerCase()) : -1;
  if (at < 0) return `${text.slice(0, maxLen)}…`;
  const start = Math.max(0, Math.min(at - 30, text.length - maxLen));
  const end = Math.min(text.length, start + maxLen);
  return `${start > 0 ? '…' : ''}${text.slice(start, end)}${end < text.length ? '…' : ''}`;
}

// ------------------------------------------------------------ 对话分叉（纯文本辅助）
/** 分叉会话标题后缀与上限（与新建会话的标题上限 200 一致，这里收得更紧，便于侧栏展示）。 */
const FORK_TITLE_SUFFIX = '（分支）';
const FORK_TITLE_MAX_CHARS = 120;

/** 分叉会话标题：`${原标题}（分支）`，原标题过长时截断加省略号，整体不超过 120 字符。 */
function forkSessionTitle(rawTitle: string): string {
  const base = String(rawTitle ?? '').trim() || '未命名会话';
  const room = FORK_TITLE_MAX_CHARS - FORK_TITLE_SUFFIX.length;
  const clipped = base.length > room ? `${base.slice(0, Math.max(0, room - 1))}…` : base;
  return `${clipped}${FORK_TITLE_SUFFIX}`;
}

/**
 * Web 控制台独立存储：<dataDir>/web.db
 * 与旧的 .starup/starup.db（CLI 会话）物理隔离，不污染历史数据。
 */
export class WebStore {
  readonly dataDir: string;
  readonly dbPath: string;
  private db: SqliteDatabase;
  private stmtCache = new Map<string, SqliteStatement>();
  private static readonly STMT_CACHE_LIMIT = 512;
  private readonly secretBox: SecretBox;
  private modelCacheVersion = -1;
  private modelCache = new Map<string, unknown>();
  /**
   * 会话级消息版本：仅在某个会话的消息被增删（addMessage/deleteMessage/deleteSession）时递增，
   * 供上下文组装等派生缓存精确失效。不能用整体 readVersion —— 运行中写入用量/事件等任何表都会让它变化，
   * 那会让消息缓存频繁落空，失去意义。
   */
  private messageVersions = new Map<string, number>();
  private messageVersionSeq = 0;

  constructor(dataDir: string, options: WebStoreOptions = {}) {
    this.dataDir = path.resolve(dataDir);
    fs.mkdirSync(this.dataDir, { recursive: true });
    // 静态加密密钥必须在读写 provider_configs 之前就绪（主密钥 > 数据目录密钥文件）。
    this.secretBox = createSecretBox(this.dataDir, {
      masterKey: options.masterKey,
      masterKeySource: options.masterKeySource,
    });
    this.dbPath = path.join(this.dataDir, 'web.db');
    this.db = new Database(this.dbPath);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('synchronous = NORMAL');
    this.migrate();
    this.migrateProviderSecrets();
    // 延迟加载，避免 store ↔ roles/boards 的模块初始化环。
    try {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const { ensureSeeded } = require('./seed') as typeof import('./seed');
      ensureSeeded(this);
    } catch (err) {
      console.error('[web] 初始化内置角色或默认看板失败:', err);
    }
  }

  close(): void {
    try {
      this.db.close();
    } catch {
      // ignore
    }
    this.stmtCache.clear();
    this.modelCache.clear();
  }

  /** 当前连接的写入版本；任何成功的写入都会递增，用于让派生只读视图精确失效。 */
  get readVersion(): number {
    return this.db.version;
  }

  /**
   * 请求内/跨请求共享的派生读缓存：按写版本整体失效，不引入过期窗口。
   * 只允许缓存完全由数据库内容推导出的只读结果；依赖文件系统、git 实时状态或进程内运行态的数据不要放进来。
   */
  readThrough<T>(key: string, build: () => T): T {
    const version = this.db.version;
    if (version !== this.modelCacheVersion) {
      this.modelCache.clear();
      this.modelCacheVersion = version;
    }
    if (this.modelCache.has(key)) return this.modelCache.get(key) as T;
    const value = build();
    this.modelCache.set(key, value);
    return value;
  }

  /** 某个会话的消息版本号：消息集合变化（新增/删除/整会话删除）时递增；未变化时保持稳定。 */
  messageVersion(sessionId: string): number {
    return this.messageVersions.get(sessionId) ?? 0;
  }

  private noteMessageChange(sessionId: string): void {
    this.messageVersionSeq += 1;
    this.messageVersions.set(sessionId, this.messageVersionSeq);
  }

  /**
   * 预编译语句 LRU 缓存：列表/看板/收件箱等只读接口一次请求会重复执行几十条固定 SQL，
   * better-sqlite3 的每次 prepare 都要重新解析与编译 SQL。按 SQL 文本复用 Statement，
   * 动态 `IN (?,?,?)` 的有限形态也由有界 LRU 兜底，避免缓存无界增长。
   */
  private stmt(sql: string): SqliteStatement {
    const cached = this.stmtCache.get(sql);
    if (cached) {
      this.stmtCache.delete(sql);
      this.stmtCache.set(sql, cached);
      return cached;
    }
    const prepared = this.db.prepare(sql);
    if (this.stmtCache.size >= WebStore.STMT_CACHE_LIMIT) {
      const oldest = this.stmtCache.keys().next().value;
      if (oldest !== undefined) this.stmtCache.delete(oldest);
    }
    this.stmtCache.set(sql, prepared);
    return prepared;
  }

  /** 批量读取的 IN 查询分片：把任意长度的 id 列表切成安全参数个数的块，避免单条 SQL 变量过多。 */
  private idChunks(ids: string[], size = 400): string[][] {
    const unique: string[] = [];
    const seen = new Set<string>();
    for (const id of ids) {
      if (typeof id !== 'string' || !id || seen.has(id)) continue;
      seen.add(id);
      unique.push(id);
    }
    const out: string[][] = [];
    for (let i = 0; i < unique.length; i += size) out.push(unique.slice(i, i + size));
    return out;
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS provider_configs (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        provider TEXT NOT NULL,
        base_url TEXT NOT NULL DEFAULT '',
        api_key TEXT NOT NULL DEFAULT '',
        protocol TEXT NOT NULL DEFAULT 'openai',
        requires_api_key INTEGER NOT NULL DEFAULT 1,
        models TEXT NOT NULL DEFAULT '[]',
        default_model TEXT NOT NULL DEFAULT '',
        models_source TEXT NOT NULL DEFAULT 'unknown',
        models_fetched_at INTEGER,
        temperature REAL NOT NULL DEFAULT 0.7,
        max_tokens INTEGER NOT NULL DEFAULT 4096,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS workspaces (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        path TEXT NOT NULL,
        base_branch TEXT,
        color TEXT,
        git_habit TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS agents (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        icon TEXT NOT NULL DEFAULT '🤖',
        color TEXT NOT NULL DEFAULT '#6c8cff',
        system_prompt TEXT NOT NULL DEFAULT '',
        model_config_id TEXT,
        model_id TEXT,
        enabled INTEGER NOT NULL DEFAULT 1,
        mcp_server_ids TEXT NOT NULL DEFAULT '[]',
        builtin INTEGER NOT NULL DEFAULT 0,
        role_key TEXT,
        origin TEXT NOT NULL DEFAULT 'user',
        source_task_id TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS mcp_servers (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        slug TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        auto_start INTEGER NOT NULL DEFAULT 1,
        transport TEXT NOT NULL DEFAULT 'stdio',
        command TEXT NOT NULL DEFAULT '',
        args TEXT NOT NULL DEFAULT '[]',
        cwd TEXT NOT NULL DEFAULT '',
        env TEXT NOT NULL DEFAULT '{}',
        url TEXT NOT NULL DEFAULT '',
        headers TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS worktrees (
        id TEXT PRIMARY KEY,
        session_id TEXT,
        repo_root TEXT NOT NULL,
        repo_name TEXT NOT NULL,
        path TEXT NOT NULL,
        branch TEXT NOT NULL,
        base_branch TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        removed_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        workspace_id TEXT NOT NULL,
        workspace_path TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        agent_name TEXT NOT NULL DEFAULT '',
        agent_icon TEXT NOT NULL DEFAULT '🤖',
        agent_color TEXT NOT NULL DEFAULT '#6c8cff',
        cwd TEXT NOT NULL,
        isolation INTEGER NOT NULL DEFAULT 1,
        git_mode TEXT NOT NULL DEFAULT 'worktree',
        branch TEXT,
        base_branch TEXT,
        worktree_id TEXT,
        model_config_id TEXT,
        model_id TEXT,
        thinking_effort TEXT NOT NULL DEFAULT 'auto',
        allow_consult_exec INTEGER NOT NULL DEFAULT 0,
        task_status TEXT,
        task_order REAL,
        status_changed_at INTEGER,
        board_id TEXT,
        auto_flow INTEGER NOT NULL DEFAULT 0,
        parent_task_id TEXT,
        plan_step_id TEXT,
        budget_max_cost_usd REAL NOT NULL DEFAULT 0,
        budget_max_tokens INTEGER NOT NULL DEFAULT 0,
        budget_max_wall_minutes REAL NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        last_message_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_sessions_kind ON sessions(kind);
      CREATE INDEX IF NOT EXISTS idx_sessions_workspace ON sessions(workspace_id);
      CREATE INDEX IF NOT EXISTS idx_sessions_agent ON sessions(agent_id);
      CREATE TABLE IF NOT EXISTS session_drafts (
        session_id TEXT PRIMARY KEY,
        text TEXT NOT NULL DEFAULT '',
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS draft_attachments (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        position INTEGER NOT NULL DEFAULT 0,
        kind TEXT NOT NULL DEFAULT 'image',
        mime TEXT NOT NULL,
        name TEXT NOT NULL,
        size INTEGER NOT NULL,
        file_name TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_draft_attachments_session ON draft_attachments(session_id, position);
      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        role TEXT NOT NULL,
        content TEXT NOT NULL DEFAULT '',
        reasoning TEXT,
        tool_calls TEXT,
        created_at INTEGER NOT NULL,
        run_id TEXT,
        stopped INTEGER NOT NULL DEFAULT 0,
        is_error INTEGER NOT NULL DEFAULT 0,
        finish_reason TEXT,
        position INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(session_id, position);
      CREATE TABLE IF NOT EXISTS message_attachments (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        message_id TEXT,
        position INTEGER NOT NULL DEFAULT 0,
        kind TEXT NOT NULL DEFAULT 'image',
        mime TEXT NOT NULL,
        name TEXT NOT NULL,
        size INTEGER NOT NULL,
        file_name TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_attachments_session ON message_attachments(session_id);
      CREATE INDEX IF NOT EXISTS idx_attachments_message ON message_attachments(message_id);
      CREATE TABLE IF NOT EXISTS task_status_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        from_status TEXT,
        to_status TEXT NOT NULL,
        changed_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_task_history_session ON task_status_history(session_id);
      CREATE TABLE IF NOT EXISTS boards (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        icon TEXT NOT NULL DEFAULT '🧭',
        color TEXT NOT NULL DEFAULT '#6c8cff',
        stages TEXT NOT NULL DEFAULT '[]',
        agent_ids TEXT NOT NULL DEFAULT '[]',
        coordinator_agent_id TEXT,
        auto_flow INTEGER NOT NULL DEFAULT 0,
        max_steps INTEGER NOT NULL DEFAULT 12,
        max_attempts INTEGER NOT NULL DEFAULT 2,
        max_runs INTEGER NOT NULL DEFAULT 40,
        builtin INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS task_plans (
        task_id TEXT PRIMARY KEY,
        summary TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'planning',
        pause_reason TEXT,
        pause_kind TEXT,
        error TEXT,
        run_count INTEGER NOT NULL DEFAULT 0,
        auto_rework_count INTEGER NOT NULL DEFAULT 0,
        feedback TEXT,
        degraded INTEGER NOT NULL DEFAULT 0,
        scheduling_version INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS plan_steps (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        instruction TEXT NOT NULL DEFAULT '',
        agent_id TEXT NOT NULL,
        model_config_id TEXT,
        model_id TEXT,
        depends_on TEXT NOT NULL DEFAULT '[]',
        acceptance TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL DEFAULT 'pending',
        attempts INTEGER NOT NULL DEFAULT 0,
        output TEXT,
        error TEXT,
        session_id TEXT,
        started_at INTEGER,
        finished_at INTEGER,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_plan_steps_task ON plan_steps(task_id, seq);
      CREATE TABLE IF NOT EXISTS task_runs (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        step_id TEXT,
        stage_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'running',
        session_id TEXT,
        error TEXT,
        summary TEXT,
        started_at INTEGER NOT NULL,
        finished_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_task_runs_task ON task_runs(task_id, started_at);
      CREATE TABLE IF NOT EXISTS task_artifacts (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        step_id TEXT,
        stage_id TEXT,
        type TEXT NOT NULL DEFAULT 'note',
        title TEXT NOT NULL DEFAULT '',
        content TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_task_artifacts_task ON task_artifacts(task_id, created_at);
      CREATE TABLE IF NOT EXISTS task_events (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        type TEXT NOT NULL,
        phase TEXT NOT NULL DEFAULT 'system',
        actor_kind TEXT NOT NULL DEFAULT 'system',
        actor_name TEXT NOT NULL DEFAULT '',
        title TEXT NOT NULL DEFAULT '',
        detail TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'info',
        parent_id TEXT,
        run_id TEXT,
        started_at INTEGER NOT NULL,
        ended_at INTEGER,
        artifact_id TEXT,
        payload TEXT NOT NULL DEFAULT '{}'
      );
      CREATE INDEX IF NOT EXISTS idx_task_events_task ON task_events(task_id, seq);
      CREATE INDEX IF NOT EXISTS idx_task_events_started ON task_events(started_at DESC);
      CREATE INDEX IF NOT EXISTS idx_task_events_actor_type ON task_events(actor_kind, type, task_id);
      CREATE INDEX IF NOT EXISTS idx_task_events_type_task ON task_events(type, task_id);
      CREATE INDEX IF NOT EXISTS idx_task_events_type_started ON task_events(type, started_at DESC);
      CREATE TABLE IF NOT EXISTS plan_revisions (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        version INTEGER NOT NULL DEFAULT 1,
        kind TEXT NOT NULL,
        summary TEXT NOT NULL DEFAULT '',
        steps TEXT NOT NULL DEFAULT '[]',
        comment TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_plan_revisions_task ON plan_revisions(task_id, created_at);
      CREATE TABLE IF NOT EXISTS task_instructions (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        content TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        created_at INTEGER NOT NULL,
        applied_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_task_instructions_task ON task_instructions(task_id, created_at);
      CREATE TABLE IF NOT EXISTS workflow_workers (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        name TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'queued',
        session_id TEXT,
        cwd TEXT NOT NULL DEFAULT '',
        branch TEXT,
        worktree_path TEXT,
        report TEXT,
        error TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        merged_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_workflow_workers_task ON workflow_workers(task_id, created_at);
      CREATE TABLE IF NOT EXISTS task_reports (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        title TEXT NOT NULL,
        summary TEXT NOT NULL DEFAULT '',
        body TEXT,
        created_at INTEGER NOT NULL,
        read_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_task_reports_task ON task_reports(task_id, created_at);
      CREATE TABLE IF NOT EXISTS task_checkpoints (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        step_id TEXT,
        kind TEXT NOT NULL DEFAULT 'manual',
        label TEXT NOT NULL DEFAULT '',
        reason TEXT NOT NULL DEFAULT '',
        commit_sha TEXT NOT NULL,
        ref_name TEXT NOT NULL,
        branch TEXT,
        files TEXT NOT NULL DEFAULT '[]',
        file_count INTEGER NOT NULL DEFAULT 0,
        insertions INTEGER NOT NULL DEFAULT 0,
        deletions INTEGER NOT NULL DEFAULT 0,
        completed_through INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_task_checkpoints_task ON task_checkpoints(task_id, created_at);
      CREATE TABLE IF NOT EXISTS approvals (
        id TEXT PRIMARY KEY,
        task_id TEXT,
        session_id TEXT NOT NULL,
        run_id TEXT,
        agent_name TEXT NOT NULL DEFAULT '',
        tool_name TEXT NOT NULL,
        action_key TEXT NOT NULL,
        category TEXT NOT NULL,
        title TEXT NOT NULL DEFAULT '',
        detail TEXT NOT NULL DEFAULT '',
        target TEXT NOT NULL DEFAULT '',
        effect TEXT NOT NULL DEFAULT '',
        risk TEXT NOT NULL DEFAULT 'medium',
        rationale TEXT,
        status TEXT NOT NULL DEFAULT 'pending',
        decision_note TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        decided_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_approvals_status ON approvals(status, created_at);
      CREATE INDEX IF NOT EXISTS idx_approvals_session ON approvals(session_id, created_at);
      CREATE TABLE IF NOT EXISTS session_contexts (
        session_id TEXT PRIMARY KEY,
        summary TEXT NOT NULL DEFAULT '',
        summary_tokens INTEGER NOT NULL DEFAULT 0,
        cutoff_message_id TEXT,
        cutoff_position INTEGER NOT NULL DEFAULT 0,
        compactions INTEGER NOT NULL DEFAULT 0,
        tokens_saved INTEGER NOT NULL DEFAULT 0,
        last_model TEXT NOT NULL DEFAULT '',
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS compactions (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        mode TEXT NOT NULL DEFAULT 'manual',
        model TEXT NOT NULL DEFAULT '',
        tokens_before INTEGER NOT NULL DEFAULT 0,
        tokens_after INTEGER NOT NULL DEFAULT 0,
        saved_tokens INTEGER NOT NULL DEFAULT 0,
        summarized_messages INTEGER NOT NULL DEFAULT 0,
        kept_messages INTEGER NOT NULL DEFAULT 0,
        summary TEXT NOT NULL DEFAULT '',
        duration_ms INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_compactions_session ON compactions(session_id, created_at);
      CREATE TABLE IF NOT EXISTS acp_message_refs (
        session_id TEXT NOT NULL,
        message_id TEXT NOT NULL,
        part_index INTEGER NOT NULL DEFAULT 0,
        part_count INTEGER NOT NULL DEFAULT 1,
        ref_no INTEGER NOT NULL,
        tokens INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (session_id, message_id, part_index),
        UNIQUE (session_id, ref_no)
      );
      CREATE TABLE IF NOT EXISTS acp_blocks (
        session_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        topic TEXT NOT NULL DEFAULT '',
        summary TEXT NOT NULL,
        tier INTEGER NOT NULL DEFAULT 1,
        active INTEGER NOT NULL DEFAULT 1,
        start_ref INTEGER NOT NULL,
        end_ref INTEGER NOT NULL,
        tokens_before INTEGER NOT NULL DEFAULT 0,
        tokens_after INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        restored_at INTEGER,
        PRIMARY KEY (session_id, seq)
      );
      CREATE INDEX IF NOT EXISTS idx_acp_blocks_session ON acp_blocks(session_id, seq);
      CREATE TABLE IF NOT EXISTS model_usage (
        id TEXT PRIMARY KEY,
        session_id TEXT,
        run_id TEXT,
        task_id TEXT,
        agent_id TEXT,
        config_id TEXT,
        provider TEXT NOT NULL DEFAULT '',
        model TEXT NOT NULL DEFAULT '',
        protocol TEXT NOT NULL DEFAULT 'openai',
        prompt_tokens INTEGER NOT NULL DEFAULT 0,
        completion_tokens INTEGER NOT NULL DEFAULT 0,
        total_tokens INTEGER NOT NULL DEFAULT 0,
        cached_tokens INTEGER NOT NULL DEFAULT 0,
        cache_write_tokens INTEGER NOT NULL DEFAULT 0,
        reasoning_tokens INTEGER NOT NULL DEFAULT 0,
        cost_usd REAL NOT NULL DEFAULT 0,
        priced INTEGER NOT NULL DEFAULT 0,
        pricing_source TEXT NOT NULL DEFAULT '',
        source TEXT NOT NULL DEFAULT 'chat',
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_model_usage_created ON model_usage(created_at);
      CREATE INDEX IF NOT EXISTS idx_model_usage_session ON model_usage(session_id, created_at);
      CREATE TABLE IF NOT EXISTS memories (
        id TEXT PRIMARY KEY,
        content TEXT NOT NULL,
        scope TEXT NOT NULL DEFAULT 'user',
        category TEXT NOT NULL DEFAULT 'fact',
        tags TEXT NOT NULL DEFAULT '[]',
        pinned INTEGER NOT NULL DEFAULT 0,
        enabled INTEGER NOT NULL DEFAULT 1,
        source TEXT NOT NULL DEFAULT 'manual',
        confidence REAL NOT NULL DEFAULT 1,
        session_id TEXT,
        workspace_id TEXT,
        agent_id TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        last_used_at INTEGER,
        use_count INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_memories_scope ON memories(scope, enabled, updated_at);
      CREATE INDEX IF NOT EXISTS idx_memories_session ON memories(session_id);
      CREATE INDEX IF NOT EXISTS idx_memories_workspace ON memories(workspace_id);
      CREATE TABLE IF NOT EXISTS acceptance_reports (
        id TEXT PRIMARY KEY,
        token TEXT NOT NULL UNIQUE,
        task_id TEXT NOT NULL,
        title TEXT NOT NULL DEFAULT '',
        html TEXT NOT NULL,
        markdown TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_acceptance_reports_task ON acceptance_reports(task_id, created_at);
      CREATE TABLE IF NOT EXISTS browser_evidence (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        step_id TEXT,
        url TEXT NOT NULL,
        final_url TEXT NOT NULL,
        title TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL,
        screenshot_file TEXT,
        console_errors TEXT NOT NULL DEFAULT '[]',
        network_failures TEXT NOT NULL DEFAULT '[]',
        error TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_browser_evidence_task ON browser_evidence(task_id, created_at);
      CREATE TABLE IF NOT EXISTS agent_questions (
        id TEXT PRIMARY KEY,
        task_id TEXT,
        session_id TEXT NOT NULL,
        run_id TEXT,
        agent_name TEXT NOT NULL DEFAULT '',
        title TEXT NOT NULL,
        detail TEXT NOT NULL DEFAULT '',
        options TEXT NOT NULL DEFAULT '[]',
        allow_multiple INTEGER NOT NULL DEFAULT 0,
        allow_free_text INTEGER NOT NULL DEFAULT 1,
        status TEXT NOT NULL DEFAULT 'pending',
        selected TEXT NOT NULL DEFAULT '[]',
        answer_text TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        answered_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_agent_questions_status ON agent_questions(status, created_at);
      CREATE INDEX IF NOT EXISTS idx_agent_questions_task ON agent_questions(task_id, status);
      CREATE INDEX IF NOT EXISTS idx_agent_questions_session ON agent_questions(session_id, status);
      CREATE TABLE IF NOT EXISTS task_review_comments (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        file_path TEXT NOT NULL,
        line_no INTEGER NOT NULL,
        side TEXT NOT NULL DEFAULT 'new',
        line_text TEXT NOT NULL DEFAULT '',
        body TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'open',
        created_at INTEGER NOT NULL,
        sent_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_task_review_comments_task ON task_review_comments(task_id, status, created_at);
      CREATE TABLE IF NOT EXISTS schedules (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        prompt TEXT NOT NULL,
        trigger_type TEXT NOT NULL DEFAULT 'cron',
        cron_expr TEXT,
        interval_minutes INTEGER,
        run_at INTEGER,
        next_run_at INTEGER,
        enabled INTEGER NOT NULL DEFAULT 1,
        auto_paused INTEGER NOT NULL DEFAULT 0,
        target TEXT NOT NULL DEFAULT 'task',
        workspace_id TEXT,
        agent_id TEXT,
        isolation INTEGER NOT NULL DEFAULT 0,
        auto_approve_plan INTEGER NOT NULL DEFAULT 0,
        gate_command TEXT NOT NULL DEFAULT '',
        last_run_at INTEGER,
        last_status TEXT,
        last_error TEXT,
        consecutive_failures INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_schedules_due ON schedules(enabled, next_run_at);
      CREATE TABLE IF NOT EXISTS schedule_runs (
        id TEXT PRIMARY KEY,
        schedule_id TEXT NOT NULL,
        schedule_name TEXT NOT NULL DEFAULT '',
        trigger_kind TEXT NOT NULL DEFAULT 'schedule',
        status TEXT NOT NULL,
        target TEXT NOT NULL DEFAULT 'task',
        scheduled_for INTEGER NOT NULL,
        started_at INTEGER NOT NULL,
        finished_at INTEGER NOT NULL,
        session_id TEXT,
        task_id TEXT,
        auto_approve_plan INTEGER NOT NULL DEFAULT 0,
        summary TEXT NOT NULL DEFAULT '',
        error TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_schedule_runs_schedule ON schedule_runs(schedule_id, started_at);
      CREATE INDEX IF NOT EXISTS idx_schedule_runs_started ON schedule_runs(started_at);
      CREATE TABLE IF NOT EXISTS exec_audit (
        id TEXT PRIMARY KEY,
        ts INTEGER NOT NULL,
        workspace_id TEXT,
        session_id TEXT,
        task_id TEXT,
        command TEXT NOT NULL DEFAULT '',
        backend TEXT NOT NULL,
        exit_code INTEGER,
        duration_ms INTEGER NOT NULL DEFAULT 0,
        timed_out INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_exec_audit_ts ON exec_audit(ts DESC);

      -- 交付回执：把「代理说做完了」变成机器可核验、可复现、可校验完整性的交付证据
      CREATE TABLE IF NOT EXISTS delivery_receipts (
        id TEXT PRIMARY KEY,
        task_id TEXT,
        session_id TEXT,
        workspace_id TEXT,
        created_at INTEGER NOT NULL,
        status TEXT NOT NULL,
        clean INTEGER NOT NULL DEFAULT 0,
        commit_sha TEXT,
        branch TEXT,
        dirty INTEGER NOT NULL DEFAULT 0,
        dirty_files_json TEXT NOT NULL DEFAULT '[]',
        changed_files_json TEXT NOT NULL DEFAULT '[]',
        diff_stat TEXT NOT NULL DEFAULT '',
        mode TEXT NOT NULL DEFAULT 'cwd',
        no_repo INTEGER NOT NULL DEFAULT 0,
        checks_json TEXT NOT NULL DEFAULT '[]',
        summary TEXT NOT NULL DEFAULT '',
        reason TEXT NOT NULL DEFAULT '',
        cwd TEXT NOT NULL DEFAULT '',
        duration_ms INTEGER NOT NULL DEFAULT 0,
        payload_hash TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_delivery_receipts_task ON delivery_receipts(task_id, created_at DESC);

      -- 按需 git 交付动作（commit / merge / push）的每任务持久状态
      CREATE TABLE IF NOT EXISTS task_deliveries (
        task_id TEXT PRIMARY KEY,
        status TEXT NOT NULL DEFAULT 'pending',
        last_action TEXT,
        commit_sha TEXT,
        merge_sha TEXT,
        merged_at INTEGER,
        branch TEXT,
        base_branch TEXT,
        error TEXT,
        attempts INTEGER NOT NULL DEFAULT 0,
        conflict_attempts INTEGER NOT NULL DEFAULT 0,
        conflict_files_json TEXT NOT NULL DEFAULT '[]',
        pushed_at INTEGER,
        updated_at INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_task_deliveries_status ON task_deliveries(status, updated_at DESC);

      -- AI 自我迭代：用户习惯档案（手工 / 系统学习 / 提案激活）
      CREATE TABLE IF NOT EXISTS evolution_preferences (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        instruction TEXT NOT NULL,
        category TEXT NOT NULL DEFAULT 'general',
        source TEXT NOT NULL DEFAULT 'user',
        status TEXT NOT NULL DEFAULT 'active',
        evidence TEXT NOT NULL DEFAULT '{}',
        pattern_key TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        accepted_at INTEGER,
        applied_count INTEGER NOT NULL DEFAULT 0,
        last_applied_at INTEGER
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_evolution_preferences_pattern
        ON evolution_preferences(pattern_key) WHERE pattern_key IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_evolution_preferences_status ON evolution_preferences(status, updated_at DESC);
      -- 证据驱动的调优提案（白名单 patch）
      CREATE TABLE IF NOT EXISTS evolution_proposals (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        title TEXT NOT NULL,
        rationale TEXT NOT NULL DEFAULT '',
        evidence TEXT NOT NULL DEFAULT '{}',
        patch TEXT NOT NULL DEFAULT '{}',
        status TEXT NOT NULL DEFAULT 'draft',
        mode TEXT,
        before_metrics TEXT,
        dedupe_key TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        applied_at INTEGER,
        rolled_back_at INTEGER,
        version_id TEXT
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_evolution_proposals_dedupe
        ON evolution_proposals(dedupe_key) WHERE dedupe_key <> '';
      CREATE INDEX IF NOT EXISTS idx_evolution_proposals_status ON evolution_proposals(status, created_at DESC);
      -- harness 版本快照：每次应用 / 回滚生成一个新版本，历史链只增不改
      CREATE TABLE IF NOT EXISTS evolution_versions (
        id TEXT PRIMARY KEY,
        version INTEGER NOT NULL UNIQUE,
        created_at INTEGER NOT NULL,
        note TEXT NOT NULL DEFAULT '',
        proposal_id TEXT,
        parent_version_id TEXT,
        kind TEXT NOT NULL DEFAULT 'apply',
        snapshot TEXT NOT NULL DEFAULT '{}',
        prev_snapshot TEXT,
        status TEXT NOT NULL DEFAULT 'active',
        trial INTEGER NOT NULL DEFAULT 0,
        baseline TEXT,
        rolled_back_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_evolution_versions_status ON evolution_versions(status, version DESC);
      -- 成长轨迹：学习、采纳、应用、回滚、设置变更
      CREATE TABLE IF NOT EXISTS evolution_events (
        id TEXT PRIMARY KEY,
        type TEXT NOT NULL,
        summary TEXT NOT NULL DEFAULT '',
        detail TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_evolution_events_created ON evolution_events(created_at DESC);
      -- 限流等待账本：进入冷却等待时写一条，恢复/中止/重启时收口；用于扣除预算执行时长与重启后自动续跑。
      CREATE TABLE IF NOT EXISTS rate_limit_waits (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        run_id TEXT NOT NULL,
        task_id TEXT,
        provider_key TEXT NOT NULL DEFAULT '',
        session_kind TEXT NOT NULL DEFAULT '',
        attempt INTEGER NOT NULL DEFAULT 0,
        reason TEXT NOT NULL DEFAULT 'rate_limit',
        started_at INTEGER NOT NULL,
        resume_at INTEGER NOT NULL,
        ended_at INTEGER,
        outcome TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_rate_limit_waits_open ON rate_limit_waits(ended_at, session_id);
      CREATE INDEX IF NOT EXISTS idx_rate_limit_waits_task ON rate_limit_waits(task_id, started_at);
      -- 工作区 Hooks v1：显式信任记录（只有用户显式启用且清单指纹一致才执行）+ 执行审计。
      CREATE TABLE IF NOT EXISTS hook_trust (
        workspace_id TEXT PRIMARY KEY,
        enabled INTEGER NOT NULL DEFAULT 0,
        manifest_hash TEXT,
        enabled_at INTEGER,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS hook_audit (
        id TEXT PRIMARY KEY,
        workspace_id TEXT,
        hook_id TEXT NOT NULL,
        hook_name TEXT NOT NULL DEFAULT '',
        event TEXT NOT NULL,
        session_id TEXT,
        task_id TEXT,
        run_id TEXT,
        tool_name TEXT,
        command TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL,
        exit_code INTEGER,
        duration_ms INTEGER NOT NULL DEFAULT 0,
        output_excerpt TEXT NOT NULL DEFAULT '',
        reason TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_hook_audit_ws_created ON hook_audit(workspace_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_hook_audit_created ON hook_audit(created_at DESC);
      -- 审批作用域授权：用户选择“本会话 / 本任务 / 本工作区”后生成的有期限授权（只把 ask 提升为 auto，不能绕过 deny）。
      CREATE TABLE IF NOT EXISTS approval_grants (
        id TEXT PRIMARY KEY,
        scope TEXT NOT NULL,
        scope_id TEXT NOT NULL,
        action_key TEXT NOT NULL,
        category TEXT NOT NULL DEFAULT '',
        tool_name TEXT NOT NULL DEFAULT '',
        title TEXT NOT NULL DEFAULT '',
        approval_id TEXT,
        created_at INTEGER NOT NULL,
        expires_at INTEGER,
        revoked_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_approval_grants_action ON approval_grants(action_key, scope, scope_id);
      CREATE INDEX IF NOT EXISTS idx_approval_grants_created ON approval_grants(created_at DESC);
      -- 长期记忆（对齐 icex-dsh-memory 语义）：归档与每会话一次的注入摘要快照。
      -- memory_candidates 已废弃：候选记忆机制已移除，仅保留历史建表语句兼容旧库（不 DROP、不读写、不删数据）。
      CREATE TABLE IF NOT EXISTS memory_candidates (
        id TEXT PRIMARY KEY,
        text TEXT NOT NULL,
        src TEXT NOT NULL DEFAULT '',
        scope TEXT NOT NULL DEFAULT 'global',
        workspace_id TEXT,
        created_at INTEGER NOT NULL,
        decision TEXT,
        decision_reason TEXT NOT NULL DEFAULT '',
        decision_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_memory_candidates_ws ON memory_candidates(workspace_id, created_at);
      CREATE TABLE IF NOT EXISTS memory_archive (
        id TEXT PRIMARY KEY,
        content TEXT NOT NULL,
        category TEXT NOT NULL DEFAULT 'fact',
        scope TEXT NOT NULL DEFAULT 'user',
        workspace_id TEXT,
        source TEXT NOT NULL DEFAULT 'manual',
        source_ref TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        archived_at INTEGER NOT NULL,
        reason TEXT NOT NULL DEFAULT ''
      );
      CREATE INDEX IF NOT EXISTS idx_memory_archive_ws ON memory_archive(workspace_id, archived_at);
      CREATE TABLE IF NOT EXISTS memory_digests (
        session_id TEXT PRIMARY KEY,
        block TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      -- 产品度量「可以删减的复杂度」建议的忽略记录：到期后自动恢复显示（无需清理行）。
      CREATE TABLE IF NOT EXISTS metric_suggestion_dismissals (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        dismissed_until INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_metric_dismissals_until ON metric_suggestion_dismissals(dismissed_until);
      -- 统一知识库：文档（web 搜索结果 / file 附件 / manual 手工，按 (source_type, source_ref) 去重合并）
      -- + FTS5 全文索引（正文入索引） + 查询缓存（一次联网搜索的结果集，cache_key 唯一）及其文档关联。
      -- 正文文件放 <dataDir>/knowledge/<docId>.txt，documents 表只存相对路径 body_file。
      CREATE TABLE IF NOT EXISTS knowledge_documents (
        id TEXT PRIMARY KEY,
        source_type TEXT NOT NULL DEFAULT 'web',
        source_ref TEXT NOT NULL,
        url TEXT NOT NULL DEFAULT '',
        title TEXT NOT NULL DEFAULT '',
        snippet TEXT NOT NULL DEFAULT '',
        source TEXT NOT NULL DEFAULT '',
        published_at TEXT,
        status TEXT NOT NULL DEFAULT 'valid',
        content_hash TEXT,
        body_file TEXT,
        body_chars INTEGER NOT NULL DEFAULT 0,
        origin_json TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        last_checked_at INTEGER,
        last_used_at INTEGER,
        expires_at INTEGER NOT NULL DEFAULT 0
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_knowledge_documents_ref ON knowledge_documents(source_type, source_ref);
      CREATE INDEX IF NOT EXISTS idx_knowledge_documents_updated ON knowledge_documents(updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_knowledge_documents_status ON knowledge_documents(status);
      CREATE INDEX IF NOT EXISTS idx_knowledge_documents_type ON knowledge_documents(source_type);
      -- FTS5 全文索引：每篇文档一行（正文 body 入索引），doc_id / source_type 为 UNINDEXED 关联列。
      CREATE VIRTUAL TABLE IF NOT EXISTS knowledge_fts USING fts5(
        title,
        snippet,
        body,
        url,
        doc_id UNINDEXED,
        source_type UNINDEXED
      );
      CREATE TABLE IF NOT EXISTS knowledge_queries (
        id TEXT PRIMARY KEY,
        cache_key TEXT NOT NULL UNIQUE,
        query TEXT NOT NULL,
        site TEXT,
        freshness TEXT,
        provider TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'valid',
        created_at INTEGER NOT NULL,
        last_hit_at INTEGER,
        last_verified_at INTEGER,
        expires_at INTEGER NOT NULL DEFAULT 0,
        result_count INTEGER NOT NULL DEFAULT 0,
        valid_count INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_knowledge_queries_created ON knowledge_queries(created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_knowledge_queries_expires ON knowledge_queries(expires_at);
      CREATE INDEX IF NOT EXISTS idx_knowledge_queries_status ON knowledge_queries(status);
      -- 查询⇄文档关联：rank / title / snippet / source / published_at 记录该查询下的原始结果位次与展示文本。
      CREATE TABLE IF NOT EXISTS knowledge_query_items (
        id TEXT PRIMARY KEY,
        query_id TEXT NOT NULL REFERENCES knowledge_queries(id) ON DELETE CASCADE,
        doc_id TEXT NOT NULL REFERENCES knowledge_documents(id) ON DELETE CASCADE,
        rank INTEGER NOT NULL DEFAULT 0,
        title TEXT NOT NULL DEFAULT '',
        snippet TEXT NOT NULL DEFAULT '',
        source TEXT NOT NULL DEFAULT '',
        published_at TEXT,
        created_at INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_knowledge_query_items_query ON knowledge_query_items(query_id, rank);
      CREATE INDEX IF NOT EXISTS idx_knowledge_query_items_doc ON knowledge_query_items(doc_id);
    `);
    // git 交付解耦：工作区 git 习惯与交付动作状态（merge sha / 合并时间 / 最近动作）。
    this.ensureColumn('workspaces', 'git_habit', "TEXT NOT NULL DEFAULT ''");
    this.ensureColumn('task_deliveries', 'merge_sha', 'TEXT');
    this.ensureColumn('task_deliveries', 'merged_at', 'INTEGER');
    this.ensureColumn('task_deliveries', 'last_action', 'TEXT');
    this.ensureColumn('task_deliveries', 'conflict_attempts', 'INTEGER NOT NULL DEFAULT 0');
    this.ensureColumn('task_deliveries', 'conflict_files_json', "TEXT NOT NULL DEFAULT '[]'");
    this.ensureColumn('memories', 'source_ref', "TEXT NOT NULL DEFAULT ''");
    // 记忆不再有 title 字段（方案 A：彻底移除）：旧库一次性幂等删列，新建库建表已不含该列。
    // 索引 idx_memories_* 均不引用 title；旧版 SQLite（< 3.35）不支持 DROP COLUMN 时仅记录日志，不阻断启动。
    try {
      const memoryCols = this.stmt('PRAGMA table_info(memories)').all() as Array<{ name: string }>;
      if (memoryCols.some((c) => c.name === 'title')) {
        this.db.exec('ALTER TABLE memories DROP COLUMN title');
      }
    } catch (err) {
      console.error('[web] 记忆 title 删列迁移失败（旧库保留 title 列，读写均不再涉及该列）:', err);
    }
    // 定时任务前置检查（gate）：可选 shell 命令，退出码 0 才真正触发。
    this.ensureColumn('schedules', 'gate_command', "TEXT NOT NULL DEFAULT ''");
    this.ensureColumn('agents', 'builtin', 'INTEGER NOT NULL DEFAULT 0');
    this.ensureColumn('agents', 'role_key', 'TEXT');
    // 2.8：Agent 来源（内置总控 / 用户创建 / 主控按需生成的动态专家）。
    this.ensureColumn('agents', 'origin', "TEXT NOT NULL DEFAULT 'user'");
    this.ensureColumn('agents', 'source_task_id', 'TEXT');
    if (!this.getSetting('migration_2_8_agent_origin')) {
      this.db.exec(`
        UPDATE agents SET origin = CASE WHEN builtin = 1 THEN 'builtin' ELSE 'user' END;
      `);
      this.setSetting('migration_2_8_agent_origin', String(Date.now()));
    }
    this.ensureColumn('sessions', 'board_id', 'TEXT');
    this.ensureColumn('sessions', 'auto_flow', 'INTEGER NOT NULL DEFAULT 0');
    this.ensureColumn('sessions', 'parent_task_id', 'TEXT');
    this.ensureColumn('sessions', 'plan_step_id', 'TEXT');
    // 2.9：对话/步骤委派出的隐藏只读子会话归属（用于级联清理与来源追踪）。
    this.ensureColumn('sessions', 'parent_session_id', 'TEXT');
    this.ensureColumn('sessions', 'archived_at', 'INTEGER');
    this.ensureColumn('sessions', 'thinking_effort', "TEXT NOT NULL DEFAULT 'auto'");
    this.ensureColumn('sessions', 'allow_consult_exec', 'INTEGER NOT NULL DEFAULT 0');
    this.ensureColumn('messages', 'finish_reason', 'TEXT');
    // 任务级护栏：费用（美元）/ Token / 累计执行时长（分钟），0 表示不限制。
    this.ensureColumn('sessions', 'budget_max_cost_usd', 'REAL NOT NULL DEFAULT 0');
    this.ensureColumn('sessions', 'budget_max_tokens', 'INTEGER NOT NULL DEFAULT 0');
    this.ensureColumn('sessions', 'budget_max_wall_minutes', 'REAL NOT NULL DEFAULT 0');
    // 2.1：计划确认模式（旧看板默认 auto，保持原有自动执行行为）、验收与版本、计划评审与事件流表。
    this.ensureColumn('boards', 'plan_approval', "TEXT NOT NULL DEFAULT 'auto'");
    this.ensureColumn('task_plans', 'version', 'INTEGER NOT NULL DEFAULT 1');
    this.ensureColumn('task_plans', 'approved_at', 'INTEGER');
    this.ensureColumn('task_plans', 'accepted_at', 'INTEGER');
    this.ensureColumn('task_plans', 'rework_count', 'INTEGER NOT NULL DEFAULT 0');
    // 自动返工：次数只计评审/回执/步骤失败触发的自动打回（上限 3）；反馈持久化，降级验收与调度版本同表。
    this.ensureColumn('task_plans', 'auto_rework_count', 'INTEGER NOT NULL DEFAULT 0');
    this.ensureColumn('task_plans', 'feedback', 'TEXT');
    this.ensureColumn('task_plans', 'degraded', 'INTEGER NOT NULL DEFAULT 0');
    this.ensureColumn('task_plans', 'scheduling_version', 'INTEGER NOT NULL DEFAULT 0');
    // 2.6：步骤级模型覆盖（为空时回退 Agent 绑定模型，再回退全局默认）。
    this.ensureColumn('plan_steps', 'model_config_id', 'TEXT');
    this.ensureColumn('plan_steps', 'model_id', 'TEXT');
    // 2.2：供应商协议（OpenAI 兼容 / Anthropic / Gemini / Ollama 原生）。
    this.ensureColumn('provider_configs', 'protocol', "TEXT NOT NULL DEFAULT 'openai'");
    this.ensureColumn('provider_configs', 'requires_api_key', 'INTEGER NOT NULL DEFAULT 1');
    // 2.7：模型列表来源与最近一次从厂商接口同步的时间，用于区分实时目录与内置参考快照。
    this.ensureColumn('provider_configs', 'models_source', "TEXT NOT NULL DEFAULT 'unknown'");
    this.ensureColumn('provider_configs', 'models_fetched_at', 'INTEGER');
    if (!this.getSetting('migration_2_2_provider_protocol')) {
      this.db.exec(`
        UPDATE provider_configs SET protocol = 'anthropic' WHERE provider = 'anthropic' AND protocol = 'openai';
        UPDATE provider_configs SET protocol = 'gemini' WHERE provider IN ('google', 'gemini') AND protocol = 'openai';
        UPDATE provider_configs SET requires_api_key = 0 WHERE provider IN ('ollama', 'lmstudio', 'vllm', 'llamacpp', 'sglang', 'localai', 'jan', 'litellm-proxy', 'litellm', 'one-api', 'github-copilot', 'openai-compatible');
      `);
      this.setSetting('migration_2_2_provider_protocol', String(Date.now()));
    }
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_sessions_board ON sessions(board_id);
      CREATE INDEX IF NOT EXISTS idx_sessions_parent_task ON sessions(parent_task_id);
    `);
    // 2.1 一次性迁移：内置默认看板启用推荐流程（自动流转、计划需用户确认）；
    // 旧版本已进入执行/验收/完成的计划视为已批准，避免升级后卡在计划门。
    if (!this.getSetting('migration_2_1_defaults')) {
      try {
        const defaultBoardId = this.getSetting('default_board_id') || 'board-default';
        this.stmt("UPDATE boards SET auto_flow = 1, plan_approval = 'always' WHERE id = ?")
          .run(defaultBoardId);
        this.stmt(
            "UPDATE task_plans SET approved_at = COALESCE(updated_at, created_at) WHERE approved_at IS NULL AND status IN ('executing', 'review', 'completed')"
          )
          .run();
        this.setSetting('migration_2_1_defaults', String(Date.now()));
      } catch (err) {
        console.error('[web] 2.1 默认流程迁移失败:', err);
      }
    }
    // 风险驱动默认值（一次性）：内置默认看板不再强制先审计划，交互式任务默认自动推进；
    // 用户若在设置中显式选择 plan_approval_default='always'，编排器仍会要求先确认计划。
    if (!this.getSetting('migration_risk_driven_plan_approval')) {
      try {
        const defaultBoardId = this.getSetting('default_board_id') || 'board-default';
        this.stmt("UPDATE boards SET plan_approval = 'auto' WHERE id = ? AND plan_approval = 'always'")
          .run(defaultBoardId);
        this.setSetting('migration_risk_driven_plan_approval', String(Date.now()));
      } catch (err) {
        console.error('[web] 计划审批默认值迁移失败:', err);
      }
    }
    // 兼容早期开发库：position 用于保持一条消息内图片的发送顺序。
    this.ensureColumn('message_attachments', 'position', 'INTEGER NOT NULL DEFAULT 0');
    // 2.13：审批附带 Agent 本轮执行理由；旧库补列后旧行默认为 NULL。
    this.ensureColumn('approvals', 'rationale', 'TEXT');
    // 2.14：用量账本记录缓存写入 token 与计价来源（explicit / catalog / unknown）；旧行 pricing_source 为空时按 priced 推断。
    this.ensureColumn('model_usage', 'cache_write_tokens', 'INTEGER NOT NULL DEFAULT 0');
    this.ensureColumn('model_usage', 'pricing_source', "TEXT NOT NULL DEFAULT ''");
    // 夜航已移除：旧库启动时幂等清理遗留的夜航任务表与守卫设置（新建库与重复启动均安全）。
    try {
      this.db.exec('DROP TABLE IF EXISTS night_jobs;');
      this.setSetting('night_guard_policy', null);
    } catch (err) {
      console.error('[web] 清理夜航遗留数据失败:', err);
    }
    // Skills 体系已整体下线：一次性清理存量（不可恢复），由 setting 标记保证只执行一次。
    if (!this.getSetting('migration_skills_removed')) {
      this.migrateSkillsRemoval();
    }
    // 系统触发的指令不再冒充用户发言：一次性把旧版以系统模板前缀开头的 role='user' 存量消息改为 role='system'。
    if (!this.getSetting('migration_system_role_messages')) {
      try {
        this.db.exec(`
          UPDATE messages SET role = 'system'
           WHERE role = 'user'
             AND (LTRIM(content) LIKE '【开始任务】%'
               OR LTRIM(content) LIKE '【继续任务】%'
               OR LTRIM(content) LIKE '【重试任务】%'
               OR LTRIM(content) LIKE '【继续修复】%'
               OR LTRIM(content) LIKE '【打回重做】%'
               OR LTRIM(content) LIKE '【补充要求】%'
               OR LTRIM(content) LIKE '【验收后反馈】%'
               OR LTRIM(content) LIKE '【验收阶段反馈】%'
               OR LTRIM(content) LIKE '【自动通知%');
        `);
        this.setSetting('migration_system_role_messages', String(Date.now()));
      } catch (err) {
        console.error('[web] 系统消息角色迁移失败:', err);
      }
    }
    // 知识库一期：旧 search_cache_*（联网搜索本地缓存）迁移为 knowledge_*（幂等；失败保留旧表、下次启动重试）。
    this.migrateSearchCacheToKnowledge();
  }

  /**
   * 一次性清理已下线的 Skills 体系（不可恢复）：
   * - DROP TABLE skill_settings / skill_usage；
   * - 清空 agents.skill_ids 引用后尽量移除该列（旧版 SQLite 不支持 DROP COLUMN 时保留清空后的列）；
   * - 递归删除 <dataDir>/skills 目录（路径严格限定在 dataDir 内）。
   * 每一步独立 try/catch，失败只记录日志、不阻断启动；失败时不写标记，下次启动重试（各步本身幂等）。
   */
  private migrateSkillsRemoval(): void {
    let ok = true;
    try {
      this.db.exec('DROP TABLE IF EXISTS skill_settings; DROP TABLE IF EXISTS skill_usage;');
    } catch (err) {
      ok = false;
      console.error('[web] Skills 清理迁移：删除 skill_settings / skill_usage 表失败:', err);
    }
    try {
      const cols = this.stmt('PRAGMA table_info(agents)').all() as Array<{ name: string }>;
      if (cols.some((c) => c.name === 'skill_ids')) {
        // 先清空存量引用，再尝试删列；删列失败属于可接受降级（值已清空）。
        this.db.exec("UPDATE agents SET skill_ids = '[]'");
        try {
          this.db.exec('ALTER TABLE agents DROP COLUMN skill_ids');
        } catch (err) {
          console.error('[web] Skills 清理迁移：agents.skill_ids 删列失败，已回退为清空取值:', err);
        }
      }
    } catch (err) {
      ok = false;
      console.error('[web] Skills 清理迁移：清理 agents.skill_ids 失败:', err);
    }
    try {
      const root = path.resolve(this.dataDir);
      const target = path.resolve(root, 'skills');
      const rel = path.relative(root, target);
      const inside = !!rel && !rel.startsWith('..') && !path.isAbsolute(rel) && target !== root;
      if (inside) {
        fs.rmSync(target, { recursive: true, force: true });
      }
    } catch (err) {
      ok = false;
      console.error('[web] Skills 清理迁移：删除 skills 目录失败:', err);
    }
    if (ok) {
      try {
        this.setSetting('migration_skills_removed', String(Date.now()));
      } catch (err) {
        console.error('[web] Skills 清理迁移：写入迁移标记失败:', err);
      }
    }
  }

  private ensureColumn(table: string, column: string, ddl: string): void {
    const cols = this.stmt(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === column)) {
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
    }
  }

  /** 启动时把历史明文 Provider Key 迁移为 enc:v1: 密文（幂等；已加密的行不会被二次加密）。 */
  private migrateProviderSecrets(): void {
    try {
      const rows = this.stmt(
        "SELECT id, api_key FROM provider_configs WHERE api_key <> '' AND api_key NOT LIKE 'enc:v1:%'"
      ).all() as Array<{ id: string; api_key: string }>;
      if (!rows.length) return;
      const update = this.stmt('UPDATE provider_configs SET api_key = ? WHERE id = ?');
      const tx = this.db.transaction(() => {
        for (const row of rows) update.run(this.secretBox.encrypt(row.api_key), row.id);
      });
      tx();
    } catch (err) {
      console.error('[web] Provider 密钥加密迁移失败:', err);
    }
  }

  /** 静态加密状态（供 /api/security/status 使用）。 */
  getSecretStatus(): SecretStatus {
    return {
      atRest: SECRET_ALGO,
      keySource: this.secretBox.keySource,
      ...(this.secretBox.keyWarning ? { keyWarning: this.secretBox.keyWarning } : {}),
    };
  }

  /** 供其他服务（如 WebSearch）对少量第三方密钥做与 Provider 相同标准的静态加密。 */
  encryptSecret(plain: string, _context?: string): string {
    return this.secretBox.encrypt(plain);
  }

  decryptSecret(stored: string | null | undefined, context?: string): string {
    return this.secretBox.decrypt(stored, context);
  }

  // ------------------------------------------------------------------ settings
  getSetting(key: string): string | null {
    const row = this.stmt('SELECT value FROM settings WHERE key = ?').get(key) as
      | { value: string }
      | undefined;
    return row ? row.value : null;
  }

  setSetting(key: string, value: string | null): void {
    if (value === null) {
      this.stmt('DELETE FROM settings WHERE key = ?').run(key);
    } else {
      this.stmt(
          'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
        )
        .run(key, value);
    }
  }

  /** 一次取出某前缀的全部设置（旧数据投影标记等按批判定，避免每任务一次查询）。 */
  getSettingsByPrefix(prefix: string): Map<string, string> {
    const rows = this.stmt('SELECT key, value FROM settings WHERE substr(key, 1, ?) = ?')
      .all(prefix.length, prefix) as Array<{ key: string; value: string }>;
    return new Map(rows.map((r) => [r.key, r.value]));
  }

  // ------------------------------------------------------------------ providers
  private providerRow(row: any): ProviderRecord {
    return {
      id: row.id,
      name: row.name,
      provider: row.provider as WebProviderKind,
      protocol: ((row.protocol as ProviderProtocol) || 'openai') as ProviderProtocol,
      requiresApiKey: row.requires_api_key === undefined || row.requires_api_key === null ? true : !!row.requires_api_key,
      baseUrl: row.base_url,
      // 落盘为 enc:v1: 密文；历史明文原样返回，无法解密时返回空串（密文保持不变）。
      apiKey: this.secretBox.decrypt(row.api_key, `provider ${row.id}`),
      models: parseJson<ModelRef[]>(row.models, []),
      defaultModel: row.default_model,
      modelsSource: row.models_source || 'unknown',
      modelsFetchedAt: row.models_fetched_at ?? null,
      temperature: row.temperature,
      maxTokens: row.max_tokens,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  listProviderRecords(): ProviderRecord[] {
    const rows = this.stmt('SELECT * FROM provider_configs ORDER BY created_at ASC').all();
    return rows.map((r) => this.providerRow(r));
  }

  getProviderRecord(id: string): ProviderRecord | null {
    const row = this.stmt('SELECT * FROM provider_configs WHERE id = ?').get(id);
    return row ? this.providerRow(row) : null;
  }

  insertProvider(rec: ProviderRecord): void {
    this.stmt(
        `INSERT INTO provider_configs (id, name, provider, protocol, requires_api_key, base_url, api_key, models, default_model, models_source, models_fetched_at, temperature, max_tokens, created_at, updated_at)
         VALUES (@id, @name, @provider, @protocol, @requiresApiKey, @baseUrl, @apiKey, @models, @defaultModel, @modelsSource, @modelsFetchedAt, @temperature, @maxTokens, @createdAt, @updatedAt)`
      )
      .run({
        ...rec,
        apiKey: this.secretBox.encrypt(rec.apiKey ?? ''),
        requiresApiKey: rec.requiresApiKey ? 1 : 0,
        models: JSON.stringify(rec.models),
        modelsSource: rec.modelsSource || 'unknown',
        modelsFetchedAt: rec.modelsFetchedAt ?? null,
      });
  }

  updateProvider(rec: ProviderRecord): void {
    this.stmt(
        `UPDATE provider_configs SET name=@name, provider=@provider, protocol=@protocol, requires_api_key=@requiresApiKey, base_url=@baseUrl, api_key=@apiKey, models=@models,
           default_model=@defaultModel, models_source=@modelsSource, models_fetched_at=@modelsFetchedAt, temperature=@temperature, max_tokens=@maxTokens, updated_at=@updatedAt WHERE id=@id`
      )
      .run({
        ...rec,
        apiKey: this.secretBox.encrypt(rec.apiKey ?? ''),
        requiresApiKey: rec.requiresApiKey ? 1 : 0,
        models: JSON.stringify(rec.models),
        modelsSource: rec.modelsSource || 'unknown',
        modelsFetchedAt: rec.modelsFetchedAt ?? null,
      });
  }

  deleteProvider(id: string): void {
    const tx = this.db.transaction(() => {
      this.stmt('DELETE FROM provider_configs WHERE id = ?').run(id);
      this.stmt('UPDATE agents SET model_config_id = NULL, model_id = NULL WHERE model_config_id = ?')
        .run(id);
      this.stmt('UPDATE sessions SET model_config_id = NULL, model_id = NULL WHERE model_config_id = ?')
        .run(id);
    });
    tx();
  }

  // ------------------------------------------------------------------ exec 审计
  private execAuditRow(row: any): ExecAuditRecord {
    return {
      id: row.id,
      ts: row.ts,
      workspaceId: row.workspace_id ?? null,
      sessionId: row.session_id ?? null,
      taskId: row.task_id ?? null,
      command: row.command,
      backend: row.backend,
      exitCode: row.exit_code ?? null,
      durationMs: row.duration_ms,
      timedOut: !!row.timed_out,
    };
  }

  /** 记录一次受控命令执行（命令最多保留 500 字符）。 */
  insertExecAudit(input: ExecAuditInput): ExecAuditRecord {
    const record: ExecAuditRecord = {
      id: uuid(),
      ts: Date.now(),
      workspaceId: input.workspaceId ?? null,
      sessionId: input.sessionId ?? null,
      taskId: input.taskId ?? null,
      command: String(input.command ?? '').slice(0, 500),
      backend: String(input.backend || 'local'),
      exitCode: input.exitCode === undefined || input.exitCode === null ? null : Number(input.exitCode),
      durationMs: Math.max(0, Math.round(Number(input.durationMs) || 0)),
      timedOut: !!input.timedOut,
    };
    this.stmt(
      `INSERT INTO exec_audit (id, ts, workspace_id, session_id, task_id, command, backend, exit_code, duration_ms, timed_out)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      record.id,
      record.ts,
      record.workspaceId,
      record.sessionId,
      record.taskId,
      record.command,
      record.backend,
      record.exitCode,
      record.durationMs,
      record.timedOut ? 1 : 0
    );
    return record;
  }

  /** 最近 limit 条命令执行审计（默认 20，范围 1..200，按时间倒序）。 */
  listExecAudit(limit: number = 20): ExecAuditRecord[] {
    const n = Math.min(200, Math.max(1, Number.isFinite(Number(limit)) ? Math.trunc(Number(limit)) : 20));
    const rows = this.stmt('SELECT * FROM exec_audit ORDER BY ts DESC, rowid DESC LIMIT ?').all(n);
    return rows.map((r) => this.execAuditRow(r));
  }

  countExecAudit(): number {
    const row = this.stmt('SELECT COUNT(*) AS c FROM exec_audit').get() as { c: number } | undefined;
    return row ? Number(row.c) : 0;
  }

  // ------------------------------------------------------------------ Hooks v1：显式信任与执行审计
  getHookTrust(workspaceId: string): HookTrustRecord | null {
    const row = this.stmt('SELECT * FROM hook_trust WHERE workspace_id = ?').get(workspaceId) as any;
    if (!row) return null;
    return {
      workspaceId: row.workspace_id,
      enabled: !!row.enabled,
      manifestHash: row.manifest_hash ?? null,
      enabledAt: row.enabled_at ?? null,
      updatedAt: row.updated_at ?? null,
    };
  }

  /** 写入工作区 Hooks 的显式信任状态；禁用时保留上次启用的指纹与时间用于界面说明。 */
  setHookTrust(workspaceId: string, enabled: boolean, manifestHash: string | null, now: number = Date.now()): HookTrustRecord {
    const existing = this.getHookTrust(workspaceId);
    const record: HookTrustRecord = enabled
      ? { workspaceId, enabled: true, manifestHash: manifestHash ?? null, enabledAt: now, updatedAt: now }
      : {
          workspaceId,
          enabled: false,
          manifestHash: existing?.manifestHash ?? null,
          enabledAt: existing?.enabledAt ?? null,
          updatedAt: now,
        };
    this.stmt(
      `INSERT INTO hook_trust (workspace_id, enabled, manifest_hash, enabled_at, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(workspace_id) DO UPDATE SET
         enabled = excluded.enabled,
         manifest_hash = excluded.manifest_hash,
         enabled_at = excluded.enabled_at,
         updated_at = excluded.updated_at`
    ).run(record.workspaceId, record.enabled ? 1 : 0, record.manifestHash, record.enabledAt, record.updatedAt);
    return record;
  }

  private hookAuditRow(row: any): HookAuditRecord {
    return {
      id: row.id,
      workspaceId: row.workspace_id ?? null,
      hookId: row.hook_id,
      hookName: row.hook_name ?? '',
      event: row.event as HookEvent,
      sessionId: row.session_id ?? null,
      taskId: row.task_id ?? null,
      runId: row.run_id ?? null,
      toolName: row.tool_name ?? null,
      command: row.command ?? '',
      status: row.status as HookAuditStatus,
      exitCode: row.exit_code === null || row.exit_code === undefined ? null : Number(row.exit_code),
      durationMs: Number(row.duration_ms) || 0,
      outputExcerpt: row.output_excerpt ?? '',
      reason: row.reason ?? '',
      createdAt: Number(row.created_at) || 0,
    };
  }

  insertHookAudit(input: HookAuditInput): HookAuditRecord {
    const record: HookAuditRecord = {
      id: uuid(),
      workspaceId: input.workspaceId ?? null,
      hookId: String(input.hookId ?? '').slice(0, 64),
      hookName: String(input.hookName ?? '').slice(0, 200),
      event: input.event,
      sessionId: input.sessionId ?? null,
      taskId: input.taskId ?? null,
      runId: input.runId ?? null,
      toolName: input.toolName ? String(input.toolName).slice(0, 120) : null,
      command: String(input.command ?? '').slice(0, 500),
      status: input.status,
      exitCode:
        input.exitCode === undefined || input.exitCode === null || !Number.isFinite(Number(input.exitCode))
          ? null
          : Number(input.exitCode),
      durationMs: Math.max(0, Math.round(Number(input.durationMs) || 0)),
      outputExcerpt: String(input.outputExcerpt ?? '').slice(0, 1200),
      reason: String(input.reason ?? '').slice(0, 1000),
      createdAt: Date.now(),
    };
    this.stmt(
      `INSERT INTO hook_audit (id, workspace_id, hook_id, hook_name, event, session_id, task_id, run_id, tool_name,
         command, status, exit_code, duration_ms, output_excerpt, reason, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      record.id,
      record.workspaceId,
      record.hookId,
      record.hookName,
      record.event,
      record.sessionId,
      record.taskId,
      record.runId,
      record.toolName,
      record.command,
      record.status,
      record.exitCode,
      record.durationMs,
      record.outputExcerpt,
      record.reason,
      record.createdAt
    );
    return record;
  }

  /** 某工作区最近 limit 条 Hook 审计（默认 50，范围 1..200，按时间倒序）。 */
  listHookAudit(workspaceId: string, limit: number = 50): HookAuditRecord[] {
    const n = Math.min(200, Math.max(1, Number.isFinite(Number(limit)) ? Math.trunc(Number(limit)) : 50));
    const rows = this.stmt(
      'SELECT * FROM hook_audit WHERE workspace_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?'
    ).all(workspaceId, n);
    return rows.map((r) => this.hookAuditRow(r));
  }

  getHookAuditSummary(workspaceId: string): { total: number; allowed: number; blocked: number; error: number; timeout: number; skipped: number } {
    const rows = this.stmt('SELECT status, COUNT(*) AS c FROM hook_audit WHERE workspace_id = ? GROUP BY status').all(workspaceId) as Array<{
      status: string;
      c: number;
    }>;
    const summary = { total: 0, allowed: 0, blocked: 0, error: 0, timeout: 0, skipped: 0 };
    for (const row of rows) {
      const count = Number(row.c) || 0;
      summary.total += count;
      if (row.status === 'allowed' || row.status === 'blocked' || row.status === 'error' || row.status === 'timeout' || row.status === 'skipped') {
        summary[row.status] += count;
      }
    }
    return summary;
  }

  // ------------------------------------------------------------------ 审批作用域授权（approval_grants）
  private approvalGrantRow(row: any): ApprovalGrant {
    return {
      id: row.id,
      scope: row.scope as ApprovalGrantScope,
      scopeId: row.scope_id,
      actionKey: row.action_key,
      category: row.category ?? '',
      toolName: row.tool_name ?? '',
      title: row.title ?? '',
      approvalId: row.approval_id ?? null,
      createdAt: Number(row.created_at) || 0,
      expiresAt: row.expires_at === null || row.expires_at === undefined ? null : Number(row.expires_at),
      revokedAt: row.revoked_at === null || row.revoked_at === undefined ? null : Number(row.revoked_at),
    };
  }

  insertApprovalGrant(grant: ApprovalGrant): ApprovalGrant {
    this.stmt(
      `INSERT INTO approval_grants (id, scope, scope_id, action_key, category, tool_name, title, approval_id, created_at, expires_at, revoked_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      grant.id,
      grant.scope,
      grant.scopeId,
      grant.actionKey,
      grant.category || '',
      grant.toolName || '',
      grant.title || '',
      grant.approvalId,
      grant.createdAt,
      grant.expiresAt,
      grant.revokedAt
    );
    return grant;
  }

  getApprovalGrant(id: string): ApprovalGrant | null {
    const row = this.stmt('SELECT * FROM approval_grants WHERE id = ?').get(id) as any;
    return row ? this.approvalGrantRow(row) : null;
  }

  /** 查找覆盖当前上下文的有效授权（优先级：会话 > 任务 > 工作区；同级取最新）。 */
  findActiveApprovalGrant(actionKey: string, ctx: ApprovalGrantContext, now: number = Date.now()): ApprovalGrant | null {
    if (!actionKey) return null;
    const rows = this.stmt('SELECT * FROM approval_grants WHERE action_key = ? AND revoked_at IS NULL ORDER BY created_at DESC, rowid DESC LIMIT 100').all(actionKey) as any[];
    const rank: Record<ApprovalGrantScope, number> = { session: 0, task: 1, workspace: 2 };
    const candidates = rows
      .map((r) => this.approvalGrantRow(r))
      .filter((g) => isGrantActive(g, now) && grantMatchesContext(g, ctx));
    if (candidates.length === 0) return null;
    candidates.sort((a, b) => rank[a.scope] - rank[b.scope] || b.createdAt - a.createdAt);
    return candidates[0];
  }

  /** 列出授权记录（默认只返回仍有效的，按创建时间倒序，最多 500 条）；用于设置页查看与撤销。 */
  listApprovalGrants(opts: { includeInactive?: boolean; includeRevoked?: boolean; limit?: number } = {}, now: number = Date.now()): ApprovalGrant[] {
    const limit = Math.min(500, Math.max(1, Number.isFinite(Number(opts.limit)) ? Math.trunc(Number(opts.limit)) : 200));
    const rows = this.stmt('SELECT * FROM approval_grants ORDER BY created_at DESC, rowid DESC LIMIT ?').all(limit) as any[];
    return rows
      .map((r) => this.approvalGrantRow(r))
      .filter((g) => {
        if (opts.includeInactive) return true;
        return isGrantActive(g, now) && (opts.includeRevoked || g.revokedAt === null);
      });
  }

  /** 撤销授权；已撤销的保持原撤销时间（幂等）。不存在返回 null。 */
  revokeApprovalGrant(id: string, now: number = Date.now()): ApprovalGrant | null {
    const existing = this.getApprovalGrant(id);
    if (!existing) return null;
    if (existing.revokedAt !== null) return existing;
    this.stmt('UPDATE approval_grants SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL').run(now, id);
    return { ...existing, revokedAt: now };
  }

  /** 清理早于 cutoff 的已过期/已撤销授权记录（默认保留最近 30 天）。返回删除条数。 */
  pruneApprovalGrants(now: number = Date.now(), keepMs: number = 30 * 24 * 60 * 60 * 1000): number {
    const cutoff = now - Math.max(0, keepMs);
    const res = this.stmt(
      'DELETE FROM approval_grants WHERE (expires_at IS NOT NULL AND expires_at <= ?) OR (revoked_at IS NOT NULL AND revoked_at <= ?)'
    ).run(cutoff, cutoff) as any;
    return Number(res?.changes ?? 0);
  }

  // ------------------------------------------------------------------ 产品度量建议忽略
  /** 列出尚未过期的建议忽略记录（dismissedUntil > now），按到期时间升序。 */
  listMetricSuggestionDismissals(now: number = Date.now()): ProductMetricsDismissal[] {
    const rows = this.stmt(
      'SELECT id, title, dismissed_until FROM metric_suggestion_dismissals WHERE dismissed_until > ? ORDER BY dismissed_until ASC, id ASC'
    ).all(now) as Array<{ id: string; title: string; dismissed_until: number }>;
    return rows.map((r) => ({ id: r.id, title: r.title, dismissedUntil: Number(r.dismissed_until) }));
  }

  /** 忽略（或延长忽略）一条建议直到 until；同一 id 覆盖既有记录（保留首次 created_at）。 */
  dismissMetricSuggestion(id: string, title: string, until: number, now: number = Date.now()): ProductMetricsDismissal {
    this.stmt(
      `INSERT INTO metric_suggestion_dismissals (id, title, dismissed_until, created_at) VALUES (@id, @title, @until, @now)
       ON CONFLICT(id) DO UPDATE SET title = excluded.title, dismissed_until = excluded.dismissed_until`
    ).run({ id, title: title ?? '', until, now });
    return { id, title: title ?? '', dismissedUntil: until };
  }

  /** 立即恢复一条被忽略的建议（删除记录）；不存在时幂等。 */
  restoreMetricSuggestion(id: string): void {
    this.stmt('DELETE FROM metric_suggestion_dismissals WHERE id = ?').run(id);
  }

  // ------------------------------------------------------------------ workspaces
  private workspaceRow(row: any): Omit<Workspace, 'git' | 'sessionCount' | 'isDefault'> {
    return {
      id: row.id,
      name: row.name,
      path: row.path,
      baseBranch: row.base_branch ?? null,
      color: row.color ?? null,
      gitHabit: row.git_habit ?? '',
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  listWorkspaceRows(): Array<Omit<Workspace, 'git' | 'sessionCount' | 'isDefault'>> {
    return this.stmt('SELECT * FROM workspaces ORDER BY updated_at DESC').all().map((r) => this.workspaceRow(r));
  }

  getWorkspaceRow(id: string): Omit<Workspace, 'git' | 'sessionCount' | 'isDefault'> | null {
    const row = this.stmt('SELECT * FROM workspaces WHERE id = ?').get(id);
    return row ? this.workspaceRow(row) : null;
  }

  insertWorkspace(w: Omit<Workspace, 'git' | 'sessionCount' | 'isDefault'>): void {
    this.stmt(
        `INSERT INTO workspaces (id, name, path, base_branch, color, git_habit, created_at, updated_at)
         VALUES (@id, @name, @path, @baseBranch, @color, @gitHabit, @createdAt, @updatedAt)`
      )
      .run({ ...w, gitHabit: w.gitHabit ?? '' });
  }

  updateWorkspace(w: Omit<Workspace, 'git' | 'sessionCount' | 'isDefault'>): void {
    this.stmt('UPDATE workspaces SET name=@name, base_branch=@baseBranch, color=@color, git_habit=@gitHabit, updated_at=@updatedAt WHERE id=@id')
      .run({ ...w, gitHabit: w.gitHabit ?? '' });
  }

  deleteWorkspace(id: string): void {
    this.stmt('DELETE FROM workspaces WHERE id = ?').run(id);
  }

  /**
   * 删除工作区并把其下全部会话（含归档、任务及其隐藏步骤会话）迁移到默认工作区。
   * 会话的 cwd / branch / worktree 保持不变，已存在的对话可以在原执行目录继续。
   */
  deleteWorkspaceAndMoveSessions(
    id: string,
    toWorkspaceId: string,
    toWorkspacePath: string,
    now: number
  ): { movedSessions: number; movedTasks: number } {
    const tx = this.db.transaction(() => {
      const counts = this.stmt(
          "SELECT COUNT(*) AS total, SUM(CASE WHEN kind = 'task' THEN 1 ELSE 0 END) AS tasks FROM sessions WHERE workspace_id = ? AND kind IN ('chat', 'task')"
        )
        .get(id) as { total: number; tasks: number | null };
      this.stmt('UPDATE sessions SET workspace_id = ?, workspace_path = ?, updated_at = ? WHERE workspace_id = ?')
        .run(toWorkspaceId, toWorkspacePath, now, id);
      this.stmt('DELETE FROM workspaces WHERE id = ?').run(id);
      return { movedSessions: Number(counts.total) || 0, movedTasks: Number(counts.tasks) || 0 };
    });
    return tx();
  }

  countSessionsByWorkspace(workspaceId: string): number {
    const row = this.stmt('SELECT COUNT(*) AS c FROM sessions WHERE workspace_id = ?').get(workspaceId) as {
      c: number;
    };
    return row.c;
  }

  /** 一次 GROUP BY 取回全部工作区的会话数，供工作区列表避免逐行 COUNT。 */
  countSessionsByWorkspaceAll(): Map<string, number> {
    const rows = this.stmt('SELECT workspace_id, COUNT(*) AS c FROM sessions GROUP BY workspace_id')
      .all() as Array<{ workspace_id: string; c: number }>;
    return new Map(rows.map((r) => [r.workspace_id, Number(r.c) || 0]));
  }

  // ------------------------------------------------------------------ agents
  private agentRow(row: any): Agent {
    const builtin = !!row.builtin;
    const origin = row.origin === 'dynamic' || row.origin === 'builtin' || row.origin === 'user'
      ? row.origin
      : builtin
        ? 'builtin'
        : 'user';
    return {
      id: row.id,
      name: row.name,
      description: row.description,
      icon: row.icon,
      color: row.color,
      systemPrompt: row.system_prompt,
      modelConfigId: row.model_config_id ?? null,
      modelId: row.model_id ?? null,
      enabled: !!row.enabled,
      mcpServerIds: parseJson<string[]>(row.mcp_server_ids, []),
      builtin,
      roleKey: row.role_key ?? null,
      origin,
      sourceTaskId: row.source_task_id ?? null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  listAgentRows(): Agent[] {
    return this.stmt('SELECT * FROM agents ORDER BY created_at ASC').all().map((r) => this.agentRow(r));
  }

  getAgentRow(id: string): Agent | null {
    const row = this.stmt('SELECT * FROM agents WHERE id = ?').get(id);
    return row ? this.agentRow(row) : null;
  }

  insertAgent(a: Agent): void {
    this.stmt(
        `INSERT INTO agents (id, name, description, icon, color, system_prompt, model_config_id, model_id, enabled, mcp_server_ids, builtin, role_key, origin, source_task_id, created_at, updated_at)
         VALUES (@id, @name, @description, @icon, @color, @systemPrompt, @modelConfigId, @modelId, @enabled, @mcpServerIds, @builtin, @roleKey, @origin, @sourceTaskId, @createdAt, @updatedAt)`
      )
      .run({
        ...a,
        enabled: a.enabled ? 1 : 0,
        builtin: a.builtin ? 1 : 0,
        roleKey: a.roleKey ?? null,
        origin: a.origin ?? (a.builtin ? 'builtin' : 'user'),
        sourceTaskId: a.sourceTaskId ?? null,
        mcpServerIds: JSON.stringify(a.mcpServerIds),
      });
  }

  updateAgent(a: Agent): void {
    this.stmt(
        `UPDATE agents SET name=@name, description=@description, icon=@icon, color=@color, system_prompt=@systemPrompt,
          model_config_id=@modelConfigId, model_id=@modelId, enabled=@enabled, mcp_server_ids=@mcpServerIds,
          builtin=@builtin, role_key=@roleKey, origin=@origin, source_task_id=@sourceTaskId, updated_at=@updatedAt
         WHERE id=@id`
      )
      .run({
        ...a,
        enabled: a.enabled ? 1 : 0,
        builtin: a.builtin ? 1 : 0,
        roleKey: a.roleKey ?? null,
        origin: a.origin ?? (a.builtin ? 'builtin' : 'user'),
        sourceTaskId: a.sourceTaskId ?? null,
        mcpServerIds: JSON.stringify(a.mcpServerIds),
      });
  }

  deleteAgent(id: string): void {
    this.stmt('DELETE FROM agents WHERE id = ?').run(id);
  }

  /**
   * 彻底清除一批已下线的内置 Agent（如 2.7 及以前的 8 个角色），不留任何悬空引用：
   * - 会话、计划步骤、任务运行记录改指兜底 Agent（总控助手），会话上的冗余展示字段同步更新；
   * - 用量归因与记忆归到兜底 Agent（避免成本/记忆页出现「已删除：builtin-xxx」）；
   * - 定时任务清空 Agent 绑定（执行时回退默认）；
   * - 计划历史快照里的 agentId 一并改写，回滚旧版本时仍可执行；
   * - 最后删除 agents 行本身。整个过程在一个事务中完成。
   */
  purgeLegacyAgents(
    legacyIds: string[],
    fallback: { id: string; name: string; icon: string; color: string }
  ): void {
    const ids = [...new Set(legacyIds.filter((id) => !!id && id !== fallback.id))];
    if (!ids.length) return;
    const legacy = new Set(ids);
    const marks = ids.map(() => '?').join(',');
    const tx = this.db.transaction(() => {
      this.stmt(
        `UPDATE sessions SET agent_id = ?, agent_name = ?, agent_icon = ?, agent_color = ? WHERE agent_id IN (${marks})`
      ).run(fallback.id, fallback.name, fallback.icon, fallback.color, ...ids);
      this.stmt(`UPDATE plan_steps SET agent_id = ? WHERE agent_id IN (${marks})`).run(fallback.id, ...ids);
      this.stmt(`UPDATE task_runs SET agent_id = ? WHERE agent_id IN (${marks})`).run(fallback.id, ...ids);
      this.stmt(`UPDATE model_usage SET agent_id = ? WHERE agent_id IN (${marks})`).run(fallback.id, ...ids);
      this.stmt(`UPDATE memories SET agent_id = ? WHERE agent_id IN (${marks})`).run(fallback.id, ...ids);
      this.stmt(`UPDATE schedules SET agent_id = NULL WHERE agent_id IN (${marks})`).run(...ids);
      const revisions = this.stmt('SELECT id, steps FROM plan_revisions').all() as Array<{ id: string; steps: string }>;
      for (const rev of revisions) {
        const steps = parseJson<unknown>(rev.steps, []);
        if (!Array.isArray(steps)) continue;
        let changed = false;
        const next = steps.map((step) => {
          if (!step || typeof step !== 'object') return step;
          const agentId = (step as { agentId?: unknown }).agentId;
          if (typeof agentId !== 'string' || !legacy.has(agentId)) return step;
          changed = true;
          return { ...(step as Record<string, unknown>), agentId: fallback.id };
        });
        if (changed) this.stmt('UPDATE plan_revisions SET steps = ? WHERE id = ?').run(JSON.stringify(next), rev.id);
      }
      this.stmt(`DELETE FROM agents WHERE id IN (${marks})`).run(...ids);
    });
    tx();
  }

  countSessionsByAgent(agentId: string): number {
    const row = this.stmt('SELECT COUNT(*) AS c FROM sessions WHERE agent_id = ?').get(agentId) as { c: number };
    return row.c;
  }

  // ------------------------------------------------------------------ mcp
  private mcpRow(row: any): McpServerRow {
    return {
      id: row.id,
      name: row.name,
      slug: row.slug,
      enabled: !!row.enabled,
      autoStart: !!row.auto_start,
      transport: row.transport as McpTransport,
      command: row.command ?? '',
      args: parseJson<string[]>(row.args, []),
      cwd: row.cwd ?? '',
      env: parseJson<Record<string, string>>(row.env, {}),
      url: row.url ?? '',
      headers: parseJson<Record<string, string>>(row.headers, {}),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  listMcpRows(): McpServerRow[] {
    return this.stmt('SELECT * FROM mcp_servers ORDER BY created_at ASC').all().map((r) => this.mcpRow(r));
  }

  getMcpRow(id: string): McpServerRow | null {
    const row = this.stmt('SELECT * FROM mcp_servers WHERE id = ?').get(id);
    return row ? this.mcpRow(row) : null;
  }

  insertMcp(row: McpServerRow): void {
    this.stmt(
        `INSERT INTO mcp_servers (id, name, slug, enabled, auto_start, transport, command, args, cwd, env, url, headers, created_at, updated_at)
         VALUES (@id, @name, @slug, @enabled, @autoStart, @transport, @command, @args, @cwd, @env, @url, @headers, @createdAt, @updatedAt)`
      )
      .run({
        ...row,
        enabled: row.enabled ? 1 : 0,
        autoStart: row.autoStart ? 1 : 0,
        args: JSON.stringify(row.args),
        env: JSON.stringify(row.env),
        headers: JSON.stringify(row.headers),
      });
  }

  updateMcp(row: McpServerRow): void {
    this.stmt(
        `UPDATE mcp_servers SET name=@name, slug=@slug, enabled=@enabled, auto_start=@autoStart, transport=@transport, command=@command,
          args=@args, cwd=@cwd, env=@env, url=@url, headers=@headers, updated_at=@updatedAt WHERE id=@id`
      )
      .run({
        ...row,
        enabled: row.enabled ? 1 : 0,
        autoStart: row.autoStart ? 1 : 0,
        args: JSON.stringify(row.args),
        env: JSON.stringify(row.env),
        headers: JSON.stringify(row.headers),
      });
  }

  deleteMcp(id: string): void {
    this.stmt('DELETE FROM mcp_servers WHERE id = ?').run(id);
  }

  // ------------------------------------------------------------------ worktrees
  private worktreeRow(row: any): WorktreeRecord {
    return {
      id: row.id,
      sessionId: row.session_id ?? null,
      repoRoot: row.repo_root,
      repoName: row.repo_name,
      path: row.path,
      branch: row.branch,
      baseBranch: row.base_branch,
      createdAt: row.created_at,
      removedAt: row.removed_at ?? null,
    };
  }

  insertWorktree(w: WorktreeRecord): void {
    this.stmt(
        `INSERT INTO worktrees (id, session_id, repo_root, repo_name, path, branch, base_branch, created_at, removed_at)
         VALUES (@id, @sessionId, @repoRoot, @repoName, @path, @branch, @baseBranch, @createdAt, @removedAt)`
      )
      .run(w);
  }

  getWorktreeRecord(id: string): WorktreeRecord | null {
    const row = this.stmt('SELECT * FROM worktrees WHERE id = ?').get(id);
    return row ? this.worktreeRow(row) : null;
  }

  listWorktreeRecords(): WorktreeRecord[] {
    return this.stmt('SELECT * FROM worktrees ORDER BY created_at DESC').all().map((r) => this.worktreeRow(r));
  }

  markWorktreeRemoved(id: string, removedAt: number): void {
    this.stmt('UPDATE worktrees SET removed_at = ? WHERE id = ?').run(removedAt, id);
  }

  // ------------------------------------------------------------------ task deliveries（按需 git 交付动作）
  private taskDeliveryRow(row: any): TaskDeliveryRow {
    return {
      taskId: String(row.task_id),
      status: row.status as DeliveryStatus,
      lastAction: (row.last_action as DeliveryAction) ?? null,
      commit: row.commit_sha ?? null,
      mergeCommit: row.merge_sha ?? null,
      mergedAt: row.merged_at == null ? null : Number(row.merged_at),
      branch: row.branch ?? null,
      baseBranch: row.base_branch ?? null,
      error: row.error ?? null,
      attempts: Number(row.attempts) || 0,
      conflictAttempts: Number(row.conflict_attempts) || 0,
      conflictFiles: parseJson<string[]>(row.conflict_files_json, []).filter((f) => typeof f === 'string'),
      pushedAt: row.pushed_at == null ? null : Number(row.pushed_at),
      updatedAt: Number(row.updated_at) || 0,
    };
  }

  getTaskDelivery(taskId: string): TaskDeliveryRow | null {
    const row = this.stmt('SELECT * FROM task_deliveries WHERE task_id = ?').get(taskId);
    return row ? this.taskDeliveryRow(row) : null;
  }

  listTaskDeliveries(): TaskDeliveryRow[] {
    return this.stmt('SELECT * FROM task_deliveries ORDER BY updated_at DESC').all().map((r) => this.taskDeliveryRow(r));
  }

  upsertTaskDelivery(d: TaskDeliveryRow): void {
    this.stmt(
      `INSERT INTO task_deliveries (task_id, status, last_action, commit_sha, merge_sha, merged_at, branch, base_branch, error, attempts, conflict_attempts, conflict_files_json, pushed_at, updated_at)
       VALUES (@taskId, @status, @lastAction, @commit, @mergeCommit, @mergedAt, @branch, @baseBranch, @error, @attempts, @conflictAttempts, @conflictFilesJson, @pushedAt, @updatedAt)
       ON CONFLICT(task_id) DO UPDATE SET
         status = excluded.status,
         last_action = excluded.last_action,
         commit_sha = excluded.commit_sha,
         merge_sha = excluded.merge_sha,
         merged_at = excluded.merged_at,
         branch = excluded.branch,
         base_branch = excluded.base_branch,
         error = excluded.error,
         attempts = excluded.attempts,
         conflict_attempts = excluded.conflict_attempts,
         conflict_files_json = excluded.conflict_files_json,
         pushed_at = excluded.pushed_at,
         updated_at = excluded.updated_at`
    ).run({
      ...d,
      conflictAttempts: Number(d.conflictAttempts) || 0,
      conflictFilesJson: JSON.stringify(Array.isArray(d.conflictFiles) ? d.conflictFiles : []),
      updatedAt: d.updatedAt,
    });
  }

  deleteTaskDelivery(taskId: string): void {
    this.stmt('DELETE FROM task_deliveries WHERE task_id = ?').run(taskId);
  }

  // ------------------------------------------------------------------ boards
  private boardRow(row: any, context?: { defaultBoardId: string | null; taskCounts: Map<string, number> }): Board {
    const stages = parseJson<BoardStage[]>(row.stages, []);
    return {
      id: row.id,
      name: row.name,
      description: row.description,
      icon: row.icon,
      color: row.color,
      stages,
      agentIds: parseJson<string[]>(row.agent_ids, []),
      coordinatorAgentId: row.coordinator_agent_id ?? null,
      autoFlow: !!row.auto_flow,
      planApproval: row.plan_approval === 'always' ? 'always' : 'auto',
      maxSteps: Number(row.max_steps) || 12,
      maxAttempts: Number(row.max_attempts) || 2,
      maxRuns: Number(row.max_runs) || 40,
      builtin: !!row.builtin,
      isDefault: context ? context.defaultBoardId === row.id : this.getSetting('default_board_id') === row.id,
      taskCount: context ? context.taskCounts.get(row.id) ?? 0 : this.countTasksByBoard(row.id),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  listBoardRows(): Board[] {
    const rows = this.stmt('SELECT * FROM boards ORDER BY builtin DESC, created_at ASC')
      .all() as any[];
    const taskCounts = new Map(
      (this.stmt("SELECT board_id, COUNT(*) AS c FROM sessions WHERE kind = 'task' AND board_id IS NOT NULL GROUP BY board_id").all() as Array<{ board_id: string; c: number }>).map(
        (r) => [r.board_id, Number(r.c) || 0] as const
      )
    );
    const context = { defaultBoardId: this.getSetting('default_board_id'), taskCounts };
    return rows.map((r) => this.boardRow(r, context));
  }

  getBoardRow(id: string): Board | null {
    const row = this.stmt('SELECT * FROM boards WHERE id = ?').get(id) as any;
    return row ? this.boardRow(row) : null;
  }

  insertBoard(b: Board): void {
    this.stmt(
        `INSERT INTO boards (id, name, description, icon, color, stages, agent_ids, coordinator_agent_id, auto_flow, plan_approval, max_steps, max_attempts, max_runs, builtin, created_at, updated_at)
         VALUES (@id, @name, @description, @icon, @color, @stages, @agentIds, @coordinatorAgentId, @autoFlow, @planApproval, @maxSteps, @maxAttempts, @maxRuns, @builtin, @createdAt, @updatedAt)`
      )
      .run({
        ...b,
        stages: JSON.stringify(b.stages),
        agentIds: JSON.stringify(b.agentIds),
        autoFlow: b.autoFlow ? 1 : 0,
        planApproval: b.planApproval === 'always' ? 'always' : 'auto',
        builtin: b.builtin ? 1 : 0,
        coordinatorAgentId: b.coordinatorAgentId ?? null,
      });
  }

  updateBoard(b: Board): void {
    this.stmt(
        `UPDATE boards SET name=@name, description=@description, icon=@icon, color=@color, stages=@stages, agent_ids=@agentIds,
          coordinator_agent_id=@coordinatorAgentId, auto_flow=@autoFlow, plan_approval=@planApproval, max_steps=@maxSteps, max_attempts=@maxAttempts, max_runs=@maxRuns,
          builtin=@builtin, updated_at=@updatedAt WHERE id=@id`
      )
      .run({
        ...b,
        stages: JSON.stringify(b.stages),
        agentIds: JSON.stringify(b.agentIds),
        autoFlow: b.autoFlow ? 1 : 0,
        planApproval: b.planApproval === 'always' ? 'always' : 'auto',
        builtin: b.builtin ? 1 : 0,
        coordinatorAgentId: b.coordinatorAgentId ?? null,
      });
  }

  countTasksByBoard(boardId: string): number {
    const row = this.stmt('SELECT COUNT(*) AS c FROM sessions WHERE kind = ? AND board_id = ?').get('task', boardId) as {
      c: number;
    };
    return row.c;
  }

  /** 旧版本创建的任务没有 board_id，自动归入默认看板。 */
  adoptOrphanTasks(boardId: string): number {
    // 读路径（GET /api/boards）也会调用本方法；没有孤儿任务时不做写事务。
    const orphan = this.stmt(
      "SELECT 1 AS found FROM sessions WHERE kind = 'task' AND (board_id IS NULL OR board_id = '') LIMIT 1"
    ).get();
    if (!orphan) return 0;
    const info = this.stmt("UPDATE sessions SET board_id = ? WHERE kind = 'task' AND (board_id IS NULL OR board_id = '')").run(
      boardId
    );
    return Number(info.changes) || 0;
  }

  // ------------------------------------------------------------------ sessions
  /**
   * 存储层会话行：保留旧库兼容列 `allow_consult_exec`（对外 Session 不再暴露该字段；
   * 普通咨询会话的受控命令执行已恒定开启，不再读取此列，仅维持旧库读写兼容）。
   */
  private sessionRawToRow(row: any): StoredSessionRow {
    return {
      id: row.id,
      kind: row.kind as SessionKind,
      title: row.title,
      description: row.description,
      workspaceId: row.workspace_id,
      workspacePath: row.workspace_path,
      agentId: row.agent_id,
      agentName: row.agent_name,
      agentIcon: row.agent_icon,
      agentColor: row.agent_color,
      cwd: row.cwd,
      isolation: !!row.isolation,
      gitMode: row.git_mode,
      branch: row.branch ?? null,
      baseBranch: row.base_branch ?? null,
      worktreeId: row.worktree_id ?? null,
      modelConfigId: row.model_config_id ?? null,
      modelId: row.model_id ?? null,
      thinkingEffort: normalizeThinkingEffort(row.thinking_effort),
      allowConsultExec: !!row.allow_consult_exec,
      taskStatus: (row.task_status as TaskStatus) ?? null,
      taskOrder: row.task_order ?? null,
      statusChangedAt: row.status_changed_at ?? null,
      boardId: row.board_id ?? null,
      autoFlow: !!row.auto_flow,
      parentTaskId: row.parent_task_id ?? null,
      planStepId: row.plan_step_id ?? null,
      parentSessionId: row.parent_session_id ?? null,
      budgetMaxCostUsd: Number(row.budget_max_cost_usd) || 0,
      budgetMaxTokens: Number(row.budget_max_tokens) || 0,
      budgetMaxWallMinutes: Number(row.budget_max_wall_minutes) || 0,
      archivedAt: row.archived_at ?? null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      lastMessageAt: row.last_message_at,
    };
  }

  insertSession(s: StoredSessionRow): void {
    this.stmt(
        `INSERT INTO sessions (id, kind, title, description, workspace_id, workspace_path, agent_id, agent_name, agent_icon, agent_color, cwd, isolation, git_mode, branch, base_branch, worktree_id,
          model_config_id, model_id, thinking_effort, allow_consult_exec, task_status, task_order, status_changed_at, board_id, auto_flow, parent_task_id, plan_step_id, parent_session_id,
          budget_max_cost_usd, budget_max_tokens, budget_max_wall_minutes, archived_at, created_at, updated_at, last_message_at)
         VALUES (@id, @kind, @title, @description, @workspaceId, @workspacePath, @agentId, @agentName, @agentIcon, @agentColor, @cwd, @isolation, @gitMode, @branch, @baseBranch, @worktreeId,
          @modelConfigId, @modelId, @thinkingEffort, @allowConsultExec, @taskStatus, @taskOrder, @statusChangedAt, @boardId, @autoFlow, @parentTaskId, @planStepId, @parentSessionId,
          @budgetMaxCostUsd, @budgetMaxTokens, @budgetMaxWallMinutes, @archivedAt, @createdAt, @updatedAt, @lastMessageAt)`
      )
      .run({
        ...s,
        thinkingEffort: normalizeThinkingEffort(s.thinkingEffort),
        allowConsultExec: s.allowConsultExec ? 1 : 0,
        isolation: s.isolation ? 1 : 0,
        boardId: s.boardId ?? null,
        autoFlow: s.autoFlow ? 1 : 0,
        parentTaskId: s.parentTaskId ?? null,
        planStepId: s.planStepId ?? null,
        parentSessionId: s.parentSessionId ?? null,
        budgetMaxCostUsd: s.budgetMaxCostUsd || 0,
        budgetMaxTokens: s.budgetMaxTokens || 0,
        budgetMaxWallMinutes: s.budgetMaxWallMinutes || 0,
        archivedAt: s.archivedAt ?? null,
      });
  }

  getSessionRow(id: string): StoredSessionRow | null {
    const row = this.stmt('SELECT * FROM sessions WHERE id = ?').get(id);
    return row ? this.sessionRawToRow(row) : null;
  }

  listSessionRows(kind?: SessionKind, workspaceId?: string): StoredSessionRow[] {
    // 列表派生结果按 db 写版本缓存：一次刷新周期里 /api/tasks、/api/sessions、/api/metrics 等
    // 会各自扫一遍 sessions 并逐行映射（400 行 ≈ 10ms/次）。按写版本失效保证写入后立即可见。
    const cacheKey = `sessionRows|${kind ?? ''}|${workspaceId ?? ''}`;
    const cached = this.readThrough<StoredSessionRow[]>(cacheKey, () => {
      const clauses: string[] = [];
      const params: any[] = [];
      if (kind) {
        clauses.push('kind = ?');
        params.push(kind);
      }
      if (workspaceId) {
        clauses.push('workspace_id = ?');
        params.push(workspaceId);
      }
      const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
      // 会话列表按创建时间倒序（新创建的在前），不随回复/更新时间动态重排
      const rows = this.stmt(`SELECT * FROM sessions ${where} ORDER BY created_at DESC, rowid DESC`).all(...params);
      return rows.map((r) => this.sessionRawToRow(r));
    });
    // 返回浅拷贝：调用方可能原地补字段/排序，不能让同版本内的其他调用读到被改过的行。
    return cached.map((row) => ({ ...row }));
  }

  updateSession(id: string, patch: Partial<StoredSessionRow>): void {
    const current = this.getSessionRow(id);
    if (!current) return;
    const next: StoredSessionRow = { ...current, ...patch };
    this.stmt(
        `UPDATE sessions SET title=@title, description=@description, agent_name=@agentName, agent_icon=@agentIcon, agent_color=@agentColor,
          branch=@branch, base_branch=@baseBranch, cwd=@cwd, worktree_id=@worktreeId, model_config_id=@modelConfigId, model_id=@modelId,
          thinking_effort=@thinkingEffort, allow_consult_exec=@allowConsultExec,
          task_status=@taskStatus, task_order=@taskOrder, status_changed_at=@statusChangedAt, board_id=@boardId, auto_flow=@autoFlow,
          parent_task_id=@parentTaskId, plan_step_id=@planStepId, parent_session_id=@parentSessionId,
          budget_max_cost_usd=@budgetMaxCostUsd, budget_max_tokens=@budgetMaxTokens, budget_max_wall_minutes=@budgetMaxWallMinutes,
          archived_at=@archivedAt, updated_at=@updatedAt, last_message_at=@lastMessageAt, isolation=@isolation, git_mode=@gitMode
         WHERE id=@id`
      )
      .run({
        ...next,
        worktreeId: next.worktreeId ?? null,
        thinkingEffort: normalizeThinkingEffort(next.thinkingEffort),
        allowConsultExec: next.allowConsultExec ? 1 : 0,
        isolation: next.isolation ? 1 : 0,
        boardId: next.boardId ?? null,
        autoFlow: next.autoFlow ? 1 : 0,
        parentTaskId: next.parentTaskId ?? null,
        planStepId: next.planStepId ?? null,
        parentSessionId: next.parentSessionId ?? null,
        budgetMaxCostUsd: next.budgetMaxCostUsd || 0,
        budgetMaxTokens: next.budgetMaxTokens || 0,
        budgetMaxWallMinutes: next.budgetMaxWallMinutes || 0,
        archivedAt: next.archivedAt ?? null,
      });
  }

  /** 归档/恢复单个会话；archivedAt=null 表示恢复。不会删除消息，也不影响运行中的任务。 */
  setSessionArchived(id: string, archivedAt: number | null, now = Date.now()): boolean {
    const info = this.stmt('UPDATE sessions SET archived_at = ?, updated_at = ? WHERE id = ?')
      .run(archivedAt, now, id);
    return Number(info.changes) > 0;
  }

  /** 归档工作区下的所有普通会话与看板任务；隐藏的流程步骤会话不参与。返回本次新归档的数量。 */
  archiveSessionsByWorkspace(workspaceId: string, now = Date.now()): number {
    const info = this.stmt(
        "UPDATE sessions SET archived_at = ?, updated_at = ? WHERE workspace_id = ? AND kind IN ('chat', 'task') AND archived_at IS NULL"
      )
      .run(now, now, workspaceId);
    return Number(info.changes) || 0;
  }

  /**
   * 对话分叉：把源对话截至某条消息（含）的历史复制为一个新的普通对话会话（kind='chat'），源会话保持不变。
   * - 源会话不存在抛 NotFoundError；不是普通对话（task/step 等）抛 ConflictError。
   * - upToMessageId 缺省复制全部消息；给了就必须是本会话的消息，否则 BadRequestError。
   * - 新会话复制工作区 / Agent / 描述 / 模型偏好 / 思考强度等对话配置；不继承任务状态（task_status、board_id、
   *   auto_flow、parent_task_id、plan_step_id、parent_session_id）与预算、归档字段；也不继承 branch / worktree：
   *   源会话的 worktree 属于源会话，新会话直接在工作区目录运行（cwd=workspace_path，isolation=false，git_mode='direct'）。
   * - 消息生成新 id，保留 role / content / reasoning / tool_calls / position / created_at / finish_reason /
   *   stopped / is_error，清空 run_id（run 属于源会话的那次执行）；消息附件生成新记录，并把磁盘文件复制到
   *   新会话的附件目录（避免删除源会话或源消息时连带删掉分叉会话的附件）。输入框草稿与 ACP 压缩块不复制。
   * - 整个过程在一个事务里完成；失败时回滚事务并清理已复制的附件文件。
   */
  forkSession(sourceId: string, upToMessageId?: string | null, opts: { now?: number } = {}): StoredSessionRow {
    const source = this.getSessionRow(sourceId);
    if (!source) throw new NotFoundError('会话不存在');
    if (source.kind !== 'chat') throw new ConflictError('仅普通对话会话支持分叉');
    let targetPosition: number | null = null;
    if (upToMessageId !== undefined && upToMessageId !== null && upToMessageId !== '') {
      if (typeof upToMessageId !== 'string') throw new BadRequestError('messageId 必须是字符串');
      const target = this.stmt('SELECT position FROM messages WHERE id = ? AND session_id = ?').get(
        upToMessageId,
        sourceId
      ) as { position: number } | undefined;
      if (!target) throw new BadRequestError('要分叉到的消息不属于该会话或不存在');
      targetPosition = Number(target.position);
    }

    const now = opts.now ?? Date.now();
    const newId = uuid();
    const sourceMessages = (
      targetPosition === null
        ? this.stmt('SELECT * FROM messages WHERE session_id = ? ORDER BY position ASC, rowid ASC').all(sourceId)
        : this.stmt('SELECT * FROM messages WHERE session_id = ? AND position <= ? ORDER BY position ASC, rowid ASC').all(
            sourceId,
            targetPosition
          )
    ) as StoredMessageRow[];
    const messageIdMap = new Map<string, string>();
    for (const msg of sourceMessages) messageIdMap.set(msg.id, uuid());

    const forked: StoredSessionRow = {
      id: newId,
      kind: 'chat',
      title: forkSessionTitle(source.title),
      description: source.description,
      workspaceId: source.workspaceId,
      workspacePath: source.workspacePath,
      agentId: source.agentId,
      agentName: source.agentName,
      agentIcon: source.agentIcon,
      agentColor: source.agentColor,
      cwd: source.worktreeId ? source.workspacePath : source.cwd,
      isolation: false,
      gitMode: 'direct',
      branch: null,
      baseBranch: null,
      worktreeId: null,
      modelConfigId: source.modelConfigId,
      modelId: source.modelId,
      thinkingEffort: normalizeThinkingEffort(source.thinkingEffort),
      allowConsultExec: source.allowConsultExec,
      taskStatus: null,
      taskOrder: null,
      statusChangedAt: null,
      boardId: null,
      autoFlow: false,
      parentTaskId: null,
      planStepId: null,
      parentSessionId: null,
      budgetMaxCostUsd: 0,
      budgetMaxTokens: 0,
      budgetMaxWallMinutes: 0,
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
      lastMessageAt: now,
    };

    const root = path.resolve(this.dataDir, 'chat-attachments');
    const newDir = sessionDirName(newId);
    const copiedFiles: string[] = [];
    const tx = this.db.transaction(() => {
      this.insertSession(forked);
      const insertMessage = this.stmt(
        `INSERT INTO messages (id, session_id, role, content, reasoning, tool_calls, created_at, run_id, stopped, is_error, finish_reason, position)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );
      for (const msg of sourceMessages) {
        insertMessage.run(
          messageIdMap.get(msg.id) as string,
          newId,
          msg.role,
          msg.content ?? '',
          msg.reasoning ?? null,
          msg.tool_calls ?? null,
          Number(msg.created_at) || now,
          null,
          msg.stopped ? 1 : 0,
          msg.is_error ? 1 : 0,
          msg.finish_reason ?? null,
          Number(msg.position) || 0
        );
      }
      // 消息附件（含已绑定到被复制消息的图片 / 文本文件）：记录与磁盘文件一并复制到新会话。
      const attachmentRows = this.stmt(
        'SELECT * FROM message_attachments WHERE session_id = ? AND message_id IS NOT NULL ORDER BY position ASC, created_at ASC, id ASC'
      ).all(sourceId) as any[];
      const insertAttachment = this.stmt(
        `INSERT INTO message_attachments (id, session_id, message_id, kind, mime, name, size, file_name, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );
      for (const att of attachmentRows) {
        const newMessageId = messageIdMap.get(att.message_id);
        if (!newMessageId) continue;
        const newAttId = uuid();
        const ext = path.extname(String(att.file_name ?? ''));
        const newFileName = `${newDir}/${newAttId}${ext}`;
        const oldAbs = path.resolve(root, String(att.file_name ?? ''));
        const newAbs = path.resolve(root, newFileName);
        if (oldAbs.startsWith(root + path.sep) && newAbs.startsWith(root + path.sep) && fs.existsSync(oldAbs)) {
          fs.mkdirSync(path.dirname(newAbs), { recursive: true });
          fs.copyFileSync(oldAbs, newAbs);
          copiedFiles.push(newFileName);
        }
        insertAttachment.run(
          newAttId,
          newId,
          newMessageId,
          att.kind === 'text' ? 'text' : 'image',
          att.mime,
          att.name,
          Number(att.size) || 0,
          newFileName,
          Number(att.created_at) || now
        );
      }
    });
    try {
      tx();
    } catch (err) {
      for (const rel of copiedFiles) {
        try {
          fs.rmSync(path.resolve(root, rel), { force: true });
        } catch {
          /* 清理失败不覆盖原始错误 */
        }
      }
      throw err;
    }
    this.noteMessageChange(newId);
    return this.getSessionRow(newId) as StoredSessionRow;
  }

  /** 读取会话输入框草稿；无草稿返回空串。 */
  getSessionDraft(sessionId: string): string {
    const row = this.stmt('SELECT text FROM session_drafts WHERE session_id = ?').get(sessionId) as
      | { text?: unknown }
      | undefined;
    return typeof row?.text === 'string' ? row.text : '';
  }

  /** 写入会话输入框草稿；空文本等价于删除该会话草稿（不留空行）。 */
  saveSessionDraft(sessionId: string, text: string, now = Date.now()): void {
    if (!text) {
      this.stmt('DELETE FROM session_drafts WHERE session_id = ?').run(sessionId);
      return;
    }
    this.stmt(
      `INSERT INTO session_drafts (session_id, text, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(session_id) DO UPDATE SET text = excluded.text, updated_at = excluded.updated_at`
    ).run(sessionId, text, now);
  }

  /** 删除会话输入框草稿；会话删除时随会话一并清理。 */
  deleteSessionDraft(sessionId: string): void {
    this.stmt('DELETE FROM session_drafts WHERE session_id = ?').run(sessionId);
  }

  /** 列出会话的草稿附件（按添加顺序；messageId 恒为 null，草稿附件未绑定任何消息）。 */
  listDraftAttachments(sessionId: string): StoredAttachment[] {
    const rows = this.stmt(
      'SELECT * FROM draft_attachments WHERE session_id = ? ORDER BY position ASC, created_at ASC, id ASC'
    ).all(sessionId) as any[];
    return rows.map((r) => this.attachmentRow(r));
  }

  getDraftAttachment(id: string): StoredAttachment | null {
    const row = this.stmt('SELECT * FROM draft_attachments WHERE id = ?').get(id) as any;
    return row ? this.attachmentRow(row) : null;
  }

  /** 追加一个草稿附件：position 在会话内递增，保持添加顺序。 */
  insertDraftAttachment(input: StoredAttachment): StoredAttachment {
    const tx = this.db.transaction(() => {
      const row = this.stmt('SELECT COALESCE(MAX(position), 0) AS p FROM draft_attachments WHERE session_id = ?').get(
        input.sessionId
      ) as { p: number };
      this.stmt(
        `INSERT INTO draft_attachments (id, session_id, position, kind, mime, name, size, file_name, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        input.id,
        input.sessionId,
        Number(row.p) + 1,
        input.kind,
        input.mime,
        input.name,
        input.size,
        input.fileName,
        input.createdAt
      );
    });
    tx();
    return input;
  }

  /** 删除单个草稿附件记录，返回被删除的记录（供调用方清理磁盘文件）；不存在返回 null。 */
  deleteDraftAttachment(id: string): StoredAttachment | null {
    const row = this.getDraftAttachment(id);
    if (!row) return null;
    this.stmt('DELETE FROM draft_attachments WHERE id = ?').run(id);
    return row;
  }

  /** 删除会话的全部草稿附件记录，返回被删除的记录（供调用方清理磁盘文件）。 */
  deleteDraftAttachmentsBySession(sessionId: string): StoredAttachment[] {
    const rows = this.listDraftAttachments(sessionId);
    if (rows.length) this.stmt('DELETE FROM draft_attachments WHERE session_id = ?').run(sessionId);
    return rows;
  }

  deleteSession(id: string): void {
    const removedSessionIds: string[] = [id];
    const tx = this.db.transaction(() => {
      const isTask = this.getSessionRow(id)?.kind === 'task';
      // 任务步骤会话、步骤/对话委派出的隐藏只读子会话随父会话一并清理（parent_task_id / parent_session_id）。
      const children = this.stmt('SELECT id FROM sessions WHERE parent_task_id = ? OR parent_session_id = ?').all(id, id) as Array<{
        id: string;
      }>;
      for (const c of children) {
        if (removedSessionIds.includes(c.id)) continue;
        removedSessionIds.push(c.id);
        this.stmt('DELETE FROM message_attachments WHERE session_id = ?').run(c.id);
        this.stmt('DELETE FROM messages WHERE session_id = ?').run(c.id);
        this.stmt('DELETE FROM task_status_history WHERE session_id = ?').run(c.id);
        this.stmt('DELETE FROM session_contexts WHERE session_id = ?').run(c.id);
        this.stmt('DELETE FROM compactions WHERE session_id = ?').run(c.id);
        this.stmt('DELETE FROM acp_message_refs WHERE session_id = ?').run(c.id);
        this.stmt('DELETE FROM acp_blocks WHERE session_id = ?').run(c.id);
        this.stmt('DELETE FROM model_usage WHERE session_id = ?').run(c.id);
        this.stmt('DELETE FROM session_drafts WHERE session_id = ?').run(c.id);
        this.stmt('DELETE FROM draft_attachments WHERE session_id = ?').run(c.id);
        this.stmt('DELETE FROM sessions WHERE id = ?').run(c.id);
      }
      if (isTask) {
        this.stmt('DELETE FROM task_plans WHERE task_id = ?').run(id);
        this.stmt('DELETE FROM plan_steps WHERE task_id = ?').run(id);
        this.stmt('DELETE FROM workflow_workers WHERE task_id = ?').run(id);
        this.stmt('DELETE FROM task_reports WHERE task_id = ?').run(id);
        this.stmt('DELETE FROM task_runs WHERE task_id = ?').run(id);
        this.stmt('DELETE FROM task_artifacts WHERE task_id = ?').run(id);
        this.stmt('DELETE FROM task_events WHERE task_id = ?').run(id);
        this.stmt('DELETE FROM plan_revisions WHERE task_id = ?').run(id);
        this.stmt('DELETE FROM task_instructions WHERE task_id = ?').run(id);
        this.stmt('DELETE FROM task_deliveries WHERE task_id = ?').run(id);
        this.stmt('DELETE FROM approvals WHERE task_id = ? OR session_id = ?').run(id, id);
        this.stmt('DELETE FROM browser_evidence WHERE task_id = ?').run(id);
        this.stmt('DELETE FROM acceptance_reports WHERE task_id = ?').run(id);
      }
      this.stmt('DELETE FROM message_attachments WHERE session_id = ?').run(id);
      this.stmt('DELETE FROM messages WHERE session_id = ?').run(id);
      this.stmt('DELETE FROM task_status_history WHERE session_id = ?').run(id);
      this.stmt('DELETE FROM session_contexts WHERE session_id = ?').run(id);
      this.stmt('DELETE FROM compactions WHERE session_id = ?').run(id);
      this.stmt('DELETE FROM acp_message_refs WHERE session_id = ?').run(id);
      this.stmt('DELETE FROM acp_blocks WHERE session_id = ?').run(id);
      this.stmt('DELETE FROM model_usage WHERE session_id = ?').run(id);
      this.stmt("DELETE FROM memories WHERE scope = 'session' AND session_id = ?").run(id);
      this.stmt('DELETE FROM memory_digests WHERE session_id = ?').run(id);
      this.stmt('DELETE FROM session_drafts WHERE session_id = ?').run(id);
      this.stmt('DELETE FROM draft_attachments WHERE session_id = ?').run(id);
      this.stmt('DELETE FROM sessions WHERE id = ?').run(id);
      // 会话/任务删除时，连同主控为其按需生成的动态 Agent 一并清理（不残留孤儿）。
      for (const sid of removedSessionIds) {
        this.stmt("DELETE FROM agents WHERE origin = 'dynamic' AND source_task_id = ?").run(`session:${sid}`);
      }
      if (isTask) {
        this.stmt("DELETE FROM agents WHERE origin = 'dynamic' AND source_task_id = ?").run(id);
      }
    });
    tx();
    for (const sessionId of removedSessionIds) {
      this.noteMessageChange(sessionId);
      removeSessionAttachmentDir(this.dataDir, sessionId);
    }
  }

  // ------------------------------------------------------------------ messages
  private attachmentRow(row: any): StoredAttachment {
    return {
      id: row.id,
      sessionId: row.session_id,
      messageId: row.message_id ?? null,
      kind: row.kind === 'text' ? 'text' : 'image',
      mime: row.mime,
      name: row.name,
      size: Number(row.size),
      fileName: row.file_name,
      createdAt: Number(row.created_at),
    };
  }

  private publicAttachments(records: StoredAttachment[]): UiAttachment[] {
    return records.map((r) => ({ id: r.id, kind: r.kind, mime: r.mime, name: r.name, size: r.size, createdAt: r.createdAt }));
  }

  private messageRow(row: StoredMessageRow, attachments: StoredAttachment[] = []): UiMessage {
    const msg: UiMessage = {
      id: row.id,
      role: row.role,
      content: row.content,
      createdAt: row.created_at,
    };
    if (row.reasoning !== null && row.reasoning !== undefined) msg.reasoning = row.reasoning;
    if (row.finish_reason) msg.finishReason = row.finish_reason;
    if (row.run_id) msg.runId = row.run_id;
    if (row.stopped) msg.stopped = true;
    if (row.is_error) msg.isError = true;
    if (row.tool_calls) {
      const calls = parseJson<UiToolCall[] | null>(row.tool_calls, null);
      if (calls && calls.length > 0) msg.toolCalls = calls;
    }
    if (attachments.length > 0) msg.attachments = this.publicAttachments(attachments);
    return msg;
  }

  // ------------------------------------------------------------------ message attachments
  insertAttachment(input: StoredAttachment): StoredAttachment {
    this.stmt(
        `INSERT INTO message_attachments (id, session_id, message_id, kind, mime, name, size, file_name, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        input.id,
        input.sessionId,
        input.messageId ?? null,
        input.kind,
        input.mime,
        input.name,
        input.size,
        input.fileName,
        input.createdAt
      );
    return input;
  }

  getAttachmentRecord(id: string): StoredAttachment | null {
    const row = this.stmt('SELECT * FROM message_attachments WHERE id = ?').get(id) as any;
    return row ? this.attachmentRow(row) : null;
  }

  listUnboundAttachmentsBefore(cutoff: number): StoredAttachment[] {
    const rows = this.stmt('SELECT * FROM message_attachments WHERE message_id IS NULL AND created_at < ? ORDER BY created_at ASC')
      .all(cutoff) as any[];
    return rows.map((r) => this.attachmentRow(r));
  }

  deleteAttachmentRecord(id: string): void {
    this.stmt('DELETE FROM message_attachments WHERE id = ?').run(id);
  }

  addMessage(sessionId: string, input: MessageInput): UiMessage {
    const now = Date.now();
    const id = uuid();
    const tx = this.db.transaction(() => {
      const row = this.stmt('SELECT COALESCE(MAX(position), 0) AS p FROM messages WHERE session_id = ?')
        .get(sessionId) as { p: number };
      this.stmt(
          `INSERT INTO messages (id, session_id, role, content, reasoning, tool_calls, created_at, run_id, stopped, is_error, finish_reason, position)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          id,
          sessionId,
          input.role,
          input.content ?? '',
          input.reasoning ?? null,
          input.toolCalls && input.toolCalls.length > 0 ? JSON.stringify(input.toolCalls) : null,
          now,
          input.runId ?? null,
          input.stopped ? 1 : 0,
          input.isError ? 1 : 0,
          input.finishReason ?? null,
          row.p + 1
        );
      const attachmentIds = input.attachmentIds || [];
      for (let position = 0; position < attachmentIds.length; position++) {
        const bound = this.stmt('UPDATE message_attachments SET message_id = ?, position = ? WHERE id = ? AND session_id = ? AND message_id IS NULL')
          .run(id, position, attachmentIds[position], sessionId);
        if (bound.changes !== 1) throw new BadRequestError('附件不可用或已绑定其它消息');
      }
      this.stmt('UPDATE sessions SET last_message_at = ?, updated_at = ? WHERE id = ?').run(now, now, sessionId);
    });
    tx();
    this.noteMessageChange(sessionId);
    return this.getMessage(id) as UiMessage;
  }

  getMessage(id: string): UiMessage | null {
    const row = this.stmt('SELECT * FROM messages WHERE id = ?').get(id) as StoredMessageRow | undefined;
    if (!row) return null;
    const attachmentRows = this.stmt('SELECT * FROM message_attachments WHERE message_id = ? ORDER BY position ASC, created_at ASC, id ASC')
      .all(id) as any[];
    return this.messageRow(row, attachmentRows.map((r) => this.attachmentRow(r)));
  }

  listMessages(sessionId: string): UiMessage[] {
    const rows = this.stmt('SELECT * FROM messages WHERE session_id = ? ORDER BY position ASC')
      .all(sessionId) as StoredMessageRow[];
    if (!rows.length) return [];
    const attachmentRows = this.stmt('SELECT * FROM message_attachments WHERE session_id = ? AND message_id IS NOT NULL ORDER BY position ASC, created_at ASC, id ASC')
      .all(sessionId) as any[];
    const byMessage = new Map<string, StoredAttachment[]>();
    for (const raw of attachmentRows) {
      const rec = this.attachmentRow(raw);
      if (!rec.messageId) continue;
      const list = byMessage.get(rec.messageId) || [];
      list.push(rec);
      byMessage.set(rec.messageId, list);
    }
    return rows.map((r) => this.messageRow(r, byMessage.get(r.id) || []));
  }

  deleteMessage(sessionId: string, messageId: string): void {
    const atts = this.stmt('SELECT file_name FROM message_attachments WHERE message_id = ?').all(messageId) as Array<{ file_name: string }>;
    this.stmt('DELETE FROM message_attachments WHERE message_id = ?').run(messageId);
    this.stmt('DELETE FROM messages WHERE session_id = ? AND id = ?').run(sessionId, messageId);
    this.stmt('DELETE FROM acp_message_refs WHERE session_id = ? AND message_id = ?').run(sessionId, messageId);
    this.noteMessageChange(sessionId);
    if (atts.length) {
      const root = path.resolve(this.dataDir, 'chat-attachments');
      for (const a of atts) {
        try {
          const abs = path.resolve(root, a.file_name);
          if (abs.startsWith(root + path.sep)) fs.rmSync(abs, { force: true });
        } catch {
          /* ignore */
        }
      }
    }
  }

  // ------------------------------------------------------------------ 全局搜索
  /**
   * 全局搜索（命令面板 ⌘K 的数据源）：一次查询覆盖三类数据，返回按「标题命中 → 消息」排好序的命中列表。
   * - 任务（kind='task'）：标题 / 描述命中，归档任务仍保留（与 listTasks 的看板口径一致，看板不因归档隐藏任务）；
   * - 会话（kind='chat'）：标题 / 描述命中，排除已归档（与侧栏默认口径一致）；
   * - 消息：content / reasoning / tool_calls 命中，所属会话同上口径（隐藏的步骤 / 子代理会话 kind='step' 不参与）。
   * 任务与会话按 kind 天然互斥，同一会话不会既当任务又当会话重复返回；命中总数受 limit 限制（1..50）。
   */
  searchAll(query: string, limit: number = 20): SearchHit[] {
    const q = String(query ?? '').trim();
    if (!q) return [];
    const max = Math.min(50, Math.max(1, Math.trunc(Number(limit) || 20)));
    const like = `%${escapeLikePattern(q)}%`;
    const hits: SearchHit[] = [];

    // 标题 / 描述命中（任务 + 未归档对话），先占满额度
    const sessionRows = this.stmt(
      `SELECT id, kind, title, description, updated_at, last_message_at
         FROM sessions
        WHERE (kind = 'task' OR (kind = 'chat' AND archived_at IS NULL))
          AND (title LIKE ? ESCAPE '\\' OR description LIKE ? ESCAPE '\\')
        ORDER BY updated_at DESC, rowid DESC
        LIMIT ?`
    ).all(like, like, max) as Array<{
      id: string;
      kind: string;
      title: string;
      description: string;
      updated_at: number;
      last_message_at: number;
    }>;
    for (const row of sessionRows) {
      const title = String(row.title ?? '').trim() || '未命名会话';
      const description = String(row.description ?? '');
      // 命中在描述里就取描述片段，否则取标题片段
      const snippet = description.toLowerCase().includes(q.toLowerCase())
        ? buildSearchSnippet(description, q)
        : buildSearchSnippet(title, q);
      hits.push({
        kind: row.kind === 'task' ? 'task' : 'session',
        id: row.id,
        sessionId: row.id,
        title,
        snippet,
        at: Math.max(Number(row.updated_at) || 0, Number(row.last_message_at) || 0),
      });
    }

    // 消息命中：用标题命中剩下的额度，按时间倒序
    const remaining = max - hits.length;
    if (remaining <= 0) return hits;
    const messageRows = this.stmt(
      `SELECT m.id AS id, m.session_id AS session_id, m.role AS role, m.content AS content,
              m.reasoning AS reasoning, m.tool_calls AS tool_calls, m.created_at AS created_at,
              s.title AS session_title
         FROM messages m
         JOIN sessions s ON s.id = m.session_id
        WHERE (s.kind = 'task' OR (s.kind = 'chat' AND s.archived_at IS NULL))
          AND (m.content LIKE ? ESCAPE '\\'
            OR IFNULL(m.reasoning, '') LIKE ? ESCAPE '\\'
            OR IFNULL(m.tool_calls, '') LIKE ? ESCAPE '\\')
        ORDER BY m.created_at DESC, m.position DESC
        LIMIT ?`
    ).all(like, like, like, remaining) as Array<{
      id: string;
      session_id: string;
      role: string;
      content: string;
      reasoning: string | null;
      tool_calls: string | null;
      created_at: number;
      session_title: string;
    }>;
    const needle = q.toLowerCase();
    for (const row of messageRows) {
      // 片段取第一个真正命中查询词的字段（正文 → 推理 → 工具调用），都找不到时退回正文
      const fields = [row.content, row.reasoning, row.tool_calls];
      const matched = fields.find((text) => typeof text === 'string' && text.toLowerCase().includes(needle));
      hits.push({
        kind: 'message',
        id: row.id,
        sessionId: row.session_id,
        title: String(row.session_title ?? '').trim() || '未命名会话',
        snippet: buildSearchSnippet(matched ?? row.content ?? '', q),
        role: row.role,
        at: Number(row.created_at) || 0,
      });
    }
    return hits;
  }

  // ------------------------------------------------------------------ tasks
  nextTaskOrder(status: TaskStatus): number {
    const row = this.stmt('SELECT MAX(task_order) AS m FROM sessions WHERE kind = ? AND task_status = ?')
      .get('task', status) as { m: number | null };
    if (row.m === null || row.m === undefined) return Date.now();
    return row.m + 1;
  }

  createTask(session: SessionRow, now: number): void {
    const tx = this.db.transaction(() => {
      this.insertSession(session);
      const initialStatus = session.taskStatus || 'in_progress';
      this.stmt('INSERT INTO task_status_history (session_id, from_status, to_status, changed_at) VALUES (?, NULL, ?, ?)')
        .run(session.id, initialStatus, now);
    });
    tx();
  }

  /** 清空任务计划及其步骤（保留历史产物与运行记录）；用于重新规划。 */
  clearTaskPlan(taskId: string): void {
    const tx = this.db.transaction(() => {
      this.stmt('DELETE FROM plan_steps WHERE task_id = ?').run(taskId);
      this.stmt('DELETE FROM task_plans WHERE task_id = ?').run(taskId);
    });
  tx();
  }

  updateTask(
    id: string,
    patch: {
      title?: string;
      description?: string;
      status?: TaskStatus;
      order?: number;
      budgetMaxCostUsd?: number;
      budgetMaxTokens?: number;
      budgetMaxWallMinutes?: number;
    }
  ): SessionRow | null {
    const tx = this.db.transaction(() => {
      const current = this.getSessionRow(id);
      if (!current || current.kind !== 'task' || !current.taskStatus) return current;
      const now = Date.now();
      const next: SessionRow = { ...current };
      let statusChanged = false;
      if (patch.status !== undefined && patch.status !== current.taskStatus) {
        next.taskStatus = patch.status;
        next.statusChangedAt = now;
        statusChanged = true;
      }
      if (patch.order !== undefined) {
        next.taskOrder = patch.order;
      } else if (statusChanged) {
        next.taskOrder = this.nextTaskOrder(next.taskStatus as TaskStatus);
      }
      if (patch.title !== undefined) next.title = patch.title;
      if (patch.description !== undefined) next.description = patch.description;
      if (patch.budgetMaxCostUsd !== undefined) next.budgetMaxCostUsd = patch.budgetMaxCostUsd;
      if (patch.budgetMaxTokens !== undefined) next.budgetMaxTokens = patch.budgetMaxTokens;
      if (patch.budgetMaxWallMinutes !== undefined) next.budgetMaxWallMinutes = patch.budgetMaxWallMinutes;
      next.updatedAt = now;
      this.updateSession(id, next);
      if (statusChanged) {
        this.stmt('INSERT INTO task_status_history (session_id, from_status, to_status, changed_at) VALUES (?, ?, ?, ?)')
          .run(id, current.taskStatus, next.taskStatus, now);
      }
      return this.getSessionRow(id);
    });
    return tx();
  }

  listTaskHistory(sessionId: string): TaskHistoryEntry[] {
    const rows = this.stmt('SELECT id, from_status, to_status, changed_at FROM task_status_history WHERE session_id = ? ORDER BY id ASC')
      .all(sessionId) as Array<{ id: number; from_status: TaskStatus | null; to_status: TaskStatus; changed_at: number }>;
    return rows.map((r) => ({
      id: r.id,
      fromStatus: r.from_status,
      toStatus: r.to_status,
      changedAt: r.changed_at,
    }));
  }

  listTaskSessionRows(boardId?: string): SessionRow[] {
    const rows = boardId
      ? (this.stmt("SELECT * FROM sessions WHERE kind = 'task' AND board_id = ? ORDER BY task_order ASC, created_at ASC")
          .all(boardId) as any[])
      : (this.stmt("SELECT * FROM sessions WHERE kind = 'task' ORDER BY last_message_at DESC, updated_at DESC")
          .all() as any[]);
    return rows.map((r) => this.sessionRawToRow(r));
  }

  listChildSessions(taskId: string): SessionRow[] {
    const rows = this.stmt('SELECT * FROM sessions WHERE parent_task_id = ? ORDER BY created_at ASC')
      .all(taskId) as any[];
    return rows.map((r) => this.sessionRawToRow(r));
  }

  // ------------------------------------------------------------------ workflow: plan / steps / runs / artifacts
  private planRow(row: any): TaskPlan {
    return {
      taskId: row.task_id,
      summary: row.summary,
      status: row.status as PlanStatus,
      pauseReason: row.pause_reason ?? null,
      pauseKind: (row.pause_kind as PauseKind | null) ?? null,
      error: row.error ?? null,
      runCount: Number(row.run_count) || 0,
      version: Number(row.version) || 1,
      approvedAt: row.approved_at ?? null,
      acceptedAt: row.accepted_at ?? null,
      reworkCount: Number(row.rework_count) || 0,
      autoReworkCount: Number(row.auto_rework_count) || 0,
      feedback: row.feedback ?? null,
      degraded: !!row.degraded,
      schedulingVersion: Number(row.scheduling_version) || 0,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  getTaskPlan(taskId: string): TaskPlan | null {
    const row = this.stmt('SELECT * FROM task_plans WHERE task_id = ?').get(taskId);
    return row ? this.planRow(row) : null;
  }

  /** 列表/收件箱/度量按批读取计划，避免每任务重复查询。 */
  listTaskPlans(): TaskPlan[] {
    const rows = this.stmt('SELECT * FROM task_plans ORDER BY updated_at ASC').all() as any[];
    return rows.map((r) => this.planRow(r));
  }

  upsertTaskPlan(plan: TaskPlan): void {
    this.stmt(
        `INSERT INTO task_plans (task_id, summary, status, pause_reason, pause_kind, error, run_count, version, approved_at, accepted_at, rework_count, auto_rework_count, feedback, degraded, scheduling_version, created_at, updated_at)
         VALUES (@taskId, @summary, @status, @pauseReason, @pauseKind, @error, @runCount, @version, @approvedAt, @acceptedAt, @reworkCount, @autoReworkCount, @feedback, @degraded, @schedulingVersion, @createdAt, @updatedAt)
         ON CONFLICT(task_id) DO UPDATE SET summary=excluded.summary, status=excluded.status, pause_reason=excluded.pause_reason,
           pause_kind=excluded.pause_kind, error=excluded.error, run_count=excluded.run_count, version=excluded.version,
           approved_at=excluded.approved_at, accepted_at=excluded.accepted_at, rework_count=excluded.rework_count,
           auto_rework_count=excluded.auto_rework_count, feedback=excluded.feedback, degraded=excluded.degraded,
           scheduling_version=excluded.scheduling_version, updated_at=excluded.updated_at`
      )
      .run({
        ...plan,
        version: plan.version ?? 1,
        approvedAt: plan.approvedAt ?? null,
        acceptedAt: plan.acceptedAt ?? null,
        reworkCount: plan.reworkCount ?? 0,
        autoReworkCount: plan.autoReworkCount ?? 0,
        feedback: plan.feedback ?? null,
        degraded: plan.degraded ? 1 : 0,
        schedulingVersion: plan.schedulingVersion ?? 0,
        pauseKind: plan.pauseKind ?? null,
        pauseReason: plan.pauseReason ?? null,
        error: plan.error ?? null,
      });
  }

  private planStepRow(row: any): PlanStep {
    return {
      id: row.id,
      taskId: row.task_id,
      seq: row.seq,
      title: row.title,
      description: row.description,
      instruction: row.instruction,
      agentId: row.agent_id,
      modelConfigId: row.model_config_id ?? null,
      modelId: row.model_id ?? null,
      dependsOn: parseJson<string[]>(row.depends_on, []),
      acceptance: parseJson<string[]>(row.acceptance, []),
      status: row.status as StepStatus,
      attempts: Number(row.attempts) || 0,
      output: row.output ?? null,
      error: row.error ?? null,
      sessionId: row.session_id ?? null,
      startedAt: row.started_at ?? null,
      finishedAt: row.finished_at ?? null,
      updatedAt: row.updated_at,
    };
  }

  listPlanSteps(taskId: string): PlanStep[] {
    const rows = this.stmt('SELECT * FROM plan_steps WHERE task_id = ? ORDER BY seq ASC').all(taskId) as any[];
    return rows.map((r) => this.planStepRow(r));
  }

  /** 列表/收件箱/度量只需步骤的状态与标题，避免把所有步骤的长文本和 JSON 字段读出来。 */
  listPlanStepSummaries(): Array<Pick<PlanStep, 'taskId' | 'seq' | 'title' | 'status'>> {
    const rows = this.stmt('SELECT task_id, seq, title, status FROM plan_steps ORDER BY task_id ASC, seq ASC').all() as any[];
    return rows.map((r) => ({
      taskId: r.task_id,
      seq: Number(r.seq),
      title: r.title ?? '',
      status: r.status as StepStatus,
    }));
  }

  getPlanStep(id: string): PlanStep | null {
    const row = this.stmt('SELECT * FROM plan_steps WHERE id = ?').get(id);
    return row ? this.planStepRow(row) : null;
  }

  insertPlanStep(step: PlanStep): void {
    this.stmt(
        `INSERT INTO plan_steps (id, task_id, seq, title, description, instruction, agent_id, model_config_id, model_id, depends_on, acceptance, status, attempts, output, error, session_id, started_at, finished_at, updated_at)
         VALUES (@id, @taskId, @seq, @title, @description, @instruction, @agentId, @modelConfigId, @modelId, @dependsOn, @acceptance, @status, @attempts, @output, @error, @sessionId, @startedAt, @finishedAt, @updatedAt)`
      )
      .run({
        ...step,
        modelConfigId: step.modelConfigId ?? null,
        modelId: step.modelId ?? null,
        dependsOn: JSON.stringify(step.dependsOn ?? []),
        acceptance: JSON.stringify(step.acceptance ?? []),
        output: step.output ?? null,
        error: step.error ?? null,
        sessionId: step.sessionId ?? null,
        startedAt: step.startedAt ?? null,
        finishedAt: step.finishedAt ?? null,
      });
  }

  updatePlanStep(id: string, patch: Partial<PlanStep>): PlanStep | null {
    const current = this.getPlanStep(id);
    if (!current) return null;
    const next: PlanStep = { ...current, ...patch, id: current.id, taskId: current.taskId, updatedAt: Date.now() };
    this.stmt(
        `UPDATE plan_steps SET seq=@seq, title=@title, description=@description, instruction=@instruction, agent_id=@agentId,
          model_config_id=@modelConfigId, model_id=@modelId,
          depends_on=@dependsOn, acceptance=@acceptance, status=@status, attempts=@attempts, output=@output, error=@error,
          session_id=@sessionId, started_at=@startedAt, finished_at=@finishedAt, updated_at=@updatedAt WHERE id=@id`
      )
      .run({
        ...next,
        modelConfigId: next.modelConfigId ?? null,
        modelId: next.modelId ?? null,
        dependsOn: JSON.stringify(next.dependsOn ?? []),
        acceptance: JSON.stringify(next.acceptance ?? []),
        output: next.output ?? null,
        error: next.error ?? null,
        sessionId: next.sessionId ?? null,
        startedAt: next.startedAt ?? null,
        finishedAt: next.finishedAt ?? null,
      });
    return this.getPlanStep(id);
  }

  private taskRunRow(row: any): TaskRun {
    return {
      id: row.id,
      taskId: row.task_id,
      stepId: row.step_id ?? null,
      stageId: row.stage_id,
      agentId: row.agent_id,
      kind: row.kind as WorkflowRunKind,
      status: row.status,
      sessionId: row.session_id ?? null,
      error: row.error ?? null,
      summary: row.summary ?? null,
      startedAt: row.started_at,
      finishedAt: row.finished_at ?? null,
    };
  }

  listTaskRuns(taskId: string): TaskRun[] {
    const rows = this.stmt('SELECT * FROM task_runs WHERE task_id = ? ORDER BY started_at ASC').all(taskId) as any[];
    return rows.map((r) => this.taskRunRow(r));
  }

  /** 一次查询读取多个任务的运行记录，按 task_id 分组（每组保持 started_at 升序）；用于可靠性/自我迭代聚合。 */
  listTaskRunsForTasks(taskIds: string[]): Map<string, TaskRun[]> {
    const out = new Map<string, TaskRun[]>();
    for (const chunk of this.idChunks(taskIds)) {
      const marks = chunk.map(() => '?').join(',');
      const rows = this.stmt(`SELECT * FROM task_runs WHERE task_id IN (${marks}) ORDER BY task_id ASC, started_at ASC`).all(...chunk) as any[];
      for (const row of rows) {
        const list = out.get(row.task_id) ?? [];
        list.push(this.taskRunRow(row));
        out.set(row.task_id, list);
      }
    }
    return out;
  }

  getTaskRun(id: string): TaskRun | null {
    const row = this.stmt('SELECT * FROM task_runs WHERE id = ?').get(id);
    return row ? this.taskRunRow(row) : null;
  }

  insertTaskRun(run: TaskRun): void {
    this.stmt(
        `INSERT INTO task_runs (id, task_id, step_id, stage_id, agent_id, kind, status, session_id, error, summary, started_at, finished_at)
         VALUES (@id, @taskId, @stepId, @stageId, @agentId, @kind, @status, @sessionId, @error, @summary, @startedAt, @finishedAt)`
      )
      .run({ ...run, stepId: run.stepId ?? null, sessionId: run.sessionId ?? null, error: run.error ?? null, summary: run.summary ?? null, finishedAt: run.finishedAt ?? null });
  }

  updateTaskRun(id: string, patch: Partial<TaskRun>): TaskRun | null {
    const current = this.getTaskRun(id);
    if (!current) return null;
    const next: TaskRun = { ...current, ...patch, id: current.id, taskId: current.taskId };
    this.stmt(
        `UPDATE task_runs SET status=@status, session_id=@sessionId, error=@error, summary=@summary, finished_at=@finishedAt WHERE id=@id`
      )
      .run({ ...next, sessionId: next.sessionId ?? null, error: next.error ?? null, summary: next.summary ?? null, finishedAt: next.finishedAt ?? null });
    return this.getTaskRun(id);
  }

  countTaskRuns(taskId: string): number {
    const row = this.stmt('SELECT COUNT(*) AS c FROM task_runs WHERE task_id = ?').get(taskId) as { c: number };
    return row.c;
  }

  /** 每个任务的运行次数与首次开始时间（用于模板式进度摘要，不拉整行）。 */
  listTaskRunStats(): Map<string, { count: number; firstStartedAt: number | null }> {
    const rows = this.stmt('SELECT task_id, COUNT(*) AS c, MIN(started_at) AS first FROM task_runs GROUP BY task_id')
      .all() as Array<{ task_id: string; c: number; first: number | null }>;
    return new Map(rows.map((r) => [r.task_id, { count: Number(r.c), firstStartedAt: r.first ?? null }]));
  }

  private taskArtifactRow(row: any): TaskArtifact {
    return {
      id: row.id,
      taskId: row.task_id,
      stepId: row.step_id ?? null,
      stageId: row.stage_id ?? null,
      type: row.type,
      title: row.title,
      content: row.content,
      createdAt: row.created_at,
    };
  }

  listTaskArtifacts(taskId: string): TaskArtifact[] {
    const rows = this.stmt('SELECT * FROM task_artifacts WHERE task_id = ? ORDER BY created_at ASC').all(taskId) as any[];
    return rows.map((r) => this.taskArtifactRow(r));
  }

  /** 批量读取多个任务的产物（每组 created_at 升序）。 */
  listTaskArtifactsForTasks(taskIds: string[]): Map<string, TaskArtifact[]> {
    const out = new Map<string, TaskArtifact[]>();
    for (const chunk of this.idChunks(taskIds)) {
      const marks = chunk.map(() => '?').join(',');
      const rows = this.stmt(`SELECT * FROM task_artifacts WHERE task_id IN (${marks}) ORDER BY task_id ASC, created_at ASC`).all(...chunk) as any[];
      for (const row of rows) {
        const list = out.get(row.task_id) ?? [];
        list.push(this.taskArtifactRow(row));
        out.set(row.task_id, list);
      }
    }
    return out;
  }

  /** 只取验证结论类产物的标题、内容与生成时间（验收摘要、度量判定复用，避免拉全量产物）。 */
  listReviewArtifactsForTasks(taskIds: string[]): Array<{ taskId: string; title: string; content: string; createdAt: number }> {
    if (taskIds.length === 0) return [];
    const marks = taskIds.map(() => '?').join(',');
    const rows = this.stmt(`SELECT task_id, title, content, created_at FROM task_artifacts WHERE type = 'review' AND task_id IN (${marks}) ORDER BY created_at ASC`)
      .all(...taskIds) as Array<{ task_id: string; title: string; content: string; created_at: number }>;
    return rows.map((r) => ({ taskId: r.task_id, title: r.title ?? '', content: r.content ?? '', createdAt: Number(r.created_at) || 0 }));
  }

  insertTaskArtifact(artifact: TaskArtifact): void {
    this.stmt(
        `INSERT INTO task_artifacts (id, task_id, step_id, stage_id, type, title, content, created_at)
         VALUES (@id, @taskId, @stepId, @stageId, @type, @title, @content, @createdAt)`
      )
      .run({ ...artifact, stepId: artifact.stepId ?? null, stageId: artifact.stageId ?? null });
  }

  // ------------------------------------------------------------------ 总控工作流：子代理（workers）与主动汇报

  private workerRow(row: any): WorkflowWorker {
    return {
      id: row.id,
      taskId: row.task_id,
      name: row.name,
      role: row.role ?? '',
      status: row.status as WorkerStatus,
      sessionId: row.session_id ?? null,
      cwd: row.cwd ?? '',
      branch: row.branch ?? null,
      worktreePath: row.worktree_path ?? null,
      report: row.report ?? null,
      error: row.error ?? null,
      createdAt: Number(row.created_at) || 0,
      updatedAt: Number(row.updated_at) || 0,
      mergedAt: row.merged_at == null ? null : Number(row.merged_at),
    };
  }

  listWorkers(taskId: string): WorkflowWorker[] {
    const rows = this.stmt('SELECT * FROM workflow_workers WHERE task_id = ? ORDER BY created_at ASC, id ASC').all(taskId) as any[];
    return rows.map((r) => this.workerRow(r));
  }

  /** 全部任务的 worker 轻量状态（看板批量推导进度用，一次查询，不读报告等大字段）。 */
  listWorkerStatuses(): Array<{ taskId: string; status: WorkerStatus }> {
    const rows = this.stmt('SELECT task_id, status FROM workflow_workers').all() as any[];
    return rows.map((r) => ({ taskId: r.task_id as string, status: r.status as WorkerStatus }));
  }

  getWorker(id: string): WorkflowWorker | null {
    const row = this.stmt('SELECT * FROM workflow_workers WHERE id = ?').get(id);
    return row ? this.workerRow(row) : null;
  }

  insertWorker(worker: WorkflowWorker): void {
    this.stmt(
      `INSERT INTO workflow_workers (id, task_id, name, role, status, session_id, cwd, branch, worktree_path, report, error, created_at, updated_at, merged_at)
       VALUES (@id, @taskId, @name, @role, @status, @sessionId, @cwd, @branch, @worktreePath, @report, @error, @createdAt, @updatedAt, @mergedAt)`
    ).run({
      ...worker,
      role: worker.role ?? '',
      sessionId: worker.sessionId ?? null,
      branch: worker.branch ?? null,
      worktreePath: worker.worktreePath ?? null,
      report: worker.report ?? null,
      error: worker.error ?? null,
      mergedAt: worker.mergedAt ?? null,
    });
  }

  updateWorker(id: string, patch: Partial<WorkflowWorker>): WorkflowWorker | null {
    const cur = this.getWorker(id);
    if (!cur) return null;
    const next: WorkflowWorker = { ...cur, ...patch, id: cur.id, taskId: cur.taskId, updatedAt: Date.now() };
    this.stmt(
      `UPDATE workflow_workers SET name=@name, role=@role, status=@status, session_id=@sessionId, cwd=@cwd, branch=@branch,
        worktree_path=@worktreePath, report=@report, error=@error, updated_at=@updatedAt, merged_at=@mergedAt WHERE id=@id`
    ).run({
      id: next.id,
      name: next.name,
      role: next.role,
      status: next.status,
      sessionId: next.sessionId,
      cwd: next.cwd,
      branch: next.branch,
      worktreePath: next.worktreePath,
      report: next.report,
      error: next.error,
      updatedAt: next.updatedAt,
      mergedAt: next.mergedAt,
    });
    return next;
  }

  private reportRow(row: any): TaskReport {
    return {
      id: row.id,
      taskId: row.task_id,
      title: row.title,
      summary: row.summary ?? '',
      body: row.body ?? null,
      createdAt: Number(row.created_at) || 0,
      readAt: row.read_at == null ? null : Number(row.read_at),
    };
  }

  listReports(taskId?: string): TaskReport[] {
    const rows = (
      taskId
        ? this.stmt('SELECT * FROM task_reports WHERE task_id = ? ORDER BY created_at DESC').all(taskId)
        : this.stmt('SELECT * FROM task_reports ORDER BY created_at DESC').all()
    ) as any[];
    return rows.map((r) => this.reportRow(r));
  }

  insertReport(report: TaskReport): void {
    this.stmt(
      `INSERT INTO task_reports (id, task_id, title, summary, body, created_at, read_at)
       VALUES (@id, @taskId, @title, @summary, @body, @createdAt, @readAt)`
    ).run({
      ...report,
      summary: report.summary ?? '',
      body: report.body ?? null,
      readAt: report.readAt ?? null,
    });
  }

  markReportRead(id: string): TaskReport | null {
    this.stmt('UPDATE task_reports SET read_at = ? WHERE id = ? AND read_at IS NULL').run(Date.now(), id);
    const row = this.stmt('SELECT * FROM task_reports WHERE id = ?').get(id);
    return row ? this.reportRow(row) : null;
  }

  /** 把某任务的全部未读汇报标记为已读（验收通过后收件箱自动消项）；返回本次更新的条数。 */
  markReportsReadByTask(taskId: string): number {
    const info = this.stmt('UPDATE task_reports SET read_at = ? WHERE task_id = ? AND read_at IS NULL').run(
      Date.now(),
      taskId
    );
    return Number(info.changes) || 0;
  }

  /** 删除某时刻之后产生的任务产物（回滚后旧结论不再作为当前交付证据）。 */
  deleteTaskArtifactsAfter(taskId: string, createdAt: number): number {
    const info = this.stmt('DELETE FROM task_artifacts WHERE task_id = ? AND created_at > ?')
      .run(taskId, createdAt);
    return info.changes;
  }

  // ------------------------------------------------------------------ 2.3 任务工作区检查点
  private taskCheckpointRow(row: any): TaskCheckpoint {
    return {
      id: row.id,
      taskId: row.task_id,
      stepId: row.step_id ?? null,
      kind: row.kind as CheckpointKind,
      label: row.label ?? '',
      reason: row.reason ?? '',
      commit: row.commit_sha,
      ref: row.ref_name,
      branch: row.branch ?? null,
      files: parseJson<string[]>(row.files, []),
      fileCount: Number(row.file_count ?? 0),
      insertions: Number(row.insertions ?? 0),
      deletions: Number(row.deletions ?? 0),
      completedThrough: Number(row.completed_through ?? 0),
      createdAt: Number(row.created_at),
    };
  }

  insertTaskCheckpoint(checkpoint: TaskCheckpoint): void {
    this.stmt(
        `INSERT INTO task_checkpoints (id, task_id, step_id, kind, label, reason, commit_sha, ref_name, branch, files, file_count, insertions, deletions, completed_through, created_at)
         VALUES (@id, @taskId, @stepId, @kind, @label, @reason, @commit, @ref, @branch, @files, @fileCount, @insertions, @deletions, @completedThrough, @createdAt)`
      )
      .run({
        id: checkpoint.id,
        taskId: checkpoint.taskId,
        stepId: checkpoint.stepId ?? null,
        kind: checkpoint.kind,
        label: checkpoint.label,
        reason: checkpoint.reason ?? '',
        commit: checkpoint.commit,
        ref: checkpoint.ref,
        branch: checkpoint.branch ?? null,
        files: JSON.stringify(checkpoint.files ?? []),
        fileCount: checkpoint.fileCount,
        insertions: checkpoint.insertions,
        deletions: checkpoint.deletions,
        completedThrough: checkpoint.completedThrough,
        createdAt: checkpoint.createdAt,
      });
  }

  getTaskCheckpoint(id: string): TaskCheckpoint | null {
    const row = this.stmt('SELECT * FROM task_checkpoints WHERE id = ?').get(id);
    return row ? this.taskCheckpointRow(row) : null;
  }

  /** 最新在前。 */
  listTaskCheckpoints(taskId: string): TaskCheckpoint[] {
    const rows = this.stmt('SELECT * FROM task_checkpoints WHERE task_id = ? ORDER BY created_at DESC, rowid DESC')
      .all(taskId) as any[];
    return rows.map((r) => this.taskCheckpointRow(r));
  }

  // ------------------------------------------------------------------ 2.1 任务事件流
  private taskEventRow(row: any): TaskEvent {
    return {
      id: row.id,
      taskId: row.task_id,
      seq: Number(row.seq),
      type: row.type as TaskEventType,
      phase: (row.phase as TaskEventPhase) || 'system',
      actorKind: row.actor_kind,
      actorName: row.actor_name ?? '',
      title: row.title ?? '',
      detail: row.detail ?? '',
      status: row.status ?? 'info',
      parentId: row.parent_id ?? null,
      runId: row.run_id ?? null,
      startedAt: Number(row.started_at),
      endedAt: row.ended_at === null || row.ended_at === undefined ? null : Number(row.ended_at),
      artifactId: row.artifact_id ?? null,
      payload: parseJson<Record<string, any>>(row.payload, {}),
    };
  }

  /** 每任务人工介入次数与计划编辑标记（一次聚合查询，产品度量不再逐任务扫事件/投影）。 */
  getTaskEventEngagementStats(): Map<string, { human: number; edited: boolean }> {
    const rows = this.stmt(
        `SELECT task_id,
           COUNT(*) AS human
         FROM task_events WHERE actor_kind = 'user' AND type IN
           ('user_message','plan_edited','plan_regenerated','plan_approved','rework_requested','approval_decided','instruction_added','accepted','paused','resumed')
         GROUP BY task_id`
      )
      .all() as Array<{ task_id: string; human: number | null }>;
    const editedRows = this.stmt("SELECT DISTINCT task_id FROM task_events WHERE type = 'plan_edited'").all() as Array<{
      task_id: string;
    }>;
    const stats = new Map<string, { human: number; edited: boolean }>();
    for (const r of rows) stats.set(r.task_id, { human: Number(r.human) || 0, edited: false });
    for (const r of editedRows) {
      const current = stats.get(r.task_id);
      if (current) current.edited = true;
      else stats.set(r.task_id, { human: 0, edited: true });
    }
    return stats;
  }

  listTaskEvents(taskId: string, afterSeq = 0): TaskEvent[] {
    const rows = this.stmt('SELECT * FROM task_events WHERE task_id = ? AND seq > ? ORDER BY seq ASC')
      .all(taskId, afterSeq) as any[];
    return rows.map((r) => this.taskEventRow(r));
  }

  /** 批量读取多个任务的事件流（每组 seq 升序），替代按任务循环查询的 N+1。 */
  listTaskEventsForTasks(taskIds: string[]): Map<string, TaskEvent[]> {
    const out = new Map<string, TaskEvent[]>();
    for (const chunk of this.idChunks(taskIds)) {
      const marks = chunk.map(() => '?').join(',');
      const rows = this.stmt(`SELECT * FROM task_events WHERE task_id IN (${marks}) ORDER BY task_id ASC, seq ASC`).all(...chunk) as any[];
      for (const row of rows) {
        const list = out.get(row.task_id) ?? [];
        list.push(this.taskEventRow(row));
        out.set(row.task_id, list);
      }
    }
    return out;
  }

  /** 仅取指定类型的事件摘要字段（不解析 payload），每组 seq 升序；供只要少量事件类型的派生读使用。 */
  listTaskEventBriefsForTasks(taskIds: string[], types: string[]): Map<string, TaskEventBrief[]> {
    const out = new Map<string, TaskEventBrief[]>();
    if (taskIds.length === 0 || types.length === 0) return out;
    for (const chunk of this.idChunks(taskIds)) {
      const idMarks = chunk.map(() => '?').join(',');
      const typeMarks = types.map(() => '?').join(',');
      const rows = this.stmt(
        `SELECT task_id, type, status, detail, title, started_at FROM task_events WHERE task_id IN (${idMarks}) AND type IN (${typeMarks}) ORDER BY task_id ASC, seq ASC`
      ).all(...chunk, ...types) as any[];
      for (const row of rows) {
        const list = out.get(row.task_id) ?? [];
        list.push({
          taskId: row.task_id,
          type: row.type as TaskEvent['type'],
          status: (row.status ?? 'info') as TaskEvent['status'],
          detail: row.detail ?? '',
          title: row.title ?? '',
          startedAt: Number(row.started_at),
        });
        out.set(row.task_id, list);
      }
    }
    return out;
  }

  /** 每个任务最后一条事件的 started_at（一次 GROUP BY 聚合），供派生读计算完成时间，无需加载全部事件行。 */
  getTaskEventLastAtForTasks(taskIds: string[]): Map<string, number> {
    const out = new Map<string, number>();
    if (taskIds.length === 0) return out;
    for (const chunk of this.idChunks(taskIds)) {
      const marks = chunk.map(() => '?').join(',');
      const rows = this.stmt(
        `SELECT task_id, MAX(started_at) AS last_at FROM task_events WHERE task_id IN (${marks}) GROUP BY task_id`
      ).all(...chunk) as Array<{ task_id: string; last_at: number | null }>;
      for (const row of rows) {
        if (row.last_at !== null && row.last_at !== undefined && Number.isFinite(Number(row.last_at))) {
          out.set(row.task_id, Number(row.last_at));
        }
      }
    }
    return out;
  }

  listRecentTaskEvents(types: string[], limit = 30): Array<TaskEvent & { taskTitle: string }> {
    if (types.length === 0) return [];
    // 按 type 各取最近 limit 条再归并：命中 (type, started_at DESC) 索引，避免对全部事件做过滤排序。
    const rows: any[] = [];
    for (const type of types) {
      rows.push(
        ...(this.stmt(
          `SELECT e.*, COALESCE((SELECT title FROM sessions s WHERE s.id = e.task_id), '') AS task_title, e.rowid AS event_rowid
           FROM task_events e WHERE e.type = ? ORDER BY e.started_at DESC, e.rowid DESC LIMIT ?`
        ).all(type, limit) as any[])
      );
    }
    rows.sort((a, b) => Number(b.started_at) - Number(a.started_at) || Number(b.event_rowid) - Number(a.event_rowid));
    return rows.slice(0, limit).map((r) => ({ ...this.taskEventRow(r), taskTitle: r.task_title ?? '' }));
  }

  insertTaskEvent(event: Omit<TaskEvent, 'seq'> & { seq?: number }): TaskEvent {
    const seq =
      event.seq ??
      Number(
        (this.stmt('SELECT COALESCE(MAX(seq), 0) AS m FROM task_events WHERE task_id = ?').get(event.taskId) as {
          m: number;
        }).m
      ) + 1;
    this.stmt(
        `INSERT INTO task_events (id, task_id, seq, type, phase, actor_kind, actor_name, title, detail, status, parent_id, run_id, started_at, ended_at, artifact_id, payload)
         VALUES (@id, @taskId, @seq, @type, @phase, @actorKind, @actorName, @title, @detail, @status, @parentId, @runId, @startedAt, @endedAt, @artifactId, @payload)`
      )
      .run({
        ...event,
        seq,
        phase: event.phase ?? 'system',
        actorName: event.actorName ?? '',
        detail: event.detail ?? '',
        parentId: event.parentId ?? null,
        runId: event.runId ?? null,
        endedAt: event.endedAt ?? null,
        artifactId: event.artifactId ?? null,
        payload: JSON.stringify(event.payload ?? {}),
      });
    return { ...event, seq, phase: event.phase ?? 'system' } as TaskEvent;
  }

  // ------------------------------------------------------------------ 2.1 计划修订记录
  private planRevisionRow(row: any): PlanRevision {
    return {
      id: row.id,
      taskId: row.task_id,
      version: Number(row.version) || 1,
      kind: row.kind,
      summary: row.summary ?? '',
      steps: parseJson<PlanRevision['steps']>(row.steps, []),
      comment: row.comment ?? '',
      createdAt: Number(row.created_at),
    };
  }

  insertPlanRevision(rev: PlanRevision): void {
    this.stmt(
        `INSERT INTO plan_revisions (id, task_id, version, kind, summary, steps, comment, created_at)
         VALUES (@id, @taskId, @version, @kind, @summary, @steps, @comment, @createdAt)`
      )
      .run({ ...rev, steps: JSON.stringify(rev.steps ?? []) });
  }

  listPlanRevisions(taskId: string): PlanRevision[] {
    const rows = this.stmt('SELECT * FROM plan_revisions WHERE task_id = ? ORDER BY created_at ASC, rowid ASC')
      .all(taskId) as any[];
    return rows.map((r) => this.planRevisionRow(r));
  }

  // ------------------------------------------------------------------ 2.1 追加指令（任务运行中的用户纠偏）
  private instructionRow(row: any): TaskInstruction {
    return {
      id: row.id,
      taskId: row.task_id,
      content: row.content,
      status: row.status,
      createdAt: Number(row.created_at),
      appliedAt: row.applied_at === null || row.applied_at === undefined ? null : Number(row.applied_at),
    };
  }

  insertInstruction(instruction: TaskInstruction): void {
    this.stmt(
        `INSERT INTO task_instructions (id, task_id, content, status, created_at, applied_at)
         VALUES (@id, @taskId, @content, @status, @createdAt, @appliedAt)`
      )
      .run({ ...instruction, appliedAt: instruction.appliedAt ?? null });
  }

  listInstructions(taskId: string): TaskInstruction[] {
    const rows = this.stmt('SELECT * FROM task_instructions WHERE task_id = ? ORDER BY created_at ASC, rowid ASC')
      .all(taskId) as any[];
    return rows.map((r) => this.instructionRow(r));
  }

  /** 批量读取多个任务的追加指令（每组 created_at, rowid 升序）。 */
  listInstructionsForTasks(taskIds: string[]): Map<string, TaskInstruction[]> {
    const out = new Map<string, TaskInstruction[]>();
    for (const chunk of this.idChunks(taskIds)) {
      const marks = chunk.map(() => '?').join(',');
      const rows = this.stmt(`SELECT * FROM task_instructions WHERE task_id IN (${marks}) ORDER BY task_id ASC, created_at ASC, rowid ASC`).all(...chunk) as any[];
      for (const row of rows) {
        const list = out.get(row.task_id) ?? [];
        list.push(this.instructionRow(row));
        out.set(row.task_id, list);
      }
    }
    return out;
  }

  pendingInstructions(taskId: string): TaskInstruction[] {
    const rows = this.stmt("SELECT * FROM task_instructions WHERE task_id = ? AND status = 'pending' ORDER BY created_at ASC, rowid ASC")
      .all(taskId) as any[];
    return rows.map((r) => this.instructionRow(r));
  }

  updateInstruction(id: string, patch: Partial<TaskInstruction>): TaskInstruction | null {
    const row = this.stmt('SELECT * FROM task_instructions WHERE id = ?').get(id) as any;
    if (!row) return null;
    const next = { ...this.instructionRow(row), ...patch, id };
    this.stmt('UPDATE task_instructions SET status = @status, applied_at = @appliedAt WHERE id = @id')
      .run({ id: next.id, status: next.status, appliedAt: next.appliedAt ?? null });
    return next;
  }

  // ------------------------------------------------------------------ 2.1 动作审批
  private approvalRow(row: any): ApprovalRequest {
    const approval: ApprovalRequest = {
      id: row.id,
      taskId: row.task_id ?? null,
      sessionId: row.session_id,
      runId: row.run_id ?? null,
      agentName: row.agent_name ?? '',
      toolName: row.tool_name,
      actionKey: row.action_key,
      category: row.category,
      title: row.title ?? '',
      detail: row.detail ?? '',
      target: row.target ?? '',
      effect: row.effect ?? '',
      risk: row.risk,
      rationale: row.rationale ?? null,
      status: row.status,
      decisionNote: row.decision_note ?? '',
      createdAt: Number(row.created_at),
      decidedAt: row.decided_at === null || row.decided_at === undefined ? null : Number(row.decided_at),
    };
    if (row.session_title !== undefined) approval.sessionTitle = row.session_title ?? '';
    if (row.task_title !== undefined) approval.taskTitle = row.task_title ?? '';
    return approval;
  }

  insertApproval(approval: ApprovalRequest): void {
    this.stmt(
        `INSERT INTO approvals (id, task_id, session_id, run_id, agent_name, tool_name, action_key, category, title, detail, target, effect, risk, rationale, status, decision_note, created_at, decided_at)
         VALUES (@id, @taskId, @sessionId, @runId, @agentName, @toolName, @actionKey, @category, @title, @detail, @target, @effect, @risk, @rationale, @status, @decisionNote, @createdAt, @decidedAt)`
      )
      .run({
        ...approval,
        taskId: approval.taskId ?? null,
        runId: approval.runId ?? null,
        decidedAt: approval.decidedAt ?? null,
        decisionNote: approval.decisionNote ?? '',
        rationale: approval.rationale ?? null,
      });
  }

  getApproval(id: string): ApprovalRequest | null {
    const row = this.stmt(
        `SELECT a.*, s.title AS session_title, t.title AS task_title FROM approvals a
         LEFT JOIN sessions s ON s.id = a.session_id LEFT JOIN sessions t ON t.id = a.task_id WHERE a.id = ?`
      )
      .get(id) as any;
    return row ? this.approvalRow(row) : null;
  }

  listApprovals(filter: { status?: ApprovalStatus; taskId?: string; sessionId?: string; limit?: number } = {}): ApprovalRequest[] {
    const where: string[] = [];
    const params: any[] = [];
    if (filter.status) {
      where.push('a.status = ?');
      params.push(filter.status);
    }
    if (filter.taskId) {
      where.push('a.task_id = ?');
      params.push(filter.taskId);
    }
    if (filter.sessionId) {
      where.push('a.session_id = ?');
      params.push(filter.sessionId);
    }
    const limit = Math.min(Math.max(filter.limit ?? 100, 1), 500);
    const rows = this.stmt(
        `SELECT a.*, s.title AS session_title, t.title AS task_title FROM approvals a
         LEFT JOIN sessions s ON s.id = a.session_id LEFT JOIN sessions t ON t.id = a.task_id
         ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
         ORDER BY a.created_at DESC, a.rowid DESC LIMIT ?`
      )
      .all(...params, limit) as any[];
    return rows.map((r) => this.approvalRow(r));
  }

  countPendingApprovals(taskId: string): number {
    const row = this.stmt("SELECT COUNT(*) AS c FROM approvals WHERE status = 'pending' AND task_id = ?")
      .get(taskId) as { c: number };
    return Number(row.c) || 0;
  }

  /** 批量按任务读取审批（每任务按 created_at DESC, rowid DESC 取前 limit 条），替代可靠性总览里的 N+1。 */
  listApprovalsForTasks(taskIds: string[], limitPerTask = 200): Map<string, ApprovalRequest[]> {
    const out = new Map<string, ApprovalRequest[]>();
    const capped = Math.max(1, Math.min(500, Math.trunc(limitPerTask) || 200));
    for (const chunk of this.idChunks(taskIds)) {
      const marks = chunk.map(() => '?').join(',');
      const rows = this.stmt(
        `SELECT a.*, s.title AS session_title, t.title AS task_title FROM approvals a
         LEFT JOIN sessions s ON s.id = a.session_id LEFT JOIN sessions t ON t.id = a.task_id
         WHERE a.task_id IN (${marks}) ORDER BY a.task_id ASC, a.created_at DESC, a.rowid DESC`
      ).all(...chunk) as any[];
      for (const row of rows) {
        const list = out.get(row.task_id) ?? [];
        if (list.length < capped) list.push(this.approvalRow(row));
        out.set(row.task_id, list);
      }
    }
    return out;
  }

  /** 一次统计所有任务的待审批数量（任务列表、收件箱与计划状态判定共用）。 */
  countPendingApprovalsByTask(): Map<string, number> {
    const rows = this.stmt("SELECT task_id, COUNT(*) AS c FROM approvals WHERE status = 'pending' AND task_id IS NOT NULL GROUP BY task_id")
      .all() as Array<{ task_id: string; c: number }>;
    return new Map(rows.map((r) => [r.task_id, Number(r.c) || 0]));
  }

  updateApproval(
    id: string,
    patch: { status: ApprovalStatus; decisionNote?: string; decidedAt?: number | null }
  ): ApprovalRequest | null {
    this.stmt('UPDATE approvals SET status = @status, decision_note = @decisionNote, decided_at = @decidedAt WHERE id = @id')
      .run({
        id,
        status: patch.status,
        decisionNote: patch.decisionNote ?? '',
        decidedAt: patch.decidedAt ?? null,
      });
    return this.getApproval(id);
  }

  /** 进程重启后，上一个进程遗留的 pending 审批不会再有人处理：标记为过期，收件箱不再显示。 */
  expireStaleApprovals(now = Date.now()): number {
    const info = this.stmt("UPDATE approvals SET status = 'expired', decided_at = ?, decision_note = '服务重启，请求已过期' WHERE status = 'pending'")
      .run(now);
    return Number(info.changes) || 0;
  }

  // ------------------------------------------------------------------ 4.0 Agent 结构化提问 / Diff 行内批注
  private questionRow(row: any): AgentQuestion {
    const parseList = (value: any): string[] => {
      try {
        const parsed = JSON.parse(String(value ?? '[]'));
        return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
      } catch {
        return [];
      }
    };
    const question: AgentQuestion = {
      id: row.id,
      taskId: row.task_id ?? null,
      sessionId: row.session_id,
      runId: row.run_id ?? null,
      agentName: row.agent_name ?? '',
      title: row.title ?? '',
      detail: row.detail ?? '',
      options: parseList(row.options),
      allowMultiple: !!row.allow_multiple,
      allowFreeText: !!row.allow_free_text,
      status: row.status,
      selected: parseList(row.selected),
      answerText: row.answer_text ?? '',
      createdAt: Number(row.created_at),
      answeredAt: row.answered_at === null || row.answered_at === undefined ? null : Number(row.answered_at),
    };
    if (row.session_title !== undefined) question.sessionTitle = row.session_title ?? '';
    if (row.task_title !== undefined) question.taskTitle = row.task_title ?? '';
    return question;
  }

  insertQuestion(question: AgentQuestion): void {
    this.stmt(
        `INSERT INTO agent_questions (id, task_id, session_id, run_id, agent_name, title, detail, options, allow_multiple, allow_free_text, status, selected, answer_text, created_at, answered_at)
         VALUES (@id, @taskId, @sessionId, @runId, @agentName, @title, @detail, @options, @allowMultiple, @allowFreeText, @status, @selected, @answerText, @createdAt, @answeredAt)`
      )
      .run({
        id: question.id,
        taskId: question.taskId ?? null,
        sessionId: question.sessionId,
        runId: question.runId ?? null,
        agentName: question.agentName ?? '',
        title: question.title,
        detail: question.detail ?? '',
        options: JSON.stringify(question.options ?? []),
        allowMultiple: question.allowMultiple ? 1 : 0,
        allowFreeText: question.allowFreeText ? 1 : 0,
        status: question.status,
        selected: JSON.stringify(question.selected ?? []),
        answerText: question.answerText ?? '',
        createdAt: question.createdAt,
        answeredAt: question.answeredAt ?? null,
      });
  }

  getQuestion(id: string): AgentQuestion | null {
    const row = this.stmt(
        `SELECT q.*, s.title AS session_title, t.title AS task_title FROM agent_questions q
         LEFT JOIN sessions s ON s.id = q.session_id LEFT JOIN sessions t ON t.id = q.task_id WHERE q.id = ?`
      )
      .get(id) as any;
    return row ? this.questionRow(row) : null;
  }

  listQuestions(
    filter: { status?: AgentQuestionStatus; taskId?: string; sessionId?: string; limit?: number } = {}
  ): AgentQuestion[] {
    const where: string[] = [];
    const params: any[] = [];
    if (filter.status) {
      where.push('q.status = ?');
      params.push(filter.status);
    }
    if (filter.taskId) {
      where.push('q.task_id = ?');
      params.push(filter.taskId);
    }
    if (filter.sessionId) {
      where.push('q.session_id = ?');
      params.push(filter.sessionId);
    }
    const limit = Math.min(Math.max(filter.limit ?? 100, 1), 500);
    const rows = this.stmt(
        `SELECT q.*, s.title AS session_title, t.title AS task_title FROM agent_questions q
         LEFT JOIN sessions s ON s.id = q.session_id LEFT JOIN sessions t ON t.id = q.task_id
         ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
         ORDER BY q.created_at DESC, q.rowid DESC LIMIT ?`
      )
      .all(...params, limit) as any[];
    return rows.map((r) => this.questionRow(r));
  }

  answerQuestion(
    id: string,
    patch: { status: 'answered' | 'cancelled'; selected?: string[]; answerText?: string; answeredAt?: number }
  ): AgentQuestion | null {
    this.stmt(
        "UPDATE agent_questions SET status = @status, selected = @selected, answer_text = @answerText, answered_at = @answeredAt WHERE id = @id AND status = 'pending'"
      )
      .run({
        id,
        status: patch.status,
        selected: JSON.stringify(patch.selected ?? []),
        answerText: patch.answerText ?? '',
        answeredAt: patch.answeredAt ?? null,
      });
    return this.getQuestion(id);
  }

  /** 进程重启后，上一个进程遗留的 pending 提问不会再有人处理：标记为已取消。 */
  expireStaleQuestions(now = Date.now()): number {
    const info = this.stmt(
        "UPDATE agent_questions SET status = 'cancelled', answer_text = '服务重启，问题已失效', answered_at = ? WHERE status = 'pending'"
      )
      .run(now);
    return Number(info.changes) || 0;
  }

  private reviewCommentRow(row: any): TaskReviewComment {
    return {
      id: row.id,
      taskId: row.task_id,
      filePath: row.file_path,
      lineNo: Number(row.line_no),
      side: row.side as ReviewCommentSide,
      lineText: row.line_text ?? '',
      body: row.body ?? '',
      status: row.status as ReviewCommentStatus,
      createdAt: Number(row.created_at),
      sentAt: row.sent_at === null || row.sent_at === undefined ? null : Number(row.sent_at),
    };
  }

  insertReviewComment(comment: TaskReviewComment): void {
    this.stmt(
        `INSERT INTO task_review_comments (id, task_id, file_path, line_no, side, line_text, body, status, created_at, sent_at)
         VALUES (@id, @taskId, @filePath, @lineNo, @side, @lineText, @body, @status, @createdAt, @sentAt)`
      )
      .run({
        id: comment.id,
        taskId: comment.taskId,
        filePath: comment.filePath,
        lineNo: comment.lineNo,
        side: comment.side,
        lineText: comment.lineText ?? '',
        body: comment.body,
        status: comment.status,
        createdAt: comment.createdAt,
        sentAt: comment.sentAt ?? null,
      });
  }

  getReviewComment(id: string): TaskReviewComment | null {
    const row = this.stmt('SELECT * FROM task_review_comments WHERE id = ?').get(id) as any;
    return row ? this.reviewCommentRow(row) : null;
  }

  listReviewComments(taskId: string, status?: ReviewCommentStatus): TaskReviewComment[] {
    const rows = status
      ? (this.stmt('SELECT * FROM task_review_comments WHERE task_id = ? AND status = ? ORDER BY created_at DESC, rowid DESC')
          .all(taskId, status) as any[])
      : (this.stmt('SELECT * FROM task_review_comments WHERE task_id = ? ORDER BY created_at DESC, rowid DESC')
          .all(taskId) as any[]);
    return rows.map((r) => this.reviewCommentRow(r));
  }

  /** 批量读取多个任务的批注（每组 created_at, rowid 降序）。 */
  listReviewCommentsForTasks(taskIds: string[]): Map<string, TaskReviewComment[]> {
    const out = new Map<string, TaskReviewComment[]>();
    for (const chunk of this.idChunks(taskIds)) {
      const marks = chunk.map(() => '?').join(',');
      const rows = this.stmt(`SELECT * FROM task_review_comments WHERE task_id IN (${marks}) ORDER BY task_id ASC, created_at DESC, rowid DESC`).all(...chunk) as any[];
      for (const row of rows) {
        const list = out.get(row.task_id) ?? [];
        list.push(this.reviewCommentRow(row));
        out.set(row.task_id, list);
      }
    }
    return out;
  }

  /** 只允许删除尚未发送的批注，已发送的保留为历史。 */
  deleteReviewComment(taskId: string, id: string): boolean {
    const info = this.stmt("DELETE FROM task_review_comments WHERE id = ? AND task_id = ? AND status = 'open'")
      .run(id, taskId);
    return (Number(info.changes) || 0) > 0;
  }

  markReviewCommentsSent(ids: string[], sentAt = Date.now()): number {
    if (ids.length === 0) return 0;
    const stmt = this.stmt("UPDATE task_review_comments SET status = 'sent', sent_at = ? WHERE id = ? AND status = 'open'");
    const tx = this.db.transaction((list: string[]) => {
      let count = 0;
      for (const id of list) count += Number(stmt.run(sentAt, id).changes) || 0;
      return count;
    });
    return tx(ids);
  }

  // ------------------------------------------------------------------ 2.1 对话转任务
  promoteChatToTask(
    id: string,
    opts: {
      boardId: string;
      agentId: string;
      agentName: string;
      agentIcon: string;
      agentColor: string;
      taskStatus: TaskStatus;
      autoFlow: boolean;
      title: string;
      description: string;
      statusChangedAt: number;
    }
  ): SessionRow | null {
    const tx = this.db.transaction(() => {
      const current = this.getSessionRow(id);
      if (!current || current.kind !== 'chat') return null;
      const order = this.nextTaskOrder(opts.taskStatus);
      this.stmt(
          `UPDATE sessions SET kind = 'task', agent_id = @agentId, agent_name = @agentName, agent_icon = @agentIcon, agent_color = @agentColor,
             board_id = @boardId, auto_flow = @autoFlow, task_status = @taskStatus, task_order = @order, status_changed_at = @statusChangedAt,
             title = @title, description = @description, updated_at = @statusChangedAt WHERE id = @id`
        )
        .run({ ...opts, autoFlow: opts.autoFlow ? 1 : 0, order, id });
      this.stmt('INSERT INTO task_status_history (session_id, from_status, to_status, changed_at) VALUES (?, NULL, ?, ?)')
        .run(id, opts.taskStatus, opts.statusChangedAt);
      return this.getSessionRow(id);
    });
    return tx();
  }

  // ------------------------------------------------------------------ 2.2 上下文压缩
  getSessionContext(sessionId: string): StoredSessionContext | null {
    const row = this.stmt('SELECT * FROM session_contexts WHERE session_id = ?').get(sessionId) as any;
    if (!row) return null;
    return {
      sessionId: row.session_id,
      summary: row.summary ?? '',
      summaryTokens: Number(row.summary_tokens) || 0,
      cutoffMessageId: row.cutoff_message_id ?? null,
      cutoffPosition: Number(row.cutoff_position) || 0,
      compactions: Number(row.compactions) || 0,
      tokensSaved: Number(row.tokens_saved) || 0,
      lastModel: row.last_model ?? '',
      updatedAt: Number(row.updated_at) || 0,
    };
  }

  listSessionContexts(): StoredSessionContext[] {
    const rows = this.stmt('SELECT * FROM session_contexts ORDER BY updated_at DESC').all() as any[];
    return rows.map((row) => ({
      sessionId: row.session_id,
      summary: row.summary ?? '',
      summaryTokens: Number(row.summary_tokens) || 0,
      cutoffMessageId: row.cutoff_message_id ?? null,
      cutoffPosition: Number(row.cutoff_position) || 0,
      compactions: Number(row.compactions) || 0,
      tokensSaved: Number(row.tokens_saved) || 0,
      lastModel: row.last_model ?? '',
      updatedAt: Number(row.updated_at) || 0,
    }));
  }

  upsertSessionContext(sessionId: string, patch: Partial<Omit<StoredSessionContext, 'sessionId'>>): StoredSessionContext {
    const cur = this.getSessionContext(sessionId);
    const next: StoredSessionContext = {
      sessionId,
      summary: patch.summary ?? cur?.summary ?? '',
      summaryTokens: patch.summaryTokens ?? cur?.summaryTokens ?? 0,
      cutoffMessageId: patch.cutoffMessageId !== undefined ? patch.cutoffMessageId : cur?.cutoffMessageId ?? null,
      cutoffPosition: patch.cutoffPosition ?? cur?.cutoffPosition ?? 0,
      compactions: patch.compactions ?? cur?.compactions ?? 0,
      tokensSaved: patch.tokensSaved ?? cur?.tokensSaved ?? 0,
      lastModel: patch.lastModel ?? cur?.lastModel ?? '',
      updatedAt: patch.updatedAt ?? Date.now(),
    };
    this.stmt(
        `INSERT INTO session_contexts (session_id, summary, summary_tokens, cutoff_message_id, cutoff_position, compactions, tokens_saved, last_model, updated_at)
         VALUES (@sessionId, @summary, @summaryTokens, @cutoffMessageId, @cutoffPosition, @compactions, @tokensSaved, @lastModel, @updatedAt)
         ON CONFLICT(session_id) DO UPDATE SET summary=excluded.summary, summary_tokens=excluded.summary_tokens,
           cutoff_message_id=excluded.cutoff_message_id, cutoff_position=excluded.cutoff_position,
           compactions=excluded.compactions, tokens_saved=excluded.tokens_saved, last_model=excluded.last_model, updated_at=excluded.updated_at`
      )
      .run(next);
    return next;
  }

  deleteSessionContext(sessionId: string): void {
    this.stmt('DELETE FROM session_contexts WHERE session_id = ?').run(sessionId);
  }

  insertCompaction(rec: StoredCompaction): void {
    this.stmt(
        `INSERT INTO compactions (id, session_id, mode, model, tokens_before, tokens_after, saved_tokens, summarized_messages, kept_messages, summary, duration_ms, created_at)
         VALUES (@id, @sessionId, @mode, @model, @tokensBefore, @tokensAfter, @savedTokens, @summarizedMessages, @keptMessages, @summary, @durationMs, @createdAt)`
      )
      .run(rec);
  }

  listCompactions(sessionId: string, limit = 50): StoredCompaction[] {
    const rows = this.stmt('SELECT * FROM compactions WHERE session_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?')
      .all(sessionId, Math.min(Math.max(limit, 1), 500)) as any[];
    return rows.map((row) => ({
      id: row.id,
      sessionId: row.session_id,
      mode: row.mode,
      model: row.model,
      tokensBefore: Number(row.tokens_before) || 0,
      tokensAfter: Number(row.tokens_after) || 0,
      savedTokens: Number(row.saved_tokens) || 0,
      summarizedMessages: Number(row.summarized_messages) || 0,
      keptMessages: Number(row.kept_messages) || 0,
      summary: row.summary ?? '',
      durationMs: Number(row.duration_ms) || 0,
      createdAt: Number(row.created_at) || 0,
    }));
  }

  /** 批量统计多个会话的压缩次数（每会话上限与 listCompactions(sessionId, 500) 对齐）。 */
  countCompactionsBySessions(sessionIds: string[]): Map<string, number> {
    const out = new Map<string, number>();
    for (const chunk of this.idChunks(sessionIds)) {
      const marks = chunk.map(() => '?').join(',');
      const rows = this.stmt(`SELECT session_id, COUNT(*) AS c FROM compactions WHERE session_id IN (${marks}) GROUP BY session_id`).all(...chunk) as Array<{ session_id: string; c: number }>;
      for (const row of rows) out.set(row.session_id, Math.min(500, Number(row.c) || 0));
    }
    return out;
  }

  // ------------------------------------------------------------------ 2.2 ACP 模型主动压缩（billion-context 兼容语义）

  /**
   * 为会话内每个实际发给模型的消息片段分配稳定的 mNNNNN 引用标签。
   * parts 按消息顺序传入；已分配过的片段复用原 ref_no，新片段在会话内递增编号。
   * 返回与入参等长的 ref_no 数组。
   */
  ensureAcpMessageRefs(
    sessionId: string,
    parts: Array<{ messageId: string; partIndex: number; partCount: number; tokens: number }>,
    now = Date.now()
  ): number[] {
    if (!parts.length) return [];
    const existingRows = this.listAcpRefs(sessionId);
    const byKey = new Map<string, StoredAcpRef>();
    for (const r of existingRows) byKey.set(`${r.messageId}:${r.partIndex}`, r);
    let maxRef = 0;
    for (const r of existingRows) if (r.refNo > maxRef) maxRef = r.refNo;
    const out: number[] = [];
    const inserted = new Set<string>();
    const tx = this.db.transaction(() => {
      for (const p of parts) {
        const key = `${p.messageId}:${p.partIndex}`;
        const existing = byKey.get(key);
        if (existing) {
          out.push(existing.refNo);
          // 片段总数/估算 token 可能随消息补全而变化，但 ref_no 必须保持稳定。
          if (existing.partCount !== p.partCount || existing.tokens !== p.tokens) {
            this.stmt('UPDATE acp_message_refs SET part_count = ?, tokens = ? WHERE session_id = ? AND message_id = ? AND part_index = ?')
              .run(p.partCount, p.tokens, sessionId, p.messageId, p.partIndex);
          }
          continue;
        }
        if (inserted.has(key)) {
          // 同一片段在一次调用中重复出现时复用刚分配的编号。
          out.push(maxRef);
          continue;
        }
        maxRef += 1;
        inserted.add(key);
        this.stmt(
            'INSERT INTO acp_message_refs (session_id, message_id, part_index, part_count, ref_no, tokens, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
          )
          .run(sessionId, p.messageId, p.partIndex, p.partCount, maxRef, p.tokens, now);
        out.push(maxRef);
      }
    });
    tx();
    return out;
  }

  listAcpRefs(sessionId: string): StoredAcpRef[] {
    const rows = this.stmt('SELECT * FROM acp_message_refs WHERE session_id = ? ORDER BY ref_no ASC').all(sessionId) as any[];
    return rows.map((row) => ({
      sessionId: row.session_id,
      messageId: row.message_id,
      partIndex: Number(row.part_index) || 0,
      partCount: Number(row.part_count) || 1,
      refNo: Number(row.ref_no) || 0,
      tokens: Number(row.tokens) || 0,
      createdAt: Number(row.created_at) || 0,
    }));
  }

  deleteAcpRefForMessage(sessionId: string, messageId: string): void {
    this.stmt('DELETE FROM acp_message_refs WHERE session_id = ? AND message_id = ?').run(sessionId, messageId);
  }

  private acpBlockRow(row: any): StoredAcpBlock {
    return {
      sessionId: row.session_id,
      seq: Number(row.seq) || 0,
      topic: row.topic ?? '',
      summary: row.summary ?? '',
      tier: Number(row.tier) || 1,
      active: Number(row.active) !== 0,
      startRef: Number(row.start_ref) || 0,
      endRef: Number(row.end_ref) || 0,
      tokensBefore: Number(row.tokens_before) || 0,
      tokensAfter: Number(row.tokens_after) || 0,
      createdAt: Number(row.created_at) || 0,
      updatedAt: Number(row.updated_at) || 0,
      restoredAt: row.restored_at == null ? null : Number(row.restored_at) || 0,
    };
  }

  listAcpBlocks(sessionId: string): StoredAcpBlock[] {
    const rows = this.stmt('SELECT * FROM acp_blocks WHERE session_id = ? ORDER BY seq ASC').all(sessionId) as any[];
    return rows.map((row) => this.acpBlockRow(row));
  }

  getAcpBlock(sessionId: string, seq: number): StoredAcpBlock | null {
    const row = this.stmt('SELECT * FROM acp_blocks WHERE session_id = ? AND seq = ?').get(sessionId, seq) as any;
    return row ? this.acpBlockRow(row) : null;
  }

  insertAcpBlocks(
    sessionId: string,
    inputs: Array<{
      topic: string;
      summary: string;
      tier?: number;
      active?: boolean;
      startRef: number;
      endRef: number;
      tokensBefore: number;
      tokensAfter: number;
    }>,
    now = Date.now()
  ): StoredAcpBlock[] {
    const created: StoredAcpBlock[] = [];
    const tx = this.db.transaction(() => {
      const row = this.stmt('SELECT COALESCE(MAX(seq), 0) AS m FROM acp_blocks WHERE session_id = ?').get(sessionId) as { m: number };
      let nextSeq = Number(row?.m) || 0;
      for (const input of inputs) {
        nextSeq += 1;
        const block: StoredAcpBlock = {
          sessionId,
          seq: nextSeq,
          topic: input.topic,
          summary: input.summary,
          tier: input.tier ?? 1,
          active: input.active ?? true,
          startRef: input.startRef,
          endRef: input.endRef,
          tokensBefore: input.tokensBefore,
          tokensAfter: input.tokensAfter,
          createdAt: now,
          updatedAt: now,
          restoredAt: null,
        };
        this.stmt(
            `INSERT INTO acp_blocks (session_id, seq, topic, summary, tier, active, start_ref, end_ref, tokens_before, tokens_after, created_at, updated_at, restored_at)
             VALUES (@sessionId, @seq, @topic, @summary, @tier, @active, @startRef, @endRef, @tokensBefore, @tokensAfter, @createdAt, @updatedAt, @restoredAt)`
          )
          .run({
            sessionId,
            seq: block.seq,
            topic: block.topic,
            summary: block.summary,
            tier: block.tier,
            active: block.active ? 1 : 0,
            startRef: block.startRef,
            endRef: block.endRef,
            tokensBefore: block.tokensBefore,
            tokensAfter: block.tokensAfter,
            createdAt: block.createdAt,
            updatedAt: block.updatedAt,
            restoredAt: null,
          });
        created.push(block);
      }
    });
    tx();
    return created;
  }

  updateAcpBlock(
    sessionId: string,
    seq: number,
    patch: Partial<Pick<StoredAcpBlock, 'topic' | 'summary' | 'tier' | 'active' | 'tokensAfter' | 'restoredAt'>>,
    now = Date.now()
  ): StoredAcpBlock | null {
    const cur = this.getAcpBlock(sessionId, seq);
    if (!cur) return null;
    const next: StoredAcpBlock = {
      ...cur,
      topic: patch.topic ?? cur.topic,
      summary: patch.summary ?? cur.summary,
      tier: patch.tier ?? cur.tier,
      active: patch.active !== undefined ? patch.active : cur.active,
      tokensAfter: patch.tokensAfter ?? cur.tokensAfter,
      restoredAt: patch.restoredAt !== undefined ? patch.restoredAt : cur.restoredAt,
      updatedAt: now,
    };
    this.stmt(
        `UPDATE acp_blocks SET topic = @topic, summary = @summary, tier = @tier, active = @active,
           tokens_after = @tokensAfter, restored_at = @restoredAt, updated_at = @updatedAt
         WHERE session_id = @sessionId AND seq = @seq`
      )
      .run({
        sessionId,
        seq,
        topic: next.topic,
        summary: next.summary,
        tier: next.tier,
        active: next.active ? 1 : 0,
        tokensAfter: next.tokensAfter,
        restoredAt: next.restoredAt,
        updatedAt: next.updatedAt,
      });
    return next;
  }

  /** 恢复全部活跃块（摘要重置入口）；返回被恢复的块数。 */
  deactivateAllAcpBlocks(sessionId: string, now = Date.now()): number {
    const info = this.stmt('UPDATE acp_blocks SET active = 0, restored_at = ?, updated_at = ? WHERE session_id = ? AND active = 1')
      .run(now, now, sessionId);
    return Number(info.changes) || 0;
  }

  // ------------------------------------------------------------------ 2.2 用量账本
  insertUsage(rec: UsageInsert): void {
    this.stmt(
        `INSERT INTO model_usage (id, session_id, run_id, task_id, agent_id, config_id, provider, model, protocol, prompt_tokens, completion_tokens, total_tokens, cached_tokens, cache_write_tokens, reasoning_tokens, cost_usd, priced, pricing_source, source, created_at)
         VALUES (@id, @sessionId, @runId, @taskId, @agentId, @configId, @provider, @model, @protocol, @promptTokens, @completionTokens, @totalTokens, @cachedTokens, @cacheWriteTokens, @reasoningTokens, @costUsd, @priced, @pricingSource, @source, @createdAt)`
      )
      .run({
        id: rec.id,
        sessionId: rec.sessionId ?? null,
        runId: rec.runId ?? null,
        taskId: rec.taskId ?? null,
        agentId: rec.agentId ?? null,
        configId: rec.configId ?? null,
        provider: rec.provider,
        model: rec.model,
        protocol: rec.protocol,
        promptTokens: rec.promptTokens,
        completionTokens: rec.completionTokens,
        totalTokens: rec.totalTokens,
        cachedTokens: rec.cachedTokens,
        cacheWriteTokens: Math.max(0, Math.round(Number(rec.cacheWriteTokens) || 0)),
        reasoningTokens: rec.reasoningTokens,
        costUsd: rec.costUsd,
        priced: rec.priced ? 1 : 0,
        pricingSource: rec.pricingSource ?? (rec.priced ? 'explicit' : 'unknown'),
        source: rec.source,
        createdAt: rec.createdAt,
      });
  }

  private usageRow(row: any): StoredUsage {
    return {
      id: row.id,
      sessionId: row.session_id ?? null,
      runId: row.run_id ?? null,
      taskId: row.task_id ?? null,
      agentId: row.agent_id ?? null,
      configId: row.config_id ?? null,
      provider: row.provider ?? '',
      model: row.model ?? '',
      protocol: row.protocol ?? 'openai',
      promptTokens: Number(row.prompt_tokens) || 0,
      completionTokens: Number(row.completion_tokens) || 0,
      totalTokens: Number(row.total_tokens) || 0,
      cachedTokens: Number(row.cached_tokens) || 0,
      cacheWriteTokens: Number(row.cache_write_tokens) || 0,
      reasoningTokens: Number(row.reasoning_tokens) || 0,
      costUsd: Number(row.cost_usd) || 0,
      priced: !!row.priced,
      pricingSource: row.pricing_source || (row.priced ? 'explicit' : 'unknown'),
      source: row.source ?? 'chat',
      createdAt: Number(row.created_at) || 0,
    };
  }

  listUsageSince(since: number, limit = 20000): StoredUsage[] {
    const rows = this.stmt('SELECT * FROM model_usage WHERE created_at >= ? ORDER BY created_at DESC LIMIT ?').all(since, limit) as any[];
    return rows.map((r) => this.usageRow(r));
  }

  /** 某任务（含其规划、步骤与验收子运行）的全部用量记录，用于任务级成本护栏。 */
  listUsageByTask(taskId: string): StoredUsage[] {
    const rows = this.stmt('SELECT * FROM model_usage WHERE task_id = ? ORDER BY created_at ASC').all(taskId) as any[];
    return rows.map((r) => this.usageRow(r));
  }

  /** 批量读取多个任务的用量（每组 created_at 升序），用于自我迭代样本与可靠性聚合。 */
  listUsageByTasks(taskIds: string[]): Map<string, StoredUsage[]> {
    const out = new Map<string, StoredUsage[]>();
    for (const chunk of this.idChunks(taskIds)) {
      const marks = chunk.map(() => '?').join(',');
      const rows = this.stmt(`SELECT * FROM model_usage WHERE task_id IN (${marks}) ORDER BY task_id ASC, created_at ASC`).all(...chunk) as any[];
      for (const row of rows) {
        const list = out.get(row.task_id) ?? [];
        list.push(this.usageRow(row));
        out.set(row.task_id, list);
      }
    }
    return out;
  }

  /** 某任务的用量记录 + 未归属任务但属于该任务的会话级用量，用于验收单汇总（避免全表扫描后内存过滤）。 */
  listUsageByTaskOrSession(taskId: string): StoredUsage[] {
    const rows = this.stmt(
      "SELECT * FROM model_usage WHERE task_id = ? OR (session_id = ? AND (task_id IS NULL OR task_id = '')) ORDER BY created_at ASC, rowid ASC"
    ).all(taskId, taskId) as any[];
    return rows.map((r) => this.usageRow(r));
  }

  /** 某会话的全部用量记录（按时间升序），用于会话级实时 token / 成本统计。 */
  listUsageBySession(sessionId: string, limit = 5000): StoredUsage[] {
    const rows = this.stmt('SELECT * FROM model_usage WHERE session_id = ? ORDER BY created_at ASC, rowid ASC LIMIT ?').all(sessionId, limit) as any[];
    return rows.map((r) => this.usageRow(r));
  }

  listRecentUsage(limit = 30): StoredUsage[] {
    const rows = this.stmt('SELECT * FROM model_usage ORDER BY created_at DESC, rowid DESC LIMIT ?').all(limit) as any[];
    return rows.map((r) => this.usageRow(r));
  }

  // ------------------------------------------------------------------ 2.2 长期记忆
  private memoryRow(row: any): MemoryRecord {
    return {
      id: row.id,
      content: row.content,
      scope: (row.scope || 'user') as MemoryScope,
      category: (row.category || 'fact') as MemoryCategory,
      tags: parseJson<string[]>(row.tags, []),
      pinned: !!row.pinned,
      enabled: !!row.enabled,
      source: row.source || 'manual',
      sourceRef: row.source_ref || '',
      confidence: Number(row.confidence ?? 1),
      sessionId: row.session_id ?? null,
      workspaceId: row.workspace_id ?? null,
      agentId: row.agent_id ?? null,
      createdAt: Number(row.created_at) || 0,
      updatedAt: Number(row.updated_at) || 0,
      lastUsedAt: row.last_used_at == null ? null : Number(row.last_used_at),
      useCount: Number(row.use_count) || 0,
    };
  }

  listMemories(
    filter: { scope?: MemoryScope; category?: string; enabled?: boolean; sessionId?: string; workspaceId?: string; agentId?: string; query?: string; limit?: number } = {}
  ): MemoryRecord[] {
    const where: string[] = [];
    const params: any[] = [];
    if (filter.scope) {
      where.push('scope = ?');
      params.push(filter.scope);
    }
    if (filter.category) {
      where.push('category = ?');
      params.push(filter.category);
    }
    if (filter.enabled !== undefined) {
      where.push('enabled = ?');
      params.push(filter.enabled ? 1 : 0);
    }
    if (filter.sessionId) {
      where.push('session_id = ?');
      params.push(filter.sessionId);
    }
    if (filter.workspaceId) {
      where.push('workspace_id = ?');
      params.push(filter.workspaceId);
    }
    if (filter.agentId) {
      where.push('agent_id = ?');
      params.push(filter.agentId);
    }
    if (filter.query) {
      // content 与 tags（JSON 文本）按 LIKE 模糊匹配；SQLite LIKE 对 ASCII 大小写不敏感，中文按原样命中。
      where.push('(content LIKE ? OR tags LIKE ?)');
      const like = `%${filter.query}%`;
      params.push(like, like);
    }
    const limit = Math.min(Math.max(filter.limit ?? 500, 1), 2000);
    const rows = this.stmt(`SELECT * FROM memories ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY pinned DESC, updated_at DESC, rowid DESC LIMIT ?`)
      .all(...params, limit) as any[];
    return rows.map((r) => this.memoryRow(r));
  }

  getMemory(id: string): MemoryRecord | null {
    const row = this.stmt('SELECT * FROM memories WHERE id = ?').get(id) as any;
    return row ? this.memoryRow(row) : null;
  }

  insertMemory(rec: MemoryRecord): void {
    this.stmt(
        `INSERT INTO memories (id, content, scope, category, tags, pinned, enabled, source, source_ref, confidence, session_id, workspace_id, agent_id, created_at, updated_at, last_used_at, use_count)
         VALUES (@id, @content, @scope, @category, @tags, @pinned, @enabled, @source, @sourceRef, @confidence, @sessionId, @workspaceId, @agentId, @createdAt, @updatedAt, @lastUsedAt, @useCount)`
      )
      .run({
        ...rec,
        tags: JSON.stringify(rec.tags ?? []),
        pinned: rec.pinned ? 1 : 0,
        enabled: rec.enabled ? 1 : 0,
        sourceRef: rec.sourceRef ?? '',
        sessionId: rec.sessionId ?? null,
        workspaceId: rec.workspaceId ?? null,
        agentId: rec.agentId ?? null,
        lastUsedAt: rec.lastUsedAt ?? null,
      });
  }

  updateMemory(
    id: string,
    patch: Partial<Pick<MemoryRecord, 'content' | 'scope' | 'category' | 'tags' | 'pinned' | 'enabled' | 'source' | 'sourceRef' | 'confidence' | 'sessionId' | 'workspaceId' | 'agentId' | 'lastUsedAt' | 'useCount'>> & { updatedAt?: number }
  ): MemoryRecord | null {
    const cur = this.getMemory(id);
    if (!cur) return null;
    const next: MemoryRecord = {
      ...cur,
      ...patch,
      tags: patch.tags ?? cur.tags,
      updatedAt: patch.updatedAt ?? Date.now(),
    };
    this.stmt(
        `UPDATE memories SET content=@content, scope=@scope, category=@category, tags=@tags, pinned=@pinned, enabled=@enabled,
           source=@source, source_ref=@sourceRef, confidence=@confidence, session_id=@sessionId, workspace_id=@workspaceId, agent_id=@agentId, updated_at=@updatedAt, last_used_at=@lastUsedAt, use_count=@useCount WHERE id=@id`
      )
      .run({
        id,
        content: next.content,
        scope: next.scope,
        category: next.category,
        tags: JSON.stringify(next.tags ?? []),
        pinned: next.pinned ? 1 : 0,
        enabled: next.enabled ? 1 : 0,
        source: next.source,
        sourceRef: next.sourceRef ?? '',
        confidence: next.confidence,
        sessionId: next.sessionId ?? null,
        workspaceId: next.workspaceId ?? null,
        agentId: next.agentId ?? null,
        updatedAt: next.updatedAt,
        lastUsedAt: next.lastUsedAt ?? null,
        useCount: next.useCount,
      });
    return this.getMemory(id);
  }

  deleteMemory(id: string): void {
    this.stmt('DELETE FROM memories WHERE id = ?').run(id);
  }

  touchMemories(ids: string[], now = Date.now()): void {
    if (!ids.length) return;
    const stmt = this.stmt('UPDATE memories SET last_used_at = ?, use_count = use_count + 1 WHERE id = ?');
    const tx = this.db.transaction(() => {
      for (const id of ids) stmt.run(now, id);
    });
    tx();
  }

  // ------------------------------------------------------------------ 2.2a 记忆归档 / 会话摘要
  // 注：旧版「候选记忆」机制已移除（memory_candidates 表仅保留历史建表迁移，不再读写）。

  private memoryArchiveRow(row: any): MemoryArchiveEntry {
    return {
      id: row.id,
      content: row.content,
      category: (row.category || 'fact') as MemoryCategory,
      scope: (row.scope || 'user') as MemoryScope,
      workspaceId: row.workspace_id ?? null,
      source: (row.source || 'manual') as MemoryArchiveEntry['source'],
      sourceRef: row.source_ref || '',
      createdAt: Number(row.created_at) || 0,
      updatedAt: Number(row.updated_at) || 0,
      archivedAt: Number(row.archived_at) || 0,
      reason: row.reason || '',
    };
  }

  insertMemoryArchive(entry: MemoryArchiveEntry): void {
    this.stmt(
      `INSERT OR REPLACE INTO memory_archive (id, content, category, scope, workspace_id, source, source_ref, created_at, updated_at, archived_at, reason)
       VALUES (@id, @content, @category, @scope, @workspaceId, @source, @sourceRef, @createdAt, @updatedAt, @archivedAt, @reason)`
    ).run({
      id: entry.id,
      content: entry.content,
      category: entry.category,
      scope: entry.scope,
      workspaceId: entry.workspaceId ?? null,
      source: entry.source,
      sourceRef: entry.sourceRef ?? '',
      createdAt: entry.createdAt,
      updatedAt: entry.updatedAt,
      archivedAt: entry.archivedAt,
      reason: entry.reason ?? '',
    });
  }

  listMemoryArchive(filter: { workspaceId?: string | null; limit?: number } = {}): MemoryArchiveEntry[] {
    const where: string[] = [];
    const params: any[] = [];
    if (typeof filter.workspaceId === 'string') {
      where.push("(scope IN ('user') OR (workspace_id IS NULL AND scope = 'reference') OR workspace_id = ?)");
      params.push(filter.workspaceId);
    } else if (filter.workspaceId === null) {
      where.push("(scope = 'user' OR (scope = 'reference' AND workspace_id IS NULL))");
    }
    const limit = Math.min(Math.max(filter.limit ?? 50, 1), 500);
    const rows = this.stmt(
      `SELECT * FROM memory_archive ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY archived_at DESC, rowid DESC LIMIT ?`
    ).all(...params, limit) as any[];
    return rows.map((r) => this.memoryArchiveRow(r));
  }

  getMemoryArchive(id: string): MemoryArchiveEntry | null {
    const row = this.stmt('SELECT * FROM memory_archive WHERE id = ?').get(id) as any;
    return row ? this.memoryArchiveRow(row) : null;
  }

  deleteMemoryArchive(id: string): void {
    this.stmt('DELETE FROM memory_archive WHERE id = ?').run(id);
  }

  countMemoryArchive(): number {
    const row = this.stmt('SELECT COUNT(*) AS n FROM memory_archive').get() as any;
    return Number(row?.n) || 0;
  }

  getMemoryDigest(sessionId: string): { block: string; createdAt: number } | null {
    const row = this.stmt('SELECT block, created_at FROM memory_digests WHERE session_id = ?').get(sessionId) as any;
    if (!row) return null;
    return { block: row.block || '', createdAt: Number(row.created_at) || 0 };
  }

  saveMemoryDigest(sessionId: string, block: string, createdAt = Date.now()): void {
    this.stmt(
      `INSERT INTO memory_digests (session_id, block, created_at) VALUES (?, ?, ?)
       ON CONFLICT(session_id) DO UPDATE SET block = excluded.block, created_at = excluded.created_at`
    ).run(sessionId, block, createdAt);
  }

  deleteMemoryDigest(sessionId: string): void {
    this.stmt('DELETE FROM memory_digests WHERE session_id = ?').run(sessionId);
  }

  /** 清空全部会话的摘要缓存（全局记忆/设置变化会影响所有会话的摘要）。 */
  deleteAllMemoryDigests(): void {
    this.stmt('DELETE FROM memory_digests').run();
  }

  // ------------------------------------------------------------------ 2.4 可分享验收单
  insertAcceptanceReport(rec: StoredAcceptanceReport): void {
    this.stmt(
        'INSERT INTO acceptance_reports (id, token, task_id, title, html, markdown, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
      )
      .run(rec.id, rec.token, rec.taskId, rec.title, rec.html, rec.markdown, rec.createdAt);
  }

  getAcceptanceReportByToken(token: string): StoredAcceptanceReport | null {
    const row = this.stmt('SELECT * FROM acceptance_reports WHERE token = ?').get(token) as any;
    if (!row) return null;
    return {
      id: row.id,
      token: row.token,
      taskId: row.task_id,
      title: row.title,
      html: row.html,
      markdown: row.markdown,
      createdAt: row.created_at,
    };
  }

  // ------------------------------------------------------------------ 交付回执（Delivery Receipt）
  private deliveryReceiptRow(row: any): DeliveryReceipt {
    const parseJson = <T>(raw: unknown, fallback: T): T => {
      try {
        const value = typeof raw === 'string' ? JSON.parse(raw) : raw;
        return value === null || value === undefined ? fallback : (value as T);
      } catch {
        return fallback;
      }
    };
    const dirtyFiles = parseJson<unknown>(row.dirty_files_json, []);
    const changedFiles = parseJson<unknown>(row.changed_files_json, []);
    const checks = parseJson<unknown>(row.checks_json, []);
    return {
      id: row.id,
      taskId: row.task_id ?? null,
      sessionId: row.session_id ?? null,
      workspaceId: row.workspace_id ?? null,
      createdAt: Number(row.created_at) || 0,
      status: row.status as DeliveryReceiptStatus,
      clean: !!row.clean,
      commit: row.commit_sha ?? null,
      branch: row.branch ?? null,
      dirty: !!row.dirty,
      dirtyFiles: Array.isArray(dirtyFiles) ? (dirtyFiles as string[]) : [],
      changedFiles: Array.isArray(changedFiles) ? (changedFiles as string[]) : [],
      diffStat: row.diff_stat ?? '',
      mode: row.mode === 'worktree' ? 'worktree' : 'cwd',
      noRepo: !!row.no_repo,
      checks: Array.isArray(checks) ? (checks as ReceiptCheck[]) : [],
      summary: row.summary ?? '',
      reason: row.reason ?? '',
      cwd: row.cwd ?? '',
      durationMs: Number(row.duration_ms) || 0,
      payloadHash: row.payload_hash ?? '',
    };
  }

  createDeliveryReceipt(rec: DeliveryReceipt): void {
    this.stmt(
      `INSERT INTO delivery_receipts
        (id, task_id, session_id, workspace_id, created_at, status, clean, commit_sha, branch, dirty,
         dirty_files_json, changed_files_json, diff_stat, mode, no_repo, checks_json, summary, reason, cwd, duration_ms, payload_hash)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      rec.id,
      rec.taskId ?? null,
      rec.sessionId ?? null,
      rec.workspaceId ?? null,
      rec.createdAt,
      rec.status,
      rec.clean ? 1 : 0,
      rec.commit ?? null,
      rec.branch ?? null,
      rec.dirty ? 1 : 0,
      JSON.stringify(rec.dirtyFiles ?? []),
      JSON.stringify(rec.changedFiles ?? []),
      rec.diffStat ?? '',
      rec.mode === 'worktree' ? 'worktree' : 'cwd',
      rec.noRepo ? 1 : 0,
      JSON.stringify(rec.checks ?? []),
      rec.summary ?? '',
      rec.reason ?? '',
      rec.cwd ?? '',
      rec.durationMs ?? 0,
      rec.payloadHash
    );
  }

  getDeliveryReceipt(id: string): DeliveryReceipt | null {
    const row = this.stmt('SELECT * FROM delivery_receipts WHERE id = ?').get(id) as any;
    return row ? this.deliveryReceiptRow(row) : null;
  }

  getLatestDeliveryReceiptByTask(taskId: string): DeliveryReceipt | null {
    const row = this.stmt(
      'SELECT * FROM delivery_receipts WHERE task_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1'
    ).get(taskId) as any;
    return row ? this.deliveryReceiptRow(row) : null;
  }

  /** getLatestDeliveryReceiptByTask 的别名。 */
  listLatestByTask(taskId: string): DeliveryReceipt | null {
    return this.getLatestDeliveryReceiptByTask(taskId);
  }

  /** 按时间倒序返回某任务的全部回执（最新在前）。 */
  listDeliveryReceiptsByTask(taskId: string, limit = 50): DeliveryReceipt[] {
    const capped = Math.max(1, Math.min(200, Math.trunc(limit) || 50));
    const rows = this.stmt(
      'SELECT * FROM delivery_receipts WHERE task_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?'
    ).all(taskId, capped) as any[];
    return rows.map((r) => this.deliveryReceiptRow(r));
  }

  /** 批量按任务读取回执（每任务按 created_at DESC, rowid DESC 取前 limit 条）。 */
  listDeliveryReceiptsByTasks(taskIds: string[], limit = 50): Map<string, DeliveryReceipt[]> {
    const out = new Map<string, DeliveryReceipt[]>();
    const capped = Math.max(1, Math.min(200, Math.trunc(limit) || 50));
    for (const chunk of this.idChunks(taskIds)) {
      const marks = chunk.map(() => '?').join(',');
      const rows = this.stmt(
        `SELECT * FROM delivery_receipts WHERE task_id IN (${marks}) ORDER BY task_id ASC, created_at DESC, rowid DESC`
      ).all(...chunk) as any[];
      for (const row of rows) {
        const list = out.get(row.task_id) ?? [];
        if (list.length < capped) list.push(this.deliveryReceiptRow(row));
        out.set(row.task_id, list);
      }
    }
    return out;
  }

  deleteDeliveryReceipts(taskId: string): void {
    this.stmt('DELETE FROM delivery_receipts WHERE task_id = ?').run(taskId);
  }

  // ------------------------------------------------------------------ 2.6 浏览器验收证据
  insertBrowserEvidence(e: BrowserEvidence): void {
    this.stmt(
        `INSERT INTO browser_evidence
          (id, task_id, step_id, url, final_url, title, status, screenshot_file, console_errors, network_failures, error, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        e.id,
        e.taskId,
        e.stepId,
        e.url,
        e.finalUrl,
        e.title,
        e.status,
        e.screenshotFile,
        JSON.stringify(e.consoleErrors || []),
        JSON.stringify(e.networkFailures || []),
        e.error,
        e.createdAt
      );
  }

  private browserEvidenceRow(row: any): BrowserEvidence {
    return {
      id: row.id,
      taskId: row.task_id,
      stepId: row.step_id ?? null,
      url: row.url,
      finalUrl: row.final_url || row.url,
      title: row.title || '',
      status: row.status === 'passed' ? 'passed' : 'failed',
      screenshotFile: row.screenshot_file ?? null,
      consoleErrors: parseJson<string[]>(row.console_errors, []),
      networkFailures: parseJson<BrowserEvidence['networkFailures']>(row.network_failures, []),
      error: row.error ?? null,
      createdAt: Number(row.created_at) || 0,
    };
  }

  listBrowserEvidenceByTask(taskId: string): BrowserEvidence[] {
    const rows = this.stmt('SELECT * FROM browser_evidence WHERE task_id = ? ORDER BY created_at ASC')
      .all(taskId) as any[];
    return rows.map((r) => this.browserEvidenceRow(r));
  }

  getBrowserEvidence(id: string): BrowserEvidence | null {
    const row = this.stmt('SELECT * FROM browser_evidence WHERE id = ?').get(id) as any;
    return row ? this.browserEvidenceRow(row) : null;
  }

  // ------------------------------------------------------------------ 5.0 定时任务
  private scheduleRow(row: any): Schedule {
    return {
      id: row.id,
      name: row.name,
      prompt: row.prompt,
      triggerType: row.trigger_type,
      cronExpr: row.cron_expr ?? null,
      intervalMinutes: row.interval_minutes === null || row.interval_minutes === undefined ? null : Number(row.interval_minutes),
      runAt: row.run_at === null || row.run_at === undefined ? null : Number(row.run_at),
      nextRunAt: row.next_run_at === null || row.next_run_at === undefined ? null : Number(row.next_run_at),
      enabled: !!row.enabled,
      autoPaused: !!row.auto_paused,
      target: row.target,
      workspaceId: row.workspace_id ?? null,
      workspaceName: null,
      agentId: row.agent_id ?? null,
      agentName: null,
      isolation: !!row.isolation,
      autoApprovePlan: !!row.auto_approve_plan,
      gateCommand: typeof row.gate_command === 'string' ? row.gate_command : '',
      lastRunAt: row.last_run_at === null || row.last_run_at === undefined ? null : Number(row.last_run_at),
      lastStatus: row.last_status ?? null,
      lastError: row.last_error ?? null,
      consecutiveFailures: Number(row.consecutive_failures) || 0,
      createdAt: Number(row.created_at) || 0,
      updatedAt: Number(row.updated_at) || 0,
    };
  }

  private scheduleRunRow(row: any): ScheduleRun {
    return {
      id: row.id,
      scheduleId: row.schedule_id,
      scheduleName: row.schedule_name || '',
      trigger: row.trigger_kind === 'manual' ? 'manual' : 'schedule',
      status: row.status,
      target: row.target === 'chat' ? 'chat' : 'task',
      scheduledFor: Number(row.scheduled_for) || 0,
      startedAt: Number(row.started_at) || 0,
      finishedAt: Number(row.finished_at) || 0,
      sessionId: row.session_id ?? null,
      taskId: row.task_id ?? null,
      autoApprovePlan: !!row.auto_approve_plan,
      summary: row.summary || '',
      error: row.error ?? null,
    };
  }

  insertSchedule(s: Schedule): void {
    this.stmt(
        `INSERT INTO schedules
          (id, name, prompt, trigger_type, cron_expr, interval_minutes, run_at, next_run_at, enabled, auto_paused,
           target, workspace_id, agent_id, isolation, auto_approve_plan, gate_command, last_run_at, last_status, last_error,
           consecutive_failures, created_at, updated_at)
         VALUES
          (@id, @name, @prompt, @triggerType, @cronExpr, @intervalMinutes, @runAt, @nextRunAt, @enabled, @autoPaused,
           @target, @workspaceId, @agentId, @isolation, @autoApprovePlan, @gateCommand, @lastRunAt, @lastStatus, @lastError,
           @consecutiveFailures, @createdAt, @updatedAt)`
      )
      .run({
        id: s.id,
        name: s.name,
        prompt: s.prompt,
        triggerType: s.triggerType,
        cronExpr: s.cronExpr ?? null,
        intervalMinutes: s.intervalMinutes ?? null,
        runAt: s.runAt ?? null,
        nextRunAt: s.nextRunAt ?? null,
        enabled: s.enabled ? 1 : 0,
        autoPaused: s.autoPaused ? 1 : 0,
        target: s.target,
        workspaceId: s.workspaceId ?? null,
        agentId: s.agentId ?? null,
        isolation: s.isolation ? 1 : 0,
        autoApprovePlan: s.autoApprovePlan ? 1 : 0,
        gateCommand: s.gateCommand ?? '',
        lastRunAt: s.lastRunAt ?? null,
        lastStatus: s.lastStatus ?? null,
        lastError: s.lastError ?? null,
        consecutiveFailures: s.consecutiveFailures ?? 0,
        createdAt: s.createdAt,
        updatedAt: s.updatedAt,
      });
  }

  getScheduleRow(id: string): Schedule | null {
    const row = this.stmt('SELECT * FROM schedules WHERE id = ?').get(id) as any;
    return row ? this.scheduleRow(row) : null;
  }

  listScheduleRows(): Schedule[] {
    const rows = this.stmt('SELECT * FROM schedules ORDER BY created_at ASC, rowid ASC').all() as any[];
    return rows.map((r) => this.scheduleRow(r));
  }

  listDueScheduleRows(now: number): Schedule[] {
    const rows = this.stmt('SELECT * FROM schedules WHERE enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= ? ORDER BY next_run_at ASC, rowid ASC')
      .all(now) as any[];
    return rows.map((r) => this.scheduleRow(r));
  }

  updateScheduleRow(
    id: string,
    patch: Partial<
      Pick<
        Schedule,
        | 'name'
        | 'prompt'
        | 'triggerType'
        | 'cronExpr'
        | 'intervalMinutes'
        | 'runAt'
        | 'nextRunAt'
        | 'enabled'
        | 'autoPaused'
        | 'target'
        | 'workspaceId'
        | 'agentId'
        | 'isolation'
        | 'autoApprovePlan'
        | 'gateCommand'
        | 'lastRunAt'
        | 'lastStatus'
        | 'lastError'
        | 'consecutiveFailures'
        | 'updatedAt'
      >
    >
  ): Schedule | null {
    const columns: Record<string, string> = {
      name: 'name',
      prompt: 'prompt',
      triggerType: 'trigger_type',
      cronExpr: 'cron_expr',
      intervalMinutes: 'interval_minutes',
      runAt: 'run_at',
      nextRunAt: 'next_run_at',
      enabled: 'enabled',
      autoPaused: 'auto_paused',
      target: 'target',
      workspaceId: 'workspace_id',
      agentId: 'agent_id',
      isolation: 'isolation',
      autoApprovePlan: 'auto_approve_plan',
      gateCommand: 'gate_command',
      lastRunAt: 'last_run_at',
      lastStatus: 'last_status',
      lastError: 'last_error',
      consecutiveFailures: 'consecutive_failures',
      updatedAt: 'updated_at',
    };
    const sets: string[] = [];
    const values: any[] = [];
    for (const [key, col] of Object.entries(columns)) {
      if (!Object.prototype.hasOwnProperty.call(patch, key)) continue;
      const raw = (patch as any)[key];
      sets.push(`${col} = ?`);
      if (key === 'enabled' || key === 'autoPaused' || key === 'isolation' || key === 'autoApprovePlan') {
        values.push(raw ? 1 : 0);
      } else {
        values.push(raw === undefined ? null : raw);
      }
    }
    if (sets.length > 0) {
      this.stmt(`UPDATE schedules SET ${sets.join(', ')} WHERE id = ?`).run(...values, id);
    }
    return this.getScheduleRow(id);
  }

  deleteScheduleRow(id: string): boolean {
    const tx = this.db.transaction((scheduleId: string) => {
      this.stmt('DELETE FROM schedule_runs WHERE schedule_id = ?').run(scheduleId);
      const info = this.stmt('DELETE FROM schedules WHERE id = ?').run(scheduleId);
      return (Number(info.changes) || 0) > 0;
    });
    return tx(id);
  }

  insertScheduleRun(run: ScheduleRun): void {
    this.stmt(
        `INSERT INTO schedule_runs
          (id, schedule_id, schedule_name, trigger_kind, status, target, scheduled_for, started_at, finished_at,
           session_id, task_id, auto_approve_plan, summary, error)
         VALUES
          (@id, @scheduleId, @scheduleName, @trigger, @status, @target, @scheduledFor, @startedAt, @finishedAt,
           @sessionId, @taskId, @autoApprovePlan, @summary, @error)`
      )
      .run({
        id: run.id,
        scheduleId: run.scheduleId,
        scheduleName: run.scheduleName,
        trigger: run.trigger,
        status: run.status,
        target: run.target,
        scheduledFor: run.scheduledFor,
        startedAt: run.startedAt,
        finishedAt: run.finishedAt,
        sessionId: run.sessionId ?? null,
        taskId: run.taskId ?? null,
        autoApprovePlan: run.autoApprovePlan ? 1 : 0,
        summary: run.summary || '',
        error: run.error ?? null,
      });
  }

  getScheduleRun(id: string): ScheduleRun | null {
    const row = this.stmt('SELECT * FROM schedule_runs WHERE id = ?').get(id) as any;
    return row ? this.scheduleRunRow(row) : null;
  }

  listScheduleRuns(scheduleId?: string, limit = 50): ScheduleRun[] {
    const capped = Math.max(1, Math.min(200, Math.trunc(limit) || 50));
    const rows = scheduleId
      ? (this.stmt('SELECT * FROM schedule_runs WHERE schedule_id = ? ORDER BY started_at DESC, rowid DESC LIMIT ?')
          .all(scheduleId, capped) as any[])
      : (this.stmt('SELECT * FROM schedule_runs ORDER BY started_at DESC, rowid DESC LIMIT ?')
          .all(capped) as any[]);
    return rows.map((r) => this.scheduleRunRow(r));
  }

  /** 通过任务 ID 反查最近一次定时任务运行（无人值守计划审批失败关闭用）。 */
  getScheduleRunByTaskId(taskId: string): ScheduleRun | null {
    const row = this.stmt(
      'SELECT * FROM schedule_runs WHERE task_id = ? ORDER BY started_at DESC, rowid DESC LIMIT 1'
    ).get(taskId) as any;
    return row ? this.scheduleRunRow(row) : null;
  }

  // ------------------------------------------------------------ AI 自我迭代：习惯 / 提案 / 版本 / 事件

  listEvolutionPreferences(): EvolutionPreferenceRow[] {
    return this.stmt(
      "SELECT * FROM evolution_preferences ORDER BY CASE status WHEN 'candidate' THEN 0 WHEN 'active' THEN 1 ELSE 2 END, updated_at DESC, rowid DESC"
    ).all() as EvolutionPreferenceRow[];
  }

  getEvolutionPreference(id: string): EvolutionPreferenceRow | null {
    const row = this.stmt('SELECT * FROM evolution_preferences WHERE id = ?').get(id) as EvolutionPreferenceRow | undefined;
    return row ?? null;
  }

  getEvolutionPreferenceByPattern(patternKey: string): EvolutionPreferenceRow | null {
    const row = this.stmt('SELECT * FROM evolution_preferences WHERE pattern_key = ?').get(patternKey) as EvolutionPreferenceRow | undefined;
    return row ?? null;
  }

  insertEvolutionPreference(row: EvolutionPreferenceRow): void {
    this.stmt(
      `INSERT INTO evolution_preferences
        (id, title, instruction, category, source, status, evidence, pattern_key, created_at, updated_at, accepted_at, applied_count, last_applied_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      row.id,
      row.title,
      row.instruction,
      row.category,
      row.source,
      row.status,
      row.evidence,
      row.pattern_key ?? null,
      row.created_at,
      row.updated_at,
      row.accepted_at ?? null,
      row.applied_count ?? 0,
      row.last_applied_at ?? null
    );
  }

  updateEvolutionPreference(
    id: string,
    patch: Partial<
      Pick<
        EvolutionPreferenceRow,
        'title' | 'instruction' | 'category' | 'source' | 'status' | 'evidence' | 'accepted_at' | 'updated_at' | 'applied_count' | 'last_applied_at'
      >
    >
  ): void {
    const sets: string[] = [];
    const values: any[] = [];
    const put = (col: string, value: any): void => {
      if (value !== undefined) {
        sets.push(`${col} = ?`);
        values.push(value);
      }
    };
    put('title', patch.title);
    put('instruction', patch.instruction);
    put('category', patch.category);
    put('source', patch.source);
    put('status', patch.status);
    put('evidence', patch.evidence);
    put('accepted_at', patch.accepted_at);
    put('updated_at', patch.updated_at);
    put('applied_count', patch.applied_count);
    put('last_applied_at', patch.last_applied_at);
    if (!sets.length) return;
    this.stmt(`UPDATE evolution_preferences SET ${sets.join(', ')} WHERE id = ?`).run(...values, id);
  }

  deleteEvolutionPreference(id: string): void {
    this.stmt('DELETE FROM evolution_preferences WHERE id = ?').run(id);
  }

  listEvolutionProposals(): EvolutionProposalRow[] {
    return this.stmt('SELECT * FROM evolution_proposals ORDER BY created_at DESC, rowid DESC').all() as EvolutionProposalRow[];
  }

  getEvolutionProposal(id: string): EvolutionProposalRow | null {
    const row = this.stmt('SELECT * FROM evolution_proposals WHERE id = ?').get(id) as EvolutionProposalRow | undefined;
    return row ?? null;
  }

  getEvolutionProposalByDedupe(dedupeKey: string): EvolutionProposalRow | null {
    const row = this.stmt('SELECT * FROM evolution_proposals WHERE dedupe_key = ?').get(dedupeKey) as EvolutionProposalRow | undefined;
    return row ?? null;
  }

  insertEvolutionProposal(row: EvolutionProposalRow): void {
    this.stmt(
      `INSERT INTO evolution_proposals
        (id, kind, title, rationale, evidence, patch, status, mode, before_metrics, dedupe_key, created_at, applied_at, rolled_back_at, version_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      row.id,
      row.kind,
      row.title,
      row.rationale,
      row.evidence,
      row.patch,
      row.status,
      row.mode ?? null,
      row.before_metrics ?? null,
      row.dedupe_key ?? '',
      row.created_at,
      row.applied_at ?? null,
      row.rolled_back_at ?? null,
      row.version_id ?? null
    );
  }

  updateEvolutionProposal(
    id: string,
    patch: Partial<Pick<EvolutionProposalRow, 'status' | 'mode' | 'before_metrics' | 'applied_at' | 'rolled_back_at' | 'version_id' | 'rationale' | 'evidence' | 'patch' | 'title' | 'kind'>>
  ): void {
    const sets: string[] = [];
    const values: any[] = [];
    const put = (col: string, value: any): void => {
      if (value !== undefined) {
        sets.push(`${col} = ?`);
        values.push(value);
      }
    };
    put('status', patch.status);
    put('mode', patch.mode);
    put('before_metrics', patch.before_metrics);
    put('applied_at', patch.applied_at);
    put('rolled_back_at', patch.rolled_back_at);
    put('version_id', patch.version_id);
    put('rationale', patch.rationale);
    put('evidence', patch.evidence);
    put('patch', patch.patch);
    put('title', patch.title);
    put('kind', patch.kind);
    if (!sets.length) return;
    this.stmt(`UPDATE evolution_proposals SET ${sets.join(', ')} WHERE id = ?`).run(...values, id);
  }

  listEvolutionVersions(): EvolutionVersionRow[] {
    return this.stmt('SELECT * FROM evolution_versions ORDER BY version DESC').all() as EvolutionVersionRow[];
  }

  getEvolutionVersion(id: string): EvolutionVersionRow | null {
    const row = this.stmt('SELECT * FROM evolution_versions WHERE id = ?').get(id) as EvolutionVersionRow | undefined;
    return row ?? null;
  }

  getEvolutionVersionByNumber(version: number): EvolutionVersionRow | null {
    const row = this.stmt('SELECT * FROM evolution_versions WHERE version = ?').get(version) as EvolutionVersionRow | undefined;
    return row ?? null;
  }

  /** 当前生效版本（active 或 trial），同一时刻至多一个。 */
  getCurrentEvolutionVersion(): EvolutionVersionRow | null {
    const row = this.stmt("SELECT * FROM evolution_versions WHERE status IN ('active', 'trial') ORDER BY version DESC LIMIT 1").get() as
      | EvolutionVersionRow
      | undefined;
    return row ?? null;
  }

  insertEvolutionVersion(row: EvolutionVersionRow): void {
    this.stmt(
      `INSERT INTO evolution_versions
        (id, version, created_at, note, proposal_id, parent_version_id, kind, snapshot, prev_snapshot, status, trial, baseline, rolled_back_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      row.id,
      row.version,
      row.created_at,
      row.note,
      row.proposal_id ?? null,
      row.parent_version_id ?? null,
      row.kind,
      row.snapshot,
      row.prev_snapshot ?? null,
      row.status,
      row.trial ? 1 : 0,
      row.baseline ?? null,
      row.rolled_back_at ?? null
    );
  }

  updateEvolutionVersion(
    id: string,
    patch: Partial<Pick<EvolutionVersionRow, 'status' | 'rolled_back_at' | 'baseline' | 'note' | 'snapshot' | 'prev_snapshot'>>
  ): void {
    const sets: string[] = [];
    const values: any[] = [];
    const put = (col: string, value: any): void => {
      if (value !== undefined) {
        sets.push(`${col} = ?`);
        values.push(value);
      }
    };
    put('status', patch.status);
    put('rolled_back_at', patch.rolled_back_at);
    put('baseline', patch.baseline);
    put('note', patch.note);
    put('snapshot', patch.snapshot);
    put('prev_snapshot', patch.prev_snapshot);
    if (!sets.length) return;
    this.stmt(`UPDATE evolution_versions SET ${sets.join(', ')} WHERE id = ?`).run(...values, id);
  }

  listEvolutionEvents(limit = 80): EvolutionEventRow[] {
    const capped = Math.max(1, Math.min(500, Math.trunc(limit) || 80));
    return this.stmt('SELECT * FROM evolution_events ORDER BY created_at DESC, rowid DESC LIMIT ?').all(capped) as EvolutionEventRow[];
  }

  insertEvolutionEvent(row: EvolutionEventRow): void {
    this.stmt('INSERT INTO evolution_events (id, type, summary, detail, created_at) VALUES (?, ?, ?, ?, ?)').run(
      row.id,
      row.type,
      row.summary,
      row.detail,
      row.created_at
    );
  }

  // ------------------------------------------------------------------ 限流等待账本

  /** 记录一次限流冷却等待的开始，返回账本行 id。 */
  beginRateLimitWait(input: {
    sessionId: string;
    runId: string;
    taskId?: string | null;
    providerKey?: string;
    sessionKind?: string;
    attempt?: number;
    reason?: string;
    startedAt: number;
    resumeAt: number;
  }): number {
    const result = this.stmt(
      `INSERT INTO rate_limit_waits
        (session_id, run_id, task_id, provider_key, session_kind, attempt, reason, started_at, resume_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      input.sessionId,
      input.runId,
      input.taskId ?? null,
      input.providerKey ?? '',
      input.sessionKind ?? '',
      Math.max(0, Math.trunc(input.attempt ?? 0)),
      input.reason ?? 'rate_limit',
      input.startedAt,
      input.resumeAt
    );
    return Number(result.lastInsertRowid);
  }

  /** 收口一条等待记录；已收口的不会被覆盖（幂等）。 */
  endRateLimitWait(id: number, endedAt: number, outcome: string): void {
    this.stmt('UPDATE rate_limit_waits SET ended_at = ?, outcome = ? WHERE id = ? AND ended_at IS NULL').run(endedAt, outcome, id);
  }

  /** 收口某个 run 所有仍未结束的等待（兜底：run 结束 / 恢复中断时调用）。 */
  endOpenRateLimitWaitsForRun(runId: string, endedAt: number, outcome: string): void {
    this.stmt('UPDATE rate_limit_waits SET ended_at = ?, outcome = ? WHERE run_id = ? AND ended_at IS NULL').run(endedAt, outcome, runId);
  }

  getOpenRateLimitWaits(): RateLimitWaitRow[] {
    return this.stmt('SELECT * FROM rate_limit_waits WHERE ended_at IS NULL ORDER BY id ASC').all() as RateLimitWaitRow[];
  }

  getOpenRateLimitWaitsForTask(taskId: string): RateLimitWaitRow[] {
    return this.stmt('SELECT * FROM rate_limit_waits WHERE task_id = ? AND ended_at IS NULL ORDER BY id ASC').all(taskId) as RateLimitWaitRow[];
  }

  /** 任务的全部等待区间（含未收口的，end 用 now 兜底），用于扣除预算里的执行时长。 */
  listRateLimitWaitsForTask(taskId: string): RateLimitWaitRow[] {
    return this.stmt('SELECT * FROM rate_limit_waits WHERE task_id = ? ORDER BY started_at ASC').all(taskId) as RateLimitWaitRow[];
  }

  /** 批量读取多个任务的限流等待区间（每组 started_at 升序）。 */
  listRateLimitWaitsForTasks(taskIds: string[]): Map<string, RateLimitWaitRow[]> {
    const out = new Map<string, RateLimitWaitRow[]>();
    for (const chunk of this.idChunks(taskIds)) {
      const marks = chunk.map(() => '?').join(',');
      const rows = this.stmt(`SELECT * FROM rate_limit_waits WHERE task_id IN (${marks}) ORDER BY task_id ASC, started_at ASC`).all(...chunk) as RateLimitWaitRow[];
      for (const row of rows) {
        if (!row.task_id) continue;
        const list = out.get(row.task_id) ?? [];
        list.push(row);
        out.set(row.task_id, list);
      }
    }
    return out;
  }

  // ------------------------------------------------------------------ 统一知识库（web / file / manual）

  /** 正文文件根目录：<dataDir>/knowledge。 */
  private knowledgeRoot(): string {
    return path.resolve(this.dataDir, 'knowledge');
  }

  /** 文档 id 作为路径片段的白名单校验（拒绝分隔符、`..` 等越界路径）。 */
  private isSafeKnowledgeSegment(segment: string): boolean {
    return /^[A-Za-z0-9_-]{1,64}$/.test(segment);
  }

  /** 文档正文相对路径 `<docId>.txt`；片段不合法时返回 null。 */
  private knowledgeBodyRelPath(docId: string): string | null {
    if (!this.isSafeKnowledgeSegment(docId)) return null;
    return `${docId}.txt`;
  }

  /** 相对路径解析为绝对路径，并校验解析结果仍落在 <dataDir>/knowledge 内（越界返回 null）。 */
  private resolveKnowledgePath(rel: string): string | null {
    const root = this.knowledgeRoot();
    const abs = path.resolve(root, rel);
    const done = path.relative(root, abs);
    if (!done || done.startsWith('..') || path.isAbsolute(done)) return null;
    return abs;
  }

  /** 删除文档正文文件；失败只记录日志。 */
  private removeKnowledgeBodyFile(docId: string): void {
    const rel = this.knowledgeBodyRelPath(docId);
    const abs = rel ? this.resolveKnowledgePath(rel) : null;
    if (!abs) return;
    try {
      fs.rmSync(abs, { force: true });
    } catch (err) {
      console.error('[web] 清理知识库正文文件失败:', err);
    }
  }

  /** 读取文档正文文件（不存在/越界返回空串）。 */
  private readKnowledgeBodyFile(rel: string | null): string {
    if (!rel) return '';
    const abs = this.resolveKnowledgePath(rel);
    if (!abs) return '';
    try {
      return fs.readFileSync(abs, 'utf8');
    } catch {
      return '';
    }
  }

  /** 写文档正文文件（正文为空时删旧文件）；返回相对路径与字符数。 */
  private writeKnowledgeBodyFile(docId: string, body: string): { bodyFile: string | null; bodyChars: number } {
    const rel = this.knowledgeBodyRelPath(docId);
    const abs = rel ? this.resolveKnowledgePath(rel) : null;
    if (!body || body.length === 0 || !rel || !abs) {
      this.removeKnowledgeBodyFile(docId);
      return { bodyFile: null, bodyChars: 0 };
    }
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, body, 'utf8');
    return { bodyFile: rel, bodyChars: body.length };
  }

  private mapKnowledgeDocument(row: KnowledgeDocumentRow): KnowledgeDocumentSummary {
    const sourceType = (KNOWLEDGE_SOURCE_TYPES as string[]).includes(row.source_type)
      ? (row.source_type as KnowledgeSourceType)
      : 'web';
    const status = (KNOWLEDGE_DOC_STATUS as string[]).includes(row.status)
      ? (row.status as KnowledgeDocStatus)
      : 'valid';
    return {
      id: row.id,
      sourceType,
      sourceRef: row.source_ref ?? '',
      url: row.url ?? '',
      title: row.title ?? '',
      snippet: row.snippet ?? '',
      source: row.source ?? '',
      publishedAt: row.published_at ?? null,
      status,
      contentHash: row.content_hash ?? null,
      bodyFile: row.body_file ?? null,
      bodyChars: Number(row.body_chars) || 0,
      createdAt: Number(row.created_at) || 0,
      updatedAt: Number(row.updated_at) || 0,
      lastCheckedAt:
        row.last_checked_at === null || row.last_checked_at === undefined ? null : Number(row.last_checked_at),
      lastUsedAt: row.last_used_at === null || row.last_used_at === undefined ? null : Number(row.last_used_at),
      expiresAt: Number(row.expires_at) || 0,
    };
  }

  private mapKnowledgeQuery(row: KnowledgeQueryRow): KnowledgeQuerySummary {
    const status = (KNOWLEDGE_QUERY_STATUS as string[]).includes(row.status)
      ? (row.status as KnowledgeQueryStatus)
      : 'valid';
    return {
      id: row.id,
      query: row.query,
      site: row.site ?? null,
      freshness: row.freshness ?? null,
      provider: row.provider ?? '',
      resultCount: Number(row.result_count) || 0,
      validCount: Number(row.valid_count) || 0,
      status,
      createdAt: Number(row.created_at) || 0,
      lastHitAt: row.last_hit_at === null || row.last_hit_at === undefined ? null : Number(row.last_hit_at),
      lastVerifiedAt:
        row.last_verified_at === null || row.last_verified_at === undefined ? null : Number(row.last_verified_at),
      expiresAt: Number(row.expires_at) || 0,
    };
  }

  private mapKnowledgeQueryItem(row: KnowledgeQueryItemRow): KnowledgeQueryItem {
    const sourceType = (KNOWLEDGE_SOURCE_TYPES as string[]).includes(row.source_type)
      ? (row.source_type as KnowledgeSourceType)
      : 'web';
    const status = (KNOWLEDGE_DOC_STATUS as string[]).includes(row.status)
      ? (row.status as KnowledgeDocStatus)
      : 'valid';
    return {
      id: row.id,
      queryId: row.query_id,
      docId: row.doc_id,
      rank: Number(row.rank) || 0,
      title: row.title ?? '',
      snippet: row.snippet ?? '',
      source: row.source ?? '',
      publishedAt: row.published_at ?? null,
      url: row.url ?? '',
      sourceType,
      status,
      contentHash: row.content_hash ?? null,
      lastCheckedAt:
        row.last_checked_at === null || row.last_checked_at === undefined ? null : Number(row.last_checked_at),
      bodyFile: row.body_file ?? null,
    };
  }

  /**
   * 构造文档列表 / 计数共用的 WHERE：状态 / 来源类型精确匹配 + 关键词子串匹配
   * （title / snippet / url / source_ref）；关键词额外走 FTS5 全文索引（覆盖 title / snippet / body / url），
   * `withFts=false` 为 FTS 异常时的 LIKE 回退。
   */
  private knowledgeWhere(
    opts: { query?: string; sourceType?: string; status?: string },
    withFts: boolean
  ): { where: string; params: any[] } {
    const clauses: string[] = [];
    const params: any[] = [];
    const status = typeof opts.status === 'string' ? opts.status.trim() : '';
    if (status) {
      clauses.push('d.status = ?');
      params.push(status);
    }
    const sourceType = typeof opts.sourceType === 'string' ? opts.sourceType.trim() : '';
    if (sourceType) {
      clauses.push('d.source_type = ?');
      params.push(sourceType);
    }
    const rawQuery = String(opts.query ?? '').trim();
    if (rawQuery) {
      const like = buildLikePattern(rawQuery);
      const ors = [
        "d.title LIKE ? ESCAPE '\\'",
        "d.snippet LIKE ? ESCAPE '\\'",
        "d.url LIKE ? ESCAPE '\\'",
        "d.source_ref LIKE ? ESCAPE '\\'",
      ];
      params.push(like, like, like, like);
      if (withFts) {
        const fts = buildFtsQuery(rawQuery);
        if (fts) {
          ors.push('d.id IN (SELECT doc_id FROM knowledge_fts WHERE knowledge_fts MATCH ?)');
          params.push(fts);
        }
      }
      clauses.push(`(${ors.join(' OR ')})`);
    }
    return { where: clauses.length ? `WHERE ${clauses.join(' AND ')}` : '', params };
  }

  /** 重算查询缓存的 result_count（关联项数）与 valid_count（所链文档 status = valid 的数量）。 */
  private refreshKnowledgeCounts(queryId: string): void {
    this.stmt(
      `UPDATE knowledge_queries SET
         result_count = (SELECT COUNT(*) FROM knowledge_query_items WHERE query_id = ?),
         valid_count = (SELECT COUNT(*) FROM knowledge_query_items i
                          JOIN knowledge_documents d ON d.id = i.doc_id
                         WHERE i.query_id = ? AND d.status = 'valid')
       WHERE id = ?`
    ).run(queryId, queryId, queryId);
  }

  /** 引用某文档的全部查询缓存 id（复验后回写 last_verified_at 用）。 */
  listKnowledgeQueryIdsForDocument(docId: string): string[] {
    const rows = this.stmt('SELECT DISTINCT query_id FROM knowledge_query_items WHERE doc_id = ?').all(
      String(docId ?? '')
    ) as Array<{ query_id: string }>;
    return rows.map((row) => row.query_id).filter((id) => !!id);
  }

  /** 文档状态 / 增删变化后重算所有引用它的查询缓存的计数。 */
  private refreshQueriesForDocument(docId: string): void {
    const rows = this.stmt('SELECT DISTINCT query_id FROM knowledge_query_items WHERE doc_id = ?').all(
      String(docId ?? '')
    ) as Array<{ query_id: string }>;
    for (const row of rows) this.refreshKnowledgeCounts(row.query_id);
  }

  /** 清空查询缓存下的关联项（在事务内调用；文档本身保留在知识库中）。 */
  private clearKnowledgeQueryItemsTx(queryId: string): void {
    this.stmt('DELETE FROM knowledge_query_items WHERE query_id = ?').run(queryId);
    this.stmt('UPDATE knowledge_queries SET result_count = 0, valid_count = 0 WHERE id = ?').run(queryId);
  }

  /** 重写文档的 FTS 行（先按 doc_id 删旧行再插入，保证正文与标题同步）。 */
  private indexKnowledgeDocTx(doc: KnowledgeDocumentSummary, body: string): void {
    this.stmt('DELETE FROM knowledge_fts WHERE doc_id = ?').run(doc.id);
    this.stmt('INSERT INTO knowledge_fts (title, snippet, body, url, doc_id, source_type) VALUES (?, ?, ?, ?, ?, ?)').run(
      doc.title,
      doc.snippet,
      body,
      doc.url,
      doc.id,
      doc.sourceType
    );
  }

  /** 文档列表：按 updated_at 倒序（同秒回退 created_at / rowid），支持关键词（FTS + LIKE）、来源类型与状态过滤；默认 50 条，上限 500。 */
  listKnowledgeDocuments(opts: {
    query?: string;
    sourceType?: string;
    status?: string;
    limit?: number;
    offset?: number;
  } = {}): KnowledgeDocumentSummary[] {
    const limit = Math.max(1, Math.min(500, Math.trunc(Number(opts.limit) || 50)));
    const offset = Math.max(0, Math.trunc(Number(opts.offset) || 0));
    const run = (withFts: boolean): KnowledgeDocumentRow[] => {
      const { where, params } = this.knowledgeWhere(opts, withFts);
      return this.stmt(
        `SELECT d.* FROM knowledge_documents d ${where} ORDER BY d.updated_at DESC, d.created_at DESC, d.rowid DESC LIMIT ? OFFSET ?`
      ).all(...params, limit, offset) as KnowledgeDocumentRow[];
    };
    let rows: KnowledgeDocumentRow[];
    try {
      rows = run(true);
    } catch (err) {
      console.error('[web] 知识库 FTS 检索失败，回退 LIKE:', err);
      rows = run(false);
    }
    return rows.map((row) => this.mapKnowledgeDocument(row));
  }

  /** 文档总数（与 listKnowledgeDocuments 同过滤条件）。 */
  countKnowledgeDocuments(opts: { query?: string; sourceType?: string; status?: string } = {}): number {
    const run = (withFts: boolean): number => {
      const { where, params } = this.knowledgeWhere(opts, withFts);
      const row = this.stmt(`SELECT COUNT(*) AS n FROM knowledge_documents d ${where}`).get(...params) as
        | { n: number }
        | undefined;
      return Number(row?.n) || 0;
    };
    try {
      return run(true);
    } catch (err) {
      console.error('[web] 知识库计数 FTS 检索失败，回退 LIKE:', err);
      return run(false);
    }
  }

  getKnowledgeDocument(id: string): KnowledgeDocumentSummary | null {
    const row = this.stmt('SELECT * FROM knowledge_documents WHERE id = ?').get(String(id ?? '')) as
      | KnowledgeDocumentRow
      | undefined;
    return row ? this.mapKnowledgeDocument(row) : null;
  }

  /** 按去重键 (source_type, source_ref) 查文档；不存在返回 null。 */
  getKnowledgeDocumentByRef(sourceType: string, sourceRef: string): KnowledgeDocumentSummary | null {
    const type = String(sourceType ?? '').trim();
    const ref = String(sourceRef ?? '').trim();
    if (!type || !ref) return null;
    const row = this.stmt('SELECT * FROM knowledge_documents WHERE source_type = ? AND source_ref = ?').get(
      type,
      ref
    ) as KnowledgeDocumentRow | undefined;
    return row ? this.mapKnowledgeDocument(row) : null;
  }

  /**
   * 写入 / 合并知识文档：按 (source_type, source_ref) 唯一去重。
   * - 新建：生成 id（或沿用合法显式 id），status 缺省 valid，写正文文件与 FTS 行；
   * - 命中已有：保留 id / created_at / content_hash / last_checked_at / last_used_at（复验基线不被覆盖），
   *   用非空新值刷新 url / title / snippet / source / published_at / origin，状态复位为 valid
   *   （已有 `manual_invalid` 不复活），新正文非空时覆盖正文文件并重写 FTS 行，最后重算引用它的查询计数。
   */
  upsertKnowledgeDocument(input: KnowledgeDocumentInput): { document: KnowledgeDocumentSummary; created: boolean } {
    const sourceType = (KNOWLEDGE_SOURCE_TYPES as string[]).includes(String(input?.sourceType ?? ''))
      ? (input?.sourceType as KnowledgeSourceType)
      : 'web';
    const sourceRef = String(input?.sourceRef ?? '').trim();
    if (!sourceRef) throw new BadRequestError('sourceRef 不能为空');
    const str = (v: unknown): string => (v === undefined || v === null ? '' : String(v).trim());
    const rawStatus = String(input?.status ?? '');
    const wantStatus = (KNOWLEDGE_DOC_STATUS as string[]).includes(rawStatus) ? (rawStatus as KnowledgeDocStatus) : null;
    const body = typeof input?.body === 'string' && input.body.length > 0 ? input.body : null;
    const originJson = input?.origin === undefined || input?.origin === null ? null : JSON.stringify(input.origin);
    const rawExpires = Math.trunc(Number(input?.expiresAt));
    const expiresAt = Number.isFinite(rawExpires) && rawExpires > 0 ? rawExpires : 0;
    const now = Date.now();
    const existing = this.getKnowledgeDocumentByRef(sourceType, sourceRef);
    if (existing) {
      const existingRow = this.stmt('SELECT * FROM knowledge_documents WHERE id = ?').get(existing.id) as
        | KnowledgeDocumentRow
        | undefined;
      const status: KnowledgeDocStatus = existing.status === 'manual_invalid' ? 'manual_invalid' : wantStatus ?? 'valid';
      const tx = this.db.transaction(() => {
        this.stmt(
          `UPDATE knowledge_documents
              SET url = ?, title = ?, snippet = ?, source = ?, published_at = ?, origin_json = ?,
                  expires_at = ?, status = ?, updated_at = ?
            WHERE id = ?`
        ).run(
          str(input?.url) || existing.url,
          str(input?.title) || existing.title,
          str(input?.snippet) || existing.snippet,
          str(input?.source) || existing.source,
          str(input?.publishedAt) || existing.publishedAt,
          originJson ?? existingRow?.origin_json ?? null,
          expiresAt > 0 ? expiresAt : existing.expiresAt,
          status,
          now,
          existing.id
        );
        if (body !== null) {
          const written = this.writeKnowledgeBodyFile(existing.id, body);
          this.stmt('UPDATE knowledge_documents SET body_file = ?, body_chars = ? WHERE id = ?').run(
            written.bodyFile,
            written.bodyChars,
            existing.id
          );
        }
        const refreshed = this.getKnowledgeDocument(existing.id) as KnowledgeDocumentSummary;
        this.indexKnowledgeDocTx(refreshed, body !== null ? body : this.readKnowledgeBodyFile(refreshed.bodyFile));
        this.refreshQueriesForDocument(existing.id);
      });
      tx();
      return { document: this.getKnowledgeDocument(existing.id) as KnowledgeDocumentSummary, created: false };
    }
    const rawId = typeof input?.id === 'string' ? input.id.trim() : '';
    const id = /^[A-Za-z0-9_-]{1,64}$/.test(rawId) ? rawId : uuid();
    const status: KnowledgeDocStatus = wantStatus ?? 'valid';
    const checkedAt =
      input?.lastCheckedAt === undefined || input?.lastCheckedAt === null || !Number.isFinite(Number(input.lastCheckedAt))
        ? null
        : Math.trunc(Number(input.lastCheckedAt));
    const usedAt =
      input?.lastUsedAt === undefined || input?.lastUsedAt === null || !Number.isFinite(Number(input.lastUsedAt))
        ? null
        : Math.trunc(Number(input.lastUsedAt));
    try {
      const tx = this.db.transaction(() => {
        this.stmt(
          `INSERT INTO knowledge_documents
             (id, source_type, source_ref, url, title, snippet, source, published_at, status, content_hash,
              body_file, body_chars, origin_json, created_at, updated_at, last_checked_at, last_used_at, expires_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, ?, ?, ?, ?, ?, ?)`
        ).run(
          id,
          sourceType,
          sourceRef,
          str(input?.url),
          str(input?.title),
          str(input?.snippet),
          str(input?.source),
          str(input?.publishedAt) || null,
          status,
          str(input?.contentHash) || null,
          originJson,
          now,
          now,
          checkedAt,
          usedAt,
          expiresAt
        );
        if (body !== null) {
          const written = this.writeKnowledgeBodyFile(id, body);
          this.stmt('UPDATE knowledge_documents SET body_file = ?, body_chars = ? WHERE id = ?').run(
            written.bodyFile,
            written.bodyChars,
            id
          );
        }
        const created = this.getKnowledgeDocument(id) as KnowledgeDocumentSummary;
        this.indexKnowledgeDocTx(created, body ?? '');
      });
      tx();
    } catch (err) {
      this.removeKnowledgeBodyFile(id);
      throw err;
    }
    return { document: this.getKnowledgeDocument(id) as KnowledgeDocumentSummary, created: true };
  }

  /** 设置文档状态；传 at 时同时更新 last_checked_at，并重算引用它的查询计数。 */
  setKnowledgeDocumentStatus(id: string, status: KnowledgeDocStatus, at?: number): boolean {
    if (!KNOWLEDGE_DOC_STATUS.includes(status)) {
      throw new BadRequestError(`未知的知识库文档状态：${String(status)}`);
    }
    const docId = String(id ?? '');
    const exists = this.stmt('SELECT id FROM knowledge_documents WHERE id = ?').get(docId) as
      | { id: string }
      | undefined;
    if (!exists) return false;
    const hasAt = at !== undefined && at !== null && Number.isFinite(Number(at));
    const tx = this.db.transaction(() => {
      if (hasAt) {
        this.stmt('UPDATE knowledge_documents SET status = ?, last_checked_at = ? WHERE id = ?').run(
          status,
          Math.trunc(Number(at)),
          docId
        );
      } else {
        this.stmt('UPDATE knowledge_documents SET status = ? WHERE id = ?').run(status, docId);
      }
      this.refreshQueriesForDocument(docId);
    });
    tx();
    return true;
  }

  /**
   * 复验写回文档：同时更新状态、内容哈希与最近校验时间，并重算引用它的查询计数。
   * `contentHash` 为空时保持原哈希（例如网络失败 / 非 2xx，本次没有可比内容）。
   */
  setKnowledgeDocumentCheck(
    id: string,
    check: { status: KnowledgeDocStatus; contentHash?: string | null; checkedAt?: number }
  ): boolean {
    const status = check?.status;
    if (!KNOWLEDGE_DOC_STATUS.includes(status)) {
      throw new BadRequestError(`未知的知识库文档状态：${String(status)}`);
    }
    const docId = String(id ?? '');
    const exists = this.stmt('SELECT id FROM knowledge_documents WHERE id = ?').get(docId) as
      | { id: string }
      | undefined;
    if (!exists) return false;
    const hash = typeof check?.contentHash === 'string' && check.contentHash ? check.contentHash : null;
    const rawAt = Number(check?.checkedAt);
    const checkedAt = Number.isFinite(rawAt) ? Math.trunc(rawAt) : Date.now();
    const tx = this.db.transaction(() => {
      this.stmt(
        `UPDATE knowledge_documents
            SET status = ?, content_hash = COALESCE(?, content_hash), last_checked_at = ?
          WHERE id = ?`
      ).run(status, hash, checkedAt, docId);
      this.refreshQueriesForDocument(docId);
    });
    tx();
    return true;
  }

  /** 记录文档最近一次被使用（缓存命中 / 再次入缓存）的时间。 */
  markKnowledgeDocumentUsed(id: string, at: number): boolean {
    const ts = Number.isFinite(Number(at)) ? Math.trunc(Number(at)) : Date.now();
    return (
      this.stmt('UPDATE knowledge_documents SET last_used_at = ? WHERE id = ?').run(ts, String(id ?? '')).changes > 0
    );
  }

  /** 读取文档正文切片（默认 4000 字、单次上限 20000）；文档不存在返回 null。 */
  readKnowledgeBody(
    id: string,
    opts: { offset?: number; length?: number } = {}
  ): { text: string; totalChars: number; offset: number; length: number; truncated: boolean } | null {
    const doc = this.getKnowledgeDocument(id);
    if (!doc) return null;
    return sliceBody(this.readKnowledgeBodyFile(doc.bodyFile), opts.offset, opts.length);
  }

  /** 删除文档：连同 FTS 行、引用它的查询关联项与正文文件一并清理，并重算受影响查询的计数。 */
  deleteKnowledgeDocument(id: string): boolean {
    const docId = String(id ?? '');
    const row = this.stmt('SELECT id FROM knowledge_documents WHERE id = ?').get(docId) as
      | { id: string }
      | undefined;
    if (!row) return false;
    const queryRows = this.stmt('SELECT DISTINCT query_id FROM knowledge_query_items WHERE doc_id = ?').all(
      docId
    ) as Array<{ query_id: string }>;
    const tx = this.db.transaction(() => {
      this.stmt('DELETE FROM knowledge_fts WHERE doc_id = ?').run(docId);
      this.stmt('DELETE FROM knowledge_query_items WHERE doc_id = ?').run(docId);
      this.stmt('DELETE FROM knowledge_documents WHERE id = ?').run(docId);
      for (const q of queryRows) this.refreshKnowledgeCounts(q.query_id);
    });
    tx();
    this.removeKnowledgeBodyFile(docId);
    return true;
  }

  getKnowledgeQuery(id: string): KnowledgeQuerySummary | null {
    const row = this.stmt('SELECT * FROM knowledge_queries WHERE id = ?').get(String(id ?? '')) as
      | KnowledgeQueryRow
      | undefined;
    return row ? this.mapKnowledgeQuery(row) : null;
  }

  /** 按缓存键（`cacheKeyFor` 生成）查查询缓存；不存在返回 null。 */
  getKnowledgeQueryByKey(cacheKey: string): KnowledgeQuerySummary | null {
    const key = String(cacheKey ?? '');
    if (!key) return null;
    const row = this.stmt('SELECT * FROM knowledge_queries WHERE cache_key = ?').get(key) as
      | KnowledgeQueryRow
      | undefined;
    return row ? this.mapKnowledgeQuery(row) : null;
  }
  /**
   * 写入 / 刷新查询缓存：按 cacheKey 唯一去重。
   * - 新建：生成 id，状态 valid，记录 created_at / last_verified_at；
   * - 命中已有：保留 id 与 created_at，更新 query / site / freshness / provider / expiresAt，
   *   状态重置为 valid 并清空旧关联项（文档本身保留在知识库），由调用方随后 insertKnowledgeQueryItems。
   */
  upsertKnowledgeQuery(input: KnowledgeQueryInput): { query: KnowledgeQuerySummary; created: boolean } {
    const cacheKey = String(input?.cacheKey ?? '').trim();
    if (!cacheKey) throw new BadRequestError('cacheKey 不能为空');
    const query = String(input?.query ?? '').trim();
    const site = input?.site === undefined || input?.site === null || input?.site === '' ? null : String(input.site);
    const freshness =
      input?.freshness === undefined || input?.freshness === null || input?.freshness === ''
        ? null
        : String(input.freshness);
    const provider = String(input?.provider ?? '');
    const expiresAt = Math.trunc(Number(input?.expiresAt) || 0);
    const now = Date.now();
    const existing = this.stmt('SELECT * FROM knowledge_queries WHERE cache_key = ?').get(cacheKey) as
      | KnowledgeQueryRow
      | undefined;
    if (existing) {
      const tx = this.db.transaction(() => {
        this.stmt(
          `UPDATE knowledge_queries
              SET query = ?, site = ?, freshness = ?, provider = ?, status = 'valid',
                  last_verified_at = ?, expires_at = ?
            WHERE id = ?`
        ).run(query, site, freshness, provider, now, expiresAt, existing.id);
        this.clearKnowledgeQueryItemsTx(existing.id);
      });
      tx();
      return { query: this.getKnowledgeQuery(existing.id) as KnowledgeQuerySummary, created: false };
    }
    const id = uuid();
    this.stmt(
      `INSERT INTO knowledge_queries
        (id, cache_key, query, site, freshness, provider, status, created_at, last_hit_at, last_verified_at, expires_at, result_count, valid_count)
       VALUES (?, ?, ?, ?, ?, ?, 'valid', ?, NULL, ?, ?, 0, 0)`
    ).run(id, cacheKey, query, site, freshness, provider, now, now, expiresAt);
    return { query: this.getKnowledgeQuery(id) as KnowledgeQuerySummary, created: true };
  }

  /**
   * 批量关联查询缓存与文档：每项给 `doc` 时先按 (source_type, source_ref) 去重 upsert 文档，
   * 再写关联行（rank / title / snippet / source / published_at），最后重算 result_count / valid_count。
   * 同一查询下重复的 docId 只保留先出现的一条（rank 更小者优先）；title 等缺省回退文档自身字段。
   */
  insertKnowledgeQueryItems(queryId: string, items: KnowledgeQueryItemInput[]): KnowledgeQueryItem[] {
    const query = this.getKnowledgeQuery(queryId);
    if (!query) throw new NotFoundError(`知识查询缓存不存在：${queryId}`);
    const list = Array.isArray(items) ? items : [];
    const inserted: string[] = [];
    const tx = this.db.transaction(() => {
      const now = Date.now();
      const seen = new Set<string>();
      list.forEach((item, index) => {
        let docId = String(item?.docId ?? '').trim();
        if (!docId && item?.doc) {
          docId = this.upsertKnowledgeDocument(item.doc).document.id;
        }
        if (!docId) return;
        const doc = this.getKnowledgeDocument(docId);
        if (!doc) throw new NotFoundError(`知识库文档不存在：${docId}`);
        if (seen.has(docId)) return;
        seen.add(docId);
        const rawId = typeof item?.id === 'string' ? item.id.trim() : '';
        const id = /^[A-Za-z0-9_-]{1,64}$/.test(rawId) ? rawId : uuid();
        const rank = Number.isFinite(Number(item?.rank)) ? Math.trunc(Number(item?.rank)) : index;
        const publishedAt =
          item?.publishedAt === undefined || item?.publishedAt === null || item?.publishedAt === ''
            ? doc.publishedAt
            : String(item.publishedAt);
        this.stmt(
          `INSERT INTO knowledge_query_items
             (id, query_id, doc_id, rank, title, snippet, source, published_at, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
          id,
          queryId,
          docId,
          rank,
          String(item?.title ?? '') || doc.title,
          String(item?.snippet ?? '') || doc.snippet,
          String(item?.source ?? '') || doc.source,
          publishedAt,
          now
        );
        inserted.push(id);
      });
      this.refreshKnowledgeCounts(queryId);
    });
    tx();
    return inserted.map((id) => this.getKnowledgeQueryItem(id)).filter((x): x is KnowledgeQueryItem => !!x);
  }

  /** 查询缓存下的关联项（link JOIN 文档，按 rank 升序）；状态 / 哈希 / 正文路径取自文档层。 */
  getKnowledgeQueryItems(queryId: string): KnowledgeQueryItem[] {
    const rows = this.stmt(
      `SELECT i.id, i.query_id, i.doc_id, i.rank, i.title, i.snippet, i.source, i.published_at,
              d.url, d.source_type, d.status, d.content_hash, d.last_checked_at, d.body_file
         FROM knowledge_query_items i
         JOIN knowledge_documents d ON d.id = i.doc_id
        WHERE i.query_id = ?
        ORDER BY i.rank ASC, i.rowid ASC`
    ).all(String(queryId ?? '')) as KnowledgeQueryItemRow[];
    return rows.map((row) => this.mapKnowledgeQueryItem(row));
  }

  getKnowledgeQueryItem(id: string): KnowledgeQueryItem | null {
    const row = this.stmt(
      `SELECT i.id, i.query_id, i.doc_id, i.rank, i.title, i.snippet, i.source, i.published_at,
              d.url, d.source_type, d.status, d.content_hash, d.last_checked_at, d.body_file
         FROM knowledge_query_items i
         JOIN knowledge_documents d ON d.id = i.doc_id
        WHERE i.id = ?`
    ).get(String(id ?? '')) as KnowledgeQueryItemRow | undefined;
    return row ? this.mapKnowledgeQueryItem(row) : null;
  }

  /** 记录一次查询缓存命中时间（不改变状态）。 */
  markKnowledgeQueryHit(id: string, at: number): boolean {
    const ts = Number.isFinite(Number(at)) ? Math.trunc(Number(at)) : Date.now();
    return (
      this.stmt('UPDATE knowledge_queries SET last_hit_at = ? WHERE id = ?').run(ts, String(id ?? '')).changes > 0
    );
  }

  /** 设置查询缓存状态（valid / stale / manual_invalid）。 */
  setKnowledgeQueryStatus(id: string, status: KnowledgeQueryStatus): boolean {
    if (!KNOWLEDGE_QUERY_STATUS.includes(status)) {
      throw new BadRequestError(`未知的知识查询缓存状态：${String(status)}`);
    }
    return (
      this.stmt('UPDATE knowledge_queries SET status = ? WHERE id = ?').run(status, String(id ?? '')).changes > 0
    );
  }

  /** 记录查询缓存最近一次在线复验时间（不改状态）。 */
  touchKnowledgeQueryVerified(id: string, at: number): boolean {
    const ts = Number.isFinite(Number(at)) ? Math.trunc(Number(at)) : Date.now();
    return (
      this.stmt('UPDATE knowledge_queries SET last_verified_at = ? WHERE id = ?').run(ts, String(id ?? '')).changes >
      0
    );
  }

  /** 删除查询缓存：连同关联项一并清理（文档本身保留在知识库）；返回是否删除了查询。 */
  deleteKnowledgeQuery(id: string): boolean {
    const key = String(id ?? '');
    const row = this.stmt('SELECT id FROM knowledge_queries WHERE id = ?').get(key) as { id: string } | undefined;
    if (!row) return false;
    const tx = this.db.transaction(() => {
      this.stmt('DELETE FROM knowledge_query_items WHERE query_id = ?').run(key);
      this.stmt('DELETE FROM knowledge_queries WHERE id = ?').run(key);
    });
    tx();
    return true;
  }

  /**
   * 旧库一次性迁移：`search_cache_*`（联网搜索本地缓存的旧形态）→ `knowledge_*`。
   * - entries → knowledge_queries（保留 id / cache_key 等全部列）；
   * - items 按 `canonicalizeUrl` 去重 → knowledge_documents（source_type='web'，source_ref=规范化 URL；
   *   同一 URL 的多个结果项合并为一篇文档，状态取最可用：valid > unverified > changed > dead > manual_invalid）；
   *   正文文件从 <dataDir>/search-cache/<entryId>/<itemId>.txt 复制到 <dataDir>/knowledge/<docId>.txt 并写入 knowledge_fts（含正文）；
   * - items → knowledge_query_items 关联（沿用原 item id 作 link id 与 rank）。
   * 迁移与 DROP 旧表在同一事务内；提交后再删除 <dataDir>/search-cache 目录。
   * 无旧表时直接返回（幂等）；任何一步失败只记录日志并保留旧表，下次启动重试。
   */
  private migrateSearchCacheToKnowledge(): void {
    const hasTable = (name: string): boolean =>
      !!this.stmt("SELECT name FROM sqlite_master WHERE type IN ('table') AND name = ?").get(name);
    const legacyEntries = hasTable('search_cache_entries');
    const legacyItems = hasTable('search_cache_items');
    const legacyFts = hasTable('search_cache_fts');
    if (!legacyEntries && !legacyItems && !legacyFts) return;
    const numOrNull = (v: unknown): number | null =>
      v === null || v === undefined || !Number.isFinite(Number(v)) ? null : Math.trunc(Number(v));
    const statusRank: Record<string, number> = { valid: 5, unverified: 4, changed: 3, dead: 2, manual_invalid: 1 };
    const betterStatus = (a: string, b: string): string => ((statusRank[a] ?? 0) >= (statusRank[b] ?? 0) ? a : b);
    const legacyRoot = path.resolve(this.dataDir, 'search-cache');
    const readLegacyBody = (rel: string): string => {
      if (!rel) return '';
      const abs = path.resolve(legacyRoot, rel);
      const inside = path.relative(legacyRoot, abs);
      if (!inside || inside.startsWith('..') || path.isAbsolute(inside)) return '';
      try {
        return fs.readFileSync(abs, 'utf8');
      } catch {
        return '';
      }
    };
    try {
      const entries = legacyEntries
        ? (this.stmt('SELECT * FROM search_cache_entries ORDER BY created_at ASC, rowid ASC').all() as Array<
            Record<string, any>
          >)
        : [];
      const items = legacyItems
        ? (this.stmt('SELECT * FROM search_cache_items ORDER BY entry_id ASC, rank ASC, rowid ASC').all() as Array<
            Record<string, any>
          >)
        : [];
      const entryCreated = new Map<string, number>();
      const entryProvider = new Map<string, string>();
      const entryExpires = new Map<string, number>();
      const tx = this.db.transaction(() => {
        const now = Date.now();
        for (const e of entries) {
          const id = String(e.id ?? '');
          if (!id) continue;
          entryCreated.set(id, Number(e.created_at) || now);
          entryProvider.set(id, String(e.provider ?? ''));
          entryExpires.set(id, Number(e.expires_at) || 0);
          this.stmt(
            `INSERT OR REPLACE INTO knowledge_queries
               (id, cache_key, query, site, freshness, provider, status, created_at, last_hit_at, last_verified_at, expires_at, result_count, valid_count)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0)`
          ).run(
            id,
            String(e.cache_key ?? ''),
            String(e.query ?? ''),
            e.site ?? null,
            e.freshness ?? null,
            String(e.provider ?? ''),
            (KNOWLEDGE_QUERY_STATUS as string[]).includes(String(e.status)) ? String(e.status) : 'valid',
            Number(e.created_at) || now,
            numOrNull(e.last_hit_at),
            numOrNull(e.last_verified_at),
            Number(e.expires_at) || 0
          );
        }
        const docIdByRef = new Map<string, string>();
        for (const item of items) {
          const entryId = String(item.entry_id ?? '');
          const legacyItemId = String(item.id ?? '');
          const url = String(item.url ?? '');
          const sourceRef = canonicalizeUrl(url) || String(item.title ?? '').trim().toLowerCase() || legacyItemId;
          if (!sourceRef) continue;
          const rawStatus = (KNOWLEDGE_DOC_STATUS as string[]).includes(String(item.status))
            ? String(item.status)
            : 'valid';
          const created = entryCreated.get(entryId) ?? now;
          const legacyBodyRel =
            typeof item.body_file === 'string' && item.body_file
              ? String(item.body_file)
              : legacyItemId
                ? `${entryId}/${legacyItemId}.txt`
                : '';
          const body = readLegacyBody(legacyBodyRel);
          let docId = docIdByRef.get(sourceRef) ?? '';
          const existing = docId ? this.getKnowledgeDocument(docId) : this.getKnowledgeDocumentByRef('web', sourceRef);
          if (existing) {
              docId = existing.id;
              const merged = betterStatus(existing.status, rawStatus);
              const fillBody = !existing.bodyFile && body ? body : null;
              const written = fillBody ? this.writeKnowledgeBodyFile(docId, fillBody) : null;
              this.stmt(
                `UPDATE knowledge_documents
                    SET status = ?, title = CASE WHEN title = '' THEN ? ELSE title END,
                        snippet = CASE WHEN snippet = '' THEN ? ELSE snippet END,
                        source = CASE WHEN source = '' THEN ? ELSE source END,
                        published_at = COALESCE(published_at, ?),
                        content_hash = COALESCE(content_hash, ?),
                        body_file = COALESCE(?, body_file), body_chars = COALESCE(?, body_chars)
                  WHERE id = ?`
              ).run(
                merged,
                String(item.title ?? ''),
                String(item.snippet ?? ''),
                String(item.source ?? ''),
                item.published_at ?? null,
                item.content_hash ?? null,
                written ? written.bodyFile : null,
                written ? written.bodyChars : null,
                docId
              );
              const mergedDoc = this.getKnowledgeDocument(docId) as KnowledgeDocumentSummary;
              this.indexKnowledgeDocTx(mergedDoc, this.readKnowledgeBodyFile(mergedDoc.bodyFile));
            } else {
              const rawDocId = /^[A-Za-z0-9_-]{1,64}$/.test(legacyItemId) ? legacyItemId : '';
              docId = rawDocId && !this.getKnowledgeDocument(rawDocId) ? rawDocId : uuid();
              const written = body ? this.writeKnowledgeBodyFile(docId, body) : { bodyFile: null, bodyChars: 0 };
              this.stmt(
                `INSERT INTO knowledge_documents
                   (id, source_type, source_ref, url, title, snippet, source, published_at, status, content_hash,
                    body_file, body_chars, origin_json, created_at, updated_at, last_checked_at, last_used_at, expires_at)
                 VALUES (?, 'web', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
              ).run(
                docId,
                sourceRef,
                url,
                String(item.title ?? ''),
                String(item.snippet ?? ''),
                String(item.source ?? entryProvider.get(entryId) ?? ''),
                item.published_at ?? null,
                rawStatus,
                item.content_hash ?? null,
                written.bodyFile,
                written.bodyChars,
                JSON.stringify({ migratedFrom: 'search_cache', provider: entryProvider.get(entryId) ?? '' }),
                created,
                now,
                numOrNull(item.last_checked_at),
                null,
                entryExpires.get(entryId) ?? 0
              );
              const doc = this.getKnowledgeDocument(docId) as KnowledgeDocumentSummary;
              this.indexKnowledgeDocTx(doc, body);
          }
          docIdByRef.set(sourceRef, docId);
          const rawLinkId = /^[A-Za-z0-9_-]{1,64}$/.test(legacyItemId) ? legacyItemId : uuid();
          this.stmt(
            `INSERT OR IGNORE INTO knowledge_query_items
               (id, query_id, doc_id, rank, title, snippet, source, published_at, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
          ).run(
            rawLinkId,
            entryId,
            docId,
            Number(item.rank) || 0,
            String(item.title ?? ''),
            String(item.snippet ?? ''),
            String(item.source ?? ''),
            item.published_at ?? null,
            created
          );
        }
        const queryIds = this.stmt('SELECT id FROM knowledge_queries').all() as Array<{ id: string }>;
        for (const q of queryIds) this.refreshKnowledgeCounts(q.id);
        this.db.exec(
          'DROP TABLE IF EXISTS search_cache_fts; DROP TABLE IF EXISTS search_cache_items; DROP TABLE IF EXISTS search_cache_entries;'
        );
      });
      tx();
    } catch (err) {
      console.error('[web] 知识库一期迁移（search_cache_* → knowledge_*）失败，保留旧表下次重试:', err);
      return;
    }
    try {
      const root = path.resolve(this.dataDir);
      const rel = path.relative(root, legacyRoot);
      if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
        fs.rmSync(legacyRoot, { recursive: true, force: true });
      }
    } catch (err) {
      console.error('[web] 知识库一期迁移：删除旧 search-cache 目录失败:', err);
    }
  }
}

export { ProviderConfig };
export { WebStore as Store };
