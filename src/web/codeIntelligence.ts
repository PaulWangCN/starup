/**
 * 代码智能：TypeScript 静态诊断（code_diagnostics）与基于 import/引用图的影响面（code_impact）。
 *
 * 设计取舍：
 * - 诊断直接使用仓库已有的 typescript 编译器 API：优先读取工作区 tsconfig.json（含 extends），
 *   否则回退到合理的 ES2022 默认选项；一次调用只创建一个 Program，不写文件、不执行代码。
 * - 影响面是静态近似：文件模式沿 compileGraph 产出的反向 import 边（importers/importIn）做
 *   BFS；符号模式先用符号/引用索引定位定义文件与直接引用者，再沿同一反向 import 闭包展开。
 *   它不声称等于运行时调用图，测试建议也只基于闭包与 basename 关联。
 * - 所有用户传入路径都限定在工作区内：拒绝绝对路径、".."、符号链接逃逸；不读取工作区外源码。
 *   编译器自身仍会读取 lib.d.ts 与 node_modules 类型声明（类型检查必需），但这些位置的诊断会被过滤。
 */
import * as fs from 'fs';
import * as path from 'path';
import type * as ts from 'typescript';
import type { CompiledGraph } from './codeIndexGraph';
import { compileGraph, isTestPath } from './codeIndexGraph';
import type { CodeSymbol, FileIndexData } from './codeIndexParser';
import { SKIPPED_DIRS, isIndexableFile, languageOf, parseSourceFile } from './codeIndexParser';

/**
 * `typescript` 编译器 API 只在真正做诊断/读 tsconfig 时按需加载（顶层 require 约 190ms，拖慢冷启动）；
 * 类型仍由 `import type * as ts` 静态校验。
 */
function loadTypescript(): typeof import('typescript') {
  return require('typescript') as typeof import('typescript');
}

// ───────────────────────────── 通用工具 ─────────────────────────────

function toPosix(p: string): string {
  return p.split(path.sep).join('/');
}

function clampInt(value: any, def: number, min: number, max: number): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return def;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

