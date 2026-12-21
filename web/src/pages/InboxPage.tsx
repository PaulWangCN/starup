import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  Check,
  CheckCircle2,
  ChevronDown,
  ClipboardCheck,
  Clock3,
  Inbox as InboxIcon,
  Loader2,
  PackageCheck,
  RefreshCw,
  ShieldCheck,
  X,
} from 'lucide-react';
import { api, errMsg } from '../api';
import type { ApprovalDecision, InboxGroup, InboxItem, InboxView } from '../types';
import { Button } from '../components/ui';
import { useToast } from '../components/ToastProvider';
import { useInvalidate } from '../lib/events';
import { cx } from '../lib/cx';
import { relativeTime, truncate } from '../lib/format';
import { navigate } from '../router';

const GROUP_ICON: Record<InboxGroup['key'], React.ReactNode> = {
  approval: <ShieldCheck size={16} />,
  plan: <ClipboardCheck size={16} />,
  failure: <AlertTriangle size={16} />,
  acceptance: <PackageCheck size={16} />,
};

const GROUP_TONE: Record<InboxGroup['key'], string> = {
  approval: 'is-approval',
  plan: 'is-plan',
  failure: 'is-failure',
  acceptance: 'is-accept',
};

const GROUP_ACTION: Record<InboxGroup['key'], string> = {
  approval: '待你审批',
  plan: '待你确认计划',
  failure: '需要你处理',
  acceptance: '待你验收',
};

function taskLink(taskId: string) {
  navigate(`/tasks/${encodeURIComponent(taskId)}`);
}

