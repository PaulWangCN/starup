// StarUp 2.1 Web 控制台 — 前后端共享数据模型（见 api-contract.md §2）

// 共享纯类型统一来自单一类型源；仅类型导入/导出，运行期零依赖、零代码生成。
import type {
  PlanPhase,
  TaskDeliveryView,
  AcceptanceBrowserEvidence,
  BoardStage,
  CheckpointKind,
  CodeGraphNode,
  CodeGraphSettings,
  CodeGraphUsage,
  LiveState,
  McpLog,
  McpTransport,
  ModelRef,
  ModelsSource,
  PauseKind,
  PlanStatus,
  PlanStep,
  PolicyCategory,
  PolicyEffect,
  ProviderProtocol,
  RateLimitWaitInfo,
  SelfIterationCheck,
  SelfIterationSettings,
  SelfIterationSuggestion,
  SessionContextView,
  SessionUsageView,
  SpeechProvider,
  StageKind,
  StepStatus,
  StepUsageView,
  SubagentToolMeta,
  TaskArtifact,
  TaskCheckpoint,
  TaskPhase,
  TaskProgress,
  TaskRun,
  TaskStatus,
  ThinkingEffort,
  UiMessage,
  VerificationCommand,
  VerificationFinding,
} from '../../src/shared/apiTypes';
export type {
  AcceptanceBrowserEvidence,
  AcceptanceReportShare,
  AgentQuestion,
  AgentQuestionStatus,
  AgentRoleTemplate,
  ApprovalDecision,
  ApprovalGrant,
  ApprovalGrantScope,
  ApprovalRequest,
  ApprovalStatus,
  ArtifactType,
  BoardStage,
  CheckpointKind,
  CodeGraphNode,
  CodeGraphSettings,
  CodeGraphUsage,
  CompactionRecord,
  CostReport,
  CostReportAlert,
  CostReportBudget,
  CostReportDayRow,
  CostReportModelRow,
  CostReportPricingSourceRow,
  CostReportSourceRow,
  CostReportTaskRow,
  DeliveryAction,
  DeliveryReceiptStatus,
  DeliveryStatus,
  GitFileDiff,
  GitHabit,
  GitInfo,
  HandledItem,
  HookAuditRecord,
  HookAuditStatus,
  HookAuditSummary,
  HookDefinition,
  HookDiagnostic,
  HookEvent,
  HookTrustInfo,
  HookTrustState,
  HooksManifestView,
  HooksView,
  InboxGroup,
  InboxItem,
  InboxView,
  LiveState,
  LiveToolCall,
  McpLog,
  McpTransport,
  MemoryArchiveEntry,
  MemoryCategory,
  MemoryRecord,
  MemoryScope,
  MemoryStats,
  ModelPricingSource,
  ModelRef,
  ModelSource,
  ModelsSource,
  OtelEndpointSource,
  OtelExporterStatus,
  OtlpPushResult,
  OtlpTraceDocument,
  PauseKind,
  PlanRevision,
  PlanPhase,
  PlanRevisionStep,
  PlanStatus,
  PlanStep,
  PolicyCategory,
  PolicyEffect,
  PreflightAction,
  PreflightCheck,
  PreflightStatus,
  PrepareResult,
  ProductMetricSuggestionAction,
  ProductMetrics,
  ProductMetricsDismissal,
  ProductMetricsSuggestion,
  ProductMetricsWindow,
  ProductMetricsWindowStats,
  ProviderCatalogView,
  ProviderPreset,
  ProviderProtocol,
  RateLimitWaitInfo,
  ReliabilityOverview,
  ReliabilityTaskRow,
  ReliabilityTotals,
  ReviewCommentSide,
  ReviewCommentStatus,
  Schedule,
  ScheduleInput,
  ScheduleMeta,
  ScheduleRun,
  ScheduleRunStatus,
  ScheduleRunTrigger,
  ScheduleTarget,
  ScheduleTriggerType,
  SearchHit,
  SearchResponse,
  SelfIterationCheck,
  SelfIterationSettings,
  SelfIterationSuggestion,
  SessionContextView,
  SessionUsageTotals,
  SessionUsageView,
  SpeechProvider,
  StageKind,
  StepStatus,
  StepUsageView,
  SubagentToolMeta,
  TaskArtifact,
  TaskCheckpoint,
  TaskDeliveryView,
  TaskEvent,
  TaskEventPhase,
  TaskEventType,
  TaskInstruction,
  TaskOutcomeView,
  TaskPhase,
  TaskProgress,
  TaskReviewComment,
  TaskRun,
  TaskStatus,
  VerificationCommand,
  VerificationDisposition,
  VerificationFinding,
  VerificationRecord,
  VerificationSeverity,
  TaskTrace,
  ThinkingEffort,
  TraceFailure,
  TraceFailureBucket,
  TraceFailureKind,
  TraceOutcome,
  TracePlanSummary,
  TraceReceiptSummary,
  TraceSpan,
  TraceSpanKind,
  TraceSpanStatus,
  TraceStats,
  UiAttachment,
  UiMessage,
  UiToolCall,
  UsageRecord,
  UsageSummary,
  WebSearchAttempt,
  WebSearchConfigUpdate,
  WebSearchConfigView,
  WebSearchEngineId,
  WebSearchProviderId,
  WebSearchTestResult,
  WorkflowRunKind,
  Workspace,
  WorkspacePreflight,
} from '../../src/shared/apiTypes';

