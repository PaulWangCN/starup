import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
// Composer / MessageAttachments / 排队条复用对话页样式；chat.css 先于 task.css 加载，任务页限定覆盖写在 task.css。
import '../styles/chat.css';
import '../styles/task.css';
import {
  AlertTriangle,
  ArrowLeft,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  FileText,
  Gauge,
  GitCompare,
  GitBranch,
  History,
  ListChecks,
  Loader2,
  MessageSquare,
  MessageCircleQuestion,
  Megaphone,
  Network,
  Pause,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Send,
  ShieldCheck,
  Sparkles,
  SquareKanban,
  Trash2,
  Users,
  Wrench,
  X,
} from 'lucide-react';
import { api, errMsg, type WorkflowAction } from '../api';
import { navigate } from '../router';
import { useToast } from '../components/ToastProvider';
import { Button, Badge, ConfirmDialog } from '../components/ui';
import { AcceptanceReportModal } from '../components/task/AcceptanceReportModal';
import { LiveElapsed } from '../components/task/LiveElapsed';
import { TeamConstellation } from '../components/task/TeamConstellation';
import { DeliveryChip, DeliveryStatusBadge, TaskOutcomePanel } from '../components/task/DeliveryStatus';
import { AgentQuestionCard } from '../components/AgentQuestionCard';
import { AcpRefText } from '../components/chat/AcpRefTag';
import { Composer } from '../components/chat/Composer';
import { QueuedMessages } from '../components/chat/QueuedMessages';
import { MessageAttachments } from '../components/chat/MessageAttachments';
import { ProcessFoldGroup } from '../components/chat/ProcessFoldGroup';
import { ModelSwitcher } from '../components/chat/ModelSwitcher';
import { ThinkingSwitcher } from '../components/chat/ThinkingSwitcher';
import { Markdown } from '../components/Markdown';
import { RateLimitBanner } from '../components/RateLimitBanner';
import { useProviders } from '../hooks/useProviders';
import { cx } from '../lib/cx';
import { keepIfSame } from '../lib/snapshot';
import { buildChatRenderItems } from '../lib/chatTurnGroups';
import { isErrorMessage, messageRole } from '../lib/messageRole';
import {
  attachmentUploadKind,
  buildTaskMessagePayload,
  queuedSendFailureFallback,
  sendFailureFallback,
  steerFailureFallback,
  TASK_NO_MODEL_MESSAGE,
  taskChatRunning,
  taskComposerAvailability,
  taskComposerPlaceholder,
  taskModelMissing,
} from '../lib/taskChatComposer';
import { persistQueue, readPersistedQueue } from '../lib/taskChatQueuePersistence';
import {
  appendQueuedMessage,
  canMoveQueuedMessage,
  editQueuedMessageText,
  moveQueuedMessage,
  nextAutoFailedOnRunningChange,
  removeQueuedMessage,
  shouldAutoSendQueueHead,
  steerResultRemovesQueued,
  taskQueuedMessageId,
  type TaskQueuedMessage,
} from '../lib/taskChatQueue';
import {
  fmtDuration,
  fmtTime,
  isAttentionWaiting,
  normalizePhase,
  pauseKindHint,
  phaseDisplayLabel,
  PHASE_ORDER,
  readableMultiline,
  taskAttentionHint,
  taskStatusDisplayLabel,
  taskStatusNextText,
} from '../lib/taskStatusText';
import { gradeCounts, splitReviewGrades } from '../lib/reviewGrades';
import { groupVerificationFindings, parseVerificationRecord, stripVerificationBlock } from '../lib/verification';
import {
  allSelected,
  buildFindingsInstruction,
  buildLegacyIssuesInstruction,
  legacyIssueKey,
  legacyIssueKeys,
  selectableFindings,
  selectedFindings,
  selectedLegacyIssues,
  toggleSelection,
} from '../lib/acceptanceUnresolved';
import { VerificationRecordView } from '../components/task/VerificationRecordView';
import {
  type AgentQuestion,
  type ApprovalRequest,
  type DeliveryAction,
  type GitFileDiff,
  type GitStatus,
  type ReviewCommentSide,
  type Session,
  type TaskEvent,
  type TaskEventPhase,
  type TaskOutcomeView,
  type TaskPhase,
  type TaskReviewComment,
  type UiMessage,
  type UiToolCall,
  type WorkflowView,
} from '../types';

type Tab = 'overview' | 'process' | 'changes' | 'verify' | 'artifacts';

const TABS: Array<{ key: Tab; label: string }> = [
  { key: 'overview', label: '概览' },
  { key: 'process', label: '过程' },
  { key: 'changes', label: '改动' },
  { key: 'verify', label: '验证' },
  { key: 'artifacts', label: '产出物' },
];

// ---------- 4.0 Diff 行内批注：统一 diff 逐行解析出真实行号与侧 ----------

interface DiffDisplayLine {
  key: string;
  text: string;
  tone: 'meta' | 'add' | 'del' | 'context';
  /** 可批注的行才有侧与行号；meta 行为 null */
  side: ReviewCommentSide | null;
  lineNo: number | null;
  /** 去掉 diff 前缀后的原始代码行，作为批注的 lineText 快照 */
  code: string;
}

const HUNK_HEADER_RE = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

function parseUnifiedDiff(diff: string): DiffDisplayLine[] {
  const out: DiffDisplayLine[] = [];
  const lines = diff.split('\n');
  let oldLine = 0;
  let newLine = 0;
  let inHunk = false;
  const pushMeta = (i: number, text: string) => {
    out.push({ key: `l${i}`, text, tone: 'meta', side: null, lineNo: null, code: '' });
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!inHunk) {
      const m = HUNK_HEADER_RE.exec(line);
      if (m) {
        oldLine = Number(m[1]);
        newLine = Number(m[2]);
        inHunk = true;
      }
      pushMeta(i, line);
      continue;
    }
    // 进入 hunk 后：下一个 hunk 头、新文件头 \ No newline 标记都是元信息
    if (line.startsWith('@@')) {
      const m = HUNK_HEADER_RE.exec(line);
      if (m) {
        oldLine = Number(m[1]);
        newLine = Number(m[2]);
      }
      pushMeta(i, line);
      continue;
    }
    if (line.startsWith('diff --git ')) {
      inHunk = false;
      pushMeta(i, line);
      continue;
    }
    if (line.startsWith('\\')) {
      pushMeta(i, line);
      continue;
    }
    if (line.startsWith('+')) {
      out.push({ key: `l${i}`, text: line, tone: 'add', side: 'new', lineNo: newLine, code: line.slice(1) });
      newLine++;
      continue;
    }
    if (line.startsWith('-')) {
      out.push({ key: `l${i}`, text: line, tone: 'del', side: 'old', lineNo: oldLine, code: line.slice(1) });
      oldLine++;
      continue;
    }
    if (line.startsWith(' ')) {
      out.push({ key: `l${i}`, text: line, tone: 'context', side: 'context', lineNo: newLine, code: line.slice(1) });
      oldLine++;
      newLine++;
      continue;
    }
    if (line === '') {
      // split 产生的末尾空串是 diff 结尾换行的哨兵，不显示；中间的空串按空白上下文行处理
      if (i === lines.length - 1) continue;
      out.push({ key: `l${i}`, text: ' ', tone: 'context', side: 'context', lineNo: newLine, code: '' });
      oldLine++;
      newLine++;
      continue;
    }
    pushMeta(i, line);
  }
  return out;
}

function commentKeyOf(filePath: string, side: ReviewCommentSide, lineNo: number): string {
  return `${filePath}:${side}:${lineNo}`;
}

function commentSideLabel(side: ReviewCommentSide): string {
  return side === 'new' ? '新文件行' : side === 'old' ? '旧文件行' : '上下文行';
}

const ARTIFACT_LABEL: Record<string, string> = {
  plan: '计划',
  step: '步骤产出',
  review: '验证结论',
  note: '备注',
  doc: '文档',
  test: '测试',
  code: '代码',
};

const EVENT_PHASE_LABEL: Record<string, string> = {
  understand: '需求',
  plan: '计划',
  execute: '执行',
  verify: '验证',
  accept: '验收',
  feedback: '反馈',
  system: '系统',
};

const EVENT_PHASES: TaskEventPhase[] = ['understand', 'plan', 'execute', 'verify', 'accept', 'feedback', 'system'];

const ACTION_CATEGORY_LABEL: Record<string, string> = {
  read: '读取',
  write: '写入',
  exec: '执行命令',
  network: '网络访问',
  publish: '发布',
  secrets: '密钥',
  delete: '删除',
};

const CHECKPOINT_KIND_LABEL: Record<string, string> = {
  manual: '手动保存',
  before_step: '步骤前自动',
  after_step: '步骤后自动',
  pre_rollback: '回滚前自动备份',
  budget: '预算用尽自动保存',
};

const APPROVAL_RISK_LABEL: Record<string, string> = {
  low: '低风险',
  medium: '中风险',
  high: '高风险',
};

/** 把验证结论拆成「结论摘要」与「问题清单」，让验收卡片能直接展示未解决的问题。 */
function splitReviewContent(content: string): { summary: string; issues: string[] } {
  // 逐条结果块 / 结构化验证块只供结构化展示；摘要与问题清单只看人类可读正文。
  const text = stripVerificationBlock(splitReviewGrades(content).body);
  const marker = '\n\n**问题清单**：\n';
  const idx = text.indexOf(marker);
  if (idx < 0) return { summary: text.trim(), issues: [] };
  const summary = text.slice(0, idx).trim();
  const issues = text
    .slice(idx + marker.length)
    .split(/\r?\n/)
    .map((line) => line.replace(/^\s*\d+[.)、]\s*/, '').trim())
    .filter(Boolean);
  return { summary, issues };
}

function reviewPassed(artifact: { title: string }): boolean {
  return /验收通过/.test(artifact.title);
}

type StatusTone = 'neutral' | 'accent' | 'success' | 'danger' | 'warn';

const WORKER_STATUS_LABEL: Record<string, string> = {
  queued: '排队中',
  running: '执行中',
  idle: '空闲',
  reported: '已汇报',
  merged: '已合并',
  stopped: '已停止',
  failed: '失败',
};

function workerStatusLabel(status: string): string {
  return WORKER_STATUS_LABEL[status] ?? status;
}

/**
 * 概览面向用户的统一口径：把共享文案 / 后端 attention 里的「总控」「验证者」
 * 统一成「AI」「AI 验证」（仅前端展示文案，不影响后端与状态机标识）。
 */
function unifyTerms(text: string): string {
  return String(text ?? '')
    .replace(/只读验证子代理/g, 'AI 验证')
    .replace(/验证子代理/g, 'AI 验证')
    .replace(/总控/g, 'AI')
    .replace(/验证者/g, 'AI 验证');
}

/** 总控状态：plan.status 映射为中文；planning/executing 都视作执行中。 */
function controllerStatusLabel(status: string | null | undefined): string {
  switch (status) {
    case 'executing':
    case 'planning':
    case 'review':
      return '执行中';
    case 'paused':
      return '已暂停';
    case 'completed':
      return '已完成';
    case 'cancelled':
      return '已取消';
    case 'failed':
      return '执行失败';
    default:
      return '待启动';
  }
}

function controllerStatusTone(status: string | null | undefined): StatusTone {
  switch (status) {
    case 'executing':
    case 'planning':
    case 'review':
      return 'accent';
    case 'completed':
      return 'success';
    case 'paused':
      return 'warn';
    case 'failed':
      return 'danger';
    case 'cancelled':
      return 'neutral';
    default:
      return 'neutral';
  }
}

function phaseTone(phase: TaskPhase | string | undefined): string {
  const normalized = normalizePhase(phase ?? 'developing');
  switch (normalized) {
    case 'developing':
      return 'is-dev';
    case 'awaiting_acceptance':
      return 'is-accept';
    case 'done':
      return 'is-done';
    case 'cancelled':
      return 'is-cancel';
    default:
      return 'is-dev';
  }
}

/** 审批理由（后端新增的可选字段 rationale）：旧数据/未提供时返回空串，由界面显示兜底文案。 */
function approvalRationale(ap: ApprovalRequest): string {
  const raw = (ap as ApprovalRequest & { rationale?: unknown }).rationale;
  return typeof raw === 'string' ? raw.trim() : '';
}

