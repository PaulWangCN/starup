import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent } from 'react';
import { GitBranch, Plus, RefreshCw, SquareKanban } from 'lucide-react';
import { api, errMsg } from '../api';
import { TASK_COLUMNS, type Agent, type Session, type TaskStatus, type Workspace } from '../types';
import { AgentTile } from '../components/AgentTile';
import { CreateTaskModal } from '../components/tasks/CreateTaskModal';
import { TaskDrawer } from '../components/tasks/TaskDrawer';
import { useToast } from '../components/ToastProvider';
import { Button, EmptyState, ErrorBanner, IconButton, Spinner } from '../components/ui';
import { useProviders } from '../hooks/useProviders';
import { useInvalidate } from '../lib/events';
import { cx } from '../lib/cx';
import { firstLine, relativeTime, truncate } from '../lib/format';
import { navigate } from '../router';

interface DraggingState {
  taskId: string;
  fromStatus: TaskStatus;
}

interface DropTarget {
  status: TaskStatus;
  beforeId: string | null;
}

const POLL_INTERVAL = 4000;

function taskStatusOf(t: Session): TaskStatus {
  return t.task?.status ?? 'discussion';
}

function taskOrder(t: Session): number {
  return t.task?.order ?? 0;
}

function sortTasks(list: Session[]): Session[] {
  return [...list].sort((a, b) => taskOrder(a) - taskOrder(b) || a.createdAt - b.createdAt);
}

