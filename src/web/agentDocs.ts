/**
 * 工作区约定文档（AGENTS.md）发现与注入。
 *
 * 行为约定：
 * - 从工作区 cwd 起读取根 `AGENTS.md`；对应目录没有 `AGENTS.md` 时回退 `CLAUDE.md`。
 * - `AGENTS.local.md` 明确不读取（个人本地覆盖文件）。
 * - 访问子目录文件（读取/写入/搜索）时，按「根 → 子目录」顺序加载路径祖先目录中的嵌套 `AGENTS.md`。
 * - 任何绝对路径、`..` 越界路径、符号链接逃逸都不会读取工作区之外的文档；越界目标只会得到根文档。
 * - 总预算默认 12000 字符，单文件默认 6000 字符，超出即截断并标注。
 * - 读取内容带 (mtime, size) 缓存，文件变化自动失效。
 *
 * 本模块只读工作区内文件，不做任何写入。
 */
import * as fs from 'fs';
import * as path from 'path';
import { canonicalToolName, normalizeToolArgs } from './tools';

export const AGENT_DOCS_BUDGET_CHARS = 12_000;
export const AGENT_DOCS_MAX_FILE_CHARS = 6_000;
export const AGENT_DOCS_FILENAME = 'AGENTS.md';
export const AGENT_DOCS_FALLBACK_FILENAME = 'CLAUDE.md';
/** 永不读取的本地覆盖文件（保留常量以便测试断言与文档化）。 */
export const AGENT_DOCS_LOCAL_FILENAME = 'AGENTS.local.md';

/** 单个文档文件读取上限：避免把超大生成文件读进内存；超出视为不存在。 */
const AGENT_DOCS_MAX_BYTES = 1_000_000;
const DOC_CACHE_LIMIT = 256;
const SCAN_SKIP_DIRS = new Set([
  'node_modules',
  'dist',
  'build',
  'out',
  'target',
  'vendor',
  'coverage',
  '__pycache__',
  'release',
  'releases',
]);
const SCAN_MAX_DIRS = 800;
const SCAN_MAX_DEPTH = 8;
const SCAN_MAX_DOCS = 100;

export interface AgentDoc {
  /** 相对工作区的 POSIX 路径，如 `AGENTS.md`、`src/web/AGENTS.md`。 */
  path: string;
  /** 文档绝对路径（已解析）。 */
  absolutePath: string;
  /** 文件字节数。 */
  size: number;
  /** 注入的字符数（截断后）。 */
  chars: number;
  /** 原始字符数。 */
  originalChars: number;
  /** 是否因单文件上限或总预算被截断。 */
  truncated: boolean;
  /** 实际注入的文本内容。 */
  content: string;
  /** 目录深度：根目录 0，`src` 为 1，`src/web` 为 2。 */
  depth: number;
}

export interface AgentDocBundle {
  workspace: string;
  docs: AgentDoc[];
  /** 所有文档注入字符数合计（≤ budgetChars）。 */
  chars: number;
  truncated: boolean;
  /** 带来源标注与标题的完整提示词块；无文档时为空串。 */
  text: string;
}

export interface AgentDocsOptions {
  /** 目标文件/目录路径（相对或绝对）；用于加载祖先目录的嵌套文档。 */
  targetPath?: string;
  budgetChars?: number;
  maxFileChars?: number;
}

interface CachedDoc {
  content: string;
  size: number;
}

const docCache = new Map<string, CachedDoc>();

/** 清空文档缓存（测试隔离用）。 */
export function clearAgentDocsCache(): void {
  docCache.clear();
}

function positiveInt(value: unknown, fallback: number): number {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN;
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.floor(n);
}

function safeRealpath(p: string): string | null {
  try {
    return fs.realpathSync(p);
  } catch {
    return null;
  }
}

