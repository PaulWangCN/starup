import { memo, useCallback, useEffect, useMemo, useState } from 'react';
import '../styles/overview.css';
import {
  AlertTriangle,
  ArrowRight,
  Check,
  CheckCircle2,
  ChevronDown,
  Clock3,
  Inbox as InboxIcon,
  Lightbulb,
  Loader2,
  MessageCircleQuestion,
  Megaphone,
  RefreshCw,
  ShieldCheck,
  SquareKanban,
  X,
} from 'lucide-react';
import { api, errMsg } from '../api';
import type { ApprovalDecision, InboxGroup, InboxItem, InboxView } from '../types';
import { Button } from '../components/ui';
import { useToast } from '../components/ToastProvider';
import { useInvalidate } from '../lib/events';
import { cx } from '../lib/cx';
import { relativeTime, truncate } from '../lib/format';
import { keepIfSame } from '../lib/snapshot';
import { navigate } from '../router';

/** 收件箱收敛三类需要你关注的事：待审批（approvals）、等你回复/回答（waiting）与总控汇报（TaskReport）。旧的计划/失败/验收自动通知一律过滤。 */
type InboxKey = 'approval' | 'report' | 'waiting';

/** 收件箱分组视图：waiting 分组由后端新增，共享类型合并前先用本地宽松键承接。 */
type InboxGroupView = Omit<InboxGroup, 'key' | 'items'> & { key: InboxKey; items: InboxItem[] };

const ALLOWED_GROUPS: InboxKey[] = ['approval', 'waiting', 'report'];

const isInboxKey = (key: string): key is InboxKey => key === 'approval' || key === 'report' || key === 'waiting';

const GROUP_ICON: Record<InboxKey, React.ReactNode> = {
  approval: <ShieldCheck aria-hidden="true" size={16} />,
  report: <Megaphone aria-hidden="true" size={16} />,
  waiting: <MessageCircleQuestion aria-hidden="true" size={16} />,
};

const GROUP_TONE: Record<InboxKey, string> = {
  approval: 'is-approval',
  report: 'is-report',
  waiting: 'is-waiting',
};

const GROUP_ACTION: Record<InboxKey, string> = {
  approval: '待你审批',
  report: '总控汇报',
  waiting: '等你回复',
};

const GROUP_FALLBACK_LABEL: Record<InboxKey, string> = {
  approval: '待你审批',
  report: '总控汇报',
  waiting: '等你回复',
};

const GROUP_FALLBACK_DESC: Record<InboxKey, string> = {
  approval: '总控或子代理请求执行需要你确认的操作。',
  report: '总控在关键节点提交的进展、结论与需要你了解的事项。',
  waiting: '总控在任务对话里等你回复，或对话里有问题需要你回答。',
};

/**
 * 收件箱条目的跳转目标契约定在共享类型 InboxItem 上：普通对话页里 ask_user 产生的提问
 * 带 targetKind='chat' 与 sessionId，跳 /chat/:sessionId；其余（缺省或 targetKind='task'）
 * 按任务条目跳 /tasks/:taskId。
 */

/** 对话类提问返回其 sessionId，其它条目返回 null。 */
function chatSessionOf(item: InboxItem): string | null {
  return item.targetKind === 'chat' && item.sessionId ? item.sessionId : null;
}

function isChatInboxItem(item: InboxItem): boolean {
  return !!chatSessionOf(item);
}

