import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, Bot, Check, Clock, FolderOpen, GitBranch, Loader2, RefreshCw, Terminal, X } from 'lucide-react';
import { api, errMsg } from '../../api';
import { Drawer } from '../ui';
import { Markdown } from '../Markdown';
import { ProcessFoldGroup } from '../chat/ProcessFoldGroup';
import { buildChatRenderItems } from '../../lib/chatTurnGroups';
import { cx } from '../../lib/cx';
import { messageRole } from '../../lib/messageRole';
import { fmtTime } from '../../lib/taskStatusText';
import type { UiMessage, UiToolCall, WorkflowWorker } from '../../types';
import { statusMeta } from './teamConstellationModel';

interface TeamWorkerDetailProps {
  worker: WorkflowWorker | null;
  onClose: () => void;
}

function toolCallTitle(call: UiToolCall): string {
  const result = (call.result ?? '').trim();
  if (result) return result.length > 360 ? `${result.slice(0, 360)}…` : result;
  const args = (call.arguments ?? '').trim();
  return args.length > 360 ? `${args.slice(0, 360)}…` : args;
}

/** 工具调用 chips（运行中 / 成功 / 失败三态），消息行与折叠展开体内的过程步骤共用。 */
function ToolChips({ toolCalls }: { toolCalls: UiToolCall[] }) {
  if (toolCalls.length === 0) return null;
  return (
    <div className="tc-tool-list">
      {toolCalls.map((call) => (
        <span
          key={call.id}
          className={cx('tc-tool-chip', call.success === false && 'is-fail')}
          title={toolCallTitle(call)}
        >
          {call.success === false ? (
            <X aria-hidden="true" size={11} />
          ) : call.success ? (
            <Check aria-hidden="true" size={11} />
          ) : (
            <Loader2 aria-hidden="true" size={11} className="tc-spin" />
          )}
          <Terminal aria-hidden="true" size={11} />
          {call.name}
        </span>
      ))}
    </div>
  );
}

/** 过程消息里的非空思考文本（纯空白视为没有）。 */
function nonEmptyReasoning(message: UiMessage): string | null {
  const reasoning = message.reasoning;
  return typeof reasoning === 'string' && reasoning.trim().length > 0 ? reasoning : null;
}

/** 折叠展开体内的轻量「思考过程」文本块。 */
function ReasoningBlock({ text }: { text: string }) {
  return (
    <div className="tc-process-reasoning">
      <div className="tc-process-reasoning-label">思考过程</div>
      <div className="tc-process-reasoning-text">{text}</div>
    </div>
  );
}

function MessageRow({ message }: { message: UiMessage }) {
  const role = messageRole(message);
  const isUser = role === 'user';
  const isError = role === 'error';
  const isSystem = role === 'system';
  const toolCalls = message.toolCalls ?? [];
  const content = (message.content ?? '').trim();
  return (
    <li className={cx('tc-msg', isUser ? 'is-user' : isError ? 'is-error' : isSystem ? 'is-system' : 'is-agent')}>
      <div className="tc-msg-head">
        <span className="tc-msg-role">
          {isUser ? '总控 → 子代理' : isError ? '执行错误' : isSystem ? '系统通知' : '子代理 → 总控'}
        </span>
        {message.createdAt > 0 && <span className="tc-msg-time">{fmtTime(message.createdAt)}</span>}
      </div>
      {content && (
        <div className="tc-msg-text">
          <Markdown content={content} />
        </div>
      )}
      <ToolChips toolCalls={toolCalls} />
      {message.stopped && <div className="tc-msg-meta">已停止生成</div>}
    </li>
  );
}

/**
 * 折叠展开体里的一步过程：思考文本块 + 正文 Markdown + 工具 chips + 已停止标记。
 * 用 div 而非 li（位于折叠体的 div 内），沿用 .tc-msg-text / .tc-tool-list 保证与消息行同样式。
 */
function ProcessStep({ message }: { message: UiMessage }) {
  const reasoning = nonEmptyReasoning(message);
  const content = (message.content ?? '').trim();
  return (
    <div className="process-step tc-process-step">
      {reasoning && <ReasoningBlock text={reasoning} />}
      {content && (
        <div className="tc-msg-text">
          <Markdown content={content} />
        </div>
      )}
      <ToolChips toolCalls={message.toolCalls ?? []} />
      {message.stopped && <div className="tc-msg-meta">已停止生成</div>}
    </div>
  );
}