/** 词法层面判断 candidate 是否位于 root 内（含 root 自身）；仅比较路径，不访问文件系统。 */
export function isPathInsideWorkspace(root: string, candidate: string): boolean {
  const rootResolved = path.resolve(root);
  const candResolved = path.resolve(candidate);
  const rel = path.relative(rootResolved, candResolved);
  if (rel === '') return true;
  if (rel === '..') return false;
  if (rel.startsWith(`..${path.sep}`) || rel.startsWith('../')) return false;
  return !path.isAbsolute(rel);
}

/**
 * 计算目标路径需要加载的祖先目录（相对工作区的 POSIX 目录路径，根 → 子目录）：
 * 例如 `src/web/app.ts` → `['src', 'src/web']`；`src/web/`（目录）→ `['src', 'src/web']`。
 * 绝对路径在 cwd 之外或 `..` 越界时返回空数组（不读取工作区之外的任何文档）。
 */
export function nestedAgentDocDirs(workspaceCwd: string, targetPath?: string): string[] {
  const workspace = path.resolve(String(workspaceCwd || '.'));
  const raw = typeof targetPath === 'string' ? targetPath.trim() : '';
  if (!raw) return [];
  const abs = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(workspace, raw);
  if (!isPathInsideWorkspace(workspace, abs)) return [];
  const relRaw = path.relative(workspace, abs);
  if (!relRaw || relRaw === '.') return [];
  const rel = relRaw.split(path.sep).join('/');
  let isDir = /[\\/]$/.test(raw);
  if (!isDir) {
    try {
      isDir = fs.statSync(abs).isDirectory();
    } catch {
      isDir = false;
    }
  }
  const dirRel = isDir ? rel.replace(/\/+$/, '') : path.posix.dirname(rel);
  if (!dirRel || dirRel === '.' || dirRel === '/') return [];
  const parts = dirRel.split('/').filter(Boolean);
  const out: string[] = [];
  let cur = '';
  for (const part of parts) {
    cur = cur ? `${cur}/${part}` : part;
    out.push(cur);
  }
  return out;
}

/**
 * 读取单个目录约定文档。AGENTS.md 优先；仅当 AGENTS.md 不存在时回退 CLAUDE.md。
 * 始终不读取 AGENTS.local.md；符号链接解析后越出工作区时拒绝读取。
 */
function pickDocInDir(
  workspace: string,
  dirRel: string,
  realWorkspace: string
): { relPath: string; absPath: string; content: string; size: number } | null {
  const dirAbs = dirRel ? path.join(workspace, ...dirRel.split('/')) : workspace;
  const agentsAbs = path.join(dirAbs, AGENT_DOCS_FILENAME);
  let agentsExists = false;
  try {
    agentsExists = fs.existsSync(agentsAbs);
  } catch {
    agentsExists = false;
  }
  const names = agentsExists ? [AGENT_DOCS_FILENAME] : [AGENT_DOCS_FALLBACK_FILENAME];
  for (const name of names) {
    const absPath = path.join(dirAbs, name);
    const read = readCachedDoc(absPath, realWorkspace);
    if (!read) continue;
    return {
      relPath: dirRel ? `${dirRel}/${name}` : name,
      absPath,
      content: read.content,
      size: read.size,
    };
  }
  return null;
}

/** 读取文档内容；以 (realpath, mtimeMs, size) 为缓存键，文件变化自动重新读取。 */
function readCachedDoc(absPath: string, realWorkspace: string): { content: string; size: number } | null {
  let st: fs.Stats;
  try {
    st = fs.statSync(absPath);
  } catch {
    return null;
  }
  if (!st.isFile()) return null;
  if (st.size > AGENT_DOCS_MAX_BYTES) return null;
  const real = safeRealpath(absPath);
  if (!real) return null;
  if (!isPathInsideWorkspace(realWorkspace, real)) return null;
  const key = `${real}|${st.mtimeMs}|${st.size}`;
  const hit = docCache.get(key);
  if (hit) {
    // 刷新为最近使用，避免活跃文档被先淘汰。
    docCache.delete(key);
    docCache.set(key, hit);
    return { content: hit.content, size: st.size };
  }
  let content: string;
  try {
    content = fs.readFileSync(real, 'utf8');
  } catch {
    return null;
  }
  if (content.charCodeAt(0) === 0xfeff) content = content.slice(1);
  docCache.set(key, { content, size: st.size });
  while (docCache.size > DOC_CACHE_LIMIT) {
    const oldest = docCache.keys().next().value;
    if (oldest === undefined) break;
    docCache.delete(oldest);
  }
  return { content, size: st.size };
}

