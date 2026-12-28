import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import '../styles/task.css';
import '../styles/task-flow.css';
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
  X,
} from 'lucide-react';
import { api, errMsg, type WorkflowAction } from '../api';
import { navigate } from '../router';
import { useToast } from '../components/ToastProvider';
import { Button, Badge, ConfirmDialog } from '../components/ui';
import { AcceptanceReportModal } from '../components/task/AcceptanceReportModal';
import { ReceiptPanel } from '../components/receipt/ReceiptPanel';
import PlanFlowGraph from '../components/task/PlanFlowGraph';
import StepDetailDrawer from '../components/task/StepDetailDrawer';
import { computePlanTiming, findStepRun, readPlanExtras, resolveStepAgent, stepTimeLabel } from '../components/task/task-time';
import { AgentQuestionCard } from '../components/AgentQuestionCard';
import { RateLimitBanner } from '../components/RateLimitBanner';
import { cx } from '../lib/cx';
import { keepIfSame } from '../lib/snapshot';
import { fmtDuration, fmtTime, nextActionText, pauseKindHint, PHASE_ORDER, readableMultiline } from '../lib/taskStatusText';
import { gradeCounts, splitReviewGrades } from '../lib/reviewGrades';
import {
  TASK_PHASE_LABELS,
  type AgentQuestion,
  type ApprovalRequest,
  type GitFileDiff,
  type GitStatus,
  type PlanStep,
  type PlanRevision,
  type ProviderConfig,
  type ReviewCommentSide,
  type Session,
  type TaskEvent,
  type TaskEventPhase,
  type TaskPhase,
  type TaskReviewComment,
  type UiMessage,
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
  // 逐条结果块只供结构化展示；摘要与问题清单只看人类可读正文。
  const text = splitReviewGrades(content).body;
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

interface RevisionChange {
  kind: 'initial' | 'add' | 'remove' | 'change' | 'order';
  text: string;
}

/** 计算相邻两版计划的文字差异：新增/删除步骤、改标题/说明/执行者/验收标准、顺序调整。 */
function diffRevisions(prev: PlanRevision | null, curr: PlanRevision): RevisionChange[] {
  if (!prev) return [{ kind: 'initial', text: '首个版本，尚无上一版可对比' }];
  const changes: RevisionChange[] = [];
  const prevSteps = prev.steps ?? [];
  const currSteps = curr.steps ?? [];
  const prevById = new Map(prevSteps.map((s, i) => [s.id || `#${i}`, s]));
  const currById = new Map(currSteps.map((s, i) => [s.id || `#${i}`, s]));
  if (prev.summary !== curr.summary) changes.push({ kind: 'change', text: '计划摘要已更新' });
  currSteps.forEach((s, i) => {
    const key = s.id || `#${i}`;
    const old = prevById.get(key);
    if (!old) {
      changes.push({ kind: 'add', text: `新增步骤 ${i + 1}：${s.title}` });
      return;
    }
    if (old.title !== s.title) changes.push({ kind: 'change', text: `步骤 ${i + 1} 标题：「${old.title}」→「${s.title}」` });
    if (old.description !== s.description) changes.push({ kind: 'change', text: `步骤 ${i + 1} 描述已修改` });
    if (old.instruction !== s.instruction) changes.push({ kind: 'change', text: `步骤 ${i + 1} 执行说明已修改` });
    if (old.agentId !== s.agentId) changes.push({ kind: 'change', text: `步骤 ${i + 1} 执行者已更换` });
    if ((old.modelConfigId ?? null) !== (s.modelConfigId ?? null) || (old.modelId ?? null) !== (s.modelId ?? null)) {
      changes.push({ kind: 'change', text: `步骤 ${i + 1} 模型绑定已修改` });
    }
    if (JSON.stringify(old.acceptance ?? []) !== JSON.stringify(s.acceptance ?? [])) {
      changes.push({ kind: 'change', text: `步骤 ${i + 1} 验收标准已修改` });
    }
  });
  prevSteps.forEach((s, i) => {
    const key = s.id || `#${i}`;
    if (!currById.has(key)) changes.push({ kind: 'remove', text: `删除步骤：${s.title}` });
  });
  const prevOrder = prevSteps.map((s, i) => s.id || `#${i}`).filter((k) => currById.has(k));
  const currOrder = currSteps.map((s, i) => s.id || `#${i}`).filter((k) => prevById.has(k));
  if (prevOrder.length === currOrder.length && prevOrder.some((k, i) => k !== currOrder[i])) {
    changes.push({ kind: 'order', text: '步骤顺序已调整' });
  }
  if (changes.length === 0) changes.push({ kind: 'change', text: '与上一版本一致' });
  return changes;
}

interface DraftStep {
  id?: string;
  title: string;
  description: string;
  instruction: string;
  agentId: string;
  modelConfigId: string | null;
  modelId: string | null;
  acceptanceText: string;
}

interface PlanDraft {
  summary: string;
  steps: DraftStep[];
}

/** 步骤级模型覆盖的选项值：用分隔符把配置 id 与模型 id 编成单个 select 值。 */
function stepModelValue(configId: string | null | undefined, modelId: string | null | undefined): string {
  return configId && modelId ? `${configId}\u0000${modelId}` : '';
}

function parseStepModelValue(value: string): { modelConfigId: string | null; modelId: string | null } {
  const idx = value.indexOf('\u0000');
  if (idx < 0) return { modelConfigId: null, modelId: null };
  return { modelConfigId: value.slice(0, idx), modelId: value.slice(idx + 1) };
}

function providerModels(p: ProviderConfig): Array<{ id: string; name?: string }> {
  if (p.models && p.models.length > 0) return p.models;
  return p.defaultModel ? [{ id: p.defaultModel }] : [];
}

function phaseTone(phase: TaskPhase | undefined): string {
  switch (phase) {
    case 'plan_review':
      return 'is-plan';
    case 'developing':
      return 'is-dev';
    case 'verifying':
      return 'is-verify';
    case 'awaiting_acceptance':
      return 'is-accept';
    case 'delivered':
      return 'is-done';
    case 'cancelled':
      return 'is-cancel';
    default:
      return 'is-clarify';
  }
}

function stepIcon(status: string) {
  if (status === 'completed') return <Check size={13} />;
  if (status === 'running') return <Loader2 size={13} className="spin" />;
  if (status === 'failed') return <X size={13} />;
  return <span className="task-step-dot" />;
}

function statusLabel(status: string): string {
  switch (status) {
    case 'pending':
      return '待执行';
    case 'running':
      return '执行中';
    case 'completed':
      return '已完成';
    case 'failed':
      return '失败';
    case 'blocked':
      return '阻塞';
    case 'skipped':
      return '已跳过';
    case 'cancelled':
      return '已取消';
    default:
      return status;
  }
}

/** 审批理由（后端新增的可选字段 rationale）：旧数据/未提供时返回空串，由界面显示兜底文案。 */
function approvalRationale(ap: ApprovalRequest): string {
  const raw = (ap as ApprovalRequest & { rationale?: unknown }).rationale;
  return typeof raw === 'string' ? raw.trim() : '';
}

export function TaskPage({ taskId }: { taskId: string }) {
  const toast = useToast();
  const [tab, setTab] = useState<Tab>('overview');
  const [session, setSession] = useState<Session | null>(null);
  const [wf, setWf] = useState<WorkflowView | null>(null);
  const [messages, setMessages] = useState<UiMessage[]>([]);
  const [events, setEvents] = useState<TaskEvent[]>([]);
  const [revisions, setRevisions] = useState<PlanRevision[]>([]);
  const [approvals, setApprovals] = useState<ApprovalRequest[]>([]);
  const [git, setGit] = useState<GitStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [draft, setDraft] = useState<PlanDraft | null>(null);
  const [draftDirty, setDraftDirty] = useState(false);
  const [chatText, setChatText] = useState('');
  const [replyMode, setReplyMode] = useState<null | 'rewrite' | 'rework' | 'continue'>(null);
  const [note, setNote] = useState('');
  const [openEvents, setOpenEvents] = useState<Record<string, boolean>>({});
  const [openArtifacts, setOpenArtifacts] = useState<Record<string, boolean>>({});
  const [showRevisions, setShowRevisions] = useState(false);
  const [eventPhase, setEventPhase] = useState<'all' | TaskEventPhase>('all');
  const [showRelations, setShowRelations] = useState(false);
  const [showCheckpoints, setShowCheckpoints] = useState(false);
  const [editingBudget, setEditingBudget] = useState(false);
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
  /** 正在查看执行详情的步骤 id（流程图节点 / 步骤列表共用；null 表示抽屉关闭）。 */
  const [selectedStepId, setSelectedStepId] = useState<string | null>(null);
  const [providerList, setProviderList] = useState<ProviderConfig[]>([]);
  const [defaultModelRef, setDefaultModelRef] = useState<{ configId: string; modelId: string } | null>(null);
  const aliveRef = useRef(true);
  const diffRef = useRef<HTMLDivElement | null>(null);
  const questionsReqRef = useRef(0);
  const commentsReqRef = useRef(0);
  const draftDirtyRef = useRef(false);
  draftDirtyRef.current = draftDirty;

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  // 计划里的步骤级模型覆盖需要列出已保存的模型配置与模型；拉取一次，失败不阻塞任务页。
  useEffect(() => {
    let cancelled = false;
    api
      .getProviders()
      .then((res) => {
        if (cancelled) return;
        setProviderList(res.providers ?? []);
        setDefaultModelRef(
          res.defaultConfigId && res.defaultModel ? { configId: res.defaultConfigId, modelId: res.defaultModel } : null,
        );
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  const load = useCallback(
    async (silent = false) => {
      try {
        const [s, w, m, e, r, a] = await Promise.all([
          api.getSession(taskId),
          api.getTaskWorkflow(taskId),
          api.getMessages(taskId),
          api.getTaskEvents(taskId),
          api.getPlanRevisions(taskId),
          api.listApprovals('pending'),
        ]);
        if (!aliveRef.current) return;
        const nextApprovals = (a.approvals ?? []).filter((x) => x.taskId === taskId || x.sessionId === taskId);
        // 2.5s 轮询常见情况下 6 个接口内容完全没变：保持旧引用以跳过整套任务页重渲染。
        setSession((prev) => keepIfSame(prev, s.session));
        setWf((prev) => keepIfSame(prev, w.workflow));
        setMessages((prev) => keepIfSame(prev, m.messages ?? []));
        setEvents((prev) => keepIfSame(prev, e.events ?? []));
        setRevisions((prev) => keepIfSame(prev, r.revisions ?? []));
        setApprovals((prev) => keepIfSame(prev, nextApprovals));
        setError(null);
      } catch (err) {
        if (aliveRef.current && !silent) setError(errMsg(err));
      } finally {
        if (aliveRef.current && !silent) setLoading(false);
      }
    },
    [taskId],
  );

  useEffect(() => {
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
    setSelectedStepId(null);
    setSession(null);
    setWf(null);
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

  const phase: TaskPhase = wf?.phase ?? session?.task?.phase ?? 'clarifying';

  // 改动 tab、待验收与已交付阶段读取 git 状态（验收摘要需要改动文件数）
  useEffect(() => {
    const needGit = tab === 'changes' || phase === 'awaiting_acceptance' || phase === 'delivered';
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

  const plan = wf?.plan ?? null;
  const steps = wf?.steps ?? [];
  const running = !!wf?.running;
  /** 只有「计划已提交并暂停等待确认」才是真的等你批准；生成中的 plan 行不算。 */
  const planAwaiting = phase === 'plan_review' && plan?.pauseKind === 'plan_review';
  const hasRunningStep = steps.some((s) => s.status === 'running');

  // 本地时钟：基础 15 秒一次（供「长时间没有新动态」提示）；有步骤正在执行时额外每秒跳一次，
  // 驱动计划耗时 / 步骤耗时 / 流程图计时。没有运行中步骤时不启用 1s 定时器，避免无谓渲染。
  useEffect(() => {
    setNowTick(Date.now());
    const base = window.setInterval(() => setNowTick(Date.now()), 15000);
    if (!hasRunningStep) return () => window.clearInterval(base);
    const fast = window.setInterval(() => {
      if (document.visibilityState === 'hidden') return;
      setNowTick(Date.now());
    }, 1000);
    return () => {
      window.clearInterval(base);
      window.clearInterval(fast);
    };
  }, [hasRunningStep]);

  const providerModelLabel = useCallback(
    (configId: string | null | undefined, modelId: string | null | undefined): string => {
      if (!configId || !modelId) return '';
      const provider = providerList.find((p) => p.id === configId);
      return `${provider?.name ?? configId} / ${modelId}`;
    },
    [providerList],
  );

  /** 计划步骤最终会使用的模型：步骤覆盖 > Agent 绑定 > 全局默认。 */
  const effectiveStepModel = useCallback(
    (s: PlanStep): { label: string; source: '本步骤指定' | 'Agent 绑定' | '全局默认' } => {
      if (s.modelConfigId && s.modelId) {
        return { label: providerModelLabel(s.modelConfigId, s.modelId), source: '本步骤指定' };
      }
      const agent = wf?.agents.find((a) => a.id === s.agentId);
      if (agent?.modelConfigId && agent.modelId) {
        return { label: providerModelLabel(agent.modelConfigId, agent.modelId), source: 'Agent 绑定' };
      }
      if (defaultModelRef) {
        return {
          label: providerModelLabel(defaultModelRef.configId, defaultModelRef.modelId),
          source: '全局默认',
        };
      }
      return { label: '跟随全局默认模型', source: '全局默认' };
    },
    [providerList, providerModelLabel, wf?.agents, defaultModelRef],
  );

  // 计划确认中：同步可编辑草稿（用户未改动时跟随最新版本）
  const planKey = plan && plan.pauseKind === 'plan_review' ? `${plan.version ?? 1}-${plan.updatedAt}` : '';
  useEffect(() => {
    if (!plan || plan.pauseKind !== 'plan_review') {
      setDraft(null);
      setDraftDirty(false);
      return;
    }
    if (draftDirtyRef.current) return;
    const fallbackAgent =
      wf?.agents.find((a) => a.id === steps[0]?.agentId)?.id ??
      wf?.agents.find((a) => a.enabled)?.id ??
      steps[0]?.agentId ??
      'builtin-assistant';
    setDraft({
      summary: plan.summary || '',
      steps: steps.map((s) => ({
        id: s.id,
        title: s.title,
        description: s.description,
        instruction: s.instruction,
        agentId: s.agentId || fallbackAgent,
        modelConfigId: s.modelConfigId ?? null,
        modelId: s.modelId ?? null,
        acceptanceText: (s.acceptance ?? []).join('\n'),
      })),
    });
    setDraftDirty(false);
    // 仅在计划版本变化时重建草稿，避免轮询覆盖正在编辑的内容
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [planKey]);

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

  const rollbackCheckpoint = async (checkpointId: string, label: string) => {
    const ok = window.confirm(
      `回滚到检查点「${label}」？\n\n工作区会恢复到当时的状态，该检查点之后的步骤回到待执行、之后的产出物移除；回滚前会先自动备份当前状态，不会丢失。`,
    );
    if (!ok) return;
    await run('rollback-' + checkpointId, () => api.rollbackCheckpoint(taskId, checkpointId), '已回滚，确认工作区后可点击继续执行');
  };

  const savePlanEdits = useCallback(
    async (silent = false): Promise<boolean> => {
      if (!draft) return true;
      if (!draftDirty) return true;
      const stepsPayload = draft.steps.map((s) => ({
        ...(s.id ? { id: s.id } : {}),
        title: s.title.trim(),
        description: s.description.trim(),
        instruction: (s.instruction || s.description).trim(),
        agentId: s.agentId,
        modelConfigId: s.modelConfigId,
        modelId: s.modelId,
        acceptance: s.acceptanceText
          .split('\n')
          .map((x) => x.trim())
          .filter(Boolean),
      }));
      if (stepsPayload.some((s) => !s.title || !s.instruction)) {
        toast.error('每个步骤都需要标题和执行说明');
        return false;
      }
      try {
        await api.editPlan(taskId, {
          summary: draft.summary.trim() || plan?.summary || '',
          comment: '在任务主页修改了计划',
          steps: stepsPayload,
        });
        setDraftDirty(false);
        if (!silent) toast.success('计划已保存，版本已更新');
        await load(true);
        return true;
      } catch (err) {
        toast.error(errMsg(err));
        return false;
      }
    },
    [draft, draftDirty, plan?.summary, taskId, toast, load],
  );

  const approve = () =>
    run(
      'approve',
      async () => {
        if (draftDirty) {
          const saved = await savePlanEdits(true);
          if (!saved) throw new Error('计划修改未保存成功，请检查后重试');
        }
        await api.approvePlan(taskId);
      },
      '计划已批准，主控开始执行',
    );

  const submitReply = () => {
    const text = note.trim();
    if (!text) {
      toast.error(replyMode === 'rewrite' ? '请写清你希望怎么改（留空则让主控按对话重写）' : '请填写需要修改的内容');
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
        '已打回重做，主控将重新规划',
      );
    } else if (replyMode === 'continue') {
      void run(
        'continue',
        async () => {
          await api.regeneratePlan(taskId, text);
          setReplyMode(null);
          setNote('');
          setTab('overview');
        },
        '已提交修改要求，主控将重新规划',
      );
    } else if (replyMode === 'rewrite') {
      void run(
        'rewrite',
        async () => {
          await api.regeneratePlan(taskId, text || undefined);
          setReplyMode(null);
          setNote('');
        },
        '已请主控重写计划',
      );
    }
  };

  const accept = () =>
    run(
      'accept',
      async () => {
        await api.acceptTask(taskId);
      },
      '已接受交付',
    );

  const useInstruction = !!plan?.approvedAt && plan?.status !== 'completed' && plan?.status !== 'cancelled';

  const sendChat = async () => {
    const text = chatText.trim();
    if (!text) return;
    setBusy('send');
    try {
      if (useInstruction) {
        await api.addInstruction(taskId, text);
        toast.success('已记录补充说明，下一步开始前生效');
      } else {
        await api.sendMessage(taskId, text);
      }
      setChatText('');
      await load(true);
    } catch (err) {
      toast.error(errMsg(err));
    } finally {
      if (aliveRef.current) setBusy(null);
    }
  };

  const updateDraftStep = (idx: number, patch: Partial<DraftStep>) => {
    setDraft((d) => {
      if (!d) return d;
      const next = [...d.steps];
      next[idx] = { ...next[idx], ...patch };
      return { ...d, steps: next };
    });
    setDraftDirty(true);
  };

  const moveStep = (idx: number, dir: -1 | 1) => {
    setDraft((d) => {
      if (!d) return d;
      const j = idx + dir;
      if (j < 0 || j >= d.steps.length) return d;
      const next = [...d.steps];
      [next[idx], next[j]] = [next[j], next[idx]];
      return { ...d, steps: next };
    });
    setDraftDirty(true);
  };

  const addStep = () => {
    setDraft((d) => {
      if (!d) return d;
      const agentId = d.steps[d.steps.length - 1]?.agentId ?? wf?.agents.find((a) => a.enabled)?.id ?? 'builtin-assistant';
      return {
        ...d,
        steps: [
          ...d.steps,
          {
            title: '',
            description: '',
            instruction: '',
            agentId,
            modelConfigId: null,
            modelId: null,
            acceptanceText: '',
          },
        ],
      };
    });
    setDraftDirty(true);
  };

  const removeStep = (idx: number) => {
    setDraft((d) => {
      if (!d || d.steps.length <= 1) return d;
      return { ...d, steps: d.steps.filter((_, i) => i !== idx) };
    });
    setDraftDirty(true);
  };

  const agents = wf?.agents ?? [];
  const agentName = (id: string | null | undefined) => agents.find((a) => a.id === id)?.name ?? id ?? '—';
  const planTiming = useMemo(() => computePlanTiming(wf, plan, steps, nowTick), [wf, plan, steps, nowTick]);
  const planExtras = useMemo(() => readPlanExtras(plan, wf), [plan, wf]);
  const selectedStep = selectedStepId ? steps.find((s) => s.id === selectedStepId) ?? null : null;
  const activeStepId = steps.find((s) => s.status === 'running')?.id ?? null;
  const failedStepCount = steps.filter((s) => s.status === 'failed' || s.status === 'blocked').length;
  const reviewArtifacts = (wf?.artifacts ?? []).filter((a) => a.type === 'review');
  // 验证区逐条结果：解析评审产物末尾的逐条结果块（正文与 structured grades 分离）。
  const reviewArtifactViews = reviewArtifacts.map((a) => ({ artifact: a, ...splitReviewGrades(a.content) }));
  const reviewRuns = (wf?.runs ?? []).filter((r) => r.kind === 'review');
  const activeStepSeq = wf?.activeStepSeq ?? steps.find((s) => s.status === 'running')?.seq ?? null;
  const completedSteps = steps.filter((s) => s.status === 'completed').length;
  const ended = phase === 'delivered' || phase === 'cancelled';
  const elapsed = startTime ? Math.max(0, (ended ? wf?.acceptedAt ?? session?.updatedAt ?? nowTick : nowTick) - startTime.created) : null;
  const attention = session?.task?.attention ?? null;
  const showCancel = !!wf?.canCancel && phase !== 'cancelled' && phase !== 'delivered';

  const sortedRevisions = useMemo(
    () => [...revisions].sort((a, b) => (a.version ?? 0) - (b.version ?? 0) || a.createdAt - b.createdAt),
    [revisions],
  );
  const revisionViews = useMemo(
    () => sortedRevisions.map((r, i) => ({ revision: r, changes: diffRevisions(i > 0 ? sortedRevisions[i - 1] : null, r) })),
    [sortedRevisions],
  );

  const latestReview = reviewArtifacts.length > 0 ? [...reviewArtifacts].sort((a, b) => b.createdAt - a.createdAt)[0] : null;
  const latestReviewPassed = latestReview ? reviewPassed(latestReview) : null;
  const latestReviewParts = latestReview ? splitReviewContent(latestReview.content) : null;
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

  const stageIndex = PHASE_ORDER.indexOf(phase === 'cancelled' ? 'clarifying' : phase);

  const planCard = (
    <div className="task-card task-plan-card">
      <div className="task-card-head">
        <div className="task-card-title">
          <ListChecks size={16} />
          <h2>执行计划</h2>
          {plan && <span className="task-plan-ver">v{plan.version ?? 1}</span>}
          {plan && plan.pauseKind === 'plan_review' && <Badge variant="warn">待你确认</Badge>}
          {plan && running && plan.status === 'planning' && !plan.pauseKind && (
            <Badge variant="accent">
              <Loader2 size={11} className="spin" /> 生成中
            </Badge>
          )}
          {plan && plan.approvedAt && plan.pauseKind !== 'plan_review' && (
            <Badge variant="success">
              <Check size={11} /> 已批准
            </Badge>
          )}
        </div>
        {revisions.length > 0 && (
          <button type="button" className="task-link" onClick={() => setShowRevisions((v) => !v)}>
            {showRevisions ? '收起版本历史' : `版本历史 (${revisions.length})`}
          </button>
        )}
      </div>

      {!plan && (
        <div className="task-placeholder">
          <Sparkles size={16} />
          <div>
            <strong>还没有执行计划</strong>
            <p>先把需求聊清楚，然后点击「开始开发」。主控会把需求拆成可检查的步骤；计划生成后会先停下来等你确认，不会直接改代码。</p>
          </div>
        </div>
      )}

      {plan && plan.pauseKind === 'plan_review' && draft && (
        <div className="task-plan-editor">
          <p className="task-plan-note">
            <ShieldCheck size={14} /> 计划还没有执行。你可以直接批准、修改步骤，或让主控重写；批准前不会写任何代码。
          </p>
          <label className="task-field">
            <span>计划摘要</span>
            <textarea
              className="task-textarea"
              rows={2}
              value={draft.summary}
              onChange={(e) => {
                setDraft({ ...draft, summary: e.target.value });
                setDraftDirty(true);
              }}
            />
          </label>
          <div className="task-draft-steps">
            {draft.steps.map((s, i) => (
              <div className="task-draft-step" key={s.id ?? `new-${i}`}>
                <div className="task-draft-step-head">
                  <span className="task-step-no">{i + 1}</span>
                  <span className="task-draft-step-title">步骤 {i + 1}</span>
                  <div className="task-draft-step-tools">
                    <button type="button" className="task-icon-btn" title="上移" disabled={i === 0} onClick={() => moveStep(i, -1)}>
                      <ChevronDown size={14} style={{ transform: 'rotate(180deg)' }} />
                    </button>
                    <button
                      type="button"
                      className="task-icon-btn"
                      title="下移"
                      disabled={i === draft.steps.length - 1}
                      onClick={() => moveStep(i, 1)}
                    >
                      <ChevronDown size={14} />
                    </button>
                    <button
                      type="button"
                      className="task-icon-btn danger"
                      title="删除步骤"
                      disabled={draft.steps.length <= 1}
                      onClick={() => removeStep(i)}
                    >
                      <Trash2 size={13} />
                    </button>
                  </div>
                </div>
                <input
                  className="task-input"
                  value={s.title}
                  aria-label={`步骤 ${i + 1} 标题`}
                  placeholder="步骤标题"
                  onChange={(e) => updateDraftStep(i, { title: e.target.value })}
                />
                <div className="task-draft-grid">
                  <label className="task-field">
                    <span>为了什么 / 改什么（说明）</span>
                    <textarea
                      className="task-textarea"
                      rows={2}
                      value={s.description}
                      placeholder="给用户和评审看的变更说明"
                      onChange={(e) => updateDraftStep(i, { description: e.target.value })}
                    />
                  </label>
                  <label className="task-field">
                    <span>执行说明（主控照此执行）</span>
                    <textarea
                      className="task-textarea"
                      rows={3}
                      value={s.instruction}
                      placeholder="具体要做什么、做到什么程度"
                      onChange={(e) => updateDraftStep(i, { instruction: e.target.value })}
                    />
                  </label>
                </div>
                <div className="task-draft-grid">
                  <label className="task-field">
                    <span>负责 Agent</span>
                    <select className="task-input" value={s.agentId} onChange={(e) => updateDraftStep(i, { agentId: e.target.value })}>
                      {!agents.some((a) => a.id === s.agentId) && <option value={s.agentId}>{s.agentId}</option>}
                      {agents.map((a) => (
                        <option key={a.id} value={a.id}>
                          {a.name}
                          {a.enabled === false ? '（未启用）' : ''}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="task-field">
                    <span>验收标准（每行一条）</span>
                    <textarea
                      className="task-textarea"
                      rows={2}
                      value={s.acceptanceText}
                      placeholder={'例如：页面可打开\n现有测试全部通过'}
                      onChange={(e) => updateDraftStep(i, { acceptanceText: e.target.value })}
                    />
                  </label>
                  <label className="task-field task-field-full">
                    <span>本步骤模型（可选）</span>
                    <select
                      className="task-input"
                      aria-label={`步骤 ${i + 1} 使用的模型`}
                      value={stepModelValue(s.modelConfigId, s.modelId)}
                      onChange={(e) => updateDraftStep(i, parseStepModelValue(e.target.value))}
                    >
                      <option value="">继承：使用该步骤 Agent 的绑定模型（未绑定则全局默认）</option>
                      {s.modelConfigId &&
                        s.modelId &&
                        !providerList.some(
                          (p) =>
                            p.id === s.modelConfigId &&
                            providerModels(p).some((m) => m.id === s.modelId),
                        ) && (
                          <option value={stepModelValue(s.modelConfigId, s.modelId)}>
                            {s.modelConfigId} / {s.modelId}（当前设置）
                          </option>
                        )}
                      {providerList.map((p) => {
                        const models = providerModels(p);
                        if (models.length === 0) return null;
                        return (
                          <optgroup
                            key={p.id}
                            label={`${p.name}${p.requiresApiKey && !p.hasApiKey ? '（未配置 API Key）' : ''}`}
                          >
                            {models.map((m) => (
                              <option key={m.id} value={stepModelValue(p.id, m.id)}>
                                {m.name && m.name !== m.id ? `${m.name} · ${m.id}` : m.id}
                              </option>
                            ))}
                          </optgroup>
                        );
                      })}
                    </select>
                    <small className="task-field-hint">
                      只影响本步骤及其只读委派；不选则回退到 Agent 绑定模型，再回退到全局默认模型。不同难度和成本的步骤可以混用不同模型。
                    </small>
                  </label>
                </div>
              </div>
            ))}
          </div>
          <div className="task-plan-actions">
            <Button variant="ghost" size="sm" icon={<Plus size={13} />} onClick={addStep}>
              添加步骤
            </Button>
            <span className="task-grow" />
            <Button variant="secondary" size="sm" disabled={!draftDirty || busy !== null} onClick={() => void savePlanEdits(false)}>
              保存修改
            </Button>
            <Button
              variant="secondary"
              size="sm"
              icon={<RefreshCw size={13} />}
              disabled={busy !== null}
              onClick={() => {
                setReplyMode('rewrite');
                setNote('');
              }}
            >
              让主控重写
            </Button>
            <Button variant="primary" size="sm" icon={<Play size={13} />} disabled={busy !== null} onClick={() => void approve()}>
              批准并开始执行
            </Button>
          </div>
        </div>
      )}

      {plan && plan.pauseKind !== 'plan_review' && (
        <div className="task-plan-readonly">
          {plan.status === 'planning' && steps.length === 0 && !plan.error ? (
            <div className="task-placeholder">
              <Loader2 size={16} className="spin" />
              <div>
                <strong>主控正在编写执行计划…</strong>
                <p>写好之后会停下来请你确认；这期间可以继续在下方补充需求。</p>
              </div>
            </div>
          ) : (
            (plan.summary || steps.length > 0) && <p className="task-plan-summary">{plan.summary || '（暂无摘要）'}</p>
          )}
          {steps.length > 0 && (
            <>
              <div className="task-plan-bar" role="group" aria-label="计划执行状态">
                <div className="task-plan-bar-row">
                  <div className={cx('task-plan-clock-wrap', planTiming.active && 'is-live')}>
                    <span className="task-plan-bar-kicker">
                      <Clock size={12} /> 计划耗时
                    </span>
                    <span className={cx('task-plan-clock', planTiming.active && 'is-live')}>
                      {planTiming.active && <i className="task-plan-clock-dot" aria-hidden="true" />}
                      {planTiming.label}
                    </span>
                    <span className="task-plan-clock-state">
                      {planTiming.active ? '执行中 · 每秒更新' : planTiming.started ? '已定格' : '尚未开始'}
                    </span>
                  </div>
                  <div className="task-plan-bar-stats">
                    <span className="task-plan-stat">
                      <b>{completedSteps}</b>/{steps.length} 已完成
                    </span>
                    {failedStepCount > 0 && (
                      <span className="task-plan-stat is-danger">
                        <b>{failedStepCount}</b> 失败
                      </span>
                    )}
                    {hasRunningStep && (
                      <span className="task-plan-stat">
                        <b>{steps.filter((s) => s.status === 'running').length}</b> 执行中
                      </span>
                    )}
                  </div>
                </div>
                <div
                  className={cx('task-plan-progress', completedSteps === steps.length && 'is-complete')}
                  role="progressbar"
                  aria-valuemin={0}
                  aria-valuemax={steps.length}
                  aria-valuenow={completedSteps}
                  aria-label="步骤完成进度"
                >
                  {completedSteps > 0 && (
                    <span className="task-plan-progress-done" style={{ width: `${(completedSteps / steps.length) * 100}%` }} />
                  )}
                  {failedStepCount > 0 && (
                    <span className="task-plan-progress-failed" style={{ width: `${(failedStepCount / steps.length) * 100}%` }} />
                  )}
                </div>
                {((planExtras.autoReworkCount != null && planExtras.autoReworkCount > 0) || planExtras.degraded) && (
                  <div className="task-plan-flags">
                    {planExtras.autoReworkCount != null && planExtras.autoReworkCount > 0 && (
                      <span
                        className="task-plan-flag is-rework"
                        title={`验证未通过后已自动返工 ${planExtras.autoReworkCount} 次，最多 ${planExtras.maxAutoRework} 次`}
                      >
                        <History size={11} /> 自动返工 {planExtras.autoReworkCount}/{planExtras.maxAutoRework}
                      </span>
                    )}
                    {planExtras.degraded && (
                      <span className="task-plan-flag is-degraded" title="验证未完全通过，按降级策略放行；建议人工复核验证结论">
                        <ShieldCheck size={11} /> 降级验证通过
                      </span>
                    )}
                  </div>
                )}
                {planExtras.feedback && (
                  <details className="task-plan-feedback">
                    <summary className="task-plan-feedback-summary">
                      <span className="task-plan-feedback-label">
                        <AlertTriangle size={12} /> 上次验证反馈
                      </span>
                      <span className="task-plan-feedback-peek">
                        {planExtras.feedback.replace(/\s+/g, ' ').slice(0, 140)}
                      </span>
                      <ChevronDown size={13} className="task-plan-feedback-chev" />
                    </summary>
                    <p className="task-plan-feedback-body">{planExtras.feedback}</p>
                  </details>
                )}
              </div>
              <PlanFlowGraph
                steps={steps}
                agents={agents}
                runs={wf?.runs}
                now={nowTick}
                activeStepId={activeStepId}
                selectedStepId={selectedStepId}
                onSelectStep={setSelectedStepId}
              />
              <ol className="task-step-list">
                {steps.map((s) => {
                  const stepRun = findStepRun(s, wf?.runs);
                  const ag = resolveStepAgent(s.agentId, agents, stepRun?.agentId);
                  const deps = (s.dependsOn ?? [])
                    .map((depId) => steps.find((x) => x.id === depId))
                    .filter((d): d is PlanStep => !!d);
                  return (
                    <li key={s.id} className={cx('task-step', `is-${s.status}`, s.id === selectedStepId && 'is-selected')}>
                      <span className="task-step-badge">{stepIcon(s.status)}</span>
                      <div className="task-step-body">
                        <button
                          type="button"
                          className="task-step-head"
                          onClick={() => setSelectedStepId(s.id)}
                          aria-label={`查看步骤 ${s.seq}「${s.title}」的执行详情`}
                        >
                          <strong className="task-step-title">{s.title || '（未命名步骤）'}</strong>
                          {s.attempts > 1 && <span className="task-step-attempt">第 {s.attempts} 次尝试</span>}
                          <span className="task-step-side">
                            <span className="task-step-time" title={s.status === 'running' ? '步骤耗时（实时）' : '步骤耗时'}>
                              <Clock size={11} /> {stepTimeLabel(s, nowTick)}
                            </span>
                            <ChevronRight size={15} className="task-step-chevron" />
                          </span>
                        </button>
                        <div className="task-step-meta">
                          <span>{statusLabel(s.status)}</span>
                          <span
                            className="task-step-agent"
                            title={`${ag.name}${ag.roleLabel && ag.roleLabel !== ag.name ? ` · ${ag.roleLabel}` : ''}${ag.isDynamic ? '（本任务动态专家）' : ''}`}
                          >
                            <i className="task-agent-dot" style={{ background: ag.color }} aria-hidden="true" />
                            {ag.name}
                          </span>
                          {(ag.isDynamic || (ag.isBuiltin && ag.name !== '总控')) && (
                            <span className={cx('task-agent-role', ag.isDynamic && 'is-dynamic')}>{ag.roleLabel}</span>
                          )}
                        </div>
                        {deps.length > 0 && (
                          <div className="task-step-deps-line">
                            <span>依赖</span>
                            {deps.map((dep) => (
                              <button
                                key={dep.id}
                                type="button"
                                className="task-step-dep-chip"
                                onClick={() => setSelectedStepId(dep.id)}
                                title={`查看前置步骤：${dep.title}`}
                              >
                                {dep.seq}. {dep.title}
                              </button>
                            ))}
                          </div>
                        )}
                        <div className={cx('task-step-model', s.modelConfigId && s.modelId && 'is-override')}>
                          <Sparkles size={12} />
                          <span>
                            生效模型：<strong>{effectiveStepModel(s).label}</strong>
                          </span>
                          <span className="task-step-model-source">{effectiveStepModel(s).source}</span>
                        </div>
                        {wf?.stepUsage?.[s.id] && (
                          <div className="task-step-usage">
                            <Gauge size={12} />
                            <span>
                              本步骤用量：{wf.stepUsage[s.id].calls} 次调用 ·{' '}
                              {wf.stepUsage[s.id].totalTokens.toLocaleString('zh-CN')} tokens
                              {wf.stepUsage[s.id].costUsd > 0
                                ? ` · 估算 $${wf.stepUsage[s.id].costUsd.toFixed(4)}`
                                : ''}
                              {wf.stepUsage[s.id].unpricedCalls > 0
                                ? ` · ${wf.stepUsage[s.id].unpricedCalls} 次未定价`
                                : ''}
                            </span>
                          </div>
                        )}
                        {s.description && <p className="task-step-desc">{s.description}</p>}
                        {s.acceptance && s.acceptance.length > 0 && (
                          <ul className="task-step-accept">
                            {s.acceptance.map((a, i) => (
                              <li key={i}>{a}</li>
                            ))}
                          </ul>
                        )}
                        {s.error && (
                          <div className="task-inline-error">
                            <AlertTriangle size={13} /> {s.error}
                          </div>
                        )}
                        {s.status === 'completed' && s.output && (
                          <details className="task-step-output">
                            <summary>查看步骤产出</summary>
                            <pre>{s.output}</pre>
                          </details>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ol>
            </>
          )}
          {plan.error && (
            <div className="task-inline-error">
              <AlertTriangle size={13} /> {plan.error}
            </div>
          )}
        </div>
      )}

      {showRevisions && revisions.length > 0 && (
        <div className="task-revisions">
          <h3>计划版本历史</h3>
          {[...revisionViews].reverse().map(({ revision: r, changes }) => (
            <details key={r.id} className="task-revision">
              <summary>
                <span className="task-rev-ver">v{r.version}</span>
                <span className="task-rev-kind">
                  {r.kind === 'submitted'
                    ? '主控提交'
                    : r.kind === 'edited'
                      ? '你修改'
                      : r.kind === 'approved'
                        ? '已批准'
                        : '反馈快照'}
                </span>
                <span className="task-rev-time">{fmtTime(r.createdAt)}</span>
                <span className="task-rev-comment">{r.comment}</span>
              </summary>
              <div className="task-revision-body">
                <div className="task-rev-diff">
                  <strong>与上一版本相比</strong>
                  <ul>
                    {changes.map((c, i) => (
                      <li key={i} className={`task-rev-change is-${c.kind}`}>
                        {c.text}
                      </li>
                    ))}
                  </ul>
                </div>
                <p className="task-revision-summary">{r.summary}</p>
                {r.steps.map((s, i) => (
                  <div key={i} className="task-revision-step">
                    <strong>
                      {i + 1}. {s.title}
                    </strong>
                    <p>{s.instruction}</p>
                    {s.acceptance.length > 0 && (
                      <div className="task-revision-accept">
                        <span>验收标准</span>
                        <ul>
                          {s.acceptance.map((a, j) => (
                            <li key={j}>{a}</li>
                          ))}
                        </ul>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            </details>
          ))}
        </div>
      )}
    </div>
  );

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
              <span className={cx('task-phase-pill', phaseTone(phase))}>{TASK_PHASE_LABELS[phase]}</span>
            </div>
            <div className="task-meta">
              <span>
                <Sparkles size={12} /> 主控 {session?.agentName ?? agentName(wf?.runs.find((r) => r.kind === 'plan')?.agentId) ?? '—'}
              </span>
              <span title={session?.workspacePath}>
                <GitBranch size={12} /> {session?.branch ?? session?.workspaceName ?? '—'}
              </span>
              {elapsed !== null && (
                <span>
                  <Clock size={12} /> {ended ? `共 ${fmtDuration(elapsed)}` : `已进行 ${fmtDuration(elapsed)}`}
                </span>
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
            {phase === 'clarifying' && (
              <Button
                variant="primary"
                size="sm"
                icon={running ? <Loader2 size={13} className="spin" /> : <Play size={13} />}
                disabled={busy !== null || running}
                onClick={() => void act('start')}
              >
                开始开发
              </Button>
            )}
            {planAwaiting && (
              <Button variant="primary" size="sm" icon={<Play size={13} />} disabled={busy !== null} onClick={() => void approve()}>
                批准并开始执行
              </Button>
            )}
            {phase === 'awaiting_acceptance' && (
              <Button variant="primary" size="sm" icon={<Check size={14} />} disabled={busy !== null} onClick={() => void accept()}>
                接受交付
              </Button>
            )}
            {!running && (phase === 'developing' || phase === 'verifying') && wf?.canRetry && (
              <Button variant="primary" size="sm" icon={<RotateCcw size={13} />} disabled={busy !== null} onClick={() => void act('retry')}>
                重试
              </Button>
            )}
            {!running && (phase === 'developing' || phase === 'verifying') && !wf?.canRetry && wf?.canStart && (
              <Button variant="primary" size="sm" icon={<Play size={13} />} disabled={busy !== null} onClick={() => void act('start')}>
                继续执行
              </Button>
            )}
          </div>
        </div>

        <div className="task-phasebar" aria-label="任务进度">
          {PHASE_ORDER.map((p, i) => {
            const state = phase === 'cancelled' ? (i === 0 ? 'done' : 'todo') : i < stageIndex ? 'done' : i === stageIndex ? 'current' : 'todo';
            return (
              <div key={p} className={cx('task-phasebar-seg', `is-${state}`)}>
                <span className="task-phasebar-dot">{state === 'done' ? <Check size={11} /> : i + 1}</span>
                <span className="task-phasebar-label">{TASK_PHASE_LABELS[p]}</span>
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
              <span className="task-card-sub">工作区 → 任务 → 计划步骤 → 执行与评审，点击节点可跳转</span>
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
                  {TASK_PHASE_LABELS[phase]} · 主控 {session?.agentName ?? '—'}
                </small>
              </button>
            </div>
            <div className="task-rel-col">
              <div className="task-rel-label">
                计划 v{plan?.version ?? 1} · {steps.length} 个步骤
              </div>
              {steps.length === 0 && <div className="task-rel-empty">还没有计划步骤，先和主控把需求聊清楚。</div>}
              {steps.map((s) => {
                const relAgent = resolveStepAgent(s.agentId, agents, findStepRun(s, wf?.runs)?.agentId);
                return (
                  <button
                    key={s.id}
                    type="button"
                    className={cx('task-rel-node', `is-${s.status}`)}
                    onClick={() => setTab('overview')}
                    title="回到概览查看该步骤"
                  >
                    <span>
                      {s.seq}. {s.title}
                    </span>
                    <small>
                      {statusLabel(s.status)} · {relAgent.name}
                    </small>
                  </button>
                );
              })}
            </div>
            <div className="task-rel-col">
              <div className="task-rel-label">执行与独立评审 · {(wf?.runs ?? []).length} 次运行</div>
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
                      {r.kind === 'plan' ? '规划' : r.kind === 'review' ? '独立评审' : '执行'} ·{' '}
                      {agentName(r.agentId)}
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
              <span className="task-card-sub">执行每一步前/后自动留档；也可以手动保存当前工作区，随时一键恢复到那一刻</span>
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
          {running && <div className="task-ckpt-hint">AI 正在执行时不能手动保存或回滚；步骤前后的检查点会自动保存。</div>}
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
                      <span>
                        覆盖到第 {cp.completedThrough} 步
                      </span>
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
                    disabled={busy !== null || running || !wf?.steps?.length}
                    onClick={() => void rollbackCheckpoint(cp.id, cp.label)}
                    title="把工作区恢复到这个检查点，之后的步骤回到待执行"
                  >
                    回滚到此
                  </Button>
                </div>
              ))}
            {(wf?.checkpoints?.length ?? 0) === 0 && (
              <div className="task-ckpt-empty">
                还没有检查点。开始执行后每一步前后都会自动留档；也可以在 AI 空闲时手动保存当前工作区。
              </div>
            )}
          </div>
        </section>
      )}

      {attention && (
        <div className={cx('task-banner', attention.kind === 'approval' ? 'is-approval' : attention.kind === 'failure' ? 'is-danger' : 'is-wait')}>
          <AlertTriangle size={16} />
          <div>
            <strong>{attention.title}</strong>
            <p>{attention.detail}</p>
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
                  <h2 className="task-now-title">{nextActionText(phase, { planAwaiting, running, pauseKind: plan?.pauseKind })}</h2>
                </div>
                {running && waitingLong && !wf?.rateLimit && (
                  <span
                    className="task-stale-chip"
                    title={`最近一次动态：${lastActivityAt ? fmtTime(lastActivityAt) : '未知'}`}
                  >
                    <AlertTriangle size={13} /> 已 {Math.max(1, Math.floor((nowTick - lastActivityAt) / 60000))} 分钟无新动态
                  </span>
                )}
                {running && (!waitingLong || !!wf?.rateLimit) && (
                  <span className="task-running-chip">
                    <Loader2 size={13} className="spin" /> 进行中
                  </span>
                )}
              </div>
              {running && waitingLong && !wf?.rateLimit && (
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
              {plan && phase !== 'cancelled' && (steps.length > 0 || (plan.pauseReason && plan.status === 'paused' && plan.pauseKind !== 'plan_review')) && (
                <div className="task-progress">
                  {steps.length > 0 && (
                    <>
                      <div className="task-progress-label">
                        <span>{activeStepSeq ? `正在执行步骤 ${activeStepSeq}/${steps.length}` : `已完成 ${completedSteps}/${steps.length} 步`}</span>
                        <span>{steps.length ? Math.round((completedSteps / steps.length) * 100) : 0}%</span>
                      </div>
                      <div className="task-progress-track">
                        <div className="task-progress-fill" style={{ width: `${steps.length ? (completedSteps / steps.length) * 100 : 0}%` }} />
                      </div>
                    </>
                  )}
                  {plan.pauseReason && plan.status === 'paused' && plan.pauseKind !== 'plan_review' && (
                    <div className={cx('task-pause-reason', (plan.pauseKind === 'review_failed' || plan.pauseKind === 'review_error' || plan.pauseKind === 'step_failed' || plan.pauseKind === 'plan_failed' || plan.pauseKind === 'runtime_error' || plan.pauseKind === 'budget') && 'is-danger')}>
                      <strong>{pauseKindHint(plan.pauseKind)}</strong>
                      <p>{plan.pauseReason}</p>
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
                </div>
              )}

              {phase === 'awaiting_acceptance' && plan && (
                <div className={cx('task-accept-card', latestReview && !latestReviewPassed && 'is-warning')}>
                  <div className="task-accept-main">
                    <div className="task-accept-title">
                      <ShieldCheck size={16} /> AI 认为已经完成，等待你验收
                    </div>
                    <div className="task-accept-stats">
                      <div>
                        <span>步骤</span>
                        <strong>
                          {completedSteps}/{steps.length} 已完成
                        </strong>
                      </div>
                      <div>
                        <span>独立验证</span>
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
                      <div className={cx('task-accept-verdict', latestReviewPassed ? 'is-pass' : 'is-fail')}>
                        <strong>
                          {latestReviewPassed ? '验证通过' : '验证未通过'} · {fmtTime(latestReview.createdAt)}
                        </strong>
                        {latestReviewParts?.summary && <p>{latestReviewParts.summary}</p>}
                        {latestReviewParts && latestReviewParts.issues.length > 0 && (
                          <div className="task-accept-issues">
                            <span>{latestReviewPassed ? '验证者留下的提示' : '未解决的问题'}</span>
                            <ul>
                              {latestReviewParts.issues.slice(0, 5).map((issue, i) => (
                                <li key={i}>{issue}</li>
                              ))}
                            </ul>
                            {latestReviewParts.issues.length > 5 && (
                              <small>还有 {latestReviewParts.issues.length - 5} 条，见「验证」页完整结论。</small>
                            )}
                          </div>
                        )}
                        {latestReviewPassed && latestReviewParts?.issues.length === 0 && (
                          <p className="task-muted">验证者没有留下未解决的问题。请结合「改动」和「产出物」确认是否符合你的预期。</p>
                        )}
                      </div>
                    ) : (
                      <div className="task-accept-verdict is-warn">
                        <strong>未验证 · 没有独立评审记录</strong>
                        <p>这次交付前没有留下验证结论，请重点查看「改动」和「产出物」后再决定是否接受。</p>
                      </div>
                    )}
                    <p>接受交付后会标记为「已交付」；不接受可以继续修改或打回重做。</p>
                    <p className="task-accept-note">交付物保留在任务工作区（{session?.branch ?? '当前分支'}），不会自动提交或合并到主分支。</p>
                    <div className="task-accept-actions">
                      <Button variant="primary" icon={<Check size={14} />} disabled={busy !== null} onClick={() => void accept()}>
                        接受交付
                      </Button>
                      <Button variant="secondary" icon={<FileText size={14} />} onClick={() => setReportOpen(true)}>
                        查看验收单
                      </Button>
                      <Button
                        variant="secondary"
                        disabled={busy !== null}
                        onClick={() => {
                          setReplyMode('continue');
                          setNote('');
                        }}
                      >
                        继续修改
                      </Button>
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
                    {replyMode && (replyMode === 'continue' || replyMode === 'rework') && phase === 'awaiting_acceptance' && (
                      <div className="task-reply-box">
                        <textarea
                          className="task-textarea"
                          rows={3}
                          autoFocus
                          value={note}
                          placeholder={
                            replyMode === 'continue'
                              ? '还想继续改什么？主控会保留当前改动，重新规划并给出新计划等你确认。'
                              : '为什么不接受？写清问题，主控会带着反馈重新规划。'
                          }
                          onChange={(e) => setNote(e.target.value)}
                        />
                        <div className="task-reply-actions">
                          <Button variant="primary" size="sm" disabled={busy !== null} onClick={() => void submitReply()}>
                            {replyMode === 'continue' ? '提交并重新规划' : '打回重做'}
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
                  </div>
                </div>
              )}

              {phase === 'delivered' && (
                <div className="task-delivered-card">
                  <div className="task-delivered-title">
                    <Check size={16} /> 已验收交付
                  </div>
                  <p>
                    你在 {fmtTime(wf?.acceptedAt ?? null)} 接受了这次交付。变更仍在任务工作区，需要时可在对话页的上下文面板手动提交或合并。
                  </p>
                  <div className="task-delivered-actions">
                    <Button variant="secondary" size="sm" icon={<FileText size={13} />} onClick={() => setReportOpen(true)}>
                      查看验收单 / 分享
                    </Button>
                  </div>
                </div>
              )}

              {phase !== 'clarifying' && <ReceiptPanel taskId={taskId} phase={phase} />}

              {phase === 'clarifying' && replyMode === null && (
                <div className="task-clarify-hint">
                  <MessageSquare size={15} />
                  <div>
                    <strong>先聊清需求，再开始开发</strong>
                    <p>在下方和主控确认目标、范围与验收标准；准备好后点击右上角「开始开发」，主控才会拆计划。你也可以直接点「开始开发」，让主控根据当前对话整理需求与计划。</p>
                  </div>
                </div>
              )}
            </section>

            {/* 计划待确认时的重写输入 */}
            {replyMode === 'rewrite' && planAwaiting && (
              <section className="task-card">
                <div className="task-card-head">
                  <div className="task-card-title">
                    <RotateCcw size={15} />
                    <h2>让主控重写计划</h2>
                  </div>
                </div>
                <p className="task-plan-note">当前计划会保留在版本历史中。可以写清你希望怎么改，留空则由主控按对话重新判断。</p>
                <textarea
                  className="task-textarea"
                  rows={3}
                  autoFocus
                  value={note}
                  placeholder="例如：不要新增依赖；先写测试；步骤拆细一点……"
                  onChange={(e) => setNote(e.target.value)}
                />
                <div className="task-plan-actions">
                  <span className="task-grow" />
                  <Button variant="ghost" size="sm" onClick={() => setReplyMode(null)}>
                    取消
                  </Button>
                  <Button variant="primary" size="sm" icon={<RefreshCw size={13} />} disabled={busy !== null} onClick={() => void submitReply()}>
                    重写计划
                  </Button>
                </div>
              </section>
            )}

            {planCard}

            {/* 与主控对话 / 补充说明 */}
            <section className="task-card task-chat-card">
              <div className="task-card-head">
                <div className="task-card-title">
                  <MessageSquare size={16} />
                  <h2>与主控沟通</h2>
                  {phase === 'clarifying' && <Badge variant="accent">需求澄清</Badge>}
                </div>
                <span className="task-muted">{useInstruction ? '补充说明会在下一步开始前生效' : '对话会保留在本任务中'}</span>
              </div>
              <div className="task-chat-log">
                {messages.length === 0 && (
                  <div className="task-chat-empty">
                    <Sparkles size={15} /> 还没有对话。描述你想做的东西，主控会先和你确认需求。
                  </div>
                )}
                {messages.map((m) => {
                  if (m.role === 'error') {
                    return (
                      <div key={m.id} className="task-msg is-error">
                        <AlertTriangle size={13} /> <div>{m.content}</div>
                      </div>
                    );
                  }
                  return (
                    <div key={m.id} className={cx('task-msg', m.role === 'user' ? 'is-user' : 'is-agent')}>
                      <div className="task-msg-role">{m.role === 'user' ? '你' : session?.agentName ?? '主控'}</div>
                      <div className="task-msg-body">
                        {m.content ? <div className="task-msg-text">{m.content}</div> : null}
                        {m.toolCalls && m.toolCalls.length > 0 && (
                          <div className="task-msg-tools">
                            {m.toolCalls.map((tc) => (
                              <span key={tc.id} className={cx('task-tool-chip', tc.success === false && 'is-fail')} title={tc.result ?? tc.arguments}>
                                {tc.success === false ? <X size={11} /> : tc.success ? <Check size={11} /> : <Loader2 size={11} />}
                                {tc.name}
                              </span>
                            ))}
                          </div>
                        )}
                        {m.stopped ? <div className="task-msg-meta">已停止生成</div> : null}
                      </div>
                    </div>
                  );
                })}
                {session?.running && (
                  <div className="task-msg is-agent is-pending">
                    <div className="task-msg-role">{session.agentName || '主控'}</div>
                    <div className="task-msg-body">
                      <span className="task-typing">
                        <Loader2 size={13} className="spin" /> 正在处理…
                      </span>
                    </div>
                  </div>
                )}
              </div>
              <div className="task-composer">
                <textarea
                  className="task-textarea"
                  rows={2}
                  value={chatText}
                  placeholder={
                    useInstruction
                      ? '补充一条要求（例如：不要改某个文件、优先修复某问题），主控下一步开始前会看到…'
                      : phase === 'clarifying'
                        ? '描述需求，或回答主控的澄清问题…（Enter 发送，Shift+Enter 换行）'
                        : '继续和主控沟通…'
                  }
                  onChange={(e) => setChatText(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                      e.preventDefault();
                      void sendChat();
                    }
                  }}
                />
                <Button variant="primary" size="sm" icon={<Send size={13} />} disabled={busy !== null || !chatText.trim()} onClick={() => void sendChat()}>
                  {useInstruction ? '添加补充说明' : '发送'}
                </Button>
              </div>
            </section>
          </div>

          <aside className="task-col-side">
            <section className="task-card task-side-card">
              <h3>任务信息</h3>
              <dl className="task-facts">
                <div>
                  <dt>当前阶段</dt>
                  <dd>
                    <span className={cx('task-phase-pill is-small', phaseTone(phase))}>{TASK_PHASE_LABELS[phase]}</span>
                  </dd>
                </div>
                <div>
                  <dt>主控 Agent</dt>
                  <dd>{session?.agentName ?? '—'}</dd>
                </div>
                <div>
                  <dt>工作区</dt>
                  <dd title={session?.workspacePath}>{session?.workspaceName ?? '—'}</dd>
                </div>
                <div>
                  <dt>分支</dt>
                  <dd className="mono">{session?.branch ?? '直接目录（未隔离）'}</dd>
                </div>
                <div>
                  <dt>创建时间</dt>
                  <dd>{fmtTime(startTime?.created ?? session?.createdAt ?? null)}</dd>
                </div>
                <div>
                  <dt>最近活动</dt>
                  <dd>{fmtTime(session?.lastMessageAt ?? events[events.length - 1]?.startedAt ?? null)}</dd>
                </div>
                <div>
                  <dt>计划版本</dt>
                  <dd>{plan ? `v${plan.version ?? 1}` : '—'}</dd>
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
            </section>

            <section className="task-card task-side-card task-budget-card">
              <div className="task-side-head">
                <h3>
                  <Gauge size={15} /> 任务预算
                </h3>
                {!editingBudget && budget && (
                  <button type="button" className="task-link" disabled={busy !== null || budgetSaving} onClick={openBudgetEdit}>
                    {budget.configured ? '调整预算' : '设置预算'}
                  </button>
                )}
              </div>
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
                      <p>未设置上限，当前任务可自由消耗模型调用。</p>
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
                          : '预算已用尽。请调高预算后再开始下一步。'}
                      </div>
                    </div>
                  )}
                </>
              )}
            </section>

            <section className="task-card task-side-card">
              <div className="task-side-head">
                <h3>最近动态</h3>
                <button type="button" className="task-link" onClick={() => setTab('process')}>
                  查看全部
                </button>
              </div>
              <ul className="task-mini-feed">
                {[...events]
                  .slice(-6)
                  .reverse()
                  .map((ev) => (
                    <li key={ev.id} className={cx(`is-${ev.status}`)}>
                      <span className="task-feed-dot" />
                      <div>
                        <div className="task-feed-title">{ev.title}</div>
                        <div className="task-feed-meta">
                          {fmtTime(ev.endedAt ?? ev.startedAt)} · {ev.actorName}
                        </div>
                      </div>
                    </li>
                  ))}
                {events.length === 0 && <li className="task-muted">暂无动态</li>}
              </ul>
            </section>

            {showCancel && (
              <div className="task-danger-zone">
                <button
                  type="button"
                  className="task-cancel-link"
                  disabled={busy !== null}
                  onClick={() => {
                    if (window.confirm('取消这个任务？已完成的改动与历史记录会保留，但自动流程会停止。')) void act('cancel');
                  }}
                >
                  取消任务
                </button>
              </div>
            )}
          </aside>
        </div>
      )}

      {tab === 'process' && (
        <section className="task-card task-events-card">
          <div className="task-card-head">
            <div className="task-card-title">
              <ListChecks size={16} />
              <h2>任务过程</h2>
              <span className="task-muted">共 {events.length} 条事件：从需求、计划、执行到验证与你的一举一动</span>
            </div>
            {running && (
              <Badge variant="accent" dot>
                实时更新中
              </Badge>
            )}
          </div>
          {events.length === 0 && <div className="task-placeholder">还没有过程记录。开始开发后，每一步都会留痕。</div>}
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
                    <p>还没有检测到未提交的文件改动。所有改动只在本任务工作区，交付不会自动提交或合并。</p>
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
                            {diffLines.map((row, i) => {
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
                  任务执行中或等待确认计划时，批注作为补充说明交给 Agent；待验收或已交付时触发返工。发送失败或被拒绝时批注会保留。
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
            <span className="task-muted">验证者为只读评审：检查改动、运行测试并给出结论</span>
          </div>
          {reviewRuns.length === 0 && reviewArtifacts.length === 0 && (
            <div className="task-placeholder">
              <ShieldCheck size={16} />
              <div>
                <strong>还没有验证记录</strong>
                <p>主控完成计划步骤后，验证者会自动开始只读检查并给出通过/退回结论。</p>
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
            {reviewArtifactViews.map(({ artifact: a, body, grades }) => (
              <div key={a.id} className="task-verify-item">
                <div className="task-verify-head">
                  <strong>{a.title}</strong>
                  <span className="task-muted">{fmtTime(a.createdAt)}</span>
                </div>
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
              <span className="task-muted">共 {wf?.artifacts.length ?? 0} 项：计划、步骤产出与验证结论</span>
            </div>
          </div>
          {(wf?.artifacts.length ?? 0) === 0 && (
            <div className="task-placeholder">
              <FileText size={16} />
              <div>
                <strong>还没有产出物</strong>
                <p>计划、每个步骤的执行结果与验证结论都会收集在这里。</p>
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
                <pre>{readableMultiline(splitReviewGrades(a.content).body) || '（空）'}</pre>
                      </div>
                    )}
                  </li>
                );
              })}
          </ul>
        </section>
      )}
      {selectedStep && (
        <StepDetailDrawer
          step={selectedStep}
          steps={steps}
          agents={agents}
          runs={wf?.runs}
          plan={plan}
          usage={wf?.stepUsage?.[selectedStep.id] ?? null}
          now={nowTick}
          onClose={() => setSelectedStepId(null)}
          onSelectStep={setSelectedStepId}
        />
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
