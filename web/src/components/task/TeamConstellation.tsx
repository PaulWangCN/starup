import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { Bot, ChevronRight, Loader2, Radio, Sparkles } from 'lucide-react';
import { cx } from '../../lib/cx';
import type { TaskEvent, WorkflowWorker } from '../../types';
import {
  BEAM_LIFETIME_MS, RECENT_REPLAY_MS, classifyEvent, clipLinkEndpoints, computeLayout,
  describeSignal, statusMeta, type InteractionSignal,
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

type Vars = CSSProperties & Record<`--${string}`, string | number>;

interface ActiveBeam {
  key: string;
  signal: InteractionSignal;
}

function useStageWidth() {
  const ref = useRef<HTMLDivElement | null>(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node) return;
    const apply = () => {
      const next = node.clientWidth;
      if (next > 0) setWidth((prev) => (Math.abs(prev - next) > 1 ? next : prev));
    };
    apply();
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', apply);
      return () => window.removeEventListener('resize', apply);
    }
    const observer = new ResizeObserver(apply);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  return { ref, width };
}

function nodeVars(point: { x: number; y: number }, nodeSize: number): Vars {
  return {
    left: `${point.x}px`,
    top: `${point.y}px`,
    '--tc-size': `${nodeSize}px`,
  };
}

