/**
 * 任务页运行中排队消息的纯状态逻辑（无 DOM / 无 React 依赖，供 TaskPage 与测试共用）：
 * 运行中发送入本地队列，运行结束后按 FIFO 自动发送队首，也可点击排队项立即插话（steer）。
 * 状态判定与对话页 ChatPanel 的排队行为保持一致。
 */

/** 运行中发送的排队消息：入队时保存文本与待发送附件，自动发送 / 插话时再上传换取附件 ID。 */
export interface TaskQueuedMessage<TAttachment = unknown> {
  id: string;
  text: string;
  /** 入队时的图片 / 文本附件；自动发送或插话时再上传换取附件 ID。 */
  attachments: TAttachment[];
  createdAt: number;
}

export function taskQueuedMessageId(now: number, seq: number): string {
  return `queue-${now}-${seq}`;
}

/** 排队项展示摘要：换行与连续空白压成单个空格。 */
export function queueItemSummary(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/** 新消息追加到队尾（FIFO）。 */
export function appendQueuedMessage<T>(queue: ReadonlyArray<T>, item: T): T[] {
  return [...queue, item];
}

/** 按 id 移除排队项。 */
export function removeQueuedMessage<T extends { id: string }>(queue: ReadonlyArray<T>, id: string): T[] {
  return queue.filter((item) => item.id !== id);
}

/** 排队项是否正在执行（插话中或自动发送中）。 */
export function queueItemBusy(
  itemId: string,
  steeringId: string | null,
  autoSendingId: string | null,
): boolean {
  return steeringId === itemId || autoSendingId === itemId;
}

/** 是否存在在途的插话 / 自动发送：此时其它排队项的插话按钮统一禁用。 */
export function queueItemBlocked(steeringId: string | null, autoSendingId: string | null): boolean {
  return steeringId !== null || autoSendingId !== null;
}

/** 排队项是否处于「自动发送失败、等待重试」状态（正在执行时不显示失败态）。 */
export function queueItemFailed(itemId: string, autoFailed: ReadonlySet<string>, busy: boolean): boolean {
  return !busy && autoFailed.has(itemId);
}

export interface QueueItemActionState {
  steering: boolean;
  autoSending: boolean;
  failed: boolean;
}

/** 排队项右侧动作文案。 */
export function queueItemActionLabel(state: QueueItemActionState): string {
  if (state.steering) return '插话中…';
  if (state.autoSending) return '发送中…';
  if (state.failed) return '重试插话';
  return '点击插话';
}

export interface AutoSendHeadInput {
  running: boolean;
  sending: boolean;
  autoBusy: boolean;
  steering: boolean;
  headId: string | null;
  autoFailed: ReadonlySet<string>;
}

/**
 * 运行结束且没有在途发送 / 插话时，判断队首是否应自动发送：
 * 仍有运行、正在发送、已有自动发送或插话在途、队列为空、队首已失败（本轮跳过，等下次运行结束或用户插话重试）均不发送。
 */
export function shouldAutoSendQueueHead(input: AutoSendHeadInput): boolean {
  if (input.running || input.sending) return false;
  if (input.autoBusy || input.steering) return false;
  if (!input.headId) return false;
  return !input.autoFailed.has(input.headId);
}

/**
 * 插话接口（POST /sessions/:id/steer）返回后是否可以从队列移除该项（后端契约）：
 * - mode='steered'：已有活跃 run，消息已注入当前运行；
 * - mode='sent'：当时没有活跃 run，后端退化为普通发送并启动新一轮（同样已提交成功，随后需 load 刷新）。
 * 两种情况都应移出排队项；响应无法识别时不擅自丢弃排队项，交由调用方提示重试。
 */
export function steerResultRemovesQueued(res: { mode?: unknown } | null | undefined): boolean {
  return res?.mode === 'steered' || res?.mode === 'sent';
}

/**
 * 运行状态切换时的失败记录清理：仅在「运行 → 停止」的转换时清空自动发送失败集合，
 * 允许此前失败的排队项在下一轮运行结束后重新自动发送。
 */
export function nextAutoFailedOnRunningChange(
  prevRunning: boolean,
  running: boolean,
  autoFailed: Set<string>,
): Set<string> {
  if (prevRunning && !running) return new Set();
  return autoFailed;
}
