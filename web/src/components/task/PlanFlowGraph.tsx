// 执行计划 DAG 流程图：按 dependsOn 分层（波次）从左到右排布，同层可并行步骤并排。
// 桌面/宽屏为固定网格画布（横向可滚动，SVG 曲线连线）；<1100px 退化为纵向波次列表。
import { useId, useMemo } from 'react';
import { Check, ChevronRight, CircleDot, Clock, Loader2, Minus, Workflow, X } from 'lucide-react';
import type { Agent, PlanStep, StepStatus, TaskRun } from '../../types';
import {
  computeStepWaves,
  findStepRun,
  resolveStepAgent,
  stepStatusLabel,
  stepTimeLabel,
  waveParallelLabel,
} from './task-time';
import '../../styles/task-flow.css';

export interface PlanFlowGraphProps {
  steps: PlanStep[];
  agents: Agent[];
  runs?: TaskRun[];
  now: number;
  activeStepId?: string | null;
  selectedStepId?: string | null;
  onSelectStep: (stepId: string) => void;
}

const NODE_W = 244;
const NODE_H = 106;
const COL_GAP = 56;
const ROW_GAP = 14;
const HEAD_H = 30;
const PAD_X = 18;
const PAD_TOP = 12;
const PAD_BOTTOM = 12;

function StatusGlyph({ status }: { status: StepStatus }) {
  switch (status) {
    case 'running':
      return <Loader2 size={12} className="task-flow-spin" aria-hidden="true" />;
    case 'completed':
      return <Check size={12} aria-hidden="true" />;
    case 'failed':
    case 'blocked':
      return <X size={12} aria-hidden="true" />;
    case 'skipped':
    case 'cancelled':
      return <Minus size={12} aria-hidden="true" />;
    default:
      return <CircleDot size={12} aria-hidden="true" />;
  }
}

function AgentBadge({ step, agents, runs }: { step: PlanStep; agents: Agent[]; runs?: TaskRun[] }) {
  const fallback = findStepRun(step, runs)?.agentId ?? null;
  const a = resolveStepAgent(step.agentId, agents, fallback);
  const showRole = a.isDynamic || (a.isBuiltin && a.name !== '总控');
  return (
    <>
      <span className="task-agent-dot" style={{ background: a.color }} aria-hidden="true" />
      <span className="task-flow-agent-name" title={`${a.name}${a.roleLabel ? ` · ${a.roleLabel}` : ''}`}>
        {a.name}
      </span>
      {showRole ? <span className={`task-agent-role${a.isDynamic ? ' is-dynamic' : ''}`}>{a.roleLabel}</span> : null}
    </>
  );
}

