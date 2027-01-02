/**
 * 任务进度推导（纯模块）：看板卡片与任务页共用的 TaskProgress 统一契约。
 *
 * 工作单元优先级：进度清单（items） > 旧计划步骤（steps） > 总控派生的子代理（workers） > 阶段本身。
 * 不读数据库、不依赖运行态对象；输入全部由调用方从批次上下文 / orchestrator 视图传入，便于单测。
 */
import type {
  PauseKind,
  PlanStatus,
  ProgressItemStatus,
  TaskPhase,
  TaskProgress,
  TaskProgressItem,
  TaskProgressParts,
  WorkerStatus,
} from './types';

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
  /** 任务进度清单（总控 update_progress + 系统自动项）；非空时优先于 steps / workers。 */
  items?: ReadonlyArray<TaskProgressItem>;
}

/** 每个分段最多展示的条目标题数。 */
const MAX_PART_TITLES = 6;
/** 进行中（developing）的确定进度封顶：未到待验收 / 已完成前不显示 100%。 */
const IN_PROGRESS_CAP = 99.9;

const DONE_WORKER_STATUSES: ReadonlyArray<WorkerStatus> = ['reported', 'merged'];
const ACTIVE_WORKER_STATUSES: ReadonlyArray<WorkerStatus> = ['running', 'queued'];

function isDoneWorker(worker: { status: WorkerStatus }): boolean {
  return DONE_WORKER_STATUSES.includes(worker.status);
}

function isActiveWorker(worker: { status: WorkerStatus }): boolean {
  return ACTIVE_WORKER_STATUSES.includes(worker.status);
}

/** 进行中的确定进度封顶 99：未到待验收/已完成前不显示 100%。 */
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

export function itemsProgressLabel(completed: number, total: number): string {
  return `任务 ${completed}/${total} 已完成`;
}

function emptyParts(): TaskProgressParts {
  return {
    done: { fraction: 0, leaves: 0, titles: [] },
    active: { fraction: 0, leaves: 0, titles: [] },
    pending: { fraction: 0, leaves: 0, titles: [] },
    blocked: { fraction: 0, leaves: 0, titles: [] },
  };
}

/** 条目权重：非法（非有限数）或 ≤0 时按 1 计。 */
function itemWeight(item: TaskProgressItem): number {
  const weight = item.weight;
  return typeof weight === 'number' && Number.isFinite(weight) && weight > 0 ? weight : 1;
}

/** 条目完成度 p_i：done 项恒为 1，其余 clamp(done / total, 0, 1)（total 非法时按 0）。 */
function itemFraction(item: TaskProgressItem): number {
  if (item.status === 'done') return 1;
  const total = item.total;
  const done = item.done;
  if (typeof total !== 'number' || !Number.isFinite(total) || total <= 0) return 0;
  if (typeof done !== 'number' || !Number.isFinite(done)) return 0;
  return Math.min(1, Math.max(0, done / total));
}

/** 非 done 条目的状态桶（done 项余量为 0，不计入剩余段）。 */
function remainderStatus(status: ProgressItemStatus): 'active' | 'pending' | 'blocked' {
  if (status === 'active') return 'active';
  if (status === 'blocked') return 'blocked';
  return 'pending';
}

function zeroDecimalPercent(raw: number): number {
  // 一位小数（四舍五入），封顶 IN_PROGRESS_CAP。
  return Math.min(IN_PROGRESS_CAP, Math.round(raw * 1000) / 10);
}

