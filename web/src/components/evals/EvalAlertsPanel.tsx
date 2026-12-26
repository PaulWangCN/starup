// 评测页 · 回归告警面板：活跃告警（待确认 / 已确认）置顶，已恢复告警折叠为历史。
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  BellRing,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  CircleSlash,
  Eye,
  Loader2,
  RefreshCw,
  ShieldCheck,
} from 'lucide-react';
import { api, errMsg } from '../../api';
import type { EvalAlert } from '../../types';
import { Badge, Button, type BadgeVariant } from '../ui';
import { formatDateTime, relativeTime } from '../../lib/format';
import { cx } from '../../lib/cx';
import { useToast } from '../ToastProvider';
import {
  ALERT_KIND_META,
  fmtCount,
  fmtPassRate,
  shortRunId,
} from './evalWatchShared';

const ACTIVE_PREVIEW = 6;
const RESOLVED_PREVIEW = 4;

export interface EvalAlertsPanelProps {
  /** null 表示定时回归数据尚未成功加载；[] 表示加载成功但没有任何告警。 */
  alerts: EvalAlert[] | null;
  /** 后端返回的当前工作区活跃告警总数（不受 limit 影响）。 */
  activeCount: number;
  loading: boolean;
  error: string | null;
  onRetry: () => void;
  onOpenRun: (runId: string) => void;
  /** 任一变更成功后触发页面静默刷新（与 overview 同轮）。 */
  onChanged: () => void;
}

interface AlertCardProps {
  alert: EvalAlert;
  acking: boolean;
  ackDisabled: boolean;
  onAck: (alert: EvalAlert) => void;
  onOpenRun: (runId: string) => void;
}

function alertStats(alert: EvalAlert): Array<{ key: string; text: string; tone?: 'danger' | 'success' }> {
  const stats: Array<{ key: string; text: string; tone?: 'danger' | 'success' }> = [];
  if (alert.kind === 'regression') {
    stats.push({ key: 'regressions', text: `回退 ${fmtCount(alert.regressions)} 条`, tone: alert.regressions > 0 ? 'danger' : undefined });
    stats.push({ key: 'passed', text: `通过 ${fmtCount(alert.passed)}/${fmtCount(alert.total)}` });
    stats.push({ key: 'passRate', text: `通过率 ${fmtPassRate(alert.passRate)}` });
    if (alert.failed + alert.error > 0) {
      stats.push({ key: 'failed', text: `未通过 ${fmtCount(alert.failed + alert.error)}` });
    }
  } else {
    stats.push({ key: 'passed', text: `通过 ${fmtCount(alert.passed)}/${fmtCount(alert.total)}` });
    stats.push({ key: 'failed', text: `失败 ${fmtCount(alert.failed)} 条` });
    if (alert.error > 0) stats.push({ key: 'error', text: `异常 ${fmtCount(alert.error)} 条` });
    if (alert.skipped > 0) stats.push({ key: 'skipped', text: `跳过 ${fmtCount(alert.skipped)} 条` });
    stats.push({ key: 'passRate', text: `通过率 ${fmtPassRate(alert.passRate)}` });
  }
  return stats;
}

