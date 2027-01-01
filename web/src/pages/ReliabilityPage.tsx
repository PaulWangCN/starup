// 可靠性与 Trace：把任务运行、工具、等待、审批、回执与归因摊开成一条可复验的时间线。
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  Bot,
  CheckCircle2,
  ChevronDown,
  CircleDot,
  Database,
  Download,
  FolderGit2,
  Gauge,
  Info,
  Layers,
  ListTree,
  Loader2,
  Radar,
  RefreshCw,
  ShieldCheck,
  SquareKanban,
  Timer,
  Upload,
  Waypoints,
} from 'lucide-react';
import { api } from '../api';
import type {
  DeliveryReceiptStatus,
  OtelEndpointSource,
  OtelExporterStatus,
  ReliabilityOverview,
  ReliabilityTaskRow,
  TaskTrace,
  TraceFailure,
  TraceFailureKind,
  TraceOutcome,
  TraceSpan,
  TraceSpanKind,
  TraceSpanStatus,
} from '../types';
import { useInvalidate } from '../lib/events';
import { cx } from '../lib/cx';
import { Badge, Button, EmptyState, ErrorBanner, type BadgeVariant } from '../components/ui';
import { useToast } from '../components/ToastProvider';
import { firstLine, formatClock, formatDateTime, formatDuration, relativeTime } from '../lib/format';
import { PAUSE_KIND_TEXT } from '../lib/taskStatusText';
import { navigate } from '../router';
import '../styles/reliability.css';

const LIMITS = [20, 50, 100] as const;
const FAILURE_PREVIEW = 4;

// ---------- 中文映射（集中定义，避免把内部英文 kind 直接裸露给用户） ----------

const OUTCOME_LABEL: Record<TraceOutcome, string> = {
  delivered: '已完成',
  active: '进行中',
  paused: '已暂停',
  failed: '失败',
  idle: '待处理',
  unknown: '未知',
};

const OUTCOME_TONE: Record<TraceOutcome, BadgeVariant> = {
  delivered: 'success',
  active: 'accent',
  paused: 'warn',
  failed: 'danger',
  idle: 'neutral',
  unknown: 'neutral',
};

const FAILURE_LABEL: Record<TraceFailureKind, string> = {
  budget_exceeded: '超出运行预算',
  loop_detected: '重复调用熔断',
  rate_limited: '供应商限流',
  quota_exhausted: '额度或计费受限',
  approval_denied: '审批未通过',
  hook_blocked: 'Hooks 阻止',
  receipt_failed: '交付回执失败',
  tests_failed: '测试未通过',
  review_failed: '验证未通过',
  model_error: '模型调用失败',
  tool_error: '工具执行失败',
  interrupted: '运行被中断',
  unknown: '未知失败',
};

const FAILURE_HINT: Record<TraceFailureKind, string> = {
  budget_exceeded: '任务触及成本、Token 或时长上限后被安全暂停，已完成的产出仍然保留。',
  loop_detected: '同一工具以相同参数反复调用，被重复调用守卫拦截或熔断。',
  rate_limited: '供应商返回 429 限流，任务在等待冷却后仍未能恢复。',
  quota_exhausted: '供应商账户额度或计费受限，属于不可自动重试的永久限流。',
  approval_denied: '需要人工确认的工具动作被拒绝，或授权已失效。',
  hook_blocked: '工作区 Hooks 的 pre_tool_use 检查阻止了工具调用。',
  receipt_failed: '交付回执校验未通过，验收被阻断并进入返工。',
  tests_failed: '只读验证阶段运行的测试或检查未通过。',
  review_failed: '验证者没有通过本次交付，任务被暂停等待修复。',
  model_error: '模型请求失败、超时或响应协议异常。',
  tool_error: '内置工具、MCP 工具或命令执行返回错误。',
  interrupted: '服务重启或运行被中断，悬空运行被标记失败。',
  unknown: '未能归入已知类别的失败，请结合失败信号与时间线排查。',
};

const FAILURE_SOURCE_LABEL: Record<TraceFailure['source'], string> = {
  run: '运行',
  event: '事件',
  plan: '计划',
  receipt: '回执',
};

const SPAN_KIND_LABEL: Record<TraceSpanKind, string> = {
  run: '运行',
  model: '模型',
  tool: '工具',
  command: '命令',
  test: '测试',
  wait: '等待',
  approval: '审批',
  hook: 'Hooks',
  plan: '计划',
  step: '步骤',
  review: '验证',
  milestone: '里程碑',
  failure: '失败',
  pause: '暂停',
  event: '事件',
};

const SPAN_STATUS_LABEL: Record<TraceSpanStatus, string> = {
  ok: '正常',
  failed: '失败',
  waiting: '等待中',
  stopped: '已中止',
  info: '',
};

const PLAN_STATUS_LABEL: Record<string, string> = {
  idle: '未开始',
  planning: '规划中',
  executing: '执行中',
  review: '执行中',
  verifying: '执行中',
  paused: '已暂停',
  failed: '失败',
  completed: '已完成',
  cancelled: '已取消',
};

const TASK_STATUS_LABEL: Record<string, string> = {
  idle: '待开始',
  queued: '排队中',
  planning: '规划中',
  clarifying: '对话中',
  executing: '执行中',
  running: '执行中',
  in_progress: '执行中',
  developing: '执行中',
  review: '执行中',
  reviewing: '执行中',
  verifying: '执行中',
  paused: '已暂停',
  waiting: '等待中',
  waiting_approval: '等待审批',
  awaiting_acceptance: '待验收',
  // 历史阶段值 delivering / delivered 统一按「已完成」展示。
  delivering: '已完成',
  delivered: '已完成',
  completed: '已完成',
  done: '已完成',
  failed: '失败',
  cancelled: '已取消',
  canceled: '已取消',
  archived: '已归档',
};

const RECEIPT_LABEL: Record<DeliveryReceiptStatus, string> = {
  verified: '已通过',
  failed: '失败',
  inconclusive: '无法判定',
};

const RECEIPT_TONE: Record<DeliveryReceiptStatus, BadgeVariant> = {
  verified: 'success',
  failed: 'danger',
  inconclusive: 'warn',
};

function failureLabel(kind: string | null | undefined, fallback?: string): string {
  if (!kind) return fallback || '未知失败';
  return FAILURE_LABEL[kind as TraceFailureKind] ?? fallback ?? '未知失败';
}

function failureHint(kind: string | null | undefined): string | undefined {
  if (!kind) return undefined;
  return FAILURE_HINT[kind as TraceFailureKind];
}

function spanKindLabel(kind: string): string {
  return SPAN_KIND_LABEL[kind as TraceSpanKind] ?? '事件';
}

function taskStatusLabel(status: string | null | undefined): string {
  if (!status) return '未知';
  return TASK_STATUS_LABEL[status] ?? '其他状态';
}

function planStatusLabel(status: string | null | undefined): string {
  if (!status) return '未生成';
  return PLAN_STATUS_LABEL[status] ?? '未知状态';
}

function receiptLabel(status: DeliveryReceiptStatus | null | undefined): string {
  if (!status) return '未生成';
  return RECEIPT_LABEL[status] ?? '未知';
}

function receiptTone(status: DeliveryReceiptStatus | null | undefined): BadgeVariant {
  if (!status) return 'outline';
  return RECEIPT_TONE[status] ?? 'neutral';
}

function pauseKindMeta(kind: string | null | undefined): { label: string; hint: string } | null {
  if (!kind) return null;
  const table = PAUSE_KIND_TEXT as unknown as Record<string, { label: string; hint: string }>;
  return table[kind] ?? null;
}

