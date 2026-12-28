// StarUp 2.1 Web 控制台 — 统一 API 层（全部接口前缀 /api，错误统一抛出 ApiError）
import type {
  Agent,
  AgentQuestion,
  AgentRoleTemplate,
  ApprovalDecision,
  ApprovalGrant,
  ApprovalRequest,
  AutonomyPolicy,
  Board,
  CleanupResult,
  CommitResult,
  CreateTaskResponse,
  DeleteSessionResponse,
  FsListResponse,
  InboxView,
  MemoryCategory,
  MemoryRecord,
  MemoryScope,
  MemorySettings,
  MemoryStats,
  ModelRef,
  ModelsSource,
  GitFileDiff,
  GitStatus,
  HealthInfo,
  McpServer,
  McpTransport,
  MergeResult,
  ProductMetrics,
  PlanRevision,
  TaskEvent,
  TaskInstruction,
  TaskReviewComment,
  MessagesResponse,
  OpencodePreview,
  ProviderConfig,
  ProviderCatalogView,
  ProviderKind,
  ProviderProtocol,
  ProvidersResponse,
  RetryResponse,
  ReviewCommentSide,
  Schedule,
  ScheduleInput,
  ScheduleMeta,
  ScheduleRun,
  SendMessageResponse,
  Session,
  SessionContextView,
  ThinkingEffort,
  SettingsInfo,
  SetupState,
  Skill,
  SkillScope,
  StopResponse,
  UsageSummary,
  WebSearchConfigUpdate,
  WebSearchConfigView,
  WebSearchTestResult,
  WorkflowView,
  WorktreeRecord,
  Workspace,
  WorkspaceArchiveResult,
  WorkspaceDeleteResult,
  NightJob,
  NightJobInput,
  NightGuardPolicy,
  NightReport,
  WorkspacePreflight,
  PrepareResult,
  AcceptanceReport,
  AcceptanceReportShare,
  SelfIterationStatus,
  SelfIterationSuggestion,
  CostReport,
  AcceptanceBrowserEvidence,
  CodeGraphStatus,
  CodeGraphData,
  CodeSearchResult,
  SpeechConfig,
  SpeechConfigUpdate,
  SpeechTranscriptionResponse,
  UiAttachment,
  DeliveryReceipt,
  ReceiptCommandInput,
  ReceiptSettings,
  ReceiptVerifyResult,
  HookAuditRecord,
  HookAuditSummary,
  HooksView,
  ReliabilityOverview,
  TaskTrace,
  OtelExporterStatus,
  OtlpPushResult,
  OtlpTraceDocument,
  EvalBaseline,
  EvalBaselineSetInput,
  EvalCase,
  EvalCaseCreateInput,
  EvalCaseUpdateInput,
  EvalGateBundle,
  EvalOverview,
  EvalRun,
  EvalRunStartInput,
  EvalRunStartResult,
  EvalScheduleList,
  EvalScheduleCreateInput,
  EvalScheduleUpdateInput,
  EvalSchedule,
  EvalAlertList,
  EvalAlert,
} from './types';

const BASE = '/api';

export class ApiError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

export function errMsg(e: unknown, fallback = '操作失败，请稍后重试'): string {
  if (e instanceof ApiError) return e.message || fallback;
  if (e instanceof Error) return e.message || fallback;
  if (typeof e === 'string' && e) return e;
  return fallback;
}

export interface RequestOptions {
  /** 超时毫秒，默认 30 秒；耗时调用（验收/合并推送等）可传更长 */
  timeoutMs?: number;
  /** 调用方取消信号（会与超时合并） */
  signal?: AbortSignal;
}

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

async function request<T>(method: string, path: string, body?: unknown, options: RequestOptions = {}): Promise<T> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const controller = new AbortController();
  let timedOut = false;
  let timer: number | null = null;
  const onAbort = () => controller.abort();
  if (options.signal) {
    if (options.signal.aborted) controller.abort();
    else options.signal.addEventListener('abort', onAbort, { once: true });
  }
  if (timeoutMs > 0) {
    timer = window.setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
  }
  let res: Response;
  let text: string;
  try {
    res = await fetch(BASE + path, {
      method,
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
    text = await res.text();
  } catch {
    if (timedOut) throw new ApiError('请求超时，请稍后重试', 0);
    if (options.signal?.aborted) throw new ApiError('请求已取消', 0);
    throw new ApiError('无法连接到 StarUp 服务，请确认服务正在运行', 0);
  } finally {
    if (timer !== null) window.clearTimeout(timer);
    options.signal?.removeEventListener('abort', onAbort);
  }
  let data: unknown = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
  }
  if (!res.ok) {
    let message = `请求失败（HTTP ${res.status}）`;
    if (data && typeof data === 'object' && 'error' in data) {
      const raw = (data as { error?: unknown }).error;
      if (typeof raw === 'string' && raw.trim()) message = raw;
    } else if (typeof data === 'string' && data.trim()) {
      message = data.trim().slice(0, 300);
    }
    throw new ApiError(message, res.status);
  }
  return data as T;
}

const enc = encodeURIComponent;

function qs(params: Record<string, string | undefined>): string {
  const parts: string[] = [];
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== '') parts.push(`${enc(k)}=${enc(v)}`);
  }
  return parts.length ? `?${parts.join('&')}` : '';
}

// ---------- 请求体类型 ----------

