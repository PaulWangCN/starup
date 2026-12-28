import { AlertTriangle, CheckCircle2, GitBranch, Loader2, RefreshCw, Upload } from 'lucide-react';
import type { TaskDeliveryView } from '../../types';
import { cx } from '../../lib/cx';

/** 验收通过后的自动交付阶段文案。 */
function stageText(d: TaskDeliveryView): string {
  switch (d.status) {
    case 'pending':
      return '等待开始自动交付…';
    case 'committing':
      return '正在提交改动…';
    case 'merging':
      return '正在合并到主分支…';
    case 'pushing':
      return '正在推送到远端…';
    case 'done':
      return '自动交付完成';
    case 'failed':
      return '自动交付失败';
    case 'skipped':
      return '无改动，无需交付';
    default:
      return '自动交付中…';
  }
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/** 交付时间戳：MM-DD HH:mm（本地时区）。 */
export function fmtDeliveryTime(ts: number | null | undefined): string {
  if (!ts) return '';
  const d = new Date(ts);
  return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function shortHash(commit: string | null | undefined): string {
  return commit ? commit.slice(0, 8) : '';
}

function isActiveDelivery(d: TaskDeliveryView | null | undefined): boolean {
  return !!d && (d.status === 'pending' || d.status === 'committing' || d.status === 'merging' || d.status === 'pushing');
}

/** 路由信息：任务分支 → 主分支。 */
function branchLine(d: TaskDeliveryView): string {
  const base = d.baseBranch || '主分支';
  const branch = d.branch || '任务分支';
  return `${branch} → ${base}`;
}

export interface DeliveryChipProps {
  delivery: TaskDeliveryView | null | undefined;
  acceptedAt?: number | null;
}

/** 任务头部的小型交付状态徽标（仅在有验收或交付记录时渲染）。 */
export function DeliveryChip({ delivery, acceptedAt }: DeliveryChipProps) {
  if (!delivery) {
    if (!acceptedAt) return null;
    return (
      <span className="task-delivery-chip is-active" title="验收通过，正在自动交付">
        <Loader2 size={11} className="task-delivery-spin" aria-hidden="true" />
        <span>自动交付中…</span>
      </span>
    );
  }
  if (delivery.status === 'done') {
    return (
      <span className="task-delivery-chip is-done" title={`已自动提交、合并到 ${delivery.baseBranch || '主分支'} 并推送${delivery.commit ? ` ${delivery.commit}` : ''}`}>
        <CheckCircle2 size={11} aria-hidden="true" />
        <span>已交付{delivery.commit ? ` ${shortHash(delivery.commit)}` : ''}</span>
      </span>
    );
  }
  if (delivery.status === 'failed') {
    return (
      <span className="task-delivery-chip is-failed" title={delivery.error || '自动交付失败'}>
        <AlertTriangle size={11} aria-hidden="true" />
        <span>交付失败</span>
      </span>
    );
  }
  if (delivery.status === 'skipped') {
    return (
      <span className="task-delivery-chip is-skipped" title="无改动，无需交付">
        <span>无改动，无需交付</span>
      </span>
    );
  }
  return (
    <span className="task-delivery-chip is-active" title={stageText(delivery)}>
      <Loader2 size={11} className="task-delivery-spin" aria-hidden="true" />
      <span>{delivery.status === 'pushing' ? '正在推送…' : delivery.status === 'merging' ? '正在合并…' : delivery.status === 'committing' ? '正在提交…' : '自动交付中…'}</span>
    </span>
  );
}

export interface TaskDeliveryStatusProps {
  delivery: TaskDeliveryView | null | undefined;
  acceptedAt?: number | null;
  busy?: boolean;
  onRetry: () => void;
}

/**
 * 验收区域的自动交付状态卡：
 * - done：已自动提交、合并到主分支并推送 + 提交短哈希 / 推送时间；
 * - 进行中：阶段文案 + spinner；
 * - failed：红色错误摘要 + 「重试交付」；
 * - skipped：无改动，无需交付；
 * - null 且已验收：占位「验收通过，正在自动交付…」。
 */
export function TaskDeliveryStatus({ delivery, acceptedAt, busy, onRetry }: TaskDeliveryStatusProps) {
  if (!delivery && !acceptedAt) return null;

  const active = delivery ? isActiveDelivery(delivery) : true;
  const status = delivery?.status ?? 'pending';
  const base = delivery?.baseBranch || '主分支';
  const hash = shortHash(delivery?.commit);

  return (
    <div
      className={cx(
        'task-delivery',
        `is-${status}`,
        delivery && delivery.status === 'done' && 'is-done',
        delivery && delivery.status === 'failed' && 'is-failed',
      )}
      aria-live="polite"
    >
      <div className="task-delivery-head">
        <span className="task-delivery-title">
          {status === 'done' ? (
            <CheckCircle2 size={14} aria-hidden="true" />
          ) : status === 'failed' ? (
            <AlertTriangle size={14} aria-hidden="true" />
          ) : active ? (
            <Loader2 size={14} className="task-delivery-spin" aria-hidden="true" />
          ) : (
            <GitBranch size={14} aria-hidden="true" />
          )}
          <span>自动交付</span>
        </span>
        {delivery && (delivery.attempts > 1 || delivery.branch || delivery.baseBranch) ? (
          <span className="task-delivery-meta">
            {delivery.branch || delivery.baseBranch ? <span>{branchLine(delivery)}</span> : null}
            {delivery.attempts > 1 ? <span>第 {delivery.attempts} 次尝试</span> : null}
          </span>
        ) : null}
      </div>

      {status === 'done' ? (
        <div className="task-delivery-body is-done">
          <p className="task-delivery-main">
            已自动提交、合并到 <code className="task-delivery-code">{base}</code> 并推送
            {hash ? (
              <>
                {' '}
                <code className="task-delivery-code" title={delivery?.commit || ''}>{hash}</code>
              </>
            ) : null}
          </p>
          <p className="task-delivery-sub">
            <Upload size={11} aria-hidden="true" />
            {delivery?.pushedAt ? <span>推送于 {fmtDeliveryTime(delivery.pushedAt)}</span> : <span>已推送到远端</span>}
            {delivery?.commit ? <span className="task-delivery-commit-full" title={delivery.commit}>{delivery.commit}</span> : null}
          </p>
        </div>
      ) : status === 'failed' ? (
        <div className="task-delivery-body is-failed">
          <pre className="task-delivery-error" role="alert">{delivery?.error?.trim() || '自动交付失败，未返回错误详情。'}</pre>
          <div className="task-delivery-failed-row">
            <span className="task-delivery-sub">
              {delivery?.branch || delivery?.baseBranch ? <span>{branchLine(delivery)}</span> : null}
              {delivery?.attempts ? <span>已尝试 {delivery.attempts} 次</span> : null}
              {delivery?.commit ? <code className="task-delivery-code" title={delivery.commit}>{shortHash(delivery.commit)}</code> : null}
            </span>
            <button
              type="button"
              className="task-delivery-retry"
              onClick={onRetry}
              disabled={!!busy}
              title="重新执行 提交 → 合并 → 推送"
            >
              <RefreshCw size={12} className={busy ? 'task-delivery-spin' : undefined} aria-hidden="true" />
              <span>重试交付</span>
            </button>
          </div>
        </div>
      ) : status === 'skipped' ? (
        <div className="task-delivery-body is-skipped">
          <p className="task-delivery-main">无改动，无需交付</p>
          <p className="task-delivery-sub">
            {delivery?.branch || delivery?.baseBranch ? <span>{branchLine(delivery)}</span> : null}
            {delivery?.updatedAt ? <span>检查于 {fmtDeliveryTime(delivery.updatedAt)}</span> : null}
          </p>
        </div>
      ) : (
        <div className="task-delivery-body is-active">
          <p className="task-delivery-main">
            {delivery ? stageText(delivery) : '验收通过，正在自动交付…'}
          </p>
          <p className="task-delivery-sub">
            <span>提交 → 合并到 {base} → 推送</span>
            {delivery?.branch ? <span>任务分支 {delivery.branch}</span> : null}
            {delivery?.updatedAt ? <span>{fmtDeliveryTime(delivery.updatedAt)}</span> : null}
          </p>
        </div>
      )}
    </div>
  );
}
