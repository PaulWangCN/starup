import { Store } from './store';
import { buildPhaseInfoFromBatch, loadTaskBatchContext } from './taskPhase';
import { reviewPassed, TaskEventLog } from './taskEvents';
import { isIncompleteVerificationRecord, parseVerificationRecord } from './verificationRecord';
import {
  ProductMetrics,
  ProductMetricsDismissal,
  ProductMetricsSuggestion,
  ProductMetricsWindowStats,
} from './types';

/** 产品度量默认统计窗口（天）。 */
export const PRODUCT_METRICS_WINDOW_DAYS = 30;
/** 窗口内已验收任务少于该值时，窗口化指标与建议判定改用全部历史数据。 */
export const PRODUCT_METRICS_MIN_ACCEPTED = 5;
/** 窗口内验证评审样本少于该值时不判定「验证未通过率」建议。 */
export const PRODUCT_METRICS_MIN_REVIEW_SAMPLES = 5;
/** 窗口内已决定审批数少于该值时不判定「受控动作从未被拒绝」建议。 */
export const PRODUCT_METRICS_MIN_APPROVALS = 5;
/** 忽略建议的默认天数与上限。 */
export const PRODUCT_METRICS_DISMISS_DAYS = 30;
export const PRODUCT_METRICS_MAX_DISMISS_DAYS = 365;

const DAY_MS = 24 * 60 * 60 * 1000;

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? Math.round((sorted[mid - 1] + sorted[mid]) / 2) : sorted[mid];
}
function ratio(num: number, den: number): number | null {
  return den > 0 ? num / den : null;
}

/** 统计窗口天数归一：正整数，缺省为 30 天。 */
export function normalizeMetricsWindowDays(days: unknown): number {
  const n = days === undefined || days === null || days === '' ? PRODUCT_METRICS_WINDOW_DAYS : Number(days);
  if (!Number.isFinite(n) || n <= 0) return PRODUCT_METRICS_WINDOW_DAYS;
  return Math.min(3650, Math.max(1, Math.trunc(n)));
}

/** 忽略天数归一：缺省 30 天，clamp 到 1..365。 */
export function normalizeDismissDays(days: unknown): number {
  const n = days === undefined || days === null || days === '' ? PRODUCT_METRICS_DISMISS_DAYS : Number(days);
  if (!Number.isFinite(n)) return PRODUCT_METRICS_DISMISS_DAYS;
  return Math.min(PRODUCT_METRICS_MAX_DISMISS_DAYS, Math.max(1, Math.trunc(n)));
}

interface AcceptedSample {
  acceptedAt: number;
  reworkCount: number;
  human: number;
  workspaceId: string | null;
}
interface ReviewSample {
  createdAt: number;
  passed: boolean;
}
interface DecisionSample {
  at: number;
  denied: boolean;
}

function buildWindowStats(samples: AcceptedSample[], reviews: ReviewSample[]): ProductMetricsWindowStats {
  let firstPass = 0;
  let reworked = 0;
  let human = 0;
  for (const s of samples) {
    if (s.reworkCount === 0) firstPass += 1;
    else reworked += 1;
    human += s.human;
  }
  let passed = 0;
  let failed = 0;
  for (const r of reviews) {
    if (r.passed) passed += 1;
    else failed += 1;
  }
  const accepted = samples.length;
  return {
    acceptedTasks: accepted,
    firstPassAcceptanceRate: ratio(firstPass, accepted),
    falseCompletionRate: ratio(failed, passed + failed),
    reworkRate: ratio(reworked, accepted),
    avgHumanInterventionsPerTask: ratio(human, accepted),
  };
}

/**
 * 北极星指标与"删减评审"数据：
 * 核心看 5 个指标——一次验收通过率、每任务人工介入次数、任务耗时、虚假完成率、高级配置使用率。
 * 所有指标都从现有任务/计划/事件数据推导，打开页面时即时计算，不额外采集。
 * 建议判定与窗口化指标只看当前时间窗口（默认近 30 天）的样本；窗口内已验收任务不足时回落到全部历史。
 */
