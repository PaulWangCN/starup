/**
 * StarUp 2.6 成本归因报表：把模型用量账本按「任务 / Agent / 模型 / 来源」聚合，
 * 结合任务预算与未定价/未归属调用，帮助判断钱花在哪里、哪些任务接近超支、哪些成本仍不可见。
 *
 * 纯只读汇总：不写库、不改任务状态，周期口径按调用时间过滤；任务预算为任务累计口径（由 budgetStatus 计算）。
 */
import { WebStore } from './store';
import { budgetStatus } from './budget';
import { listAgents } from './agents';
import { buildPhaseInfo } from './taskPhase';

export interface CostReportBudget {
  configured: boolean;
  exceeded: boolean;
  near: boolean;
  reasons: string[];
  warnings: string[];
  maxCostUsd: number;
  maxTokens: number;
  maxWallMinutes: number;
  spentCostUsd: number;
  spentTokens: number;
  spentMinutes: number;
  calls: number;
  unpricedCalls: number;
  costRatio: number | null;
  tokenRatio: number | null;
  timeRatio: number | null;
}

export interface CostReportTaskRow {
  taskId: string;
  title: string;
  /** 任务当前可见阶段标签（来自 buildPhaseInfo；找不到任务时为空）。 */
  phaseLabel: string;
  calls: number;
  promptTokens: number;
  completionTokens: number;
  cachedTokens: number;
  totalTokens: number;
  costUsd: number;
  pricedCalls: number;
  unpricedCalls: number;
  budget: CostReportBudget | null;
}

export interface CostReportAgentRow {
  agentId: string | null;
  name: string;
  enabled: boolean;
  calls: number;
  totalTokens: number;
  costUsd: number;
  unpricedCalls: number;
  taskCount: number;
  costShare: number;
}

export interface CostReportModelRow {
  provider: string;
  model: string;
  calls: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  cachedTokens: number;
  costUsd: number;
  pricedCalls: number;
  unpricedCalls: number;
  cacheRate: number;
  avgCostPer1kTokens: number;
  costShare: number;
}

export interface CostReportSourceRow {
  source: string;
  calls: number;
  totalTokens: number;
  costUsd: number;
  unpricedCalls: number;
  costShare: number;
}

export interface CostReportDayRow {
  day: string;
  calls: number;
  totalTokens: number;
  costUsd: number;
}

export interface CostReportAlert {
  kind: 'budget_exceeded' | 'budget_near' | 'unpriced' | 'untracked';
  taskId: string | null;
  title: string;
  detail: string;
}

export interface CostReport {
  days: number;
  since: number;
  generatedAt: number;
  totals: {
    calls: number;
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    cachedTokens: number;
    reasoningTokens: number;
    costUsd: number;
    pricedCalls: number;
    unpricedCalls: number;
    cacheRate: number;
    taskCount: number;
    agentCount: number;
    trackedCalls: number;
    untrackedCalls: number;
    costTrackedUsd: number;
    costUntrackedUsd: number;
    avgCostPerTaskUsd: number;
    avgCostPerCallUsd: number;
    budgetExceededCount: number;
    budgetNearCount: number;
  };
  byTask: CostReportTaskRow[];
  byAgent: CostReportAgentRow[];
  byModel: CostReportModelRow[];
  bySource: CostReportSourceRow[];
  byDay: CostReportDayRow[];
  alerts: CostReportAlert[];
}

interface Agg {
  calls: number;
  promptTokens: number;
  completionTokens: number;
  cachedTokens: number;
  totalTokens: number;
  costUsd: number;
  pricedCalls: number;
  unpricedCalls: number;
}

function emptyAgg(): Agg {
  return { calls: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, totalTokens: 0, costUsd: 0, pricedCalls: 0, unpricedCalls: 0 };
}

function addAgg(a: Agg, r: any): void {
  const prompt = Number(r?.promptTokens) || 0;
  const completion = Number(r?.completionTokens) || 0;
  const total = Number(r?.totalTokens) || prompt + completion;
  a.calls += 1;
  a.promptTokens += Math.max(0, prompt);
  a.completionTokens += Math.max(0, completion);
  a.cachedTokens += Math.max(0, Number(r?.cachedTokens) || 0);
  a.totalTokens += Math.max(0, total);
  const cost = Number(r?.costUsd);
  a.costUsd += Number.isFinite(cost) && cost > 0 ? cost : 0;
  if (r?.priced) a.pricedCalls += 1;
  else a.unpricedCalls += 1;
}

