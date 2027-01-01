import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { CheckCircle2, ChevronDown, ChevronRight, Circle, Loader2, PauseCircle, RotateCcw, XCircle } from 'lucide-react';
import { api, errMsg } from '../../api';
import { buildChatRenderItems } from '../../lib/chatTurnGroups';
import { cx } from '../../lib/cx';
import { formatDuration } from '../../lib/format';
import { isErrorMessage, isSystemMessage, isUserMessage } from '../../lib/messageRole';
import type { LiveState, UiMessage, UiToolCall, WorkflowWorker } from '../../types';
import { Markdown } from '../Markdown';
import { Modal } from '../ui/Overlays';
import { ProcessFoldGroup } from './ProcessFoldGroup';
import type { AnyToolCall } from './ToolCallCard';
import {
  isWorkerRunningStatus,
  parseSubagentInfo,
  phaseLabel,
  resolveSubagentPhase,
  type SubagentInfo,
  type SubagentPhase,
} from '../../../../src/shared/subagentMeta';
import '../../styles/subagent.css';

const POLL_MS = 1500;
const TRANSCRIPT_LIMIT = 50;

function PhaseIcon({ phase, size = 14 }: { phase: SubagentPhase; size?: number }) {
  if (phase === 'running') return <Loader2 size={size} className="spin" aria-hidden="true" />;
  if (phase === 'failed') return <XCircle size={size} aria-hidden="true" />;
  if (phase === 'stopped') return <PauseCircle size={size} aria-hidden="true" />;
  return <CheckCircle2 size={size} aria-hidden="true" />;
}

interface SubagentRun {
  worker: WorkflowWorker | null;
  messages: UiMessage[];
  live: LiveState | null;
  loading: boolean;
  loadError: string | null;
  reload: () => void;
}

function useSubagentRun(info: SubagentInfo, taskSessionId: string | undefined): SubagentRun {
  const [worker, setWorker] = useState<WorkflowWorker | null>(null);
  const [messages, setMessages] = useState<UiMessage[]>([]);
  const [live, setLive] = useState<LiveState | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const reload = useCallback(() => setReloadKey((k) => k + 1), []);

  // 工作子代理：仅任务会话能查到 worker 状态；按 1.5s 轮询任务工作流直到终态。
  useEffect(() => {
    if (info.kind !== 'worker' || !taskSessionId || !info.workerId) return;
    let cancelled = false;
    let timer: number | undefined;
    let misses = 0;
    const load = async () => {
      try {
        const res = await api.getTaskWorkflow(taskSessionId);
        if (cancelled) return;
        const found = (res.workflow.workers ?? []).find((w) => w.id === info.workerId) ?? null;
        setWorker(found);
        if (found) {
          misses = 0;
          if (isWorkerRunningStatus(found.status)) timer = window.setTimeout(load, POLL_MS);
          return;
        }
        misses += 1;
        if (misses < 3) timer = window.setTimeout(load, POLL_MS);
      } catch {
        if (cancelled) return;
        misses += 1;
        if (misses < 3) timer = window.setTimeout(load, POLL_MS * 2);
      }
    };
    void load();
    return () => {
      cancelled = true;
      if (timer) window.clearTimeout(timer);
    };
  }, [info.kind, info.workerId, taskSessionId, reloadKey]);

  // 执行记录：有子会话 id（delegate 的 childSessionId / worker 的 sessionId）就拉取消息，运行中继续轮询。
  const targetSessionId = info.sessionId ?? worker?.sessionId ?? null;
  useEffect(() => {
    setMessages([]);
    setLive(null);
    setLoadError(null);
    if (!targetSessionId) {
      setLoading(false);
      return;
    }
    let cancelled = false;
    let timer: number | undefined;
    setLoading(true);
    const load = async () => {
      try {
        const res = await api.getMessages(targetSessionId);
        if (cancelled) return;
        setMessages(res.messages ?? []);
        setLive(res.live ?? null);
        setLoadError(null);
        setLoading(false);
        if (res.running || res.live) timer = window.setTimeout(load, POLL_MS);
      } catch (e) {
        if (cancelled) return;
        setLoadError(errMsg(e, '加载子代理执行记录失败'));
        setLoading(false);
      }
    };
    void load();
    return () => {
      cancelled = true;
      if (timer) window.clearTimeout(timer);
    };
  }, [targetSessionId, reloadKey]);

  return { worker, messages, live, loading, loadError, reload };
}

