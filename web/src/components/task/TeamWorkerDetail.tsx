import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { AlertTriangle, Check, Clock, FolderOpen, GitBranch, Loader2, RefreshCw, Terminal, X } from 'lucide-react';
import { api, errMsg } from '../../api';
import { Drawer } from '../ui';
import { cx } from '../../lib/cx';
import { fmtTime } from '../../lib/taskStatusText';
import type { UiMessage, UiToolCall, WorkflowWorker } from '../../types';
import { PALETTES, hashString, statusMeta, type Palette } from './teamConstellationModel';

interface TeamWorkerDetailProps {
  worker: WorkflowWorker | null;
  onClose: () => void;
}

function paletteFor(worker: WorkflowWorker): Palette {
  return PALETTES[hashString(worker.id) % PALETTES.length];
}

function toolCallTitle(call: UiToolCall): string {
  const result = (call.result ?? '').trim();
  if (result) return result.length > 360 ? `${result.slice(0, 360)}…` : result;
  const args = (call.arguments ?? '').trim();
  return args.length > 360 ? `${args.slice(0, 360)}…` : args;
}

function MessageRow({ message }: { message: UiMessage }) {
  const isUser = message.role === 'user';
  const isError = message.role === 'error';
  const toolCalls = message.toolCalls ?? [];
  const content = (message.content ?? '').trim();
  return (
    <li className={cx('tc-msg', isUser ? 'is-user' : isError ? 'is-error' : 'is-agent')}>
      <div className="tc-msg-head">
        <span className="tc-msg-role">
          {isUser ? '总控 → 子代理' : isError ? '执行错误' : '子代理 → 总控'}
        </span>
        {message.createdAt > 0 && <span className="tc-msg-time">{fmtTime(message.createdAt)}</span>}
      </div>
      {content && <div className="tc-msg-text">{content}</div>}
      {toolCalls.length > 0 && (
        <div className="tc-tool-list">
          {toolCalls.map((call) => (
            <span
              key={call.id}
              className={cx('tc-tool-chip', call.success === false && 'is-fail')}
              title={toolCallTitle(call)}
            >
              {call.success === false ? (
                <X size={11} />
              ) : call.success ? (
                <Check size={11} />
              ) : (
                <Loader2 size={11} className="tc-spin" />
              )}
              <Terminal size={11} />
              {call.name}
            </span>
          ))}
        </div>
      )}
      {message.stopped && <div className="tc-msg-meta">已停止生成</div>}
    </li>
  );
}

