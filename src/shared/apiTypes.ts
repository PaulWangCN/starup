/**
 * StarUp 前后端共享纯类型（single source of truth）。
 *
 * 约定：本文件只允许出现 `export interface` / `export type`，不得引入任何运行时值、Node 或浏览器依赖。
 * 后端由 `src/web/types.ts`、`src/web/costReport.ts`、`src/web/codeIndex.ts`、`src/web/approvalGrants.ts`、
 * `src/web/workspaces.ts` re-export；前端由 `web/src/types.ts`、`web/src/evolutionApi.ts` 仅以 `import type` /
 * `export type` 引用（编译期擦除，不进入 Vite 运行时产物）。
 *
 * 声明按原所属文件分组，字段语义、可选性与注释保持迁移前的后端定义。
 */

// ============================================================ 迁自 src/web/types.ts

/** 线协议：OpenAI 兼容（最常见）、Anthropic Messages、Google Gemini、Ollama 原生。 */
export type ProviderProtocol = 'openai' | 'anthropic' | 'gemini' | 'ollama';

/** 会话级思考强度：auto 跟随供应商默认；off 关闭深度思考；low/medium/high 逐级增强。 */
export type ThinkingEffort = 'auto' | 'off' | 'low' | 'medium' | 'high';

/** 单个模型的来源：厂商实时接口 / 内置参考快照 / 手动添加。 */
export type ModelSource = 'vendor-api' | 'preset' | 'manual';

/** 整个模型列表的来源；unknown 用于旧版本迁移上来的未标记配置。 */
export type ModelsSource = ModelSource | 'unknown';

/** 单次调用的价格来源：用户显式填写 / 内置模型目录（随包快照） / 未定价（未知价格不估算）。 */
export type ModelPricingSource = 'explicit' | 'catalog' | 'unknown';