function AlertCard({ alert, acking, ackDisabled, onAck, onOpenRun }: AlertCardProps) {
  const kind = ALERT_KIND_META[alert.kind] ?? { label: '告警', tone: 'warn' as BadgeVariant };
  const resolved = alert.status === 'resolved';
  const acknowledged = alert.status === 'acknowledged';
  const open = alert.status === 'open';
  const name = alert.scheduleName?.trim() || '未命名计划';
  const stats = alertStats(alert);
  const reasonLabel = alert.kind === 'run_failed' ? '运行失败原因' : '门禁结论';

  const statusBadge = resolved ? (
    <Badge variant="success" dot title={alertKindResolvedTitle(alert)}>
      已恢复
    </Badge>
  ) : acknowledged ? (
    <Badge variant="neutral" icon={<Check size={11} aria-hidden="true" />} title="已人工确认，但问题仍在；后续运行恢复后自动关闭">
      已确认
    </Badge>
  ) : (
    <Badge variant="danger" dot title="新出现或再次复现的告警，尚未确认">
      待确认
    </Badge>
  );

  const timeText = resolved
    ? `恢复于 ${relativeTime(alert.resolvedAt ?? alert.updatedAt)}`
    : acknowledged
      ? `确认于 ${relativeTime(alert.acknowledgedAt ?? alert.updatedAt)} · 更新于 ${relativeTime(alert.updatedAt)}`
      : `发生于 ${relativeTime(alert.openedAt)} · 更新于 ${relativeTime(alert.updatedAt)}`;

  return (
    <li className={cx('evals-alert', `is-${alert.status}`, `is-${alert.kind}`)}>
      <div className="evals-alert-main">
        <div className="evals-alert-top">
          <span className="evals-alert-kind">
            <Badge variant={resolved ? 'neutral' : kind.tone} dot={!resolved}>
              {kind.label}
            </Badge>
            {statusBadge}
          </span>
          <h3 className="evals-alert-name" title={name}>
            {name}
          </h3>
          <span className="evals-alert-run" title={alert.runId ? `运行 ${alert.runId}` : undefined}>
            #{shortRunId(alert.runId) || '—'}
          </span>
        </div>

        {alert.reason && (
          <p className="evals-alert-reason" title={alert.reason}>
            <span className="evals-alert-reason-label">{reasonLabel}</span>
            <span className="evals-alert-reason-text">{alert.reason}</span>
          </p>
        )}

        <div className="evals-alert-meta">
          {stats.map((s) => (
            <span key={s.key} className={cx('evals-alert-stat', s.tone === 'danger' && 'is-danger', s.tone === 'success' && 'is-success')}>
              {s.text}
            </span>
          ))}
          <span className="evals-alert-time" title={formatDateTime(alert.updatedAt)}>
            {timeText}
          </span>
        </div>

        {acknowledged && !resolved && (
          <p className="evals-alert-acknote">
            <Check size={12} aria-hidden="true" />
            <span>已确认，问题仍在；后续门禁通过后会自动恢复为「已恢复」。</span>
          </p>
        )}
        {resolved && (
          <p className="evals-alert-acknote is-success">
            <CheckCircle2 size={12} aria-hidden="true" />
            <span>
              已恢复于 {formatDateTime(alert.resolvedAt ?? alert.updatedAt)}
              {alert.resolvedRunId
                ? `（由运行 ${shortRunId(alert.resolvedRunId)} 自动关闭）`
                : '（对应定时计划已删除，告警保留为历史）'}
            </span>
          </p>
        )}
      </div>

      <div className="evals-alert-actions">
        <Button
          size="sm"
          variant="ghost"
          icon={<Eye size={12} aria-hidden="true" />}
          ariaLabel={`查看告警对应运行 ${shortRunId(alert.runId) || ''} 的明细`}
          title="打开现有运行明细抽屉"
          onClick={() => onOpenRun(alert.runId)}
        >
          查看运行
        </Button>
        {resolved && alert.resolvedRunId && (
          <Button
            size="sm"
            variant="ghost"
            icon={<CheckCircle2 size={12} aria-hidden="true" />}
            ariaLabel={`查看恢复该告警的运行 ${shortRunId(alert.resolvedRunId)} 的明细`}
            title="打开发布恢复结论的运行明细"
            onClick={() => onOpenRun(alert.resolvedRunId as string)}
          >
            恢复运行
          </Button>
        )}
        {open && (
          <Button
            size="sm"
            variant="secondary"
            icon={<Check size={12} aria-hidden="true" />}
            loading={acking}
            disabled={ackDisabled}
            ariaLabel={`确认告警：${name}`}
            title="确认已知悉；问题仍在时保持已确认，后续恢复自动关闭"
            onClick={() => onAck(alert)}
          >
            确认
          </Button>
        )}
      </div>
    </li>
  );
}

function alertKindResolvedTitle(alert: EvalAlert): string {
  if (alert.resolvedRunId) {
    return alert.kind === 'run_failed'
      ? '后续评测运行已正常完成，运行失败告警自动恢复'
      : '后续门禁结论通过，回归告警自动恢复';
  }
  return '对应定时计划已删除，告警保留为历史';
}

