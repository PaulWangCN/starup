/**
 * 进度条展示纯逻辑契约测试（前端 web/src/lib/taskProgressView.ts）。
 * 覆盖：百分比一位小数格式化、四段分段视图/标题截断、可用分段判定、aria 文本。
 * 被测模块在前端目录，按运行时 require 加载，不写顶层 import。
 */
export {};

interface TaskProgressParts {
  done: { fraction: number; leaves: number; titles: string[] };
  active: { fraction: number; leaves: number; titles: string[] };
  pending: { fraction: number; leaves: number; titles: string[] };
  blocked: { fraction: number; leaves: number; titles: string[] };
}
interface TaskProgress {
  percent: number | null;
  visible: boolean;
  indeterminate: boolean;
  completed: number;
  total: number;
  source: 'items' | 'steps' | 'workers' | 'phase' | 'none';
  label: string | null;
  parts?: TaskProgressParts | null;
}

interface ProgressViewModule {
  PROGRESS_PART_ORDER: string[];
  MAX_PROGRESS_PART_TITLES: number;
  progressPercentNumber(value: number | null | undefined): number | null;
  formatProgressPercent(value: number | null | undefined): string | null;
  formatPartPercent(fraction: number): string;
  progressPartViews(progress: TaskProgress | null | undefined): Array<{
    status: string;
    label: string;
    fraction: number;
    percentText: string;
    leaves: number;
    titles: string[];
    titlesTruncated: boolean;
    line: string;
    visible: boolean;
  }>;
  progressPartRows(progress: TaskProgress | null | undefined): Array<{ status: string; line: string }>;
  hasUsableParts(progress: TaskProgress | null | undefined): boolean;
  progressAriaValueText(progress: TaskProgress | null | undefined): string;
}

const {
  PROGRESS_PART_ORDER,
  MAX_PROGRESS_PART_TITLES,
  progressPercentNumber,
  formatProgressPercent,
  formatPartPercent,
  progressPartViews,
  progressPartRows,
  hasUsableParts,
  progressAriaValueText,
} = require('../../../web/src/lib/taskProgressView') as ProgressViewModule;

function itemsProgress(over: Partial<TaskProgress> = {}): TaskProgress {
  return {
    percent: 87.5,
    visible: true,
    indeterminate: false,
    completed: 3,
    total: 4,
    source: 'items',
    label: '任务 3/4 已完成',
    parts: {
      done: { fraction: 0.875, leaves: 3, titles: ['搭契约', '写算法', '接后端'] },
      active: { fraction: 0.125, leaves: 1, titles: ['做前端'] },
      pending: { fraction: 0, leaves: 0, titles: [] },
      blocked: { fraction: 0, leaves: 0, titles: [] },
    },
    ...over,
  };
}

describe('进度百分比格式化（一位小数）', () => {
  test('整数不带 .0，小数保留一位', () => {
    expect(formatProgressPercent(87.5)).toBe('87.5%');
    expect(formatProgressPercent(99.9)).toBe('99.9%');
    expect(formatProgressPercent(100)).toBe('100%');
    expect(formatProgressPercent(0)).toBe('0%');
    expect(formatProgressPercent(87.54)).toBe('87.5%');
  });

  test('越界收敛、非法值返回 null', () => {
    expect(formatProgressPercent(-5)).toBe('0%');
    expect(formatProgressPercent(120)).toBe('100%');
    expect(formatProgressPercent(null)).toBeNull();
    expect(formatProgressPercent(undefined)).toBeNull();
    expect(formatProgressPercent(Number.NaN)).toBeNull();
    expect(progressPercentNumber(87.54)).toBe(87.5);
  });

  test('分段占比格式化', () => {
    expect(formatPartPercent(0.875)).toBe('87.5%');
    expect(formatPartPercent(0.125)).toBe('12.5%');
    expect(formatPartPercent(1 / 3)).toBe('33.3%');
    expect(formatPartPercent(1)).toBe('100%');
    expect(formatPartPercent(0)).toBe('0%');
  });
});

describe('四段分段视图', () => {
  test('顺序 done→active→blocked→pending，行文案含项数与百分比', () => {
    expect(PROGRESS_PART_ORDER).toEqual(['done', 'active', 'blocked', 'pending']);
    const views = progressPartViews(itemsProgress());
    expect(views.map((v) => v.status)).toEqual(['done', 'active', 'blocked', 'pending']);
    expect(views[0].line).toBe('已完成 3 项 · 87.5%');
    expect(views[1].line).toBe('进行中 1 项 · 12.5%');
    expect(views[1].visible).toBe(true);
    expect(views[2].visible).toBe(false);
    expect(views[3].visible).toBe(false);
    const rows = progressPartRows(itemsProgress());
    expect(rows.map((r) => r.status)).toEqual(['done', 'active']);
  });

  test('标题最多 6 条并标记截断', () => {
    const titles = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];
    const views = progressPartViews(
      itemsProgress({
        parts: {
          done: { fraction: 0.5, leaves: 8, titles },
          active: { fraction: 0.5, leaves: 1, titles: ['x'] },
          pending: { fraction: 0, leaves: 0, titles: [] },
          blocked: { fraction: 0, leaves: 0, titles: [] },
        },
      }),
    );
    expect(views[0].titles).toHaveLength(MAX_PROGRESS_PART_TITLES);
    expect(views[0].titlesTruncated).toBe(true);
    expect(views[0].titles[0]).toBe('a');
    expect(views[1].titlesTruncated).toBe(false);
  });

  test('hasUsableParts：有 parts 且存在非零占比才可用', () => {
    expect(hasUsableParts(itemsProgress())).toBe(true);
    expect(hasUsableParts(itemsProgress({ parts: null }))).toBe(false);
    expect(hasUsableParts(null)).toBe(false);
    expect(
      hasUsableParts(
        itemsProgress({
          parts: {
            done: { fraction: 0, leaves: 0, titles: [] },
            active: { fraction: 0, leaves: 0, titles: [] },
            pending: { fraction: 0, leaves: 0, titles: [] },
            blocked: { fraction: 0, leaves: 0, titles: [] },
          },
        }),
      ),
    ).toBe(false);
  });

  test('aria-valuetext：不确定态 / 分段明细 / 百分比回退', () => {
    expect(progressAriaValueText({ ...itemsProgress(), indeterminate: true, percent: null })).toBe('进行中');
    const text = progressAriaValueText(itemsProgress());
    expect(text).toContain('已完成 3 项 · 87.5%');
    expect(text).toContain('进行中 1 项 · 12.5%');
    expect(text).toContain('做前端');
    const fallback = itemsProgress({ source: 'workers', percent: 42, parts: null, label: '子代理 2/5 已完成' });
    expect(progressAriaValueText(fallback)).toBe('42%');
    expect(progressAriaValueText(null)).toBe('');
  });
});
