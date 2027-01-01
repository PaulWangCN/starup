import { useEffect, useMemo, useState } from 'react';
import { Clock3, Coins, Cpu, Loader2, Sparkles, Wrench } from 'lucide-react';
import { cx } from '../../lib/cx';
import { fmtDuration } from '../../lib/taskStatusText';
import type { TaskEvent, WorkflowWorker } from '../../types';
import {
  buildWorkerMetricsView,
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

/** 子代理耗时：进行中用当前时刻，结束态停在最后一次更新（updatedAt）。 */
function workerElapsedMs(worker: WorkflowWorker, now: number): number | null {
  if (!worker.createdAt || !Number.isFinite(worker.createdAt)) return null;
  const live = worker.status === 'running' || worker.status === 'queued';
  const end = live ? Math.max(now, worker.createdAt) : Math.max(worker.createdAt, worker.updatedAt || worker.createdAt);
  return Math.max(0, end - worker.createdAt);
}

/** 没有交互信号时的「最近动作」兜底文案。 */
function fallbackBrief(worker: WorkflowWorker): string {
  switch (worker.status) {
    case 'running':
      return '等待子代理动态…';
    case 'queued':
      return '等待调度';
    case 'reported':
      return '已汇报，等待合并';
    case 'merged':
      return '已合并';
    case 'failed': {
      const firstLine = (worker.error || '').split(/\r?\n/).map((line) => line.trim()).find(Boolean);
      return firstLine || '执行失败';
    }
    case 'stopped':
      return '已停止';
    case 'idle':
      return '空闲';
    default:
      return '';
  }
}

export function TeamConstellation({
  workers, events, running, activeController, controllerName, controllerStatusLabel, controllerSummary, className,
}: TeamConstellationProps) {
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selectedWorker = useMemo(() => workers.find((worker) => worker.id === selectedId) ?? null, [workers, selectedId]);
  useEffect(() => {
    if (selectedId && !workers.some((worker) => worker.id === selectedId)) setSelectedId(null);
  }, [selectedId, workers]);

  // 只有存在执行中的子代理时才跑秒级时钟，用于刷新「耗时」。
  const hasRunningWorker = useMemo(() => workers.some((worker) => worker.status === 'running'), [workers]);
  const [, setTick] = useState(0);
  useEffect(() => {
    if (!hasRunningWorker) return;
    const timer = window.setInterval(() => setTick((tick) => tick + 1), 1000);
    return () => window.clearInterval(timer);
  }, [hasRunningWorker]);

  const signalsByWorker = useMemo(() => latestSignalByWorker(events, workers), [events, workers]);
  const latestSignal = useMemo<InteractionSignal | null>(() => {
    let latest: InteractionSignal | null = null;
    for (const signal of signalsByWorker.values()) {
      if (!latest || signal.at >= latest.at) latest = signal;
    }
    return latest;
  }, [signalsByWorker]);
  const latestText = latestSignal ? describeSignal(latestSignal) : '';

  const statusCounts = useMemo(() => {
    const counts = new Map<StatusMeta['tone'], number>();
    for (const worker of workers) {
      const tone = statusMeta(worker.status).tone;
      counts.set(tone, (counts.get(tone) ?? 0) + 1);
    }
    return LEGEND_ORDER
      .map((tone) => ({ tone, label: LEGEND_LABEL[tone], count: counts.get(tone) ?? 0 }))
      .filter((item) => item.count > 0);
  }, [workers]);

  const now = Date.now();

  return (
    <div className={cx('tc-root', className)}>
      <div className="tc-head">
        <span className={cx('tc-head-avatar', activeController && 'is-active')} aria-hidden="true">
          <Sparkles aria-hidden="true" size={15} />
        </span>
        <strong className="tc-head-name">{controllerName || 'AI'}</strong>
        <span className={cx('tc-head-status', activeController && 'is-active')}>
          <i className={cx('tc-status-dot', activeController && 'is-live')} aria-hidden="true" />
          <span>{controllerStatusLabel || '待启动'}</span>
        </span>
        {statusCounts.length > 0 && (
          <span className="tc-head-stats">
            {statusCounts.map((item) => (
              <span key={item.tone} className="tc-head-stat">
                <i className={cx('tc-head-stat-dot', `is-${item.tone}`)} aria-hidden="true" />
                {item.label} {item.count}
              </span>
            ))}
          </span>
        )}
      </div>

      {workers.length > 0 ? (
        <ul className="tc-grid" aria-label="子代理列表">
          {workers.map((worker) => {
            const meta = statusMeta(worker.status);
            const selected = selectedId === worker.id;
            const signal = signalsByWorker.get(worker.id) ?? null;
            const clock = signal ? fmtClock(signal.at) : '';
            const activity = signal ? describeSignalBrief(signal) : fallbackBrief(worker);
            const elapsedMs = workerElapsedMs(worker, now);
            const metricView = buildWorkerMetricsView(worker.metrics);
            return (
              <li key={worker.id} className="tc-cell">
                <button
                  type="button"
                  className={cx('tc-card', `is-${meta.tone}`, selected && 'is-selected')}
                  onClick={() => setSelectedId(worker.id)}
                  aria-label={`查看子代理「${worker.name}」执行详情（${meta.label}）`}
                  aria-pressed={selected}
                  title={`${worker.name} · ${meta.label}${worker.role ? ` · ${worker.role}` : ''}｜点击查看执行详情`}
                >
                  <span className="tc-card-top">
                    <span className="tc-card-name">{worker.name}</span>
                    <span className={cx('tc-chip', `is-${meta.tone}`)}>
                      <i aria-hidden="true" />
                      {meta.label}
                    </span>
                  </span>

                  <span className="tc-card-meta">
                    {worker.role && <span className="tc-card-role">{worker.role}</span>}
                    {elapsedMs !== null && (
                      <span className="tc-card-elapsed">
                        <Clock3 size={11} aria-hidden="true" />
                        {fmtDuration(elapsedMs)}
                      </span>
                    )}
                  </span>

                  {/* 指标行恒定存在：metrics 缺失时各项换成占位（暗色竖条 + —），不改变卡片高度 */}
                  <span className="tc-card-metrics">
                    <span
                      className={cx('tc-card-spark', !metricView.hasActivity && 'is-empty')}
                      aria-hidden="true"
                      title={metricView.hasActivity ? '近期活动' : '暂无活动记录'}
                    >
                      {metricView.bars.map((height, index) => (
                        <i
                          key={index}
                          className={cx(height <= 0 && 'is-zero')}
                          style={{ height: metricView.hasActivity ? `${Math.max(8, Math.round(height * 100))}%` : '22%' }}
                        />
                      ))}
                    </span>
                    <span
                      className={cx('tc-card-metric', 'tc-card-calls', !metricView.toolHasData && 'is-missing')}
                      title={metricView.toolTitle}
                    >
                      <Wrench size={10} aria-hidden="true" />
                      <span className="tc-card-metric-text">{metricView.toolText}</span>
                    </span>
                    <span
                      className={cx('tc-card-metric', 'tc-card-tokens', !metricView.tokensHasData && 'is-missing')}
                      title={metricView.tokensTitle}
                    >
                      <Coins size={10} aria-hidden="true" />
                      <span className="tc-card-metric-text">{metricView.tokensText}</span>
                    </span>
                    <span
                      className={cx('tc-card-metric', 'tc-card-model', !metricView.modelHasData && 'is-missing')}
                      title={metricView.modelTitle}
                    >
                      <Cpu size={10} aria-hidden="true" />
                      <span className="tc-card-metric-text">{metricView.modelText}</span>
                    </span>
                  </span>

                  <span className="tc-card-activity" title={activity}>
                    <span className="tc-card-activity-text">{activity}</span>
                    {clock && <time className="tc-card-activity-time">{clock}</time>}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      ) : (
        <div className="tc-empty">
          {running ? <Loader2 size={14} className="tc-spin" aria-hidden="true" /> : <Sparkles size={14} aria-hidden="true" />}
          <div className="tc-empty-text">
            <strong>{running ? 'AI 正在分析任务…' : '等待子代理加入团队'}</strong>
            <span>
              {running
                ? '需要并行处理时，AI 会派发子代理；它们会在这里逐张显示状态与最新进展。'
                : 'AI 开始执行后会按需派发子代理；点击任意子代理可查看执行详情。'}
            </span>
          </div>
        </div>
      )}

      <span className="tc-sr-only" aria-live="polite">{latestText}</span>

      {controllerSummary && <p className="tc-summary">{controllerSummary}</p>}
      <TeamWorkerDetail worker={selectedWorker} onClose={() => setSelectedId(null)} />
    </div>
  );
}
