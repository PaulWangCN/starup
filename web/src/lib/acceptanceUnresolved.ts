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
  const loc = `${f.file || '（未指明文件）'}${f.line > 0 ? `:${f.line}` : ''}`;
  const status = findingDispositionLabel(f.disposition);
  const severity = findingSeverityLabel(f.severity);
  const lines = [`${index + 1}. [${severity} · ${status}] ${f.title || '（未填写问题标题）'}`];
  lines.push(`   位置：${loc}${f.id ? `（${f.id}）` : ''}`);
  if (f.evidence) lines.push(`   证据：${compactEvidence(f.evidence, INSTRUCTION_EVIDENCE_MAX)}`);
  if (f.suggestion) lines.push(`   建议：${compactEvidence(f.suggestion, INSTRUCTION_SUGGESTION_MAX)}`);
  return lines.join('\n');
}

/** 把勾选的 findings 拼成一条下发给总控的指令文本；空列表返回空串。 */
export function buildFindingsInstruction(findings: ReadonlyArray<VerificationFinding>): string {
  if (findings.length === 0) return '';
  const items = findings.map((f, i) => formatFindingInstruction(f, i));
  return `${UNRESOLVED_INSTRUCTION_HEADER}\n\n共 ${findings.length} 项：\n${items.join('\n\n')}`;
}

/** 把勾选的旧格式 issue 文本拼成一条下发给总控的指令；空列表返回空串。 */
export function buildLegacyIssuesInstruction(issues: ReadonlyArray<string>): string {
  const cleaned = issues.map((s) => String(s ?? '').trim()).filter(Boolean);
  if (cleaned.length === 0) return '';
  const items = cleaned.map((issue, i) => `${i + 1}. ${issue}`);
  return `${UNRESOLVED_INSTRUCTION_HEADER}\n\n共 ${cleaned.length} 项：\n${items.join('\n\n')}`;
}
