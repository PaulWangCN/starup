/**
 * 任务进度清单的自动项与合成（纯模块：不读数据库、不依赖运行态对象）。
 *
 * 总控通过 update_progress 维护自己的清单条目（存 `task_progress_items`，整表替换）；
 * 「只读验证」「交付」两条 auto 项由后端按事实（只读验证记录 / git 交付状态 / 任务阶段）推导后追加，
 * 总控写入不能覆盖（title 与自动项同名会被拒绝，见 `AUTO_PROGRESS_TITLES`）。
 * 清单为空（总控从未调用 update_progress）时不追加自动项：进度继续走 steps / workers / 动画条旧口径。
 */
import type { DeliveryAction, DeliveryStatus, TaskPhase, TaskProgressItem } from './types';
import { isIncompleteVerificationRecord, parseVerificationRecord } from './verificationRecord';

/** 只读验证自动项标题（系统维护，总控不能用它作为自己的条目 title）。 */
export const AUTO_PROGRESS_VERIFY_TITLE = '只读验证';
/** git 交付自动项标题（系统维护，总控不能用它作为自己的条目 title）。 */
export const AUTO_PROGRESS_DELIVERY_TITLE = '交付';
/** 系统自动项标题清单（update_progress 校验与合成去重共用）。 */
export const AUTO_PROGRESS_TITLES: ReadonlyArray<string> = [AUTO_PROGRESS_VERIFY_TITLE, AUTO_PROGRESS_DELIVERY_TITLE];
/** 每条自动项的权重（相对总控条目默认 weight=1 的一半：验证与交付算轻量收尾工作）。 */
export const AUTO_PROGRESS_WEIGHT = 0.5;

const MAX_NOTE_LENGTH = 120;
const MAX_ERROR_LENGTH = 60;

/** 推导自动项所需的原始事实（调用方从存储/运行态取出后传入，便于单测）。 */
export interface ProgressFactsInput {
  phase: TaskPhase;
  /** 只读验证子代理正在运行（进程内运行态；批次场景可省略）。 */
  verifying?: boolean;
  /** 该任务最近一条只读验证产物正文（含历史格式）；无记录传 null/undefined。 */
  reviewContent?: string | null;
  /** 最近一次 git 交付状态；无记录传 null。 */
  delivery?: { status: DeliveryStatus; action?: DeliveryAction | null; error?: string | null } | null;
}

/** 归一后的自动项事实。 */
export interface ProgressFacts {
  phase: TaskPhase;
  verifying: boolean;
  /** 最近一条有效只读验证记录（历史无效记录视为没有记录）。 */
  verification: { passed: boolean; round: number } | null;
  delivery: { status: DeliveryStatus; action: DeliveryAction | null; error: string | null } | null;
}

function clip(text: string, max: number): string {
  const t = String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  return t.length > max ? `${t.slice(0, max)}…` : t;
}

/** 从原始事实推导自动项输入（纯函数）：解析最近一条只读验证记录正文、归一交付状态。 */
export function deriveProgressFacts(input: ProgressFactsInput): ProgressFacts {
  const record = input.reviewContent ? parseVerificationRecord(input.reviewContent) : null;
  const valid = record && !isIncompleteVerificationRecord(record) ? record : null;
  const delivery = input.delivery;
  return {
    phase: input.phase,
    verifying: input.verifying === true,
    verification: valid ? { passed: valid.passed, round: valid.round } : null,
    delivery: delivery
      ? {
          status: delivery.status,
          action: delivery.action ?? null,
          error: delivery.error ? String(delivery.error) : null,
        }
      : null,
  };
}

function autoItem(
  title: string,
  status: TaskProgressItem['status'],
  note: string
): TaskProgressItem {
  return {
    title,
    status,
    done: status === 'done' ? 1 : 0,
    total: 1,
    weight: AUTO_PROGRESS_WEIGHT,
    note: clip(note, MAX_NOTE_LENGTH) || null,
    auto: true,
  };
}

/** 只读验证自动项：已通过 / 正在验证 / 上轮未通过待修复 / 尚未提交。 */
function verificationAutoItem(facts: ProgressFacts): TaskProgressItem {
  const v = facts.verification;
  if (facts.phase === 'awaiting_acceptance' || facts.phase === 'done') {
    return autoItem(AUTO_PROGRESS_VERIFY_TITLE, 'done', v ? `第 ${v.round} 轮验证通过` : '已通过只读验证');
  }
  if (facts.verifying) {
    return autoItem(AUTO_PROGRESS_VERIFY_TITLE, 'active', '只读验证子代理正在复核当前改动');
  }
  if (v?.passed) return autoItem(AUTO_PROGRESS_VERIFY_TITLE, 'done', `第 ${v.round} 轮验证通过`);
  if (v) return autoItem(AUTO_PROGRESS_VERIFY_TITLE, 'active', `第 ${v.round} 轮验证未通过，需要修复后复验`);
  return autoItem(AUTO_PROGRESS_VERIFY_TITLE, 'pending', '尚未提交只读验证');
}

