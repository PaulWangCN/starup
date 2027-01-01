// 单个会话的对话状态机：GET 快照 + SSE 增量 + 权威重同步
import { useCallback, useEffect, useRef, useState } from 'react';
import { api, errMsg } from '../api';
import { useInvalidate } from '../lib/events';
import { reconcileMessages } from '../lib/messageReconcile';
import { isErrorMessage, isUserMessage } from '../lib/messageRole';
import { attachToolProgress } from '../lib/toolProgress';
import type { LiveState, LiveToolCall, MessagesResponse, RateLimitWaitInfo, Session, SessionEvent, SessionUsageView, UiMessage } from '../types';

export type StreamState = 'idle' | 'connecting' | 'open' | 'reconnecting';

export interface ChatSessionApi {
  session: Session | null;
  messages: UiMessage[];
  live: LiveState | null;
  running: boolean;
  /** 正在因供应商 429 自动等待时的倒计时信息；null 表示未处于限流等待。 */
  rateLimit: RateLimitWaitInfo | null;
  /** 会话/本轮实时 token 用量与最新上下文占用；由 SSE usage 事件与快照更新。 */
  usage: SessionUsageView | null;
  loading: boolean;
  loadError: string | null;
  sending: boolean;
  stopping: boolean;
  streamState: StreamState;
  /** 重新挂载加载（加载失败时使用） */
  reload: () => void;
  /** 重新拉取快照并重连 SSE（Git 操作后、重试后使用） */
  refresh: () => void;
  applySession: (session: Session) => void;
  send: (content: string, attachmentIds?: string[]) => Promise<void>;
  /** 运行中插话：立即把内容注入当前运行；若当时未在运行（mode='sent'）则按普通发送启动新一轮。 */
  steer: (content: string, attachmentIds?: string[]) => Promise<void>;
  stop: () => Promise<void>;
  retry: (errorMessageId?: string, runId?: string | null) => Promise<void>;
}

function blankLive(): LiveState {
  return { runId: '', iteration: 0, content: '', reasoning: '', toolCalls: [] };
}

/** 流式 token 合批窗口：把高频 SSE 增量合并为一次 React 提交（约 15 次/秒）。 */
const STREAM_FLUSH_MS = 64;

function upsertMessage(list: UiMessage[], msg: UiMessage): UiMessage[] {
  const idx = list.findIndex((m) => m.id === msg.id);
  if (idx >= 0) {
    const next = list.slice();
    next[idx] = msg;
    return next;
  }
  let insertAt = list.length;
  for (let i = 0; i < list.length; i++) {
    const m = list[i];
    // 同一时间戳下用户消息排在前面；system / assistant / error 都算非用户消息（不只是 assistant）。
    if (m.createdAt > msg.createdAt || (m.createdAt === msg.createdAt && isUserMessage(msg) && !isUserMessage(m))) {
      insertAt = i;
      break;
    }
  }
  const next = list.slice();
  next.splice(insertAt, 0, msg);
  return next;
}

export interface UseChatSessionOptions {
  /** 会话元信息更新（标题、模型、worktree 等） */
  onSession?: (session: Session) => void;
  /** 一轮运行结束（用于刷新列表/看板） */
  onRunEnd?: () => void;
}

