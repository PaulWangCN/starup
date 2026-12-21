import {
  STAGE_KINDS,
  TASK_STATUS_MAP,
  type ArtifactType,
  type BoardStage,
  type PauseKind,
  type PlanStatus,
  type Session,
  type StageKind,
  type StepStatus,
  type TaskStatus,
  type WorkflowRunKind,
  type WorkflowSummary,
} from '../../types';

/** 工作流状态色调：与 workflow.css / board.css 中的 .flow-chip-* / .wf-tone-* 对应 */
export type FlowTone = 'running' | 'gate' | 'paused' | 'failed' | 'done' | 'cancelled' | 'info';

export const STAGE_KIND_MAP: Record<StageKind, { label: string; hint: string; color: string }> = STAGE_KINDS.reduce(
  (acc, item) => {
    acc[item.key] = { label: item.label, hint: item.hint, color: item.color };
    return acc;
  },
  {} as Record<StageKind, { label: string; hint: string; color: string }>,
);

/** 语义阶段在合法看板中的固定顺序 */
export const KIND_ORDER: StageKind[] = ['discussion', 'planning', 'execution', 'review', 'testing', 'done', 'cancelled'];

export const STAGE_NAME_MAX = 24;
export const STAGE_DESCRIPTION_MAX = 200;
export const STAGE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
export const COLOR_RE = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;

export function isTerminalKind(kind: StageKind | 'custom' | string | null | undefined): boolean {
  return kind === 'done' || kind === 'cancelled';
}

export interface StageMeta {
  key: string;
  label: string;
  color: string;
  hint: string;
  kind?: StageKind | 'custom';
  description?: string;
  /** 该阶段在所属看板中存在 */
  known?: boolean;
}

/**
 * 解析任务当前阶段在界面上的名称 / 颜色 / 提示。
 * 优先使用当前看板的 stages（动态阶段），其次使用任务快照里的 name/color，最后回退到旧的固定列映射，
 * 保证旧任务或阶段失效时依旧能安全展示。
 */
export function stageMetaFor(
  stages: BoardStage[] | null | undefined,
  status: TaskStatus,
  task?: Session | null,
): StageMeta {
  const stage = stages?.find((s) => s.id === status);
  if (stage) {
    return {
      key: stage.id,
      label: stage.name,
      color: stage.color,
      hint: stage.description || STAGE_KIND_MAP[stage.kind]?.hint || '',
      kind: stage.kind,
      description: stage.description,
      known: true,
    };
  }
  const info = task?.task && task.task.status === status ? task.task : null;
  const kindMeta = info && info.kind !== 'custom' ? STAGE_KIND_MAP[info.kind] : undefined;
  const legacy = TASK_STATUS_MAP[status];
  const label = info?.name || legacy?.label || status || '未命名阶段';
  const color = info?.color || kindMeta?.color || legacy?.color || 'var(--text-3)';
  const hint = kindMeta?.hint || legacy?.hint || '该阶段不在当前看板的阶段列表中';
  return { key: status, label, color, hint, kind: info?.kind, description: hint, known: false };
}

// ------------------------------------------------------------------ 工作流摘要（卡片 / 抽屉头部）

export interface FlowItem {
  key: string;
  label: string;
  tone: FlowTone;
  /** 悬停提示：暂停原因 / 错误 / 当前步骤等 */
  title?: string;
}

export interface FlowSummary {
  items: FlowItem[];
  /** 例如「步骤 2/5」 */
  progress: string | null;
  progressTitle: string | null;
  /** 供 aria-label / tooltip 使用的纯文本摘要 */
  label: string;
  title: string;
  /** 是否处于运行中的活跃状态 */
  active: boolean;
}

