/**
 * 合并冲突自动处理闭环（DeliveryManager.onMergeConflict）回归测试：
 * - 冲突时进入 resolving 并持久化 conflictAttempts/conflictFiles，调用回调；
 * - 回调在任务分支解决冲突后自动重试合并 → done；
 * - 回调失败 → failed 且错误含冲突信息；
 * - 超过自动处理次数上限后不再调用回调 → failed；
 * - 未配置回调时保持原有失败语义。
 */
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { WebStore } from '../store';
import type { SessionRow, TaskPlan } from '../types';
import { DeliveryManager, type DeliveryEvent, type MergeConflictInfo } from '../delivery';

jest.setTimeout(120_000);

const NOW = 1_800_000_000_000;
const contexts: Array<{ dir: string; store: WebStore }> = [];

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function writeRel(dir: string, rel: string, content: string): void {
  const p = path.join(dir, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content, 'utf8');
  git(dir, ['add', '-A']);
  git(dir, ['-c', 'commit.gpgsign=false', 'commit', '-q', '-m', `update ${rel}`]);
}

function planRow(taskId: string): TaskPlan {
  return {
    taskId,
    summary: '冲突自动处理测试计划',
    status: 'completed',
    pauseReason: null,
    pauseKind: null,
    error: null,
    runCount: 1,
    version: 1,
    approvedAt: NOW - 1000,
    acceptedAt: NOW,
    reworkCount: 0,
    autoReworkCount: 0,
    feedback: null,
    degraded: false,
    schedulingVersion: 2,
    createdAt: NOW - 2000,
    updatedAt: NOW,
  };
}

interface Ctx {
  dir: string;
  repo: string;
  store: WebStore;
  delivery: DeliveryManager;
  events: DeliveryEvent[];
  taskId: string;
  wtDir: string;
  branch: string;
}

function setup(
  name: string,
  opts: {
    onMergeConflict?: (info: MergeConflictInfo) => Promise<{ resolved: boolean; error?: string }>;
    maxConflictAttempts?: number;
  } = {}
): Ctx {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `starup-conflict-${name}-`));
  const repo = path.join(dir, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  git(repo, ['init', '-q', '-b', 'master']);
  git(repo, ['config', 'user.name', 'Starup Tester']);
  git(repo, ['config', 'user.email', 'tester@starup.local']);
  git(repo, ['config', 'core.autocrlf', 'false']);
  writeRel(repo, 'README.md', 'base\n');

  const taskId = `task-${name}`;
  const branch = `starup/task-${name}`;
  const wtDir = path.join(dir, `wt-${name}`);
  git(repo, ['worktree', 'add', '-q', '-b', branch, wtDir, 'master']);
  // 任务分支改动 README.md
  writeRel(wtDir, 'README.md', 'task change\n');
  // 基线也改动 README.md（制造冲突）
  writeRel(repo, 'README.md', 'base change\n');

  const store = new WebStore(path.join(dir, 'data'));
  contexts.push({ dir, store });
  store.insertWorktree({
    id: `wt-${name}`,
    sessionId: taskId,
    repoRoot: repo,
    repoName: 'repo',
    path: wtDir,
    branch,
    baseBranch: 'master',
    createdAt: Date.now(),
    removedAt: null,
  });
  const task: SessionRow = {
    id: taskId,
    kind: 'task',
    title: `冲突自动处理任务 ${name}`,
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
    baseBranch: 'master',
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
    createdAt: Date.now(),
    updatedAt: Date.now(),
    lastMessageAt: Date.now(),
  };
  store.createTask(task, Date.now());
  store.upsertTaskPlan(planRow(taskId));

  const events: DeliveryEvent[] = [];
  const delivery = new DeliveryManager({
    store,
    now: () => Date.now(),
    emitEvent: (_taskId, e) => {
      events.push({ ...e });
    },
    onMergeConflict: opts.onMergeConflict,
    maxConflictAttempts: opts.maxConflictAttempts,
  });
  return { dir, repo, store, delivery, events, taskId, wtDir, branch };
}

