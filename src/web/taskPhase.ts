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
  TaskProgressItem,
  TaskStageInfo,
  PhaseInfo,
  TaskDeliveryView,
  WorkerStatus,
  WorkflowSummary,
} from './types';
import type { Store } from './store';
import { toDeliveryView } from './delivery';
import { computeTaskProgress } from './taskProgress';
import { composeProgressItems, deriveProgressFacts } from './progressItems';

/** 「更新中断」暂停（应用升级时运行时排空/重启打断自动流程）：属于暂停、不是失败，新版本会自动续跑。 */
export const INTERRUPTED_BY_UPDATE_PAUSE_KIND = 'interrupted_by_update';
/** 更新中断的默认暂停说明（新版本运行时启动后会自动继续）。 */
export const INTERRUPTED_BY_UPDATE_REASON = '应用更新，任务将在新版本运行时自动继续';
/** 更新中断且上次执行被强杀（可能半成品）时的提示句：续跑前先检查工作区。 */
export const INTERRUPTED_BY_UPDATE_HALF_BAKED_NOTE = '上次执行被中断，当前步骤可能半成品，续跑前先检查工作区';
export const INTERRUPTED_BY_UPDATE_HALF_BAKED_REASON = `${INTERRUPTED_BY_UPDATE_REASON}；${INTERRUPTED_BY_UPDATE_HALF_BAKED_NOTE}`;

/** pauseReason 里是否带「可能半成品」标记（跨进程恢复时据此决定续跑指令）。 */
export function isHalfBakedInterrupt(reason: string | null | undefined): boolean {
  return typeof reason === 'string' && reason.includes(INTERRUPTED_BY_UPDATE_HALF_BAKED_NOTE);
}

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

/** 失败暂停的标题（任务页失败卡片与收件箱派生待办共用；未知名回退「工作流执行出错」）。 */
export function failurePauseTitle(kind: PauseKind | null | undefined): string {
  return (kind && FAILURE_TITLES[kind]) || '工作流执行出错';
}

export interface PhaseInput {
  row: Pick<SessionRow, 'title' | 'taskStatus' | 'statusChangedAt' | 'createdAt' | 'updatedAt' | 'autoFlow'> & {
    /** 任务 git 模式（仅用于视图展示；阶段推导不再依赖交付是否闭环）。 */
    gitMode?: SessionRow['gitMode'];
  };
  stage: BoardStage | null;
  plan: TaskPlan | null;
  steps: Array<Pick<PlanStep, 'status' | 'title' | 'seq'>>;
  pendingApprovals: number;
  /** 该任务待用户回答的结构化提问数（ask_user）。 */
  pendingQuestions?: number;
  /** 该任务最近一次 git 交付状态（无记录为 null/undefined）；仅用于已完成任务的交付失败提示。 */
  delivery?: TaskDeliveryView | null;
}

