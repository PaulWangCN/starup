import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import {
  AlertTriangle,
  Ban,
  Bot,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Circle,
  CircleDot,
  CircleSlash,
  Clock,
  Copy,
  ExternalLink,
  History,
  Info,
  ListChecks,
  Loader2,
  Package,
  Pause,
  Play,
  RefreshCw,
  RotateCcw,
  Route,
  SlidersHorizontal,
  Workflow,
  XCircle,
} from 'lucide-react';
import {
  api,
  errMsg,
  type WorkflowAction,
} from '../../api';
import type {
  Agent,
  ArtifactType,
  Board,
  BoardStage,
  PauseKind,
  ProvidersResponse,
  PlanStep,
  Session,
  StepStatus,
  TaskArtifact,
  TaskPlan,
  TaskRun,
  WorkflowRunKind,
  WorkflowView,
} from '../../types';
import { AgentTile } from '../AgentTile';
import { Markdown } from '../Markdown';
import { useToast } from '../ToastProvider';
import {
  Badge,
  Button,
  ConfirmDialog,
  EmptyState,
  ErrorBanner,
  IconButton,
  InlineError,
  type BadgeVariant,
} from '../ui';
import { cx } from '../../lib/cx';
import { copyText } from '../../lib/clipboard';
import {
  formatClock,
  formatDateTime,
  formatDuration,
  relativeTime,
} from '../../lib/format';
import { useInvalidate } from '../../lib/events';
import {
  ARTIFACT_TYPE_LABEL,
  artifactStageLabel,
  pauseKindMeta,
  planStatusMeta,
  RUN_KIND_LABEL,
  RUN_STATUS_META,
  stepStatusMeta,
  type FlowTone,
} from './flowMeta';
import { BoardManagerDrawer } from './BoardManagerDrawer';

export interface WorkflowPanelProps {
  task: Session;
  providers: ProvidersResponse | null;
  onTaskUpdated: (task: Session) => void;
}

type TabKey = 'plan' | 'arms' | 'runs' | 'artifacts';

const TABS: { key: TabKey; label: string; icon: React.ReactNode }[] = [
  { key: 'plan', label: '计划步骤', icon: <ListChecks size={13} aria-hidden="true" /> },
  { key: 'arms', label: 'Agent 手臂', icon: <Bot size={13} aria-hidden="true" /> },
  { key: 'runs', label: '运行记录', icon: <History size={13} aria-hidden="true" /> },
  { key: 'artifacts', label: '产出物', icon: <Package size={13} aria-hidden="true" /> },
];

const ACTION_DONE: Record<WorkflowAction, string> = {
  start: '自动流转已启动',
  pause: '已请求暂停，当前步骤完成后暂停',
  resume: '自动流转已继续',
  retry: '已重新触发失败的步骤',
  cancel: '自动流转已取消',
};

function toneBadge(tone: FlowTone): BadgeVariant {
  switch (tone) {
    case 'done':
      return 'success';
    case 'running':
      return 'accent';
    case 'gate':
    case 'paused':
      return 'warn';
    case 'failed':
      return 'danger';
    default:
      return 'neutral';
  }
}

function StepStatusIcon({ status, size = 14 }: { status: StepStatus; size?: number }) {
  switch (status) {
    case 'running':
      return <Loader2 size={size} className="spin wf-ic-running" aria-hidden="true" />;
    case 'completed':
      return <CheckCircle2 size={size} className="wf-ic-done" aria-hidden="true" />;
    case 'failed':
      return <XCircle size={size} className="wf-ic-failed" aria-hidden="true" />;
    case 'blocked':
      return <AlertTriangle size={size} className="wf-ic-paused" aria-hidden="true" />;
    case 'skipped':
    case 'cancelled':
      return <CircleSlash size={size} className="wf-ic-cancelled" aria-hidden="true" />;
    default:
      return <Circle size={size} className="wf-ic-pending" aria-hidden="true" />;
  }
}

interface ArmInfo {
  agentId: string;
  agent: Agent | null;
  steps: PlanStep[];
  runs: TaskRun[];
  artifacts: TaskArtifact[];
  current: PlanStep | null;
  status: 'running' | 'failed' | 'blocked' | 'done' | 'waiting' | 'idle';
  statusLabel: string;
  tone: FlowTone;
}

function buildArms(view: WorkflowView): ArmInfo[] {
  const agentMap = new Map(view.agents.map((a) => [a.id, a]));
  const ids: string[] = [];
  view.agents.forEach((a) => ids.push(a.id));
  view.steps.forEach((s) => {
    if (!ids.includes(s.agentId)) ids.push(s.agentId);
  });
  view.runs.forEach((r) => {
    if (!ids.includes(r.agentId)) ids.push(r.agentId);
  });
  return ids.map((agentId) => {
    const steps = view.steps.filter((s) => s.agentId === agentId).sort((a, b) => a.seq - b.seq);
    const runs = view.runs.filter((r) => r.agentId === agentId).sort((a, b) => b.startedAt - a.startedAt);
    const stepIds = new Set(steps.map((s) => s.id));
    const stageIds = new Set(runs.map((r) => r.stageId));
    const artifacts = view.artifacts.filter((a) =>
      a.stepId ? stepIds.has(a.stepId) : !!a.stageId && stageIds.has(a.stageId),
    );
    const current = steps.find((s) => s.status === 'running') ?? null;
    let status: ArmInfo['status'] = 'idle';
    let statusLabel = '空闲';
    let tone: FlowTone = 'info';
    if (current) {
      status = 'running';
      statusLabel = '执行中';
      tone = 'running';
    } else if (steps.some((s) => s.status === 'failed')) {
      status = 'failed';
      statusLabel = '有失败步骤';
      tone = 'failed';
    } else if (steps.some((s) => s.status === 'blocked')) {
      status = 'blocked';
      statusLabel = '等待依赖';
      tone = 'paused';
    } else if (steps.length > 0 && steps.every((s) => s.status === 'completed' || s.status === 'skipped')) {
      status = 'done';
      statusLabel = '步骤已完成';
      tone = 'done';
    } else if (steps.some((s) => s.status === 'pending')) {
      status = 'waiting';
      statusLabel = '待命';
      tone = 'info';
    }
    return {
      agentId,
      agent: agentMap.get(agentId) ?? null,
      steps,
      runs,
      artifacts,
      current,
      status,
      statusLabel,
      tone,
    };
  });
}

