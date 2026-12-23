/**
 * 代码图谱编译：解析本地导入、跨文件调用、PageRank 核心度排序，以及预算内仓库地图渲染。
 * 所有分析都是静态、离线、只读的；不运行项目代码，不做类型检查，不把词法级命中冒充类型精确结果。
 */
import * as fs from 'fs';
import * as path from 'path';
import * as ts from 'typescript';
import {
  CodeImport,
  CodeSymbol,
  FileIndexData,
  ImportBinding,
  estimateTokens,
} from './codeIndexParser';

export interface ResolvedImport {
  from: string;
  to: string;
  source: string;
  line: number;
  names: ImportBinding[];
  reexport?: boolean;
}

export interface ImporterRef {
  from: string;
  line: number;
  source: string;
  names: ImportBinding[];
  reexport?: boolean;
}

export interface CallEdge {
  from: string;
  to: string;
  name: string;
  line: number;
  targetId: string;
  confidence: 'high' | 'medium';
}

export interface GraphEdge {
  from: string;
  to: string;
  kind: 'import' | 'call';
  weight: number;
}

export interface CompiledGraph {
  files: Map<string, FileIndexData>;
  byName: Map<string, CodeSymbol[]>;
  byLowerName: Map<string, CodeSymbol[]>;
  localImports: Map<string, ResolvedImport[]>;
  importers: Map<string, ImporterRef[]>;
  importOut: Map<string, Set<string>>;
  importIn: Map<string, Set<string>>;
  callOut: Map<string, Set<string>>;
  callEdges: CallEdge[];
  edges: GraphEdge[];
  /** 0–100 的归一化核心度，用于图谱节点大小；测试文件会降权。 */
  scores: Map<string, number>;
  /** 用于排序的原始加权 PageRank（含测试惩罚）。 */
  ranking: Map<string, number>;
  references: number;
  externalByFile: Map<string, string[]>;
}

interface AliasRule {
  pattern: string;
  prefix: string;
  suffix: string;
  targets: string[];
}

interface PathConfig {
  baseAbs: string;
  aliases: AliasRule[];
}

const JS_EXTS = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts'];
const PY_EXTS = ['.py', '.pyi'];
const C_EXTS = ['.h', '.hpp', '.hh', '.hxx', '.c', '.cc', '.cpp', '.cxx'];

function loadPathConfig(root: string): PathConfig {
  const candidates = ['tsconfig.json', 'tsconfig.app.json', 'jsconfig.json', 'web/tsconfig.json'];
  for (const rel of candidates) {
    const abs = path.join(root, rel);
    if (!fs.existsSync(abs)) continue;
    try {
      const parsed = ts.readConfigFile(abs, ts.sys.readFile);
      const opts = parsed.config?.compilerOptions || {};
      const baseAbs = path.resolve(path.dirname(abs), opts.baseUrl || '.');
      const aliases: AliasRule[] = [];
      if (opts.paths && typeof opts.paths === 'object') {
        for (const [pattern, targetList] of Object.entries(opts.paths)) {
          if (!Array.isArray(targetList) || !targetList.length) continue;
          const star = pattern.indexOf('*');
          aliases.push({
            pattern,
            prefix: star >= 0 ? pattern.slice(0, star) : pattern,
            suffix: star >= 0 ? pattern.slice(star + 1) : '',
            targets: targetList.filter((t: any) => typeof t === 'string') as string[],
          });
        }
      }
      if (aliases.length || opts.baseUrl) return { baseAbs, aliases };
    } catch {
      // 损坏的 tsconfig 不阻塞索引；继续尝试下一个配置。
    }
  }
  return { baseAbs: root, aliases: [] };
}

function normalizeRel(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+/g, '/');
}

