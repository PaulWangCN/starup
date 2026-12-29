/**
 * 任务编排器（确定性状态机）。
 *
 * 职责：
 * - 以看板阶段与 TaskPlan/PlanStep 为持久化事实来源推进任务；
 * - 只让 LLM 做「规划、执行步骤、验收判断」这三类智能工作，状态迁移、DAG 就绪判断、
 *   重试与预算上限全部由本模块按规则决定；
 * - 所有模型运行都发生在隐藏的 step 子会话中，任务主会话只保存用户与任务 Agent 的沟通。
 */
import { createHash, randomUUID } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { WebStore } from './store';
import {
  MAX_TASK_SUBAGENTS,
  getTaskReviewerDynamicAgent,
  isTaskDynamicAgent,
  isTaskReviewerDynamicAgent,
  listDynamicAgentsForSource,
  materializeTaskReviewer,
  materializeTaskSubagents,
  parseTaskSubagents,
  resolveTaskReviewerAgentId,
  resolveTaskSubagentAgentId,
} from './dynamicAgents';
import {
  Agent,
  ArtifactType,
  BadRequestError,
  Board,
  BoardStage,
  ConflictError,
  DeliveryReceipt,
  NotFoundError,
  PauseKind,
  PhaseInfo,
  PlanStatus,
  StepStatus,
  StepUsageView,
  PlanStep,
  PlanRevisionStep,
  SessionRow,
  TaskArtifact,
  TaskCheckpoint,
  CheckpointKind,
  TaskEvent,
  TaskEventPhase,
  TaskPlan,
  TaskRun,
  WorkflowView,
} from './types';
import {
  PlanSubmitFailureKind,
  WorkflowHookContext,
  WorkflowHooks,
  WorkflowRunInfo,
  WorkflowTurnResult,
} from './runner';
import { buildPlanPhases } from './planPhases';
import { COORDINATOR_AGENT_ID } from './roles';
import { coordinatorAgentView, resolveRuntimeAgent } from './agents';
import { DeliveryManager, toDeliveryView, type MergeConflictInfo } from './delivery';
import { withRepoLock } from './repoLock';
import { cleanupStepWorkspace, createStepWorkspace, pruneWorktrees } from './workspaces';
import { isLinkedWorktreeDeps, unlinkWorktreeDeps } from './worktreeDeps';
import { buildPhaseInfo, computePhase, summarizeWorkflow as summarizeWorkflowFromPhase } from './taskPhase';
import { TaskEventLog, phaseForStageKind } from './taskEvents';
import { restoreWorktreeSnapshot, saveWorktreeSnapshot } from './checkpoints';
import { BUDGET_EXCEEDED_PREFIX, budgetStatus } from './budget';
import { detectReceiptCommands, maybeGenerateTaskReceipt } from './receipt';
import { execGit, revParse } from './git';
import { runControlledExec } from './sandbox';
import {
  GradedCriterion,
  buildReviewCriteria,
  formatFailedCriteria,
  formatReviewCriteriaForPrompt,
  serializeReviewGradesBlock,
  validateReviewGrades,
} from './reviewCriteria';

/** 编排器只需要 Runner 的这些能力，便于测试时注入伪 Runner。 */
export interface WorkflowRunnerLike {
  workflowHooks: WorkflowHooks | null;
  onAutoFlowTask?: (taskId: string) => void;
  onTaskStageChanged?: (taskId: string, from: string | null, to: string, row: SessionRow) => void;
  isTaskBusy?: (taskId: string) => boolean;
  onTaskRunSettled?: (taskId: string) => void;
  /**
   * 可选：合并冲突自动处理回合（任务对话中以 merge 模式运行总控）。
   * 既有 FakeRunner 可不实现；缺失时编排器降级为记录事件 + 提示用户人工处理。
   */
  runConflictResolveTurn?: (
    taskId: string,
    info: MergeConflictInfo
  ) => Promise<{ runId: string; messageId?: string; result: Promise<WorkflowTurnResult> }>;
  /** 可选：用户发消息时决定本轮运行模式；存在待处理合并冲突且交付仍 failed 时返回 'merge'。 */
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
      /** 并行步骤隔离工作树：覆盖会话 cwd / 分支 / worktreeId / gitMode（缺省沿用任务行）。 */
      cwd?: string;
      branch?: string | null;
      worktreeId?: string | null;
      gitMode?: 'direct' | 'worktree' | null;
    }
  ): Promise<SessionRow>;
  runWorkflowTurn(
    sessionId: string,
    content: string,
    wf: WorkflowRunInfo
  ): Promise<{ runId: string; result: Promise<WorkflowTurnResult> }>;
  stopSession(sessionId: string): { ok: true; stopping: boolean };
  notify(entity: 'sessions' | 'tasks', id?: string): void;
}

type OrchestratorPhase = 'idle' | 'planning' | 'executing' | 'review';

interface Runtime {
  taskId: string;
  phase: OrchestratorPhase;
  paused: boolean;
  cancelled: boolean;
  /** 继续模式（批准计划 / 步骤重试 / 主会话运行结束后的续跑）：不会重新规划，只做已批准计划下的推进。 */
  continueOnly: boolean;
  currentSessionId?: string;
  currentRunId?: string;
  currentStepId?: string;
  pendingPlan: { stepCount: number } | null;
  pendingReview: { passed: boolean; summary: string; issues: string[]; grades: GradedCriterion[] } | null;
  /** 所有在途运行（规划/步骤/评审/返工）；并行步骤各自登记，暂停/取消时逐一停止。 */
  active: Map<string, ActiveRun>;
  /** 本轮规划中 submit_plan 非法提交（JSON 解析/截断、字段/schema、分工校验、重复提交）的次数（防止模型死循环重试）。 */
  invalidPlanAttempts: number;
  /** 最近一次 submit_plan 失败的具体原因（截断/非法 JSON/校验错误），规划结束时写入 pause 文案与 error。 */
  lastPlanFailure: string | null;
}

interface ActiveRun {
  sessionId: string;
  runId: string;
  stepId?: string;
}

/** 并行步骤的隔离工作树。 */
interface StepWorkspace {
  dir: string;
  branch: string;
}

/** 一轮并行波次的隔离信息：基线与各步骤工作树。 */
interface ParallelWave {
  baseCommit: string;
  branches: Map<string, StepWorkspace>;
  worktreeRoot: string;
}

/** 自动返工上限：超过后降级为「编译/构建通过」门禁验收。 */
const MAX_AUTO_REWORK = 3;
/** 计划连续被分工校验拒绝的最大次数；达到后暂停规划，交由用户处理。 */
const MAX_INVALID_PLAN_ATTEMPTS = 3;
/** 并行调度版本号：submitPlan 写入 2；旧计划缺省 0 仍按串行执行。 */
const SCHEDULING_VERSION_DAG = 2;
/** 合并冲突自动通知总控处理的轮次上限：达到后停手，提示用户人工解决冲突后重试交付。 */
export const MAX_MERGE_AI_ROUNDS = 3;
/** 步骤约定命名（等价于 MAX_MERGE_AI_ROUNDS）。 */
export const MAX_MERGE_CONFLICT_AUTO = MAX_MERGE_AI_ROUNDS;

/** 服务重启后自动续跑的默认时间窗：24 小时（取 plan.updatedAt 与最近 run/step 活动最大值）。 */
export const DEFAULT_RESUME_WINDOW_MS = 24 * 60 * 60 * 1000;
/** 崩溃循环熔断统计窗口：10 分钟。 */
export const DEFAULT_CIRCUIT_WINDOW_MS = 10 * 60 * 1000;
/** 熔断阈值：熔断窗内自动恢复达到 2 次且期间无新用户消息即熔断。 */
export const DEFAULT_CIRCUIT_THRESHOLD = 2;

export interface RecoverInterruptedOptions {
  /** 自动续跑时间窗（毫秒），默认 24 小时；窗口外的活跃任务仍按运行时中断暂停。 */
  resumeWindowMs?: number;
  /** 熔断统计窗口（毫秒），默认 10 分钟。 */
  circuitWindowMs?: number;
  /** 熔断阈值（自动恢复次数），默认 2 次。 */
  circuitThreshold?: number;
  /** 当前时间（测试注入用，默认 Date.now()）。 */
  now?: number;
}

interface ReviewDecision {
  passed: boolean;
  summary: string;
  issues: string[];
  /** 逐条验收结果：与计划步骤的验收标准编号（criteriaId）一一对应。 */
  grades: GradedCriterion[];
  /** 评审未通过后已自动返工排程，drive 应继续下一轮循环。 */
  continueFlow?: boolean;
}

const ERROR_KINDS: PauseKind[] = [
  'plan_failed',
  'step_failed',
  'review_failed',
  'review_error',
  'runtime_error',
  'budget',
];

