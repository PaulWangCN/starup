/**
 * 对话页「执行过程折叠」分组内核（纯函数，不依赖 React）。
 *
 * 后端每轮模型调用都会产生一条带同一 runId 的 assistant 消息：若干「带工具调用的中间消息」
 * 之后跟一条最终回答。这里把同一 runId 的相邻 assistant 消息归为一组：
 * - 以最终回答收尾的组：整组折叠为一个 `kind: 'process'` 渲染项（最终回答仍留在折叠体之外展示）；
 * - 已结束但没产出最终回答的组（输出达到长度上限、被用户停止、迭代用尽等）：把「除最后一条外」
 *   的前缀折叠成一个 `kind: 'process'` 项（无 final），最后一条单独作为 message 项留在外面，
 *   保证「达到长度上限 / 已停止生成」这类提示与它自己的 reasoning 仍然可见；
 * - 正在运行中的尾组（`options.running === true` 且该组是列表里最后一个分组）不折叠，
 *   否则实时进度会被立刻收起；
 * - 单条消息的未收尾分组、以及 user / error / system 等非 assistant 消息原样逐条输出。
 */
import type { UiMessage } from '../types';
import { isAssistantMessage } from './messageRole';

export interface ProcessFoldStats {
  /** 被折叠的过程消息条数（最终回答收尾时含最终回答；未收尾时不含单独留在外面的最后一条） */
  steps: number;
  /** 折叠体内全部工具调用次数 */
  toolCount: number;
  /** 其中 success === false 的工具调用次数 */
  failedToolCount: number;
  /** 过程耗时（ms）：折叠范围末条 createdAt - 首条 createdAt；无法得出有效值（非有限数或 < 0）时为 null */
  durationMs: number | null;
}

export type ChatRenderItem =
  | { kind: 'message'; key: string; message: UiMessage }
  | {
      kind: 'process';
      key: string;
      runId: string;
      /** 被收入折叠体的过程消息，保持原顺序 */
      process: UiMessage[];
      /**
       * 最终回答消息（其正文留在折叠体之外显示，其 reasoning 属于过程内容）。
       * 未以最终回答收尾的分组不设置该字段（undefined），其最后一条以独立 message 项输出。
       */
      final?: UiMessage;
      stats: ProcessFoldStats;
    };

export interface BuildChatRenderOptions {
  /** 最后一组是否仍属于正在运行的一轮：true 时尾组不折叠，避免实时进度被收起。默认 false。 */
  running?: boolean;
}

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

function computeStats(scope: UiMessage[]): ProcessFoldStats {
  let toolCount = 0;
  let failedToolCount = 0;
  for (const message of scope) {
    const calls = message.toolCalls ?? [];
    for (const call of calls) {
      toolCount += 1;
      if (call.success === false) failedToolCount += 1;
    }
  }
  const first = scope[0];
  const last = scope[scope.length - 1];
  const rawDuration = last.createdAt - first.createdAt;
  const durationMs = Number.isFinite(rawDuration) && rawDuration >= 0 ? rawDuration : null;
  return { steps: scope.length, toolCount, failedToolCount, durationMs };
}

function toMessageItem(message: UiMessage): ChatRenderItem {
  return { kind: 'message', key: message.id, message };
}

/**
 * 把有序消息列表切分为渲染项：
 * - 相邻且带同一非空 runId 的 assistant 消息归为一组；
 * - 以最终回答收尾的组（且组长度 ≥ 2 或最终回答带 reasoning）整组折叠为一个 process 项（stats 覆盖整组）；
 * - 已结束但没有最终回答的组（长度 ≥ 2）：前缀折叠为一个 process 项（不设 final，stats 只覆盖前缀），
 *   最后一条以独立 message 项输出；
 * - 运行中的尾组（options.running === true 且该组是最后一个分组）不折叠；
 * - 其余消息原样逐条输出为 message 项（不丢失、不乱序）。
 * 纯函数：不修改入参，不修改其中的消息对象。
 */
export function buildChatRenderItems(
  messages: UiMessage[],
  options: BuildChatRenderOptions = {},
): ChatRenderItem[] {
  const items: ChatRenderItem[] = [];
  if (!Array.isArray(messages) || messages.length === 0) return items;
  const running = options?.running === true;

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
    // 尚未被后面的消息（含非 assistant 消息）接续的组 = 列表里最后一个分组
    const isLastGroup = index >= messages.length;
    // 同上：同一个 runId 被运行中插话（user 消息）切成两段时，两段的末条 id 不同，
    // key 仍然唯一（仅用 runId 会撞 key，导致 React 复用错折叠状态）。
    const processKey = `process:${runId}:${last.id}`;

    if (isFinalAnswer(last) && (group.length >= 2 || hasReasoning(last))) {
      items.push({
        kind: 'process',
        key: processKey,
        runId,
        process: group.slice(0, -1),
        final: last,
        stats: computeStats(group),
      });
      continue;
    }

    if (group.length >= 2 && !(running && isLastGroup)) {
      const process = group.slice(0, -1);
      items.push({
        kind: 'process',
        key: processKey,
        runId,
        process,
        stats: computeStats(process),
      });
      items.push(toMessageItem(last));
      continue;
    }

    for (const message of group) items.push(toMessageItem(message));
  }

  return items;
}
