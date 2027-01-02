/**
 * 任务进度（TaskProgress）统一契约回归：
 * - computeTaskProgress 纯函数：workers 进度优先 / 无工作单元时 active→动画条、否则 0%；
 *   待验收与已完成 100%；已取消隐藏；暂停或等待用户不显示 indeterminate；百分比封顶 99。
 * - 真实 WebStore + WebRunner：listTaskSummaries 批量推导顶层 progress 与 workflow.progress（无计划的任务也有进度）。
 * - 真实 WebStore + WorkflowOrchestrator：getWorkflow 返回 progress。
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { WebStore } from '../store';
import { WebRunner, type WorkflowHooks, type WorkflowTurnResult } from '../runner';
import { WorkflowOrchestrator, type WorkflowRunnerLike } from '../orchestrator';
import { computeTaskProgress, parseProgressItems, type TaskProgressInput } from '../taskProgress';
import type {
  ProgressItemStatus,
  SessionRow,
  TaskPlan,
  TaskProgressItem,
  WorkerStatus,
  WorkflowWorker,
} from '../types';

function workers(...statuses: WorkerStatus[]): Array<{ status: WorkerStatus }> {
  return statuses.map((status) => ({ status }));
}

function input(over: Partial<TaskProgressInput> = {}): TaskProgressInput {
  return {
    phase: 'developing',
    stepsTotal: 0,
    stepsCompleted: 0,
    workers: [],
    ...over,
  };
}

describe('computeTaskProgress：纯函数规则', () => {
  test('workers 进度：reported/merged 计完成，进行中 worker 不显示 indeterminate', () => {
    const running = computeTaskProgress(
      input({ workers: workers('reported', 'running'), planStatus: 'executing' })
    );
    expect(running).toEqual({
      percent: 50,
      visible: true,
      indeterminate: false,
      completed: 1,
      total: 2,
      source: 'workers',
      label: '子代理 1/2 已完成',
    });

    const justStarted = computeTaskProgress(
      input({ workers: workers('queued', 'running'), runsActive: true })
    );
    expect(justStarted).toEqual({
      percent: 0,
      visible: true,
      indeterminate: false,
      completed: 0,
      total: 2,
      source: 'workers',
      label: '子代理 0/2 已完成',
    });
  });

  test('workers reported/merged 计完成，failed/stopped/idle 不计完成', () => {
    const progress = computeTaskProgress(
      input({ workers: workers('reported', 'merged', 'reported', 'failed') })
    );
    expect(progress).toEqual({
      percent: 75,
      visible: true,
      indeterminate: false,
      completed: 3,
      total: 4,
      source: 'workers',
      label: '子代理 3/4 已完成',
    });
  });

  test('无工作单元但真正在跑（runsActive / 计划 planning|executing|review）→ indeterminate 动画条', () => {
    const cases: Array<Partial<TaskProgressInput>> = [
      { planStatus: 'planning' },
      { planStatus: 'executing' },
      { planStatus: 'review' },
      { planStatus: 'idle', runsActive: true },
      { planStatus: null, runsActive: true },
    ];
    for (const over of cases) {
      expect(computeTaskProgress(input(over))).toEqual({
        percent: null,
        visible: true,
        indeterminate: true,
        completed: 0,
        total: 0,
        source: 'none',
        label: null,
      });
    }
  });

  test('无工作单元且未开始 / 非运行态 → 0% 确定进度', () => {
    for (const over of [{}, { planStatus: 'idle' as const }, { planStatus: 'paused' as const }, { planStatus: 'idle' as const, runsActive: false }]) {
      expect(computeTaskProgress(input(over))).toEqual({
        percent: 0,
        visible: true,
        indeterminate: false,
        completed: 0,
        total: 0,
        source: 'none',
        label: null,
      });
    }
  });

  test('暂停（pauseKind）或等待用户时不显示 indeterminate', () => {
    for (const over of [
      { planStatus: 'executing' as const, pauseKind: 'manual' as const },
      { planStatus: 'executing' as const, pauseKind: 'awaiting_user' as const },
      { planStatus: 'executing' as const, pauseKind: 'plan_review' as const, waitingOnYou: true },
      { planStatus: 'executing' as const, runsActive: true, waitingOnYou: true },
      { planStatus: 'executing' as const, runsActive: true, pauseKind: 'manual' as const },
    ]) {
      const progress = computeTaskProgress(input(over));
      expect(progress.indeterminate).toBe(false);
      expect(progress.percent).toBe(0);
      expect(progress.visible).toBe(true);
      expect(progress.source).toBe('none');
    }
  });

  test('待验收 / 已完成：100%，优先 steps/workers，其次 phase', () => {
    expect(
      computeTaskProgress(
        input({ phase: 'awaiting_acceptance', workers: workers('reported', 'merged', 'running') })
      )
    ).toEqual({
      percent: 100,
      visible: true,
      indeterminate: false,
      completed: 2,
      total: 3,
      source: 'workers',
      label: '子代理 2/3 已完成',
    });

    expect(computeTaskProgress(input({ phase: 'done' }))).toEqual({
      percent: 100,
      visible: true,
      indeterminate: false,
      completed: 0,
      total: 0,
      source: 'phase',
      label: null,
    });

    expect(
      computeTaskProgress(input({ phase: 'done', workers: workers('merged') }))
    ).toEqual({
      percent: 100,
      visible: true,
      indeterminate: false,
      completed: 1,
      total: 1,
      source: 'workers',
      label: '子代理 1/1 已完成',
    });

    // done 即已验收：即使交付失败等待处理（waitingOnYou）也仍是 100%
    expect(
      computeTaskProgress(input({ phase: 'done', waitingOnYou: true }))
    ).toMatchObject({ percent: 100, visible: true, indeterminate: false, source: 'phase' });
  });

  test('已取消：隐藏进度条（即使有 workers）', () => {
    expect(
      computeTaskProgress(
        input({
          phase: 'cancelled',
          workers: workers('running', 'reported'),
          planStatus: 'executing',
          runsActive: true,
        })
      )
    ).toEqual({
      percent: null,
      visible: false,
      indeterminate: false,
      completed: 0,
      total: 0,
      source: 'none',
      label: null,
    });
  });

  test('进行中 total / percent 封顶 99（四舍五入取整）', () => {
    // workers 全部 reported/merged 但任务尚未进入待验收
    expect(
      computeTaskProgress(input({ workers: workers('reported', 'merged'), planStatus: 'executing' }))
    ).toMatchObject({ percent: 99, completed: 2, total: 2, source: 'workers', indeterminate: false });

    // 2/3 → 67
    expect(
      computeTaskProgress(input({ workers: workers('reported', 'merged', 'running') }))
    ).toMatchObject({ percent: 67, completed: 2, total: 3 });
  });
});

// ------------------------------------------------------------------ 进度清单（items）加权算法

function item(
  title: string,
  status: ProgressItemStatus,
  patch: Partial<TaskProgressItem> = {}
): TaskProgressItem {
  return { title, status, done: status === 'done' ? 1 : 0, total: 1, weight: 1, ...patch };
}

describe('computeTaskProgress：进度清单（items）加权与四段', () => {
  test('等权 4 项：3 项 done + 1 项 active(1/2) → 87.5，completed=3，total=4，source=items', () => {
    const progress = computeTaskProgress(
      input({
        items: [
          item('项一', 'done'),
          item('项二', 'done'),
          item('项三', 'done'),
          item('项四', 'active', { done: 1, total: 2 }),
        ],
      })
    );
    expect(progress).toMatchObject({
      percent: 87.5,
      visible: true,
      indeterminate: false,
      completed: 3,
      total: 4,
      source: 'items',
      label: '任务 3/4 已完成',
    });
  });

  test('权重不等：weight 3 已完成 + weight 1 pending → 75；weight 3 done + weight 1 active(1/2) → 87.5', () => {
    const pendingTail = computeTaskProgress(
      input({ items: [item('重活', 'done', { weight: 3 }), item('轻活', 'pending')] })
    );
    expect(pendingTail).toMatchObject({ percent: 75, completed: 1, total: 2, source: 'items' });

    const halfActive = computeTaskProgress(
      input({
        items: [item('重活', 'done', { weight: 3 }), item('轻活', 'active', { done: 1, total: 2 })],
      })
    );
    expect(halfActive).toMatchObject({ percent: 87.5, completed: 1, total: 2, source: 'items' });
  });

  test('部分完成：单项 active done=1,total=4 → 25', () => {
    expect(
      computeTaskProgress(input({ items: [item('改文件', 'active', { done: 1, total: 4 })] }))
    ).toMatchObject({ percent: 25, completed: 0, total: 1, source: 'items', label: '任务 0/1 已完成' });
  });

  test('一位小数：1/3 → 33.3，2/3 → 66.7', () => {
    expect(
      computeTaskProgress(input({ items: [item('甲', 'active', { done: 1, total: 3 })] })).percent
    ).toBe(33.3);
    expect(
      computeTaskProgress(input({ items: [item('甲', 'active', { done: 2, total: 3 })] })).percent
    ).toBe(66.7);
  });

  test('封顶：所有项 done 但仍在 developing → 99.9；接近满也不超过 99.9', () => {
    const allDone = computeTaskProgress(
      input({ items: [item('甲', 'done'), item('乙', 'done'), item('丙', 'done')] })
    );
    expect(allDone.percent).toBe(99.9);
    expect(allDone.completed).toBe(3);
    expect(allDone.total).toBe(3);

    const nearFull = computeTaskProgress(
      input({ items: [item('大活', 'active', { done: 9999, total: 10000 })] })
    );
    expect(nearFull.percent).toBe(99.9);
  });

  test('四段：4 等权项 3 done + 1 active(1/2) → done 0.875 / active 0.125 / pending 0 / blocked 0', () => {
    const progress = computeTaskProgress(
      input({
        items: [
          item('项一', 'done'),
          item('项二', 'done'),
          item('项三', 'done'),
          item('项四', 'active', { done: 1, total: 2 }),
        ],
      })
    );
    expect(progress.parts).toEqual({
      done: { fraction: 0.875, leaves: 3, titles: ['项一', '项二', '项三'] },
      active: { fraction: 0.125, leaves: 1, titles: ['项四'] },
      pending: { fraction: 0, leaves: 0, titles: [] },
      blocked: { fraction: 0, leaves: 0, titles: [] },
    });
  });

  test('四段：blocked 项余量计入 blocked 段', () => {
    const progress = computeTaskProgress(
      input({
        items: [item('甲', 'done'), item('乙', 'blocked', { done: 1, total: 4, note: '等接口' })],
      })
    );
    expect(progress.percent).toBe(62.5);
    const parts = progress.parts!;
    expect(parts.done).toEqual({ fraction: 0.625, leaves: 1, titles: ['甲'] });
    expect(parts.blocked.fraction).toBeCloseTo(0.375, 6);
    expect(parts.blocked.leaves).toBe(1);
    expect(parts.blocked.titles).toEqual(['乙']);
    expect(parts.active.fraction).toBe(0);
    expect(parts.pending.fraction).toBe(0);
    const sum = parts.done.fraction + parts.active.fraction + parts.pending.fraction + parts.blocked.fraction;
    expect(sum).toBeCloseTo(1, 6);
  });

  test('四段：全 done 仍在 developing → done 段占比回补到 1，titles 每段最多 6 条', () => {
    const many = Array.from({ length: 8 }, (_, i) => item(`项 ${i + 1}`, 'done'));
    const allDone = computeTaskProgress(input({ items: many }));
    expect(allDone.percent).toBe(99.9);
    expect(allDone.parts!.done.leaves).toBe(8);
    expect(allDone.parts!.done.titles).toEqual(['项 1', '项 2', '项 3', '项 4', '项 5', '项 6']);
    expect(allDone.parts!.done.fraction).toBeCloseTo(1, 6);
    expect(allDone.parts!.active.fraction).toBe(0);
    expect(allDone.parts!.pending.fraction).toBe(0);
    expect(allDone.parts!.blocked.fraction).toBe(0);

    const pendingMany = Array.from({ length: 7 }, (_, i) => item(`待办 ${i + 1}`, 'pending'));
    const noneDone = computeTaskProgress(input({ items: pendingMany }));
    expect(noneDone.percent).toBe(0);
    expect(noneDone.parts!.pending.leaves).toBe(7);
    expect(noneDone.parts!.pending.titles).toEqual(['待办 1', '待办 2', '待办 3', '待办 4', '待办 5', '待办 6']);
    expect(noneDone.parts!.pending.fraction).toBeCloseTo(1, 6);
    expect(noneDone.parts!.done.titles).toEqual([]);
  });

  test('待验收 / 已完成 + items → 100、source=items、parts.done.fraction=1', () => {
    for (const phase of ['awaiting_acceptance', 'done'] as const) {
      const progress = computeTaskProgress(
        input({
          phase,
          stepsTotal: 5,
          stepsCompleted: 2,
          workers: workers('running'),
          items: [
            item('项一', 'done'),
            item('项二', 'active', { done: 3, total: 5 }),
            item('项三', 'pending'),
          ],
        })
      );
      expect(progress).toMatchObject({
        percent: 100,
        visible: true,
        indeterminate: false,
        completed: 3,
        total: 3,
        source: 'items',
        label: '任务 3/3 已完成',
      });
      expect(progress.parts).toEqual({
        done: { fraction: 1, leaves: 3, titles: ['项一', '项二', '项三'] },
        active: { fraction: 0, leaves: 0, titles: [] },
        pending: { fraction: 0, leaves: 0, titles: [] },
        blocked: { fraction: 0, leaves: 0, titles: [] },
      });
    }
  });

  test('已取消 + items → 仍然隐藏进度条', () => {
    const progress = computeTaskProgress(
      input({
        phase: 'cancelled',
        items: [item('项一', 'done'), item('项二', 'active', { done: 1, total: 2 })],
        runsActive: true,
      })
    );
    expect(progress).toEqual({
      percent: null,
      visible: false,
      indeterminate: false,
      completed: 0,
      total: 0,
      source: 'none',
      label: null,
    });
  });

  test('无 items（空数组）时沿用旧 steps / workers / indeterminate 分支，且不产出 parts', () => {
    const withWorkers = computeTaskProgress(
      input({ workers: workers('reported', 'running'), items: [] })
    );
    expect(withWorkers).toMatchObject({ percent: 50, source: 'workers', label: '子代理 1/2 已完成' });
    expect(withWorkers.parts).toBeUndefined();

    const withSteps = computeTaskProgress(
      input({ stepsTotal: 4, stepsCompleted: 2, items: [] })
    );
    expect(withSteps).toMatchObject({ percent: 50, source: 'steps', label: '步骤 2/4 已完成' });
    expect(withSteps.parts).toBeUndefined();
  });
});

// ------------------------------------------------------------------ parseProgressItems 清单校验

// ------------------------------------------------------------------ parseProgressItems 清单校验

describe('parseProgressItems：校验与归一化', () => {
  test('合法输入：默认值补齐、title/note trim、weight 保留两位小数、done 状态归一为 done=total、不接受 auto', () => {
    const items = parseProgressItems([
      { title: '  搭好数据表  ', status: 'done', auto: true },
      { title: '写后端接口', status: 'active', done: 1, total: 3, weight: 2.346, note: '  还在写  ' },
      { title: '补单测', status: 'pending' },
      { title: '更新文档', status: 'blocked', note: '等待接口定稿' },
    ]);
    expect(items).toEqual([
      { title: '搭好数据表', status: 'done', done: 1, total: 1, weight: 1 },
      { title: '写后端接口', status: 'active', done: 1, total: 3, weight: 2.35, note: '还在写' },
      { title: '补单测', status: 'pending', done: 0, total: 1, weight: 1 },
      { title: '更新文档', status: 'blocked', done: 0, total: 1, weight: 1, note: '等待接口定稿' },
    ]);
    expect('auto' in items[0]).toBe(false);
    // 归一化后的清单可直接参与加权计算（(1 + 1/3 + 0 + 0) / (1 + 2.35 + 1 + 1)）
    const progress = computeTaskProgress(input({ items }));
    expect(progress.source).toBe('items');
    expect(progress.source === 'items' && progress.completed).toBe(1);
  });

  test('空数组 / 非数组 / 超过 30 项 → 报错', () => {
    expect(() => parseProgressItems([])).toThrow(/不能为空/);
    expect(() => parseProgressItems(undefined)).toThrow(/必须是数组/);
    expect(() => parseProgressItems({ items: [] })).toThrow(/必须是数组/);
    const tooMany = Array.from({ length: 31 }, (_, i) => ({ title: `项 ${i + 1}`, status: 'pending' }));
    expect(() => parseProgressItems(tooMany)).toThrow(/最多 30 项/);
    const justEnough = Array.from({ length: 30 }, (_, i) => ({ title: `项 ${i + 1}`, status: 'pending' }));
    expect(parseProgressItems(justEnough)).toHaveLength(30);
  });

  test('title 校验：空 / 超 80 字 / 重复（报错带项序号）', () => {
    expect(() => parseProgressItems([{ title: '   ', status: 'pending' }])).toThrow(/第 1 项：title 不能为空/);
    expect(() => parseProgressItems([{ title: 'x'.repeat(81), status: 'pending' }])).toThrow(/第 1 项：title 超过 80 字/);
    expect(() =>
      parseProgressItems([
        { title: '写接口', status: 'pending' },
        { title: ' 写接口 ', status: 'active' },
      ])
    ).toThrow(/第 2 项：title 与第 1 项重复/);
    expect(() => parseProgressItems([null])).toThrow(/第 1 项：必须是对象/);
  });

  test('status / total / done 校验', () => {
    expect(() => parseProgressItems([{ title: '甲', status: 'finished' }])).toThrow(/第 1 项：status 必须是/);
    expect(() =>
      parseProgressItems([{ title: '甲', status: 'active', total: 1.5, done: 1 }])
    ).toThrow(/第 1 项：total 必须是 1\.\.100000 的整数/);
    expect(() => parseProgressItems([{ title: '甲', status: 'active', total: 0 }])).toThrow(/total 必须是/);
    expect(() =>
      parseProgressItems([{ title: '甲', status: 'active', done: 3, total: 2 }])
    ).toThrow(/第 1 项：done 必须是 0\.\.total（2）的整数/);
    expect(() =>
      parseProgressItems([{ title: '甲', status: 'active', done: -1, total: 2 }])
    ).toThrow(/done 必须是/);
  });

  test('status 归一化冲突：pending 带 done、active/blocked 的 done===total 都报错', () => {
    expect(() =>
      parseProgressItems([{ title: '甲', status: 'pending', done: 1, total: 2 }])
    ).toThrow(/第 1 项：pending 项不能有 done/);
    expect(() =>
      parseProgressItems([{ title: '甲', status: 'active', done: 2, total: 2 }])
    ).toThrow(/第 1 项：active 项的 done 不能等于 total（2）/);
    expect(() =>
      parseProgressItems([
        { title: '甲', status: 'done' },
        { title: '乙', status: 'blocked', done: 2, total: 2 },
      ])
    ).toThrow(/第 2 项：blocked 项的 done 不能等于 total（2）/);
  });

  test('weight / note 校验', () => {
    expect(() => parseProgressItems([{ title: '甲', status: 'pending', weight: 0 }])).toThrow(/weight 必须是 0 < weight <= 100/);
    expect(() => parseProgressItems([{ title: '甲', status: 'pending', weight: -1 }])).toThrow(/weight 必须是/);
    expect(() => parseProgressItems([{ title: '甲', status: 'pending', weight: 101 }])).toThrow(/weight 必须是/);
    expect(() => parseProgressItems([{ title: '甲', status: 'pending', weight: '2' }])).toThrow(/weight 必须是/);
    expect(() => parseProgressItems([{ title: '甲', status: 'pending', weight: Number.NaN }])).toThrow(/weight 必须是/);
    expect(() => parseProgressItems([{ title: '甲', status: 'pending', note: 42 }])).toThrow(/note 必须是字符串/);
    expect(() =>
      parseProgressItems([{ title: '甲', status: 'pending', note: 'n'.repeat(201) }])
    ).toThrow(/第 1 项：note 超过 200 字/);
  });
});

// ------------------------------------------------------------------ 真实 store / runner / orchestrator 夹具

let tmpDir = '';
let store: WebStore;
let runner: WebRunner;

function createTask(id: string, title = `进度测试任务 ${id}`, taskStatus = 'in_progress'): void {
  const at = Date.now();
  const row: SessionRow = {
    id,
    kind: 'task',
    title,
    description: '',
    workspaceId: 'ws-test',
    workspacePath: tmpDir,
    agentId: 'builtin-assistant',
    agentName: '总控助手',
    agentIcon: 'assistant',
    agentColor: '#2c5f63',
    cwd: tmpDir,
    isolation: false,
    gitMode: 'direct',
    branch: null,
    baseBranch: null,
    worktreeId: null,
    modelConfigId: null,
    modelId: null,
    taskStatus,
    taskOrder: null,
    statusChangedAt: null,
    boardId: null,
    autoFlow: false,
    parentTaskId: null,
    planStepId: null,
    parentSessionId: null,
    budgetMaxCostUsd: 0,
    budgetMaxTokens: 0,
    budgetMaxWallMinutes: 0,
    archivedAt: null,
    createdAt: at,
    updatedAt: at,
    lastMessageAt: at,
  };
  store.createTask(row, at);
}

function setPlan(taskId: string, patch: Partial<TaskPlan>): void {
  const at = Date.now();
  store.upsertTaskPlan({
    taskId,
    summary: '',
    status: 'executing',
    pauseReason: null,
    pauseKind: null,
    error: null,
    runCount: 0,
    version: 1,
    approvedAt: at,
    acceptedAt: null,
    reworkCount: 0,
    autoReworkCount: 0,
    feedback: null,
    degraded: false,
    schedulingVersion: 0,
    createdAt: at,
    updatedAt: at,
    ...patch,
  });
}

function addWorker(id: string, taskId: string, status: WorkerStatus): void {
  const at = Date.now();
  const worker: WorkflowWorker = {
    id,
    taskId,
    name: `子代理 ${id}`,
    role: '实现',
    status,
    sessionId: null,
    cwd: tmpDir,
    branch: null,
    worktreePath: null,
    report: null,
    error: null,
    createdAt: at,
    updatedAt: at,
    mergedAt: status === 'merged' ? at : null,
  };
  store.insertWorker(worker);
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(process.env.STARUP_TEST_TMP || os.tmpdir(), 'starup-task-progress-'));
  store = new WebStore(path.join(tmpDir, 'data'));
  runner = new WebRunner(store, {} as any, () => undefined);
});

afterEach(() => {
  try {
    store.close();
  } catch {
    /* ignore */
  }
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    /* Windows 文件句柄延迟释放时忽略临时目录清理失败 */
  }
});

