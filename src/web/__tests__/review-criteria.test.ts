/**
 * 结构化验收纯逻辑单测：条款编号、prompt 渲染、逐条 grades 校验与重算、未过条款文本、产物结果块编解码。
 * 不启动服务、不调用模型。
 */
import {
  DEFAULT_REVIEW_CRITERION,
  buildReviewCriteria,
  formatFailedCriteria,
  formatReviewCriteriaForPrompt,
  serializeReviewGradesBlock,
  splitReviewGradesBlock,
  stripReviewGradesBlock,
  summarizeGrades,
  validateReviewGrades,
  type GradedCriterion,
  type ReviewCriterion,
} from '../reviewCriteria';

const steps = [
  { seq: 1, title: '实现解析', acceptance: ['a.txt 存在且内容为 A', ' '] },
  { seq: 2, title: '实现渲染', acceptance: [] },
  { seq: 3, title: '集成汇总', acceptance: ['  交付说明完整  ', 'b.txt 存在且内容为 B'] },
];

describe('buildReviewCriteria：稳定编号与默认条款', () => {
  test('每条验收标准一个条款，编号为 step-<seq>-c<index>（1 起始）；空验收标准回退 c1 默认条款', () => {
    const criteria = buildReviewCriteria(steps);
    expect(criteria.map((c) => c.criteriaId)).toEqual(['step-1-c1', 'step-2-c1', 'step-3-c1', 'step-3-c2']);
    expect(criteria[0]).toMatchObject({ criteriaId: 'step-1-c1', stepSeq: 1, stepTitle: '实现解析', text: 'a.txt 存在且内容为 A' });
    expect(criteria[1]).toMatchObject({ criteriaId: 'step-2-c1', stepSeq: 2, text: DEFAULT_REVIEW_CRITERION });
    expect(criteria[2]).toMatchObject({ criteriaId: 'step-3-c1', text: '交付说明完整' });
    expect(criteria[3]).toMatchObject({ criteriaId: 'step-3-c2', text: 'b.txt 存在且内容为 B' });
  });

  test('按步骤序号排序（输入乱序时仍稳定），无步骤时返回空数组', () => {
    const criteria = buildReviewCriteria([
      { seq: 2, title: '后', acceptance: ['后一步'] },
      { seq: 1, title: '前', acceptance: ['前一步'] },
    ]);
    expect(criteria.map((c) => c.criteriaId)).toEqual(['step-1-c1', 'step-2-c1']);
    expect(buildReviewCriteria([])).toEqual([]);
  });

  test('prompt 渲染按步骤分组，逐条带稳定编号', () => {
    const text = formatReviewCriteriaForPrompt(buildReviewCriteria(steps));
    expect(text).toContain('步骤 1「实现解析」：\n- step-1-c1：a.txt 存在且内容为 A');
    expect(text).toContain('步骤 2「实现渲染」：\n- step-2-c1：' + DEFAULT_REVIEW_CRITERION);
    expect(text).toContain('- step-3-c1：交付说明完整\n- step-3-c2：b.txt 存在且内容为 B');
    expect(formatReviewCriteriaForPrompt([])).toBe('');
  });
});

