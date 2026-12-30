import {
  Board,
  BoardStage,
  PauseKind,
  PlanStep,
  SessionRow,
  TASK_PHASE_LABELS,
  TaskPhase,
  TaskPlan,
  TaskProgress,
  TaskStageInfo,
  PhaseInfo,
  TaskDeliveryView,
  WorkerStatus,
  WorkflowSummary,
} from './types';
import type { Store } from './store';
import { toDeliveryView } from './delivery';
import { resolveGitHabitSync } from './gitHabit';
import { computeTaskProgress } from './taskProgress';

/** 这些暂停原因意味着"出错了/需要你决定"，收件箱与任务页都会给出失败卡片。 */
export const FAILURE_PAUSE_KINDS: PauseKind[] = [
  'plan_failed',
  'step_failed',
  'review_error',
  'runtime_error',
  'review_failed',
  'budget',
];

export function isFailurePause(kind: PauseKind | null | undefined): boolean {
  return !!kind && FAILURE_PAUSE_KINDS.includes(kind);
}

const FAILURE_TITLES: Record<string, string> = {
  plan_failed: '计划生成失败',
  step_failed: '步骤执行失败',
  review_failed: '验证未通过，需要返工',
  review_error: '验证执行出错',
  runtime_error: '工作流执行出错',
  budget: '已达到自动执行上限',
};

export interface PhaseInput {
  row: Pick<SessionRow, 'title' | 'taskStatus' | 'statusChangedAt' | 'createdAt' | 'updatedAt' | 'autoFlow'> & {
    /** 任务 git 模式（worktree 需要合并到基线才算交付闭环；缺省按 direct 处理）。 */
    gitMode?: SessionRow['gitMode'];
  };
  stage: BoardStage | null;
  plan: TaskPlan | null;
  steps: Array<Pick<PlanStep, 'status' | 'title' | 'seq'>>;
  pendingApprovals: number;
  /** 该任务待用户回答的结构化提问数（ask_user）。 */
  pendingQuestions?: number;
  /** 该任务最近一次 git 交付状态（无记录为 null/undefined）。 */
  delivery?: TaskDeliveryView | null;
  /** 工作区 git 约定是否明确要求推送（requiresPush）：为 true 时交付闭环还要求 pushedAt。 */
  requirePush?: boolean;
}

/**
 * 交付是否闭环（可进入 delivered）：
 * - direct 模式：status done / skipped 即完成（当前分支即基线，提交即交付）；
 * - worktree 模式：需要合并结果（mergeCommit / mergedAt）才算合并完成；
 *   仅 commit 完成但未合并仍处于「已验收，待交付」；skipped（非 git 工作区等不适用）按可完成处理。
 */
function isDeliveryClosed(
  delivery: TaskDeliveryView,
  gitMode: SessionRow['gitMode'] | undefined,
  requirePush: boolean
): boolean {
  let baseClosed = false;
  if (delivery.status === 'done') {
    baseClosed = gitMode === 'worktree' ? delivery.mergedAt != null || !!delivery.mergeCommit : true;
  } else if (delivery.status === 'skipped') {
    baseClosed = gitMode === 'worktree' ? delivery.mergedAt != null || !!delivery.mergeCommit : true;
  }
  if (!baseClosed) return false;
  // 约定明确要求推送时：未推送（如约定变更后尚未 push）不算交付闭环。
  if (requirePush) return delivery.pushedAt != null;
  return true;
}

/**
 * 任务阶段只有一条主链路：执行中 → 待你验收 → 已交付（已取消单独一支）。
 * 需求澄清在对话里完成，不再有独立的需求澄清/计划确认/验证中阶段；旧看板阶段（discussion/planning/review/testing）
 * 一律按执行中处理，旧计划的暂停与失败信号仍通过 attention 呈现。
 */