export function computeProductMetrics(
  store: Store,
  now = Date.now(),
  opts: { windowDays?: number } = {}
): ProductMetrics {
  const tasks = store.listTaskSessionRows();
  const agents = store.listAgentRows();
  const eventsLog = new TaskEventLog(store);
  const taskIds = tasks.map((t) => t.id);
  eventsLog.primeProjected(taskIds);
  const batch = loadTaskBatchContext(store);
  const boards = [...batch.boards.values()];
  const eventStats = store.getTaskEventEngagementStats();
  const runStats = store.listTaskRunStats();
  const reviewArtifacts = new Map<string, Array<{ title: string; content: string; createdAt: number }>>();
  for (const art of store.listReviewArtifactsForTasks(taskIds)) {
    const list = reviewArtifacts.get(art.taskId);
    if (list) list.push(art);
    else reviewArtifacts.set(art.taskId, [art]);
  }
  const boardById = batch.boards;

  const windowDays = normalizeMetricsWindowDays(opts?.windowDays);
  const span = windowDays * DAY_MS;
  const since = now - span;
  const prevSince = since - span;
  let windowTotalTasks = 0;
  const acceptedSamples: AcceptedSample[] = [];
  const reviewSamples: ReviewSample[] = [];

  let awaitingAcceptance = 0;
  let delivered = 0;
  let cancelled = 0;
  let accepted = 0;
  let firstPassAccepted = 0;
  let reworked = 0;
  let totalHumanInterventions = 0;
  let interventionsOnDelivered = 0;
  let durationSum = 0;
  let durationCount = 0;
  let runsTotal = 0;
  let tasksWithRuns = 0;
  const kickoffTimes: number[] = [];
  let reviewPassedCount = 0;
  let reviewFailedCount = 0;
  let tasksOnDefaultBoard = 0;
  let tasksWithPlanEdits = 0;
  let tasksWithRework = 0;
  let advancedTasks = 0;
  let totalTasksWithBoard = 0;

  for (const t of tasks) {
    eventsLog.ensureProjected(t.id);
    const board = t.boardId ? boardById.get(t.boardId) ?? null : null;
    const info = buildPhaseInfoFromBatch(batch, t);
    const plan = batch.plans.get(t.id) ?? null;
    if (t.createdAt >= since && t.createdAt <= now) windowTotalTasks += 1;
    if (info.phase === 'awaiting_acceptance') awaitingAcceptance += 1;
    // 已完成（已验收）的任务计入 delivered 计数。
    if (info.phase === 'done') delivered += 1;
    if (info.phase === 'cancelled') cancelled += 1;
    const stats = eventStats.get(t.id);
    const human = stats?.human ?? 0;
    if (plan?.acceptedAt) {
      accepted += 1;
      const reworkCount = plan.reworkCount ?? 0;
      if (reworkCount === 0) firstPassAccepted += 1;
      if (reworkCount > 0) {
        reworked += 1;
        tasksWithRework += 1;
        advancedTasks += 1;
      }
      durationSum += Math.max(0, plan.acceptedAt - t.createdAt);
      durationCount += 1;
      acceptedSamples.push({ acceptedAt: plan.acceptedAt, reworkCount, human, workspaceId: t.workspaceId ?? null });
    }
    totalHumanInterventions += human;
    if (plan?.acceptedAt) interventionsOnDelivered += human;

    const runs = runStats.get(t.id);
    const runCount = runs?.count ?? 0;
    runsTotal += runCount;
    if (runCount > 0) {
      tasksWithRuns += 1;
      if (runs?.firstStartedAt !== null && runs?.firstStartedAt !== undefined) {
        kickoffTimes.push(Math.max(0, runs.firstStartedAt - t.createdAt));
      }
    }
    for (const art of reviewArtifacts.get(t.id) ?? []) {
      // 系统侧无效记录（验证子代理未提交结构化结论，passed=false 且 findings 为空）不是真实
      // 「AI 自报完成但验证未通过」，不计入验证评审样本：quality.reviewPassed/reviewFailed、
      // windowed.falseCompletionRate、上/下窗口与建议判定都同源跳过。旧格式产物（无结构化块，
      // parseVerificationRecord 返回 null）行为不变。
      if (isIncompleteVerificationRecord(parseVerificationRecord(art.content))) continue;
      const passed = reviewPassed(art);
      if (passed) reviewPassedCount += 1;
      else reviewFailedCount += 1;
      // 旧产物缺少时间戳时回退到任务创建时间，避免漏计。
      reviewSamples.push({ createdAt: art.createdAt > 0 ? art.createdAt : t.createdAt, passed });
    }
    if (stats?.edited) {
      tasksWithPlanEdits += 1;
      advancedTasks += 1;
    }
    if (board) {
      totalTasksWithBoard += 1;
      if (board.isDefault) tasksOnDefaultBoard += 1;
      else advancedTasks += 1;
    }
    // 取消的任务不计入已完成时长等，但保留在总数中。
  }

  const approvalsDecidedList = [
    ...store.listApprovals({ status: 'approved', limit: 500 }),
    ...store.listApprovals({ status: 'denied', limit: 500 }),
  ];
  const approvalsDecided = approvalsDecidedList.length;
  const approvalsDenied = approvalsDecidedList.filter((a) => a.status === 'denied').length;
  const decisionSamples: DecisionSample[] = approvalsDecidedList.map((a) => ({
    at: a.decidedAt !== null && a.decidedAt !== undefined ? a.decidedAt : a.createdAt,
    denied: a.status === 'denied',
  }));

  const total = tasks.length;
  const finished = total - cancelled - awaitingAcceptance;
  const boardsCustom = boards.filter((b) => !b.builtin).length;
  const agentsCustom = agents.filter((a) => !a.builtin).length;

  const inCurrent = (at: number): boolean => at >= since && at <= now;
  const inPrevious = (at: number): boolean => at >= prevSince && at < since;
  const currentAccepted = acceptedSamples.filter((s) => inCurrent(s.acceptedAt));
  const currentReviews = reviewSamples.filter((r) => inCurrent(r.createdAt));
  const currentDecisions = decisionSamples.filter((d) => inCurrent(d.at));
  const fallback = currentAccepted.length < PRODUCT_METRICS_MIN_ACCEPTED;
  const effectiveAccepted = fallback ? acceptedSamples : currentAccepted;
  const effectiveReviews = fallback ? reviewSamples : currentReviews;
  const effectiveDecisions = fallback ? decisionSamples : currentDecisions;
  const windowed = buildWindowStats(effectiveAccepted, effectiveReviews);
  const previousWindow = buildWindowStats(
    acceptedSamples.filter((s) => inPrevious(s.acceptedAt)),
    reviewSamples.filter((r) => inPrevious(r.createdAt))
  );
  const windowLabel = fallback
    ? `近 ${windowDays} 天仅 ${currentAccepted.length} 个已验收任务，样本不足，已改用全部历史（${acceptedSamples.length} 个）`
    : `近 ${windowDays} 天 · ${currentAccepted.length} 个已验收任务`;

  const metrics: ProductMetrics = {
    generatedAt: now,
    definitions: {
      firstPassAcceptanceRate: '一次通过验收的任务数 ÷ 已验收任务数（未被用户打回重做）',
      avgHumanInterventionsPerTask: '已验收任务的用户动作总数 ÷ 已验收任务数（用户消息、编辑/批准计划、批准/拒绝动作、追加指令、验收/打回）',
      avgTaskDurationMs: '已验收任务从创建到验收通过的平均耗时',
      falseCompletionRate: '验证未通过的评审数 ÷ 全部验证评审数（不含验证系统侧未提交结构化结论的无效记录）',
      medianTimeToKickoffMs: '任务创建到第一次模型运行开始的中位耗时',
      advancedConfigUsageRate: '使用非默认看板、手动编辑过计划或被用户打回过的任务占比',
      approvalBlockRate: '被用户拒绝的受控动作 ÷ 已决定的受控动作',
    },
    tasks: {
      total,
      active: total - delivered - cancelled,
      awaitingAcceptance,
      delivered,
      cancelled,
      finished,
    },
    quality: {
      firstPassAcceptanceRate: ratio(firstPassAccepted, accepted),
      firstPassAccepted,
      accepted,
      reworkRate: ratio(reworked, accepted),
      reworked,
      falseCompletionRate: ratio(reviewFailedCount, reviewPassedCount + reviewFailedCount),
      reviewPassed: reviewPassedCount,
      reviewFailed: reviewFailedCount,
      approvalsDecided,
      approvalsDenied,
      approvalBlockRate: ratio(approvalsDenied, approvalsDecided),
    },
    effort: {
      avgHumanInterventionsPerTask: ratio(interventionsOnDelivered, accepted),
      totalHumanInterventions,
      avgTaskDurationMs: ratio(durationSum, durationCount),
      medianTimeToKickoffMs: median(kickoffTimes),
      avgRunsPerTask: ratio(runsTotal, tasksWithRuns),
    },
    adoption: {
      boardsTotal: boards.length,
      boardsCustom,
      agentsTotal: agents.length,
      agentsCustom,
      tasksOnDefaultBoard,
      tasksWithPlanEdits,
      tasksWithRework,
      advancedConfigUsageRate: ratio(advancedTasks, totalTasksWithBoard),
    },
    window: {
      days: windowDays,
      since,
      acceptedTasks: currentAccepted.length,
      totalTasks: windowTotalTasks,
      fallback,
      label: windowLabel,
    },
    windowed,
    previousWindow,
    dismissedSuggestions: [],
    suggestions: [],
  };

  const candidates: ProductMetricsSuggestion[] = [];
  const decidedCount = effectiveDecisions.length;
  const deniedCount = effectiveDecisions.filter((d) => d.denied).length;
  if (decidedCount >= PRODUCT_METRICS_MIN_APPROVALS && deniedCount === 0) {
    candidates.push({
      id: 'approval-policy',
      title: '受控动作从未被拒绝',
      detail: `最近已决定的 ${decidedCount} 个受控动作全部被允许。可以复核「自主权限」中是否有类别可从"需要批准"放宽为"自动允许"，保留真正高风险的操作。`,
      sampleSize: decidedCount,
      action: { kind: 'jump', label: '去放宽自主权限', section: 'workstyle', anchor: 'asst-policy' },
    });
  }
  const reviewSampleCount = effectiveReviews.length;
  if (reviewSampleCount >= PRODUCT_METRICS_MIN_REVIEW_SAMPLES) {
    const failedReviews = effectiveReviews.filter((r) => !r.passed).length;
    const rate = ratio(failedReviews, reviewSampleCount);
    if (rate !== null && rate > 0.2) {
      const pct = (rate * 100).toFixed(0);
      candidates.push({
        id: 'false-completion',
        title: `验证未通过率 ${pct}%`,
        detail: `${fallback ? '全部历史' : `近 ${windowDays} 天`}的 ${reviewSampleCount} 次验证评审中有 ${failedReviews} 次未通过（${pct}%）。AI 自报完成但验证未通过的比例偏高。优先加强验证者规则或验收标准，而不是再增加更多角色。`,
        sampleSize: reviewSampleCount,
        action: { kind: 'create-task', label: '转成任务理清验证未通过' },
      });
    }
  }
  if (
    windowed.acceptedTasks >= PRODUCT_METRICS_MIN_ACCEPTED &&
    windowed.firstPassAcceptanceRate !== null &&
    windowed.firstPassAcceptanceRate < 0.6
  ) {
    const reworkedCount = effectiveAccepted.filter((s) => s.reworkCount > 0).length;
    const pct = (windowed.firstPassAcceptanceRate * 100).toFixed(0);
    candidates.push({
      id: 'low-first-pass',
      title: `一次通过率仅 ${pct}%`,
      detail: `${fallback ? '全部历史' : `近 ${windowDays} 天`}的 ${windowed.acceptedTasks} 个已验收任务中有 ${reworkedCount} 个被打回重做（一次通过率 ${pct}%）。验收标准可能不够明确：把反复出现的返工原因沉淀进验收标准与验证规则，或转成任务逐项收敛。`,
      sampleSize: windowed.acceptedTasks,
      action: { kind: 'create-task', label: '转成任务收敛验收标准' },
    });
  }
  if (total === 0) {
    candidates.push({
      id: 'no-data',
      title: '还没有任务数据',
      detail: '完成几个任务并验收后，这里会根据真实使用情况给出"哪些配置可以删"的建议。',
      sampleSize: 0,
    });
  }

  const dismissals = store.listMetricSuggestionDismissals(now);
  const dismissedById = new Map(dismissals.map((d) => [d.id, d]));
  for (const s of candidates) {
    const dismissed = dismissedById.get(s.id);
    if (dismissed) {
      metrics.dismissedSuggestions.push({ id: s.id, title: s.title, dismissedUntil: dismissed.dismissedUntil });
    } else {
      metrics.suggestions.push(s);
    }
  }
  return metrics;
}

