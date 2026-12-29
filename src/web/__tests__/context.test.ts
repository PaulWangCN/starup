import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { WebStore } from '../store';
import type { SessionRow } from '../types';
import {
  WebContextService,
  buildCompactionPrompt,
  estimateChatTokens,
  estimateTextTokens,
  type WebChatMessage,
} from '../context';

function sessionRow(id: string): SessionRow {
  const now = Date.now();
  return {
    id,
    kind: 'chat',
    title: '上下文压缩单测',
    description: '',
    workspaceId: 'ws-test',
    workspacePath: '/tmp/ws',
    agentId: 'builtin-assistant',
    agentName: '总控助手',
    agentIcon: 'assistant',
    agentColor: '#000',
    cwd: '/tmp/ws',
    isolation: false,
    gitMode: 'direct',
    branch: null,
    baseBranch: null,
    worktreeId: null,
    modelConfigId: null,
    modelId: null,
    taskStatus: null,
    taskOrder: null,
    statusChangedAt: null,
    boardId: null,
    autoFlow: false,
    parentTaskId: null,
    planStepId: null,
    archivedAt: null,
    createdAt: now,
    updatedAt: now,
    lastMessageAt: now,
    budgetMaxCostUsd: 0,
    budgetMaxTokens: 0,
    budgetMaxWallMinutes: 0,
  };
}

