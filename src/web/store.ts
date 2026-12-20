import Database from 'better-sqlite3';
import * as fs from 'fs';
import * as path from 'path';
import { v4 as uuid } from 'uuid';
import {
  Agent,
  Board,
  BoardStage,
  McpServerRow,
  McpTransport,
  ModelRef,
  PauseKind,
  PlanStatus,
  PlanStep,
  ProviderConfig,
  ProviderRecord,
  SessionKind,
  SessionRow,
  SkillScope,
  StepStatus,
  TaskArtifact,
  TaskHistoryEntry,
  TaskPlan,
  TaskRun,
  TaskStatus,
  UiMessage,
  UiToolCall,
  WorkflowRunKind,
  WebProviderKind,
  Workspace,
  WorktreeRecord,
} from './types';

export interface MessageInput {
  role: 'user' | 'assistant' | 'error';
  content: string;
  reasoning?: string | null;
  runId?: string | null;
  stopped?: boolean;
  isError?: boolean;
  toolCalls?: UiToolCall[];
}

interface StoredMessageRow {
  id: string;
  session_id: string;
  role: 'user' | 'assistant' | 'error';
  content: string;
  reasoning: string | null;
  tool_calls: string | null;
  created_at: number;
  run_id: string | null;
  stopped: number;
  is_error: number;
  position: number;
}

