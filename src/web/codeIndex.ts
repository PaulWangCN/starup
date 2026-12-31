/**
 * CodeGraph：大型项目代码索引与图谱服务。
 *
 * 特点：
 * - 增量：按文件 mtime/size 只重新解析变化文件；SQLite 默认持久化在 dataDir/code-index/<rootHash>.db，可通过设置 indexDir 自定义目录；
 * - 低 token：code_search / code_references / code_context / 仓库地图只返回定位所需的最小片段；
 * - 不漏引用：TS/JS 语法级抽取 + 本地导入绑定解析；非 TS 语言词法级索引 + 显式标注置信度；
 * - 可观测：每次 Agent 工具调用记录“按整文件读取估算”的节省量，用于控制台展示，不冒充真实账单。
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { Worker } from 'worker_threads';
import Database, { type SqliteDatabase, type SqliteStatement } from '../core/persistence/sqlite';
import {
  CodeImport,
  CodeSymbol,
  FileIndexData,
  SKIPPED_DIRS,
  SUPPORTED_EXTENSIONS,
  codeTerms,
  fileTerms,
  isIndexableFile,
  languageOf,
  parseSourceFile,
} from './codeIndexParser';
import {
  CallEdge,
  CompiledGraph,
  compileGraph,
  isTestPath,
  topSymbols,
} from './codeIndexGraph';
import { computeCodeImpact, type CodeImpactOptions, type CodeImpactResult } from './codeIntelligence';
// 共享纯类型统一来自单一类型源；仅类型导入/导出，运行期零依赖、零代码生成。
import type { CodeGraphNode, CodeGraphSettings, CodeGraphUsage } from '../shared/apiTypes';
export type { CodeGraphNode, CodeGraphSettings, CodeGraphUsage } from '../shared/apiTypes';

export { estimateTokens } from './codeIndexParser';
export type { CodeSymbol } from './codeIndexParser';

const SCHEMA_VERSION = '1';
const MAX_FILES = 20_000;
const MAX_FILE_BYTES = 512 * 1024;
const MAX_TOTAL_BYTES = 96 * 1024 * 1024;
const DEFAULT_SYNC_TTL_MS = 1_500;
// 冷建/增量同步分批提交：每批最多文件数或本批墙钟耗时阈值，满足其一即落一批事务，
// 被超时终止/崩溃后已提交批次保留，下次只重做剩余变更，避免大仓永远冷建失败。
const SYNC_BATCH_MAX_FILES = 48;
const SYNC_BATCH_MAX_MS = 2_500;
// SQLite 默认的 WAL 自动 checkpoint 阈值（页）：批量期间临时关闭，全部批次完成后恢复，避免每批 COMMIT 都触发一次 checkpoint。
const SYNC_WAL_AUTOCHECKPOINT_PAGES = 1_000;
const DEFAULT_LIMIT = 12;
const MAX_LIMIT = 50;
const POSTINGS_LIMIT = 12_000;
const MAX_TEXT_MATCHES = 2_000;
const MAX_CONTEXT_CHARS = 8_200;
const MAX_REF_LIMIT = 100;
const ACTIVITY_LIMIT = 20;
// regex / 单字符退化为按文件全文扫描：给一个时间预算，避免极稀有匹配时在主线程/查询线程长时间无法返回。
const FULL_SCAN_BUDGET_MS = 8_000;

export interface CodeGraphActivity {
  at: string;
  kind: string;
  text: string;
}

/** 可通过 worker_threads 传给后台索引任务的纯 JSON 载荷。 */
export interface CodeIndexJobPayload {
  dataDir: string;
  /** 当前生效的索引目录绝对路径；worker 显式使用它而非重新从设置解析。 */
  indexDir?: string;
  root: string;
  mode: 'rebuild' | 'sync';
  info: { workspaceId?: string; workspaceName?: string };
  force?: boolean;
}

/** 测试可注入的后台任务执行器；默认在编译产物中用 worker_threads 运行。 */
export type CodeIndexJobRunner = (payload: CodeIndexJobPayload) => Promise<CodeIndexStatus>;

export interface CodeIndexServiceOptions {
  jobRunner?: CodeIndexJobRunner;
  /** 显式指定初始索引目录（绝对路径），优先于 settings.json 中的配置。 */
  indexDir?: string;
}

export interface CodeIndexStatus {
  workspaceId: string;
  workspaceName: string;
  root: string;
  indexed: boolean;
  builtAt: string | null;
  updatedAt: string | null;
  lastSyncAt: string | null;
  files: number;
  lines: number;
  bytes: number;
  symbols: number;
  edges: number;
  references: number;
  languages: Record<string, number>;
  parseErrors: number;
  skipped: number;
  truncated: boolean;
  dbBytes: number;
  revision: number;
  syncing: boolean;
  /** 最近一次后台任务失败原因；成功启动/完成后清空。 */
  jobError?: string | null;
  /** 当前后台任务开始时间（ISO）；未运行时为 null。 */
  jobStartedAt?: string | null;
  /** 当前后台任务类型；未运行时为 null。 */
  jobMode?: 'rebuild' | 'sync' | null;
  /** 当前实际生效的索引目录绝对路径（默认 dataDir/code-index 或自定义目录）。 */
  indexDirResolved: string;
  settings: CodeGraphSettings;
  usage: CodeGraphUsage;
  recentActivity: CodeGraphActivity[];
}

export type SearchMode = 'auto' | 'symbol' | 'text' | 'regex';

export interface CodeSearchItem {
  file: string;
  line: number;
  text: string;
  kind: 'symbol' | 'text' | 'import' | 'path' | 'regex';
  symbol?: {
    name: string;
    kind: string;
    line: number;
    endLine: number;
    signature?: string;
    exported?: boolean;
    parent?: string;
  };
  score: number;
}

export interface CodeSearchResult {
  workspaceId: string;
  query: string;
  mode: 'symbol' | 'text' | 'regex';
  tookMs: number;
  total: number;
  results: CodeSearchItem[];
  truncated: boolean;
}

export type ReferenceConfidence = 'high' | 'medium' | 'low';

export interface CodeReferenceHit {
  file: string;
  line: number;
  text: string;
  kind: 'call' | 'reference' | 'import' | 'reexport';
  confidence: ReferenceConfidence;
  label?: string;
}

export interface CodeReferencesResult {
  workspaceId: string;
  symbol: string;
  fileFilter?: string;
  definitions: CodeSymbol[];
  definitionTotal: number;
  hits: CodeReferenceHit[];
  totalHits: number;
  callers: number;
  importers: number;
  truncated: boolean;
  tookMs: number;
  baselineFiles: number;
  baselineBytes: number;
  savedChars: number;
}

/** 所有代码检索/分析查询共享的归属与复用选项。 */
export interface CodeIndexQueryOptions {
  /** 用量与活动记录写入的索引根目录；隔离 worktree 会话应指向所属工作区根目录，页面才能看到统计。 */
  usageRoot?: string;
  /** 当前根目录还没有索引库时，可从该根目录的现有索引库播种（复用解析结果，避免每个 worktree 冷建整库）。 */
  seedRoot?: string;
}

export interface CodeSearchOptions extends CodeIndexQueryOptions {
  workspaceId?: string;
  mode?: SearchMode;
  limit?: number;
  file?: string;
  record?: boolean;
}

export interface CodeReferenceOptions extends CodeIndexQueryOptions {
  workspaceId?: string;
  file?: string;
  limit?: number;
  record?: boolean;
}

export interface CodeContextOptions extends CodeIndexQueryOptions {
  symbol?: string;
  depth?: number;
  record?: boolean;
}

export interface CodeImpactServiceOptions extends CodeImpactOptions, CodeIndexQueryOptions {
  record?: boolean;
}

export interface CodeGraphData {
  status: CodeIndexStatus;
  nodes: CodeGraphNode[];
  edges: { from: string; to: string; kind: 'import' | 'call'; weight: number }[];
  totalFiles: number;
  totalEdges: number;
  truncated: boolean;
  focus: string | null;
}

interface Handle {
  key: string;
  root: string;
  db: SqliteDatabase;
  revision: number;
  lastSyncAt: number;
  graph: CompiledGraph | null;
  graphRevision: number;
}

interface ScanFile {
  rel: string;
  mtime: number;
  size: number;
}

interface ScanResult {
  files: ScanFile[];
  skipped: number;
  truncated: boolean;
}

function nowIso(): string {
  return new Date().toISOString();
}

function clamp(n: number, lo: number, hi: number): number {
  if (!Number.isFinite(n)) return lo;
  return Math.min(hi, Math.max(lo, Math.floor(n)));
}

function normalizeFilter(file?: string): string {
  return (file || '').trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+/g, '/').toLowerCase();
}

function normalizeRelPath(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+/g, '/');
}

