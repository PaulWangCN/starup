import { useEffect, useMemo, useState } from 'react';
import { Check, GitBranch, Info, Plus, Workflow as WorkflowIcon } from 'lucide-react';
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
  /** 为 true 时锁定归属看板（从某个具体看板新建任务） */
  lockBoard?: boolean;
  onClose: () => void;
  onCreated: (task: Session, runId: string | null) => void;
  onGoAgents: () => void;
}

/** 新建看板任务：描述非空时创建后立即作为首条消息发送并开始执行；开启自动流转时由总控 Agent 编排推进 */
export function CreateTaskModal({
  open,
  workspaces,
  agents,
  agentsLoading,
  boards,
  initialBoardId,
  lockBoard,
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
  const [errors, setErrors] = useState<{ title?: string; workspace?: string; agent?: string; board?: string }>({});
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [wsModalOpen, setWsModalOpen] = useState(false);

  const selectedWs = allWorkspaces.find((w) => w.id === workspaceId) ?? null;
  const canWorktree = !!selectedWs && selectedWs.git.canWorktree;

  const selectedBoard = useMemo(() => boards.find((b) => b.id === boardId) ?? null, [boards, boardId]);

  /** 启用中、且属于当前所选看板参与列表的 Agent（后端会拒绝不属于该看板的 Agent） */
  const eligibleAgents = useMemo(
    () => enabledAgents.filter((a) => !selectedBoard || selectedBoard.agentIds.includes(a.id)),
    [enabledAgents, selectedBoard],
  );

  useEffect(() => {
    if (!open) return;
    setTitle('');
    setDescription('');
    const firstWs = allWorkspaces[0] ?? null;
    setWorkspaceId(firstWs?.id ?? '');
    setIsolation(!!firstWs && firstWs.git.canWorktree);
    const board = boards.find((b) => b.id === initialBoardId) ?? boards.find((b) => b.isDefault) ?? boards[0] ?? null;
    setBoardId(board?.id ?? '');
    setAutoFlow(!!board?.autoFlow);
    const firstAgent =
      enabledAgents.find((a) => !board || board.agentIds.includes(a.id)) ?? null;
    setAgentId(firstAgent?.id ?? '');
    setErrors({});
    setSubmitError(null);
    setSaving(false);
    setWsModalOpen(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const pickAgentForBoard = (nextBoard: Board | null, preferred?: string): string => {
    const pool = enabledAgents.filter((a) => !nextBoard || nextBoard.agentIds.includes(a.id));
    if (preferred && pool.some((a) => a.id === preferred)) return preferred;
    return pool[0]?.id ?? '';
  };

  const handleBoardChange = (id: string) => {
    setBoardId(id);
    const b = boards.find((x) => x.id === id) ?? null;
    setAutoFlow(!!b?.autoFlow);
    setAgentId((prev) => pickAgentForBoard(b, prev));
    if (errors.board) setErrors((prev) => ({ ...prev, board: undefined }));
  };

  const submit = async () => {
    if (saving) return;
    const next: typeof errors = {};
    if (!title.trim()) next.title = '请输入任务标题';
    if (!workspaceId) next.workspace = '请选择工作区';
    if (!agentId) next.agent = '请选择 Agent';
    if (boards.length === 0) next.board = '尚未配置任何看板，请先前往看板页创建看板';
    else if (!boardId) next.board = '请选择归属看板';
    setErrors(next);
    if (next.title || next.workspace || next.agent || next.board) return;
    setSubmitError(null);
    setSaving(true);
    try {
      const desc = description.trim();
      const res = await api.createTask({
        title: title.trim(),
        description: desc || undefined,
        agentId,
        workspaceId,
        isolation: canWorktree ? isolation : false,
        boardId: selectedBoard?.id,
        autoFlow: selectedBoard ? autoFlow : undefined,
      });
      toast.success(
        res.task.autoFlow
          ? '任务已创建，自动流转已启动'
          : res.runId
            ? '任务已创建，Agent 开始执行'
            : '任务已创建',
      );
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

  const goAgents = () => {
    onClose();
    onGoAgents();
  };

  const boardFlowText = selectedBoard
    ? selectedBoard.stages.map((s) => `${s.autoAdvance ? '' : '⏸ '}${s.name}`).join(' → ')
    : '';
  const gateStages = selectedBoard
    ? selectedBoard.stages.filter(
        (s) => s.kind !== 'done' && s.kind !== 'cancelled' && s.autoAdvance === false,
      )
    : [];
  const coordinatorName = selectedBoard?.coordinatorAgentId
    ? agents.find((a) => a.id === selectedBoard.coordinatorAgentId)?.name ?? null
    : null;

  const noBoard = boards.length === 0;
  const submitDisabled = enabledAgents.length === 0 || allWorkspaces.length === 0 || noBoard || eligibleAgents.length === 0;

  return (
    <>
      <Modal
        open={open}
        onClose={() => {
          if (!saving) onClose();
        }}
        title="新建任务"
        subtitle="任务归属于某个看板 · 由看板阶段驱动流转 · 消息驱动会话执行"
        width={600}
        footer={
          <>
            <Button variant="secondary" onClick={onClose} disabled={saving}>
              取消
            </Button>
            <Button
              variant="primary"
              icon={autoFlow ? <WorkflowIcon size={15} /> : <Plus size={15} />}
              onClick={() => void submit()}
              loading={saving}
              disabled={submitDisabled}
            >
              {autoFlow ? '创建并自动流转' : '创建任务'}
            </Button>
          </>
        }
      >
        <div className="form-stack">
          <Field label="标题" htmlFor="ct-title" required error={errors.title}>
            <Input
              id="ct-title"
              value={title}
              maxLength={160}
              placeholder="例如：为模型页增加连接测试按钮"
              invalid={!!errors.title}
              data-autofocus
              onChange={(e) => {
                setTitle(e.target.value);
                if (errors.title) setErrors((prev) => ({ ...prev, title: undefined }));
              }}
            />
          </Field>

          <div className="form-grid-2">
            <Field
              label="工作区"
              htmlFor="ct-workspace"
              required
              error={errors.workspace}
              extra={
                <button
                  type="button"
                  className="link-btn ct-add-ws"
                  onClick={() => setWsModalOpen(true)}
                  disabled={saving}
                >
                  <Plus size={12} aria-hidden="true" /> 添加工作区
                </button>
              }
              hint={
                selectedWs
                  ? selectedWs.git.isRepo
                    ? `当前分支 ${selectedWs.git.currentBranch ?? '—'}`
                    : '非 Git 仓库'
                  : '还没有工作区，请点击「添加工作区」'
              }
            >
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
            </Field>

            <Field
              label="Agent"
              htmlFor="ct-agent"
              required
              error={errors.agent}
              hint={
                selectedBoard
                  ? `仅显示看板「${selectedBoard.name}」参与且启用中的 Agent（${eligibleAgents.length}）`
                  : `仅列出启用中的 Agent（${eligibleAgents.length}）`
              }
            >
              <Select
                id="ct-agent"
                value={agentId}
                invalid={!!errors.agent}
                disabled={eligibleAgents.length === 0}
                onChange={(e) => {
                  setAgentId(e.target.value);
                  if (errors.agent) setErrors((prev) => ({ ...prev, agent: undefined }));
                }}
              >
                {eligibleAgents.length === 0 && <option value="">没有可用 Agent</option>}
                {eligibleAgents.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.icon || '🤖'} {a.name}
                  </option>
                ))}
              </Select>
            </Field>
          </div>

          <Field
            label="归属看板"
            htmlFor="ct-board"
            required
            error={errors.board}
            hint={
              selectedBoard ? (
                <span className="ct-board-hint">
                  <span className="ct-board-flow-line">
                    阶段流程：<span className="ct-board-flow">{boardFlowText}</span>
                  </span>
                  <span className="ct-board-meta">
                    总控：{coordinatorName ?? '随看板配置'} · 预算 ≤ {selectedBoard.maxSteps} 步 / 每步 ≤{' '}
                    {selectedBoard.maxAttempts} 次尝试 / 总计 ≤ {selectedBoard.maxRuns} 次调用
                    {gateStages.length > 0
                      ? ` · 人工确认门：${gateStages.map((s) => s.name).join('、')}`
                      : ''}
                  </span>
                </span>
              ) : (
                '选择任务归属的看板；任务会从该看板的第一个阶段开始'
              )
            }
          >
            <Select
              id="ct-board"
              value={boardId}
              invalid={!!errors.board}
              disabled={boards.length === 0 || (!!lockBoard && boards.length <= 1)}
              onChange={(e) => handleBoardChange(e.target.value)}
            >
              {boards.length === 0 && <option value="">暂无看板</option>}
              {boards.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.icon || '🧭'} {b.name}
                  {b.isDefault ? '（默认）' : ''} · {b.stages.length} 个阶段
                </option>
              ))}
            </Select>
          </Field>

          {lockBoard && boards.length > 1 && (
            <div className="ct-lock-note">
              <Info size={13} aria-hidden="true" /> 归属看板已锁定为当前看板；如需创建到其他看板，请先切换到对应看板后再新建。
            </div>
          )}

          <div className={cx('check-row', 'ct-autoflow-row', autoFlow && 'is-on')}>
            <button
              type="button"
              role="checkbox"
              aria-checked={autoFlow}
              className={cx('checkbox', autoFlow && 'is-checked')}
              disabled={selectedBoard ? !selectedBoard.autoFlow && eligibleAgents.length === 0 : true}
              onClick={() => setAutoFlow((v) => !v)}
              aria-labelledby="ct-autoflow-label"
              aria-describedby="ct-autoflow-hint"
            >
              {autoFlow && <Check size={13} strokeWidth={3} aria-hidden="true" />}
            </button>
            <div className="check-row-main">
              <div className="check-row-title" id="ct-autoflow-label">
                <WorkflowIcon size={14} aria-hidden="true" /> 开启自动流转
                <span className={cx('ct-autoflow-flag', autoFlow && 'is-on')}>{autoFlow ? '已开启' : '未开启'}</span>
                {selectedBoard && (
                  <span className="ct-autoflow-default">看板默认：{selectedBoard.autoFlow ? '开启' : '关闭'}</span>
                )}
              </div>
              <div className="check-row-hint" id="ct-autoflow-hint">
                {autoFlow
                  ? `创建后立即启动编排：总控 Agent${coordinatorName ? `（${coordinatorName}）` : ''}拆解计划与步骤依赖，按阶段自动推进规划、执行${
                      selectedBoard?.stages.some((s) => s.kind === 'review') ? '、验收' : ''
                    }${
                      selectedBoard?.stages.some((s) => s.kind === 'testing') ? '、测试' : ''
                    }；到达人工确认门${gateStages.length > 0 ? `（${gateStages.map((s) => s.name).join('、')}）` : ''}或预算上限时自动暂停，等待你确认或继续。`
                  : '关闭时仅作为普通任务会话：由你在对话中发消息驱动 Agent，阶段由拖拽或状态下拉人工调整；你也可以稍后在任务抽屉中开启自动流转。'}
              </div>
            </div>
          </div>

          <Field
            label="任务描述"
            htmlFor="ct-desc"
            hint={
              autoFlow
                ? '建议填写目标与验收标准：会自动作为首条用户消息保存，并交给总控 Agent 作为拆解计划的依据；留空也可启动流程。'
                : '会立即发送给 Agent 作为首条消息并开始执行；留空则先创建空会话，稍后再在抽屉里对话。'
            }
          >
            <Textarea
              id="ct-desc"
              rows={5}
              value={description}
              placeholder="描述目标、验收标准或需要修改的文件…"
              onChange={(e) => setDescription(e.target.value)}
            />
          </Field>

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
              {canWorktree && isolation && <Check size={13} strokeWidth={3} aria-hidden="true" />}
            </button>
            <div className="check-row-main">
              <div className="check-row-title" id="ct-isolation-label">
                <GitBranch size={14} aria-hidden="true" /> 自动创建独立 worktree
              </div>
              <div className="check-row-hint">
                {!selectedWs
                  ? '请先选择工作区'
                  : !selectedWs.git.canWorktree
                    ? '该工作区不是 Git 仓库或尚无提交，只能直接运行（在所选目录中原地执行）。'
                    : `将基于 ${selectedWs.baseBranch || selectedWs.git.effectiveBaseBranch || '当前分支'} 创建隔离分支与 worktree；完成后可从任务抽屉合并回基线并清理。`}
              </div>
            </div>
          </div>

          {noBoard && (
            <div className="callout callout-warn">
              <Info size={14} aria-hidden="true" />
              <div>
                尚未配置任何看板，无法创建任务。请先前往看板页的「管理看板」创建看板并配置阶段与参与的 Agent。
              </div>
            </div>
          )}

          {!noBoard && !agentsLoading && enabledAgents.length === 0 && (
            <div className="callout callout-warn">
              <Info size={14} aria-hidden="true" />
              <div>
                还没有启用中的 Agent，无法创建任务。
                <div style={{ marginTop: 8 }}>
                  <Button variant="secondary" size="sm" onClick={goAgents}>
                    去创建 Agent
                  </Button>
                </div>
              </div>
            </div>
          )}

          {!noBoard && enabledAgents.length > 0 && selectedBoard && eligibleAgents.length === 0 && (
            <div className="callout callout-warn">
              <Info size={14} aria-hidden="true" />
              <div>
                看板「{selectedBoard.name}」的参与 Agent 中没有启用中的 Agent。请在看板页点击「管理看板」，把启用中的 Agent
                加入该看板后重试。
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
