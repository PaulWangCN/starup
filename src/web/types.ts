/**
 * StarUp Web 控制台 — 后端类型出口与后端独有类型。
 * 字段命名与 web/src/api.ts 保持一致（蛇形仅存在于 SQLite 内部）。
 * 前后端共享的纯类型已收敛到 src/shared/apiTypes.ts，这里只做 re-export 并保留后端独有声明。
 */

// 共享纯类型统一来自单一类型源；仅类型导入/导出，运行期零依赖、零代码生成。
import type {
  DeliveryStatus,
  PlanPhase,
  PlanRevisionStep,
  TaskDeliveryView,
  AcceptanceBrowserEvidence,
  BoardStage,
  CheckpointKind,
  EvolutionEvaluation,
  EvolutionInsight,
  EvolutionMetrics,
  EvolutionPreference,
  EvolutionPreferenceStatus,
  EvolutionProposal,
  EvolutionSnapshot,
  EvolutionTrendPoint,
  EvolutionWhitelistSettingInfo,
  McpLog,
  McpTransport,
  ModelRef,
  ModelsSource,
  PauseKind,
  PlanStatus,
  PlanStep,
  PolicyEffect,
  ProviderProtocol,
  RateLimitWaitInfo,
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
  TaskArtifact,
  TaskCheckpoint,
  TaskPhase,
  TaskProgress,
  TaskRun,
  TaskStatus,
  ThinkingEffort,
  UiAttachment,
  UiMessage,
} from '../shared/apiTypes';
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
  CompactionRecord,
  DeliveryReceipt,
  DeliveryReceiptStatus,
  EvalAlert,
  EvalAlertKind,
  EvalAlertList,
  EvalAlertStatus,
  EvalBaseline,
  EvalBaselineSetInput,
  EvalBaselineSource,
  EvalCandidate,
  EvalCandidateCommand,
  EvalCase,
  EvalCaseCreateInput,
  EvalCaseSource,
  EvalCaseUpdateInput,
  EvalGateBundle,
  EvalGateBundleBaseline,
  EvalGateBundleBaselineSource,
  EvalGateBundleCase,
  EvalGateBundleFormat,
  EvalGateBundlePayload,
  EvalGateExitCode,
  EvalGateItem,
  EvalGatePolicy,
  EvalGateReport,
  EvalGateReportFormat,
  EvalGateVerdict,
  EvalItemDelta,
  EvalItemStatus,
  EvalOverview,
  EvalRun,
  EvalRunItem,
  EvalRunStartInput,
  EvalRunStartResult,
  EvalRunStatus,
  EvalRunSummary,
  EvalRunTrigger,
  EvalSchedule,
  EvalScheduleCreateInput,
  EvalScheduleList,
  EvalScheduleTriggerType,
  EvalScheduleUpdateInput,
  EvolutionEvaluation,
  EvolutionInsight,
  EvolutionMetricDelta,
  EvolutionMetrics,
  EvolutionPatch,
  EvolutionPreference,
  EvolutionPreferenceCategory,
  EvolutionPreferenceEvidence,
  EvolutionPreferenceEvidenceSample,
  EvolutionPreferenceSource,
  EvolutionPreferenceStatus,
  EvolutionProposal,
  EvolutionProposalEvidence,
  EvolutionProposalKind,
  EvolutionProposalMode,
  EvolutionProposalStatus,
  EvolutionSettingChange,
  EvolutionSnapshot,
  EvolutionTrendPoint,
  EvolutionWhitelistSettingInfo,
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
  MemoryCandidate,
  MemoryCandidateDecision,
  MemoryCategory,
  MemoryRecord,
  MemoryScope,
  MemoryStats,
  ModelRef,
  ModelSource,
  ModelsSource,
  OtelEndpointSource,
  OtelExporterStatus,
  OtlpPushResult,
  OtlpTraceDocument,
  PauseKind,
  PlanRevision,
  PlanStatus,
  PlanStep,
  PolicyCategory,
  PolicyEffect,
  PreflightAction,
  PreflightCheck,
  PreflightStatus,
  PrepareResult,
  ProductMetrics,
  ProviderCatalogView,
  ProviderPreset,
  ProviderProtocol,
  RateLimitWaitInfo,
  ReceiptCheck,
  ReceiptCheckStatus,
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
  TaskArtifact,
  TaskCheckpoint,
  TaskEvent,
  TaskEventPhase,
  TaskEventType,
  TaskInstruction,
  TaskPhase,
  TaskProgress,
  TaskReviewComment,
  TaskRun,
  TaskStatus,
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
  WorkflowRunKind,
  Workspace,
  WorkspacePreflight,
} from '../shared/apiTypes';

/** 供应商预设 id（内置预设见 providerCatalog.ts；同时允许任意自定义 id）。 */
export type WebProviderKind = string;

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

export interface MemorySettings {
  injectionEnabled: boolean;
  autoExtract: boolean;
  maxInjected: number;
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
  /** 未探测时为 undefined；不能把缺省当成干净或未合并。 */
  dirty?: boolean | null;
  /** 仅工作树详情与管理列表探测；会话列表返回轻量摘要。 */
  merged?: boolean | null;
  sizeBytes?: number | null;
  error?: string;
}

