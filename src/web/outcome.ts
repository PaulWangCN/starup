/**
 * 成果事实包（outcome）：验收后任务代码当前所在位置、改动概况、验证证据、工作区 git 习惯与交付状态。
 * 只读推导，不执行任何 git 写入；非 git 工作区 git=null，git 命令失败容错不抛错。
 */
import * as fs from 'fs';
import { WebStore } from './store';
import { NotFoundError, type TaskOutcomeView } from './types';
import { currentBranch, execGit, getRepoRoot } from './git';
import { parseVerificationRecord } from './verificationRecord';
import { resolveGitHabit } from './gitHabit';
import { toDeliveryView } from './delivery';

function dirExists(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

interface NumstatResult {
  filesChanged: number;
  insertions: number;
  deletions: number;
}

/** 解析 `git diff --numstat`：`<added>\t<deleted>\t<path>`；二进制文件（-）计入文件数、行数为 0。 */
function parseNumstat(stdout: string): NumstatResult {
  let filesChanged = 0;
  let insertions = 0;
  let deletions = 0;
  for (const raw of String(stdout ?? '').replace(/\r\n/g, '\n').split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    const parts = line.split('\t');
    if (parts.length < 3) continue;
    filesChanged += 1;
    const add = Number.parseInt(parts[0], 10);
    const del = Number.parseInt(parts[1], 10);
    if (Number.isFinite(add) && add > 0) insertions += add;
    if (Number.isFinite(del) && del > 0) deletions += del;
  }
  return { filesChanged, insertions, deletions };
}

async function collectGit(task: any, store: WebStore): Promise<TaskOutcomeView['git']> {
  try {
    const isWorktree = task.gitMode === 'worktree';
    let worktreePath: string | null = null;
    let rec: any = null;
    if (isWorktree && task.worktreeId) {
      rec = store.getWorktreeRecord(String(task.worktreeId));
      worktreePath = rec?.path ? String(rec.path) : null;
    }
    const workDir = String((isWorktree ? worktreePath : '') || task.cwd || task.workspacePath || '').trim();
    if (!workDir) return null;
    const workDirExists = dirExists(workDir);
    const probeDir = workDirExists ? workDir : String(task.cwd || task.workspacePath || '').trim();
    if (!probeDir || !dirExists(probeDir)) return null;
    const repoRoot = await getRepoRoot(probeDir).catch(() => null);
    if (!repoRoot) return null;
    const branch =
      String(rec?.branch || task.branch || '').trim() ||
      (await currentBranch(repoRoot).catch(() => null)) ||
      'HEAD';
    const baseBranch =
      String(rec?.baseBranch || task.baseBranch || '').trim() || branch;
    const runDir = workDirExists ? workDir : repoRoot;

    let dirty = false;
    try {
      const st = await execGit(runDir, ['status', '--porcelain'], { allowFailure: true, timeoutMs: 15000 });
      dirty = st.code === 0 && String(st.stdout ?? '').trim().length > 0;
    } catch {
      dirty = false;
    }

    let commitsAhead = 0;
    try {
      const r = await execGit(runDir, ['rev-list', '--count', `${baseBranch}..HEAD`], { allowFailure: true, timeoutMs: 15000 });
      if (r.code === 0) {
        const n = Number.parseInt(String(r.stdout ?? '').trim(), 10);
        if (Number.isFinite(n) && n > 0) commitsAhead = n;
      }
    } catch {
      commitsAhead = 0;
    }

    let stat: NumstatResult = { filesChanged: 0, insertions: 0, deletions: 0 };
    try {
      const r = await execGit(runDir, ['diff', '--numstat', baseBranch], { allowFailure: true, timeoutMs: 20000 });
      if (r.code === 0) stat = parseNumstat(r.stdout);
    } catch {
      stat = { filesChanged: 0, insertions: 0, deletions: 0 };
    }

    let hasOrigin = false;
    try {
      const r = await execGit(repoRoot, ['remote', 'get-url', 'origin'], { allowFailure: true, timeoutMs: 10000 });
      hasOrigin = r.code === 0 && String(r.stdout ?? '').trim().length > 0;
    } catch {
      hasOrigin = false;
    }

    return {
      branch,
      baseBranch,
      worktreePath,
      workDir,
      workDirExists,
      dirty,
      filesChanged: stat.filesChanged,
      insertions: stat.insertions,
      deletions: stat.deletions,
      commitsAhead,
      hasOrigin,
    };
  } catch {
    return null;
  }
}

function collectVerification(taskId: string, store: WebStore): TaskOutcomeView['verification'] {
  try {
    const reviews = store.listTaskArtifacts(taskId).filter((a) => a.type === 'review');
    if (!reviews.length) return null;
    // listTaskArtifacts 按 created_at ASC 返回，取最后一条为最新。
    const artifact = reviews[reviews.length - 1];
    const record = parseVerificationRecord(artifact.content);
    if (!record) return null;
    return {
      passed: record.passed,
      round: record.round,
      summary: record.summary,
      verifiedAt: record.reviewedAt ?? artifact.createdAt ?? null,
      commands: record.commands.map((c) => ({ command: c.command, exitCode: c.exitCode })),
    };
  } catch {
    return null;
  }
}

export async function buildTaskOutcome(store: WebStore, taskId: string): Promise<TaskOutcomeView> {
  const id = String(taskId ?? '').trim();
  const task = id ? store.getSessionRow(id) : null;
  if (!task || task.kind !== 'task') throw new NotFoundError('任务不存在');
  const plan = store.getTaskPlan(id);
  const git = await collectGit(task, store);
  const verification = collectVerification(id, store);
  const habit = await resolveGitHabit(store, task.workspaceId, task.workspacePath || git?.workDir || task.cwd || null);
  let delivery: TaskOutcomeView['delivery'] = null;
  try {
    delivery = toDeliveryView(store.getTaskDelivery(id));
  } catch {
    delivery = null;
  }
  return {
    taskId: id,
    acceptedAt: plan?.acceptedAt ?? null,
    git,
    verification,
    habit,
    delivery,
  };
}
