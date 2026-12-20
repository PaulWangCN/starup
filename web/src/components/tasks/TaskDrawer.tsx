import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Check,
  ChevronDown,
  ExternalLink,
  GitBranch,
  GitCommit,
  GitMerge,
  History,
  ListTree,
  Pencil,
  ShieldCheck,
  Trash2,
  Workflow as WorkflowIcon,
  X,
} from 'lucide-react';
import { api, errMsg } from '../../api';
import {
  TASK_COLUMNS,
  type Board,
  type ProvidersResponse,
  type Session,
  type TaskHistoryEntry,
} from '../../types';
import { AgentTile } from '../AgentTile';
import { ChatPanel } from '../chat/ChatPanel';
import {
  CleanupDialog,
  CommitDialog,
  MergeDialog,
  type CleanupTarget,
} from '../git/GitDialogs';
import { useToast } from '../ToastProvider';
import { Badge, Button, ConfirmDialog, Drawer, Menu, Select, Textarea, type MenuItem } from '../ui';
import { WorkflowPanel } from '../workflow/WorkflowPanel';
import { stageMetaFor } from '../workflow/flowMeta';
import { cx } from '../../lib/cx';
import { useInvalidate } from '../../lib/events';
import { formatDateTime, relativeTime } from '../../lib/format';
import { navigate } from '../../router';

export interface TaskDrawerProps {
  task: Session;
  providers: ProvidersResponse | null;
  onClose: () => void;
  /** 任务数据变化（状态、标题、工作流执行、git 操作后的刷新等）时同步回看板 */
  onTaskUpdated: (task: Session) => void;
  onDeleted: (id: string) => void;
  /** 在对话中打开（默认导航到 #/chat/:id） */
  onOpenInChat?: (id: string) => void;
}

/**
 * 任务抽屉：头部状态/标题/Git 操作 + 自动流转工作流面板 + 内嵌完整对话（ChatPanel compact）。
 * 状态是看板阶段（动态来自所属看板）；人工改状态不会触发或中止 AI。
 */