function tryCandidates(baseNoExt: string, exts: string[], fileSet: Set<string>): string | null {
  const clean = normalizeRel(baseNoExt).replace(/\/+$/, '');
  if (!clean) return null;
  const candidates: string[] = [];
  const ext = path.posix.extname(clean).toLowerCase();
  if (ext && (fileSet.has(clean) || ext === '.json')) candidates.push(clean);
  for (const e of exts) candidates.push(clean + e);
  if (ext) {
    const stem = clean.slice(0, -ext.length);
    for (const e of exts) candidates.push(stem + e); // `foo.js` 实际对应 foo.ts 等
  }
  for (const e of exts) candidates.push(`${clean}/index${e}`);
  candidates.push(`${clean}/__init__.py`, `${clean}/mod.rs`);
  for (const c of candidates) {
    if (fileSet.has(c)) return c;
  }
  return null;
}

function extensionsFor(language: string, targetLangHint?: string): string[] {
  const lang = language === 'vue' || language === 'svelte' ? 'typescript' : language;
  if (['typescript', 'ts', 'tsx', 'javascript', 'js', 'jsx'].includes(lang)) return JS_EXTS;
  if (lang === 'python') return PY_EXTS;
  if (lang === 'ruby') return ['.rb'];
  if (lang === 'php') return ['.php'];
  if (lang === 'c' || lang === 'cpp') return C_EXTS;
  if (lang === 'go') return ['.go'];
  if (lang === 'rust') return ['.rs'];
  if (lang === 'java') return ['.java'];
  if (lang === 'kotlin') return ['.kt', '.kts'];
  if (lang === 'csharp') return ['.cs'];
  if (lang === 'swift') return ['.swift'];
  return targetLangHint === 'python' ? PY_EXTS : JS_EXTS;
}

function resolveOne(
  root: string, from: string, source: string, language: string, fileSet: Set<string>, cfg: PathConfig,
): string | null {
  const exts = extensionsFor(language);
  const fromDir = path.posix.dirname(from);
  const tryBase = (base: string): string | null => {
    const hit = tryCandidates(base, exts, fileSet);
    if (hit) return hit;
    // 解析到另一种语言的文件（如 .js 导入 .ts 以外的 .vue 组件）
    if (['typescript', 'tsx', 'javascript', 'jsx', 'vue', 'svelte'].includes(language)) {
      return tryCandidates(base, ['.vue', '.svelte'], fileSet);
    }
    return null;
  };
  if (source.startsWith('./') || source.startsWith('../')) {
    return tryBase(path.posix.normalize(path.posix.join(fromDir, source)));
  }
  if (source.startsWith('/')) {
    const rel = normalizeRel(source).replace(/^\/+/, '');
    return tryBase(rel);
  }
  // tsconfig / jsconfig paths 与 baseUrl
  if (['typescript', 'tsx', 'javascript', 'jsx'].includes(language) && cfg.aliases.length) {
    for (const rule of cfg.aliases) {
      if (rule.pattern.includes('*')) {
        if (!source.startsWith(rule.prefix) || !source.endsWith(rule.suffix)) continue;
        const star = source.slice(rule.prefix.length, source.length - rule.suffix.length);
        for (const target of rule.targets) {
          const replaced = target.replace('*', star);
          const rel = normalizeRel(path.relative(root, path.resolve(cfg.baseAbs, replaced)));
          if (rel.startsWith('..')) continue;
          const hit = tryBase(rel);
          if (hit) return hit;
        }
      } else if (source === rule.pattern) {
        for (const target of rule.targets) {
          const rel = normalizeRel(path.relative(root, path.resolve(cfg.baseAbs, target)));
          if (rel.startsWith('..')) continue;
          const hit = tryBase(rel);
          if (hit) return hit;
        }
      }
    }
  }
  if (['typescript', 'tsx', 'javascript', 'jsx', 'vue', 'svelte'].includes(language)) {
    // 常见别名 `@/x` → `src/x` 的兜底（未配置 tsconfig 也能工作）。
    if (source.startsWith('@/') || source.startsWith('~/')) {
      for (const base of [`src/${source.slice(2)}`, source.slice(2)]) {
        const hit = tryBase(base);
        if (hit) return hit;
      }
      return null;
    }
    if (cfg.baseAbs && cfg.baseAbs !== root) {
      const rel = normalizeRel(path.relative(root, path.resolve(cfg.baseAbs, source)));
      if (!rel.startsWith('..')) {
        const hit = tryBase(rel);
        if (hit) return hit;
      }
    }
  }
  if (language === 'python' || language === 'ruby' || language === 'php') {
    // Python 绝对导入 / Ruby require / PHP include 路径；TS 只允许 baseUrl 命中。
    if (!source.includes(':')) {
      const direct = tryBase(source);
      if (direct) return direct;
      if (language === 'python' && source.startsWith('.')) return null;
    }
  }
  if (cfg.baseAbs === root) {
    // TypeScript baseUrl 未显式配置时根目录也算基准；只尝试明确含路径的裸导入。
    if (['typescript', 'tsx', 'javascript', 'jsx'].includes(language) && source.includes('/') && !source.startsWith('@')) {
      const hit = tryBase(source);
      if (hit) return hit;
    }
  }
  return null;
}