async function mergeTask(ctx: Ctx): Promise<void> {
  const res = await ctx.delivery.startAction(ctx.taskId, 'merge', { confirmed: true });
  expect(res.started).toBe(true);
  await ctx.delivery.waitForIdle(ctx.taskId);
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

describe('合并冲突自动处理闭环', () => {
  test('冲突 → resolving（持久化冲突文件与次数）→ 回调在任务分支解决后自动重试合并成功 → done', async () => {
    let calls = 0;
    let seenDuringCallback: { status?: string; conflictFiles?: string[]; conflictAttempts?: number; resolved?: string } = {};
    const ctx = setup('resolved', {
      onMergeConflict: async (info) => {
        calls += 1;
        const row = ctx.store.getTaskDelivery(ctx.taskId);
        seenDuringCallback = {
          status: row?.status,
          conflictFiles: row?.conflictFiles,
          conflictAttempts: row?.conflictAttempts,
          resolved: info.conflictFiles.join(','),
        };
        // 模型在任务分支解决冲突：把基线合入任务分支，保留双方有效改动并提交
        try {
          git(ctx.wtDir, ['merge', '--no-edit', 'master']);
        } catch {
          /* 预期冲突，随后手动解决 */
        }
        writeRel(ctx.wtDir, 'README.md', 'resolved both\n');
        return { resolved: true };
      },
    });

    await mergeTask(ctx);
    expect(calls).toBe(1);
    expect(seenDuringCallback.status).toBe('resolving');
    expect(seenDuringCallback.conflictFiles).toEqual(['README.md']);
    expect(seenDuringCallback.conflictAttempts).toBe(1);
    expect(seenDuringCallback.resolved).toBe('README.md');

    const view = ctx.delivery.getDelivery(ctx.taskId)!;
    expect(view.status).toBe('done');
    expect(view.action).toBe('merge');
    expect(view.error).toBeNull();
    expect(view.mergeCommit).toBeTruthy();
    expect(view.mergedAt).toBeGreaterThan(0);
    expect(view.conflictAttempts).toBe(1);
    expect(fs.readFileSync(path.join(ctx.repo, 'README.md'), 'utf8')).toBe('resolved both\n');
    // 临时集成工作树已清理
    expect(git(ctx.repo, ['worktree', 'list', '--porcelain']).match(/^worktree /gm) || []).toHaveLength(2);
  });

  test('回调返回 resolved:false → failed，基线保持不变，错误含冲突与失败原因', async () => {
    const ctx = setup('failed', {
      onMergeConflict: async () => ({ resolved: false, error: '无法自动调和双方改动' }),
    });
    const masterBefore = git(ctx.repo, ['rev-parse', 'master']);
    await mergeTask(ctx);
    const view = ctx.delivery.getDelivery(ctx.taskId)!;
    expect(view.status).toBe('failed');
    expect(view.conflictAttempts).toBe(1);
    expect(view.conflictFiles).toEqual(['README.md']);
    expect(view.error).toContain('README.md');
    expect(view.error).toContain('无法自动调和双方改动');
    expect(git(ctx.repo, ['rev-parse', 'master'])).toBe(masterBefore);
    // 冲突已中止，主仓无进行中的合并
    expect(fs.existsSync(path.join(ctx.repo, '.git', 'MERGE_HEAD'))).toBe(false);
  });

  test('回调解了冲突但再次冲突：不超过自动处理次数上限，仍失败且不再调用回调', async () => {
    let calls = 0;
    const ctx = setup('exhausted', {
      maxConflictAttempts: 1,
      onMergeConflict: async () => {
        calls += 1;
        // 回调声称已解决但实际未改动任务分支 → 重试仍冲突
        return { resolved: true };
      },
    });
    await mergeTask(ctx);
    expect(calls).toBe(1);
    const view = ctx.delivery.getDelivery(ctx.taskId)!;
    expect(view.status).toBe('failed');
    expect(view.conflictAttempts).toBe(2);
    expect(view.error).toContain('上限');
  });

  test('未配置 onMergeConflict 时保持原语义：直接 failed 并提示冲突文件', async () => {
    const ctx = setup('no-callback');
    await mergeTask(ctx);
    const view = ctx.delivery.getDelivery(ctx.taskId)!;
    expect(view.status).toBe('failed');
    expect(view.error).toContain('发生冲突');
    expect(view.error).toContain('README.md');
    expect(view.conflictAttempts).toBe(1);
  });
});
