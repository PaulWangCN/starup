import Database from 'better-sqlite3';
import * as fs from 'fs';
import * as path from 'path';
import { v4 as uuid } from 'uuid';
import {
  Agent,
  McpServerRow,
  McpTransport,
  ModelRef,
  ProviderConfig,
  ProviderRecord,
  SessionRow,
  SkillScope,
  TaskHistoryEntry,
  TaskStatus,
  UiMessage,
  UiToolCall,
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
    `);
    // 旧库升级：skill_settings.scope（public = 自动下发全部 Agent；normal = Agent 按需勾选）
    const skillColumns = this.db.prepare('PRAGMA table_info(skill_settings)').all() as Array<{ name: string }>;
    if (!skillColumns.some((c) => c.name === 'scope')) {
      this.db.exec("ALTER TABLE skill_settings ADD COLUMN scope TEXT NOT NULL DEFAULT 'normal'");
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
  private workspaceRow(row: any): Omit<Workspace, 'git' | 'sessionCount'> {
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

  listWorkspaceRows(): Array<Omit<Workspace, 'git' | 'sessionCount'>> {
    return this.db.prepare('SELECT * FROM workspaces ORDER BY updated_at DESC').all().map((r) => this.workspaceRow(r));
  }

  getWorkspaceRow(id: string): Omit<Workspace, 'git' | 'sessionCount'> | null {
    const row = this.db.prepare('SELECT * FROM workspaces WHERE id = ?').get(id);
    return row ? this.workspaceRow(row) : null;
  }

  insertWorkspace(w: Omit<Workspace, 'git' | 'sessionCount'>): void {
    this.db
      .prepare(
        `INSERT INTO workspaces (id, name, path, base_branch, color, created_at, updated_at)
         VALUES (@id, @name, @path, @baseBranch, @color, @createdAt, @updatedAt)`
      )
      .run(w);
  }

  updateWorkspace(w: Omit<Workspace, 'git' | 'sessionCount'>): void {
    this.db
      .prepare('UPDATE workspaces SET name=@name, base_branch=@baseBranch, color=@color, updated_at=@updatedAt WHERE id=@id')
      .run(w);
  }

  deleteWorkspace(id: string): void {
    this.db.prepare('DELETE FROM workspaces WHERE id = ?').run(id);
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
        `INSERT INTO agents (id, name, description, icon, color, system_prompt, model_config_id, model_id, enabled, skill_ids, mcp_server_ids, created_at, updated_at)
         VALUES (@id, @name, @description, @icon, @color, @systemPrompt, @modelConfigId, @modelId, @enabled, @skillIds, @mcpServerIds, @createdAt, @updatedAt)`
      )
      .run({ ...a, enabled: a.enabled ? 1 : 0, skillIds: JSON.stringify(a.skillIds), mcpServerIds: JSON.stringify(a.mcpServerIds) });
  }

  updateAgent(a: Agent): void {
    this.db
      .prepare(
        `UPDATE agents SET name=@name, description=@description, icon=@icon, color=@color, system_prompt=@systemPrompt,
          model_config_id=@modelConfigId, model_id=@modelId, enabled=@enabled, skill_ids=@skillIds, mcp_server_ids=@mcpServerIds, updated_at=@updatedAt
         WHERE id=@id`
      )
      .run({ ...a, enabled: a.enabled ? 1 : 0, skillIds: JSON.stringify(a.skillIds), mcpServerIds: JSON.stringify(a.mcpServerIds) });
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

  // ------------------------------------------------------------------ sessions
  private sessionRawToRow(row: any): SessionRow {
    return {
      id: row.id,
      kind: row.kind,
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
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      lastMessageAt: row.last_message_at,
    };
  }

  insertSession(s: SessionRow): void {
    this.db
      .prepare(
        `INSERT INTO sessions (id, kind, title, description, workspace_id, workspace_path, agent_id, agent_name, agent_icon, agent_color, cwd, isolation, git_mode, branch, base_branch, worktree_id,
          model_config_id, model_id, task_status, task_order, status_changed_at, created_at, updated_at, last_message_at)
         VALUES (@id, @kind, @title, @description, @workspaceId, @workspacePath, @agentId, @agentName, @agentIcon, @agentColor, @cwd, @isolation, @gitMode, @branch, @baseBranch, @worktreeId,
          @modelConfigId, @modelId, @taskStatus, @taskOrder, @statusChangedAt, @createdAt, @updatedAt, @lastMessageAt)`
      )
      .run({ ...s, isolation: s.isolation ? 1 : 0 });
  }

  getSessionRow(id: string): SessionRow | null {
    const row = this.db.prepare('SELECT * FROM sessions WHERE id = ?').get(id);
    return row ? this.sessionRawToRow(row) : null;
  }

  listSessionRows(kind?: 'chat' | 'task', workspaceId?: string): SessionRow[] {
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
          task_status=@taskStatus, task_order=@taskOrder, status_changed_at=@statusChangedAt, updated_at=@updatedAt, last_message_at=@lastMessageAt, isolation=@isolation, git_mode=@gitMode
         WHERE id=@id`
      )
      .run({ ...next, isolation: next.isolation ? 1 : 0 });
  }

  deleteSession(id: string): void {
    const tx = this.db.transaction(() => {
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
      this.db
        .prepare('INSERT INTO task_status_history (session_id, from_status, to_status, changed_at) VALUES (?, NULL, ?, ?)')
        .run(session.id, 'discussion', now);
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
}

export { ProviderConfig };