/** 按条目类型打开：对话提问 → 对应对话；任务条目 → 任务主页。 */
function openInboxItem(item: InboxItem) {
  const sessionId = chatSessionOf(item);
  if (sessionId) {
    navigate(`/chat/${encodeURIComponent(sessionId)}`);
    return;
  }
  taskLink(item.taskId);
}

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
    if (!silent) setLoading(true);
    const [inboxRes] = await Promise.allSettled([api.getInbox()]);
    if (inboxRes.status === 'fulfilled') {
      setView((prev) => keepIfSame(prev, inboxRes.value));
      setError(null);
    } else if (!silent) {
      setError(errMsg(inboxRes.reason, '加载收件箱失败'));
    }
    if (!silent) setLoading(false);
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

  const decide = useCallback(
    async (approvalId: string, decision: ApprovalDecision, label: string) => {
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
    },
    [load, toast],
  );

  /**
   * 兼容两种响应形态：groups 分组，或只有扁平 items。
   * 同时兜底过滤旧后端可能仍返回的 plan/failure/acceptance 自动通知。
   */
  const groups = useMemo<InboxGroupView[]>(() => {
    const raw: InboxGroup[] = view?.groups?.length
      ? view.groups
      : (() => {
          const items = view?.items ?? [];
          return ALLOWED_GROUPS.map((key) => ({
            key,
            label: GROUP_FALLBACK_LABEL[key],
            description: GROUP_FALLBACK_DESC[key],
            count: items.filter((it) => it.group === key).length,
            items: items.filter((it) => it.group === key),
          })) as InboxGroup[];
        })();
    return raw
      .filter((g) => isInboxKey(g.key))
      .map((g) => {
        const key = g.key as InboxKey;
        const items = (g.items ?? []).filter((it) => {
          if (it.group) return (it.group as string) === key;
          if (key === 'waiting') return !it.approvalId && !it.reportId;
          return key === 'approval' ? !!it.approvalId : !!it.reportId;
        });
        return {
          ...g,
          key,
          label: g.label || GROUP_FALLBACK_LABEL[key],
          description: g.description || GROUP_FALLBACK_DESC[key],
          count: items.length,
          items,
        };
      })
      .filter((g) => g.items.length > 0);
  }, [view?.groups, view?.items]);
  const pendingTotal = groups.reduce((sum, g) => sum + g.items.length, 0);
  const handled = useMemo(
    () =>
      [...(view?.handled ?? [])]
        .filter((h) => !/计划|规划|验收|失败/.test(h.action ?? ''))
        .sort((a, b) => b.at - a.at),
    [view?.handled],
  );

  return (
    <div className="inbox-page">
      <header className="page-head">
        <div className="page-head-main">
          <div className="page-title-row">
            <span className="page-title-icon" aria-hidden="true">
              <InboxIcon aria-hidden="true" size={18} />
            </span>
            <h1 className="page-title">收件箱</h1>
          </div>
          <p className="page-desc">只收敛三类需要你关注的事：待你审批的操作、等你回复的问题，以及总控提交的汇报；其余进度去任务主页或看板看。</p>
        </div>
        <div className="page-head-actions">
          <Button variant="ghost" size="sm" icon={<RefreshCw aria-hidden="true" size={13} className={cx(refreshing && 'spin')} />} onClick={() => void refresh()}>
            刷新
          </Button>
          <Button variant="ghost" size="sm" icon={<InboxIcon aria-hidden="true" size={13} />} onClick={() => navigate('/board')}>
            回看板
          </Button>
        </div>
      </header>

      {pendingTotal > 0 && (
        <div className="inbox-summary">
          <div className="inbox-summary-main">
            <span className="inbox-summary-count">{pendingTotal}</span>
            <span>件待你处理</span>
          </div>
          <div className="inbox-summary-chips">
            {groups
              .filter((g) => g.count > 0)
              .map((g) => (
                  <span key={g.key} className={cx('inbox-chip', GROUP_TONE[g.key as InboxKey])}>
                    {GROUP_ICON[g.key as InboxKey]} {g.label} {g.count}
                </span>
              ))}
          </div>
        </div>
      )}

      {error && (
        <div className="ov-error" role="alert">
          <AlertTriangle aria-hidden="true" size={15} /> {error}
          <button type="button" onClick={() => void load(false)}>
            重试
          </button>
        </div>
      )}

      {loading && !view ? (
        <div className="ov-loading">
          <Loader2 aria-hidden="true" size={18} className="spin" /> 正在整理收件箱…
        </div>
      ) : pendingTotal === 0 ? (
        <div className="inbox-empty">
          <div className="inbox-empty-icon">
            <CheckCircle2 aria-hidden="true" size={26} />
          </div>
          <h2>收件箱清空了</h2>
          <p>没有等你回答的问题、待审批的操作，也没有总控提交的新汇报。总控和子代理会继续在后台推进任务，有新事项时会自动出现并计数。</p>
          <div className="ov-empty-actions">
            <Button variant="primary" icon={<ArrowRight aria-hidden="true" size={14} />} onClick={() => navigate('/board')}>
              看看团队进度
            </Button>
            <Button variant="ghost" onClick={() => navigate('/chat')}>
              去对话
            </Button>
          </div>
        </div>
      ) : (
        <div className="inbox-groups">
          {groups.map((g) => {
            const key = g.key as InboxKey;
            return (
              <section key={g.key} className={cx('inbox-group', GROUP_TONE[key])} aria-label={g.label}>
                <header className="inbox-group-head">
                  <span className={cx('inbox-group-icon', GROUP_TONE[key])}>{GROUP_ICON[key]}</span>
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
                      groupKey={key}
                      pending={!!item.approvalId && busy === item.approvalId}
                      onOpen={openInboxItem}
                      onDecide={decide}
                    />
                  ))}
                </div>
              </section>
            );
          })}
        </div>
      )}

      {handled.length > 0 && (
        <section className="inbox-handled">
          <button type="button" className="inbox-handled-toggle" onClick={() => setShowHandled((v) => !v)} aria-expanded={showHandled}>
            <ChevronDown aria-hidden="true" size={14} className={cx('inbox-handled-caret', showHandled && 'is-open')} />
            已处理记录
            <span className="inbox-handled-count">{handled.length}</span>
            <span className="inbox-handled-hint">审批决定与打回记录都会留痕</span>
          </button>
          {showHandled && (
            <ul className="inbox-handled-list">
              {handled.map((h) => (
                <li key={h.id}>
                  <button type="button" className="inbox-handled-row" disabled={!h.taskId} onClick={() => h.taskId && taskLink(h.taskId)}>
                    <span className={cx('inbox-handled-action', h.action.includes('拒绝') || h.action.includes('打回') ? 'is-deny' : 'is-ok')}>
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
  groupKey: InboxKey;
  pending: boolean;
  onOpen: (item: InboxItem) => void;
  onDecide: (approvalId: string, decision: ApprovalDecision, label: string) => void;
}

const InboxCard = memo(function InboxCard({ item, groupKey, pending, onOpen, onDecide }: InboxCardProps) {
  const approvalId = item.approvalId ?? '';
  const isReport = groupKey === 'report';
  const isWaiting = groupKey === 'waiting';
  const isSummaryTitle = isReport || isWaiting;
  /** waiting 分组里来自普通对话页 ask_user 的提问：走对话跳转，而不是任务主页。 */
  const isChatWaiting = isWaiting && isChatInboxItem(item);
  /** waiting 分组里交付失败 / 合并冲突待处理条目（后端 id 约定 `delivery:<taskId>`）。 */
  const isDeliveryWaiting = isWaiting && !isChatWaiting && item.id.startsWith('delivery:');
  const targetTitle = isChatWaiting ? '打开这段对话' : isDeliveryWaiting ? '打开所属任务处理交付' : '打开所属任务对话';
  return (
    <article className={cx('inbox-card', GROUP_TONE[groupKey])}>
      <div className="inbox-card-rail" aria-hidden="true" />
      <div className="inbox-card-body">
        <div className="inbox-card-top">
          {isSummaryTitle ? (
            <span className="inbox-card-title is-static">
              {item.summary ||
                (isChatWaiting
                  ? 'AI 在等你回答'
                  : isDeliveryWaiting
                    ? '交付失败 / 合并冲突待你处理'
                    : isWaiting
                      ? '总控在等你回复'
                      : '总控汇报')}
            </span>
          ) : (
            <button type="button" className="inbox-card-title" onClick={() => onOpen(item)}>
              {item.taskTitle || '未命名任务'}
            </button>
          )}
          <span className="inbox-card-time">
            <Clock3 aria-hidden="true" size={11} /> {relativeTime(item.createdAt)}
          </span>
        </div>
        {isSummaryTitle && (
          <button type="button" className="inbox-report-task" onClick={() => onOpen(item)} title={targetTitle}>
            {isChatWaiting ? (
              <MessageCircleQuestion aria-hidden="true" size={12} />
            ) : isDeliveryWaiting ? (
              <AlertTriangle aria-hidden="true" size={12} />
            ) : (
              <SquareKanban aria-hidden="true" size={12} />
            )}
            <span>{item.taskTitle || (isChatWaiting ? '未命名对话' : '未命名任务')}</span>
            <ArrowRight aria-hidden="true" size={12} />
          </button>
        )}
        <div className="inbox-card-summary">{isSummaryTitle ? item.detail || '' : item.summary}</div>
        {isReport ? (
          <ReportBody text={item.rationale} />
        ) : (
          !isWaiting && item.detail && <div className="inbox-card-detail">{item.detail.length > 260 ? `${truncate(item.detail, 260)}` : item.detail}</div>
        )}
        {groupKey === 'approval' && <ApprovalRationale text={item.rationale} />}
        <div className="inbox-card-actions">
          <span className="inbox-card-kind">{GROUP_ACTION[groupKey]}</span>
          <div className="inbox-card-buttons">
            {groupKey === 'approval' && approvalId ? (
              <>
                <Button
                  variant="primary"
                  size="sm"
                  icon={<Check aria-hidden="true" size={13} />}
                  disabled={pending}
                  onClick={() => onDecide(approvalId, 'approve_once', '已允许本次操作')}
                >
                  允许本次
                </Button>
                <Button
                  variant="secondary"
                  size="sm"
                  icon={<ShieldCheck aria-hidden="true" size={13} />}
                  disabled={pending}
                  onClick={() => onDecide(approvalId, 'approve_session', '已允许并记住本次会话的同类操作')}
                >
                  本会话内都允许
                </Button>
                <Button
                  variant="secondary"
                  size="sm"
                  icon={<ShieldCheck aria-hidden="true" size={13} />}
                  disabled={pending}
                  title="本任务 7 天内，同类操作自动允许"
                  onClick={() => onDecide(approvalId, 'approve_task', '已允许本任务内的同类操作（7 天内有效）')}
                >
                  本任务内都允许
                </Button>
                <Button
                  variant="secondary"
                  size="sm"
                  icon={<ShieldCheck aria-hidden="true" size={13} />}
                  disabled={pending}
                  title="本工作区 30 天内，同类操作自动允许（可在设置中撤销）"
                  onClick={() => onDecide(approvalId, 'approve_workspace', '已允许本工作区内的同类操作（30 天内有效）')}
                >
                  本工作区都允许
                </Button>
                <Button
                  variant="danger-ghost"
                  size="sm"
                  icon={<X aria-hidden="true" size={13} />}
                  disabled={pending}
                  onClick={() => onDecide(approvalId, 'deny', '已拒绝该操作')}
                >
                  拒绝
                </Button>
              </>
            ) : (
              <Button
                variant="primary"
                size="sm"
                icon={
                  isChatWaiting ? (
                    <MessageCircleQuestion aria-hidden="true" size={13} />
                  ) : isDeliveryWaiting ? (
                    <AlertTriangle aria-hidden="true" size={13} />
                  ) : (
                    <ArrowRight aria-hidden="true" size={13} />
                  )
                }
                title={isChatWaiting ? '打开这段对话' : isDeliveryWaiting ? '打开所属任务，查看冲突' : undefined}
                ariaLabel={isChatWaiting ? '去对话里回答' : isDeliveryWaiting ? '去任务里处理交付' : undefined}
                onClick={() => onOpen(item)}
              >
                {isReport
                  ? '进入任务对话查看'
                  : isChatWaiting
                    ? '去对话里回答'
                    : isDeliveryWaiting
                      ? '去任务里处理交付'
                      : isWaiting
                        ? '去任务里回复'
                        : '查看并处理'}
              </Button>
            )}
            {groupKey === 'approval' && pending && <Loader2 aria-hidden="true" size={14} className="spin" />}
          </div>
        </div>
      </div>
    </article>
  );
});

const REPORT_BODY_COLLAPSED_CHARS = 260;

/** 总控汇报正文：可折叠展开，纯文本保留换行。 */
function ReportBody({ text }: { text?: string | null }) {
  const [open, setOpen] = useState(false);
  const full = (text ?? '').trim();
  if (!full) return null;
  const collapsible = full.length > REPORT_BODY_COLLAPSED_CHARS;
  const shown = collapsible && !open ? `${truncate(full, REPORT_BODY_COLLAPSED_CHARS)}` : full;
  return (
    <div className="inbox-report-body">
      <p>{shown}</p>
      {collapsible && (
        <button type="button" className="inbox-rationale-toggle" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
          {open ? '收起正文' : '展开完整汇报'}
        </button>
      )}
    </div>
  );
}

const RATIONALE_COLLAPSED_CHARS = 220;

/** 审批卡片里的「为什么这样做」：展示 Agent 本轮输出；没有说明时给出温和空态而不是隐藏或报错。 */
function ApprovalRationale({ text }: { text?: string | null }) {
  const [open, setOpen] = useState(false);
  const full = (text ?? '').trim();
  if (!full) {
    return (
      <div className="inbox-rationale is-empty">
        <div className="inbox-rationale-head">
          <Lightbulb size={12} aria-hidden="true" />
          <span className="inbox-rationale-label">为什么这样做</span>
        </div>
        <p className="inbox-rationale-empty">Agent 未附执行说明（本轮可能只发起了工具调用，没有输出文字说明）。</p>
      </div>
    );
  }
  const collapsible = full.length > RATIONALE_COLLAPSED_CHARS;
  const shown = collapsible && !open ? truncate(full, RATIONALE_COLLAPSED_CHARS) : full;
  return (
    <div className="inbox-rationale">
      <div className="inbox-rationale-head">
        <Lightbulb size={12} aria-hidden="true" />
        <span className="inbox-rationale-label">为什么这样做</span>
        <span className="inbox-rationale-from">Agent 本轮说明</span>
      </div>
      <p className="inbox-rationale-text">{shown}</p>
      {collapsible && (
        <button
          type="button"
          className="inbox-rationale-toggle"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
        >
          {open ? '收起说明' : '展开完整说明'}
        </button>
      )}
    </div>
  );
}
