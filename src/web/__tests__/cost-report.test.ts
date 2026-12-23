/**
 * 成本归因报表纯逻辑测试：任务/Agent/模型/来源聚合、未定价与未归属告警、预算触发任务兜底、Markdown 摘要。
 */
import { WebStore } from '../store';
import { SessionRow } from '../types';
import {
  buildCostReport,
  redactCostReport,
  renderCostReportCsv,
  renderCostReportMarkdown,
} from '../costReport';

const NOW = Date.UTC(2026, 11, 23, 10, 0, 0);

function usage(overrides: Record<string, any> = {}): any {
  return {
    id: 'u-' + Math.random().toString(36).slice(2),
    sessionId: 'task-1',
    runId: 'run-1',
    taskId: 'task-1',
    agentId: 'agent-a',
    configId: 'cfg-1',
    provider: 'deepseek',
    model: 'deepseek-chat',
    protocol: 'openai',
    promptTokens: 1000,
    completionTokens: 500,
    totalTokens: 1500,
    cachedTokens: 400,
    reasoningTokens: 0,
    costUsd: 0.01,
    priced: true,
    source: 'task',
    createdAt: NOW - 3600_000,
    ...overrides,
  };
}

function taskRow(overrides: Partial<SessionRow> = {}): SessionRow {
  return {
    id: 'task-1',
    kind: 'task',
    title: '成本报表任务',
    description: '',
    workspaceId: null,
    workspacePath: null,
    agentId: 'agent-a',
    cwd: 'D:\\workspace\\x',
    isolation: false,
    gitMode: 'direct',
    branch: null,
    baseBranch: null,
    worktreeId: null,
    modelConfigId: null,
    modelId: null,
    taskStatus: 'developing',
    taskOrder: 1,
    statusChangedAt: NOW,
    boardId: null,
    autoFlow: true,
    parentTaskId: null,
    planStepId: null,
    budgetMaxCostUsd: 0,
    budgetMaxTokens: 0,
    budgetMaxWallMinutes: 0,
    archivedAt: null,
    createdAt: NOW - 7200_000,
    updatedAt: NOW,
    lastMessageAt: NOW,
    ...overrides,
  } as SessionRow;
}

interface FakeStoreOpts {
  period?: any[];
  allByTask?: Record<string, any[]>;
  tasks?: SessionRow[];
  agents?: Array<{ id: string; name: string; enabled: boolean }>;
}

function fakeStore(opts: FakeStoreOpts): WebStore {
  const tasks = opts.tasks ?? [taskRow()];
  const agents = opts.agents ?? [
    { id: 'agent-a', name: '主控工程师', enabled: true },
    { id: 'agent-b', name: '测试工程师', enabled: true },
  ];
  return {
    listUsageSince: () => opts.period ?? [],
    listSessionRows: (kind?: string) => (kind === 'task' ? tasks : []),
    listUsageByTask: (taskId: string) => opts.allByTask?.[taskId] ?? (opts.period ?? []).filter((u: any) => u.taskId === taskId),
    listTaskRuns: () => [],
    listAgentRows: () => agents.map((a) => ({ ...a, builtin: false })),
    countSessionsByAgent: () => 0,
    listBoardRows: () => [],
    getBoardRow: () => null,
    getTaskPlan: () => null,
    listPlanSteps: () => [],
    countPendingApprovals: () => 0,
  } as unknown as WebStore;
}

