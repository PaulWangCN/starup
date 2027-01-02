import { memo, useState } from 'react';
import { AlertCircle, Check, Copy, GitBranch, Info, Loader2, RotateCcw, Sparkles } from 'lucide-react';
import type { LiveState, UiMessage } from '../../types';
import type { ProcessFoldStats } from '../../lib/chatTurnGroups';
import { Button, IconButton } from '../ui';
import { cx } from '../../lib/cx';
import { copyText } from '../../lib/clipboard';
import { formatDateTime, formatMessageTime } from '../../lib/format';
import { isErrorMessage, isSystemMessage, isUserMessage } from '../../lib/messageRole';
import { useToast } from '../ToastProvider';
import { AssistantBody } from './AssistantBody';
import { buildForkAction } from './forkAvailability';
import { MessageAttachments } from './MessageAttachments';
import { ProcessFold } from './ProcessFold';

// 复用正文渲染：外部（含历史调用方）可继续从 MessageItem 引入。
export { AssistantBody, isToolPreamble } from './AssistantBody';
export type { AssistantBodyProps } from './AssistantBody';

/**
 * 消息级操作：从此处分叉对话 + 复制消息文本 + 发送时间（代码块自带的复制按钮不受影响）。
 * 分叉入口只有普通对话（chat）才提供：上层只在普通对话传 onFork，任务会话不传，
 * 于是分叉按钮整体不渲染（消息没有正文时也就不会剩下一个永远禁用的孤立图标）。
 * 普通对话运行中仍显示禁用态，并在悬停提示里用 forkDisabledReason 说明原因。
 * 时间是消息固有属性：createdAt 有效时常驻显示（即使既不可分叉也不可复制），三者皆无才整体不渲染。
 */
export function MessageActions({
  message,
  onFork,
  forking,
  forkDisabledReason,
}: {
  message: UiMessage;
  onFork?: (message: UiMessage) => void;
  forking?: boolean;
  forkDisabledReason?: string | null;
}) {
  const toast = useToast();
  const [copied, setCopied] = useState(false);
  const canCopy = message.content.trim().length > 0;
  const handleCopy = async () => {
    const ok = await copyText(message.content);
    if (ok) {
      setCopied(true);
      toast.success('已复制');
      window.setTimeout(() => setCopied(false), 1600);
    } else {
      toast.error('复制失败，请手动选择文本复制');
    }
  };
  const fork = buildForkAction({ message, onFork, forking, forkDisabledReason });
  const time = formatMessageTime(message.createdAt);
  if (!fork && !canCopy && !time) return null;
  return (
    <div className="msg-actions">
      {fork && (
        <IconButton
          label={fork.label}
          size="sm"
          className="msg-action-btn"
          icon={<GitBranch aria-hidden="true" size={13} />}
          loading={forking}
          disabled={fork.disabled}
          title={fork.title}
          onClick={fork.onPress}
        />
      )}
      {canCopy && (
        <IconButton
          label="复制消息"
          size="sm"
          className="msg-action-btn"
          icon={copied ? <Check aria-hidden="true" size={13} /> : <Copy aria-hidden="true" size={13} />}
          title={copied ? '已复制' : '复制消息文本'}
          onClick={() => void handleCopy()}
        />
      )}
      {time && (
        <span className="msg-action-time" title={formatDateTime(message.createdAt)}>
          {time}
        </span>
      )}
    </div>
  );
}

