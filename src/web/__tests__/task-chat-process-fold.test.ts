/**
 * 看板任务页「与总控对话」接入执行过程折叠的边界用例。
 * 任务页消息来自 api.getMessages(taskId) 的整表轮询（可能被截断成任意后缀），
 * 复用对话页分组内核 buildChatRenderItems；这里冻结任务页依赖的分组契约：
 * - 从组中间截断后的后缀仍能正确折叠，且不丢消息、不乱序；
 * - 相邻但 runId 不同的 assistant 消息不合并；
 * - 运行中（只有工具调用没有最终回答）传 `{ running: true }` 不折叠；已结束的同一列表
 *   折叠成「无 final 的 process 前缀 + 末条 message」，插入最终回答后才折叠为带 final 的整组；
 * - 输出达到长度上限（末条 finishReason='length'、正文为空、只有 reasoning）同样按无 final 折叠。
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

function msg(id: string, content: string, extra: Partial<UiMessageLike> = {}): UiMessageLike {
  return { id, role: 'assistant', content, createdAt: 1000, ...extra };
}

function call(id: string, success: boolean | null = true): UiToolCallLike {
  return { id, name: 'bash', arguments: '{}', result: 'ok', success, durationMs: 5 };
}

function userMsg(id: string, content: string, createdAt = 900): UiMessageLike {
  return { id, role: 'user', content, createdAt };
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

describe('任务页「与总控对话」过程折叠边界（buildChatRenderItems 契约）', () => {
  // 一轮完整的对话：user → 工具调用消息 → 过渡语 → 最终回答。
  const fullTurn: UiMessageLike[] = [
    userMsg('u1', '帮我看下这个 bug'),
    msg('a1', '', { runId: 'r1', createdAt: 1000, toolCalls: [call('t1', true)] }),
    msg('a2', '我再查一下', { runId: 'r1', createdAt: 1200, reasoning: '先定位', toolCalls: [call('t2', false)] }),
    msg('a3', '修好了', { runId: 'r1', createdAt: 1600, reasoning: '确认改动' }),
  ];

  test('完整一轮折叠为 process 项，最终回答留在折叠体外', () => {
    const items = buildChatRenderItems(fullTurn);
    expect(items.map((i) => i.kind)).toEqual(['message', 'process']);
    expect(items.map((i) => i.key)).toEqual(['u1', 'process:r1:a3']);
    const p = items[1];
    if (p.kind !== 'process') throw new Error('should be process');
    expect(p.process.map((m) => m.id)).toEqual(['a1', 'a2']);
    expect(p.final?.id).toBe('a3');
    expect(p.stats).toEqual({ steps: 3, toolCount: 2, failedToolCount: 1, durationMs: 600 });
    // 最终回答一定是「无工具调用、有正文、未 stopped」，否则任务页会把它画错
    expect(p.final?.toolCalls ?? []).toHaveLength(0);
    expect(p.final?.stopped ?? false).toBe(false);
  });

  test('整表轮询 slice(-N) 从组中间截断：后缀仍正确折叠，且消息守恒', () => {
    const cases: Array<{ n: number; kinds: string[]; ids: string[] }> = [
      // 只剩最终回答：该回答自带 reasoning，仍折叠成 1 个 process 项（展开体里只有思考文本）
      { n: 1, kinds: ['process'], ids: ['a3'] },
      // 从倒数第二条开始：2 条一组，仍是可折叠的完整一轮
      { n: 2, kinds: ['process'], ids: ['a2', 'a3'] },
      // 从组的第一条 assistant 开始：完整组
      { n: 3, kinds: ['process'], ids: ['a1', 'a2', 'a3'] },
      // 带上用户提问：与前文一致
      { n: 4, kinds: ['message', 'process'], ids: ['u1', 'a1', 'a2', 'a3'] },
    ];
    for (const c of cases) {
      const sliced = fullTurn.slice(-c.n);
      const items = buildChatRenderItems(sliced);
      expect(items.map((i) => i.kind)).toEqual(c.kinds);
      expect(dumpAll(items).map((m) => m.id)).toEqual(c.ids);
      // 任何被截断的后缀都不能丢消息或重复消息
      expect(dumpAll(items)).toHaveLength(sliced.length);
      // React key 唯一
      expect(new Set(items.map((i) => i.key)).size).toBe(items.length);
    }
    // 从倒数第二条截断时，统计只覆盖该后缀（steps=2，而不是原组的 3）
    const tail = buildChatRenderItems(fullTurn.slice(-2));
    const p = tail[0];
    if (p.kind !== 'process') throw new Error('should be process');
    expect(p.stats).toEqual({ steps: 2, toolCount: 1, failedToolCount: 1, durationMs: 400 });

    // 最终回答没有 reasoning 且只剩它一条时：不折叠，按普通消息原样显示
    const plainFinal = msg('p1', '没有思考过程的回答', { runId: 'r9', createdAt: 2000 });
    expect(buildChatRenderItems([plainFinal])).toEqual([{ kind: 'message', key: 'p1', message: plainFinal }]);
  });

  test('运行中（只有工具调用没有最终回答）不折叠；已结束则折叠前缀；追加最终回答后才整组折叠', () => {
    const partial = fullTurn.slice(0, 3); // u1 + 两条工具消息，尚无最终回答
    // 运行中：尾组不折叠，逐条消息输出（实时进度不被收起）
    const runningItems = buildChatRenderItems(partial, { running: true });
    expect(runningItems.every((i) => i.kind === 'message')).toBe(true);
    expect(runningItems.map((i) => i.key)).toEqual(['u1', 'a1', 'a2']);
    expect(dumpAll(runningItems).map((m) => m.id)).toEqual(['u1', 'a1', 'a2']);

    // 已结束（不传 running）：前缀折叠成无 final 的 process 项，最后一条单独留在外面
    const stoppedItems = buildChatRenderItems(partial);
    expect(stoppedItems.map((i) => i.kind)).toEqual(['message', 'process', 'message']);
    expect(stoppedItems.map((i) => i.key)).toEqual(['u1', 'process:r1:a2', 'a2']);
    expect(dumpAll(stoppedItems).map((m) => m.id)).toEqual(['u1', 'a1', 'a2']);
    const prefix = stoppedItems[1];
    if (prefix.kind !== 'process') throw new Error('should be process');
    expect(prefix.final).toBeUndefined();
    expect(prefix.process.map((m) => m.id)).toEqual(['a1']);
    expect(prefix.stats).toEqual({ steps: 1, toolCount: 1, failedToolCount: 0, durationMs: 0 });

    const finished = buildChatRenderItems(fullTurn);
    expect(finished.map((i) => i.kind)).toEqual(['message', 'process']);
    expect(dumpAll(finished).map((m) => m.id)).toEqual(fullTurn.map((m) => m.id));
  });

  test('输出达到长度上限（末条 finishReason=length、正文为空、只有 reasoning）折叠前缀并保留末条', () => {
    const truncated: UiMessageLike[] = [
      userMsg('u1', '写长文', 900),
      msg('a1', '', { runId: 'r1', createdAt: 1000, toolCalls: [call('t1', true)] }),
      msg('a2', '我再补充', { runId: 'r1', createdAt: 1200, toolCalls: [call('t2', false)] }),
      // 末条是长度截断的产物：没有正文（因此不算最终回答），只有 reasoning 与 finishReason
      msg('a3', '', { runId: 'r1', createdAt: 1500, reasoning: '还没写完', finishReason: 'length' }),
    ];
    const items = buildChatRenderItems(truncated);
    expect(items.map((i) => i.kind)).toEqual(['message', 'process', 'message']);
    expect(items.map((i) => i.key)).toEqual(['u1', 'process:r1:a3', 'a3']);
    expect(dumpAll(items).map((m) => m.id)).toEqual(['u1', 'a1', 'a2', 'a3']);
    const p = items[1];
    if (p.kind !== 'process') throw new Error('should be process');
    expect(p.final).toBeUndefined();
    expect(p.process.map((m) => m.id)).toEqual(['a1', 'a2']);
    expect(p.stats).toEqual({ steps: 2, toolCount: 2, failedToolCount: 1, durationMs: 200 });
    // 末条作为独立 message 项留在外面：提示与 reasoning 仍然可见
    const tail = items[2];
    if (tail.kind !== 'message') throw new Error('should be message');
    expect(tail.message.finishReason).toBe('length');
    expect(tail.message.reasoning).toBe('还没写完');
    // 同一列表在运行中（截断那一轮仍在跑）不折叠
    expect(buildChatRenderItems(truncated, { running: true }).every((i) => i.kind === 'message')).toBe(true);
  });

  test('相邻但 runId 不同不合并：两轮各自折叠，key 不撞', () => {
    const list: UiMessageLike[] = [
      userMsg('u1', '第一问', 800),
      msg('a1', '', { runId: 'r1', createdAt: 1000, toolCalls: [call('t1')] }),
      msg('a2', '第一答', { runId: 'r1', createdAt: 1100 }),
      userMsg('u2', '第二问', 1800),
      msg('b1', '', { runId: 'r2', createdAt: 2000, toolCalls: [call('t2'), call('t3', false)] }),
      msg('b2', '第二答', { runId: 'r2', createdAt: 2300, reasoning: '再想想' }),
    ];
    const items = buildChatRenderItems(list);
    expect(items.map((i) => i.kind)).toEqual(['message', 'process', 'message', 'process']);
    expect(items.map((i) => i.key)).toEqual(['u1', 'process:r1:a2', 'u2', 'process:r2:b2']);
    const first = items[1];
    const second = items[3];
    if (first.kind !== 'process' || second.kind !== 'process') throw new Error('should be process');
    expect(first.runId).toBe('r1');
    expect(second.runId).toBe('r2');
    expect(first.stats).toEqual({ steps: 2, toolCount: 1, failedToolCount: 0, durationMs: 100 });
    expect(second.stats).toEqual({ steps: 2, toolCount: 2, failedToolCount: 1, durationMs: 300 });
    expect(dumpAll(items).map((m) => m.id)).toEqual(list.map((m) => m.id));
  });

  test('同一 runId 被 user 插话切成两段：各自折叠，截断后缀不会串到前一段', () => {
    const list: UiMessageLike[] = [
      userMsg('u1', '先做这个', 900),
      msg('a1', '', { runId: 'r1', createdAt: 1000, toolCalls: [call('t1')] }),
      msg('a2', '插话前的答复', { runId: 'r1', createdAt: 1200 }),
      userMsg('u2', '换个方向', 1300),
      msg('a3', '', { runId: 'r1', createdAt: 1400, toolCalls: [call('t2')] }),
      msg('a4', '插话后的最终答复', { runId: 'r1', createdAt: 1600, reasoning: '调整思路' }),
    ];
    const items = buildChatRenderItems(list);
    expect(items.map((i) => i.key)).toEqual(['u1', 'process:r1:a2', 'u2', 'process:r1:a4']);
    expect(new Set(items.map((i) => i.key)).size).toBe(items.length);

    // 任务页整表轮询只拿到后半段：不能和丢失的前一段混成一组
    const tailItems = buildChatRenderItems(list.slice(-3)); // u2 + a3 + a4
    expect(tailItems.map((i) => i.key)).toEqual(['u2', 'process:r1:a4']);
    const tailProcess = tailItems[1];
    if (tailProcess.kind !== 'process') throw new Error('should be process');
    expect(tailProcess.process.map((m) => m.id)).toEqual(['a3']);
    expect(tailProcess.stats).toEqual({ steps: 2, toolCount: 1, failedToolCount: 0, durationMs: 200 });
  });

  test('error 消息插在组中间会打断分组：两侧都退化为逐条消息，不丢内容', () => {
    const list: UiMessageLike[] = [
      msg('a1', '', { runId: 'r1', createdAt: 1000, toolCalls: [call('t1')] }),
      { id: 'e1', role: 'error', content: '模型调用失败', createdAt: 1100, runId: 'r1' },
      msg('a2', '恢复后的回答', { runId: 'r1', createdAt: 1200 }),
    ];
    const items = buildChatRenderItems(list);
    expect(items.every((i) => i.kind === 'message')).toBe(true);
    expect(items.map((i) => i.key)).toEqual(['a1', 'e1', 'a2']);
    expect(dumpAll(items).map((m) => m.id)).toEqual(['a1', 'e1', 'a2']);
  });

  test('system 消息插在组中间会打断分组：system 逐条输出、不进入折叠体，消息守恒', () => {
    const list: UiMessageLike[] = [
      msg('a1', '', { runId: 'r1', createdAt: 1000, toolCalls: [call('t1')] }),
      { id: 's1', role: 'system', content: '【开始任务】请现在开始推进这个任务。', createdAt: 1100, runId: 'r1' },
      msg('a2', '恢复后的回答', { runId: 'r1', createdAt: 1200 }),
    ];
    const items = buildChatRenderItems(list);
    expect(items.every((i) => i.kind === 'message')).toBe(true);
    expect(items.map((i) => i.key)).toEqual(['a1', 's1', 'a2']);
    expect(dumpAll(items).map((m) => m.id)).toEqual(['a1', 's1', 'a2']);
    // 任何 process 项的 process/final 里都不能出现 system 消息
    for (const item of items) {
      if (item.kind === 'process') {
        const scope = item.final ? [...item.process, item.final] : [...item.process];
        expect(scope.some((m) => m.role === 'system')).toBe(false);
      }
    }
  });

  test('长会话多轮 + 混合消息：所有 key 唯一、消息守恒、每轮独立折叠', () => {
    const list: UiMessageLike[] = [];
    const runCount = 6;
    for (let i = 0; i < runCount; i += 1) {
      const base = 10_000 + i * 1000;
      const runId = `run-${i}`;
      list.push(userMsg(`u${i}`, `第 ${i + 1} 问`, base));
      list.push(
        msg(`t${i}-1`, '', { runId, createdAt: base + 100, toolCalls: [call(`c${i}-1`, true)] }),
      );
      list.push(
        msg(`t${i}-2`, '', {
          runId,
          createdAt: base + 300,
          toolCalls: [call(`c${i}-2`, i % 2 === 0 ? false : true)],
        }),
      );
      list.push(msg(`f${i}`, `第 ${i + 1} 答`, { runId, createdAt: base + 500, reasoning: `想法 ${i}` }));
      if (i === 2) list.push({ id: `err${i}`, role: 'error', content: '中间出错', createdAt: base + 600 });
    }
    const items = buildChatRenderItems(list);
    const processItems = items.filter((i) => i.kind === 'process');
    expect(processItems).toHaveLength(runCount);
    expect(new Set(items.map((i) => i.key)).size).toBe(items.length);
    expect(dumpAll(items).map((m) => m.id)).toEqual(list.map((m) => m.id));
    for (let i = 0; i < runCount; i += 1) {
      const p = items.find((it) => it.kind === 'process' && it.key === `process:run-${i}:f${i}`);
      if (!p || p.kind !== 'process') throw new Error(`run-${i} 应折叠`);
      expect(p.process.map((m) => m.id)).toEqual([`t${i}-1`, `t${i}-2`]);
      expect(p.final?.id).toBe(`f${i}`);
      expect(p.stats.steps).toBe(3);
      expect(p.stats.toolCount).toBe(2);
      expect(p.stats.failedToolCount).toBe(i % 2 === 0 ? 1 : 0);
      expect(p.stats.durationMs).toBe(400);
    }
  });
});
