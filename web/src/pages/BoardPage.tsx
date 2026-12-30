import { memo, useCallback, useDeferredValue, useEffect, useMemo, useState } from 'react';
import '../styles/overview.css';
import {
  AlertTriangle,
  ArrowRight,
  Check,
  Clock,
  Inbox as InboxIcon,
  Loader2,
  Plus,
  RefreshCw,
  Search,
  Sparkles,
  SquareKanban,
  X,
} from 'lucide-react';
import { api, errMsg } from '../api';
import {
  TASK_PHASE_LABELS,
  type Board,
  type InboxView,
  type Session,
  type TaskPhase,
  type TaskProgress,
  type TaskSummary,
  type Workspace,
} from '../types';
import { CreateTaskModal } from '../components/tasks/CreateTaskModal';
import { Button } from '../components/ui';
import { useInvalidate } from '../lib/events';
import { cx } from '../lib/cx';
import { formatDateTime, relativeTime } from '../lib/format';
import { fmtDuration, taskElapsedMs } from '../lib/taskStatusText';
import { keepIfSame } from '../lib/snapshot';
import { navigate } from '../router';

/** 看板总览按「用户看得见的阶段」分列；等你处理的先单独成列，已取消的收在底部折叠区。 */
const OVERVIEW_PHASES = ['attention', 'developing', 'delivering', 'awaiting_acceptance', 'delivered'] as const;
type BoardLane = (typeof OVERVIEW_PHASES)[number] | 'cancelled';

const LANE_LABELS: Record<BoardLane, string> = {
  attention: '待你处理',
  developing: '执行中',
  delivering: '交付中',
  awaiting_acceptance: '待你验收',
  delivered: '已交付',
  cancelled: '已取消',
};

const PHASE_DOT: Record<BoardLane, string> = {
  attention: '#e0a84f',
  developing: '#5b86a8',
  delivering: '#7d8bd6',
  awaiting_acceptance: '#3fa890',
  delivered: '#5aa877',
  cancelled: '#8a8f9c',
};

const PHASE_HINT: Record<BoardLane, string> = {
  attention: '处理审批、回答或确认，任务才能继续',
  developing: '需求在对话中澄清，总控直接执行并派发子代理',
  delivering: '已验收，正在提交 / 合并到基线（冲突自动处理中）',
  awaiting_acceptance: '总控已完成，等你验收',
  delivered: '你已验收并完成交付闭环',
  cancelled: '已取消，历史仍保留',
};

/** 任务实际所处列：进行中/交付中但需要你决定或处理的任务归入「待你处理」。 */
function laneOf(t: TaskSummary): BoardLane {
  const p = taskPhase(t);
  // taskPhase 已把历史 clarifying 并入 developing；这里再兜底一次，保证返回类型落在看板列内。
  if (p === 'clarifying') return 'developing';
  if (p === 'developing' || p === 'delivering') {
    // delivering 带 attention（kind='delivery'，交付失败 / 合并冲突）表示需要你处理。
    return t.task?.attention ? 'attention' : p;
  }
  return p;
}

interface CardSignal {
  progressText: string;
  progressDetail: string;
  /** 确定进度百分比（0-100）；不确定或无进度条时为 null。 */
  percent: number | null;
  /** 是否渲染进度条轨道（可见即渲染，0% 也显示空轨道）。 */
  showBar: boolean;
  /** 运行中但暂无可量化工作单元：不确定动画条，不显示百分比。 */
  indeterminate: boolean;
  waiting: boolean;
  waitingLabel: string | null;
  tone: 'wait' | 'run' | 'done' | 'idle' | 'danger';
}

const ATTENTION_WAIT_LABEL: Record<string, string> = {
  approval: '待你审批',
  failure: '需要你处理',
  question: '等你回答',
  reply: '等你回复',
  plan: '待你确认',
  gate: '等你确认',
  paused: '已暂停',
  delivery: '交付待处理',
};

/** 合并冲突文件列表的紧凑文案：最多列前 4 个，其余折成「等 N 个」。 */
function conflictFilesText(files: string[] | null | undefined): string {
  const list = (files ?? []).map((f) => f.trim()).filter(Boolean);
  if (list.length === 0) return '';
  const head = list.slice(0, 4).join('、');
  return list.length > 4 ? `${head} 等 ${list.length} 个文件` : head;
}

