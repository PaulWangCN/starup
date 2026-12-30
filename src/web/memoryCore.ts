/**
 * 长期记忆纯逻辑内核（不依赖 store / 数据库），语义对齐 DSH 参考插件 icex-dsh-memory：
 * - 一条记忆一个自包含事实，单条上限 200 字；
 * - 词面 token 集合（英文数字整词 + 中文单字/二元组）Jaccard 相似度去重；
 * - 检索按「整句字面命中 +4、每个 token 命中 +1」排序，不做向量检索、不调用模型；
 * - 用户消息命中触发词时只捕获为候选，由模型在后续会话 judge，24 小时后未反对才并入正式记忆。
 *
 * 该文件只放纯函数与常量，便于单测与复用（policy / runner / memory 服务都会引用）。
 */

import { createHash } from 'node:crypto';

export const MEMORY_MAX_TEXT = 200;
/** 与已有正式记忆相似度 ≥ 该值时拒绝重复添加。 */
export const MEMORY_DEDUPE_SIMILARITY = 0.85;
/** 新添加正式记忆后，丢弃与该事实相似度 ≥ 该值的待处理候选。 */
export const MEMORY_CANDIDATE_DROP_SIMILARITY = 0.6;
/** 候选队列上限（超出时丢弃最旧的待处理候选）。 */
export const MEMORY_CANDIDATE_MAX = 50;
/** 候选超过该时间仍未处理则过期。 */
export const MEMORY_CANDIDATE_TTL_MS = 14 * 24 * 60 * 60 * 1000;
/** 模型给出 verdict 后，超过该时间无人反对（用户未覆盖）才自动生效。 */
export const MEMORY_CANDIDATE_AUTO_APPLY_MS = 24 * 60 * 60 * 1000;
/** 定期整理间隔与单分组上限：超出的最旧记忆只归档、不物理删除。 */
export const MEMORY_CONSOLIDATE_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000;
export const MEMORY_MAX_ENTRIES = 60;
/** 注入摘要默认预算（字符）：全局 / 项目分组各自独立预算。 */
export const MEMORY_BUDGET_GLOBAL = 1400;
export const MEMORY_BUDGET_PROJECT = 1200;
export const MEMORY_TAKE_GLOBAL = 16;
export const MEMORY_TAKE_PROJECT = 12;
/** 用户消息长度超过该值时不做候选捕获（多半是粘贴的日志/代码）。 */
export const MEMORY_CANDIDATE_MAX_SOURCE_LENGTH = 400;

/** 只读子代理 / 咨询允许的 memory 工具动作（其余动作写入长期记忆，必须由主 Agent 完成）。 */
export const MEMORY_READONLY_ACTIONS: ReadonlySet<string> = new Set(['search', 'list', 'candidates']);

