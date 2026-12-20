/**
 * StarUp Web 控制台 — 共享类型。
 * 字段命名与 web/src/api.ts 保持一致（蛇形仅存在于 SQLite 内部）。
 */

export type WebProviderKind = 'deepseek' | 'opencode-go';

export interface ModelRef {
  id: string;
  name?: string;
}

export interface ProviderConfig {
  id: string;
  name: string;
  provider: WebProviderKind;
  baseUrl: string;
  apiKeyMasked: string;
  hasApiKey: boolean;
  models: ModelRef[];
  defaultModel: string;
  temperature: number;
  maxTokens: number;
  createdAt: number;
  updatedAt: number;
}

export interface ProviderRecord extends Omit<ProviderConfig, 'apiKeyMasked' | 'hasApiKey'> {
  apiKey: string;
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

export const TASK_STATUSES: TaskStatus[] = [
  'discussion',
  'todo',
  'in_progress',
  'to_test',
  'testing',
  'done',
  'cancelled',
];

export type SessionKind = 'chat' | 'task' | 'step';

/** 阶段语义固定：讨论 → 规划 → 执行 → 验收/测试 → 完成/取消。显示名、颜色、顺序与负责角色可自定义。 */
export type StageKind = 'discussion' | 'planning' | 'execution' | 'review' | 'testing' | 'done' | 'cancelled';

export const STAGE_KINDS: StageKind[] = ['discussion', 'planning', 'execution', 'review', 'testing', 'done', 'cancelled'];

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

export type RunEndStatus = 'completed' | 'stopped' | 'error';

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
  | { seq: number; type: 'resync' };

export interface TaskHistoryEntry {
  id: number;
  fromStatus: TaskStatus | null;
  toStatus: TaskStatus;
  changedAt: number;
}

// ------------------------------------------------------------------ 任务编排（Task → Plan → Step → Artifact）

export type PlanStatus = 'planning' | 'executing' | 'review' | 'paused' | 'failed' | 'completed' | 'cancelled';

export type PauseKind = 'manual' | 'gate' | 'review_failed' | 'review_error' | 'budget' | 'step_failed' | 'plan_failed' | 'runtime_error';

export type StepStatus = 'pending' | 'running' | 'completed' | 'failed' | 'blocked' | 'skipped' | 'cancelled';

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
}

export interface PlanStep {
  id: string;
  taskId: string;
  seq: number;
  title: string;
  description: string;
  instruction: string;
  agentId: string;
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
}

export interface WorkflowView {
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
  agents: Agent[];
  canStart: boolean;
  canPause: boolean;
  canRetry: boolean;
  canCancel: boolean;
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
