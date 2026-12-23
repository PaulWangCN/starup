import { spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { GitInfo } from './types';

export class GitError extends Error {
  code: number;
  stdout: string;
  stderr: string;
  constructor(message: string, code: number, stdout = '', stderr = '') {
    super(message);
    this.name = 'GitError';
    this.code = code;
    this.stdout = stdout;
    this.stderr = stderr;
  }
}

export interface GitExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** 直接 spawn git（无 shell），避免 Windows 引号/转义与命令注入问题。 */
export function execGit(
  cwd: string,
  args: string[],
  opts: { timeoutMs?: number; allowFailure?: boolean; input?: string; env?: NodeJS.ProcessEnv } = {}
): Promise<GitExecResult> {
  const timeoutMs = opts.timeoutMs ?? 120000;
  return new Promise((resolve, reject) => {
    if (!fs.existsSync(cwd)) {
      reject(new GitError(`目录不存在：${cwd}`, -1));
      return;
    }
    let child;
    try {
      child = spawn('git', ['-c', 'core.quotepath=false', '-C', cwd, ...args], {
        cwd,
        env: {
          ...process.env,
          ...(opts.env ?? {}),
          GIT_TERMINAL_PROMPT: '0',
          GIT_MERGE_AUTOEDIT: 'no',
        },
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (e: any) {
      reject(new GitError(`无法启动 git：${e?.message || e}`, -1));
      return;
    }
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill();
      } catch {
        /* ignore */
      }
      reject(new GitError(`git ${args.slice(0, 2).join(' ')} 超时（${Math.round(timeoutMs / 1000)}s）`, -1, stdout, stderr));
    }, timeoutMs);
    child.stdout.on('data', (d) => {
      stdout += d.toString('utf8');
    });
    child.stderr.on('data', (d) => {
      stderr += d.toString('utf8');
    });
    child.on('error', (err: any) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new GitError(`无法执行 git：${err?.message || err}`, -1, stdout, stderr));
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const exitCode = typeof code === 'number' ? code : -1;
      if (exitCode !== 0 && !opts.allowFailure) {
        const detail = (stderr || stdout).trim() || `git 退出码 ${exitCode}`;
        reject(new GitError(detail, exitCode, stdout, stderr));
      } else {
        resolve({ code: exitCode, stdout, stderr });
      }
    });
    if (opts.input !== undefined) {
      child.stdin.write(opts.input, 'utf8');
    }
    child.stdin.end();
  });
}

export async function gitText(cwd: string, args: string[], allowFailure = false): Promise<string> {
  const r = await execGit(cwd, args, { allowFailure });
  if (r.code !== 0) return '';
  return r.stdout.replace(/\r\n/g, '\n').trim();
}

export function normalizeFsPath(p: string): string {
  const resolved = path.resolve(p);
  try {
    return fs.realpathSync.native(resolved);
  } catch {
    return resolved;
  }
}

/** 判断目录是否位于某个 git 仓库内；返回规范化的仓库根。 */
export async function getRepoRoot(dir: string): Promise<string | null> {
  try {
    const st = fs.statSync(dir);
    if (!st.isDirectory()) return null;
  } catch {
    return null;
  }
  try {
    const out = await gitText(dir, ['rev-parse', '--show-toplevel'], true);
    if (!out) return null;
    const root = path.resolve(out.split(/\r?\n/)[0].trim());
    return normalizeFsPath(root);
  } catch {
    return null;
  }
}

export async function hasCommits(repoRoot: string): Promise<boolean> {
  try {
    const r = await execGit(repoRoot, ['rev-parse', '--verify', '--quiet', 'HEAD'], { allowFailure: true, timeoutMs: 15000 });
    return r.code === 0;
  } catch {
    return false;
  }
}

export async function currentBranch(dir: string): Promise<string | null> {
  try {
    const r = await execGit(dir, ['symbolic-ref', '--short', '-q', 'HEAD'], { allowFailure: true, timeoutMs: 15000 });
    if (r.code !== 0) return null;
    const b = r.stdout.trim();
    return b || null;
  } catch {
    return null;
  }
}

export async function refExists(repoRoot: string, ref: string): Promise<boolean> {
  if (!ref || ref.startsWith('-')) return false;
  try {
    const r = await execGit(repoRoot, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { allowFailure: true, timeoutMs: 15000 });
    return r.code === 0;
  } catch {
    return false;
  }
}

export async function listBranches(dir: string): Promise<string[]> {
  try {
    const out = await gitText(dir, ['branch', '--format=%(refname:short)'], true);
    return out ? out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean) : [];
  } catch {
    return [];
  }
}

export async function getGitInfo(dir: string, configuredBase?: string | null): Promise<GitInfo> {
  const repoRoot = await getRepoRoot(dir);
  if (!repoRoot) {
    return { isRepo: false, hasCommits: false, repoRoot: null, currentBranch: null, effectiveBaseBranch: null, canWorktree: false };
  }
  const commits = await hasCommits(repoRoot);
  const branch = await currentBranch(repoRoot);
  const effective = (configuredBase && (await refExists(repoRoot, configuredBase)) ? configuredBase : null) || branch || null;
  return {
    isRepo: true,
    hasCommits: commits,
    repoRoot,
    currentBranch: branch,
    effectiveBaseBranch: effective,
    canWorktree: commits && !!effective,
  };
}

export async function isDirty(dir: string): Promise<boolean> {
  try {
    const out = await gitText(dir, ['status', '--porcelain'], true);
    return out.trim().length > 0;
  } catch {
    return false;
  }
}

