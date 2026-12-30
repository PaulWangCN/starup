/**
 * 交付状态可见性：computePhase 由交付事实派生 delivering/delivered 与 attention，
 * 收件箱对交付失败生成派生待办、交付闭环后自动消失。
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { WebStore } from '../store';
import { computePhase } from '../taskPhase';
import { buildInbox } from '../inbox';
import type { SessionRow, TaskPlan, TaskDeliveryView } from '../types';

const T0 = 1_800_000_000_000;

function plan(patch: Partial<TaskPlan> = {}): TaskPlan {
  return {
    taskId: 't1',
    summary: '',
    status: 'completed',
    pauseReason: null,
    pauseKind: null,
    error: null,
    runCount: 0,
    version: 1,
    approvedAt: T0,
    acceptedAt: T0,
    reworkCount: 0,
    autoReworkCount: 0,
    feedback: null,
    degraded: false,
    schedulingVersion: 0,
    createdAt: T0,
    updatedAt: T0,
    ...patch,
  } as TaskPlan;
}

function row(gitMode: SessionRow['gitMode'] = 'worktree') {
  return {
    title: '交付状态测试',
    taskStatus: 'done',
    statusChangedAt: T0,
    createdAt: T0,
    updatedAt: T0,
    autoFlow: false,
    gitMode,
  };
}

function delivery(patch: Partial<TaskDeliveryView> = {}): TaskDeliveryView {
  return {
    status: 'done',
    action: 'commit',
    commit: 'a'.repeat(40),
    mergeCommit: null,
    mergedAt: null,
    pushedAt: null,
    error: null,
    attempts: 1,
    conflictAttempts: 0,
    conflictFiles: [],
    branch: 'starup/task-t1',
    baseBranch: 'main',
    updatedAt: T0,
    ...patch,
  };
}

function phaseOf(d: TaskDeliveryView | null, gitMode: SessionRow['gitMode'] = 'worktree') {
  return computePhase({ row: row(gitMode), stage: null, plan: plan(), steps: [], pendingApprovals: 0, delivery: d });
}

describe('computePhase：验收后按真实交付事实派生阶段', () => {
  test('已验收但没有交付记录 → delivering（已验收，待交付），不算已交付、不等待用户', () => {
    const p = phaseOf(null);
    expect(p.phase).toBe('delivering');
    expect(p.statusText).toContain('已验收，待交付');
    expect(p.waitingOnYou).toBe(false);
    expect(p.attention).toBeNull();
  });

  test('worktree 模式仅 commit 完成（未合并）→ delivering，不等待用户', () => {
    const p = phaseOf(delivery({ status: 'done', action: 'commit', mergedAt: null, mergeCommit: null }));
    expect(p.phase).toBe('delivering');
    expect(p.waitingOnYou).toBe(false);
    expect(p.attention).toBeNull();
  });

  test('worktree 模式 merge 完成 → delivered', () => {
    const p = phaseOf(delivery({ status: 'done', action: 'merge', mergedAt: T0 + 1, mergeCommit: 'b'.repeat(40) }));
    expect(p.phase).toBe('delivered');
  });

  test('direct 模式 commit 完成即可进入 delivered', () => {
    const p = phaseOf(delivery({ status: 'done', action: 'commit' }), 'direct');
    expect(p.phase).toBe('delivered');
  });

  test('冲突自动处理中（resolving）→ delivering，显示第 N 次，不等待用户、不进待处理', () => {
    const p = phaseOf(
      delivery({ status: 'resolving', action: 'merge', conflictAttempts: 1, conflictFiles: ['README.md'], error: '合并冲突' })
    );
    expect(p.phase).toBe('delivering');
    expect(p.statusText).toContain('正在解决合并冲突（第 1 次）');
    expect(p.waitingOnYou).toBe(false);
    expect(p.attention).toBeNull();
  });

  test('交付失败且有冲突文件 → delivering + attention(delivery)，等待用户处理', () => {
    const p = phaseOf(
      delivery({
        status: 'failed',
        action: 'merge',
        conflictAttempts: 1,
        conflictFiles: ['README.md'],
        error: '合并到 main 发生冲突：README.md',
      })
    );
    expect(p.phase).toBe('delivering');
    expect(p.waitingOnYou).toBe(true);
    expect(p.attention?.kind).toBe('delivery');
    expect(p.attention?.title).toContain('合并冲突');
    expect(p.attention?.detail).toContain('README.md');
  });

  test('冲突自动处理中模型发起 ask_user / 审批：进入「待你处理」，不被 delivering 状态吞掉', () => {
    const base = {
      row: row('worktree'),
      stage: null,
      plan: plan(),
      steps: [],
      delivery: delivery({ status: 'resolving', action: 'merge', conflictAttempts: 1, conflictFiles: ['README.md'] }),
    };
    const q = computePhase({ ...base, pendingApprovals: 0, pendingQuestions: 1 });
    expect(q.phase).toBe('delivering');
    expect(q.waitingOnYou).toBe(true);
    expect(q.attention?.kind).toBe('question');
    const ap = computePhase({ ...base, pendingApprovals: 2, pendingQuestions: 0 });
    expect(ap.waitingOnYou).toBe(true);
    expect(ap.attention?.kind).toBe('approval');
  });

  test('约定要求推送（requirePush）：merge 完成但未推送仍为 delivering，推送后才 delivered', () => {
    const merged = delivery({
      status: 'done',
      action: 'merge',
      mergedAt: T0 + 1,
      mergeCommit: 'b'.repeat(40),
      pushedAt: null,
    });
    const p1 = computePhase({
      row: row('worktree'),
      stage: null,
      plan: plan(),
      steps: [],
      pendingApprovals: 0,
      delivery: merged,
      requirePush: true,
    });
    expect(p1.phase).toBe('delivering');
    expect(p1.waitingOnYou).toBe(false);
    const p2 = computePhase({
      row: row('worktree'),
      stage: null,
      plan: plan(),
      steps: [],
      pendingApprovals: 0,
      delivery: { ...merged, pushedAt: T0 + 2, action: 'push' },
      requirePush: true,
    });
    expect(p2.phase).toBe('delivered');
    // 未要求推送时维持原判定
    const p3 = computePhase({
      row: row('worktree'),
      stage: null,
      plan: plan(),
      steps: [],
      pendingApprovals: 0,
      delivery: merged,
      requirePush: false,
    });
    expect(p3.phase).toBe('delivered');
  });

  test('未验收任务保持原阶段（不受交付字段影响）', () => {
    const p = computePhase({
      row: row('worktree'),
      stage: null,
      plan: plan({ acceptedAt: null, status: 'executing' }),
      steps: [],
      pendingApprovals: 0,
      delivery: null,
    });
    expect(p.phase).toBe('developing');
  });
});

describe('inbox：交付失败派生待办', () => {
  let tmpDir = '';
  let store: WebStore;

  function createTask(id: string): void {
    const at = Date.now();
    const t: SessionRow = {
      id,
      kind: 'task',
      title: `交付待办任务 ${id}`,
      description: '',
      workspaceId: 'ws-test',
      workspacePath: tmpDir,
      agentId: 'builtin-assistant',
      agentName: '总控助手',
      agentIcon: 'assistant',
      agentColor: '#2c5f63',
      cwd: tmpDir,
      isolation: false,
      gitMode: 'worktree',
      branch: 'starup/task-x',
      baseBranch: 'master',
      worktreeId: null,
      modelConfigId: null,
      modelId: null,
      taskStatus: 'done',
      taskOrder: null,
      statusChangedAt: null,
      boardId: 'board-default',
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
    store.createTask(t, at);
    store.upsertTaskPlan(plan({ taskId: id, acceptedAt: at }));
  }

  function setDelivery(taskId: string, patch: Partial<TaskDeliveryView>): void {
    store.upsertTaskDelivery({
      taskId,
      status: 'failed',
      lastAction: 'merge',
      commit: 'c'.repeat(40),
      mergeCommit: null,
      mergedAt: null,
      branch: 'starup/task-x',
      baseBranch: 'master',
      error: null,
      attempts: 1,
      conflictAttempts: 0,
      conflictFiles: [],
      pushedAt: null,
      updatedAt: Date.now(),
      ...patch,
    } as any);
  }

  function deliveryItems() {
    return (
      buildInbox(store)
        .groups.find((g) => g.key === 'waiting')
        ?.items.filter((it) => String(it.id).startsWith('delivery:')) ?? []
    );
  }

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(process.env.STARUP_TEST_TMP || os.tmpdir(), 'starup-delivery-inbox-'));
    store = new WebStore(path.join(tmpDir, 'data'));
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
      /* ignore */
    }
  });

  test('交付失败任务进入 waiting 待办；交付闭环后自动消失', () => {
    createTask('task-failed');
    setDelivery('task-failed', {
      status: 'failed',
      error: '合并到 master 发生冲突：README.md',
      conflictFiles: ['README.md'],
      conflictAttempts: 1,
    });
    let items = deliveryItems();
    expect(items).toHaveLength(1);
    expect(items[0].taskId).toBe('task-failed');
    expect(items[0].summary).toContain('交付失败');
    expect(items[0].detail).toContain('README.md');

    // 自动处理中不产生待办（进行中）
    setDelivery('task-failed', { status: 'resolving', error: '合并冲突', conflictFiles: ['README.md'], conflictAttempts: 1 });
    expect(deliveryItems()).toHaveLength(0);

    // 交付闭环（合并完成）→ delivered，待办保持为空
    setDelivery('task-failed', {
      status: 'done',
      mergedAt: Date.now(),
      mergeCommit: 'd'.repeat(40),
      error: null,
    });
    expect(deliveryItems()).toHaveLength(0);
  });

  test('交付中（worktree 仅 commit、未合并）不视为已关闭任务，也不产生交付待办', () => {
    createTask('task-commit-only');
    setDelivery('task-commit-only', { status: 'done', action: 'commit', error: null });
    expect(deliveryItems()).toHaveLength(0);
    expect(buildInbox(store).groups.find((g) => g.key === 'waiting')?.items.some((it) => it.taskId === 'task-commit-only')).toBe(
      false
    );
  });
});