/** 时间线圆点语义分组：run 墨色实点 / model 空心 / tool 方形 / wait 琥珀 / approval 描边 / failure 红 / milestone 绿。 */
function spanTone(span: TraceSpan): string {
  if (span.status === 'failed') return 'failure';
  if (span.status === 'waiting') return 'wait';
  switch (span.kind) {
    case 'run':
      return 'run';
    case 'model':
      return 'model';
    case 'tool':
    case 'command':
    case 'hook':
      return 'tool';
    case 'test':
    case 'review':
      return 'test';
    case 'wait':
      return 'wait';
    case 'approval':
      return 'approval';
    case 'milestone':
      return 'milestone';
    case 'failure':
      return 'failure';
    case 'pause':
      return 'pause';
    case 'plan':
    case 'step':
      return 'step';
    default:
      return 'event';
  }
}

// ---------- 格式化辅助 ----------

function errorMessage(e: unknown): string {
  if (e instanceof Error) return e.message || '请求失败';
  const text = typeof e === 'string' ? e : '';
  return text || '请求失败';
}

function fmtCount(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return '0';
  const abs = Math.abs(n);
  if (abs >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (abs >= 10_000) return `${(n / 1_000).toFixed(1)}K`;
  return Math.round(n).toLocaleString('en-US');
}

function fmtPercent(rate: number | null | undefined, digits = 1): string {
  if (rate == null || !Number.isFinite(rate)) return '—';
  const pct = rate * 100;
  if (pct > 0 && pct < 0.1) return '<0.1%';
  return `${pct.toFixed(digits)}%`;
}

function fmtMoney(usd: number | null | undefined): string {
  if (usd == null || !Number.isFinite(usd) || usd === 0) return '$0.00';
  const abs = Math.abs(usd);
  if (abs >= 0.01) return `$${usd.toFixed(2)}`;
  if (abs >= 0.0001) return `$${usd.toFixed(4)}`;
  return `$${usd.toFixed(5)}`;
}

/** 等待时长：0s / 1.2s / 45s / 2m 10s / 1h 05m。 */
function fmtWait(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms) || ms <= 0) return '0s';
  const totalSec = ms / 1000;
  if (totalSec < 1) return '<1s';
  if (totalSec < 10) return `${totalSec.toFixed(1)}s`;
  const rounded = Math.floor(totalSec);
  if (rounded < 60) return `${rounded}s`;
  const m = Math.floor(rounded / 60);
  const s = rounded % 60;
  if (m < 60) return s > 0 ? `${m}m ${s}s` : `${m}m`;
  const h = Math.floor(m / 60);
  const mm = m % 60;
  return mm > 0 ? `${h}h ${mm}m` : `${h}h`;
}

function fmtOffset(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0s';
  const totalSec = ms / 1000;
  if (totalSec < 1) return `+${Math.round(ms)}ms`;
  if (totalSec < 60) return `+${totalSec < 10 ? totalSec.toFixed(1) : Math.round(totalSec)}s`;
  const m = Math.floor(totalSec / 60);
  const s = Math.floor(totalSec % 60);
  if (m < 60) return `+${m}m${s ? ` ${s}s` : ''}`;
  const h = Math.floor(m / 60);
  return `+${h}h ${m % 60}m`;
}