function packageOf(source: string, language: string): string | null {
  if (!source) return null;
  if (source.startsWith('.') || source.startsWith('/')) return null;
  if (['typescript', 'tsx', 'javascript', 'jsx', 'vue', 'svelte'].includes(language)) {
    if (source.startsWith('@/') || source.startsWith('~/') || source.startsWith('node:')) return null;
    if (source.startsWith('@')) {
      const parts = source.split('/');
      return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : source;
    }
    return source.split('/')[0];
  }
  if (language === 'python') return source.split('/')[0] || null;
  if (language === 'go') {
    if (!source.includes('/')) return source;
    const parts = source.split('/');
    return parts.length >= 3 ? parts.slice(0, 3).join('/') : source;
  }
  if (language === 'ruby' || language === 'php') return source.split('/')[0] || null;
  return null;
}

interface InternalGraph extends CompiledGraph {
  _byFileSymbols: Map<string, Map<string, CodeSymbol[]>>;
}

function buildIndexes(files: Map<string, FileIndexData>): InternalGraph {
  const byName = new Map<string, CodeSymbol[]>();
  const byLowerName = new Map<string, CodeSymbol[]>();
  const byFileSymbols = new Map<string, Map<string, CodeSymbol[]>>();
  const localImports = new Map<string, ResolvedImport[]>();
  const importers = new Map<string, ImporterRef[]>();
  const importOut = new Map<string, Set<string>>();
  const importIn = new Map<string, Set<string>>();
  const callOut = new Map<string, Set<string>>();
  const externalByFile = new Map<string, string[]>();
  const fileSet = new Set(files.keys());
  const pathConfigs = new Map<string, PathConfig>();
  const getCfg = (root: string): PathConfig => {
    let c = pathConfigs.get(root);
    if (!c) pathConfigs.set(root, (c = loadPathConfig(root)));
    return c;
  };
  return {
    files, byName, byLowerName, localImports, importers, importOut, importIn, callOut,
    callEdges: [], edges: [], scores: new Map(), ranking: new Map(), references: 0, externalByFile,
    _byFileSymbols: byFileSymbols,
  };
}

