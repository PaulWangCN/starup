/**
 * 结构化验证记录：只读验证子代理每轮产出的 review 产物格式与解析/归一逻辑。
 *
 * 产物正文是人类可读的 Markdown，末尾带一个 `<!--starup-verification ... -->` JSON 块；
 * 前端 web/src/lib/verification.ts 使用同一对标记解析，双方必须保持字段与标记一致。
 */
import type {
  VerificationCommand,
  VerificationDisposition,
  VerificationFinding,
  VerificationRecord,
  VerificationSeverity,
} from './types';

/** 自动返工最多连续的验证轮数：超过后暂停并交用户决策。 */
export const MAX_VERIFICATION_ROUNDS = 3;

export const VERIFICATION_BLOCK_START = '\n\n<!--starup-verification\n';
export const VERIFICATION_BLOCK_END = '\n-->';

const SEVERITIES: VerificationSeverity[] = ['important', 'nit', 'pre-existing'];
const DISPOSITIONS: VerificationDisposition[] = ['open', 'fixed', 'disputed'];

function asText(v: unknown, max: number): string {
  return typeof v === 'string' ? v.trim().slice(0, max) : '';
}

function asLine(v: unknown): number {
  if (typeof v === 'number' && Number.isFinite(v)) {
    const n = Math.trunc(v);
    return n >= 1 ? n : 0;
  }
  if (typeof v === 'string') {
    const m = v.match(/\d+/);
    if (m) {
      const n = Number(m[0]);
      return n >= 1 ? n : 0;
    }
  }
  return 0;
}

function normalizeSeverity(v: unknown): VerificationSeverity {
  const s = typeof v === 'string' ? v.trim().toLowerCase() : '';
  if (s === 'important' || s === 'nit' || s === 'pre-existing') return s;
  if (s === 'nitpick' || s === 'minor' || s === 'low') return 'nit';
  if (s === 'pre-existing' || s === 'preexisting') return 'pre-existing';
  // 未知严重度按 important 处理（保守：宁可阻断也不静默放行）。
  return 'important';
}

function normalizeDisposition(v: unknown): VerificationDisposition {
  const s = typeof v === 'string' ? v.trim().toLowerCase() : '';
  return (DISPOSITIONS as string[]).includes(s) ? (s as VerificationDisposition) : 'open';
}

export interface NormalizedFindings {
  findings: VerificationFinding[];
  /** 因缺少证据 / 文件 / 行号而被丢弃的条目数。 */
  dropped: number;
}

/**
 * 归一 findings：
 * - 无证据、无 file、无有效行号的条目直接丢弃（不进入记录，也不阻断结论）；
 * - disposition=disputed 但没有 dispositionNote 的条目按 open 处理（不能无理由驳回）；
 * - 上轮遗留（previous）未在原样返回的条目继续按 open 带入，保证不会凭空消失。
 */
export function normalizeVerificationFindings(
  raw: unknown,
  previous: VerificationFinding[] = []
): NormalizedFindings {
  const list = Array.isArray(raw) ? raw : [];
  const prevById = new Map(previous.map((f) => [f.id, f] as const));
  const used = new Set<string>();
  let nextNum = 1;
  const allocId = (): string => {
    while (used.has(`F${nextNum}`)) nextNum += 1;
    const id = `F${nextNum}`;
    nextNum += 1;
    return id;
  };
  const out: VerificationFinding[] = [];
  let dropped = 0;
  for (const item of list) {
    if (!item || typeof item !== 'object') {
      dropped += 1;
      continue;
    }
    const obj = item as Record<string, unknown>;
    const evidence = asText(obj.evidence, 4000);
    const file = asText(obj.file ?? obj.path ?? '', 400);
    const line = asLine(obj.line ?? obj.lineNo ?? obj.lineNumber);
    if (!evidence || !file || line < 1) {
      dropped += 1;
      continue;
    }
    const rawId = asText(obj.id, 40);
    const prev = rawId ? prevById.get(rawId) : undefined;
    let id = rawId || allocId();
    if (used.has(id)) id = allocId();
    if (prev && id !== prev.id) id = prev.id;
    used.add(id);
    const severity = normalizeSeverity(obj.severity ?? prev?.severity);
    let disposition = normalizeDisposition(obj.disposition);
    const dispositionNote = asText(obj.dispositionNote ?? obj.dispositionReason ?? '', 600);
    if (disposition === 'disputed' && !dispositionNote) disposition = 'open';
    // 上一轮已经定性为 fixed/disputed 的条目，本轮不应被复述为新的 open；若仍被返回以本轮为准。
    out.push({
      id,
      severity,
      file,
      line,
      title: asText(obj.title ?? obj.message ?? obj.description, 240) || evidence.slice(0, 120),
      evidence,
      suggestion: asText(obj.suggestion ?? obj.fix ?? '', 600),
      disposition,
      ...(dispositionNote ? { dispositionNote } : {}),
    });
  }
  // 上轮未在原样返回的条目：继续作为 open 带入（未解决项不会因审查者遗漏而消失）。
  for (const prev of previous) {
    if (used.has(prev.id)) continue;
    used.add(prev.id);
    out.push({ ...prev, disposition: 'open', dispositionNote: undefined });
  }
  return { findings: out, dropped };
}

