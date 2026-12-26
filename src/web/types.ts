/**
 * StarUp Web 控制台 — 共享类型。
 * 字段命名与 web/src/api.ts 保持一致（蛇形仅存在于 SQLite 内部）。
 */

/** 供应商预设 id（内置预设见 providerCatalog.ts；同时允许任意自定义 id）。 */
export type WebProviderKind = string;

/** 线协议：OpenAI 兼容（最常见）、Anthropic Messages、Google Gemini、Ollama 原生。 */
export type ProviderProtocol = 'openai' | 'anthropic' | 'gemini' | 'ollama';

/** 单个模型的来源：厂商实时接口 / 内置参考快照 / 手动添加。 */
export type ModelSource = 'vendor-api' | 'preset' | 'manual';

/** 整个模型列表的来源；unknown 用于旧版本迁移上来的未标记配置。 */
export type ModelsSource = ModelSource | 'unknown';

export interface ModelRef {
  id: string;
  name?: string;
  /** 上下文窗口（tokens），用于自动压缩阈值与成本估算。 */
  contextWindow?: number;
  maxOutputTokens?: number;
  /** 参考价格：美元 / 百万 tokens。仅用于本地用量估算，可留空。 */
  inputPrice?: number;
  outputPrice?: number;
  cacheReadPrice?: number;
  /** 能力标签，例如 tools / reasoning / vision / coding。 */
  capabilities?: string[];
  source?: ModelSource;
}

export interface ProviderConfig {
  id: string;
  name: string;
  provider: WebProviderKind;
  protocol: ProviderProtocol;
  baseUrl: string;
  apiKeyMasked: string;
  hasApiKey: boolean;
  /** 无 Key 也可保存/调用的本地或自托管端点。 */
  requiresApiKey: boolean;
  models: ModelRef[];
  defaultModel: string;
  temperature: number;
  maxTokens: number;
  /** 当前模型列表的来源；旧数据可能为 unknown，前端会自动尝试从厂商接口同步。 */
  modelsSource?: ModelsSource;
  /** 最近一次成功从厂商接口同步模型列表的时间（毫秒时间戳）。 */
  modelsFetchedAt?: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface ProviderRecord extends Omit<ProviderConfig, 'apiKeyMasked' | 'hasApiKey'> {
  apiKey: string;
}

/** 模型供应商预设（/api/provider-catalog）。 */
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
  /** 当前已发送上下文（含摘要与最近消息）的估算 token 数。 */
  estimatedTokens: number;
  /** 全部原始消息的估算 token 数（未压缩口径）。 */
  rawTokens: number;
  usagePercent: number;
  summary: string;
  summaryTokens: number;
  summaryUpdatedAt: number | null;
  /** 已被摘要覆盖到的最后一条原始消息 id；其后的消息原样参与上下文。 */
  cutoffMessageId: string | null;
  coveredMessages: number;
  totalMessages: number;
  compactions: number;
  tokensSaved: number;
  history: CompactionRecord[];
  updatedAt: number | null;
}

/** 长期记忆条目（Web 端 SQLite 持久化）。 */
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

/** 每次模型调用的用量账本。 */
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
  /** 是否为系统默认工作区（由 settings.default_workspace_id 指定或自动创建）。 */
  isDefault: boolean;
}

export interface WorktreeRecord {
  id: string;
  sessionId: string | null;
  repoRoot: string;
  repoName: string;
  path: string;
  branch: string;
  baseBranch: string;
  createdAt: number;
  removedAt: number | null;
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
  dirty?: boolean | null;
  merged?: boolean | null;
  sizeBytes?: number | null;
  error?: string;
}

/** 任务阶段 ID。内置阶段使用下列固定 ID；自定义看板可使用任意合法阶段 ID。 */
export type TaskStatus = string;

export type SessionKind = 'chat' | 'task' | 'step';

/** 阶段语义固定：讨论 → 规划 → 执行 → 验收/测试 → 完成/取消。显示名、颜色、顺序与负责角色可自定义。 */
export type StageKind = 'discussion' | 'planning' | 'execution' | 'review' | 'testing' | 'done' | 'cancelled';

