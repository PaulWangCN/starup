/**
 * 运行期工具调用守卫（重复调用检测 / 熔断）。
 *
 * 设计目标：把「模型陷入死循环、用完全相同的参数反复调用同一个工具」从
 * 无限重试变成可观测、可收敛的失败：
 * - 指纹 = 工具名 + 规范化后的参数 JSON（对象键排序；数组保持顺序）。
 * - 同一指纹在单次 run 内累计出现（不因中间调用了别的工具而清零）：
 *     · 第 1 ~ warnAt-1 次：正常执行（默认允许同一命令跑 2 次）；
 *     · 第 warnAt 次起：不再执行，返回纠正性提示要求模型换策略或总结阻塞；
 *     · 第 terminateAt 次：终止本轮 run 并标记失败。
 * - 不同参数即不同指纹，合法轮询 / 多次测试通常参数会变化，不受影响。
 * - 计数完全基于参数与工具名，与工具成功或失败无关，因此「同一工具反复失败且参数相同」同样被覆盖。
 *
 * 本模块为纯逻辑（无 IO、无依赖），供 runner 集成与单测直接使用。
 */

/** 设置项的 key：值为 JSON（如 {"warnAt":3,"terminateAt":5}），或纯数字表示 terminateAt。 */
export const RUN_GUARD_SETTING_KEY = 'loop_guard';

/** 默认阈值：第 3 次相同调用开始拦截，第 5 次相同调用仍未收敛则熔断本轮。 */
export const RUN_GUARD_DEFAULTS: Readonly<RunGuardConfig> = Object.freeze({
  warnAt: 3,
  terminateAt: 5,
});

export const RUN_GUARD_HARD_LIMITS = Object.freeze({
  minWarnAt: 1,
  minTerminateAt: 2,
  maxTerminateAt: 50,
});

export interface RunGuardConfig {
  /** 同一指纹第几次出现时开始拦截（默认 3）。 */
  warnAt: number;
  /** 同一指纹第几次出现时终止本轮 run（默认 5）。 */
  terminateAt: number;
}

export type RunGuardDecision =
  | { action: 'execute'; fingerprint: string; toolName: string; count: number }
  | {
      action: 'block';
      fingerprint: string;
      toolName: string;
      count: number;
      /** 追加给模型作为该次工具结果的纠正性提示。 */
      message: string;
    }
  | {
      action: 'terminate';
      fingerprint: string;
      toolName: string;
      count: number;
      /** 终止本轮 run 的明确错误信息。 */
      message: string;
    };

export interface RunGuardSnapshot {
  version: 1;
  counts: Record<string, number>;
}

function clampInt(value: unknown, fallback: number): number {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN;
  if (!Number.isFinite(n)) return fallback;
  return Math.floor(n);
}

/**
 * 解析设置项 `loop_guard`（字符串 JSON / 数字字符串 / 对象 / 空）为阈值配置。
 * 规则集中在此，越界或非法值回退默认，并保证 warnAt < terminateAt。
 */
export function resolveRunGuardConfig(raw?: unknown): RunGuardConfig {
  const fallback = RUN_GUARD_DEFAULTS;
  let input: any = raw;
  if (typeof raw === 'string') {
    const text = raw.trim();
    if (!text) return { ...fallback };
    try {
      input = JSON.parse(text);
    } catch {
      input = /^\d+$/.test(text) ? Number(text) : null;
    }
  }
  let warnAt = fallback.warnAt;
  let terminateAt = fallback.terminateAt;
  if (typeof input === 'number') {
    terminateAt = clampInt(input, fallback.terminateAt);
  } else if (input && typeof input === 'object') {
    if (input.terminateAt !== undefined) terminateAt = clampInt(input.terminateAt, fallback.terminateAt);
    else if (input.maxRepeats !== undefined) terminateAt = clampInt(input.maxRepeats, fallback.terminateAt);
    if (input.warnAt !== undefined) warnAt = clampInt(input.warnAt, fallback.warnAt);
    else if (input.warn !== undefined) warnAt = clampInt(input.warn, fallback.warnAt);
  }
  terminateAt = Math.min(RUN_GUARD_HARD_LIMITS.maxTerminateAt, Math.max(RUN_GUARD_HARD_LIMITS.minTerminateAt, terminateAt));
  warnAt = Math.max(RUN_GUARD_HARD_LIMITS.minWarnAt, warnAt);
  if (warnAt >= terminateAt) warnAt = Math.max(RUN_GUARD_HARD_LIMITS.minWarnAt, terminateAt - 1);
  return { warnAt, terminateAt };
}