/** 把百分比收敛到 0-100 的整数；缺失或非法值返回 null。 */
function clampPercent(value: number | null | undefined): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return Math.max(0, Math.min(100, Math.round(value)));
}

/**
 * 把后端 TaskProgress 归一成卡片进度条展示字段：
 * visible → 始终渲染轨道；有确定百分比按宽度展示，否则用不确定动画条（不显示百分比）。
 * 旧后端没有 progress 时退回 fallbackPercent（无则按原逻辑不显示进度条）。
 */
function progressBarOf(
  progress: TaskProgress | null | undefined,
  fallbackPercent: number | null,
): Pick<CardSignal, 'percent' | 'showBar' | 'indeterminate'> {
  if (progress?.visible) {
    const percent = clampPercent(progress.percent);
    const indeterminate = !!progress.indeterminate || percent === null;
    if (indeterminate) return { percent: null, showBar: true, indeterminate: true };
    return { percent, showBar: true, indeterminate: false };
  }
  const percent = clampPercent(fallbackPercent);
  if (percent === null) return { percent: null, showBar: false, indeterminate: false };
  return { percent, showBar: true, indeterminate: false };
}

function signalOf(t: TaskSummary, phase: TaskPhase): CardSignal {
  const wf = t.workflow;
  // 看板只拿到工作流摘要（不含子代理明细）；有子代理时任务页会展示具体进度。
  const total = wf?.stepsTotal ?? 0;
  const done = wf?.stepsCompleted ?? 0;
  const attention = t.task?.attention ?? null;
  const waiting = !!t.task?.waitingOnYou;
  // 后端以持久化的 workflow.status 判定阶段；进程重启后内存里的 running 标记会丢失，
  // 此时只要流程仍处于 planning / executing / review 且没有暂停或等待，就仍按推进中展示。
  const running =
    !!t.running ||
    (!!t.workflow?.status &&
      ['planning', 'executing', 'review', 'running'].includes(t.workflow.status) &&
      !waiting &&
      !t.workflow.pauseKind);
  const base = { waiting, waitingLabel: null as string | null };
  // progress 在旧后端可能缺失；统一走 progressBarOf 的运行时兜底。
  const progress = t.progress ?? null;
  const progressLabel = progress?.label?.trim() || null;

  // 进行中（developing）与交付中（delivering）只要后端给出了 attention（等你回复/回答/确认、待审批、失败、
  // 交付失败/合并冲突等），就展示等待卡片；待验收阶段仍沿用原来的失败/审批例外。已交付/已取消任务不显示等待。
  if (
    attention &&
    phase !== 'delivered' &&
    phase !== 'cancelled' &&
    (phase === 'developing' ||
      phase === 'delivering' ||
      attention.kind === 'failure' ||
      attention.kind === 'approval' ||
      attention.kind === 'delivery')
  ) {
    // 交付失败/合并冲突：卡片详情补上冲突文件（若后端 detail 尚未包含）。
    const conflictFiles =
      phase === 'delivering' || attention.kind === 'delivery' ? (t.delivery?.conflictFiles ?? []) : [];
    const conflictText = conflictFilesText(conflictFiles);
    const detail = attention.detail ?? '';
    const progressDetail =
      conflictText && !conflictFiles.some((f) => detail.includes(f))
        ? [detail, `冲突文件：${conflictText}`].filter(Boolean).join(' · ')
        : detail;
    return {
      ...base,
      progressText: attention.title,
      progressDetail,
      ...progressBarOf(progress, total ? (done / total) * 100 : null),
      waiting: true,
      waitingLabel: ATTENTION_WAIT_LABEL[attention.kind] ?? '等你处理',
      tone: attention.kind === 'failure' || attention.kind === 'delivery' ? 'danger' : 'wait',
    };
  }

  switch (phase) {
    case 'developing': {
      return {
        ...base,
        progressText: '总控正在推进',
        // 后端给出可读进度（如「子代理 2/4 已完成」）时优先展示，否则沿用原文案。
        progressDetail: progressLabel ?? (running ? '总控正在派发子代理并汇总进展' : '流程已暂停，可继续'),
        ...progressBarOf(progress, null),
        tone: running ? 'run' : 'idle',
      };
    }
    case 'delivering': {
      // 已验收、交付进行中/待交付：优先展示后端给出的 statusText / hint（如「正在解决合并冲突（第 N 次）」）。
      const delivery = t.delivery ?? null;
      const statusText = (t.statusText ?? '').trim();
      const hint = (t.hint ?? '').trim();
      const resolving = delivery?.status === 'resolving';
      const conflictText = conflictFilesText(delivery?.conflictFiles);
      if (resolving) {
        const attempts = delivery?.conflictAttempts;
        const fallback =
          typeof attempts === 'number' && attempts > 0 ? `正在解决合并冲突（第 ${attempts} 次）` : '正在解决合并冲突';
        return {
          ...base,
          progressText: statusText || fallback,
          progressDetail: hint || (conflictText ? `冲突文件：${conflictText}` : '大模型正在自动解决合并冲突，完成后继续合并'),
          ...progressBarOf(progress, null),
          tone: 'run',
        };
      }
      return {
        ...base,
        progressText: statusText || '交付中',
        progressDetail: hint || '已验收，正在提交 / 合并到基线',
        ...progressBarOf(progress, null),
        tone: 'run',
      };
    }
    case 'awaiting_acceptance':
      return {
        ...base,
        progressText: total > 0 ? '子代理工作已汇总 · 等待验收' : 'AI 已完成并自检通过',
        progressDetail: '请查看改动与验证结论后验收',
        ...progressBarOf(null, 100),
        waiting: true,
        waitingLabel: '待你验收',
        tone: 'wait',
      };
    case 'delivered':
      return {
        ...base,
        progressText: '已交付',
        progressDetail: '验收通过，交付闭环完成',
        ...progressBarOf(null, 100),
        tone: 'done',
      };
    default:
      // 已取消：不显示进度条（即使后端 progress 异常为 visible）。
      return {
        ...base,
        progressText: '已取消',
        progressDetail: '历史记录仍可查看',
        percent: null,
        showBar: false,
        indeterminate: false,
        tone: 'idle',
      };
  }
}

