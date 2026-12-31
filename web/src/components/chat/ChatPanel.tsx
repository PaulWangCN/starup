import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowDown,
  Clock,
  CornerDownRight,
  Loader2,
  MessageCircleQuestion,
  PanelRight,
  Pencil,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  SquareKanban,
  X,
} from 'lucide-react';
import { api, errMsg } from '../../api';
import { useChatSession } from '../../hooks/useChatSession';
import { useInvalidate } from '../../lib/events';
import { cx } from '../../lib/cx';
import { sameSnapshot } from '../../lib/snapshot';
import { persistQueue, readPersistedQueue } from '../../lib/taskChatQueuePersistence';
import {
  TASK_STATUS_MAP,
  type AgentQuestion,
  type ApprovalRequest,
  type ProvidersResponse,
  type Session,
  type TaskStatus,
  type UiMessage,
} from '../../types';
import { ErrorBanner, IconButton, Button, Badge } from '../ui';
import { AgentQuestionCard } from '../AgentQuestionCard';
import { ApprovalDock } from './ApprovalDock';
import { useToast } from '../ToastProvider';
import { Composer } from './Composer';
import { ContextPanel } from './ContextPanel';
import { buildChatRenderItems } from '../../lib/chatTurnGroups';
import { LiveMessage, MessageItem, ProcessTurn } from './MessageItem';
import { ModelSwitcher } from './ModelSwitcher';
import { ThinkingSwitcher } from './ThinkingSwitcher';
import { UsageStrip } from './UsageStrip';
import { RateLimitBanner } from '../RateLimitBanner';

export interface ChatPanelProps {
  sessionId: string;
  mode?: 'page' | 'compact';
  providers: ProvidersResponse | null;
  /** 列表里已有的会话数据，用于首屏占位（快照返回后以快照为准） */
  initialSession?: Session | null;
  /** 父级（看板/抽屉）可覆盖任务状态徽标 */
  taskStatus?: TaskStatus | null;
  contextOpen?: boolean;
  onToggleContext?: () => void;
  onSessionUpdated?: (session: Session) => void;
  onRunEnd?: () => void;
  onGoBoard?: () => void;
  onGoModels?: () => void;
}

/** 把待发送图片读成 data URL，随后由上传接口换取附件 ID。 */
function readImageAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') resolve(reader.result);
      else reject(new Error('图片读取失败'));
    };
    reader.onerror = () => reject(new Error('图片读取失败'));
    reader.onabort = () => reject(new Error('图片读取已取消'));
    reader.readAsDataURL(file);
  });
}

/** 运行中发送的排队消息：当前运行结束后自动发送，也可点击立即插话。 */
interface QueuedMessage {
  id: string;
  text: string;
  /** 入队时的图片 / 文本附件；自动发送或插话时再上传换取附件 ID。 */
  attachments: File[];
  createdAt: number;
}

