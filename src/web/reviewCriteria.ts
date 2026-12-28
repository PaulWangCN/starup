/**
 * 结构化验收：把「步骤验收标准」变成稳定编号的条款，并校验/重算逐条 grades。
 *
 * - 条款编号稳定且可复现：step-<步骤序号>-c<条款序号>（均从 1 起始）；步骤没有写验收标准时生成默认条款 c1。
 * - report_review 必须对每条条款恰好提交一条 { criteriaId, passed, evidence }，总体 passed 由逐条结果重算。
 * - 前端与报告读取解析同一份「逐条结果块」（见 REVIEW_GRADES_BLOCK_*），此处只做纯逻辑，便于离线单测。
 */

export interface ReviewCriterionStep {
  seq: number;
  title?: string | null;
  acceptance?: string[] | null;
}

export interface ReviewCriterion {
  /** 稳定编号：step-<seq>-c<index>（1 起始）。 */
  criteriaId: string;
  stepSeq: number;
  stepTitle: string;
  /** 条款正文（验收标准原文；无显式验收标准时为默认条款文本）。 */
  text: string;
}

export interface ReviewGradeInput {
  criteriaId: string;
  passed: boolean;
  evidence: string;
}

export interface GradedCriterion extends ReviewCriterion {
  passed: boolean;
  evidence: string;
}

export type ReviewGradeValidation =
  | { ok: true; passed: boolean; grades: GradedCriterion[] }
  | { ok: false; error: string };

/** 步骤没有写验收标准时生成的默认条款（编号固定为 step-<seq>-c1）。 */
export const DEFAULT_REVIEW_CRITERION = '按步骤执行说明完成实现，并给出可复核的验证证据';

/** 逐条结果块起止标记（写入评审产物文本末尾；前端 web/src/lib/reviewGrades.ts 使用同一对标记）。 */
export const REVIEW_GRADES_BLOCK_START = '\n\n<!--starup-review-grades\n';
export const REVIEW_GRADES_BLOCK_END = '\n-->';

/** 单条 evidence 的最长保留长度（超出截断，不拒绝）。 */
const MAX_EVIDENCE_CHARS = 800;
const MAX_CRITERIA_PREVIEW = 12;

/** 稳定条款编号：step-<seq>-c<index>（seq / index 均从 1 起始）。 */
export function reviewCriteriaId(seq: number, index: number): string {
  return `step-${seq}-c${index}`;
}

/**
 * 按步骤生成验收条款：每条验收标准一个条款；acceptance 为空（或全是空白）时回退为单条默认条款 c1。
 * 输出按步骤序号升序，同一步骤内按验收标准原有顺序编号。
 */
export function buildReviewCriteria(steps: ReviewCriterionStep[]): ReviewCriterion[] {
  const ordered = [...(steps ?? [])].sort((a, b) => Number(a.seq) - Number(b.seq));
  const out: ReviewCriterion[] = [];
  for (const step of ordered) {
    const seq = Number(step.seq);
    if (!Number.isFinite(seq) || seq < 1) continue;
    const stepTitle = String(step.title ?? '').trim();
    const items = (Array.isArray(step.acceptance) ? step.acceptance : [])
      .map((x) => (typeof x === 'string' ? x.trim() : ''))
      .filter(Boolean);
    if (items.length === 0) {
      out.push({ criteriaId: reviewCriteriaId(seq, 1), stepSeq: seq, stepTitle, text: DEFAULT_REVIEW_CRITERION });
      continue;
    }
    items.forEach((text, i) => {
      out.push({ criteriaId: reviewCriteriaId(seq, i + 1), stepSeq: seq, stepTitle, text });
    });
  }
  return out;
}

/** 渲染给评审 prompt 的「各步骤验收标准」清单：按步骤分组，每条带稳定编号。 */
export function formatReviewCriteriaForPrompt(criteria: ReviewCriterion[]): string {
  if (!criteria || criteria.length === 0) return '';
  const lines: string[] = [];
  let currentSeq: number | null = null;
  for (const c of criteria) {
    if (c.stepSeq !== currentSeq) {
      currentSeq = c.stepSeq;
      lines.push(`步骤 ${c.stepSeq}「${c.stepTitle || `步骤 ${c.stepSeq}`}」：`);
    }
    lines.push(`- ${c.criteriaId}：${c.text}`);
  }
  return lines.join('\n');
}

function criteriaPreview(criteria: ReviewCriterion[]): string {
  const ids = criteria.slice(0, MAX_CRITERIA_PREVIEW).map((c) => c.criteriaId);
  return criteria.length > MAX_CRITERIA_PREVIEW ? `${ids.join('、')} 等 ${criteria.length} 条` : ids.join('、');
}

/**
 * 校验 report_review 提交的逐条 grades，并据此重算总体 passed：
 * - grades 必须覆盖每条条款且恰好一次：缺失、重复、未知/多余 criteriaId 一律拒绝；
 * - 每条必须是非空字符串 criteriaId + 严格布尔 passed + 非空 evidence；
 * - 重算的总体结论必须与提交的 passed 一致，否则提示修正（不静默覆盖）。
 * 任务没有任何条款（无步骤）时接受空 grades，并沿用提交的 passed。
 */
