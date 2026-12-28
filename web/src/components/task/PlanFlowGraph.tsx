// 执行计划 DAG 流程图：按 dependsOn 分层（波次）从左到右排布，同层可并行步骤并排。
// 桌面/宽屏为固定网格画布（横向可滚动，SVG 曲线连线）；<1100px 退化为纵向波次列表。
// 多阶段模式（wf.phases）按时间顺序纵向展示首次规划与每次重规划：旧阶段降低饱和度但始终可见，
// 阶段之间用带原因标签的连接线说明「为何重规划」，当前阶段高亮；当前阶段步骤为空时显示规划中/失败占位。
import { useEffect, useId, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Archive,
  Check,
  ChevronDown,
  ChevronRight,
  CircleDot,
  Clock,
  History,
  Loader2,
  Minus,
  RotateCcw,
  Workflow,
  X,
} from 'lucide-react';
import type { Agent, PlanPhase, PlanStep, StepStatus, TaskRun } from '../../types';
import { fmtDuration, fmtTime } from '../../lib/taskStatusText';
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
  /** 全阶段历史（首次规划 + 每次返工/重写归档阶段 + 当前阶段）；为空时回退旧单图逻辑。 */
  phases?: PlanPhase[];
  agents: Agent[];
  runs?: TaskRun[];
  now: number;
  activeStepId?: string | null;
  selectedStepId?: string | null;
  onSelectStep: (stepId: string) => void;
  /** 当前计划是否仍在规划中（用于空步骤阶段的占位文案与 spinner）。 */
  planning?: boolean;
  /** 当前计划错误（规划失败时用于空阶段提示）。 */
  planError?: string | null;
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

interface StepDagProps {
  steps: PlanStep[];
  agents: Agent[];
  runs?: TaskRun[];
  now: number;
  activeStepId?: string | null;
  selectedStepId?: string | null;
  onSelectStep: (stepId: string) => void;
  /** 阶段模式只渲染自身摘要条，图例由外层统一展示一次。 */
  showLegend?: boolean;
}

/** 单个阶段/旧单图复用：波次摘要条 + 宽屏 DAG 画布 + 窄屏纵向波次。调用方保证 steps 非空。 */
function StepDag({
  steps,
  agents,
  runs,
  now,
  activeStepId,
  selectedStepId,
  onSelectStep,
  showLegend = true,
}: StepDagProps) {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const layout = useMemo(() => computeStepWaves(steps), [steps]);
  const doneCount = steps.filter((s) => s.status === 'completed').length;
  const failedCount = steps.filter((s) => s.status === 'failed' || s.status === 'blocked').length;
  const runningCount = steps.filter((s) => s.status === 'running').length;
  const parallelWaves = layout.waves.filter((w) => w.steps.length > 1);
  const maxParallel = layout.waves.reduce((m, w) => Math.max(m, w.steps.length), 0);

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
    <>
      <div className={showLegend ? 'task-flow-bar' : 'task-flow-bar is-compact'}>
        <div className="task-flow-summary">
          <Workflow size={14} aria-hidden="true" />
          <span>{summaryParts.join(' · ')}</span>
          {runningCount > 0 ? (
            <span className="task-flow-summary-live">
              <i aria-hidden="true" />
              {runningCount} 步进行中
            </span>
          ) : null}
          {failedCount > 0 ? <span className="task-flow-summary-failed">{failedCount} 步失败</span> : null}
          {doneCount === steps.length ? <span className="task-flow-summary-done">全部完成</span> : null}
        </div>
        {showLegend ? (
          <div className="task-flow-legend" aria-hidden="true">
            <span className="task-flow-legend-item">
              <i className="is-pending" />
              待执行
            </span>
            <span className="task-flow-legend-item">
              <i className="is-running" />
              进行中
            </span>
            <span className="task-flow-legend-item">
              <i className="is-completed" />
              已完成
            </span>
            <span className="task-flow-legend-item">
              <i className="is-failed" />
              失败
            </span>
            <span className="task-flow-legend-sep" />
            <span className="task-flow-legend-item">色点 = 执行 Agent</span>
          </div>
        ) : null}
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
          <svg
            className="task-flow-edges"
            width={canvasW}
            height={canvasH}
            viewBox={`0 0 ${canvasW} ${canvasH}`}
            aria-hidden="true"
            focusable="false"
          >
            <defs>
              <marker
                id={`${uid}-idle`}
                viewBox="0 0 8 8"
                refX="7"
                refY="4"
                markerWidth="7"
                markerHeight="7"
                markerUnits="userSpaceOnUse"
                orient="auto-start-reverse"
              >
                <path d="M0,0 L8,4 L0,8 z" fill="var(--border-strong)" />
              </marker>
              <marker
                id={`${uid}-live`}
                viewBox="0 0 8 8"
                refX="7"
                refY="4"
                markerWidth="7"
                markerHeight="7"
                markerUnits="userSpaceOnUse"
                orient="auto-start-reverse"
              >
                <path d="M0,0 L8,4 L0,8 z" fill="var(--accent)" />
              </marker>
              <marker
                id={`${uid}-done`}
                viewBox="0 0 8 8"
                refX="7"
                refY="4"
                markerWidth="7"
                markerHeight="7"
                markerUnits="userSpaceOnUse"
                orient="auto-start-reverse"
              >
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
            <section
              key={`stack-wave-${wave.index}`}
              className={`task-flow-stack-wave${par?.live ? ' is-live' : ''}`}
              aria-label={`第 ${layerIndex + 1} 波`}
            >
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
    </>
  );
}

