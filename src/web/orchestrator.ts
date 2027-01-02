/**
 * 任务编排器（总控驱动的工作流）。
 *
 * 职责：
 * - 看板任务由总控在「任务对话」中自主推进：理解需求、按需派生 worker（子代理）并行工作、
 *   合并 worker 的分支并确认完成（完成通知由系统在只读验证通过、进入待验收时自动写入收件箱）；
 * - 本模块只提供确定性的协作基础设施：worker 生命周期、隔离工作树与合并、检查点、交付与
 *   合并冲突的自动通知，以及旧计划状态字段的兼容读取；
 * - 不再有固定的规划/步骤/评审状态机：旧的 submit_plan / report_review / 自动返工 / 降级门禁均已移除。
 */
import { createHash, randomUUID } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { WebStore } from './store';
import {
  ArtifactType,
  BadRequestError,
  Board,
  CheckpointKind,
  ConflictError,
  NotFoundError,
  PlanStatus,
  SessionRow,
  TaskArtifact,
  TaskCheckpoint,
  TaskPlan,
  UiMessage,
  VerificationDecisionView,
  VerificationFinding,
  VerificationRecord,
  WorkflowView,
  WorkflowWorker,
  DeliveryAction,
  SessionEvent,
  TaskOutcomeView,
} from './types';
import {
  MAX_VERIFICATION_ROUNDS,
  buildVerificationRecord,
  formatVerificationContent,
  isIncompleteVerificationRecord,
  parseVerificationRecord,
  unresolvedImportant,
  verificationArtifactTitle,
} from './verificationRecord';
import { WorkflowHookContext, WorkflowHooks, WorkflowRunInfo, WorkflowTurnResult } from './runner';
import type { ToolExecutionResult } from './tools';
import { COORDINATOR_AGENT_ID } from './roles';
import { coordinatorAgentView } from './agents';
import { resolveEffectiveModel, resolveSubagentModel } from './providers';
import { DeliveryManager, toDeliveryView, type MergeConflictInfo } from './delivery';
import { buildTaskOutcome } from './outcome';
import { withRepoLock } from './repoLock';
import { cleanupStepWorkspace, cleanupWorktree, createStepWorkspace, provisionWorktree } from './workspaces';
import {
  buildPhaseInfo,
  INTERRUPTED_BY_UPDATE_PAUSE_KIND,
  INTERRUPTED_BY_UPDATE_REASON,
  INTERRUPTED_BY_UPDATE_HALF_BAKED_NOTE,
  INTERRUPTED_BY_UPDATE_HALF_BAKED_REASON,
  isHalfBakedInterrupt,
} from './taskPhase';
import { computeTaskProgress, parseProgressItems } from './taskProgress';
import {
  AUTO_PROGRESS_TITLES,
  composeProgressItems,
  deriveProgressFacts,
  weightedProgressPercent,
} from './progressItems';
import { TaskEventLog } from './taskEvents';
import { restoreWorktreeSnapshot, saveWorktreeSnapshot } from './checkpoints';
import { BUDGET_EXCEEDED_PREFIX, budgetStatus } from './budget';
import { execGit, fallbackGitIdentityArgs, getGitInfo, revParse } from './git';
import { VerifyProgressReporter, type VerifyProgressPayload } from './verifyProgress';
import { extractAcceptanceCriteria, formatAcceptanceCriteriaList } from './acceptanceCriteria';
import { buildWorkerMetrics } from './workerMetrics';

/**
 * 一轮总控/流程运行的输入选项：
 * - userText：用户真实原话由 runWorkflowTurn 的 content 参数落 role:'user'，不放在这里；
 * - systemDirective：本轮系统指令（不落库，拼入本轮 system prompt）；
 * - attachmentIds：用户附件的附件 id（仅 user 消息使用）。
 * 总控轮次不向任务对话落任何 role:'system' 消息：用户对话只有用户原话与总控回复。
 */
export interface CoordinatorTurnOptions {
  attachmentIds?: string[];
  systemDirective?: string;
}

/** 发起一轮总控运行时的输入：用户原话与系统通道分离，系统说明绝不混进用户消息。 */
export interface CoordinatorTurnInput extends CoordinatorTurnOptions {
  /** 用户真实输入的原文（只 trim + 长度上限，不改写）；纯系统触发时省略。 */
  userText?: string;
}

/**
 * 一轮流程运行（含隐藏子会话）的选项：总控轮次只看 CoordinatorTurnOptions；
 * systemRecord 仅供隐藏子会话（子代理工单、只读验证工单）落 role:'system' 消息用，绝不用于任务对话。
 */
export interface WorkflowTurnOptions extends CoordinatorTurnOptions {
  systemRecord?: string;
}

/** 编排器只需要 Runner 的这些能力，便于测试时注入伪 Runner。 */
export interface WorkflowRunnerLike {
  workflowHooks: WorkflowHooks | null;
  onAutoFlowTask?: (taskId: string) => void;
  onTaskStageChanged?: (taskId: string, from: string | null, to: string, row: SessionRow) => void;
  isTaskBusy?: (taskId: string) => boolean;
  onTaskRunSettled?: (taskId: string, result?: WorkflowTurnResult) => void;
  /** 交付合并冲突自动处理：投递冲突通知并等待该回合结束（伪 Runner 不实现时跳过自动处理）。 */
  runConflictResolveTurn?: (
    taskId: string,
    info: MergeConflictInfo
  ) => Promise<{ runId: string; messageId?: string; result: Promise<WorkflowTurnResult> }>;
  resolveTaskRunMode?: (taskId: string) => 'merge' | undefined;
  createWorkflowSession(
    taskRow: SessionRow,
    opts: {
      agentId: unknown;
      title: unknown;
      description?: unknown;
      planStepId?: string | null;
      modelConfigId?: string | null;
      modelId?: string | null;
      cwd?: string;
      branch?: string | null;
      worktreeId?: string | null;
      gitMode?: 'direct' | 'worktree' | null;
    }
  ): Promise<SessionRow>;
  runWorkflowTurn(
    sessionId: string,
    content: string | null,
    wf: WorkflowRunInfo,
    opts?: WorkflowTurnOptions
  ): Promise<{
    runId: string;
    result: Promise<WorkflowTurnResult>;
    message?: UiMessage;
    eventSeq?: number;
  }>;
  /**
   * 已完成（已验收）任务收到用户反馈消息时由 Runner 调用；由编排器负责重开任务并启动总控。
   * 返回处理结果（已写入的消息与 run），未设置时 Runner 走普通对话路径。
   */
  onDeliveredTaskMessage?: (
    taskId: string,
    content: string,
    opts?: { attachmentIds?: string[] }
  ) => Promise<{ runId: string; message: UiMessage; eventSeq: number }>;
  /**
   * 待验收任务（未验收，plan.status==='completed' 或处于 done 阶段）收到用户反馈消息时由 Runner 调用；
   * 由编排器负责重新打开任务（回到执行中、清空待验收、标记汇报已读）并启动总控。
   */
  onAwaitingAcceptanceMessage?: (
    taskId: string,
    content: string,
    opts?: { attachmentIds?: string[] }
  ) => Promise<{ runId: string; message: UiMessage; eventSeq: number }>;
  stopSession(sessionId: string): { ok: true; stopping: boolean };
  /**
   * 订阅某会话的事件流（可选能力，只读验证进度旁路用）：先按 after 重放缓冲，返回退订函数。
   * 伪 Runner 不实现时编排器跳过进度上报，不影响验证流程。
   */
  subscribeEvents?(sessionId: string, after: number, send: (ev: SessionEvent) => void): () => void;
  /** 向任意会话追加一条事件（可选能力，只读验证进度旁路用；写事件缓冲并推给订阅者，不落库）。 */
  emitSessionEvent?(sessionId: string, payload: Omit<SessionEvent, 'seq'> | VerifyProgressPayload): void;
  /** 取消该会话上仍 pending 的 ask_user 提问并释放挂起的等待者（用户改在任务页做决策时调用）。 */
  cancelPendingQuestionsForSession?: (sessionId: string, reason?: string) => number;
  notify(entity: 'sessions' | 'tasks', id?: string): void;
  /** 本 runtime 是否正在排空（应用更新）；缺省视为未排空。 */
  isDraining?: () => boolean;
  /** 自动启动是否被冻结（更新时机策略）；冻结期间自动开始只入待启动队列。 */
  isAutoStartFrozen?: () => boolean;
  /** 冻结期间把自动开始任务记入待启动队列（解冻后按序补启动）。 */
  deferAutoStart?: (taskId: string) => number;
  /** 该任务是否因排空超时被强制中止（可能半成品）。 */
  wasDrainTimeoutInterrupted?: (taskId: string) => boolean;
}

/** 编排器构造选项。 */
export interface WorkflowOrchestratorOptions {
  /** 存活的 runtime 实例 id 列表：更新恢复时跳过仍由这些 runtime 负责的任务（缺省视为没有存活 runtime）。 */
  listLiveRuntimeIds?: () => string[];
}

/** 自动返工次数上限（仅用于工作流视图的 maxAutoRework 展示）。 */
const MAX_AUTO_REWORK = 3;

/** 合并冲突自动解决回合的默认超时（15 分钟）；可用环境变量 STARUP_CONFLICT_RESOLVE_TIMEOUT_MS 覆盖（50ms–60min）。 */
export const DEFAULT_CONFLICT_RESOLVE_TIMEOUT_MS = 15 * 60_000;
export function conflictResolveTimeoutMs(): number {
  const raw = Number(process.env.STARUP_CONFLICT_RESOLVE_TIMEOUT_MS);
  if (Number.isFinite(raw) && raw >= 50) return Math.min(Math.floor(raw), 60 * 60_000);
  return DEFAULT_CONFLICT_RESOLVE_TIMEOUT_MS;
}

export interface RecoverInterruptedOptions {
  resumeWindowMs?: number;
  circuitWindowMs?: number;
  circuitThreshold?: number;
  now?: number;
  /**
   * 本次启动是否来自版本升级（版本变化或首次运行带 runtime 架构的版本）。
   * true 时把上一版本收尾时被打断的活跃计划一次性按「更新中断」收敛并自动续跑，
   * 而不是落到 runtime_error 等人工重试（旧同进程版本没有 runtime_claims 记录，只能靠版本信号识别）。
   */
  fromUpgrade?: boolean;
}

const WORKER_MAX_ACTIVE = 8;
const WAIT_WORKERS_DEFAULT_SECONDS = 60;
const WORKER_REPORT_MAX_RETURN = 2500;

/** 系统在任务完成（只读验证通过、进入待验收）时自动插入收件箱的汇报标题（固定，便于测试与桌面通知识别）。 */
export const COMPLETION_REPORT_TITLE = '任务完成，等你验收';

/** 总控仅输出未完成信号文本（未调用 complete_task / ask_user）时，编排器自动续推的次数上限。 */
export const MAX_YIELD_AUTO_CONTINUES = 2;

/** 验证门禁后的用户决策：停止挂起的总控运行后，等待 busy / verifying 释放的最长时间。 */
const VERIFICATION_DECISION_IDLE_WAIT_MS = 8000;

/** 只读验证连续达上限后返回给模型的系统门禁文案（不交给模型 ask_user，由任务页用户决策）。 */
function verificationCapGateMessage(): string {
  return `验证已连续 ${MAX_VERIFICATION_ROUNDS} 轮未通过，任务已暂停并在任务页页头等待用户点击选择（继续修复/打回重做/验收当前交付）；这是系统门禁，用户口头确认不会解除；请立即结束本轮，不要调用 ask_user、不要重复调用 submit_verification 或 complete_task、不要用 submit_report 宣布完成。`;
}
/**
 * 「本轮没做完、之后再做」的未完成信号：只匹配明确表示还要继续的说法；
 * 不得匹配「方案如下…请确认是否按此执行」这类正常纯文本收尾文案。
 */
export const UNFINISHED_YIELD_SIGNAL =
  /(尚未|还没(有)?|未完成|没(有)?完成|未做完|没做完|下一轮|下一步|接下来我|稍后我|稍后(再|继续|会)|我这就|待办|后续我)/;
/** 自动续推时追加给总控的固定系统指令（内部自动发起，不冒充用户发言；不落库）。 */
export const YIELD_AUTO_CONTINUE_PROMPT =
  '上一轮只输出了文本、没有调用 complete_task 也没有提问，但任务尚未完成。请立即继续推进：直接调用工具修改并运行验证，全部完成后先调用 submit_verification 提交只读验证、通过后再调用 complete_task 收口；确需用户决策时调用 ask_user。不要只输出进度汇报，也不要以「下一轮我会…」结尾。';

/** 验证子代理模型正常结束却未调用 record_verification 时，在同一 reviewer 会话内自动提醒的最大次数（每轮）。 */
export const MAX_VERIFICATION_RECORD_NUDGES = 1;
/** 自动提醒文案（发往隐藏只读验证子会话）：同一验证会话上下文仍在，要求模型立即调用 record_verification 恰好一次提交结构化结论。 */
export const VERIFICATION_RECORD_NUDGE_PROMPT =
  '你刚才没有调用 record_verification，本轮验证尚未提交结构化验证结论。请立即调用 record_verification 恰好一次提交本轮结构化验证结论（passed / summary / findings / commands），不要只输出文本结论；本轮验证上下文仍在，这是系统提醒。';

export type WorkerInteraction =
  | 'dispatch'
  | 'message'
  | 'report'
  | 'stop'
  | 'failure'
  | 'merge'
  | 'merge_conflict'
  | 'start_failed';