export interface BoardStage {
  id: string;
  name: string;
  color: string;
  kind: StageKind;
  description: string;
  /** review / testing 阶段的主责 Agent；其他阶段可为 null（规划用总控，执行按计划步骤分配）。 */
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
  /** 新建任务时是否自动启动流程。 */
  autoFlow: boolean;
  /** 计划生成后：always = 等待用户确认（可编辑）；auto = 自动批准并执行。旧看板默认 auto。 */
  planApproval: 'always' | 'auto';
  maxSteps: number;
  maxAttempts: number;
  maxRuns: number;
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

export interface SessionRow {
  id: string;
  kind: SessionKind;
  title: string;
  description: string;
  workspaceId: string;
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
  worktreeId: string | null;
  modelConfigId: string | null;
  modelId: string | null;
  taskStatus: TaskStatus | null;
  taskOrder: number | null;
  statusChangedAt: number | null;
  boardId: string | null;
  autoFlow: boolean;
  parentTaskId: string | null;
  planStepId: string | null;
  /** 任务级预算上限；0 表示不限制（仅任务类型使用）。 */
  budgetMaxCostUsd: number;
  budgetMaxTokens: number;
  budgetMaxWallMinutes: number;
  /** 软归档时间；非 null 时默认不在侧栏展示，可在看板/已归档列表中恢复。 */
  archivedAt: number | null;
  createdAt: number;
  updatedAt: number;
  lastMessageAt: number;
}

export interface ResolvedModel {
  configId: string;
  configName: string;
  model: string;
  source: 'session' | 'agent' | 'global';
}

export interface TaskStageInfo {
  status: TaskStatus;
  order: number;
  statusChangedAt: number;
  name: string;
  color: string;
  kind: StageKind | 'custom';
  /** 面向用户的当前可见阶段（由 taskPhase 推导）。 */
  phase: TaskPhase;
  phaseLabel: string;
  waitingOnYou: boolean;
  /** 需要用户注意的提示（等待确认 / 需要处理 / 已停止等）；正常进行中为 null。 */
  attention: { kind: 'plan' | 'approval' | 'acceptance' | 'failure' | 'paused' | 'gate'; title: string; detail: string } | null;
}

export interface SessionView extends Omit<SessionRow, 'taskStatus' | 'taskOrder' | 'statusChangedAt'> {
  workspaceName: string;
  agentName: string;
  agentIcon: string;
  agentColor: string;
  worktree: WorktreeInfo | null;
  modelOverride: { configId: string; model: string } | null;
  model: ResolvedModel | null;
  task: TaskStageInfo | null;
  workflow: WorkflowSummary | null;
  running: boolean;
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
  /** 系统内置角色（可编辑/停用/重置，不可删除）。 */
  builtin: boolean;
  roleKey: string | null;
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
  /** 去掉 YAML frontmatter 的 Markdown 正文，编辑弹窗直接使用。 */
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
  inputSchema?: unknown;
}

export interface McpLog {
  ts: number;
  level: 'info' | 'warn' | 'error';
  message: string;
}

export type McpTransport = 'stdio' | 'http' | 'sse';

export interface McpServerRow {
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
}

export type McpRuntimeStatus = 'stopped' | 'starting' | 'running' | 'error';

export interface McpRuntime {
  status: McpRuntimeStatus;
  error: string | null;
  tools: ToolInfo[];
  startedAt: number | null;
  pid: number | null;
}

export interface McpServer extends McpServerRow {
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
  /** 已持久化的用户上传附件（仅元数据；原始文件通过 /api/chat/attachments/:id 读取）。 */
  attachments?: UiAttachment[];
}

export interface UiAttachment {
  id: string;
  kind: 'image';
  mime: string;
  name: string;
  size: number;
  createdAt: number;
}

/** 已落盘附件的完整记录（内部使用，不直接返回给前端）。 */
export interface StoredAttachment extends UiAttachment {
  sessionId: string;
  messageId: string | null;
  fileName: string;
}

export type SpeechProvider = 'browser' | 'openai-compatible';

export interface SpeechConfigView {
  provider: SpeechProvider;
  baseUrl: string;
  model: string;
  language: string;
  hasApiKey: boolean;
  apiKeyMasked: string;
  configured: boolean;
  serverMaxBytes: number;
  serverTimeoutMs: number;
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

/** failed 用于运行守卫熔断（重复调用循环）等明确的失败终态；error 用于异常/预算中止等可恢复错误。 */
export type RunEndStatus = 'completed' | 'stopped' | 'error' | 'failed';

export type SessionEvent =
  | { seq: number; type: 'run_start'; runId: string; startedAt: number; messageId: string }
  | { seq: number; type: 'iteration'; iteration: number }
  | { seq: number; type: 'reasoning_delta'; delta: string }
  | { seq: number; type: 'text_delta'; delta: string }
  | {
      seq: number;
      type: 'tool_call_start';
      iteration: number;
      toolCall: { id: string; name: string; arguments: string };
    }
  | {
      seq: number;
      type: 'tool_call_end';
      iteration: number;
      id: string;
      name: string;
      success: boolean;
      result?: string;
      error?: string;
      durationMs: number;
    }
  | { seq: number; type: 'assistant_message'; message: UiMessage }
  | { seq: number; type: 'run_end'; runId: string; status: RunEndStatus; error?: string }
  | {
      seq: number;
      type: 'rate_limit_wait';
      runId: string;
      startedAt: number;
      resumeAt: number;
      waitMs: number;
      attempt: number;
      reason: 'rate_limit' | 'concurrency';
    }
  | { seq: number; type: 'rate_limit_resumed'; runId: string; attempt: number; waitedMs: number }
  | { seq: number; type: 'resync' };

/** 当前正在因供应商限流而自动等待的状态（供聊天 / 任务界面展示与断线恢复）。 */
export interface RateLimitWaitInfo {
  providerKey: string;
  startedAt: number;
  resumeAt: number;
  waitMs: number;
  attempt: number;
}

export interface TaskHistoryEntry {
  id: number;
  fromStatus: TaskStatus | null;
  toStatus: TaskStatus;
  changedAt: number;
}

// ------------------------------------------------------------------ 任务编排（Task → Plan → Step → Artifact）

export type PlanStatus = 'planning' | 'executing' | 'review' | 'paused' | 'failed' | 'completed' | 'cancelled';

export type PauseKind =
  | 'manual'
  | 'gate'
  | 'plan_review'
  | 'review_failed'
  | 'review_error'
  | 'budget'
  | 'step_failed'
  | 'plan_failed'
  | 'rate_limited'
  | 'runtime_error';

export type StepStatus = 'pending' | 'running' | 'completed' | 'failed' | 'blocked' | 'skipped' | 'cancelled';

export interface TaskPlan {
  taskId: string;
  summary: string;
  status: PlanStatus;
  pauseReason: string | null;
  pauseKind: PauseKind | null;
  error: string | null;
  runCount: number;
  /** 计划版本号：每次编辑/批准快照递增。 */
  version: number;
  /** 计划被用户批准（或自动批准）的时间；未批准为 null。 */
  approvedAt: number | null;
  /** 用户验收通过（已交付）的时间；未交付为 null。 */
  acceptedAt: number | null;
  /** 验收后被用户打回重做的次数。 */
  reworkCount: number;
  createdAt: number;
  updatedAt: number;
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

export type WorkflowRunKind = 'plan' | 'step' | 'review';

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

export type ArtifactType = 'plan' | 'step' | 'review' | 'note' | 'doc' | 'test' | 'code';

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
  phase: TaskPhase;
  phaseLabel: string;
  waitingOnYou: boolean;
  activeStepSeq: number | null;
  version: number;
  approvedAt: number | null;
  acceptedAt: number | null;
}

// ------------------------------------------------------------------ 面向用户的任务状态与协作（2.1）

/** 用户可见阶段：需求澄清 → 计划待确认 → 开发中 → 验证中 → 待你验收 → 已交付；已取消单独一支。 */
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

export interface PhaseInfo {
  phase: TaskPhase;
  phaseLabel: string;
  statusText: string;
  hint: string;
  waitingOnYou: boolean;
  attention: TaskStageInfo['attention'];
}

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
  | 'stage_changed'
  | 'paused'
  | 'resumed'
  | 'failure'
  | 'accepted'
  | 'rework_requested'
  | 'delivered'
  | 'cancelled'
  | 'checkpoint_created'
  | 'checkpoint_restored'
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

/** 任务工作区检查点：用仓库对象库保存一份可回滚的文件快照，不切换任务分支。 */
export type CheckpointKind = 'before_step' | 'after_step' | 'manual' | 'pre_rollback' | 'budget';

export interface TaskCheckpoint {
  id: string;
  taskId: string;
  stepId: string | null;
  kind: CheckpointKind;
  label: string;
  reason: string;
  /** 快照提交（位于 refs/starup/checkpoints/* 命名空间，不进入任务分支历史）。 */
  commit: string;
  ref: string;
  branch: string | null;
  files: string[];
  fileCount: number;
  insertions: number;
  deletions: number;
  /** 快照完成到第几个计划步骤；回滚时序号更大的步骤会回到待执行。 */
  completedThrough: number;
  createdAt: number;
}

export type PolicyEffect = 'auto' | 'ask' | 'deny';
export type PolicyCategory = 'read' | 'write' | 'exec' | 'network' | 'publish' | 'secrets' | 'delete';

export interface AutonomyPolicy {
  read: PolicyEffect;
  write: PolicyEffect;
  exec: PolicyEffect;
  network: PolicyEffect;
  publish: PolicyEffect;
  secrets: PolicyEffect;
  delete: PolicyEffect;
}

/** 夜航/无人值守守卫：基础策略为 ask 且未获会话授权时，自动拒绝还是自动放行。 */
export type NightGuardAction = 'deny' | 'allow';

export interface NightGuardPolicy {
  onAsk: NightGuardAction;
}

/** 单个夜航任务的 ask 兜底：inherit 跟随全局守卫，其余覆盖全局。 */
export type NightJobAskFallback = 'inherit' | 'deny' | 'allow';

export type ApprovalDecision = 'approve_once' | 'approve_session' | 'approve_task' | 'approve_workspace' | 'deny';
export type { ApprovalGrant, ApprovalGrantScope } from './approvalGrants';
export type ApprovalStatus = 'pending' | 'approved' | 'denied' | 'cancelled' | 'expired';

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
  /** 展示用：会话标题。 */
  sessionTitle?: string;
  taskTitle?: string;
}

/** Agent 结构化提问：运行挂起在 ask_user 工具内，用户回答后原地继续。 */
export type AgentQuestionStatus = 'pending' | 'answered' | 'cancelled';

export interface AgentQuestion {
  id: string;
  /** 任务或步骤子会话统一归到根任务 id；普通对话为 null。 */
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
  /** 列表展示用。 */
  sessionTitle?: string;
  taskTitle?: string;
}

/** Diff 行内批注的侧别：新增行 / 删除行 / 上下文行。 */
export type ReviewCommentSide = 'new' | 'old' | 'context';
export type ReviewCommentStatus = 'open' | 'sent';

export interface TaskReviewComment {
  id: string;
  taskId: string;
  filePath: string;
  lineNo: number;
  side: ReviewCommentSide;
  /** 批注时该行文本快照（已截断），Agent 用来定位。 */
  lineText: string;
  body: string;
  status: ReviewCommentStatus;
  createdAt: number;
  sentAt: number | null;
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

export interface WorkflowView extends WorkflowSummary {
  taskId: string;
  boardId: string | null;
  boardName: string;
  autoFlow: boolean;
  running: boolean;
  stages: BoardStage[];
  currentStage: BoardStage | null;
  stageIndex: number;
  plan: TaskPlan | null;
  steps: PlanStep[];
  runs: TaskRun[];
  artifacts: TaskArtifact[];
  checkpoints: TaskCheckpoint[];
  agents: Agent[];
  /** 每个步骤（含其只读子代理）累计的模型用量与费用。 */
  stepUsage: Record<string, StepUsageView>;
  /** 任务级成本 / Token / 执行时长护栏的实时用量。 */
  budget: TaskBudgetView;
  /** 当前步骤会话正处于限流等待时，供任务页展示自动重试倒计时。 */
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
  /** 因供应商限流自动等待的总时长（毫秒）；已从执行时长中扣除，不计入时长预算。 */
  rateLimitWaitMs: number;
  calls: number;
  pricedCalls: number;
  unpricedCalls: number;
  costRatio: number | null;
  tokenRatio: number | null;
  timeRatio: number | null;
}

export interface ManagedWorktree extends WorktreeInfo {
  id: string;
  sessionId: string | null;
  sessionTitle: string | null;
  sessionExists: boolean;
  createdAt: number;
  status: 'active' | 'removed' | 'missing';
  error?: string;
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

/** 夜航队列中的一项任务：到点自动开工、自动确认计划，按顺序逐个执行。 */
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
  /** 本机验收单接口地址；分享快照会内嵌为 data URI，不暴露本机。 */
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
    stepId?: string | null;
  }>;
  reviews: Array<{
    title: string;
    passed: boolean;
    summary: string;
    createdAt: number;
  }>;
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
  browserEvidence: AcceptanceBrowserEvidence[];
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
  /** 可直接转成自迭代任务的提示词。 */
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
  loop: Array<{
    key: string;
    title: string;
    detail: string;
    ready: boolean;
  }>;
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

// ------------------------------------------------------------------ 5.0 定时任务 / 自动化

export type ScheduleTriggerType = 'once' | 'interval' | 'cron';
export type ScheduleTarget = 'task' | 'chat';
export type ScheduleRunStatus = 'started' | 'failed' | 'skipped';
export type ScheduleRunTrigger = 'schedule' | 'manual';

/** 定时任务：按一次 / 固定间隔 / Cron 触发，创建一个看板任务或发起一段新对话。 */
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
  /** 连续失败达到阈值后被系统自动暂停；恢复后清零。 */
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

/** 一次定时触发或手动立即运行的审计记录；status=started 表示目标已被创建并启动。 */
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

export interface ScheduleMeta {
  timezone: string;
  autoPauseAfter: number;
}

export class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
  }
}