describe('成本归因报表：聚合', () => {
  test('空数据返回零值且无告警', () => {
    const r = buildCostReport(fakeStore({ period: [], agents: [] }), 7, NOW);
    expect(r.days).toBe(7);
    expect(r.totals.calls).toBe(0);
    expect(r.totals.costUsd).toBe(0);
    expect(r.byTask).toEqual([]);
    expect(r.alerts).toEqual([]);
  });

  test('按任务/Agent/模型/来源/日聚合，未定价与未归属调用不丢账', () => {
    const rows = [
      usage({ taskId: 'task-1', agentId: 'agent-a', costUsd: 0.02, promptTokens: 1000, completionTokens: 500, totalTokens: 1500, cachedTokens: 400 }),
      usage({ taskId: 'task-1', agentId: 'agent-a', model: 'deepseek-reasoner', provider: 'deepseek', costUsd: 0, priced: false, source: 'workflow', promptTokens: 2000, completionTokens: 1000, totalTokens: 3000, createdAt: NOW - 2 * 3600_000 }),
      usage({ taskId: null, sessionId: 'chat-1', agentId: 'agent-b', costUsd: 0.03, source: 'chat', promptTokens: 500, completionTokens: 500, totalTokens: 1000, createdAt: NOW - 90_000_000 }),
      usage({ taskId: 'task-2', agentId: null, costUsd: 0.04, source: 'plan', promptTokens: 0, completionTokens: 0, totalTokens: 2000, cachedTokens: 0, sessionId: 'deleted-task', createdAt: NOW - 20_000_000 }),
    ];
    const store = fakeStore({
      period: rows,
      tasks: [taskRow(), taskRow({ id: 'task-2', title: '另一个任务', agentId: 'agent-a' })],
    });
    const r = buildCostReport(store, 30, NOW);
    expect(r.totals.calls).toBe(4);
    expect(r.totals.costUsd).toBeCloseTo(0.09, 8);
    expect(r.totals.unpricedCalls).toBe(1);
    expect(r.totals.pricedCalls).toBe(3);
    expect(r.totals.trackedCalls).toBe(3);
    expect(r.totals.untrackedCalls).toBe(1);
    expect(r.totals.totalTokens).toBe(7500);
    // cachedTokens: 行1 400 + 行2 0 + 行3 默认 400 + 行4 0 = 1200；prompt 合计 3500
    expect(r.totals.cacheRate).toBeCloseTo(1200 / 3500, 4);
    expect(r.totals.taskCount).toBe(2);
    // agent-a、agent-b 以及未归属 Agent 综合行
    expect(r.totals.agentCount).toBe(3);
    expect(r.totals.costTrackedUsd).toBeCloseTo(0.06, 8);
    expect(r.totals.costUntrackedUsd).toBeCloseTo(0.03, 8);

    const task1 = r.byTask.find((t) => t.taskId === 'task-1')!;
    expect(task1.calls).toBe(2);
    expect(task1.totalTokens).toBe(4500);
    expect(task1.costUsd).toBeCloseTo(0.02, 8);
    expect(task1.unpricedCalls).toBe(1);
    // 按成本排序：task-2(0.04) 在 task-1(0.02) 之前
    expect(r.byTask[0].taskId).toBe('task-2');

    const a = r.byAgent.find((x) => x.agentId === 'agent-a')!;
    expect(a.name).toBe('主控工程师');
    expect(a.calls).toBe(2);
    expect(a.costUsd).toBeCloseTo(0.02, 8);
    expect(a.taskCount).toBe(1);
    const b = r.byAgent.find((x) => x.agentId === 'agent-b')!;
    expect(b.calls).toBe(1);
    expect(b.costUsd).toBeCloseTo(0.03, 8);
    const unassigned = r.byAgent.find((x) => x.agentId === null)!;
    expect(unassigned.name).toBe('未归属 Agent');
    expect(unassigned.calls).toBe(1);

    const model = r.byModel.find((m) => m.model === 'deepseek-chat')!;
    expect(model.calls).toBe(3);
    expect(model.unpricedCalls).toBe(0);
    expect(model.costShare).toBeCloseTo(0.09 / 0.09, 4);
    const reasoner = r.byModel.find((m) => m.model === 'deepseek-reasoner')!;
    expect(reasoner.costUsd).toBe(0);
    expect(reasoner.unpricedCalls).toBe(1);

    expect(r.bySource.map((s) => s.source)).toEqual(expect.arrayContaining(['task', 'workflow', 'chat', 'plan']));
    expect(r.byDay.length).toBeGreaterThanOrEqual(2);
    expect(r.alerts.some((x) => x.kind === 'unpriced')).toBe(true);
    expect(r.alerts.some((x) => x.kind === 'untracked' && x.title.includes('1 次'))).toBe(true);
  });
});

