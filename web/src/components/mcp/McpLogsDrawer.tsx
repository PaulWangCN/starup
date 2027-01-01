import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Copy, RefreshCw, ScrollText } from 'lucide-react';
import { api, errMsg } from '../../api';
import type { McpLog, McpServer } from '../../types';
import { useToast } from '../ToastProvider';
import { Button, Drawer, EmptyState, ErrorBanner, Spinner } from '../ui';
import { copyText } from '../../lib/clipboard';
import { formatClock, formatDateTime } from '../../lib/format';
import { cx } from '../../lib/cx';

export interface McpLogsDrawerProps {
  server: McpServer | null;
  onClose: () => void;
}

const LEVEL_LABEL: Record<McpLog['level'], string> = {
  info: 'INFO',
  warn: 'WARN',
  error: 'ERROR',
};

const STATUS_LABEL: Record<string, string> = {
  running: '运行中',
  stopped: '已停止',
  starting: '启动中',
  error: '异常',
};

export function McpLogsDrawer({ server, onClose }: McpLogsDrawerProps) {
  const toast = useToast();
  const open = !!server;
  const serverId = server?.id ?? null;
  const [logs, setLogs] = useState<McpLog[]>([]);
  const [status, setStatus] = useState<string>('stopped');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [refreshedAt, setRefreshedAt] = useState<number | null>(null);

  const [following, setFollowing] = useState(true);

  const listRef = useRef<HTMLDivElement | null>(null);
  const autoFollowRef = useRef(true);
  const reqRef = useRef(0);

  const applyFollowing = (v: boolean) => {
    autoFollowRef.current = v;
    setFollowing((prev) => (prev === v ? prev : v));
  };

  const load = useCallback(
    async (silent: boolean) => {
      if (!serverId) return;
      const reqId = ++reqRef.current;
      if (!silent) {
        setLoading(true);
        setError(null);
      }
      try {
        const res = await api.getMcpLogs(serverId);
        if (reqId !== reqRef.current) return;
        setLogs(res.logs);
        if (Array.isArray(res.runtime?.tools)) setStatus(res.runtime.status);
        setRefreshedAt(Date.now());
        if (!silent) setError(null);
      } catch (e) {
        if (reqId !== reqRef.current) return;
        if (!silent) setError(errMsg(e, '读取日志失败'));
      } finally {
        if (reqId === reqRef.current && !silent) setLoading(false);
      }
    },
    [serverId],
  );

  useEffect(() => {
    if (!serverId) {
      reqRef.current++;
      return;
    }
    autoFollowRef.current = true;
    setFollowing(true);
    setLogs([]);
    setStatus(server?.runtime.status ?? 'stopped');
    setRefreshedAt(null);
    void load(false);
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void load(true);
    }, 2000);
    return () => {
      window.clearInterval(timer);
      reqRef.current++;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [serverId, load]);

  useEffect(() => {
    if (!open) return;
    if (server) setStatus(server.runtime.status);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, server?.runtime.status]);

  useEffect(() => {
    const el = listRef.current;
    if (!el) return;
    if (autoFollowRef.current) {
      el.scrollTop = el.scrollHeight;
    }
  }, [logs]);

  const text = useMemo(
    () =>
      logs
        .map((l) => `${new Date(l.ts).toLocaleString('zh-CN')} [${LEVEL_LABEL[l.level] ?? l.level}] ${l.message}`)
        .join('\n'),
    [logs],
  );

  const handleScroll = () => {
    const el = listRef.current;
    if (!el) return;
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
    autoFollowRef.current = atBottom;
    setFollowing((prev) => (prev === atBottom ? prev : atBottom));
  };

  const copyAll = async () => {
    if (logs.length === 0) return;
    const ok = await copyText(text);
    if (ok) toast.success(`已复制 ${logs.length} 条日志`);
    else toast.error('复制失败，请手动选择文本复制');
  };

  return (
    <Drawer
      open={open}
      onClose={onClose}
      width={620}
      title={server ? `日志 · ${server.name}` : '日志'}
      subtitle={
        server
          ? `传输 ${server.transport} · 状态 ${STATUS_LABEL[status] ?? status}${refreshedAt ? ` · 更新于 ${formatClock(refreshedAt)}` : ''}`
          : undefined
      }
      footer={
        <>
          <span className="modal-foot-note">每 2 秒自动刷新（仅页面可见时）· 最多保留最近 200 条</span>
          <Button variant="secondary" icon={<RefreshCw aria-hidden="true" size={14} />} onClick={() => void load(false)} loading={loading && logs.length > 0}>
            刷新
          </Button>
          <Button variant="primary" icon={<Copy aria-hidden="true" size={14} />} disabled={logs.length === 0} onClick={() => void copyAll()}>
            复制全部
          </Button>
        </>
      }
      bodyClassName="mcp-logs-body"
      ariaLabel={server ? `${server.name} 运行日志` : 'MCP 运行日志'}
    >
      {error ? (
        <ErrorBanner message={error} onRetry={() => void load(false)} />
      ) : loading && logs.length === 0 ? (
        <div className="import-loading" role="status">
          <Spinner size={20} />
          <span>正在读取日志…</span>
        </div>
      ) : logs.length === 0 ? (
        <EmptyState
          compact
          icon={<ScrollText aria-hidden="true" size={24} />}
          title="暂无日志"
          description="启动服务后，stdout / stderr 输出与连接状态会显示在这里。"
        />
      ) : (
        <>
          <div className="mcp-logs-toolbar">
            <span className="mcp-logs-count">共 {logs.length} 条</span>
            {!following && (
              <button
                type="button"
                className="link-btn mcp-logs-follow"
                onClick={() => {
                  applyFollowing(true);
                  const el = listRef.current;
                  if (el) el.scrollTop = el.scrollHeight;
                  void load(true);
                }}
              >
                自动跟随已暂停 · 跳到最新
              </button>
            )}
          </div>
          <div className="log-list" ref={listRef} onScroll={handleScroll} tabIndex={0} role="log" aria-label="日志内容">
            {logs.map((l, i) => (
              <div key={`${l.ts}-${i}`} className={cx('log-line', `is-${l.level}`)}>
                <span className="log-time mono" title={formatDateTime(l.ts)}>
                  {formatClock(l.ts)}
                </span>
                <span className="log-level mono">{LEVEL_LABEL[l.level] ?? l.level}</span>
                <span className="log-msg">{l.message}</span>
              </div>
            ))}
          </div>
        </>
      )}
    </Drawer>
  );
}
