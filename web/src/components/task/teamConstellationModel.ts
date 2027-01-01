import type { TaskEvent, WorkerMetrics, WorkflowWorker } from '../../types';

export type InteractionKind = 'dispatch' | 'message' | 'report' | 'merge' | 'failure' | 'stop';
export type InteractionDirection = 'to_worker' | 'to_controller';

export interface InteractionSignal {
  id: string;
  workerId: string;
  workerName: string;
  kind: InteractionKind;
  direction: InteractionDirection;
  label: string;
  at: number;
}

export interface StatusMeta {
  label: string;
  tone: 'running' | 'queued' | 'idle' | 'reported' | 'merged' | 'stopped' | 'failed';
}

export const STATUS_META: Record<string, StatusMeta> = {
  queued: { label: '排队中', tone: 'queued' },
  running: { label: '执行中', tone: 'running' },
  idle: { label: '空闲', tone: 'idle' },
  reported: { label: '已汇报', tone: 'reported' },
  merged: { label: '已合并', tone: 'merged' },
  stopped: { label: '已停止', tone: 'stopped' },
  failed: { label: '失败', tone: 'failed' },
};

const KIND_LABEL: Record<InteractionKind, string> = {
  dispatch: '派发任务',
  message: '发送消息',
  report: '完成汇报',
  merge: '合并成果',
  failure: '执行失败',
  stop: '停止',
};

export function statusMeta(status: string): StatusMeta {
  return STATUS_META[status] ?? { label: status || '未知', tone: 'queued' };
}

export function classifyEvent(event: TaskEvent, workers: WorkflowWorker[]): InteractionSignal | null {
  const payload = (event.payload && typeof event.payload === 'object' ? event.payload : {}) as Record<string, unknown>;
  const rawWorkerId = typeof payload.workerId === 'string' ? payload.workerId : '';
  let worker = rawWorkerId ? workers.find((item) => item.id === rawWorkerId) : undefined;
  const title = (event.title || '').trim();
  if (!worker) {
    const candidateName =
      typeof payload.workerName === 'string' ? payload.workerName : typeof payload.name === 'string' ? payload.name : '';
    if (candidateName) worker = workers.find((item) => item.name === candidateName);
    if (!worker) worker = workers.find((item) => item.name && title.includes(item.name));
  }
  if (!worker) return null;

  const kindRaw = String(payload.kind ?? '');
  const interactionRaw = String(payload.interaction ?? '');
  const payloadDirection: InteractionDirection | null =
    payload.direction === 'worker_to_controller'
      ? 'to_controller'
      : payload.direction === 'controller_to_worker'
        ? 'to_worker'
        : null;

  let kind: InteractionKind | null = null;
  let direction: InteractionDirection = 'to_controller';

  if (kindRaw === 'worker_dispatch' || interactionRaw === 'dispatch') {
    kind = 'dispatch';
    direction = 'to_worker';
  } else if (kindRaw === 'worker_message' || interactionRaw === 'message') {
    kind = 'message';
    direction = 'to_worker';
  } else if (kindRaw === 'worker_merged' || interactionRaw === 'merge') {
    kind = 'merge';
    direction = 'to_controller';
  } else if (
    kindRaw === 'worker_merge_conflict' ||
    kindRaw === 'worker_start_failed' ||
    interactionRaw === 'merge_conflict' ||
    interactionRaw === 'start_failed' ||
    interactionRaw === 'failure'
  ) {
    kind = 'failure';
    direction = 'to_controller';
  } else if (interactionRaw === 'stop') {
    kind = 'stop';
    direction = 'to_controller';
  } else if (interactionRaw === 'report') {
    kind = 'report';
    direction = 'to_controller';
  } else if (kindRaw === 'worker_event') {
    if (event.status === 'failed') kind = 'failure';
    else if (event.status === 'stopped') kind = 'stop';
    else if (event.status === 'done') kind = 'report';
    direction = 'to_controller';
  } else if (title.startsWith('派发子代理')) {
    kind = 'dispatch';
    direction = 'to_worker';
  } else if (title.includes('发送消息')) {
    kind = 'message';
    direction = 'to_worker';
  } else if (title.includes('已合并子代理')) {
    kind = 'merge';
    direction = 'to_controller';
  } else if (
    title.includes('启动失败') ||
    title.includes('运行失败') ||
    (title.includes('合并子代理') && title.includes('失败'))
  ) {
    kind = 'failure';
    direction = 'to_controller';
  } else if (title.includes('已停止')) {
    kind = 'stop';
    direction = 'to_controller';
  } else if (title.includes('完成并汇报') || (title.includes('子代理') && title.includes('已完成'))) {
    kind = 'report';
    direction = 'to_controller';
  }

  if (!kind) return null;
  if (payloadDirection) direction = payloadDirection;

  return {
    id: event.id,
    workerId: worker.id,
    workerName: worker.name,
    kind,
    direction,
    label: KIND_LABEL[kind],
    at: event.startedAt || event.endedAt || 0,
  };
}