function taskPhase(t: TaskSummary): TaskPhase {
  const p = (t.task?.phase ?? 'developing') as string;
  // 旧数据里的需求澄清/计划确认/验证中阶段都已并入执行中，避免任务从看板消失。
  if (p === 'clarifying' || p === 'plan_review' || p === 'verifying') return 'developing';
  return p as TaskPhase;
}

const EMPTY_TASKS: TaskSummary[] = [];
/** 每列首屏最多渲染的卡片数；其余按需展开，避免几百个任务一次挂载。 */
const COLUMN_PAGE_SIZE = 12;

/** 卡片上的任务总时长：创建 → 验收/取消；进行中与待验收每秒刷新（只有这段文本重渲染）。 */
const TaskElapsed = memo(function TaskElapsed({ task, phase }: { task: TaskSummary; phase: TaskPhase }) {
  const live = phase === 'developing' || phase === 'awaiting_acceptance';
  const [, setTick] = useState(0);
  useEffect(() => {
    if (!live) return;
    const timer = window.setInterval(() => setTick((n) => n + 1), 1000);
    return () => window.clearInterval(timer);
  }, [live]);
  const ms = taskElapsedMs(task, phase);
  if (ms === null) return null;
  const tip =
    phase === 'delivered' || phase === 'delivering'
      ? `任务总时长：创建于 ${formatDateTime(task.createdAt)}，验收于 ${formatDateTime(task.acceptedAt ?? task.updatedAt)}`
      : phase === 'cancelled'
        ? `任务总时长：创建于 ${formatDateTime(task.createdAt)}，已取消`
        : `任务总时长：创建于 ${formatDateTime(task.createdAt)}，仍在计时`;
  return (
    <span className="ov-card-duration" title={tip}>
      <Clock size={11} aria-hidden="true" />
      用时 {fmtDuration(ms)}
    </span>
  );
});