export async function diffText(dir: string, staged = false): Promise<string> {
  try {
    const args = staged ? ['diff', '--cached', '--no-color'] : ['diff', 'HEAD', '--no-color'];
    const out = await gitText(dir, args, true);
    return out;
  } catch {
    return '';
  }
}

export async function statusShort(dir: string): Promise<string> {
  try {
    return await gitText(dir, ['status', '--short', '--branch'], true);
  } catch {
    return '';
  }
}

/**
 * 把样式化参数校验后原样传给 git（git 本身不识别 --output 等写文件选项时会被拒绝）。
 * 用于受控的只读/增量 git 命令（分支与提交）。
 */
export async function runGitChecked(cwd: string, args: string[]): Promise<string> {
  for (const a of args) {
    if (typeof a !== 'string' || a.includes('\0') || a.includes('\n') || a.includes('\r')) {
      throw new GitError('非法的 git 参数', -1);
    }
  }
  const r = await execGit(cwd, args, { timeoutMs: 180000 });
  return `${r.stdout}${r.stderr}`.trim();
}

/** 创建 worktree 并新建分支：等价于 git worktree add -b <branch> <target> <base>。 */
export async function addWorktree(repoRoot: string, baseBranch: string, branch: string, targetPath: string): Promise<void> {
  if (!(await refExists(repoRoot, baseBranch))) {
    throw new GitError(`基线分支不存在：${baseBranch}`, -1);
  }
  await execGit(repoRoot, ['worktree', 'add', '-b', branch, targetPath, baseBranch], { timeoutMs: 300000 });
}

export async function listGitWorktrees(repoRoot: string): Promise<Array<{ path: string; branch: string | null }>> {
  try {
    const out = await gitText(repoRoot, ['worktree', 'list', '--porcelain'], true);
    const items: Array<{ path: string; branch: string | null }> = [];
    let cur: { path: string; branch: string | null } | null = null;
    for (const line of out.split(/\r?\n/)) {
      if (line.startsWith('worktree ')) {
        if (cur) items.push(cur);
        cur = { path: normalizeFsPath(line.slice(9).trim()), branch: null };
      } else if (line.startsWith('branch ') && cur) {
        cur.branch = line.slice(7).trim().replace(/^refs\/heads\//, '');
      }
    }
    if (cur) items.push(cur);
    return items;
  } catch {
    return [];
  }
}

export async function isBranchMerged(repoRoot: string, branch: string, baseBranch: string): Promise<boolean> {
  try {
    if (!(await refExists(repoRoot, branch)) || !(await refExists(repoRoot, baseBranch))) return false;
    const r = await execGit(repoRoot, ['merge-base', '--is-ancestor', branch, baseBranch], { allowFailure: true, timeoutMs: 20000 });
    return r.code === 0;
  } catch {
    return false;
  }
}

export async function removeWorktree(repoRoot: string, targetPath: string): Promise<void> {
  if (fs.existsSync(targetPath)) {
    await execGit(repoRoot, ['worktree', 'remove', targetPath], { timeoutMs: 120000 });
  } else {
    await execGit(repoRoot, ['worktree', 'prune'], { allowFailure: true, timeoutMs: 60000 });
  }
}

export async function deleteBranch(repoRoot: string, branch: string): Promise<void> {
  await execGit(repoRoot, ['branch', '-d', branch], { timeoutMs: 30000 });
}

export async function createOrSwitchBranch(cwd: string, branch: string, create: boolean): Promise<void> {
  if (create) await execGit(cwd, ['checkout', '-b', branch], { timeoutMs: 60000 });
  else await execGit(cwd, ['checkout', branch], { timeoutMs: 60000 });
}

export async function commitAll(cwd: string, message: string): Promise<{ commit: string; output: string }> {
  const msg = (message || '').trim();
  if (!msg) throw new GitError('提交信息不能为空', -1);
  const beforeHead = await gitText(cwd, ['rev-parse', '--verify', 'HEAD'], true).catch(() => '');
  if (!beforeHead) throw new GitError('当前仓库还没有任何提交（空仓库），无法提交', -1);
  await execGit(cwd, ['add', '-A'], { timeoutMs: 60000 });
  const staged = await execGit(cwd, ['diff', '--cached', '--quiet'], { allowFailure: true });
  if (staged.code === 0) throw new GitError('没有可提交的更改', -1);
  const out = await runGitChecked(cwd, ['commit', '-m', msg]);
  const commit = await gitText(cwd, ['rev-parse', '--short', 'HEAD'], true);
  return { commit: commit || '', output: out };
}

/** 目录占用大小（字节），跳过符号链接/联接点，避免循环与越界。 */
export function dirSizeBytes(dir: string): number {
  let total = 0;
  const stack = [dir];
  let guard = 0;
  while (stack.length > 0 && guard < 500000) {
    guard++;
    const cur = stack.pop() as string;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      const full = path.join(cur, ent.name);
      try {
        if (ent.isSymbolicLink()) continue;
        if (ent.isDirectory()) stack.push(full);
        else if (ent.isFile()) total += fs.statSync(full).size;
      } catch {
        /* 忽略权限/竞态错误 */
      }
    }
  }
  return total;
}

/** 校验并生成分支名片段。 */
export function slugifyBranch(input: string): string {
  const s = (input || 'session')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  return s || 'session';
}

export async function shortHead(cwd: string): Promise<string | null> {
  const h = await gitText(cwd, ['rev-parse', '--short', 'HEAD'], true).catch(() => '');
  return h || null;
}
