import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { WebStore } from '../store';
import type { SessionRow } from '../types';
import { WebContextService } from '../context';
import { AcpService, formatAcpTokens, parseAcpCompressContent, parseAcpBlockId, parseAcpRef } from '../acp';
import { builtinToolDefs } from '../tools';
import { AUTO_TOOLS, DEFAULT_AUTONOMY_POLICY, assessToolCall } from '../policy';
import type { WebChatMessage } from '../context';

function sessionRow(id: string): SessionRow {
  const now = Date.now();
  return {
    id,
    kind: 'chat',
    title: 'ACP 上下文压缩单测',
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

function contentOf(m: WebChatMessage): string {
  if (typeof m.content === 'string') return m.content;
  return m.content
    .filter((p): p is Extract<typeof p, { type: 'text' }> => p.type === 'text')
    .map((p) => p.text || '')
    .join('\n');
}

describe('ACP 主动上下文压缩', () => {
  let tmpDir = '';
  let store: WebStore;
  let ctx: WebContextService;
  let acp: AcpService;

  beforeAll(() => {
    tmpDir = fs.mkdtempSync(path.join(process.env.STARUP_TEST_TMP || os.tmpdir(), 'starup-acp-'));
    store = new WebStore(path.join(tmpDir, 'data'));
    ctx = new WebContextService(store);
    acp = ctx.acpService;
  });

  afterAll(() => {
    try { store.close(); } catch { /* ignore */ }
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  function seed(id: string) {
    store.insertSession(sessionRow(id));
    store.addMessage(id, { role: 'user', content: '项目背景与目标 alpha：实现一个可恢复的上下文系统。' + '背景细节说明。'.repeat(40) });
    store.addMessage(id, { role: 'assistant', content: '我已了解 alpha 背景，准备给出方案。' + '方案要点。'.repeat(30) });
    store.addMessage(id, { role: 'user', content: '先实现核心模块并写测试。' + '实现步骤。'.repeat(30) });
    store.addMessage(id, {
      role: 'assistant',
      content: '开始写文件。',
      reasoning: '需要先创建 core.ts',
      toolCalls: [{ id: 'call-1', name: 'write', arguments: '{"file_path":"core.ts"}', result: '已写入 core.ts', success: true }],
    });
    store.addMessage(id, { role: 'assistant', content: '核心模块完成。' });
    store.addMessage(id, { role: 'user', content: '最后检查一下连接。' });
    store.addMessage(id, { role: 'assistant', content: '当前结果是全部测试通过。' });
    // 引用编号在上下文构建时分配（真实运行中工具调用前必先 build 一次）
    ctx.build(id);
  }

  test('解析器：引用/块 id 与多区间 compress content', () => {
    expect(parseAcpRef('m00012')).toBe(12);
    expect(parseAcpRef('12')).toBe(12);
    expect(parseAcpRef('m0')).toBeNull();
    expect(parseAcpBlockId('b3')).toBe(3);
    expect(parseAcpBlockId('x')).toBeNull();
    const parsed = parseAcpCompressContent('m00001–m00004 前期讨论\n用户目标与决定。\n\nm00006-m00008 工具结果\n测试通过。');
    expect(parsed.error).toBeUndefined();
    expect(parsed.ranges).toHaveLength(2);
    expect(parsed.ranges![0]).toMatchObject({ startRef: 1, endRef: 4, topic: '前期讨论', summary: '用户目标与决定。' });
    expect(parsed.ranges![1]).toMatchObject({ startRef: 6, endRef: 8, topic: '工具结果', summary: '测试通过。' });
    expect(parseAcpCompressContent('没有区间头的摘要').error).toContain('区间头');
    expect(parseAcpCompressContent('m00005–m00001 倒序\n摘要').error).toContain('起始引用不能大于结束引用');
    expect(parseAcpCompressContent('m00001–m00002\n\n').error).toContain('缺少摘要正文');
    expect(formatAcpTokens(999)).toBe('999');
    expect(formatAcpTokens(1500)).toBe('1.5K');
    expect(formatAcpTokens(2_000_000)).toBe('2M');
  });

  test('构建上下文时每条消息带稳定 mNNNNN 标签（含 tool 分段与类型）', () => {
    const id = 'acp-tags';
    seed(id);
    const first = ctx.build(id);
    const texts = first.messages.map(contentOf);
    expect(texts).toHaveLength(8);
    expect(texts[0]).toMatch(/^<acp tokens="[^"]+" type="user">m00001<\/acp>\n项目背景与目标 alpha/);
    expect(texts[3]).toContain('type="assistant">m00004</acp>');
    expect(texts[4]).toContain('type="tool:write">m00005</acp>');
    expect(texts[4]).toContain('已写入 core.ts');
    expect(texts[5]).toContain('type="assistant">m00006</acp>');
    expect(first.view.acp!.refCount).toBe(8);
    expect(first.view.acp!.activeBlocks).toBe(0);
    // 再次构建引用编号不变
    const second = ctx.build(id);
    expect(second.messages.map(contentOf)).toEqual(texts);
    expect(second.view.acp!.refCount).toBe(8);
  });

  test('compress 生成压缩块→投影替换为摘要→search→decompress 恢复原文→再次展开', () => {
    const id = 'acp-flow';
    seed(id);
    const before = ctx.build(id);
    const compress = acp.compress(
      id,
      'm00001–m00006 前期背景与目标\n用户目标是实现可恢复的上下文系统，先写核心模块与测试；已创建 core.ts 并完成，测试全部通过。'
    );
    expect(compress.ok).toBe(true);
    expect(compress.blocks).toHaveLength(1);
    const b1 = compress.blocks![0];
    expect(b1.seq).toBe(1);
    expect(b1.tokensBefore).toBeGreaterThan(b1.tokensAfter);

    const after = ctx.build(id);
    expect(after.view.acp!.activeBlocks).toBe(1);
    expect(after.view.acp!.coveredRefs).toBe(6);
    expect(after.view.acp!.savedTokens).toBeGreaterThan(0);
    expect(after.view.estimatedTokens).toBeLessThan(before.view.estimatedTokens);
    // 被覆盖的 6 条原文消失，替换为 1 条摘要消息（放在原位置）
    expect(after.messages.length).toBe(before.messages.length - 5);
    const summaryText = contentOf(after.messages[0]);
    expect(summaryText).toContain('[Compressed conversation section]');
    expect(summaryText).toContain('b1');
    expect(summaryText).toContain('m00001–m00006');
    expect(summaryText).toContain('用户目标是实现可恢复的上下文系统');
    expect(after.messages.some((m) => contentOf(m).includes('项目背景与目标 alpha'))).toBe(false);
    expect(contentOf(after.messages[1])).toContain('type="user">m00007</acp>');

    // 检索压缩块摘要（不解压、不改状态）
    const found = acp.search(id, '可恢复 上下文', 5);
    expect(found.ok).toBe(true);
    expect(found.matches.map((m) => m.block.seq)).toEqual([1]);
    expect(found.text).toContain('b1');
    expect(acp.search(id, '不存在的关键词xyz').matches).toHaveLength(0);
    expect(acp.search(id, '   ').ok).toBe(false);

    // decompress：标记展开并下一轮恢复原文
    const restored = acp.decompress(id, 'b1', {});
    expect(restored.ok).toBe(true);
    expect(restored.text).toContain('已恢复压缩块 b1');
    expect(ctx.build(id).messages.map(contentOf).join('\n')).toContain('项目背景与目标 alpha');
    expect(ctx.build(id).view.acp!.activeBlocks).toBe(0);
    // 历史块仍可被 search 检索，并标记为已恢复
    expect(acp.search(id, '核心模块').matches[0].block.active).toBe(false);

    // 再次 decompress 幂等；不存在的块报错
    expect(acp.decompress(id, 'b1', {}).text).toContain('已处于展开状态');
    expect(acp.decompress(id, 'b99', {}).ok).toBe(false);
    expect(acp.decompress(id, 'not-a-block', {}).ok).toBe(false);

    // 重新压缩同一区间创建新块 b2（历史块保留）
    const again = acp.compress(id, 'm00001–m00003 再次压缩\n目标不变。');
    expect(again.ok).toBe(true);
    expect(again.blocks![0].seq).toBe(2);
    expect(ctx.build(id).view.acp!.totalBlocks).toBe(2);
    expect(ctx.build(id).view.acp!.activeBlocks).toBe(1);
  });

  test('decompress full 返回含推理与工具调用的原文；toFile 通过安全写文件回调落盘', () => {
    const id = 'acp-decompress';
    seed(id);
    // 压缩包含 assistant(tool_calls) + tool 结果的完整消息对（m00004–m00005）
    const c = acp.compress(id, 'm00004–m00005 写文件工具结果\n创建 core.ts 成功。');
    expect(c.ok).toBe(true);
    const full = acp.decompress(id, c.blocks![0].seq, {
      full: true,
      renderRange: (s, e) => ctx.renderRefRange(id, s, e),
    });
    expect(full.ok).toBe(true);
    expect(full.text).toContain('### m00004 · assistant');
    expect(full.text).toContain('需要先创建 core.ts');
    expect(full.text).toContain('（工具调用 call-1）write(');
    expect(full.text).toContain('### m00005 · tool:write');
    expect(full.text).toContain('已写入 core.ts');
    expect(full.text).toContain('已恢复压缩块 b1');
    // 该块已恢复后再次 full 仍返回原文（不重复标记）
    expect(acp.decompress(id, 'b1', { full: true, renderRange: (s, e) => ctx.renderRefRange(id, s, e) }).text).toContain('已处于展开状态');

    // toFile
    const id2 = 'acp-tofile';
    seed(id2);
    const c2 = acp.compress(id2, 'm00004–m00005 工具结果\n写入完成。');
    const written: Array<{ rel: string; content: string }> = [];
    const out = acp.decompress(id2, c2.blocks![0].seq, {
      toFile: 'notes/acp.md',
      renderRange: (s, e) => ctx.renderRefRange(id2, s, e),
      writeFile: (rel, content) => {
        written.push({ rel, content });
        return rel;
      },
    });
    expect(out.ok).toBe(true);
    expect(out.text).toContain('已写入 notes/acp.md');
    expect(written).toHaveLength(1);
    expect(written[0].rel).toBe('notes/acp.md');
    expect(written[0].content).toContain('已写入 core.ts');
    // 写文件失败时解压不成功（块保持原状态，可重试）
    const id3 = 'acp-tofile-fail';
    seed(id3);
    const c3 = acp.compress(id3, 'm00004–m00005 工具结果\n写入完成。');
    const failed = acp.decompress(id3, c3.blocks![0].seq, {
      toFile: '../escape.md',
      renderRange: (s, e) => ctx.renderRefRange(id3, s, e),
      writeFile: () => {
        throw new Error('路径越界');
      },
    });
    expect(failed.ok).toBe(false);
    expect(failed.error).toContain('写入文件失败');
    expect(ctx.build(id3).view.acp!.activeBlocks).toBe(1);
  });

  test('compress 校验：不存在/拆散工具调用、单片段、重叠、最新消息与最新用户消息保护', () => {
    const id = 'acp-invalid';
    seed(id);
    expect(acp.compress(id, 'm00099–m00100 不存在\n摘要').error).toContain('不存在的消息标签');
    // m00005 是 tool 结果（同一条助手消息的第二个片段）不能作为区间起点
    expect(acp.compress(id, 'm00004–m00005 工具结果\n摘要').ok).toBe(true);
    expect(acp.compress(id, 'm00006–m00006 单片段\n摘要').error).toContain('只覆盖 1 条');
    expect(acp.compress(id, 'm00005–m00006 起点不是首片段\n摘要').error).toContain('不是一条消息的首个片段');
    // m00004 是带 tool_calls 助手消息的首片段，不能作为区间终点
    const id1b = 'acp-invalid-boundary';
    seed(id1b);
    expect(acp.compress(id1b, 'm00003–m00004 拆散工具调用\n摘要').error).toContain('不是一条消息的最后一个片段');
    // 与活跃块重叠
    expect(acp.compress(id, 'm00004–m00005 重复压缩\n摘要').error).toContain('重叠');
    // 一次提交多个互相重叠的区间
    const id2 = 'acp-overlap';
    seed(id2);
    expect(acp.compress(id2, 'm00001–m00002 A\n摘要一\nm00002–m00003 B\n摘要二').error).toContain('重叠');
    // 覆盖最新消息
    expect(acp.compress(id2, 'm00006–m00008 最新消息\n摘要').error).toContain('最新消息片段');
    // 覆盖最新一条用户消息（m00007），但不覆盖最新消息 m00008
    expect(acp.compress(id2, 'm00006–m00007 最新用户消息\n摘要').error).toContain('最新用户消息');
    expect(ctx.build(id2).view.acp!.activeBlocks).toBe(0);
  });

  test('活跃 ACP 块存在时拒绝旧版滚动摘要 compact；恢复全部后旧版可正常工作', async () => {
    const id = 'acp-legacy-compat';
    seed(id);
    expect(acp.compress(id, 'm00001–m00003 背景\n摘要正文').ok).toBe(true);
    const blocked = await ctx.compact(id, async () => ({ content: '旧版摘要' }));
    expect(blocked.compacted).toBe(false);
    expect(blocked.reason).toContain('ACP 压缩块');
    // reset 会同时展开 ACP 块并删除旧摘要
    ctx.reset(id);
    const view = ctx.status(id);
    expect(view.acp!.activeBlocks).toBe(0);
    expect(view.summary).toBe('');
  });

  test('acp_status 文本包含引用范围、活跃/已展开块与节省估算；restoreAll 展开全部', () => {
    const id = 'acp-status';
    seed(id);
    expect(acp.statusText(id)).toContain('已分配消息引用：8 条');
    expect(acp.statusText(id)).toContain('活跃压缩块：0 个');
    acp.compress(id, 'm00001–m00003 背景\n摘要正文');
    acp.compress(id, 'm00004–m00006 工具过程\n摘要二');
    const text = acp.statusText(id);
    expect(text).toContain('活跃压缩块：2 个');
    expect(text).toContain('b1 [tier 1] m00001–m00003');
    expect(text).toContain('b2 [tier 1] m00004–m00006');
    expect(text).toContain('已压缩引用：6 条');
    expect(acp.restoreAll(id)).toBe(2);
    expect(ctx.status(id).acp!.activeBlocks).toBe(0);
    expect(acp.statusText(id)).toContain('已展开 2 个');
  });

  test('工具定义、自动放行策略与只读白名单', () => {
    const names = ['compress', 'decompress', 'search_context', 'acp_status'];
    for (const name of names) {
      expect(builtinToolDefs().some((d) => d.function.name === name)).toBe(true);
      expect(AUTO_TOOLS.has(name)).toBe(true);
      const assessed = assessToolCall(name, {}, 'chat', DEFAULT_AUTONOMY_POLICY);
      expect(assessed.effect).toBe('auto');
    }
    // 只读子代理（delegate）不允许使用 ACP 工具
    for (const name of names) {
      expect(assessToolCall(name, {}, 'delegate', DEFAULT_AUTONOMY_POLICY).effect).toBe('deny');
    }
  });
});
