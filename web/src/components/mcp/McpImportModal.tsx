import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, Check, Download, FileJson, FolderSearch, RefreshCw } from 'lucide-react';
import { api, errMsg } from '../../api';
import type { McpImportCandidate, McpImportPreview, McpImportSource, McpServer } from '../../types';
import { useToast } from '../ToastProvider';
import { Badge, Button, EmptyState, ErrorBanner, Field, InlineError, Input, Modal, Spinner, Textarea } from '../ui';
import { cx } from '../../lib/cx';

export interface McpImportModalProps {
  open: boolean;
  onClose: () => void;
  onImported: (imported: McpServer[]) => void;
}

/** 「文件 / 粘贴 JSON」的虚拟来源 id（仅前端使用，不是后端来源）。 */
const MANUAL_SOURCE = '__manual__';

function candidateSummary(c: McpImportCandidate): string {
  if (c.transport === 'stdio') {
    return [c.command ?? '', ...(c.args ?? [])].filter(Boolean).join(' ') || '（未提供命令）';
  }
  return c.url || '（未提供 URL）';
}

function defaultSelection(list: McpImportCandidate[]): Set<string> {
  return new Set(list.filter((c) => !c.alreadyExists).map((c) => c.name));
}

export function McpImportModal({ open, onClose, onImported }: McpImportModalProps) {
  const toast = useToast();
  const [sources, setSources] = useState<McpImportSource[] | null>(null);
  const [sourcesLoading, setSourcesLoading] = useState(false);
  const [sourcesError, setSourcesError] = useState<string | null>(null);
  const [sourceId, setSourceId] = useState<string>(MANUAL_SOURCE);
  const [filePath, setFilePath] = useState('');
  const [content, setContent] = useState('');
  const [preview, setPreview] = useState<McpImportPreview | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [importing, setImporting] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);
  const reqRef = useRef(0);
  const parseRef = useRef(0);

  const loadSources = useCallback(async () => {
    const reqId = ++reqRef.current;
    setSourcesLoading(true);
    setSourcesError(null);
    setSources(null);
    setPreview(null);
    setPreviewError(null);
    setSelected(new Set());
    setImportError(null);
    try {
      const res = await api.getMcpImportSources();
      if (reqId !== reqRef.current) return;
      setSources(res.sources);
      const first = res.sources.find((s) => s.available);
      setSourceId(first ? first.id : MANUAL_SOURCE);
      setSelected(defaultSelection(first ? first.candidates : []));
    } catch (e) {
      if (reqId !== reqRef.current) return;
      setSourcesError(errMsg(e, '读取 MCP 配置失败'));
    } finally {
      if (reqId === reqRef.current) setSourcesLoading(false);
    }
  }, []);

  useEffect(() => {
    if (open) {
      setSourceId(MANUAL_SOURCE);
      setFilePath('');
      setContent('');
      setPreview(null);
      setPreviewError(null);
      setImporting(false);
      setImportError(null);
      setSelected(new Set());
      void loadSources();
    } else {
      reqRef.current++;
      parseRef.current++;
      setSourcesLoading(false);
      setPreviewLoading(false);
      setImporting(false);
      setImportError(null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const manual = sourceId === MANUAL_SOURCE;
  const activeSource = useMemo(
    () => (manual ? null : sources?.find((s) => s.id === sourceId) ?? null),
    [manual, sources, sourceId],
  );
  const candidates = useMemo(
    () => (manual ? preview?.candidates ?? [] : activeSource?.candidates ?? []),
    [manual, preview, activeSource],
  );
  const selectable = useMemo(() => candidates.filter((c) => !c.alreadyExists), [candidates]);
  const allSelected = selectable.length > 0 && selectable.every((c) => selected.has(c.name));
  const selectedNames = selectable.filter((c) => selected.has(c.name)).map((c) => c.name);
  const existsCount = candidates.length - selectable.length;

  const selectSource = (id: string) => {
    if (id === sourceId) return;
    setSourceId(id);
    setImportError(null);
    const next = id === MANUAL_SOURCE ? preview?.candidates ?? [] : sources?.find((s) => s.id === id)?.candidates ?? [];
    setSelected(defaultSelection(next));
  };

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

  const canParse = filePath.trim() !== '' || content.trim() !== '';

  /** 手动输入变更后旧解析结果失效（同时让在途解析作废）。 */
  const updateInput = (kind: 'file' | 'content', value: string) => {
    if (kind === 'file') setFilePath(value);
    else setContent(value);
    parseRef.current++;
    setPreviewLoading(false);
    setPreview(null);
    setPreviewError(null);
    setSelected(new Set());
    setImportError(null);
  };

  const doPreview = async () => {
    if (!canParse || previewLoading) return;
    const reqId = ++parseRef.current;
    setPreviewLoading(true);
    setPreviewError(null);
    setPreview(null);
    setImportError(null);
    setSelected(new Set());
    try {
      const res = await api.previewMcpImport(filePath.trim() ? { filePath: filePath.trim() } : { content });
      if (reqId !== parseRef.current) return;
      setPreview(res);
      setSelected(defaultSelection(res.candidates));
    } catch (e) {
      if (reqId !== parseRef.current) return;
      setPreviewError(errMsg(e, '无法解析配置'));
    } finally {
      if (reqId === parseRef.current) setPreviewLoading(false);
    }
  };

  const doImport = async () => {
    if (importing || selectedNames.length === 0) return;
    setImporting(true);
    setImportError(null);
    try {
      const res = manual
        ? await api.importMcp(
            filePath.trim()
              ? { filePath: filePath.trim(), names: selectedNames }
              : { content, names: selectedNames },
          )
        : await api.importMcp({ sourceId, names: selectedNames });
      toast.success(`已导入 ${res.imported.length} 个 MCP（未自动启动，可手动启动）`);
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

  const footer = sourcesError ? (
    <>
      <span className="modal-foot-note">导入后服务为已启用、已停止状态，不自动启动</span>
      <Button variant="secondary" onClick={() => void loadSources()} disabled={sourcesLoading} icon={<RefreshCw aria-hidden="true" size={14} />}>
        重新检测
      </Button>
      <Button variant="primary" onClick={onClose}>
        关闭
      </Button>
    </>
  ) : (
    <>
      <span className="modal-foot-note">
        导入后服务为已启用、已停止状态，不自动启动
        {selectable.length > 0 ? ` · 已选 ${selectedNames.length} / 可选 ${selectable.length}` : ''}
        {existsCount > 0 ? `（另有 ${existsCount} 个已存在将跳过）` : ''}
      </span>
      <Button variant="secondary" onClick={onClose} disabled={importing}>
        取消
      </Button>
      <Button
        variant="primary"
        icon={<Download aria-hidden="true" size={14} />}
        loading={importing}
        disabled={selectedNames.length === 0}
        onClick={() => void doImport()}
      >
        导入所选{selectedNames.length > 0 ? `（${selectedNames.length}）` : ''}
      </Button>
    </>
  );

  const chipsRow = (
    <div className="import-sources-wrap">
      <div className="import-sources" role="tablist" aria-label="导入来源">
        {(sources ?? []).map((s) => (
          <button
            key={s.id}
            type="button"
            role="tab"
            aria-selected={sourceId === s.id}
            className={cx('import-source-chip', sourceId === s.id && 'is-active', !s.available && 'is-unavailable')}
            title={s.available ? `${s.label}：已检测到配置` : `${s.label}：未找到配置`}
            onClick={() => selectSource(s.id)}
          >
            {s.label}
            <span className="import-source-chip-count">{s.candidates.length}</span>
          </button>
        ))}
        <button
          type="button"
          role="tab"
          aria-selected={manual}
          className={cx('import-source-chip', manual && 'is-active')}
          title="指定本机配置文件路径，或直接粘贴 JSON"
          onClick={() => selectSource(MANUAL_SOURCE)}
        >
          文件 / 粘贴 JSON
        </button>
      </div>
      <button
        type="button"
        className="link-btn import-rescan"
        disabled={sourcesLoading}
        onClick={() => void loadSources()}
      >
        重新检测
      </button>
    </div>
  );

  const manualPanel = manual ? (
    <div className="import-manual">
      <Field
        label="配置文件路径"
        htmlFor="mcp-import-file"
        hint="本机任意 JSON / JSONC 配置文件；与下方粘贴内容二选一（同时填写时优先路径）"
      >
        <Input
          id="mcp-import-file"
          mono
          spellCheck={false}
          value={filePath}
          placeholder="例如：D:\config\mcp.json"
          onChange={(e) => updateInput('file', e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              void doPreview();
            }
          }}
        />
      </Field>
      <Field
        label="粘贴 JSON"
        htmlFor="mcp-import-json"
        hint="支持常见 mcpServers / servers 结构；注释与尾随逗号会被忽略"
      >
        <Textarea
          id="mcp-import-json"
          mono
          rows={6}
          spellCheck={false}
          value={content}
          placeholder={'{\n  "mcpServers": {\n    "filesystem": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem"] }\n  }\n}'}
          onChange={(e) => updateInput('content', e.target.value)}
        />
      </Field>
      <div className="import-manual-actions">
        <Button
          variant="secondary"
          icon={<FileJson aria-hidden="true" size={14} />}
          loading={previewLoading}
          disabled={!canParse}
          onClick={() => void doPreview()}
        >
          解析
        </Button>
        <span className="import-manual-hint">
          {canParse ? '解析后可勾选要导入的服务' : '填写文件路径或粘贴 JSON 后可解析'}
        </span>
      </div>
      <InlineError message={previewError} />
    </div>
  ) : null;

  const pathsBlock = manual ? (
    preview?.sourcePath ? (
      <div className="import-source">
        <span className="import-source-label">源文件</span>
        <code className="mono import-source-path" title={preview.sourcePath}>
          {preview.sourcePath}
        </code>
      </div>
    ) : null
  ) : activeSource ? (
    <>
      <div className="import-source">
        <span className="import-source-label">候选路径</span>
        <span className="import-source-paths">
          {activeSource.paths.map((p) => (
            <code key={p} className="mono import-source-path" title={p}>
              {p}
            </code>
          ))}
        </span>
      </div>
      {activeSource.error && (
        <div className="inline-error" role="alert">
          <AlertTriangle size={13} aria-hidden="true" />
          <span>读取部分配置文件失败：{activeSource.error}</span>
        </div>
      )}
    </>
  ) : null;

  const unavailable = !manual && !!activeSource && !activeSource.available;
  const emptySource = !manual && !!activeSource && activeSource.available && candidates.length === 0 && !activeSource.error;

  const emptyBlock = unavailable && activeSource ? (
    <EmptyState
      compact
      icon={<FolderSearch aria-hidden="true" size={24} />}
      title="未找到配置"
      description={
        <>
          未在以下位置找到 {activeSource.label} 的配置：
          {activeSource.paths.map((p) => (
            <code key={p} className="mono">
              {p}
            </code>
          ))}
          。可在「文件 / 粘贴 JSON」中手动指定路径，或在「添加服务」中手动配置。
        </>
      }
    />
  ) : emptySource && activeSource ? (
    <EmptyState
      compact
      icon={<FolderSearch aria-hidden="true" size={24} />}
      title="没有可导入的 MCP 服务"
      description={
        <>
          已读取 <code className="mono">{activeSource.paths.join('、')}</code>，但其中没有 MCP 服务定义。可在「添加服务」中手动配置。
        </>
      }
    />
  ) : manual && preview && candidates.length === 0 ? (
    <EmptyState
      compact
      icon={<FolderSearch aria-hidden="true" size={24} />}
      title="没有可导入的 MCP 服务"
      description="解析成功，但没有发现 MCP 服务定义；请检查 JSON 结构（如 mcpServers / servers）。"
    />
  ) : null;

  const listBlock = candidates.length > 0 ? (
    <>
      <div className="import-list-head">
        <span className="import-list-title">
          发现 {candidates.length} 个 MCP 服务
          {selectable.length > 0 && (
            <button type="button" className="link-btn" onClick={toggleAll}>
              {allSelected ? '取消全选' : '全选可选'}
            </button>
          )}
        </span>
        <span className="import-list-hint">导入后：已启用 · 不自动启动 · 已停止；点击服务上的「启动」后工具才可用</span>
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
              className={cx('import-row', isSel && 'is-checked', c.alreadyExists && 'is-exists')}
              title={c.alreadyExists ? '同名 MCP 服务已存在，将跳过' : candidateSummary(c)}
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
    </>
  ) : null;

  return (
    <Modal
      open={open}
      onClose={() => {
        if (!importing) {
          reqRef.current++;
          parseRef.current++;
          onClose();
        }
      }}
      title="导入 MCP"
      subtitle="从本机已安装客户端的 MCP 配置或自定义 JSON 导入为 StarUp 受管服务；导入后不会自动启动"
      width={680}
      footer={footer}
      ariaLabel="导入 MCP"
    >
      {sourcesError ? (
        <ErrorBanner message={sourcesError} onRetry={() => void loadSources()} />
      ) : sources === null ? (
        <div className="import-loading" role="status">
          <Spinner size={20} />
          <span>正在检测本机 MCP 配置…</span>
        </div>
      ) : (
        <div className="import-body">
          {chipsRow}
          {manualPanel}
          {pathsBlock}
          {emptyBlock}
          {listBlock}
          <InlineError message={importError} />
        </div>
      )}
    </Modal>
  );
}
