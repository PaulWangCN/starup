import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { WebStore } from '../store';
import type { SessionRow, TaskPlan } from '../types';
import { buildTaskOutcome } from '../outcome';
import { buildVerificationRecord, formatVerificationContent } from '../verificationRecord';

jest.setTimeout(60_000);

let tmpRoot = '';
const dirs: string[] = [];
const stores: WebStore[] = [];

function mkDir(name: string): string {
  const d = fs.mkdtempSync(path.join(tmpRoot, `${name}-`));
  dirs.push(d);
  return d;
}
function gitEnv(): NodeJS.ProcessEnv {
  return { ...process.env, GIT_TERMINAL_PROMPT: '0' };
}
function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: gitEnv() }).trim();
}
function writeRel(dir: string, rel: string, content: string): void {
  const p = path.join(dir, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content, 'utf8');
}
function commitIn(dir: string, message: string): void {
  git(dir, ['add', '-A']);
  git(dir, ['-c', 'commit.gpgsign=false', 'commit', '-q', '-m', message]);
}
function mkStore(): WebStore {
  const s = new WebStore(path.join(mkDir('data'), 'data'));
  stores.push(s);
  return s;
}
function mkRepo(name: string, opts: { remote?: boolean } = {}): { repo: string; originDir: string } {
  const base = mkDir(name);
  const repo = path.join(base, 'repo');
  const originDir = path.join(base, 'origin.git');
  if (opts.remote) {
    git(base, ['init', '-q', '--bare', '-b', 'master', originDir]);
    git(base, ['clone', '-q', originDir, repo]);
  } else {
    fs.mkdirSync(repo, { recursive: true });
    git(repo, ['init', '-q', '-b', 'master']);
  }
  git(repo, ['config', 'user.name', 'Starup Tester']);
  git(repo, ['config', 'user.email', 'tester@starup.local']);
  git(repo, ['config', 'core.autocrlf', 'false']);
  writeRel(repo, 'README.md', '# outcome fixture\n');
  commitIn(repo, 'init fixture');
  if (opts.remote) git(repo, ['push', '-q', '-u', 'origin', 'master']);
  return { repo, originDir };
}

function baseTaskRow(id: string, cwd: string, overrides: Partial<SessionRow> = {}): SessionRow {
  const now = Date.now();
  return {
    id,
    kind: 'task',
    title: `成果任务 ${id}`,
    description: 'outcome 测试',
    workspaceId: 'ws-test',
    workspacePath: cwd,
    agentId: 'builtin-assistant',
    agentName: '总控助手',
    agentIcon: 'assistant',
    agentColor: '#2c5f63',
    cwd,
    isolation: false,
    gitMode: 'direct',
    branch: null,
    baseBranch: null,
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
    createdAt: now,
    updatedAt: now,
    lastMessageAt: now,
    ...overrides,
  };
}

function plan(store: WebStore, taskId: string, acceptedAt: number | null): void {
  const p: TaskPlan = {
    taskId,
    summary: '成果摘要',
    status: 'completed',
    pauseReason: null,
    pauseKind: null,
    error: null,
    runCount: 1,
    version: 1,
    approvedAt: 1,
    acceptedAt,
    reworkCount: 0,
    autoReworkCount: 0,
    feedback: null,
    degraded: false,
    schedulingVersion: 0,
    createdAt: 1,
    updatedAt: 1,
  };
  store.upsertTaskPlan(p);
}

