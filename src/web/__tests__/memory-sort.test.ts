import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  WebStore,
  MEMORY_SORT_SQL,
  resolveMemorySort,
} from '../store';
import { WebMemoryService } from '../memory';
import { WebRunner } from '../runner';
import { createWebApp } from '../app';

describe('长期记忆：列表按引用次数排序（sort 白名单）', () => {
  let tmp: string;
  let store: WebStore;
  let clock: number;
  let svc: WebMemoryService;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'starup-memory-sort-'));
    store = new WebStore(tmp);
    clock = 1_700_000_000_000;
    svc = new WebMemoryService(store, () => clock);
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

  /** 创建一条记忆，可选地改写 useCount / updatedAt / pinned（用于构造排序场景）。 */
  const add = (
    content: string,
    extra: Record<string, any> = {},
    order: { useCount?: number; updatedAt?: number; pinned?: boolean } = {}
  ): string => {
    clock += 1000;
    const rec = svc.create({ content, scope: 'user', category: 'fact', ...extra });
    if (order.useCount !== undefined || order.updatedAt !== undefined || order.pinned !== undefined) {
      store.updateMemory(rec.id, order);
    }
    return rec.id;
  };

  test('排序白名单常量与解析：非法值返回 undefined，不落 SQL 拼接', () => {
    expect(resolveMemorySort('uses_desc')).toBe('uses_desc');
    expect(resolveMemorySort('uses_asc')).toBe('uses_asc');
    expect(resolveMemorySort(undefined)).toBeUndefined();
    expect(resolveMemorySort('')).toBeUndefined();
    expect(resolveMemorySort('foo')).toBeUndefined();
    expect(resolveMemorySort('constructor')).toBeUndefined();
    expect(resolveMemorySort(['uses_desc'])).toBeUndefined();
    expect(resolveMemorySort('uses_desc ')).toBeUndefined();
    // 白名单 SQL 片段固定、不含任何用户输入占位
    expect(MEMORY_SORT_SQL.uses_desc).toBe('use_count DESC, updated_at DESC, rowid DESC');
    expect(MEMORY_SORT_SQL.uses_asc).toBe('use_count ASC, updated_at DESC, rowid DESC');
  });

  test('默认排序不变：pinned → updated_at 新到旧 → rowid 新到旧；非法 sort 与不传完全一致', () => {
    const pinnedOld = add('发布前先跑全量回归测试', {}, { pinned: true, useCount: 0, updatedAt: 5000 });
    const midNew = add('数据库迁移前先备份 web.db 文件', {}, { useCount: 9, updatedAt: 4000 });
    const midOld = add('前端图标统一使用 lucide-react 组件', {}, { useCount: 1, updatedAt: 3000 });
    const midNewer = add('提交信息用中文写明改动原因', {}, { useCount: 1, updatedAt: 4000 });
    const tieOld = add('代理出口需要经过内网网关', {}, { useCount: 2, updatedAt: 4000 });
    const tieNew = add('测试夹具统一放在临时目录并清理', {}, { useCount: 2, updatedAt: 4000 });

    // 置顶优先；其余按 updated_at 新到旧（9 条并列 4000 的按 rowid 新到旧），最后是 3000 的 midOld
    const expectedDefault = [pinnedOld, tieNew, tieOld, midNewer, midNew, midOld];
    const ids = (list: Array<{ id: string }>) => list.map((m) => m.id);

    // 不传 sort
    expect(ids(svc.list({}))).toEqual(expectedDefault);
    expect(ids(store.listMemories({}))).toEqual(expectedDefault);
    // 空串与各种非法值：静默回退默认排序，结果逐项一致
    for (const bad of ['', 'foo', 'use_count; DROP TABLE memories', 'uses_desc ', 'USES_DESC', 'constructor', '__proto__']) {
      expect(ids(svc.list({ sort: bad }))).toEqual(expectedDefault);
    }
    // 注入尝试后表与数据仍完好
    expect(store.listMemories({})).toHaveLength(6);
  });

  test('uses_desc / uses_asc 严格按 useCount 排序，同值时 updated_at 新到旧 + rowid 稳定兜底', () => {
    const a = add('引用零次的零号记忆', {}, { useCount: 0, updatedAt: 4100 });
    const b = add('引用九次的高频记忆', {}, { useCount: 9, updatedAt: 1200 });
    const c = add('引用一次的较旧记忆', {}, { useCount: 1, updatedAt: 2000 });
    const d = add('引用一次的较新记忆', {}, { useCount: 1, updatedAt: 2600 });
    const e = add('同值与同更新时间先插入', {}, { useCount: 2, updatedAt: 3000 });
    const f = add('同值与同更新时间后插入', {}, { useCount: 2, updatedAt: 3000 });

    const ids = (list: Array<{ id: string }>) => list.map((m) => m.id);

    // 降序：9 → 2,2（同 useCount 同 updated_at，rowid 新到旧：f 在 e 前）→ 1,1（updated_at 2600 > 2000）→ 0
    const desc = [b, f, e, d, c, a];
    expect(ids(svc.list({ sort: 'uses_desc' }))).toEqual(desc);
    expect(ids(store.listMemories({ sort: 'uses_desc', limit: 500 }))).toEqual(desc);
    // 升序：0 → 1,1（同 useCount 时仍是 updated_at 新到旧：d 在 c 前）→ 2,2（f 在 e 前）→ 9
    const asc = [a, d, c, f, e, b];
    expect(ids(svc.list({ sort: 'uses_asc' }))).toEqual(asc);
    expect(ids(store.listMemories({ sort: 'uses_asc', limit: 500 }))).toEqual(asc);

    // 重复调用结果确定一致
    for (let i = 0; i < 3; i++) {
      expect(ids(svc.list({ sort: 'uses_desc' }))).toEqual(desc);
      expect(ids(svc.list({ sort: 'uses_asc' }))).toEqual(asc);
    }

    // 按引用次数排序时不保留 pinned 优先：置顶项仍按 useCount 归位
    store.updateMemory(a, { pinned: true });
    expect(ids(svc.list({ sort: 'uses_desc' }))).toEqual(desc);
    expect(ids(svc.list({ sort: 'uses_asc' }))).toEqual(asc);
    // 默认排序下置顶项回到最前
    expect(ids(svc.list({ sort: 'foo' }))[0]).toBe(a);
  });

  test('排序与筛选（enabled / scope / category / query）组合时同时生效且交集正确', () => {
    const a = add(
      '夜间需要关注 pytest 回归结果',
      { scope: 'user', category: 'convention', enabled: true, tags: ['nightwatch'] },
      { useCount: 1, updatedAt: 1100 }
    );
    const b = add(
      '提交前必须检查 pytest 覆盖率',
      { scope: 'user', category: 'convention', enabled: false, tags: ['nightwatch'] },
      { useCount: 5, updatedAt: 1200 }
    );
    const c = add(
      '部署脚本统一使用 bash 编写',
      { scope: 'project', workspaceId: 'ws-1', category: 'convention', enabled: true, tags: ['nightwatch'] },
      { useCount: 3, updatedAt: 1300 }
    );
    const d = add(
      '回答默认使用简体中文',
      { scope: 'user', category: 'preference', enabled: true },
      { useCount: 9, updatedAt: 1400 }
    );

    const ids = (list: Array<{ id: string }>) => list.map((m) => m.id);

    // 仅排序
    expect(ids(svc.list({ sort: 'uses_desc' }))).toEqual([d, b, c, a]);
    expect(ids(svc.list({ sort: 'uses_asc' }))).toEqual([a, c, b, d]);
    // 排序 + enabled
    expect(ids(svc.list({ sort: 'uses_desc', enabled: true }))).toEqual([d, c, a]);
    expect(ids(svc.list({ sort: 'uses_asc', enabled: true }))).toEqual([a, c, d]);
    // 排序 + scope / workspaceId
    expect(ids(svc.list({ sort: 'uses_desc', scope: 'project', workspaceId: 'ws-1' }))).toEqual([c]);
    expect(ids(svc.list({ sort: 'uses_asc', scope: 'user' }))).toEqual([a, b, d]);
    // 排序 + category
    expect(ids(svc.list({ sort: 'uses_desc', category: 'convention' }))).toEqual([b, c, a]);
    // 排序 + query（命中 tags 文本）
    expect(ids(svc.list({ sort: 'uses_desc', query: 'nightwatch' }))).toEqual([b, c, a]);
    expect(ids(svc.list({ sort: 'uses_asc', query: 'nightwatch' }))).toEqual([a, c, b]);
    // 排序 + 多条件交集
    expect(ids(svc.list({ sort: 'uses_desc', query: 'nightwatch', enabled: true, scope: 'user' }))).toEqual([a]);
    expect(ids(svc.list({ sort: 'uses_desc', query: 'nightwatch', enabled: false }))).toEqual([b]);
    // 交集为空
    expect(svc.list({ sort: 'uses_desc', query: 'nightwatch', scope: 'session', sessionId: 's-none' })).toEqual([]);
    // 非法 sort 与筛选组合仍回退默认排序（pinned → updated_at 新到旧）
    expect(ids(svc.list({ sort: 'DROP TABLE', query: 'nightwatch' }))).toEqual([c, b, a]);
  });

  test('HTTP GET /api/memory：sort 透传与非法值回退', async () => {
    const a = add('夜间需要关注 pytest 回归结果', {}, { useCount: 1, updatedAt: 1100 });
    const b = add('提交前必须检查 pytest 覆盖率', {}, { useCount: 7, updatedAt: 1200 });
    const c = add('部署脚本统一使用 bash 编写', {}, { useCount: 3, updatedAt: 1300 });

    const runner = new WebRunner(store, {} as any, () => undefined);
    const ctx = createWebApp(store, {} as any, runner, { apiOnly: true } as any);
    const server = http.createServer(ctx.app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as any).port}/api`;
    const getIds = async (q: string) => {
      const res = await fetch(`${base}/memory${q}`);
      expect(res.status).toBe(200);
      const data: any = await res.json();
      return (data.memories as any[]).map((m: any) => m.id);
    };
    try {
      expect(await getIds('?sort=uses_desc')).toEqual([b, c, a]);
      expect(await getIds('?sort=uses_asc')).toEqual([a, c, b]);
      // 非法 / 空 sort 静默回退默认排序（这里是 updated_at 新到旧：c, b, a；pinned 由下方补测）
      const fallback = [c, b, a];
      expect(await getIds('')).toEqual(fallback);
      expect(await getIds('?sort=')).toEqual(fallback);
      expect(await getIds('?sort=foo')).toEqual(fallback);
      expect(await getIds('?sort=use_count%3B%20DROP%20TABLE%20memories')).toEqual(fallback);
      // 重复传参（数组）同样回退默认
      expect(await getIds('?sort=uses_desc&sort=uses_asc')).toEqual(fallback);
      // 排序 + 筛选组合
      expect(await getIds('?sort=uses_desc&query=pytest')).toEqual([b, a]);
      expect(await getIds('?sort=uses_asc&query=pytest')).toEqual([a, b]);
      // 置顶项默认排序在最前，但按引用次数排序时仍按 useCount 归位
      store.updateMemory(a, { pinned: true });
      expect(await getIds('')).toEqual([a, c, b]);
      expect(await getIds('?sort=foo')).toEqual([a, c, b]);
      expect(await getIds('?sort=uses_desc')).toEqual([b, c, a]);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await (runner as any).shutdown?.();
    }
  });
});
