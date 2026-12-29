import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowDown,
  Loader2,
  MessageCircleQuestion,
  PanelRight,
  Pencil,
  ShieldCheck,
  Sparkles,
  SquareKanban,
} from 'lucide-react';
import { api, errMsg } from '../../api';
import { useChatSession } from '../../hooks/useChatSession';
import { sameSnapshot } from '../../lib/snapshot';
import {
  TASK_STATUS_MAP,
  type AgentQuestion,
  type ProvidersResponse,
  type Session,
  type TaskStatus,
  type UiMessage,
} from '../../types';
import { ErrorBanner, IconButton, Button, Badge } from '../ui';
import { AgentQuestionCard } from '../AgentQuestionCard';
import { useToast } from '../ToastProvider';
import { Composer } from './Composer';
import { ContextPanel } from './ContextPanel';
import { LiveMessage, MessageItem } from './MessageItem';
import { ModelSwitcher } from './ModelSwitcher';
import { ThinkingSwitcher } from './ThinkingSwitcher';
import { ConsultExecToggle } from './ConsultExecToggle';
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

  // ---------------- 发送 / 停止 / 重试 ----------------
  const handleSend = async (content: string, attachments: File[] = []): Promise<boolean> => {
    if (!sessionId || hook.sending) return false;
    if (session && session.model === null) {
      toast.error('尚未配置可用模型，请先前往「设置 → 模型」配置');
      return false;
    }
    autoFollowRef.current = true;
    setShowJump(false);
    try {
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
      await hook.send(content, attachmentIds.length > 0 ? attachmentIds : undefined);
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

  // 模型 / 思考强度 / 咨询命令切换器：放在输入框底栏发送按钮左侧（不再占据对话头部右上角）；咨询命令仅 chat 会话显示。
  // 流式期间 ChatPanel 每 64ms 重渲染一次；缓存元素引用让这两个子组件跳过无意义的重复渲染。
  const composerSwitchers = useMemo(
    () =>
      session ? (
        <div className="composer-switchers">
          {providers && <ModelSwitcher session={session} providers={providers} onChanged={handleModelChanged} />}
          <ThinkingSwitcher session={session} onChanged={handleModelChanged} running={running} />
          {session.kind === 'chat' && (
            <ConsultExecToggle session={session} onChanged={handleModelChanged} running={running} />
          )}
        </div>
      ) : null,
    [session, providers, handleModelChanged, running],
  );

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
  const showSkeleton = hook.loading && hook.messages.length === 0 && !hook.live;
  const hasMessages = hook.messages.length > 0 || !!hook.live;
  const showEmptyConversation =
    !!session && !hook.loading && !hook.loadError && !hasMessages && !(running && !hook.live);
  const showPending = running && !hook.live;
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

                {hook.messages.map((m) => (
                  <MessageItem
                    key={m.id}
                    message={m}
                    canRetry={m.role === 'error' && m.id === lastMessage?.id && !running}
                    retrying={retryingId === m.id}
                    onRetry={handleRetry}
                  />
                ))}

                {hook.live && <LiveMessage live={hook.live} stopping={hook.stopping} />}

                {showPending && (
                  <div className="msg msg-assistant msg-live">
                    <div className="msg-avatar is-live" aria-hidden="true">
                      <Sparkles size={14} />
                    </div>
                    <div className="msg-main">
                      <div className="thinking-row">
                        {questions.length > 0 ? (
                          <MessageCircleQuestion size={14} aria-hidden="true" />
                        ) : (
                          <Loader2 size={14} className="spin" aria-hidden="true" />
                        )}
                        <span>
                          {questions.length > 0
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

          <UsageStrip
            usage={hook.usage}
            running={running}
            contextOpen={contextOpen}
            onToggleContext={onToggleContext}
          />

          <Composer
            running={running}
            stopping={hook.stopping}
            sending={hook.sending}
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
