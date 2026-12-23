/**
 * 任务预算护栏的纯逻辑测试：输入校验、费用/Token/时长三项汇总与预警、未定价调用提示。
 */
import { WebStore } from '../store';
import { SessionRow } from '../types';
import {
  BUDGET_EXCEEDED_PREFIX,
  budgetBlockMessage,
  budgetStatus,
  limitsOf,
  normalizeBudgetInput,
  NEAR_BUDGET_RATIO,
} from '../budget';

function taskRow(overrides: Partial<SessionRow> = {}): SessionRow {
  return {
    id: 'task-1',
    kind: 'task',
    title: '预算测试任务',
    status: 'discussion',
    mode: 'build',
    agentId: 'builtin-assistant',
    parentTaskId: null,
    createdAt: 0,
    updatedAt: 0,
    budgetMaxCostUsd: 1,
    budgetMaxTokens: 1000,
    budgetMaxWallMinutes: 10,
    ...overrides,
  } as SessionRow;
}

describe('任务预算：输入归一化', () => {
  test('空值/缺省归零，表示不限制', () => {
    expect(normalizeBudgetInput('maxCostUsd', undefined)).toBe(0);
    expect(normalizeBudgetInput('maxCostUsd', '')).toBe(0);
    expect(normalizeBudgetInput('maxTokens', null)).toBe(0);
    expect(normalizeBudgetInput('maxWallMinutes', '  ')).toBe(0);
  });

  test('合法数值按字段精度归一', () => {
    expect(normalizeBudgetInput('maxCostUsd', '1.23456789')).toBe(1.234568);
    expect(normalizeBudgetInput('maxTokens', '2500')).toBe(2500);
    expect(normalizeBudgetInput('maxWallMinutes', '12.345')).toBe(12.35);
    expect(normalizeBudgetInput('maxWallMinutes', 0)).toBe(0);
  });

  test.each([
    ['maxCostUsd', -0.01, '费用预算'],
    ['maxCostUsd', 'abc', '费用预算'],
    ['maxCostUsd', Infinity, '费用预算'],
    ['maxCostUsd', 1_000_001, '费用预算过大'],
    ['maxTokens', 1.5, 'Token 预算必须是整数'],
    ['maxTokens', -1, 'Token 预算'],
    ['maxTokens', 1_000_000_000_001, 'Token 预算过大'],
    ['maxWallMinutes', 'NaN', '时长预算'],
    ['maxWallMinutes', 1_000_001, '时长预算过大'],
  ])('非法值拒绝：%s = %p', (kind, raw, expected) => {
    expect(() => normalizeBudgetInput(kind as any, raw)).toThrow(expected as string);
  });

  test('limitsOf 容忍脏数据并取非负值', () => {
    const limits = limitsOf({ budgetMaxCostUsd: NaN, budgetMaxTokens: 12.6, budgetMaxWallMinutes: -3 } as any);
    expect(limits).toEqual({ maxCostUsd: 0, maxTokens: 13, maxWallMinutes: 0 });
  });
});

