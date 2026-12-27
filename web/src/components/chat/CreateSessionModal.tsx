import { useEffect, useMemo, useState } from 'react';
import { Check, FolderOpen, GitBranch, Info, Plus } from 'lucide-react';
import { api, errMsg } from '../../api';
import type { Agent, Session, Workspace } from '../../types';
import { FsPicker } from '../FsPicker';
import { useToast } from '../ToastProvider';
import { Button, Field, Input, Modal, Select } from '../ui';
import { AgentTile } from '../AgentTile';
import { cx } from '../../lib/cx';
import { basename } from '../../lib/format';
import {
  EMPTY_SESSION_SELECTION,
  isAssistantAgent,
  resolveSessionSelection,
  type SessionSelection,
} from '../../lib/sessionDefaults';

export interface CreateSessionModalProps {
  open: boolean;
  workspaces: Workspace[];
  agents: Agent[];
  /** 工作区列表是否仍在首次加载（加载中不显示「没有工作区」，也不允许提交） */
  workspacesLoading?: boolean;
  agentsLoading?: boolean;
  initialAgentId?: string | null;
  onClose: () => void;
  onCreated: (session: Session) => void;
  onWorkspaceAdded: (workspace: Workspace) => void;
  onGoAgents: () => void;
}

/** 新建对话：选择工作区，Agent 默认由总控助手处理（可改选其他长期 Agent）；可在无工作区时直接输入绝对路径创建 */
export function CreateSessionModal({
  open,
  workspaces,
  agents,
  workspacesLoading,
  agentsLoading,
  initialAgentId,
  onClose,
  onCreated,
  onWorkspaceAdded,
  onGoAgents,
}: CreateSessionModalProps) {
  const toast = useToast();
  const enabledAgents = useMemo(() => agents.filter((a) => a.enabled), [agents]);
  // 下拉里总控助手排在最前，用户自建 Agent 在后
  const orderedAgents = useMemo(
    () => [...enabledAgents].sort((a, b) => Number(isAssistantAgent(b)) - Number(isAssistantAgent(a))),
    [enabledAgents],
  );
  const onlyAgent = enabledAgents.length === 1 ? enabledAgents[0] : null;

  const [selection, setSelection] = useState<SessionSelection>(EMPTY_SESSION_SELECTION);
  const { workspaceId, agentId } = selection;
  const [title, setTitle] = useState('');
  const [isolation, setIsolation] = useState(true);
  const [errors, setErrors] = useState<{ workspace?: string; agent?: string }>({});
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  // 内联添加工作区（null = 跟随自动规则：列表加载完成且没有任何工作区时自动展开）
  const [showAddManual, setShowAddManual] = useState<boolean | null>(null);
  const [wsPath, setWsPath] = useState('');
  const [wsName, setWsName] = useState('');
  const [wsBase, setWsBase] = useState('');
  const [wsError, setWsError] = useState<string | null>(null);
  const [wsSaving, setWsSaving] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);

  const selectedWs = workspaces.find((w) => w.id === workspaceId) ?? null;
  const canWorktree = !!selectedWs && selectedWs.git.canWorktree;

  // 列表尚在首次加载：数量为 0 不代表「未配置」，加载中不误报、不允许提交
  const workspacesPending = !!workspacesLoading && workspaces.length === 0;
  const agentsPending = !!agentsLoading && enabledAgents.length === 0;
  const loading = workspacesPending || agentsPending;
  const showAdd = showAddManual ?? (!workspacesPending && workspaces.length === 0);

  // 打开弹窗时重置表单，并按此刻已加载的数据初始化选中项；列表晚到时由下面的 effect 补全
  useEffect(() => {
    if (!open) return;
    const initial = resolveSessionSelection(EMPTY_SESSION_SELECTION, { workspaces, agents, initialAgentId });
    setSelection(initial);
    setIsolation(!!workspaces.find((w) => w.id === initial.workspaceId)?.git.canWorktree);
    setTitle('');
    setErrors({});
    setSubmitError(null);
    setSaving(false);
    setShowAddManual(null);
    setWsPath('');
    setWsName('');
    setWsBase('');
    setWsError(null);
    setWsSaving(false);
    setPickerOpen(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  // 工作区 / Agent 列表迟到或刷新：只补空缺或已失效的项，用户手动选择保持不变
  useEffect(() => {
    if (!open) return;
    setSelection((prev) => resolveSessionSelection(prev, { workspaces, agents, initialAgentId }));
  }, [open, workspaces, agents, initialAgentId]);

  // 选中项被迟到数据补全后，清掉可能残留的「请选择…」校验提示
  useEffect(() => {
    if (!open) return;
    setErrors((prev) => {
      if (!prev.workspace && !prev.agent) return prev;
      const workspaceOk = !!workspaceId && workspaces.some((w) => w.id === workspaceId);
      const agentOk = !!agentId && enabledAgents.some((a) => a.id === agentId);
      const next = {
        workspace: prev.workspace && !workspaceOk ? prev.workspace : undefined,
        agent: prev.agent && !agentOk ? prev.agent : undefined,
      };
      return next.workspace === prev.workspace && next.agent === prev.agent ? prev : next;
    });
  }, [open, workspaceId, agentId, workspaces, enabledAgents]);

  // 工作区变化（打开、数据补全或手动切换）时同步 worktree 默认勾选；
  // 只依赖选中项与是否可 worktree，列表刷新不会覆盖用户手动改过的勾选。
  useEffect(() => {
    if (!open) return;
    setIsolation(canWorktree);
  }, [open, workspaceId, canWorktree]);

  const onWorkspaceChange = (nextId: string) => {
    setSelection((prev) => ({ ...prev, workspaceId: nextId }));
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
      setSelection((prev) => ({ ...prev, workspaceId: ws.id }));
      setIsolation(ws.git.canWorktree);
      setShowAddManual(false);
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
    // 列表还在加载时直接忽略：避免在默认项尚未补全的瞬间误报「请选择工作区 / Agent」
    if (saving || loading) return;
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
        subtitle="默认由总控助手处理，可指定其他长期 Agent · 敏感动作按自主权策略先询问"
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
              loading={saving || loading}
              disabled={!workspaceId || !agentId || enabledAgents.length === 0 || workspaces.length === 0}
            >
              {loading ? '正在加载…' : '创建对话'}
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
                <button type="button" className="link-btn" onClick={() => setShowAddManual(!showAdd)}>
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
            ) : workspacesPending ? (
              <div className="select-empty-hint" role="status">
                正在加载工作区…
              </div>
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
            error={errors.agent}
            hint={
              enabledAgents.length > 1
                ? '默认由总控助手处理，可指定其他长期 Agent'
                : onlyAgent
                  ? isAssistantAgent(onlyAgent)
                    ? '默认由总控助手处理'
                    : '当前只有一个启用的 Agent，已自动选中'
                  : undefined
            }
          >
            {agentsPending ? (
              <div className="select-empty-hint">正在加载 Agent…</div>
            ) : enabledAgents.length > 1 ? (
              <Select
                id="cs-agent"
                value={agentId}
                invalid={!!errors.agent}
                onChange={(e) => {
                  setSelection((prev) => ({ ...prev, agentId: e.target.value }));
                  if (errors.agent) setErrors((prev) => ({ ...prev, agent: undefined }));
                }}
              >
                {orderedAgents.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.icon || '🤖'} {a.name}
                    {isAssistantAgent(a) ? '（默认 · 总控）' : ''}
                    {a.description ? ` — ${a.description}` : ''}
                  </option>
                ))}
              </Select>
            ) : onlyAgent ? (
              <div className="cs-agent-fixed">
                <AgentTile icon={onlyAgent.icon} color={onlyAgent.color} size="sm" />
                <div className="cs-agent-fixed-main">
                  <div className="cs-agent-fixed-name">
                    {onlyAgent.name}
                    {isAssistantAgent(onlyAgent) && <span className="cs-agent-default-tag">总控 · 默认</span>}
                  </div>
                  {onlyAgent.description && <div className="cs-agent-fixed-desc">{onlyAgent.description}</div>}
                </div>
                <Check size={15} className="cs-agent-fixed-check" aria-hidden="true" />
              </div>
            ) : (
              <div className="callout callout-warn">
                <Info size={14} aria-hidden="true" />
                <div>
                  还没有可用的 Agent。总控助手通常在首次启动时自动就绪；请到「设置 → 模型与 Agent → Agent」查看，或新建一个长期 Agent。
                  <div style={{ marginTop: 8 }}>
                    <Button variant="secondary" size="sm" onClick={goAgents}>
                      前往 Agent 设置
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
