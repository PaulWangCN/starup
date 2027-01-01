/**
 * 子代理详情弹层「执行记录」接入执行过程折叠的契约用例。
 * 组件（web/src/components/chat/SubagentCard.tsx 的 SubagentTranscript）先保留最近 50 条记录，
 * 再把切片交给对话页分组内核 buildChatRenderItems；这里冻结它依赖的契约：
 * - 超过 50 条时只渲染切片，切片内消息不丢、不乱序；
 * - 切片从组中间截断时仍正确折叠，统计只覆盖切片内的部分；
 * - 运行中（`{ running: true }`）的尾组保持逐条消息；已结束但没有最终回答的组
 *   （被停止 / 输出达到长度上限）折叠前缀为无 final 的 process 项，最后一条单独输出；
 * - 轮询刷新（同一批 id 重建消息对象）时渲染项 key 不变，折叠条展开状态不丢。
 * 被测模块在前端目录（web/src/lib/chatTurnGroups.ts），按运行时 require 加载，不写顶层 import。
 */
export {};

interface UiToolCallLike {
  id: string;
  name: string;
  arguments: string;
  result?: string | null;
  success?: boolean | null;
  durationMs?: number | null;
}
interface UiMessageLike {
  id: string;
  role: 'user' | 'assistant' | 'error' | 'system';
  content: string;
  reasoning?: string | null;
  createdAt?: number;
  runId?: string | null;
  stopped?: boolean;
  finishReason?: string | null;
  toolCalls?: UiToolCallLike[];
}
interface ProcessFoldStats {
  steps: number;
  toolCount: number;
  failedToolCount: number;
  durationMs: number | null;
}
type ChatRenderItem =
  | { kind: 'message'; key: string; message: UiMessageLike }
  | {
      kind: 'process';
      key: string;
      runId: string;
      process: UiMessageLike[];
      /** 未以最终回答收尾的分组不设置（undefined），其最后一条以独立 message 项输出 */
      final?: UiMessageLike;
      stats: ProcessFoldStats;
    };
interface BuildChatRenderOptions {
  /** 最后一组是否仍属于正在运行的一轮：true 时尾组不折叠 */
  running?: boolean;
}
interface GroupModule {
  buildChatRenderItems(messages: UiMessageLike[], options?: BuildChatRenderOptions): ChatRenderItem[];
}

const { buildChatRenderItems } = require('../../../web/src/lib/chatTurnGroups') as GroupModule;

/** 与 SubagentTranscript 相同的切片上限。 */
const TRANSCRIPT_LIMIT = 50;

/** 复刻组件行为：先保留最近 50 条，再按运行态分组。 */
function transcriptItems(messages: UiMessageLike[], options?: BuildChatRenderOptions): ChatRenderItem[] {
  const shown = messages.length > TRANSCRIPT_LIMIT ? messages.slice(-TRANSCRIPT_LIMIT) : messages;
  return buildChatRenderItems(shown, options);
}

function msg(id: string, content: string, extra: Partial<UiMessageLike> = {}): UiMessageLike {
  return { id, role: 'assistant', content, createdAt: 1000, ...extra };
}

function call(id: string, success: boolean | null = true): UiToolCallLike {
  return { id, name: 'bash', arguments: '{}', result: 'ok', success, durationMs: 5 };
}

/** 还原渲染项里的消息顺序（消息项取 message，过程项取 process + 存在时的 final）。 */
function dumpAll(items: ChatRenderItem[]): UiMessageLike[] {
  const out: UiMessageLike[] = [];
  for (const item of items) {
    if (item.kind === 'message') out.push(item.message);
    else {
      out.push(...item.process);
      if (item.final) out.push(item.final);
    }
  }
  return out;
}

