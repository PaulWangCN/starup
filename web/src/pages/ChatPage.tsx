import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import '../styles/chat.css';
import {
  AlertCircle,
  Archive,
  ArchiveRestore,
  ChevronRight,
  FolderOpen,
  FolderPlus,
  MessageSquare,
  MoreHorizontal,
  Pencil,
  Plus,
  Search,
  ShieldCheck,
  Sparkles,
  SquareKanban,
  SquarePen,
  Trash2,
  Rocket,
  X,
} from 'lucide-react';
import { api, errMsg } from '../api';
import { TASK_STATUS_MAP, type Agent, type Session, type Workspace } from '../types';
import { ChatPanel } from '../components/chat/ChatPanel';
import { CreateSessionModal } from '../components/chat/CreateSessionModal';
import { WorkspaceModal } from '../components/workspaces/WorkspaceModal';
import { WorkspacePreflightModal, type PreflightTarget } from '../components/workspaces/WorkspacePreflightModal';
import { useToast } from '../components/ToastProvider';
import { Button, ConfirmDialog, ErrorBanner, IconButton, Input, Menu, Modal, Spinner } from '../components/ui';
import { useProviders } from '../hooks/useProviders';
import { useInvalidate } from '../lib/events';
import { cx } from '../lib/cx';
import { relativeTime } from '../lib/format';
import { DESKTOP_NEW_CHAT_EVENT, consumePendingNewChat, isDesktop } from '../lib/desktop';
import { isAssistantAgent } from '../lib/sessionDefaults';
import { navigate } from '../router';

interface SessionGroup {
  workspaceId: string;
  name: string;
  path: string;
  color: string | null;
  isDefault: boolean;
  canWorktree: boolean;
  sessions: Session[];
}

