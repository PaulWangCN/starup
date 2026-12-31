/**
 * 代码索引解析器：把源码变成可查询的符号、导入与词法引用。
 *
 * 设计取舍：
 * - JS / TS / TSX / JSX / Vue / Svelte 使用 TypeScript 编译器 API 做语法级抽取（不依赖类型检查，快且零额外依赖）；
 * - 其余语言使用轻量的逐行语法启发式，覆盖函数/类/方法/导入/调用点，明确标注为词法级索引，不声称类型精确；
 * - 不启动语言服务器、不执行项目脚本、不访问网络。
 */
import * as path from 'path';
import type * as ts from 'typescript';

/**
 * TypeScript 编译器 API 只在真正解析/分析 TS/JS 源码时按需加载。
 * `typescript` 顶层 require 约 190ms（模块加载实测），冷启动时绝大多数请求用不到编译器；
 * 类型仍由 `import type * as ts` 静态校验，运行期 require 走 Node 模块缓存，重复调用只是一次缓存查表。
 */
function loadTypescript(): typeof import('typescript') {
  return require('typescript') as typeof import('typescript');
}

export type CodeSymbolKind =
  | 'function'
  | 'class'
  | 'interface'
  | 'type'
  | 'method'
  | 'variable'
  | 'constant'
  | 'property'
  | 'enum'
  | 'struct'
  | 'trait'
  | 'module'
  | 'namespace'
  | 'other';

export interface CodeSymbol {
  id: string;
  name: string;
  kind: CodeSymbolKind;
  file: string;
  line: number;
  endLine: number;
  exported: boolean;
  signature: string;
  parent?: string;
  isDefault?: boolean;
}

export interface ImportBinding {
  imported: string;
  local: string;
  kind: 'named' | 'default' | 'namespace' | 'reexport';
}

export interface CodeImport {
  source: string;
  names: ImportBinding[];
  reexport?: boolean;
  line: number;
}

export interface FileIndexData {
  path: string;
  language: string;
  bytes: number;
  lines: number;
  mtime: number;
  summary: string;
  symbols: CodeSymbol[];
  imports: CodeImport[];
  external: string[];
  refs: Record<string, number[]>;
  calls: Record<string, number[]>;
  parseError?: string;
}

export const LANGUAGE_BY_EXT: Record<string, string> = {
  '.ts': 'typescript', '.mts': 'typescript', '.cts': 'typescript', '.tsx': 'tsx',
  '.js': 'javascript', '.mjs': 'javascript', '.cjs': 'javascript', '.jsx': 'jsx',
  '.py': 'python', '.go': 'go', '.java': 'java', '.kt': 'kotlin', '.kts': 'kotlin',
  '.rs': 'rust', '.c': 'c', '.h': 'c', '.cc': 'cpp', '.cpp': 'cpp', '.cxx': 'cpp',
  '.hpp': 'cpp', '.hh': 'cpp', '.hxx': 'cpp', '.cs': 'csharp', '.rb': 'ruby',
  '.php': 'php', '.swift': 'swift', '.scala': 'scala', '.vue': 'vue', '.svelte': 'svelte',
};

export const SUPPORTED_EXTENSIONS = Object.keys(LANGUAGE_BY_EXT);

/** 目录跳过清单：依赖、构建产物、缓存、虚拟环境与版本库元数据。 */
export const SKIPPED_DIRS = new Set([
  'node_modules', '.git', '.hg', '.svn', 'dist', 'build', 'out', 'target', 'coverage',
  '.next', '.nuxt', '.output', '.cache', '.parcel-cache', '.turbo', '.svelte-kit',
  '.venv', 'venv', 'env', '__pycache__', '.tox', '.mypy_cache', '.pytest_cache',
  '.ruff_cache', 'vendor', 'bower_components', 'jspm_packages', '.starup', '.idea',
  '.vscode', '.vs', 'playwright-report', 'test-results', 'storybook-static', 'tmp', 'temp',
  'logs', 'Pods', 'DerivedData', '.gradle', '.mvn', 'bin', 'obj', 'packages.lock.json',
]);

export function languageOf(file: string): string | null {
  return LANGUAGE_BY_EXT[path.extname(file).toLowerCase()] || null;
}

export function isIndexableFile(name: string): boolean {
  const lower = name.toLowerCase();
  if (lower.endsWith('.min.js') || lower.endsWith('.min.css')) return false;
  if (lower.endsWith('.d.ts.map')) return false;
  return !!LANGUAGE_BY_EXT[path.extname(lower)];
}

export function cleanSignature(raw: string, max = 190): string {
  const text = (raw || '').replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

export function estimateTokens(text: string): number {
  if (!text) return 0;
  // 中文约 1 字 ≈ 0.8 token；ASCII 代码约 4 字符 ≈ 1 token。仅作预算与节省估算，不是计费口径。
  let cjk = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) || 0;
    if ((code >= 0x3000 && code <= 0x9fff) || (code >= 0xf900 && code <= 0xfdff)) cjk++;
  }
  const other = text.length - cjk;
  return Math.ceil(cjk * 0.8 + other / 4);
}

/** 从文本生成倒排词项：完整小写词 + camelCase / 下划线拆分片段 + 中文二元组。 */
export function codeTerms(text: string): string[] {
  const out = new Set<string>();
  if (!text) return [];
  const words = text.match(/[A-Za-z0-9$]+|[\u3400-\u9fff]+/g) || [];
  for (const rawWord of words) {
    if (/^[\u3400-\u9fff]+$/.test(rawWord)) {
      if (rawWord.length <= 64) out.add(rawWord);
      if (rawWord.length >= 2) {
        for (let i = 0; i + 1 < rawWord.length && i < 200; i++) out.add(rawWord.slice(i, i + 2));
      }
      continue;
    }
    const parts = rawWord
      .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
      .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean);
    for (const part of parts) {
      if (part.length >= 2 && part.length <= 80) out.add(part);
    }
    const whole = rawWord.toLowerCase();
    if (whole.length > 1 && whole.length <= 120) out.add(whole);
  }
  return [...out].sort((a, b) => b.length - a.length || (a < b ? -1 : 1)).slice(0, 24);
}

function makeId(file: string, line: number, name: string, used: Map<string, number>): string {
  const base = `${file}:${line}:${name}`;
  const n = used.get(base) || 0;
  used.set(base, n + 1);
  return n === 0 ? base : `${base}#${n + 1}`;
}

