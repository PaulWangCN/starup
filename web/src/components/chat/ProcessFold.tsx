import { memo, useState } from 'react';
import { ChevronDown, ListTree } from 'lucide-react';
import { cx } from '../../lib/cx';
import { formatDuration } from '../../lib/format';
import type { ProcessFoldStats } from '../../lib/chatTurnGroups';
import type { UiMessage } from '../../types';
import { AssistantBody } from './AssistantBody';
import { ReasoningBlock } from './ReasoningBlock';

export interface ProcessFoldProps {
  /** 被收入折叠体的过程消息：组内除最终回答外的所有 assistant 消息，保持原顺序 */
  process: UiMessage[];
  /**
   * 最终回答消息：只有它的 reasoning 属于过程内容，正文在折叠条外显示。
   * 未以最终回答收尾的分组（被停止 / 输出达到长度上限 / 迭代用尽）没有该字段：
   * 此时折叠体只含过程消息，最后一条作为独立 message 项在外面渲染。
   */
  final?: UiMessage;
  stats: ProcessFoldStats;
  /** 当前会话 id：折叠体里的子代理卡片据此回查工作子代理状态与执行记录 */
  sessionId?: string;
  /** 当前会话 kind（task 时可从任务工作流查 worker） */
  sessionKind?: string;
}

/**
 * 「执行过程」折叠条：一轮问答产出最终回答后，把其中的思考、工具调用卡片、过渡语收起成一行。
 * 默认收起；展开后按原顺序渲染每一步的过程内容，末尾补上最终回答自身的 reasoning。
 * 未以最终回答收尾的分组也会折叠前缀，此时没有 `final`，折叠体里只有过程消息本身。
 * 展开状态是组件本地状态：父级用 `process:${runId}` 作为 key，快照刷新时只要该轮还在列表里就不会重置。
 */
export const ProcessFold = memo(function ProcessFold({
  process,
  final,
  stats,
  sessionId,
  sessionKind,
}: ProcessFoldProps) {
  const [open, setOpen] = useState(false);
  const duration = typeof stats.durationMs === 'number' && stats.durationMs > 0 ? formatDuration(stats.durationMs) : '';
  const finalReasoning =
    final && typeof final.reasoning === 'string' && final.reasoning.trim().length > 0 ? final.reasoning : null;

  return (
    <div className={cx('process-fold', open && 'is-open')}>
      <button
        type="button"
        className="process-fold-head"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
      >
        <ListTree size={14} className="process-fold-icon" aria-hidden="true" />
        <span className="process-fold-title">执行过程</span>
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
      {open && (
        <div className="process-fold-body">
          {process.map((m) => (
            <div className="process-step" key={m.id}>
              <AssistantBody
                content={m.content}
                reasoning={m.reasoning}
                toolCalls={m.toolCalls}
                stopped={m.stopped}
                finishReason={m.finishReason}
                reasoningDefaultOpen
                sessionId={sessionId}
                sessionKind={sessionKind}
              />
            </div>
          ))}
          {finalReasoning && (
            <div className="process-step">
              <ReasoningBlock text={finalReasoning} defaultOpen />
            </div>
          )}
        </div>
      )}
    </div>
  );
});
