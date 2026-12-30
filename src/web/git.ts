import { spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { GitInfo } from './types';
import { withRepoLock } from './repoLock';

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

interface GitStateProbe {
  repoRoot: string | null;
  hasCommits: boolean;
  currentBranch: string | null;
}

/**
 * 单次 git 进程同时探测 repoRoot / hasCommits / currentBranch。
 * `rev-parse --show-toplevel --abbrev-ref HEAD` 在正常仓库输出「根路径 + 分支名」并退出 0；
 * 空仓库（尚无提交）输出「根路径 + HEAD」但退出 128；非仓库无 stdout。相比
 * getRepoRoot + hasCommits + currentBranch 三次 spawn，省掉两次 Windows 进程启动（单次约 10–60ms）。
 */
async function probeGitState(dir: string): Promise<GitStateProbe> {
  const none: GitStateProbe = { repoRoot: null, hasCommits: false, currentBranch: null };
  try {
    const st = fs.statSync(dir);
    if (!st.isDirectory()) return none;
  } catch {
    return none;
  }
  let r: GitExecResult;
  try {
    r = await execGit(dir, ['rev-parse', '--show-toplevel', '--abbrev-ref', 'HEAD'], { allowFailure: true, timeoutMs: 15000 });
  } catch {
    return none;
  }
  const lines = r.stdout
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0 || !lines[0] || lines[0] === 'HEAD') return none;
  const repoRoot = normalizeFsPath(path.resolve(lines[0]));
  if (r.code === 0) {
    const branch = lines[1] && lines[1] !== 'HEAD' ? lines[1] : null;
    return { repoRoot, hasCommits: true, currentBranch: branch };
  }
  // 空仓库：rev-parse --abbrev-ref 只给出占位 HEAD；回退到 symbolic-ref 保留“空仓库也返回分支名”的旧语义。
  return { repoRoot, hasCommits: false, currentBranch: await currentBranch(repoRoot) };
}

export async function getGitInfo(dir: string, configuredBase?: string | null): Promise<GitInfo> {
  const state = await probeGitState(dir);
  if (!state.repoRoot) {
    return { isRepo: false, hasCommits: false, repoRoot: null, currentBranch: null, effectiveBaseBranch: null, canWorktree: false };
  }
  const { repoRoot, hasCommits: commits, currentBranch: branch } = state;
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
  // `.git/worktrees/*` 是共享元数据：所有 worktree add/remove/prune 按仓库 common dir 串行。
  await withRepoLock(repoRoot, async () => {
    if (!(await refExists(repoRoot, baseBranch))) {
      throw new GitError(`基线分支不存在：${baseBranch}`, -1);
    }
    await execGit(repoRoot, ['worktree', 'add', '-b', branch, targetPath, baseBranch], { timeoutMs: 300000 });
  }, { timeoutMs: 300000 });
}

export async function isBranchMerged(repoRoot: string, branch: string, baseBranch: string): Promise<boolean> {
  // 单次 `merge-base --is-ancestor` 即可：任一 ref 不存在时 git 以非 0 退出，与先 refExists 再判断等价，
  // 但省掉两次子进程启动（旧实现 3 次 spawn ≈ 200ms，现在 1 次 ≈ 60ms）。
  if (!branch || !baseBranch || branch.startsWith('-') || baseBranch.startsWith('-')) return false;
  try {
    const r = await execGit(repoRoot, ['merge-base', '--is-ancestor', branch, baseBranch], { allowFailure: true, timeoutMs: 20000 });
    return r.code === 0;
  } catch {
    return false;
  }
}

export async function deleteBranch(repoRoot: string, branch: string): Promise<void> {
  await withRepoLock(repoRoot, async () => {
    await execGit(repoRoot, ['branch', '-d', branch], { timeoutMs: 30000 });
  }, { timeoutMs: 120000 });
}

/** 自动化提交/合并的兜底身份：全新 CI runner 或未配置 Git 身份的机器上也能生成提交。 */
const FALLBACK_IDENTITY_ARGS = ['-c', 'user.name=StarUp', '-c', 'user.email=starup@local'];

/**
 * 生成提交/合并所需的身份兜底参数：
 * - 仓库/全局/环境已配置 Git 身份（user.name + user.email）时返回空数组，保留用户身份；
 * - 完全缺失身份时返回 StarUp 兜底 `-c` 参数，避免 `git commit` / `git merge --no-ff` 因
 *   "Author/Committer identity unknown" 失败（例如未配置全局身份的 GitHub Actions ubuntu runner）。
 */
export async function fallbackGitIdentityArgs(cwd: string): Promise<string[]> {
  const checks = await Promise.all(
    ['GIT_COMMITTER_IDENT', 'GIT_AUTHOR_IDENT'].map((kind) =>
      execGit(cwd, ['var', kind], { allowFailure: true, timeoutMs: 10000 }).catch(() => null)
    )
  );
  const ok = checks.every((r) => r && r.code === 0 && r.stdout.trim().length > 0);
  return ok ? [] : [...FALLBACK_IDENTITY_ARGS];
}

export async function commitAll(cwd: string, message: string): Promise<{ commit: string; output: string }> {
  const msg = (message || '').trim();
  if (!msg) throw new GitError('提交信息不能为空', -1);
  // 同一仓库的不同 worktree 共享 index/refs 锁文件；提交与 add/commit 判定在仓库锁内完成。
  return withRepoLock(cwd, async () => {
    const beforeHead = await gitText(cwd, ['rev-parse', '--verify', 'HEAD'], true).catch(() => '');
    if (!beforeHead) throw new GitError('当前仓库还没有任何提交（空仓库），无法提交', -1);
    await execGit(cwd, ['add', '-A'], { timeoutMs: 60000 });
    const staged = await execGit(cwd, ['diff', '--cached', '--quiet'], { allowFailure: true });
    if (staged.code === 0) throw new GitError('没有可提交的更改', -1);
    const identity = await fallbackGitIdentityArgs(cwd);
    const out = await runGitChecked(cwd, [...identity, 'commit', '-m', msg]);
    const commit = await gitText(cwd, ['rev-parse', '--short', 'HEAD'], true);
    return { commit: commit || '', output: out };
  }, { timeoutMs: 300000 });
}

/** 解析完整提交 sha；ref 不存在/输出非法返回 null。 */
export async function revParse(repoRoot: string, ref: string): Promise<string | null> {
  const r = String(ref || '').trim();
  if (!r || r.startsWith('-')) return null;
  try {
    const out = await gitText(repoRoot, ['rev-parse', '--verify', '--quiet', `${r}^{commit}`], true);
    return /^[0-9a-f]{40,64}$/i.test(out) ? out : null;
  } catch {
    return null;
  }
}

/** ancestor 是否为 descendant 的祖先（含相等）。 */
export async function isAncestor(repoRoot: string, ancestor: string, descendant: string): Promise<boolean> {
  if (!ancestor || !descendant || ancestor.startsWith('-') || descendant.startsWith('-')) return false;
  try {
    const r = await execGit(repoRoot, ['merge-base', '--is-ancestor', ancestor, descendant], { allowFailure: true, timeoutMs: 20000 });
    return r.code === 0;
  } catch {
    return false;
  }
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