function now(): number {
  return Date.now();
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function cleanText(value: unknown, max: number): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

/**
 * 有些模型会把多行 Markdown 的换行转义成字面量 "\n" 塞进单行 JSON 字符串（而非真正的换行）。
 * 展示前在「整段没有真实换行」的前提下还原常见转义，避免验收报告变成一行带 \n 的乱码。
 */
export function readableMultiline(value: string): string {
  if (!value || /[\r\n]/.test(value) || !/\\[nrt]/.test(value)) return value;
  return value.replace(/\\r\\n|\\n/g, '\n').replace(/\\r/g, '\n').replace(/\\t/g, '\t');
}

function snippet(value: string, max: number): string {
  const t = value.trim();
  return t.length > max ? `${t.slice(0, max)}…（已截断）` : t;
}

/** 计划步骤 → 修订快照：保留依赖、执行状态、会话与时间，重规划后仍能还原历史工作流图。 */
function snapshotPlanStepsForRevision(steps: PlanStep[]): PlanRevisionStep[] {
  return steps.map((s) => ({
    id: s.id,
    seq: s.seq,
    title: s.title,
    description: s.description,
    instruction: s.instruction,
    agentId: s.agentId,
    modelConfigId: s.modelConfigId ?? null,
    modelId: s.modelId ?? null,
    acceptance: [...(s.acceptance ?? [])],
    dependsOn: [...(s.dependsOn ?? [])],
    status: s.status,
    sessionId: s.sessionId ?? null,
    attempts: s.attempts ?? 0,
    error: s.error ?? null,
    startedAt: s.startedAt ?? null,
    finishedAt: s.finishedAt ?? null,
    updatedAt: s.updatedAt ?? null,
  }));
}

export class WorkflowOrchestrator {
  private store: WebStore;
  private runner: WorkflowRunnerLike;
  /** 自动交付：验收通过后后台提交/推送/合并/清理，状态写入 task_deliveries 并通过任务事件呈现。 */
  readonly delivery: DeliveryManager;
  private busy = new Set<string>();
  private runtimes = new Map<string, Runtime>();
  private events: TaskEventLog;
  /** 下一步开始前注入的补充要求（来自「补充说明」）；按顺序消费。 */
  private steering = new Map<string, string[]>();
  /** 已发出过的预算预警签名，避免每轮重复提示同一条预警。 */
  private budgetWarned = new Map<string, string>();
  /** 待处理的合并冲突（任务 → 最近一次冲突上下文）：用户手动 merge 回合与自动判定复用。 */
  private pendingMergeConflicts = new Map<string, MergeConflictInfo>();
  /** 正在由编排器自动协助解决冲突（merge 回合在跑）的任务。 */
  private mergeAssisting = new Set<string>();
  /** 每个任务已自动通知总控处理合并冲突的轮次（交付成功或重新验收时清零）。 */
  private mergeConflictRounds = new Map<string, number>();
  /** 正在做「回合结束后判定」的任务，避免自动回合与 onTaskRunSettled 并发判定重复重试。 */
  private mergeSettling = new Set<string>();
  /** 最近一次已判定过的合并冲突回合签名（冲突上下文 + 交付尝试次数 + 轮次），避免同一回合被重复判定。 */
  private mergeLastSettled = new Map<string, string>();

  constructor(store: WebStore, runner: WorkflowRunnerLike) {
    this.store = store;
    this.runner = runner;
    this.events = new TaskEventLog(store);
    this.delivery = new DeliveryManager({
      store,
      emitEvent: (taskId, e) => {
        try {
          // 交付成功：同步清理合并冲突的待处理状态与自动通知轮次。
          if (e.type === 'delivered') this.clearMergeConflictState(taskId);
          this.recordEvent(taskId, {
            type: e.type,
            phase: 'accept',
            actorKind: 'system',
            actorName: '自动交付',
            title: e.title,
            detail: e.detail ?? '',
            status: e.status ?? 'running',
          });
        } catch {
          /* 事件回调异常不得影响交付 */
        }
      },
      onChange: (taskId) => {
        try {
          const d = this.store.getTaskDelivery(taskId);
          if (d && (d.status === 'done' || d.status === 'skipped')) this.clearMergeConflictState(taskId);
        } catch {
          /* ignore */
        }
        this.notify(taskId);
      },
      // 合并冲突回调：交付已 fail 落盘后调用；setImmediate 异步处置，回调内不阻塞不抛错。
      onMergeConflict: (taskId, info) => {
        try {
          const snapshot: MergeConflictInfo = {
            ...info,
            conflictFiles: Array.isArray(info?.conflictFiles) ? [...info.conflictFiles] : [],
          };
          setImmediate(() => {
            void this.handleMergeConflict(taskId, snapshot);
          });
        } catch {
          /* 回调异常不得影响交付状态与事件 */
        }
      },
    });
    runner.workflowHooks = {
      submitPlan: (ctx, args) => this.submitPlan(ctx, args),
      reportReview: (ctx, args) => this.reportReview(ctx, args),
      saveArtifact: (ctx, args) => this.saveArtifact(ctx, args),
      notePlanSubmitFailure: (ctx, info) => this.notePlanSubmitFailure(ctx, info),
    };
    runner.onAutoFlowTask = (taskId) => {
      setImmediate(() => {
        try {
          this.start(taskId);
        } catch {
          /* 校验失败会由工作流视图的暂停状态呈现；自动入口不向 HTTP 层抛错 */
        }
      });
    };
    runner.onTaskStageChanged = (taskId, from, to, row) => {
      this.handleManualStageChanged(taskId, from, to, row);
    };
    runner.isTaskBusy = (taskId) => this.busy.has(taskId) || this.mergeAssisting.has(taskId);
    runner.onTaskRunSettled = (sessionId) => {
      try {
        this.kickoffFromRunSettled(sessionId);
      } catch {
        /* 自动入口不向 HTTP 层抛错 */
      }
    };
    // 用户发消息时：存在待处理合并冲突且交付仍 failed → 以 merge 模式运行本轮（解决冲突后自动重试交付）。
    runner.resolveTaskRunMode = (taskId) => {
      try {
        if (!this.pendingMergeConflicts.has(taskId)) return undefined;
        const d = this.store.getTaskDelivery(taskId);
        return d && d.status === 'failed' ? 'merge' : undefined;
      } catch {
        return undefined;
      }
    };
  }

  // ------------------------------------------------------------------ 公共操作

  getWorkflow(taskId: string): WorkflowView {
    const row = this.requireTask(taskId);
    const board = this.boardOf(row);
    const stages = board?.stages ?? [];
    const currentStage = stages.find((s) => s.id === row.taskStatus) ?? null;
    const stageIndex = currentStage ? stages.findIndex((s) => s.id === currentStage.id) : -1;
    const plan = this.store.getTaskPlan(taskId);
    const steps = this.store.listPlanSteps(taskId);
    const running = this.busy.has(taskId);
    const terminal = !currentStage || currentStage.kind === 'done' || currentStage.kind === 'cancelled';
    const pendingApprovals = this.store.countPendingApprovals(taskId);
    const phase = computePhase({ row, stage: currentStage, plan, steps, pendingApprovals });
    const workflowSummary = summarizeWorkflowFromPhase({ plan, steps, phase });
    // 当前是否有步骤/主会话正因供应商限流自动等待：读账本里未收口的等待行。
    const openLimitWait = running ? this.store.getOpenRateLimitWaitsForTask(taskId)[0] : undefined;
    // 工作流视图的 Agent 目录 = 内置只读总控 + 本任务按需生成的动态专家（前端据此显示步骤负责人姓名/颜色）。
    // 看板里的历史旧 Agent 不再暴露；旧 agentId 在展示上统一回退总控。
    const dynamicAgents = this.store
      .listAgentRows()
      .filter((a) => a.origin === 'dynamic' && a.sourceTaskId === taskId);
    const dynamicIds = new Set(dynamicAgents.map((a) => a.id));
    const agents = [coordinatorAgentView(this.store), ...dynamicAgents];
    const displayStep = (s: PlanStep): PlanStep => (dynamicIds.has(s.agentId) ? s : { ...s, agentId: COORDINATOR_AGENT_ID });
    const displayRun = (r: TaskRun): TaskRun => (dynamicIds.has(r.agentId) ? r : { ...r, agentId: COORDINATOR_AGENT_ID });
    const runs = this.store.listTaskRuns(taskId);
    // 步骤级用量：步骤会话与其只读子代理会话都挂同一个 planStepId，按会话归属汇总每步费用。
    const sessionStep = new Map<string, string>();
    for (const s of this.store.listSessionRows('step')) {
      if (s.parentTaskId === taskId && s.planStepId) sessionStep.set(s.id, s.planStepId);
    }
    for (const r of runs) {
      if (r.stepId && r.sessionId) sessionStep.set(r.sessionId, r.stepId);
    }
    const stepUsage: Record<string, StepUsageView> = {};
    for (const u of this.store.listUsageByTask(taskId)) {
      const stepId = u.sessionId ? sessionStep.get(u.sessionId) : undefined;
      if (!stepId) continue;
      const agg = (stepUsage[stepId] ??= { calls: 0, totalTokens: 0, costUsd: 0, unpricedCalls: 0 });
      agg.calls += 1;
      agg.totalTokens += Math.max(0, Number(u.totalTokens) || 0);
      const cost = Number(u.costUsd);
      if (Number.isFinite(cost) && cost > 0) agg.costUsd += cost;
      if (!u.priced) agg.unpricedCalls += 1;
    }
    return {
      taskId,
      boardId: row.boardId,
      boardName: board?.name ?? '未绑定看板',
      autoFlow: row.autoFlow,
      running,
      stages,
      currentStage,
      stageIndex,
      plan,
      steps: steps.map(displayStep),
      runs: runs.map(displayRun),
      phases: buildPlanPhases(this.store, taskId).map((p) => ({
        ...p,
        steps: p.steps.map(displayStep),
        runs: p.runs.map(displayRun),
      })),
      artifacts: this.store.listTaskArtifacts(taskId),
      delivery: toDeliveryView(this.store.getTaskDelivery(taskId)),
      checkpoints: this.store.listTaskCheckpoints(taskId),
      agents,
      stepUsage,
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
      ...(workflowSummary ?? {
        status: (plan?.status ?? 'idle') as WorkflowView['status'],
        pauseReason: plan?.pauseReason ?? null,
        pauseKind: plan?.pauseKind ?? null,
        error: plan?.error ?? null,
        stepsTotal: 0,
        stepsCompleted: 0,
        stepsFailed: 0,
        activeStepTitle: null,
        runCount: 0,
        phase: phase.phase,
        phaseLabel: phase.phaseLabel,
        waitingOnYou: phase.waitingOnYou,
        activeStepSeq: null,
        version: 1,
        approvedAt: null,
        acceptedAt: null,
      }),
      canStart: !running && !terminal,
      canPause: running,
      canRetry:
        !running &&
        !!plan &&
        plan.status !== 'completed' &&
        plan.status !== 'cancelled' &&
        !!plan.pauseKind &&
        ERROR_KINDS.includes(plan.pauseKind),
      canCancel: !terminal,
      autoReworkCount: plan?.autoReworkCount ?? 0,
      maxAutoRework: MAX_AUTO_REWORK,
      feedback: plan?.feedback ?? null,
      degraded: plan?.degraded === true,
      parallelLimit: this.resolveParallelLimit(board),
    };
  }

  /** 手动开始 / 继续流程（也接受暂停中的任务）。 */
  start(taskId: string): WorkflowView {
    const row = this.requireTask(taskId);
    if (this.busy.has(taskId)) throw new ConflictError('任务工作流正在运行中，请先等待或暂停');
    const board = this.boardOf(row);
    const stage = board?.stages.find((s) => s.id === row.taskStatus);
    if (!board || !stage) throw new BadRequestError('任务未绑定有效的看板阶段');
    if (stage.kind === 'done') throw new BadRequestError('任务已完成，不能再次启动自动流程');
    if (stage.kind === 'cancelled') throw new BadRequestError('任务已取消；请先手动拖到其他阶段再启动');

    let plan = this.store.getTaskPlan(taskId);
    if (plan && plan.status === 'cancelled') {
      this.store.clearTaskPlan(taskId);
      plan = null;
    }
    if (plan && plan.status === 'paused' && plan.pauseKind === 'plan_review') {
      // 对「等待确认的计划」点击开始/继续 = 批准并执行
      return this.approvePlan(taskId);
    }
    if (plan && plan.status === 'paused' && plan.pauseKind === 'budget') {
      // 预算护栏暂停后，只有用户明确提高预算并重新继续才放行；仍超限则拒绝。
      const latest = this.store.getSessionRow(taskId) ?? row;
      const status = budgetStatus(this.store, latest);
      if (status.exceeded) {
        throw new BadRequestError(`任务预算仍不够：${status.reasons.join('；')}。请先提高预算后再继续`);
      }
      this.store.upsertTaskPlan({
        ...plan,
        status: this.phaseForStage(stage.kind),
        pauseKind: null,
        pauseReason: null,
        error: null,
        updatedAt: now(),
      });
      // 预算中断时当前步骤会记为 failed；恢复后要回到 pending 才能被再次调度。
      this.normalizeSteps(taskId, true);
    } else if (plan && plan.status === 'paused' && plan.pauseKind && ERROR_KINDS.includes(plan.pauseKind)) {
      this.prepareRetry(taskId, plan, board);
    } else {
      // 清除暂停态，同时保留已完成的步骤；被取消/中断遗留的 running 步骤回到 pending。
      this.normalizeSteps(taskId, false);
      if (plan) {
        const resumedPhase = this.phaseForStage(stage.kind);
        this.store.upsertTaskPlan({
          ...plan,
          status: resumedPhase,
          pauseKind: null,
          pauseReason: null,
          error: null,
          updatedAt: now(),
        });
      }
    }
    plan = this.store.getTaskPlan(taskId);
    const continueOnly = !!plan && !!plan.approvedAt && this.store.listPlanSteps(taskId).length > 0;
    this.launch(taskId, continueOnly);
    return this.getWorkflow(taskId);
  }

  pause(taskId: string, reason?: string): WorkflowView {
    const row = this.requireTask(taskId);
    const rt = this.runtimes.get(taskId);
    if (!rt || !this.busy.has(taskId)) {
      const plan = this.store.getTaskPlan(taskId);
      if (plan && plan.status !== 'completed' && plan.status !== 'cancelled') {
        const msg = cleanText(reason, 400) || '已暂停自动流程';
        this.store.upsertTaskPlan({ ...plan, status: 'paused', pauseKind: 'manual', pauseReason: msg, updatedAt: now() });
        this.notify(taskId);
      }
      return this.getWorkflow(taskId);
    }
    rt.paused = true;
    const msg = cleanText(reason, 400) || '已暂停自动流程';
    this.updatePlanPaused(taskId, 'manual', msg);
    this.stopAllRuns(rt);
    this.notify(taskId);
    return this.getWorkflow(taskId);
  }

  resume(taskId: string): WorkflowView {
    const row = this.requireTask(taskId);
    if (this.busy.has(taskId)) throw new ConflictError('任务工作流正在运行中，无需继续');
    const board = this.boardOf(row);
    const stage = board?.stages.find((s) => s.id === row.taskStatus);
    if (!board || !stage) throw new BadRequestError('任务未绑定有效的看板阶段');
    if (stage.kind === 'done' || stage.kind === 'cancelled') {
      throw new BadRequestError(stage.kind === 'done' ? '任务已完成' : '任务已取消，请先拖到其他阶段');
    }
    const plan = this.store.getTaskPlan(taskId);
    if (plan && plan.status === 'paused' && plan.pauseKind === 'plan_review') return this.approvePlan(taskId);
    return this.start(taskId);
  }

  retry(taskId: string): WorkflowView {
    const row = this.requireTask(taskId);
    if (this.busy.has(taskId)) throw new ConflictError('任务工作流正在运行中，请先暂停或等待结束');
    const board = this.boardOf(row);
    const stage = board?.stages.find((s) => s.id === row.taskStatus);
    if (!board || !stage) throw new BadRequestError('任务未绑定有效的看板阶段');
    if (stage.kind === 'done' || stage.kind === 'cancelled') {
      throw new BadRequestError('任务已结束，不能重试；请先拖到其他阶段');
    }
    const plan = this.store.getTaskPlan(taskId);
    if (plan && plan.pauseKind === 'budget') {
      const status = budgetStatus(this.store, row);
      if (status.exceeded) {
        throw new BadRequestError(`任务预算仍不够：${status.reasons.join('；')}。请先提高预算后再重试`);
      }
    }
    let continueOnly = true;
    if (!plan || plan.pauseKind === 'plan_failed' || (plan.pauseKind === 'runtime_error' && this.store.listPlanSteps(taskId).length === 0)) {
      this.store.clearTaskPlan(taskId);
      continueOnly = false;
    } else {
      this.prepareRetry(taskId, plan, board);
      if (this.store.listPlanSteps(taskId).length === 0) continueOnly = false;
    }
    this.launch(taskId, continueOnly);
    return this.getWorkflow(taskId);
  }

  cancel(taskId: string): WorkflowView {
    const row = this.requireTask(taskId);
    const board = this.boardOf(row);
    const rt = this.runtimes.get(taskId);
    if (rt) {
      rt.cancelled = true;
      this.stopAllRuns(rt);
    }
    const t = now();
    const plan = this.store.getTaskPlan(taskId);
    if (plan) {
      this.store.upsertTaskPlan({
        ...plan,
        status: 'cancelled',
        pauseKind: null,
        pauseReason: null,
        updatedAt: t,
      });
    }
    for (const step of this.store.listPlanSteps(taskId)) {
      if (step.status === 'pending' || step.status === 'running' || step.status === 'blocked') {
        this.store.updatePlanStep(step.id, { status: 'cancelled', finishedAt: t });
      }
    }
    const target = board?.stages.find((s) => s.kind === 'cancelled') ?? board?.stages.find((s) => s.id === 'cancelled');
    if (board && target && row.taskStatus !== target.id) {
      this.store.updateTask(taskId, { status: target.id });
    }
    this.notify(taskId);
    return this.getWorkflow(taskId);
  }

  /** 批准当前待确认的计划并开始执行（用户点击「批准并执行」）。 */
  approvePlan(taskId: string): WorkflowView {
    const row = this.requireTask(taskId);
    if (this.busy.has(taskId)) throw new ConflictError('任务工作流正在运行中，请等待本轮结束或先暂停');
    const board = this.boardOf(row);
    const stage = board?.stages.find((s) => s.id === row.taskStatus);
    if (!board || !stage) throw new BadRequestError('任务未绑定有效的看板阶段');
    if (stage.kind === 'done' || stage.kind === 'cancelled') throw new BadRequestError('任务已结束，不能再批准计划');
    const plan = this.store.getTaskPlan(taskId);
    if (!plan || plan.status === 'cancelled') throw new BadRequestError('当前没有可批准的执行计划');
    if (plan.status === 'completed') throw new BadRequestError('执行计划已完成，无需再次批准');
    if (plan.pauseKind === 'budget') {
      // 预算护栏暂停：仍超限时拒绝批准/继续，避免刚批准又被下一步拦截。
      const status = budgetStatus(this.store, row);
      if (status.exceeded) {
        throw new BadRequestError(`任务预算仍不够：${status.reasons.join('；')}。请先提高预算后再继续`);
      }
    }
    if (this.store.listPlanSteps(taskId).length === 0) {
      // 规划轮在 submit_plan 执行前就被预算拦截时，只剩占位计划；提高预算后应重新规划而不是报“没有步骤”。
      if (plan.pauseKind === 'budget') return this.start(taskId);
      throw new BadRequestError('计划还没有步骤，请先补充步骤或重新生成计划');
    }
    if (!plan.approvedAt) {
      const t = now();
      this.store.upsertTaskPlan({
        ...plan,
        approvedAt: t,
        status: this.phaseForStage(stage.kind),
        pauseKind: null,
        pauseReason: null,
        error: null,
        updatedAt: t,
      });
      this.recordEvent(taskId, {
        type: 'plan_approved',
        phase: 'plan',
        actorKind: 'user',
        actorName: '你',
        title: `已确认执行计划（v${plan.version ?? 1}）`,
        detail: plan.summary ?? '',
        status: 'done',
      });
    } else if (plan.pauseKind) {
      if (plan.pauseKind === 'budget') this.normalizeSteps(taskId, true);
      this.store.upsertTaskPlan({ ...plan, pauseKind: null, pauseReason: null, error: null, updatedAt: now() });
    }
    this.launch(taskId, true);
    return this.getWorkflow(taskId);
  }

  /** 交付物验收：接受当前交付，任务进入「已交付」。不会自动 commit / merge / push。 */
  accept(taskId: string): WorkflowView {
    const row = this.requireTask(taskId);
    const board = this.boardOf(row);
    const stage = board?.stages.find((s) => s.id === row.taskStatus);
    if (!board || !stage) throw new BadRequestError('任务未绑定有效的看板阶段');
    if (stage.kind === 'cancelled') throw new BadRequestError('任务已取消，不能验收');
    const plan = this.store.getTaskPlan(taskId);
    if (!plan) throw new BadRequestError('当前任务还没有可验收的交付物');
    const phase = buildPhaseInfo(this.store, row);
    if (phase.phase !== 'awaiting_acceptance' && phase.phase !== 'delivered') {
      throw new BadRequestError('任务尚未完成交付，暂时不能验收');
    }
    if (plan.acceptedAt) return this.getWorkflow(taskId);
    // 验收通过：清理旧的合并冲突待处理状态与自动通知轮次，避免影响新一轮交付。
    this.clearMergeConflictState(taskId);
    const t = now();
    this.store.upsertTaskPlan({ ...plan, acceptedAt: t, updatedAt: t });
    this.recordEvent(taskId, {
      type: 'accepted',
      phase: 'accept',
      actorKind: 'user',
      actorName: '你',
      title: '已验收交付物',
      detail: plan.summary ?? '',
      status: 'done',
    });
    this.notify(taskId);
    // 验收通过：异步启动自动交付（幂等；不阻塞验收响应）。
    this.delivery.start(taskId);
    return this.getWorkflow(taskId);
  }

  /** 验收打回：带着反馈重新规划并执行（保留历史版本）。 */
  rework(taskId: string, reason?: string): WorkflowView {
    const row = this.requireTask(taskId);
    if (this.busy.has(taskId)) throw new ConflictError('任务工作流正在运行中，请等待或先暂停');
    const board = this.boardOf(row);
    if (!board) throw new BadRequestError('任务未绑定有效的看板');
    const stage = board.stages.find((s) => s.id === row.taskStatus);
    if (!stage || stage.kind === 'cancelled') throw new BadRequestError(stage?.kind === 'cancelled' ? '任务已取消' : '任务未绑定有效的看板阶段');
    const plan = this.store.getTaskPlan(taskId);
    if (!plan) throw new BadRequestError('当前任务还没有可打回的交付物');
    // 4.0：Diff 行内批注可一次汇总发送，验收打回原因上限放宽到 8000 字。
    const note = cleanText(reason, 8000);
    if (!note) throw new BadRequestError('请填写打回原因或需要修改的内容');
    const target = board.stages.find((s) => s.kind === 'execution') ?? board.stages.find((s) => s.kind === 'planning');
    if (!target) throw new BadRequestError('看板缺少可执行阶段，无法重新规划');
    const t = now();
    // 保留旧版本快照，再清除计划以重新规划
    this.archivePlanForReplan(taskId, plan, `验收打回：${snippet(note, 300)}`, t);
    this.store.updateTask(taskId, { status: target.id });
    this.upsertReplanningPlaceholder(taskId, plan, t, { bumpReworkCount: true });
    this.recordEvent(taskId, {
      type: 'rework_requested',
      phase: 'accept',
      actorKind: 'user',
      actorName: '你',
      title: '验收未通过，打回重做',
      detail: note,
      status: 'failed',
    });
    this.addSteering(taskId, `验收反馈（请优先处理）：${note}`);
    this.launch(taskId, false);
    return this.getWorkflow(taskId);
  }

  /** 向正在执行的任务追加补充说明；下一步开始前生效。 */
  addInstruction(taskId: string, text: string, maxChars = 2000): WorkflowView {
    const row = this.requireTask(taskId);
    const note = cleanText(text, maxChars);
    if (!note) throw new BadRequestError('补充说明不能为空');
    this.addSteering(taskId, note);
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
      /* 指令表写入失败不阻塞内存队列 */
    }
    this.recordEvent(taskId, {
      type: 'instruction_added',
      phase: 'execute',
      actorKind: 'user',
      actorName: '你',
      title: '补充了一条要求',
      detail: note,
      status: this.busy.has(taskId) ? 'waiting' : 'done',
    });
    this.notify(taskId);
    return this.getWorkflow(taskId);
  }

  /**
   * 4.0 代码评审批注：把用户在改动页标出的行内批注一次性回传给 Agent。
   * - 任务已交付/待验收且空闲：作为打回反馈触发补充规划与执行（rework）。
   * - 任务仍在执行/暂停/等待计划确认：作为补充要求进入队列，下一步开始前生效（instruction）。
   * 返回实际使用的处理方式与条数；只有提交成功才把批注标为已发送（由调用方在成功后更新）。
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
    const lines = [
      `用户在改动页留下了 ${sorted.length} 条代码评审批注。请逐条核对对应文件与行（行号基于当前改动视图，行文本用于定位），按批注意见修改代码并验证；如果某条批注需要澄清或你判断不需要修改，请说明理由，不要静默忽略。处理完后在总结中列出每条批注的处理结果。`,
      '',
    ];
    for (const c of sorted) {
      const sideTag = c.side === 'old' ? '（删除行）' : c.side === 'context' ? '（上下文行）' : '（新增行）';
      lines.push(`- ${c.filePath}:${c.lineNo}${sideTag}${c.lineText ? ` 「${c.lineText}」` : ''}`);
      lines.push(`  批注：${c.body.replace(/\s+/g, ' ').trim()}`);
    }
    const instruction = lines.join('\n');
    if (instruction.length > 8000) {
      throw new BadRequestError(
        `批注内容总长度超过 8000 字（当前 ${instruction.length} 字），请减少本次发送的批注或精简文字后重试`
      );
    }
    const busy = this.busy.has(taskId);
    const plan = this.store.getTaskPlan(taskId);
    // 与 taskPhase.ts 一致：阶段为 done 或计划已完成，即处于待验收/已交付状态，可直接打回重做。
    const awaitingAcceptance = !busy && !!plan && (stage?.kind === 'done' || plan.status === 'completed');
    const mode: 'rework' | 'instruction' = awaitingAcceptance ? 'rework' : 'instruction';
    let workflow: WorkflowView;
    if (mode === 'rework') {
      workflow = this.rework(taskId, instruction);
    } else {
      workflow = this.addInstruction(taskId, instruction, 8000);
    }
    const ids = sorted.map((c) => c.id);
    this.store.markReviewCommentsSent(ids);
    this.recordEvent(taskId, {
      type: 'info',
      phase: mode === 'rework' ? 'accept' : 'execute',
      actorKind: 'user',
      actorName: '你',
      title: `已发送 ${ids.length} 条代码评审批注`,
      detail: instruction,
      status: 'done',
    });
    this.notify(taskId);
    return { workflow: this.getWorkflow(taskId), mode, sent: ids.length, instruction };
  }

  // ------------------------------------------------------------------ 检查点（2.3 可恢复执行）

  /** 手动保存当前工作区为一个检查点（不动 HEAD、不入任务分支历史）。 */
  async createCheckpoint(taskId: string, body?: any): Promise<WorkflowView> {
    const row = this.requireTask(taskId);
    if (this.busy.has(taskId)) throw new ConflictError('任务正在运行；请先暂停或等待当前步骤结束再手动保存检查点');
    if (!row.cwd) throw new BadRequestError('任务没有可访问的工作区目录');
    const label = cleanText(body?.label, 120) || '手动检查点';
    const reason = cleanText(body?.reason, 1000);
    try {
      await this.saveCheckpoint(row, 'manual', null, label, reason, this.maxCompletedSeq(taskId), 'user');
    } catch (e) {
      throw new BadRequestError(`无法创建检查点：${errText(e)}`);
    }
    this.notify(taskId);
    return this.getWorkflow(taskId);
  }

  /**
   * 把任务工作区回滚到某个检查点：先自动备份当前工作区（pre_rollback），再恢复文件；
   * 序号在该检查点之后的步骤回到待执行、旧产物删除，任务停在暂停态等待用户点击继续。
   */
  async rollbackCheckpoint(taskId: string, checkpointId: string): Promise<WorkflowView> {
    const row = this.requireTask(taskId);
    if (this.busy.has(taskId)) throw new ConflictError('任务正在运行；请先暂停或等待当前步骤结束再回滚');
    if (!row.cwd) throw new BadRequestError('任务没有可访问的工作区目录');
    const target = this.store.getTaskCheckpoint(checkpointId);
    if (!target || target.taskId !== taskId) throw new NotFoundError('检查点不存在');
    const backupLabel = `回滚到「${snippet(target.label, 60)}」前自动备份`;
    let backupId = '';
    try {
      const backup = await this.saveCheckpoint(
        row,
        'pre_rollback',
        null,
        backupLabel,
        `自动保存回滚前的工作区（目标检查点：${target.label}）`,
        this.maxCompletedSeq(taskId),
        'system'
      );
      backupId = backup?.id ?? '';
      await restoreWorktreeSnapshot(row.cwd, target.commit);
    } catch (e) {
      throw new BadRequestError(`回滚失败：${errText(e)}`);
    }
    const t = now();
    this.store.deleteTaskArtifactsAfter(taskId, target.createdAt);
    for (const s of this.store.listPlanSteps(taskId)) {
      if (s.seq > target.completedThrough) {
        this.store.updatePlanStep(s.id, {
          status: 'pending',
          attempts: 0,
          output: null,
          error: null,
          sessionId: null,
          startedAt: null,
          finishedAt: null,
        });
      }
    }
    const plan = this.store.getTaskPlan(taskId);
    if (plan) {
      this.store.upsertTaskPlan({
        ...plan,
        status: 'paused',
        pauseKind: 'manual',
        pauseReason: `已回滚到检查点「${snippet(target.label, 80)}」；确认工作区后点击继续，将从第 ${target.completedThrough + 1} 步重新执行`,
        error: null,
        acceptedAt: null,
        updatedAt: t,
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
      detail:
        `工作区已恢复到该快照；第 ${target.completedThrough + 1} 步及之后回到待执行，之后的产物已移除。` +
        `回滚前的状态已自动备份为检查点「${backupLabel}」，可再次回滚找回。`,
      status: 'done',
      payload: { checkpointId: target.id, backupCheckpointId: backupId },
    });
    this.notify(taskId);
    return this.getWorkflow(taskId);
  }

  private maxCompletedSeq(taskId: string): number {
    let max = 0;
    for (const s of this.store.listPlanSteps(taskId)) {
      if (s.status === 'completed' || s.status === 'skipped') max = Math.max(max, s.seq);
    }
    return max;
  }

  private async saveCheckpoint(
    row: SessionRow,
    kind: CheckpointKind,
    stepId: string | null,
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
      stepId,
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

  private async autoCheckpoint(row: SessionRow, kind: CheckpointKind, stepId: string, label: string, completedThrough: number): Promise<boolean> {
    if (!row.cwd) return false;
    try {
      await this.saveCheckpoint(row, kind, stepId, label, '', completedThrough, 'system');
      this.notify(row.id);
      return true;
    } catch {
      /* 非 Git 工作区、空仓库异常或磁盘问题不阻断任务执行；主流程照常运行，页面上不会出现该检查点 */
      return false;
    }
  }

  /**
   * 编辑等待确认中的计划：可修改摘要与步骤（标题、执行说明、负责 Agent、验收标准）。
   * 每次编辑版本号递增，并写入 plan_revisions 快照，便于对比与追溯。
   */
  /** 解析并校验步骤级模型覆盖：两项都空表示不覆盖；覆盖时供应商配置必须存在。 */
  private parseStepModelOverride(
    raw: any,
    label: string
  ): { modelConfigId: string | null; modelId: string | null } {
    const modelConfigId = cleanText(raw?.modelConfigId, 120) || null;
    const modelId = cleanText(raw?.modelId, 120) || null;
    if (!modelConfigId && !modelId) return { modelConfigId: null, modelId: null };
    if (!modelConfigId || !modelId) {
      throw new BadRequestError(`${label}的步骤级模型覆盖不完整：必须同时选择模型配置与模型`);
    }
    if (!this.store.getProviderRecord(modelConfigId)) {
      throw new BadRequestError(`${label}指定的模型配置不存在`);
    }
    return { modelConfigId, modelId };
  }

  editPlan(taskId: string, body: any): WorkflowView {
    const row = this.requireTask(taskId);
    if (this.busy.has(taskId)) throw new ConflictError('任务工作流正在运行中，请等待本轮结束或先暂停');
    const board = this.boardOf(row);
    const stage = board?.stages.find((s) => s.id === row.taskStatus);
    if (!board || !stage) throw new BadRequestError('任务未绑定有效的看板阶段');
    if (stage.kind === 'done' || stage.kind === 'cancelled') throw new BadRequestError('任务已结束，不能再修改计划');
    const plan = this.store.getTaskPlan(taskId);
    if (!plan || plan.status === 'cancelled') throw new BadRequestError('当前没有可编辑的计划');
    if (plan.pauseKind !== 'plan_review') throw new BadRequestError('只有等待确认的计划可以编辑；执行中请使用「补充说明」');
    const existing = this.store.listPlanSteps(taskId);
    const summary =
      body?.summary !== undefined ? cleanText(body.summary, 4000) : plan.summary;
    if (!summary) throw new BadRequestError('计划摘要不能为空');
    let nextSteps: PlanStep[] = existing;
    let stepsChanged = false;
    if (body?.steps !== undefined) {
      if (!Array.isArray(body.steps) || body.steps.length === 0) {
        throw new BadRequestError('计划至少需要 1 个可执行步骤');
      }
      if (body.steps.length > board.maxSteps) {
        throw new BadRequestError(`步骤数 ${body.steps.length} 超过看板最大步骤数 ${board.maxSteps}`);
      }
      stepsChanged = true;
      const t = now();
      const coordinator = this.resolveBoardCoordinator(board);
      const nextIds: string[] = body.steps.map((raw: any) => existing.find((s) => s.id === raw?.id)?.id ?? randomUUID());
      const dependsToIds: string[][] = body.steps.map((raw: any, i: number) => {
        const deps = Array.isArray(raw?.dependsOn) ? raw.dependsOn : [];
        const out: string[] = [];
        for (const d of deps) {
          if (typeof d !== 'string' && typeof d !== 'number') continue;
          const ref = String(d).trim();
          const m = /^step-(\d+)$/i.exec(ref) ?? /^(\d+)$/.exec(ref);
          let target = -1;
          if (m) target = Number(m[1]) - 1;
          else target = nextIds.indexOf(ref);
          if (!Number.isInteger(target) || target < 0 || target >= nextIds.length) {
            throw new BadRequestError(`第 ${i + 1} 步的依赖「${ref}」无效`);
          }
          if (target === i) throw new BadRequestError(`第 ${i + 1} 步不能依赖自身`);
          if (!out.includes(nextIds[target])) out.push(nextIds[target]);
        }
        return out;
      });
      // 依赖环检测
      const color = new Array<number>(nextIds.length).fill(0);
      const visit = (i: number): boolean => {
        if (color[i] === 1) return false;
        if (color[i] === 2) return true;
        color[i] = 1;
        for (const depId of dependsToIds[i]) {
          if (!visit(nextIds.indexOf(depId))) return false;
        }
        color[i] = 2;
        return true;
      };
      for (let i = 0; i < nextIds.length; i++) {
        if (!visit(i)) throw new BadRequestError('步骤依赖存在循环，请调整 dependsOn');
      }
      nextSteps = body.steps.map((raw: any, i: number) => {
        if (!raw || typeof raw !== 'object') throw new BadRequestError(`第 ${i + 1} 步格式不正确`);
        const title = cleanText(raw.title, 120);
        if (!title) throw new BadRequestError(`第 ${i + 1} 步缺少标题`);
        const description = cleanText(raw.description, 1000);
        const instruction = cleanText(raw.instruction, 4000) || description || title;
        const rawAgentId = cleanText(raw.agentId, 80);
        // 只允许本任务动态专家；总控与历史旧 agentId 在手动改计划时也统一回退总控。
        const requested = rawAgentId ? this.store.getAgentRow(rawAgentId) : null;
        const agentId = rawAgentId && isTaskDynamicAgent(requested, taskId) && requested?.enabled
          ? rawAgentId
          : coordinator?.id ?? COORDINATOR_AGENT_ID;
        const agent = resolveRuntimeAgent(this.store, agentId);
        if (!agent.enabled) throw new BadRequestError(`第 ${i + 1} 步的 Agent 不可用`);
        const accRaw = Array.isArray(raw.acceptance) ? raw.acceptance : [];
        const acceptance = accRaw
          .map((x: unknown) => (typeof x === 'string' ? x.trim() : ''))
          .filter(Boolean)
          .slice(0, 12)
          .map((x: string) => x.slice(0, 400));
        const prevStep = existing.find((s) => s.id === raw.id);
        let modelConfigId = prevStep?.modelConfigId ?? null;
        let modelId = prevStep?.modelId ?? null;
        if (raw.modelConfigId !== undefined || raw.modelId !== undefined) {
          const parsedModel = this.parseStepModelOverride(raw, `第 ${i + 1} 步`);
          modelConfigId = parsedModel.modelConfigId;
          modelId = parsedModel.modelId;
        }
        return {
          id: nextIds[i],
          taskId,
          seq: i + 1,
          title,
          description,
          instruction,
          agentId,
          modelConfigId,
          modelId,
          dependsOn: dependsToIds[i],
          acceptance,
          status: 'pending' as StepStatus,
          attempts: 0,
          output: null,
          error: null,
          sessionId: null,
          startedAt: null,
          finishedAt: null,
          updatedAt: t,
        };
      });
    }
    const comment = cleanText(body?.comment, 500);
    if (!stepsChanged && summary === plan.summary) {
      throw new BadRequestError('计划没有任何修改');
    }
    const t = now();
    const version = Math.max((plan.version ?? 1) + 1, this.maxRevisionVersion(taskId) + 1);
    if (stepsChanged) {
      this.store.clearTaskPlan(taskId);
      this.store.upsertTaskPlan({
        ...plan,
        summary,
        version,
        status: 'paused',
        pauseKind: 'plan_review',
        pauseReason: '计划已修改，等待你确认后开始执行',
        error: null,
        updatedAt: t,
      });
      for (const s of nextSteps) this.store.insertPlanStep({ ...s, updatedAt: t });
    } else {
      this.store.upsertTaskPlan({
        ...plan,
        summary,
        version,
        pauseKind: 'plan_review',
        pauseReason: '计划已修改，等待你确认后开始执行',
        updatedAt: t,
      });
    }
    this.store.insertPlanRevision({
      id: randomUUID(),
      taskId,
      version,
      kind: 'edited',
      summary,
      steps: snapshotPlanStepsForRevision(this.store.listPlanSteps(taskId)),
      comment: comment || '你修改了计划',
      createdAt: t,
    });
    this.recordEvent(taskId, {
      type: 'plan_edited',
      phase: 'plan',
      actorKind: 'user',
      actorName: '你',
      title: `你修改了执行计划（v${version}）`,
      detail: comment || (stepsChanged ? '调整了计划步骤' : '修改了计划摘要'),
      status: 'done',
    });
    this.notify(taskId);
    return this.getWorkflow(taskId);
  }

  /** 用自然语言让主控重写计划（保留旧版本快照）。 */
  regeneratePlan(taskId: string, feedback?: unknown): WorkflowView {
    const row = this.requireTask(taskId);
    if (this.busy.has(taskId)) throw new ConflictError('任务工作流正在运行中，请等待本轮结束或先暂停');
    const board = this.boardOf(row);
    const stage = board?.stages.find((s) => s.id === row.taskStatus);
    if (!board || !stage) throw new BadRequestError('任务未绑定有效的看板阶段');
    const plan = this.store.getTaskPlan(taskId);
    if (!plan || plan.status === 'cancelled') throw new BadRequestError('当前没有可重写的计划');
    if (stage.kind === 'cancelled') throw new BadRequestError('任务已取消，不能重写计划');
    // 验收阶段（待你验收）的「继续修改」：不增加打回计数，进入新一轮规划后回到计划待确认。
    const continuingAfterReview = stage.kind === 'done';
    if (continuingAfterReview) {
      if (plan.status !== 'completed' || plan.acceptedAt) throw new BadRequestError('任务已验收交付，如需继续请新建任务或重新打开看板任务');
    } else if (plan.approvedAt) {
      throw new BadRequestError('计划已经批准；如需调整请使用「打回重做」或继续对话');
    }
    const note = cleanText(feedback, 2000);
    const target =
      stage.kind === 'execution' || stage.kind === 'planning' || stage.kind === 'discussion'
        ? stage
        : board.stages.find((s) => s.kind === 'planning') ?? board.stages.find((s) => s.kind === 'discussion');
    if (!target) throw new BadRequestError('看板缺少可规划阶段');
    const t = now();
    this.archivePlanForReplan(
      taskId,
      plan,
      note
        ? `${continuingAfterReview ? '继续修改' : '要求重写'}：${snippet(note, 300)}`
        : continuingAfterReview
          ? '验收后继续修改'
          : '要求主控重写计划',
      t
    );
    if (target.id !== row.taskStatus) this.store.updateTask(taskId, { status: target.id });
    this.upsertReplanningPlaceholder(taskId, plan, t);
    this.recordEvent(taskId, {
      type: 'plan_regenerated',
      phase: 'plan',
      actorKind: 'user',
      actorName: '你',
      title: continuingAfterReview ? '验收后要求继续修改' : '要求主控重写计划',
      detail: note || '',
      status: 'done',
    });
    if (note) this.addSteering(taskId, `计划修改意见（请务必体现在新计划中）：${note}`);
    this.launch(taskId, false);
    return this.getWorkflow(taskId);
  }

  private addSteering(taskId: string, note: string): void {
    const list = this.steering.get(taskId) ?? [];
    list.push(note);
    this.steering.set(taskId, list);
  }

  private drainSteering(taskId: string): string {
    const list = this.steering.get(taskId) ?? [];
    if (list.length === 0) return '';
    this.steering.delete(taskId);
    try {
      for (const ins of this.store.pendingInstructions(taskId)) {
        this.store.updateInstruction(ins.id, { status: 'applied', appliedAt: now() });
      }
    } catch {
      /* ignore */
    }
    return list.join('\n');
  }

  private recordEvent(taskId: string, input: Parameters<TaskEventLog['record']>[1]): void {
    try {
      this.events.record(taskId, input);
    } catch {
      /* 事件记录失败不影响主流程 */
    }
  }

  /**
   * 是否在计划提交后自动批准、直接推进执行（风险驱动、无人值守失败关闭）：
   * - 无人值守任务（夜航 / 定时任务）：默认不自动批准计划，只有任务自身显式开启 autoApprovePlan 才自动推进；
   * - 交互式任务：默认自动推进；全局设置显式 always 或看板显式 always 时仍先审计划；
   * - 真正高风险的工具动作不在这里放行，仍由动作级权限策略拦截询问（publish / secrets / delete 等）。
   */
  private autoApprovePlan(board: Board | null, taskId?: string): boolean {
    if (taskId) {
      const job = this.store.getActiveNightJobByTaskId(taskId);
      if (job) return job.autoApprovePlan === true;
      const run = this.store.getScheduleRunByTaskId(taskId);
      if (run) {
        const schedule = this.store.getScheduleRow(run.scheduleId);
        return !!schedule && schedule.enabled && schedule.autoApprovePlan === true;
      }
    }
    if (this.store.getSetting('plan_approval_default') === 'always') return false;
    if (board && board.planApproval === 'always') return false;
    return true;
  }

  /** 主会话的一轮对话结束后：若计划已批准且处于可继续状态，自动续跑。 */
  private kickoffFromRunSettled(sessionId: string): void {
    const taskId = sessionId;
    if (this.busy.has(taskId)) return;
    // 自动协助冲突的 merge 回合由 handleMergeConflict 在回合结束后自行收尾判定，这里不重复处理。
    if (this.mergeAssisting.has(taskId)) return;
    // 存在待处理合并冲突（用户手动 merge 回合或残留冲突态）：复用同一判定并跳过正常自动续跑，
    // 避免交付仍为 failed 时误触发执行/验收流程。
    if (this.pendingMergeConflicts.has(taskId)) {
      void this.settleMergeConflictTurn(taskId);
      return;
    }
    const row = this.store.getSessionRow(taskId);
    if (!row || row.kind !== 'task') return;
    const board = this.boardOf(row);
    const stage = board?.stages.find((s) => s.id === row.taskStatus);
    if (!board || !stage || stage.kind === 'done' || stage.kind === 'cancelled') return;
    const plan = this.store.getTaskPlan(taskId);
    if (!plan || !plan.approvedAt || plan.pauseKind || plan.status === 'completed' || plan.status === 'cancelled') return;
    if (this.store.listPlanSteps(taskId).length === 0) return;
    if (plan.status !== 'planning' && plan.status !== 'executing') return;
    this.launch(taskId, true);
  }

  /** 清理某任务的合并冲突待处理状态与自动通知轮次（验收通过、交付成功、重新验收时调用）。 */
  private clearMergeConflictState(taskId: string): void {
    this.pendingMergeConflicts.delete(taskId);
    this.mergeConflictRounds.delete(taskId);
    this.mergeLastSettled.delete(taskId);
    this.mergeAssisting.delete(taskId);
  }

  /**
   * 合并冲突自动处置入口（由 DeliveryManager 在冲突交付 failed 落盘后经 setImmediate 调用）：
   * 1. 校验任务存在/已验收/交付仍 failed/不在运行且不在自动协助中；
   * 2. 记录任务事件（含冲突文件与是否自动通知）；轮次未超限时以 merge 模式自动通知总控；
   * 3. 回合结束后先移出协助态，再按「交付仍 failed 且任务分支 tip 已前进」自动重试交付。
   * 任何异常都在内部消化，不向交付或 HTTP 层抛出。
   */
  private async handleMergeConflict(taskId: string, info: MergeConflictInfo): Promise<void> {
    let assisting = false;
    try {
      const row = this.store.getSessionRow(taskId);
      if (!row || row.kind !== 'task') return;
      const plan = this.store.getTaskPlan(taskId);
      if (!plan || plan.acceptedAt == null) return;
      const deliveryRow = this.store.getTaskDelivery(taskId);
      if (!deliveryRow || deliveryRow.status !== 'failed') return;
      if (this.busy.has(taskId) || this.mergeAssisting.has(taskId)) return;
      // 记录待处理冲突上下文：用户手动 merge 回合与回合结束判定复用同一份信息。
      this.pendingMergeConflicts.set(taskId, info);
      const files = (Array.isArray(info?.conflictFiles) ? info.conflictFiles : []).map((f) => String(f));
      const rounds = this.mergeConflictRounds.get(taskId) ?? 0;
      if (rounds >= MAX_MERGE_AI_ROUNDS) {
        this.recordMergeConflictEvent(taskId, info, false, `已达自动通知上限 ${MAX_MERGE_AI_ROUNDS} 轮`, rounds);
        this.notifyMergeConflictManual(taskId, info, `自动通知已达 ${MAX_MERGE_AI_ROUNDS} 轮上限`);
        return;
      }
      const runTurn = this.runner.runConflictResolveTurn;
      if (typeof runTurn !== 'function') {
        this.recordMergeConflictEvent(taskId, info, false, '当前 Runner 不支持自动处理合并冲突', rounds);
        this.notifyMergeConflictManual(taskId, info, '当前 Runner 不支持自动处理合并冲突');
        return;
      }
      const nextRound = rounds + 1;
      this.mergeConflictRounds.set(taskId, nextRound);
      this.mergeAssisting.add(taskId);
      assisting = true;
      this.recordMergeConflictEvent(taskId, info, true, `第 ${nextRound}/${MAX_MERGE_AI_ROUNDS} 轮`, nextRound);
      try {
        const turn = await runTurn.call(this.runner, taskId, info);
        if (turn && turn.result) await turn.result;
      } catch (e) {
        this.recordEvent(taskId, {
          type: 'failure',
          phase: 'accept',
          actorKind: 'system',
          actorName: '自动交付',
          title: '合并冲突自动处理失败，已降级为人工处理',
          detail: `自动通知总控处理合并冲突失败：${snippet(errText(e), 300)}。请人工解决冲突后重试交付。`,
          status: 'failed',
          payload: { kind: 'merge_conflict', conflictFiles: files, round: nextRound, degraded: true },
        });
        this.notifyMergeConflictManual(taskId, info, `自动处理失败：${snippet(errText(e), 120)}`);
      }
    } catch {
      /* 自动处置入口不向交付或 HTTP 层抛错 */
    } finally {
      if (assisting) {
        // 回合结束：先清理协助态再判定，避免 isTaskBusy 残留或判定被自身阻塞。
        this.mergeAssisting.delete(taskId);
        try {
          await this.settleMergeConflictTurn(taskId);
        } catch {
          /* ignore */
        }
      }
    }
  }

  /**
   * 合并冲突回合结束后的统一判定（自动协助回合与用户手动 merge 回合复用）：
   * 交付仍为 failed 且任务分支 tip 已前进（与冲突记录不同）→ 自动 delivery.retry；
   * tip 未变或无法读取仅记录事件；retry 被拒（started:false）时记录原因并提示用户人工处理，不再循环。
   */
  private async settleMergeConflictTurn(taskId: string): Promise<void> {
    if (this.mergeSettling.has(taskId)) return;
    const info = this.pendingMergeConflicts.get(taskId);
    if (!info) return;
    this.mergeSettling.add(taskId);
    try {
      if (this.busy.has(taskId)) return;
      const deliveryRow = this.store.getTaskDelivery(taskId);
      if (!deliveryRow || deliveryRow.status !== 'failed') return;
      const round = this.mergeConflictRounds.get(taskId) ?? 0;
      const files = (Array.isArray(info.conflictFiles) ? info.conflictFiles : []).map((f) => String(f));
      const listText = files.join('、') || '（未列出冲突文件）';
      const tip = await revParse(info.repoRoot, `refs/heads/${info.taskBranch}`).catch(() => null);
      // 同一回合（冲突上下文 + 交付尝试次数 + 轮次 + 当前任务分支 tip）只判定一次，避免自动回合与 onTaskRunSettled 重复处理；
      // 用户手动提交后 tip 变化，签名随之变化，可复用同一判定。
      const sig = `${info.baseTip}|${info.taskTip}|${deliveryRow.attempts}|${round}|${tip ?? ''}`;
      if (this.mergeLastSettled.get(taskId) === sig) return;
      this.mergeLastSettled.set(taskId, sig);
      if (!tip) {
        this.recordEvent(taskId, {
          type: 'info',
          phase: 'accept',
          actorKind: 'system',
          actorName: '自动交付',
          title: '合并冲突回合结束：无法读取任务分支，未自动重试交付',
          detail: `无法读取任务分支 ${info.taskBranch}（${info.repoRoot}）的最新提交，请在任务工作目录确认并手动重试交付。`,
          status: 'info',
          payload: { kind: 'merge_conflict', conflictFiles: files, retried: false, reason: 'rev_parse_failed' },
        });
        return;
      }
      if (tip === info.taskTip) {
        this.recordEvent(taskId, {
          type: 'info',
          phase: 'accept',
          actorKind: 'system',
          actorName: '自动交付',
          title: '合并冲突回合结束：任务分支未更新，未自动重试交付',
          detail: `任务分支 ${info.taskBranch} 仍停留在冲突时的提交（${info.taskTip.slice(0, 10)}），冲突文件：${listText}。解决冲突并提交到任务分支后重试。`,
          status: 'info',
          payload: { kind: 'merge_conflict', conflictFiles: files, retried: false, reason: 'tip_unchanged' },
        });
        return;
      }
      // 任务分支已前进：更新待处理 tip 供后续判定，再自动重试交付。
      this.pendingMergeConflicts.set(taskId, { ...info, taskTip: tip });
      const retry = this.delivery.retry(taskId);
      if (!retry.started) {
        this.recordEvent(taskId, {
          type: 'failure',
          phase: 'accept',
          actorKind: 'system',
          actorName: '自动交付',
          title: '合并冲突已解决，但自动重试交付未启动',
          detail: `任务分支 ${info.taskBranch} 已更新到 ${tip.slice(0, 10)}，但自动重试交付被拒绝：${retry.reason ?? '未知原因'}。请人工解决冲突后重试交付。`,
          status: 'failed',
          payload: {
            kind: 'merge_conflict',
            conflictFiles: files,
            retried: false,
            reason: retry.reason ?? 'retry_rejected',
            taskTip: tip,
          },
        });
        this.notifyMergeConflictManual(taskId, info, `自动重试交付被拒绝：${retry.reason ?? '未知原因'}`);
        return;
      }
      this.recordEvent(taskId, {
        type: 'info',
        phase: 'accept',
        actorKind: 'system',
        actorName: '自动交付',
        title: '合并冲突已解决，自动重试交付',
        detail: `任务分支 ${info.taskBranch} 已从 ${info.taskTip.slice(0, 10)} 前进到 ${tip.slice(0, 10)}，已自动重试交付。`,
        status: 'info',
        payload: { kind: 'merge_conflict', conflictFiles: files, retried: true, taskTip: tip },
      });
    } catch {
      /* 判定失败不影响交付状态与后续操作 */
    } finally {
      this.mergeSettling.delete(taskId);
    }
  }

  /** 记录合并冲突相关任务事件（type 'info'，payload 含冲突文件与是否自动通知）。 */
  private recordMergeConflictEvent(
    taskId: string,
    info: MergeConflictInfo,
    autoNotified: boolean,
    summary: string,
    round: number
  ): void {
    const files = (Array.isArray(info?.conflictFiles) ? info.conflictFiles : []).map((f) => String(f));
    const listText = files.join('、') || '（未列出冲突文件）';
    this.recordEvent(taskId, {
      type: 'info',
      phase: 'accept',
      actorKind: 'system',
      actorName: '自动交付',
      title: autoNotified ? '检测到合并冲突，已自动通知总控处理' : '检测到合并冲突，未自动通知总控',
      detail: `合并到 ${info.baseBranch} 发生冲突：${listText}；${autoNotified ? `已自动通知总控在任务对话中处理（${summary}）` : `未自动通知总控（${summary}）`}。`,
      status: 'info',
      payload: {
        kind: 'merge_conflict',
        autoNotified,
        conflictFiles: files,
        baseBranch: info.baseBranch,
        baseTip: info.baseTip,
        taskBranch: info.taskBranch,
        taskTip: info.taskTip,
        workDir: info.workDir,
        repoRoot: info.repoRoot,
        round,
      },
    });
  }

  /** 向任务对话追加面向用户的人工处理提示（不触发运行；前端以「系统通知」样式展示）。 */
  private notifyMergeConflictManual(taskId: string, info: MergeConflictInfo, reason: string): void {
    try {
      const files = (Array.isArray(info?.conflictFiles) ? info.conflictFiles : []).map((f) => String(f));
      const listText = files.join('、') || '（未列出冲突文件）';
      const content = [
        '【自动通知 · 合并冲突需人工处理】',
        `交付时把任务分支合并到 ${info.baseBranch} 发生冲突，自动处理已停止：${reason}。请人工解决冲突后重试交付。`,
        `- 冲突文件：${listText}`,
        `- 任务分支：${info.taskBranch}（工作目录：${info.workDir}）`,
        '处理方式：在任务工作目录解决冲突并把改动提交到任务分支，然后点击「重试交付」；也可以直接在任务对话中发消息继续处理，本轮结束后系统会自动重试交付。',
      ].join('\n');
      this.store.addMessage(taskId, { role: 'user', content });
      this.notify(taskId);
    } catch {
      /* 提示失败不影响编排器与交付 */
    }
  }

  // ------------------------------------------------------------------ 驱动循环

  private launch(taskId: string, continueOnly = false): void {
    const rt: Runtime = {
      taskId,
      phase: 'idle',
      paused: false,
      cancelled: false,
      continueOnly,
      pendingPlan: null,
      pendingReview: null,
      active: new Map(),
      invalidPlanAttempts: 0,
      lastPlanFailure: null,
    };
    this.busy.add(taskId);
    this.runtimes.set(taskId, rt);
    this.notify(taskId);
    void this.drive(rt)
      .catch((e) => {
        try {
          this.pauseTask(rt, 'runtime_error', `编排器内部错误：${errText(e)}`);
        } catch {
          /* ignore */
        }
      })
      .finally(() => {
        this.busy.delete(taskId);
        this.runtimes.delete(taskId);
        this.notify(taskId);
      });
  }

  private async drive(rt: Runtime): Promise<void> {
    let guard = 0;
    while (!rt.paused && !rt.cancelled && guard++ < 200) {
      const taskId = rt.taskId;
      const row = this.store.getSessionRow(taskId);
      if (!row || row.kind !== 'task') return;
      const board = this.boardOf(row);
      if (!board) {
        this.pauseTask(rt, 'runtime_error', '任务未绑定有效的看板');
        return;
      }
      const stage = board.stages.find((s) => s.id === row.taskStatus);
      if (!stage) {
        this.pauseTask(rt, 'runtime_error', `当前阶段「${row.taskStatus ?? '(空)'}」已不在看板中`);
        return;
      }
      if (stage.kind === 'done') {
        this.finishPlan(taskId, 'completed');
        return;
      }
      if (stage.kind === 'cancelled') {
        this.finishPlan(taskId, 'cancelled');
        return;
      }
      if (await this.budgetGate(rt, row)) return;

      if (stage.kind === 'discussion') {
        const planNow = this.store.getTaskPlan(taskId);
        const stepsNow = this.store.listPlanSteps(taskId);
        if (planNow && planNow.status !== 'cancelled' && stepsNow.length > 0) {
          if (!planNow.approvedAt) return;
          const target = this.nextStage(board, stage);
          if (target) {
            this.moveStage(rt, row, board, target, false);
            continue;
          }
          this.finishPlan(taskId, 'completed');
          return;
        }
        const target = this.nextPlanningStage(board, stage);
        if (target) {
          this.moveStage(rt, row, board, target, true);
          continue;
        }
        if (rt.continueOnly) return;
        await this.planFlow(rt, row, board, stage);
        continue;
      }

      if (stage.kind === 'planning') {
        const planNow = this.store.getTaskPlan(taskId);
        const stepsNow = this.store.listPlanSteps(taskId);
        if (planNow && planNow.status === 'cancelled') this.store.clearTaskPlan(taskId);
        if (planNow && planNow.status !== 'cancelled' && stepsNow.length > 0) {
          if (!planNow.approvedAt) return;
          const target = this.nextStage(board, stage);
          if (target) {
            this.moveStage(rt, row, board, target, false);
            continue;
          }
          this.finishPlan(taskId, 'completed');
          return;
        }
        if (rt.continueOnly) return;
        await this.planFlow(rt, row, board, stage);
        continue;
      }

      if (stage.kind === 'execution') {
        const planNow = this.store.getTaskPlan(taskId);
        const stepsNow = this.store.listPlanSteps(taskId);
        if (!planNow || planNow.status === 'cancelled' || stepsNow.length === 0) {
          if (rt.continueOnly) return;
          await this.planFlow(rt, row, board, stage);
          continue;
        }
        if (!planNow.approvedAt) return;
        this.store.upsertTaskPlan({
          ...planNow,
          status: 'executing',
          pauseKind: null,
          pauseReason: null,
          error: null,
          updatedAt: now(),
        });
        const outcome = await this.executeSteps(rt, row, board, stage);
        if (rt.paused || rt.cancelled) return;
        if (outcome === 'rework') continue;
        if (outcome === 'complete') {
          const target = this.nextStage(board, stage);
          if (target) {
            this.moveStage(rt, row, board, target, false);
            continue;
          }
          this.finishPlan(taskId, 'completed');
        }
        return;
      }

      // review / testing 阶段：由验收 Agent 给出结构化结论
      {
        const planNow = this.store.getTaskPlan(taskId);
        if (planNow && !planNow.approvedAt && planNow.status !== 'cancelled') return;
      }
      const decision = await this.reviewFlow(rt, row, board, stage);
      if (rt.paused || rt.cancelled) return;
      if (decision?.passed) {
        const target = this.nextStage(board, stage);
        const enteringAcceptance = !target || target.kind === 'done';
        if (enteringAcceptance) {
          // 交付回执：评审通过后、进入 awaiting_acceptance 之前，用机器可复现的检查核验交付物。
          // 只有 failed 会阻断验收并自动返工；inconclusive / verified 正常进入验收。
          const receipt = await maybeGenerateTaskReceipt(
            { store: this.store },
            {
              taskId,
              sessionId: row.id,
              workspaceId: row.workspaceId ?? null,
              cwd: row.cwd,
              clean: undefined,
            }
          );
          if (rt.paused || rt.cancelled) return;
          if (receipt) {
            this.recordReceiptEvent(taskId, receipt);
            if (receipt.status === 'failed') {
              if (await this.autoRework(rt, row, board, stage, { source: 'receipt', receipt })) continue;
              return;
            }
          }
        }
        if (target) {
          this.moveStage(rt, row, board, target, false);
          continue;
        }
        this.finishPlan(taskId, 'completed');
        return;
      }
      if (decision?.continueFlow) continue;
      return;
    }
  }

  // ------------------------------------------------------------------ 规划阶段

  private async planFlow(rt: Runtime, row: SessionRow, board: Board, stage: BoardStage): Promise<void> {
    const taskId = row.id;
    if (rt.continueOnly) {
      rt.paused = true;
      return;
    }
    const coordinator = this.resolveBoardCoordinator(board);
    if (!coordinator) {
      this.pauseTask(rt, 'runtime_error', '看板的总控助手不存在或已停用，无法生成计划');
      return;
    }
    if (this.store.countTaskRuns(taskId) >= board.maxRuns) {
      this.pauseTask(rt, 'budget', `已达到看板的最大运行次数（${board.maxRuns}），流程暂停`);
      return;
    }
    const previous = this.store.getTaskPlan(taskId);
    this.store.clearTaskPlan(taskId);
    const t = now();
    const placeholder: TaskPlan = {
      taskId,
      summary: '',
      status: 'planning',
      pauseReason: null,
      pauseKind: null,
      error: null,
      runCount: this.store.countTaskRuns(taskId),
      createdAt: previous?.createdAt ?? t,
      updatedAt: t,
      version: this.allocatePlanVersion(taskId, previous),
      approvedAt: null,
      acceptedAt: null,
      reworkCount: previous?.reworkCount ?? 0,
      autoReworkCount: previous?.autoReworkCount ?? 0,
      feedback: previous?.feedback ?? null,
      degraded: previous?.degraded ?? false,
      schedulingVersion: previous?.schedulingVersion ?? 0,
    };
    this.store.upsertTaskPlan(placeholder);

    rt.pendingPlan = null;
    rt.pendingReview = null;
    rt.phase = 'planning';
    rt.invalidPlanAttempts = 0;
    rt.lastPlanFailure = null;

    let session: SessionRow;
    try {
      session = await this.runner.createWorkflowSession(row, {
        agentId: coordinator.id,
        title: `规划 · ${row.title}`,
        description: '总控助手生成执行计划',
      });
    } catch (e) {
      this.pauseTask(rt, 'runtime_error', `创建规划会话失败：${errText(e)}`);
      return;
    }
    const run: TaskRun = {
      id: randomUUID(),
      taskId,
      stepId: null,
      stageId: row.taskStatus ?? stage.id,
      agentId: coordinator.id,
      kind: 'plan',
      status: 'running',
      sessionId: session.id,
      error: null,
      summary: null,
      startedAt: now(),
      finishedAt: null,
    };
    this.store.insertTaskRun(run);
    this.trackRun(rt, 'plan', { sessionId: session.id, runId: run.id });
    this.notify(taskId);

    let prompt = this.buildPlanPrompt(row, board, stage, coordinator);
    const planSteer = this.drainSteering(taskId);
    if (planSteer) prompt += `\n\n用户补充要求 / 验收反馈（必须体现在新计划中）：\n${planSteer}`;
    if (previous?.feedback) {
      prompt += `\n\n上一次自动返工反馈（来自评审/机器验证/步骤失败，必须在本次重规划中逐条修复，并在步骤里写明验证方式）：\n${previous.feedback}`;
    }
    if ((previous?.autoReworkCount ?? 0) > 0) {
      prompt += `\n\n当前已是第 ${previous?.autoReworkCount} 次自动返工；本次仍须严格按分工要求重新规划并真正落地改动。`;
    }
    let result: WorkflowTurnResult;
    try {
      const started = await this.runner.runWorkflowTurn(session.id, prompt, {
        mode: 'plan',
        taskId,
        stageId: row.taskStatus ?? stage.id,
        stepId: null,
      });
      result = await started.result;
    } catch (e) {
      result = { status: 'error', error: errText(e) };
    }
    this.untrackRun(rt, 'plan');
    const finished = now();
    const pendingPlan = rt.pendingPlan as { stepCount: number } | null;
    const runStatus: TaskRun['status'] =
      result.status === 'completed' ? 'completed' : result.status === 'stopped' ? 'stopped' : 'failed';
    this.store.updateTaskRun(run.id, {
      status: runStatus,
      error: (result.status === 'error' || result.status === 'failed') ? result.error ?? '规划失败' : null,
      summary: pendingPlan ? `已提交执行计划（${pendingPlan.stepCount} 步）` : null,
      finishedAt: finished,
    });
    this.notify(taskId);
    if (rt.cancelled) return;
    if (rt.paused) {
      // 手动确认模式下，Agent 在本轮规划中调用 submit_plan 就会把 rt.paused 置为 true。
      // 预算仍须按本轮最新用量复检，避免「计划刚好越线」却停在待确认而漏掉预算暂停与检查点。
      const pausedPlan = this.store.getTaskPlan(taskId);
      if (pausedPlan?.status === 'paused' && pausedPlan.pauseKind === 'plan_review') {
        await this.budgetGate(rt, this.store.getSessionRow(taskId) ?? row);
      }
      return;
    }
    if ((result.status === 'error' || result.status === 'failed') && result.error?.startsWith(BUDGET_EXCEEDED_PREFIX)) {
      await this.budgetGate(rt, this.store.getSessionRow(taskId) ?? row);
      return;
    }
    if (result.status !== 'completed') {
      const lastFail = rt.lastPlanFailure ? `（最近一次计划提交失败：${cleanText(rt.lastPlanFailure, 500)}）` : '';
      this.pauseTask(
        rt,
        'plan_failed',
        `规划运行失败：${result.error || (result.status === 'stopped' ? '运行被停止' : '未知错误')}${lastFail}`,
        rt.lastPlanFailure ?? undefined
      );
      return;
    }
    if (!pendingPlan) {
      const lastFail = rt.lastPlanFailure ? cleanText(rt.lastPlanFailure, 500) : '';
      this.pauseTask(
        rt,
        'plan_failed',
        lastFail ? `规划 Agent 未提交执行计划，可点击重试（最后失败原因：${lastFail}）` : '规划 Agent 未提交执行计划，可点击重试',
        lastFail || null
      );
      return;
    }
  }

  /** 记录一次「计划提交失败」任务事件（phase=plan、actor=tool、status=failed，payload 标记 submit_plan 失败原因）。 */
  private recordPlanSubmitFailureEvent(
    taskId: string,
    ctx: Pick<WorkflowHookContext, 'runId'>,
    reason: string,
    attempt: number,
    kind: 'validation' | 'parse' | 'truncated',
    paused = false
  ): void {
    this.recordEvent(taskId, {
      type: 'tool_call',
      phase: 'plan',
      actorKind: 'tool',
      actorName: '计划校验',
      title: paused ? '计划提交连续失败，规划已暂停' : '计划提交失败',
      detail: cleanText(reason, 1200),
      status: 'failed',
      runId: ctx.runId || null,
      payload: { tool: 'submit_plan', planSubmit: true, failureKind: kind, attempt },
    });
  }

  /**
   * Runner 在 submit_plan 参数 JSON 解析失败/被截断时回调：与字段/schema/分工校验统一计数
   * （上限 MAX_INVALID_PLAN_ATTEMPTS），每次失败写任务事件；达到上限暂停 plan_failed 并让本轮立即结束。
   */
  private notePlanSubmitFailure(
    ctx: WorkflowHookContext,
    info: { kind: PlanSubmitFailureKind; reason: string }
  ): { success: boolean; result?: string; error?: string } {
    const rt = this.runtimes.get(ctx.taskId);
    if (!rt || rt.phase !== 'planning' || rt.paused || rt.cancelled) return { success: false };
    if (rt.pendingPlan) return { success: false };
    const clean = cleanText(info.reason, 900) || 'submit_plan 参数解析失败';
    rt.lastPlanFailure = clean;
    rt.invalidPlanAttempts += 1;
    const attempts = rt.invalidPlanAttempts;
    const kind: 'parse' | 'truncated' = info.kind === 'truncated' ? 'truncated' : 'parse';
    const willPause = attempts >= MAX_INVALID_PLAN_ATTEMPTS;
    this.recordPlanSubmitFailureEvent(rt.taskId, ctx, clean, attempts, kind, willPause);
    if (willPause) {
      const label = kind === 'truncated' ? '输出被截断' : '参数非法';
      const reason = `计划提交连续失败（${label}，共 ${attempts} 次）：${clean}`;
      this.pauseTask(rt, 'plan_failed', cleanText(reason, 900), clean);
      return {
        success: true,
        result: `计划提交已连续失败 ${attempts} 次，规划已暂停：${cleanText(clean, 500)}。请立即结束本轮，不要继续输出或重试 submit_plan，等待用户处理。`,
      };
    }
    return {
      success: false,
      error: `${clean}（计划提交第 ${attempts} 次失败，剩余 ${Math.max(0, MAX_INVALID_PLAN_ATTEMPTS - attempts)} 次机会；连续失败 ${MAX_INVALID_PLAN_ATTEMPTS} 次将暂停规划，等待用户重试）`,
    };
  }

  /**
   * 统一处理 submit_plan 的校验失败：累计 invalidPlanAttempts、写「计划提交失败」事件；
   * 连续失败达 MAX_INVALID_PLAN_ATTEMPTS 时暂停 plan_failed 并返回 success:true 结束本轮。
   */
  private rejectPlan(
    rt: Runtime,
    ctx: WorkflowHookContext,
    message: string,
    kindLabel = '校验失败'
  ): { success: boolean; result?: string; error?: string } {
    const clean = cleanText(message, 900) || '计划校验失败';
    rt.lastPlanFailure = clean;
    rt.invalidPlanAttempts += 1;
    const attempts = rt.invalidPlanAttempts;
    const willPause = attempts >= MAX_INVALID_PLAN_ATTEMPTS && !rt.pendingPlan;
    this.recordPlanSubmitFailureEvent(rt.taskId, ctx, clean, attempts, 'validation', willPause);
    if (willPause) {
      const reason = `计划提交连续失败（${kindLabel}，共 ${attempts} 次）：${clean}`;
      this.pauseTask(rt, 'plan_failed', cleanText(reason, 900), clean);
      return {
        success: true,
        result: `计划提交已连续失败 ${attempts} 次，规划已暂停：${cleanText(clean, 500)}。请立即结束本轮，不要继续重试 submit_plan，等待用户处理。`,
      };
    }
    return {
      success: false,
      error: `${message}\n（计划提交第 ${attempts} 次失败，剩余 ${Math.max(0, MAX_INVALID_PLAN_ATTEMPTS - attempts)} 次机会；连续失败 ${MAX_INVALID_PLAN_ATTEMPTS} 次将暂停规划，等待用户重试）`,
    };
  }

  private submitPlan(ctx: WorkflowHookContext, args: any): { success: boolean; result?: string; error?: string } {
    const rt = this.runtimes.get(ctx.taskId);
    if (!rt || rt.phase !== 'planning') return { success: false, error: '当前运行不在规划阶段，不能提交计划' };
    if (rt.pendingPlan) {
      // 已成功提交后的重复调用：同样计入失败预算并记事件；达到上限时按统一规则暂停。
      const msg = '本轮已经提交过计划，请等待本轮结束';
      rt.invalidPlanAttempts += 1;
      rt.lastPlanFailure = msg;
      const attempts = rt.invalidPlanAttempts;
      if (attempts >= MAX_INVALID_PLAN_ATTEMPTS) {
        this.recordPlanSubmitFailureEvent(ctx.taskId, ctx, msg, attempts, 'validation', true);
        this.pauseTask(rt, 'plan_failed', cleanText(`计划提交连续失败（校验失败，共 ${attempts} 次）：${msg}`, 900), msg);
        return {
          success: true,
          result: `计划提交已连续失败 ${attempts} 次，规划已暂停：${msg}。请立即结束本轮，等待用户处理。`,
        };
      }
      this.recordPlanSubmitFailureEvent(ctx.taskId, ctx, msg, attempts, 'validation');
      return {
        success: false,
        error: `${msg}（计划提交第 ${attempts} 次失败，剩余 ${Math.max(0, MAX_INVALID_PLAN_ATTEMPTS - attempts)} 次机会）`,
      };
    }
    const row = this.store.getSessionRow(ctx.taskId);
    if (!row || row.kind !== 'task') return { success: false, error: '任务不存在' };
    const board = this.boardOf(row);
    if (!board) return { success: false, error: '任务未绑定看板' };
    if (!args || typeof args !== 'object') return this.rejectPlan(rt, ctx, '参数格式不正确');
    const summary = readableMultiline(cleanText(args.summary, 4000));
    if (!summary) return this.rejectPlan(rt, ctx, 'summary 不能为空');
    const rawSteps = Array.isArray(args.steps) ? args.steps : null;
    if (!rawSteps || rawSteps.length === 0) return this.rejectPlan(rt, ctx, 'steps 至少需要 1 个可执行步骤');
    if (rawSteps.length > board.maxSteps) {
      return this.rejectPlan(rt, ctx, `步骤数 ${rawSteps.length} 超过看板最大步骤数 ${board.maxSteps}`);
    }

    // 本任务已有动态专家：供 parseTaskSubagents 复用（省略 systemPrompt 按名称/key）与物化去重。
    const existingTaskDynamic = listDynamicAgentsForSource(this.store, ctx.taskId);
    const parsedSubagents = parseTaskSubagents(args.subagents, args.reviewer, {
      taskId: ctx.taskId,
      existing: existingTaskDynamic,
    });
    if (parsedSubagents.errors.length > 0) {
      return this.rejectPlan(rt, ctx, `内联专家定义有误：${parsedSubagents.errors.join('；')}`);
    }
    const coordinator = this.resolveBoardCoordinator(board);
    if (!coordinator) {
      return { success: false, error: '看板的总控助手不存在或已停用，无法确定步骤执行者' };
    }
    const subagentIds = new Map<string, string>(
      parsedSubagents.subagents.map((d) => [d.key, resolveTaskSubagentAgentId(this.store, ctx.taskId, d)])
    );
    const reviewerId = parsedSubagents.reviewer ? resolveTaskReviewerAgentId(this.store, ctx.taskId, parsedSubagents.reviewer) : null;
    // 复用的已有任务专家（含直接引用已有专家 ID 的步骤）也计入动态专家集合。
    const reviewerIds = new Set<string>(
      existingTaskDynamic.filter((a) => isTaskReviewerDynamicAgent(a, ctx.taskId)).map((a) => a.id)
    );
    if (reviewerId) reviewerIds.add(reviewerId);
    const expertIds = new Set<string>([...subagentIds.values()]);
    for (const a of existingTaskDynamic) {
      if (a.enabled && !reviewerIds.has(a.id)) expertIds.add(a.id);
    }
    const dynamicIds = new Set<string>([...expertIds, ...reviewerIds]);

    const parsed: Array<{
      title: string;
      description: string;
      instruction: string;
      agentId: string;
      modelConfigId: string | null;
      modelId: string | null;
      dependsIdx: number[];
      acceptance: string[];
    }> = [];
    for (let i = 0; i < rawSteps.length; i++) {
      const s = rawSteps[i];
      if (!s || typeof s !== 'object') return this.rejectPlan(rt, ctx, `第 ${i + 1} 步格式不正确`);
      const title = cleanText(s.title, 120);
      const instruction = cleanText(s.instruction, 4000);
      const description = cleanText(s.description, 1000);
      if (!title) return this.rejectPlan(rt, ctx, `第 ${i + 1} 步缺少 title`);
      if (!instruction) return this.rejectPlan(rt, ctx, `第 ${i + 1} 步缺少 instruction`);
      // 约定优先：agentKey 引用内联专家（"main" 表示总控自己）；agentId 只接受本任务动态专家，其余一律回退总控。
      const rawKey = cleanText(s.agentKey, 60).toLowerCase();
      const rawAgentId = cleanText(s.agentId, 80);
      let agentId: string;
      if (rawKey) {
        if (rawKey === 'main' || rawKey === 'coordinator' || rawKey === 'assistant' || rawKey === 'self') {
          agentId = coordinator.id;
        } else if (subagentIds.has(rawKey)) {
          agentId = subagentIds.get(rawKey)!;
        } else {
          return this.rejectPlan(rt, ctx, `第 ${i + 1} 步的 agentKey「${rawKey}」未在 subagents 中定义；由总控自己执行请写 "main"`);
        }
      } else if (rawAgentId) {
        // 只有本任务动态专家与总控可执行；历史旧 agentId / 未知 id 统一回退总控。
        agentId = dynamicIds.has(rawAgentId) || rawAgentId === coordinator.id ? rawAgentId : coordinator.id;
      } else {
        agentId = coordinator.id;
      }
      const rawDeps = Array.isArray(s.dependsOn) ? s.dependsOn : [];
      const dependsIdx: number[] = [];
      for (const dep of rawDeps) {
        if (typeof dep !== 'string' && typeof dep !== 'number') {
          return this.rejectPlan(rt, ctx, `第 ${i + 1} 步的 dependsOn 必须是 step-N 字符串或步骤序号`);
        }
        const ref = String(dep).trim();
        const m = /^step-(\d+)$/i.exec(ref) ?? /^(\d+)$/.exec(ref);
        const n = m ? Number(m[1]) : NaN;
        if (!Number.isInteger(n) || n < 1 || n > rawSteps.length) {
          return this.rejectPlan(rt, ctx, `第 ${i + 1} 步的依赖「${ref}」无效：只能引用 1..${rawSteps.length} 的步骤`);
        }
        const idx = n - 1;
        if (idx === i) return this.rejectPlan(rt, ctx, `第 ${i + 1} 步不能依赖自身`);
        if (!dependsIdx.includes(idx)) dependsIdx.push(idx);
      }
      const acceptanceRaw = Array.isArray(s.acceptance) ? s.acceptance : [];
      const acceptance = acceptanceRaw
        .filter((x: unknown) => typeof x === 'string')
        .map((x: string) => x.trim())
        .filter(Boolean)
        .slice(0, 12)
        .map((x: string) => x.slice(0, 400));
      const { modelConfigId, modelId } = this.parseStepModelOverride(s, `第 ${i + 1} 步`);
      parsed.push({ title, description, instruction, agentId, modelConfigId, modelId, dependsIdx, acceptance });
    }
    // 依赖环检测（DFS 三色）
    const color = new Array<number>(parsed.length).fill(0);
    const visit = (i: number): boolean => {
      if (color[i] === 1) return false;
      if (color[i] === 2) return true;
      color[i] = 1;
      for (const d of parsed[i].dependsIdx) if (!visit(d)) return false;
      color[i] = 2;
      return true;
    };
    for (let i = 0; i < parsed.length; i++) {
      if (!visit(i)) return this.rejectPlan(rt, ctx, '步骤依赖存在循环，请调整 dependsOn 后重新提交');
    }

    // 复杂任务（步骤数 ≥3）强制真正分工：动态专家定义/复用 + 实现步骤交给专家 + 独立 reviewer 验收。
    if (parsed.length >= 3) {
      const issues: string[] = [];
      if (expertIds.size === 0) {
        issues.push('未定义任何动态专家：复杂任务必须在内联 subagents 中定义至少 1 个专家（key/name/systemPrompt），并用步骤的 agentKey 引用，或直接引用本任务已有的动态专家 ID');
      }
      if (!reviewerId) {
        issues.push('未定义独立 reviewer：复杂任务必须提供 reviewer（含 name/systemPrompt），由与执行者不同的评审专家完成验收，不能用总控自审');
      }
      let dynamicStepCount = 0;
      for (let i = 0; i < parsed.length; i++) {
        const p = parsed[i];
        const label = `第 ${i + 1} 步「${p.title}」`;
        const verifyStep = isVerificationStepText(p.title, p.description);
        const integrationStep = isIntegrationStepText(p.title, p.description);
        if (reviewerIds.has(p.agentId)) {
          if (!verifyStep) {
            issues.push(`${label} 是实现/执行步骤却分配给了 reviewer；reviewer 只做只读验证/评审，请改由开发专家执行`);
          }
          continue;
        }
        if (expertIds.has(p.agentId)) dynamicStepCount += 1;
        if (p.agentId === coordinator.id && !integrationStep && !verifyStep) {
          issues.push(`${label} 是实现类步骤却由总控自己执行；复杂任务中总控只做规划/集成/收尾/验证，请把实现步骤用 agentKey 分配给 subagents 中的专家`);
        }
      }
      if (expertIds.size > 0 && dynamicStepCount === 0) {
        issues.push('没有任何步骤分配给动态专家：请用 agentKey 把实现步骤交给 subagents 中的专家执行（或直接引用已有专家 ID；不能只在 subagents 里挂名）');
      }
      if (issues.length > 0) {
        rt.lastPlanFailure = cleanText(`计划不符合复杂任务分工要求：${issues.join('；')}`, 900);
        rt.invalidPlanAttempts += 1;
        const attempts = rt.invalidPlanAttempts;
        const willPause = attempts >= MAX_INVALID_PLAN_ATTEMPTS;
        this.recordPlanSubmitFailureEvent(rt.taskId, ctx, rt.lastPlanFailure, attempts, 'validation', willPause);
        if (willPause) {
          const reason = `计划连续 ${attempts} 次不符合复杂任务分工要求：${issues.join('；')}`;
          this.pauseTask(rt, 'plan_failed', cleanText(reason, 900), cleanText(rt.lastPlanFailure, 900));
          return {
            success: true,
            result: `计划未通过分工校验，已暂停（${cleanText(reason, 500)}）。请立即结束本轮，等待用户处理。`,
          };
        }
        return {
          success: false,
          error:
            `复杂任务（${parsed.length} 步）计划不符合分工要求，请修正后在同一轮重新调用 submit_plan（剩余 ${MAX_INVALID_PLAN_ATTEMPTS - attempts} 次机会）：\n` +
            `- ${issues.join('\n- ')}\n` +
            '要求：在 subagents 中定义实现专家（key/name/systemPrompt）并在实现步骤用 agentKey 引用；定义独立 reviewer；总控只承担规划/集成/收尾步骤；步骤用 dependsOn 标明依赖（可并行的步骤不要互相依赖）。',
        };
      }
    }

    // 校验全部通过后再物化本任务的内联专家，避免无效计划留下残留 Agent。
    materializeTaskSubagents(this.store, ctx.taskId, parsedSubagents.subagents);
    if (parsedSubagents.reviewer) materializeTaskReviewer(this.store, ctx.taskId, parsedSubagents.reviewer);

    const t = now();
    const previous = this.store.getTaskPlan(ctx.taskId);
    const ids = parsed.map(() => randomUUID());
    this.store.clearTaskPlan(ctx.taskId);
    const basePlan: TaskPlan = {
      taskId: ctx.taskId,
      summary,
      status: 'planning',
      pauseReason: null,
      pauseKind: null,
      error: null,
      runCount: this.store.countTaskRuns(ctx.taskId),
      createdAt: previous?.createdAt ?? t,
      updatedAt: t,
      version: this.allocatePlanVersion(ctx.taskId, previous),
      approvedAt: null,
      acceptedAt: null,
      reworkCount: previous?.reworkCount ?? 0,
      autoReworkCount: previous?.autoReworkCount ?? 0,
      feedback: previous?.feedback ?? null,
      degraded: previous?.degraded ?? false,
      schedulingVersion: SCHEDULING_VERSION_DAG,
    };
    this.store.upsertTaskPlan(basePlan);
    const insertedSteps: PlanStep[] = [];
    for (let i = 0; i < parsed.length; i++) {
      const p = parsed[i];
      const step: PlanStep = {
        id: ids[i],
        taskId: ctx.taskId,
        seq: i + 1,
        title: p.title,
        description: p.description,
        instruction: p.instruction,
        agentId: p.agentId,
        modelConfigId: p.modelConfigId,
        modelId: p.modelId,
        dependsOn: p.dependsIdx.map((d) => ids[d]),
        acceptance: p.acceptance,
        status: 'pending',
        attempts: 0,
        output: null,
        error: null,
        sessionId: null,
        startedAt: null,
        finishedAt: null,
        updatedAt: t,
      };
      this.store.insertPlanStep(step);
      insertedSteps.push(step);
    }
    this.store.insertPlanRevision({
      id: randomUUID(),
      taskId: ctx.taskId,
      version: basePlan.version,
      kind: 'submitted',
      summary,
      steps: snapshotPlanStepsForRevision(insertedSteps),
      comment:
        previous && (previous.autoReworkCount ?? 0) > 0
          ? `主控根据自动返工反馈重新规划（第 ${previous.autoReworkCount} 次自动返工）`
          : previous && previous.reworkCount
            ? `主控根据反馈重新规划（第 ${previous.reworkCount} 次打回）`
            : '主控生成计划',
      createdAt: t,
    });
    const content = [
      `**计划摘要**：${summary}`,
      '',
      ...parsed.map((p, i) => {
        const agent = resolveRuntimeAgent(this.store, p.agentId);
        const deps = p.dependsIdx.length ? p.dependsIdx.map((d) => `步骤 ${d + 1}`).join('、') : '无';
        return `${i + 1}. **${p.title}**（负责：${agent?.name ?? p.agentId}；依赖：${deps}）\n   - 执行说明：${p.instruction}`;
      }),
    ].join('\n');
    this.store.insertTaskArtifact({
      id: randomUUID(),
      taskId: ctx.taskId,
      stepId: null,
      stageId: ctx.stageId ?? null,
      type: 'plan',
      title: '执行计划',
      content: content.slice(0, 50000),
      createdAt: t,
    });
    rt.pendingPlan = { stepCount: parsed.length };
    const autoApprove = this.autoApprovePlan(board, ctx.taskId);
    if (autoApprove) {
      this.store.upsertTaskPlan({ ...basePlan, approvedAt: t, updatedAt: t });
      this.recordEvent(ctx.taskId, {
        type: 'plan_submitted',
        phase: 'plan',
        actorKind: 'agent',
        actorName: resolveRuntimeAgent(this.store, ctx.agentId).name,
        title: `已生成执行计划（${parsed.length} 步，v${basePlan.version}）`,
        detail: summary,
        status: 'done',
        runId: ctx.runId,
      });
      this.notify(ctx.taskId);
      return {
        success: true,
        result: `计划已提交并自动批准：共 ${parsed.length} 步。请立即结束本轮，不要调用其他工具；下一步将由编排器自动执行。`,
      };
    }
    this.store.upsertTaskPlan({
      ...basePlan,
      status: 'paused',
      pauseKind: 'plan_review',
      pauseReason: '计划已生成，等待你确认后开始执行',
      updatedAt: t,
    });
    rt.paused = true;
    this.recordEvent(ctx.taskId, {
      type: 'plan_submitted',
      phase: 'plan',
      actorKind: 'agent',
      actorName: resolveRuntimeAgent(this.store, ctx.agentId).name,
      title: `已生成执行计划（${parsed.length} 步，v${basePlan.version}），等待你确认`,
      detail: summary,
      status: 'waiting',
      runId: ctx.runId,
    });
    this.notify(ctx.taskId);
    return {
      success: true,
      result: `计划已提交并保存：共 ${parsed.length} 步，已暂停等待用户确认。请立即结束本轮，不要调用其他工具；用户确认后会由编排器自动执行。`,
    };
  }

  // ------------------------------------------------------------------ 执行阶段

  private async executeSteps(
    rt: Runtime,
    row: SessionRow,
    board: Board,
    stage: BoardStage
  ): Promise<'complete' | 'paused' | 'rework'> {
    const taskId = row.id;
    rt.phase = 'executing';
    this.normalizeSteps(taskId, false);
    let guard = 0;
    while (!rt.paused && !rt.cancelled && guard++ < 500) {
      if (await this.budgetGate(rt, this.store.getSessionRow(taskId) ?? row)) return 'paused';
      const steps = this.store.listPlanSteps(taskId);
      if (steps.every((s) => s.status === 'completed' || s.status === 'skipped')) return 'complete';
      const ready = steps
        .filter((s) => {
          if (s.status !== 'pending') return false;
          return s.dependsOn.every((id) => {
            const dep = steps.find((x) => x.id === id);
            return !!dep && (dep.status === 'completed' || dep.status === 'skipped');
          });
        })
        .sort((a, b) => a.seq - b.seq);
      if (ready.length === 0) {
        const failedSteps = steps.filter((s) => s.status === 'failed');
        if (failedSteps.length > 0) {
          const feedback = `以下步骤处于失败状态，无法继续推进：\n${failedSteps
            .map((s) => `- 步骤 ${s.seq}「${s.title}」：${snippet(s.error || '未知错误', 500)}`)
            .join('\n')}`;
          const cont = await this.autoRework(rt, row, board, stage, { source: 'step', feedback });
          return cont ? 'rework' : 'paused';
        }
        this.pauseTask(rt, 'step_failed', '没有可执行的就绪步骤：可能存在失败的依赖或未知阻塞');
        return 'paused';
      }
      const plan = this.store.getTaskPlan(taskId);
      const dag = plan?.schedulingVersion === SCHEDULING_VERSION_DAG;
      const limit = dag ? this.resolveParallelLimit(board) : 1;
      const remainingRuns = board.maxRuns - this.store.countTaskRuns(taskId);
      if (remainingRuns <= 0) {
        this.pauseTask(rt, 'budget', `已达到看板的最大运行次数（${board.maxRuns}），流程暂停`);
        return 'paused';
      }
      const wave = ready.slice(0, Math.max(1, Math.min(limit, ready.length, remainingRuns)));
      let isolation: ParallelWave | null = null;
      if (wave.length > 1) {
        isolation = await this.prepareParallelWave(rt, row, board, wave);
      }
      if (!isolation) {
        // 串行路径：单步或无法隔离时的安全回退（ready[0]）
        const step = wave[0];
        const outcome = await this.runOneStep(rt, row, board, stage, step.id);
        if (outcome === 'paused') return 'paused';
        if (rt.paused || rt.cancelled) return 'paused';
        if (outcome === 'failed') {
          const fresh = this.store.getPlanStep(step.id);
          const feedback = `步骤 ${step.seq}「${step.title}」执行失败：${fresh?.error || '未知错误'}`;
          const cont = await this.autoRework(rt, row, board, stage, { source: 'step', feedback });
          return cont ? 'rework' : 'paused';
        }
        continue;
      }
      // 并行波次：每个步骤在独立 git worktree/分支执行，完成后按 seq 串行合并回任务工作树
      const waveOutcome = await this.runParallelWave(rt, row, board, stage, wave, isolation);
      if (rt.paused || rt.cancelled) return 'paused';
      if (waveOutcome === 'paused') return 'paused';
      if (waveOutcome === 'failed') {
        const failedSteps = wave
          .map((s) => this.store.getPlanStep(s.id))
          .filter((s): s is PlanStep => !!s && s.status === 'failed');
        const feedback =
          failedSteps.length > 0
            ? `并行步骤执行失败：\n${failedSteps
                .map((s) => `- 步骤 ${s.seq}「${s.title}」：${snippet(s.error || '未知错误', 600)}`)
                .join('\n')}`
            : '并行步骤执行失败';
        const cont = await this.autoRework(rt, row, board, stage, { source: 'step', feedback });
        return cont ? 'rework' : 'paused';
      }
    }
    return rt.cancelled || rt.paused ? 'paused' : 'complete';
  }

  private async runOneStep(
    rt: Runtime,
    row: SessionRow,
    board: Board,
    stage: BoardStage,
    stepId: string,
    opts: { isolation?: StepWorkspace; skipBeforeCheckpoint?: boolean; skipAfterCheckpoint?: boolean } = {}
  ): Promise<'completed' | 'failed' | 'paused'> {
    const taskId = row.id;
    const stepCwd = opts.isolation?.dir ?? row.cwd;
    for (;;) {
      if (rt.paused || rt.cancelled) return 'paused';
      if (await this.budgetGate(rt, this.store.getSessionRow(taskId) ?? row, stepId)) return 'paused';
      const step = this.store.getPlanStep(stepId);
      if (!step) return 'failed';
      if (step.attempts >= board.maxAttempts) return 'failed';
      if (this.store.countTaskRuns(taskId) >= board.maxRuns) {
        this.pauseTask(rt, 'budget', `已达到看板的最大运行次数（${board.maxRuns}），流程暂停`);
        return 'paused';
      }
      if (rt.paused || rt.cancelled) return 'paused';
      // 运行时回退：本任务仍有效的动态专家保留原身份；历史旧 agentId / 总控统一回退内置总控。
      const requestedStepAgent = this.store.getAgentRow(step.agentId);
      const agent = isTaskDynamicAgent(requestedStepAgent, taskId) && requestedStepAgent?.enabled
        ? requestedStepAgent
        : coordinatorAgentView(this.store);
      // 可恢复执行：每次尝试前先保存一份检查点（失败自动跳过非 Git 工作区）。并行步骤由波次统一处理。
      if (!opts.skipBeforeCheckpoint) {
        await this.autoCheckpoint(row, 'before_step', stepId, `步骤 ${step.seq} 执行前`, this.maxCompletedSeq(taskId));
      }
      if (rt.paused || rt.cancelled) return 'paused';
      const t = now();
      const runningStep = this.store.updatePlanStep(stepId, {
        status: 'running',
        attempts: step.attempts + 1,
        startedAt: t,
        finishedAt: null,
        error: null,
      });
      if (!runningStep) return 'failed';
      this.recordEvent(taskId, {
        type: 'step_started',
        phase: 'execute',
        actorKind: 'system',
        actorName: '编排器',
        title: `开始步骤 ${runningStep.seq}：${runningStep.title}（第 ${runningStep.attempts} 次尝试）`,
        detail: `负责 Agent：${agent.name}${
          opts.isolation ? `\n隔离工作树：${opts.isolation.dir}（分支 ${opts.isolation.branch}）` : ''
        }`,
        status: 'running',
        payload: opts.isolation
          ? { stepId, parallel: true, worktreeDir: opts.isolation.dir, branch: opts.isolation.branch }
          : { stepId },
      });

      let session: SessionRow;
      try {
        session = await this.runner.createWorkflowSession(row, {
          agentId: agent.id,
          title: `步骤 ${runningStep.seq} · ${runningStep.title}`,
          description: runningStep.description,
          planStepId: runningStep.id,
          modelConfigId: runningStep.modelConfigId,
          modelId: runningStep.modelId,
          ...(opts.isolation
            ? { cwd: opts.isolation.dir, branch: opts.isolation.branch, worktreeId: null, gitMode: 'direct' as const }
            : {}),
        });
      } catch (e) {
        this.store.updatePlanStep(stepId, { status: 'failed', error: errText(e), finishedAt: now() });
        return 'failed';
      }
      this.store.updatePlanStep(stepId, { sessionId: session.id });

      const run: TaskRun = {
        id: randomUUID(),
        taskId,
        stepId,
        stageId: row.taskStatus ?? stage.id,
        agentId: agent.id,
        kind: 'step',
        status: 'running',
        sessionId: session.id,
        error: null,
        summary: null,
        startedAt: now(),
        finishedAt: null,
      };
      this.store.insertTaskRun(run);
      this.trackRun(rt, `step:${stepId}`, { sessionId: session.id, runId: run.id, stepId });
      rt.phase = 'executing';
      this.notify(taskId);

      // 步骤完成自检的基线：开始执行前记录任务（或隔离）工作树的 git 指纹
      const fpBefore = await this.gitFingerprint(stepCwd);

      let result: WorkflowTurnResult;
      const trackKey = `step:${stepId}`;
      try {
        let stepPrompt = this.buildStepPrompt(row, board, screenStep(runningStep), stage, stepCwd);
        const steer = this.drainSteering(taskId);
        if (steer) {
          stepPrompt += `\n\n用户追加的补充要求（必须遵守，优先级高于原步骤说明）：\n${steer}`;
          this.recordEvent(taskId, {
            type: 'instruction_applied',
            phase: 'execute',
            actorKind: 'system',
            actorName: '编排器',
            title: `已把补充要求加入步骤 ${runningStep.seq} 的执行上下文`,
            detail: steer,
            status: 'done',
          });
        }
        const started = await this.runner.runWorkflowTurn(session.id, stepPrompt, {
          mode: 'step',
          taskId,
          stageId: row.taskStatus ?? stage.id,
          stepId,
        });
        this.trackRun(rt, trackKey, { sessionId: session.id, runId: started.runId, stepId });
        result = await started.result;
      } catch (e) {
        result = { status: 'error', error: errText(e) };
      } finally {
        this.untrackRun(rt, trackKey);
      }

      let finalStatus: 'completed' | 'failed' | 'stopped' =
        result.status === 'completed' ? 'completed' : result.status === 'stopped' ? 'stopped' : 'failed';
      let finalError: string | null =
        result.status === 'error' || result.status === 'failed' ? result.error ?? '步骤失败' : null;
      let output = result.status === 'completed' ? this.lastAssistantText(session.id) : '';
      let selfCheckFailed = false;
      if (result.status === 'completed') {
        const totalSteps = this.store.listPlanSteps(taskId).length;
        const verify = await this.verifyStepCompletion(rt, row, board, stage, runningStep, session, stepCwd, fpBefore, output, totalSteps, opts.isolation);
        if (verify.paused) {
          finalStatus = 'stopped';
          finalError = null;
          output = '';
          await this.budgetGate(rt, this.store.getSessionRow(taskId) ?? row, stepId).catch(() => false);
        } else if (!verify.ok) {
          selfCheckFailed = true;
          finalStatus = 'failed';
          finalError = verify.feedback || '步骤完成自检未通过';
          output = '';
        } else {
          output = verify.output;
        }
      }
      this.store.updateTaskRun(run.id, {
        status: finalStatus,
        error: finalStatus === 'failed' ? finalError ?? '步骤失败' : null,
        summary: finalStatus === 'completed' ? snippet(output || '（无文本输出）', 500) : null,
        finishedAt: now(),
      });
      this.notify(taskId);

      if (rt.cancelled) {
        const plan = this.store.getTaskPlan(taskId);
        if (plan?.status !== 'cancelled') {
          this.store.updatePlanStep(stepId, { status: 'pending', finishedAt: null });
        }
        return 'paused';
      }
      if (rt.paused) {
        this.store.updatePlanStep(stepId, { status: 'pending', finishedAt: null, error: null });
        return 'paused';
      }
      if (selfCheckFailed) {
        this.store.updatePlanStep(stepId, { status: 'failed', error: finalError, finishedAt: now() });
        this.recordEvent(taskId, {
          type: 'step_finished',
          phase: 'execute',
          actorKind: 'system',
          actorName: '编排器',
          title: `步骤 ${runningStep.seq} 自检未通过、按未完成处理：${runningStep.title}`,
          detail: snippet(finalError || '自检未通过', 1200),
          status: 'failed',
          runId: run.id,
        });
        return 'failed';
      }
      if ((result.status === 'error' || result.status === 'failed') && result.error?.startsWith(BUDGET_EXCEEDED_PREFIX)) {
        await this.budgetGate(rt, this.store.getSessionRow(taskId) ?? row, stepId);
        return 'paused';
      }
      if (finalStatus === 'completed') {
        const text = output || '（步骤完成，无文本输出）';
        this.store.updatePlanStep(stepId, {
          status: 'completed',
          output: snippet(text, 12000),
          error: null,
          finishedAt: now(),
        });
        this.store.insertTaskArtifact({
          id: randomUUID(),
          taskId,
          stepId,
          stageId: row.taskStatus ?? null,
          type: 'step',
          title: `步骤 ${runningStep.seq} · ${runningStep.title}`,
          content: snippet(text, 20000),
          createdAt: now(),
        });
        this.recordEvent(taskId, {
          type: 'step_finished',
          phase: 'execute',
          actorKind: 'agent',
          actorName: agent.name,
          title: `步骤 ${runningStep.seq} 完成：${runningStep.title}`,
          detail: snippet(text, 1200),
          status: 'done',
          runId: run.id,
        });
        if (!opts.skipAfterCheckpoint) {
          await this.autoCheckpoint(
            row,
            'after_step',
            stepId,
            `步骤 ${runningStep.seq} 完成`,
            Math.max(runningStep.seq, this.maxCompletedSeq(taskId))
          );
        }
        return 'completed';
      }
      if (finalStatus === 'stopped') {
        this.store.updatePlanStep(stepId, { status: 'failed', error: '步骤运行被停止', finishedAt: now() });
        this.recordEvent(taskId, {
          type: 'step_finished',
          phase: 'execute',
          actorKind: 'agent',
          actorName: agent.name,
          title: `步骤 ${runningStep.seq} 被停止：${runningStep.title}`,
          detail: '运行被停止，已完成的修改保留在工作区',
          status: 'stopped',
          runId: run.id,
        });
        return 'failed';
      }
      const errMsg = finalError || '步骤运行失败';
      const fresh = this.store.getPlanStep(stepId);
      const attempts = fresh?.attempts ?? runningStep.attempts;
      if (attempts >= board.maxAttempts) {
        this.store.updatePlanStep(stepId, { status: 'failed', error: errMsg, finishedAt: now() });
        this.recordEvent(taskId, {
          type: 'step_finished',
          phase: 'execute',
          actorKind: 'agent',
          actorName: agent.name,
          title: `步骤 ${runningStep.seq} 失败：${runningStep.title}`,
          detail: errMsg,
          status: 'failed',
          runId: run.id,
        });
        return 'failed';
      }
      this.store.updatePlanStep(stepId, { status: 'pending', error: errMsg, finishedAt: null });
      // 自动重试下一次尝试
    }
  }

  // ------------------------------------------------------------------ 验收阶段

  private async reviewFlow(
    rt: Runtime,
    row: SessionRow,
    board: Board,
    stage: BoardStage
  ): Promise<ReviewDecision | null> {
    const taskId = row.id;
    const reviewer = this.resolveReviewerForTask(board, taskId, stage);
    if (!reviewer) {
      this.ensurePlan(taskId, 'review');
      this.pauseTask(rt, 'runtime_error', `阶段「${stage.name}」没有可用的验收 Agent（阶段指定、内联评审专家与总控均不可用）`);
      return null;
    }
    if (this.store.countTaskRuns(taskId) >= board.maxRuns) {
      this.ensurePlan(taskId, 'review');
      this.pauseTask(rt, 'budget', `已达到看板的最大运行次数（${board.maxRuns}），验收暂停`);
      return null;
    }
    this.ensurePlan(taskId, 'review');
    const plan = this.store.getTaskPlan(taskId);
    if (plan) {
      this.store.upsertTaskPlan({ ...plan, status: 'review', pauseKind: null, pauseReason: null, error: null, updatedAt: now() });
    }
    rt.phase = 'review';
    rt.pendingReview = null;

    let session: SessionRow;
    try {
      session = await this.runner.createWorkflowSession(row, {
        agentId: reviewer.id,
        title: `${stage.name} · ${row.title}`,
        description: `验收阶段：${stage.name}`,
      });
    } catch (e) {
      this.pauseTask(rt, 'runtime_error', `创建验收会话失败：${errText(e)}`);
      return null;
    }
    const run: TaskRun = {
      id: randomUUID(),
      taskId,
      stepId: null,
      stageId: row.taskStatus ?? stage.id,
      agentId: reviewer.id,
      kind: 'review',
      status: 'running',
      sessionId: session.id,
      error: null,
      summary: null,
      startedAt: now(),
      finishedAt: null,
    };
    this.store.insertTaskRun(run);
    this.trackRun(rt, 'review', { sessionId: session.id, runId: run.id });
    this.notify(taskId);

    let result: WorkflowTurnResult;
    try {
      const started = await this.runner.runWorkflowTurn(session.id, this.buildReviewPrompt(row, board, stage, reviewer), {
        mode: 'review',
        taskId,
        stageId: row.taskStatus ?? stage.id,
        stepId: null,
      });
      result = await started.result;
    } catch (e) {
      result = { status: 'error', error: errText(e) };
    } finally {
      this.untrackRun(rt, 'review');
    }
    const decision = rt.pendingReview as ReviewDecision | null;
    this.store.updateTaskRun(run.id, {
      status: result.status === 'completed' ? 'completed' : result.status === 'stopped' ? 'stopped' : 'failed',
      error: (result.status === 'error' || result.status === 'failed') ? result.error ?? '验收失败' : null,
      summary: decision ? snippet(decision.summary, 500) : null,
      finishedAt: now(),
    });
    this.notify(taskId);
    if (rt.cancelled || rt.paused) return null;
    if ((result.status === 'error' || result.status === 'failed') && result.error?.startsWith(BUDGET_EXCEEDED_PREFIX)) {
      await this.budgetGate(rt, this.store.getSessionRow(taskId) ?? row);
      return null;
    }
    if (result.status !== 'completed') {
      this.pauseTask(rt, 'review_error', `验收运行失败：${result.error || (result.status === 'stopped' ? '运行被停止' : '未知错误')}`);
      return null;
    }
    if (!decision) {
      this.pauseTask(rt, 'review_error', `阶段「${stage.name}」的验收 Agent 未提交验收结论，可点击重试`);
      return null;
    }
    const t = now();
    const grades = decision.grades ?? [];
    const failedGrades = grades.filter((g) => !g.passed);
    // 未过条款连同证据进入验证产物文本、事件详情与自动返工反馈。
    const failedBlock = formatFailedCriteria(grades);
    const failedText = failedBlock ? `\n\n${failedBlock}` : '';
    const issuesText = decision.issues.length ? `\n\n**问题清单**：\n${decision.issues.map((x, i) => `${i + 1}. ${x}`).join('\n')}` : '';
    const bodyText = `${decision.summary}${failedText}${issuesText}`;
    const reviewArtifactId = randomUUID();
    const gradesBlock = serializeReviewGradesBlock(grades);
    this.store.insertTaskArtifact({
      id: reviewArtifactId,
      taskId,
      stepId: null,
      stageId: row.taskStatus ?? null,
      type: 'review',
      title: `${stage.name} · 验收${decision.passed ? '通过' : '未通过'}`,
      // 逐条结果块追加在末尾，正文按剩余长度截断，保证结构化结果不被截掉。
      content: `${bodyText.slice(0, Math.max(0, 30000 - gradesBlock.length))}${gradesBlock}`,
      createdAt: t,
    });
    this.recordEvent(taskId, {
      type: 'review_submitted',
      phase: 'verify',
      actorKind: 'agent',
      actorName: reviewer.name,
      title: `${stage.name} · 验收${decision.passed ? '通过' : '未通过'}`,
      detail: bodyText,
      status: decision.passed ? 'done' : 'failed',
      runId: run.id,
      artifactId: reviewArtifactId,
      payload: {
        passed: decision.passed,
        totalCriteria: grades.length,
        passedCriteria: grades.length - failedGrades.length,
        failedCriteriaIds: failedGrades.map((g) => g.criteriaId),
        grades: grades.map((g) => ({
          criteriaId: g.criteriaId,
          stepSeq: g.stepSeq,
          stepTitle: g.stepTitle,
          criterion: g.text,
          passed: g.passed,
          evidence: g.evidence,
        })),
      },
    });
    if (!decision.passed) {
      const feedback = `${decision.summary}${failedText}${decision.issues.length ? `\n\n问题清单：\n${decision.issues.map((x, i) => `${i + 1}. ${x}`).join('\n')}` : ''}`;
      const cont = await this.autoRework(rt, row, board, stage, {
        source: 'review',
        feedback,
        reviewSummary: decision.summary,
      });
      return { passed: false, summary: decision.summary, issues: decision.issues, grades, continueFlow: cont };
    }
    return { passed: true, summary: decision.summary, issues: decision.issues, grades };
  }

  private reportReview(ctx: WorkflowHookContext, args: any): { success: boolean; result?: string; error?: string } {
    const rt = this.runtimes.get(ctx.taskId);
    if (!rt || rt.phase !== 'review') return { success: false, error: '当前运行不在验收阶段，不能提交验收结论' };
    if (rt.pendingReview) return { success: false, error: '本轮已经提交过验收结论，请等待本轮结束' };
    if (!args || typeof args !== 'object') return { success: false, error: '参数格式不正确' };
    if (typeof args.passed !== 'boolean') return { success: false, error: 'passed 必须是 true 或 false' };
    const summary = cleanText(args.summary, 4000);
    if (!summary) return { success: false, error: 'summary 不能为空' };
    // 结构化验收：逐条对照编号化的验收标准；缺失/重复/多余/非布尔/无证据一律拒绝，总体 passed 由逐条结果重算。
    const criteria = buildReviewCriteria(this.store.listPlanSteps(ctx.taskId));
    const verdict = validateReviewGrades(criteria, args.grades, args.passed);
    if (!verdict.ok) return { success: false, error: verdict.error };
    const rawIssues = Array.isArray(args.issues) ? args.issues : [];
    const issues = rawIssues
      .filter((x: unknown) => typeof x === 'string')
      .map((x: string) => x.trim())
      .filter(Boolean)
      .slice(0, 20)
      .map((x: string) => readableMultiline(x.slice(0, 500)));
    rt.pendingReview = { passed: verdict.passed, summary, issues, grades: verdict.grades };
    this.notify(ctx.taskId);
    const failedIds = verdict.grades.filter((g) => !g.passed).map((g) => g.criteriaId);
    const verdictText = verdict.passed
      ? `通过，${verdict.grades.length}/${verdict.grades.length} 条验收标准均满足`
      : `未通过，未达标条款：${failedIds.join('、') || '见 summary'}`;
    return {
      success: true,
      result: `验收结论已记录（${verdictText}）。请立即结束本轮，不要调用其他工具；编排器将据此流转。`,
    };
  }

  // ------------------------------------------------------------------ 产物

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

  // ------------------------------------------------------------------ 辅助

  /** 并行上限：看板配置优先，默认 3，钳制到 1..4。 */
  private resolveParallelLimit(board: Board | null | undefined): number {
    const clamp = (value: unknown): number | null => {
      if (value === null || value === undefined || value === '') return null;
      const n = Number(value);
      return Number.isFinite(n) && n >= 1 ? Math.max(1, Math.min(4, Math.floor(n))) : null;
    };
    // 约定优于配置：看板显式配置 > 全局设置 plan_parallel_limit > 默认 3（钳制在 1..4）
    const fromBoard = clamp(board?.parallelLimit);
    if (fromBoard !== null) return fromBoard;
    let fromSetting: string | null = null;
    try {
      fromSetting = this.store.getSetting('plan_parallel_limit');
    } catch {
      fromSetting = null;
    }
    return clamp(fromSetting) ?? 3;
  }

  private trackRun(rt: Runtime, key: string, info: ActiveRun): void {
    rt.active.set(key, info);
    this.syncCurrentRun(rt);
  }

  private untrackRun(rt: Runtime, key: string): void {
    if (rt.active.delete(key)) this.syncCurrentRun(rt);
  }

  /** 单槽兼容字段（currentSessionId/currentRunId/currentStepId）始终指向最近登记的在途运行。 */
  private syncCurrentRun(rt: Runtime): void {
    let last: ActiveRun | undefined;
    for (const a of rt.active.values()) last = a;
    rt.currentSessionId = last?.sessionId;
    rt.currentRunId = last?.runId;
    rt.currentStepId = last?.stepId;
  }

  /** 暂停/取消/手动改阶段时停止所有在途步骤会话（含并行步骤）。 */
  private stopAllRuns(rt: Runtime): void {
    const ids = new Set<string>();
    for (const a of rt.active.values()) ids.add(a.sessionId);
    if (rt.currentSessionId) ids.add(rt.currentSessionId);
    for (const id of ids) {
      try {
        this.runner.stopSession(id);
      } catch {
        /* ignore */
      }
    }
  }

  private git(cwd: string, args: string[], allowFailure = true, timeoutMs = 30000) {
    return execGit(cwd, args, { allowFailure, timeoutMs });
  }

  /**
   * 工作树指纹：HEAD + `status --porcelain -uall` + 未暂存/已暂存 diff + 未跟踪文件内容（或大小/mtime）。
   * 用于步骤完成自检：声称完成但指纹完全未变 → 判定没有产生任何真实改动。非 Git 目录返回 null（跳过自检）。
   */
  private async gitFingerprint(cwd: string | null | undefined): Promise<string | null> {
    if (!cwd || !fs.existsSync(cwd)) return null;
    try {
      const inside = await this.git(cwd, ['rev-parse', '--is-inside-work-tree'], true, 10000);
      if (inside.code !== 0 || inside.stdout.trim() !== 'true') return null;
      const head = await this.git(cwd, ['rev-parse', '--verify', 'HEAD'], true, 10000);
      const status = await this.git(cwd, ['status', '--porcelain=v1', '-uall'], true, 20000);
      const diff = await this.git(cwd, ['diff', '--binary'], true, 30000);
      const cached = await this.git(cwd, ['diff', '--cached', '--binary'], true, 30000);
      const h = createHash('sha1');
      h.update(head.code === 0 ? head.stdout.trim() : 'no-head');
      h.update('\0');
      h.update(status.stdout);
      h.update('\0');
      h.update(diff.stdout);
      h.update('\0');
      h.update(cached.stdout);
      // status 只显示未跟踪文件路径；新文件内容变化不会改变 status，需要把内容纳入指纹
      const untracked = status.stdout
        .split(/\r?\n/)
        .filter((l) => l.startsWith('?? '))
        .map((l) => l.slice(3).trim())
        .filter(Boolean);
      const root = path.resolve(cwd);
      for (const rel of untracked.slice(0, 40)) {
        try {
          const abs = path.resolve(root, rel);
          if (abs !== root && !abs.startsWith(root + path.sep)) continue;
          const st = fs.statSync(abs);
          if (st.isFile() && st.size <= 2 * 1024 * 1024) {
            h.update('\0' + rel + '\0');
            h.update(fs.readFileSync(abs));
          } else {
            h.update('\0' + rel + '\0' + st.size + ':' + st.mtimeMs);
          }
        } catch {
          /* ignore */
        }
      }
      return h.digest('hex');
    } catch {
      return null;
    }
  }

  /**
   * 准备并行波次：要求任务工作树是 Git 仓库且有 HEAD；先把任务工作树里未提交改动自动提交快照，
   * 再为每个步骤从同一 HEAD 创建独立 git worktree + 分支。任何条件不满足返回 null（调用方回退串行）。
   */
  private async prepareParallelWave(rt: Runtime, row: SessionRow, board: Board, wave: PlanStep[]): Promise<ParallelWave | null> {
    const cwd = row.cwd;
    const fallback = (reason: string): null => {
      this.recordEvent(row.id, {
        type: 'info',
        phase: 'execute',
        actorKind: 'system',
        actorName: '编排器',
        title: '并行步骤回退为串行执行',
        detail: reason,
        status: 'info',
        payload: { parallelFallback: true, reason, stepIds: wave.map((s) => s.id) },
      });
      return null;
    };
    if (row.isolation === false) return fallback('任务的隔离工作树已关闭，无法为并行步骤创建独立工作树');
    try {
      if (!cwd || !fs.existsSync(cwd)) return fallback(`任务工作目录不存在：${cwd || '（空）'}`);
      const inside = await this.git(cwd, ['rev-parse', '--is-inside-work-tree'], true, 10000);
      if (inside.code !== 0 || inside.stdout.trim() !== 'true') return fallback('任务工作目录不是 Git 仓库，无法隔离并行步骤');
      const headCheck = await this.git(cwd, ['rev-parse', '--verify', 'HEAD'], true, 10000);
      if (headCheck.code !== 0) return fallback('任务工作目录没有可用的 Git 提交，无法隔离并行步骤');
      // 先自动提交任务工作树中未提交的改动，保证各步骤从同一快照分叉、合并时任务工作树干净。
      // 与自动交付/其它任务的 git 写操作共用仓库锁串行，避免提交/合并/worktree 元数据互相踩踏。
      const snapError = await withRepoLock(cwd, async (): Promise<string | null> => {
        const dirty = await this.git(cwd, ['status', '--porcelain=v1', '-uall'], true, 20000);
        if (dirty.code === 0 && dirty.stdout.trim()) {
          const add = await this.git(cwd, ['add', '-A'], true, 60000);
          if (add.code !== 0) return `快照任务工作树失败：${snippet(add.stderr || add.stdout || '', 300)}`;
          const commit = await this.git(
            cwd,
            ['-c', 'user.name=StarUp', '-c', 'user.email=starup@local', 'commit', '-m', 'StarUp: 并行步骤执行前快照未提交改动'],
            true,
            60000
          );
          if (commit.code !== 0) return `自动提交任务工作树改动失败：${snippet(commit.stderr || commit.stdout || '', 300)}`;
        }
        return null;
      });
      if (snapError) return fallback(snapError);
      const base = await this.git(cwd, ['rev-parse', '--verify', 'HEAD'], true, 10000);
      if (base.code !== 0) return fallback('无法读取任务工作树 HEAD');
      const baseCommit = base.stdout.trim();
      const common = await this.git(cwd, ['rev-parse', '--git-common-dir'], true, 10000);
      const commonDir = path.resolve(cwd, common.code === 0 ? common.stdout.trim() || '.git' : '.git');
      const taskShort = row.id.slice(0, 8);
      const worktreeRoot = path.join(commonDir, 'starup-step-worktrees', taskShort);
      const branches = new Map<string, StepWorkspace>();
      for (const step of wave) {
        const branch = `starup-step-${taskShort}-${step.seq}-${randomUUID().slice(0, 8)}`;
        const dir = path.join(worktreeRoot, `step-${step.seq}-${randomUUID().slice(0, 6)}`);
        fs.mkdirSync(worktreeRoot, { recursive: true });
        try {
          await createStepWorkspace(cwd, { dir, branch, baseCommit });
        } catch (e) {
          for (const ws of branches.values()) await cleanupStepWorkspace(cwd, ws);
          try {
            unlinkWorktreeDeps(dir);
            if (!isLinkedWorktreeDeps(dir) && fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
          } catch {
            /* ignore */
          }
          await pruneWorktrees(cwd);
          return fallback(`创建隔离工作树失败：${snippet(errText(e), 300)}`);
        }
        branches.set(step.id, { dir, branch });
      }
      this.recordEvent(row.id, {
        type: 'info',
        phase: 'execute',
        actorKind: 'system',
        actorName: '编排器',
        title: `并行执行步骤 ${wave.map((s) => s.seq).join('、')}`,
        detail: `每个步骤使用独立 git worktree 与分支（基于 ${baseCommit.slice(0, 8)}），完成后由编排器串行合并回任务工作树`,
        status: 'running',
        payload: { parallel: true, stepIds: wave.map((s) => s.id), baseCommit, worktreeRoot },
      });
      return { baseCommit, branches, worktreeRoot };
    } catch (e) {
      return fallback(`准备并行工作树异常：${errText(e)}`);
    }
  }

  /**
   * 执行一轮并行波次：各步骤并发执行（各自独立 worktree），全部结束后按 seq 顺序把已完成步骤提交并逐个 merge 回任务工作树；
   * 合并冲突的步骤标为 failed 并把冲突写入 error；finally 清理所有临时 worktree/分支。
   * 暂停/取消时丢弃尚未合并的隔离改动（不污染任务工作树）。
   */
  private async runParallelWave(
    rt: Runtime,
    row: SessionRow,
    board: Board,
    stage: BoardStage,
    wave: PlanStep[],
    isolation: ParallelWave
  ): Promise<'completed' | 'failed' | 'paused'> {
    const taskId = row.id;
    const cwd = row.cwd;
    let anyFailed = false;
    try {
      const results = await Promise.all(
        wave.map(async (step) => {
          const outcome = await this.runOneStep(rt, row, board, stage, step.id, {
            isolation: isolation.branches.get(step.id),
            skipBeforeCheckpoint: true,
            skipAfterCheckpoint: true,
          });
          return { stepId: step.id, outcome };
        })
      );
      if (rt.cancelled || rt.paused) return 'paused';
      for (const r of results) {
        if (r.outcome !== 'completed') {
          if (r.outcome === 'failed') anyFailed = true;
          continue;
        }
        const ws = isolation.branches.get(r.stepId);
        const curStep = this.store.getPlanStep(r.stepId);
        if (!ws || !curStep) {
          anyFailed = true;
          continue;
        }
        // 单个步骤的提交+合并+冲突回滚在同一仓库锁内完成，避免与其它任务的自动交付/合并交错。
        const merged = await withRepoLock(cwd, async (): Promise<boolean> => {
          const failMerge = async (message: string) => {
            await this.git(cwd, ['merge', '--abort'], true);
            this.store.updatePlanStep(r.stepId, { status: 'failed', error: message, finishedAt: now() });
            this.recordEvent(taskId, {
              type: 'step_verification',
              phase: 'execute',
              actorKind: 'system',
              actorName: '编排器',
              title: `步骤 ${curStep.seq} 合并失败：${curStep.title}`,
              detail: message,
              status: 'failed',
              payload: { stepId: r.stepId, seq: curStep.seq, reason: 'merge_conflict', parallel: true },
            });
            anyFailed = true;
          };
          // 提交步骤工作树内的全部改动
          const status = await this.git(ws.dir, ['status', '--porcelain=v1', '-uall'], true, 20000);
          if (status.code === 0 && status.stdout.trim()) {
            const add = await this.git(ws.dir, ['add', '-A'], true, 60000);
            if (add.code !== 0) {
              await failMerge(`提交步骤改动失败（git add）：${snippet(add.stderr || add.stdout || '', 500)}`);
              return false;
            }
            const commit = await this.git(
              ws.dir,
              ['-c', 'user.name=StarUp', '-c', 'user.email=starup@local', 'commit', '-m', `StarUp: 步骤 ${curStep.seq}「${curStep.title}」`],
              true,
              60000
            );
            if (commit.code !== 0) {
              await failMerge(`提交步骤改动失败（git commit）：${snippet(commit.stderr || commit.stdout || '', 500)}`);
              return false;
            }
          }
          const stepHead = await this.git(ws.dir, ['rev-parse', '--verify', 'HEAD'], true, 10000);
          const changed = stepHead.code === 0 && stepHead.stdout.trim() !== isolation.baseCommit;
          if (changed) {
            const merge = await this.git(
              cwd,
              [
                '-c',
                'user.name=StarUp',
                '-c',
                'user.email=starup@local',
                'merge',
                '--no-ff',
                '--no-edit',
                '-m',
                `StarUp: 合并步骤 ${curStep.seq}「${curStep.title}」`,
                ws.branch,
              ],
              true,
              120000
            );
            if (merge.code !== 0) {
              await failMerge(
                `与其他并行步骤的改动发生冲突，无法合并到任务工作树：${snippet((merge.stderr || merge.stdout || '').trim(), 800) || 'git merge failed'}`
              );
              return false;
            }
          }
          await this.autoCheckpoint(row, 'after_step', r.stepId, `步骤 ${curStep.seq} 完成`, Math.max(curStep.seq, this.maxCompletedSeq(taskId)));
          return true;
        });
        if (!merged) continue;
      }
      const fresh = wave.map((s) => this.store.getPlanStep(s.id)).filter((s): s is PlanStep => !!s);
      if (anyFailed || fresh.some((s) => s.status === 'failed')) return 'failed';
      return 'completed';
    } finally {
      for (const ws of isolation.branches.values()) await cleanupStepWorkspace(cwd, ws);
      await pruneWorktrees(cwd);
    }
  }

  /**
   * 步骤完成自检（确定性守卫，不依赖 runner 的工具挂起机制）：
   * - 仅对 ≥3 步的复杂计划里的「实现类步骤」生效（验证/评审/调研/审计等步骤允许无文件改动）；
   * - 判定：git 指纹相对开始前零改动，或最终总结明确写着仍有未完成内容 → 不通过；
   * - 不通过时先在同一会话追加一次纠正提示；仍不通过则返回 ok=false 与明确反馈，由调用方标失败并进入自动返工。
   */
  private async verifyStepCompletion(
    rt: Runtime,
    row: SessionRow,
    board: Board,
    stage: BoardStage,
    step: PlanStep,
    session: SessionRow,
    stepCwd: string,
    fpBefore: string | null,
    output: string,
    totalSteps: number,
    isolation?: StepWorkspace
  ): Promise<{ ok: boolean; paused?: boolean; output: string; feedback?: string }> {
    const taskId = row.id;
    // 零改动守卫只对复杂计划（≥3 步）里必须真实落地的实现类步骤生效；
    // 「总结明确承认未完成」的措辞检查对所有步骤生效（简单任务与只读步骤也不得把未完成说成完成）。
    const readOnlyStep =
      isVerificationStepText(step.title, step.description, step.instruction) ||
      isIntegrationStepText(step.title, step.description);
    const guardChanges = totalSteps >= 3 && fpBefore !== null && !readOnlyStep;
    if (!guardChanges && !claimsIncomplete(output)) return { ok: true, output };
    const evaluate = async (text: string): Promise<string> => {
      if (claimsIncomplete(text)) return '完成总结中明确写着仍有未完成内容（如只完成调研/部分改动）';
      if (!guardChanges) return '';
      const after = await this.gitFingerprint(stepCwd);
      if (after === null) return '';
      if (after === fpBefore) return '声称已完成，但工作目录没有任何文件改动（git 工作树指纹未变化）';
      return '';
    };
    const firstReason = await evaluate(output);
    if (!firstReason) return { ok: true, output };
    this.recordEvent(taskId, {
      type: 'step_verification',
      phase: 'execute',
      actorKind: 'system',
      actorName: '编排器',
      title: `步骤 ${step.seq} 自检未通过：${firstReason}`,
      detail: snippet(output || '（无文本输出）', 800),
      status: 'failed',
      payload: {
        stepId: step.id,
        seq: step.seq,
        reason: firstReason,
        attempt: step.attempts,
        action: 'correction_turn',
        parallel: !!isolation,
      },
    });
    const correctionPrompt = [
      `【系统自检未通过】你在上一轮声称步骤已完成，但编排器的确定性自检发现：${firstReason}。`,
      `本步骤是步骤 ${step.seq}「${step.title}」，属于必须真实落地的执行步骤（当前计划共 ${totalSteps} 步）。`,
      '请立即在当前会话继续完成，不要重复已经在工作目录里的内容：',
      '1. 如果还没有写代码/改文件，必须实际使用 write / edit 等工具把本步骤的实现落到工作目录，并运行必要检查；',
      '2. 只读调研、只输出文字说明或只完成部分内容都不算完成；没有真实文件改动就不算完成，不要声称完成；',
      '3. 改完后重新运行相关检查，并在最终回复中只如实总结你本轮实际做了哪些改动。',
      `原步骤说明：${snippet(step.instruction, 1500)}`,
    ].join('\n');
    let corrResult: WorkflowTurnResult;
    const fixKey = `step-fix:${step.id}`;
    try {
      const started = await this.runner.runWorkflowTurn(session.id, correctionPrompt, {
        mode: 'step',
        taskId,
        stageId: row.taskStatus ?? stage.id,
        stepId: step.id,
      });
      this.trackRun(rt, fixKey, { sessionId: session.id, runId: started.runId, stepId: step.id });
      corrResult = await started.result;
    } catch (e) {
      corrResult = { status: 'error', error: errText(e) };
    } finally {
      this.untrackRun(rt, fixKey);
    }
    if (rt.paused || rt.cancelled) return { ok: false, paused: true, output: '', feedback: '步骤自检期间运行被暂停/取消' };
    if ((corrResult.status === 'error' || corrResult.status === 'failed') && corrResult.error?.startsWith(BUDGET_EXCEEDED_PREFIX)) {
      return { ok: false, paused: true, output: '', feedback: corrResult.error };
    }
    if (corrResult.status !== 'completed') {
      return {
        ok: false,
        output: '',
        feedback: `自检未通过（${firstReason}）；同一会话追加纠正未能完成：${corrResult.error || corrResult.status}`,
      };
    }
    const output2 = this.lastAssistantText(session.id);
    const reason2 = await evaluate(output2);
    if (!reason2) {
      this.recordEvent(taskId, {
        type: 'step_verification',
        phase: 'execute',
        actorKind: 'system',
        actorName: '编排器',
        title: `步骤 ${step.seq} 自检通过（已检测到真实改动）`,
        detail: '同一会话追加纠正后检测到工作树改动，继续推进',
        status: 'done',
        payload: { stepId: step.id, seq: step.seq, changed: true, attempt: step.attempts, parallel: !!isolation },
      });
      return { ok: true, output: output2 };
    }
    this.recordEvent(taskId, {
      type: 'step_verification',
      phase: 'execute',
      actorKind: 'system',
      actorName: '编排器',
      title: `步骤 ${step.seq} 自检仍未通过：${reason2}`,
      detail: '同一会话追加纠正后仍无有效产出，标记失败并进入自动返工',
      status: 'failed',
      payload: { stepId: step.id, seq: step.seq, reason: reason2, changed: false, final: true, attempt: step.attempts, parallel: !!isolation },
    });
    return {
      ok: false,
      output: '',
      feedback: `自检未通过：${reason2}。步骤 ${step.seq}「${step.title}」声称完成，但同一会话追加纠正后仍没有产生有效改动；必须真正落地本步骤的实现（用 write/edit 等工具修改文件并运行验证）后再标记完成。`,
    };
  }

  private requireTask(taskId: string): SessionRow {
    const row = this.store.getSessionRow(taskId);
    if (!row || row.kind !== 'task') throw new NotFoundError('任务不存在');
    return row;
  }

  private boardOf(row: SessionRow): Board | null {
    return row.boardId ? this.store.getBoardRow(row.boardId) : null;
  }

  /**
   * 约定优先：看板未显式指定总控时使用系统总控助手；指定了但不可用则返回 null（由调用方暂停并提示）。
   */
  private resolveBoardCoordinator(_board: Board | null | undefined): Agent | null {
    // 总控助手是系统内置只读成员：无论看板里历史 coordinatorAgentId 指向谁，都固定使用总控。
    return coordinatorAgentView(this.store);
  }

  /**
   * 验收者约定：阶段显式指定且可用 > 规划时内联的评审专家 > 看板/系统总控自审。
   */
  private resolveReviewerForTask(board: Board, taskId: string, stage: BoardStage): Agent | null {
    if (stage.agentId) {
      const explicit = this.store.getAgentRow(stage.agentId);
      // 只有本任务内联 reviewer（动态专家）可作为阶段显式验收者；历史旧 agentId 回退总控/内联 reviewer。
      if (explicit && explicit.enabled && isTaskDynamicAgent(explicit, taskId)) {
        return explicit;
      }
    }
    const dynReviewer = getTaskReviewerDynamicAgent(this.store, taskId);
    if (dynReviewer && dynReviewer.enabled) return dynReviewer;
    return this.resolveBoardCoordinator(board);
  }

  /** 记录自动回执事件（verified / failed / inconclusive 都留痕）。 */
  private recordReceiptEvent(taskId: string, receipt: DeliveryReceipt): void {
    try {
      const failed = receipt.checks.filter((c) => c.status === 'failed' || c.status === 'error');
      const parts: string[] = [receipt.summary];
      if (receipt.reason) parts.push(receipt.reason);
      for (const c of failed.slice(0, 3)) {
        const tail = snippet((c.output || '').trim(), 800);
        parts.push(`$ ${c.command}${c.timedOut ? '（超时）' : `（退出码 ${c.exitCode ?? 'null'}）`}${tail ? `\n${tail}` : ''}`);
      }
      this.recordEvent(taskId, {
        type: 'test_result',
        phase: 'verify',
        actorKind: 'system',
        actorName: '交付回执',
        title:
          receipt.status === 'verified'
            ? '机器验证通过（交付回执）'
            : receipt.status === 'failed'
              ? '机器验证未通过（交付回执）'
              : '交付回执：无法判定',
        detail: snippet(parts.filter(Boolean).join('\n'), 4000),
        status: receipt.status === 'verified' ? 'done' : receipt.status === 'failed' ? 'failed' : 'info',
        payload: {
          receiptId: receipt.id,
          receiptStatus: receipt.status,
          commit: receipt.commit,
          dirty: receipt.dirty,
          clean: receipt.clean,
          mode: receipt.mode,
          checks: receipt.checks.map((c) => ({
            label: c.label,
            command: c.command,
            exitCode: c.exitCode,
            status: c.status,
            timedOut: c.timedOut,
          })),
        },
      });
    } catch {
      /* 事件写入失败不影响验收推进 */
    }
  }

  /**
   * 失败自动打回（验收未通过 / 回执失败 / 步骤执行或自检失败统一入口）。
   * - 自动把失败问题持久化为 plan.feedback，归档当前计划并回到开发阶段重新规划/执行/验证，不暂停等用户；
   * - 只按持久化的 autoReworkCount 计数（上限 3，不与历史回执数挂钩，重启后仍有效）；
   * - 第 3 次之后再次失败不再返工，转入降级门禁（编译/类型检查/构建通过 + 无异常即可验收）；
   * - 返回 true 表示已重排阶段（或已推进到下一阶段），调用方应继续 drive 循环。
   */
  private async autoRework(
    rt: Runtime,
    row: SessionRow,
    board: Board,
    stage: BoardStage,
    opts: { source: 'review' | 'receipt' | 'step'; feedback?: string; receipt?: DeliveryReceipt; reviewSummary?: string }
  ): Promise<boolean> {
    const taskId = row.id;
    const source = opts.source;
    const receipt = opts.receipt;
    const plan = this.store.getTaskPlan(taskId);
    const failedChecks = receipt ? receipt.checks.filter((c) => c.status === 'failed') : [];
    const failedText = failedChecks
      .map((c) => `${c.label || c.command}${c.timedOut ? '（超时）' : c.exitCode !== null ? `（退出码 ${c.exitCode}）` : ''}`)
      .join('、');
    let primaryFeedback = '';
    if (source === 'receipt' && receipt) {
      const noteLines: string[] = [`自动回执 ${receipt.id} 机器验证未通过：${failedText || receipt.summary}`];
      for (const c of failedChecks.slice(0, 5)) {
        noteLines.push(`- 命令：${c.command}${c.timedOut ? '（超时）' : c.exitCode !== null ? `（退出码 ${c.exitCode}）` : ''}`);
        const tail = snippet((c.output || '').trim(), 600);
        if (tail) noteLines.push(tail);
      }
      if (receipt.reason) noteLines.push(`说明：${snippet(receipt.reason, 800)}`);
      noteLines.push('请优先修复上述失败检查，再重新交付。');
      primaryFeedback = noteLines.join('\n');
    } else {
      primaryFeedback = opts.feedback || '未通过的验收/步骤检查未给出具体原因';
    }
    const note = snippet(primaryFeedback, 4000);
    const autoCount = plan?.autoReworkCount ?? 0;
    // 已达到自动返工上限（3 次）：不再重新规划，转入降级门禁
    if (autoCount >= MAX_AUTO_REWORK) {
      return this.degradedGate(rt, row, board, stage, note, { source, receipt });
    }
    const target = board.stages.find((s) => s.kind === 'execution') ?? board.stages.find((s) => s.kind === 'planning');
    const brief =
      source === 'receipt'
        ? `机器验证未通过：${failedText || receipt?.summary || snippet(note, 800)}`
        : source === 'review'
          ? `验收未通过：${snippet(opts.reviewSummary || note, 800)}`
          : `步骤执行失败：${snippet(note, 800)}`;
    if (!plan || !target) {
      this.pauseTask(
        rt,
        source === 'step' ? 'step_failed' : 'review_failed',
        `${brief}。${!target ? '看板缺少可执行阶段' : '当前任务没有可返工的计划'}，无法自动返工。`
      );
      return false;
    }
    const runsUsed = this.store.countTaskRuns(taskId);
    const remaining = board.maxRuns - runsUsed;
    if (remaining < 2) {
      this.pauseTask(
        rt,
        source === 'step' ? 'step_failed' : 'review_failed',
        `${brief}，且剩余运行次数（${Math.max(0, remaining)}）不足以自动返工。请提高看板最大运行次数或修复后重试。`
      );
      return false;
    }
    const nextCount = autoCount + 1;
    const t = now();
    const label = source === 'receipt' ? '机器验证未通过' : source === 'review' ? '验收未通过' : '步骤执行失败';
    const revisionComment =
      source === 'receipt'
        ? `机器验证未通过（自动返工）：${snippet(failedText || receipt?.summary || '', 300)}`
        : `${source === 'review' ? '验收未通过' : '步骤执行失败'}（自动返工）：${snippet(opts.reviewSummary || note, 300)}`;
    const actorName = source === 'receipt' ? '交付回执' : source === 'review' ? '验收评审' : '编排器';
    try {
      this.archivePlanForReplan(taskId, plan, revisionComment, t);
      this.store.updateTask(taskId, { status: target.id });
      this.upsertReplanningPlaceholder(taskId, plan, t, {
        runCount: runsUsed,
        bumpReworkCount: true,
        autoReworkCount: nextCount,
        feedback: note,
      });
      this.recordEvent(taskId, {
        type: 'rework_requested',
        phase: source === 'step' ? 'execute' : 'verify',
        actorKind: 'system',
        actorName,
        title: `${label}，自动返工（第 ${nextCount} 次）`,
        detail: snippet(note, 3000),
        status: 'failed',
        payload: {
          auto: true,
          source,
          autoReworkCount: nextCount,
          maxAutoRework: MAX_AUTO_REWORK,
          targetStageId: target.id,
          fromStageId: stage.id,
          ...(receipt ? { receiptId: receipt.id, receiptStatus: 'failed' } : {}),
        },
      });
      this.addSteering(
        taskId,
        `${source === 'receipt' ? '机器验证未通过（交付回执）' : source === 'review' ? '验收未通过' : '步骤执行失败'}，请优先修复后重新交付：\n${note}`
      );
      rt.continueOnly = false;
      this.notify(taskId);
      return true;
    } catch (e) {
      this.pauseTask(
        rt,
        source === 'step' ? 'step_failed' : 'review_failed',
        `${brief}。自动返工重排失败：${errText(e)}`
      );
      return false;
    }
  }

  /**
   * 降级门禁：自动返工已达上限（3 次）后，不再跑测试/评审，只要求编译/类型检查/构建通过 + 系统运行无异常。
   * 使用 receipt.ts 的命令探测，在任务 cwd 通过受控执行运行（compile 类命令优先；探测不到编译类命令时退回全部已探测命令，
   * 两者都没有则暂停等人工处理，绝不把未验证的东西交付）。
   * 通过：plan.degraded=true，记录 degraded_passed，推进到 done 阶段（仍需用户人工验收）；失败：pauseTask('review_failed')。
   */
  private async degradedGate(
    rt: Runtime,
    row: SessionRow,
    board: Board,
    stage: BoardStage,
    feedback: string,
    meta: { source: 'review' | 'receipt' | 'step'; receipt?: DeliveryReceipt }
  ): Promise<boolean> {
    const taskId = row.id;
    const plan = this.store.getTaskPlan(taskId);
    if (!plan) {
      this.pauseTask(rt, 'review_failed', `自动返工已达上限（${MAX_AUTO_REWORK} 次），降级验收无法执行：当前任务没有可用计划。`);
      return false;
    }
    const failureText = snippet(feedback, 600);
    const allSpecs = detectReceiptCommands(row.cwd);
    const compileSpecs = allSpecs.filter((s) => /typecheck|type-check|build/i.test(s.label));
    const usedSpecs = compileSpecs.length > 0 ? compileSpecs : allSpecs;
    const mode = compileSpecs.length > 0 ? 'compile' : 'full';
    if (usedSpecs.length === 0) {
      const detail = `自动返工已达上限（${MAX_AUTO_REWORK} 次），降级验收失败：在任务目录未探测到可运行的编译/类型检查/构建命令（package.json scripts 中无 typecheck/type-check/build/test），无法确认交付物可用。\n上次反馈：${failureText}`;
      this.recordEvent(taskId, {
        type: 'degraded_failed',
        phase: 'verify',
        actorKind: 'system',
        actorName: '编排器',
        title: '自动返工已达上限，降级验收无法执行（未探测到编译命令）',
        detail: snippet(detail, 3000),
        status: 'failed',
        payload: { degraded: true, autoReworkCount: plan.autoReworkCount ?? 0, commands: [], source: meta.source },
      });
      this.pauseTask(rt, 'review_failed', detail);
      return false;
    }
    const checks: Array<{
      label: string;
      command: string;
      ok: boolean;
      exitCode: number | null;
      timedOut: boolean;
      output: string;
    }> = [];
    for (const spec of usedSpecs) {
      let res: Awaited<ReturnType<typeof runControlledExec>>;
      try {
        res = await runControlledExec({ command: spec.command, cwd: row.cwd, timeoutMs: 180000, maxOutput: 8000 });
      } catch (e) {
        res = {
          success: false,
          error: errText(e),
          metadata: {
            backend: 'local',
            backendSetting: 'local',
            exitCode: null,
            signal: null,
            durationMs: 0,
            timedOut: false,
            aborted: false,
            truncated: false,
          },
        };
      }
      const exitCode = res.metadata?.exitCode ?? null;
      checks.push({
        label: spec.label,
        command: spec.command,
        ok: res.success === true && exitCode === 0,
        exitCode,
        timedOut: res.metadata?.timedOut === true,
        output: snippet((res.result || res.error || '').trim(), 1200),
      });
      if (rt.cancelled) return false;
    }
    const allOk = checks.every((c) => c.ok);
    if (allOk) {
      const cur = this.store.getTaskPlan(taskId);
      if (cur) this.store.upsertTaskPlan({ ...cur, degraded: true, updatedAt: now() });
      const lines = checks
        .map((c) => `- ${c.label}：${c.ok ? '通过' : '失败'}${c.exitCode !== null ? `（退出码 ${c.exitCode}）` : ''}`)
        .join('\n');
      this.recordEvent(taskId, {
        type: 'degraded_passed',
        phase: 'verify',
        actorKind: 'system',
        actorName: '编排器',
        title: `自动返工已达上限（${MAX_AUTO_REWORK} 次），降级验收通过：编译/构建检查全部通过`,
        detail: snippet(
          `降级门禁模式：${mode === 'compile' ? '仅要求编译/类型检查/构建通过（跳过测试与评审）' : '未探测到编译类命令，退回执行全部已探测检查'}。\n${lines}\n上次未通过原因：${failureText}`,
          3000
        ),
        status: 'done',
        payload: {
          degraded: true,
          mode,
          autoReworkCount: cur?.autoReworkCount ?? MAX_AUTO_REWORK,
          source: meta.source,
          checks: checks.map((c) => ({ label: c.label, command: c.command, ok: c.ok, exitCode: c.exitCode, timedOut: c.timedOut })),
        },
      });
      const doneStage = board.stages.find((s) => s.kind === 'done');
      if (doneStage) {
        this.moveStage(rt, row, board, doneStage, false);
        return !rt.paused;
      }
      this.finishPlan(taskId, 'completed');
      return false;
    }
    const failed = checks.filter((c) => !c.ok);
    const failedLines = failed
      .map((c) => `- ${c.label}（${c.timedOut ? '超时' : `退出码 ${c.exitCode ?? 'null'}`}）：\n${c.output}`)
      .join('\n');
    const detail = `自动返工已达上限（${MAX_AUTO_REWORK} 次），降级验收仍未通过（${failed.map((c) => c.label).join('、')}）。\n${snippet(failedLines, 1600)}\n上次反馈：${failureText}`;
    this.recordEvent(taskId, {
      type: 'degraded_failed',
      phase: 'verify',
      actorKind: 'system',
      actorName: '编排器',
      title: `自动返工已达上限（${MAX_AUTO_REWORK} 次），降级验收未通过`,
      detail: snippet(detail, 3000),
      status: 'failed',
      payload: {
        degraded: true,
        mode,
        source: meta.source,
        autoReworkCount: plan.autoReworkCount ?? MAX_AUTO_REWORK,
        checks: checks.map((c) => ({ label: c.label, command: c.command, ok: c.ok, exitCode: c.exitCode, timedOut: c.timedOut })),
      },
    });
    this.pauseTask(rt, 'review_failed', detail);
    return false;
  }

  /** 归档当前计划为 feedback 修订并清空，供重新规划使用。 */
  private archivePlanForReplan(taskId: string, plan: TaskPlan, comment: string, t: number): void {
    const revMax = this.maxRevisionVersion(taskId);
    const pv = Math.max(1, Number(plan.version) || 1);
    // 同版本提交/编辑修订已存在时沿用当前计划版本；旧数据版本落后于历史修订时取历史最大值 + 1，保证单调递增。
    const version = pv >= revMax ? pv : revMax + 1;
    this.store.insertPlanRevision({
      id: randomUUID(),
      taskId,
      version,
      kind: 'feedback',
      summary: plan.summary,
      steps: snapshotPlanStepsForRevision(this.store.listPlanSteps(taskId)),
      comment,
      createdAt: t,
    });
    this.store.clearTaskPlan(taskId);
  }

  /** 该任务所有计划修订（plan_revisions）中的最大版本号；无历史返回 0。 */
  private maxRevisionVersion(taskId: string): number {
    try {
      return this.store.listPlanRevisions(taskId).reduce((max, r) => Math.max(max, Number(r.version) || 0), 0);
    } catch {
      return 0;
    }
  }

  /**
   * 分配新计划版本号，保证同一任务内版本单调递增且不与历史修订冲突：
   * - previous 仍是未提交的占位计划（summary 为空）且版本高于历史 → 沿用其版本；
   * - 否则取 max(历史修订最大版本, previous.version) + 1。
   */
  private allocatePlanVersion(taskId: string, previous: TaskPlan | null): number {
    const revMax = this.maxRevisionVersion(taskId);
    const prevVersion = previous ? Math.max(0, Number(previous.version) || 0) : 0;
    if (previous && !String(previous.summary ?? '').trim() && prevVersion > revMax) return prevVersion;
    return Math.max(revMax, prevVersion) + 1;
  }

  /** 写入重新规划用的空白计划占位；真实计划由主控下一轮 submit_plan 覆盖。 */
  private upsertReplanningPlaceholder(
    taskId: string,
    plan: TaskPlan,
    t: number,
    opts: { runCount?: number; bumpReworkCount?: boolean; autoReworkCount?: number; feedback?: string | null; degraded?: boolean } = {}
  ): TaskPlan {
    const placeholder: TaskPlan = {
      taskId,
      summary: '',
      status: 'planning',
      pauseReason: null,
      pauseKind: null,
      error: null,
      runCount: opts.runCount ?? this.store.countTaskRuns(taskId),
      createdAt: plan.createdAt,
      updatedAt: t,
      version: this.allocatePlanVersion(taskId, plan),
      approvedAt: null,
      acceptedAt: null,
      reworkCount: (plan.reworkCount ?? 0) + (opts.bumpReworkCount ? 1 : 0),
      autoReworkCount: opts.autoReworkCount ?? plan.autoReworkCount ?? 0,
      feedback: opts.feedback !== undefined ? opts.feedback : plan.feedback ?? null,
      degraded: opts.degraded !== undefined ? opts.degraded : plan.degraded ?? false,
      schedulingVersion: plan.schedulingVersion ?? 0,
    };
    this.store.upsertTaskPlan(placeholder);
    return placeholder;
  }

  private notify(taskId: string): void {
    try {
      this.runner.notify('tasks', taskId);
      this.runner.notify('sessions', taskId);
    } catch {
      /* ignore */
    }
  }

  private nextStage(board: Board, stage: BoardStage): BoardStage | null {
    const i = board.stages.findIndex((s) => s.id === stage.id);
    return i >= 0 && i < board.stages.length - 1 ? board.stages[i + 1] : null;
  }

  private nextPlanningStage(board: Board, stage: BoardStage): BoardStage | null {
    const i = board.stages.findIndex((s) => s.id === stage.id);
    for (let j = i + 1; j < board.stages.length; j++) {
      if (board.stages[j].kind === 'planning') return board.stages[j];
    }
    return null;
  }

  private phaseForStage(kind: string): PlanStatus {
    if (kind === 'planning') return 'planning';
    if (kind === 'execution') return 'executing';
    if (kind === 'review' || kind === 'testing') return 'review';
    if (kind === 'done') return 'completed';
    if (kind === 'cancelled') return 'cancelled';
    return 'planning';
  }

  private ensurePlan(taskId: string, status: PlanStatus): TaskPlan {
    const existing = this.store.getTaskPlan(taskId);
    if (existing) return existing;
    const t = now();
    const plan: TaskPlan = {
      taskId,
      summary: '（任务没有预先生成计划，由当前阶段直接验收）',
      status,
      pauseReason: null,
      pauseKind: null,
      error: null,
      runCount: this.store.countTaskRuns(taskId),
      createdAt: t,
      updatedAt: t,
      version: 1,
      approvedAt: status === 'completed' || status === 'review' ? t : null,
      acceptedAt: null,
      reworkCount: 0,
    };
    this.store.upsertTaskPlan(plan);
    return plan;
  }

  private moveStage(rt: Runtime, row: SessionRow, board: Board, target: BoardStage, skipGate: boolean): void {
    const t = now();
    this.store.updateTask(row.id, { status: target.id });
    const phaseStatus = this.phaseForStage(target.kind);
    const existing = this.store.getTaskPlan(row.id);
    const gate = !skipGate && target.kind !== 'done' && target.kind !== 'cancelled' && target.autoAdvance === false;
    const plan: TaskPlan = existing
      ? { ...existing, status: gate ? 'paused' : phaseStatus, pauseKind: gate ? 'gate' : null, pauseReason: gate ? `已进入「${target.name}」，等待你确认后继续` : null, error: null, updatedAt: t }
      : {
          taskId: row.id,
          summary: '',
          status: gate ? 'paused' : phaseStatus,
          pauseKind: gate ? 'gate' : null,
          pauseReason: gate ? `已进入「${target.name}」，等待你确认后继续` : null,
          error: null,
          runCount: this.store.countTaskRuns(row.id),
          createdAt: t,
          updatedAt: t,
          version: 1,
          approvedAt: null,
          acceptedAt: null,
          reworkCount: 0,
        };
    this.store.upsertTaskPlan(plan);
    this.recordEvent(row.id, {
      type: 'stage_changed',
      phase: phaseForStageKind(target.kind),
      actorKind: 'system',
      actorName: '编排器',
      title: `阶段流转：${target.name}`,
      detail: gate ? `已进入「${target.name}」，等待你确认后继续` : '',
      status: gate ? 'waiting' : 'info',
      payload: { stageId: target.id, stageKind: target.kind },
    });
    this.notify(row.id);
    if (gate) rt.paused = true;
  }

  private finishPlan(taskId: string, status: 'completed' | 'cancelled'): void {
    const plan = this.store.getTaskPlan(taskId);
    if (plan) {
      this.store.upsertTaskPlan({
        ...plan,
        status,
        pauseKind: null,
        pauseReason: null,
        error: null,
        updatedAt: now(),
      });
      if (status === 'completed' && plan.status !== 'completed') {
        this.recordEvent(taskId, {
          type: 'delivered',
          phase: 'accept',
          actorKind: 'system',
          actorName: '编排器',
          title: '交付物已就绪，等待你验收',
          detail: plan.summary ?? '',
          status: 'waiting',
        });
      }
    }
    this.notify(taskId);
  }

  private updatePlanPaused(taskId: string, kind: PauseKind, reason: string, error: string | null = null): void {
    const plan = this.store.getTaskPlan(taskId);
    if (!plan) return;
    this.store.upsertTaskPlan({
      ...plan,
      status: 'paused',
      pauseKind: kind,
      pauseReason: reason,
      error: error ?? (kind === 'manual' || kind === 'gate' ? null : plan.error ?? null),
      updatedAt: now(),
    });
  }

  /**
   * 任务级预算护栏：接近上限时预警一次，超过上限时自动保存检查点并暂停。
   * 返回 true 表示已暂停（调用方应立即停止推进）。
   */
  private async budgetGate(rt: Runtime, row: SessionRow, explicitStepId?: string): Promise<boolean> {
    const status = budgetStatus(this.store, row);
    if (!status.configured) return false;
    const signature = status.warnings.join(' | ');
    if (signature) {
      if (this.budgetWarned.get(row.id) !== signature) {
        this.budgetWarned.set(row.id, signature);
        this.recordEvent(row.id, {
          type: 'info',
          phase: 'system',
          actorKind: 'system',
          actorName: '编排器',
          title: '预算预警',
          detail: `任务 ${row.title}：${status.warnings.join('；')}`,
          status: 'waiting',
          payload: { budget: status },
        });
      }
    } else if (this.budgetWarned.has(row.id)) {
      this.budgetWarned.delete(row.id);
    }
    if (!status.exceeded) return false;

    const reason = `任务预算已触发：${status.reasons.join('；')}`;
    const stepId = explicitStepId ?? rt.currentStepId;
    if (stepId && this.store.getPlanStep(stepId)?.status === 'running') {
      this.store.updatePlanStep(stepId, { status: 'failed', error: reason, finishedAt: now() });
    }
    const checkpointSaved = await this.autoCheckpoint(
      row,
      'budget',
      stepId ?? '',
      `预算用尽自动保存（${status.reasons[0]}）`,
      this.maxCompletedSeq(row.id)
    );
    this.pauseTask(
      rt,
      'budget',
      `${reason}。${
        checkpointSaved
          ? '已自动保存检查点；请提高预算后再继续，或取消任务。'
          : '当前工作区无法自动保存检查点（非 Git 仓库或没有工作目录）；请提高预算后再继续，或取消任务。'
      }`
    );
    return true;
  }

  private pauseTask(rt: Runtime, kind: PauseKind, reason: string, error: string | null = null): void {
    rt.paused = true;
    // 并行步骤：停止所有在途运行，避免暂停后仍有步骤继续写工作树
    this.stopAllRuns(rt);
    this.updatePlanPaused(rt.taskId, kind, reason, error);
    this.recordEvent(rt.taskId, {
      type: kind === 'manual' || kind === 'gate' || kind === 'plan_review' ? 'paused' : 'failure',
      phase: 'system',
      actorKind: 'system',
      actorName: '编排器',
      title: kind === 'budget' ? '已暂停：达到预算上限' : kind === 'runtime_error' ? '已暂停：运行出错' : kind === 'manual' ? '已暂停' : '已暂停：需要你处理',
      detail: reason,
      status: kind === 'manual' || kind === 'gate' || kind === 'plan_review' ? 'waiting' : 'failed',
      payload: { pauseKind: kind },
    });
    this.notify(rt.taskId);
  }

  private normalizeSteps(taskId: string, resetFailed: boolean): void {
    for (const s of this.store.listPlanSteps(taskId)) {
      if (s.status === 'running') {
        this.store.updatePlanStep(s.id, { status: 'pending', startedAt: null, finishedAt: null });
      } else if (resetFailed && (s.status === 'failed' || s.status === 'blocked' || s.status === 'cancelled')) {
        this.store.updatePlanStep(s.id, { status: 'pending', attempts: 0, error: null, startedAt: null, finishedAt: null });
      }
    }
  }

  private prepareRetry(taskId: string, plan: TaskPlan, _board: Board): void {
    this.normalizeSteps(taskId, true);
    let next: TaskPlan = { ...plan, pauseKind: null, pauseReason: null, error: null, updatedAt: now() };
    if (plan.pauseKind === 'plan_failed' || (plan.pauseKind === 'runtime_error' && this.store.listPlanSteps(taskId).length === 0)) {
      this.store.clearTaskPlan(taskId);
      return;
    }
    if (this.store.listPlanSteps(taskId).length === 0) {
      // 没有步骤时重新规划
      this.store.clearTaskPlan(taskId);
      return;
    }
    next = { ...next, status: 'planning' };
    this.store.upsertTaskPlan(next);
  }

  private handleManualStageChanged(taskId: string, _from: string | null, _to: string, row: SessionRow): void {
    const board = this.boardOf(row);
    const stage = board?.stages.find((s) => s.id === row.taskStatus) ?? null;
    const targetKind = stage?.kind;
    const rt = this.runtimes.get(taskId);
    if (rt) {
      rt.paused = true;
      rt.cancelled = targetKind === 'done' || targetKind === 'cancelled';
      this.stopAllRuns(rt);
    }
    const t = now();
    const plan = this.store.getTaskPlan(taskId);
    if (plan) {
      if (targetKind === 'done') {
        this.store.upsertTaskPlan({ ...plan, status: 'completed', pauseKind: null, pauseReason: null, error: null, updatedAt: t });
      } else if (targetKind === 'cancelled') {
        this.store.upsertTaskPlan({ ...plan, status: 'cancelled', pauseKind: null, pauseReason: null, error: null, updatedAt: t });
      } else {
        const msg = `已手动调整到「${stage?.name ?? row.taskStatus}」，点击继续以按当前阶段执行`;
        this.store.upsertTaskPlan({
          ...plan,
          status: 'paused',
          pauseKind: targetKind === 'discussion' ? 'manual' : 'gate',
          pauseReason: msg,
          error: null,
          updatedAt: t,
        });
      }
    }
    this.notify(taskId);
  }

  /**
   * 服务启动时收尾上一进程遗留的运行态，并按可靠性策略自动续跑：
   * - 停机时处于 429 等待的任务保留原路径，重启后自动续跑（不受时间窗/熔断限制）；
   * - 无 open 429 wait 的活跃任务（计划为 planning/executing/review 或有 running run）在续跑时间窗内自动续跑，
   *   窗外仍按 runtime_error 暂停等手动处理；
   * - 熔断窗内已自动恢复达到阈值且期间无新用户消息时熔断为 paused 并说明原因，避免「重启-崩溃」死循环；
   * - 运行中 run/步骤统一收尾；已完成步骤保持 completed，由 start() 沿用「重跑当前步骤」语义继续。
   */
  recoverInterrupted(opts: RecoverInterruptedOptions = {}): void {
    const t = opts.now ?? now();
    const resumeWindowMs = Math.max(0, opts.resumeWindowMs ?? DEFAULT_RESUME_WINDOW_MS);
    const circuitWindowMs = Math.max(0, opts.circuitWindowMs ?? DEFAULT_CIRCUIT_WINDOW_MS);
    const circuitThreshold = Math.max(1, Math.trunc(opts.circuitThreshold ?? DEFAULT_CIRCUIT_THRESHOLD));
    const pendingResumes: Array<{ taskId: string; rateLimit: boolean }> = [];
    let boards: Board[] = [];
    try {
      boards = this.store.listBoardRows();
    } catch {
      return;
    }
    for (const b of boards) {
      let tasks: SessionRow[] = [];
      try {
        tasks = this.store.listTaskSessionRows(b.id);
      } catch {
        continue;
      }
      for (const task of tasks) {
        const plan = this.store.getTaskPlan(task.id);
        const runs = this.store.listTaskRuns(task.id);
        const steps = this.store.listPlanSteps(task.id);
        // 停机那一刻正因 429 等待的任务：重启后自动续跑，而不是判为失败等用户手动点重试。
        const hadRateLimitWait = this.store.getOpenRateLimitWaitsForTask(task.id).length > 0;
        const danglingRun = runs.some((r) => r.status === 'running');
        const activePlan = !!plan && (plan.status === 'planning' || plan.status === 'executing' || plan.status === 'review');
        if (!activePlan && !danglingRun) continue;
        // 活动时间必须在收尾前计算：收尾 running 步骤会写入 updatedAt=now，否则超窗任务会被误判成窗内。
        const lastActivityAt = this.lastTaskActivityAt(plan, runs, steps);
        for (const r of runs) {
          if (r.status === 'running') {
            // 停机期间的时长没有心跳可证，不能算进任务预算；按开始时间收尾，避免重启后误判时长超限。
            this.store.updateTaskRun(r.id, { status: 'failed', error: '服务重启中断', finishedAt: r.startedAt });
          }
        }
        for (const s of steps) {
          if (s.status === 'running') {
            this.store.updatePlanStep(s.id, { status: 'pending', startedAt: null, finishedAt: null });
          }
        }
        if (hadRateLimitWait) {
          if (plan && activePlan) {
            // 保留 active 状态，稍后由 start() 从断点继续（已完成的步骤不会重跑）。
            this.store.upsertTaskPlan({ ...plan, pauseKind: null, pauseReason: null, error: null, updatedAt: t });
            pendingResumes.push({ taskId: task.id, rateLimit: true });
          }
          for (const w of this.store.getOpenRateLimitWaitsForTask(task.id)) {
            this.store.endRateLimitWait(w.id, t, 'interrupted');
          }
          continue;
        }
        if (t - lastActivityAt > resumeWindowMs) {
          // 超出自动续跑时间窗：仍按运行时中断暂停，等用户手动点重试继续。
          if (plan && activePlan) {
            this.store.upsertTaskPlan({
              ...plan,
              status: 'paused',
              pauseKind: 'runtime_error',
              pauseReason: '服务重启中断了自动流程，可点击重试继续',
              error: '服务重启中断',
              updatedAt: t,
            });
          }
          continue;
        }
        const breaker = this.autoResumeBreakerState(task.id, t, circuitWindowMs, circuitThreshold);
        if (breaker.tripped) {
          const windowLabel =
            circuitWindowMs % 60000 === 0
              ? `${circuitWindowMs / 60000} 分钟`
              : `${Math.max(1, Math.round(circuitWindowMs / 1000))} 秒`;
          const reason = `${windowLabel}内已自动恢复 ${breaker.count} 次且无新用户消息，已熔断，请手动重试`;
          if (plan) {
            this.store.upsertTaskPlan({
              ...plan,
              status: 'paused',
              pauseKind: 'runtime_error',
              pauseReason: reason,
              error: reason,
              updatedAt: t,
            });
          }
          this.recordEvent(task.id, {
            type: 'failure',
            phase: 'system',
            actorKind: 'system',
            actorName: '编排器',
            title: '已暂停：自动恢复已熔断',
            detail: reason,
            status: 'failed',
            startedAt: t,
            payload: {
              pauseKind: 'runtime_error',
              autoResumeCircuitBroken: true,
              recentAutoResumes: breaker.count,
              circuitWindowMs,
              circuitThreshold,
            },
          });
          this.notify(task.id);
          continue;
        }
        if (plan && activePlan) {
          // 清掉暂停标记并保留 active 状态；start() 会按阶段恢复并只重跑未完成步骤。
          this.store.upsertTaskPlan({ ...plan, pauseKind: null, pauseReason: null, error: null, updatedAt: t });
        }
        this.recordEvent(task.id, {
          type: 'resumed',
          phase: 'system',
          actorKind: 'system',
          actorName: '编排器',
          title: '服务重启后自动续跑',
          detail: '检测到重启前仍在执行的活跃任务，自动从断点续跑（已完成步骤不重跑）',
          status: 'done',
          startedAt: t,
          payload: {
            auto: true,
            reason: 'restart',
            attempt: breaker.attempt,
            windowMs: resumeWindowMs,
            lastActivityAt,
          },
        });
        pendingResumes.push({ taskId: task.id, rateLimit: false });
      }
    }
    for (const item of pendingResumes) {
      const { taskId, rateLimit } = item;
      setImmediate(() => {
        try {
          this.start(taskId);
        } catch (e: any) {
          try {
            const p = this.store.getTaskPlan(taskId);
            if (p && p.status !== 'paused' && p.status !== 'completed' && p.status !== 'cancelled') {
              const msg = `${rateLimit ? '重启后自动恢复限流中的任务失败' : '重启后自动恢复任务失败'}：${e?.message || String(e)}`;
              this.store.upsertTaskPlan({ ...p, status: 'paused', pauseKind: 'runtime_error', pauseReason: msg, error: msg, updatedAt: now() });
            }
          } catch {
            /* ignore */
          }
          this.notify(taskId);
        }
      });
    }
  }

  /** 任务最近活动时间：取 plan.updatedAt 与最近 run/step 活动（开始/结束/更新时间）的最大值。 */
  private lastTaskActivityAt(plan: TaskPlan | null, runs: TaskRun[], steps: PlanStep[]): number {
    let at = plan?.updatedAt ?? 0;
    for (const r of runs) {
      at = Math.max(at, Number(r.startedAt) || 0, Number(r.finishedAt) || 0);
    }
    for (const s of steps) {
      at = Math.max(at, Number(s.startedAt) || 0, Number(s.finishedAt) || 0, Number(s.updatedAt) || 0);
    }
    return at;
  }

  /**
   * 自动恢复熔断状态：统计熔断窗内、且晚于最近一条用户消息的自动恢复事件（resumed + payload.auto）。
   * 达到阈值说明在没有新用户输入的情况下反复重启续跑，应熔断而非继续启动。
   */
  private autoResumeBreakerState(
    taskId: string,
    at: number,
    circuitWindowMs: number,
    circuitThreshold: number
  ): { tripped: boolean; count: number; attempt: number } {
    let events: TaskEvent[] = [];
    try {
      events = this.store.listTaskEvents(taskId);
    } catch {
      events = [];
    }
    const windowStart = at - circuitWindowMs;
    const recent = events.filter((e) => {
      const startedAt = Number(e.startedAt) || 0;
      return (
        e.type === 'resumed' &&
        e.payload?.auto === true &&
        e.payload?.reason === 'restart' &&
        startedAt >= windowStart &&
        startedAt <= at
      );
    });
    let latestUserAt = Number.NEGATIVE_INFINITY;
    try {
      for (const m of this.store.listMessages(taskId)) {
        if (m.role === 'user' && Number.isFinite(m.createdAt) && m.createdAt > latestUserAt) latestUserAt = m.createdAt;
      }
    } catch {
      /* 读取消息失败时按「无新用户消息」处理：优先熔断，避免重启-崩溃死循环 */
    }
    // 只统计最近一条用户消息之后的自动恢复；新用户消息会把崩溃循环计数清零。
    const sinceUser = recent.filter((e) => (Number(e.startedAt) || 0) > latestUserAt);
    const tripped = sinceUser.length >= circuitThreshold;
    return { tripped, count: sinceUser.length, attempt: sinceUser.length + 1 };
  }

  private lastAssistantText(sessionId: string): string {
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

  private buildPlanPrompt(row: SessionRow, board: Board, stage: BoardStage, coordinator: Agent): string {
    const coordinatorAgent = resolveRuntimeAgent(this.store, coordinator.id);
    const agents = [
      `- ${coordinatorAgent.id}｜${coordinatorAgent.name}（内置只读总控；步骤写 agentKey:"main" 或省略即由它执行）：${snippet(coordinatorAgent.description || '暂无描述', 240)}`,
    ];
    const existingDynamic = listDynamicAgentsForSource(this.store, row.id)
      .filter((a) => a.enabled)
      .map((a) => {
        const role = isTaskReviewerDynamicAgent(a, row.id) ? '已有 reviewer，可复用' : '已有专家';
        return `- ${a.id}｜${a.name}（${role}）：${snippet(a.description || a.systemPrompt, 200)}`;
      });
    const history = this.store
      .listMessages(row.id)
      .filter((m) => (m.role === 'user' || m.role === 'assistant') && m.content.trim())
      .slice(-8)
      .map((m) => `${m.role === 'user' ? '用户' : '任务 Agent'}：${snippet(m.content, 900)}`);
    const plan = this.store.getTaskPlan(row.id);
    const autoCount = plan?.autoReworkCount ?? 0;
    const feedback = plan?.feedback?.trim() ? snippet(plan.feedback.trim(), 3000) : '';
    const reworkNote = feedback
      ? [
          autoCount > 0
            ? `【自动返工 · 第 ${Math.min(autoCount, MAX_AUTO_REWORK)} 次 / 上限 ${MAX_AUTO_REWORK} 次】上一轮计划/交付未通过，以下失败反馈必须逐项解决：`
            : '【上一轮未通过反馈 — 必须逐项解决】',
          feedback,
          autoCount >= MAX_AUTO_REWORK
            ? `注意：自动返工已达上限（${MAX_AUTO_REWORK} 次）。本次交付若仍未通过验证，将不再重新规划，而是降级为「编译/类型检查/构建通过 + 运行无异常」门禁验收，请优先保证编译与关键修复。`
            : `请先在任务工作目录中检查当前代码现状，再针对上述问题重新规划；新计划的每一步都必须直接推进问题修复。`,
        ].join('\n')
      : '';
    return [
      `你是看板「${board.name}」的总控助手「${coordinator.name}」，现在负责为任务生成一份可执行计划。`,
      `任务标题：${row.title}`,
      `任务描述：${row.description || '（未填写，请结合对话与仓库现状，按保守、可验证的最小范围制定计划）'}`,
      `当前阶段：${stage.name}（${stage.description}）`,
      `任务工作目录：${row.cwd}`,
      history.length ? `任务对话记录（最近 ${history.length} 条）：\n${history.join('\n---\n')}` : '任务对话记录：（暂无）',
      reworkNote,
      `默认可用的常驻成员（只有内置总控，不能编辑/删除；其余执行者请在 subagents / reviewer 中内联定义）：\n${agents.join('\n') || '- （无）'}`,
      existingDynamic.length
        ? `本任务已有动态专家（优先复用，不要重复新建；步骤可直接用 agentId 引用下列 ID，或在 subagents 中只写 key/name 或省略 systemPrompt 按名称复用；已有 reviewer 也可省略 reviewer 复用）：\n${existingDynamic.join('\n')}`
        : '本任务已有动态专家：（暂无；如需分工请在 subagents / reviewer 中内联定义）',
      [
        '协作约定（约定大于配置）：你是总控，只做规划、统筹、集成与收尾；实现工作必须交给动态子 Agent。',
        '1. 简单任务（1–2 步）：允许你（步骤写 agentKey:"main" 或省略）自己完成全部步骤。',
        '2. 复杂任务（≥3 步，或涉及多个模块/文件域）：必须在 submit_plan 的 subagents 里内联定义至少 1 个（最多 ' +
          `${MAX_TASK_SUBAGENTS} 个）实现专家，并把实质实现步骤用 agentKey 分配给它们；不得所有步骤都由总控执行。总控最多承担规划/集成/汇总/收尾类步骤。若未定义专家或实现步骤仍分给总控，submit_plan 会拒绝并返回修改提示。`,
        '3. subagents 结构：{key, name, description, systemPrompt}。key 用小写英文短标识（如 "frontend"、"backend"、"tests"）；systemPrompt 要针对本任务写清职责、要改的文件范围、约束、验收标准与输出要求，不要写泛泛的“你是前端工程师”；步骤用 agentKey 引用它。任务内专家优先复用：本任务已有同名/同提示词专家时，可在 subagents 中只写 key/name（省略 systemPrompt）按名称复用，或步骤直接写 agentId 引用“本任务已有动态专家”中的 ID；只有定义不同才新建，不要重复定义相同专家（key 冲突且定义不同时会用确定性后缀新建，不覆盖旧专家）。',
        '4. 评审独立：复杂任务必须提供一个只读评审/验证专家（由它负责最终验收，且不能承担实现步骤）；本任务已有 reviewer 时可直接复用（reviewer 可省略，或只写 name/省略 systemPrompt 复用已有 reviewer），否则用 reviewer: {name, description, systemPrompt} 定义；开发步骤与验证步骤分开：可选的步骤级验证/评审步骤（标题/描述含"验证/评审/检查"）可交给 reviewer 或 main，只读检查、不改业务源码。',
        '5. 依赖与并行：用 dependsOn（"step-1" 或 1）声明依赖，允许并行、禁止环；互不依赖的步骤会被并行执行（各自独立 git worktree，不共享未提交改动），存在依赖的步骤按顺序执行。能并行的步骤不要互相依赖。',
        '6. 步骤只能交给总控（agentKey:"main" 或省略）或本次任务内联定义的动态专家 / reviewer；不要引用其他 agentId，历史旧 ID 会回退总控。',
        `7. 规划要求：先用只读工具了解仓库现状，不要凭空假设文件存在；生成 1~${board.maxSteps} 个可单独验收的步骤，写明目标、执行说明与验收标准；最后由 submit_plan 一次性提交，提交成功后本轮结束，不要继续输出。`,
        '8. 硬性要求：每个步骤必须真正落地并在最终回复中只如实总结实际完成情况；未完成/只做了只读调研的实现步骤不得声称完成，编排器会做确定性自检并把未完成的步骤打回返工。',
        '9. 精简与合法 JSON（submit_plan 参数过长会被输出长度上限截断成非法 JSON）：调用 submit_plan 时必须一次性输出严格合法的 JSON——字段名与字符串都用双引号、逗号完整、不要注释或尾逗号，字符串内的换行写成 \\n。为留足输出预算：summary ≤ 1500 字；steps ≤ 8；每一步 instruction ≤ 600 字、description ≤ 200 字；每个 subagent 与 reviewer 的 systemPrompt ≤ 600 字；acceptance 每步 ≤ 5 条、每条 ≤ 80 字。先想清楚再提交一次；若工具返回参数非法/被截断，立刻按提示精简计划后重发，不要原样重复提交或反复试探。',
      ].join('\n'),
      `约束：不要修改业务文件，不要提交或推送 Git；这是规划会话，不是执行会话。`,
    ].join('\n\n');
  }

  private buildStepPrompt(row: SessionRow, board: Board, step: PlanStep, stage: BoardStage, cwdOverride?: string): string {
    const all = this.store.listPlanSteps(row.id);
    const agent = resolveRuntimeAgent(this.store, step.agentId);
    const plan = this.store.getTaskPlan(row.id);
    const feedback = plan?.feedback?.trim() ? snippet(plan.feedback.trim(), 2500) : '';
    const previous = all
      .filter((s) => s.status === 'completed' && s.output)
      .map((s) => `- 步骤 ${s.seq}「${s.title}」：${snippet(s.output ?? '', 700)}`)
      .join('\n');
    const deps = all
      .filter((s) => step.dependsOn.includes(s.id))
      .map((s) => `步骤 ${s.seq}「${s.title}」（${s.status}）`)
      .join('、');
    const depsOutputs = all
      .filter((s) => step.dependsOn.includes(s.id) && s.output)
      .map((s) => `步骤 ${s.seq} 输出：${snippet(s.output ?? '', 1500)}`)
      .join('\n');
    return [
      `你是「${agent?.name ?? step.agentId}」，正在执行看板「${board.name}」任务的一个计划步骤。`,
      `任务标题：${row.title}`,
      `任务描述：${row.description || '（无）'}`,
      `当前流程阶段：${stage.name}`,
      `本步骤（第 ${step.seq} 步 · 共 ${all.length} 步）：${step.title}`,
      `步骤目标：${step.description || '（见执行说明）'}`,
      `执行说明：\n${step.instruction}`,
      step.acceptance.length ? `验收标准：\n${step.acceptance.map((x, i) => `${i + 1}. ${x}`).join('\n')}` : '验收标准：完成执行说明并做必要的验证。',
      deps ? `前置依赖：${deps}` : '前置依赖：无（可直接开始）',
      depsOutputs ? `前置步骤产出：\n${depsOutputs}` : '',
      previous ? `已完成步骤产出摘要：\n${previous.slice(0, 6000)}` : '',
      feedback ? `上一轮未通过的反馈（本次必须优先解决）：\n${feedback}` : '',
      `工作目录：${cwdOverride ?? row.cwd}`,
      `要求：只完成本步骤的范围，不要偏离任务去改无关文件；实现类步骤必须用 write / edit 等工具把改动真实落到工作目录并运行相关检查（只读调研、只写说明或只完成部分内容不算完成，请在最终回复明确说明未完成）；完成后用简洁中文总结实际改动、验证结果与遗留风险；不要执行 git commit / git push 或合并分支。`,
    ]
      .filter(Boolean)
      .join('\n\n');
  }

  private buildReviewPrompt(row: SessionRow, board: Board, stage: BoardStage, reviewer: Agent): string {
    const plan = this.store.getTaskPlan(row.id);
    const steps = this.store.listPlanSteps(row.id);
    const artifacts = this.store.listTaskArtifacts(row.id);
    const criteria = buildReviewCriteria(steps);
    const criteriaText = formatReviewCriteriaForPrompt(criteria);
    const stepSummary = steps
      .map((s) => {
        const a = resolveRuntimeAgent(this.store, s.agentId);
        return `- 步骤 ${s.seq}「${s.title}」｜执行：${a?.name ?? s.agentId}｜状态：${s.status}${s.output ? `｜产出摘要：${snippet(s.output, 500)}` : ''}`;
      })
      .join('\n');
    const artifactSummary = artifacts
      .slice(-12)
      .map((a) => `- [${a.type}] ${a.title}：${snippet(a.content, 500)}`)
      .join('\n');
    const mode = stage.kind === 'testing' ? '安全与交付复查' : '测试验收评审';
    return [
      `你是看板「${board.name}」的验收 Agent「${reviewer.name}」，负责在「${stage.name}」阶段进行${mode}。`,
      `任务标题：${row.title}`,
      `任务描述：${row.description || '（无）'}`,
      `计划摘要：${plan?.summary || '（无计划）'}`,
      `计划步骤与完成情况：\n${stepSummary || '（无步骤）'}`,
      criteriaText
        ? `各步骤验收标准（逐条评审必须原样使用这些稳定编号 criteriaId，如 step-1-c1）：\n${criteriaText}`
        : '各步骤验收标准：计划没有可逐条评分的验收标准（report_review 的 grades 可为空数组）。',
      artifactSummary ? `最近产物：\n${artifactSummary}` : '',
      `工作目录：${row.cwd}`,
      `验收要求：\n1. 实际检查当前工作目录中的改动、测试或运行证据（例如 git diff、构建、测试命令），不要只复述执行者的自述。\n2. 不修改业务源码或测试文件；只读取、运行验证命令、给出结论。\n3. 逐条对照上面的验收标准：每条标准都必须在 grades 中恰好出现一次（criteriaId 与上面编号完全一致，不得遗漏、重复或自造编号），passed 为 true/false，evidence 写明实际核对到的证据（文件、命令输出或测试结果，不能为空）。\n4. 总体 passed 必须与逐条结果一致：所有条款都通过才可为 true；只要有一条未满足或存在关键风险，该条款 passed=false、总体 passed=false，并在 issues 中列出可执行的修改点（未过条款与证据会自动进入返工反馈）。\n5. 必须调用 report_review 工具提交最终结论（passed、summary、issues、grades）；提交成功后本轮会立即结束，不要继续输出。`,
    ]
      .filter(Boolean)
      .join('\n\n');
  }
}

function screenStep(s: PlanStep): PlanStep {
  return s;
}

// ------------------------------------------------------------------ 步骤分工 / 完成自检启发式

/** 验证/评审/纯调研类步骤：允许没有文件改动。 */
const VERIFICATION_STEP_RE = /(验证|评审|复核|审查|调研|审计|检查|验收|测试报告|只读|盘点|评估|方案分析)/;
/** 总控可以承担的规划/集成/收尾类步骤。 */
const INTEGRATION_STEP_RE = /(规划|集成|汇总|收尾|总结|整合|合并|联调收尾|统筹)/;
/** 明确承认仍未完成的措辞（「没有完成的步骤」这类定语不算）。 */
const INCOMPLETE_CLAIM_RE =
  /(尚未完成|仍未完成|还未完成|还没完成|没有完成(?!的)|未能完成|只完成了?.{0,12}(调研|部分|只读|分析|类型改动)|仅完成了?.{0,12}(调研|部分|只读|分析|类型改动)|尚未实现|未实现(?!的))/;

function isVerificationStepText(...parts: Array<string | null | undefined>): boolean {
  return VERIFICATION_STEP_RE.test(parts.filter(Boolean).join('\n'));
}

function isIntegrationStepText(...parts: Array<string | null | undefined>): boolean {
  return INTEGRATION_STEP_RE.test(parts.filter(Boolean).join('\n'));
}

function claimsIncomplete(text: string): boolean {
  return INCOMPLETE_CLAIM_RE.test(text || '');
}