export function compileGraph(root: string, files: Map<string, FileIndexData>): CompiledGraph {
  const g = buildIndexes(files);
  const cfg = loadPathConfig(root);
  const fileSet = new Set(files.keys());
  const externals = g.externalByFile as Map<string, string[]>;

  // 1. 符号索引
  for (const [file, data] of files) {
    const local = new Map<string, CodeSymbol[]>();
    for (const sym of data.symbols) {
      let arr = g.byName.get(sym.name);
      if (!arr) g.byName.set(sym.name, (arr = []));
      arr.push(sym);
      const lower = sym.name.toLowerCase();
      let lowArr = g.byLowerName.get(lower);
      if (!lowArr) g.byLowerName.set(lower, (lowArr = []));
      lowArr.push(sym);
      let l = local.get(sym.name);
      if (!l) local.set(sym.name, (l = []));
      l.push(sym);
    }
    (g as InternalGraph)._byFileSymbols.set(file, local);
    const ext = new Set<string>(data.external);
    externals.set(file, [...ext]);
  }

  // 2. 解析导入
  for (const [file, data] of files) {
    const outs = new Set<string>();
    const list: ResolvedImport[] = [];
    for (const imp of data.imports) {
      const to = resolveOne(root, file, imp.source, data.language, fileSet, cfg);
      if (to) {
        outs.add(to);
        list.push({ from: file, to, source: imp.source, line: imp.line, names: imp.names, reexport: imp.reexport });
        let importerList = g.importers.get(to);
        if (!importerList) g.importers.set(to, (importerList = []));
        importerList.push({ from: file, line: imp.line, source: imp.source, names: imp.names, reexport: imp.reexport });
        let inSet = g.importIn.get(to);
        if (!inSet) g.importIn.set(to, (inSet = new Set()));
        inSet.add(file);
      } else {
        const pkg = packageOf(imp.source, data.language);
        if (pkg) {
          const arr = externals.get(file)!;
          if (!arr.includes(pkg)) arr.push(pkg);
        }
      }
    }
    g.localImports.set(file, list);
    g.importOut.set(file, outs);
  }

  // 3. 导出符号解析（支持 barrel 再导出链，最多 4 层）
  const resolveExported = (file: string, name: string, depth = 0): CodeSymbol[] => {
    if (depth > 4) return [];
    const local = (g as InternalGraph)._byFileSymbols.get(file);
    if (!local) return [];
    if (name === 'default') {
      const direct = (local.get('default') || []).filter((s) => s.exported);
      if (direct.length) return direct;
      const defs = [...local.values()].flat().filter((s) => s.exported && s.isDefault);
      if (defs.length) return defs;
      // export default function/class 已带名字时，默认导出导入应解析到它。
      const candidate = [...local.values()].flat().filter((s) => s.exported && (s.kind === 'class' || s.kind === 'function'));
      return candidate.slice(0, 2);
    }
    const direct = local.get(name);
    if (direct && direct.length) {
      const exported = direct.filter((s) => s.exported);
      if (exported.length) return exported;
    }
    for (const imp of g.localImports.get(file) || []) {
      if (!imp.reexport) continue;
      if (!imp.names.length) {
        const hit = resolveExported(imp.to, name, depth + 1);
        if (hit.length) return hit;
      } else {
        for (const b of imp.names) {
          if (b.kind === 'namespace') {
            const hit = resolveExported(imp.to, name, depth + 1);
            if (hit.length) return hit;
          } else if (b.local === name || b.imported === name) {
            const hit = resolveExported(imp.to, b.imported === '*' ? name : b.imported, depth + 1);
            if (hit.length) return hit;
          }
        }
      }
    }
    if (direct && direct.length) return direct;
    return [];
  };

  // 4. 跨文件调用解析
  const edgeSeen = new Set<string>();
  const callPairs = new Map<string, number>();
  const addCallEdge = (edge: CallEdge): void => {
    const key = `${edge.from}\u0000${edge.to}\u0000${edge.name}\u0000${edge.line}\u0000${edge.targetId}`;
    if (edgeSeen.has(key)) return;
    edgeSeen.add(key);
    g.callEdges.push(edge);
    let s = g.callOut.get(edge.from);
    if (!s) g.callOut.set(edge.from, (s = new Set()));
    s.add(edge.to);
    const pairKey = `${edge.from}\u0000${edge.to}`;
    callPairs.set(pairKey, (callPairs.get(pairKey) || 0) + 1);
  };

  for (const [file, data] of files) {
    const local = (g as InternalGraph)._byFileSymbols.get(file)!;
    const imports = g.localImports.get(file) || [];
    for (const [name, lines] of Object.entries(data.calls)) {
      if (!lines.length) continue;
      // 文件内定义
      const localTargets = local.get(name);
      if (localTargets && localTargets.length) {
        for (const line of lines) {
          for (const t of localTargets.slice(0, 3)) {
            addCallEdge({ from: file, to: file, name, line, targetId: t.id, confidence: 'high' });
          }
        }
        continue;
      }
      // 导入绑定解析出的目标
      const resolved: { sym: CodeSymbol; confidence: 'high' | 'medium' }[] = [];
      let unresolvedNamespace = false;
      for (const imp of imports) {
        if (imp.reexport) continue;
        for (const b of imp.names) {
          if (b.kind === 'named' && b.local === name) {
            for (const sym of resolveExported(imp.to, b.imported)) resolved.push({ sym, confidence: 'high' });
          } else if (b.kind === 'default' && b.local === name) {
            for (const sym of resolveExported(imp.to, 'default')) resolved.push({ sym, confidence: 'high' });
          } else if (b.kind === 'namespace') {
            unresolvedNamespace = true;
          }
        }
      }
      // `ns.foo()` / `from mod import *` 的调用：在命名空间导入的上游文件里找同名导出（中等置信）
      if (unresolvedNamespace) {
        for (const imp of imports) {
          if (imp.reexport) continue;
          if (imp.names.some((b) => b.kind === 'namespace')) {
            for (const sym of resolveExported(imp.to, name)) resolved.push({ sym, confidence: 'medium' });
          }
        }
      }
      if (resolved.length) {
        const seen = new Set<string>();
        for (const { sym, confidence } of resolved) {
          if (seen.has(sym.id)) continue;
          seen.add(sym.id);
          for (const line of lines) addCallEdge({ from: file, to: sym.file, name, line, targetId: sym.id, confidence });
        }
        continue;
      }
      // 全库同名导出：只有唯一候选才建立中等置信调用边，避免把常见方法名连成全连接。
      const global = g.byName.get(name) || [];
      const exportedCandidates = global.filter((s) => s.exported && s.file !== file);
      const uniqueFiles = [...new Set(exportedCandidates.map((s) => s.file))];
      if (uniqueFiles.length === 1 && exportedCandidates.length >= 1) {
        const sym = exportedCandidates[0];
        for (const line of lines) {
          addCallEdge({ from: file, to: sym.file, name, line, targetId: sym.id, confidence: 'medium' });
        }
      }
    }
  }

  // 5. 聚合边（导入 + 调用）
  const importPairs = new Map<string, { from: string; to: string; weight: number }>();
  for (const [from, list] of g.localImports) {
    for (const imp of list) {
      const key = `${from}\u0000${imp.to}`;
      const cur = importPairs.get(key);
      if (cur) cur.weight += 1;
      else importPairs.set(key, { from, to: imp.to, weight: 1 });
    }
  }
  for (const [, pair] of importPairs) {
    g.edges.push({ from: pair.from, to: pair.to, kind: 'import', weight: pair.weight });
  }
  for (const [key, count] of callPairs) {
    const [from, to] = key.split('\u0000');
    if (from === to) continue;
    const existing = importPairs.get(key);
    if (existing) {
      existing.weight += Math.min(2, count * 0.15);
      continue;
    }
    g.edges.push({ from, to, kind: 'call', weight: Math.max(0.3, Math.min(3, count * 0.3)) });
  }
  // 同步更新 import 边权重（上面只对已有对象做了加权）
  for (const e of g.edges) {
    if (e.kind === 'import') {
      const pair = importPairs.get(`${e.from}\u0000${e.to}`);
      if (pair) e.weight = pair.weight;
    }
  }

  // 6. 已知符号的引用候选统计（供状态页展示规模）
  let refs = 0;
  for (const data of files.values()) {
    for (const [name, lines] of Object.entries(data.refs)) {
      if (g.byName.has(name)) refs += lines.length;
    }
  }
  g.references = refs;

  // 7. PageRank：导入权重 1，跨文件调用额外权重 0.1；入口文件获得传送偏置，测试文件降权排序。
  const N = files.size;
  if (N > 0) {
    const outW = new Map<string, Map<string, number>>();
    const addW = (from: string, to: string, w: number) => {
      if (!files.has(from) || !files.has(to) || from === to) return;
      let m = outW.get(from);
      if (!m) outW.set(from, (m = new Map()));
      m.set(to, (m.get(to) || 0) + w);
    };
    for (const imp of g.localImports.values()) {
      for (const it of imp) addW(it.from, it.to, 1);
    }
    for (const ce of g.callEdges) addW(ce.from, ce.to, 0.1);

    const entryRe = /(^|\/)(index|main|app|server|cli|bootstrap|entry|manage|program|startup|routes?)(\.\w+)?$|(^|\/)(main|app|index)\.(tsx|jsx|vue|svelte)$/i;
    const entries = [...files.keys()].filter((f) => entryRe.test(f) && !isTestPath(f));
    const teleport = new Map<string, number>();
    if (entries.length) {
      for (const f of entries) teleport.set(f, 1 / entries.length);
    } else {
      for (const f of files.keys()) teleport.set(f, 1 / N);
    }
    const outSum = new Map<string, number>();
    for (const [f, m] of outW) {
      let sum = 0;
      for (const w of m.values()) sum += w;
      outSum.set(f, sum);
    }
    const inW = new Map<string, { from: string; w: number }[]>();
    for (const [f, m] of outW) {
      const sum = outSum.get(f) || 1;
      for (const [to, w] of m) {
        let arr = inW.get(to);
        if (!arr) inW.set(to, (arr = []));
        arr.push({ from: f, w: w / sum });
      }
    }
    let pr = new Map<string, number>();
    for (const f of files.keys()) pr.set(f, (teleport.get(f) || 0) * 0.5 + (1 / N) * 0.5);
    // 若入口偏置过度集中，混合均匀分布可保持稳定；0.85 阻尼。
    for (let iter = 0; iter < 24; iter++) {
      const next = new Map<string, number>();
      let base = 0;
      for (const f of files.keys()) {
        let incoming = 0;
        for (const inc of inW.get(f) || []) incoming += (pr.get(inc.from) || 0) * inc.w;
        const t = teleport.get(f) ?? 0;
        const v = 0.15 * t + 0.85 * incoming + 0.15 * (1 / N) * 0;
        next.set(f, v);
        base += v;
      }
      // 数值归一，避免悬挂节点导致总质量漂移。
      if (base > 0) for (const [f, v] of next) next.set(f, v / base);
      let diff = 0;
      for (const [f, v] of next) diff += Math.abs(v - (pr.get(f) || 0));
      pr = next;
      if (diff < 1e-7) break;
    }
    const ranked = [...files.keys()].map((f) => {
      const testPenalty = isTestPath(f) ? 0.45 : 1;
      return { f, raw: (pr.get(f) || 0) * testPenalty };
    });
    const max = Math.max(...ranked.map((r) => r.raw), 1e-12);
    for (const r of ranked) {
      g.ranking.set(r.f, r.raw);
      g.scores.set(r.f, Math.round((r.raw / max) * 1000) / 10);
    }
  }
  return g;
}