beforeAll(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'starup-outcome-'));
});
afterEach(() => {
  while (stores.length) {
    try {
      stores.pop()!.close();
    } catch {
      /* ignore */
    }
  }
  while (dirs.length) {
    try {
      fs.rmSync(dirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
    } catch {
      /* ignore */
    }
  }
});
afterAll(() => {
  try {
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  } catch {
    /* ignore */
  }
});

describe('buildTaskOutcome', () => {
  test('非 git 工作区：git=null，verification=null，habit=none，不抛错', async () => {
    const store = mkStore();
    const plain = mkDir('plain');
    const task = baseTaskRow('out-plain-1', plain);
    store.createTask(task, Date.now());
    plan(store, task.id, 12345);
    const out = await buildTaskOutcome(store, task.id);
    expect(out.taskId).toBe(task.id);
    expect(out.acceptedAt).toBe(12345);
    expect(out.git).toBeNull();
    expect(out.verification).toBeNull();
    expect(out.delivery).toBeNull();
    expect(out.habit).toEqual({ source: 'none', text: '', allowsMerge: false, allowsPush: false, requiresPush: false });
  });

  test('direct 仓库：改动统计、dirty、hasOrigin、验证结论、习惯与交付状态', async () => {
    const store = mkStore();
    const { repo } = mkRepo('direct', { remote: true });
    writeRel(repo, 'AGENTS.md', '# 约定\n\n## 提交与推送\n可以合并，不要推送\n');
    const task = baseTaskRow('out-direct-1', repo);
    store.createTask(task, Date.now());
    plan(store, task.id, 999);
    writeRel(repo, 'README.md', '# outcome fixture\nchanged line\n');

    const record = buildVerificationRecord(
      {
        passed: true,
        summary: '类型检查与测试通过',
        commands: [
          { command: 'npx tsc --noEmit', exitCode: 0, evidence: 'ok' },
          { command: 'npm test', exitCode: 0, evidence: 'all pass' },
        ],
      },
      { round: 2, reviewedAt: 5555 }
    );
    store.insertTaskArtifact({
      id: 'rev-out-1',
      taskId: task.id,
      stepId: null,
      stageId: null,
      type: 'review',
      title: '验收通过 · 第 2 轮',
      content: formatVerificationContent(record),
      createdAt: 5555,
    });
    store.upsertTaskDelivery({
      taskId: task.id,
      status: 'done',
      lastAction: 'commit',
      commit: 'a'.repeat(40),
      mergeCommit: null,
      mergedAt: null,
      branch: 'master',
      baseBranch: 'master',
      error: null,
      attempts: 1,
      pushedAt: null,
      updatedAt: 777,
    });

    const out = await buildTaskOutcome(store, task.id);
    expect(out.acceptedAt).toBe(999);
    expect(out.git).not.toBeNull();
    expect(out.git!.branch).toBe('master');
    expect(out.git!.baseBranch).toBe('master');
    expect(out.git!.worktreePath).toBeNull();
    expect(out.git!.workDirExists).toBe(true);
    expect(out.git!.dirty).toBe(true);
    expect(out.git!.filesChanged).toBe(1);
    expect(out.git!.insertions).toBe(1);
    expect(out.git!.deletions).toBe(0);
    expect(out.git!.commitsAhead).toBe(0);
    expect(out.git!.hasOrigin).toBe(true);
    expect(out.verification).toEqual({
      passed: true,
      round: 2,
      summary: '类型检查与测试通过',
      verifiedAt: 5555,
      commands: [
        { command: 'npx tsc --noEmit', exitCode: 0 },
        { command: 'npm test', exitCode: 0 },
      ],
    });
    expect(out.habit.source).toBe('agents_md');
    expect(out.habit.allowsMerge).toBe(true);
    expect(out.habit.allowsPush).toBe(false);
    expect(out.delivery).not.toBeNull();
    expect(out.delivery!.action).toBe('commit');
    expect(out.delivery!.commit).toBe('a'.repeat(40));
    expect(out.delivery!.mergeCommit).toBeNull();
    expect(out.delivery!.mergedAt).toBeNull();
  });

  test('worktree 仓库：分支、worktreePath、commitsAhead 与改动行数', async () => {
    const store = mkStore();
    const { repo } = mkRepo('wt', { remote: false });
    const wtDir = path.join(mkDir('wtparent'), 'wt');
    git(repo, ['worktree', 'add', '-q', '-b', 'starup/task-out-wt', wtDir, 'master']);
    writeRel(wtDir, 'feature.txt', 'line1\nline2\nline3\n');
    commitIn(wtDir, 'feat: add feature');
    store.insertWorktree({
      id: 'wt-out-1',
      sessionId: 'out-wt-1',
      repoRoot: repo,
      repoName: 'repo',
      path: wtDir,
      branch: 'starup/task-out-wt',
      baseBranch: 'master',
      createdAt: Date.now(),
      removedAt: null,
    });
    const task = baseTaskRow('out-wt-1', repo, {
      gitMode: 'worktree',
      isolation: true,
      worktreeId: 'wt-out-1',
      branch: 'starup/task-out-wt',
      baseBranch: 'master',
      cwd: wtDir,
    });
    store.createTask(task, Date.now());
    plan(store, task.id, null);

    const out = await buildTaskOutcome(store, task.id);
    expect(out.acceptedAt).toBeNull();
    expect(out.verification).toBeNull();
    expect(out.git).not.toBeNull();
    expect(out.git!.branch).toBe('starup/task-out-wt');
    expect(out.git!.baseBranch).toBe('master');
    expect(out.git!.worktreePath).toBe(wtDir);
    expect(out.git!.workDir).toBe(wtDir);
    expect(out.git!.workDirExists).toBe(true);
    expect(out.git!.dirty).toBe(false);
    expect(out.git!.commitsAhead).toBe(1);
    expect(out.git!.filesChanged).toBe(1);
    expect(out.git!.insertions).toBe(3);
    expect(out.git!.deletions).toBe(0);
    expect(out.git!.hasOrigin).toBe(false);
    expect(out.habit.source).toBe('none');
  });

  test('工作区 gitHabit 设置覆盖文档来源', async () => {
    const store = mkStore();
    const { repo } = mkRepo('habit', { remote: false });
    writeRel(repo, 'AGENTS.md', '## git\n不要推送\n');
    store.insertWorkspace({
      id: 'ws-test',
      name: '测试',
      path: repo,
      baseBranch: null,
      color: null,
      gitHabit: '可以直接合并并推送',
      createdAt: 1,
      updatedAt: 1,
    });
    const task = baseTaskRow('out-habit-1', repo);
    store.createTask(task, Date.now());
    const out = await buildTaskOutcome(store, task.id);
    expect(out.habit.source).toBe('workspace');
    expect(out.habit.allowsMerge).toBe(true);
    expect(out.habit.allowsPush).toBe(true);
  });

  test('任务不存在时抛出 NotFoundError', async () => {
    const store = mkStore();
    await expect(buildTaskOutcome(store, 'no-such-task')).rejects.toThrow('任务不存在');
  });
});