/**
 * 任务阶段只有一条主链路：执行中 → 待你验收 → 已完成（已取消单独一支）。
 * 验收通过即进入「已完成」：验收只标记状态、不执行 git 写入（提交/合并/推送由用户按需触发）；
 * 手动交付动作失败时通过 attention 提示，不影响任务阶段。需求澄清在对话里完成，不再有独立的需求澄清/计划确认/验证中阶段；
 * 旧看板阶段（discussion/planning/review/testing）一律按执行中处理，旧计划的暂停与失败信号仍通过 attention 呈现。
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
    phase = 'done';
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
  } else if (phase === 'done') {
    // 验收通过即「已完成」：验收不执行 git 写入；手动交付动作失败时通过 attention 提示，不改变阶段。
    // 优先级固定为 approval → question → delivery（同轮只暴露最需要用户先处理的一项），三者都置 waitingOnYou=true；
    // 收件箱据此判定：已完成任务只要有 attention 就不算关闭，必须让用户看到（无 attention 才按已关闭收敛）。
    const status = delivery?.status ?? null;
    if (pendingApprovals > 0) {
      // 交付/冲突自动处理期间模型发起审批：优先让用户看到并处理。
      attention = {
        kind: 'approval',
        title: '有动作等你批准',
        detail: `${pendingApprovals} 个操作需要你决定是否允许`,
      };
      waitingOnYou = true;
      statusText = '等你批准操作';
      hint = '批准后 AI 会继续执行；拒绝会告知 AI 并让它换一种方式。';
    } else if (pendingQuestions > 0) {
      // 冲突自动解决回合里模型 ask_user 选择方案：任务必须进入「待你处理」，不能停在「已完成」。
      attention = {
        kind: 'question',
        title: '总控在等你回答',
        detail: `共 ${pendingQuestions} 个问题需要你回答；在任务对话中回答后会继续执行。`,
      };
      waitingOnYou = true;
      statusText = '总控在等你回答';
      hint = '在任务对话中回答后，总控会继续执行。';
    } else if (delivery && status === 'failed') {
      const conflictFiles = Array.isArray(delivery.conflictFiles) ? delivery.conflictFiles : [];
      const title = conflictFiles.length > 0 ? '合并冲突，交付失败' : '交付失败';
      attention = {
        kind: 'delivery',
        title,
        detail:
          delivery.error ||
          (conflictFiles.length ? `冲突文件：${conflictFiles.join('、')}` : '查看交付记录。'),
      };
      waitingOnYou = true;
      statusText = title;
      hint = '到任务对话中处理。';
    } else {
      statusText = '已完成';
      hint = '任务已完成；如需调整，直接在任务对话里发消息，总控会在本任务中继续修改。';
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
    hint = '查看改动与验证结果后，可点击页头「确认完成」收口，或打回重做；需要调整可直接在对话里继续说明。';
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
  } else if (pauseKind === INTERRUPTED_BY_UPDATE_PAUSE_KIND) {
    attention = {
      kind: 'paused',
      title: '应用更新，任务将自动继续',
      detail: pauseDetail || INTERRUPTED_BY_UPDATE_REASON,
    };
    statusText = '应用更新，等待自动继续';
    hint = '新版本运行时启动后会自动继续推进此任务，无需手动操作。';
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
  return computePhase({ row, stage, plan, steps, pendingApprovals, pendingQuestions, delivery });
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
  /** 每个任务最近一次 git 交付状态（批量映射，避免 N+1）；仅用于已完成任务的交付失败提示。 */
  deliveries: Map<string, TaskDeliveryView>;
  /** 每个任务的真正开工时刻（批量派生，口径见 WebStore.getTaskStartedAt）；无开工记录为 null。 */
  startedAt: Map<string, number | null>;
  /** 每个任务的进度清单（总控 update_progress 写入的条目；系统自动项在推导时追加）。 */
  progressItems: Map<string, TaskProgressItem[]>;
  /** 每个任务最近一条只读验证产物正文（进度自动项的事实来源；无记录缺省）。 */
  latestReview: Map<string, string>;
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
    const planRows = store.listTaskPlans();
    // 进度清单（总控 update_progress 写入）与最近一条只读验证产物（auto 项事实来源）。
    // 两者都按写版本随批次上下文缓存，写操作后整体失效；产物查询按 400 个任务分片，避免 SQL 变量过多。
    const progressItems = store.listTaskProgressItems();
    const latestReview = new Map<string, string>();
    try {
      const taskIds = planRows.map((p) => p.taskId);
      for (let i = 0; i < taskIds.length; i += 400) {
        for (const art of store.listReviewArtifactsForTasks(taskIds.slice(i, i + 400))) {
          // 查询按 created_at 升序：后写覆盖先写，留下最近一条 review 产物。
          latestReview.set(art.taskId, art.content);
        }
      }
    } catch {
      /* 产物表不可读时按「尚无验证记录」处理 */
    }
    return {
      boards: new Map(store.listBoardRows().map((b) => [b.id, b])),
      plans: new Map(planRows.map((p) => [p.taskId, p])),
      steps,
      workers,
      pendingApprovals: store.countPendingApprovalsByTask(),
      pendingQuestions: countPendingQuestionsByTask(store),
      deliveries,
      startedAt: store.listTaskStartedAt(),
      progressItems,
      latestReview,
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
  return computePhase({ row, stage, plan, steps, pendingApprovals, pendingQuestions, delivery });
}

/** 旧计划步骤的「已完成」口径：completed 与 skipped 都算完成。 */
function countCompletedSteps(steps: ReadonlyArray<{ status: PlanStep['status'] }>): number {
  return steps.filter((s) => s.status === 'completed' || s.status === 'skipped').length;
}

/** 批次上下文里该任务的进度清单（总控条目 + 由事实推导的系统自动项；未写过清单时为空）。 */
function progressItemsFromBatch(
  batch: TaskBatchContext,
  taskId: string,
  phase: PhaseInfo
): TaskProgressItem[] {
  return composeProgressItems(
    batch.progressItems.get(taskId) ?? [],
    deriveProgressFacts({
      phase: phase.phase,
      reviewContent: batch.latestReview.get(taskId) ?? null,
      delivery: batch.deliveries.get(taskId) ?? null,
    })
  );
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
    items: progressItemsFromBatch(batch, row.id, phase),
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
    items: progressItemsFromBatch(batch, row.id, phase),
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
  /** 任务进度清单（总控条目 + 自动项）；缺省或为空时回退旧口径。 */
  items?: ReadonlyArray<TaskProgressItem>;
}): WorkflowSummary | null {
  const { plan, steps, phase, workers = [], active, items = [] } = input;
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
    items,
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
