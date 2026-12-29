/**
 * 历史逐条评审结果块兼容：生产已退役结构化评审流程，但历史产物/报告/事件里仍可能带有
 * `starup-review-grades` 块，后端与前端必须继续无损失地拆出正文与逐条结果。
 */
import { splitReviewGradesBlock, stripReviewGradesBlock, type GradedCriterion } from '../reviewCriteria';

const BODY =
  '验收未通过：缺少渲染产物\n\n**未通过条款**：\n- [step-2-c1] b.txt 存在且内容为 B\n  证据：目录中缺少 b.txt';
const GRADES: GradedCriterion[] = [
  { criteriaId: 'step-1-c1', stepSeq: 1, stepTitle: '实现解析', text: 'a.txt 存在且内容为 A', passed: true, evidence: '读取 a.txt = A' },
  { criteriaId: 'step-2-c1', stepSeq: 2, stepTitle: '实现渲染', text: 'b.txt 存在且内容为 B', passed: false, evidence: '目录中缺少 b.txt' },
];
// 冻结的旧格式样本：字段为 criterion（而非 text），与历史写入的块保持一致。
const LEGACY_BLOCK =
  '\n\n<!--starup-review-grades\n' +
  '[{"criteriaId":"step-1-c1","stepSeq":1,"stepTitle":"实现解析","criterion":"a.txt 存在且内容为 A","passed":true,"evidence":"读取 a.txt = A"},' +
  '{"criteriaId":"step-2-c1","stepSeq":2,"stepTitle":"实现渲染","criterion":"b.txt 存在且内容为 B","passed":false,"evidence":"目录中缺少 b.txt"}]\n-->';

test('历史逐条结果块可无损回读：正文与标记分离，strip 只保留正文', () => {
  const content = `${BODY}${LEGACY_BLOCK}`;
  const parsed = splitReviewGradesBlock(content);
  expect(parsed.body).toBe(BODY);
  expect(parsed.grades).toEqual(GRADES);
  expect(stripReviewGradesBlock(content)).toBe(BODY);
});

test('旧数据（无结果块）或块损坏时正文原样保留、grades 为空，不影响原有展示', () => {
  expect(splitReviewGradesBlock(BODY)).toEqual({ body: BODY, grades: [] });
  expect(splitReviewGradesBlock(`${BODY}\n\n<!--starup-review-grades\n{not json}\n-->`)).toEqual({ body: BODY, grades: [] });
  expect(splitReviewGradesBlock(`${BODY}\n\n<!--starup-review-grades\n[]\n-->`)).toEqual({ body: BODY, grades: [] });
  // 缺 criteriaId 或 passed 非布尔的条目被跳过，其余条目保留
  const partial = `${BODY}\n\n<!--starup-review-grades\n[{"criteriaId":"","passed":true},{"criteriaId":"x","passed":"yes"},{"criteriaId":"ok","passed":true}]\n-->`;
  expect(splitReviewGradesBlock(partial).grades).toEqual([
    { criteriaId: 'ok', stepSeq: 0, stepTitle: '', text: '', passed: true, evidence: '' },
  ]);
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

describe('前端逐条结果解析（web/src/lib/reviewGrades.ts）与历史结果块互通', () => {
  test('前端把历史结果块拆成「正文 + 逐条结果」，通过/未通过计数正确', () => {
    const content = `${BODY}${LEGACY_BLOCK}`;
    const parsed = reviewGradesView.splitReviewGrades(content);
    expect(parsed.body).toBe(BODY);
    expect(parsed.grades).toEqual(
      GRADES.map((g) => ({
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

  test('旧数据（无结果块）或块损坏时正文原样保留、grades 为空', () => {
    expect(reviewGradesView.splitReviewGrades('验收通过：只有正文')).toEqual({ body: '验收通过：只有正文', grades: [] });
    const parsed = reviewGradesView.splitReviewGrades('验收通过：正文\n\n<!--starup-review-grades\n{oops}\n-->');
    expect(parsed.grades).toEqual([]);
    expect(parsed.body).toBe('验收通过：正文');
    expect(reviewGradesView.gradeCounts([])).toEqual({ total: 0, passed: 0, failed: 0 });
  });
});