const BoardCard = memo(function BoardCard({ task }: { task: TaskSummary }) {
  const phaseOfTask = taskPhase(task);
  const sig = signalOf(task, phaseOfTask);
  const active = sig.tone === 'run';
  return (
    <button
      type="button"
      role="listitem"
      className={cx('ov-card', `is-${sig.tone}`, sig.waiting && 'is-waiting')}
      onClick={() => navigate(`/tasks/${encodeURIComponent(task.id)}`)}
    >
      <div className="ov-card-title">{task.title || '未命名任务'}</div>
      {sig.waiting && sig.waitingLabel && (
        <span className={cx('ov-card-wait', sig.tone === 'danger' && 'is-danger')}>
          {sig.tone === 'danger' ? <AlertTriangle size={11} /> : <span className="ov-card-wait-dot" />}
          {sig.waitingLabel}
        </span>
      )}
      <div className="ov-card-progress">
        <div className="ov-card-progress-text">
          {active && <Loader2 size={12} className="spin" />}
          {sig.tone === 'done' && <Check size={12} />}
          <span>{sig.progressText}</span>
          {sig.showBar && !sig.indeterminate && sig.percent !== null && (
            <span className="ov-card-percent">{sig.percent}%</span>
          )}
        </div>
        {sig.showBar && (
          <div
            className={cx('ov-card-track', sig.indeterminate && 'is-indeterminate')}
            role="progressbar"
            aria-label={`${sig.progressText} 进度`}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={sig.indeterminate ? undefined : (sig.percent ?? 0)}
            aria-valuetext={sig.indeterminate ? '进行中' : undefined}
          >
            <div
              className="ov-card-fill"
              style={sig.indeterminate ? undefined : { width: `${sig.percent ?? 0}%` }}
            />
          </div>
        )}
        {sig.progressDetail && <div className="ov-card-detail">{sig.progressDetail}</div>}
      </div>
      <div className="ov-card-foot">
        <span>{task.agentName || '总控'}</span>
        <TaskElapsed task={task} phase={phaseOfTask} />
        <span>{relativeTime(task.updatedAt)}</span>
      </div>
    </button>
  );
});

const BoardColumn = memo(function BoardColumn({
  lane,
  tasks,
  visibleCount,
  onShowMore,
}: {
  lane: BoardLane;
  tasks: TaskSummary[];
  visibleCount: number;
  onShowMore: () => void;
}) {
  const shown = tasks.slice(0, visibleCount);
  const hidden = tasks.length - shown.length;
  return (
    <section className={cx('ov-col', `is-${lane}`)} aria-label={LANE_LABELS[lane]}>
      <header className="ov-col-head">
        <span className="ov-col-dot" style={{ background: PHASE_DOT[lane] }} />
        <h2>{LANE_LABELS[lane]}</h2>
        <span className="ov-col-count">{tasks.length}</span>
      </header>
      <p className="ov-col-hint">{PHASE_HINT[lane]}</p>
      <div className="ov-col-body" role="list">
        {shown.map((t) => (
          <BoardCard key={t.id} task={t} />
        ))}
        {tasks.length === 0 && <div className="ov-col-empty">暂无</div>}
        {hidden > 0 && (
          <button type="button" className="ov-col-more" onClick={onShowMore}>
            显示更多 <span>还有 {hidden} 个</span>
          </button>
        )}
      </div>
    </section>
  );
});

