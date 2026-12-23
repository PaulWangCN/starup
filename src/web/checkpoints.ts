/**
 * 任务工作区检查点：把当前工作区（含未跟踪但未被忽略的文件）保存成一个 Git 对象提交，
 * 仓库在 refs/starup/checkpoints/<taskId>/<id> 下持有该提交。快照不移动 HEAD / 分支，
 * 也看不到被 .gitignore 忽略的产物。回滚直接恢复工作区与索引，同样不切换分支。
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { execGit } from './git';

export interface WorktreeSnapshot {
  commit: string;
  /** 快照前的 HEAD；仓库还没有提交时为 null（此时 tree 为空树）。 */
  base: string | null;
  files: string[];
  insertions: number;
  deletions: number;
  branch: string | null;
}

const IDENTITY_ENV = {
  GIT_AUTHOR_NAME: 'StarUp Checkpoints',
  GIT_AUTHOR_EMAIL: 'checkpoints@starup.local',
  GIT_COMMITTER_NAME: 'StarUp Checkpoints',
  GIT_COMMITTER_EMAIL: 'checkpoints@starup.local',
};

async function headCommit(cwd: string): Promise<string | null> {
  const res = await execGit(cwd, ['rev-parse', '--verify', 'HEAD'], { allowFailure: true });
  return res.code === 0 ? res.stdout.trim() : null;
}

export async function currentBranchName(cwd: string): Promise<string | null> {
  const res = await execGit(cwd, ['symbolic-ref', '--short', '-q', 'HEAD'], { allowFailure: true });
  return res.code === 0 ? res.stdout.trim() || null : null;
}

/** 只读捕获当前工作区，不写入任何 ref。 */
export async function captureWorktreeSnapshot(cwd: string, message = 'StarUp workspace snapshot'): Promise<WorktreeSnapshot> {
  if (!fs.existsSync(cwd)) throw new Error('任务工作区目录不存在，无法创建检查点');
  const check = await execGit(cwd, ['rev-parse', '--is-inside-work-tree'], { allowFailure: true });
  if (check.code !== 0 || check.stdout.trim() !== 'true') throw new Error('任务工作区不是 Git 仓库，无法创建检查点');
  const head = await headCommit(cwd);
  const tmpIndex = path.join(os.tmpdir(), `starup-ckpt-${randomUUID()}.index`);
  const env = { ...IDENTITY_ENV, GIT_INDEX_FILE: tmpIndex };
  try {
    if (head) await execGit(cwd, ['read-tree', head], { env });
    // 若仓库还没有任何提交，直接 git add 会在临时索引上创建条目。
    await execGit(cwd, ['add', '-A'], { env, timeoutMs: 120000 });
    const tree = (await execGit(cwd, ['write-tree'], { env })).stdout.trim();
    const commitArgs = ['commit-tree', tree, '-m', message];
    if (head) commitArgs.push('-p', head);
    const commit = (await execGit(cwd, commitArgs, { env })).stdout.trim();
    const base = head;
    const files = base
      ? (await execGit(cwd, ['diff', '--name-only', '--no-renames', base, commit])).stdout
          .split(/\r?\n/)
          .map((s) => s.trim())
          .filter(Boolean)
      : (await execGit(cwd, ['ls-tree', '-r', '--name-only', commit])).stdout
          .split(/\r?\n/)
          .map((s) => s.trim())
          .filter(Boolean);
    let insertions = 0;
    let deletions = 0;
    const numstat = base
      ? await execGit(cwd, ['diff', '--numstat', '--no-renames', base, commit])
      : await execGit(cwd, ['diff-tree', '--no-commit-id', '--numstat', '-r', '--root', commit]);
    for (const line of numstat.stdout.split(/\r?\n/)) {
      const parts = line.split('\t');
      if (parts.length < 3) continue;
      if (/^\d+$/.test(parts[0])) insertions += Number(parts[0]);
      if (/^\d+$/.test(parts[1])) deletions += Number(parts[1]);
    }
    const branch = await currentBranchName(cwd);
    return { commit, base, files, insertions, deletions, branch };
  } finally {
    for (const p of [tmpIndex, `${tmpIndex}.lock`]) {
      try {
        if (fs.existsSync(p)) fs.rmSync(p, { force: true });
      } catch {
        /* ignore */
      }
    }
  }
}

/** 捕获并把快照登记到 refs/starup/checkpoints/<taskId>/<checkpointId>。 */
export async function saveWorktreeSnapshot(
  cwd: string,
  taskId: string,
  checkpointId: string,
  message: string
): Promise<WorktreeSnapshot & { ref: string }> {
  const snap = await captureWorktreeSnapshot(cwd, message);
  const ref = `refs/starup/checkpoints/${taskId}/${checkpointId}`;
  await execGit(cwd, ['update-ref', ref, snap.commit]);
  return { ...snap, ref };
}

/**
 * 把任务工作区恢复到指定快照提交。会删除快照之后新增、且能被 Git 看见的文件
 * （.gitignore 中的文件保留），并把快照之后的修改/删除还原到索引与工作区。
 * 不移动任务分支 HEAD；调用方必须先把「当前工作区」备份为 pre_rollback 快照。
 */
export async function restoreWorktreeSnapshot(cwd: string, targetCommit: string): Promise<{ commit: string; removed: string[] }> {
  if (!fs.existsSync(cwd)) throw new Error('任务工作区目录不存在，无法回滚检查点');
  const check = await execGit(cwd, ['cat-file', '-t', targetCommit], { allowFailure: true });
  if (check.code !== 0 || check.stdout.trim() !== 'commit') {
    throw new Error('检查点快照对象不存在，可能仓库已被重新创建或对象已被清理');
  }
  const current = await captureWorktreeSnapshot(cwd, 'StarUp workspace before rollback');
  const status = await execGit(cwd, ['diff', '--name-status', '--no-renames', '-z', targetCommit, current.commit]);
  const tokens = status.stdout.split('\0');
  const removed: string[] = [];
  const root = path.resolve(cwd);
  for (let i = 0; i + 1 < tokens.length; i += 2) {
    const flag = tokens[i];
    const rel = tokens[i + 1];
    if (flag !== 'A' || !rel) continue;
    const abs = path.resolve(root, rel);
    if (abs !== root && abs.startsWith(root + path.sep)) {
      try {
        if (fs.existsSync(abs) && fs.lstatSync(abs).isFile()) {
          fs.rmSync(abs, { force: true });
          removed.push(rel);
        }
      } catch {
        /* 单个文件删除失败不中断整体回滚，随后 read-tree 会继续 */
      }
    }
  }
  await execGit(cwd, ['read-tree', '--reset', '-u', targetCommit], { timeoutMs: 120000 });
  return { commit: targetCommit, removed };
}
