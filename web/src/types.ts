// StarUp 2.1 Web 控制台 — 前后端共享数据模型（见 api-contract.md §2）

/** 看板阶段 ID。默认看板使用 7 个内置阶段，自定义看板可以有任意阶段 ID。 */
export type TaskStatus = string;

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

export type StageKind = 'discussion' | 'planning' | 'execution' | 'review' | 'testing' | 'done' | 'cancelled';

export interface BoardStage {
  id: string;
  name: string;
  color: string;
  kind: StageKind;
  description: string;
  agentId: string | null;
  /** false = 人工确认节点，自动流转到此暂停，等待用户点击继续。 */
  autoAdvance: boolean;
}

export interface Board {
  id: string;
  name: string;
  description: string;
  icon: string;
  color: string;
  stages: BoardStage[];
  agentIds: string[];
  coordinatorAgentId: string | null;
  autoFlow: boolean;
  maxSteps: number;
  maxAttempts: number;
  maxRuns: number;
  /** 'always' = 计划生成后必须由用户确认；'auto' = 自动批准（旧看板默认）。 */
  planApproval?: 'always' | 'auto';
  builtin: boolean;
  isDefault: boolean;
  taskCount?: number;
  createdAt: number;
  updatedAt: number;
}

export interface AgentRoleTemplate {
  key: string;
  name: string;
  title: string;
  description: string;
  icon: string;
  color: string;
  systemPrompt: string;
  suggestedSkillIds?: string[];
}

/** 供应商预设 id（内置目录 + 任意自定义 id）。 */
export type ProviderKind = string;
export type ProviderProtocol = 'openai' | 'anthropic' | 'gemini' | 'ollama';
export type ModelSource = 'vendor-api' | 'preset' | 'manual';
export type ModelsSource = ModelSource | 'unknown';

export interface ModelRef {
  id: string;
  name?: string;
  contextWindow?: number;
  maxOutputTokens?: number;
  inputPrice?: number;
  outputPrice?: number;
  cacheReadPrice?: number;
  capabilities?: string[];
  source?: ModelSource;
}

