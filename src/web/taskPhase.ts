import {
  Board,
  BoardStage,
  PauseKind,
  PlanStep,
  SessionRow,
  TASK_PHASE_LABELS,
  TaskPhase,
  TaskPlan,
  TaskStageInfo,
  PhaseInfo,
  WorkflowSummary,
} from './types';
import type { Store } from './store';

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
  row: Pick<SessionRow, 'title' | 'taskStatus' | 'statusChangedAt' | 'createdAt' | 'updatedAt' | 'autoFlow'>;
  stage: BoardStage | null;
  plan: TaskPlan | null;
  steps: Array<Pick<PlanStep, 'status' | 'title' | 'seq'>>;
  pendingApprovals: number;
}

export function computePhase(input: PhaseInput): PhaseInfo {
  const { stage, plan, steps, pendingApprovals } = input;
  const stageKind = stage?.kind ?? null;
  const activeStep = steps.find((s) => s.status === 'running') ?? null;
  const total = steps.length;
  const completed = steps.filter((s) => s.status === 'completed' || s.status === 'skipped').length;

  let phase: TaskPhase;
  if (stageKind === 'cancelled' || plan?.status === 'cancelled') {
    phase = 'cancelled';
  } else if (plan?.acceptedAt) {
    phase = 'delivered';
  } else if (plan?.status === 'completed' || stageKind === 'done') {
    phase = 'awaiting_acceptance';
  } else if (stageKind === 'planning') {
    phase = plan && plan.approvedAt ? 'developing' : 'plan_review';
  } else if (stageKind === 'execution') {
    phase = 'developing';
  } else if (stageKind === 'review' || stageKind === 'testing') {
    phase = 'verifying';
  } else if (stageKind === 'discussion') {
    phase = plan && plan.pauseKind === 'plan_review' ? 'plan_review' : 'clarifying';
  } else {
    phase = 'clarifying';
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
    hint = '你已验收通过，任务完成。';
  } else if (pendingApprovals > 0) {
    attention = {
      kind: 'approval',
      title: '有动作等你批准',
      detail: `${pendingApprovals} 个操作需要你决定是否允许`,
    };
    waitingOnYou = true;
    statusText = '等你批准操作';
    hint = '批准后 AI 会继续执行；拒绝会告知 AI 并让它换一种方式。';
  } else if (plan?.status === 'completed' || stageKind === 'done') {
    attention = {
      kind: 'acceptance',
      title: '开发完成，等你验收',
      detail: plan ? `共 ${steps.length} 步，已完成 ${completed} 步` : '流程已到达完成阶段',
    };
    waitingOnYou = true;
    statusText = '开发完成，等你验收';
    hint = '查看改动与验证结果后，接受交付或打回重做。';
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
  } else if (phase === 'plan_review') {
    statusText = '主控正在梳理计划';
    hint = '计划生成后会请你确认；此时可以在对话里补充需求。';
  } else if (phase === 'clarifying') {
    statusText = total > 0 || plan ? '需求澄清中' : '等待开始';
    hint = '在对话里和主控说清楚目标与验收标准，准备好后点击「开始开发」。';
  } else if (phase === 'verifying') {
    statusText = activeStep ? `验证中：${activeStep.title}` : `验证中 · ${stage?.name ?? '评审'}`;
    hint = '验证者正在只读检查改动并运行测试。';
  } else {
    statusText = activeStep ? `正在执行：${activeStep.title}` : '准备执行计划';
    hint = total > 0 ? `已完成 ${completed}/${total} 步` : '主控正在准备下一步。';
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

export function buildPhaseInfo(store: Store, row: Pick<SessionRow, 'id' | 'title' | 'taskStatus' | 'statusChangedAt' | 'createdAt' | 'updatedAt' | 'autoFlow' | 'boardId' | 'kind'>): PhaseInfo {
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
  return computePhase({ row, stage, plan, steps, pendingApprovals });
}

/** 一批任务共享的阶段计算输入（一次查库，列表/收件箱/看板渲染不再逐行做同类查询）。 */
export interface TaskBatchContext {
  boards: Map<string, Board>;
  plans: Map<string, TaskPlan>;
  steps: Map<string, Array<Pick<PlanStep, 'taskId' | 'seq' | 'title' | 'status'>>>;
  pendingApprovals: Map<string, number>;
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
    return {
      boards: new Map(store.listBoardRows().map((b) => [b.id, b])),
      plans: new Map(store.listTaskPlans().map((p) => [p.taskId, p])),
      steps,
      pendingApprovals: store.countPendingApprovalsByTask(),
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
  return computePhase({ row, stage, plan, steps, pendingApprovals });
}

export function summarizeWorkflowFromBatch(batch: TaskBatchContext, row: Pick<SessionRow, 'id' | 'kind'>, phase: PhaseInfo): WorkflowSummary | null {
  if (row.kind !== 'task') return null;
  const plan = batch.plans.get(row.id) ?? null;
  return summarizeWorkflow({ plan, steps: batch.steps.get(row.id) ?? [], phase });
}

export function summarizeWorkflow(input: {
  plan: TaskPlan | null;
  steps: Array<Pick<PlanStep, 'seq' | 'title' | 'status'>>;
  phase: PhaseInfo;
}): WorkflowSummary | null {
  const { plan, steps, phase } = input;
  if (!plan) return null;
  const active = steps.find((s) => s.status === 'running') ?? null;
  return {
    status: plan.status,
    pauseReason: plan.pauseReason,
    pauseKind: plan.pauseKind,
    error: plan.error,
    stepsTotal: steps.length,
    stepsCompleted: steps.filter((s) => s.status === 'completed' || s.status === 'skipped').length,
    stepsFailed: steps.filter((s) => s.status === 'failed' || s.status === 'blocked').length,
    activeStepTitle: active?.title ?? null,
    runCount: plan.runCount,
    phase: phase.phase,
    phaseLabel: phase.phaseLabel,
    waitingOnYou: phase.waitingOnYou,
    activeStepSeq: active?.seq ?? null,
    version: plan.version ?? 1,
    approvedAt: plan.approvedAt ?? null,
    acceptedAt: plan.acceptedAt ?? null,
  };
}