export function computePhase(input: PhaseInput): PhaseInfo {
  const { stage, plan, steps, pendingApprovals } = input;
  const pendingQuestions = input.pendingQuestions ?? 0;
  const stageKind = stage?.kind ?? null;
  const activeStep = steps.find((s) => s.status === 'running') ?? null;
  const total = steps.length;
  const completed = steps.filter((s) => s.status === 'completed' || s.status === 'skipped').length;

  const delivery = input.delivery ?? null;
  let phase: TaskPhase;
  if (stageKind === 'cancelled' || plan?.status === 'cancelled') {
    phase = 'cancelled';
  } else if (plan?.acceptedAt) {
    const requirePush = input.requirePush === true;
    phase = delivery && isDeliveryClosed(delivery, input.row.gitMode, requirePush) ? 'delivered' : 'delivering';
  } else if (plan?.status === 'completed' || stageKind === 'done') {
    phase = 'awaiting_acceptance';
  } else {
    phase = 'developing';
  }

  const phaseLabel = TASK_PHASE_LABELS[phase];
  let attention: PhaseInfo['attention'] = null;
  let waitingOnYou = false;
  let statusText = '';
  let hint = '';

  const pauseKind = plan?.pauseKind ?? null;
  const pauseDetail = plan?.pauseReason ?? plan?.error ?? '';

  if (phase === 'cancelled') {
    statusText = '任务已取消';
    hint = '任务不会再执行；历史记录与产出仍可查看。';
  } else if (phase === 'delivered') {
    statusText = '已验收交付';
    hint = '你已验收通过；如果结果不符合预期，直接在任务对话里发反馈，总控会在本任务中继续修改。';
  } else if (phase === 'delivering') {
    const status = delivery?.status ?? null;
    if (pendingApprovals > 0) {
      // 交付/冲突自动处理期间模型发起审批：优先让用户看到并处理，不被交付中状态吞掉。
      attention = {
        kind: 'approval',
        title: '有动作等你批准',
        detail: `${pendingApprovals} 个操作需要你决定是否允许`,
      };
      waitingOnYou = true;
      statusText = '等你批准操作';
      hint = '批准后 AI 会继续执行；拒绝会告知 AI 并让它换一种方式。';
    } else if (pendingQuestions > 0) {
      // 冲突自动解决回合里模型 ask_user 选择方案：任务必须进入「待你处理」，不能停在「正在解决合并冲突」。
      attention = {
        kind: 'question',
        title: '总控在等你回答',
        detail: `共 ${pendingQuestions} 个问题需要你回答；在任务对话中回答后会继续执行。`,
      };
      waitingOnYou = true;
      statusText = '总控在等你回答';
      hint = '在任务对话中回答后，总控会继续执行。';
    } else if (!delivery) {
      statusText = '已验收，待交付';
      hint = '任务已验收，尚未完成交付动作；可把任务改动合并到基线分支（或等待自动交付完成）。';
    } else if (status === 'resolving') {
      const n = Math.max(1, delivery.conflictAttempts ?? 1);
      statusText = `正在解决合并冲突（第 ${n} 次）`;
      hint = '总控正在自动解决合并冲突，解决后会自动重试合并到基线。';
    } else if (status === 'pending' || status === 'committing') {
      statusText = '交付中：正在提交';
      hint = '正在把任务改动提交到任务分支。';
    } else if (status === 'merging') {
      statusText = '交付中：正在合并到基线';
      hint = '正在把任务分支合并到基线分支。';
    } else if (status === 'pushing') {
      statusText = '交付中：正在推送';
      hint = '正在把提交推送到远端。';
    } else if (status === 'failed') {
      const conflictFiles = Array.isArray(delivery.conflictFiles) ? delivery.conflictFiles : [];
      const title = conflictFiles.length > 0 ? '合并冲突，交付失败' : '交付失败';
      attention = {
        kind: 'delivery',
        title,
        detail:
          delivery.error ||
          (conflictFiles.length ? `冲突文件：${conflictFiles.join('、')}` : '查看交付记录并重试交付动作。'),
      };
      waitingOnYou = true;
      statusText = title;
      hint = '在任务对话中处理并重新交付；解决后交付会自动继续。';
    } else if (input.requirePush === true && status === 'done' && delivery && delivery.pushedAt == null) {
      // 约定要求推送：本地合并/提交已完成，但还没推送到远端 → 仍是交付中（待推送）。
      statusText = '已验收，待推送';
      hint = '工作区约定要求交付后推送；请在交付面板执行推送（或等待自动推送）后完成交付。';
    } else {
      // done / skipped 但 worktree 模式尚未合并到基线
      statusText = '已验收，待交付';
      hint = '任务分支尚未合并到基线；可把任务改动合并到基线分支（或等待自动交付完成）。';
    }
  } else if (pendingApprovals > 0) {
    attention = {
      kind: 'approval',
      title: '有动作等你批准',
      detail: `${pendingApprovals} 个操作需要你决定是否允许`,
    };
    waitingOnYou = true;
    statusText = '等你批准操作';
    hint = '批准后 AI 会继续执行；拒绝会告知 AI 并让它换一种方式。';
  } else if (phase === 'awaiting_acceptance') {
    attention = {
      kind: 'acceptance',
      title: '开发完成，等你验收',
      detail: total > 0 ? `共 ${total} 步，已完成 ${completed} 步` : '总控已完成任务，请查看改动与验证结果。',
    };
    waitingOnYou = true;
    statusText = '开发完成，等你验收';
    hint = '查看改动与验证结果后，接受交付或打回重做。';
  } else if (pendingQuestions > 0) {
    attention = {
      kind: 'question',
      title: '总控在等你回答',
      detail: `共 ${pendingQuestions} 个问题需要你回答；在任务对话中回答后会继续执行。`,
    };
    waitingOnYou = true;
    statusText = '总控在等你回答';
    hint = '在任务对话中回答后，总控会继续执行。';
  } else if (pauseKind === 'awaiting_user') {
    attention = {
      kind: 'reply',
      title: '总控在等你回复',
      detail: pauseDetail || '总控已结束本轮输出并在等你回复；到任务对话中回复或点击继续执行。',
    };
    waitingOnYou = true;
    statusText = '总控在等你回复';
    hint = '查看任务对话中总控的消息并回复，或点击「继续执行」。';
  } else if (pauseKind === 'plan_review') {
    attention = {
      kind: 'plan',
      title: '计划已生成，等你确认',
      detail: `共 ${total} 步。你可以直接批准，也可以修改步骤、增删步骤或写评论让主控重新规划。`,
    };
    waitingOnYou = true;
    statusText = '计划已生成，等你确认';
    hint = '确认计划后 AI 才会开始改代码。';
  } else if (pauseKind && isFailurePause(pauseKind)) {
    attention = {
      kind: 'failure',
      title: FAILURE_TITLES[pauseKind] ?? '需要你处理',
      detail: pauseDetail || '查看详情后选择重试、打回或取消。',
    };
    waitingOnYou = true;
    statusText = attention.title;
    hint = '失败前完成的步骤与改动都已保留；重试只会重跑失败的部分。';
  } else if (pauseKind === 'gate') {
    attention = {
      kind: 'gate',
      title: '流程到达确认点',
      detail: pauseDetail || `请确认「${stage?.name ?? '当前阶段'}」后继续`,
    };
    waitingOnYou = true;
    statusText = '等你确认后继续';
    hint = '这是看板配置的人工确认节点；继续后进入下一阶段。';
  } else if (pauseKind === 'manual' || plan?.status === 'paused') {
    attention = {
      kind: 'paused',
      title: '已暂停',
      detail: pauseDetail || '任务已暂停，你可以继续执行。',
    };
    statusText = '已暂停';
    hint = '点击继续后从暂停处恢复。';
  } else {
    const running = plan?.status === 'executing' || plan?.status === 'planning' || plan?.status === 'review';
    statusText = activeStep ? `正在执行：${activeStep.title}` : running ? '总控执行中' : '等待开始';
    hint =
      total > 0
        ? `已完成 ${completed}/${total} 步`
        : running
          ? '总控正在推进任务；你可以在对话中查看进展或补充要求。'
          : '总控尚未开始推进；可在任务对话中补充要求或点击「开始执行」。';
  }

  return { phase, phaseLabel, statusText, hint, waitingOnYou, attention };
}