export class ConflictError extends HttpError {
  constructor(message: string) {
    super(409, message);
    this.name = 'ConflictError';
  }
}

export class BadRequestError extends HttpError {
  constructor(message: string) {
    super(400, message);
    this.name = 'BadRequestError';
  }
}

export class NotFoundError extends HttpError {
  constructor(message: string) {
    super(404, message);
    this.name = 'NotFoundError';
  }
}

// ============================================================ AI 自我迭代（Evolution）
// 习惯 / 调优提案 / 版本快照 / 成长事件。持久化行用 snake_case，对外视图用 camelCase。

export type EvolutionPreferenceCategory = 'communication' | 'code_style' | 'workflow' | 'verification' | 'safety' | 'general';
export type EvolutionPreferenceSource = 'user' | 'learned' | 'proposal';
export type EvolutionPreferenceStatus = 'active' | 'candidate' | 'archived';

export interface EvolutionPreferenceEvidenceSample {
  id: string;
  title: string;
  at: number | null;
  quote: string;
  kind: string;
}

export interface EvolutionPreferenceEvidence {
  /** 命中该模式的真实次数（驳回 / 评审未通过 / 补充指令等）。 */
  count: number;
  summary: string;
  windowTasks?: number;
  /** 命中涉及的去重任务数。 */
  distinctTasks?: number;
  patternKey?: string;
  sampleTasks?: EvolutionPreferenceEvidenceSample[];
}

