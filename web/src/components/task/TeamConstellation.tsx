import { useEffect, useMemo, useState } from 'react';
import { Bot, ChevronRight, Loader2, Radio, Sparkles } from 'lucide-react';
import { cx } from '../../lib/cx';
import type { TaskEvent, WorkflowWorker } from '../../types';
import {
  describeSignal,
  describeSignalBrief,
  latestSignalByWorker,
  statusMeta,
  type InteractionSignal,
  type StatusMeta,
} from './teamConstellationModel';
import { TeamWorkerDetail } from './TeamWorkerDetail';
import '../../styles/teamConstellation.css';

interface TeamConstellationProps {
  workers: WorkflowWorker[];
  events: TaskEvent[];
  running: boolean;
  activeController: boolean;
  controllerName?: string;
  controllerStatusLabel?: string;
  controllerSummary?: string | null;
  className?: string;
}

const LEGEND_ORDER: Array<StatusMeta['tone']> = ['running', 'reported', 'merged', 'failed', 'queued', 'idle', 'stopped'];

const LEGEND_LABEL: Record<StatusMeta['tone'], string> = {
  running: '执行中',
  reported: '已汇报',
  merged: '已合并',
  failed: '失败',
  queued: '排队中',
  idle: '空闲',
  stopped: '已停止',
};

function fmtClock(at: number): string {
  if (!at) return '';
  const date = new Date(at);
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

export function TeamConstellation({
  workers, events, running, activeController, controllerName, controllerStatusLabel, controllerSummary, className,
}: TeamConstellationProps) {
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selectedWorker = useMemo(() => workers.find((worker) => worker.id === selectedId) ?? null, [workers, selectedId]);
  useEffect(() => {
    if (selectedId && !workers.some((worker) => worker.id === selectedId)) setSelectedId(null);
  }, [selectedId, workers]);

  const signalsByWorker = useMemo(() => latestSignalByWorker(events, workers), [events, workers]);
  const latestSignal = useMemo<InteractionSignal | null>(() => {
    let latest: InteractionSignal | null = null;
    for (const signal of signalsByWorker.values()) {
      if (!latest || signal.at >= latest.at) latest = signal;
    }
    return latest;
  }, [signalsByWorker]);
  const latestText = latestSignal ? describeSignal(latestSignal) : '';
  const latestClock = latestSignal ? fmtClock(latestSignal.at) : '';

  const legendItems = useMemo(() => {
    const counts = new Map<StatusMeta['tone'], number>();
    for (const worker of workers) {
      const tone = statusMeta(worker.status).tone;
      counts.set(tone, (counts.get(tone) ?? 0) + 1);
    }
    return LEGEND_ORDER
      .map((tone) => ({ tone, label: LEGEND_LABEL[tone], count: counts.get(tone) ?? 0 }))
      .filter((item) => item.count > 0);
  }, [workers]);

  const tickerText = latestText
    ? `${latestText}${latestClock ? ` · ${latestClock}` : ''}`
    : workers.length === 0
      ? (running ? '总控正在分析任务…' : '等待子代理加入团队')
      : (running ? '等待子代理动态…' : '暂无交互信号');

  return (
    <div className={cx('tc-root', className)}>
      <div className={cx('tc-board', workers.length === 0 && 'is-empty')}>
        <div className={cx('tc-controller', activeController && 'is-active')}>
          <span className="tc-controller-avatar" aria-hidden="true">
            <Sparkles size={18} />
          </span>
          <div className="tc-controller-info">
            <strong className="tc-controller-name">{controllerName || '总控'}</strong>
            <span className="tc-controller-sub">
              <i className={cx('tc-status-dot', activeController && 'is-live')} aria-hidden="true" />
              <span>{controllerStatusLabel || '待启动'}</span>
              {workers.length > 0 && <span className="tc-controller-count">· {workers.length} 个子代理</span>}
            </span>
          </div>
        </div>

        {workers.length > 0 ? (
          <ul className="tc-list" aria-label="子代理列表">
            {workers.map((worker) => {
              const meta = statusMeta(worker.status);
              const selected = selectedId === worker.id;
              const signal = signalsByWorker.get(worker.id) ?? null;
              const clock = signal ? fmtClock(signal.at) : '';
              return (
                <li key={worker.id} className="tc-list-item">
                  <button
                    type="button"
                    className={cx('tc-row', `is-${meta.tone}`, selected && 'is-selected')}
                    onClick={() => setSelectedId(worker.id)}
                    aria-label={`查看子代理「${worker.name}」执行详情（${meta.label}）`}
                    aria-pressed={selected}
                    title={`${worker.name} · ${meta.label}${worker.role ? ` · ${worker.role}` : ''}｜点击查看执行详情`}
                  >
                    <span className="tc-row-avatar" aria-hidden="true">
                      <Bot size={15} />
                    </span>
                    <span className="tc-row-main">
                      <span className="tc-row-head">
                        <span className="tc-row-name">{worker.name}</span>
                        {worker.role && <span className="tc-row-role">{worker.role}</span>}
                        <span className={cx('tc-status-pill', `is-${meta.tone}`, 'tc-row-status')}>
                          <i aria-hidden="true" />
                          {meta.label}
                        </span>
                      </span>
                      {signal && (
                        <span className="tc-row-signal">
                          <span className="tc-row-signal-text">{describeSignalBrief(signal)}</span>
                          {clock && <time className="tc-row-signal-time">{clock}</time>}
                        </span>
                      )}
                    </span>
                    <ChevronRight className="tc-row-chevron" size={14} aria-hidden="true" />
                  </button>
                </li>
              );
            })}
          </ul>
        ) : (
          <div className="tc-empty-hint">
            {running ? <Loader2 size={15} className="tc-spin" /> : <Sparkles size={15} />}
            <div>
              <strong>{running ? '总控正在分析任务…' : '等待子代理加入团队'}</strong>
              <span>
                {running
                  ? '需要并行处理时，总控会派发子代理；它们会在这里逐行显示状态与最新进展。'
                  : '总控开始执行后会按需派发子代理；点击任意子代理可查看执行详情。'}
              </span>
            </div>
          </div>
        )}
      </div>

      <div className="tc-footer">
        {legendItems.length > 0 && (
          <div className="tc-legend" aria-label="图例">
            {legendItems.map((item) => (
              <span key={item.tone}>
                <i className={cx('tc-legend-dot', `is-${item.tone}`)} aria-hidden="true" />
                {item.label} {item.count}
              </span>
            ))}
          </div>
        )}
        <div className={cx('tc-ticker', legendItems.length === 0 && 'is-solo')} title={tickerText}>
          <Radio size={12} aria-hidden="true" />
          <span>{tickerText}</span>
        </div>
      </div>

      <span className="tc-sr-only" aria-live="polite">{latestText}</span>

      {controllerSummary && <p className="tc-summary">{controllerSummary}</p>}
      <TeamWorkerDetail worker={selectedWorker} onClose={() => setSelectedId(null)} />
    </div>
  );
}
