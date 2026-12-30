/**
 * 检测主仓是否正处于进行中的人工 git 操作（rebase / merge / cherry-pick / revert / am / bisect）。
 *
 * git 交付动作在改动任何分支或工作区之前调用它：主仓若停在未完成的 rebase/merge 等状态，
 * 交付继续执行可能把用户的人工操作打乱，因此应安全中止并提示用户先完成或中止该操作。
 *
 * 判定只看 git 元数据目录（`git rev-parse --git-dir`，worktree 下是 `.git/worktrees/<name>`），
 * 与当前是否脏工作区无关；任何异常都返回 null，绝不向调用方抛错。
 */
import * as fs from 'fs';
import * as path from 'path';
import { gitText } from './git';

export type GitOperationKind = 'rebase' | 'merge' | 'cherry-pick' | 'revert' | 'am' | 'bisect';

export interface GitOperationState {
  kind: GitOperationKind;
  label: string;
}

const LABELS: Record<GitOperationKind, string> = {
  rebase: 'rebase（交互式变基）进行中',
  merge: 'merge（合并）进行中',
  'cherry-pick': 'cherry-pick（拣选提交）进行中',
  revert: 'revert（还原提交）进行中',
  am: 'am（应用补丁）进行中',
  bisect: 'bisect（二分查找）进行中',
};

function stateOf(kind: GitOperationKind, label?: string): GitOperationState {
  return { kind, label: label ?? LABELS[kind] };
}

function exists(p: string): boolean {
  try {
    return fs.existsSync(p);
  } catch {
    return false;
  }
}

/** 取目录对应的 git dir（绝对路径）；非仓库或出错返回 null。 */
async function resolveGitDir(repoDir: string): Promise<string | null> {
  try {
    const abs = await gitText(repoDir, ['rev-parse', '--path-format=absolute', '--git-dir'], true);
    if (abs) {
      const first = abs.replace(/\r?\n/g, '\n').split('\n')[0].trim();
      if (first) return path.resolve(first);
    }
  } catch {
    /* 旧版 git 不支持 --path-format，走回退 */
  }
  try {
    const rel = await gitText(repoDir, ['rev-parse', '--git-dir'], true);
    if (rel) {
      const first = rel.replace(/\r?\n/g, '\n').split('\n')[0].trim();
      if (first) return path.isAbsolute(first) ? path.resolve(first) : path.resolve(repoDir, first);
    }
  } catch {
    /* 非 Git 目录 */
  }
  return null;
}

/**
 * 检测 repoDir 对应的 checkout 当前是否处于进行中的 git 操作。
 * 返回首个命中的状态；没有进行中的操作（或无法判定）返回 null。
 */
export async function detectGitOperationInProgress(repoDir: string): Promise<GitOperationState | null> {
  try {
    const dir = String(repoDir ?? '').trim();
    if (!dir) return null;
    let st: fs.Stats;
    try {
      st = fs.statSync(dir);
    } catch {
      return null;
    }
    if (!st.isDirectory()) return null;
    const gitDir = await resolveGitDir(dir);
    if (!gitDir) return null;

    // 1) rebase 优先：交互式 rebase 使用 rebase-merge，普通 rebase / git am 使用 rebase-apply（含 applying 文件时是 am）
    if (exists(path.join(gitDir, 'rebase-merge'))) return stateOf('rebase');
    if (exists(path.join(gitDir, 'rebase-apply'))) {
      if (exists(path.join(gitDir, 'rebase-apply', 'applying'))) return stateOf('am');
      return stateOf('rebase', 'rebase（变基）进行中');
    }
    // 2) merge
    if (exists(path.join(gitDir, 'MERGE_HEAD'))) return stateOf('merge');
    // 3) revert：git revert 也会写 CHERRY_PICK_HEAD，因此先判 REVERT_HEAD 再判 cherry-pick
    if (exists(path.join(gitDir, 'REVERT_HEAD'))) return stateOf('revert');
    // 4) cherry-pick（单提交用 CHERRY_PICK_HEAD，多提交序列用 sequencer/todo）
    if (exists(path.join(gitDir, 'CHERRY_PICK_HEAD')) || exists(path.join(gitDir, 'sequencer', 'todo'))) {
      return stateOf('cherry-pick');
    }
    // 5) bisect
    if (exists(path.join(gitDir, 'BISECT_LOG'))) return stateOf('bisect');
    return null;
  } catch {
    return null;
  }
}