describe('listTaskSummaries：批量推导顶层 progress', () => {
  test('子代理 / 无计划 / 待验收 / 已完成 / 取消 / 暂停 的进度与 workflow.progress', async () => {
    createTask('t-workers');
    setPlan('t-workers', { status: 'executing' });
    addWorker('w-1', 't-workers', 'reported');
    addWorker('w-2', 't-workers', 'running');

    // 无计划、无 worker：按未开始的 0% 处理，workflow 仍为 null
    createTask('t-idle');

    createTask('t-accept');
    setPlan('t-accept', { status: 'completed' });
    addWorker('w-3', 't-accept', 'merged');

    createTask('t-delivered');
    setPlan('t-delivered', { status: 'completed', acceptedAt: Date.now() });
    store.upsertTaskDelivery({
      taskId: 't-delivered',
      status: 'done',
      lastAction: 'commit',
      commit: 'abc123',
      mergeCommit: null,
      mergedAt: null,
      branch: null,
      baseBranch: null,
      error: null,
      attempts: 1,
      pushedAt: null,
      updatedAt: Date.now(),
    });

    createTask('t-cancelled');
    setPlan('t-cancelled', { status: 'cancelled' });
    addWorker('w-4', 't-cancelled', 'stopped');

    createTask('t-paused');
    setPlan('t-paused', { status: 'executing', pauseKind: 'manual', pauseReason: '用户暂停' });

    const summaries = await runner.listTaskSummaries();
    const byId = new Map(summaries.map((s) => [s.id, s]));

    const workerTask = byId.get('t-workers')!;
    expect(workerTask.progress).toEqual({
      percent: 50,
      visible: true,
      indeterminate: false,
      completed: 1,
      total: 2,
      source: 'workers',
      label: '子代理 1/2 已完成',
    });
    expect(workerTask.workflow?.progress).toEqual(workerTask.progress);

    const idle = byId.get('t-idle')!;
    expect(idle.workflow).toBeNull();
    expect(idle.progress).toEqual({
      percent: 0,
      visible: true,
      indeterminate: false,
      completed: 0,
      total: 0,
      source: 'none',
      label: null,
    });

    const accept = byId.get('t-accept')!;
    expect(accept.progress).toEqual({
      percent: 100,
      visible: true,
      indeterminate: false,
      completed: 1,
      total: 1,
      source: 'workers',
      label: '子代理 1/1 已完成',
    });
    expect(accept.workflow?.progress).toEqual(accept.progress);

    const delivered = byId.get('t-delivered')!;
    expect(delivered.progress).toEqual({
      percent: 100,
      visible: true,
      indeterminate: false,
      completed: 0,
      total: 0,
      source: 'phase',
      label: null,
    });
    expect(delivered.workflow?.progress).toEqual(delivered.progress);

    const cancelled = byId.get('t-cancelled')!;
    expect(cancelled.progress).toEqual({
      percent: null,
      visible: false,
      indeterminate: false,
      completed: 0,
      total: 0,
      source: 'none',
      label: null,
    });
    expect(cancelled.workflow?.progress).toEqual(cancelled.progress);

    const paused = byId.get('t-paused')!;
    expect(paused.progress).toEqual({
      percent: 0,
      visible: true,
      indeterminate: false,
      completed: 0,
      total: 0,
      source: 'none',
      label: null,
    });
  });

  test('已完成任务自动解决冲突中：阶段仍为 done（已完成），摘要仍下发 delivery 事实', async () => {
    createTask('t-resolving');
    setPlan('t-resolving', { status: 'completed', acceptedAt: Date.now() });
    store.upsertTaskDelivery({
      taskId: 't-resolving',
      status: 'resolving',
      lastAction: 'merge',
      commit: 'abc123',
      mergeCommit: null,
      mergedAt: null,
      branch: 'starup/task-t-resolving',
      baseBranch: 'main',
      error: '合并到 main 发生冲突：README.md',
      attempts: 2,
      conflictAttempts: 2,
      conflictFiles: ['README.md'],
      pushedAt: null,
      updatedAt: Date.now(),
    });

    const summaries = await runner.listTaskSummaries();
    const s = summaries.find((x) => x.id === 't-resolving')!;
    expect(s.task?.phase).toBe('done');
    expect(s.statusText).toBe('已完成');
    expect(s.hint).toContain('任务已完成');
    expect(s.delivery?.status).toBe('resolving');
    expect(s.delivery?.conflictAttempts).toBe(2);
    expect(s.delivery?.conflictFiles).toEqual(['README.md']);
    expect(s.progress).toMatchObject({ percent: 100, source: 'phase' });
  });

  test('已完成任务交付失败：摘要下发交付失败 statusText 与 attention 提示', async () => {
    createTask('t-failed');
    setPlan('t-failed', { status: 'completed', acceptedAt: Date.now() });
    store.upsertTaskDelivery({
      taskId: 't-failed',
      status: 'failed',
      lastAction: 'merge',
      commit: 'abc123',
      mergeCommit: null,
      mergedAt: null,
      branch: 'starup/task-t-failed',
      baseBranch: 'main',
      error: '合并到 main 发生冲突：README.md',
      attempts: 2,
      conflictAttempts: 2,
      conflictFiles: ['README.md'],
      pushedAt: null,
      updatedAt: Date.now(),
    });

    const summaries = await runner.listTaskSummaries();
    const s = summaries.find((x) => x.id === 't-failed')!;
    expect(s.task?.phase).toBe('done');
    expect(s.statusText).toBe('合并冲突，交付失败');
    expect(s.hint).toContain('任务对话');
    expect(s.task?.attention?.kind).toBe('delivery');
    expect(s.task?.waitingOnYou).toBe(true);
    expect(s.progress).toMatchObject({ percent: 100, visible: true });
  });
});

