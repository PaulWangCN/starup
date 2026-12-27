import type { SessionUsageView } from '../../types';

export interface UsageStripProps {
  usage: SessionUsageView | null;
  running: boolean;
  contextOpen?: boolean;
  onToggleContext?: () => void;
}

/** 紧凑 token 格式化：1,234 → 1.2K，12,345 → 12.3K，1,234,567 → 1.23M。 */
export function formatTokensCompact(n: number): string {
  const v = Number.isFinite(n) && n > 0 ? n : 0;
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(v >= 10_000_000 ? 1 : 2)}M`;
  if (v >= 10_000) return `${(v / 1000).toFixed(1)}K`;
  return v.toLocaleString('en-US');
}

/** 上下文窗口占用百分比（0–100，整数），优先使用后端给出的 contextPercent。 */
export function contextWindowPercent(usage: SessionUsageView): number {
  const ctx = usage.context;
  const raw =
    typeof ctx.contextPercent === 'number' && Number.isFinite(ctx.contextPercent)
      ? ctx.contextPercent
      : ctx.contextWindow > 0
        ? (ctx.estimatedTokens / ctx.contextWindow) * 100
        : 0;
  return Math.max(0, Math.min(100, Math.round(raw)));
}

/**
 * 对话页实时用量条：本轮 token / 调用次数、会话累计、以及当前上下文窗口占用比例。
 * 数据来自 SSE `usage` 事件（每完成一次模型调用推送一次）与消息快照，运行中实时刷新。
 */
export function UsageStrip({ usage, running, contextOpen = false, onToggleContext }: UsageStripProps) {
  if (!usage) return null;
  const run = usage.run;
  const session = usage.session;
  const pct = contextWindowPercent(usage);
  const tone = pct >= 90 ? ' is-danger' : pct >= 75 ? ' is-warn' : '';
  const runTitle = [
    `本轮调用 ${run.calls} 次`,
    `输入 ${run.promptTokens.toLocaleString()} tokens`,
    `输出 ${run.completionTokens.toLocaleString()} tokens`,
    run.reasoningTokens > 0 ? `其中推理 ${run.reasoningTokens.toLocaleString()} tokens` : '',
  ]
    .filter(Boolean)
    .join(' · ');
  const sessionTitle = [
    `本会话累计调用 ${session.calls} 次`,
    `输入 ${session.promptTokens.toLocaleString()} tokens`,
    `输出 ${session.completionTokens.toLocaleString()} tokens`,
    session.cachedTokens > 0 ? `缓存命中 ${session.cachedTokens.toLocaleString()} tokens` : '',
    session.reasoningTokens > 0 ? `推理 ${session.reasoningTokens.toLocaleString()} tokens` : '',
    session.pricedCalls > 0
      ? `估算成本 $${session.costUsd.toFixed(4)}${session.unpricedCalls > 0 ? `（另有 ${session.unpricedCalls} 次调用未定价）` : ''}`
      : '',
  ]
    .filter(Boolean)
    .join(' · ');
  const ctxTitle = `上下文占用 ${pct}%：${usage.context.estimatedTokens.toLocaleString()} / ${usage.context.contextWindow.toLocaleString()} tokens${
    onToggleContext ? ` · 点击${contextOpen ? '收起' : '展开'}上下文面板` : ''
  }`;

  return (
    <div className="usage-strip" aria-label="实时用量">
      <div className="usage-strip-chips">
        <span className={'usage-chip usage-chip-run' + (running ? ' is-live' : '')} title={runTitle}>
          {running && <span className="usage-live-dot" aria-hidden="true" />}
          <span>{running ? '本轮实时' : '本轮'}</span>
          <strong>{formatTokensCompact(run.totalTokens)}</strong>
          <span className="usage-chip-unit">tokens</span>
          <em>{run.calls} 次调用</em>
        </span>
        <span className="usage-chip" title={sessionTitle}>
          <span>会话累计</span>
          <strong>{formatTokensCompact(session.totalTokens)}</strong>
          <span className="usage-chip-unit">tokens</span>
          {session.cachedTokens > 0 && <em>缓存 {formatTokensCompact(session.cachedTokens)}</em>}
          {session.reasoningTokens > 0 && <em>推理 {formatTokensCompact(session.reasoningTokens)}</em>}
        </span>
      </div>
      <button
        type="button"
        className={'usage-context' + tone}
        title={ctxTitle}
        disabled={!onToggleContext}
        onClick={onToggleContext}
        aria-label={ctxTitle}
      >
        <span className="usage-context-text">
          上下文 <strong>{pct}%</strong>
        </span>
        <span className="usage-context-bar" aria-hidden="true">
          <span style={{ width: `${Math.max(2, pct)}%` }} />
        </span>
        <em>
          {formatTokensCompact(usage.context.estimatedTokens)} / {formatTokensCompact(usage.context.contextWindow)}
        </em>
      </button>
    </div>
  );
}
