import { useEffect, useRef, useState } from 'react';
import { AlertTriangle, Check, ChevronDown, MessageSquare, ShieldAlert, ShieldCheck, X } from 'lucide-react';
import { api, errMsg } from '../../api';
import { cx } from '../../lib/cx';
import type { ApprovalDecision, ApprovalRequest } from '../../types';
import { Button } from '../ui';
import { useToast } from '../ToastProvider';

export interface ApprovalDockProps {
  /** 当前会话待处理的审批请求（父级已按 sessionId 过滤） */
  approvals: ApprovalRequest[];
  /** 决定成功后的回调：父级据此立即刷新审批列表与会话快照 */
  onDecided?: (approval: ApprovalRequest, decision: ApprovalDecision) => void;
}

const RISK_LABEL: Record<string, string> = {
  low: '低风险',
  medium: '中风险',
  high: '高风险',
};

const CATEGORY_LABEL: Record<string, string> = {
  read: '读取',
  write: '写入',
  exec: '执行命令',
  network: '网络访问',
  publish: '发布',
  secrets: '密钥',
  delete: '删除',
};

/** 各决定对应的审计备注与成功提示（与任务页 / 收件箱保持同一语义）。 */
const DECISION_NOTE: Record<ApprovalDecision, string> = {
  approve_once: '',
  approve_session: '用户在会话页允许本会话后续同类操作',
  approve_task: '用户在会话页允许本任务后续同类操作',
  approve_workspace: '用户在会话页允许本工作区后续同类操作',
  deny: '用户在会话页拒绝',
};

const DECISION_DONE: Record<ApprovalDecision, string> = {
  approve_once: '已允许本次操作，Agent 会继续执行',
  approve_session: '已允许本会话内的同类操作（12 小时内有效）',
  approve_task: '已允许本任务内的同类操作（7 天内有效）',
  approve_workspace: '已允许本工作区内的同类操作（30 天内有效）',
  deny: '已拒绝该操作',
};

/**
 * 对话页「待审批操作」内联停靠栏（渲染于 Composer 上方）。
 * 让用户无需跳转收件箱或任务页即可授权 / 拒绝当前会话的审批请求；
 * 授权成功后后端会继续挂起的运行，并把该审批从 pending 列表中移除。
 */
export function ApprovalDock({ approvals, onDecided }: ApprovalDockProps) {
  if (approvals.length === 0) return null;
  return (
    <div className="chat-approval-dock" role="region" aria-label="需要你批准的操作">
      <div className="chat-approval-dock-head">
        <ShieldAlert size={14} aria-hidden="true" />
        <span>需要你批准的操作（{approvals.length}）</span>
        <span className="chat-approval-dock-sub">同意后 Agent 会继续执行，无需前往收件箱</span>
      </div>
      <div className="chat-approval-dock-list">
        {approvals.map((ap) => (
          <ApprovalDockCard key={ap.id} approval={ap} onDecided={onDecided} />
        ))}
      </div>
    </div>
  );
}

interface ApprovalDockCardProps {
  approval: ApprovalRequest;
  onDecided?: (approval: ApprovalRequest, decision: ApprovalDecision) => void;
}

