import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  Check,
  Inbox as InboxIcon,
  Loader2,
  Plus,
  RefreshCw,
  SlidersHorizontal,
  Sparkles,
  SquareKanban,
} from 'lucide-react';
import { api, errMsg } from '../api';
import {
  TASK_PHASE_LABELS,
  type Agent,
  type Board,
  type InboxView,
  type Session,
  type TaskPhase,
  type Workspace,
} from '../types';
import { CreateTaskModal } from '../components/tasks/CreateTaskModal';
import { BoardManagerDrawer } from '../components/workflow/BoardManagerDrawer';
import { Button } from '../components/ui';
import { useInvalidate } from '../lib/events';
import { cx } from '../lib/cx';
import { firstLine, relativeTime, truncate } from '../lib/format';
import { navigate } from '../router';

/** 看板总览按「用户看得见的阶段」分列；已取消的任务收在底部折叠区。 */
const OVERVIEW_PHASES: TaskPhase[] = ['clarifying', 'plan_review', 'developing', 'verifying', 'awaiting_acceptance', 'delivered'];

const PHASE_DOT: Record<string, string> = {
  clarifying: '#8b9bb4',
  plan_review: '#e7b04b',
  developing: '#6c8cff',
  verifying: '#b18cff',
  awaiting_acceptance: '#3fc7a4',
  delivered: '#56b980',
  cancelled: '#8a8f9c',
};

const PHASE_HINT: Record<string, string> = {
  clarifying: '先把需求聊清楚',
  plan_review: '计划待你确认后才会执行',
  developing: '主控按批准的步骤推进',
  verifying: '验证者只读检查并跑测试',
  awaiting_acceptance: 'AI 说完成了，等你验收',
  delivered: '你已验收的交付',
  cancelled: '已取消，历史仍保留',
};

interface CardSignal {
  progressText: string;
  progressDetail: string;
  percent: number | null;
  waiting: boolean;
  waitingLabel: string | null;
  tone: 'wait' | 'run' | 'done' | 'idle' | 'danger';
}

function signalOf(t: Session, phase: TaskPhase): CardSignal {
  const wf = t.workflow;
  const total = wf?.stepsTotal ?? 0;
  const done = wf?.stepsCompleted ?? 0;
  const attention = t.task?.attention ?? null;
  const waiting = !!t.task?.waitingOnYou;
  const running = !!t.running || (!!t.workflow?.status && ['planning', 'executing', 'review'].includes(t.workflow.status) && !waiting);
  const base = { waiting, waitingLabel: null as string | null };

  if (attention && (attention.kind === 'failure' || attention.kind === 'approval') && phase !== 'delivered' && phase !== 'cancelled') {
    return {
      ...base,
      progressText: attention.title,
      progressDetail: attention.detail,
      percent: total ? Math.round((done / total) * 100) : null,
      waiting: true,
      waitingLabel: attention.kind === 'approval' ? '待你审批' : '需要你处理',
      tone: attention.kind === 'approval' ? 'wait' : 'danger',
    };
  }

  switch (phase) {
    case 'clarifying':
      return {
        ...base,
        progressText: running ? '主控正在梳理需求…' : '等待你描述需求',
        progressDetail: running ? '' : '和主控聊清目标与验收标准',
        percent: null,
        tone: running ? 'run' : 'idle',
      };
    case 'plan_review': {
      if (waiting) {
        return {
          ...base,
          progressText: '计划已生成',
          progressDetail: `共 ${total} 步 · 批准后才会改代码`,
          percent: null,
          waiting: true,
          waitingLabel: '待你批准计划',
          tone: 'wait',
        };
      }
      if (running) {
        return { ...base, progressText: '主控正在编写执行计划…', progressDetail: '写好后会停下来请你确认', percent: null, tone: 'run' };
      }
      return { ...base, progressText: '等待主控梳理计划', progressDetail: '已暂停或尚未开始', percent: null, tone: 'idle' };
    }
    case 'developing': {
      const active = wf?.activeStepTitle ? firstLine(wf.activeStepTitle) : '';
      if (attention?.kind === 'failure' || attention?.kind === 'approval') {
        return {
          ...base,
          progressText: attention.title,
          progressDetail: attention.detail,
          percent: total ? Math.round((done / total) * 100) : null,
          waiting: true,
          waitingLabel: attention.kind === 'approval' ? '待你审批' : '需要你处理',
          tone: attention.kind === 'approval' ? 'wait' : 'danger',
        };
      }
      return {
        ...base,
        progressText: total > 0 ? `已完成 ${done}/${total} 步` : '正在拆解计划…',
        progressDetail: running ? (active ? `正在执行：${truncate(active, 34)}` : '主控正在推进') : total > 0 ? '自动流程已暂停，可继续' : '等待主控开始',
        percent: total ? Math.round((done / total) * 100) : null,
        tone: running ? 'run' : 'idle',
      };
    }
    case 'verifying':
      return {
        ...base,
        progressText: total > 0 ? `已完成 ${done}/${total} 步` : '执行完成',
        progressDetail: running ? '验证者正在只读检查、运行测试…' : '验证暂停或等待继续',
        percent: total ? 100 : null,
        tone: running ? 'run' : 'idle',
      };
    case 'awaiting_acceptance':
      return {
        ...base,
        progressText: total > 0 ? `${total}/${total} 步完成 · 验证通过` : 'AI 已完成并自检通过',
        progressDetail: '请查看改动与验证结论后验收',
        percent: 100,
        waiting: true,
        waitingLabel: '待你验收',
        tone: 'wait',
      };
    case 'delivered':
      return { ...base, progressText: '已验收交付', progressDetail: '改动保留在任务工作区', percent: 100, tone: 'done' };
    default:
      return { ...base, progressText: '已取消', progressDetail: '历史记录仍可查看', percent: null, tone: 'idle' };
  }
}

