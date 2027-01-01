import { useEffect, useState } from 'react';
import { CheckCircle2, ChevronDown, Circle, Loader2, ShieldAlert, XCircle } from 'lucide-react';
import { cx } from '../../lib/cx';
import { formatDuration, prettyJson } from '../../lib/format';
import {
  toolProgressDetailLine,
  toolProgressHeadline,
  toolProgressSummary,
  type ToolProgress,
} from '../../lib/toolProgress';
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

/** 仅流式实时卡片（LiveToolCall）可能带进度；历史消息里的 UiToolCall 没有这个字段。 */
function callProgress(call: AnyToolCall): ToolProgress | null {
  if (!('progress' in call)) return null;
  return call.progress ?? null;
}

/**
 * 运行中且带 startedAt 时每秒刷新一次「现在」，驱动已用时走字；
 * 结束后（enabled=false）或组件卸载时清掉 timer，不再触发重渲染。
 */
function useTicker(enabled: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!enabled) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [enabled]);
  return now;
}

export function ToolCallCard({ call, awaitingApproval = false }: { call: AnyToolCall; awaitingApproval?: boolean }) {
  const [open, setOpen] = useState(false);
  const state = callState(call);
  const duration = formatDuration(call.durationMs);
  const args = call.arguments?.trim() ?? '';
  const result = call.result;
  // 仅在流式消息里、且当前会话确有挂起审批时才把「执行中」改为「等待批准」；历史消息与其它状态不受影响。
  const waiting = state === 'running' && awaitingApproval;
  // 进度只在运行中且未等审批时展示（长耗时工具，如 submit_verification 的只读验证）。
  const progress = state === 'running' && !waiting ? callProgress(call) : null;
  const now = useTicker(!!progress && typeof progress.startedAt === 'number');
  const progressHead = progress ? toolProgressHeadline(call.name, progress, now) : '';
  const progressLine = progress ? toolProgressSummary(call.name, progress, now) : '';
  const progressDetail = progress ? toolProgressDetailLine(progress) : '';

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
            <ShieldAlert aria-hidden="true" size={14} />
          ) : state === 'running' ? (
            <Loader2 aria-hidden="true" size={14} className="spin" />
          ) : state === 'done' ? (
            <CheckCircle2 aria-hidden="true" size={14} />
          ) : state === 'error' ? (
            <XCircle aria-hidden="true" size={14} />
          ) : (
            <Circle aria-hidden="true" size={13} />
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
        {progressHead && <span className="tool-progress-head">{progressHead}</span>}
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
            ) : progress ? (
              <div className="tool-progress">
                <div className="tool-progress-line">
                  <Loader2 size={12} className="spin" aria-hidden="true" />
                  <span>{progressLine}</span>
                </div>
                {progressDetail && <div className="tool-progress-detail">{progressDetail}</div>}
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
