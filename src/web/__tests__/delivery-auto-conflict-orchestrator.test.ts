/**
 * 端到端（无大模型）：验收后自动交付 → 合并冲突 → 编排器调用 runner.runConflictResolveTurn 自动解决
 * → 自动重试 merge → 交付闭环进入 delivered；无法自动解决时转「待你处理」并进入收件箱。
 */
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { WebStore } from '../store';
import { WorkflowOrchestrator } from '../orchestrator';
import { buildInbox } from '../inbox';
import { buildPhaseInfo } from '../taskPhase';
import type { SessionRow, TaskPlan } from '../types';
import type { MergeConflictInfo } from '../delivery';

jest.setTimeout(120_000);

const contexts: Array<{ dir: string; store: WebStore }> = [];

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function writeRel(dir: string, rel: string, content: string): void {
  const p = path.join(dir, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content, 'utf8');
}

function commitAll(dir: string, message: string): void {
  git(dir, ['add', '-A']);
  git(dir, ['-c', 'commit.gpgsign=false', 'commit', '-q', '-m', message]);
}

function basePlan(taskId: string): TaskPlan {
  const at = Date.now();
  return {
    taskId,
    summary: '交付自动冲突处理测试',
    status: 'completed',
    pauseReason: null,
    pauseKind: null,
    error: null,
    runCount: 1,
    version: 1,
    approvedAt: at - 1000,
    acceptedAt: null,
    reworkCount: 0,
    autoReworkCount: 0,
    feedback: null,
    degraded: false,
    schedulingVersion: 0,
    createdAt: at - 2000,
    updatedAt: at,
  } as TaskPlan;
}

interface Ctx {
  dir: string;
  repo: string;
  store: WebStore;
  orch: WorkflowOrchestrator;
  taskId: string;
  wtDir: string;
  branch: string;
}

function setup(
  name: string,
  impl: (info: MergeConflictInfo) => Promise<{ runId: string; messageId: string; result: Promise<{ status: string; error?: string }> }>
): Ctx {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `starup-auto-conflict-${name}-`));
  const repo = path.join(dir, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  git(repo, ['init', '-q', '-b', 'main']);
  git(repo, ['config', 'user.name', 'Starup Tester']);
  git(repo, ['config', 'user.email', 'tester@starup.local']);
  git(repo, ['config', 'core.autocrlf', 'false']);
  writeRel(repo, 'README.md', 'base\n');
  writeRel(repo, 'shared.txt', 'base shared\n');
  // 工作区 git 习惯：允许自动合并到基线（自动交付无需询问）
  writeRel(repo, 'AGENTS.md', '## Git 交付\n可以直接合并到基线分支。\n');
  commitAll(repo, 'init fixture');

  const taskId = `task-${name}`;
  const branch = `starup/task-${name}`;
  const wtDir = path.join(dir, `wt-${name}`);
  git(repo, ['worktree', 'add', '-q', '-b', branch, wtDir, 'main']);
  // 任务分支改动 shared.txt 并提交
  writeRel(wtDir, 'shared.txt', 'task side\n');
  commitAll(wtDir, 'task side change');
  // 基线同期改动 shared.txt（制造冲突）
  writeRel(repo, 'shared.txt', 'main side\n');
  commitAll(repo, 'main side change');

  const store = new WebStore(path.join(dir, 'data'));
  contexts.push({ dir, store });
  store.insertWorktree({
    id: `wt-${name}`,
    sessionId: taskId,
    repoRoot: repo,
    repoName: 'repo',
    path: wtDir,
    branch,
    baseBranch: 'main',
    createdAt: Date.now(),
    removedAt: null,
  });
  const at = Date.now();
  const task: SessionRow = {
    id: taskId,
    kind: 'task',
    title: `自动冲突处理任务 ${name}`,
    description: '',
    workspaceId: 'ws-test',
    workspacePath: repo,
    agentId: 'builtin-assistant',
    agentName: '总控助手',
    agentIcon: 'assistant',
    agentColor: '#2c5f63',
    cwd: wtDir,
    isolation: true,
    gitMode: 'worktree',
    branch,
    baseBranch: 'main',
    worktreeId: `wt-${name}`,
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
  store.createTask(task, at);
  store.upsertTaskPlan(basePlan(taskId));

  const runner: any = {
    notify: () => undefined,
    runConflictResolveTurn: async (_taskId: string, info: MergeConflictInfo) => impl(info),
  };
  const orch = new WorkflowOrchestrator(store, runner);
  return { dir, repo, store, orch, taskId, wtDir, branch };
}

async function waitUntil(fn: () => boolean, timeoutMs = 30000, label = '条件'): Promise<void> {
  const start = Date.now();
  while (!fn()) {
    if (Date.now() - start > timeoutMs) throw new Error(`等待${label}超时`);
    await new Promise((r) => setTimeout(r, 15));
  }
}

afterEach(() => {
  while (contexts.length) {
    const c = contexts.pop()!;
    try {
      c.store.close();
    } catch {
      /* ignore */
    }
    try {
      fs.rmSync(c.dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 120 });
    } catch {
      /* ignore */
    }
  }
});

