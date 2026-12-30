// 验收卡片「未解决项」勾选与「处理未解决」指令拼接（纯逻辑）。
// 验收卡片（TaskPage）与验证记录视图（VerificationRecordView）共用这里的 key 生成，
// 保证复选框勾选的 key 与拼接指令时读取的 key 一致。

import type { VerificationFinding, VerificationRecord } from '../types';
import { compactEvidence, findingDispositionLabel, findingSeverityLabel } from './verification';

/** 「处理未解决」指令的开头说明：总控会把它当作【验收阶段反馈】继续执行并重新提交验收。 */
export const UNRESOLVED_INSTRUCTION_HEADER =
  '请继续处理以下未解决的验证问题：请逐项修复（若确实不应修改，请说明理由），完成后重新提交验收。';

/** 旧格式（无结构化验证记录，仅文本问题列表）的 key 前缀。 */
export const LEGACY_ISSUE_KEY_PREFIX = 'legacy:';

/** 指令里证据 / 建议的截断长度。 */
export const INSTRUCTION_EVIDENCE_MAX = 300;
export const INSTRUCTION_SUGGESTION_MAX = 240;

/**
 * 指令文本的安全总长上限：后端 continueFromAwaitingAcceptance 会 cleanText(content, 8000) 截断对话消息，
 * 这里留足余量给后端前后的包裹文本（【验收阶段反馈】引导语与处理要求），保证勾选内容不会被服务端截断。
 */
export const INSTRUCTION_MAX_CHARS = 6000;

/** 单条 finding 的标题 / 位置 / id 的截断长度：避免单条自身撑爆总预算。 */
export const INSTRUCTION_TITLE_MAX = 200;
export const INSTRUCTION_LOCATION_MAX = 200;
export const INSTRUCTION_ID_MAX = 60;

/** 旧格式单条问题文本的最大长度（超长时先用 compactEvidence 压到该长度，再参与总预算）。 */
export const LEGACY_ISSUE_MAX = 400;

export interface SelectableFinding {
  key: string;
  finding: VerificationFinding;
}

function baseFindingKey(f: VerificationFinding, index: number): string {
  const id = String(f.id ?? '').trim();
  if (id) return `finding:${id}`;
  const file = f.file || '-';
  const line = f.line > 0 ? f.line : 0;
  return `finding:${f.severity}:${file}:${line}:${f.title || ''}#${index}`;
}

/**
 * 生成与 findings 数组一一对应的稳定 key：优先用 finding.id，缺失时按字段 + 下标兜底。
 * 重复 key 追加 `#n` 保证唯一。
 */
export function findingKeys(findings: ReadonlyArray<VerificationFinding>): string[] {
  const seen = new Map<string, number>();
  return findings.map((f, i) => {
    const base = baseFindingKey(f, i);
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    return n === 0 ? base : `${base}#${n}`;
  });
}

/**
 * 验收卡片里可勾选下发的 findings：所有 disposition === 'open' 的项
 * （含 important 未解决与 nit / pre-existing 提示项）；fixed / disputed 不可勾选。
 */
export function selectableFindings(record: VerificationRecord): SelectableFinding[] {
  const keys = findingKeys(record.findings);
  const out: SelectableFinding[] = [];
  record.findings.forEach((f, i) => {
    if (f.disposition === 'open') out.push({ key: keys[i], finding: f });
  });
  return out;
}

/** 默认全选集合。 */
export function allSelected(keys: Iterable<string>): Set<string> {
  return new Set(keys);
}

/** 切换单个 key 的勾选状态，返回新集合（不修改入参）。 */
export function toggleSelection(selected: ReadonlySet<string>, key: string): Set<string> {
  const next = new Set(selected);
  if (next.has(key)) next.delete(key);
  else next.add(key);
  return next;
}

/** 旧格式 issues 的稳定 key。 */
export function legacyIssueKey(index: number): string {
  return `${LEGACY_ISSUE_KEY_PREFIX}${index}`;
}

/** 旧格式 issues 的全部 key（默认全选集合用）。 */
export function legacyIssueKeys(issues: ReadonlyArray<string>): string[] {
  return issues.map((_, i) => legacyIssueKey(i));
}

/** 按 record 中的原始顺序取出已勾选的 findings。 */
export function selectedFindings(
  record: VerificationRecord,
  selected: ReadonlySet<string>,
): VerificationFinding[] {
  return selectableFindings(record)
    .filter((item) => selected.has(item.key))
    .map((item) => item.finding);
}

/** 按原始顺序取出已勾选的旧格式 issue 文本。 */
export function selectedLegacyIssues(issues: ReadonlyArray<string>, selected: ReadonlySet<string>): string[] {
  return issues.filter((_, i) => selected.has(legacyIssueKey(i)));
}