function isInside(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function relHasNodeModules(rel: string): boolean {
  return rel.split('/').includes('node_modules');
}

/** 工作区内相对路径解析：拒绝绝对路径、".."、不存在的路径与符号链接逃逸。 */
export function resolveWorkspacePath(cwd: string, raw?: string): { realRoot: string; abs: string; rel: string } {
  let realRoot: string;
  try {
    realRoot = fs.realpathSync.native(path.resolve(cwd));
  } catch {
    throw new Error(`工作区目录不存在或不可访问：${cwd}`);
  }
  const input = (raw ?? '').trim();
  if (input.includes('\0')) throw new Error('路径包含非法字符');
  if (!input || input === '.') return { realRoot, abs: realRoot, rel: '.' };
  if (path.isAbsolute(input) || /^[a-zA-Z]:/.test(input) || input.startsWith('\\\\')) {
    throw new Error(`路径必须是工作区内的相对路径，不能是绝对路径：${raw}`);
  }
  const normalized = input.replace(/\\/g, '/');
  if (normalized.split('/').some((seg) => seg === '..')) {
    throw new Error(`路径越界：不允许使用 ".." 访问工作区之外的路径（${raw}）`);
  }
  const lexical = path.resolve(realRoot, normalized);
  if (!isInside(realRoot, lexical)) throw new Error(`路径越界：${raw} 不在工作区内`);
  let real: string;
  try {
    real = fs.realpathSync.native(lexical);
  } catch {
    throw new Error(`路径不存在：${raw}`);
  }
  if (!isInside(realRoot, real)) {
    throw new Error(`路径越界：${raw} 经符号链接指向工作区之外`);
  }
  return { realRoot, abs: real, rel: toPosix(path.relative(realRoot, real)) || '.' };
}

// ───────────────────────────── 1. TypeScript 诊断 ─────────────────────────────

export const DIAGNOSTIC_DEFAULT_MAX = 100;
export const DIAGNOSTIC_HARD_MAX = 500;
/** 单次诊断最多分析的源文件数（有 tsconfig / 显式目录 800，无 tsconfig 全仓 300）。 */
export const DIAGNOSTIC_MAX_FILES = 800;
export const DIAGNOSTIC_MAX_FILES_NO_CONFIG = 300;
const MAX_SOURCE_BYTES = 24 * 1024 * 1024;
const MAX_DIAG_FILE_BYTES = 512 * 1024;
const TS_SOURCE_EXTS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']);
const TS_SOURCE_LABEL = '.ts/.tsx/.mts/.cts/.js/.jsx/.mjs/.cjs';

export type DiagnosticSeverity = 'error' | 'warning' | 'suggestion' | 'message';

export interface CodeDiagnosticItem {
  file: string;
  line: number;
  column: number;
  code: string;
  severity: DiagnosticSeverity;
  message: string;
}

export interface CodeDiagnosticsOptions {
  /** 相对工作区的文件或目录；缺省为整个工作区（优先遵循 tsconfig 的 include/exclude）。 */
  path?: string;
  /** 最多返回多少条诊断，默认 100，范围 1-500。 */
  max?: number;
}

export interface CodeDiagnosticsResult {
  status: 'ok' | 'no-files' | 'not-applicable';
  root: string;
  path: string | null;
  scope: string;
  configPath: string | null;
  usedDefaultConfig: boolean;
  filesChecked: number;
  skippedFiles: number;
  diagnostics: CodeDiagnosticItem[];
  total: number;
  errors: number;
  warnings: number;
  /** 诊断条数是否因 max 被截断。 */
  truncated: boolean;
  /** 是否因文件数/字节上限没有分析全部候选文件。 */
  filesTruncated: boolean;
  limit: number;
  notes: string[];
  tookMs: number;
  message?: string;
}

function isTsSource(file: string): boolean {
  return TS_SOURCE_EXTS.has(path.extname(file).toLowerCase());
}

function defaultDiagnosticOptions(): ts.CompilerOptions {
  const ts = loadTypescript();
  return {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ES2022,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    jsx: ts.JsxEmit.ReactJSX,
    allowJs: true,
    checkJs: false,
    esModuleInterop: true,
    resolveJsonModule: true,
    skipLibCheck: true,
    noEmit: true,
    forceConsistentCasingInFileNames: true,
  };
}

function errorTextOf(d: ts.Diagnostic): string {
  const ts = loadTypescript();
  return `TS${d.code} ${ts.flattenDiagnosticMessageText(d.messageText, ' ').replace(/\s+/g, ' ').trim()}`;
}

interface LoadedTsConfig {
  kind: 'tsconfig' | 'default';
  configPath: string | null;
  options: ts.CompilerOptions;
  fileNames: string[];
  excludeGlobs: string[];
  notes: string[];
}

/** 限制 tsconfig 解析（含 extends、include）只能读工作区内文件，避免相对路径/符号链接逃逸。 */
function createBoundedConfigHost(realRoot: string): ts.ParseConfigHost {
  const ts = loadTypescript();
  const withinRoot = (p: string): boolean => {
    if (!p) return false;
    const abs = path.isAbsolute(p) ? p : path.resolve(realRoot, p);
    try {
      const real = fs.realpathSync.native(abs);
      return isInside(realRoot, real);
    } catch {
      return false;
    }
  };
  return {
    useCaseSensitiveFileNames: ts.sys.useCaseSensitiveFileNames,
    readDirectory: (rootDir, extensions, excludes, includes, depth) => {
      const abs = path.isAbsolute(rootDir) ? rootDir : path.resolve(realRoot, rootDir);
      if (!withinRoot(abs)) return [];
      return ts.sys.readDirectory(abs, extensions, excludes, includes, depth);
    },
    fileExists: (fileName) => withinRoot(fileName) && ts.sys.fileExists(fileName),
    readFile: (fileName) => (withinRoot(fileName) ? ts.sys.readFile(fileName) : undefined),
    getCurrentDirectory: () => realRoot,
  };
}

function loadTsConfig(realRoot: string): LoadedTsConfig {
  const ts = loadTypescript();
  const configPath = path.join(realRoot, 'tsconfig.json');
  const fallback = (notes: string[]): LoadedTsConfig => ({
    kind: 'default',
    configPath: null,
    options: defaultDiagnosticOptions(),
    fileNames: [],
    excludeGlobs: [],
    notes,
  });
  let isFile = false;
  try {
    isFile = fs.statSync(configPath).isFile();
  } catch {
    isFile = false;
  }
  if (!isFile) return fallback([]);

  let raw: any;
  try {
    const read = ts.readConfigFile(configPath, ts.sys.readFile);
    if (read.error) {
      return fallback([`tsconfig.json 无法读取（${errorTextOf(read.error)}），已回退默认 TypeScript 配置。`]);
    }
    raw = read.config;
  } catch (e: any) {
    return fallback([`tsconfig.json 读取异常（${String(e?.message || e).slice(0, 120)}），已回退默认 TypeScript 配置。`]);
  }

  let parsed: ts.ParsedCommandLine;
  try {
    parsed = ts.parseJsonConfigFileContent(raw, createBoundedConfigHost(realRoot), realRoot, {}, configPath);
  } catch (e: any) {
    return fallback([`tsconfig.json 解析异常（${String(e?.message || e).slice(0, 120)}），已回退默认 TypeScript 配置。`]);
  }
  const fatal = (parsed.errors || []).filter(
    (e) => e.category === ts.DiagnosticCategory.Error && e.code !== 18003 && e.code !== 18002,
  );
  if (fatal.length) {
    const first = errorTextOf(fatal[0]).slice(0, 180);
    return fallback([`tsconfig.json 解析失败（${first}${fatal.length > 1 ? ` 等 ${fatal.length} 项` : ''}），已回退默认 TypeScript 配置。`]);
  }
  const excludeGlobs = Array.isArray(raw?.exclude) ? raw.exclude.filter((x: any) => typeof x === 'string') : [];
  const notes: string[] = [];
  if ((parsed.errors || []).length) {
    notes.push(`tsconfig.json 提示：${errorTextOf(parsed.errors[0]).slice(0, 180)}`);
  }
  return {
    kind: 'tsconfig',
    configPath,
    options: {
      ...parsed.options,
      noEmit: true,
      skipLibCheck: true,
      incremental: false,
      composite: false,
      emitDeclarationOnly: false,
      tsBuildInfoFile: undefined,
      outFile: undefined,
    },
    fileNames: parsed.fileNames || [],
    excludeGlobs,
    notes,
  };
}

function escapeRegExp(text: string): string {
  return text.replace(/[.+^${}()|[\]\\]/g, '\\$&');
}

function globToRegExp(glob: string): RegExp {
  const g = glob.replace(/\\/g, '/').replace(/^\.\//, '');
  let out = '^';
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === '*') {
      if (g[i + 1] === '*') {
        i++;
        if (g[i + 1] === '/') {
          i++;
          out += '(?:.*/)?';
        } else {
          out += '.*';
        }
      } else {
        out += '[^/]*';
      }
    } else if (c === '?') {
      out += '[^/]';
    } else {
      out += escapeRegExp(c);
    }
  }
  return new RegExp(out);
}

/** 把 tsconfig 自己的 exclude 模式转成路径判断；用于显式目录范围（默认全仓范围由 TS 自身应用 include/exclude）。 */
function makeExcluder(realRoot: string, globs: string[]): (abs: string) => boolean {
  const rules = globs
    .map((raw) => raw.trim())
    .filter((g) => !!g && g !== '.' && !path.isAbsolute(g))
    .map((g) => {
      let norm = g.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
      if (!norm) return null;
      const hasWildcard = /[*?]/.test(norm);
      if (!hasWildcard) {
        return new RegExp(`^${escapeRegExp(norm)}(?:/|$)`);
      }
      if (norm.endsWith('/')) norm += '**';
      return globToRegExp(norm);
    })
    .filter((r): r is RegExp => !!r);
  if (!rules.length) return () => false;
  return (abs: string): boolean => {
    const rel = toPosix(path.relative(realRoot, abs));
    if (!rel || rel.startsWith('..')) return false;
    return rules.some((re) => re.test(rel) || re.test(`${rel}/`));
  };
}

interface CollectedDiagnosticFiles {
  files: string[];
  skipped: number;
  truncated: boolean;
}