export function BoardPage() {
  const [tasks, setTasks] = useState<TaskSummary[]>([]);
  const [boards, setBoards] = useState<Board[]>([]);
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [inbox, setInbox] = useState<InboxView | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [showCancelled, setShowCancelled] = useState(false);
  const [query, setQuery] = useState('');
  const deferredQuery = useDeferredValue(query);
  const [visibleCounts, setVisibleCounts] = useState<Record<string, number>>({});
  const [cancelledVisible, setCancelledVisible] = useState(COLUMN_PAGE_SIZE);

  const load = useCallback(async (silent = false) => {
    try {
      if (!silent) setLoading(true);
      const [t, b, w, i] = await Promise.all([
        api.listTasks({ summary: true }),
        api.listBoards(),
        api.getWorkspaces(),
        api.getInbox().catch(() => null),
      ]);
      setTasks((prev) => keepIfSame(prev, t.tasks));
      setBoards((prev) => keepIfSame(prev, b.boards));
      setWorkspaces((prev) => keepIfSame(prev, w.workspaces));
      setInbox((prev) => keepIfSame(prev, i));
      setError(null);
    } catch (err) {
      if (!silent) setError(errMsg(err, '加载看板失败'));
    } finally {
      if (!silent) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load(false);
  }, [load]);

  useEffect(() => {
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'hidden') return;
      void load(true);
    }, 5000);
    return () => window.clearInterval(timer);
  }, [load]);

  useInvalidate(['tasks', 'workflow', 'sessions', 'boards', 'inbox'], () => void load(true));

  // 搜索条件变化后回到首屏批量，避免上一次展开的几百张卡片立即重新挂载。
  useEffect(() => {
    setVisibleCounts({});
    setCancelledVisible(COLUMN_PAGE_SIZE);
  }, [deferredQuery]);

  const refresh = async () => {
    setRefreshing(true);
    await load(true);
    setRefreshing(false);
  };

  // 看板是统一的进度总览：不区分、不切换、不配置看板，所有任务按当前阶段自动归档。
  const boardTasks = useMemo(() => [...tasks].sort((a, b) => b.updatedAt - a.updatedAt), [tasks]);

  const filteredTasks = useMemo(() => {
    const q = deferredQuery.trim().toLowerCase();
    if (!q) return boardTasks;
    return boardTasks.filter((t) => {
      const phase = taskPhase(t);
      const sig = signalOf(t, phase);
      return [t.title, t.workspaceName, t.agentName, TASK_PHASE_LABELS[phase], LANE_LABELS[laneOf(t)], sig.progressText, sig.waitingLabel ?? '']
        .join(' ')
        .toLowerCase()
        .includes(q);
    });
  }, [boardTasks, deferredQuery]);

  const grouped = useMemo(() => {
    const map = new Map<BoardLane, TaskSummary[]>();
    for (const p of OVERVIEW_PHASES) map.set(p, []);
    const cancelled: TaskSummary[] = [];
    for (const t of filteredTasks) {
      const p = laneOf(t);
      if (p === 'cancelled') cancelled.push(t);
      else (map.get(p) ?? map.get('developing'))!.push(t);
    }
    return { map, cancelled };
  }, [filteredTasks]);

  const showMore = useCallback((lane: BoardLane) => {
    setVisibleCounts((prev) => ({ ...prev, [lane]: (prev[lane] ?? COLUMN_PAGE_SIZE) + COLUMN_PAGE_SIZE * 2 }));
  }, []);
  const searching = deferredQuery.trim().length > 0;
  const visibleCancelled = grouped.cancelled.slice(0, cancelledVisible);

  const inboxTotal = inbox?.total ?? 0;
  const myTasks = useMemo(() => new Set(boardTasks.map((t) => t.id)), [boardTasks]);
  // 只统计归属看板任务（myTasks）的收件箱条目；对话类提问（targetKind='chat'）不属于任何看板任务，不参与计数。
  const boardInboxCount = inbox
    ? inbox.groups.reduce(
        (n, g) =>
          n +
          g.items.filter(
            (it) =>
              (it.targetKind ?? 'task') !== 'chat' && myTasks.has(it.taskId),
          ).length,
        0,
      )
    : 0;

  const handleCreated = (task: Session) => {
    // 新建后直接进入任务主页，总控会在任务对话里立即开始推进。
    navigate(`/tasks/${encodeURIComponent(task.id)}`);
  };

  return (
    <div className="ov-page">
      <header className="page-head">
        <div className="page-head-main">
          <div className="page-title-row">
            <span className="page-title-icon" aria-hidden="true">
              <SquareKanban size={18} />
            </span>
            <h1 className="page-title">任务</h1>
          </div>
          <p className="page-desc">每个任务只回答三件事：现在到哪一步、进展如何、是否在等你。</p>
        </div>
        <div className="page-head-actions">
          {inbox && inboxTotal > 0 && (
            <button type="button" className="ov-inbox-cta" onClick={() => navigate('/inbox')}>
              <InboxIcon size={15} />
              <span>
                收件箱 <strong>{inboxTotal}</strong> 件待你处理
              </span>
              <ArrowRight size={14} />
            </button>
          )}
          <Button variant="ghost" size="sm" icon={<RefreshCw size={13} className={cx(refreshing && 'spin')} />} onClick={() => void refresh()}>
            刷新
          </Button>
          <Button variant="primary" size="sm" icon={<Plus size={14} />} onClick={() => setCreateOpen(true)} disabled={boards.length === 0}>
            新建任务
          </Button>
        </div>
      </header>

      <div className="ov-board-bar">
        <span className="ov-board-name">
          <Sparkles size={13} /> 统一进度总览
        </span>
        <span className="ov-board-desc">所有任务按阶段自动归档，无需配置流水线</span>
        <label className="ov-search">
          <Search size={13} aria-hidden="true" />
          <input
            value={query}
            placeholder="搜索任务、工作区或状态…"
            aria-label="搜索任务"
            spellCheck={false}
            onChange={(e) => setQuery(e.target.value)}
          />
          {query && (
            <button type="button" aria-label="清空搜索" title="清空搜索" onClick={() => setQuery('')}>
              <X size={12} />
            </button>
          )}
        </label>
        <span className="ov-board-meta">
          {searching ? `匹配 ${filteredTasks.length} / ${boardTasks.length}` : `${boardTasks.length} 个任务`}
        </span>
        {boardInboxCount > 0 && <span className="ov-board-tag is-wait">本看板 {boardInboxCount} 件待办</span>}
      </div>

      {error && (
        <div className="ov-error" role="alert">
          <AlertTriangle size={15} /> {error}
          <button type="button" onClick={() => void load(false)}>
            重试
          </button>
        </div>
      )}

      {loading && boardTasks.length === 0 ? (
        <div className="ov-loading">
          <Loader2 size={18} className="spin" /> 正在加载任务…
        </div>
      ) : (
        <>
          <div className="ov-board" role="list" aria-label="任务阶段总览">
            {OVERVIEW_PHASES.map((lane) => (
              <BoardColumn
                key={lane}
                lane={lane}
                tasks={grouped.map.get(lane) ?? EMPTY_TASKS}
                visibleCount={visibleCounts[lane] ?? COLUMN_PAGE_SIZE}
                onShowMore={() => showMore(lane)}
              />
            ))}
          </div>

          {searching && filteredTasks.length === 0 && (
            <div className="ov-empty">
              <div className="ov-empty-icon">
                <Search size={20} />
              </div>
              <h3>没有匹配「{deferredQuery.trim()}」的任务</h3>
              <p>可以按任务标题、工作区、阶段或当前状态搜索。</p>
              <div className="ov-empty-actions">
                <Button variant="ghost" icon={<X size={14} />} onClick={() => setQuery('')}>
                  清空搜索
                </Button>
              </div>
            </div>
          )}

          {grouped.cancelled.length > 0 && (
            <div className="ov-cancelled">
              <button type="button" className="ov-cancelled-toggle" onClick={() => setShowCancelled((v) => !v)} aria-expanded={showCancelled}>
                <span className="ov-col-dot" style={{ background: PHASE_DOT.cancelled }} />
                已取消 <span className="ov-col-count">{grouped.cancelled.length}</span>
                <span className="ov-cancelled-hint">{showCancelled ? '收起' : '展开查看'}</span>
              </button>
              {showCancelled && (
                <div className="ov-cancelled-list">
                  {visibleCancelled.map((t) => (
                    <button
                      key={t.id}
                      type="button"
                      className="ov-card is-idle is-cancelled"
                      onClick={() => navigate(`/tasks/${encodeURIComponent(t.id)}`)}
                    >
                      <div className="ov-card-title">{t.title || '未命名任务'}</div>
                      <div className="ov-card-foot">
                        <span>{t.agentName || '总控'}</span>
                        <TaskElapsed task={t} phase="cancelled" />
                        <span>{relativeTime(t.updatedAt)}</span>
                      </div>
                    </button>
                  ))}
                  {grouped.cancelled.length > visibleCancelled.length && (
                    <button
                      type="button"
                      className="ov-col-more"
                      onClick={() => setCancelledVisible((v) => v + COLUMN_PAGE_SIZE * 2)}
                    >
                      显示更多 <span>还有 {grouped.cancelled.length - visibleCancelled.length} 个</span>
                    </button>
                  )}
                </div>
              )}
            </div>
          )}

          {boardTasks.length === 0 && (
            <div className="ov-empty">
              <div className="ov-empty-icon">
                <Sparkles size={20} />
              </div>
              <h3>还没有任务</h3>
              <p>点「新建任务」，用一句话说清要做什么。总控会立即开始，自动派发子代理执行并汇报，结果由你验收。</p>
              <div className="ov-empty-actions">
                <Button variant="primary" icon={<Plus size={14} />} onClick={() => setCreateOpen(true)}>
                  新建第一个任务
                </Button>
                <Button variant="ghost" icon={<InboxIcon size={14} />} onClick={() => navigate('/inbox')}>
                  查看收件箱
                </Button>
              </div>
            </div>
          )}
        </>
      )}

      <CreateTaskModal
        open={createOpen}
        workspaces={workspaces}
        boards={boards}
        onClose={() => setCreateOpen(false)}
        onCreated={handleCreated}
      />
    </div>
  );
}
