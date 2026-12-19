import { useEffect, useRef, useState } from 'react';
import { AlertTriangle, Loader2 } from 'lucide-react';
import { ApiError, api, errMsg } from '../../api';
import type { CleanupResult, GitStatus } from '../../types';
import { useToast } from '../ToastProvider';
import { Button, ConfirmDialog, Modal } from '../ui';

// ---------------------------------------------------------------------------
// 提交更改：打开时读取 Git 状态 + 让 AI 起草提交信息（不自动提交）
// ---------------------------------------------------------------------------

export interface CommitDialogProps {
  open: boolean;
  sessionId: string;
  branch?: string | null;
  onClose: () => void;
  onDone: () => void;
}

export function CommitDialog({ open, sessionId, branch, onClose, onDone }: CommitDialogProps) {
  const toast = useToast();
  const [status, setStatus] = useState<GitStatus | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [message, setMessage] = useState('');
  const [drafting, setDrafting] = useState(false);
  const [draftError, setDraftError] = useState<string | null>(null);
  const [draftFromAi, setDraftFromAi] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const touchedRef = useRef(false);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setStatus(null);
    setStatusError(null);
    setMessage('');
    setDrafting(true);
    setDraftError(null);
    setDraftFromAi(false);
    setSubmitting(false);
    setSubmitError(null);
    touchedRef.current = false;

    api
      .gitStatus(sessionId)
      .then((s) => {
        if (!cancelled) setStatus(s);
      })
      .catch((e) => {
        if (!cancelled) setStatusError(errMsg(e, '读取 Git 状态失败'));
      });

    api
      .draftCommit(sessionId)
      .then((r) => {
        if (cancelled) return;
        if (!touchedRef.current) {
          setMessage(r.message || '');
          setDraftFromAi(true);
        }
      })
      .catch((e) => {
        if (!cancelled) setDraftError(errMsg(e, 'AI 起草提交信息失败'));
      })
      .finally(() => {
        if (!cancelled) setDrafting(false);
      });

    return () => {
      cancelled = true;
    };
  }, [open, sessionId]);

  const hasChanges = status ? status.dirty || status.changedFiles.length > 0 : true;
  const canSubmit = !!message.trim() && !submitting && hasChanges;

  const handleSubmit = async () => {
    const text = message.trim();
    if (!text || submitting) return;
    setSubmitting(true);
    setSubmitError(null);
    try {
      const res = await api.commit(sessionId, text);
      toast.success(`已创建提交 ${res.shortHash}`);
      onDone();
      onClose();
    } catch (e) {
      const msg = errMsg(e, '提交失败');
      setSubmitError(msg);
      toast.error(msg);
      setSubmitting(false);
    }
  };

  const changed = status?.changedFiles ?? [];

  return (
    <Modal
      open={open}
      onClose={() => {
        if (!submitting) onClose();
      }}
      title="提交更改"
      width={560}
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={submitting}>
            取消
          </Button>
          <Button
            variant="primary"
            onClick={() => void handleSubmit()}
            loading={submitting}
            disabled={!canSubmit}
            title={!hasChanges ? '当前没有可提交的改动' : undefined}
          >
            提交
          </Button>
        </>
      }
    >
      <div className="git-dialog">
        {statusError ? (
          <div className="draft-error">读取 Git 状态失败：{statusError}</div>
        ) : status ? (
          <div className="git-summary">
            <div className="git-summary-row">
              <span className="git-k">当前分支</span>
              <span className="git-v mono">{status.currentBranch || branch || '—'}</span>
            </div>
            <div className="git-summary-row">
              <span className="git-k">变更文件</span>
              <span className="git-v">
                {changed.length > 0 ? `${changed.length} 个文件` : hasChanges ? '有未提交改动' : '没有可提交的改动'}
              </span>
            </div>
            {changed.length > 0 && (
              <div className="git-files" aria-label="变更文件列表">
                {changed.slice(0, 80).map((f, i) => (
                  <div className="git-file" key={`${f.path}-${i}`}>
                    <span className="git-file-status" title={`Git 状态码：${f.status}`}>
                      {(f.status || '').trim() || '·'}
                    </span>
                    <span className="git-file-path mono" title={f.path}>
                      {f.path}
                    </span>
                  </div>
                ))}
                {changed.length > 80 && <div className="git-files-more">… 以及另外 {changed.length - 80} 个文件</div>}
              </div>
            )}
          </div>
        ) : (
          <div className="draft-status">
            <Loader2 size={13} className="spin" aria-hidden="true" /> 正在读取改动…
          </div>
        )}

        <div className="field">
          <div className="field-head">
            <label className="field-label" htmlFor="commit-message">
              提交信息
            </label>
            <span className="field-extra">只有点击「提交」才会真正执行 git commit</span>
          </div>
          {drafting ? (
            <div className="draft-status">
              <Loader2 size={13} className="spin" aria-hidden="true" /> AI 正在根据 diff 起草提交信息…
            </div>
          ) : draftError ? (
            <div className="draft-error">AI 起草失败：{draftError.replace(/[；;]?\s*（(?:可以)?手动填写提交信息）\s*$/, '')}（可手动填写提交信息）</div>
          ) : draftFromAi && message ? (
            <div className="draft-ok">已根据当前改动起草，可自由修改</div>
          ) : null}
          <textarea
            id="commit-message"
            className="textarea"
            rows={4}
            value={message}
            placeholder="请输入提交信息"
            data-autofocus
            onChange={(e) => {
              touchedRef.current = true;
              setDraftFromAi(false);
              setMessage(e.target.value);
            }}
          />
        </div>

        {status && !hasChanges && <div className="draft-ok">当前没有可提交的改动，提交按钮已禁用。</div>}
        {submitError && (
          <div className="inline-error" role="alert">
            <AlertTriangle size={14} aria-hidden="true" />
            <span>{submitError}</span>
          </div>
        )}
      </div>
    </Modal>
  );
}

