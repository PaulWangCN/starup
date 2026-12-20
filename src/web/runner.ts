/**
 * Web 会话运行器：会话/任务的创建与编排、消息持久化、SSE 事件、单会话串行执行、工具调用循环。
 *
 * 设计要点：
 * - 每个会话同一时刻最多一个 run；不同会话互不影响。
 * - run 的输出事件带递增 seq，保存在内存环形缓冲（每会话最近 4000 条）供 SSE 重放。
 * - 执行模式恒为「全自动」：内置工具与 MCP 工具自动执行；Git 命令不设禁止清单（由系统提示词约束使用场景）。
 * - 会话/任务是同一张 sessions 表：任务额外带 taskStatus；消息只存在 messages 表。
 */
import * as fs from 'fs';
import { randomUUID } from 'crypto';
import { WebStore } from './store';
import {
  Agent,
  Board,
  BoardStage,
  BadRequestError,
  ConflictError,
  HttpError,
  LiveState,
  LiveToolCall,
  NotFoundError,
  PlanStatus,
  PlanStep,
  PauseKind,
  RunEndStatus,
  SessionKind,
  SessionEvent,
  SessionRow,
  Skill,
  TaskArtifact,
  TaskHistoryEntry,
  TaskPlan,
  TaskRun,
  TaskStageInfo,
  TaskStatus,
  ToolInfo,
  UiMessage,
  UiToolCall,
  WorkflowSummary,
  WorkflowView,
  WorktreeInfo,
} from './types';
import { McpManager } from './mcp';
import { LLMService } from '../core/llm/LLMService';
import { listSkills, assignedEffectiveSkills, formatSkillDirectory } from './skills';
import {
  builtinToolDefs,
  executeBuiltinTool,
  FunctionToolDef,
  isBuiltinToolName,
  workflowToolDefs,
  WorkflowToolMode,
  WorkflowToolRuntime,
} from './tools';
import { resolveEffectiveModel, EffectiveModel } from './providers';
import { currentBranch, diffText, getGitInfo, statusShort } from './git';
import {
  cleanupWorktree,
  commitSessionChanges,
  ensureDefaultWorkspace,
  mergeSessionWorktree,
  provisionWorktree,
  sessionGitStatus,
  worktreeInfo,
} from './workspaces';

// ------------------------------------------------------------------ 类型

/** 对前端提供的会话形状（合同 Session）。 */
export interface SessionDetail {
  id: string;
  kind: SessionKind;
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
  model: { configId: string; configName: string; model: string; source: 'session' | 'agent' | 'global' } | null;
  boardId: string | null;
  autoFlow: boolean;
  parentTaskId: string | null;
  planStepId: string | null;
  /** 归档时间戳；未归档为 null。归档只隐藏会话，不删除消息与执行目录。 */
  archivedAt: number | null;
  task: TaskStageInfo | null;
  workflow: WorkflowSummary | null;
  running: boolean;
  createdAt: number;
  updatedAt: number;
  lastMessageAt: number;
}

export interface WorkflowRunInfo {
  mode: WorkflowToolMode;
  taskId: string;
  stageId: string | null;
  stepId: string | null;
}

export interface WorkflowTurnResult {
  status: RunEndStatus;
  error?: string;
}

export interface WorkflowHookContext {
  taskId: string;
  runId: string;
  agentId: string;
  stageId: string | null;
  stepId: string | null;
}

export interface WorkflowHooks {
  submitPlan(ctx: WorkflowHookContext, args: any): { success: boolean; result?: string; error?: string };
  reportReview(ctx: WorkflowHookContext, args: any): { success: boolean; result?: string; error?: string };
  saveArtifact(ctx: WorkflowHookContext, args: any): { success: boolean; result?: string; error?: string };
}

interface RunState {
  runId: string;
  controller: AbortController;
  stopRequested: boolean;
  done: Promise<void>;
  resolveDone: () => void;
  outcome: Promise<WorkflowTurnResult>;
  resolveOutcome: (result: WorkflowTurnResult) => void;
  workflow?: WorkflowRunInfo;
  /** 本轮已成功提交计划/验收结论；执行循环会在收尾工具调用后立即结束。 */
  terminalToolSuccess: boolean;
}

interface EventLog {
  seq: number;
  events: SessionEvent[];
  listeners: Set<(ev: SessionEvent) => void>;
}

interface Toolset {
  defs: FunctionToolDef[];
  mcpMap: Map<string, { serverId: string; toolName: string }>;
  skills: Skill[];
  workflow: WorkflowToolRuntime | null;
}

export type SessionInvalidator = (entity: 'sessions' | 'tasks' | 'skills', id?: string) => void;

const EVENT_BUFFER_LIMIT = 4000;
const MAX_ITERATIONS = 24;
const MAX_MESSAGE_CHARS = 200000;
const MAX_TITLE_CHARS = 200;
export const WEB_EXECUTION_MODE_NOTE = '执行模式：全自动 · Git 无禁止操作 · 仅消息触发 AI';

// ------------------------------------------------------------------ 工具函数

function errText(e: any): string {
  if (e === null || e === undefined) return '未知错误';
  if (typeof e === 'string') return e;
  if (typeof e.message === 'string' && e.message) return e.message;
  try {
    return JSON.stringify(e);
  } catch {
    return String(e);
  }
}

function abortError(): Error {
  const e = new Error('已停止生成');
  e.name = 'AbortError';
  return e;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function raceWithAbort<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(abortError());
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      signal.removeEventListener('abort', onAbort);
      reject(abortError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
    p.then(
      (v) => {
        signal.removeEventListener('abort', onAbort);
        resolve(v);
      },
      (e) => {
        signal.removeEventListener('abort', onAbort);
        reject(e);
      }
    );
  });
}

function hintForModelError(raw: string): string {
  const hints: string[] = [];
  if (/\b401\b|unauthori[sz]ed|invalid.*api.?key|authentication/i.test(raw)) {
    hints.push('请到「模型」页检查该配置的 API Key 是否正确、是否已过期。');
  }
  if (/\b403\b|forbidden|entitlement|not subscribed|permission/i.test(raw)) {
    hints.push('请确认该 API Key 对应的账号已开通此模型/订阅权益。');
  }
  if (/\b404\b|not found|model.*(not exist|does not exist)/i.test(raw)) {
    hints.push('请检查模型 ID 是否填写正确，以及服务地址（Base URL）是否匹配该厂家。');
  }
  if (/\b429\b|rate.?limit|insufficient|quota|balance/i.test(raw)) {
    hints.push('可能是请求过于频繁、并发受限或账户余额/额度不足，请稍后重试。');
  }
  if (/timeout|timed out|ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND|getaddrinfo|network|socket hang up/i.test(raw)) {
    hints.push('网络请求失败或超时，请检查本机网络、代理或厂家服务状态后重试。');
  }
  return hints.length ? `${raw}\n\n提示：${hints.join(' ')}` : raw;
}

/** 看板卡片 / 会话详情共用的工作流摘要（不创建隐藏会话，纯读取）。 */
export function summarizeWorkflow(store: WebStore, taskId: string): WorkflowSummary | null {
  const plan = store.getTaskPlan(taskId);
  if (!plan) return null;
  const steps = store.listPlanSteps(taskId);
  const active = steps.find((s) => s.status === 'running');
  return {
    status: plan.status as PlanStatus,
    pauseReason: plan.pauseReason,
    pauseKind: plan.pauseKind as PauseKind | null,
    error: plan.error,
    stepsTotal: steps.length,
    stepsCompleted: steps.filter((s) => s.status === 'completed' || s.status === 'skipped').length,
    stepsFailed: steps.filter((s) => s.status === 'failed' || s.status === 'blocked').length,
    activeStepTitle: active?.title ?? null,
    runCount: plan.runCount,
  };
}

// ------------------------------------------------------------------ Runner

export class WebRunner {
  private store: WebStore;
  private mcp: McpManager;
  private onInvalidate?: SessionInvalidator;

  private runs = new Map<string, RunState>();
  private live = new Map<string, LiveState>();
  private logs = new Map<string, EventLog>();