function countToolCalls(messages: UiMessage[], live: LiveState | null): number {
  let n = live?.toolCalls?.length ?? 0;
  for (const m of messages) n += m.toolCalls?.length ?? 0;
  return n;
}

export function SubagentCard({
  call,
  sessionId,
  sessionKind,
}: {
  call: AnyToolCall;
  sessionId?: string;
  sessionKind?: string;
}) {
  const info = useMemo(() => parseSubagentInfo(call), [call]);
  const taskSessionId = sessionKind === 'task' ? sessionId : undefined;
  const run = useSubagentRun(info, taskSessionId);
  const [open, setOpen] = useState(false);
  const phase = resolveSubagentPhase(call, info, run.worker);
  const label = phaseLabel(phase, run.worker);
  const toolCount = countToolCalls(run.messages, run.live);
  const duration = info.durationMs != null ? formatDuration(info.durationMs) : null;

  return (
    <div className={cx('subagent-card', `is-${phase}`)}>
      <button
        type="button"
        className="subagent-card-head"
        aria-haspopup="dialog"
        aria-label={`查看${info.kind === 'delegate' ? '只读子代理' : '工作子代理'}「${info.title}」详情（${label}）`}
        onClick={() => setOpen(true)}
      >
        <span className="subagent-status" aria-hidden="true">
          <PhaseIcon phase={phase} />
        </span>
        <span className="subagent-kind">{info.kind === 'delegate' ? '只读子代理' : '工作子代理'}</span>
        <span className="subagent-title" title={info.title}>
          {info.title}
        </span>
        <span className="subagent-state">{label}</span>
        {toolCount > 0 && <span className="subagent-meta">{toolCount} 次工具调用</span>}
        {info.model && <span className="subagent-meta subagent-model">{info.model}</span>}
        {duration && <span className="subagent-meta">{duration}</span>}
        <ChevronRight size={14} className="subagent-chev" aria-hidden="true" />
      </button>
      <SubagentDetailModal
        open={open}
        onClose={() => setOpen(false)}
        info={info}
        phase={phase}
        label={label}
        toolCount={toolCount}
        run={run}
      />
    </div>
  );
}

function SubagentDetailModal({
  open,
  onClose,
  info,
  phase,
  label,
  toolCount,
  run,
}: {
  open: boolean;
  onClose: () => void;
  info: SubagentInfo;
  phase: SubagentPhase;
  label: string;
  toolCount: number;
  run: SubagentRun;
}) {
  const [promptOpen, setPromptOpen] = useState(false);
  const duration = info.durationMs != null ? formatDuration(info.durationMs) : null;
  const resultText = info.kind === 'delegate' ? info.resultText : (run.worker?.report ?? null);
  const errorText = info.errorText ?? run.worker?.error ?? null;
  const hasTranscript = run.messages.length > 0 || !!run.live;
  const hasPrompt = !!(info.prompt || info.systemPrompt);

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={info.title}
      width={760}
      ariaLabel={`子代理详情：${info.title}`}
      bodyClassName="subagent-modal-body"
    >
      <div className={cx('subagent-detail', `is-${phase}`)}>
        <div className="subagent-status-line">
          <span className="subagent-status" aria-hidden="true">
            <PhaseIcon phase={phase} />
          </span>
          <span className="subagent-status-text">{label}</span>
          {toolCount > 0 && (
            <>
              <span className="subagent-sep" aria-hidden="true">·</span>
              <span>{toolCount} 次工具调用</span>
            </>
          )}
          {info.model && (
            <>
              <span className="subagent-sep" aria-hidden="true">·</span>
              <span className="subagent-mono">{info.model}</span>
            </>
          )}
          {duration && (
            <>
              <span className="subagent-sep" aria-hidden="true">·</span>
              <span className="subagent-mono">{duration}</span>
            </>
          )}
        </div>
        {(info.role || info.agentName) && (
          <div className="subagent-detail-meta">
            {info.role && <span>{info.role}</span>}
            {info.agentName && <span>{info.agentName}</span>}
          </div>
        )}
        {phase === 'failed' && errorText && (
          <div className="subagent-error" role="alert">
            {errorText}
          </div>
        )}
        {hasPrompt && (
          <section className="subagent-section">
            <button
              type="button"
              className="subagent-section-toggle"
              aria-expanded={promptOpen}
              onClick={() => setPromptOpen((v) => !v)}
            >
              <ChevronDown size={13} className={cx('subagent-section-chev', promptOpen && 'is-open')} aria-hidden="true" />
              提示词
            </button>
            {promptOpen && (
              <div className="subagent-prompt">
                {info.prompt && (
                  <div className="subagent-prompt-block">
                    <div className="subagent-block-label">任务</div>
                    <pre className="subagent-pre">{info.prompt}</pre>
                  </div>
                )}
                {info.systemPrompt && (
                  <div className="subagent-prompt-block">
                    <div className="subagent-block-label">临时专家提示词</div>
                    <pre className="subagent-pre">{info.systemPrompt}</pre>
                  </div>
                )}
              </div>
            )}
          </section>
        )}
        <section className="subagent-section">
          <div className="subagent-section-title">执行记录</div>
          {run.loading && !hasTranscript ? (
            <div className="subagent-placeholder">
              <Loader2 size={13} className="spin" aria-hidden="true" /> 正在加载执行记录…
            </div>
          ) : run.loadError ? (
            <div className="subagent-placeholder is-error">
              <span>{run.loadError}</span>
              <button type="button" className="subagent-retry" onClick={run.reload}>
                <RotateCcw size={12} aria-hidden="true" /> 重试
              </button>
            </div>
          ) : hasTranscript ? (
            <SubagentTranscript messages={run.messages} live={run.live} running={phase === 'running'} />
          ) : (
            <div className="subagent-placeholder">
              {phase === 'running' ? '子代理执行中，尚无执行记录…' : '暂无执行记录'}
            </div>
          )}
        </section>
        {resultText && (
          <section className="subagent-section">
            <div className="subagent-section-title">结果</div>
            <div className="subagent-result">
              <Markdown content={resultText} />
            </div>
          </section>
        )}
        {phase !== 'failed' && errorText && (
          <div className="subagent-error" role="alert">
            {errorText}
          </div>
        )}
      </div>
    </Modal>
  );
}

