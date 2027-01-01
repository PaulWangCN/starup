// StarUp 2.1 Web 控制台 — 统一 API 层（全部接口前缀 /api，错误统一抛出 ApiError）
import type {
  AgentQuestion,
  ApprovalDecision,
  ApprovalGrant,
  ApprovalRequest,
  AutonomyPolicy,
  Board,
  CleanupResult,
  CommitResult,
  CreateTaskResponse,
  DeleteSessionResponse,
  DeliveryAction,
  FsListResponse,
  GitHabit,
  InboxView,
  MemoryArchiveEntry,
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
  TaskDeliveryView,
  TaskEvent,
  TaskInstruction,
  TaskOutcomeView,
  TaskReviewComment,
  TaskSummary,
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
  SearchResponse,
  SendMessageResponse,
  Session,
  SessionContextView,
  ThinkingEffort,
  SettingsInfo,
  SetupState,
  StopResponse,
  SteerSessionResponse,
  UsageSummary,
  KnowledgeDocumentDetailResponse,
  KnowledgeDocumentSummary,
  KnowledgeListResponse,
  WebSearchConfigUpdate,
  WebSearchConfigView,
  WebSearchEnginesResponse,
  WebSearchTestResult,
  WorkflowView,
  WorktreeRecord,
  Workspace,
  WorkspaceArchiveResult,
  WorkspaceDeleteResult,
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
  HookAuditRecord,
  HookAuditSummary,
  HooksView,
  ReliabilityOverview,
  TaskTrace,
  OtelExporterStatus,
  OtlpPushResult,
  OtlpTraceDocument,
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
  /** 页面卸载/切后台时仍允许请求继续完成（fetch keepalive，请求体需小于浏览器 64KB 限制） */
  keepalive?: boolean;
}

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