/** 组装 SessionView.task：阶段名 + 用户可见状态。stage 缺失（旧数据）时仍可退回。 */
export function buildTaskStageInfo(
  row: Pick<SessionRow, 'taskStatus' | 'taskOrder' | 'statusChangedAt' | 'createdAt'>,
  board: Board | null,
  phaseInfo: PhaseInfo
): TaskStageInfo {
  const stage = board?.stages.find((s) => s.id === row.taskStatus) ?? null;
  return {
    status: row.taskStatus as string,
    order: row.taskOrder ?? 0,
    statusChangedAt: row.statusChangedAt ?? row.createdAt,
    name: stage?.name ?? (row.taskStatus as string) ?? '未知状态',
    color: stage?.color ?? '#6b7280',
    kind: stage?.kind ?? 'custom',
    phase: phaseInfo.phase,
    phaseLabel: phaseInfo.phaseLabel,
    waitingOnYou: phaseInfo.waitingOnYou,
    attention: phaseInfo.attention,
  };
}

export function buildPhaseInfo(
  store: Store,
  row: Pick<SessionRow, 'id' | 'title' | 'taskStatus' | 'statusChangedAt' | 'createdAt' | 'updatedAt' | 'autoFlow' | 'boardId' | 'kind'> &
    Partial<Pick<SessionRow, 'workspaceId' | 'workspacePath' | 'cwd'>>
): PhaseInfo {
  if (row.kind !== 'task') {
    return {
      phase: 'clarifying',
      phaseLabel: '对话',
      statusText: '对话中',
      hint: '',
      waitingOnYou: false,
      attention: null,
    };
  }
  const board = row.boardId ? store.getBoardRow(row.boardId) : null;
  const stage = board?.stages.find((s) => s.id === row.taskStatus) ?? null;
  const plan = store.getTaskPlan(row.id);
  const steps = store.listPlanSteps(row.id);
  const pendingApprovals = store.countPendingApprovals(row.id);
  const pendingQuestions = store.listQuestions({ status: 'pending', taskId: row.id, limit: 100 }).length;
  let delivery: TaskDeliveryView | null = null;
  try {
    delivery = toDeliveryView(store.getTaskDelivery(row.id));
  } catch {
    delivery = null;
  }
  // 工作区约定明确要求推送时，交付闭环需要 pushedAt（读取失败降级为不要求，不阻塞阶段推导）。
  let requirePush = false;
  try {
    requirePush =
      resolveGitHabitSync(store, row.workspaceId ?? null, row.workspacePath || row.cwd || null).requiresPush === true;
  } catch {
    requirePush = false;
  }
  return computePhase({ row, stage, plan, steps, pendingApprovals, pendingQuestions, delivery, requirePush });
}