export function normalizeVerificationCommands(raw: unknown): VerificationCommand[] {
  const list = Array.isArray(raw) ? raw : [];
  const out: VerificationCommand[] = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const command = asText(obj.command ?? obj.cmd, 600);
    if (!command) continue;
    let exitCode: number | null = null;
    if (typeof obj.exitCode === 'number' && Number.isFinite(obj.exitCode)) exitCode = Math.trunc(obj.exitCode);
    else if (typeof obj.exitCode === 'string' && /^-?\d+$/.test(obj.exitCode.trim())) exitCode = Number(obj.exitCode.trim());
    const evidence = asText(obj.evidence ?? obj.output ?? obj.result, 3000);
    out.push({ command, exitCode, evidence });
  }
  return out.slice(0, 30);
}

export function unresolvedImportant(findings: VerificationFinding[]): VerificationFinding[] {
  return findings.filter((f) => f.severity === 'important' && f.disposition === 'open');
}

/**
 * 把 record_verification 的原始输入归一成一份合法记录。
 * passed 由输入与 findings 共同决定：存在未解决的 important finding 时强制未通过。
 */
export function buildVerificationRecord(
  input: {
    passed?: unknown;
    summary?: unknown;
    findings?: unknown;
    commands?: unknown;
  },
  meta: {
    round: number;
    previousFindings?: VerificationFinding[];
    reviewedAt?: number;
    previousRound?: number | null;
    fingerprint?: string;
    dropped?: { value: number };
  }
): VerificationRecord {
  const previous = meta.previousFindings ?? [];
  const { findings, dropped } = normalizeVerificationFindings(input?.findings, previous);
  if (meta.dropped) meta.dropped.value = dropped;
  const commands = normalizeVerificationCommands(input?.commands);
  const summary = asText(input?.summary, 4000);
  const unresolved = unresolvedImportant(findings);
  const passed = input?.passed === true && unresolved.length === 0;
  return {
    round: meta.round,
    passed,
    summary: summary || (passed ? '验证通过' : '验证未通过'),
    findings,
    commands,
    reviewedAt: meta.reviewedAt ?? Date.now(),
    previousRound: meta.previousRound ?? null,
    ...(meta.fingerprint ? { fingerprint: meta.fingerprint } : {}),
  };
}

/**
 * 历史遗留的「无效验证记录」：旧版编排器在验证子代理未提交结构化结论 / 验证运行失败时，会把
 * passed=false、findings=[]、summary 为系统侧原因的「未通过」记录绑定当前指纹落库。
 * 它不携带任何可修复的代码 findings，不应计入返工轮次，也不应短路验证门禁（否则任务死锁）。
 */
export function isIncompleteVerificationRecord(record: VerificationRecord | null | undefined): boolean {
  if (!record) return false;
  if (record.passed) return false;
  if (record.findings.length > 0) return false;
  return /未调用 record_verification|未提交结构化验证结论|未提交 record_verification/.test(record.summary || '');
}

export function verificationArtifactTitle(record: VerificationRecord): string {
  if (record.passed) return `验收通过 · 第 ${record.round} 轮`;
  const unresolved = unresolvedImportant(record.findings).length;
  return `验收未通过 · 第 ${record.round} 轮${unresolved > 0 ? ` · ${unresolved} 项待解决` : ''}`;
}

/** 生成产物正文（可读 Markdown + 末尾结构化块）。 */
export function formatVerificationContent(record: VerificationRecord): string {
  const lines: string[] = [];
  const verdict = record.passed ? '验证通过' : '验证未通过';
  lines.push(`${verdict}（第 ${record.round} 轮）：${record.summary}`);
  if (record.commands.length > 0) {
    lines.push('');
    lines.push('**验证命令**：');
    for (const c of record.commands) {
      const code = c.exitCode === null ? '未知' : String(c.exitCode);
      lines.push(`- \`${c.command}\` → 退出码 ${code}${c.evidence ? `：${c.evidence.replace(/\s+/g, ' ').slice(0, 500)}` : ''}`);
    }
  }
  if (record.findings.length > 0) {
    const lines2: string[] = [];
    record.findings.forEach((f, i) => {
      const disp = f.disposition === 'open' ? '未解决' : f.disposition === 'fixed' ? '已修复' : `已驳回（${f.dispositionNote ?? '无说明'}）`;
      lines2.push(`${i + 1}. [${f.severity} · ${disp}] ${f.file}:${f.line} — ${f.title}`);
      lines2.push(`   证据：${f.evidence.replace(/\s+/g, ' ').slice(0, 600)}`);
      if (f.suggestion) lines2.push(`   建议：${f.suggestion.replace(/\s+/g, ' ').slice(0, 400)}`);
    });
    lines.push('');
    lines.push('');
    lines.push('**问题清单**：');
    lines.push(lines2.join('\n'));
  }
  const body = lines.join('\n').trim();
  return `${body}${VERIFICATION_BLOCK_START}${JSON.stringify(record)}${VERIFICATION_BLOCK_END}`;
}

/** 从产物文本解析结构化验证记录；没有结构化块（旧任务）或损坏时返回 null。 */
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
    ...(typeof obj.fingerprint === 'string' && obj.fingerprint ? { fingerprint: obj.fingerprint } : {}),
  };
}

/** 去掉结构化块后的可读正文（前端/报告展示用）。 */
export function stripVerificationBlock(content: string): string {
  const text = String(content ?? '');
  const start = text.lastIndexOf(VERIFICATION_BLOCK_START);
  if (start < 0) return text;
  const end = text.indexOf(VERIFICATION_BLOCK_END, start + VERIFICATION_BLOCK_START.length);
  if (end < 0) return text;
  return (text.slice(0, start) + text.slice(end + VERIFICATION_BLOCK_END.length)).trim();
}