interface PhaseStatus {
  key: 'archived' | 'current' | 'planning' | 'failed';
  label: string;
}

function phaseStatus(p: PlanPhase, planning: boolean, planError?: string | null): PhaseStatus {
  if (!p.active) return { key: 'archived', label: '已归档' };
  if (p.steps.length === 0) {
    if (planError) return { key: 'failed', label: '失败' };
    if (planning) return { key: 'planning', label: '规划中' };
  }
  return { key: 'current', label: '当前阶段' };
}

function phaseDuration(p: PlanPhase, now: number): string | null {
  if (typeof p.createdAt !== 'number' || !Number.isFinite(p.createdAt)) return null;
  if (typeof p.endedAt === 'number' && Number.isFinite(p.endedAt)) {
    return fmtDuration(Math.max(0, p.endedAt - p.createdAt));
  }
  if (p.active) return fmtDuration(Math.max(0, now - p.createdAt));
  return null;
}

export default function PlanFlowGraph({
  steps,
  phases,
  agents,
  runs,
  now,
  activeStepId,
  selectedStepId,
  onSelectStep,
  planning = false,
  planError,
}: PlanFlowGraphProps) {
  // 秒级计时只在图内有运行中步骤/规划中时启用局部时钟，避免驱动整个任务页每秒重渲染。
  const live =
    planning ||
    steps.some((s) => s.status === 'running') ||
    (phases ?? []).some((p) => p.steps.some((s) => s.status === 'running'));
  const [localNow, setLocalNow] = useState(() => Date.now());
  const [historyOpen, setHistoryOpen] = useState(false);
  const historyId = useId();
  useEffect(() => {
    if (!live) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState !== 'hidden') setLocalNow(Date.now());
    }, 1000);
    return () => window.clearInterval(timer);
  }, [live]);
  const viewNow = live ? Math.max(now, localNow) : now;
  const hasPhases = !!phases && phases.length > 0;
  if (!hasPhases && !steps.length) return null;

  if (!hasPhases) {
    return (
      <div className="task-flow" aria-label="执行计划流程图">
        <StepDag
          steps={steps}
          agents={agents}
          runs={runs}
          now={viewNow}
          activeStepId={activeStepId}
          selectedStepId={selectedStepId}
          onSelectStep={onSelectStep}
        />
      </div>
    );
  }

  const ordered = phases
    .map((p, i) => ({ p, i }))
    .sort((a, b) => (a.p.version ?? 0) - (b.p.version ?? 0) || a.p.createdAt - b.p.createdAt || a.i - b.i)
    .map(({ p }) => p);
  const activePhase = [...ordered].reverse().find((p) => p.active) ?? ordered[ordered.length - 1];
  const activeIndex = ordered.indexOf(activePhase);
  const historyPhases = ordered.filter((p) => p !== activePhase);
  const historyStepTotal = historyPhases.reduce((n, p) => n + p.steps.length, 0);
  const historyExpanded = historyOpen && historyPhases.length > 0;

  const renderPhase = (p: PlanPhase, index: number) => {
    const st = phaseStatus(p, planning, planError);
    const duration = phaseDuration(p, viewNow);
    const done = p.steps.filter((s) => s.status === 'completed').length;
    const failed = p.steps.filter((s) => s.status === 'failed' || s.status === 'blocked').length;
    const running = p.steps.filter((s) => s.status === 'running').length;
    const isReplan = p.kind === 'replan' || p.reason === 'rework' || p.reason === 'auto_rework' || p.reason === 'regenerate' || p.reason === 'edit';
    const reasonLabel = p.reasonLabel || (p.kind === 'initial' || p.reason === 'first' || p.reason === 'retry' ? '首次规划' : '重新规划');
    const comment = (p.comment || '').trim();
    const summary = (p.summary || '').trim();
    const active = p.active;
    const isEmptyActive = active && p.steps.length === 0;
    return (
      <section
        key={`${p.version}-${p.kind}-${p.createdAt}-${index}`}
        className={`task-phase is-${st.key}${active ? ' is-active' : ' is-archived'}`}
        aria-label={`计划 v${p.version} ${reasonLabel}（${st.label}）`}
      >
        {index > 0 ? (
          <div className="task-phase-connector" aria-label={`重新规划原因：${reasonLabel}${comment ? `：${comment}` : ''}`}>
            <div className="task-phase-connector-rail" aria-hidden="true">
              <span className="task-phase-connector-line" />
              <ChevronDown size={13} className="task-phase-connector-arrow" />
            </div>
            <div className="task-phase-reason">
              <span className="task-phase-reason-tag">
                <RotateCcw size={11} aria-hidden="true" />
                {reasonLabel}
              </span>
              {comment ? (
                <span className="task-phase-reason-text" title={comment}>
                  {comment}
                </span>
              ) : (
                <span className="task-phase-reason-text is-empty">未填写补充说明</span>
              )}
            </div>
          </div>
        ) : null}

        <div className="task-phase-body">
          <div className="task-phase-rail" aria-hidden="true">
            <span className={`task-phase-node is-${st.key}`}>
              {st.key === 'archived' ? (
                <Archive size={11} />
              ) : st.key === 'planning' ? (
                <Loader2 size={11} className="spin" />
              ) : st.key === 'failed' ? (
                <AlertTriangle size={11} />
              ) : (
                <span className="task-phase-node-dot" />
              )}
            </span>
          </div>
          <div className="task-phase-card">
            <header className="task-phase-head">
              <div className="task-phase-head-main">
                <span className="task-phase-ver">v{p.version}</span>
                <span className={`task-phase-kind${isReplan ? ' is-replan' : ''}`}>{reasonLabel}</span>
                <span className={`task-phase-state is-${st.key}`}>
                  {st.key === 'planning' ? <Loader2 size={11} className="spin" aria-hidden="true" /> : null}
                  {st.key === 'failed' ? <AlertTriangle size={11} aria-hidden="true" /> : null}
                  {st.key === 'archived' ? <Archive size={11} aria-hidden="true" /> : null}
                  {st.key === 'current' ? <span className="task-phase-state-dot" aria-hidden="true" /> : null}
                  {st.label}
                </span>
                <span className="task-phase-count">
                  {p.steps.length > 0 ? (
                    <>
                      {p.steps.length} 步
                      {done > 0 ? ` · ${done} 完成` : ''}
                      {running > 0 ? ` · ${running} 进行中` : ''}
                      {failed > 0 ? ` · ${failed} 失败` : ''}
                    </>
                  ) : (
                    '暂无步骤'
                  )}
                </span>
              </div>
              <div className="task-phase-times">
                <span>{fmtTime(p.createdAt)}</span>
                {duration ? (
                  <>
                    <span className="task-phase-times-sep" aria-hidden="true">
                      ·
                    </span>
                    <span>{p.endedAt ? `耗时 ${duration}` : `已持续 ${duration}`}</span>
                  </>
                ) : null}
              </div>
              {summary ? <p className="task-phase-summary">{summary}</p> : null}
              {index === 0 && comment ? (
                <p className="task-phase-comment">
                  <span>说明</span>
                  {comment}
                </p>
              ) : null}
            </header>

            {p.steps.length > 0 ? (
              <div className="task-phase-dag">
                <StepDag
                  steps={p.steps}
                  agents={agents}
                  runs={p.runs && p.runs.length > 0 ? p.runs : runs}
                  now={viewNow}
                  activeStepId={active ? activeStepId : null}
                  selectedStepId={selectedStepId}
                  onSelectStep={onSelectStep}
                  showLegend={false}
                />
              </div>
            ) : (
              <div className={`task-phase-empty${isEmptyActive && planning ? ' is-planning' : ''}${isEmptyActive && !planning && planError ? ' is-failed' : ''}`}>
                {isEmptyActive && planning ? (
                  <Loader2 size={16} className="task-flow-spin" aria-hidden="true" />
                ) : isEmptyActive && planError ? (
                  <AlertTriangle size={16} aria-hidden="true" />
                ) : (
                  <CircleDot size={16} aria-hidden="true" />
                )}
                <div>
                  <strong>
                    {isEmptyActive
                      ? planning
                        ? isReplan || p.kind === 'replan'
                          ? '正在重新规划执行计划…'
                          : '正在规划执行计划…'
                        : planError
                          ? '规划失败，等待重试'
                          : '尚无步骤'
                      : '该阶段没有记录步骤'}
                  </strong>
                  <p>
                    {isEmptyActive
                      ? planning
                        ? '主控正在理解需求并拆分步骤；可以在计划卡片查看本次规划过程。'
                        : planError || '可查看规划过程了解失败原因，然后重试规划。'
                      : '历史阶段仅保留摘要信息。'}
                  </p>
                </div>
              </div>
            )}
          </div>
        </div>
      </section>
    );
  };

  return (
    <div className="task-flow task-flow-phases" aria-label="执行计划多阶段流程图">
      <div className="task-flow-bar task-flow-phases-bar">
        <div className="task-flow-summary">
          <Workflow size={14} aria-hidden="true" />
          <span>{activePhase.steps.length > 0 ? `${activePhase.steps.length} 个步骤` : '暂无步骤'}</span>
          <span className="task-flow-phases-current">
            <span className="task-flow-phases-current-dot" aria-hidden="true" />
            当前 v{activePhase.version}
          </span>
          {planning ? (
            <span className="task-flow-summary-live">
              <i aria-hidden="true" />
              规划中
            </span>
          ) : null}
          {historyPhases.length > 0 ? (
            <button
              type="button"
              className="task-flow-history-toggle"
              aria-expanded={historyExpanded}
              aria-controls={historyId}
              title={historyExpanded ? '收起历史规划工作流图' : `查看 ${historyPhases.length} 个历史规划的工作流图`}
              onClick={() => setHistoryOpen((v) => !v)}
            >
              <History size={12} aria-hidden="true" />
              历史规划 ({historyPhases.length})
              {historyExpanded ? (
                <ChevronDown size={12} aria-hidden="true" />
              ) : (
                <ChevronRight size={12} aria-hidden="true" />
              )}
            </button>
          ) : null}
        </div>
        <div className="task-flow-legend" aria-hidden="true">
          <span className="task-flow-legend-item">
            <i className="is-pending" />
            待执行
          </span>
          <span className="task-flow-legend-item">
            <i className="is-running" />
            进行中
          </span>
          <span className="task-flow-legend-item">
            <i className="is-completed" />
            已完成
          </span>
          <span className="task-flow-legend-item">
            <i className="is-failed" />
            失败
          </span>
          <span className="task-flow-legend-sep" />
          <span className="task-flow-legend-item">色点 = 执行 Agent</span>
        </div>
      </div>

      <div className="task-phases task-phases-current">{renderPhase(activePhase, activeIndex)}</div>

      {historyExpanded ? (
        <section className="task-phase-history" id={historyId} aria-label={`历史规划（${historyPhases.length} 个）`}>
          <header className="task-phase-history-head">
            <History size={13} aria-hidden="true" />
            <strong>历史规划</strong>
            <span className="task-phase-history-sub">
              {historyPhases.length} 个较早计划版本 · 共 {historyStepTotal} 个步骤 · 仅查看
            </span>
          </header>
          <div className="task-phases">{historyPhases.map((p) => renderPhase(p, ordered.indexOf(p)))}</div>
        </section>
      ) : null}
    </div>
  );
}