/** 一批任务共享的阶段计算输入（一次查库，列表/收件箱/看板渲染不再逐行做同类查询）。 */
export interface TaskBatchContext {
  boards: Map<string, Board>;
  plans: Map<string, TaskPlan>;
  steps: Map<string, Array<Pick<PlanStep, 'taskId' | 'seq' | 'title' | 'status'>>>;
  /** 每个任务的子代理状态（按创建顺序）；总控模式下 progress 的工作单元来源。 */
  workers: Map<string, WorkerStatus[]>;
  pendingApprovals: Map<string, number>;
  pendingQuestions: Map<string, number>;
  /** 每个任务最近一次 git 交付状态（批量映射，避免 N+1）。 */
  deliveries: Map<string, TaskDeliveryView>;
  /** 任务所属工作区约定是否要求推送（requiresPush）：命中的任务交付闭环需要 pushedAt。 */
  pushRequired: Map<string, boolean>;
}

/** 按任务统计待回答的结构化提问数（普通对话的提问 taskId 为空，不计入）。 */
function countPendingQuestionsByTask(store: Store): Map<string, number> {
  const counts = new Map<string, number>();
  for (const q of store.listQuestions({ status: 'pending', limit: 500 })) {
    if (!q.taskId) continue;
    counts.set(q.taskId, (counts.get(q.taskId) ?? 0) + 1);
  }
  return counts;
}

