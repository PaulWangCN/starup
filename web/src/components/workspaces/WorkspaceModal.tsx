import { useEffect, useState } from 'react';
import { FolderOpen, Info } from 'lucide-react';
import { api, errMsg } from '../../api';
import type { Workspace } from '../../types';
import { FsPicker } from '../FsPicker';
import { useToast } from '../ToastProvider';
import { Button, Field, Input, Modal } from '../ui';

export interface WorkspaceModalProps {
  open: boolean;
  onClose: () => void;
  onCreated: (workspace: Workspace) => void;
}

/** 添加工作区：名称可选 + 绝对路径必填（可浏览目录）+ 基线分支可选 */
export function WorkspaceModal({ open, onClose, onCreated }: WorkspaceModalProps) {
  const toast = useToast();
  const [name, setName] = useState('');
  const [path, setPath] = useState('');
  const [baseBranch, setBaseBranch] = useState('');
  const [errors, setErrors] = useState<{ path?: string; name?: string; baseBranch?: string }>({});
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);

  useEffect(() => {
    if (!open) return;
    setName('');
    setPath('');
    setBaseBranch('');
    setErrors({});
    setSubmitError(null);
    setSaving(false);
    setPickerOpen(false);
  }, [open]);

  const submit = async () => {
    if (saving) return;
    const nextErrors: typeof errors = {};
    const p = path.trim();
    if (!p) nextErrors.path = '请输入或选择工作区的绝对路径';
    if (nextErrors.path) {
      setErrors(nextErrors);
      return;
    }
    setErrors({});
    setSubmitError(null);
    setSaving(true);
    try {
      const res = await api.createWorkspace({
        name: name.trim() || undefined,
        path: p,
        baseBranch: baseBranch.trim() || undefined,
      });
      toast.success(`已添加工作区「${res.workspace.name}」`);
      onCreated(res.workspace);
      onClose();
    } catch (e) {
      const msg = errMsg(e, '添加工作区失败');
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
        title="添加工作区"
        subtitle="工作区用于会话与任务的分类，并作为执行目录的默认位置。"
        width={520}
        footer={
          <>
            <Button variant="secondary" onClick={onClose} disabled={saving}>
              取消
            </Button>
            <Button variant="primary" onClick={() => void submit()} loading={saving}>
              添加工作区
            </Button>
          </>
        }
      >
        <div className="form-stack">
          <Field label="名称" htmlFor="ws-name" hint="可选，留空时将使用目录名">
            <Input
              id="ws-name"
              value={name}
              placeholder="例如：starup 主仓"
              maxLength={120}
              invalid={!!errors.name}
              data-autofocus
              onChange={(e) => setName(e.target.value)}
            />
          </Field>

          <Field label="绝对路径" htmlFor="ws-path" required error={errors.path}>
            <div className="input-with-btn">
              <Input
                id="ws-path"
                value={path}
                mono
                spellCheck={false}
                placeholder="例如 D:\workspace\starup"
                invalid={!!errors.path}
                onChange={(e) => {
                  setPath(e.target.value);
                  if (errors.path) setErrors((prev) => ({ ...prev, path: undefined }));
                }}
              />
              <Button variant="secondary" icon={<FolderOpen aria-hidden="true" size={14} />} onClick={() => setPickerOpen(true)}>
                浏览…
              </Button>
            </div>
          </Field>

          <Field label="基线分支" htmlFor="ws-base" hint="可选，留空时使用仓库当前分支；合并 worktree 时以它为基线">
            <Input
              id="ws-base"
              value={baseBranch}
              mono
              spellCheck={false}
              placeholder="例如 main / master"
              invalid={!!errors.baseBranch}
              onChange={(e) => setBaseBranch(e.target.value)}
            />
          </Field>

          <div className="callout callout-info">
            <Info size={14} aria-hidden="true" />
            <div>
              多个会话可以共用同一个工作区。路径必须是已存在的目录；非 Git 仓库（或尚无提交）的工作区只能以直接模式运行，无法自动创建独立
              worktree。
            </div>
          </div>

          {submitError && (
            <div className="inline-error" role="alert">
              <span>{submitError}</span>
            </div>
          )}
        </div>
      </Modal>

      <FsPicker
        open={pickerOpen}
        title="选择工作区目录"
        initialPath={path.trim()}
        onClose={() => setPickerOpen(false)}
        onSelect={(p) => {
          setPath(p);
          if (errors.path) setErrors((prev) => ({ ...prev, path: undefined }));
          setPickerOpen(false);
        }}
      />
    </>
  );
}