export function isTestPath(file: string): boolean {
  return /(^|\/)(__tests__|tests?|spec|testdata|fixtures|mocks?)\//i.test(file) ||
    /\.(test|spec)\.[^/]+$/i.test(file) || /(^|\/)test_[^/]+\.py$/i.test(file) ||
    /_test\.(go|rb)$/i.test(file);
}

const KIND_PRIORITY: Record<string, number> = {
  class: 100, interface: 92, struct: 88, trait: 86, enum: 82, function: 80, method: 72,
  namespace: 60, module: 55, type: 52, constant: 45, variable: 40, property: 30, other: 20,
};

export function topSymbols(file: FileIndexData, limit = 8): CodeSymbol[] {
  const arr = [...file.symbols];
  arr.sort((a, b) => {
    const ea = a.exported ? 1 : 0;
    const eb = b.exported ? 1 : 0;
    if (ea !== eb) return eb - ea;
    const pa = KIND_PRIORITY[a.kind] || 0;
    const pb = KIND_PRIORITY[b.kind] || 0;
    if (pa !== pb) return pb - pa;
    return a.line - b.line;
  });
  const picked = arr.slice(0, limit);
  picked.sort((a, b) => a.line - b.line);
  return picked;
}

/**
 * 在 token 预算内渲染仓库地图。预算用 estimateTokens 保守估算；超预算的行不会追加。
 * 返回空字符串表示索引为空或预算不足以容纳标题。
 */