export function WorkflowPanel({ task, providers, onTaskUpdated }: WorkflowPanelProps) {
  const toast = useToast();
  const [view, setView] = useState<WorkflowView | null>(null);
  const [loading, setLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busy, setBusy] = useState<WorkflowAction | null>(null);
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [confirmError, setConfirmError] = useState<string | null>(null);
  const [tab, setTab] = useState<TabKey>('plan');
  const [expandedSteps, setExpandedSteps] = useState<Set<string>>(new Set());
  const [expandedArtifacts, setExpandedArtifacts] = useState<Set<string>>(new Set());
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [managerOpen, setManagerOpen] = useState(false);
  const [managerLoading, setManagerLoading] = useState(false);
  const [managerAgents, setManagerAgents] = useState<Agent[]>([]);

  const reqSeq = useRef(0);
  const taskIdRef = useRef(task.id);
  const touchedStepsRef = useRef<Set<string>>(new Set());
  const copyTimerRef = useRef<number | null>(null);
  const onTaskUpdatedRef = useRef(onTaskUpdated);
  onTaskUpdatedRef.current = onTaskUpdated;

  const syncSession = useCallback(async () => {
    try {
      const res = await api.getSession(taskIdRef.current);
      onTaskUpdatedRef.current(res.session);
    } catch {
      // 忽略：看板轮询会兜底刷新任务状态
    }
  }, []);

  const refresh = useCallback(async (silent = false) => {
    const id = taskIdRef.current;
    const seq = ++reqSeq.current;
    if (silent) setRefreshing(true);
    else setLoading(true);
    try {
      const res = await api.getTaskWorkflow(id);
      if (seq !== reqSeq.current || id !== taskIdRef.current) return;
      setView(res.workflow);
      setError(null);
      const auto = res.workflow.steps.filter(
        (s) =>
          (s.status === 'failed' || s.status === 'running' || s.status === 'blocked') &&
          !touchedStepsRef.current.has(s.id),
      );
      if (auto.length > 0) {
        setExpandedSteps((prev) => {
          const next = new Set(prev);
          auto.forEach((s) => next.add(s.id));
          return next;
        });
      }
    } catch (e) {
      if (seq !== reqSeq.current || id !== taskIdRef.current) return;
      const msg = errMsg(e, '加载工作流状态失败');
      if (silent) {
        // 静默刷新失败时不打断当前界面，只在原本无数据时给出错误
        setView((cur) => {
          if (!cur) setError(msg);
          return cur;
        });
      } else {
        setError(msg);
      }
    } finally {
      if (seq === reqSeq.current) {
        if (silent) setRefreshing(false);
        else setLoading(false);
      }
    }
  }, []);

  // 切换任务：重置所有本地状态并重新加载
  useEffect(() => {
    taskIdRef.current = task.id;
    reqSeq.current += 1;
    touchedStepsRef.current = new Set();
    setView(null);
    setError(null);
    setActionError(null);
    setConfirmCancel(false);
    setConfirmError(null);
    setBusy(null);
    setTab('plan');
    setExpandedSteps(new Set());
    setExpandedArtifacts(new Set());
    setCopiedId(null);
    setManagerOpen(false);
    void refresh(false);
    return () => {
      reqSeq.current += 1;
    };
  }, [task.id, refresh]);

  // 任务关键字段变化（状态、自动流转开关、看板、运行标记）时静默刷新
  const triggerKey = `${task.task?.status ?? ''}|${task.running ? 1 : 0}|${task.boardId ?? ''}|${task.autoFlow ? 1 : 0}`;
  const triggerKeyRef = useRef(triggerKey);
  useEffect(() => {
    if (triggerKeyRef.current === triggerKey) return;
    triggerKeyRef.current = triggerKey;
    if (taskIdRef.current !== task.id) return;
    void refresh(true);
  }, [triggerKey, task.id, refresh]);

  // 全局失效事件（任务有变化时）静默刷新
  useInvalidate(['tasks'], () => {
    void refresh(true);
  }, 700);

  // 运行中轮询（页面隐藏时暂停）
  const liveRunning = !!view?.running || (view === null && task.running);
  useEffect(() => {
    if (!liveRunning) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void refresh(true);
    }, 2500);
    return () => window.clearInterval(timer);
  }, [liveRunning, refresh]);

  useEffect(
    () => () => {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    },
    [],
  );

  const plan = view?.plan ?? null;
  const steps = view?.steps ?? [];
  const runs = view?.runs ?? [];
  const artifacts = view?.artifacts ?? [];
  const arms = useMemo(() => (view ? buildArms(view) : []), [view]);
  const stepMap = useMemo(() => new Map(steps.map((s) => [s.id, s])), [steps]);

  const startable =
    !!view &&
    view.canStart &&
    (!plan || plan.status === 'cancelled' || plan.status === 'failed' || plan.status === 'completed');
  const resumable =
    !!plan &&
    !!view &&
    !view.running &&
    (plan.status === 'paused' ||
      (!!plan.pauseKind &&
        plan.pauseKind !== 'plan_failed' &&
        plan.status !== 'completed' &&
        plan.status !== 'cancelled' &&
        plan.status !== 'failed'));
  const cancellable =
    !!view &&
    view.canCancel &&
    (view.running ||
      resumable ||
      (!!plan && plan.status !== 'completed' && plan.status !== 'cancelled'));

  const execute = async (action: WorkflowAction) => {
    if (busy) return;
    setBusy(action);
    setActionError(null);
    setConfirmError(null);
    try {
      const res = await api.workflowAction(taskIdRef.current, action);
      setView(res.workflow);
      setConfirmCancel(false);
      toast.success(ACTION_DONE[action]);
      void syncSession();
    } catch (e) {
      const msg = errMsg(e, '工作流操作失败');
      if (action === 'cancel') {
        setConfirmError(msg);
        toast.error(msg);
      } else {
        setActionError(msg);
        toast.error(msg);
      }
    } finally {
      setBusy(null);
    }
  };

  const handleCancelConfirm = () => {
    void execute('cancel');
  };

  const openManager = async () => {
    if (managerLoading) return;
    setManagerLoading(true);
    try {
      const res = await api.listAgents();
      setManagerAgents(res.agents);
      setManagerOpen(true);
    } catch (e) {
      toast.error(errMsg(e, '加载 Agent 列表失败，无法打开看板管理'));
    } finally {
      setManagerLoading(false);
    }
  };

  const handleBoardsChanged = (boards: Board[], meta?: { createdId?: string }) => {
    void boards;
    void meta;
    window.dispatchEvent(new Event('starup:boards-changed'));
    void refresh(true);
    void syncSession();
  };

  const closeManager = () => {
    setManagerOpen(false);
    window.dispatchEvent(new Event('starup:boards-changed'));
    void refresh(true);
    void syncSession();
  };

  // ---------------- 状态摘要文案 ----------------
  let stateKind: 'running' | 'paused' | 'failed' | 'completed' | 'cancelled' | 'idle' = 'idle';
  let stateTitle = '';
  let stateSub = '';
  if (view) {
    const currentStageName = view.currentStage?.name ?? '当前阶段';
    const activeStep = steps.find((s) => s.status === 'running') ?? null;
    if (view.running) {
      stateKind = 'running';
      if (activeStep) {
        stateTitle = '自动流转执行中';
        stateSub = `当前阶段「${currentStageName}」· 正在执行步骤 ${activeStep.seq}${steps.length ? `/${steps.length}` : ''}：${activeStep.title}`;
      } else if (plan && plan.status === 'review') {
        stateTitle = '验收进行中';
        stateSub = `当前阶段「${currentStageName}」· 验收 Agent 正在检查步骤产出`;
      } else if (plan) {
        stateTitle = '自动流转执行中';
        stateSub = `当前阶段「${currentStageName}」· 总控 Agent 正在调度下一步`;
      } else {
        stateTitle = '正在生成执行计划';
        stateSub = `看板「${view.boardName}」· 总控 Agent 正在拆解目标与步骤依赖`;
      }
    } else if (plan && plan.status === 'paused') {
      const meta = pauseKindMeta(plan.pauseKind);
      stateKind = 'paused';
      stateTitle = meta.label;
      stateSub = plan.pauseReason || plan.error || meta.fallback;
    } else if (plan && plan.status === 'failed') {
      stateKind = 'failed';
      stateTitle = pauseKindMeta(plan.pauseKind ?? 'plan_failed').label || '流程失败';
      stateSub = plan.error || plan.pauseReason || '自动流程执行失败，请检查原因后重试。';
    } else if (plan && plan.status === 'completed') {
      stateKind = 'completed';
      stateTitle = `流程已完成 · ${view.currentStage?.name ?? '已完成'}`;
      const done = steps.filter((s) => s.status === 'completed' || s.status === 'skipped').length;
      const failed = steps.filter((s) => s.status === 'failed').length;
      stateSub = `共 ${steps.length} 个步骤，完成 ${done} 个${failed ? `，失败 ${failed} 个` : ''} · 模型调用 ${plan.runCount} 次`;
    } else if (plan && plan.status === 'cancelled') {
      stateKind = 'cancelled';
      stateTitle = '自动流转已取消';
      stateSub = plan.pauseReason || '已完成的步骤与产出仍然保留，可重新开始。';
    } else if (plan && plan.pauseKind) {
      const meta = pauseKindMeta(plan.pauseKind);
      stateKind = meta.tone === 'failed' ? 'failed' : 'paused';
      stateTitle = meta.label;
      stateSub = plan.pauseReason || plan.error || meta.fallback;
    } else if (!plan) {
      stateKind = 'idle';
      stateTitle = '尚未开始自动流转';
      stateSub = view.canStart
        ? '点击「开始自动流转」，总控 Agent 会拆解目标并分派步骤；各阶段按人工确认门与自动设置依次流转。'
        : '当前任务状态无法启动自动流转，你仍可直接在对话中与 Agent 交流。';
    } else {
      stateKind = 'idle';
      stateTitle = '等待调度';
      stateSub = plan.pauseReason || '总控 Agent 即将继续调度，正在同步最新状态。';
    }
  }

  const resumeLabel = plan?.pauseKind === 'gate' ? '确认通过并继续' : '继续执行';
  const retryLabel = plan?.pauseKind === 'plan_failed' ? '重新规划' : '重试失败步骤';
  const startLabel = plan ? '重新开始' : '开始自动流转';

  const toggleStep = (id: string) => {
    touchedStepsRef.current.add(id);
    setExpandedSteps((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleArtifact = (id: string) => {
    setExpandedArtifacts((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleCopyArtifact = async (artifact: TaskArtifact) => {
    const ok = await copyText(artifact.content);
    if (!ok) {
      toast.error('复制失败，请展开后手动选择文本复制');
      return;
    }
    toast.success('已复制产出物内容');
    setCopiedId(artifact.id);
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    copyTimerRef.current = window.setTimeout(() => {
      setCopiedId((cur) => (cur === artifact.id ? null : cur));
      copyTimerRef.current = null;
    }, 1800);
  };

  const counts: Record<TabKey, number> = {
    plan: steps.length,
    arms: arms.length,
    runs: runs.length,
    artifacts: artifacts.length,
  };

  return (
    <section className="wf-panel" aria-label="自动流转">
      <div className="wf-panel-head">
        <div className="wf-panel-title-row">
          <h3 className="wf-panel-title">
            <Workflow size={15} aria-hidden="true" /> 自动流转
          </h3>
          {view && view.boardId && (
            <span className="wf-board-chip" title={`所属看板：${view.boardName}`}>
              <span className="wf-board-chip-icon" aria-hidden="true">🧭</span>
              <span className="wf-board-chip-name">{view.boardName}</span>
              {view.autoFlow && <span className="wf-board-chip-auto">任务默认自动流转</span>}
            </span>
          )}
        </div>
        <div className="wf-panel-head-actions">
          <Button
            size="sm"
            variant="ghost"
            icon={<SlidersHorizontal size={14} />}
            loading={managerLoading}
            onClick={() => void openManager()}
          >
            管理看板
          </Button>
          <IconButton
            label="刷新工作流状态"
            size="sm"
            variant="ghost"
            loading={refreshing && !!view}
            disabled={loading || refreshing}
            onClick={() => void refresh(!!view)}
          >
            <RefreshCw size={14} />
          </IconButton>
        </div>
      </div>

      {loading && !view && (
        <div className="wf-panel-skeleton" aria-label="正在加载工作流状态" role="status">
          <span className="wf-sk wf-sk-bar" />
          <span className="wf-sk wf-sk-status" />
          <span className="wf-sk wf-sk-row" />
          <span className="wf-sk wf-sk-row" />
        </div>
      )}

      {!loading && error && !view && (
        <ErrorBanner message={error} onRetry={() => void refresh(false)} />
      )}

      {view && !view.boardId && (
        <div className="wf-panel-noboard">
          <div className="callout callout-warn">
            <Info size={15} aria-hidden="true" />
            <div className="callout-body">
              <div className="callout-title">该任务尚未绑定看板</div>
              <div className="callout-sub">
                未绑定看板的任务无法启动自动流转；你仍可在下方对话区直接与 Agent 交流，或前往看板页面新建任务。
              </div>
              <div className="wf-noboard-actions">
                <Button size="sm" variant="secondary" icon={<SlidersHorizontal size={13} />} loading={managerLoading} onClick={() => void openManager()}>
                  管理看板
                </Button>
              </div>
            </div>
          </div>
        </div>
      )}

      {view && view.boardId && (
        <>
          {/* 阶段流转条 */}
          <div className="wf-flow" role="group" aria-label="工作流阶段">
            {view.stages.map((stage, i) => {
              const isCurrent = i === view.stageIndex;
              const isPast = i < view.stageIndex;
              const state = isCurrent ? 'current' : isPast ? 'past' : 'upcoming';
              const style = isCurrent
                ? ({ '--wf-stage-color': stage.color } as CSSProperties)
                : undefined;
              return (
                <span key={stage.id} className="wf-flow-item">
                  {i > 0 && <ChevronRight size={12} className="wf-flow-sep" aria-hidden="true" />}
                  <span
                    className={cx('wf-flow-node', `is-${state}`, isCurrent && view.running && 'is-running')}
                    style={style}
                    title={isCurrent ? `当前阶段：${stage.name}` : stage.name}
                    aria-current={isCurrent ? 'step' : undefined}
                  >
                    <span
                      className="wf-flow-dot"
                      style={isCurrent || isPast ? { background: stage.color, borderColor: stage.color } : undefined}
                      aria-hidden="true"
                    />
                    <span className="wf-flow-name">{stage.name}</span>
                  </span>
                </span>
              );
            })}
          </div>

          {/* 状态与操作 */}
          <div className={cx('wf-status', `is-${stateKind}`)}>
            <div className="wf-status-main">
              <span className="wf-status-icon" aria-hidden="true">
                {stateKind === 'running' ? (
                  <Loader2 size={17} className="spin" />
                ) : stateKind === 'paused' ? (
                  <Pause size={17} />
                ) : stateKind === 'failed' ? (
                  <AlertTriangle size={17} />
                ) : stateKind === 'completed' ? (
                  <CheckCircle2 size={17} />
                ) : stateKind === 'cancelled' ? (
                  <Ban size={17} />
                ) : (
                  <CircleDot size={17} />
                )}
              </span>
              <div className="wf-status-text">
                <div className="wf-status-title">
                  <span>{stateTitle}</span>
                  {plan && (
                    <Badge variant={toneBadge(planStatusMeta(plan.status).tone)} dot>
                      {planStatusMeta(plan.status).label}
                    </Badge>
                  )}
                  {plan && plan.pauseKind && !view.running && plan.status === 'paused' && (
                    <Badge variant={toneBadge(pauseKindMeta(plan.pauseKind).tone)}>
                      {pauseKindMeta(plan.pauseKind).label}
                    </Badge>
                  )}
                  {plan && plan.runCount > 0 && (
                    <span className="wf-run-count" title="已消耗的模型调用次数">
                      模型调用 {plan.runCount} 次
                    </span>
                  )}
                </div>
                <div className="wf-status-sub">{stateSub}</div>
              </div>
            </div>
            <div className="wf-status-actions">
              {cancellable && (
                <Button
                  size="sm"
                  variant="danger-ghost"
                  icon={<Ban size={13} />}
                  loading={busy === 'cancel' && !confirmCancel}
                  disabled={!!busy}
                  onClick={() => {
                    setConfirmError(null);
                    setConfirmCancel(true);
                  }}
                >
                  取消流程
                </Button>
              )}
              {view.running && view.canPause && (
                <Button
                  size="sm"
                  variant="secondary"
                  icon={<Pause size={13} />}
                  loading={busy === 'pause'}
                  disabled={!!busy}
                  title="当前步骤结束后暂停，现场会保留"
                  onClick={() => void execute('pause')}
                >
                  暂停
                </Button>
              )}
              {resumable && (
                <Button
                  size="sm"
                  variant="secondary"
                  icon={<RotateCcw size={13} />}
                  loading={busy === 'retry'}
                  disabled={!!busy || !view.canRetry}
                  title={view.canRetry ? retryLabel : '当前没有可重试的失败步骤'}
                  onClick={() => void execute('retry')}
                >
                  {retryLabel}
                </Button>
              )}
              {resumable && (
                <Button
                  size="sm"
                  variant="primary"
                  icon={<Play size={13} />}
                  loading={busy === 'resume'}
                  disabled={!!busy}
                  onClick={() => void execute('resume')}
                >
                  {resumeLabel}
                </Button>
              )}
              {startable && !resumable && (
                <Button
                  size="sm"
                  variant="primary"
                  icon={<Play size={13} />}
                  loading={busy === 'start'}
                  disabled={!!busy}
                  onClick={() => void execute('start')}
                >
                  {startLabel}
                </Button>
              )}
            </div>
            {actionError && (
              <div className="wf-status-error">
                <InlineError message={actionError} />
              </div>
            )}
          </div>

          {/* 标签页 */}
          <div className="wf-tabs" role="tablist" aria-label="工作流详情">
            {TABS.map((t) => (
              <button
                key={t.key}
                type="button"
                role="tab"
                id={`wf-tab-${t.key}`}
                aria-selected={tab === t.key}
                aria-controls="wf-tabpanel"
                className={cx('wf-tab', tab === t.key && 'is-active')}
                onClick={() => setTab(t.key)}
              >
                <span className="wf-tab-icon" aria-hidden="true">{t.icon}</span>
                <span className="wf-tab-label">{t.label}</span>
                <span className="wf-tab-count">{counts[t.key]}</span>
              </button>
            ))}
          </div>

          <div
            className="wf-tabpanel"
            role="tabpanel"
            id="wf-tabpanel"
            aria-labelledby={`wf-tab-${tab}`}
          >
            {/* ---------- 计划步骤 ---------- */}
            {tab === 'plan' && (
              <>
                {!plan ? (
                  <EmptyState
                    compact
                    icon={<Route size={22} />}
                    title="还没有执行计划"
                    description={
                      view.canStart
                        ? '点击下方按钮开始，总控 Agent 会拆解目标、拆分步骤并指派负责的 Agent。'
                        : '启动自动流转后，总控 Agent 生成的执行计划会展示在这里。'
                    }
                    action={
                      startable ? (
                        <Button
                          size="sm"
                          variant="primary"
                          icon={<Play size={13} />}
                          loading={busy === 'start'}
                          disabled={!!busy}
                          onClick={() => void execute('start')}
                        >
                          {startLabel}
                        </Button>
                      ) : undefined
                    }
                  />
                ) : (
                  <>
                    <div className="wf-plan-summary">
                      <div className="wf-plan-summary-head">
                        <Badge variant={toneBadge(planStatusMeta(plan.status).tone)} dot>
                          计划 · {planStatusMeta(plan.status).label}
                        </Badge>
                        {plan.pauseKind && (
                          <Badge variant={toneBadge(pauseKindMeta(plan.pauseKind).tone)}>
                            {pauseKindMeta(plan.pauseKind).label}
                          </Badge>
                        )}
                        <span className="wf-plan-meta">
                          <Clock size={12} aria-hidden="true" />
                          创建于 {formatDateTime(plan.createdAt)} · 更新于 {relativeTime(plan.updatedAt)}
                        </span>
                      </div>
                      {plan.summary ? (
                        <div className="wf-plan-summary-md">
                          <Markdown content={plan.summary} />
                        </div>
                      ) : (
                        <div className="wf-plan-summary-empty">总控 Agent 未提供计划概述。</div>
                      )}
                      {(plan.pauseReason || plan.error) && (
                        <div
                          className={cx(
                            'callout',
                            plan.status === 'failed' ? 'callout-danger' : 'callout-warn',
                            'wf-plan-note',
                          )}
                        >
                          <AlertTriangle size={15} aria-hidden="true" />
                          <div className="callout-body">
                            <div className="callout-title">
                              {plan.status === 'failed' ? '失败原因' : '暂停原因'}
                            </div>
                            <div className="callout-sub">{plan.error || plan.pauseReason}</div>
                            {plan.pauseReason && plan.error && plan.pauseReason !== plan.error && (
                              <div className="callout-sub">补充说明：{plan.pauseReason}</div>
                            )}
                          </div>
                        </div>
                      )}
                    </div>

                    {steps.length === 0 ? (
                      <EmptyState
                        compact
                        icon={<ListChecks size={22} />}
                        title="计划中还没有步骤"
                        description="总控 Agent 仍在规划，稍后会自动刷新；也可以点击右上角刷新按钮。"
                      />
                    ) : (
                      <div className="wf-steps">
                        {steps.map((step) => {
                          const meta = stepStatusMeta(step.status);
                          const isOpen = expandedSteps.has(step.id);
                          const agent = view.agents.find((a) => a.id === step.agentId) ?? null;
                          const depLabels = step.dependsOn
                            .map((id) => stepMap.get(id))
                            .filter((s): s is PlanStep => !!s)
                            .map((s) => `#${s.seq}`);
                          return (
                            <article
                              key={step.id}
                              className={cx('wf-step', `is-${step.status}`, isOpen && 'is-open')}
                            >
                              <div className="wf-step-head">
                                <span className="wf-step-seq" title={`步骤 ${step.seq}`}>
                                  {String(step.seq).padStart(2, '0')}
                                </span>
                                <span className="wf-step-state-icon">
                                  <StepStatusIcon status={step.status} size={15} />
                                </span>
                                <div className="wf-step-heading">
                                  <div className="wf-step-title">{step.title}</div>
                                  <div className="wf-step-meta">
                                    <span className="wf-step-agent">
                                      <AgentTile
                                        icon={agent?.icon ?? '🤖'}
                                        color={agent?.color ?? '#6c8cff'}
                                        size="xs"
                                      />
                                      <span>{agent?.name ?? step.agentId}</span>
                                    </span>
                                    {depLabels.length > 0 && (
                                      <span className="wf-step-deps" title={`依赖步骤：${depLabels.join('、')}`}>
                                        <Route size={11} aria-hidden="true" />
                                        依赖 {depLabels.join('、')}
                                      </span>
                                    )}
                                    {step.attempts > 1 && (
                                      <span className="wf-step-attempts">已尝试 {step.attempts} 次</span>
                                    )}
                                  </div>
                                </div>
                                <Badge variant={toneBadge(meta.tone)} dot className="wf-step-badge">
                                  {meta.label}
                                </Badge>
                                <IconButton
                                  label={isOpen ? `收起步骤「${step.title}」详情` : `展开步骤「${step.title}」详情`}
                                  size="sm"
                                  variant="ghost"
                                  aria-expanded={isOpen}
                                  onClick={() => toggleStep(step.id)}
                                  className="wf-step-toggle"
                                >
                                  <ChevronDown size={15} className={cx('wf-chev', isOpen && 'is-open')} />
                                </IconButton>
                              </div>
                              {isOpen && (
                                <div className="wf-step-body">
                                  {step.description && (
                                    <div className="wf-step-block">
                                      <div className="wf-step-label">目标说明</div>
                                      <div className="wf-step-desc">{step.description}</div>
                                    </div>
                                  )}
                                  {step.instruction && (
                                    <div className="wf-step-block">
                                      <div className="wf-step-label">执行指令</div>
                                      <pre className="wf-pre wf-step-instruction">{step.instruction}</pre>
                                    </div>
                                  )}
                                  {step.acceptance.length > 0 && (
                                    <div className="wf-step-block">
                                      <div className="wf-step-label">验收标准</div>
                                      <ul className="wf-step-accept">
                                        {step.acceptance.map((a, i) => (
                                          <li key={i}>{a}</li>
                                        ))}
                                      </ul>
                                    </div>
                                  )}
                                  <div className="wf-step-block">
                                    <div className="wf-step-label">步骤产出</div>
                                    {step.output ? (
                                      <div className="wf-md-box wf-step-output">
                                        <Markdown content={step.output} />
                                      </div>
                                    ) : (
                                      <div className="wf-step-empty-output">
                                        {step.status === 'running'
                                          ? '步骤正在执行，完成后会展示产出…'
                                          : step.status === 'pending'
                                            ? '步骤尚未开始执行。'
                                            : '该步骤没有文本产出。'}
                                      </div>
                                    )}
                                  </div>
                                  {step.error && (
                                    <div className="callout callout-danger wf-step-error">
                                      <AlertTriangle size={14} aria-hidden="true" />
                                      <div className="callout-body">
                                        <div className="callout-title">执行出错</div>
                                        <div className="callout-sub">{step.error}</div>
                                      </div>
                                    </div>
                                  )}
                                  <div className="wf-step-foot">
                                    {step.startedAt && <span>开始于 {formatDateTime(step.startedAt)}</span>}
                                    {step.finishedAt && <span>结束于 {formatDateTime(step.finishedAt)}</span>}
                                    <span>
                                      步骤 ID <code>{step.id}</code>
                                    </span>
                                  </div>
                                </div>
                              )}
                            </article>
                          );
                        })}
                      </div>
                    )}
                  </>
                )}
              </>
            )}

            {/* ---------- Agent 手臂 ---------- */}
            {tab === 'arms' && (
              <>
                {arms.length === 0 ? (
                  <EmptyState
                    compact
                    icon={<Bot size={22} />}
                    title="看板中还没有可用的 Agent"
                    description="请在「管理看板」中为看板勾选参与的 Agent。"
                  />
                ) : (
                  <>
                    <p className="wf-tab-hint">
                      <Info size={13} aria-hidden="true" />
                      <span>
                        每个参与的 Agent 是流程中的一条「手臂」：总控 Agent 会按阶段负责人和步骤依赖，把规划好的步骤分派给对应手臂执行，验收由验收 / 测试 Agent 完成。
                      </span>
                    </p>
                    <div className="wf-arms">
                      {arms.map((arm) => {
                        const total = arm.steps.length;
                        const done = arm.steps.filter(
                          (s) => s.status === 'completed' || s.status === 'skipped',
                        ).length;
                        const pct = total > 0 ? Math.round((done / total) * 100) : 0;
                        const lastRun = arm.runs[0];
                        return (
                          <article
                            key={arm.agentId}
                            className={cx('wf-arm', `is-${arm.status}`)}
                          >
                            <div className="wf-arm-head">
                              <AgentTile
                                icon={arm.agent?.icon ?? '🤖'}
                                color={arm.agent?.color ?? '#6c8cff'}
                                size="sm"
                                dim={arm.agent?.enabled === false}
                              />
                              <div className="wf-arm-id">
                                <div className="wf-arm-name" title={arm.agent?.name ?? arm.agentId}>
                                  {arm.agent?.name ?? arm.agentId}
                                </div>
                                <div className={cx('wf-arm-state', `is-${arm.status}`)}>
                                  <span className="wf-arm-dot" aria-hidden="true" />
                                  {arm.statusLabel}
                                  {arm.agent && arm.agent.enabled === false && (
                                    <span className="wf-arm-disabled">· 已停用</span>
                                  )}
                                </div>
                              </div>
                              <span className="wf-arm-pct" title="已完成步骤占比">
                                {total > 0 ? `${pct}%` : '—'}
                              </span>
                            </div>
                            {arm.current && (
                              <div className="wf-arm-current">
                                <Loader2 size={12} className="spin" aria-hidden="true" />
                                <span>
                                  正在执行步骤 {arm.current.seq}：{arm.current.title}
                                </span>
                              </div>
                            )}
                            {total > 0 && (
                              <div
                                className="wf-arm-bar"
                                role="progressbar"
                                aria-valuemin={0}
                                aria-valuemax={total}
                                aria-valuenow={done}
                                aria-label={`${arm.agent?.name ?? arm.agentId} 步骤完成进度`}
                              >
                                <span style={{ width: `${pct}%` }} />
                              </div>
                            )}
                            <div className="wf-arm-stats">
                              <span title="已完成 / 已分派步骤">
                                <ListChecks size={12} aria-hidden="true" /> 步骤{' '}
                                <b>
                                  {done}/{total}
                                </b>
                              </span>
                              <span title="模型调用次数">
                                <History size={12} aria-hidden="true" /> 运行 <b>{arm.runs.length}</b>
                              </span>
                              <span title="产出物数量">
                                <Package size={12} aria-hidden="true" /> 产出 <b>{arm.artifacts.length}</b>
                              </span>
                            </div>
                            {arm.steps.length > 0 ? (
                              <ul className="wf-arm-steps">
                                {arm.steps.map((s) => {
                                  const meta = stepStatusMeta(s.status);
                                  return (
                                    <li
                                      key={s.id}
                                      className={cx('wf-arm-step', `is-${s.status}`)}
                                      title={`${s.title} · ${meta.label}`}
                                    >
                                      <span className="wf-arm-step-seq">
                                        {String(s.seq).padStart(2, '0')}
                                      </span>
                                      <span className="wf-arm-step-title">{s.title}</span>
                                      <span className="wf-arm-step-status" aria-label={meta.label}>
                                        <StepStatusIcon status={s.status} size={12} />
                                      </span>
                                    </li>
                                  );
                                })}
                              </ul>
                            ) : (
                              <div className="wf-arm-empty">尚未分派步骤</div>
                            )}
                            {lastRun && (
                              <div className="wf-arm-last">
                                <Clock size={11} aria-hidden="true" />
                                <span>
                                  最近运行：{RUN_KIND_LABEL[lastRun.kind] ?? lastRun.kind} ·{' '}
                                  {RUN_STATUS_META[lastRun.status]?.label ?? lastRun.status} ·{' '}
                                  {relativeTime(lastRun.startedAt)}
                                </span>
                              </div>
                            )}
                          </article>
                        );
                      })}
                    </div>
                  </>
                )}
              </>
            )}

            {/* ---------- 运行记录 ---------- */}
            {tab === 'runs' && (
              <>
                {runs.length === 0 ? (
                  <EmptyState
                    compact
                    icon={<History size={22} />}
                    title="还没有运行记录"
                    description="总控 Agent 每次规划、步骤执行与验收都会记录在这里，包含耗时、状态与产出摘要。"
                  />
                ) : (
                  <div className="wf-runs">
                    {[...runs]
                      .sort((a, b) => b.startedAt - a.startedAt)
                      .map((run) => {
                        const meta = RUN_STATUS_META[run.status] ?? { label: run.status, tone: 'info' as FlowTone };
                        const agent = view.agents.find((a) => a.id === run.agentId) ?? null;
                        const stage = view.stages.find((s) => s.id === run.stageId) ?? null;
                        const step = run.stepId ? stepMap.get(run.stepId) ?? null : null;
                        const durationMs =
                          run.finishedAt != null ? Math.max(0, run.finishedAt - run.startedAt) : null;
                        return (
                          <article key={run.id} className={cx('wf-run', `is-${run.status}`)}>
                            <div className="wf-run-head">
                              <span className={cx('wf-run-kind', `is-${run.kind}`)}>
                                {RUN_KIND_LABEL[run.kind as WorkflowRunKind] ?? run.kind}
                              </span>
                              <Badge variant={toneBadge(meta.tone)} dot>
                                {meta.label}
                              </Badge>
                              <span className="wf-run-agent">
                                <AgentTile
                                  icon={agent?.icon ?? '🤖'}
                                  color={agent?.color ?? '#6c8cff'}
                                  size="xs"
                                />
                                <span>{agent?.name ?? run.agentId}</span>
                              </span>
                              <span className="wf-run-time" title={`开始于 ${formatDateTime(run.startedAt)}`}>
                                <Clock size={11} aria-hidden="true" />
                                {formatClock(run.startedAt)}
                                {durationMs != null ? ` · 耗时 ${formatDuration(durationMs)}` : ' · 进行中'}
                              </span>
                            </div>
                            <div className="wf-run-meta">
                              {stage && (
                                <span className="wf-run-stage">
                                  <span
                                    className="wf-run-stage-dot"
                                    style={{ background: stage.color }}
                                    aria-hidden="true"
                                  />
                                  阶段「{stage.name}」
                                </span>
                              )}
                              {step && (
                                <span className="wf-run-step">
                                  步骤 {step.seq}：{step.title}
                                </span>
                              )}
                              {run.sessionId && (
                                <a
                                  className="wf-run-link"
                                  href={`#/chat/${run.sessionId}`}
                                  title="在新页面打开这次运行的会话记录"
                                >
                                  查看运行会话
                                  <ExternalLink size={11} aria-hidden="true" />
                                </a>
                              )}
                            </div>
                            {run.summary && <div className="wf-run-summary">{run.summary}</div>}
                            {run.error && (
                              <div className="wf-run-error">
                                <AlertTriangle size={13} aria-hidden="true" />
                                <span>{run.error}</span>
                              </div>
                            )}
                          </article>
                        );
                      })}
                  </div>
                )}
              </>
            )}

            {/* ---------- 产出物 ---------- */}
            {tab === 'artifacts' && (
              <>
                {artifacts.length === 0 ? (
                  <EmptyState
                    compact
                    icon={<Package size={22} />}
                    title="还没有产出物"
                    description="规划、步骤与验收的产出会保存为产出物，可以在这里查看并一键复制。"
                  />
                ) : (
                  <>
                    <p className="wf-tab-hint">
                      <Info size={13} aria-hidden="true" />
                      <span>
                        共 {artifacts.length} 项产出物，按时间倒序排列。展开可查看 Markdown 正文，点击复制按钮可复制完整原文。
                      </span>
                    </p>
                    <div className="wf-artifacts">
                      {[...artifacts]
                        .sort((a, b) => b.createdAt - a.createdAt)
                        .map((artifact) => {
                          const isOpen = expandedArtifacts.has(artifact.id);
                          const stageLabel = artifactStageLabel(artifact, steps, view.stages);
                          const typeLabel =
                            ARTIFACT_TYPE_LABEL[artifact.type as ArtifactType] ?? artifact.type;
                          const copied = copiedId === artifact.id;
                          const preview = artifact.content.replace(/\s+/g, ' ').trim().slice(0, 140);
                          return (
                            <article
                              key={artifact.id}
                              className={cx('wf-artifact', `is-${artifact.type}`, isOpen && 'is-open')}
                            >
                              <div className="wf-artifact-head">
                                <span className="wf-artifact-type">
                                  <Package size={12} aria-hidden="true" />
                                  {typeLabel}
                                </span>
                                <div className="wf-artifact-heading">
                                  <div className="wf-artifact-title">{artifact.title || '（未命名产出物）'}</div>
                                  <div className="wf-artifact-meta">
                                    {stageLabel && <span>{stageLabel}</span>}
                                    <span>{relativeTime(artifact.createdAt)}</span>
                                    <span>{artifact.content.length} 字符</span>
                                  </div>
                                </div>
                                <div className="wf-artifact-actions">
                                  <IconButton
                                    label={copied ? '已复制产出物内容' : '复制产出物内容'}
                                    size="sm"
                                    variant="ghost"
                                    className={cx(copied && 'is-copied')}
                                    onClick={() => void handleCopyArtifact(artifact)}
                                  >
                                    {copied ? <Check size={14} /> : <Copy size={14} />}
                                  </IconButton>
                                  <IconButton
                                    label={isOpen ? `收起产出物「${artifact.title}」` : `展开产出物「${artifact.title}」`}
                                    size="sm"
                                    variant="ghost"
                                    aria-expanded={isOpen}
                                    onClick={() => toggleArtifact(artifact.id)}
                                  >
                                    <ChevronDown size={15} className={cx('wf-chev', isOpen && 'is-open')} />
                                  </IconButton>
                                </div>
                              </div>
                              {isOpen ? (
                                <div className="wf-artifact-content">
                                  {artifact.content ? (
                                    <Markdown content={artifact.content} />
                                  ) : (
                                    <div className="wf-artifact-empty">该产出物内容为空。</div>
                                  )}
                                </div>
                              ) : (
                                preview && <div className="wf-artifact-preview">{preview}{artifact.content.length > 140 ? '…' : ''}</div>
                              )}
                            </article>
                          );
                        })}
                    </div>
                  </>
                )}
              </>
            )}
          </div>
        </>
      )}

      {view && error && (
        <div className="wf-panel-stale">
          <ErrorBanner message={`刷新工作流状态失败：${error}`} onRetry={() => void refresh(true)} retryLabel="重试" />
        </div>
      )}

      <ConfirmDialog
        open={confirmCancel && !!view}
        title="取消自动流转？"
        description="取消后当前运行会被停止，未完成的步骤不会继续执行，也不会回滚已经写入的文件。已完成的步骤、运行记录与产出物都会保留，之后可以点击「重新开始」重新规划。"
        confirmLabel="取消自动流转"
        cancelLabel="继续运行"
        danger
        loading={busy === 'cancel'}
        error={confirmError}
        onConfirm={handleCancelConfirm}
        onClose={() => {
          if (busy === 'cancel') return;
          setConfirmCancel(false);
          setConfirmError(null);
        }}
      />

      <BoardManagerDrawer
        open={managerOpen}
        onClose={closeManager}
        agents={managerAgents.length > 0 ? managerAgents : view?.agents ?? []}
        initialBoardId={view?.boardId ?? null}
        onBoardsChanged={handleBoardsChanged}
      />
    </section>
  );
}

/** 计划卡片中使用的辅助类型导出，便于外部（如测试或故事）复用 */
export type { TaskPlan, BoardStage, PauseKind };