export interface EvolutionPreferenceRow {
  id: string;
  title: string;
  instruction: string;
  category: string;
  source: string;
  status: string;
  evidence: string;
  pattern_key: string | null;
  created_at: number;
  updated_at: number;
  accepted_at: number | null;
  applied_count: number;
  last_applied_at: number | null;
}

export interface EvolutionPreference {
  id: string;
  title: string;
  instruction: string;
  category: EvolutionPreferenceCategory;
  source: EvolutionPreferenceSource;
  status: EvolutionPreferenceStatus;
  evidence: EvolutionPreferenceEvidence;
  patternKey: string | null;
  createdAt: number;
  updatedAt: number;
  acceptedAt: number | null;
  /** 动态计算：生效版本快照中包含该习惯的版本数。 */
  appliedCount: number;
  lastAppliedAt: number | null;
}

export interface EvolutionSettingChange {
  key: string;
  value: string;
}

/** 提案 / 版本对 harness 的唯一可控补丁形态。 */
export interface EvolutionPatch {
  promptAdditions?: string[];
  preferenceIds?: string[];
  settings?: EvolutionSettingChange[];
}

export type EvolutionProposalKind = 'profile_prompt' | 'workflow' | 'verification' | 'autonomy' | 'model_route' | 'context';
export type EvolutionProposalStatus = 'draft' | 'trial' | 'active' | 'rejected' | 'rolled_back' | 'superseded';
export type EvolutionProposalMode = 'trial' | 'active';