function SubagentTranscript({
  messages,
  live,
  running,
}: {
  messages: UiMessage[];
  live: LiveState | null;
  /** 子代理是否仍在运行：运行中的尾组不折叠 */
  running: boolean;
}) {
  // 运行中每 1.5s 轮询一次 messages：切片与分组都按 messages 记忆，避免每次渲染重新计算。
  const shown = useMemo(
    () => (messages.length > TRANSCRIPT_LIMIT ? messages.slice(-TRANSCRIPT_LIMIT) : messages),
    [messages],
  );
  // 执行过程折叠：同一 runId 的中间消息 + 最终回答收成一个 process 项；
  // 运行中的尾组不折叠（running 由 phase === 'running' 传入），实时进度不被收起；
  // 已结束但没有最终回答的组（被停止 / 输出达到长度上限 / 迭代用尽）折叠前缀，最后一条单独输出。
  const items = useMemo(() => buildChatRenderItems(shown, { running }), [shown, running]);
  const scrollRef = useRef<HTMLDivElement>(null);
  const [following, setFollowing] = useState(true);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !following) return;
    el.scrollTop = el.scrollHeight;
  }, [messages, live, following]);

  const onScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    setFollowing(el.scrollHeight - el.scrollTop - el.clientHeight < 48);
  };

  return (
    <div className="subagent-transcript">
      {messages.length > shown.length && (
        <div className="subagent-transcript-note">
          仅显示最近 {shown.length} 条记录（共 {messages.length} 条）
        </div>
      )}
      <div className="subagent-transcript-scroll" ref={scrollRef} onScroll={onScroll}>
        {items.map((item) => {
          if (item.kind === 'message') return <SubagentMessage key={item.key} message={item.message} />;
          // 已折叠的一轮：先折叠条（过程消息 + 最终回答自身的 reasoning），再在下方正常显示最终回答。
          // 未以最终回答收尾的组没有 item.final，折叠条下方不渲染任何东西（最后一条由 message 项负责）。
          // key 用 item.key（process:${runId}:${末条 id}），轮询刷新时保持展开状态不丢。
          const finalReasoning = item.final ? nonEmptyReasoning(item.final) : null;
          return (
            <Fragment key={item.key}>
              <ProcessFoldGroup stats={item.stats} className="subagent-process-fold">
                {item.process.map((m) => (
                  <SubagentProcessStep key={m.id} message={m} />
                ))}
                {finalReasoning && (
                  <div className="process-step subagent-process-step">
                    <SubagentReasoningText text={finalReasoning} />
                  </div>
                )}
              </ProcessFoldGroup>
              {item.final && <SubagentMessage message={item.final} />}
            </Fragment>
          );
        })}
        {live && (live.content || live.toolCalls.length > 0) && (
          <div className="subagent-tm is-assistant">
            <div className="subagent-tm-role">子代理</div>
            {live.content && (
              <div className="subagent-tm-body">
                <Markdown content={live.content} />
              </div>
            )}
            {live.toolCalls.length > 0 && (
              <div className="subagent-tm-tools">
                {live.toolCalls.map((t) => (
                  <span className="subagent-tm-tool is-running" key={t.id}>
                    <Loader2 size={11} className="spin" aria-hidden="true" />
                    <span className="subagent-tm-tool-name">{t.name}</span>
                  </span>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
      {!following && (
        <button
          type="button"
          className="subagent-follow-btn"
          onClick={() => {
            setFollowing(true);
            const el = scrollRef.current;
            if (el) el.scrollTop = el.scrollHeight;
          }}
        >
          回到底部
        </button>
      )}
    </div>
  );
}

/** 过程消息里的非空思考文本（纯空白视为没有）。 */
function nonEmptyReasoning(message: UiMessage): string | null {
  const reasoning = message.reasoning;
  return typeof reasoning === 'string' && reasoning.trim().length > 0 ? reasoning : null;
}

/** 折叠体内的轻量「思考过程」文本块（纯文本，不引入重型渲染）。 */
function SubagentReasoningText({ text }: { text: string }) {
  return (
    <div className="subagent-process-reasoning">
      <div className="subagent-process-reasoning-label">思考过程</div>
      <div className="subagent-process-reasoning-text">{text}</div>
    </div>
  );
}

/** 工具调用 chips（等待 / 成功 / 失败三态 + 耗时），消息项与折叠体内的过程步骤共用。 */
function SubagentToolChips({ toolCalls }: { toolCalls: UiToolCall[] }) {
  return (
    <div className="subagent-tm-tools">
      {toolCalls.map((t) => (
        <span
          className={cx('subagent-tm-tool', t.success === false ? 'is-error' : t.success === true ? 'is-done' : '')}
          key={t.id}
        >
          {t.success === false ? (
            <XCircle size={11} aria-hidden="true" />
          ) : t.success === true ? (
            <CheckCircle2 size={11} aria-hidden="true" />
          ) : (
            <Circle size={11} aria-hidden="true" />
          )}
          <span className="subagent-tm-tool-name">{t.name}</span>
          {t.durationMs != null && <span className="subagent-tm-tool-meta">{formatDuration(t.durationMs)}</span>}
        </span>
      ))}
    </div>
  );
}

/** 折叠展开体里的一步过程：思考文本块 + 正文（沿用现有 Markdown 渲染）+ 工具 chips。 */
function SubagentProcessStep({ message }: { message: UiMessage }) {
  const reasoning = nonEmptyReasoning(message);
  const toolCalls = message.toolCalls ?? [];
  return (
    <div className="process-step subagent-process-step">
      {reasoning && <SubagentReasoningText text={reasoning} />}
      {message.content && (
        <div className="subagent-tm-body">
          <Markdown content={message.content} />
        </div>
      )}
      {toolCalls.length > 0 && <SubagentToolChips toolCalls={toolCalls} />}
    </div>
  );
}

function SubagentMessage({ message }: { message: UiMessage }) {
  if (isSystemMessage(message)) {
    return (
      <div className="subagent-tm is-system">
        <div className="subagent-tm-role">系统通知</div>
        <div className="subagent-tm-body subagent-tm-plain">{message.content}</div>
      </div>
    );
  }
  if (isUserMessage(message)) {
    return (
      <div className="subagent-tm is-user">
        <div className="subagent-tm-role">提示</div>
        <div className="subagent-tm-body subagent-tm-plain">{message.content}</div>
      </div>
    );
  }
  if (isErrorMessage(message)) {
    return (
      <div className="subagent-tm is-error">
        <div className="subagent-tm-role">错误</div>
        <div className="subagent-tm-body">{message.content || '未知错误'}</div>
      </div>
    );
  }
  const toolCalls = message.toolCalls ?? [];
  return (
    <div className="subagent-tm is-assistant">
      <div className="subagent-tm-role">子代理</div>
      {message.content && (
        <div className="subagent-tm-body">
          <Markdown content={message.content} />
        </div>
      )}
      {toolCalls.length > 0 && <SubagentToolChips toolCalls={toolCalls} />}
    </div>
  );
}
