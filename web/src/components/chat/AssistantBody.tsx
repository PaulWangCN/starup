import { Suspense, lazy, useState } from 'react';
import { CornerDownRight, Loader2 } from 'lucide-react';
import { Badge } from '../ui';
import { cx } from '../../lib/cx';
import { AcpRefText } from './AcpRefTag';
import { ReasoningBlock } from './ReasoningBlock';
import { SubagentCard } from './SubagentCard';
import { isSubagentTool } from '../../../../src/shared/subagentMeta';
import { ToolCallCard, type AnyToolCall } from './ToolCallCard';

// 对话页先渲染消息骨架，Markdown 解析与语法高亮在消息实际出现时再按需下载。
const Markdown = lazy(() => import('../Markdown').then((m) => ({ default: m.Markdown })));

export interface AssistantBodyProps {
  content: string;
  reasoning?: string | null;
  toolCalls?: AnyToolCall[];
  streaming?: boolean;
  stopped?: boolean;
  finishReason?: string | null;
  /** 当前会话有挂起的审批：运行中的工具卡片应显示「等待批准」而不是「执行中」 */
  awaitingApproval?: boolean;
  /** 思考块默认展开（仅用于已展开的「执行过程」折叠体内部） */
  reasoningDefaultOpen?: boolean;
  /** 当前会话 id：子代理卡片据此回查工作子代理状态与执行记录 */
  sessionId?: string;
  /** 当前会话 kind（task 时可从任务工作流查 worker） */
  sessionKind?: string;
}

/**
 * 带工具调用的助手消息里，正文通常只是调用工具前的一句过渡语（例如 “Next I will read …”）。
 * 这类短文本不按正常正文段落渲染，而是压成贴着工具卡片组的弱化「过程说明」：小字号、次要色、单行截断、可展开。
 * 含代码块/标题/列表/多段的较长正文视为正式内容，仍走 msg-content。
 */
export function isToolPreamble(text: string): boolean {
  const t = text.trim();
  if (!t || t.length > 320) return false;
  if (t.includes('```')) return false;
  if (/\n\s*\n/.test(t)) return false;
  if (/(^|\n)\s*(#{1,6}\s|[-*+]\s|\d+[.)]\s|>)/.test(t)) return false;
  return true;
}

/** 过渡语按纯文本展示，去掉会被裸露出来的常见行内 Markdown 记号（反引号、加粗、链接地址）。 */
function plainPreamble(text: string): string {
  return text
    .replace(/`([^`\n]+)`/g, '$1')
    .replace(/\*\*([^*\n]+)\*\*/g, '$1')
    .replace(/__([^_\n]+)__/g, '$1')
    .replace(/\[([^\]\n]+)\]\((?:https?:)?\/\/[^)\s]+\)/g, '$1');
}

function ToolPreamble({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  const trimmed = plainPreamble(text.trim());
  const expandable = trimmed.length > 72 || trimmed.includes('\n');
  return (
    <div className={cx('tool-preamble', open && 'is-open')}>
      <CornerDownRight size={13} className="tool-preamble-icon" aria-hidden="true" />
      <span className={cx('tool-preamble-text', !open && 'is-clamped')} title={open ? undefined : trimmed}>
        <AcpRefText text={trimmed} />
      </span>
      {expandable && (
        <button type="button" className="tool-preamble-toggle" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
          {open ? '收起' : '展开'}
        </button>
      )}
    </div>
  );
}

/**
 * 助手消息正文的通用渲染：思考块 → 过渡语 → 工具卡片组 → 正式正文（Markdown 懒加载）→ 脚注徽标。
 * 被普通消息（MessageItem）、流式消息（LiveMessage）、折叠后的最终回答（ProcessTurn）
 * 以及折叠体内的每一步过程（ProcessFold）复用，避免重复实现 Markdown 渲染逻辑。
 */
export function AssistantBody({
  content,
  reasoning,
  toolCalls,
  streaming,
  stopped,
  finishReason,
  awaitingApproval = false,
  reasoningDefaultOpen = false,
  sessionId,
  sessionKind,
}: AssistantBodyProps) {
  const hasReasoning = !!reasoning && reasoning.trim().length > 0;
  const toolList = toolCalls ?? [];
  const hasContent = content.length > 0;
  const preamble = toolList.length > 0 && hasContent && isToolPreamble(content);
  const showBody = hasContent && !preamble;
  const isEmpty = !hasContent && !hasReasoning && toolList.length === 0;

  return (
    <>
      {hasReasoning && (
        <ReasoningBlock text={reasoning as string} streaming={streaming} defaultOpen={reasoningDefaultOpen} />
      )}
      {preamble && <ToolPreamble text={content} />}
      {toolList.length > 0 && (
        <div className="tool-list">
          {toolList.map((t) =>
            isSubagentTool(t.name) ? (
              <SubagentCard key={t.id} call={t} sessionId={sessionId} sessionKind={sessionKind} />
            ) : (
              <ToolCallCard key={t.id} call={t} awaitingApproval={awaitingApproval} />
            ),
          )}
        </div>
      )}
      {showBody && (
        <div className="msg-content">
          {streaming ? (
            // 流式阶段只渲染纯文本（增量已由 useChatSession 合批），避免每个增量都重跑 Markdown 解析与语法高亮；
            // 本轮结束后由落库消息走下面的完整 Markdown 渲染。
            <div className="md-lazy-fallback">
              <AcpRefText text={content} />
            </div>
          ) : (
            <Suspense
              fallback={
                <div className="md-lazy-fallback">
                  <AcpRefText text={content} />
                </div>
              }
            >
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