export type SessionKind = 'chat' | 'task' | 'step';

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
  /** 并行步骤上限（可选，1..4）；缺省读取设置 plan_parallel_limit，再缺省为 3。1 表示串行。 */
  parallelLimit?: number;
  maxSteps: number;
  maxAttempts: number;
  maxRuns: number;
  builtin: boolean;
  isDefault: boolean;
  taskCount?: number;
  createdAt: number;
  updatedAt: number;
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
  /** 会话级思考强度；'auto' 或缺省表示跟随模型默认。 */
  thinkingEffort?: ThinkingEffort;
  /** 是否允许普通咨询轮执行受控只读命令（仅 kind === 'chat' 可设置；缺省/false 为固定只读）。 */
  allowConsultExec?: boolean;
  taskStatus: TaskStatus | null;
  taskOrder: number | null;
  statusChangedAt: number | null;
  boardId: string | null;
  autoFlow: boolean;
  parentTaskId: string | null;
  planStepId: string | null;
  /** 委派子会话的父会话 id（对话/步骤里的只读子代理；普通会话为 null）。 */
  parentSessionId?: string | null;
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
  attention: { kind: 'plan' | 'approval' | 'acceptance' | 'failure' | 'paused' | 'gate' | 'question' | 'reply'; title: string; detail: string } | null;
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
  mcpServerIds: string[];
  /** 系统内置 Agent（仅总控助手：内置只读，不能编辑/停用/删除/重置；人设以 roles.ts 为准）。 */
  builtin: boolean;
  roleKey: string | null;
  /** 来源：builtin=系统内置只读总控；user=历史遗留的用户自建 Agent（已不可再创建/编辑，保留库中行）；dynamic=主控在任务或对话中按需生成。 */
  origin?: AgentOrigin;
  /** 动态 Agent 的归属：任务 id，或 `session:<会话 id>`（对话里临时委派的只读子代理）。 */
  sourceTaskId?: string | null;
  createdAt: number;
  updatedAt: number;
  sessionCount?: number;
  referenced?: boolean;
}

export type AgentOrigin = 'builtin' | 'user' | 'dynamic';

export interface ToolInfo {
  name: string;
  description: string;
  inputSchema?: unknown;
}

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

/** 已落盘附件的完整记录（内部使用，不直接返回给前端）。 */
export interface StoredAttachment extends UiAttachment {
  sessionId: string;
  messageId: string | null;
  fileName: string;
}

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
  | { seq: number; type: 'user_message'; message: UiMessage }
  | { seq: number; type: 'usage'; runId: string | null; usage: SessionUsageView }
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

export interface TaskHistoryEntry {
  id: number;
  fromStatus: TaskStatus | null;
  toStatus: TaskStatus;
  changedAt: number;
}

// ------------------------------------------------------------------ 任务编排（Task → Plan → Step → Artifact）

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
  /** 自动返工（评审未通过 / 回执未通过 / 步骤失败自动打回）已发生的次数；用户打回不计。 */
  autoReworkCount?: number;
  /** 最近一次返工反馈（持久化；重新规划/步骤提示词会带上，重启后仍有效）。 */
  feedback?: string | null;
  /** 自动返工次数用尽后，是否经「仅编译/构建」降级门禁交付。 */
  degraded?: boolean;
  /** 调度版本：2 = DAG 并行调度；旧计划缺省 0 时按串行兼容执行。 */
  schedulingVersion?: number;
  createdAt: number;
  updatedAt: number;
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
  /** 统一进度推导（看板卡片 / 任务页进度条）；旧调用方可能未提供。 */
  progress?: TaskProgress;
}

// ------------------------------------------------------------------ 面向用户的任务状态与协作（2.1）

export const TASK_PHASE_LABELS: Record<TaskPhase, string> = {
  clarifying: '对话',
  developing: '执行中',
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

export interface AutonomyPolicy {
  read: PolicyEffect;
  write: PolicyEffect;
  exec: PolicyEffect;
  network: PolicyEffect;
  publish: PolicyEffect;
  secrets: PolicyEffect;
  delete: PolicyEffect;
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
  /** 全阶段历史（首次规划 + 每次返工/重写的归档 + 当前阶段），重规划期间仍保留旧阶段。 */
  phases: PlanPhase[];
  runs: TaskRun[];
  artifacts: TaskArtifact[];
  /** 验收通过后的自动交付状态（提交 → 合并主分支 → 推送）。 */
  delivery: TaskDeliveryView | null;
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
  /** 自动返工次数、上限、最近反馈与降级验收标记（前端任务页展示用）。 */
  autoReworkCount: number;
  maxAutoRework: number;
  feedback: string | null;
  degraded: boolean;
  /** 当前看板/设置解析出的并行上限（1..4）。 */
  parallelLimit: number;
  /** 总控派生的子代理（worker）列表；新工作流下 steps 恒为空。 */
  workers: WorkflowWorker[];
  /** 总控主动提交给收件箱的汇报。 */
  reports: TaskReport[];
}

export type WorkerStatus = 'queued' | 'running' | 'idle' | 'reported' | 'merged' | 'stopped' | 'failed';

/** 总控派生的子代理。每个 worker 拥有独立会话与（Git 仓库内）独立工作树，完成后由总控合并。 */
export interface WorkflowWorker {
  id: string;
  taskId: string;
  name: string;
  role: string;
  status: WorkerStatus;
  sessionId: string | null;
  /** worker 的工作目录（隔离工作树路径或任务工作目录）。 */
  cwd: string;
  /** worker 的独立分支；仅有工作树时非空。 */
  branch: string | null;
  worktreePath: string | null;
  /** worker 最近一次完成本轮工作后的报告文本。 */
  report: string | null;
  error: string | null;
  createdAt: number;
  updatedAt: number;
  mergedAt: number | null;
}

/** 总控主动汇报（收件箱条目）。 */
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

// ------------------------------------------------------------------ 错误类型（运行期）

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

export type { PlanPhase, PlanRevisionStep, TaskDeliveryView, DeliveryStatus } from '../shared/apiTypes';