export function InboxPage() {
  const toast = useToast();
  const [view, setView] = useState<InboxView | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [showHandled, setShowHandled] = useState(false);

  const load = useCallback(async (silent = false) => {
    try {
      if (!silent) setLoading(true);
      const data = await api.getInbox();
      setView(data);
      setError(null);
    } catch (e) {
      if (!silent) setError(errMsg(e, '加载收件箱失败'));
    } finally {
      if (!silent) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load(false);
  }, [load]);

  useEffect(() => {
    const timer = window.setInterval(() => {
      if (document.visibilityState !== 'hidden') void load(true);
    }, 4500);
    return () => window.clearInterval(timer);
  }, [load]);

  useInvalidate(['inbox', 'tasks', 'workflow', 'approvals', 'sessions'], () => void load(true));

  const refresh = async () => {
    setRefreshing(true);
    await load(true);
    setRefreshing(false);
  };

  const decide = async (approvalId: string, decision: ApprovalDecision, label: string) => {
    setBusy(approvalId);
    try {
      await api.decideApproval(approvalId, decision);
      toast.success(label);
      await load(true);
    } catch (e) {
      toast.error(errMsg(e, '提交审批结果失败'));
    } finally {
      setBusy(null);
    }
  };

  const total = view?.total ?? 0;
  const handled = useMemo(() => [...(view?.handled ?? [])].sort((a, b) => b.at - a.at), [view?.handled]);
  const groups = view?.groups ?? [];

  return (
    <div className="inbox-page">
      <header className="inbox-head">
        <div>
          <div className="ov-eyebrow">
            <InboxIcon size={13} /> 只放需要你出手的事
          </div>
          <h1>收件箱</h1>
          <p>计划待确认、操作审批、失败处理和待验收交付，全部收敛到这里；其余进度去任务主页或看板看。</p>
        </div>
        <div className="ov-head-actions">
          <Button variant="ghost" size="sm" icon={<RefreshCw size={13} className={cx(refreshing && 'spin')} />} onClick={() => void refresh()}>
            刷新
          </Button>
          <Button variant="ghost" size="sm" icon={<InboxIcon size={13} />} onClick={() => navigate('/board')}>
            回看板
          </Button>
        </div>
      </header>

      {total > 0 && (
        <div className="inbox-summary">
          <div className="inbox-summary-main">
            <span className="inbox-summary-count">{total}</span>
            <span>件待你处理</span>
          </div>
          <div className="inbox-summary-chips">
            {groups
              .filter((g) => g.count > 0)
              .map((g) => (
                <span key={g.key} className={cx('inbox-chip', GROUP_TONE[g.key])}>
                  {GROUP_ICON[g.key]} {g.label} {g.count}
                </span>
              ))}
          </div>
        </div>
      )}

      {error && (
        <div className="ov-error" role="alert">
          <AlertTriangle size={15} /> {error}
          <button type="button" onClick={() => void load(false)}>
            重试
          </button>
        </div>
      )}

      {loading && !view ? (
        <div className="ov-loading">
          <Loader2 size={18} className="spin" /> 正在整理收件箱…
        </div>
      ) : total === 0 ? (
        <div className="inbox-empty">
          <div className="inbox-empty-icon">
            <CheckCircle2 size={26} />
          </div>
          <h2>收件箱清空了</h2>
          <p>没有等你批准的计划、待审批操作、失败任务或待验收的交付。主控和验证者会继续在后台推进，有新事项时会自动出现并计数。</p>
          <div className="ov-empty-actions">
            <Button variant="primary" icon={<ArrowRight size={14} />} onClick={() => navigate('/board')}>
              看看团队进度
            </Button>
            <Button variant="ghost" onClick={() => navigate('/chat')}>
              去对话
            </Button>
          </div>
        </div>
      ) : (
        <div className="inbox-groups">
          {groups
            .filter((g) => g.items.length > 0)
            .map((g) => (
              <section key={g.key} className={cx('inbox-group', GROUP_TONE[g.key])} aria-label={g.label}>
                <header className="inbox-group-head">
                  <span className={cx('inbox-group-icon', GROUP_TONE[g.key])}>{GROUP_ICON[g.key]}</span>
                  <div className="inbox-group-title">
                    <h2>
                      {g.label} <span className="inbox-group-count">{g.count}</span>
                    </h2>
                    <p>{g.description}</p>
                  </div>
                </header>
                <div className="inbox-items">
                  {g.items.map((item) => (
                    <InboxCard
                      key={item.id}
                      item={item}
                      groupKey={g.key}
                      busy={busy}
                      onOpen={() => taskLink(item.taskId)}
                      onApproveOnce={(id) => void decide(id, 'approve_once', '已允许本次操作')}
                      onApproveSession={(id) => void decide(id, 'approve_session', '已允许并记住本次会话的同类操作')}
                      onDeny={(id) => void decide(id, 'deny', '已拒绝该操作')}
                    />
                  ))}
                </div>
              </section>
            ))}
        </div>
      )}

      {handled.length > 0 && (
        <section className="inbox-handled">
          <button type="button" className="inbox-handled-toggle" onClick={() => setShowHandled((v) => !v)} aria-expanded={showHandled}>
            <ChevronDown size={14} className={cx('inbox-handled-caret', showHandled && 'is-open')} />
            已处理记录
            <span className="inbox-handled-count">{handled.length}</span>
            <span className="inbox-handled-hint">计划批准、审批决定与验收都会留痕</span>
          </button>
          {showHandled && (
            <ul className="inbox-handled-list">
              {handled.map((h) => (
                <li key={h.id}>
                  <button type="button" className="inbox-handled-row" disabled={!h.taskId} onClick={() => h.taskId && taskLink(h.taskId)}>
                    <span className={cx('inbox-handled-action', h.action === '计划批准' ? 'is-plan' : h.action.includes('拒绝') || h.action.includes('打回') ? 'is-deny' : 'is-ok')}>
                      {h.action}
                    </span>
                    <span className="inbox-handled-main">
                      <span className="inbox-handled-task">{h.taskTitle}</span>
                      <span className="inbox-handled-detail">{h.detail}</span>
                    </span>
                    <span className="inbox-handled-time">{relativeTime(h.at)}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}
    </div>
  );
}

interface InboxCardProps {
  item: InboxItem;
  groupKey: InboxGroup['key'];
  busy: string | null;
  onOpen: () => void;
  onApproveOnce: (approvalId: string) => void;
  onApproveSession: (approvalId: string) => void;
  onDeny: (approvalId: string) => void;
}

function InboxCard({ item, groupKey, busy, onOpen, onApproveOnce, onApproveSession, onDeny }: InboxCardProps) {
  const approvalId = item.approvalId ?? '';
  const pending = busy === approvalId;
  return (
    <article className={cx('inbox-card', GROUP_TONE[groupKey])}>
      <div className="inbox-card-rail" aria-hidden="true" />
      <div className="inbox-card-body">
        <div className="inbox-card-top">
          <button type="button" className="inbox-card-title" onClick={onOpen}>
            {item.taskTitle || '未命名任务'}
          </button>
          <span className="inbox-card-time">
            <Clock3 size={11} /> {relativeTime(item.createdAt)}
          </span>
        </div>
        <div className="inbox-card-summary">{item.summary}</div>
        {item.detail && <div className="inbox-card-detail">{item.detail.length > 260 ? `${truncate(item.detail, 260)}` : item.detail}</div>}
        <div className="inbox-card-actions">
          <span className="inbox-card-kind">{GROUP_ACTION[groupKey]}</span>
          <div className="inbox-card-buttons">
            {groupKey === 'approval' && approvalId ? (
              <>
                <Button variant="primary" size="sm" icon={<Check size={13} />} disabled={pending} onClick={() => onApproveOnce(approvalId)}>
                  允许本次
                </Button>
                <Button variant="secondary" size="sm" icon={<ShieldCheck size={13} />} disabled={pending} onClick={() => onApproveSession(approvalId)}>
                  本会话内都允许
                </Button>
                <Button variant="danger-ghost" size="sm" icon={<X size={13} />} disabled={pending} onClick={() => onDeny(approvalId)}>
                  拒绝
                </Button>
              </>
            ) : (
              <Button variant="primary" size="sm" icon={<ArrowRight size={13} />} onClick={onOpen}>
                {groupKey === 'plan' ? '查看并确认计划' : groupKey === 'acceptance' ? '查看改动并验收' : '查看并处理'}
              </Button>
            )}
            {groupKey === 'approval' && pending && <Loader2 size={14} className="spin" />}
          </div>
        </div>
      </div>
    </article>
  );
}
