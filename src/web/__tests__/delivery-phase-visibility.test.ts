/**
 * 阶段与交付状态可见性：验收通过即 done（已完成），交付流水线在后台继续；
 * 交付事实只影响已完成任务的 attention（交付失败提示）与收件箱派生待办，不再产生 delivering 阶段。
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

describe('computePhase：验收通过即为已完成（done），交付事实只影响 attention', () => {
  test('已验收但没有交付记录 → done（已完成），不等待用户、无 attention', () => {
    const p = phaseOf(null);
    expect(p.phase).toBe('done');
    expect(p.phaseLabel).toBe('已完成');
    expect(p.statusText).toBe('已完成');
    expect(p.hint).toContain('任务已完成');
    expect(p.waitingOnYou).toBe(false);
    expect(p.attention).toBeNull();
  });

  test('worktree 模式仅 commit 完成（未合并）→ 仍为 done（已完成），不等待用户', () => {
    const p = phaseOf(delivery({ status: 'done', action: 'commit', mergedAt: null, mergeCommit: null }));
    expect(p.phase).toBe('done');
    expect(p.statusText).toBe('已完成');
    expect(p.waitingOnYou).toBe(false);
    expect(p.attention).toBeNull();
  });

  test('worktree 模式 merge 完成 → done', () => {
    const p = phaseOf(delivery({ status: 'done', action: 'merge', mergedAt: T0 + 1, mergeCommit: 'b'.repeat(40) }));
    expect(p.phase).toBe('done');
    expect(p.statusText).toBe('已完成');
  });

  test('direct 模式 commit 完成 → done', () => {
    const p = phaseOf(delivery({ status: 'done', action: 'commit' }), 'direct');
    expect(p.phase).toBe('done');
  });

  test('交付进行中（pending/committing/merging/pushing/resolving）阶段始终 done，不等待用户、无 attention', () => {
    for (const status of ['pending', 'committing', 'merging', 'pushing', 'resolving'] as const) {
      const p = phaseOf(delivery({ status, action: 'merge', conflictAttempts: 1 }));
      expect(p.phase).toBe('done');
      expect(p.statusText).toBe('已完成');
      expect(p.waitingOnYou).toBe(false);
      expect(p.attention).toBeNull();
    }
  });

  test('交付失败且有冲突文件 → done + attention(delivery)，等待用户处理', () => {
    const p = phaseOf(
      delivery({
        status: 'failed',
        action: 'merge',
        conflictAttempts: 1,
        conflictFiles: ['README.md'],
        error: '合并到 main 发生冲突：README.md',
      })
    );
    expect(p.phase).toBe('done');
    expect(p.waitingOnYou).toBe(true);
    expect(p.attention?.kind).toBe('delivery');
    expect(p.attention?.title).toBe('合并冲突，交付失败');
    expect(p.attention?.detail).toContain('README.md');
    expect(p.statusText).toBe('合并冲突，交付失败');
    expect(p.hint).toContain('成果与交付');
  });

  test('交付失败无冲突文件 → attention 标题为「交付失败」，沿用交付错误详情', () => {
    const p = phaseOf(delivery({ status: 'failed', action: 'push', error: '推送被拒绝：non-fast-forward' }));
    expect(p.phase).toBe('done');
    expect(p.waitingOnYou).toBe(true);
    expect(p.attention?.kind).toBe('delivery');
    expect(p.attention?.title).toBe('交付失败');
    expect(p.attention?.detail).toContain('推送被拒绝');
    expect(p.statusText).toBe('交付失败');
  });

  test('交付失败且没有 error/冲突文件时给出默认说明', () => {
    const p = phaseOf(delivery({ status: 'failed', action: 'merge', error: null, conflictFiles: [] }));
    expect(p.attention?.kind).toBe('delivery');
    expect(p.attention?.detail).toContain('查看交付记录并重试交付动作');
  });

  test('已完成任务旁有 ask_user / 审批：进入「待你处理」，不被已完成状态吞掉', () => {
    const base = {
      row: row('worktree'),
      stage: null,
      plan: plan(),
      steps: [],
      delivery: delivery({ status: 'resolving', action: 'merge', conflictAttempts: 1, conflictFiles: ['README.md'] }),
    };
    const q = computePhase({ ...base, pendingApprovals: 0, pendingQuestions: 1 });
    expect(q.phase).toBe('done');
    expect(q.waitingOnYou).toBe(true);
    expect(q.attention?.kind).toBe('question');
    const ap = computePhase({ ...base, pendingApprovals: 2, pendingQuestions: 0 });
    expect(ap.phase).toBe('done');
    expect(ap.waitingOnYou).toBe(true);
    expect(ap.attention?.kind).toBe('approval');
    // 审批优先于提问与交付失败提示
    const both = computePhase({
      ...base,
      pendingApprovals: 1,
      pendingQuestions: 1,
      delivery: delivery({ status: 'failed', action: 'merge', conflictFiles: ['README.md'], error: '冲突' }),
    });
    expect(both.attention?.kind).toBe('approval');
  });

  test('要求推送（requiresPush）不影响阶段：合并完成未推送与推送完成都是 done（不再有 delivering）', () => {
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
    });
    expect(p1.phase).toBe('done');
    expect(p1.statusText).toBe('已完成');
    expect(p1.waitingOnYou).toBe(false);
    const p2 = computePhase({
      row: row('worktree'),
      stage: null,
      plan: plan(),
      steps: [],
      pendingApprovals: 0,
      delivery: { ...merged, pushedAt: T0 + 2, action: 'push' },
    });
    expect(p2.phase).toBe('done');
  });

  test('历史存量已验收任务（仅有 acceptedAt、无交付记录）同样为 done', () => {
    const legacy = computePhase({
      row: row('worktree'),
      stage: null,
      plan: plan({ acceptedAt: T0, status: 'completed' }),
      steps: [],
      pendingApprovals: 0,
      delivery: null,
    });
    expect(legacy.phase).toBe('done');
    expect(legacy.statusText).toBe('已完成');
  });

  test('未验收（无 acceptedAt）的已完成计划 → awaiting_acceptance；取消优先于一切', () => {
    const awaiting = computePhase({
      row: row('worktree'),
      stage: null,
      plan: plan({ acceptedAt: null, status: 'completed' }),
      steps: [],
      pendingApprovals: 0,
      delivery: null,
    });
    expect(awaiting.phase).toBe('awaiting_acceptance');
    const cancelled = computePhase({
      row: row('worktree'),
      stage: null,
      plan: plan({ status: 'cancelled' }),
      steps: [],
      pendingApprovals: 0,
      delivery: delivery({ status: 'failed', error: '冲突', conflictFiles: ['README.md'] }),
    });
    expect(cancelled.phase).toBe('cancelled');
    expect(cancelled.attention).toBeNull();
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

describe('inbox：已完成任务的交付失败派生待办', () => {
  let tmpDir = '';
  let store: WebStore;

  function createTask(id: string, taskStatus = 'done'): void {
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
      taskStatus,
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

  test('已完成任务的交付失败进入 waiting 待办（不被 closed 跳过）；处理中不产生；交付成功后自动消失', () => {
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

    // 自动处理中不产生待办（此时 attention 为空，阶段仍为 done）
    setDelivery('task-failed', { status: 'resolving', error: '合并冲突', conflictFiles: ['README.md'], conflictAttempts: 1 });
    expect(deliveryItems()).toHaveLength(0);

    // 交付成功（合并完成）→ attention 消失，待办保持为空
    setDelivery('task-failed', {
      status: 'done',
      mergedAt: Date.now(),
      mergeCommit: 'd'.repeat(40),
      error: null,
    });
    expect(deliveryItems()).toHaveLength(0);
  });

  test('交付失败但任务已取消：不进入收件箱', () => {
    createTask('task-cancelled');
    store.upsertTaskPlan(plan({ taskId: 'task-cancelled', acceptedAt: Date.now(), status: 'cancelled' }));
    setDelivery('task-cancelled', {
      status: 'failed',
      error: '合并到 master 发生冲突：README.md',
      conflictFiles: ['README.md'],
    });
    expect(deliveryItems()).toHaveLength(0);
  });

  test('交付中（worktree 仅 commit、未合并）不产生交付待办', () => {
    createTask('task-commit-only');
    setDelivery('task-commit-only', { status: 'done', action: 'commit', error: null });
    expect(deliveryItems()).toHaveLength(0);
  });
});