describe('validateReviewGrades：逐条校验与总体重算', () => {
  const criteria: ReviewCriterion[] = buildReviewCriteria(steps);
  const allPass = [
    { criteriaId: 'step-1-c1', passed: true, evidence: '读取 a.txt 内容为 A' },
    { criteriaId: 'step-2-c1', passed: true, evidence: '运行渲染命令输出正常' },
    { criteriaId: 'step-3-c1', passed: true, evidence: '交付说明完整' },
    { criteriaId: 'step-3-c2', passed: true, evidence: '读取 b.txt 内容为 B' },
  ];

  test('全部通过且提交 passed=true：通过，并按条款顺序返回逐条结果', () => {
    const res = validateReviewGrades(criteria, [...allPass].reverse(), true);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.passed).toBe(true);
    expect(res.grades.map((g) => g.criteriaId)).toEqual(['step-1-c1', 'step-2-c1', 'step-3-c1', 'step-3-c2']);
    expect(res.grades[0].text).toBe('a.txt 存在且内容为 A');
    expect(res.grades[3].evidence).toBe('读取 b.txt 内容为 B');
  });

  test('存在未通过条款且提交 passed=false：重算为未通过', () => {
    const grades = allPass.map((g, i) => (i === 1 ? { ...g, passed: false, evidence: '渲染命令无输出' } : g));
    const res = validateReviewGrades(criteria, grades, false);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.passed).toBe(false);
    expect(res.grades[1]).toMatchObject({ criteriaId: 'step-2-c1', passed: false, evidence: '渲染命令无输出' });
  });

  test('grades 缺失或为空数组被拒', () => {
    for (const raw of [undefined, null, [], 'oops']) {
      const res = validateReviewGrades(criteria, raw, true);
      expect(res.ok).toBe(false);
      if (res.ok) return;
      expect(res.error).toContain('grades');
      expect(res.error).toMatch(/缺失|必须是数组/);
    }
  });

  test('缺失条款被拒（不能默认通过）', () => {
    const res = validateReviewGrades(criteria, allPass.slice(0, 3), true);
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error).toContain('缺少');
    expect(res.error).toContain('step-3-c2');
  });

  test('重复 criteriaId 被拒', () => {
    const res = validateReviewGrades(criteria, [...allPass, allPass[0]], true);
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error).toContain('重复');
    expect(res.error).toContain('step-1-c1');
  });

  test('未知/多余的 criteriaId 被拒', () => {
    const res = validateReviewGrades(
      criteria,
      [...allPass, { criteriaId: 'step-9-c1', passed: true, evidence: '自造编号' }],
      true
    );
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error).toContain('未知或多余');
    expect(res.error).toContain('step-9-c1');
  });

  test('非布尔 passed 被拒（字符串/数字/undefined 都不行）', () => {
    for (const badPassed of ['true', 1, undefined, null]) {
      const grades = allPass.map((g, i) => (i === 0 ? { ...g, passed: badPassed } : g));
      const res = validateReviewGrades(criteria, grades, true);
      expect(res.ok).toBe(false);
      if (res.ok) return;
      expect(res.error).toContain('passed 必须是 true 或 false');
      expect(res.error).toContain('step-1-c1');
    }
    const totalRes = validateReviewGrades(criteria, allPass, 'true');
    expect(totalRes.ok).toBe(false);
    if (!totalRes.ok) expect(totalRes.error).toContain('passed 必须是 true 或 false');
  });

  test('evidence 缺失、空白或非字符串被拒', () => {
    for (const badEvidence of [undefined, '', '   ', 123, null]) {
      const grades = allPass.map((g, i) => (i === 2 ? { ...g, evidence: badEvidence } : g));
      const res = validateReviewGrades(criteria, grades, true);
      expect(res.ok).toBe(false);
      if (res.ok) return;
      expect(res.error).toContain('缺少 evidence');
      expect(res.error).toContain('step-3-c1');
    }
  });

  test('grade 不是对象时被拒', () => {
    const res = validateReviewGrades(criteria, [...allPass.slice(0, 3), 'step-3-c2'], true);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain('格式不正确');
  });

  test('提交 passed 与逐条重算不一致时被拒并提示修正（两个方向）', () => {
    const failedOne = allPass.map((g, i) => (i === 0 ? { ...g, passed: false } : g));
    const res1 = validateReviewGrades(criteria, failedOne, true);
    expect(res1.ok).toBe(false);
    if (!res1.ok) {
      expect(res1.error).toContain('不一致');
      expect(res1.error).toContain('step-1-c1');
      expect(res1.error).toContain('passed 应为 false');
    }
    const res2 = validateReviewGrades(criteria, allPass, false);
    expect(res2.ok).toBe(false);
    if (!res2.ok) {
      expect(res2.error).toContain('不一致');
      expect(res2.error).toContain('passed 应为 true');
    }
  });

  test('evidence 超长截断而不是拒绝', () => {
    const long = allPass.map((g, i) => (i === 0 ? { ...g, evidence: '证'.repeat(2000) } : g));
    const res = validateReviewGrades(criteria, long, true);
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.grades[0].evidence.length).toBe(800);
  });

  test('没有可评分条款（无步骤）时接受空 grades 并沿用提交的 passed', () => {
    expect(validateReviewGrades([], [], false)).toMatchObject({ ok: true, passed: false });
    expect(validateReviewGrades([], undefined, true)).toMatchObject({ ok: true, passed: true });
    const bad = validateReviewGrades([], [{ criteriaId: 'step-1-c1', passed: true, evidence: 'x' }], true);
    expect(bad.ok).toBe(false);
  });
});