function extractSummary(source: string): string {
  let text = source.replace(/^\uFEFF/, '');
  if (text.startsWith('<?php')) text = text.slice(5).replace(/^\s*\n/, '');
  if (text.startsWith('#!')) text = text.replace(/^#![^\n]*\n?/, '');
  const lead = text.match(/^(?:\s*(?:\/\/[^\n]*\n|\/\*[\s\S]*?\*\/|#[^\n]*\n|"""[\s\S]*?"""|'''[\s\S]*?'''|@\w+[^\n]*\n))*\s*/);
  if (!lead || !lead[0].trim()) {
    // 有些 Python 文件先编码声明、文档字符串后置；再尝试找首个文档字符串。
    const doc = text.match(/^\s*(?:#[^\n]*\n|\s*\n)*\s*(?:"""([\s\S]*?)"""|'''([\s\S]*?)''')/);
    if (doc) return cleanSignature((doc[1] || doc[2] || '').replace(/^[*#\s]+/gm, ' '), 160);
    return '';
  }
  const raw = lead[0]
    .replace(/\/\*+|\*+\/|^[\s*#/]+|^\s*#!.*$/gm, ' ')
    .replace(/^["']{3}|["']{3}$/gm, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return cleanSignature(raw, 160);
}

function emptyData(file: string, language: string, source: string, bytes: number, mtime: number): FileIndexData {
  return {
    path: file,
    language,
    bytes,
    lines: source ? source.split(/\r\n|\r|\n/).length : 0,
    mtime,
    summary: extractSummary(source),
    symbols: [],
    imports: [],
    external: [],
    refs: Object.create(null) as Record<string, number[]>,
    calls: Object.create(null) as Record<string, number[]>,
  };
}

function addOcc(map: Record<string, number[]>, name: string, line: number, maxPerName = 400): void {
  if (!name || name.length > 80) return;
  let arr = Object.prototype.hasOwnProperty.call(map, name) ? map[name] : undefined;
  if (!Array.isArray(arr)) {
    arr = map[name] = [];
  }
  if (arr.length >= maxPerName) return;
  if (arr[arr.length - 1] !== line) arr.push(line);
}

function finishOcc(map: Record<string, number[]>): Record<string, number[]> {
  for (const key of Object.keys(map)) {
    const arr = map[key];
    if (arr.length > 1) {
      const uniq = [...new Set(arr)].sort((a, b) => a - b);
      map[key] = uniq;
    }
  }
  return map;
}

// ───────────────────────────── TypeScript / JavaScript ─────────────────────────────

function isExportedNode(node: ts.Node): boolean {
  const ts = loadTypescript();
  const mods = ts.canHaveModifiers(node) ? ts.getModifiers(node) : undefined;
  return !!mods && mods.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
}

function isDefaultNode(node: ts.Node): boolean {
  const ts = loadTypescript();
  const mods = ts.canHaveModifiers(node) ? ts.getModifiers(node) : undefined;
  return !!mods && mods.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword);
}

function hasPrivateModifier(node: ts.Node): boolean {
  const ts = loadTypescript();
  const mods = ts.canHaveModifiers(node) ? ts.getModifiers(node) : undefined;
  return !!mods && mods.some((m) => m.kind === ts.SyntaxKind.PrivateKeyword || m.kind === ts.SyntaxKind.ProtectedKeyword);
}

function propertyNameText(name: ts.PropertyName | ts.BindingName | undefined): string | null {
  const ts = loadTypescript();
  if (!name) return null;
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name) || ts.isPrivateIdentifier(name)) {
    return name.text;
  }
  return null;
}

function variableSignature(decl: ts.VariableDeclaration): string {
  const ts = loadTypescript();
  const raw = decl.getText();
  const lines = raw.split(/\r?\n/);
  let sig = lines[0];
  if (decl.initializer && (ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer))) {
    const arrowAt = raw.indexOf('=>');
    if (arrowAt > 0 && arrowAt < 360) sig = raw.slice(0, arrowAt + 2);
  }
  return cleanSignature(sig.replace(/\s+/g, ' '), 190);
}

function extractVueScript(source: string, isSvelte: boolean): { code: string; isTs: boolean } {
  const out: string[] = source.split('').map((c) => (c === '\n' || c === '\r' ? c : ' '));
  let isTs = false;
  const re = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(source))) {
    const attrs = m[1] || '';
    if (/\blang\s*=\s*["'](?:ts|tsx|typescript)["']/i.test(attrs)) isTs = true;
    const content = m[2] || '';
    const start = m.index + m[0].indexOf('>') + 1;
    for (let k = 0; k < content.length && start + k < out.length; k++) out[start + k] = content[k];
  }
  void isSvelte;
  return { code: out.join(''), isTs };
}

function parseTypescriptLike(file: string, language: string, source: string, bytes: number, mtime: number): FileIndexData {
  const ts = loadTypescript();
  let code = source;
  let scriptKind: ts.ScriptKind = ts.ScriptKind.TS;
  if (language === 'vue' || language === 'svelte') {
    const extracted = extractVueScript(source, language === 'svelte');
    code = extracted.code;
    scriptKind = extracted.isTs ? ts.ScriptKind.TS : ts.ScriptKind.JSX;
  } else if (language === 'tsx') {
    scriptKind = ts.ScriptKind.TSX;
  } else if (language === 'ts' || language === 'typescript') {
    scriptKind = ts.ScriptKind.TS;
  } else if (language === 'jsx') {
    scriptKind = ts.ScriptKind.JSX;
  } else {
    scriptKind = ts.ScriptKind.JS;
  }
  const data = emptyData(file, language, source, bytes, mtime);
  data.lines = source.split(/\r\n|\r|\n/).length;
  let sf: ts.SourceFile;
  try {
    sf = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true, scriptKind);
  } catch (e: any) {
    data.parseError = String(e?.message || e).slice(0, 240);
    return data;
  }
  const used = new Map<string, number>();
  const lineOf = (pos: number): number => {
    const clamped = Math.max(0, Math.min(code.length, pos));
    return sf.getLineAndCharacterOfPosition(clamped).line + 1;
  };
  const addSym = (
    node: ts.Node,
    name: string,
    kind: CodeSymbolKind,
    opts: { parent?: string; exported?: boolean; isDefault?: boolean; signature?: string } = {},
  ): CodeSymbol => {
    const start = node.getStart(sf);
    const line = lineOf(start);
    const endPos = Math.max(start, node.getEnd() - 1);
    const endLine = Math.max(line, lineOf(endPos));
    const sig = opts.signature ?? cleanSignature(node.getText(sf).slice(0, 600));
    const sym: CodeSymbol = {
      id: makeId(file, line, name, used),
      name,
      kind,
      file,
      line,
      endLine,
      exported: opts.exported ?? isExportedNode(node),
      signature: sig,
      parent: opts.parent,
      isDefault: opts.isDefault,
    };
    data.symbols.push(sym);
    return sym;
  };

  const exported = (node: ts.Node, parentExported: boolean): boolean => parentExported && isExportedNode(node);

  const classMembers = (cls: ts.ClassLikeDeclaration, className: string, clsExported: boolean): void => {
    for (const member of cls.members) {
      if (ts.isConstructorDeclaration(member)) continue;
      if (ts.isMethodDeclaration(member)) {
        if (!member.body) continue; // 重载签名不重复建符号
        const name = propertyNameText(member.name);
        if (!name) continue;
        addSym(member, name, 'method', {
          parent: className,
          exported: clsExported && !hasPrivateModifier(member),
          signature: cleanSignature(member.getText(sf).slice(0, 260)),
        });
      } else if (ts.isPropertyDeclaration(member)) {
        const name = propertyNameText(member.name);
        if (!name) continue;
        const isFn = !!member.initializer && (ts.isArrowFunction(member.initializer) || ts.isFunctionExpression(member.initializer));
        if (isFn) {
          addSym(member, name, 'method', {
            parent: className,
            exported: clsExported && !hasPrivateModifier(member),
            signature: cleanSignature(member.getText(sf).slice(0, 260)),
          });
        } else if (!hasPrivateModifier(member)) {
          addSym(member, name, 'property', {
            parent: className,
            exported: clsExported,
            signature: cleanSignature(member.getText(sf).slice(0, 160)),
          });
        }
      } else if ((ts.isGetAccessorDeclaration(member) || ts.isSetAccessorDeclaration(member)) && member.body) {
        const name = propertyNameText(member.name);
        if (!name || ts.isSetAccessorDeclaration(member)) continue;
        addSym(member, name, 'property', {
          parent: className,
          exported: clsExported && !hasPrivateModifier(member),
          signature: cleanSignature(member.getText(sf).slice(0, 160)),
        });
      }
    }
  };

  const walk = (node: ts.Node, parent: string | undefined, parentExported: boolean): void => {
    if (ts.isFunctionDeclaration(node)) {
      const name = node.name?.text || 'default';
      addSym(node, name, 'function', {
        parent,
        exported: exported(node, parentExported),
        isDefault: isDefaultNode(node) || undefined,
      });
      return;
    }
    if (ts.isClassDeclaration(node)) {
      const name = node.name?.text || 'default';
      const exp = exported(node, parentExported);
      addSym(node, name, 'class', { parent, exported: exp, isDefault: isDefaultNode(node) || undefined });
      classMembers(node, name, exp);
      return;
    }
    if (ts.isInterfaceDeclaration(node)) {
      addSym(node, node.name.text, 'interface', { parent, exported: exported(node, parentExported) });
      return;
    }
    if (ts.isTypeAliasDeclaration(node)) {
      addSym(node, node.name.text, 'type', { parent, exported: exported(node, parentExported) });
      return;
    }
    if (ts.isEnumDeclaration(node)) {
      addSym(node, node.name.text, 'enum', { parent, exported: exported(node, parentExported) });
      return;
    }
    if (ts.isModuleDeclaration(node)) {
      const nameNode = node.name;
      const name = ts.isIdentifier(nameNode) || ts.isStringLiteral(nameNode) ? nameNode.text : null;
      if (!name) return;
      const exp = exported(node, parentExported);
      addSym(node, name, 'namespace', { parent, exported: exp });
      if (node.body && ts.isModuleBlock(node.body)) {
        for (const st of node.body.statements) walk(st, parent ? `${parent}.${name}` : name, exp);
      }
      return;
    }
    if (ts.isVariableStatement(node)) {
      const exp = exported(node, parentExported);
      for (const decl of node.declarationList.declarations) {
        if (!ts.isIdentifier(decl.name)) continue;
        const init = decl.initializer;
        const kind: CodeSymbolKind = init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) ? 'function' : 'variable';
        addSym(decl, decl.name.text, kind, { parent, exported: exp, signature: variableSignature(decl) });
      }
    }
  };

  for (const st of sf.statements) walk(st, undefined, true);

  // `export default foo` / `export = foo`：把已声明的本地符号标记为默认导出或 CommonJS 导出。
  for (const st of sf.statements) {
    if (ts.isExportAssignment(st) && ts.isIdentifier(st.expression)) {
      const localName = st.expression.text;
      for (const sym of data.symbols) {
        if (sym.name !== localName || sym.parent) continue;
        sym.exported = true;
        if (!st.isExportEquals) sym.isDefault = true;
      }
    }
  }

  // `export { foo, bar as baz }` 把局部声明提升为导出，并补出别名符号。
  for (const st of sf.statements) {
    if (!ts.isExportDeclaration(st) || st.moduleSpecifier || !st.exportClause || !ts.isNamedExports(st.exportClause)) continue;
    for (const el of st.exportClause.elements) {
      const localName = (el.propertyName || el.name).text;
      const exportName = el.name.text;
      const lLine = lineOf(el.getStart(sf));
      const targets = data.symbols.filter((s) => s.name === localName && s.line <= lLine && !s.parent);
      for (const t of targets) {
        t.exported = true;
        if (exportName !== localName && !data.symbols.some((s) => s.name === exportName && s.line === lLine)) {
          data.symbols.push({
            ...t,
            id: makeId(file, lLine, exportName, used),
            name: exportName,
            line: lLine,
            endLine: lLine,
            signature: cleanSignature(`export { ${localName} as ${exportName} }`),
            isDefault: exportName === 'default' || undefined,
          });
        }
      }
    }
  }

  // 导入 / 再导出 / require / 动态 import
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const sourceText = node.moduleSpecifier.text;
      const line = lineOf(node.getStart(sf));
      const names: ImportBinding[] = [];
      const clause = node.importClause;
      if (clause) {
        if (clause.name) names.push({ imported: 'default', local: clause.name.text, kind: 'default' });
        if (clause.namedBindings) {
          if (ts.isNamespaceImport(clause.namedBindings)) {
            names.push({ imported: '*', local: clause.namedBindings.name.text, kind: 'namespace' });
          } else {
            for (const el of clause.namedBindings.elements) {
              names.push({ imported: (el.propertyName || el.name).text, local: el.name.text, kind: 'named' });
            }
          }
        }
      }
      data.imports.push({ source: sourceText, names, line });
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      const expr = node.moduleReference.expression;
      if (expr && ts.isStringLiteral(expr)) {
        data.imports.push({
          source: expr.text,
          names: [{ imported: '*', local: node.name.text, kind: 'namespace' }],
          line: lineOf(node.getStart(sf)),
        });
      }
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      const sourceText = node.moduleSpecifier.text;
      const line = lineOf(node.getStart(sf));
      const names: ImportBinding[] = [];
      if (node.exportClause && ts.isNamedExports(node.exportClause)) {
        for (const el of node.exportClause.elements) {
          names.push({ imported: (el.propertyName || el.name).text, local: el.name.text, kind: 'reexport' });
        }
      } else if (node.exportClause && ts.isNamespaceExport(node.exportClause)) {
        names.push({ imported: '*', local: node.exportClause.name.text, kind: 'namespace' });
      }
      data.imports.push({ source: sourceText, names, reexport: true, line });
    } else if (ts.isCallExpression(node)) {
      const expr = node.expression;
      const isRequire = ts.isIdentifier(expr) && expr.text === 'require';
      const isDynamicImport = expr.kind === ts.SyntaxKind.ImportKeyword;
      if ((isRequire || isDynamicImport) && node.arguments.length > 0 && ts.isStringLiteral(node.arguments[0])) {
        const names: ImportBinding[] = [];
        // CommonJS 绑定：const { add, foo: localFoo } = require('./mod') / const mod = require('./mod')。
        // 记录本地绑定名后，代码图谱才能把该符号的调用/引用解析到目标模块（而不只是同名启发式）。
        const parent = node.parent;
        if (isRequire && parent && ts.isVariableDeclaration(parent) && parent.initializer === node) {
          if (ts.isObjectBindingPattern(parent.name)) {
            for (const el of parent.name.elements) {
              if (el.dotDotDotToken || !ts.isIdentifier(el.name)) continue;
              const prop = el.propertyName;
              const imported = prop
                ? (ts.isIdentifier(prop) || ts.isStringLiteral(prop) ? prop.text : null)
                : el.name.text;
              if (imported) names.push({ imported, local: el.name.text, kind: 'named' });
            }
          } else if (ts.isIdentifier(parent.name)) {
            names.push({ imported: '*', local: parent.name.text, kind: 'namespace' });
          }
        } else if (
          isRequire && parent && ts.isPropertyAccessExpression(parent) && parent.expression === node &&
          parent.parent && ts.isVariableDeclaration(parent.parent) && parent.parent.initializer === parent &&
          ts.isIdentifier(parent.name) && ts.isIdentifier(parent.parent.name)
        ) {
          // const add = require('./mod').add
          names.push({ imported: parent.name.text, local: parent.parent.name.text, kind: 'named' });
        }
        data.imports.push({ source: node.arguments[0].text, names, line: lineOf(node.getStart(sf)) });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);

  const isImportish = (node: ts.Identifier): boolean => {
    let p: ts.Node | undefined = node.parent;
    for (let depth = 0; p && depth < 3; depth++, p = p.parent) {
      if (
        ts.isImportDeclaration(p) || ts.isImportClause(p) || ts.isImportSpecifier(p) || ts.isNamespaceImport(p) ||
        ts.isExportDeclaration(p) || ts.isExportSpecifier(p) || ts.isNamespaceExport(p) || ts.isImportEqualsDeclaration(p) ||
        ts.isExternalModuleReference(p)
      ) return true;
    }
    return false;
  };

  const onIdent = (node: ts.Identifier): void => {
    const p = node.parent;
    if (!p) return;
    if (isImportish(node)) return;
    if (ts.isPropertyAccessExpression(p) && p.name === node) {
      // obj.foo：foo 是属性/方法使用；调用点额外登记 calls。
      const gp = p.parent;
      const line = lineOf(node.getStart(sf));
      addOcc(data.refs, node.text, line);
      if (gp && ((ts.isCallExpression(gp) || ts.isNewExpression(gp)) && gp.expression === p)) {
        addOcc(data.calls, node.text, line, 120);
      } else if (gp && ts.isTaggedTemplateExpression(gp) && gp.tag === p) {
        addOcc(data.calls, node.text, line, 120);
      }
      return;
    }
    if (ts.isQualifiedName(p) && p.right === node) {
      addOcc(data.refs, node.text, lineOf(node.getStart(sf)));
      return;
    }
    if (ts.isShorthandPropertyAssignment(p) && p.name === node) {
      addOcc(data.refs, node.text, lineOf(node.getStart(sf)));
      return;
    }
    if ((p as any).name === node) return; // 声明名字（变量、参数、类/接口、函数、属性键等）
    if (ts.isBindingElement(p)) return;
    if (ts.isJsxAttribute(p)) return;
    if (ts.isTypeParameterDeclaration(p)) return;
    const name = node.text;
    if (!name) return;
    const line = lineOf(node.getStart(sf));
    addOcc(data.refs, name, line);
    const exprParent = p;
    let isCall = false;
    if ((ts.isCallExpression(exprParent) || ts.isNewExpression(exprParent)) && exprParent.expression === node) isCall = true;
    else if (ts.isTaggedTemplateExpression(exprParent) && exprParent.tag === node) isCall = true;
    if (isCall) addOcc(data.calls, name, line, 120);
  };

  const walkIdents = (node: ts.Node): void => {
    if (ts.isIdentifier(node)) onIdent(node);
    ts.forEachChild(node, walkIdents);
  };
  walkIdents(sf);

  data.refs = finishOcc(data.refs);
  data.calls = finishOcc(data.calls);
  return data;
}

// ───────────────────────────── 注释/字符串遮罩与词法扫描 ─────────────────────────────

interface MaskOptions {
  lineComments: string[];
  blockComments: boolean;
  quotes?: string[];
  tripleQuotes?: boolean;
}

function maskSource(source: string, opts: MaskOptions): string {
  const quotes = new Set(opts.quotes || ['"', "'", '`']);
  const out: string[] = [];
  const n = source.length;
  let i = 0;
  const isNewline = (ch: string) => ch === '\n' || ch === '\r';
  while (i < n) {
    const ch = source[i];
    // 行注释
    let matchedLine = false;
    for (const marker of opts.lineComments) {
      if (source.startsWith(marker, i)) {
        matchedLine = true;
        while (i < n && !isNewline(source[i])) { out.push(' '); i++; }
        break;
      }
    }
    if (matchedLine) continue;
    if (opts.blockComments && source.startsWith('/*', i)) {
      while (i < n) {
        if (source.startsWith('*/', i)) { out.push(' ', ' '); i += 2; break; }
        out.push(isNewline(source[i]) ? source[i] : ' ');
        i++;
      }
      continue;
    }
    if (opts.tripleQuotes && (source.startsWith('"""', i) || source.startsWith("'''", i))) {
      const q = source.slice(i, i + 3);
      out.push(' ', ' ', ' '); i += 3;
      while (i < n) {
        if (source.startsWith(q, i)) { out.push(' ', ' ', ' '); i += 3; break; }
        out.push(isNewline(source[i]) ? source[i] : ' ');
        i++;
      }
      continue;
    }
    if (quotes.has(ch)) {
      const quote = ch;
      out.push(' ');
      i++;
      while (i < n) {
        const c = source[i];
        if (c === '\\' && i + 1 < n) {
          out.push(' ', isNewline(source[i + 1]) ? source[i + 1] : ' ');
          i += 2;
          continue;
        }
        if (c === quote) { out.push(' '); i++; break; }
        if (isNewline(c)) {
          // 普通单/双引号不跨行；模板字符串允许跨行。
          if (quote !== '`') { out.push(' '); break; }
          out.push(c); i++; continue;
        }
        out.push(' ');
        i++;
      }
      continue;
    }
    out.push(ch);
    i++;
  }
  return out.join('');
}

const GENERIC_KEYWORDS = new Set([
  'if', 'else', 'for', 'while', 'switch', 'case', 'default', 'return', 'break', 'continue', 'do', 'new', 'delete',
  'throw', 'try', 'catch', 'finally', 'class', 'interface', 'enum', 'struct', 'trait', 'impl', 'fn', 'func', 'def',
  'function', 'func', 'let', 'const', 'var', 'pub', 'public', 'private', 'protected', 'static', 'final', 'abstract',
  'extends', 'implements', 'import', 'from', 'package', 'include', 'using', 'namespace', 'use', 'require', 'mod',
  'async', 'await', 'yield', 'match', 'when', 'object', 'type', 'typedef', 'sizeof', 'typeof', 'in', 'is', 'as',
  'and', 'or', 'not', 'pass', 'raise', 'with', 'lambda', 'None', 'True', 'False', 'null', 'true', 'false', 'nil',
  'self', 'this', 'super', 'void', 'int', 'long', 'short', 'char', 'bool', 'boolean', 'float', 'double', 'string',
  'auto', 'end', 'module', 'def', 'begin', 'rescue', 'ensure', 'then', 'unless', 'until', 'puts', 'print', 'echo',
  'synchronized', 'volatile', 'transient', 'native', 'strictfp', 'sealed', 'record', 'data', 'open', 'internal',
  'override', 'virtual', 'extern', 'inline', 'template', 'typename', 'operator', 'friend', 'explicit', 'mut',
  'mutating', 'init', 'deinit', 'extension', 'protocol', 'guard', 'where', 'select', 'go', 'chan', 'map', 'range',
  'defer', 'fallthrough', 'goto', 'unsafe', 'ref', 'out', 'params', 'get', 'set', 'value', 'suspend', 'companion',
  'inner', 'annotation', 'lateinit', 'infix', 'tailrec', 'crossinline', 'noinline', 'reified', 'vararg', 'out',
]);

function scanLexical(codeLines: string[], data: FileIndexData, skipLine?: (line: string) => boolean): void {
  for (let idx = 0; idx < codeLines.length; idx++) {
    const line = codeLines[idx];
    if (!line.trim()) continue;
    if (skipLine && skipLine(line)) continue;
    const lineNo = idx + 1;
    const idRe = /[A-Za-z_$][\w$]*/g;
    let m: RegExpExecArray | null;
    while ((m = idRe.exec(line))) {
      const name = m[0];
      if (GENERIC_KEYWORDS.has(name) || name.length < 2) continue;
      const after = line.slice(idRe.lastIndex);
      // 函数式语言/带空格的调用 `foo (` 也登记为调用点；声明调用由上层过滤。
      const before = line[m.index - 1];
      if (before === '#' || before === '@') continue;
      addOcc(data.refs, name, lineNo);
      if (/^\s*\(/.test(after)) {
        addOcc(data.calls, name, lineNo, 120);
      }
    }
  }
}

function signatureFromRaw(lines: string[], idx: number): string {
  return cleanSignature((lines[idx] || '').trim(), 180);
}

function braceEnd(codeLines: string[], startIdx: number): number {
  const limit = Math.min(codeLines.length - 1, startIdx + 8);
  let openIdx = -1;
  for (let j = startIdx; j <= Math.min(codeLines.length - 1, startIdx + 4); j++) {
    if (codeLines[j].includes('{')) { openIdx = j; break; }
    if (j === startIdx && /;\s*$/.test(codeLines[j])) return startIdx;
    if (j === startIdx && /^\s*[)\]}]/.test(codeLines[j])) return startIdx;
  }
  if (openIdx < 0) return startIdx;
  void limit;
  let depth = 0;
  for (let j = openIdx; j < codeLines.length; j++) {
    const line = codeLines[j];
    for (let k = 0; k < line.length; k++) {
      if (line[k] === '{') depth++;
      else if (line[k] === '}') {
        depth--;
        if (depth <= 0) return j + 1;
      }
    }
  }
  return startIdx;
}

function enclosingKind(kind: CodeSymbolKind): boolean {
  return kind === 'class' || kind === 'interface' || kind === 'struct' || kind === 'trait' || kind === 'enum' || kind === 'namespace';
}

function assignParents(data: FileIndexData): void {
  const containers = data.symbols.filter((s) => enclosingKind(s.kind));
  for (const sym of data.symbols) {
    if (sym.parent || enclosingKind(sym.kind)) continue;
    if (sym.kind !== 'function' && sym.kind !== 'variable' && sym.kind !== 'constant') continue;
    let best: CodeSymbol | null = null;
    for (const c of containers) {
      if (c.line < sym.line && sym.line <= c.endLine + 1) {
        if (!best || (c.endLine - c.line) < (best.endLine - best.line)) best = c;
      }
    }
    if (best) {
      sym.parent = best.name;
      if (sym.kind === 'function') sym.kind = 'method';
    }
  }
}

// ───────────────────────────── Python ─────────────────────────────

function pythonEnd(lines: string[], start: number, indent: number): number {
  let last = start;
  for (let i = start + 1; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    const ind = (lines[i].match(/^\s*/) || [''])[0].replace(/\t/g, '    ').length;
    if (trimmed.startsWith('#') && ind > indent) continue;
    if (ind <= indent) break;
    last = i;
  }
  return last + 1;
}

const PY_KEYWORDS = new Set([
  'False', 'None', 'True', 'and', 'as', 'assert', 'async', 'await', 'break', 'class', 'continue', 'def', 'del',
  'elif', 'else', 'except', 'finally', 'for', 'from', 'global', 'if', 'import', 'in', 'is', 'lambda', 'nonlocal',
  'not', 'or', 'pass', 'raise', 'return', 'try', 'while', 'with', 'yield', 'self', 'cls', 'print', 'len', 'range',
]);

function parsePython(file: string, source: string, bytes: number, mtime: number): FileIndexData {
  const data = emptyData(file, 'python', source, bytes, mtime);
  const rawLines = source.split(/\r\n|\r|\n/);
  const code = maskSource(source, { lineComments: ['#'], blockComments: false, quotes: ['"', "'"], tripleQuotes: true });
  const codeLines = code.split(/\r\n|\r|\n/);
  const used = new Map<string, number>();
  const classes: { name: string; indent: number; endLine: number; line: number }[] = [];
  const skipScanLines = new Set<number>();
  let i = 0;
  while (i < rawLines.length) {
    const line = codeLines[i] || '';
    const trimmed = line.trim();
    const indent = line.replace(/\t/g, '    ').search(/\S/);
    const ws = indent < 0 ? 0 : indent;

    let m = trimmed.match(/^(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/);
    if (m) {
      const name = m[1];
      const parent = [...classes].reverse().find((c) => c.indent < ws && i + 1 <= c.endLine);
      if (ws === 0 || parent) {
        const endLine = pythonEnd(rawLines, i, ws);
        data.symbols.push({
          id: makeId(file, i + 1, name, used),
          name,
          kind: parent ? 'method' : 'function',
          file,
          line: i + 1,
          endLine,
          exported: !name.startsWith('_'),
          signature: signatureFromRaw(rawLines, i),
          parent: parent?.name,
        });
      }
      skipScanLines.add(i);
      collectPythonHeaderRefs(data, line, i + 1, name, new Set());
      i++;
      continue;
    }
    m = trimmed.match(/^class\s+([A-Za-z_]\w*)\s*(?:\(([^)]*)\))?\s*:/);
    if (m) {
      const name = m[1];
      const endLine = pythonEnd(rawLines, i, ws);
      while (classes.length && classes[classes.length - 1].endLine <= i + 1) classes.pop();
      const parentCls = [...classes].reverse().find((c) => c.indent < ws);
      data.symbols.push({
        id: makeId(file, i + 1, name, used),
        name,
        kind: 'class',
        file,
        line: i + 1,
        endLine,
        exported: !name.startsWith('_'),
        signature: signatureFromRaw(rawLines, i),
        parent: parentCls?.name,
      });
      classes.push({ name, indent: ws, endLine, line: i + 1 });
      if (m[2]) collectPythonHeaderRefs(data, m[2], i + 1, name, new Set());
      skipScanLines.add(i);
      i++;
      continue;
    }

    // import 语句（含括号续行）
    if (/^from\s+\S+\s+import\s+/.test(trimmed) || /^import\s+\S+/.test(trimmed)) {
      let stmt = trimmed;
      let j = i;
      const countParen = (s: string) => (s.match(/\(/g) || []).length - (s.match(/\)/g) || []).length;
      let bal = countParen(stmt);
      while (bal > 0 && j + 1 < rawLines.length && j - i < 30) {
        j++;
        const nxt = (codeLines[j] || '').trim();
        if (nxt) stmt += ' ' + nxt;
        bal += countParen(nxt);
        skipScanLines.add(j);
      }
      parsePythonImport(stmt, file, i + 1, data.imports);
      skipScanLines.add(i);
      i = j + 1;
      continue;
    }
    i++;
  }

  // 词法引用/调用：跳过 import 行，去掉 def/class 行上的声明名由正则位置排除。
  for (let idx = 0; idx < codeLines.length; idx++) {
    if (skipScanLines.has(idx)) continue;
    const line = codeLines[idx];
    if (!line.trim()) continue;
    const defMatch = (rawLines[idx] || '').match(/^\s*(?:async\s+)?(?:def|class)\s+([A-Za-z_]\w*)/);
    const declName = defMatch?.[1];
    const idRe = /[A-Za-z_]\w*/g;
    let m: RegExpExecArray | null;
    while ((m = idRe.exec(line))) {
      const name = m[0];
      if (PY_KEYWORDS.has(name) || name.length < 2) continue;
      if (declName && name === declName) continue;
      const before = line[m.index - 1];
      if (before === '.') {
        // 属性访问保留 refs 并可能在调用时登记 calls
      }
      addOcc(data.refs, name, idx + 1);
      if (/^\s*\(/.test(line.slice(idRe.lastIndex))) addOcc(data.calls, name, idx + 1, 120);
    }
  }
  data.refs = finishOcc(data.refs);
  data.calls = finishOcc(data.calls);
  return data;
}

function collectPythonHeaderRefs(data: FileIndexData, code: string, lineNo: number, declName: string, skip: Set<string>): void {
  // 参数/基类/装饰器中的类型与调用引用（粗粒度，供全局同名解析）
  const stripped = code.replace(/^\s*(?:async\s+)?(?:def|class)\s+[A-Za-z_]\w*/, '');
  const idRe = /[A-Za-z_]\w*/g;
  let m: RegExpMatchArray | null;
  while ((m = idRe.exec(stripped))) {
    const name = m[0];
    if (name === declName || PY_KEYWORDS.has(name) || skip.has(name) || name.length < 2) continue;
    addOcc(data.refs, name, lineNo);
  }
}

function parsePythonImport(stmt: string, file: string, line: number, imports: CodeImport[]): void {
  const dir = path.posix.dirname(file);
  const fromMatch = stmt.match(/^from\s+(\.*)([A-Za-z_][\w.]*)?\s+import\s+(.+)$/);
  if (fromMatch) {
    const dots = fromMatch[1] || '';
    const modRaw = fromMatch[2] || '';
    const rest = fromMatch[3] || '';
    let source: string;
    if (dots) {
      const up = dots.length - 1;
      const parts = (dir === '.' ? '' : dir).split('/').filter(Boolean);
      if (up > parts.length) return;
      parts.splice(parts.length - up, up);
      const modPath = modRaw ? modRaw.replace(/\./g, '/') : '';
      const joined = [parts.join('/'), modPath].filter(Boolean).join('/');
      source = './' + joined;
    } else {
      source = modRaw.replace(/\./g, '/');
    }
    const names: ImportBinding[] = [];
    const cleaned = rest.replace(/[()]/g, '').trim();
    for (const part of cleaned.split(',')) {
      const p = part.trim();
      if (!p || p === '*') continue;
      const mm = p.match(/^([A-Za-z_]\w*)(?:\s+as\s+([A-Za-z_]\w*))?/);
      if (mm) names.push({ imported: mm[1], local: mm[2] || mm[1], kind: 'named' });
    }
    imports.push({ source, names, line });
    return;
  }
  const impMatch = stmt.match(/^import\s+(.+)$/);
  if (impMatch) {
    for (const part of impMatch[1].split(',')) {
      const p = part.trim();
      const mm = p.match(/^([A-Za-z_][\w.]*)(?:\s+as\s+([A-Za-z_]\w*))?/);
      if (!mm) continue;
      const source = mm[1].replace(/\./g, '/');
      const local = mm[2] || mm[1].split('.')[0];
      imports.push({ source, names: [{ imported: '*', local, kind: 'namespace' }], line });
    }
  }
}

// ───────────────────────────── Go ─────────────────────────────

function parseGo(file: string, source: string, bytes: number, mtime: number): FileIndexData {
  const data = emptyData(file, 'go', source, bytes, mtime);
  const rawLines = source.split(/\r\n|\r|\n/);
  const code = maskSource(source, { lineComments: ['//'], blockComments: true, quotes: ['"', "'", '`'] });
  const codeLines = code.split(/\r\n|\r|\n/);
  const used = new Map<string, number>();
  const add = (name: string, kind: CodeSymbolKind, i: number, parent?: string, exported?: boolean) => {
    data.symbols.push({
      id: makeId(file, i + 1, name, used), name, kind, file, line: i + 1,
      endLine: braceEnd(codeLines, i), exported: exported ?? /^[A-Z]/.test(name),
      signature: signatureFromRaw(rawLines, i), parent,
    });
  };
  let group: '' | 'type' | 'var' | 'const' | 'import' = '';
  for (let i = 0; i < codeLines.length; i++) {
    const line = codeLines[i];
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (group) {
      if (trimmed === ')' || trimmed.startsWith(')')) { group = ''; continue; }
      if (group === 'import') {
        const m = trimmed.match(/^(?:(\.|_|[A-Za-z_]\w*)\s+)?"([^"]+)"/);
        if (m) {
          const alias = m[1];
          const src = m[2];
          const local = alias && alias !== '_' && alias !== '.' ? alias : src.split('/').pop() || src;
          data.imports.push({ source: src, names: alias === '_' ? [] : [{ imported: '*', local, kind: 'namespace' }], line: i + 1 });
        }
        continue;
      }
      const m = trimmed.match(/^([A-Za-z_]\w*)\s+(.*)$/);
      if (m) {
        const rest = m[2];
        const kind: CodeSymbolKind = group === 'type'
          ? (/^struct\b/.test(rest) ? 'struct' : /^interface\b/.test(rest) ? 'interface' : 'type')
          : (group === 'const' ? 'constant' : 'variable');
        add(m[1], kind, i, undefined, /^[A-Z]/.test(m[1]));
      }
      continue;
    }
    let m = trimmed.match(/^func\s*\(\s*(?:[A-Za-z_]\w*\s+)?\*?([A-Za-z_]\w*)(?:\[[^\]]*\])?\s*\)\s*([A-Za-z_]\w*)\s*\(/);
    if (m) { add(m[2], 'method', i, m[1]); continue; }
    m = trimmed.match(/^func\s+([A-Za-z_]\w*)\s*[\(\[]/);
    if (m) { add(m[1], 'function', i); continue; }
    m = trimmed.match(/^type\s+([A-Za-z_]\w*)\s+(struct|interface)\b/);
    if (m) { add(m[1], m[2] as CodeSymbolKind, i); continue; }
    m = trimmed.match(/^type\s+([A-Za-z_]\w*)\s+/);
    if (m) { add(m[1], 'type', i); continue; }
    m = trimmed.match(/^(var|const)\s+([A-Za-z_]\w*)\b/);
    if (m) { add(m[2], m[1] === 'const' ? 'constant' : 'variable', i); continue; }
    if (/^(type|var|const|import)\s*\(\s*$/.test(trimmed)) {
      group = trimmed.startsWith('import') ? 'import' : (trimmed.split(/\s/)[0] as any);
      continue;
    }
    m = trimmed.match(/^import\s+(?:(\.|_|[A-Za-z_]\w*)\s+)?"([^"]+)"/);
    if (m) {
      const alias = m[1];
      const src = m[2];
      if (alias !== '_') {
        data.imports.push({ source: src, names: [{ imported: '*', local: alias && alias !== '.' ? alias : src.split('/').pop() || src, kind: 'namespace' }], line: i + 1 });
      }
    }
  }
  scanLexical(codeLines, data, (l) => /^(import|package|func\s|type\s|var\s|const\s)/.test(l.trim()));
  data.refs = finishOcc(data.refs);
  data.calls = finishOcc(data.calls);
  return data;
}

// ───────────────────────────── 通用大括号语言 ─────────────────────────────

const MOD_WORDS = '(?:(?:public|private|protected|internal|static|final|abstract|synchronized|native|default|strictfp|sealed|non-sealed|transient|volatile|async|override|virtual|extern|unsafe|partial|new|readonly|open|data|inner|enum|annotation|value|expect|actual|inline|suspend|operator|infix|tailrec|external|mutating|nonmutating|convenience|required|weak|unowned|dynamic|lazy)\\s+)*';

function stripAnnotations(trimmed: string): string {
  return trimmed.replace(/^(?:@[\w$.]+(?:\([^)]*\))?\s*)+/, '');
}

function addBraceSymbol(
  file: string, rawLines: string[], codeLines: string[], data: FileIndexData, used: Map<string, number>,
  i: number, name: string, kind: CodeSymbolKind, exported: boolean, signature?: string,
): CodeSymbol {
  const sym: CodeSymbol = {
    id: makeId(file, i + 1, name, used),
    name, kind, file, line: i + 1, endLine: braceEnd(codeLines, i), exported,
    signature: signature || signatureFromRaw(rawLines, i),
  };
  data.symbols.push(sym);
  return sym;
}

function parseCFamily(file: string, language: string, source: string, bytes: number, mtime: number): FileIndexData {
  const data = emptyData(file, language, source, bytes, mtime);
  const rawLines = source.split(/\r\n|\r|\n/);
  const code = maskSource(source, { lineComments: ['//'], blockComments: true, quotes: ['"', "'", '`'] });
  const codeLines = code.split(/\r\n|\r|\n/);
  const used = new Map<string, number>();
  const declLines = new Set<number>();
  const CLASS_RE = /^((?:(?:public|private|protected|internal|static|final|abstract|sealed|partial|readonly|file|strictfp|non-sealed|open|data|inner|value|annotation|record|ref)\s+)*)(class|interface|enum|record(?:\s+(?:class|struct))?|struct|trait|protocol|object)\s+([A-Za-z_$][\w$]*)/;
  const FUNC_RE_JAVA = new RegExp(`^${MOD_WORDS}(?:<[^>]+>\\s*)?([A-Za-z_$][\\w$.,<>\\[\\]?*\\s]*?)\\s+([A-Za-z_$][\\w$]*)\\s*\\([^)]*\\)\\s*(?:throws\\s+[\\w$.,\\s]+)?(?:\\{|;)`);

  for (let i = 0; i < codeLines.length; i++) {
    const codeLine = codeLines[i];
    let trimmed = codeLine.trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('//')) continue;
    let leading = codeLine.length - codeLine.trimStart().length;
    if (trimmed.startsWith('@') && language !== 'c' && language !== 'cpp') {
      trimmed = stripAnnotations(trimmed);
      if (!trimmed) continue;
    }
    let m: RegExpMatchArray | null;

    if (language === 'c' || language === 'cpp') {
      m = trimmed.match(/^(class|struct|union|enum(?:\s+class)?)\s+([A-Za-z_]\w*)\s*(?:final\s*)?(?::[^{;]+)?(?:\{|;)/);
      if (m) {
        const kind: CodeSymbolKind = m[1].startsWith('class') ? 'class' : m[1].startsWith('struct') ? 'struct' : m[1].startsWith('union') ? 'struct' : 'enum';
        addBraceSymbol(file, rawLines, codeLines, data, used, i, m[2], kind, true);
        declLines.add(i);
        continue;
      }
      if (/^namespace\s+([A-Za-z_]\w*)/.test(trimmed)) {
        m = trimmed.match(/^namespace\s+([A-Za-z_]\w*)/);
        if (m) { addBraceSymbol(file, rawLines, codeLines, data, used, i, m[1], 'namespace', true); declLines.add(i); continue; }
      }
      if (/^typedef\b|^using\s+\w+\s*=|^extern\s+"C"|^template\s*</.test(trimmed)) {
        // 模板前缀行不生成符号；真正的定义在下一行。
        continue;
      }
      // C/C++ 函数定义：返回类型 + 名字(...) + { 或下一行 {
      m = trimmed.match(/^((?:(?:static|inline|extern|virtual|explicit|constexpr|consteval|constinit|friend|const|volatile|unsigned|signed|long|short|struct|enum|typename|auto|register|__inline__?|__forceinline)\s+)*)([A-Za-z_~][\w:<>,\s*&]*?[\s*&]+)([A-Za-z_~]\w*)\s*\(([^;{}]*)\)\s*(?:const\s*)?(?:noexcept(?:\([^)]*\))?\s*)?(?:override\s*)?(?:final\s*)?(?:\{|$)/);
      if (m) {
        const firstTok = m[2].trim().split(/\s/)[0];
        if (/^(if|for|while|switch|catch|return|new|delete|else|do|try|case|throw|sizeof|typeof|alignof)$/.test(firstTok)) continue;
        const name = m[3];
        if (/^(if|for|while|switch|catch|return|new|delete|else|do|case|sizeof)$/.test(name)) continue;
        const nextCode = (codeLines[i + 1] || '').trim();
        const endsOpen = /\{\s*$/.test(trimmed) || /^\{\s*$/.test(nextCode);
        const hasSemicolon = /;\s*$/.test(trimmed);
        if (hasSemicolon && !endsOpen) continue; // 原型，不是定义
        if (!endsOpen && !/\)\s*(const\s*)?(noexcept.*)?(override)?(final)?\s*$/.test(trimmed)) continue;
        const kind: CodeSymbolKind = leading > 0 ? 'method' : 'function';
        addBraceSymbol(file, rawLines, codeLines, data, used, i, name, kind, true);
        declLines.add(i);
        continue;
      }
      if (trimmed.startsWith('#include')) {
        const inc = trimmed.match(/^#include\s*["<]([^">]+)[">]/);
        if (inc) {
          if (trimmed.includes('"')) data.imports.push({ source: './' + inc[1].replace(/\\/g, '/'), names: [], line: i + 1 });
          else data.external.push(inc[1]);
        }
        continue;
      }
      continue;
    }

    // Java / C# / Kotlin / Swift / Scala 的类声明
    let cm = trimmed.match(CLASS_RE);
    if (cm) {
      const kindWord = cm[2].trim();
      const kind: CodeSymbolKind = kindWord === 'interface' || kindWord === 'protocol' ? 'interface' : kindWord === 'enum' ? 'enum' : kindWord === 'struct' ? 'struct' : kindWord === 'trait' ? 'trait' : (kindWord === 'object' || kindWord === 'module') ? 'class' : 'class';
      const modPrefix = cm[1] || '';
      const exported = !/\b(private|protected)\b/.test(modPrefix);
      addBraceSymbol(file, rawLines, codeLines, data, used, i, cm[3], kind, exported);
      declLines.add(i);
      continue;
    }

    if (language === 'java' || language === 'csharp' || language === 'scala') {
      const fm = trimmed.match(FUNC_RE_JAVA);
      if (fm) {
        const typePart = fm[1].trim();
        const name = fm[2];
        if (/^(return|new|throw|else|if|for|while|switch|catch|case|yield|await|super|this|assert|do|using|lock|when)\b/.test(typePart)) continue;
        if (/[=]|->/.test(typePart) || /^(if|for|while|switch|catch|return|new|throw|else)$/.test(name)) continue;
        const isMethod = leading > 0;
        addBraceSymbol(file, rawLines, codeLines, data, used, i, name, isMethod ? 'method' : 'function', !/\b(private|protected)\b/.test(trimmed));
        declLines.add(i);
        continue;
      }
    } else if (language === 'kotlin') {
      const km = trimmed.match(new RegExp(`^${MOD_WORDS}(?:fun\\s+)(?:<[^>]+>\\s*)?(?:([A-Za-z_]\\w*)\\.)?([A-Za-z_]\\w*)\\s*\\(`));
      if (km) {
        addBraceSymbol(file, rawLines, codeLines, data, used, i, km[2], leading > 0 ? 'method' : 'function', !/\b(private|protected)\b/.test(trimmed));
        declLines.add(i);
        continue;
      }
      const vm = trimmed.match(new RegExp(`^${MOD_WORDS}(?:val|var)\\s+([A-Za-z_]\\w*)\\b`));
      if (vm && leading === 0) {
        addBraceSymbol(file, rawLines, codeLines, data, used, i, vm[1], 'variable', !/\b(private|protected)\b/.test(trimmed));
        declLines.add(i);
        continue;
      }
    } else if (language === 'swift') {
      const sm = trimmed.match(new RegExp(`^${MOD_WORDS}func\\s+([A-Za-z_]\\w*)\\s*(?:<[^>]*>)?\\s*\\(`));
      if (sm) {
        addBraceSymbol(file, rawLines, codeLines, data, used, i, sm[1], leading > 0 ? 'method' : 'function', !/\b(private|fileprivate)\b/.test(trimmed));
        declLines.add(i);
        continue;
      }
    }

    // 导入（这些语言的跨文件解析不做类型/包索引，记录为外部依赖供图谱展示）
    if (language === 'java') {
      m = trimmed.match(/^import\s+(?:static\s+)?([\w.$]+)\s*;/);
      if (m) { const pkg = m[1].split('.').slice(0, 3).join('.'); if (!data.external.includes(pkg)) data.external.push(pkg); continue; }
      m = trimmed.match(/^package\s+([\w.]+)\s*;/);
      if (m) { data.external.push('pkg:' + m[1]); continue; }
    } else if (language === 'csharp') {
      m = trimmed.match(/^using\s+(?:static\s+)?([\w.]+)\s*;/);
      if (m && m[1] !== 'System') { if (!data.external.includes(m[1])) data.external.push(m[1]); continue; }
      m = trimmed.match(/^namespace\s+([\w.]+)/);
      if (m) { addBraceSymbol(file, rawLines, codeLines, data, used, i, m[1], 'namespace', true); declLines.add(i); continue; }
    } else if (language === 'kotlin') {
      m = trimmed.match(/^import\s+([\w.]+)/);
      if (m) { const pkg = m[1].split('.').slice(0, 3).join('.'); if (!data.external.includes(pkg)) data.external.push(pkg); continue; }
    } else if (language === 'swift') {
      m = trimmed.match(/^import\s+([A-Za-z_]\w*)/);
      if (m) { if (!data.external.includes(m[1])) data.external.push(m[1]); continue; }
    } else if (language === 'scala') {
      m = trimmed.match(/^import\s+([\w.]+)/);
      if (m) { const pkg = m[1].split('.').slice(0, 2).join('.'); if (!data.external.includes(pkg)) data.external.push(pkg); continue; }
    }
  }

  assignParents(data);
  for (const s of data.symbols) {
    if ((s.kind === 'method' || s.kind === 'property') && s.exported && /\b(private|protected)\b/.test((rawLines[s.line - 1] || '').split('(')[0]) && /\b(private|protected)\b/.test(rawLines[s.line - 1] || '')) {
      // 成员私有性由声明行决定；父类导出状态不强制收紧，便于方法级解析。
    }
  }
  scanLexical(codeLines, data, (l) => {
    const t = l.trim();
    return /^(import|package|using|namespace|#|@|class|interface|enum|record|struct|protocol|extension|func|function|fun)\b/.test(t);
  });
  data.refs = finishOcc(data.refs);
  data.calls = finishOcc(data.calls);
  return data;
}

function parseRust(file: string, source: string, bytes: number, mtime: number): FileIndexData {
  const data = emptyData(file, 'rust', source, bytes, mtime);
  const rawLines = source.split(/\r\n|\r|\n/);
  const code = maskSource(source, { lineComments: ['//'], blockComments: true, quotes: ['"', "'"] });
  const codeLines = code.split(/\r\n|\r|\n/);
  const used = new Map<string, number>();
  for (let i = 0; i < codeLines.length; i++) {
    const trimmed = codeLines[i].trim();
    if (!trimmed) continue;
    const leading = codeLines[i].length - codeLines[i].trimStart().length;
    let m = trimmed.match(/^(pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?(?:const\s+)?(?:extern\s+(?:"[^"]*"\s+)?)?fn\s+([A-Za-z_]\w*)/);
    if (m) {
      const exp = !!m[1] && !m[1].startsWith('pub(');
      addBraceSymbol(file, rawLines, codeLines, data, used, i, m[2], leading > 0 ? 'method' : 'function', exp);
      continue;
    }
    m = trimmed.match(/^(pub(?:\([^)]*\))?\s+)?(struct|enum|trait)\s+([A-Za-z_]\w*)/);
    if (m) {
      addBraceSymbol(file, rawLines, codeLines, data, used, i, m[3], m[2] === 'struct' ? 'struct' : m[2] === 'trait' ? 'trait' : 'enum', !!m[1] && !m[1].startsWith('pub('));
      continue;
    }
    m = trimmed.match(/^(pub(?:\([^)]*\))?\s+)?type\s+([A-Za-z_]\w*)/);
    if (m) { addBraceSymbol(file, rawLines, codeLines, data, used, i, m[2], 'type', !!m[1] && !m[1].startsWith('pub(')); continue; }
    m = trimmed.match(/^(pub(?:\([^)]*\))?\s+)?(const|static)\s+(?:mut\s+)?([A-Za-z_]\w*)/);
    if (m) { addBraceSymbol(file, rawLines, codeLines, data, used, i, m[3], 'constant', !!m[1] && !m[1].startsWith('pub(')); continue; }
    m = trimmed.match(/^use\s+([\w:{}*,\s]+);/);
    if (m) {
      const root = m[1].trim().split(/::/)[0];
      if (['crate', 'self', 'super'].includes(root)) data.imports.push({ source: m[1].trim(), names: [], line: i + 1, reexport: false });
      else if (root && !data.external.includes(root)) data.external.push(root);
    }
  }
  scanLexical(codeLines, data, (l) => /^(use\s|mod\s|pub\s+mod\b|extern\s+crate\b)/.test(l.trim()));
  data.refs = finishOcc(data.refs);
  data.calls = finishOcc(data.calls);
  return data;
}

function parseRuby(file: string, source: string, bytes: number, mtime: number): FileIndexData {
  const data = emptyData(file, 'ruby', source, bytes, mtime);
  const rawLines = source.split(/\r\n|\r|\n/);
  const code = maskSource(source, { lineComments: ['#'], blockComments: false, quotes: ['"', "'"] });
  const codeLines = code.split(/\r\n|\r|\n/);
  const used = new Map<string, number>();
  const add = (name: string, kind: CodeSymbolKind, i: number) => {
    data.symbols.push({ id: makeId(file, i + 1, name, used), name, kind, file, line: i + 1, endLine: braceEnd(codeLines, i), exported: true, signature: signatureFromRaw(rawLines, i) });
  };
  for (let i = 0; i < codeLines.length; i++) {
    const trimmed = codeLines[i].trim();
    if (!trimmed) continue;
    const leading = codeLines[i].length - codeLines[i].trimStart().length;
    let m = trimmed.match(/^(?:def)\s+(?:self\.)?([A-Za-z_]\w*[!?=]?)/);
    if (m) { add(m[1], leading > 0 ? 'method' : 'function', i); continue; }
    m = trimmed.match(/^(class|module)\s+([A-Z]\w*)/);
    if (m) { add(m[2], m[1] === 'class' ? 'class' : 'namespace', i); continue; }
    m = trimmed.match(/^require(?:_relative)?\s+['"]([^'"]+)['"]/);
    if (m) {
      if (trimmed.startsWith('require_relative')) {
        data.imports.push({ source: './' + m[1].replace(/^\.\//, ''), names: [], line: i + 1 });
      } else if (!data.external.includes(m[1])) data.external.push(m[1]);
    }
  }
  scanLexical(codeLines, data, (l) => /^\s*(require|require_relative|load|include|extend|prepend|attr_\w+|private|protected|public)\b/.test(l));
  data.refs = finishOcc(data.refs);
  data.calls = finishOcc(data.calls);
  return data;
}

function parsePhp(file: string, source: string, bytes: number, mtime: number): FileIndexData {
  const masked = source.replace(/^<\?php\s*/i, '');
  const data = emptyData(file, 'php', source, bytes, mtime);
  const rawLines = masked.split(/\r\n|\r|\n/);
  const code = maskSource(masked, { lineComments: ['//', '#'], blockComments: true, quotes: ['"', "'"] });
  const codeLines = code.split(/\r\n|\r|\n/);
  const used = new Map<string, number>();
  for (let i = 0; i < codeLines.length; i++) {
    const line = codeLines[i];
    const trimmed = line.trim();
    if (!trimmed) continue;
    const leading = line.length - line.trimStart().length;
    let m = trimmed.match(/^(?:(?:abstract|final|readonly)\s+)*(class|interface|trait|enum)\s+([A-Za-z_]\w*)/);
    if (m) { addBraceSymbol(file, rawLines, codeLines, data, used, i, m[2], m[1] === 'interface' ? 'interface' : m[1] === 'trait' ? 'trait' : m[1] === 'enum' ? 'enum' : 'class', true); continue; }
    m = trimmed.match(/^(?:(?:public|protected|private|static|abstract|final)\s+)*function\s+&?\s*([A-Za-z_]\w*)\s*\(/);
    if (m && m[1] !== '__construct' && m[1] !== '__destruct') {
      addBraceSymbol(file, rawLines, codeLines, data, used, i, m[1], leading > 0 ? 'method' : 'function', !/\b(private|protected)\b/.test(trimmed));
      continue;
    }
    m = trimmed.match(/^(?:require|include)(?:_once)?\s*\(?\s*(?:__DIR__\s*\.\s*)?['"]([^'"]+)['"]/);
    if (m) { data.imports.push({ source: m[1].startsWith('.') ? m[1] : './' + m[1], names: [], line: i + 1 }); continue; }
    m = trimmed.match(/^use\s+([\w\\]+)/);
    if (m) { const pkg = m[1].split('\\').slice(0, 2).join('\\'); if (!data.external.includes(pkg)) data.external.push(pkg); }
  }
  assignParents(data);
  scanLexical(codeLines, data, (l) => /^(use\s|require|include|namespace\s|class\s|interface\s|trait\s|enum\s)/.test(l.trim()));
  data.refs = finishOcc(data.refs);
  data.calls = finishOcc(data.calls);
  return data;
}

// ───────────────────────────── 入口 ─────────────────────────────

export function parseSourceFile(file: string, language: string, source: string, bytes: number, mtime: number): FileIndexData {
  const lang = language.toLowerCase();
  if (['typescript', 'ts', 'tsx', 'javascript', 'js', 'jsx', 'vue', 'svelte'].includes(lang)) {
    return parseTypescriptLike(file, lang, source, bytes, mtime);
  }
  if (lang === 'python') return parsePython(file, source, bytes, mtime);
  if (lang === 'go') return parseGo(file, source, bytes, mtime);
  if (lang === 'rust') return parseRust(file, source, bytes, mtime);
  if (lang === 'ruby') return parseRuby(file, source, bytes, mtime);
  if (lang === 'php') return parsePhp(file, source, bytes, mtime);
  return parseCFamily(file, lang, source, bytes, mtime);
}

/** 单次构建 / 增量修改后收集词项倒排：返回 term → 行号列表（去重）。 */
export function fileTerms(source: string, language: string): Map<string, number[]> {
  let code: string;
  const lang = language.toLowerCase();
  if (['typescript', 'ts', 'tsx', 'javascript', 'js', 'jsx', 'vue', 'svelte'].includes(lang)) {
    if (lang === 'vue' || lang === 'svelte') code = extractVueScript(source, lang === 'svelte').code;
    else code = source;
  } else if (lang === 'python') {
    code = maskSource(source, { lineComments: ['#'], blockComments: false, quotes: ['"', "'"], tripleQuotes: true });
  } else if (lang === 'ruby') {
    code = maskSource(source, { lineComments: ['#'], blockComments: false, quotes: ['"', "'"] });
  } else if (lang === 'php') {
    code = maskSource(source.replace(/^<\?php\s*/i, ''), { lineComments: ['//', '#'], blockComments: true, quotes: ['"', "'"] });
  } else {
    code = maskSource(source, { lineComments: ['//'], blockComments: true, quotes: ['"', "'", '`'] });
  }
  const byLine = new Map<string, Set<number>>();
  // 全文词项也按行登记：标识符按行扫描；中文按词项所在行由文件文本逐行获取，代码块里的注释通过原文提取。
  const maskedLines = code.split(/\r\n|\r|\n/);
  const rawLines = source.split(/\r\n|\r|\n/);
  for (let i = 0; i < rawLines.length; i++) {
    if (!rawLines[i].trim()) continue;
    const lineNo = i + 1;
    // 用原文（保留注释/字符串内容，便于搜索报错文案/中文注释）生成词项；体积限制在词项数。
    const terms = codeTerms(rawLines[i]);
    // 对极长压缩行只取前 1600 字符，避免倒排膨胀。
    const limited = rawLines[i].length > 1600 ? codeTerms(rawLines[i].slice(0, 1600)) : terms;
    for (const t of limited) {
      let set = byLine.get(t);
      if (!set) byLine.set(t, (set = new Set()));
      set.add(lineNo);
    }
  }
  void maskedLines;
  const out = new Map<string, number[]>();
  for (const [term, set] of byLine) out.set(term, [...set]);
  return out;
}
