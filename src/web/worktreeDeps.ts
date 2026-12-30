/**
 * 任务 worktree 的依赖共享与安全清理。
 *
 * 背景：任务/步骤 worktree 位于仓库外（或仓内独立目录）时没有 `node_modules`，
 * `npm run build` / `npm run test` 会直接因 `tsc` / `jest` 找不到而失败；此前由人工在部分
 * worktree 里建 `node_modules` junction 共享主仓依赖。但 worktree 清理路径（`git worktree remove`
 * 与 `fs.rmSync(recursive)`）会跟随 junction 删除链接目标，导致其它 worktree 与主仓依赖被一起清空。
 *
 * 约定：
 * - 创建任务/步骤 worktree 后，按需把主仓 `node_modules` 以 junction（Windows）/ 目录符号链接（POSIX）挂进来；
 *   仅当 `node_modules` 已被 git 忽略时才挂（避免把链接当未跟踪文件污染工作树状态）。
 * - 任何 worktree 删除动作（git worktree remove / rmSync）之前必须先 `unlinkWorktreeDeps` 只解除链接本身；
 *   解除失败时宁可不删目录，也不能递归进入链接目标。
 */
import * as fs from 'fs';
import * as path from 'path';
import { execFileSync, spawnSync } from 'child_process';
import { gitText } from './git';

