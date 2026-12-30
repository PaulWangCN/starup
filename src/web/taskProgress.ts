/**
 * 任务进度推导（纯模块）：看板卡片与任务页共用的 TaskProgress 统一契约。
 *
 * 工作单元优先级：旧计划步骤（steps） > 总控派生的子代理（workers） > 阶段本身。
 * 不读数据库、不依赖运行态对象；输入全部由调用方从批次上下文 / orchestrator 视图传入，便于单测。
 */
import type { PauseKind, PlanStatus, TaskPhase, TaskProgress, WorkerStatus } from './types';

export type { TaskProgress };

export interface TaskProgressInput {
  phase: TaskPhase;
  /** 旧计划步骤总数；新总控模式下通常为 0。 */
  stepsTotal: number;
  /** 旧计划已完成（completed/skipped）步骤数。 */
  stepsCompleted: number;
  /** 子代理状态列表（只读）。 */
  workers: ReadonlyArray<{ status: WorkerStatus }>;
  planStatus?: PlanStatus | 'idle' | null;
  pauseKind?: PauseKind | null;
  waitingOnYou?: boolean;
  /** 该任务当前是否有运行中的 run（进程内运行态）。 */
  runsActive?: boolean;
}

const DONE_WORKER_STATUSES: ReadonlyArray<WorkerStatus> = ['reported', 'merged'];
const ACTIVE_WORKER_STATUSES: ReadonlyArray<WorkerStatus> = ['running', 'queued'];

function isDoneWorker(worker: { status: WorkerStatus }): boolean {
  return DONE_WORKER_STATUSES.includes(worker.status);
}

function isActiveWorker(worker: { status: WorkerStatus }): boolean {
  return ACTIVE_WORKER_STATUSES.includes(worker.status);
}

/** 进行中的确定进度封顶 99：未到待验收/已交付前不显示 100%。 */
function inProgressPercent(completed: number, total: number): number {
  if (total <= 0) return 0;
  const raw = Math.round((completed / total) * 100);
  return Math.max(0, Math.min(99, raw));
}

export function stepProgressLabel(completed: number, total: number): string {
  return `步骤 ${completed}/${total} 已完成`;
}

export function workerProgressLabel(completed: number, total: number): string {
  return `子代理 ${completed}/${total} 已完成`;
}

/**
 * 计算任务进度。规则（与前端约定，必须严格一致）：
 * - cancelled：隐藏进度条（visible=false, percent=null, source='none'）。
 * - awaiting_acceptance / delivered：100%，有 steps 用 steps，否则有 workers 用 workers，否则 source='phase'。
 * - developing：stepsTotal>0 优先 steps，否则 workers.length>0 用 workers；百分比封顶 99%。
 *   两者都无时：真正在跑（未暂停、未等待用户，且 runsActive / 计划 planning|executing|review / 有 running|queued worker）
 *   → 动画条 indeterminate；否则 0%。
 */
export function computeTaskProgress(input: TaskProgressInput): TaskProgress {
  const { phase, stepsTotal, stepsCompleted } = input;
  const workers = input.workers ?? [];
  const planStatus = input.planStatus ?? null;
  const pauseKind = input.pauseKind ?? null;
  const waitingOnYou = input.waitingOnYou === true;
  const runsActive = input.runsActive === true;

  if (phase === 'cancelled') {
    return {
      percent: null,
      visible: false,
      indeterminate: false,
      completed: 0,
      total: 0,
      source: 'none',
      label: null,
    };
  }

  const hasSteps = stepsTotal > 0;
  const workerTotal = workers.length;
  const workerDone = workers.filter(isDoneWorker).length;

  // 交付中：进行中显示不确定动画条；交付失败等待用户处理时按「已完成待处理」的等待态呈现（100%）。
  if (phase === 'delivering' && !waitingOnYou) {
    return {
      percent: null,
      visible: true,
      indeterminate: true,
      completed: 0,
      total: 0,
      source: 'none',
      label: null,
    };
  }

  if (phase === 'awaiting_acceptance' || phase === 'delivered' || phase === 'delivering') {
    if (hasSteps) {
      return {
        percent: 100,
        visible: true,
        indeterminate: false,
        completed: stepsCompleted,
        total: stepsTotal,
        source: 'steps',
        label: stepProgressLabel(stepsCompleted, stepsTotal),
      };
    }
    if (workerTotal > 0) {
      return {
        percent: 100,
        visible: true,
        indeterminate: false,
        completed: workerDone,
        total: workerTotal,
        source: 'workers',
        label: workerProgressLabel(workerDone, workerTotal),
      };
    }
    return {
      percent: 100,
      visible: true,
      indeterminate: false,
      completed: 0,
      total: 0,
      source: 'phase',
      label: null,
    };
  }

  if (hasSteps) {
    const completed = stepsCompleted;
    return {
      percent: inProgressPercent(completed, stepsTotal),
      visible: true,
      indeterminate: false,
      completed,
      total: stepsTotal,
      source: 'steps',
      label: stepProgressLabel(completed, stepsTotal),
    };
  }

  if (workerTotal > 0) {
    return {
      percent: inProgressPercent(workerDone, workerTotal),
      visible: true,
      indeterminate: false,
      completed: workerDone,
      total: workerTotal,
      source: 'workers',
      label: workerProgressLabel(workerDone, workerTotal),
    };
  }

  const planActive = planStatus === 'planning' || planStatus === 'executing' || planStatus === 'review';
  const active =
    phase === 'developing' &&
    !pauseKind &&
    !waitingOnYou &&
    (runsActive || planActive || workers.some(isActiveWorker));
  if (active) {
    return {
      percent: null,
      visible: true,
      indeterminate: true,
      completed: 0,
      total: 0,
      source: 'none',
      label: null,
    };
  }

  return {
    percent: 0,
    visible: true,
    indeterminate: false,
    completed: 0,
    total: 0,
    source: 'none',
    label: null,
  };
}
