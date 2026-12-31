import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { WebStore } from '../store';
import { WebMemoryService } from '../memory';
import { MEMORY_MAX_TEXT, captureCandidateText, captureCandidateTexts } from '../memoryCore';
import {
  LEGACY_MEMORY_TOOL_NAMES,
  MEMORY_TOOL_NAMES,
  builtinToolDefs,
  executeBuiltinTool,
} from '../tools';

describe('长期记忆：冷启动指引 / 长文本候选拆分 / 摘要缓存失效', () => {
  let tmp: string;
  let store: WebStore;
  let now: number;
  let svc: WebMemoryService;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'starup-memory-coldstart-'));
    store = new WebStore(tmp);
    now = 1_700_000_000_000;
    svc = new WebMemoryService(store, () => now);
  });

  afterEach(() => {
    try {
      store.close();
    } catch {
      /* ignore */
    }
    try {
      fs.rmSync(tmp, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  });

  const parse = (raw: string) => JSON.parse(raw);

  test('captureCandidateTexts：按句拆分、逐句触发词判定、系统上下文跳过、去重与长度限制', () => {
    const long = `记住：${'很长'.repeat(250)}`;
    const msg = [
      '<system-reminder>',
      '以后永远记住这条系统提醒',
      '</system-reminder>',
      '帮我重构这个模块，代码有点乱。',
      '以后所有提交信息都用中文。不要用英文。',
      long,
      '以后所有提交信息都用中文。',
    ].join('\n');
    const texts = captureCandidateTexts(msg);
    expect(texts).toEqual(
      expect.arrayContaining(['以后所有提交信息都用中文。', '不要用英文。'])
    );
    expect(texts.some((t) => t.includes('系统提醒'))).toBe(false);
    expect(texts.some((t) => t.startsWith('帮我重构'))).toBe(false);
    for (const t of texts) expect(t.length).toBeLessThanOrEqual(MEMORY_MAX_TEXT);
    expect(texts.filter((t) => t === '以后所有提交信息都用中文。')).toHaveLength(1);
    const longHit = texts.find((t) => t.startsWith('记住：'));
    expect(longHit).toBeTruthy();
    expect(longHit!.length).toBe(MEMORY_MAX_TEXT);
    // 空消息 / 无触发词 / 整段系统上下文
    expect(captureCandidateTexts('')).toEqual([]);
    expect(captureCandidateTexts('今天天气不错，我们去散步。')).toEqual([]);
    expect(captureCandidateTexts('<system-reminder>以后都要记住</system-reminder>')).toEqual([]);
  });

  test('captureCandidateText 兼容原语义：空 / 过长 / 系统上下文 / 无触发词', () => {
    expect(captureCandidateText('')).toMatchObject({ text: null, reason: 'empty' });
    expect(captureCandidateText('x'.repeat(401))).toMatchObject({ text: null, reason: 'too_long' });
    expect(captureCandidateText('<system-reminder>记住</system-reminder>')).toMatchObject({ text: null, reason: 'system_context' });
    expect(captureCandidateText('普通的一句话')).toMatchObject({ text: null, reason: 'no_trigger' });
    expect(captureCandidateText('记住：用 pnpm')).toMatchObject({ text: '记住：用 pnpm' });
  });

  test('冷启动指引：空库也注入并缓存，写入后失效重建', () => {
    const d1 = svc.getSessionDigest('s-cold', 'ws-1', { workspacePath: 'D:\\proj' });
    expect(d1.block).toContain('<memory-context>');
    // 冷启动指引引用具名记忆工具（记忆工具改名后不再提旧的 memory 单工具 action=…）
    expect(d1.block).toContain('search_memory');
    expect(d1.block).toContain('list_memories');
    expect(d1.block).toContain('add_memory');
    expect(d1.block).toContain('decide_memory_candidate');
    expect(store.getMemoryDigest('s-cold')?.block).toBe(d1.block);
    expect(svc.getSessionDigest('s-cold', 'ws-1', { workspacePath: 'D:\\proj' }).block).toBe(d1.block);

    const ctx = { sessionId: 's-cold', workspaceId: 'ws-1' };
    const added = parse(svc.runTool({ action: 'add', scope: 'global', kind: 'pref', text: '回答默认使用简体中文' }, ctx));
    expect(added.ok).toBe(true);
    const d2 = svc.getSessionDigest('s-cold', 'ws-1', { workspacePath: 'D:\\proj' });
    expect(d2.block).not.toBe(d1.block);
    expect(d2.block).toContain('回答默认使用简体中文');
    expect(d2.block).not.toContain('no durable facts are saved');

    const replaced = parse(
      svc.runTool({ action: 'replace', id: added.entries[0].id, text: '回答默认使用简体中文并保持简洁' }, ctx)
    );
    expect(replaced.ok).toBe(true);
    expect(store.getMemoryDigest('s-cold')).toBeNull();

    const forgotten = parse(svc.runTool({ action: 'forget', id: added.entries[0].id }, ctx));
    expect(forgotten.ok).toBe(true);
    expect(store.getMemoryDigest('s-cold')).toBeNull();
    const d3 = svc.getSessionDigest('s-cold', 'ws-1', { workspacePath: 'D:\\proj' });
    expect(d3.block).not.toContain('简洁');
  });

  test('captureCandidates：多候选落库、精确去重、摘要失效后同会话列出候选', () => {
    const created = svc.captureCandidates(
      'sess-multi',
      'ws-1',
      '先看下这个文件。以后回复请用简体中文。记住：提交信息必须用英文。'
    );
    expect(created).toHaveLength(2);
    for (const c of created) {
      expect(c.scope).toBe('project');
      expect(c.workspaceId).toBe('ws-1');
      expect(c.src).toBe('sess-multi');
    }
    // 精确文本去重：重复捕获不新增
    expect(svc.captureCandidates('sess-multi', 'ws-1', '以后回复请用简体中文。')).toEqual([]);

    const digest = svc.getSessionDigest('sess-multi', 'ws-1', { workspacePath: 'D:\\proj' });
    expect(digest.block).toContain('[candidates]');
    expect(digest.block).toContain('提交信息必须用英文');
    expect(store.getMemoryDigest('sess-multi')?.block).toBe(digest.block);

    // 捕获新候选后摘要失效：同一会话下一轮重新生成并列出新候选
    const more = svc.captureCandidates('sess-multi', 'ws-1', '以后不要自动提交代码。');
    expect(more).toHaveLength(1);
    expect(store.getMemoryDigest('sess-multi')).toBeNull();
    const next = svc.getSessionDigest('sess-multi', 'ws-1', { workspacePath: 'D:\\proj' });
    expect(next.block).not.toBe(digest.block);
    expect(next.block).toContain('不要自动提交代码');

    // autoExtract 关闭时不捕获
    svc.updateSettings({ autoExtract: false });
    expect(svc.captureCandidates('sess-multi', 'ws-1', '记住：永远用 pnpm。')).toEqual([]);
    expect(svc.captureCandidate('sess-multi', 'ws-1', '记住：永远用 pnpm。')).toBeNull();
    // 兼容入口仍返回第一条
    svc.updateSettings({ autoExtract: true });
    const one = svc.captureCandidate('sess-multi', 'ws-1', '记住：永远用 pnpm。');
    expect(one?.text).toBe('记住：永远用 pnpm。');
  });

  test('候选裁决与自动生效失效摘要，runTool decide 同步失效候选来源会话', () => {
    svc.captureCandidates('sess-src', 'ws-1', '以后回复请用简体中文。');
    const cand = svc.listCandidates({ workspaceId: 'ws-1' })[0];
    const before = svc.getSessionDigest('sess-src', 'ws-1', { workspacePath: 'D:\\proj' }).block;
    expect(before).toContain('model has not judged it yet');

    const ctxOther = { sessionId: 'sess-other', workspaceId: 'ws-1' };
    svc.getSessionDigest('sess-other', 'ws-1', { workspacePath: 'D:\\proj' });
    const decided = parse(
      svc.runTool({ action: 'decide', id: cand.id, decision: 'promote', reason: '用户明确要求' }, ctxOther)
    );
    expect(decided.ok).toBe(true);
    expect(store.getMemoryDigest('sess-src')).toBeNull();
    expect(store.getMemoryDigest('sess-other')).toBeNull();
    const after = svc.getSessionDigest('sess-src', 'ws-1', { workspacePath: 'D:\\proj' }).block;
    expect(after).toContain('model suggests promote');

    // 24h 后自动生效：写入正式记忆并再次失效摘要
    svc.getSessionDigest('sess-src', 'ws-1', { workspacePath: 'D:\\proj' });
    now += 24 * 60 * 60 * 1000 + 1000;
    const applied = svc.applyDueCandidates();
    expect(applied.promoted).toBe(1);
    expect(store.listMemories({}).some((m: any) => m.content.includes('简体中文'))).toBe(true);
    expect(store.getMemoryDigest('sess-src')).toBeNull();
    expect(svc.getSessionDigest('sess-src', 'ws-1', { workspacePath: 'D:\\proj' }).block).toContain('简体中文');
  });

  test('服务层写操作失效摘要：create/update/remove/forget/consolidate/restoreArchive/deleteArchive', () => {
    svc.getSessionDigest('s-1', 'ws-1');
    svc.getSessionDigest('s-2', 'ws-1');
    const created = svc.create({ content: '全局偏好：回答保持简洁', scope: 'user', category: 'preference' });
    expect(store.getMemoryDigest('s-1')).toBeNull();
    expect(store.getMemoryDigest('s-2')).toBeNull();
    expect(svc.getSessionDigest('s-2', 'ws-1').block).toContain('回答保持简洁');

    svc.update(created.id, { content: '全局偏好：回答保持简洁并附上验证结果' });
    expect(store.getMemoryDigest('s-2')).toBeNull();

    svc.getSessionDigest('s-2', 'ws-1');
    svc.remove(created.id);
    expect(store.getMemoryDigest('s-2')).toBeNull();

    const second = svc.create({ content: '项目必须使用 Node.js 24 运行时', scope: 'user', category: 'convention' });
    svc.getSessionDigest('s-2', 'ws-1');
    svc.forget(second.id);
    expect(store.getMemoryDigest('s-2')).toBeNull();

    // consolidate：整理归档后摘要失效
    svc.create({ content: '发布前必须同步更新版本号和更新日志', scope: 'user', category: 'convention' });
    store.insertMemory({
      id: 'legacy-dup',
      title: 'legacy',
      content: '发布前必须同步更新版本号和更新日志！',
      scope: 'user',
      category: 'convention',
      tags: [],
      pinned: false,
      enabled: true,
      source: 'manual',
      sourceRef: 'manual',
      confidence: 1,
      sessionId: null,
      workspaceId: null,
      agentId: null,
      createdAt: now - 1000,
      updatedAt: now - 1000,
      lastUsedAt: null,
      useCount: 0,
    });
    svc.getSessionDigest('s-2', 'ws-1');
    const res = svc.consolidate();
    expect(res.merged).toBe(1);
    expect(store.getMemoryDigest('s-2')).toBeNull();

    // restoreArchive
    svc.getSessionDigest('s-2', 'ws-1');
    const archive = svc.listArchive(null);
    expect(archive.length).toBe(1);
    for (const m of store.listMemories({ enabled: true, limit: 100 })) svc.forget(m.id);
    const restored = svc.restoreArchive(archive[0].id);
    expect(restored.content).toContain('版本号');
    expect(store.getMemoryDigest('s-2')).toBeNull();

    // deleteArchive：再造一条归档后删除，摘要失效
    svc.create({ content: '代码评审必须给出可复验命令', scope: 'user', category: 'convention' });
    store.insertMemory({
      id: 'legacy-dup-2',
      title: 'legacy-2',
      content: '代码评审必须给出可复验命令！',
      scope: 'user',
      category: 'convention',
      tags: [],
      pinned: false,
      enabled: true,
      source: 'manual',
      sourceRef: 'manual',
      confidence: 1,
      sessionId: null,
      workspaceId: null,
      agentId: null,
      createdAt: now - 2000,
      updatedAt: now - 2000,
      lastUsedAt: null,
      useCount: 0,
    });
    const merged = svc.consolidate();
    expect(merged.merged).toBe(1);
    const arch2 = svc.listArchive(null);
    expect(arch2.length).toBe(1);
    svc.getSessionDigest('s-2', 'ws-1');
    svc.deleteArchive(arch2[0].id);
    expect(store.getMemoryDigest('s-2')).toBeNull();
  });

  test('记忆工具拆为 9 个具名工具：中文描述、必填参数与枚举不变，builtinToolDefs 不再暴露旧名', () => {
    const NAMES = [
      'add_memory',
      'search_memory',
      'list_memories',
      'update_memory',
      'forget_memory',
      'list_memory_candidates',
      'decide_memory_candidate',
      'dismiss_memory_candidate',
      'consolidate_memories',
    ];
    const defs = builtinToolDefs();
    const byName = new Map(defs.map((d) => [d.function.name, d.function]));
    for (const name of NAMES) expect(byName.has(name)).toBe(true);
    expect([...MEMORY_TOOL_NAMES].map(String).sort()).toEqual([...NAMES].sort());
    expect([...LEGACY_MEMORY_TOOL_NAMES].map(String).sort()).toEqual(['memory', 'memory_save', 'memory_search']);
    // 旧单工具与旧别名不再出现在工具定义里（仅执行层与只读白名单保留兼容）
    for (const legacy of ['memory', 'memory_search', 'memory_save']) expect(byName.has(legacy)).toBe(false);

    const params = (name: string): any => byName.get(name)!.parameters;
    const required = (name: string): string[] => params(name).required ?? [];
    const prop = (name: string, key: string): any => (params(name).properties ?? {})[key];

    expect(required('add_memory')).toEqual(['text']);
    expect(required('search_memory')).toEqual(['query']);
    expect(required('list_memories')).toEqual([]);
    expect(required('update_memory')).toEqual(['id', 'text']);
    expect(required('forget_memory')).toEqual(['id']);
    expect(required('list_memory_candidates')).toEqual([]);
    expect(required('decide_memory_candidate')).toEqual(['id', 'decision']);
    expect(required('dismiss_memory_candidate')).toEqual(['id']);
    expect(required('consolidate_memories')).toEqual([]);
    expect(Object.keys(params('consolidate_memories').properties ?? {})).toEqual([]);

    // 枚举不变：scope global|project、kind 5 项、decision promote|dismiss
    for (const name of ['add_memory', 'search_memory', 'list_memories']) {
      expect(prop(name, 'scope').enum).toEqual(['global', 'project']);
    }
    for (const name of ['add_memory', 'update_memory']) {
      expect(prop(name, 'kind').enum).toEqual(['pref', 'project', 'pitfall', 'decision', 'tool']);
    }
    expect(prop('decide_memory_candidate', 'decision').enum).toEqual(['promote', 'dismiss']);
    // 全量扫一遍：凡声明了 scope/kind/decision 的工具，枚举都不能变形
    for (const name of NAMES) {
      const props = params(name).properties ?? {};
      for (const [key, schema] of Object.entries<any>(props)) {
        if (key === 'scope') expect(schema.enum).toEqual(['global', 'project']);
        if (key === 'kind') expect(schema.enum).toEqual(['pref', 'project', 'pitfall', 'decision', 'tool']);
        if (key === 'decision') expect(schema.enum).toEqual(['promote', 'dismiss']);
      }
    }

    // 提示词（工具描述）：中文触发条件说明，不沿用旧英文描述，且都点明长期记忆
    for (const name of NAMES) {
      const desc: string = byName.get(name)!.description;
      expect(desc.length).toBeGreaterThan(8);
      expect(desc).toContain('记忆');
      expect(desc).not.toContain('Read and write durable cross-session facts');
    }
  });

  test('executeBuiltinTool：具名记忆工具映射到 ctx.memory，旧名 memory / memory_search / memory_save 仍兼容', async () => {
    const memoryFn = jest.fn((args: any) => ({ success: true, result: `ok:${args?.action}` }));
    const searchFn = jest.fn((args: any) => ({ success: true, result: `hits:${args?.query ?? ''}` }));
    const saveFn = jest.fn((args: any) => ({ success: true, result: 'saved' }));
    const ctx: any = { memory: { memory: memoryFn, search: searchFn, save: saveFn } };
    const lastMemoryArg = () => memoryFn.mock.calls[memoryFn.mock.calls.length - 1][0];

    const added = await executeBuiltinTool(
      'add_memory',
      { text: '回答默认使用简体中文', scope: 'project', kind: 'pref' },
      ctx
    );
    expect(added.success).toBe(true);
    expect(lastMemoryArg()).toMatchObject({ action: 'add', text: '回答默认使用简体中文', scope: 'project', kind: 'pref' });

    const found = await executeBuiltinTool('search_memory', { query: '包管理器', limit: 5, scope: 'project' }, ctx);
    expect(found.success).toBe(true);
    expect(searchFn).toHaveBeenLastCalledWith(expect.objectContaining({ query: '包管理器', limit: 5, scope: 'project' }));

    await executeBuiltinTool('list_memories', { scope: 'global', limit: 10 }, ctx);
    expect(lastMemoryArg()).toMatchObject({ action: 'list', scope: 'global', limit: 10 });

    await executeBuiltinTool('update_memory', { id: 'm-1', text: '更新后的事实', kind: 'pitfall' }, ctx);
    expect(lastMemoryArg()).toMatchObject({ id: 'm-1', text: '更新后的事实', kind: 'pitfall' });
    expect(['replace', 'update']).toContain(lastMemoryArg().action);

    await executeBuiltinTool('forget_memory', { id: 'm-1' }, ctx);
    expect(lastMemoryArg()).toMatchObject({ action: 'forget', id: 'm-1' });

    await executeBuiltinTool('list_memory_candidates', { limit: 3 }, ctx);
    expect(lastMemoryArg()).toMatchObject({ action: 'candidates', limit: 3 });

    await executeBuiltinTool('decide_memory_candidate', { id: 'c-1', decision: 'promote', reason: '用户明确要求' }, ctx);
    expect(lastMemoryArg()).toMatchObject({ action: 'decide', id: 'c-1', decision: 'promote', reason: '用户明确要求' });

    await executeBuiltinTool('dismiss_memory_candidate', { id: 'c-2' }, ctx);
    expect(lastMemoryArg()).toMatchObject({ action: 'dismiss', id: 'c-2' });

    await executeBuiltinTool('consolidate_memories', {}, ctx);
    expect(lastMemoryArg()).toMatchObject({ action: 'consolidate' });

    // 旧名兼容（模型历史习惯 / 旧会话）
    const legacyMemory = await executeBuiltinTool('memory', { action: 'add', text: '旧名写入' }, ctx);
    expect(legacyMemory.success).toBe(true);
    expect(lastMemoryArg()).toMatchObject({ action: 'add', text: '旧名写入' });
    const legacySearch = await executeBuiltinTool('memory_search', { query: '旧名检索' }, ctx);
    expect(legacySearch.success).toBe(true);
    expect(searchFn).toHaveBeenLastCalledWith(expect.objectContaining({ query: '旧名检索' }));
    const legacySave = await executeBuiltinTool('memory_save', { content: '旧名保存', scope: 'project' }, ctx);
    expect(legacySave.success).toBe(true);
    expect(saveFn).toHaveBeenLastCalledWith(expect.objectContaining({ content: '旧名保存', scope: 'project' }));

    // 未注入记忆运行时：明确失败提示（不抛异常）
    const missingAdd = await executeBuiltinTool('add_memory', { text: 'x' }, {} as any);
    expect(missingAdd.success).toBe(false);
    expect(String(missingAdd.error)).toContain('长期记忆');
    const missingSearch = await executeBuiltinTool('search_memory', { query: 'x' }, {} as any);
    expect(missingSearch.success).toBe(false);
    expect(String(missingSearch.error)).toContain('长期记忆');
  });
});
