import { AlertTriangle, Check, ChevronDown, X } from 'lucide-react';
import { cx } from '../../lib/cx';
import { fmtTime } from '../../lib/taskStatusText';
import type { VerificationFinding, VerificationRecord } from '../../types';
import {
  compactEvidence,
  findingDispositionLabel,
  findingSeverityLabel,
  groupVerificationFindings,
} from '../../lib/verification';

interface VerificationRecordViewProps {
  record: VerificationRecord;
  /** 产物创建时间：record.reviewedAt 缺失时作为展示时间。 */
  createdAt?: number;
  /** compact = 紧凑的只读摘要；full = 验证标签页的完整记录。 */
  variant?: 'compact' | 'full';
}

/** 紧凑模式下每组最多展示的条数。 */
const COMPACT_LIMIT = 5;

function FindingItem({ f, compact }: { f: VerificationFinding; compact: boolean }) {
  const blocking = f.severity === 'important' && f.disposition === 'open';
  const notePrefix = f.disposition === 'disputed' ? '驳回理由' : f.disposition === 'fixed' ? '修复说明' : '';
  return (
    <li className={cx('task-verify-finding', `sev-${f.severity}`, `disp-${f.disposition}`, blocking && 'is-blocking')}>
      <div className="task-verify-finding-head">
        <span className={cx('task-verify-badge', `sev-${f.severity}`)}>
          {f.severity === 'important' ? <AlertTriangle size={11} /> : <Check size={11} />}
          {findingSeverityLabel(f.severity)}
        </span>
        <span className={cx('task-verify-badge', `disp-${f.disposition}`)}>{findingDispositionLabel(f.disposition)}</span>
        {blocking ? <X size={12} className="task-verify-finding-x" /> : null}
        <span className="task-verify-finding-title">{f.title || '（未填写问题标题）'}</span>
      </div>
      <div className="task-verify-finding-loc">
        <code>
          {f.file || '（未指明文件）'}
          {f.line > 0 ? `:${f.line}` : ''}
        </code>
        {f.id && <span className="task-verify-finding-id">{f.id}</span>}
      </div>
      {f.evidence && (
        <p className="task-verify-finding-evidence">
          <span>证据</span>
          {compactEvidence(f.evidence, compact ? 320 : 4000)}
        </p>
      )}
      {f.suggestion && (
        <p className="task-verify-finding-suggestion">
          <span>建议</span>
          {compactEvidence(f.suggestion, compact ? 200 : 600)}
        </p>
      )}
      {f.dispositionNote && notePrefix && (
        <p className="task-verify-finding-note">
          <span>{notePrefix}</span>
          {compactEvidence(f.dispositionNote, compact ? 200 : 600)}
        </p>
      )}
    </li>
  );
}

function FindingGroup({
  label,
  tone,
  items,
  limit,
  compact,
  emptyNote,
}: {
  label: string;
  tone: 'danger' | 'ok' | 'tip';
  items: VerificationFinding[];
  limit: number;
  compact: boolean;
  emptyNote?: string;
}) {
  if (items.length === 0) return null;
  const shown = items.slice(0, limit);
  const rest = items.length - shown.length;
  return (
    <div className={cx('task-verify-findings', `is-${tone}`)}>
      <span className="task-verify-group-label">{label}</span>
      <ul className="task-verify-finding-list">
        {shown.map((f, i) => (
          <FindingItem key={`${f.id ?? ''}#${f.file}:${f.line}:${i}`} f={f} compact={compact} />
        ))}
      </ul>
      {rest > 0 && <small className="task-verify-group-more">还有 {rest} 条{emptyNote ?? '，见「验证」页完整记录。'}</small>}
    </div>
  );
}

/**
 * 结构化验证记录展示：结论 + summary + 按严重度/状态分组的 findings（不展示验证命令）。
 * 验证标签页用 full（完整记录），compact 为更紧凑的只读摘要。
 */
export function VerificationRecordView({ record, createdAt, variant = 'full' }: VerificationRecordViewProps) {
  const compact = variant === 'compact';
  const groups = groupVerificationFindings(record.findings);
  const when = record.reviewedAt ?? createdAt ?? null;
  const verdict = record.passed ? '验证通过' : '验证未通过';
  const findingsLimit = compact ? COMPACT_LIMIT : Number.POSITIVE_INFINITY;

  return (
    <div className={cx('task-verify-record', compact ? 'is-compact' : 'is-full', record.passed ? 'is-pass' : 'is-fail')}>
      <strong className="task-verify-record-verdict">
        {verdict} · 第 {record.round} 轮
        {when ? ` · ${fmtTime(when)}` : ''}
        {!record.passed && groups.unresolved.length > 0 ? ` · ${groups.unresolved.length} 项待解决` : ''}
      </strong>
      {record.summary && <p className="task-verify-record-summary">{record.summary}</p>}

      <FindingGroup
        label={`未解决的问题（${groups.unresolved.length} 项）`}
        tone="danger"
        items={groups.unresolved}
        limit={findingsLimit}
        compact={compact}
      />
      <FindingGroup
        label={`已修复 / 已驳回（${groups.resolved.length} 项）`}
        tone="ok"
        items={groups.resolved}
        limit={findingsLimit}
        compact={compact}
      />
      {compact && groups.tips.length > 0 ? (
        // 紧凑视图：非阻断提示默认收起成一行灰色摘要，展开后才看证据/建议。
        <details className="task-verify-tips">
          <summary className="task-verify-tips-summary">
            <span>AI 留了 {groups.tips.length} 条不阻断验收的提示</span>
            <ChevronDown size={13} className="task-verify-tips-chev" />
          </summary>
          <FindingGroup
            label={`提示（不阻断验收，${groups.tips.length} 项）`}
            tone="tip"
            items={groups.tips}
            limit={findingsLimit}
            compact={compact}
          />
        </details>
      ) : (
        <FindingGroup
          label={`提示（不阻断验收，${groups.tips.length} 项）`}
          tone="tip"
          items={groups.tips}
          limit={findingsLimit}
          compact={compact}
        />
      )}

      {compact && record.passed && record.findings.length === 0 && (
        <p className="task-muted">AI 验证没有留下未解决的问题。请结合「改动」和「产出物」确认是否符合你的预期。</p>
      )}
    </div>
  );
}