export interface ProviderPayload {
  name?: string;
  provider?: ProviderKind;
  protocol?: ProviderProtocol;
  apiKey?: string;
  baseUrl?: string;
  models?: ModelRef[];
  defaultModel?: string;
  modelsSource?: ModelsSource;
  modelsFetchedAt?: number | null;
  temperature?: number;
  maxTokens?: number;
}

export interface DiscoverProviderPayload extends ProviderPayload {
  providerId?: string;
  requiresApiKey?: boolean;
}

export interface MemoryPayload {
  title?: string;
  content?: string;
  scope?: MemoryScope;
  category?: MemoryCategory;
  tags?: string[];
  pinned?: boolean;
  enabled?: boolean;
}

export interface SessionCreatePayload {
  workspaceId: string;
  agentId: string;
  title?: string;
  isolation?: boolean;
}

export interface TaskCreatePayload {
  title?: string;
  description?: string;
  /** 2.1：极简创建只要求「做什么」（description 或 title）与可选的工作区/看板。 */
  agentId?: string;
  workspaceId?: string;
  isolation?: boolean;
  boardId?: string;
  autoFlow?: boolean;
  budgetMaxCostUsd?: number;
  budgetMaxTokens?: number;
  budgetMaxWallMinutes?: number;
}

export interface TaskBudgetPayload {
  budgetMaxCostUsd?: number;
  budgetMaxTokens?: number;
  budgetMaxWallMinutes?: number;
}

export interface WorkspaceCreatePayload {
  name?: string;
  path: string;
  baseBranch?: string;
  color?: string;
}

export interface WorkspaceUpdatePayload {
  name?: string;
  baseBranch?: string;
  color?: string;
}

export interface AgentPayload {
  name: string;
  description?: string;
  icon?: string;
  color?: string;
  systemPrompt?: string;
  modelConfigId?: string | null;
  modelId?: string | null;
  enabled?: boolean;
  skillIds?: string[];
  mcpServerIds?: string[];
}

export type WorkflowAction = 'start' | 'pause' | 'resume' | 'retry' | 'cancel';

export interface SkillPayload {
  name: string;
  description: string;
  version?: string;
  body: string;
  scope?: SkillScope;
}

export interface SkillCreatePayload extends SkillPayload {
  id: string;
}

export interface McpPayload {
  name?: string;
  transport?: McpTransport;
  command?: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  enabled?: boolean;
  autoStart?: boolean;
}