  /** 任务编排器注入的钩子；未注入时任务对话仍可正常使用，但不暴露编排工具。 */
  workflowHooks: WorkflowHooks | null = null;
  /** 任务阶段被用户手动调整（拖动、改状态接口）后的回调。 */
  onTaskStageChanged?: (taskId: string, fromStatus: string | null, toStatus: string, row: SessionRow) => void;
  /** 启用了 autoFlow 的任务创建完成后触发（异步启动规划，不阻塞创建接口）。 */
  onAutoFlowTask?: (taskId: string) => void;
  /** 任务自动流程运行中时，对话消息需要等待/暂停，避免两个 Agent 同时改同一工作目录。 */
  isTaskBusy?: (taskId: string) => boolean;

  constructor(store: WebStore, mcp: McpManager, onInvalidate?: SessionInvalidator) {
    this.store = store;
    this.mcp = mcp;
    this.onInvalidate = onInvalidate;
  }

  notify(entity: 'sessions' | 'tasks', id?: string): void {
    this.invalidate(entity, id);
  }

  // ---------------------------------------------------------------- 事件缓冲

  private log(sessionId: string): EventLog {
    let l = this.logs.get(sessionId);
    if (!l) {
      l = { seq: 0, events: [], listeners: new Set() };
      this.logs.set(sessionId, l);
    }
    return l;
  }

  private emit(sessionId: string, payload: any): void {
    const log = this.log(sessionId);
    log.seq += 1;
    const ev = { ...payload, seq: log.seq } as SessionEvent;
    log.events.push(ev);
    if (log.events.length > EVENT_BUFFER_LIMIT) {
      log.events.splice(0, log.events.length - EVENT_BUFFER_LIMIT);
    }
    for (const listener of [...log.listeners]) {
      try {
        listener(ev);
      } catch {
        /* 单个订阅者失败不影响其他订阅者 */
      }
    }
  }

  /** 订阅某会话的事件流。先按 after 重放缓冲；若 after 过期或超前则立即发 resync。返回取消订阅函数。 */
  subscribeEvents(sessionId: string, after: number, send: (ev: SessionEvent) => void): () => void {
    const log = this.log(sessionId);
    let resync = false;
    if (!Number.isFinite(after) || after < 0 || after > log.seq) {
      resync = true;
    } else if (after < log.seq) {
      const first = log.events[0];
      if (!first || after < first.seq - 1) resync = true;
    }
    if (resync) {
      try {
        send({ type: 'resync', seq: log.seq });
      } catch {
        /* ignore */
      }
    } else {
      for (const ev of log.events) {
        if (ev.seq > after) {
          try {
            send(ev);
          } catch {
            return () => undefined;
          }
        }
      }
    }
    log.listeners.add(send);
    return () => {
      log.listeners.delete(send);
    };
  }

  private invalidate(entity: 'sessions' | 'tasks', id?: string): void {
    try {
      this.onInvalidate?.(entity, id);
    } catch {
      /* ignore */
    }
  }

  // ---------------------------------------------------------------- 模型/视图

  private resolveModelOrThrow(row: SessionRow): EffectiveModel {
    const model = resolveEffectiveModel(this.store, row);
    if (!model) {
      throw new BadRequestError('尚未配置可用的模型：请先前往「模型」页添加并激活一个模型配置（需填写有效的 API Key 与模型 ID）');
    }
    return model;
  }

  private async resolveLiveBranch(row: SessionRow): Promise<string | null> {
    try {
      if (row.cwd && fs.existsSync(row.cwd)) {
        const b = await currentBranch(row.cwd);
        if (b) return b;
      }
    } catch {
      /* ignore */
    }
    return row.branch;
  }

  /** 组装合同形状的会话视图（含实时 worktree 信息）。 */
  async sessionDetail(row: SessionRow): Promise<SessionDetail> {
    const ws = this.store.getWorkspaceRow(row.workspaceId);
    let worktree: WorktreeInfo | null = null;
    if (row.worktreeId) {
      const rec = this.store.getWorktreeRecord(row.worktreeId);
      if (rec) worktree = await worktreeInfo(rec, false);
    }
    const model = resolveEffectiveModel(this.store, row);
    const branch = row.gitMode === 'worktree' ? worktree?.branch ?? row.branch : await this.resolveLiveBranch(row);
    const prevModel: EffectiveModel | null = model;
    let task: TaskStageInfo | null = null;
    if (row.kind === 'task' && row.taskStatus) {
      const board = row.boardId ? this.store.getBoardRow(row.boardId) : null;
      const stage = board?.stages.find((s) => s.id === row.taskStatus);
      task = {
        status: row.taskStatus,
        order: row.taskOrder ?? 0,
        statusChangedAt: row.statusChangedAt ?? row.createdAt,
        name: stage?.name ?? row.taskStatus,
        color: stage?.color ?? '#6b7280',
        kind: stage?.kind ?? 'custom',
      };
    }
    return {
      id: row.id,
      kind: row.kind,
      title: row.title,
      description: row.description,
      workspaceId: row.workspaceId,
      workspaceName: ws?.name ?? row.workspacePath,
      workspacePath: row.workspacePath,
      agentId: row.agentId,
      agentName: row.agentName,
      agentIcon: row.agentIcon,
      agentColor: row.agentColor,
      cwd: row.cwd,
      isolation: row.isolation,
      gitMode: row.gitMode,
      branch,
      baseBranch: row.gitMode === 'worktree' ? worktree?.baseBranch ?? row.baseBranch : row.baseBranch,
      worktree,
      modelOverride:
        row.modelConfigId && row.modelId ? { configId: row.modelConfigId, model: row.modelId } : null,
      model: prevModel
        ? { configId: prevModel.record.id, configName: prevModel.configName, model: prevModel.model, source: prevModel.source }
        : null,
      boardId: row.boardId,
      autoFlow: row.autoFlow,
      parentTaskId: row.parentTaskId,
      planStepId: row.planStepId,
      archivedAt: row.archivedAt ?? null,
      task,
      workflow: row.kind === 'task' ? summarizeWorkflow(this.store, row.id) : null,
      running: this.runs.has(row.id),
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      lastMessageAt: row.lastMessageAt,
    };
  }

  async getSession(id: string): Promise<SessionDetail> {
    const row = this.store.getSessionRow(id);
    if (!row) throw new NotFoundError('会话不存在');
    return this.sessionDetail(row);
  }

  async listSessions(
    kind?: SessionKind,
    workspaceId?: string,
    opts: { includeArchived?: boolean } = {}
  ): Promise<SessionDetail[]> {
    const rows = this.store.listSessionRows(kind, workspaceId);
    const out: SessionDetail[] = [];
    for (const row of rows) {
      // 隐藏的工作流步骤会话不作为普通对话展示；只有显式指定 kind='step' 时才返回
      if (!kind && row.kind === 'step') continue;
      if (!opts.includeArchived && row.archivedAt !== null) continue;
      out.push(await this.sessionDetail(row));
    }
    return out;
  }

  async listTasks(): Promise<SessionDetail[]> {
    // 看板是任务的主视图：归档只影响对话侧栏，任务仍应留在看板上
    return this.listSessions('task', undefined, { includeArchived: true });
  }

  async archiveSession(id: string): Promise<SessionDetail> {
    const row = this.store.getSessionRow(id);
    if (!row || row.kind === 'step') throw new NotFoundError('会话不存在');
    if (row.kind === 'task' && this.isTaskBusy?.(id)) {
      throw new ConflictError('任务正在自动流转中，请先暂停或完成后才能归档');
    }
    if (row.archivedAt === null) {
      this.store.setSessionArchived(id, Date.now());
      this.invalidate('sessions', id);
      if (row.kind === 'task') this.invalidate('tasks', id);
    }
    return this.sessionDetail(this.store.getSessionRow(id) as SessionRow);
  }

  async restoreSession(id: string): Promise<SessionDetail> {
    const row = this.store.getSessionRow(id);
    if (!row || row.kind === 'step') throw new NotFoundError('会话不存在');
    if (row.archivedAt !== null) {
      this.store.setSessionArchived(id, null);
      this.invalidate('sessions', id);
      if (row.kind === 'task') this.invalidate('tasks', id);
    }
    return this.sessionDetail(this.store.getSessionRow(id) as SessionRow);
  }

  async getTaskHistory(id: string): Promise<TaskHistoryEntry[]> {
    const row = this.store.getSessionRow(id);
    if (!row || row.kind !== 'task') throw new NotFoundError('任务不存在');
    return this.store.listTaskHistory(id);
  }