// ------------------------------------------------------------------ orchestrator.getWorkflow

class StubRunner implements WorkflowRunnerLike {
  workflowHooks: WorkflowHooks | null = null;

  async createWorkflowSession(): Promise<SessionRow> {
    throw new Error('测试不使用 createWorkflowSession');
  }

  async runWorkflowTurn(): Promise<{ runId: string; result: Promise<WorkflowTurnResult> }> {
    return { runId: 'stub-run', result: Promise.resolve({ status: 'completed' }) };
  }

  stopSession(): { ok: true; stopping: boolean } {
    return { ok: true, stopping: false };
  }

  notify(_entity: 'sessions' | 'tasks', _id?: string): void {
    /* no-op */
  }
}

describe('orchestrator.getWorkflow：返回 progress', () => {
  test('workers 进度 / 无工作单元 active→indeterminate / 取消隐藏', () => {
    const orch = new WorkflowOrchestrator(store, new StubRunner());

    createTask('wf-workers');
    setPlan('wf-workers', { status: 'executing' });
    addWorker('wf-w-1', 'wf-workers', 'reported');
    addWorker('wf-w-2', 'wf-workers', 'running');
    const withWorkers = orch.getWorkflow('wf-workers');
    expect(withWorkers.steps).toEqual([]);
    expect(withWorkers.progress).toEqual({
      percent: 50,
      visible: true,
      indeterminate: false,
      completed: 1,
      total: 2,
      source: 'workers',
      label: '子代理 1/2 已完成',
    });

    createTask('wf-active');
    setPlan('wf-active', { status: 'executing' });
    expect(orch.getWorkflow('wf-active').progress).toEqual({
      percent: null,
      visible: true,
      indeterminate: true,
      completed: 0,
      total: 0,
      source: 'none',
      label: null,
    });

    createTask('wf-cancelled');
    setPlan('wf-cancelled', { status: 'cancelled' });
    expect(orch.getWorkflow('wf-cancelled').progress).toEqual({
      percent: null,
      visible: false,
      indeterminate: false,
      completed: 0,
      total: 0,
      source: 'none',
      label: null,
    });
  });
});