export function validateReviewGrades(
  criteria: ReviewCriterion[],
  rawGrades: unknown,
  submittedPassed: unknown
): ReviewGradeValidation {
  if (typeof submittedPassed !== 'boolean') {
    return { ok: false, error: 'passed 必须是 true 或 false' };
  }
  const list = criteria ?? [];
  if (list.length === 0) {
    if (rawGrades !== undefined && rawGrades !== null) {
      if (!Array.isArray(rawGrades)) {
        return { ok: false, error: 'grades 必须是数组：每条验收标准对应一条 { criteriaId, passed, evidence }' };
      }
      if (rawGrades.length > 0) {
        return { ok: false, error: '当前任务计划没有可逐条评分的验收标准，grades 必须为空数组或省略' };
      }
    }
    return { ok: true, passed: submittedPassed, grades: [] };
  }
  if (!Array.isArray(rawGrades) || rawGrades.length === 0) {
    return {
      ok: false,
      error: `grades 缺失：必须对每条验收标准编号（${criteriaPreview(list)}）逐条提交 { criteriaId, passed, evidence }`,
    };
  }
  const byId = new Map(list.map((c) => [c.criteriaId, c]));
  const seen = new Map<string, GradedCriterion>();
  for (let i = 0; i < rawGrades.length; i++) {
    const raw = rawGrades[i];
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { ok: false, error: `grades[${i}] 格式不正确：需要 { criteriaId, passed, evidence }` };
    }
    const item = raw as Record<string, unknown>;
    const criteriaId = typeof item.criteriaId === 'string' ? item.criteriaId.trim() : '';
    if (!criteriaId) {
      return {
        ok: false,
        error: `grades[${i}] 缺少 criteriaId：必须使用验收标准编号（如 ${list[0].criteriaId}）`,
      };
    }
    if (seen.has(criteriaId)) {
      return { ok: false, error: `grades 中 criteriaId「${criteriaId}」重复：每条验收标准必须且只能提交一次` };
    }
    const criterion = byId.get(criteriaId);
    if (!criterion) {
      return {
        ok: false,
        error: `grades[${i}] 的 criteriaId「${criteriaId}」未知或多余：只能使用验收标准编号（${criteriaPreview(list)}）`,
      };
    }
    if (typeof item.passed !== 'boolean') {
      return { ok: false, error: `grades「${criteriaId}」的 passed 必须是 true 或 false（不能缺省，也不能用字符串/数字）` };
    }
    const evidence = typeof item.evidence === 'string' ? item.evidence.trim() : '';
    if (!evidence) {
      return {
        ok: false,
        error: `grades「${criteriaId}」缺少 evidence：必须写明核对到的具体证据（文件、命令输出或测试结果）`,
      };
    }
    seen.set(criteriaId, { ...criterion, passed: item.passed, evidence: evidence.slice(0, MAX_EVIDENCE_CHARS) });
  }
  const missing = list.filter((c) => !seen.has(c.criteriaId)).map((c) => c.criteriaId);
  if (missing.length > 0) {
    return {
      ok: false,
      error: `grades 缺少以下验收标准的逐条结论：${missing.join('、')}（缺失条款不能默认通过）`,
    };
  }
  const grades = list.map((c) => seen.get(c.criteriaId)!);
  const passed = grades.every((g) => g.passed);
  if (passed !== submittedPassed) {
    const failedIds = grades.filter((g) => !g.passed).map((g) => g.criteriaId);
    return {
      ok: false,
      error: `提交的 passed=${String(submittedPassed)} 与逐条 grades 重算的总体结论不一致：${
        passed ? '所有条款均通过，总体 passed 应为 true' : `存在未通过条款（${failedIds.join('、')}），总体 passed 应为 false`
      }；请修正后重新提交`,
    };
  }
  return { ok: true, passed, grades };
}

/** 未通过条款与证据的文本块（写入评审产物、事件详情与自动返工反馈）；全部通过时返回空串。 */
export function formatFailedCriteria(grades: GradedCriterion[]): string {
  const failed = (grades ?? []).filter((g) => !g.passed);
  if (failed.length === 0) return '';
  const lines = failed.map((g) => `- [${g.criteriaId}] ${g.text}\n  证据：${g.evidence}`);
  return `**未通过条款**：\n${lines.join('\n')}`;
}

/** 逐条结果的一句话摘要：通过/未通过条数与未通过编号。 */
export function summarizeGrades(grades: GradedCriterion[]): string {
  const total = grades.length;
  const failed = grades.filter((g) => !g.passed);
  if (total === 0) return '无逐条验收条款';
  if (failed.length === 0) return `逐条验收 ${total}/${total} 条通过`;
  return `逐条验收通过 ${total - failed.length}/${total} 条；未通过：${failed.map((g) => g.criteriaId).join('、')}`;
}

/** 把逐条结果序列化为可回读的产物块（追加在评审产物文本末尾，避免被正文截断）。 */
export function serializeReviewGradesBlock(grades: GradedCriterion[]): string {
  const list = grades ?? [];
  if (list.length === 0) return '';
  const payload = list.map((g) => ({
    criteriaId: g.criteriaId,
    stepSeq: g.stepSeq,
    stepTitle: g.stepTitle,
    criterion: g.text,
    passed: g.passed,
    evidence: g.evidence,
  }));
  return `${REVIEW_GRADES_BLOCK_START}${JSON.stringify(payload)}${REVIEW_GRADES_BLOCK_END}`;
}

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