export interface EvolutionProposalRow {
  id: string;
  kind: string;
  title: string;
  rationale: string;
  evidence: string;
  patch: string;
  status: string;
  mode: string | null;
  before_metrics: string | null;
  dedupe_key: string;
  created_at: number;
  applied_at: number | null;
  rolled_back_at: number | null;
  version_id: string | null;
}

export interface EvolutionMetricDelta {
  passRate: number | null;
  avgReworks: number | null;
  failureRate: number | null;
  avgCostPerDelivered: number | null;
  avgTokensPerDelivered: number | null;
  avgDurationMin: number | null;
}

export interface EvolutionMetrics {
  /** 终态任务样本数（已验收 + 失败）。 */
  sampleCount: number;
  deliveredCount: number;
  failedCount: number;
  /** 一次通过率：已验收任务中未经返工的比例（0..1）。 */
  passRate: number | null;
  /** 返工率：已验收任务中至少返工过一次的比例。 */
  reworkRate: number | null;
  /** 已验收任务的平均返工次数。 */
  avgReworks: number | null;
  /** 失败率：失败 / 终态任务。 */
  failureRate: number | null;
  avgCostPerDelivered: number | null;
  avgTokensPerDelivered: number | null;
  avgDurationMin: number | null;
  avgCompactionsPerDelivered: number | null;
}