function roundCost(n: number): number {
  return Math.round((Number.isFinite(n) ? n : 0) * 1e8) / 1e8;
}

function share(part: number, total: number): number {
  return total > 0 ? Math.round((part / total) * 10000) / 10000 : 0;
}

function cacheRate(cached: number, prompt: number): number {
  return prompt > 0 ? Math.round((cached / prompt) * 10000) / 10000 : 0;
}

/**
 * 构建近 N 天成本归因报表。`days` 夹在 1..365；预算告警不受周期限制（只要任务配置了预算，
 * 即使本周期没有调用，超支/接近超支的任务也会出现在 byTask 与 alerts 中）。
 */
export function buildCostReport(store: WebStore, days = 30, now = Date.now()): CostReport {
  const safeDays = Math.min(Math.max(Math.floor(Number(days)) || 30, 1), 365);
  const since = now - safeDays * 86_400_000;
  const rows = store.listUsageSince(since, 200000) || [];

  let agents: Array<{ id: string; name: string; enabled: boolean }> = [];
  try {
    agents = (listAgents(store) || []).map((a) => ({ id: a.id, name: a.name, enabled: a.enabled }));
  } catch {
    agents = [];
  }
  const agentMap = new Map(agents.map((a) => [a.id, a]));

  const taskRows = store.listSessionRows('task') || [];
  const taskMap = new Map(taskRows.map((t) => [t.id, t]));

  const totalsAgg = emptyAgg();
  const byModelMap = new Map<string, Agg & { provider: string; model: string }>();
  const bySourceMap = new Map<string, Agg>();
  const byAgentMap = new Map<string, Agg & { taskIds: Set<string> }>();
  const byTaskMap = new Map<string, Agg>();
  const byDayMap = new Map<string, { day: string; calls: number; totalTokens: number; costUsd: number }>();
  let reasoningTokens = 0;
  let costTrackedUsd = 0;
  let costUntrackedUsd = 0;

  for (const r of rows) {
    addAgg(totalsAgg, r);
    reasoningTokens += Math.max(0, Number(r.reasoningTokens) || 0);
    const cost = Number(r.costUsd) > 0 && Number.isFinite(Number(r.costUsd)) ? Number(r.costUsd) : 0;

    const mk = `${r.provider || ''}\u0000${r.model || ''}`;
    let m = byModelMap.get(mk);
    if (!m) {
      m = { ...emptyAgg(), provider: r.provider || '', model: r.model || '' };
      byModelMap.set(mk, m);
    }
    addAgg(m, r);

    const source = r.source || 'chat';
    let s = bySourceMap.get(source);
    if (!s) {
      s = emptyAgg();
      bySourceMap.set(source, s);
    }
    addAgg(s, r);

    const agentKey = r.agentId || '__unassigned__';
    let a = byAgentMap.get(agentKey);
    if (!a) {
      a = { ...emptyAgg(), taskIds: new Set<string>() };
      byAgentMap.set(agentKey, a);
    }
    addAgg(a, r);
    if (r.taskId) a.taskIds.add(String(r.taskId));

    if (r.taskId) {
      costTrackedUsd += cost;
      let t = byTaskMap.get(String(r.taskId));
      if (!t) {
        t = emptyAgg();
        byTaskMap.set(String(r.taskId), t);
      }
      addAgg(t, r);
    } else {
      costUntrackedUsd += cost;
    }

    const day = new Date(Number(r.createdAt) || now).toISOString().slice(0, 10);
    const d = byDayMap.get(day) || { day, calls: 0, totalTokens: 0, costUsd: 0 };
    d.calls += 1;
    d.totalTokens += Math.max(0, Number(r.totalTokens) || (Number(r.promptTokens) || 0) + (Number(r.completionTokens) || 0));
    d.costUsd += cost;
    byDayMap.set(day, d);
  }

  totalsAgg.costUsd = roundCost(totalsAgg.costUsd);
  costTrackedUsd = roundCost(costTrackedUsd);
  costUntrackedUsd = roundCost(costUntrackedUsd);

  // ---- 按任务 ----
  const taskIds = new Set<string>([...byTaskMap.keys(), ...taskRows.filter((t) => t.budgetMaxCostUsd > 0 || t.budgetMaxTokens > 0 || t.budgetMaxWallMinutes > 0).map((t) => t.id)]);
  const byTask: CostReportTaskRow[] = [];
  let budgetExceededCount = 0;
  let budgetNearCount = 0;
  const budgetAlerts: CostReportAlert[] = [];
  for (const taskId of taskIds) {
    const row = taskMap.get(taskId);
    const agg = byTaskMap.get(taskId) || emptyAgg();
    const hasBudget = !!row && (row.budgetMaxCostUsd > 0 || row.budgetMaxTokens > 0 || row.budgetMaxWallMinutes > 0);
    let budget: CostReportBudget | null = null;
    let phaseLabel = '（任务已删除）';
    if (row) {
      try {
        const info = buildPhaseInfo(store, row);
        phaseLabel = info?.phaseLabel || '未知';
      } catch {
        phaseLabel = '未知';
      }
      if (hasBudget) {
        try {
          const b = budgetStatus(store, row, now);
          budget = {
            configured: b.configured,
            exceeded: b.exceeded,
            near: b.near,
            reasons: b.reasons,
            warnings: b.warnings,
            maxCostUsd: b.maxCostUsd,
            maxTokens: b.maxTokens,
            maxWallMinutes: b.maxWallMinutes,
            spentCostUsd: roundCost(b.spentCostUsd),
            spentTokens: b.spentTokens,
            spentMinutes: b.spentMinutes,
            calls: b.calls,
            unpricedCalls: b.unpricedCalls,
            costRatio: b.costRatio,
            tokenRatio: b.tokenRatio,
            timeRatio: b.timeRatio,
          };
          if (b.exceeded) budgetExceededCount += 1;
          else if (b.near) budgetNearCount += 1;
        } catch {
          budget = null;
        }
      }
    }
    if (agg.calls === 0 && !hasBudget) continue;
    byTask.push({
      taskId,
      title: row?.title || '（任务已删除）',
      phaseLabel,
      calls: agg.calls,
      promptTokens: agg.promptTokens,
      completionTokens: agg.completionTokens,
      cachedTokens: agg.cachedTokens,
      totalTokens: agg.totalTokens,
      costUsd: roundCost(agg.costUsd),
      pricedCalls: agg.pricedCalls,
      unpricedCalls: agg.unpricedCalls,
      budget,
    });
  }
  byTask.sort((x, y) => y.costUsd - x.costUsd || y.totalTokens - x.totalTokens || y.calls - x.calls || x.title.localeCompare(y.title));
  for (const t of byTask) {
    if (t.budget?.exceeded) {
      budgetAlerts.push({
        kind: 'budget_exceeded',
        taskId: t.taskId,
        title: `预算已触发：${t.title}`,
        detail: t.budget.reasons.join('；') || '任务累计用量已超过预算上限',
      });
    } else if (t.budget?.near) {
      budgetAlerts.push({
        kind: 'budget_near',
        taskId: t.taskId,
        title: `预算接近上限：${t.title}`,
        detail: t.budget.warnings.join('；') || '任务累计用量已使用 80% 以上预算',
      });
    }
  }

  // ---- 按 Agent ----
  const byAgent: CostReportAgentRow[] = [];
  for (const [key, agg] of byAgentMap) {
    const id = key === '__unassigned__' ? null : key;
    const info = id ? agentMap.get(id) : undefined;
    byAgent.push({
      agentId: id,
      name: id ? info?.name || `（已删除：${id}）` : '未归属 Agent',
      enabled: info?.enabled ?? false,
      calls: agg.calls,
      totalTokens: agg.totalTokens,
      costUsd: roundCost(agg.costUsd),
      unpricedCalls: agg.unpricedCalls,
      taskCount: agg.taskIds.size,
      costShare: share(agg.costUsd, totalsAgg.costUsd),
    });
  }
  for (const a of agents) {
    if (byAgentMap.has(a.id)) continue;
    byAgent.push({ agentId: a.id, name: a.name, enabled: a.enabled, calls: 0, totalTokens: 0, costUsd: 0, unpricedCalls: 0, taskCount: 0, costShare: 0 });
  }
  byAgent.sort((x, y) => y.costUsd - x.costUsd || y.totalTokens - x.totalTokens || y.calls - x.calls || x.name.localeCompare(y.name));

  // ---- 按模型 / 来源 / 日 ----
  const byModel: CostReportModelRow[] = [...byModelMap.values()]
    .map((m) => ({
      provider: m.provider,
      model: m.model,
      calls: m.calls,
      promptTokens: m.promptTokens,
      completionTokens: m.completionTokens,
      totalTokens: m.totalTokens,
      cachedTokens: m.cachedTokens,
      costUsd: roundCost(m.costUsd),
      pricedCalls: m.pricedCalls,
      unpricedCalls: m.unpricedCalls,
      cacheRate: cacheRate(m.cachedTokens, m.promptTokens),
      avgCostPer1kTokens: m.totalTokens > 0 ? Math.round((m.costUsd / m.totalTokens) * 1000 * 1e6) / 1e6 : 0,
      costShare: share(m.costUsd, totalsAgg.costUsd),
    }))
    .sort((x, y) => y.costUsd - x.costUsd || y.totalTokens - x.totalTokens || x.model.localeCompare(y.model));

  const bySource: CostReportSourceRow[] = [...bySourceMap.entries()]
    .map(([source, s]) => ({
      source,
      calls: s.calls,
      totalTokens: s.totalTokens,
      costUsd: roundCost(s.costUsd),
      unpricedCalls: s.unpricedCalls,
      costShare: share(s.costUsd, totalsAgg.costUsd),
    }))
    .sort((x, y) => y.costUsd - x.costUsd || y.totalTokens - x.totalTokens || x.source.localeCompare(y.source));

  const byDay: CostReportDayRow[] = [...byDayMap.values()]
    .map((d) => ({ ...d, costUsd: roundCost(d.costUsd) }))
    .sort((a, b) => a.day.localeCompare(b.day));

  const alerts: CostReportAlert[] = [...budgetAlerts];
  if (totalsAgg.unpricedCalls > 0) {
    alerts.push({
      kind: 'unpriced',
      taskId: null,
      title: `${totalsAgg.unpricedCalls} 次调用未定价`,
      detail: '未配置参考价格的调用按 $0 计入估算成本，实际账单可能更高；可在「模型」页补全输入/输出参考价。',
    });
  }
  if (totalsAgg.calls - (byTask.reduce((n, t) => n + t.calls, 0)) > 0) {
    const untracked = totalsAgg.calls - (byTask.reduce((n, t) => n + t.calls, 0));
    alerts.push({
      kind: 'untracked',
      taskId: null,
      title: `${untracked} 次调用未归属任务`,
      detail: '普通对话、标题生成或连通测试等调用没有任务 ID，只能按 Agent/模型归因；如需按任务核算，请从看板发起任务。',
    });
  }

  const trackedCalls = rows.filter((r) => !!r.taskId).length;
  const activeTaskCount = byTask.filter((t) => t.calls > 0).length;
  const activeAgentCount = byAgent.filter((a) => a.calls > 0).length;

  return {
    days: safeDays,
    since,
    generatedAt: now,
    totals: {
      calls: totalsAgg.calls,
      promptTokens: totalsAgg.promptTokens,
      completionTokens: totalsAgg.completionTokens,
      totalTokens: totalsAgg.totalTokens,
      cachedTokens: totalsAgg.cachedTokens,
      reasoningTokens,
      costUsd: totalsAgg.costUsd,
      pricedCalls: totalsAgg.pricedCalls,
      unpricedCalls: totalsAgg.unpricedCalls,
      cacheRate: cacheRate(totalsAgg.cachedTokens, totalsAgg.promptTokens),
      taskCount: activeTaskCount,
      agentCount: activeAgentCount,
      trackedCalls,
      untrackedCalls: totalsAgg.calls - trackedCalls,
      costTrackedUsd,
      costUntrackedUsd,
      avgCostPerTaskUsd: activeTaskCount > 0 ? roundCost(costTrackedUsd / activeTaskCount) : 0,
      avgCostPerCallUsd: totalsAgg.calls > 0 ? roundCost(totalsAgg.costUsd / totalsAgg.calls) : 0,
      budgetExceededCount,
      budgetNearCount,
    },
    byTask,
    byAgent,
    byModel,
    bySource,
    byDay,
    alerts,
  };
}

