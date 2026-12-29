import { Suspense, lazy, memo } from 'react';
import { AlertCircle, Loader2, RotateCcw, Sparkles } from 'lucide-react';
import type { LiveState, UiMessage } from '../../types';
import { Badge, Button } from '../ui';
import { cx } from '../../lib/cx';
import { MessageAttachments } from './MessageAttachments';
import { ReasoningBlock } from './ReasoningBlock';
import { ToolCallCard, type AnyToolCall } from './ToolCallCard';

// 对话页先渲染消息骨架，Markdown 解析与语法高亮在消息实际出现时再按需下载。
const Markdown = lazy(() => import('../Markdown').then((m) => ({ default: m.Markdown })));

interface AssistantBodyProps {
  content: string;
  reasoning?: string | null;
  toolCalls?: AnyToolCall[];
  streaming?: boolean;
  stopped?: boolean;
  finishReason?: string | null;
}

function AssistantBody({ content, reasoning, toolCalls, streaming, stopped, finishReason }: AssistantBodyProps) {
  const hasReasoning = !!reasoning && reasoning.trim().length > 0;
  const toolList = toolCalls ?? [];
  const hasContent = content.length > 0;
  const isEmpty = !hasContent && !hasReasoning && toolList.length === 0;

  return (
    <>
      {hasReasoning && <ReasoningBlock text={reasoning as string} streaming={streaming} />}
      {toolList.length > 0 && (
        <div className="tool-list">
          {toolList.map((t) => (
            <ToolCallCard key={t.id} call={t} />
          ))}
        </div>
      )}
      {hasContent && (
        <div className="msg-content">
          {streaming ? (
            // 流式阶段只渲染纯文本（增量已由 useChatSession 合批），避免每个增量都重跑 Markdown 解析与语法高亮；
            // 本轮结束后由落库消息走下面的完整 Markdown 渲染。
            <div className="md-lazy-fallback">{content}</div>
          ) : (
            <Suspense fallback={<div className="md-lazy-fallback">{content}</div>}>
              <Markdown content={content} />
            </Suspense>
          )}
          {streaming && <span className="stream-caret" aria-hidden="true" />}
        </div>
      )}
      {streaming && isEmpty && (
        <div className="thinking-row">
          <Loader2 size={14} className="spin" aria-hidden="true" />
          <span>正在思考…</span>
        </div>
      )}
      {stopped && (
        <div className="msg-foot">
          <Badge variant="neutral">已停止生成</Badge>
        </div>
      )}
      {!streaming && !stopped && finishReason === 'length' && (
        <div className="msg-foot">
          <Badge variant="warn" title="已达到模型单次输出上限，自动续写后仍被截断，可发送「继续」让模型接着写">
            输出达到长度上限，内容可能不完整
          </Badge>
        </div>
      )}
      {!streaming && !hasContent && !hasReasoning && toolList.length === 0 && <div className="msg-muted">（无内容）</div>}
    </>
  );
}

export interface MessageItemProps {
  message: UiMessage;
  canRetry?: boolean;
  retrying?: boolean;
  onRetry?: (message: UiMessage) => void | Promise<void>;
}

/**
 * 已落库消息的纯展示组件。流式增量只会更新 LiveMessage，父级重渲染时
 * 未变化的旧消息通过 memo 直接跳过（回调需保持稳定引用）。
 */
export const MessageItem = memo(function MessageItem({ message, canRetry, retrying, onRetry }: MessageItemProps) {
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
        />
      </div>
    </div>
  );
});

export function LiveMessage({ live, stopping }: { live: LiveState; stopping?: boolean }) {
  return (
    <div className="msg msg-assistant msg-live" aria-live="polite" aria-busy="true">
      <div className="msg-avatar is-live" aria-hidden="true">
        <Sparkles size={14} />
      </div>
      <div className="msg-main">
        <AssistantBody content={live.content} reasoning={live.reasoning} toolCalls={live.toolCalls} streaming />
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
