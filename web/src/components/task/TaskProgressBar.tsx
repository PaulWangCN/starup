/**
 * 任务进度条（四段式）：渲染后端 TaskProgress，不在前端重算进度。
 *
 * - done / active / blocked / pending 四段按 parts.fraction 铺满轨道（无 parts 时回退单段填充）；
 * - 悬浮或键盘聚焦显示各段明细（条目数、占比与任务标题，最多 6 条 + …）；
 * - indeterminate 时渲染不确定动画条、不显示百分比；
 * - variant="compact" 供看板卡片使用：细轨道、无浮层/无 tabIndex（卡片本身是 button）。
 */
import { useState } from 'react';
import type { TaskProgress } from '../../types';
import { cx } from '../../lib/cx';
import {
  formatProgressPercent,
  hasUsableParts,
  progressAriaValueText,
  progressPartRows,
  progressPartViews,
  progressPercentNumber,
} from '../../lib/taskProgressView';
import './TaskProgressBar.css';

export interface TaskProgressBarProps {
  progress: TaskProgress;
  variant?: 'full' | 'compact';
  className?: string;
}

export function TaskProgressBar({ progress, variant = 'full', className }: TaskProgressBarProps) {
  const [tipOpen, setTipOpen] = useState(false);
  const [tipDismissed, setTipDismissed] = useState(false);

  if (!progress.visible) return null;

  const percent = progressPercentNumber(progress.percent);
  const indeterminate = !!progress.indeterminate || percent === null;
  const segmented = !indeterminate && hasUsableParts(progress);
  const views = segmented ? progressPartViews(progress) : [];
  const rows = segmented ? progressPartRows(progress) : [];
  const percentText = formatProgressPercent(percent) ?? '';
  const label = progress.label?.trim() || '执行进度';
  const ariaText = progressAriaValueText(progress);
  const showTip = variant === 'full' && tipOpen && !tipDismissed && !indeterminate && rows.length > 0;

  const track = (
    <div
      className={cx('tp-track', indeterminate && 'is-indeterminate')}
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={indeterminate ? undefined : (percent ?? 0)}
      aria-valuetext={ariaText || undefined}
      title={variant === 'compact' ? ariaText : undefined}
      tabIndex={variant === 'full' ? 0 : undefined}
    >
      {indeterminate ? (
        <div className="tp-fill is-indeterminate" />
      ) : segmented ? (
        views.map((view) =>
          view.fraction > 0 ? (
            <div
              key={view.status}
              className="tp-seg"
              data-status={view.status}
              style={{ width: `${view.fraction * 100}%` }}
            />
          ) : null,
        )
      ) : (
        <div className="tp-fill" style={{ width: `${percent ?? 0}%` }} />
      )}
    </div>
  );

  if (variant === 'compact') {
    return <div className={cx('tp', 'is-compact', className)}>{track}</div>;
  }

  return (
    <div className={cx('tp', 'is-full', className)}>
      <div className="tp-head">
        <span className="tp-label">{label}</span>
        {!indeterminate && percentText && <span className="tp-percent">{percentText}</span>}
      </div>
      <div
        className="tp-track-wrap"
        onMouseEnter={() => setTipOpen(true)}
        onMouseLeave={() => setTipOpen(false)}
      >
        <div
          onFocus={() => setTipOpen(true)}
          onBlur={() => {
            setTipOpen(false);
            setTipDismissed(false);
          }}
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              setTipDismissed(true);
              setTipOpen(false);
            }
          }}
        >
          {track}
        </div>
        {showTip && (
          <div className="tp-tip" role="tooltip">
            {rows.map((row) => (
              <div key={row.status} className="tp-tip-row">
                <div className="tp-tip-line">
                  <span className="tp-dot" data-status={row.status} aria-hidden="true" />
                  <span>{row.line}</span>
                </div>
                {row.titles.length > 0 && (
                  <ul className="tp-tip-titles">
                    {row.titles.map((title, index) => (
                      <li key={`${row.status}-${index}`}>{title}</li>
                    ))}
                    {row.titlesTruncated && <li className="tp-tip-more">…</li>}
                  </ul>
                )}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
