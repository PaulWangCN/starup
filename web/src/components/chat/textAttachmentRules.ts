/**
 * 文本文件附件校验纯函数（无 React/DOM 依赖，可独立单测）。
 * 文案与 Composer 的「+ → 文本文件」添加流程逐字一致。
 */

/** 计算字符串 UTF-8 字节数的函数（由调用方注入，保持本模块无 DOM/Node API 依赖）。 */
export type Utf8ByteLength = (text: string) => number;

/** 附件总数已达上限时返回错误文案，否则 null。 */
export function attachmentLimitError(total: number, max: number): string | null {
  return total >= max ? `最多添加 ${max} 个附件` : null;
}

/** 原始文件体积（字节）超过上限时返回错误文案，否则 null。 */
export function validateTextAttachmentSize(name: string, size: number, maxBytes: number): string | null {
  return size > maxBytes ? `${name} 超过 ${Math.floor(maxBytes / 1024)}KB 文本附件上限` : null;
}

/**
 * 校验读成文本后的附件内容：按序检查 NUL 字节（非文本）→ 空白（空内容）→ UTF-8 字节超限，
 * 返回首个命中的错误文案；全部通过返回 null。
 */
export function validateTextAttachmentText(
  name: string,
  text: string,
  maxBytes: number,
  utf8ByteLength: Utf8ByteLength,
): string | null {
  // 含 NUL 字节视为二进制/非文本文件；与后端文本附件校验保持一致。
  if (text.includes('\u0000')) return `${name} 不是文本文件（包含 NUL 字节），未添加`;
  if (!text.trim()) return `${name} 内容为空，未添加`;
  if (utf8ByteLength(text) > maxBytes) return `${name} 超过 ${Math.floor(maxBytes / 1024)}KB 文本附件上限`;
  return null;
}
