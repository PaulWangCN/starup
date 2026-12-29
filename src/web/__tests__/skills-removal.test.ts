/**
 * Skills 体系整体下线后的存量清理迁移测试（不访问外网、不调用真实模型）。
 * 覆盖：
 * - 旧库（含 skill_settings / skill_usage 表、agents.skill_ids 列与引用）+ dataDir/skills 目录 → 启动 WebStore 后一次性清理；
 * - 其它表与业务数据保持完好；
 * - 重复启动幂等；全新空目录正常；
 * - /api/skills 全部路由已移除（404）。
 */
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { WebStore } from '../store';
import { McpManager } from '../mcp';
import { WebRunner } from '../runner';
import { createWebApp } from '../app';
import Database from '../../core/persistence/sqlite';

jest.setTimeout(60000);

function makeLegacyDataDir(tmpRoot: string): string {
  const dataDir = path.join(tmpRoot, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  // 1) 旧库：skill_settings / skill_usage + agents.skill_ids 列（带引用）
  const db = new Database(path.join(dataDir, 'web.db'));
  db.exec(`
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE agents (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      icon TEXT NOT NULL DEFAULT '🤖',
      color TEXT NOT NULL DEFAULT '#6c8cff',
      system_prompt TEXT NOT NULL DEFAULT '',
      model_config_id TEXT,
      model_id TEXT,
      enabled INTEGER NOT NULL DEFAULT 1,
      skill_ids TEXT NOT NULL DEFAULT '[]',
      mcp_server_ids TEXT NOT NULL DEFAULT '[]',
      builtin INTEGER NOT NULL DEFAULT 0,
      role_key TEXT,
      origin TEXT NOT NULL DEFAULT 'user',
      source_task_id TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE skill_settings (
      skill_id TEXT PRIMARY KEY,
      enabled INTEGER NOT NULL DEFAULT 1,
      scope TEXT NOT NULL DEFAULT 'normal',
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE skill_usage (
      skill_id TEXT PRIMARY KEY,
      call_count INTEGER NOT NULL DEFAULT 0,
      last_used_at INTEGER
    );
    CREATE TABLE workspace_keep (
      id TEXT PRIMARY KEY,
      note TEXT NOT NULL
    );
    INSERT INTO skill_settings (skill_id, enabled, scope, updated_at) VALUES ('demo', 1, 'public', 1);
    INSERT INTO skill_usage (skill_id, call_count, last_used_at) VALUES ('demo', 3, 2);
    INSERT INTO agents (id, name, skill_ids, created_at, updated_at)
      VALUES ('agent-legacy', '旧版自建助手', '["demo","other"]', 1, 1);
    INSERT INTO agents (id, name, skill_ids, created_at, updated_at)
      VALUES ('agent-legacy-empty', '无引用助手', '[]', 2, 2);
    INSERT INTO workspace_keep (id, note) VALUES ('keep-1', '其它数据必须完好');
  `);
  db.close();
  // 2) dataDir/skills 目录（含文件）
  fs.mkdirSync(path.join(dataDir, 'skills', 'demo'), { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'skills', 'demo', 'SKILL.md'), '# 演示 Skill\n', 'utf8');
  fs.writeFileSync(path.join(dataDir, 'skills', 'notes.txt'), '随目录一起删除', 'utf8');
  return dataDir;
}

function tableExists(store: WebStore, name: string): boolean {
  return !!(store as any).db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
}

function tableColumns(store: WebStore, name: string): string[] {
  return ((store as any).db.prepare(`PRAGMA table_info(${name})`).all() as Array<{ name: string }>).map(
    (c) => c.name
  );
}

describe('Skills 存量清理迁移', () => {
  test('旧库 + dataDir/skills：建表/注释引用/目录全部清空，其它数据完好', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'starup-skill-removal-'));
    const dataDir = makeLegacyDataDir(tmpRoot);
    const skillsDir = path.join(dataDir, 'skills');
    expect(fs.existsSync(skillsDir)).toBe(true);

    const store = new WebStore(dataDir);
    try {
      // 两张 Skills 表已删除
      expect(tableExists(store, 'skill_settings')).toBe(false);
      expect(tableExists(store, 'skill_usage')).toBe(false);
      // agents.skill_ids 列已移除（或至少值已清空）
      const cols = tableColumns(store, 'agents');
      if (cols.includes('skill_ids')) {
        const rows = (store as any).db
          .prepare('SELECT id, skill_ids FROM agents ORDER BY id')
          .all() as Array<{ id: string; skill_ids: string }>;
        for (const r of rows) expect(JSON.parse(r.skill_ids)).toEqual([]);
      }
      // 磁盘上的 skills 目录已递归删除
      expect(fs.existsSync(skillsDir)).toBe(false);
      // 迁移标记已写入
      expect(store.getSetting('migration_skills_removed')).toBeTruthy();
      // 其它表与数据完好
      expect(tableExists(store, 'workspace_keep')).toBe(true);
      const keep = (store as any).db.prepare('SELECT note FROM workspace_keep WHERE id = ?').get('keep-1') as {
        note: string;
      };
      expect(keep.note).toBe('其它数据必须完好');
      // 旧 Agent 行仍可读出（不再带 skillIds 映射）
      const agent = store.getAgentRow('agent-legacy');
      expect(agent).toBeTruthy();
      expect((agent as any).skillIds).toBeUndefined();
      expect(agent!.name).toBe('旧版自建助手');
      // 新库 schema 的 agents 表不再包含 skill_ids
      expect(cols).not.toContain('skill_ids');
    } finally {
      store.close();
    }
  });

  test('重复启动幂等；无 skills 目录 / 全新空目录都安全', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'starup-skill-removal-idem-'));
    const dataDir = makeLegacyDataDir(tmpRoot);

    const first = new WebStore(dataDir);
    const marker = first.getSetting('migration_skills_removed');
    expect(marker).toBeTruthy();
    first.close();

    // 第二次启动：不报错、标记保持、可正常读写
    const second = new WebStore(dataDir);
    try {
      expect(second.getSetting('migration_skills_removed')).toBe(marker);
      expect(tableExists(second, 'skill_settings')).toBe(false);
      expect(tableExists(second, 'skill_usage')).toBe(false);
      expect(fs.existsSync(path.join(dataDir, 'skills'))).toBe(false);
      // 正常业务仍可用：插入动态专家并读回
      second.insertAgent({
        id: 'agent-dyn-after-migration',
        name: '迁移后动态专家',
        description: '',
        icon: '✦',
        color: '#2c5f63',
        systemPrompt: '',
        modelConfigId: null,
        modelId: null,
        enabled: true,
        mcpServerIds: [],
        builtin: false,
        roleKey: 'expert',
        origin: 'dynamic',
        sourceTaskId: 'task-1',
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });
      expect(second.getAgentRow('agent-dyn-after-migration')?.origin).toBe('dynamic');
    } finally {
      second.close();
    }

    // 全新空目录：正常初始化，无 skills 目录也不会报错
    const freshDir = path.join(tmpRoot, 'fresh');
    const fresh = new WebStore(freshDir);
    try {
      expect(fresh.getSetting('migration_skills_removed')).toBeTruthy();
      expect(tableExists(fresh, 'skill_settings')).toBe(false);
      expect(tableExists(fresh, 'skill_usage')).toBe(false);
      expect(tableColumns(fresh, 'agents')).not.toContain('skill_ids');
      expect(fs.existsSync(path.join(freshDir, 'skills'))).toBe(false);
    } finally {
      fresh.close();
    }
  });

  test('已下线的 /api/skills 路由全部返回 404', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'starup-skill-removal-api-'));
    const dataDir = path.join(tmpRoot, 'data');
    process.env.STARUP_DEFAULT_WORKSPACE_ROOT = path.join(tmpRoot, 'default-workspace-root');
    const store = new WebStore(dataDir);
    const noop = () => undefined;
    const mcp = new McpManager(store, noop);
    const runner = new WebRunner(store, mcp, noop);
    const ctx = createWebApp(store, mcp, runner, { apiOnly: true });
    const server = http.createServer(ctx.app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const port = (server.address() as any).port;
    const call = async (method: string, urlPath: string, body?: any) => {
      const res = await fetch(`http://127.0.0.1:${port}/api${urlPath}`, {
        method,
        headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      await res.text();
      return res.status;
    };
    try {
      expect(await call('GET', '/skills')).toBe(404);
      expect(await call('POST', '/skills', { id: 'x', name: 'x', description: 'x', body: 'x' })).toBe(404);
      expect(await call('PUT', '/skills/x', { name: 'x' })).toBe(404);
      expect(await call('PUT', '/skills/x/toggle', { enabled: false })).toBe(404);
      expect(await call('DELETE', '/skills/x')).toBe(404);
      // settings 响应不再暴露 skillsDir
      const settings = await fetch(`http://127.0.0.1:${port}/api/settings`);
      const data: any = await settings.json();
      expect(data).toBeTruthy();
      expect(data.skillsDir).toBeUndefined();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      try {
        await mcp.shutdown();
      } catch {
        /* ignore */
      }
      try {
        await runner.shutdown();
      } catch {
        /* ignore */
      }
      store.close();
    }
  });
});