export default function PlanFlowGraph({ steps, agents, runs, now, activeStepId, selectedStepId, onSelectStep }: PlanFlowGraphProps) {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const layout = useMemo(() => computeStepWaves(steps), [steps]);
  const doneCount = steps.filter((s) => s.status === 'completed').length;
  const failedCount = steps.filter((s) => s.status === 'failed' || s.status === 'blocked').length;
  const runningCount = steps.filter((s) => s.status === 'running').length;
  const parallelWaves = layout.waves.filter((w) => w.steps.length > 1);
  const maxParallel = layout.waves.reduce((m, w) => Math.max(m, w.steps.length), 0);
  if (!steps.length) return null;

  const cols = layout.waves.length;
  const maxRows = layout.waves.reduce((m, w) => Math.max(m, w.steps.length), 0);
  const nodeTop = HEAD_H + PAD_TOP;
  const canvasW = PAD_X * 2 + cols * NODE_W + Math.max(0, cols - 1) * COL_GAP;
  const canvasH = nodeTop + maxRows * NODE_H + Math.max(0, maxRows - 1) * ROW_GAP + PAD_BOTTOM;

  const pos = new Map<string, { x: number; y: number }>();
  layout.waves.forEach((wave, layerIndex) => {
    wave.steps.forEach((s, rowIndex) => {
      pos.set(s.id, {
        x: PAD_X + layerIndex * (NODE_W + COL_GAP),
        y: nodeTop + rowIndex * (NODE_H + ROW_GAP),
      });
    });
  });

  const edges: Array<{ key: string; d: string; tone: 'live' | 'done' | 'idle' }> = [];
  for (const target of steps) {
    const t = pos.get(target.id);
    if (!t) continue;
    for (const depId of layout.depsOf.get(target.id) ?? []) {
      const source = layout.byId.get(depId);
      const f = pos.get(depId);
      if (!source || !f) continue;
      const sx = f.x + NODE_W;
      const sy = f.y + NODE_H / 2;
      const tx = t.x;
      const ty = t.y + NODE_H / 2;
      const bend = Math.max(28, (tx - sx) * 0.52);
      const d = `M ${sx} ${sy} C ${sx + bend} ${sy}, ${tx - bend} ${ty}, ${tx} ${ty}`;
      const tone = target.status === 'running' ? 'live' : target.status === 'completed' ? 'done' : 'idle';
      edges.push({ key: `${source.id}->${target.id}`, d, tone });
    }
  }

  const summaryParts = [`${steps.length} 个步骤`, `${cols} 个波次`];
  if (parallelWaves.length) summaryParts.push(`最多 ${maxParallel} 步并行`);

  const renderNodeBody = (s: PlanStep) => (
    <>
      <span className="task-flow-node-top">
        <span className={`task-flow-seq is-${s.status}`}>{String(s.seq).padStart(2, '0')}</span>
        <span className="task-flow-node-agent">
          <AgentBadge step={s} agents={agents} runs={runs} />
        </span>
      </span>
      <span className="task-flow-node-title" title={s.title}>
        {s.title || '未命名步骤'}
      </span>
      <span className="task-flow-node-foot">
        <span className={`task-flow-node-status is-${s.status}`}>
          <StatusGlyph status={s.status} />
          {stepStatusLabel(s.status)}
          {s.status === 'running' ? <span className="task-flow-node-pulse" aria-hidden="true" /> : null}
        </span>
        <span className="task-flow-node-time" title="步骤耗时">
          <Clock size={11} aria-hidden="true" />
          {stepTimeLabel(s, now)}
        </span>
        {s.attempts > 1 ? (
          <span className="task-flow-attempt" title={`已尝试 ${s.attempts} 次`}>
            ×{s.attempts}
          </span>
        ) : null}
        <ChevronRight size={14} className="task-flow-node-arrow" aria-hidden="true" />
      </span>
    </>
  );

  return (
    <div className="task-flow" aria-label="执行计划流程图">
      <div className="task-flow-bar">
        <div className="task-flow-summary">
          <Workflow size={14} aria-hidden="true" />
          <span>{summaryParts.join(' · ')}</span>
          {runningCount > 0 ? <span className="task-flow-summary-live"><i aria-hidden="true" />{runningCount} 步进行中</span> : null}
          {failedCount > 0 ? <span className="task-flow-summary-failed">{failedCount} 步失败</span> : null}
          {doneCount === steps.length ? <span className="task-flow-summary-done">全部完成</span> : null}
        </div>
        <div className="task-flow-legend" aria-hidden="true">
          <span className="task-flow-legend-item"><i className="is-pending" />待执行</span>
          <span className="task-flow-legend-item"><i className="is-running" />进行中</span>
          <span className="task-flow-legend-item"><i className="is-completed" />已完成</span>
          <span className="task-flow-legend-item"><i className="is-failed" />失败</span>
          <span className="task-flow-legend-sep" />
          <span className="task-flow-legend-item">色点 = 执行 Agent</span>
        </div>
      </div>

      {/* 宽屏：横向 DAG 画布 */}
      <div className="task-flow-scroll">
        <div className="task-flow-canvas" style={{ width: canvasW, height: canvasH }}>
          {layout.waves.map((wave, layerIndex) => {
            const par = waveParallelLabel(wave);
            return (
              <div
                key={`wave-${wave.index}`}
                className={`task-flow-wave${par?.live ? ' is-live' : ''}`}
                style={{ left: PAD_X + layerIndex * (NODE_W + COL_GAP), top: 0, width: NODE_W }}
              >
                <span className="task-flow-wave-no">第 {layerIndex + 1} 波</span>
                {par ? <span className="task-flow-wave-hint">{par.text}</span> : null}
              </div>
            );
          })}
          <svg className="task-flow-edges" width={canvasW} height={canvasH} viewBox={`0 0 ${canvasW} ${canvasH}`} aria-hidden="true" focusable="false">
            <defs>
              <marker id={`${uid}-idle`} viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" markerUnits="userSpaceOnUse" orient="auto-start-reverse">
                <path d="M0,0 L8,4 L0,8 z" fill="var(--border-strong)" />
              </marker>
              <marker id={`${uid}-live`} viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" markerUnits="userSpaceOnUse" orient="auto-start-reverse">
                <path d="M0,0 L8,4 L0,8 z" fill="var(--accent)" />
              </marker>
              <marker id={`${uid}-done`} viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" markerUnits="userSpaceOnUse" orient="auto-start-reverse">
                <path d="M0,0 L8,4 L0,8 z" fill="var(--success)" />
              </marker>
            </defs>
            {edges.map((e) => (
              <path
                key={e.key}
                d={e.d}
                className={`task-flow-edge is-${e.tone}`}
                markerEnd={`url(#${uid}-${e.tone})`}
              />
            ))}
          </svg>
          {layout.waves.map((wave, layerIndex) =>
            wave.steps.map((s, rowIndex) => {
              const p = { x: PAD_X + layerIndex * (NODE_W + COL_GAP), y: nodeTop + rowIndex * (NODE_H + ROW_GAP) };
              const resolved = resolveStepAgent(s.agentId, agents, findStepRun(s, runs)?.agentId ?? null);
              const current = s.status === 'running' || activeStepId === s.id;
              return (
                <button
                  key={s.id}
                  type="button"
                  className={`task-flow-node is-${s.status}${current ? ' is-current' : ''}${selectedStepId === s.id ? ' is-selected' : ''}`}
                  style={{ left: p.x, top: p.y, width: NODE_W, height: NODE_H }}
                  onClick={() => onSelectStep(s.id)}
                  aria-current={s.status === 'running' ? 'step' : undefined}
                  aria-label={`步骤 ${s.seq}：${s.title}，${stepStatusLabel(s.status)}，执行人 ${resolved.name}，耗时 ${stepTimeLabel(s, now)}。点击查看详情`}
                  title={`${s.title} — 点击查看步骤详情`}
                >
                  {renderNodeBody(s)}
                </button>
              );
            }),
          )}
        </div>
      </div>

      {/* 窄屏：纵向波次时间线 */}
      <div className="task-flow-stack">
        {layout.waves.map((wave, layerIndex) => {
          const par = waveParallelLabel(wave);
          return (
            <section key={`stack-wave-${wave.index}`} className={`task-flow-stack-wave${par?.live ? ' is-live' : ''}`} aria-label={`第 ${layerIndex + 1} 波`}>
              <div className="task-flow-stack-head">
                <span className="task-flow-wave-no">第 {layerIndex + 1} 波</span>
                {par ? <span className="task-flow-wave-hint">{par.text}</span> : null}
              </div>
              <div className="task-flow-stack-nodes">
                {wave.steps.map((s) => {
                  const resolved = resolveStepAgent(s.agentId, agents, findStepRun(s, runs)?.agentId ?? null);
                  const deps = layout.depsOf.get(s.id) ?? [];
                  const current = s.status === 'running' || activeStepId === s.id;
                  const depLabel = deps
                    .map((id) => layout.byId.get(id))
                    .filter((d): d is PlanStep => !!d)
                    .map((d) => `${String(d.seq).padStart(2, '0')} ${d.title}`)
                    .join('、');
                  return (
                    <button
                      key={s.id}
                      type="button"
                      className={`task-flow-node is-${s.status}${current ? ' is-current' : ''}${selectedStepId === s.id ? ' is-selected' : ''}`}
                      onClick={() => onSelectStep(s.id)}
                      aria-current={s.status === 'running' ? 'step' : undefined}
                      aria-label={`步骤 ${s.seq}：${s.title}，${stepStatusLabel(s.status)}，执行人 ${resolved.name}，耗时 ${stepTimeLabel(s, now)}。点击查看详情`}
                      title={`${s.title} — 点击查看步骤详情`}
                    >
                      {renderNodeBody(s)}
                      {depLabel ? <span className="task-flow-node-deps">前置：{depLabel}</span> : null}
                    </button>
                  );
                })}
              </div>
            </section>
          );
        })}
      </div>
    </div>
  );
}
