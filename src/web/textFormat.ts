import * as fs from 'fs';
import * as path from 'path';

/** 统一处理跨平台文本格式：换行符（CRLF / LF / CR）、UTF-8 BOM 与末尾换行。 */
export type EolStyle = '\r\n' | '\n' | '\r';

export const UTF8_BOM = '\uFEFF';
export const DEFAULT_EOL: EolStyle = '\n';

export interface EolDetection {
  /** 出现次数最多的换行符；文件中没有换行时为 null。 */
  eol: EolStyle | null;
  /** 是否同时出现多种换行符。 */
  mixed: boolean;
  counts: { crlf: number; lf: number; cr: number };
}

export function hasUtf8Bom(text: string): boolean {
  return typeof text === 'string' && text.startsWith(UTF8_BOM);
}

export function stripBom(text: string): string {
  return text.startsWith(UTF8_BOM) ? text.slice(1) : text;
}

/** 统计 CRLF / LF / 孤立 CR 的出现次数，并按多数决定主换行符。 */
export function detectEol(text: string): EolDetection {
  let crlf = 0;
  let lf = 0;
  let cr = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    if (ch === 13) {
      if (text.charCodeAt(i + 1) === 10) {
        crlf++;
        i++;
      } else {
        cr++;
      }
    } else if (ch === 10) {
      lf++;
    }
  }
  const counts = { crlf, lf, cr };
  const kinds = (crlf > 0 ? 1 : 0) + (lf > 0 ? 1 : 0) + (cr > 0 ? 1 : 0);
  let eol: EolStyle | null = null;
  if (kinds > 0) {
    if (crlf >= lf && crlf >= cr) eol = '\r\n';
    else if (lf >= cr) eol = '\n';
    else eol = '\r';
  }
  return { eol, mixed: kinds > 1, counts };
}

/** 把 CRLF 与孤立 CR 统一成 LF（只做归一，不增删末尾换行）。 */
export function normalizeToLf(text: string): string {
  return text.replace(/\r\n?/g, '\n');
}

/** 把文本中的换行统一按目标风格输出。 */
export function applyEol(text: string, eol: EolStyle): string {
  return normalizeToLf(text).replace(/\n/g, eol);
}

export function hasTrailingNewline(text: string): boolean {
  if (!text) return false;
  const ch = text.charCodeAt(text.length - 1);
  return ch === 10 || ch === 13;
}

export function eolLabel(eol: EolStyle | null): string {
  if (eol === '\r\n') return 'CRLF';
  if (eol === '\n') return 'LF';
  if (eol === '\r') return 'CR';
  return '无换行';
}

/** 页脚/错误提示用的可读格式描述，例如「CRLF（混合行尾）」。 */
export function describeEol(det: EolDetection): string {
  return `${eolLabel(det.eol)}${det.mixed ? '（混合行尾）' : ''}`;
}

// ---------------------------------------------------------------------------
// 默认 EOL 决策（用于新建文件或原文件没有换行可参考时）：
// 1) 向上查找 .editorconfig 的 end_of_line（就近覆盖，遇到 root=true 停止）；
// 2) 同目录已有文本文件的多数换行风格；
// 3) 调用方提供的兜底值（默认 LF，保持仓库跨平台一致）。
// ---------------------------------------------------------------------------

function eolFromName(value: string): EolStyle | null {
  switch (value.trim().toLowerCase().replace(/^["']|["']$/g, '')) {
    case 'lf':
      return '\n';
    case 'crlf':
      return '\r\n';
    case 'cr':
      return '\r';
    default:
      return null;
  }
}

/** 把 glob（支持 *、**、?、{a,b}、[abc]）转成正则源码；供 .editorconfig 节匹配使用。 */
function globToRegexSource(glob: string): string {
  let out = '';
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i];
    if (ch === '*') {
      if (glob[i + 1] === '*') {
        while (glob[i + 1] === '*') i++;
        if (glob[i + 1] === '/') {
          i++;
          out += '(?:.*/)?';
        } else {
          out += '.*';
        }
      } else {
        out += '[^/]*';
      }
    } else if (ch === '?') {
      out += '[^/]';
    } else if (ch === '{') {
      const end = glob.indexOf('}', i);
      if (end === -1) {
        out += '\\{';
      } else {
        const alts = glob.slice(i + 1, end).split(',');
        out += '(?:' + alts.map((a) => globToRegexSource(a)).join('|') + ')';
        i = end;
      }
    } else if (ch === '[') {
      const end = glob.indexOf(']', i + 1);
      if (end === -1) {
        out += '\\[';
      } else {
        out += '[' + glob.slice(i + 1, end).replace(/\\/g, '\\\\') + ']';
        i = end;
      }
    } else if ('\\^$.|+()'.includes(ch)) {
      out += '\\' + ch;
    } else {
      out += ch;
    }
  }
  return out;
}