/** 把已选文档渲染为带清晰来源标注的提示词块。无文档返回空串。 */
export function formatAgentDocsBlock(docs: AgentDoc[], options: { partial?: boolean } = {}): string {
  if (!docs || docs.length === 0) return '';
  const lines: string[] = [];
  lines.push('## 工作区约定文档（AGENTS.md）');
  lines.push(
    `以下内容来自工作区内的约定文档（${AGENT_DOCS_FILENAME}；对应目录没有 AGENTS.md 时回退 ${AGENT_DOCS_FALLBACK_FILENAME}），按「根目录 → 子目录」顺序排列，是开发者对本仓库的约束与约定，请严格遵守；与系统默认习惯冲突时以这里为准（系统级安全边界除外）。` +
      (options.partial ? '本块为按需加载的目录级约定（进入相关子目录时补充）。' : '')
  );
  for (const doc of docs) {
    lines.push('');
    const trunc = doc.truncated ? `；已截断，仅注入 ${doc.chars}/${doc.originalChars} 字符` : '';
    lines.push(`### ${doc.path}（来源：工作区文件 ${doc.path}，${doc.size} 字节${trunc}）`);
    lines.push(doc.content);
  }
  return lines.join('\n');
}

/**
 * 按工作区根文档 + 目标路径祖先文档一次性发现（无状态；适合测试与单次注入）。
 * 越界目标（绝对路径不在 cwd 内或含 `..` 逃逸）只返回根文档。
 */
export function discoverAgentDocs(workspaceCwd: string, options: AgentDocsOptions = {}): AgentDocBundle {
  const workspace = path.resolve(String(workspaceCwd || '.'));
  const realWorkspace = safeRealpath(workspace) ?? workspace;
  const budgetChars = positiveInt(options.budgetChars, AGENT_DOCS_BUDGET_CHARS);
  const maxFileChars = positiveInt(options.maxFileChars, AGENT_DOCS_MAX_FILE_CHARS);
  const dirs = ['', ...nestedAgentDocDirs(workspace, options.targetPath)];
  const docs: AgentDoc[] = [];
  let used = 0;
  let truncated = false;
  for (const dirRel of dirs) {
    if (used >= budgetChars) {
      truncated = true;
      break;
    }
    const picked = pickDocInDir(workspace, dirRel, realWorkspace);
    if (!picked) continue;
    const allowed = Math.max(0, Math.min(maxFileChars, budgetChars - used));
    const content = picked.content.slice(0, allowed);
    const docTruncated = content.length < picked.content.length;
    if (docTruncated) truncated = true;
    used += content.length;
    docs.push({
      path: picked.relPath,
      absolutePath: picked.absPath,
      size: picked.size,
      chars: content.length,
      originalChars: picked.content.length,
      truncated: docTruncated,
      content,
      depth: dirRel ? dirRel.split('/').length : 0,
    });
  }
  return { workspace, docs, chars: used, truncated, text: formatAgentDocsBlock(docs) };
}

/**
 * 单次 run 的增量文档追踪器：
 * - run 开始时 `injectForRoot()` 注入根目录文档（进入系统提示的稳定位置）；
 * - 每次工具访问子目录路径后 `injectForTarget(path)` 只返回尚未注入的祖先目录文档，
 *   按根 → 子目录顺序追加到工具结果中；同一文档不会重复注入，总预算跨根/嵌套共享。
 */