export function useChatSession(sessionId: string | null, options: UseChatSessionOptions = {}): ChatSessionApi {
  const [session, setSessionState] = useState<Session | null>(null);
  const [messages, setMessages] = useState<UiMessage[]>([]);
  const [live, setLive] = useState<LiveState | null>(null);
  const [running, setRunning] = useState(false);
  const [rateLimit, setRateLimit] = useState<RateLimitWaitInfo | null>(null);
  const [usage, setUsage] = useState<SessionUsageView | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [streamState, setStreamState] = useState<StreamState>('idle');
  const [reloadKey, setReloadKey] = useState(0);

  const sessionIdRef = useRef(sessionId);
  sessionIdRef.current = sessionId;
  // 会话元信息可能被服务端直接更新（例如新建对话首轮后自动总结的标题），不会产生会话事件；
  // 收到全局 sessions 失效事件时轻量拉取会话详情并同步（标题、模型覆盖、归档状态等）。
  const syncSessionMeta = useCallback(async () => {
    const id = sessionIdRef.current;
    if (!id) return;
    try {
      const res = await api.getSession(id);
      if (sessionIdRef.current !== id) return;
      setSessionState((prev) => {
        if (prev && prev.id === res.session.id && JSON.stringify(prev) === JSON.stringify(res.session)) return prev;
        return res.session;
      });
    } catch {
      // 同步会话元信息失败不影响对话（下次失效事件或快照会纠正）
    }
  }, []);
  useInvalidate(
    ['sessions'],
    (evt) => {
      if (evt.id && evt.id !== sessionIdRef.current) return;
      void syncSessionMeta();
    },
    350,
  );

  const esRef = useRef<EventSource | null>(null);
  const seqRef = useRef(0);
  const runningRef = useRef(false);
  const resyncRef = useRef<(() => void) | null>(null);
  const onSessionRef = useRef(options.onSession);
  const onRunEndRef = useRef(options.onRunEnd);
  onSessionRef.current = options.onSession;
  onRunEndRef.current = options.onRunEnd;

  useEffect(() => {
    if (!sessionId) {
      resyncRef.current = null;
      setSessionState(null);
      setMessages([]);
      setLive(null);
      setRunning(false);
      setRateLimit(null);
      setUsage(null);
      runningRef.current = false;
      setLoading(false);
      setLoadError(null);
      setSending(false);
      setStopping(false);
      setStreamState('idle');
      return;
    }

    const id = sessionId;
    let disposed = false;
    let loaded = false;
    let es: EventSource | null = null;
    let syncTimer: number | null = null;
    let followUpTimer: number | null = null;
    let deltaTimer: number | null = null;
    let pendingContent = '';
    let pendingReasoning = '';

    /** 丢弃尚未提交的增量（快照/收尾事件到来时以权威状态为准） */
    const dropPendingDeltas = () => {
      if (deltaTimer !== null) {
        window.clearTimeout(deltaTimer);
        deltaTimer = null;
      }
      pendingContent = '';
      pendingReasoning = '';
    };

    const flushDeltas = () => {
      if (deltaTimer !== null) {
        window.clearTimeout(deltaTimer);
        deltaTimer = null;
      }
      if (disposed || (!pendingContent && !pendingReasoning)) return;
      const content = pendingContent;
      const reasoning = pendingReasoning;
      pendingContent = '';
      pendingReasoning = '';
      setLive((prev) => {
        const base = prev ?? blankLive();
        return {
          ...base,
          content: content ? base.content + content : base.content,
          reasoning: reasoning ? base.reasoning + reasoning : base.reasoning,
        };
      });
    };

    const scheduleDeltaFlush = () => {
      if (deltaTimer !== null) return;
      deltaTimer = window.setTimeout(flushDeltas, STREAM_FLUSH_MS);
    };

    setSessionState(null);
    setMessages([]);
    setLive(null);
    setRunning(false);
    setRateLimit(null);
    setUsage(null);
    runningRef.current = false;
    setLoading(true);
    setLoadError(null);
    setSending(false);
    setStopping(false);
    setStreamState('idle');
    seqRef.current = 0;
    esRef.current = null;

    const closeEs = () => {
      const src = es;
      es = null;
      if (src) {
        src.onmessage = null;
        src.onerror = null;
        src.onopen = null;
        src.close();
        if (esRef.current === src) esRef.current = null;
      }
    };

    const applySnapshot = (snap: MessagesResponse) => {
      loaded = true;
      dropPendingDeltas();
      setSessionState(snap.session);
      // 内容未变的历史消息复用旧对象引用，保持 MessageItem 的 memo 命中，避免快照后整列重渲染。
      setMessages((prev) => reconcileMessages(prev, snap.messages ?? []));
      setLive(snap.live ?? null);
      const active = !!snap.running;
      setRunning(active);
      setRateLimit(active ? snap.rateLimit ?? null : null);
      setUsage(snap.usage ?? null);
      runningRef.current = active;
      if (!active) setStopping(false);
      seqRef.current = snap.eventSeq || 0;
      setLoadError(null);
      onSessionRef.current?.(snap.session);
    };

    function connect(after: number): void {
      if (disposed) return;
      closeEs();
      setStreamState('connecting');
      let src: EventSource;
      try {
        src = new EventSource(api.sessionEventsUrl(id, after));
      } catch {
        setStreamState('reconnecting');
        syncTimer = window.setTimeout(() => {
          if (!disposed) resyncRef.current?.();
        }, 1500);
        return;
      }
      es = src;
      esRef.current = src;
      src.onopen = () => {
        if (!disposed && es === src) setStreamState('open');
      };
      src.onerror = () => {
        if (!disposed && es === src) setStreamState('reconnecting');
      };
      src.onmessage = (ev) => {
        if (disposed || es !== src) return;
        let evt: SessionEvent;
        try {
          evt = JSON.parse(ev.data) as SessionEvent;
        } catch {
          return;
        }
        if (!evt || typeof evt.type !== 'string') return;
        if (typeof evt.seq === 'number' && Number.isFinite(evt.seq)) {
          seqRef.current = Math.max(seqRef.current, evt.seq);
        }
        handleEvent(evt);
      };
    }

    /** 以服务端快照为准刷新；若发现新一轮正在运行则按快照序号重连，避免增量重复叠加 */
    function syncAuthoritative(): void {
      void (async () => {
        try {
          const snap = await api.getMessages(id);
          if (disposed) return;
          applySnapshot(snap);
          if (snap.running) {
            if (snap.live) {
              connect(snap.eventSeq || 0);
            } else {
              if (syncTimer !== null) window.clearTimeout(syncTimer);
              syncTimer = window.setTimeout(() => {
                if (!disposed) syncAuthoritative();
              }, 600);
            }
          }
        } catch {
          // 静默忽略：下次轮询 / 聚焦刷新会纠正
        }
      })();
    }

    function handleEvent(evt: SessionEvent): void {
      switch (evt.type) {
        case 'run_start': {
          dropPendingDeltas();
          setRunning(true);
          setRateLimit(null);
          runningRef.current = true;
          setLive((prev) => prev ?? { runId: evt.runId ?? '', iteration: 0, content: '', reasoning: '', toolCalls: [] });
          break;
        }
        case 'iteration': {
          const iteration = typeof evt.iteration === 'number' ? evt.iteration : 0;
          dropPendingDeltas();
          setRunning(true);
          runningRef.current = true;
          setLive((prev) => ({
            runId: prev?.runId ?? '',
            iteration,
            content: '',
            reasoning: '',
            toolCalls: [],
          }));
          break;
        }
        case 'reasoning_delta': {
          const delta = typeof evt.delta === 'string' ? evt.delta : '';
          if (!delta) break;
          pendingReasoning += delta;
          scheduleDeltaFlush();
          break;
        }
        case 'text_delta': {
          const delta = typeof evt.delta === 'string' ? evt.delta : '';
          if (!delta) break;
          pendingContent += delta;
          scheduleDeltaFlush();
          break;
        }
        case 'tool_call_start': {
          const tc = evt.toolCall;
          if (!tc) break;
          flushDeltas();
          setLive((prev) => {
            const base = prev ?? blankLive();
            const call: LiveToolCall = {
              id: tc.id,
              name: tc.name,
              arguments: tc.arguments ?? '',
              status: 'running',
              progress: null,
            };
            const exists = base.toolCalls.some((t) => t.id === tc.id);
            return {
              ...base,
              toolCalls: exists
                ? base.toolCalls.map((t) => (t.id === tc.id ? { ...t, ...call } : t))
                : [...base.toolCalls, call],
            };
          });
          break;
        }
        case 'tool_progress': {
          // 只挂在正在运行的同名工具调用上（本期只有 submit_verification 的只读验证）；
          // 找不到（resync 重放 / 迟到事件）直接忽略，不新建卡片，也不触发无谓的重渲染。
          setLive((prev) => {
            if (!prev) return prev;
            const toolCalls = attachToolProgress(prev.toolCalls, evt);
            return toolCalls ? { ...prev, toolCalls } : prev;
          });
          break;
        }
        case 'tool_call_end': {
          const callId = evt.id ?? '';
          flushDeltas();
          setLive((prev) => {
            const base = prev ?? blankLive();
            const patch: Partial<LiveToolCall> = {
              status: evt.success ? 'done' : 'error',
              success: !!evt.success,
              result: evt.result ?? evt.error ?? null,
              durationMs: typeof evt.durationMs === 'number' ? evt.durationMs : null,
              ...(evt.subagent ? { subagent: evt.subagent } : {}),
              // 验证/长任务结束：进度只属于运行态，收尾时清空。
              progress: null,
            };
            const exists = base.toolCalls.some((t) => t.id === callId);
            const created: LiveToolCall = {
              id: callId,
              name: evt.name ?? '',
              arguments: '',
              status: evt.success ? 'done' : 'error',
              success: !!evt.success,
              result: evt.result ?? evt.error ?? null,
              durationMs: typeof evt.durationMs === 'number' ? evt.durationMs : null,
              ...(evt.subagent ? { subagent: evt.subagent } : {}),
            };
            return {
              ...base,
              toolCalls: exists
                ? base.toolCalls.map((t) => (t.id === callId ? { ...t, ...patch } : t))
                : [...base.toolCalls, created],
            };
          });
          break;
        }
        case 'assistant_message': {
          dropPendingDeltas();
          if (evt.message) {
            const msg = evt.message;
            setMessages((prev) => upsertMessage(prev, msg));
          }
          setLive(null);
          break;
        }
        case 'user_message': {
          // 运行中插话（steer）产生的用户消息：与 send/快照的返回消息按 id 去重合并。
          if (evt.message) {
            const msg = evt.message;
            setMessages((prev) => upsertMessage(prev, msg));
          }
          break;
        }
        case 'rate_limit_wait': {
          setRunning(true);
          runningRef.current = true;
          setRateLimit({
            providerKey: '',
            startedAt: typeof evt.startedAt === 'number' ? evt.startedAt : Date.now(),
            resumeAt: typeof evt.resumeAt === 'number' ? evt.resumeAt : Date.now(),
            waitMs: typeof evt.waitMs === 'number' ? evt.waitMs : 0,
            attempt: typeof evt.attempt === 'number' ? evt.attempt : 0,
          });
          break;
        }
        case 'rate_limit_resumed': {
          setRateLimit(null);
          break;
        }
        case 'usage': {
          if (evt.usage) setUsage(evt.usage);
          break;
        }
        case 'run_end': {
          dropPendingDeltas();
          setRunning(false);
          setRateLimit(null);
          runningRef.current = false;
          setStopping(false);
          setLive(null);
          // 收尾只做一次权威快照同步：原先「立即 + 450ms 后」两次会把整份消息重复拉取、重复替换，
          // 每次快照都会走一遍前端消息比对/重渲染。保留一次稍延迟的同步，等收尾写入落定。
          if (followUpTimer !== null) window.clearTimeout(followUpTimer);
          followUpTimer = window.setTimeout(() => {
            if (!disposed) syncAuthoritative();
          }, 450);
          onRunEndRef.current?.();
          break;
        }
        case 'resync': {
          dropPendingDeltas();
          closeEs();
          setStreamState('reconnecting');
          if (syncTimer !== null) window.clearTimeout(syncTimer);
          syncTimer = window.setTimeout(() => {
            if (!disposed) resyncRef.current?.();
          }, 60);
          break;
        }
        default:
          break;
      }
    }

    function resync(): void {
      if (disposed) return;
      dropPendingDeltas();
      closeEs();
      setStreamState('connecting');
      void (async () => {
        try {
          const snap = await api.getMessages(id);
          if (disposed) return;
          applySnapshot(snap);
          connect(snap.eventSeq || 0);
        } catch (e) {
          if (disposed) return;
          setStreamState('reconnecting');
          if (!loaded) {
            setLoading(false);
            setLoadError(errMsg(e, '加载会话失败'));
          }
          if (syncTimer !== null) window.clearTimeout(syncTimer);
          syncTimer = window.setTimeout(() => {
            if (!disposed) resyncRef.current?.();
          }, 1500);
        }
      })();
    }
    resyncRef.current = resync;

    // 初次加载
    void (async () => {
      try {
        const snap = await api.getMessages(id);
        if (disposed) return;
        applySnapshot(snap);
        setLoading(false);
        connect(snap.eventSeq || 0);
      } catch (e) {
        if (disposed) return;
        setLoading(false);
        setLoadError(errMsg(e, '加载会话失败'));
      }
    })();

    return () => {
      disposed = true;
      dropPendingDeltas();
      if (syncTimer !== null) window.clearTimeout(syncTimer);
      if (followUpTimer !== null) window.clearTimeout(followUpTimer);
      closeEs();
      resyncRef.current = null;
    };
  }, [sessionId, reloadKey]);

  const reload = useCallback(() => {
    setReloadKey((k) => k + 1);
  }, []);

  const refresh = useCallback(() => {
    if (resyncRef.current) resyncRef.current();
    else setReloadKey((k) => k + 1);
  }, []);

  const applySession = useCallback((next: Session) => {
    setSessionState(next);
    onSessionRef.current?.(next);
  }, []);

  const send = useCallback(
    async (content: string, attachmentIds?: string[]) => {
      if (!sessionId) return;
      setSending(true);
      try {
        const res = await api.sendMessage(sessionId, content, attachmentIds);
        setMessages((prev) => upsertMessage(prev, res.message));
        setRunning(true);
        runningRef.current = true;
        setStopping(false);
        const src = esRef.current;
        if (!src || src.readyState !== EventSource.OPEN) {
          resyncRef.current?.();
        }
      } finally {
        setSending(false);
      }
    },
    [sessionId],
  );

  const steer = useCallback(
    async (content: string, attachmentIds?: string[]) => {
      if (!sessionId) return;
      const res = await api.steerSession(sessionId, content, attachmentIds);
      if (res.message) setMessages((prev) => upsertMessage(prev, res.message));
      if (res.mode === 'sent') {
        // 当时未在运行：后端已按普通发送启动新一轮，前端按 send 的方式接管运行态与事件流。
        setRunning(true);
        runningRef.current = true;
        setStopping(false);
        const src = esRef.current;
        if (!src || src.readyState !== EventSource.OPEN) {
          resyncRef.current?.();
        }
      }
    },
    [sessionId],
  );

  const stop = useCallback(async () => {
    if (!sessionId) return;
    const res = await api.stopSession(sessionId);
    if (res.stopping) {
      setStopping(true);
    } else {
      setStopping(false);
      if (runningRef.current) resyncRef.current?.();
    }
  }, [sessionId]);

  const retry = useCallback(
    async (errorMessageId?: string, runId?: string | null) => {
      if (!sessionId) return;
      await api.retrySession(sessionId, runId ?? undefined);
      if (errorMessageId) {
        setMessages((prev) => prev.filter((m) => !(m.id === errorMessageId && isErrorMessage(m))));
      }
      setRunning(true);
      runningRef.current = true;
      setStopping(false);
      resyncRef.current?.();
    },
    [sessionId],
  );

  return {
    session,
    messages,
    live,
    running,
    rateLimit,
    usage,
    loading,
    loadError,
    sending,
    stopping,
    streamState,
    reload,
    refresh,
    applySession,
    send,
    steer,
    stop,
    retry,
  };
}
