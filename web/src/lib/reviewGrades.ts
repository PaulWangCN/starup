// 结构化验收：解析评审产物末尾的逐条结果块（与后端 src/web/reviewCriteria.ts 产出的格式保持一致）。

export interface ReviewGradeView {
  criteriaId: string;
  stepSeq: number;
  stepTitle: string;
  /** 验收标准正文。 */
  criterion: string;
  passed: boolean;
  evidence: string;
}

const BLOCK_START = '\n\n<!--starup-review-grades\n';
const BLOCK_END = '\n-->';

/**
 * 把评审产物文本拆成「人类可读正文」与「逐条验收结果」。
 * 没有结果块（旧数据或解析失败）时正文原样返回、grades 为空，不影响原有展示。
 */
export function splitReviewGrades(content: string): { body: string; grades: ReviewGradeView[] } {
  const text = String(content ?? '');
  const start = text.lastIndexOf(BLOCK_START);
  if (start < 0) return { body: text, grades: [] };
  const end = text.indexOf(BLOCK_END, start + BLOCK_START.length);
  if (end < 0) return { body: text, grades: [] };
  const body = (text.slice(0, start) + text.slice(end + BLOCK_END.length)).trim();
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(text.slice(start + BLOCK_START.length, end));
  } catch {
    return { body, grades: [] };
  }
  if (!Array.isArray(parsed)) return { body, grades: [] };
  const grades: ReviewGradeView[] = [];
  for (const raw of parsed) {
    if (!raw || typeof raw !== 'object') continue;
    const item = raw as Record<string, unknown>;
    const criteriaId = typeof item.criteriaId === 'string' ? item.criteriaId : '';
    if (!criteriaId || typeof item.passed !== 'boolean') continue;
    grades.push({
      criteriaId,
      stepSeq: typeof item.stepSeq === 'number' ? item.stepSeq : 0,
      stepTitle: typeof item.stepTitle === 'string' ? item.stepTitle : '',
      criterion: typeof item.criterion === 'string' ? item.criterion : '',
      passed: item.passed,
      evidence: typeof item.evidence === 'string' ? item.evidence : '',
    });
  }
  return { body, grades };
}

export function gradeCounts(grades: ReviewGradeView[]): { total: number; passed: number; failed: number } {
  const total = grades.length;
  const passed = grades.filter((g) => g.passed).length;
  return { total, passed, failed: total - passed };
}
