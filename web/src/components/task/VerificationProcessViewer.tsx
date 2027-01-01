import { useEffect, useRef, useState } from 'react';
import { AlertTriangle, Check, Loader2, Terminal, X } from 'lucide-react';
import './VerificationProcessViewer.css';
import { api } from '../../api';
import { Modal } from '../ui';
import { cx } from '../../lib/cx';
import { fmtTime, readableMultiline } from '../../lib/taskStatusText';
import { toolProgressDetailLine } from '../../lib/toolProgress';
import {
  applyVerificationEvent,
  buildEntriesFromMessages,
  createVerificationProcessState,
  formatToolDuration,
  reviewOutcomeLabel,
  type ReviewRound,
  type ReviewArtifactLike,
  type VerificationEntry,
  type VerificationProcessState,
} from '../../lib/verificationProcess';
import type { ReviewGradeView } from '../../lib/reviewGrades';
import type { SessionEvent } from '../../types';
import { VerificationRecordView } from './VerificationRecordView';

/** 验证轮次结论产物：配对用最小字段 + 复用现有验证页的展示字段。 */
export interface VerificationRoundArtifact extends ReviewArtifactLike {
  title: string;
  body: string;
  grades: ReviewGradeView[];
}

interface VerificationProcessViewerProps {
  open: boolean;
  rounds: ReviewRound<VerificationRoundArtifact>[];
  initialRunId: string | null;
  agentName: (id: string | null | undefined) => string;
  onClose: () => void;
}

type ConnState = 'idle' | 'connecting' | 'live' | 'replayed' | 'error';

/**
 * 订阅某一轮验证子代理会话的事件流：回放已存事件并推实时事件。
 * 轮次切换 / 关闭查看器 / 卸载时关闭 EventSource，避免泄漏与重复连接。
 */
function useVerificationStream(sessionId: string | null, live: boolean): {
  state: VerificationProcessState;
  conn: ConnState;
} {
  const [state, setState] = useState<VerificationProcessState>(createVerificationProcessState);
  const [conn, setConn] = useState<ConnState>('idle');
  const liveRef = useRef(live);
  liveRef.current = live;

  useEffect(() => {
    setState(createVerificationProcessState());
    if (!sessionId) {
      setConn('idle');
      return;
    }
    setConn('connecting');
    let disposed = false;
    let src: EventSource | null = null;
    let idleTimer: number | null = null;

    const closeStream = () => {
      if (idleTimer != null) {
        window.clearTimeout(idleTimer);
        idleTimer = null;
      }
      const s = src;
      src = null;
      if (s) {
        s.onopen = null;
        s.onmessage = null;
        s.onerror = null;
        s.close();
      }
    };
    const armIdleClose = () => {
      // 历史轮次回放结束后不会再有新事件：首批事件后静默 1.2s 即断开，避免长连接挂住。
      if (liveRef.current) return;
      if (idleTimer != null) window.clearTimeout(idleTimer);
      idleTimer = window.setTimeout(() => {
        closeStream();
        if (!disposed) setConn('replayed');
      }, 1200);
    };
    try {
      src = new EventSource(api.sessionEventsUrl(sessionId, 0));
    } catch {
      setConn('error');
      return;
    }
    let received = 0;
    src.onopen = () => {
      if (disposed) return;
      if (liveRef.current) setConn('live');
      armIdleClose();
    };
    src.onerror = () => {
      if (disposed) return;
      closeStream();
      setConn(received > 0 ? 'replayed' : 'error');
    };
    src.onmessage = (ev) => {
      if (disposed) return;
      let parsed: SessionEvent;
      try {
        parsed = JSON.parse(ev.data) as SessionEvent;
      } catch {
        return;
      }
      if (!parsed || typeof parsed.type !== 'string') return;
      received += 1;
      setState((prev) => applyVerificationEvent(prev, parsed));
      if (parsed.type === 'run_end' || parsed.type === 'resync') {
        closeStream();
        setConn('replayed');
        return;
      }
      armIdleClose();
    };
    return () => {
      disposed = true;
      closeStream();
    };
  }, [sessionId]);

  return { state, conn };
}

function ToolEntryView({ entry }: { entry: Extract<VerificationEntry, { kind: 'tool' }> }) {
  const duration = formatToolDuration(entry.durationMs);
  const progressLine = entry.progress ? toolProgressDetailLine(entry.progress) : '';
  return (
    <div className={cx('task-vp-tool', `is-${entry.status}`)}>
      <div className="task-vp-tool-head">
        {entry.status === 'done' ? (
          <Check aria-hidden="true" size={12} />
        ) : entry.status === 'error' ? (
          <X aria-hidden="true" size={12} />
        ) : (
          <Loader2 aria-hidden="true" size={12} className="spin" />
        )}
        <span className="task-vp-tool-name">
          <Terminal aria-hidden="true" size={11} /> {entry.name}
        </span>
        {duration && <span className="task-vp-tool-meta">{duration}</span>}
      </div>
      {entry.argsSummary && (
        <div className="task-vp-tool-args" title={entry.argsSummary}>
          {entry.argsSummary}
        </div>
      )}
      {progressLine && <div className="task-vp-tool-progress">{progressLine}</div>}
      {entry.resultSummary && (
        <div className="task-vp-tool-result" title={entry.resultSummary}>
          {entry.resultSummary}
        </div>
      )}
    </div>
  );
}

