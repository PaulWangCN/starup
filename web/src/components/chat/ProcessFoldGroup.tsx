import { memo, useState, type ReactNode } from 'react';
import { ChevronDown, ListTree } from 'lucide-react';
import { cx } from '../../lib/cx';
import { formatDuration } from '../../lib/format';
import type { ProcessFoldStats } from '../../lib/chatTurnGroups';

export interface ProcessFoldGroupProps {
  /** 该轮过程的统计（步数 / 工具调用次数 / 失败次数 / 耗时），来自 buildChatRenderItems 的 process 项 */
  stats: ProcessFoldStats;
  /** 展开后渲染的过程内容：由调用方按各自页面的风格渲染（本组件不关心步内结构） */
  children: ReactNode;
  /** 折叠条标题，默认「执行过程」 */
  title?: string;
  /** 追加到根节点 `.process-fold` 的类名（调用方用于页面级微调） */
  className?: string;
  /** 初始是否展开，默认 false */
  defaultOpen?: boolean;
}

/**
 * 通用「执行过程」折叠条（纯展示，复用 chat.css 的 `.process-fold*` 样式）。
 *
 * 对话页 ChatPanel 有更重的过程渲染（AssistantBody / 子代理卡片），用的是 `ProcessFold`；
 * 本组件只负责折叠条头部与展开/收起，展开体原样渲染 `children`，供看板任务页「与总控对话」
 * 以及子代理详情等轻量场景复用，避免每个页面各写一份折叠条。
 * 展开状态是组件本地状态：调用方用稳定的 key（如 process 项的 `item.key`）即可在刷新时保留。
 */
export const ProcessFoldGroup = memo(function ProcessFoldGroup({
  stats,
  children,
  title = '执行过程',
  className,
  defaultOpen = false,
}: ProcessFoldGroupProps) {
  const [open, setOpen] = useState(defaultOpen);
  const duration = typeof stats.durationMs === 'number' && stats.durationMs > 0 ? formatDuration(stats.durationMs) : '';

  return (
    <div className={cx('process-fold', open && 'is-open', className)}>
      <button
        type="button"
        className="process-fold-head"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
      >
        <ListTree size={14} className="process-fold-icon" aria-hidden="true" />
        <span className="process-fold-title">{title}</span>
        <span className="process-fold-meta">
          <span className="process-fold-stat">{stats.steps} 步</span>
          {stats.toolCount > 0 && <span className="process-fold-stat">{stats.toolCount} 次工具调用</span>}
          {stats.failedToolCount > 0 && (
            <span className="process-fold-stat is-fail">{stats.failedToolCount} 次失败</span>
          )}
          {duration && <span className="process-fold-stat">{duration}</span>}
        </span>
        <ChevronDown size={14} className="process-fold-chev" aria-hidden="true" />
      </button>
      {open && <div className="process-fold-body">{children}</div>}
    </div>
  );
});
