/**
 * 输入框粘贴长文本 → 文本文件附件：前后端共用的纯逻辑与常量（无运行期依赖、不使用 DOM/Node API）。
 */

/** 单条消息附件总数上限（图片 + 文本文件共用）。 */
export const MAX_ATTACHMENTS_PER_MESSAGE = 6;
/** 单个文本附件字节上限（UTF-8 编码后）。 */
export const MAX_TEXT_ATTACHMENT_BYTES = 256 * 1024;
/** 注入模型上下文时单个文本附件的最大字符数，超出截断并注明。 */
export const MAX_TEXT_ATTACHMENT_INJECT_CHARS = 100_000;
/** 粘贴纯文本超过该字符数即转为文本文件附件。 */
export const PASTE_FILE_CHAR_THRESHOLD = 1500;
/** 粘贴纯文本超过该行数即转为文本文件附件。 */
export const PASTE_FILE_LINE_THRESHOLD = 15;
/** 默认文件名前缀（`粘贴文本-YYYYMMDD-HHmmss.txt`）。 */
export const PASTED_TEXT_NAME_PREFIX = '粘贴文本';

export function normalizeNewlines(text: string): string {
  return text.replace(/\r\n?/g, '\n');
}

/** 统计行数：统一换行后，末尾单个换行不算额外一行。 */
export function countPastedTextLines(text: string): number {
  if (!text) return 0;
  let normalized = normalizeNewlines(text);
  if (normalized.endsWith('\n')) normalized = normalized.slice(0, -1);
  if (!normalized) return 0;
  return normalized.split('\n').length;
}

/** 粘贴的纯文本是否应转为文本文件附件（超过字符数阈值或行数阈值）。 */
export function shouldConvertPastedTextToFile(text: string): boolean {
  if (!text || !text.trim()) return false;
  return text.length > PASTE_FILE_CHAR_THRESHOLD || countPastedTextLines(text) > PASTE_FILE_LINE_THRESHOLD;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/** 生成 `粘贴文本-YYYYMMDD-HHmmss.txt`；与已有文件名冲突（不区分大小写）时追加 `-2`、`-3`… */
export function makePastedTextFileName(now: Date = new Date(), existingNames: readonly string[] = []): string {
  const stamp = `${now.getFullYear()}${pad2(now.getMonth() + 1)}${pad2(now.getDate())}-${pad2(now.getHours())}${pad2(now.getMinutes())}${pad2(now.getSeconds())}`;
  const base = `${PASTED_TEXT_NAME_PREFIX}-${stamp}`;
  const taken = new Set(existingNames.map((name) => name.trim().toLowerCase()));
  let candidate = `${base}.txt`;
  let index = 2;
  while (taken.has(candidate.toLowerCase())) {
    candidate = `${base}-${index}.txt`;
    index += 1;
  }
  return candidate;
}

/** 生成注入模型上下文的文本附件块（内容过长时截断并注明总字符数）。 */
export function formatTextAttachmentBlock(name: string, content: string): string {
  const label = name.trim() || '文本附件';
  const full = normalizeNewlines(content);
  const truncated = full.length > MAX_TEXT_ATTACHMENT_INJECT_CHARS;
  const shown = truncated ? full.slice(0, MAX_TEXT_ATTACHMENT_INJECT_CHARS) : full;
  const suffix = truncated ? `\n…（附件内容过长，已截断；原文共 ${full.length} 字符）` : '';
  return `[文本附件：${label}]\n${shown}${suffix}\n[/文本附件：${label}]`;
}

/** 文本附件内容缺失时的占位块。 */
export function missingTextAttachmentBlock(name: string): string {
  const label = name.trim() || '文本附件';
  return `[文本附件：${label}（内容不可用或已丢失）]`;
}