const PAUSE_META: Record<PauseKind, { label: string; tone: FlowTone; fallback: string }> = {
  manual: { label: '已暂停', tone: 'paused', fallback: '流程已手动暂停，可点击「继续流程」恢复。' },
  gate: { label: '待人工确认', tone: 'gate', fallback: '已到达人工确认节点，确认后继续自动流转。' },
  review_failed: { label: '验收未通过', tone: 'paused', fallback: '验收未通过，流程已暂停，可查看验收意见后重试。' },
  review_error: { label: '验收异常', tone: 'paused', fallback: '验收阶段执行异常，流程已暂停。' },
  budget: { label: '预算暂停', tone: 'paused', fallback: '已达到模型调用预算上限，流程已暂停。' },
  step_failed: { label: '步骤失败', tone: 'paused', fallback: '某一步骤执行失败，流程已暂停。' },
  plan_failed: { label: '规划失败', tone: 'failed', fallback: '总控助手规划失败，请检查原因后重试。' },
  runtime_error: { label: '运行异常', tone: 'paused', fallback: '自动流程运行时出现异常，已暂停。' },
  plan_review: { label: '计划待确认', tone: 'gate', fallback: '主控已生成计划，等待你确认后才会开始执行。' },
};

export function pauseKindMeta(kind: PauseKind | null | undefined): { label: string; tone: FlowTone; fallback: string } {
  if (kind && PAUSE_META[kind]) return PAUSE_META[kind];
  return { label: '已暂停', tone: 'paused', fallback: '流程已暂停，可点击「继续流程」恢复。' };
}

export const PLAN_STATUS_META: Record<PlanStatus | 'idle', { label: string; tone: FlowTone }> = {
  idle: { label: '未开始', tone: 'info' },
  planning: { label: '规划中', tone: 'running' },
  executing: { label: '执行中', tone: 'running' },
  review: { label: '验收中', tone: 'running' },
  paused: { label: '已暂停', tone: 'paused' },
  failed: { label: '失败', tone: 'failed' },
  completed: { label: '已完成', tone: 'done' },
  cancelled: { label: '已取消', tone: 'cancelled' },
};

export function planStatusMeta(status: PlanStatus | 'idle' | null | undefined): { label: string; tone: FlowTone } {
  return PLAN_STATUS_META[status || 'idle'] || { label: '未知', tone: 'info' };
}

/** 汇总任务的工作流状态，供看板卡片与抽屉头部显示的流程标记使用 */
export function describeWorkflow(task: Session): FlowSummary {
  const wf: WorkflowSummary | null | undefined = task.workflow;
  const items: FlowItem[] = [];
  let progress: string | null = null;
  let progressTitle: string | null = null;
  let active = false;

  if (!wf) {
    if (task.running) items.push({ key: 'running', label: '执行中', tone: 'running', title: 'Agent 正在处理消息' });
    return {
      items,
      progress,
      progressTitle,
      label: items.map((i) => i.label).join(' · '),
      title: items.map((i) => i.title || i.label).join('；'),
      active,
    };
  }

  const total = wf.stepsTotal ?? 0;
  const doneCount = wf.stepsCompleted ?? 0;
  const failedCount = wf.stepsFailed ?? 0;
  if (total > 0) {
    progress = `步骤 ${doneCount}/${total}${failedCount > 0 ? ` · 失败 ${failedCount}` : ''}`;
    progressTitle = wf.activeStepTitle ? `正在执行：${wf.activeStepTitle}` : `已完成 ${doneCount} / ${total} 步`;
  } else if (wf.activeStepTitle) {
    progressTitle = `正在执行：${wf.activeStepTitle}`;
  }

  const status = wf.status;
  if (status === 'planning') {
    active = true;
    items.push({ key: 'planning', label: '规划中', tone: 'running', title: '总控助手正在拆解计划与步骤依赖' });
  } else if (status === 'executing') {
    active = true;
    items.push({
      key: 'executing',
      label: '执行中',
      tone: 'running',
      title: wf.activeStepTitle ? `正在执行：${wf.activeStepTitle}` : '按计划逐步执行',
    });
  } else if (status === 'review') {
    active = true;
    items.push({ key: 'review', label: '验收中', tone: 'running', title: '验收 / 测试 Agent 正在评审产出' });
  } else if (status === 'paused') {
    const meta = pauseKindMeta(wf.pauseKind);
    let title = wf.pauseReason || wf.error || meta.fallback;
    if (wf.pauseKind === 'budget' && !wf.pauseReason) {
      title = `模型调用预算已用尽（已调用 ${wf.runCount ?? 0} 次），流程已暂停。`;
    }
    items.push({ key: 'paused', label: meta.label, tone: meta.tone, title });
  } else if (status === 'failed') {
    items.push({ key: 'failed', label: '流程失败', tone: 'failed', title: wf.error || wf.pauseReason || '自动流程执行失败' });
  } else if (status === 'completed') {
    items.push({ key: 'completed', label: '流程完成', tone: 'done', title: '所有步骤与验收均已通过' });
  } else if (status === 'cancelled') {
    items.push({ key: 'cancelled', label: '流程已取消', tone: 'cancelled', title: wf.pauseReason || '自动流程已取消' });
  } else if (task.running) {
    active = true;
    items.push({ key: 'running', label: '执行中', tone: 'running', title: 'Agent 正在处理消息' });
  }

  const label = [...items.map((i) => i.label), progress].filter(Boolean).join(' · ');
  const title = [
    ...items.map((i) => (i.title ? `${i.label}：${i.title}` : i.label)),
    progress ? progressTitle || progress : null,
  ]
    .filter(Boolean)
    .join('；');

  return { items, progress, progressTitle, label, title, active };
}