describe('成本归因报表：预算与告警', () => {
  test('周期内无调用但任务累计预算已触发/接近上限时仍列出并告警', () => {
    const over = taskRow({ id: 'task-over', title: '超支任务', budgetMaxCostUsd: 0.5 });
    const near = taskRow({ id: 'task-near', title: '接近上限任务', budgetMaxCostUsd: 1 });
    const store = fakeStore({
      period: [],
      tasks: [over, near],
      allByTask: {
        'task-over': [usage({ taskId: 'task-over', costUsd: 0.6 })],
        'task-near': [usage({ taskId: 'task-near', costUsd: 0.9 })],
      },
    });
    const r = buildCostReport(store, 7, NOW);
    expect(r.byTask.map((t) => t.taskId).sort()).toEqual(['task-near', 'task-over']);
    const overRow = r.byTask.find((t) => t.taskId === 'task-over')!;
    expect(overRow.calls).toBe(0);
    expect(overRow.budget?.configured).toBe(true);
    expect(overRow.budget?.exceeded).toBe(true);
    expect(overRow.budget?.spentCostUsd).toBeCloseTo(0.6, 8);
    expect(overRow.phaseLabel).toBeTruthy();
    expect(r.totals.budgetExceededCount).toBe(1);
    expect(r.totals.budgetNearCount).toBe(1);
    expect(r.alerts.some((x) => x.kind === 'budget_exceeded' && x.taskId === 'task-over')).toBe(true);
    expect(r.alerts.some((x) => x.kind === 'budget_near' && x.taskId === 'task-near')).toBe(true);
  });

  test('未设置预算且周期内无调用的任务不出现在报表中', () => {
    const idle = taskRow({ id: 'task-idle', title: '空闲任务' });
    const r = buildCostReport(fakeStore({ period: [], tasks: [idle] }), 30, NOW);
    expect(r.byTask).toEqual([]);
    expect(r.totals.taskCount).toBe(0);
  });

  test('days 参数被限制在 1..365，Markdown 摘要包含告警与表格', () => {
    const rows = [usage({ taskId: 'task-1', costUsd: 0.02 }), usage({ taskId: null, sessionId: 'c', costUsd: 0, priced: false, source: 'chat' })];
    const r = buildCostReport(fakeStore({ period: rows }), 9999, NOW);
    expect(r.days).toBe(365);
    expect(buildCostReport(fakeStore({ period: rows }), -10, NOW).days).toBe(1);
    const md = renderCostReportMarkdown(r);
    expect(md).toContain('# StarUp 成本归因报表（近 365 天）');
    expect(md).toContain('未定价');
    expect(md).toContain('## 按任务');
    expect(md).toContain('成本报表任务');
  });

  test('脱敏副本隐藏任务标题、任务 ID 与 Agent 名称，同时保留数字与告警结构', () => {
    const tasks = [
      taskRow({ id: 'task-secret-a', title: '机密收购计划 Alpha', budgetMaxCostUsd: 0.05 }),
      taskRow({ id: 'task-secret-b', title: '=SUM(A1:A2) 报表' }),
    ];
    const rows = [
      usage({ taskId: 'task-secret-a', agentId: 'agent-a', costUsd: 0.08, source: 'step' }),
      usage({ taskId: 'task-secret-b', agentId: 'agent-b', costUsd: 0.02, source: 'step' }),
    ];
    const original = buildCostReport(fakeStore({ period: rows, tasks }), 30, NOW);
    const redacted = redactCostReport(original);
    const markdown = renderCostReportMarkdown(redacted);
    expect(markdown).toContain('任务 #1');
    expect(markdown).not.toContain('机密收购计划');
    expect(markdown).not.toContain('task-secret');
    expect(markdown).not.toContain('主控工程师');
    expect(markdown).not.toContain('agent-a');
    expect(redacted.totals.costUsd).toBeCloseTo(original.totals.costUsd, 8);
    expect(redacted.byTask.map((t) => t.calls)).toEqual(original.byTask.map((t) => t.calls));
    const alert = redacted.alerts.find((a) => a.kind === 'budget_exceeded')!;
    expect(alert.title).toContain('任务 #');
    expect(alert.taskId).toMatch(/^redacted-task-/);
    expect(alert.detail).not.toContain('机密收购计划');
  });

  test('CSV 导出包含任务用量与预算列，并对公式注入做前缀转义', () => {
    const tasks = [
      taskRow({ id: 'task-secret-a', title: '普通任务', budgetMaxCostUsd: 0.05 }),
      taskRow({ id: 'task-secret-b', title: '=SUM(A1:A2) 报表' }),
    ];
    const rows = [
      usage({ taskId: 'task-secret-a', costUsd: 0.08, source: 'step' }),
      usage({ taskId: 'task-secret-b', costUsd: 0.02, source: 'step' }),
    ];
    const report = buildCostReport(fakeStore({ period: rows, tasks }), 30, NOW);
    const csv = renderCostReportCsv(redactCostReport(report));
    const lines = csv.trim().split(/\r?\n/);
    expect(lines[0]).toContain('任务,阶段,调用次数,Tokens,估算成本(USD)');
    expect(lines[1]).toContain('任务 #1');
    expect(csv).not.toContain('task-secret');
    expect(csv).not.toContain('=SUM');
    const rawCsv = renderCostReportCsv(report);
    expect(rawCsv).toContain("'=SUM(A1:A2) 报表");
    expect(rawCsv).toContain('0.080000');
  });
});