function ApprovalDockCard({ approval: ap, onDecided }: ApprovalDockCardProps) {
  const toast = useToast();
  const [busy, setBusy] = useState<ApprovalDecision | null>(null);
  const [error, setError] = useState<string | null>(null);
  const busyRef = useRef(false);

  // 轮询会持续返回同一审批的新对象；仅在切换到另一条审批时重置卡片状态，避免打断正在进行的提交。
  useEffect(() => {
    busyRef.current = false;
    setBusy(null);
    setError(null);
  }, [ap.id]);

  const rationale = typeof ap.rationale === 'string' ? ap.rationale.trim() : '';

  const decide = async (decision: ApprovalDecision) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(decision);
    setError(null);
    try {
      await api.decideApproval(ap.id, decision, DECISION_NOTE[decision]);
      toast.success(DECISION_DONE[decision]);
      onDecided?.(ap, decision);
    } catch (e) {
      // 失败时保留卡片并展示错误，用户可重试
      setError(errMsg(e, '处理审批失败，请重试'));
    } finally {
      busyRef.current = false;
      setBusy(null);
    }
  };

  const disabled = busy !== null;

  return (
    <article className={cx('chat-approval-card', `is-${ap.risk}`)} aria-busy={disabled}>
      <div className="chat-approval-card-main">
        <div className="chat-approval-headline">
          <strong className="chat-approval-title">{ap.title}</strong>
          <span className={cx('chat-approval-risk', `is-${ap.risk}`)}>{RISK_LABEL[ap.risk] ?? ap.risk}</span>
        </div>
        <p className="chat-approval-meta">
          <span className="chat-approval-agent">{ap.agentName}</span>
          <span className="chat-approval-meta-sep" aria-hidden="true">
            ·
          </span>
          <span>影响：{ap.effect || '—'}</span>
          <span className="chat-approval-meta-sep" aria-hidden="true">
            ·
          </span>
          <span>类别：{CATEGORY_LABEL[ap.category] ?? ap.category}</span>
        </p>
        {/* 默认折叠也要能看清「要批准的是什么」：工具名与目标常驻一行，过长省略并可用 title 看全文 */}
        <p className="chat-approval-target-row">
          <span className="chat-approval-target-item">
            <span className="chat-approval-target-label">工具</span>
            <code className="chat-approval-tool" title={ap.toolName || undefined}>
              {ap.toolName || '—'}
            </code>
          </span>
          <span className="chat-approval-target-item">
            <span className="chat-approval-target-label">目标</span>
            <span className="chat-approval-target" title={ap.target || undefined}>
              {ap.target || '—'}
            </span>
          </span>
        </p>

        <details className="chat-approval-why">
          <summary className="chat-approval-summary">
            <span className="chat-approval-summary-label">
              <MessageSquare size={12} aria-hidden="true" /> 为什么这样做
            </span>
            <span className="chat-approval-peek">
              {rationale ? rationale.replace(/\s+/g, ' ') : 'Agent 未附执行说明'}
            </span>
            <ChevronDown size={13} className="chat-approval-chev" aria-hidden="true" />
          </summary>
          <div className="chat-approval-why-body">
            <p className={rationale ? undefined : 'is-empty'}>
              {rationale || 'Agent 未附执行说明（本轮可能只发起了工具调用，没有输出文字说明）。'}
            </p>
          </div>
        </details>

        <details className="chat-approval-detail">
          <summary className="chat-approval-summary">
            <span className="chat-approval-summary-label">查看动作与影响范围</span>
            <ChevronDown size={13} className="chat-approval-chev" aria-hidden="true" />
          </summary>
          <div className="chat-approval-detail-body">
            <dl>
              <dt>发起人</dt>
              <dd>{ap.agentName}</dd>
              <dt>工具</dt>
              <dd>
                <code>{ap.toolName}</code>
              </dd>
              <dt>动作标识</dt>
              <dd>
                <code>{ap.actionKey}</code>
              </dd>
              <dt>目标</dt>
              <dd>{ap.target || '—'}</dd>
              <dt>影响</dt>
              <dd>{ap.effect || '—'}</dd>
            </dl>
            {ap.detail && <pre>{ap.detail}</pre>}
            <div className="chat-approval-scope-extra">
              <Button
                size="sm"
                variant="ghost"
                disabled={disabled}
                title="本工作区 30 天内，后续同类动作不再逐次询问；可在设置中撤销"
                onClick={() => void decide('approve_workspace')}
              >
                本工作区都允许（30 天）
              </Button>
            </div>
          </div>
        </details>
      </div>

      <div className="chat-approval-actions">
        <Button
          size="sm"
          variant="primary"
          icon={<Check aria-hidden="true" size={13} />}
          loading={busy === 'approve_once'}
          disabled={disabled}
          onClick={() => void decide('approve_once')}
        >
          允许一次
        </Button>
        <Button
          size="sm"
          variant="secondary"
          icon={<ShieldCheck aria-hidden="true" size={13} />}
          loading={busy === 'approve_session'}
          disabled={disabled}
          title="当前会话内，后续同类动作不再逐次询问（12 小时内有效）"
          onClick={() => void decide('approve_session')}
        >
          本会话内都允许
        </Button>
        {ap.taskId && (
          <Button
            size="sm"
            variant="secondary"
            icon={<ShieldCheck aria-hidden="true" size={13} />}
            loading={busy === 'approve_task'}
            disabled={disabled}
            title="本任务 7 天内，后续同类动作不再逐次询问；可在设置中撤销"
            onClick={() => void decide('approve_task')}
          >
            本任务内都允许
          </Button>
        )}
        <Button
          size="sm"
          variant="danger-ghost"
          icon={<X aria-hidden="true" size={13} />}
          loading={busy === 'deny'}
          disabled={disabled}
          onClick={() => void decide('deny')}
        >
          拒绝
        </Button>
      </div>

      {error && (
        <div className="chat-approval-error" role="alert">
          <AlertTriangle size={12} aria-hidden="true" />
          <span>{error}</span>
        </div>
      )}
    </article>
  );
}
