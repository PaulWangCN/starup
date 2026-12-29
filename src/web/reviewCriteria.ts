/**
 * 历史验收结果块解析：旧任务的评审产物末尾可能带有「逐条结果块」。
 * 前端 web/src/lib/reviewGrades.ts 使用同一对标记；此处只做拆块与回读，便于离线单测。
 */

export interface ReviewCriterion {
  /** 稳定编号：step-<seq>-c<index>（1 起始）。 */
  criteriaId: string;
  stepSeq: number;
  stepTitle: string;
  /** 条款正文（验收标准原文；无显式验收标准时为默认条款文本）。 */
  text: string;
}

export interface GradedCriterion extends ReviewCriterion {
  passed: boolean;
  evidence: string;
}

/** 逐条结果块起止标记（写入评审产物文本末尾；前端 web/src/lib/reviewGrades.ts 使用同一对标记）。 */
export const REVIEW_GRADES_BLOCK_START = '\n\n<!--starup-review-grades\n';
export const REVIEW_GRADES_BLOCK_END = '\n-->';

/** 把产物文本拆成「正文」与「逐条结果」；没有结果块或块损坏时正文原样返回、grades 为空。 */
export function splitReviewGradesBlock(content: string): { body: string; grades: GradedCriterion[] } {
  const text = String(content ?? '');
  const start = text.lastIndexOf(REVIEW_GRADES_BLOCK_START);
  if (start < 0) return { body: text, grades: [] };
  const end = text.indexOf(REVIEW_GRADES_BLOCK_END, start + REVIEW_GRADES_BLOCK_START.length);
  if (end < 0) return { body: text, grades: [] };
  const body = (text.slice(0, start) + text.slice(end + REVIEW_GRADES_BLOCK_END.length)).trim();
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(text.slice(start + REVIEW_GRADES_BLOCK_START.length, end));
  } catch {
    return { body, grades: [] };
  }
  if (!Array.isArray(parsed)) return { body, grades: [] };
  const grades: GradedCriterion[] = [];
  for (const raw of parsed) {
    if (!raw || typeof raw !== 'object') continue;
    const item = raw as Record<string, unknown>;
    const criteriaId = typeof item.criteriaId === 'string' ? item.criteriaId : '';
    if (!criteriaId || typeof item.passed !== 'boolean') continue;
    grades.push({
      criteriaId,
      stepSeq: typeof item.stepSeq === 'number' ? item.stepSeq : 0,
      stepTitle: typeof item.stepTitle === 'string' ? item.stepTitle : '',
      text: typeof item.criterion === 'string' ? item.criterion : '',
      passed: item.passed,
      evidence: typeof item.evidence === 'string' ? item.evidence : '',
    });
  }
  return { body, grades };
}

/** 仅取正文（去掉逐条结果块）：用于事件投影、摘要与报告等只需要人类可读文本的场景。 */
export function stripReviewGradesBlock(content: string): string {
  return splitReviewGradesBlock(content).body;
}
