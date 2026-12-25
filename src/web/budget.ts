import { WebStore } from './store';
import { SessionRow, TaskBudgetView } from './types';

/** 任务级护栏：0 表示该项不限制。 */
export interface BudgetLimits {
  maxCostUsd: number;
  maxTokens: number;
  maxWallMinutes: number;
}

export const BUDGET_EXCEEDED_PREFIX = '__STARUP_BUDGET_EXCEEDED__';
export const NEAR_BUDGET_RATIO = 0.8;

function finiteNonNegative(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return 0;
  const n = typeof value === 'number' ? value : Number(String(value).trim());
  if (!Number.isFinite(n) || n < 0) return null;
  return n;
}

/** 解析创建/更新任务时提交的预算字段；缺省值归零（不限制），非法值抛错由调用方转为 400。 */
export function normalizeBudgetInput(kind: keyof BudgetLimits, raw: unknown): number {
  const n = finiteNonNegative(raw);
  if (n === null) throw new Error(kind === 'maxCostUsd' ? '费用预算必须是不小于 0 的数字' : kind === 'maxTokens' ? 'Token 预算必须是不小于 0 的整数' : '时长预算必须是不小于 0 的数字');
  if (kind === 'maxTokens') {
    if (!Number.isInteger(n)) throw new Error('Token 预算必须是整数');
    if (n > 1_000_000_000_000) throw new Error('Token 预算过大');
    return n;
  }
  if (kind === 'maxCostUsd') {
    if (n > 1_000_000) throw new Error('费用预算过大');
    return Math.round(n * 1e6) / 1e6;
  }
  if (n > 1_000_000) throw new Error('时长预算过大');
  return Math.round(n * 100) / 100;
}

export function limitsOf(row: Pick<SessionRow, 'budgetMaxCostUsd' | 'budgetMaxTokens' | 'budgetMaxWallMinutes'>): BudgetLimits {
  return {
    maxCostUsd: Math.max(0, Number(row.budgetMaxCostUsd) || 0),
    maxTokens: Math.max(0, Math.round(Number(row.budgetMaxTokens) || 0)),
    maxWallMinutes: Math.max(0, Number(row.budgetMaxWallMinutes) || 0),
  };
}

function usd(n: number): string {
  return `$${n.toFixed(n > 0 && n < 0.01 ? 4 : 2)}`;
}

function int(n: number): string {
  return Math.round(n).toLocaleString('en-US');
}

/** 合并重叠区间，返回按起点排序的并集（用于同一任务内多个会话并行限流时不重复扣除等待时长）。 */
function mergeIntervals(intervals: Array<[number, number]>): Array<[number, number]> {
  const sorted = intervals.filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0]);
  const out: Array<[number, number]> = [];
  for (const [a, b] of sorted) {
    const last = out[out.length - 1];
    if (last && a <= last[1]) last[1] = Math.max(last[1], b);
    else out.push([a, b]);
  }
  return out;
}

/** 等待区间与运行区间的交集总长度：只扣除真正落在执行窗口内的限流等待。 */
function overlapMs(waits: Array<[number, number]>, start: number, end: number): number {
  let total = 0;
  for (const [a, b] of waits) {
    const lo = Math.max(a, start);
    const hi = Math.min(b, end);
    if (hi > lo) total += hi - lo;
  }
  return total;
}

/**
 * 汇总任务实际用量并判定是否超限。费用按已记录单价计算；若有未定价调用，会在提示中说明
 * 实际费用可能更高（不会把未定价误报为 $0 精确值）。时长按 task_runs 累计执行时间统计，
 * 并扣除其中的供应商限流等待区间（等待是供应商容量问题，不应耗尽用户的运行时预算；
 * 否则一次 429 长等待就会把任务误判为“时长超预算”而停掉，用户离开回来仍看到失败）。
 */
