import { useCallback, useEffect, useRef, useState } from 'react';
import '../styles/mcp.css';
import {
  AlertTriangle,
  Download,

  Pencil,
  Play,
  Plug,
  Plus,
  RefreshCw,
  RotateCcw,
  ScrollText,
  Square,
  Trash2,
} from 'lucide-react';
import { api, errMsg } from '../api';
import type { McpServer } from '../types';
import { useToast } from '../components/ToastProvider';
import { Badge, Button, ConfirmDialog, EmptyState, ErrorBanner, IconButton, Switch } from '../components/ui';
import { useInvalidate } from '../lib/events';
import { cx } from '../lib/cx';
import { formatDuration } from '../lib/format';
import { McpModal } from '../components/mcp/McpModal';
import { McpImportModal } from '../components/mcp/McpImportModal';
import { McpLogsDrawer } from '../components/mcp/McpLogsDrawer';

type RuntimeStatus = McpServer['runtime']['status'];
type BusyAction = 'start' | 'stop' | 'restart' | 'enabled' | 'autoStart' | 'delete';

interface BusyState {
  id: string;
  action: BusyAction;
}

const STATUS_LABEL: Record<RuntimeStatus, string> = {
  running: '运行中',
  stopped: '已停止',
  starting: '启动中',
  error: '异常',
};

const STATUS_VARIANT: Record<RuntimeStatus, 'success' | 'neutral' | 'warn' | 'danger'> = {
  running: 'success',
  stopped: 'neutral',
  starting: 'warn',
  error: 'danger',
};

function endpointOf(server: McpServer): string {
  if (server.transport === 'stdio') {
    return [server.command || '（未配置命令）', ...(server.args ?? [])].join(' ');
  }
  return server.url || '（未配置 URL）';
}

function extraMetaOf(server: McpServer): string[] {
  const extras: string[] = [];
  if (server.transport === 'stdio') {
    extras.push(`cwd ${server.cwd || '默认'}`);
    const envCount = Object.keys(server.env ?? {}).length;
    if (envCount > 0) extras.push(`env ${envCount} 项`);
  } else {
    const headerCount = Object.keys(server.headers ?? {}).length;
    if (headerCount > 0) extras.push(`headers ${headerCount} 项`);
  }
  return extras;
}