function pathIsDir(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** worktree 下的 node_modules 是否为链接（junction / symlink），而不是真实依赖目录。 */
export function isLinkedWorktreeDeps(worktreeDir: string): boolean {
  try {
    return fs.lstatSync(path.join(worktreeDir, 'node_modules')).isSymbolicLink();
  } catch {
    return false;
  }
}

/** 解析可共享的依赖源：同仓库主工作树（或传入的 repoCwd）下真实的 node_modules 目录。 */
export function resolveWorktreeNodeModulesSource(worktreeDir: string, repoCwd?: string): string | null {
  let root = repoCwd;
  if (!root) {
    try {
      const common = execFileSync(
        'git',
        ['-C', worktreeDir, 'rev-parse', '--path-format=absolute', '--git-common-dir'],
        { encoding: 'utf8', timeout: 15000, windowsHide: true }
      ).trim();
      if (common) {
        const abs = path.resolve(common);
        root = path.basename(abs).toLowerCase() === '.git' ? path.dirname(abs) : abs;
      }
    } catch {
      root = undefined;
    }
  }
  if (!root) return null;
  const src = path.join(root, 'node_modules');
  if (!pathIsDir(src)) return null;
  try {
    return fs.realpathSync(src);
  } catch {
    return null;
  }
}

function isIgnoredByGit(worktreeDir: string, rel: string): boolean {
  try {
    execFileSync('git', ['-C', worktreeDir, 'check-ignore', '-q', '--', rel], {
      stdio: 'ignore',
      timeout: 15000,
      windowsHide: true,
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * 判断 node_modules 是否被忽略，覆盖 POSIX 上目录符号链接被 Git 视作非目录的情况。
 * 用 `git check-ignore` 直接查忽略规则，而不是 `git status --porcelain -- node_modules`：
 * 刚签出的 worktree 首次 `git status` 会因 racy-git 对全部跟踪文件做内容校验（上百个文件冷读
 * 在 Windows 上可达数秒），而 check-ignore 不读索引、不扫描工作区，且对已跟踪路径同样报“未忽略”。
 */
function isDepsIgnored(worktreeDir: string): boolean {
  try {
    const r = spawnSync('git', ['-C', worktreeDir, 'check-ignore', '-q', '--', 'node_modules'], {
      stdio: 'ignore',
      timeout: 15000,
      windowsHide: true,
    });
    return r.status === 0;
  } catch {
    return false;
  }
}

/**
 * 确保 worktree 下的 `node_modules` 链接被 Git 忽略。
 * POSIX 上目录符号链接在 Git 看来是文件，`.gitignore` 里的目录规则（如 `node_modules/`）不会命中，
 * `git status` 会把它当未跟踪文件（污染工作树状态，甚至被判脏而阻止合并/交付）。
 * 链接未被忽略时把 `node_modules` 写入该 worktree 自己的本地 exclude（不影响主仓与其它 worktree）。
 */
export function ensureWorktreeDepsIgnored(worktreeDir: string): boolean {
  if (isDepsIgnored(worktreeDir)) return true;
  try {
    const out = execFileSync(
      'git',
      ['-C', worktreeDir, 'rev-parse', '--path-format=absolute', '--git-path', 'info/exclude'],
      { encoding: 'utf8', timeout: 15000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }
    ).trim();
    if (!out) return false;
    const exclude = path.resolve(out);
    fs.mkdirSync(path.dirname(exclude), { recursive: true });
    const current = fs.existsSync(exclude) ? fs.readFileSync(exclude, 'utf8') : '';
    const lines = current.split(/\r?\n/).map((line) => line.trim());
    if (!lines.includes('node_modules') && !lines.includes('/node_modules') && !lines.includes('node_modules/')) {
      const prefix = current && !current.endsWith('\n') ? '\n' : '';
      fs.appendFileSync(exclude, `${prefix}node_modules\r\n`, 'utf8');
    }
    return isDepsIgnored(worktreeDir);
  } catch {
    return false;
  }
}

/**
 * 为 worktree 挂接共享 node_modules（幂等）。
 * - 目标位置已有任何形态的 node_modules 时不覆盖；
 * - `requireIgnored` 默认 true：仅当 `node_modules` 被 git 忽略时才创建链接；
 * - 源优先取 `repoCwd`，缺省经 git 找到主工作树；源本身经 realpath 解引用，避免多级链接。
 */
export function linkWorktreeDeps(
  worktreeDir: string,
  opts: { repoCwd?: string; requireIgnored?: boolean } = {}
): boolean {
  try {
    const dest = path.join(worktreeDir, 'node_modules');
    try {
      fs.lstatSync(dest);
      return false;
    } catch {
      /* 不存在才继续 */
    }
    const src = resolveWorktreeNodeModulesSource(worktreeDir, opts.repoCwd);
    if (!src) return false;
    let realWorktree = worktreeDir;
    try {
      realWorktree = fs.realpathSync(worktreeDir);
    } catch {
      /* 使用原路径比较 */
    }
    if (path.resolve(src).toLowerCase() === path.resolve(realWorktree, 'node_modules').toLowerCase()) return false;
    // 目录尚不存在时必须带尾斜杠查询，否则 `node_modules/` 这类仅匹配目录的忽略规则不会命中。
    if (opts.requireIgnored !== false && !isIgnoredByGit(worktreeDir, 'node_modules/')) return false;
    fs.symlinkSync(src, dest, process.platform === 'win32' ? 'junction' : 'dir');
    if (!ensureWorktreeDepsIgnored(worktreeDir)) {
      // 无法让 Git 忽略该链接时宁可撤销链接，也不能把 node_modules 暴露成未跟踪文件。
      unlinkWorktreeDeps(worktreeDir);
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * 只解除 worktree 下的 node_modules 链接，绝不删链接目标内容；真实目录不受影响。
 * 返回解除后是否已不存在链接。
 */
export function unlinkWorktreeDeps(worktreeDir: string): boolean {
  const nm = path.join(worktreeDir, 'node_modules');
  let st: fs.Stats;
  try {
    st = fs.lstatSync(nm);
  } catch {
    return true;
  }
  if (!st.isSymbolicLink()) return true;
  try {
    fs.unlinkSync(nm);
  } catch {
    try {
      fs.rmdirSync(nm);
    } catch {
      /* 交给调用方决定是否放弃删除 */
    }
  }
  return !isLinkedWorktreeDeps(worktreeDir);
}

/**
 * 只清理与指定 worktree 路径匹配的 `.git/worktrees/<name>` 元数据。
 * 不使用全局 `git worktree prune`：并发场景下别人的 worktree 可能刚建好目录、元数据尚未落全，
 * 全局 prune 可能误删其元数据。匹配依据是各元数据目录 `gitdir` 文件里的 `<worktree>/.git` 路径。
 */
export async function removeWorktreeMetadata(repoDir: string, worktreePath: string): Promise<boolean> {
  if (!pathIsDir(repoDir)) return false;
  const common = await gitText(repoDir, ['rev-parse', '--path-format=absolute', '--git-common-dir'], true).catch(() => '');
  if (!common) return false;
  const commonDir = path.isAbsolute(common) ? common : path.resolve(repoDir, common);
  const adminRoot = path.join(commonDir, 'worktrees');
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(adminRoot, { withFileTypes: true });
  } catch {
    return false;
  }
  const wanted = path.resolve(worktreePath, '.git').toLowerCase();
  let removed = false;
  for (const ent of entries) {
    if (!ent.isDirectory()) continue;
    const adminDir = path.join(adminRoot, ent.name);
    let gitdir = '';
    try {
      gitdir = fs.readFileSync(path.join(adminDir, 'gitdir'), 'utf8').trim();
    } catch {
      continue;
    }
    if (!gitdir) continue;
    const resolved = path.resolve(adminDir, gitdir).toLowerCase();
    if (resolved !== wanted) continue;
    try {
      fs.rmSync(adminDir, { recursive: true, force: true });
      removed = true;
    } catch {
      /* 元数据目录被占用则留给后续清理 */
    }
  }
  return removed;
}