// ---------------------------------------------------------------------------
// 合并回基线
// ---------------------------------------------------------------------------

export interface MergeDialogProps {
  open: boolean;
  sessionId: string;
  branch: string;
  baseBranch: string;
  onClose: () => void;
  onDone: () => void;
}

export function MergeDialog({ open, sessionId, branch, baseBranch, onClose, onDone }: MergeDialogProps) {
  const toast = useToast();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      setLoading(false);
      setError(null);
    }
  }, [open, sessionId]);

  const handleConfirm = async () => {
    if (loading) return;
    setLoading(true);
    setError(null);
    try {
      const res = await api.mergeSession(sessionId);
      if (res.alreadyMerged) {
        toast.info(`分支 ${res.branch} 已包含在 ${res.baseBranch} 中，无需重复合并`);
      } else {
        toast.success(`已将 ${res.branch} 合并回 ${res.baseBranch}`);
      }
      if (!res.worktreeCleaned && res.cleanupMessage) {
        toast.info(res.cleanupMessage);
      }
      onDone();
      onClose();
    } catch (e) {
      const msg = errMsg(e, '合并失败');
      setError(msg);
      toast.error(msg);
      setLoading(false);
    }
  };

  return (
    <ConfirmDialog
      open={open}
      title="合并回基线分支"
      confirmLabel="合并回基线"
      cancelLabel="取消"
      loading={loading}
      error={error}
      onConfirm={() => void handleConfirm()}
      onClose={onClose}
      description={
        <div className="confirm-body">
          <p>
            将把分支 <code className="mono">{branch || '任务分支'}</code> 以 <code className="mono">--no-ff</code>{' '}
            方式合并回基线分支 <code className="mono">{baseBranch || '基线分支'}</code>。
          </p>
          <ul className="confirm-list">
            <li>目标工作区必须位于基线分支，且没有未提交的改动；</li>
            <li>合并成功后会自动清理已合并且干净的 worktree（保留分支）；</li>
            <li>若发生冲突会自动中止合并，不会留下半合并状态。</li>
          </ul>
        </div>
      }
    />
  );
}

