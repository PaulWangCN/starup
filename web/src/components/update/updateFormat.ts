/**
 * 更新中心展示层的轻量格式化工具（无第三方依赖、全部纯函数）。
 * 仅负责“好看地展示”，不参与任何更新状态判定。
 */

/** 字节数 → 人类可读大小（1024 进制）。无效值返回 '—'。 */
export function formatBytes(bytes?: number | null): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return '—';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  const digits = value >= 100 ? 0 : value >= 10 ? 1 : 2;
  return `${value.toFixed(digits)} ${units[unit]}`;
}

/** 下载速度；缺失或非正数时返回 null（界面据此隐藏速度项）。 */
export function formatSpeed(bytesPerSecond?: number | null): string | null {
  if (bytesPerSecond === null || bytesPerSecond === undefined || !Number.isFinite(bytesPerSecond) || bytesPerSecond <= 0) {
    return null;
  }
  return `${formatBytes(bytesPerSecond)}/s`;
}

/** 剩余时间；缺失、非正数或非有限值返回 null。 */
export function formatEta(seconds?: number | null): string | null {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds) || seconds <= 0) return null;
  if (seconds < 1) return '即将完成';
  if (seconds < 60) return `约 ${Math.ceil(seconds)} 秒`;
  if (seconds < 3600) {
    const m = Math.floor(seconds / 60);
    const s = Math.round(seconds % 60);
    return s > 0 ? `约 ${m} 分 ${s} 秒` : `约 ${m} 分钟`;
  }
  const h = Math.floor(seconds / 3600);
  const m = Math.round((seconds % 3600) / 60);
  return m > 0 ? `约 ${h} 小时 ${m} 分` : `约 ${h} 小时`;
}

/** 百分比收敛到 0..100 的有限数。 */
export function clampPercent(value?: number | null): number {
  if (value === null || value === undefined || !Number.isFinite(value)) return 0;
  return Math.min(100, Math.max(0, value));
}

const DATE_TIME_FMT = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric',
  month: 'long',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
});

const SHORT_DATE_FMT = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric',
  month: 'long',
  day: 'numeric',
});

function safeFormat(fmt: Intl.DateTimeFormat, value: Date): string | null {
  try {
    if (Number.isNaN(value.getTime())) return null;
    return fmt.format(value);
  } catch {
    return null;
  }
}

/** 发布时间（ISO 字符串）→ 「2026年12月26日」；无效返回 null。 */
export function formatReleaseDate(iso?: string | null): string | null {
  if (!iso) return null;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  return safeFormat(SHORT_DATE_FMT, date);
}

export interface CheckedAtText {
  /** 简短展示：刚刚 / N 分钟前 / N 小时前 / 月日 时:分 */
  short: string;
  /** 完整时间，用于 title 提示 */
  full: string | null;
}

/** 上次检查时间：近 24 小时用相对时间，更早用本地化日期。 */
export function formatCheckedAt(timestamp?: number | null, now: number = Date.now()): CheckedAtText | null {
  if (timestamp === null || timestamp === undefined || !Number.isFinite(timestamp) || timestamp <= 0) return null;
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return null;
  const full = safeFormat(DATE_TIME_FMT, date);
  const diffMs = Math.max(0, now - timestamp);
  const minutes = Math.floor(diffMs / 60000);
  if (minutes < 1) return { short: '刚刚', full };
  if (minutes < 60) return { short: `${minutes} 分钟前`, full };
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return { short: `${hours} 小时前`, full };
  return { short: safeFormat(SHORT_DATE_FMT, date) ?? '较早之前', full };
}

/** 平台标识 → 品牌名。 */
export function platformLabel(platform?: string | null): string {
  switch (platform) {
    case 'win32':
    case 'windows':
      return 'Windows';
    case 'darwin':
    case 'mac':
    case 'macos':
      return 'macOS';
    case 'linux':
      return 'Linux';
    default:
      return platform ? String(platform) : '桌面端';
  }
}

/** SHA-512 摘要只展示前 12 位，避免整串刷屏；过短则原样返回。 */
export function shortDigest(digest?: string | null): string | null {
  if (!digest) return null;
  const trimmed = String(digest).trim();
  if (!trimmed) return null;
  return trimmed.length > 12 ? `${trimmed.slice(0, 12)}…` : trimmed;
}

export type ReleaseNoteBlockKind = 'heading' | 'bullet' | 'text';

export interface ReleaseNoteBlock {
  kind: ReleaseNoteBlockKind;
  text: string;
}

const INLINE_LINK = /\[([^\]]*)\]\((?:[^()\s]+)\)/g;

/** 去掉行内 Markdown 记号（加粗、斜体、代码、链接、图片），只保留可读文本；不解析 HTML。 */
function stripInlineMarkdown(input: string): string {
  return input
    .replace(INLINE_LINK, '$1')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/`{1,3}([^`]*)`{1,3}/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/~~([^~]+)~~/g, '$1')
    .replace(/(^|[^*])\*([^*\n]+)\*/g, '$1$2')
    .replace(/(^|[^_])_([^_\n]+)_/g, '$1$2')
    .replace(/<[^>]+>/g, '')
    .trim();
}

/**
 * 轻量解析 GitHub Release 正文：识别标题、列表项与普通段落，去除 Markdown 记号。
 * 结果以纯文本块交给 React 渲染（绝不注入 HTML），最多保留 90 行。
 */
export function parseReleaseNotes(source?: string | null): ReleaseNoteBlock[] {
  if (!source || typeof source !== 'string') return [];
  const lines = source.replace(/\r\n?/g, '\n').split('\n');
  const blocks: ReleaseNoteBlock[] = [];
  let inCodeFence = false;
  for (const raw of lines) {
    const trimmed = raw.trim();
    if (/^```/.test(trimmed)) {
      inCodeFence = !inCodeFence;
      continue;
    }
    if (!trimmed) continue;
    if (!inCodeFence && /^([-*_])\1{2,}$/.test(trimmed.replace(/\s+/g, ''))) continue; // 分隔线
    if (!inCodeFence) {
      const heading = /^(#{1,6})\s+(.*)$/.exec(trimmed);
      if (heading) {
        const text = stripInlineMarkdown(heading[2].replace(/\s+#+\s*$/, ''));
        if (text) blocks.push({ kind: 'heading', text });
        continue;
      }
      const bullet = /^[-*+]\s+(?:\[[ xX]\]\s+)?(.*)$/.exec(trimmed);
      if (bullet) {
        const text = stripInlineMarkdown(bullet[1]);
        if (text) blocks.push({ kind: 'bullet', text });
        continue;
      }
    }
    const text = stripInlineMarkdown(trimmed.replace(/^>\s?/, ''));
    if (text) blocks.push({ kind: 'text', text });
    if (blocks.length >= 90) break;
  }
  return blocks;
}

/** 让原生链接在 Electron 中也能安全外开：target=_blank + rel=noreferrer。 */
export function isHttpUrl(value?: string | null): boolean {
  if (!value) return false;
  return /^https?:\/\//i.test(value.trim());
}
