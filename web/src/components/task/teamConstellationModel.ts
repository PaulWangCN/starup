import type { TaskEvent, WorkflowWorker } from '../../types';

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