// 统一知识库（web / file / manual）的共享纯类型（前后端共用同一份定义）。
export type {
  KnowledgeSourceType,
  KnowledgeDocStatus,
  KnowledgeQueryStatus,
  KnowledgeDocumentSummary,
  KnowledgeQuerySummary,
  KnowledgeQueryItem,
  KnowledgeListResponse,
  KnowledgeDocumentDetailResponse,
} from '../../src/shared/knowledgeTypes';

/** 单个搜索引擎的运行健康快照（GET /api/web-search/engines）。 */
export interface WebSearchEngineHealth {
  engine: string;
  enabled: boolean;
  open: boolean;
  failures: number;
  lastError: string | null;
  lastErrorAt: number | null;
  lastSuccessAt: number | null;
  calls: number;
  avgLatencyMs: number | null;
  lastLatencyMs: number | null;
  /** 每引擎最小请求间隔（毫秒；限频配置）。 */
  minIntervalMs?: number;
}

/** GET /api/web-search/engines 响应。 */
export interface WebSearchEnginesResponse {
  engines: WebSearchEngineHealth[];
  generatedAt: number;
}

export interface TaskColumnMeta {
  key: TaskStatus;
  label: string;
  color: string;
  hint: string;
}

export const TASK_COLUMNS: TaskColumnMeta[] = [
  { key: 'in_progress', label: '执行中', color: '#f0a94a', hint: '总控正在推进任务' },
  { key: 'done', label: '已完成', color: '#56b980', hint: '验收通过，任务已完成' },
  { key: 'cancelled', label: '已取消', color: '#b07171', hint: '已取消的任务' },
];

export const TASK_STATUS_MAP: Record<TaskStatus, TaskColumnMeta> = TASK_COLUMNS.reduce(
  (acc, col) => {
    acc[col.key] = col;
    return acc;
  },
  {} as Record<TaskStatus, TaskColumnMeta>,
);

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

/** 供应商预设 id（内置目录 + 任意自定义 id）。 */
export type ProviderKind = string;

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

export interface MemorySettings {
  injectionEnabled: boolean;
  maxInjected: number;
  maxChars: number;
}

export interface ProvidersResponse {
  providers: ProviderConfig[];
  defaultConfigId: string | null;
  defaultModel: string | null;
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
  attention?: {
    kind: 'plan' | 'approval' | 'acceptance' | 'failure' | 'paused' | 'gate' | 'question' | 'reply' | 'delivery';
    title: string;
    detail: string;
  } | null;
}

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
  progress?: TaskProgress;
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
  /** 兼容旧字段：新总控模式下恒为空数组，前端不再依赖步骤计划。 */
  steps: PlanStep[];
  /** 总控在任务对话中派生的子代理（workers）。 */
  workers?: WorkflowWorker[];
  /** 总控主动提交到收件箱/任务页的汇报。 */
  reports?: TaskReport[];
  /** 全阶段历史（首次规划 + 每次返工/重写的归档 + 当前阶段）。 */
  phases?: PlanPhase[];
  runs: TaskRun[];
  /** 最近一次按需触发的交付动作状态（提交 / 合并到基线 / 推送到远端）；验收本身不产生交付记录。 */
  delivery?: TaskDeliveryView | null;
  artifacts: TaskArtifact[];
  checkpoints?: TaskCheckpoint[];
  agents: Agent[];
  /** 每个步骤（含其只读子代理）累计的模型用量与费用。 */
  stepUsage?: Record<string, StepUsageView>;
  /** 任务级成本 / Token / 执行时长护栏的实时用量。 */
  budget: TaskBudgetView;
  /** 当前是否有会话正处于供应商限流自动等待中（用于展示倒计时与“不会失败”的提示）。 */
  rateLimit?: RateLimitWaitInfo | null;
  /** 只读验证连续多轮未通过时的暂停决策信息；非该暂停态为 null。 */
  verificationDecision?: {
    rounds: number;
    max: number;
    unresolvedCount: number;
    summary: string;
  } | null;
  autoReworkCount?: number;
  maxAutoRework?: number;
  degraded?: boolean;
  canStart: boolean;
  canPause: boolean;
  canRetry: boolean;
  canCancel: boolean;
}

