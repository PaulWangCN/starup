import { useEffect, useState } from 'react';
import {
  AlertTriangle,
  Check,
  Clock,
  Copy,
  ExternalLink,
  FileText,
  RefreshCw,
  ShieldCheck,
} from 'lucide-react';
import { api, errMsg } from '../../api';
import { useToast } from '../ToastProvider';
import { Button, Modal, Spinner } from '../ui';
import { cx } from '../../lib/cx';
import { fmtDuration, fmtTime, readableMultiline } from '../../lib/taskStatusText';
import type { AcceptanceReport, AcceptanceReportShare } from '../../types';

const STEP_STATUS: Record<string, string> = {
  pending: '待执行',
  running: '执行中',
  completed: '已完成',
  failed: '失败',
  skipped: '已跳过',
  cancelled: '已取消',
};

/** 验收单预览与分享：把这次交付的证据（步骤、验证、改动、产物、检查点）汇成一页可读快照。 */
export function AcceptanceReportModal({
  taskId,
  open,
  onClose,
}: {
  taskId: string;
  open: boolean;
  onClose: () => void;
}) {
  const toast = useToast();
  const [report, setReport] = useState<AcceptanceReport | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reload, setReload] = useState(0);
  const [sharing, setSharing] = useState(false);
  const [share, setShare] = useState<AcceptanceReportShare | null>(null);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    api
      .getAcceptanceReport(taskId)
      .then((res) => {
        if (!cancelled) setReport(res);
      })
      .catch((e) => {
        if (!cancelled) setError(errMsg(e, '验收单生成失败'));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [taskId, open, reload]);

  useEffect(() => {
    if (!open) {
      setShare(null);
      setError(null);
    }
  }, [open]);

  const shareReport = async () => {
    if (sharing) return;
    setSharing(true);
    setError(null);
    try {
      const res = await api.shareAcceptanceReport(taskId);
      setShare(res.share);
      setReport(res.report);
      toast.success('验收单分享链接已生成');
    } catch (e) {
      setError(errMsg(e, '生成分享链接失败'));
    } finally {
      setSharing(false);
    }
  };

  const copyLink = async () => {
    if (!share) return;
    try {
      await navigator.clipboard.writeText(share.url);
      toast.success('已复制分享链接');
    } catch {
      toast.error('复制失败，请手动选择链接');
    }
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="验收单"
      width={780}
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            关闭
          </Button>
          <Button variant="secondary" icon={<RefreshCw size={13} />} onClick={() => setReload((n) => n + 1)} disabled={loading || sharing}>
            重新生成
          </Button>
          <Button variant="primary" icon={<FileText size={13} />} loading={sharing} disabled={loading || sharing || !report} onClick={() => void shareReport()}>
            生成分享链接
          </Button>
        </>
      }
    >
      <div className="accept-report-dialog">
        {error && (
          <div className="task-error-banner" role="alert">
            <AlertTriangle size={14} /> {error}
          </div>
        )}
        {loading && !report ? (
          <div className="accept-report-loading">
            <Spinner /> 正在汇总验收证据…
          </div>
        ) : report ? (
          <>
            <div className="accept-report-head">
              <div>
                <span className="accept-report-eyebrow">DELIVERY REPORT · v{report.plan?.version ?? '—'}</span>
                <h3>{report.title}</h3>
                <p>
                  {report.phaseLabel} · {report.workspaceName}
                  {report.branch ? ` · ${report.branch}` : ''} · 生成于 {fmtTime(report.generatedAt)}
                </p>
              </div>
              <span className="accept-report-stamp">
                <ShieldCheck size={13} /> 证据快照
              </span>
            </div>
            {report.taskSummary && <p className="accept-report-summary">{readableMultiline(report.taskSummary)}</p>}
            <div className="accept-report-conclusion">{readableMultiline(report.conclusion)}</div>

            <div className="accept-report-metrics">
              <div>
                <span>执行计划</span>
                <strong>
                  {report.plan ? `${report.plan.stepsCompleted}/${report.plan.stepsTotal} 步完成` : '未生成计划'}
                </strong>
                <em>{report.plan ? `已返工 ${report.plan.reworkCount} 次` : '—'}</em>
              </div>
              <div>
                <span>独立验证</span>
                <strong className={report.verification.reviewsFailed > 0 && report.verification.reviewsPassed === 0 ? 'is-fail' : undefined}>
                  {report.verification.reviewRuns === 0
                    ? '未验证'
                    : report.verification.reviewsPassed > 0
                      ? '通过'
                      : '未通过'}
                </strong>
                <em>
                  {report.verification.reviewsPassed} 次通过 · {report.verification.reviewsFailed} 次未通过
                </em>
              </div>
              <div>
                <span>自动测试</span>
                <strong>{report.verification.testsRun > 0 ? `${report.verification.testsRun} 次` : '未见记录'}</strong>
                <em>{report.verification.testFailures > 0 ? `${report.verification.testFailures} 次失败` : '未记录失败'}</em>
              </div>
              <div>
                <span>当前改动</span>
                <strong>
                  {report.changes.available
                    ? `${report.changes.fileCount} 个文件`
                    : report.changes.dirtyFiles.length > 0
                      ? `${report.changes.dirtyFiles.length} 个文件`
                      : '工作区干净'}
                </strong>
                <em>+{report.changes.insertions} / −{report.changes.deletions} 行</em>
              </div>
              <div>
                <span>检查点</span>
                <strong>{report.checkpoints.length} 个</strong>
                <em>可随时回滚</em>
              </div>
              <div>
                <span>模型用量</span>
                <strong>{report.usage ? `${report.usage.calls} 次调用` : '暂无记录'}</strong>
                <em>{report.usage ? `${report.usage.totalTokens.toLocaleString()} tokens · $${report.usage.costUsd.toFixed(4)}` : '—'}</em>
              </div>
            </div>

            {report.risks.length > 0 ? (
              <div className="accept-report-risks">
                <strong>
                  <AlertTriangle size={14} /> 需要你留意（{report.risks.length}）
                </strong>
                <ul>
                  {report.risks.map((r, i) => (
                    <li key={i}>{r}</li>
                  ))}
                </ul>
              </div>
            ) : (
              <div className="accept-report-no-risk">
                <Check size={14} /> 报告生成器未记录需要特别留意的风险，仍建议核对下方改动与产物。
              </div>
            )}

            {report.steps.length > 0 && (
              <section className="accept-report-section">
                <h4>执行步骤</h4>
                <ul className="accept-report-steps">
                  {report.steps.map((s) => (
                    <li key={s.seq}>
                      <span className="accept-report-step-seq">{s.seq}</span>
                      <div>
                        <strong>
                          {s.title}
                          <em className={cx('is-' + s.status)}>{STEP_STATUS[s.status] ?? s.status}</em>
                        </strong>
                        <small>
                          尝试 {s.attempts} 次{s.durationMs !== null ? ` · 用时 ${fmtDuration(s.durationMs)}` : ''}
                        </small>
                        {s.error && <p className="is-fail">{readableMultiline(s.error)}</p>}
                        {s.outputExcerpt && <p>{readableMultiline(s.outputExcerpt)}</p>}
                      </div>
                    </li>
                  ))}
                </ul>
              </section>
            )}

            {report.reviews.length > 0 && (
              <section className="accept-report-section">
                <h4>独立验证记录</h4>
                <ul className="accept-report-reviews">
                  {report.reviews.map((r, i) => (
                    <li key={i} className={r.passed ? 'is-pass' : 'is-fail'}>
                      <span>
                        {r.passed ? <Check size={13} /> : <AlertTriangle size={13} />}
                      </span>
                      <div>
                        <strong>
                          {r.title}
                          <em>{r.passed ? '通过' : '未通过'} · {fmtTime(r.createdAt)}</em>
                        </strong>
                        {r.summary && <p>{readableMultiline(r.summary)}</p>}
                      </div>
                    </li>
                  ))}
                </ul>
              </section>
            )}

            {(report.changes.dirtyFiles.length > 0 || report.artifacts.length > 0 || report.checkpoints.length > 0 || report.events.failures.length > 0) && (
              <section className="accept-report-section">
                <h4>交付证据</h4>
                <div className="accept-report-evidence-grid">
                  {report.changes.dirtyFiles.length > 0 && (
                    <div>
                      <strong>改动文件（{report.changes.dirtyFiles.length}）</strong>
                      <ul className="accept-report-filelist">
                        {report.changes.dirtyFiles.slice(0, 8).map((f) => (
                          <li key={f.path}>
                            <span>{f.status}</span>
                            <code>{f.path}</code>
                          </li>
                        ))}
                      </ul>
                      {report.changes.dirtyFiles.length > 8 && <small>还有 {report.changes.dirtyFiles.length - 8} 个文件，见「改动」页。</small>}
                      {report.changes.note && <small>{report.changes.note}</small>}
                    </div>
                  )}
                  {report.artifacts.length > 0 && (
                    <div>
                      <strong>产出物（{report.artifacts.length}）</strong>
                      <ul className="accept-report-plain">
                        {report.artifacts.slice(0, 6).map((a) => (
                          <li key={a.id}>
                            {a.title} <small>{fmtTime(a.createdAt)}</small>
                          </li>
                        ))}
                      </ul>
                      {report.artifacts.length > 6 && <small>还有 {report.artifacts.length - 6} 项，见「产出物」页。</small>}
                    </div>
                  )}
                  {report.checkpoints.length > 0 && (
                    <div>
                      <strong>检查点（{report.checkpoints.length}）</strong>
                      <ul className="accept-report-plain">
                        {report.checkpoints.slice(0, 6).map((c) => (
                          <li key={c.id}>
                            {c.label} <small>{fmtTime(c.createdAt)}</small>
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                  {report.events.failures.length > 0 && (
                    <div>
                      <strong>失败与恢复（{report.events.failures.length}）</strong>
                      <ul className="accept-report-plain">
                        {report.events.failures.slice(0, 5).map((f, i) => (
                          <li key={i}>
                            {f.title} <small>{fmtTime(f.at)}</small>
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                </div>
              </section>
            )}

            {share && (
              <div className="accept-report-share">
                <div className="accept-report-share-title">
                  <ExternalLink size={14} /> 只读验收单链接已生成
                </div>
                <div className="accept-report-share-row">
                  <code>{share.url}</code>
                  <button type="button" title="复制链接" aria-label="复制验收单分享链接" onClick={() => void copyLink()}>
                    <Copy size={14} />
                  </button>
                  <a href={share.url} target="_blank" rel="noreferrer" title="在新标签页打开只读验收单">
                    <ExternalLink size={14} />
                  </a>
                </div>
                <p>
                  只读页面是生成时的静态快照，不包含 API、密钥或数据库；关闭本弹窗后链接仍可访问。需要最新内容时重新生成分享链接。
                </p>
              </div>
            )}

            <p className="accept-report-footnote">
              <Clock size={12} /> 本页为 {fmtTime(report.generatedAt)} 的证据快照；之后继续修改不会回写到这里，重新生成即可更新。
            </p>
          </>
        ) : null}
      </div>
    </Modal>
  );
}