export function describeSignal(signal: InteractionSignal): string {
  const who = `子代理「${signal.workerName}」`;
  if (signal.kind === 'dispatch') return `总控向${who}派发任务`;
  if (signal.kind === 'message') return `总控向${who}发送消息`;
  if (signal.kind === 'report') return `${who}向总控完成汇报`;
  if (signal.kind === 'merge') return `${who}向总控回传并合并成果`;
  if (signal.kind === 'failure') return `${who}向总控报告执行失败`;
  return `${who}已停止`;
}

/** 子代理行内的简短信号文案：省略已经出现在行首的名字，避免重复。 */
export function describeSignalBrief(signal: InteractionSignal): string {
  if (signal.kind === 'dispatch') return '总控派发任务';
  if (signal.kind === 'message') return '总控发送消息';
  if (signal.kind === 'report') return '向总控完成汇报';
  if (signal.kind === 'merge') return '向总控回传并合并成果';
  if (signal.kind === 'failure') return '向总控报告执行失败';
  return '已停止';
}

/** 每个子代理最近一次交互信号（按事件顺序比较时间戳，同一时间以后出现的事件为准）。 */
export function latestSignalByWorker(
  events: TaskEvent[],
  workers: WorkflowWorker[],
): Map<string, InteractionSignal> {
  const latest = new Map<string, InteractionSignal>();
  for (const event of events) {
    const signal = classifyEvent(event, workers);
    if (!signal) continue;
    const prev = latest.get(signal.workerId);
    if (!prev || signal.at >= prev.at) latest.set(signal.workerId, signal);
  }
  return latest;
}

/** 指定子代理最近一次交互信号；没有相关事件时返回 null。 */
export function latestSignalFor(
  events: TaskEvent[],
  workers: WorkflowWorker[],
  workerId: string,
): InteractionSignal | null {
  let latest: InteractionSignal | null = null;
  for (const event of events) {
    const signal = classifyEvent(event, workers);
    if (!signal || signal.workerId !== workerId) continue;
    if (!latest || signal.at >= latest.at) latest = signal;
  }
  return latest;
}

/* ─────────────────────────────────────────────────────────────
   子代理卡片指标行（sparkline / 工具调用完成度 / tokens / 模型）
   metrics 可能缺失（后端未填充或旧数据），一律降级为固定占位，不隐藏整行。
   ───────────────────────────────────────────────────────────── */

/** 活动 sparkline 固定桶数（与 WorkerMetrics.activity 契约一致）。 */
export const SPARKLINE_BUCKETS = 24;

const METRIC_MISSING = '—';

export interface WorkerMetricsView {
  /** 每根竖条的相对高度 0–1，恒为 SPARKLINE_BUCKETS 项；全 0 时全 0（由 UI 画同尺寸暗色占位条）。 */
  bars: number[];
  /** 是否存在任意非零活动。 */
  hasActivity: boolean;
  toolText: string;
  toolTitle: string;
  toolHasData: boolean;
  tokensText: string;
  tokensTitle: string;
  tokensHasData: boolean;
  modelText: string;
  modelTitle: string;
  modelHasData: boolean;
  /** metrics 是否存在任意有效字段。 */
  hasMetrics: boolean;
}

