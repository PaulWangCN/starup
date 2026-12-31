import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { WebStore } from '../store';
import { WebMemoryService } from '../memory';

describe('长期记忆：query 搜索过滤与 title 字段移除迁移', () => {
  let tmp: string;
  let store: WebStore;
  let svc: WebMemoryService;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'starup-memory-search-'));
    store = new WebStore(tmp);
    svc = new WebMemoryService(store, () => 1_700_000_000_000);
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

  test('list({query}) 按 content / tags 过滤，中文与 ASCII 大小写不敏感，无匹配返回空，空 query 返回全部', () => {
    const a = svc.create({
      content: '提交信息统一使用中文描述',
      scope: 'user',
      category: 'convention',
      tags: ['git', 'commit'],
    });
    const b = svc.create({
      content: '回复风格保持简洁并给出验证命令',
      scope: 'user',
      category: 'preference',
      tags: ['style'],
    });
    const c = svc.create({
      content: '部署脚本位于 scripts/deploy.sh',
      scope: 'project',
      category: 'convention',
      workspaceId: 'ws-1',
      tags: ['deploy', 'ops'],
    });
    const d = svc.create({
      content: '临时禁用：夜间不自动发布',
      scope: 'user',
      category: 'fact',
      enabled: false,
      tags: ['night'],
    });

    // 中文关键词命中 content
    expect(svc.list({ query: '中文' }).map((m) => m.id)).toEqual([a.id]);
    // ASCII 大小写不敏感（content 中的 deploy 与 tags 中的 git）
    expect(svc.list({ query: 'DEPLOY' }).map((m) => m.id)).toContain(c.id);
    expect(svc.list({ query: 'GIT' }).map((m) => m.id)).toEqual([a.id]);
    // 仅命中 tags JSON 文本
    expect(svc.list({ query: 'night' }).map((m) => m.id)).toEqual([d.id]);
    // 无匹配返回空
    expect(svc.list({ query: '不存在的关键词xyz' })).toEqual([]);
    // 空 query 不过滤，返回全部
    expect(svc.list({ query: '' })).toHaveLength(4);

    // 返回记录已不含 title 字段
    for (const rec of svc.list({ query: '中文' })) {
      expect('title' in rec).toBe(false);
    }

    // query 与 scope / category / enabled 组合
    expect(svc.list({ query: '中文', scope: 'project' })).toEqual([]);
    expect(svc.list({ query: '简洁', scope: 'user' }).map((m) => m.id)).toEqual([b.id]);
    expect(svc.list({ query: '简洁', category: 'convention' })).toEqual([]);
    expect(svc.list({ query: '夜间', enabled: false }).map((m) => m.id)).toEqual([d.id]);
    expect(svc.list({ query: '夜间', enabled: true })).toEqual([]);
    expect(svc.list({ query: 'deploy', scope: 'project', category: 'convention', enabled: true }).map((m) => m.id)).toEqual([
      c.id,
    ]);
  });

  test('旧库迁移：含 title 列的旧 memories 表在打开时一次性幂等删列，原有数据保留', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'starup-memory-migrate-'));
    const dbPath = path.join(dir, 'web.db');
    const legacy = new DatabaseSync(dbPath);
    legacy.exec(`
      CREATE TABLE memories (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        content TEXT NOT NULL,
        scope TEXT NOT NULL DEFAULT 'user',
        category TEXT NOT NULL DEFAULT 'fact',
        tags TEXT NOT NULL DEFAULT '[]',
        pinned INTEGER NOT NULL DEFAULT 0,
        enabled INTEGER NOT NULL DEFAULT 1,
        source TEXT NOT NULL DEFAULT 'manual',
        confidence REAL NOT NULL DEFAULT 1,
        session_id TEXT,
        workspace_id TEXT,
        agent_id TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        last_used_at INTEGER,
        use_count INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX idx_memories_scope ON memories(scope, enabled, updated_at);
      CREATE INDEX idx_memories_session ON memories(session_id);
      CREATE INDEX idx_memories_workspace ON memories(workspace_id);
      INSERT INTO memories (id, title, content, scope, category, tags, pinned, enabled, source, confidence, created_at, updated_at, use_count)
      VALUES ('old-1', '旧标题', '旧库里的中文记忆：发布前必须跑完整测试', 'user', 'convention', '["legacy"]', 0, 1, 'manual', 1, 1700000000000, 1700000000000, 0);
    `);
    legacy.close();

    const migrated = new WebStore(dir);
    try {
      const cols = (migrated as any).db.prepare('PRAGMA table_info(memories)').all() as Array<{ name: string }>;
      expect(cols.map((c) => c.name)).not.toContain('title');
      expect(cols.map((c) => c.name)).toContain('content');

      const old = migrated.getMemory('old-1');
      expect(old).not.toBeNull();
      expect(old?.content).toBe('旧库里的中文记忆：发布前必须跑完整测试');
      expect(old && 'title' in (old as any)).toBe(false);
      expect(migrated.listMemories({ query: '中文记忆' }).map((m) => m.id)).toEqual(['old-1']);

      // 删列后新写入不再带 title（旧表 title 为 NOT NULL 时也能正常插入）
      const svc2 = new WebMemoryService(migrated, () => 1_700_000_000_000);
      const created = svc2.create({ content: '迁移后新增的记忆：提交信息使用中文', scope: 'user', category: 'convention' });
      expect(migrated.listMemories({ query: '迁移后' }).map((m) => m.id)).toEqual([created.id]);
      expect(migrated.listMemories({ limit: 100 })).toHaveLength(2);
    } finally {
      migrated.close();
    }

    // 再次打开同一库：迁移幂等，不报错、数据仍在
    const reopened = new WebStore(dir);
    try {
      const cols = (reopened as any).db.prepare('PRAGMA table_info(memories)').all() as Array<{ name: string }>;
      expect(cols.map((c) => c.name)).not.toContain('title');
      expect(reopened.listMemories({ limit: 100 })).toHaveLength(2);
    } finally {
      reopened.close();
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
  });
});
