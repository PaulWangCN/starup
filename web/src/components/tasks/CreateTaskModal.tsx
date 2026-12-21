import { useEffect, useMemo, useState } from 'react';
import { ChevronDown, GitBranch, Info, Plus, Sparkles } from 'lucide-react';
import { api, errMsg } from '../../api';
import type { Agent, Board, Session, Workspace } from '../../types';
import { WorkspaceModal } from '../workspaces/WorkspaceModal';
import { useToast } from '../ToastProvider';
import { Button, Field, Input, Modal, Select, Textarea } from '../ui';
import { cx } from '../../lib/cx';

export interface CreateTaskModalProps {
  open: boolean;
  workspaces: Workspace[];
  agents: Agent[];
  agentsLoading?: boolean;
  boards: Board[];
  /** 默认归属的看板（通常为看板页当前选中的看板） */
  initialBoardId?: string | null;
  /** 为 true 时锁定归属看板 */
  lockBoard?: boolean;
  onClose: () => void;
  onCreated: (task: Session, runId: string | null) => void;
  onGoAgents: () => void;
}

const LAST_WORKSPACE_KEY = 'starup.lastWorkspaceId';

/**
 * 新建任务（2.1）：必填只有「要做什么」，其余全部有合理默认并折叠进「高级选项」。
 * 创建后进入任务主页与主控澄清需求；不会自动改代码，直到你确认计划。
 */
