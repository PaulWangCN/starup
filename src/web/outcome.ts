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

    const recordedBranch = String(rec?.branch || task.branch || '').trim();
    const recordedBase = String(rec?.baseBranch || task.baseBranch || '').trim();

    // 工作区状态、领先提交数、改动统计与 origin 探测互不依赖：同一轮并行执行。
    // 原实现串行起 4 个 git 子进程（Windows 每次 20–100ms，diff --numstat 在大仓库更慢），
    // 页面每次轮询 outcome 都要累计支付；并行后冷路径耗时接近最慢的那一条命令。
    const runProbes = (dir: string, base: string) =>
      Promise.all([
        execGit(dir, ['status', '--porcelain'], { allowFailure: true, timeoutMs: 15000 }).catch(() => null),
        execGit(dir, ['rev-list', '--count', `${base}..HEAD`], { allowFailure: true, timeoutMs: 15000 }).catch(() => null),
        execGit(dir, ['diff', '--numstat', base], { allowFailure: true, timeoutMs: 20000 }).catch(() => null),
        execGit(dir, ['remote', 'get-url', 'origin'], { allowFailure: true, timeoutMs: 10000 }).catch(() => null),
      ]);

    let repoRoot: string | null;
    let branch = recordedBranch;
    let baseBranch = recordedBase;
    let probes: Awaited<ReturnType<typeof runProbes>>;
    if (workDirExists && recordedBranch) {
      // 最常见路径：工作目录存在且分支已记录。仓库根探测与 4 条只读命令一起并行发起，
      // 不再先等一轮 `rev-parse --show-toplevel`（Windows 单次 spawn 60–90ms）。
      baseBranch = recordedBase || recordedBranch;
      const [root, res] = await Promise.all([
        getRepoRoot(probeDir).catch(() => null),
        runProbes(workDir, baseBranch),
      ]);
      repoRoot = root;
      probes = res;
      if (!repoRoot) return null;
    } else {
      // 回退路径：需要先知道仓库根才能定位运行目录或从仓库根读取当前分支。
      repoRoot = await getRepoRoot(probeDir).catch(() => null);
      if (!repoRoot) return null;
      if (!branch) branch = (await currentBranch(repoRoot).catch(() => null)) || 'HEAD';
      baseBranch = recordedBase || branch;
      const runDir = workDirExists ? workDir : repoRoot;
      probes = await runProbes(runDir, baseBranch);
    }
    const [statusRes, revListRes, diffRes, originRes] = probes;

    const dirty = !!statusRes && statusRes.code === 0 && String(statusRes.stdout ?? '').trim().length > 0;

    let commitsAhead = 0;
    if (revListRes && revListRes.code === 0) {
      const n = Number.parseInt(String(revListRes.stdout ?? '').trim(), 10);
      if (Number.isFinite(n) && n > 0) commitsAhead = n;
    }

    const stat: NumstatResult =
      diffRes && diffRes.code === 0 ? parseNumstat(diffRes.stdout) : { filesChanged: 0, insertions: 0, deletions: 0 };

    const hasOrigin = !!originRes && originRes.code === 0 && String(originRes.stdout ?? '').trim().length > 0;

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
