// 结构化验证记录：解析 review 产物末尾的 `<!--starup-verification ... -->` JSON 块。
// 前端不能直接 import 后端运行时模块，这里的块标记与归一规则镜像自 src/web/verificationRecord.ts，
// 双方必须保持字段与标记一致。

import type {
  VerificationCommand,
  VerificationDisposition,
  VerificationFinding,
  VerificationRecord,
  VerificationSeverity,
} from '../types';

export const VERIFICATION_BLOCK_START = '\n\n<!--starup-verification\n';
export const VERIFICATION_BLOCK_END = '\n-->';

const SEVERITIES: VerificationSeverity[] = ['important', 'nit', 'pre-existing'];
const DISPOSITIONS: VerificationDisposition[] = ['open', 'fixed', 'disputed'];

/**
 * 从产物文本解析结构化验证记录；没有结构化块（旧任务）或损坏时返回 null。
 * 解析语义与后端 parseVerificationRecord 一致：未知严重度按 important，未知状态按 open。
 */
export function parseVerificationRecord(content: string): VerificationRecord | null {
  const text = String(content ?? '');
  const start = text.lastIndexOf(VERIFICATION_BLOCK_START);
  if (start < 0) return null;
  const end = text.indexOf(VERIFICATION_BLOCK_END, start + VERIFICATION_BLOCK_START.length);
  if (end < 0) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.slice(start + VERIFICATION_BLOCK_START.length, end));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const obj = parsed as Record<string, unknown>;
  const round = typeof obj.round === 'number' && Number.isFinite(obj.round) ? Math.max(1, Math.trunc(obj.round)) : 1;
  const findings = Array.isArray(obj.findings) ? (obj.findings as VerificationFinding[]) : [];
  const commands = Array.isArray(obj.commands) ? (obj.commands as VerificationCommand[]) : [];
  return {
    round,
    passed: obj.passed === true,
    summary: typeof obj.summary === 'string' ? obj.summary : '',
    findings: findings
      .filter((f) => f && typeof f === 'object')
      .map((f) => ({
        id: typeof f.id === 'string' ? f.id : '',
        severity: SEVERITIES.includes(f.severity) ? f.severity : 'important',
        file: typeof f.file === 'string' ? f.file : '',
        line: typeof f.line === 'number' ? f.line : 0,
        title: typeof f.title === 'string' ? f.title : '',
        evidence: typeof f.evidence === 'string' ? f.evidence : '',
        suggestion: typeof f.suggestion === 'string' ? f.suggestion : '',
        disposition: DISPOSITIONS.includes(f.disposition) ? f.disposition : 'open',
        ...(typeof f.dispositionNote === 'string' && f.dispositionNote ? { dispositionNote: f.dispositionNote } : {}),
      })),
    commands: commands
      .filter((c) => c && typeof c === 'object')
      .map((c) => ({
        command: typeof c.command === 'string' ? c.command : '',
        exitCode: typeof c.exitCode === 'number' ? c.exitCode : null,
        evidence: typeof c.evidence === 'string' ? c.evidence : '',
      })),
    ...(typeof obj.reviewedAt === 'number' ? { reviewedAt: obj.reviewedAt } : {}),
    ...(obj.previousRound === null || typeof obj.previousRound === 'number' ? { previousRound: obj.previousRound as number | null } : {}),
  };
}

/** 去掉结构化块后的可读正文（产物预览、旧格式回退展示用）。 */
export function stripVerificationBlock(content: string): string {
  const text = String(content ?? '');
  const start = text.lastIndexOf(VERIFICATION_BLOCK_START);
  if (start < 0) return text;
  const end = text.indexOf(VERIFICATION_BLOCK_END, start + VERIFICATION_BLOCK_START.length);
  if (end < 0) return text;
  return (text.slice(0, start) + text.slice(end + VERIFICATION_BLOCK_END.length)).trim();
}

export interface FindingGroups {
  /** 未解决的重要问题（阻断验收，置顶展示）。 */
  unresolved: VerificationFinding[];
  /** 已修复 / 已驳回的重要问题（带理由，供核对）。 */
  resolved: VerificationFinding[];
  /** nit / pre-existing：提示项，不阻断验收。 */
  tips: VerificationFinding[];
}

/** 按严重度与处置状态把 findings 分组，供验收卡片与验证页统一渲染。 */
export function groupVerificationFindings(findings: VerificationFinding[]): FindingGroups {
  const groups: FindingGroups = { unresolved: [], resolved: [], tips: [] };
  for (const f of findings) {
    if (f.severity !== 'important') groups.tips.push(f);
    else if (f.disposition === 'open') groups.unresolved.push(f);
    else groups.resolved.push(f);
  }
  return groups;
}

export function findingSeverityLabel(severity: VerificationSeverity): string {
  if (severity === 'important') return '重要';
  if (severity === 'nit') return '提示';
  return '历史遗留';
}

export function findingDispositionLabel(disposition: VerificationDisposition): string {
  if (disposition === 'fixed') return '已修复';
  if (disposition === 'disputed') return '已驳回';
  return '未解决';
}

/** 把命令输出/证据压成单行摘要，便于在卡片与列表里展示。 */
export function compactEvidence(text: string, max = 240): string {
  const t = String(text ?? '').replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max)}…` : t;
}

/**
 * 验证标签页的展示顺序：最新的一轮排在最上，较早的历史轮次依次向下。
 * 按时间降序；时间相同用 id 倒序兜底，避免同一时间戳的记录因输入顺序变化而抖动。不修改入参数组。
 */
export function sortNewestFirst<T extends { id: string }>(items: readonly T[], timeOf: (item: T) => number): T[] {
  return [...items].sort((a, b) => {
    const diff = timeOf(b) - timeOf(a);
    if (diff !== 0 && Number.isFinite(diff)) return diff;
    return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
  });
}