export interface ModelRef {
  id: string;
  name?: string;
  /** 上下文窗口（tokens），用于自动压缩阈值与成本估算；留空时回退内置模型目录再回退启发式推断。 */
  contextWindow?: number;
  maxOutputTokens?: number;
  /** 参考价格：美元 / 百万 tokens。仅用于本地用量估算，可留空（留空时回退内置模型目录，目录也没有则记为未定价）。 */
  inputPrice?: number;
  outputPrice?: number;
  cacheReadPrice?: number;
  /** 缓存写入价格（美元 / 百万 tokens）；留空时回退目录，再回退输入价。 */
  cacheWritePrice?: number;
  /** 能力标签，例如 tools / reasoning / vision / coding。 */
  capabilities?: string[];
  /**
   * 图片输入（多模态）能力的手动覆盖：true=支持图片，false=不支持，留空=自动（按能力标签与内置模型目录判断）。
   * 由用户在模型配置里显式指定；同步厂商模型时保留，不被 /models 返回值覆盖。
   */
  visionOverride?: boolean;
  source?: ModelSource;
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

/** ACP（模型主动压缩上下文）单个压缩块。 */
export interface AcpBlockView {
  id: string;
  topic: string;
  summary: string;
  tier: number;
  active: boolean;
  startRef: string;
  endRef: string;
  startRefNo: number;
  endRefNo: number;
  refCount: number;
  tokensBefore: number;
  tokensAfter: number;
  createdAt: number;
  restoredAt: number | null;
}

export interface SessionAcpView {
  refCount: number;
  activeBlocks: number;
  totalBlocks: number;
  coveredRefs: number;
  summaryTokens: number;
  savedTokens: number;
  blocks: AcpBlockView[];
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
  /** 占上下文窗口的比例（0-999，estimatedTokens / contextWindow）。 */
  contextPercent?: number;
  /** 占自动压缩阈值的比例（0-999，estimatedTokens / threshold）；用于压缩进度提示。 */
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
  /** 模型主动压缩（ACP）状态；旧会话无压缩块时也可能出现（已分配 ref 数）。 */
  acp?: SessionAcpView;
}

/** 会话/单轮运行的 token 与成本汇总。 */
export interface SessionUsageTotals {
  calls: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  cachedTokens: number;
  reasoningTokens: number;
  costUsd: number;
  pricedCalls: number;
  unpricedCalls: number;
}

/**
 * 会话实时用量快照：随 SSE `usage` 事件推送、也随消息快照返回。
 * session 为整个会话累计，run 为当前（或最近一次）运行累计，context 为最新上下文占用。
 */
export interface SessionUsageView {
  session: SessionUsageTotals;
  run: SessionUsageTotals;
  runId: string | null;
  lastCall: UsageRecord | null;
  context: SessionContextView;
  updatedAt: number;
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
  /** 来源标记（会话短 id / manual），注入摘要时展示为 `src=`。 */
  sourceRef?: string;
  confidence: number;
  sessionId: string | null;
  workspaceId: string | null;
  agentId: string | null;
  createdAt: number;
  updatedAt: number;
  lastUsedAt: number | null;
  useCount: number;
}

export interface MemoryStats {
  total: number;
  enabled: number;
  pinned: number;
  byScope: Record<string, number>;
  byCategory: Record<string, number>;
  autoCount: number;
  totalUses: number;
  /** 已归档（去重或超出上限后不再注入）的条数。 */
  archived: number;
  recent: MemoryRecord[];
}

/** 归档记忆：整理时被去重或挤出上限的旧事实，保留可追溯/可恢复。 */
export interface MemoryArchiveEntry {
  id: string;
  content: string;
  category: MemoryCategory;
  scope: MemoryScope;
  workspaceId: string | null;
  source: 'manual' | 'auto' | 'tool';
  sourceRef: string;
  createdAt: number;
  updatedAt: number;
  archivedAt: number;
  reason: string;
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
  /** 缓存写入（cache creation）token 数；旧记录缺省视为 0。 */
  cacheWriteTokens?: number;
  reasoningTokens: number;
  costUsd: number;
  priced: boolean;
  /** 该次调用的计价来源；旧记录缺省按 `priced ? 'explicit' : 'unknown'` 理解。 */
  pricingSource?: ModelPricingSource;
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
  byModel: Array<{
    provider: string;
    model: string;
    calls: number;
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    costUsd: number;
    /** 该模型调用的计价来源；同一模型既有目录价又有手动覆盖时为 'mixed'。 */
    pricingSource?: ModelPricingSource | 'mixed';
  }>;
  bySource: Array<{ source: string; calls: number; totalTokens: number; costUsd: number }>;
  byDay: Array<{ day: string; calls: number; totalTokens: number; promptTokens: number; completionTokens: number; costUsd: number }>;
  recent: UsageRecord[];
  /** 按计价来源的调用数与成本（向后兼容的可选字段，仅新版本返回）。 */
  byPricingSource?: Array<{ source: ModelPricingSource; calls: number; costUsd: number }>;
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
  /** 工作区级 git 交付习惯（自由文本约定，空 = 未约定）。 */
  gitHabit?: string;
  createdAt: number;
  updatedAt: number;
  git: GitInfo;
  sessionCount?: number;
  /** 是否为系统默认工作区（由 settings.default_workspace_id 指定或自动创建）。 */
  isDefault: boolean;
}

/** 任务阶段 ID。内置阶段使用下列固定 ID；自定义看板可使用任意合法阶段 ID。 */
export type TaskStatus = string;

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

export interface AgentRoleTemplate {
  key: string;
  name: string;
  title: string;
  description: string;
  icon: string;
  color: string;
  systemPrompt: string;
}

export interface McpLog {
  ts: number;
  level: 'info' | 'warn' | 'error';
  message: string;
}

export type McpTransport = 'stdio' | 'http' | 'sse';

/**
 * 子代理工具调用关联元数据：让前端无需解析工具结果文本即可把 delegate_task / dispatch_worker
 * 的工具调用关联到对应子代理记录（子会话 / worker）。
 */
export interface SubagentToolMeta {
  /** delegate=delegate_task 只读子代理；worker=dispatch_worker 工作流子代理。 */
  kind: 'delegate' | 'worker';
  /** 展示用标签：delegate_task 为 args.label；dispatch_worker 为 worker.name。 */
  label: string;
  /** dispatch_worker：worker.role。 */
  role?: string | null;
  /** 子代理 Agent 名：delegate_task 为子代理 agent 名；worker 为 worker.name。 */
  agentName?: string | null;
  /** 子代理使用的模型 ID：delegate_task 为 childModel。 */
  model?: string | null;
  /** 子会话 ID：delegate_task 为 childSessionId；dispatch_worker 为 worker.sessionId。 */
  sessionId?: string | null;
  /** dispatch_worker：worker id（如 wrk-xxxxxxxx）。 */
  workerId?: string | null;
  /** delegate_task：子代理运行轮次。 */
  turns?: number | null;
  /** 子代理执行耗时（毫秒）。 */
  durationMs?: number | null;
}

export interface UiToolCall {
  id: string;
  name: string;
  arguments: string;
  result?: string | null;
  success?: boolean | null;
  durationMs?: number | null;
  /** 仅 delegate_task / dispatch_worker 工具调用可能携带：结构化子代理关联元数据。 */
  subagent?: SubagentToolMeta | null;
}

export interface UiMessage {
  id: string;
  /** user=用户原话；assistant=模型回复；system=系统记录/指令（不冒充用户）；error=运行错误气泡。 */
  role: 'user' | 'assistant' | 'system' | 'error';
  content: string;
  reasoning?: string | null;
  createdAt: number;
  runId?: string | null;
  stopped?: boolean;
  isError?: boolean;
  /** 模型结束原因（如 length 表示达到输出上限被截断），仅助手消息可能有。 */
  finishReason?: string | null;
  toolCalls?: UiToolCall[];
  /** 已持久化的用户上传附件（仅元数据；原始文件通过 /api/chat/attachments/:id 读取）。 */
  attachments?: UiAttachment[];
}

export interface UiAttachment {
  id: string;
  /** image=用户上传/粘贴的位图；text=粘贴长文本转成的文本文件（.txt）。 */
  kind: 'image' | 'text';
  mime: string;
  name: string;
  size: number;
  createdAt: number;
}

export type SpeechProvider = 'browser' | 'openai-compatible';

export interface LiveToolCall {
  id: string;
  name: string;
  arguments: string;
  status: 'running' | 'done' | 'error';
  result?: string | null;
  success?: boolean | null;
  durationMs?: number | null;
  /** 仅 delegate_task / dispatch_worker 工具调用可能携带：结构化子代理关联元数据。 */
  subagent?: SubagentToolMeta | null;
}

export interface LiveState {
  runId: string;
  iteration: number;
  content: string;
  reasoning: string;
  toolCalls: LiveToolCall[];
}

/** 当前正在因供应商限流而自动等待的状态（供聊天 / 任务界面展示与断线恢复）。 */
export interface RateLimitWaitInfo {
  providerKey: string;
  startedAt: number;
  resumeAt: number;
  waitMs: number;
  attempt: number;
}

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
  | 'runtime_error'
  | 'awaiting_user';

export type StepStatus = 'pending' | 'running' | 'completed' | 'failed' | 'blocked' | 'skipped' | 'cancelled';

export interface PlanStep {
  id: string;
  taskId: string;
  seq: number;
  title: string;
  description: string;
  instruction: string;
  agentId: string;
  /** 步骤级模型覆盖；两项都为空时回退到该步骤动态专家的绑定模型，再回退全局默认（总控助手忽略库内模型绑定）。 */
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

/** 归档计划步骤：在 PlanRevision 中保留依赖、执行状态与会话，便于重规划后仍能还原历史工作流图。 */
export interface PlanRevisionStep {
  id: string;
  seq: number;
  title: string;
  description: string;
  instruction: string;
  agentId: string;
  modelConfigId?: string | null;
  modelId?: string | null;
  acceptance: string[];
  /** 以下为归档快照补充字段；旧数据缺失时按空/未知处理。 */
  dependsOn?: string[];
  status?: StepStatus;
  sessionId?: string | null;
  attempts?: number;
  error?: string | null;
  startedAt?: number | null;
  finishedAt?: number | null;
  updatedAt?: number | null;
}

/**
 * 任务计划的一个阶段（首次规划 / 每次返工或重写后的计划）。当前阶段 + 历史归档阶段共同组成
 * 任务的完整工作流图，重规划期间 old phase 仍保留，前端据此连续展示「为何重规划、执行到哪」。
 */
export interface PlanPhase {
  version: number;
  /** initial=首次或重试后的首个计划；replan=返工/重写产生的后续计划；current=架构推导出的当前占位/活动阶段标记 */
  kind: 'initial' | 'replan' | 'current';
  /** 触发原因代码：first | retry | rework | auto_rework | regenerate | edit | unknown */
  reason: string;
  /** 可直接展示的中文原因：首次规划 / 重试规划 / 自动返工 / 手动返工 / 手动重写 / 计划调整 */
  reasonLabel: string;
  /** 触发该阶段的反馈/说明（重规划原因摘要）。 */
  comment: string;
  summary: string;
  createdAt: number;
  endedAt: number | null;
  /** 是否为当前生效/正在推进的阶段。 */
  active: boolean;
  steps: PlanStep[];
  /** 属于该阶段的运行记录（按 stepId 关联或该阶段期间发生的计划运行）。 */
  runs: TaskRun[];
}

export type DeliveryStatus = 'pending' | 'committing' | 'merging' | 'pushing' | 'resolving' | 'done' | 'failed' | 'skipped';

/** 验收后按需触发的 git 交付动作：提交保留分支 / 合并到基线 / 推送到远端。 */
export type DeliveryAction = 'commit' | 'merge' | 'push';

/** 任务最近一次交付动作的持久状态（验收本身不执行任何 git 操作）。 */
export interface TaskDeliveryView {
  status: DeliveryStatus;
  /** 最近一次执行的交付动作。 */
  action?: DeliveryAction | null;
  commit: string | null;
  /** 合并到基线分支后的提交 sha。 */
  mergeCommit?: string | null;
  mergedAt?: number | null;
  pushedAt: number | null;
  error: string | null;
  attempts: number;
  /** 合并冲突自动处理已尝试的次数（上限由交付配置决定，超过后转待你处理）。 */
  conflictAttempts?: number;
  /** 合并冲突涉及的文件（用于看板/任务页展示）。 */
  conflictFiles?: string[];
  branch?: string | null;
  baseBranch?: string | null;
  updatedAt?: number | null;
}

/** 工作区 git 交付习惯：来源 + 约定文本 + 是否授权自动合并/推送。 */
export interface GitHabit {
  source: 'workspace' | 'agents_md' | 'none';
  text: string;
  allowsMerge: boolean;
  allowsPush: boolean;
  /** 约定明确要求交付后推送（如「合并后必须推送」）；验收不会自动 push，推送仍需用户/总控按需触发（未授权推送时先征得确认）。 */
  requiresPush: boolean;
}

/** 成果事实包：验收后任务代码当前所在位置、改动概况、验证证据与 git 习惯（只读，不做任何写入）。 */
export interface TaskOutcomeView {
  taskId: string;
  acceptedAt: number | null;
  git: {
    branch: string;
    baseBranch: string;
    worktreePath: string | null;
    workDir: string;
    workDirExists: boolean;
    dirty: boolean;
    filesChanged: number;
    insertions: number;
    deletions: number;
    commitsAhead: number;
    hasOrigin: boolean;
  } | null;
  verification: {
    passed: boolean;
    round: number;
    summary: string;
    verifiedAt: number | null;
    commands: Array<{ command: string; exitCode: number | null }>;
  } | null;
  habit: GitHabit;
  delivery: TaskDeliveryView | null;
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

/** 结构化验证记录：只读验证子代理每轮产出的 review 产物里的结构化结论。 */
export type VerificationSeverity = 'important' | 'nit' | 'pre-existing';
export type VerificationDisposition = 'open' | 'fixed' | 'disputed';

export interface VerificationFinding {
  id: string;
  severity: VerificationSeverity;
  file: string;
  line: number;
  title: string;
  evidence: string;
  suggestion: string;
  disposition: VerificationDisposition;
  dispositionNote?: string;
}

export interface VerificationCommand {
  command: string;
  exitCode: number | null;
  evidence: string;
}

export interface VerificationRecord {
  round: number;
  passed: boolean;
  summary: string;
  findings: VerificationFinding[];
  commands: VerificationCommand[];
  reviewedAt?: number;
  previousRound?: number | null;
  /** 被验证时任务工作区的改动指纹（用于判断验证记录是否对应当前改动）。 */
  fingerprint?: string;
}

/** 用户可见阶段：执行中 → 待你验收 → 已完成；已取消单独一支。clarifying 仅用于非任务会话的对话展示。 */
export type TaskPhase = 'clarifying' | 'developing' | 'awaiting_acceptance' | 'done' | 'cancelled';

/**
 * 任务进度统一契约（前后端一致）：看板卡片 / 任务页的进度条与动画条只读这一份推导结果。
 * 由后端 computeTaskProgress 计算；前端只负责渲染，不在前端重复推导。
 */
export interface TaskProgress {
  /** 0-100 确定进度；null=无法量化。 */
  percent: number | null;
  /** 是否渲染进度条；已取消为 false。 */
  visible: boolean;
  /** 运行中但暂无可量化工作单元 → 前端动画条，不显示百分比。 */
  indeterminate: boolean;
  /** 已完成工作单元数。 */
  completed: number;
  /** 工作单元总数；0=暂无。 */
  total: number;
  /** 进度来源：旧计划步骤 / 子代理 workers / 阶段 / 无。 */
  source: 'steps' | 'workers' | 'phase' | 'none';
  /** 如「子代理 2/4 已完成」「步骤 3/5 已完成」；无工作单元时为 null。 */
  label: string | null;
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
  | 'step_verification'
  | 'degraded_passed'
  | 'degraded_failed'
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
  steps: PlanRevisionStep[];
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

export type ApprovalDecision = 'approve_once' | 'approve_session' | 'approve_task' | 'approve_workspace' | 'deny';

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
  /** 发起审批时 Agent 本轮的执行理由（来自本轮正文或思考内容，可能为空）。 */
  rationale?: string | null;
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
  group: 'approval' | 'plan' | 'failure' | 'acceptance' | 'gate' | 'report' | 'waiting';
  taskId: string;
  taskTitle: string;
  summary: string;
  detail: string;
  /** 审批类条目：Agent 对本次操作给出的执行说明；旧数据或非审批条目可能为 null。 */
  rationale?: string | null;
  createdAt: number;
  approvalId?: string;
  actionKey?: string;
  /** 总控主动汇报（group='report'）对应的汇报记录 id。 */
  reportId?: string;
  /**
   * 条目归属目标：'chat' 表示普通对话页会话的提问，前端跳 `#/chat/:sessionId`；
   * 缺省或 'task' 按任务处理，前端跳 `#/tasks/:taskId`（旧数据/旧消费方向后兼容）。
   */
  targetKind?: 'task' | 'chat';
  /** targetKind === 'chat' 时的对话会话 id。 */
  sessionId?: string;
}

export interface InboxGroup {
  key: 'approval' | 'plan' | 'failure' | 'acceptance' | 'report' | 'waiting';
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
  /** 所有分组条目的扁平合并列表（审批 + 总控汇报）。 */
  items?: InboxItem[];
  groups: InboxGroup[];
  handled: HandledItem[];
}

/** 产品度量建议的可执行动作：跳到设置页对应分区，或把建议转成看板任务（后端按建议 id 生成任务与提示词）。 */
export type ProductMetricSuggestionAction =
  | { kind: 'jump'; label: string; section: string; anchor?: string }
  | { kind: 'create-task'; label: string };

/** 「可以删减的复杂度」里的一条可执行建议。 */
export interface ProductMetricsSuggestion {
  id: string;
  title: string;
  detail: string;
  /** 触发该建议所依据的窗口内样本量（任务数 / 审批数 / 验证次数，随规则而定）。 */
  sampleSize: number;
  /** 可执行动作；缺省表示纯提示。 */
  action?: ProductMetricSuggestionAction;
}

/** 建议判定与窗口化指标使用的时间窗口（近 N 天；窗口内样本不足时回落到全部历史）。 */
export interface ProductMetricsWindow {
  days: number;
  /** 窗口起点（毫秒时间戳）。 */
  since: number;
  /** 窗口内已验收任务数。 */
  acceptedTasks: number;
  /** 窗口内任务总数。 */
  totalTasks: number;
  /** true 表示窗口内样本不足，指标与建议改用了全部历史数据。 */
  fallback: boolean;
  /** 直接展示给用户的窗口说明，如「近 30 天 · 6 个已验收任务」。 */
  label: string;
}

/** 同一口径在一段窗口内的指标（当前窗口与上一等长窗口对比共用）。 */
export interface ProductMetricsWindowStats {
  acceptedTasks: number;
  firstPassAcceptanceRate: number | null;
  falseCompletionRate: number | null;
  reworkRate: number | null;
  avgHumanInterventionsPerTask: number | null;
}

/** 已忽略、尚未到期的建议。 */
export interface ProductMetricsDismissal {
  id: string;
  title: string;
  dismissedUntil: number;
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
  /** 建议判定与窗口化指标使用的统计窗口。 */
  window: ProductMetricsWindow;
  /** 当前窗口（fallback 时为全部历史）内的同口径指标。 */
  windowed: ProductMetricsWindowStats;
  /** 上一等长窗口的同口径指标（无数据时比率为 null、acceptedTasks 为 0）。 */
  previousWindow: ProductMetricsWindowStats;
  /** 已忽略、尚未到期的建议（到期后自动恢复）。 */
  dismissedSuggestions: ProductMetricsDismissal[];
  suggestions: ProductMetricsSuggestion[];
}

export interface StepUsageView {
  calls: number;
  totalTokens: number;
  costUsd: number;
  unpricedCalls: number;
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
  /** 可选前置检查脚本：每次触发前在工作区执行，退出码 0 才真正创建任务/发起对话；空串表示不启用。 */
  gateCommand: string;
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
  /** 可选前置检查脚本；留空 / null 表示不启用。 */
  gateCommand?: string | null;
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
  /** 该习惯被应用/启用的累计次数（来自数据库列，旧数据可能为 0）。 */
  appliedCount: number;
  lastAppliedAt: number | null;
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
  /** 自动返工次数用尽后仅经编译/构建门禁验收时标记；正常完整验证不回填。 */
  degraded?: boolean;
}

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

// ============================================================ 迁自 src/web/costReport.ts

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
  /** 任务当前可见阶段标签（来自 buildPhaseInfo；找不到任务时为空）。 */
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

export interface CostReportModelRow {
  provider: string;
  model: string;
  calls: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  cachedTokens: number;
  cacheWriteTokens: number;
  costUsd: number;
  pricedCalls: number;
  unpricedCalls: number;
  /** 该模型调用的计价来源；同一模型既有目录价又有手动覆盖时为 'mixed'。 */
  pricingSource: ModelPricingSource | 'mixed';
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

/** 成本报表按计价来源聚合：自动目录计价 / 含手动覆盖 / 未定价。 */
export interface CostReportPricingSourceRow {
  source: ModelPricingSource;
  calls: number;
  totalTokens: number;
  costUsd: number;
  unpricedCalls: number;
  costShare: number;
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
    cacheWriteTokens: number;
    reasoningTokens: number;
    costUsd: number;
    pricedCalls: number;
    unpricedCalls: number;
    cacheRate: number;
    taskCount: number;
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
  byModel: CostReportModelRow[];
  bySource: CostReportSourceRow[];
  byDay: CostReportDayRow[];
  /** 按计价来源拆分（explicit 含手动覆盖价；catalog 为内置模型目录自动价；unknown 为未定价）。 */
  byPricingSource: CostReportPricingSourceRow[];
  alerts: CostReportAlert[];
}

// ============================================================ 迁自 src/web/codeIndex.ts

export interface CodeGraphSettings {
  enabled: boolean;
  /** 自定义索引文件存放目录（绝对路径）；空字符串表示使用默认目录 dataDir/code-index。 */
  indexDir: string;
}

export interface CodeGraphUsage {
  searches: number;
  references: number;
  contexts: number;
  impacts: number;
  toolCalls: number;
  savedChars: number;
  savedTokensEstimate: number;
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
  topSymbols: { name: string; kind: string; line: number; signature?: string }[];
}

// ============================================================ 迁自 src/web/approvalGrants.ts

/**
 * 审批作用域授权（Approval Grants）。
 *
 * 用户在审批卡上可以选择：仅本次、本会话、本任务、本工作区。除“仅本次”外，
 * 都会生成一条有期限的授权记录：同一个 actionKey 在作用域内、过期前不再询问。
 * 授权不是策略：策略的 deny / hardDeny 永远优先，授权只能把「需要询问」提升为自动允许。
 */
export type ApprovalGrantScope = 'session' | 'task' | 'workspace';

/** 写入 `approval_grants` 的持久记录。 */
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

// ============================================================ 迁自 src/web/workspaces.ts

export interface GitFileDiff {
  path: string;
  diff: string;
  truncated: boolean;
  binary: boolean;
  untracked: boolean;
}

// ============================================================ 联网搜索（WebSearch）

/** 搜索模式：auto 自动回退；keyless 仅免费来源；其余为指定引擎。 */
export type WebSearchProviderId =
  | 'auto'
  | 'keyless'
  | 'bing-rss'
  | 'duckduckgo'
  | 'wikipedia'
  | 'searxng'
  | 'tavily'
  | 'brave'
  | 'exa';

export type WebSearchKeyedProvider = 'tavily' | 'brave' | 'exa';
export type WebSearchEngineId = 'bing-rss' | 'duckduckgo' | 'wikipedia' | 'searxng' | WebSearchKeyedProvider;

export interface WebSearchKeyStatus {
  configured: boolean;
  /** 只含掩码（末尾 4 位），明文永不返回。 */
  masked: string;
}

/** GET /api/web-search/config 与 PUT /api/web-search/config 的响应。 */
export interface WebSearchConfigView {
  mode: WebSearchProviderId;
  maxResults: number;
  fetchPages: number;
  timeoutMs: number;
  proxyUrl: string;
  searxngUrl: string;
  keys: Record<WebSearchKeyedProvider, WebSearchKeyStatus>;
  /** 当前模式下实际会尝试的引擎顺序（auto 时只含已配置的付费源与 SearXNG 及无密钥来源）。 */
  activeChain: WebSearchEngineId[];
  /** 例如显式选择了 Tavily 但未配置 Key。 */
  configError: string | null;
}

/** PUT /api/web-search/config 请求体：apiKeys 中空串表示保持不变；clearApiKeys 显式清除。 */
export interface WebSearchConfigUpdate {
  mode?: WebSearchProviderId;
  maxResults?: number;
  fetchPages?: number;
  timeoutMs?: number;
  proxyUrl?: string;
  searxngUrl?: string;
  apiKeys?: Partial<Record<WebSearchKeyedProvider, string>>;
  clearApiKeys?: WebSearchKeyedProvider[];
}

export interface WebSearchAttempt {
  engine: WebSearchEngineId;
  ok: boolean;
  durationMs: number;
  resultCount?: number;
  error?: string;
  /** 因连续失败熔断而跳过（未发请求）。 */
  skipped?: boolean;
}

/** POST /api/web-search/test 响应（requestedMode/attempts/totalMs 成功时存在）。 */
export interface WebSearchTestResult {
  ok: boolean;
  provider: WebSearchEngineId | null;
  requestedMode?: WebSearchProviderId;
  resultCount?: number;
  sample?: Array<{ title: string; url: string }>;
  attempts?: WebSearchAttempt[];
  totalMs?: number;
  error?: string;
}

// ------------------------------------------------------------------ 2.9 全局搜索（命令面板）

/**
 * 全局搜索单条命中（GET /api/search）：
 * - task / session：命中会话标题或描述，id = sessionId，snippet 为描述（或标题）命中附近片段；
 * - message：命中消息正文 / 推理 / 工具调用，id = messageId，sessionId 为所属会话，title 取会话标题。
 */
export interface SearchHit {
  kind: 'task' | 'session' | 'message';
  id: string;
  sessionId: string;
  title: string;
  snippet: string;
  /** 仅 message 命中携带：消息角色（user / assistant / tool / error …）。 */
  role?: string;
  /** 命中时间：task/session 取最近更新时间，message 取消息创建时间（毫秒）。 */
  at: number;
}

/** GET /api/search?q=&limit= 响应：total 为本次实际返回条数（受 limit 限制）。 */
export interface SearchResponse {
  query: string;
  total: number;
  items: SearchHit[];
}
