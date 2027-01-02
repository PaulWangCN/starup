/**
 * 任务进度条展示纯逻辑（组件 / 单测共用）：
 * - 百分比格式化（最多一位小数，整数不带 .0）；
 * - 四段分段（done / active / blocked / pending）的展示行与标题截断；
 * - 无障碍文本（aria-valuetext）。
 *
 * 进度推导只由后端 computeTaskProgress 负责，这里只做展示层格式化，不重算进度。
 */
import type { ProgressItemStatus, TaskProgress, TaskProgressParts } from '../types';

/** 分段在进度条与明细中的展示顺序。 */
export const PROGRESS_PART_ORDER: ReadonlyArray<ProgressItemStatus> = ['done', 'active', 'blocked', 'pending'];

export const PROGRESS_PART_LABELS: Record<ProgressItemStatus, string> = {
  done: '已完成',
  active: '进行中',
  blocked: '已阻塞',
  pending: '待开始',
};

/** 每段明细最多展示的标题条数。 */
export const MAX_PROGRESS_PART_TITLES = 6;

/** 把百分比收敛到 0-100、最多一位小数；缺失或非法值返回 null。 */
export function progressPercentNumber(value: number | null | undefined): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return Math.max(0, Math.min(100, Math.round(value * 10) / 10));
}

/** 百分比文本：整数不带小数（87% / 100%），非整数保留一位（87.5% / 99.9%）。 */
export function formatProgressPercent(value: number | null | undefined): string | null {
  const n = progressPercentNumber(value);
  if (n === null) return null;
  return `${Number.isInteger(n) ? n : n.toFixed(1)}%`;
}

/** 0..1 的占比 → 百分比文本（最多一位小数，整数不带 .0）。 */
export function formatPartPercent(fraction: number): string {
  if (typeof fraction !== 'number' || !Number.isFinite(fraction)) return '0%';
  const pct = Math.max(0, Math.min(100, fraction * 100));
  const rounded = Math.round(pct * 10) / 10;
  return `${Number.isInteger(rounded) ? rounded : rounded.toFixed(1)}%`;
}

export interface ProgressPartView {
  status: ProgressItemStatus;
  label: string;
  /** 该段占比（0..1）。 */
  fraction: number;
  percentText: string;
  leaves: number;
  /** 该段包含的标题（最多 MAX_PROGRESS_PART_TITLES 条）。 */
  titles: string[];
  /** 标题是否被截断（还有更多条未展示）。 */
  titlesTruncated: boolean;
  /** 概览行：`已完成 3 项 · 87.5%`。 */
  line: string;
  /** 该段是否应在进度条 / 明细中显示。 */
  visible: boolean;
}

function clampFraction(fraction: number | undefined): number {
  if (typeof fraction !== 'number' || !Number.isFinite(fraction)) return 0;
  return Math.max(0, Math.min(1, fraction));
}

function partView(status: ProgressItemStatus, parts: TaskProgressParts | null | undefined): ProgressPartView {
  const part = parts?.[status];
  const fraction = clampFraction(part?.fraction);
  const leaves = typeof part?.leaves === 'number' && Number.isFinite(part.leaves) ? Math.max(0, part.leaves) : 0;
  const rawTitles = Array.isArray(part?.titles) ? part.titles : [];
  const titles = rawTitles
    .slice(0, MAX_PROGRESS_PART_TITLES)
    .map((title) => String(title).replace(/\s+/gu, ' ').trim())
    .filter((title) => title.length > 0);
  const titlesTruncated = titles.length < leaves || rawTitles.length > titles.length;
  const percentText = formatPartPercent(fraction);
  const label = PROGRESS_PART_LABELS[status];
  return {
    status,
    label,
    fraction,
    percentText,
    leaves,
    titles,
    titlesTruncated,
    line: `${label} ${leaves} 项 · ${percentText}`,
    visible: fraction > 0 || leaves > 0,
  };
}

/** 四段全部视图（按展示顺序 done → active → blocked → pending）。 */
export function progressPartViews(progress: TaskProgress | null | undefined): ProgressPartView[] {
  const parts = progress?.parts ?? null;
  return PROGRESS_PART_ORDER.map((status) => partView(status, parts));
}

/** 明细里要展示的段（有占比或有条目）。 */
export function progressPartRows(progress: TaskProgress | null | undefined): ProgressPartView[] {
  return progressPartViews(progress).filter((view) => view.visible);
}

/** 是否可使用四段分段条渲染（有 parts 且至少一段有非零占比）。 */
export function hasUsableParts(progress: TaskProgress | null | undefined): boolean {
  if (!progress?.parts) return false;
  return PROGRESS_PART_ORDER.some((status) => clampFraction(progress.parts?.[status]?.fraction) > 0);
}

/** 无障碍文本：不确定态「进行中」；有分段时逐段列出（含标题）；否则百分比文本。 */
export function progressAriaValueText(progress: TaskProgress | null | undefined): string {
  if (!progress) return '';
  const percent = progressPercentNumber(progress.percent);
  if (progress.indeterminate || percent === null) return '进行中';
  if (hasUsableParts(progress)) {
    const rows = progressPartRows(progress);
    if (rows.length > 0) {
      return rows
        .map((row) =>
          row.titles.length > 0
            ? `${row.line}：${row.titles.join('、')}${row.titlesTruncated ? ' 等' : ''}`
            : row.line,
        )
        .join('；');
    }
  }
  return formatProgressPercent(percent) ?? '';
}
