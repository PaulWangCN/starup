import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
// 对话区复用对话页 ChatPanel；chat.css 先于 task.css 加载，任务页限定覆盖写在 task.css。
import '../styles/chat.css';
import '../styles/task.css';
import {
  AlertTriangle,
  ArrowLeft,
  Check,
  CheckCheck,
  ChevronDown,
  ChevronRight,
  Clock,
  FileText,
  Gauge,
  GitBranch,
  History,
  Layers,
  ListChecks,
  Loader2,
  MessageSquare,
  Network,
  Pause,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  SquareKanban,
  Users,
  X,
} from 'lucide-react';
import { api, errMsg, type WorkflowAction } from '../api';
import { navigate } from '../router';
import { useToast } from '../components/ToastProvider';
import { Button, Badge, ConfirmDialog, Modal } from '../components/ui';
import { LiveElapsed } from '../components/task/LiveElapsed';
import { TeamConstellation } from '../components/task/TeamConstellation';
import { DeliveryChip } from '../components/task/DeliveryStatus';
import { ChatPanel } from '../components/chat/ChatPanel';
import {
  BrainBlock,
  ModelBlock,
  UsageStats,
  useSessionContext,
} from '../components/context/SessionContextBlocks';
import { Markdown } from '../components/Markdown';
import { useProviders } from '../hooks/useProviders';
import { cx } from '../lib/cx';
import { keepIfSame } from '../lib/snapshot';
import {
  fmtTime,
  isAttentionWaiting,
  normalizePhase,
  readableMultiline,
  taskStatusDisplayLabel,
} from '../lib/taskStatusText';
import { gradeCounts, splitReviewGrades } from '../lib/reviewGrades';
import { parseVerificationRecord, sortNewestFirst, stripVerificationBlock } from '../lib/verification';
import { VerificationRecordView } from '../components/task/VerificationRecordView';
import { buildReviewRounds } from '../lib/verificationProcess';
import {
  VerificationProcessViewer,
  type VerificationRoundArtifact,
} from '../components/task/VerificationProcessViewer';
import {
  type Session,
  type SessionUsageView,
  type TaskEvent,
  type TaskPhase,
  type WorkflowView,
} from '../types';

type Tab = 'overview' | 'verify' | 'artifacts';

const TABS: Array<{ key: Tab; label: string }> = [
  { key: 'overview', label: '对话' },
  { key: 'verify', label: '验证' },
  { key: 'artifacts', label: '产出物' },
];

// ---------- 4.0 工具函数：产物标签 / 检查点标签 / 验证结论解析 ----------

const ARTIFACT_LABEL: Record<string, string> = {
  plan: '计划',
  step: '步骤产出',
  review: '验证结论',
  note: '备注',
  doc: '文档',
  test: '测试',
  code: '代码',
};

const CHECKPOINT_KIND_LABEL: Record<string, string> = {
  manual: '手动保存',
  before_step: '步骤前自动',
  after_step: '步骤后自动',
  pre_rollback: '回滚前自动备份',
  budget: '预算用尽自动保存',
};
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