export interface WorkflowWorker {
  id: string;
  taskId: string;
  name: string;
  role: string;
  status: 'queued' | 'running' | 'idle' | 'reported' | 'merged' | 'stopped' | 'failed';
  sessionId: string | null;
  cwd: string;
  branch: string | null;
  report: string | null;
  error: string | null;
  createdAt: number;
  updatedAt: number;
  mergedAt: number | null;
}

export interface TaskReport {
  id: string;
  taskId: string;
  title: string;
  summary: string;
  body: string | null;
  createdAt: number;
  readAt: number | null;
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
  parentSessionId?: string | null;
  /** 归档时间戳；未归档为 null。 */
  archivedAt: number | null;
  modelOverride: { configId: string; model: string } | null;
  model: SessionModelInfo | null;
  /** 会话级思考强度；'auto' 表示跟随模型默认。 */
  thinkingEffort?: ThinkingEffort;
  task: SessionTaskInfo | null;
  workflow?: WorkflowSummary | null;
  running: boolean;
  createdAt: number;
  updatedAt: number;
  lastMessageAt: number;
}

/** `/api/tasks?summary=1` 的看板卡片摘要：仅含渲染必需字段。 */
export interface TaskSummary {
  id: string;
  title: string;
  workspaceName: string;
  agentName: string;
  task: Pick<SessionTaskInfo, 'status' | 'name' | 'color' | 'phase' | 'waitingOnYou' | 'attention'> | null;
  workflow: Pick<WorkflowSummary, 'status' | 'stepsTotal' | 'stepsCompleted' | 'pauseKind' | 'progress'> | null;
  /** 卡片进度条数据；旧后端可能缺失，前端按运行时兜底处理。 */
  progress: TaskProgress;
  running: boolean;
  /** 任务创建时刻；卡片「总时长」的起点。 */
  createdAt: number;
  /** 用户验收通过（任务进入「已完成」）的时刻；未验收为 null。 */
  acceptedAt: number | null;
  /** 最近一次阶段变更（含取消）的时刻；旧数据可能为 null。 */
  statusChangedAt: number | null;
  updatedAt: number;
  /** 后端给出的用户可见状态文案（如交付失败 / 合并冲突的说明）；旧后端可能缺失。 */
  statusText?: string;
  /** 后端给出的补充说明；旧后端可能缺失。 */
  hint?: string;
  /** 最近一次交付动作状态（合并冲突诊断用）；旧后端可能缺失。 */
  delivery?: TaskDeliveryView | null;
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
  mcpServerIds: string[];
  builtin?: boolean;
  roleKey?: string | null;
  /** 来源：builtin=系统内置总控；user=用户创建；dynamic=主控在任务/对话中按需生成。 */
  origin?: 'builtin' | 'user' | 'dynamic';
  /** 动态 Agent 的归属任务 id 或 `session:<会话 id>`。 */
  sourceTaskId?: string | null;
  createdAt: number;
  updatedAt: number;
  sessionCount?: number;
  referenced?: boolean;
}

export interface ToolInfo {
  name: string;
  description: string;
}

export interface McpRuntime {
  status: 'stopped' | 'starting' | 'running' | 'error';
  error: string | null;
  tools: ToolInfo[];
  startedAt: number | null;
  pid: number | null;
}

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
  /** 会话/本轮实时用量快照；旧后端可能缺省。 */
  usage?: SessionUsageView | null;
}

export interface SendMessageResponse {
  ok: boolean;
  runId: string;
  message: UiMessage;
  eventSeq: number;
}