export function budgetStatus(store: WebStore, row: SessionRow, now = Date.now()): TaskBudgetView {
  const limits = limitsOf(row);
  const usages = store.listUsageByTask(row.id);
  let spentTokens = 0;
  let spentCostUsd = 0;
  let pricedCalls = 0;
  let unpricedCalls = 0;
  for (const u of usages) {
    spentTokens += u.totalTokens;
    spentCostUsd += u.costUsd;
    if (u.priced) pricedCalls += 1;
    else unpricedCalls += 1;
  }
  spentCostUsd = Math.round(spentCostUsd * 1e8) / 1e8;

  // 兼容只实现预算所需方法的轻量 store 替身（旧测试/嵌入调用）；真实 WebStore 始终提供该查询。
  const waits = typeof store.listRateLimitWaitsForTask === 'function' ? store.listRateLimitWaitsForTask(row.id) : [];
  const waitIntervals = mergeIntervals(
    waits.map((w) => [Number(w.started_at) || 0, Number(w.ended_at ?? now) || 0] as [number, number])
  );
  let elapsedMs = 0;
  let rateLimitWaitMs = 0;
  for (const r of store.listTaskRuns(row.id)) {
    const start = Number(r.startedAt) || 0;
    const end = r.status === 'running' ? now : Number(r.finishedAt) || now;
    if (start > 0 && end > start) {
      elapsedMs += end - start;
      const waited = overlapMs(waitIntervals, start, end);
      rateLimitWaitMs += waited;
      elapsedMs -= waited;
    }
  }
  elapsedMs = Math.max(0, elapsedMs);
  rateLimitWaitMs = Math.max(0, Math.round(rateLimitWaitMs));
  const spentMinutes = Math.round((elapsedMs / 60000) * 100) / 100;

  const reasons: string[] = [];
  const warnings: string[] = [];
  let costRatio: number | null = null;
  let tokenRatio: number | null = null;
  let timeRatio: number | null = null;
  if (limits.maxCostUsd > 0) {
    costRatio = spentCostUsd / limits.maxCostUsd;
    if (costRatio >= 1) reasons.push(`费用已达上限（已记录 ${usd(spentCostUsd)} / 上限 ${usd(limits.maxCostUsd)}）`);
    else if (costRatio >= NEAR_BUDGET_RATIO) warnings.push(`费用已用 ${Math.floor(costRatio * 100)}%（${usd(spentCostUsd)} / ${usd(limits.maxCostUsd)}）`);
    // 费用护栏必须 fail-closed：未定价调用记成 $0 会让成本上限形同虚设，
    // 因此只要存在无法估价的调用，就视为费用预算无法确认并停止继续花钱。
    if (unpricedCalls > 0) {
      reasons.push(
        `费用预算无法确认（含 ${unpricedCalls} 次未定价调用，已记录 ${usd(spentCostUsd)} / 上限 ${usd(limits.maxCostUsd)}）；请补全模型单价或改用 Token / 时长上限`
      );
    }
  }
  if (limits.maxTokens > 0) {
    tokenRatio = spentTokens / limits.maxTokens;
    if (tokenRatio >= 1) reasons.push(`Token 已达上限（${int(spentTokens)} / ${int(limits.maxTokens)}）`);
    else if (tokenRatio >= NEAR_BUDGET_RATIO) warnings.push(`Token 已用 ${Math.floor(tokenRatio * 100)}%（${int(spentTokens)} / ${int(limits.maxTokens)}）`);
  }
  if (limits.maxWallMinutes > 0) {
    timeRatio = spentMinutes / limits.maxWallMinutes;
    if (timeRatio >= 1) reasons.push(`执行时长已达上限（${spentMinutes.toFixed(1)} / ${limits.maxWallMinutes} 分钟）`);
    else if (timeRatio >= NEAR_BUDGET_RATIO) warnings.push(`执行时长已用 ${Math.floor(timeRatio * 100)}%（${spentMinutes.toFixed(1)} / ${limits.maxWallMinutes} 分钟）`);
  }
  return {
    configured: limits.maxCostUsd > 0 || limits.maxTokens > 0 || limits.maxWallMinutes > 0,
    exceeded: reasons.length > 0,
    near: reasons.length === 0 && warnings.length > 0,
    reasons,
    warnings,
    maxCostUsd: limits.maxCostUsd,
    maxTokens: limits.maxTokens,
    maxWallMinutes: limits.maxWallMinutes,
    spentCostUsd,
    spentTokens,
    spentMinutes,
    rateLimitWaitMs,
    calls: usages.length,
    pricedCalls,
    unpricedCalls,
    costRatio,
    tokenRatio,
    timeRatio,
  };
}

/** 运行器在每次真正调用模型前检查；超限时返回带标记的原因，供编排器识别为预算暂停。 */
export function budgetBlockMessage(store: WebStore, taskId: string | null | undefined, now = Date.now()): string | null {
  if (!taskId) return null;
  const task = store.getSessionRow(taskId);
  if (!task) return null;
  const status = budgetStatus(store, task, now);
  if (!status.exceeded) return null;
  return `${BUDGET_EXCEEDED_PREFIX}任务预算已触发：${status.reasons.join('；')}`;
}

/** 面向接口/界面的可读拦截原因（不带内部标记）；未超限返回 null。 */
export function budgetBlockReason(store: WebStore, taskId: string | null | undefined, now = Date.now()): string | null {
  const message = budgetBlockMessage(store, taskId, now);
  return message ? message.replace(BUDGET_EXCEEDED_PREFIX, '') : null;
}