export function renderRepoMap(graph: CompiledGraph, maxTokens: number, generatedAt?: string | null): string {
  if (!graph.files.size) return '';
  const budget = Math.max(160, Math.floor(maxTokens));
  const lines: string[] = [];
  const header = [
    '## 代码图谱（仓库地图 · 本地增量索引自动生成）',
    `索引规模：${graph.files.size} 个源码文件 · ${graph.byName.size ? [...graph.byName.values()].reduce((n, a) => n + a.length, 0) : 0} 个符号 · ${graph.edges.length} 条关系${generatedAt ? ` · 更新于 ${generatedAt}` : ''}。`,
    '使用方式：先按下方地图定位文件/符号，再用 code_search 搜索、code_references 查引用与影响面、code_context 取符号上下文；避免整库 grep 和整文件读取。地图只列核心符号，其余声明在索引中可按需查询。',
  ];
  if (estimateTokens(header.join('\n')) > budget) {
    // 极紧预算：只保留最短提示，确保不超过上限。
    const tiny = '## 代码图谱\n仓库已建立代码索引；用 code_search / code_references / code_context 定位代码，避免整库读取。';
    return estimateTokens(tiny) <= budget ? tiny : '';
  }
  let used = estimateTokens(header.join('\n') + '\n');
  const fits = (line: string): boolean => {
    const add = estimateTokens(line + '\n');
    if (used + add > budget) return false;
    lines.push(line);
    used += add;
    return true;
  };
  const ranked = [...graph.files.keys()].sort((a, b) => (graph.ranking.get(b) || 0) - (graph.ranking.get(a) || 0));
  let listed = 0;
  let omitted = 0;
  for (const file of ranked) {
    const data = graph.files.get(file);
    if (!data || data.parseError) continue;
    const inCount = graph.importIn.get(file)?.size || 0;
    const outCount = graph.importOut.get(file)?.size || 0;
    const head = `- ${file} · L${data.lines} · 入${inCount}/出${outCount}`;
    if (!fits(head)) {
      omitted++;
      // 首行都放不下时继续尝试更短的文件路径也可能失败，直接停止。
      break;
    }
    listed++;
    const picked = topSymbols(data, 7).filter((s) => s.kind !== 'variable' || s.exported);
    for (const sym of picked) {
      const exp = sym.exported ? '导出 ' : '';
      const parent = sym.parent ? `${sym.parent}.` : '';
      const name = sym.name.startsWith(parent) || !parent ? sym.name : `${parent}${sym.name}`;
      let sig = sym.signature || name;
      // 简单签名中若未出现名字则补在行首，便于模型准确引用符号名。
      if (!sig.includes(sym.name)) sig = `${sym.name} ${sig}`;
      sig = sig.replace(/\s+/g, ' ').slice(0, 110);
      const line = `  L${sym.line} ${exp}${sym.kind} ${sig}`;
      if (!fits(line)) break;
    }
  }
  if (omitted > 0) {
    fits(`…其余 ${omitted + Math.max(0, ranked.length - listed - omitted)} 个文件未展开，请用 code_search 定位。`);
  } else if (listed < ranked.length) {
    fits(`…其余 ${ranked.length - listed} 个文件因预算未展开，请用 code_search 定位。`);
  }
  if (listed === 0) return '';
  return [...header, ...lines].join('\n');
}

export function isResolvedLocalImport(imp: ResolvedImport | CodeImport): imp is ResolvedImport {
  return typeof (imp as ResolvedImport).to === 'string';
}