describe('验收后自动交付 + 合并冲突自动处理闭环（编排器端到端）', () => {
  test('冲突 → 模型回合解决 → 自动重试合并成功 → 任务进入 delivered，期间显示交付中且不出现完成', async () => {
    let called = 0;
    let observed: { status?: string; phase?: string; inboxPending?: number } = {};
    const ctx = setup('resolved', async (info) => {
      called += 1;
      observed = {
        status: ctx.store.getTaskDelivery(ctx.taskId)?.status,
        phase: ctx.orch.getWorkflow(ctx.taskId).phase,
        inboxPending: buildInbox(ctx.store)
          .groups.find((g) => g.key === 'waiting')
          ?.items.filter((it) => String(it.id).startsWith('delivery:')).length,
      };
      // 模拟模型：把基线合入任务分支并解决冲突后提交到任务分支
      try {
        git(info.workDir, ['merge', '--no-edit', info.baseTip]);
      } catch {
        /* 预期冲突 */
      }
      writeRel(info.workDir, 'shared.txt', 'resolved both sides\n');
      commitAll(info.workDir, 'resolve merge conflict');
      return { runId: 'r1', messageId: 'm1', result: Promise.resolve({ status: 'completed' }) };
    });

    const accepted = ctx.orch.accept(ctx.taskId);
    expect(accepted.plan?.acceptedAt).toBeGreaterThan(0);
    expect(accepted.phase).toBe('delivering');

    await waitUntil(() => {
      const d = ctx.store.getTaskDelivery(ctx.taskId);
      return !!d && (d.status === 'done' || d.status === 'failed');
    }, 30000, '自动交付闭环');

    expect(called).toBe(1);
    expect(observed.status).toBe('resolving');
    expect(observed.phase).toBe('delivering');
    expect(observed.inboxPending).toBe(0);

    const delivery = ctx.store.getTaskDelivery(ctx.taskId)!;
    expect(delivery.status).toBe('done');
    expect(delivery.lastAction).toBe('merge');
    expect(delivery.mergeCommit).toBeTruthy();
    expect(delivery.mergedAt).toBeGreaterThan(0);
    expect(delivery.conflictAttempts).toBe(1);
    expect(ctx.orch.getWorkflow(ctx.taskId).phase).toBe('delivered');
    expect(fs.readFileSync(path.join(ctx.repo, 'shared.txt'), 'utf8')).toBe('resolved both sides\n');
    const waiting = buildInbox(ctx.store).groups.find((g) => g.key === 'waiting')?.items ?? [];
    expect(waiting.filter((it) => String(it.id).startsWith('delivery:'))).toHaveLength(0);
  });

  test('模型回合失败 → 交付 failed，任务停在 delivering + 待你处理 attention，并进入收件箱待办', async () => {
    let called = 0;
    const ctx = setup('failed', async () => {
      called += 1;
      return { runId: 'r2', messageId: 'm2', result: Promise.resolve({ status: 'failed', error: '模型无法调和双方改动' }) };
    });
    const mainBefore = git(ctx.repo, ['rev-parse', 'main']);

    ctx.orch.accept(ctx.taskId);
    await waitUntil(() => {
      const d = ctx.store.getTaskDelivery(ctx.taskId);
      return !!d && (d.status === 'done' || d.status === 'failed');
    }, 30000, '自动交付结束');

    expect(called).toBe(1);
    const delivery = ctx.store.getTaskDelivery(ctx.taskId)!;
    expect(delivery.status).toBe('failed');
    expect(delivery.conflictFiles).toEqual(['shared.txt']);
    expect(delivery.error).toContain('shared.txt');
    expect(git(ctx.repo, ['rev-parse', 'main'])).toBe(mainBefore);

    const wf = ctx.orch.getWorkflow(ctx.taskId);
    expect(wf.phase).toBe('delivering');
    expect(wf.phase).not.toBe('delivered');
    expect(wf.waitingOnYou).toBe(true);
    const phaseInfo = buildPhaseInfo(ctx.store, ctx.store.getSessionRow(ctx.taskId)!);
    expect(phaseInfo.attention?.kind).toBe('delivery');
    expect(phaseInfo.attention?.title).toContain('合并冲突');

    const waiting = buildInbox(ctx.store).groups.find((g) => g.key === 'waiting')?.items ?? [];
    const item = waiting.find((it) => it.id === `delivery:${ctx.taskId}`);
    expect(item).toBeTruthy();
    expect(item!.summary).toContain('交付失败');
    expect(item!.detail).toContain('shared.txt');
  });
});