function clipLine(text: string, max = 240): string {
  const s = text.replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

function defaultUsage(): CodeGraphUsage {
  return { searches: 0, references: 0, contexts: 0, impacts: 0, toolCalls: 0, savedChars: 0, savedTokensEstimate: 0 };
}

function defaultSettings(): CodeGraphSettings {
  return { enabled: true, indexDir: '' };
}

const INDEX_FILE_PATTERN = /^[0-9a-f]{40}\.db(-wal|-shm)?$/;

function usageTokens(savedChars: number): number {
  return Math.max(0, Math.ceil(savedChars / 4));
}

function parseJson<T>(text: unknown, fallback: T): T {
  if (typeof text !== 'string' || !text) return fallback;
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}

export class CodeIndexService {
  private indexDir: string;
  private readonly settingsDir: string;
  private readonly settingsPath: string;
  private readonly handles = new Map<string, Handle>();
  /** 外部查询线程注册的释放器：索引文件被迁移/删除前等待它完成（可异步），先让线程关闭 SQLite 连接。 */
  private readonly externalReleasers = new Set<() => void | Promise<void>>();
  /**
   * 维护区间计数：`updateSettings` 切索引目录 / `rebuild` 在 await 释放查询线程期间，
   * 主线程仍会处理其它请求；计数 > 0 时 activeJobMessageFor 拒绝新查询，避免命中过渡态目录。
   */
  private maintenanceDepth = 0;
  private readonly activeJobs = new Map<
    string,
    {
      mode: 'rebuild' | 'sync';
      base: CodeIndexStatus;
      startedAt: string;
      onDone?: (status: CodeIndexStatus) => void;
    }
  >();
  private readonly workers = new Map<string, Worker>();
  private readonly jobErrors = new Map<string, string>();
  private settingsCache: CodeGraphSettings | null = null;
  private readonly maxHandles = 4;

  constructor(private readonly dataDir: string, private readonly options: CodeIndexServiceOptions = {}) {
    // settings.json 固定放在默认目录（与旧版位置一致），避免索引目录可配置后出现“设置自举”问题。
    this.settingsDir = path.resolve(dataDir, 'code-index');
    this.settingsPath = path.join(this.settingsDir, 'settings.json');
    fs.mkdirSync(this.settingsDir, { recursive: true });
    const explicit = typeof options.indexDir === 'string' ? options.indexDir.trim() : '';
    if (explicit) {
      this.indexDir = path.resolve(explicit);
    } else {
      this.indexDir = this.resolveIndexDir(this.getSettings());
    }
    if (this.indexDir !== this.settingsDir) {
      try {
        fs.mkdirSync(this.indexDir, { recursive: true });
      } catch {
        // 自定义目录暂不可用时由后续读写/状态接口暴露，不让构造阶段整体失败。
      }
    }
  }

  /** 当前生效的索引目录绝对路径（异步查询客户端据此感知设置变更并重建线程）。 */
  currentIndexDir(): string {
    return this.indexDir;
  }

  /** 构造时传入的数据目录（查询线程需要以同一目录创建独立实例）。 */
  currentDataDir(): string {
    return this.dataDir;
  }

  // ───────────────────────────── 设置 ─────────────────────────────

  private resolveIndexDir(settings: CodeGraphSettings): string {
    const raw = typeof settings.indexDir === 'string' ? settings.indexDir.trim() : '';
    if (!raw) return this.settingsDir;
    return path.isAbsolute(raw) ? path.resolve(raw) : this.settingsDir;
  }

  getSettings(): CodeGraphSettings {
    if (this.settingsCache) return { ...this.settingsCache };
    let parsed: Partial<CodeGraphSettings> = {};
    try {
      if (fs.existsSync(this.settingsPath)) parsed = JSON.parse(fs.readFileSync(this.settingsPath, 'utf8')) || {};
    } catch {
      parsed = {};
    }
    const s = defaultSettings();
    if (typeof parsed.enabled === 'boolean') s.enabled = parsed.enabled;
    if (typeof parsed.indexDir === 'string') {
      const raw = parsed.indexDir.trim();
      // 仅接受绝对路径；非法/相对路径回退为默认（空字符串）。
      s.indexDir = raw && path.isAbsolute(raw) ? path.resolve(raw) : '';
    }
    this.settingsCache = s;
    return { ...s };
  }

  private writeSettings(settings: CodeGraphSettings): void {
    try {
      fs.mkdirSync(this.settingsDir, { recursive: true });
      const tmp = `${this.settingsPath}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(settings, null, 2), 'utf8');
      fs.renameSync(tmp, this.settingsPath);
    } catch (e: any) {
      try {
        fs.unlinkSync(`${this.settingsPath}.${process.pid}.tmp`);
      } catch {
        /* ignore */
      }
      throw new Error(`写入索引设置失败：${e?.message || e || '未知错误'}`);
    }
  }

  private ensureWritableDir(dir: string): void {
    let st: fs.Stats | null = null;
    try {
      st = fs.statSync(dir);
    } catch (e: any) {
      if (e?.code !== 'ENOENT') throw new Error(`索引目录不可用：${dir}（${e?.message || e}）`);
    }
    if (st && !st.isDirectory()) throw new Error(`索引目录路径已存在但不是目录：${dir}`);
    if (!st) {
      try {
        fs.mkdirSync(dir, { recursive: true });
      } catch (e: any) {
        throw new Error(`无法创建索引目录：${dir}（${e?.message || e}）`);
      }
    }
    const probe = path.join(dir, `.starup-write-probe-${process.pid}-${Date.now()}`);
    try {
      fs.writeFileSync(probe, 'ok', 'utf8');
      fs.unlinkSync(probe);
    } catch (e: any) {
      try {
        if (fs.existsSync(probe)) fs.unlinkSync(probe);
      } catch {
        /* ignore */
      }
      throw new Error(`索引目录不可写：${dir}（${e?.message || e}）`);
    }
  }

  private cancelBackgroundJobs(): void {
    for (const worker of this.workers.values()) {
      try {
        void worker.terminate();
      } catch {
        // ignore
      }
    }
    this.workers.clear();
    // 清空活动任务后，陈旧 worker 的迟到 resolve/reject（activeJobs.get(key) !== job）不会再改写状态。
    this.activeJobs.clear();
  }

  private moveFile(src: string, dst: string): void {
    try {
      fs.renameSync(src, dst);
    } catch (e: any) {
      if (e?.code !== 'EXDEV') throw e;
      // 跨盘（EXDEV）退回复制 + 删除；复制失败时清理半成品目标。
      try {
        fs.copyFileSync(src, dst);
        fs.unlinkSync(src);
      } catch (err) {
        try {
          if (fs.existsSync(dst)) fs.unlinkSync(dst);
        } catch {
          /* ignore */
        }
        throw err;
      }
    }
  }

  private rollbackMoved(moved: Array<{ from: string; to: string }>): void {
    for (let i = moved.length - 1; i >= 0; i--) {
      const { from, to } = moved[i];
      try {
        if (!fs.existsSync(to) || fs.existsSync(from)) continue;
        this.moveFile(to, from);
      } catch {
        // 回滚尽力而为，不覆盖原始错误。
      }
    }
  }

  private migrateIndexFiles(fromDir: string, toDir: string): Array<{ from: string; to: string }> {
    const moved: Array<{ from: string; to: string }> = [];
    let names: string[];
    try {
      names = fs.readdirSync(fromDir);
    } catch (e: any) {
      if (e?.code === 'ENOENT') return moved;
      throw new Error(`迁移索引文件失败：${e?.message || e}`);
    }
    try {
      for (const name of names) {
        if (!INDEX_FILE_PATTERN.test(name)) continue;
        const src = path.join(fromDir, name);
        const dst = path.join(toDir, name);
        // 目标已存在：保留目标文件，旧文件留在原处，避免覆盖已有索引。
        if (fs.existsSync(dst)) continue;
        this.moveFile(src, dst);
        moved.push({ from: src, to: dst });
      }
    } catch (e: any) {
      this.rollbackMoved(moved);
      throw new Error(`迁移索引文件失败：${e?.message || e}`);
    }
    return moved;
  }

  async updateSettings(patch: Partial<CodeGraphSettings>): Promise<CodeGraphSettings> {
    const cur = this.getSettings();
    const next: CodeGraphSettings = { ...cur };
    if (typeof patch?.enabled === 'boolean') next.enabled = patch.enabled;

    if (patch?.indexDir !== undefined) {
      if (typeof patch.indexDir !== 'string') throw new Error('indexDir 必须是字符串');
      const raw = patch.indexDir.trim();
      let target: string;
      if (!raw) {
        target = this.settingsDir;
        next.indexDir = '';
      } else {
        if (!path.isAbsolute(raw)) throw new Error('indexDir 必须是绝对路径');
        target = path.resolve(raw);
        next.indexDir = target;
      }
      // 先校验/创建目标目录并验证可写，再动后台任务与现有索引。
      this.ensureWritableDir(target);
      const changing = target !== this.indexDir;
      if (changing) {
        // 等待查询线程关库是异步窗口：期间主线程仍会处理其它请求，用 maintenanceDepth 拒绝新查询。
        this.maintenanceDepth++;
        try {
          this.cancelBackgroundJobs();
          await this.releaseExternalReleasers();
          for (const key of [...this.handles.keys()]) this.closeHandle(key);
          const moved = this.migrateIndexFiles(this.indexDir, target);
          try {
            this.writeSettings(next);
          } catch (e: any) {
            if (moved.length) this.rollbackMoved(moved);
            throw e instanceof Error ? e : new Error(String(e));
          }
          this.indexDir = target;
          this.settingsCache = next;
          return { ...next };
        } finally {
          this.maintenanceDepth--;
        }
      }
      try {
        this.writeSettings(next);
      } catch (e: any) {
        throw e instanceof Error ? e : new Error(String(e));
      }
      this.settingsCache = next;
      return { ...next };
    }

    try {
      this.writeSettings(next);
    } catch {
      // 仅开关变更保持原有宽松处理：设置写盘失败不应让 API 崩溃；仍更新进程内缓存。
    }
    this.settingsCache = next;
    return { ...next };
  }

  // ───────────────────────────── 路径与数据库句柄 ─────────────────────────────

  private canonical(root: string): string {
    const abs = path.resolve(root);
    try {
      return fs.realpathSync.native(abs);
    } catch {
      return abs;
    }
  }

  private keyOf(canonicalRoot: string): string {
    return crypto.createHash('sha1').update(canonicalRoot.toLowerCase()).digest('hex');
  }

  private dbPath(canonicalRoot: string): string {
    return path.join(this.indexDir, `${this.keyOf(canonicalRoot)}.db`);
  }

  private dbBytes(canonicalRoot: string): number {
    const base = this.dbPath(canonicalRoot);
    let total = 0;
    for (const f of [base, `${base}-wal`, `${base}-shm`]) {
      try {
        total += fs.statSync(f).size;
      } catch {
        // 文件不存在
      }
    }
    return total;
  }

  private closeHandle(key: string): void {
    const h = this.handles.get(key);
    if (!h) return;
    try {
      h.db.close();
    } catch {
      // ignore
    }
    this.handles.delete(key);
  }

  /**
   * 注册外部查询线程的释放器：索引目录迁移、全量重建或后台任务启动前调用并 await，
   * 让持有独立 SQLite 连接的查询线程先关库并退出（Windows 下文件锁会阻塞 rename/unlink）。返回注销函数。
   */
  registerExternalReleaser(releaser: () => void | Promise<void>): () => void {
    this.externalReleasers.add(releaser);
    return () => {
      this.externalReleasers.delete(releaser);
    };
  }

  private async releaseExternalReleasers(): Promise<void> {
    for (const releaser of [...this.externalReleasers]) {
      try {
        await releaser();
      } catch {
        // 单个释放器失败不阻断主流程；后续文件操作若仍被占用会以明确错误暴露。
      }
    }
  }

  /**
   * 关闭并移除 root 对应的缓存句柄：查询线程写入新 revision 后由主线程调用，
   * 使后续 status()/图谱读取重新打开数据库拿到最新状态，而不是在主线程重编译旧句柄。
   */
  invalidateHandle(root: string): void {
    this.closeHandle(this.keyOf(this.canonical(root)));
  }

  private assertRootDirectory(canonical: string): void {
    let st: fs.Stats;
    try {
      st = fs.statSync(canonical);
    } catch {
      throw new Error(`工作区目录不存在：${canonical}`);
    }
    if (!st.isDirectory()) throw new Error(`工作区路径不是目录：${canonical}`);
  }

  close(): void {
    // 先终止后台 worker 并清空活动任务：随后到达的 worker 退出/消息不应再改写已关闭实例的错误状态。
    for (const worker of this.workers.values()) {
      try {
        void worker.terminate();
      } catch {
        // ignore
      }
    }
    this.workers.clear();
    this.activeJobs.clear();
    for (const key of [...this.handles.keys()]) this.closeHandle(key);
  }

  private workerAvailable(): boolean {
    if (this.options.jobRunner) return true;
    if (path.extname(__filename) !== '.js') return false;
    return fs.existsSync(path.join(__dirname, 'codeIndexWorker.js'));
  }

  private runWorker(payload: CodeIndexJobPayload): Promise<CodeIndexStatus> {
    if (this.options.jobRunner) return this.options.jobRunner(payload);
    const workerFile = path.join(__dirname, 'codeIndexWorker.js');
    const key = this.keyOf(payload.root);
    let worker: Worker;
    try {
      worker = new Worker(workerFile, { workerData: payload });
    } catch (e: any) {
      return Promise.reject(e);
    }
    this.workers.set(key, worker);
    return new Promise<CodeIndexStatus>((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        if (this.workers.get(key) === worker) this.workers.delete(key);
      };
      const fail = (e: any) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(e instanceof Error ? e : new Error(String(e)));
      };
      worker.once('message', (msg: any) => {
        if (settled) return;
        if (msg?.ok && msg.status) {
          settled = true;
          cleanup();
          resolve(msg.status as CodeIndexStatus);
        } else {
          fail(new Error(msg?.error || '后台索引线程未返回状态'));
        }
      });
      worker.once('error', fail);
      worker.once('exit', (code) => {
        if (!settled) fail(new Error(`后台索引线程异常退出（exit ${code}）`));
      });
    });
  }

  private activeJobMessage(mode: 'rebuild' | 'sync'): string {
    return `索引正在后台${mode === 'rebuild' ? '重建' : '同步'}，完成后会自动刷新，请稍后重试`;
  }

  /** 当前 root 有后台任务在跑（或索引处于维护窗口：切换目录/重建/释放查询线程）时返回错误文案，否则返回 null。 */
  activeJobMessageFor(root: string): string | null {
    const job = this.activeJobs.get(this.keyOf(this.canonical(root)));
    if (job) return this.activeJobMessage(job.mode);
    if (this.maintenanceDepth > 0) return '代码索引正在维护，请稍后重试';
    return null;
  }

  private guardActiveJob(root: string): void {
    const message = this.activeJobMessageFor(root);
    if (message) throw new Error(message);
  }

  /**
   * 后台全量重建：立即返回旧状态（syncing=true），由 worker 线程解析/写库，完成后回调并广播。
   * 编译后的 Node 环境使用 worker_threads；ts-jest / 单文件运行环境无 worker 但无注入 runner 时退化为同步执行。
   */
  async startBackgroundRebuild(
    root: string,
    info: { workspaceId?: string; workspaceName?: string } = {},
    onDone?: (status: CodeIndexStatus) => void
  ): Promise<CodeIndexStatus> {
    return this.startBackgroundJob('rebuild', root, info, true, onDone);
  }

  /** 后台增量同步，语义与同步版本一致；同一工作区已有任务时直接返回进行中的状态。 */
  async startBackgroundSync(
    root: string,
    info: { workspaceId?: string; workspaceName?: string } = {},
    opts: { force?: boolean; onDone?: (status: CodeIndexStatus) => void } = {}
  ): Promise<CodeIndexStatus> {
    return this.startBackgroundJob('sync', root, info, opts.force !== false, opts.onDone);
  }

  private async startBackgroundJob(
    mode: 'rebuild' | 'sync',
    root: string,
    info: { workspaceId?: string; workspaceName?: string },
    force: boolean,
    onDone?: (status: CodeIndexStatus) => void
  ): Promise<CodeIndexStatus> {
    const canonical = this.canonical(root);
    this.assertRootDirectory(canonical);
    const key = this.keyOf(canonical);
    const active = this.activeJobs.get(key);
    if (active) {
      return {
        ...active.base,
        workspaceId: info.workspaceId || active.base.workspaceId,
        workspaceName: info.workspaceName || active.base.workspaceName,
        syncing: true,
        jobError: null,
        jobStartedAt: active.startedAt,
        jobMode: active.mode,
      };
    }
    // 无后台执行能力（测试 transform 或未编译的源码运行）时保留旧的同步契约。
    if (!this.workerAvailable()) {
      const final = mode === 'rebuild' ? await this.rebuild(canonical, info) : await this.sync(canonical, { force, ...info });
      try {
        onDone?.(final);
      } catch {
        // 完成回调失败不影响索引结果。
      }
      return final;
    }
    const base = this.status(canonical, info);
    const startedAt = new Date().toISOString();
    const runningBase: CodeIndexStatus = {
      ...base,
      workspaceId: info.workspaceId || base.workspaceId,
      workspaceName: info.workspaceName || base.workspaceName,
      syncing: true,
      jobError: null,
      jobStartedAt: startedAt,
      jobMode: mode,
    };
    const job = { mode, base: runningBase, startedAt, onDone };
    // 在 await 之前登记活动任务：等待查询线程释放期间，新查询按 activeJob 文案被拒绝，重复调用返回进行中快照。
    this.activeJobs.set(key, job);
    // 释放查询线程是异步窗口：等待期间本 root 的查询已由 activeJobs 拒绝，其它 root 的新查询也要由 maintenanceDepth
    // 拒绝，避免它们被派发到即将被 teardown 的旧线程上悬挂（同时客户端自身也有 releasing 守卫）。
    this.maintenanceDepth++;
    try {
      await this.releaseExternalReleasers();
    } finally {
      this.maintenanceDepth--;
    }
    this.closeHandle(key);
    this.jobErrors.delete(key);
    const payload: CodeIndexJobPayload = {
      dataDir: this.dataDir,
      indexDir: this.indexDir,
      root: canonical,
      mode,
      info: { workspaceId: info.workspaceId, workspaceName: info.workspaceName },
      force,
    };
    let pending: Promise<CodeIndexStatus>;
    try {
      pending = this.runWorker(payload);
    } catch (e) {
      pending = Promise.reject(e);
    }
    Promise.resolve(pending)
      .then((raw) => {
        if (this.activeJobs.get(key) !== job) return;
        this.activeJobs.delete(key);
        const final: CodeIndexStatus = {
          ...raw,
          workspaceId: info.workspaceId || raw.workspaceId || base.workspaceId,
          workspaceName: info.workspaceName || raw.workspaceName || base.workspaceName,
          syncing: false,
          jobError: null,
          jobStartedAt: null,
          jobMode: null,
        };
        try {
          onDone?.(final);
        } catch {
          // 广播/回调失败不影响任务完成状态。
        }
      })
      .catch((e: any) => {
        if (this.activeJobs.get(key) !== job) return;
        this.activeJobs.delete(key);
        const message = String(e?.message || e || '未知错误').slice(0, 400);
        this.jobErrors.set(key, message);
      });
    return runningBase;
  }

  private openHandle(root: string, create: boolean, allowRecover = true): Handle | null {
    const canonical = this.canonical(root);
    const key = this.keyOf(canonical);
    const cached = this.handles.get(key);
    if (cached) {
      // LRU 触达：Map 迭代顺序即使用顺序。
      this.handles.delete(key);
      this.handles.set(key, cached);
      return cached;
    }
    const dbFile = this.dbPath(canonical);
    if (!create && !fs.existsSync(dbFile)) return null;
    if (create) fs.mkdirSync(this.indexDir, { recursive: true });
    let db: SqliteDatabase | null = null;
    try {
      db = new Database(dbFile);
      db.pragma('journal_mode = WAL');
      db.pragma('synchronous = NORMAL');
      db.pragma('busy_timeout = 3000');
      // 冷建索引时倒排暂存表与排序合并是主要瓶颈：临时表/排序放内存并加大页缓存，减少临时文件与重复读。
      db.pragma('temp_store = MEMORY');
      db.pragma('cache_size = -65536');
      db.exec(`
        CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS files (
          path TEXT PRIMARY KEY,
          language TEXT NOT NULL,
          bytes INTEGER NOT NULL,
          lines INTEGER NOT NULL,
          mtime REAL NOT NULL,
          hash TEXT NOT NULL DEFAULT '',
          summary TEXT NOT NULL DEFAULT '',
          symbols TEXT NOT NULL,
          imports TEXT NOT NULL,
          external TEXT NOT NULL,
          refs TEXT NOT NULL,
          calls TEXT NOT NULL,
          parse_error TEXT
        );
        CREATE TABLE IF NOT EXISTS terms (
          term TEXT NOT NULL,
          path TEXT NOT NULL,
          line INTEGER NOT NULL,
          PRIMARY KEY (term, path, line)
        ) WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS idx_terms_path ON terms(path);
        CREATE TEMP TABLE IF NOT EXISTS code_index_term_stage (
          term TEXT NOT NULL,
          path TEXT NOT NULL,
          line INTEGER NOT NULL
        );
      `);
      // 旧索引库没有 hash 列：补列后首次同步会为已存在文件回填内容哈希（不重新解析）。
      const cols = db.prepare('PRAGMA table_info(files)').all() as Array<{ name?: string }>;
      if (!cols.some((c) => c?.name === 'hash')) {
        db.exec("ALTER TABLE files ADD COLUMN hash TEXT NOT NULL DEFAULT ''");
      }
      const getMeta = db.prepare('SELECT value FROM meta WHERE key = ?');
      const setMeta = db.prepare('INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
      if (!getMeta.get('schema')) setMeta.run('schema', SCHEMA_VERSION);
      const revRaw = (getMeta.get('revision') as { value?: string } | undefined)?.value;
      const lastSyncRaw = (getMeta.get('lastSyncMs') as { value?: string } | undefined)?.value;
      const h: Handle = {
        key, root: canonical, db,
        revision: Math.max(0, parseInt(revRaw || '0', 10) || 0),
        lastSyncAt: parseInt(lastSyncRaw || '0', 10) || 0,
        graph: null, graphRevision: -1,
      };
      this.handles.set(key, h);
      while (this.handles.size > this.maxHandles) {
        const oldest = this.handles.keys().next().value as string | undefined;
        if (!oldest || oldest === key) break;
        this.closeHandle(oldest);
      }
      return h;
    } catch {
      // 索引库是派生缓存：打不开/损坏/权限失败时不让整个状态接口崩溃。
      // 写路径（create=true）尝试清理损坏文件并重建一次；只读路径直接视为未索引。
      try {
        db?.close();
      } catch {
        /* ignore */
      }
      if (create && allowRecover) {
        for (const f of [dbFile, `${dbFile}-wal`, `${dbFile}-shm`]) {
          try {
            fs.unlinkSync(f);
          } catch {
            // 文件不存在或暂时被占用：下一轮打开会返回明确错误。
          }
        }
        return this.openHandle(canonical, true, false);
      }
      return null;
    }
  }

  private meta(h: Handle, key: string): string | undefined {
    const row = h.db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as { value?: string } | undefined;
    return row?.value;
  }

  private setMeta(h: Handle, key: string, value: string): void {
    h.db.prepare('INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
  }

  // ───────────────────────────── 扫描与增量同步 ─────────────────────────────

  private scanRoot(canonicalRoot: string): ScanResult {
    const files: ScanFile[] = [];
    let skipped = 0;
    let truncated = false;
    let totalBytes = 0;
    const walk = (absDir: string, relDir: string): void => {
      if (truncated) return;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(absDir, { withFileTypes: true });
      } catch {
        return;
      }
      entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      for (const ent of entries) {
        if (truncated) break;
        const name = ent.name;
        const abs = path.join(absDir, name);
        const rel = relDir ? `${relDir}/${name}` : name;
        if (ent.isSymbolicLink()) {
          skipped++;
          continue;
        }
        if (ent.isDirectory()) {
          if (name.startsWith('.') || SKIPPED_DIRS.has(name)) continue;
          walk(abs, rel);
          continue;
        }
        if (!ent.isFile()) continue;
        if (name.startsWith('.')) continue;
        if (!isIndexableFile(name)) continue;
        let st: fs.Stats;
        try {
          st = fs.statSync(abs);
        } catch {
          continue;
        }
        if (!st.isFile()) continue;
        if (st.size === 0 || st.size > MAX_FILE_BYTES) {
          skipped++;
          continue;
        }
        if (files.length >= MAX_FILES || totalBytes + st.size > MAX_TOTAL_BYTES) {
          truncated = true;
          break;
        }
        totalBytes += st.size;
        files.push({ rel, mtime: st.mtimeMs, size: st.size });
      }
    };
    walk(canonicalRoot, '');
    return { files, skipped, truncated };
  }

  private openOrCreate(root: string, seedRoot?: string): Handle {
    const canonical = this.canonical(root);
    this.assertRootDirectory(canonical);
    this.seedIndexIfMissing(canonical, seedRoot);
    const h = this.openHandle(canonical, true);
    if (!h) throw new Error(`无法打开代码索引存储：${canonical}`);
    return h;
  }

  /**
   * 首次为 worktree 等衍生目录建索引时，从所属工作区的现有索引库播种：
   * 复制已解析的文件记录与倒排词项，随后 doSync 只按内容哈希校验变化文件（mtime 不同但内容相同不重解析）。
   * 种子库不可用时静默退回普通冷建。
   */
  private seedIndexIfMissing(canonical: string, seedRoot?: string): void {
    if (!seedRoot) return;
    let seedCanonical: string;
    try {
      seedCanonical = this.canonical(seedRoot);
    } catch {
      return;
    }
    if (seedCanonical.toLowerCase() === canonical.toLowerCase()) return;
    const target = this.dbPath(canonical);
    if (fs.existsSync(target)) return;
    if (!fs.existsSync(this.dbPath(seedCanonical))) return;
    const seedHandle = this.openHandle(seedCanonical, false);
    if (!seedHandle) return;
    try {
      // 先把种子库补齐到最新（含内容哈希），复制出的快照才能直接复用。
      if (!this.activeJobs.has(seedHandle.key)) {
        try {
          this.doSync(seedHandle, { force: false });
        } catch {
          /* 种子同步失败仍可复制现有快照 */
        }
      }
      fs.mkdirSync(this.indexDir, { recursive: true });
      const escaped = target.replace(/'/g, "''");
      seedHandle.db.exec(`VACUUM INTO '${escaped}'`);
      const h = this.openHandle(canonical, true);
      if (!h) throw new Error('seed open failed');
      // 用量与活动属于所属工作区，不随索引复制到衍生目录；同步时间清零以强制首轮按哈希校验文件。
      h.db.prepare("DELETE FROM meta WHERE key IN ('usage', 'activity', 'lastSyncMs', 'lastSyncAt')").run();
      h.lastSyncAt = 0;
    } catch {
      this.closeHandle(this.keyOf(canonical));
      for (const f of [target, `${target}-wal`, `${target}-shm`]) {
        try {
          if (fs.existsSync(f)) fs.unlinkSync(f);
        } catch {
          /* ignore */
        }
      }
    }
  }

  private doSync(h: Handle, opts: { force?: boolean } = {}): { changed: number; deleted: number; rebuilt: boolean } {
    const started = Date.now();
    const now = Date.now();
    if (!opts.force && h.lastSyncAt && now - h.lastSyncAt < DEFAULT_SYNC_TTL_MS) {
      return { changed: 0, deleted: 0, rebuilt: false };
    }
    const scan = this.scanRoot(h.root);
    const existingRows = h.db.prepare('SELECT path, mtime, bytes, hash FROM files').all() as { path: string; mtime: number; bytes: number; hash: string }[];
    const existing = new Map(existingRows.map((r) => [r.path, r]));
    const scanned = new Map(scan.files.map((f) => [f.rel, f]));
    const changed: ScanFile[] = [];
    for (const f of scan.files) {
      const old = existing.get(f.rel);
      if (!old || Math.abs(Number(old.mtime) - f.mtime) > 0.5 || Number(old.bytes) !== f.size) changed.push(f);
    }
    const changedPaths = new Set(changed.map((f) => f.rel));
    // 升级前的旧索引行没有内容哈希：首次同步一次性回填（只读文件算哈希，不重新解析）。
    const hashBackfill = existingRows.filter((r) => !r.hash && scanned.has(r.path) && !changedPaths.has(r.path));
    const deleted = existingRows.filter((r) => !scanned.has(r.path)).map((r) => r.path);
    const isFirstBuild = !this.meta(h, 'builtAt');
    const iso = new Date(now).toISOString();
    let parseFailures = 0;

    if (changed.length || deleted.length || hashBackfill.length) {
      const delFile = h.db.prepare('DELETE FROM files WHERE path = ?');
      const delTerms = h.db.prepare('DELETE FROM terms WHERE path = ?');
      const insFile = h.db.prepare(
        'INSERT INTO files(path, language, bytes, lines, mtime, hash, summary, symbols, imports, external, refs, calls, parse_error) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      );
      // 每文件词项倒排可能上千行：先批量写入无索引的临时暂存表，每批结束按主键
      // (term, path, line) 全局排序一次性并入 WITHOUT ROWID 主表。
      // 直接按源文件顺序写入会随机插入 B 树，实测反而比逐行写入慢；暂存表无索引写入快，
      // 排序合并由 SQLite 的批量排序完成，单文件增量与整仓重建都能受益。
      const TERM_BATCH = 300;
      const batchStatements = new Map<number, SqliteStatement>();
      const stageTerms = (rows: Array<[string, string, number]>) => {
        if (!rows.length) return;
        let stmt = batchStatements.get(rows.length);
        if (!stmt) {
          stmt = h.db.prepare(
            `INSERT INTO temp.code_index_term_stage(term, path, line) VALUES ${rows.map(() => '(?, ?, ?)').join(', ')}`
          );
          batchStatements.set(rows.length, stmt);
        }
        const params: Array<string | number> = new Array(rows.length * 3);
        for (let i = 0; i < rows.length; i++) {
          params[i * 3] = rows[i][0];
          params[i * 3 + 1] = rows[i][1];
          params[i * 3 + 2] = rows[i][2];
        }
        stmt.run(...params);
      };
      const updateStamp = h.db.prepare('UPDATE files SET mtime = ?, bytes = ?, hash = ? WHERE path = ?');
      const processChanged = (f: ScanFile): void => {
        const abs = path.join(h.root, f.rel);
        let source = '';
        let readError: string | null = null;
        try {
          source = fs.readFileSync(abs, 'utf8');
        } catch (e: any) {
          readError = String(e?.message || e).slice(0, 240);
        }
        const hash = source ? crypto.createHash('sha1').update(source).digest('hex') : '';
        const old = existing.get(f.rel);
        if (!readError && old && old.hash && old.hash === hash) {
          updateStamp.run(f.mtime, f.size, hash, f.rel);
          return;
        }
        delFile.run(f.rel);
        delTerms.run(f.rel);
        const lang = languageOf(f.rel) || 'text';
        let data: FileIndexData;
        if (readError) {
          data = {
            path: f.rel, language: lang, bytes: f.size, lines: 0, mtime: f.mtime, summary: '',
            symbols: [], imports: [], external: [], refs: {}, calls: {},
            parseError: readError,
          };
          parseFailures++;
        } else {
          try {
            data = parseSourceFile(f.rel, lang, source, f.size, f.mtime);
          } catch (e: any) {
            data = {
              path: f.rel, language: lang, bytes: f.size, lines: 0, mtime: f.mtime, summary: '',
              symbols: [], imports: [], external: [], refs: {}, calls: {},
              parseError: String(e?.message || e).slice(0, 240),
            };
            source = '';
            parseFailures++;
          }
        }
        insFile.run(
          data.path, data.language, data.bytes, data.lines, data.mtime, hash, data.summary,
          JSON.stringify(data.symbols), JSON.stringify(data.imports), JSON.stringify(data.external),
          JSON.stringify(data.refs), JSON.stringify(data.calls), data.parseError || null,
        );
        if (source) {
          const terms = fileTerms(source, data.language);
          const rows: Array<[string, string, number]> = [];
          for (const [term, lines] of terms) {
            for (const ln of lines) {
              rows.push([term, data.path, ln]);
              if (rows.length >= TERM_BATCH) {
                stageTerms(rows.splice(0, rows.length));
              }
            }
          }
          if (rows.length) stageTerms(rows);
        }
      };

      // 单批事务：清暂存 → 本批写入（deleted/hashBackfill 仅第一批）→ 排序并入词项表 →
      // 事务内同步 revision 元数据，崩溃/终止后主线程不会拿旧 graphStats 误判。
      const applyBatch = h.db.transaction((work: () => void) => {
        h.db.exec('DELETE FROM temp.code_index_term_stage');
        work();
        h.db.exec(`
          INSERT INTO terms(term, path, line)
          SELECT term, path, line FROM temp.code_index_term_stage
          ORDER BY term, path, line;
          DELETE FROM temp.code_index_term_stage;
        `);
        h.revision += 1;
        this.setMeta(h, 'revision', String(h.revision));
      });
      const runBatch = (work: () => void): void => {
        const prevRevision = h.revision;
        try {
          applyBatch(work);
        } catch (e) {
          h.revision = prevRevision;
          throw e;
        }
        h.graph = null;
        h.graphRevision = -1;
      };

      // 分批提交：第一批顺带处理删除与哈希回填；changed 按文件数或墙钟耗时切批。
      // 被终止后已提交批次保留（新 mtime/bytes/hash 与 revision 已落盘），下次 doSync 只重做剩余变更。
      let cursor = 0;
      let batchIndex = 0;
      const setWalAutoCheckpoint = (pages: number): void => {
        try {
          h.db.pragma(`wal_autocheckpoint = ${pages}`);
        } catch {
          // pragma 设置失败不影响索引写入。
        }
      };
      // 每批 COMMIT 在 WAL 超过默认阈值后会触发一次自动 checkpoint，慢盘上连续多次 checkpoint 会显著拖慢冷建；
      // 批量写入期间临时关闭，恢复默认后由尾部元数据提交统一触发一次。
      setWalAutoCheckpoint(0);
      try {
        while (batchIndex === 0 || cursor < changed.length) {
          const isFirst = batchIndex === 0;
          batchIndex++;
          const batchStart = Date.now();
          runBatch(() => {
            if (isFirst) {
              for (const p of deleted) {
                delFile.run(p);
                delTerms.run(p);
              }
              for (const r of hashBackfill) {
                try {
                  const abs = path.join(h.root, r.path);
                  const source = fs.readFileSync(abs, 'utf8');
                  const hash = crypto.createHash('sha1').update(source).digest('hex');
                  updateStamp.run(r.mtime, r.bytes, hash, r.path);
                } catch {
                  /* 读取失败的旧行留给下次变更再处理 */
                }
              }
            }
            let processed = 0;
            while (cursor < changed.length) {
              processChanged(changed[cursor++]);
              processed++;
              if (processed >= SYNC_BATCH_MAX_FILES) break;
              if (Date.now() - batchStart >= SYNC_BATCH_MAX_MS) break;
            }
          });
        }
      } finally {
        setWalAutoCheckpoint(SYNC_WAL_AUTOCHECKPOINT_PAGES);
      }
      // 全部批次提交后再一次性落盘状态元数据：中断时 builtAt/lastSyncAt 尚未写入，
      // 下次同步仍按首建/续建处理。
      const writeFinalMeta = h.db.transaction(() => {
        this.setMeta(h, 'builtAt', this.meta(h, 'builtAt') || iso);
        this.setMeta(h, 'updatedAt', iso);
        this.setMeta(h, 'files', String(scan.files.length));
        this.setMeta(h, 'skipped', String(scan.skipped));
        this.setMeta(h, 'truncated', scan.truncated ? '1' : '0');
      });
      writeFinalMeta();
    } else if (isFirstBuild) {
      // 空仓库或全部文件被跳过时也标记为已构建。
      this.setMeta(h, 'builtAt', iso);
      this.setMeta(h, 'updatedAt', iso);
      this.setMeta(h, 'files', String(scan.files.length));
      this.setMeta(h, 'skipped', String(scan.skipped));
      this.setMeta(h, 'truncated', scan.truncated ? '1' : '0');
    }
    this.setMeta(h, 'lastSyncAt', iso);
    this.setMeta(h, 'lastSyncMs', String(now));
    this.setMeta(h, 'lastDurationMs', String(Date.now() - started));
    this.setMeta(h, 'lastSyncChanged', String(changed.length));
    if (parseFailures) this.setMeta(h, 'lastParseFailures', String(parseFailures));
    h.lastSyncAt = now;
    return { changed: changed.length, deleted: deleted.length, rebuilt: isFirstBuild };
  }

  /** 供工具与 API 使用：按 TTL 轻量同步（一次 mtime/size 扫描，只重解析变更文件）。 */
  ensure(root: string, maxAgeMs: number = DEFAULT_SYNC_TTL_MS, seedRoot?: string): Handle {
    this.guardActiveJob(root);
    const h = this.openOrCreate(root, seedRoot);
    if (Date.now() - h.lastSyncAt >= maxAgeMs) {
      this.doSync(h, { force: false });
    }
    return h;
  }

  /** 强制同步：扫描所有索引文件并增量更新。 */
  async sync(
    root: string,
    opts: { force?: boolean; workspaceId?: string; workspaceName?: string } = {}
  ): Promise<CodeIndexStatus> {
    this.jobErrors.delete(this.keyOf(this.canonical(root)));
    const h = this.openOrCreate(root);
    const res = this.doSync(h, { force: opts.force !== false });
    this.recordActivityInternal(h, 'sync', res.changed || res.deleted ? `同步索引：更新 ${res.changed} 个文件，移除 ${res.deleted} 个文件` : '同步索引：没有文件变化');
    return this.buildStatus(h, { workspaceId: opts.workspaceId, workspaceName: opts.workspaceName });
  }

  /** 全量重建：删除该根目录的索引库并重新解析。 */
  async rebuild(root: string, info: { workspaceId?: string; workspaceName?: string } = {}): Promise<CodeIndexStatus> {
    const canonical = this.canonical(root);
    const key = this.keyOf(canonical);
    this.assertRootDirectory(canonical);
    // 等待查询线程释放是异步窗口：期间用 maintenanceDepth 拒绝新查询，避免命中即将被删除的索引库。
    this.maintenanceDepth++;
    try {
      this.jobErrors.delete(key);
      await this.releaseExternalReleasers();
      this.closeHandle(key);
      const base = this.dbPath(canonical);
      if (path.dirname(base) !== this.indexDir) throw new Error('非法的索引路径');
      for (const f of [base, `${base}-wal`, `${base}-shm`]) {
        try {
          if (fs.existsSync(f)) fs.unlinkSync(f);
        } catch {
          // 关闭后仍被占用时交由 SQLite 重建错误暴露；不吞掉后续错误。
        }
      }
      const h = this.openOrCreate(canonical);
      this.doSync(h, { force: true });
      this.recordActivityInternal(h, 'rebuild', `全量重建索引：${this.numMeta(h, 'files')} 个文件`);
      // 全量重建是低频操作：把 WAL 合并回主库并截断，避免存储占用显示为双倍。
      try {
        h.db.pragma('wal_checkpoint(TRUNCATE)');
      } catch {
        // 有并发读时留待下次连接关闭/检查点自动合并。
      }
      return this.buildStatus(h, info);
    } finally {
      this.maintenanceDepth--;
    }
  }

  private numMeta(h: Handle, key: string): number {
    const n = parseInt(this.meta(h, key) || '0', 10);
    return Number.isFinite(n) ? n : 0;
  }

  private loadFiles(h: Handle): Map<string, FileIndexData> {
    const rows = h.db.prepare(
      'SELECT path, language, bytes, lines, mtime, summary, symbols, imports, external, refs, calls, parse_error FROM files ORDER BY path',
    ).all() as any[];
    const files = new Map<string, FileIndexData>();
    for (const row of rows) {
      files.set(row.path, {
        path: row.path,
        language: row.language,
        bytes: Number(row.bytes),
        lines: Number(row.lines),
        mtime: Number(row.mtime),
        summary: row.summary || '',
        symbols: parseJson<CodeSymbol[]>(row.symbols, []),
        imports: parseJson<CodeImport[]>(row.imports, []),
        external: parseJson<string[]>(row.external, []),
        refs: parseJson<Record<string, number[]>>(row.refs, {}),
        calls: parseJson<Record<string, number[]>>(row.calls, {}),
        parseError: row.parse_error || undefined,
      });
    }
    return files;
  }

  private getGraph(h: Handle): CompiledGraph {
    if (h.graph && h.graphRevision === h.revision) return h.graph;
    const g = compileGraph(h.root, this.loadFiles(h));
    h.graph = g;
    h.graphRevision = h.revision;
    // 把图谱统计随索引版本落盘：状态接口/重启后的首次状态查询无需重新编译整张图（数百毫秒）。
    try {
      let symbols = 0;
      for (const list of g.byName.values()) symbols += list.length;
      this.setMeta(h, 'graphStats', JSON.stringify({ revision: h.revision, symbols, edges: g.edges.length, references: g.references }));
    } catch {
      // 统计落盘失败不影响图谱读取。
    }
    return g;
  }

  // ───────────────────────────── 用量与活动 ─────────────────────────────

  private readUsage(h: Handle): CodeGraphUsage {
    const raw = parseJson<Partial<CodeGraphUsage>>(this.meta(h, 'usage'), {});
    const u = defaultUsage();
    for (const k of Object.keys(u) as (keyof CodeGraphUsage)[]) {
      if (typeof raw[k] === 'number' && Number.isFinite(raw[k])) u[k] = raw[k] as number;
    }
    return u;
  }

  private readActivity(h: Handle): CodeGraphActivity[] {
    const arr = parseJson<CodeGraphActivity[]>(this.meta(h, 'activity'), []);
    return Array.isArray(arr) ? arr.slice(0, ACTIVITY_LIMIT) : [];
  }

  private recordActivityInternal(h: Handle, kind: string, text: string): void {
    const activity = this.readActivity(h);
    activity.unshift({ at: nowIso(), kind, text: clipLine(text, 160) });
    try {
      this.setMeta(h, 'activity', JSON.stringify(activity.slice(0, ACTIVITY_LIMIT)));
    } catch {
      // 活动记录失败不影响查询。
    }
  }

  private recordUsage(usageRoot: string, kind: 'search' | 'references' | 'context' | 'impact', data: { savedChars?: number; baselineFiles?: number; text: string }): void {
    try {
      const h = this.openHandle(usageRoot, true);
      if (!h) return;
      const u = this.readUsage(h);
      const saved = Math.max(0, Math.round(data.savedChars || 0));
      if (kind === 'search') {
        u.searches++;
        u.toolCalls++;
      } else if (kind === 'references') {
        u.references++;
        u.toolCalls++;
      } else if (kind === 'context') {
        u.contexts++;
        u.toolCalls++;
      } else {
        u.impacts++;
        u.toolCalls++;
      }
      if (saved > 0) {
        u.savedChars += saved;
        u.savedTokensEstimate = usageTokens(u.savedChars);
      }
      this.setMeta(h, 'usage', JSON.stringify(u));
      this.recordActivityInternal(h, kind, data.text);
    } catch {
      // 指标写入失败绝不影响 Agent 工具返回。
    }
  }

  // ───────────────────────────── 状态 ─────────────────────────────

  private buildStatus(h: Handle, info: { workspaceId?: string; workspaceName?: string }): CodeIndexStatus {
    const meta = (k: string) => this.meta(h, k);
    const indexed = !!meta('builtAt');
    const counts = h.db.prepare(
      'SELECT COUNT(*) AS files, COALESCE(SUM(lines), 0) AS lines, COALESCE(SUM(bytes), 0) AS bytes, COALESCE(SUM(CASE WHEN parse_error IS NOT NULL AND parse_error != \'\' THEN 1 ELSE 0 END), 0) AS errs FROM files',
    ).get() as { files: number; lines: number; bytes: number; errs: number };
    const langRows = h.db.prepare('SELECT language, COUNT(*) AS c FROM files GROUP BY language').all() as { language: string; c: number }[];
    const languages: Record<string, number> = {};
    for (const row of langRows) languages[row.language] = Number(row.c);
    let symbols = 0;
    let edges = 0;
    let references = 0;
    if (indexed && counts.files > 0) {
      const cached = parseJson<{ revision?: number; symbols?: number; edges?: number; references?: number }>(meta('graphStats'), {});
      if (
        Number(cached.revision) === h.revision &&
        typeof cached.symbols === 'number' &&
        typeof cached.edges === 'number' &&
        typeof cached.references === 'number'
      ) {
        symbols = cached.symbols;
        edges = cached.edges;
        references = cached.references;
      } else {
        const graph = this.getGraph(h);
        for (const list of graph.byName.values()) symbols += list.length;
        edges = graph.edges.length;
        references = graph.references;
      }
    }
    return {
      workspaceId: info.workspaceId || '',
      workspaceName: info.workspaceName || '',
      root: h.root,
      indexed,
      builtAt: meta('builtAt') || null,
      updatedAt: meta('updatedAt') || null,
      lastSyncAt: meta('lastSyncAt') || null,
      files: Number(counts.files) || 0,
      lines: Number(counts.lines) || 0,
      bytes: Number(counts.bytes) || 0,
      symbols,
      edges,
      references,
      languages,
      parseErrors: Number(counts.errs) || 0,
      skipped: this.numMeta(h, 'skipped'),
      truncated: meta('truncated') === '1',
      dbBytes: this.dbBytes(h.root),
      revision: h.revision,
      syncing: false,
      jobError: this.jobErrors.get(h.key) || null,
      jobStartedAt: null,
      jobMode: null,
      indexDirResolved: this.indexDir,
      settings: this.getSettings(),
      usage: this.readUsage(h),
      recentActivity: this.readActivity(h),
    };
  }

  /** 只读状态；不扫描目录、不创建索引库、不触发编译。 */
  status(root: string, info: { workspaceId?: string; workspaceName?: string } = {}): CodeIndexStatus {
    const canonical = this.canonical(root);
    const key = this.keyOf(canonical);
    const active = this.activeJobs.get(key);
    if (active) {
      // 后台任务运行期间不打开数据库：直接返回任务启动前的轻量快照，避免与 worker 抢读锁或触发缓存失效。
      return {
        ...active.base,
        workspaceId: info.workspaceId || active.base.workspaceId,
        workspaceName: info.workspaceName || active.base.workspaceName,
        syncing: true,
        jobError: null,
        jobStartedAt: active.startedAt,
        jobMode: active.mode,
      };
    }
    const jobError = this.jobErrors.get(key) || null;
    const empty: CodeIndexStatus = {
      workspaceId: info.workspaceId || '',
      workspaceName: info.workspaceName || '',
      root: canonical,
      indexed: false,
      builtAt: null, updatedAt: null, lastSyncAt: null,
      files: 0, lines: 0, bytes: 0, symbols: 0, edges: 0, references: 0,
      languages: {}, parseErrors: 0, skipped: 0, truncated: false,
      dbBytes: 0, revision: 0, syncing: false,
      jobError, jobStartedAt: null, jobMode: null,
      indexDirResolved: this.indexDir,
      settings: this.getSettings(), usage: defaultUsage(), recentActivity: [],
    };
    const h = this.openHandle(canonical, false);
    if (!h) return empty;
    try {
      return this.buildStatus(h, info);
    } catch {
      return empty;
    }
  }

  // ───────────────────────────── 图谱数据 ─────────────────────────────

  private nodeOf(g: CompiledGraph, file: FileIndexData): CodeGraphNode {
    return {
      id: file.path,
      path: file.path,
      label: path.posix.basename(file.path),
      dir: path.posix.dirname(file.path),
      language: file.language,
      lines: file.lines,
      symbols: file.symbols.length,
      imports: g.importOut.get(file.path)?.size || 0,
      importedBy: g.importIn.get(file.path)?.size || 0,
      score: g.scores.get(file.path) || 0,
      topSymbols: topSymbols(file, 8).map((s) => ({ name: s.name, kind: s.kind, line: s.line, signature: s.signature })),
    };
  }

  graph(root: string, opts: { workspaceId?: string; workspaceName?: string; limit?: number; focus?: string; depth?: number } = {}): CodeGraphData {
    const h = this.ensure(root);
    const g = this.getGraph(h);
    const status = this.buildStatus(h, { workspaceId: opts.workspaceId, workspaceName: opts.workspaceName });
    const limit = clamp(opts.limit ?? 80, 10, 200);
    const depth = clamp(opts.depth ?? 1, 0, 2);
    let focus: string | null = null;
    let selected: string[] = [];
    if (opts.focus) {
      const resolved = this.resolveFileArg(h.root, g, opts.focus);
      if (resolved) {
        focus = resolved;
        const seen = new Set<string>([focus]);
        const ordered: string[] = [focus];
        let frontier: string[] = [focus];
        for (let d = 0; d < depth && ordered.length < limit; d++) {
          const next: string[] = [];
          for (const f of frontier) {
            const neigh = new Set<string>([...(g.importOut.get(f) || []), ...(g.importIn.get(f) || [])]);
            // 跨文件调用关系也作为邻接；按核心度排序选取。
            for (const ce of g.callEdges) {
              if (ce.from === f) neigh.add(ce.to);
              else if (ce.to === f) neigh.add(ce.from);
            }
            const sorted = [...neigh].filter((x) => !seen.has(x) && g.files.has(x)).sort((a, b) => (g.scores.get(b) || 0) - (g.scores.get(a) || 0));
            for (const n of sorted) {
              if (ordered.length >= limit) break;
              seen.add(n);
              ordered.push(n);
              next.push(n);
            }
          }
          frontier = next;
        }
        selected = ordered;
      }
    }
    if (!selected.length) {
      selected = [...g.files.keys()].sort((a, b) => (g.ranking.get(b) || 0) - (g.ranking.get(a) || 0)).slice(0, limit);
    }
    const selectedSet = new Set(selected);
    const nodes = selected.map((f) => g.files.get(f)).filter((f): f is FileIndexData => !!f).map((f) => this.nodeOf(g, f));
    const edges = g.edges.filter((e) => selectedSet.has(e.from) && selectedSet.has(e.to)).slice(0, Math.max(120, limit * 4));
    return {
      status,
      nodes,
      edges,
      totalFiles: g.files.size,
      totalEdges: g.edges.length,
      truncated: selectedSet.size < g.files.size || edges.length < g.edges.filter((e) => selectedSet.has(e.from) && selectedSet.has(e.to)).length,
      focus,
    };
  }

  // ───────────────────────────── 搜索 ─────────────────────────────

  private readLines(root: string, rel: string, cache?: Map<string, string[] | null>): string[] | null {
    if (cache && cache.has(rel)) return cache.get(rel)!;
    let lines: string[] | null = null;
    try {
      const abs = path.resolve(root, rel);
      const rootWithSep = root.endsWith(path.sep) ? root : root + path.sep;
      if (abs === root || abs.startsWith(rootWithSep)) {
        lines = fs.readFileSync(abs, 'utf8').split(/\r\n|\r|\n/);
      }
    } catch {
      lines = null;
    }
    if (cache) {
      if (cache.size > 250) cache.clear();
      cache.set(rel, lines);
    }
    return lines;
  }

  private makeSymbolItem(sym: CodeSymbol, score: number): CodeSearchItem {
    return {
      file: sym.file,
      line: sym.line,
      text: sym.signature || sym.name,
      kind: 'symbol',
      symbol: {
        name: sym.name, kind: sym.kind, line: sym.line, endLine: sym.endLine,
        signature: sym.signature, exported: sym.exported, parent: sym.parent,
      },
      score: Math.round(score * 100) / 100,
    };
  }

  private queryNeedles(query: string): string[] {
    const unquoted = query.replace(/^["'`]+|["'`]+$/g, '').trim().toLowerCase();
    const words = unquoted.match(/[A-Za-z0-9_$]+|[\u3400-\u9fff]+/g) || [];
    return [...new Set(words)];
  }

  private searchSymbols(g: CompiledGraph, q: string, fileFilter: string, cap: number): { items: CodeSearchItem[]; total: number } {
    const needle = q.toLowerCase();
    const items: CodeSearchItem[] = [];
    for (const list of g.byLowerName.values()) {
      for (const sym of list) {
        if (fileFilter && !sym.file.toLowerCase().includes(fileFilter)) continue;
        const lower = sym.name.toLowerCase();
        let score = 0;
        if (lower === needle) score = 140;
        else if (lower.startsWith(needle)) score = 102;
        else if (lower.includes(needle)) score = 64;
        else continue;
        if (sym.exported) score += 6;
        score += (g.scores.get(sym.file) || 0) * 0.12;
        if (isTestPath(sym.file)) score -= 8;
        if (sym.parent) score -= 1;
        items.push(this.makeSymbolItem(sym, score));
      }
    }
    items.sort((a, b) => b.score - a.score || a.file.localeCompare(b.file) || a.line - b.line);
    return { items: items.slice(0, cap), total: items.length };
  }

  private indexedTextSearch(
    h: Handle, g: CompiledGraph, q: string, fileFilter: string, lineCache: Map<string, string[] | null>,
  ): { items: CodeSearchItem[]; truncated: boolean; capHit: boolean; matchedFiles: Set<string> } {
    const unquoted = q.replace(/^["'`]+|["'`]+$/g, '').trim();
    const needles = this.queryNeedles(q);
    const matchedFiles = new Set<string>();
    const items: CodeSearchItem[] = [];
    if (!needles.length) return { items, truncated: false, capHit: false, matchedFiles };
    const terms = codeTerms(unquoted).filter((t) => t.length >= 2).slice(0, 10);
    let truncated = false;
    let capHit = false;
    const allowFile = (p: string) => !fileFilter || p.toLowerCase().includes(fileFilter);
    const pushLine = (p: string, lineNo: number, raw: string, score: number) => {
      const trimmed = raw.trim();
      const isImport = /^(import\b|from\s+\S+\s+import\b|#include\b|using\s|require\b|require_relative\b|use\s|package\s)/.test(trimmed);
      items.push({
        file: p, line: lineNo, text: clipLine(trimmed, 240),
        kind: isImport ? 'import' : 'text',
        score: Math.round(score * 100) / 100,
      });
      matchedFiles.add(p);
    };
    const stmt = h.db.prepare('SELECT path, line FROM terms WHERE term >= ? AND term < ? LIMIT ?');
    const upper = (prefix: string) => prefix + '\uffff';
    if (terms.length) {
      const termSets: Set<string>[] = [];
      for (const term of terms) {
        const rows = stmt.all(term, upper(term), POSTINGS_LIMIT) as { path: string; line: number }[];
        if (rows.length >= POSTINGS_LIMIT) truncated = true;
        const set = new Set<string>();
        for (const r of rows) set.add(`${r.path}\u0000${r.line}`);
        termSets.push(set);
      }
      const strict = new Set<string>(termSets[0]);
      for (let i = 1; i < termSets.length; i++) {
        for (const k of [...strict]) if (!termSets[i].has(k)) strict.delete(k);
        if (!strict.size) break;
      }
      const collect = (cand: Set<string>, requireAll: boolean, hits: Map<string, number> | null) => {
        const byPath = new Map<string, number[]>();
        for (const key of cand) {
          const idx = key.indexOf('\u0000');
          const p = key.slice(0, idx);
          if (!allowFile(p)) continue;
          const ln = parseInt(key.slice(idx + 1), 10);
          if (!Number.isFinite(ln)) continue;
          let arr = byPath.get(p);
          if (!arr) byPath.set(p, (arr = []));
          arr.push(ln);
        }
        outer: for (const [p, linesNo] of byPath) {
          const lines = this.readLines(h.root, p, lineCache);
          if (!lines) continue;
          linesNo.sort((a, b) => a - b);
          for (const ln of linesNo) {
            const raw = lines[ln - 1];
            if (raw === undefined) continue;
            const lower = raw.toLowerCase();
            if (requireAll ? !needles.every((n) => lower.includes(n)) : !needles.some((n) => lower.includes(n))) continue;
            const hit = hits ? hits.get(`${p}\u0000${ln}`) || 1 : 1;
            const base = 24 + (g.scores.get(p) || 0) * 0.14 + (lower.includes(unquoted.toLowerCase()) ? 2 : 0) + (hit - 1) * 14;
            pushLine(p, ln, raw, base);
            if (items.length >= MAX_TEXT_MATCHES + 1) {
              truncated = true;
              capHit = true;
              break outer;
            }
          }
        }
      };
      if (strict.size) {
        collect(strict, true, null);
      }
      if (!items.length && termSets.length > 1) {
        // 自然语言多词查询：全词 AND 无命中时按命中词数相关性回退（OR），避免直接 0 命中。
        const hits = new Map<string, number>();
        for (const set of termSets) for (const k of set) hits.set(k, (hits.get(k) || 0) + 1);
        const ranked = [...hits.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, MAX_TEXT_MATCHES * 2);
        collect(new Set(ranked.map(([k]) => k)), false, hits);
      }
    } else {
      // 单字符/纯标点等无法进入词项索引：退化为按核心度扫描源码文件（仍在语料范围内，不离开工作区）。
      const all = [...g.files.keys()].sort((a, b) => (g.scores.get(b) || 0) - (g.scores.get(a) || 0));
      const deadline = Date.now() + FULL_SCAN_BUDGET_MS;
      outer: for (const p of all) {
        if (Date.now() > deadline) {
          truncated = true;
          break;
        }
        if (!allowFile(p)) continue;
        const lines = this.readLines(h.root, p, lineCache);
        if (!lines) continue;
        for (let i = 0; i < lines.length; i++) {
          const raw = lines[i];
          if (!raw) continue;
          const lower = raw.toLowerCase();
          if (!needles.every((n) => lower.includes(n))) continue;
          pushLine(p, i + 1, raw, 20 + (g.scores.get(p) || 0) * 0.1);
          if (items.length >= MAX_TEXT_MATCHES + 1) {
            truncated = true;
            capHit = true;
            break outer;
          }
        }
      }
    }
    return { items, truncated, capHit, matchedFiles };
  }

  private searchRegex(
    h: Handle, g: CompiledGraph, q: string, fileFilter: string, lineCache: Map<string, string[] | null>,
  ): { items: CodeSearchItem[]; truncated: boolean; matchedFiles: Set<string> } {
    let re: RegExp;
    try {
      re = new RegExp(q, 'i');
    } catch (e: any) {
      throw new Error(`无效的正则表达式：${e?.message || e}`);
    }
    const items: CodeSearchItem[] = [];
    const matchedFiles = new Set<string>();
    let truncated = false;
    const all = [...g.files.keys()].sort((a, b) => (g.scores.get(b) || 0) - (g.scores.get(a) || 0));
    const deadline = Date.now() + FULL_SCAN_BUDGET_MS;
    outer: for (const p of all) {
      if (Date.now() > deadline) {
        truncated = true;
        break;
      }
      if (fileFilter && !p.toLowerCase().includes(fileFilter)) continue;
      const lines = this.readLines(h.root, p, lineCache);
      if (!lines) continue;
      for (let i = 0; i < lines.length; i++) {
        const raw = lines[i];
        if (!raw) continue;
        re.lastIndex = 0;
        if (!re.test(raw)) continue;
        items.push({
          file: p, line: i + 1, text: clipLine(raw.trim(), 240), kind: 'regex',
          score: Math.round((28 + (g.scores.get(p) || 0) * 0.14) * 100) / 100,
        });
        matchedFiles.add(p);
        if (items.length >= MAX_TEXT_MATCHES + 1) {
          truncated = true;
          items.pop();
          break outer;
        }
      }
    }
    return { items, truncated, matchedFiles };
  }

  private pathMatches(g: CompiledGraph, q: string, fileFilter: string): CodeSearchItem[] {
    const needle = q.replace(/^["'`]+|["'`]+$/g, '').trim().toLowerCase();
    if (!needle || /\s/.test(needle) || needle.length < 2) return [];
    const out: CodeSearchItem[] = [];
    for (const p of g.files.keys()) {
      if (fileFilter && !p.toLowerCase().includes(fileFilter)) continue;
      const lower = p.toLowerCase();
      const base = path.posix.basename(lower);
      if (!(base.includes(needle) || (needle.includes('/') && lower.includes(needle)))) continue;
      out.push({
        file: p, line: 1, text: `路径匹配：${p}`, kind: 'path',
        score: Math.round((44 + (g.scores.get(p) || 0) * 0.1) * 100) / 100,
      });
    }
    out.sort((a, b) => b.score - a.score || a.file.localeCompare(b.file));
    return out.slice(0, 3);
  }

  search(root: string, query: string, opts: CodeSearchOptions = {}): CodeSearchResult {
    const t0 = Date.now();
    const q = String(query ?? '').trim();
    if (!q) throw new Error('query 不能为空');
    if (q.length > 240) throw new Error('query 过长（最多 240 字符）');
    const rawMode = (opts.mode || 'auto') as SearchMode;
    if (!['auto', 'symbol', 'text', 'regex'].includes(rawMode)) throw new Error(`不支持的搜索模式：${rawMode}`);
    const limit = clamp(opts.limit ?? DEFAULT_LIMIT, 1, MAX_LIMIT);
    const fileFilter = normalizeFilter(opts.file);
    const h = this.ensure(root, DEFAULT_SYNC_TTL_MS, opts.seedRoot);
    const g = this.getGraph(h);
    const lineCache = new Map<string, string[] | null>();
    let truncated = false;
    let merged: CodeSearchItem[] = [];
    const matchedFiles = new Set<string>();

    if (rawMode === 'symbol') {
      const res = this.searchSymbols(g, q, fileFilter, 1000);
      merged = res.items;
      truncated = res.total > merged.length;
      for (const it of merged) matchedFiles.add(it.file);
    } else if (rawMode === 'text') {
      const res = this.indexedTextSearch(h, g, q, fileFilter, lineCache);
      merged = res.items;
      truncated = res.truncated;
      for (const f of res.matchedFiles) matchedFiles.add(f);
      for (const p of this.pathMatches(g, q, fileFilter)) {
        merged.push(p);
        matchedFiles.add(p.file);
      }
    } else if (rawMode === 'regex') {
      const res = this.searchRegex(h, g, q, fileFilter, lineCache);
      merged = res.items;
      truncated = res.truncated;
      for (const f of res.matchedFiles) matchedFiles.add(f);
    } else {
      // auto：符号 + 文本 + 路径匹配，融合排序并按文件:行去重（符号优先）。
      const symRes = this.searchSymbols(g, q, fileFilter, 1000);
      const textRes = this.indexedTextSearch(h, g, q, fileFilter, lineCache);
      truncated = symRes.total > symRes.items.length || textRes.truncated;
      const byLoc = new Map<string, CodeSearchItem>();
      for (const it of textRes.items) {
        byLoc.set(`${it.file}\u0000${it.line}`, it);
        matchedFiles.add(it.file);
      }
      for (const it of symRes.items) {
        const key = `${it.file}\u0000${it.line}`;
        const prev = byLoc.get(key);
        if (!prev || it.score >= prev.score || prev.kind !== 'symbol') byLoc.set(key, it);
        matchedFiles.add(it.file);
      }
      for (const p of this.pathMatches(g, q, fileFilter)) {
        const key = `${p.file}\u0000${p.line}`;
        if (!byLoc.has(key)) byLoc.set(key, p);
        matchedFiles.add(p.file);
      }
      merged = [...byLoc.values()];
    }

    merged.sort((a, b) => b.score - a.score || a.file.localeCompare(b.file) || a.line - b.line);
    const total = merged.length;
    const sliced = merged.slice(0, limit);
    if (total > sliced.length) truncated = true;
    const result: CodeSearchResult = {
      workspaceId: opts.workspaceId || '',
      query: q,
      mode: rawMode === 'auto' ? 'text' : rawMode,
      tookMs: Math.max(0, Date.now() - t0),
      total,
      results: sliced,
      truncated,
    };
    if (opts.record !== false) {
      const rendered = renderSearchResult(result);
      let baselineBytes = 0;
      for (const f of matchedFiles) baselineBytes += g.files.get(f)?.bytes || 0;
      const savedChars = Math.max(0, baselineBytes - rendered.length);
      this.recordUsage(opts.usageRoot || root, 'search', {
        savedChars,
        text: `代码搜索「${clipLine(q, 48)}」· ${total} 条命中（展示 ${sliced.length}）· 估算省约 ${usageTokens(savedChars)} tokens`,
        baselineFiles: matchedFiles.size,
      });
    }
    return result;
  }

  // ───────────────────────────── 引用与影响面 ─────────────────────────────

  private lookupSymbols(g: CompiledGraph, symbol: string): CodeSymbol[] {
    const s = symbol.trim();
    const exact = g.byName.get(s);
    if (exact && exact.length) return exact;
    if (s.includes('.')) {
      const idx = s.lastIndexOf('.');
      const parent = s.slice(0, idx);
      const name = s.slice(idx + 1);
      const arr = g.byName.get(name) || [];
      const filtered = arr.filter((x) => x.parent === parent || x.parent?.endsWith(`.${parent}`) || `${x.parent}.${x.name}` === s);
      if (filtered.length) return filtered;
    }
    const low = g.byLowerName.get(s.toLowerCase());
    return low && low.length ? low : [];
  }

  private resolveFileArg(root: string, g: CompiledGraph, fileArg: string): string | null {
    let rel = String(fileArg || '').trim();
    if (!rel) return null;
    if (path.isAbsolute(rel)) {
      const abs = path.resolve(rel);
      const r = path.relative(root, abs);
      if (r.startsWith('..') || path.isAbsolute(r)) return null;
      rel = r;
    }
    rel = normalizeRelPath(rel);
    if (!rel || rel.startsWith('..')) return null;
    if (g.files.has(rel)) return rel;
    const lower = rel.toLowerCase();
    const exactLower = [...g.files.keys()].filter((k) => k.toLowerCase() === lower);
    if (exactLower.length === 1) return exactLower[0];
    const suffix = [...g.files.keys()].filter((k) => k.toLowerCase().endsWith('/' + lower));
    if (suffix.length === 1) return suffix[0];
    // 省略扩展名时，只有唯一命中才解析（例如 src/app → src/app.ts）；同名多语言文件不猜测。
    if (!SUPPORTED_EXTENSIONS.some((ext) => lower.endsWith(ext))) {
      const withExt: string[] = [];
      for (const ext of SUPPORTED_EXTENSIONS) {
        const candidate = lower + ext;
        for (const k of g.files.keys()) {
          const kl = k.toLowerCase();
          if (kl === candidate || kl.endsWith('/' + candidate)) withExt.push(k);
        }
      }
      const unique = [...new Set(withExt)];
      if (unique.length === 1) return unique[0];
    }
    return null;
  }

  private sortTargets(g: CompiledGraph, targets: CodeSymbol[]): CodeSymbol[] {
    const seen = new Set<string>();
    const uniq: CodeSymbol[] = [];
    for (const t of targets) {
      if (seen.has(t.id)) continue;
      seen.add(t.id);
      uniq.push(t);
    }
    return uniq.sort((a, b) =>
      Number(b.exported) - Number(a.exported) ||
      (g.scores.get(b.file) || 0) - (g.scores.get(a.file) || 0) ||
      a.file.localeCompare(b.file) || a.line - b.line);
  }

  private collectReferenceHits(
    g: CompiledGraph, targets: CodeSymbol[], root: string, lineCache: Map<string, string[] | null>,
  ): { hits: CodeReferenceHit[]; callers: number; importers: number } {
    interface RawHit {
      file: string; line: number; kind: CodeReferenceHit['kind']; confidence: ReferenceConfidence; label: string;
    }
    const raw = new Map<string, RawHit>();
    const confRank: Record<ReferenceConfidence, number> = { high: 3, medium: 2, low: 1 };
    const put = (hit: RawHit) => {
      const key = `${hit.file}\u0000${hit.line}`;
      const prev = raw.get(key);
      if (!prev) {
        raw.set(key, hit);
        return;
      }
      // 同一行同时是导入与词法引用时保留导入；一般不会发生。置信度取更高，调用/导入类型优先。
      const preferKind = (a: RawHit['kind'], b: RawHit['kind']) => {
        const rank: Record<RawHit['kind'], number> = { call: 4, import: 3, reexport: 2, reference: 1 };
        return rank[a] >= rank[b] ? a : b;
      };
      if (confRank[hit.confidence] > confRank[prev.confidence]) {
        prev.confidence = hit.confidence;
        prev.label = hit.label;
      }
      prev.kind = preferKind(prev.kind, hit.kind);
    };
    const targetFiles = new Set(targets.map((t) => t.file));
    const names = [...new Set(targets.map((t) => t.name))];
    const defLinesByFile = new Map<string, Map<string, Set<number>>>();
    for (const name of names) {
      for (const sym of g.byName.get(name) || []) {
        let byName = defLinesByFile.get(sym.file);
        if (!byName) defLinesByFile.set(sym.file, (byName = new Map()));
        let set = byName.get(name);
        if (!set) byName.set(name, (set = new Set()));
        set.add(sym.line);
      }
    }

    // 别名与再导出追踪：把「import { foo as bar }」「import baz from './default'」以及经过 barrel
    // (`export { foo as bar } from` / `export * from`) 的本地绑定，映射回原符号在消费者文件中的使用。
    // 只沿真实 import/reexport 边传播（不是同名猜测），最多 12 层、64 个状态，避免循环与爆炸。
    const aliasBindings = new Map<string, Map<string, { label: string; kind: 'named' | 'default' }>>();
    for (const target of targets) {
      if (!target.exported) continue;
      // 带 default 修饰的具名声明只以 default 导出名对外可见；未命名的默认导出以符号名 'default' 表示。
      const initialNames = (target.isDefault && target.name !== 'default') ? ['default'] : [target.name];
      const queue: { file: string; exported: string; depth: number }[] = initialNames.map((exported) => ({
        file: target.file,
        exported,
        depth: 0,
      }));
      const visited = new Set<string>();
      while (queue.length) {
        const state = queue.shift()!;
        const stateKey = `${state.file}\u0000${state.exported}`;
        if (visited.has(stateKey)) continue;
        visited.add(stateKey);
        if (state.depth > 12 || visited.size > 64) continue;
        for (const imp of g.importers.get(state.file) || []) {
          if (imp.from === target.file && state.file === target.file && state.depth === 0) {
            // 直接从定义文件导入的声明行由下方 importer 循环负责；这里只处理绑定。
          }
          if (imp.reexport) {
            if (!imp.names.length) {
              // export * from：所有具名导出原样穿透到 barrel；按 ES 语义不穿透 default。
              if (state.exported === 'default') continue;
              if (state.file !== target.file) {
                put({ file: imp.from, line: imp.line, kind: 'reexport', confidence: 'high', label: '经再导出' });
              }
              queue.push({ file: imp.from, exported: state.exported, depth: state.depth + 1 });
              continue;
            }
            for (const b of imp.names) {
              if (b.kind === 'namespace') continue;
              const imported = b.kind === 'default' ? 'default' : b.imported;
              if (imported !== state.exported) continue;
              if (b.local !== state.exported || state.file !== target.file) {
                const label = state.file === target.file && state.depth === 0 ? '再导出' : '经再导出';
                put({ file: imp.from, line: imp.line, kind: 'reexport', confidence: 'high', label });
              }
              queue.push({ file: imp.from, exported: b.local, depth: state.depth + 1 });
            }
            continue;
          }
          for (const b of imp.names) {
            if (b.kind === 'namespace') continue;
            const imported = b.kind === 'default' ? 'default' : b.imported;
            if (imported !== state.exported) continue;
            const label = state.file !== target.file
              ? '经再导出导入'
              : state.exported !== target.name
                ? '经默认导出导入'
                : b.local !== target.name
                  ? '经导入别名'
                  : '经导入';
            let inFile = aliasBindings.get(imp.from);
            if (!inFile) aliasBindings.set(imp.from, (inFile = new Map()));
            const prev = inFile.get(b.local);
            // 同一文件同时存在同名/别名绑定时保留更短、信息更少歧义的标签。
            if (!prev) inFile.set(b.local, { label, kind: b.kind === 'default' ? 'default' : 'named' });
            if (state.file !== target.file) {
              put({ file: imp.from, line: imp.line, kind: 'import', confidence: 'high', label: '经再导出导入' });
            }
          }
        }
      }
    }
    for (const [file, bindings] of aliasBindings) {
      const data = g.files.get(file);
      if (!data) continue;
      for (const [local, meta] of bindings) {
        const leaves = new Set([...(data.calls[local] || []), ...(data.refs[local] || [])]);
        if (!leaves.size) continue;
        for (const line of leaves) {
          put({
            file,
            line,
            kind: (data.calls[local] || []).includes(line) ? 'call' : 'reference',
            confidence: 'high',
            label: meta.label,
          });
        }
      }
    }

    // 词法引用（调用点优先），并基于同文件 / 本地 import 给置信度。
    for (const data of g.files.values()) {
      const importsToTarget = (g.localImports.get(data.path) || []).some((imp) => targetFiles.has(imp.to));
      for (const name of names) {
        const callsSet = new Set(data.calls[name] || []);
        const union = new Set<number>([...(data.refs[name] || []), ...(data.calls[name] || [])]);
        if (!union.size) continue;
        const defLines = defLinesByFile.get(data.path)?.get(name);
        const inTargetFile = targetFiles.has(data.path);
        for (const line of union) {
          if (defLines && defLines.has(line)) continue;
          const isCall = callsSet.has(line);
          const high = inTargetFile || importsToTarget;
          put({
            file: data.path, line,
            kind: isCall ? 'call' : 'reference',
            confidence: high ? 'high' : 'low',
            label: inTargetFile ? '同文件' : importsToTarget ? '经导入' : '同名',
          });
        }
      }
    }

    // 导入/再导出声明（词法引用通常不包含 import 行）。
    for (const target of targets) {
      if (!target.exported) continue;
      for (const imp of g.importers.get(target.file) || []) {
        if (imp.from === target.file) continue;
        let strong = false;
        let weak = false;
        let kind: CodeReferenceHit['kind'] = imp.reexport ? 'reexport' : 'import';
        let label = imp.reexport ? '再导出' : '导入';
        for (const b of imp.names) {
          if (imp.reexport) {
            if (!imp.names.length) {
              // export * from 只覆盖具名导出，不包含 default。
              if (target.name === 'default' || target.isDefault) continue;
              strong = true; break;
            }
            if (b.kind === 'namespace' && b.imported === '*') { strong = true; break; }
            const wanted = b.imported === '*' ? target.name : b.imported;
            if (wanted === target.name || (wanted === 'default' && (target.isDefault || target.name === 'default'))) { strong = true; break; }
          } else if (b.kind === 'named' && b.imported === target.name) {
            strong = true; break;
          } else if (b.kind === 'default' && (target.isDefault || target.name === 'default')) {
            strong = true; break;
          } else if (b.kind === 'namespace') {
            weak = true;
          }
        }
        if (!imp.names.length && !imp.reexport) {
          // 副作用导入 `import './mod'` 并不引用具体符号；不登记。
        }
        if (strong) {
          put({ file: imp.from, line: imp.line, kind, confidence: 'high', label });
        } else if (weak) {
          put({ file: imp.from, line: imp.line, kind, confidence: 'low', label: '命名空间导入' });
        }
      }
    }

    const ordered = [...raw.values()].sort((a, b) =>
      confRank[b.confidence] - confRank[a.confidence] ||
      (g.scores.get(b.file) || 0) - (g.scores.get(a.file) || 0) ||
      a.file.localeCompare(b.file) || a.line - b.line);
    const hits: CodeReferenceHit[] = [];
    for (const h of ordered) {
      const lines = this.readLines(root, h.file, lineCache);
      const text = lines ? clipLine(lines[h.line - 1] || '', 180) : '';
      hits.push({ ...h, text });
    }
    const callers = hits.filter((h) => h.kind === 'call').length;
    const importers = hits.filter((h) => h.kind === 'import' || h.kind === 'reexport').length;
    return { hits, callers, importers };
  }

  references(root: string, symbol: string, opts: CodeReferenceOptions = {}): CodeReferencesResult {
    const t0 = Date.now();
    const sym = String(symbol ?? '').trim();
    if (!sym) throw new Error('symbol 不能为空');
    if (sym.length > 160) throw new Error('symbol 过长（最多 160 字符）');
    const limit = clamp(opts.limit ?? 40, 1, MAX_REF_LIMIT);
    const fileFilter = normalizeFilter(opts.file);
    const h = this.ensure(root, DEFAULT_SYNC_TTL_MS, opts.seedRoot);
    const g = this.getGraph(h);
    const lineCache = new Map<string, string[] | null>();
    let targets = this.lookupSymbols(g, sym);
    if (fileFilter) {
      targets = targets.filter((t) => t.file.toLowerCase() === fileFilter || t.file.toLowerCase().endsWith('/' + fileFilter) || t.file.toLowerCase().includes(fileFilter));
    }
    targets = this.sortTargets(g, targets);
    const definitionTotal = targets.length;
    const processed = targets.slice(0, 8);
    const collected = this.collectReferenceHits(g, processed, h.root, lineCache);
    const baseFiles = new Set<string>();
    for (const t of processed) baseFiles.add(t.file);
    for (const hit of collected.hits) baseFiles.add(hit.file);
    let baselineBytes = 0;
    for (const f of baseFiles) baselineBytes += g.files.get(f)?.bytes || 0;
    const result: CodeReferencesResult = {
      workspaceId: opts.workspaceId || '',
      symbol: sym,
      fileFilter: fileFilter || undefined,
      definitions: processed,
      definitionTotal,
      hits: collected.hits.slice(0, limit),
      totalHits: collected.hits.length,
      callers: collected.callers,
      importers: collected.importers,
      truncated: collected.hits.length > limit || definitionTotal > processed.length,
      tookMs: Math.max(0, Date.now() - t0),
      baselineFiles: baseFiles.size,
      baselineBytes,
      savedChars: 0,
    };
    const rendered = renderReferences(result);
    result.savedChars = Math.max(0, baselineBytes - rendered.length);
    if (opts.record !== false) {
      this.recordUsage(opts.usageRoot || root, 'references', {
        savedChars: result.savedChars,
        text: `引用与影响面「${clipLine(sym, 48)}」· ${result.definitionTotal} 个定义 · ${result.totalHits} 处引用 · 估算省约 ${usageTokens(result.savedChars)} tokens`,
        baselineFiles: result.baselineFiles,
      });
    }
    return result;
  }

  // ───────────────────────────── 影响面 ─────────────────────────────

  /**
   * 修改影响面：基于当前持久化代码图谱（先按 TTL ensure 增量同步）计算反向 import 闭包与测试建议。
   * 纯只读分析，不调用模型、不写工作区文件；由 tools.ts 的 code_impact 工具或 API 调用。
   */
  impact(root: string, opts: CodeImpactServiceOptions = {}): CodeImpactResult {
    const t0 = Date.now();
    const h = this.ensure(root, DEFAULT_SYNC_TTL_MS, opts.seedRoot);
    const g = this.getGraph(h);
    const result = computeCodeImpact(g, h.root, opts, { source: 'index' });
    result.tookMs = Math.max(0, Date.now() - t0);
    if (opts.record !== false) {
      const touched = new Set<string>();
      for (const d of result.definitions) touched.add(d.file);
      for (const a of result.affected) touched.add(a.file);
      let baselineBytes = 0;
      for (const p of touched) baselineBytes += g.files.get(p)?.bytes || 0;
      const targetLabel = result.targetKind === 'symbol' ? result.symbol || '' : result.targetFile || '';
      const summary = `影响面 ${targetLabel} · ${result.affected.length} 个受影响文件 · ${result.testSuggestions.length} 条测试建议`;
      const savedChars = Math.max(0, baselineBytes - summary.length * 2);
      this.recordUsage(opts.usageRoot || root, 'impact', { savedChars, baselineFiles: touched.size, text: summary });
    }
    return result;
  }

  // ───────────────────────────── 上下文 ─────────────────────────────

  private neighborFiles(g: CompiledGraph, file: string, depth: number, cap = 12): { ordered: string[]; depthOf: Map<string, number> } {
    const ordered: string[] = [];
    const depthOf = new Map<string, number>();
    const seen = new Set<string>([file]);
    let frontier = [file];
    for (let d = 1; d <= depth && ordered.length < cap; d++) {
      const next: string[] = [];
      for (const f of frontier) {
        const neigh = new Set<string>([...(g.importOut.get(f) || []), ...(g.importIn.get(f) || [])]);
        for (const ce of g.callEdges) {
          if (ce.from === f) neigh.add(ce.to);
          else if (ce.to === f) neigh.add(ce.from);
        }
        const sorted = [...neigh].filter((x) => !seen.has(x) && g.files.has(x)).sort((a, b) => (g.scores.get(b) || 0) - (g.scores.get(a) || 0));
        for (const n of sorted) {
          if (ordered.length >= cap) break;
          seen.add(n);
          ordered.push(n);
          depthOf.set(n, d);
          next.push(n);
        }
      }
      frontier = next;
      if (!frontier.length) break;
    }
    return { ordered, depthOf };
  }

  private callEdgesForRange(g: CompiledGraph, file: string, fromLine: number, toLine: number): CallEdge[] {
    return g.callEdges.filter((ce) => ce.from === file && ce.line >= fromLine && ce.line <= toLine);
  }

  codeContext(root: string, fileArg: string, opts: CodeContextOptions = {}): string {
    const h = this.ensure(root, DEFAULT_SYNC_TTL_MS, opts.seedRoot);
    const g = this.getGraph(h);
    const resolved = this.resolveFileArg(h.root, g, fileArg);
    if (!resolved) {
      const rough = path.posix.basename(String(fileArg || ''));
      const near = [...g.files.keys()].filter((k) => k.includes(rough)).slice(0, 5);
      throw new Error(`文件不在代码索引中：${fileArg}${near.length ? `。相近路径：${near.join('、')}` : ''}。可先 code_search 或同步索引。`);
    }
    const file = g.files.get(resolved)!;
    const lineCache = new Map<string, string[] | null>();
    const lines = this.readLines(h.root, resolved, lineCache);
    if (!lines) throw new Error(`文件读取失败（可能已删除）：${resolved}。请先同步或重建索引。`);
    const depth = clamp(opts.depth ?? 1, 0, 2);
    const consultedFiles = new Set<string>([resolved]);
    let budgetLeft = MAX_CONTEXT_CHARS;
    let truncated = false;
    const out: string[] = [];
    const push = (text: string, reserve = 0): boolean => {
      if (budgetLeft <= reserve) return false;
      const room = budgetLeft - reserve;
      if (text.length > room) {
        out.push(text.slice(0, Math.max(0, room - 28)) + '\n…内容已按上下文预算截断。');
        budgetLeft = 0;
        truncated = true;
        return false;
      }
      out.push(text);
      budgetLeft -= text.length;
      return true;
    };

    // 1. 文件头
    push(`## 代码上下文：${resolved}\n语言 ${file.language} · ${file.lines} 行 · ${file.bytes} 字节${file.summary ? ` · 摘要：${file.summary}` : ''}\n`, 120);

    let focusLabel: CodeSymbol | null = null;
    if (opts.symbol) {
      const symName = String(opts.symbol).trim();
      if (!symName) throw new Error('symbol 不能为空');
      const local: CodeSymbol[] = [];
      for (const s of file.symbols) {
        if (s.name === symName || (s.parent && `${s.parent}.${s.name}` === symName)) local.push(s);
      }
      let matches = local;
      if (!matches.length) matches = file.symbols.filter((s) => s.name.toLowerCase() === symName.toLowerCase());
      if (!matches.length) matches = file.symbols.filter((s) => s.name.toLowerCase().includes(symName.toLowerCase()));
      if (!matches.length) {
        const names = file.symbols.slice(0, 12).map((s) => `${s.parent ? `${s.parent}.` : ''}${s.name}`).join('、');
        throw new Error(`文件 ${resolved} 中未找到符号「${symName}」${names ? `。已有符号：${names}` : ''}`);
      }
      matches = matches.sort((a, b) => Number(b.exported) - Number(a.exported) || a.line - b.line);
      focusLabel = matches[0];
      const sym = focusLabel!;
      const parentPrefix = sym.parent ? `${sym.parent}.` : '';
      push(`### 聚焦符号：${parentPrefix}${sym.name}（${sym.kind}${sym.exported ? ' · 导出' : ''}）· L${sym.line}–L${sym.endLine}\n签名：\`${clipLine(sym.signature, 220)}\`\n`);
      const start = Math.max(0, sym.line - 1);
      const end = Math.min(lines.length - 1, Math.max(sym.line - 1, sym.endLine - 1));
      const maxSourceLines = 70;
      const sliceEnd = Math.min(end, start + maxSourceLines - 1);
      const srcLines: string[] = [];
      let srcChars = 0;
      let actualEnd = start - 1;
      for (let i = start; i <= sliceEnd; i++) {
        const numbered = `${String(i + 1).padStart(4)}| ${lines[i] ?? ''}`;
        if (srcChars + numbered.length + 1 > 4300) break;
        srcLines.push(numbered);
        srcChars += numbered.length + 1;
        actualEnd = i;
      }
      const remaining = end - actualEnd;
      const fence = '```';
      const codeBlock = `${fence}${file.language}\n${srcLines.join('\n')}\n${fence}\n${remaining > 0 ? `… 该符号还有 ${remaining} 行未展开（定义到 L${sym.endLine}），可结合 read 读取 L${actualEnd + 2}–L${sym.endLine}。\n` : ''}`;
      if (!push(codeBlock)) {
        // 预算用尽也继续在末尾补提示（由最终截断处理）。
      }
    }

    // 2. 文件大纲（始终给出，聚焦时先于关系；若预算紧张会被截断）
    if (!focusLabel) {
      const outline = this.renderOutline(file, 32);
      push(`### 文件大纲（${file.symbols.length} 个符号）\n${outline || '（未抽取到符号）'}\n${file.symbols.length > 32 ? `…其余 ${file.symbols.length - 32} 个符号见 code_search 或聚焦具体符号。\n` : ''}\n`);
    }

    // 3. 聚焦符号的调用者 / 被调用者
    if (focusLabel) {
      const sym = focusLabel;
      const collected = this.collectReferenceHits(g, [sym], h.root, lineCache);
      for (const hit of collected.hits) consultedFiles.add(hit.file);
      const highHits = collected.hits.filter((x) => x.confidence === 'high' && x.kind !== 'import' && x.kind !== 'reexport').slice(0, 8);
      const lowCount = collected.hits.filter((x) => x.confidence === 'low').length;
      if (highHits.length) {
        const list = highHits.map((x) => `- ${x.file}:${x.line} · ${x.kind === 'call' ? '调用' : '引用'} · \`${clipLine(x.text, 120)}\``).join('\n');
        push(`### 调用者（${highHits.length} 展示 / 共 ${collected.hits.filter((x) => x.kind !== 'import' && x.kind !== 'reexport').length} 处引用${lowCount ? `，另有 ${lowCount} 处同名参考` : ''}）\n${list}\n用 code_references 查看完整影响面。\n`);
      } else {
        push(`### 调用者\n未发现高置信静态引用${lowCount ? `（另有 ${lowCount} 处同名参考，可用 code_references 查看）` : ''}；可能仅被本文件引用、经反射/动态调用，或尚未被使用。\n`);
      }
      // 被调用者：该符号行范围内的调用点，借助图中的调用边解析目标。
      const innerCalls = this.callEdgesForRange(g, resolved, sym.line, sym.endLine).filter((ce) => ce.name !== sym.name);
      const seenCall = new Set<string>();
      const callLines: string[] = [];
      for (const ce of innerCalls) {
        const k = `${ce.name}\u0000${ce.line}`;
        if (seenCall.has(k)) continue;
        seenCall.add(k);
        const targetData = g.files.get(ce.to);
        const targetDisplay = ce.to === resolved ? `本文件 :${ce.line}` : `${ce.to}:${ce.line}`;
        void targetData;
        callLines.push(`- L${ce.line} → \`${ce.name}\` → ${targetDisplay}${ce.to !== resolved ? `（${ce.confidence === 'high' ? '解析' : '同名推断'}）` : ''}`);
        if (callLines.length >= 10) break;
      }
      const totalInner = new Set(innerCalls.map((ce) => `${ce.name}\u0000${ce.line}`)).size;
      push(`### 被调用者\n${callLines.length ? callLines.join('\n') + (totalInner > callLines.length ? `\n…其余 ${totalInner - callLines.length} 处调用见 code_context 不带 symbol 或 code_search。` : '') : '（未解析到该范围内的静态调用点）'}\n`);
    }

    // 4. 文件大纲（聚焦时也给出其余符号简表）
    if (focusLabel) {
      const outline = this.renderOutline(file, 20);
      push(`### 文件大纲（${file.symbols.length} 个符号）\n${outline || '（未抽取到符号）'}\n\n`);
    }

    // 5. 导入与外部依赖
    const localImports = (g.localImports.get(resolved) || []).slice(0, 16);
    const impLines = localImports.map((imp) => `- L${imp.line} \`${imp.source}\` → ${imp.to}${imp.names.length ? `（${imp.names.slice(0, 4).map((b) => b.imported === '*' ? `* as ${b.local}` : b.imported === b.local ? b.imported : `${b.imported} as ${b.local}`).join(', ')}）` : ''}`);
    for (const imp of localImports) consultedFiles.add(imp.to);
    push(`### 导入（${(g.localImports.get(resolved) || []).length} 条本地）\n${impLines.length ? impLines.join('\n') + ((g.localImports.get(resolved) || []).length > impLines.length ? `\n…其余 ${(g.localImports.get(resolved) || []).length - impLines.length} 条未展开` : '') : '无本地导入'}\n${(g.externalByFile.get(resolved) || []).length ? `外部依赖：${(g.externalByFile.get(resolved) || []).slice(0, 20).join(', ')}\n` : ''}`);

    // 6. 被导入
    const importers = g.importers.get(resolved) || [];
    if (importers.length) {
      const shown = importers.slice(0, 10).map((imp) => `- ${imp.from}:${imp.line}${imp.reexport ? '（再导出）' : ''}`);
      for (const imp of importers) consultedFiles.add(imp.from);
      push(`### 被导入（${importers.length} 处）\n${shown.join('\n')}${importers.length > shown.length ? `\n…其余 ${importers.length - shown.length} 处未展开` : ''}\n`);
    }

    // 7. 邻接文件大纲（按 depth）
    const neigh = this.neighborFiles(g, resolved, depth, 10);
    if (neigh.ordered.length) {
      const blocks: string[] = [];
      for (const nf of neigh.ordered) {
        const nd = g.files.get(nf);
        if (!nd) continue;
        consultedFiles.add(nf);
        const syms = topSymbols(nd, 4).map((s) => `${s.kind}${s.parent ? ` ${s.parent}.` : ' '}${s.name}:L${s.line}`);
        const block = `- ${nf}（L${nd.lines}，深度 ${neigh.depthOf.get(nf)}）${syms.length ? `：${syms.join('；')}` : ''}`;
        if (block.length > 420) break;
        if (blocks.join('\n').length + block.length > 1600) break;
        blocks.push(block);
      }
      push(`### 邻接文件（depth=${depth}，${neigh.ordered.length} 个）\n${blocks.join('\n')}\n`);
    }

    if (file.parseError) push(`> 该文件解析告警：${file.parseError}（已保留词法级索引）\n`);
    let text = out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
    if (truncated || text.length > MAX_CONTEXT_CHARS) {
      text = text.slice(0, MAX_CONTEXT_CHARS);
      if (!text.endsWith('。')) text += '\n…内容已按上下文预算截断；可指定 symbol 或缩小 depth。';
    } else {
      text += '\n\n> 以上由本地代码图谱生成；文件:行号可直接用于引用，高置信关系基于同文件/本地 import 词法解析，动态调用可能未覆盖。';
    }
    if (opts.record !== false) {
      let baselineBytes = 0;
      for (const f of consultedFiles) baselineBytes += g.files.get(f)?.bytes || 0;
      const savedChars = Math.max(0, baselineBytes - text.length);
      this.recordUsage(opts.usageRoot || root, 'context', {
        savedChars,
        text: `代码上下文 ${resolved}${focusLabel ? ` · ${focusLabel.name}` : ''} · 参考 ${consultedFiles.size} 个文件 · 估算省约 ${usageTokens(savedChars)} tokens`,
        baselineFiles: consultedFiles.size,
      });
    }
    return text;
  }

  private renderOutline(file: FileIndexData, limit: number): string {
    const list = file.symbols.slice().sort((a, b) => a.line - b.line).slice(0, limit);
    return list.map((s) => `${s.parent ? '  ' : ''}- L${s.line}${s.exported ? ' [导出]' : ''} ${s.kind}${s.parent ? ` ${s.parent}.` : ' '}${s.name} — ${clipLine(s.signature, 100)}`).join('\n');
  }
}

// ───────────────────────────── 异步查询客户端 ─────────────────────────────

type QueryWorkerOp = 'search' | 'references' | 'context' | 'impact' | 'graph';

const DEFAULT_QUERY_TIMEOUT_MS = 120_000;
// 索引准备阶段（冷建/增量同步）的默认超时：大仓库冷建可能耗时数分钟到数十分钟。
const DEFAULT_INDEX_TIMEOUT_MS = 1_800_000;
// 主线程迁移/重建索引文件前等待查询线程关库确认（release 消息）的上限；超时直接进入终止步骤。
const QUERY_RELEASE_WAIT_MS = 2_000;
// 终止线程后等待其真正退出（exit 事件 / terminate Promise）的兜底上限，避免极端情况下维护流程挂死。
const QUERY_TERMINATE_WAIT_MS = 2_000;
// 维护窗口（释放/重建查询线程）内被拒绝的查询与在途查询统一使用的错误文案。
const QUERY_RELEASE_RESET_MESSAGE = '索引设置已变更，查询线程已重置，请重试';

const QUERY_OP_LABEL: Record<QueryWorkerOp, string> = {
  search: '代码搜索',
  references: '代码引用查询',
  context: '代码上下文查询',
  impact: '影响面查询',
  graph: '仓库图谱查询',
};

export interface CodeIndexQueryClientOptions {
  /** 主线程 CodeIndexService 实例：提供 dataDir/indexDir 设置、后台任务状态与缓存失效。 */
  service: CodeIndexService;
  /** 可选覆盖 worker 脚本路径（测试用）。 */
  workerFile?: string;
  /** 可选：查询阶段单请求超时（毫秒），默认 120000。 */
  requestTimeoutMs?: number;
  /** 可选：索引准备阶段（ensure/冷建/同步）超时（毫秒），默认 1800000；传 0 表示不设硬超时。 */
  indexTimeoutMs?: number;
}

type QueryPhase = 'index' | 'query';

interface QueryClientTask {
  id: number;
  op: QueryWorkerOp;
  root: string;
  args: unknown[];
  /** worker 返回后需在主线程失效的句柄根目录（查询根 / 用量根 / 种子根）。 */
  invalidateRoots: string[];
  resolve: (value: any) => void;
  reject: (error: Error) => void;
}

/** 仅保留约定的可序列化字段，避免把不可克隆对象带进 worker 消息。 */
function pickQueryOpts<T extends object>(source: T | undefined, keys: Array<keyof T>): Partial<T> {
  const out: Partial<T> = {};
  if (!source || typeof source !== 'object') return out;
  for (const key of keys) {
    const value = (source as any)[key];
    if (value !== undefined) (out as any)[key] = value;
  }
  return out;
}

/**
 * 代码索引查询的异步客户端：懒启动一个常驻 worker_threads 线程，线程内持有独立的 CodeIndexService
 * （自己的 SQLite 连接与图缓存），主线程只做串行排队与 Promise 包装，避免全量同步/图编译冻结主进程。
 * 未编译环境（ts-jest / ts-node）或缺少 worker 脚本时回退为同步直调，保持既有测试行为。
 */
export class CodeIndexQueryClient {
  private readonly service: CodeIndexService;
  private readonly workerFile?: string;
  private readonly requestTimeoutMs: number;
  private readonly indexTimeoutMs: number;
  private worker: Worker | null = null;
  private workerScript: string | null = null;
  private workerIndexDir: string | null = null;
  private nextId = 1;
  private readonly queue: QueryClientTask[] = [];
  private inflight: { task: QueryClientTask; timer: NodeJS.Timeout | null; phase: QueryPhase } | null = null;
  /** 释放/重建查询线程（维护路径）窗口内为 true：新查询直接以「请重试」拒绝，不派发到即将 teardown 的线程上悬挂。 */
  private releasing = false;
  private releasePromise: Promise<void> | null = null;

  constructor(options: CodeIndexQueryClientOptions) {
    if (!options || !options.service) throw new Error('缺少 CodeIndexService 实例');
    this.service = options.service;
    const workerFile = typeof options.workerFile === 'string' ? options.workerFile.trim() : '';
    this.workerFile = workerFile || undefined;
    const timeout = Number(options.requestTimeoutMs);
    this.requestTimeoutMs = Number.isFinite(timeout) && timeout > 0 ? Math.floor(timeout) : DEFAULT_QUERY_TIMEOUT_MS;
    const rawIndexTimeout = options.indexTimeoutMs;
    if (rawIndexTimeout === undefined || rawIndexTimeout === null) {
      this.indexTimeoutMs = DEFAULT_INDEX_TIMEOUT_MS;
    } else {
      const idxTimeout = Number(rawIndexTimeout);
      this.indexTimeoutMs = Number.isFinite(idxTimeout) && idxTimeout >= 0 ? Math.floor(idxTimeout) : DEFAULT_INDEX_TIMEOUT_MS;
    }
    // 主线程要迁移/重建索引文件时，先 await 让常驻查询线程关闭 SQLite 连接并退出。
    this.service.registerExternalReleaser(() => this.releaseWorkerForMaintenance());
  }

  search(root: string, query: string, opts: CodeSearchOptions = {}): Promise<CodeSearchResult> {
    const serialized = pickQueryOpts(opts, ['workspaceId', 'mode', 'limit', 'file', 'record', 'usageRoot', 'seedRoot']);
    return this.enqueue<CodeSearchResult>('search', root, [query, serialized], [root, opts.usageRoot, opts.seedRoot]);
  }

  references(root: string, symbol: string, opts: CodeReferenceOptions = {}): Promise<CodeReferencesResult> {
    const serialized = pickQueryOpts(opts, ['workspaceId', 'file', 'limit', 'record', 'usageRoot', 'seedRoot']);
    return this.enqueue<CodeReferencesResult>('references', root, [symbol, serialized], [root, opts.usageRoot, opts.seedRoot]);
  }

  codeContext(root: string, fileArg: string, opts: CodeContextOptions = {}): Promise<string> {
    const serialized = pickQueryOpts(opts, ['symbol', 'depth', 'record', 'usageRoot', 'seedRoot']);
    return this.enqueue<string>('context', root, [fileArg, serialized], [root, opts.usageRoot, opts.seedRoot]);
  }

  impact(root: string, opts: CodeImpactServiceOptions = {}): Promise<CodeImpactResult> {
    const serialized = pickQueryOpts(opts, ['file', 'symbol', 'depth', 'includeTests', 'record', 'usageRoot', 'seedRoot']);
    return this.enqueue<CodeImpactResult>('impact', root, [serialized], [root, opts.usageRoot, opts.seedRoot]);
  }

  graph(
    root: string,
    opts: { workspaceId?: string; workspaceName?: string; limit?: number; focus?: string; depth?: number } = {}
  ): Promise<CodeGraphData> {
    const serialized = pickQueryOpts(opts, ['workspaceId', 'workspaceName', 'limit', 'focus', 'depth']);
    return this.enqueue<CodeGraphData>('graph', root, [serialized], [root]);
  }

  /** 终止 worker 并拒绝在途/排队请求；幂等；之后再次调用查询方法会重新懒启动 worker。 */
  close(): void {
    const closedError = () => new Error('代码查询客户端已关闭');
    this.failInflight(closedError());
    if (this.queue.length) {
      const queued = this.queue.splice(0, this.queue.length);
      for (const task of queued) task.reject(closedError());
    }
    this.teardownWorker();
  }

  // ───────────── 内部：队列与线程管理 ─────────────

  private enqueue<T>(op: QueryWorkerOp, root: string, args: unknown[], roots: Array<string | undefined>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const invalidateRoots = [...new Set(roots.filter((r): r is string => typeof r === 'string' && !!r.trim()))];
      this.queue.push({ id: this.nextId++, op, root, args, invalidateRoots, resolve, reject });
      this.pump();
    });
  }

  private pump(): void {
    if (this.inflight) return;
    while (this.queue.length) {
      const task = this.queue.shift()!;
      // 维护窗口（释放查询线程/切换索引目录）内不派发：直接以「请重试」拒绝，
      // 否则任务会被发给即将被 teardown 的旧线程，无人回包而挂到超时并阻塞整个队列。
      if (this.releasing) {
        task.reject(new Error(QUERY_RELEASE_RESET_MESSAGE));
        continue;
      }
      // 主线程后台任务（重建/同步）占用同一索引库时，与同步 API 的 guardActiveJob 返回一致文案。
      const blocked = this.activeJobMessage(task.root);
      if (blocked) {
        task.reject(new Error(blocked));
        continue;
      }
      const script = this.resolveWorkerScript();
      if (!script) {
        this.runSyncFallback(task);
        continue;
      }
      const worker = this.ensureWorker(script);
      if (!worker) {
        task.reject(new Error('无法启动代码查询线程'));
        continue;
      }
      this.dispatch(task, worker);
      return;
    }
  }

  private activeJobMessage(root: string): string | null {
    try {
      return this.service.activeJobMessageFor(root);
    } catch {
      return null;
    }
  }

  private resolveWorkerScript(): string | null {
    if (this.workerFile) return fs.existsSync(this.workerFile) ? path.resolve(this.workerFile) : null;
    // 未编译环境没有 .js 产物：回退同步直调，保证 ts-jest / ts-node 下行为不变。
    if (path.extname(__filename) !== '.js') return null;
    const script = path.join(__dirname, 'codeIndexQueryWorker.js');
    return fs.existsSync(script) ? script : null;
  }

  /** 复用常驻 worker；indexDir 或脚本路径变化时终止旧线程并按新配置重建。 */
  private ensureWorker(script: string): Worker | null {
    const indexDir = this.service.currentIndexDir();
    if (this.worker && this.workerScript === script && this.workerIndexDir === indexDir) return this.worker;
    this.teardownWorker();
    let worker: Worker;
    try {
      worker = new Worker(script, {
        workerData: { dataDir: this.service.currentDataDir(), indexDir },
      });
    } catch {
      return null;
    }
    // 不阻止进程退出；需要常驻时由 worker 自身的事件监听保活。
    worker.unref();
    this.worker = worker;
    this.workerScript = script;
    this.workerIndexDir = indexDir;
    worker.on('message', (msg: any) => this.onWorkerMessage(worker, msg));
    worker.on('error', (err: any) => this.onWorkerFailure(worker, err));
    worker.on('exit', (code: number) => this.onWorkerExit(worker, code));
    return worker;
  }

  private dispatch(task: QueryClientTask, worker: Worker): void {
    // 派发时先按索引准备阶段计时（冷建/同步可能很慢），worker 回报 stage:'query' 后再切到查询超时。
    const timer = this.armTimer(task.id, 'index');
    this.inflight = { task, timer, phase: 'index' };
    try {
      worker.postMessage({ id: task.id, op: task.op, root: task.root, args: task.args });
    } catch (e: any) {
      this.clearInflight();
      task.reject(new Error(`代码查询线程通信失败：${e?.message || e || '未知错误'}`));
      this.pump();
    }
  }

  private armTimer(id: number, phase: QueryPhase): NodeJS.Timeout | null {
    const timeoutMs = phase === 'index' ? this.indexTimeoutMs : this.requestTimeoutMs;
    if (!(timeoutMs > 0)) return null;
    const timer = setTimeout(() => this.onTimeout(id, phase), timeoutMs);
    timer.unref?.();
    return timer;
  }

  private onWorkerMessage(worker: Worker, msg: any): void {
    if (this.worker !== worker) return;
    const current = this.inflight;
    if (!current || msg?.id !== current.task.id) return;
    // 非终态阶段信号（不含 ok）：索引已就绪，重置为查询阶段超时预算后继续等待终态消息。
    if (msg?.stage === 'query' && typeof msg?.ok !== 'boolean') {
      if (current.phase === 'index') {
        if (current.timer) clearTimeout(current.timer);
        current.phase = 'query';
        current.timer = this.armTimer(current.task.id, 'query');
      }
      return;
    }
    this.clearInflight();
    const { task } = current;
    // worker 可能已写入索引/用量：失效主线程句柄，避免后续 status() 拿着旧 revision 在主线程重编译图谱。
    this.invalidateTaskRoots([task]);
    if (msg?.ok) task.resolve(msg.result);
    else task.reject(new Error(String(msg?.error || '代码查询失败')));
    this.pump();
  }

  private onWorkerFailure(worker: Worker, err: any): void {
    if (this.worker !== worker) return;
    // 线程异常前可能已分批写入索引：先失效在途与排队任务涉及的主线程句柄。
    this.invalidateTaskRoots(this.affectedTasks());
    this.failInflight(new Error(`代码查询线程异常：${String(err?.message || err || '未知错误')}`));
    this.teardownWorker();
    this.pump();
  }

  private onWorkerExit(worker: Worker, code: number): void {
    if (this.worker !== worker) return;
    this.invalidateTaskRoots(this.affectedTasks());
    this.failInflight(new Error(`代码查询线程异常退出（exit ${code}）`));
    this.teardownWorker();
    this.pump();
  }

  private onTimeout(id: number, phase: QueryPhase): void {
    const current = this.inflight;
    if (!current || current.task.id !== id || current.phase !== phase) return;
    const { task } = current;
    // 超时线程可能已写入部分索引（分批提交）：失效在途与排队任务涉及的主线程句柄。
    this.invalidateTaskRoots(this.affectedTasks());
    this.clearInflight();
    if (phase === 'index') {
      task.reject(new Error(`代码索引准备超时（超过 ${this.indexTimeoutMs}ms），已终止后台查询线程`));
    } else {
      task.reject(new Error(`${QUERY_OP_LABEL[task.op]}超时（超过 ${this.requestTimeoutMs}ms），已终止后台查询线程`));
    }
    // 超时线程可能卡在同步解析/写库：直接终止，后续请求重新懒启动。
    this.teardownWorker();
    this.pump();
  }

  /** 当前在途任务（若有）与排队任务快照：异常/超时/退出路径据此失效主线程缓存句柄。 */
  private affectedTasks(): QueryClientTask[] {
    return this.inflight ? [this.inflight.task, ...this.queue] : [...this.queue];
  }

  /** 对给定任务涉及的所有根目录失效主线程缓存句柄（单项失败不影响其它项，也不影响查询结果/错误返回）。 */
  private invalidateTaskRoots(tasks: QueryClientTask[]): void {
    for (const task of tasks) {
      for (const root of task.invalidateRoots) {
        try {
          this.service.invalidateHandle(root);
        } catch {
          // 缓存失效失败不影响查询结果/错误返回。
        }
      }
    }
  }

  private failInflight(error: Error): void {
    const current = this.inflight;
    if (!current) return;
    this.clearInflight();
    current.task.reject(error);
  }

  private clearInflight(): void {
    if (!this.inflight) return;
    if (this.inflight.timer) clearTimeout(this.inflight.timer);
    this.inflight = null;
  }

  /**
   * 索引目录迁移/全量重建/后台任务启动前由主线程 await 调用：拒绝在途与排队查询，通知线程关闭 SQLite 连接
   * 并等待确认，随后终止线程并等待其真正退出（下次查询按最新 indexDir 重新懒启动），避免 Windows 文件锁导致 EBUSY。
   * 全程异步等待，不阻塞主线程事件循环。
   * 等待窗口内 `releasing=true`：新入队的查询由 pump() 直接以「请重试」拒绝，不会再派发到即将 teardown 的线程上。
   */
  private releaseWorkerForMaintenance(): Promise<void> {
    if (this.releasePromise) return this.releasePromise;
    this.releasing = true;
    const pending = this.doReleaseWorkerForMaintenance()
      .catch(() => {
        // 释放失败不阻断维护流程：teardown 已尽力终止线程，调用方随后的文件操作仍继续。
      })
      .finally(() => {
        this.releasing = false;
        this.releasePromise = null;
        // 兜底：正常情况下维护窗口内入队的任务已被 pump() 拒绝，这里只负责清空残留队列。
        this.pump();
      });
    this.releasePromise = pending;
    return pending;
  }

  private async doReleaseWorkerForMaintenance(): Promise<void> {
    const worker = this.worker;
    if (!worker) return;
    // 在途/排队任务可能已让线程分批写入索引或用量：先失效它们涉及的主线程缓存句柄，再拒绝。
    this.invalidateTaskRoots(this.affectedTasks());
    const resetError = () => new Error(QUERY_RELEASE_RESET_MESSAGE);
    this.failInflight(resetError());
    if (this.queue.length) {
      const queued = this.queue.splice(0, this.queue.length);
      for (const task of queued) task.reject(resetError());
    }
    await this.waitWorkerReleased(worker);
    // 无论 ack 是否到达都终止线程并等待退出，确保调用方随后的 unlink/rename 不与其 SQLite 连接竞争。
    await this.teardownWorkerAndWait(worker);
  }

  /** 等待查询线程关闭 SQLite 连接（收到 release 的 ack 或线程退出即完成），带超时上限。 */
  private waitWorkerReleased(worker: Worker): Promise<void> {
    return new Promise<void>((resolve) => {
      let settled = false;
      let timer: NodeJS.Timeout | null = null;
      const finish = () => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        worker.removeListener('message', onMessage);
        worker.removeListener('exit', onGone);
        resolve();
      };
      const onMessage = (msg: any) => {
        if (msg && msg.id === 0 && msg.ok === true) finish();
      };
      const onGone = () => finish();
      timer = setTimeout(finish, QUERY_RELEASE_WAIT_MS);
      timer.unref?.();
      worker.on('message', onMessage);
      worker.once('exit', onGone);
      try {
        worker.postMessage({ id: 0, op: 'release' });
      } catch {
        // 线程可能已退出或消息未送达：不必再等，交由后续终止步骤兜底。
        finish();
      }
    });
  }

  /** 取出并清空当前 worker 句柄（不移除监听、不终止），供阻塞与非阻塞 teardown 共用。 */
  private detachWorker(): Worker | null {
    const worker = this.worker;
    this.worker = null;
    this.workerScript = null;
    this.workerIndexDir = null;
    return worker;
  }

  /** 非阻塞终止 worker（close / 超时 / 线程异常时使用）：移除监听后 fire-and-forget terminate。 */
  private teardownWorker(): void {
    const worker = this.detachWorker();
    if (!worker) return;
    // 先移除监听：主动终止不应触发 onWorkerExit。
    try {
      worker.removeAllListeners();
    } catch {
      // ignore
    }
    try {
      void worker.terminate().catch(() => {
        // 线程可能已自行退出。
      });
    } catch {
      // ignore
    }
  }

  /**
   * 维护路径专用：终止 worker 并等待其真正退出（带兜底超时），
   * 确保调用方随后的 unlink/rename 不与线程内的 SQLite 连接竞争（Windows 文件锁）。
   */
  private async teardownWorkerAndWait(target?: Worker): Promise<void> {
    const worker = this.detachWorker() || target || null;
    if (!worker) return;
    // 摘掉消息/错误监听（退出监听里 onWorkerExit 会因 this.worker 已清空而直接返回），避免 teardown 触发异常路径。
    try {
      worker.removeAllListeners('message');
      worker.removeAllListeners('error');
    } catch {
      // ignore
    }
    let terminating: Promise<number>;
    try {
      terminating = worker.terminate();
    } catch {
      terminating = Promise.resolve(0);
    }
    let timer: NodeJS.Timeout | null = null;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, QUERY_TERMINATE_WAIT_MS);
      timer.unref?.();
    });
    try {
      await Promise.race([
        terminating.then(
          () => undefined,
          () => undefined
        ),
        new Promise<void>((resolve) => worker.once('exit', () => resolve())),
        timeout,
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private runSyncFallback(task: QueryClientTask): void {
    try {
      const result = this.callServiceSync(task.op, task.root, task.args);
      task.resolve(result);
    } catch (e: any) {
      task.reject(e instanceof Error ? e : new Error(String(e)));
    }
  }

  private callServiceSync(op: QueryWorkerOp, root: string, args: unknown[]): unknown {
    const optsAt = (index: number) => (args[index] && typeof args[index] === 'object' ? (args[index] as any) : {});
    switch (op) {
      case 'search':
        return this.service.search(root, String(args[0] ?? ''), optsAt(1) as CodeSearchOptions);
      case 'references':
        return this.service.references(root, String(args[0] ?? ''), optsAt(1) as CodeReferenceOptions);
      case 'context':
        return this.service.codeContext(root, String(args[0] ?? ''), optsAt(1) as CodeContextOptions);
      case 'impact':
        return this.service.impact(root, optsAt(0) as CodeImpactServiceOptions);
      case 'graph':
        return this.service.graph(root, optsAt(0));
      default:
        throw new Error(`不支持的代码查询类型：${String(op)}`);
    }
  }
}

// ───────────────────────────── 文本渲染（工具输出与节省估算共用） ─────────────────────────────

export function renderSearchResult(result: CodeSearchResult): string {
  const modeLabel = result.mode === 'symbol' ? '符号' : result.mode === 'regex' ? '正则' : '文本';
  if (!result.results.length) {
    return `代码搜索「${result.query}」（${modeLabel}，${result.tookMs}ms）：没有命中。\n可尝试更短的关键词、切换 mode（auto/symbol/text），或去掉 file 路径过滤；新文件请先同步索引。`;
  }
  const lines: string[] = [];
  lines.push(`代码搜索「${result.query}」· ${modeLabel} · ${result.total} 条命中（展示 ${result.results.length}${result.truncated ? '，已截断' : ''}）· ${result.tookMs}ms`);
  for (const it of result.results) {
    const loc = `${it.file}:${it.line}`;
    if (it.kind === 'symbol' && it.symbol) {
      const parent = it.symbol.parent ? `${it.symbol.parent}.` : '';
      lines.push(`- [符号 ${it.symbol.kind}${it.symbol.exported ? '·导出' : ''}] ${loc} · ${parent}${it.symbol.name}${it.symbol.signature && !it.symbol.signature.includes(it.symbol.name) ? ` — ${clipLine(it.text, 140)}` : ''}`);
    } else if (it.kind === 'path') {
      lines.push(`- [路径] ${it.file}`);
    } else if (it.kind === 'import') {
      lines.push(`- [导入] ${loc} · ${clipLine(it.text, 160)}`);
    } else {
      lines.push(`- [${it.kind === 'regex' ? '正则' : '文本'}] ${loc} · ${clipLine(it.text, 160)}`);
    }
  }
  if (result.truncated) lines.push('…结果已截断：可加 file 过滤、换更具体的关键词，或提高 limit。');
  return lines.join('\n');
}

export function renderReferences(result: CodeReferencesResult): string {
  if (!result.definitions.length) {
    return `代码图谱中未找到符号「${result.symbol}」${result.fileFilter ? `（路径过滤：${result.fileFilter}）` : ''}。\n可先用 code_search 搜索名称，或检查 file 过滤是否正确；新文件请先同步索引。`;
  }
  const lines: string[] = [];
  lines.push(`引用与影响面：\`${result.symbol}\` · 定义 ${result.definitionTotal} 个${result.fileFilter ? `（路径过滤：${result.fileFilter}）` : ''} · 引用 ${result.totalHits} 处（展示 ${result.hits.length}）`);
  lines.push('定义：');
  for (const d of result.definitions.slice(0, 8)) {
    lines.push(`- ${d.file}:${d.line} ${d.kind}${d.exported ? '（导出）' : ''} \`${clipLine(d.signature, 140)}\``);
  }
  if (result.definitionTotal > 8) lines.push(`- …其余 ${result.definitionTotal - 8} 个同名定义未展开；请用 file 或 Class.method 缩小范围。`);
  if (result.hits.length) {
    lines.push('引用：');
    const confLabel: Record<ReferenceConfidence, string> = { high: '高', medium: '中', low: '同名' };
    for (const h of result.hits) {
      const kindLabel = h.kind === 'call' ? '调用' : h.kind === 'import' ? '导入' : h.kind === 'reexport' ? '再导出' : '引用';
      const label = h.label ? `·${h.label}` : '';
      lines.push(`- [${confLabel[h.confidence]}${label}] ${h.file}:${h.line} · ${kindLabel} · \`${clipLine(h.text, 130)}\``);
    }
  } else {
    lines.push('未发现静态引用：可能尚未被调用/使用，或由反射、字符串拼接、动态 import 访问。');
  }
  if (result.truncated) lines.push(`…已截断（${result.totalHits} 处引用，展示 ${result.hits.length}）；可用 file 锁定定义或提高 limit（最大 100）。`);
  lines.push('置信说明：高=同文件、经本地导入（含别名/默认导出）或再导出链的引用/调用；同名=全库同名词法出现，可能指向不同符号，请结合行内代码与导入判断。');
  return lines.join('\n');
}

export { MAX_FILE_BYTES, MAX_TOTAL_BYTES, MAX_FILES, SUPPORTED_EXTENSIONS };