export function EvalAlertsPanel({ alerts, activeCount, loading, error, onRetry, onOpenRun, onChanged }: EvalAlertsPanelProps) {
  const toast = useToast();
  const aliveRef = useRef(true);
  const ackingRef = useRef<string | null>(null);
  const [ackingId, setAckingId] = useState<string | null>(null);
  const [showAllActive, setShowAllActive] = useState(false);
  const [showAllResolved, setShowAllResolved] = useState(false);
  // null = 跟随默认（无活跃告警时自动展开历史，有活跃告警时默认折叠）。
  const [historyOverride, setHistoryOverride] = useState<boolean | null>(null);
  const historyId = useId();

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  const loaded = alerts !== null;
  const active = useMemo(() => {
    const list = (alerts ?? []).filter((a) => a.status === 'open' || a.status === 'acknowledged');
    return list.sort((a, b) => {
      if (a.status !== b.status) return a.status === 'open' ? -1 : 1;
      return b.updatedAt - a.updatedAt;
    });
  }, [alerts]);
  const resolved = useMemo(() => {
    const list = (alerts ?? []).filter((a) => a.status === 'resolved');
    return list.sort((a, b) => (b.resolvedAt ?? b.updatedAt) - (a.resolvedAt ?? a.updatedAt));
  }, [alerts]);
  // 以后端 activeCount 为准；若列表里仍有活跃项但计数偏小（异常/竞态），至少按已见条目提示。
  const activeTotal = Math.max(activeCount, active.length);
  const openCount = active.filter((a) => a.status === 'open').length;
  const ackedCount = active.filter((a) => a.status === 'acknowledged').length;
  const historyOpen = resolved.length > 0 && (historyOverride ?? activeTotal === 0);
  const hiddenActiveCount = Math.max(0, activeTotal - active.length);

  const handleAck = async (alert: EvalAlert) => {
    if (ackingRef.current) return;
    ackingRef.current = alert.id;
    setAckingId(alert.id);
    try {
      await api.ackEvalAlert(alert.id);
      if (!aliveRef.current) return;
      toast.success(`已确认告警：${alert.scheduleName?.trim() || '定时计划'}`);
      onChanged();
    } catch (e) {
      if (aliveRef.current) toast.error(`确认告警失败：${errMsg(e, '请稍后重试')}`);
    } finally {
      ackingRef.current = null;
      if (aliveRef.current) setAckingId(null);
    }
  };

  const visibleActive = showAllActive ? active : active.slice(0, ACTIVE_PREVIEW);
  const visibleResolved = showAllResolved ? resolved : resolved.slice(0, RESOLVED_PREVIEW);

  return (
    <section
      className={cx('evals-panel', 'evals-alerts', activeTotal > 0 && 'has-active', loaded && activeTotal === 0 && 'is-quiet')}
      aria-label="回归告警"
    >
      <header className={cx('evals-panel-head', 'evals-alerts-head')}>
        <div className="evals-panel-heading">
          <span className={cx('evals-panel-icon', 'evals-alerts-icon', activeTotal > 0 && 'is-hot')} aria-hidden="true">
            {activeTotal > 0 ? <BellRing size={14} /> : <ShieldCheck size={14} />}
          </span>
          <h2 className="evals-panel-title">回归告警</h2>
          {loaded && activeTotal > 0 ? (
            <span className="evals-alerts-count" role="status">
              {fmtCount(activeTotal)} 条需要关注
              {openCount + ackedCount > 0 && (
                <span className="evals-alerts-count-split">
                  {openCount > 0 ? `待确认 ${fmtCount(openCount)}` : ''}
                  {openCount > 0 && ackedCount > 0 ? ' · ' : ''}
                  {ackedCount > 0 ? `已确认 ${fmtCount(ackedCount)}` : ''}
                </span>
              )}
            </span>
          ) : null}
          {loaded && activeTotal > 0 && (
            <span className="evals-panel-sub">
              定时回归发现回退或运行失败时生成；后续门禁通过（运行失败则由下次评测正常完成）自动恢复
            </span>
          )}
        </div>
        {loaded && resolved.length > 0 && (
          <button
            type="button"
            className="evals-collapse-btn evals-alerts-history-toggle"
            aria-expanded={historyOpen}
            aria-controls={historyId}
            onClick={() => setHistoryOverride(!historyOpen)}
          >
            {historyOpen ? <ChevronDown size={14} aria-hidden="true" /> : <ChevronRight size={14} aria-hidden="true" />}
            历史告警 · {fmtCount(resolved.length)} 条已恢复
          </button>
        )}
      </header>

      {!loaded ? (
        loading ? (
          <p className="evals-alerts-state" role="status">
            <Loader2 className="spin" size={13} aria-hidden="true" />
            正在加载回归告警…
          </p>
        ) : error ? (
          <div className="evals-watch-error" role="alert">
            <AlertTriangle size={14} aria-hidden="true" />
            <span className="evals-watch-error-text">回归告警加载失败：{error}</span>
            <Button size="sm" variant="secondary" icon={<RefreshCw size={12} aria-hidden="true" />} onClick={onRetry}>
              重试
            </Button>
          </div>
        ) : (
          <p className="evals-alerts-state">回归告警暂不可用。</p>
        )
      ) : activeTotal === 0 && resolved.length === 0 ? (
        <p className="evals-alerts-quiet">
          <CircleSlash size={13} aria-hidden="true" />
          <span>没有活跃告警。定时回归发现回退或运行失败时会在这里提示，问题恢复后自动标记为已恢复。</span>
        </p>
      ) : (
        <>
          {active.length > 0 ? (
            <>
              <ul className="evals-alert-list" aria-label="活跃回归告警">
                {visibleActive.map((a) => (
                  <AlertCard
                    key={a.id}
                    alert={a}
                    acking={ackingId === a.id}
                    ackDisabled={ackingId !== null && ackingId !== a.id}
                    onAck={handleAck}
                    onOpenRun={onOpenRun}
                  />
                ))}
              </ul>
              {active.length > ACTIVE_PREVIEW && (
                <div className="evals-alerts-more-row">
                  <button
                    type="button"
                    className="evals-collapse-btn"
                    aria-expanded={showAllActive}
                    onClick={() => setShowAllActive((v) => !v)}
                  >
                    {showAllActive ? <ChevronRight size={13} aria-hidden="true" /> : <ChevronDown size={13} aria-hidden="true" />}
                    {showAllActive ? '收起活跃告警' : `展开全部 ${fmtCount(active.length)} 条活跃告警`}
                  </button>
                </div>
              )}
              {hiddenActiveCount > 0 && (
                <p className="evals-alerts-truncated" role="note">
                  <AlertTriangle size={12} aria-hidden="true" />
                  该工作区还有 {fmtCount(hiddenActiveCount)} 条活跃告警未在本次列表中返回（最多显示最近 50 条告警）。
                </p>
              )}
            </>
          ) : (
            activeTotal > 0 && (
              <p className="evals-alerts-truncated" role="note">
                <AlertTriangle size={12} aria-hidden="true" />
                当前有 {fmtCount(activeTotal)} 条活跃告警，未出现在最近 50 条告警列表中。
              </p>
            )
          )}

          {activeTotal === 0 && resolved.length > 0 && (
            <p className="evals-alerts-quiet is-quiet-calm">
              <CheckCircle2 size={13} aria-hidden="true" />
              <span>当前没有活跃告警；最近恢复的告警保留在下方作为历史。</span>
            </p>
          )}

          {historyOpen && (
            <div className="evals-alert-history" id={historyId}>
              <div className="evals-alert-history-head">
                <span className="evals-alert-history-title">历史告警</span>
                <span className="evals-alert-history-sub">
                  共 {fmtCount(resolved.length)} 条已恢复；保留用于回溯，不计入活跃告警
                </span>
              </div>
              <ul className="evals-alert-list is-history" aria-label="已恢复的历史回归告警">
                {visibleResolved.map((a) => (
                  <AlertCard
                    key={a.id}
                    alert={a}
                    acking={false}
                    ackDisabled
                    onAck={handleAck}
                    onOpenRun={onOpenRun}
                  />
                ))}
              </ul>
              {resolved.length > RESOLVED_PREVIEW && (
                <div className="evals-alerts-more-row">
                  <button
                    type="button"
                    className="evals-collapse-btn"
                    aria-expanded={showAllResolved}
                    onClick={() => setShowAllResolved((v) => !v)}
                  >
                    {showAllResolved ? <ChevronRight size={13} aria-hidden="true" /> : <ChevronDown size={13} aria-hidden="true" />}
                    {showAllResolved ? '收起历史告警' : `展开全部 ${fmtCount(resolved.length)} 条历史告警`}
                  </button>
                </div>
              )}
            </div>
          )}
        </>
      )}

      {loaded && error && (
        <div className="evals-watch-stale" role="status">
          <AlertTriangle size={13} aria-hidden="true" />
          <span>刷新回归告警失败，当前显示上一次成功加载的结果：{error}</span>
          <Button size="sm" variant="secondary" icon={<RefreshCw size={12} aria-hidden="true" />} onClick={onRetry}>
            重试
          </Button>
        </div>
      )}
    </section>
  );
}