describe('未过条款文本 / 摘要 / 产物结果块', () => {
  const grades: GradedCriterion[] = [
    { criteriaId: 'step-1-c1', stepSeq: 1, stepTitle: '实现解析', text: 'a.txt 存在且内容为 A', passed: true, evidence: '读取 a.txt = A' },
    { criteriaId: 'step-2-c1', stepSeq: 2, stepTitle: '实现渲染', text: 'b.txt 存在且内容为 B', passed: false, evidence: '目录中缺少 b.txt' },
  ];

  test('formatFailedCriteria 只列未通过条款并附带证据；全部通过时为空串', () => {
    const text = formatFailedCriteria(grades);
    expect(text).toContain('**未通过条款**');
    expect(text).toContain('- [step-2-c1] b.txt 存在且内容为 B');
    expect(text).toContain('证据：目录中缺少 b.txt');
    expect(text).not.toContain('step-1-c1');
    expect(formatFailedCriteria([grades[0]])).toBe('');
  });

  test('summarizeGrades 给出通过与未通过编号', () => {
    expect(summarizeGrades(grades)).toBe('逐条验收通过 1/2 条；未通过：step-2-c1');
    expect(summarizeGrades([grades[0]])).toBe('逐条验收 1/1 条通过');
    expect(summarizeGrades([])).toBe('无逐条验收条款');
  });

  test('逐条结果块可无损回读，正文不含标记；损坏或缺块时退回原文', () => {
    const body = '验收未通过：缺少渲染产物\n\n**未通过条款**：\n- [step-2-c1] b.txt 存在且内容为 B\n  证据：目录中缺少 b.txt';
    const content = `${body}${serializeReviewGradesBlock(grades)}`;
    const parsed = splitReviewGradesBlock(content);
    expect(parsed.body).toBe(body);
    expect(parsed.grades).toEqual(grades);
    expect(stripReviewGradesBlock(content)).toBe(body);

    // 旧数据（没有结果块）
    expect(splitReviewGradesBlock(body)).toEqual({ body, grades: [] });
    // 块内容损坏：正文仍可读，grades 为空
    const broken = `${body}\n\n<!--starup-review-grades\n{not json}\n-->`;
    const parsedBroken = splitReviewGradesBlock(broken);
    expect(parsedBroken.grades).toEqual([]);
    expect(parsedBroken.body).toBe(body);
    // 无 grades 时不产生结果块
    expect(serializeReviewGradesBlock([])).toBe('');
  });
});

// ---------------------------------------------------------- 前端逐条展示解析

interface ReviewGradesView {
  criteriaId: string;
  stepSeq: number;
  stepTitle: string;
  criterion: string;
  passed: boolean;
  evidence: string;
}

interface ReviewGradesViewModule {
  splitReviewGrades(content: string): { body: string; grades: ReviewGradesView[] };
  gradeCounts(grades: Array<{ passed: boolean }>): { total: number; passed: number; failed: number };
}

// 被测模块在前端目录（web/src/lib/reviewGrades.ts）。这里用 require 按运行时加载，
// 不写顶层 import：后端 tsc 编译（rootDir=src）不会把前端文件拉进编译图。
const reviewGradesView = require('../../../web/src/lib/reviewGrades') as ReviewGradesViewModule;

describe('前端逐条结果解析（web/src/lib/reviewGrades.ts）与后端结果块互通', () => {
  const grades: GradedCriterion[] = [
    { criteriaId: 'step-1-c1', stepSeq: 1, stepTitle: '实现解析', text: 'a.txt 存在且内容为 A', passed: true, evidence: '读取 a.txt = A' },
    { criteriaId: 'step-2-c1', stepSeq: 2, stepTitle: '实现渲染', text: 'b.txt 存在且内容为 B', passed: false, evidence: '目录中缺少 b.txt' },
  ];

  test('后端写出的结果块可被前端拆成「正文 + 逐条结果」，通过/未通过计数正确', () => {
    const body = '验收未通过：缺少渲染产物\n\n**未通过条款**：\n- [step-2-c1] b.txt 存在且内容为 B\n  证据：目录中缺少 b.txt';
    const content = `${body}${serializeReviewGradesBlock(grades)}`;
    const parsed = reviewGradesView.splitReviewGrades(content);
    expect(parsed.body).toBe(body);
    expect(parsed.grades).toEqual(
      grades.map((g) => ({
        criteriaId: g.criteriaId,
        stepSeq: g.stepSeq,
        stepTitle: g.stepTitle,
        criterion: g.text,
        passed: g.passed,
        evidence: g.evidence,
      }))
    );
    expect(reviewGradesView.gradeCounts(parsed.grades)).toEqual({ total: 2, passed: 1, failed: 1 });
  });

  test('旧数据（无结果块）或块损坏时正文原样保留、grades 为空，不影响原有展示', () => {
    expect(reviewGradesView.splitReviewGrades('验收通过：只有正文')).toEqual({ body: '验收通过：只有正文', grades: [] });
    const broken = '验收通过：正文\n\n<!--starup-review-grades\n{oops}\n-->';
    const parsed = reviewGradesView.splitReviewGrades(broken);
    expect(parsed.grades).toEqual([]);
    expect(parsed.body).toBe('验收通过：正文');
    expect(reviewGradesView.gradeCounts([])).toEqual({ total: 0, passed: 0, failed: 0 });
  });
});