export function BoardPage() {
  const toast = useToast();
  const providers = useProviders();

  const [tasks, setTasks] = useState<Session[]>([]);
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [agents, setAgents] = useState<Agent[]>([]);
  const [agentsLoading, setAgentsLoading] = useState(true);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [syncing, setSyncing] = useState(false);

  const [createOpen, setCreateOpen] = useState(false);
  const [drawerTaskId, setDrawerTaskId] = useState<string | null>(null);

  const [dragging, setDragging] = useState<DraggingState | null>(null);
  const [dropTarget, setDropTarget] = useState<DropTarget | null>(null);

  const draggingRef = useRef<DraggingState | null>(null);
  const droppingRef = useRef(false);
  const mutatingRef = useRef(0);
  const pendingRefreshRef = useRef(false);
  const dragEndedAtRef = useRef(0);
  const colRefs = useRef<Partial<Record<TaskStatus, HTMLDivElement | null>>>({});

  const tasksRef = useRef(tasks);
  tasksRef.current = tasks;

  const refreshTasks = useCallback(async (silent = false): Promise<void> => {
    try {
      const res = await api.listTasks();
      if (draggingRef.current || droppingRef.current || mutatingRef.current > 0) {
        pendingRefreshRef.current = true;
        return;
      }
      setTasks(res.tasks);
      setError(null);
    } catch (e) {
      if (!silent) setError(errMsg(e, '加载任务失败'));
    } finally {
      if (!silent) setLoading(false);
    }
  }, []);

  const refreshMeta = useCallback(async (): Promise<void> => {
    const [wsRes, agRes] = await Promise.allSettled([api.getWorkspaces(), api.listAgents()]);
    if (wsRes.status === 'fulfilled') setWorkspaces(wsRes.value.workspaces);
    if (agRes.status === 'fulfilled') setAgents(agRes.value.agents);
    setAgentsLoading(false);
  }, []);

  const refreshAll = useCallback(async (): Promise<void> => {
    setSyncing(true);
    await Promise.all([refreshTasks(), refreshMeta()]);
    setSyncing(false);
  }, [refreshTasks, refreshMeta]);

  useEffect(() => {
    void refreshAll();
  }, [refreshAll]);

  // 轮询：页面可见且没有拖拽/变更时静默刷新
  useEffect(() => {
    const tick = () => {
      if (document.visibilityState !== 'visible') return;
      if (draggingRef.current || droppingRef.current || mutatingRef.current > 0) return;
      void refreshTasks(true);
    };
    const timer = window.setInterval(tick, POLL_INTERVAL);
    const onVisible = () => {
      if (document.visibilityState === 'visible') tick();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [refreshTasks]);

  useInvalidate(
    ['tasks', 'sessions'],
    () => {
      if (draggingRef.current || droppingRef.current) {
        pendingRefreshRef.current = true;
        return;
      }
      void refreshTasks(true);
    },
    300,
  );
  useInvalidate(['workspaces', 'agents'], () => void refreshMeta(), 350);
  useInvalidate(['providers'], () => void providers.reload(), 300);

  const columns = useMemo(() => {
    const map = new Map<TaskStatus, Session[]>();
    for (const col of TASK_COLUMNS) map.set(col.key, []);
    for (const t of tasks) {
      const st = taskStatusOf(t);
      const list = map.get(st);
      if (list) list.push(t);
    }
    for (const [k, list] of map) map.set(k, sortTasks(list));
    return map;
  }, [tasks]);

  const drawerTask = drawerTaskId ? tasks.find((t) => t.id === drawerTaskId) ?? null : null;

  // 抽屉里的任务被外部删除（轮询结果不再包含）时自动关闭
  useEffect(() => {
    if (drawerTaskId && !loading && !tasks.some((t) => t.id === drawerTaskId)) {
      setDrawerTaskId(null);
    }
  }, [drawerTaskId, tasks, loading]);

  const clearDragState = () => {
    draggingRef.current = null;
    setDragging(null);
    setDropTarget(null);
  };

  // ---------------- 拖拽 ----------------
  const handleDragStart = (e: DragEvent<HTMLDivElement>, task: Session) => {
    if (mutatingRef.current > 0) {
      e.preventDefault();
      return;
    }
    const st = taskStatusOf(task);
    try {
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', task.id);
    } catch {
      // 某些环境不允许写 dataTransfer，忽略
    }
    const d = { taskId: task.id, fromStatus: st };
    draggingRef.current = d;
    setDragging(d);
    setDropTarget(null);
  };

  const computeDropBefore = (status: TaskStatus, clientY: number): string | null => {
    const colEl = colRefs.current[status];
    if (!colEl) return null;
    const cards = Array.from(colEl.querySelectorAll<HTMLElement>('[data-task-card-id]')).filter(
      (el) => el.dataset.taskCardId !== draggingRef.current?.taskId,
    );
    for (const el of cards) {
      const rect = el.getBoundingClientRect();
      if (clientY < rect.top + rect.height / 2) {
        return el.dataset.taskCardId ?? null;
      }
    }
    return null;
  };

  const handleColDragOver = (e: DragEvent<HTMLDivElement>, status: TaskStatus) => {
    if (!draggingRef.current) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    const beforeId = computeDropBefore(status, e.clientY);
    setDropTarget((prev) => {
      if (prev && prev.status === status && prev.beforeId === beforeId) return prev;
      return { status, beforeId };
    });
  };

  const handleColDragLeave = (e: DragEvent<HTMLDivElement>, status: TaskStatus) => {
    const related = e.relatedTarget as Node | null;
    if (related && e.currentTarget.contains(related)) return;
    setDropTarget((prev) => {
      if (!prev || prev.status !== status) return prev;
      // 拖到另一列时会立刻收到新的 dragover，所以这里清空即可
      return null;
    });
  };

  const moveTask = async (taskId: string, toStatus: TaskStatus, beforeId: string | null) => {
    const snapshot = tasksRef.current;
    const task = snapshot.find((t) => t.id === taskId);
    if (!task) return;
    const fromStatus = taskStatusOf(task);
    if (fromStatus === toStatus && beforeId === taskId) return;

    const currentCol = sortTasks(snapshot.filter((t) => taskStatusOf(t) === toStatus));
    const remaining = currentCol.filter((t) => t.id !== taskId);
    let insertIndex = remaining.length;
    if (beforeId) {
      const idx = remaining.findIndex((t) => t.id === beforeId);
      if (idx >= 0) insertIndex = idx;
    }
    // 同列且位置未变化：无需请求
    if (fromStatus === toStatus) {
      const oldIndex = currentCol.findIndex((t) => t.id === taskId);
      const isNoop = oldIndex === insertIndex;
      if (isNoop) return;
    }

    const prev = insertIndex > 0 ? remaining[insertIndex - 1] : null;
    const next = insertIndex < remaining.length ? remaining[insertIndex] : null;
    let newOrder: number;
    if (prev && next) newOrder = (taskOrder(prev) + taskOrder(next)) / 2;
    else if (prev) newOrder = taskOrder(prev) + 1;
    else if (next) newOrder = taskOrder(next) - 1;
    else newOrder = Date.now();

    const optimistic = snapshot.map((t) =>
      t.id === taskId
        ? { ...t, task: { status: toStatus, order: newOrder, statusChangedAt: toStatus !== fromStatus ? Date.now() : t.task?.statusChangedAt ?? Date.now() } }
        : t,
    );

    mutatingRef.current++;
    setTasks(optimistic);
    try {
      const res = await api.updateTask(taskId, { status: toStatus, order: newOrder });
      setTasks((cur) => cur.map((t) => (t.id === taskId ? res.task : t)));
      if (fromStatus !== toStatus) {
        // 状态变化后服务端会记录历史并发出失效事件，这里静默同步一次防止与并发操作冲突
        void refreshTasks(true);
      }
    } catch (e) {
      setTasks(snapshot);
      toast.error(errMsg(e, '移动任务失败，已恢复原位置'));
    } finally {
      mutatingRef.current = Math.max(0, mutatingRef.current - 1);
      if (pendingRefreshRef.current && mutatingRef.current === 0 && !draggingRef.current) {
        pendingRefreshRef.current = false;
        void refreshTasks(true);
      }
    }
  };

  const handleColDrop = (e: DragEvent<HTMLDivElement>, status: TaskStatus) => {
    e.preventDefault();
    const d = draggingRef.current;
    if (!d) {
      clearDragState();
      return;
    }
    const beforeId = computeDropBefore(status, e.clientY);
    dragEndedAtRef.current = Date.now();
    droppingRef.current = true;
    clearDragState();
    void moveTask(d.taskId, status, beforeId).finally(() => {
      droppingRef.current = false;
      if (pendingRefreshRef.current && mutatingRef.current === 0) {
        pendingRefreshRef.current = false;
        void refreshTasks(true);
      }
    });
  };

  const handleDragEnd = () => {
    dragEndedAtRef.current = Date.now();
    clearDragState();
    if (pendingRefreshRef.current && mutatingRef.current === 0) {
      pendingRefreshRef.current = false;
      void refreshTasks(true);
    }
  };

  // ---------------- 抽屉与新建 ----------------
  const openDrawer = (task: Session) => {
    if (Date.now() - dragEndedAtRef.current < 150) return;
    setDrawerTaskId(task.id);
  };

  const closeDrawer = () => {
    setDrawerTaskId(null);
    void refreshTasks(true);
  };

  const handleTaskUpdated = useCallback((updated: Session) => {
    setTasks((prev) => prev.map((t) => (t.id === updated.id ? { ...updated, task: updated.task ?? t.task } : t)));
  }, []);

  const handleTaskDeleted = useCallback((id: string) => {
    setTasks((prev) => prev.filter((t) => t.id !== id));
  }, []);

  const openCreate = () => {
    void refreshMeta();
    setCreateOpen(true);
  };

  const handleCreated = (task: Session) => {
    setTasks((prev) => [...prev.filter((t) => t.id !== task.id), task]);
    setDrawerTaskId(task.id);
    void refreshTasks(true);
  };

  const empty = !loading && !error && tasks.length === 0;

  return (
    <div className="page board-page">
      <header className="page-head">
        <div className="page-head-main">
          <div className="page-title-row">
            <span className="page-title-icon" aria-hidden="true">
              <SquareKanban size={18} />
            </span>
            <h1 className="page-title">看板</h1>
            {!loading && <span className="count-chip">{tasks.length} 个任务</span>}
            {syncing && <Spinner size={13} className="page-syncing" />}
          </div>
          <p className="page-desc">任务即工作区中的会话 · 状态为人工标签 · 消息驱动执行 · 拖动卡片调整状态与顺序</p>
        </div>
        <div className="page-head-actions">
          <IconButton
            label="刷新看板"
            variant="secondary"
            onClick={() => void refreshAll()}
            disabled={syncing}
          >
            <RefreshCw size={15} className={syncing ? 'spin' : undefined} />
          </IconButton>
          <Button variant="primary" icon={<Plus size={15} />} onClick={openCreate}>
            新建任务
          </Button>
        </div>
      </header>

      {error && tasks.length === 0 ? (
        <div className="page-message">
          <ErrorBanner message={error} onRetry={() => void refreshAll()} retryLabel="重新加载" />
        </div>
      ) : loading && tasks.length === 0 ? (
        <div className="board-skeleton" aria-label="正在加载看板">
          {TASK_COLUMNS.map((c) => (
            <div className="board-skeleton-col" key={c.key}>
              <div className="skeleton-line w-50" />
              <div className="skeleton-card" />
              <div className="skeleton-card" />
            </div>
          ))}
        </div>
      ) : (
        <>
          {empty && (
            <div className="board-empty-bar">
              <EmptyState
                compact
                icon={<SquareKanban size={18} />}
                title="看板还是空的"
                description="新建一个任务：填写描述会在创建后立即发给 Agent 并开始执行；描述留空则先创建空会话，稍后可在抽屉里对话。"
                action={
                  <Button variant="primary" icon={<Plus size={15} />} onClick={openCreate}>
                    新建任务
                  </Button>
                }
              />
            </div>
          )}
          <div className={cx('board-scroll', empty && 'has-empty-bar')} aria-label="任务看板">
            {TASK_COLUMNS.map((col) => {
              const list = columns.get(col.key) ?? [];
              const isOver = !!dragging && dropTarget?.status === col.key;
              const showTailIndicator = isOver && dropTarget?.beforeId === null;
              return (
                <section
                  key={col.key}
                  className={cx('board-col', isOver && 'is-over', dragging && 'is-dragging-active')}
                  aria-label={`${col.label} 列，共 ${list.length} 个任务`}
                >
                  <header className="board-col-head" title={col.hint}>
                    <span className="board-col-dot" style={{ background: col.color }} aria-hidden="true" />
                    <h2 className="board-col-title">{col.label}</h2>
                    <span className="board-col-count">{list.length}</span>
                    <span className="board-col-hint">{col.hint}</span>
                  </header>
                  <div
                    ref={(el) => {
                      colRefs.current[col.key] = el;
                    }}
                    className="board-col-body"
                    onDragOver={(e) => handleColDragOver(e, col.key)}
                    onDragEnter={(e) => {
                      e.preventDefault();
                    }}
                    onDragLeave={(e) => handleColDragLeave(e, col.key)}
                    onDrop={(e) => handleColDrop(e, col.key)}
                  >
                    {list.length === 0 && !isOver && (
                      <div className="board-col-placeholder">拖动任务到这里</div>
                    )}
                    {list.length === 0 && isOver && (
                      <div className="board-col-placeholder is-over">
                        <span className="drop-indicator is-inline" aria-hidden="true" />
                        释放以放入「{col.label}」
                      </div>
                    )}
                    {list.map((task) => {
                      const isDragged = dragging?.taskId === task.id;
                      const showIndicator = isOver && dropTarget?.beforeId === task.id && !isDragged;
                      return (
                        <div key={task.id} className="board-card-slot">
                          {showIndicator && <span className="drop-indicator" aria-hidden="true" />}
                          <BoardCard
                            task={task}
                            isDragged={isDragged}
                            onOpen={() => openDrawer(task)}
                            onDragStart={(e) => handleDragStart(e, task)}
                            onDragEnd={handleDragEnd}
                            statusLabel={col.label}
                            statusColor={col.color}
                          />
                        </div>
                      );
                    })}
                    {showTailIndicator && list.length > 0 && <span className="drop-indicator is-tail" aria-hidden="true" />}
                  </div>
                </section>
              );
            })}
          </div>
        </>
      )}

      <CreateTaskModal
        open={createOpen}
        workspaces={workspaces}
        agents={agents}
        agentsLoading={agentsLoading}
        onClose={() => setCreateOpen(false)}
        onCreated={handleCreated}
        onGoAgents={() => navigate('/agents')}
      />

      {drawerTask && (
        <TaskDrawer
          key={drawerTask.id}
          task={drawerTask}
          providers={providers.data}
          onClose={closeDrawer}
          onTaskUpdated={handleTaskUpdated}
          onDeleted={handleTaskDeleted}
          onOpenInChat={(id) => {
            closeDrawer();
            navigate(`/chat/${encodeURIComponent(id)}`);
          }}
        />
      )}
    </div>
  );
}

interface BoardCardProps {
  task: Session;
  isDragged: boolean;
  statusLabel: string;
  statusColor: string;
  onOpen: () => void;
  onDragStart: (e: DragEvent<HTMLDivElement>) => void;
  onDragEnd: () => void;
}

function BoardCard({
  task,
  isDragged,
  statusLabel,
  statusColor,
  onOpen,
  onDragStart,
  onDragEnd,
}: BoardCardProps) {
  const desc = firstLine(task.description || '');
  const wt = task.worktree;
  const updated = task.task?.statusChangedAt || task.lastMessageAt || task.updatedAt;
  const removed = !!wt?.removedAt;
  const gitModeLabel = task.gitMode === 'worktree' ? (removed ? 'worktree 已清理' : '独立 worktree') : '直接模式';

  return (
    <div
      className={cx('board-card', isDragged && 'is-dragging', task.running && 'is-running')}
      data-task-card-id={task.id}
      draggable
      role="button"
      tabIndex={0}
      aria-label={`任务：${task.title}，状态 ${statusLabel}`}
      title={`${task.title}\n点击打开任务抽屉 · 拖动可调整状态与顺序`}
      onDragStart={onDragStart}
      onDragEnd={onDragEnd}
      onClick={onOpen}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onOpen();
        }
      }}
    >
      <div className="board-card-top">
        <span className="board-card-status-dot" style={{ background: statusColor }} aria-hidden="true" />
        <h3 className="board-card-title">{task.title || '未命名任务'}</h3>
      </div>
      {desc && <p className="board-card-desc">{truncate(desc, 120)}</p>}

      <div className="board-card-meta">
        <span className="board-meta-item board-meta-agent" title={`Agent：${task.agentName}`}>
          <AgentTile icon={task.agentIcon} color={task.agentColor} size="xs" />
          <span className="board-meta-agent-name">{task.agentName || 'Agent'}</span>
        </span>
        <span className="board-meta-item board-meta-ws" title={`工作区：${task.workspacePath}`}>
          {task.workspaceName || '工作区'}
        </span>
      </div>

      <div className="board-card-foot">
        <span className="board-meta-item board-meta-branch" title={`${gitModeLabel}${task.baseBranch && task.branch ? ` · ${task.baseBranch} ← ${task.branch}` : ''}`}>
          <GitBranch size={11} aria-hidden="true" />
          <span className="mono">{task.branch || gitModeLabel}</span>
        </span>
        <span className="board-card-foot-right">
          {removed && (
            <span className="board-meta-tag" title={wt?.removedAt ? `清理于 ${new Date(wt.removedAt).toLocaleString()}` : 'worktree 已清理'}>
              wt 已清理
            </span>
          )}
          {task.running ? (
            <span className="board-running">
              <span className="pulse-dot" aria-hidden="true" /> 执行中
            </span>
          ) : (
            <span className="board-time" title={new Date(updated).toLocaleString()}>
              {relativeTime(updated)}
            </span>
          )}
        </span>
      </div>
    </div>
  );
}