export function loadTaskBatchContext(store: Store): TaskBatchContext {
  // 任务列表、收件箱、北极星指标都会构建同一份批次上下文；按 WebStore 写版本复用，
  // 任何写操作后版本递增、整表失效，因此不会读到旧计划或旧审批数。
  return store.readThrough('task-batch-context', () => {
    const steps = new Map<string, Array<Pick<PlanStep, 'taskId' | 'seq' | 'title' | 'status'>>>();
    for (const step of store.listPlanStepSummaries()) {
      const list = steps.get(step.taskId);
      if (list) list.push(step);
      else steps.set(step.taskId, [step]);
    }
    const workers = new Map<string, WorkerStatus[]>();
    for (const worker of store.listWorkerStatuses()) {
      const list = workers.get(worker.taskId);
      if (list) list.push(worker.status);
      else workers.set(worker.taskId, [worker.status]);
    }
    const deliveries = new Map<string, TaskDeliveryView>();
    try {
      for (const row of store.listTaskDeliveries()) {
        const view = toDeliveryView(row);
        if (view) deliveries.set(row.taskId, view);
      }
    } catch {
      /* 交付表不可读时按无交付记录处理 */
    }
    const pushRequired = new Map<string, boolean>();
    try {
      const habitCache = new Map<string, boolean>();
      for (const t of store.listTaskSessionRows()) {
        const key = `${t.workspaceId ?? ''}|${t.workspacePath ?? ''}|${t.cwd ?? ''}`;
        let req = habitCache.get(key);
        if (req === undefined) {
          req = resolveGitHabitSync(store, t.workspaceId, t.workspacePath || t.cwd || null).requiresPush === true;
          habitCache.set(key, req);
        }
        if (req) pushRequired.set(t.id, true);
      }
    } catch {
      /* 约定文档读取失败按不要求推送处理 */
    }
    return {
      boards: new Map(store.listBoardRows().map((b) => [b.id, b])),
      plans: new Map(store.listTaskPlans().map((p) => [p.taskId, p])),
      steps,
      workers,
      pendingApprovals: store.countPendingApprovalsByTask(),
      pendingQuestions: countPendingQuestionsByTask(store),
      deliveries,
      pushRequired,
    };
  });
}

export function buildPhaseInfoFromBatch(
  batch: TaskBatchContext,
  row: Pick<SessionRow, 'id' | 'title' | 'taskStatus' | 'statusChangedAt' | 'createdAt' | 'updatedAt' | 'autoFlow' | 'boardId' | 'kind'>
): PhaseInfo {
  if (row.kind !== 'task') {
    return {
      phase: 'clarifying',
      phaseLabel: '对话',
      statusText: '对话中',
      hint: '',
      waitingOnYou: false,
      attention: null,
    };
  }
  const board = row.boardId ? batch.boards.get(row.boardId) ?? null : null;
  const stage = board?.stages.find((s) => s.id === row.taskStatus) ?? null;
  const plan = batch.plans.get(row.id) ?? null;
  const steps = batch.steps.get(row.id) ?? [];
  const pendingApprovals = batch.pendingApprovals.get(row.id) ?? 0;
  const pendingQuestions = batch.pendingQuestions.get(row.id) ?? 0;
  const delivery = batch.deliveries.get(row.id) ?? null;
  const requirePush = batch.pushRequired.get(row.id) === true;
  return computePhase({ row, stage, plan, steps, pendingApprovals, pendingQuestions, delivery, requirePush });
}