  // ---------------------------------------------------------------- 会话创建

  private async resolveAgentForNewSession(agentId: unknown): Promise<Agent> {
    const id = typeof agentId === 'string' ? agentId.trim() : '';
    if (!id) throw new BadRequestError('请选择一个 Agent');
    const agent = this.store.getAgentRow(id);
    if (!agent) throw new BadRequestError('所选 Agent 不存在');
    if (!agent.enabled) throw new BadRequestError('该 Agent 已停用，不能用于创建新会话；请先启用它或选择其他 Agent');
    return agent;
  }

  private async createSessionRow(
    kind: 'chat' | 'task',
    opts: {
      workspaceId: unknown;
      agentId: unknown;
      title: unknown;
      description?: unknown;
      isolation?: unknown;
      boardId?: unknown;
      autoFlow?: unknown;
    }
  ): Promise<SessionRow> {
    let workspaceId = typeof opts.workspaceId === 'string' ? opts.workspaceId.trim() : '';
    // 未指定工作区时统一归入默认工作区（由系统自动创建或用户在设置中指定）
    if (!workspaceId) workspaceId = ensureDefaultWorkspace(this.store).id;
    const ws = this.store.getWorkspaceRow(workspaceId);
    if (!ws) throw new BadRequestError('所选工作区不存在');
    if (!fs.existsSync(ws.path)) throw new BadRequestError(`工作区目录不存在：${ws.path}`);
    const agent = await this.resolveAgentForNewSession(opts.agentId);

    const defaultTitle = kind === 'chat' ? '新对话' : '未命名任务';
    let title = typeof opts.title === 'string' ? opts.title.trim() : '';
    if (!title) title = defaultTitle;
    if (title.length > MAX_TITLE_CHARS) throw new BadRequestError(`标题过长（最多 ${MAX_TITLE_CHARS} 字符）`);
    const description = typeof opts.description === 'string' ? opts.description : '';
    if (description.length > MAX_MESSAGE_CHARS) throw new BadRequestError('描述过长');

    let board: Board | null = null;
    let initialTaskStatus = 'discussion';
    let autoFlow = false;
    if (kind === 'task') {
      const boards = this.store.listBoardRows();
      if (boards.length === 0) throw new BadRequestError('尚未配置任何看板，请先在「看板」中创建或启用默认看板');
      if (opts.boardId !== undefined && opts.boardId !== null && opts.boardId !== '') {
        if (typeof opts.boardId !== 'string') throw new BadRequestError('boardId 必须是字符串');
        board = this.store.getBoardRow(opts.boardId.trim());
        if (!board) throw new BadRequestError('所选看板不存在');
      } else {
        board = boards.find((b) => b.isDefault) ?? boards[0];
      }
      if (!board.stages || board.stages.length === 0) throw new BadRequestError(`看板「${board.name}」尚未配置阶段`);
      if (!board.agentIds.includes(agent.id)) {
        throw new BadRequestError(`所选 Agent「${agent.name}」不在看板「${board.name}」的可用 Agent 列表中`);
      }
      initialTaskStatus = board.stages[0].id;
      autoFlow = opts.autoFlow === undefined || opts.autoFlow === null ? !!board.autoFlow : !!opts.autoFlow;
    }

    const wantIsolation = opts.isolation === undefined || opts.isolation === null ? true : !!opts.isolation;
    const git = await getGitInfo(ws.path, ws.baseBranch || null);
    const canWorktree = git.isRepo && git.hasCommits && !!git.effectiveBaseBranch && !!git.repoRoot;
    if (wantIsolation && !canWorktree) {
      throw new BadRequestError('该工作区不是 Git 仓库或尚无提交，只能直接运行');
    }

    const id = randomUUID();
    const now = Date.now();
    let cwd = ws.path;
    let gitMode: 'worktree' | 'direct' = 'direct';
    let branch: string | null = git.currentBranch ?? null;
    let baseBranch: string | null = git.effectiveBaseBranch ?? null;
    let worktreeId: string | null = null;

    if (wantIsolation && canWorktree) {
      const rec = await provisionWorktree(this.store, {
        sessionId: id,
        workspaceId: ws.id,
        repoRoot: git.repoRoot as string,
        baseBranch: git.effectiveBaseBranch as string,
        title,
      });
      gitMode = 'worktree';
      cwd = rec.path;
      branch = rec.branch;
      baseBranch = rec.baseBranch;
      worktreeId = rec.id;
    }

    const row: SessionRow = {
      id,
      kind,
      title,
      description,
      workspaceId: ws.id,
      workspacePath: ws.path,
      agentId: agent.id,
      agentName: agent.name,
      agentIcon: agent.icon,
      agentColor: agent.color,
      cwd,
      isolation: wantIsolation,
      gitMode,
      branch,
      baseBranch,
      worktreeId,
      modelConfigId: null,
      modelId: null,
      taskStatus: null,
      taskOrder: null,
      statusChangedAt: null,
      boardId: board?.id ?? null,
      autoFlow,
      parentTaskId: null,
      planStepId: null,
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
      lastMessageAt: now,
    };

    try {
      if (kind === 'task') {
        const order = this.store.nextTaskOrder(initialTaskStatus);
        row.taskStatus = initialTaskStatus;
        row.taskOrder = order;
        row.statusChangedAt = now;
        this.store.createTask(row, now);
      } else {
        this.store.insertSession(row);
      }
    } catch (e) {
      if (worktreeId) {
        try {
          await cleanupWorktree(this.store, worktreeId, { force: true, deleteBranch: true });
        } catch {
          /* 保留原始错误 */
        }
      }
      throw e;
    }
    const saved = this.store.getSessionRow(id);
    if (!saved) throw new HttpError(500, '创建会话后读取失败');
    return saved;
  }

  /** 新建普通对话会话（kind='chat'）。 */
  async createChatSession(body: any): Promise<SessionDetail> {
    const row = await this.createSessionRow('chat', {
      workspaceId: body?.workspaceId,
      agentId: body?.agentId,
      title: body?.title,
      isolation: body?.isolation,
    });
    this.invalidate('sessions', row.id);
    return this.sessionDetail(row);
  }

  /** 创建看板任务：描述非空时立即作为首条用户消息发起运行。 */
  async createTask(body: any): Promise<{ task: SessionDetail; runId: string | null; message?: UiMessage }> {
    const title = typeof body?.title === 'string' ? body.title.trim() : '';
    if (!title) throw new BadRequestError('请填写任务标题');
    if (title.length > MAX_TITLE_CHARS) throw new BadRequestError(`标题过长（最多 ${MAX_TITLE_CHARS} 字符）`);
    const description = typeof body?.description === 'string' ? body.description : '';
    if (description.trim()) {
      // 尽早校验模型，避免创建出无法执行的任务
      const agent = await this.resolveAgentForNewSession(body?.agentId);
      if (!resolveEffectiveModel(this.store, { modelConfigId: null, modelId: null, agentId: agent.id })) {
        throw new BadRequestError('尚未配置可用的模型：请先前往「模型」页添加并激活一个模型配置');
      }
    }
    const row = await this.createSessionRow('task', {
      workspaceId: body?.workspaceId,
      agentId: body?.agentId,
      title,
      description,
      isolation: body?.isolation,
      boardId: body?.boardId,
      autoFlow: body?.autoFlow,
    });
    this.invalidate('tasks', row.id);
    this.invalidate('sessions', row.id);
    if (row.autoFlow) {
      let message: UiMessage | undefined;
      if (description.trim()) {
        message = this.store.addMessage(row.id, { role: 'user', content: description });
      }
      // 异步启动自动流程，让创建接口立即返回并在看板/对话页展示任务
      setImmediate(() => {
        try {
          this.onAutoFlowTask?.(row.id);
        } catch {
          /* 编排错误由编排器写入工作流状态 */
        }
      });
      const view = await this.sessionDetail(this.store.getSessionRow(row.id) as SessionRow);
      return { task: view, runId: null, message };
    }
    if (description.trim()) {
      const sent = await this.sendMessage(row.id, description);
      const view = await this.sessionDetail(this.store.getSessionRow(row.id) as SessionRow);
      return { task: view, runId: sent.runId, message: sent.message };
    }
    return { task: await this.sessionDetail(row), runId: null };
  }