describe('会话上下文压缩', () => {
  let tmpDir = '';
  let store: WebStore;
  let ctx: WebContextService;

  beforeAll(() => {
    tmpDir = fs.mkdtempSync(path.join(process.env.STARUP_TEST_TMP || os.tmpdir(), 'starup-ctx-'));
    store = new WebStore(path.join(tmpDir, 'data'));
    ctx = new WebContextService(store);
  });

  afterAll(() => {
    try { store.close(); } catch { /* ignore */ }
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  test('压缩提示包含可读对话文本而非对象字符串', () => {
    const transcript: WebChatMessage[] = [
      { role: 'user', content: '实现登录接口', timestamp: 1 },
      { role: 'assistant', content: '已完成初步实现', timestamp: 2, tool_calls: [{ id: 't1', type: 'function', function: { name: 'write_file', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 't1', content: 'ok', timestamp: 3 },
    ];
    const prompt = buildCompactionPrompt('', transcript);
    expect(prompt).toHaveLength(2);
    expect(prompt[0].role).toBe('system');
    expect(prompt[1].content).toContain('【用户】实现登录接口');
    expect(prompt[1].content).toContain('调用了工具：write_file');
    expect(prompt[1].content).toContain('[工具结果] ok');
    expect(prompt[1].content).not.toContain('[object Object]');
  });

  test('压缩早期长对话会保存摘要并真实减少 token 估算', async () => {
    const id = 'ctx-sess-1';
    store.insertSession(sessionRow(id));
    for (let i = 0; i < 12; i++) {
      store.addMessage(id, { role: 'user', content: `第${i}轮需求：请详细说明模块 ${i} 的验收标准与边界条件。` + '细节'.repeat(1600) });
      store.addMessage(id, { role: 'assistant', content: `第${i}轮回复：模块 ${i} 已经实现并通过自测。` + '说明'.repeat(1600) });
    }
    const before = ctx.status(id);
    expect(before.estimatedTokens).toBeGreaterThan(30_000);
    let seen: any[] = [];
    const out = await ctx.compact(id, async (messages) => {
      seen = messages;
      return { content: '## 摘要\n已完成 12 轮需求沟通，核心约定是接口统一返回 JSON。' };
    });
    expect(seen[0].role).toBe('system');
    expect(String(seen[1].content)).not.toContain('[object Object]');
    expect(out.compacted).toBe(true);
    expect(out.record?.summarizedMessages).toBeGreaterThan(2);
    expect(out.record?.savedTokens).toBeGreaterThan(0);
    expect(out.view.estimatedTokens).toBeLessThan(before.estimatedTokens);
    expect(out.view.tokensSaved).toBeGreaterThan(0);
    expect(out.view.summary).toContain('接口统一返回 JSON');
    expect(out.view.coveredMessages).toBeGreaterThan(0);
    const built = ctx.build(id);
    // runner 会在最前面拼系统提示；上下文本身把历史摘要作为第一条背景消息注入。
    expect(built.messages[0].role).toBe('user');
    expect(String(built.messages[0].content)).toContain('历史会话摘要');
    expect(built.messages.some((m: any) => m.role === 'user' && String(m.content).includes('第11轮需求'))).toBe(true);
    expect(store.getSessionContext(id)?.compactions).toBe(1);
  });

  test('摘要未减少占用时回滚，不丢失原始上下文', async () => {
    const id = 'ctx-sess-2';
    store.insertSession(sessionRow(id));
    for (let i = 0; i < 8; i++) {
      store.addMessage(id, { role: 'user', content: `问题 ${i}：` + '背景描述'.repeat(120) });
      store.addMessage(id, { role: 'assistant', content: `回答 ${i}：` + '实现说明'.repeat(120) });
    }
    const before = ctx.status(id);
    const out = await ctx.compact(id, async () => ({ content: '很长的摘要'.repeat(2400) }), {
      info: { model: 'm', provider: 'p', configId: null, contextWindow: 4096, maxOutputTokens: 512, threshold: 3000, modelRef: null },
    });
    expect(out.compacted).toBe(false);
    expect(String(out.reason)).toContain('未减少');
    expect(out.view.estimatedTokens).toBeLessThanOrEqual(before.estimatedTokens + 1);
    expect(store.getSessionContext(id)).toBeFalsy();
    expect(store.listCompactions(id)).toHaveLength(0);
  });

  test('token 估算：补充平面字符（代理对）按一个字符计，口径与逐码点一致', () => {
    expect(estimateTextTokens('')).toBe(0);
    expect(estimateTextTokens('abcd')).toBe(1);
    expect(estimateTextTokens('中文')).toBe(3);
    // '😀'（U+1F600）旧实现按一个码点计入 cjk（1.05 → ceil = 2），不能按两个代理单元重复计数。
    expect(estimateTextTokens('😀')).toBe(2);
    expect(estimateTextTokens('😀😀')).toBe(3);
  });

  test('build 估算与逐条 estimateChatTokens 完全一致（含工具调用、摘要与保留区切分）', async () => {
    const id = 'ctx-sess-3';
    store.insertSession(sessionRow(id));
    store.addMessage(id, { role: 'user', content: '需求：' + '背景'.repeat(400) });
    store.addMessage(id, {
      role: 'assistant',
      content: '开始实现',
      reasoning: '先读文件再改'.repeat(60),
      toolCalls: [
        { id: 't1', name: 'read_file', arguments: JSON.stringify({ path: 'a.ts' }), result: 'x'.repeat(3000), success: true },
      ],
    });
    // 需要超过默认保留预算（约 24k tokens）才会真正压缩。
    for (let i = 0; i < 8; i++) {
      store.addMessage(id, { role: 'user', content: `第${i}轮问题：` + '细节'.repeat(2500) });
      store.addMessage(id, { role: 'assistant', content: `第${i}轮回答：` + '说明'.repeat(2500) });
    }
    const before = ctx.build(id);
    expect(before.view.estimatedTokens).toBe(estimateChatTokens(before.messages));
    expect(before.view.rawTokens).toBe(estimateChatTokens(before.rawMessages));

    const out = await ctx.compact(id, async () => ({ content: '## 摘要\n已完成前期沟通，保留关键约束。' }));
    expect(out.compacted).toBe(true);
    const after = ctx.build(id);
    // 压缩后覆盖区不再参与 estimatedTokens，但 rawTokens 仍按原始全量消息计算。
    expect(after.view.estimatedTokens).toBe(estimateChatTokens(after.messages));
    expect(after.view.rawTokens).toBe(estimateChatTokens(after.rawMessages));
    expect(after.view.estimatedTokens).toBeLessThan(before.view.estimatedTokens);
    expect(after.messages.length).toBeLessThan(before.messages.length + 1);
  });

  test('上下文缓存：同一消息版本内重复 build 不重复扫描消息表，返回数组与缓存隔离', () => {
    const id = 'ctx-cache-1';
    store.insertSession(sessionRow(id));
    const m1 = store.addMessage(id, { role: 'user', content: '第一问：' + '背景'.repeat(200) });
    store.addMessage(id, { role: 'assistant', content: '第一答：' + '说明'.repeat(200) });
    const spy = jest.spyOn(store, 'listMessages');
    try {
      const a = ctx.build(id);
      const b = ctx.build(id);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(b.view.estimatedTokens).toBe(a.view.estimatedTokens);
      expect(b.messages).toEqual(a.messages);

      // 调用方（runner）会往 messages 里追加工具结果、对 rawMessages 切片：不能污染缓存
      a.messages.push({ role: 'user', content: '注入的临时消息', timestamp: Date.now() });
      a.rawMessages.pop();
      const c = ctx.build(id);
      expect(c.messages).toHaveLength(b.messages.length);
      expect(c.rawMessages).toHaveLength(b.rawMessages.length);
      expect(c.messages).toEqual(b.messages);
      expect(spy).toHaveBeenCalledTimes(1);

      // 新增消息：消息版本变化，重新读取并纳入新消息；结果与无缓存的新实例完全一致
      store.addMessage(id, { role: 'user', content: '第二问' });
      const d = ctx.build(id);
      expect(spy).toHaveBeenCalledTimes(2);
      expect(d.view.totalMessages).toBe(3);
      const fresh = new WebContextService(store).build(id);
      expect(spy).toHaveBeenCalledTimes(3);
      expect(d.messages).toEqual(fresh.messages);
      expect(d.view.estimatedTokens).toBe(fresh.view.estimatedTokens);

      // 删除消息：版本再次变化，缓存立即失效
      store.deleteMessage(id, m1.id);
      const e = ctx.build(id);
      expect(spy).toHaveBeenCalledTimes(4);
      expect(e.view.totalMessages).toBe(2);
      expect(e.messages.some((m) => String(m.content).startsWith('第一问'))).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });

  test('上下文缓存：摘要/保留区变化在不改消息的情况下立即生效', async () => {
    const id = 'ctx-cache-2';
    store.insertSession(sessionRow(id));
    for (let i = 0; i < 10; i++) {
      store.addMessage(id, { role: 'user', content: `第${i}轮需求：` + '细节'.repeat(1400) });
      store.addMessage(id, { role: 'assistant', content: `第${i}轮答复：` + '说明'.repeat(1400) });
    }
    const before = ctx.build(id);
    const out = await ctx.compact(id, async () => ({ content: '## 摘要\n前半程已压缩。' }));
    expect(out.compacted).toBe(true);
    const spy = jest.spyOn(store, 'listMessages');
    try {
      // 压缩只改 session_contexts，不改消息集合：随后的 build 仍命中消息缓存，但必须反映新的摘要与保留区。
      const after = ctx.build(id);
      expect(spy).toHaveBeenCalledTimes(0);
      expect(String(after.messages[0].content)).toContain('前半程已压缩');
      expect(after.view.coveredMessages).toBeGreaterThan(0);
      expect(after.view.estimatedTokens).toBeLessThan(before.view.estimatedTokens);
    } finally {
      spy.mockRestore();
    }
  });

  test('上下文缓存：不同会话互不串用', () => {
    const idA = 'ctx-cache-a';
    const idB = 'ctx-cache-b';
    store.insertSession(sessionRow(idA));
    store.insertSession(sessionRow(idB));
    store.addMessage(idA, { role: 'user', content: '会话 A 的消息' });
    store.addMessage(idB, { role: 'user', content: '会话 B 的消息' });
    const a = ctx.build(idA);
    const b = ctx.build(idB);
    expect(String(a.messages[0].content)).toContain('会话 A');
    expect(String(b.messages[0].content)).toContain('会话 B');
    const a2 = ctx.build(idA);
    expect(a2.messages).toEqual(a.messages);
    expect(String(a2.messages[0].content)).not.toContain('会话 B');
  });
});