function StreamEntryView({ entry }: { entry: VerificationEntry }) {
  if (entry.kind === 'iteration') {
    return (
      <div className="task-vp-iter">
        {entry.iteration > 0 ? `第 ${entry.iteration} 轮迭代` : '开始执行'}
      </div>
    );
  }
  if (entry.kind === 'tool') return <ToolEntryView entry={entry} />;
  return <div className="task-vp-text">{entry.text}</div>;
}

function StreamPanel({
  sessionId,
  state,
  conn,
  live,
  persisted,
}: {
  sessionId: string | null;
  state: VerificationProcessState;
  conn: ConnState;
  live: boolean;
  /** 事件流不可用时的持久化回退（会话消息还原的过程条目）。 */
  persisted: { entries: VerificationEntry[]; loading: boolean; failed: boolean };
}) {
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const usePersisted = state.entries.length === 0 && persisted.entries.length > 0;
  const entries = usePersisted ? persisted.entries : state.entries;
  const count = entries.length;

  useEffect(() => {
    // 实时跟进时新事件到达自动滚到底部；用户手动上翻查看历史时保持滚动位置。
    const el = scrollerRef.current;
    if (!el || !live) return;
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    if (nearBottom) el.scrollTop = el.scrollHeight;
  }, [count, live]);

  let statusLine = '';
  if (!sessionId) statusLine = '无可回放的执行会话';
  else if (conn === 'connecting' || persisted.loading) statusLine = '正在读取验证过程事件…';
  else if (conn === 'live') statusLine = '实时跟进验证过程…';
  else if (usePersisted) statusLine = `已加载该轮持久化执行记录（${entries.length} 条）`;
  else if (conn === 'replayed') statusLine = `已加载 ${state.eventCount} 条事件`;
  else if (conn === 'error') statusLine = '事件流连接失败';

  const placeholder = !sessionId
    ? '该轮验证没有记录执行会话（旧数据），仅显示验证结论。'
    : entries.length === 0
      ? conn === 'connecting' || persisted.loading
        ? '正在读取验证过程事件…'
        : persisted.failed
          ? '过程事件不可回放，且读取持久化执行记录失败（仅显示验证结论）。'
          : conn === 'error'
            ? '无法连接该轮验证的事件流，也没有可回放的持久化执行记录（仅显示验证结论）。'
            : state.truncated
              ? '该轮验证的过程事件已超出服务端缓冲，且没有可用的持久化执行记录（仅显示验证结论）。'
              : '没有可回放的过程事件。'
      : '';

  return (
    <>
      <div className="task-vp-stream-head">
        <span className="task-vp-stream-label">执行过程</span>
        {live && conn === 'live' ? (
          <Loader2 aria-hidden="true" size={12} className="spin" />
        ) : conn === 'live' ? (
          <Check aria-hidden="true" size={12} />
        ) : null}
        <span className="task-vp-stream-status">{statusLine}</span>
      </div>
      <div className="task-vp-stream" ref={scrollerRef}>
        {placeholder ? (
          <p className="task-vp-empty">{placeholder}</p>
        ) : (
          entries.map((entry) => <StreamEntryView key={entry.key} entry={entry} />)
        )}
      </div>
    </>
  );
}

/**
 * 历史轮次（非运行中）事件流回放为空 / 失败时的持久化回退：
 * 读取验证子代理会话已落库的消息（GET /api/sessions/:id/messages，assistant 消息含 toolCalls）还原执行过程。
 * 只在 enabled 为 true 时发起请求；失败静默降级，不影响结论展示。
 */
