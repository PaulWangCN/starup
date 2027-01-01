import { useEffect, useState } from 'react';
import { Check, FolderOpen, GitBranch, Plus } from 'lucide-react';
import { api, errMsg } from '../../api';
import type { Session, Workspace } from '../../types';
import { FsPicker } from '../FsPicker';
import { useToast } from '../ToastProvider';
import { Button, Field, Input, Modal, Select } from '../ui';
import { cx } from '../../lib/cx';
import { basename } from '../../lib/format';
import { resolveInitialWorkspaceId, resolveWorkspaceSelection } from '../../lib/sessionDefaults';

/** 总控助手是唯一固定的内置 Agent，新对话固定使用它。 */
const ASSISTANT_AGENT_ID = 'builtin-assistant';

export interface CreateSessionModalProps {
  open: boolean;
  workspaces: Workspace[];
  /** 可选初始工作区（例如当前停留会话所属的工作区）；不在列表中时忽略，绝不回填默认 / 第一个工作区 */
  initialWorkspaceId?: string;
  /** 工作区列表是否仍在首次加载（加载中不显示「没有工作区」，也不允许提交） */
  workspacesLoading?: boolean;
  onClose: () => void;
  onCreated: (session: Session) => void;
  onWorkspaceAdded: (workspace: Workspace) => void;
}

/** 新会话：必选工作区，固定由总控助手处理；可在无工作区时直接输入绝对路径创建 */
export function CreateSessionModal({
  open,
  workspaces,
  initialWorkspaceId,
  workspacesLoading,
  onClose,
  onCreated,
  onWorkspaceAdded,
}: CreateSessionModalProps) {
  const toast = useToast();

  const [workspaceId, setWorkspaceId] = useState('');
  const [title, setTitle] = useState('');
  const [isolation, setIsolation] = useState(true);
  const [errors, setErrors] = useState<{ workspace?: string }>({});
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
  /** 已有可选工作区但尚未选择：明确提示必选（不自动预选任何工作区）。 */
  const missingWorkspace = workspaces.length > 0 && !workspaceId;

  // 列表尚在首次加载：数量为 0 不代表「未配置」，加载中不误报、不允许提交
  const workspacesPending = !!workspacesLoading && workspaces.length === 0;
  const loading = workspacesPending;
  const showAdd = showAddManual ?? (!workspacesPending && workspaces.length === 0);

  // 打开弹窗时重置表单：只采用调用方传入且仍有效的初始工作区，否则留空由用户显式选择
  useEffect(() => {
    if (!open) return;
    const initial = resolveInitialWorkspaceId(initialWorkspaceId, workspaces);
    setWorkspaceId(initial);
    setIsolation(!!workspaces.find((w) => w.id === initial)?.git.canWorktree);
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

  // 工作区列表迟到或刷新：当前为空且初始工作区有效时才补上，绝不覆盖用户手选，也不回填默认 / 第一个
  useEffect(() => {
    if (!open) return;
    setWorkspaceId((prev) => {
      // 列表仍为空（加载中或刷新瞬间）：保持现状，不误清空
      if (workspaces.length === 0) return prev;
      return prev
        ? resolveWorkspaceSelection(prev, workspaces)
        : resolveInitialWorkspaceId(initialWorkspaceId, workspaces);
    });
  }, [open, workspaces, initialWorkspaceId]);

  // 选中项被迟到数据补全后，清掉可能残留的「请选择…」校验提示
  useEffect(() => {
    if (!open) return;
    setErrors((prev) => {
      if (!prev.workspace) return prev;
      const workspaceOk = !!workspaceId && workspaces.some((w) => w.id === workspaceId);
      return prev.workspace && !workspaceOk ? prev : { ...prev, workspace: undefined };
    });
  }, [open, workspaceId, workspaces]);

  // 工作区变化（打开、数据补全或手动切换）时同步 worktree 默认勾选；
  // 只依赖选中项与是否可 worktree，列表刷新不会覆盖用户手动改过的勾选。
  useEffect(() => {
    if (!open) return;
    setIsolation(canWorktree);
  }, [open, workspaceId, canWorktree]);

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
    // 列表还在加载时直接忽略：避免在默认项尚未补全的瞬间误报「请选择工作区」
    if (saving || loading) return;
    const next: typeof errors = {};
    if (!workspaceId) next.workspace = '请选择工作区';
    setErrors(next);
    if (next.workspace) return;
    setSubmitError(null);
    setSaving(true);
    try {
      const res = await api.createSession({
        workspaceId,
        agentId: ASSISTANT_AGENT_ID,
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

  return (
    <>
      <Modal
        open={open}
        onClose={() => {
          if (!saving) onClose();
        }}
        title="新会话"
        subtitle="默认由总控助手处理 · 敏感动作按自主权策略先询问"
        width={560}
        footer={
          <>
            <Button variant="secondary" onClick={onClose} disabled={saving}>
              取消
            </Button>
            <Button
              variant="primary"
              icon={<Plus aria-hidden="true" size={15} />}
              onClick={() => void submit()}
              loading={saving || loading}
              disabled={!workspaceId || workspaces.length === 0}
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
            error={errors.workspace ?? (missingWorkspace ? '请选择工作区' : undefined)}
            hint={
              selectedWs
                ? `${selectedWs.path}${selectedWs.git.isRepo ? ` · 当前分支 ${selectedWs.git.currentBranch ?? '—'}` : ' · 非 Git 仓库'}`
                : '工作区决定会话的执行目录；每个新会话都必须先选择工作区'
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
              <Select
                id="cs-workspace"
                value={workspaceId}
                invalid={!!errors.workspace || missingWorkspace}
                onChange={(e) => onWorkspaceChange(e.target.value)}
              >
                <option value="" disabled>
                  请选择工作区
                </option>
                {workspaces.map((ws) => (
                  <option key={ws.id} value={ws.id}>
                    {ws.name} — {ws.path}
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
                    <Button variant="secondary" icon={<FolderOpen aria-hidden="true" size={14} />} onClick={() => setPickerOpen(true)}>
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
                <GitBranch size={14} aria-hidden="true" /> 开始开发时创建独立 worktree
              </div>
              <div className="check-row-hint">
                {!selectedWs
                  ? '请先选择工作区'
                  : !selectedWs.git.canWorktree
                    ? '该工作区不是 Git 仓库或尚无提交，无法创建 worktree：对话阶段在工作区目录只读咨询，开始开发时也直接在所选目录中原地执行。'
                    : `对话阶段不创建 worktree，只在工作区目录进行只读咨询；开始开发（转为任务）时基于 ${selectedWs.baseBranch || selectedWs.git.effectiveBaseBranch || '当前分支'} 创建隔离分支与 worktree，不污染主工作区。`}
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