function now(): number {
  return Date.now();
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function cleanText(value: unknown, max: number): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

function snippet(value: string, max: number): string {
  const t = (value || '').trim();
  return t.length > max ? `${t.slice(0, max)}…（已截断）` : t;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 判断总控本轮最后一段文本是否在向用户提问 / 请求确认（需要用户回复，不能自动续推）。
 * 附加守卫：只在同时命中 UNFINISHED_YIELD_SIGNAL 时才考虑续推，且命中本函数时不续推；
 * 保守的文本启发式：宁可把文本判为「在等用户」，也不要把问句吞掉后自动续推。
 */
export function looksLikeAwaitingUserReply(text: string): boolean {
  const t = (text || '').replace(/\s+/g, ' ').trim();
  if (!t) return false;
  if (/[?？]/.test(t)) return true;
  if (/请(你)?(先)?(确认|回复|选择|告知|指示|批准|决定|提供|补充|说明|答复|验收|核对|知悉并确认)/.test(t)) {
    return true;
  }
  if (/(等|需要|期待|等待)你(的)?(回复|确认|选择|回答|决定|指示|反馈|提供|补充|处理|判断)/.test(t)) return true;
  if (/(是否|要不要|能否|可否)(按此|按这个|可以|继续|同意|需要|采用|使用|执行|这样|这么)/.test(t)) return true;
  if (/(可以|行|好)吗$/.test(t.replace(/[。.!！~～…]+$/, ''))) return true;
  if (/你(觉得|看)(呢|如何|怎么样|哪个|哪种)/.test(t)) return true;
  return false;
}

export class WorkflowOrchestrator {
  private store: WebStore;
  private runner: WorkflowRunnerLike;
  readonly delivery: DeliveryManager;
  private events: TaskEventLog;
  /** 编排器主动发起的 coordinator 运行（开始/继续/重试/打回）进行中。 */
  private busy = new Set<string>();
  /** 总控仅输出未完成信号文本后自动续推的连续次数（任务 → 已续推次数）；用户主动发起新一轮/完成/取消/暂停时清零。 */
  private yieldAutoContinues = new Map<string, number>();
  /** 每个 worker 当前在途回合的编号与结果 Promise，用于识别过期回调。 */
  private workerTurns = new Map<string, { token: number; result: Promise<WorkflowTurnResult> }>();
  /** worker 运行中收到的追加消息队列。 */
  private workerQueues = new Map<string, string[]>();
  private workerTurnTokens = new Map<string, number>();
  private stoppingWorkers = new Set<string>();
  /** 合并冲突自动处理单飞保护（按需 merge 遇到冲突时使用；期间 isTaskBusy=true）。 */
  private mergeAssisting = new Set<string>();
  /** 正在运行的验证轮次（按任务 id），期间拒绝并发启动/完成。 */
  private verifying = new Set<string>();
  /** 进行中的只读验证上下文（按验证子代理会话 id 索引，供 record_verification 回调使用）。 */
  private verificationContexts = new Map<
    string,
    {
      taskId: string;
      round: number;
      previousRound: number | null;
      fingerprint: string;
      previousFindings: VerificationFinding[];
      startedAt: number;
      recorded?: { artifactId: string; record: VerificationRecord };
    }
  >();

  private listLiveRuntimeIds: () => string[];

  constructor(store: WebStore, runner: WorkflowRunnerLike, options: WorkflowOrchestratorOptions = {}) {
    this.store = store;
    this.runner = runner;
    this.listLiveRuntimeIds = typeof options.listLiveRuntimeIds === 'function' ? options.listLiveRuntimeIds : () => [];
    this.events = new TaskEventLog(store);
    this.delivery = new DeliveryManager({
      store,
      emitEvent: (taskId, e) => {
        try {
          this.recordEvent(taskId, {
            type: e.type,
            phase: 'accept',
            actorKind: 'system',
            actorName: 'git 交付',
            title: e.title,
            detail: e.detail ?? '',
            status: e.status ?? 'running',
          });
        } catch {
          /* 事件回调异常不得影响交付 */
        }
      },
      onChange: (taskId) => {
        this.notify(taskId);
      },
      onMergeConflict: (info) => this.handleMergeConflict(info.taskId, info),
    });
    runner.workflowHooks = {
      saveArtifact: (ctx, args) => this.saveArtifact(ctx, args),
      coordinatorTurnStarted: (ctx) => this.handleCoordinatorTurnStarted(ctx),
      dispatchWorker: (ctx, args) => this.dispatchWorker(ctx, args),
      messageWorker: (ctx, args) => this.messageWorker(ctx, args),
      waitWorkers: (ctx, args) => this.waitWorkers(ctx, args),
      listWorkers: (ctx, args) => this.listWorkers(ctx, args),
      mergeWorker: (ctx, args) => this.mergeWorker(ctx, args),
      stopWorker: (ctx, args) => this.stopWorker(ctx, args),
      submitReport: (ctx, args) => this.submitReport(ctx, args),
      submitVerification: (ctx, args) => this.submitVerification(ctx, args),
      completeTask: (ctx, args) => this.completeTask(ctx, args),
      updateProgress: (ctx, args) => this.updateProgress(ctx, args),
      recordVerification: (ctx, args) => this.recordVerification(ctx, args),
      gitDeliver: (ctx, args) => this.gitDeliver(ctx, args),
    };
    runner.onAutoFlowTask = (taskId) => {
      setImmediate(() => {
        try {
          this.autoStartTask(taskId);
        } catch {
          /* 校验失败会由工作流视图的暂停状态呈现；自动入口不向 HTTP 层抛错 */
        }
      });
    };
    runner.onTaskStageChanged = (taskId, from, to, row) => {
      this.handleManualStageChanged(taskId, from, to, row);
    };
    runner.isTaskBusy = (taskId) => this.busy.has(taskId) || this.mergeAssisting.has(taskId) || this.verifying.has(taskId);
    runner.onTaskRunSettled = (taskId, result) => {
      try {
        if (result?.status === 'completed') this.markAwaitingUserIfYielded(taskId);
        else if (this.isDrainingNow()) this.markInterruptedByUpdate(taskId);
        else if (result?.status === 'error' || result?.status === 'failed')
          this.markPausedOnRunError(taskId, result.error);
      } catch {
        /* 自动入口不向 HTTP 层抛错 */
      }
    };
    runner.onDeliveredTaskMessage = (taskId, content, opts) =>
      this.continueAfterAcceptance(taskId, content, opts);
    runner.onAwaitingAcceptanceMessage = (taskId, content, opts) =>
      this.continueFromAwaitingAcceptance(taskId, content, opts);
  }

  // ------------------------------------------------------------------ 公共操作（HTTP / 调度兼容）

  getWorkflow(taskId: string): WorkflowView {
    const row = this.requireTask(taskId);
    const board = this.boardOf(row);
    const stages = board?.stages ?? [];
    const currentStage = stages.find((s) => s.id === row.taskStatus) ?? null;
    const stageIndex = currentStage ? stages.findIndex((s) => s.id === currentStage.id) : -1;
    const plan = this.store.getTaskPlan(taskId);
    // 子代理卡片行的只读派生指标（tokens / 模型 / 工具调用完成度 / 活动 sparkline）：按会话索引查询，不落表。
    const workers = this.safeWorkers(taskId).map((w) => ({ ...w, metrics: buildWorkerMetrics(this.store, w) }));
    const reports = this.safeReports(taskId);
    const runs = this.store.listTaskRuns(taskId);
    const running =
      this.busy.has(taskId) ||
      this.mergeAssisting.has(taskId) ||
      this.verifying.has(taskId) ||
      workers.some((w) => w.status === 'running' || w.status === 'queued') ||
      runs.some((r) => r.status === 'running');
    const terminal = !currentStage || currentStage.kind === 'done' || currentStage.kind === 'cancelled';
    const phaseInfo = buildPhaseInfo(this.store, row);
    const activeWorkers = workers.filter((w) => w.status === 'running' || w.status === 'queued');
    const doneWorkers = workers.filter((w) => w.status === 'reported' || w.status === 'merged');
    if (phaseInfo.phase === 'developing' && activeWorkers.length > 0) {
      phaseInfo.statusText = `总控协调中 · ${activeWorkers.length} 个子代理在运行`;
      phaseInfo.hint = `已完成 ${doneWorkers.length}/${workers.length} 个子代理`;
    }
    if (phaseInfo.phase === 'awaiting_acceptance') {
      phaseInfo.attention = {
        kind: 'acceptance',
        title: '开发完成，等你验收',
        detail: workers.length > 0 ? `共 ${workers.length} 个子代理，已完成 ${doneWorkers.length} 个` : '总控已完成任务，请查看改动与验证结果。',
      };
    }
    const openLimitWait = this.store.getOpenRateLimitWaitsForTask(taskId)[0] ?? null;
    const deliveryView = toDeliveryView(this.store.getTaskDelivery(taskId));
    const progress = computeTaskProgress({
      phase: phaseInfo.phase,
      stepsTotal: 0,
      stepsCompleted: 0,
      workers,
      planStatus: plan?.status ?? 'idle',
      pauseKind: plan?.pauseKind ?? null,
      waitingOnYou: phaseInfo.waitingOnYou,
      runsActive: running,
      items: composeProgressItems(
        this.store.getTaskProgressItems(taskId),
        deriveProgressFacts({
          phase: phaseInfo.phase,
          verifying: this.verifying.has(taskId),
          reviewContent: this.latestVerification(taskId)?.artifact.content ?? null,
          delivery: deliveryView,
        })
      ),
    });
    const acceptedAt = plan?.acceptedAt ?? null;
    const effectiveStatus = (plan?.status ?? 'idle') as WorkflowView['status'];
    return {
      taskId,
      startedAt: this.store.getTaskStartedAt(taskId),
      boardId: board?.id ?? null,
      boardName: board?.name ?? '未绑定看板',
      autoFlow: row.autoFlow,
      running,
      stages,
      currentStage,
      stageIndex,
      plan,
      steps: [],
      phases: [],
      runs,
      artifacts: this.store.listTaskArtifacts(taskId),
      delivery: deliveryView,
      checkpoints: this.store.listTaskCheckpoints(taskId),
      agents: [coordinatorAgentView(this.store)],
      stepUsage: {},
      budget: budgetStatus(this.store, row),
      rateLimit: openLimitWait
        ? {
            providerKey: openLimitWait.provider_key || '',
            startedAt: openLimitWait.started_at,
            resumeAt: openLimitWait.resume_at,
            waitMs: Math.max(0, openLimitWait.resume_at - openLimitWait.started_at),
            attempt: openLimitWait.attempt,
          }
        : null,
      status: effectiveStatus,
      pauseReason: plan?.pauseReason ?? null,
      pauseKind: plan?.pauseKind ?? null,
      error: plan?.error ?? null,
      stepsTotal: 0,
      stepsCompleted: 0,
      stepsFailed: 0,
      activeStepTitle: null,
      runCount: plan?.runCount ?? 0,
      phase: phaseInfo.phase,
      phaseLabel: phaseInfo.phaseLabel,
      waitingOnYou: phaseInfo.waitingOnYou,
      activeStepSeq: null,
      version: plan?.version ?? 1,
      approvedAt: plan?.approvedAt ?? null,
      acceptedAt,
      canStart: !running && !terminal && !acceptedAt,
      canPause: running,
      canRetry: false,
      canCancel: !terminal,
      autoReworkCount: plan?.autoReworkCount ?? 0,
      maxAutoRework: MAX_AUTO_REWORK,
      feedback: null,
      // 与计划保持一致：degraded 现在表示「用户选择验收当前交付、豁免验证门禁」（或历史降级交付）。
      degraded: !!plan?.degraded,
      verificationDecision: this.verificationDecisionView(plan),
      parallelLimit: 3,
      workers,
      reports,
      progress,
    };
  }

  /**
   * 手动开始 / 继续推进：系统触发总控运行一轮。
   * 不落任何 role:'user' 消息，也不落 role:'system' 记录（任务对话里不再出现无价值的「系统通知」卡片）：
   * 本轮指令只走 systemDirective（只给模型）。
   */
  start(taskId: string): WorkflowView {
    // 由对话转来的任务（startTaskFromChat 记 task_created 且 payload.fromChat === true）：
    // 需求与方案已经在对话里与用户确认过，不再要求开局重复输出「任务理解与方案」可见正文。
    const fromChat = this.isTaskCreatedFromChat(taskId);
    return this.beginCoordinatorFlow(taskId, {
      systemDirective: fromChat
        ? '本任务由对话转来，任务理解与方案已经在对话中确认，无需再重复输出「任务理解与方案」正文。请现在直接开始推进这个任务：阅读任务信息与已有改动，按总控工作模式的分工原则派发子代理或动手实现，完成后运行验证、调用 submit_verification 提交只读验证，通过后再调用 complete_task 收尾。'
        : '用户已在任务页点击「开始任务」。请现在开始推进这个任务：先在调用任何工具之前，用一段可见正文（最终回复正文，不是思考过程）写出「任务理解与方案」——对目标与验收标准的理解、打算怎么拆分工（派发给谁做什么，或为什么自己做）、验证思路；写完后立刻继续本轮：阅读任务信息与已有改动，按总控工作模式的分工原则派发子代理或动手实现，完成后运行验证、调用 submit_verification 提交只读验证，通过后再调用 complete_task 收尾。',
    });
  }

  /** 任务是否由普通对话转来（startTaskFromChat 落过 payload.fromChat === true 的 task_created 事件）。 */
  private isTaskCreatedFromChat(taskId: string): boolean {
    try {
      return this.store
        .listTaskEvents(taskId)
        .some((e) => e.type === 'task_created' && (e.payload as Record<string, any> | undefined)?.fromChat === true);
    } catch {
      return false;
    }
  }

  /** 兼容旧调用：标记计划已批准（新工作流没有待审批计划，仅保留字段语义）。 */
  approvePlan(taskId: string): WorkflowView {
    const row = this.requireTask(taskId);
    if (this.busy.has(taskId)) throw new ConflictError('任务工作流正在运行中，请等待本轮结束或先暂停');
    const plan = this.ensurePlan(taskId);
    if (!plan.approvedAt) this.savePlan(plan, { approvedAt: now() });
    void row;
    return this.getWorkflow(taskId);
  }

  /** 兼容旧端点：已不再维护结构化计划步骤，把编辑/重新规划反馈作为用户补充要求交给总控。 */
  editPlan(taskId: string, body: any): WorkflowView {
    this.requireTask(taskId);
    const note = cleanText(body?.feedback ?? body?.reason ?? body?.summary ?? '', 4000);
    if (!note) return this.getWorkflow(taskId);
    return this.addInstruction(
      taskId,
      note,
      8000,
      '用户调整了任务要求（见最近一条用户消息原文）：请在后续工作中采纳并据此调整做法。'
    );
  }

  regeneratePlan(taskId: string, feedback?: unknown): WorkflowView {
    return this.editPlan(taskId, { feedback });
  }

  pause(taskId: string, reason?: string): WorkflowView {
    const row = this.requireTask(taskId);
    this.yieldAutoContinues.delete(taskId);
    const msg = cleanText(reason, 400) || '已暂停自动流程';
    try {
      this.runner.stopSession(taskId);
    } catch {
      /* ignore */
    }
    for (const w of this.safeWorkers(taskId)) {
      if (w.status === 'running' || w.status === 'queued') this.stopWorkerInternal(w.id, '任务已暂停');
    }
    const plan = this.store.getTaskPlan(taskId);
    if (plan && plan.status !== 'completed' && plan.status !== 'cancelled' && !plan.acceptedAt) {
      this.savePlan(plan, { status: 'paused', pauseKind: 'manual', pauseReason: msg, error: null });
      this.recordEvent(taskId, {
        type: 'paused',
        phase: 'system',
        actorKind: 'system',
        actorName: '编排器',
        title: '已暂停',
        detail: msg,
        status: 'info',
      });
      this.notify(taskId);
    } else {
      void row;
      this.notify(taskId);
    }
    return this.getWorkflow(taskId);
  }

  resume(taskId: string): WorkflowView {
    this.requireTask(taskId);
    if (this.busy.has(taskId)) throw new ConflictError('任务工作流正在运行中，无需继续');
    return this.beginCoordinatorFlow(taskId, {
      systemDirective:
        '用户要求继续推进这个任务。请根据当前进度继续：需要时派发/催促子代理、合并成果、验证并完成任务。',
    });
  }

  retry(taskId: string): WorkflowView {
    this.requireTask(taskId);
    if (this.busy.has(taskId)) throw new ConflictError('任务工作流正在运行中，请先暂停或等待结束');
    return this.beginCoordinatorFlow(taskId, {
      systemDirective: '用户要求重试推进这个任务。请先检查当前工作区与已完成的改动，再继续完成剩余工作并验证。',
    });
  }

  cancel(taskId: string): WorkflowView {
    const row = this.requireTask(taskId);
    this.yieldAutoContinues.delete(taskId);
    const board = this.boardOf(row);
    try {
      this.runner.stopSession(taskId);
    } catch {
      /* ignore */
    }
    for (const w of this.safeWorkers(taskId)) {
      if (w.status === 'running' || w.status === 'queued') this.stopWorkerInternal(w.id, '任务已取消');
    }
    const plan = this.store.getTaskPlan(taskId);
    if (plan) this.savePlan(plan, { status: 'cancelled', pauseKind: null, pauseReason: null, error: null });
    const target = board?.stages.find((s) => s.kind === 'cancelled') ?? board?.stages.find((s) => s.id === 'cancelled');
    if (board && target && row.taskStatus !== target.id) this.store.updateTask(taskId, { status: target.id });
    this.recordEvent(taskId, {
      type: 'cancelled',
      phase: 'system',
      actorKind: 'system',
      actorName: '编排器',
      title: '任务已取消',
      detail: '任务被取消，已停止总控与所有子代理。',
      status: 'stopped',
    });
    this.notify(taskId);
    return this.getWorkflow(taskId);
  }

  /**
   * 强制收口（任务页「确认完成」）：无条件把任务置为「已完成」，不做只读验证 / 阶段门禁，也不执行任何 git 操作。
   * 用于任务卡在中间状态（执行中 / 暂停 / review_failed / 等你回复 / 待验收 / 已取消…）时由用户收尾：
   * 停掉总控与在途的只读验证、子代理，写 acceptedAt + status='completed'、清暂停与错误信息、移到看板 done 阶段。
   * 幂等：已确认完成（acceptedAt 已存在且阶段已是 done）直接返回当前工作流，不重复写事件。
   */
  forceComplete(taskId: string): WorkflowView {
    const row = this.requireTask(taskId);
    const board = this.boardOf(row);
    const stage = board?.stages.find((s) => s.id === row.taskStatus) ?? null;
    const doneStage = board?.stages.find((s) => s.kind === 'done') ?? null;
    let plan = this.store.getTaskPlan(taskId);
    if (plan?.acceptedAt && (stage?.kind === 'done' || !board)) return this.getWorkflow(taskId);
    this.yieldAutoContinues.delete(taskId);
    try {
      this.runner.stopSession(taskId);
    } catch {
      /* ignore */
    }
    // 在途的只读验证子代理是独立会话：一并停止，避免用户在收口后它还在跑并回写验证结论。
    for (const [reviewerSessionId, ctx] of this.verificationContexts) {
      if (ctx.taskId !== taskId) continue;
      try {
        this.runner.stopSession(reviewerSessionId);
      } catch {
        /* ignore */
      }
    }
    for (const w of this.safeWorkers(taskId)) {
      if (w.status === 'running' || w.status === 'queued') this.stopWorkerInternal(w.id, '任务已确认完成');
    }
    // verifying / mergeAssisting 是「进行中」标记：收口后任务在用户看来已经结束，清掉以免视图一直显示运行中；
    // 在途验证 / 冲突处理自己的 finally 里还会再 delete 一次（幂等），且 acceptedAt 已写入后不会再有新的验证启动。
    // busy 不清：它由在途总控回合的 finally 负责释放，提前清会让并发回合的 busy 保护互相覆盖。
    this.verifying.delete(taskId);
    this.mergeAssisting.delete(taskId);
    const t = now();
    if (!plan) plan = this.ensurePlan(taskId, { status: 'completed' });
    this.savePlan(plan, {
      status: 'completed',
      acceptedAt: t,
      pauseKind: null,
      pauseReason: null,
      error: null,
      autoReworkCount: 0,
      degraded: false,
    });
    if (doneStage && row.taskStatus !== doneStage.id) {
      this.store.updateTask(taskId, { status: doneStage.id });
    }
    // 收口即视为用户已处理该任务的汇报：标记已读，收件箱自动消项（任务页的汇报记录仍保留）。
    this.store.markReportsReadByTask(taskId);
    this.recordEvent(taskId, {
      type: 'accepted',
      phase: 'accept',
      actorKind: 'user',
      actorName: '你',
      title: '已确认完成（强制收口）',
      detail:
        '你在任务页点击「确认完成」：任务被强制标记为已完成（不校验只读验证门禁），已停止总控与在途子代理；不执行任何 git 操作，代码保留在任务分支/工作树。',
      status: 'done',
      payload: { kind: 'force_complete' },
    });
    this.notify(taskId);
    return this.getWorkflow(taskId);
  }

  /**
   * 交付合并冲突自动处理：调用 runner.runConflictResolveTurn 投递冲突通知并等待该回合结束。
   * 用 mergeAssisting 单飞保护（期间 isTaskBusy=true，拒绝并发运行/重复触发）。
   */
  private async handleMergeConflict(
    taskId: string,
    info: MergeConflictInfo
  ): Promise<{ resolved: boolean; error?: string }> {
    const files = (info.conflictFiles ?? []).join('、') || '（未提供）';
    if (this.mergeAssisting.has(taskId) || this.busy.has(taskId) || this.verifying.has(taskId)) {
      return { resolved: false, error: '任务正在执行其他运行，无法自动处理合并冲突' };
    }
    if (typeof this.runner.runConflictResolveTurn !== 'function') {
      return { resolved: false, error: '当前运行器不支持自动处理合并冲突' };
    }
    this.mergeAssisting.add(taskId);
    this.recordEvent(taskId, {
      type: 'info',
      phase: 'accept',
      actorKind: 'system',
      actorName: '合并冲突处理',
      title: '开始自动解决合并冲突',
      detail: `合并到 ${info.baseBranch} 发生冲突：${files}。已通知总控在任务对话中解决，本轮结束后自动重试合并。`,
      status: 'running',
      payload: {
        kind: 'merge_conflict_resolve',
        conflictFiles: info.conflictFiles ?? [],
        baseBranch: info.baseBranch,
        baseTip: info.baseTip,
      },
    });
    this.notify(taskId);
    let result: { resolved: boolean; error?: string };
    const timeoutMs = conflictResolveTimeoutMs();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const turn = await this.runner.runConflictResolveTurn(taskId, info);
      const settledPromise: Promise<{ status: string; error?: string }> = Promise.resolve(turn.result).catch((e) => ({
        status: 'failed',
        error: errText(e),
      }));
      const raced = await Promise.race([
        settledPromise.then((settled) => ({ kind: 'settled' as const, settled })),
        new Promise<{ kind: 'timeout' }>((resolve) => {
          timer = setTimeout(() => resolve({ kind: 'timeout' }), timeoutMs);
        }),
      ]);
      if (raced.kind === 'timeout') {
        // 回合挂起时不能永久停在冲突处理中：停止本轮并把交付置为失败，进入待你处理。
        try {
          this.runner.stopSession(taskId);
        } catch {
          /* 停止失败不掩盖超时结论 */
        }
        result = {
          resolved: false,
          error: `自动解决合并冲突超时（超过 ${Math.max(1, Math.round(timeoutMs / 60000))} 分钟），已停止本轮；可手动解决后重试合并`,
        };
      } else {
        const settled = raced.settled;
        if (settled && settled.status === 'completed') {
          result = { resolved: true };
        } else {
          const status = settled?.status ?? 'unknown';
          result = {
            resolved: false,
            error: `自动解决冲突回合未完成（${status}${settled?.error ? `：${settled.error}` : ''}）`,
          };
        }
      }
    } catch (e) {
      result = { resolved: false, error: errText(e) };
    } finally {
      if (timer) clearTimeout(timer);
    }
    this.mergeAssisting.delete(taskId);
    this.recordEvent(taskId, {
      type: 'info',
      phase: 'accept',
      actorKind: 'system',
      actorName: '合并冲突处理',
      title: result.resolved ? '自动解决冲突回合完成，重试交付合并' : '自动解决冲突失败',
      detail: result.resolved ? `冲突文件：${files}；将自动重试合并。` : result.error || '未知错误',
      status: result.resolved ? 'info' : 'failed',
      payload: {
        kind: 'merge_conflict_resolved',
        resolved: result.resolved,
        conflictFiles: info.conflictFiles ?? [],
      },
    });
    this.notify(taskId);
    return result;
  }

  // ------------------------------------------------------------------ 只读验证连续未通过后的用户决策（继续修复 / 打回重做 / 验收当前交付）

  /** 是否处于「只读验证连续达上限、等用户在任务页三选一」的决策态。 */
  private inVerificationDecision(plan: TaskPlan | null | undefined): plan is TaskPlan {
    return (
      !!plan &&
      plan.status === 'paused' &&
      plan.pauseKind === 'review_failed' &&
      (plan.autoReworkCount ?? 0) >= MAX_VERIFICATION_ROUNDS &&
      !plan.acceptedAt
    );
  }

  /** 已由用户「验收当前交付（豁免验证门禁）」进入 completed（degraded=true，尚未正式验收）。 */
  private isVerificationOverrideCompleted(plan: TaskPlan | null | undefined): boolean {
    return !!plan && plan.status === 'completed' && plan.degraded === true && !plan.acceptedAt;
  }

  /** 任务页展示的决策数据：仅决策态返回，否则 null。 */
  private verificationDecisionView(plan: TaskPlan | null | undefined): VerificationDecisionView | null {
    if (!plan || !this.inVerificationDecision(plan)) return null;
    const record = this.latestVerification(plan.taskId)?.record ?? null;
    const unresolved = record ? unresolvedImportant(record.findings) : [];
    return {
      rounds: plan.autoReworkCount ?? MAX_VERIFICATION_ROUNDS,
      max: MAX_VERIFICATION_ROUNDS,
      unresolvedCount: unresolved.length,
      summary: record?.summary ?? plan.error ?? plan.pauseReason ?? '',
    };
  }

  /** 决策态校验：不满足时抛 BadRequestError（三个决策动作共用）。 */
  private requireVerificationDecision(taskId: string): {
    row: SessionRow;
    plan: TaskPlan;
    record: VerificationRecord | null;
    unresolved: VerificationFinding[];
    rounds: number;
  } {
    const row = this.requireTask(taskId);
    const plan = this.store.getTaskPlan(taskId);
    if (!plan || !this.inVerificationDecision(plan)) {
      throw new BadRequestError('任务当前不在「只读验证连续未通过、等待你选择」的状态，无法执行该决策');
    }
    const record = this.latestVerification(taskId)?.record ?? null;
    const unresolved = record ? unresolvedImportant(record.findings) : [];
    return { row, plan, record, unresolved, rounds: plan.autoReworkCount ?? MAX_VERIFICATION_ROUNDS };
  }

  /**
   * 用户已在任务页做决定：停止仍在运行的总控（典型为挂起在 ask_user）并取消该任务的 pending 问题，
   * 等 busy / verifying / mergeAssisting 释放后再推进；等待超时不抛 ConflictError（尽力继续）。
   */
  private async stopPendingRunForDecision(taskId: string): Promise<void> {
    try {
      this.runner.stopSession(taskId);
    } catch {
      /* ignore */
    }
    try {
      this.runner.cancelPendingQuestionsForSession?.(taskId, '用户已在任务页做出验证决策，这次提问已取消');
    } catch {
      /* ignore */
    }
    const deadline = Date.now() + VERIFICATION_DECISION_IDLE_WAIT_MS;
    while (
      (this.busy.has(taskId) || this.verifying.has(taskId) || this.mergeAssisting.has(taskId)) &&
      Date.now() < deadline
    ) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }

  /** 决策复位：清 pause/error、验证轮次归零、任务回到执行中阶段。 */
  private reopenForVerificationDecision(state: { row: SessionRow; plan: TaskPlan }): TaskPlan {
    const board = this.boardOf(state.row);
    const target = board?.stages.find((s) => s.kind === 'execution') ?? board?.stages.find((s) => s.kind === 'planning');
    if (target && state.row.taskStatus !== target.id) this.store.updateTask(state.row.id, { status: target.id });
    this.yieldAutoContinues.delete(state.row.id);
    return this.savePlan(state.plan, {
      status: this.planStatusForStage(target?.kind ?? 'execution'),
      pauseKind: null,
      pauseReason: null,
      error: null,
      autoReworkCount: 0,
      degraded: false,
    });
  }

  /** 把最新一轮未解决的 important findings 格式化为提示词/汇报用的清单。 */
  private formatUnresolvedFindingsForText(unresolved: VerificationFinding[], limit = 20): string {
    if (unresolved.length === 0) {
      return '（最新一轮验证记录没有列出具体的未解决 important 问题；请查看验证产物与验证摘要中的问题并修复。）';
    }
    const lines = unresolved
      .slice(0, limit)
      .map(
        (f) =>
          `- [${f.id}] ${f.file}:${f.line} — ${f.title}（证据：${snippet(f.evidence, 300)}）${
            f.suggestion ? ` 建议：${snippet(f.suggestion, 200)}` : ''
          }`
      );
    if (unresolved.length > limit) lines.push(`- 其余 ${unresolved.length - limit} 项见验证产物或「验证」页签。`);
    return lines.join('\n');
  }

  /**
   * 验证连续达上限后的用户决策（任务页）：继续修复。
   * 复位轮次与暂停态、回到执行中，并把最新未解决 important findings 交给总控逐条修复后重新 submit_verification 复验。
   */
  async continueAfterVerificationCap(taskId: string): Promise<WorkflowView> {
    this.requireVerificationDecision(taskId);
    await this.stopPendingRunForDecision(taskId);
    const state = this.requireVerificationDecision(taskId);
    this.reopenForVerificationDecision(state);
    const findingsText = this.formatUnresolvedFindingsForText(state.unresolved);
    this.recordEvent(taskId, {
      type: 'resumed',
      phase: 'verify',
      actorKind: 'user',
      actorName: '你',
      title: '你决定继续修复未解决的验证问题',
      detail: `只读验证已连续 ${state.rounds} 轮未通过（${state.unresolved.length} 项未解决的重要问题）；已重置验证轮次并要求总控继续修复后重新提交验证。`,
      status: 'done',
      payload: {
        kind: 'verification_decision',
        decision: 'continue',
        rounds: state.rounds,
        unresolvedImportant: state.unresolved.length,
      },
    });
    this.notify(taskId);
    const directive = [
      `只读验证已连续 ${state.rounds} 轮未通过，用户在任务页页头点击了「继续修复」：系统已重置验证轮次、任务回到执行中，请继续完成修复。`,
      `最新一轮验证未解决的重要 findings（共 ${state.unresolved.length} 项，请逐条修复，同类问题一并修复，不要只改一处）：`,
      findingsText,
    ].join('\n');
    this.launchCoordinator(taskId, { systemDirective: directive });
    return this.getWorkflow(taskId);
  }

  /**
   * 验证连续达上限后的用户决策（任务页）：打回重做。
   * 与「继续修复」同样的复位：用户填写的 reason 原文落 role:'user'，走系统通道携带未解决 findings；
   * 未填写 reason 时为纯系统触发（不写任何消息，只经 systemDirective 驱动本轮）。
   */
  async reworkAfterVerificationCap(taskId: string, reason?: string): Promise<WorkflowView> {
    this.requireVerificationDecision(taskId);
    await this.stopPendingRunForDecision(taskId);
    const state = this.requireVerificationDecision(taskId);
    const userNote = cleanText(reason, 8000);
    const defaultNote = `当前交付未通过只读验证（连续 ${state.rounds} 轮未通过），请按未解决的问题重新修改后再提交验收。`;
    this.reopenForVerificationDecision(state);
    const findingsText = this.formatUnresolvedFindingsForText(state.unresolved);
    this.recordEvent(taskId, {
      type: 'rework_requested',
      phase: 'accept',
      actorKind: 'user',
      actorName: '你',
      title: '你决定打回重做（验证连续未通过）',
      detail: userNote || defaultNote,
      status: 'failed',
      payload: {
        kind: 'verification_decision',
        decision: 'rework',
        rounds: state.rounds,
        unresolvedImportant: state.unresolved.length,
      },
    });
    this.notify(taskId);
    const directiveLines = [
      userNote
        ? `用户没有接受当前交付（此前只读验证已连续 ${state.rounds} 轮未通过），决定打回重做；修改要求见最近一条用户消息原文。请保留已经正确的部分，据此调整并重新完成验证。`
        : `用户没有接受当前交付（此前只读验证已连续 ${state.rounds} 轮未通过），决定打回重做：${defaultNote}`,
      `最新一轮验证未解决的重要 findings（共 ${state.unresolved.length} 项，请逐条修复，同类问题一并修复，不要只改一处）：`,
      findingsText,
    ];
    const directive = directiveLines.join('\n');
    this.launchCoordinator(taskId, userNote ? { userText: userNote, systemDirective: directive } : { systemDirective: directive });
    return this.getWorkflow(taskId);
  }

  /**
   * 验证连续达上限后的用户决策（任务页）：验收当前交付（豁免验证门禁）。
   * 不跑验证、不改代码：计划置 completed（清 pause/error、autoReworkCount=0、degraded=true）、移到 done 阶段；
   * 插入完成汇报（明确写「本次交付未通过只读验证」，绝不写成验证通过），写 task_completed 与用户决策审计事件。
   * 之后由用户在任务页点击「确认完成」（forceComplete()）正式收口（不自动 commit / merge / push；此时 phase=awaiting_acceptance）。
   */
  async acceptCurrentDelivery(taskId: string): Promise<WorkflowView> {
    this.requireVerificationDecision(taskId);
    await this.stopPendingRunForDecision(taskId);
    const state = this.requireVerificationDecision(taskId);
    const { row, plan, record, unresolved, rounds } = state;
    const board = this.boardOf(row);
    const doneStage = board?.stages.find((s) => s.kind === 'done') ?? null;
    this.yieldAutoContinues.delete(taskId);
    this.savePlan(plan, {
      status: 'completed',
      pauseKind: null,
      pauseReason: null,
      error: null,
      autoReworkCount: 0,
      degraded: true,
    });
    if (doneStage && row.taskStatus !== doneStage.id) this.store.updateTask(taskId, { status: doneStage.id });
    const unresolvedText = this.formatUnresolvedFindingsForText(unresolved);
    const verificationSummary = record?.summary ? snippet(record.summary, 600) : '无结构化验证记录';
    const reportId = `rep-${randomUUID().slice(0, 8)}`;
    const reportSummary = `只读验证连续 ${rounds} 轮未通过（${unresolved.length} 项未解决），你决定验收当前交付：本次交付未通过只读验证，已按你的选择豁免验证门禁进入待验收。`;
    const reportBody = [
      `只读验证连续 ${rounds} 轮未通过（${unresolved.length} 项未解决的重要问题），用户决定验收当前交付，本次交付未通过只读验证。`,
      `最新一轮验证摘要（第 ${record?.round ?? rounds} 轮，未通过）：${verificationSummary}`,
      '未解决的问题：',
      unresolvedText,
      '',
      '说明：本次验收由用户在任务页页头点击「验收当前交付（豁免验证门禁）」，系统未再运行只读验证、未修改代码；请查看改动与验证结论后再决定是否正式验收。',
    ].join('\n');
    this.store.insertReport({
      id: reportId,
      taskId,
      title: COMPLETION_REPORT_TITLE,
      summary: reportSummary,
      body: reportBody,
      createdAt: now(),
      readAt: null,
    });
    this.recordEvent(taskId, {
      type: 'info',
      phase: 'accept',
      actorKind: 'agent',
      actorName: '系统',
      title: `任务完成通知：${COMPLETION_REPORT_TITLE}`,
      detail: reportSummary,
      status: 'info',
      payload: { kind: 'report', reportId },
    });
    this.recordEvent(taskId, {
      type: 'info',
      phase: 'accept',
      actorKind: 'user',
      actorName: '你',
      title: '你决定验收当前交付（豁免验证门禁）',
      detail: `只读验证连续 ${rounds} 轮未通过（${unresolved.length} 项未解决的重要问题），用户选择验收当前交付；本次交付未通过只读验证。`,
      status: 'done',
      payload: {
        kind: 'verification_override',
        rounds,
        unresolvedImportant: unresolved.length,
      },
    });
    this.recordEvent(taskId, {
      type: 'info',
      phase: 'accept',
      actorKind: 'agent',
      actorName: '系统',
      title: '用户决定验收当前交付，任务进入待用户验收',
      detail: reportSummary,
      status: 'done',
      payload: {
        kind: 'task_completed',
        reportId,
        verificationOverride: true,
        rounds,
        unresolvedImportant: unresolved.length,
      },
    });
    this.notify(taskId);
    return this.getWorkflow(taskId);
  }

  /** 成果事实包：代码当前位置、改动概况、最近验证结论、git 习惯与交付状态（只读）。 */
  async getOutcome(taskId: string): Promise<TaskOutcomeView> {
    this.requireTask(taskId);
    return buildTaskOutcome(this.store, taskId);
  }

  /** git_deliver 工具：按需触发 commit / merge / push 交付动作，等待完成后返回结果。 */
  private async gitDeliver(ctx: WorkflowHookContext, args: any): Promise<ToolExecutionResult> {
    const taskId = ctx.taskId;
    const action = typeof args?.action === 'string' ? args.action.trim() : '';
    if (action !== 'commit' && action !== 'merge' && action !== 'push') {
      return { success: false, error: `git_deliver 的 action 必须是 commit / merge / push，收到：${action || '(空)'}` };
    }
    const confirmed = args?.confirmed === true;
    const commitMessage =
      typeof args?.commit_message === 'string'
        ? args.commit_message
        : typeof args?.commitMessage === 'string'
          ? args.commitMessage
          : undefined;
    try {
      const res = await this.delivery.startAction(taskId, action as DeliveryAction, { confirmed, commitMessage });
      if (!res.started) {
        if (res.needsConfirmation) {
          return {
            success: false,
            error: `${res.reason ?? '该 git 交付动作需要用户确认'}。请先调用 ask_user 征得用户同意，再带 confirmed: true 重新调用 git_deliver。`,
          };
        }
        return { success: false, error: res.reason ?? '交付动作未能启动' };
      }
      await this.delivery.waitForIdle(taskId);
      const delivery = this.delivery.getDelivery(taskId);
      if (delivery && delivery.status === 'failed') {
        return {
          success: false,
          error: delivery.error ?? `${action} 失败`,
          result: `交付动作 ${action} 失败：${delivery.error ?? '未知错误'}`,
          metadata: { action, delivery },
        };
      }
      const outcome = await buildTaskOutcome(this.store, taskId).catch(() => null);
      const lines = [`交付动作 ${action} 完成（状态：${delivery?.status ?? '未知'}）。`];
      if (delivery?.commit) lines.push(`任务分支提交：${delivery.commit}`);
      if (delivery?.mergeCommit) lines.push(`基线合并提交：${delivery.mergeCommit}`);
      if (delivery?.pushedAt) lines.push(`推送时间：${new Date(delivery.pushedAt).toISOString()}`);
      if (outcome?.git) {
        lines.push(
          `当前分支：${outcome.git.branch}（基线 ${outcome.git.baseBranch}），工作区：${outcome.git.workDir}${outcome.git.dirty ? '（有未提交改动）' : '（干净）'}，领先基线 ${outcome.git.commitsAhead} 个提交`
        );
      }
      this.notify(taskId);
      return { success: true, result: lines.join('\n'), metadata: { action, delivery, outcome } };
    } catch (e) {
      return { success: false, error: errText(e) };
    }
  }

  /** 验收打回 / 用户要求继续修改：把用户原话发给总控并继续推进任务。 */
  rework(taskId: string, reason?: string): WorkflowView {
    const note = cleanText(reason, 8000);
    return this.reworkWithInput(taskId, note ? { userText: note } : null);
  }

  /**
   * 打回/反馈重开的公共实现：
   * - input.userText：用户原话（原文落 role:'user'，系统说明走 systemDirective）；
   * - input.directive：本轮系统指令（不落库）。仅在无用户原话，或调用方自带与用户原话配套的指令时传入
   *   （如代码评审批注：用户原文是批注列表，处理指令由系统整理后经 systemDirective 交付）；
   * - input.record：仅用于任务事件 detail 兜底（不落任何 role:'system' 消息）；
   * - input 为 null：未填写原因 → BadRequestError（校验顺序与原实现一致，先校验任务/阶段/计划）；
   * - 无用户原话的系统输入：{ directive }，不写任何对话消息，只经 systemDirective 驱动本轮。
   */
  private reworkWithInput(
    taskId: string,
    input: { userText?: string; directive?: string; record?: string } | null
  ): WorkflowView {
    const row = this.requireTask(taskId);
    if (this.busy.has(taskId)) throw new ConflictError('任务工作流正在运行中，请等待或先暂停');
    if (this.safeWorkers(taskId).some((w) => w.status === 'running' || w.status === 'queued')) {
      throw new ConflictError('仍有子代理在运行，请先等待或暂停任务');
    }
    const board = this.boardOf(row);
    if (!board) throw new BadRequestError('任务未绑定有效的看板');
    const stage = board.stages.find((s) => s.id === row.taskStatus);
    if (!stage || stage.kind === 'cancelled') {
      throw new BadRequestError(stage?.kind === 'cancelled' ? '任务已取消' : '任务未绑定有效的看板阶段');
    }
    const plan = this.store.getTaskPlan(taskId);
    if (!plan) throw new BadRequestError('当前任务还没有可打回的交付物');
    const note = cleanText(input?.userText, 8000);
    const systemDirective = cleanText(input?.directive, 8000);
    if (!note && !systemDirective) throw new BadRequestError('请填写打回原因或需要修改的内容');
    const wasAccepted = plan.acceptedAt != null;
    if (wasAccepted) {
      if (this.delivery.isRunning(taskId)) {
        throw new ConflictError('git 交付动作正在进行中，请等待完成后再提交修改要求');
      }
      this.store.deleteTaskDelivery(taskId);
    }
    const target = board.stages.find((s) => s.kind === 'execution') ?? board.stages.find((s) => s.kind === 'planning');
    if (target && row.taskStatus !== target.id) this.store.updateTask(taskId, { status: target.id });
    this.savePlan(plan, {
      status: this.planStatusForStage(target?.kind ?? 'execution'),
      pauseKind: null,
      pauseReason: null,
      error: null,
      acceptedAt: null,
      reworkCount: (plan.reworkCount ?? 0) + 1,
      autoReworkCount: 0,
      // 重新进入执行：清掉此前「验收当前交付（豁免验证门禁）」的标记，后续完成仍要走完整验证门禁。
      degraded: false,
      updatedAt: now(),
    });
    // 用户已对当前交付提出反馈，该任务未读的总控汇报视为已处理：收件箱自动消项（任务页仍保留汇报记录）。
    this.store.markReportsReadByTask(taskId);
    this.recordEvent(taskId, {
      type: 'rework_requested',
      phase: 'accept',
      actorKind: 'user',
      actorName: '你',
      title: wasAccepted ? '验收后提出反馈，任务重新进入执行' : '验收未通过，打回重做',
      detail: note || cleanText(input?.record, 8000) || systemDirective,
      status: wasAccepted ? 'info' : 'failed',
    });
    this.notify(taskId);
    if (note) {
      const directive =
        systemDirective ||
        (wasAccepted
          ? '用户此前已经验收当前交付，但实际查看效果后提出了反馈（见最近一条用户消息原文）。请在保留已完成成果的基础上，在本任务中继续修改：先确认当前工作区与基线（验收不会自动提交或合并：用户可能已自行提交/合并，也可能改动仍留在任务分支，请先用 git 状态核对），完成后重新验证并提交验收。'
          : '用户打回了当前交付并提出了修改要求（见最近一条用户消息原文）。请保留已经正确的部分，据此调整并重新完成验证。');
      this.launchCoordinator(taskId, {
        userText: note,
        systemDirective: directive,
      });
    } else {
      this.launchCoordinator(taskId, { systemDirective });
    }
    return this.getWorkflow(taskId);
  }

  /**
   * 验收通过（阶段已完成）后用户继续在任务里反馈：重新打开任务（回到执行中、清空 acceptedAt、复位旧交付记录），
   * 必要时重建已清理的隔离 worktree，再把反馈交给总控在同一任务上下文中继续修改。
   */
  async continueAfterAcceptance(
    taskId: string,
    content: unknown,
    opts: { attachmentIds?: string[] } = {}
  ): Promise<{ runId: string; message: UiMessage; eventSeq: number }> {
    const row = this.requireTask(taskId);
    if (row.archivedAt !== null) throw new BadRequestError('任务已归档，请先恢复后再继续反馈');
    if (this.busy.has(taskId) || this.mergeAssisting.has(taskId)) {
      throw new ConflictError('任务正在运行中，请等待当前轮次结束再继续反馈');
    }
    if (this.safeWorkers(taskId).some((w) => w.status === 'running' || w.status === 'queued')) {
      throw new ConflictError('仍有子代理在运行，请先等待或暂停任务');
    }
    const board = this.boardOf(row);
    if (!board) throw new BadRequestError('任务未绑定有效的看板');
    const stage = board.stages.find((s) => s.id === row.taskStatus);
    if (!stage || stage.kind === 'cancelled') {
      throw new BadRequestError(stage?.kind === 'cancelled' ? '任务已取消，无法继续反馈' : '任务未绑定有效的看板阶段');
    }
    const plan = this.store.getTaskPlan(taskId);
    if (!plan) throw new BadRequestError('任务还没有可继续修改的交付物');
    if (plan.acceptedAt == null) throw new BadRequestError('任务尚未验收，不能按已完成任务的反馈重新打开');
    if (this.delivery.isRunning(taskId)) {
      throw new ConflictError('git 交付动作正在进行中，请稍候几秒再发送反馈');
    }
    const note = cleanText(content, 8000);
    if (!note) throw new BadRequestError('请填写反馈内容');
    const target = board.stages.find((s) => s.kind === 'execution') ?? board.stages.find((s) => s.kind === 'planning');
    if (!target) throw new BadRequestError('看板没有可用的执行阶段，无法重新打开任务');

    // 先准备好可用工作区，失败时不破坏已完成状态
    await this.ensureTaskWorkspaceForCoordinator(taskId);

    this.store.deleteTaskDelivery(taskId);
    if (row.taskStatus !== target.id) this.store.updateTask(taskId, { status: target.id });
    this.savePlan(plan, {
      status: this.planStatusForStage(target.kind),
      pauseKind: null,
      pauseReason: null,
      error: null,
      acceptedAt: null,
      reworkCount: (plan.reworkCount ?? 0) + 1,
      autoReworkCount: 0,
      // 重新进入执行：清掉此前「验收当前交付（豁免验证门禁）」的标记，后续完成仍要走完整验证门禁。
      degraded: false,
      updatedAt: now(),
    });
    this.recordEvent(taskId, {
      type: 'rework_requested',
      phase: 'accept',
      actorKind: 'user',
      actorName: '你',
      title: '验收后提出反馈，任务重新进入执行',
      detail: note,
      status: 'info',
    });
    this.notify(taskId);

    return this.requireTurnMessage(
      await this.beginCoordinatorRun(taskId, {
        userText: note,
        attachmentIds: opts.attachmentIds,
        systemDirective:
          '用户此前已经验收当前交付，但实际查看效果后提出了反馈（见最近一条用户消息原文）。请在保留已完成成果的基础上，在本任务中继续修改：先确认当前工作区与基线（验收不会自动提交或合并：用户可能已自行提交/合并，也可能改动仍留在任务分支，请先用 git 状态核对），完成后重新验证并提交验收。',
      })
    );
  }

  /**
   * 待验收阶段用户在任务概览对话里提出反馈/修改要求：重新打开任务（回到执行阶段、plan.status 复位），
   * 把未读的总控汇报标记已读（收件箱消项），再把反馈交给总控在同一任务上下文中继续修改。
   */
  async continueFromAwaitingAcceptance(
    taskId: string,
    content: unknown,
    opts: { attachmentIds?: string[] } = {}
  ): Promise<{ runId: string; message: UiMessage; eventSeq: number }> {
    const row = this.requireTask(taskId);
    if (row.archivedAt !== null) throw new BadRequestError('任务已归档，请先恢复后再继续反馈');
    if (this.busy.has(taskId) || this.mergeAssisting.has(taskId)) {
      throw new ConflictError('任务正在运行中，请等待当前轮次结束再继续反馈');
    }
    if (this.safeWorkers(taskId).some((w) => w.status === 'running' || w.status === 'queued')) {
      throw new ConflictError('仍有子代理在运行，请先等待或暂停任务');
    }
    const board = this.boardOf(row);
    if (!board) throw new BadRequestError('任务未绑定有效的看板');
    const stage = board.stages.find((s) => s.id === row.taskStatus);
    if (!stage || stage.kind === 'cancelled') {
      throw new BadRequestError(stage?.kind === 'cancelled' ? '任务已取消，无法继续反馈' : '任务未绑定有效的看板阶段');
    }
    let plan = this.store.getTaskPlan(taskId);
    if (!plan && stage.kind === 'done') plan = this.ensurePlan(taskId, { status: 'completed' });
    if (!plan) throw new BadRequestError('任务还没有可继续修改的交付物');
    if (plan.acceptedAt != null) throw new BadRequestError('任务已验收完成，请在已完成任务里继续反馈');
    const note = cleanText(content, 8000);
    if (!note) throw new BadRequestError('请填写反馈内容');
    const target = board.stages.find((s) => s.kind === 'execution') ?? board.stages.find((s) => s.kind === 'planning');
    if (!target) throw new BadRequestError('看板没有可用的执行阶段，无法重新打开任务');

    // 先准备好可用工作区，失败时不破坏当前待验收状态。
    await this.ensureTaskWorkspaceForCoordinator(taskId);

    if (row.taskStatus !== target.id) this.store.updateTask(taskId, { status: target.id });
    this.savePlan(plan, {
      status: this.planStatusForStage(target.kind),
      pauseKind: null,
      pauseReason: null,
      error: null,
      acceptedAt: null,
      reworkCount: (plan.reworkCount ?? 0) + 1,
      autoReworkCount: 0,
      // 重新进入执行：清掉此前「验收当前交付（豁免验证门禁）」的标记，后续完成仍要走完整验证门禁。
      degraded: false,
      updatedAt: now(),
    });
    // 用户已在对话中回应，上一条待验收的汇报视为已处理：收件箱自动消项（任务页的汇报记录仍保留）。
    this.store.markReportsReadByTask(taskId);
    this.recordEvent(taskId, {
      type: 'rework_requested',
      phase: 'accept',
      actorKind: 'user',
      actorName: '你',
      title: '验收阶段提出反馈，任务重新进入执行',
      detail: note,
      status: 'info',
    });
    this.notify(taskId);

    return this.requireTurnMessage(
      await this.beginCoordinatorRun(taskId, {
        userText: note,
        attachmentIds: opts.attachmentIds,
        systemDirective:
          '用户在验收前查看了当前交付，并提出了反馈或修改要求（见最近一条用户消息原文）。请保留已经正确的部分，先确认当前工作区与已有改动，据此继续调整并重新提交验收。',
      })
    );
  }

  /** 有用户原话的一轮必落一条 role:'user' 消息：缺失说明 Runner 契约异常（beginCoordinatorRun 本身允许无 anchor message）。 */
  private requireTurnMessage(turn: {
    runId: string;
    message: UiMessage | null;
    eventSeq: number;
  }): { runId: string; message: UiMessage; eventSeq: number } {
    if (!turn.message) throw new Error('未能创建本轮消息');
    return { runId: turn.runId, message: turn.message, eventSeq: turn.eventSeq };
  }

  /**
   * 检查任务是否已有可用执行目录：
   * - direct 模式要求目录存在，否则抛错；
   * - worktree 模式可用时顺带校正会话绑定并返回 true；已清理/目录丢失返回 false（调用方再异步重建）。
   */
  private isTaskWorkspaceReady(taskId: string): boolean {
    const row = this.store.getSessionRow(taskId);
    if (!row || row.kind !== 'task') return true;
    if (row.gitMode !== 'worktree') {
      if (!row.cwd || !fs.existsSync(row.cwd)) {
        throw new BadRequestError(`任务工作目录不存在：${row.cwd || '(空)'}，无法继续执行`);
      }
      return true;
    }
    const rec = row.worktreeId ? this.store.getWorktreeRecord(row.worktreeId) : null;
    if (rec && rec.removedAt === null && fs.existsSync(rec.path)) {
      if (row.cwd !== rec.path || row.branch !== rec.branch || row.worktreeId !== rec.id) {
        this.store.updateSession(taskId, {
          cwd: rec.path,
          branch: rec.branch,
          baseBranch: rec.baseBranch,
          worktreeId: rec.id,
          gitMode: 'worktree',
          isolation: true,
        });
      }
      return true;
    }
    return false;
  }

  /** worktree 已被交付清理或目录丢失时，按原 repoRoot/baseBranch 为同一任务重建并绑回会话。 */
  private async rebuildTaskWorkspace(taskId: string): Promise<void> {
    const row = this.store.getSessionRow(taskId);
    if (!row || row.kind !== 'task') return;
    const rec = row.worktreeId ? this.store.getWorktreeRecord(row.worktreeId) : null;
    if (rec && rec.removedAt === null) {
      try {
        await cleanupWorktree(this.store, rec.id, { force: true, deleteBranch: true });
      } catch {
        /* 目录已丢失时尽力清理旧记录 */
      }
    }
    let repoRoot = rec?.repoRoot ?? '';
    let baseBranch = rec?.baseBranch ?? row.baseBranch ?? '';
    if (!repoRoot || !baseBranch) {
      const git = await getGitInfo(row.workspacePath, row.baseBranch ?? null);
      if (!git.isRepo || !git.repoRoot || !git.hasCommits || !git.effectiveBaseBranch) {
        throw new BadRequestError('任务工作区不是可用的 Git 仓库，无法为任务重建隔离 worktree');
      }
      repoRoot = repoRoot || (git.repoRoot as string);
      baseBranch = baseBranch || (git.effectiveBaseBranch as string);
    }
    if (!fs.existsSync(repoRoot)) throw new BadRequestError(`主仓库目录不存在：${repoRoot}，无法重建任务工作区`);
    const fresh = await provisionWorktree(this.store, {
      sessionId: taskId,
      workspaceId: row.workspaceId,
      repoRoot,
      baseBranch,
      title: row.title,
    });
    this.store.updateSession(taskId, {
      cwd: fresh.path,
      branch: fresh.branch,
      baseBranch: fresh.baseBranch,
      worktreeId: fresh.id,
      gitMode: 'worktree',
      isolation: true,
    });
    if (fresh.baseSync?.note) {
      // 重建工作区时同样把开工同步提示（远端领先 / fetch 降级 / 分叉）记入任务时间线。
      this.recordEvent(taskId, {
        type: 'info',
        phase: 'execute',
        actorKind: 'system',
        actorName: '开工同步',
        title: '开工同步提示',
        detail: fresh.baseSync.note,
        status: 'info',
      });
    }
  }

  /** 确保任务有可用的执行目录（必要时重建已清理的隔离 worktree）。 */
  private async ensureTaskWorkspaceForCoordinator(taskId: string): Promise<void> {
    if (!this.isTaskWorkspaceReady(taskId)) await this.rebuildTaskWorkspace(taskId);
  }

  /**
   * 待验收阶段（plan.status=completed 或任务停在 done 阶段，且尚未验收）收到用户输入时重新打开任务：
   * 切回执行阶段、复位计划状态，并把未读的总控汇报标记已读（收件箱消项）。返回是否确实重开了任务。
   */
  private reopenAwaitingAcceptance(taskId: string): boolean {
    const row = this.store.getSessionRow(taskId);
    if (!row || row.kind !== 'task') return false;
    const board = this.boardOf(row);
    if (!board) return false;
    const stage = board.stages.find((s) => s.id === row.taskStatus);
    if (!stage || stage.kind === 'cancelled') return false;
    const plan = this.store.getTaskPlan(taskId);
    if (plan?.acceptedAt != null || plan?.status === 'cancelled') return false;
    if (!(plan?.status === 'completed' || stage.kind === 'done')) return false;
    const target = board.stages.find((s) => s.kind === 'execution') ?? board.stages.find((s) => s.kind === 'planning');
    if (!target) return false;
    if (row.taskStatus !== target.id) this.store.updateTask(taskId, { status: target.id });
    this.savePlan(plan ?? this.ensurePlan(taskId, { status: 'completed' }), {
      status: this.planStatusForStage(target.kind),
      pauseKind: null,
      pauseReason: null,
      error: null,
      acceptedAt: null,
      reworkCount: (plan?.reworkCount ?? 0) + 1,
      autoReworkCount: 0,
      degraded: false,
      updatedAt: now(),
    });
    this.store.markReportsReadByTask(taskId);
    return true;
  }

  /** 向任务追加补充说明（用户原话，原文落 role:'user'）：空闲时直接作为总控的一轮输入，运行中记录为待生效指令。 */
  addInstruction(taskId: string, text: string, maxChars = 2000, directive?: string): WorkflowView {
    this.requireTask(taskId);
    const note = cleanText(text, maxChars);
    if (!note) throw new BadRequestError('补充说明不能为空');
    const t = now();
    try {
      this.store.insertInstruction({
        id: randomUUID(),
        taskId,
        content: note,
        status: 'pending',
        createdAt: t,
        appliedAt: null,
      });
    } catch {
      /* 指令表写入失败不阻塞流程 */
    }
    const idle = !this.busy.has(taskId) && !this.safeWorkers(taskId).some((w) => w.status === 'running' || w.status === 'queued');
    this.recordEvent(taskId, {
      type: 'instruction_added',
      phase: 'execute',
      actorKind: 'user',
      actorName: '你',
      title: '补充了一条要求',
      detail: note,
      status: idle ? 'done' : 'waiting',
    });
    this.notify(taskId);
    if (idle) {
      // 待验收阶段追加补充说明与对话反馈一致：先重开任务回到执行中并让收件箱消项，再交给总控。
      this.reopenAwaitingAcceptance(taskId);
      const curPlan = this.store.getTaskPlan(taskId);
      if (curPlan && (curPlan.autoReworkCount ?? 0) > 0) this.savePlan(curPlan, { autoReworkCount: 0 });
      this.launchCoordinator(taskId, {
        userText: note,
        systemDirective:
          cleanText(directive, 8000) ||
          '用户在任务进行中补充了要求（见最近一条用户消息原文），请纳入后续工作并据此调整。',
      });
    }
    return this.getWorkflow(taskId);
  }

  /**
   * 系统触发的补充说明（不是用户手打的指令）：
   * - 传入 userText（用户原始内容，例如改动页批注列表）：以原文逐字落一条 role:'user' 消息（不拼系统文字），
   *   处理指令仍经 systemDirective 交给模型；
   * - 不传 userText：不写任何对话消息（不落 role:'system' 记录），只把 record 写入 instructions 表与任务事件 detail，
   *   本轮由 systemDirective 驱动。
   */
  private addSystemInstruction(
    taskId: string,
    opts: { record: string; directive: string; userText?: string }
  ): WorkflowView {
    this.requireTask(taskId);
    const record = cleanText(opts.record, 8000);
    const directive = cleanText(opts.directive, 8000);
    const userText = cleanText(opts.userText, 8000);
    if (!record || !directive) throw new BadRequestError('补充说明不能为空');
    const t = now();
    try {
      this.store.insertInstruction({
        id: randomUUID(),
        taskId,
        content: `${record}\n${directive}`.slice(0, 8000),
        status: 'pending',
        createdAt: t,
        appliedAt: null,
      });
    } catch {
      /* 指令表写入失败不阻塞流程 */
    }
    const idle = !this.busy.has(taskId) && !this.safeWorkers(taskId).some((w) => w.status === 'running' || w.status === 'queued');
    this.recordEvent(taskId, {
      type: 'instruction_added',
      phase: 'execute',
      actorKind: 'system',
      actorName: '系统',
      title: '已向总控补充系统说明',
      detail: record,
      status: idle ? 'done' : 'waiting',
    });
    this.notify(taskId);
    if (idle) {
      // 与用户补充说明一致：待验收阶段先重开任务回到执行中并让收件箱消项，再交给总控。
      this.reopenAwaitingAcceptance(taskId);
      const curPlan = this.store.getTaskPlan(taskId);
      if (curPlan && (curPlan.autoReworkCount ?? 0) > 0) this.savePlan(curPlan, { autoReworkCount: 0 });
      this.launchCoordinator(taskId, {
        ...(userText ? { userText } : {}),
        systemDirective: directive,
      });
    }
    return this.getWorkflow(taskId);
  }

  /**
   * 7.0 代码评审批注：把用户在改动页标出的行内批注一次性回传给总控。
   * 空闲且处于待验收/已完成时作为打回反馈触发继续修改；否则作为补充要求进入待生效队列。
   */
  addReviewComments(
    taskId: string,
    commentIds?: string[]
  ): { workflow: WorkflowView; mode: 'rework' | 'instruction'; sent: number; instruction: string } {
    const row = this.requireTask(taskId);
    const board = this.boardOf(row);
    const stage = board?.stages.find((s) => s.id === row.taskStatus);
    if (stage?.kind === 'cancelled') throw new BadRequestError('任务已取消，无法再发送批注');
    const open = this.store.listReviewComments(taskId, 'open');
    let chosen = open;
    if (Array.isArray(commentIds) && commentIds.length > 0) {
      const wanted = new Set(commentIds);
      chosen = open.filter((c) => wanted.has(c.id));
      if (chosen.length !== wanted.size) {
        throw new BadRequestError('部分批注不存在、已发送或已被删除，请刷新改动页后重试');
      }
    }
    if (chosen.length === 0) throw new BadRequestError('没有可发送的批注；请先在改动页添加批注');
    const sorted = [...chosen].sort(
      (a, b) => a.filePath.localeCompare(b.filePath) || a.lineNo - b.lineNo || a.createdAt - b.createdAt
    );
    // 用户原文：批注列表本身（逐条位置 + 批注正文），逐字落一条 role:'user' 消息，不掺系统引导语。
    const commentLines: string[] = [];
    for (const c of sorted) {
      const sideTag = c.side === 'old' ? '（删除行）' : c.side === 'context' ? '（上下文行）' : '（新增行）';
      commentLines.push(`- ${c.filePath}:${c.lineNo}${sideTag}${c.lineText ? ` 「${c.lineText}」` : ''}`);
      commentLines.push(`  批注：${c.body.replace(/\s+/g, ' ').trim()}`);
    }
    const userText = commentLines.join('\n');
    // 完整处理指令（系统引导语 + 批注列表）：不落库，经 systemDirective 交给模型。
    const instruction = [
      `用户在改动页留下了 ${sorted.length} 条代码评审批注。请逐条核对对应文件与行（行号基于当前改动视图，行文本用于定位），按批注意见修改代码并验证；如果某条批注需要澄清或你判断不需要修改，请说明理由，不要静默忽略。处理完后在总结中列出每条批注的处理结果。`,
      '',
      ...commentLines,
    ].join('\n');
    if (instruction.length > 8000) {
      throw new BadRequestError(
        `批注内容总长度超过 8000 字（当前 ${instruction.length} 字），请减少本次发送的批注或精简文字后重试`
      );
    }
    const busy = this.busy.has(taskId);
    const plan = this.store.getTaskPlan(taskId);
    const awaitingAcceptance = !busy && !!plan && (stage?.kind === 'done' || plan.status === 'completed');
    const mode: 'rework' | 'instruction' = awaitingAcceptance ? 'rework' : 'instruction';
    // 批注列表是用户原文（落 role:'user' 消息）；处理指令走 systemDirective；record 只用于事件 detail（不落系统消息）。
    const record = `已发送 ${sorted.length} 条代码评审批注给总控，请逐条处理并在总结中列出处理结果。`;
    if (mode === 'rework') this.reworkWithInput(taskId, { userText, directive: instruction, record });
    else this.addSystemInstruction(taskId, { directive: instruction, record, userText });
    const ids = sorted.map((c) => c.id);
    this.store.markReviewCommentsSent(ids);
    this.recordEvent(taskId, {
      type: 'info',
      phase: mode === 'rework' ? 'accept' : 'execute',
      actorKind: 'system',
      actorName: '系统',
      title: `已发送 ${ids.length} 条代码评审批注`,
      detail: instruction,
      status: 'done',
    });
    this.notify(taskId);
    return { workflow: this.getWorkflow(taskId), mode, sent: ids.length, instruction };
  }

  // ------------------------------------------------------------------ 检查点

  async createCheckpoint(taskId: string, body?: any): Promise<WorkflowView> {
    const row = this.requireTask(taskId);
    this.assertIdleForCheckpoint(taskId);
    if (!row.cwd) throw new BadRequestError('任务没有可访问的工作区目录');
    const label = cleanText(body?.label, 120) || '手动检查点';
    const reason = cleanText(body?.reason, 1000);
    try {
      await this.saveCheckpoint(row, 'manual', label, reason, this.completedThrough(taskId), 'user');
    } catch (e) {
      throw new BadRequestError(`无法创建检查点：${errText(e)}`);
    }
    this.notify(taskId);
    return this.getWorkflow(taskId);
  }

  /** 把任务工作区回滚到某个检查点：先自动备份当前工作区（pre_rollback），再恢复文件。 */
  async rollbackCheckpoint(taskId: string, checkpointId: string): Promise<WorkflowView> {
    const row = this.requireTask(taskId);
    this.assertIdleForCheckpoint(taskId);
    if (!row.cwd) throw new BadRequestError('任务没有可访问的工作区目录');
    const target = this.store.getTaskCheckpoint(checkpointId);
    if (!target || target.taskId !== taskId) throw new NotFoundError('检查点不存在');
    const backupLabel = `回滚到「${snippet(target.label, 60)}」前自动备份`;
    let backupId = '';
    try {
      const backup = await this.saveCheckpoint(
        row,
        'pre_rollback',
        backupLabel,
        `自动保存回滚前的工作区（目标检查点：${target.label}）`,
        this.completedThrough(taskId),
        'system'
      );
      backupId = backup?.id ?? '';
      await restoreWorktreeSnapshot(row.cwd, target.commit);
    } catch (e) {
      throw new BadRequestError(`回滚失败：${errText(e)}`);
    }
    this.store.deleteTaskArtifactsAfter(taskId, target.createdAt);
    const plan = this.store.getTaskPlan(taskId);
    if (plan) {
      this.savePlan(plan, {
        status: 'paused',
        pauseKind: 'manual',
        pauseReason: `已回滚到检查点「${snippet(target.label, 80)}」；确认工作区后点击继续`,
        error: null,
        acceptedAt: null,
      });
    }
    const board = this.boardOf(row);
    const stage = board?.stages.find((s) => s.kind === 'execution') ?? board?.stages.find((s) => s.kind === 'planning');
    if (stage && row.taskStatus !== stage.id) this.store.updateTask(taskId, { status: stage.id });
    this.recordEvent(taskId, {
      type: 'checkpoint_restored',
      phase: 'execute',
      actorKind: 'user',
      actorName: '你',
      title: `已回滚到检查点「${snippet(target.label, 100)}」`,
      detail: `工作区已恢复到该快照；回滚前的状态已自动备份为检查点「${backupLabel}」，可再次回滚找回。`,
      status: 'done',
      payload: { checkpointId: target.id, backupCheckpointId: backupId },
    });
    this.notify(taskId);
    return this.getWorkflow(taskId);
  }

  private assertIdleForCheckpoint(taskId: string): void {
    if (this.busy.has(taskId) || this.safeWorkers(taskId).some((w) => w.status === 'running' || w.status === 'queued')) {
      throw new ConflictError('任务正在运行；请先暂停或等待子代理结束再操作检查点');
    }
  }

  /** 兼容旧计划序号语义：新工作流无步骤，以已合并且无未合并改动的 worker 数量近似完成进度。 */
  private completedThrough(taskId: string): number {
    return this.safeWorkers(taskId).filter((w) => w.status === 'merged' || w.status === 'reported').length;
  }

  private async saveCheckpoint(
    row: SessionRow,
    kind: CheckpointKind,
    label: string,
    reason: string,
    completedThrough: number,
    actorKind: 'system' | 'user'
  ): Promise<TaskCheckpoint> {
    if (!row.cwd) throw new Error('任务没有工作区目录');
    const id = randomUUID();
    const t = now();
    const snap = await saveWorktreeSnapshot(row.cwd, row.id, id, `StarUp ${kind}：${label}`);
    const cp: TaskCheckpoint = {
      id,
      taskId: row.id,
      stepId: null,
      kind,
      label,
      reason,
      commit: snap.commit,
      ref: snap.ref,
      branch: snap.branch,
      files: snap.files.slice(0, 500),
      fileCount: snap.files.length,
      insertions: snap.insertions,
      deletions: snap.deletions,
      completedThrough,
      createdAt: t,
    };
    this.store.insertTaskCheckpoint(cp);
    this.recordEvent(row.id, {
      type: 'checkpoint_created',
      phase: 'execute',
      actorKind,
      actorName: actorKind === 'user' ? '你' : '编排器',
      title: `${actorKind === 'user' ? '已保存检查点' : '已自动保存检查点'}：${snippet(label, 100)}`,
      detail: `${snap.files.length} 个文件有变化（+${snap.insertions} / -${snap.deletions}）${reason ? `；${reason}` : ''}`,
      status: 'done',
      payload: { checkpointId: id, kind },
    });
    return cp;
  }

  // ------------------------------------------------------------------ 总控驱动

  /**
   * 公共入口：校验任务/阶段后向总控发起一轮运行，返回即时视图（后台运行）。
   * opts.autoContinue=true 表示编排器因「总控仅输出未完成信号文本」自动续推（不清零续推计数）；
   * 其它调用（start / resume / retry 等用户主动发起的一轮）会把该任务的自动续推计数清零。
   */
  private beginCoordinatorFlow(
    taskId: string,
    input: CoordinatorTurnInput,
    opts: { autoContinue?: boolean } = {}
  ): WorkflowView {
    const row = this.requireTask(taskId);
    if (this.busy.has(taskId)) throw new ConflictError('任务工作流正在运行中，请先等待或暂停');
    const board = this.boardOf(row);
    const stage = board?.stages.find((s) => s.id === row.taskStatus);
    if (!board || !stage) throw new BadRequestError('任务未绑定有效的看板阶段');
    let plan = this.store.getTaskPlan(taskId);
    if (plan?.acceptedAt) throw new BadRequestError('任务已验收交付，无需再次启动');
    if (stage.kind === 'done') throw new BadRequestError('任务已完成，不能再次启动自动流程');
    if (stage.kind === 'cancelled') throw new BadRequestError('任务已取消；请先手动拖到其他阶段再启动');
    if (!plan) plan = this.ensurePlan(taskId, { status: this.planStatusForStage(stage.kind) });
    if (plan.status === 'completed') {
      this.savePlan(plan, { status: this.planStatusForStage(stage.kind) });
    }
    if (!opts.autoContinue) this.yieldAutoContinues.delete(taskId);
    this.savePlan(plan, {
      status: this.planStatusForStage(stage.kind),
      pauseKind: null,
      pauseReason: null,
      error: null,
      approvedAt: plan.approvedAt ?? now(),
      autoReworkCount: 0,
      degraded: false,
    });
    this.launchCoordinator(taskId, input);
    return this.getWorkflow(taskId);
  }

  private launchCoordinator(taskId: string, input: CoordinatorTurnInput): void {
    if (this.busy.has(taskId)) return;
    void this.beginCoordinatorRun(taskId, input).catch(() => undefined);
  }

  /**
   * 启动总控一轮并返回已写入的消息与 run（消息/事件由 Runner 落库）；此时 busy 已占位，直到本轮结束才释放。
   * input.userText 非空时以原文落 role:'user' 消息（不前后拼系统文字）；纯系统触发不写任何消息。
   * 总控轮次绝不向任务对话落 role:'system' 消息：系统要求只经 systemDirective 进入本轮 system prompt。
   * 本轮没有落任何消息时（纯系统触发，如 start()/resume()）message 为 null，不影响本轮运行。
   */
  private async beginCoordinatorRun(
    taskId: string,
    input: CoordinatorTurnInput
  ): Promise<{ runId: string; message: UiMessage | null; eventSeq: number }> {
    if (this.busy.has(taskId)) throw new ConflictError('任务工作流正在运行中，请先等待或暂停');
    this.busy.add(taskId);
    this.notify(taskId);
    try {
      if (!this.isTaskWorkspaceReady(taskId)) await this.rebuildTaskWorkspace(taskId);
      const row = this.store.getSessionRow(taskId);
      if (!row) throw new Error('任务不存在');
      const board = this.boardOf(row);
      const stage = board?.stages.find((s) => s.id === row.taskStatus);
      const wf: WorkflowRunInfo = {
        mode: 'coordinator',
        taskId,
        stageId: stage?.id ?? row.taskStatus,
        stepId: null,
      };
      const turnOpts: CoordinatorTurnOptions = {
        ...(input.attachmentIds?.length ? { attachmentIds: input.attachmentIds } : {}),
        ...(input.systemDirective ? { systemDirective: input.systemDirective } : {}),
      };
      const run = await this.runner.runWorkflowTurn(taskId, input.userText ?? null, wf, turnOpts);
      // 本轮可能本来就不落任何消息（纯系统触发且没有用户原话）：允许没有 anchor message，不视为失败。
      const message =
        run.message ??
        [...this.store.listMessages(taskId)]
          .reverse()
          .find((m) => m.role === 'user') ??
        null;
      const info = { runId: run.runId, message, eventSeq: run.eventSeq ?? 0 };
      void (async () => {
        try {
          const out = await run.result;
          if (out && out.status !== 'completed') {
            this.recordEvent(taskId, {
              type: 'info',
              phase: 'execute',
              actorKind: 'system',
              actorName: '编排器',
              title: out.status === 'stopped' ? '总控运行已停止' : '总控运行未正常完成',
              detail: out.error ? snippet(out.error, 500) : '',
              status: out.status === 'failed' ? 'failed' : 'info',
            });
          }
        } catch (e) {
          this.recordEvent(taskId, {
            type: 'failure',
            phase: 'execute',
            actorKind: 'system',
            actorName: '编排器',
            title: '总控运行启动失败',
            detail: snippet(errText(e), 500),
            status: 'failed',
          });
        } finally {
          this.busy.delete(taskId);
          this.notify(taskId);
        }
      })();
      return info;
    } catch (e) {
      this.busy.delete(taskId);
      this.notify(taskId);
      if (this.isDrainRejection(e)) {
        // 应用升级中：运行时排空拒绝新 run —— 记为「更新中断」暂停，新版本运行时会自动续跑。
        this.markInterruptedByUpdate(taskId);
        throw e;
      }
      this.recordEvent(taskId, {
        type: 'failure',
        phase: 'execute',
        actorKind: 'system',
        actorName: '编排器',
        title: '总控运行启动失败',
        detail: snippet(errText(e), 500),
        status: 'failed',
      });
      throw e;
    }
  }

  // ------------------------------------------------------------------ 总控工作流工具

  /** 派发一个子代理（worker）：独立会话，Git 仓库内独立 worktree/分支，完成后由总控合并。 */
  private async dispatchWorker(ctx: WorkflowHookContext, args: any): Promise<ToolExecutionResult> {
    try {
      const taskRow = this.requireTask(ctx.taskId);
      const taskText = cleanText(args?.task, 20000);
      if (!taskText) return { success: false, error: 'task 不能为空：请写清要交给子代理独立完成的工作' };
      const existing = this.safeWorkers(ctx.taskId);
      const activeCount = existing.filter((w) => w.status === 'queued' || w.status === 'running').length;
      if (activeCount >= WORKER_MAX_ACTIVE) {
        return { success: false, error: `同时运行的子代理已达上限（${WORKER_MAX_ACTIVE}），请先等待或合并已有子代理` };
      }
      let name = cleanText(args?.name, 80) || `子代理 ${existing.length + 1}`;
      // 同名时自动追加序号，方便总控按名字区分
      if (existing.some((w) => w.name === name && (w.status === 'queued' || w.status === 'running'))) {
        name = `${name} #${existing.filter((w) => w.name.startsWith(name)).length + 1}`;
      }
      const role = cleanText(args?.role, 80) || '执行子代理';
      const id = `wrk-${randomUUID().slice(0, 8)}`;
      const t = now();
      const workspace = await this.prepareWorkerWorkspace(taskRow, id);
      const worker: WorkflowWorker = {
        id,
        taskId: ctx.taskId,
        name,
        role,
        status: 'queued',
        sessionId: null,
        cwd: workspace.cwd,
        branch: workspace.branch,
        worktreePath: workspace.worktreePath,
        report: null,
        error: null,
        createdAt: t,
        updatedAt: t,
        mergedAt: null,
      };
      this.store.insertWorker(worker);
      this.recordEvent(ctx.taskId, {
        type: 'info',
        phase: 'execute',
        actorKind: 'agent',
        actorName: '总控',
        title: `派发子代理「${name}」`,
        detail: `${role}${workspace.branch ? ` · 分支 ${workspace.branch}` : ' · 共享任务工作目录'}：${snippet(taskText, 500)}${workspace.warning ? `（${workspace.warning}）` : ''}`,
        status: 'running',
        payload: {
          kind: 'worker_dispatch',
          workerId: id,
          name,
          role,
          sessionId: null,
          branch: workspace.branch,
          worktreePath: workspace.worktreePath,
          cwd: workspace.cwd,
          interaction: 'dispatch',
          direction: 'controller_to_worker',
        },
      });
      try {
        // 子代理模型：系统设置绑定且有效的「子代理模型」优先；
        // 否则维持继承约定——用任务行固化的模型覆盖，历史任务未固化时取任务此刻的有效模型。
        const subagentModel = resolveSubagentModel(this.store);
        const taskModel = subagentModel ? null : resolveEffectiveModel(this.store, taskRow);
        const session = await this.runner.createWorkflowSession(taskRow, {
          agentId: COORDINATOR_AGENT_ID,
          title: `子代理 · ${name}`,
          description: role,
          planStepId: id,
          modelConfigId: subagentModel?.configId ?? taskModel?.record.id ?? null,
          modelId: subagentModel?.model ?? taskModel?.model ?? null,
          cwd: workspace.cwd,
          branch: workspace.branch ?? taskRow.branch ?? null,
          gitMode: workspace.branch ? 'worktree' : 'direct',
        });
        this.store.updateWorker(id, { sessionId: session.id, updatedAt: now() });
        const prompt = this.buildWorkerPrompt(worker, taskText);
        void this.startWorkerTurn(id, prompt);
        this.notify(ctx.taskId);
        return {
          success: true,
          result: `已派发子代理「${name}」（id: ${id}${workspace.branch ? `，独立分支 ${workspace.branch}` : '，与任务共享工作目录'}）。它会异步执行；请用 wait_worker 等待其完成（或继续做其他独立工作），完成后用 merge_worker 把成果合并回任务工作目录。`,
          // 结构化子代理元数据：供运行器写入 UiToolCall / LiveToolCall / SSE tool_call_end，前端无需解析文本。
          subagentMeta: {
            kind: 'worker',
            label: name,
            role,
            agentName: name,
            model: subagentModel?.model ?? taskModel?.model ?? null,
            sessionId: session.id,
            workerId: id,
            turns: null,
            durationMs: null,
          },
        };
      } catch (e) {
        this.store.updateWorker(id, { status: 'failed', error: snippet(errText(e), 500), updatedAt: now() });
        if (workspace.worktreePath && workspace.branch && taskRow.cwd) {
          await cleanupStepWorkspace(
            taskRow.cwd,
            { dir: workspace.worktreePath, branch: workspace.branch },
            { throwOnError: false }
          );
        }
        this.recordEvent(ctx.taskId, {
          type: 'failure',
          phase: 'execute',
          actorKind: 'system',
          actorName: '编排器',
          title: `子代理「${name}」启动失败`,
          detail: snippet(errText(e), 500),
          status: 'failed',
          payload: {
            kind: 'worker_start_failed',
            workerId: id,
            workerName: name,
            interaction: 'start_failed',
            direction: 'worker_to_controller',
          },
        });
        this.notify(ctx.taskId);
        return { success: false, error: `子代理启动失败：${snippet(errText(e), 300)}` };
      }
    } catch (e) {
      return { success: false, error: `派发子代理失败：${snippet(errText(e), 300)}` };
    }
  }

  /** 为 worker 准备隔离工作树；任何一步失败都回退为任务工作目录（共享）并给出 warning。 */
  private async prepareWorkerWorkspace(
    taskRow: SessionRow,
    workerId: string
  ): Promise<{ cwd: string; branch: string | null; worktreePath: string | null; warning?: string }> {
    const fallback = { cwd: taskRow.cwd, branch: null, worktreePath: null };
    try {
      if (!taskRow.cwd || !fs.existsSync(taskRow.cwd)) return { ...fallback, warning: '任务工作目录不存在，使用共享目录' };
      const inside = await execGit(taskRow.cwd, ['rev-parse', '--is-inside-work-tree'], { allowFailure: true, timeoutMs: 10000 });
      if (inside.code !== 0 || inside.stdout.trim() !== 'true') return fallback;
      // 先快照任务工作树未提交改动，保证 worker 从最新状态出发
      const st = await execGit(taskRow.cwd, ['status', '--porcelain'], { allowFailure: true, timeoutMs: 20000 });
      if (st.code === 0 && st.stdout.trim()) {
        await execGit(taskRow.cwd, ['add', '-A'], { allowFailure: false, timeoutMs: 60000 });
        const commit = await execGit(
          taskRow.cwd,
          ['-c', 'user.name=StarUp', '-c', 'user.email=starup@local', 'commit', '-m', 'StarUp: 派发子代理前快照任务工作区改动'],
          { allowFailure: true, timeoutMs: 60000 }
        );
        if (commit.code !== 0) return { ...fallback, warning: '任务工作区改动快照提交失败，回退共享目录' };
      }
      const base = await execGit(taskRow.cwd, ['rev-parse', '--verify', 'HEAD'], { allowFailure: true, timeoutMs: 10000 });
      if (base.code !== 0) return { ...fallback, warning: '任务工作区还没有提交，回退共享目录' };
      const baseCommit = base.stdout.trim();
      const common = await execGit(taskRow.cwd, ['rev-parse', '--git-common-dir'], { allowFailure: true, timeoutMs: 10000 });
      const commonDir = path.resolve(taskRow.cwd, common.code === 0 ? common.stdout.trim() || '.git' : '.git');
      const taskShort = taskRow.id.slice(0, 8);
      const worktreeRoot = path.join(commonDir, 'starup-worker-worktrees', taskShort);
      const dir = path.join(worktreeRoot, workerId);
      const branch = `starup-worker-${taskShort}-${workerId.slice(-4)}-${randomUUID().slice(0, 4)}`;
      fs.mkdirSync(worktreeRoot, { recursive: true });
      await createStepWorkspace(taskRow.cwd, { dir, branch, baseCommit });
      return { cwd: dir, branch, worktreePath: dir };
    } catch (e) {
      return { ...fallback, warning: `创建隔离工作树失败，回退共享目录：${snippet(errText(e), 160)}` };
    }
  }

  private buildWorkerPrompt(worker: WorkflowWorker, taskText: string): string {
    const isolation = worker.branch
      ? `你在独立工作树 ${worker.cwd}（分支 ${worker.branch}）中工作。你的改动由总控在完成后合并回任务工作目录；不要自行合并回主分支或推送。`
      : `你与总控共享任务工作目录 ${worker.cwd}。请小心不要覆盖其他并行子代理正在修改的文件。`;
    return [
      `你是总控为任务派发的子代理「${worker.name}」（${worker.role}）。`,
      isolation,
      '',
      `你的任务：`,
      taskText,
      '',
      '工作要求：',
      '1. 直接动手完成上述任务，使用 read / write / edit / glob / grep / bash 等工具；不要执行 git commit / git push / git merge / git checkout / git reset 等改写分支历史的操作。',
      '2. 只改与任务相关的文件，保持现有代码风格；完成后运行相关验证（类型检查 / 构建 / 测试等），如实记录结果。',
      '3. 完成后给出简洁中文汇报，必须包含：做了什么、改动了哪些文件、运行了哪些验证及结果、遗留风险或未完成项。你的最后一条回复会作为汇报交给总控。',
      '4. 如遇无法继续的阻塞（缺少权限、需求矛盾、环境问题），明确说明原因与已完成的进度。',
    ].join('\n');
  }

  private async startWorkerTurn(workerId: string, text: string): Promise<void> {
    const worker = this.store.getWorker(workerId);
    if (!worker || !worker.sessionId) return;
    const token = (this.workerTurnTokens.get(workerId) ?? 0) + 1;
    this.workerTurnTokens.set(workerId, token);
    this.stoppingWorkers.delete(workerId);
    this.store.updateWorker(workerId, { status: 'running', error: null, updatedAt: now() });
    this.notify(worker.taskId);
    try {
      const row = this.requireTask(worker.taskId);
      const stage = this.boardOf(row)?.stages.find((s) => s.id === row.taskStatus);
      const wf: WorkflowRunInfo = {
        mode: 'worker',
        taskId: worker.taskId,
        stageId: stage?.id ?? row.taskStatus,
        stepId: workerId,
      };
      // 子代理是隐藏子会话：派发工单/追问由总控发出（不是用户发言），作为 role:'system' 记录落库并进入模型上下文。
      const run = await this.runner.runWorkflowTurn(worker.sessionId, null, wf, { systemRecord: text });
      this.workerTurns.set(workerId, { token, result: run.result });
      void run.result
        .then((res) => this.onWorkerTurnDone(workerId, token, res))
        .catch((e) => this.onWorkerTurnDone(workerId, token, { status: 'failed', error: errText(e) }));
    } catch (e) {
      this.onWorkerTurnDone(workerId, token, { status: 'failed', error: errText(e) });
    }
  }

  private onWorkerTurnDone(workerId: string, token: number, result: WorkflowTurnResult): void {
    // 过期回合（worker 已重新启动）的回调忽略
    if ((this.workerTurnTokens.get(workerId) ?? 0) !== token) return;
    this.workerTurns.delete(workerId);
    const worker = this.store.getWorker(workerId);
    if (!worker) return;
    const stopping = this.stoppingWorkers.has(workerId);
    const t = now();
    if (stopping) {
      this.store.updateWorker(workerId, { status: 'stopped', updatedAt: t });
      this.stoppingWorkers.delete(workerId);
      this.workerQueues.delete(workerId);
      this.notifyWorkerEvent(workerId, 'info', `子代理「${worker.name}」已停止`, worker.error || '已被总控停止', 'stopped');
      this.notify(worker.taskId);
      return;
    }
    if (result.status === 'completed') {
      const report = this.lastAssistantText(worker.sessionId) || '（子代理未返回文本汇报）';
      this.store.updateWorker(workerId, { status: 'reported', report, error: null, updatedAt: t });
      this.notifyWorkerEvent(
        workerId,
        'info',
        `子代理「${worker.name}」完成并汇报`,
        snippet(report, 4000),
        'done',
        { report: snippet(report, 4000) }
      );
    } else if (result.status === 'stopped') {
      this.store.updateWorker(workerId, { status: 'stopped', error: result.error ?? '运行被停止', updatedAt: t });
      this.notifyWorkerEvent(workerId, 'info', `子代理「${worker.name}」已停止`, result.error ?? '', 'stopped');
    } else {
      this.store.updateWorker(workerId, {
        status: 'failed',
        error: snippet(result.error || '子代理运行失败', 500),
        updatedAt: t,
      });
      this.notifyWorkerEvent(
        workerId,
        'failure',
        `子代理「${worker.name}」运行失败`,
        snippet(result.error || '子代理运行失败', 500),
        'failed'
      );
    }
    this.workerTurns.delete(workerId);
    const queue = this.workerQueues.get(workerId) ?? [];
    if (queue.length > 0) {
      const next = queue.shift() as string;
      if (queue.length === 0) this.workerQueues.delete(workerId);
      else this.workerQueues.set(workerId, queue);
      void this.startWorkerTurn(workerId, next);
      return;
    }
    this.notify(worker.taskId);
  }

  private async messageWorker(ctx: WorkflowHookContext, args: any): Promise<ToolExecutionResult> {
    try {
      const worker = this.requireWorker(ctx.taskId, args?.worker_id ?? args?.workerId);
      if (worker.status === 'merged') {
        return {
          success: false,
          error: `子代理「${worker.name}」的成果已经合并，隔离工作树也已清理；不能继续给它发消息，请按需派发新的子代理。`,
        };
      }
      const message = cleanText(args?.message, 20000);
      if (!message) return { success: false, error: 'message 不能为空' };
      const messageSnippet = snippet(message, 500);
      if (worker.status === 'running' || worker.status === 'queued') {
        const q = this.workerQueues.get(worker.id) ?? [];
        q.push(message);
        this.workerQueues.set(worker.id, q);
        this.store.updateWorker(worker.id, { updatedAt: now() });
        this.recordEvent(ctx.taskId, {
          type: 'info',
          phase: 'execute',
          actorKind: 'agent',
          actorName: '总控',
          title: `向子代理「${worker.name}」发送消息（排队）`,
          detail: messageSnippet,
          status: 'waiting',
          payload: {
            kind: 'worker_message',
            workerId: worker.id,
            workerName: worker.name,
            interaction: 'message',
            direction: 'controller_to_worker',
            queued: true,
            message: messageSnippet,
          },
        });
        this.notify(ctx.taskId);
        return { success: true, result: `已把消息加入子代理「${worker.name}」的队列，将在当前回合结束后送达。` };
      }
      this.recordEvent(ctx.taskId, {
        type: 'info',
        phase: 'execute',
        actorKind: 'agent',
        actorName: '总控',
        title: `向子代理「${worker.name}」发送消息`,
        detail: messageSnippet,
        status: 'running',
        payload: {
          kind: 'worker_message',
          workerId: worker.id,
          workerName: worker.name,
          interaction: 'message',
          direction: 'controller_to_worker',
          queued: false,
          message: messageSnippet,
        },
      });
      this.notify(ctx.taskId);
      void this.startWorkerTurn(worker.id, message);
      return { success: true, result: `已向子代理「${worker.name}」发送新消息并开始新一轮工作；请用 wait_worker 等待其完成。` };
    } catch (e) {
      return { success: false, error: `发送消息失败：${snippet(errText(e), 300)}` };
    }
  }

  private async waitWorkers(ctx: WorkflowHookContext, args: any): Promise<ToolExecutionResult> {
    try {
      const rawIds = args?.worker_ids ?? args?.workerIds;
      const timeoutRaw = Number(args?.timeout_seconds ?? args?.timeoutSeconds ?? WAIT_WORKERS_DEFAULT_SECONDS);
      const timeoutSec = Number.isFinite(timeoutRaw) ? Math.min(120, Math.max(1, Math.round(timeoutRaw))) : WAIT_WORKERS_DEFAULT_SECONDS;
      let ids: string[] = [];
      if (Array.isArray(rawIds) && rawIds.length > 0) {
        ids = rawIds.map((x) => String(x));
        for (const id of ids) this.requireWorker(ctx.taskId, id);
      } else {
        ids = this.safeWorkers(ctx.taskId)
          .filter((w) => w.status === 'running' || w.status === 'queued')
          .map((w) => w.id);
      }
      if (ids.length === 0) {
        const all = this.safeWorkers(ctx.taskId);
        return {
          success: true,
          result: all.length === 0 ? '当前没有子代理。' : `当前没有运行中的子代理。\n${this.formatWorkers(all)}`,
        };
      }
      const start = Date.now();
      const deadline = start + timeoutSec * 1000;
      let pending = this.pendingWorkerIds(ids);
      while (pending.length > 0 && Date.now() < deadline) {
        await delay(200);
        pending = this.pendingWorkerIds(ids);
      }
      const workers = ids.map((id) => this.store.getWorker(id)).filter((w): w is WorkflowWorker => !!w);
      const timedOut = pending.length > 0;
      return {
        success: true,
        result: `子代理状态（等待 ${Math.round((Date.now() - start) / 100) / 10}s${timedOut ? '，等待超时，仍有子代理在运行；可再次调用 wait_worker 继续等待' : ''}）：\n${this.formatWorkers(workers)}`,
      };
    } catch (e) {
      return { success: false, error: `等待子代理失败：${snippet(errText(e), 300)}` };
    }
  }

  private pendingWorkerIds(ids: string[]): string[] {
    return ids.filter((id) => {
      const w = this.store.getWorker(id);
      return !!w && (w.status === 'running' || w.status === 'queued');
    });
  }

  private formatWorkers(workers: WorkflowWorker[]): string {
    return workers
      .map((w) => {
        const stateLabel: Record<string, string> = {
          queued: '排队中',
          running: '运行中',
          idle: '空闲',
          reported: '已汇报（待合并）',
          merged: '已合并',
          stopped: '已停止',
          failed: '失败',
        };
        const body = w.report
          ? snippet(w.report, WORKER_REPORT_MAX_RETURN)
          : w.error
            ? `错误：${snippet(w.error, 600)}`
            : '（暂无汇报）';
        return `- [${w.id}] ${w.name}（${w.role}）｜状态：${stateLabel[w.status] ?? w.status}${w.branch ? `｜分支：${w.branch}` : ''}${w.mergedAt ? `｜已合并于 ${new Date(w.mergedAt).toISOString()}` : ''}\n  工作目录：${w.cwd}\n  汇报：${body}`;
      })
      .join('\n');
  }

  private async listWorkers(ctx: WorkflowHookContext, _args: any): Promise<ToolExecutionResult> {
    try {
      const all = this.safeWorkers(ctx.taskId);
      if (all.length === 0) return { success: true, result: '当前任务还没有派发过子代理。' };
      return { success: true, result: this.formatWorkers(all) };
    } catch (e) {
      return { success: false, error: `列出子代理失败：${snippet(errText(e), 300)}` };
    }
  }

  /** 合并子代理成果：提交其工作树改动，把分支 merge --no-ff 回任务工作目录；冲突时自动中止并说明。 */
  private async mergeWorker(ctx: WorkflowHookContext, args: any): Promise<ToolExecutionResult> {
    try {
      const worker = this.requireWorker(ctx.taskId, args?.worker_id ?? args?.workerId);
      if (worker.status === 'running' || worker.status === 'queued') {
        return { success: false, error: `子代理「${worker.name}」仍在运行，请先用 wait_worker 等待其完成或先停止它` };
      }
      if (!worker.branch || !worker.worktreePath) {
        const mergedAt = now();
        this.store.updateWorker(worker.id, { status: 'merged', mergedAt, updatedAt: mergedAt });
        this.notifyWorkerEvent(worker.id, 'info', `子代理「${worker.name}」已完成`, '与任务共享工作目录，成果已直接体现在任务工作区中，无需合并。', 'done', undefined, 'merge');
        this.recordEvent(ctx.taskId, {
          type: 'info',
          phase: 'execute',
          actorKind: 'system',
          actorName: '编排器',
          title: `已合并子代理「${worker.name}」`,
          detail: '该子代理与任务共享工作目录，成果已直接体现在任务工作区中。',
          status: 'done',
          payload: {
            kind: 'worker_merged',
            workerId: worker.id,
            sharedCwd: true,
            interaction: 'merge',
            direction: 'worker_to_controller',
          },
        });
        this.notify(ctx.taskId);
        return { success: true, result: `子代理「${worker.name}」与任务共享工作目录，不需要合并；成果已直接体现在任务工作区中。` };
      }
      const workerBranch = worker.branch;
      const workerWorktree = worker.worktreePath;
      const taskRow = this.requireTask(ctx.taskId);
      const taskCwd = taskRow.cwd || '';
      if (!taskCwd) return { success: false, error: '任务没有工作目录，无法合并子代理成果' };
      // 1. 提交 worker 工作树中的全部改动（含未跟踪文件）
      const st = await execGit(workerWorktree, ['status', '--porcelain'], { allowFailure: true, timeoutMs: 20000 });
      if (st.code !== 0) {
        return { success: false, error: `无法读取子代理工作树状态：${snippet(st.stderr || st.stdout, 300)}` };
      }
      if (st.stdout.trim()) {
        await execGit(workerWorktree, ['add', '-A'], { allowFailure: false, timeoutMs: 60000 });
        const commit = await execGit(
          worker.worktreePath,
          ['-c', 'user.name=StarUp', '-c', 'user.email=starup@local', 'commit', '-m', `StarUp: 子代理「${worker.name}」的工作成果`],
          { allowFailure: true, timeoutMs: 60000 }
        );
        if (commit.code !== 0) {
          return { success: false, error: `提交子代理工作成果失败：${snippet(commit.stderr || commit.stdout, 300)}` };
        }
      }
      const tip = await execGit(workerWorktree, ['rev-parse', '--verify', workerBranch], { allowFailure: true, timeoutMs: 10000 });
      if (tip.code !== 0) {
        return { success: false, error: `子代理分支 ${workerBranch} 不存在或没有提交，无法合并` };
      }
      // 2. 在仓库锁内把 worker 分支合并回任务工作目录
      const merged = await withRepoLock(
        taskCwd,
        async () => {
          const identity = await fallbackGitIdentityArgs(taskCwd);
          const merge = await execGit(
            taskCwd,
            [...identity, 'merge', '--no-ff', '--no-edit', '-m', `StarUp: 合并子代理「${worker.name}」`, workerBranch],
            { allowFailure: true, timeoutMs: 120000 }
          );
          if (merge.code === 0) return { ok: true as const, message: (merge.stdout || merge.stderr).trim() };
          const conflicts = await execGit(taskCwd, ['diff', '--name-only', '--diff-filter=U'], { allowFailure: true, timeoutMs: 20000 });
          const files = conflicts.stdout
            .split(/\r?\n/)
            .map((s) => s.trim())
            .filter(Boolean);
          const mergeHead = await execGit(taskCwd, ['rev-parse', '--verify', '-q', 'MERGE_HEAD'], { allowFailure: true, timeoutMs: 10000 });
          if (mergeHead.code === 0) {
            await execGit(taskCwd, ['merge', '--abort'], { allowFailure: true, timeoutMs: 60000 });
          }
          return { ok: false as const, files, message: (merge.stderr || merge.stdout || '').trim() };
        },
        { timeoutMs: 240000 }
      );
      if (!merged.ok) {
        // 合并失败时保留工作树与分支，总控可读冲突、让 worker 调整或稍后重试合并
        const fileList = merged.files.join('、');
        const detail = fileList
          ? `合并子代理「${worker.name}」发生冲突：${fileList}。`
          : `合并子代理「${worker.name}」失败：${snippet(merged.message, 300)}。`;
        this.notifyWorkerEvent(worker.id, 'failure', `合并子代理「${worker.name}」失败`, detail + ' 已中止合并，任务工作目录未被改动。', 'failed', undefined, 'merge_conflict');
        this.recordEvent(ctx.taskId, {
          type: 'failure',
          phase: 'execute',
          actorKind: 'system',
          actorName: '编排器',
          title: `合并子代理「${worker.name}」失败`,
          detail: detail + ' 已中止合并，任务工作目录未被改动。',
          status: 'failed',
          payload: {
            kind: 'worker_merge_conflict',
            workerId: worker.id,
            conflictFiles: merged.files,
            interaction: 'merge_conflict',
            direction: 'worker_to_controller',
          },
        });
        this.notify(ctx.taskId);
        return {
          success: false,
          error:
            detail +
            ' 已自动中止合并，任务工作目录保持原样。请阅读双方改动后判断：能兼容时可在任务工作目录手动解决冲突或让 worker 调整后重新 merge_worker；若存在功能上的矛盾，请向用户说明冲突点并在对话中沟通取舍。',
        };
      }
      const t = now();
      this.store.updateWorker(worker.id, { status: 'merged', mergedAt: t, error: null, updatedAt: t });
      // 成果已进入任务工作树：清理隔离 worktree 与分支，避免长期堆积；清理失败不影响合并结果
      await cleanupStepWorkspace(
        taskCwd,
        { dir: workerWorktree, branch: workerBranch },
        { throwOnError: false }
      );
      this.notifyWorkerEvent(worker.id, 'info', `子代理「${worker.name}」已合并回任务工作目录`, snippet(merged.message, 600), 'done', undefined, 'merge');
      this.recordEvent(ctx.taskId, {
        type: 'info',
        phase: 'execute',
        actorKind: 'system',
        actorName: '编排器',
        title: `已合并子代理「${worker.name}」`,
        detail: `分支 ${worker.branch} 已合并回任务工作目录（${snippet(merged.message, 300)}）。`,
        status: 'done',
        payload: {
          kind: 'worker_merged',
          workerId: worker.id,
          branch: worker.branch,
          interaction: 'merge',
          direction: 'worker_to_controller',
        },
      });
      this.notify(ctx.taskId);
      return { success: true, result: `已把子代理「${worker.name}」的成果合并回任务工作目录：${snippet(merged.message, 400)}` };
    } catch (e) {
      return { success: false, error: `合并子代理失败：${snippet(errText(e), 300)}` };
    }
  }

  private async stopWorker(ctx: WorkflowHookContext, args: any): Promise<ToolExecutionResult> {
    try {
      const worker = this.requireWorker(ctx.taskId, args?.worker_id ?? args?.workerId);
      if (worker.status !== 'running' && worker.status !== 'queued') {
        return { success: true, result: `子代理「${worker.name}」当前状态为 ${worker.status}，无需停止。` };
      }
      const reason = cleanText(args?.reason, 300) || '已被总控停止';
      this.stopWorkerInternal(worker.id, reason);
      return { success: true, result: `已停止子代理「${worker.name}」。` };
    } catch (e) {
      return { success: false, error: `停止子代理失败：${snippet(errText(e), 300)}` };
    }
  }

  private stopWorkerInternal(workerId: string, reason: string): void {
    const worker = this.store.getWorker(workerId);
    if (!worker) return;
    this.stoppingWorkers.add(workerId);
    this.workerQueues.delete(workerId);
    if (worker.sessionId) {
      try {
        this.runner.stopSession(worker.sessionId);
      } catch {
        /* ignore */
      }
    }
    this.store.updateWorker(workerId, { status: 'stopped', error: snippet(reason, 300), updatedAt: now() });
    this.notifyWorkerEvent(workerId, 'info', `子代理「${worker.name}」已停止`, reason, 'stopped');
    this.notify(worker.taskId);
  }

  /**
   * 总控更新任务进度清单（update_progress）：整表替换 + 落库 + 广播看板/任务页。
   * 校验失败原样返回错误信息且不改库（总控据此修正参数后重试）；系统自动项（只读验证 / 交付）不可写入。
   */
  private updateProgress(ctx: WorkflowHookContext, args: any): ToolExecutionResult {
    try {
      const row = this.requireTask(ctx.taskId);
      if (row.kind !== 'task') return { success: false, error: '只有看板任务可以更新进度清单' };
      const items = parseProgressItems(args?.items);
      const reserved = items.find((item) => AUTO_PROGRESS_TITLES.includes(item.title));
      if (reserved) {
        return {
          success: false,
          error: `第 ${items.indexOf(reserved) + 1} 项：title「${reserved.title}」由系统自动维护（${AUTO_PROGRESS_TITLES.join(' / ')}），请换一个标题；这两项会按事实自动更新。`,
        };
      }
      this.store.setTaskProgressItems(ctx.taskId, items);
      const composed = composeProgressItems(
        items,
        deriveProgressFacts({
          phase: buildPhaseInfo(this.store, row).phase,
          verifying: this.verifying.has(ctx.taskId),
          reviewContent: this.latestVerification(ctx.taskId)?.artifact.content ?? null,
          delivery: toDeliveryView(this.store.getTaskDelivery(ctx.taskId)),
        })
      );
      const completed = composed.filter((item) => item.status === 'done').length;
      const percent = weightedProgressPercent(composed);
      this.notify(ctx.taskId);
      return {
        success: true,
        result: `已更新进度清单：${completed}/${composed.length} 项完成，当前进度 ${percent}%。这是整表替换，下次更新请提交完整清单（未变化的项也要带上）；「只读验证」「交付」两项由系统按事实自动维护，无需你写入。`,
      };
    } catch (e) {
      return { success: false, error: errText(e) };
    }
  }

  /** 总控主动向用户收件箱提交汇报（只在总控认为有必要时调用）。 */
  private async submitReport(ctx: WorkflowHookContext, args: any): Promise<ToolExecutionResult> {
    try {
      this.requireTask(ctx.taskId);
      const title = cleanText(args?.title, 200);
      const summary = cleanText(args?.summary, 2000);
      const body = cleanText(args?.body, 20000);
      if (!title) return { success: false, error: 'title 不能为空' };
      if (!summary) return { success: false, error: 'summary 不能为空：请用一两句话说明需要用户知道什么' };
      const id = `rep-${randomUUID().slice(0, 8)}`;
      const t = now();
      this.store.insertReport({
        id,
        taskId: ctx.taskId,
        title,
        summary,
        body: body || null,
        createdAt: t,
        readAt: null,
      });
      this.recordEvent(ctx.taskId, {
        type: 'info',
        phase: 'feedback',
        actorKind: 'agent',
        actorName: '总控',
        title: `向用户汇报：${title}`,
        detail: summary,
        status: 'info',
        payload: { kind: 'report', reportId: id },
      });
      this.notify(ctx.taskId);
      return {
        success: true,
        result: `已向用户收件箱提交汇报「${title}」。注意：这条汇报会立即进入用户收件箱并触发桌面通知；若任务尚未通过只读验证进入待验收，不要用 submit_report 宣布任务完成或等待验收——任务完成通知由系统在 submit_verification 通过只读验证、complete_task 收口进入待验收后自动发送。除非确有需要用户知晓或决策的事项，否则不要频繁汇报；继续推进任务即可。`,
      };
    } catch (e) {
      return { success: false, error: `提交汇报失败：${snippet(errText(e), 300)}` };
    }
  }

  /**
   * 总控提交只读验证：按当前改动指纹跑一轮独立只读验证子代理（同指纹已有记录则直接复用/回传），
   * 通过后总控再用 complete_task 收口。本工具不改变任务阶段，也不发完成通知。
   */
  private async submitVerification(ctx: WorkflowHookContext, _args?: any): Promise<ToolExecutionResult> {
    try {
      const row = this.requireTask(ctx.taskId);
      if (row.kind !== 'task') return { success: false, error: '只有看板任务可以提交只读验证' };
      const workers = this.safeWorkers(ctx.taskId);
      if (workers.some((w) => w.status === 'running' || w.status === 'queued')) {
        return {
          success: false,
          error: '仍有子代理在运行：请先用 wait_worker 等待它们完成，并决定是否 merge_worker 合并成果后再提交只读验证。',
        };
      }
      const unmerged = workers.filter((w) => w.status === 'reported' && w.branch);
      if (unmerged.length > 0) {
        return {
          success: false,
          error: `以下子代理已汇报但成果尚未合并回任务工作目录：${unmerged
            .map((w) => `「${w.name}」(${w.id})`)
            .join('、')}。请先用 merge_worker 合并，或确认不需要其成果后在汇报/总结中说明；不要丢失已完成的工作。`,
        };
      }
      let plan = this.store.getTaskPlan(ctx.taskId) ?? this.ensurePlan(ctx.taskId);
      if (plan.status === 'cancelled') return { success: false, error: '任务已取消，不能提交只读验证' };
      if (plan.acceptedAt) return { success: false, error: '任务已经验收交付，无需再次提交验证' };
      // 历史遗留的「未提交结构化验证结论」无效记录会污染 autoReworkCount 并把任务卡在 review_failed 暂停态：
      // 检测到最新验证记录属于此类无效记录时清掉被污染的计数与暂停标记，让任务重新验证自愈。
      plan = this.healStaleVerificationCap(ctx.taskId, plan);
      if (this.isVerificationOverrideCompleted(plan)) {
        return {
          success: true,
          result:
            '用户已在任务页决定验收当前交付（豁免只读验证门禁），任务已进入待验收并已发送完成汇报，无需再提交验证、也不会重复发送完成通知。请用简洁的最终回复向用户总结当前交付的成果与仍未解决的验证问题；本轮结束后会立即结束。',
        };
      }
      if (plan.pauseKind === 'review_failed' && (plan.autoReworkCount ?? 0) >= MAX_VERIFICATION_ROUNDS) {
        return { success: false, error: verificationCapGateMessage() };
      }
      const fingerprint = await this.computeWorkspaceFingerprint(row.cwd);
      // 计算指纹期间用户可能已「确认完成」（强制收口）：不再启动验证回合。
      if ((this.store.getTaskPlan(ctx.taskId) ?? plan).acceptedAt) {
        return { success: false, error: '任务已确认完成（用户强制收口），无需再次提交验证' };
      }
      const latest = this.latestVerification(ctx.taskId);
      let latestRecord: VerificationRecord | null = latest?.record ?? null;
      if (isIncompleteVerificationRecord(latestRecord)) {
        // 历史遗留的无效记录（未提交结构化结论）：不短路、不视为已验过，按「没有有效记录」重新拉起验证。
        latestRecord = null;
      }
      if (!latestRecord || latestRecord.fingerprint !== fingerprint) {
        const outcome = await this.runVerificationRound(ctx.taskId, fingerprint);
        if (outcome.paused) return { success: false, error: outcome.error ?? '验证连续未通过，任务已暂停等待用户决策。' };
        if (!outcome.record) {
          // 系统侧失败（未提交结构化结论 / 验证运行失败）：没有可修复的 findings，不计返工，提示重新发起验证。
          return { success: false, error: this.formatVerificationFailure(null, outcome.error ?? '', ctx.taskId) };
        }
        if (!outcome.record.passed) {
          return { success: false, error: this.formatVerificationFailure(outcome.record, outcome.error ?? '', ctx.taskId) };
        }
        // 验证期间用户可能已「确认完成」（强制收口）：不再宣布验证结果（结论仍已落库）。
        if ((this.store.getTaskPlan(ctx.taskId) ?? plan).acceptedAt) {
          return { success: false, error: '任务已确认完成（用户强制收口），无需再次提交验证' };
        }
        return {
          success: true,
          result: `只读验证子代理第 ${outcome.record.round} 轮验证通过：${snippet(outcome.record.summary, 300)}。当前改动已有通过的验证记录，下一步请调用 complete_task 收口（附真实完成摘要）。`,
        };
      }
      if (!latestRecord.passed) {
        // 当前改动已有未通过的验证记录：不重复跑同一改动，直接回传 findings 要求修复后再次 submit_verification。
        return { success: false, error: this.formatVerificationFailure(latestRecord, '', ctx.taskId) };
      }
      return {
        success: true,
        result: `验证记录（第 ${latestRecord.round} 轮）与当前改动一致且已通过，无需重跑只读验证。下一步请调用 complete_task 收口（附真实完成摘要）。`,
      };
    } catch (e) {
      return { success: false, error: `提交只读验证失败：${snippet(errText(e), 300)}` };
    }
  }

  /** 总控确认任务完成（只做收口）：要求当前改动已有通过的只读验证记录，进入待用户验收，随后可由用户「确认完成」收口或打回。 */
  private async completeTask(ctx: WorkflowHookContext, args: any): Promise<ToolExecutionResult> {
    try {
      const row = this.requireTask(ctx.taskId);
      const summary = cleanText(args?.summary, 8000);
      if (!summary) return { success: false, error: 'summary 不能为空：请说明完成了什么、改动了什么、验证结果以及遗留风险' };
      if (row.kind !== 'task') return { success: false, error: '只有看板任务可以标记完成' };
      const workers = this.safeWorkers(ctx.taskId);
      if (workers.some((w) => w.status === 'running' || w.status === 'queued')) {
        return {
          success: false,
          error: '仍有子代理在运行：请先用 wait_worker 等待它们完成，并决定是否 merge_worker 合并成果后再完成任务。',
        };
      }
      const unmerged = workers.filter((w) => w.status === 'reported' && w.branch);
      if (unmerged.length > 0) {
        return {
          success: false,
          error: `以下子代理已汇报但成果尚未合并回任务工作目录：${unmerged
            .map((w) => `「${w.name}」(${w.id})`)
            .join('、')}。请先用 merge_worker 合并，或确认不需要其成果后在汇报/总结中说明；不要丢失已完成的工作。`,
        };
      }
      let plan = this.store.getTaskPlan(ctx.taskId) ?? this.ensurePlan(ctx.taskId);
      if (plan.status === 'cancelled') return { success: false, error: '任务已取消，不能标记完成' };
      if (plan.acceptedAt) return { success: false, error: '任务已经验收交付，无需再次完成' };
      // 历史遗留的「未提交结构化验证结论」无效记录会污染 autoReworkCount 并把任务卡在 review_failed 暂停态：
      // 检测到最新验证记录属于此类无效记录时清掉被污染的计数与暂停标记，让任务重新验证自愈。
      plan = this.healStaleVerificationCap(ctx.taskId, plan);
      // 用户已在任务页选择「验收当前交付（豁免验证门禁）」：任务已是 completed，不再重跑验证、也不重复发完成通知。
      if (this.isVerificationOverrideCompleted(plan)) {
        return {
          success: true,
          result:
            '用户已在任务页决定验收当前交付（豁免只读验证门禁），任务已进入待验收并已发送完成汇报，不会重复发送完成通知。请用简洁的最终回复向用户总结当前交付的成果与仍未解决的验证问题；本轮结束后会立即结束。',
        };
      }
      if (plan.pauseKind === 'review_failed' && (plan.autoReworkCount ?? 0) >= MAX_VERIFICATION_ROUNDS) {
        return { success: false, error: verificationCapGateMessage() };
      }
      // complete_task 只做收口：当前改动必须已有通过的只读验证记录（由 submit_verification 产出）。
      // 没有通过记录时立即失败并提示先调用 submit_verification，绝不在这里拉起验证子代理 / 运行验证。
      const fingerprint = await this.computeWorkspaceFingerprint(row.cwd);
      const latest = this.latestVerification(ctx.taskId);
      let latestRecord: VerificationRecord | null = latest?.record ?? null;
      if (isIncompleteVerificationRecord(latestRecord)) {
        // 历史遗留的无效记录（未提交结构化结论）：不视为已验过，要求先走 submit_verification。
        latestRecord = null;
      }
      if (!latestRecord || latestRecord.fingerprint !== fingerprint) {
        return {
          success: false,
          error:
            '当前改动还没有通过的只读验证记录（未提交验证或改动已变化）：请先调用 submit_verification 提交只读验证，验证通过后再调用 complete_task 收口。',
        };
      }
      if (!latestRecord.passed) {
        return {
          success: false,
          error: `当前改动的最新只读验证记录（第 ${latestRecord.round} 轮）未通过：请调用 submit_verification 查看未解决的重要问题，逐条修复并验证通过后再调用 complete_task 收口。`,
        };
      }
      const verificationNote = `验证记录（第 ${latestRecord.round} 轮）与当前改动一致且已通过。`;
      plan = this.store.getTaskPlan(ctx.taskId) ?? plan;
      // 计算指纹期间用户可能已「确认完成」（强制收口）：不再重复写完成状态、不再补发完成通知。
      if (plan.acceptedAt) return { success: false, error: '任务已确认完成（用户强制收口），无需再次完成' };
      // 重复调用 complete_task 时（计划已是 completed 且未被验收）不重复发送完成通知。
      const alreadyCompleted = plan.status === 'completed';
      this.savePlan(plan, {
        status: 'completed',
        pauseKind: null,
        pauseReason: null,
        error: null,
        autoReworkCount: 0,
        degraded: false,
        summary: summary.slice(0, 2000),
      });
      this.yieldAutoContinues.delete(ctx.taskId);
      // 任务阶段与计划状态保持一致：完成即离开「执行中」，落到看板的「已完成（待你验收）」阶段。
      const board = this.boardOf(row);
      const doneStage = board?.stages.find((s) => s.kind === 'done') ?? null;
      if (doneStage && row.taskStatus !== doneStage.id) {
        this.store.updateTask(ctx.taskId, { status: doneStage.id });
      }
      // 完成通知只在「本次调用把任务从非 completed 变为 completed」时由系统发出：
      // 只读验证可能耗时数分钟甚至返工，完成汇报必须与真正的「待验收」状态一致；
      // 验证失败 / 暂停 / 提前返回的路径都不会走到这里，不会提前发通知。
      let completionReportId: string | null = null;
      if (!alreadyCompleted) {
        completionReportId = `rep-${randomUUID().slice(0, 8)}`;
        const round = latestRecord.round;
        this.store.insertReport({
          id: completionReportId,
          taskId: ctx.taskId,
          title: COMPLETION_REPORT_TITLE,
          summary: `已通过只读验证（第 ${round} 轮），等待你验收：${snippet(summary, 600)}`,
          body: `${summary}\n\n${verificationNote}`,
          createdAt: now(),
          readAt: null,
        });
        this.recordEvent(ctx.taskId, {
          type: 'info',
          phase: 'accept',
          actorKind: 'agent',
          actorName: '系统',
          title: `任务完成通知：${COMPLETION_REPORT_TITLE}`,
          detail: snippet(summary, 600),
          status: 'info',
          payload: { kind: 'report', reportId: completionReportId },
        });
      }
      this.recordEvent(ctx.taskId, {
        type: 'info',
        phase: 'accept',
        actorKind: 'agent',
        actorName: '总控',
        title: '总控确认任务完成，等待用户验收',
        detail: `${summary}\n\n${verificationNote}`,
        status: 'done',
        payload: {
          kind: 'task_completed',
          workerCount: workers.length,
          workerless: workers.length === 0,
          reportId: completionReportId,
        },
      });
      this.notify(ctx.taskId);
      const verifiedResult = `任务已标记为完成并进入待用户验收（${verificationNote}）。${
        completionReportId ? `系统已向用户收件箱发送「${COMPLETION_REPORT_TITLE}」汇报。` : ''
      }不要再用 submit_report 重复宣布任务完成。请用简洁的最终回复向用户总结成果、验证结果与任何遗留风险；本轮结束后会立即结束。`;
      return {
        success: true,
        // 可观测但不改变成功语义：全程未派发 worker 时在返回文案末尾追加提醒，绝不因此拒绝完成。
        result:
          workers.length === 0
            ? `${verifiedResult}注意：本任务全程未派发子代理（workerCount=0）。如属单点小改，请在 summary 中说明未派发原因。`
            : verifiedResult,
      };
    } catch (e) {
      return { success: false, error: `标记任务完成失败：${snippet(errText(e), 300)}` };
    }
  }

  // ------------------------------------------------------------------ 只读验证（结构化验证记录）

  /** 最近一条 review 产物（含旧格式）及其结构化记录（旧格式为 null）。 */
  private latestVerification(taskId: string): { artifact: TaskArtifact; record: VerificationRecord | null } | null {
    try {
      const reviews = this.store.listTaskArtifacts(taskId).filter((a) => a.type === 'review');
      if (reviews.length === 0) return null;
      const artifact = reviews[reviews.length - 1];
      return { artifact, record: parseVerificationRecord(artifact.content) };
    } catch {
      return null;
    }
  }

  /** 任务工作区当前改动指纹：验证记录只对同一指纹的改动有效（HEAD + diff + 未跟踪内容）。 */
  private async computeWorkspaceFingerprint(cwd: string | null | undefined): Promise<string> {
    const base = cwd && fs.existsSync(cwd) ? cwd : '';
    if (!base) return 'no-workspace';
    try {
      const head = await execGit(base, ['rev-parse', '--verify', 'HEAD'], { allowFailure: true, timeoutMs: 10000 });
      if (head.code === 0) {
        const [diff, status] = await Promise.all([
          execGit(base, ['diff', 'HEAD', '--no-color', '--no-ext-diff'], { allowFailure: true, timeoutMs: 30000 }),
          execGit(base, ['status', '--porcelain', '-uall'], { allowFailure: true, timeoutMs: 20000 }),
        ]);
        const hash = createHash('sha1');
        hash.update(head.stdout.trim());
        hash.update('\n');
        hash.update(diff.stdout || '');
        hash.update('\n');
        hash.update(status.stdout || '');
        const untracked = (status.stdout || '')
          .split(/\r?\n/)
          .filter((l) => l.startsWith('?? '))
          .map((l) => l.slice(3).trim().replace(/^"|"$/g, ''));
        for (const rel of untracked.slice(0, 100)) {
          try {
            const full = path.join(base, rel);
            const st = fs.statSync(full);
            if (!st.isFile()) continue;
            hash.update(rel);
            hash.update(String(st.size));
            if (st.size <= 512 * 1024) hash.update(fs.readFileSync(full).subarray(0, 512 * 1024));
          } catch {
            /* 忽略读不到的未跟踪项 */
          }
        }
        return hash.digest('hex');
      }
    } catch {
      /* 非 Git 工作区走目录指纹 */
    }
    try {
      const hash = createHash('sha1');
      let count = 0;
      const walk = (dir: string, prefix: string): void => {
        if (count >= 2000) return;
        let entries: fs.Dirent[];
        try {
          entries = fs.readdirSync(dir, { withFileTypes: true });
        } catch {
          return;
        }
        for (const ent of entries) {
          if (count >= 2000) break;
          if (ent.name === '.git' || ent.name === 'node_modules') continue;
          const full = path.join(dir, ent.name);
          const rel = prefix ? `${prefix}/${ent.name}` : ent.name;
          if (ent.isDirectory()) {
            walk(full, rel);
            continue;
          }
          if (!ent.isFile()) continue;
          try {
            const st = fs.statSync(full);
            hash.update(`${rel}:${st.size}:${Math.trunc(st.mtimeMs)}\n`);
            count += 1;
          } catch {
            /* ignore */
          }
        }
      };
      walk(base, '');
      if (count > 0) return hash.digest('hex');
    } catch {
      /* ignore */
    }
    return 'unreadable';
  }

  private insertVerificationArtifact(taskId: string, record: VerificationRecord, stageId: string | null): TaskArtifact {
    const t = record.reviewedAt ?? now();
    const artifact: TaskArtifact = {
      id: `rev-${randomUUID().slice(0, 8)}`,
      taskId,
      stepId: null,
      stageId,
      type: 'review',
      title: verificationArtifactTitle(record),
      content: formatVerificationContent(record),
      createdAt: t,
    };
    this.store.insertTaskArtifact(artifact);
    return artifact;
  }

  /** 只读验证子代理（review 模式）提交本轮结构化结论：归一、落 review 产物、写 review_submitted 事件。 */
  private recordVerification(ctx: WorkflowHookContext, args: any): ToolExecutionResult {
    try {
      const entry = ctx.stepId ? this.verificationContexts.get(ctx.stepId) : undefined;
      if (!entry) return { success: false, error: '当前不在只读验证回合中，无法记录验证结论' };
      if (entry.recorded) return { success: false, error: '本轮验证结论已提交，不要重复调用 record_verification，请直接结束本轮。' };
      const input = args && typeof args === 'object' ? args : {};
      const dropped = { value: 0 };
      const record = buildVerificationRecord(input, {
        round: entry.round,
        previousFindings: entry.previousFindings,
        previousRound: entry.previousRound,
        reviewedAt: now(),
        fingerprint: entry.fingerprint,
        dropped,
      });
      const artifact = this.insertVerificationArtifact(entry.taskId, record, ctx.stageId);
      entry.recorded = { artifactId: artifact.id, record };
      const unresolved = unresolvedImportant(record.findings);
      this.recordEvent(entry.taskId, {
        type: 'review_submitted',
        phase: 'verify',
        actorKind: 'agent',
        actorName: '只读验证子代理',
        title: artifact.title,
        detail: record.summary,
        status: record.passed ? 'done' : 'failed',
        artifactId: artifact.id,
        payload: {
          passed: record.passed,
          round: record.round,
          findingsTotal: record.findings.length,
          unresolvedImportant: unresolved.length,
          droppedFindings: dropped.value,
          commands: record.commands.length,
        },
      });
      this.notify(entry.taskId);
      const head = record.passed
        ? `已记录第 ${record.round} 轮验证结论：通过。`
        : `已记录第 ${record.round} 轮验证结论：未通过，${unresolved.length} 项未解决的重要问题。`;
      return {
        success: true,
        result: `${head}${dropped.value > 0 ? `（已忽略 ${dropped.value} 条缺少证据/文件/行号的发现）` : ''}请用一两句中文总结结束本轮，不要重复调用本工具。`,
      };
    } catch (e) {
      return { success: false, error: `记录验证结论失败：${snippet(errText(e), 300)}` };
    }
  }

  /**
   * 拉起一轮独立只读验证子代理：全新会话 + review 模式（不能写文件，可运行测试/构建命令），
   * 产出结构化验证记录并写入 task_runs(kind='review')。返回本轮记录与是否因连续失败暂停。
   */
  private async runVerificationRound(
    taskId: string,
    fingerprint: string
  ): Promise<{ record: VerificationRecord | null; artifactId?: string; paused?: boolean; error?: string }> {
    if (this.verifying.has(taskId)) return { record: null, error: '该任务的验证正在进行中，请稍候。' };
    this.verifying.add(taskId);
    let reviewerSessionId: string | null = null;
    let taskRunId: string | null = null;
    /** 只读验证进度旁路的清理函数（退订 reviewer 事件 + 清节流/心跳定时器）。 */
    let stopVerifyProgress: (() => void) | null = null;
    try {
      const taskRow = this.requireTask(taskId);
      const plan = this.healStaleVerificationCap(taskId, this.store.getTaskPlan(taskId) ?? this.ensurePlan(taskId));
      if (plan.status === 'cancelled') return { record: null, error: '任务已取消，不能进行验证。' };
      // 用户已「确认完成」（强制收口）：不再起新的验证回合，避免结论回写已完成的任务。
      if (plan.acceptedAt) return { record: null, error: '任务已确认完成（用户强制收口），无需再进行只读验证。' };
      const failedRounds = plan.autoReworkCount ?? 0;
      if (failedRounds >= MAX_VERIFICATION_ROUNDS) {
        this.pauseForVerificationCap(taskId, plan);
        return {
          record: null,
          paused: true,
          error: verificationCapGateMessage(),
        };
      }
      const reviews = this.store.listTaskArtifacts(taskId).filter((a) => a.type === 'review');
      const round = reviews.length + 1;
      const prevArtifact = reviews.length ? reviews[reviews.length - 1] : null;
      const prevRecord = prevArtifact ? parseVerificationRecord(prevArtifact.content) : null;
      const previousFindings = (prevRecord?.findings ?? []).filter((f) => f.disposition === 'open');
      const startedAt = now();
      const runId = `trun-${randomUUID().slice(0, 8)}`;
      const stageId = taskRow.taskStatus ?? '';
      // 模型继承与子代理一致：设置绑定的子代理模型优先，否则沿用任务行固化的有效模型。
      const subagentModel = resolveSubagentModel(this.store);
      const taskModel = subagentModel ? null : resolveEffectiveModel(this.store, taskRow);
      const reviewer = await this.runner.createWorkflowSession(taskRow, {
        agentId: COORDINATOR_AGENT_ID,
        title: `只读验证 · 第 ${round} 轮`,
        description: '只读验证子代理（review 模式）',
        cwd: taskRow.cwd,
        branch: taskRow.branch ?? null,
        gitMode: 'direct',
        worktreeId: taskRow.worktreeId ?? null,
        modelConfigId: subagentModel?.configId ?? taskModel?.record.id ?? null,
        modelId: subagentModel?.model ?? taskModel?.model ?? null,
      });
      reviewerSessionId = reviewer.id;
      taskRunId = runId;
      this.store.insertTaskRun({
        id: runId,
        taskId,
        stepId: null,
        stageId,
        agentId: COORDINATOR_AGENT_ID,
        kind: 'review',
        status: 'running',
        sessionId: reviewer.id,
        error: null,
        summary: null,
        startedAt,
        finishedAt: null,
      });
      this.verificationContexts.set(reviewer.id, {
        taskId,
        round,
        previousRound: prevRecord?.round ?? null,
        fingerprint,
        previousFindings,
        startedAt,
      });
      this.recordEvent(taskId, {
        type: 'run_started',
        phase: 'verify',
        actorKind: 'agent',
        actorName: '只读验证子代理',
        title: `开始验证 · 第 ${round} 轮`,
        detail: '独立只读验证子代理复核当前改动与验证命令，提交结构化验证结论。',
        status: 'running',
        runId,
      });
      this.notify(taskId);
      // 只读验证进度旁路（纯可见性）：节流映射 reviewer 会话事件为任务会话的 tool_progress。
      stopVerifyProgress = this.startVerifyProgress(taskId, reviewer.id, round, startedAt);
      let turnStatus: WorkflowTurnResult['status'] = 'failed';
      let turnError = '';
      try {
        const prompt = this.buildVerificationPrompt(taskRow, { round, previous: prevRecord, previousFindings });
        // 只读验证子代理是隐藏子会话：验证工单由系统派发（不是用户发言），以 role:'system' 记录落库并进入模型上下文。
        const turn = await this.runner.runWorkflowTurn(
          reviewer.id,
          null,
          {
            mode: 'review',
            taskId,
            stageId: taskRow.taskStatus,
            stepId: reviewer.id,
          },
          { systemRecord: prompt }
        );
        const out = await turn.result;
        turnStatus = out.status;
        turnError = out.error ?? '';
      } catch (e) {
        turnStatus = 'failed';
        turnError = errText(e);
      }
      let entry = this.verificationContexts.get(reviewer.id);
      let record = entry?.recorded?.record ?? null;
      let artifactId = entry?.recorded?.artifactId;
      // 模型正常结束却没提交结构化结论时，在同一 reviewer 会话里提醒一次（上下文仍在），
      // 避免把「只输出了文本结论」误判成验证未通过而生成一条不可修复的失败记录。
      if (!record && turnStatus === 'completed') {
        for (let attempt = 0; attempt < MAX_VERIFICATION_RECORD_NUDGES && !record; attempt += 1) {
          try {
            const nudgeTurn = await this.runner.runWorkflowTurn(
              reviewer.id,
              null,
              {
                mode: 'review',
                taskId,
                stageId: taskRow.taskStatus,
                stepId: reviewer.id,
              },
              { systemRecord: VERIFICATION_RECORD_NUDGE_PROMPT }
            );
            const nudgeOut = await nudgeTurn.result;
            turnStatus = nudgeOut.status;
            turnError = nudgeOut.error ?? '';
          } catch (e) {
            turnStatus = 'failed';
            turnError = errText(e);
          }
          entry = this.verificationContexts.get(reviewer.id);
          record = entry?.recorded?.record ?? null;
          artifactId = entry?.recorded?.artifactId;
        }
      }
      if (!record) {
        // 系统侧失败（验证子代理未提交结构化结论 / 验证运行失败）：
        // 不落绑定当前指纹的「未通过」review 产物、不累加 autoReworkCount、不触发轮次上限暂停——
        // 否则会生成一条没有任何 findings 可修的失败记录，让 submit_verification 反复回传同一条「验证未通过」而死锁。
        const reason =
          turnStatus === 'completed'
            ? '验证子代理未调用 record_verification 提交结构化验证结论（本轮不计入返工，等待重新发起验证）'
            : `验证子代理运行${turnStatus === 'stopped' ? '被停止' : '失败'}，未提交 record_verification 结构化验证结论：${snippet(
                turnError || '未知错误',
                300
              )}（本轮不计入返工，等待重新发起验证）`;
        this.verificationContexts.delete(reviewer.id);
        this.store.updateTaskRun(runId, {
          status: 'failed',
          summary: snippet(reason, 500),
          error: snippet(reason, 500),
          finishedAt: now(),
        });
        this.recordEvent(taskId, {
          type: 'run_finished',
          phase: 'verify',
          actorKind: 'agent',
          actorName: '只读验证子代理',
          title: `验证未完成 · 第 ${round} 轮 · 未提交结构化结论（不计入返工）`,
          detail: reason,
          status: 'failed',
          runId,
          startedAt,
          endedAt: now(),
        });
        this.notify(taskId);
        const why =
          turnStatus === 'completed'
            ? ''
            : `（运行${turnStatus === 'stopped' ? '被停止' : '失败'}：${snippet(turnError || '未知错误', 300)}）`;
        return {
          record: null,
          error: `验证未能完成（系统侧问题，不是代码问题，没有可修复的代码 findings）：验证子代理未提交 record_verification 结构化验证结论${why}。本轮不计入验证未通过轮次，也不计入自动返工次数；请重新调用 submit_verification 发起新的验证（无需先改代码）。若多次仍无法完成，请调用 ask_user 向用户说明这是验证系统侧问题。`,
        };
      }
      this.verificationContexts.delete(reviewer.id);
      const finalPassed = record.passed;
      this.store.updateTaskRun(runId, {
        status: finalPassed ? 'completed' : 'failed',
        summary: snippet(record.summary, 500),
        error: finalPassed ? null : snippet(record.summary, 500),
        finishedAt: now(),
      });
      const freshPlan = this.store.getTaskPlan(taskId) ?? plan;
      // 验证期间用户已「确认完成」（强制收口）：轮次计数与轮次上限暂停都不再回写已完成的任务。
      if (finalPassed) {
        if (freshPlan.acceptedAt == null) this.savePlan(freshPlan, { autoReworkCount: 0 });
      } else if (freshPlan.acceptedAt == null) {
        const nextFailed = (freshPlan.autoReworkCount ?? 0) + 1;
        this.savePlan(freshPlan, { autoReworkCount: nextFailed });
        if (nextFailed >= MAX_VERIFICATION_ROUNDS) this.pauseForVerificationCap(taskId, freshPlan);
      }
      this.recordEvent(taskId, {
        type: 'run_finished',
        phase: 'verify',
        actorKind: 'agent',
        actorName: '只读验证子代理',
        title: `验证结束 · 第 ${round} 轮 · ${finalPassed ? '通过' : '未通过'}`,
        detail: snippet(record.summary, 600),
        status: finalPassed ? 'done' : 'failed',
        runId,
        startedAt,
        endedAt: now(),
      });
      this.notify(taskId);
      return {
        record,
        artifactId,
        paused: !finalPassed && (this.store.getTaskPlan(taskId)?.autoReworkCount ?? 0) >= MAX_VERIFICATION_ROUNDS,
      };
    } catch (e) {
      if (reviewerSessionId) this.verificationContexts.delete(reviewerSessionId);
      if (taskRunId) {
        try {
          this.store.updateTaskRun(taskRunId, { status: 'failed', error: snippet(errText(e), 500), finishedAt: now() });
        } catch {
          /* ignore */
        }
      }
      return { record: null, error: `启动只读验证失败：${snippet(errText(e), 300)}` };
    } finally {
      // 无论正常结束 / record==null / 异常 / 被停止，都先退订再清定时器，结束后绝不再发 tool_progress。
      try {
        stopVerifyProgress?.();
      } catch {
        /* 进度是纯旁路，清理失败不影响验证收尾 */
      }
      this.verifying.delete(taskId);
    }
  }

  /**
   * 启动只读验证进度旁路：订阅 reviewer 会话事件（iteration / tool_call_*），节流映射为
   * 目标任务会话的 tool_progress 事件（2s 节流 + 尾部补发 + 20s 心跳），起始先发一条 step=0。
   * 伪 Runner 未提供 subscribeEvents / emitSessionEvent 时直接跳过；任何失败只影响进度展示。
   * 返回清理函数（退订 + 清定时器），结束后调用即不再发任何事件。
   */
  private startVerifyProgress(
    taskId: string,
    reviewerSessionId: string,
    round: number,
    startedAt: number
  ): (() => void) | null {
    const subscribe = this.runner.subscribeEvents;
    const emit = this.runner.emitSessionEvent;
    if (typeof subscribe !== 'function' || typeof emit !== 'function') return null;
    let reporter: VerifyProgressReporter | null = null;
    let unsubscribe: (() => void) | null = null;
    try {
      reporter = new VerifyProgressReporter({
        round,
        startedAt,
        emit: (payload: VerifyProgressPayload) => emit.call(this.runner, taskId, payload),
      });
      unsubscribe = subscribe.call(this.runner, reviewerSessionId, 0, (ev) => reporter?.push(ev));
      reporter.start();
    } catch {
      try {
        unsubscribe?.();
      } catch {
        /* ignore */
      }
      try {
        reporter?.stop();
      } catch {
        /* ignore */
      }
      return null;
    }
    const cleanup = () => {
      try {
        unsubscribe?.();
      } catch {
        /* ignore */
      }
      try {
        reporter?.stop();
      } catch {
        /* ignore */
      }
    };
    return cleanup;
  }

  private buildVerificationPrompt(
    taskRow: SessionRow,
    opts: { round: number; previous: VerificationRecord | null; previousFindings: VerificationFinding[] }
  ): string {
    const parts: string[] = [];
    parts.push(
      `【只读验证 · 第 ${opts.round} 轮】请以独立、全新上下文的只读验证子代理身份，在总控提交验收前复核本任务的当前交付。`
    );
    const criteria = extractAcceptanceCriteria(taskRow.description);
    parts.push(`任务：${taskRow.title}`);
    if (taskRow.description) parts.push(`任务描述与验收标准：\n${taskRow.description}`);
    parts.push(
      criteria.length
        ? `验收标准清单（固定编号，逐条核对；不得增删或改写编号）：\n${formatAcceptanceCriteriaList(criteria)}`
        : '验收标准清单：任务描述未显式列出编号验收标准，请从任务目标与用户原话拆出可核对条款并逐条给出结论。'
    );
    try {
      // 只取用户真实发言（role:'user'）；系统指令走 systemDirective 不落库，不再靠前缀嗅探过滤。
      const msgs = this.store
        .listMessages(taskRow.id)
        .filter((m) => m.role === 'user' && m.content)
        .slice(-3);
      if (msgs.length) {
        parts.push(
          '最近的用户要求/反馈：\n' +
            msgs.map((m) => `- ${snippet(m.content.replace(/\s+/g, ' '), 800)}`).join('\n')
        );
      }
    } catch {
      /* ignore */
    }
    parts.push(
      `工作区：${taskRow.cwd ?? ''}\n请在该工作目录内用 git status / git diff 查看当前改动并阅读相关源码；不要修改任何文件。`
    );
    if (opts.previous && opts.previousFindings.length) {
      parts.push(
        `上一轮（第 ${opts.previous.round} 轮）未解决的 findings（本轮必须在 findings 中用相同 id 逐条复评：已修复标 fixed；确认误报或有意为之标 disputed 并写 dispositionNote；仍存在标 open；不要重复报告已修复项）：\n` +
          opts.previousFindings
            .map((f) => `- [${f.id}] (${f.severity}) ${f.file}:${f.line} — ${f.title}\n  证据：${snippet(f.evidence, 500)}`)
            .join('\n')
      );
      parts.push(
        '复核重点：本轮只审自上一轮以来新增/变化的改动（重点验证上述未解决 findings 是否已修复，以及这些改动引入的新问题）；已经通过的改动无需重复展开，也不要重复报告已修复项或旧 nit。'
      );
    } else if (opts.previous) {
      parts.push('复核重点：上一轮已通过；本轮只复核自上一轮以来新增/变化的改动及其影响范围，不要重复展开未变化的旧代码。');
    }
    parts.push(
      [
        '验证要求：',
        '1. 对照任务目标与验收标准逐项核对实际改动（重点看 diff 中新增/修改逻辑、边界条件、错误处理、回归风险），不要只评代码风格。summary 必须按上方清单编号逐条给出结论与证据（如「C1 通过：…」「C2 未满足：…」）；清单任一条未满足必须记为一条 important finding（附 file/line/evidence），不得以「基本满足」「部分完成」放过，也不得用 nit 降级。',
        '2. 严重度口径：important 仅用于违反验收标准清单任一条，或改动引入正确性/安全/回归/边界缺陷、必须修复才能验收的真实问题；纯风格偏好、可选优化或超出任务范围的历史问题记为 nit（不阻断）；改动前已存在记为 pre-existing。',
        '3. 实际运行可执行的验证命令（测试、类型检查、构建等，按仓库实际脚本），把命令、退出码与关键输出写入 record_verification 的 commands；不要编造运行结果。',
        '4. 只报真实问题：每条 finding 必须给出 file、line 与 evidence（代码原文或命令输出）；无证据的条目会被系统丢弃。同类问题一次指出所有实例。',
        '5. 结论必须调用 record_verification 恰好一次提交：passed 仅在确实满足验收标准且无未解决 important 问题时为 true；不要为通过而忽略真实问题，也不要为严格堆无证据的 nit。',
        '6. 提交结论后用一两句中文总结结束本轮；你没有修改文件或决定验收的权限。',
      ].join('\n')
    );
    return parts.join('\n\n');
  }

  /**
   * 历史遗留的「未提交结构化验证结论」无效记录若已污染 autoReworkCount / 把任务暂停在 review_failed，
   * 在被污染的计数上重新验证永远不会成功：清掉计数与暂停标记（恢复 executing），让任务重新验证自愈。
   * 仅当最新验证记录属于此类无效记录时才生效，不影响真实 findings 连续未通过的 cap 语义。
   */
  private healStaleVerificationCap(taskId: string, plan: TaskPlan): TaskPlan {
    const latest = this.latestVerification(taskId);
    if (!isIncompleteVerificationRecord(latest?.record)) return plan;
    const polluted = (plan.autoReworkCount ?? 0) > 0 || plan.pauseKind === 'review_failed';
    if (!polluted) return plan;
    const patch: Partial<TaskPlan> = { autoReworkCount: 0 };
    if (plan.pauseKind === 'review_failed') {
      patch.pauseKind = null;
      patch.pauseReason = null;
      patch.error = null;
      if (plan.status === 'paused') patch.status = 'executing';
    }
    return this.savePlan(plan, patch);
  }

  private formatVerificationFailure(record: VerificationRecord | null, errorText: string, taskId?: string): string {
    if (!record) {
      // 系统侧失败（验证子代理未产出结构化结论 / 验证运行失败）：没有可修复的 findings，不拼「请逐条修复以上问题」。
      return snippet(
        errorText ||
          '验证未能完成（系统侧问题，不是代码问题，没有可修复的代码 findings）：验证子代理未提交 record_verification 结构化验证结论。本轮不计入验证未通过轮次，也不计入自动返工次数；请重新调用 submit_verification 发起新的验证（无需先改代码）。若多次仍无法完成，请调用 ask_user 向用户说明这是验证系统侧问题。',
        1200
      );
    }
    const unresolved = unresolvedImportant(record.findings);
    const lines: string[] = [`验证未通过（第 ${record.round} 轮）：${snippet(record.summary, 400)}`];
    if (unresolved.length) {
      lines.push(`未解决的重要问题（${unresolved.length} 项）：`);
      for (const f of unresolved.slice(0, 10)) {
        lines.push(`- [${f.id}] ${f.file}:${f.line} — ${f.title}（证据：${snippet(f.evidence, 200)}）${f.suggestion ? ` 建议：${snippet(f.suggestion, 200)}` : ''}`);
      }
      if (unresolved.length > 10) lines.push(`- 其余 ${unresolved.length - 10} 项见验证产物或「验证」标签页。`);
    }
    const fixed = record.findings.filter((f) => f.disposition === 'fixed').length;
    const disputed = record.findings.filter((f) => f.disposition === 'disputed').length;
    if (fixed || disputed) lines.push(`本轮复评：已修复 ${fixed} 项，已驳回 ${disputed} 项。`);
    if (taskId) {
      try {
        const criteria = extractAcceptanceCriteria(this.store.getSessionRow(taskId)?.description);
        if (criteria.length) {
          lines.push(
            `验收标准清单（逐条对照修复；复验时验证者按同一编号逐条核对）：\n${formatAcceptanceCriteriaList(criteria)}`
          );
        }
      } catch {
        /* 读取任务描述失败时不附加清单，不影响 findings 回传 */
      }
    }
    lines.push(
      '请逐条修复以上问题（同类问题一并修复，不要只改一处），然后再次调用 submit_verification 复验（通过后再调用 complete_task 收口）；不要忽略任何 important 问题，也不要尝试绕过验证。'
    );
    return lines.join('\n');
  }

  private pauseForVerificationCap(taskId: string, plan: TaskPlan): void {
    const latest = this.latestVerification(taskId);
    const current = this.store.getTaskPlan(taskId) ?? plan;
    // 用户已「确认完成」（强制收口）或任务已取消：绝不再把任务写回 review_failed 暂停态。
    if (current.acceptedAt != null || current.status === 'cancelled') return;
    const unresolved = latest?.record ? unresolvedImportant(latest.record.findings) : [];
    const reason = `只读验证连续 ${MAX_VERIFICATION_ROUNDS} 轮未通过，已暂停并在任务页页头等你选择${
      unresolved.length ? `（仍有 ${unresolved.length} 项未解决的重要问题）` : ''
    }。请查看验证结论后在任务页页头选择：继续修复（重置验证轮次并把未解决的问题交给总控修复）、打回重做（附修改要求）、验收当前交付（豁免验证门禁）；也可以在任务页页头取消任务。`;
    this.savePlan(current, {
      status: 'paused',
      pauseKind: 'review_failed',
      pauseReason: reason,
      error: unresolved.length
        ? snippet(unresolved.map((f) => `${f.file}:${f.line} ${f.title}`).join('；'), 500)
        : '验证未通过',
    });
    this.recordEvent(taskId, {
      type: 'paused',
      phase: 'verify',
      actorKind: 'system',
      actorName: '编排器',
      title: '验证连续未通过，已暂停等待你决策',
      detail: reason,
      status: 'failed',
      payload: {
        pauseKind: 'review_failed',
        round: latest?.record?.round ?? null,
        unresolvedImportant: unresolved.length,
      },
    });
    this.notify(taskId);
  }

  /** 总控save_artifact：保存一个交付产物/说明文档。 */
  private saveArtifact(ctx: WorkflowHookContext, args: any): { success: boolean; result?: string; error?: string } {
    if (!args || typeof args !== 'object') return { success: false, error: '参数格式不正确' };
    const type = String(args.type ?? '');
    const allowed: ArtifactType[] = ['note', 'doc', 'test', 'code'];
    if (!allowed.includes(type as ArtifactType)) {
      return { success: false, error: `type 必须是 ${allowed.join('、')} 之一` };
    }
    const title = cleanText(args.title, 160);
    const content = cleanText(args.content, 30000);
    if (!title) return { success: false, error: 'title 不能为空' };
    if (!content) return { success: false, error: 'content 不能为空' };
    const t = now();
    this.store.insertTaskArtifact({
      id: randomUUID(),
      taskId: ctx.taskId,
      stepId: ctx.stepId ?? null,
      stageId: ctx.stageId ?? null,
      type: type as ArtifactType,
      title,
      content,
      createdAt: t,
    });
    this.notify(ctx.taskId);
    return { success: true, result: `产物「${title}」已保存并可在任务工作流中查看` };
  }

  /** 总控新回合开始：若上一轮结束后处于「等你回复」等待态，进入新回合即退出等待态。 */
  private handleCoordinatorTurnStarted(ctx: WorkflowHookContext): void {
    try {
      const plan = this.store.getTaskPlan(ctx.taskId);
      if (plan && plan.pauseKind === 'awaiting_user') {
        this.savePlan(plan, { pauseKind: null, pauseReason: null });
        this.notify(ctx.taskId);
      }
    } catch {
      /* 钩子异常不影响新回合运行 */
    }
  }

  /**
   * 总控本轮正常结束（纯文本收尾、未调用 complete_task 也未提问）时的收尾：
   * - 若摘要命中「未完成信号」（本轮没做完、之后再做）且本任务自动续推次数 < MAX_YIELD_AUTO_CONTINUES：
   *   不标记「等你回复」，改为自动续推一轮总控（先记计数与事件，下一宏任务再发起新的总控回合）；
   * - 其余情况（含续推耗尽）沿用原逻辑：标记 pauseKind='awaiting_user' 并记录「总控在等你回复」事件。
   */
  private markAwaitingUserIfYielded(taskId: string): void {
    try {
      const row = this.store.getSessionRow(taskId);
      if (!row || row.kind !== 'task') return;
      if (this.busy.has(taskId) || this.mergeAssisting.has(taskId)) return;
      const plan = this.store.getTaskPlan(taskId);
      if (!plan || plan.acceptedAt != null) return;
      if (plan.status === 'completed' || plan.status === 'cancelled') return;
      if (plan.pauseKind) return;
      const board = this.boardOf(row);
      const stageKind = board?.stages.find((s) => s.id === row.taskStatus)?.kind;
      if (stageKind === 'done' || stageKind === 'cancelled') return;
      if (this.safeWorkers(taskId).some((w) => w.status === 'running' || w.status === 'queued')) return;
      // 有 pending 提问时 ask_user 会原地等待回答，不算静默结束。
      if (this.store.listQuestions({ status: 'pending', taskId, limit: 1 }).length > 0) return;

      const summary =
        this.lastAssistantSummaryOf(taskId) || '总控已结束本轮输出，正在等你回复；到任务对话中回复后会继续推进。';
      const attempts = this.yieldAutoContinues.get(taskId) ?? 0;
      // 自动续推需同时满足：summary 命中未完成信号、且 summary 不像在向用户提问/请求确认。
      if (
        UNFINISHED_YIELD_SIGNAL.test(summary) &&
        !looksLikeAwaitingUserReply(summary) &&
        attempts < MAX_YIELD_AUTO_CONTINUES
      ) {
        const attempt = attempts + 1;
        this.yieldAutoContinues.set(taskId, attempt);
        this.recordEvent(taskId, {
          type: 'info',
          phase: 'execute',
          actorKind: 'system',
          actorName: '编排器',
          title: '总控仅输出文本，自动续推继续推进',
          detail: summary,
          status: 'info',
          payload: { kind: 'yield_auto_continue', attempt },
        });
        this.notify(taskId);
        // 用 setImmediate 避免在 onTaskRunSettled 回调内同步重入：真实 Runner 经 setImmediate 触发 onTaskRunSettled，
        // 此时 beginCoordinatorRun 的 finally 已执行 busy.delete，轮到这个宏任务时 busy 已释放，beginCoordinatorFlow 可通过校验。
        setImmediate(() => this.autoContinueYielded(taskId, summary));
        return;
      }
      this.markAwaitingUser(taskId, summary);
    } catch {
      /* 自动入口不向 HTTP 层抛错 */
    }
  }

  /** 原有「等你回复」标记路径：写 pauseKind='awaiting_user' 并记录「总控在等你回复」事件。 */
  private markAwaitingUser(taskId: string, summary: string): void {
    try {
      const plan = this.store.getTaskPlan(taskId);
      if (!plan || plan.acceptedAt != null || plan.pauseKind) return;
      if (plan.status === 'completed' || plan.status === 'cancelled') return;
      const row = this.store.getSessionRow(taskId);
      if (!row || row.kind !== 'task') return;
      const board = this.boardOf(row);
      const stageKind = board?.stages.find((s) => s.id === row.taskStatus)?.kind;
      if (stageKind === 'done' || stageKind === 'cancelled') return;
      const detail = summary || '总控已结束本轮输出，正在等你回复；到任务对话中回复后会继续推进。';
      this.savePlan(plan, { pauseKind: 'awaiting_user', pauseReason: detail, error: null });
      this.recordEvent(taskId, {
        type: 'info',
        phase: 'execute',
        actorKind: 'system',
        actorName: '编排器',
        title: '总控在等你回复',
        detail,
        status: 'waiting',
        payload: { pauseKind: 'awaiting_user' },
      });
      this.notify(taskId);
    } catch {
      /* 自动入口不向 HTTP 层抛错 */
    }
  }

  /**
   * 总控本轮因模型/网络错误（status=error/failed）结束时，把仍在推进的计划收敛为「运行时失败暂停」：
   * 任务不再静默停在「总控执行中」，任务页给出失败卡片（可重试），收件箱「等你回复」派生出待处理条目。
   * 已暂停（任意 pauseKind）/ 已验收 / 已完成 / 已取消 / 阶段终态 / 有活跃子代理 / 有 pending 提问时不动。
   * 与 markAwaitingUser 的守卫一致；busy 检查沿用 markAwaitingUserIfYielded：onTaskRunSettled 由 Runner 经 setImmediate
   * 触发，此时本轮 beginCoordinatorRun 的 finally 已执行 busy.delete，正常不会命中；保留该检查只为防重入覆盖新回合。
   */
  private markPausedOnRunError(taskId: string, rawError?: string): boolean {
    try {
      const row = this.store.getSessionRow(taskId);
      if (!row || row.kind !== 'task') return false;
      if (this.busy.has(taskId) || this.mergeAssisting.has(taskId)) return false;
      const plan = this.store.getTaskPlan(taskId);
      if (!plan || plan.acceptedAt != null) return false;
      if (plan.status === 'completed' || plan.status === 'cancelled') return false;
      if (plan.pauseKind) return false;
      const board = this.boardOf(row);
      const stageKind = board?.stages.find((s) => s.id === row.taskStatus)?.kind;
      if (stageKind === 'done' || stageKind === 'cancelled') return false;
      if (this.safeWorkers(taskId).some((w) => w.status === 'running' || w.status === 'queued')) return false;
      // 有 pending 提问时 ask_user 会原地等待回答，不算静默失败。
      if (this.store.listQuestions({ status: 'pending', taskId, limit: 1 }).length > 0) return false;
      // 预算拦截不是运行出错：它在真正调用模型前主动收住本轮（预算视图已标红提示），
      // 保持 plan 原状、不落 runtime_error 失败暂停，避免把「到预算上限」误报成「工作流执行出错」。
      if (typeof rawError === 'string' && rawError.startsWith(BUDGET_EXCEEDED_PREFIX)) return false;
      const detail = snippet(typeof rawError === 'string' ? rawError : '', 500) || '总控运行出错，可点击重试继续';
      this.savePlan(plan, {
        status: 'paused',
        pauseKind: 'runtime_error',
        pauseReason: detail,
        error: detail,
      });
      this.recordEvent(taskId, {
        type: 'failure',
        phase: 'execute',
        actorKind: 'system',
        actorName: '编排器',
        title: '总控运行出错，已暂停等待重试',
        detail,
        status: 'failed',
        payload: { pauseKind: 'runtime_error', autoResume: false },
      });
      this.notify(taskId);
      return true;
    } catch {
      return false;
    }
  }

  /** 发起一轮自动续推；若 beginCoordinatorFlow 抛错（busy / 阶段已终态等）则回退为原本的「等你回复」标记路径。 */
  private autoContinueYielded(taskId: string, summary: string): void {
    try {
      this.beginCoordinatorFlow(taskId, { systemDirective: YIELD_AUTO_CONTINUE_PROMPT }, { autoContinue: true });
    } catch {
      this.markAwaitingUser(taskId, summary);
    }
  }

  /** 最后一条非空 assistant 消息的摘要，用于「等你回复」的原因展示与未完成信号判定。 */
  private lastAssistantSummaryOf(taskId: string): string {
    try {
      const messages = this.store.listMessages(taskId);
      for (let i = messages.length - 1; i >= 0; i -= 1) {
        const m = messages[i];
        if (m.role !== 'assistant') continue;
        const text = (m.content ?? '').replace(/\s+/g, ' ').trim();
        if (text) return snippet(text, 200);
      }
    } catch {
      /* ignore */
    }
    return '';
  }

  // ------------------------------------------------------------------ 阶段/运行事件

  private handleManualStageChanged(taskId: string, _from: string | null, _to: string, row: SessionRow): void {
    const board = this.boardOf(row);
    const stage = board?.stages.find((s) => s.id === row.taskStatus) ?? null;
    const targetKind = stage?.kind;
    const plan = this.store.getTaskPlan(taskId);
    const t = now();
    if (plan && plan.status !== 'cancelled') {
      if (targetKind === 'done') {
        if (!plan.acceptedAt) this.savePlan(plan, { status: 'completed', pauseKind: null, pauseReason: null, error: null, updatedAt: t });
      } else if (targetKind === 'cancelled') {
        try {
          this.runner.stopSession(taskId);
        } catch {
          /* ignore */
        }
        for (const w of this.safeWorkers(taskId)) {
          if (w.status === 'running' || w.status === 'queued') this.stopWorkerInternal(w.id, '任务已取消');
        }
        this.savePlan(plan, { status: 'cancelled', pauseKind: null, pauseReason: null, error: null, updatedAt: t });
      } else if (plan.status !== 'completed' && !plan.acceptedAt) {
        this.savePlan(plan, {
          status: 'paused',
          pauseKind: targetKind === 'discussion' ? 'manual' : 'gate',
          pauseReason: `已手动调整到「${stage?.name ?? row.taskStatus}」，点击继续以按当前阶段执行`,
          error: null,
          updatedAt: t,
        });
      }
    }
    this.notify(taskId);
  }

  // ------------------------------------------------------------------ 更新中断 / 自动恢复

  private isDrainingNow(): boolean {
    try {
      return this.runner.isDraining?.() === true;
    } catch {
      return false;
    }
  }

  /** 「运行时正在排空」拒绝（beginRun 门禁抛出的 ConflictError）。 */
  private isDrainRejection(e: unknown): boolean {
    return /运行时正在排空/.test(errText(e));
  }

  /**
   * autoFlow 自动开始入口（任务创建 / 从对话建任务 / 定时触发共用）：
   * 更新冻结期间不启动新任务，只记入 Runner 的待启动队列（解冻后按序补启动）；
   * 冻结不阻止用户手动 start/resume，也不影响已在运行的任务。
   */
  private autoStartTask(taskId: string): void {
    try {
      if (this.runner.isAutoStartFrozen?.() === true) {
        this.runner.deferAutoStart?.(taskId);
        return;
      }
    } catch {
      /* 开关读取失败按未冻结处理 */
    }
    this.start(taskId);
  }

  /**
   * 标「应用更新中断」暂停：属于暂停不是失败，新版本运行时启动后自动续跑。
   * 只改写活跃中的计划（已 paused/completed/cancelled/已验收的不动）。
   */
  private markInterruptedByUpdate(taskId: string): boolean {
    try {
      const plan = this.store.getTaskPlan(taskId);
      if (!plan || plan.acceptedAt != null) return false;
      if (plan.pauseKind === INTERRUPTED_BY_UPDATE_PAUSE_KIND) return true;
      if (plan.status !== 'planning' && plan.status !== 'executing' && plan.status !== 'review') return false;
      let halfBaked = false;
      try {
        halfBaked = this.runner.wasDrainTimeoutInterrupted?.(taskId) === true;
      } catch {
        halfBaked = false;
      }
      const reason = halfBaked ? INTERRUPTED_BY_UPDATE_HALF_BAKED_REASON : INTERRUPTED_BY_UPDATE_REASON;
      this.savePlan(plan, {
        status: 'paused',
        pauseKind: INTERRUPTED_BY_UPDATE_PAUSE_KIND as TaskPlan['pauseKind'],
        pauseReason: reason,
        error: null,
      });
      this.recordEvent(taskId, {
        type: 'paused',
        phase: 'system',
        actorKind: 'system',
        actorName: '编排器',
        title: halfBaked ? '应用更新中断：本轮被强制中止，可能半成品' : '应用更新，任务已暂停并将在新版本运行时自动继续',
        detail: reason,
        status: 'waiting',
        payload: { pauseKind: INTERRUPTED_BY_UPDATE_PAUSE_KIND, autoResume: true, halfBaked },
      });
      this.notify(taskId);
      return true;
    } catch {
      return false;
    }
  }

  /** 存活 runtime id 集合（读取失败视为没有存活 runtime，按原逻辑收尾）。 */
  private collectLiveRuntimeIds(): Set<string> {
    try {
      const ids = this.listLiveRuntimeIds();
      return new Set(Array.isArray(ids) ? ids.map(String).filter(Boolean) : []);
    } catch {
      return new Set();
    }
  }

  /**
   * 服务启动时收尾上一进程遗留的运行态：worker / run 统一标记中断，活跃计划暂停待用户重试。
   * 更新场景补充：
   * - 任务的 runtime 认领仍属于存活 runtime → 整任务跳过（仍由它负责，绝不标失败/暂停）；
   * - 已是 paused + interrupted_by_update 的计划不覆盖，收尾后自动续跑一次（写事件「更新中断，已自动继续」）。
   */
  recoverInterrupted(opts: RecoverInterruptedOptions = {}): void {
    const t = opts.now ?? now();
    let tasks: SessionRow[] = [];
    try {
      tasks = this.store.listSessionRows('task');
    } catch {
      return;
    }
    const liveRuntimeIds = this.collectLiveRuntimeIds();
    const resumeQueue: Array<{ taskId: string; halfBaked: boolean }> = [];
    for (const task of tasks) {
      let claimRuntimeId: string | null = null;
      try {
        claimRuntimeId = this.store.getTaskClaim(task.id)?.runtimeId ?? null;
      } catch {
        claimRuntimeId = null;
      }
      if (claimRuntimeId && liveRuntimeIds.has(claimRuntimeId)) continue;
      if (claimRuntimeId) {
        // 已死 runtime 留下的认领行（进程被强杀时没走 completeDrain）：本次收尾接管该任务，顺手清掉残留认领。
        try {
          this.store.releaseRuntimeClaim(claimRuntimeId, task.id);
        } catch {
          /* 认领清理失败不影响收尾 */
        }
      }
      let touched = false;
      for (const w of this.safeWorkers(task.id)) {
        if (w.status === 'running' || w.status === 'queued') {
          this.store.updateWorker(w.id, { status: 'failed', error: '服务重启中断', updatedAt: t });
          this.notifyWorkerEvent(w.id, 'failure', `子代理「${w.name}」因服务重启中断`, '服务重启中断，可让总控重新派发或向它发送消息继续。', 'failed');
          touched = true;
        }
      }
      for (const r of this.store.listTaskRuns(task.id)) {
        if (r.status === 'running') {
          this.store.updateTaskRun(r.id, { status: 'failed', error: '服务重启中断', finishedAt: r.startedAt });
          touched = true;
        }
      }
      const plan = this.store.getTaskPlan(task.id);
      if (plan && !plan.acceptedAt && plan.status === 'paused' && plan.pauseKind === INTERRUPTED_BY_UPDATE_PAUSE_KIND) {
        // 应用更新中断的暂停：保持原样（不覆盖），交给自动续跑。
        resumeQueue.push({ taskId: task.id, halfBaked: isHalfBakedInterrupt(plan.pauseReason) });
        if (touched) this.notify(task.id);
        continue;
      }
      if (
        opts.fromUpgrade === true &&
        plan &&
        !plan.acceptedAt &&
        plan.pauseKind !== 'awaiting_user' &&
        (plan.status === 'planning' || plan.status === 'executing' || plan.status === 'review')
      ) {
        // 版本升级后的首次启动：上一版本（含旧同进程架构，没有 runtime_claims）被打断的活跃计划
        // 一次性收敛为「更新中断」并自动续跑，而不是留成 runtime_error 等人工逐个重试。
        this.savePlan(plan, {
          status: 'paused',
          pauseKind: INTERRUPTED_BY_UPDATE_PAUSE_KIND as TaskPlan['pauseKind'],
          pauseReason: INTERRUPTED_BY_UPDATE_REASON,
          error: null,
          updatedAt: t,
        });
        this.recordEvent(task.id, {
          type: 'paused',
          phase: 'system',
          actorKind: 'system',
          actorName: '编排器',
          title: '应用升级，任务已暂停并将在新版本运行时自动继续',
          detail: INTERRUPTED_BY_UPDATE_REASON,
          status: 'waiting',
          startedAt: t,
          payload: { pauseKind: INTERRUPTED_BY_UPDATE_PAUSE_KIND, autoResume: true, halfBaked: false, fromUpgrade: true },
        });
        resumeQueue.push({ taskId: task.id, halfBaked: false });
        touched = true;
        if (touched) this.notify(task.id);
        continue;
      }
      if (
        plan &&
        !plan.acceptedAt &&
        plan.pauseKind !== 'awaiting_user' &&
        (plan.status === 'planning' || plan.status === 'executing' || plan.status === 'review')
      ) {
        this.savePlan(plan, {
          status: 'paused',
          pauseKind: 'runtime_error',
          pauseReason: '服务重启中断了自动流程，可点击重试继续',
          error: '服务重启中断',
          updatedAt: t,
        });
        this.recordEvent(task.id, {
          type: 'failure',
          phase: 'system',
          actorKind: 'system',
          actorName: '编排器',
          title: '服务重启中断，已暂停等待重试',
          detail: '上一进程的运行被中断；已完成的改动与检查点保留，点击重试可继续。',
          status: 'failed',
          startedAt: t,
          payload: { pauseKind: 'runtime_error', autoResume: false },
        });
        touched = true;
      }
      if (touched) this.notify(task.id);
    }
    // 自动续跑：放在所有任务收尾之后，逐个走 retry 链路（已有 busy 的、状态已变的跳过）。
    for (const item of resumeQueue) this.autoResumeInterrupted(item.taskId, item.halfBaked);
  }

  /** 更新中断任务的自动续跑：等价于自动 retry，续跑前检查工作区（半成品时在系统指令里写明）。 */
  private autoResumeInterrupted(taskId: string, halfBaked: boolean): boolean {
    try {
      if (this.busy.has(taskId)) return false;
      const row = this.store.getSessionRow(taskId);
      if (!row || row.kind !== 'task') return false;
      const plan = this.store.getTaskPlan(taskId);
      if (!plan || plan.acceptedAt != null) return false;
      if (plan.pauseKind !== INTERRUPTED_BY_UPDATE_PAUSE_KIND) return false;
      const directive = halfBaked
        ? `应用更新完成，任务已自动继续。${INTERRUPTED_BY_UPDATE_HALF_BAKED_NOTE}：请先检查当前工作区与已有改动，再继续完成剩余工作并验证。`
        : '应用更新完成，任务已自动继续。请先检查当前工作区与已有改动，再继续完成剩余工作并验证。';
      this.beginCoordinatorFlow(taskId, { systemDirective: directive });
      this.recordEvent(taskId, {
        type: 'info',
        phase: 'execute',
        actorKind: 'system',
        actorName: '编排器',
        title: '更新中断，已自动继续',
        detail: halfBaked ? INTERRUPTED_BY_UPDATE_HALF_BAKED_REASON : '应用更新完成，任务在新版本运行时自动继续推进。',
        status: 'running',
        payload: { pauseKind: INTERRUPTED_BY_UPDATE_PAUSE_KIND, autoResume: true, autoResumed: true, halfBaked },
        startedAt: now(),
      });
      this.notify(taskId);
      return true;
    } catch {
      /* 续跑失败保持暂停态：用户仍可手动重试 */
      return false;
    }
  }

  // ------------------------------------------------------------------ 辅助

  private requireTask(taskId: string): SessionRow {
    const row = this.store.getSessionRow(taskId);
    if (!row || row.kind !== 'task') throw new NotFoundError('任务不存在');
    return row;
  }

  private boardOf(row: SessionRow): Board | null {
    if (!row.boardId) return null;
    return this.store.getBoardRow(row.boardId);
  }

  private safeWorkers(taskId: string): WorkflowWorker[] {
    try {
      return this.store.listWorkers(taskId);
    } catch {
      return [];
    }
  }

  private safeReports(taskId: string) {
    try {
      return this.store.listReports(taskId);
    } catch {
      return [];
    }
  }

  private requireWorker(taskId: string, workerIdRaw: unknown): WorkflowWorker {
    const workerId = typeof workerIdRaw === 'string' ? workerIdRaw.trim() : '';
    if (!workerId) throw new BadRequestError('worker_id 不能为空');
    const worker = this.store.getWorker(workerId);
    if (!worker || worker.taskId !== taskId) throw new NotFoundError(`子代理不存在或不属于当前任务：${workerId}`);
    return worker;
  }

  private ensurePlan(taskId: string, overrides: Partial<TaskPlan> = {}): TaskPlan {
    const existing = this.store.getTaskPlan(taskId);
    if (existing) return existing;
    const row = this.requireTask(taskId);
    const t = now();
    const plan: TaskPlan = {
      taskId,
      summary: row.title ?? '',
      status: 'executing',
      pauseReason: null,
      pauseKind: null,
      error: null,
      runCount: 0,
      version: 1,
      approvedAt: t,
      acceptedAt: null,
      reworkCount: 0,
      autoReworkCount: 0,
      feedback: null,
      degraded: false,
      schedulingVersion: 0,
      createdAt: t,
      updatedAt: t,
      ...overrides,
    };
    this.store.upsertTaskPlan(plan);
    return plan;
  }

  private savePlan(plan: TaskPlan, patch: Partial<TaskPlan>): TaskPlan {
    const next: TaskPlan = { ...plan, ...patch, updatedAt: patch.updatedAt ?? now() };
    try {
      this.store.upsertTaskPlan(next);
    } catch {
      /* ignore */
    }
    return next;
  }

  private planStatusForStage(stageKind: string | null | undefined): PlanStatus {
    if (stageKind === 'done') return 'completed';
    if (stageKind === 'cancelled') return 'cancelled';
    return 'executing';
  }

  private notify(taskId: string): void {
    try {
      this.runner.notify('tasks', taskId);
      this.runner.notify('sessions', taskId);
    } catch {
      /* ignore */
    }
  }

  private recordEvent(taskId: string, input: Parameters<TaskEventLog['record']>[1]): void {
    try {
      this.events.record(taskId, input);
    } catch {
      /* 事件记录失败不影响主流程 */
    }
  }

  private notifyWorkerEvent(
    workerId: string,
    type: 'failure' | 'info',
    title: string,
    detail: string,
    status: 'running' | 'done' | 'failed' | 'stopped' | 'waiting' | 'info',
    extra?: Record<string, unknown>,
    interaction?: WorkerInteraction
  ): void {
    const w = this.store.getWorker(workerId);
    if (!w) return;
    // 子代理 → 总控的事件；未显式指定时按状态归类交互类型（完成汇报 / 停止 / 失败）。
    const resolvedInteraction: WorkerInteraction =
      interaction ?? (status === 'failed' ? 'failure' : status === 'stopped' ? 'stop' : 'report');
    this.recordEvent(w.taskId, {
      type,
      phase: 'execute',
      actorKind: 'agent',
      actorName: `子代理 · ${w.name}`,
      title,
      detail: snippet(detail || '', 4000),
      status,
      payload: {
        kind: 'worker_event',
        workerId: w.id,
        workerName: w.name,
        workerStatus: w.status,
        sessionId: w.sessionId,
        direction: 'worker_to_controller',
        interaction: resolvedInteraction,
        ...(extra ?? {}),
      },
    });
    if (w.sessionId && (status === 'done' || status === 'failed' || status === 'stopped')) {
      try {
        this.runner.notify('sessions', w.sessionId);
      } catch {
        /* ignore */
      }
    }
  }

  private lastAssistantText(sessionId: string | null): string {
    if (!sessionId) return '';
    try {
      const msgs = this.store.listMessages(sessionId);
      for (let i = msgs.length - 1; i >= 0; i--) {
        const m = msgs[i];
        if (m.role === 'assistant' && typeof m.content === 'string' && m.content.trim()) return m.content.trim();
      }
    } catch {
      /* ignore */
    }
    return '';
  }
}
