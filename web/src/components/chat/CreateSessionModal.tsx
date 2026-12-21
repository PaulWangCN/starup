import { useEffect, useMemo, useState } from 'react';
import { Check, FolderOpen, GitBranch, Info, Plus } from 'lucide-react';
import { api, errMsg } from '../../api';
import type { Agent, Session, Workspace } from '../../types';
import { FsPicker } from '../FsPicker';
import { useToast } from '../ToastProvider';
import { Button, Field, Input, Modal, Select } from '../ui';
import { cx } from '../../lib/cx';
import { basename } from '../../lib/format';

export interface CreateSessionModalProps {
  open: boolean;
  workspaces: Workspace[];
  agents: Agent[];
  agentsLoading?: boolean;
  initialAgentId?: string | null;
  onClose: () => void;
  onCreated: (session: Session) => void;
  onWorkspaceAdded: (workspace: Workspace) => void;
  onGoAgents: () => void;
}

/** 新建对话：选择工作区与启用中的 Agent；可在无工作区时直接输入绝对路径创建 */
export function CreateSessionModal({
  open,
  workspaces,
  agents,
  agentsLoading,
  initialAgentId,
  onClose,
  onCreated,
  onWorkspaceAdded,
  onGoAgents,
}: CreateSessionModalProps) {
  const toast = useToast();
  const enabledAgents = useMemo(() => agents.filter((a) => a.enabled), [agents]);

  const [workspaceId, setWorkspaceId] = useState('');
  const [agentId, setAgentId] = useState('');
  const [title, setTitle] = useState('');
  const [isolation, setIsolation] = useState(true);
  const [errors, setErrors] = useState<{ workspace?: string; agent?: string }>({});
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  // 内联添加工作区
  const [showAdd, setShowAdd] = useState(false);
  const [wsPath, setWsPath] = useState('');
  const [wsName, setWsName] = useState('');
  const [wsBase, setWsBase] = useState('');
  const [wsError, setWsError] = useState<string | null>(null);
  const [wsSaving, setWsSaving] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);

  const selectedWs = workspaces.find((w) => w.id === workspaceId) ?? null;
  const canWorktree = !!selectedWs && selectedWs.git.canWorktree;

  useEffect(() => {
    if (!open) return;
    const initialWs = workspaces.find((w) => w.isDefault) ?? workspaces[0];
    setWorkspaceId(initialWs?.id ?? '');
    setIsolation(!!initialWs?.git.canWorktree);
    setAgentId(
      initialAgentId && enabledAgents.some((a) => a.id === initialAgentId)
        ? initialAgentId
        : enabledAgents[0]?.id ?? '',
    );
    setTitle('');
    setErrors({});
    setSubmitError(null);
    setSaving(false);
    setShowAdd(workspaces.length === 0);
    setWsPath('');
    setWsName('');
    setWsBase('');
    setWsError(null);
    setWsSaving(false);
    setPickerOpen(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const onWorkspaceChange = (nextId: string) => {
    setWorkspaceId(nextId);
    const ws = workspaces.find((w) => w.id === nextId) ?? null;
    const can = !!ws && ws.git.canWorktree;
    setIsolation(can);
    if (errors.workspace) setErrors((prev) => ({ ...prev, workspace: undefined }));
  };

  const addWorkspace = async () => {
    if (wsSaving) return;
    const p = wsPath.trim();
    if (!p) {
      setWsError('请输入或选择工作区的绝对路径');
      return;
    }
    setWsError(null);
    setWsSaving(true);
    try {
      const res = await api.createWorkspace({
        name: wsName.trim() || undefined,
        path: p,
        baseBranch: wsBase.trim() || undefined,
      });
      const ws = res.workspace;
      onWorkspaceAdded(ws);
      setWorkspaceId(ws.id);
      setIsolation(ws.git.canWorktree);
      setShowAdd(false);
      setWsPath('');
      setWsName('');
      setWsBase('');
      toast.success(`已添加工作区「${ws.name}」`);
    } catch (e) {
      const msg = errMsg(e, '添加工作区失败');
      setWsError(msg);
      toast.error(msg);
    } finally {
      setWsSaving(false);
    }
  };

  const submit = async () => {
    if (saving) return;
    const next: typeof errors = {};
    if (!workspaceId) next.workspace = '请选择一个工作区（或先添加工作区）';
    if (!agentId) next.agent = '请选择一个可用的 Agent';
    setErrors(next);
    if (next.workspace || next.agent) return;
    setSubmitError(null);
    setSaving(true);
    try {
      const res = await api.createSession({
        workspaceId,
        agentId,
        title: title.trim() || undefined,
        isolation: canWorktree ? isolation : false,
      });
      toast.success('已创建对话');
      onCreated(res.session);
      onClose();
    } catch (e) {
      const msg = errMsg(e, '创建对话失败');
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
    <>
      <Modal
        open={open}
        onClose={() => {
          if (!saving) onClose();
        }}
        title="新建对话"
          subtitle="消息才会驱动 Agent 执行 · 自主执行，敏感动作按自主权策略先问你"
        width={560}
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
              创建对话
            </Button>
          </>
        }
      >
        <div className="form-stack">
          <Field
            label="工作区"
            htmlFor="cs-workspace"
            required
            error={errors.workspace}
            hint={
              selectedWs
                ? `${selectedWs.path}${selectedWs.git.isRepo ? ` · 当前分支 ${selectedWs.git.currentBranch ?? '—'}` : ' · 非 Git 仓库'}`
                : '工作区只用于分类与选定执行目录；未指定时归入默认工作区'
            }
            extra={
              workspaces.length > 0 ? (
                <button type="button" className="link-btn" onClick={() => setShowAdd((v) => !v)}>
                  {showAdd ? '收起添加' : (
                    <>
                      <Plus size={12} aria-hidden="true" /> 添加工作区
                    </>
                  )}
                </button>
              ) : undefined
            }
          >
            {workspaces.length > 0 ? (
              <Select id="cs-workspace" value={workspaceId} invalid={!!errors.workspace} onChange={(e) => onWorkspaceChange(e.target.value)}>
                {workspaces.map((ws) => (
                  <option key={ws.id} value={ws.id}>
                    {ws.name}
                    {ws.isDefault ? '（当前默认）' : ''} — {ws.path}
                  </option>
                ))}
              </Select>
            ) : (
              <div className="select-empty-hint">还没有工作区，请在下方直接添加一个目录。</div>
            )}
          </Field>

          {showAdd && (
            <div className="inline-card">
              <div className="inline-card-title">
                {workspaces.length > 0 ? '添加工作区' : '添加第一个工作区'}
              </div>
              <div className="form-stack form-stack-sm">
                <Field label="目录路径" htmlFor="cs-ws-path" required error={wsError ?? undefined}>
                  <div className="input-with-btn">
                    <Input
                      id="cs-ws-path"
                      mono
                      spellCheck={false}
                      value={wsPath}
                      placeholder="绝对路径，例如 D:\workspace\my-project"
                      invalid={!!wsError}
                      onChange={(e) => {
                        setWsPath(e.target.value);
                        if (wsError) setWsError(null);
                      }}
                    />
                    <Button variant="secondary" icon={<FolderOpen size={14} />} onClick={() => setPickerOpen(true)}>
                      浏览…
                    </Button>
                  </div>
                </Field>
                <div className="form-grid-2">
                  <Field label="名称（可选）" htmlFor="cs-ws-name">
                    <Input
                      id="cs-ws-name"
                      value={wsName}
                      placeholder={`默认使用 ${basename(wsPath) || '目录名'}`}
                      onChange={(e) => setWsName(e.target.value)}
                    />
                  </Field>
                  <Field label="基线分支（可选）" htmlFor="cs-ws-base">
                    <Input
                      id="cs-ws-base"
                      mono
                      spellCheck={false}
                      value={wsBase}
                      placeholder="默认使用当前分支"
                      onChange={(e) => setWsBase(e.target.value)}
                    />
                  </Field>
                </div>
                <div className="inline-card-actions">
                  <Button variant="secondary" size="sm" onClick={() => void addWorkspace()} loading={wsSaving}>
                    添加并选择
                  </Button>
                </div>
              </div>
            </div>
          )}

          <Field
            label="Agent"
            htmlFor="cs-agent"
            required
            error={errors.agent}
            hint={enabledAgents.length > 0 ? `启用中的 Agent 共 ${enabledAgents.length} 个` : undefined}
          >
            {agentsLoading && enabledAgents.length === 0 ? (
              <div className="select-empty-hint">正在加载 Agent…</div>
            ) : enabledAgents.length > 0 ? (
              <Select
                id="cs-agent"
                value={agentId}
                invalid={!!errors.agent}
                onChange={(e) => {
                  setAgentId(e.target.value);
                  if (errors.agent) setErrors((prev) => ({ ...prev, agent: undefined }));
                }}
              >
                {enabledAgents.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.icon || '🤖'} {a.name}
                    {a.description ? ` — ${a.description}` : ''}
                  </option>
                ))}
              </Select>
            ) : (
              <div className="callout callout-warn">
                <Info size={14} aria-hidden="true" />
                <div>
                  还没有启用中的 Agent。请先到 Agent 页创建或启用一个角色。
                  <div style={{ marginTop: 8 }}>
                    <Button variant="secondary" size="sm" onClick={goAgents}>
                      去创建 Agent
                    </Button>
                  </div>
                </div>
              </div>
            )}
          </Field>

          <Field label="标题（可选）" htmlFor="cs-title" hint="留空将根据首条消息自动生成标题">
            <Input
              id="cs-title"
              value={title}
              placeholder="例如：排查登录接口超时"
              maxLength={120}
              onChange={(e) => setTitle(e.target.value)}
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
              aria-labelledby="cs-isolation-label"
            >
              {canWorktree && isolation && <Check size={13} strokeWidth={3} aria-hidden="true" />}
            </button>
            <div className="check-row-main">
              <div className="check-row-title" id="cs-isolation-label">
                <GitBranch size={14} aria-hidden="true" /> 自动创建独立 worktree
              </div>
              <div className="check-row-hint">
                {!selectedWs
                  ? '请先选择工作区'
                  : !selectedWs.git.canWorktree
                    ? '该工作区不是 Git 仓库或尚无提交，只能直接运行（在所选目录中原地执行）。'
                    : `将基于 ${selectedWs.baseBranch || selectedWs.git.effectiveBaseBranch || '当前分支'} 创建隔离分支与 worktree，不污染主工作区；完成后可在上下文面板合并回基线并清理。`}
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

      <FsPicker
        open={pickerOpen}
        title="选择工作区目录"
        initialPath={wsPath.trim()}
        onClose={() => setPickerOpen(false)}
        onSelect={(p) => {
          setWsPath(p);
          setWsError(null);
          setPickerOpen(false);
        }}
      />
    </>
  );
}
