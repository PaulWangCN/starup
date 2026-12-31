/**
 * 对话页过程折叠分组内核（纯函数测试）：按同一 runId 的相邻 assistant 消息分组，
 * 产物务产出最终回答且存在过程内容时折叠为 process 项，其余逐条输出。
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

function msg(id: string, content: string, extra: Partial<UiMessageLike> = {}): UiMessageLike {
  return { id, role: 'assistant', content, createdAt: 1000, ...extra };
}

function call(id: string, success: boolean | null = true): UiToolCallLike {
  return { id, name: 'bash', arguments: '{}', result: 'ok', success, durationMs: 5 };
}

function ids(items: ChatRenderItem[]): string[] {
  return items.map((item) => item.key);
}

function dumpAll(items: ChatRenderItem[]): UiMessageLike[] {
  const out: UiMessageLike[] = [];
  for (const item of items) {
    if (item.kind === 'message') out.push(item.message);
    else out.push(...item.process, item.final);
  }
  return out;
}

describe('buildChatRenderItems：对话过程折叠分组', () => {
  test('空数组返回 []', () => {
    expect(buildChatRenderItems([])).toEqual([]);
  });

  test('① 单条普通回答（无 reasoning、无工具）不折叠', () => {
    const m = msg('m1', '直接回答', { runId: 'r1' });
    const items = buildChatRenderItems([m]);
    expect(items).toHaveLength(1);
    expect(items[0]).toEqual({ kind: 'message', key: 'm1', message: m });
  });

  test('② 2 条工具中间消息 + 1 条带 reasoning 最终回答 → 1 个 process 项', () => {
    const m1 = msg('m1', '', { runId: 'r1', createdAt: 1000, toolCalls: [call('t1', true), call('t2', true)] });
    const m2 = msg('m2', '继续查', { runId: 'r1', createdAt: 1200, toolCalls: [call('t3', false)] });
    const m3 = msg('m3', '最终回答', { runId: 'r1', createdAt: 1600, reasoning: '思考一下' });
    const items = buildChatRenderItems([m1, m2, m3]);
    expect(items).toHaveLength(1);
    const item = items[0];
    if (item.kind !== 'process') throw new Error('should be process');
    expect(item.key).toBe('process:r1:m3');
    expect(item.runId).toBe('r1');
    expect(item.process).toEqual([m1, m2]);
    expect(item.process.map((m) => m.id)).toEqual(['m1', 'm2']);
    expect(item.final).toBe(m3);
    expect(item.stats).toEqual({ steps: 3, toolCount: 3, failedToolCount: 1, durationMs: 600 });
  });

  test('②b 2 条消息（中间工具消息 + 无 reasoning 最终回答）也折叠', () => {
    const m1 = msg('m1', '', { runId: 'r1', createdAt: 1000, toolCalls: [call('t1')] });
    const m2 = msg('m2', '好了', { runId: 'r1', createdAt: 1100 });
    const items = buildChatRenderItems([m1, m2]);
    expect(items).toHaveLength(1);
    const item = items[0];
    if (item.kind !== 'process') throw new Error('should be process');
    expect(item.process).toEqual([m1]);
    expect(item.final).toBe(m2);
    expect(item.stats).toEqual({ steps: 2, toolCount: 1, failedToolCount: 0, durationMs: 100 });
  });

  test('③ 只有 reasoning 的单条最终回答 → 折叠且 process 为空', () => {
    const m = msg('m1', '答案', { runId: 'r1', reasoning: '  先想想  ' });
    const items = buildChatRenderItems([m]);
    expect(items).toHaveLength(1);
    const item = items[0];
    if (item.kind !== 'process') throw new Error('should be process');
    expect(item.key).toBe('process:r1:m1');
    expect(item.process).toEqual([]);
    expect(item.final).toBe(m);
    expect(item.stats).toEqual({ steps: 1, toolCount: 0, failedToolCount: 0, durationMs: 0 });
  });

  test('③b 单条最终回答但 reasoning 只有空白 → 不折叠', () => {
    const m = msg('m1', '答案', { runId: 'r1', reasoning: '   ' });
    const items = buildChatRenderItems([m]);
    expect(items).toHaveLength(1);
    expect(items[0].kind).toBe('message');
  });

  test('④ 被 stopped 的最终回答不折叠（含多步工具组）', () => {
    const m1 = msg('m1', '', { runId: 'r1', toolCalls: [call('t1')] });
    const m2 = msg('m2', '被打断的回答', { runId: 'r1', reasoning: '想法', stopped: true });
    const items = buildChatRenderItems([m1, m2]);
    expect(ids(items)).toEqual(['m1', 'm2']);
    expect(items.every((i) => i.kind === 'message')).toBe(true);
    expect(items.map((i) => (i.kind === 'message' ? i.message.id : ''))).toEqual(['m1', 'm2']);
  });

  test('⑤ content 为空只有 reasoning 且无最终回答：单条不折叠', () => {
    const m = msg('m1', '   ', { runId: 'r1', reasoning: '只有想法' });
    const items = buildChatRenderItems([m]);
    expect(items).toHaveLength(1);
    expect(items[0].kind).toBe('message');
    expect(items[0].key).toBe('m1');
  });

  test('⑥ 只有工具调用没有最终回答（运行中/崩溃）不折叠', () => {
    const m1 = msg('m1', '', { runId: 'r1', toolCalls: [call('t1')] });
    const m2 = msg('m2', '', { runId: 'r1', toolCalls: [call('t2'), call('t3', false)] });
    const items = buildChatRenderItems([m1, m2]);
    expect(ids(items)).toEqual(['m1', 'm2']);
    expect(items.every((i) => i.kind === 'message')).toBe(true);
  });

  test('⑥b 最后一条仍有 toolCalls（即使有 content 与 reasoning）不折叠', () => {
    const m1 = msg('m1', '过渡语', { runId: 'r1', reasoning: '想法' });
    const m2 = msg('m2', '我去查一下', { runId: 'r1', reasoning: '再想', toolCalls: [call('t1')] });
    const items = buildChatRenderItems([m1, m2]);
    expect(items.map((i) => i.kind)).toEqual(['message', 'message']);
  });

  test('⑦ user / error 消息打断分组，runId 为空的 assistant 不分组', () => {
    const u = msg('u1', '提问', { role: 'user', runId: null });
    const a1 = msg('a1', '', { runId: 'r1', toolCalls: [call('t1')] });
    const u2 = msg('u2', '追问', { role: 'user' });
    const a2 = msg('a2', '回答', { runId: 'r1' });
    const e = msg('e1', '出错了', { role: 'error', runId: 'r1' });
    const n1 = msg('n1', '', { runId: null, toolCalls: [call('t2')] });
    const n2 = msg('n2', '无 runId 的回答', { runId: undefined, reasoning: '想法' });
    const items = buildChatRenderItems([u, a1, u2, a2, e, n1, n2]);
    expect(ids(items)).toEqual(['u1', 'a1', 'u2', 'a2', 'e1', 'n1', 'n2']);
    expect(items.every((i) => i.kind === 'message')).toBe(true);
  });

  test('⑦c system 消息（系统通知/系统触发记录）不进折叠体，并打断同一 runId 的相邻分组', () => {
    const a1 = msg('a1', '', { runId: 'r1', createdAt: 1000, toolCalls: [call('t1')] });
    const s1 = msg('s1', '【开始任务】请现在开始推进这个任务。', { role: 'system', runId: 'r1', createdAt: 1100 });
    const a2 = msg('a2', '开始执行', { runId: 'r1', createdAt: 1200 });
    const items = buildChatRenderItems([a1, s1, a2]);
    expect(items.every((i) => i.kind === 'message')).toBe(true);
    expect(ids(items)).toEqual(['a1', 's1', 'a2']);
    expect(dumpAll(items).map((m) => m.id)).toEqual(['a1', 's1', 'a2']);
    // system 消息正文保持原文（不做任何前后缀加工），且即使带 runId 与最终回答特征也不折叠
    const single = buildChatRenderItems([msg('s2', '已合并到基线分支', { role: 'system', runId: 'r2' })]);
    expect(single).toHaveLength(1);
    expect(single[0].kind).toBe('message');
    expect(single[0].kind === 'message' ? single[0].message.content : '').toBe('已合并到基线分支');
  });

  test('⑦d system 与 user 消息一样按原文逐条输出，顺序守恒', () => {
    const list: UiMessageLike[] = [
      msg('u1', '【开始任务】用户原文也不加工', { role: 'user', createdAt: 1000 }),
      msg('s1', '【继续任务】系统触发记录', { role: 'system', createdAt: 1100 }),
      msg('a1', '', { runId: 'r1', createdAt: 1200, toolCalls: [call('t1')] }),
      msg('a2', '回答', { runId: 'r1', createdAt: 1300 }),
      msg('s2', '批注通知', { role: 'system', createdAt: 1400 }),
    ];
    const items = buildChatRenderItems(list);
    expect(items.map((i) => i.kind)).toEqual(['message', 'message', 'process', 'message']);
    expect(ids(items)).toEqual(['u1', 's1', 'process:r1:a2', 's2']);
    expect(dumpAll(items).map((m) => m.id)).toEqual(list.map((m) => m.id));
    expect(dumpAll(items)[0].content).toBe('【开始任务】用户原文也不加工');
  });

  test('⑦b runId 为空字符串也不分组', () => {
    const m1 = msg('m1', '', { runId: '', toolCalls: [call('t1')] });
    const m2 = msg('m2', '回答', { runId: '' });
    const items = buildChatRenderItems([m1, m2]);
    expect(ids(items)).toEqual(['m1', 'm2']);
  });

  test('⑧ 相邻不同 runId 不合并，各自成组', () => {
    const a1 = msg('a1', '', { runId: 'r1', createdAt: 1000, toolCalls: [call('t1')] });
    const a2 = msg('a2', '第一轮回答', { runId: 'r1', createdAt: 1100 });
    const b1 = msg('b1', '', { runId: 'r2', createdAt: 2000, toolCalls: [call('t2')] });
    const b2 = msg('b2', '第二轮回答', { runId: 'r2', createdAt: 2300, reasoning: '想法' });
    const items = buildChatRenderItems([a1, a2, b1, b2]);
    expect(ids(items)).toEqual(['process:r1:a2', 'process:r2:b2']);
    const first = items[0];
    const second = items[1];
    if (first.kind !== 'process' || second.kind !== 'process') throw new Error('should be process');
    expect(first.runId).toBe('r1');
    expect(second.runId).toBe('r2');
    expect(first.stats).toEqual({ steps: 2, toolCount: 1, failedToolCount: 0, durationMs: 100 });
    expect(second.stats).toEqual({ steps: 2, toolCount: 1, failedToolCount: 0, durationMs: 300 });
  });

  test('⑨ durationMs：正常值、createdAt 缺失/倒退 → null', () => {
    const ok1 = msg('ok1', '', { runId: 'r1', createdAt: 500, toolCalls: [call('t1')] });
    const ok2 = msg('ok2', '完成', { runId: 'r1', createdAt: 900 });
    const okItems = buildChatRenderItems([ok1, ok2]);
    expect(okItems[0].kind === 'process' ? okItems[0].stats.durationMs : -1).toBe(400);

    const missing1 = { id: 'x1', role: 'assistant', content: '', runId: 'r2', toolCalls: [call('t2')] } as UiMessageLike;
    const missing2 = { id: 'x2', role: 'assistant', content: '完成', runId: 'r2' } as UiMessageLike;
    const missingItems = buildChatRenderItems([missing1, missing2]);
    const missing = missingItems[0];
    if (missing.kind !== 'process') throw new Error('should be process');
    expect(missing.stats.durationMs).toBeNull();

    const back1 = msg('b1', '', { runId: 'r3', createdAt: 2000, toolCalls: [call('t3')] });
    const back2 = msg('b2', '完成', { runId: 'r3', createdAt: 1500 });
    const backItems = buildChatRenderItems([back1, back2]);
    const back = backItems[0];
    if (back.kind !== 'process') throw new Error('should be process');
    expect(back.stats.durationMs).toBeNull();
  });

  test('⑨b 单条带 reasoning 折叠时 durationMs 为 0', () => {
    const m = msg('m1', '回答', { runId: 'r1', createdAt: 1234, reasoning: '想法' });
    const items = buildChatRenderItems([m]);
    if (items[0].kind !== 'process') throw new Error('should be process');
    expect(items[0].stats.durationMs).toBe(0);
  });

  test('⑩ 多轮会话：user → 工具组 → user → 工具组，顺序与数量正确', () => {
    const list: UiMessageLike[] = [
      msg('u1', '第一问', { role: 'user', createdAt: 1000 }),
      msg('a1', '', { runId: 'r1', createdAt: 1100, toolCalls: [call('t1')] }),
      msg('a2', '第一答', { runId: 'r1', createdAt: 1200, reasoning: '想法1' }),
      msg('u2', '第二问', { role: 'user', createdAt: 2000 }),
      msg('b1', '', { runId: 'r2', createdAt: 2100, toolCalls: [call('t2'), call('t3', false)] }),
      msg('b2', '', { runId: 'r2', createdAt: 2200, toolCalls: [call('t4')] }),
      msg('b3', '第二答', { runId: 'r2', createdAt: 2500, reasoning: '想法2' }),
    ];
    const items = buildChatRenderItems(list);
    expect(items.map((i) => i.kind)).toEqual(['message', 'process', 'message', 'process']);
    expect(ids(items)).toEqual(['u1', 'process:r1:a2', 'u2', 'process:r2:b3']);
    const p2 = items[3];
    if (p2.kind !== 'process') throw new Error('should be process');
    expect(p2.stats).toEqual({ steps: 3, toolCount: 3, failedToolCount: 1, durationMs: 400 });
    // 守恒：所有消息按原序恰好出现一次
    expect(dumpAll(items).map((m) => m.id)).toEqual(list.map((m) => m.id));
  });

  test('守恒与纯函数：不修改入参、不丢失/重复消息（混合场景）', () => {
    const list: UiMessageLike[] = [
      msg('u1', '问', { role: 'user' }),
      msg('a1', '单条回答', { runId: 'r1' }),
      msg('b1', '', { runId: 'r2', toolCalls: [call('t1', false)] }),
      msg('b2', '最终', { runId: 'r2' }),
      msg('c1', '', { runId: 'r3', toolCalls: [call('t2')] }),
      msg('d1', '无分组', { runId: null }),
    ];
    const frozen = JSON.stringify(list);
    const items = buildChatRenderItems(list);
    expect(JSON.stringify(list)).toBe(frozen);
    const flat = dumpAll(items);
    expect(flat).toHaveLength(list.length);
    expect(flat.map((m) => m.id)).toEqual(list.map((m) => m.id));
    for (const item of items) {
      if (item.kind === 'message') expect(item.key).toBe(item.message.id);
      else expect(item.key).toBe(`process:${item.runId}:${item.final.id}`);
    }
    // 折叠与未折叠消息都不共享同一项
    const processItems = items.filter((i) => i.kind === 'process');
    expect(processItems).toHaveLength(1);
  });

  test('⑪ 同一 runId 被运行中插话（user 消息）切成两段：各自折叠且 key 不重复', () => {
    const list: UiMessageLike[] = [
      msg('u1', '第一问', { role: 'user', createdAt: 1000 }),
      msg('a1', '', { runId: 'r1', createdAt: 1100, toolCalls: [call('t1')] }),
      msg('a2', '插话前的答复', { runId: 'r1', createdAt: 1200, reasoning: '想法1' }),
      msg('u2', '先别继续，换个方向', { role: 'user', createdAt: 1300 }),
      msg('a3', '', { runId: 'r1', createdAt: 1400, toolCalls: [call('t2')] }),
      msg('a4', '插话后的最终答复', { runId: 'r1', createdAt: 1500, reasoning: '想法2' }),
    ];
    const items = buildChatRenderItems(list);
    expect(items.map((i) => i.kind)).toEqual(['message', 'process', 'message', 'process']);
    expect(ids(items)).toEqual(['u1', 'process:r1:a2', 'u2', 'process:r1:a4']);
    // 两个折叠项的 key 必须互不相同（React key 唯一）
    expect(new Set(ids(items)).size).toBe(items.length);
    const second = items[3];
    if (second.kind !== 'process') throw new Error('should be process');
    expect(second.process.map((m) => m.id)).toEqual(['a3']);
    expect(second.final.id).toBe('a4');
    expect(dumpAll(items).map((m) => m.id)).toEqual(list.map((m) => m.id));
  });
});