export class AgentDocTracker {
  readonly workspace: string;
  readonly realWorkspace: string;
  readonly budgetChars: number;
  readonly maxFileChars: number;
  private used = 0;
  private readonly injected = new Set<string>();

  constructor(workspaceCwd: string, options: { budgetChars?: number; maxFileChars?: number } = {}) {
    this.workspace = path.resolve(String(workspaceCwd || '.'));
    this.realWorkspace = safeRealpath(this.workspace) ?? this.workspace;
    this.budgetChars = positiveInt(options.budgetChars, AGENT_DOCS_BUDGET_CHARS);
    this.maxFileChars = positiveInt(options.maxFileChars, AGENT_DOCS_MAX_FILE_CHARS);
  }

  get usedChars(): number {
    return this.used;
  }

  get remainingChars(): number {
    return Math.max(0, this.budgetChars - this.used);
  }

  /** 已注入文档的相对路径（按注入顺序）。 */
  get injectedPaths(): string[] {
    return [...this.injected];
  }

  /** run 启动时注入根目录文档。 */
  injectForRoot(): { block: string; docs: AgentDoc[] } {
    return this.injectDirs([''], false);
  }

  /**
   * 工具访问某路径后调用：只为该路径祖先目录（根 → 子目录）中尚未注入的文档生成增量块。
   * 越界路径（工作区外）不会读取任何文档，返回空块。
   */
  injectForTarget(targetPath?: string, options: { partial?: boolean } = {}): { block: string; docs: AgentDoc[] } {
    const nested = nestedAgentDocDirs(this.workspace, targetPath);
    if (nested.length === 0) return { block: '', docs: [] };
    return this.injectDirs(['', ...nested], options.partial !== false);
  }

  private injectDirs(dirs: string[], partial: boolean): { block: string; docs: AgentDoc[] } {
    const docs: AgentDoc[] = [];
    for (const dirRel of dirs) {
      if (this.remainingChars <= 0) break;
      const picked = pickDocInDir(this.workspace, dirRel, this.realWorkspace);
      if (!picked) continue;
      if (this.injected.has(picked.relPath)) continue;
      const allowed = Math.min(this.maxFileChars, this.remainingChars);
      const content = picked.content.slice(0, Math.max(0, allowed));
      const truncated = content.length < picked.content.length;
      const doc: AgentDoc = {
        path: picked.relPath,
        absolutePath: picked.absPath,
        size: picked.size,
        chars: content.length,
        originalChars: picked.content.length,
        truncated,
        content,
        depth: dirRel ? dirRel.split('/').length : 0,
      };
      this.injected.add(doc.path);
      this.used += doc.chars;
      docs.push(doc);
    }
    return { block: formatAgentDocsBlock(docs, { partial: partial && docs.length > 0 }), docs };
  }
}

/**
 * 内置工具 canonical 名 → 承载文件/目录路径的 canonical 参数名（这些工具会触发祖先目录约定文档的按需加载）。
 * 键只用 canonical 工具名：旧名（read_file/write_file/edit_file/grep_search）与旧参数键（path 等）
 * 在 agentDocsTargetForToolCall 中先经 canonicalToolName + normalizeToolArgs 归一后同样能提取。
 */
export const AGENT_DOCS_TOOL_PATH_ARGS: Readonly<Record<string, string>> = Object.freeze({
  read: 'file_path',
  write: 'file_path',
  edit: 'file_path',
  glob: 'path',
  grep: 'path',
  list_dir: 'path',
  code_context: 'file',
});