function collectFromDirectory(
  realRoot: string,
  dir: string,
  maxFiles: number,
  exclude: (abs: string) => boolean,
): CollectedDiagnosticFiles {
  const files: string[] = [];
  let skipped = 0;
  let truncated = false;
  let bytes = 0;
  const visit = (current: string): void => {
    if (truncated) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      skipped++;
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (truncated) return;
      const abs = path.join(current, entry.name);
      if (entry.isSymbolicLink()) {
        skipped++;
        continue;
      }
      if (entry.isDirectory()) {
        if (entry.name.startsWith('.') || SKIPPED_DIRS.has(entry.name)) continue;
        if (!isInside(realRoot, abs) || exclude(abs)) continue;
        visit(abs);
        continue;
      }
      if (!entry.isFile()) continue;
      if (entry.name.startsWith('.') || !isTsSource(entry.name)) continue;
      if (exclude(abs)) continue;
      let st: fs.Stats;
      try {
        st = fs.statSync(abs);
      } catch {
        skipped++;
        continue;
      }
      if (st.size > MAX_DIAG_FILE_BYTES) {
        skipped++;
        continue;
      }
      if (files.length >= maxFiles || bytes + st.size > MAX_SOURCE_BYTES) {
        truncated = true;
        return;
      }
      let real: string;
      try {
        real = fs.realpathSync.native(abs);
      } catch {
        skipped++;
        continue;
      }
      if (!isInside(realRoot, real)) {
        skipped++;
        continue;
      }
      files.push(real);
      bytes += st.size;
    }
  };
  visit(dir);
  files.sort((a, b) => toPosix(path.relative(realRoot, a)).localeCompare(toPosix(path.relative(realRoot, b))));
  return { files, skipped, truncated };
}

function collectFromConfig(realRoot: string, fileNames: string[], maxFiles: number): CollectedDiagnosticFiles {
  const files: string[] = [];
  const seen = new Set<string>();
  let skipped = 0;
  let truncated = false;
  let bytes = 0;
  const sorted = [...fileNames].sort();
  for (const raw of sorted) {
    const abs = path.resolve(realRoot, raw);
    if (!isTsSource(abs)) continue;
    const rel = toPosix(path.relative(realRoot, abs));
    if (!rel || rel.startsWith('..') || relHasNodeModules(rel)) {
      skipped++;
      continue;
    }
    let real: string;
    try {
      real = fs.realpathSync.native(abs);
    } catch {
      skipped++;
      continue;
    }
    if (!isInside(realRoot, real)) {
      skipped++;
      continue;
    }
    if (seen.has(real)) continue;
    let st: fs.Stats;
    try {
      st = fs.statSync(real);
    } catch {
      skipped++;
      continue;
    }
    if (!st.isFile()) continue;
    if (st.size > MAX_DIAG_FILE_BYTES) {
      skipped++;
      continue;
    }
    if (files.length >= maxFiles || bytes + st.size > MAX_SOURCE_BYTES) {
      truncated = true;
      break;
    }
    seen.add(real);
    files.push(real);
    bytes += st.size;
  }
  return { files, skipped, truncated };
}

function severityOf(category: ts.DiagnosticCategory): DiagnosticSeverity {
  const ts = loadTypescript();
  switch (category) {
    case ts.DiagnosticCategory.Error:
      return 'error';
    case ts.DiagnosticCategory.Warning:
      return 'warning';
    case ts.DiagnosticCategory.Suggestion:
      return 'suggestion';
    default:
      return 'message';
  }
}

/**
 * 收集工作区 TypeScript/JavaScript 诊断（只读、不写文件、不执行代码）。
 * 失败（路径不存在/越界、cwd 不可用）时抛出 Error，由工具层转为 success:false。
 */
