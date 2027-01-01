/**
 * 对话页「执行过程折叠」分组内核（纯函数，不依赖 React）。
 *
 * 后端每轮模型调用都会产生一条带同一 runId 的 assistant 消息：若干「带工具调用的中间消息」
 * 之后跟一条最终回答。这里把同一 runId 的相邻 assistant 消息归为一组：
 * - 以最终回答收尾的组：整组折叠为一个 `kind: 'process'` 渲染项（最终回答仍留在折叠体之外展示）；
 * - 已结束但没产出最终回答的组（输出达到长度上限、被用户停止、迭代用尽等）：把「除最后一条外」
 *   的前缀折叠成一个 `kind: 'process'` 项（无 final），最后一条单独作为 message 项留在外面，
 *   保证「达到长度上限 / 已停止生成」这类提示与它自己的 reasoning 仍然可见；
 * - 中间消息里带**实质正文**的（正文非空且不是一句过渡语，见 lib/toolPreamble.ts，例如总控开工时
 *   输出的「任务理解与方案」中间结论）不进入折叠体：它在原位置以 `kind: 'message'` 单独可见展示，
 *   折叠体在其两侧按连续的非实质消息重新切段（每段仍是 process 项，最终回答仍作 final）；
 * - 正在运行中的尾组（`options.running === true` 且该组是列表里最后一个分组）不折叠，
 *   否则实时进度会被立刻收起；
 * - 单条消息的未收尾分组、以及 user / error / system 等非 assistant 消息原样逐条输出。
 */
import type { UiMessage } from '../types';
import { isAssistantMessage } from './messageRole';
import { isToolPreamble } from './toolPreamble';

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
 * 中间消息是否带「实质正文」：正文非空且不是一句过渡语（见 lib/toolPreamble.ts）。
 * 这类消息是模型给出的中间结论（例如总控开工时的「任务理解与方案」），必须作为可见正文展示，
 * 不能随「执行过程」被折叠掉，也不能压成单行过渡语。
 */
function hasSubstantiveContent(message: UiMessage): boolean {
  const content = typeof message.content === 'string' ? message.content : '';
  return content.trim().length > 0 && !isToolPreamble(content);
}

/**
 * 把一组里的中间消息（mids，可带最终回答 final）按「实质正文消息 / 连续的非实质过程消息」切分输出：
 * - 实质正文消息：原位置输出为 `kind: 'message'`（可见正文，不折叠）；
 * - 连续的非实质过程消息：收成一个 `kind: 'process'` 项；
 * - final 存在时：附加在最后一段非实质过程消息组成的 process 项上（stats 覆盖该段 + final）；
 *   若前面刚好没有非实质过程消息，则 final 直接作为普通 message 项输出
 *   （唯一的例外是整组只有 final 一条：保持原来的「折叠条 + 最终回答」结构，折叠体内是它的 reasoning）。
 */
function pushSegmentedItems(
  items: ChatRenderItem[],
  runId: string,
  mids: UiMessage[],
  final: UiMessage | undefined,
  groupLastId: string
): void {
  let buffer: UiMessage[] = [];
  const flushProcess = (keyTail: string) => {
    if (buffer.length === 0) return;
    items.push({
      kind: 'process',
      key: `process:${runId}:${keyTail}`,
      runId,
      process: buffer,
      stats: computeStats(buffer),
    });
    buffer = [];
  };
  for (const message of mids) {
    if (hasSubstantiveContent(message)) {
      // 切在实质正文前面的非实质连续段：用该段末条 id 作 key（与整组末条 id 不同，key 唯一）。
      if (buffer.length > 0) flushProcess(buffer[buffer.length - 1].id);
      items.push(toMessageItem(message));
    } else {
      buffer.push(message);
    }
  }
  if (!final) {
    // 最后一段沿用原 key：process:${runId}:${组末条 id}（组末条作为独立 message 项在下面输出）。
    flushProcess(groupLastId);
    return;
  }
  if (buffer.length > 0) {
    items.push({
      kind: 'process',
      key: `process:${runId}:${groupLastId}`,
      runId,
      process: buffer,
      final,
      stats: computeStats([...buffer, final]),
    });
    return;
  }
  if (mids.length === 0) {
    // 只有一条带 reasoning 的最终回答：沿用「折叠条（reasoning 在折叠体内）+ 最终回答正文」的结构。
    items.push({
      kind: 'process',
      key: `process:${runId}:${groupLastId}`,
      runId,
      process: [],
      final,
      stats: computeStats([final]),
    });
    return;
  }
  // 过程消息都已被切成可见的实质正文：最终回答直接作为普通助手消息展示（自身 reasoning 仍在「思考过程」里可展开）。
  items.push(toMessageItem(final));
}

/**
 * 把有序消息列表切分为渲染项：
 * - 相邻且带同一非空 runId 的 assistant 消息归为一组；
 * - 以最终回答收尾的组（且组长度 ≥ 2 或最终回答带 reasoning）折叠为一个 process 项（stats 覆盖该段 + final）；
 * - 中间消息带实质正文（非过渡语，如总控开工输出的「任务理解与方案」）时不折叠，原位置输出为 message 项，
 *   其余非实质过程消息在其两侧按连续段分别折叠；
 * - 已结束但没有最终回答的组（长度 ≥ 2）：前缀折叠为一个 process 项（不设 final），
 *   最后一条以独立 message 项输出（前缀里的实质正文同样不折叠）；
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

    if (isFinalAnswer(last) && (group.length >= 2 || hasReasoning(last))) {
      // 中间消息按「实质正文可见 / 非实质连续段折叠」切分；最终回答仍留在折叠体之外展示。
      pushSegmentedItems(items, runId, group.slice(0, -1), last, last.id);
      continue;
    }

    if (group.length >= 2 && !(running && isLastGroup)) {
      // 未以最终回答收尾：前缀同样按实质正文切分，末条保持原样以独立 message 项输出。
      pushSegmentedItems(items, runId, group.slice(0, -1), undefined, last.id);
      items.push(toMessageItem(last));
      continue;
    }

    for (const message of group) items.push(toMessageItem(message));
  }

  return items;
}
