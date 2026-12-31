import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { WebStore } from '../store';
import type { SessionRow } from '../types';
import {
  WebContextService,
  buildAcpAutoSummaryPrompt,
  computeThreshold,
  estimateChatTokens,
  estimateTextTokens,
  parseAcpAutoSummary,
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

  test('token 估算：补充平面字符（代理对）按一个字符计，口径与逐码点一致', () => {
    expect(estimateTextTokens('')).toBe(0);
    expect(estimateTextTokens('abcd')).toBe(1);
    expect(estimateTextTokens('中文')).toBe(3);
    // '😀'（U+1F600）旧实现按一个码点计入 cjk（1.05 → ceil = 2），不能按两个代理单元重复计数。
    expect(estimateTextTokens('😀')).toBe(2);
    expect(estimateTextTokens('😀😀')).toBe(3);
  });

  test('build 估算与逐条 estimateChatTokens 完全一致（含工具调用与 ACP 压缩投影）', async () => {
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

    const out = ctx.acpService.compress(id, 'm00001–m00003 前期沟通\n已完成前期沟通，保留关键约束。');
    expect(out.ok).toBe(true);
    const after = ctx.build(id);
    // 压缩后覆盖区由摘要消息投影替代，不再参与 estimatedTokens；rawTokens 仍按原始全量消息计算。
    expect(after.view.estimatedTokens).toBe(estimateChatTokens(after.messages));
    expect(after.view.rawTokens).toBe(estimateChatTokens(after.rawMessages));
    expect(after.view.estimatedTokens).toBeLessThan(before.view.estimatedTokens);
    expect(after.view.acp?.activeBlocks).toBe(1);
    expect(after.messages.length).toBeLessThan(before.messages.length);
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

  test('上下文缓存：ACP 压缩块变化在不改消息的情况下立即生效', async () => {
    const id = 'ctx-cache-2';
    store.insertSession(sessionRow(id));
    for (let i = 0; i < 10; i++) {
      store.addMessage(id, { role: 'user', content: `第${i}轮需求：` + '细节'.repeat(1400) });
      store.addMessage(id, { role: 'assistant', content: `第${i}轮答复：` + '说明'.repeat(1400) });
    }
    const before = ctx.build(id);
    const out = ctx.acpService.compress(id, 'm00001–m00004 前半程\n前半程已压缩。');
    expect(out.ok).toBe(true);
    const spy = jest.spyOn(store, 'listMessages');
    try {
      // 压缩只改 acp_blocks/message refs，不改消息集合：随后的 build 仍命中消息缓存，但必须反映新的投影。
      const after = ctx.build(id);
      expect(spy).toHaveBeenCalledTimes(0);
      expect(String(after.messages[0].content)).toContain('前半程已压缩');
      expect(after.view.acp!.coveredRefs).toBeGreaterThan(0);
      expect(after.view.estimatedTokens).toBeLessThan(before.view.estimatedTokens);
    } finally {
      spy.mockRestore();
    }
  });

  test('自动压缩阈值：不超过窗口 75%，同时保留输出 token 安全余量', () => {
    // 128k 窗口 / 8k 输出：安全阈值原为 78.6%，被 75% 上限收窄到 96k。
    expect(computeThreshold(128_000, 8192)).toBe(96_000);
    // 200k / 16k：同样落在 75%。
    expect(computeThreshold(200_000, 16_000)).toBe(150_000);
    // 大输出模型（1M 窗口 / 384k 输出，按 25% 上限取 250k）：安全阈值 730k 更保守，保持 73%。
    expect(computeThreshold(1_000_000, 384_000)).toBe(730_000);
    // 32k / 4k：安全阈值 72.2%，早于 75%。
    expect(computeThreshold(32_000, 4096)).toBe(23_104);
  });

  test('系统兜底自动压缩区间：保留尾部、保护最新用户消息、跳过活跃块', () => {
    const id = 'ctx-auto-plan-1';
    store.insertSession(sessionRow(id));
    // 6 条消息（u/a 交替），每条约 400 tokens；窗口 4096 时保留尾部预算 1024 tokens。
    for (let i = 0; i < 3; i++) {
      store.addMessage(id, { role: 'user', content: `第${i}轮需求：` + '背景'.repeat(200) });
      store.addMessage(id, { role: 'assistant', content: `第${i}轮回答：` + '说明'.repeat(200) });
    }
    ctx.build(id); // 分配 mNNNNN 引用
    const plan = ctx.planAutoAcpRange(id, { contextWindow: 4096 });
    expect(plan).toEqual({ startRef: 1, endRef: 4, refCount: 4, tokensBefore: expect.any(Number) });
    expect(plan!.tokensBefore).toBeGreaterThan(1000);
    // 压缩第一段后，下一次规划从第一个未被活跃块覆盖的消息开始。
    expect(ctx.acpService.compress(id, 'm00001–m00002 第一轮\n第一轮总结').ok).toBe(true);
    const next = ctx.planAutoAcpRange(id, { contextWindow: 4096 });
    expect(next).toEqual({ startRef: 3, endRef: 4, refCount: 2, tokensBefore: expect.any(Number) });
    // 早期区间全部被活跃块覆盖后，没有可压缩区间。
    expect(ctx.acpService.compress(id, 'm00003–m00004 第二轮\n第二轮总结').ok).toBe(true);
    expect(ctx.planAutoAcpRange(id, { contextWindow: 4096 })).toBeNull();
  });

  test('系统兜底自动压缩区间：不得覆盖最新用户消息；区间过小时不规划', () => {
    const id = 'ctx-auto-plan-2';
    store.insertSession(sessionRow(id));
    store.addMessage(id, { role: 'user', content: '第一问：' + '背景'.repeat(400) });
    store.addMessage(id, { role: 'assistant', content: '第一答：' + '说明'.repeat(600) });
    store.addMessage(id, { role: 'user', content: '最新用户消息：只保留这一轮指令。' });
    store.addMessage(id, { role: 'assistant', content: '本轮最终答复。' });
    ctx.build(id);
    const plan = ctx.planAutoAcpRange(id, { contextWindow: 4096 });
    expect(plan).toEqual({ startRef: 1, endRef: 2, refCount: 2, tokensBefore: expect.any(Number) });
    // 最新用户消息（m00003）不在规划区间内。
    expect(plan!.endRef).toBeLessThan(3);

    const tinyId = 'ctx-auto-plan-3';
    store.insertSession(sessionRow(tinyId));
    store.addMessage(tinyId, { role: 'user', content: '短问题' });
    store.addMessage(tinyId, { role: 'assistant', content: '短回答' });
    store.addMessage(tinyId, { role: 'user', content: '另一条短问题' });
    ctx.build(tinyId);
    expect(ctx.planAutoAcpRange(tinyId, { contextWindow: 4096 })).toBeNull();
  });

  test('系统兜底自动压缩区间：最新用户消息之后追加 system 记录时，保护边界仍是最新用户消息', () => {
    const id = 'ctx-auto-plan-4';
    store.insertSession(sessionRow(id));
    store.addMessage(id, { role: 'user', content: '第一问：' + '背景'.repeat(400) });
    store.addMessage(id, { role: 'assistant', content: '第一答：' + '说明'.repeat(600) });
    // 最新用户消息本身较大，超过尾部保留预算；其后又来了 assistant 与 system 记录（系统提醒/通知等）。
    store.addMessage(id, { role: 'user', content: '最新用户消息：' + '补充要求'.repeat(600) });
    store.addMessage(id, { role: 'assistant', content: '本轮答复。' });
    store.addMessage(id, { role: 'system', content: '系统提醒：后台任务已更新。' });
    ctx.build(id);
    const plan = ctx.planAutoAcpRange(id, { contextWindow: 4096 });
    // 最新用户消息是 m00003：即使其后有 system 记录（m00005），区间也不得覆盖它。
    expect(plan).toEqual({ startRef: 1, endRef: 2, refCount: 2, tokensBefore: expect.any(Number) });
    expect(plan!.endRef).toBeLessThan(3);
  });

  test('自动压缩摘要提示词与解析：第一行主题、其余摘要；不按格式时整段作为摘要', () => {
    const prompt = buildAcpAutoSummaryPrompt('## 需要压缩的记录\nm00001 用户说……');
    expect(prompt[0].role).toBe('system');
    expect(String(prompt[1].content)).toContain('m00001 用户说');
    expect(parseAcpAutoSummary('前期实现\n\n## 摘要\n已完成 A 模块并通过测试。')).toEqual({
      topic: '前期实现',
      summary: '## 摘要\n已完成 A 模块并通过测试。',
    });
    expect(parseAcpAutoSummary('主题：测试主题\n摘要正文足够长一些')).toEqual({
      topic: '测试主题',
      summary: '摘要正文足够长一些',
    });
    expect(parseAcpAutoSummary('```\n前期实现\n## 摘要\n代码块包裹的摘要正文\n```')).toEqual({
      topic: '前期实现',
      summary: '## 摘要\n代码块包裹的摘要正文',
    });
    const fallback = parseAcpAutoSummary('这是一段没有主题行的完整摘要正文内容');
    expect(fallback?.topic).toBe('较早对话摘要');
    expect(fallback?.summary).toContain('完整摘要正文');
    expect(parseAcpAutoSummary('')).toBeNull();
    expect(parseAcpAutoSummary('   \n  ')).toBeNull();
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
