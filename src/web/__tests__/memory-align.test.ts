import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { WebStore } from '../store';
import { WebMemoryService } from '../memory';
import { WebRunner } from '../runner';
import { createWebApp } from '../app';
import { ConflictError } from '../types';

describe('长期记忆对齐 icex-dsh-memory', () => {
  let tmp: string;
  let store: WebStore;
  let now: number;
  let svc: WebMemoryService;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'starup-memory-align-'));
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

  test('memory 工具输出与插件同构：add/search/replace/forget/list', () => {
    const added = parse(svc.runTool({ action: 'add', scope: 'global', kind: 'pref', text: '回答保持简体中文' }, {}));
    expect(added.ok).toBe(true);
    expect(added.action).toBe('add');
    expect(added.entries).toHaveLength(1);
    expect(added.entries[0]).toMatchObject({ kind: 'pref', text: '回答保持简体中文', scope: 'global' });
    const id = added.entries[0].id;

    // 精确重复：add 不抛错，返回 duplicateOf 指向已有条目
    const dup = parse(svc.runTool({ action: 'add', scope: 'global', kind: 'pref', text: '回答保持简体中文' }, {}));
    expect(dup.ok).toBe(false);
    expect(dup.duplicateOf).toBe(id);

    // 中文二元组分词可检索到
    const found = parse(svc.runTool({ action: 'search', scope: 'global', query: '简体中文' }, {}));
    expect(found.ok).toBe(true);
    expect(found.entries.map((e: any) => e.id)).toContain(id);

    // search 空查询返回最新条目；list 只列当前 scope
    parse(svc.runTool({ action: 'add', scope: 'project', kind: 'project', text: '部署前必须跑完整测试' }, { workspaceId: 'ws-1' }));
    const listGlobal = parse(svc.runTool({ action: 'list', scope: 'global' }, { workspaceId: 'ws-1' }));
    expect(listGlobal.entries).toHaveLength(1);
    const listProject = parse(svc.runTool({ action: 'list', scope: 'project' }, { workspaceId: 'ws-1' }));
    expect(listProject.entries).toHaveLength(1);
    expect(listProject.entries[0].text).toContain('部署前');

    // replace 更新文本与 kind
    const replaced = parse(svc.runTool({ action: 'replace', id, kind: 'decision', text: '回答默认使用简体中文' }, {}));
    expect(replaced.ok).toBe(true);
    expect(replaced.entries[0]).toMatchObject({ id, kind: 'decision', text: '回答默认使用简体中文' });

    // forget 硬删除
    const forgotten = parse(svc.runTool({ action: 'forget', id }, {}));
    expect(forgotten.ok).toBe(true);
    expect(store.getMemory(id)).toBeNull();
    const again = parse(svc.runTool({ action: 'forget', id }, {}));
    expect(again.ok).toBe(false);
  });

  test('文本约束：≤200 字、拒绝密钥、中文二元组相似度去重', () => {
    const long = parse(svc.runTool({ action: 'add', text: '长'.repeat(201) }, {}));
    expect(long.ok).toBe(false);
    expect(long.reason).toContain('200');

    const secret = parse(svc.runTool({ action: 'add', text: 'api_key=sk-abcdef1234567890' }, {}));
    expect(secret.ok).toBe(false);

    svc.create({ content: '发布前必须同步更新版本号和更新日志', scope: 'user', category: 'convention' });
    expect(() => svc.create({ content: '发布前必须同步更新版本号和更新日志！', scope: 'user', category: 'convention' })).toThrow(
      ConflictError
    );
    expect(() => svc.create({ content: '用户偏好深色主题', scope: 'user', category: 'preference' })).not.toThrow();
  });

  test('只读上下文只允许 search/list，候选动作已移除', () => {
    const read = parse(svc.runTool({ action: 'list' }, {}, { readonly: true }));
    expect(read.ok).toBe(true);
    const write = parse(svc.runTool({ action: 'add', text: '不应该写入' }, {}, { readonly: true }));
    expect(write.ok).toBe(false);
    expect(write.reason).toContain('only search, list');
    for (const action of ['candidates', 'decide', 'dismiss']) {
      const gone = parse(svc.runTool({ action }, {}));
      expect(gone.ok).toBe(false);
      expect(gone.reason).toContain('unknown memory action');
    }
    const unknown = parse(svc.runTool({ action: 'bogus' }, {}));
    expect(unknown.ok).toBe(false);
    expect(unknown.reason).toContain('unknown memory action');
  });

  test('冷启动指引与正式记忆摘要：不再出现候选段', () => {
    // 无正式记忆时仍注入最小记忆指引块并落库缓存，让模型知道何时/如何用具名记忆工具
    const emptyDigest = svc.getSessionDigest('s-empty', 'ws-1', { workspacePath: 'D:\\proj' });
    expect(emptyDigest.block).toContain('<memory-context>');
    expect(emptyDigest.block).toContain('</memory-context>');
    expect(emptyDigest.block).toContain('search_memory');
    expect(emptyDigest.block).toContain('list_memories');
    expect(emptyDigest.block).toContain('add_memory');
    expect(emptyDigest.block).not.toContain('decide_memory_candidate');
    expect(emptyDigest.block).not.toContain('[candidates]');
    expect(emptyDigest.block).not.toContain('\n[global]');
    expect(emptyDigest.tokens).toBe(Math.ceil(emptyDigest.block.length / 4));
    // 冷启动指引同样按会话缓存（复用同一份文本）
    expect(svc.getSessionDigest('s-empty', 'ws-1', { workspacePath: 'D:\\proj' }).block).toBe(emptyDigest.block);

    svc.create({ content: '代码风格遵循仓库现有约定', scope: 'user', category: 'convention' });
    const digest = svc.getSessionDigest('s-1', 'ws-1', { workspacePath: 'D:\\proj', touch: true });
    expect(digest.block).toContain('[global]');
    expect(digest.block).not.toContain('\n[project '); // 无项目正式记忆 → 没有 project 段（kind 显示为 [project] 的行不算）
    expect(digest.block).not.toContain('[candidates]');
    expect(digest.block).not.toContain('action=decide');

    // 写入正式记忆后摘要缓存失效：同一会话下一轮重新生成并包含新记忆
    svc.create({ content: '提交信息使用中文', scope: 'user', category: 'convention' });
    const regenerated = svc.getSessionDigest('s-1', 'ws-1').block;
    expect(regenerated).not.toBe(digest.block);
    expect(regenerated).toContain('提交信息使用中文');
  });

  test('正式记忆的 add/replace/forget/search/list/consolidate 不依赖候选机制', () => {
    const added = parse(svc.runTool({ action: 'add', scope: 'project', kind: 'pref', text: '默认使用 pnpm' }, { workspaceId: 'ws-1' }));
    expect(added.ok).toBe(true);
    const id = added.entries[0].id;
    const searched = parse(svc.runTool({ action: 'search', scope: 'project', query: 'pnpm' }, { workspaceId: 'ws-1' }));
    expect(searched.entries.map((e: any) => e.id)).toContain(id);
    const consolidated = parse(svc.runTool({ action: 'consolidate' }, {}));
    expect(consolidated.ok).toBe(true);
    const forgotten = parse(svc.runTool({ action: 'forget', id }, {}));
    expect(forgotten.ok).toBe(true);
    expect(store.getMemory(id)).toBeNull();
  });

  test('search 省略 scope 时跨全局 + 项目检索；显式 scope 只查该作用域', () => {
    svc.runTool({ action: 'add', scope: 'global', kind: 'pref', text: '全局偏好：回答用中文' }, {});
    svc.runTool({ action: 'add', scope: 'project', kind: 'project', text: '项目约定：发布前跑全量测试' }, { workspaceId: 'ws-1' });
    const texts = (raw: string) => parse(raw).entries.map((e: any) => e.text).sort();
    expect(texts(svc.runTool({ action: 'search', query: '' }, { workspaceId: 'ws-1' }))).toEqual(
      ['全局偏好：回答用中文', '项目约定：发布前跑全量测试'].sort()
    );
    expect(texts(svc.runTool({ action: 'search', query: '', scope: 'global' }, { workspaceId: 'ws-1' }))).toEqual([
      '全局偏好：回答用中文',
    ]);
    expect(texts(svc.runTool({ action: 'search', query: '', scope: 'project' }, { workspaceId: 'ws-1' }))).toEqual([
      '项目约定：发布前跑全量测试',
    ]);
  });

  test('整理：合并近似重复到归档并支持恢复，7 天自动整理', () => {
    svc.create({ content: '项目使用 Node.js 24 运行时版本', scope: 'user', category: 'convention' });
    // 绕过 create 的 0.85 查重阈值，直接塞一条相似度介于阈值间的旧记录模拟历史重复
    const now0 = now;
    store.insertMemory({
      id: 'legacy-dup',
      content: '项目使用 Node.js 24 运行时版本！',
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
      createdAt: now0 - 1000,
      updatedAt: now0 - 1000,
      lastUsedAt: null,
      useCount: 0,
    });
    const res = svc.consolidate();
    expect(res.message).toBe(`merged ${res.merged}, archived ${res.archived}`);
    expect(res.merged).toBe(1);
    const archive = svc.listArchive(null);
    expect(archive.length).toBe(1);
    // 归档中的旧条目与保留的新条目相似，直接恢复会冲突；先移除新条目再恢复
    expect(() => svc.restoreArchive(archive[0].id)).toThrow(ConflictError);
    for (const m of store.listMemories({ enabled: true, limit: 100 })) svc.forget(m.id);
    const restored = svc.restoreArchive(archive[0].id);
    expect(restored.content).toContain('Node.js 24');
    expect(svc.listArchive(null).length).toBe(0);
  });

  test('会话摘要预算：超出 maxChars 时丢弃旧条目并提示用 search_memory 检索', () => {
    for (let i = 0; i < 6; i++) {
      now += 1000;
      svc.create({ content: `第${i}条长期偏好：${'内容'.repeat(10)}`, scope: 'user', category: 'preference' });
    }
    svc.updateSettings({ maxInjected: 16, maxChars: 400 });
    const digest = svc.getSessionDigest('s-budget', 'ws-1');
    expect(digest.block.length).toBeLessThan(1400);
    expect(digest.block).toContain('search_memory');
    expect(digest.block).toContain('第5条'); // 新条目保留
  });

  test('HTTP 路由：增删查、整理、归档与设置校验；候选路由已移除', async () => {
    const runner = new WebRunner(store, {} as any, () => undefined);
    const ctx = createWebApp(store, {} as any, runner, { apiOnly: true } as any);
    const server = http.createServer(ctx.app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as any).port}/api`;
    const call = async (method: string, p: string, body?: any) => {
      const res = await fetch(`${base}${p}`, {
        method,
        headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      let data: any = null;
      try {
        data = await res.json();
      } catch {
        /* ignore */
      }
      return { status: res.status, data };
    };
    try {
      const created = await call('POST', '/memory', {
        content: '用户偏好深色主题界面',
        scope: 'user',
        category: 'preference',
      });
      expect(created.status).toBe(201);
      const id = created.data.memory.id;
      expect(id).toBeTruthy();

      const dup = await call('POST', '/memory', { content: '用户偏好深色主题界面', scope: 'user', category: 'preference' });
      expect(dup.status).toBe(409);

      const tooLong = await call('POST', '/memory', { content: '长'.repeat(201) });
      expect(tooLong.status).toBe(400);

      const listed = await call('GET', '/memory?query=%E6%B7%B1%E8%89%B2');
      expect(listed.status).toBe(200);
      expect(listed.data.memories.map((m: any) => m.id)).toContain(id);

      // 候选记忆机制已移除：候选路由 404，统计不再有 candidates 字段，设置不再有 autoExtract
      const candidatesRoute = await call('GET', '/memory/candidates');
      expect(candidatesRoute.status).toBe(404);
      const decideRoute = await call('POST', '/memory/candidates/any-id/decide', { decision: 'promote' });
      expect(decideRoute.status).toBe(404);
      const statsRes = await call('GET', '/memory');
      expect(statsRes.status).toBe(200);
      expect(statsRes.data.stats.candidates).toBeUndefined();
      expect(statsRes.data.settings.autoExtract).toBeUndefined();

      const consolidated = await call('POST', '/memory/consolidate', {});
      expect(consolidated.status).toBe(200);
      expect(consolidated.data.result).toMatchObject({ merged: expect.any(Number), archived: expect.any(Number) });

      const archive = await call('GET', '/memory/archive');
      expect(archive.status).toBe(200);
      expect(Array.isArray(archive.data.archive)).toBe(true);

      const badSettings = await call('PUT', '/memory/settings', { maxChars: 100 });
      expect(badSettings.status).toBe(400);
      const goodSettings = await call('PUT', '/memory/settings', { maxInjected: 12, maxChars: 2000 });
      expect(goodSettings.status).toBe(200);
      expect(goodSettings.data.settings).toMatchObject({ maxInjected: 12, maxChars: 2000 });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await (runner as any).shutdown?.();
    }
  });
});