export function McpPage({ embedded = false }: { embedded?: boolean } = {}) {
  const toast = useToast();
  const [servers, setServers] = useState<McpServer[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<BusyState | null>(null);
  const busyRef = useRef<BusyState | null>(null);
  busyRef.current = busy;

  const [modalOpen, setModalOpen] = useState(false);
  const [editing, setEditing] = useState<McpServer | null>(null);
  const [importOpen, setImportOpen] = useState(false);
  const [deleting, setDeleting] = useState<McpServer | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [logsId, setLogsId] = useState<string | null>(null);

  const reqRef = useRef(0);

  const load = useCallback(async (silent = false) => {
    const reqId = ++reqRef.current;
    if (!silent) {
      setLoading(true);
      setError(null);
    }
    try {
      const res = await api.getMcp();
      if (reqId !== reqRef.current) return;
      setServers(res.servers);
      setError(null);
    } catch (e) {
      if (reqId !== reqRef.current) return;
      if (!silent) setError(errMsg(e, '加载 MCP 服务失败'));
    } finally {
      if (reqId === reqRef.current && !silent) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  useInvalidate(['mcp'], () => void load(true));

  const hasLive = !!servers?.some((s) => s.runtime.status === 'running' || s.runtime.status === 'starting');
  useEffect(() => {
    if (!hasLive) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void load(true);
    }, 2000);
    return () => window.clearInterval(timer);
  }, [hasLive, load]);

  const list = servers ?? [];
  const runningCount = list.filter((s) => s.runtime.status === 'running').length;
  const startingCount = list.filter((s) => s.runtime.status === 'starting').length;
  const errorCount = list.filter((s) => s.runtime.status === 'error').length;
  const logsServer = logsId ? list.find((s) => s.id === logsId) ?? null : null;

  const runAction = async (server: McpServer, action: 'start' | 'stop' | 'restart') => {
    if (busyRef.current) return;
    if (action === 'start' && !server.enabled) {
      toast.info('该服务已停用，请先打开「启用」开关再启动');
      return;
    }
    setBusy({ id: server.id, action });
    try {
      const res =
        action === 'start'
          ? await api.startMcp(server.id)
          : action === 'stop'
            ? await api.stopMcp(server.id)
            : await api.restartMcp(server.id);
      const st = res.server?.runtime?.status;
      if (action === 'stop') {
        toast.success(`已停止「${server.name}」`);
      } else if (st === 'error') {
        toast.error(`「${server.name}」启动失败：${res.server.runtime.error || '未知错误'}（查看日志了解详情）`);
      } else if (st === 'running') {
        toast.success(
          action === 'restart'
            ? `已重启「${server.name}」，可用工具 ${res.server.runtime.tools.length} 个`
            : `「${server.name}」已启动，可用工具 ${res.server.runtime.tools.length} 个`,
        );
      } else {
        toast.info(
          action === 'restart'
            ? `正在重启「${server.name}」… 状态会自动刷新`
            : `正在启动「${server.name}」… 状态会自动刷新`,
        );
      }
    } catch (e) {
      toast.error(errMsg(e, action === 'start' ? '启动 MCP 服务失败' : action === 'stop' ? '停止 MCP 服务失败' : '重启 MCP 服务失败'));
    } finally {
      setBusy(null);
      await load(true);
    }
  };

  const updateFlag = async (server: McpServer, action: 'enabled' | 'autoStart', next: boolean) => {
    if (busyRef.current) return;
    setBusy({ id: server.id, action });
    try {
      const res = await api.updateMcp(server.id, { [action]: next });
      if (action === 'enabled') {
        if (next && res.server.enabled && res.server.autoStart && !res.server.runtime.status.startsWith('run')) {
          toast.success(`已启用「${server.name}」，已开启自动启动（Web 服务重启后生效）`);
        } else {
          toast.success(next ? `已启用「${server.name}」` : `已停用「${server.name}」，服务已停止`);
        }
      } else {
        toast.success(next ? `已为「${server.name}」开启自动启动` : `已关闭「${server.name}」的自动启动`);
      }
    } catch (e) {
      toast.error(errMsg(e, action === 'enabled' ? '更新启用状态失败' : '更新自动启动失败'));
    } finally {
      setBusy(null);
      await load(true);
    }
  };

  const confirmDelete = async () => {
    if (!deleting) return;
    const target = deleting;
    setBusy({ id: target.id, action: 'delete' });
    setDeleteError(null);
    try {
      await api.deleteMcp(target.id);
      toast.success(`已删除 MCP 服务「${target.name}」`);
      setDeleting(null);
      if (logsId === target.id) setLogsId(null);
      await load(true);
    } catch (e) {
      const msg = errMsg(e, '删除 MCP 服务失败');
      setDeleteError(msg);
      toast.error(msg);
    } finally {
      setBusy(null);
    }
  };

  const openCreate = () => {
    setEditing(null);
    setModalOpen(true);
  };

  const openEdit = (server: McpServer) => {
    setEditing(server);
    setModalOpen(true);
  };

  const handleSaved = (server: McpServer) => {
    setServers((prev) => {
      const cur = prev ?? [];
      return cur.some((s) => s.id === server.id)
        ? cur.map((s) => (s.id === server.id ? server : s))
        : [...cur, server];
    });
    void load(true);
  };

  const headActions = (
    <>
      <IconButton label="刷新 MCP 列表" variant="ghost" onClick={() => void load()} loading={loading && list.length > 0}>
        <RefreshCw aria-hidden="true" size={15} />
      </IconButton>
      <Button variant="secondary" icon={<Download aria-hidden="true" size={14} />} onClick={() => setImportOpen(true)}>
        从 OpenCode 导入
      </Button>
      <Button variant="primary" icon={<Plus aria-hidden="true" size={15} />} onClick={openCreate}>
        添加服务
      </Button>
    </>
  );

  const titleBadges = (
    <>
      <Badge variant="neutral" mono>
        共 {list.length} 个 · 运行中 {runningCount}
      </Badge>
      {startingCount > 0 && (
        <Badge variant="warn" dot>
          启动中 {startingCount}
        </Badge>
      )}
      {errorCount > 0 && (
        <Badge variant="danger" dot>
          异常 {errorCount}
        </Badge>
      )}
    </>
  );

  const headDesc =
    'stdio 由 StarUp 托管本地子进程；HTTP / SSE 仅做连接探测。只有 Tools 会注入模型，停用后立即停止并停止注入；工具变更会自动生效。';

  return (
    <div className={cx(!embedded && 'page', 'mcp-page', embedded && 'is-embedded')}>
      {embedded ? (
        <header className="mcp-embedded-head">
          <div className="embed-head">
            <div className="embed-head-main">
              <h2 className="embed-title">
                <span className="embed-icon" aria-hidden="true">
                  <Plug aria-hidden="true" size={16} />
                </span>
                MCP 服务
                {titleBadges}
              </h2>
              <p className="embed-desc">{headDesc}</p>
            </div>
            <div className="embed-head-side">{headActions}</div>
          </div>
        </header>
      ) : (
        <div className="page-head">
          <div className="page-head-main">
            <div className="page-title-row">
              <span className="page-title-icon" aria-hidden="true">
                <Plug aria-hidden="true" size={18} />
              </span>
              <h1 className="page-title">MCP 服务</h1>
              {titleBadges}
            </div>
            <p className="page-desc">{headDesc}</p>
          </div>
          <div className="page-actions">{headActions}</div>
        </div>
      )}

      {error && servers === null ? (
        <ErrorBanner message={error} onRetry={() => void load()} />
      ) : servers === null ? (
        <div className="mcp-list" aria-busy="true">
          {[0, 1].map((i) => (
            <div key={i} className="mcp-card mcp-card-skeleton">
              <div className="skeleton skeleton-line" style={{ width: '30%', height: 16 }} />
              <div className="skeleton skeleton-line" style={{ width: '70%' }} />
              <div className="skeleton skeleton-line" style={{ width: '45%' }} />
            </div>
          ))}
        </div>
      ) : list.length === 0 ? (
        <div className="mcp-empty">
          <EmptyState
            icon={<Plug aria-hidden="true" size={28} />}
            title="还没有 MCP 服务"
            description="MCP 服务为 Agent 提供外部工具（文件系统、数据库、搜索等）。添加 stdio 本地服务或 HTTP / SSE 远端服务，也可以从 OpenCode 配置一键导入。"
            action={
              <div className="empty-actions">
                <Button variant="primary" icon={<Plus aria-hidden="true" size={15} />} onClick={openCreate}>
                  添加服务
                </Button>
                <Button variant="secondary" icon={<Download aria-hidden="true" size={14} />} onClick={() => setImportOpen(true)}>
                  从 OpenCode 导入
                </Button>
              </div>
            }
          />
        </div>
      ) : (
        <div className="mcp-list">
          {list.map((server) => {
            const rt = server.runtime;
            const st = rt.status;
            const cardBusy = busy?.id === server.id ? busy.action : null;
            const anyBusy = !!busy;
            const tools = rt.tools ?? [];
            const extras = extraMetaOf(server);
            return (
              <article
                key={server.id}
                className={cx(
                  'mcp-card',
                  `mcp-status-${st}`,
                  !server.enabled && 'is-disabled',
                  cardBusy && 'is-busy',
                )}
              >
                <div className="mcp-card-head">
                  <div className="mcp-card-heading">
                    <div className="mcp-card-title-row">
                      <span className={cx('mcp-status-dot', `is-${st}`)} aria-hidden="true" />
                      <h2 className="mcp-card-name">{server.name}</h2>
                      <Badge variant={STATUS_VARIANT[st]} dot>
                        {STATUS_LABEL[st]}
                      </Badge>
                      <Badge variant="outline" mono>
                        {server.transport}
                      </Badge>
                      {!server.enabled && <Badge variant="neutral">已停用</Badge>}
                      {rt.pid != null && st !== 'stopped' && (
                        <span className="mcp-card-pid mono" title="子进程 PID">
                          PID {rt.pid}
                        </span>
                      )}
                      {rt.startedAt && st === 'running' && (
                        <span className="mcp-card-uptime" title="已运行">
                          {formatDuration(Date.now() - rt.startedAt)}
                        </span>
                      )}
                    </div>
                    <code className="mcp-endpoint mono" title={endpointOf(server)}>
                      {endpointOf(server)}
                    </code>
                    {extras.length > 0 && <div className="mcp-extra mono">{extras.join(' · ')}</div>}
                  </div>
                  <div className="mcp-card-switches">
                    <div className="mcp-inline-switch">
                      <span className="mcp-inline-switch-label">启用</span>
                      <Switch
                        checked={server.enabled}
                        loading={cardBusy === 'enabled'}
                        disabled={anyBusy && cardBusy !== 'enabled'}
                        label={`启用 MCP 服务 ${server.name}`}
                        onChange={(next) => void updateFlag(server, 'enabled', next)}
                      />
                    </div>
                    <div className="mcp-inline-switch">
                      <span className="mcp-inline-switch-label">自动启动</span>
                      <Switch
                        checked={server.autoStart}
                        loading={cardBusy === 'autoStart'}
                        disabled={anyBusy && cardBusy !== 'autoStart'}
                        label={`为 ${server.name} 开启自动启动`}
                        onChange={(next) => void updateFlag(server, 'autoStart', next)}
                      />
                    </div>
                  </div>
                </div>

                {st === 'error' && (
                  <div className="callout callout-danger mcp-error" role="alert">
                    <AlertTriangle size={15} aria-hidden="true" />
                    <div className="callout-sub">
                      <strong>服务异常</strong>
                      <span>{rt.error || '未知错误，请查看日志。'}</span>
                    </div>
                  </div>
                )}

                {st === 'starting' && (
                  <div className="callout callout-info mcp-starting" role="status">
                    <RefreshCw size={14} className="spin" aria-hidden="true" />
                    <div className="callout-sub">
                      <strong>正在连接并获取工具…</strong>
                      <span>状态每 2 秒自动刷新，通常数秒内完成。</span>
                    </div>
                  </div>
                )}

                <div className="mcp-tools">
                  <div className="mcp-tools-head">
                    <span className="mcp-tools-title">工具</span>
                    {st === 'running' ? (
                      <Badge variant={tools.length > 0 ? 'accent' : 'neutral'} mono>
                        {tools.length} 个
                      </Badge>
                    ) : (
                      <span className="mcp-tools-hint">
                        {st === 'starting'
                          ? '启动完成后显示可用工具'
                          : st === 'error'
                            ? '启动失败，暂无可用工具'
                            : '服务启动后显示可用工具'}
                      </span>
                    )}
                  </div>
                  {st === 'running' && tools.length > 0 && (
                    <div className="mcp-tool-chips">
                      {tools.map((t) => (
                        <span key={t.name} className="mcp-tool-chip mono" title={t.description || t.name}>
                          {t.name}
                        </span>
                      ))}
                    </div>
                  )}
                  {st === 'running' && tools.length === 0 && (
                    <span className="mcp-tools-hint">服务已连接，但没有声明任何工具</span>
                  )}
                </div>

                <div className="mcp-card-foot">
                  <div className="mcp-card-actions">
                    {st === 'running' && (
                      <Button
                        variant="secondary"
                        size="sm"
                        icon={<Square aria-hidden="true" size={12} />}
                        loading={cardBusy === 'stop'}
                        disabled={anyBusy && cardBusy !== 'stop'}
                        onClick={() => void runAction(server, 'stop')}
                      >
                        停止
                      </Button>
                    )}
                    {(st === 'running' || st === 'starting') && (
                      <Button
                        variant="secondary"
                        size="sm"
                        icon={<RotateCcw aria-hidden="true" size={13} />}
                        loading={cardBusy === 'restart'}
                        disabled={(anyBusy && cardBusy !== 'restart') || st === 'starting'}
                        onClick={() => void runAction(server, 'restart')}
                      >
                        重启
                      </Button>
                    )}
                    {(st === 'stopped' || st === 'error') && (
                      <Button
                        variant={st === 'error' ? 'secondary' : 'primary'}
                        size="sm"
                        icon={<Play aria-hidden="true" size={13} />}
                        loading={cardBusy === 'start'}
                        disabled={(anyBusy && cardBusy !== 'start') || !server.enabled}
                        title={!server.enabled ? '服务已停用，请先启用' : undefined}
                        onClick={() => void runAction(server, 'start')}
                      >
                        {st === 'error' ? '重新启动' : '启动'}
                      </Button>
                    )}
                    <Button
                      variant="ghost"
                      size="sm"
                      icon={<ScrollText aria-hidden="true" size={13} />}
                      onClick={() => setLogsId(server.id)}
                    >
                      日志{server.logs?.length ? ` (${server.logs.length})` : ''}
                    </Button>
                    <Button variant="ghost" size="sm" icon={<Pencil aria-hidden="true" size={13} />} onClick={() => openEdit(server)}>
                      编辑
                    </Button>
                    <Button
                      variant="danger-ghost"
                      size="sm"
                      icon={<Trash2 aria-hidden="true" size={13} />}
                      onClick={() => {
                        setDeleteError(null);
                        setDeleting(server);
                      }}
                    >
                      删除
                    </Button>
                  </div>
                  <span className="mcp-card-hint">
                    {!server.enabled
                      ? '已停用：不注入工具，也不允许启动'
                      : server.autoStart
                        ? 'Web 服务启动时自动启动'
                        : '仅手动启动'}
                  </span>
                </div>
              </article>
            );
          })}
        </div>
      )}

      <McpModal
        open={modalOpen}
        server={editing}
        onClose={() => setModalOpen(false)}
        onSaved={handleSaved}
      />

      <McpImportModal
        open={importOpen}
        onClose={() => setImportOpen(false)}
        onImported={() => {
          void load(true);
        }}
      />

      <McpLogsDrawer server={logsServer} onClose={() => setLogsId(null)} />

      <ConfirmDialog
        open={!!deleting}
        title={deleting ? `删除 MCP 服务「${deleting.name}」？` : '删除 MCP 服务？'}
        description="删除前会先停止服务（若正在运行），并从配置中移除该服务；Agent 中对该服务的勾选会同步失效。此操作不可撤销。"
        confirmLabel="删除服务"
        danger
        loading={busy?.action === 'delete'}
        error={deleteError}
        onClose={() => {
          if (busy?.action !== 'delete') {
            setDeleting(null);
            setDeleteError(null);
          }
        }}
        onConfirm={() => void confirmDelete()}
      >
        {deleting && (
          <div className="confirm-list">
            <div className="kv-row">
              <span className="kv-key">服务名称</span>
              <span className="kv-val mono">{deleting.name}</span>
            </div>
            <div className="kv-row">
              <span className="kv-key">传输方式</span>
              <span className="kv-val mono">{deleting.transport}</span>
            </div>
            <div className="kv-row">
              <span className="kv-key">当前状态</span>
              <span className="kv-val">{STATUS_LABEL[deleting.runtime.status]}</span>
            </div>
          </div>
        )}
      </ConfirmDialog>
    </div>
  );
}