export interface ProviderConfig {
  id: string;
  name: string;
  provider: ProviderKind;
  protocol: ProviderProtocol;
  baseUrl: string;
  apiKeyMasked: string;
  hasApiKey: boolean;
  requiresApiKey: boolean;
  models: ModelRef[];
  defaultModel: string;
  temperature: number;
  maxTokens: number;
  modelsSource?: ModelsSource;
  modelsFetchedAt?: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface ProviderPreset {
  id: string;
  label: string;
  protocol: ProviderProtocol;
  baseUrl: string;
  category: 'international' | 'china' | 'aggregator' | 'local' | 'cloud' | 'gateway';
  docsUrl?: string;
  keyUrl?: string;
  notes?: string;
  requiresApiKey: boolean;
  models: ModelRef[];
  tags?: string[];
}

export interface ProviderCatalogView {
  protocols: Array<{ id: ProviderProtocol; label: string; description: string }>;
  categories: Array<{ id: ProviderPreset['category']; label: string }>;
  presets: ProviderPreset[];
}

/** 会话上下文压缩与摘要状态。 */
export interface CompactionRecord {
  id: string;
  sessionId: string;
  mode: 'auto' | 'manual' | 'micro';
  model: string;
  tokensBefore: number;
  tokensAfter: number;
  savedTokens: number;
  summarizedMessages: number;
  keptMessages: number;
  durationMs: number;
  createdAt: number;
}

export interface SessionContextView {
  sessionId: string;
  model: string;
  contextWindow: number;
  maxOutputTokens: number;
  threshold: number;
  autoCompact: boolean;
  estimatedTokens: number;
  rawTokens: number;
  usagePercent: number;
  summary: string;
  summaryTokens: number;
  summaryUpdatedAt: number | null;
  cutoffMessageId: string | null;
  coveredMessages: number;
  totalMessages: number;
  compactions: number;
  tokensSaved: number;
  history: CompactionRecord[];
  updatedAt: number | null;
}

export type MemoryScope = 'user' | 'project' | 'reference' | 'session';
export type MemoryCategory = 'preference' | 'convention' | 'decision' | 'pitfall' | 'fact' | 'reference';

export interface MemoryRecord {
  id: string;
  title: string;
  content: string;
  scope: MemoryScope;
  category: MemoryCategory;
  tags: string[];
  pinned: boolean;
  enabled: boolean;
  source: 'manual' | 'auto' | 'tool';
  confidence: number;
  sessionId: string | null;
  workspaceId: string | null;
  agentId: string | null;
  createdAt: number;
  updatedAt: number;
  lastUsedAt: number | null;
  useCount: number;
}

export interface MemorySettings {
  injectionEnabled: boolean;
  autoExtract: boolean;
  maxInjected: number;
  maxChars: number;
}

export interface MemoryStats {
  total: number;
  enabled: number;
  pinned: number;
  byScope: Record<string, number>;
  byCategory: Record<string, number>;
  autoCount: number;
  totalUses: number;
  recent: MemoryRecord[];
}

export interface UsageRecord {
  id: string;
  sessionId: string | null;
  runId: string | null;
  taskId: string | null;
  agentId: string | null;
  configId: string | null;
  provider: string;
  model: string;
  protocol: string;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  cachedTokens: number;
  reasoningTokens: number;
  costUsd: number;
  priced: boolean;
  source: string;
  createdAt: number;
}

export interface UsageSummary {
  days: number;
  since: number;
  totals: {
    calls: number;
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    cachedTokens: number;
    reasoningTokens: number;
    costUsd: number;
    pricedCalls: number;
    unpricedCalls: number;
  };
  today: { calls: number; totalTokens: number; costUsd: number };
  byModel: Array<{ provider: string; model: string; calls: number; promptTokens: number; completionTokens: number; totalTokens: number; costUsd: number }>;
  bySource: Array<{ source: string; calls: number; totalTokens: number; costUsd: number }>;
  byDay: Array<{ day: string; calls: number; totalTokens: number; promptTokens: number; completionTokens: number; costUsd: number }>;
  recent: UsageRecord[];
  savings: { compactions: number; tokensSaved: number; memories: number; memoryUses: number };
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
  /** 是否为系统默认工作区（默认工作区不可删除）。 */
  isDefault: boolean;
}

export interface WorkspaceDeleteResult {
  ok: true;
  movedSessions: number;
  movedTasks: number;
  defaultWorkspaceId: string;
  message: string;
}

export interface WorkspaceArchiveResult {
  ok: true;
  archived: number;
  message: string;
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
  name: string;
  color: string;
  kind: StageKind | 'custom';
  phase?: TaskPhase;
  phaseLabel?: string;
  waitingOnYou?: boolean;
  attention?: { kind: 'plan' | 'approval' | 'acceptance' | 'failure' | 'paused' | 'gate'; title: string; detail: string } | null;
}

export type PlanStatus = 'planning' | 'executing' | 'review' | 'paused' | 'failed' | 'completed' | 'cancelled';
export type PauseKind = 'manual' | 'gate' | 'plan_review' | 'review_failed' | 'review_error' | 'budget' | 'step_failed' | 'plan_failed' | 'runtime_error' | 'rate_limited';
export type StepStatus = 'pending' | 'running' | 'completed' | 'failed' | 'blocked' | 'skipped' | 'cancelled';
export type WorkflowRunKind = 'plan' | 'step' | 'review';
export type ArtifactType = 'plan' | 'step' | 'review' | 'note' | 'doc' | 'test' | 'code';

export interface TaskPlan {
  taskId: string;
  summary: string;
  status: PlanStatus;
  pauseReason: string | null;
  pauseKind: PauseKind | null;
  error: string | null;
  runCount: number;
  createdAt: number;
  updatedAt: number;
  version?: number;
  approvedAt?: number | null;
  acceptedAt?: number | null;
  reworkCount?: number;
}

export interface PlanStep {
  id: string;
  taskId: string;
  seq: number;
  title: string;
  description: string;
  instruction: string;
  agentId: string;
  /** 步骤级模型覆盖；两项都为空时回退到该步骤 Agent 的绑定模型，再回退全局默认。 */
  modelConfigId: string | null;
  modelId: string | null;
  dependsOn: string[];
  acceptance: string[];
  status: StepStatus;
  attempts: number;
  output: string | null;
  error: string | null;
  sessionId: string | null;
  startedAt: number | null;
  finishedAt: number | null;
  updatedAt: number;
}

export interface TaskRun {
  id: string;
  taskId: string;
  stepId: string | null;
  stageId: string;
  agentId: string;
  kind: WorkflowRunKind;
  status: 'running' | 'completed' | 'failed' | 'stopped';
  sessionId: string | null;
  error: string | null;
  summary: string | null;
  startedAt: number;
  finishedAt: number | null;
}

export interface TaskArtifact {
  id: string;
  taskId: string;
  stepId: string | null;
  stageId: string | null;
  type: ArtifactType;
  title: string;
  content: string;
  createdAt: number;
}

export type CheckpointKind = 'manual' | 'before_step' | 'after_step' | 'pre_rollback' | 'budget';

export interface TaskCheckpoint {
  id: string;
  taskId: string;
  stepId: string | null;
  kind: CheckpointKind;
  label: string;
  reason: string;
  commit: string;
  ref: string;
  branch: string | null;
  files: string[];
  fileCount: number;
  insertions: number;
  deletions: number;
  completedThrough: number;
  createdAt: number;
}

export interface WorkflowSummary {
  status: PlanStatus | 'idle';
  pauseReason: string | null;
  pauseKind: PauseKind | null;
  error: string | null;
  stepsTotal: number;
  stepsCompleted: number;
  stepsFailed: number;
  activeStepTitle: string | null;
  runCount: number;
  phase?: TaskPhase;
  phaseLabel?: string;
  waitingOnYou?: boolean;
  activeStepSeq?: number | null;
  version?: number;
  approvedAt?: number | null;
  acceptedAt?: number | null;
}

export interface WorkflowView {
  taskId: string;
  boardId: string | null;
  boardName: string;
  autoFlow: boolean;
  running: boolean;
  phase?: TaskPhase;
  phaseLabel?: string;
  waitingOnYou?: boolean;
  activeStepSeq?: number | null;
  version?: number;
  approvedAt?: number | null;
  acceptedAt?: number | null;
  stages: BoardStage[];
  currentStage: BoardStage | null;
  stageIndex: number;
  plan: TaskPlan | null;
  steps: PlanStep[];
  runs: TaskRun[];
  artifacts: TaskArtifact[];
  checkpoints?: TaskCheckpoint[];
  agents: Agent[];
  /** 每个步骤（含其只读子代理）累计的模型用量与费用。 */
  stepUsage?: Record<string, StepUsageView>;
  /** 任务级成本 / Token / 执行时长护栏的实时用量。 */
  budget: TaskBudgetView;
  /** 当前是否有会话正处于供应商限流自动等待中（用于展示倒计时与“不会失败”的提示）。 */
  rateLimit?: RateLimitWaitInfo | null;
  canStart: boolean;
  canPause: boolean;
  canRetry: boolean;
  canCancel: boolean;
}

export interface StepUsageView {
  calls: number;
  totalTokens: number;
  costUsd: number;
  unpricedCalls: number;
}

export interface TaskBudgetView {
  configured: boolean;
  exceeded: boolean;
  near: boolean;
  reasons: string[];
  warnings: string[];
  maxCostUsd: number;
  maxTokens: number;
  maxWallMinutes: number;
  spentCostUsd: number;
  spentTokens: number;
  spentMinutes: number;
  /** 因供应商限流自动等待的总时长（毫秒）；已从执行时长中扣除。 */
  rateLimitWaitMs?: number;
  calls: number;
  pricedCalls: number;
  unpricedCalls: number;
  costRatio: number | null;
  tokenRatio: number | null;
  timeRatio: number | null;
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
  boardId: string | null;
  autoFlow: boolean;
  parentTaskId: string | null;
  planStepId: string | null;
  /** 归档时间戳；未归档为 null。 */
  archivedAt: number | null;
  modelOverride: { configId: string; model: string } | null;
  model: SessionModelInfo | null;
  task: SessionTaskInfo | null;
  workflow?: WorkflowSummary | null;
  running: boolean;
  createdAt: number;
  updatedAt: number;
  lastMessageAt: number;
}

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
  builtin?: boolean;
  roleKey?: string | null;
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

/** 用户消息里的图片附件元数据；原始文件通过 /api/chat/attachments/:id 读取。 */
export interface UiAttachment {
  id: string;
  kind: 'image';
  mime: string;
  name: string;
  size: number;
  createdAt: number;
}

/** 对话语音输入方式：浏览器实时听写，或 OpenAI 兼容 /audio/transcriptions 服务端转写。 */
export type SpeechProvider = 'browser' | 'openai-compatible';

export interface SpeechConfig {
  provider: SpeechProvider;
  baseUrl: string;
  model: string;
  language: string;
  hasApiKey: boolean;
  apiKeyMasked: string;
  configured: boolean;
  /** 后端可选的录音大小/转写超时限制，用于界面提示。 */
  serverMaxBytes?: number;
  serverTimeoutMs?: number;
}

export interface SpeechConfigUpdate {
  provider?: SpeechProvider;
  baseUrl?: string;
  model?: string;
  language?: string;
  /** 留空表示不修改已保存的密钥。 */
  apiKey?: string;
  clearApiKey?: boolean;
}

export interface SpeechTranscriptionResponse {
  ok: true;
  text: string;
  model: string;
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
  attachments?: UiAttachment[];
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
  /** 运行中且正在因 429 自动等待时的时间信息。 */
  rateLimit?: RateLimitWaitInfo | null;
  eventSeq: number;
  session: Session;
}

/** 供应商限流自动等待的实时信息（服务端 RateLimitWaitInfo 的前端镜像）。 */
export interface RateLimitWaitInfo {
  providerKey: string;
  startedAt: number;
  resumeAt: number;
  waitMs: number;
  attempt: number;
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

export interface GitFileDiff {
  path: string;
  diff: string;
  truncated: boolean;
  binary: boolean;
  untracked: boolean;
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
  defaultWorkspaceId: string;
  defaultWorkspaceName: string;
  defaultWorkspacePath: string;
  defaultWorkspaceAutoRoot: string;
  dataDir: string;
  version: string;
  skillsDir: string;
  opencodeConfigPath: string;
  opencodeConfigAvailable: boolean;
  isDefaultWorktreeRoot: boolean;
  /** 2.1：新任务计划确认的全局默认。默认 'auto'（风险驱动直接推进）；设为 'always' 则所有交互式新任务先审计划。 */
  planApprovalDefault?: 'always' | 'auto';
  /** 安全底座：命令执行后端（local 默认 | docker | auto）、镜像、额外透传的环境变量名。 */
  execBackend?: 'local' | 'docker' | 'auto';
  execDockerImage?: string;
  execEnvPassthrough?: string[];
    /** 2.1：动作级自主权限策略。 */
    autonomyPolicy?: AutonomyPolicy;
    policyCategories?: Array<{ key: PolicyCategory; label: string; description: string }>;
    /** 2.6：夜航/无人值守权限守卫。 */
    nightGuardPolicy?: NightGuardPolicy;
    /** 2.5：辅助模型（上下文压缩、记忆提炼、提交信息草稿）；未设置回退全局默认。 */
    utilityModelConfigId?: string;
    utilityModelId?: string;
    utilityModelResolved?: { configId: string; model: string; source: 'utility' | 'default' } | null;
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
    | 'boards'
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
  /** rate_limit_wait / rate_limit_resumed 事件携带的自动等待信息。 */
  resumeAt?: number;
  waitMs?: number;
  attempt?: number;
  reason?: string;
  waitedMs?: number;
}

// ------------------------------------------------------------------ 任务协作 2.1（前端视图类型）
export type TaskPhase =
  | 'clarifying'
  | 'plan_review'
  | 'developing'
  | 'verifying'
  | 'awaiting_acceptance'
  | 'delivered'
  | 'cancelled';

export const TASK_PHASE_LABELS: Record<TaskPhase, string> = {
  clarifying: '需求澄清',
  plan_review: '计划待确认',
  developing: '开发中',
  verifying: '验证中',
  awaiting_acceptance: '待你验收',
  delivered: '已交付',
  cancelled: '已取消',
};

export type TaskEventType =
  | 'task_created'
  | 'user_message'
  | 'agent_message'
  | 'run_started'
  | 'run_finished'
  | 'loop_detected'
  | 'rate_limit'
  | 'tool_call'
  | 'file_changed'
  | 'command_run'
  | 'test_result'
  | 'plan_submitted'
  | 'plan_edited'
  | 'plan_approved'
  | 'plan_regenerated'
  | 'step_started'
  | 'step_finished'
  | 'review_submitted'
  | 'approval_requested'
  | 'approval_decided'
  | 'instruction_added'
  | 'instruction_applied'
  | 'checkpoint_created'
  | 'checkpoint_restored'
  | 'stage_changed'
  | 'paused'
  | 'resumed'
  | 'failure'
  | 'accepted'
  | 'rework_requested'
  | 'delivered'
  | 'cancelled'
  | 'info';

export type TaskEventPhase = 'understand' | 'plan' | 'execute' | 'verify' | 'accept' | 'feedback' | 'system';

export interface TaskEvent {
  id: string;
  taskId: string;
  seq: number;
  type: TaskEventType;
  phase: TaskEventPhase;
  actorKind: 'user' | 'agent' | 'system' | 'tool';
  actorName: string;
  title: string;
  detail: string;
  status: 'running' | 'done' | 'failed' | 'stopped' | 'waiting' | 'info';
  parentId: string | null;
  runId: string | null;
  startedAt: number;
  endedAt: number | null;
  artifactId: string | null;
  payload: Record<string, any>;
}

export interface PlanRevision {
  id: string;
  taskId: string;
  version: number;
  kind: 'submitted' | 'edited' | 'approved' | 'feedback';
  summary: string;
  steps: Array<{
    id: string;
    seq: number;
    title: string;
    description: string;
    instruction: string;
    agentId: string;
    modelConfigId?: string | null;
    modelId?: string | null;
    acceptance: string[];
  }>;
  comment: string;
  createdAt: number;
}

export interface TaskInstruction {
  id: string;
  taskId: string;
  content: string;
  status: 'pending' | 'applied' | 'dismissed';
  createdAt: number;
  appliedAt: number | null;
}

export type PolicyEffect = 'auto' | 'ask' | 'deny';
export type PolicyCategory = 'read' | 'write' | 'exec' | 'network' | 'publish' | 'secrets' | 'delete';
export type AutonomyPolicy = Record<PolicyCategory, PolicyEffect>;

/** 夜航/无人值守守卫：基础策略为 ask 且未获会话授权时，自动拒绝还是自动放行。 */
export type NightGuardAction = 'deny' | 'allow';
export interface NightGuardPolicy {
  onAsk: NightGuardAction;
}
/** 单个夜航任务的 ask 兜底：inherit 跟随全局守卫，其余覆盖全局。 */
export type NightJobAskFallback = 'inherit' | 'deny' | 'allow';

export type ApprovalDecision = 'approve_once' | 'approve_session' | 'approve_task' | 'approve_workspace' | 'deny';
export type ApprovalStatus = 'pending' | 'approved' | 'denied' | 'cancelled' | 'expired';
/** 审批作用域授权：选择“本会话/本任务/本工作区”后，同 actionKey 在有效期内自动允许。 */
export type ApprovalGrantScope = 'session' | 'task' | 'workspace';
export interface ApprovalGrant {
  id: string;
  scope: ApprovalGrantScope;
  scopeId: string;
  actionKey: string;
  category: string;
  toolName: string;
  title: string;
  approvalId: string | null;
  createdAt: number;
  expiresAt: number | null;
  revokedAt: number | null;
}

export interface ApprovalRequest {
  id: string;
  taskId: string | null;
  sessionId: string;
  runId: string | null;
  agentName: string;
  toolName: string;
  actionKey: string;
  category: PolicyCategory;
  title: string;
  detail: string;
  target: string;
  effect: string;
  risk: 'low' | 'medium' | 'high';
  status: ApprovalStatus;
  decisionNote: string;
  createdAt: number;
  decidedAt: number | null;
  sessionTitle?: string;
  taskTitle?: string;
}

export interface InboxItem {
  id: string;
  group: 'approval' | 'plan' | 'failure' | 'acceptance' | 'gate';
  taskId: string;
  taskTitle: string;
  summary: string;
  detail: string;
  createdAt: number;
  approvalId?: string;
  actionKey?: string;
}

export interface InboxGroup {
  key: 'approval' | 'plan' | 'failure' | 'acceptance';
  label: string;
  description: string;
  count: number;
  items: InboxItem[];
}

export interface HandledItem {
  id: string;
  taskId: string | null;
  taskTitle: string;
  action: string;
  detail: string;
  at: number;
}

export interface InboxView {
  total: number;
  groups: InboxGroup[];
  handled: HandledItem[];
}

// ---------- 4.0 人机协作闭环：结构化提问 / Diff 行内批注 ----------
export type AgentQuestionStatus = 'pending' | 'answered' | 'cancelled';

export interface AgentQuestion {
  id: string;
  /** 任务/步骤子会话统一归属根任务 id；对话中的问题为 null */
  taskId: string | null;
  sessionId: string;
  runId: string | null;
  agentName: string;
  title: string;
  detail: string;
  options: string[];
  allowMultiple: boolean;
  allowFreeText: boolean;
  status: AgentQuestionStatus;
  selected: string[];
  answerText: string;
  createdAt: number;
  answeredAt: number | null;
  sessionTitle?: string;
  taskTitle?: string;
}

export type ReviewCommentSide = 'new' | 'old' | 'context';
export type ReviewCommentStatus = 'open' | 'sent';

export interface TaskReviewComment {
  id: string;
  taskId: string;
  filePath: string;
  lineNo: number;
  side: ReviewCommentSide;
  lineText: string;
  body: string;
  status: ReviewCommentStatus;
  createdAt: number;
  sentAt: number | null;
}

export interface ProductMetrics {
  generatedAt: number;
  definitions: Record<string, string>;
  tasks: {
    total: number;
    active: number;
    awaitingAcceptance: number;
    delivered: number;
    cancelled: number;
    finished: number;
  };
  quality: {
    firstPassAcceptanceRate: number | null;
    firstPassAccepted: number;
    accepted: number;
    reworkRate: number | null;
    reworked: number;
    falseCompletionRate: number | null;
    reviewPassed: number;
    reviewFailed: number;
    approvalsDecided: number;
    approvalsDenied: number;
    approvalBlockRate: number | null;
  };
  effort: {
    avgHumanInterventionsPerTask: number | null;
    totalHumanInterventions: number;
    avgTaskDurationMs: number | null;
    medianTimeToKickoffMs: number | null;
    avgRunsPerTask: number | null;
  };
  adoption: {
    boardsTotal: number;
    boardsCustom: number;
    agentsTotal: number;
    agentsCustom: number;
    tasksOnDefaultBoard: number;
    tasksWithPlanEdits: number;
    tasksWithRework: number;
    advancedConfigUsageRate: number | null;
  };
  suggestions: Array<{ id: string; title: string; detail: string }>;
}

// ------------------------------------------------------------------ 2.4 夜航 / 预检 / 验收单 / 自迭代

export type NightJobStatus =
  | 'queued'
  | 'running'
  | 'awaiting_plan'
  | 'awaiting_acceptance'
  | 'completed'
  | 'failed'
  | 'cancelled';

export interface NightJob {
  id: string;
  title: string;
  prompt: string;
  workspaceId: string | null;
  workspaceName: string | null;
  agentId: string | null;
  scheduledFor: number;
  status: NightJobStatus;
  taskId: string | null;
  taskTitle: string | null;
  taskPhase: string | null;
  taskPhaseLabel: string | null;
  autoApprovePlan: boolean;
  askFallback: NightJobAskFallback;
  error: string;
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
}

export interface NightJobInput {
  title?: string;
  prompt: string;
  workspaceId?: string | null;
  agentId?: string | null;
  scheduledFor?: number | string;
  autoApprovePlan?: boolean;
  askFallback?: NightJobAskFallback;
}

export interface NightReportGroup {
  key: 'completed' | 'awaitingAcceptance' | 'awaitingPlan' | 'failed' | 'active' | 'cancelled';
  label: string;
  description: string;
  jobs: NightJob[];
}

export interface NightReport {
  generatedAt: number;
  since: number;
  until: number;
  title: string;
  counts: {
    total: number;
    completed: number;
    awaitingAcceptance: number;
    awaitingPlan: number;
    failed: number;
    active: number;
    cancelled: number;
  };
  groups: NightReportGroup[];
  highlights: string[];
  recommendations: Array<{ id: string; title: string; detail: string; taskId?: string }>;
  inboxTotal: number;
  pendingApprovals: number;
  pendingPlans: number;
  awaitingAcceptance: number;
}

export type PreflightStatus = 'pass' | 'warn' | 'fail';

export interface PreflightCheck {
  id: string;
  label: string;
  status: PreflightStatus;
  detail: string;
  hint: string;
}

export interface PreflightAction {
  id: 'install' | 'init_git';
  label: string;
  description: string;
  command: string;
}

export interface WorkspacePreflight {
  workspaceId: string;
  workspaceName: string;
  path: string;
  checkedAt: number;
  ready: boolean;
  summary: string;
  checks: PreflightCheck[];
  actions: PreflightAction[];
  packageManager: 'npm' | 'pnpm' | 'yarn' | 'bun' | null;
  git: GitInfo | null;
  scripts: string[];
  dependenciesInstalled: boolean;
  diskFreeBytes: number | null;
  nodeVersion: string | null;
}

export interface PrepareResult {
  ok: boolean;
  workspaceId: string;
  command: string;
  output: string;
  durationMs: number;
  preflight: WorkspacePreflight;
}

export interface AcceptanceBrowserEvidence {
  id: string;
  taskId: string;
  stepId: string | null;
  stepSeq: number | null;
  stepTitle: string | null;
  url: string;
  finalUrl: string;
  title: string;
  status: 'passed' | 'failed';
  consoleErrors: string[];
  networkFailures: Array<{ url: string; status?: number; error?: string; type?: string }>;
  error: string | null;
  createdAt: number;
  /** 本机图片 API 地址；没有截图或采集失败时为 null。 */
  screenshotUrl: string | null;
}

export interface AcceptanceReport {
  taskId: string;
  generatedAt: number;
  title: string;
  taskSummary: string;
  phase: TaskPhase;
  phaseLabel: string;
  workspaceName: string;
  branch: string | null;
  baseBranch: string | null;
  isolation: 'worktree' | 'direct';
  plan: {
    version: number;
    summary: string;
    status: PlanStatus;
    stepsTotal: number;
    stepsCompleted: number;
    acceptedAt: number | null;
    reworkCount: number;
  } | null;
  steps: Array<{
    seq: number;
    title: string;
    status: StepStatus;
    attempts: number;
    durationMs: number | null;
    outputExcerpt: string;
    error: string | null;
  }>;
  reviews: Array<{ title: string; passed: boolean; summary: string; createdAt: number }>;
  verification: {
    reviewRuns: number;
    reviewsPassed: number;
    reviewsFailed: number;
    testsRun: number;
    testFailures: number;
    lastTestAt: number | null;
  };
  changes: {
    available: boolean;
    branch: string | null;
    dirtyFiles: Array<{ path: string; status: string }>;
    fileCount: number;
    insertions: number;
    deletions: number;
    note: string;
  };
  artifacts: Array<{ id: string; type: string; title: string; excerpt: string; createdAt: number }>;
  checkpoints: Array<{ id: string; label: string; kind: CheckpointKind; commit: string; completedThrough: number; createdAt: number }>;
  events: {
    total: number;
    failures: Array<{ title: string; detail: string; at: number }>;
    humanDecisions: Array<{ title: string; detail: string; at: number }>;
  };
  usage: { calls: number; totalTokens: number; costUsd: number; unpricedCalls?: number } | null;
  browserEvidence?: AcceptanceBrowserEvidence[];
  risks: string[];
  conclusion: string;
  contentHtml?: string;
  contentMarkdown?: string;
}

export interface AcceptanceReportShare {
  id: string;
  token: string;
  url: string;
  path: string;
  taskId: string;
  createdAt: number;
  title: string;
}

export interface SelfIterationCheck {
  id: string;
  label: string;
  status: PreflightStatus;
  detail: string;
}

export interface SelfIterationSuggestion {
  id: string;
  title: string;
  detail: string;
  category: 'reliability' | 'throughput' | 'experience' | 'quality' | 'operations';
  priority: 'high' | 'medium' | 'low';
  evidence: string;
  proposedChange: string;
  acceptance: string;
  taskPrompt: string;
}

export interface SelfIterationSettings {
  sourceWorkspaceId: string | null;
  autoSuggest: boolean;
}

export interface SelfIterationStatus {
  generatedAt: number;
  runtimeVersion: string;
  source: {
    workspaceId: string | null;
    workspaceName: string | null;
    path: string | null;
    exists: boolean;
    isStarUpRepo: boolean;
    repoVersion: string | null;
    branch: string | null;
    dirtyFiles: number | null;
    relation: 'same' | 'different' | 'unknown';
    note: string;
  };
  settings: SelfIterationSettings;
  readiness: SelfIterationCheck[];
  suggestions: SelfIterationSuggestion[];
  loop: Array<{ key: string; title: string; detail: string; ready: boolean }>;
  deploy: {
    previewRequired: boolean;
    restartRequired: boolean;
    commands: Array<{ label: string; command: string; description: string }>;
    rollback: string;
    caveats: string[];
  };
  stats: {
    tasks: number;
    delivered: number;
    awaitingAcceptance: number;
    failed: number;
    memories: number;
    enabledProviders: number;
  };
}

/** 2.6 成本归因报表（镜像 src/web/costReport.ts，均为只读聚合结果）。 */
export interface CostReportBudget {
  configured: boolean;
  exceeded: boolean;
  near: boolean;
  reasons: string[];
  warnings: string[];
  maxCostUsd: number;
  maxTokens: number;
  maxWallMinutes: number;
  spentCostUsd: number;
  spentTokens: number;
  spentMinutes: number;
  calls: number;
  unpricedCalls: number;
  costRatio: number | null;
  tokenRatio: number | null;
  timeRatio: number | null;
}

export interface CostReportTaskRow {
  taskId: string;
  title: string;
  phaseLabel: string;
  calls: number;
  promptTokens: number;
  completionTokens: number;
  cachedTokens: number;
  totalTokens: number;
  costUsd: number;
  pricedCalls: number;
  unpricedCalls: number;
  budget: CostReportBudget | null;
}

export interface CostReportAgentRow {
  agentId: string | null;
  name: string;
  enabled: boolean;
  calls: number;
  totalTokens: number;
  costUsd: number;
  unpricedCalls: number;
  taskCount: number;
  costShare: number;
}

export interface CostReportModelRow {
  provider: string;
  model: string;
  calls: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  cachedTokens: number;
  costUsd: number;
  pricedCalls: number;
  unpricedCalls: number;
  cacheRate: number;
  avgCostPer1kTokens: number;
  costShare: number;
}

export interface CostReportSourceRow {
  source: string;
  calls: number;
  totalTokens: number;
  costUsd: number;
  unpricedCalls: number;
  costShare: number;
}

export interface CostReportDayRow {
  day: string;
  calls: number;
  totalTokens: number;
  costUsd: number;
}

export interface CostReportAlert {
  kind: 'budget_exceeded' | 'budget_near' | 'unpriced' | 'untracked';
  taskId: string | null;
  title: string;
  detail: string;
}

export interface CostReport {
  days: number;
  since: number;
  generatedAt: number;
  totals: {
    calls: number;
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    cachedTokens: number;
    reasoningTokens: number;
    costUsd: number;
    pricedCalls: number;
    unpricedCalls: number;
    cacheRate: number;
    taskCount: number;
    agentCount: number;
    trackedCalls: number;
    untrackedCalls: number;
    costTrackedUsd: number;
    costUntrackedUsd: number;
    avgCostPerTaskUsd: number;
    avgCostPerCallUsd: number;
    budgetExceededCount: number;
    budgetNearCount: number;
  };
  byTask: CostReportTaskRow[];
  byAgent: CostReportAgentRow[];
  byModel: CostReportModelRow[];
  bySource: CostReportSourceRow[];
  byDay: CostReportDayRow[];
  alerts: CostReportAlert[];
}

// ------------------------------------------------------------------ 2.8 代码图谱 / 本地代码索引

export interface CodeGraphUsage {
  searches: number;
  references: number;
  contexts: number;
  repoMaps: number;
  toolCalls: number;
  savedChars: number;
  savedTokensEstimate: number;
  repoMapTokens: number;
}

export interface CodeGraphSettings {
  enabled: boolean;
  autoInject: boolean;
  maxMapTokens: number;
}

export interface CodeGraphStatus {
  workspaceId: string;
  workspaceName: string;
  root: string;
  indexed: boolean;
  builtAt: string | null;
  updatedAt: string | null;
  lastSyncAt: string | null;
  files: number;
  lines: number;
  bytes: number;
  symbols: number;
  edges: number;
  references: number;
  languages: Record<string, number>;
  parseErrors: number;
  skipped: number;
  truncated: boolean;
  dbBytes: number;
  revision: number;
  syncing: boolean;
  jobError?: string | null;
  jobStartedAt?: string | null;
  jobMode?: 'rebuild' | 'sync' | null;
  settings: CodeGraphSettings;
  usage: CodeGraphUsage;
  /** 最近的检索/同步等短事件，最多 20 条，新→旧 */
  recentActivity?: { at: string; kind: string; text: string }[];
}

export interface CodeGraphNode {
  id: string;
  path: string;
  label: string;
  dir: string;
  language: string;
  lines: number;
  symbols: number;
  imports: number;
  importedBy: number;
  score: number;
  /** 该文件导出或顶层符号摘要，最多 8 个 */
  topSymbols: { name: string; kind: string; line: number; signature?: string }[];
}

export interface CodeGraphEdge {
  from: string;
  to: string;
  kind: 'import' | 'call';
  weight: number;
}

export interface CodeGraphData {
  status: CodeGraphStatus;
  nodes: CodeGraphNode[];
  edges: CodeGraphEdge[];
  totalFiles: number;
  totalEdges: number;
  truncated: boolean;
  focus: string | null;
}

export interface CodeSearchItem {
  file: string;
  line: number;
  text: string;
  kind: 'symbol' | 'text' | 'import' | 'path' | 'regex';
  symbol?: { name: string; kind: string; line: number; endLine: number; signature?: string; exported?: boolean };
  score: number;
}

export interface CodeSearchResult {
  workspaceId: string;
  query: string;
  mode: 'symbol' | 'text' | 'regex';
  tookMs: number;
  total: number;
  results: CodeSearchItem[];
  truncated: boolean;
}

// ------------------------------------------------------------------ 5.0 定时任务

export type ScheduleTriggerType = 'once' | 'interval' | 'cron';
export type ScheduleTarget = 'task' | 'chat';
export type ScheduleRunStatus = 'started' | 'failed' | 'skipped';
export type ScheduleRunTrigger = 'schedule' | 'manual';

export interface Schedule {
  id: string;
  name: string;
  prompt: string;
  triggerType: ScheduleTriggerType;
  cronExpr: string | null;
  intervalMinutes: number | null;
  runAt: number | null;
  nextRunAt: number | null;
  enabled: boolean;
  autoPaused: boolean;
  target: ScheduleTarget;
  workspaceId: string | null;
  workspaceName: string | null;
  agentId: string | null;
  agentName: string | null;
  isolation: boolean;
  autoApprovePlan: boolean;
  lastRunAt: number | null;
  lastStatus: ScheduleRunStatus | null;
  lastError: string | null;
  consecutiveFailures: number;
  createdAt: number;
  updatedAt: number;
}

export interface ScheduleRun {
  id: string;
  scheduleId: string;
  scheduleName: string;
  trigger: ScheduleRunTrigger;
  status: ScheduleRunStatus;
  target: ScheduleTarget;
  scheduledFor: number;
  startedAt: number;
  finishedAt: number;
  sessionId: string | null;
  taskId: string | null;
  autoApprovePlan: boolean;
  summary: string;
  error: string | null;
}

export interface ScheduleInput {
  name?: string;
  prompt: string;
  triggerType: ScheduleTriggerType;
  cronExpr?: string | null;
  intervalMinutes?: number | null;
  runAt?: number | null;
  workspaceId?: string | null;
  agentId?: string | null;
  target?: ScheduleTarget;
  isolation?: boolean;
  autoApprovePlan?: boolean;
}

export interface ScheduleMeta {
  timezone: string;
  autoPauseAfter: number;
}

/** 桌面端首次启动引导状态（GET /api/setup、POST /api/setup/complete）。 */
export interface SetupState {
  completed: boolean;
  hasProvider: boolean;
  hasWorkspace: boolean;
  skipped: boolean;
}

// ------------------------------------------------------------------ 交付回执（Delivery Receipt）
export type DeliveryReceiptStatus = 'verified' | 'failed' | 'inconclusive';

export type ReceiptCheckStatus = 'passed' | 'failed' | 'error';

export interface ReceiptCheck {
  command: string;
  label: string;
  exitCode: number | null;
  durationMs: number;
  timedOut: boolean;
  /** 输出末尾（上限 6000 字符）。 */
  output: string;
  outputSha256: string;
  status: ReceiptCheckStatus;
}

export interface ReceiptCommandInput {
  command: string;
  label?: string;
}

export interface DeliveryReceipt {
  id: string;
  taskId: string | null;
  sessionId: string | null;
  workspaceId: string | null;
  createdAt: number;
  status: DeliveryReceiptStatus;
  /** 验证时所在工作树是否与 HEAD 一致（干净 Git 检出）。 */
  clean: boolean;
  commit: string | null;
  branch: string | null;
  dirty: boolean;
  dirtyFiles: string[];
  changedFiles: string[];
  diffStat: string;
  mode: 'worktree' | 'cwd';
  noRepo: boolean;
  checks: ReceiptCheck[];
  summary: string;
  reason: string;
  cwd: string;
  durationMs: number;
  payloadHash: string;
}

export interface ReceiptVerifyResult {
  valid: boolean;
  expected: string;
  actual: string;
}

/** 回执设置：commands 为 null 表示未显式配置（自动探测 package.json 脚本）；[] 表示显式不运行任何检查。 */
export interface ReceiptSettings {
  enabled: boolean;
  commands: ReceiptCommandInput[] | null;
  timeoutMs: number;
  autoDetected: boolean;
}

// ---------------------------------------------------------------- Hooks v1（工作区生命周期钩子）

/** 工作区 Hooks 支持的生命周期事件。 */
export type HookEvent = 'pre_tool_use' | 'post_tool_use' | 'session_start' | 'session_end';
/** Hook 单次执行的审计状态；skipped 预留给「匹配但未授权/未执行」等场景。 */
export type HookAuditStatus = 'allowed' | 'blocked' | 'error' | 'timeout' | 'skipped';
/** 工作区 Hooks 的授权状态。 */
export type HookTrustState = 'disabled' | 'trusted' | 'stale' | 'invalid' | 'missing';

export interface HookDefinition {
  id: string;
  name: string;
  events: HookEvent[];
  /** 工具事件匹配器：通配符（* / ?）或正则；会话事件恒为 null。 */
  matcher: string | null;
  command: string;
  timeoutMs: number;
  description: string;
}

export interface HookDiagnostic {
  /** 诊断位置，例如 "hooks[0].command" 或 "hooks[2]"；顶层问题为 "hooks" / "version"。 */
  path: string;
  message: string;
  hookId?: string | null;
  severity: 'error' | 'warning';
}

export interface HooksManifestView {
  exists: boolean;
  valid: boolean;
  /** 原始清单文件内容的 sha256；文件不存在时为 null。 */
  hash: string | null;
  path: string;
  relativePath: string;
  sizeBytes: number;
  mtimeMs: number | null;
  /** 通过校验的 Hook 定义（清单非法时为空——非法清单不会执行任何 Hook）。 */
  hooks: HookDefinition[];
  diagnostics: HookDiagnostic[];
  parseError: string | null;
}

export interface HookTrustInfo {
  /** 用户是否显式启用了该工作区的 Hooks（持久化意图）。 */
  enabled: boolean;
  /** 启用时记录的清单指纹。 */
  manifestHash: string | null;
  enabledAt: number | null;
  updatedAt: number | null;
  /** 当前实际生效：已启用 + 清单合法 + 指纹与启用时一致。 */
  effective: boolean;
}

export interface HookAuditRecord {
  id: string;
  workspaceId: string | null;
  hookId: string;
  hookName: string;
  event: HookEvent;
  sessionId: string | null;
  taskId: string | null;
  runId: string | null;
  toolName: string | null;
  command: string;
  status: HookAuditStatus;
  exitCode: number | null;
  durationMs: number;
  outputExcerpt: string;
  reason: string;
  createdAt: number;
}

export interface HookAuditSummary {
  total: number;
  allowed: number;
  blocked: number;
  error: number;
  timeout: number;
  skipped: number;
}

export interface HooksView {
  workspaceId: string;
  workspacePath: string;
  manifest: HooksManifestView;
  trust: HookTrustInfo;
  state: HookTrustState;
  /** 当前是否允许执行 Hook。 */
  effective: boolean;
  /** 可读状态说明：为什么未生效 / 是否需要重新确认。 */
  stateMessage: string;
  auditSummary: HookAuditSummary;
  recentAudit: HookAuditRecord[];
}

// ---------------------------------------------------------------- Trace 与可靠性（v1）

export type TraceOutcome = 'delivered' | 'active' | 'paused' | 'failed' | 'idle' | 'unknown';

/** 失败归因：由持久事实（任务运行、事件、等待、审批、回执）推导，不改写原始状态。 */
export type TraceFailureKind =
  | 'budget_exceeded'
  | 'loop_detected'
  | 'rate_limited'
  | 'quota_exhausted'
  | 'approval_denied'
  | 'hook_blocked'
  | 'receipt_failed'
  | 'tests_failed'
  | 'review_failed'
  | 'model_error'
  | 'tool_error'
  | 'interrupted'
  | 'unknown';

export type TraceSpanKind =
  | 'run'
  | 'model'
  | 'tool'
  | 'command'
  | 'test'
  | 'wait'
  | 'approval'
  | 'hook'
  | 'plan'
  | 'step'
  | 'review'
  | 'milestone'
  | 'failure'
  | 'pause'
  | 'event';

export type TraceSpanStatus = 'ok' | 'failed' | 'waiting' | 'stopped' | 'info';

export interface TraceSpan {
  id: string;
  kind: TraceSpanKind;
  /** 机器可读名称：工具名、事件类型、rate_limit 等。 */
  name: string;
  title: string;
  status: TraceSpanStatus;
  startedAt: number;
  endedAt: number | null;
  durationMs: number | null;
  runId: string | null;
  detail?: string;
}

export interface TraceFailure {
  kind: TraceFailureKind;
  label: string;
  message: string;
  at: number;
  runId: string | null;
  source: 'run' | 'event' | 'plan' | 'receipt';
}

export interface TraceStats {
  runs: number;
  runsCompleted: number;
  runsFailed: number;
  runsStopped: number;
  modelCalls: number;
  promptTokens: number;
  completionTokens: number;
  cachedTokens: number;
  /** cachedTokens / promptTokens；没有提示词用量时为 null。 */
  cacheHitRate: number | null;
  costUsd: number;
  toolCalls: number;
  toolFailures: number;
  rateLimitWaits: number;
  rateLimitWaitMs: number;
  rateLimitRecovered: number;
  approvals: number;
  approvalsPending: number;
  approvalsDenied: number;
  receipts: number;
  receiptFailed: number;
  spansTotal: number;
  spansTruncated: boolean;
}

export interface TracePlanSummary {
  status: string;
  summary: string;
  pauseKind: string | null;
  pauseReason: string | null;
  error: string | null;
  runCount: number;
}

export interface TraceReceiptSummary {
  id: string;
  status: DeliveryReceiptStatus;
  createdAt: number;
}

export interface TaskTrace {
  taskId: string;
  title: string;
  sessionId: string | null;
  agentName: string;
  cwd: string;
  boardId: string;
  taskStatus: string;
  generatedAt: number;
  outcome: TraceOutcome;
  failureKind: TraceFailureKind | null;
  failureSummary: string | null;
  startedAt: number | null;
  endedAt: number | null;
  durationMs: number | null;
  plan: TracePlanSummary | null;
  receipt: TraceReceiptSummary | null;
  stats: TraceStats;
  /** 历史失败信号（时间倒序，最多 50 条）；任务已恢复时 failureKind 仍可能为 null。 */
  failures: TraceFailure[];
  /** 时间线（按 startedAt 升序，最多 MAX_TRACE_SPANS 条；超出时保留最近的一段）。 */
  spans: TraceSpan[];
}

export interface ReliabilityTaskRow {
  taskId: string;
  title: string;
  taskStatus: string;
  outcome: TraceOutcome;
  failureKind: TraceFailureKind | null;
  runs: number;
  runsFailed: number;
  modelCalls: number;
  totalTokens: number;
  cachedTokens: number;
  cacheHitRate: number | null;
  costUsd: number;
  rateLimitWaits: number;
  rateLimitWaitMs: number;
  pendingApprovals: number;
  receiptStatus: DeliveryReceiptStatus | null;
  updatedAt: number;
}

export interface TraceFailureBucket {
  kind: TraceFailureKind;
  label: string;
  count: number;
}

export interface ReliabilityTotals {
  tasks: number;
  delivered: number;
  failedTasks: number;
  pausedTasks: number;
  activeTasks: number;
  otherTasks: number;
  runs: number;
  runsCompleted: number;
  runsFailed: number;
  runsStopped: number;
  modelCalls: number;
  promptTokens: number;
  completionTokens: number;
  cachedTokens: number;
  cacheHitRate: number | null;
  costUsd: number;
  toolCalls: number;
  toolFailures: number;
  rateLimitWaits: number;
  rateLimitWaitMs: number;
  rateLimitRecovered: number;
  approvalsPending: number;
  approvalsDenied: number;
  receiptsVerified: number;
  receiptsFailed: number;
  receiptsInconclusive: number;
}

export interface ReliabilityOverview {
  generatedAt: number;
  limit: number;
  totalTasks: number;
  totals: ReliabilityTotals;
  failureBuckets: TraceFailureBucket[];
  tasks: ReliabilityTaskRow[];
}

// ---------------------------------------------------------------- OTLP 可观测性导出（v1）

/** Collector 地址来源：traces = OTEL_EXPORTER_OTLP_TRACES_ENDPOINT（完整地址）；base = OTEL_EXPORTER_OTLP_ENDPOINT（自动追加 /v1/traces）。 */
export type OtelEndpointSource = 'traces' | 'base';

/** OTLP 导出配置快照：只暴露主机名与非敏感开关，绝不返回请求头、令牌或完整 URL。 */
export interface OtelExporterStatus {
  configured: boolean;
  endpointHost: string | null;
  endpointSource: OtelEndpointSource | null;
  serviceName: string;
  timeoutMs: number;
  headersConfigured: boolean;
  /** 环境变量非法时的可读原因；不含原始 URL 或请求头。 */
  error: string | null;
}

/** 推送到 Collector 的结果：HTTP 2xx 且未被部分拒绝时 ok=true。 */
export interface OtlpPushResult {
  ok: boolean;
  partial: boolean;
  httpStatus: number;
  endpointHost: string;
  traceId: string;
  spanCount: number;
  rejectedSpans: number;
  collectorMessage: string | null;
  pushedAt: number;
}

/** OTLP/HTTP JSON（ExportTraceServiceRequest）：由 TaskTrace 确定性映射，不包含标题、详情、命令等自由文本。 */
export interface OtlpTraceDocument {
  resourceSpans: Array<{
    resource: { attributes: Array<{ key: string; value: Record<string, unknown> }> };
    scopeSpans: Array<{
      scope: { name: string; version: string };
      spans: Array<Record<string, unknown>>;
    }>;
  }>;
}

// ---------------------------------------------------------------- 回归评测与升级回归门（v1）

/** 用例来源：trace = 从失败任务/命令沉淀；manual = 用户手写。 */
export type EvalCaseSource = 'trace' | 'manual';

/** 每次运行的意图：manual = 普通运行；gate = 升级回归门。 */
export type EvalRunTrigger = 'manual' | 'gate';

/** running = 正在执行；completed = 全部用例都已得出结论；failed = 运行器内部异常中止。 */
export type EvalRunStatus = 'running' | 'completed' | 'failed';

/** 单条用例的结果：passed = 退出码 0；failed = 非零退出；error = 无法执行/超时；skipped = 未执行。 */
export type EvalItemStatus = 'passed' | 'failed' | 'error' | 'skipped';

/**
 * 与基线对比：unknown = 尚无基线；new = 基线中没有这个用例；
 * same = 与基线同属通过或同属未通过；regression = 基线通过而本次未通过；
 * fixed = 基线未通过而本次通过。
 */
export type EvalItemDelta = 'unknown' | 'new' | 'same' | 'regression' | 'fixed';

/**
 * 回归门结论：blocked = 至少一个用例由通过变为未通过；
 * pass = 有基线且无回归；inconclusive = 尚无基线或运行未完成（不能宣称通过）。
 */
export type EvalGateVerdict = 'pass' | 'blocked' | 'inconclusive';

/** 基线来源：pinned = 用户显式钉住的基线运行；previous = 上一次 completed 运行；none = 尚无基线。 */
export type EvalBaselineSource = 'pinned' | 'previous' | 'none';

export interface EvalCase {
  id: string;
  workspaceId: string;
  /** 来源任务（trace 来源时非空）；任务删除后仍保留快照关联。 */
  taskId: string | null;
  title: string;
  description: string;
  /** 在工作区受控执行的 shell 命令；期望退出码 0。 */
  command: string;
  /** 相对工作区根的 cwd（规范化 POSIX 形式，必须仍在工作区内），默认 '.'。 */
  cwd: string;
  /** 单条用例超时（毫秒），钳制到 MIN_EVAL_TIMEOUT_MS..MAX_EVAL_TIMEOUT_MS（后端导出常量）。 */
  timeoutMs: number;
  source: EvalCaseSource;
  failureKind: TraceFailureKind | null;
  enabled: boolean;
  createdAt: number;
  updatedAt: number;
  /** 最近一次 completed 运行中该用例的结果；从未运行/最新运行未包含则为 null。 */
  lastStatus: EvalItemStatus | null;
  lastRunId: string | null;
  lastRunAt: number | null;
}

export interface EvalCaseCreateInput {
  workspaceId: string;
  title: string;
  description?: string;
  command: string;
  cwd?: string;
  timeoutMs?: number;
  source?: EvalCaseSource;
  taskId?: string | null;
  failureKind?: TraceFailureKind | null;
}

export interface EvalCaseUpdateInput {
  title?: string;
  description?: string;
  command?: string;
  cwd?: string;
  timeoutMs?: number;
  enabled?: boolean;
}

export interface EvalRunStartInput {
  workspaceId: string;
  trigger?: EvalRunTrigger;
}

export interface EvalBaselineSetInput {
  workspaceId: string;
  runId: string;
}

export interface EvalRunItem {
  caseId: string;
  title: string;
  command: string;
  cwd: string;
  status: EvalItemStatus;
  exitCode: number | null;
  durationMs: number | null;
  /** 执行输出（stdout+stderr+error）的有界摘录，最多 4000 字符。 */
  outputExcerpt: string;
  error: string | null;
  baselineStatus: EvalItemStatus | null;
  delta: EvalItemDelta;
  position: number;
}

export interface EvalRunSummary {
  id: string;
  workspaceId: string;
  trigger: EvalRunTrigger;
  status: EvalRunStatus;
  startedAt: number;
  endedAt: number | null;
  durationMs: number | null;
  total: number;
  passed: number;
  failed: number;
  error: number;
  skipped: number;
  /** passed / total；total 为 0 时为 null。 */
  passRate: number | null;
  baselineRunId: string | null;
  baselineSource: EvalBaselineSource;
  regressions: number;
  fixed: number;
  same: number;
  newCases: number;
  verdict: EvalGateVerdict;
  verdictReason: string;
}

export interface EvalRun extends EvalRunSummary {
  items: EvalRunItem[];
}

export interface EvalRunStartResult {
  runId: string;
  run: EvalRunSummary;
}

export interface EvalBaseline {
  workspaceId: string;
  runId: string;
  setAt: number;
}

export interface EvalCandidateCommand {
  command: string;
  kind: 'test' | 'command';
  status: 'failed' | 'done' | 'other';
  title: string;
  at: number;
}

/** 来自失败/暂停任务 Trace 的可沉淀命令（失败测试优先、去重、最多 6 条）。 */
export interface EvalCandidate {
  taskId: string;
  taskTitle: string;
  failureKind: TraceFailureKind;
  failureLabel: string;
  failureSummary: string | null;
  at: number;
  commands: EvalCandidateCommand[];
}

export interface EvalOverview {
  workspaceId: string;
  workspaceName: string;
  workspacePath: string;
  generatedAt: number;
  /** 全部用例（含停用），按更新时间倒序。 */
  cases: EvalCase[];
  /** 失败/暂停任务及可沉淀命令，最多 8 个任务。 */
  candidates: EvalCandidate[];
  /** 最近运行摘要（新→旧），默认 20，最多 50。 */
  runs: EvalRunSummary[];
  /** 最近一次运行（含 items 明细）；没有运行过时为 null。 */
  latestRun: EvalRun | null;
  /** 用户显式钉住的基线运行；null 表示未钉住。 */
  pinnedBaselineRunId: string | null;
  pinnedBaselineSetAt: number | null;
  /** 下一次运行作为基线对比的运行；解析顺序 pinned → 最近 completed → 无。 */
  effectiveBaselineRunId: string | null;
  baselineSource: EvalBaselineSource;
  totals: {
    cases: number;
    enabled: number;
    passed: number;
    failed: number;
    error: number;
    neverRun: number;
  };
}

// ---------------------------------------------------------------- 持续回归：定时评测与回归告警（v1）

/** 定时回归的触发方式：interval = 每 N 分钟；cron = 5 字段本机时区 Cron。 */
export type EvalScheduleTriggerType = 'interval' | 'cron';

/** 回归告警类型：regression = 门禁结论 blocked；run_failed = 评测运行器异常中止。 */
export type EvalAlertKind = 'regression' | 'run_failed';

/** open = 待确认；acknowledged = 已确认但问题仍在；resolved = 后续门禁通过自动恢复。 */
export type EvalAlertStatus = 'open' | 'acknowledged' | 'resolved';

/** 一条定时回归计划。nextRunAt 仅在 enabled 时非空；自动暂停后 enabled=false。 */
export interface EvalSchedule {
  id: string;
  workspaceId: string;
  /** 列表查询时附带的工作区名称；创建/更新单个计划时可能为 null。 */
  workspaceName: string | null;
  name: string;
  triggerType: EvalScheduleTriggerType;
  cronExpr: string | null;
  intervalMinutes: number | null;
  enabled: boolean;
  nextRunAt: number | null;
  lastRunAt: number | null;
  lastRunId: string | null;
  lastVerdict: EvalGateVerdict | null;
  lastError: string | null;
  /** 连续基础设施失败次数（启动失败或运行器 failed）；达到上限自动暂停。 */
  consecutiveFailures: number;
  autoPausedAt: number | null;
  /** 当前是否有一轮由本计划触发、仍在执行的评测。 */
  running: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface EvalScheduleCreateInput {
  workspaceId: string;
  name?: string;
  triggerType: EvalScheduleTriggerType;
  intervalMinutes?: number;
  cronExpr?: string;
  enabled?: boolean;
}

export interface EvalScheduleUpdateInput {
  name?: string;
  triggerType?: EvalScheduleTriggerType;
  intervalMinutes?: number;
  cronExpr?: string;
  enabled?: boolean;
}

export interface EvalScheduleList {
  schedules: EvalSchedule[];
}

/** 一条回归告警：同一计划同一类型同时只有一条活跃告警，后续失败原地更新，门禁通过后自动 resolved。 */
export interface EvalAlert {
  id: string;
  workspaceId: string;
  scheduleId: string;
  scheduleName: string;
  kind: EvalAlertKind;
  status: EvalAlertStatus;
  /** 产生/最近一次复现该告警的评测运行。 */
  runId: string;
  reason: string;
  total: number;
  passed: number;
  failed: number;
  error: number;
  skipped: number;
  regressions: number;
  passRate: number | null;
  baselineRunId: string | null;
  openedAt: number;
  updatedAt: number;
  acknowledgedAt: number | null;
  resolvedAt: number | null;
  /** 使告警自动恢复的后续运行；由通过/完成的后续运行恢复时非空，删除计划收口时为 null。 */
  resolvedRunId: string | null;
}

export interface EvalAlertList {
  alerts: EvalAlert[];
  /** 当前过滤范围内 open + acknowledged 的告警数。 */
  activeCount: number;
}

// ---------------------------------------------------------------- 可移植 CI 回归门（门禁包 v1）

/** 门禁包格式标识；CI 端只接受此版本。 */
export type EvalGateBundleFormat = 'starup.eval-gate/v1';

/** 无头门禁报告格式标识。 */
export type EvalGateReportFormat = 'starup.eval-gate-report/v1';

/** 门禁包采用的基线来源：pinned = 固定基线；previous = 最近 completed；explicit = 调用方显式指定。 */
export type EvalGateBundleBaselineSource = 'pinned' | 'previous' | 'explicit';

/** 门禁退出码：0 通过 / 1 阻断或完整性失败 / 2 无法判定 / 64 用法错误 / 70 内部错误。 */
export type EvalGateExitCode = 0 | 1 | 2 | 64 | 70;

/**
 * 门禁包中的一条用例快照（导出时点的启用用例）。
 * baselineStatus 是该用例在上一次基线运行中的结果；null 表示基线中尚无该用例（new）。
 */
export interface EvalGateBundleCase {
  caseId: string;
  title: string;
  description: string;
  command: string;
  cwd: string;
  timeoutMs: number;
  baselineStatus: EvalItemStatus | null;
}

export interface EvalGateBundleBaseline {
  runId: string;
  source: EvalGateBundleBaselineSource;
  /** 基线运行的结束时间（endedAt，缺失回退 startedAt）。 */
  capturedAt: number;
  total: number;
  passed: number;
  failed: number;
  error: number;
  skipped: number;
}

/** 参与 payloadHash 的规范化内容（不含 payloadHash 本身）。 */
export interface EvalGateBundlePayload {
  format: EvalGateBundleFormat;
  exportedAt: number;
  harnessVersion: string;
  workspaceName: string;
  baseline: EvalGateBundleBaseline;
  cases: EvalGateBundleCase[];
}

/** 可移植门禁包：基线运行快照 + 哈希防误改，可由 starup eval --bundle 在任意干净检出中复跑。 */
export interface EvalGateBundle extends EvalGateBundlePayload {
  payloadHash: string;
}

/** 可选质量下限策略；minPassRate 为 null 表示只判断相对基线是否回退。 */
export interface EvalGatePolicy {
  minPassRate: number | null;
}

/** 门禁报告中的单条用例结果，字段与网页端 EvalRunItem 相同，另带快照超时。 */
export interface EvalGateItem extends EvalRunItem {
  timeoutMs: number;
}

export interface EvalGateReport {
  format: EvalGateReportFormat;
  bundleFormat: EvalGateBundleFormat;
  bundlePayloadHash: string;
  generatedAt: number;
  startedAt: number;
  durationMs: number;
  /** 生成门禁包时的 StarUp 版本。 */
  harnessVersion: string;
  /** 本次无头执行的 CLI 版本。 */
  cliVersion: string;
  environment: {
    platform: string;
    arch: string;
    node: string;
  };
  baseline: EvalGateBundleBaseline;
  policy: EvalGatePolicy;
  /** pass = 无回归且满足策略；blocked = 有回归或未达到最低通过率；inconclusive = 无法判定。 */
  verdict: EvalGateVerdict;
  verdictReason: string;
  exitCode: EvalGateExitCode;
  /** 运行器级错误说明；单条用例失败记录在 items 中。 */
  error: string | null;
  totals: {
    total: number;
    passed: number;
    failed: number;
    error: number;
    skipped: number;
    regressions: number;
    fixed: number;
    same: number;
    newCases: number;
    passRate: number | null;
    minPassRateMet: boolean | null;
  };
  items: EvalGateItem[];
}
