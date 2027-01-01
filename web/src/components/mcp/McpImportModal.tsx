import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, Check, Download, FolderSearch, RefreshCw } from 'lucide-react';
import { api, errMsg } from '../../api';
import type { McpServer, OpencodePreview } from '../../types';
import { useToast } from '../ToastProvider';
import { Badge, Button, EmptyState, ErrorBanner, Modal, Spinner } from '../ui';
import { cx } from '../../lib/cx';

export interface McpImportModalProps {
  open: boolean;
  onClose: () => void;
  onImported: (imported: McpServer[]) => void;
}

function candidateSummary(c: OpencodePreview['candidates'][number]): string {
  if (c.transport === 'stdio') {
    return [c.command ?? '', ...(c.args ?? [])].filter(Boolean).join(' ') || '（未提供命令）';
  }
  return c.url || '（未提供 URL）';
}

export function McpImportModal({ open, onClose, onImported }: McpImportModalProps) {
  const toast = useToast();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [preview, setPreview] = useState<OpencodePreview | null>(null);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [importing, setImporting] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);
  const reqRef = useRef(0);

  const load = useCallback(async () => {
    const reqId = ++reqRef.current;
    setLoading(true);
    setError(null);
    setImportError(null);
    setPreview(null);
    setSelected(new Set());
    try {
      const res = await api.previewOpencodeImport();
      if (reqId !== reqRef.current) return;
      setPreview(res);
      setSelected(new Set(res.candidates.filter((c) => !c.alreadyExists).map((c) => c.name)));
    } catch (e) {
      if (reqId !== reqRef.current) return;
      setError(errMsg(e, '读取 OpenCode 配置失败'));
    } finally {
      if (reqId === reqRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (open) {
      void load();
    } else {
      reqRef.current++;
      setLoading(false);
      setImporting(false);
      setImportError(null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const candidates = preview?.candidates ?? [];
  const selectable = useMemo(() => candidates.filter((c) => !c.alreadyExists), [candidates]);
  const allSelected = selectable.length > 0 && selectable.every((c) => selected.has(c.name));
  const selectedNames = selectable.filter((c) => selected.has(c.name)).map((c) => c.name);

  const toggle = (name: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
    setImportError(null);
  };

  const toggleAll = () => {
    setSelected(allSelected ? new Set() : new Set(selectable.map((c) => c.name)));
  };

  const doImport = async () => {
    if (importing || selectedNames.length === 0) return;
    setImporting(true);
    setImportError(null);
    try {
      const res = await api.importOpencode(selectedNames);
      const n = res.imported.length;
      toast.success(`已导入 ${n} 个 MCP（未自动启动，可手动启动）`);
      onImported(res.imported);
      onClose();
    } catch (e) {
      const msg = errMsg(e, '导入 MCP 失败');
      setImportError(msg);
      toast.error(msg);
    } finally {
      setImporting(false);
    }
  };

  const noCandidates = !!preview && (!preview.available || candidates.length === 0);

  const footer = noCandidates || error ? (
    <>
      <span className="modal-foot-note">导入后服务为已启用、已停止状态，不自动启动</span>
      <Button variant="secondary" onClick={() => void load()} disabled={loading} icon={<RefreshCw aria-hidden="true" size={14} />}>
        重新读取
      </Button>
      <Button variant="primary" onClick={onClose}>
        关闭
      </Button>
    </>
  ) : (
    <>
      <span className="modal-foot-note">
        {preview ? `已选 ${selectedNames.length} / 可选 ${selectable.length}（另有 ${candidates.length - selectable.length} 个已存在将跳过）` : ''}
      </span>
      <Button variant="secondary" onClick={onClose} disabled={importing}>
        取消
      </Button>
      <Button
        variant="primary"
        icon={<Download aria-hidden="true" size={14} />}
        loading={importing}
        disabled={loading || selectedNames.length === 0}
        onClick={() => void doImport()}
      >
        导入所选{selectedNames.length > 0 ? `（${selectedNames.length}）` : ''}
      </Button>
    </>
  );

  return (
    <Modal
      open={open}
      onClose={() => {
        if (!importing) {
          reqRef.current++;
          onClose();
        }
      }}
      title="从 OpenCode 导入 MCP"
      subtitle="读取 OpenCode 的 MCP 配置并导入为 starup 的受管服务；导入后不会自动启动"
      width={640}
      footer={footer}
      ariaLabel="从 OpenCode 导入 MCP"
    >
      {loading ? (
        <div className="import-loading" role="status">
          <Spinner size={20} />
          <span>正在读取 OpenCode 配置…</span>
        </div>
      ) : error ? (
        <ErrorBanner message={error} onRetry={() => void load()} />
      ) : noCandidates ? (
        <EmptyState
          compact
          icon={<FolderSearch aria-hidden="true" size={24} />}
          title="未找到 OpenCode MCP 配置"
          description={
            <>
              {preview?.available ? (
                <>
                  已读取 <code className="mono">{preview.sourcePath}</code>，但其中没有 MCP 服务定义。
                </>
              ) : (
                <>
                  未找到配置文件 <code className="mono">{preview?.sourcePath || '%USERPROFILE%\\.config\\opencode\\opencode.json'}</code>{' '}
                  （可用环境变量 <code className="mono">OPENCODE_CONFIG</code> 指定路径）。
                </>
              )}{' '}
              可在「添加服务」中手动配置。
            </>
          }
        />
      ) : preview ? (
        <div className="import-body">
          <div className="import-source">
            <span className="import-source-label">源文件</span>
            <code className="mono import-source-path" title={preview.sourcePath}>
              {preview.sourcePath}
            </code>
          </div>

          <div className="import-list-head">
            <span className="import-list-title">
              发现 {candidates.length} 个 MCP 服务
              {selectable.length > 0 && (
                <button type="button" className="link-btn" onClick={toggleAll}>
                  {allSelected ? '取消全选' : '全选可选'}
                </button>
              )}
            </span>
            <span className="import-list-hint">
              导入后：已启用 · 不自动启动 · 已停止；点击服务上的「启动」后工具才可用
            </span>
          </div>

          <div className="import-list" role="group" aria-label="可导入的 MCP 服务">
            {candidates.map((c) => {
              const isSel = !c.alreadyExists && selected.has(c.name);
              const extra: string[] = [];
              if (c.cwd) extra.push('cwd');
              if (c.env && Object.keys(c.env).length > 0) extra.push(`env ${Object.keys(c.env).length}`);
              if (c.headers && Object.keys(c.headers).length > 0) extra.push(`headers ${Object.keys(c.headers).length}`);
              return (
                <button
                  key={c.name}
                  type="button"
                  role="checkbox"
                  aria-checked={isSel}
                  disabled={c.alreadyExists || importing}
                  className={cx(
                    'import-row',
                    isSel && 'is-checked',
                    c.alreadyExists && 'is-exists',
                  )}
                  title={c.alreadyExists ? `同名 MCP 服务已存在，将跳过` : candidateSummary(c)}
                  onClick={() => toggle(c.name)}
                >
                  <span className={cx('pick-check', isSel && 'is-checked')} aria-hidden="true">
                    {isSel && <Check aria-hidden="true" size={12} strokeWidth={3} />}
                  </span>
                  <span className="import-row-main">
                    <span className="import-row-title">
                      <span className="import-row-name">{c.name}</span>
                      <Badge variant="outline" mono>
                        {c.transport}
                      </Badge>
                      {c.alreadyExists && (
                        <Badge variant="neutral" dot>
                          已存在，跳过
                        </Badge>
                      )}
                      {isSel && (
                        <Badge variant="accent" dot>
                          待导入
                        </Badge>
                      )}
                    </span>
                    <code className="import-row-endpoint mono">{candidateSummary(c)}</code>
                    {extra.length > 0 && <span className="import-row-extra">{extra.join(' · ')}</span>}
                  </span>
                </button>
              );
            })}
          </div>

          {selectedNames.length === 0 && selectable.length > 0 && (
            <div className="callout callout-info import-note">
              <AlertTriangle size={14} aria-hidden="true" />
              <span>请至少勾选一个待导入的服务。</span>
            </div>
          )}
          {importError && (
            <div className="inline-error" role="alert">
              <AlertTriangle size={13} aria-hidden="true" />
              <span>{importError}</span>
            </div>
          )}
        </div>
      ) : null}
    </Modal>
  );
}
