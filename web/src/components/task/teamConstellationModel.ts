import type { TaskEvent, WorkflowWorker } from '../../types';

type InteractionKind = 'dispatch' | 'message' | 'report' | 'merge' | 'failure' | 'stop';
type InteractionDirection = 'to_worker' | 'to_controller';

interface Point {
  x: number;
  y: number;
}

export interface InteractionSignal {
  id: string;
  workerId: string;
  workerName: string;
  kind: InteractionKind;
  direction: InteractionDirection;
  label: string;
  at: number;
}

interface ConstellationLayout {
  width: number;
  height: number;
  narrow: boolean;
  dense: boolean;
  controller: Point;
  controllerSize: number;
  nodeSize: number;
  nodes: Record<string, Point>;
  orbit: { cx: number; cy: number; rx: number; ry: number } | null;
}

interface StatusMeta {
  label: string;
  tone: 'running' | 'queued' | 'idle' | 'reported' | 'merged' | 'stopped' | 'failed';
}

const WIDE_MIN = 680;
export const BEAM_LIFETIME_MS = 1780;
export const RECENT_REPLAY_MS = 8000;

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

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function computeLayout(widthPx: number, workers: WorkflowWorker[]): ConstellationLayout {
  const count = workers.length;
  const width = Math.max(280, Math.round(widthPx));
  const narrow = width < WIDE_MIN;
  const nodes: Record<string, Point> = {};

  if (narrow) {
    const cols = width < 430 ? 1 : 2;
    const nodeSize = 48;
    const controllerSize = count === 0 ? 72 : 64;
    const controllerY = count === 0 ? 96 : 70;
    const firstY = 196;
    const rowGap = 124;
    const rows = Math.max(1, Math.ceil(count / cols));
    const height = count === 0 ? 300 : firstY + (rows - 1) * rowGap + 84;
    const colX = cols === 1 ? [width / 2] : [width * 0.27, width * 0.73];
    workers.forEach((worker, index) => {
      const row = Math.floor(index / cols);
      const col = index % cols;
      nodes[worker.id] = { x: colX[col], y: firstY + row * rowGap };
    });
    return {
      width,
      height,
      narrow,
      dense: false,
      controller: { x: width / 2, y: controllerY },
      controllerSize,
      nodeSize,
      nodes,
      orbit: null,
    };
  }

  const dense = count > 8;
  const height = count === 0 ? 320 : count > 12 ? 760 : dense ? 620 : 470;
  const controllerSize = count === 0 ? 76 : 68;
  const nodeSize = dense ? 44 : 48;
  const cx = width / 2;
  const cy = count === 0 ? height / 2 - 40 : height / 2 - 12;
  const rx = Math.max(150, Math.min(width * 0.37, width / 2 - 96));
  const denseRy = count > 12 ? 305 : 250;
  const ry = Math.max(100, Math.min(dense ? denseRy : 150, height / 2 - 100));

  workers.forEach((worker, index) => {
    let angle: number;
    if (count === 1) angle = 0;
    else if (count === 2) angle = index === 0 ? 0 : Math.PI;
    else angle = -Math.PI / 2 + (index * Math.PI * 2) / count;
    nodes[worker.id] = {
      x: clamp(cx + rx * Math.cos(angle), 88, width - 88),
      y: clamp(cy + ry * Math.sin(angle), 76, height - 96),
    };
  });

  return {
    width,
    height,
    narrow,
    dense,
    controller: { x: cx, y: cy },
    controllerSize,
    nodeSize,
    nodes,
    orbit: count > 0 ? { cx, cy, rx, ry } : null,
  };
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