function taskPhase(t: Session): TaskPhase {
  return t.task?.phase ?? 'clarifying';
}

export function BoardPage() {
  const [tasks, setTasks] = useState<Session[]>([]);
  const [boards, setBoards] = useState<Board[]>([]);
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [agents, setAgents] = useState<Agent[]>([]);
  const [inbox, setInbox] = useState<InboxView | null>(null);
  const [boardId, setBoardId] = useState<string>('');
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [managerOpen, setManagerOpen] = useState(false);
  const [showCancelled, setShowCancelled] = useState(false);

  const load = useCallback(async (silent = false) => {
    try {
      if (!silent) setLoading(true);
      const [t, b, w, a, i] = await Promise.all([
        api.listTasks(),
        api.listBoards(),
        api.getWorkspaces(),
        api.listAgents(),
        api.getInbox().catch(() => null),
      ]);
      setTasks(t.tasks);
      setBoards(b.boards);
      setWorkspaces(w.workspaces);
      setAgents(a.agents);
      setInbox(i);
      setError(null);
      setBoardId((prev) => {
        if (prev && b.boards.some((x) => x.id === prev)) return prev;
        return b.boards.find((x) => x.isDefault)?.id ?? b.boards[0]?.id ?? '';
      });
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

  const refresh = async () => {
    setRefreshing(true);
    await load(true);
    setRefreshing(false);
  };

  const currentBoard = useMemo(() => boards.find((b) => b.id === boardId) ?? null, [boards, boardId]);
  const boardTasks = useMemo(() => {
    const list = boardId ? tasks.filter((t) => t.boardId === boardId) : tasks;
    return [...list].sort((a, b) => b.updatedAt - a.updatedAt);
  }, [tasks, boardId]);

  const grouped = useMemo(() => {
    const map = new Map<TaskPhase, Session[]>();
    for (const p of OVERVIEW_PHASES) map.set(p, []);
    const cancelled: Session[] = [];
    for (const t of boardTasks) {
      const p = taskPhase(t);
      if (p === 'cancelled') cancelled.push(t);
      else (map.get(p) ?? map.get('clarifying'))!.push(t);
    }
    return { map, cancelled };
  }, [boardTasks]);

  const inboxTotal = inbox?.total ?? 0;
  const myTasks = useMemo(() => new Set(boardTasks.map((t) => t.id)), [boardTasks]);
  const boardInboxCount = inbox
    ? inbox.groups.reduce((n, g) => n + g.items.filter((it) => myTasks.has(it.taskId)).length, 0)
    : 0;

  const handleCreated = (task: Session) => {
    // 新建后直接进入任务主页完成需求澄清与启动，不在看板里做任何看板配置。
    navigate(`/tasks/${encodeURIComponent(task.id)}`);
  };

  return (
    <div className="ov-page">
      <header className="ov-head">
        <div>
          <div className="ov-eyebrow">
            <SquareKanban size={13} /> 团队总览
          </div>
          <h1>看板</h1>
          <p>每个任务只回答三件事：现在到哪一步、进展如何、是否在等你。</p>
        </div>
        <div className="ov-head-actions">
          {boards.length > 1 && (
            <label className="ov-board-select">
              <span className="sr-only">选择看板</span>
              <select value={boardId} onChange={(e) => setBoardId(e.target.value)} aria-label="选择看板">
                {boards.map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.name}
                  </option>
                ))}
              </select>
            </label>
          )}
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
          <Button variant="secondary" size="sm" icon={<SlidersHorizontal size={13} />} onClick={() => setManagerOpen(true)}>
            看板设置
          </Button>
          <Button variant="primary" size="sm" icon={<Plus size={14} />} onClick={() => setCreateOpen(true)} disabled={boards.length === 0}>
            新建任务
          </Button>
        </div>
      </header>

      {currentBoard && (
        <div className="ov-board-bar">
          <span className="ov-board-name">
            <Sparkles size={13} /> {currentBoard.name}
          </span>
          <span className="ov-board-desc">{currentBoard.description || '默认开发流程'}</span>
          <span className="ov-board-meta">{boardTasks.length} 个任务</span>
          {currentBoard.planApproval !== 'auto' && (
            <span className="ov-board-tag">
              <Check size={11} /> 计划需你确认
            </span>
          )}
          {boardInboxCount > 0 && (
            <span className="ov-board-tag is-wait">本看板 {boardInboxCount} 件待办</span>
          )}
        </div>
      )}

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
            {OVERVIEW_PHASES.map((phase) => {
              const list = grouped.map.get(phase) ?? [];
              return (
                <section key={phase} className={cx('ov-col', `is-${phase}`)} aria-label={TASK_PHASE_LABELS[phase]}>
                  <header className="ov-col-head">
                    <span className="ov-col-dot" style={{ background: PHASE_DOT[phase] }} />
                    <h2>{TASK_PHASE_LABELS[phase]}</h2>
                    <span className="ov-col-count">{list.length}</span>
                  </header>
                  <p className="ov-col-hint">{PHASE_HINT[phase]}</p>
                  <div className="ov-col-body" role="list">
                    {list.map((t) => {
                      const phaseOfTask = taskPhase(t);
                      const sig = signalOf(t, phaseOfTask);
                      const active = sig.tone === 'run';
                      return (
                        <button
                          key={t.id}
                          type="button"
                          role="listitem"
                          className={cx('ov-card', `is-${sig.tone}`, sig.waiting && 'is-waiting')}
                          onClick={() => navigate(`/tasks/${encodeURIComponent(t.id)}`)}
                        >
                          <div className="ov-card-title">{t.title || '未命名任务'}</div>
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
                              {sig.percent !== null && <span className="ov-card-percent">{sig.percent}%</span>}
                            </div>
                            {sig.percent !== null && (
                              <div className="ov-card-track">
                                <div className="ov-card-fill" style={{ width: `${sig.percent}%` }} />
                              </div>
                            )}
                            {sig.progressDetail && <div className="ov-card-detail">{sig.progressDetail}</div>}
                          </div>
                          <div className="ov-card-foot">
                            <span>{t.agentName || '主控'}</span>
                            <span>{relativeTime(t.updatedAt)}</span>
                          </div>
                        </button>
                      );
                    })}
                    {list.length === 0 && <div className="ov-col-empty">暂无</div>}
                  </div>
                </section>
              );
            })}
          </div>

          {grouped.cancelled.length > 0 && (
            <div className="ov-cancelled">
              <button type="button" className="ov-cancelled-toggle" onClick={() => setShowCancelled((v) => !v)} aria-expanded={showCancelled}>
                <span className="ov-col-dot" style={{ background: PHASE_DOT.cancelled }} />
                已取消 <span className="ov-col-count">{grouped.cancelled.length}</span>
                <span className="ov-cancelled-hint">{showCancelled ? '收起' : '展开查看'}</span>
              </button>
              {showCancelled && (
                <div className="ov-cancelled-list">
                  {grouped.cancelled.map((t) => (
                    <button
                      key={t.id}
                      type="button"
                      className="ov-card is-idle is-cancelled"
                      onClick={() => navigate(`/tasks/${encodeURIComponent(t.id)}`)}
                    >
                      <div className="ov-card-title">{t.title || '未命名任务'}</div>
                      <div className="ov-card-foot">
                        <span>{t.agentName || '主控'}</span>
                        <span>{relativeTime(t.updatedAt)}</span>
                      </div>
                    </button>
                  ))}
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
              <p>点「新建任务」，用一句话说清要做什么。聊清需求后主控会先给计划，确认后才开始写代码。</p>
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
        agents={agents}
        boards={boards}
        initialBoardId={currentBoard?.id ?? null}
        onClose={() => setCreateOpen(false)}
        onCreated={handleCreated}
        onGoAgents={() => navigate('/agents')}
      />

      <BoardManagerDrawer
        open={managerOpen}
        onClose={() => setManagerOpen(false)}
        agents={agents}
        initialBoardId={currentBoard?.id ?? null}
        onBoardsChanged={(next, meta) => {
          setBoards(next);
          if (meta?.createdId) setBoardId(meta.createdId);
        }}
      />
    </div>
  );
}