/** developing + 清单：加权完成度 + 四段进度条（对齐 dsh-timeline 分段语义）。 */
function itemsInProgress(items: ReadonlyArray<TaskProgressItem>): TaskProgress {
  const weights = items.map(itemWeight);
  const totalWeight = weights.reduce((sum, w) => sum + w, 0);
  const fractions = items.map(itemFraction);

  const parts = emptyParts();
  const buckets: Record<ProgressItemStatus, string[]> = { done: [], active: [], pending: [], blocked: [] };
  const remainder: Record<'active' | 'pending' | 'blocked', number> = { active: 0, pending: 0, blocked: 0 };
  let doneRaw = 0;

  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    const status: ProgressItemStatus = buckets[item.status] ? item.status : 'pending';
    const nw = totalWeight > 0 ? weights[i] / totalWeight : 0;
    const p = fractions[i];
    doneRaw += nw * p;

    const titles = buckets[status];
    parts[status].leaves += 1;
    if (titles.length < MAX_PART_TITLES) titles.push(item.title);
    if (status !== 'done' && p < 1) remainder[remainderStatus(status)] += nw * (1 - p);
  }

  for (const status of ['done', 'active', 'pending', 'blocked'] as ProgressItemStatus[]) {
    parts[status].titles = buckets[status];
  }
  parts.active.fraction = remainder.active;
  parts.pending.fraction = remainder.pending;
  parts.blocked.fraction = remainder.blocked;

  // 封顶回补：done 段最多 0.999，剩余量按比例回补到未完成段。
  const capped = Math.min(doneRaw, 0.999);
  parts.done.fraction = capped;
  const rest = parts.active.fraction + parts.pending.fraction + parts.blocked.fraction;
  if (rest <= 0) {
    const allDone = items.every((item) => item.status === 'done');
    if (allDone) {
      parts.done.fraction = capped + (1 - capped);
    } else if (items.some((item) => item.status === 'active')) {
      parts.active.fraction += 1 - capped;
    } else if (items.some((item) => item.status === 'blocked')) {
      parts.blocked.fraction += 1 - capped;
    } else {
      parts.pending.fraction += 1 - capped;
    }
  } else {
    const scale = (1 - capped) / rest;
    parts.active.fraction *= scale;
    parts.pending.fraction *= scale;
    parts.blocked.fraction *= scale;
  }

  const completed = items.filter((item) => item.status === 'done').length;
  const total = items.length;
  return {
    percent: zeroDecimalPercent(doneRaw),
    visible: true,
    indeterminate: false,
    completed,
    total,
    source: 'items',
    label: itemsProgressLabel(completed, total),
    parts,
  };
}

/** awaiting_acceptance / done + 清单：100%，四段全归 done。 */
function itemsFinished(items: ReadonlyArray<TaskProgressItem>): TaskProgress {
  const total = items.length;
  const parts = emptyParts();
  parts.done = {
    fraction: 1,
    leaves: total,
    titles: items.slice(0, MAX_PART_TITLES).map((item) => item.title),
  };
  return {
    percent: 100,
    visible: true,
    indeterminate: false,
    completed: total,
    total,
    source: 'items',
    label: itemsProgressLabel(total, total),
    parts,
  };
}

/**
 * 计算任务进度。规则（与前端约定，必须严格一致）：
 * - cancelled：隐藏进度条（visible=false, percent=null, source='none'）。
 * - awaiting_acceptance / done：100%，有 items 用 items，否则有 steps 用 steps，否则有 workers 用 workers，
 *   否则 source='phase'。（done 即已验收完成；交付失败等待处理时仍按 done 呈现 100%，由任务 attention 提示处理。）
 * - developing 且有 items：items 是唯一进度来源，加权完成度（percent 一位小数、封顶 99.9）+ parts 四段。
 * - developing 且无 items：stepsTotal>0 优先 steps，否则 workers.length>0 用 workers；百分比封顶 99%。
 *   两者都无时：真正在跑（未暂停、未等待用户，且 runsActive / 计划 planning|executing|review / 有 running|queued worker）
 *   → 动画条 indeterminate；否则 0%。回退分支不产出 parts。
 */