/** 把待发送图片读成 data URL，随后由上传接口换取附件 ID（与对话页 ChatPanel 一致）。 */
function readImageFileAsDataUrl(file: File): Promise<string> {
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

/**
 * 「与总控对话」的过程折叠相关轻量渲染（仅任务页使用，样式沿用 .task-* 与 chat.css 的 .process-fold*）。
 * 过程消息已被 buildChatRenderItems 按同一 runId 收成 process 项，这里只关心怎么把一条消息画出来。
 */

/** 工具调用 chips（运行中 / 成功 / 失败三态），折叠体内外共用。 */
function TaskToolChips({ toolCalls }: { toolCalls: UiToolCall[] }) {
  if (toolCalls.length === 0) return null;
  return (
    <div className="task-msg-tools">
      {toolCalls.map((tc) => (
        <span
          key={tc.id}
          className={cx('task-tool-chip', tc.success === false && 'is-fail')}
          title={tc.result ?? tc.arguments}
        >
          {tc.success === false ? <X size={11} /> : tc.success ? <Check size={11} /> : <Loader2 size={11} />}
          {tc.name}
        </span>
      ))}
    </div>
  );
}

/** 折叠体内的轻量「思考过程」文本块：任务页不引入重型 Markdown 渲染，只保留可读的纯文本。 */
function TaskReasoningText({ text }: { text: string }) {
  return (
    <div className="task-process-reasoning">
      <div className="task-process-reasoning-label">思考过程</div>
      <div className="task-process-reasoning-text">
        <AcpRefText text={text} />
      </div>
    </div>
  );
}

/** 过程消息里的非空思考文本（纯空白视为没有）。 */
function nonEmptyReasoning(message: UiMessage): string | null {
  const reasoning = message.reasoning;
  return typeof reasoning === 'string' && reasoning.trim().length > 0 ? reasoning : null;
}

/**
 * 单条对话消息（原内联渲染抽出：角色标签、正文、附件、工具 chips、已停止标记、error 样式）。
 * 角色只按后端下发的 role 判定，不再按正文前缀嗅探：
 * - system → 系统通知（is-system），不是「你」的用户气泡；
 * - user → 你（原文展示，不做任何前后缀加工）；
 * - 其余（assistant / 未知）→ 总控 / agentName。
 */
function TaskChatMessage({ message, agentName }: { message: UiMessage; agentName: string }) {
  if (isErrorMessage(message)) {
    return (
      <div className="task-msg is-error">
        <AlertTriangle size={13} /> <div>{message.content}</div>
      </div>
    );
  }
  const role = messageRole(message);
  const isUser = role === 'user';
  const isSystem = role === 'system';
  return (
    <div className={cx('task-msg', isSystem ? 'is-system' : isUser ? 'is-user' : 'is-agent')}>
      <div className="task-msg-role">{isSystem ? '系统通知' : isUser ? '你' : agentName}</div>
      <div className="task-msg-body">
        {message.content ? (
          <div className="task-msg-text">
            <AcpRefText text={message.content} />
          </div>
        ) : null}
        {message.attachments && message.attachments.length > 0 && <MessageAttachments attachments={message.attachments} />}
        {message.toolCalls && message.toolCalls.length > 0 && <TaskToolChips toolCalls={message.toolCalls} />}
        {message.stopped ? <div className="task-msg-meta">已停止生成</div> : null}
      </div>
    </div>
  );
}

/** 折叠展开体里的一步过程：思考文本块 + 正文 + 工具 chips + 已停止标记（沿用 .process-step 的虚线分隔）。 */
function TaskProcessStep({ message }: { message: UiMessage }) {
  const reasoning = nonEmptyReasoning(message);
  return (
    <div className="process-step task-process-step">
      {reasoning && <TaskReasoningText text={reasoning} />}
      {message.content ? (
        <div className="task-msg-text">
          <AcpRefText text={message.content} />
        </div>
      ) : null}
      {message.toolCalls && message.toolCalls.length > 0 && <TaskToolChips toolCalls={message.toolCalls} />}
      {message.stopped ? <div className="task-msg-meta">已停止生成</div> : null}
    </div>
  );
}

export function TaskPage({ taskId }: { taskId: string }) {
  const toast = useToast();
  // 输入区复用的模型 / 思考强度切换器需要全局模型配置。
  const providers = useProviders();
  const [tab, setTab] = useState<Tab>('overview');
  const [session, setSession] = useState<Session | null>(null);
  const [wf, setWf] = useState<WorkflowView | null>(null);
  const [messages, setMessages] = useState<UiMessage[]>([]);
  const [events, setEvents] = useState<TaskEvent[]>([]);
  const [approvals, setApprovals] = useState<ApprovalRequest[]>([]);
  const [git, setGit] = useState<GitStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  // ---------- 与总控对话：输入区复用 Composer；运行中排队 / 插话 / 发送 / 停止状态 ----------
  // 排队队列初始值从 localStorage 恢复（惰性初始化，只读一次）；下方 queueRef 复用同一份结果，
  // 保证首帧 ref 与 state 一致，避免空数组把已恢复的排队消息覆盖掉。
  const initialQueueRef = useRef<TaskQueuedMessage<File>[] | null>(null);
  if (initialQueueRef.current === null) initialQueueRef.current = readPersistedQueue('task', taskId);
  const [queued, setQueued] = useState<TaskQueuedMessage<File>[]>(() => initialQueueRef.current ?? []);
  const [steeringId, setSteeringId] = useState<string | null>(null);
  const [autoSendingId, setAutoSendingId] = useState<string | null>(null);
  const [sendingChat, setSendingChat] = useState(false);
  const [stoppingChat, setStoppingChat] = useState(false);
  const [replyMode, setReplyMode] = useState<null | 'rework'>(null);
  const [note, setNote] = useState('');
  // 只读验证连续多轮未通过暂停态：内联「打回重做」原因输入
  const [decisionReworkOpen, setDecisionReworkOpen] = useState(false);
  const [decisionReworkReason, setDecisionReworkReason] = useState('');
  const [openEvents, setOpenEvents] = useState<Record<string, boolean>>({});
  const [openArtifacts, setOpenArtifacts] = useState<Record<string, boolean>>({});
  const [eventPhase, setEventPhase] = useState<'all' | TaskEventPhase>('all');
  const [showRelations, setShowRelations] = useState(false);
  const [showCheckpoints, setShowCheckpoints] = useState(false);
  const [editingBudget, setEditingBudget] = useState(false);
  // 侧栏「任务详情」里的预算区块默认收起成一行摘要；进入编辑时自动展开。
  const [budgetOpen, setBudgetOpen] = useState(false);
  const [budgetDraft, setBudgetDraft] = useState({ cost: '', tokens: '', minutes: '' });
  const [budgetError, setBudgetError] = useState<string | null>(null);
  const [budgetSaving, setBudgetSaving] = useState(false);
  const [reportOpen, setReportOpen] = useState(false);
  const [checkpointLabel, setCheckpointLabel] = useState('');
  const [diffFile, setDiffFile] = useState<string | null>(null);
  const [fileDiff, setFileDiff] = useState<GitFileDiff | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const [diffError, setDiffError] = useState<string | null>(null);
  // ---------- 4.0 结构化提问：待你回答的 Agent 问题 ----------
  const [questions, setQuestions] = useState<AgentQuestion[]>([]);
  // ---------- 4.0 Diff 行内批注 ----------
  const [reviewComments, setReviewComments] = useState<TaskReviewComment[]>([]);
  const [commentsError, setCommentsError] = useState<string | null>(null);
  const [commentTarget, setCommentTarget] = useState<{
    key: string;
    filePath: string;
    lineNo: number;
    side: ReviewCommentSide;
    lineText: string;
  } | null>(null);
  const [commentBodies, setCommentBodies] = useState<Record<string, string>>({});
  const [commentSaving, setCommentSaving] = useState(false);
  const [commentSaveError, setCommentSaveError] = useState<string | null>(null);
  const [sendingComments, setSendingComments] = useState(false);
  const [sendCommentsError, setSendCommentsError] = useState<string | null>(null);
  const [focusCommentKey, setFocusCommentKey] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<TaskReviewComment | null>(null);
  const [deletingComment, setDeletingComment] = useState(false);
  const [deleteCommentError, setDeleteCommentError] = useState<string | null>(null);
  const [nowTick, setNowTick] = useState(() => Date.now());
  // ---------- 验收卡片「未解决项」多选：key 由 acceptanceUnresolved 统一生成 ----------
  const [acceptSelection, setAcceptSelection] = useState<Set<string>>(() => new Set());
  /** 当前勾选对应的验证记录签名；签名变化（出现新的验证记录）时重置为全选。 */
  const acceptSelectionSigRef = useRef('');
  const acceptKeysRef = useRef<string[]>([]);
  // ---------- 成果事实包与交付动作（验收只标记状态；提交/合并/推送由用户按需触发） ----------
  const [outcome, setOutcome] = useState<TaskOutcomeView | null>(null);
  const [outcomeLoading, setOutcomeLoading] = useState(false);
  const [outcomeError, setOutcomeError] = useState<string | null>(null);
  const [deliveryAction, setDeliveryAction] = useState<DeliveryAction | null>(null);
  const [deliveryError, setDeliveryError] = useState<string | null>(null);
  const outcomeSeqRef = useRef(0);
  const aliveRef = useRef(true);
  const diffRef = useRef<HTMLDivElement | null>(null);
  /** 输入区容器：已完成任务的「继续反馈」按钮滚动到此处并聚焦其中的 textarea（由 Composer 渲染）。 */
  const chatComposerRef = useRef<HTMLDivElement | null>(null);
  const questionsReqRef = useRef(0);
  const commentsReqRef = useRef(0);
  const loadSeqRef = useRef(0);
  const loadInFlightRef = useRef(0);
  // ---------- 与总控对话：排队 / 插话的 ref 镜像（回调中读取最新值，避免闭包过期） ----------
  const queueRef = useRef<TaskQueuedMessage<File>[]>(initialQueueRef.current ?? []);
  /** 最新 taskId：排队队列持久化在 taskId 变化后仍写入当前任务的存储键。 */
  const taskIdRef = useRef(taskId);
  taskIdRef.current = taskId;
  const queueIdRef = useRef(0);
  const steeringRef = useRef<string | null>(null);
  const autoBusyRef = useRef(false);
  /** 自动发送失败的排队项：本轮跳过不再重试，直到用户再次交互或下一次运行结束。 */
  const autoFailedRef = useRef<Set<string>>(new Set());
  const sessionRef = useRef<Session | null>(null);
  sessionRef.current = session;

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  const load = useCallback(
    async (silent = false) => {
      // 上一轮 5 个接口还没回来时忽略本轮轮询，避免慢请求叠加堆积。
      if (loadInFlightRef.current !== 0) return;
      const seq = ++loadSeqRef.current;
      loadInFlightRef.current = seq;
      try {
        const [s, w, m, e, a] = await Promise.all([
          api.getSession(taskId),
          api.getTaskWorkflow(taskId),
          api.getMessages(taskId),
          api.getTaskEvents(taskId),
          api.listApprovals('pending'),
        ]);
        if (!aliveRef.current || seq !== loadSeqRef.current) return;
        const nextApprovals = (a.approvals ?? []).filter((x) => x.taskId === taskId || x.sessionId === taskId);
        // 2.5s 轮询常见情况下 5 个接口内容完全没变：保持旧引用以跳过整套任务页重渲染。
        setSession((prev) => keepIfSame(prev, s.session));
        setWf((prev) => keepIfSame(prev, w.workflow));
        setMessages((prev) => keepIfSame(prev, m.messages ?? []));
        setEvents((prev) => keepIfSame(prev, e.events ?? []));
        setApprovals((prev) => keepIfSame(prev, nextApprovals));
        setError(null);
      } catch (err) {
        if (aliveRef.current && seq === loadSeqRef.current && !silent) setError(errMsg(err));
      } finally {
        if (loadInFlightRef.current === seq) loadInFlightRef.current = 0;
        if (aliveRef.current && seq === loadSeqRef.current && !silent) setLoading(false);
      }
    },
    [taskId],
  );

  // 成果事实包（代码位置 / 改动概况 / 验证证据 / git 习惯 / 最近交付）：只读，验收后、交付动作后与任务事件更新后重新拉取。
  const loadOutcome = useCallback(
    async (silent = false) => {
      const seq = ++outcomeSeqRef.current;
      if (!silent) setOutcomeLoading(true);
      try {
        const res = await api.taskOutcome(taskId);
        if (!aliveRef.current || seq !== outcomeSeqRef.current) return;
        setOutcome((prev) => keepIfSame(prev, res.outcome ?? null));
        setOutcomeError(null);
      } catch (err) {
        if (aliveRef.current && seq === outcomeSeqRef.current && !silent) {
          setOutcomeError(errMsg(err, '加载成果信息失败'));
        }
      } finally {
        if (aliveRef.current && seq === outcomeSeqRef.current) setOutcomeLoading(false);
      }
    },
    [taskId],
  );

  useEffect(() => {
    // 切换任务：作废旧任务在途响应，并允许新任务立即发起加载。
    loadSeqRef.current += 1;
    loadInFlightRef.current = 0;
    outcomeSeqRef.current += 1;
    setOutcome(null);
    setOutcomeError(null);
    setOutcomeLoading(false);
    setDeliveryAction(null);
    setDeliveryError(null);
    setLoading(true);
    setTab('overview');
    setEventPhase('all');
    setShowRelations(false);
    setEditingBudget(false);
    setBudgetDraft({ cost: '', tokens: '', minutes: '' });
    setBudgetError(null);
    setBudgetSaving(false);
    setDiffFile(null);
    setFileDiff(null);
    setDiffError(null);
    setSession(null);
    setWf(null);
    // 切换任务：从持久化恢复新任务的排队消息（旧任务的持久化数据保留，不在此清除），并清空在途标记。
    const restoredQueue = readPersistedQueue('task', taskId);
    queueRef.current = restoredQueue;
    setQueued(restoredQueue);
    steeringRef.current = null;
    setSteeringId(null);
    autoBusyRef.current = false;
    setAutoSendingId(null);
    autoFailedRef.current = new Set();
    // 切换任务：清空验收卡片勾选，等新任务的验证记录到位后由重置 effect 全选。
    acceptSelectionSigRef.current = '';
    setAcceptSelection(new Set());
    setSendingChat(false);
    setStoppingChat(false);
    setDecisionReworkOpen(false);
    setDecisionReworkReason('');
    void load(false);
  }, [taskId, load]);

  // 任务进行中时轮询刷新：阶段、事件、过程、验证结果都自动更新。
  useEffect(() => {
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'hidden') return;
      void load(true);
    }, 2500);
    return () => window.clearInterval(timer);
  }, [load]);

  const rawPhase = (wf?.phase ?? session?.task?.phase ?? 'developing') as string;
  // 历史阶段值（delivering / delivered / plan_review 等）统一归一到当前枚举，避免旧数据界面异常。
  const phase: TaskPhase = normalizePhase(rawPhase);

  // 改动 tab、待验收与已完成阶段读取 git 状态（验收摘要 / 交付诊断需要改动文件数）
  useEffect(() => {
    const needGit = tab === 'changes' || phase === 'awaiting_acceptance' || phase === 'done';
    if (!needGit) return;
    let cancelled = false;
    api
      .gitStatus(taskId)
      .then((g) => {
        if (!cancelled) setGit(g);
      })
      .catch(() => {
        if (!cancelled) setGit(null);
      });
    return () => {
      cancelled = true;
    };
  }, [tab, phase, taskId, events.length]);

  // 待验收（提前预览成果）与已完成阶段读取成果事实包；验收完成（acceptedAt 变化）与事件更新后重拉。
  const outcomeVisible = phase === 'awaiting_acceptance' || phase === 'done';
  useEffect(() => {
    if (!outcomeVisible) {
      outcomeSeqRef.current += 1;
      setOutcome(null);
      setOutcomeError(null);
      setOutcomeLoading(false);
      setDeliveryError(null);
      return;
    }
    void loadOutcome(false);
  }, [outcomeVisible, wf?.acceptedAt, taskId, events.length, loadOutcome]);

  const plan = wf?.plan ?? null;
  const verificationDecision = wf?.verificationDecision ?? null;
  const running = !!wf?.running;
  // 对话区的「运行中」信号：任务工作流运行（wf.running）或任务会话自身有活跃 run（session.running——
  // 用户在对话里直接发起的 run 通常只体现在 session.running 上，此时 wf.running 仍为 false）。
  // 仅用于 Composer / 排队 / 插话 / 停止与 ThinkingSwitcher；工作流按钮（暂停、检查点等）继续用 wf.running。
  const chatRunning = taskChatRunning(running, !!session?.running);
  /** 上一次渲染的对话区运行状态：用于识别「运行 → 停止」转换并清理排队项的自动发送失败记录。 */
  const prevRunningRef = useRef(chatRunning);
  // 本地时钟：只做 15 秒一次的粗粒度刷新（供「长时间没有新动态」提示等）。
  // 秒级计时（头部已等待时长等）下沉到各自小组件内部计时，
  // 不再让整个任务页每秒重渲染。
  useEffect(() => {
    setNowTick(Date.now());
    const base = window.setInterval(() => setNowTick(Date.now()), 15000);
    return () => window.clearInterval(base);
  }, []);

  const startTime = useMemo(() => {
    const created = session?.createdAt ?? events[0]?.startedAt ?? null;
    if (!created) return null;
    return { created };
  }, [session?.createdAt, events]);

  const run = useCallback(
    async (key: string, fn: () => Promise<unknown>, okMsg?: string) => {
      setBusy(key);
      try {
        await fn();
        if (okMsg) toast.success(okMsg);
        await load(true);
        return true;
      } catch (err) {
        toast.error(errMsg(err));
        return false;
      } finally {
        if (aliveRef.current) setBusy(null);
      }
    },
    [load, toast],
  );

  const act = (action: WorkflowAction) => run(action, () => api.workflowAction(taskId, action));

  const budget = wf?.budget ?? null;
  const fmtBudgetUsd = (v: number | null | undefined) => {
    const n = Number(v) || 0;
    return n >= 1 ? `$${n.toFixed(2)}` : n > 0 ? `$${n.toFixed(4)}` : '$0';
  };
  const fmtBudgetTokens = (v: number | null | undefined) => {
    const n = Math.max(0, Math.round(Number(v) || 0));
    if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
    if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
    return String(n);
  };
  // 预算默认收起时的一行摘要（已用 / 上限；未设上限显示已花费）。
  const budgetSummary = !budget
    ? '加载中…'
    : budget.configured
      ? [
          budget.maxCostUsd > 0 ? `${fmtBudgetUsd(budget.spentCostUsd)} / ${fmtBudgetUsd(budget.maxCostUsd)}` : null,
          budget.maxTokens > 0 ? `${fmtBudgetTokens(budget.spentTokens)} / ${fmtBudgetTokens(budget.maxTokens)} tokens` : null,
          budget.maxWallMinutes > 0 ? `${budget.spentMinutes.toFixed(1)} / ${budget.maxWallMinutes} 分钟` : null,
        ]
          .filter(Boolean)
          .join(' · ')
      : `未设上限 · 已花费 ${fmtBudgetUsd(budget.spentCostUsd)}`;
  const openBudgetEdit = () => {
    setBudgetDraft({
      cost: budget?.maxCostUsd ? String(budget.maxCostUsd) : '',
      tokens: budget?.maxTokens ? String(budget.maxTokens) : '',
      minutes: budget?.maxWallMinutes ? String(budget.maxWallMinutes) : '',
    });
    setBudgetError(null);
    setEditingBudget(true);
    setBudgetOpen(true);
  };
  const saveBudget = async () => {
    if (budgetSaving) return;
    const parse = (raw: string, integer: boolean): number | null => {
      const trimmed = raw.trim();
      if (!trimmed) return 0;
      const value = Number(trimmed);
      if (!Number.isFinite(value) || value < 0) return null;
      if (integer && !Number.isInteger(value)) return null;
      return value;
    };
    const cost = parse(budgetDraft.cost, false);
    const tokens = parse(budgetDraft.tokens, true);
    const minutes = parse(budgetDraft.minutes, false);
    if (cost === null || tokens === null || minutes === null) {
      setBudgetError('预算必须是非负数字；Token 上限必须是整数。留空表示不限制。');
      return;
    }
    setBudgetError(null);
    setBudgetSaving(true);
    setBudgetOpen(true);
    try {
      await api.updateTaskBudget(taskId, {
        budgetMaxCostUsd: cost,
        budgetMaxTokens: tokens,
        budgetMaxWallMinutes: minutes,
      });
      toast.success(cost === 0 && tokens === 0 && minutes === 0 ? '已清除预算上限' : '预算已更新');
      setEditingBudget(false);
      await load(true);
    } catch (err) {
      const msg = errMsg(err, '更新预算失败');
      setBudgetError(msg);
      toast.error(msg);
    } finally {
      if (aliveRef.current) setBudgetSaving(false);
    }
  };

  const saveCheckpoint = async () => {
    const ok = await run(
      'save-checkpoint',
      () => api.createCheckpoint(taskId, { label: checkpointLabel.trim() || undefined }),
      '已保存检查点，之后可以回滚到此刻',
    );
    if (ok) setCheckpointLabel('');
  };

  const rollbackCheckpoint = async (checkpointId: string, label: string) => {
    const ok = window.confirm(
      `回滚到检查点「${label}」？\n\n工作区会恢复到当时的状态，之后的改动与产出物会被移除；回滚前会先自动备份当前状态，不会丢失。`,
    );
    if (!ok) return;
    await run('rollback-' + checkpointId, () => api.rollbackCheckpoint(taskId, checkpointId), '已回滚，确认工作区后可在对话中继续');
  };

  const submitReply = () => {
    const text = note.trim();
    if (!text) {
      toast.error('请填写需要修改的内容');
      return;
    }
    if (replyMode === 'rework') {
      void run(
        'rework',
        async () => {
          await api.reworkTask(taskId, text);
          setReplyMode(null);
          setNote('');
          setTab('overview');
        },
        '已打回重做，AI 会根据你的意见继续修改',
      );
    }
  };

  // 验收只标记状态：不执行任何 git 操作；刷新 workflow + 成果面板即可（代码仍在任务分支 / 工作树）。
  const accept = () =>
    run(
      'accept',
      async () => {
        await api.acceptTask(taskId);
        await loadOutcome(true);
      },
      '已接受交付；代码仍保留在任务分支 / 工作树，可在「成果与交付」按需提交、合并或推送',
    );

  // ---------- 只读验证连续多轮未通过：三选一决策 ----------
  const continueVerification = () =>
    run(
      'verification-continue',
      () => api.verificationContinue(taskId),
      '已让 AI 继续修复',
    );

  const submitVerificationRework = () => {
    const reason = decisionReworkReason.trim();
    void run(
      'verification-rework',
      async () => {
        await api.verificationRework(taskId, reason || undefined);
        setDecisionReworkOpen(false);
        setDecisionReworkReason('');
      },
      '已打回重做，AI 会按你的要求重新完成当前交付',
    );
  };

  const acceptVerificationDelivery = () => {
    const ok = window.confirm(
      '验收当前交付？\n\n这会跳过验证门禁：当前交付并未通过只读验证。\n确认后任务会进入「待验收」，你仍需要在待验收卡片上点击「接受交付」才会正式验收；验收只标记状态，代码保留在任务分支 / 工作树。',
    );
    if (!ok) return;
    void run(
      'verification-accept',
      () => api.verificationAccept(taskId),
      '已跳过验证门禁进入待验收，请确认后点击「接受交付」',
    );
  };

  // 交付动作：commit（可逆）/ merge / push，均由用户点击触发；未获工作区约定授权时面板先弹确认。
  const deliver = async (action: DeliveryAction, confirmed: boolean) => {
    if (deliveryAction) return;
    setDeliveryAction(action);
    setDeliveryError(null);
    try {
      const res = await api.deliverAction(taskId, action, confirmed);
      if (!aliveRef.current) return;
      if (res.outcome) setOutcome((prev) => keepIfSame(prev, res.outcome ?? null));
      const latest = res.delivery ?? res.outcome?.delivery ?? null;
      if (latest && latest.status === 'failed') {
        const msg = latest.error?.trim() || `${action === 'commit' ? '提交' : action === 'merge' ? '合并' : '推送'}失败`;
        setDeliveryError(msg);
        toast.error(msg);
      } else {
        toast.success(
          action === 'commit' ? '已提交到任务分支（工作树与分支保留）' : action === 'merge' ? '已合并到基线分支' : '已推送到远端',
        );
      }
      await load(true);
      await loadOutcome(true);
    } catch (err) {
      const msg = errMsg(err, '交付动作失败');
      if (aliveRef.current) setDeliveryError(msg);
      toast.error(msg);
    } finally {
      if (aliveRef.current) setDeliveryAction(null);
    }
  };

  const agents = wf?.agents ?? [];
  const agentName = (id: string | null | undefined) => {
    if (!id) return '总控';
    return agents.find((a) => a.id === id)?.name || '总控';
  };
  const workers = wf?.workers ?? [];
  const reports = useMemo(
    () => [...(wf?.reports ?? [])].sort((a, b) => b.createdAt - a.createdAt),
    [wf?.reports],
  );
  const activeWorkers = workers.filter((w) => w.status === 'running').length;
  const finishedWorkers = workers.filter((w) => w.status === 'reported' || w.status === 'merged').length;
  const activeController = plan?.status === 'executing' || plan?.status === 'planning' || plan?.status === 'review';
  const delivery = wf?.delivery ?? null;
  // 交付状态以成果事实包为准（wf.delivery 可能尚未随事件刷新），回退到 workflow 里的字段。
  const deliveryView = outcome?.delivery ?? delivery;
  const acceptedAt = wf?.acceptedAt ?? outcome?.acceptedAt ?? null;
  const reviewArtifacts = (wf?.artifacts ?? []).filter((a) => a.type === 'review');
  // 验证区逐条结果：优先解析 review 产物末尾的结构化验证记录，旧产物回退到逐条验收结果块。
  const reviewArtifactViews = reviewArtifacts.map((a) => {
    const { body, grades } = splitReviewGrades(a.content);
    return { artifact: a, body: stripVerificationBlock(body), grades, record: parseVerificationRecord(a.content) };
  });
  const reviewRuns = (wf?.runs ?? []).filter((r) => r.kind === 'review');
  const ended = phase === 'done' || phase === 'cancelled';
  // 已完成：验收通过后任务即结束（交付记录不再是一个阶段）。
  // 概览「此刻」卡片在此时展示交付结果模块；交付失败/合并冲突通过 attention + 交付徽标提示。
  const completedState = ended && phase !== 'cancelled';
  // 交付冲突文件（用于 attention=delivery 的横幅/提示补充展示）。
  const deliveryConflictFiles = deliveryView?.conflictFiles ?? [];
  const elapsed = startTime ? Math.max(0, (ended ? wf?.acceptedAt ?? session?.updatedAt ?? nowTick : nowTick) - startTime.created) : null;
  const pausedState = rawPhase === 'paused' || plan?.status === 'paused';
  const isPaused = !!plan?.pauseKind || pausedState;
  const attention = session?.task?.attention ?? null;
  // 待你处理：执行中且后端给出了 attention（等你回答/回复/确认、待审批、失败等），
  // 或已完成但仍有 approval / question 在等你（审批、验收后冲突处理回合的提问）；与看板「待你处理」列同口径。
  const attentionWaiting = isAttentionWaiting(phase, attention);
  const attentionHint = taskAttentionHint(attention);
  // 概览面向用户的统一叫法：AI（把后端默认的「总控 / 总控助手」这类旧名称收敛掉，仅影响展示）。
  const rawAgentName = (session?.agentName ?? '').trim();
  const aiLabel = rawAgentName && !/总控/.test(rawAgentName) ? rawAgentName : 'AI';
  // 已完成任务的交付失败/合并冲突提示：任务仍是「已完成」，只是交付动作待处理。
  const deliveryAttention = completedState && attention?.kind === 'delivery';
  // 头部当前阶段：AI 派发/协调子代理 / 汇总验证（历史评审运行中）/ 推进中（避免用户只看到一个转圈）。
  // 待你处理、待验收、已完成时不再显示转圈的「AI 正在推进任务」，避免与阶段状态自相矛盾。
  const runningStage =
    !running || attentionWaiting || ended || phase === 'awaiting_acceptance'
      ? null
      : activeWorkers > 0
        ? `AI 正在协调 ${activeWorkers} 个子代理执行`
        : reviewRuns.some((r) => r.status === 'running')
          ? 'AI 正在汇总验证'
          : 'AI 正在推进任务';
  const showCancel = !!wf?.canCancel && phase !== 'cancelled' && !ended;

  // 「此刻」一句话结论：同一状态只在这一处做主表述（待验收不再与内部卡标题重复）。
  const nowTitle = completedState
    ? attentionWaiting
      ? unifyTerms(
          taskStatusNextText(phase, {
            running,
            pauseKind: plan?.pauseKind,
            attention,
            verificationCap: !!verificationDecision,
          }),
        )
      : '任务已完成'
    : verificationDecision
      ? `AI 验证连续 ${verificationDecision.rounds} 轮未通过，等你决定：继续修复、打回重做或验收当前交付`
      : phase === 'awaiting_acceptance'
        // 状态由头部阶段药丸 / 阶段条承担；此刻标题只点出要做什么，避免同一状态在首屏反复断言。
        ? '请查看交付：接受交付，或打回重做'
        : unifyTerms(
            taskStatusNextText(phase, {
              running,
              pauseKind: plan?.pauseKind,
              attention,
              verificationCap: !!verificationDecision,
            }),
          );

  const latestReview = reviewArtifacts.length > 0 ? [...reviewArtifacts].sort((a, b) => b.createdAt - a.createdAt)[0] : null;
  // 结构化记录优先（passed 由后端根据未解决的 important finding 判定）；旧格式回退到标题判断。
  const latestReviewRecord = latestReview ? parseVerificationRecord(latestReview.content) : null;
  const latestReviewPassed = latestReview
    ? latestReviewRecord
      ? latestReviewRecord.passed
      : reviewPassed(latestReview)
    : null;
  const latestReviewParts = latestReview ? splitReviewContent(latestReview.content) : null;
  // ---------- 验收卡片「未解决项」可勾选项：结构化记录取所有 disposition === 'open' 的 finding；
  // 旧格式（无结构化记录）回退到 latestReviewParts.issues 文本列表 ----------
  const acceptFindings = latestReviewRecord ? selectableFindings(latestReviewRecord) : [];
  const legacyAcceptIssues = !latestReviewRecord && latestReviewParts ? latestReviewParts.issues : [];
  const acceptKeys = latestReviewRecord
    ? acceptFindings.map((o) => o.key)
    : legacyIssueKeys(legacyAcceptIssues);
  // 「未解决」主计数只针对阻断验收的项（important + open；旧格式 issues 全部视为未解决）。
  // nit / pre-existing 提示仍可勾选（作为反馈发给 AI），但默认不勾选、不计入未解决计数。
  // 旧格式（无结构化记录）验证通过时，issues 与提示同口径：可勾选反馈，但不阻断、不计入未解决。
  const legacyReviewPassed = !latestReviewRecord && latestReviewPassed === true;
  const acceptBlockingKeys = latestReviewRecord
    ? acceptFindings.filter((o) => o.finding.severity === 'important').map((o) => o.key)
    : legacyReviewPassed
      ? []
      : legacyIssueKeys(legacyAcceptIssues);
  const acceptTipKeys = latestReviewRecord
    ? acceptFindings.filter((o) => o.finding.severity !== 'important').map((o) => o.key)
    : legacyReviewPassed
      ? legacyIssueKeys(legacyAcceptIssues)
      : [];
  const acceptFindingGroups = latestReviewRecord ? groupVerificationFindings(latestReviewRecord.findings) : null;
  const acceptUnresolvedCount = acceptFindingGroups
    ? acceptFindingGroups.unresolved.length
    : legacyReviewPassed
      ? 0
      : legacyAcceptIssues.length;
  const acceptTipsCount = acceptFindingGroups
    ? acceptFindingGroups.tips.length
    : legacyReviewPassed
      ? legacyAcceptIssues.length
      : 0;
  // 签名只随最新验证记录变化（产物 id / createdAt / 轮次 / 可勾选 key 列表），2.5s 轮询刷新不会重置用户勾选。
  const acceptSelectionSource = latestReview
    ? latestReviewRecord
      ? `record:${latestReview.id}:${latestReview.createdAt}:${latestReviewRecord.round}:${acceptKeys.join('|')}`
      : `legacy:${latestReview.id}:${latestReview.createdAt}:${acceptKeys.join('|')}`
    : '';
  acceptKeysRef.current = acceptBlockingKeys;
  // 新验证记录到位前（effect 尚未同步）也按默认（仅阻断项）全选计算，避免闪现未勾选状态。
  const acceptSelectionSynced = acceptSelectionSigRef.current === acceptSelectionSource;
  const acceptSelected: ReadonlySet<string> = acceptSelectionSynced
    ? acceptSelection
    : allSelected(acceptBlockingKeys);
  const acceptBlockingSelectedCount = acceptBlockingKeys.reduce((n, k) => n + (acceptSelected.has(k) ? 1 : 0), 0);
  const acceptTipSelectedCount = acceptTipKeys.reduce((n, k) => n + (acceptSelected.has(k) ? 1 : 0), 0);
  const acceptSelectedCount = acceptBlockingSelectedCount + acceptTipSelectedCount;
  useEffect(() => {
    if (acceptSelectionSigRef.current === acceptSelectionSource) return;
    acceptSelectionSigRef.current = acceptSelectionSource;
    setAcceptSelection(allSelected(acceptKeysRef.current));
  }, [acceptSelectionSource]);
  const toggleAcceptKey = (key: string) => setAcceptSelection(toggleSelection(acceptSelected, key));
  /** 「处理未解决」：把勾选项拼成一条用户指令，经对话消息接口下发（后端回到执行中并作为验收反馈交给总控）。 */
  const handleUnresolved = () => {
    // 无可用模型时先拦住：否则后端会先把任务改回执行中、再因无模型启动失败，造成「半重开」。
    if (taskModelMissing(sessionRef.current)) {
      toast.error(TASK_NO_MODEL_MESSAGE);
      return;
    }
    const text = latestReviewRecord
      ? buildFindingsInstruction(selectedFindings(latestReviewRecord, acceptSelected))
      : buildLegacyIssuesInstruction(selectedLegacyIssues(legacyAcceptIssues, acceptSelected));
    if (!text) {
      toast.error('请至少勾选一项要反馈给 AI 的问题或提示');
      return;
    }
    void run(
      'handle-unresolved',
      async () => {
        await api.sendMessage(taskId, text);
        setReplyMode(null);
      },
      '已下发处理指令，任务回到执行中',
    );
  };
  const lastActivityAt = useMemo(() => {
    let latest = session?.updatedAt ?? 0;
    for (const ev of events) latest = Math.max(latest, ev.endedAt ?? ev.startedAt ?? 0);
    return latest;
  }, [events, session?.updatedAt]);
  const waitingLong = running && lastActivityAt > 0 && nowTick - lastActivityAt >= 2 * 60 * 1000;
  const eventCounts = events.reduce<Record<string, number>>((acc, ev) => {
    acc[ev.phase] = (acc[ev.phase] ?? 0) + 1;
    return acc;
  }, {});
  const filteredEvents = eventPhase === 'all' ? events : events.filter((ev) => ev.phase === eventPhase);

  // ---------- 与总控对话：复用对话页 Composer（附件 / 运行中排队 / 插话 / 停止） ----------
  const updateQueue = useCallback(
    (updater: (prev: TaskQueuedMessage<File>[]) => TaskQueuedMessage<File>[]) => {
      const next = updater(queueRef.current);
      queueRef.current = next;
      setQueued(next);
      // 每次队列变化异步持久化（taskIdRef 取最新任务）；空队列会清除存储，卸载时不再额外清理。
      void persistQueue('task', taskIdRef.current, next);
    },
    [],
  );

  /** 统一附件上传：图片读成 dataURL 走 uploadAttachment，其他按文本附件走 uploadTextAttachment。 */
  const uploadChatAttachments = useCallback(
    async (attachments: File[]): Promise<string[]> => {
      const attachmentIds: string[] = [];
      for (const file of attachments) {
        if (attachmentUploadKind(file) === 'image') {
          const dataUrl = await readImageFileAsDataUrl(file);
          const res = await api.uploadAttachment(taskId, dataUrl, file.name || undefined);
          if (!res.attachment?.id) throw new Error('服务端未返回附件 ID');
          attachmentIds.push(res.attachment.id);
        } else {
          const text = await file.text();
          const res = await api.uploadTextAttachment(taskId, text, file.name || undefined);
          if (!res.attachment?.id) throw new Error('服务端未返回附件 ID');
          attachmentIds.push(res.attachment.id);
        }
      }
      return attachmentIds;
    },
    [taskId],
  );

  /** Composer 发送：运行中入本地排队队列，空闲时上传附件并直接发送（成功后刷新消息）。 */
  const handleComposerSend = async (text: string, attachments: File[] = []): Promise<boolean> => {
    if (taskModelMissing(sessionRef.current)) {
      toast.error(TASK_NO_MODEL_MESSAGE);
      return false;
    }
    // 运行中发送默认排队：此时直接发送会与当前运行冲突，入队后由队列在当前运行结束后自动发送。
    // 用 chatRunning（含 session.running）：用户在对话里发起的 run 只会刷新 session.running。
    if (chatRunning) {
      queueIdRef.current += 1;
      const item: TaskQueuedMessage<File> = {
        id: taskQueuedMessageId(Date.now(), queueIdRef.current),
        text,
        attachments,
        createdAt: Date.now(),
      };
      updateQueue((prev) => appendQueuedMessage(prev, item));
      autoFailedRef.current.delete(item.id);
      return true;
    }
    setSendingChat(true);
    try {
      const attachmentIds = await uploadChatAttachments(attachments);
      const payload = buildTaskMessagePayload(text, attachmentIds);
      await api.sendMessage(taskId, payload.content, payload.attachmentIds);
      await load(true);
      return true;
    } catch (err) {
      toast.error(errMsg(err, sendFailureFallback(attachments.length > 0)));
      return false;
    } finally {
      if (aliveRef.current) setSendingChat(false);
    }
  };

  /** 当前运行结束且队列非空时，按 FIFO 自动发送队首（运行中不刷消息，等本轮结束）。 */
  const autoSendHead = useCallback(
    async (item: TaskQueuedMessage<File>) => {
      if (!taskId || autoBusyRef.current || steeringRef.current) return;
      if (taskModelMissing(sessionRef.current)) {
        autoFailedRef.current.add(item.id);
        toast.error(TASK_NO_MODEL_MESSAGE);
        return;
      }
      autoBusyRef.current = true;
      setAutoSendingId(item.id);
      let sent = false;
      try {
        const attachmentIds = await uploadChatAttachments(item.attachments);
        const payload = buildTaskMessagePayload(item.text, attachmentIds);
        await api.sendMessage(taskId, payload.content, payload.attachmentIds);
        updateQueue((prev) => removeQueuedMessage(prev, item.id));
        autoFailedRef.current.delete(item.id);
        sent = true;
        await load(true);
      } catch (err) {
        autoFailedRef.current.add(item.id);
        if (aliveRef.current) {
          toast.error(errMsg(err, queuedSendFailureFallback(item.attachments.length > 0)));
        }
      } finally {
        // 成功时保留锁，等 running 变为 true 后由运行状态 effect 释放，避免连续两次自动发送并发。
        if (!sent) autoBusyRef.current = false;
        if (aliveRef.current) setAutoSendingId((cur) => (cur === item.id ? null : cur));
      }
    },
    [taskId, uploadChatAttachments, updateQueue, load, toast],
  );

  // 运行状态切换：运行结束（含手动停止）后允许重试此前失败的排队项；运行开始时释放自动发送锁。
  useEffect(() => {
    if (chatRunning) autoBusyRef.current = false;
    autoFailedRef.current = nextAutoFailedOnRunningChange(prevRunningRef.current, chatRunning, autoFailedRef.current);
    prevRunningRef.current = chatRunning;
  }, [chatRunning]);

  // 运行结束（且没有在途发送 / 插话）时自动发送队首；队首失败记录在下次运行结束或用户插话时清除。
  // 初始加载完成前不自动发送：恢复的队列在 wf/session 到位前 chatRunning 可能还是 false，不能误判为运行已结束。
  useEffect(() => {
    if (loading) return;
    const head = queueRef.current[0];
    const shouldSend = shouldAutoSendQueueHead({
      running: chatRunning,
      sending: sendingChat,
      autoBusy: autoBusyRef.current,
      steering: steeringRef.current !== null,
      headId: head?.id ?? null,
      autoFailed: autoFailedRef.current,
    });
    if (!shouldSend || !head) return;
    void autoSendHead(head);
  }, [loading, chatRunning, sendingChat, queued, autoSendHead]);

  /** 点击排队项「立即插话」：上传附件后调用 steer，成功即移出队列，失败保留并提示。 */
  const handleSteerQueued = async (id: string) => {
    if (steeringRef.current || autoBusyRef.current) return;
    const item = queueRef.current.find((q) => q.id === id);
    if (!item) return;
    if (taskModelMissing(sessionRef.current)) {
      toast.error(TASK_NO_MODEL_MESSAGE);
      return;
    }
    steeringRef.current = id;
    setSteeringId(id);
    autoFailedRef.current.delete(id);
    try {
      const attachmentIds = await uploadChatAttachments(item.attachments);
      const payload = buildTaskMessagePayload(item.text, attachmentIds);
      const res = await api.steerSession(taskId, payload.content, payload.attachmentIds);
      // mode='steered' 已注入当前运行；mode='sent' 表示当时无活跃 run，后端已退化为普通发送并启动新一轮。
      // 两种成功结果都移出排队项并刷新任务数据；抛错（如任务 busy 冲突）走 catch 保留队列项并提示。
      if (steerResultRemovesQueued(res)) {
        updateQueue((prev) => removeQueuedMessage(prev, id));
        await load(true);
      } else {
        toast.error('插话结果未确认，已保留在队列，请重试');
      }
    } catch (err) {
      if (aliveRef.current) {
        toast.error(errMsg(err, steerFailureFallback(item.attachments.length > 0)));
      }
    } finally {
      steeringRef.current = null;
      if (aliveRef.current) setSteeringId((cur) => (cur === id ? null : cur));
    }
  };

  const removeQueued = (id: string) => {
    if (steeringRef.current === id || autoSendingId === id) return;
    updateQueue((prev) => removeQueuedMessage(prev, id));
    autoFailedRef.current.delete(id);
  };

  /** 排队项上移 / 下移一位（调整自动发送与插话顺序）；在途项不可移动。 */
  const moveQueued = (id: string, direction: -1 | 1) => {
    if (steeringRef.current === id || autoSendingId === id) return;
    if (!canMoveQueuedMessage(queueRef.current, id, direction)) return;
    updateQueue((prev) => moveQueuedMessage(prev, id, direction));
  };

  /** 保存排队项编辑：空内容拒绝（保持编辑态）；成功后该项可重新尝试自动发送。 */
  const editQueuedText = (id: string, text: string): boolean => {
    if (!text.trim()) return false;
    updateQueue((prev) => editQueuedMessageText(prev, id, text));
    autoFailedRef.current.delete(id);
    return true;
  };

  /** 停止当前运行；停止后刷新任务数据（轮询也会继续更新）。 */
  const handleStopChat = async () => {
    if (stoppingChat) return;
    setStoppingChat(true);
    try {
      await api.stopSession(taskId);
      await load(true);
    } catch (err) {
      toast.error(errMsg(err, '停止生成失败'));
    } finally {
      if (aliveRef.current) setStoppingChat(false);
    }
  };

  /** 已完成任务的「继续反馈」按钮：滚动到输入区并聚焦其中的 textarea（由 Composer 渲染）。 */
  const focusChatComposer = () => {
    const wrap = chatComposerRef.current;
    if (!wrap) return;
    wrap.scrollIntoView({ block: 'center', behavior: 'smooth' });
    wrap.querySelector('textarea')?.focus();
  };

  const handleSessionChanged = useCallback((next: Session) => {
    setSession(next);
  }, []);

  // 输入区底栏的模型 / 思考强度切换器（任务会话不显示咨询命令开关）。
  const composerSwitchers = useMemo(
    () =>
      session ? (
        <div className="composer-switchers">
          {providers.data && (
            <ModelSwitcher session={session} providers={providers.data} onChanged={handleSessionChanged} />
          )}
          <ThinkingSwitcher session={session} onChanged={handleSessionChanged} running={chatRunning} />
        </div>
      ) : null,
    [session, providers.data, handleSessionChanged, chatRunning],
  );

  // 发送禁用与提示语义与对话页一致：加载中 / 未配置模型 / worktree 已清理且非已完成任务。
  const chatAvailability = taskComposerAvailability({
    hasSession: !!session,
    modelMissing: !!session && session.model === null,
    worktreeRemoved: !!session?.worktree?.removedAt,
    delivered: completedState,
  });
  const chatPlaceholder = taskComposerPlaceholder(completedState);

  // ---------- 4.0 结构化提问：每 ~2s 拉取当前任务待回答的问题；回答/取消后立刻重拉并刷新任务 ----------
  const loadQuestions = useCallback(async () => {
    const seq = ++questionsReqRef.current;
    try {
      const res = await api.getQuestions({ status: 'pending', taskId });
      if (aliveRef.current && seq === questionsReqRef.current) {
        const next = res.questions ?? [];
        setQuestions((prev) => keepIfSame(prev, next));
      }
    } catch {
      // 轮询失败不打断任务页，下一轮自动重试
    }
  }, [taskId]);

  useEffect(() => {
    questionsReqRef.current++;
    commentsReqRef.current++;
    setQuestions([]);
    setReviewComments([]);
    setCommentTarget(null);
    setCommentBodies({});
    setCommentSaveError(null);
    setSendCommentsError(null);
    setCommentsError(null);
    setFocusCommentKey(null);
    setDeleteTarget(null);
    setDeleteCommentError(null);
    void loadQuestions();
  }, [taskId, loadQuestions]);

  useEffect(() => {
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'hidden') return;
      void loadQuestions();
    }, 2000);
    return () => window.clearInterval(timer);
  }, [loadQuestions]);

  const handleQuestionResolved = useCallback(() => {
    void loadQuestions();
    void load(true);
  }, [load, loadQuestions]);

  // ---------- 4.0 Diff 行内批注 ----------
  const loadComments = useCallback(
    async (opts: { silent?: boolean } = {}) => {
      const seq = ++commentsReqRef.current;
      try {
        const res = await api.getReviewComments(taskId);
        if (!aliveRef.current || seq !== commentsReqRef.current) return;
        const next = res.comments ?? [];
        setReviewComments((prev) => keepIfSame(prev, next));
        setCommentsError(null);
      } catch (e) {
        if (aliveRef.current && seq === commentsReqRef.current && !opts.silent) {
          setCommentsError(errMsg(e, '加载批注失败'));
        }
      }
    },
    [taskId],
  );

  // 改动 tab 展示时拉取批注；任务事件更新时同步一次（Agent 可能已消费批注）
  useEffect(() => {
    if (tab !== 'changes') return;
    void loadComments();
  }, [tab, loadComments, events.length]);

  const openComments = useMemo(() => reviewComments.filter((c) => c.status === 'open'), [reviewComments]);
  const sentCommentCount = reviewComments.length - openComments.length;
  const diffLines = useMemo(() => (fileDiff && !fileDiff.binary ? parseUnifiedDiff(fileDiff.diff ?? '') : []), [fileDiff]);

  // 「与总控对话」过程折叠：同一 runId 且已产出最终回答的 assistant 组收成可展开的「执行过程」折叠条；
  // 运行中 / 被停止 / 没有最终回答的组由 buildChatRenderItems 原样逐条输出。messages 由 keepIfSame 保持引用，按引用缓存。
  const chatItems = useMemo(() => buildChatRenderItems(messages), [messages]);
  const chatAgentName = aiLabel;

  const selectDiffFile = (path: string) => {
    setDiffFile(path);
    setCommentTarget(null);
    setCommentSaveError(null);
    setFocusCommentKey(null);
  };

  const openCommentComposer = (row: DiffDisplayLine) => {
    if (!fileDiff || !diffFile || row.side === null || row.lineNo === null) return;
    const key = commentKeyOf(diffFile, row.side, row.lineNo);
    setCommentSaveError(null);
    setFocusCommentKey(null);
    setCommentTarget((prev) =>
      prev && prev.key === key
        ? null
        : { key, filePath: diffFile, lineNo: row.lineNo as number, side: row.side as ReviewCommentSide, lineText: row.code },
    );
  };

  const saveComment = async () => {
    if (!commentTarget || commentSaving) return;
    const body = (commentBodies[commentTarget.key] ?? '').trim();
    if (!body) {
      setCommentSaveError('请填写批注内容');
      return;
    }
    if (body.length > 1000) {
      setCommentSaveError('批注最多 1000 字，请精简后再保存');
      return;
    }
    setCommentSaving(true);
    setCommentSaveError(null);
    try {
      await api.addReviewComment(taskId, {
        filePath: commentTarget.filePath,
        lineNo: commentTarget.lineNo,
        side: commentTarget.side,
        lineText: commentTarget.lineText,
        body,
      });
      setCommentBodies((prev) => {
        const next = { ...prev };
        delete next[commentTarget.key];
        return next;
      });
      setCommentTarget(null);
      setSendCommentsError(null);
      toast.success('已保存批注，发送后交给 Agent 处理');
      await loadComments();
    } catch (e) {
      const msg = errMsg(e, '保存批注失败，请重试');
      setCommentSaveError(msg);
      toast.error(msg);
    } finally {
      setCommentSaving(false);
    }
  };

  const locateComment = (c: TaskReviewComment) => {
    const files = git?.changedFiles ?? [];
    if (!files.some((f) => f.path === c.filePath)) {
      toast.info('该文件不在当前改动列表中，可能已提交或回滚');
      return;
    }
    setCommentTarget(null);
    setCommentSaveError(null);
    setDiffFile(c.filePath);
    setFocusCommentKey(commentKeyOf(c.filePath, c.side, c.lineNo));
  };

  const confirmDeleteComment = async () => {
    if (!deleteTarget || deletingComment) return;
    setDeletingComment(true);
    setDeleteCommentError(null);
    try {
      await api.deleteReviewComment(taskId, deleteTarget.id);
      toast.success('已删除批注');
      setDeleteTarget(null);
      await loadComments();
    } catch (e) {
      const msg = errMsg(e, '删除批注失败，请重试');
      setDeleteCommentError(msg);
    } finally {
      setDeletingComment(false);
    }
  };

  const sendComments = async () => {
    if (openComments.length === 0 || sendingComments) return;
    setSendingComments(true);
    setSendCommentsError(null);
    try {
      const res = await api.sendReviewComments(taskId);
      const sentCount = typeof res.sent === 'number' ? res.sent : openComments.length;
      toast.success(
        res.mode === 'rework'
          ? `已发送 ${sentCount} 条批注，任务已按批注退回返工`
          : `已发送 ${sentCount} 条批注，Agent 会在下一步开始前按补充说明处理`,
      );
      await loadComments();
      await load(true);
    } catch (e) {
      const msg = errMsg(e, '发送批注失败，批注已保留');
      setSendCommentsError(msg);
      toast.error(msg);
      // 后端明确拒绝时批注保持 open；重新拉取以同步真实状态，失败也不丢当前列表
      await loadComments({ silent: true });
    } finally {
      setSendingComments(false);
    }
  };

  // 定位批注：diff 渲染后把对应行滚动到可见位置并高亮
  useEffect(() => {
    if (!focusCommentKey || !fileDiff) return;
    const el = diffRef.current?.querySelector('.task-diff-row.is-comment-focus');
    el?.scrollIntoView({ block: 'nearest' });
  }, [focusCommentKey, fileDiff, diffLoading]);

  // 打开行内批注输入框后自动聚焦并把输入区滚入视野
  useEffect(() => {
    if (!commentTarget) return;
    const timer = window.setTimeout(() => {
      const box = diffRef.current?.querySelector('.task-diff-composer');
      box?.scrollIntoView({ block: 'nearest' });
      box?.querySelector('textarea')?.focus();
    }, 30);
    return () => window.clearTimeout(timer);
  }, [commentTarget?.key]);

  // 改动 tab：选中文件后拉取真实 diff；未选或文件列表变化时默认选第一个。
  useEffect(() => {
    if (tab !== 'changes' || !git) {
      setFileDiff(null);
      setDiffError(null);
      setDiffLoading(false);
      return;
    }
    const files = git.changedFiles ?? [];
    if (files.length === 0) {
      setFileDiff(null);
      setDiffError(null);
      setDiffLoading(false);
      if (diffFile !== null) setDiffFile(null);
      return;
    }
    if (!diffFile || !files.some((f) => f.path === diffFile)) {
      setDiffFile(files[0].path);
      return;
    }
    let cancelled = false;
    setDiffLoading(true);
    setDiffError(null);
    api
      .gitDiff(taskId, diffFile)
      .then((d) => {
        if (!cancelled) setFileDiff(d);
      })
      .catch((err) => {
        if (!cancelled) {
          setFileDiff(null);
          setDiffError(errMsg(err));
        }
      })
      .finally(() => {
        if (!cancelled) setDiffLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [tab, git, diffFile, taskId, events.length]);

  if (loading && !wf) {
    return (
      <div className="task-page">
        <div className="task-loading">
          <Loader2 size={18} className="spin" /> 正在加载任务…
        </div>
      </div>
    );
  }

  if (error && !wf) {
    return (
      <div className="task-page">
        <div className="task-empty">
          <AlertTriangle size={22} />
          <p>{error}</p>
          <Button variant="secondary" onClick={() => navigate('/board')}>
            返回看板
          </Button>
        </div>
      </div>
    );
  }

  const normalizedPhase = normalizePhase(phase);
  const stageIndex = phase === 'cancelled' ? 0 : PHASE_ORDER.indexOf(normalizedPhase);

  return (
    <div className="task-page">
      <header className="task-head">
        <div className="task-head-top">
          <div className="task-crumbs">
            <button type="button" className="task-back" onClick={() => navigate('/board')}>
              <ArrowLeft size={15} /> 看板
            </button>
            <span className="task-crumb-sep">/</span>
            <button type="button" className="task-crumb-link" onClick={() => navigate('/chat')} title="打开工作区与对话">
              {session?.workspaceName ?? '工作区'}
            </button>
            <span className="task-crumb-sep">/</span>
            <span className="task-crumb-current" title={session?.title ?? '任务'}>
              {session?.title ?? '任务'}
            </span>
          </div>
          <div className="task-head-tools">
            <button type="button" className="task-back" onClick={() => navigate('/inbox')}>
              <SquareKanban size={14} /> 收件箱
            </button>
            <button
              type="button"
              className={cx('task-back', showRelations && 'is-active')}
              aria-expanded={showRelations}
              onClick={() => setShowRelations((v) => !v)}
            >
              <Network size={14} /> 查看关系
            </button>
            <button
              type="button"
              className={cx('task-back', showCheckpoints && 'is-active')}
              aria-expanded={showCheckpoints}
              onClick={() => setShowCheckpoints((v) => !v)}
              title="检查点：随时保存工作区快照，出错时一键回滚"
            >
              <History size={14} /> 检查点
              {(wf?.checkpoints?.length ?? 0) > 0 && <span className="task-ckpt-count">{wf?.checkpoints?.length ?? 0}</span>}
            </button>
          </div>
        </div>
        <div className="task-head-row">
          <div className="task-head-main">
            <div className="task-title-row">
              <h1>{session?.title ?? (loading ? '加载中…' : '任务')}</h1>
              <span className={cx('task-phase-pill', attentionWaiting ? 'is-attention' : phaseTone(phase))}>
                {taskStatusDisplayLabel(phase, attention)}
              </span>
            </div>
            <div className="task-meta">
              <span>
                <Sparkles size={12} /> {aiLabel === 'AI' ? 'AI' : `AI · ${aiLabel}`}
              </span>
              <span title={session?.workspacePath}>
                <GitBranch size={12} /> {session?.branch ?? session?.workspaceName ?? '—'}
              </span>
              {runningStage && (
                <span className="task-meta-live" role="status">
                  <Loader2 size={12} className="spin" /> {runningStage}
                </span>
              )}
              {startTime && (
                <span>
                  <Clock size={12} />{' '}
                  <LiveElapsed
                    start={startTime.created}
                    ended={ended}
                    endTime={wf?.acceptedAt ?? session?.updatedAt ?? null}
                    fallbackNow={nowTick}
                  />
                </span>
              )}
              {(deliveryView || acceptedAt || completedState) && (
                <DeliveryChip delivery={deliveryView} acceptedAt={acceptedAt} />
              )}
              {session?.workspaceName && <span>{session.workspaceName}</span>}
            </div>
          </div>
          <div className="task-head-actions">
            <Button variant="ghost" size="sm" icon={<RefreshCw size={13} />} onClick={() => void load(true)}>
              刷新
            </Button>
            {running && wf?.canPause && (
              <Button variant="secondary" size="sm" icon={<Pause size={13} />} disabled={busy !== null} onClick={() => void act('pause')}>
                暂停
              </Button>
            )}
            {showCancel && (
              <Button
                variant="danger-ghost"
                size="sm"
                icon={<X size={13} />}
                disabled={busy !== null}
                onClick={() => {
                  if (window.confirm('取消这个任务？已完成的改动与历史记录会保留，但自动流程会停止。')) void act('cancel');
                }}
              >
                取消任务
              </Button>
            )}
{!running && !ended && phase !== 'awaiting_acceptance' && !verificationDecision && !wf?.canRetry && wf?.canStart && (
              <Button
                variant="primary"
                size="sm"
                icon={<Play size={13} />}
                disabled={busy !== null}
                onClick={() => void act('start')}
              >
                {isPaused ? '继续执行' : '开始执行'}
              </Button>
            )}
            {phase === 'awaiting_acceptance' && !ended && (
              <Button variant="primary" size="sm" icon={<Check size={14} />} disabled={busy !== null} onClick={() => void accept()}>
                接受交付
              </Button>
            )}
{!running && !ended && wf?.canRetry && (
              <Button variant="primary" size="sm" icon={<RotateCcw size={13} />} disabled={busy !== null} onClick={() => void act('retry')}>
                重试
              </Button>
            )}
          </div>
        </div>

        <div className="task-phasebar" aria-label="任务进度">
          {PHASE_ORDER.map((p, i) => {
            const state = phase === 'cancelled' ? (i === 0 ? 'done' : 'todo') : i < stageIndex ? 'done' : i === stageIndex ? 'current' : 'todo';
            // 当前高亮段在待你处理时显示「待你处理」（与看板列名一致），其余段沿用阶段名。
            const label = state === 'current' && attentionWaiting ? '待你处理' : phaseDisplayLabel(p);
            return (
              <div key={p} className={cx('task-phasebar-seg', `is-${state}`)}>
                <span className="task-phasebar-dot">{state === 'done' ? <Check size={11} /> : i + 1}</span>
                <span className="task-phasebar-label">{label}</span>
              </div>
            );
          })}
          {phase === 'cancelled' && <span className="task-cancelled-tag">任务已取消</span>}
        </div>
      </header>

      {questions.length > 0 && (
        <section className="task-questions" aria-label="待你回答的问题">
          <div className="task-questions-head">
            <span className="task-questions-title">
              <MessageCircleQuestion size={15} /> Agent 在等你回答
            </span>
            <span className="task-questions-sub">
              共 {questions.length} 个问题，回答后 Agent 会带着你的选择继续执行；不回答则运行会一直等待。
            </span>
          </div>
          <div className="task-questions-list">
            {questions.map((q) => (
              <AgentQuestionCard key={q.id} question={q} onResolved={handleQuestionResolved} />
            ))}
          </div>
        </section>
      )}

      {showRelations && (
        <section className="task-card task-rel-card">
          <div className="task-card-head">
            <div className="task-card-title">
              <Network size={16} />
              <h2>任务关系</h2>
              <span className="task-card-sub">工作区 → 任务 → 总控与子代理 → 执行与汇报，点击节点可跳转</span>
            </div>
            <button type="button" className="task-icon-btn" title="收起关系图" onClick={() => setShowRelations(false)}>
              <X size={15} />
            </button>
          </div>
          <div className="task-rel-grid">
            <div className="task-rel-col">
              <div className="task-rel-label">工作区与任务</div>
              <button type="button" className="task-rel-node" onClick={() => navigate('/chat')} title="打开工作区与对话">
                <span>{session?.workspaceName ?? '工作区'}</span>
                <small>{session?.workspacePath ?? '点击打开对话与工作区'}</small>
              </button>
              <div className="task-rel-arrow">
                <GitBranch size={12} /> 分支 {session?.branch ?? '未使用 git'} ·{' '}
                {session?.gitMode === 'worktree' ? '独立 worktree' : '工作目录'}
              </div>
              <button type="button" className="task-rel-node is-current" onClick={() => setTab('overview')}>
                <span>{session?.title ?? '当前任务'}</span>
                <small>
                  {taskStatusDisplayLabel(phase, attention)} · 总控 {session?.agentName || '总控'}
                </small>
              </button>
            </div>
            <div className="task-rel-col">
              <div className="task-rel-label">
                总控 · {controllerStatusLabel(plan?.status)} · {workers.length} 个子代理
              </div>
              {workers.length === 0 && (
                <div className="task-rel-empty">
                  {running ? '总控正在理解任务，尚未派发子代理。' : '还没有派发子代理，总控开始执行后会按需自动派发。'}
                </div>
              )}
              {workers.map((w) => (
                <button
                  key={w.id}
                  type="button"
                  className={cx('task-rel-node', `is-${w.status}`)}
                  onClick={() => setTab('overview')}
                  title="回到概览查看团队进度"
                >
                  <span>{w.name}</span>
                  <small>
                    {w.role || '子代理'} · {workerStatusLabel(w.status)}
                    {w.branch ? ` · ${w.branch}` : ''}
                  </small>
                </button>
              ))}
            </div>
            <div className="task-rel-col">
              <div className="task-rel-label">执行与汇报 · {(wf?.runs ?? []).length} 次运行</div>
              {(!wf?.runs || wf.runs.length === 0) && <div className="task-rel-empty">还没有运行记录。</div>}
              {[...(wf?.runs ?? [])]
                .sort((a, b) => b.startedAt - a.startedAt)
                .slice(0, 8)
                .map((r) => (
                  <button
                    key={r.id}
                    type="button"
                    className={cx('task-rel-node', `is-${r.status}`)}
                    onClick={() => setTab(r.kind === 'review' ? 'verify' : 'process')}
                    title={r.kind === 'review' ? '查看验证记录' : '查看执行过程'}
                  >
                    <span>
                      {r.kind === 'plan' ? '总控' : r.kind === 'review' ? '独立评审' : '执行'} · {agentName(r.agentId)}
                    </span>
                    <small>
                      {r.status === 'running'
                        ? '进行中'
                        : r.status === 'completed'
                          ? '完成'
                          : r.status === 'stopped'
                            ? '已停止'
                            : '失败'}{' '}
                      · {fmtTime(r.startedAt)}
                    </small>
                  </button>
                ))}
              <div className="task-rel-arrow">
                <FileText size={12} /> 产出物 {wf?.artifacts.length ?? 0} 项 · 验证结论 {reviewArtifacts.length} 条
              </div>
            </div>
          </div>
        </section>
      )}

      {showCheckpoints && (
        <section className="task-card task-ckpt-card">
          <div className="task-card-head">
            <div className="task-card-title">
              <History size={16} />
              <h2>检查点与回滚</h2>
              <span className="task-card-sub">关键节点自动留档；也可以手动保存当前工作区，随时一键恢复到那一刻</span>
            </div>
            <button type="button" className="task-icon-btn" title="收起检查点" onClick={() => setShowCheckpoints(false)}>
              <X size={15} />
            </button>
          </div>
          <div className="task-ckpt-create">
            <input
              value={checkpointLabel}
              onChange={(e) => setCheckpointLabel(e.target.value)}
              placeholder="给此刻起个名字（可选，例如：调色板改版完成）"
              maxLength={120}
              disabled={busy !== null}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing && busy === null && !running) void saveCheckpoint();
              }}
            />
            <Button
              size="sm"
              variant="secondary"
              icon={busy === 'save-checkpoint' ? <Loader2 size={13} className="spin" /> : <Plus size={13} />}
              disabled={busy !== null || running}
              onClick={() => void saveCheckpoint()}
              title={running ? 'AI 正在执行，请先暂停后再手动保存' : '把当前工作区保存为一个检查点'}
            >
              保存此刻为检查点
            </Button>
          </div>
          {running && <div className="task-ckpt-hint">总控/子代理正在执行时不能手动保存或回滚；自动检查点仍会按节点保存。</div>}
          <div className="task-ckpt-list">
            {[...(wf?.checkpoints ?? [])]
              .sort((a, b) => b.createdAt - a.createdAt)
              .map((cp) => (
                <div key={cp.id} className="task-ckpt-row">
                  <div className="task-ckpt-dot" />
                  <div className="task-ckpt-main">
                    <div className="task-ckpt-title">
                      <strong>{cp.label}</strong>
                      <span className={`task-ckpt-kind is-${cp.kind}`}>{CHECKPOINT_KIND_LABEL[cp.kind] ?? cp.kind}</span>
                    </div>
                    <div className="task-ckpt-meta">
                      <span>{fmtTime(cp.createdAt)}</span>
                      <span>检查点 #{cp.completedThrough}</span>
                      <span title={cp.files.slice(0, 30).join('\n')}>
                        {cp.fileCount} 个文件变化（+{cp.insertions} / -{cp.deletions}）
                      </span>
                      {cp.branch && <span>分支 {cp.branch}</span>}
                    </div>
                    {cp.reason && <div className="task-ckpt-reason">{cp.reason}</div>}
                  </div>
                  <Button
                    size="sm"
                    variant="ghost"
                    icon={busy === 'rollback-' + cp.id ? <Loader2 size={13} className="spin" /> : <RotateCcw size={13} />}
                    disabled={busy !== null || running}
                    onClick={() => void rollbackCheckpoint(cp.id, cp.label)}
                    title="把工作区恢复到这个检查点"
                  >
                    回滚到此
                  </Button>
                </div>
              ))}
            {(wf?.checkpoints?.length ?? 0) === 0 && (
              <div className="task-ckpt-empty">
                还没有检查点。开始执行后关键节点会自动留档；也可以在总控空闲时手动保存当前工作区。
              </div>
            )}
          </div>
        </section>
      )}

      {attention && attention.kind !== 'acceptance' && (
        <div
          className={cx(
            'task-banner',
            attention.kind === 'approval'
              ? 'is-approval'
              : attention.kind === 'failure' || attention.kind === 'delivery'
                ? 'is-danger'
                : 'is-wait',
          )}
          role={attention.kind === 'delivery' ? 'alert' : undefined}
        >
          <AlertTriangle size={16} />
          <div>
            {/* 待验收不重复渲染「开发完成，等你验收」横幅：主表述由概览「此刻」标题承担（同屏只保留一处）。 */}
            <strong>{unifyTerms(attention.title)}</strong>
            <p>{unifyTerms(attention.detail)}</p>
            {attention.kind === 'delivery' && deliveryConflictFiles.length > 0 && (
              <p className="task-banner-files">
                冲突文件：
                <code title={deliveryConflictFiles.join('\n')}>
                  {deliveryConflictFiles.slice(0, 6).join('、')}
                  {deliveryConflictFiles.length > 6 ? ` 等 ${deliveryConflictFiles.length} 个` : ''}
                </code>
              </p>
            )}
            {attention.kind === 'delivery' && (
              <p className="task-banner-hint">
                可在下方「成果与交付」按需重试提交 / 合并 / 推送，或在「与 AI 对话」里继续反馈。
              </p>
            )}
          </div>
        </div>
      )}

      {approvals.length > 0 && (
        <section className="task-approval-box">
          <div className="task-approval-title">
            <ShieldCheck size={16} /> 需要你批准的操作（{approvals.length}）
          </div>
          {approvals.map((ap) => {
            const why = approvalRationale(ap);
            return (
            <div key={ap.id} className="task-approval-row">
              <div className="task-approval-main">
                <div className="task-approval-headline">
                  <strong>{ap.title}</strong>
                  <span className={`task-risk-tag is-${ap.risk}`}>{APPROVAL_RISK_LABEL[ap.risk] ?? ap.risk}</span>
                  <span className="task-approval-agent">{ap.agentName}</span>
                </div>
                <p className="task-approval-impact">
                  影响：{ap.effect || '—'} · 类别：{ACTION_CATEGORY_LABEL[ap.category] ?? ap.category}
                </p>
                <details className="task-approval-why">
                  <summary className="task-approval-why-summary">
                    <span className="task-approval-why-label">
                      <MessageSquare size={12} /> 为什么这样做
                    </span>
                    <span className="task-approval-why-peek">{why ? why.replace(/\s+/g, ' ') : 'Agent 未附执行说明'}</span>
                    <ChevronDown size={13} className="task-approval-why-chev" />
                  </summary>
                  <div className="task-approval-why-body">
                    <p className={why ? undefined : 'is-empty'}>{why || 'Agent 未附执行说明'}</p>
                  </div>
                </details>
                <details className="task-approval-detail">
                  <summary>查看动作与影响范围</summary>
                  <dl>
                    <dt>发起人</dt>
                    <dd>{ap.agentName}</dd>
                    <dt>工具</dt>
                    <dd>
                      <code>{ap.toolName}</code>
                    </dd>
                    <dt>动作标识</dt>
                    <dd>
                      <code>{ap.actionKey}</code>
                    </dd>
                    <dt>目标</dt>
                    <dd>{ap.target || '—'}</dd>
                    <dt>影响</dt>
                    <dd>{ap.effect || '—'}</dd>
                  </dl>
                  {ap.detail && <pre>{ap.detail}</pre>}
                </details>
              </div>
              <div className="task-approval-actions">
                <Button
                  size="sm"
                  variant="primary"
                  disabled={busy !== null}
                  onClick={() =>
                    void run(
                      `ap-${ap.id}`,
                      async () => {
                        await api.decideApproval(ap.id, 'approve_once', '');
                      },
                      '已允许本次操作',
                    )
                  }
                >
                  允许一次
                </Button>
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={busy !== null}
                  title="当前会话内，后续同类动作不再逐次询问（12 小时内有效）"
                  onClick={() =>
                    void run(
                      `ap-${ap.id}`,
                      async () => {
                        await api.decideApproval(ap.id, 'approve_session', '用户在任务主页允许本会话后续同类操作');
                      },
                      '已允许本会话内的同类操作（12 小时内有效）',
                    )
                  }
                >
                  本会话内都允许
                </Button>
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={busy !== null || !ap.taskId}
                  title="本任务 7 天内，后续同类动作不再逐次询问；可在设置中撤销"
                  onClick={() =>
                    void run(
                      `ap-${ap.id}`,
                      async () => {
                        await api.decideApproval(ap.id, 'approve_task', '用户在任务主页允许本任务后续同类操作');
                      },
                      '已允许本任务内的同类操作（7 天内有效）',
                    )
                  }
                >
                  本任务内都允许
                </Button>
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={busy !== null}
                  title="本工作区 30 天内，后续同类动作不再逐次询问；可在设置中撤销"
                  onClick={() =>
                    void run(
                      `ap-${ap.id}`,
                      async () => {
                        await api.decideApproval(ap.id, 'approve_workspace', '用户在任务主页允许本工作区后续同类操作');
                      },
                      '已允许本工作区内的同类操作（30 天内有效）',
                    )
                  }
                >
                  本工作区都允许
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busy !== null}
                  onClick={() =>
                    void run(
                      `ap-${ap.id}`,
                      async () => {
                        await api.decideApproval(ap.id, 'deny', '用户在任务主页拒绝');
                      },
                      '已拒绝该操作',
                    )
                  }
                >
                  拒绝
                </Button>
              </div>
            </div>
            );
          })}
          <p className="task-approval-hint">更多审批可在「收件箱」集中处理。</p>
        </section>
      )}

      {wf?.rateLimit && (
        <div className="task-rate-limit-banner">
          <RateLimitBanner info={wf.rateLimit} />
        </div>
      )}

      <nav className="task-tabs" aria-label="任务视图">
        {TABS.map((t) => {
          const count =
            t.key === 'process'
              ? events.length
              : t.key === 'artifacts'
                ? (wf?.artifacts.length ?? 0)
                : t.key === 'verify'
                  ? reviewArtifacts.length
                  : undefined;
          return (
            <button key={t.key} type="button" className={cx('task-tab', tab === t.key && 'is-active')} onClick={() => setTab(t.key)}>
              {t.label}
              {count !== undefined && count > 0 && <span className="task-tab-count">{count}</span>}
            </button>
          );
        })}
      </nav>

      {tab === 'overview' && (
        <div className="task-overview">
          <div className="task-col-main">
            {/* 此刻 */}
            <section className="task-card task-now-card">
              <div className="task-now-head">
                <div>
                  <div className="task-eyebrow">此刻</div>
                  <h2 className="task-now-title">{nowTitle}</h2>
                </div>
                {attentionWaiting ? (
                  <span className="task-phase-pill is-attention is-small">待你处理</span>
                ) : (
                  <>
                    {/* 待验收 / 已完成不是「进行中」：running 仅作为执行期（developing）的展示信号。 */}
                    {running && phase === 'developing' && waitingLong && !wf?.rateLimit && (
                      <span
                        className="task-stale-chip"
                        title={`最近一次动态：${lastActivityAt ? fmtTime(lastActivityAt) : '未知'}`}
                      >
                        <AlertTriangle size={13} /> 已 {Math.max(1, Math.floor((nowTick - lastActivityAt) / 60000))} 分钟无新动态
                      </span>
                    )}
                    {running && phase === 'developing' && (!waitingLong || !!wf?.rateLimit) && (
                      <span className="task-running-chip">
                        <Loader2 size={13} className="spin" /> 进行中
                      </span>
                    )}
                  </>
                )}
                {completedState && !attentionWaiting && (
                  <DeliveryStatusBadge delivery={deliveryView} acceptedAt={acceptedAt} />
                )}
              </div>
              {attentionWaiting && attentionHint && <p className="task-now-hint">{unifyTerms(attentionHint)}</p>}
              {!attentionWaiting && running && phase === 'developing' && waitingLong && !wf?.rateLimit && (
                <p className="task-now-hint">
                  AI 可能仍在思考，或在执行一条较长的命令。可以到「过程」查看最后一条事件；若持续没有变化，可先到「改动」确认已产出的内容，再暂停任务等待排查。
                </p>
              )}
              {phase === 'cancelled' && (
                <div className="task-placeholder">
                  <AlertTriangle size={16} />
                  <div>
                    <strong>任务已取消</strong>
                    <p>历史记录、产出物和改动仍保留。如需重新开始，请新建任务。</p>
                  </div>
                </div>
              )}
              {phase !== 'cancelled' && isPaused && verificationDecision && (
                <div className={cx('task-pause-reason', 'is-danger', 'has-decision')}>
                  <strong>AI 验证连续 {verificationDecision.rounds}/{verificationDecision.max} 轮未通过</strong>
                  {plan?.pauseReason && <p>{unifyTerms(plan.pauseReason)}</p>}
                  <div className="task-verification-decision">
                    <p className="task-verification-decision-summary">
                      AI 验证已连续 {verificationDecision.rounds} 轮（上限 {verificationDecision.max} 轮）未通过，仍有{' '}
                      <strong>{verificationDecision.unresolvedCount}</strong> 项未解决。
                    </p>
                    {verificationDecision.summary && (
                      <p className="task-verification-decision-summary-text">
                        {readableMultiline(unifyTerms(verificationDecision.summary))}
                      </p>
                    )}
                    <div className="task-pause-actions">
                      <Button
                        size="sm"
                        variant="secondary"
                        icon={<RotateCcw size={13} />}
                        disabled={busy !== null}
                        onClick={() => void continueVerification()}
                      >
                        继续修复
                      </Button>
                      <Button
                        size="sm"
                        variant="secondary"
                        icon={<MessageSquare size={13} />}
                        disabled={busy !== null}
                        onClick={() => setDecisionReworkOpen((v) => !v)}
                      >
                        打回重做
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        icon={<ShieldCheck size={13} />}
                        disabled={busy !== null}
                        onClick={() => acceptVerificationDelivery()}
                      >
                        验收当前交付
                      </Button>
                    </div>
                    {decisionReworkOpen && (
                      <div className="task-verification-rework">
                        <textarea
                          className="task-textarea"
                          rows={3}
                          autoFocus
                          value={decisionReworkReason}
                          placeholder="为什么打回重做？写清问题，AI 会按你的要求重新完成当前交付（可留空，系统会给出默认说明）。"
                          onChange={(e) => setDecisionReworkReason(e.target.value)}
                        />
                        <div className="task-pause-actions">
                          <Button
                            size="sm"
                            variant="primary"
                            disabled={busy !== null}
                            onClick={() => submitVerificationRework()}
                          >
                            确认打回重做
                          </Button>
                          <Button
                            size="sm"
                            variant="ghost"
                            disabled={busy !== null}
                            onClick={() => {
                              setDecisionReworkOpen(false);
                              setDecisionReworkReason('');
                            }}
                          >
                            取消
                          </Button>
                        </div>
                      </div>
                    )}
                  </div>
                </div>
              )}
              {phase !== 'cancelled' && isPaused && !verificationDecision && plan?.pauseReason && (
                <div
                  className={cx(
                    'task-pause-reason',
                    (plan?.pauseKind === 'review_failed' ||
                      plan?.pauseKind === 'review_error' ||
                      plan?.pauseKind === 'step_failed' ||
                      plan?.pauseKind === 'plan_failed' ||
                      plan?.pauseKind === 'runtime_error' ||
                      plan?.pauseKind === 'budget') &&
                      'is-danger',
                  )}
                >
                  <strong>{unifyTerms(pauseKindHint(plan?.pauseKind) || '任务已暂停')}</strong>
                  <p>{unifyTerms(plan.pauseReason)}</p>
                  <div className="task-pause-actions">
                    {wf?.canRetry && (
                      <Button size="sm" variant="secondary" icon={<RotateCcw size={13} />} disabled={busy !== null} onClick={() => void act('retry')}>
                        重试
                      </Button>
                    )}
                    {wf?.canStart && !wf?.canRetry && (
                      <Button size="sm" variant="secondary" icon={<Play size={13} />} disabled={busy !== null} onClick={() => void act('start')}>
                        继续
                      </Button>
                    )}
                  </div>
                </div>
              )}

              {phase === 'awaiting_acceptance' && (
                <div className={cx('task-now-decision', latestReview && !latestReviewPassed && 'is-warning')}>
                  <div className={cx('task-now-verdict-line', latestReviewPassed === true ? 'is-pass' : latestReviewPassed === false ? 'is-fail' : 'is-warn')}>
                    <ShieldCheck size={15} />
                    <span>
                      {latestReview
                        ? latestReviewRecord
                          ? `AI 验证${latestReviewPassed ? '通过' : '未通过'} · 第 ${latestReviewRecord.round} 轮${
                              !latestReviewPassed && acceptUnresolvedCount > 0 ? ` · ${acceptUnresolvedCount} 项待解决` : ''
                            }`
                          : `AI 验证${latestReviewPassed ? '通过' : '未通过'} · ${fmtTime(latestReview.createdAt)}${
                              !latestReviewPassed && acceptUnresolvedCount > 0 ? ` · ${acceptUnresolvedCount} 项待解决` : ''
                            }`
                        : '还没有 AI 验证结论'}
                    </span>
                  </div>
                  <p className="task-now-sub">
                    接受交付只标记任务完成，不会执行任何 git 操作；不接受可以打回重做，或在下方「与 AI 对话」补充要求。
                  </p>
                  <div className="task-now-actions">
                    <Button variant="primary" icon={<Check size={14} />} disabled={busy !== null} onClick={() => void accept()}>
                      接受交付
                    </Button>
                    {acceptBlockingKeys.length > 0 && (
                      <Button
                        variant="secondary"
                        icon={<Wrench size={14} />}
                        disabled={busy !== null || acceptSelectedCount === 0}
                        title={
                          acceptSelectedCount === 0
                            ? '请至少勾选一项要反馈给 AI 的问题或提示'
                            : `把勾选的问题作为反馈发给 AI（可展开「查看验收详情」调整勾选${
                                acceptTipSelectedCount > 0 ? `，已含 ${acceptTipSelectedCount} 条不阻断提示` : ''
                              }）`
                        }
                        onClick={() => void handleUnresolved()}
                      >
                        {`处理未解决（已选 ${acceptBlockingSelectedCount}/${acceptBlockingKeys.length}${
                          acceptTipSelectedCount > 0 ? ` + ${acceptTipSelectedCount} 条提示` : ''
                        }）`}
                      </Button>
                    )}
                    {acceptBlockingKeys.length === 0 && acceptTipKeys.length > 0 && (
                      <Button
                        variant="secondary"
                        icon={<Wrench size={14} />}
                        disabled={busy !== null || acceptTipSelectedCount === 0}
                        title="提示不阻断验收；展开「查看验收详情」勾选后，可作为反馈发给 AI"
                        onClick={() => void handleUnresolved()}
                      >
                        {`把已选提示反馈给 AI（已选 ${acceptTipSelectedCount}/${acceptTipKeys.length}）`}
                      </Button>
                    )}
                    <Button
                      variant="ghost"
                      disabled={busy !== null}
                      onClick={() => {
                        setReplyMode('rework');
                        setNote('');
                      }}
                    >
                      打回重做
                    </Button>
                  </div>
                  {replyMode === 'rework' && phase === 'awaiting_acceptance' && (
                    <div className="task-reply-box">
                      <textarea
                        className="task-textarea"
                        rows={3}
                        autoFocus
                        value={note}
                        placeholder="为什么不接受？写清问题，AI 会带着反馈继续修改。"
                        onChange={(e) => setNote(e.target.value)}
                      />
                      <div className="task-reply-actions">
                        <Button variant="primary" size="sm" disabled={busy !== null} onClick={() => void submitReply()}>
                          打回重做
                        </Button>
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => {
                            setReplyMode(null);
                            setNote('');
                          }}
                        >
                          取消
                        </Button>
                      </div>
                    </div>
                  )}

                  <details className="task-now-details">
                    <summary className="task-fold-summary task-now-details-summary">
                      <span className="task-fold-label">查看验收详情</span>
                      <span className="task-fold-peek">
                        {acceptUnresolvedCount} 项未解决
                        {acceptTipsCount > 0 ? ` · ${acceptTipsCount} 条不阻断提示` : ''} · 成果预览
                      </span>
                      <ChevronDown size={13} className="task-fold-chev" />
                    </summary>
                    <div className="task-now-details-body">
                      <div className="task-accept-stats">
                        <div>
                          <span>子代理</span>
                          <strong>
                            {workers.length} 个 · {finishedWorkers} 已汇报
                          </strong>
                        </div>
                        <div>
                          <span>AI 验证</span>
                          <strong
                            className={
                              latestReviewPassed === true
                                ? 'is-pass'
                                : latestReviewPassed === false
                                  ? 'is-fail'
                                  : 'is-warn'
                            }
                          >
                            {latestReviewPassed === true ? '通过' : latestReviewPassed === false ? '未通过' : '未验证'}
                          </strong>
                        </div>
                        <div>
                          <span>验证次数</span>
                          <strong>{reviewArtifacts.length} 次</strong>
                        </div>
                        <div>
                          <span>当前改动</span>
                          <strong>{git ? `${git.changedFiles.length} 个文件` : '暂不可读'}</strong>
                        </div>
                        <div>
                          <span>用时</span>
                          <strong>{elapsed !== null ? fmtDuration(elapsed) : '—'}</strong>
                        </div>
                      </div>
                      {latestReview ? (
                        latestReviewRecord ? (
                          <div
                            className={cx(
                              'task-accept-verdict',
                              'task-accept-verdict-record',
                              latestReviewRecord.passed ? 'is-pass' : 'is-fail',
                            )}
                          >
                            <VerificationRecordView
                              record={latestReviewRecord}
                              createdAt={latestReview.createdAt}
                              variant="compact"
                              selection={{
                                selected: acceptSelected,
                                onToggle: toggleAcceptKey,
                                disabled: busy !== null,
                              }}
                            />
                          </div>
                        ) : (
                          <div className={cx('task-accept-verdict', latestReviewPassed ? 'is-pass' : 'is-fail')}>
                            <strong>
                              AI 验证{latestReviewPassed ? '通过' : '未通过'} · {fmtTime(latestReview.createdAt)}
                            </strong>
                            {latestReviewParts?.summary && <p>{unifyTerms(latestReviewParts.summary)}</p>}
                            {latestReviewParts && latestReviewParts.issues.length > 0 && (
                              <div className="task-accept-issues">
                                <span>{latestReviewPassed ? 'AI 验证留下的提示' : '未解决的问题'}</span>
                                <ul>
                                  {/* 旧格式每条问题都给复选框（key = legacy:<i>），与「处理未解决」的勾选集合一致 */}
                                  {latestReviewParts.issues.map((issue, i) => {
                                    const key = legacyIssueKey(i);
                                    return (
                                      <li key={key}>
                                        <label className="task-accept-issue-check">
                                          <input
                                            type="checkbox"
                                            checked={acceptSelected.has(key)}
                                            disabled={busy !== null}
                                            onChange={() => toggleAcceptKey(key)}
                                          />
                                          <span>{unifyTerms(issue)}</span>
                                        </label>
                                      </li>
                                    );
                                  })}
                                </ul>
                              </div>
                            )}
                            {latestReviewPassed && latestReviewParts?.issues.length === 0 && (
                              <p className="task-muted">AI 验证没有留下未解决的问题。请结合「改动」和「产出物」确认是否符合你的预期。</p>
                            )}
                          </div>
                        )
                      ) : (
                        <div className="task-accept-verdict is-warn">
                          <strong>未验证 · 没有留下验证结论</strong>
                          <p>这次交付前没有留下验证结论，请重点查看「改动」和「产出物」后再决定是否接受。</p>
                        </div>
                      )}
                      <p className="task-accept-note">
                        接受交付只标记任务完成，不会执行任何 git 操作；代码保留在任务分支 / 工作树（当前分支：
                        {session?.branch ?? '当前分支'}），验收后可在下方「成果与交付」里按需提交、合并或推送。
                      </p>
                      <div className="task-now-details-actions">
                        <Button variant="secondary" size="sm" icon={<FileText size={14} />} onClick={() => setReportOpen(true)}>
                          查看验收单
                        </Button>
                      </div>
                      <TaskOutcomePanel
                        mode="preview"
                        outcome={outcome}
                        loading={outcomeLoading}
                        error={outcomeError}
                        busyAction={deliveryAction}
                        actionError={deliveryError}
                        onDeliver={(action, confirmed) => void deliver(action, confirmed)}
                        onRefresh={() => void loadOutcome(false)}
                      />
                    </div>
                  </details>
                </div>
              )}

              {completedState && (
                <div className="task-delivered-module" aria-label="已完成">
                  <p className="task-delivered-accepted">
                    <span className="task-delivered-seal" aria-hidden="true">
                      <Check size={12} strokeWidth={3} />
                    </span>
                    {acceptedAt ? `你在 ${fmtTime(acceptedAt)} 接受了这次交付` : '这次交付已被接受'}
                    {deliveryAttention && <span className="task-delivering-tag">交付待处理</span>}
                  </p>
                  <div className="task-delivered-actions">
                    <Button
                      variant="primary"
                      size="sm"
                      icon={<MessageSquare size={13} />}
                      onClick={focusChatComposer}
                    >
                      继续反馈 / 提出修改
                    </Button>
                  </div>
                  <p className="task-muted">
                    {deliveryAttention
                      ? '验收已通过，任务即为「已完成」；但交付动作（提交 → 合并到基线 → 推送）尚未成功。可展开下方「交付详情与成果」按需重试提交 / 合并 / 推送，或在「与 AI 对话」继续反馈。'
                      : '任务已完成，仍可继续反馈：在下方「与 AI 对话」里说明哪里不符合预期，任务会重新进入「执行中」，AI 会按你的反馈在同一任务中继续修改并再次提交验收。'}
                  </p>
                  <details className="task-now-details">
                    <summary className="task-fold-summary task-now-details-summary">
                      <span className="task-fold-label">查看交付详情与成果</span>
                      <span className="task-fold-peek">查看验收单 / 分享 · 成果与交付</span>
                      <ChevronDown size={13} className="task-fold-chev" />
                    </summary>
                    <div className="task-now-details-body">
                      <div className="task-now-details-actions">
                        <Button variant="secondary" size="sm" icon={<FileText size={13} />} onClick={() => setReportOpen(true)}>
                          查看验收单 / 分享
                        </Button>
                      </div>
                      <TaskOutcomePanel
                        mode="completed"
                        outcome={outcome}
                        loading={outcomeLoading}
                        error={outcomeError}
                        busyAction={deliveryAction}
                        actionError={deliveryError}
                        onDeliver={(action, confirmed) => void deliver(action, confirmed)}
                        onRefresh={() => void loadOutcome(false)}
                      />
                    </div>
                  </details>
                </div>
              )}
            </section>

            {/* 进展：执行进度 / 团队 + AI 汇报 + 最近动态 合并为一张卡；星图与完整汇报默认折叠 */}
            <section className="task-card task-progress-card">
              <div className="task-card-head">
                <div className="task-card-title">
                  <Users size={16} />
                  <h2>进展</h2>
                  {/* 待验收/已完成时不再挂执行态 Badge（plan.status 可能仍停在 review/executing，会与当前阶段矛盾） */}
                  {phase !== 'awaiting_acceptance' && phase !== 'done' && (
                    <Badge variant={controllerStatusTone(plan?.status)} dot>
                      {controllerStatusLabel(plan?.status)}
                    </Badge>
                  )}
                </div>
                <button type="button" className="task-link" onClick={() => setTab('process')}>
                  查看全部过程
                </button>
              </div>

              <div className="task-progress" aria-label="执行进度">
                <div className="task-progress-label">
                  <span>
                    {workers.length > 0
                      ? activeWorkers > 0
                        ? `AI 正在协调 ${activeWorkers}/${workers.length} 个子代理执行`
                        : `子代理已汇报 ${finishedWorkers}/${workers.length}`
                      : activeController
                        ? 'AI 正在分析任务，尚未派发子代理'
                        : '还没有派发子代理'}
                  </span>
                  {workers.length > 0 && <span>{Math.round((finishedWorkers / workers.length) * 100)}%</span>}
                </div>
                {workers.length > 0 && (
                  <div className="task-progress-track">
                    <div className="task-progress-fill" style={{ width: `${(finishedWorkers / workers.length) * 100}%` }} />
                  </div>
                )}
              </div>

              {plan?.error && (
                <div className="task-inline-error">
                  <AlertTriangle size={13} /> {unifyTerms(plan.error)}
                </div>
              )}

              <details className="task-progress-details">
                <summary className="task-fold-summary">
                  <span className="task-fold-label">团队星图与执行说明</span>
                  <span className="task-fold-peek">
                    {workers.length} 个子代理{activeController && activeWorkers > 0 ? ` · ${activeWorkers} 个执行中` : ''}
                  </span>
                  <ChevronDown size={13} className="task-fold-chev" />
                </summary>
                <div className="task-progress-details-body">
                  {plan?.summary && (
                    <div className="task-plan-summary">
                      <Markdown content={unifyTerms(plan.summary)} />
                    </div>
                  )}
                  <TeamConstellation
                    key={taskId}
                    workers={workers}
                    events={events}
                    running={running}
                    activeController={activeController}
                    controllerName={aiLabel}
                    controllerStatusLabel={controllerStatusLabel(plan?.status)}
                  />
                </div>
              </details>

              {reports.length > 0 && (
                <details className="task-progress-reports">
                  <summary className="task-fold-summary">
                    <Megaphone size={14} />
                    <span className="task-fold-label">AI 汇报</span>
                    <Badge variant="neutral">{reports.length}</Badge>
                    <span className="task-fold-peek">{`最新 ${fmtTime(reports[0]?.createdAt)}`}</span>
                    <ChevronDown size={13} className="task-fold-chev" />
                  </summary>
                  <ul className="task-report-list">
                    {reports.map((r) => (
                      <li key={r.id} className="task-report-item">
                        <div className="task-report-head">
                          <strong>{unifyTerms(r.title)}</strong>
                          <span>{fmtTime(r.createdAt)}</span>
                        </div>
                        {r.summary && <p className="task-report-summary">{readableMultiline(unifyTerms(r.summary))}</p>}
                        {r.body && (
                          <details className="task-worker-report">
                            <summary>查看完整汇报</summary>
                            <p>{readableMultiline(unifyTerms(r.body))}</p>
                          </details>
                        )}
                      </li>
                    ))}
                  </ul>
                </details>
              )}

              {/* 最近动态默认折叠：事件标题是后端原文（如「等待用户验收」），不在首屏重复断言状态 */}
              <details className="task-progress-feed">
                <summary className="task-fold-summary">
                  <span className="task-fold-label">最近动态</span>
                  <span className="task-fold-peek">
                    {events.length > 0
                      ? `共 ${events.length} 条 · 最新 ${fmtTime(
                          events[events.length - 1]?.endedAt ?? events[events.length - 1]?.startedAt,
                        )}`
                      : '暂无动态'}
                  </span>
                  <ChevronDown size={13} className="task-fold-chev" />
                </summary>
                <div className="task-progress-feed-body">
                  <ul className="task-mini-feed">
                    {[...events]
                      .slice(-3)
                      .reverse()
                      .map((ev) => (
                        <li key={ev.id} className={cx(`is-${ev.status}`)}>
                          <span className="task-feed-dot" />
                          <div>
                            <div className="task-feed-title">{unifyTerms(ev.title)}</div>
                            <div className="task-feed-meta">
                              {fmtTime(ev.endedAt ?? ev.startedAt)} · {unifyTerms(ev.actorName)}
                            </div>
                          </div>
                        </li>
                      ))}
                    {events.length === 0 && <li className="task-muted">暂无动态</li>}
                  </ul>
                </div>
              </details>
            </section>

            {/* 与 AI 对话 / 补充说明：核心交互，始终可见不折叠 */}
            <section className="task-card task-chat-card">
              <div className="task-card-head">
                <div className="task-card-title">
                  <MessageSquare size={16} />
                  <h2>与 AI 对话</h2>
                </div>
                <span className="task-muted">AI 会直接开始工作、派发子代理并汇报进展</span>
              </div>
              <div className="task-chat-log">
                {messages.length === 0 && (
                  <div className="task-chat-empty">
                    <Sparkles size={15} /> 还没有对话。描述你想做的东西，AI 会直接开始执行、派发子代理并在完成后请你验收。
                  </div>
                )}
                {chatItems.map((item) => {
                  if (item.kind === 'message') {
                    return <TaskChatMessage key={item.key} message={item.message} agentName={chatAgentName} />;
                  }
                  // 已折叠的一轮：先折叠条（过程消息 + 最终回答自身的 reasoning），再在下方正常显示最终回答。
                  const finalReasoning = nonEmptyReasoning(item.final);
                  return (
                    <Fragment key={item.key}>
                      <ProcessFoldGroup stats={item.stats} className="task-process-fold">
                        {item.process.map((m) => (
                          <TaskProcessStep key={m.id} message={m} />
                        ))}
                        {finalReasoning && (
                          <div className="process-step task-process-step">
                            <TaskReasoningText text={finalReasoning} />
                          </div>
                        )}
                      </ProcessFoldGroup>
                      <TaskChatMessage message={item.final} agentName={chatAgentName} />
                    </Fragment>
                  );
                })}
                {session?.running && (
                  <div className="task-msg is-agent is-pending">
                    <div className="task-msg-role">{aiLabel}</div>
                    <div className="task-msg-body">
                      <span className="task-typing">
                        <Loader2 size={13} className="spin" /> 正在处理…
                      </span>
                    </div>
                  </div>
                )}
              </div>
              <div className="task-composer" ref={chatComposerRef}>
                <QueuedMessages
                  items={queued}
                  className="task-chat-queue"
                  steeringId={steeringId}
                  autoSendingId={autoSendingId}
                  failedIds={autoFailedRef.current}
                  onSteer={(id) => void handleSteerQueued(id)}
                  onRemove={removeQueued}
                  onMove={moveQueued}
                  onEdit={editQueuedText}
                />
                <Composer
                  key={taskId}
                  running={chatRunning}
                  stopping={stoppingChat}
                  sending={sendingChat}
                  draftId={taskId}
                  sendDisabled={chatAvailability.sendDisabled}
                  sendDisabledReason={chatAvailability.sendDisabledReason}
                  placeholderText={chatPlaceholder}
                  streamState="idle"
                  beforeSend={composerSwitchers}
                  onSend={(text, attachments) => handleComposerSend(text, attachments)}
                  onStop={() => void handleStopChat()}
                />
              </div>
            </section>
          </div>

          <aside className="task-col-side">
            <section className="task-card task-side-card task-detail-card">
              <details className="task-detail-fold" open>
                <summary className="task-detail-summary">
                  <span className="task-detail-title">任务详情</span>
                  <ChevronDown size={14} className="task-fold-chev" />
                </summary>
                <dl className="task-facts">
                  <div>
                    <dt>分支</dt>
                    <dd className="mono">{session?.branch ?? '直接目录（未隔离）'}</dd>
                  </div>
                  <div>
                    <dt>子代理</dt>
                    <dd>
                      {workers.length} 个 · {finishedWorkers} 已汇报
                    </dd>
                  </div>
                  <div>
                    <dt>用时</dt>
                    <dd>{elapsed !== null ? fmtDuration(elapsed) : '—'}</dd>
                  </div>
                </dl>
                <details className="task-detail-more">
                  <summary className="task-fold-summary">
                    <span className="task-fold-label">展开全部任务信息</span>
                    <ChevronDown size={13} className="task-fold-chev" />
                  </summary>
                  <dl className="task-facts task-facts-more">
                    <div>
                      <dt>AI</dt>
                      <dd>{aiLabel}</dd>
                    </div>
                    <div>
                      <dt>工作区</dt>
                      <dd title={session?.workspacePath}>{session?.workspaceName ?? '—'}</dd>
                    </div>
                    <div>
                      <dt>创建时间</dt>
                      <dd>{fmtTime(startTime?.created ?? session?.createdAt ?? null)}</dd>
                    </div>
                    <div>
                      <dt>最近活动</dt>
                      <dd>{fmtTime(session?.lastMessageAt ?? events[events.length - 1]?.startedAt ?? null)}</dd>
                    </div>
                  </dl>
                  <div className="task-side-links">
                    <button type="button" className="task-link" onClick={() => navigate(`/chat/${encodeURIComponent(taskId)}`)}>
                      <MessageSquare size={13} /> 在对话页打开（上下文 / Git 操作）
                    </button>
                    <button type="button" className="task-link" onClick={() => navigate('/inbox')}>
                      <SquareKanban size={13} /> 查看收件箱
                    </button>
                  </div>
                </details>
              </details>
              <div className="task-detail-budget">
                <details
                  className="task-budget-fold"
                  open={budgetOpen}
                  onToggle={(e) => setBudgetOpen(e.currentTarget.open)}
                >
                  <summary className="task-fold-summary">
                    <Gauge size={14} />
                    <span className="task-fold-label">任务预算</span>
                    <span className={cx('task-fold-peek', budget?.exceeded && 'is-danger', budget?.near && !budget?.exceeded && 'is-warn')}>
                      {budgetSummary}
                    </span>
                    <ChevronDown size={13} className="task-fold-chev" />
                  </summary>
                  <div className="task-budget-body">
                    {!budget ? (
                      <p className="task-muted">预算信息加载中…</p>
                    ) : editingBudget ? (
                      <div className="budget-editor">
                        <p className="budget-editor-hint">留空或填 0 表示不限。保存后，如预算已恢复足够可点暂停提示里的「继续 / 重试」。</p>
                        <label className="budget-field">
                          <span>成本上限（USD）</span>
                          <input
                            className="task-input"
                            type="number"
                            min={0}
                            step={0.01}
                            inputMode="decimal"
                            placeholder="不限制"
                            value={budgetDraft.cost}
                            onChange={(e) => setBudgetDraft((d) => ({ ...d, cost: e.target.value }))}
                          />
                        </label>
                        <label className="budget-field">
                          <span>Token 上限</span>
                          <input
                            className="task-input"
                            type="number"
                            min={0}
                            step={1}
                            inputMode="numeric"
                            placeholder="不限制"
                            value={budgetDraft.tokens}
                            onChange={(e) => setBudgetDraft((d) => ({ ...d, tokens: e.target.value }))}
                          />
                        </label>
                        <label className="budget-field">
                          <span>执行时长上限（分钟）</span>
                          <input
                            className="task-input"
                            type="number"
                            min={0}
                            step={0.5}
                            inputMode="decimal"
                            placeholder="不限制"
                            value={budgetDraft.minutes}
                            onChange={(e) => setBudgetDraft((d) => ({ ...d, minutes: e.target.value }))}
                          />
                        </label>
                        {budgetError && (
                          <div className="budget-alert" role="alert">
                            <AlertTriangle size={13} /> {budgetError}
                          </div>
                        )}
                        <div className="budget-editor-actions">
                          <Button variant="ghost" size="sm" disabled={budgetSaving} onClick={() => setEditingBudget(false)}>
                            取消
                          </Button>
                          <Button variant="primary" size="sm" loading={budgetSaving} onClick={() => void saveBudget()}>
                            保存预算
                          </Button>
                        </div>
                      </div>
                    ) : (
                      <>
                        <div className="task-budget-body-head">
                          <span className="task-muted">
                            {budget.configured ? '预算上限与已用量' : '未设上限，当前任务可自由消耗模型调用'}
                          </span>
                          <button
                            type="button"
                            className="task-link"
                            disabled={busy !== null || budgetSaving}
                            onClick={openBudgetEdit}
                          >
                            {budget.configured ? '调整预算' : '设置预算'}
                          </button>
                        </div>
                        {budget.configured ? (
                          <div className="budget-meters">
                            {budget.maxCostUsd > 0 && (
                              <div className={cx('budget-meter', budget.exceeded && (budget.costRatio ?? 0) >= 1 && 'is-danger', budget.near && 'is-warn')}>
                                <div className="budget-meter-top">
                                  <span>成本</span>
                                  <strong>
                                    {fmtBudgetUsd(budget.spentCostUsd)} <em>/ {fmtBudgetUsd(budget.maxCostUsd)}</em>
                                  </strong>
                                </div>
                                <div className="budget-track" role="progressbar" aria-label="成本预算使用率" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.min(100, Math.round((budget.costRatio ?? 0) * 100))}>
                                  <div className="budget-fill" style={{ width: `${Math.min(100, Math.max(0, (budget.costRatio ?? 0) * 100))}%` }} />
                                </div>
                              </div>
                            )}
                            {budget.maxTokens > 0 && (
                              <div className={cx('budget-meter', budget.exceeded && (budget.tokenRatio ?? 0) >= 1 && 'is-danger', budget.near && 'is-warn')}>
                                <div className="budget-meter-top">
                                  <span>Token</span>
                                  <strong>
                                    {fmtBudgetTokens(budget.spentTokens)} <em>/ {fmtBudgetTokens(budget.maxTokens)}</em>
                                  </strong>
                                </div>
                                <div className="budget-track" role="progressbar" aria-label="Token 预算使用率" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.min(100, Math.round((budget.tokenRatio ?? 0) * 100))}>
                                  <div className="budget-fill" style={{ width: `${Math.min(100, Math.max(0, (budget.tokenRatio ?? 0) * 100))}%` }} />
                                </div>
                              </div>
                            )}
                            {budget.maxWallMinutes > 0 && (
                              <div className={cx('budget-meter', budget.exceeded && (budget.timeRatio ?? 0) >= 1 && 'is-danger', budget.near && 'is-warn')}>
                                <div className="budget-meter-top">
                                  <span>执行时长</span>
                                  <strong>
                                    {budget.spentMinutes.toFixed(1)} <em>/ {budget.maxWallMinutes} 分钟</em>
                                  </strong>
                                </div>
                                <div className="budget-track" role="progressbar" aria-label="时长预算使用率" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.min(100, Math.round((budget.timeRatio ?? 0) * 100))}>
                                  <div className="budget-fill" style={{ width: `${Math.min(100, Math.max(0, (budget.timeRatio ?? 0) * 100))}%` }} />
                                </div>
                              </div>
                            )}
                          </div>
                        ) : (
                          <div className="budget-empty">
                            <div className="budget-spent-inline">
                              已花费 {fmtBudgetUsd(budget.spentCostUsd)} · {fmtBudgetTokens(budget.spentTokens)} tokens · {budget.spentMinutes.toFixed(1)} 分钟
                            </div>
                          </div>
                        )}
                        {budget.configured && (
                          <div className="budget-foot">
                            {budget.calls} 次模型调用{budget.maxCostUsd > 0 && budget.unpricedCalls > 0 ? ` · ${budget.unpricedCalls} 次未定价` : ''}
                          </div>
                        )}
                        {budget.warnings.map((w) => (
                          <div key={w} className="budget-warn">
                            <AlertTriangle size={13} /> {w}
                          </div>
                        ))}
                        {budget.exceeded && (
                          <div className="budget-alert">
                            <AlertTriangle size={13} />
                            <div>
                              {plan?.pauseKind === 'budget'
                                ? '预算已用尽，任务已自动暂停。请调高预算后点击「继续」或「重试」；预算仍不足时会被拒绝。'
                                : '预算已用尽。请调高预算后再让 AI 继续执行。'}
                            </div>
                          </div>
                        )}
                      </>
                    )}
                  </div>
                </details>
              </div>
            </section>
          </aside>
        </div>
      )}

      {tab === 'process' && (
        <section className="task-card task-events-card">
          <div className="task-card-head">
            <div className="task-card-title">
              <ListChecks size={16} />
              <h2>任务过程</h2>
              <span className="task-muted">共 {events.length} 条事件：从需求、总控派发、子代理执行到验证与验收</span>
            </div>
            {running && (
              <Badge variant="accent" dot>
                实时更新中
              </Badge>
            )}
          </div>
          {events.length === 0 && <div className="task-placeholder">还没有过程记录。总控开始执行后，每次派发、汇报与验证都会留痕。</div>}
          {events.length > 0 && (
            <div className="task-event-filters" role="group" aria-label="按阶段筛选过程">
              <button
                type="button"
                className={cx('task-filter-chip', eventPhase === 'all' && 'is-active')}
                aria-pressed={eventPhase === 'all'}
                onClick={() => setEventPhase('all')}
              >
                全部 <span>{events.length}</span>
              </button>
              {EVENT_PHASES.filter((p) => (eventCounts[p] ?? 0) > 0).map((p) => (
                <button
                  key={p}
                  type="button"
                  className={cx('task-filter-chip', eventPhase === p && 'is-active')}
                  aria-pressed={eventPhase === p}
                  onClick={() => setEventPhase(p)}
                >
                  {EVENT_PHASE_LABEL[p] ?? p} <span>{eventCounts[p]}</span>
                </button>
              ))}
            </div>
          )}
          {events.length > 0 && filteredEvents.length === 0 && (
            <div className="task-placeholder">这个阶段还没有事件。</div>
          )}
          <div className="task-timeline">
            {[...filteredEvents].reverse().map((ev) => {
              const open = !!openEvents[ev.id];
              const hasDetail = !!ev.detail || Object.keys(ev.payload ?? {}).length > 0;
              return (
                <div key={ev.id} className={cx('task-event', `is-${ev.status}`)}>
                  <div className="task-event-rail">
                    <span className="task-event-dot" />
                  </div>
                  <div className="task-event-body">
                    <button
                      type="button"
                      className="task-event-head"
                      disabled={!hasDetail}
                      onClick={() => hasDetail && setOpenEvents((o) => ({ ...o, [ev.id]: !o[ev.id] }))}
                    >
                      <span className="task-event-phase">{EVENT_PHASE_LABEL[ev.phase] ?? ev.phase}</span>
                      <span className="task-event-title">{ev.title}</span>
                      <span className="task-event-meta">
                        {ev.actorName} · {fmtTime(ev.startedAt)}
                        {ev.endedAt && ev.endedAt > ev.startedAt ? ` · ${fmtDuration(ev.endedAt - ev.startedAt)}` : ''}
                      </span>
                      {hasDetail && (open ? <ChevronDown size={14} /> : <ChevronRight size={14} />)}
                    </button>
                    {open && hasDetail && (
                      <div className="task-event-detail">
                        {ev.detail && <pre>{ev.detail}</pre>}
                        {typeof ev.payload?.command === 'string' && <p className="task-muted mono">$ {ev.payload.command}</p>}
                      </div>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      )}

      {tab === 'changes' && (
        <section className="task-card">
          <div className="task-card-head">
            <div className="task-card-title">
              <GitBranch size={16} />
              <h2>改动</h2>
            </div>
            <Button
              variant="ghost"
              size="sm"
              icon={<RefreshCw size={13} />}
              onClick={() =>
                void api
                  .gitStatus(taskId)
                  .then(setGit)
                  .catch(() => setGit(null))
              }
            >
              刷新
            </Button>
          </div>
          {!git && <div className="task-placeholder">正在读取工作区状态…</div>}
          {git && (
            <>
              <dl className="task-git-facts">
                <div>
                  <dt>工作目录</dt>
                  <dd className="mono">{git.worktreePath ?? git.repoRoot ?? session?.cwd ?? '—'}</dd>
                </div>
                <div>
                  <dt>当前分支</dt>
                  <dd className="mono">{git.currentBranch ?? '—'}</dd>
                </div>
                <div>
                  <dt>目标分支</dt>
                  <dd className="mono">{git.baseBranch ?? (git.isWorktree ? '—' : '直接在主目录工作')}</dd>
                </div>
                <div>
                  <dt>提交</dt>
                  <dd className="mono">{git.head ? git.head.slice(0, 10) : '—'}</dd>
                </div>
              </dl>
              {git.changedFiles.length === 0 ? (
                <div className="task-placeholder">
                  <ShieldCheck size={16} />
                  <div>
                    <strong>{git.dirty ? '工作区有未列出的改动' : '工作区干净'}</strong>
                    <p>还没有检测到未提交的文件改动。所有改动都在本任务工作区；验收只标记状态，不会自动提交、合并或推送，需要时可在概览「成果与交付」里按需触发。</p>
                  </div>
                </div>
              ) : (
                <div className="task-changes-split">
                  <ul className="task-file-list task-file-list-select">
                    {git.changedFiles.map((f) => (
                      <li key={f.path}>
                        <button
                          type="button"
                          className={cx('task-file-pick', diffFile === f.path && 'is-selected')}
                          aria-pressed={diffFile === f.path}
                          title={`查看 ${f.path} 的差异`}
                          onClick={() => selectDiffFile(f.path)}
                        >
                          <span className="task-file-status">{f.status}</span>
                          <span className="mono">{f.path}</span>
                        </button>
                      </li>
                    ))}
                  </ul>
                  <div className="task-diff-pane">
                    {diffLoading && (
                      <div className="task-placeholder">
                        <Loader2 size={15} className="spin" /> 正在读取差异…
                      </div>
                    )}
                    {!diffLoading && diffError && (
                      <div className="task-inline-error">
                        <AlertTriangle size={15} /> {diffError}
                      </div>
                    )}
                    {!diffLoading && !diffError && fileDiff && (
                      <>
                        <div className="task-diff-head">
                          <GitCompare size={14} />
                          <span className="mono">{fileDiff.path}</span>
                          {fileDiff.untracked && <span className="task-diff-tag">新文件</span>}
                          {fileDiff.binary && <span className="task-diff-tag">二进制</span>}
                          {fileDiff.truncated && <span className="task-diff-tag">已截断</span>}
                        </div>
                        {fileDiff.binary ? (
                          <div className="task-placeholder">二进制文件不显示文本差异。</div>
                        ) : fileDiff.diff ? (
                          <div className="task-diff" ref={diffRef} role="region" aria-label={`${fileDiff.path} 的差异与行内批注`}>
                            {diffLines.map((row) => {
                              const toneClass =
                                row.tone === 'add' ? 'is-add' : row.tone === 'del' ? 'is-del' : row.tone === 'meta' ? 'is-meta' : '';
                              if (row.side === null || row.lineNo === null || !diffFile) {
                                return (
                                  <div key={row.key} className={cx('task-diff-row', toneClass)}>
                                    <span className="task-diff-gutter is-meta" aria-hidden="true" />
                                    <span className="task-diff-code">{row.text || ' '}</span>
                                  </div>
                                );
                              }
                              const rowKey = commentKeyOf(diffFile, row.side, row.lineNo);
                              const isComposing = !!commentTarget && commentTarget.key === rowKey;
                              const isFocus = !!focusCommentKey && focusCommentKey === rowKey;
                              return (
                                <Fragment key={row.key}>
                                  <div
                                    className={cx(
                                      'task-diff-row',
                                      toneClass,
                                      isComposing && 'is-commenting',
                                      isFocus && 'is-comment-focus',
                                    )}
                                  >
                                    <button
                                      type="button"
                                      className="task-diff-gutter"
                                      onClick={() => openCommentComposer(row)}
                                      aria-expanded={isComposing}
                                      aria-label={
                                        isComposing
                                          ? `收起第 ${row.lineNo} 行的批注输入框`
                                          : `为${commentSideLabel(row.side)}第 ${row.lineNo} 行添加批注`
                                      }
                                      title={
                                        isComposing
                                          ? '收起批注输入框'
                                          : `添加行内批注（${commentSideLabel(row.side)} ${row.lineNo}）`
                                      }
                                    >
                                      <span className="task-diff-ln">{row.lineNo}</span>
                                      <Plus size={11} className="task-diff-plus" aria-hidden="true" />
                                    </button>
                                    <span className="task-diff-code">{row.text || ' '}</span>
                                  </div>
                                  {isComposing && commentTarget && (
                                    <div
                                      className="task-diff-composer"
                                      role="group"
                                      aria-label={`${commentSideLabel(commentTarget.side)} ${commentTarget.lineNo} 的批注`}
                                    >
                                      <div className="task-diff-composer-head">
                                        <span className={cx('task-diff-composer-anchor', `is-${commentTarget.side}`)}>
                                          {commentSideLabel(commentTarget.side)} L{commentTarget.lineNo}
                                        </span>
                                        <code className="task-diff-composer-code" title={commentTarget.lineText}>
                                          {commentTarget.lineText || '（空行）'}
                                        </code>
                                      </div>
                                      <textarea
                                        className="task-diff-composer-input"
                                        rows={3}
                                        maxLength={1000}
                                        placeholder="写下这一行的问题或修改建议（最多 1000 字），Ctrl/⌘ + Enter 保存"
                                        aria-label={`第 ${commentTarget.lineNo} 行的批注内容`}
                                        value={commentBodies[commentTarget.key] ?? ''}
                                        disabled={commentSaving}
                                        onChange={(e) => {
                                          const value = e.target.value;
                                          setCommentBodies((prev) => ({ ...prev, [commentTarget.key]: value }));
                                          if (commentSaveError) setCommentSaveError(null);
                                        }}
                                        onKeyDown={(e) => {
                                          if (e.key === 'Escape') {
                                            e.preventDefault();
                                            if (!commentSaving) {
                                              setCommentTarget(null);
                                              setCommentSaveError(null);
                                            }
                                          } else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                                            e.preventDefault();
                                            void saveComment();
                                          }
                                        }}
                                      />
                                      <div className="task-diff-composer-foot">
                                        <span className="task-diff-composer-count">
                                          {(commentBodies[commentTarget.key] ?? '').trim().length}/1000
                                        </span>
                                        {commentSaveError && (
                                          <span className="task-diff-composer-error" role="alert">
                                            <AlertTriangle size={12} /> {commentSaveError}
                                          </span>
                                        )}
                                        <div className="task-diff-composer-actions">
                                          <Button
                                            variant="ghost"
                                            size="sm"
                                            disabled={commentSaving}
                                            onClick={() => {
                                              setCommentTarget(null);
                                              setCommentSaveError(null);
                                            }}
                                          >
                                            取消
                                          </Button>
                                          <Button
                                            variant="primary"
                                            size="sm"
                                            icon={<MessageSquare size={13} />}
                                            loading={commentSaving}
                                            disabled={commentSaving || !(commentBodies[commentTarget.key] ?? '').trim()}
                                            onClick={() => void saveComment()}
                                          >
                                            保存批注
                                          </Button>
                                        </div>
                                      </div>
                                    </div>
                                  )}
                                </Fragment>
                              );
                            })}
                          </div>
                        ) : (
                          <div className="task-placeholder">没有可显示的文本差异（可能是重命名、权限变化，或改动已提交）。</div>
                        )}
                        {!fileDiff.binary && fileDiff.diff && diffLines.some((l) => l.side !== null) && (
                          <p className="task-diff-hint">
                            点击差异行左侧的行号或悬停出现的「+」，即可为该行添加批注；「新文件行」用新文件行号，「旧文件行」用旧文件行号，「上下文行」用新文件行号。
                          </p>
                        )}
                      </>
                    )}
                    {!diffLoading && !diffError && !fileDiff && (
                      <div className="task-placeholder">在左侧选择一个文件查看具体差异。</div>
                    )}
                  </div>
                </div>
              )}
              <section className="task-comments" aria-label="行内批注">
                <div className="task-comments-head">
                  <div className="task-comments-title">
                    <MessageSquare size={15} />
                    <h3>行内批注</h3>
                    <span className={cx('task-comments-count', openComments.length > 0 && 'is-active')}>
                      {openComments.length} 条待发送
                    </span>
                  </div>
                  <Button
                    variant="primary"
                    size="sm"
                    icon={<Send size={13} />}
                    loading={sendingComments}
                    disabled={openComments.length === 0 || sendingComments}
                    onClick={() => void sendComments()}
                    title={
                      openComments.length === 0
                        ? '还没有待发送的批注'
                        : '把全部待发送批注作为反馈交给 Agent'
                    }
                  >
                    发送给 Agent（{openComments.length}）
                  </Button>
                </div>
                <p className="task-comments-tip">
  任务执行中时，批注作为补充说明交给总控；待验收或已完成时触发返工。发送失败或被拒绝时批注会保留。
                  {sentCommentCount > 0 && <> 已发送 {sentCommentCount} 条，不再显示在待发送列表中。</>}
                </p>
                {sendCommentsError && (
                  <div className="task-inline-error" role="alert">
                    <AlertTriangle size={14} /> {sendCommentsError}
                  </div>
                )}
                {commentsError && (
                  <div className="task-inline-error" role="alert">
                    <AlertTriangle size={14} /> {commentsError}
                    <button type="button" className="task-comments-retry" onClick={() => void loadComments()}>
                      重试
                    </button>
                  </div>
                )}
                {openComments.length === 0 ? (
                  <div className="task-comments-empty">
                    <MessageSquare size={14} />
                    <span>还没有待发送的批注。在右侧差异中点击行号或「+」，为具体代码行写下修改意见。</span>
                  </div>
                ) : (
                  <ul className="task-comments-list">
                    {openComments.map((c) => (
                      <li key={c.id} className={cx('task-comment-item', diffFile === c.filePath && 'is-in-file')}>
                        <div className="task-comment-top">
                          <button
                            type="button"
                            className="task-comment-locate"
                            onClick={() => locateComment(c)}
                            title={`定位到 ${c.filePath} ${commentSideLabel(c.side)} ${c.lineNo}`}
                          >
                            <span className="task-comment-file mono">{c.filePath}</span>
                            <span className={cx('task-comment-side', `is-${c.side}`)}>{commentSideLabel(c.side)}</span>
                            <span className="task-comment-line mono">L{c.lineNo}</span>
                          </button>
                          <button
                            type="button"
                            className="task-comment-delete"
                            onClick={() => {
                              setDeleteCommentError(null);
                              setDeleteTarget(c);
                            }}
                            aria-label={`删除 ${c.filePath} 第 ${c.lineNo} 行的批注`}
                            title="删除这条批注"
                          >
                            <Trash2 size={13} /> 删除
                          </button>
                        </div>
                        <p className="task-comment-body">{c.body}</p>
                        {c.lineText && (
                          <code className="task-comment-code" title={c.lineText}>
                            {c.lineText}
                          </code>
                        )}
                        <div className="task-comment-foot">
                          <span>{fmtTime(c.createdAt)}</span>
                          <span>点击文件与行号可定位到对应差异行</span>
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </section>
              <p className="task-accept-note">需要提交或合并时，请点击右侧「在对话页打开」，在上下文面板中手动操作。</p>
            </>
          )}
        </section>
      )}

      {tab === 'verify' && (
        <section className="task-card">
          <div className="task-card-head">
            <div className="task-card-title">
              <ShieldCheck size={16} />
              <h2>验证</h2>
            </div>
            <span className="task-muted">总控与验证子代理的检查记录：核对改动、运行测试并给出结论</span>
          </div>
          {reviewRuns.length === 0 && reviewArtifacts.length === 0 && (
            <div className="task-placeholder">
              <ShieldCheck size={16} />
              <div>
                <strong>还没有验证记录</strong>
                <p>只读验证子代理会在提交验收前自动复核改动并留下逐轮验证结论：结论摘要与问题清单。</p>
              </div>
            </div>
          )}
          {reviewRuns.length > 0 && (
            <div className="task-review-runs">
              {reviewRuns.map((r) => (
                <div key={r.id} className={cx('task-review-pill', `is-${r.status}`)}>
                  {r.status === 'completed' ? <Check size={13} /> : r.status === 'running' ? <Loader2 size={13} className="spin" /> : <X size={13} />}
                  {agentName(r.agentId)} · {r.status === 'completed' ? '已完成评审' : r.status === 'running' ? '评审中' : '未通过 / 出错'}
                  <span className="task-muted">{fmtTime(r.startedAt)}</span>
                </div>
              ))}
            </div>
          )}
          <div className="task-verify-artifacts">
            {reviewArtifactViews.map(({ artifact: a, body, grades, record }) => (
              <div key={a.id} className="task-verify-item">
                <div className="task-verify-head">
                  <strong>{a.title}</strong>
                  <span className="task-muted">{fmtTime(a.createdAt)}</span>
                </div>
                {record ? (
                  <VerificationRecordView record={record} createdAt={a.createdAt} variant="full" />
                ) : (
                  <>
                    {grades.length > 0 && (
                      <div className="task-verify-grades">
                        <div className="task-verify-grades-summary">
                          <ListChecks size={13} />
                          <span>
                            逐条验收：{gradeCounts(grades).passed}/{grades.length} 条通过
                            {gradeCounts(grades).failed > 0 ? `，未通过 ${gradeCounts(grades).failed} 条` : ''}
                          </span>
                        </div>
                        <ul className="task-verify-grade-list">
                          {grades.map((g) => (
                            <li key={g.criteriaId} className={cx('task-verify-grade', g.passed ? 'is-pass' : 'is-fail')}>
                              <div className="task-verify-grade-head">
                                {g.passed ? <Check size={13} /> : <X size={13} />}
                                <span className="task-verify-grade-id">{g.criteriaId}</span>
                                <Badge variant={g.passed ? 'success' : 'danger'}>{g.passed ? '通过' : '未通过'}</Badge>
                                {g.stepTitle && (
                                  <span className="task-verify-grade-step">
                                    步骤 {g.stepSeq}「{g.stepTitle}」
                                  </span>
                                )}
                              </div>
                              {g.criterion && <div className="task-verify-grade-criterion">{g.criterion}</div>}
                              <div className="task-verify-grade-evidence">
                                <span>证据</span>
                                <p>{g.evidence || '（未提供证据）'}</p>
                              </div>
                            </li>
                          ))}
                        </ul>
                      </div>
                    )}
                    <pre>{readableMultiline(body) || '（无结论文本）'}</pre>
                  </>
                )}
              </div>
            ))}
          </div>
        </section>
      )}

      {tab === 'artifacts' && (
        <section className="task-card">
          <div className="task-card-head">
            <div className="task-card-title">
              <FileText size={16} />
              <h2>产出物</h2>
              <span className="task-muted">共 {wf?.artifacts.length ?? 0} 项：总控汇总、执行产出与验证结论</span>
            </div>
          </div>
          {(wf?.artifacts.length ?? 0) === 0 && (
            <div className="task-placeholder">
              <FileText size={16} />
              <div>
                <strong>还没有产出物</strong>
                <p>总控汇总、子代理的执行结果与验证结论都会收集在这里。</p>
              </div>
            </div>
          )}
          <ul className="task-artifact-list">
            {[...(wf?.artifacts ?? [])]
              .sort((a, b) => b.createdAt - a.createdAt)
              .map((a) => {
                const open = !!openArtifacts[a.id];
                return (
                  <li key={a.id} className="task-artifact">
                    <button type="button" className="task-artifact-head" onClick={() => setOpenArtifacts((o) => ({ ...o, [a.id]: !o[a.id] }))}>
                      <span className={cx('task-artifact-type', `is-${a.type}`)}>{ARTIFACT_LABEL[a.type] ?? a.type}</span>
                      <span className="task-artifact-title">{a.title}</span>
                      <span className="task-artifact-time">{fmtTime(a.createdAt)}</span>
                      {open ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
                    </button>
                    {open && (
                      <div className="task-artifact-body">
                <pre>{readableMultiline(stripVerificationBlock(splitReviewGrades(a.content).body)) || '（空）'}</pre>
                      </div>
                    )}
                  </li>
                );
              })}
          </ul>
        </section>
      )}
      <AcceptanceReportModal taskId={taskId} open={reportOpen} onClose={() => setReportOpen(false)} />
      <ConfirmDialog
        open={deleteTarget !== null}
        title="删除这条批注？"
        description={
          deleteTarget
            ? `${deleteTarget.filePath} · ${commentSideLabel(deleteTarget.side)} L${deleteTarget.lineNo}`
            : undefined
        }
        confirmLabel="删除批注"
        danger
        loading={deletingComment}
        error={deleteCommentError}
        onClose={() => {
          if (deletingComment) return;
          setDeleteTarget(null);
          setDeleteCommentError(null);
        }}
        onConfirm={() => void confirmDeleteComment()}
      >
        {deleteTarget && (
          <div className="task-comment-confirm">
            <p>{deleteTarget.body}</p>
            <span>删除后该批注不会发送给 Agent，且无法恢复。</span>
          </div>
        )}
      </ConfirmDialog>
    </div>
  );
}
