import { useEffect, useState } from 'react';
import { Hourglass } from 'lucide-react';
import type { RateLimitWaitInfo } from '../types';
import './RateLimitBanner.css';

function fmtRemaining(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000));
  if (total >= 3600) {
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    return `${h} 小时 ${m} 分`;
  }
  const m = Math.floor(total / 60);
  const s = total % 60;
  return m > 0 ? `${m} 分 ${String(s).padStart(2, '0')} 秒` : `${s} 秒`;
}

/**
 * 供应商限流（429）自动等待横幅：实时倒计时 + 明确告诉用户「无需操作、任务不会失败、等待不计预算」。
 * 用于对话页与任务页；数据来自后端 rate_limit_wait / rate_limit_resumed 事件或快照里的 rateLimit 字段。
 */
export function RateLimitBanner({ info, compact = false }: { info: RateLimitWaitInfo; compact?: boolean }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 500);
    return () => window.clearInterval(timer);
  }, [info.startedAt, info.resumeAt]);
  const remaining = info.resumeAt - now;
  const total = Math.max(1, info.resumeAt - info.startedAt);
  const elapsed = Math.min(total, Math.max(0, now - info.startedAt));
  const pct = Math.min(100, Math.max(0, Math.round((elapsed / total) * 100)));
  const waiting = remaining > 0;
  return (
    <div className={`rl-banner${compact ? ' rl-banner--compact' : ''}`} role="status" aria-live="polite">
      <span className="rl-icon" aria-hidden="true">
        <Hourglass aria-hidden="true" size={16} strokeWidth={2.2} />
      </span>
      <div className="rl-body">
        <div className="rl-title">
          <span>模型供应商限流中（429），已自动等待并重试</span>
          <span className="rl-count">{waiting ? `约 ${fmtRemaining(remaining)} 后恢复` : '正在等待恢复调用…'}</span>
        </div>
        {!compact && (
          <div className="rl-sub">
            无需任何操作 —— 任务会保持运行并自动继续，等待时间不计入执行时长与预算。
            {info.attempt > 0 ? `（已重试 ${info.attempt} 次）` : ''}
          </div>
        )}
        <div className="rl-bar" aria-hidden="true">
          <span className="rl-bar-fill" style={{ width: `${waiting ? pct : 100}%` }} />
        </div>
      </div>
    </div>
  );
}