export interface MessageItemProps {
  message: UiMessage;
  canRetry?: boolean;
  retrying?: boolean;
  onRetry?: (message: UiMessage) => void | Promise<void>;
  /** 从此消息分叉对话（仅普通对话提供；任务会话不传，按钮随之不渲染） */
  onFork?: (message: UiMessage) => void;
  /** 正在分叉的消息 id（对应按钮显示 loading） */
  forkingId?: string | null;
  /** 分叉暂不可用的原因（加载中 / 运行中）；有值时按钮禁用并作为提示 */
  forkDisabledReason?: string | null;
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
  onFork,
  forkingId,
  forkDisabledReason,
  sessionId,
  sessionKind,
}: MessageItemProps) {
  // 系统通知 / 系统触发记录（role==='system'）：独立的中性卡片样式，不是用户气泡也不是助手气泡。
  // 只提供复制，不提供「从此处分叉对话」。正文保持后端原文（纯文本 pre-wrap）。
  if (isSystemMessage(message)) {
    const attachments = message.attachments ?? [];
    const hasText = message.content.length > 0;
    return (
      <div className="msg msg-system" role="note" aria-label="系统通知">
        <div className="msg-system-card">
          <div className="msg-system-icon" aria-hidden="true">
            <Info aria-hidden="true" size={15} />
          </div>
          <div className="msg-system-main">
            <div className="msg-system-title">系统通知</div>
            {hasText && <div className="msg-system-text">{message.content}</div>}
            {attachments.length > 0 && <MessageAttachments attachments={attachments} />}
            <MessageActions message={message} />
          </div>
        </div>
      </div>
    );
  }

  if (isUserMessage(message)) {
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
        <div className="msg-user-stack">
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
          <MessageActions
            message={message}
            onFork={onFork}
            forking={forkingId === message.id}
            forkDisabledReason={forkDisabledReason}
          />
        </div>
      </div>
    );
  }

  if (isErrorMessage(message)) {
    return (
      <div className="msg msg-error" role="alert">
        <div className="msg-error-card">
          <div className="msg-error-icon" aria-hidden="true">
            <AlertCircle aria-hidden="true" size={16} />
          </div>
          <div className="msg-error-main">
            <div className="msg-error-title">执行出错</div>
            <div className="msg-error-text">{message.content || '未知错误'}</div>
            {canRetry && onRetry && (
              <div className="msg-error-actions">
                <Button
                  size="sm"
                  variant="secondary"
                  icon={<RotateCcw aria-hidden="true" size={13} />}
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
        <Sparkles aria-hidden="true" size={14} />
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
        <MessageActions
          message={message}
          onFork={onFork}
          forking={forkingId === message.id}
          forkDisabledReason={forkDisabledReason}
        />
      </div>
    </div>
  );
});

export interface ProcessTurnProps {
  /** 该轮被收起的过程消息（思考 / 工具调用 / 过渡语），保持原顺序 */
  process: UiMessage[];
  /**
   * 最终回答消息：正文留在这里显示，其 reasoning 进入折叠体。
   * 未以最终回答收尾的分组（被停止 / 输出达到长度上限 / 迭代用尽）没有该字段：
   * 此时只渲染折叠条，最后一条由紧随其后的 message 项单独渲染。
   */
  final?: UiMessage;
  stats: ProcessFoldStats;
  /** 当前会话 id：折叠体里的子代理卡片据此回查工作子代理状态与执行记录 */
  sessionId?: string;
  sessionKind?: string;
  /** 从最终回答分叉对话（仅普通对话提供；任务会话不传，按钮随之不渲染） */
  onFork?: (message: UiMessage) => void;
  forkingId?: string | null;
  /** 分叉暂不可用的原因（加载中 / 运行中）；有值时按钮禁用并作为提示 */
  forkDisabledReason?: string | null;
}

/**
 * 已折叠的一轮问答：上一条可展开的「执行过程」折叠条 + 下方最终回答正文。
 * 最终回答不再渲染自身 reasoning（它在折叠体内，由 ProcessFold 负责），
 * 整体结构与普通助手消息一致：只有一个头像（.msg-avatar）与一个 .msg-main。
 * 没有 `final`（未以最终回答收尾、只折叠了过程前缀）时只渲染折叠条，仍用同一套外壳与头像。
 */
export const ProcessTurn = memo(function ProcessTurn({
  process,
  final,
  stats,
  sessionId,
  sessionKind,
  onFork,
  forkingId,
  forkDisabledReason,
}: ProcessTurnProps) {
  return (
    <div className="msg msg-assistant">
      <div className="msg-avatar" aria-hidden="true">
        <Sparkles aria-hidden="true" size={14} />
      </div>
      <div className="msg-main">
        <ProcessFold process={process} final={final} stats={stats} sessionId={sessionId} sessionKind={sessionKind} />
        {final && (
          <>
            <AssistantBody
              content={final.content}
              stopped={final.stopped}
              finishReason={final.finishReason}
              sessionId={sessionId}
              sessionKind={sessionKind}
            />
            <MessageActions
              message={final}
              onFork={onFork}
              forking={forkingId === final.id}
              forkDisabledReason={forkDisabledReason}
            />
          </>
        )}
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
        <Sparkles aria-hidden="true" size={14} />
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