/** 运行中插话：mode='steered' 注入当前运行；mode='sent' 表示当时未在运行、已按普通发送启动新一轮。 */
export interface SteerSessionResponse {
  ok: boolean;
  mode: 'steered' | 'sent';
  message: UiMessage;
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
  opencodeConfigPath: string;
  opencodeConfigAvailable: boolean;
  isDefaultWorktreeRoot: boolean;
  /** 2.1：新任务计划确认的全局默认。默认 'auto'（风险驱动直接推进）；设为 'always' 则所有交互式新任务先审计划。 */
  planApprovalDefault?: 'always' | 'auto';
  /** 单次运行最大推理轮数（8–500，默认 120）。 */
  maxIterations?: number;
  /** 安全底座：命令执行后端（local 默认 | docker | auto）、镜像、额外透传的环境变量名。 */
  execBackend?: 'local' | 'docker' | 'auto';
  execDockerImage?: string;
  execEnvPassthrough?: string[];
    /** 2.1：动作级自主权限策略。 */
    autonomyPolicy?: AutonomyPolicy;
    policyCategories?: Array<{ key: PolicyCategory; label: string; description: string }>;
    /** 2.5：AI 辅助功能模型（会话标题生成、上下文压缩、记忆提炼、提交信息草稿）；未设置回退全局默认。 */
    utilityModelConfigId?: string;
    utilityModelId?: string;
    utilityModelResolved?: { configId: string; model: string; source: 'utility' | 'default' } | null;
    /**
     * 2.6：子代理模型（dispatch_worker 派发的工作子代理与 delegate_task 只读子代理使用）；
     * 未绑定或绑定失效时 subagentModelResolved 为 null，子代理继承总控/任务会话的有效模型。
     */
    subagentModelConfigId?: string;
    subagentModelId?: string;
    /** 当前生效的子代理模型解析结果；未绑定或绑定失效时为 null。 */
    subagentModelResolved?: { configId: string; model: string; source: 'subagent' } | null;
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
  /** tool_call_end 事件携带的子代理结构化元数据（delegate_task / dispatch_worker）。 */
  subagent?: SubagentToolMeta | null;
  /** tool_progress 事件：只读验证第几轮 / 轮内进展计数 / 当前动作摘要（name 为关联工具名，startedAt 见上）。 */
  round?: number;
  step?: number;
  detail?: string;
  message?: UiMessage;
  status?: 'completed' | 'stopped' | 'error';
  /** usage 事件携带的会话/本轮实时用量与最新上下文占用。 */
  usage?: SessionUsageView | null;
  context?: SessionContextView | null;
  /** rate_limit_wait / rate_limit_resumed 事件携带的自动等待信息。 */
  resumeAt?: number;
  waitMs?: number;
  attempt?: number;
  reason?: string;
  waitedMs?: number;
}

// ------------------------------------------------------------------ 任务协作 2.1（前端视图类型）

export const TASK_PHASE_LABELS: Record<TaskPhase, string> = {
  clarifying: '对话',
  developing: '执行中',
  awaiting_acceptance: '待你验收',
  done: '已完成',
  cancelled: '已取消',
};

export type AutonomyPolicy = Record<PolicyCategory, PolicyEffect>;

// ------------------------------------------------------------------ 2.4 预检 / 验收单 / 自迭代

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
  reviews: Array<{
    title: string;
    passed: boolean;
    summary: string;
    createdAt: number;
    /** 结构化验证记录（review 产物）的轮次；旧格式产物没有该字段。 */
    round?: number;
    findings?: VerificationFinding[];
    commands?: VerificationCommand[];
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
  browserEvidence?: AcceptanceBrowserEvidence[];
  risks: string[];
  conclusion: string;
  contentHtml?: string;
  contentMarkdown?: string;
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

// ------------------------------------------------------------------ 2.8 代码图谱 / 本地代码索引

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
  /** 当前实际生效的索引目录绝对路径（默认目录或自定义目录） */
  indexDirResolved: string;
  usage: CodeGraphUsage;
  /** 最近的检索/同步等短事件，最多 20 条，新→旧 */
  recentActivity?: { at: string; kind: string; text: string }[];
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

/** 桌面端首次启动引导状态（GET /api/setup、POST /api/setup/complete）。 */
export interface SetupState {
  completed: boolean;
  hasProvider: boolean;
  hasWorkspace: boolean;
  skipped: boolean;
}