/** 从工具名与原始参数中提取需要检查约定文档的目标路径；无路径参数或参数非法时返回 null。 */
export function agentDocsTargetForToolCall(toolName: string, rawArguments: unknown): string | null {
  const name = canonicalToolName(toolName);
  const argKey = AGENT_DOCS_TOOL_PATH_ARGS[name];
  if (!argKey) return null;
  let args: any = rawArguments;
  if (typeof rawArguments === 'string') {
    try {
      args = JSON.parse(rawArguments);
    } catch {
      return null;
    }
  }
  if (!args || typeof args !== 'object') return null;
  const normalized = normalizeToolArgs(name, args);
  const target = normalized[argKey];
  return typeof target === 'string' && target.trim() ? target : null;
}

export interface AgentDocListEntry {
  /** 相对工作区的 POSIX 路径。 */
  path: string;
  /** 文件字节数。 */
  size: number;
  /** 预算内实际注入的字符数。 */
  chars: number;
  /** 原始字符数。 */
  originalChars: number;
  /** 是否被单文件上限或总预算截断。 */
  truncated: boolean;
  /** 根目录 0，子目录按层级递增。 */
  depth: number;
}

export interface AgentDocsDiscovery {
  docs: AgentDocListEntry[];
  /** 所有文档注入字符数合计（≤ charBudget）。 */
  totalChars: number;
  charBudget: number;
  truncated: boolean;
}

/**
 * 扫描工作区内已发现的约定文档（根 + 有界遍历子目录），用于 `GET /api/workspaces/:id/agents-docs`。
 * 跳过 node_modules/.git 等目录与符号链接目录；只读，不修改工作区。
 */
export function discoverWorkspaceAgentDocs(
  workspaceCwd: string,
  options: { budgetChars?: number; maxFileChars?: number } = {}
): AgentDocsDiscovery {
  const workspace = path.resolve(String(workspaceCwd || '.'));
  const realWorkspace = safeRealpath(workspace) ?? workspace;
  const budgetChars = positiveInt(options.budgetChars, AGENT_DOCS_BUDGET_CHARS);
  const maxFileChars = positiveInt(options.maxFileChars, AGENT_DOCS_MAX_FILE_CHARS);
  const docs: AgentDocListEntry[] = [];
  let used = 0;
  let truncated = false;
  let visited = 0;
  const maxQueue = SCAN_MAX_DIRS * 4;
  const queue: Array<{ dirRel: string; depth: number }> = [{ dirRel: '', depth: 0 }];
  while (queue.length > 0 && visited < SCAN_MAX_DIRS) {
    const current = queue.shift()!;
    visited++;
    const picked = pickDocInDir(workspace, current.dirRel, realWorkspace);
    if (picked) {
      const allowed = Math.max(0, Math.min(maxFileChars, budgetChars - used));
      const chars = Math.min(picked.content.length, allowed);
      const docTruncated = chars < picked.content.length;
      if (docTruncated) truncated = true;
      if (docs.length < SCAN_MAX_DOCS) {
        docs.push({
          path: picked.relPath,
          size: picked.size,
          chars,
          originalChars: picked.content.length,
          truncated: docTruncated,
          depth: current.depth,
        });
        used += chars;
      } else {
        truncated = true;
      }
    }
    if (current.depth >= SCAN_MAX_DEPTH) continue;
    const dirAbs = current.dirRel ? path.join(workspace, ...current.dirRel.split('/')) : workspace;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dirAbs, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (!ent.isDirectory()) continue; // 不跟随符号链接/junction 目录
      if (ent.name.startsWith('.') || SCAN_SKIP_DIRS.has(ent.name)) continue;
      const childAbs = path.join(dirAbs, ent.name);
      if (!isPathInsideWorkspace(realWorkspace, childAbs)) continue;
      if (queue.length >= maxQueue) {
        truncated = true;
        break;
      }
      queue.push({ dirRel: current.dirRel ? `${current.dirRel}/${ent.name}` : ent.name, depth: current.depth + 1 });
    }
  }
  if (queue.length > 0) truncated = true;
  return { docs, totalChars: used, charBudget: budgetChars, truncated };
}