  async updateTask(id: string, body: any): Promise<SessionDetail> {
    const row = this.store.getSessionRow(id);
    if (!row || row.kind !== 'task') throw new NotFoundError('任务不存在');
    const patch: { title?: string; description?: string; status?: TaskStatus; order?: number } = {};
    if (body?.title !== undefined) {
      const title = typeof body.title === 'string' ? body.title.trim() : '';
      if (!title) throw new BadRequestError('任务标题不能为空');
      if (title.length > MAX_TITLE_CHARS) throw new BadRequestError(`标题过长（最多 ${MAX_TITLE_CHARS} 字符）`);
      patch.title = title;
    }
    if (body?.description !== undefined) {
      if (typeof body.description !== 'string') throw new BadRequestError('description 必须是字符串');
      if (body.description.length > MAX_MESSAGE_CHARS) throw new BadRequestError('描述过长');
      patch.description = body.description;
    }
    if (body?.status !== undefined) {
      const board = row.boardId ? this.store.getBoardRow(row.boardId) : null;
      const allowed = board?.stages.map((s) => s.id) ?? [];
      if (typeof body.status !== 'string' || !allowed.includes(body.status)) {
        throw new BadRequestError(
          `非法的任务阶段：${String(body.status)}${allowed.length ? `（该看板可用阶段：${allowed.join('、')}）` : '（任务所属看板不存在）'}`
        );
      }
      patch.status = body.status as TaskStatus;
    }
    if (body?.order !== undefined) {
      if (typeof body.order !== 'number' || !Number.isFinite(body.order)) {
        throw new BadRequestError('order 必须是有限数字');
      }
      patch.order = body.order;
    }
    let next = row;
    if (Object.keys(patch).length > 0) {
      const updated = this.store.updateTask(id, patch);
      if (!updated) throw new NotFoundError('任务不存在');
      next = this.store.getSessionRow(id) ?? updated;
    }
    this.invalidate('tasks', id);
    this.invalidate('sessions', id);
    if (patch.status !== undefined && next.taskStatus !== row.taskStatus) {
      try {
        this.onTaskStageChanged?.(id, row.taskStatus, next.taskStatus as string, next);
      } catch {
        /* 编排器回调失败不应让状态修改失败 */
      }
    }
    return this.sessionDetail(next);
  }

  async updateSessionTitle(id: string, body: any): Promise<SessionDetail> {
    const row = this.store.getSessionRow(id);
    if (!row) throw new NotFoundError('会话不存在');
    const title = typeof body?.title === 'string' ? body.title.trim() : '';
    if (!title) throw new BadRequestError('标题不能为空');
    if (title.length > MAX_TITLE_CHARS) throw new BadRequestError(`标题过长（最多 ${MAX_TITLE_CHARS} 字符）`);
    this.store.updateSession(id, { title, updatedAt: Date.now() });
    const next = this.store.getSessionRow(id) as SessionRow;
    this.invalidate('sessions', id);
    if (next.kind === 'task') this.invalidate('tasks', id);
    return this.sessionDetail(next);
  }

  async setSessionModel(id: string, body: any): Promise<SessionDetail> {
    const row = this.store.getSessionRow(id);
    if (!row) throw new NotFoundError('会话不存在');
    const configId = body?.configId ?? null;
    const modelId = body?.model ?? null;
    if (configId === null && modelId === null) {
      this.store.updateSession(id, { modelConfigId: null, modelId: null, updatedAt: Date.now() });
    } else {
      if (typeof configId !== 'string' || !configId.trim()) {
        throw new BadRequestError('configId 与 model 必须同时提供，或同时为 null（清除覆盖）');
      }
      if (typeof modelId !== 'string' || !modelId.trim()) {
        throw new BadRequestError('model 不能为空');
      }
      if (!this.store.getProviderRecord(configId.trim())) throw new BadRequestError('所选模型配置不存在');
      this.store.updateSession(id, {
        modelConfigId: configId.trim(),
        modelId: modelId.trim(),
        updatedAt: Date.now(),
      });
    }
    const next = this.store.getSessionRow(id) as SessionRow;
    this.invalidate('sessions', id);
    if (next.kind === 'task') this.invalidate('tasks', id);
    return this.sessionDetail(next);
  }

  // ---------------------------------------------------------------- 删除会话

  async deleteSession(id: string): Promise<{ ok: true; worktreeKept: boolean; message: string }> {
    const row = this.store.getSessionRow(id);
    if (!row) throw new NotFoundError('会话不存在');
    const run = this.runs.get(id);
    if (run) {
      run.stopRequested = true;
      if (!run.controller.signal.aborted) run.controller.abort();
      await Promise.race([run.done, delay(8000)]);
    }
    // 重新读取，避免等待期间状态变化；若 run 仍未退出，则拒绝删除以免产生写入竞态
    if (this.runs.has(id)) {
      throw new ConflictError('会话仍在停止中，请稍候再试');
    }
    const worktreeRec = row.worktreeId ? this.store.getWorktreeRecord(row.worktreeId) : null;
    const hadWorktree = !!worktreeRec;
    this.store.deleteSession(id);
    this.logs.delete(id);
    this.live.delete(id);
    this.invalidate('sessions', id);
    if (row.kind === 'task') this.invalidate('tasks', id);
    const message = hadWorktree
      ? '会话已从 StarUp 删除。磁盘目录、worktree 与分支均未改动；可在「设置 → 受管 Worktree」中查看并清理。'
      : '会话已从 StarUp 删除。磁盘文件未做任何改动。';
    return { ok: true, worktreeKept: hadWorktree, message };
  }

  // ---------------------------------------------------------------- 消息与运行

