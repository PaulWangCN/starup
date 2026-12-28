/**
 * 流式健康守卫（纯函数，离线可测）：
 *
 * 1. 工具参数重复退化检测：流式工具调用参数尾部窗口（默认 16384 字符）完整由一个周期
 *    ≤ 256 字符的重复单元构成时，判定为「工具参数输出重复退化」。模型在生成大段 JSON 参数时
 *    偶发陷入死循环，持续吐出同一个片段，直到耗尽输出预算；这里在流式过程中尽早发现并中止。
 * 2. SSE 行分类：区分 keepalive / 注释 / 空行 / 真实 data（以及 event:/id:/retry: 等其他行），
 *    供 LLMService 的空闲超时只在真实数据产出有效增量时重臂——只收到 keepalive 不能无限续命。
 */

/** 判定退化所需的尾部窗口长度（字符）。 */
export const STREAM_DEGENERATION_WINDOW_CHARS = 16384;
/** 退化重复单元允许的最大周期（字符）。 */
export const STREAM_DEGENERATION_MAX_PERIOD = 256;
/** 流式过程中两次检测之间至少需要新增的字符数（性能闸门）。 */
export const STREAM_DEGENERATION_CHECK_STEP_CHARS = 1024;
/** 退化错误文案中的固定标识，供上层识别。 */
export const TOOL_ARGUMENT_DEGENERATION_TAG = '工具参数输出重复退化';

export interface DegenerationDetectOptions {
  /** 尾部窗口长度（字符），默认 16384。 */
  windowChars?: number;
  /** 重复单元允许的最大周期（字符），默认 256。 */
  maxPeriod?: number;
}

export interface StreamDegenerationReport {
  degenerate: boolean;
  /** 检测到的最小重复周期（字符）；未命中时缺省。 */
  period?: number;
  /** 窗口内大约重复的次数（floor(window / period)）；未命中时缺省。 */
  repeats?: number;
  /** 重复单元的前缀预览（最多 32 字符）；未命中时缺省。 */
  unitPreview?: string;
}

const NOT_DEGENERATE: StreamDegenerationReport = Object.freeze({ degenerate: false });

function positiveInt(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return fallback;
  return Math.max(1, Math.floor(value));
}

/**
 * 纯函数：检测文本尾部窗口是否退化成了周期 ≤ maxPeriod 的重复序列。
 * 判定条件：text.length ≥ windowChars，且最后 windowChars 个字符存在周期 p（1 ≤ p ≤ maxPeriod），
 * 即对窗口内所有 i ≥ p 都有 w[i] === w[i - p]。
 * 用 KMP 前缀函数求窗口的最小周期：p = W - pi[W-1]，最小周期 ≤ maxPeriod 即命中。
 */
export function detectRepetitiveDegeneration(text: string, options: DegenerationDetectOptions = {}): StreamDegenerationReport {
  const windowChars = positiveInt(options.windowChars, STREAM_DEGENERATION_WINDOW_CHARS);
  const maxPeriod = positiveInt(options.maxPeriod, STREAM_DEGENERATION_MAX_PERIOD);
  if (typeof text !== 'string' || text.length < windowChars) return { ...NOT_DEGENERATE };
  const w = text.slice(-windowChars);
  const n = w.length;
  // KMP 前缀函数：pi[i] 为 w[0..i] 的最长真前缀=后缀长度。
  const pi = new Int32Array(n);
  for (let i = 1; i < n; i++) {
    let j = pi[i - 1];
    const c = w.charCodeAt(i);
    while (j > 0 && w.charCodeAt(j) !== c) j = pi[j - 1];
    if (w.charCodeAt(j) === c) j += 1;
    pi[i] = j;
  }
  const period = n - pi[n - 1];
  if (period < 1 || period > maxPeriod) return { ...NOT_DEGENERATE };
  return {
    degenerate: true,
    period,
    repeats: Math.floor(n / period),
    unitPreview: w.slice(0, Math.min(period, 32)),
  };
}

export interface StreamDegenerationGuardOptions extends DegenerationDetectOptions {
  /** 两次检测之间至少新增的字符数，默认 1024。 */
  checkStepChars?: number;
}

/**
 * 流式增量退化守卫：按块 append，仅在累计长度 ≥ 窗口且自上次检测后新增 ≥ checkStep 字符时检测；
 * 流结束时用 finish() 补检尚未覆盖的尾部，避免漏掉刚好在结束时才成形的退化。
 * 内部只保留尾部窗口所需的字符，内存占用与总输出长度无关。
 */