/** .editorconfig 规则匹配：不含 / 的模式匹配文件名，含 / 的按相对 .editorconfig 的路径匹配。 */
export function editorConfigSectionMatches(pattern: string, relPath: string): boolean {
  const pat = pattern.trim().replace(/^\.\//, '');
  if (!pat) return false;
  const target = pat.includes('/') ? relPath : relPath.slice(relPath.lastIndexOf('/') + 1);
  try {
    return new RegExp('^' + globToRegexSource(pat) + '$').test(target);
  } catch {
    return false;
  }
}

interface EditorConfigSection {
  pattern: string;
  eol: EolStyle | null;
}

function parseEditorConfig(text: string): { root: boolean; sections: EditorConfigSection[] } {
  let root = false;
  let seenSection = false;
  let current: EditorConfigSection | null = null;
  const sections: EditorConfigSection[] = [];
  for (const rawLine of stripBom(text).split(/\r\n|\r|\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith(';')) continue;
    const sec = line.match(/^\[(.+)\]$/);
    if (sec) {
      seenSection = true;
      current = { pattern: sec[1].trim(), eol: null };
      sections.push(current);
      continue;
    }
    const eq = line.search(/[=:]/);
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim().toLowerCase();
    const value = line.slice(eq + 1).trim();
    if (!seenSection) {
      if (key === 'root' && value.toLowerCase() === 'true') root = true;
      continue;
    }
    if (key === 'end_of_line' && current) {
      const eol = eolFromName(value);
      if (eol) current.eol = eol;
    }
  }
  return { root, sections };
}

/** 从 startDir 向上查找 .editorconfig，返回匹配 targetAbs 的 end_of_line；没有则为 null。 */
export function resolveEditorConfigEol(startDir: string, targetAbs: string): EolStyle | null {
  let dir = path.resolve(startDir);
  const chain: { dir: string; parsed: ReturnType<typeof parseEditorConfig> }[] = [];
  for (;;) {
    const candidate = path.join(dir, '.editorconfig');
    let raw: string | null = null;
    try {
      if (fs.statSync(candidate).isFile()) raw = fs.readFileSync(candidate, 'utf8');
    } catch {
      raw = null;
    }
    if (raw !== null) {
      const parsed = parseEditorConfig(raw);
      chain.push({ dir, parsed });
      if (parsed.root) break;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  let eol: EolStyle | null = null;
  // 由外层到内层依次应用，越近的 .editorconfig 优先级越高。
  for (let i = chain.length - 1; i >= 0; i--) {
    const { dir: ecDir, parsed } = chain[i];
    const rel = path.relative(ecDir, targetAbs).split(path.sep).join('/');
    if (!rel || rel.startsWith('..')) continue;
    for (const section of parsed.sections) {
      if (section.eol && editorConfigSectionMatches(section.pattern, rel)) eol = section.eol;
    }
  }
  return eol;
}

/** 采样同目录已有文本文件，按换行符出现次数取多数；没有可参考文件时为 null。 */
export function detectSiblingEol(dirAbs: string, maxFiles = 16): EolStyle | null {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dirAbs, { withFileTypes: true });
  } catch {
    return null;
  }
  const totals = { crlf: 0, lf: 0, cr: 0 };
  let sampled = 0;
  const files = entries.filter((e) => e.isFile()).sort((a, b) => a.name.localeCompare(b.name));
  for (const ent of files) {
    if (sampled >= maxFiles) break;
    if (ent.name === '.editorconfig') continue;
    const abs = path.join(dirAbs, ent.name);
    let buf: Buffer;
    try {
      const st = fs.statSync(abs);
      if (st.size === 0 || st.size > 256 * 1024) continue;
      buf = fs.readFileSync(abs);
    } catch {
      continue;
    }
    if (buf.includes(0)) continue;
    const det = detectEol(buf.toString('utf8'));
    if (!det.eol) continue;
    totals.crlf += det.counts.crlf;
    totals.lf += det.counts.lf;
    totals.cr += det.counts.cr;
    sampled++;
  }
  if (totals.crlf === 0 && totals.lf === 0 && totals.cr === 0) return null;
  if (totals.crlf > 0 && totals.crlf >= totals.lf && totals.crlf >= totals.cr) return '\r\n';
  if (totals.lf > 0 && totals.lf >= totals.cr) return '\n';
  return totals.cr > 0 ? '\r' : null;
}

/** 新文件/无换行可参考时的默认 EOL：.editorconfig → 同目录多数风格 → fallback。 */
export function resolveDefaultEol(dirAbs: string, targetAbs: string, fallback: EolStyle = DEFAULT_EOL): EolStyle {
  return resolveEditorConfigEol(dirAbs, targetAbs) ?? detectSiblingEol(dirAbs) ?? fallback;
}
