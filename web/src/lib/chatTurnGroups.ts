/**
 * 对话页「执行过程折叠」分组内核（纯函数，不依赖 React）。
 *
 * 后端每轮模型调用都会产生一条带同一 runId 的 assistant 消息：若干「带工具调用的中间消息」
 * 之后跟一条最终回答。这里把同一 runId 的相邻 assistant 消息归为一组，若该组已经产出
 * 最终回答且存在可收起来的过程内容，就合并为一个 `kind: 'process'` 渲染项，
 * 让 UI 把思考 / 工具调用 / 过渡语收进可展开的折叠条。其余消息原样逐条输出。
 */
import type { UiMessage } from '../types';
import { isAssistantMessage } from './messageRole';

export interface ProcessFoldStats {
  /** 本轮模型迭代步数 = 该组 assistant 消息条数（含最终回答） */
  steps: number;
  /** 组内全部工具调用次数（含中间消息上的） */
  toolCount: number;
  /** 其中 success === false 的工具调用次数 */
  failedToolCount: number;
  /** 过程耗时（ms）：最终回答 createdAt - 组内首条消息 createdAt；无法得出有效值（非有限数或 < 0）时为 null */
  durationMs: number | null;
}

export type ChatRenderItem =
  | { kind: 'message'; key: string; message: UiMessage }
  | {
      kind: 'process';
      key: string;
      runId: string;
      /** 被收入折叠体的过程消息：组内除最终回答外的所有 assistant 消息，保持原顺序 */
      process: UiMessage[];
      /** 最终回答消息（其正文留在折叠体之外显示，其 reasoning 属于过程内容） */
      final: UiMessage;
      stats: ProcessFoldStats;
    };

/**
 * 取消息的 runId：只有非空字符串才算可分组。
 * 仅 assistant 参与折叠：user / error / system（系统通知、系统触发记录）都会返回 null，
 * 既不进过程折叠体，也会像 user 一样在组中间打断同一 runId 的相邻分组。
 */
function groupRunId(message: UiMessage): string | null {
  if (!isAssistantMessage(message)) return null;
  const runId = message.runId;
  return typeof runId === 'string' && runId.length > 0 ? runId : null;
}

function hasToolCalls(message: UiMessage): boolean {
  return Array.isArray(message.toolCalls) && message.toolCalls.length > 0;
}

function hasReasoning(message: UiMessage): boolean {
  const reasoning = message.reasoning;
  return typeof reasoning === 'string' && reasoning.trim().length > 0;
}

/** 组内最后一条是否是「最终回答」：无工具调用、有正文、未被用户停止。 */
function isFinalAnswer(message: UiMessage): boolean {
  if (hasToolCalls(message)) return false;
  if (message.stopped) return false;
  const content = typeof message.content === 'string' ? message.content : '';
  return content.trim().length > 0;
}

function computeStats(group: UiMessage[]): ProcessFoldStats {
  let toolCount = 0;
  let failedToolCount = 0;
  for (const message of group) {
    const calls = message.toolCalls ?? [];
    for (const call of calls) {
      toolCount += 1;
      if (call.success === false) failedToolCount += 1;
    }
  }
  const first = group[0];
  const last = group[group.length - 1];
  const rawDuration = last.createdAt - first.createdAt;
  const durationMs = Number.isFinite(rawDuration) && rawDuration >= 0 ? rawDuration : null;
  return { steps: group.length, toolCount, failedToolCount, durationMs };
}

function toMessageItem(message: UiMessage): ChatRenderItem {
  return { kind: 'message', key: message.id, message };
}

/**
 * 把有序消息列表切分为渲染项：
 * - 相邻且带同一非空 runId 的 assistant 消息归为一组；
 * - 组内最后一条是最终回答，且组长度 ≥ 2 或最终回答带 reasoning 时，整组折叠为一个 process 项；
 * - 其它所有消息原样逐条输出为 message 项（不丢失、不乱序）。
 * 纯函数：不修改入参，不修改其中的消息对象。
 */
export function buildChatRenderItems(messages: UiMessage[]): ChatRenderItem[] {
  const items: ChatRenderItem[] = [];
  if (!Array.isArray(messages) || messages.length === 0) return items;

  let index = 0;
  while (index < messages.length) {
    const runId = groupRunId(messages[index]);
    if (!runId) {
      items.push(toMessageItem(messages[index]));
      index += 1;
      continue;
    }

    const start = index;
    index += 1;
    while (index < messages.length && groupRunId(messages[index]) === runId) {
      index += 1;
    }
    const group = messages.slice(start, index);
    const last = group[group.length - 1];
    const foldable =
      isFinalAnswer(last) && (group.length >= 2 || hasReasoning(last));
    if (foldable) {
      items.push({
        kind: 'process',
        // 带上最终回答的消息 id：同一个 runId 被运行中插话（user 消息）切成两段时，
        // 两段的最终回答 id 不同，key 仍然唯一（仅用 runId 会撞 key，导致 React 复用错折叠状态）。
        key: `process:${runId}:${last.id}`,
        runId,
        process: group.slice(0, -1),
        final: last,
        stats: computeStats(group),
      });
    } else {
      for (const message of group) items.push(toMessageItem(message));
    }
  }

  return items;
}