/** 旧计划步骤的「已完成」口径：completed 与 skipped 都算完成。 */
function countCompletedSteps(steps: ReadonlyArray<{ status: PlanStep['status'] }>): number {
  return steps.filter((s) => s.status === 'completed' || s.status === 'skipped').length;
}

/**
 * 从批次上下文推导任务进度（列表/看板复用；不需要构造 WorkflowSummary）。
 * runsActive 是进程内运行态，批次缓存里没有，由调用方传入。
 */
export function computeProgressFromBatch(
  batch: TaskBatchContext,
  row: Pick<SessionRow, 'id' | 'kind'>,
  phase: PhaseInfo,
  runsActive?: boolean
): TaskProgress {
  const plan = batch.plans.get(row.id) ?? null;
  const steps = batch.steps.get(row.id) ?? [];
  return computeTaskProgress({
    phase: phase.phase,
    stepsTotal: steps.length,
    stepsCompleted: countCompletedSteps(steps),
    workers: (batch.workers.get(row.id) ?? []).map((status) => ({ status })),
    planStatus: plan?.status ?? 'idle',
    pauseKind: plan?.pauseKind ?? null,
    waitingOnYou: phase.waitingOnYou,
    runsActive,
  });
}

export function summarizeWorkflowFromBatch(
  batch: TaskBatchContext,
  row: Pick<SessionRow, 'id' | 'kind'>,
  phase: PhaseInfo,
  active?: boolean
): WorkflowSummary | null {
  if (row.kind !== 'task') return null;
  const plan = batch.plans.get(row.id) ?? null;
  return summarizeWorkflow({
    plan,
    steps: batch.steps.get(row.id) ?? [],
    phase,
    workers: (batch.workers.get(row.id) ?? []).map((status) => ({ status })),
    active,
  });
}

export function summarizeWorkflow(input: {
  plan: TaskPlan | null;
  steps: Array<Pick<PlanStep, 'seq' | 'title' | 'status'>>;
  phase: PhaseInfo;
  /** 子代理状态（总控模式的工作单元）；缺省视为无子代理。 */
  workers?: ReadonlyArray<{ status: WorkerStatus }>;
  /** 该任务当前是否有运行中的 run；无工作单元时用于判断是否显示进行中动画。 */
  active?: boolean;
}): WorkflowSummary | null {
  const { plan, steps, phase, workers = [], active } = input;
  if (!plan) return null;
  const activeStep = steps.find((s) => s.status === 'running') ?? null;
  const stepsCompleted = countCompletedSteps(steps);
  const progress = computeTaskProgress({
    phase: phase.phase,
    stepsTotal: steps.length,
    stepsCompleted,
    workers,
    planStatus: plan.status,
    pauseKind: plan.pauseKind,
    waitingOnYou: phase.waitingOnYou,
    runsActive: active,
  });
  return {
    status: plan.status,
    pauseReason: plan.pauseReason,
    pauseKind: plan.pauseKind,
    error: plan.error,
    stepsTotal: steps.length,
    stepsCompleted,
    stepsFailed: steps.filter((s) => s.status === 'failed' || s.status === 'blocked').length,
    activeStepTitle: activeStep?.title ?? null,
    runCount: plan.runCount,
    phase: phase.phase,
    phaseLabel: phase.phaseLabel,
    waitingOnYou: phase.waitingOnYou,
    activeStepSeq: activeStep?.seq ?? null,
    version: plan.version ?? 1,
    approvedAt: plan.approvedAt ?? null,
    acceptedAt: plan.acceptedAt ?? null,
    progress,
  };
}
