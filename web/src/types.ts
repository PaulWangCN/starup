// StarUp 2.0 Web 控制台 — 前后端共享数据模型（见 api-contract.md §2）

export type TaskStatus =
  | 'discussion'
  | 'todo'
  | 'in_progress'
  | 'to_test'
  | 'testing'
  | 'done'
  | 'cancelled';

export interface TaskColumnMeta {
  key: TaskStatus;
  label: string;
  color: string;
  hint: string;
}

export const TASK_COLUMNS: TaskColumnMeta[] = [
  { key: 'discussion', label: '讨论中', color: '#8b9bb4', hint: '需求讨论与方案梳理' },
  { key: 'todo', label: '待执行', color: '#6c8cff', hint: '已排期，等待开始' },
  { key: 'in_progress', label: '执行中', color: '#f0a94a', hint: '正在推进的任务' },
  { key: 'to_test', label: '待测试', color: '#b18cff', hint: '等待测试验收' },
  { key: 'testing', label: '测试中', color: '#4fc3d9', hint: '测试验证进行中' },
  { key: 'done', label: '已完成', color: '#56b980', hint: '已完成的任务' },
  { key: 'cancelled', label: '已取消', color: '#b07171', hint: '已取消的任务' },
];

export const TASK_STATUS_MAP: Record<TaskStatus, TaskColumnMeta> = TASK_COLUMNS.reduce(
  (acc, col) => {
    acc[col.key] = col;
    return acc;
  },
  {} as Record<TaskStatus, TaskColumnMeta>,
);

export type ProviderKind = 'deepseek' | 'opencode-go';

export interface ProviderConfig {
  id: string;
  name: string;
  provider: ProviderKind;
  baseUrl: string;
  apiKeyMasked: string;
  hasApiKey: boolean;
  models: { id: string; name?: string }[];
  defaultModel: string;
  temperature: number;
  maxTokens: number;
  createdAt: number;
  updatedAt: number;
}

export interface ProvidersResponse {
  providers: ProviderConfig[];
  defaultConfigId: string | null;
  defaultModel: string | null;
}

export interface GitInfo {
  isRepo: boolean;
  hasCommits: boolean;
  repoRoot: string | null;
  currentBranch: string | null;
  effectiveBaseBranch: string | null;
  canWorktree: boolean;
}

export interface Workspace {
  id: string;
  name: string;
  path: string;
  baseBranch: string | null;
  color: string | null;
  createdAt: number;
  updatedAt: number;
  git: GitInfo;
  sessionCount?: number;
}

export interface WorktreeInfo {
  id: string;
  repoRoot: string;
  repoName: string;
  path: string;
  branch: string;
  baseBranch: string;
  removedAt: number | null;
  exists: boolean;
  dirty?: boolean;
  merged?: boolean;
  sizeBytes?: number;
  error?: string;
}

export interface SessionTaskInfo {
  status: TaskStatus;
  order: number;
  statusChangedAt: number;
}

export interface SessionModelInfo {
  configId: string;
  configName: string;
  model: string;
  source: 'session' | 'agent' | 'global';
}

export interface Session {
  id: string;
  kind: 'chat' | 'task';
  title: string;
  description: string;
  workspaceId: string;
  workspaceName: string;
  workspacePath: string;
  agentId: string;
  agentName: string;
  agentIcon: string;
  agentColor: string;
  cwd: string;
  isolation: boolean;
  gitMode: 'worktree' | 'direct';
  branch: string | null;
  baseBranch: string | null;
  worktree: WorktreeInfo | null;
  modelOverride: { configId: string; model: string } | null;
  model: SessionModelInfo | null;
  task: SessionTaskInfo | null;
  running: boolean;
  createdAt: number;
  updatedAt: number;
  lastMessageAt: number;
}

export type TaskSession = Session & { task: SessionTaskInfo };

export interface Agent {
  id: string;
  name: string;
  description: string;
  icon: string;
  color: string;
  systemPrompt: string;
  modelConfigId: string | null;
  modelId: string | null;
  enabled: boolean;
  skillIds: string[];
  mcpServerIds: string[];
  createdAt: number;
  updatedAt: number;
  sessionCount?: number;
  referenced?: boolean;
}

/** 公共 Skill：全局启用时自动下发到全部 Agent；私有 Skill：在 Agent 中勾选后生效。 */
export type SkillScope = 'public' | 'normal';

export interface Skill {
  id: string;
  name: string;
  description: string;
  version?: string;
  path: string;
  content: string;
  /** 去掉 YAML frontmatter 的 Markdown 正文，供手动编辑使用。 */
  body: string;
  scope: SkillScope;
  enabled: boolean;
  effective: boolean;
  /** 模型通过 load_skill 成功读取该 Skill 正文的累计次数。 */
  callCount: number;
  /** 最近一次调用时间（毫秒时间戳）；从未调用为 null。 */
  lastUsedAt: number | null;
}

export interface ToolInfo {
  name: string;
  description: string;
}

export interface McpLog {
  ts: number;
  level: 'info' | 'warn' | 'error';
  message: string;
}