export function TeamConstellation({
  workers, events, running, activeController, controllerName, controllerStatusLabel, controllerSummary, className,
}: TeamConstellationProps) {
  const { ref: stageRef, width: measuredWidth } = useStageWidth();
  const layout = useMemo(() => computeLayout(measuredWidth || 900, workers), [measuredWidth, workers]);
  const activeCount = workers.filter((worker) => worker.status === 'running').length;

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selectedWorker = useMemo(() => workers.find((worker) => worker.id === selectedId) ?? null, [workers, selectedId]);
  useEffect(() => {
    if (selectedId && !workers.some((worker) => worker.id === selectedId)) setSelectedId(null);
  }, [selectedId, workers]);

  const [beams, setBeams] = useState<ActiveBeam[]>([]);
  const [announcement, setAnnouncement] = useState('');
  const seenRef = useRef<Set<string>>(new Set());
  const initializedRef = useRef(false);
  const beamSeqRef = useRef(0);
  const beamTimersRef = useRef<number[]>([]);

  const spawnBeams = useCallback((raw: InteractionSignal[]) => {
    const picked: InteractionSignal[] = [];
    for (const signal of raw) {
      const duplicate = picked.some(
        (item) => item.workerId === signal.workerId && item.kind === signal.kind &&
          item.direction === signal.direction && Math.abs(item.at - signal.at) < 1200,
      );
      if (!duplicate) picked.push(signal);
    }
    if (picked.length === 0) return;
    const batch = picked.slice(-6).map((signal) => ({
      key: `${signal.id}-${(beamSeqRef.current += 1)}`,
      signal,
    }));
    setBeams((prev) => [...prev.slice(-8), ...batch]);
    setAnnouncement(picked.map(describeSignal).join('；'));
    const timer = window.setTimeout(() => {
      const keys = new Set(batch.map((beam) => beam.key));
      setBeams((prev) => prev.filter((beam) => !keys.has(beam.key)));
      beamTimersRef.current = beamTimersRef.current.filter((handle) => handle !== timer);
    }, BEAM_LIFETIME_MS);
    beamTimersRef.current.push(timer);
  }, []);

  useEffect(() => {
    if (events.length === 0) return;
    const signals = events.map((event) => classifyEvent(event, workers)).filter((s): s is InteractionSignal => !!s);
    if (!initializedRef.current) {
      initializedRef.current = true;
      for (const signal of signals) seenRef.current.add(signal.id);
      const now = Date.now();
      const recent = signals.filter((s) => s.at > 0 && now - s.at <= RECENT_REPLAY_MS)
        .sort((a, b) => a.at - b.at).slice(-4);
      if (recent.length > 0) spawnBeams(recent);
      return;
    }
    const fresh = signals.filter((s) => !seenRef.current.has(s.id));
    if (fresh.length === 0) return;
    for (const signal of fresh) seenRef.current.add(signal.id);
    fresh.sort((a, b) => a.at - b.at);
    spawnBeams(fresh);
  }, [events, workers, spawnBeams]);

  useEffect(() => () => {
    for (const timer of beamTimersRef.current) window.clearTimeout(timer);
    beamTimersRef.current = [];
  }, []);

  const latestSignal = useMemo(() => {
    let latest: InteractionSignal | null = null;
    for (const event of events) {
      const signal = classifyEvent(event, workers);
      if (signal && (!latest || signal.at >= latest.at)) latest = signal;
    }
    return latest;
  }, [events, workers]);
  const latestText = latestSignal ? describeSignal(latestSignal) : '';

  const controllerVars: Vars = {
    left: `${layout.controller.x}px`,
    top: `${layout.controller.y}px`,
    '--tc-size': `${layout.controllerSize}px`,
  };

  return (
    <div className={cx('tc-root', className)}>
      <div className="tc-stage" ref={stageRef} style={{ height: `${layout.height}px` }}>
        <svg
          className="tc-links"
          viewBox={`0 0 ${layout.width} ${layout.height}`}
          width={layout.width}
          height={layout.height}
          aria-hidden="true"
          focusable="false"
        >
          {layout.orbit && (
            <ellipse
              className="tc-orbit"
              cx={layout.orbit.cx}
              cy={layout.orbit.cy}
              rx={layout.orbit.rx}
              ry={layout.orbit.ry}
            />
          )}
          {workers.map((worker) => {
            const point = layout.nodes[worker.id];
            if (!point) return null;
            const active = worker.status === 'running' || selectedId === worker.id;
            // 连线裁剪到两个方块的可见边框（圆角方形精确求交），而不是连到方块中心
            const link = clipLinkEndpoints(layout.controller, point, layout.controllerSize, layout.nodeSize);
            return (
              <g key={worker.id} className={cx('tc-link-group', active && 'is-active', `is-${worker.status}`)}>
                <line className="tc-link" x1={link.start.x} y1={link.start.y} x2={link.end.x} y2={link.end.y} />
                {active && <line className="tc-link-flow" x1={link.start.x} y1={link.start.y} x2={link.end.x} y2={link.end.y} />}
              </g>
            );
          })}
        </svg>

        <div className="tc-beam-layer" aria-hidden="true">
          {beams.map((beam) => {
            const node = layout.nodes[beam.signal.workerId];
            if (!node) return null;
            const toWorker = beam.signal.direction === 'to_worker';
            // 光束沿裁剪后的边框端点飞行：出/入都贴合方块边框，不穿过方块内部
            const link = clipLinkEndpoints(layout.controller, node, layout.controllerSize, layout.nodeSize);
            const from = toWorker ? link.start : link.end;
            const to = toWorker ? link.end : link.start;
            const dx = to.x - from.x;
            const dy = to.y - from.y;
            const beamVars: Vars = {
              left: `${from.x}px`,
              top: `${from.y}px`,
              '--tc-tx': `${dx}px`,
              '--tc-ty': `${dy}px`,
              '--tc-angle': `${Math.atan2(dy, dx)}rad`,
            };
            return (
              <div
                key={beam.key}
                className={cx('tc-beam', `is-${beam.signal.kind}`, toWorker ? 'is-out' : 'is-in')}
                style={beamVars}
              >
                <div className="tc-beam-rot">
                  <span className="tc-beam-tail" />
                  <span className="tc-beam-dot" />
                </div>
              </div>
            );
          })}
        </div>

        <div className={cx('tc-controller', activeController && 'is-active', running && 'is-running')} style={controllerVars}>
          <span className="tc-controller-avatar" aria-hidden="true">
            <Sparkles size={22} />
          </span>
          <span className="tc-controller-label">
            <strong>{controllerName || '总控'}</strong>
            <span className="tc-controller-sub">
              <i className={cx('tc-status-dot', activeController && 'is-live')} />
              {controllerStatusLabel || '待启动'}
              {workers.length > 0 ? ` · ${workers.length} 个子代理` : ''}
            </span>
          </span>
        </div>

        {workers.map((worker) => {
          const point = layout.nodes[worker.id];
          if (!point) return null;
          const meta = statusMeta(worker.status);
          const selected = selectedId === worker.id;
          return (
            <button
              key={worker.id}
              type="button"
              className={cx('tc-node', `is-${worker.status}`, selected && 'is-selected')}
              style={nodeVars(point, layout.nodeSize)}
              onClick={() => setSelectedId(worker.id)}
              aria-label={`查看子代理「${worker.name}」执行详情（${meta.label}）`}
              aria-pressed={selected}
              title={`${worker.name} · ${meta.label}${worker.role ? ` · ${worker.role}` : ''}｜点击查看执行详情`}
            >
              <span className="tc-node-avatar" aria-hidden="true">
                <Bot size={Math.round(layout.nodeSize * 0.44)} />
              </span>
              <span className="tc-node-label">
                <span className="tc-node-name">{worker.name}</span>
                <span className="tc-node-sub">
                  <i className="tc-status-dot" />
                  <span className="tc-node-status">{meta.label}</span>
                  {worker.role && <span className="tc-node-role"> · {worker.role}</span>}
                  <ChevronRight className="tc-node-chevron" size={11} />
                </span>
              </span>
            </button>
          );
        })}

        {workers.length === 0 && (
          <div className="tc-empty-hint">
            {running ? <Loader2 size={15} className="tc-spin" /> : <Sparkles size={15} />}
            <div>
              <strong>{running ? '总控正在分析任务…' : '等待子代理加入团队'}</strong>
              <span>
                {running
                  ? '需要并行处理时，总控会派发子代理；它们会出现在总控周围的节点上。'
                  : '总控开始执行后会按需派发子代理；点击任意子代理可查看执行详情。'}
              </span>
            </div>
          </div>
        )}
        <span className="tc-sr-only" aria-live="polite">{announcement}</span>
      </div>

      <div className="tc-footer">
        <div className="tc-legend" aria-label="图例">
          <span><i className="tc-legend-dot is-running" />运行中 {activeCount}</span>
          <span><i className="tc-legend-dot is-idle" />待命 / 已结束 {workers.length - activeCount}</span>
          <span><i className="tc-legend-dot is-beam" />连线 = 总控与子代理交互</span>
        </div>
        <div className="tc-ticker" title={latestText || announcement}>
          <Radio size={12} />
          <span>{latestText || '点击子代理查看执行详情'}</span>
          {workers.length > 0 && latestText && <em>点击查看详情</em>}
        </div>
      </div>

      {controllerSummary && <p className="tc-summary">{controllerSummary}</p>}
      <TeamWorkerDetail worker={selectedWorker} onClose={() => setSelectedId(null)} />
    </div>
  );
}