export function ChatPanel({
  sessionId,
  mode = 'page',
  providers,
  initialSession,
  taskStatus,
  contextOpen = false,
  onToggleContext,
  onSessionUpdated,
  onRunEnd,
  onGoBoard,
  onGoModels,
}: ChatPanelProps) {
  const toast = useToast();
  const compact = mode === 'compact';

  const handleSessionFromHook = useCallback(
    (s: Session) => {
      onSessionUpdated?.(s);
    },
    [onSessionUpdated],
  );

  const hook = useChatSession(sessionId, {
    onSession: handleSessionFromHook,
    onRunEnd,
  });

  const session: Session | null =
    hook.session && hook.session.id === sessionId ? hook.session : initialSession ?? null;
  const running = hook.running;
  const noModel = !!session && session.model === null;

  // ---------- 4.0 结构化提问：每 ~2s 拉取当前会话的待回答问题，回答后刷新快照并重连 SSE ----------
  const [questions, setQuestions] = useState<AgentQuestion[]>([]);
  const questionsReqRef = useRef(0);
  const loadQuestions = useCallback(async () => {
    const seq = ++questionsReqRef.current;
    try {
      const res = await api.getQuestions({ status: 'pending', sessionId });
      if (seq === questionsReqRef.current) {
        const next = res.questions ?? [];
        setQuestions((prev) => (sameSnapshot(prev, next) ? prev : next));
      }
    } catch {
      // 轮询失败不影响对话，下一轮自动重试
    }
  }, [sessionId]);

  useEffect(() => {
    questionsReqRef.current++;
    setQuestions([]);
    void loadQuestions();
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'hidden') return;
      void loadQuestions();
    }, 2000);
    return () => window.clearInterval(timer);
  }, [sessionId, loadQuestions]);

  const handleQuestionResolved = useCallback(() => {
    void loadQuestions();
    void hook.refresh();
  }, [hook.refresh, loadQuestions]);

  // ---------- 4.0 待审批操作：每 ~2s 拉取当前会话的待处理审批，授权后内联继续运行 ----------
  const [approvals, setApprovals] = useState<ApprovalRequest[]>([]);
  const approvalsReqRef = useRef(0);
  const loadApprovals = useCallback(async () => {
    const seq = ++approvalsReqRef.current;
    try {
      const res = await api.listApprovals('pending', { sessionId });
      if (seq !== approvalsReqRef.current) return;
      // 后端未按会话过滤时也不会串到其它会话（接口仅保证 pending + sessionId 约定）
      const next = (res.approvals ?? []).filter((a) => a.sessionId === sessionId && a.status === 'pending');
      setApprovals((prev) => (sameSnapshot(prev, next) ? prev : next));
    } catch {
      // 轮询失败不影响对话，下一轮自动重试
    }
  }, [sessionId]);

  useEffect(() => {
    approvalsReqRef.current++;
    setApprovals([]);
    void loadApprovals();
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'hidden') return;
      void loadApprovals();
    }, 2000);
    return () => window.clearInterval(timer);
  }, [sessionId, loadApprovals]);

  // 审批被创建 / 处理（本页或收件箱、任务页）时立即刷新，不必等下一轮轮询。
  // approvals 事件的 id 是审批 id 而非会话 id，只有 sessions 事件才按会话过滤。
  useInvalidate(
    ['approvals', 'sessions', 'inbox'],
    (evt) => {
      if (evt.entity === 'sessions' && evt.id && evt.id !== sessionId) return;
      void loadApprovals();
    },
    250,
  );

  const handleApprovalDecided = useCallback(() => {
    void loadApprovals();
    void hook.refresh();
  }, [hook.refresh, loadApprovals]);

  // ---------------- 标题重命名 ----------------
  const [renaming, setRenaming] = useState(false);
  const [titleDraft, setTitleDraft] = useState('');
  const cancelRenameRef = useRef(false);
  const titleRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setRenaming(false);
    setTitleDraft(initialSession?.title ?? '');
  }, [sessionId, initialSession?.title]);

  useEffect(() => {
    if (renaming) {
      titleRef.current?.focus();
      titleRef.current?.select();
    }
  }, [renaming]);

  const startRename = () => {
    if (!session) return;
    cancelRenameRef.current = false;
    setTitleDraft(session.title);
    setRenaming(true);
  };

  const commitRename = async () => {
    if (cancelRenameRef.current) {
      cancelRenameRef.current = false;
      setRenaming(false);
      return;
    }
    if (!session) {
      setRenaming(false);
      return;
    }
    const current = session.title;
    const next = titleDraft.trim();
    setRenaming(false);
    if (!next) {
      toast.error('标题不能为空');
      setTitleDraft(current);
      return;
    }
    if (next === current) return;
    try {
      const res = await api.updateSession(session.id, { title: next });
      hook.applySession(res.session);
      onSessionUpdated?.(res.session);
      toast.success('已重命名对话');
    } catch (e) {
      toast.error(errMsg(e, '重命名失败'));
      setTitleDraft(current);
    }
  };

  // ---------------- 自动滚动 ----------------
  const scrollRef = useRef<HTMLDivElement>(null);
  const autoFollowRef = useRef(true);
  const [showJump, setShowJump] = useState(false);

  const lastMessage = hook.messages.length > 0 ? hook.messages[hook.messages.length - 1] : null;

  useEffect(() => {
    autoFollowRef.current = true;
    setShowJump(false);
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [sessionId]);

  useEffect(() => {
    if (!autoFollowRef.current) return;
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [hook.messages, hook.live, hook.running]);

  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const gap = el.scrollHeight - el.scrollTop - el.clientHeight;
    const follow = gap < 64;
    autoFollowRef.current = follow;
    const show = !follow;
    setShowJump((prev) => (prev === show ? prev : show));
  };

  const scrollToBottom = () => {
    autoFollowRef.current = true;
    setShowJump(false);
    const el = scrollRef.current;
    if (el) el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
  };

  // ---------------- 运行中排队 / 插话 ----------------
  const [queued, setQueued] = useState<QueuedMessage[]>(() => readPersistedQueue('chat', sessionId));
  const queueRef = useRef<QueuedMessage[]>(queued);
  // queueRef / queued 当前归属的会话 id：持久化写入与切换会话恢复都以它为作用域，避免切会话瞬间写错键。
  const queueSessionRef = useRef(sessionId);
  const queueIdRef = useRef(0);
  const [steeringId, setSteeringId] = useState<string | null>(null);
  const steeringRef = useRef<string | null>(null);
  const [autoSendingId, setAutoSendingId] = useState<string | null>(null);
  const autoBusyRef = useRef(false);
  // 自动发送失败的排队项：本轮跳过不再重试，直到用户再次交互或下一次运行结束。
  const autoFailedRef = useRef<Set<string>>(new Set());
  const sessionIdRef = useRef(sessionId);
  sessionIdRef.current = sessionId;
  const sessionRef = useRef(session);
  sessionRef.current = session;
  const sendNow = hook.send;
  const steerNow = hook.steer;
  // 会话初始快照加载完成判据：hook.session 只有当前会话的快照到达后才会等于 sessionId；
  // 首帧 hook.loading 可能仍为 false（加载在 hook 内 effect 才置 true），不能只看 loading。
  const sessionReady = hook.session?.id === sessionId && !hook.loading;
  const sessionReadyRef = useRef(sessionReady);
  sessionReadyRef.current = sessionReady;

  const updateQueue = useCallback((updater: (prev: QueuedMessage[]) => QueuedMessage[]) => {
    const next = updater(queueRef.current);
    queueRef.current = next;
    setQueued(next);
    // 每次队列变更后按所属会话异步持久化（空队列会清除存储），失败静默不阻断发送流程。
    void persistQueue('chat', queueSessionRef.current, next);
  }, []);

  // 切换会话：恢复该会话已持久化的排队队列并重置所有在途标记，避免上一会话的排队内容发到新会话；
  // 旧会话的持久化数据保留不动（切回旧会话仍可恢复），组件卸载也不清除队列。
  useEffect(() => {
    if (queueSessionRef.current === sessionId) return;
    queueSessionRef.current = sessionId;
    const restored = readPersistedQueue('chat', sessionId);
    queueRef.current = restored;
    setQueued(restored);
    steeringRef.current = null;
    setSteeringId(null);
    autoBusyRef.current = false;
    setAutoSendingId(null);
    autoFailedRef.current = new Set();
  }, [sessionId]);

  // 运行状态切换：一次运行结束（含手动停止）后允许重试此前失败的排队项；
  // 运行开始时确保自动发送锁在成功路径上被释放（成功发送后会把锁交还给下一轮运行结束）。
  const prevRunningRef = useRef(running);
  useEffect(() => {
    if (prevRunningRef.current && !running) autoFailedRef.current.clear();
    if (running) autoBusyRef.current = false;
    prevRunningRef.current = running;
  }, [running]);

  /** 统一附件上传：图片走图片上传、粘贴长文本生成的 .txt 走文本附件上传。 */
  const uploadAttachments = useCallback(
    async (attachments: File[]): Promise<string[]> => {
      const attachmentIds: string[] = [];
      for (const file of attachments) {
        if (file.type.startsWith('image/')) {
          const dataUrl = await readImageAsDataUrl(file);
          const res = await api.uploadAttachment(sessionId, dataUrl, file.name || undefined);
          if (!res.attachment?.id) throw new Error('服务端未返回附件 ID');
          attachmentIds.push(res.attachment.id);
        } else {
          // 非图片文件（输入框粘贴长文本生成的 .txt）按文本附件上传。
          const text = await file.text();
          const res = await api.uploadTextAttachment(sessionId, text, file.name || undefined);
          if (!res.attachment?.id) throw new Error('服务端未返回附件 ID');
          attachmentIds.push(res.attachment.id);
        }
      }
      return attachmentIds;
    },
    [sessionId],
  );

  /** 当前运行结束且队列非空时，按 FIFO 自动发送队首（运行中不调用 messages 接口）。 */
  const autoSendHead = useCallback(
    async (item: QueuedMessage) => {
      if (!sessionId || autoBusyRef.current || steeringRef.current) return;
      if (sessionRef.current && sessionRef.current.model === null) {
        autoFailedRef.current.add(item.id);
        toast.error('尚未配置可用模型，请先前往「设置 → 模型」配置');
        return;
      }
      const activeSessionId = sessionId;
      autoBusyRef.current = true;
      setAutoSendingId(item.id);
      autoFollowRef.current = true;
      setShowJump(false);
      let sent = false;
      try {
        const attachmentIds = await uploadAttachments(item.attachments);
        if (sessionIdRef.current !== activeSessionId) return;
        await sendNow(item.text, attachmentIds.length > 0 ? attachmentIds : undefined);
        if (sessionIdRef.current !== activeSessionId) return;
        updateQueue((prev) => prev.filter((q) => q.id !== item.id));
        autoFailedRef.current.delete(item.id);
        sent = true;
      } catch (e) {
        autoFailedRef.current.add(item.id);
        if (sessionIdRef.current === activeSessionId) {
          toast.error(
            errMsg(
              e,
              item.attachments.length > 0
                ? '排队消息附件上传或发送失败，已保留在队列'
                : '排队消息发送失败，已保留在队列',
            ),
          );
        }
      } finally {
        // 成功时保留锁，等 running 变为 true 后由运行状态 effect 释放，避免连续两次自动发送并发。
        if (!sent) autoBusyRef.current = false;
        setAutoSendingId((cur) => (cur === item.id ? null : cur));
      }
    },
    [sessionId, sendNow, toast, updateQueue, uploadAttachments],
  );

  useEffect(() => {
    // 会话快照未就绪前禁止自动发送：此时 running 初始为 false，会把恢复的队首误发到未加载完的会话。
    if (!sessionReadyRef.current) return;
    if (running || hook.sending) return;
    if (autoBusyRef.current || steeringRef.current) return;
    const head = queueRef.current[0];
    if (!head) return;
    if (autoFailedRef.current.has(head.id)) return;
    void autoSendHead(head);
  }, [sessionReady, running, hook.sending, queued, autoSendHead]);

  /** 点击排队项「立即插话」：上传附件后调用 steer，成功即移出队列，失败保留。 */
  const handleSteerQueued = async (id: string) => {
    if (!sessionId || steeringRef.current || autoBusyRef.current) return;
    const item = queueRef.current.find((q) => q.id === id);
    if (!item) return;
    if (sessionRef.current && sessionRef.current.model === null) {
      toast.error('尚未配置可用模型，请先前往「设置 → 模型」配置');
      return;
    }
    const activeSessionId = sessionId;
    steeringRef.current = id;
    setSteeringId(id);
    autoFailedRef.current.delete(id);
    autoFollowRef.current = true;
    setShowJump(false);
    try {
      const attachmentIds = await uploadAttachments(item.attachments);
      if (sessionIdRef.current !== activeSessionId) return;
      await steerNow(item.text, attachmentIds.length > 0 ? attachmentIds : undefined);
      if (sessionIdRef.current !== activeSessionId) return;
      updateQueue((prev) => prev.filter((q) => q.id !== id));
    } catch (e) {
      if (sessionIdRef.current === activeSessionId) {
        toast.error(
          errMsg(e, item.attachments.length > 0 ? '插话附件上传或发送失败，请重试' : '插话失败，请重试'),
        );
      }
    } finally {
      steeringRef.current = null;
      setSteeringId((cur) => (cur === id ? null : cur));
    }
  };

  const removeQueued = (id: string) => {
    if (steeringRef.current === id || autoSendingId === id) return;
    updateQueue((prev) => prev.filter((q) => q.id !== id));
    autoFailedRef.current.delete(id);
  };

  // ---------------- 发送 / 停止 / 重试 ----------------
  const handleSend = async (content: string, attachments: File[] = []): Promise<boolean> => {
    if (!sessionId || hook.sending) return false;
    if (session && session.model === null) {
      toast.error('尚未配置可用模型，请先前往「设置 → 模型」配置');
      return false;
    }
    autoFollowRef.current = true;
    setShowJump(false);
    // 运行中发送默认排队：此时 messages 接口会报冲突，入队后由队列在当前运行结束后自动发送。
    if (running) {
      queueIdRef.current += 1;
      const item: QueuedMessage = {
        id: `queue-${Date.now()}-${queueIdRef.current}`,
        text: content,
        attachments,
        createdAt: Date.now(),
      };
      updateQueue((prev) => [...prev, item]);
      autoFailedRef.current.delete(item.id);
      return true;
    }
    try {
      const attachmentIds = await uploadAttachments(attachments);
      await sendNow(content, attachmentIds.length > 0 ? attachmentIds : undefined);
      return true;
    } catch (e) {
      toast.error(errMsg(e, attachments.length > 0 ? '附件上传或发送失败，请重试' : '发送失败'));
      return false;
    }
  };

  const handleStop = async () => {
    if (hook.stopping) return;
    try {
      await hook.stop();
    } catch (e) {
      toast.error(errMsg(e, '停止生成失败'));
    }
  };

  const [retryingId, setRetryingId] = useState<string | null>(null);
  const retryingRef = useRef<string | null>(null);
  const handleRetry = useCallback(
    async (message: UiMessage) => {
      if (retryingRef.current) return;
      retryingRef.current = message.id;
      setRetryingId(message.id);
      autoFollowRef.current = true;
      setShowJump(false);
      try {
        await hook.retry(message.id, message.runId ?? undefined);
      } catch (e) {
        toast.error(errMsg(e, '重试失败'));
      } finally {
        retryingRef.current = null;
        setRetryingId(null);
      }
    },
    [hook.retry, toast],
  );

  const applySession = hook.applySession;
  const handleModelChanged = useCallback(
    (next: Session) => {
      applySession(next);
      onSessionUpdated?.(next);
    },
    [applySession, onSessionUpdated],
  );

  // 模型 / 思考强度切换器：放在输入框底栏发送按钮左侧（不再占据对话头部右上角）。
  // 流式期间 ChatPanel 每 64ms 重渲染一次；缓存元素引用让这两个子组件跳过无意义的重复渲染。
  const composerSwitchers = useMemo(
    () =>
      session ? (
        <div className="composer-switchers">
          {providers && <ModelSwitcher session={session} providers={providers} onChanged={handleModelChanged} />}
          <ThinkingSwitcher session={session} onChanged={handleModelChanged} running={running} />
        </div>
      ) : null,
    [session, providers, handleModelChanged, running],
  );

  // 对话过程折叠：同一 runId 且已产出最终回答的 assistant 组收成可展开的「执行过程」折叠条。
  // hook.messages 在流式期间不变，按引用缓存渲染项，避免每次重渲染重新分组、也保住 memo 命中。
  const renderItems = useMemo(() => buildChatRenderItems(hook.messages), [hook.messages]);

  // ---------------- 渲染 ----------------
  const isTask = session?.kind === 'task';
  const deliveredTask = isTask && session?.task?.phase === 'delivered';
  const effTaskStatus: TaskStatus | null = isTask ? taskStatus ?? session?.task?.status ?? null : null;
  const taskStage =
    isTask && effTaskStatus && session?.task && session.task.status === effTaskStatus ? session.task : null;
  const knownStage = effTaskStatus ? TASK_STATUS_MAP[effTaskStatus] : null;
  const taskMeta = effTaskStatus
    ? {
        label: taskStage?.name || knownStage?.label || effTaskStatus,
        color: taskStage?.color || knownStage?.color || 'var(--text-3)',
      }
    : null;
  // 审批挂起发生在工具执行循环内部，此时 hook.live 仍在：只要当前会话还有待处理审批，
  // 就应当把「等待你的批准…」显示出来，而不是让工具卡片停在「执行中」而无任何提示。
  const awaitingApproval = approvals.length > 0;
  const showSkeleton = hook.loading && hook.messages.length === 0 && !hook.live;
  const hasMessages = hook.messages.length > 0 || !!hook.live;
  const showEmptyConversation =
    !!session && !hook.loading && !hook.loadError && !hasMessages && !(running && !hook.live);
  const showPending = running && (!hook.live || awaitingApproval);
  const worktreeCleaned = !!session?.worktree?.removedAt;
  // 已验收交付的任务即使 worktree 已清理也允许继续反馈：后端会为同一任务重建工作区并重开任务。
  const worktreeBlocked = worktreeCleaned && !deliveredTask;
  const sendDisabled = !session || noModel || worktreeBlocked;
  const sendDisabledReason = !session
    ? '正在加载会话…'
    : worktreeBlocked
      ? '该会话的独立 worktree 已清理，目录不存在；请新建对话或看板任务继续'
      : noModel
        ? '尚未配置可用模型，请先前往「设置 → 模型」配置'
        : '';

  return (
    <div className={`chat-panel${compact ? ' is-compact' : ''}`}>
      {!compact ? (
        <header className="chat-head">
          <div className="chat-head-main">
            {renaming ? (
              <input
                ref={titleRef}
                className="input title-input"
                aria-label="对话标题"
                value={titleDraft}
                maxLength={200}
                onChange={(e) => setTitleDraft(e.target.value)}
                onBlur={() => void commitRename()}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    e.currentTarget.blur();
                  } else if (e.key === 'Escape') {
                    cancelRenameRef.current = true;
                    setRenaming(false);
                  }
                }}
              />
            ) : (
              <div className="chat-title-row">
                <h1 className="chat-title" title={session?.title ?? '对话'}>
                  {session?.title || '对话'}
                </h1>
                <IconButton label="重命名对话" size="sm" onClick={startRename} disabled={!session || hook.loading}>
                  <Pencil size={13} />
                </IconButton>
              </div>
            )}
            <div className="chat-head-badges">
              {running && isTask ? (
                <Badge variant="accent" dot>
                  来自看板 · 执行中
                </Badge>
              ) : running ? (
                <Badge variant="accent" dot>
                  执行中
                </Badge>
              ) : (
                isTask &&
                taskMeta && (
                  <Badge variant="purple" dot dotColor={taskMeta.color}>
                    来自看板 · {taskMeta.label}
                  </Badge>
                )
              )}
              {hook.streamState === 'reconnecting' && (
                <Badge variant="warn" dot>
                  连接中断 · 重连中
                </Badge>
              )}
            </div>
          </div>
          <div className="chat-head-actions">
            {isTask && onGoBoard && (
              <Button size="sm" variant="ghost" icon={<SquareKanban size={13} />} onClick={onGoBoard}>
                打开看板
              </Button>
            )}
            {onToggleContext && (
              <IconButton
                label={contextOpen ? '收起上下文面板' : '展开上下文面板'}
                variant="ghost"
                active={contextOpen}
                onClick={onToggleContext}
                disabled={!session}
              >
                <PanelRight size={15} />
              </IconButton>
            )}
          </div>
        </header>
      ) : (
        <div className="chat-toolbar">
          <div className="chat-toolbar-left">
            {running && (
              <Badge variant="accent" dot>
                执行中
              </Badge>
            )}
            {hook.streamState === 'reconnecting' && (
              <Badge variant="warn" dot>
                重连中
              </Badge>
            )}
            <span className="chat-toolbar-hint">
              <ShieldCheck size={12} aria-hidden="true" /> 自主执行 · 敏感动作先问你
            </span>
          </div>
        </div>
      )}

      {noModel && (
        <div className="chat-banner chat-banner-warn" role="status">
          <AlertTriangle size={14} aria-hidden="true" />
          <span>尚未配置可用模型，请前往「设置 → 模型」添加 API Key 并选择默认模型。</span>
          {onGoModels && (
            <Button size="sm" variant="secondary" onClick={onGoModels}>
              前往模型设置
            </Button>
          )}
        </div>
      )}
      {hook.loadError && hasMessages && (
        <div className="chat-banner chat-banner-warn" role="status">
          <AlertTriangle size={14} aria-hidden="true" />
          <span>刷新会话状态失败：{hook.loadError}</span>
          <Button size="sm" variant="secondary" onClick={hook.refresh}>
            重试
          </Button>
        </div>
      )}
      {hook.rateLimit && (
        <div className="chat-banner chat-banner-rate-limit">
          <RateLimitBanner info={hook.rateLimit} compact={compact} />
        </div>
      )}

      <div className="chat-body">
        <div className="chat-main">
          <div className="chat-stream">
            <div className="chat-scroll" ref={scrollRef} onScroll={handleScroll} aria-label="消息列表">
              <div className="chat-messages">
                {showSkeleton && (
                  <div className="chat-skeleton" aria-hidden="true">
                    <div className="skeleton-msg">
                      <div className="skeleton-avatar" />
                      <div className="skeleton-lines">
                        <div className="skeleton-line" style={{ width: '42%' }} />
                        <div className="skeleton-line" style={{ width: '86%' }} />
                        <div className="skeleton-line" style={{ width: '64%' }} />
                      </div>
                    </div>
                    <div className="skeleton-msg">
                      <div className="skeleton-avatar" />
                      <div className="skeleton-lines">
                        <div className="skeleton-line" style={{ width: '72%' }} />
                        <div className="skeleton-line" style={{ width: '52%' }} />
                      </div>
                    </div>
                  </div>
                )}

                {hook.loadError && !hasMessages && !hook.loading && (
                  <div className="chat-load-error">
                    <ErrorBanner message={hook.loadError} onRetry={hook.reload} retryLabel="重新加载" />
                  </div>
                )}

                {showEmptyConversation && session && (
                  <div className="conv-empty">
                    <div className="conv-empty-icon" aria-hidden="true">
                      <Sparkles size={20} />
                    </div>
                    <div className="conv-empty-title">{session.title || '新的对话'}</div>
                    <p className="conv-empty-text">
                还没有消息。描述你想完成的事情，Agent 会在当前目录中自主执行，敏感动作按自主权策略先问你。
                    </p>
                    <div className="conv-empty-meta">
                      <Badge variant="neutral">{session.workspaceName || '工作区'}</Badge>
                      <Badge variant="neutral">{session.gitMode === 'worktree' ? '独立 worktree' : '直接模式'}</Badge>
                      <Badge variant="accent" icon={<ShieldCheck size={11} />}>
                  自主执行 · 动作级审批
                      </Badge>
                    </div>
                  </div>
                )}

                {renderItems.map((item) =>
                  item.kind === 'process' ? (
                    <ProcessTurn
                      key={item.key}
                      process={item.process}
                      final={item.final}
                      stats={item.stats}
                      sessionId={sessionId}
                      sessionKind={session?.kind}
                    />
                  ) : (
                    <MessageItem
                      key={item.key}
                      message={item.message}
                      canRetry={item.message.role === 'error' && item.message.id === lastMessage?.id && !running}
                      retrying={retryingId === item.message.id}
                      onRetry={handleRetry}
                      sessionId={sessionId}
                      sessionKind={session?.kind}
                    />
                  ),
                )}

                {hook.live && (
                  <LiveMessage
                    live={hook.live}
                    stopping={hook.stopping}
                    awaitingApproval={awaitingApproval}
                    sessionId={sessionId}
                    sessionKind={session?.kind}
                  />
                )}

                {showPending && (
                  <div className="msg msg-assistant msg-live">
                    <div className="msg-avatar is-live" aria-hidden="true">
                      <Sparkles size={14} />
                    </div>
                    <div className="msg-main">
                      <div className="thinking-row">
                        {approvals.length > 0 ? (
                          <ShieldAlert size={14} aria-hidden="true" />
                        ) : questions.length > 0 ? (
                          <MessageCircleQuestion size={14} aria-hidden="true" />
                        ) : (
                          <Loader2 size={14} className="spin" aria-hidden="true" />
                        )}
                        <span>
                          {approvals.length > 0
                            ? '等待你的批准…'
                            : questions.length > 0
                              ? '等待你的回答…'
                              : hook.stopping
                                ? '正在停止…'
                                : '正在思考…'}
                        </span>
                      </div>
                    </div>
                  </div>
                )}

              </div>
            </div>

            {showJump && (
              <button type="button" className="jump-bottom" onClick={scrollToBottom}>
                <ArrowDown size={13} aria-hidden="true" /> 回到底部
              </button>
            )}
          </div>

          {questions.length > 0 && (
            <div className="chat-question-dock" role="region" aria-label="Agent 在等你回答">
              <div className="chat-question-dock-head">
                <MessageCircleQuestion size={14} aria-hidden="true" />
                <span>Agent 在等你回答</span>
                <span className="chat-question-dock-sub">
                  共 {questions.length} 个问题，提交后会自动继续当前运行
                </span>
              </div>
              <div className="chat-question-dock-list">
                {questions.map((q) => (
                  <AgentQuestionCard key={q.id} question={q} compact onResolved={handleQuestionResolved} />
                ))}
              </div>
            </div>
          )}

          {approvals.length > 0 && <ApprovalDock approvals={approvals} onDecided={handleApprovalDecided} />}

          <UsageStrip
            usage={hook.usage}
            running={running}
            contextOpen={contextOpen}
            onToggleContext={onToggleContext}
          />

          {queued.length > 0 && (
            <div className="chat-queue" role="region" aria-label="排队待发送消息">
              <div className="chat-queue-head">
                <Clock size={12} aria-hidden="true" />
                <span className="chat-queue-title">排队消息（{queued.length}）</span>
                <span className="chat-queue-sub">
                  当前运行结束后按顺序自动发送；点击排队项可立即插话
                </span>
              </div>
              <ul className="chat-queue-list">
                {queued.map((item) => {
                  const busy = steeringId === item.id || autoSendingId === item.id;
                  const blocked = steeringId !== null || autoSendingId !== null;
                  const failed = autoFailedRef.current.has(item.id) && !busy;
                  const summary = item.text.replace(/\s+/g, ' ').trim();
                  return (
                    <li
                      key={item.id}
                      className={cx('chat-queue-item', busy && 'is-busy', failed && 'is-failed')}
                    >
                      <button
                        type="button"
                        className="chat-queue-main"
                        onClick={() => void handleSteerQueued(item.id)}
                        disabled={busy || blocked}
                        title="立即发送给正在运行的总控，不等待本轮结束"
                        aria-label={`立即插话：${summary || '（仅附件）'}`}
                      >
                        <CornerDownRight size={13} aria-hidden="true" className="chat-queue-steer-icon" />
                        <span className="chat-queue-text">{summary || '（仅附件）'}</span>
                        {item.attachments.length > 0 && (
                          <span className="chat-queue-attachments">附件 {item.attachments.length}</span>
                        )}
                        <span className="chat-queue-action">
                          {busy && <Loader2 size={12} className="spin" aria-hidden="true" />}
                          {steeringId === item.id
                            ? '插话中…'
                            : autoSendingId === item.id
                              ? '发送中…'
                              : failed
                                ? '重试插话'
                                : '点击插话'}
                        </span>
                      </button>
                      <button
                        type="button"
                        className="chat-queue-remove"
                        onClick={() => removeQueued(item.id)}
                        disabled={busy}
                        title="移除这条排队消息"
                        aria-label="移除排队消息"
                      >
                        <X size={13} aria-hidden="true" />
                      </button>
                    </li>
                  );
                })}
              </ul>
            </div>
          )}

          <Composer
            running={running}
            stopping={hook.stopping}
            sending={hook.sending}
            draftId={sessionId}
            sendDisabled={sendDisabled}
            sendDisabledReason={sendDisabledReason}
            placeholderText={
              deliveredTask
                ? '对交付有反馈？直接说，发送后任务会重新进入执行中，总控按反馈继续修改…'
                : undefined
            }
            streamState={hook.streamState}
            beforeSend={composerSwitchers}
            onSend={handleSend}
            onStop={() => void handleStop()}
          />
        </div>

        {!compact && contextOpen && session && (
          <ContextPanel
            session={session}
            providers={providers}
            usage={hook.usage}
            onRefresh={hook.refresh}
            onGoModels={onGoModels}
          />
        )}
      </div>
    </div>
  );
}