export interface McpRuntime {
  status: 'stopped' | 'starting' | 'running' | 'error';
  error: string | null;
  tools: ToolInfo[];
  startedAt: number | null;
  pid: number | null;
}

export type McpTransport = 'stdio' | 'http' | 'sse';

export interface McpServer {
  id: string;
  name: string;
  slug: string;
  enabled: boolean;
  autoStart: boolean;
  transport: McpTransport;
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  url: string;
  headers: Record<string, string>;
  createdAt: number;
  updatedAt: number;
  runtime: McpRuntime;
  logs: McpLog[];
}

export interface UiToolCall {
  id: string;
  name: string;
  arguments: string;
  result?: string | null;
  success?: boolean | null;
  durationMs?: number | null;
}

export interface UiMessage {
  id: string;
  role: 'user' | 'assistant' | 'error';
  content: string;
  reasoning?: string | null;
  createdAt: number;
  runId?: string | null;
  stopped?: boolean;
  isError?: boolean;
  toolCalls?: UiToolCall[];
}

export interface LiveToolCall {
  id: string;
  name: string;
  arguments: string;
  status: 'running' | 'done' | 'error';
  result?: string | null;
  success?: boolean | null;
  durationMs?: number | null;
}

export interface LiveState {
  runId: string;
  iteration: number;
  content: string;
  reasoning: string;
  toolCalls: LiveToolCall[];
}

// ---------- REST 响应 ----------

export interface HealthInfo {
  ok: boolean;
  version: string;
  dataDir: string;
  webDbPath: string;
}

export interface FsEntry {
  name: string;
  path: string;
}

export interface FsListResponse {
  path: string;
  parent: string | null;
  directories: FsEntry[];
}

export interface MessagesResponse {
  messages: UiMessage[];
  live: LiveState | null;
  running: boolean;
  eventSeq: number;
  session: Session;
}

export interface SendMessageResponse {
  ok: boolean;
  runId: string;
  message: UiMessage;
  eventSeq: number;
}

export interface RetryResponse {
  ok: boolean;
  runId: string;
  eventSeq: number;
}

export interface StopResponse {
  ok: boolean;
  stopping: boolean;
}

export interface DeleteSessionResponse {
  ok: boolean;
  worktreeKept: boolean;
  message: string;
}

export interface CreateTaskResponse {
  task: Session;
  runId: string | null;
  message?: UiMessage;
}

export interface TaskHistoryEntry {
  id: number;
  fromStatus: TaskStatus | null;
  toStatus: TaskStatus;
  changedAt: number;
}

export interface GitStatus {
  isRepo: boolean;
  repoRoot: string | null;
  currentBranch: string | null;
  head: string | null;
  dirty: boolean;
  changedFiles: { path: string; status: string }[];
  ahead?: number | null;
  isWorktree: boolean;
  worktreePath: string | null;
  worktreeBranch: string | null;
  baseBranch: string | null;
  worktreeExists: boolean;
  worktreeRemovedAt: number | null;
  merged: boolean | null;
}

export interface CommitResult {
  ok: boolean;
  hash: string;
  shortHash: string;
  message: string;
}

export interface MergeResult {
  ok: boolean;
  alreadyMerged?: boolean;
  mergeCommit?: string;
  worktreeCleaned: boolean;
  cleanupMessage?: string;
  branch: string;
  baseBranch: string;
}

export interface CleanupResult {
  ok: boolean;
  removed: boolean;
  message: string;
}

export interface WorktreeRecord {
  id: string;
  sessionId: string | null;
  sessionTitle: string | null;
  sessionExists: boolean;
  repoRoot: string;
  repoName: string;
  path: string;
  branch: string;
  baseBranch: string;
  createdAt: number;
  removedAt: number | null;
  exists: boolean;
  dirty: boolean | null;
  merged: boolean | null;
  sizeBytes: number | null;
  status: 'active' | 'removed' | 'missing';
  error?: string;
}

export interface SettingsInfo {
  worktreeRoot: string;
  defaultWorktreeRoot: string;
  dataDir: string;
  version: string;
  skillsDir: string;
  opencodeConfigPath: string;
  opencodeConfigAvailable: boolean;
  isDefaultWorktreeRoot: boolean;
}

export interface OpencodeCandidate {
  name: string;
  transport: 'stdio' | 'http' | 'sse';
  command?: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  alreadyExists: boolean;
}

export interface OpencodePreview {
  sourcePath: string;
  available: boolean;
  candidates: OpencodeCandidate[];
}

export interface InvalidateEvent {
  type: 'invalidate';
  entity:
    | 'sessions'
    | 'tasks'
    | 'agents'
    | 'providers'
    | 'skills'
    | 'mcp'
    | 'workspaces'
    | 'settings'
    | 'worktrees';
  id?: string;
  at: number;
}

export interface SessionEvent {
  seq: number;
  type: string;
  runId?: string;
  startedAt?: number;
  messageId?: string;
  iteration?: number;
  delta?: string;
  toolCall?: { id: string; name: string; arguments: string };
  id?: string;
  name?: string;
  success?: boolean;
  result?: string;
  error?: string;
  durationMs?: number;
  message?: UiMessage;
  status?: 'completed' | 'stopped' | 'error';
}