/**
 * 生成脱敏副本：隐藏任务标题/任务 ID 与 Agent 名称/ID，改用不带语义的序号；
 * 金额、用量、模型、阶段与告警结构保持不变，适合对外分享或贴到工单中。
 */
export function redactCostReport(report: CostReport): CostReport {
  const copy: CostReport = JSON.parse(JSON.stringify(report));
  const taskIds = new Map<string, string>();
  const taskLabels = new Map<string, string>();
  copy.byTask = copy.byTask.map((task, i) => {
    const label = `任务 #${i + 1}`;
    const maskedId = `redacted-task-${i + 1}`;
    taskIds.set(task.taskId, maskedId);
    taskLabels.set(task.taskId, label);
    return { ...task, taskId: maskedId, title: label };
  });
  copy.byAgent = copy.byAgent.map((agent, i) => {
    const unassigned = !agent.agentId && agent.name === '未归属 Agent';
    return {
      ...agent,
      agentId: agent.agentId ? `redacted-agent-${i + 1}` : null,
      name: unassigned ? '未归属 Agent' : `Agent #${i + 1}`,
    };
  });
  copy.alerts = copy.alerts.map((alert) => {
    if (!alert.taskId) return alert;
    const label = taskLabels.get(alert.taskId);
    const title = label
      ? alert.kind === 'budget_exceeded'
        ? `预算已触发：${label}`
        : alert.kind === 'budget_near'
          ? `预算接近上限：${label}`
          : alert.title
      : alert.title;
    return { ...alert, taskId: taskIds.get(alert.taskId) ?? 'redacted-task', title };
  });
  return copy;
}