export interface EvolutionEvaluation {
  status: 'inconclusive' | 'improving' | 'regressing' | 'neutral';
  recommendation: 'keep' | 'rollback' | 'observe';
  sampleSize: number;
  baselineSampleSize: number;
  minSamples: number;
  windowFrom: number | null;
  windowTo: number;
  trial: EvolutionMetrics;
  baseline: EvolutionMetrics | null;
  /** trial - baseline；无法计算时为 null。 */
  deltas: EvolutionMetricDelta;
  regressions: string[];
  improvements: string[];
  reasons: string[];
}

export interface EvolutionSnapshot {
  promptAdditions: string[];
  /** 白名单设置键的显式值（只记录被设过的键）。 */
  settings: Record<string, string>;
  /** 快照生效时的 active 偏好 id。 */
  preferenceIds: string[];
  /** 快照生效时全部已知偏好的状态，回滚时按此恢复。 */
  preferenceStates: Record<string, EvolutionPreferenceStatus>;
}

export interface EvolutionTrialBaseline {
  capturedAt: number;
  /** 基线样本任务 id（应用前最近的终态任务）。 */
  sampleIds: string[];
  metrics: EvolutionMetrics;
  /** 被本版本 patch 激活的偏好在此之前的状态，用于回滚。 */
  patchPreferencePreviousStates: Record<string, EvolutionPreferenceStatus>;
}

export interface EvolutionVersionRow {
  id: string;
  version: number;
  created_at: number;
  note: string;
  proposal_id: string | null;
  parent_version_id: string | null;
  kind: string;
  snapshot: string;
  prev_snapshot: string | null;
  status: string;
  trial: number;
  baseline: string | null;
  rolled_back_at: number | null;
}

export interface EvolutionVersion {
  id: string;
  version: number;
  createdAt: number;
  note: string;
  proposalId: string | null;
  parentVersionId: string | null;
  kind: 'apply' | 'rollback';
  snapshot: EvolutionSnapshot;
  prevSnapshot: EvolutionSnapshot | null;
  status: 'active' | 'trial' | 'superseded' | 'rolled_back';
  trial: boolean;
  baseline: EvolutionTrialBaseline | null;
  rolledBackAt: number | null;
  evaluation: EvolutionEvaluation | null;
}

export interface EvolutionProposalEvidence {
  signals: Array<{ label: string; value: string | number; detail?: string }>;
  sampleTasks: EvolutionPreferenceEvidenceSample[];
  metrics?: EvolutionMetrics;
  patternKey?: string;
  preferenceId?: string;
}

export interface EvolutionProposal {
  id: string;
  kind: EvolutionProposalKind;
  title: string;
  rationale: string;
  evidence: EvolutionProposalEvidence;
  patch: EvolutionPatch;
  /** 面向用户的改动预览（每条一句话）。 */
  patchSummary: string[];
  status: EvolutionProposalStatus;
  mode: EvolutionProposalMode | null;
  dedupeKey: string;
  createdAt: number;
  appliedAt: number | null;
  rolledBackAt: number | null;
  versionId: string | null;
  versionNumber: number | null;
  beforeMetrics: EvolutionMetrics | null;
  afterMetrics: EvolutionMetrics | null;
  evaluation: EvolutionEvaluation | null;
  recommendation: 'keep' | 'rollback' | 'observe' | null;
}

export interface EvolutionEventRow {
  id: string;
  type: string;
  summary: string;
  detail: string;
  created_at: number;
}

