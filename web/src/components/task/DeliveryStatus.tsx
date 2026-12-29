import { AlertTriangle, Check, CheckCircle2, Loader2, Minus, RefreshCw } from 'lucide-react';
import type { TaskDeliveryView } from '../../types';
import { Badge, Button } from '../ui';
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

/** 交付路线：任务分支 → 主分支；同分支交付（直接在任务分支上提交）只显示一次。 */
function routeText(d: TaskDeliveryView): string {
  const base = d.baseBranch || '';
  const branch = d.branch || '';
  if (branch && base && branch !== base) return `${branch} → ${base}`;
  return branch || base || '';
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
    const title = delivery.pushedAt
      ? `已自动提交、合并到 ${delivery.baseBranch || '主分支'} 并推送${delivery.commit ? ` ${delivery.commit}` : ''}`
      : `未配置远端 origin，提交已保存在本地${delivery.branch ? `分支 ${delivery.branch}` : ''}${delivery.commit ? ` ${delivery.commit}` : ''}`;
    return (
      <span className="task-delivery-chip is-done" title={title}>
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

export interface DeliveryStatusBadgeProps {
  delivery: TaskDeliveryView | null | undefined;
  acceptedAt?: number | null;
}

/** 已验收交付模块右上角的状态徽章：一眼看出交付是完成、进行中、失败还是无需交付。 */
export function DeliveryStatusBadge({ delivery, acceptedAt }: DeliveryStatusBadgeProps) {
  if (!delivery) {
    if (!acceptedAt) return null;
    return (
      <Badge variant="accent" icon={<Loader2 size={11} className="task-delivery-spin" aria-hidden="true" />}>
        等待自动交付
      </Badge>
    );
  }
  switch (delivery.status) {
    case 'done':
      return delivery.pushedAt ? (
        <Badge variant="success" icon={<CheckCircle2 size={11} aria-hidden="true" />}>
          已推送到远端
        </Badge>
      ) : (
        <Badge
          variant="success"
          icon={<CheckCircle2 size={11} aria-hidden="true" />}
          title="未配置远端 origin，提交已保存在本地分支"
        >
          已保存在本地
        </Badge>
      );
    case 'failed':
      return (
        <Badge variant="danger" icon={<AlertTriangle size={11} aria-hidden="true" />}>
          交付失败
        </Badge>
      );
    case 'skipped':
      return (
        <Badge variant="neutral" icon={<Minus size={11} aria-hidden="true" />}>
          无需交付
        </Badge>
      );
    case 'committing':
      return (
        <Badge variant="accent" icon={<Loader2 size={11} className="task-delivery-spin" aria-hidden="true" />}>
          正在提交
        </Badge>
      );
    case 'merging':
      return (
        <Badge variant="accent" icon={<Loader2 size={11} className="task-delivery-spin" aria-hidden="true" />}>
          正在合并
        </Badge>
      );
    case 'pushing':
      return (
        <Badge variant="accent" icon={<Loader2 size={11} className="task-delivery-spin" aria-hidden="true" />}>
          正在推送
        </Badge>
      );
    default:
      return (
        <Badge variant="accent" icon={<Loader2 size={11} className="task-delivery-spin" aria-hidden="true" />}>
          等待自动交付
        </Badge>
      );
  }
}

type StepState = 'done' | 'active' | 'todo' | 'skipped';

interface DeliveryStepView {
  key: string;
  label: string;
  state: StepState;
  caption: string;
}

/** 把交付状态映射成「提交 →（合并）→ 推送」三段进度；失败/跳过不画进度条。 */
function buildDeliverySteps(d: TaskDeliveryView | null | undefined): DeliveryStepView[] {
  if (!d) return [];
  const status = d.status;
  if (status === 'failed' || status === 'skipped') return [];
  // 直接在任务所在分支交付（direct 模式）时没有单独的合并步骤。
  const direct = !!d.branch && !!d.baseBranch && d.branch === d.baseBranch && status !== 'merging';
  const committed = status === 'merging' || status === 'pushing' || status === 'done';
  const merged = status === 'pushing' || status === 'done';
  const commitState: StepState = committed ? 'done' : status === 'committing' ? 'active' : 'todo';
  const mergeState: StepState = merged ? 'done' : status === 'merging' ? 'active' : 'todo';
  const pushState: StepState =
    status === 'pushing' ? 'active' : status === 'done' ? (d.pushedAt ? 'done' : 'skipped') : 'todo';
  const caption = (state: StepState, key: string): string => {
    switch (state) {
      case 'done':
        return '已完成';
      case 'active':
        return '进行中';
      case 'skipped':
        return key === 'push' ? '未推送' : '已跳过';
      default:
        return '等待';
    }
  };
  const raw: Array<{ key: string; label: string; state: StepState }> = [
    { key: 'commit', label: '提交', state: commitState },
  ];
  if (!direct) raw.push({ key: 'merge', label: '合并', state: mergeState });
  raw.push({ key: 'push', label: '推送', state: pushState });
  return raw.map((s) => ({ ...s, caption: caption(s.state, s.key) }));
}

/** 可核查的交付事实：分支路径、短 commit、推送/更新时间、尝试次数。 */
function DeliveryFacts({ delivery }: { delivery: TaskDeliveryView | null | undefined }) {
  if (!delivery) return null;
  const status = delivery.status;
  const route = routeText(delivery);
  const items: Array<{ key: string; label: string; value: string; mono?: boolean; title?: string }> = [];
  if (route) items.push({ key: 'route', label: '分支', value: route, mono: true, title: route });
  if (delivery.commit) {
    items.push({ key: 'commit', label: '提交', value: shortHash(delivery.commit), mono: true, title: delivery.commit });
  }
  if (status === 'done') {
    items.push({
      key: 'push',
      label: '推送',
      value: delivery.pushedAt ? fmtDeliveryTime(delivery.pushedAt) : '未配置远端',
    });
  }
  if (delivery.updatedAt) {
    const label = status === 'skipped' ? '检查于' : status === 'failed' ? '最近尝试' : '更新于';
    items.push({ key: 'updated', label, value: fmtDeliveryTime(delivery.updatedAt) });
  }
  if (delivery.attempts > 1) items.push({ key: 'attempts', label: '尝试', value: `第 ${delivery.attempts} 次` });
  if (items.length === 0) return null;
  return (
    <dl className="task-delivery-facts">
      {items.map((it) => (
        <div key={it.key} className="task-delivery-fact">
          <dt>{it.label}</dt>
          <dd className={cx(it.mono && 'is-mono')} title={it.title}>
            {it.value}
          </dd>
        </div>
      ))}
    </dl>
  );
}

export interface TaskDeliveryStatusProps {
  delivery: TaskDeliveryView | null | undefined;
  acceptedAt?: number | null;
  busy?: boolean;
  onRetry: () => void;
}

/**
 * 已验收交付模块里的自动交付区域：
 * - 进行中 / 完成：提交 → 合并 → 推送 三段进度 + 交付事实；
 * - failed：错误详情 + 「重试交付」；
 * - skipped：无改动，无需交付；
 * - 交付记录尚未落库：准备自动交付占位。
 */
export function TaskDeliveryStatus({ delivery, acceptedAt, busy, onRetry }: TaskDeliveryStatusProps) {
  if (!delivery && !acceptedAt) return null;
  const status = delivery?.status ?? 'pending';
  const steps = buildDeliverySteps(delivery);
  return (
    <div className={cx('task-delivery', `is-${status}`)} aria-live="polite">
      {!delivery && (
        <div className="task-delivery-pending">
          <Loader2 size={13} className="task-delivery-spin" aria-hidden="true" />
          <span>已接受交付，正在准备自动交付…</span>
        </div>
      )}

      {steps.length > 0 && (
        <div className="task-delivery-flow">
          <span className="task-delivery-eyebrow">自动交付</span>
          <ol className="task-delivery-steps" aria-label="自动交付进度">
            {steps.map((s) => (
              <li
                key={s.key}
                className={cx('task-delivery-step', `is-${s.state}`)}
                aria-current={s.state === 'active' ? 'step' : undefined}
              >
                <span className="task-delivery-step-mark" aria-hidden="true">
                  {s.state === 'done' ? (
                    <Check size={11} strokeWidth={3} />
                  ) : s.state === 'active' ? (
                    <Loader2 size={12} className="task-delivery-spin" />
                  ) : s.state === 'skipped' ? (
                    <Minus size={11} />
                  ) : (
                    <span className="task-delivery-step-dot" />
                  )}
                </span>
                <span className="task-delivery-step-label">{s.label}</span>
                <span className="task-delivery-step-caption">{s.caption}</span>
              </li>
            ))}
          </ol>
        </div>
      )}

      {delivery && status === 'failed' && (
        <div className="task-delivery-failure" role="alert">
          <div className="task-delivery-failure-head">
            <span className="task-delivery-failure-title">
              <AlertTriangle size={14} aria-hidden="true" /> 自动交付失败
            </span>
            <Button
              variant="danger"
              size="sm"
              icon={<RefreshCw size={12} className={busy ? 'task-delivery-spin' : undefined} aria-hidden="true" />}
              disabled={!!busy}
              onClick={onRetry}
            >
              重试交付
            </Button>
          </div>
          <pre className="task-delivery-error">{delivery.error?.trim() || '自动交付失败，未返回错误详情。'}</pre>
        </div>
      )}

      {delivery && status === 'skipped' && (
        <p className="task-delivery-skip">
          <Minus size={13} aria-hidden="true" /> 无改动，无需交付
        </p>
      )}

      <DeliveryFacts delivery={delivery} />
    </div>
  );
}