export function TeamWorkerDetail({ worker, onClose }: TeamWorkerDetailProps) {
  const open = !!worker;
  const sessionId = worker?.sessionId ?? null;
  const [messages, setMessages] = useState<UiMessage[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [refreshedAt, setRefreshedAt] = useState(0);
  const busyRef = useRef(false);
  const workerKey = worker ? `${worker.id}:${sessionId ?? ''}` : '';

  useEffect(() => {
    setMessages([]);
    setError(null);
    setLoading(false);
    setRefreshedAt(0);
    if (!workerKey || !sessionId) return;
    let alive = true;
    const load = async (spinner: boolean) => {
      if (busyRef.current) return;
      busyRef.current = true;
      if (spinner) setLoading(true);
      try {
        const res = await api.getMessages(sessionId);
        if (!alive) return;
        setMessages(res.messages ?? []);
        setError(null);
        setRefreshedAt(Date.now());
      } catch (err) {
        if (alive) setError(errMsg(err));
      } finally {
        busyRef.current = false;
        if (alive && spinner) setLoading(false);
      }
    };
    void load(true);
    const timer = window.setInterval(() => {
      if (document.visibilityState !== 'hidden') void load(false);
    }, 3000);
    return () => {
      alive = false;
      window.clearInterval(timer);
      busyRef.current = false;
    };
  }, [workerKey, sessionId]);

  const palette = useMemo(() => (worker ? paletteFor(worker) : PALETTES[0]), [worker]);
  const meta = statusMeta(worker?.status ?? 'queued');
  const visibleMessages = useMemo(() => messages.slice(-60), [messages]);

  return (
    <Drawer
      open={open}
      onClose={onClose}
      width={560}
      ariaLabel={worker ? `子代理「${worker.name}」执行详情` : '子代理执行详情'}
      headerClassName="tc-detail-drawer-head"
      bodyClassName="tc-detail-body"
      header={
        worker ? (
          <div className="tc-detail-head">
            <span
              className="tc-detail-orb"
              style={
                {
                  '--tc-core': palette.core,
                  '--tc-hi': palette.hi,
                  '--tc-glow': palette.glow,
                  '--tc-ring': palette.ring,
                } as CSSProperties
              }
              aria-hidden="true"
            >
              <span />
            </span>
            <div className="tc-detail-title">
              <div className="tc-detail-name-row">
                <h2>{worker.name}</h2>
                <span className={cx('tc-status-pill', `is-${meta.tone}`)}>
                  <i />
                  {meta.label}
                </span>
              </div>
              <p>
                {worker.role || '子代理'}
                {worker.branch ? ` · ${worker.branch}` : ' · 共享工作目录'}
              </p>
            </div>
          </div>
        ) : (
          <span />
        )
      }
    >
      {worker && (
        <div className="tc-detail">
          {worker.error && (
            <div className="tc-detail-error" role="alert">
              <AlertTriangle size={14} />
              <div>
                <strong>执行错误</strong>
                <p>{worker.error}</p>
              </div>
            </div>
          )}

          <section className="tc-detail-section">
            <div className="tc-detail-grid">
              <div className="tc-detail-fact">
                <span className="tc-detail-fact-label">
                  <GitBranch size={12} /> 独立分支
                </span>
                <code>{worker.branch || '共享任务工作目录'}</code>
              </div>
              <div className="tc-detail-fact">
                <span className="tc-detail-fact-label">
                  <FolderOpen size={12} /> 工作目录
                </span>
                <code title={worker.cwd}>{worker.cwd || '—'}</code>
              </div>
              <div className="tc-detail-fact">
                <span className="tc-detail-fact-label">
                  <Clock size={12} /> 最近更新
                </span>
                <span>{fmtTime(worker.updatedAt || worker.createdAt)}</span>
              </div>
              <div className="tc-detail-fact">
                <span className="tc-detail-fact-label">
                  <Clock size={12} /> 创建 / 合并
                </span>
                <span>
                  {fmtTime(worker.createdAt)}
                  {worker.mergedAt ? ` → ${fmtTime(worker.mergedAt)}` : ''}
                </span>
              </div>
            </div>
          </section>

          {(worker.report || worker.status === 'running') && (
            <section className="tc-detail-section">
              <div className="tc-detail-section-head">
                <h3>汇报摘要</h3>
                {worker.status === 'running' && (
                  <span className="tc-detail-running">
                    <Loader2 size={12} className="tc-spin" /> 正在执行
                  </span>
                )}
              </div>
              {worker.report ? (
                <div className="tc-detail-report">{worker.report}</div>
              ) : (
                <p className="tc-detail-placeholder">子代理仍在执行，完成后会在这里给出汇报。</p>
              )}
            </section>
          )}

          <section className="tc-detail-section">
            <div className="tc-detail-section-head">
              <h3>执行记录</h3>
              <button
                type="button"
                className="tc-detail-refresh"
                onClick={() => {
                  if (!sessionId) return;
                  busyRef.current = false;
                  setLoading(true);
                  api
                    .getMessages(sessionId)
                    .then((res) => {
                      setMessages(res.messages ?? []);
                      setError(null);
                      setRefreshedAt(Date.now());
                    })
                    .catch((err) => setError(errMsg(err)))
                    .finally(() => setLoading(false));
                }}
                disabled={!sessionId || loading}
                title="刷新该子代理的执行记录"
              >
                <RefreshCw size={12} className={cx(loading && 'tc-spin')} /> 刷新
              </button>
            </div>

            {!sessionId && (
              <p className="tc-detail-placeholder">子代理尚未创建独立会话，暂时没有可查看的执行记录。</p>
            )}
            {sessionId && loading && messages.length === 0 && (
              <p className="tc-detail-placeholder">
                <Loader2 size={13} className="tc-spin" /> 正在读取子代理执行记录…
              </p>
            )}
            {sessionId && error && (
              <p className="tc-detail-inline-error">
                <AlertTriangle size={12} /> {error}
              </p>
            )}
            {sessionId && !loading && !error && messages.length === 0 && (
              <p className="tc-detail-placeholder">还没有消息记录。任务派发后，子代理的思考与工具调用会出现在这里。</p>
            )}
            {visibleMessages.length > 0 && (
              <ul className="tc-msg-list">
                {visibleMessages.map((message) => (
                  <MessageRow key={message.id} message={message} />
                ))}
              </ul>
            )}
            {refreshedAt > 0 && (
              <p className="tc-detail-footnote">
                最近同步 {fmtTime(refreshedAt)} · 打开详情期间每 3 秒自动刷新
              </p>
            )}
          </section>
        </div>
      )}
    </Drawer>
  );
}