/** 限流等待账本行：用于预算扣除、界面恢复与服务重启后的自动续跑。 */
export interface RateLimitWaitRow {
  id: number;
  session_id: string;
  run_id: string;
  task_id: string | null;
  provider_key: string;
  session_kind: string;
  attempt: number;
  reason: string;
  started_at: number;
  resume_at: number;
  ended_at: number | null;
  outcome: string | null;
}

export interface EvolutionEvent {
  id: string;
  type: string;
  summary: string;
  detail: any;
  createdAt: number;
}

export interface EvolutionTrendPoint {
  date: string;
  sampleCount: number;
  deliveredCount: number;
  failedCount: number;
  passRate: number | null;
  reworkRate: number | null;
  avgReworks: number | null;
  failureRate: number | null;
  avgCostPerDelivered: number | null;
  avgTokensPerDelivered: number | null;
}

export interface EvolutionInsight {
  id: string;
  level: 'good' | 'info' | 'warn';
  title: string;
  detail: string;
}

export interface EvolutionWhitelistSettingInfo {
  key: string;
  label: string;
  description: string;
  kind: 'boolean' | 'integer' | 'enum';
  values?: string[];
  valueLabels?: Record<string, string>;
  min?: number;
  max?: number;
  defaultValue: string;
}

export interface EvolutionOverview {
  generatedAt: number;
  version: { active: EvolutionVersion | null; history: EvolutionVersion[] };
  preferences: EvolutionPreference[];
  proposals: EvolutionProposal[];
  metrics: {
    overall: EvolutionMetrics;
    baseline: EvolutionMetrics | null;
    trial: EvolutionMetrics | null;
    trend: EvolutionTrendPoint[];
  };
  insights: EvolutionInsight[];
  learning: { autoLearn: boolean; lastLearnedAt: number | null };
  events: EvolutionEvent[];
  whitelist: {
    settings: EvolutionWhitelistSettingInfo[];
    promptAdditionsMaxChars: number;
    profilePromptMaxChars: number;
    minTrialSamples: number;
    regressionThresholds: { passRateDrop: number; failureRateRise: number; avgReworksRise: number; costRisePct: number };
    improvementThresholds: { passRateRise: number; failureRateDrop: number; avgReworksDrop: number; costDropPct: number };
  };
  /** 当前生效的白名单设置键值（含默认值）。 */
  settings: Record<string, string>;
  samples: { windowTasks: number; windowDays: number; inProgress: number; terminal: number };
}

// ------------------------------------------------------------------ 交付回执（Delivery Receipt）
/** verified：所有检查通过；failed：至少一项检查失败；inconclusive：无法判定（没有可运行检查 / 未能在干净环境验证 / 检查无法执行）。 */
export type DeliveryReceiptStatus = 'verified' | 'failed' | 'inconclusive';

export type ReceiptCheckStatus = 'passed' | 'failed' | 'error';

export interface ReceiptCheck {
  /** 实际执行的命令行。 */
  command: string;
  label: string;
  exitCode: number | null;
  durationMs: number;
  timedOut: boolean;
  /** 输出末尾（上限 6000 字符）。 */
  output: string;
  /** 对保存的 output 计算的 sha256，用于完整性校验。 */
  outputSha256: string;
  status: ReceiptCheckStatus;
}

/** 机器可核验、可复现的交付证据。 */
export interface DeliveryReceipt {
  id: string;
  taskId: string | null;
  sessionId: string | null;
  workspaceId: string | null;
  createdAt: number;
  status: DeliveryReceiptStatus;
  /** 验证时所在工作树是否与 HEAD 一致（干净 Git 检出）。 */
  clean: boolean;
  /** 受检的提交（HEAD）；非 Git 仓库或无提交时为 null。 */
  commit: string | null;
  branch: string | null;
  /** 生成回执时工作树是否存在未提交/未跟踪改动。 */
  dirty: boolean;
  dirtyFiles: string[];
  changedFiles: string[];
  diffStat: string;
  /** 检查实际运行的位置：干净的临时 worktree（HEAD）或真实工作目录。 */
  mode: 'worktree' | 'cwd';
  noRepo: boolean;
  checks: ReceiptCheck[];
  summary: string;
  /** 无法判定 / 未通过的具体原因；已通过且无附加说明时为空串。 */
  reason: string;
  cwd: string;
  durationMs: number;
  payloadHash: string;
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