// ---------------------------------------------------------------------------
// 清理 Worktree（409 时升级为二次确认强制清理）— 任务抽屉与设置页共用
// ---------------------------------------------------------------------------

export type CleanupTarget =
  | { kind: 'session'; sessionId: string; branch?: string | null; path?: string | null; label?: string }
  | { kind: 'worktree'; id: string; branch?: string | null; path?: string | null; label?: string };

export interface CleanupDialogProps {
  open: boolean;
  target: CleanupTarget | null;
  onClose: () => void;
  onDone: (result: CleanupResult, target: CleanupTarget) => void;
}

export function CleanupDialog({ open, target, onClose, onDone }: CleanupDialogProps) {
  const toast = useToast();
  const [deleteBranch, setDeleteBranch] = useState(false);
  const [force, setForce] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reason, setReason] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      setDeleteBranch(false);
      setForce(false);
      setLoading(false);
      setError(null);
      setReason(null);
    }
  }, [open, target]);

  if (!target) return null;

  const runCleanup = async () => {
    if (loading) return;
    setLoading(true);
    setError(null);
    try {
      const result =
        target.kind === 'session'
          ? await api.cleanupSessionWorktree(target.sessionId, { force, deleteBranch })
          : await api.cleanupWorktree(target.id, { force, deleteBranch });
      toast.success(result.message || '已清理 worktree');
      onDone(result, target);
      onClose();
    } catch (e) {
      const msg = errMsg(e, '清理 worktree 失败');
      toast.error(msg);
      if (e instanceof ApiError && e.status === 409 && !force) {
        setForce(true);
        setReason(msg);
        setError(null);
      } else {
        setError(msg);
      }
      setLoading(false);
    }
  };

  const branchLabel = target.branch || '—';
  const pathLabel = target.path || '—';

  return (
    <ConfirmDialog
      open={open}
      title={force ? '强制清理 Worktree？' : '清理 Worktree？'}
      confirmLabel={force ? '强制清理' : '清理'}
      cancelLabel="取消"
      danger
      loading={loading}
      error={error}
      confirmDisabled={!force && loading}
      onConfirm={() => void runCleanup()}
      onClose={() => {
        if (!loading) onClose();
      }}
      description={
        force ? (
          <div className="confirm-body">
            <div className="callout callout-danger">
              <AlertTriangle size={15} aria-hidden="true" />
              <div>
                <strong>强制清理可能丢失未提交的改动或未合并的提交，且无法恢复。</strong>
                {reason && <div className="callout-sub">上次失败原因：{reason}</div>}
              </div>
            </div>
            <p>确认要强制移除该 worktree 目录吗？</p>
          </div>
        ) : (
          <div className="confirm-body">
            <p>将移除以下独立 worktree 目录（不会删除主工作区）：</p>
            <dl className="kv-list">
              {target.label && (
                <>
                  <dt>所属</dt>
                  <dd>{target.label}</dd>
                </>
              )}
              <dt>分支</dt>
              <dd className="mono">{branchLabel}</dd>
              <dt>路径</dt>
              <dd className="mono break">{pathLabel}</dd>
            </dl>
            <p className="confirm-note">仅当 worktree 干净且已合并时才允许清理；否则系统会拒绝并让你确认是否强制清理。</p>
          </div>
        )
      }
    >
      <label className="check-row">
        <input type="checkbox" checked={deleteBranch} onChange={(e) => setDeleteBranch(e.target.checked)} disabled={loading} />
        <span>
          <span className="check-row-title">同时删除分支</span>
          <span className="check-row-hint">默认保留分支；勾选后在清理成功时尝试删除分支。</span>
        </span>
      </label>
    </ConfirmDialog>
  );
}
