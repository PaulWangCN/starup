// 头部「已进行 / 共」时长：仅本小组件在未结束时每秒刷新，避免整页任务页每秒重渲染。
import { useEffect, useState } from 'react';
import { fmtDuration } from '../../lib/taskStatusText';

export interface LiveElapsedProps {
  /** 任务开始时间（epoch ms） */
  start: number;
  /** 任务是否已结束（已完成/已取消） */
  ended: boolean;
  /** 结束时间；缺省时结束时回退到 fallbackNow */
  endTime?: number | null;
  /** 父级粗粒度时钟（15 秒） */
  fallbackNow: number;
}

export function LiveElapsed({ start, ended, endTime, fallbackNow }: LiveElapsedProps) {
  const [liveNow, setLiveNow] = useState(() => Date.now());
  useEffect(() => {
    if (ended) return;
    setLiveNow(Date.now());
    const timer = window.setInterval(() => {
      if (document.visibilityState !== 'hidden') setLiveNow(Date.now());
    }, 1000);
    return () => window.clearInterval(timer);
  }, [ended]);
  const end = ended ? endTime ?? fallbackNow : Math.max(fallbackNow, liveNow);
  // 起点/终点任一非法时不产生 NaN 或负数：fmtDuration 对非法值返回「—」。
  const elapsed = end - start;
  const ms = Number.isFinite(elapsed) ? Math.max(0, elapsed) : Number.NaN;
  return <>{ended ? `共 ${fmtDuration(ms)}` : `已进行 ${fmtDuration(ms)}`}</>;
}