export function TeamWorkerDetail({ worker, onClose }: TeamWorkerDetailProps) {
  const open = !!worker;
  const sessionId = worker?.sessionId ?? null;
  const [messages, setMessages] = useState<UiMessage[]>([]);
  // 该子代理会话是否仍在运行（来自 api.getMessages 的 running）：运行中的尾组不折叠。
  const [running, setRunning] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [refreshedAt, setRefreshedAt] = useState(0);
  const busyRef = useRef(false);
  const workerKey = worker ? `${worker.id}:${sessionId ?? ''}` : '';

  useEffect(() => {
    setMessages([]);
    setRunning(false);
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
        setRunning(!!res.running);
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
      setRunning(false);
    };
  }, [workerKey, sessionId]);

  const meta = statusMeta(worker?.status ?? 'queued');
  const visibleMessages = useMemo(() => messages.slice(-60), [messages]);
  // 可见窗口内按同一 runId 折叠执行过程：已产出最终回答的一轮收成 process 项；
  // 已结束但没有最终回答的组折叠前缀并把最后一条单独留在外面；运行中的尾组不折叠（running）。
  // process 项 key 含折叠范围末条 id，3 秒轮询刷新时保持稳定，已展开的折叠条不会收起。
  const renderItems = useMemo(() => buildChatRenderItems(visibleMessages, { running }), [visibleMessages, running]);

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
            <span className={cx('tc-detail-avatar', `is-${meta.tone}`)} aria-hidden="true">
              <Bot aria-hidden="true" size={20} />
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
              <AlertTriangle aria-hidden="true" size={14} />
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
                  <GitBranch aria-hidden="true" size={12} /> 独立分支
                </span>
                <code>{worker.branch || '共享任务工作目录'}</code>
              </div>
              <div className="tc-detail-fact">
                <span className="tc-detail-fact-label">
                  <FolderOpen aria-hidden="true" size={12} /> 工作目录
                </span>
                <code title={worker.cwd}>{worker.cwd || '—'}</code>
              </div>
              <div className="tc-detail-fact">
                <span className="tc-detail-fact-label">
                  <Clock aria-hidden="true" size={12} /> 最近更新
                </span>
                <span>{fmtTime(worker.updatedAt || worker.createdAt)}</span>
              </div>
              <div className="tc-detail-fact">
                <span className="tc-detail-fact-label">
                  <Clock aria-hidden="true" size={12} /> 创建 / 合并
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
                    <Loader2 aria-hidden="true" size={12} className="tc-spin" /> 正在执行
                  </span>
                )}
              </div>
              {worker.report ? (
                <div className="tc-detail-report">
                  <Markdown content={worker.report} />
                </div>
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
                      setRunning(!!res.running);
                      setError(null);
                      setRefreshedAt(Date.now());
                    })
                    .catch((err) => setError(errMsg(err)))
                    .finally(() => setLoading(false));
                }}
                disabled={!sessionId || loading}
                title="刷新该子代理的执行记录"
              >
                <RefreshCw aria-hidden="true" size={12} className={cx(loading && 'tc-spin')} /> 刷新
              </button>
            </div>

            {!sessionId && (
              <p className="tc-detail-placeholder">子代理尚未创建独立会话，暂时没有可查看的执行记录。</p>
            )}
            {sessionId && loading && messages.length === 0 && (
              <p className="tc-detail-placeholder">
                <Loader2 aria-hidden="true" size={13} className="tc-spin" /> 正在读取子代理执行记录…
              </p>
            )}
            {sessionId && error && (
              <p className="tc-detail-inline-error">
                <AlertTriangle aria-hidden="true" size={12} /> {error}
              </p>
            )}
            {sessionId && !loading && !error && messages.length === 0 && (
              <p className="tc-detail-placeholder">还没有消息记录。任务派发后，子代理的思考与工具调用会出现在这里。</p>
            )}
            {renderItems.length > 0 && (
              <ul className="tc-msg-list">
                {renderItems.map((item) => {
                  if (item.kind === 'message') {
                    return <MessageRow key={item.key} message={item.message} />;
                  }
                  // 已折叠的一轮：.tc-msg-list 是 ul，折叠条用 li 包住；折叠条外照常展示最终回答。
                  // 未以最终回答收尾的组没有 item.final：折叠条外不再附带消息行（最后一条由 message 项负责）。
                  const finalReasoning = item.final ? nonEmptyReasoning(item.final) : null;
                  return (
                    <Fragment key={item.key}>
                      <li className="tc-msg-fold-item">
                        <ProcessFoldGroup stats={item.stats} className="tc-process-fold">
                          {item.process.map((m) => (
                            <ProcessStep key={m.id} message={m} />
                          ))}
                          {finalReasoning && (
                            <div className="process-step tc-process-step">
                              <ReasoningBlock text={finalReasoning} />
                            </div>
                          )}
                        </ProcessFoldGroup>
                      </li>
                      {item.final && <MessageRow message={item.final} />}
                    </Fragment>
                  );
                })}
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