/** 每轮 3 条：tool1 → (reasoning + tool2) → 最终回答。共 turns 轮。 */
function buildTurns(turns: number): UiMessageLike[] {
  const list: UiMessageLike[] = [];
  for (let i = 0; i < turns; i += 1) {
    const runId = `r${i}`;
    const base = 10_000 + i * 1000;
    list.push(msg(`t${i}-1`, '', { runId, createdAt: base, toolCalls: [call(`c${i}-1`, true)] }));
    list.push(
      msg(`t${i}-2`, `第 ${i + 1} 轮过渡语`, {
        runId,
        createdAt: base + 200,
        reasoning: `想法 ${i}`,
        toolCalls: [call(`c${i}-2`, i % 2 === 0 ? false : true)],
      }),
    );
    list.push(msg(`f${i}`, `第 ${i + 1} 轮最终回答`, { runId, createdAt: base + 500, reasoning: `收尾 ${i}` }));
  }
  return list;
}

describe('子代理执行记录的过程折叠（slice(-50) + buildChatRenderItems 契约）', () => {
  const all = buildTurns(20); // 60 条，超过 50 条上限

  test('超过 50 条只取最近 50 条：消息守恒、顺序不变、每轮独立折叠', () => {
    const shown = all.slice(-TRANSCRIPT_LIMIT);
    const items = transcriptItems(all);
    expect(dumpAll(items).map((m) => m.id)).toEqual(shown.map((m) => m.id));
    // 切片从第 3 轮的第二条过程消息开始：该轮后缀 + 第 4–19 轮（共 17 轮）各自折叠
    const processItems = items.filter((i) => i.kind === 'process');
    expect(processItems).toHaveLength(17);
    expect(items.every((i) => i.kind === 'process')).toBe(true);
    expect(items.map((i) => i.key)).toEqual([
      'process:r3:f3',
      ...Array.from({ length: 16 }, (_, k) => `process:r${k + 4}:f${k + 4}`),
    ]);
    expect(new Set(items.map((i) => i.key)).size).toBe(items.length);
  });

  test('从组中间截断的那一轮：过程只含切片内的后缀，统计只覆盖切片', () => {
    const first = transcriptItems(all)[0];
    if (first.kind !== 'process') throw new Error('首项应为 process');
    expect(first.process.map((m) => m.id)).toEqual(['t3-2']);
    expect(first.final?.id).toBe('f3');
    // 原组 3 条中只有 t3-2 与 f3 在切片内：steps=2，工具调用只剩 c3-2（r3 为奇数轮，失败 0 次），耗时 300
    expect(first.stats).toEqual({ steps: 2, toolCount: 1, failedToolCount: 0, durationMs: 300 });
  });

  test('不足 50 条时不截断：全部消息按原顺序分组', () => {
    const short = buildTurns(4);
    const items = transcriptItems(short);
    expect(dumpAll(items).map((m) => m.id)).toEqual(short.map((m) => m.id));
    expect(items.map((i) => i.key)).toEqual(['process:r0:f0', 'process:r1:f1', 'process:r2:f2', 'process:r3:f3']);
  });

  test('运行中逐条输出；被停止/截断的已结束组折叠前缀并保留末条；追加最终回答后才整组折叠', () => {
    const base = 20_000;
    const partial: UiMessageLike[] = [
      msg('p1', '', { runId: 'rx', createdAt: base, toolCalls: [call('cx1', true)] }),
      msg('p2', '我再查一下', { runId: 'rx', createdAt: base + 100, reasoning: '先定位', toolCalls: [call('cx2')] }),
    ];
    // 运行中（SubagentTranscript 传 running = phase === 'running'）：尾组不折叠，逐条输出
    const runningItems = transcriptItems(partial, { running: true });
    expect(runningItems.every((i) => i.kind === 'message')).toBe(true);
    expect(runningItems.map((i) => i.key)).toEqual(['p1', 'p2']);
    expect(dumpAll(runningItems)).toEqual(partial);

    // 被用户停止的回答不算最终回答：已结束，前缀折叠成无 final 的 process 项，末条单独输出
    const stopped = msg('p3', '被打断的回答', { runId: 'rx', createdAt: base + 200, stopped: true });
    const stoppedItems = transcriptItems([...partial, stopped]);
    expect(stoppedItems.map((i) => i.kind)).toEqual(['process', 'message']);
    expect(stoppedItems.map((i) => i.key)).toEqual(['process:rx:p3', 'p3']);
    expect(dumpAll(stoppedItems).map((m) => m.id)).toEqual(['p1', 'p2', 'p3']);
    const stoppedPrefix = stoppedItems[0];
    if (stoppedPrefix.kind !== 'process') throw new Error('应为 process');
    expect(stoppedPrefix.final).toBeUndefined();
    expect(stoppedPrefix.process.map((m) => m.id)).toEqual(['p1', 'p2']);
    expect(stoppedPrefix.stats).toEqual({ steps: 2, toolCount: 2, failedToolCount: 0, durationMs: 100 });
    // 同一列表在运行中（停止提示刚落库、会话还没收敛）仍不折叠
    expect(transcriptItems([...partial, stopped], { running: true }).every((i) => i.kind === 'message')).toBe(true);

    // 追加真正的最终回答后，整组折叠成一个带 final 的 process 项
    const final = msg('p4', '查到了', { runId: 'rx', createdAt: base + 400, reasoning: '确认改动' });
    const folded = transcriptItems([...partial, final]);
    expect(folded.map((i) => i.kind)).toEqual(['process']);
    expect(folded[0].key).toBe('process:rx:p4');
    const p = folded[0];
    if (p.kind !== 'process') throw new Error('应为 process');
    expect(p.process.map((m) => m.id)).toEqual(['p1', 'p2']);
    expect(p.final?.id).toBe('p4');
    expect(p.stats).toEqual({ steps: 3, toolCount: 2, failedToolCount: 0, durationMs: 400 });
  });

  test('输出达到长度上限（末条 finishReason=length、正文为空、只有 reasoning）：折叠前缀并保留末条提示', () => {
    const base = 30_000;
    const truncated: UiMessageLike[] = [
      msg('q1', '', { runId: 'rl', createdAt: base, toolCalls: [call('cl1', true)] }),
      msg('q2', '继续补充', { runId: 'rl', createdAt: base + 150, reasoning: '再想想', toolCalls: [call('cl2')] }),
      // 末条：没有正文（不算最终回答），只有 reasoning，内容被长度上限截断
      msg('q3', '', { runId: 'rl', createdAt: base + 350, reasoning: '还没写完', finishReason: 'length' }),
    ];
    const items = transcriptItems(truncated);
    expect(items.map((i) => i.kind)).toEqual(['process', 'message']);
    expect(items.map((i) => i.key)).toEqual(['process:rl:q3', 'q3']);
    expect(dumpAll(items).map((m) => m.id)).toEqual(['q1', 'q2', 'q3']);
    const p = items[0];
    if (p.kind !== 'process') throw new Error('应为 process');
    expect(p.final).toBeUndefined();
    expect(p.process.map((m) => m.id)).toEqual(['q1', 'q2']);
    expect(p.stats).toEqual({ steps: 2, toolCount: 2, failedToolCount: 0, durationMs: 150 });
    const tail = items[1];
    if (tail.kind !== 'message') throw new Error('应为 message');
    expect(tail.message.finishReason).toBe('length');
    expect(tail.message.reasoning).toBe('还没写完');
    // 截断那一轮仍在运行（running）时不折叠，逐条输出
    expect(transcriptItems(truncated, { running: true }).every((i) => i.kind === 'message')).toBe(true);
  });

  test('轮询刷新（同一批 id 重建对象）时渲染项 key 序列不变，折叠条展开状态不丢', () => {
    const before = transcriptItems(all);
    // 模拟下一次轮询：整表重新拉取，消息对象全部是新引用（内容 / id 不变）
    const refreshed = all.map((m) => ({
      ...m,
      reasoning: m.reasoning ?? null,
      toolCalls: m.toolCalls ? m.toolCalls.map((c) => ({ ...c })) : undefined,
    }));
    const after = transcriptItems(refreshed);
    expect(after.map((i) => i.key)).toEqual(before.map((i) => i.key));
    expect(after.map((i) => i.kind)).toEqual(before.map((i) => i.kind));
  });
});