export function collectCodeDiagnostics(cwd: string, opts: CodeDiagnosticsOptions = {}): CodeDiagnosticsResult {
  const ts = loadTypescript();
  const t0 = Date.now();
  const rootInfo = resolveWorkspacePath(cwd, '.');
  const realRoot = rootInfo.realRoot;
  const max = clampInt(opts.max, DIAGNOSTIC_DEFAULT_MAX, 1, DIAGNOSTIC_HARD_MAX);
  const loaded = loadTsConfig(realRoot);
  const notes = [...loaded.notes];
  const base: Omit<CodeDiagnosticsResult, 'status'> = {
    root: realRoot,
    path: null,
    scope: '整个工作区',
    configPath: loaded.configPath,
    usedDefaultConfig: loaded.kind === 'default',
    filesChecked: 0,
    skippedFiles: 0,
    diagnostics: [],
    total: 0,
    errors: 0,
    warnings: 0,
    truncated: false,
    filesTruncated: false,
    limit: max,
    notes,
    tookMs: 0,
  };
  const finish = (res: Omit<CodeDiagnosticsResult, 'tookMs'>): CodeDiagnosticsResult => ({
    ...res,
    tookMs: Math.max(0, Date.now() - t0),
  });

  let collected: CollectedDiagnosticFiles;
  let options: ts.CompilerOptions = loaded.options;
  const rawPath = opts.path === undefined || opts.path === null ? '' : String(opts.path).trim();

  if (rawPath) {
    const target = resolveWorkspacePath(realRoot, rawPath);
    base.path = target.rel;
    base.scope = target.rel === '.' ? '整个工作区' : target.rel;
    let st: fs.Stats;
    try {
      st = fs.statSync(target.abs);
    } catch {
      throw new Error(`路径不存在：${rawPath}`);
    }
    if (st.isDirectory()) {
      const exclude = makeExcluder(realRoot, loaded.excludeGlobs);
      collected = collectFromDirectory(realRoot, target.abs, DIAGNOSTIC_MAX_FILES, exclude);
    } else if (st.isFile()) {
      if (!isTsSource(target.abs)) {
        return finish({
          ...base,
          status: 'not-applicable',
          message: `无诊断：${target.rel} 不是 TypeScript/JavaScript 源码文件（支持 ${TS_SOURCE_LABEL}），已跳过。`,
        });
      }
      if (st.size > MAX_DIAG_FILE_BYTES) {
        return finish({
          ...base,
          status: 'not-applicable',
          skippedFiles: 1,
          message: `无诊断：${target.rel} 大小 ${Math.ceil(st.size / 1024)} KB 超过单文件上限 ${MAX_DIAG_FILE_BYTES / 1024} KB，未分析。`,
        });
      }
      collected = { files: [target.abs], skipped: 0, truncated: false };
      if (loaded.kind === 'tsconfig' && !loaded.options.allowJs && /\.(c|m)?jsx?$/i.test(target.abs)) {
        options = { ...options, allowJs: true };
        notes.push('tsconfig.json 未启用 allowJs；为分析显式指定的 JS 文件，本次临时开启 allowJs。');
      }
    } else {
      throw new Error(`路径不是普通文件或目录：${rawPath}`);
    }
  } else if (loaded.kind === 'tsconfig') {
    collected = collectFromConfig(realRoot, loaded.fileNames, DIAGNOSTIC_MAX_FILES);
    if (loaded.fileNames.length === 0) {
      notes.push('tsconfig.json 未匹配到任何源文件（可传 path 指定文件/目录，或检查 include/exclude/files 配置）。');
    }
  } else {
    collected = collectFromDirectory(realRoot, realRoot, DIAGNOSTIC_MAX_FILES_NO_CONFIG, () => false);
    notes.push(
      `未找到 tsconfig.json：使用默认 TypeScript 选项（target ES2022、module ES2022、moduleResolution Bundler、jsx react-jsx、allowJs）。完整类型语义请提供 tsconfig.json。`,
    );
  }

  base.skippedFiles = collected.skipped;
  base.filesTruncated = collected.truncated;
  if (collected.truncated) {
    const maxFiles = rawPath ? DIAGNOSTIC_MAX_FILES : loaded.kind === 'tsconfig' ? DIAGNOSTIC_MAX_FILES : DIAGNOSTIC_MAX_FILES_NO_CONFIG;
    notes.push(
      `源文件数量/体积超过单次分析上限（最多 ${maxFiles} 个文件、${MAX_SOURCE_BYTES / (1024 * 1024)} MB），本次只分析前 ${collected.files.length} 个；可用 path 缩小范围。`,
    );
  }
  if (collected.skipped > 0) {
    notes.push(`已跳过 ${collected.skipped} 个文件（超大、符号链接、工作区外、node_modules 或读取失败）。`);
  }
  if (collected.files.length === 0) {
    return finish({
      ...base,
      status: 'no-files',
      message: `无诊断：在 ${base.scope === '整个工作区' ? '工作区' : base.scope} 中未找到可诊断的 TypeScript/JavaScript 源文件（支持 ${TS_SOURCE_LABEL}）。`,
    });
  }

  // 一次调用只创建一个 Program；强制 noEmit 保证不写任何文件。
  const program = ts.createProgram(collected.files, { ...options, noEmit: true, skipLibCheck: true });
  const rawDiagnostics = ts.getPreEmitDiagnostics(program);

  const globalNotes: string[] = [];
  const items: CodeDiagnosticItem[] = [];
  for (const d of rawDiagnostics) {
    if (!d.file) {
      if (globalNotes.length < 3) globalNotes.push(errorTextOf(d).slice(0, 220));
      continue;
    }
    const fileName = path.isAbsolute(d.file.fileName) ? d.file.fileName : path.resolve(realRoot, d.file.fileName);
    let realFile = fileName;
    try {
      realFile = fs.realpathSync.native(fileName);
    } catch {
      realFile = fileName;
    }
    if (!isInside(realRoot, fileName) || !isInside(realRoot, realFile)) continue;
    const rel = toPosix(path.relative(realRoot, realFile));
    if (!rel || rel.startsWith('..') || relHasNodeModules(rel)) continue;
    if (!isTsSource(rel)) continue;
    let line = 1;
    let column = 1;
    if (d.start !== undefined) {
      const lc = d.file.getLineAndCharacterOfPosition(d.start);
      line = lc.line + 1;
      column = lc.character + 1;
    }
    const message = ts.flattenDiagnosticMessageText(d.messageText, ' ').replace(/\s+/g, ' ').trim();
    items.push({
      file: rel,
      line,
      column,
      code: `TS${d.code}`,
      severity: severityOf(d.category),
      message: message.length > 400 ? `${message.slice(0, 399)}…` : message,
    });
  }
  if (globalNotes.length) {
    notes.push(`另有 ${rawDiagnostics.filter((d) => !d.file).length} 条配置/全局诊断未计入源文件诊断：${globalNotes.join('；')}`);
  }
  items.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.column - b.column || a.code.localeCompare(b.code));
  const total = items.length;
  const errors = items.filter((d) => d.severity === 'error').length;
  const warnings = items.filter((d) => d.severity === 'warning').length;
  const shown = items.slice(0, max);
  return finish({
    ...base,
    status: 'ok',
    filesChecked: collected.files.length,
    diagnostics: shown,
    total,
    errors,
    warnings,
    truncated: total > shown.length,
  });
}

export function renderCodeDiagnostics(res: CodeDiagnosticsResult): string {
  const lines: string[] = [];
  const scopeLabel = res.scope === '.' || !res.scope ? '整个工作区' : res.scope;
  lines.push(`TypeScript 诊断：${scopeLabel}`);
  if (res.status !== 'ok') {
    lines.push(res.message || '无诊断。');
    if (res.notes.length) {
      lines.push('说明：');
      for (const n of res.notes) lines.push(`- ${n}`);
    }
    return lines.join('\n');
  }
  lines.push(
    `配置：${res.configPath ? toPosix(path.relative(res.root, res.configPath)) : '默认 TypeScript 选项（无 tsconfig.json）'} · 已检查 ${res.filesChecked} 个文件 · 错误 ${res.errors} · 警告 ${res.warnings} · 总诊断 ${res.total}`,
  );
  if (res.diagnostics.length === 0) {
    lines.push(
      res.filesTruncated
        ? '无诊断：已检查的文件中未发现 TypeScript 语法/类型诊断（注意：受文件数/体积上限限制，未覆盖整个工作区）。'
        : '无诊断：已检查的文件中未发现 TypeScript 语法/类型诊断。',
    );
  } else {
    lines.push(`诊断列表（展示 ${res.diagnostics.length}/${res.total} 条，max=${res.limit}）：`);
    for (const d of res.diagnostics) {
      lines.push(`${d.file}:${d.line}:${d.column} ${d.code} ${d.severity} ${d.message}`);
    }
    if (res.total > res.diagnostics.length) {
      lines.push(
        `…已截断：共 ${res.total} 条，只展示前 ${res.diagnostics.length} 条（可将 max 提高到最多 ${DIAGNOSTIC_HARD_MAX}，或用 path 缩小范围）。`,
      );
    }
  }
  if (res.notes.length) {
    lines.push('说明：');
    for (const n of res.notes) lines.push(`- ${n}`);
  }
  lines.push('仅为 TypeScript 静态诊断，不替代运行测试/构建。');
  return lines.join('\n');
}

