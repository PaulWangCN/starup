/**
 * 子代理运行指标（WorkerMetrics）只读派生。
 *
 * 单一职责：把 worker 会话已有的两份数据——用量账本（model_usage）与消息（messages）——聚合成
 * tokens / 模型 / 工具调用完成度 / 24 桶活动 sparkline。不落表、不加采样管道、不写任何数据。
 * 全部走已建索引的按会话查询（messages(session_id, position)、model_usage(session_id, created_at)）。
 */
import type { UiMessage, UiToolCall, WorkerMetrics } from '../shared/apiTypes';
import type { StoredUsage } from './store';
import type { WorkflowWorker } from './types';

/** 活动 sparkline 的固定桶数（worker 创建 → 结束/现在 等分）。 */
export const WORKER_ACTIVITY_BUCKETS = 24;

/** 只需要 store 的这两个按会话只读查询，便于单测注入最小替身。 */
export interface WorkerMetricsSource {
  listUsageBySession(sessionId: string): StoredUsage[];
  listMessages(sessionId: string): UiMessage[];
}

/** 计算指标所需的 worker 字段子集。 */
export type WorkerMetricsInput = Pick<WorkflowWorker, 'sessionId' | 'status' | 'createdAt' | 'updatedAt' | 'mergedAt'>;

function emptyActivity(): number[] {
  return new Array<number>(WORKER_ACTIVITY_BUCKETS).fill(0);
}

function emptyMetrics(): WorkerMetrics {
  return { tokens: 0, model: null, toolCallsDone: 0, toolCallsTotal: 0, activity: emptyActivity() };
}

/**
 * 工具调用是否「已完成」：runner 在工具执行后把 result 与 success 一起写进落库的 UiToolCall
 * （见 runner.ts 里 `tc.success = res.success; tc.result = display`）；尚未执行（或实时流中）二者均为 null。
 * 因此「有结果或已有 success 判定」即视为已完成。
 */
function isToolCallSettled(call: UiToolCall): boolean {
  const hasSuccess = call.success !== null && call.success !== undefined;
  const hasResult = call.result !== null && call.result !== undefined;
  return hasSuccess || hasResult;
}

/** 单条用量行计入的 tokens：优先 totalTokens，历史行缺失（<=0）时退回 输入 + 输出。 */
function usageTokens(row: StoredUsage): number {
  const total = Number(row.totalTokens);
  if (Number.isFinite(total) && total > 0) return total;
  return (Number(row.promptTokens) || 0) + (Number(row.completionTokens) || 0);
}

/**
 * 把 store + worker 派生为 WorkerMetrics（纯读）。
 * - tokens / model：worker 会话的用量行求和，model 取最近一条（createdAt 最大的非空 model）；
 * - toolCallsDone / toolCallsTotal：该会话消息里 assistant 工具调用的已判定数 / 总数；
 * - activity：固定 24 桶，区间 [worker.createdAt, end]，end = running/queued 取 now，否则取 mergedAt ?? updatedAt；
 *   每桶计数 = 落在该桶的用量行（LLM 调用）+ 消息（任意角色）。
 * sessionId 为空或无任何数据时返回全 0 / null / 24 个 0。
 *
 * @param now 供 running/queued 的区间终点与缺省时间使用；测试可注入固定值。
 */
export function buildWorkerMetrics(store: WorkerMetricsSource, worker: WorkerMetricsInput, now: number = Date.now()): WorkerMetrics {
  const sessionId = worker.sessionId;
  if (!sessionId) return emptyMetrics();

  const usage = store.listUsageBySession(sessionId);
  const messages = store.listMessages(sessionId);

  let tokens = 0;
  let model: string | null = null;
  for (const row of usage) {
    tokens += usageTokens(row);
    const name = typeof row.model === 'string' ? row.model.trim() : '';
    // listUsageBySession 按 created_at 升序返回：最后一条非空 model 即最近一次模型调用的模型。
    if (name) model = name;
  }

  let toolCallsTotal = 0;
  let toolCallsDone = 0;
  for (const message of messages) {
    const calls = Array.isArray(message.toolCalls) ? message.toolCalls : [];
    for (const call of calls) {
      toolCallsTotal += 1;
      if (isToolCallSettled(call)) toolCallsDone += 1;
    }
  }

  const active = worker.status === 'running' || worker.status === 'queued';
  const rawEnd = active ? now : Number(worker.mergedAt) || Number(worker.updatedAt) || now;
  const end = Number.isFinite(rawEnd) && rawEnd > 0 ? rawEnd : now;

  // 活动事件时间戳：用量行（LLM 调用）+ 消息；只保留区间内（<= end）的正数时间戳。
  const eventTimes: number[] = [];
  for (const row of usage) {
    const t = Number(row.createdAt) || 0;
    if (t > 0 && t <= end) eventTimes.push(t);
  }
  for (const message of messages) {
    const t = Number(message.createdAt) || 0;
    if (t > 0 && t <= end) eventTimes.push(t);
  }

  const rawStart = Number(worker.createdAt) || 0;
  // createdAt 缺失（历史脏数据）时退回最早事件时间，仍无数据则退化为 end（全部落在最后一桶之前 → 桶 0）。
  const start = rawStart > 0 ? Math.min(rawStart, end) : eventTimes.length ? Math.min(...eventTimes) : end;
  const span = end - start;

  const activity = emptyActivity();
  for (const t of eventTimes) {
    if (t < start) continue;
    const idx =
      span <= 0
        ? 0
        : Math.min(WORKER_ACTIVITY_BUCKETS - 1, Math.max(0, Math.floor(((t - start) / span) * WORKER_ACTIVITY_BUCKETS)));
    activity[idx] += 1;
  }

  return { tokens, model, toolCallsDone, toolCallsTotal, activity };
}