/** git 交付自动项：验收后按需触发（commit / merge / push），失败则阻塞待处理。 */
function deliveryAutoItem(facts: ProgressFacts): TaskProgressItem {
  const d = facts.delivery;
  if (!d || d.status === 'pending') {
    return autoItem(AUTO_PROGRESS_DELIVERY_TITLE, 'pending', '验收后按需执行 commit / merge / push');
  }
  if (d.status === 'done' || d.status === 'skipped') {
    const note =
      d.action === 'merge'
        ? '已合并到基线分支'
        : d.action === 'push'
          ? '已推送到远端'
          : d.action === 'commit'
            ? '已提交到任务分支'
            : '交付已完成';
    return autoItem(AUTO_PROGRESS_DELIVERY_TITLE, 'done', note);
  }
  if (d.status === 'failed') {
    return autoItem(AUTO_PROGRESS_DELIVERY_TITLE, 'blocked', d.error ? `交付失败：${clip(d.error, MAX_ERROR_LENGTH)}` : '交付失败，待处理');
  }
  const activeNote =
    d.status === 'merging'
      ? '正在合并到基线分支'
      : d.status === 'pushing'
        ? '正在推送到远端'
        : d.status === 'resolving'
          ? '正在自动解决合并冲突'
          : '正在提交任务改动';
  return autoItem(AUTO_PROGRESS_DELIVERY_TITLE, 'active', activeNote);
}

/** 按事实构建系统自动项（只读验证 + 交付，固定两条，weight 0.5）。 */
export function buildAutoProgressItems(facts: ProgressFacts): TaskProgressItem[] {
  return [verificationAutoItem(facts), deliveryAutoItem(facts)];
}

/**
 * 归一总控提交的清单条目：剔除带 auto 标记或与系统自动项同名的条目（系统项只由事实推导，不能被写入冒充）。
 * 其它字段保持 parseProgressItems 校验后的原值。
 */
function normalizeManualItems(items: ReadonlyArray<TaskProgressItem> | null | undefined): TaskProgressItem[] {
  if (!Array.isArray(items)) return [];
  const out: TaskProgressItem[] = [];
  const seen = new Set<string>();
  for (const raw of items) {
    if (!raw || typeof raw.title !== 'string') continue;
    const title = raw.title.trim();
    if (!title) continue;
    if (raw.auto === true) continue;
    if (AUTO_PROGRESS_TITLES.includes(title)) continue;
    if (seen.has(title)) continue;
    seen.add(title);
    const item: TaskProgressItem = {
      title,
      status: raw.status,
      done: Number.isFinite(raw.done) ? raw.done : 0,
      total: Number.isFinite(raw.total) && raw.total > 0 ? raw.total : 1,
      weight: Number.isFinite(raw.weight) && raw.weight > 0 ? raw.weight : 1,
    };
    if (raw.note) item.note = raw.note;
    out.push(item);
  }
  return out;
}

/**
 * 合成任务进度清单：总控条目（按提交顺序）+ 系统自动项（只读验证、交付）。
 * 总控清单为空时返回空数组——此时不进 items 口径，进度回退到 steps / workers / 动画条。
 */
export function composeProgressItems(
  manual: ReadonlyArray<TaskProgressItem> | null | undefined,
  facts: ProgressFacts
): TaskProgressItem[] {
  const cleaned = normalizeManualItems(manual);
  if (cleaned.length === 0) return [];
  return [...cleaned, ...buildAutoProgressItems(facts)];
}

/** 单个条目的权重（非法或 ≤0 按 1 计，与 computeTaskProgress 的 items 分支同口径）。 */
function itemWeight(item: TaskProgressItem): number {
  const weight = item.weight;
  return typeof weight === 'number' && Number.isFinite(weight) && weight > 0 ? weight : 1;
}

/** 单个条目的完成度（done 项恒为 1，其余 clamp(done / total, 0, 1)，与 computeTaskProgress 同口径）。 */
function itemFraction(item: TaskProgressItem): number {
  if (item.status === 'done') return 1;
  if (!Number.isFinite(item.total) || item.total <= 0) return 0;
  if (!Number.isFinite(item.done)) return 0;
  return Math.min(1, Math.max(0, item.done / item.total));
}

/**
 * 清单的加权完成度（0–100，一位小数，封顶 99.9）：与 computeTaskProgress 的 items 分支同一口径，
 * 仅用于 update_progress 的返回文案（「当前进度 z%」），不替代进度契约本身。
 */
export function weightedProgressPercent(items: ReadonlyArray<TaskProgressItem>): number {
  if (!items.length) return 0;
  let sum = 0;
  let totalWeight = 0;
  for (const item of items) {
    const w = itemWeight(item);
    totalWeight += w;
    sum += w * itemFraction(item);
  }
  if (totalWeight <= 0) return 0;
  const raw = Math.min(99.9, (sum / totalWeight) * 100);
  return Math.round(raw * 10) / 10;
}

/** 清单里是否还有未完成条目（进度保鲜提醒用：全部 done 时无需提醒更新清单）。 */
export function hasUnfinishedProgressItems(items: ReadonlyArray<TaskProgressItem>): boolean {
  return items.some((item) => item.status !== 'done');
}
