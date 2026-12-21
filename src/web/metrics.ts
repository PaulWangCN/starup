import { Store } from './store';
import { buildPhaseInfo } from './taskPhase';
import { reviewPassed, TaskEventLog } from './taskEvents';
import { ProductMetrics, SessionRow } from './types';

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? Math.round((sorted[mid - 1] + sorted[mid]) / 2) : sorted[mid];
}
function avg(total: number, count: number): number | null {
  return count > 0 ? total / count : null;
}
function ratio(num: number, den: number): number | null {
  return den > 0 ? num / den : null;
}

/**
 * 北极星指标与"删减评审"数据：
 * 核心看 5 个指标——一次验收通过率、每任务人工介入次数、任务耗时、虚假完成率、高级配置使用率。
 * 所有指标都从现有任务/计划/事件数据推导，打开页面时即时计算，不额外采集。
 */
export function computeProductMetrics(store: Store, now = Date.now()): ProductMetrics {
  const tasks = store.listTaskSessionRows();
  const boards = store.listBoardRows();
  const agents = store.listAgentRows();
  const eventsLog = new TaskEventLog(store);
  const byId = new Map<string, SessionRow>(tasks.map((t) => [t.id, t]));
  const boardById = new Map(boards.map((b) => [b.id, b]));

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
    const info = buildPhaseInfo(store, t);
    const plan = store.getTaskPlan(t.id);
    if (info.phase === 'awaiting_acceptance') awaitingAcceptance += 1;
    if (info.phase === 'delivered') delivered += 1;
    if (info.phase === 'cancelled') cancelled += 1;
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
    }
    const events = store.listTaskEvents(t.id);
    const human = events.filter(
      (e) =>
        e.actorKind === 'user' &&
        !['task_created', 'task_created'].includes(e.type) &&
        ['user_message', 'plan_edited', 'plan_regenerated', 'plan_approved', 'rework_requested', 'approval_decided', 'instruction_added', 'accepted', 'paused', 'resumed'].includes(e.type)
    ).length;
    totalHumanInterventions += human;
    if (plan?.acceptedAt) interventionsOnDelivered += human;

    const runs = store.listTaskRuns(t.id);
    runsTotal += runs.length;
    if (runs.length > 0) {
      tasksWithRuns += 1;
      kickoffTimes.push(Math.max(0, Math.min(...runs.map((r) => r.startedAt)) - t.createdAt));
    }
    for (const art of store.listTaskArtifacts(t.id)) {
      if (art.type !== 'review') continue;
      if (reviewPassed(art)) reviewPassedCount += 1;
      else reviewFailedCount += 1;
    }
    const edited = events.some((e) => e.type === 'plan_edited');
    if (edited) {
      tasksWithPlanEdits += 1;
      advancedTasks += 1;
    }
    if (board) {
      totalTasksWithBoard += 1;
      if (board.isDefault) tasksOnDefaultBoard += 1;
      else advancedTasks += 1;
    }
    // 取消的任务不计入已交付时长等，但保留在总数中。
  }

  const approvalsDecidedList = [
    ...store.listApprovals({ status: 'approved', limit: 500 }),
    ...store.listApprovals({ status: 'denied', limit: 500 }),
  ];
  const approvalsDecided = approvalsDecidedList.length;
  const approvalsDenied = approvalsDecidedList.filter((a) => a.status === 'denied').length;

  const total = tasks.length;
  const finished = total - cancelled - awaitingAcceptance;
  const boardsCustom = boards.filter((b) => !b.builtin).length;
  const agentsCustom = agents.filter((a) => !a.builtin).length;

  const usedAgents = new Set<string>();
  for (const b of boards) for (const id of b.agentIds) usedAgents.add(id);
  for (const t of tasks) usedAgents.add(t.agentId);
  const unusedCustomAgents = agents.filter((a) => !a.builtin && !usedAgents.has(a.id));
  const unusedCustomBoards = boards.filter((b) => !b.builtin && (b.taskCount ?? 0) === 0);

  const metrics: ProductMetrics = {
    generatedAt: now,
    definitions: {
      firstPassAcceptanceRate: '一次通过验收的任务数 ÷ 已验收任务数（未被用户打回重做）',
      avgHumanInterventionsPerTask: '已验收任务的用户动作总数 ÷ 已验收任务数（用户消息、编辑/批准计划、批准/拒绝动作、追加指令、验收/打回）',
      avgTaskDurationMs: '已验收任务从创建到验收通过的平均耗时',
      falseCompletionRate: '验证未通过的评审数 ÷ 全部验证评审数（验证者判定未通过的比例）',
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
    suggestions: [],
  };

  const suggestions: ProductMetrics['suggestions'] = [];
  if (unusedCustomBoards.length > 0) {
    suggestions.push({
      id: 'unused-boards',
      title: `${unusedCustomBoards.length} 个自定义看板没有任务`,
      detail: `「${unusedCustomBoards.map((b) => b.name).join('」「')}」从未被任务使用。可考虑下线或在「看板设置 → 高级」里折叠，减少新成员的选择负担。`,
    });
  }
  if (unusedCustomAgents.length > 0) {
    suggestions.push({
      id: 'unused-agents',
      title: `${unusedCustomAgents.length} 个自定义 Agent 未参与任何看板或任务`,
      detail: `「${unusedCustomAgents.map((a) => a.name).join('」「')}」当前没有实际参与研发。保留的每个角色都会增加理解成本，建议停用或合并进验证者/主控。`,
    });
  }
  if (total > 0 && tasksWithPlanEdits === 0) {
    suggestions.push({
      id: 'plan-edits',
      title: '计划从未被人工修改过',
      detail: '如果连续多个任务都不需要改计划，说明主控的计划质量足够好，可以评估把新看板的计划确认改为自动批准，再省一次点击。',
    });
  }
  if (approvalsDecided >= 5 && approvalsDenied === 0) {
    suggestions.push({
      id: 'approval-policy',
      title: '受控动作从未被拒绝',
      detail: `最近已决定的 ${approvalsDecided} 个受控动作全部被允许。可以复核「自主权限」中是否有类别可从"需要批准"放宽为"自动允许"，保留真正高风险的操作。`,
    });
  }
  if (metrics.quality.falseCompletionRate !== null && metrics.quality.falseCompletionRate > 0.2) {
    suggestions.push({
      id: 'false-completion',
      title: `验证未通过率 ${(metrics.quality.falseCompletionRate * 100).toFixed(0)}%`,
      detail: 'AI 自报完成但验证未通过的比例偏高。优先加强验证者规则或验收标准，而不是再增加更多角色。',
    });
  }
  if (metrics.adoption.advancedConfigUsageRate !== null && metrics.adoption.advancedConfigUsageRate < 0.15 && boardsCustom > 0) {
    suggestions.push({
      id: 'advanced-config',
      title: '高级配置使用率低',
      detail: `只有 ${(metrics.adoption.advancedConfigUsageRate * 100).toFixed(0)}% 的任务用到了自定义看板/计划编辑/打回。建议默认隐藏看板阶段、角色池、预算等设置，只对需要的团队展开。`,
    });
  }
  if (total === 0) {
    suggestions.push({
      id: 'no-data',
      title: '还没有任务数据',
      detail: '完成几个任务并验收后，这里会根据真实使用情况给出"哪些配置可以删"的建议。',
    });
  }
  metrics.suggestions = suggestions;
  return metrics;
}