/**
 * 为「把建议转成任务」挑选默认工作区：窗口内已验收任务中出现最多的 workspaceId；
 * 窗口内样本不足时与度量回落口径一致，改用全部历史已验收任务。
 */
export function pickMetricsWindowWorkspace(store: Store, now = Date.now(), opts: { windowDays?: number } = {}): string | null {
  const windowDays = normalizeMetricsWindowDays(opts?.windowDays);
  const span = windowDays * DAY_MS;
  const since = now - span;
  const batch = loadTaskBatchContext(store);
  const accepted: Array<{ acceptedAt: number; workspaceId: string }> = [];
  for (const t of store.listTaskSessionRows()) {
    const plan = batch.plans.get(t.id);
    if (!plan?.acceptedAt) continue;
    const workspaceId = String(t.workspaceId ?? '').trim();
    if (!workspaceId) continue;
    accepted.push({ acceptedAt: plan.acceptedAt, workspaceId });
  }
  const inWindow = accepted.filter((a) => a.acceptedAt >= since && a.acceptedAt <= now);
  const effective = inWindow.length >= PRODUCT_METRICS_MIN_ACCEPTED ? inWindow : accepted;
  const counts = new Map<string, number>();
  for (const a of effective) counts.set(a.workspaceId, (counts.get(a.workspaceId) ?? 0) + 1);
  let best: string | null = null;
  let bestCount = 0;
  for (const [id, count] of counts) {
    if (count > bestCount || (count === bestCount && best !== null && id < best)) {
      best = id;
      bestCount = count;
    }
  }
  return best;
}