function formatShortDateTime(ts: number | null | undefined): string {
  if (ts == null || !Number.isFinite(ts)) return '—';
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function shortId(id: string | null | undefined, len = 8): string {
  if (!id) return '—';
  return id.length > len ? `${id.slice(0, len)}…` : id;
}

function sanitizeFileName(name: string): string {
  return name.replace(/[\\/:*?"<>|\s]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80) || 'task';
}

function traceDurationMs(trace: TaskTrace): number | null {
  if (trace.durationMs != null && Number.isFinite(trace.durationMs)) return trace.durationMs;
  if (trace.startedAt != null && trace.endedAt != null) return Math.max(0, trace.endedAt - trace.startedAt);
  return null;
}

function traceCacheRate(trace: TaskTrace): number | null {
  const s = trace.stats;
  if (s.promptTokens > 0) return s.cachedTokens / s.promptTokens;
  return s.cacheHitRate ?? null;
}

// ---------- OTLP 导出辅助 ----------

/** Collector 地址来自哪个环境变量（只用于文案，不回显完整 URL 或请求头）。 */
function otelSourceEnv(source: OtelEndpointSource | null | undefined): string {
  return source === 'traces' ? 'OTEL_EXPORTER_OTLP_TRACES_ENDPOINT' : 'OTEL_EXPORTER_OTLP_ENDPOINT';
}

/** 当前任务最近一次推送的本地回看信息（仅展示，不持久化）。 */
interface OtlpPushNotice {
  taskId: string;
  tone: 'success' | 'warn' | 'danger';
  text: string;
  at: number;
}

/** HH:mm，用于推送结果的小状态行（完整时间在 title 中）。 */
function formatHm(ts: number): string {
  return formatClock(ts).slice(0, 5);
}

export function ReliabilityPage({ embedded = false }: { embedded?: boolean } = {}) {
  const toast = useToast();
  const [limit, setLimit] = useState<number>(50);
  const [overview, setOverview] = useState<ReliabilityOverview | null>(null);
  const [overviewLoading, setOverviewLoading] = useState(true);
  const [overviewRefreshing, setOverviewRefreshing] = useState(false);
  const [overviewError, setOverviewError] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [trace, setTrace] = useState<TaskTrace | null>(null);
  const [traceLoading, setTraceLoading] = useState(false);
  const [traceError, setTraceError] = useState<string | null>(null);
  const [showAllFailures, setShowAllFailures] = useState(false);
  const [expandedSpans, setExpandedSpans] = useState<Set<string>>(() => new Set());
  // OTLP：配置状态只读一次（环境变量，重启才生效）；导出/推送各自独立防重入
  const [otelStatus, setOtelStatus] = useState<OtelExporterStatus | null>(null);
  const [otelStatusLoading, setOtelStatusLoading] = useState(true);
  const [otlpExporting, setOtlpExporting] = useState(false);
  const [otlpPushing, setOtlpPushing] = useState(false);
  const [lastPush, setLastPush] = useState<OtlpPushNotice | null>(null);

  const timelineRef = useRef<HTMLOListElement | null>(null);
  const overviewReqRef = useRef(0);
  const overviewPendingRef = useRef(false);
  const traceReqRef = useRef(0);
  const otlpBusyRef = useRef(false);
  const limitRef = useRef(50);
  const selectedIdRef = useRef<string | null>(null);
  const overviewRef = useRef<ReliabilityOverview | null>(null);
  overviewRef.current = overview;
  selectedIdRef.current = selectedId;
  limitRef.current = limit;

  // ---------- Trace ----------
  const loadTrace = useCallback(async (taskId: string) => {
    const seq = ++traceReqRef.current;
    setTraceLoading(true);
    setTraceError(null);
    try {
      const res = await api.getTaskTrace(taskId);
      if (seq !== traceReqRef.current) return;
      if (selectedIdRef.current !== taskId) return;
      setTrace(res);
    } catch (e) {
      if (seq !== traceReqRef.current) return;
      if (selectedIdRef.current !== taskId) return;
      setTraceError(errorMessage(e));
    } finally {
      if (seq === traceReqRef.current) setTraceLoading(false);
    }
  }, []);

  const selectTask = useCallback(
    (taskId: string) => {
      if (!taskId || selectedIdRef.current === taskId) return;
      // 立刻更新 ref，让旧 Trace 的晚到响应被丢弃
      selectedIdRef.current = taskId;
      setSelectedId(taskId);
      setTraceError(null);
      void loadTrace(taskId);
    },
    [loadTrace],
  );

  // ---------- 概览 ----------
  type LoadMode = 'initial' | 'busy' | 'manual' | 'silent';

  const loadOverview = useCallback(
    async (nextLimit: number, mode: LoadMode, notify = false) => {
      if (mode === 'silent' && overviewPendingRef.current) return;
      const seq = ++overviewReqRef.current;
      overviewPendingRef.current = true;
      const hasData = overviewRef.current !== null;
      const showBusy = !hasData && (mode === 'initial' || mode === 'busy' || mode === 'manual');
      const showRefreshing = hasData && (mode === 'manual' || mode === 'busy');
      if (showBusy) setOverviewLoading(true);
      if (showRefreshing) setOverviewRefreshing(true);
      if (mode !== 'silent') setOverviewError(null);
      try {
        const res = await api.getReliabilityOverview(nextLimit);
        if (seq !== overviewReqRef.current) return;
        if (nextLimit !== limitRef.current) return;
        setOverview(res);
        setOverviewError(null);
        const prevId = selectedIdRef.current;
        const keep = prevId && res.tasks.some((item) => item.taskId === prevId) ? prevId : null;
        if (keep) {
          // 保留当前选中；手动/窗口切换/静默刷新都顺带刷新 Trace
          void loadTrace(keep);
          return;
        }
        if (res.tasks.length === 0) {
          ++traceReqRef.current;
          selectedIdRef.current = null;
          setSelectedId(null);
          setTrace(null);
          setTraceError(null);
          setTraceLoading(false);
          return;
        }
        const first = res.tasks[0].taskId;
        selectedIdRef.current = first;
        setSelectedId(first);
        setTraceError(null);
        void loadTrace(first);
      } catch (e) {
        if (seq !== overviewReqRef.current) return;
        if (mode === 'silent') return;
        const message = errorMessage(e);
        if (notify) toast.error(`刷新失败：${message}`);
        setOverviewError(message);
      } finally {
        if (seq === overviewReqRef.current) {
          overviewPendingRef.current = false;
          setOverviewLoading(false);
          if (mode !== 'silent') setOverviewRefreshing(false);
        }
      }
    },
    [loadTrace, toast],
  );

  useEffect(() => {
    void loadOverview(limitRef.current, 'initial');
  }, [loadOverview]);

  // OTel 配置状态：首次挂载读取一次，与概览加载互不阻塞；失败静默降级为未知（仍可导出 OTLP JSON）
  useEffect(() => {
    let cancelled = false;
    setOtelStatusLoading(true);
    api
      .getOtelExporterStatus()
      .then((res) => {
        if (cancelled) return;
        setOtelStatus(res);
      })
      .catch(() => {
        if (cancelled) return;
        setOtelStatus(null);
      })
      .finally(() => {
        if (!cancelled) setOtelStatusLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // 任务、会话、审批等事实变化时静默刷新（useInvalidate 内部已防抖，不轮询）
  useInvalidate(['tasks', 'sessions', 'inbox', 'approvals'], () => {
    void loadOverview(limitRef.current, 'silent');
  });

  const chooseLimit = useCallback(
    (next: number) => {
      if (next === limitRef.current) return;
      limitRef.current = next;
      setLimit(next);
      setShowAllFailures(false);
      void loadOverview(next, overviewRef.current ? 'busy' : 'initial');
    },
    [loadOverview],
  );

  const handleRefresh = useCallback(() => {
    void loadOverview(limitRef.current, overviewRef.current ? 'manual' : 'initial', true);
  }, [loadOverview]);

  const handleExport = useCallback(() => {
    const payload = trace ?? overview;
    if (!payload) return;
    const name = trace ? `starup-trace-${sanitizeFileName(trace.taskId)}.json` : 'starup-trace-overview.json';
    try {
      const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = name;
      link.style.display = 'none';
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      toast.success(`已导出 ${name}`);
    } catch {
      toast.error('导出失败：无法生成 JSON 文件');
    }
  }, [overview, toast, trace]);

  const handleOtlpExport = useCallback(async () => {
    if (!trace || otlpBusyRef.current) return;
    const taskId = trace.taskId;
    otlpBusyRef.current = true;
    setOtlpExporting(true);
    try {
      const doc = await api.getTaskOtlp(taskId);
      const name = `starup-otlp-${sanitizeFileName(taskId)}.json`;
      const blob = new Blob([JSON.stringify(doc, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = name;
      link.style.display = 'none';
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      toast.success(`已导出 OTLP：${name}`);
    } catch (e) {
      toast.error(`导出 OTLP 失败：${errorMessage(e)}`);
    } finally {
      otlpBusyRef.current = false;
      setOtlpExporting(false);
    }
  }, [toast, trace]);

  const handleOtlpPush = useCallback(async () => {
    if (!trace || !otelStatus || otelStatus.configured !== true || otelStatus.error || otlpBusyRef.current) return;
    // 记录发起时的 taskId：晚到的响应只能回填发起任务的状态，不能覆盖已切换的新任务
    const taskId = trace.taskId;
    otlpBusyRef.current = true;
    setOtlpPushing(true);
    try {
      const result = await api.pushTaskOtlp(taskId);
      const at = Number.isFinite(result.pushedAt) && result.pushedAt > 0 ? result.pushedAt : Date.now();
      const hm = formatHm(at);
      let notice: OtlpPushNotice;
      if (result.ok) {
        toast.success(`已推送 ${result.spanCount} 个 span 到 ${result.endpointHost}`);
        notice = {
          taskId,
          tone: 'success',
          at,
          text: `已推送 ${result.spanCount} spans · ${hm} · ${result.endpointHost}`,
        };
      } else if (result.partial) {
        const extra = result.collectorMessage ? `（${result.collectorMessage}）` : '';
        toast.error(`Collector 部分拒绝：${result.rejectedSpans} 个 span 未接收${extra}`);
        notice = {
          taskId,
          tone: 'warn',
          at,
          text: `Collector 部分拒绝：${result.rejectedSpans} 个 span 未接收${extra} · ${hm} · ${result.endpointHost}`,
        };
      } else {
        const reason = result.collectorMessage || `HTTP ${result.httpStatus}`;
        toast.error(`Collector 未完全接收：${reason}`);
        notice = {
          taskId,
          tone: 'danger',
          at,
          text: `上次推送未被 Collector 接收：${reason} · ${hm} · ${result.endpointHost}`,
        };
      }
      if (selectedIdRef.current === taskId) setLastPush(notice);
    } catch (e) {
      const message = errorMessage(e);
      toast.error(message);
      if (selectedIdRef.current === taskId) {
        setLastPush({ taskId, tone: 'danger', at: Date.now(), text: `上次推送失败：${message}` });
      }
    } finally {
      otlpBusyRef.current = false;
      setOtlpPushing(false);
    }
  }, [otelStatus, toast, trace]);

  const toggleSpan = useCallback((key: string) => {
    setExpandedSpans((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);

  // 切换任务后：折叠已展开的事件详情，并把时间线滚回顶部
  useEffect(() => {
    setExpandedSpans(new Set());
    if (timelineRef.current) timelineRef.current.scrollTop = 0;
  }, [trace?.taskId]);

  // 切换任务后：清掉上一个任务的推送回看信息，避免张冠李戴
  useEffect(() => {
    setLastPush(null);
  }, [selectedId]);

  // ---------- 派生数据 ----------
  const buckets = overview?.failureBuckets ?? [];
  const failedTotal = buckets.reduce((sum, b) => sum + (b.count || 0), 0);
  const visibleBuckets = showAllFailures ? buckets : buckets.slice(0, FAILURE_PREVIEW);

  const tracePlan = trace?.plan ?? null;
  const tracePlanMeta = pauseKindMeta(tracePlan?.pauseKind);
  const tracePlanNote = [tracePlan?.pauseReason, tracePlan?.error]
    .filter((value): value is string => Boolean(value && value.trim()))
    .join(' · ');
  const traceDuration = trace ? traceDurationMs(trace) : null;
  const traceCache = trace ? traceCacheRate(trace) : null;
  const detailSpans = trace ? [...(trace.spans ?? [])].sort((a, b) => a.startedAt - b.startedAt) : [];
  const detailFailures = trace ? [...(trace.failures ?? [])].sort((a, b) => b.at - a.at) : [];
  const spanBaseTime = trace?.startedAt ?? (detailSpans.length > 0 ? detailSpans[0].startedAt : 0);
  const canExport = Boolean(trace || overview);

  const countPill = overview ? (
    <span
      className="rel-count-pill"
      title={`最近 ${overview.limit} 个任务：展示 ${overview.tasks.length} 个，全部 ${overview.totalTasks} 个`}
    >
      窗口内 {overview.tasks.length} 个 · 全部 {overview.totalTasks} 个
    </span>
  ) : null;

  const headActions = (
    <>
      <div className="rel-range-wrap">
        <span className="rel-range-label">任务窗口</span>
        <div className="rel-range" role="group" aria-label="统计最近任务数量">
          {LIMITS.map((n) => (
            <button
              key={n}
              type="button"
              className={cx('rel-range-btn', limit === n && 'is-active')}
              aria-pressed={limit === n}
              onClick={() => chooseLimit(n)}
              title={`统计最近 ${n} 个任务`}
            >
              最近 {n}
            </button>
          ))}
        </div>
      </div>
      <span className="rel-actions-sep" aria-hidden="true" />
      <Button
        variant="ghost"
        size="sm"
        onClick={handleRefresh}
        disabled={overviewLoading || overviewRefreshing}
        icon={<RefreshCw size={13} className={cx(overviewRefreshing && 'spin')} aria-hidden="true" />}
        title="重新读取可靠性概览与当前任务 Trace"
      >
        刷新
      </Button>
      <Button
        variant="ghost"
        size="sm"
        onClick={handleExport}
        disabled={!canExport}
        icon={<Download size={13} aria-hidden="true" />}
        title={trace ? `导出任务 ${trace.taskId} 的 Trace JSON` : '导出可靠性概览 JSON'}
      >
        导出
      </Button>
    </>
  );

  return (
    <div className={cx(!embedded && 'page', 'reliability-page', embedded && 'is-embedded')}>
      {embedded ? (
        <header className="rel-embedded-head">
          <div className="embed-head">
            <div className="embed-head-main">
              <h2 className="embed-title">
                <span className="embed-icon" aria-hidden="true">
                  <Activity aria-hidden="true" size={16} />
                </span>
                可靠性与 Trace
                {countPill}
              </h2>
              <p className="embed-desc">运行可观测性：从运行、工具、等待、审批到回执，看清每一次任务为什么成功或失败。</p>
            </div>
            <div className="embed-head-side rel-actions">{headActions}</div>
          </div>
        </header>
      ) : (
        <header className="page-head rel-head">
          <div className="page-head-main">
            <div className="rel-eyebrow">
              <Activity size={12} aria-hidden="true" />
              运行可观测性
            </div>
            <div className="page-title-row">
              <h1 className="page-title">可靠性与 Trace</h1>
              {countPill}
            </div>
            <p className="page-desc">从运行、工具、等待、审批到回执：看清每一次任务为什么成功或失败。</p>
          </div>
          <div className="page-actions rel-actions">{headActions}</div>
        </header>
      )}

      {overviewError && overview && (
        <ErrorBanner
          className="rel-banner"
          message={`刷新失败，正在展示上一次读取的结果：${overviewError}`}
          onRetry={handleRefresh}
        />
      )}

      {!overview ? (
        overviewLoading ? (
          <ReliabilitySkeleton />
        ) : overviewError ? (
          <div className="rel-fallback">
            <ErrorBanner
              message={`无法读取可靠性概览：${overviewError}`}
              onRetry={() => void loadOverview(limitRef.current, 'initial')}
            />
          </div>
        ) : (
          <div className="rel-empty">
            <EmptyState
              icon={<Activity size={22} aria-hidden="true" />}
              title="还没有可靠性数据"
              description="创建并运行看板任务后，这里会显示可复验的 Trace、失败归因与运行质量指标。"
              action={
                <Button variant="secondary" size="sm" icon={<SquareKanban size={13} aria-hidden="true" />} onClick={() => navigate('/board')}>
                  去看板
                </Button>
              }
            />
          </div>
        )
      ) : overview.tasks.length === 0 ? (
        <div className="rel-empty">
          <EmptyState
            icon={<Radar size={22} aria-hidden="true" />}
            title={overview.totalTasks > 0 ? '当前窗口内没有任务' : '还没有看板任务'}
            description={
              overview.totalTasks > 0
                ? '扩大到最近 100 个任务或刷新后再试。'
                : '创建任务并运行后，这里会显示可复验的 Trace、失败归因与运行质量指标。'
            }
            action={
              overview.totalTasks > 0 ? (
                <Button variant="secondary" size="sm" icon={<RefreshCw size={13} aria-hidden="true" />} onClick={handleRefresh}>
                  刷新
                </Button>
              ) : (
                <Button variant="secondary" size="sm" icon={<SquareKanban size={13} aria-hidden="true" />} onClick={() => navigate('/board')}>
                  去看板
                </Button>
              )
            }
          />
        </div>
      ) : (
        <>
          <KpiBand overview={overview} />
          <div className="rel-workspace">
            <div className="rel-rail">
              <section className="rel-panel rel-failures" aria-label="失败分布">
                <div className="rel-panel-head">
                  <div>
                    <h2 className="rel-panel-title">
                      <span className="rel-panel-icon">
                        <AlertTriangle size={13} aria-hidden="true" />
                      </span>
                      失败分布
                    </h2>
                    <p className="rel-panel-sub">按任务最终归因统计 · 窗口内共 {failedTotal} 次</p>
                  </div>
                  {failedTotal > 0 && (
                    <span className="rel-panel-count mono" title="窗口内失败任务数">
                      {failedTotal}
                    </span>
                  )}
                </div>
                {buckets.length === 0 ? (
                  <div className="rel-failures-body">
                    <div className="rel-empty-inline">
                      <CheckCircle2 size={14} aria-hidden="true" />
                      窗口内暂无失败归因
                    </div>
                  </div>
                ) : (
                  <div className="rel-failures-body">
                    <ul className="rel-bars" aria-label="失败归因占比">
                      {visibleBuckets.map((bucket) => {
                        const pct = failedTotal > 0 ? (bucket.count / failedTotal) * 100 : 0;
                        const pctText = pct > 0 && pct < 1 ? '<1%' : `${Math.round(pct)}%`;
                        const label = failureLabel(bucket.kind, bucket.label);
                        return (
                          <li
                            key={bucket.kind}
                            className="rel-bar"
                            title={`${label}：${failureHint(bucket.kind) ?? '失败归因'}`}
                            aria-label={`${label} ${bucket.count} 次，占 ${pctText}`}
                          >
                            <span className="rel-bar-label">{label}</span>
                            <span className="rel-bar-track" aria-hidden="true">
                              <span className="rel-bar-fill" style={{ width: `${Math.max(pct, 2)}%` }} />
                            </span>
                            <span className="rel-bar-count mono">
                              {bucket.count}
                              <i>{pctText}</i>
                            </span>
                          </li>
                        );
                      })}
                    </ul>
                    {buckets.length > FAILURE_PREVIEW && (
                      <button
                        type="button"
                        className={cx('rel-bar-more', showAllFailures && 'is-open')}
                        onClick={() => setShowAllFailures((value) => !value)}
                        aria-expanded={showAllFailures}
                      >
                        {showAllFailures ? '收起' : `展开其余 ${buckets.length - FAILURE_PREVIEW} 类`}
                        <ChevronDown size={12} aria-hidden="true" />
                      </button>
                    )}
                  </div>
                )}
              </section>

              <section className="rel-panel rel-tasks" aria-label="任务列表">
                <div className="rel-panel-head">
                  <div>
                    <h2 className="rel-panel-title">
                      <span className="rel-panel-icon">
                        <ListTree size={13} aria-hidden="true" />
                      </span>
                      任务
                    </h2>
                    <p className="rel-panel-sub">按最近更新排序 · 点击任务查看 Trace 与失败归因</p>
                  </div>
                  <span className="rel-panel-count mono" title={`当前窗口展示 ${overview.tasks.length} 个任务`}>
                    {overview.tasks.length}
                  </span>
                </div>
                <div className="rel-task-list" role="list" aria-label="窗口内任务">
                  {overview.tasks.map((row) => (
                    <div role="listitem" key={row.taskId} className="rel-task-item">
                      <TaskRow row={row} selected={row.taskId === selectedId} onSelect={selectTask} />
                    </div>
                  ))}
                </div>
                {overview.totalTasks > overview.tasks.length && (
                  <p className="rel-list-foot">
                    仅展示最近 {overview.tasks.length} 个，共 {overview.totalTasks} 个任务。
                  </p>
                )}
              </section>
            </div>

            {trace ? (
              <article
                className={cx('rel-panel rel-detail', traceLoading && 'is-loading')}
                aria-label="任务 Trace 详情"
                aria-busy={traceLoading || undefined}
              >
                <div className="rel-detail-body">
                  {traceError && (
                    <ErrorBanner
                      className="rel-detail-error"
                      message={`Trace 读取失败，正在展示上一次读取的结果：${traceError}`}
                      onRetry={() => {
                        if (selectedIdRef.current) void loadTrace(selectedIdRef.current);
                      }}
                    />
                  )}
                  <OtlpToolbar
                    taskId={trace.taskId}
                    status={otelStatus}
                    statusLoading={otelStatusLoading}
                    exporting={otlpExporting}
                    pushing={otlpPushing}
                    lastPush={lastPush && lastPush.taskId === trace.taskId ? lastPush : null}
                    onExport={handleOtlpExport}
                    onPush={handleOtlpPush}
                  />
                  <header className="rel-detail-head">
                    <div className="rel-detail-kicker">
                      <span className="rel-detail-kicker-icon">
                        <Waypoints size={12} aria-hidden="true" />
                        任务轨迹
                      </span>
                      <code className="rel-task-id" title={trace.taskId}>
                        {trace.taskId}
                      </code>
                      {traceLoading && (
                        <span className="rel-updating" role="status">
                          <Loader2 size={11} className="spin" aria-hidden="true" />
                          {trace.taskId === selectedId ? '更新中' : '加载中'}
                        </span>
                      )}
                    </div>
                    <h2 className="rel-detail-title">{trace.title || '未命名任务'}</h2>
                    <div className="rel-detail-tags">
                      <Badge variant={OUTCOME_TONE[trace.outcome] ?? 'neutral'} dot>
                        {OUTCOME_LABEL[trace.outcome] ?? '未知'}
                      </Badge>
                      {trace.failureKind && (
                        <Badge variant="danger" title={failureHint(trace.failureKind)}>
                          {failureLabel(trace.failureKind)}
                        </Badge>
                      )}
                    </div>
                    {trace.failureSummary && trace.failureSummary.trim() && (
                      <p className="rel-failure-summary" title={trace.failureSummary}>
                        <AlertTriangle size={13} aria-hidden="true" />
                        <span>{trace.failureSummary}</span>
                      </p>
                    )}
                  </header>

                  <div className="rel-detail-meta">
                    <span className="rel-meta-chip" title={`任务状态：${trace.taskStatus || '未知'}`}>
                      <CircleDot size={12} aria-hidden="true" />
                      {taskStatusLabel(trace.taskStatus)}
                    </span>
                    <span className="rel-meta-chip" title={`Agent：${trace.agentName || '未记录'}`}>
                      <Bot size={12} aria-hidden="true" />
                      {trace.agentName || '未指定 Agent'}
                    </span>
                    <span className="rel-meta-chip rel-meta-cwd" title={trace.cwd ? `工作目录：${trace.cwd}` : '未记录工作目录'}>
                      <FolderGit2 size={12} aria-hidden="true" />
                      <span className="rel-cwd-text mono">{trace.cwd || '未记录工作目录'}</span>
                    </span>
                  </div>

                  <div className="rel-facts" aria-label="Trace 摘要">
                    <span
                      className="rel-fact"
                      title={tracePlan ? firstLine(tracePlan.summary) || '总控暂无摘要' : '总控尚无摘要'}
                    >
                      <span className="rel-fact-k">总控</span>
                      <b>{planStatusLabel(tracePlan?.status)}</b>
                    </span>
                    <span
                      className="rel-fact"
                      title={
                        trace.receipt
                          ? `回执 ${trace.receipt.id} · ${formatDateTime(trace.receipt.createdAt)}`
                          : '尚未生成交付回执'
                      }
                    >
                      <span className="rel-fact-k">回执</span>
                      <b
                        className={cx(
                          trace.receipt?.status === 'verified' && 'is-success',
                          trace.receipt?.status === 'failed' && 'is-danger',
                          trace.receipt?.status === 'inconclusive' && 'is-warn',
                        )}
                      >
                        {receiptLabel(trace.receipt?.status)}
                      </b>
                    </span>
                    <span
                      className="rel-fact"
                      title={`运行 ${trace.stats.runs} 次：完成 ${trace.stats.runsCompleted} · 失败 ${trace.stats.runsFailed} · 中止 ${trace.stats.runsStopped}`}
                    >
                      <span className="rel-fact-k">运行</span>
                      <b className="mono">{trace.stats.runs} 次</b>
                    </span>
                    <span className="rel-fact" title={trace.startedAt != null ? `开始于 ${formatDateTime(trace.startedAt)}` : '尚未开始'}>
                      <span className="rel-fact-k">开始</span>
                      <b className="mono">{trace.startedAt != null ? formatShortDateTime(trace.startedAt) : '—'}</b>
                    </span>
                    <span className="rel-fact" title={trace.endedAt != null ? `结束于 ${formatDateTime(trace.endedAt)}` : '尚未结束'}>
                      <span className="rel-fact-k">结束</span>
                      <b className="mono">
                        {trace.endedAt != null
                          ? formatShortDateTime(trace.endedAt)
                          : trace.outcome === 'active'
                            ? '进行中'
                            : '—'}
                      </b>
                    </span>
                    <span
                      className="rel-fact"
                      title={
                        trace.startedAt != null
                          ? `开始于 ${formatDateTime(trace.startedAt)}${trace.endedAt != null ? `，结束于 ${formatDateTime(trace.endedAt)}` : '，尚未结束'}`
                          : '尚未开始'
                      }
                    >
                      <span className="rel-fact-k">耗时</span>
                      <b className="mono">
                        {traceDuration != null
                          ? formatDuration(traceDuration) || '0s'
                          : trace.outcome === 'active'
                            ? '进行中'
                            : '—'}
                      </b>
                    </span>
                    <span
                      className="rel-fact"
                      title={`缓存命中 ${fmtCount(trace.stats.cachedTokens)} tokens / 提示词 ${fmtCount(trace.stats.promptTokens)} tokens`}
                    >
                      <span className="rel-fact-k">缓存</span>
                      <b className="mono">{fmtPercent(traceCache)}</b>
                    </span>
                  </div>

                  {tracePlan && (tracePlanNote || tracePlanMeta) && (
                    <div className={cx('rel-plan-note', trace.outcome === 'failed' && 'is-danger')}>
                      <Info size={13} aria-hidden="true" />
                      <span>
                        {tracePlanMeta && <strong>{tracePlanMeta.label}</strong>}
                        {tracePlanMeta && tracePlanNote ? ' · ' : null}
                        {tracePlanNote || tracePlanMeta?.hint}
                      </span>
                    </div>
                  )}

                  {detailFailures.length > 0 && (
                    <section className="rel-signals" aria-label="失败信号">
                      <div className="rel-section-head">
                        <h3 className="rel-section-title">
                          <AlertTriangle size={12} aria-hidden="true" />
                          失败信号
                          <span className="rel-section-count mono">{detailFailures.length}</span>
                        </h3>
                        <span className="rel-section-hint">时间倒序 · 保留历史失败，恢复后仍可追溯</span>
                      </div>
                      <ul className="rel-signal-list">
                        {detailFailures.map((failure, index) => (
                          <li key={`${failure.kind}-${failure.at}-${index}`} className="rel-signal">
                            <div className="rel-signal-head">
                              <Badge variant="danger" title={failureHint(failure.kind)}>
                                {failureLabel(failure.kind, failure.label)}
                              </Badge>
                              <span className="rel-signal-source">{FAILURE_SOURCE_LABEL[failure.source] ?? '记录'}</span>
                              {failure.runId && (
                                <span className="rel-signal-run mono" title={`运行 ${failure.runId}`}>
                                  run {shortId(failure.runId, 6)}
                                </span>
                              )}
                              <span className="rel-signal-time mono" title={formatDateTime(failure.at)}>
                                {formatShortDateTime(failure.at)}
                              </span>
                            </div>
                            <p className="rel-signal-msg" title={failure.message || undefined}>
                              {failure.message || '没有附带错误信息'}
                            </p>
                          </li>
                        ))}
                      </ul>
                    </section>
                  )}

                  <section className="rel-timeline" aria-label="事件时间线">
                    <div className="rel-section-head">
                      <h3 className="rel-section-title">
                        <ListTree size={12} aria-hidden="true" />
                        事件时间线
                        <span className="rel-section-count mono">{detailSpans.length}</span>
                      </h3>
                      <span className="rel-section-hint">按开始时间升序 · 相对任务起点</span>
                    </div>
                    {trace.stats.spansTruncated && (
                      <div className="rel-truncated" role="note">
                        <Info size={12} aria-hidden="true" />
                        <span>
                          仅展示最近 {detailSpans.length} 条事件
                          {trace.stats.spansTotal > detailSpans.length ? `（共 ${trace.stats.spansTotal} 条）` : ''}。
                        </span>
                      </div>
                    )}
                    {detailSpans.length === 0 ? (
                      <EmptyState
                        compact
                        icon={<ListTree size={18} aria-hidden="true" />}
                        title="暂无时间线事件"
                        description="任务产生运行、工具调用或里程碑后，这里会按时间顺序展示。"
                      />
                    ) : (
                      <ol className="rel-span-scroll" ref={timelineRef}>
                        {detailSpans.map((span, index) => {
                          const spanKey = span.id || `${span.kind}-${span.startedAt}-${index}`;
                          const tone = spanTone(span);
                          const statusText = SPAN_STATUS_LABEL[span.status] || '';
                          const open = expandedSpans.has(spanKey);
                          const detail = span.detail?.trim();
                          const heading = span.title || span.name || spanKindLabel(span.kind);
                          return (
                            <li
                              key={spanKey}
                              className={cx(
                                'rel-span',
                                `is-${tone}`,
                                span.status === 'stopped' && 'is-stopped',
                                span.status === 'waiting' && 'is-waiting',
                              )}
                            >
                              <div className="rel-span-when">
                                <span className="rel-span-clock mono">{formatClock(span.startedAt)}</span>
                                <span className="rel-span-offset mono">{fmtOffset(span.startedAt - spanBaseTime)}</span>
                              </div>
                              <div className="rel-span-rail" aria-hidden="true">
                                <span className="rel-span-dot" />
                              </div>
                              <div className="rel-span-main">
                                <div className="rel-span-head">
                                  <span className="rel-span-title">{heading}</span>
                                  {span.durationMs != null && (
                                    <span className="rel-span-dur mono" title="持续时长">
                                      {formatDuration(span.durationMs)}
                                    </span>
                                  )}
                                </div>
                                <div className="rel-span-tags">
                                  <span className="rel-span-kind">{spanKindLabel(span.kind)}</span>
                                  {span.name && span.name !== heading && (
                                    <code className="rel-span-name" title={span.name}>
                                      {span.name}
                                    </code>
                                  )}
                                  {span.runId && (
                                    <span className="rel-span-run mono" title={`运行 ${span.runId}`}>
                                      run {shortId(span.runId, 6)}
                                    </span>
                                  )}
                                  {statusText && span.status !== 'ok' && span.status !== 'info' && (
                                    <span className={cx('rel-span-status', `is-${span.status}`)}>{statusText}</span>
                                  )}
                                </div>
                                {detail && (
                                  <button
                                    type="button"
                                    className={cx('rel-span-detail', open && 'is-open')}
                                    onClick={() => toggleSpan(spanKey)}
                                    aria-expanded={open}
                                    title={open ? '点击收起' : detail}
                                  >
                                    <span>{detail}</span>
                                  </button>
                                )}
                              </div>
                            </li>
                          );
                        })}
                      </ol>
                    )}
                  </section>
                </div>
              </article>
            ) : (
              <div className="rel-panel rel-detail" aria-busy={traceLoading || undefined}>
                {traceLoading ? (
                  <div className="rel-detail-skeleton" role="status" aria-label="正在加载任务 Trace">
                    <span className="skeleton skeleton-line" style={{ width: '30%', height: 10 }} />
                    <span className="skeleton skeleton-line" style={{ width: '58%', height: 22, marginTop: 4 }} />
                    <span className="skeleton skeleton-line" style={{ width: '26%' }} />
                    <div className="rel-skeleton-chips">
                      {[84, 70, 92, 118, 140, 78].map((width, i) => (
                        <span key={i} className="skeleton" style={{ width, height: 26, borderRadius: 7 }} />
                      ))}
                    </div>
                    <div className="rel-detail-skeleton-rows">
                      {[86, 74, 80, 62, 70, 56].map((width, i) => (
                        <span key={i} className="skeleton skeleton-line" style={{ width: `${width}%` }} />
                      ))}
                    </div>
                  </div>
                ) : traceError ? (
                  <ErrorBanner
                    className="rel-detail-error"
                    message={`无法读取任务 Trace：${traceError}`}
                    onRetry={() => {
                      if (selectedIdRef.current) void loadTrace(selectedIdRef.current);
                    }}
                  />
                ) : (
                  <EmptyState
                    compact
                    icon={<Waypoints size={22} aria-hidden="true" />}
                    title="选择一个任务查看 Trace"
                    description="任务的时间线、失败信号、运行与回执摘要会显示在这里。"
                  />
                )}
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
}

// ---------- OTLP 工具条（只作用于当前选中的任务） ----------

function OtlpStatusBadge({ status, loading }: { status: OtelExporterStatus | null; loading: boolean }) {
  if (status?.error) {
    return (
      <Badge
        variant="danger"
        icon={<AlertTriangle size={11} aria-hidden="true" />}
        className="rel-otlp-status is-error"
        title={status.error}
      >
        OTLP 配置无效
      </Badge>
    );
  }
  if (status?.configured) {
    const host = status.endpointHost || '已配置';
    const title = [
      `OTLP 推送已配置（来源：${otelSourceEnv(status.endpointSource)} · ${host}；服务名 ${status.serviceName || '未记录'}；单次推送超时 ${status.timeoutMs}ms）`,
      '配置来自环境变量，修改后需重启 StarUp',
      status.headersConfigured ? '已带自定义请求头' : null,
    ]
      .filter(Boolean)
      .join('；');
    return (
      <Badge variant="success" dot className="rel-otlp-status is-ok" title={title}>
        <span className="rel-otlp-prefix">Collector · </span>
        <span className="rel-otlp-host">{host}</span>
      </Badge>
    );
  }
  if (status) {
    return (
      <Badge
        variant="neutral"
        dot
        className="rel-otlp-status"
        title="设置 OTEL_EXPORTER_OTLP_ENDPOINT 或 OTEL_EXPORTER_OTLP_TRACES_ENDPOINT 后重启 StarUp；当前仅可导出 OTLP JSON"
      >
        Collector 未配置
      </Badge>
    );
  }
  if (loading) {
    return (
      <Badge
        variant="neutral"
        icon={<Loader2 size={11} className="spin" aria-hidden="true" />}
        className="rel-otlp-status"
        title="正在读取 OTLP 导出配置状态"
      >
        OTLP 状态读取中
      </Badge>
    );
  }
  return (
    <Badge
      variant="neutral"
      className="rel-otlp-status"
      title="未能读取 OTLP 导出配置状态；仍可导出 OTLP JSON，推送 Collector 暂不可用"
    >
      OTLP 状态未知
    </Badge>
  );
}

interface OtlpToolbarProps {
  taskId: string;
  status: OtelExporterStatus | null;
  statusLoading: boolean;
  exporting: boolean;
  pushing: boolean;
  lastPush: OtlpPushNotice | null;
  onExport: () => void;
  onPush: () => void;
}

function OtlpToolbar({
  taskId,
  status,
  statusLoading,
  exporting,
  pushing,
  lastPush,
  onExport,
  onPush,
}: OtlpToolbarProps) {
  const busy = exporting || pushing;
  const pushReady = status?.configured === true && !status.error;

  // 徽标之外的可见原因说明：不让用户只能靠悬停 title 才知道为什么禁用
  let hint: string | null = null;
  let hintDanger = false;
  if (status?.error) {
    hintDanger = true;
    hint = `配置无效：${status.error}。修改环境变量后需重启 StarUp；当前仍可导出 OTLP JSON。`;
  } else if (status && !status.configured) {
    hint =
      '设置 OTEL_EXPORTER_OTLP_ENDPOINT 或 OTEL_EXPORTER_OTLP_TRACES_ENDPOINT 并重启 StarUp 后可推送；当前仅可导出 OTLP JSON。';
  } else if (!status && !statusLoading) {
    hint = '未能读取 OTLP 配置状态；推送暂不可用，仍可导出 OTLP JSON。';
  }

  let exportTitle: string;
  if (exporting) exportTitle = '正在生成 OTLP JSON…';
  else if (pushing) exportTitle = '正在推送到 Collector，请稍候';
  else exportTitle = '导出当前任务的 OTLP JSON（默认脱敏：不含标题、详情、命令，仅标识、时间、状态与统计）';

  let pushTitle: string;
  if (pushing) pushTitle = '正在推送到 Collector…';
  else if (exporting) pushTitle = '正在导出 OTLP JSON，请稍候';
  else if (statusLoading) pushTitle = '正在读取 OTLP 导出配置…';
  else if (status?.error) pushTitle = `OTLP 配置无效：${status.error}（修改环境变量后需重启 StarUp）`;
  else if (!status) pushTitle = '未能读取 OTLP 导出配置，暂无法确认 Collector 已配置';
  else if (!status.configured) {
    pushTitle =
      'Collector 未配置：设置 OTEL_EXPORTER_OTLP_ENDPOINT 或 OTEL_EXPORTER_OTLP_TRACES_ENDPOINT 后重启 StarUp；当前仅可导出 OTLP JSON';
  } else {
    pushTitle = `把当前任务 ${taskId} 的 Trace 推送到 Collector · ${status.endpointHost || '已配置'}（不含标题、详情、命令）`;
  }

  return (
    <div className="rel-otlp-bar" role="group" aria-label="当前任务的 OTLP 导出与 Collector 推送">
      <div className="rel-otlp-main">
        <span className="rel-otlp-label">
          <Waypoints size={12} aria-hidden="true" />
          OTLP 导出
        </span>
        <span className="rel-otlp-scope" title={`只作用于当前选中的任务 ${taskId}`}>
          当前任务
        </span>
        <OtlpStatusBadge status={status} loading={statusLoading} />
      </div>
      <div className="rel-otlp-actions">
        <Button
          variant="ghost"
          size="sm"
          onClick={onExport}
          disabled={busy}
          loading={exporting}
          aria-busy={exporting || undefined}
          ariaLabel={exporting ? undefined : '导出 OTLP'}
          title={exportTitle}
          icon={<Download size={13} aria-hidden="true" />}
        >
          {exporting ? '导出中…' : '导出 OTLP'}
        </Button>
        <Button
          variant="secondary"
          size="sm"
          onClick={onPush}
          disabled={!pushReady || busy}
          loading={pushing}
          aria-busy={pushing || undefined}
          ariaLabel={pushing ? undefined : '推送 Collector'}
          title={pushTitle}
          icon={<Upload size={13} aria-hidden="true" />}
        >
          {pushing ? '推送中…' : '推送 Collector'}
        </Button>
      </div>
      {hint && (
        <p className={cx('rel-otlp-hint', hintDanger && 'is-danger')}>
          {hintDanger ? <AlertTriangle size={11} aria-hidden="true" /> : <Info size={11} aria-hidden="true" />}
          <span>{hint}</span>
        </p>
      )}
      {lastPush && (
        <p
          className={cx('rel-otlp-last', `is-${lastPush.tone}`)}
          role="status"
          title={`最近一次推送 · ${formatDateTime(lastPush.at)}`}
        >
          {lastPush.tone === 'success' ? (
            <CheckCircle2 size={12} aria-hidden="true" />
          ) : (
            <AlertTriangle size={12} aria-hidden="true" />
          )}
          <span className="rel-otlp-last-text">{lastPush.text}</span>
        </p>
      )}
    </div>
  );
}

// ---------- KPI 概览带 ----------

function KpiBand({ overview }: { overview: ReliabilityOverview }) {
  const t = overview.totals;
  const runsFinished = t.runsCompleted + t.runsFailed + t.runsStopped;
  const runSuccessRate = runsFinished > 0 ? t.runsCompleted / runsFinished : null;
  // 命中率始终由 cachedTokens / promptTokens 得出；没有提示词用量时才回退到后端字段（通常为 null → 显示 —）
  const cacheRate = t.promptTokens > 0 ? t.cachedTokens / t.promptTokens : t.cacheHitRate ?? null;

  return (
    <section className="rel-kpis" aria-label="可靠性概览">
      <div className="rel-kpi">
        <div className="rel-kpi-head">
          <span className="rel-kpi-label">
            <Layers size={12} aria-hidden="true" />
            任务结果
          </span>
        </div>
        <div className="rel-kpi-hero">
          <strong>{t.tasks}</strong>
          <span className="rel-kpi-unit">个任务</span>
        </div>
        <div className="rel-kpi-grid">
          <span title="验收通过（已完成）的任务">
            <i className="rel-dot is-success" aria-hidden="true" />
            已完成 <b>{t.delivered}</b>
          </span>
          <span title="正在执行或等待中的任务">
            <i className="rel-dot is-accent" aria-hidden="true" />
            进行中 <b>{t.activeTasks}</b>
          </span>
          <span title="失败任务，含失败暂停（failedTasks）">
            <i className="rel-dot is-danger" aria-hidden="true" />
            失败 <b className={cx(t.failedTasks > 0 && 'is-danger')}>{t.failedTasks}</b>
          </span>
          <span title="无失败的手动或门禁暂停（pausedTasks）">
            <i className="rel-dot is-warn" aria-hidden="true" />
            已暂停 <b>{t.pausedTasks}</b>
          </span>
        </div>
        {t.otherTasks > 0 && (
          <p className="rel-kpi-sub" title="未开始、已取消或未归入以上类别的任务">
            其他 / 未开始 <b>{t.otherTasks}</b> 个
          </p>
        )}
        <p className="rel-kpi-hint">失败含失败暂停；已暂停不含失败</p>
      </div>

      <div className="rel-kpi">
        <div className="rel-kpi-head">
          <span className="rel-kpi-label">
            <Gauge size={12} aria-hidden="true" />
            运行可靠性
          </span>
        </div>
        <div
          className="rel-kpi-hero"
          title="运行成功率 = 完成 ÷（完成 + 失败 + 中止）；没有已结束运行时显示 —"
        >
          <strong>{runSuccessRate == null ? '—' : fmtPercent(runSuccessRate)}</strong>
          <span className="rel-kpi-unit">运行成功率</span>
        </div>
        <p className="rel-kpi-sub rel-kpi-items">
          <span>
            完成 <b>{t.runsCompleted}</b>
          </span>
          <span>
            失败 <b className={cx(t.runsFailed > 0 && 'is-danger')}>{t.runsFailed}</b>
          </span>
          <span>
            中止 <b>{t.runsStopped}</b>
          </span>
        </p>
        <p className="rel-kpi-sub rel-kpi-items">
          <span>
            模型 <b className="mono">{fmtCount(t.modelCalls)}</b> 次
          </span>
          <span>
            工具 <b className="mono">{fmtCount(t.toolCalls)}</b> 次（失败{' '}
            <b className={cx(t.toolFailures > 0 && 'is-danger')}>{fmtCount(t.toolFailures)}</b>）
          </span>
        </p>
      </div>

      <div className="rel-kpi">
        <div className="rel-kpi-head">
          <span className="rel-kpi-label">
            <Timer size={12} aria-hidden="true" />
            限流自愈
          </span>
        </div>
        <div className="rel-kpi-hero" title="429 限流期间累计等待时长（所有运行合计）">
          <strong>{fmtWait(t.rateLimitWaitMs)}</strong>
          <span className="rel-kpi-unit">累计等待</span>
        </div>
        <p className="rel-kpi-sub">
          限流等待 <b>{t.rateLimitWaits}</b> 次 · 已恢复 <b>{t.rateLimitRecovered}</b> 次
        </p>
        <p className="rel-kpi-hint" title="429 长等待期间运行保持进行中，不消耗步骤与常规重试；等待时长不会计入任务与预算耗时。">
          等待期间不计入任务时长
        </p>
      </div>

      <div className="rel-kpi">
        <div className="rel-kpi-head">
          <span className="rel-kpi-label">
            <Database size={12} aria-hidden="true" />
            上下文缓存
          </span>
        </div>
        <div className="rel-kpi-hero" title="缓存命中率 = cachedTokens ÷ promptTokens；没有提示词用量时显示 —">
          <strong>{fmtPercent(cacheRate)}</strong>
          <span className="rel-kpi-unit">缓存命中率</span>
        </div>
        <p className="rel-kpi-sub">
          缓存命中 <b className="mono">{fmtCount(t.cachedTokens)}</b> tokens
        </p>
        <p className="rel-kpi-sub">
          提示词合计 <b className="mono">{fmtCount(t.promptTokens)}</b> tokens
        </p>
      </div>

      <div className="rel-kpi">
        <div className="rel-kpi-head">
          <span className="rel-kpi-label">
            <ShieldCheck size={12} aria-hidden="true" />
            审批与回执
          </span>
        </div>
        <div className="rel-kpi-hero">
          <strong className={cx(t.approvalsPending > 0 && 'is-warn')}>{t.approvalsPending}</strong>
          <span className="rel-kpi-unit">待处理审批</span>
        </div>
        <p className="rel-kpi-sub rel-kpi-items">
          <span>
            回执通过 <b className="is-success">{t.receiptsVerified}</b>
          </span>
          <span>
            失败 <b className={cx(t.receiptsFailed > 0 && 'is-danger')}>{t.receiptsFailed}</b>
          </span>
          <span>
            无法判定 <b>{t.receiptsInconclusive}</b>
          </span>
        </p>
        <p className="rel-kpi-sub rel-kpi-items">
          <span>
            已拒绝 <b>{t.approvalsDenied}</b> 次
          </span>
          <span>
            估算费用 <b className="mono">{fmtMoney(t.costUsd)}</b>
          </span>
        </p>
      </div>
    </section>
  );
}

// ---------- 任务行 ----------

function TaskRow({
  row,
  selected,
  onSelect,
}: {
  row: ReliabilityTaskRow;
  selected: boolean;
  onSelect: (taskId: string) => void;
}) {
  const outcome: TraceOutcome = row.outcome ?? 'unknown';
  const receipt = row.receiptStatus ?? null;
  const title = row.title || '未命名任务';
  return (
    <button
      type="button"
      className={cx('rel-task', selected && 'is-selected')}
      aria-current={selected ? 'true' : undefined}
      onClick={() => onSelect(row.taskId)}
      title={`查看「${title}」的 Trace`}
    >
      <span className="rel-task-top">
        <span className="rel-task-title">{title}</span>
        <span
          className="rel-task-time"
          title={row.updatedAt ? `最近更新：${formatDateTime(row.updatedAt)}` : '最近更新时间未知'}
        >
          {row.updatedAt ? relativeTime(row.updatedAt) : '—'}
        </span>
      </span>
      <span className="rel-task-tags">
        <Badge variant={OUTCOME_TONE[outcome] ?? 'neutral'} dot>
          {OUTCOME_LABEL[outcome] ?? '未知'}
        </Badge>
        {row.failureKind && (
          <Badge variant="danger" title={failureHint(row.failureKind)}>
            {failureLabel(row.failureKind)}
          </Badge>
        )}
        <Badge
          variant={receiptTone(receipt)}
          title={receipt ? `交付回执：${receiptLabel(receipt)}` : '尚未生成交付回执'}
        >
          回执 · {receiptLabel(receipt)}
        </Badge>
      </span>
      <span className="rel-task-meta">
        <span
          className={cx('rel-meta-item', row.runsFailed > 0 && 'is-danger')}
          title={`运行失败 ${row.runsFailed} 次 / 共 ${row.runs} 次`}
        >
          运行 <b>{row.runsFailed}/{row.runs}</b>
        </span>
        <span className="rel-meta-item" title="模型调用次数">
          模型 <b>{fmtCount(row.modelCalls)}</b>
        </span>
        <span className="rel-meta-item" title="上下文缓存命中率（cachedTokens ÷ promptTokens）">
          缓存 <b>{fmtPercent(row.cacheHitRate)}</b>
        </span>
        <span
          className={cx('rel-meta-item', row.rateLimitWaits > 0 && 'is-warn')}
          title={row.rateLimitWaits > 0 ? `限流等待 ${row.rateLimitWaits} 次，累计 ${fmtWait(row.rateLimitWaitMs)}` : '未发生限流等待'}
        >
          限流 <b>{row.rateLimitWaits}</b>
        </span>
        {row.pendingApprovals > 0 && (
          <span className="rel-meta-item is-warn" title="等待处理的审批">
            待审批 <b>{row.pendingApprovals}</b>
          </span>
        )}
      </span>
    </button>
  );
}

// ---------- 首次加载骨架 ----------

function ReliabilitySkeleton() {
  return (
    <div className="rel-skeleton" role="status" aria-busy="true" aria-label="正在加载可靠性概览">
      <div className="rel-skeleton-kpis">
        {[0, 1, 2, 3, 4].map((i) => (
          <div key={i} className="rel-skeleton-card">
            <span className="skeleton skeleton-line" style={{ width: '42%', height: 10 }} />
            <span className="skeleton skeleton-line" style={{ width: '58%', height: 26, marginTop: 4 }} />
            <span className="skeleton skeleton-line" style={{ width: '86%' }} />
            <span className="skeleton skeleton-line" style={{ width: '64%' }} />
          </div>
        ))}
      </div>
      <div className="rel-skeleton-split">
        <div className="rel-skeleton-stack">
          <div className="rel-skeleton-panel">
            <span className="skeleton skeleton-line" style={{ width: '30%', height: 12 }} />
            {[88, 72, 54].map((width, i) => (
              <span key={i} className="skeleton skeleton-line" style={{ width: `${width}%` }} />
            ))}
          </div>
          <div className="rel-skeleton-panel">
            <span className="skeleton skeleton-line" style={{ width: '24%', height: 12 }} />
            {[0, 1, 2].map((i) => (
              <span
                key={i}
                className="skeleton"
                style={{ width: `${92 - i * 12}%`, height: 34, borderRadius: 8, marginTop: 2 }}
              />
            ))}
          </div>
        </div>
        <div className="rel-skeleton-panel rel-skeleton-detail">
          <span className="skeleton skeleton-line" style={{ width: '26%', height: 10 }} />
          <span className="skeleton skeleton-line" style={{ width: '56%', height: 22, marginTop: 4 }} />
          <span className="skeleton skeleton-line" style={{ width: '32%' }} />
          <div className="rel-skeleton-chips">
            {[80, 92, 72, 120, 72, 76, 64].map((width, i) => (
              <span key={i} className="skeleton" style={{ width, height: 26, borderRadius: 7 }} />
            ))}
          </div>
          {[0, 1, 2, 3, 4, 5].map((i) => (
            <span
              key={i}
              className="skeleton skeleton-line"
              style={{ width: `${86 - i * 8}%`, marginTop: i === 0 ? 10 : 0 }}
            />
          ))}
        </div>
      </div>
    </div>
  );
}