  private beginRun(row: SessionRow, runId: string, messageId: string, workflow?: WorkflowRunInfo): number {
    const controller = new AbortController();
    let resolveDone!: () => void;
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });
    let resolveOutcome!: (r: WorkflowTurnResult) => void;
    const outcome = new Promise<WorkflowTurnResult>((resolve) => {
      resolveOutcome = resolve;
    });
    const run: RunState = {
      runId,
      controller,
      stopRequested: false,
      done,
      resolveDone,
      outcome,
      resolveOutcome,
      workflow,
      terminalToolSuccess: false,
    };
    this.runs.set(row.id, run);
    this.store.updateSession(row.id, { updatedAt: Date.now() });
    this.emit(row.id, { type: 'run_start', runId, startedAt: Date.now(), messageId });
    const seq = this.log(row.id).seq;
    this.invalidate('sessions', row.id);
    if (row.kind === 'task') this.invalidate('tasks', row.id);
    // 推迟到下一个事件循环再开始执行：让 HTTP 响应先拿到 eventSeq，客户端用该序号订阅不会漏掉事件
    setImmediate(() => {
      void this.executeRun(row.id, run);
    });
    return seq;
  }

  /**
   * 为任务自动流程创建隐藏的步骤子会话（kind='step'）。与任务共享工作目录 / worktree，不出现在对话侧栏。
   * 子会话模型留空以继承其执行 Agent 的模型配置。
   */
  async createWorkflowSession(
    taskRow: SessionRow,
    opts: { agentId: unknown; title: unknown; description?: unknown; planStepId?: string | null }
  ): Promise<SessionRow> {
    if (taskRow.kind !== 'task') throw new BadRequestError('只有任务会话可以创建流程子会话');
    const agent = await this.resolveAgentForNewSession(opts.agentId);
    let title = typeof opts.title === 'string' ? opts.title.trim() : '';
    if (!title) title = '流程会话';
    if (title.length > MAX_TITLE_CHARS) title = title.slice(0, MAX_TITLE_CHARS);
    const description = typeof opts.description === 'string' ? opts.description.slice(0, MAX_MESSAGE_CHARS) : '';
    const now = Date.now();
    const id = randomUUID();
    const row: SessionRow = {
      id,
      kind: 'step',
      title,
      description,
      workspaceId: taskRow.workspaceId,
      workspacePath: taskRow.workspacePath,
      agentId: agent.id,
      agentName: agent.name,
      agentIcon: agent.icon,
      agentColor: agent.color,
      cwd: taskRow.cwd,
      isolation: taskRow.isolation,
      gitMode: taskRow.gitMode,
      branch: taskRow.branch,
      baseBranch: taskRow.baseBranch,
      worktreeId: taskRow.worktreeId,
      modelConfigId: null,
      modelId: null,
      taskStatus: taskRow.taskStatus,
      taskOrder: null,
      statusChangedAt: now,
      boardId: taskRow.boardId,
      autoFlow: false,
      parentTaskId: taskRow.id,
      planStepId: opts.planStepId ?? null,
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
      lastMessageAt: now,
    };
    try {
      this.store.insertSession(row);
    } catch (e) {
      throw e;
    }
    const saved = this.store.getSessionRow(id);
    if (!saved) throw new HttpError(500, '创建流程子会话失败');
    return saved;
  }

  /**
   * 编排器专用：向隐藏子会话追加一条用户消息并启动运行，返回可等待本轮结束的结果。
   * 不经过 sendMessage 的 busy 校验（同一任务由编排器串行调度）。
   */
  async runWorkflowTurn(
    sessionId: string,
    content: string,
    wf: WorkflowRunInfo
  ): Promise<{ runId: string; result: Promise<WorkflowTurnResult> }> {
    const row = this.store.getSessionRow(sessionId);
    if (!row) throw new NotFoundError('流程会话不存在');
    if (row.kind !== 'step') throw new BadRequestError('流程运行只能在隐藏步骤会话中进行');
    if (this.runs.has(sessionId)) throw new ConflictError('该流程子会话正在执行');
    const text = content.trim();
    if (!text) throw new BadRequestError('流程消息不能为空');
    if (text.length > MAX_MESSAGE_CHARS) throw new BadRequestError('流程消息过长');
    this.precheckRunnable(row);
    const runId = randomUUID();
    const message = this.store.addMessage(sessionId, { role: 'user', content: text });
    this.beginRun(row, runId, message.id, wf);
    const run = this.runs.get(sessionId);
    if (!run) throw new HttpError(500, '启动流程运行失败');
    return { runId, result: run.outcome };
  }

  private precheckRunnable(row: SessionRow): void {
    if (!row.cwd || !fs.existsSync(row.cwd)) {
      throw new BadRequestError(`会话工作目录不存在：${row.cwd}。请检查工作区或 worktree 目录是否被移动、删除`);
    }
    const agent = this.store.getAgentRow(row.agentId);
    if (!agent) throw new BadRequestError('该会话关联的 Agent 已不存在，无法继续执行');
    if (!agent.enabled) throw new BadRequestError('该 Agent 已停用，无法继续执行；请先在「Agent」页重新启用它');
    this.resolveModelOrThrow(row);
  }

  async sendMessage(
    sessionId: string,
    content: unknown
  ): Promise<{ ok: true; runId: string; message: UiMessage; eventSeq: number }> {
    const row = this.store.getSessionRow(sessionId);
    if (!row) throw new NotFoundError('会话不存在');
    if (this.runs.has(sessionId)) {
      throw new ConflictError('当前会话正在执行，请等待完成或先停止生成');
    }
    if (row.kind === 'task' && this.isTaskBusy?.(row.id)) {
      throw new ConflictError('任务正在自动流转中，请等待当前阶段完成或先暂停工作流，再继续在对话中沟通');
    }
    if (typeof content !== 'string') throw new BadRequestError('消息内容必须是字符串');
    const text = content.trim();
    if (!text) throw new BadRequestError('消息内容不能为空');
    if (text.length > MAX_MESSAGE_CHARS) throw new BadRequestError(`消息内容过长（最多 ${MAX_MESSAGE_CHARS} 字符）`);
    this.precheckRunnable(row);
    if (row.archivedAt !== null) await this.restoreSession(row.id);
    const runId = randomUUID();
    const message = this.store.addMessage(sessionId, { role: 'user', content: text });
    const eventSeq = this.beginRun(row, runId, message.id);
    return { ok: true, runId, message, eventSeq };
  }

  async retryLast(sessionId: string): Promise<{ ok: true; runId: string; eventSeq: number }> {
    const row = this.store.getSessionRow(sessionId);
    if (!row) throw new NotFoundError('会话不存在');
    if (this.runs.has(sessionId)) {
      throw new ConflictError('当前会话正在执行，请等待完成或先停止生成');
    }
    if (row.kind === 'task' && this.isTaskBusy?.(row.id)) {
      throw new ConflictError('任务正在自动流转中，请等待当前阶段完成或先暂停工作流，再继续在对话中沟通');
    }
    let messages = this.store.listMessages(sessionId);
    let lastUser: UiMessage | null = null;
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].role === 'user') {
        lastUser = messages[i];
        break;
      }
    }
    if (!lastUser) throw new BadRequestError('没有可重试的用户消息');
    this.precheckRunnable(row);
    if (row.archivedAt !== null) await this.restoreSession(row.id);
    // 删除末尾的错误气泡（只删 role='error'，不重复插入 user 消息）
    let changed = true;
    while (changed) {
      changed = false;
      const last = messages[messages.length - 1];
      if (last && last.role === 'error') {
        this.store.deleteMessage(sessionId, last.id);
        messages = this.store.listMessages(sessionId);
        changed = true;
      }
    }
    const runId = randomUUID();
    const eventSeq = this.beginRun(row, runId, lastUser.id);
    return { ok: true, runId, eventSeq };
  }

  stopSession(sessionId: string): { ok: true; stopping: boolean } {
    const row = this.store.getSessionRow(sessionId);
    if (!row) throw new NotFoundError('会话不存在');
    const run = this.runs.get(sessionId);
    if (!run) return { ok: true, stopping: false };
    run.stopRequested = true;
    if (!run.controller.signal.aborted) run.controller.abort();
    return { ok: true, stopping: true };
  }

  async getMessagesView(sessionId: string): Promise<{
    messages: UiMessage[];
    live: LiveState | null;
    running: boolean;
    eventSeq: number;
    session: SessionDetail;
  }> {
    const row = this.store.getSessionRow(sessionId);
    if (!row) throw new NotFoundError('会话不存在');
    const live = this.live.get(sessionId);
    return {
      messages: this.store.listMessages(sessionId),
      live: live ? { ...live, toolCalls: live.toolCalls.map((t) => ({ ...t })) } : null,
      running: this.runs.has(sessionId),
      eventSeq: this.log(sessionId).seq,
      session: await this.sessionDetail(row),
    };
  }

  // ---------------------------------------------------------------- 工具

  private async buildToolset(
    row: SessionRow,
    agent: Agent,
    workflow: WorkflowRunInfo | null = null,
    runId = ''
  ): Promise<Toolset> {
    const all = listSkills(this.store);
    const skills = assignedEffectiveSkills(this.store, row.cwd, all, agent.skillIds || []);
    const defs: FunctionToolDef[] = builtinToolDefs(skills);
    let workflowRuntime: WorkflowToolRuntime | null = null;
    if (workflow && this.workflowHooks) {
      const hooks = this.workflowHooks;
      const base: WorkflowHookContext = {
        taskId: workflow.taskId,
        runId,
        agentId: row.agentId,
        stageId: workflow.stageId,
        stepId: workflow.stepId,
      };
      workflowRuntime = {
        ...base,
        mode: workflow.mode,
        submitPlan: (args) => hooks.submitPlan(base, args),
        reportReview: (args) => hooks.reportReview(base, args),
        saveArtifact: (args) => hooks.saveArtifact(base, args),
      };
      defs.push(...workflowToolDefs(workflow.mode));
    }
    const mcpMap = new Map<string, { serverId: string; toolName: string }>();
    const used = new Set<string>(defs.map((d) => d.function.name));
    const runtimes = this.mcp.getEnabledRuntimeTools();
    for (const rt of runtimes) {
      if (!rt.enabled) continue;
      if (!(agent.mcpServerIds || []).includes(rt.serverId)) continue;
      if (!this.mcp.isRunning(rt.serverId)) continue;
      for (const t of rt.tools as ToolInfo[]) {
        const safeTool = String(t.name || '')
          .replace(/[^a-zA-Z0-9_-]/g, '_')
          .slice(0, 40) || 'tool';
        let exposed = (`mcp__${rt.slug}__${safeTool}`).slice(0, 64);
        if (used.has(exposed)) {
          let k = 2;
          const base = exposed.slice(0, 58);
          while (used.has(`${base}_${k}`)) k += 1;
          exposed = `${base}_${k}`;
        }
        used.add(exposed);
        mcpMap.set(exposed, { serverId: rt.serverId, toolName: t.name });
        let params: Record<string, any> = { type: 'object', properties: {} };
        if (t.inputSchema && typeof t.inputSchema === 'object') {
          params = t.inputSchema as Record<string, any>;
        }
        defs.push({
          type: 'function',
          function: {
            name: exposed,
            description: String(t.description || `MCP 工具 ${t.name}（来自 ${rt.slug}）`).slice(0, 1000),
            parameters: params,
          },
        });
      }
    }
    return { defs, mcpMap, skills, workflow: workflowRuntime };
  }

  private async buildSystemPrompt(row: SessionRow, agent: Agent, toolset: Toolset): Promise<string> {
    const liveBranch = await this.resolveLiveBranch(row);
    const worktreeRec = row.worktreeId ? this.store.getWorktreeRecord(row.worktreeId) : null;
    const envLines = [
      `- 当前工作目录（会话 cwd）：${row.cwd}`,
      `- 所属工作区：${row.workspacePath}`,
      `- 当前 Git 分支：${liveBranch || '（非 Git 仓库或未知）'}`,
      `- 隔离方式：${
        row.gitMode === 'worktree' && worktreeRec
          ? `独立 worktree（分支 ${worktreeRec.branch}，基线 ${worktreeRec.baseBranch}）。你对文件的修改请全部留在当前工作目录内；提交更改、合并回基线与清理 worktree 由用户在界面触发。`
          : '直接在工作区目录中运行（没有独立 worktree）。同目录可能同时有其他会话在工作，请避免覆盖无关改动；如需隔离可新建隔离会话。'
      }`,
      `- 操作系统：${process.platform} ${process.arch}`,
      `- 当前时间：${new Date().toLocaleString('zh-CN', { hour12: false })}`,
    ];
    const parts: string[] = [];
    parts.push(
      `你是 StarUp 的 AI 编程与任务助手「${agent.name}」，在用户本机的工作区中工作。请以中文与用户沟通（用户使用其他语言时跟随用户），使用工具真实地读取、修改、运行和验证，而不是凭空描述。`
    );
    parts.push(
      '## 执行模式：全自动\n- 你发起的工具调用会立即被执行，没有人工审批，也没有独立的后台审批队列；不要声称“等待批准”。\n- Git 命令不会被拦截，也不设禁止命令清单：`git push`、`reset --hard`、`clean -f`、`rebase`、`branch -D`、`merge`、`worktree` 等都由你全权决定执行方式。仅在任务需要或用户明确要求时执行，并且执行前先弄清楚可能丢失或影响的内容；任务完成后如实汇报你执行了哪些命令。\n- 不要执行明显会破坏整台电脑的操作（例如强制格式化磁盘、关闭操作系统进程）；工作区内的开发任务不受此限。\n- 修改文件/工作成果后，尽量用命令或测试验证，并在最终答复中简洁地列出改动与验证结果。\n- 不要读取或泄露与本任务无关的密钥、令牌、浏览器凭据等敏感内容。\n- 当前仅在你的回复结束、没有工具调用时，本轮执行才会结束并等待用户的下一条消息。'
    );
    const sp = (agent.systemPrompt || '').trim();
    if (sp) parts.push(`## Agent 系统提示词\n${sp}`);
    parts.push(`## 运行环境\n${envLines.join('\n')}`);
    if (toolset.skills.length > 0) {
      parts.push(
        `## 可用 Skills\n以下 Skills 是预先写好的专业工作说明。在开始相关任务前，请先调用 load_skill 工具读取对应 skillId 的完整说明并遵循它；不要凭名称猜测内容。\n${formatSkillDirectory(toolset.skills)}`
      );
    } else {
      parts.push('## 可用 Skills\n当前没有分配可用的 Skills。若用户提到某个 skill 而这里未列出，说明它未启用或未分配给当前 Agent，请如实告知用户。');
    }
    if (toolset.workflow) {
      const wfTools = toolset.defs.map((d) => d.function.name).filter((n) => ['submit_plan', 'report_review', 'save_artifact'].includes(n));
      parts.push(
        `## 任务协作工作流\n当前是看板任务的自动流程运行（模式：${toolset.workflow.mode}）。可用编排工具：${wfTools.join('、')}。\n- 你是流程中的一个执行角色：规划阶段由总控助手调用 submit_plan 提交可执行步骤；执行阶段按分配到的单个步骤完成工作；验收阶段由验收 Agent 调用 report_review 给出结论。\n- 调用 submit_plan 或 report_review 成功后本轮会立即结束，不要在这些工具之后继续输出或调用其他工具。\n- save_artifact 用于保存值得留存的正式产物，不用于记录临时进度。\n- 不要提交或推送 Git，除非用户明确要求；文件修改留在当前任务工作目录内。\n- 完成时用简洁中文总结做了什么、验证结果与遗留问题。`
      );
    }
    const mcpTools = toolset.defs.filter((d) => d.function.name.startsWith('mcp__')).map((d) => `- ${d.function.name}`);
    const otherTools = toolset.defs.filter((d) => !d.function.name.startsWith('mcp__')).map((d) => `- ${d.function.name}`);
    parts.push(
      `## 可用工具\n内置工具：${otherTools.join('、') || '无'}\n${
        mcpTools.length ? `已接入的 MCP 工具（前缀 mcp__ 的工具来自用户已启用并分配给本 Agent 的 MCP 服务）：\n${mcpTools.join('\n')}` : '本次没有可用的 MCP 工具。'
      }\n\n使用建议：\n- 读文件/搜索优先用 read_file、grep_search、list_dir；修改小段内容用 edit_file，整文件覆写用 write_file。\n- exec_command 是非交互的（stdin 已关闭），适合跑构建、测试、git 等命令；请自行设置合理的 timeout_ms，避免启动不会退出的交互程序或常驻服务。\n- 工具参数必须是合法 JSON。工具失败时先读错误信息再调整，不要无限重复同样的失败调用。`
    );
    return parts.join('\n\n');
  }

  private async executeOneTool(
    row: SessionRow,
    toolCall: { id: string; name: string; arguments: string },
    argText: string,
    toolset: Toolset,
    signal: AbortSignal,
    run?: RunState
  ): Promise<{ success: boolean; result?: string; error?: string }> {
    const name = toolCall.name;
    const target = toolset.mcpMap.get(name);
    // 避免每次工具调用都重建整套内置工具定义；load_skill 仅在当前会话有可用 Skill 时暴露。
    const isBuiltin = !target && isBuiltinToolName(name) && (name !== 'load_skill' || toolset.skills.length > 0);
    if (!target && !isBuiltin) {
      return { success: false, error: `未知工具：${name}（本次会话没有名为该值的工具）` };
    }
    let args: any;
    try {
      args = argText && argText.trim() ? JSON.parse(argText) : {};
    } catch (e) {
      return { success: false, error: `工具参数不是合法的 JSON：${errText(e)}` };
    }
    if (args === null || typeof args !== 'object' || Array.isArray(args)) {
      return { success: false, error: '工具参数必须是一个 JSON 对象' };
    }
    if (signal.aborted) return { success: false, error: '已停止生成' };
    try {
      if (isBuiltin) {
        const result = await executeBuiltinTool(name, args, {
          cwd: row.cwd,
          signal,
          skills: toolset.skills,
          workflow: toolset.workflow ?? undefined,
        });
        if (name === 'load_skill' && result.success && typeof args.skillId === 'string') {
          const skill = toolset.skills.find((s) => s.id === args.skillId);
          if (skill) {
            try {
              this.store.incrementSkillUsage(skill.id);
              this.onInvalidate?.('skills', skill.id);
            } catch {
              // 统计失败不应影响工具结果
            }
          }
        }
        if (result.success && run && (name === 'submit_plan' || name === 'report_review')) {
          run.terminalToolSuccess = true;
        }
        return result;
      }
      if (target) {
        const res = await raceWithAbort(
          this.mcp.callTool(target.serverId, target.toolName, args as Record<string, unknown>),
          signal
        );
        if (res.success) return { success: true, result: res.result ?? '' };
        return { success: false, result: res.result, error: res.error || 'MCP 工具执行失败' };
      }
      return { success: false, error: `未知工具：${name}` };
    } catch (e) {
      if (signal.aborted || (e as any)?.name === 'AbortError') return { success: false, error: '已停止生成' };
      return { success: false, error: `工具执行异常：${errText(e)}` };
    }
  }

  // ---------------------------------------------------------------- 执行循环

  private async executeRun(sessionId: string, run: RunState): Promise<void> {
    let status: RunEndStatus = 'completed';
    let errorText: string | undefined;
    let finalEmitted = false;
    try {
      const row = this.store.getSessionRow(sessionId);
      if (!row) throw new Error('会话不存在');
      const agentRow = this.store.getAgentRow(row.agentId);
      if (!agentRow) throw new Error('该会话关联的 Agent 已不存在');
      if (!agentRow.enabled) throw new Error('该 Agent 已停用，无法继续执行');
      const agent: Agent = agentRow;
      const resolved = this.resolveModelOrThrow(row);
      const provider = resolved.record;

      const llm = new LLMService({
        provider: provider.provider,
        apiKey: provider.apiKey,
        model: resolved.model,
        baseUrl: provider.baseUrl,
        temperature: provider.temperature,
        maxTokens: provider.maxTokens,
        sessionId: row.id,
      });
      const wf: WorkflowRunInfo | null =
        run.workflow ??
        (row.kind === 'task'
          ? { mode: 'chat', taskId: row.id, stageId: row.taskStatus, stepId: null }
          : row.kind === 'step' && row.parentTaskId
          ? { mode: 'step', taskId: row.parentTaskId, stageId: row.taskStatus, stepId: row.planStepId }
          : null);
      const toolset = await this.buildToolset(row, agent, wf, run.runId);
      const systemPrompt = await this.buildSystemPrompt(row, agent, toolset);

      const messages: any[] = [{ role: 'system', content: systemPrompt }];
      for (const m of this.store.listMessages(sessionId)) {
        if (m.role === 'user') {
          messages.push({ role: 'user', content: m.content });
        } else if (m.role === 'assistant') {
          const assistant: any = { role: 'assistant', content: m.content || '' };
          if (m.reasoning) assistant.reasoning_content = m.reasoning;
          if (m.toolCalls && m.toolCalls.length > 0) {
            assistant.tool_calls = m.toolCalls.map((t) => ({
              id: t.id,
              type: 'function',
              function: { name: t.name, arguments: t.arguments },
            }));
          }
          messages.push(assistant);
          if (m.toolCalls && m.toolCalls.length > 0) {
            for (const t of m.toolCalls) {
              const out =
                t.success === false
                  ? t.result && t.result.trim()
                    ? t.result
                    : '工具执行失败'
                  : t.result && t.result.trim()
                  ? t.result
                  : '（执行成功，无输出）';
              messages.push({ role: 'tool', tool_call_id: t.id, content: out });
            }
          }
        }
        // role='error' 的气泡不进入模型上下文
      }
      if (!messages.some((m) => m.role === 'user')) throw new Error('会话中没有用户消息，无法执行');

      const signal = run.controller.signal;
      const checkStopped = () => run.stopRequested || signal.aborted;

      for (let iteration = 1; iteration <= MAX_ITERATIONS; iteration++) {
        if (checkStopped()) {
          status = 'stopped';
          break;
        }
        const liveState: LiveState = { runId: run.runId, iteration, content: '', reasoning: '', toolCalls: [] };
        this.live.set(sessionId, liveState);
        this.emit(sessionId, { type: 'iteration', iteration });

        let streamText = '';
        let streamReasoning = '';
        let result: any;
        try {
          result = await llm.chatStream(
            messages,
            toolset.defs,
            {
              onChunk: (delta: string) => {
                if (!delta) return;
                streamText += delta;
                const lv = this.live.get(sessionId);
                if (lv && lv.runId === run.runId) lv.content += delta;
                this.emit(sessionId, { type: 'text_delta', delta });
              },
              onReasoning: (delta: string) => {
                if (!delta) return;
                streamReasoning += delta;
                const lv = this.live.get(sessionId);
                if (lv && lv.runId === run.runId) lv.reasoning += delta;
                this.emit(sessionId, { type: 'reasoning_delta', delta });
              },
            },
            { signal }
          );
        } catch (e: any) {
          if (checkStopped() || e?.name === 'AbortError' || e?.name === 'CanceledError' || e?.code === 'ERR_CANCELED') {
            status = 'stopped';
            const partial = streamText || (result && typeof result.content === 'string' ? result.content : '');
            if (partial || streamReasoning) {
              const msg = this.store.addMessage(sessionId, {
                role: 'assistant',
                content: partial,
                reasoning: streamReasoning || null,
                runId: run.runId,
                stopped: true,
              });
              this.live.delete(sessionId);
              this.emit(sessionId, { type: 'assistant_message', message: msg });
            }
            break;
          }
          throw e;
        }

        const content: string = streamText || (result && typeof result.content === 'string' ? result.content : '') || '';
        const reasoning: string =
          streamReasoning || (result && typeof result.reasoning_content === 'string' ? result.reasoning_content : '') || '';
        const rawCalls: any[] = result && Array.isArray(result.tool_calls) ? result.tool_calls : [];

        if (rawCalls.length === 0) {
          const stoppedNow = checkStopped();
          const assistantMsg = this.store.addMessage(sessionId, {
            role: 'assistant',
            content,
            reasoning: reasoning || null,
            runId: run.runId,
            stopped: stoppedNow || undefined,
          });
          this.live.delete(sessionId);
          this.emit(sessionId, { type: 'assistant_message', message: assistantMsg });
          status = stoppedNow ? 'stopped' : 'completed';
          finalEmitted = true;
          break;
        }

        // 有工具调用：先把本轮全部工具调用加入 live 的工具列表（状态 pending），再逐个执行
        const toolCalls: UiToolCall[] = rawCalls.map((tc: any) => ({
          id: String(tc?.id || `call_${randomUUID().slice(0, 8)}`),
          name: String(tc?.function?.name || tc?.name || 'unknown'),
          arguments:
            typeof tc?.function?.arguments === 'string'
              ? tc.function.arguments
              : JSON.stringify(tc?.function?.arguments ?? {}),
          result: null,
          success: null,
          durationMs: null,
        }));
        // 处理极少数重复 id 的情况：重写重复 id，避免工具结果错配
        const seenIds = new Set<string>();
        for (const tc of toolCalls) {
          if (seenIds.has(tc.id)) tc.id = `call_${randomUUID().slice(0, 8)}`;
          seenIds.add(tc.id);
        }
        const liveCalls: LiveToolCall[] = toolCalls.map((tc) => ({
          id: tc.id,
          name: tc.name,
          arguments: tc.arguments,
          status: 'running',
          result: null,
          success: null,
          durationMs: null,
        }));
        liveState.toolCalls.push(...liveCalls);

        let abortedDuringTools = checkStopped();
        for (let i = 0; i < toolCalls.length; i++) {
          const tc = toolCalls[i];
          const liveTc = liveCalls[i];
          if (checkStopped()) {
            abortedDuringTools = true;
            tc.success = false;
            tc.result = '已停止生成，未执行';
            tc.durationMs = 0;
            liveTc.status = 'done';
            liveTc.success = false;
            liveTc.result = '已停止生成，未执行';
            liveTc.durationMs = 0;
            continue;
          }
          liveTc.status = 'running';
          this.emit(sessionId, {
            type: 'tool_call_start',
            iteration,
            toolCall: { id: tc.id, name: tc.name, arguments: tc.arguments },
          });
          const started = Date.now();
          const res = await this.executeOneTool(row, tc, tc.arguments, toolset, signal, run);
          const durationMs = Date.now() - started;
          const display = res.success
            ? res.result ?? ''
            : [res.error || '工具执行失败', res.result && res.result.trim() && res.result !== res.error ? res.result : '']
                .filter(Boolean)
                .join('\n\n');
          tc.success = res.success;
          tc.durationMs = durationMs;
          tc.result = display;
          liveTc.status = 'done';
          liveTc.success = res.success;
          liveTc.durationMs = durationMs;
          liveTc.result = display;
          const endPayload: any = {
            type: 'tool_call_end',
            iteration,
            id: tc.id,
            name: tc.name,
            success: res.success,
            durationMs,
          };
          if (res.success) endPayload.result = display;
          else {
            endPayload.error = res.error || '工具执行失败';
            if (res.result) endPayload.result = res.result;
          }
          this.emit(sessionId, endPayload);
          if (checkStopped()) abortedDuringTools = true;
        }

        const stoppedAfterTools = abortedDuringTools || checkStopped();
        const assistantToolMsg = this.store.addMessage(sessionId, {
          role: 'assistant',
          content,
          reasoning: reasoning || null,
          toolCalls,
          runId: run.runId,
          stopped: stoppedAfterTools || undefined,
        });
        this.live.delete(sessionId);
        this.emit(sessionId, { type: 'assistant_message', message: assistantToolMsg });

        // 追加到本次运行的模型上下文
        const assistantForLlm: any = { role: 'assistant', content: content || '' };
        if (reasoning) assistantForLlm.reasoning_content = reasoning;
        assistantForLlm.tool_calls = toolCalls.map((t) => ({
          id: t.id,
          type: 'function',
          function: { name: t.name, arguments: t.arguments },
        }));
        messages.push(assistantForLlm);
        for (const t of toolCalls) {
          messages.push({
            role: 'tool',
            tool_call_id: t.id,
            content:
              t.success === false
                ? t.result && t.result.trim()
                  ? t.result
                  : '工具执行失败'
                : t.result && t.result.trim()
                ? t.result
                : '（执行成功，无输出）',
          });
        }

        if (stoppedAfterTools) {
          status = 'stopped';
          finalEmitted = true;
          break;
        }
        if (run.terminalToolSuccess) {
          // 已提交结构性交付物（计划 / 验收结论）：立即结束本轮，后续由编排器接管
          status = 'completed';
          finalEmitted = true;
          break;
        }
        if (iteration === MAX_ITERATIONS) {
          const msg = `已达到单次执行的最大推理轮数（${MAX_ITERATIONS} 轮），本次执行已自动停止。你可以发送「继续」或重新描述剩余工作来接着处理。`;
          this.store.addMessage(sessionId, { role: 'error', content: msg, isError: true, runId: run.runId });
          status = 'error';
          errorText = msg;
          finalEmitted = true;
          break;
        }
      }
      if (!finalEmitted && status === 'stopped') {
        // 在第一次迭代前就被停止：无需追加空消息
      }
    } catch (e: any) {
      if (run.stopRequested || run.controller.signal.aborted || e?.name === 'AbortError') {
        status = 'stopped';
      } else {
        status = 'error';
        const raw = errText(e);
        const friendly = hintForModelError(raw).slice(0, 4000);
        errorText = friendly;
        try {
          if (this.store.getSessionRow(sessionId)) {
            this.store.addMessage(sessionId, { role: 'error', content: friendly, isError: true, runId: run.runId });
          }
        } catch {
          /* ignore */
        }
      }
    } finally {
      this.live.delete(sessionId);
      this.runs.delete(sessionId);
      const endPayload: any = { type: 'run_end', runId: run.runId, status };
      if (status === 'error' && errorText) endPayload.error = errorText;
      try {
        this.emit(sessionId, endPayload);
      } catch {
        /* ignore */
      }
      try {
        this.store.updateSession(sessionId, { updatedAt: Date.now() });
      } catch {
        /* ignore */
      }
      this.invalidate('sessions', sessionId);
      try {
        if (this.store.getSessionRow(sessionId)?.kind === 'task') this.invalidate('tasks', sessionId);
      } catch {
        /* ignore */
      }
      try {
        run.resolveOutcome({ status, error: errorText });
      } catch {
        /* ignore */
      }
      run.resolveDone();
    }
  }

  // ---------------------------------------------------------------- Git 操作

  async gitStatus(sessionId: string): Promise<any> {
    const row = this.store.getSessionRow(sessionId);
    if (!row) throw new NotFoundError('会话不存在');
    return sessionGitStatus(this.store, row);
  }

  async draftCommitMessage(sessionId: string): Promise<{ message: string }> {
    const row = this.store.getSessionRow(sessionId);
    if (!row) throw new NotFoundError('会话不存在');
    const resolved = resolveEffectiveModel(this.store, row);
    if (!resolved) {
      throw new BadRequestError('尚未配置可用的模型，无法自动起草提交信息；你仍然可以在下方手动填写提交信息');
    }
    if (!row.cwd || !fs.existsSync(row.cwd)) throw new BadRequestError('会话工作目录不存在');
    const status = await sessionGitStatus(this.store, row);
    if (!status.isRepo) throw new BadRequestError('当前会话目录不是 Git 仓库，无法提交');
    if (!status.dirty) throw new BadRequestError('当前没有可提交的更改');
    let diff = '';
    try {
      diff = await diffText(row.cwd, false);
      if (!diff.trim()) diff = await diffText(row.cwd, true);
    } catch {
      diff = '';
    }
    let short = '';
    try {
      short = await statusShort(row.cwd);
    } catch {
      short = '';
    }
    const untracked = status.changedFiles.filter((f) => f.status.includes('??')).map((f) => f.path);
    const prompt = [
      '请根据以下 Git 变更起草一条简洁、准确的中文 commit message。',
      '要求：只输出 commit message 本身，不要代码块、不要解释、不要引号；格式可用 `type(scope): 摘要`；总长度不超过 72 个字符；概括实际改动而不是罗列文件名。',
      '',
      '变更状态（git status --short）：',
      short || '（无）',
      '',
      `未跟踪的新文件：${untracked.length ? untracked.join(', ') : '无'}`,
      '',
      '已跟踪文件的 Diff（可能被截断；未跟踪文件不在 Diff 中）：',
      diff.trim() ? diff.slice(0, 12000) : '（无已跟踪文件差异）',
    ].join('\n');
    try {
      const llm = new LLMService({
        provider: resolved.record.provider,
        apiKey: resolved.record.apiKey,
        model: resolved.model,
        baseUrl: resolved.record.baseUrl,
        temperature: 0.2,
        maxTokens: 200,
        sessionId: row.id,
      });
      const res = await llm.chat([{ role: 'user', content: prompt }] as any, undefined, { maxTokens: 200, temperature: 0.2 });
      let text = String(res?.content || '').trim();
      text = text.replace(/^```[a-zA-Z]*\s*/g, '').replace(/```\s*$/g, '').trim();
      text = text.replace(/^["'`]|["'`]$/g, '').trim();
      const line = text
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean)[0];
      if (!line) throw new Error('模型没有返回有效的提交信息');
      return { message: line.slice(0, 300) };
    } catch (e) {
      throw new HttpError(502, `起草提交信息失败：${errText(e)}（可以手动填写提交信息）`);
    }
  }

  async commitSession(sessionId: string, message: unknown): Promise<any> {
    const row = this.store.getSessionRow(sessionId);
    if (!row) throw new NotFoundError('会话不存在');
    const res = await commitSessionChanges(row, message);
    this.invalidate('sessions', sessionId);
    if (row.kind === 'task') this.invalidate('tasks', sessionId);
    return res;
  }

  async mergeSession(sessionId: string): Promise<any> {
    const row = this.store.getSessionRow(sessionId);
    if (!row) throw new NotFoundError('会话不存在');
    if (this.runs.has(sessionId)) throw new ConflictError('当前会话正在执行，请等待完成或先停止生成后再合并');
    const res = await mergeSessionWorktree(this.store, row);
    this.invalidate('sessions', sessionId);
    if (row.kind === 'task') this.invalidate('tasks', sessionId);
    return res;
  }

  async cleanupSessionWorktree(sessionId: string, body: any): Promise<any> {
    const row = this.store.getSessionRow(sessionId);
    if (!row) throw new NotFoundError('会话不存在');
    if (!row.worktreeId) throw new BadRequestError('该会话运行在直接模式，没有可清理的 worktree');
    if (this.runs.has(sessionId)) throw new ConflictError('当前会话正在执行，请等待完成或先停止生成后再清理');
    const res = await cleanupWorktree(this.store, row.worktreeId, {
      force: !!body?.force,
      deleteBranch: !!body?.deleteBranch,
    });
    this.invalidate('sessions', sessionId);
    if (row.kind === 'task') this.invalidate('tasks', sessionId);
    return res;
  }

  /** 服务关闭时中止所有运行（不等待，调用方按需短暂等待）。 */
  async shutdown(): Promise<void> {
    const runs = [...this.runs.values()];
    for (const r of runs) {
      r.stopRequested = true;
      if (!r.controller.signal.aborted) r.controller.abort();
    }
    if (runs.length) await Promise.race([Promise.all(runs.map((r) => r.done)), delay(3000)]);
  }
}