const SECRET_RE =
  /(sk-[A-Za-z0-9]{8,}|gh[pousr]_[A-Za-z0-9]{8,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{12,}|-----BEGIN [A-Z ]*PRIVATE KEY|(?:password|passwd|api[_-]?key|access[_-]?token|auth[_-]?token|secret|密码|口令|令牌)\s*[:=：]\s*\S{4,})/i;

const DURABLE_TRIGGER_RE =
  /(记住|记得|以后|今后|下次|别再|不要|必须|约定|标准|规则|偏好|总是|每次|永远|千万|always|never|remember|from now on)/iu;

/** 疑似密钥/口令/令牌：拒绝写入长期记忆。 */
export function looksSecret(text: string): boolean {
  return SECRET_RE.test(String(text || ''));
}

/** 用户消息是否包含「值得长期记住」的信号词。 */
export function looksDurable(text: string): boolean {
  return DURABLE_TRIGGER_RE.test(String(text || ''));
}

/**
 * Token 集合：按非字母数字/中文切分；纯字母数字片段保留整词；
 * 其余片段（中文）加入单字与相邻二元组。与参考插件 `tokens()` 一致。
 */
export function memoryTokens(text: string): Set<string> {
  const out = new Set<string>();
  for (const part of String(text || '')
    .toLowerCase()
    .split(/[^a-z0-9\u4e00-\u9fff]+/u)) {
    if (part === '') continue;
    if (/^[a-z0-9]+$/.test(part)) {
      out.add(part);
      continue;
    }
    const chars = Array.from(part);
    for (const ch of chars) out.add(ch);
    for (let i = 0; i + 1 < chars.length; i += 1) out.add(chars[i] + chars[i + 1]);
  }
  return out;
}

/** 两条事实的词面 Jaccard 相似度（0–1）。 */
export function memorySimilarity(left: string, right: string): number {
  const a = memoryTokens(left);
  const b = memoryTokens(right);
  if (a.size === 0 || b.size === 0) return 0;
  let shared = 0;
  for (const token of a) if (b.has(token)) shared += 1;
  return shared / (a.size + b.size - shared);
}

/**
 * 按查询给条目排序并截断：
 * - 空查询：保持传入顺序（调用方保证新→旧），取前 limit 条；
 * - 非空查询：整句字面命中 +4，每个命中 token +1；0 分过滤掉；同分保持传入顺序（新→旧）。
 */
export function rankMemoryEntries<T>(
  entries: T[],
  query: string,
  opts: { limit?: number; text?: (entry: T) => string } = {}
): T[] {
  const limit = opts.limit && opts.limit > 0 ? Math.floor(opts.limit) : entries.length;
  const textOf = opts.text ?? ((entry: T) => String((entry as any)?.content ?? (entry as any)?.text ?? ''));
  const literal = String(query ?? '').trim().toLowerCase();
  const needle = memoryTokens(query ?? '');
  const scored = entries.map((entry, index) => {
    const text = textOf(entry);
    const lower = text.toLowerCase();
    let score = literal !== '' && lower.includes(literal) ? 4 : 0;
    if (needle.size > 0) {
      for (const token of memoryTokens(text)) if (needle.has(token)) score += 1;
    }
    return { entry, score, index };
  });
  // 与参考插件一致：空查询（无 token）不过滤；同分时后出现的条目优先（调用方按新→旧传入，即新的优先）。
  const hits = needle.size === 0 ? scored : scored.filter((hit) => hit.score > 0);
  hits.sort((a, b) => b.score - a.score || b.index - a.index);
  return hits.slice(0, limit).map((hit) => hit.entry);
}

/** 规整为单行事实：折叠空白并 trim（保持注入/展示为一行一条）。 */
export function normalizeMemoryText(raw: unknown): string {
  return String(raw ?? '')
    .replace(/\s+/g, ' ')
    .trim();
}

export interface MemoryTextCheck {
  ok: boolean;
  text: string;
  reason?: string;
}

/** 校验一条待写入事实：非空、≤200 字、不含疑似密钥。 */
export function checkMemoryText(raw: unknown): MemoryTextCheck {
  const text = normalizeMemoryText(raw);
  if (!text) return { ok: false, text, reason: '记忆内容不能为空' };
  if (text.length > MEMORY_MAX_TEXT) {
    return { ok: false, text, reason: `单条记忆最多 ${MEMORY_MAX_TEXT} 字（当前 ${text.length} 字），请拆成多条或精简后再写入` };
  }
  if (looksSecret(text)) {
    return { ok: false, text, reason: '内容疑似包含密钥/密码/令牌等敏感信息，已拒绝写入长期记忆' };
  }
  return { ok: true, text };
}

export interface CandidateCaptureResult {
  /** 捕获到的候选文本（截断到 200 字）；不满足条件时为 null。 */
  text: string | null;
  reason?: 'empty' | 'too_long' | 'no_trigger' | 'system_context';
}

/**
 * 从一条用户消息里判断是否值得作为候选记忆：
 * 跳过系统上下文（`<` 开头且含 system-reminder）、空消息、过长消息（>400）以及没有触发词的消息；
 * 命中时截取规整后文本的前 200 字。
 */
export function captureCandidateText(userText: unknown): CandidateCaptureResult {
  const raw = String(userText ?? '').trim();
  if (!raw) return { text: null, reason: 'empty' };
  if (raw.startsWith('<') && raw.includes('system-reminder')) {
    return { text: null, reason: 'system_context' };
  }
  const normalized = normalizeMemoryText(raw);
  if (normalized.length > MEMORY_CANDIDATE_MAX_SOURCE_LENGTH) return { text: null, reason: 'too_long' };
  if (!looksDurable(normalized)) return { text: null, reason: 'no_trigger' };
  return { text: normalized.slice(0, MEMORY_MAX_TEXT) };
}

/**
 * 把一条用户消息 / 任务描述拆句后逐句判定候选（避免长文本整段被丢弃）：
 * - 先按换行、再按 。！？!?；; 分句；跳过以 `<` 开头且含 system-reminder 的系统上下文（含其块内后续行）；
 * - 每句规整空白后必须命中 looksDurable 触发词；
 * - 单句 ≤ MEMORY_CANDIDATE_MAX_SOURCE_LENGTH(400) 命中则截取前 200 字；
 *   超长单句若命中触发词同样截取前 200 字（不因整段过长整体丢弃），否则跳过；
 * - 返回按出现顺序去重后的 text 数组（每条 ≤ MEMORY_MAX_TEXT）。
 */
export function captureCandidateTexts(userText: unknown): string[] {
  const raw = String(userText ?? '');
  if (!raw.trim()) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  const pushSentence = (sentence: string): void => {
    const normalized = normalizeMemoryText(sentence);
    if (!normalized) return;
    if (normalized.startsWith('<') && normalized.includes('system-reminder')) return;
    if (!looksDurable(normalized)) return;
    const text = normalized.slice(0, MEMORY_MAX_TEXT);
    if (!text || seen.has(text)) return;
    seen.add(text);
    out.push(text);
  };
  let inReminder = false;
  for (const line of raw.split(/\r?\n/)) {
    const trimmedLine = line.trim();
    if (!trimmedLine) continue;
    if (inReminder) {
      if (/<\/system-reminder\s*>/i.test(trimmedLine)) inReminder = false;
      continue;
    }
    if (trimmedLine.startsWith('<') && /system-reminder/i.test(trimmedLine)) {
      // 同一行内闭合（或自闭合）的系统上下文块不影响后续行；否则进入跳过状态直到块结束。
      const closedSameLine = /<\/system-reminder\s*>/i.test(trimmedLine) || /<system-reminder[^>]*\/\s*>/i.test(trimmedLine);
      inReminder = !closedSameLine;
      continue;
    }
    const sentences = trimmedLine.match(/[^。！？!?；;]+[。！？!?；;]*/g) ?? [trimmedLine];
    for (const sentence of sentences) pushSentence(sentence);
  }
  return out;
}

/** YYYY-MM-DD（UTC），用于摘要行与归档展示。 */
export function memoryDate(ms: number): string {
  try {
    return new Date(ms).toISOString().slice(0, 10);
  } catch {
    return '';
  }
}

/** 稳定短 id：6 位十六进制，取 sha256(seed) 前 6 位（与参考插件 `id = sha256(text + '\\0' + at).slice(0, 6)` 同构）。 */
export function shortMemoryId(seed: string): string {
  return createHash('sha256').update(String(seed ?? '')).digest('hex').slice(0, 6);
}
