import { AlertTriangle, Check, X } from 'lucide-react';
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
}

function FindingItem({ f }: { f: VerificationFinding }) {
  const blocking = f.severity === 'important' && f.disposition === 'open';
  const notePrefix = f.disposition === 'disputed' ? '驳回理由' : f.disposition === 'fixed' ? '修复说明' : '';
  return (
    <li className={cx('task-verify-finding', `sev-${f.severity}`, `disp-${f.disposition}`, blocking && 'is-blocking')}>
      <div className="task-verify-finding-head">
        <span className={cx('task-verify-badge', `sev-${f.severity}`)}>
          {f.severity === 'important' ? <AlertTriangle aria-hidden="true" size={11} /> : <Check aria-hidden="true" size={11} />}
          {findingSeverityLabel(f.severity)}
        </span>
        <span className={cx('task-verify-badge', `disp-${f.disposition}`)}>{findingDispositionLabel(f.disposition)}</span>
        {blocking ? <X aria-hidden="true" size={12} className="task-verify-finding-x" /> : null}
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
          {compactEvidence(f.evidence, 4000)}
        </p>
      )}
      {f.suggestion && (
        <p className="task-verify-finding-suggestion">
          <span>建议</span>
          {compactEvidence(f.suggestion, 600)}
        </p>
      )}
      {f.dispositionNote && notePrefix && (
        <p className="task-verify-finding-note">
          <span>{notePrefix}</span>
          {compactEvidence(f.dispositionNote, 600)}
        </p>
      )}
    </li>
  );
}

function FindingGroup({
  label,
  tone,
  items,
}: {
  label: string;
  tone: 'danger' | 'ok' | 'tip';
  items: VerificationFinding[];
}) {
  if (items.length === 0) return null;
  return (
    <div className={cx('task-verify-findings', `is-${tone}`)}>
      <span className="task-verify-group-label">{label}</span>
      <ul className="task-verify-finding-list">
        {items.map((f, i) => (
          <FindingItem key={`${f.id ?? ''}#${f.file}:${f.line}:${i}`} f={f} />
        ))}
      </ul>
    </div>
  );
}

/**
 * 结构化验证记录展示（「验证」标签页）：结论 + summary + 按严重度/状态分组的 findings（不展示验证命令）。
 */
export function VerificationRecordView({ record, createdAt }: VerificationRecordViewProps) {
  const groups = groupVerificationFindings(record.findings);
  const when = record.reviewedAt ?? createdAt ?? null;
  const verdict = record.passed ? '验证通过' : '验证未通过';

  return (
    <div className={cx('task-verify-record', record.passed ? 'is-pass' : 'is-fail')}>
      <strong className="task-verify-record-verdict">
        {verdict} · 第 {record.round} 轮
        {when ? ` · ${fmtTime(when)}` : ''}
        {!record.passed && groups.unresolved.length > 0 ? ` · ${groups.unresolved.length} 项待解决` : ''}
      </strong>
      {record.summary && <p className="task-verify-record-summary">{record.summary}</p>}

      <FindingGroup label={`未解决的问题（${groups.unresolved.length} 项）`} tone="danger" items={groups.unresolved} />
      <FindingGroup label={`已修复 / 已驳回（${groups.resolved.length} 项）`} tone="ok" items={groups.resolved} />
      <FindingGroup label={`提示（不阻断验收，${groups.tips.length} 项）`} tone="tip" items={groups.tips} />
    </div>
  );
}