export function ChatPage({ sessionId }: { sessionId: string | null }) {
  const toast = useToast();
  const providers = useProviders();
  const desktop = isDesktop();

  const [sessions, setSessions] = useState<Session[]>([]);
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [agents, setAgents] = useState<Agent[]>([]);
  const [agentsLoading, setAgentsLoading] = useState(true);
  const [listLoading, setListLoading] = useState(true);
  const [listError, setListError] = useState<string | null>(null);

  const [search, setSearch] = useState('');
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const searchRef = useRef<HTMLInputElement | null>(null);

  const [createOpen, setCreateOpen] = useState(false);
  const [wsOpen, setWsOpen] = useState(false);
  const [renameTarget, setRenameTarget] = useState<Session | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const [renameError, setRenameError] = useState<string | null>(null);
  const [renaming, setRenaming] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<Session | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [showArchived, setShowArchived] = useState(false);
  const [quickCreatingWs, setQuickCreatingWs] = useState<string | null>(null);

  // 工作区操作：重命名 / 归档全部会话 / 删除工作区（默认工作区不可删除）
  const [wsRenameTarget, setWsRenameTarget] = useState<Workspace | null>(null);
  const [wsRenameValue, setWsRenameValue] = useState('');
  const [wsRenameError, setWsRenameError] = useState<string | null>(null);
  const [wsRenaming, setWsRenaming] = useState(false);
  const [wsArchiveTarget, setWsArchiveTarget] = useState<SessionGroup | null>(null);
  const [wsArchiving, setWsArchiving] = useState(false);
  const [wsArchiveError, setWsArchiveError] = useState<string | null>(null);
  const [wsDeleteTarget, setWsDeleteTarget] = useState<Workspace | null>(null);
  const [wsDeleting, setWsDeleting] = useState(false);
  const [preflightTarget, setPreflightTarget] = useState<PreflightTarget | null>(null);
  const [wsDeleteError, setWsDeleteError] = useState<string | null>(null);

  const [current, setCurrent] = useState<Session | null>(null);
  const [promoting, setPromoting] = useState(false);
  const listReqRef = useRef(0);

  /** 需求聊清楚后，把当前对话升级为可跟踪的开发任务，并直接生成计划。 */
  const promoteToTask = async () => {
    if (!sessionId || promoting) return;
    setPromoting(true);
    try {
      const res = await api.startTaskFromChat(sessionId, { autoStart: true });
      toast.success('已转为开发任务，主控正在生成计划');
      void refreshSessions();
      navigate(`/tasks/${encodeURIComponent(res.task.id)}`);
    } catch (e) {
      toast.error(errMsg(e, '开始开发失败'));
    } finally {
      setPromoting(false);
    }
  };

  // 上下文面板：宽屏默认展开，窄屏默认收起；用户手动切换后记住偏好
  const [contextOpen, setContextOpen] = useState<boolean>(() => {
    try {
      const saved = localStorage.getItem('starup.contextOpen');
      if (saved === '0') return false;
      if (saved === '1') return true;
    } catch {
      // ignore
    }
    return typeof window !== 'undefined' && window.innerWidth >= 1280;
  });

  useEffect(() => {
    const onResize = () => {
      if (window.innerWidth < 1080) setContextOpen(false);
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  const toggleContext = () => {
    setContextOpen((prev) => {
      const next = !prev;
      try {
        localStorage.setItem('starup.contextOpen', next ? '1' : '0');
      } catch {
        // ignore
      }
      return next;
    });
  };

  const refreshSessions = useCallback(async () => {
    const reqId = ++listReqRef.current;
    try {
      // 一次取回含归档的全部会话（普通对话 + 看板任务），由前端区分「活跃 / 已归档」
      const [sessRes, wsRes] = await Promise.all([api.listSessions({ includeArchived: true }), api.getWorkspaces()]);
      if (reqId !== listReqRef.current) return;
      setSessions(sessRes.sessions);
      // 当前会话也跟随列表刷新（如对话首轮后自动生成的标题），避免头部标题停留在旧值
      setCurrent((prev) => {
        if (!prev) return prev;
        const fresh = sessRes.sessions.find((s) => s.id === prev.id);
        return fresh && fresh !== prev ? fresh : prev;
      });
      setWorkspaces(wsRes.workspaces);
      setListError(null);
    } catch (e) {
      if (reqId !== listReqRef.current) return;
      setListError(errMsg(e, '加载会话列表失败'));
    } finally {
      if (reqId === listReqRef.current) setListLoading(false);
    }
  }, []);

  const refreshAgents = useCallback(async () => {
    try {
      const res = await api.listAgents();
      setAgents(res.agents);
    } catch {
      // Agent 列表仅用于新建对话；失败时保持旧值，新建弹窗内有校验兜底
    } finally {
      setAgentsLoading(false);
    }
  }, []);

  useEffect(() => {
    void refreshSessions();
    void refreshAgents();
  }, [refreshSessions, refreshAgents]);

  useInvalidate(
    ['sessions', 'workspaces'],
    () => {
      void refreshSessions();
    },
    500,
  );
  useInvalidate(
    ['providers'],
    () => {
      void providers.reload();
    },
    300,
  );
  useInvalidate(['agents'], () => void refreshAgents(), 400);

  // 路由切换时同步当前会话（可能列表尚未刷新，先拉取会话详情兜底）
  useEffect(() => {
    setCurrent(null);
    if (!sessionId) return;
    let cancelled = false;
    const fromList = sessions.find((s) => s.id === sessionId);
    if (fromList) {
      setCurrent(fromList);
      return;
    }
    api
      .getSession(sessionId)
      .then((res) => {
        if (!cancelled) setCurrent(res.session);
      })
      .catch(() => {
        // 由 ChatPanel 的 messages 加载失败提示接管
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId]);

  const handleSessionUpdated = useCallback((s: Session) => {
    setCurrent(s);
    setSessions((prev) => {
      const exists = prev.some((x) => x.id === s.id);
      return exists ? prev.map((x) => (x.id === s.id ? s : x)) : [s, ...prev];
    });
  }, []);

  // 删除/重命名后侧栏排序以服务端为准：简单重新拉取
  const reloadSidebar = useCallback(() => {
    void refreshSessions();
  }, [refreshSessions]);

  const groups = useMemo<SessionGroup[]>(() => {
    const q = search.trim().toLowerCase();
    const activeSessions = sessions.filter((s) => s.archivedAt === null);
    const filtered = q ? activeSessions.filter((s) => s.title.toLowerCase().includes(q)) : activeSessions;
    const byWs = new Map<string, Session[]>();
    for (const s of filtered) {
      const list = byWs.get(s.workspaceId);
      if (list) list.push(s);
      else byWs.set(s.workspaceId, [s]);
    }
    const out: SessionGroup[] = [];
    const wsMap = new Map(workspaces.map((w) => [w.id, w]));
    for (const ws of workspaces) {
      const list = byWs.get(ws.id) ?? [];
      // 有搜索词时只保留命中的目录；无搜索时始终列出全部工作区目录（含空目录）
      if (q && list.length === 0) continue;
      // 按创建时间倒序：新创建的在前，回复/更新时间变化不会动态调整顺序
      list.sort((a, b) => b.createdAt - a.createdAt);
      out.push({
        workspaceId: ws.id,
        name: ws.name,
        path: ws.path,
        color: ws.color,
        isDefault: ws.isDefault,
        canWorktree: !!ws.git.canWorktree,
        sessions: list,
      });
      byWs.delete(ws.id);
    }
    for (const [wsId, list] of byWs) {
      // 按创建时间倒序：新创建的在前，回复/更新时间变化不会动态调整顺序
      list.sort((a, b) => b.createdAt - a.createdAt);
      const ws = wsMap.get(wsId);
      out.push({
        workspaceId: wsId,
        name: ws?.name ?? list[0]?.workspaceName ?? '未知工作区',
        path: ws?.path ?? list[0]?.workspacePath ?? '',
        color: ws?.color ?? null,
        isDefault: false,
        canWorktree: !!ws?.git.canWorktree,
        sessions: list,
      });
    }
    return out;
  }, [sessions, workspaces, search]);

  const archivedSessions = useMemo(() => {
    const q = search.trim().toLowerCase();
    return sessions
      .filter((s) => s.archivedAt !== null && (!q || s.title.toLowerCase().includes(q)))
      .sort((a, b) => (b.archivedAt ?? 0) - (a.archivedAt ?? 0));
  }, [sessions, search]);

  const toggleGroup = (id: string) => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const openCreate = useCallback(() => {
    void refreshAgents();
    setCreateOpen(true);
  }, [refreshAgents]);

  // 桌面端外部“新建对话”入口（首启引导结束、原生菜单命令）：
  // 挂载时消费会话级标记；同页命令通过 window 事件到达（hash 未变化不会重新挂载）。
  useEffect(() => {
    const handleExternalNewChat = () => {
      consumePendingNewChat();
      openCreate();
    };
    if (consumePendingNewChat()) openCreate();
    window.addEventListener(DESKTOP_NEW_CHAT_EVENT, handleExternalNewChat);
    return () => window.removeEventListener(DESKTOP_NEW_CHAT_EVENT, handleExternalNewChat);
  }, [openCreate]);

  const handleCreated = (session: Session) => {
    setSessions((prev) => [session, ...prev.filter((s) => s.id !== session.id)]);
    setCurrent(session);
    navigate(`/chat/${encodeURIComponent(session.id)}`);
    void refreshSessions();
  };

  const handleWorkspaceAdded = (ws: Workspace) => {
    setWorkspaces((prev) => [...prev.filter((w) => w.id !== ws.id), ws]);
    setCollapsed((prev) => {
      if (!prev.has(ws.id)) return prev;
      const next = new Set(prev);
      next.delete(ws.id);
      return next;
    });
  };

  const openWsRename = (g: SessionGroup) => {
    const ws = workspaces.find((w) => w.id === g.workspaceId);
    if (!ws) return;
    setWsRenameTarget(ws);
    setWsRenameValue(ws.name);
    setWsRenameError(null);
    setWsRenaming(false);
  };

  const submitWsRename = async () => {
    if (!wsRenameTarget || wsRenaming) return;
    const name = wsRenameValue.trim();
    if (!name) {
      setWsRenameError('工作区名称不能为空');
      return;
    }
    if (name === wsRenameTarget.name) {
      setWsRenameTarget(null);
      return;
    }
    setWsRenaming(true);
    setWsRenameError(null);
    try {
      const res = await api.updateWorkspace(wsRenameTarget.id, { name });
      setWorkspaces((prev) => prev.map((w) => (w.id === res.workspace.id ? res.workspace : w)));
      toast.success('已重命名工作区');
      setWsRenameTarget(null);
      void refreshSessions();
    } catch (e) {
      const msg = errMsg(e, '重命名工作区失败');
      setWsRenameError(msg);
      toast.error(msg);
    } finally {
      setWsRenaming(false);
    }
  };

  const revealWs = async (g: SessionGroup) => {
    try {
      const res = await api.revealWorkspace(g.workspaceId);
      toast.success(`已在文件夹中显示：${res.path}`);
    } catch (e) {
      toast.error(errMsg(e, '无法打开工作区文件夹'));
    }
  };

  const openWsArchive = (g: SessionGroup) => {
    if (g.sessions.length === 0) return;
    setWsArchiveTarget(g);
    setWsArchiveError(null);
    setWsArchiving(false);
  };

  const submitWsArchive = async () => {
    if (!wsArchiveTarget || wsArchiving) return;
    const target = wsArchiveTarget;
    setWsArchiving(true);
    setWsArchiveError(null);
    try {
      const res = await api.archiveWorkspaceSessions(target.workspaceId);
      const now = Date.now();
      setSessions((prev) =>
        prev.map((s) =>
          s.workspaceId === target.workspaceId && s.archivedAt === null ? { ...s, archivedAt: now } : s,
        ),
      );
      toast.success(res.message);
      setWsArchiveTarget(null);
      if (current?.workspaceId === target.workspaceId || (sessionId && sessions.find((s) => s.id === sessionId)?.workspaceId === target.workspaceId)) {
        setCurrent(null);
        if (sessionId) navigate('/chat');
      }
      void refreshSessions();
    } catch (e) {
      const msg = errMsg(e, '归档工作区会话失败');
      setWsArchiveError(msg);
      toast.error(msg);
    } finally {
      setWsArchiving(false);
    }
  };

  const openWsDelete = (g: SessionGroup) => {
    const ws = workspaces.find((w) => w.id === g.workspaceId);
    if (!ws) return;
    if (ws.isDefault) {
      toast.error('默认工作区不能删除，请先在「设置」中更换默认工作区');
      return;
    }
    setWsDeleteTarget(ws);
    setWsDeleteError(null);
    setWsDeleting(false);
  };

  const submitWsDelete = async () => {
    if (!wsDeleteTarget || wsDeleting) return;
    const target = wsDeleteTarget;
    setWsDeleting(true);
    setWsDeleteError(null);
    try {
      const res = await api.deleteWorkspace(target.id);
      toast.success(res.message);
      setWsDeleteTarget(null);
      void refreshSessions();
    } catch (e) {
      const msg = errMsg(e, '删除工作区失败');
      setWsDeleteError(msg);
      toast.error(msg);
    } finally {
      setWsDeleting(false);
    }
  };

  const restoreArchived = async (s: Session) => {
    try {
      await api.updateSession(s.id, { archived: false });
      toast.success(`已恢复${s.kind === 'task' ? '任务' : '对话'}「${s.title}」`);
      setSessions((prev) => prev.map((x) => (x.id === s.id ? { ...x, archivedAt: null } : x)));
      void refreshSessions();
    } catch (e) {
      toast.error(errMsg(e, '恢复会话失败'));
    }
  };

  const quickCreateInWorkspace = async (g: SessionGroup) => {
    if (quickCreatingWs) return;
    // 约定式默认：由总控助手处理，直接新建对话时不要求用户先选 Agent
    let agent = agents.find((a) => a.enabled && isAssistantAgent(a)) ?? agents.find((a) => a.enabled);
    if (!agent) {
      try {
        const res = await api.listAgents();
        setAgents(res.agents);
        agent = res.agents.find((a) => a.enabled && isAssistantAgent(a)) ?? res.agents.find((a) => a.enabled);
      } catch {
        /* 下方统一提示 */
      }
    }
    if (!agent) {
      toast.error('还没有可用的 Agent，请到「设置 → 模型与 Agent → Agent」查看或新建一个长期 Agent');
      return;
    }
    setQuickCreatingWs(g.workspaceId);
    try {
      const res = await api.createSession({
        workspaceId: g.workspaceId,
        agentId: agent.id,
        isolation: g.canWorktree,
      });
      setCollapsed((prev) => {
        if (!prev.has(g.workspaceId)) return prev;
        const next = new Set(prev);
        next.delete(g.workspaceId);
        return next;
      });
      toast.success(`已在「${g.name}」新建对话`);
      handleCreated(res.session);
    } catch (e) {
      toast.error(errMsg(e, '新建对话失败'));
    } finally {
      setQuickCreatingWs(null);
    }
  };

  const openRename = (s: Session) => {
    setRenameTarget(s);
    setRenameValue(s.title);
    setRenameError(null);
    setRenaming(false);
  };

  const submitRename = async () => {
    if (!renameTarget || renaming) return;
    const title = renameValue.trim();
    if (!title) {
      setRenameError('标题不能为空');
      return;
    }
    if (title === renameTarget.title) {
      setRenameTarget(null);
      return;
    }
    setRenaming(true);
    setRenameError(null);
    try {
      const res = await api.updateSession(renameTarget.id, { title });
      setSessions((prev) => prev.map((s) => (s.id === res.session.id ? { ...res.session } : s)));
      if (current?.id === res.session.id) {
        setCurrent((prev) => (prev ? { ...prev, title: res.session.title } : prev));
      }
      toast.success(renameTarget.kind === 'task' ? '已重命名任务' : '已重命名对话');
      setRenameTarget(null);
    } catch (e) {
      const msg = errMsg(e, '重命名失败');
      setRenameError(msg);
      toast.error(msg);
    } finally {
      setRenaming(false);
    }
  };

  const openDelete = (s: Session) => {
    setDeleteTarget(s);
    setDeleteError(null);
    setDeleting(false);
  };

  const submitDelete = async () => {
    if (!deleteTarget || deleting) return;
    setDeleting(true);
    setDeleteError(null);
    try {
      const res = await api.deleteSession(deleteTarget.id);
      toast.success(res.message || (deleteTarget.kind === 'task' ? '已删除任务' : '已删除对话'));
      const wasCurrent = current?.id === deleteTarget.id || sessionId === deleteTarget.id;
      setSessions((prev) => prev.filter((s) => s.id !== deleteTarget.id));
      setDeleteTarget(null);
      if (wasCurrent) {
        setCurrent(null);
        navigate('/chat');
      }
      void refreshSessions();
    } catch (e) {
      const msg = errMsg(e, deleteTarget.kind === 'task' ? '删除任务失败' : '删除对话失败');
      setDeleteError(msg);
      toast.error(msg);
    } finally {
      setDeleting(false);
    }
  };

  const searchActive = search.trim().length > 0;
  const defaultWorkspace = workspaces.find((w) => w.isDefault);

  return (
    <div className="chat-page">
      <aside className="chat-sidebar" aria-label="对话列表">
        <div className="chat-sidebar-head">
          <div className="chat-sidebar-title-row">
            <h1 className="chat-sidebar-title">对话</h1>
          </div>
          <Button variant="primary" icon={<Plus size={15} />} fullWidth onClick={openCreate}>
            新建对话
          </Button>
          <div className="search-box">
            <Search size={14} className="search-icon" aria-hidden="true" />
            <input
              ref={searchRef}
              className="search-input"
              value={search}
              placeholder="搜索会话标题…"
              aria-label="搜索会话标题"
              spellCheck={false}
              onChange={(e) => setSearch(e.target.value)}
            />
            {search && (
              <button
                type="button"
                className="search-clear"
                aria-label="清空搜索"
                title="清空搜索"
                onClick={() => {
                  setSearch('');
                  searchRef.current?.focus();
                }}
              >
                <X size={13} />
              </button>
            )}
          </div>
        </div>

        <div className="chat-sidebar-list">
          {listError && sessions.length === 0 ? (
            <ErrorBanner message={listError} onRetry={() => void refreshSessions()} />
          ) : listLoading && sessions.length === 0 ? (
            <div className="sidebar-skeleton" aria-label="正在加载会话">
              <div className="skeleton-line w-70" />
              <div className="skeleton-line w-90" />
              <div className="skeleton-line w-60" />
              <div className="skeleton-line w-80" />
            </div>
          ) : groups.length === 0 ? (
            <div className="sidebar-empty">
              {searchActive ? (
                <>
                  <Search size={18} aria-hidden="true" />
                  <p>没有匹配「{search.trim()}」的会话</p>
                  <button type="button" className="link-btn" onClick={() => setSearch('')}>
                    清空搜索
                  </button>
                </>
              ) : (
                <>
                  <MessageSquare size={20} aria-hidden="true" />
                  <p>还没有工作区或会话</p>
                  <span>先添加工作区，再点击上方「新建对话」；看板任务也会出现在这里。</span>
                </>
              )}
            </div>
          ) : (
            groups.map((g) => {
              const isCollapsed = collapsed.has(g.workspaceId);
              return (
                <section className="ws-group" key={g.workspaceId}>
                  <div className="ws-group-head">
                    <button
                      type="button"
                      className="ws-group-toggle"
                      aria-expanded={!isCollapsed}
                      title={`${g.name} · ${g.path}`}
                      onClick={() => toggleGroup(g.workspaceId)}
                    >
                      <ChevronRight size={13} className={cx('ws-group-chev', !isCollapsed && 'is-open')} aria-hidden="true" />
                      <span
                        className="ws-dot"
                        style={{ background: g.color || 'var(--accent)' }}
                        aria-hidden="true"
                      />
                      <span className="ws-group-name">{g.name}</span>
                      {g.isDefault && (
                        <span className="ws-default-tag" title="默认工作区：未指定工作区的会话会归入这里">
                          默认
                        </span>
                      )}
                    </button>
                    <div className="ws-group-actions">
                      <Menu
                        iconOnly
                        label=""
                        icon={<MoreHorizontal size={15} />}
                        ariaLabel={`工作区「${g.name}」更多操作`}
                        title="工作区操作"
                        align="right"
                        items={[
                          {
                            key: 'preflight',
                            label: '环境预检与准备依赖',
                            icon: <ShieldCheck size={14} />,
                            onSelect: () => setPreflightTarget({ id: g.workspaceId, name: g.name, path: g.path }),
                          },
                          {
                            key: 'rename',
                            label: '重命名',
                            icon: <Pencil size={14} />,
                            onSelect: () => openWsRename(g),
                          },
                          {
                            key: 'reveal',
                            label: '在文件夹显示',
                            icon: <FolderOpen size={14} />,
                            onSelect: () => void revealWs(g),
                          },
                          {
                            key: 'archive',
                            label: '归档所有会话',
                            icon: <Archive size={14} />,
                            separatorBefore: true,
                            disabled: g.sessions.length === 0,
                            onSelect: () => openWsArchive(g),
                          },
                          {
                            key: 'delete',
                            label: g.isDefault ? '删除工作区（默认不可删）' : '删除工作区',
                            icon: <Trash2 size={14} />,
                            danger: true,
                            separatorBefore: true,
                            disabled: g.isDefault,
                            onSelect: () => openWsDelete(g),
                          },
                        ]}
                      />
                      <IconButton
                        label={`在「${g.name}」中新建对话`}
                        title="新建对话"
                        size="sm"
                        icon={<SquarePen size={14} />}
                        loading={quickCreatingWs === g.workspaceId}
                        disabled={quickCreatingWs !== null && quickCreatingWs !== g.workspaceId}
                        onClick={() => void quickCreateInWorkspace(g)}
                      />
                    </div>
                  </div>
                  {!isCollapsed && (
                    <div className="ws-group-items">
                      {g.sessions.length === 0 ? (
                        <div className="ws-group-empty">暂无会话</div>
                      ) : (
                        g.sessions.map((s) => {
                          const active = sessionId === s.id;
                          const isTask = s.kind === 'task';
                          const taskStatus = isTask && s.task ? s.task.status : null;
                          const taskMeta =
                            taskStatus && s.task
                              ? {
                                  label: s.task.name || TASK_STATUS_MAP[taskStatus]?.label || taskStatus,
                                  color: s.task.color || TASK_STATUS_MAP[taskStatus]?.color || 'var(--text-3)',
                                }
                              : null;
                          const noun = isTask ? '任务' : '对话';
                          return (
                            <div key={s.id} className={cx('session-row', active && 'is-active')}>
                              <button
                                type="button"
                                className="session-main"
                                aria-current={active ? 'page' : undefined}
                                title={
                                  isTask && taskMeta
                                    ? `${s.title}（看板任务 · ${taskMeta.label}）`
                                    : s.title
                                }
                                onClick={() => navigate(`/chat/${encodeURIComponent(s.id)}`)}
                              >
                                <span className="session-title-line">
                                  {isTask && (
                                    <span className="session-kind" title="来自看板的任务会话">
                                      <SquareKanban size={11} aria-hidden="true" />
                                      任务
                                    </span>
                                  )}
                                  <span className="session-title">
                                    {s.title || (isTask ? '未命名任务' : '未命名对话')}
                                  </span>
                                </span>
                                <span className="session-meta">
                                  <span className="session-time">
                                    {relativeTime(s.lastMessageAt || s.updatedAt)}
                                  </span>
                                  {s.running ? (
                                    <span className="session-running">
                                      <span className="pulse-dot" aria-hidden="true" /> 执行中
                                    </span>
                                  ) : (
                                    taskStatus &&
                                    taskMeta && (
                                      <span
                                        className="session-task-status"
                                        style={{ color: taskMeta.color }}
                                        title={`看板状态：${taskMeta.label}`}
                                      >
                                        <span
                                          className="session-task-dot"
                                          style={{ background: taskMeta.color }}
                                          aria-hidden="true"
                                        />
                                        {taskMeta.label}
                                      </span>
                                    )
                                  )}
                                </span>
                              </button>
                              <div className="session-row-actions">
                                <IconButton
                                  label={`重命名${noun}`}
                                  size="sm"
                                  icon={<Pencil size={13} />}
                                  onClick={() => openRename(s)}
                                />
                                <IconButton
                                  label={`删除${noun}`}
                                  size="sm"
                                  variant="danger-ghost"
                                  icon={<Trash2 size={13} />}
                                  onClick={() => openDelete(s)}
                                />
                              </div>
                            </div>
                          );
                        })
                      )}
                    </div>
                  )}
                </section>
              );
            })
          )}
          {archivedSessions.length > 0 && (
            <div className="archived-block">
              <button
                type="button"
                className="ws-archived-toggle"
                aria-expanded={showArchived}
                onClick={() => setShowArchived((v) => !v)}
              >
                <Archive size={13} aria-hidden="true" />
                <span>已归档</span>
                <span className="ws-archived-count">{archivedSessions.length}</span>
                <ChevronRight
                  size={12}
                  className={cx('ws-group-chev', showArchived && 'is-open')}
                  aria-hidden="true"
                />
              </button>
              {showArchived && (
                <div className="archived-items">
                  {archivedSessions.map((s) => {
                    const active = sessionId === s.id;
                    const noun = s.kind === 'task' ? '任务' : '对话';
                    return (
                      <div key={s.id} className={cx('session-row', 'archived-row', active && 'is-active')}>
                        <button
                          type="button"
                          className="session-main"
                          aria-current={active ? 'page' : undefined}
                          title={`${s.title}（已归档）`}
                          onClick={() => navigate(`/chat/${encodeURIComponent(s.id)}`)}
                        >
                          <span className="session-title-line">
                            <span className="session-title">
                              {s.title || (s.kind === 'task' ? '未命名任务' : '未命名对话')}
                            </span>
                          </span>
                          <span className="session-meta">
                            <span className="session-archived-tag">已归档</span>
                            {s.workspaceName && <span className="session-archive-ws">{s.workspaceName}</span>}
                          </span>
                        </button>
                        <div className="session-row-actions">
                          <IconButton
                            label={`恢复${noun}`}
                            title="恢复会话"
                            size="sm"
                            icon={<ArchiveRestore size={13} />}
                            onClick={() => void restoreArchived(s)}
                          />
                          <IconButton
                            label={`删除${noun}`}
                            title="删除"
                            size="sm"
                            variant="danger-ghost"
                            icon={<Trash2 size={13} />}
                            onClick={() => openDelete(s)}
                          />
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </div>

        <div className="chat-sidebar-foot">
          <button type="button" className="add-ws-btn" onClick={() => setWsOpen(true)}>
            <FolderPlus size={15} aria-hidden="true" />
            <span>添加工作区</span>
          </button>
        </div>
      </aside>

      <section className="chat-main" aria-label="对话主区">
        {sessionId ? (
          <>
            {current?.id === sessionId && current.kind === 'chat' && (
              <div className="chat-promote-bar">
                <div className="chat-promote-text">
                  <Rocket size={14} aria-hidden="true" />
                  <span>
                    <strong>咨询对话，只读查资料、讨论方案。</strong> 把想法聊清楚后点「开始开发」，转换到独立的任务流程来改代码、跑测试。
                  </span>
                </div>
                <Button variant="primary" size="sm" icon={<Rocket size={13} />} loading={promoting} onClick={() => void promoteToTask()}>
                  开始开发
                </Button>
              </div>
            )}
            <ChatPanel
            key={sessionId}
            sessionId={sessionId}
            providers={providers.data}
            initialSession={current && current.id === sessionId ? current : null}
            taskStatus={current?.id === sessionId && current.kind === 'task' ? current.task?.status ?? null : null}
            contextOpen={contextOpen}
            onToggleContext={toggleContext}
            onSessionUpdated={handleSessionUpdated}
            onGoBoard={() => navigate('/board')}
            onGoModels={() => navigate('/models')}
            />
          </>
        ) : (
          <div className="chat-empty">
            <div className="chat-empty-card">
              <span className="chat-empty-mark" aria-hidden="true">
                <Sparkles size={26} />
              </span>
              <h2>开始一段新对话</h2>
              <p>
                   从左侧选择一个会话继续，或新建咨询对话。先和总控助手查资料、讨论方案，不修改文件；
                   需要落地时点「开始开发」或在任务页创建任务，确认计划后再执行。
              </p>
              <div className="chat-empty-actions">
                <Button variant="primary" icon={<Plus size={15} />} onClick={openCreate}>
                  新建对话
                </Button>
                <Button variant="secondary" icon={<SquareKanban size={15} />} onClick={() => navigate('/tasks')}>
                  打开任务
                </Button>
              </div>
              <div className="chat-empty-tips">
                <span>
                  <Sparkles size={12} aria-hidden="true" /> 只读咨询 · 改动另开任务
                </span>
                <span>Enter 发送 · Shift+Enter 换行</span>
              </div>
            </div>
            {desktop && providers.data && providers.data.providers.length === 0 && (
              <div className="chat-empty-model-hint" role="status">
                <span className="chat-empty-model-icon" aria-hidden="true">
                  <Sparkles size={14} />
                </span>
                <span>尚未连接模型，配置后即可开始对话</span>
                <Button variant="secondary" size="sm" onClick={() => navigate('/models')}>
                  去配置
                </Button>
              </div>
            )}
            {listError && (
              <div className="chat-empty-error">
                <ErrorBanner message={listError} onRetry={() => void refreshSessions()} />
              </div>
            )}
            {agentsLoading && (
              <div className="chat-empty-loading">
                <Spinner size={14} /> 正在读取 Agent 列表…
              </div>
            )}
          </div>
        )}
      </section>

      <CreateSessionModal
        open={createOpen}
        workspaces={workspaces}
        agents={agents}
        workspacesLoading={listLoading}
        agentsLoading={agentsLoading}
        onClose={() => setCreateOpen(false)}
        onCreated={handleCreated}
        onWorkspaceAdded={handleWorkspaceAdded}
        onGoAgents={() => navigate('/agents')}
      />

      <WorkspaceModal
        open={wsOpen}
        onClose={() => setWsOpen(false)}
        onCreated={(ws) => {
          handleWorkspaceAdded(ws);
          reloadSidebar();
        }}
      />

      <Modal
        open={!!renameTarget}
        onClose={() => {
          if (!renaming) setRenameTarget(null);
        }}
        title={renameTarget?.kind === 'task' ? '重命名任务' : '重命名对话'}
        width={420}
        footer={
          <>
            <Button variant="secondary" onClick={() => setRenameTarget(null)} disabled={renaming}>
              取消
            </Button>
            <Button variant="primary" onClick={() => void submitRename()} loading={renaming}>
              保存
            </Button>
          </>
        }
      >
        <div className="form-stack">
          <FieldInline label="标题" error={renameError ?? undefined}>
            <Input
              value={renameValue}
              maxLength={120}
              placeholder={renameTarget?.kind === 'task' ? '输入任务标题' : '输入对话标题'}
              invalid={!!renameError}
              data-autofocus
              onChange={(e) => {
                setRenameValue(e.target.value);
                if (renameError) setRenameError(null);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  void submitRename();
                }
              }}
            />
          </FieldInline>
        </div>
      </Modal>

      <ConfirmDialog
        open={!!deleteTarget}
        title={deleteTarget?.kind === 'task' ? '删除任务' : '删除对话'}
        description={
          deleteTarget
            ? deleteTarget.kind === 'task'
              ? `将删除任务「${deleteTarget.title}」及其全部消息记录，并从看板移除该任务。若有独立 worktree，磁盘上的 worktree 目录与分支会保留，可在设置页清理。此操作不可撤销。`
              : `将删除对话「${deleteTarget.title}」及其全部消息记录。若有独立 worktree，磁盘上的 worktree 目录与分支会保留，可在设置页清理。此操作不可撤销。`
            : undefined
        }
        confirmLabel={deleteTarget?.kind === 'task' ? '删除任务' : '删除对话'}
        danger
        loading={deleting}
        error={deleteError}
        onClose={() => {
          if (!deleting) setDeleteTarget(null);
        }}
        onConfirm={() => void submitDelete()}
      />

      <Modal
        open={!!wsRenameTarget}
        onClose={() => {
          if (!wsRenaming) setWsRenameTarget(null);
        }}
        title="重命名工作区"
        width={420}
        footer={
          <>
            <Button variant="secondary" onClick={() => setWsRenameTarget(null)} disabled={wsRenaming}>
              取消
            </Button>
            <Button variant="primary" onClick={() => void submitWsRename()} loading={wsRenaming}>
              保存
            </Button>
          </>
        }
      >
        <div className="form-stack">
          <FieldInline label="工作区名称" error={wsRenameError ?? undefined}>
            <Input
              value={wsRenameValue}
              maxLength={120}
              placeholder="输入工作区名称"
              invalid={!!wsRenameError}
              data-autofocus
              onChange={(e) => {
                setWsRenameValue(e.target.value);
                if (wsRenameError) setWsRenameError(null);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  void submitWsRename();
                }
              }}
            />
          </FieldInline>
          {wsRenameTarget && (
            <p className="ws-dialog-path" title={wsRenameTarget.path}>
              目录：{wsRenameTarget.path}
            </p>
          )}
        </div>
      </Modal>

      <ConfirmDialog
        open={!!wsArchiveTarget}
        title="归档所有会话"
        description={
          wsArchiveTarget
            ? `将归档工作区「${wsArchiveTarget.name}」下的 ${wsArchiveTarget.sessions.length} 个会话与任务。归档后它们不再出现在左侧会话列表（正在执行的任务不会中断）；看板上的任务卡片仍保留，可在「已归档」中恢复。消息记录、磁盘文件、worktree 与分支均会保留。`
            : undefined
        }
        confirmLabel="归档所有会话"
        loading={wsArchiving}
        error={wsArchiveError}
        onClose={() => {
          if (!wsArchiving) setWsArchiveTarget(null);
        }}
        onConfirm={() => void submitWsArchive()}
      />

      <ConfirmDialog
        open={!!wsDeleteTarget}
        title="删除工作区"
        description={
          wsDeleteTarget
            ? `将删除工作区「${wsDeleteTarget.name}」，其下所有会话与任务（含已归档）会移动到默认工作区「${defaultWorkspace?.name ?? '默认工作区'}」，不会删除消息记录、磁盘文件、worktree 或分支。此操作不可撤销。`
            : undefined
        }
        confirmLabel="删除工作区"
        danger
        loading={wsDeleting}
        error={wsDeleteError}
        onClose={() => {
          if (!wsDeleting) setWsDeleteTarget(null);
        }}
        onConfirm={() => void submitWsDelete()}
      />
      <WorkspacePreflightModal target={preflightTarget} onClose={() => setPreflightTarget(null)} />
    </div>
  );
}

/** 小号内联字段（重命名弹窗用，避免额外引入依赖） */
function FieldInline({
  label,
  error,
  children,
}: {
  label: string;
  error?: string;
  children: ReactNode;
}) {
  return (
    <div className="field-inline">
      <label className="field-label">{label}</label>
      {children}
      {error && (
        <div className="inline-error" role="alert">
          <AlertCircle size={13} aria-hidden="true" /> {error}
        </div>
      )}
    </div>
  );
}