function canonicalize(value: any): string {
  if (value === null || typeof value !== 'object') {
    const out = JSON.stringify(value);
    return out === undefined ? 'null' : out;
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalize(item)).join(',')}]`;
  }
  const keys = Object.keys(value)
    .filter((k) => value[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalize(value[k])}`).join(',')}}`;
}

/**
 * 规范化工具参数：JSON 字符串先解析再按对象键排序序列化；非法 JSON 退化为去首尾空白的原文。
 * 这样 `{"b":2,"a":1}` 与 `{"a":1,"b":2}` 得到同一指纹，而语义不同的参数不会误合并。
 */
export function normalizeToolArguments(raw: unknown): string {
  let parsed: any = raw;
  if (typeof raw === 'string') {
    const text = raw.trim();
    if (!text) return '{}';
    try {
      parsed = JSON.parse(text);
    } catch {
      return text;
    }
  } else if (raw === undefined) {
    return '{}';
  }
  try {
    return canonicalize(parsed);
  } catch {
    return String(raw);
  }
}

/** 工具调用指纹：工具名 + 规范化参数 JSON。 */
export function toolCallFingerprint(toolName: string, rawArguments: unknown): string {
  return `${String(toolName || 'unknown')}\u0000${normalizeToolArguments(rawArguments)}`;
}

function buildBlockMessage(toolName: string, count: number, config: RunGuardConfig): string {
  return [
    `[运行守卫] 检测到重复调用：工具「${toolName}」以完全相同的参数已累计出现 ${count} 次，本次不再执行（第 ${config.warnAt} 次起拦截，第 ${config.terminateAt} 次将终止本轮）。`,
    '请立即改变策略：先阅读上一次的结果或错误信息，调整参数、换用其他工具或缩小范围；如果确实无法继续，请直接向用户说明当前阻塞、已尝试的方案和下一步建议。',
    `不要再用完全相同的参数调用「${toolName}」。`,
  ].join('\n');
}

function buildTerminateMessage(toolName: string, count: number, config: RunGuardConfig): string {
  return [
    `检测到循环式重复调用：工具「${toolName}」以完全相同的参数已累计出现 ${count} 次（达到熔断阈值 ${config.terminateAt} 次），本轮运行已终止。`,
    '请向用户总结：已完成的部分、当前阻塞原因、已尝试的方案与下一步建议。',
  ].join('\n');
}

/**
 * 单次 run 的工具调用守卫。每次 run 新建一个实例（不跨 run 共享计数）。
 * 线程/并发安全：runner 内工具调用按顺序逐个 inspect，同一 run 内串行。
 */
export class RunGuard {
  readonly config: RunGuardConfig;
  private readonly counts = new Map<string, number>();

  constructor(config?: Partial<RunGuardConfig> | null) {
    const merged: RunGuardConfig = {
      warnAt: config?.warnAt ?? RUN_GUARD_DEFAULTS.warnAt,
      terminateAt: config?.terminateAt ?? RUN_GUARD_DEFAULTS.terminateAt,
    };
    // 复用解析逻辑做边界收敛（非法值回退默认）。
    this.config = resolveRunGuardConfig(merged);
  }

  /** 记录一次工具调用并返回处置决定。调用即计数，无论最终是否执行。 */
  inspect(toolName: string, rawArguments: unknown): RunGuardDecision {
    const name = String(toolName || 'unknown');
    const fingerprint = toolCallFingerprint(name, rawArguments);
    const count = (this.counts.get(fingerprint) ?? 0) + 1;
    this.counts.set(fingerprint, count);
    if (count >= this.config.terminateAt) {
      return {
        action: 'terminate',
        fingerprint,
        toolName: name,
        count,
        message: buildTerminateMessage(name, count, this.config),
      };
    }
    if (count >= this.config.warnAt) {
      return {
        action: 'block',
        fingerprint,
        toolName: name,
        count,
        message: buildBlockMessage(name, count, this.config),
      };
    }
    return { action: 'execute', fingerprint, toolName: name, count };
  }

  /** 查看某个指纹当前累计次数（不增加计数）。 */
  countOf(toolName: string, rawArguments: unknown): number {
    return this.counts.get(toolCallFingerprint(toolName, rawArguments)) ?? 0;
  }

  /** 导出计数快照，便于持久化/调试。 */
  snapshot(): RunGuardSnapshot {
    const counts: Record<string, number> = {};
    for (const [key, value] of this.counts.entries()) counts[key] = value;
    return { version: 1, counts };
  }

  /** 从快照恢复计数（供进程重启后的 run 恢复使用；非法输入忽略）。 */
  restore(snapshot?: RunGuardSnapshot | null): void {
    if (!snapshot || typeof snapshot !== 'object' || !snapshot.counts) return;
    for (const [key, value] of Object.entries(snapshot.counts)) {
      const n = Number(value);
      if (typeof key === 'string' && Number.isFinite(n) && n > 0) {
        const current = this.counts.get(key) ?? 0;
        this.counts.set(key, Math.max(current, Math.floor(n)));
      }
    }
  }
}
