/**
 * Git 兜底身份回归测试（模拟全新 CI runner：没有任何全局/系统 Git 身份配置）：
 * - commitAll / mergeSessionWorktree 在缺少 user.name/user.email 时用 StarUp 身份完成提交与 --no-ff 合并；
 * - 仓库/用户已配置身份时保持原身份，不被兜底覆盖。
 */
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { WebStore } from '../store';
import { commitAll, fallbackGitIdentityArgs } from '../git';
import { mergeSessionWorktree } from '../workspaces';
import type { SessionRow, WorktreeRecord } from '../types';

jest.setTimeout(60000);

const ENV_KEYS = [
  'GIT_CONFIG_GLOBAL',
  'GIT_CONFIG_NOSYSTEM',
  'GIT_AUTHOR_NAME',
  'GIT_AUTHOR_EMAIL',
  'GIT_COMMITTER_NAME',
  'GIT_COMMITTER_EMAIL',
  'EMAIL',
];
const ORIGINAL_ENV: Record<string, string | undefined> = {};
let tmp = '';

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function makeRepo(name: string): string {
  const repo = path.join(tmp, name);
  fs.mkdirSync(repo, { recursive: true });
  git(repo, ['init', '-q', '-b', 'main']);
  git(repo, ['config', 'core.autocrlf', 'false']);
  fs.writeFileSync(path.join(repo, 'README.md'), '# identity fixture\n', 'utf8');
  git(repo, ['add', '-A']);
  git(repo, [
    '-c', 'user.name=Fixture',
    '-c', 'user.email=fixture@starup.local',
    '-c', 'commit.gpgsign=false',
    'commit', '-q', '-m', 'init',
  ]);
  return repo;
}

beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'starup-git-identity-'));
  // 模拟 CI：全局/系统配置均无身份，也不从环境变量继承作者信息。
  for (const key of ENV_KEYS) {
    ORIGINAL_ENV[key] = process.env[key];
    delete process.env[key];
  }
  process.env.GIT_CONFIG_GLOBAL = path.join(tmp, 'empty-gitconfig');
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  fs.writeFileSync(process.env.GIT_CONFIG_GLOBAL, '', 'utf8');
});

afterAll(() => {
  for (const key of ENV_KEYS) {
    const value = ORIGINAL_ENV[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch {
    /* ignore */
  }
});

describe('Git 兜底身份（无全局 git 配置）', () => {
  test('无身份时 fallbackGitIdentityArgs 返回 StarUp 参数；配置了身份后返回空', async () => {
    const repo = makeRepo('args');
    expect(await fallbackGitIdentityArgs(repo)).toEqual(['-c', 'user.name=StarUp', '-c', 'user.email=starup@local']);
    git(repo, ['config', 'user.name', 'Repo Owner']);
    git(repo, ['config', 'user.email', 'owner@example.com']);
    expect(await fallbackGitIdentityArgs(repo)).toEqual([]);
  });

  test('commitAll 在无身份环境用 StarUp 提交；仓库已配置身份时保持用户身份', async () => {
    const repo = makeRepo('commit');
    fs.writeFileSync(path.join(repo, 'work.txt'), 'first\n', 'utf8');
    const res = await commitAll(repo, 'chore: fallback identity commit');
    expect(res.commit).toBeTruthy();
    expect(git(repo, ['log', '-1', '--format=%an <%ae>|%cn <%ce>'])).toBe('StarUp <starup@local>|StarUp <starup@local>');

    const configured = makeRepo('commit-configured');
    git(configured, ['config', 'user.name', 'Repo Owner']);
    git(configured, ['config', 'user.email', 'owner@example.com']);
    fs.writeFileSync(path.join(configured, 'work.txt'), 'second\n', 'utf8');
    await commitAll(configured, 'chore: keep configured identity');
    expect(git(configured, ['log', '-1', '--format=%an <%ae>'])).toBe('Repo Owner <owner@example.com>');
  });

  test('mergeSessionWorktree 的 --no-ff 合并在无身份环境同样成功', async () => {
    const repo = makeRepo('merge-repo');
    const wtDir = path.join(tmp, 'merge-wt');
    const branch = 'starup-merge-identity';
    git(repo, ['worktree', 'add', '-q', '-b', branch, wtDir, 'main']);
    fs.writeFileSync(path.join(wtDir, 'feature.txt'), 'merged by fallback\n', 'utf8');
    git(wtDir, ['add', '-A']);
    git(wtDir, [
      '-c', 'user.name=Worker',
      '-c', 'user.email=worker@starup.local',
      '-c', 'commit.gpgsign=false',
      'commit', '-q', '-m', 'feat: worker change',
    ]);

    const store = new WebStore(path.join(tmp, 'merge-data'));
    try {
      store.insertWorkspace({ id: 'ws-merge', name: 'merge', path: repo, baseBranch: 'main', color: null, createdAt: 1, updatedAt: 1 });
      const rec: WorktreeRecord = {
        id: 'wt-merge', sessionId: 'task-merge', repoRoot: repo, repoName: 'merge-repo',
        path: wtDir, branch, baseBranch: 'main', createdAt: 1, removedAt: null,
      };
      store.insertWorktree(rec);
      const now = Date.now();
      const session = {
        id: 'task-merge', kind: 'task', title: 'merge identity', description: '', workspaceId: 'ws-merge',
        workspacePath: repo, agentId: 'builtin-assistant', agentName: '总控助手', agentIcon: 'assistant', agentColor: '#666',
        cwd: wtDir, isolation: true, gitMode: 'worktree', branch, baseBranch: 'main', worktreeId: rec.id,
        modelConfigId: null, modelId: null, boardId: 'board-default', parentTaskId: null, planStepId: null,
        autoFlow: false, taskStatus: 'done', taskOrder: null, statusChangedAt: null, parentSessionId: null,
        budgetMaxCostUsd: 0, budgetMaxTokens: 0, budgetMaxWallMinutes: 0, archivedAt: null,
        createdAt: now, updatedAt: now, lastMessageAt: now,
      } as SessionRow;
      const result = await mergeSessionWorktree(store, session);
      expect(result.ok).toBe(true);
      expect(result.mergeCommit).toBeTruthy();
      expect(git(repo, ['log', '-1', '--format=%s'])).toContain(`合并分支 ${branch} 到 main`);
      expect(git(repo, ['log', '-1', '--format=%an <%ae>|%cn <%ce>'])).toBe('StarUp <starup@local>|StarUp <starup@local>');
      expect(fs.readFileSync(path.join(repo, 'feature.txt'), 'utf8')).toBe('merged by fallback\n');
    } finally {
      store.close();
    }
  });
});
