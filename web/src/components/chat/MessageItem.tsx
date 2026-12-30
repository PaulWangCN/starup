import { memo } from 'react';
import { AlertCircle, Loader2, RotateCcw, Sparkles } from 'lucide-react';
import type { LiveState, UiMessage } from '../../types';
import type { ProcessFoldStats } from '../../lib/chatTurnGroups';
import { Button } from '../ui';
import { cx } from '../../lib/cx';
import { AssistantBody } from './AssistantBody';
import { MessageAttachments } from './MessageAttachments';
import { ProcessFold } from './ProcessFold';

// 复用正文渲染：外部（含历史调用方）可继续从 MessageItem 引入。
export { AssistantBody, isToolPreamble } from './AssistantBody';
export type { AssistantBodyProps } from './AssistantBody';

export interface MessageItemProps {
  message: UiMessage;
  canRetry?: boolean;
  retrying?: boolean;
  onRetry?: (message: UiMessage) => void | Promise<void>;
  /** 当前会话 id：子代理卡片据此回查工作子代理状态与执行记录 */
  sessionId?: string;
  /** 当前会话 kind（task 时可从任务工作流查 worker） */
  sessionKind?: string;
}

/**
 * 已落库消息的纯展示组件。流式增量只会更新 LiveMessage，父级重渲染时
 * 未变化的旧消息通过 memo 直接跳过（回调需保持稳定引用）。
 */
export const MessageItem = memo(function MessageItem({
  message,
  canRetry,
  retrying,
  onRetry,
  sessionId,
  sessionKind,
}: MessageItemProps) {
  if (message.role === 'user') {
    const attachments = message.attachments ?? [];
    const hasText = message.content.length > 0;
    const hasAttachments = attachments.length > 0;
    // 图片布局宽度只按图片附件数量计算；纯文本附件使用自适应的卡片布局。
    const imageCount = attachments.filter((a) => a.kind !== 'text').length;
    const textFileCount = attachments.length - imageCount;
    const attachmentLayout =
      imageCount === 1 ? 'attachments-single' : imageCount === 2 ? 'attachments-duo' : imageCount > 2 ? 'attachments-grid' : null;
    const fileOnly = imageCount === 0 && textFileCount > 0;
    return (
      <div className="msg msg-user">
        <div
          className={cx(
            'msg-user-bubble',
            hasAttachments && 'has-attachments',
            fileOnly && 'attachments-files',
            attachmentLayout,
            !hasText && 'is-media-only',
          )}
        >
          {hasText && <div className="msg-user-text">{message.content}</div>}
          {hasAttachments && <MessageAttachments attachments={attachments} />}
        </div>
      </div>
    );
  }

  if (message.role === 'error') {
    return (
      <div className="msg msg-error" role="alert">
        <div className="msg-error-card">
          <div className="msg-error-icon" aria-hidden="true">
            <AlertCircle size={16} />
          </div>
          <div className="msg-error-main">
            <div className="msg-error-title">执行出错</div>
            <div className="msg-error-text">{message.content || '未知错误'}</div>
            {canRetry && onRetry && (
              <div className="msg-error-actions">
                <Button
                  size="sm"
                  variant="secondary"
                  icon={<RotateCcw size={13} />}
                  loading={retrying}
                  onClick={() => void onRetry(message)}
                >
                  重试
                </Button>
              </div>
            )}
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="msg msg-assistant">
      <div className="msg-avatar" aria-hidden="true">
        <Sparkles size={14} />
      </div>
      <div className="msg-main">
        <AssistantBody
          content={message.content}
          reasoning={message.reasoning}
          toolCalls={message.toolCalls}
          stopped={message.stopped}
          finishReason={message.finishReason}
          sessionId={sessionId}
          sessionKind={sessionKind}
        />
      </div>
    </div>
  );
});

export interface ProcessTurnProps {
  /** 该轮被收起的过程消息（思考 / 工具调用 / 过渡语），保持原顺序 */
  process: UiMessage[];
  /** 最终回答消息：正文留在这里显示，其 reasoning 进入折叠体 */
  final: UiMessage;
  stats: ProcessFoldStats;
  /** 当前会话 id：折叠体里的子代理卡片据此回查工作子代理状态与执行记录 */
  sessionId?: string;
  sessionKind?: string;
}

/**
 * 已折叠的一轮问答：上一条可展开的「执行过程」折叠条 + 下方最终回答正文。
 * 最终回答不再渲染自身 reasoning（它在折叠体内，由 ProcessFold 负责），
 * 整体结构与普通助手消息一致：只有一个头像（.msg-avatar）与一个 .msg-main。
 */
export const ProcessTurn = memo(function ProcessTurn({
  process,
  final,
  stats,
  sessionId,
  sessionKind,
}: ProcessTurnProps) {
  return (
    <div className="msg msg-assistant">
      <div className="msg-avatar" aria-hidden="true">
        <Sparkles size={14} />
      </div>
      <div className="msg-main">
        <ProcessFold process={process} final={final} stats={stats} sessionId={sessionId} sessionKind={sessionKind} />
        <AssistantBody
          content={final.content}
          stopped={final.stopped}
          finishReason={final.finishReason}
          sessionId={sessionId}
          sessionKind={sessionKind}
        />
      </div>
    </div>
  );
});

export function LiveMessage({
  live,
  stopping,
  awaitingApproval = false,
  sessionId,
  sessionKind,
}: {
  live: LiveState;
  stopping?: boolean;
  awaitingApproval?: boolean;
  sessionId?: string;
  sessionKind?: string;
}) {
  return (
    <div className="msg msg-assistant msg-live" aria-live="polite" aria-busy="true">
      <div className="msg-avatar is-live" aria-hidden="true">
        <Sparkles size={14} />
      </div>
      <div className="msg-main">
        <AssistantBody
          content={live.content}
          reasoning={live.reasoning}
          toolCalls={live.toolCalls}
          streaming
          awaitingApproval={awaitingApproval}
          sessionId={sessionId}
          sessionKind={sessionKind}
        />
        {stopping && (
          <div className="msg-foot">
            <span className="stopping-text">
              <Loader2 size={12} className="spin" aria-hidden="true" /> 正在停止…
            </span>
          </div>
        )}
      </div>
    </div>
  );
}