function nonNegativeNumber(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  return value;
}

/** 活动桶归一：恒返回 SPARKLINE_BUCKETS 个非负有限数；缺失、非法项与多余桶按 0 / 截断处理。 */
export function normalizeActivity(raw: unknown): number[] {
  const buckets = new Array<number>(SPARKLINE_BUCKETS).fill(0);
  if (!Array.isArray(raw)) return buckets;
  const count = Math.min(SPARKLINE_BUCKETS, raw.length);
  for (let i = 0; i < count; i += 1) {
    const value = nonNegativeNumber(raw[i]);
    if (value !== null) buckets[i] = value;
  }
  return buckets;
}

/** 相对最大值归一为 0–1 高度；全 0 或缺失时返回全 0。 */
export function sparklineHeights(activity: unknown): number[] {
  const buckets = normalizeActivity(activity);
  let max = 0;
  for (const value of buckets) {
    if (value > max) max = value;
  }
  if (max <= 0) return buckets;
  return buckets.map((value) => Math.min(1, Math.max(0, value / max)));
}

/** 紧凑 tokens 格式：129000 → 129k，1200000 → 1.2M，1234 → 1.2k，999 → 999。 */
export function formatCompactTokens(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0';
  const value = Math.round(n);
  if (value < 1_000) return String(value);
  const units: Array<[number, string]> = [[1_000_000_000, 'B'], [1_000_000, 'M'], [1_000, 'k']];
  for (let i = 0; i < units.length; i += 1) {
    const [base, suffix] = units[i];
    if (value < base) continue;
    const scaled = value / base;
    const text = scaled >= 100 ? String(Math.round(scaled)) : scaled.toFixed(1).replace(/\.0$/, '');
    // 四舍五入进位到 1000 时升到上一个单位（999_500_000 → 1B 而不是 1000M）。
    if (Number(text) >= 1000 && i > 0) {
      const [nextBase, nextSuffix] = units[i - 1];
      const nextText = (value / nextBase).toFixed(1).replace(/\.0$/, '');
      return `${nextText}${nextSuffix}`;
    }
    return `${text}${suffix}`;
  }
  return String(value);
}

/** 把（可能缺失的）WorkerMetrics 整理成卡片指标行渲染所需的完整视图，缺失字段给占位文案。 */
export function buildWorkerMetricsView(metrics?: WorkerMetrics | null): WorkerMetricsView {
  const source = metrics && typeof metrics === 'object' ? metrics : null;
  const activity = normalizeActivity(source?.activity);
  const bars = sparklineHeights(activity);
  const hasActivity = activity.some((value) => value > 0);

  const done = nonNegativeNumber(source?.toolCallsDone);
  const total = nonNegativeNumber(source?.toolCallsTotal);
  const toolHasData = done !== null && total !== null;
  const toolText = toolHasData ? `${Math.round(done!)}/${Math.round(total!)}` : METRIC_MISSING;
  const toolTitle = toolHasData ? `工具调用 ${toolText}` : '工具调用数据暂缺';

  const tokens = nonNegativeNumber(source?.tokens);
  const tokensHasData = tokens !== null;
  const tokensText = tokens !== null ? formatCompactTokens(tokens) : METRIC_MISSING;
  const tokensTitle = tokens !== null
    ? `${Math.round(tokens).toLocaleString('en-US')} tokens`
    : 'tokens 数据暂缺';

  const rawModel = typeof source?.model === 'string' ? source.model.trim() : '';
  const modelHasData = rawModel.length > 0;
  const modelText = modelHasData ? rawModel : METRIC_MISSING;
  const modelTitle = modelHasData ? `模型 ${rawModel}` : '模型信息暂缺';

  return {
    bars,
    hasActivity,
    toolText,
    toolTitle,
    toolHasData,
    tokensText,
    tokensTitle,
    tokensHasData,
    modelText,
    modelTitle,
    modelHasData,
    hasMetrics: toolHasData || tokensHasData || modelHasData || hasActivity,
  };
}