// ───────────────────────────── 2. 影响面（反向 import 闭包 + 引用索引） ─────────────────────────────

export const IMPACT_DEFAULT_DEPTH = 2;
export const IMPACT_MAX_DEPTH = 5;
const MAX_TEST_SUGGESTIONS = 30;
const STANDALONE_GRAPH_MAX_FILES = 1200;
const STANDALONE_GRAPH_MAX_BYTES = 24 * 1024 * 1024;
const STANDALONE_GRAPH_MAX_FILE_BYTES = 512 * 1024;

export interface CodeImpactOptions {
  /** 工作区内相对文件路径。 */
  file?: string;
  /** 符号名（函数/类/方法/变量），支持 Class.method；file 同时给出时先在该文件查找。 */
  symbol?: string;
  /** 反向依赖层数，默认 2，范围 0-5。 */
  depth?: number;
  /** 是否包含测试文件（影响面与测试建议），默认 true。 */
  includeTests?: boolean;
}

export interface ImpactVia {
  /** 依赖边来源：被导入/被引用的文件（相对工作区）。 */
  through: string;
  /** 依赖方文件中的行号：import 语句行或引用所在行（可能缺失）。 */
  line?: number;
  kind: 'import' | 'reference';
  /** 引用模式下被引用的符号名。 */
  names?: string[];
}

export interface ImpactFileItem {
  file: string;
  distance: number;
  isTest: boolean;
  via: ImpactVia[];
}

export interface ImpactTestSuggestion {
  file: string;
  /** 在影响闭包内时为其到目标的距离；仅命名关联时为 null。 */
  distance: number | null;
  reasons: string[];
}

export interface CodeImpactResult {
  root: string;
  targetKind: 'file' | 'symbol';
  targetFile: string | null;
  symbol: string | null;
  definitions: Array<{ name: string; kind: string; file: string; line: number; signature: string; exported: boolean }>;
  depth: number;
  includeTests: boolean;
  /** 距离 >= 1 的受影响文件，按距离升序。 */
  affected: ImpactFileItem[];
  testSuggestions: ImpactTestSuggestion[];
  testsTruncated: boolean;
  testSuggestionTotal: number;
  truncatedDepth: boolean;
  deeperFiles: number;
  graphFiles: number;
  graphSource: 'index' | 'fresh' | 'provided';
  notes: string[];
  tookMs: number;
}

export interface CodeImpactContext {
  source?: 'index' | 'fresh' | 'provided';
  notes?: string[];
}

