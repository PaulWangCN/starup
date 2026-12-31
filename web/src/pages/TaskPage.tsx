import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
// 对话区复用对话页 ChatPanel；chat.css 先于 task.css 加载，任务页限定覆盖写在 task.css。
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
  GitBranch,
  History,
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
  Sparkles,
  SquareKanban,
  Users,
  Wrench,
  X,
} from 'lucide-react';
import { api, errMsg, type WorkflowAction } from '../api';
import { navigate } from '../router';
import { useToast } from '../components/ToastProvider';
import { Button, Badge, Modal } from '../components/ui';
import { AcceptanceReportModal } from '../components/task/AcceptanceReportModal';
import { LiveElapsed } from '../components/task/LiveElapsed';
import { TeamConstellation } from '../components/task/TeamConstellation';
import { DeliveryChip, DeliveryStatusBadge, TaskOutcomePanel } from '../components/task/DeliveryStatus';
import { ChatPanel } from '../components/chat/ChatPanel';
import { Markdown } from '../components/Markdown';
import { useProviders } from '../hooks/useProviders';
import { cx } from '../lib/cx';
import { keepIfSame } from '../lib/snapshot';
import { TASK_NO_MODEL_MESSAGE, taskModelMissing } from '../lib/taskChatComposer';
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
  type DeliveryAction,
  type GitStatus,
  type Session,
  type TaskEvent,
  type TaskOutcomeView,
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
export function TaskPage({ taskId }: { taskId: string }) {
  const toast = useToast();
  // 对话区复用对话页 ChatPanel，需要全局模型配置。
  const providers = useProviders();
  const [tab, setTab] = useState<Tab>('overview');
  const [session, setSession] = useState<Session | null>(null);
  const [wf, setWf] = useState<WorkflowView | null>(null);
  const [events, setEvents] = useState<TaskEvent[]>([]);
  const [git, setGit] = useState<GitStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [replyMode, setReplyMode] = useState<null | 'rework'>(null);
  const [note, setNote] = useState('');
  // 只读验证连续多轮未通过暂停态：内联「打回重做」原因输入
  const [decisionReworkOpen, setDecisionReworkOpen] = useState(false);
  const [decisionReworkReason, setDecisionReworkReason] = useState('');
  const [openArtifacts, setOpenArtifacts] = useState<Record<string, boolean>>({});
  const [showRelations, setShowRelations] = useState(false);
  const [showCheckpoints, setShowCheckpoints] = useState(false);
  // 子代理团队弹窗（星图 + AI 汇报 / 最近动态 分段 tab）
  const [teamOpen, setTeamOpen] = useState(false);
  const [teamPanel, setTeamPanel] = useState<'reports' | 'events' | null>(null);
  const [editingBudget, setEditingBudget] = useState(false);
  // 侧栏「任务详情」里的预算区块默认收起成一行摘要；进入编辑时自动展开。
  const [budgetOpen, setBudgetOpen] = useState(false);
  const [budgetDraft, setBudgetDraft] = useState({ cost: '', tokens: '', minutes: '' });
  const [budgetError, setBudgetError] = useState<string | null>(null);
  const [budgetSaving, setBudgetSaving] = useState(false);
  const [reportOpen, setReportOpen] = useState(false);
  const [checkpointLabel, setCheckpointLabel] = useState('');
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
  /** 对话区域容器：已完成任务的「继续反馈」按钮滚动到此处并聚焦其中的 textarea（由 ChatPanel 内的 Composer 渲染）。 */
  const chatPanelRef = useRef<HTMLElement | null>(null);
  const loadSeqRef = useRef(0);
  const loadInFlightRef = useRef(0);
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


  // 成果事实包（代码位置 / 改动概况 / 验证证据 / git 习惯 / 最近交付）：只读，验收后与任务事件更新后重新拉取。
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
    setShowRelations(false);
    setEditingBudget(false);
    setBudgetDraft({ cost: '', tokens: '', minutes: '' });
    setBudgetError(null);
    setBudgetSaving(false);
    setSession(null);
    setWf(null);
    setTeamOpen(false);
    setTeamPanel(null);
    // 切换任务：清空验收卡片勾选，等新任务的验证记录到位后由重置 effect 全选。
    acceptSelectionSigRef.current = '';
    setAcceptSelection(new Set());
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

  // 待验收与已完成阶段读取 git 状态（验收详情里的当前改动文件数需要）。
  useEffect(() => {
    const needGit = phase === 'awaiting_acceptance' || phase === 'done';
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
  }, [phase, taskId, events.length]);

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
  /** 已完成任务的「继续反馈」按钮：滚动到对话区并聚焦其中的 textarea（由 ChatPanel 内的 Composer 渲染）。 */
  const focusChatComposer = () => {
    const wrap = chatPanelRef.current;
    if (!wrap) return;
    wrap.scrollIntoView({ block: 'center', behavior: 'smooth' });
    wrap.querySelector('textarea')?.focus();
  };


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
                可在下方「成果与交付」按需重试提交 / 合并 / 推送，或在「与总控对话」里继续反馈。
              </p>
            )}
          </div>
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
            {/* 任务状态与执行进度：置于对话上方 */}
            <section className="task-card task-pulse-card">
              <div className="task-now-head">
                <div>
                  <div className="task-eyebrow">当前进展</div>
                  <h2 className="task-now-title">{nowTitle}</h2>
                </div>
                <div className="task-pulse-tools">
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
                  <Button size="sm" variant="secondary" icon={<Users size={13} />} onClick={() => setTeamOpen(true)}>
                    子代理团队{workers.length > 0 ? ` · ${workers.length}` : ''}
                  </Button>
                </div>
              </div>
              {attentionWaiting && attentionHint && <p className="task-now-hint">{unifyTerms(attentionHint)}</p>}
              {!attentionWaiting && running && phase === 'developing' && waitingLong && !wf?.rateLimit && (
                <p className="task-now-hint">
                  AI 可能仍在思考，或在执行一条较长的命令。可以在下方对话查看最新回复；若持续没有变化，可先暂停任务等待排查。
                </p>
              )}
              {phase === 'cancelled' && (
                <div className="task-placeholder">
                  <AlertTriangle size={16} />
                  <div>
                    <strong>任务已取消</strong>
                    <p>历史记录与产出物仍保留。如需重新开始，请新建任务。</p>
                  </div>
                </div>
              )}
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
            </section>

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
                  接受交付只标记任务完成，不会执行任何 git 操作；不接受可以打回重做，或在下方「与总控对话」补充要求。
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
                    ? '验收已通过，任务即为「已完成」；但交付动作（提交 → 合并到基线 → 推送）尚未成功。可展开下方「查看交付详情与成果」按需重试提交 / 合并 / 推送，或在「与总控对话」继续反馈。'
                    : '任务已完成，仍可继续反馈：在下方「与总控对话」里说明哪里不符合预期，任务会重新进入「执行中」，AI 会按你的反馈在同一任务中继续修改并再次提交验收。'}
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

            {/* 与总控对话：复用对话页 ChatPanel，保持一致的消息流 / 审批 / 提问 / 输入体验 */}
            <section className="task-card task-chat-card" ref={chatPanelRef}>
              <div className="task-card-head">
                <div className="task-card-title">
                  <MessageSquare size={16} />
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
            <Users size={16} />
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
    </div>
  );
}
