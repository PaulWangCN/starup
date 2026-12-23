// 代码图谱页共用的格式化与语言映射工具（纯函数，无副作用）。

export function fmtInt(n: number | null | undefined): string {
  if (!Number.isFinite(Number(n))) return '0';
  return Math.round(Number(n)).toLocaleString('zh-CN');
}

/** 大数字紧凑展示：1.2 万 / 3.4 亿，其余按千分位。 */
export function fmtBig(n: number | null | undefined): string {
  const v = Number.isFinite(Number(n)) ? Number(n) : 0;
  if (v >= 1e8) return `${(v / 1e8).toFixed(v >= 1e10 ? 0 : 1)} 亿`;
  if (v >= 1e5) return `${(v / 1e4).toFixed(v >= 1e7 ? 0 : 1)} 万`;
  return Math.round(v).toLocaleString('zh-CN');
}

export function fmtBytes(n: number | null | undefined): string {
  const v = Number.isFinite(Number(n)) ? Math.max(0, Number(n)) : 0;
  if (v < 1024) return `${Math.round(v)} B`;
  if (v < 1024 * 1024) return `${(v / 1024).toFixed(v < 10 * 1024 ? 1 : 0)} KB`;
  if (v < 1024 * 1024 * 1024) return `${(v / 1024 / 1024).toFixed(v < 10 * 1024 * 1024 ? 1 : 0)} MB`;
  return `${(v / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

export function fmtScore(score: number | null | undefined): string {
  const v = Number.isFinite(Number(score)) ? Number(score) : 0;
  if (Math.abs(v) >= 1000) return fmtInt(v);
  if (Math.abs(v) >= 10) return v.toFixed(1);
  if (Math.abs(v) >= 0.01 || v === 0) return v.toFixed(2);
  return v.toFixed(3);
}

/** 解析后端返回的时间字段（ISO 字符串或毫秒/秒时间戳），无效返回 null。 */
export function parseTime(value: string | number | null | undefined): Date | null {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0) return null;
    const ms = value < 1e12 ? value * 1000 : value;
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  const raw = value.trim();
  if (!raw) return null;
  // 纯数字字符串按时间戳处理
  if (/^\d{10,13}$/.test(raw)) {
    const num = Number(raw);
    const d = new Date(num < 1e12 ? num * 1000 : num);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  const d = new Date(raw);
  return Number.isNaN(d.getTime()) ? null : d;
}

const pad2 = (n: number) => String(n).padStart(2, '0');

/** 紧凑时间：今天只显示 HH:mm，今年显示 MM-DD HH:mm，跨年带年份。 */
export function fmtTime(value: string | number | null | undefined, fallback = '—'): string {
  const d = parseTime(value);
  if (!d) return fallback;
  const now = new Date();
  const hm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  if (d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate()) return `今天 ${hm}`;
  if (d.getFullYear() === now.getFullYear()) return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${hm}`;
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${hm}`;
}

export function fullTime(value: string | number | null | undefined): string {
  const d = parseTime(value);
  return d ? d.toLocaleString('zh-CN', { hour12: false }) : '—';
}

/** 相对时间：刚刚 / N 分钟前 / N 小时前 / N 天前，超过 7 天回落为紧凑时间。 */
export function timeAgo(value: string | number | null | undefined, fallback = '—'): string {
  const d = parseTime(value);
  if (!d) return fallback;
  const diff = Date.now() - d.getTime();
  if (diff < 0) return fmtTime(value, fallback);
  const sec = Math.floor(diff / 1000);
  if (sec < 45) return '刚刚';
  const min = Math.floor(sec / 60);
  if (min < 60) return `${Math.max(1, min)} 分钟前`;
  const hour = Math.floor(min / 60);
  if (hour < 24) return `${hour} 小时前`;
  const day = Math.floor(hour / 24);
  if (day <= 7) return `${day} 天前`;
  return fmtTime(value, fallback);
}

// ---------- 语言色板映射（颜色由 codegraph.css 中的 --cg-lang 按主题提供） ----------

export type LangKey =
  | 'ts'
  | 'js'
  | 'py'
  | 'go'
  | 'rs'
  | 'java'
  | 'kotlin'
  | 'c'
  | 'cpp'
  | 'cs'
  | 'rb'
  | 'php'
  | 'swift'
  | 'css'
  | 'html'
  | 'json'
  | 'yaml'
  | 'md'
  | 'sh'
  | 'sql'
  | 'other';

const LANG_KEY_MAP: Record<string, LangKey> = {
  ts: 'ts',
  tsx: 'ts',
  typescript: 'ts',
  mts: 'ts',
  cts: 'ts',
  js: 'js',
  jsx: 'js',
  javascript: 'js',
  mjs: 'js',
  cjs: 'js',
  py: 'py',
  python: 'py',
  go: 'go',
  golang: 'go',
  rs: 'rs',
  rust: 'rs',
  java: 'java',
  kt: 'kotlin',
  kts: 'kotlin',
  kotlin: 'kotlin',
  c: 'c',
  h: 'c',
  cpp: 'cpp',
  'c++': 'cpp',
  cc: 'cpp',
  cxx: 'cpp',
  hpp: 'cpp',
  hh: 'cpp',
  cs: 'cs',
  csharp: 'cs',
  'c#': 'cs',
  rb: 'rb',
  ruby: 'rb',
  php: 'php',
  swift: 'swift',
  css: 'css',
  scss: 'css',
  sass: 'css',
  less: 'css',
  html: 'html',
  htm: 'html',
  vue: 'html',
  svelte: 'html',
  astro: 'html',
  json: 'json',
  jsonc: 'json',
  json5: 'json',
  yaml: 'yaml',
  yml: 'yaml',
  toml: 'yaml',
  xml: 'yaml',
  ini: 'yaml',
  md: 'md',
  mdx: 'md',
  markdown: 'md',
  sh: 'sh',
  bash: 'sh',
  zsh: 'sh',
  shell: 'sh',
  ps1: 'sh',
  powershell: 'sh',
  bat: 'sh',
  sql: 'sql',
  graphql: 'sql',
  gql: 'sql',
};

const LANG_LABEL_MAP: Record<string, string> = {
  ts: 'TypeScript',
  tsx: 'TypeScript',
  typescript: 'TypeScript',
  js: 'JavaScript',
  jsx: 'JavaScript',
  javascript: 'JavaScript',
  mjs: 'JavaScript',
  cjs: 'JavaScript',
  py: 'Python',
  python: 'Python',
  go: 'Go',
  golang: 'Go',
  rs: 'Rust',
  rust: 'Rust',
  java: 'Java',
  kt: 'Kotlin',
  kotlin: 'Kotlin',
  c: 'C',
  h: 'C',
  cpp: 'C++',
  'c++': 'C++',
  cc: 'C++',
  hpp: 'C++',
  cs: 'C#',
  csharp: 'C#',
  rb: 'Ruby',
  ruby: 'Ruby',
  php: 'PHP',
  swift: 'Swift',
  css: 'CSS',
  scss: 'SCSS',
  sass: 'Sass',
  less: 'Less',
  html: 'HTML',
  htm: 'HTML',
  vue: 'Vue',
  svelte: 'Svelte',
  astro: 'Astro',
  json: 'JSON',
  jsonc: 'JSONC',
  yaml: 'YAML',
  yml: 'YAML',
  toml: 'TOML',
  xml: 'XML',
  md: 'Markdown',
  mdx: 'MDX',
  markdown: 'Markdown',
  sh: 'Shell',
  bash: 'Shell',
  zsh: 'Shell',
  ps1: 'PowerShell',
  sql: 'SQL',
  graphql: 'GraphQL',
  gql: 'GraphQL',
};

export function langKey(language: string | null | undefined): LangKey {
  const raw = String(language ?? '').trim().toLowerCase();
  return LANG_KEY_MAP[raw] ?? 'other';
}

export function langClass(language: string | null | undefined): string {
  return `cg-lang-${langKey(language)}`;
}

export function languageLabel(language: string | null | undefined): string {
  const raw = String(language ?? '').trim();
  if (!raw) return 'Other';
  return LANG_LABEL_MAP[raw.toLowerCase()] ?? raw;
}