function normalizeRelKey(input: string): string | null {
  let rel = input.trim().replace(/\\/g, '/');
  if (!rel) return null;
  if (path.isAbsolute(rel) || /^[a-zA-Z]:/.test(rel) || rel.startsWith('//')) return null;
  rel = rel.replace(/^\.\//, '').replace(/\/+/g, '/');
  if (rel.split('/').some((seg) => seg === '..')) return null;
  return rel;
}

function resolveGraphFile(g: CompiledGraph, fileArg: string): string | null {
  const rel = normalizeRelKey(fileArg);
  if (!rel) return null;
  if (g.files.has(rel)) return rel;
  const lower = rel.toLowerCase();
  const exact = [...g.files.keys()].filter((k) => k.toLowerCase() === lower);
  if (exact.length === 1) return exact[0];
  const suffix = [...g.files.keys()].filter((k) => {
    const kl = k.toLowerCase();
    return kl.endsWith(`/${lower}`) || kl === lower;
  });
  if (suffix.length === 1) return suffix[0];
  return null;
}

/** 与 CodeIndexService.lookupSymbols 相同的符号解析规则：精确 → Class.method → 大小写不敏感。 */
function lookupSymbols(g: CompiledGraph, symbol: string): CodeSymbol[] {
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

interface DirectReference {
  file: string;
  line: number;
  name: string;
  throughFile: string;
}

/**
 * 利用符号/引用索引找“直接引用者”：从定义名出发，沿 localImports 的绑定传播到导入方/再导出链，
 * 再在文件 refs/calls 中查找对应标识符。词法级估计：不解析类型，也不做跨文件重命名解析。
 */
function collectDirectReferencers(g: CompiledGraph, defs: CodeSymbol[]): DirectReference[] {
  if (!defs.length) return [];
  const defFiles = new Set(defs.map((d) => d.file));
  const namesByFile = new Map<string, Set<string>>();
  for (const d of defs) {
    let set = namesByFile.get(d.file);
    if (!set) namesByFile.set(d.file, (set = new Set()));
    set.add(d.name);
    // Class.method 入口：导入方通常导入的是类名而非方法名；把父级（末段）也作为传播名，
    // 这样 `new Engine().start()` 所在文件能被识别为直接引用者（词法级估计）。
    const parentLeaf = d.parent ? d.parent.split('.').pop() : '';
    if (parentLeaf) set.add(parentLeaf);
  }
  // 导入绑定传播：文件导入的符号若属于目标符号的本地名字集合，则把本地别名加入该文件的候选名字。
  for (let round = 0; round < 20; round++) {
    let changed = false;
    for (const [file, imports] of g.localImports) {
      for (const imp of imports) {
        const targetNames = namesByFile.get(imp.to);
        if (!targetNames) continue;
        let localNames = namesByFile.get(file);
        for (const b of imp.names) {
          if (b.kind === 'namespace' || b.imported === '*') continue;
          if (!targetNames.has(b.imported) && !targetNames.has(b.local)) continue;
          if (!localNames) namesByFile.set(file, (localNames = new Set()));
          if (!localNames.has(b.local)) {
            localNames.add(b.local);
            changed = true;
          }
          if (b.imported && !localNames.has(b.imported)) {
            localNames.add(b.imported);
            changed = true;
          }
        }
      }
    }
    if (!changed) break;
  }
  const defFileByName = new Map<string, string>();
  for (const d of defs) if (!defFileByName.has(d.name)) defFileByName.set(d.name, d.file);
  const byFile = new Map<string, DirectReference>();
  for (const [file, data] of g.files) {
    if (defFiles.has(file)) continue;
    const names = namesByFile.get(file);
    if (!names || names.size === 0) continue;
    for (const name of names) {
      const lines = [...(data.refs[name] ?? []), ...(data.calls[name] ?? [])].filter((n) => Number.isFinite(n) && n > 0);
      if (!lines.length) continue;
      const line = Math.min(...lines);
      const existing = byFile.get(file);
      if (!existing || line < existing.line) {
        byFile.set(file, { file, line, name, throughFile: defFileByName.get(name) || [...defFiles][0] });
      }
    }
  }
  return [...byFile.values()];
}

function normalizeTestBase(file: string): string {
  const base = path.posix.basename(file.toLowerCase());
  return base
    .replace(/\.(d\.)?[cm]?[tj]sx?$/, '')
    .replace(/[-_.](test|spec)$/, '');
}

function looksLikeTestFile(file: string): boolean {
  return isTestPath(file) || /(^|\/)[^/]+\.(test|spec)\.[^/]+$/i.test(file);
}

/**
 * 基于已编译代码图谱计算影响面（纯函数，不访问数据库/文件系统）。
 * 校验失败（file 不在图中、symbol 不存在、两者都缺省）抛出 Error。
 */
export function computeCodeImpact(
  g: CompiledGraph,
  root: string,
  opts: CodeImpactOptions = {},
  ctx: CodeImpactContext = {},
): CodeImpactResult {
  const depth = clampInt(opts.depth, IMPACT_DEFAULT_DEPTH, 0, IMPACT_MAX_DEPTH);
  const includeTests = opts.includeTests !== false;
  const fileArg = typeof opts.file === 'string' ? opts.file.trim() : '';
  const symbolArg = typeof opts.symbol === 'string' ? opts.symbol.trim() : '';
  if (!fileArg && !symbolArg) {
    throw new Error('code_impact 需要 file（工作区内相对文件路径）或 symbol（函数/类/方法名）至少一个。');
  }
  const notes: string[] = [...(ctx.notes || [])];
  let targetFile: string | null = null;
  if (fileArg) {
    targetFile = resolveGraphFile(g, fileArg);
    if (!targetFile) {
      const normalized = normalizeRelKey(fileArg);
      if (!normalized) {
        throw new Error(`file 必须是工作区内的相对路径（不能是绝对路径或包含 ".."）：${fileArg}`);
      }
      throw new Error(`文件不在代码图谱中：${fileArg}（未索引或路径有误；可先调用 code_search 确认路径，或检查代码图谱索引）`);
    }
  }

  let definitions: CodeSymbol[] = [];
  if (symbolArg) {
    const scoped = targetFile ? lookupSymbols(g, symbolArg).filter((s) => s.file === targetFile) : [];
    if (scoped.length) {
      definitions = scoped;
    } else {
      const global = lookupSymbols(g, symbolArg);
      if (!global.length) {
        throw new Error(
          targetFile
            ? `在 ${targetFile} 内及全局均未找到符号「${symbolArg}」的定义（可调用 code_references 确认符号名）。`
            : `未在代码图谱中找到符号「${symbolArg}」的定义（可调用 code_references 确认符号名，或改用 file 参数）。`,
        );
      }
      if (targetFile) {
        notes.push(`符号「${symbolArg}」未在 ${targetFile} 内定义，已按全局符号解析。`);
      }
      definitions = global;
    }
  }

  const seedFiles: string[] = [];
  if (symbolArg) {
    for (const d of definitions) if (g.files.has(d.file) && !seedFiles.includes(d.file)) seedFiles.push(d.file);
  } else if (targetFile) {
    seedFiles.push(targetFile);
  }
  if (!seedFiles.length) {
    throw new Error(symbolArg ? `符号「${symbolArg}」的定义文件不在当前代码图谱中。` : `文件不在代码图谱中：${fileArg}`);
  }

  const include = (file: string): boolean => includeTests || !looksLikeTestFile(file);
  const visited = new Map<string, number>();
  const viaMap = new Map<string, ImpactVia[]>();
  const addVia = (file: string, via: ImpactVia): void => {
    let list = viaMap.get(file);
    if (!list) viaMap.set(file, (list = []));
    const exists = list.some(
      (v) => v.kind === via.kind && v.through === via.through && v.line === via.line && (v.names || []).join(',') === (via.names || []).join(','),
    );
    if (!exists) list.push(via);
  };
  for (const seed of seedFiles) visited.set(seed, 0);

  // 符号模式：先定位直接引用者（距离 1），它们可能并未直接 import 定义文件（如经 barrel 再导出）。
  const directRefs = symbolArg && depth >= 1 ? collectDirectReferencers(g, definitions.filter((d) => seedFiles.includes(d.file))) : [];
  const directRefByFile = new Map<string, DirectReference>();
  for (const ref of directRefs) {
    if (seedFiles.includes(ref.file) || !g.files.has(ref.file) || !include(ref.file)) continue;
    const prev = directRefByFile.get(ref.file);
    if (!prev || ref.line < prev.line) directRefByFile.set(ref.file, ref);
  }

  let frontier: string[] = [...seedFiles];
  const deeper = new Set<string>();
  for (let level = 0; level < depth; level++) {
    const next: string[] = [];
    for (const cur of frontier) {
      for (const imp of g.importers.get(cur) ?? []) {
        const from = imp.from;
        if (!from || from === cur || !g.files.has(from)) continue;
        if (!include(from)) continue;
        if (visited.has(from)) {
          if (visited.get(from) === level + 1) {
            addVia(from, { through: cur, line: imp.line, kind: 'import' });
          }
          continue;
        }
        visited.set(from, level + 1);
        addVia(from, { through: cur, line: imp.line, kind: 'import' });
        next.push(from);
      }
    }
    if (level === 0) {
      for (const ref of directRefByFile.values()) {
        const via: ImpactVia = {
          through: ref.throughFile,
          line: ref.line,
          kind: 'reference',
          names: [ref.name],
        };
        if (visited.has(ref.file)) {
          if (visited.get(ref.file) === 1) addVia(ref.file, via);
          continue;
        }
        visited.set(ref.file, 1);
        addVia(ref.file, via);
        next.push(ref.file);
      }
    }
    frontier = next;
  }
  // 达到 depth 上限后，仍被 frontier 依赖（距离 depth+1）的文件数：仅用于提示，不展开。
  for (const cur of frontier) {
    if (visited.get(cur) !== depth) continue;
    for (const imp of g.importers.get(cur) ?? []) {
      const from = imp.from;
      if (!from || from === cur || !g.files.has(from) || visited.has(from)) continue;
      if (!include(from)) continue;
      deeper.add(from);
    }
  }
  if (depth === 0 && symbolArg) {
    for (const ref of directRefByFile.keys()) deeper.add(ref);
  }

  const affected: ImpactFileItem[] = [];
  for (const [file, distance] of visited) {
    if (distance <= 0) continue;
    affected.push({ file, distance, isTest: looksLikeTestFile(file), via: viaMap.get(file) || [] });
  }
  affected.sort((a, b) => a.distance - b.distance || a.file.localeCompare(b.file));

  // 测试建议：闭包内测试文件 + basename 与目标/直接依赖者相关的测试文件。
  const suggestionMap = new Map<string, { file: string; distance: number | null; reasons: string[] }>();
  const addSuggestion = (file: string, distance: number | null, reason: string): void => {
    let entry = suggestionMap.get(file);
    if (!entry) {
      entry = { file, distance, reasons: [] };
      suggestionMap.set(file, entry);
    } else if (distance !== null && (entry.distance === null || distance < entry.distance)) {
      entry.distance = distance;
    }
    if (reason && !entry.reasons.includes(reason)) entry.reasons.push(reason);
  };
  if (includeTests) {
    for (const item of affected) {
      if (item.isTest) addSuggestion(item.file, item.distance, `影响闭包内测试（距离 ${item.distance}）`);
    }
    const bases = new Map<string, string>();
    for (const seed of seedFiles) bases.set(normalizeTestBase(seed), seed);
    for (const item of affected) {
      if (item.distance === 1 && !item.isTest) {
        const base = normalizeTestBase(item.file);
        if (base && !bases.has(base)) bases.set(base, item.file);
      }
    }
    for (const testFile of g.files.keys()) {
      if (!looksLikeTestFile(testFile)) continue;
      const base = normalizeTestBase(testFile);
      if (!base) continue;
      const related = bases.get(base);
      if (!related) continue;
      const reason = related === testFile ? '测试文件自身在目标中' : `basename 关联：对应 ${related}`;
      addSuggestion(testFile, null, reason);
    }
  } else {
    notes.push('includeTests=false：影响面与测试建议均排除测试文件。');
  }
  // 合并同一测试文件的多个理由，并排序：闭包内按距离优先，其次命名关联。
  let suggestions: ImpactTestSuggestion[] = [...suggestionMap.values()]
    .map((s) => ({ file: s.file, distance: s.distance, reasons: s.reasons }))
    .sort((a, b) => {
      const ad = a.distance === null ? Number.MAX_SAFE_INTEGER : a.distance;
      const bd = b.distance === null ? Number.MAX_SAFE_INTEGER : b.distance;
      return ad - bd || a.file.localeCompare(b.file);
    });
  const testSuggestionTotal = suggestions.length;
  let testsTruncated = false;
  if (suggestions.length > MAX_TEST_SUGGESTIONS) {
    suggestions = suggestions.slice(0, MAX_TEST_SUGGESTIONS);
    testsTruncated = true;
  }

  return {
    root,
    targetKind: symbolArg ? 'symbol' : 'file',
    targetFile,
    symbol: symbolArg || null,
    definitions: definitions
      .filter((d) => seedFiles.includes(d.file))
      .map((d) => ({
        name: d.parent ? `${d.parent}.${d.name}` : d.name,
        kind: d.kind,
        file: d.file,
        line: d.line,
        signature: d.signature || '',
        exported: !!d.exported,
      })),
    depth,
    includeTests,
    affected,
    testSuggestions: suggestions,
    testsTruncated,
    testSuggestionTotal,
    truncatedDepth: deeper.size > 0,
    deeperFiles: deeper.size,
    graphFiles: g.files.size,
    graphSource: ctx.source || 'provided',
    notes,
    tookMs: 0,
  };
}

function renderVia(via: ImpactVia): string {
  if (via.kind === 'reference') {
    const names = (via.names || []).join('/');
    const line = via.line ? `L${via.line}；` : '';
    return `引用 ${names || '符号'}（${line}定义于 ${via.through}）`;
  }
  return `导入 ${via.through}${via.line ? `:L${via.line}` : ''}`;
}

export function renderCodeImpact(res: CodeImpactResult): string {
  const lines: string[] = [];
  const targetLabel =
    res.targetKind === 'file'
      ? `文件 ${res.targetFile || '(未知)'}`
      : `符号 ${res.symbol}${res.definitions.length ? `（定义：${res.definitions.map((d) => `${d.file}:${d.line}`).join('、')}）` : ''}`;
  lines.push(`代码影响面：${targetLabel}`);
  lines.push(
    `深度 depth=${res.depth}（上限 ${IMPACT_MAX_DEPTH}）· 依赖方 ${res.affected.length} 个 · 测试建议 ${res.testSuggestions.length} 个${res.testsTruncated ? `（共 ${res.testSuggestionTotal} 个，已截断）` : ''} · 图中文件 ${res.graphFiles} 个 · 耗时 ${res.tookMs}ms`,
  );
  if (res.notes.length) {
    for (const n of res.notes) lines.push(`说明：${n}`);
  }
  if (res.targetKind === 'symbol' && res.definitions.length) {
    lines.push('### 定义位置');
    for (const d of res.definitions) {
      lines.push(`- ${d.file}:${d.line} ${d.kind}${d.exported ? '·导出' : ''} ${d.name}${d.signature ? ` — ${d.signature.slice(0, 160)}` : ''}`);
    }
  }
  lines.push('### 受影响文件');
  if (res.affected.length === 0) {
    if (res.depth === 0) {
      lines.push('未发现依赖方/测试：depth=0 仅定位目标，不展开依赖方；请增大 depth（最多 5）后重试。');
    } else if (res.targetKind === 'symbol') {
      lines.push(`未发现依赖方/测试：没有已索引文件导入定义文件或引用符号 ${res.symbol}。`);
    } else {
      lines.push(`未发现依赖方/测试：没有已索引文件导入 ${res.targetFile}。`);
    }
  } else {
    const groups = new Map<number, ImpactFileItem[]>();
    for (const item of res.affected) {
      let list = groups.get(item.distance);
      if (!list) groups.set(item.distance, (list = []));
      list.push(item);
    }
    for (const distance of [...groups.keys()].sort((a, b) => a - b)) {
      const items = groups.get(distance)!;
      lines.push(`### 距离 ${distance}（${distance === 1 ? '直接依赖方' : '传递依赖方'}）· ${items.length} 个`);
      for (const item of items) {
        const markers = `${item.isTest ? '（测试）' : ''}`;
        const viaText = item.via.length ? ` — ${item.via.map(renderVia).join('；')}` : '';
        lines.push(`- ${item.file}${markers}${viaText}`);
      }
    }
    if (res.truncatedDepth) {
      lines.push(`…已达 depth=${res.depth} 上限，仍有 ${res.deeperFiles} 个更远依赖方未展开（可提高 depth，最多 ${IMPACT_MAX_DEPTH}）。`);
    }
  }
  lines.push('### 测试建议');
  if (res.testSuggestions.length === 0) {
    if (!res.includeTests) {
      lines.push('未生成测试建议（includeTests=false，测试文件已排除）；未发现相关测试。');
    } else if (res.affected.length === 0) {
      lines.push('未发现相关测试：影响闭包内没有测试文件，也未找到与目标/直接依赖者 basename 相关的测试文件。');
    } else {
      lines.push('未发现相关测试：影响闭包内没有测试文件，也未找到与目标/直接依赖者 basename 相关的测试文件。');
    }
  } else {
    for (const s of res.testSuggestions) {
      const dist = s.distance === null ? '命名关联' : `距离 ${s.distance}`;
      lines.push(`- ${s.file}（${dist}）— ${s.reasons.join('；')}`);
    }
    if (res.testsTruncated) {
      lines.push(`…测试建议已截断为前 ${res.testSuggestions.length} 个（共 ${res.testSuggestionTotal} 个）。`);
    }
  }
  lines.push('以上为基于静态 import/引用图的影响面估计，不替代实际运行测试；词法引用不等同运行时调用关系。');
  return lines.join('\n');
}

// ───────────────────────────── 3. 无索引注入时的按需构图兜底 ─────────────────────────────

export interface FreshWorkspaceGraph {
  graph: CompiledGraph;
  root: string;
  files: number;
  skipped: number;
  truncated: boolean;
  notes: string[];
}

/**
 * 未注入持久化代码索引时的兜底：按工作区源码即时解析并 compileGraph。
 * 与 CodeIndexService 共用解析器/图编译器（相同字段与 isTestPath），但有严格的文件数/字节上限。
 */
export function buildWorkspaceGraphFresh(
  cwd: string,
  limits: { maxFiles?: number; maxBytes?: number } = {},
): FreshWorkspaceGraph {
  const { realRoot } = resolveWorkspacePath(cwd, '.');
  const maxFiles = limits.maxFiles ?? STANDALONE_GRAPH_MAX_FILES;
  const maxBytes = limits.maxBytes ?? STANDALONE_GRAPH_MAX_BYTES;
  const files = new Map<string, FileIndexData>();
  let skipped = 0;
  let truncated = false;
  let bytes = 0;

  const visit = (current: string): void => {
    if (truncated) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      skipped++;
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (truncated) return;
      if (entry.isSymbolicLink()) {
        skipped++;
        continue;
      }
      const abs = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (entry.name.startsWith('.') || SKIPPED_DIRS.has(entry.name)) continue;
        if (!isInside(realRoot, abs)) {
          skipped++;
          continue;
        }
        visit(abs);
        continue;
      }
      if (!entry.isFile()) continue;
      if (entry.name.startsWith('.') || !isIndexableFile(entry.name)) continue;
      let st: fs.Stats;
      try {
        st = fs.statSync(abs);
      } catch {
        skipped++;
        continue;
      }
      if (st.size > STANDALONE_GRAPH_MAX_FILE_BYTES) {
        skipped++;
        continue;
      }
      if (files.size >= maxFiles || bytes + st.size > maxBytes) {
        truncated = true;
        return;
      }
      let real: string;
      try {
        real = fs.realpathSync.native(abs);
      } catch {
        skipped++;
        continue;
      }
      if (!isInside(realRoot, real)) {
        skipped++;
        continue;
      }
      const rel = toPosix(path.relative(realRoot, real));
      if (!rel || relHasNodeModules(rel)) continue;
      let source: string;
      try {
        source = fs.readFileSync(real, 'utf8');
      } catch {
        skipped++;
        continue;
      }
      const lang = languageOf(rel) || 'text';
      try {
        files.set(rel, parseSourceFile(rel, lang, source, st.size, st.mtimeMs));
      } catch {
        skipped++;
      }
      bytes += st.size;
    }
  };
  visit(realRoot);

  const graph = compileGraph(realRoot, files);
  const notes: string[] = [
    '未注入持久化代码索引：本次影响面按工作区源码即时构图（与代码索引共用解析器/图编译器，受文件数与体积上限约束）。',
  ];
  if (truncated) {
    notes.push(
      `即时构图达到上限（最多 ${maxFiles} 个可索引文件、${Math.round(maxBytes / (1024 * 1024))} MB），仅包含前 ${files.size} 个文件；可用 code_search 触发/确认代码索引后重试。`,
    );
  }
  if (skipped > 0) notes.push(`已跳过 ${skipped} 个文件（超大、符号链接、读取失败或工作区外）。`);
  return { graph, root: realRoot, files: files.size, skipped, truncated, notes };
}
