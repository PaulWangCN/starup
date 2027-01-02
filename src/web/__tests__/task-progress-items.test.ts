/**
 * 任务进度清单（update_progress + 系统自动项）回归：
 * - progressItems 纯函数：事实推导、自动项（只读验证 / 交付）、清单合成与加权百分比；
 * - WebStore：task_progress_items 整表替换读写、批量列出、删除任务级联清理；
 * - WorkflowOrchestrator：getWorkflow 的加权进度（含 auto 项）、update_progress 落库与校验失败不改库；
 * - 工具登记：workflowToolDefs('coordinator') 暴露 update_progress、executeBuiltinTool 分派、策略自动放行。
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { WebStore } from '../store';
import { WebRunner, type WorkflowHooks, type WorkflowTurnResult } from '../runner';
import { WorkflowOrchestrator, type WorkflowRunnerLike } from '../orchestrator';
import {
  AUTO_PROGRESS_DELIVERY_TITLE,
  AUTO_PROGRESS_TITLES,
  AUTO_PROGRESS_VERIFY_TITLE,
  AUTO_PROGRESS_WEIGHT,
  buildAutoProgressItems,
  composeProgressItems,
  deriveProgressFacts,
  hasUnfinishedProgressItems,
  weightedProgressPercent,
} from '../progressItems';
import { buildVerificationRecord, formatVerificationContent } from '../verificationRecord';
import { executeBuiltinTool, workflowToolDefs } from '../tools';
import { DEFAULT_AUTONOMY_POLICY, assessToolCall } from '../policy';
import type { SessionRow, TaskPlan, TaskProgressItem, WorkerStatus } from '../types';

function item(over: Partial<TaskProgressItem> & { title: string; status: TaskProgressItem['status'] }): TaskProgressItem {
  return { done: 0, total: 1, weight: 1, ...over };
}

function reviewContent(passed: boolean, round = 1): string {
  return formatVerificationContent(
    buildVerificationRecord({ passed, summary: passed ? '验证通过' : '有 1 项待修复', findings: [] }, { round })
  );
}

describe('deriveProgressFacts / buildAutoProgressItems：自动项事实推导', () => {
  test('无验证记录、无交付记录：两条 auto 项都 pending，weight 0.5', () => {
    const facts = deriveProgressFacts({ phase: 'developing' });
    expect(facts.verification).toBeNull();
    expect(facts.delivery).toBeNull();
    const auto = buildAutoProgressItems(facts);
    expect(auto).toHaveLength(2);
    expect(auto.map((i) => i.title)).toEqual([AUTO_PROGRESS_VERIFY_TITLE, AUTO_PROGRESS_DELIVERY_TITLE]);
    expect(auto.every((i) => i.status === 'pending' && i.auto === true && i.weight === AUTO_PROGRESS_WEIGHT)).toBe(true);
    expect(auto.every((i) => i.done === 0 && i.total === 1)).toBe(true);
  });

  test('只读验证：进行中 / 通过 / 这一轮未通过', () => {
    const verifying = buildAutoProgressItems(deriveProgressFacts({ phase: 'developing', verifying: true }));
    expect(verifying[0]).toMatchObject({ status: 'active', note: '只读验证子代理正在复核当前改动' });

    const passed = buildAutoProgressItems(
      deriveProgressFacts({ phase: 'developing', reviewContent: reviewContent(true, 2) })
    );
    expect(passed[0]).toMatchObject({ status: 'done', done: 1, total: 1, note: '第 2 轮验证通过' });

    const failed = buildAutoProgressItems(
      deriveProgressFacts({ phase: 'developing', reviewContent: reviewContent(false, 3) })
    );
    expect(failed[0]).toMatchObject({ status: 'active', note: '第 3 轮验证未通过，需要修复后复验' });
  });

  test('待验收 / 已完成阶段：只读验证恒为 done', () => {
    for (const phase of ['awaiting_acceptance', 'done'] as const) {
      const auto = buildAutoProgressItems(deriveProgressFacts({ phase }));
      expect(auto[0]).toMatchObject({ status: 'done', done: 1, total: 1 });
    }
  });

  test('交付：done / skipped 完成、failed 阻塞、committing 等进行中、pending 待开始', () => {
    const at = (delivery: any) => buildAutoProgressItems(deriveProgressFacts({ phase: 'done', delivery }))[1];
    expect(at({ status: 'done', action: 'merge' })).toMatchObject({ status: 'done', done: 1, note: '已合并到基线分支' });
    expect(at({ status: 'done', action: 'push' })).toMatchObject({ status: 'done', note: '已推送到远端' });
    expect(at({ status: 'done', action: 'commit' })).toMatchObject({ status: 'done', note: '已提交到任务分支' });
    expect(at({ status: 'skipped' })).toMatchObject({ status: 'done' });
    expect(at({ status: 'failed', error: '合并冲突：README.md' })).toMatchObject({
      status: 'blocked',
      note: '交付失败：合并冲突：README.md',
    });
    expect(at({ status: 'resolving' })).toMatchObject({ status: 'active', note: '正在自动解决合并冲突' });
    expect(at({ status: 'merging' })).toMatchObject({ status: 'active' });
    expect(at({ status: 'pending' })).toMatchObject({ status: 'pending' });
  });
});

describe('composeProgressItems / weightedProgressPercent：清单合成', () => {
  const facts = deriveProgressFacts({ phase: 'developing' });

  test('总控清单为空：不追加自动项（进度回退旧口径）', () => {
    expect(composeProgressItems([], facts)).toEqual([]);
    expect(composeProgressItems(null, facts)).toEqual([]);
    expect(composeProgressItems(undefined, facts)).toEqual([]);
  });

  test('总控清单 + 两条自动项（按顺序追加）', () => {
    const composed = composeProgressItems(
      [item({ title: '实现', status: 'done' }), item({ title: '测试', status: 'pending' })],
      facts
    );
    expect(composed.map((i) => i.title)).toEqual(['实现', '测试', AUTO_PROGRESS_VERIFY_TITLE, AUTO_PROGRESS_DELIVERY_TITLE]);
    expect(composed.slice(0, 2).every((i) => i.auto === undefined)).toBe(true);
    expect(composed.slice(2).every((i) => i.auto === true)).toBe(true);
  });

  test('自动项不可被总控写入覆盖：带 auto 标记或与系统项同名的条目被忽略', () => {
    const composed = composeProgressItems(
      [
        item({ title: '实现', status: 'active', done: 1, total: 4 }),
        item({ title: AUTO_PROGRESS_VERIFY_TITLE, status: 'done', auto: false }),
        { ...item({ title: '交付', status: 'done' }) },
        { ...item({ title: '伪造', status: 'done' }), auto: true },
      ],
      facts
    );
    expect(composed.map((i) => i.title)).toEqual(['实现', AUTO_PROGRESS_VERIFY_TITLE, AUTO_PROGRESS_DELIVERY_TITLE]);
    // 同名/伪造条目被丢弃后，只剩系统自动项那一条「只读验证」（pending，不是总控写的 done）
    expect(composed[1]).toMatchObject({ status: 'pending', auto: true });
    expect(composed[2]).toMatchObject({ status: 'pending', auto: true });
  });

  test('weightedProgressPercent：按权重加权、一位小数、封顶 99.9', () => {
    expect(weightedProgressPercent([])).toBe(0);
    expect(weightedProgressPercent([item({ title: '甲', status: 'done' })])).toBe(99.9);
    // 权重 2 的进行中项完成一半（1）+ 权重 1 的待开始项（0）+ 两条 0.5 的自动项（0）= 1 / 4 = 25%
    const items = composeProgressItems(
      [item({ title: '实现', status: 'active', done: 1, total: 2, weight: 2 }), item({ title: '测试', status: 'pending' })],
      facts
    );
    expect(weightedProgressPercent(items)).toBe(25);
  });

  test('hasUnfinishedProgressItems', () => {
    expect(hasUnfinishedProgressItems([item({ title: '甲', status: 'done' })])).toBe(false);
    expect(hasUnfinishedProgressItems([item({ title: '甲', status: 'done' }), item({ title: '乙', status: 'active' })])).toBe(true);
    expect(hasUnfinishedProgressItems([])).toBe(false);
  });

  test('AUTO_PROGRESS_TITLES 与两条自动项标题一致', () => {
    expect([...AUTO_PROGRESS_TITLES]).toEqual([AUTO_PROGRESS_VERIFY_TITLE, AUTO_PROGRESS_DELIVERY_TITLE]);
  });
});
// ------------------------------------------------------------------ 真实 store / orchestrator 夹具

let tmpDir = '';
let store: WebStore;
let runner: WebRunner;

function createTask(id: string, title = `进度清单测试任务 ${id}`, taskStatus = 'in_progress'): void {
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
  store.insertWorker({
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
    mergedAt: null,
  });
}

function addReviewArtifact(taskId: string, passed: boolean, round = 1): void {
  store.insertTaskArtifact({
    id: `rev-${taskId}-${round}`,
    taskId,
    stepId: null,
    stageId: null,
    type: 'review',
    title: passed ? `验收通过 · 第 ${round} 轮` : `验收未通过 · 第 ${round} 轮`,
    content: reviewContent(passed, round),
    createdAt: Date.now() + round,
  });
}

function hookCtx(taskId: string): { taskId: string; runId: string; agentId: string; stageId: null; stepId: null } {
  return { taskId, runId: 'run-test', agentId: 'builtin-coordinator', stageId: null, stepId: null };
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(process.env.STARUP_TEST_TMP || os.tmpdir(), 'starup-progress-items-'));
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

describe('WebStore：task_progress_items 读写与级联清理', () => {
  test('setTaskProgressItems 整表替换，getTaskProgressItems 按提交顺序返回（含 note / weight）', () => {
    expect(store.getTaskProgressItems('t1')).toEqual([]);
    store.setTaskProgressItems('t1', [
      { title: '实现', status: 'active', done: 1, total: 3, weight: 2, note: '正在写后端接入' },
      { title: '测试', status: 'pending', done: 0, total: 1, weight: 1 },
    ]);
    expect(store.getTaskProgressItems('t1')).toEqual([
      { title: '实现', status: 'active', done: 1, total: 3, weight: 2, note: '正在写后端接入' },
      { title: '测试', status: 'pending', done: 0, total: 1, weight: 1 },
    ]);

    // 整表替换：旧条目不再残留（不是追加）
    store.setTaskProgressItems('t1', [{ title: '只剩一项', status: 'done', done: 1, total: 1, weight: 1 }]);
    expect(store.getTaskProgressItems('t1').map((i) => i.title)).toEqual(['只剩一项']);
  });

  test('listTaskProgressItems 批量按任务分组；deleteTaskProgressItems 清空单任务', () => {
    store.setTaskProgressItems('a', [{ title: 'A1', status: 'pending', done: 0, total: 1, weight: 1 }]);
    store.setTaskProgressItems('b', [
      { title: 'B1', status: 'done', done: 1, total: 1, weight: 1 },
      { title: 'B2', status: 'active', done: 1, total: 2, weight: 1 },
    ]);
    const all = store.listTaskProgressItems();
    expect([...all.keys()].sort()).toEqual(['a', 'b']);
    expect(all.get('b')!.map((i) => i.title)).toEqual(['B1', 'B2']);
    store.deleteTaskProgressItems('a');
    expect(store.getTaskProgressItems('a')).toEqual([]);
    expect(store.getTaskProgressItems('b')).toHaveLength(2);
  });

  test('删除任务时级联清理进度清单', () => {
    createTask('t-del');
    store.setTaskProgressItems('t-del', [{ title: '实现', status: 'active', done: 0, total: 1, weight: 1 }]);
    store.deleteSession('t-del');
    expect(store.getTaskProgressItems('t-del')).toEqual([]);
    expect(store.listTaskProgressItems().get('t-del')).toBeUndefined();
  });
});

describe('orchestrator.getWorkflow：清单加权进度与系统自动项', () => {
  test('清单为空时维持旧口径（不出现 auto 项）', () => {
    const orch = new WorkflowOrchestrator(store, new StubRunner());
    createTask('wf-none');
    setPlan('wf-none', { status: 'executing' });
    addWorker('wf-w-1', 'wf-none', 'reported');
    addWorker('wf-w-2', 'wf-none', 'running');
    expect(orch.getWorkflow('wf-none').progress).toEqual({
      percent: 50,
      visible: true,
      indeterminate: false,
      completed: 1,
      total: 2,
      source: 'workers',
      label: '子代理 1/2 已完成',
    });
  });

  test('有清单时按权重加权（含 0.5 的自动项），验证通过后进度提升', () => {
    const orch = new WorkflowOrchestrator(store, new StubRunner());
    createTask('wf-items');
    setPlan('wf-items', { status: 'executing' });
    store.setTaskProgressItems('wf-items', [
      { title: '实现', status: 'done', done: 2, total: 2, weight: 2 },
      { title: '测试', status: 'active', done: 1, total: 2, weight: 1 },
    ]);

    const before = orch.getWorkflow('wf-items').progress!;
    expect(before.source).toBe('items');
    // (2*1 + 1*0.5 + 0 + 0) / 4 = 62.5%
    expect(before.percent).toBe(62.5);
    expect(before.completed).toBe(1);
    expect(before.total).toBe(4);
    expect(before.label).toBe('任务 1/4 已完成');
    expect(before.parts!.done.fraction).toBeCloseTo(0.625, 5);
    expect(before.parts!.active.fraction).toBeCloseTo(0.125, 5);
    expect(before.parts!.pending.fraction).toBeCloseTo(0.25, 5);
    expect(before.parts!.pending.titles).toEqual([AUTO_PROGRESS_VERIFY_TITLE, AUTO_PROGRESS_DELIVERY_TITLE]);

    // 只读验证通过：只读验证 auto 项转为 done → (2.5 + 0.5) / 4 = 75%
    addReviewArtifact('wf-items', true, 1);
    const after = orch.getWorkflow('wf-items').progress!;
    expect(after.percent).toBe(75);
    expect(after.completed).toBe(2);
    expect(after.parts!.done.titles).toEqual(['实现', AUTO_PROGRESS_VERIFY_TITLE]);
  });

  test('待验收阶段：清单口径为 100%（全部归 done 段）', () => {
    const orch = new WorkflowOrchestrator(store, new StubRunner());
    createTask('wf-accept');
    setPlan('wf-accept', { status: 'completed' });
    store.setTaskProgressItems('wf-accept', [{ title: '实现', status: 'active', done: 0, total: 1, weight: 1 }]);
    const progress = orch.getWorkflow('wf-accept').progress!;
    expect(progress).toMatchObject({ percent: 100, source: 'items', completed: 3, total: 3, label: '任务 3/3 已完成' });
  });
});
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

describe('orchestrator.updateProgress（update_progress 工具回调）', () => {
  function setup(taskId: string): { orch: WorkflowOrchestrator; stub: StubRunner } {
    const stub = new StubRunner();
    const orch = new WorkflowOrchestrator(store, stub);
    createTask(taskId);
    setPlan(taskId, { status: 'executing' });
    return { orch, stub };
  }

  test('成功：整表落库、广播、返回完成项数与加权进度', async () => {
    const { orch, stub } = setup('up-ok');
    const notified: string[] = [];
    stub.notify = (entity) => {
      notified.push(entity);
    };
    const res = await stub.workflowHooks!.updateProgress!(hookCtx('up-ok'), {
      items: [
        { title: '实现', status: 'done' },
        { title: '测试', status: 'pending' },
      ],
    });
    expect(res.success).toBe(true);
    expect(res.result).toContain('已更新进度清单：1/4 项完成，当前进度 33.3%');
    expect(store.getTaskProgressItems('up-ok').map((i) => i.title)).toEqual(['实现', '测试']);
    // 广播：tasks + sessions 各通知一次（看板与任务页同步刷新）
    expect(notified).toEqual(['tasks', 'sessions']);
    // getWorkflow 读到的进度与工具返回一致
    const progress = orch.getWorkflow('up-ok').progress!;
    expect(progress).toMatchObject({ source: 'items', percent: 33.3, completed: 1, total: 4 });
  });

  test('校验失败：原样返回 parseProgressItems 的错误信息，且不改库', async () => {
    const { stub } = setup('up-bad');
    store.setTaskProgressItems('up-bad', [{ title: '原有项', status: 'active', done: 0, total: 1, weight: 1 }]);

    const notArray = await stub.workflowHooks!.updateProgress!(hookCtx('up-bad'), { items: 'nope' });
    expect(notArray).toEqual({ success: false, error: 'items 必须是数组：请提交完整的进度清单' });

    const empty = await stub.workflowHooks!.updateProgress!(hookCtx('up-bad'), { items: [] });
    expect(empty).toEqual({ success: false, error: 'items 不能为空：至少提交 1 个进度项' });

    const dup = await stub.workflowHooks!.updateProgress!(hookCtx('up-bad'), {
      items: [
        { title: '实现', status: 'pending' },
        { title: '实现', status: 'done' },
      ],
    });
    expect(dup.success).toBe(false);
    expect(dup.error).toBe('第 2 项：title 与第 1 项重复（实现）');

    // 全部失败：库里仍是原有清单
    expect(store.getTaskProgressItems('up-bad').map((i) => i.title)).toEqual(['原有项']);
  });

  test('系统自动项标题不可写入（只读验证 / 交付由系统按事实维护）', async () => {
    const { stub } = setup('up-reserved');
    const res = await stub.workflowHooks!.updateProgress!(hookCtx('up-reserved'), {
      items: [
        { title: '实现', status: 'active' },
        { title: AUTO_PROGRESS_DELIVERY_TITLE, status: 'done' },
      ],
    });
    expect(res.success).toBe(false);
    expect(res.error).toContain(`第 2 项：title「${AUTO_PROGRESS_DELIVERY_TITLE}」由系统自动维护`);
    expect(store.getTaskProgressItems('up-reserved')).toEqual([]);
  });
});

describe('update_progress 工具登记与分派', () => {
  test('workflowToolDefs：仅 coordinator 暴露 update_progress（items 必填）', () => {
    const coord = workflowToolDefs('coordinator');
    const def = coord.find((d) => d.function.name === 'update_progress') as any;
    expect(def).toBeTruthy();
    expect(def.function.parameters.required).toEqual(['items']);
    const itemProps = def.function.parameters.properties.items.items.properties;
    expect(Object.keys(itemProps).sort()).toEqual(['done', 'note', 'status', 'title', 'total', 'weight']);
    for (const mode of ['review', 'worker', 'merge', 'chat'] as const) {
      expect(workflowToolDefs(mode).some((d) => d.function.name === 'update_progress')).toBe(false);
    }
  });

  test('executeBuiltinTool：无运行时被拒；注入后转交 updateProgress 回调', async () => {
    const denied = await executeBuiltinTool('update_progress', { items: [] }, { cwd: tmpDir });
    expect(denied).toEqual({ success: false, error: 'update_progress 仅任务总控模式可用' });

    const calls: any[] = [];
    const res = await executeBuiltinTool(
      'update_progress',
      { items: [{ title: '实现', status: 'done' }] },
      {
        cwd: tmpDir,
        workflow: {
          taskId: 't-tool',
          runId: 'run-1',
          agentId: 'builtin-coordinator',
          stageId: null,
          stepId: null,
          mode: 'coordinator',
          updateProgress: (args) => {
            calls.push(args);
            return { success: true, result: '已更新进度清单：1/1 项完成，当前进度 99.9%' };
          },
        },
      }
    );
    expect(calls).toEqual([{ items: [{ title: '实现', status: 'done' }] }]);
    expect(res.success).toBe(true);
    expect(res.result).toContain('已更新进度清单');
  });

  test('自助权策略：update_progress 自动放行（AUTO_TOOLS）', () => {
    const assessment = assessToolCall('update_progress', { items: [] }, 'coordinator', DEFAULT_AUTONOMY_POLICY);
    expect(assessment.effect).toBe('auto');
    expect(assessment.actionKey).toBe('auto:update_progress');
  });
});
