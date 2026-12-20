import {
  Fragment,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type DragEvent,
} from 'react';
import {
  GitBranch,
  Layers,
  Loader2,
  Plus,
  RefreshCw,
  SlidersHorizontal,
  SquareKanban,
  Star,
  Workflow as WorkflowIcon,
} from 'lucide-react';
import { api, errMsg } from '../api';
import {
  TASK_COLUMNS,
  type Agent,
  type Board,
  type StageKind,
  type Session,
  type TaskStatus,
  type Workspace,
} from '../types';
import { AgentTile } from '../components/AgentTile';
import { CreateTaskModal } from '../components/tasks/CreateTaskModal';
import { TaskDrawer } from '../components/tasks/TaskDrawer';
import { BoardManagerDrawer } from '../components/workflow/BoardManagerDrawer';
import { STAGE_KIND_MAP, describeWorkflow, isTerminalKind, stageMetaFor } from '../components/workflow/flowMeta';
import { useToast } from '../components/ToastProvider';
import { Button, EmptyState, ErrorBanner, Spinner } from '../components/ui';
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

interface BoardColumn {
  id: TaskStatus;
  name: string;
  color: string;
  hint: string;
  kind?: StageKind;
  autoAdvance?: boolean;
  orphan?: boolean;
}

const POLL_INTERVAL = 4000;
/** 未绑定看板（未归属任何看板 / 所属看板已删除）的虚拟 tab id */
const UNASSIGNED = '__unassigned__';
const STORAGE_KEY = 'starup.boardId';

function readStoredBoardId(): string | null {
  try {
    return window.localStorage.getItem(STORAGE_KEY);
  } catch {
    return null;
  }
}

function taskStatusOf(t: Session): TaskStatus {
  return t.task?.status ?? 'discussion';
}

function taskOrder(t: Session): number {
  return t.task?.order ?? 0;
}

function sortTasks(list: Session[]): Session[] {
  return [...list].sort((a, b) => taskOrder(a) - taskOrder(b) || a.createdAt - b.createdAt);
}

function legacyColumns(): BoardColumn[] {
  return TASK_COLUMNS.map((c) => ({ id: c.key, name: c.label, color: c.color, hint: c.hint }));
}