export function computeTaskProgress(input: TaskProgressInput): TaskProgress {
  const { phase, stepsTotal, stepsCompleted } = input;
  const workers = input.workers ?? [];
  const planStatus = input.planStatus ?? null;
  const pauseKind = input.pauseKind ?? null;
  const waitingOnYou = input.waitingOnYou === true;
  const runsActive = input.runsActive === true;
  const items = input.items ?? [];
  const hasItems = items.length > 0;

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

  // 待你验收 / 已完成：100%（已完成任务即便交付失败待处理也仍是 100%，由 attention 提示）。
  if (phase === 'awaiting_acceptance' || phase === 'done') {
    if (hasItems) return itemsFinished(items);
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

  if (hasItems) return itemsInProgress(items);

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

// ------------------------------------------------------------------ 进度清单校验（update_progress 用）

const MAX_PROGRESS_ITEMS = 30;
const MAX_ITEM_TITLE_LENGTH = 80;
const MAX_ITEM_NOTE_LENGTH = 200;
const MAX_ITEM_TOTAL = 100000;
const MAX_ITEM_WEIGHT = 100;
const VALID_ITEM_STATUSES: ReadonlyArray<ProgressItemStatus> = ['pending', 'active', 'blocked', 'done'];

/** 读取整数字段：必须为有限整数，返回 null 表示非法。 */
function readInteger(raw: unknown): number | null {
  return typeof raw === 'number' && Number.isInteger(raw) ? raw : null;
}

/**
 * 校验并归一化进度清单（总控 update_progress 的入参）：
 * - raw 必须是非空数组，最多 30 项；
 * - 每项 title 非空（1..80 字）且清单内唯一；status 为 pending|active|blocked|done；
 * - total 默认 1（1..100000 整数），done 默认 0（0..total 整数），weight 默认 1（0<x<=100，保留两位小数）；
 * - note 可选（trim 后 ≤200 字）；
 * - 归一化：done 状态 done=total；pending 不能有 done>0；active/blocked 的 done 不能等于 total；
 * - 不接受 auto 字段（系统项由后端追加，模型不能伪造）。
 * 校验失败抛出 Error，消息可直接作为工具结果（含第几项与原因）。
 */
export function parseProgressItems(raw: unknown): TaskProgressItem[] {
  if (!Array.isArray(raw)) throw new Error('items 必须是数组：请提交完整的进度清单');
  if (raw.length === 0) throw new Error('items 不能为空：至少提交 1 个进度项');
  if (raw.length > MAX_PROGRESS_ITEMS) {
    throw new Error(`items 最多 ${MAX_PROGRESS_ITEMS} 项（当前 ${raw.length} 项）`);
  }

  const items: TaskProgressItem[] = [];
  const seenTitles = new Map<string, number>();

  for (let i = 0; i < raw.length; i += 1) {
    const prefix = `第 ${i + 1} 项：`;
    const entry = raw[i];
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      throw new Error(`${prefix}必须是对象`);
    }
    const record = entry as Record<string, unknown>;

    if (typeof record.title !== 'string') throw new Error(`${prefix}title 必须是字符串`);
    const title = record.title.trim();
    if (!title) throw new Error(`${prefix}title 不能为空`);
    if (title.length > MAX_ITEM_TITLE_LENGTH) {
      throw new Error(`${prefix}title 超过 ${MAX_ITEM_TITLE_LENGTH} 字（当前 ${title.length} 字）`);
    }
    const duplicate = seenTitles.get(title);
    if (duplicate !== undefined) {
      throw new Error(`${prefix}title 与第 ${duplicate} 项重复（${title}）`);
    }
    seenTitles.set(title, i + 1);

    if (typeof record.status !== 'string' || !VALID_ITEM_STATUSES.includes(record.status as ProgressItemStatus)) {
      throw new Error(`${prefix}status 必须是 pending / active / blocked / done 之一`);
    }
    const status = record.status as ProgressItemStatus;

    let total = 1;
    if (record.total !== undefined && record.total !== null) {
      const parsed = readInteger(record.total);
      if (parsed === null || parsed < 1 || parsed > MAX_ITEM_TOTAL) {
        throw new Error(`${prefix}total 必须是 1..${MAX_ITEM_TOTAL} 的整数`);
      }
      total = parsed;
    }

    let done = 0;
    if (record.done !== undefined && record.done !== null) {
      const parsed = readInteger(record.done);
      if (parsed === null || parsed < 0 || parsed > total) {
        throw new Error(`${prefix}done 必须是 0..total（${total}）的整数`);
      }
      done = parsed;
    }

    let weight = 1;
    if (record.weight !== undefined && record.weight !== null) {
      if (typeof record.weight !== 'number' || !Number.isFinite(record.weight)) {
        throw new Error(`${prefix}weight 必须是 0 < weight <= ${MAX_ITEM_WEIGHT} 的有限数`);
      }
      if (record.weight <= 0 || record.weight > MAX_ITEM_WEIGHT) {
        throw new Error(`${prefix}weight 必须是 0 < weight <= ${MAX_ITEM_WEIGHT} 的有限数`);
      }
      weight = Math.round(record.weight * 100) / 100;
    }

    let note: string | null = null;
    if (record.note !== undefined && record.note !== null) {
      if (typeof record.note !== 'string') throw new Error(`${prefix}note 必须是字符串`);
      const trimmedNote = record.note.trim();
      if (trimmedNote.length > MAX_ITEM_NOTE_LENGTH) {
        throw new Error(`${prefix}note 超过 ${MAX_ITEM_NOTE_LENGTH} 字（当前 ${trimmedNote.length} 字）`);
      }
      note = trimmedNote || null;
    }

    if (status === 'pending' && done > 0) {
      throw new Error(`${prefix}pending 项不能有 done（当前 done=${done}），进行中请改用 active`);
    }
    if ((status === 'active' || status === 'blocked') && done === total) {
      throw new Error(`${prefix}${status} 项的 done 不能等于 total（${total}），已完成的项请把 status 改为 done`);
    }
    if (status === 'done') done = total;

    const item: TaskProgressItem = { title, status, done, total, weight };
    if (note !== null) item.note = note;
    items.push(item);
  }

  return items;
}