export function TaskDrawer({
  task,
  providers,
  onClose,
  onTaskUpdated,
  onDeleted,
  onOpenInChat,
}: TaskDrawerProps) {
  const toast = useToast();
  const taskInfo = task.task;
  const status = taskInfo?.status ?? 'discussion';
  const wt = task.worktree;
  const activeWorktree = task.gitMode === 'worktree' && !!wt && wt.removedAt === null;

  // 所属看板（用于动态阶段：状态下拉的选项、当前阶段名称/颜色、状态历史标签）
  const [boards, setBoards] = useState<Board[] | null>(null);
  const loadBoards = useCallback(async () => {
    try {
      const res = await api.listBoards();
      setBoards(res.boards);
    } catch {
      // 看板列表加载失败时回退到任务快照/旧固定列，不打扰抽屉内对话
    }
  }, []);

  useEffect(() => {
    void loadBoards();
  }, [loadBoards, task.boardId]);

  useInvalidate(['boards'], () => {
    void loadBoards();
  }, 300);

  useEffect(() => {
    const handler = () => void loadBoards();
    window.addEventListener('starup:boards-changed', handler);
    return () => window.removeEventListener('starup:boards-changed', handler);
  }, [loadBoards]);

  const board = useMemo(
    () => (boards ?? []).find((b) => b.id === task.boardId) ?? null,
    [boards, task.boardId],
  );
  const stages = board?.stages ?? null;
  const stageMeta = useMemo(() => stageMetaFor(stages, status, task), [stages, status, task]);

  /** 状态下拉选项：优先看板阶段；看板未加载时回退旧固定列；未知状态也始终可见 */
  const statusOptions = useMemo(() => {
    const base = board
      ? board.stages.map((s) => ({ id: s.id, label: s.name, color: s.color }))
      : TASK_COLUMNS.map((c) => ({ id: c.key, label: c.label, color: c.color }));
    if (!base.some((o) => o.id === status)) {
      base.unshift({ id: status, label: stageMeta.label, color: stageMeta.color });
    }
    return base;
  }, [board, status, stageMeta]);

  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState(task.title);
  const [savingTitle, setSavingTitle] = useState(false);

  const [statusSaving, setStatusSaving] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [history, setHistory] = useState<TaskHistoryEntry[] | null>(null);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState<string | null>(null);

  const [editingDesc, setEditingDesc] = useState(false);
  const [descDraft, setDescDraft] = useState(task.description ?? '');
  const [savingDesc, setSavingDesc] = useState(false);

  const [commitOpen, setCommitOpen] = useState(false);
  const [mergeOpen, setMergeOpen] = useState(false);
  const [cleanupOpen, setCleanupOpen] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  useEffect(() => {
    if (!editingTitle) setTitleDraft(task.title);
  }, [task.title, editingTitle]);

  useEffect(() => {
    if (!editingDesc) setDescDraft(task.description ?? '');
  }, [task.description, editingDesc]);

  const refreshTask = useCallback(async () => {
    setRefreshing(true);
    try {
      const res = await api.getSession(task.id);
      onTaskUpdated(res.session);
    } catch (e) {
      toast.error(errMsg(e, '刷新任务状态失败'));
    } finally {
      setRefreshing(false);
    }
  }, [task.id, onTaskUpdated, toast]);

  const loadHistory = useCallback(async () => {
    setHistoryLoading(true);
    setHistoryError(null);
    try {
      const res = await api.getTaskHistory(task.id);
      setHistory(res.history);
    } catch (e) {
      const msg = errMsg(e, '加载状态历史失败');
      setHistoryError(msg);
      setHistory(null);
    } finally {
      setHistoryLoading(false);
    }
  }, [task.id]);

  useEffect(() => {
    if (historyOpen) void loadHistory();
  }, [historyOpen, taskInfo?.status, loadHistory]);

  const saveTitle = async () => {
    if (savingTitle) return;
    const next = titleDraft.trim();
    if (!next) {
      toast.error('任务标题不能为空');
      return;
    }
    if (next === task.title) {
      setEditingTitle(false);
      return;
    }
    setSavingTitle(true);
    try {
      const res = await api.updateTask(task.id, { title: next });
      onTaskUpdated(res.task);
      setEditingTitle(false);
      toast.success('已更新任务标题');
    } catch (e) {
      toast.error(errMsg(e, '更新标题失败'));
    } finally {
      setSavingTitle(false);
    }
  };

  const changeStatus = async (next: string) => {
    if (statusSaving || next === status) return;
    setStatusSaving(true);
    try {
      const res = await api.updateTask(task.id, { status: next });
      onTaskUpdated(res.task);
      const nextLabel = statusOptions.find((o) => o.id === next)?.label ?? stageMetaFor(stages, next, null).label;
      toast.success(`状态已改为「${nextLabel}」`);
    } catch (e) {
      toast.error(errMsg(e, '更新状态失败'));
    } finally {
      setStatusSaving(false);
    }
  };

  const saveDescription = async () => {
    if (savingDesc) return;
    const next = descDraft.trim();
    if (next === (task.description ?? '')) {
      setEditingDesc(false);
      return;
    }
    setSavingDesc(true);
    try {
      const res = await api.updateTask(task.id, { description: next });
      onTaskUpdated(res.task);
      setEditingDesc(false);
      toast.success('已保存任务描述');
    } catch (e) {
      toast.error(errMsg(e, '保存描述失败'));
    } finally {
      setSavingDesc(false);
    }
  };

  const handleSessionUpdated = useCallback(
    (s: Session) => {
      // 保留看板任务的 task 字段（快照一般已包含，这里做兜底合并）
      onTaskUpdated({ ...s, task: s.task ?? task.task });
    },
    [onTaskUpdated, task.task],
  );

  const handleDeleted = async () => {
    if (deleting) return;
    setDeleting(true);
    setDeleteError(null);
    try {
      const res = await api.deleteTask(task.id);
      toast.success(res.message || '已删除任务');
      setDeleteOpen(false);
      onDeleted(task.id);
      onClose();
    } catch (e) {
      const msg = errMsg(e, '删除任务失败');
      setDeleteError(msg);
      toast.error(msg);
    } finally {
      setDeleting(false);
    }
  };

  const openChat = () => {
    if (onOpenInChat) onOpenInChat(task.id);
    else navigate(`/chat/${encodeURIComponent(task.id)}`);
  };

  const cleanupTarget: CleanupTarget = {
    kind: 'session',
    sessionId: task.id,
    branch: wt?.branch ?? task.branch,
    path: wt?.path ?? null,
    label: task.title,
  };

  const gitMenuItems: MenuItem[] = [
    {
      key: 'commit',
      label: '提交更改',
      icon: <GitCommit size={14} />,
      onSelect: () => setCommitOpen(true),
    },
    {
      key: 'merge',
      label: '合并回基线',
      icon: <GitMerge size={14} />,
      disabled: !activeWorktree,
      onSelect: () => setMergeOpen(true),
    },
    {
      key: 'cleanup',
      label: '清理 worktree',
      icon: <ListTree size={14} />,
      disabled: !activeWorktree,
      onSelect: () => setCleanupOpen(true),
    },
    {
      key: 'delete',
      label: '删除任务',
      icon: <Trash2 size={14} />,
      danger: true,
      separatorBefore: true,
      onSelect: () => {
        setDeleteError(null);
        setDeleteOpen(true);
      },
    },
  ];

  const customHeader = (
    <div className="task-drawer-head">
      <div className="task-drawer-title-row">
        <Badge variant="outline" dot dotColor={stageMeta.color} className="task-status-badge">
          {stageMeta.label}
        </Badge>
        {editingTitle ? (
          <div className="task-title-edit">
            <input
              className="input task-title-input"
              aria-label="任务标题"
              value={titleDraft}
              maxLength={160}
              autoFocus
              disabled={savingTitle}
              onChange={(e) => setTitleDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  void saveTitle();
                } else if (e.key === 'Escape') {
                  e.stopPropagation();
                  setTitleDraft(task.title);
                  setEditingTitle(false);
                }
              }}
            />
            <Button
              size="sm"
              variant="primary"
              icon={<Check size={14} />}
              loading={savingTitle}
              onClick={() => void saveTitle()}
            >
              保存
            </Button>
            <Button size="sm" variant="ghost" icon={<X size={14} />} disabled={savingTitle} onClick={() => setEditingTitle(false)}>
              取消
            </Button>
          </div>
        ) : (
          <>
            <h2 className="task-drawer-title" title={task.title}>
              {task.title || '未命名任务'}
            </h2>
            <button
              type="button"
              className="icon-btn icon-btn-ghost icon-btn-sm task-title-pencil"
              aria-label="编辑任务标题"
              title="编辑任务标题"
              onClick={() => {
                setTitleDraft(task.title);
                setEditingTitle(true);
              }}
            >
              <Pencil size={13} aria-hidden="true" />
            </button>
          </>
        )}
        {!editingTitle && (
          <Button
            size="sm"
            variant="secondary"
            icon={<ExternalLink size={13} />}
            className="task-open-chat"
            onClick={openChat}
            title="在对话页中打开此任务会话"
          >
            在对话中打开
          </Button>
        )}
      </div>

      <div className="task-drawer-meta">
        <span className="task-meta-item">
          <AgentTile icon={task.agentIcon} color={task.agentColor} size="xs" />
          <span>{task.agentName || 'Agent'}</span>
        </span>
        <span className="task-meta-dot" aria-hidden="true" />
        <span className="task-meta-item" title={task.workspacePath}>
          {task.workspaceName || '工作区'}
        </span>
        {task.branch && (
          <>
            <span className="task-meta-dot" aria-hidden="true" />
            <span className="task-meta-item mono task-meta-branch" title={`${task.baseBranch ?? '基线'} ← ${task.branch}`}>
              <GitBranch size={12} aria-hidden="true" /> {task.branch}
            </span>
          </>
        )}
        <span className="task-meta-dot" aria-hidden="true" />
        <Badge variant="outline" icon={<ShieldCheck size={11} />}>
          {task.gitMode === 'worktree' ? '独立 worktree' : '直接模式'}
        </Badge>
        {task.autoFlow && (
          <Badge variant="purple" icon={<WorkflowIcon size={11} />} title="该任务开启了自动流转：由总控 Agent 拆解计划并按阶段推进">
            自动流转
          </Badge>
        )}
        {wt?.removedAt && (
          <Badge variant="neutral" title={formatDateTime(wt.removedAt)}>
            worktree 已清理
          </Badge>
        )}
        {task.running && (
          <Badge variant="accent" dot>
            执行中
          </Badge>
        )}
        {refreshing && <span className="task-meta-refreshing">同步中…</span>}
      </div>
    </div>
  );

  return (
    <>
      <Drawer
        open
        onClose={onClose}
        width={640}
        header={customHeader}
        headerClassName="task-drawer-head-wrap"
        bodyClassName="task-drawer-body"
        ariaLabel={`任务 ${task.title}`}
      >
        <div className="task-toolbar">
          <div className="task-toolbar-group">
            <label className="task-toolbar-label" htmlFor="task-status-select">
              状态
            </label>
            <div className="task-status-select">
              <span className="status-dot" style={{ background: stageMeta.color }} aria-hidden="true" />
              <Select
                id="task-status-select"
                value={status}
                wrapperClassName="task-status-select-wrap"
                disabled={statusSaving}
                title="状态是看板阶段（纯人工标签）：改状态不会触发也不会中止 AI 与自动流转的步骤执行"
                onChange={(e) => void changeStatus(e.target.value)}
              >
                {statusOptions.map((o) => (
                  <option key={o.id} value={o.id}>
                    {o.label}
                  </option>
                ))}
              </Select>
              {statusSaving && <span className="task-toolbar-saving">保存中…</span>}
            </div>
            <Button
              size="sm"
              variant={historyOpen ? 'secondary' : 'ghost'}
              icon={<History size={14} />}
              onClick={() => setHistoryOpen((v) => !v)}
              aria-expanded={historyOpen}
            >
              状态历史
              <ChevronDown size={12} className={cx('btn-caret', historyOpen && 'is-open')} aria-hidden="true" />
            </Button>
          </div>

          <div className="task-toolbar-group">
            <Menu
              label="Git 操作"
              icon={<GitBranch size={14} />}
              items={gitMenuItems}
              align="right"
              title="提交更改 / 合并回基线 / 清理 worktree / 删除任务"
            />
            <Button
              size="sm"
              variant="danger-ghost"
              icon={<Trash2 size={14} />}
              onClick={() => {
                setDeleteError(null);
                setDeleteOpen(true);
              }}
            >
              删除
            </Button>
          </div>
        </div>

        {historyOpen && (
          <div className="task-history" aria-label="状态历史">
            {historyLoading ? (
              <div className="task-history-state">正在加载状态历史…</div>
            ) : historyError ? (
              <div className="inline-error" role="alert">
                <span>{historyError}</span>
                <button type="button" className="link-btn" onClick={() => void loadHistory()}>
                  重试
                </button>
              </div>
            ) : history && history.length > 0 ? (
              <ol className="task-history-list">
                {history.map((h) => {
                  const toMeta = stageMetaFor(stages, h.toStatus, null);
                  const fromMeta = h.fromStatus ? stageMetaFor(stages, h.fromStatus, null) : null;
                  return (
                    <li key={h.id} className="task-history-item">
                      <span className="history-dot" style={{ background: toMeta.color }} aria-hidden="true" />
                      <span className="history-text">
                        {fromMeta ? (
                          <>
                            {fromMeta.label} <span className="history-arrow">→</span>{' '}
                            <strong>{toMeta.label}</strong>
                          </>
                        ) : (
                          <>
                            创建为 <strong>{toMeta.label}</strong>
                          </>
                        )}
                      </span>
                      <span className="history-time" title={formatDateTime(h.changedAt)}>
                        {relativeTime(h.changedAt)} · {formatDateTime(h.changedAt)}
                      </span>
                    </li>
                  );
                })}
              </ol>
            ) : (
              <div className="task-history-state">暂无状态变更记录。</div>
            )}
          </div>
        )}

        <div className="task-drawer-wf">
          <WorkflowPanel task={task} providers={providers} onTaskUpdated={handleSessionUpdated} />
        </div>

        <div className="task-desc">
          {editingDesc ? (
            <div className="task-desc-edit">
              <Textarea
                rows={4}
                value={descDraft}
                placeholder="补充任务说明（仅保存文字，不会自动发送给 Agent）"
                aria-label="任务描述"
                autoFocus
                onChange={(e) => setDescDraft(e.target.value)}
              />
              <div className="task-desc-actions">
                <span className="task-desc-hint">描述仅作为文字说明保存，不会自动发送消息。</span>
                <Button size="sm" variant="ghost" disabled={savingDesc} onClick={() => setEditingDesc(false)}>
                  取消
                </Button>
                <Button size="sm" variant="primary" loading={savingDesc} onClick={() => void saveDescription()}>
                  保存描述
                </Button>
              </div>
            </div>
          ) : task.description ? (
            <div className="task-desc-view">
              <span className="task-desc-label">描述</span>
              <p className="task-desc-text">{task.description}</p>
              <button
                type="button"
                className="icon-btn icon-btn-ghost icon-btn-sm task-desc-pencil"
                aria-label="编辑任务描述"
                title="编辑任务描述"
                onClick={() => {
                  setDescDraft(task.description);
                  setEditingDesc(true);
                }}
              >
                <Pencil size={12} aria-hidden="true" />
              </button>
            </div>
          ) : (
            <button
              type="button"
              className="link-btn task-desc-add"
              onClick={() => {
                setDescDraft('');
                setEditingDesc(true);
              }}
            >
              <Pencil size={12} aria-hidden="true" /> 添加描述
            </button>
          )}
        </div>

        <div className="task-drawer-chat">
          <ChatPanel
            key={task.id}
            sessionId={task.id}
            mode="compact"
            providers={providers}
            initialSession={task}
            taskStatus={stageMeta.label}
            onSessionUpdated={handleSessionUpdated}
            onGoBoard={() => undefined}
          />
        </div>
      </Drawer>

      {commitOpen && (
        <CommitDialog
          open={commitOpen}
          sessionId={task.id}
          branch={activeWorktree ? wt?.branch ?? task.branch : task.branch}
          onClose={() => setCommitOpen(false)}
          onDone={() => void refreshTask()}
        />
      )}

      {mergeOpen && activeWorktree && (
        <MergeDialog
          open={mergeOpen}
          sessionId={task.id}
          branch={wt?.branch ?? task.branch ?? '—'}
          baseBranch={wt?.baseBranch ?? task.baseBranch ?? '基线分支'}
          onClose={() => setMergeOpen(false)}
          onDone={() => {
            void refreshTask();
          }}
        />
      )}

      {cleanupOpen && (
        <CleanupDialog
          open={cleanupOpen}
          target={cleanupTarget}
          onClose={() => setCleanupOpen(false)}
          onDone={() => {
            void refreshTask();
          }}
        />
      )}

      <ConfirmDialog
        open={deleteOpen}
        title="删除任务"
        description={
          <>
            将删除任务「{task.title}」的卡片、会话与全部消息记录。磁盘上的工作区目录
            {wt?.path ? (
              <>
                、worktree（<span className="mono break">{wt.path}</span>）
              </>
            ) : null}
            与分支会保留，可在设置页中清理。此操作不可撤销。
          </>
        }
        confirmLabel="删除任务"
        danger
        loading={deleting}
        error={deleteError}
        onClose={() => {
          if (!deleting) setDeleteOpen(false);
        }}
        onConfirm={() => void handleDeleted()}
      />
    </>
  );
}