export function BoardPage() {
  const toast = useToast();
  const providers = useProviders();

  const [tasks, setTasks] = useState<Session[]>([]);
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [agents, setAgents] = useState<Agent[]>([]);
  const [agentsLoading, setAgentsLoading] = useState(true);
  const [loading, setLoading] = useState(true);
  const [syncing, setSyncing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [boards, setBoards] = useState<Board[]>([]);
  const [boardsLoading, setBoardsLoading] = useState(true);
  const [boardsError, setBoardsError] = useState<string | null>(null);
  const [currentBoardId, setCurrentBoardId] = useState<string>(() => readStoredBoardId() ?? '');

  const [createOpen, setCreateOpen] = useState(false);
  const [managerOpen, setManagerOpen] = useState(false);
  const [managerBoardId, setManagerBoardId] = useState<string | null>(null);
  const [drawerTaskId, setDrawerTaskId] = useState<string | null>(null);

  const [dragging, setDragging] = useState<DraggingState | null>(null);
  const [dropTarget, setDropTarget] = useState<DropTarget | null>(null);

  const draggingRef = useRef<DraggingState | null>(null);
  const droppingRef = useRef(false);
  const mutatingRef = useRef(0);
  const pendingRefreshRef = useRef(false);
  const dragEndedAtRef = useRef(0);
  const colRefs = useRef<Map<string, HTMLDivElement>>(new Map());

  const tasksRef = useRef(tasks);
  tasksRef.current = tasks;
  const boardsRef = useRef(boards);
  boardsRef.current = boards;

  // ------------------------------------------------------------------ 数据加载

  const applyBoards = useCallback((list: Board[], preferredId?: string): void => {
    setBoards(list);
    setBoardsError(null);
    setCurrentBoardId((prev) => {
      if (preferredId && list.some((b) => b.id === preferredId)) return preferredId;
      if (prev && prev !== UNASSIGNED && list.some((b) => b.id === prev)) return prev;
      if (prev === UNASSIGNED && list.length > 0) {
        const hasUnassigned = tasksRef.current.some((t) => !t.boardId || !list.some((b) => b.id === t.boardId));
        if (hasUnassigned) return UNASSIGNED;
      }
      if (list.length === 0) return UNASSIGNED;
      const stored = readStoredBoardId();
      if (stored && list.some((b) => b.id === stored)) return stored;
      return list.find((b) => b.isDefault)?.id ?? list[0].id;
    });
  }, []);

  const refreshTasks = useCallback(
    async (silent = false): Promise<void> => {
      if (draggingRef.current || droppingRef.current || mutatingRef.current > 0) {
        pendingRefreshRef.current = true;
        return;
      }
      if (!silent) setSyncing(true);
      try {
        const res = await api.listTasks();
        if (draggingRef.current || droppingRef.current || mutatingRef.current > 0) {
          pendingRefreshRef.current = true;
          return;
        }
        setTasks(res.tasks);
        setLoading(false);
        setError(null);
      } catch (e) {
        if (!silent) {
          const msg = errMsg(e, '加载任务失败');
          setError(msg);
          toast.error(msg);
        }
      } finally {
        if (!silent) setSyncing(false);
      }
    },
    [toast],
  );

  const refreshBoards = useCallback(
    async (silent = false): Promise<void> => {
      try {
        const res = await api.listBoards();
        applyBoards(res.boards);
      } catch (e) {
        if (!silent) {
          const msg = errMsg(e, '加载看板列表失败');
          setBoardsError(msg);
          toast.error(msg);
        }
      } finally {
        setBoardsLoading(false);
      }
    },
    [applyBoards, toast],
  );

  const refreshMeta = useCallback(async (): Promise<void> => {
    const [wsRes, agRes] = await Promise.allSettled([api.getWorkspaces(), api.listAgents()]);
    if (wsRes.status === 'fulfilled') setWorkspaces(wsRes.value.workspaces);
    if (agRes.status === 'fulfilled') setAgents(agRes.value.agents);
    setAgentsLoading(false);
  }, []);

  const refreshAll = useCallback(async (): Promise<void> => {
    setSyncing(true);
    await Promise.all([refreshTasks(true), refreshBoards(true), refreshMeta()]);
    setSyncing(false);
  }, [refreshTasks, refreshBoards, refreshMeta]);

  useEffect(() => {
    void refreshTasks(false);
    void refreshBoards(false);
    void refreshMeta();
  }, [refreshTasks, refreshBoards, refreshMeta]);

  // 记住上次选择的看板
  useEffect(() => {
    if (!currentBoardId || currentBoardId === UNASSIGNED) return;
    try {
      window.localStorage.setItem(STORAGE_KEY, currentBoardId);
    } catch {
      // 忽略隐私模式等场景下的存储失败
    }
  }, [currentBoardId]);

  // 轮询：页面可见且没有拖拽/变更时静默刷新（每 4 次顺带刷新工作区/Agent 元数据）
  useEffect(() => {
    let tickCount = 0;
    const tick = () => {
      if (document.visibilityState !== 'visible') return;
      if (draggingRef.current || droppingRef.current || mutatingRef.current > 0) return;
      tickCount += 1;
      void refreshTasks(true);
      if (tickCount % 4 === 0) void refreshMeta();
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
  }, [refreshTasks, refreshMeta]);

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
  useInvalidate(['boards'], () => void refreshBoards(true), 300);
  useInvalidate(['workspaces', 'agents'], () => void refreshMeta(), 350);
  useInvalidate(['providers'], () => void providers.reload(), 300);

  // 任务抽屉 / 工作流面板内的看板管理改动后，同步刷新本页看板列表
  useEffect(() => {
    const handler = () => void refreshBoards(true);
    window.addEventListener('starup:boards-changed', handler);
    return () => window.removeEventListener('starup:boards-changed', handler);
  }, [refreshBoards]);

  // ------------------------------------------------------------------ 看板选择

  const currentBoard = useMemo(() => boards.find((b) => b.id === currentBoardId) ?? null, [boards, currentBoardId]);
  const fallbackMode = boards.length === 0 && !boardsLoading;
  const isUnassigned = currentBoardId === UNASSIGNED && !fallbackMode;

  const unassignedCount = useMemo(() => {
    if (boards.length === 0) return 0;
    const ids = new Set(boards.map((b) => b.id));
    return tasks.filter((t) => !t.boardId || !ids.has(t.boardId)).length;
  }, [tasks, boards]);

  // 「未绑定看板」清空后自动回到默认看板
  useEffect(() => {
    if (boardsLoading || loading) return;
    if (currentBoardId !== UNASSIGNED || boards.length === 0) return;
    if (unassignedCount > 0) return;
    const fallback = boards.find((b) => b.isDefault)?.id ?? boards[0].id;
    setCurrentBoardId(fallback);
  }, [boardsLoading, loading, currentBoardId, boards, unassignedCount]);

  const columns = useMemo<BoardColumn[]>(() => {
    if (isUnassigned || fallbackMode) return legacyColumns();
    if (currentBoard) {
      return currentBoard.stages.map((s) => ({
        id: s.id,
        name: s.name,
        color: s.color,
        hint: s.description || STAGE_KIND_MAP[s.kind]?.hint || '',
        kind: s.kind,
        autoAdvance: s.autoAdvance,
      }));
    }
    return legacyColumns();
  }, [currentBoard, isUnassigned, fallbackMode]);

  const visibleTasks = useMemo(() => {
    if (fallbackMode || !currentBoardId) return tasks;
    if (currentBoardId === UNASSIGNED) {
      const ids = new Set(boards.map((b) => b.id));
      return tasks.filter((t) => !t.boardId || !ids.has(t.boardId));
    }
    return tasks.filter((t) => t.boardId === currentBoardId);
  }, [tasks, boards, currentBoardId, fallbackMode]);

  // 列分组（含兜底：任务状态不在阶段列表中时追加「未定义」列，避免任务消失）
  const { cols, columnTasks } = useMemo(() => {
    const known = new Set(columns.map((c) => c.id));
    const extras: TaskStatus[] = [];
    for (const t of visibleTasks) {
      const st = taskStatusOf(t);
      if (!known.has(st) && !extras.includes(st)) extras.push(st);
    }
    const allCols: BoardColumn[] = extras.length
      ? [
          ...columns,
          ...extras.map((st) => ({
            id: st,
            name: `${stageMetaFor(null, st).label}（未定义）`,
            color: 'var(--text-3)',
            hint: '该状态不在当前看板的阶段列表中，请将其移动到合法阶段',
            orphan: true,
          })),
        ]
      : columns;
    const map = new Map<TaskStatus, Session[]>();
    for (const col of allCols) map.set(col.id, []);
    for (const t of visibleTasks) {
      const list = map.get(taskStatusOf(t));
      if (list) list.push(t);
    }
    for (const [k, list] of map) map.set(k, sortTasks(list));
    return { cols: allCols, columnTasks: map };
  }, [columns, visibleTasks]);

  const drawerTask = drawerTaskId ? tasks.find((t) => t.id === drawerTaskId) ?? null : null;

  // 抽屉里的任务被外部删除（轮询结果不再包含）时自动关闭
  useEffect(() => {
    if (drawerTaskId && !loading && !tasks.some((t) => t.id === drawerTaskId)) {
      setDrawerTaskId(null);
    }
  }, [drawerTaskId, tasks, loading]);

  // ------------------------------------------------------------------ 拖拽

  const clearDragState = () => {
    draggingRef.current = null;
    setDragging(null);
    setDropTarget(null);
  };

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
    const colEl = colRefs.current.get(status);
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
      return null;
    });
  };

  const moveTask = async (taskId: string, toStatus: TaskStatus, beforeId: string | null): Promise<void> => {
    const snapshot = tasksRef.current;
    const task = snapshot.find((t) => t.id === taskId);
    if (!task) return;
    const fromStatus = taskStatusOf(task);

    const targetCol = sortTasks(snapshot.filter((t) => taskStatusOf(t) === toStatus));
    const remaining = targetCol.filter((t) => t.id !== taskId);
    let insertIndex = remaining.length;
    if (beforeId) {
      const idx = remaining.findIndex((t) => t.id === beforeId);
      if (idx >= 0) insertIndex = idx;
    }
    // 同列且位置未变化：无需请求
    if (fromStatus === toStatus) {
      const oldIndex = targetCol.findIndex((t) => t.id === taskId);
      if (oldIndex === insertIndex) return;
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
        ? {
            ...t,
            task: {
              ...stageTemplate(toStatus),
              status: toStatus,
              order: newOrder,
              statusChangedAt: toStatus !== fromStatus ? Date.now() : t.task?.statusChangedAt ?? Date.now(),
            },
          }
        : t,
    );

    mutatingRef.current++;
    tasksRef.current = optimistic;
    setTasks(optimistic);
    try {
      const res = await api.updateTask(taskId, { status: toStatus, order: newOrder });
      const merged = tasksRef.current.map((t) =>
        t.id === taskId ? { ...res.task, task: res.task.task ?? t.task } : t,
      );
      tasksRef.current = merged;
      setTasks(merged);
      if (fromStatus !== toStatus) {
        // 状态变化后服务端会记录历史并发出失效事件，这里静默同步一次防止与并发操作冲突
        pendingRefreshRef.current = true;
      }
    } catch (e) {
      tasksRef.current = snapshot;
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

  // 从当前看板定义（或旧映射）推导目标阶段快照，供乐观更新使用
  function stageTemplate(status: TaskStatus): { name: string; color: string; kind: StageKind | 'custom' } {
    const board = boardsRef.current.find((b) => b.id === currentBoardId);
    const stage = board?.stages.find((s) => s.id === status);
    if (stage) return { name: stage.name, color: stage.color, kind: stage.kind };
    const meta = stageMetaFor(null, status);
    return { name: meta.label, color: meta.color, kind: meta.kind ?? 'custom' };
  }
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
      dragEndedAtRef.current = Date.now();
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

  // ------------------------------------------------------------------ 抽屉与新建

  const openDrawer = (task: Session) => {
    if (Date.now() - dragEndedAtRef.current < 150) return;
    setDrawerTaskId(task.id);
  };

  const closeDrawer = () => {
    setDrawerTaskId(null);
    dragEndedAtRef.current = Date.now();
    void refreshTasks(true);
    void refreshMeta();
  };

  const handleTaskUpdated = useCallback((updated: Session) => {
    setTasks((prev) => {
      const exists = prev.some((t) => t.id === updated.id);
      const next = exists
        ? prev.map((t) => (t.id === updated.id ? { ...updated, task: updated.task ?? t.task } : t))
        : [...prev, updated];
      tasksRef.current = next;
      return next;
    });
  }, []);

  const handleTaskDeleted = useCallback((id: string) => {
    setTasks((prev) => {
      const next = prev.filter((t) => t.id !== id);
      tasksRef.current = next;
      return next;
    });
    void refreshMeta();
  }, [refreshMeta]);

  const openCreate = () => {
    void refreshMeta();
    setCreateOpen(true);
  };

  const handleCreated = (task: Session) => {
    setTasks((prev) => {
      const next = [...prev.filter((t) => t.id !== task.id), task];
      tasksRef.current = next;
      return next;
    });
    setDrawerTaskId(task.id);
    void refreshTasks(true);
    void refreshMeta();
  };

  const selectBoard = (id: string) => {
    if (id === currentBoardId) return;
    setDropTarget(null);
    setCurrentBoardId(id);
  };

  const openManager = (boardId: string | null) => {
    setManagerBoardId(boardId);
    setManagerOpen(true);
  };

  const handleBoardsChanged = useCallback(
    (nextBoards: Board[], meta?: { createdId?: string }) => {
      applyBoards(nextBoards, meta?.createdId);
      void refreshTasks(true);
    },
    [applyBoards, refreshTasks],
  );

  // ------------------------------------------------------------------ 派生状态

  const canCreateTask = !boardsLoading && !loading && (currentBoardId !== UNASSIGNED || fallbackMode);
  const createDisabledReason = boardsLoading
    ? '正在加载看板…'
    : currentBoardId === UNASSIGNED
      ? '「未绑定看板」不可新建任务，请先切换到具体看板'
      : '正在加载任务…';
  const emptyBoard = !loading && visibleTasks.length === 0;

  return (
    <div className="page board-page">
      <header className="page-head">
        <div className="page-head-main">
          <div className="page-title-row">
            <span className="page-title-icon" aria-hidden="true">
              <SquareKanban size={18} />
            </span>
            <h1 className="page-title">看板</h1>
            {!loading && (
              <span className="count-chip">
                {visibleTasks.length} 个任务{cols.length > 0 ? ` · ${cols.length} 个阶段` : ''}
              </span>
            )}
            {syncing && <Spinner size={13} className="page-syncing" />}
          </div>
          <p className="page-desc">
            每个看板定义自己的阶段与负责 Agent · 拖拽卡片人工调整阶段与顺序 · 开启自动流转后由总控 Agent 驱动计划、执行、验收与测试
          </p>
        </div>
        <div className="page-head-actions">
          <Button
            variant="secondary"
            icon={<RefreshCw size={15} className={syncing ? 'spin' : undefined} />}
            onClick={() => void refreshAll()}
            disabled={syncing}
          >
            刷新
          </Button>
          <Button
            variant="primary"
            icon={<Plus size={15} />}
            onClick={openCreate}
            disabled={!canCreateTask}
            title={canCreateTask ? undefined : createDisabledReason}
          >
            新建任务
          </Button>
        </div>
      </header>

      {boardsError && boards.length === 0 && (
        <div className="board-error-bar">
          <ErrorBanner message={`看板列表加载失败：${boardsError}`} onRetry={() => void refreshBoards(false)} retryLabel="重试" />
        </div>
      )}

      <div className="board-bar">
        <div className="board-tabs" role="tablist" aria-label="选择看板">
          {boards.map((b) => {
            const active = !fallbackMode && currentBoardId === b.id;
            const count = tasks.filter((t) => t.boardId === b.id).length;
            return (
              <button
                key={b.id}
                type="button"
                role="tab"
                aria-selected={active}
                className={cx('board-tab', active && 'is-active')}
                style={{ '--tab-color': b.color } as CSSProperties}
                title={b.description ? `${b.name} — ${b.description}` : b.name}
                onClick={() => selectBoard(b.id)}
              >
                <span className="board-tab-icon" aria-hidden="true">
                  {b.icon || '🧭'}
                </span>
                <span className="board-tab-name">{b.name}</span>
                {b.isDefault && (
                  <Star size={11} className="board-tab-star" fill="currentColor" aria-label="默认看板" />
                )}
                <span className="board-tab-count">{count}</span>
              </button>
            );
          })}
          {unassignedCount > 0 && !fallbackMode && (
            <button
              type="button"
              role="tab"
              aria-selected={currentBoardId === UNASSIGNED}
              className={cx('board-tab', 'is-unassigned', currentBoardId === UNASSIGNED && 'is-active')}
              title="未绑定看板或所属看板已删除的任务"
              onClick={() => selectBoard(UNASSIGNED)}
            >
              <span className="board-tab-icon" aria-hidden="true">
                <Layers size={13} />
              </span>
              <span className="board-tab-name">未绑定看板</span>
              <span className="board-tab-count">{unassignedCount}</span>
            </button>
          )}
          {boardsLoading && boards.length === 0 && (
            <span className="board-tabs-loading" role="status">
              <Loader2 size={13} className="spin" aria-hidden="true" /> 加载看板…
            </span>
          )}
          {fallbackMode && (
            <span className="board-tabs-loading" title="尚未获取到看板定义，暂按内置阶段展示">
              {boardsError ? '内置阶段视图（看板列表加载失败）' : '内置阶段视图'}
            </span>
          )}
        </div>
        <Button
          size="sm"
          variant="secondary"
          icon={<SlidersHorizontal size={14} />}
          className="board-manage-btn"
          onClick={() => openManager(currentBoardId && currentBoardId !== UNASSIGNED ? currentBoardId : null)}
          title="新建 / 编辑 / 删除看板，配置阶段、人工确认门与参与的 Agent"
        >
          管理看板
        </Button>
      </div>

      {error && tasks.length === 0 ? (
        <div className="page-message">
          <ErrorBanner message={error} onRetry={() => void refreshAll()} retryLabel="重新加载" />
        </div>
      ) : loading && tasks.length === 0 ? (
        <div className="board-skeleton" aria-label="正在加载看板">
          {(cols.length > 0 ? cols : legacyColumns()).slice(0, 6).map((c) => (
            <div className="board-skeleton-col" key={c.id}>
              <div className="skeleton-line w-50" />
              <div className="skeleton-card" />
              <div className="skeleton-card" />
            </div>
          ))}
        </div>
      ) : (
        <>
          {emptyBoard && (
            <div className="board-empty-bar">
              <EmptyState
                compact
                icon={<SquareKanban size={18} />}
                title={
                  currentBoard
                    ? `「${currentBoard.name}」还没有任务`
                    : isUnassigned
                      ? '没有未绑定看板的任务'
                      : '看板还是空的'
                }
                description={
                  isUnassigned
                    ? '所有任务都已归属到具体看板。'
                    : '新建任务并选择归属看板：填写描述会在创建后立即发给 Agent；开启自动流转后，总控 Agent 会按阶段推进计划、执行与验收。'
                }
                action={
                  canCreateTask ? (
                    <Button variant="primary" icon={<Plus size={15} />} onClick={openCreate}>
                      新建任务
                    </Button>
                  ) : undefined
                }
              />
            </div>
          )}
          <div className={cx('board-scroll', emptyBoard && 'has-empty-bar')} aria-label="任务看板">
            {cols.map((col) => {
              const list = columnTasks.get(col.id) ?? [];
              const isOver = !!dragging && dropTarget?.status === col.id;
              const showTailIndicator = isOver && dropTarget?.beforeId === null && list.length > 0;
              const gate = !!col.kind && !isTerminalKind(col.kind) && col.autoAdvance === false;
              const autoStage = !!col.kind && col.autoAdvance === true;
              return (
                <section
                  key={col.id}
                  data-stage-id={col.id}
                  className={cx(
                    'board-col',
                    isOver && 'is-over',
                    dragging && 'is-dragging-active',
                    col.orphan && 'is-orphan',
                  )}
                  aria-label={`${col.name} 列，共 ${list.length} 个任务`}
                >
                  <header className="board-col-head" title={col.hint || col.name}>
                    <span className="board-col-dot" style={{ background: col.color }} aria-hidden="true" />
                    <h2 className="board-col-title">{col.name}</h2>
                    <span className="board-col-count">{list.length}</span>
                    {gate && (
                      <span
                        className="board-col-gate"
                        title="人工确认门：自动流转到达该阶段时会暂停，等待你在任务抽屉中点击继续"
                      >
                        确认门
                      </span>
                    )}
                    {autoStage && !gate && (
                      <span className="board-col-auto" title="自动阶段：流程会自动推进到此阶段">
                        自动
                      </span>
                    )}
                    <span className="board-col-hint">{col.hint}</span>
                  </header>
                  <div
                    ref={(el) => {
                      if (el) colRefs.current.set(col.id, el);
                      else colRefs.current.delete(col.id);
                    }}
                    className="board-col-body"
                    onDragOver={(e) => handleColDragOver(e, col.id)}
                    onDragEnter={(e) => {
                      e.preventDefault();
                    }}
                    onDragLeave={(e) => handleColDragLeave(e, col.id)}
                    onDrop={(e) => handleColDrop(e, col.id)}
                  >
                    {list.length === 0 && !isOver && <div className="board-col-placeholder">拖动任务到这里</div>}
                    {list.length === 0 && isOver && (
                      <div className="board-col-placeholder is-over">
                        <span className="drop-indicator is-inline" aria-hidden="true" />
                        释放以放入「{col.name}」
                      </div>
                    )}
                    {list.map((task) => {
                      const isDragged = dragging?.taskId === task.id;
                      const showIndicator = isOver && dropTarget?.beforeId === task.id && !isDragged;
                      return (
                        <Fragment key={task.id}>
                          {showIndicator && <span className="drop-indicator" aria-hidden="true" />}
                          <div className="board-card-slot">
                            <BoardCard
                              task={task}
                              isDragged={isDragged}
                              statusLabel={col.name}
                              onOpen={() => openDrawer(task)}
                              onDragStart={(e) => handleDragStart(e, task)}
                              onDragEnd={handleDragEnd}
                            />
                          </div>
                        </Fragment>
                      );
                    })}
                    {showTailIndicator && <span className="drop-indicator is-tail" aria-hidden="true" />}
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
        boards={boards}
        initialBoardId={currentBoardId && currentBoardId !== UNASSIGNED ? currentBoardId : null}
        lockBoard={!!currentBoard && !fallbackMode}
        onClose={() => setCreateOpen(false)}
        onCreated={handleCreated}
        onGoAgents={() => navigate('/agents')}
      />

      <BoardManagerDrawer
        open={managerOpen}
        onClose={() => {
          setManagerOpen(false);
          setManagerBoardId(null);
          void refreshBoards(true);
          void refreshTasks(true);
        }}
        agents={agents}
        initialBoardId={managerBoardId}
        onBoardsChanged={handleBoardsChanged}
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
            setDrawerTaskId(null);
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
  onOpen: () => void;
  onDragStart: (e: DragEvent<HTMLDivElement>) => void;
  onDragEnd: () => void;
}

function BoardCard({ task, isDragged, statusLabel, onOpen, onDragStart, onDragEnd }: BoardCardProps) {
  const desc = firstLine(task.description || '');
  const wt = task.worktree;
  const updated = task.task?.statusChangedAt || task.lastMessageAt || task.updatedAt;
  const removed = !!wt?.removedAt;
  const gitModeLabel = task.gitMode === 'worktree' ? (removed ? 'worktree 已清理' : '独立 worktree') : '直接模式';
  const flow = describeWorkflow(task);
  const terminal = isTerminalKind(task.task?.kind);
  const showFlow = flow.items.length > 0 || !!flow.progress;

  return (
    <div
      className={cx('board-card', isDragged && 'is-dragging', task.running && 'is-running')}
      data-task-card-id={task.id}
      draggable
      role="button"
      tabIndex={0}
      aria-label={`任务：${task.title}，阶段 ${statusLabel}${flow.label ? `，${flow.label}` : ''}`}
      title={`${task.title}\n点击打开任务抽屉 · 拖动可调整阶段与顺序`}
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
        <h3 className="board-card-title">{task.title || '未命名任务'}</h3>
      </div>
      {desc && <p className="board-card-desc">{truncate(desc, 120)}</p>}

      {showFlow && (
        <div className="board-card-flow" title={flow.title || flow.label}>
          {flow.items.map((item) => (
            <span key={item.key} className={cx('board-flow-chip', `tone-${item.tone}`)}>
              {item.tone === 'running' ? (
                <span className="pulse-dot" aria-hidden="true" />
              ) : (
                <WorkflowIcon size={11} aria-hidden="true" />
              )}
              {item.label}
            </span>
          ))}
          {flow.progress && (
            <span className="board-flow-progress" title={flow.progressTitle ?? undefined}>
              {flow.progress}
            </span>
          )}
        </div>
      )}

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
        <span
          className="board-meta-item board-meta-branch"
          title={`${gitModeLabel}${task.baseBranch && task.branch ? ` · ${task.baseBranch} ← ${task.branch}` : ''}`}
        >
          <GitBranch size={11} aria-hidden="true" />
          <span className="mono">{task.branch || gitModeLabel}</span>
        </span>
        <span className="board-card-foot-right">
          {task.autoFlow && !terminal && (
            <span className="board-meta-tag board-meta-auto" title="自动流转已开启：Agent 将按计划自动推进阶段">
              自动
            </span>
          )}
          {removed && (
            <span
              className="board-meta-tag"
              title={wt?.removedAt ? `清理于 ${new Date(wt.removedAt).toLocaleString()}` : 'worktree 已清理'}
            >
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