function parseJson<T>(raw: unknown, fallback: T): T {
  if (raw === null || raw === undefined) return fallback;
  if (typeof raw !== 'string') return (raw as T) ?? fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

/**
 * Web 控制台独立存储：<dataDir>/web.db
 * 与旧的 .starup/starup.db（CLI 会话）物理隔离，不污染历史数据。
 */
export class WebStore {
  readonly dataDir: string;
  readonly dbPath: string;
  private db: Database.Database;

  constructor(dataDir: string) {
    this.dataDir = path.resolve(dataDir);
    fs.mkdirSync(this.dataDir, { recursive: true });
    this.dbPath = path.join(this.dataDir, 'web.db');
    this.db = new Database(this.dbPath);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('synchronous = NORMAL');
    this.migrate();
    // 延迟加载，避免 store ↔ roles/boards 的模块初始化环。
    try {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const { ensureSeeded } = require('./seed') as typeof import('./seed');
      ensureSeeded(this);
    } catch (err) {
      console.error('[web] 初始化内置角色或默认看板失败:', err);
    }
  }

  close(): void {
    try {
      this.db.close();
    } catch {
      // ignore
    }
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS provider_configs (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        provider TEXT NOT NULL,
        base_url TEXT NOT NULL DEFAULT '',
        api_key TEXT NOT NULL DEFAULT '',
        models TEXT NOT NULL DEFAULT '[]',
        default_model TEXT NOT NULL DEFAULT '',
        temperature REAL NOT NULL DEFAULT 0.7,
        max_tokens INTEGER NOT NULL DEFAULT 4096,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS workspaces (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        path TEXT NOT NULL,
        base_branch TEXT,
        color TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS agents (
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
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS skill_settings (
        skill_id TEXT PRIMARY KEY,
        enabled INTEGER NOT NULL DEFAULT 1,
        scope TEXT NOT NULL DEFAULT 'normal',
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS skill_usage (
        skill_id TEXT PRIMARY KEY,
        call_count INTEGER NOT NULL DEFAULT 0,
        last_used_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS mcp_servers (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        slug TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        auto_start INTEGER NOT NULL DEFAULT 1,
        transport TEXT NOT NULL DEFAULT 'stdio',
        command TEXT NOT NULL DEFAULT '',
        args TEXT NOT NULL DEFAULT '[]',
        cwd TEXT NOT NULL DEFAULT '',
        env TEXT NOT NULL DEFAULT '{}',
        url TEXT NOT NULL DEFAULT '',
        headers TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS worktrees (
        id TEXT PRIMARY KEY,
        session_id TEXT,
        repo_root TEXT NOT NULL,
        repo_name TEXT NOT NULL,
        path TEXT NOT NULL,
        branch TEXT NOT NULL,
        base_branch TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        removed_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        workspace_id TEXT NOT NULL,
        workspace_path TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        agent_name TEXT NOT NULL DEFAULT '',
        agent_icon TEXT NOT NULL DEFAULT '🤖',
        agent_color TEXT NOT NULL DEFAULT '#6c8cff',
        cwd TEXT NOT NULL,
        isolation INTEGER NOT NULL DEFAULT 1,
        git_mode TEXT NOT NULL DEFAULT 'worktree',
        branch TEXT,
        base_branch TEXT,
        worktree_id TEXT,
        model_config_id TEXT,
        model_id TEXT,
        task_status TEXT,
        task_order REAL,
        status_changed_at INTEGER,
        board_id TEXT,
        auto_flow INTEGER NOT NULL DEFAULT 0,
        parent_task_id TEXT,
        plan_step_id TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        last_message_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_sessions_kind ON sessions(kind);
      CREATE INDEX IF NOT EXISTS idx_sessions_workspace ON sessions(workspace_id);
      CREATE INDEX IF NOT EXISTS idx_sessions_agent ON sessions(agent_id);
      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        role TEXT NOT NULL,
        content TEXT NOT NULL DEFAULT '',
        reasoning TEXT,
        tool_calls TEXT,
        created_at INTEGER NOT NULL,
        run_id TEXT,
        stopped INTEGER NOT NULL DEFAULT 0,
        is_error INTEGER NOT NULL DEFAULT 0,
        position INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(session_id, position);
      CREATE TABLE IF NOT EXISTS task_status_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        from_status TEXT,
        to_status TEXT NOT NULL,
        changed_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_task_history_session ON task_status_history(session_id);
      CREATE TABLE IF NOT EXISTS boards (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        icon TEXT NOT NULL DEFAULT '🧭',
        color TEXT NOT NULL DEFAULT '#6c8cff',
        stages TEXT NOT NULL DEFAULT '[]',
        agent_ids TEXT NOT NULL DEFAULT '[]',
        coordinator_agent_id TEXT,
        auto_flow INTEGER NOT NULL DEFAULT 0,
        max_steps INTEGER NOT NULL DEFAULT 12,
        max_attempts INTEGER NOT NULL DEFAULT 2,
        max_runs INTEGER NOT NULL DEFAULT 40,
        builtin INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS task_plans (
        task_id TEXT PRIMARY KEY,
        summary TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'planning',
        pause_reason TEXT,
        pause_kind TEXT,
        error TEXT,
        run_count INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS plan_steps (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        instruction TEXT NOT NULL DEFAULT '',
        agent_id TEXT NOT NULL,
        depends_on TEXT NOT NULL DEFAULT '[]',
        acceptance TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL DEFAULT 'pending',
        attempts INTEGER NOT NULL DEFAULT 0,
        output TEXT,
        error TEXT,
        session_id TEXT,
        started_at INTEGER,
        finished_at INTEGER,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_plan_steps_task ON plan_steps(task_id, seq);
      CREATE TABLE IF NOT EXISTS task_runs (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        step_id TEXT,
        stage_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'running',
        session_id TEXT,
        error TEXT,
        summary TEXT,
        started_at INTEGER NOT NULL,
        finished_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_task_runs_task ON task_runs(task_id, started_at);
      CREATE TABLE IF NOT EXISTS task_artifacts (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        step_id TEXT,
        stage_id TEXT,
        type TEXT NOT NULL DEFAULT 'note',
        title TEXT NOT NULL DEFAULT '',
        content TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_task_artifacts_task ON task_artifacts(task_id, created_at);
    `);
    // 旧库升级：skill_settings.scope（public = 自动下发全部 Agent；normal = Agent 按需勾选）
    const skillColumns = this.db.prepare('PRAGMA table_info(skill_settings)').all() as Array<{ name: string }>;
    if (!skillColumns.some((c) => c.name === 'scope')) {
      this.db.exec("ALTER TABLE skill_settings ADD COLUMN scope TEXT NOT NULL DEFAULT 'normal'");
    }
    this.ensureColumn('agents', 'builtin', 'INTEGER NOT NULL DEFAULT 0');
    this.ensureColumn('agents', 'role_key', 'TEXT');
    this.ensureColumn('sessions', 'board_id', 'TEXT');
    this.ensureColumn('sessions', 'auto_flow', 'INTEGER NOT NULL DEFAULT 0');
    this.ensureColumn('sessions', 'parent_task_id', 'TEXT');
    this.ensureColumn('sessions', 'plan_step_id', 'TEXT');
    this.ensureColumn('sessions', 'archived_at', 'INTEGER');
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_sessions_board ON sessions(board_id);
      CREATE INDEX IF NOT EXISTS idx_sessions_parent_task ON sessions(parent_task_id);
    `);
  }

  private ensureColumn(table: string, column: string, ddl: string): void {
    const cols = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === column)) {
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
    }
  }

  // ------------------------------------------------------------------ settings
  getSetting(key: string): string | null {
    const row = this.db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as
      | { value: string }
      | undefined;
    return row ? row.value : null;
  }

  setSetting(key: string, value: string | null): void {
    if (value === null) {
      this.db.prepare('DELETE FROM settings WHERE key = ?').run(key);
    } else {
      this.db
        .prepare(
          'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
        )
        .run(key, value);
    }
  }

  // ------------------------------------------------------------------ providers
  private providerRow(row: any): ProviderRecord {
    return {
      id: row.id,
      name: row.name,
      provider: row.provider as WebProviderKind,
      baseUrl: row.base_url,
      apiKey: row.api_key,
      models: parseJson<ModelRef[]>(row.models, []),
      defaultModel: row.default_model,
      temperature: row.temperature,
      maxTokens: row.max_tokens,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  listProviderRecords(): ProviderRecord[] {
    const rows = this.db.prepare('SELECT * FROM provider_configs ORDER BY created_at ASC').all();
    return rows.map((r) => this.providerRow(r));
  }

  getProviderRecord(id: string): ProviderRecord | null {
    const row = this.db.prepare('SELECT * FROM provider_configs WHERE id = ?').get(id);
    return row ? this.providerRow(row) : null;
  }

  insertProvider(rec: ProviderRecord): void {
    this.db
      .prepare(
        `INSERT INTO provider_configs (id, name, provider, base_url, api_key, models, default_model, temperature, max_tokens, created_at, updated_at)
         VALUES (@id, @name, @provider, @baseUrl, @apiKey, @models, @defaultModel, @temperature, @maxTokens, @createdAt, @updatedAt)`
      )
      .run({
        ...rec,
        models: JSON.stringify(rec.models),
      });
  }

  updateProvider(rec: ProviderRecord): void {
    this.db
      .prepare(
        `UPDATE provider_configs SET name=@name, provider=@provider, base_url=@baseUrl, api_key=@apiKey, models=@models,
           default_model=@defaultModel, temperature=@temperature, max_tokens=@maxTokens, updated_at=@updatedAt WHERE id=@id`
      )
      .run({ ...rec, models: JSON.stringify(rec.models) });
  }

  deleteProvider(id: string): void {
    const tx = this.db.transaction(() => {
      this.db.prepare('DELETE FROM provider_configs WHERE id = ?').run(id);
      this.db
        .prepare('UPDATE agents SET model_config_id = NULL, model_id = NULL WHERE model_config_id = ?')
        .run(id);
      this.db
        .prepare('UPDATE sessions SET model_config_id = NULL, model_id = NULL WHERE model_config_id = ?')
        .run(id);
    });
    tx();
  }

  // ------------------------------------------------------------------ workspaces
  private workspaceRow(row: any): Omit<Workspace, 'git' | 'sessionCount' | 'isDefault'> {
    return {
      id: row.id,
      name: row.name,
      path: row.path,
      baseBranch: row.base_branch ?? null,
      color: row.color ?? null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  listWorkspaceRows(): Array<Omit<Workspace, 'git' | 'sessionCount' | 'isDefault'>> {
    return this.db.prepare('SELECT * FROM workspaces ORDER BY updated_at DESC').all().map((r) => this.workspaceRow(r));
  }

  getWorkspaceRow(id: string): Omit<Workspace, 'git' | 'sessionCount' | 'isDefault'> | null {
    const row = this.db.prepare('SELECT * FROM workspaces WHERE id = ?').get(id);
    return row ? this.workspaceRow(row) : null;
  }

  insertWorkspace(w: Omit<Workspace, 'git' | 'sessionCount' | 'isDefault'>): void {
    this.db
      .prepare(
        `INSERT INTO workspaces (id, name, path, base_branch, color, created_at, updated_at)
         VALUES (@id, @name, @path, @baseBranch, @color, @createdAt, @updatedAt)`
      )
      .run(w);
  }

  updateWorkspace(w: Omit<Workspace, 'git' | 'sessionCount' | 'isDefault'>): void {
    this.db
      .prepare('UPDATE workspaces SET name=@name, base_branch=@baseBranch, color=@color, updated_at=@updatedAt WHERE id=@id')
      .run(w);
  }

  deleteWorkspace(id: string): void {
    this.db.prepare('DELETE FROM workspaces WHERE id = ?').run(id);
  }

  /**
   * 删除工作区并把其下全部会话（含归档、任务及其隐藏步骤会话）迁移到默认工作区。
   * 会话的 cwd / branch / worktree 保持不变，已存在的对话可以在原执行目录继续。
   */
  deleteWorkspaceAndMoveSessions(
    id: string,
    toWorkspaceId: string,
    toWorkspacePath: string,
    now: number
  ): { movedSessions: number; movedTasks: number } {
    const tx = this.db.transaction(() => {
      const counts = this.db
        .prepare(
          "SELECT COUNT(*) AS total, SUM(CASE WHEN kind = 'task' THEN 1 ELSE 0 END) AS tasks FROM sessions WHERE workspace_id = ? AND kind IN ('chat', 'task')"
        )
        .get(id) as { total: number; tasks: number | null };
      this.db
        .prepare('UPDATE sessions SET workspace_id = ?, workspace_path = ?, updated_at = ? WHERE workspace_id = ?')
        .run(toWorkspaceId, toWorkspacePath, now, id);
      this.db.prepare('DELETE FROM workspaces WHERE id = ?').run(id);
      return { movedSessions: Number(counts.total) || 0, movedTasks: Number(counts.tasks) || 0 };
    });
    return tx();
  }

  countSessionsByWorkspace(workspaceId: string): number {
    const row = this.db.prepare('SELECT COUNT(*) AS c FROM sessions WHERE workspace_id = ?').get(workspaceId) as {
      c: number;
    };
    return row.c;
  }

  // ------------------------------------------------------------------ agents
  private agentRow(row: any): Agent {
    return {
      id: row.id,
      name: row.name,
      description: row.description,
      icon: row.icon,
      color: row.color,
      systemPrompt: row.system_prompt,
      modelConfigId: row.model_config_id ?? null,
      modelId: row.model_id ?? null,
      enabled: !!row.enabled,
      skillIds: parseJson<string[]>(row.skill_ids, []),
      mcpServerIds: parseJson<string[]>(row.mcp_server_ids, []),
      builtin: !!row.builtin,
      roleKey: row.role_key ?? null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  listAgentRows(): Agent[] {
    return this.db.prepare('SELECT * FROM agents ORDER BY created_at ASC').all().map((r) => this.agentRow(r));
  }

  getAgentRow(id: string): Agent | null {
    const row = this.db.prepare('SELECT * FROM agents WHERE id = ?').get(id);
    return row ? this.agentRow(row) : null;
  }

  insertAgent(a: Agent): void {
    this.db
      .prepare(
        `INSERT INTO agents (id, name, description, icon, color, system_prompt, model_config_id, model_id, enabled, skill_ids, mcp_server_ids, builtin, role_key, created_at, updated_at)
         VALUES (@id, @name, @description, @icon, @color, @systemPrompt, @modelConfigId, @modelId, @enabled, @skillIds, @mcpServerIds, @builtin, @roleKey, @createdAt, @updatedAt)`
      )
      .run({
        ...a,
        enabled: a.enabled ? 1 : 0,
        builtin: a.builtin ? 1 : 0,
        roleKey: a.roleKey ?? null,
        skillIds: JSON.stringify(a.skillIds),
        mcpServerIds: JSON.stringify(a.mcpServerIds),
      });
  }

  updateAgent(a: Agent): void {
    this.db
      .prepare(
        `UPDATE agents SET name=@name, description=@description, icon=@icon, color=@color, system_prompt=@systemPrompt,
          model_config_id=@modelConfigId, model_id=@modelId, enabled=@enabled, skill_ids=@skillIds, mcp_server_ids=@mcpServerIds,
          builtin=@builtin, role_key=@roleKey, updated_at=@updatedAt
         WHERE id=@id`
      )
      .run({
        ...a,
        enabled: a.enabled ? 1 : 0,
        builtin: a.builtin ? 1 : 0,
        roleKey: a.roleKey ?? null,
        skillIds: JSON.stringify(a.skillIds),
        mcpServerIds: JSON.stringify(a.mcpServerIds),
      });
  }

  deleteAgent(id: string): void {
    this.db.prepare('DELETE FROM agents WHERE id = ?').run(id);
  }

  countSessionsByAgent(agentId: string): number {
    const row = this.db.prepare('SELECT COUNT(*) AS c FROM sessions WHERE agent_id = ?').get(agentId) as { c: number };
    return row.c;
  }

  // ------------------------------------------------------------------ skills overrides
  getSkillSettings(): Map<string, boolean> {
    const rows = this.db.prepare('SELECT skill_id, enabled FROM skill_settings').all() as Array<{
      skill_id: string;
      enabled: number;
    }>;
    const map = new Map<string, boolean>();
    for (const r of rows) map.set(r.skill_id, !!r.enabled);
    return map;
  }

  setSkillEnabled(skillId: string, enabled: boolean): void {
    this.db
      .prepare(
        'INSERT INTO skill_settings (skill_id, enabled, updated_at) VALUES (?, ?, ?) ON CONFLICT(skill_id) DO UPDATE SET enabled = excluded.enabled, updated_at = excluded.updated_at'
      )
      .run(skillId, enabled ? 1 : 0, Date.now());
  }

  getSkillScopes(): Map<string, SkillScope> {
    const rows = this.db.prepare('SELECT skill_id, scope FROM skill_settings').all() as Array<{
      skill_id: string;
      scope: string;
    }>;
    const map = new Map<string, SkillScope>();
    for (const r of rows) map.set(r.skill_id, r.scope === 'public' ? 'public' : 'normal');
    return map;
  }

  setSkillScope(skillId: string, scope: SkillScope): void {
    this.db
      .prepare(
        "INSERT INTO skill_settings (skill_id, enabled, scope, updated_at) VALUES (?, 1, ?, ?) ON CONFLICT(skill_id) DO UPDATE SET scope = excluded.scope, updated_at = excluded.updated_at"
      )
      .run(skillId, scope === 'public' ? 'public' : 'normal', Date.now());
  }

  deleteSkillOverride(skillId: string): void {
    this.db.prepare('DELETE FROM skill_settings WHERE skill_id = ?').run(skillId);
  }

  /** Skill 调用统计：load_skill 成功读取一次正文即累计一次。 */
  getSkillUsage(): Map<string, { callCount: number; lastUsedAt: number | null }> {
    const rows = this.db.prepare('SELECT skill_id, call_count, last_used_at FROM skill_usage').all() as Array<{
      skill_id: string;
      call_count: number;
      last_used_at: number | null;
    }>;
    const map = new Map<string, { callCount: number; lastUsedAt: number | null }>();
    for (const r of rows) map.set(r.skill_id, { callCount: r.call_count, lastUsedAt: r.last_used_at });
    return map;
  }

  incrementSkillUsage(skillId: string): void {
    this.db
      .prepare(
        'INSERT INTO skill_usage (skill_id, call_count, last_used_at) VALUES (?, 1, ?) ON CONFLICT(skill_id) DO UPDATE SET call_count = skill_usage.call_count + 1, last_used_at = excluded.last_used_at'
      )
      .run(skillId, Date.now());
  }

  deleteSkillUsage(skillId: string): void {
    this.db.prepare('DELETE FROM skill_usage WHERE skill_id = ?').run(skillId);
  }

  // ------------------------------------------------------------------ mcp
  private mcpRow(row: any): McpServerRow {
    return {
      id: row.id,
      name: row.name,
      slug: row.slug,
      enabled: !!row.enabled,
      autoStart: !!row.auto_start,
      transport: row.transport as McpTransport,
      command: row.command ?? '',
      args: parseJson<string[]>(row.args, []),
      cwd: row.cwd ?? '',
      env: parseJson<Record<string, string>>(row.env, {}),
      url: row.url ?? '',
      headers: parseJson<Record<string, string>>(row.headers, {}),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  listMcpRows(): McpServerRow[] {
    return this.db.prepare('SELECT * FROM mcp_servers ORDER BY created_at ASC').all().map((r) => this.mcpRow(r));
  }

  getMcpRow(id: string): McpServerRow | null {
    const row = this.db.prepare('SELECT * FROM mcp_servers WHERE id = ?').get(id);
    return row ? this.mcpRow(row) : null;
  }

  insertMcp(row: McpServerRow): void {
    this.db
      .prepare(
        `INSERT INTO mcp_servers (id, name, slug, enabled, auto_start, transport, command, args, cwd, env, url, headers, created_at, updated_at)
         VALUES (@id, @name, @slug, @enabled, @autoStart, @transport, @command, @args, @cwd, @env, @url, @headers, @createdAt, @updatedAt)`
      )
      .run({
        ...row,
        enabled: row.enabled ? 1 : 0,
        autoStart: row.autoStart ? 1 : 0,
        args: JSON.stringify(row.args),
        env: JSON.stringify(row.env),
        headers: JSON.stringify(row.headers),
      });
  }

  updateMcp(row: McpServerRow): void {
    this.db
      .prepare(
        `UPDATE mcp_servers SET name=@name, slug=@slug, enabled=@enabled, auto_start=@autoStart, transport=@transport, command=@command,
          args=@args, cwd=@cwd, env=@env, url=@url, headers=@headers, updated_at=@updatedAt WHERE id=@id`
      )
      .run({
        ...row,
        enabled: row.enabled ? 1 : 0,
        autoStart: row.autoStart ? 1 : 0,
        args: JSON.stringify(row.args),
        env: JSON.stringify(row.env),
        headers: JSON.stringify(row.headers),
      });
  }

  deleteMcp(id: string): void {
    this.db.prepare('DELETE FROM mcp_servers WHERE id = ?').run(id);
  }

  // ------------------------------------------------------------------ worktrees
  private worktreeRow(row: any): WorktreeRecord {
    return {
      id: row.id,
      sessionId: row.session_id ?? null,
      repoRoot: row.repo_root,
      repoName: row.repo_name,
      path: row.path,
      branch: row.branch,
      baseBranch: row.base_branch,
      createdAt: row.created_at,
      removedAt: row.removed_at ?? null,
    };
  }

  insertWorktree(w: WorktreeRecord): void {
    this.db
      .prepare(
        `INSERT INTO worktrees (id, session_id, repo_root, repo_name, path, branch, base_branch, created_at, removed_at)
         VALUES (@id, @sessionId, @repoRoot, @repoName, @path, @branch, @baseBranch, @createdAt, @removedAt)`
      )
      .run(w);
  }

  getWorktreeRecord(id: string): WorktreeRecord | null {
    const row = this.db.prepare('SELECT * FROM worktrees WHERE id = ?').get(id);
    return row ? this.worktreeRow(row) : null;
  }

  listWorktreeRecords(): WorktreeRecord[] {
    return this.db.prepare('SELECT * FROM worktrees ORDER BY created_at DESC').all().map((r) => this.worktreeRow(r));
  }

  markWorktreeRemoved(id: string, removedAt: number): void {
    this.db.prepare('UPDATE worktrees SET removed_at = ? WHERE id = ?').run(removedAt, id);
  }

  setWorktreeSession(id: string, sessionId: string): void {
    this.db.prepare('UPDATE worktrees SET session_id = ? WHERE id = ?').run(sessionId, id);
  }

  // ------------------------------------------------------------------ boards
  private boardRow(row: any): Board {
    const stages = parseJson<BoardStage[]>(row.stages, []);
    return {
      id: row.id,
      name: row.name,
      description: row.description,
      icon: row.icon,
      color: row.color,
      stages,
      agentIds: parseJson<string[]>(row.agent_ids, []),
      coordinatorAgentId: row.coordinator_agent_id ?? null,
      autoFlow: !!row.auto_flow,
      maxSteps: Number(row.max_steps) || 12,
      maxAttempts: Number(row.max_attempts) || 2,
      maxRuns: Number(row.max_runs) || 40,
      builtin: !!row.builtin,
      isDefault: this.getSetting('default_board_id') === row.id,
      taskCount: this.countTasksByBoard(row.id),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  listBoardRows(): Board[] {
    const rows = this.db
      .prepare('SELECT * FROM boards ORDER BY builtin DESC, created_at ASC')
      .all() as any[];
    return rows.map((r) => this.boardRow(r));
  }

  getBoardRow(id: string): Board | null {
    const row = this.db.prepare('SELECT * FROM boards WHERE id = ?').get(id) as any;
    return row ? this.boardRow(row) : null;
  }

  insertBoard(b: Board): void {
    this.db
      .prepare(
        `INSERT INTO boards (id, name, description, icon, color, stages, agent_ids, coordinator_agent_id, auto_flow, max_steps, max_attempts, max_runs, builtin, created_at, updated_at)
         VALUES (@id, @name, @description, @icon, @color, @stages, @agentIds, @coordinatorAgentId, @autoFlow, @maxSteps, @maxAttempts, @maxRuns, @builtin, @createdAt, @updatedAt)`
      )
      .run({
        ...b,
        stages: JSON.stringify(b.stages),
        agentIds: JSON.stringify(b.agentIds),
        autoFlow: b.autoFlow ? 1 : 0,
        builtin: b.builtin ? 1 : 0,
        coordinatorAgentId: b.coordinatorAgentId ?? null,
      });
  }

  updateBoard(b: Board): void {
    this.db
      .prepare(
        `UPDATE boards SET name=@name, description=@description, icon=@icon, color=@color, stages=@stages, agent_ids=@agentIds,
          coordinator_agent_id=@coordinatorAgentId, auto_flow=@autoFlow, max_steps=@maxSteps, max_attempts=@maxAttempts, max_runs=@maxRuns,
          builtin=@builtin, updated_at=@updatedAt WHERE id=@id`
      )
      .run({
        ...b,
        stages: JSON.stringify(b.stages),
        agentIds: JSON.stringify(b.agentIds),
        autoFlow: b.autoFlow ? 1 : 0,
        builtin: b.builtin ? 1 : 0,
        coordinatorAgentId: b.coordinatorAgentId ?? null,
      });
  }

  deleteBoard(id: string): void {
    this.db.prepare('DELETE FROM boards WHERE id = ?').run(id);
  }

  countTasksByBoard(boardId: string): number {
    const row = this.db.prepare('SELECT COUNT(*) AS c FROM sessions WHERE kind = ? AND board_id = ?').get('task', boardId) as {
      c: number;
    };
    return row.c;
  }

  /** 旧版本创建的任务没有 board_id，自动归入默认看板。 */
  adoptOrphanTasks(boardId: string): number {
    const info = this.db
      .prepare("UPDATE sessions SET board_id = ? WHERE kind = 'task' AND (board_id IS NULL OR board_id = '')")
      .run(boardId);
    return Number(info.changes) || 0;
  }

  // ------------------------------------------------------------------ sessions
  private sessionRawToRow(row: any): SessionRow {
    return {
      id: row.id,
      kind: row.kind as SessionKind,
      title: row.title,
      description: row.description,
      workspaceId: row.workspace_id,
      workspacePath: row.workspace_path,
      agentId: row.agent_id,
      agentName: row.agent_name,
      agentIcon: row.agent_icon,
      agentColor: row.agent_color,
      cwd: row.cwd,
      isolation: !!row.isolation,
      gitMode: row.git_mode,
      branch: row.branch ?? null,
      baseBranch: row.base_branch ?? null,
      worktreeId: row.worktree_id ?? null,
      modelConfigId: row.model_config_id ?? null,
      modelId: row.model_id ?? null,
      taskStatus: (row.task_status as TaskStatus) ?? null,
      taskOrder: row.task_order ?? null,
      statusChangedAt: row.status_changed_at ?? null,
      boardId: row.board_id ?? null,
      autoFlow: !!row.auto_flow,
      parentTaskId: row.parent_task_id ?? null,
      planStepId: row.plan_step_id ?? null,
      archivedAt: row.archived_at ?? null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      lastMessageAt: row.last_message_at,
    };
  }

  insertSession(s: SessionRow): void {
    this.db
      .prepare(
        `INSERT INTO sessions (id, kind, title, description, workspace_id, workspace_path, agent_id, agent_name, agent_icon, agent_color, cwd, isolation, git_mode, branch, base_branch, worktree_id,
          model_config_id, model_id, task_status, task_order, status_changed_at, board_id, auto_flow, parent_task_id, plan_step_id, archived_at, created_at, updated_at, last_message_at)
         VALUES (@id, @kind, @title, @description, @workspaceId, @workspacePath, @agentId, @agentName, @agentIcon, @agentColor, @cwd, @isolation, @gitMode, @branch, @baseBranch, @worktreeId,
          @modelConfigId, @modelId, @taskStatus, @taskOrder, @statusChangedAt, @boardId, @autoFlow, @parentTaskId, @planStepId, @archivedAt, @createdAt, @updatedAt, @lastMessageAt)`
      )
      .run({
        ...s,
        isolation: s.isolation ? 1 : 0,
        boardId: s.boardId ?? null,
        autoFlow: s.autoFlow ? 1 : 0,
        parentTaskId: s.parentTaskId ?? null,
        planStepId: s.planStepId ?? null,
        archivedAt: s.archivedAt ?? null,
      });
  }

  getSessionRow(id: string): SessionRow | null {
    const row = this.db.prepare('SELECT * FROM sessions WHERE id = ?').get(id);
    return row ? this.sessionRawToRow(row) : null;
  }

  listSessionRows(kind?: SessionKind, workspaceId?: string): SessionRow[] {
    const clauses: string[] = [];
    const params: any[] = [];
    if (kind) {
      clauses.push('kind = ?');
      params.push(kind);
    }
    if (workspaceId) {
      clauses.push('workspace_id = ?');
      params.push(workspaceId);
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db.prepare(`SELECT * FROM sessions ${where} ORDER BY last_message_at DESC, updated_at DESC`).all(...params);
    return rows.map((r) => this.sessionRawToRow(r));
  }

  updateSession(id: string, patch: Partial<SessionRow>): void {
    const current = this.getSessionRow(id);
    if (!current) return;
    const next: SessionRow = { ...current, ...patch };
    this.db
      .prepare(
        `UPDATE sessions SET title=@title, description=@description, agent_name=@agentName, agent_icon=@agentIcon, agent_color=@agentColor,
          branch=@branch, base_branch=@baseBranch, cwd=@cwd, model_config_id=@modelConfigId, model_id=@modelId,
          task_status=@taskStatus, task_order=@taskOrder, status_changed_at=@statusChangedAt, board_id=@boardId, auto_flow=@autoFlow,
          parent_task_id=@parentTaskId, plan_step_id=@planStepId, archived_at=@archivedAt, updated_at=@updatedAt, last_message_at=@lastMessageAt, isolation=@isolation, git_mode=@gitMode
         WHERE id=@id`
      )
      .run({
        ...next,
        isolation: next.isolation ? 1 : 0,
        boardId: next.boardId ?? null,
        autoFlow: next.autoFlow ? 1 : 0,
        parentTaskId: next.parentTaskId ?? null,
        planStepId: next.planStepId ?? null,
        archivedAt: next.archivedAt ?? null,
      });
  }

  /** 归档/恢复单个会话；archivedAt=null 表示恢复。不会删除消息，也不影响运行中的任务。 */
  setSessionArchived(id: string, archivedAt: number | null, now = Date.now()): boolean {
    const info = this.db
      .prepare('UPDATE sessions SET archived_at = ?, updated_at = ? WHERE id = ?')
      .run(archivedAt, now, id);
    return Number(info.changes) > 0;
  }

  /** 归档工作区下的所有普通会话与看板任务；隐藏的流程步骤会话不参与。返回本次新归档的数量。 */
  archiveSessionsByWorkspace(workspaceId: string, now = Date.now()): number {
    const info = this.db
      .prepare(
        "UPDATE sessions SET archived_at = ?, updated_at = ? WHERE workspace_id = ? AND kind IN ('chat', 'task') AND archived_at IS NULL"
      )
      .run(now, now, workspaceId);
    return Number(info.changes) || 0;
  }

  deleteSession(id: string): void {
    const tx = this.db.transaction(() => {
      const isTask = this.getSessionRow(id)?.kind === 'task';
      // 任务被删除时，其计划步骤的隐藏执行会话一并清理。
      if (isTask) {
        const children = this.db.prepare('SELECT id FROM sessions WHERE parent_task_id = ?').all(id) as Array<{ id: string }>;
        for (const c of children) {
          this.db.prepare('DELETE FROM messages WHERE session_id = ?').run(c.id);
          this.db.prepare('DELETE FROM task_status_history WHERE session_id = ?').run(c.id);
          this.db.prepare('DELETE FROM sessions WHERE id = ?').run(c.id);
        }
        this.db.prepare('DELETE FROM task_plans WHERE task_id = ?').run(id);
        this.db.prepare('DELETE FROM plan_steps WHERE task_id = ?').run(id);
        this.db.prepare('DELETE FROM task_runs WHERE task_id = ?').run(id);
        this.db.prepare('DELETE FROM task_artifacts WHERE task_id = ?').run(id);
      }
      this.db.prepare('DELETE FROM messages WHERE session_id = ?').run(id);
      this.db.prepare('DELETE FROM task_status_history WHERE session_id = ?').run(id);
      this.db.prepare('DELETE FROM sessions WHERE id = ?').run(id);
    });
    tx();
  }

  // ------------------------------------------------------------------ messages
  private messageRow(row: StoredMessageRow): UiMessage {
    const msg: UiMessage = {
      id: row.id,
      role: row.role,
      content: row.content,
      createdAt: row.created_at,
    };
    if (row.reasoning !== null && row.reasoning !== undefined) msg.reasoning = row.reasoning;
    if (row.run_id) msg.runId = row.run_id;
    if (row.stopped) msg.stopped = true;
    if (row.is_error) msg.isError = true;
    if (row.tool_calls) {
      const calls = parseJson<UiToolCall[] | null>(row.tool_calls, null);
      if (calls && calls.length > 0) msg.toolCalls = calls;
    }
    return msg;
  }

  addMessage(sessionId: string, input: MessageInput): UiMessage {
    const now = Date.now();
    const id = uuid();
    const tx = this.db.transaction(() => {
      const row = this.db
        .prepare('SELECT COALESCE(MAX(position), 0) AS p FROM messages WHERE session_id = ?')
        .get(sessionId) as { p: number };
      this.db
        .prepare(
          `INSERT INTO messages (id, session_id, role, content, reasoning, tool_calls, created_at, run_id, stopped, is_error, position)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          id,
          sessionId,
          input.role,
          input.content ?? '',
          input.reasoning ?? null,
          input.toolCalls && input.toolCalls.length > 0 ? JSON.stringify(input.toolCalls) : null,
          now,
          input.runId ?? null,
          input.stopped ? 1 : 0,
          input.isError ? 1 : 0,
          row.p + 1
        );
      this.db.prepare('UPDATE sessions SET last_message_at = ?, updated_at = ? WHERE id = ?').run(now, now, sessionId);
    });
    tx();
    return this.getMessage(id) as UiMessage;
  }

  getMessage(id: string): UiMessage | null {
    const row = this.db.prepare('SELECT * FROM messages WHERE id = ?').get(id) as StoredMessageRow | undefined;
    return row ? this.messageRow(row) : null;
  }

  listMessages(sessionId: string): UiMessage[] {
    const rows = this.db
      .prepare('SELECT * FROM messages WHERE session_id = ? ORDER BY position ASC')
      .all(sessionId) as StoredMessageRow[];
    return rows.map((r) => this.messageRow(r));
  }

  deleteMessage(sessionId: string, messageId: string): void {
    this.db.prepare('DELETE FROM messages WHERE session_id = ? AND id = ?').run(sessionId, messageId);
  }

  // ------------------------------------------------------------------ tasks
  nextTaskOrder(status: TaskStatus): number {
    const row = this.db
      .prepare('SELECT MAX(task_order) AS m FROM sessions WHERE kind = ? AND task_status = ?')
      .get('task', status) as { m: number | null };
    if (row.m === null || row.m === undefined) return Date.now();
    return row.m + 1;
  }

  createTask(session: SessionRow, now: number): void {
    const tx = this.db.transaction(() => {
      this.insertSession(session);
      const initialStatus = session.taskStatus || 'discussion';
      this.db
        .prepare('INSERT INTO task_status_history (session_id, from_status, to_status, changed_at) VALUES (?, NULL, ?, ?)')
        .run(session.id, initialStatus, now);
    });
    tx();
  }

  /** 清空任务计划及其步骤（保留历史产物与运行记录）；用于重新规划。 */
  clearTaskPlan(taskId: string): void {
    const tx = this.db.transaction(() => {
      this.db.prepare('DELETE FROM plan_steps WHERE task_id = ?').run(taskId);
      this.db.prepare('DELETE FROM task_plans WHERE task_id = ?').run(taskId);
    });
    tx();
  }

  /** 删除任务时清理其编排数据（看板任务会话本身由 deleteSession 处理）。 */
  deleteTaskWorkflow(taskId: string): void {
    const tx = this.db.transaction(() => {
      this.db.prepare('DELETE FROM plan_steps WHERE task_id = ?').run(taskId);
      this.db.prepare('DELETE FROM task_plans WHERE task_id = ?').run(taskId);
      this.db.prepare('DELETE FROM task_runs WHERE task_id = ?').run(taskId);
      this.db.prepare('DELETE FROM task_artifacts WHERE task_id = ?').run(taskId);
    });
    tx();
  }

  updateTask(
    id: string,
    patch: { title?: string; description?: string; status?: TaskStatus; order?: number }
  ): SessionRow | null {
    const tx = this.db.transaction(() => {
      const current = this.getSessionRow(id);
      if (!current || current.kind !== 'task' || !current.taskStatus) return current;
      const now = Date.now();
      const next: SessionRow = { ...current };
      let statusChanged = false;
      if (patch.status !== undefined && patch.status !== current.taskStatus) {
        next.taskStatus = patch.status;
        next.statusChangedAt = now;
        statusChanged = true;
      }
      if (patch.order !== undefined) {
        next.taskOrder = patch.order;
      } else if (statusChanged) {
        next.taskOrder = this.nextTaskOrder(next.taskStatus as TaskStatus);
      }
      if (patch.title !== undefined) next.title = patch.title;
      if (patch.description !== undefined) next.description = patch.description;
      next.updatedAt = now;
      this.updateSession(id, next);
      if (statusChanged) {
        this.db
          .prepare('INSERT INTO task_status_history (session_id, from_status, to_status, changed_at) VALUES (?, ?, ?, ?)')
          .run(id, current.taskStatus, next.taskStatus, now);
      }
      return this.getSessionRow(id);
    });
    return tx();
  }

  listTaskHistory(sessionId: string): TaskHistoryEntry[] {
    const rows = this.db
      .prepare('SELECT id, from_status, to_status, changed_at FROM task_status_history WHERE session_id = ? ORDER BY id ASC')
      .all(sessionId) as Array<{ id: number; from_status: TaskStatus | null; to_status: TaskStatus; changed_at: number }>;
    return rows.map((r) => ({
      id: r.id,
      fromStatus: r.from_status,
      toStatus: r.to_status,
      changedAt: r.changed_at,
    }));
  }

  listTaskSessionRows(boardId?: string): SessionRow[] {
    const rows = boardId
      ? (this.db
          .prepare("SELECT * FROM sessions WHERE kind = 'task' AND board_id = ? ORDER BY task_order ASC, created_at ASC")
          .all(boardId) as any[])
      : (this.db
          .prepare("SELECT * FROM sessions WHERE kind = 'task' ORDER BY last_message_at DESC, updated_at DESC")
          .all() as any[]);
    return rows.map((r) => this.sessionRawToRow(r));
  }

  listChildSessions(taskId: string): SessionRow[] {
    const rows = this.db
      .prepare('SELECT * FROM sessions WHERE parent_task_id = ? ORDER BY created_at ASC')
      .all(taskId) as any[];
    return rows.map((r) => this.sessionRawToRow(r));
  }

  // ------------------------------------------------------------------ workflow: plan / steps / runs / artifacts
  private planRow(row: any): TaskPlan {
    return {
      taskId: row.task_id,
      summary: row.summary,
      status: row.status as PlanStatus,
      pauseReason: row.pause_reason ?? null,
      pauseKind: (row.pause_kind as PauseKind | null) ?? null,
      error: row.error ?? null,
      runCount: Number(row.run_count) || 0,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  getTaskPlan(taskId: string): TaskPlan | null {
    const row = this.db.prepare('SELECT * FROM task_plans WHERE task_id = ?').get(taskId);
    return row ? this.planRow(row) : null;
  }

  upsertTaskPlan(plan: TaskPlan): void {
    this.db
      .prepare(
        `INSERT INTO task_plans (task_id, summary, status, pause_reason, pause_kind, error, run_count, created_at, updated_at)
         VALUES (@taskId, @summary, @status, @pauseReason, @pauseKind, @error, @runCount, @createdAt, @updatedAt)
         ON CONFLICT(task_id) DO UPDATE SET summary=excluded.summary, status=excluded.status, pause_reason=excluded.pause_reason,
           pause_kind=excluded.pause_kind, error=excluded.error, run_count=excluded.run_count, updated_at=excluded.updated_at`
      )
      .run(plan);
  }

  incrementPlanRunCount(taskId: string): number {
    this.db
      .prepare('UPDATE task_plans SET run_count = run_count + 1, updated_at = ? WHERE task_id = ?')
      .run(Date.now(), taskId);
    return this.getTaskPlan(taskId)?.runCount ?? 0;
  }

  private planStepRow(row: any): PlanStep {
    return {
      id: row.id,
      taskId: row.task_id,
      seq: row.seq,
      title: row.title,
      description: row.description,
      instruction: row.instruction,
      agentId: row.agent_id,
      dependsOn: parseJson<string[]>(row.depends_on, []),
      acceptance: parseJson<string[]>(row.acceptance, []),
      status: row.status as StepStatus,
      attempts: Number(row.attempts) || 0,
      output: row.output ?? null,
      error: row.error ?? null,
      sessionId: row.session_id ?? null,
      startedAt: row.started_at ?? null,
      finishedAt: row.finished_at ?? null,
      updatedAt: row.updated_at,
    };
  }

  listPlanSteps(taskId: string): PlanStep[] {
    const rows = this.db.prepare('SELECT * FROM plan_steps WHERE task_id = ? ORDER BY seq ASC').all(taskId) as any[];
    return rows.map((r) => this.planStepRow(r));
  }

  getPlanStep(id: string): PlanStep | null {
    const row = this.db.prepare('SELECT * FROM plan_steps WHERE id = ?').get(id);
    return row ? this.planStepRow(row) : null;
  }

  insertPlanStep(step: PlanStep): void {
    this.db
      .prepare(
        `INSERT INTO plan_steps (id, task_id, seq, title, description, instruction, agent_id, depends_on, acceptance, status, attempts, output, error, session_id, started_at, finished_at, updated_at)
         VALUES (@id, @taskId, @seq, @title, @description, @instruction, @agentId, @dependsOn, @acceptance, @status, @attempts, @output, @error, @sessionId, @startedAt, @finishedAt, @updatedAt)`
      )
      .run({
        ...step,
        dependsOn: JSON.stringify(step.dependsOn ?? []),
        acceptance: JSON.stringify(step.acceptance ?? []),
        output: step.output ?? null,
        error: step.error ?? null,
        sessionId: step.sessionId ?? null,
        startedAt: step.startedAt ?? null,
        finishedAt: step.finishedAt ?? null,
      });
  }

  updatePlanStep(id: string, patch: Partial<PlanStep>): PlanStep | null {
    const current = this.getPlanStep(id);
    if (!current) return null;
    const next: PlanStep = { ...current, ...patch, id: current.id, taskId: current.taskId, updatedAt: Date.now() };
    this.db
      .prepare(
        `UPDATE plan_steps SET seq=@seq, title=@title, description=@description, instruction=@instruction, agent_id=@agentId,
          depends_on=@dependsOn, acceptance=@acceptance, status=@status, attempts=@attempts, output=@output, error=@error,
          session_id=@sessionId, started_at=@startedAt, finished_at=@finishedAt, updated_at=@updatedAt WHERE id=@id`
      )
      .run({
        ...next,
        dependsOn: JSON.stringify(next.dependsOn ?? []),
        acceptance: JSON.stringify(next.acceptance ?? []),
        output: next.output ?? null,
        error: next.error ?? null,
        sessionId: next.sessionId ?? null,
        startedAt: next.startedAt ?? null,
        finishedAt: next.finishedAt ?? null,
      });
    return this.getPlanStep(id);
  }

  private taskRunRow(row: any): TaskRun {
    return {
      id: row.id,
      taskId: row.task_id,
      stepId: row.step_id ?? null,
      stageId: row.stage_id,
      agentId: row.agent_id,
      kind: row.kind as WorkflowRunKind,
      status: row.status,
      sessionId: row.session_id ?? null,
      error: row.error ?? null,
      summary: row.summary ?? null,
      startedAt: row.started_at,
      finishedAt: row.finished_at ?? null,
    };
  }

  listTaskRuns(taskId: string): TaskRun[] {
    const rows = this.db.prepare('SELECT * FROM task_runs WHERE task_id = ? ORDER BY started_at ASC').all(taskId) as any[];
    return rows.map((r) => this.taskRunRow(r));
  }

  getTaskRun(id: string): TaskRun | null {
    const row = this.db.prepare('SELECT * FROM task_runs WHERE id = ?').get(id);
    return row ? this.taskRunRow(row) : null;
  }

  insertTaskRun(run: TaskRun): void {
    this.db
      .prepare(
        `INSERT INTO task_runs (id, task_id, step_id, stage_id, agent_id, kind, status, session_id, error, summary, started_at, finished_at)
         VALUES (@id, @taskId, @stepId, @stageId, @agentId, @kind, @status, @sessionId, @error, @summary, @startedAt, @finishedAt)`
      )
      .run({ ...run, stepId: run.stepId ?? null, sessionId: run.sessionId ?? null, error: run.error ?? null, summary: run.summary ?? null, finishedAt: run.finishedAt ?? null });
  }

  updateTaskRun(id: string, patch: Partial<TaskRun>): TaskRun | null {
    const current = this.getTaskRun(id);
    if (!current) return null;
    const next: TaskRun = { ...current, ...patch, id: current.id, taskId: current.taskId };
    this.db
      .prepare(
        `UPDATE task_runs SET status=@status, session_id=@sessionId, error=@error, summary=@summary, finished_at=@finishedAt WHERE id=@id`
      )
      .run({ ...next, sessionId: next.sessionId ?? null, error: next.error ?? null, summary: next.summary ?? null, finishedAt: next.finishedAt ?? null });
    return this.getTaskRun(id);
  }

  countTaskRuns(taskId: string): number {
    const row = this.db.prepare('SELECT COUNT(*) AS c FROM task_runs WHERE task_id = ?').get(taskId) as { c: number };
    return row.c;
  }

  private taskArtifactRow(row: any): TaskArtifact {
    return {
      id: row.id,
      taskId: row.task_id,
      stepId: row.step_id ?? null,
      stageId: row.stage_id ?? null,
      type: row.type,
      title: row.title,
      content: row.content,
      createdAt: row.created_at,
    };
  }

  listTaskArtifacts(taskId: string): TaskArtifact[] {
    const rows = this.db.prepare('SELECT * FROM task_artifacts WHERE task_id = ? ORDER BY created_at ASC').all(taskId) as any[];
    return rows.map((r) => this.taskArtifactRow(r));
  }

  insertTaskArtifact(artifact: TaskArtifact): void {
    this.db
      .prepare(
        `INSERT INTO task_artifacts (id, task_id, step_id, stage_id, type, title, content, created_at)
         VALUES (@id, @taskId, @stepId, @stageId, @type, @title, @content, @createdAt)`
      )
      .run({ ...artifact, stepId: artifact.stepId ?? null, stageId: artifact.stageId ?? null });
  }
}

export { ProviderConfig };
