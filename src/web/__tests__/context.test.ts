import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { WebStore } from '../store';
import type { SessionRow } from '../types';
import { WebContextService, buildCompactionPrompt, type WebChatMessage } from '../context';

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
});
