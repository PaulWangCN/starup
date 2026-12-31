/**
 * 对话快照消息归一（纯函数测试）：内容未变的消息必须复用旧对象引用，
 * 让 MessageItem 的 React.memo 在 run_end 快照后继续命中；有变化的消息才替换为新对象。
 * 被测模块在前端目录（web/src/lib/messageReconcile.ts），按运行时 require 加载，不写顶层 import。
 */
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
  createdAt: number;
  runId?: string | null;
  stopped?: boolean;
  isError?: boolean;
  finishReason?: string | null;
  toolCalls?: UiToolCallLike[];
  attachments?: { id: string; kind: 'image'; mime: string; name: string; size: number; createdAt: number }[];
}
interface ReconcileModule {
  sameMessage(a: UiMessageLike, b: UiMessageLike): boolean;
  reconcileMessages(prev: UiMessageLike[], next: UiMessageLike[]): UiMessageLike[];
}

const { sameMessage, reconcileMessages } = require('../../../web/src/lib/messageReconcile') as ReconcileModule;

function msg(id: string, content: string, extra: Partial<UiMessageLike> = {}): UiMessageLike {
  return { id, role: 'assistant', content, createdAt: 1000, ...extra };
}

describe('reconcileMessages：对话快照复用旧消息对象', () => {
  test('内容完全一致时复用旧对象与旧数组引用（React setState 同引用直接跳过）', () => {
    const prev = [msg('m1', '你好'), msg('m2', '世界', { reasoning: '想了想', toolCalls: [{ id: 't1', name: 'read', arguments: '{}', result: 'ok', success: true, durationMs: 5 }] })];
    // 模拟服务端快照：全新对象、全新数组，但内容一致
    const next = prev.map((m) => JSON.parse(JSON.stringify(m)));
    expect(next[0]).not.toBe(prev[0]);
    const out = reconcileMessages(prev, next);
    expect(out).toBe(prev);
    expect(out[0]).toBe(prev[0]);
    expect(out[1]).toBe(prev[1]);
  });

  test('新增消息只产生新数组：旧消息保持原引用，新消息使用服务端对象', () => {
    const prev = [msg('m1', '第一问', { role: 'user' }), msg('m2', '第一答')];
    const added = msg('m3', '第二问', { role: 'user' });
    const next = [JSON.parse(JSON.stringify(prev[0])), JSON.parse(JSON.stringify(prev[1])), added];
    const out = reconcileMessages(prev, next);
    expect(out).not.toBe(prev);
    expect(out).toHaveLength(3);
    expect(out[0]).toBe(prev[0]);
    expect(out[1]).toBe(prev[1]);
    expect(out[2]).toBe(added);
  });

  test('内容变化的消息替换为新对象，其余消息保持旧引用', () => {
    const prev = [msg('m1', '未变'), msg('m2', '旧内容')];
    const next = [JSON.parse(JSON.stringify(prev[0])), msg('m2', '新内容')];
    const out = reconcileMessages(prev, next);
    expect(out[0]).toBe(prev[0]);
    expect(out[1]).toBe(next[1]);
    expect(out[1].content).toBe('新内容');
  });

  test('工具调用结果/状态变化会触发替换（不会把旧对象误判为相同）', () => {
    const running: UiMessageLike = msg('m1', '', {
      toolCalls: [{ id: 't1', name: 'bash', arguments: '{}', result: null, success: null, durationMs: null }],
    });
    const done: UiMessageLike = msg('m1', '', {
      toolCalls: [{ id: 't1', name: 'bash', arguments: '{}', result: 'ok', success: true, durationMs: 12 }],
    });
    expect(sameMessage(running, done)).toBe(false);
    expect(reconcileMessages([running], [done])[0]).toBe(done);
  });

  test('缺省值与显式 null/undefined 视为等价（JSON 快照与本地对象对齐）', () => {
    const local = msg('m1', '正文', { reasoning: undefined, runId: undefined, finishReason: undefined, toolCalls: undefined });
    const fromApi = msg('m1', '正文', { reasoning: null, runId: null, finishReason: null });
    expect(sameMessage(local, fromApi)).toBe(true);
    expect(reconcileMessages([local], [fromApi])[0]).toBe(local);
  });

  test('system 消息按 role 区分并按内容复用旧对象：user 正文改成 system 会触发替换', () => {
    const asSystem = msg('m1', '【开始任务】请现在开始推进这个任务。', { role: 'system' });
    const asUser = msg('m1', '【开始任务】请现在开始推进这个任务。', { role: 'user' });
    expect(sameMessage(asSystem, asUser)).toBe(false);
    // 同一 system 消息的快照刷新：正文与角色一致时复用旧对象（memo 命中）
    const next = [JSON.parse(JSON.stringify(asSystem))];
    expect(reconcileMessages([asSystem], next)[0]).toBe(asSystem);
    // 角色变化必须换成新对象，避免前端继续按旧角色渲染
    expect(reconcileMessages([asUser], [asSystem])[0]).toBe(asSystem);
  });

  test('空列表与首次加载直接采用服务端列表', () => {
    const next = [msg('m1', '你好')];
    expect(reconcileMessages([], next)).toBe(next);
  });

  test('消息被删除后数组正常收缩', () => {
    const prev = [msg('m1', 'a'), msg('m2', 'b')];
    const next = [JSON.parse(JSON.stringify(prev[0]))];
    const out = reconcileMessages(prev, next);
    expect(out).toHaveLength(1);
    expect(out[0]).toBe(prev[0]);
  });
});
