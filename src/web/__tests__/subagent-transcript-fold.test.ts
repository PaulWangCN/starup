/**
 * 子代理详情弹层「执行记录」接入执行过程折叠的契约用例。
 * 组件（web/src/components/chat/SubagentCard.tsx 的 SubagentTranscript）先保留最近 50 条记录，
 * 再把切片交给对话页分组内核 buildChatRenderItems；这里冻结它依赖的契约：
 * - 超过 50 条时只渲染切片，切片内消息不丢、不乱序；
 * - 切片从组中间截断时仍正确折叠，统计只覆盖切片内的部分；
 * - 运行中 / 被停止 / 没有最终回答的组保持逐条消息（外观与原实现一致）；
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
      final: UiMessageLike;
      stats: ProcessFoldStats;
    };
interface GroupModule {
  buildChatRenderItems(messages: UiMessageLike[]): ChatRenderItem[];
}

const { buildChatRenderItems } = require('../../../web/src/lib/chatTurnGroups') as GroupModule;

/** 与 SubagentTranscript 相同的切片上限。 */
const TRANSCRIPT_LIMIT = 50;

/** 复刻组件行为：先保留最近 50 条，再分组。 */
function transcriptItems(messages: UiMessageLike[]): ChatRenderItem[] {
  const shown = messages.length > TRANSCRIPT_LIMIT ? messages.slice(-TRANSCRIPT_LIMIT) : messages;
  return buildChatRenderItems(shown);
}

function msg(id: string, content: string, extra: Partial<UiMessageLike> = {}): UiMessageLike {
  return { id, role: 'assistant', content, createdAt: 1000, ...extra };
}

function call(id: string, success: boolean | null = true): UiToolCallLike {
  return { id, name: 'bash', arguments: '{}', result: 'ok', success, durationMs: 5 };
}

/** 还原渲染项里的消息顺序（消息项取 message，过程项取 process + final）。 */
function dumpAll(items: ChatRenderItem[]): UiMessageLike[] {
  const out: UiMessageLike[] = [];
  for (const item of items) {
    if (item.kind === 'message') out.push(item.message);
    else out.push(...item.process, item.final);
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
    expect(first.final.id).toBe('f3');
    // 原组 3 条中只有 t3-2 与 f3 在切片内：steps=2，工具调用只剩 c3-2（r3 为奇数轮，失败 0 次），耗时 300
    expect(first.stats).toEqual({ steps: 2, toolCount: 1, failedToolCount: 0, durationMs: 300 });
  });

  test('不足 50 条时不截断：全部消息按原顺序分组', () => {
    const short = buildTurns(4);
    const items = transcriptItems(short);
    expect(dumpAll(items).map((m) => m.id)).toEqual(short.map((m) => m.id));
    expect(items.map((i) => i.key)).toEqual(['process:r0:f0', 'process:r1:f1', 'process:r2:f2', 'process:r3:f3']);
  });

  test('运行中 / 被停止的组逐条输出（外观与原实现一致），追加最终回答后才折叠', () => {
    const base = 20_000;
    const running: UiMessageLike[] = [
      msg('p1', '', { runId: 'rx', createdAt: base, toolCalls: [call('cx1', true)] }),
      msg('p2', '我再查一下', { runId: 'rx', createdAt: base + 100, reasoning: '先定位', toolCalls: [call('cx2')] }),
    ];
    const runningItems = transcriptItems(running);
    expect(runningItems.every((i) => i.kind === 'message')).toBe(true);
    expect(runningItems.map((i) => i.key)).toEqual(['p1', 'p2']);
    expect(dumpAll(runningItems)).toEqual(running);

    // 被用户停止的回答不算最终回答：整组不折叠
    const stopped = msg('p3', '被打断的回答', { runId: 'rx', createdAt: base + 200, stopped: true });
    const stoppedItems = transcriptItems([...running, stopped]);
    expect(stoppedItems.every((i) => i.kind === 'message')).toBe(true);
    expect(stoppedItems.map((i) => i.key)).toEqual(['p1', 'p2', 'p3']);

    // 追加真正的最终回答后，整组折叠
    const final = msg('p4', '查到了', { runId: 'rx', createdAt: base + 400, reasoning: '确认改动' });
    const folded = transcriptItems([...running, final]);
    expect(folded.map((i) => i.kind)).toEqual(['process']);
    expect(folded[0].key).toBe('process:rx:p4');
    const p = folded[0];
    if (p.kind !== 'process') throw new Error('应为 process');
    expect(p.process.map((m) => m.id)).toEqual(['p1', 'p2']);
    expect(p.final.id).toBe('p4');
    expect(p.stats).toEqual({ steps: 3, toolCount: 2, failedToolCount: 0, durationMs: 400 });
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
