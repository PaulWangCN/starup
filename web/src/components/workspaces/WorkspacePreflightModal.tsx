import { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, Check, Copy, RefreshCw, ShieldCheck, Wrench, X } from 'lucide-react';
import { api, errMsg } from '../../api';
import { useToast } from '../ToastProvider';
import { Button, Modal, Spinner } from '../ui';
import { cx } from '../../lib/cx';
import { fmtDuration } from '../../lib/taskStatusText';
import type { PrepareResult, WorkspacePreflight } from '../../types';

export interface PreflightTarget {
  id: string;
  name: string;
  path: string;
}

const STATUS_TEXT: Record<string, string> = { pass: '通过', warn: '待准备', fail: '未通过' };

/**
 * 工作区环境预检：在把任务交给 AI 前，一眼看清 Git、Node/包管理器、依赖与磁盘条件；
 * 只允许一键执行固定的依赖安装命令，其余问题给出可复制命令与说明。
 */
export function WorkspacePreflightModal({ target, onClose }: { target: PreflightTarget | null; onClose: () => void }) {
  const toast = useToast();
  const [preflight, setPreflight] = useState<WorkspacePreflight | null>(null);
  const [loading, setLoading] = useState(false);
  const [preparing, setPreparing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<PrepareResult | null>(null);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    if (!target) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    api
      .preflightWorkspace(target.id)
      .then((res) => {
        if (!cancelled) setPreflight(res);
      })
      .catch((e) => {
        if (!cancelled) setError(errMsg(e, '环境预检失败'));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [target, tick]);

  useEffect(() => {
    if (!target) {
      setPreflight(null);
      setResult(null);
      setError(null);
      setPreparing(false);
    } else {
      setResult(null);
    }
  }, [target]);

  const copy = useCallback(
    async (text: string) => {
      try {
        await navigator.clipboard.writeText(text);
        toast.success('已复制命令');
      } catch {
        toast.error('复制失败，请手动选择命令文本');
      }
    },
    [toast]
  );

  const prepare = async () => {
    if (!target || preparing) return;
    setPreparing(true);
    setError(null);
    try {
      const res = await api.prepareWorkspace(target.id);
      setResult(res);
      setPreflight(res.preflight);
      if (res.ok) toast.success('依赖已准备完成');
      else toast.error('依赖仍未就绪，请查看安装输出');
    } catch (e) {
      setError(errMsg(e, '准备依赖失败'));
    } finally {
      setPreparing(false);
    }
  };

  const installAction = preflight?.actions.find((a) => a.id === 'install');
  const otherActions = preflight?.actions.filter((a) => a.id !== 'install') ?? [];
  const busy = loading || preparing;

  return (
    <Modal
      open={!!target}
      onClose={() => {
        if (!preparing) onClose();
      }}
      title="环境预检"
      width={700}
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={preparing}>
            关闭
          </Button>
          <Button variant="secondary" icon={<RefreshCw aria-hidden="true" size={13} />} onClick={() => setTick((t) => t + 1)} disabled={busy || !target}>
            重新检查
          </Button>
          {installAction && (
            <Button variant="primary" icon={<Wrench aria-hidden="true" size={13} />} loading={preparing} disabled={busy} onClick={() => void prepare()}>
              {preparing ? '正在安装依赖…' : `准备依赖（${preflight?.packageManager ?? 'npm'}）`}
            </Button>
          )}
        </>
      }
    >
      <div className="preflight-dialog">
        {target && (
          <div className="preflight-target">
            <ShieldCheck aria-hidden="true" size={17} />
            <div>
              <strong>{target.name}</strong>
              <span title={target.path}>{target.path}</span>
            </div>
          </div>
        )}
        {error && (
          <div className="task-error-banner" role="alert">
            <AlertTriangle aria-hidden="true" size={14} /> {error}
          </div>
        )}
        {loading && !preflight ? (
          <div className="preflight-loading">
            <Spinner /> 正在检查工作区环境…
          </div>
        ) : preflight ? (
          <>
            <div className={cx('preflight-summary', preflight.ready ? 'is-ok' : 'is-warn')}>
              {preflight.ready ? <Check aria-hidden="true" size={16} /> : <AlertTriangle aria-hidden="true" size={16} />}
              <div>
                <strong>{preflight.ready ? '环境已就绪，可以交给 AI 开发' : preflight.summary}</strong>
                <span>
                  {preflight.ready
                    ? `最近检查于 ${new Date(preflight.checkedAt).toLocaleTimeString('zh-CN', { hour12: false })}`
                    : '未通过或待准备的项如下；仍可创建任务，但执行中可能因此失败。'}
                </span>
              </div>
            </div>
            <ul className="preflight-checks">
              {preflight.checks.map((c) => (
                <li key={c.id} className={cx('is-' + c.status)}>
                  <span className="preflight-check-icon" aria-hidden="true">
                    {c.status === 'pass' ? <Check aria-hidden="true" size={15} /> : c.status === 'warn' ? <AlertTriangle aria-hidden="true" size={15} /> : <X aria-hidden="true" size={15} />}
                  </span>
                  <div>
                    <div className="preflight-check-title">
                      <strong>{c.label}</strong>
                      <em className={cx('is-' + c.status)}>{STATUS_TEXT[c.status] ?? c.status}</em>
                    </div>
                    <p>{c.detail}</p>
                    {c.hint && c.status !== 'pass' && <p className="preflight-hint">{c.hint}</p>}
                  </div>
                </li>
              ))}
            </ul>
            {installAction && !preparing && (
              <div className="preflight-action-card">
                <div className="preflight-action-head">
                  <Wrench aria-hidden="true" size={14} />
                  <strong>准备依赖</strong>
                  <span>只执行下面这条固定的安装命令，不会改动源码或提交代码。</span>
                </div>
                <div className="preflight-command">
                  <code>{installAction.command}</code>
                  <button type="button" title="复制命令" aria-label="复制安装命令" onClick={() => void copy(installAction.command)}>
                    <Copy aria-hidden="true" size={13} />
                  </button>
                </div>
              </div>
            )}
            {preparing && (
              <div className="preflight-preparing" role="status">
                <Spinner /> 正在执行 <code>{installAction?.command}</code>，可能需要几分钟，请勿关闭…
              </div>
            )}
            {otherActions.map((a) => (
              <div className="preflight-action-card" key={a.id}>
                <div className="preflight-action-head">
                  <AlertTriangle aria-hidden="true" size={14} />
                  <strong>{a.label}</strong>
                  <span>{a.description}</span>
                </div>
                <div className="preflight-command">
                  <code>{a.command}</code>
                  <button type="button" title="复制命令" aria-label={`复制「${a.label}」命令`} onClick={() => void copy(a.command)}>
                    <Copy aria-hidden="true" size={13} />
                  </button>
                </div>
              </div>
            ))}
            {result && (
              <div className={cx('preflight-result', result.ok ? 'is-ok' : 'is-fail')}>
                <div className="preflight-result-head">
                  <strong>
                    {result.ok ? '安装完成，依赖已就绪' : '安装结束，但依赖仍待确认'} · {fmtDuration(result.durationMs)}
                  </strong>
                  {result.command && <code>{result.command}</code>}
                </div>
                {result.output && <pre>{result.output}</pre>}
              </div>
            )}
            <p className="preflight-foot-note">
              预检只读取工作区状态与配置，不会启动服务或运行测试；项目脚本包括：
              {preflight.scripts.length > 0 ? preflight.scripts.map((s) => <code key={s}>{s}</code>) : '（尚未发现 scripts）'}
            </p>
          </>
        ) : null}
      </div>
    </Modal>
  );
}