export const api = {
  // ---------- 系统 ----------
  health: () => request<HealthInfo>('GET', '/health'),
  sessionEventsUrl: (id: string, after: number) => `${BASE}/sessions/${enc(id)}/events?after=${after}`,
  globalEventsUrl: () => `${BASE}/events`,

  // ---------- 桌面端首次启动引导 ----------
  getSetup: () => request<SetupState>('GET', '/setup'),
  /**
   * 标记引导完成（完成最后一步或“稍后设置”时调用）；是否 skipped 由后端按配置状态判定。
   * 可选传入引导中选中的工作区：它会成为默认工作区，之后新建对话优先选中它。
   */
  completeSetup: (body?: { workspaceId?: string }) => request<SetupState>('POST', '/setup/complete', body),

  // ---------- 模型配置 ----------
  getProviders: () => request<ProvidersResponse>('GET', '/providers'),
  getProviderCatalog: () => request<ProviderCatalogView>('GET', '/providers/catalog'),
  createProvider: (body: ProviderPayload) => request<{ provider: ProviderConfig }>('POST', '/providers', body),
  updateProvider: (id: string, body: ProviderPayload) =>
    request<{ provider: ProviderConfig }>('PUT', `/providers/${enc(id)}`, body),
  deleteProvider: (id: string) =>
    request<{ ok: boolean; defaultConfigId: string | null; defaultModel: string | null }>(
      'DELETE',
      `/providers/${enc(id)}`,
    ),
  testProvider: (id: string, body?: ProviderPayload) =>
    request<{ ok: boolean; message: string; modelCount: number; models: { id: string; name?: string }[] }>(
      'POST',
      `/providers/${enc(id)}/test`,
      body,
    ),
  fetchProviderModels: (id: string, body?: ProviderPayload) =>
    request<{ models: { id: string; name?: string }[] }>('POST', `/providers/${enc(id)}/fetch-models`, body),
  discoverProviderModels: (body: DiscoverProviderPayload) =>
    request<{ models: ModelRef[]; fetchedAt: number }>('POST', '/providers/discover-models', body),
  refreshProviderModels: (id: string) =>
    request<{ provider: ProviderConfig; fetchedAt: number; remoteCount: number }>(
      'POST',
      `/providers/${enc(id)}/refresh-models`,
    ),
  activateProvider: (id: string, model?: string) =>
    request<{ ok: boolean; defaultConfigId: string | null; defaultModel: string | null }>(
      'POST',
      `/providers/${enc(id)}/activate`,
      model !== undefined ? { model } : {},
    ),

  // ---------- 工作区 / 目录浏览 ----------
  getWorkspaces: () => request<{ workspaces: Workspace[] }>('GET', '/workspaces'),
  createWorkspace: (body: WorkspaceCreatePayload) =>
    request<{ workspace: Workspace }>('POST', '/workspaces', body),
  updateWorkspace: (id: string, body: WorkspaceUpdatePayload) =>
    request<{ workspace: Workspace }>('PUT', `/workspaces/${enc(id)}`, body),
  deleteWorkspace: (id: string) => request<WorkspaceDeleteResult>('DELETE', `/workspaces/${enc(id)}`),
  archiveWorkspaceSessions: (id: string) =>
    request<WorkspaceArchiveResult>('POST', `/workspaces/${enc(id)}/archive`),
  revealWorkspace: (id: string) =>
    request<{ ok: true; path: string }>('POST', `/workspaces/${enc(id)}/reveal`),
  fsList: (path?: string) => request<FsListResponse>('GET', `/fs/list${qs({ path })}`),

  // ---------- 会话与对话 ----------
  listSessions: (
    params: { kind?: 'chat' | 'task'; workspaceId?: string; includeArchived?: boolean } = {},
  ) =>
    request<{ sessions: Session[] }>(
      'GET',
      `/sessions${qs({
        kind: params.kind,
        workspaceId: params.workspaceId,
        includeArchived: params.includeArchived ? '1' : undefined,
      })}`,
    ),
  createSession: (body: SessionCreatePayload) => request<{ session: Session }>('POST', '/sessions', body),
  getSession: (id: string) => request<{ session: Session }>('GET', `/sessions/${enc(id)}`),
  updateSession: (id: string, body: { title?: string; archived?: boolean }) =>
    request<{ session: Session }>('PATCH', `/sessions/${enc(id)}`, body),
  deleteSession: (id: string) => request<DeleteSessionResponse>('DELETE', `/sessions/${enc(id)}`),
  setSessionModel: (id: string, configId: string | null, model: string | null) =>
    request<{ session: Session }>('POST', `/sessions/${enc(id)}/model`, { configId, model }),
  /** 会话级思考强度：auto 跟随模型默认，off 关闭，low/medium/high 指定档位。 */
  setSessionThinking: (id: string, effort: ThinkingEffort) =>
    request<{ session: Session }>('POST', `/sessions/${enc(id)}/thinking`, { effort }),
  getMessages: (id: string) => request<MessagesResponse>('GET', `/sessions/${enc(id)}/messages`),
  sendMessage: (id: string, content: string, attachmentIds?: string[]) =>
    request<SendMessageResponse>('POST', `/sessions/${enc(id)}/messages`, {
      content,
      ...(attachmentIds && attachmentIds.length > 0 ? { attachmentIds } : {}),
    }),
  /** 上传一张对话图片，返回可随消息提交的附件元数据。 */
  uploadAttachment: (sessionId: string, dataUrl: string, name?: string) =>
    request<{ ok: true; attachment: UiAttachment }>('POST', `/sessions/${enc(sessionId)}/attachments`, {
      dataUrl,
      ...(name ? { name } : {}),
    }),
  attachmentUrl: (id: string) => `${BASE}/chat/attachments/${enc(id)}`,
  retrySession: (id: string, runId?: string | null) =>
    request<RetryResponse>('POST', `/sessions/${enc(id)}/retry`, runId ? { runId } : {}),
  stopSession: (id: string) => request<StopResponse>('POST', `/sessions/${enc(id)}/stop`),
  getSessionContext: (id: string) => request<{ context: SessionContextView }>('GET', `/sessions/${enc(id)}/context`),
  compactSession: (id: string) =>
    request<{ compacted: boolean; reason?: string; context: SessionContextView }>('POST', `/sessions/${enc(id)}/compact`, {}),
  resetSessionSummary: (id: string) => request<{ ok: boolean; context: SessionContextView }>('DELETE', `/sessions/${enc(id)}/context/summary`),

  // ---------- 长期记忆 / 用量 ----------
  getMemory: (params?: { query?: string; scope?: string; category?: string; enabled?: boolean }) =>
    request<{ memories: MemoryRecord[]; settings: MemorySettings; stats: MemoryStats }>(
      'GET',
      `/memory${qs({
        query: params?.query,
        scope: params?.scope,
        category: params?.category,
        enabled: params?.enabled === undefined ? undefined : String(params.enabled),
      })}`,
    ),
  createMemory: (body: MemoryPayload) => request<{ memory: MemoryRecord }>('POST', '/memory', body),
  updateMemory: (id: string, body: MemoryPayload) => request<{ memory: MemoryRecord }>('PUT', `/memory/${enc(id)}`, body),
  deleteMemory: (id: string) => request<{ ok: boolean }>('DELETE', `/memory/${enc(id)}`),
  updateMemorySettings: (body: Partial<MemorySettings>) =>
    request<{ settings: MemorySettings }>('PUT', '/memory/settings', body),
  getUsage: (days = 30) => request<UsageSummary>('GET', `/usage?days=${days}`),
  getCostReport: (days = 30) => request<CostReport>('GET', `/cost-report?days=${days}`),
  costReportExportUrl: (days = 30, format: 'markdown' | 'csv' = 'markdown', redact = false) =>
    `/api/cost-report?days=${days}&format=${format}${redact ? '&redact=1' : ''}`,

  // ---------- 看板（只读总览）与任务 ----------
  listBoards: () => request<{ boards: Board[] }>('GET', '/boards'),
  listTasks: () => request<{ tasks: Session[] }>('GET', '/tasks'),
  createTask: (body: TaskCreatePayload) => request<CreateTaskResponse>('POST', '/tasks', body),
  updateTaskBudget: (id: string, body: TaskBudgetPayload) =>
    request<{ task: Session }>('PATCH', `/tasks/${enc(id)}`, body),
  getTaskWorkflow: (id: string) => request<{ workflow: WorkflowView }>('GET', `/tasks/${enc(id)}/workflow`),
  workflowAction: (id: string, action: WorkflowAction) =>
    request<{ workflow: WorkflowView }>('POST', `/tasks/${enc(id)}/workflow/${action}`),
  // ---------- 2.1 任务协作：计划确认、验收、补充说明、事件流 ----------
  approvePlan: (id: string) => request<{ workflow: WorkflowView }>('POST', `/tasks/${enc(id)}/plan/approve`),
  editPlan: (
    id: string,
    body: {
      summary?: string;
      comment?: string;
      steps: Array<{ id?: string; title: string; description?: string; instruction?: string; agentId?: string; acceptance?: string[] }>;
    },
  ) => request<{ workflow: WorkflowView }>('PUT', `/tasks/${enc(id)}/plan`, body),
  regeneratePlan: (id: string, feedback?: string) =>
    request<{ workflow: WorkflowView }>('POST', `/tasks/${enc(id)}/plan/regenerate`, { feedback }),
  getPlanRevisions: (id: string) => request<{ revisions: PlanRevision[] }>('GET', `/tasks/${enc(id)}/plan/revisions`),
  // 验收会触发自动交付（提交/合并/推送），给更长的请求超时
  acceptTask: (id: string) =>
    request<{ workflow: WorkflowView; task: Session }>('POST', `/tasks/${enc(id)}/accept`, undefined, { timeoutMs: 120_000 }),
  // 验收后自动交付失败时重试（POST /api/tasks/:id/deliver/retry → { workflow }）
  retryDelivery: (id: string) => request<{ workflow?: WorkflowView }>('POST', `/tasks/${enc(id)}/deliver/retry`),
  reworkTask: (id: string, reason: string) =>
    request<{ workflow: WorkflowView }>('POST', `/tasks/${enc(id)}/rework`, { reason }),
  addInstruction: (id: string, content: string) =>
    request<{ instruction: TaskInstruction }>('POST', `/tasks/${enc(id)}/instructions`, { content }),
  // ---------- 2.3 检查点：手动保存工作区快照 / 回滚到某个快照 ----------
  createCheckpoint: (id: string, body: { label?: string; reason?: string } = {}) =>
    request<{ workflow: WorkflowView }>('POST', `/tasks/${enc(id)}/checkpoints`, body),
  rollbackCheckpoint: (id: string, checkpointId: string) =>
    request<{ workflow: WorkflowView }>('POST', `/tasks/${enc(id)}/checkpoints/${enc(checkpointId)}/rollback`),
  getTaskEvents: (id: string, afterSeq = 0) =>
    request<{ taskId: string; events: TaskEvent[] }>('GET', `/tasks/${enc(id)}/events${afterSeq ? `?after=${afterSeq}` : ''}`),
  getInbox: () => request<InboxView>('GET', '/inbox'),
  // ---------- 4.0 人机协作闭环：结构化提问 ----------
  getQuestions: (
    params: { status?: 'pending' | 'answered' | 'cancelled'; taskId?: string; sessionId?: string } = {},
  ) =>
    request<{ questions: AgentQuestion[] }>(
      'GET',
      `/questions${qs({ status: params.status, taskId: params.taskId, sessionId: params.sessionId })}`,
    ),
  answerQuestion: (id: string, body: { selected?: string[]; text?: string }) =>
    request<{ question: AgentQuestion }>('POST', `/questions/${enc(id)}/answer`, body),
  cancelQuestion: (id: string) =>
    request<{ question: AgentQuestion }>('POST', `/questions/${enc(id)}/cancel`, {}),
  // ---------- 4.0 人机协作闭环：Diff 行内批注 ----------
  getReviewComments: (taskId: string, status?: 'open' | 'sent') =>
    request<{ comments: TaskReviewComment[] }>(
      'GET',
      `/tasks/${enc(taskId)}/review-comments${qs({ status })}`,
    ),
  addReviewComment: (
    taskId: string,
    body: { filePath: string; lineNo: number; side: ReviewCommentSide; lineText: string; body: string },
  ) => request<{ comment: TaskReviewComment }>('POST', `/tasks/${enc(taskId)}/review-comments`, body),
  deleteReviewComment: (taskId: string, commentId: string) =>
    request<{ ok: true }>('DELETE', `/tasks/${enc(taskId)}/review-comments/${enc(commentId)}`),
  sendReviewComments: (taskId: string, ids?: string[]) =>
    request<{ workflow: WorkflowView; mode: 'instruction' | 'rework'; sent: number; instruction: string }>(
      'POST',
      `/tasks/${enc(taskId)}/review-comments/send`,
      ids && ids.length > 0 ? { ids } : {},
    ),
  listApprovals: (status = 'pending') => request<{ approvals: ApprovalRequest[] }>('GET', `/approvals?status=${enc(status)}`),
  decideApproval: (id: string, decision: ApprovalDecision, note = '') =>
    request<{ approval: ApprovalRequest }>('POST', `/approvals/${enc(id)}`, { decision, note }),
  listApprovalGrants: (includeInactive = false) =>
    request<{ grants: ApprovalGrant[] }>('GET', `/approval-grants${includeInactive ? '?all=1' : ''}`),
  revokeApprovalGrant: (id: string) => request<{ grant: ApprovalGrant }>('DELETE', `/approval-grants/${enc(id)}`),
  getMetrics: () => request<ProductMetrics>('GET', '/metrics'),
  /** 对话 → 任务：把当前对话升级为可跟踪的开发任务。 */
  startTaskFromChat: (id: string, body: { title?: string; goal?: string; acceptance?: string[]; autoStart?: boolean } = {}) =>
    request<{ task: Session; workflow: WorkflowView | null; runId: string | null }>('POST', `/sessions/${enc(id)}/start-task`, body),

  // ---------- Git / Worktree ----------
  gitStatus: (sessionId: string) => request<GitStatus>('GET', `/sessions/${enc(sessionId)}/git/status`),
  gitDiff: (sessionId: string, filePath: string) =>
    request<GitFileDiff>('GET', `/sessions/${enc(sessionId)}/git/diff?path=${enc(filePath)}`),
  draftCommit: (sessionId: string) => request<{ message: string }>('POST', `/sessions/${enc(sessionId)}/git/draft-commit`),
  commit: (sessionId: string, message: string) =>
    request<CommitResult>('POST', `/sessions/${enc(sessionId)}/git/commit`, { message }),
  mergeSession: (sessionId: string) => request<MergeResult>('POST', `/sessions/${enc(sessionId)}/merge`),
  cleanupSessionWorktree: (sessionId: string, body: { force?: boolean; deleteBranch?: boolean }) =>
    request<CleanupResult>('POST', `/sessions/${enc(sessionId)}/worktree/cleanup`, body),
  cleanupWorktree: (id: string, body: { force?: boolean; deleteBranch?: boolean }) =>
    request<CleanupResult>('POST', `/worktrees/${enc(id)}/cleanup`, body),

  // ---------- Agent ----------
  /** 默认只返回长期 Agent（总控 + 用户自建）；includeDynamic 时一并返回总控在任务/对话里按需生成的专家。 */
  listAgents: (includeDynamic = false) =>
    request<{ agents: Agent[] }>('GET', includeDynamic ? '/agents?includeDynamic=1' : '/agents'),
  listAgentTemplates: () => request<{ templates: AgentRoleTemplate[] }>('GET', '/agent-templates'),
  createAgent: (body: AgentPayload) => request<{ agent: Agent }>('POST', '/agents', body),
  updateAgent: (id: string, body: AgentPayload) => request<{ agent: Agent }>('PUT', `/agents/${enc(id)}`, body),
  deleteAgent: (id: string) => request<{ ok: boolean }>('DELETE', `/agents/${enc(id)}`),
  resetAgent: (id: string) => request<{ agent: Agent }>('POST', `/agents/${enc(id)}/reset`),

  // ---------- Skills ----------
  listSkills: () => request<{ skills: Skill[] }>('GET', '/skills'),
  createSkill: (body: SkillCreatePayload) => request<{ skill: Skill }>('POST', '/skills', body),
  updateSkill: (id: string, body: SkillPayload) =>
    request<{ skill: Skill }>('PUT', `/skills/${enc(id)}`, body),
  toggleSkill: (id: string, enabled: boolean) =>
    request<{ skill: Skill }>('PUT', `/skills/${enc(id)}/toggle`, { enabled }),
  deleteSkill: (id: string) => request<{ ok: boolean; id: string; name: string }>('DELETE', `/skills/${enc(id)}`),

  // ---------- MCP ----------
  getMcp: () => request<{ servers: McpServer[] }>('GET', '/mcp'),
  createMcp: (body: McpPayload) => request<{ server: McpServer }>('POST', '/mcp', body),
  updateMcp: (id: string, body: McpPayload) => request<{ server: McpServer }>('PUT', `/mcp/${enc(id)}`, body),
  deleteMcp: (id: string) => request<{ ok: boolean }>('DELETE', `/mcp/${enc(id)}`),
  startMcp: (id: string) => request<{ server: McpServer }>('POST', `/mcp/${enc(id)}/start`),
  stopMcp: (id: string) => request<{ server: McpServer }>('POST', `/mcp/${enc(id)}/stop`),
  restartMcp: (id: string) => request<{ server: McpServer }>('POST', `/mcp/${enc(id)}/restart`),
  getMcpLogs: (id: string) => request<{ logs: McpServer['logs']; runtime: McpServer['runtime'] }>('GET', `/mcp/${enc(id)}/logs`),
  previewOpencodeImport: () => request<OpencodePreview>('GET', '/mcp/import/opencode'),
  importOpencode: (names?: string[]) =>
    request<{ imported: McpServer[] }>('POST', '/mcp/import/opencode', names ? { names } : {}),

  // ---------- 设置 / Worktrees ----------
  getSettings: () => request<SettingsInfo>('GET', '/settings'),
  putSettings: (body: {
    worktreeRoot?: string;
    defaultWorkspaceId?: string;
    planApprovalDefault?: 'always' | 'auto';
    maxIterations?: number;
    execBackend?: 'local' | 'docker' | 'auto';
    execDockerImage?: string;
    execEnvPassthrough?: string[];
    autonomyPolicy?: Partial<AutonomyPolicy>;
    nightGuardPolicy?: NightGuardPolicy;
    utilityModelConfigId?: string;
    utilityModelId?: string;
  }) =>
    request<SettingsInfo>('PUT', '/settings', body),

  // ---------- 联网搜索（WebSearch） ----------
  getWebSearchConfig: () => request<WebSearchConfigView>('GET', '/web-search/config'),
  putWebSearchConfig: (body: WebSearchConfigUpdate) => request<WebSearchConfigView>('PUT', '/web-search/config', body),
  testWebSearch: (body?: { query?: string }) => request<WebSearchTestResult>('POST', '/web-search/test', body ?? {}),

  getWorktrees: () => request<{ worktrees: WorktreeRecord[] }>('GET', '/worktrees'),

  // ---------- 语音输入配置 / 转写 ----------
  getSpeechConfig: async (): Promise<SpeechConfig> => {
    const res = await request<{ config: SpeechConfig }>('GET', '/speech/config');
    return res.config;
  },
  putSpeechConfig: async (body: SpeechConfigUpdate): Promise<SpeechConfig> => {
    const res = await request<{ ok: true; config: SpeechConfig }>('PUT', '/speech/config', body);
    return res.config;
  },
  transcribeSpeech: (body: { audioBase64: string; mimeType: string; language?: string }) =>
    request<SpeechTranscriptionResponse>('POST', '/speech/transcribe', body),

  // ---------- 2.4 工作区预检 / 依赖准备 ----------
  preflightWorkspace: (id: string) =>
    request<WorkspacePreflight>('GET', `/workspaces/${enc(id)}/preflight`),
  prepareWorkspace: (id: string) =>
    request<PrepareResult>('POST', `/workspaces/${enc(id)}/prepare`, {}),

  // ---------- 2.4 夜航队列 / 早报 ----------
  getNightShift: () => request<{ jobs: NightJob[]; report: NightReport }>('GET', '/night-shift'),
  createNightJob: (body: NightJobInput) => request<{ job: NightJob }>('POST', '/night-shift/jobs', body),
  updateNightJob: (id: string, body: Partial<NightJobInput>) =>
    request<{ job: NightJob }>('PATCH', `/night-shift/jobs/${enc(id)}`, body),
  runNightJob: (id: string) => request<{ job: NightJob }>('POST', `/night-shift/jobs/${enc(id)}/run`, {}),
  approveNightJob: (id: string) => request<{ job: NightJob }>('POST', `/night-shift/jobs/${enc(id)}/approve`, {}),
  cancelNightJob: (id: string) => request<{ job: NightJob }>('POST', `/night-shift/jobs/${enc(id)}/cancel`, {}),
  deleteNightJob: (id: string) => request<{ ok: boolean }>('DELETE', `/night-shift/jobs/${enc(id)}`),

  // ---------- 5.0 定时任务 ----------
  getSchedules: () => request<{ schedules: Schedule[]; meta: ScheduleMeta }>('GET', '/schedules'),
  createSchedule: (body: ScheduleInput) => request<{ schedule: Schedule }>('POST', '/schedules', body),
  updateSchedule: (id: string, body: Partial<ScheduleInput>) =>
    request<{ schedule: Schedule }>('PATCH', `/schedules/${enc(id)}`, body),
  deleteSchedule: (id: string) => request<{ ok: true }>('DELETE', `/schedules/${enc(id)}`),
  pauseSchedule: (id: string) => request<{ schedule: Schedule }>('POST', `/schedules/${enc(id)}/pause`),
  resumeSchedule: (id: string) => request<{ schedule: Schedule }>('POST', `/schedules/${enc(id)}/resume`),
  runSchedule: (id: string) =>
    request<{ ok: boolean; run: ScheduleRun }>('POST', `/schedules/${enc(id)}/run`),
  getScheduleRuns: (id: string, limit = 20) =>
    request<{ runs: ScheduleRun[] }>('GET', `/schedules/${enc(id)}/runs?limit=${limit}`),
  getRecentScheduleRuns: (limit = 30) =>
    request<{ runs: ScheduleRun[] }>('GET', `/schedules/runs?limit=${limit}`),

  // ---------- 2.4 验收单 ----------
  getAcceptanceReport: (taskId: string) =>
    request<AcceptanceReport>('GET', `/tasks/${enc(taskId)}/acceptance-report`),
  shareAcceptanceReport: (taskId: string) =>
    request<{ share: AcceptanceReportShare; report: AcceptanceReport }>('POST', `/tasks/${enc(taskId)}/acceptance-report/share`, {}),
  captureBrowserEvidence: (
    taskId: string,
    body: { url: string; stepId?: string | null; waitMs?: number; fullPage?: boolean; timeoutMs?: number }
  ) =>
    request<{ evidence: AcceptanceBrowserEvidence; report: AcceptanceReport }>(
      'POST',
      `/tasks/${enc(taskId)}/acceptance-report/evidence`,
      body
    ),

  // ---------- 2.4 自迭代中心 ----------
  getSelfIteration: () => request<SelfIterationStatus>('GET', '/self-iteration'),
  putSelfIterationSettings: (body: { sourceWorkspaceId?: string | null; autoSuggest?: boolean }) =>
    request<SelfIterationStatus>('PUT', '/self-iteration/settings', body),
  createTaskFromSuggestion: (id: string) =>
    request<{ task: Session; suggestion: SelfIterationSuggestion; status: SelfIterationStatus }>('POST', `/self-iteration/suggestions/${enc(id)}/task`, {}),

  // ---------- 2.8 代码图谱 / 本地代码索引 ----------
  getCodeGraphStatus: (workspaceId: string) =>
    request<CodeGraphStatus>('GET', `/code-index${qs({ workspaceId })}`),
  rebuildCodeGraph: (workspaceId: string) =>
    request<CodeGraphStatus>('POST', '/code-index/rebuild', { workspaceId }),
  syncCodeGraph: (workspaceId: string, force?: boolean) =>
    request<CodeGraphStatus>('POST', '/code-index/sync', force === undefined ? { workspaceId } : { workspaceId, force }),
  updateCodeGraphConfig: (body: {
    workspaceId?: string;
    enabled?: boolean;
    autoInject?: boolean;
    maxMapTokens?: number;
  }) => request<CodeGraphStatus>('POST', '/code-index/config', body),
  getCodeGraphData: (params: { workspaceId: string; limit?: number; focus?: string | null; depth?: number }) =>
    request<CodeGraphData>(
      'GET',
      `/code-index/graph${qs({
        workspaceId: params.workspaceId,
        limit: params.limit !== undefined ? String(params.limit) : undefined,
        focus: params.focus || undefined,
        depth: params.depth !== undefined ? String(params.depth) : undefined,
      })}`,
    ),
  searchCodeGraph: (params: {
    workspaceId: string;
    q: string;
    mode?: 'auto' | 'symbol' | 'text';
    limit?: number;
    file?: string;
  }) =>
    request<CodeSearchResult>(
      'GET',
      `/code-index/search${qs({
        workspaceId: params.workspaceId,
        q: params.q,
        mode: params.mode,
        limit: params.limit !== undefined ? String(params.limit) : undefined,
        file: params.file?.trim() || undefined,
      })}`,
    ),

  // ---------- 交付回执（Delivery Receipt） ----------
  /** 读取任务最新回执；还没有回执（404）时返回 null，由界面展示空状态。 */
  getTaskReceipt: async (taskId: string): Promise<DeliveryReceipt | null> => {
    try {
      return await request<DeliveryReceipt>('GET', `/tasks/${enc(taskId)}/receipt`);
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) return null;
      throw e;
    }
  },
  /** 立即生成一份新回执（同步运行验证检查）。 */
  generateTaskReceipt: (
    taskId: string,
    body: { commands?: Array<string | ReceiptCommandInput>; clean?: boolean } = {}
  ) => request<DeliveryReceipt>('POST', `/tasks/${enc(taskId)}/receipt`, body),
  getReceipt: (id: string) => request<DeliveryReceipt>('GET', `/receipts/${enc(id)}`),
  /** 重算 payload_hash 并比对，验证回执生成后未被篡改。 */
  verifyReceipt: (id: string) => request<ReceiptVerifyResult>('POST', `/receipts/${enc(id)}/verify`, {}),
  /** 回执导出下载地址（json | junit）。 */
  receiptExportUrl: (id: string, format: 'json' | 'junit') => `${BASE}/receipts/${enc(id)}/export?format=${format}`,
  /** 读取回执设置（是否自动生成、验证命令、单检查超时）。 */
  getReceiptSettings: () => request<ReceiptSettings>('GET', '/receipts/settings'),
  /** 保存回执设置；commands 传 null 恢复自动探测，timeoutMs 传 null 恢复默认。 */
  updateReceiptSettings: (body: {
    enabled?: boolean;
    commands?: Array<string | ReceiptCommandInput> | null;
    timeoutMs?: number | null;
  }) => request<ReceiptSettings>('PUT', '/receipts/settings', body),

  // ---------- 工作区生命周期 Hooks（.starup/hooks.json） ----------
  /** 读取工作区 Hooks 视图：清单定义、sha256 指纹、校验诊断、信任状态、审计摘要与最近审计。只读，不执行命令。 */
  getHooks: (workspaceId: string, auditLimit?: number) =>
    request<HooksView>(
      'GET',
      `/workspaces/${enc(workspaceId)}/hooks${qs({ auditLimit: auditLimit !== undefined ? String(auditLimit) : undefined })}`,
    ),
  /**
   * 显式启用 / 停用工作区 Hooks。启用时带上当前清单指纹 expectedHash 防 TOCTOU，
   * 若清单已变化（409）会返回 canary 错误，由界面提示重新确认。
   */
  setHooksTrust: (workspaceId: string, body: { enabled: boolean; expectedHash?: string | null }) =>
    request<HooksView>('PUT', `/workspaces/${enc(workspaceId)}/hooks/trust`, body),
  /** 审计记录（时间倒序）+ 汇总。limit 1..200。 */
  getHooksAudit: (workspaceId: string, limit?: number) =>
    request<{ audit: HookAuditRecord[]; summary: HookAuditSummary }>(
      'GET',
      `/workspaces/${enc(workspaceId)}/hooks/audit${qs({ limit: limit !== undefined ? String(limit) : undefined })}`,
    ),

  // ---------- 可靠性与 Trace ----------
  /** 可靠性概览：窗口内任务结果、失败分布与运行质量汇总（只读，由持久事实推导）。 */
  getReliabilityOverview: (limit?: number) =>
    request<ReliabilityOverview>(
      'GET',
      `/reliability/overview${qs({ limit: limit !== undefined ? String(limit) : undefined })}`,
    ),
  /** 任务级 Trace：时间线、失败信号、计划与回执摘要、运行统计。 */
  getTaskTrace: (taskId: string) => request<TaskTrace>('GET', `/traces/${enc(taskId)}`),
  /** OTLP 导出配置状态（只暴露主机名，不含请求头）。 */
  getOtelExporterStatus: () => request<OtelExporterStatus>('GET', '/otel/status'),
  /** 任务级 TaskTrace 的 OTLP/HTTP JSON 文档（不含自由文本内容）。 */
  getTaskOtlp: (taskId: string) => request<OtlpTraceDocument>('GET', `/traces/${enc(taskId)}/otlp`),
  /** 把任务 Trace 推送到已配置的 OTLP Collector（环境变量）。 */
  pushTaskOtlp: (taskId: string) => request<OtlpPushResult>('POST', `/traces/${enc(taskId)}/otlp`),

  // ---------- 回归评测与升级回归门（v1） ----------
  /** 评测概览：用例、可沉淀失败样本、最近运行（含最新运行明细）、基线与计数汇总。 */
  getEvalOverview: (workspaceId: string, runLimit?: number) =>
    request<EvalOverview>(
      'GET',
      `/evals/overview${qs({
        workspaceId,
        runLimit: runLimit !== undefined ? String(runLimit) : undefined,
      })}`,
    ),
  /** 新增回归用例（手动或从失败样本沉淀）。 */
  createEvalCase: (input: EvalCaseCreateInput) =>
    request<{ case: EvalCase }>('POST', '/evals/cases', input),
  /** 更新回归用例；enabled 切换启停，其余字段编辑定义。source/taskId 创建后不可改。 */
  updateEvalCase: (id: string, patch: EvalCaseUpdateInput) =>
    request<{ case: EvalCase }>('PATCH', `/evals/cases/${enc(id)}`, patch),
  deleteEvalCase: (id: string) => request<{ ok: true }>('DELETE', `/evals/cases/${enc(id)}`),
  /** 启动一次运行（manual 普通运行 / gate 升级回归门）。立即返回 running 摘要，实际执行在后台。 */
  startEvalRun: (input: EvalRunStartInput) =>
    request<EvalRunStartResult>('POST', '/evals/runs', input),
  /** 读取一次运行及逐条用例明细。 */
  getEvalRun: (id: string) => request<{ run: EvalRun }>('GET', `/evals/runs/${enc(id)}`),
  /** 把某次 completed 运行设为固定基线。 */
  setEvalBaseline: (input: EvalBaselineSetInput) =>
    request<{ baseline: EvalBaseline }>('POST', '/evals/baselines', input),
  /** 取消当前固定基线，回落为「上次完成运行」。 */
  clearEvalBaseline: (workspaceId: string) =>
    request<{ ok: true }>('DELETE', `/evals/baselines/${enc(workspaceId)}`),
  /** 导出可移植 CI 门禁包（固定有效基线）；不传 runId 时由后端按 pinned → 最近 completed 解析。 */
  getEvalGateBundle: (workspaceId: string, runId?: string) => getEvalGateBundle(workspaceId, runId),

  // ---------- 持续回归：定时评测与回归告警（v1） ----------
  /** 定时回归计划列表；不传 workspaceId 返回全部工作区。 */
  getEvalSchedules: (workspaceId?: string) =>
    request<EvalScheduleList>('GET', `/eval-schedules${qs({ workspaceId })}`),
  /** 新建定时回归计划（间隔分钟或 5 字段 Cron，本机时区）。 */
  createEvalSchedule: (input: EvalScheduleCreateInput) =>
    request<{ schedule: EvalSchedule }>('POST', '/eval-schedules', input),
  /** 更新定时回归计划；切换 triggerType 时同时带上对应的 intervalMinutes 或 cronExpr。 */
  updateEvalSchedule: (id: string, patch: EvalScheduleUpdateInput) =>
    request<{ schedule: EvalSchedule }>('PATCH', `/eval-schedules/${enc(id)}`, patch),
  deleteEvalSchedule: (id: string) =>
    request<{ ok: true }>('DELETE', `/eval-schedules/${enc(id)}`),
  /** 立即触发一次计划运行（202，不等待完成）；与工作区已有运行冲突时返回 409。 */
  runEvalScheduleNow: (id: string) =>
    request<EvalRunStartResult>('POST', `/eval-schedules/${enc(id)}/run`),
  /** 回归告警列表（按 updatedAt 倒序）；activeCount 为当前过滤范围 open+acknowledged 总数。 */
  getEvalAlerts: (opts?: { workspaceId?: string; limit?: number; activeOnly?: boolean }) =>
    request<EvalAlertList>(
      'GET',
      `/eval-alerts${qs({
        workspaceId: opts?.workspaceId,
        limit: opts?.limit !== undefined ? String(opts.limit) : undefined,
        activeOnly: opts?.activeOnly ? '1' : undefined,
      })}`,
    ),
  /** 确认告警（open → acknowledged）；问题仍在直到后续通过自动恢复。 */
  ackEvalAlert: (id: string) => request<{ alert: EvalAlert }>('POST', `/eval-alerts/${enc(id)}/ack`),
};

/**
 * 读取可移植 CI 门禁包：基线运行快照 + 启用用例快照 + payloadHash，
 * 可直接交给 `starup eval --bundle` 在任意干净检出中复跑。
 * 不传 runId 时由后端按 pinned 基线优先、否则最近一次 completed 运行解析；无基线或无启用用例返回 400。
 */
export async function getEvalGateBundle(workspaceId: string, runId?: string): Promise<EvalGateBundle> {
  return request<EvalGateBundle>('GET', `/evals/gate-bundle${qs({ workspaceId, runId })}`);
}