function usePersistedEntries(
  sessionId: string | null,
  enabled: boolean,
): { entries: VerificationEntry[]; loading: boolean; failed: boolean } {
  const [entries, setEntries] = useState<VerificationEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    setEntries([]);
    setFailed(false);
    if (!sessionId || !enabled) {
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    Promise.resolve()
      .then(() => api.getMessages(sessionId))
      .then((res) => {
        if (cancelled) return;
        setEntries(buildEntriesFromMessages(res?.messages ?? []));
        setLoading(false);
      })
      .catch(() => {
        if (cancelled) return;
        setFailed(true);
        setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [sessionId, enabled]);
  return { entries, loading, failed };
}

function ConclusionPanel({ round }: { round: ReviewRound<VerificationRoundArtifact> }) {
  const artifact = round.artifact;
  const { run } = round;
  let placeholder = '';
  if (!artifact) {
    if (round.outcome === 'running') placeholder = '验证仍在进行中，结论产出后会显示在这里。';
    else if (run.error || run.summary) placeholder = run.error || run.summary || '';
    else placeholder = '本轮没有留下验证结论产物。';
  }
  return (
    <section className="task-vp-conclusion">
      <div className="task-vp-stream-head">
        <span className="task-vp-stream-label">本轮验证结论</span>
        {artifact && <span className="task-vp-stream-status">{fmtTime(artifact.createdAt)}</span>}
      </div>
      <div className="task-vp-conclusion-body">
        {artifact ? (
          <>
            <div className="task-vp-artifact-title">{artifact.title}</div>
            {artifact.record ? (
              <VerificationRecordView record={artifact.record} createdAt={artifact.createdAt} />
            ) : (
              <pre>{readableMultiline(artifact.body) || '（无结论文本）'}</pre>
            )}
          </>
        ) : (
          <p className="task-vp-empty">{placeholder}</p>
        )}
      </div>
    </section>
  );
}

function ProcessPane({
  round,
  agentName,
}: {
  round: ReviewRound<VerificationRoundArtifact>;
  agentName: (id: string | null | undefined) => string;
}) {
  const live = round.run.status === 'running';
  const { state, conn } = useVerificationStream(round.run.sessionId, live);
  // 历史轮次：事件流已回放完且没有任何过程条目（服务重启 / 缓冲过期 / 连接失败）时，回退读取持久化的会话消息。
  const streamSettled = !live && (conn === 'replayed' || conn === 'error');
  const persisted = usePersistedEntries(round.run.sessionId, streamSettled && state.entries.length === 0);
  return (
    <>
      <div className="task-vp-run-head">
        <span className={cx('task-review-pill', `is-${round.outcome === 'running' ? 'running' : round.outcome === 'passed' ? 'completed' : 'failed'}`)}>
          {round.outcome === 'passed' ? (
            <Check aria-hidden="true" size={13} />
          ) : round.outcome === 'running' ? (
            <Loader2 aria-hidden="true" size={13} className="spin" />
          ) : (
            <X aria-hidden="true" size={13} />
          )}
          {agentName(round.run.agentId)} · 第 {round.round} 轮 · {reviewOutcomeLabel(round.outcome)}
        </span>
        <span className="task-muted">{fmtTime(round.run.startedAt)}</span>
      </div>
      <StreamPanel sessionId={round.run.sessionId} state={state} conn={conn} live={live} persisted={persisted} />
      <ConclusionPanel round={round} />
    </>
  );
}

/**
 * 「验证过程」查看器：左侧按轮次列出（通过/未通过/验证中），右侧展示该轮验证子代理的事件流与本轮结论。
 * 关闭时返回 null（内部订阅组件随之卸载并关闭 EventSource）；结构固定，空态只替换文案不改变布局。
 */
export function VerificationProcessViewer({
  open,
  rounds,
  initialRunId,
  agentName,
  onClose,
}: VerificationProcessViewerProps) {
  const [selectedId, setSelectedId] = useState<string | null>(initialRunId);
  useEffect(() => {
    if (open) setSelectedId(initialRunId);
  }, [open, initialRunId]);
  if (!open) return null;
  const selected =
    rounds.find((r) => r.run.id === selectedId) ??
    rounds.find((r) => r.run.id === initialRunId) ??
    rounds[0] ??
    null;
  return (
    <Modal
      open
      onClose={onClose}
      title="验证过程"
      subtitle="只读验证子代理每轮的迭代、工具调用与验证结论"
      width={960}
      bodyClassName="task-vp-body"
    >
      <div className="task-vp">
        <aside className="task-vp-rounds" aria-label="验证轮次">
          {rounds.map((r) => (
            <button
              key={r.run.id}
              type="button"
              className={cx('task-vp-round', `is-${r.outcome}`, selected?.run.id === r.run.id && 'is-active')}
              aria-pressed={selected?.run.id === r.run.id}
              onClick={() => setSelectedId(r.run.id)}
            >
              <span className="task-vp-round-title">第 {r.round} 轮</span>
              <span className="task-vp-round-status">
                {r.outcome === 'passed' ? (
                  <Check aria-hidden="true" size={11} />
                ) : r.outcome === 'running' ? (
                  <Loader2 aria-hidden="true" size={11} className="spin" />
                ) : (
                  <X aria-hidden="true" size={11} />
                )}
                {reviewOutcomeLabel(r.outcome)}
              </span>
              <span className="task-vp-round-time">{fmtTime(r.run.startedAt)}</span>
            </button>
          ))}
        </aside>
        <section className="task-vp-main">
          {selected ? (
            <ProcessPane key={selected.run.id} round={selected} agentName={agentName} />
          ) : (
            <p className="task-vp-empty">
              <AlertTriangle aria-hidden="true" size={13} /> 还没有验证记录。
            </p>
          )}
        </section>
      </div>
    </Modal>
  );
}
