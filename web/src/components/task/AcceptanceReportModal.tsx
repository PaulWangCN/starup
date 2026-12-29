import { useEffect, useState } from 'react';
import {
  AlertTriangle,
  Camera,
  Check,
  Clock,
  Copy,
  ExternalLink,
  FileText,
  Globe,
  Play,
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
  const [captureOpen, setCaptureOpen] = useState(false);
  const [browserUrl, setBrowserUrl] = useState('');
  const [capturing, setCapturing] = useState(false);
  const [captureError, setCaptureError] = useState<string | null>(null);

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

  const captureEvidence = async () => {
    const url = browserUrl.trim();
    if (!url) {
      setCaptureError('请输入要验收的页面地址（http:// 或 https://）');
      return;
    }
    if (capturing) return;
    setCapturing(true);
    setCaptureError(null);
    try {
      const res = await api.captureBrowserEvidence(taskId, { url });
      setReport(res.report);
      setCaptureOpen(false);
      setBrowserUrl('');
      const ev = res.evidence;
      if (ev.status === 'passed') {
        toast.success('浏览器证据已采集：页面加载正常');
      } else {
        const issues = ev.error || `${ev.consoleErrors.length} 个控制台错误 · ${ev.networkFailures.length} 个网络失败`;
        toast.error(`已保存浏览器证据，但发现问题：${issues}`);
      }
    } catch (e) {
      setCaptureError(errMsg(e, '浏览器证据采集失败'));
    } finally {
      setCapturing(false);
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
                <span>执行进展</span>
                <strong>
                  {report.plan && report.plan.stepsTotal > 0
                    ? `${report.plan.stepsCompleted}/${report.plan.stepsTotal} 步完成`
                    : '总控与子代理已汇总交付'}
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

            <section className="accept-report-section">
              <div className="accept-report-browser-head">
                <div>
                  <h4><Camera size={14} /> 浏览器验收证据</h4>
                  <p>
                    {(report.browserEvidence?.length ?? 0) === 0
                      ? '还没有浏览器验收证据。填一个可访问的页面地址，由本机无头浏览器实际打开并记录截图与控制台/网络问题。'
                      : `共 ${report.browserEvidence!.length} 项 · ${report.browserEvidence!.filter((e) => e.status === 'passed').length} 项通过 · ${report.browserEvidence!.reduce((n, e) => n + e.consoleErrors.length + e.networkFailures.length, 0) + report.browserEvidence!.filter((e) => e.error).length} 个问题`}
                  </p>
                </div>
                <Button
                  variant="secondary"
                  size="sm"
                  icon={<Globe size={13} />}
                  onClick={() => {
                    setCaptureOpen((v) => !v);
                    setCaptureError(null);
                  }}
                  disabled={capturing}
                >
                  {captureOpen ? '收起' : '采集页面证据'}
                </Button>
              </div>

              {captureOpen && (
                <div className="accept-report-capture">
                  <label htmlFor="accept-report-browser-url">页面地址</label>
                  <div className="accept-report-capture-row">
                    <input
                      id="accept-report-browser-url"
                      className="input"
                      value={browserUrl}
                      onChange={(e) => setBrowserUrl(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') void captureEvidence();
                      }}
                      placeholder="例如 http://127.0.0.1:3217/tasks"
                      disabled={capturing}
                    />
                    <Button
                      variant="primary"
                      size="sm"
                      icon={<Play size={13} />}
                      loading={capturing}
                      onClick={() => void captureEvidence()}
                    >
                      {capturing ? '正在打开页面…' : '开始采集'}
                    </Button>
                  </div>
                  <small>
                    仅支持 http/https 公网或本机地址；由本机 Chrome / Edge 无头模式访问，截图保存在 StarUp 数据目录，不写入代码仓库。若页面需要登录态可能无法覆盖，可在任务执行中调用 <code>capture_browser_evidence</code> 或在此人工核对。
                  </small>
                  {captureError && (
                    <div className="accept-report-capture-error" role="alert">
                      <AlertTriangle size={13} /> {captureError}
                    </div>
                  )}
                </div>
              )}

              {(report.browserEvidence?.length ?? 0) > 0 && (
                <div className="accept-report-browser-list">
                  {report.browserEvidence!.map((ev) => (
                    <article key={ev.id} className={cx('accept-report-browser-card', ev.status === 'passed' ? 'is-pass' : 'is-fail')}>
                      <div className="accept-report-browser-card-head">
                        <div>
                          <strong>
                            {ev.title || ev.finalUrl || ev.url}
                            <em className={cx('accept-report-browser-status', ev.status === 'passed' ? 'is-pass' : 'is-fail')}>
                              {ev.status === 'passed' ? '通过' : '需关注'}
                            </em>
                          </strong>
                          <span className="accept-report-browser-url">{ev.finalUrl || ev.url}</span>
                        </div>
                        <small>
                          {fmtTime(ev.createdAt)}
                          {ev.stepSeq !== null ? ` · 步骤 #${ev.stepSeq} ${ev.stepTitle ?? ''}` : ' · 任务级'}
                        </small>
                      </div>

                      {(ev.consoleErrors.length > 0 || ev.networkFailures.length > 0 || ev.error) && (
                        <div className="accept-report-browser-issues">
                          {ev.error && (
                            <div className="accept-report-browser-issue">
                              <AlertTriangle size={12} /> 采集失败：{ev.error}
                            </div>
                          )}
                          {ev.consoleErrors.map((c, i) => (
                            <div className="accept-report-browser-issue" key={`c-${i}`}>
                              <AlertTriangle size={12} /> {c}
                            </div>
                          ))}
                          {ev.networkFailures.map((n, i) => (
                            <div className="accept-report-browser-issue" key={`n-${i}`}>
                              <AlertTriangle size={12} /> {n.status ? `HTTP ${n.status}` : n.error || '网络失败'} · {n.url}
                            </div>
                          ))}
                        </div>
                      )}

                      {ev.screenshotUrl ? (
                        <a className="accept-report-shot" href={ev.screenshotUrl} target="_blank" rel="noreferrer" title="在新标签页查看原图">
                          <img loading="lazy" src={ev.screenshotUrl} alt={`浏览器验收截图：${ev.title || ev.url}`} />
                          <span>查看原图</span>
                        </a>
                      ) : (
                        <div className="accept-report-shot-empty">
                          {ev.error ? '采集失败，未生成截图。' : '该证据没有截图。'}
                        </div>
                      )}
                    </article>
                  ))}
                </div>
              )}
            </section>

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
                  只读页面是生成时的静态快照，不包含 API、密钥或数据库；浏览器验收截图会内嵌进快照，请先确认画面不含敏感信息。关闭本弹窗后链接仍可访问，需要最新内容时重新生成分享链接。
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