/** 单条 finding 的指令条目：严重度/状态 + 标题 + 位置 + 证据 + 建议。 */
export function formatFindingInstruction(f: VerificationFinding, index: number): string {
  // 标题 / 位置 / id 也做单条长度压缩：单条 entry 有界（≈1k 字符），任何输入都能凑进总预算且不会挤掉其它条目。
  const loc = compactEvidence(
    `${f.file || '（未指明文件）'}${f.line > 0 ? `:${f.line}` : ''}`,
    INSTRUCTION_LOCATION_MAX,
  );
  const id = f.id ? compactEvidence(f.id, INSTRUCTION_ID_MAX) : '';
  const title = compactEvidence(f.title || '（未填写问题标题）', INSTRUCTION_TITLE_MAX);
  const status = findingDispositionLabel(f.disposition);
  const severity = findingSeverityLabel(f.severity);
  const lines = [`${index + 1}. [${severity} · ${status}] ${title}`];
  lines.push(`   位置：${loc}${id ? `（${id}）` : ''}`);
  if (f.evidence) lines.push(`   证据：${compactEvidence(f.evidence, INSTRUCTION_EVIDENCE_MAX)}`);
  if (f.suggestion) lines.push(`   建议：${compactEvidence(f.suggestion, INSTRUCTION_SUGGESTION_MAX)}`);
  return lines.join('\n');
}

/**
 * 因总长上限未全部列出时的末尾说明（说明文字本身也计入 INSTRUCTION_MAX_CHARS）。
 * 返回以空行开头的完整说明块。
 */
export function unresolvedTruncationNote(omitted: number): string {
  return `\n\n（另有 ${omitted} 项因长度限制未列出，请优先处理以上条目）`;
}

/** 指令头部：全部列出时保持原格式；部分列出时同时标注总数与已列出条数。 */
function instructionHead(total: number, listed: number): string {
  return listed >= total
    ? `${UNRESOLVED_INSTRUCTION_HEADER}\n\n共 ${total} 项：\n`
    : `${UNRESOLVED_INSTRUCTION_HEADER}\n\n共 ${total} 项，以下列出 ${listed} 项：\n`;
}

/**
 * 把已格式化的条目按顺序拼进 INSTRUCTION_MAX_CHARS 的预算内：
 * - 全部放得下：保持原有输出（「共 N 项：」+ 全部条目）；
 * - 放不下：只收录能放下的前缀条目（不在某条中间截断），并在末尾追加截断说明，
 *   头部改写为「共 N 项，以下列出 M 项：」；说明文字本身也计入上限。
 * 单条自身超长由调用方先做单条压缩（findings 压缩标题/位置/证据/建议，旧格式 issue 压到 LEGACY_ISSUE_MAX）。
 */
function buildBudgetedInstruction(items: ReadonlyArray<string>): string {
  const total = items.length;
  if (total === 0) return '';
  const bodyLenAll = items.reduce((n, s) => n + s.length, 0) + 2 * (total - 1);
  if (instructionHead(total, total).length + bodyLenAll <= INSTRUCTION_MAX_CHARS) {
    return `${instructionHead(total, total)}${items.join('\n\n')}`;
  }
  // 逐条累加，取能放下的最大前缀条数；长度随条数单调增加，一旦放不下即可停止。
  let bestListed = 0;
  let bodyLen = 0;
  for (let listed = 1; listed <= total; listed += 1) {
    bodyLen += items[listed - 1].length + (listed === 1 ? 0 : 2);
    const len =
      instructionHead(total, listed).length + bodyLen + unresolvedTruncationNote(total - listed).length;
    if (len <= INSTRUCTION_MAX_CHARS) bestListed = listed;
    else break;
  }
  const body = bestListed > 0 ? items.slice(0, bestListed).join('\n\n') : '';
  return `${instructionHead(total, bestListed)}${body}${unresolvedTruncationNote(total - bestListed)}`;
}

/** 把勾选的 findings 拼成一条下发给总控的指令文本；空列表返回空串。结果总长 ≤ INSTRUCTION_MAX_CHARS。 */
export function buildFindingsInstruction(findings: ReadonlyArray<VerificationFinding>): string {
  if (findings.length === 0) return '';
  return buildBudgetedInstruction(findings.map((f, i) => formatFindingInstruction(f, i)));
}

/** 旧格式单条问题文本的单条压缩：短文本原样保留，超长时用 compactEvidence 压到 LEGACY_ISSUE_MAX。 */
function clampLegacyIssue(issue: string): string {
  return issue.length > LEGACY_ISSUE_MAX ? compactEvidence(issue, LEGACY_ISSUE_MAX) : issue;
}

/** 把勾选的旧格式 issue 文本拼成一条下发给总控的指令；空列表返回空串。结果总长 ≤ INSTRUCTION_MAX_CHARS。 */
export function buildLegacyIssuesInstruction(issues: ReadonlyArray<string>): string {
  const cleaned = issues.map((s) => String(s ?? '').trim()).filter(Boolean);
  if (cleaned.length === 0) return '';
  return buildBudgetedInstruction(cleaned.map((issue, i) => `${i + 1}. ${clampLegacyIssue(issue)}`));
}
