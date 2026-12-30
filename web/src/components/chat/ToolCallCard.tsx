import { useState } from 'react';
import { CheckCircle2, ChevronDown, Circle, Loader2, ShieldAlert, XCircle } from 'lucide-react';
import { cx } from '../../lib/cx';
import { formatDuration, prettyJson } from '../../lib/format';
import type { LiveToolCall, UiToolCall } from '../../types';

export type AnyToolCall = UiToolCall | LiveToolCall;

type CallState = 'running' | 'done' | 'error' | 'pending';

function callState(call: AnyToolCall): CallState {
  if ('status' in call && (call.status === 'running' || call.status === 'done' || call.status === 'error')) {
    return call.status;
  }
  if (call.success === true) return 'done';
  if (call.success === false) return 'error';
  return 'pending';
}

export function ToolCallCard({ call, awaitingApproval = false }: { call: AnyToolCall; awaitingApproval?: boolean }) {
  const [open, setOpen] = useState(false);
  const state = callState(call);
  const duration = formatDuration(call.durationMs);
  const args = call.arguments?.trim() ?? '';
  const result = call.result;
  // 仅在流式消息里、且当前会话确有挂起审批时才把「执行中」改为「等待批准」；历史消息与其它状态不受影响。
  const waiting = state === 'running' && awaitingApproval;

  return (
    <div className={cx('tool-card', `is-${state}`, waiting && 'is-waiting', open && 'is-open')}>
      <button
        type="button"
        className="tool-card-head"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
      >
        <span className="tool-status" aria-hidden="true">
          {waiting ? (
            <ShieldAlert size={14} />
          ) : state === 'running' ? (
            <Loader2 size={14} className="spin" />
          ) : state === 'done' ? (
            <CheckCircle2 size={14} />
          ) : state === 'error' ? (
            <XCircle size={14} />
          ) : (
            <Circle size={13} />
          )}
        </span>
        <span className="tool-name">{call.name || 'tool'}</span>
        <span className="tool-state-text">
          {waiting
            ? '等待批准'
            : state === 'running'
              ? '执行中'
              : state === 'error'
                ? '失败'
                : state === 'pending'
                  ? '未完成'
                  : '完成'}
        </span>
        {duration && <span className="tool-duration">{duration}</span>}
        <ChevronDown size={14} className="tool-chev" aria-hidden="true" />
      </button>
      {open && (
        <div className="tool-card-body">
          <div className="tool-section">
            <div className="tool-section-label">参数</div>
            {args ? <pre className="tool-pre">{prettyJson(args)}</pre> : <div className="tool-empty">（无参数）</div>}
          </div>
          <div className="tool-section">
            <div className="tool-section-label">结果</div>
            {result !== null && result !== undefined && result !== '' ? (
              <pre className={cx('tool-pre', state === 'error' && 'is-error')}>{result}</pre>
            ) : waiting ? (
              <div className="tool-empty">
                <ShieldAlert size={12} aria-hidden="true" /> 等待你的批准后执行…
              </div>
            ) : state === 'running' ? (
              <div className="tool-empty">
                <Loader2 size={12} className="spin" aria-hidden="true" /> 等待执行结果…
              </div>
            ) : state === 'error' ? (
              <div className="tool-empty is-error">（工具执行失败，无输出）</div>
            ) : (
              <div className="tool-empty">（无输出）</div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
