/**
 * 供应商级限流协调器（进程内共享）。
 *
 * 约定：
 * - 同一模型供应商（由 rateLimitKey 标识，例如 provider 配置 id）的所有请求共享一份状态：
 *   冷却截止时间、连续 429 次数、自适应并发额度。主控、子代理、辅助模型、并行会话与定时任务
 *   只要用同一个 key，就不会各自为战、互相把对方再次打成 429。
 * - 429 时：冷却时间 = max(指数退避, 服务端 Retry-After)（受上限保护），并下调并发额度；
 *   后续请求在 acquire 处等待冷却结束，调用方 signal 中止立即退出。
 * - 稳定成功一段时间后并发额度缓慢恢复（每次 +1，避免惊群）。
 * - 这里只负责协调，不负责持久化；wait 事件的持久化与恢复由 Web 层负责。
 */
import { abortError, sleepAbortable } from './requestPolicy';

export interface RateLimitGateConfig {
  /** 首次 429 的冷却基数（毫秒）。 */
  baseCooldownMs: number;
  /** 指数退避最大冷却（毫秒）；服务端 Retry-After 可突破它，但受 maxRetryAfterMs 限制。 */
  maxCooldownMs: number;
  /** 服务端 Retry-After 的等待上限（毫秒）。 */
  maxRetryAfterMs: number;
  /** 每个供应商默认允许的并发请求数。 */
  maxConcurrency: number;
}

export type RateLimitWaitReason = 'rate_limit' | 'concurrency';

export interface RateLimitWaitNotice {
  providerKey: string;
  reason: RateLimitWaitReason;
  /** 本次预计需要等待的毫秒数。 */
  waitMs: number;
  /** 预计恢复时间戳（毫秒）。 */
  resumeAt: number;
}

export interface RateLimitGateSnapshot {
  providerKey: string;
  active: number;
  limit: number;
  maxLimit: number;
  cooldownRemainingMs: number;
  consecutiveRateLimits: number;
}

interface GateState {
  active: number;
  limit: number;
  maxLimit: number;
  cooldownUntil: number;
  consecutive: number;
  successStreak: number;
}

const gates = new Map<string, GateState>();

function envNumber(name: string, fallback: number, min: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.floor(n));
}

export function rateLimitGateConfig(): RateLimitGateConfig {
  const maxConcurrency = envNumber('STARUP_LLM_PROVIDER_CONCURRENCY', 3, 1);
  return {
    baseCooldownMs: envNumber('STARUP_LLM_RATE_LIMIT_BASE_MS', 1000, 10),
    maxCooldownMs: envNumber('STARUP_LLM_RATE_LIMIT_MAX_COOLDOWN_MS', 300_000, 10),
    maxRetryAfterMs: envNumber('STARUP_LLM_RATE_LIMIT_MAX_RETRY_AFTER_MS', 3_600_000, 1000),
    maxConcurrency,
  };
}

function getState(key: string, cfg: RateLimitGateConfig = rateLimitGateConfig()): GateState {
  let st = gates.get(key);
  if (!st) {
    st = {
      active: 0,
      limit: cfg.maxConcurrency,
      maxLimit: cfg.maxConcurrency,
      cooldownUntil: 0,
      consecutive: 0,
      successStreak: 0,
    };
    gates.set(key, st);
  }
  return st;
}

/**
 * 申请一个请求槽位。冷却中或并发已满时等待；signal 中止立即抛出 AbortError。
 * onWait 只在因冷却（限流）而等待时回调一次（并发槽位等待很短，不提示用户）。
 * 返回的函数必须且只需调用一次，用于释放槽位。
 */
export async function acquireRateLimitSlot(
  key: string,
  signal?: AbortSignal,
  onWait?: (notice: RateLimitWaitNotice) => void
): Promise<() => void> {
  const cfg = rateLimitGateConfig();
  const st = getState(key, cfg);
  let notified = false;
  for (;;) {
    if (signal?.aborted) throw abortError(signal);
    const now = Date.now();
    const cooldown = Math.max(0, st.cooldownUntil - now);
    if (cooldown <= 0 && st.active < st.limit) {
      st.active += 1;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        st.active = Math.max(0, st.active - 1);
      };
    }
    if (cooldown > 0) {
      // 分片等待：其他请求可能把冷却继续推后，每次最多睡到当前冷却结束。
      if (!notified) {
        notified = true;
        onWait?.({ providerKey: key, reason: 'rate_limit', waitMs: cooldown, resumeAt: now + cooldown });
      }
      await sleepAbortable(Math.min(cooldown, cfg.maxCooldownMs), signal);
    } else {
      // 并发槽位已满：短暂轮询，直到有请求结束释放槽位。
      await sleepAbortable(120, signal);
    }
  }
}

/**
 * 记录一次 429：指数退避 + 抖动，并与服务端 Retry-After 取较大值；同时下调并发额度。
 * 返回本次设定的冷却毫秒数（便于日志与测试断言）。
 */
export function noteRateLimit(key: string, retryAfterMs?: number | null): number {
  const cfg = rateLimitGateConfig();
  const st = getState(key, cfg);
  st.consecutive += 1;
  const exponent = Math.min(20, st.consecutive - 1);
  const jitter = 0.9 + Math.random() * 0.2;
  let delay = Math.min(cfg.maxCooldownMs, cfg.baseCooldownMs * Math.pow(2, exponent)) * jitter;
  if (retryAfterMs !== undefined && retryAfterMs !== null && Number.isFinite(retryAfterMs) && retryAfterMs >= 0) {
    delay = Math.max(delay, Math.min(retryAfterMs, cfg.maxRetryAfterMs));
  }
  delay = Math.max(10, Math.round(delay));
  st.cooldownUntil = Math.max(st.cooldownUntil, Date.now() + delay);
  if (st.limit > 1) st.limit -= 1;
  return delay;
}

/**
 * 记录一次成功。冷却期内到达的成功不重置退避计数（它来自更早发出的请求，不能说明供应商已恢复）；
 * 冷却结束后的稳定成功会逐步恢复并发额度。
 */
export function noteRateLimitSuccess(key: string): void {
  const st = gates.get(key);
  if (!st) return;
  if (Date.now() < st.cooldownUntil) return;
  st.consecutive = 0;
  st.successStreak += 1;
  if (st.successStreak >= 4 && st.limit < st.maxLimit) {
    st.limit += 1;
    st.successStreak = 0;
  }
}

/** 诊断/测试用快照；不存在返回 null。 */
export function getRateLimitGateSnapshot(key: string): RateLimitGateSnapshot | null {
  const st = gates.get(key);
  if (!st) return null;
  return {
    providerKey: key,
    active: st.active,
    limit: st.limit,
    maxLimit: st.maxLimit,
    cooldownRemainingMs: Math.max(0, st.cooldownUntil - Date.now()),
    consecutiveRateLimits: st.consecutive,
  };
}

/** 清空全部门控状态（测试与显式重置用）。 */
export function resetRateLimitGates(): void {
  gates.clear();
}