/** 任务计划折叠摘要：取 Markdown 去掉标记后的第一行正文，截断成一行预览。 */
function planPeekText(summary: string | null | undefined): string {
  const line = String(summary ?? '')
    .split(/\r?\n/)
    .map((raw) =>
      raw
        .replace(/^\s{0,3}#{1,6}\s+/, '')
        .replace(/^\s{0,3}>\s?/, '')
        .replace(/^\s{0,3}[-*+]\s+/, '')
        .replace(/^\s{0,3}\d+[.)]\s+/, '')
        .replace(/^\s*\|?[\s:|-]{3,}\|?\s*$/, '')
        .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
        .replace(/`{1,3}/g, '')
        .replace(/\*\*|__|~~/g, '')
        .trim(),
    )
    .find((text) => text.length > 0);
  if (!line) return '';
  return line.length > 60 ? `${line.slice(0, 60)}…` : line;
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
/** 任务页需要二次确认的操作：回滚检查点 / 强制确认完成 / 取消任务（统一走 ConfirmDialog）。 */
type ConfirmAction =
  | { kind: 'rollback'; checkpointId: string; label: string }
  | { kind: 'force-complete' }
  | { kind: 'cancel' };

function confirmBusyKey(action: ConfirmAction): string {
  return action.kind === 'rollback' ? `rollback-${action.checkpointId}` : action.kind;
}

function confirmDialogCopy(action: ConfirmAction): {
  title: string;
  description: string;
  confirmLabel: string;
  cancelLabel?: string;
  danger: boolean;
} {
  switch (action.kind) {
    case 'rollback':
      return {
        title: `回滚到检查点「${action.label}」？`,
        description: '工作区会恢复到当时的状态，之后的改动与产出物会被移除；回滚前会先自动备份当前状态，不会丢失。',
        confirmLabel: '回滚到此',
        danger: true,
      };
    case 'force-complete':
      return {
        title: '确认把任务标记为已完成？',
        description: '任务会立即置为「已完成」，正在执行的流程会被停止；不执行任何 git 操作，代码仍保留在任务分支 / 工作树。',
        confirmLabel: '确认完成',
        danger: false,
      };
    case 'cancel':
      return {
        title: '取消这个任务？',
        description: '已完成的改动与历史记录会保留，但自动流程会停止。',
        confirmLabel: '取消任务',
        cancelLabel: '保留任务',
        danger: true,
      };
  }
}

export function TaskPage({ taskId }: { taskId: string }) {
  const toast = useToast();
  // 对话区复用对话页 ChatPanel，需要全局模型配置。
  const providers = useProviders();
  const [tab, setTab] = useState<Tab>('overview');
  const [session, setSession] = useState<Session | null>(null);
  // 用量由 ChatPanel 上报（compact 模式不再自己渲染 UsageStrip）：右栏「用量与预算」卡展示。
  const [usage, setUsage] = useState<SessionUsageView | null>(null);
  const [wf, setWf] = useState<WorkflowView | null>(null);
  const [events, setEvents] = useState<TaskEvent[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [openArtifacts, setOpenArtifacts] = useState<Record<string, boolean>>({});
  const [showRelations, setShowRelations] = useState(false);
  const [showCheckpoints, setShowCheckpoints] = useState(false);
  // 子代理团队弹窗（星图 + AI 汇报 / 最近动态 分段 tab）
  const [teamOpen, setTeamOpen] = useState(false);
  const [teamPanel, setTeamPanel] = useState<'reports' | 'events' | null>(null);
  // 「验证过程」查看器：当前打开的 review 轮次（run id），null 表示关闭。
  const [verifyRunId, setVerifyRunId] = useState<string | null>(null);
  const [editingBudget, setEditingBudget] = useState(false);
  const [budgetDraft, setBudgetDraft] = useState({ cost: '', tokens: '', minutes: '' });
  const [budgetError, setBudgetError] = useState<string | null>(null);
  const [budgetSaving, setBudgetSaving] = useState(false);
  const [checkpointLabel, setCheckpointLabel] = useState('');
  // 只读验证多轮未通过时的页头决策弹窗（打回重做 / 验收当前交付）；用 Modal/ConfirmDialog，原生 prompt/confirm 在桌面端不可用。
  const [decisionDialog, setDecisionDialog] = useState<null | 'rework' | 'accept'>(null);
  // 回滚检查点 / 确认完成 / 取消任务的二次确认（同样用 ConfirmDialog，不使用浏览器原生 confirm）。
  const [confirmAction, setConfirmAction] = useState<ConfirmAction | null>(null);
  const [confirmError, setConfirmError] = useState<string | null>(null);
  const [reworkReasonDraft, setReworkReasonDraft] = useState('');
  const [nowTick, setNowTick] = useState(() => Date.now());
  const aliveRef = useRef(true);
  const loadSeqRef = useRef(0);
  const loadInFlightRef = useRef(0);

  // 右栏「上下文」卡：模型 + 记忆与压缩；会话更新或用量推进时重拉上下文占用。
  const ctx = useSessionContext(taskId, {
    refreshKey: `${session?.updatedAt ?? 0}:${usage?.updatedAt ?? 0}`,
  });

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  const load = useCallback(
    async (silent = false) => {
      // 上一轮接口还没回来时忽略本轮轮询，避免慢请求叠加堆积。
      if (loadInFlightRef.current !== 0) return;
      const seq = ++loadSeqRef.current;
      loadInFlightRef.current = seq;
      try {
        // 消息流与审批/提问由对话区 ChatPanel 自己加载；任务页只拉任务状态、工作流与事件。
        const [s, w, e] = await Promise.all([
          api.getSession(taskId),
          api.getTaskWorkflow(taskId),
          api.getTaskEvents(taskId),
        ]);
        if (!aliveRef.current || seq !== loadSeqRef.current) return;
        // 2.5s 轮询常见情况下接口内容完全没变：保持旧引用以跳过整套任务页重渲染。
        setSession((prev) => keepIfSame(prev, s.session));
        setWf((prev) => keepIfSame(prev, w.workflow));
        setEvents((prev) => keepIfSame(prev, e.events ?? []));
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

  useEffect(() => {
    // 切换任务：作废旧任务在途响应，并允许新任务立即发起加载。
    loadSeqRef.current += 1;
    loadInFlightRef.current = 0;
    setLoading(true);
    setTab('overview');
    setShowRelations(false);
    setEditingBudget(false);
    setBudgetDraft({ cost: '', tokens: '', minutes: '' });
    setBudgetError(null);
    setBudgetSaving(false);
    setSession(null);
    setUsage(null);
    setWf(null);
    setTeamOpen(false);
    setTeamPanel(null);
    setVerifyRunId(null);
    setDecisionDialog(null);
    setReworkReasonDraft('');
    setConfirmAction(null);
    setConfirmError(null);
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

  const plan = wf?.plan ?? null;
  // 只读验证连续多轮未通过时的决策态（后端门禁）：页头改为显示「继续修复 / 打回重做 / 验收当前交付」。
  const verificationDecision = wf?.verificationDecision ?? null;
  const running = !!wf?.running;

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
  const openBudgetEdit = () => {
    setBudgetDraft({
      cost: budget?.maxCostUsd ? String(budget.maxCostUsd) : '',
      tokens: budget?.maxTokens ? String(budget.maxTokens) : '',
      minutes: budget?.maxWallMinutes ? String(budget.maxWallMinutes) : '',
    });
    setBudgetError(null);
    setEditingBudget(true);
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

  // ---------- 二次确认弹窗（回滚检查点 / 强制确认完成 / 取消任务） ----------
  const openConfirm = (action: ConfirmAction) => {
    if (busy !== null) return;
    setConfirmError(null);
    setConfirmAction(action);
  };

  const closeConfirm = () => {
    if (busy !== null) return;
    setConfirmAction(null);
    setConfirmError(null);
  };

  const submitConfirm = async () => {
    if (!confirmAction || busy !== null) return;
    const action = confirmAction;
    setBusy(confirmBusyKey(action));
    setConfirmError(null);
    try {
      if (action.kind === 'rollback') {
        await api.rollbackCheckpoint(taskId, action.checkpointId);
        toast.success('已回滚，确认工作区后可在对话中继续');
      } else if (action.kind === 'force-complete') {
        await api.forceCompleteTask(taskId);
        toast.success('已确认完成；代码仍保留在任务分支 / 工作树，可在「与总控对话」里让总控提交、合并或推送');
      } else {
        await api.workflowAction(taskId, 'cancel');
      }
      setConfirmAction(null);
      await load(true);
    } catch (err) {
      const msg = errMsg(err);
      setConfirmError(msg);
      toast.error(msg);
    } finally {
      if (aliveRef.current) setBusy(null);
    }
  };

  const rollbackCheckpoint = (checkpointId: string, label: string) =>
    openConfirm({ kind: 'rollback', checkpointId, label });

  // 验收只标记状态：不执行任何 git 操作（代码仍在任务分支 / 工作树）。
  const accept = () =>
    run(
      'accept',
      () => api.acceptTask(taskId),
      '已接受交付；代码仍保留在任务分支 / 工作树，可在「与总控对话」里让总控提交、合并或推送',
    );

  // 确认完成：任务卡在中间状态时的强制收口——无条件置为已完成并停止正在执行的流程；不执行任何 git 操作。
  const forceComplete = () => openConfirm({ kind: 'force-complete' });

  // ---------- 只读验证连续多轮未通过：页头三选一决策（继续修复 / 打回重做 / 验收当前交付） ----------
  const continueVerification = () =>
    run('verification-continue', () => api.verificationContinue(taskId), '已让 AI 继续修复');

  const openVerificationRework = () => {
    setReworkReasonDraft('');
    setDecisionDialog('rework');
  };

  const closeDecisionDialog = () => {
    setDecisionDialog(null);
    setReworkReasonDraft('');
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
  // 子代理团队弹窗底部 tab：未手动切换时优先 AI 汇报，没有汇报才看最近动态。
  const teamPanelTab: 'reports' | 'events' = teamPanel ?? (reports.length > 0 ? 'reports' : 'events');
  const teamLatestAt =
    teamPanelTab === 'reports'
      ? (reports[0]?.createdAt ?? null)
      : events.length > 0
        ? (events[events.length - 1]?.endedAt ?? events[events.length - 1]?.startedAt ?? null)
        : null;
  const finishedWorkers = workers.filter((w) => w.status === 'reported' || w.status === 'merged').length;
  const activeController = plan?.status === 'executing' || plan?.status === 'planning' || plan?.status === 'review';
  const delivery = wf?.delivery ?? null;
  const acceptedAt = wf?.acceptedAt ?? null;
  const reviewArtifacts = (wf?.artifacts ?? []).filter((a) => a.type === 'review');
  // 验证区逐条结果：优先解析 review 产物末尾的结构化验证记录，旧产物回退到逐条验收结果块。
  // 展示顺序最新在前（最新一轮在最上、历史轮次向下）；接口按时间升序返回，这里只影响验证页渲染，不动其它按升序取末条的逻辑。
  const reviewArtifactViews = sortNewestFirst(reviewArtifacts, (a) => a.createdAt).map((a) => {
    const { body, grades } = splitReviewGrades(a.content);
    return { artifact: a, body: stripVerificationBlock(body), grades, record: parseVerificationRecord(a.content) };
  });
  // 评审运行 pill 行与验证记录同一阅读顺序：最新在前。其余使用处只有「是否有评审运行中」判断，对顺序不敏感。
  const reviewRuns = sortNewestFirst(
    (wf?.runs ?? []).filter((r) => r.kind === 'review'),
    (r) => r.startedAt,
  );
  // 验证过程查看器：review 运行 ↔ 验证结论产物配对（最新在前）；点任一轮打开该轮执行过程。
  const verifyRounds = buildReviewRounds<VerificationRoundArtifact>(
    wf?.runs ?? [],
    reviewArtifactViews.map((v) => ({
      id: v.artifact.id,
      createdAt: v.artifact.createdAt,
      record: v.record,
      title: v.artifact.title,
      body: v.body,
      grades: v.grades,
    })),
  );
  const reviewRunStatusText = (outcome: string) =>
    outcome === 'passed'
      ? '已完成评审'
      : outcome === 'running'
        ? '评审中'
        : outcome === 'stopped'
          ? '已停止'
          : '未通过 / 出错';
  const ended = phase === 'done' || phase === 'cancelled';
  const pausedState = rawPhase === 'paused' || plan?.status === 'paused';
  const isPaused = !!plan?.pauseKind || pausedState;
  const attention = session?.task?.attention ?? null;
  // 待你处理：执行中且后端给出了 attention（等你回答/回复/确认、待审批、失败等），
  // 或已完成但仍有 approval / question 在等你（审批、验收后冲突处理回合的提问）；与看板「待你处理」列同口径。
  const attentionWaiting = isAttentionWaiting(phase, attention);
  // 概览面向用户的统一叫法：AI（把后端默认的「总控 / 总控助手」这类旧名称收敛掉，仅影响展示）。
  const rawAgentName = (session?.agentName ?? '').trim();
  const aiLabel = rawAgentName && !/总控/.test(rawAgentName) ? rawAgentName : 'AI';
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
  const confirmCopy = confirmAction ? confirmDialogCopy(confirmAction) : null;

  /** 执行进度：经 ChatPanel 的 composerTop 插槽渲染在对话输入框正上方（主列不再重复渲染一份）。 */
  const chatProgress = (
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
  );


  if (loading && !wf) {
    return (
      <div className="task-page">
        <div className="task-loading">
          <Loader2 aria-hidden="true" size={18} className="spin" /> 正在加载任务…
        </div>
      </div>
    );
  }

  if (error && !wf) {
    return (
      <div className="task-page">
        <div className="task-empty">
          <AlertTriangle aria-hidden="true" size={22} />
          <p>{error}</p>
          <Button variant="secondary" onClick={() => navigate('/board')}>
            返回看板
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className="task-page">
      <header className="task-head">
        <div className="task-head-top">
          <div className="task-crumbs">
            <button type="button" className="task-back" onClick={() => navigate('/board')}>
              <ArrowLeft aria-hidden="true" size={15} /> 看板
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
              <SquareKanban aria-hidden="true" size={14} /> 收件箱
            </button>
            <button
              type="button"
              className={cx('task-back', showRelations && 'is-active')}
              aria-expanded={showRelations}
              onClick={() => setShowRelations((v) => !v)}
            >
              <Network aria-hidden="true" size={14} /> 查看关系
            </button>
            <button
              type="button"
              className={cx('task-back', showCheckpoints && 'is-active')}
              aria-expanded={showCheckpoints}
              onClick={() => setShowCheckpoints((v) => !v)}
              title="检查点：随时保存工作区快照，出错时一键回滚"
            >
              <History aria-hidden="true" size={14} /> 检查点
              {(wf?.checkpoints?.length ?? 0) > 0 && <span className="task-ckpt-count">{wf?.checkpoints?.length ?? 0}</span>}
            </button>
            <button
              type="button"
              className="task-back"
              onClick={() => setTeamOpen(true)}
              title="子代理团队：查看任务计划、子代理汇报与最近动态"
            >
              <Users aria-hidden="true" size={14} /> 子代理团队{workers.length > 0 ? ` · ${workers.length}` : ''}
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
              <span title={session?.workspacePath}>
                <GitBranch aria-hidden="true" size={12} /> {session?.branch ?? session?.workspaceName ?? '—'}
              </span>
              {runningStage && (
                <span className="task-meta-live" role="status">
                  <Loader2 aria-hidden="true" size={12} className="spin" /> {runningStage}
                </span>
              )}
              {startTime && (
                <span>
                  <Clock aria-hidden="true" size={12} />{' '}
                  <LiveElapsed
                    start={startTime.created}
                    ended={ended}
                    endTime={wf?.acceptedAt ?? session?.updatedAt ?? null}
                    fallbackNow={nowTick}
                  />
                </span>
              )}
              {(delivery || acceptedAt) && <DeliveryChip delivery={delivery} acceptedAt={acceptedAt} />}
              {!ended && plan?.pauseReason && (
                <span className="task-meta-paused" title={unifyTerms(plan.pauseReason)}>
                  <Pause aria-hidden="true" size={12} />
                  <span className="task-meta-paused-text">已暂停：{unifyTerms(plan.pauseReason)}</span>
                </span>
              )}
            </div>
          </div>
          <div className="task-head-actions">
            <Button variant="ghost" size="sm" icon={<RefreshCw aria-hidden="true" size={13} />} onClick={() => void load(true)}>
              刷新
            </Button>
            {phase !== 'done' && (
              <Button
                variant="secondary"
                size="sm"
                icon={<CheckCheck aria-hidden="true" size={13} />}
                disabled={busy !== null}
                onClick={() => forceComplete()}
                title="无条件把任务标记为已完成，并停止正在执行的流程；不执行任何 git 操作"
              >
                确认完成
              </Button>
            )}
            {running && wf?.canPause && (
              <Button variant="secondary" size="sm" icon={<Pause aria-hidden="true" size={13} />} disabled={busy !== null} onClick={() => void act('pause')}>
                暂停
              </Button>
            )}
            {showCancel && (
              <Button
                variant="danger-ghost"
                size="sm"
                icon={<X aria-hidden="true" size={13} />}
                disabled={busy !== null}
                onClick={() => openConfirm({ kind: 'cancel' })}
              >
                取消任务
              </Button>
            )}
            {verificationDecision && !ended && !running && (
              <>
                <Button
                  variant="primary"
                  size="sm"
                  icon={<RotateCcw aria-hidden="true" size={13} />}
                  disabled={busy !== null}
                  onClick={() => void continueVerification()}
                >
                  继续修复
                </Button>
                <Button
                  variant="secondary"
                  size="sm"
                  icon={<MessageSquare aria-hidden="true" size={13} />}
                  disabled={busy !== null}
                  onClick={openVerificationRework}
                >
                  打回重做
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  icon={<ShieldCheck aria-hidden="true" size={13} />}
                  disabled={busy !== null}
                  onClick={() => setDecisionDialog('accept')}
                >
                  验收当前交付
                </Button>
              </>
            )}
            {!running && !ended && phase !== 'awaiting_acceptance' && !verificationDecision && !wf?.canRetry && wf?.canStart && (
              <Button
                variant="primary"
                size="sm"
                icon={<Play aria-hidden="true" size={13} />}
                disabled={busy !== null}
                onClick={() => void act('start')}
              >
                {isPaused ? '继续执行' : '开始执行'}
              </Button>
            )}
            {phase === 'awaiting_acceptance' && !ended && (
              <Button variant="primary" size="sm" icon={<Check aria-hidden="true" size={14} />} disabled={busy !== null} onClick={() => void accept()}>
                接受交付
              </Button>
            )}
{!running && !ended && wf?.canRetry && (
              <Button variant="primary" size="sm" icon={<RotateCcw aria-hidden="true" size={13} />} disabled={busy !== null} onClick={() => void act('retry')}>
                重试
              </Button>
            )}
          </div>
        </div>
      </header>

      {(showRelations || showCheckpoints) && (
        <div className="task-page-top">
          {showRelations && (
        <section className="task-card task-rel-card">
          <div className="task-card-head">
            <div className="task-card-title">
              <Network aria-hidden="true" size={16} />
              <h2>任务关系</h2>
              <span className="task-card-sub">工作区 → 任务 → 总控与子代理 → 执行与汇报，点击节点可跳转</span>
            </div>
            <button type="button" className="task-icon-btn" title="收起关系图" aria-label="收起关系图" onClick={() => setShowRelations(false)}>
              <X aria-hidden="true" size={15} />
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
                <GitBranch aria-hidden="true" size={12} /> 分支 {session?.branch ?? '未使用 git'} ·{' '}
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
                    onClick={() => setTab(r.kind === 'review' ? 'verify' : 'overview')}
                    title={r.kind === 'review' ? '查看验证记录' : '回到对话查看进度'}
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
                <FileText aria-hidden="true" size={12} /> 产出物 {wf?.artifacts.length ?? 0} 项 · 验证结论 {reviewArtifacts.length} 条
              </div>
            </div>
          </div>
        </section>
          )}

          {showCheckpoints && (
        <section className="task-card task-ckpt-card">
          <div className="task-card-head">
            <div className="task-card-title">
              <History aria-hidden="true" size={16} />
              <h2>检查点与回滚</h2>
              <span className="task-card-sub">关键节点自动留档；也可以手动保存当前工作区，随时一键恢复到那一刻</span>
            </div>
            <button type="button" className="task-icon-btn" title="收起检查点" aria-label="收起检查点" onClick={() => setShowCheckpoints(false)}>
              <X aria-hidden="true" size={15} />
            </button>
          </div>
          <div className="task-ckpt-create">
            <input
              value={checkpointLabel}
              onChange={(e) => setCheckpointLabel(e.target.value)}
              placeholder="给此刻起个名字（可选，例如：调色板改版完成）"
              aria-label="检查点名称（可选）"
              maxLength={120}
              disabled={busy !== null}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing && busy === null && !running) void saveCheckpoint();
              }}
            />
            <Button
              size="sm"
              variant="secondary"
              icon={busy === 'save-checkpoint' ? <Loader2 aria-hidden="true" size={13} className="spin" /> : <Plus aria-hidden="true" size={13} />}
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
                    icon={busy === 'rollback-' + cp.id ? <Loader2 aria-hidden="true" size={13} className="spin" /> : <RotateCcw aria-hidden="true" size={13} />}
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
        </div>
      )}

      <nav className="task-tabs" aria-label="任务视图">
        {TABS.map((t) => {
          const count =
            t.key === 'artifacts'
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
            {/* 与总控对话：复用对话页 ChatPanel，保持一致的消息流 / 审批 / 提问 / 输入体验 */}
            <section className="task-card task-chat-card">
              <div className="task-card-head">
                <div className="task-card-title">
                  <MessageSquare aria-hidden="true" size={16} />
                  <h2>与总控对话</h2>
                </div>
                <span className="task-muted">AI 会直接开始工作、派发子代理并汇报进展</span>
              </div>
              <div className="task-chat-embed">
                <ChatPanel
                  sessionId={taskId}
                  mode="compact"
                  providers={providers.data}
                  initialSession={session}
                  onSessionUpdated={(next) => setSession((prev) => keepIfSame(prev, next))}
                  onGoModels={() => navigate('/models')}
                  composerTop={chatProgress}
                  onUsage={setUsage}
                />
              </div>
            </section>
          </div>

          <aside className="task-col-side">
            <section className="task-card task-side-card">
              <div className="task-side-head">
                <div className="task-side-title">
                  <Layers aria-hidden="true" size={15} />
                  <h2>上下文</h2>
                </div>
              </div>
              <div className="task-side-block">
                <div className="task-side-label">当前模型</div>
                {session ? (
                  <ModelBlock session={session} providers={providers.data} onGoModels={() => navigate('/models')} />
                ) : (
                  <div className="ctx-hint">正在读取会话状态…</div>
                )}
              </div>
              <div className="task-side-block">
                <div className="task-side-label">记忆与压缩</div>
                <BrainBlock
                  context={ctx.context}
                  loading={ctx.loading}
                  restoringBlock={ctx.restoringBlock}
                  resetting={ctx.resetting}
                  onRestoreBlock={(id) => void ctx.restoreBlock(id)}
                  onResetSummary={() => void ctx.resetSummary()}
                />
              </div>
            </section>

            <section className="task-card task-side-card">
              <div className="task-side-head">
                <div className="task-side-title">
                  <Gauge aria-hidden="true" size={15} />
                  <h2>用量与预算</h2>
                </div>
                <button
                  type="button"
                  className="task-link"
                  disabled={busy !== null || budgetSaving}
                  onClick={openBudgetEdit}
                >
                  {budget?.configured ? '调整预算' : '设置预算'}
                </button>
              </div>
              {usage ? (
                <UsageStats usage={usage} hideCost={!!budget?.configured && (budget.maxCostUsd ?? 0) > 0} />
              ) : (
                <p className="task-muted task-side-empty">暂无用量</p>
              )}
              {editingBudget ? (
                <div className="budget-editor task-side-budget">
                  <p className="budget-editor-hint">留空或填 0 表示不限。</p>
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
                      <AlertTriangle aria-hidden="true" size={13} /> {budgetError}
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
                  {budget?.configured && (
                    <div className="budget-meters task-side-budget">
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
                              {Math.round((budget.tokenRatio ?? 0) * 100)}%{' '}
                              <em>· 上限 {fmtBudgetTokens(budget.maxTokens)}</em>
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
                  )}
                  {budget?.warnings.map((w) => (
                    <div key={w} className="budget-warn">
                      <AlertTriangle aria-hidden="true" size={13} /> {w}
                    </div>
                  ))}
                  {budget?.exceeded && (
                    <div className="budget-alert">
                      <AlertTriangle aria-hidden="true" size={13} />
                      <div>
                        {plan?.pauseKind === 'budget'
                          ? '预算已用尽，任务已自动暂停。请调高预算后点击「继续」或「重试」；预算仍不足时会被拒绝。'
                          : '预算已用尽。请调高预算后再让 AI 继续执行。'}
                      </div>
                    </div>
                  )}
                </>
              )}
            </section>

            <section className="task-card task-side-card">
              <div className="task-side-head">
                <div className="task-side-title">
                  <FileText aria-hidden="true" size={15} />
                  <h2>任务信息</h2>
                </div>
              </div>
              <dl className="task-facts">
                <div>
                  <dt>子代理</dt>
                  <dd>
                    {workers.length} 个 · {finishedWorkers} 已汇报
                  </dd>
                </div>
                <div>
                  <dt>工作目录</dt>
                  <dd className="mono" title={session?.cwd}>
                    {session?.cwd ?? '—'}
                  </dd>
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
                  <MessageSquare aria-hidden="true" size={13} /> 在对话页打开
                </button>
                <button type="button" className="task-link" onClick={() => navigate('/inbox')}>
                  <SquareKanban aria-hidden="true" size={13} /> 查看收件箱
                </button>
              </div>
            </section>
          </aside>
        </div>
      )}

      {tab === 'verify' && (
        <div className="task-tab-scroll">
        <section className="task-card">
          <div className="task-card-head">
            <div className="task-card-title">
              <ShieldCheck aria-hidden="true" size={16} />
              <h2>验证</h2>
            </div>
            <span className="task-muted">总控与验证子代理的检查记录：核对改动、运行测试并给出结论</span>
          </div>
          {reviewRuns.length === 0 && reviewArtifacts.length === 0 && (
            <div className="task-placeholder">
              <ShieldCheck aria-hidden="true" size={16} />
              <div>
                <strong>还没有验证记录</strong>
                <p>只读验证子代理会在提交验收前自动复核改动并留下逐轮验证结论：结论摘要与问题清单。</p>
              </div>
            </div>
          )}
          {verifyRounds.length > 0 && (
            <>
              <div className="task-review-runs" aria-label="验证轮次（点击查看该轮验证过程）">
                {verifyRounds.map((r) => (
                  <button
                    key={r.run.id}
                    type="button"
                    className={cx('task-review-pill', 'is-clickable', `is-${r.outcome}`)}
                    onClick={() => setVerifyRunId(r.run.id)}
                    title={r.run.sessionId ? '查看该轮验证子代理的执行过程' : '查看该轮验证结论（旧数据没有过程事件）'}
                  >
                    {r.outcome === 'passed' ? (
                      <Check aria-hidden="true" size={13} />
                    ) : r.outcome === 'running' ? (
                      <Loader2 aria-hidden="true" size={13} className="spin" />
                    ) : (
                      <X aria-hidden="true" size={13} />
                    )}
                    {agentName(r.run.agentId)} · 第 {r.round} 轮 · {reviewRunStatusText(r.outcome)}
                    <span className="task-muted">{fmtTime(r.run.startedAt)}</span>
                    <span className="task-review-open">
                      查看过程 <ChevronRight aria-hidden="true" size={12} />
                    </span>
                  </button>
                ))}
              </div>
              <p className="task-review-hint">点击任一轮可查看只读验证子代理的执行过程（迭代、工具调用与结论）。</p>
            </>
          )}
          <div className="task-verify-artifacts">
            {reviewArtifactViews.map(({ artifact: a, body, grades, record }) => (
              <div key={a.id} className="task-verify-item">
                <div className="task-verify-head">
                  <strong>{a.title}</strong>
                  <span className="task-muted">{fmtTime(a.createdAt)}</span>
                </div>
                {record ? (
                  <VerificationRecordView record={record} createdAt={a.createdAt} />
                ) : (
                  <>
                    {grades.length > 0 && (
                      <div className="task-verify-grades">
                        <div className="task-verify-grades-summary">
                          <ListChecks aria-hidden="true" size={13} />
                          <span>
                            逐条验收：{gradeCounts(grades).passed}/{grades.length} 条通过
                            {gradeCounts(grades).failed > 0 ? `，未通过 ${gradeCounts(grades).failed} 条` : ''}
                          </span>
                        </div>
                        <ul className="task-verify-grade-list">
                          {grades.map((g) => (
                            <li key={g.criteriaId} className={cx('task-verify-grade', g.passed ? 'is-pass' : 'is-fail')}>
                              <div className="task-verify-grade-head">
                                {g.passed ? <Check aria-hidden="true" size={13} /> : <X aria-hidden="true" size={13} />}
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
        </div>
      )}

      {tab === 'artifacts' && (
        <div className="task-tab-scroll">
        <section className="task-card">
          <div className="task-card-head">
            <div className="task-card-title">
              <FileText aria-hidden="true" size={16} />
              <h2>产出物</h2>
              <span className="task-muted">共 {wf?.artifacts.length ?? 0} 项：总控汇总、执行产出与验证结论</span>
            </div>
          </div>
          {(wf?.artifacts.length ?? 0) === 0 && (
            <div className="task-placeholder">
              <FileText aria-hidden="true" size={16} />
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
                      {open ? <ChevronDown aria-hidden="true" size={15} /> : <ChevronRight aria-hidden="true" size={15} />}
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
        </div>
      )}
      <Modal
        open={teamOpen}
        onClose={() => setTeamOpen(false)}
        title="子代理团队"
        subtitle={workers.length > 0 ? `${workers.length} 个子代理` : '等待派发子代理'}
        width={920}
        bodyClassName="task-team-modal-body"
      >
        {plan?.summary && (
          <details className="task-team-plan">
            <summary className="task-team-plan-summary">
              <ListChecks size={13} className="task-team-plan-icon" aria-hidden="true" />
              <span className="task-team-plan-label">任务计划</span>
              <span className="task-team-plan-peek">{planPeekText(plan.summary)}</span>
              <ChevronDown size={13} className="task-team-plan-chev" aria-hidden="true" />
            </summary>
            <div className="task-team-plan-body">
              <Markdown content={unifyTerms(plan.summary)} />
            </div>
          </details>
        )}
        {workers.length === 0 ? (
          <div className="task-placeholder">
            <Users aria-hidden="true" size={16} />
            <div>
              <strong>还没有派发子代理</strong>
              <p>
                {running
                  ? 'AI 正在理解任务，尚未派发子代理。'
                  : 'AI 开始执行后会按需派发子代理，这里会显示团队星图与各子代理的进展。'}
              </p>
            </div>
          </div>
        ) : (
          <TeamConstellation
            key={taskId}
            workers={workers}
            events={events}
            running={running}
            activeController={activeController}
            controllerName={aiLabel}
            controllerStatusLabel={controllerStatusLabel(plan?.status)}
          />
        )}
        {/* AI 汇报 / 最近动态：分段 tab，同一时间只看一个面板 */}
        <div className="task-team-tabs">
          <div className="task-team-tablist" role="tablist" aria-label="团队进展">
            <button
              type="button"
              role="tab"
              id="task-team-tab-reports"
              className={cx('task-team-tab', teamPanelTab === 'reports' && 'is-active')}
              aria-selected={teamPanelTab === 'reports'}
              aria-controls="task-team-panel"
              onClick={() => setTeamPanel('reports')}
            >
              AI 汇报
              <span className="task-team-tab-count">{reports.length}</span>
            </button>
            <button
              type="button"
              role="tab"
              id="task-team-tab-events"
              className={cx('task-team-tab', teamPanelTab === 'events' && 'is-active')}
              aria-selected={teamPanelTab === 'events'}
              aria-controls="task-team-panel"
              onClick={() => setTeamPanel('events')}
            >
              最近动态
              <span className="task-team-tab-count">{events.length}</span>
            </button>
          </div>
          {teamLatestAt != null && <span className="task-team-tab-latest">{`最新 ${fmtTime(teamLatestAt)}`}</span>}
        </div>

        <div
          className="task-team-panel"
          id="task-team-panel"
          role="tabpanel"
          tabIndex={0}
          aria-labelledby={`task-team-tab-${teamPanelTab}`}
        >
          {teamPanelTab === 'reports' ? (
            reports.length === 0 ? (
              <p className="task-team-panel-empty">暂无 AI 汇报</p>
            ) : (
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
            )
          ) : events.length === 0 ? (
            <p className="task-team-panel-empty">暂无动态</p>
          ) : (
            <ul className="task-mini-feed">
              {[...events]
                .slice(-8)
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
            </ul>
          )}
        </div>
      </Modal>
      {/* 只读验证多轮未通过的页头决策：打回重做（填写原因）/ 验收当前交付（跳过门禁确认）。
          用 Modal / ConfirmDialog（portal）代替原生 prompt / confirm，Electron 桌面端同样可用。 */}
      <Modal
        open={decisionDialog === 'rework'}
        onClose={closeDecisionDialog}
        title="打回重做"
        subtitle="只读验证连续多轮未通过，按你的要求重新完成当前交付"
        footer={
          <>
            <Button variant="secondary" onClick={closeDecisionDialog}>
              取消
            </Button>
            <Button
              variant="primary"
              disabled={busy !== null}
              onClick={() => {
                void (async () => {
                  const ok = await run(
                    'verification-rework',
                    () => api.verificationRework(taskId, reworkReasonDraft.trim() || undefined),
                    '已打回重做，AI 会按你的要求重新完成当前交付',
                  );
                  if (ok) closeDecisionDialog();
                })();
              }}
            >
              确认打回重做
            </Button>
          </>
        }
      >
        <textarea
          className="task-textarea"
          rows={3}
          autoFocus
          aria-label="打回重做的原因"
          placeholder="为什么打回重做？写清问题，AI 会按你的要求重新完成当前交付（可留空，系统会给出默认说明）。"
          value={reworkReasonDraft}
          onChange={(e) => setReworkReasonDraft(e.target.value)}
        />
      </Modal>
      {confirmAction && confirmCopy && (
        <ConfirmDialog
          open
          title={confirmCopy.title}
          description={confirmCopy.description}
          confirmLabel={confirmCopy.confirmLabel}
          cancelLabel={confirmCopy.cancelLabel}
          danger={confirmCopy.danger}
          loading={busy === confirmBusyKey(confirmAction)}
          error={confirmError}
          onClose={closeConfirm}
          onConfirm={() => void submitConfirm()}
        />
      )}
      <ConfirmDialog
        open={decisionDialog === 'accept'}
        title="验收当前交付？"
        description={
          <>
            这会跳过验证门禁：当前交付并未通过只读验证。确认后任务会进入「待验收」，你仍需在页头点击「接受交付」才会正式验收；验收只标记状态，代码保留在任务分支 / 工作树。
          </>
        }
        confirmLabel="确认验收当前交付"
        loading={busy !== null}
        onClose={() => setDecisionDialog(null)}
        onConfirm={() => {
          void (async () => {
            const ok = await run(
              'verification-accept',
              () => api.verificationAccept(taskId),
              '已跳过验证门禁进入待验收，请确认后点击「接受交付」',
            );
            if (ok) setDecisionDialog(null);
          })();
        }}
      />
      {/* 验证过程查看器：点验证 tab 的轮次打开；关闭即卸载内部订阅组件并关闭 EventSource。 */}
      <VerificationProcessViewer
        open={verifyRunId !== null}
        rounds={verifyRounds}
        initialRunId={verifyRunId}
        agentName={agentName}
        onClose={() => setVerifyRunId(null)}
      />
    </div>
  );
}