describe('任务预算：状态汇总', () => {
  test('未配置预算：不算超限，仍返回已花费与调用次数', () => {
    const store = {
      listUsageByTask: () => [
        { totalTokens: 600, costUsd: 0.4, priced: true },
        { totalTokens: 400, costUsd: 0, priced: false },
      ],
      listTaskRuns: () => [{ startedAt: 0, finishedAt: 0, status: 'completed' }],
    } as unknown as WebStore;
    const status = budgetStatus(store, taskRow({ budgetMaxCostUsd: 0, budgetMaxTokens: 0, budgetMaxWallMinutes: 0 }));
    expect(status.configured).toBe(false);
    expect(status.exceeded).toBe(false);
    expect(status.near).toBe(false);
    expect(status.spentTokens).toBe(1000);
    expect(status.spentCostUsd).toBe(0.4);
    expect(status.calls).toBe(2);
    expect(status.pricedCalls).toBe(1);
    expect(status.unpricedCalls).toBe(1);
    expect(status.costRatio).toBeNull();
    // 未配置费用上限时不应提示未定价风险
    expect(status.warnings).toEqual([]);
  });

  test('接近上限：near=true 且给出百分比预警', () => {
    const store = {
      listUsageByTask: () => [{ totalTokens: 800, costUsd: 0.8, priced: true }],
      listTaskRuns: () => [{ startedAt: 1000, finishedAt: 1000 + 8 * 60000, status: 'completed' }],
    } as unknown as WebStore;
    const status = budgetStatus(store, taskRow());
    expect(status.configured).toBe(true);
    expect(status.exceeded).toBe(false);
    expect(status.near).toBe(true);
    expect(status.costRatio).toBeCloseTo(0.8);
    expect(status.tokenRatio).toBeCloseTo(NEAR_BUDGET_RATIO);
    expect(status.timeRatio).toBeCloseTo(0.8);
    expect(status.warnings).toEqual(
      expect.arrayContaining([
        expect.stringContaining('费用已用 80%'),
        expect.stringContaining('Token 已用 80%'),
        expect.stringContaining('执行时长已用 80%'),
      ])
    );
    expect(status.reasons).toEqual([]);
  });

  test('任一维度达到上限即 exceeded，并列出对应原因', () => {
    const store = {
      listUsageByTask: () => [
        { totalTokens: 1000, costUsd: 1.2, priced: true },
        { totalTokens: 10, costUsd: 0, priced: false },
      ],
      listTaskRuns: () => [{ startedAt: 1000, finishedAt: 1000 + 11 * 60000, status: 'completed' }],
    } as unknown as WebStore;
    const status = budgetStatus(store, taskRow());
    expect(status.exceeded).toBe(true);
    expect(status.near).toBe(false);
    expect(status.reasons.length).toBe(4);
    expect(status.reasons.join('|')).toContain('费用已达上限');
    expect(status.reasons.join('|')).toContain('Token 已达上限');
    expect(status.reasons.join('|')).toContain('执行时长已达上限');
    expect(status.reasons.join('|')).toContain('费用预算无法确认');
    expect(status.reasons.join('|')).toContain('含 1 次未定价调用');
    // 未定价调用是失败关闭原因，不再同时当作“预警”重复提示
    expect(status.warnings.join('|')).not.toContain('未定价');
  });

  test('只设费用上限且调用未定价：不当作 $0 放行，也不触发虚假的 80% 预警', () => {
    const store = {
      listUsageByTask: () => [{ totalTokens: 100, costUsd: 0, priced: false }],
      listTaskRuns: () => [{ startedAt: 1000, finishedAt: 2000, status: 'completed' }],
    } as unknown as WebStore;
    const status = budgetStatus(store, taskRow({ budgetMaxCostUsd: 1, budgetMaxTokens: 0, budgetMaxWallMinutes: 0 }));
    expect(status.configured).toBe(true);
    expect(status.exceeded).toBe(true);
    expect(status.spentCostUsd).toBe(0);
    expect(status.costRatio).toBe(0);
    expect(status.near).toBe(false);
    expect(status.warnings).toEqual([]);
    expect(status.reasons.join('|')).toContain('费用预算无法确认');
    expect(status.reasons.join('|')).toContain('补全模型单价或改用 Token / 时长上限');
  });

  test('只设费用上限既有已定价又有未定价调用：已定价部分再低也不得放行', () => {
    const store = {
      listUsageByTask: () => [
        { totalTokens: 100, costUsd: 0.1, priced: true },
        { totalTokens: 100, costUsd: 0, priced: false },
      ],
      listTaskRuns: () => [],
    } as unknown as WebStore;
    const status = budgetStatus(store, taskRow({ budgetMaxCostUsd: 1, budgetMaxTokens: 0, budgetMaxWallMinutes: 0 }));
    expect(status.exceeded).toBe(true);
    expect(status.costRatio).toBeCloseTo(0.1);
    expect(status.reasons.join('|')).toContain('含 1 次未定价调用');
  });

  test('进行中的运行按当前时间计入时长', () => {
    const store = {
      listUsageByTask: () => [],
      listTaskRuns: () => [{ startedAt: 0, finishedAt: 0, status: 'running' }, { startedAt: 10_000, finishedAt: 0, status: 'running' }],
    } as unknown as WebStore;
    const status = budgetStatus(store, taskRow({ budgetMaxCostUsd: 0, budgetMaxTokens: 0, budgetMaxWallMinutes: 5 }), 10_000 + 4 * 60000);
    expect(status.spentMinutes).toBeCloseTo(4);
    expect(status.exceeded).toBe(false);
    expect(status.near).toBe(true);
  });

  test('预算拦截消息带标记并包含原因；未超限返回 null', () => {
    const row = taskRow({ budgetMaxTokens: 100, budgetMaxCostUsd: 0, budgetMaxWallMinutes: 0 });
    const store = {
      getSessionRow: () => row,
      listUsageByTask: () => [{ totalTokens: 150, costUsd: 0, priced: true }],
      listTaskRuns: () => [],
    } as unknown as WebStore;
    const blocked = budgetBlockMessage(store, 'task-1');
    expect(blocked).not.toBeNull();
    expect(blocked!.startsWith(BUDGET_EXCEEDED_PREFIX)).toBe(true);
    expect(blocked).toContain('Token 已达上限');

    const okStore = {
      getSessionRow: () => row,
      listUsageByTask: () => [{ totalTokens: 50, costUsd: 0, priced: true }],
      listTaskRuns: () => [],
    } as unknown as WebStore;
    expect(budgetBlockMessage(okStore, 'task-1')).toBeNull();
    expect(budgetBlockMessage(okStore, null)).toBeNull();
    expect(budgetBlockMessage(okStore, 'missing')).toBeNull();
  });
});