async function rawRequest<T>(method: string, path: string, body?: unknown, options: RequestOptions = {}): Promise<T> {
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
      keepalive: options.keepalive === true,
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

// 同一 GET 并发共享一个请求：外壳与页面同时拉取收件箱/设置时只发一次；
// 写请求前后推进 epoch，避免复用变更前发出的旧响应。带调用方 signal 的请求不合并。
const inflightGets = new Map<string, Promise<unknown>>();
let getEpoch = 0;

function request<T>(method: string, path: string, body?: unknown, options: RequestOptions = {}): Promise<T> {
  if (method !== 'GET') {
    getEpoch++;
    const task = rawRequest<T>(method, path, body, options);
    void task.finally(() => {
      getEpoch++;
    }).catch(() => undefined);
    return task;
  }
  if (options.signal) return rawRequest<T>(method, path, body, options);
  const key = `${getEpoch}:${path}`;
  const cached = inflightGets.get(key);
  if (cached) return cached as Promise<T>;
  const task = rawRequest<T>(method, path, body, options);
  inflightGets.set(key, task);
  void task.finally(() => {
    if (inflightGets.get(key) === task) inflightGets.delete(key);
  }).catch(() => undefined);
  return task;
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
  /** 工作区级 git 交付习惯（自由文本，空串表示清空约定）。 */
  gitHabit?: string;
}

export type WorkflowAction = 'start' | 'pause' | 'resume' | 'retry' | 'cancel';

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

function listTasks(): Promise<{ tasks: Session[] }>;
function listTasks(params: { summary?: false }): Promise<{ tasks: Session[] }>;
function listTasks(params: { summary: true }): Promise<{ tasks: TaskSummary[] }>;
async function listTasks(params: { summary?: boolean } = {}): Promise<{ tasks: Session[] } | { tasks: TaskSummary[] }> {
  if (params.summary) return request<{ tasks: TaskSummary[] }>('GET', '/tasks?summary=1');
  return request<{ tasks: Session[] }>('GET', '/tasks');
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
  // 工作区 git 交付习惯：GET 返回解析结果（来源 + 授权），PUT 保存显式约定的文本（空串清空）
  getWorkspaceGitHabit: (id: string) => request<{ habit: GitHabit }>('GET', `/workspaces/${enc(id)}/git-habit`),
  saveWorkspaceGitHabit: (id: string, text: string) =>
    request<{ habit: GitHabit }>('PUT', `/workspaces/${enc(id)}/git-habit`, { text }),
  fsList: (path?: string) => request<FsListResponse>('GET', `/fs/list${qs({ path })}`),

  // ---------- 全局搜索（命令面板 ⌘K） ----------
  /** 全文搜索任务 / 会话 / 消息（服务端已按「标题命中在前、消息按时间倒序」排好序）。 */
  search: (query: string, limit?: number) =>
    request<SearchResponse>('GET', `/search${qs({ q: query, limit: limit === undefined ? undefined : String(limit) })}`),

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
  /**
   * 对话分叉：把当前对话截至 messageId（含）的历史复制为一个新的普通对话会话（源会话不变）。
   * 缺省 messageId 时复制全部消息；仅普通对话（kind='chat'）支持分叉。
   */
  forkSession: (id: string, messageId?: string) =>
    request<{ session: Session }>('POST', `/sessions/${enc(id)}/fork`, messageId ? { messageId } : {}),
  /** 读取会话输入框草稿（文字 + 待发送附件元数据；服务端持久化：重启应用、换端打开同一数据目录都能恢复）。 */
  getSessionDraft: (id: string) =>
    request<{ draft: string; attachments: UiAttachment[] }>('GET', `/sessions/${enc(id)}/draft`),
  /** 保存会话输入框草稿；text 为空字符串表示清除该会话草稿。 */
  saveSessionDraft: (id: string, text: string, options?: RequestOptions) =>
    request<{ ok: true }>('PUT', `/sessions/${enc(id)}/draft`, { text }, options),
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
  /**
   * 运行中插话：POST /sessions/:id/steer。
   * 返回 mode='steered'（已注入当前运行）或 mode='sent'（当时未在运行、按普通发送启动新一轮）。
   */
  steerSession: (id: string, content: string, attachmentIds?: string[]) =>
    request<SteerSessionResponse>('POST', `/sessions/${enc(id)}/steer`, {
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
  /** 上传一段粘贴文本为文本文件附件，返回可随消息提交的附件元数据。 */
  uploadTextAttachment: (sessionId: string, text: string, name?: string) =>
    request<{ ok: true; attachment: UiAttachment }>('POST', `/sessions/${enc(sessionId)}/attachments`, {
      kind: 'text',
      text,
      ...(name ? { name } : {}),
    }),
  /** 把一张图片保存为会话草稿附件（输入框待发送附件，随草稿恢复）。 */
  addDraftImageAttachment: (sessionId: string, dataUrl: string, name?: string) =>
    request<{ ok: true; attachment: UiAttachment }>('POST', `/sessions/${enc(sessionId)}/draft/attachments`, {
      dataUrl,
      ...(name ? { name } : {}),
    }),
  /** 把一段文本保存为会话草稿文本附件（输入框待发送附件，随草稿恢复）。 */
  addDraftTextAttachment: (sessionId: string, text: string, name?: string) =>
    request<{ ok: true; attachment: UiAttachment }>('POST', `/sessions/${enc(sessionId)}/draft/attachments`, {
      kind: 'text',
      text,
      ...(name ? { name } : {}),
    }),
  /** 移除单个草稿附件（同时删除服务端文件）。 */
  deleteDraftAttachment: (sessionId: string, attachmentId: string) =>
    request<{ ok: true }>('DELETE', `/sessions/${enc(sessionId)}/draft/attachments/${enc(attachmentId)}`),
  /** 清空会话的全部草稿附件（发送成功后调用）。 */
  clearDraftAttachments: (sessionId: string) =>
    request<{ ok: true; removed: number }>('DELETE', `/sessions/${enc(sessionId)}/draft/attachments`),
  /** 草稿附件内容地址（恢复草稿时取回图片/文本字节）。 */
  draftAttachmentUrl: (attachmentId: string) => `${BASE}/draft-attachments/${enc(attachmentId)}`,
  retrySession: (id: string, runId?: string | null) =>
    request<RetryResponse>('POST', `/sessions/${enc(id)}/retry`, runId ? { runId } : {}),
  stopSession: (id: string) => request<StopResponse>('POST', `/sessions/${enc(id)}/stop`),
  getSessionContext: (id: string) => request<{ context: SessionContextView }>('GET', `/sessions/${enc(id)}/context`),
  resetSessionSummary: (id: string) => request<{ ok: boolean; context: SessionContextView }>('DELETE', `/sessions/${enc(id)}/context/summary`),
  decompressAcpBlock: (id: string, blockId: string) =>
    request<{ ok: boolean; result?: string; context: SessionContextView }>(
      'POST',
      `/sessions/${enc(id)}/context/acp/decompress`,
      { blockId },
    ),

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
  consolidateMemory: () =>
    request<{ result: { merged: number; archived: number; message: string }; stats: MemoryStats }>(
      'POST',
      '/memory/consolidate',
      {},
    ),
  // workspaceId 可选：不传时请求全部归档（后端按「全部工作区」处理）
  getMemoryArchive: (params?: { workspaceId?: string }) =>
    request<{ archive: MemoryArchiveEntry[] }>('GET', `/memory/archive${qs({ workspaceId: params?.workspaceId })}`),
  restoreMemoryArchive: (id: string) =>
    request<{ memory: MemoryRecord }>('POST', `/memory/archive/${enc(id)}/restore`, {}),
  deleteMemoryArchive: (id: string) =>
    request<{ ok: boolean }>('DELETE', `/memory/archive/${enc(id)}`),
  getUsage: (days = 30) => request<UsageSummary>('GET', `/usage?days=${days}`),
  getCostReport: (days = 30) => request<CostReport>('GET', `/cost-report?days=${days}`),
  costReportExportUrl: (days = 30, format: 'markdown' | 'csv' = 'markdown', redact = false) =>
    `/api/cost-report?days=${days}&format=${format}${redact ? '&redact=1' : ''}`,

  // ---------- 看板（只读总览）与任务 ----------
  listBoards: () => request<{ boards: Board[] }>('GET', '/boards'),
  listTasks,
  createTask: (body: TaskCreatePayload) => request<CreateTaskResponse>('POST', '/tasks', body),
  updateTaskBudget: (id: string, body: TaskBudgetPayload) =>
    request<{ task: Session }>('PATCH', `/tasks/${enc(id)}`, body),
  getTaskWorkflow: (id: string) => request<{ workflow: WorkflowView }>('GET', `/tasks/${enc(id)}/workflow`),
  workflowAction: (id: string, action: WorkflowAction) =>
    request<{ workflow: WorkflowView }>('POST', `/tasks/${enc(id)}/workflow/${action}`),
  // 只读验证连续多轮未通过：用户三选一（继续修复 / 打回重做 / 验收当前交付）
  verificationContinue: (id: string) =>
    request<{ workflow: WorkflowView }>('POST', `/tasks/${enc(id)}/workflow/verification-continue`),
  verificationRework: (id: string, reason?: string) =>
    request<{ workflow: WorkflowView }>(
      'POST',
      `/tasks/${enc(id)}/workflow/verification-rework`,
      reason && reason.trim() ? { reason: reason.trim() } : {},
    ),
  verificationAccept: (id: string) =>
    request<{ workflow: WorkflowView }>('POST', `/tasks/${enc(id)}/workflow/verification-accept`),
  // ---------- 2.1 任务协作：验收、补充说明、事件流（总控模式下计划由总控直接派发，不再有计划编辑/确认接口） ----------
  // 验收只标记状态（写 acceptedAt），不执行任何 git 操作；代码保留在任务分支 / 工作树。
  acceptTask: (id: string) =>
    request<{ workflow: WorkflowView; task: Session }>('POST', `/tasks/${enc(id)}/accept`, undefined, { timeoutMs: 60_000 }),
  // ---------- 2.2 成果事实包与交付动作 ----------
  // GET /api/tasks/:id/outcome → { outcome }：代码位置、改动概况、验证证据、git 习惯、最近交付状态（只读）
  taskOutcome: (id: string) => request<{ outcome: TaskOutcomeView }>('GET', `/tasks/${enc(id)}/outcome`),
  // POST /api/tasks/:id/deliver/:action → { delivery, outcome }；started:false（未授权且未确认）→ 409 + reason
  deliverAction: (id: string, action: DeliveryAction, confirmed?: boolean) =>
    request<{ delivery: TaskDeliveryView | null; outcome: TaskOutcomeView | null }>(
      'POST',
      `/tasks/${enc(id)}/deliver/${enc(action)}`,
      confirmed === undefined ? {} : { confirmed },
      { timeoutMs: 180_000 },
    ),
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
  // 兼容旧调用 listApprovals('pending')，并支持按会话过滤 listApprovals('pending', { sessionId })
  listApprovals: (
    statusOrOpts: string | { status?: string; sessionId?: string } = 'pending',
    opts: { sessionId?: string } = {},
  ) => {
    const status = typeof statusOrOpts === 'string' ? statusOrOpts : statusOrOpts.status ?? 'pending';
    const sessionId = typeof statusOrOpts === 'string' ? opts.sessionId : statusOrOpts.sessionId ?? opts.sessionId;
    return request<{ approvals: ApprovalRequest[] }>('GET', `/approvals${qs({ status, sessionId })}`);
  },
  decideApproval: (id: string, decision: ApprovalDecision, note = '') =>
    request<{ approval: ApprovalRequest }>('POST', `/approvals/${enc(id)}`, { decision, note }),
  listApprovalGrants: (includeInactive = false) =>
    request<{ grants: ApprovalGrant[] }>('GET', `/approval-grants${includeInactive ? '?all=1' : ''}`),
  revokeApprovalGrant: (id: string) => request<{ grant: ApprovalGrant }>('DELETE', `/approval-grants/${enc(id)}`),
  getMetrics: () => request<ProductMetrics>('GET', '/metrics'),
  /** 产品度量建议：忽略 N 天（到期自动恢复）。 */
  dismissMetricSuggestion: (id: string, days = 30) =>
    request<{ id: string; dismissedUntil: number }>('POST', `/metrics/suggestions/${enc(id)}/dismiss`, { days }),
  /** 取消忽略，让建议立即恢复显示。 */
  restoreMetricSuggestion: (id: string) => request<{ ok: true }>('DELETE', `/metrics/suggestions/${enc(id)}/dismiss`),
  /** 把一条度量建议转成看板任务。 */
  createTaskFromMetricSuggestion: (id: string) =>
    request<{ task: Session }>('POST', `/metrics/suggestions/${enc(id)}/task`, {}),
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
    utilityModelConfigId?: string;
    utilityModelId?: string;
    /** 2.6：子代理模型绑定；configId / modelId 任一为空即解绑（子代理继承总控/任务会话模型）。 */
    subagentModelConfigId?: string;
    subagentModelId?: string;
  }) =>
    request<SettingsInfo>('PUT', '/settings', body),

  // ---------- 联网搜索（WebSearch） ----------
  getWebSearchConfig: () => request<WebSearchConfigView>('GET', '/web-search/config'),
  putWebSearchConfig: (body: WebSearchConfigUpdate) => request<WebSearchConfigView>('PUT', '/web-search/config', body),
  testWebSearch: (body?: { query?: string }) => request<WebSearchTestResult>('POST', '/web-search/test', body ?? {}),
  /** 各搜索引擎的启用状态、熔断与最近调用统计。 */
  getWebSearchEngines: () => request<WebSearchEnginesResponse>('GET', '/web-search/engines'),

  // ---------- 统一知识库（Knowledge：web 搜索 / 文件 / 手工） ----------
  /** 知识文档列表：query 全文匹配（覆盖正文）、sourceType / status 过滤、limit/offset 分页。 */
  listKnowledge: (
    params: { query?: string; sourceType?: string; status?: string; limit?: number; offset?: number } = {},
  ) =>
    request<KnowledgeListResponse>(
      'GET',
      `/knowledge${qs({
        query: params.query,
        sourceType: params.sourceType,
        status: params.status,
        limit: params.limit === undefined ? undefined : String(params.limit),
        offset: params.offset === undefined ? undefined : String(params.offset),
      })}`,
    ),
  /** 知识文档详情（含正文切片）；传 offset/length 可读取指定分片（缺省前 4000 字，单次上限 20000）。 */
  getKnowledgeDocument: (id: string, opts: { offset?: number; length?: number } = {}) =>
    request<KnowledgeDocumentDetailResponse>(
      'GET',
      `/knowledge/${enc(id)}${qs({
        offset: opts.offset === undefined ? undefined : String(opts.offset),
        length: opts.length === undefined ? undefined : String(opts.length),
      })}`,
    ),
  /** 新建手动笔记（manual 来源）：标题可选，正文必填。 */
  addKnowledgeNote: (body: { title?: string; content: string }) =>
    request<{ document: KnowledgeDocumentSummary }>('POST', '/knowledge', body),
  /** 把对话里的文本附件沉淀为知识库（file 来源）；重复沉淀复用同一文档并刷新正文。 */
  depositKnowledgeFromAttachment: (attachmentId: string) =>
    request<{ document: KnowledgeDocumentSummary; created: boolean }>('POST', '/knowledge/from-attachment', {
      attachmentId,
    }),
  /** 复核文档（web 来源重新检查链接可用性与内容变化；文件/手工来源只刷新校验时间）。 */
  revalidateKnowledge: (id: string) =>
    request<KnowledgeDocumentDetailResponse>('POST', `/knowledge/${enc(id)}/revalidate`, {}),
  /** 标记文档为有效 / 手动失效。 */
  setKnowledgeStatus: (id: string, status: 'valid' | 'manual_invalid') =>
    request<KnowledgeDocumentDetailResponse>('POST', `/knowledge/${enc(id)}/status`, { status }),
  /** 删除文档（含正文文件与查询关联）。 */
  deleteKnowledge: (id: string) => request<{ deleted: boolean }>('DELETE', `/knowledge/${enc(id)}`),

  getWorktrees: () => request<{ worktrees: WorktreeRecord[] }>('GET', '/worktrees'),
  getWorktreeSizes: () => request<{ sizes: Record<string, number> }>('GET', '/worktrees/sizes'),
  getWorktree: (id: string) => request<{ worktree: WorktreeRecord }>('GET', `/worktrees/${enc(id)}`),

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
  updateCodeGraphConfig: (body: { workspaceId?: string; enabled?: boolean; indexDir?: string }) =>
    request<CodeGraphStatus>('POST', '/code-index/config', body),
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
};
