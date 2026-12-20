import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  AlertCircle,
  ChevronRight,
  FolderPlus,
  MessageSquare,
  Pencil,
  Plus,
  Search,
  Sparkles,
  SquareKanban,
  Trash2,
  X,
} from 'lucide-react';
import { api, errMsg } from '../api';
import { TASK_STATUS_MAP, type Agent, type Session, type Workspace } from '../types';
import { ChatPanel } from '../components/chat/ChatPanel';
import { CreateSessionModal } from '../components/chat/CreateSessionModal';
import { WorkspaceModal } from '../components/workspaces/WorkspaceModal';
import { useToast } from '../components/ToastProvider';
import { Button, ConfirmDialog, ErrorBanner, IconButton, Input, Modal, Spinner } from '../components/ui';
import { useProviders } from '../hooks/useProviders';
import { useInvalidate } from '../lib/events';
import { cx } from '../lib/cx';
import { relativeTime } from '../lib/format';
import { navigate } from '../router';

interface SessionGroup {
  workspaceId: string;
  name: string;
  path: string;
  color: string | null;
  sessions: Session[];
}

export function ChatPage({ sessionId }: { sessionId: string | null }) {
  const toast = useToast();
  const providers = useProviders();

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

  const [current, setCurrent] = useState<Session | null>(null);
  const listReqRef = useRef(0);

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
      // 侧栏展示每个工作区目录下的全部会话（普通对话 + 看板任务）
      const [sessRes, wsRes] = await Promise.all([api.listSessions(), api.getWorkspaces()]);
      if (reqId !== listReqRef.current) return;
      setSessions(sessRes.sessions);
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
    const filtered = q ? sessions.filter((s) => s.title.toLowerCase().includes(q)) : sessions;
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
      list.sort((a, b) => (b.lastMessageAt || b.updatedAt) - (a.lastMessageAt || a.updatedAt));
      out.push({ workspaceId: ws.id, name: ws.name, path: ws.path, color: ws.color, sessions: list });
      byWs.delete(ws.id);
    }
    for (const [wsId, list] of byWs) {
      list.sort((a, b) => (b.lastMessageAt || b.updatedAt) - (a.lastMessageAt || a.updatedAt));
      const ws = wsMap.get(wsId);
      out.push({
        workspaceId: wsId,
        name: ws?.name ?? list[0]?.workspaceName ?? '未知工作区',
        path: ws?.path ?? list[0]?.workspacePath ?? '',
        color: ws?.color ?? null,
        sessions: list,
      });
    }
    return out;
  }, [sessions, workspaces, search]);

  const toggleGroup = (id: string) => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const openCreate = () => {
    void refreshAgents();
    setCreateOpen(true);
  };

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

  const totalCount = sessions.length;
  const searchActive = search.trim().length > 0;

  return (
    <div className="chat-page">
      <aside className="chat-sidebar" aria-label="对话列表">
        <div className="chat-sidebar-head">
          <div className="chat-sidebar-title-row">
            <h1 className="chat-sidebar-title">对话</h1>
            <span className="count-chip" title="会话总数（含看板任务）">
              {totalCount}
            </span>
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
                  <button
                    type="button"
                    className="ws-group-head"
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
                    <span className="ws-group-count">{g.sessions.length}</span>
                  </button>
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
                                  {taskStatus && taskMeta && (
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
                                  )}
                                  {s.running && (
                                    <span className="session-running">
                                      <span className="pulse-dot" aria-hidden="true" /> 执行中
                                    </span>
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
        ) : (
          <div className="chat-empty">
            <div className="chat-empty-card">
              <span className="chat-empty-mark" aria-hidden="true">
                <Sparkles size={26} />
              </span>
              <h2>开始一段新对话</h2>
              <p>
                从左侧选择一个会话继续，或新建对话。发送消息即驱动 Agent 在选定工作区中全自动执行；
                需要任务化跟踪时，到看板创建任务。
              </p>
              <div className="chat-empty-actions">
                <Button variant="primary" icon={<Plus size={15} />} onClick={openCreate}>
                  新建对话
                </Button>
                <Button variant="secondary" icon={<SquareKanban size={15} />} onClick={() => navigate('/board')}>
                  打开看板
                </Button>
              </div>
              <div className="chat-empty-tips">
                <span>
                  <Sparkles size={12} aria-hidden="true" /> 全自动执行 · 无审批
                </span>
                <span>Enter 发送 · Shift+Enter 换行</span>
              </div>
            </div>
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