/** canRetry 是否意味着有可重试的失败步骤（用于动作栏文案） */
export function hasRetryableFailure(plan: { pauseKind: PauseKind | null } | null | undefined): boolean {
  if (!plan?.pauseKind) return false;
  return ['step_failed', 'review_error', 'review_failed', 'plan_failed', 'runtime_error'].includes(plan.pauseKind);
}

// ------------------------------------------------------------------ 步骤 / 运行 / 产出物

export const STEP_STATUS_META: Record<StepStatus, { label: string; tone: FlowTone }> = {
  pending: { label: '等待中', tone: 'info' },
  running: { label: '执行中', tone: 'running' },
  completed: { label: '已完成', tone: 'done' },
  failed: { label: '失败', tone: 'failed' },
  blocked: { label: '阻塞', tone: 'paused' },
  skipped: { label: '已跳过', tone: 'cancelled' },
  cancelled: { label: '已取消', tone: 'cancelled' },
};

export function stepStatusMeta(status: StepStatus): { label: string; tone: FlowTone } {
  return STEP_STATUS_META[status] || { label: status || '未知', tone: 'info' };
}

export const RUN_KIND_LABEL: Record<WorkflowRunKind, string> = {
  plan: '规划',
  step: '步骤',
  review: '验收',
};

export const RUN_STATUS_META: Record<'running' | 'completed' | 'failed' | 'stopped', { label: string; tone: FlowTone }> = {
  running: { label: '运行中', tone: 'running' },
  completed: { label: '已完成', tone: 'done' },
  failed: { label: '失败', tone: 'failed' },
  stopped: { label: '已停止', tone: 'cancelled' },
};

export const ARTIFACT_TYPE_LABEL: Record<ArtifactType, string> = {
  plan: '计划',
  step: '步骤产出',
  review: '验收报告',
  note: '备注',
  doc: '文档',
  test: '测试',
  code: '代码',
};

/** 归类产出物所属阶段：优先按 stepId 找到步骤，其次按 stageId 匹配阶段 */
export function artifactStageLabel(
  artifact: { stepId: string | null; stageId: string | null },
  steps: { id: string; seq: number; title: string }[],
  stages: BoardStage[],
): string | null {
  if (artifact.stepId) {
    const step = steps.find((s) => s.id === artifact.stepId);
    if (step) return `步骤 ${step.seq} · ${step.title}`;
  }
  if (artifact.stageId) {
    const stage = stages.find((s) => s.id === artifact.stageId);
    if (stage) return stage.name;
  }
  return null;
}
