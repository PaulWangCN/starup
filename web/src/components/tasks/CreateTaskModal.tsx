import { useEffect, useMemo, useState } from 'react';
import { Check, GitBranch, Info, Plus } from 'lucide-react';
import { api, errMsg } from '../../api';
import type { Agent, Session, Workspace } from '../../types';
import { useToast } from '../ToastProvider';
import { Button, Field, Input, Modal, Select, Textarea } from '../ui';
import { cx } from '../../lib/cx';

export interface CreateTaskModalProps {
  open: boolean;
  workspaces: Workspace[];
  agents: Agent[];
  agentsLoading?: boolean;
  onClose: () => void;
  onCreated: (task: Session, runId: string | null) => void;
  onGoAgents: () => void;
}

/** 新建看板任务：描述非空时创建后立即作为首条消息发送并开始执行 */
export function CreateTaskModal({
  open,
  workspaces,
  agents,
  agentsLoading,
  onClose,
  onCreated,
  onGoAgents,
}: CreateTaskModalProps) {
  const toast = useToast();
  const enabledAgents = useMemo(() => agents.filter((a) => a.enabled), [agents]);

  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [workspaceId, setWorkspaceId] = useState('');
  const [agentId, setAgentId] = useState('');
  const [isolation, setIsolation] = useState(true);
  const [errors, setErrors] = useState<{ title?: string; workspace?: string; agent?: string }>({});
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const selectedWs = workspaces.find((w) => w.id === workspaceId) ?? null;
  const canWorktree = !!selectedWs && selectedWs.git.canWorktree;

  useEffect(() => {
    if (!open) return;
    setTitle('');
    setDescription('');
    const first = workspaces[0] ?? null;
    setWorkspaceId(first?.id ?? '');
    setIsolation(!!first && first.git.canWorktree);
    setAgentId(enabledAgents[0]?.id ?? '');
    setErrors({});
    setSubmitError(null);
    setSaving(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const submit = async () => {
    if (saving) return;
    const next: typeof errors = {};
    if (!title.trim()) next.title = '请输入任务标题';
    if (!workspaceId) next.workspace = '请选择工作区';
    if (!agentId) next.agent = '请选择 Agent';
    setErrors(next);
    if (next.title || next.workspace || next.agent) return;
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
      });
      toast.success(res.runId ? '任务已创建，Agent 开始执行' : '任务已创建');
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

  return (
    <Modal
      open={open}
      onClose={() => {
        if (!saving) onClose();
      }}
      title="新建任务"
      subtitle="任务即工作区中的会话 · 状态为人工标签 · 消息驱动执行"
      width={580}
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={saving}>
            取消
          </Button>
          <Button
            variant="primary"
            icon={<Plus size={15} />}
            onClick={() => void submit()}
            loading={saving}
            disabled={enabledAgents.length === 0 || workspaces.length === 0}
          >
            创建任务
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
            hint={selectedWs ? (selectedWs.git.isRepo ? `当前分支 ${selectedWs.git.currentBranch ?? '—'}` : '非 Git 仓库') : undefined}
          >
            <Select
              id="ct-workspace"
              value={workspaceId}
              invalid={!!errors.workspace}
              onChange={(e) => {
                const id = e.target.value;
                setWorkspaceId(id);
                const ws = workspaces.find((w) => w.id === id) ?? null;
                setIsolation(!!ws && ws.git.canWorktree);
                if (errors.workspace) setErrors((prev) => ({ ...prev, workspace: undefined }));
              }}
            >
              {workspaces.length === 0 && <option value="">暂无工作区</option>}
              {workspaces.map((ws) => (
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
            hint={enabledAgents.length > 0 ? `仅列出启用中的 Agent（${enabledAgents.length}）` : undefined}
          >
            <Select
              id="ct-agent"
              value={agentId}
              invalid={!!errors.agent}
              disabled={enabledAgents.length === 0}
              onChange={(e) => {
                setAgentId(e.target.value);
                if (errors.agent) setErrors((prev) => ({ ...prev, agent: undefined }));
              }}
            >
              {enabledAgents.length === 0 && <option value="">没有可用 Agent</option>}
              {enabledAgents.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.icon || '🤖'} {a.name}
                </option>
              ))}
            </Select>
          </Field>
        </div>

        {enabledAgents.length === 0 && !agentsLoading && (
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

        <Field
          label="任务描述"
          htmlFor="ct-desc"
          hint="会立即发送给 Agent 作为首条消息并开始执行；留空则先创建空会话，稍后再在抽屉里对话。"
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

        {submitError && (
          <div className="inline-error" role="alert">
            {submitError}
          </div>
        )}
      </div>
    </Modal>
  );
}