export class StreamDegenerationGuard {
  private readonly windowChars: number;
  private readonly maxPeriod: number;
  private readonly checkStep: number;
  private tail = '';
  private total = 0;
  private sinceCheck = 0;
  private checkedAtTotal = 0;

  constructor(options: StreamDegenerationGuardOptions = {}) {
    this.windowChars = positiveInt(options.windowChars, STREAM_DEGENERATION_WINDOW_CHARS);
    this.maxPeriod = positiveInt(options.maxPeriod, STREAM_DEGENERATION_MAX_PERIOD);
    this.checkStep = positiveInt(options.checkStepChars, STREAM_DEGENERATION_CHECK_STEP_CHARS);
  }

  /** 已累计的字符总数。 */
  get length(): number {
    return this.total;
  }

  /** 追加增量文本；命中退化时返回报告，否则返回 null。 */
  append(chunk: string): StreamDegenerationReport | null {
    if (!chunk) return null;
    this.total += chunk.length;
    this.sinceCheck += chunk.length;
    const combined = this.tail + chunk;
    this.tail = combined.length > this.windowChars ? combined.slice(-this.windowChars) : combined;
    if (this.total < this.windowChars || this.sinceCheck < this.checkStep) return null;
    return this.runCheck();
  }

  /** 流结束时补检一次；本轮已检测过则返回 null。 */
  finish(): StreamDegenerationReport | null {
    if (this.total < this.windowChars) return null;
    if (this.checkedAtTotal === this.total) return null;
    return this.runCheck();
  }

  private runCheck(): StreamDegenerationReport | null {
    this.sinceCheck = 0;
    this.checkedAtTotal = this.total;
    const report = detectRepetitiveDegeneration(this.tail, {
      windowChars: this.windowChars,
      maxPeriod: this.maxPeriod,
    });
    return report.degenerate ? report : null;
  }
}

/** 工具参数退化的明确错误文案（包含固定标识，便于上层与用户识别）。 */
export function formatToolArgumentDegenerationError(label: string, report: StreamDegenerationReport): string {
  const period = report.period ?? 0;
  const repeats = report.repeats ?? 0;
  const preview = report.unitPreview ? `，重复单元示例 ${JSON.stringify(report.unitPreview)}` : '';
  return (
    `${label} Stream API error: ${TOOL_ARGUMENT_DEGENERATION_TAG}` +
    `（检测到周期 ${period} 字符的重复单元连续重复约 ${repeats} 次${preview}），已中止当前流`
  );
}

// ---------------------------------------------------------------------------
// SSE 行分类
// ---------------------------------------------------------------------------

export type SseLineKind = 'data' | 'keepalive' | 'comment' | 'blank' | 'other';

export interface SseLineClassification {
  kind: SseLineKind;
  /** kind === 'data' 时的 payload（已去掉 `data:` 前缀与可选的一个前导空格）。 */
  data?: string;
  /** kind === 'comment' / 'keepalive' 时的注释正文。 */
  comment?: string;
}

const KEEPALIVE_COMMENT = /^(?:keep[\s_-]?alive|keepalive|ping|pong|heartbeat|hb|noop|no-?op)?$/i;

/**
 * 纯函数：对一行 SSE 文本分类。
 * - 空行 / 仅空白的 `data:` → blank（不携带有效数据，不重臂）
 * - `:` 开头的注释行：内容为空或 keepalive/ping/heartbeat 等 → keepalive；其他 → comment
 * - `data:` 且 payload 非空 → data
 * - `event:` / `id:` / `retry:` 等字段行 → other
 */
export function classifySseLine(rawLine: string): SseLineClassification {
  const line = typeof rawLine === 'string' ? rawLine.replace(/[\r\n]+$/, '') : '';
  if (!line.trim()) return { kind: 'blank' };
  if (line.startsWith(':')) {
    const comment = line.slice(1).trim();
    return { kind: KEEPALIVE_COMMENT.test(comment) ? 'keepalive' : 'comment', comment };
  }
  if (line.startsWith('data:')) {
    const payload = line.slice(5).replace(/^ /, '');
    if (!payload.trim()) return { kind: 'blank' };
    return { kind: 'data', data: payload };
  }
  return { kind: 'other' };
}

/** 该行是否为携带非空 payload 的真实 SSE data 行（keepalive / 注释 / 空行均返回 false）。 */
export function isRealSseDataLine(rawLine: string): boolean {
  return classifySseLine(rawLine).kind === 'data';
}