/** 生成适合复制/存档的 Markdown 摘要（只含聚合数据，不含对话内容）。 */
export function renderCostReportMarkdown(report: CostReport): string {
  const t = report.totals;
  const lines: string[] = [];
  const usd = (n: number) => `$${n.toFixed(n > 0 && n < 0.01 ? 5 : 4)}`;
  lines.push(`# StarUp 成本归因报表（近 ${report.days} 天）`);
  lines.push('');
  lines.push(`- 生成时间：${new Date(report.generatedAt).toISOString()}`);
  lines.push(`- 调用 ${t.calls} 次 · 合计 ${t.totalTokens} tokens · 估算成本 ${usd(t.costUsd)}（已定价 ${t.pricedCalls} / 未定价 ${t.unpricedCalls}）`);
  lines.push(`- 缓存命中率 ${(t.cacheRate * 100).toFixed(1)}% · 任务 ${t.taskCount} 个 · Agent ${t.agentCount} 个 · 平均每任务 ${usd(t.avgCostPerTaskUsd)}`);
  lines.push('');
  if (report.alerts.length) {
    lines.push('## 需要关注');
    for (const a of report.alerts) lines.push(`- **${a.title}**：${a.detail}`);
    lines.push('');
  }
  lines.push('## 按任务');
  lines.push('| 任务 | 阶段 | 调用 | Tokens | 估算成本 | 预算 |');
  lines.push('| --- | --- | --- | --- | --- | --- |');
  for (const task of report.byTask.slice(0, 20)) {
    const budget = task.budget ? (task.budget.exceeded ? '已触发' : task.budget.near ? '接近上限' : '正常') : '未设置';
    lines.push(`| ${task.title.replace(/\|/g, '\\|')} | ${task.phaseLabel} | ${task.calls} | ${task.totalTokens} | ${usd(task.costUsd)} | ${budget} |`);
  }
  lines.push('');
  lines.push('## 按 Agent');
  for (const a of report.byAgent.filter((x) => x.calls > 0)) lines.push(`- ${a.name}：${a.calls} 次 · ${a.totalTokens} tokens · ${usd(a.costUsd)}（${(a.costShare * 100).toFixed(1)}%）`);
  lines.push('');
  lines.push('## 按模型');
  for (const m of report.byModel) lines.push(`- ${m.provider} / ${m.model}：${m.calls} 次 · ${m.totalTokens} tokens · ${usd(m.costUsd)}（${(m.costShare * 100).toFixed(1)}%）`);
  return lines.join('\n');
}

/** CSV 单元格：双引号转义，并防止以 = + - @ 开头的文本被表格软件当作公式执行。 */
function csvCell(value: string | number): string {
  let text = String(value ?? '');
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/** 按任务导出 CSV（含阶段、用量、成本与预算状态），可直接用 Excel / 表格软件打开。 */
export function renderCostReportCsv(report: CostReport): string {
  const header = ['任务', '阶段', '调用次数', 'Tokens', '估算成本(USD)', '已定价调用', '未定价调用', '预算状态', '预算上限(USD)'];
  const rows = report.byTask.map((task) => [
    task.title,
    task.phaseLabel,
    task.calls,
    task.totalTokens,
    task.costUsd.toFixed(6),
    task.pricedCalls,
    task.unpricedCalls,
    !task.budget || !task.budget.configured ? '未设置' : task.budget.exceeded ? '已超预算' : task.budget.near ? '接近上限' : '预算内',
    task.budget?.maxCostUsd ? task.budget.maxCostUsd.toFixed(6) : '',
  ]);
  return [header, ...rows].map((row) => row.map(csvCell).join(',')).join('\r\n') + '\r\n';
}