export function CreateTaskModal({
  open,
  workspaces,
  agents,
  agentsLoading,
  boards,
  initialBoardId,
  onClose,
  onCreated,
  onGoAgents,
}: CreateTaskModalProps) {
  const toast = useToast();
  const enabledAgents = useMemo(() => agents.filter((a) => a.enabled), [agents]);

  const [extraWorkspaces, setExtraWorkspaces] = useState<Workspace[]>([]);
  const allWorkspaces = useMemo(() => {
    const merged = [...workspaces];
    for (const w of extraWorkspaces) {
      if (!merged.some((m) => m.id === w.id)) merged.push(w);
    }
    return merged;
  }, [workspaces, extraWorkspaces]);

  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [workspaceId, setWorkspaceId] = useState('');
  const [agentId, setAgentId] = useState('');
  const [boardId, setBoardId] = useState('');
  const [autoFlow, setAutoFlow] = useState(false);
  const [isolation, setIsolation] = useState(true);
  const [advanced, setAdvanced] = useState(false);
  const [errors, setErrors] = useState<{ description?: string; workspace?: string; agent?: string; board?: string }>({});
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [wsModalOpen, setWsModalOpen] = useState(false);

  const selectedWs = allWorkspaces.find((w) => w.id === workspaceId) ?? null;
  const canWorktree = !!selectedWs && selectedWs.git.canWorktree;
  const selectedBoard = useMemo(() => boards.find((b) => b.id === boardId) ?? null, [boards, boardId]);
  const eligibleAgents = useMemo(
    () => enabledAgents.filter((a) => !selectedBoard || selectedBoard.agentIds.includes(a.id)),
    [enabledAgents, selectedBoard],
  );

  useEffect(() => {
    if (!open) return;
    setTitle('');
    setDescription('');
    let last = '';
    try {
      last = window.localStorage.getItem(LAST_WORKSPACE_KEY) ?? '';
    } catch {
      last = '';
    }
    const ws = allWorkspaces.find((w) => w.id === last) ?? allWorkspaces[0] ?? null;
    setWorkspaceId(ws?.id ?? '');
    setIsolation(!!ws && ws.git.canWorktree);
    const board = boards.find((b) => b.id === initialBoardId) ?? boards.find((b) => b.isDefault) ?? boards[0] ?? null;
    setBoardId(board?.id ?? '');
    setAutoFlow(false);
    const coord =
      enabledAgents.find((a) => a.id === board?.coordinatorAgentId) ??
      enabledAgents.find((a) => !board || board.agentIds.includes(a.id)) ??
      null;
    setAgentId(coord?.id ?? '');
    setAdvanced(false);
    setErrors({});
    setSubmitError(null);
    setSaving(false);
    setWsModalOpen(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const handleBoardChange = (id: string) => {
    setBoardId(id);
    const b = boards.find((x) => x.id === id) ?? null;
    const pool = enabledAgents.filter((a) => !b || b.agentIds.includes(a.id));
    if (!pool.some((a) => a.id === agentId)) {
      setAgentId(b?.coordinatorAgentId && pool.some((a) => a.id === b.coordinatorAgentId) ? b.coordinatorAgentId : pool[0]?.id ?? '');
    }
    if (errors.board) setErrors((prev) => ({ ...prev, board: undefined }));
  };

  const submit = async () => {
    if (saving) return;
    const next: typeof errors = {};
    if (!description.trim() && !title.trim()) next.description = '用一两句话说说要做什么';
    if (!workspaceId) next.workspace = '请选择工作区（也可以点「添加工作区」）';
    if (!agentId) next.agent = '没有可用的主控 Agent';
    if (boards.length === 0) next.board = '尚未配置任何看板';
    else if (!boardId) next.board = '请选择归属看板';
    setErrors(next);
    if (Object.keys(next).length > 0) {
      if (next.workspace || next.agent || next.board) setAdvanced(true);
      return;
    }
    setSubmitError(null);
    setSaving(true);
    try {
      const desc = description.trim();
      const res = await api.createTask({
        title: title.trim() || undefined,
        description: desc || undefined,
        agentId,
        workspaceId,
        isolation: canWorktree ? isolation : false,
        boardId: selectedBoard?.id,
        autoFlow: false,
      });
      try {
        window.localStorage.setItem(LAST_WORKSPACE_KEY, workspaceId);
      } catch {
        /* ignore */
      }
      toast.success(res.runId ? '任务已创建，主控开始梳理需求' : '任务已创建');
      onCreated(res.task, res.runId);
      onClose();
    } catch (e) {
      const msg = errMsg(e, '创建任务失败');
      setSubmitError(msg);
      toast.error(msg);
    } finally {
      setSaving(false);
    }
  };

  const noBoard = boards.length === 0;
  const noAgents = enabledAgents.length === 0;
  const noWorkspace = allWorkspaces.length === 0;
  const submitDisabled = noAgents || noWorkspace || noBoard || eligibleAgents.length === 0;

  return (
    <>
      <Modal
        open={open}
        onClose={() => {
          if (!saving) onClose();
        }}
        title="新建任务"
        subtitle="说清要做什么就行，其余交给主控。聊清后先出计划，你确认了才会动手。"
        width={620}
        footer={
          <>
            <Button variant="secondary" onClick={onClose} disabled={saving}>
              取消
            </Button>
            <Button variant="primary" icon={<Sparkles size={15} />} onClick={() => void submit()} loading={saving} disabled={submitDisabled}>
              创建并开始梳理需求
            </Button>
          </>
        }
      >
        <div className="form-stack ct-minimal">
          <Field label="要做什么" htmlFor="ct-desc" required error={errors.description}>
            <Textarea
              id="ct-desc"
              rows={5}
              value={description}
              data-autofocus
              placeholder="例如：模型页的模型卡片加一个「测试连接」按钮，能显示耗时和失败原因；不要改动已有配置。"
              onChange={(e) => {
                setDescription(e.target.value);
                if (errors.description) setErrors((prev) => ({ ...prev, description: undefined }));
              }}
            />
            <div className="ct-mini-hint">不用写技术方案。说清目标、边界和怎样算完成就够了，主控会追问缺失的信息。</div>
          </Field>

          <div className="ct-primary-row">
            <Field
              label="工作区"
              htmlFor="ct-workspace"
              required
              error={errors.workspace}
              hint={
                selectedWs
                  ? selectedWs.git.isRepo
                    ? `${selectedWs.path} · 当前分支 ${selectedWs.git.currentBranch ?? '—'}`
                    : `${selectedWs.path} · 非 Git 仓库`
                  : '还没有工作区，请点击「添加工作区」'
              }
            >
              <div className="ct-ws-row">
                <Select
                  id="ct-workspace"
                  value={workspaceId}
                  invalid={!!errors.workspace}
                  onChange={(e) => {
                    const id = e.target.value;
                    setWorkspaceId(id);
                    const ws = allWorkspaces.find((w) => w.id === id) ?? null;
                    setIsolation(!!ws && ws.git.canWorktree);
                    if (errors.workspace) setErrors((prev) => ({ ...prev, workspace: undefined }));
                  }}
                >
                  {allWorkspaces.length === 0 && <option value="">暂无工作区</option>}
                  {allWorkspaces.map((ws) => (
                    <option key={ws.id} value={ws.id}>
                      {ws.name} — {ws.path}
                    </option>
                  ))}
                </Select>
                <Button variant="ghost" size="sm" icon={<Plus size={13} />} onClick={() => setWsModalOpen(true)} disabled={saving}>
                  添加
                </Button>
              </div>
            </Field>
          </div>

          {noWorkspace && (
            <div className="callout callout-warn">
              <Info size={14} aria-hidden="true" />
              <div>
                还没有工作区，点上方「添加」选择一个本地代码目录即可。
              </div>
            </div>
          )}
          {noAgents && !agentsLoading && (
            <div className="callout callout-warn">
              <Info size={14} aria-hidden="true" />
              <div>
                还没有启用中的 Agent，无法创建任务。
                <div style={{ marginTop: 8 }}>
                  <Button variant="secondary" size="sm" onClick={() => { onClose(); onGoAgents(); }}>
                    去创建 Agent
                  </Button>
                </div>
              </div>
            </div>
          )}
          {noBoard && (
            <div className="callout callout-warn">
              <Info size={14} aria-hidden="true" />
              <div>尚未配置任何看板，请先前往看板 → 看板设置恢复默认开发流程。</div>
            </div>
          )}
          {!noAgents && !noBoard && eligibleAgents.length === 0 && (
            <div className="callout callout-warn">
              <Info size={14} aria-hidden="true" />
              <div>当前看板没有启用中的参与 Agent，请在看板设置里把主控 Agent 加入该看板。</div>
            </div>
          )}

          <button type="button" className={cx('ct-advanced-toggle', advanced && 'is-open')} onClick={() => setAdvanced((v) => !v)} aria-expanded={advanced}>
            <ChevronDown size={14} aria-hidden="true" />
            高级选项
            <span>标题、看板、主控 Agent、自动流转、独立工作区</span>
          </button>

          {advanced && (
            <div className="ct-advanced-panel">
              <Field label="标题（可选）" htmlFor="ct-title" hint="留空时自动取需求描述的第一行。">
                <Input id="ct-title" value={title} maxLength={160} placeholder="默认取需求首行" onChange={(e) => setTitle(e.target.value)} />
              </Field>

              <div className="form-grid-2">
                <Field label="归属看板" htmlFor="ct-board" required error={errors.board} hint={selectedBoard ? `由「${selectedBoard.name}」的流程编排` : ''}>
                  <Select id="ct-board" value={boardId} invalid={!!errors.board} disabled={boards.length === 0} onChange={(e) => handleBoardChange(e.target.value)}>
                    {boards.length === 0 && <option value="">暂无看板</option>}
                    {boards.map((b) => (
                      <option key={b.id} value={b.id}>
                        {b.name}
                        {b.isDefault ? '（默认）' : ''}
                      </option>
                    ))}
                  </Select>
                </Field>
                <Field
                  label="主控 Agent"
                  htmlFor="ct-agent"
                  required
                  error={errors.agent}
                  hint={
                    selectedBoard?.coordinatorAgentId
                      ? `看板默认主控：${agents.find((a) => a.id === selectedBoard.coordinatorAgentId)?.name ?? '—'}`
                      : '先和你聊需求、再拆计划并推进执行的角色'
                  }
                >
                  <Select id="ct-agent" value={agentId} invalid={!!errors.agent} disabled={eligibleAgents.length === 0} onChange={(e) => { setAgentId(e.target.value); if (errors.agent) setErrors((prev) => ({ ...prev, agent: undefined })); }}>
                    {eligibleAgents.length === 0 && <option value="">没有可用 Agent</option>}
                    {eligibleAgents.map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.icon || '🤖'} {a.name}
                      </option>
                    ))}
                  </Select>
                </Field>
              </div>

              <div className={cx('check-row', autoFlow && 'is-on')}>
                <button
                  type="button"
                  role="checkbox"
                  aria-checked={autoFlow}
                  className={cx('checkbox', autoFlow && 'is-checked')}
                  onClick={() => setAutoFlow((v) => !v)}
                  aria-labelledby="ct-autoflow-label"
                >
                  {autoFlow && <span aria-hidden="true">✓</span>}
                </button>
                <div className="check-row-main">
                  <div className="check-row-title" id="ct-autoflow-label">
                    创建后直接开始生成计划
                  </div>
                  <div className="check-row-hint">关闭（默认）：先在对话里把需求聊清楚，由你点「开始开发」；开启：创建后主控立刻拆解计划，但计划仍需你批准（除非设置里开了自动批准）。</div>
                </div>
              </div>

              <div className="check-row">
                <button
                  type="button"
                  role="checkbox"
                  aria-checked={canWorktree && isolation}
                  disabled={!canWorktree}
                  className={cx('checkbox', canWorktree && isolation && 'is-checked')}
                  onClick={() => setIsolation((v) => !v)}
                  aria-labelledby="ct-isolation-label"
                >
                  {canWorktree && isolation && <span aria-hidden="true">✓</span>}
                </button>
                <div className="check-row-main">
                  <div className="check-row-title" id="ct-isolation-label">
                    <GitBranch size={14} aria-hidden="true" /> 在独立 worktree 里开发（推荐）
                  </div>
                  <div className="check-row-hint">
                    {!selectedWs
                      ? '请先选择工作区'
                      : !selectedWs.git.canWorktree
                        ? '该工作区不是 Git 仓库或尚无提交，只能在原目录直接执行。'
                        : `基于 ${selectedWs.baseBranch || selectedWs.git.effectiveBaseBranch || '当前分支'} 创建隔离分支；你的工作目录在你验收前不会被改动。`}
                  </div>
                </div>
              </div>
            </div>
          )}

          {submitError && (
            <div className="inline-error" role="alert">
              {submitError}
            </div>
          )}
        </div>
      </Modal>

      <WorkspaceModal
        open={wsModalOpen}
        onClose={() => setWsModalOpen(false)}
        onCreated={(ws) => {
          setExtraWorkspaces((prev) => [...prev.filter((w) => w.id !== ws.id), ws]);
          setWorkspaceId(ws.id);
          setIsolation(ws.git.canWorktree);
          if (errors.workspace) setErrors((prev) => ({ ...prev, workspace: undefined }));
        }}
      />
    </>
  );
}
