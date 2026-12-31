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

  test('只读上下文只允许 search/list/candidates', () => {
    const read = parse(svc.runTool({ action: 'list' }, {}, { readonly: true }));
    expect(read.ok).toBe(true);
    const write = parse(svc.runTool({ action: 'add', text: '不应该写入' }, {}, { readonly: true }));
    expect(write.ok).toBe(false);
    const unknown = parse(svc.runTool({ action: 'bogus' }, {}));
    expect(unknown.ok).toBe(false);
    expect(unknown.reason).toContain('unknown memory action');
  });

  test('候选记忆：触发词捕获 → 会话摘要列出 → 裁决 24h 生效', () => {
    // 既无正式记忆也无候选（冷启动死锁修复）：仍注入最小记忆指引块并落库缓存，让模型知道何时/如何用具名记忆工具
    const emptyDigest = svc.getSessionDigest('s-empty', 'ws-1', { workspacePath: 'D:\\proj' });
    expect(emptyDigest.block).toContain('<memory-context>');
    expect(emptyDigest.block).toContain('</memory-context>');
    expect(emptyDigest.block).toContain('search_memory');
    expect(emptyDigest.block).toContain('list_memories');
    expect(emptyDigest.block).toContain('add_memory');
    expect(emptyDigest.block).toContain('decide_memory_candidate');
    expect(emptyDigest.block).not.toContain('\n[global]');
    expect(emptyDigest.block).not.toContain('[candidates]');
    expect(emptyDigest.tokens).toBe(Math.ceil(emptyDigest.block.length / 4));
    // 冷启动指引同样按会话缓存（复用同一份文本）
    expect(svc.getSessionDigest('s-empty', 'ws-1', { workspacePath: 'D:\\proj' }).block).toBe(emptyDigest.block);

    // 仅有候选、没有任何正式记忆：仍注入候选段与具名记忆工具使用指引
    svc.captureCandidate('session-abcdef123456', 'ws-1', '以后回复请记住用简体中文');
    const candidateDigest = svc.getSessionDigest('s-empty', 'ws-1', { workspacePath: 'D:\\proj' });
    expect(candidateDigest.block).toContain('<memory-context>');
    expect(candidateDigest.block).toContain('[candidates]');
    expect(candidateDigest.block).toContain('简体中文');
    expect(candidateDigest.block).toContain('model has not judged it yet');
    expect(candidateDigest.block).toContain('decide_memory_candidate');
    expect(candidateDigest.block).not.toContain('\n[global]');
    expect(candidateDigest.block).not.toContain('\n[project ');
    expect(candidateDigest.tokens).toBe(Math.ceil(candidateDigest.block.length / 4));
    // 同一 session 摘要首次生成后落库复用（不随轮次变化）
    expect(svc.getSessionDigest('s-empty', 'ws-1', { workspacePath: 'D:\\proj' }).block).toBe(candidateDigest.block);

    svc.create({ content: '代码风格遵循仓库现有约定', scope: 'user', category: 'convention' });
    const cands = svc.listCandidates({ workspaceId: 'ws-1' });
    expect(cands.length).toBeGreaterThanOrEqual(1);
    const cand = cands[0];
    expect(cand.text).toContain('简体中文');
    expect(cand.scope).toBe('project');

    const digest = svc.getSessionDigest('s-1', 'ws-1', { workspacePath: 'D:\\proj', touch: true });
    expect(digest.block).toContain('[global]');
    expect(digest.block).not.toContain('\n[project '); // 无项目正式记忆 → 没有 project 段（kind 显示为 [project] 的行不算）
    expect(digest.block).toContain('[candidates]');
    expect(digest.block).toContain(cand.id);
    expect(digest.block).toContain(cand.src);
    expect(digest.block).toContain('model has not judged it yet');

    // 写入正式记忆后摘要缓存失效：同一会话下一轮重新生成并包含新记忆
    svc.create({ content: '提交信息使用中文', scope: 'user', category: 'convention' });
    const regenerated = svc.getSessionDigest('s-1', 'ws-1').block;
    expect(regenerated).not.toBe(digest.block);
    expect(regenerated).toContain('提交信息使用中文');

    // 模型裁决：24h 内不生效，用户可覆盖
    const verdict = svc.decideCandidate(cand.id, 'promote', '用户明确要求长期记住');
    expect(verdict.applied).toBe(false);
    expect(svc.getSessionDigest('s-2', 'ws-1', { workspacePath: 'D:\\proj' }).block).toContain('model suggests promote');
    expect(store.listMemories({} as any).some((m: any) => m.content.includes('简体中文'))).toBe(false);

    now += 24 * 60 * 60 * 1000 + 1000;
    const applied = svc.applyDueCandidates();
    expect(applied.promoted).toBe(1);
    expect(store.listMemories({} as any).some((m: any) => m.content.includes('简体中文'))).toBe(true);
  });

  test('用户立即采纳/忽略候选', () => {
    svc.create({ content: '默认使用 pnpm', scope: 'user', category: 'preference' });
    svc.captureCandidate('s-1', 'ws-1', '记住：我习惯用 pnpm 而不是 npm');
    const cand = svc.listCandidates({ workspaceId: 'ws-1' })[0];
    const res = svc.decideCandidate(cand.id, 'promote', '用户采纳', { applyNow: true });
    expect(res.applied).toBe(true);
    expect(res.candidate).toBeNull();
    expect(store.listMemories({} as any).some((m: any) => m.content.includes('pnpm'))).toBe(true);

    svc.captureCandidate('s-1', 'ws-1', '记住：不要自动提交代码');
    const cand2 = svc.listCandidates({ workspaceId: 'ws-1' })[0];
    const res2 = svc.decideCandidate(cand2.id, 'dismiss', '一次性要求', { applyNow: true });
    expect(res2.applied).toBe(true);
    expect(store.listMemories({} as any).some((m: any) => m.content.includes('自动提交'))).toBe(false);
  });

  test('整理：合并近似重复到归档并支持恢复，7 天自动整理', () => {
    svc.create({ content: '项目使用 Node.js 24 运行时版本', scope: 'user', category: 'convention' });
    // 绕过 create 的 0.85 查重阈值，直接塞一条相似度介于阈值间的旧记录模拟历史重复
    const now0 = now;
    store.insertMemory({
      id: 'legacy-dup',
      title: 'legacy',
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

  test('HTTP 路由：增删查、候选裁决、整理、归档与设置校验', async () => {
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

      svc.captureCandidate('sess-http', 'ws-http', '记住：团队统一用 pnpm');
      // 未传 workspaceId：返回全部候选（含带 workspace_id 的项目候选）
      const allCands = await call('GET', '/memory/candidates?includeDecided=1');
      expect(allCands.status).toBe(200);
      const anyCand = allCands.data.candidates.find((c: any) => c.text.includes('pnpm'));
      expect(anyCand).toBeTruthy();
      expect(anyCand.workspaceId).toBe('ws-http');
      // 默认只列待处理候选，数量与 stats.candidates 一致
      const pendingCands = await call('GET', '/memory/candidates');
      expect(pendingCands.status).toBe(200);
      expect(pendingCands.data.candidates.some((c: any) => c.text.includes('pnpm'))).toBe(true);
      expect(pendingCands.data.candidates.length).toBe(pendingCands.data.stats.candidates);
      // 显式传 workspaceId：保持「该工作区 + 全局」语义，不返回其它工作区的项目候选
      const otherWs = await call('GET', '/memory/candidates?includeDecided=1&workspaceId=other-ws');
      expect(otherWs.status).toBe(200);
      expect(otherWs.data.candidates.find((c: any) => c.text.includes('pnpm'))).toBeUndefined();
      const cands = await call('GET', '/memory/candidates?includeDecided=1&workspaceId=ws-http');
      expect(cands.status).toBe(200);
      const cand = cands.data.candidates.find((c: any) => c.text.includes('pnpm'));
      expect(cand).toBeTruthy();

      const decided = await call('POST', `/memory/candidates/${cand.id}/decide`, {
        decision: 'promote',
        reason: '用户确认',
      });
      expect(decided.status).toBe(200);
      expect(decided.data.applied).toBe(true);
      expect(decided.data.memory.content).toContain('pnpm');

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
