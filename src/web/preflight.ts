/**
 * StarUp 2.4 工作区环境预检与依赖准备。
 * 只读诊断优先：检查目录、Git、Node 工具链、package.json、锁文件、依赖、脚本、磁盘空间。
 * 依赖准备只执行根据锁文件推导出的固定包管理器安装命令，不拼接用户输入。
 */
import * as fs from 'fs';
import * as path from 'path';
import { execFile, exec } from 'child_process';
import { promisify } from 'util';
import { WebStore } from './store';
import { BadRequestError, NotFoundError, PreflightAction, PreflightCheck, PrepareResult, WorkspacePreflight } from './types';
import { getGitInfo } from './git';

const execFileAsync = promisify(execFile);
const execAsync = promisify(exec);

type PackageManager = NonNullable<WorkspacePreflight['packageManager']>;

const LOCKFILES: Array<{ file: string; manager: PackageManager }> = [
  { file: 'pnpm-lock.yaml', manager: 'pnpm' },
  { file: 'yarn.lock', manager: 'yarn' },
  { file: 'bun.lockb', manager: 'bun' },
  { file: 'bun.lock', manager: 'bun' },
  { file: 'package-lock.json', manager: 'npm' },
  { file: 'npm-shrinkwrap.json', manager: 'npm' },
];

/** 根据 package.json 的 packageManager 字段与锁文件推断包管理器。 */
export function detectPackageManager(dir: string): PackageManager | null {
  const pkgPath = path.join(dir, 'package.json');
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      const declared = typeof pkg?.packageManager === 'string' ? pkg.packageManager.split('@')[0] : '';
      if (declared === 'npm' || declared === 'pnpm' || declared === 'yarn' || declared === 'bun') return declared;
    } catch {
      /* package.json 损坏时继续按锁文件推断 */
    }
  }
  for (const item of LOCKFILES) {
    if (fs.existsSync(path.join(dir, item.file))) return item.manager;
  }
  return fs.existsSync(pkgPath) ? 'npm' : null;
}

/** 推导安装命令：优先可复现安装（有锁文件），并避免在已有 node_modules 时重复全新安装。 */
export function installCommandFor(manager: PackageManager, hasLockfile: boolean, installed: boolean): string {
  if (manager === 'pnpm') return hasLockfile ? 'pnpm install --frozen-lockfile' : 'pnpm install';
  if (manager === 'yarn') return hasLockfile ? 'yarn install --frozen-lockfile' : 'yarn install';
  if (manager === 'bun') return hasLockfile ? 'bun install --frozen-lockfile' : 'bun install';
  if (hasLockfile && !installed) return 'npm ci';
  return 'npm install';
}

async function readVersion(cmd: string, args: string[]): Promise<string | null> {
  // Windows 上 npm/pnpm/yarn/bun 实际是 .cmd 批处理入口；Node 18+ 不再允许 execFile 直接启动 .cmd，
  // 必须交给系统 shell。这里的 cmd 只来自受控的固定包管理器名，args 是字面量版本参数，不拼接用户输入。
  const isWindowsBatch = process.platform === 'win32' && /\.(cmd|bat)$/i.test(cmd);
  try {
    const { stdout } = isWindowsBatch
      ? await execAsync(`${cmd} ${args.join(' ')}`, { timeout: 5000, windowsHide: true })
      : await execFileAsync(cmd, args, { timeout: 5000, windowsHide: true });
    const text = String(stdout || '').trim();
    return text || null;
  } catch {
    return null;
  }
}

function diskFree(dir: string): number | null {
  try {
    const fn = (fs as any).statfsSync;
    if (typeof fn !== 'function') return null;
    const stat = fn(dir);
    return Number(stat.bavail) * Number(stat.bsize);
  } catch {
    return null;
  }
}

function fmtBytes(n: number): string {
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(1)} GB`;
  if (n >= 1024 ** 2) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(n / 1024))} KB`;
}

/** 构建工作区环境预检（只读，不修改工作区）。 */
export async function preflightWorkspace(store: WebStore, workspaceId: string): Promise<WorkspacePreflight> {
  const ws = store.getWorkspaceRow(workspaceId);
  if (!ws) throw new NotFoundError('工作区不存在');
  const checkedAt = Date.now();
  const dir = ws.path;
  const checks: PreflightCheck[] = [];
  const actions: PreflightAction[] = [];
  const exists = fs.existsSync(dir);
  const isDir = exists && fs.statSync(dir).isDirectory();
  checks.push({
    id: 'path',
    label: '工作区目录',
    status: isDir ? 'pass' : 'fail',
    detail: isDir ? dir : exists ? `路径存在但不是目录：${dir}` : `目录不存在：${dir}`,
    hint: isDir ? '' : '请重新选择或创建工作区目录',
  });
  if (!isDir) {
    return {
      workspaceId: ws.id,
      workspaceName: ws.name,
      path: dir,
      checkedAt,
      ready: false,
      summary: '工作区目录不可用，无法继续检查',
      checks,
      actions,
      packageManager: null,
      git: null,
      scripts: [],
      dependenciesInstalled: false,
      diskFreeBytes: null,
      nodeVersion: null,
    };
  }

  // 外部探测互不依赖：Git 信息、node 版本、包管理器版本同一轮并行执行；未提交改动计数与 Git 探测同时发起
  // （非仓库或无提交时丢弃结果）。原先 4–5 次子进程串行累计，Windows 上单次预检要 200ms 以上。
  const manager = detectPackageManager(dir);
  const dirtyPromise = countDirty(dir);
  const [git, nodeVersion, pmVersion] = (await Promise.all([
    getGitInfo(dir, ws.baseBranch || null).catch(() => null),
    readVersion('node', ['--version']),
    manager
      ? readVersion(process.platform === 'win32' ? `${manager}.cmd` : manager, ['--version'])
      : Promise.resolve(null),
  ])) as [WorkspacePreflight['git'], string | null, string | null];
  const dirtyCount = git?.isRepo && git.hasCommits ? await dirtyPromise : 0;
  checks.push({
    id: 'git',
    label: 'Git 仓库',
    status: git?.isRepo && git.hasCommits ? 'pass' : 'warn',
    detail: git?.isRepo
      ? git.hasCommits
        ? `${git.currentBranch ?? 'detached HEAD'} · 基线 ${git.effectiveBaseBranch ?? '未知'}${dirtyCount ? ` · ${dirtyCount} 个未提交改动` : ' · 工作区干净'}`
        : 'Git 仓库尚无提交'
      : '未发现 Git 仓库',
    hint: git?.isRepo && git.hasCommits ? '' : '没有可用的 Git 历史时，任务将直接在工作区运行，无法创建隔离 worktree 与检查点',
  });

  let pkg: any = null;
  let pkgValid = false;
  const pkgPath = path.join(dir, 'package.json');
  const hasPkg = fs.existsSync(pkgPath);
  if (hasPkg) {
    try {
      pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      pkgValid = true;
    } catch {
      pkgValid = false;
    }
  }
  const hasLockfile = LOCKFILES.some((l) => fs.existsSync(path.join(dir, l.file)));
  const installed = fs.existsSync(path.join(dir, 'node_modules'));
  const scripts = Object.keys(pkg?.scripts ?? {});

  checks.push({
    id: 'node',
    label: 'Node.js 运行时',
    status: nodeVersion ? 'pass' : hasPkg ? 'fail' : 'warn',
    detail: nodeVersion ? `Node ${nodeVersion}` : '未找到 node 命令',
    hint: nodeVersion ? '' : '安装 Node.js 并确保 node 在 PATH 中',
  });

  checks.push({
    id: 'package',
    label: '项目清单',
    status: !hasPkg ? 'warn' : pkgValid ? 'pass' : 'fail',
    detail: !hasPkg
      ? '未发现 package.json（非 Node 项目可忽略）'
      : pkgValid
        ? `${pkg?.name || '未命名项目'} ${pkg?.version || ''}`.trim()
        : 'package.json 不是合法 JSON',
    hint: !hasPkg ? '非 Node 项目将跳过依赖准备' : pkgValid ? '' : '修复 package.json 语法后再开始任务',
  });
  checks.push({
    id: 'packageManager',
    label: '包管理器',
    status: !manager ? 'warn' : pmVersion ? 'pass' : hasPkg ? 'fail' : 'warn',
    detail: manager ? `${manager}${pmVersion ? ` ${pmVersion}` : '（未检测到可执行命令）'}${hasLockfile ? ' · 已发现锁文件' : ' · 无锁文件'}` : '非 Node 项目，无需包管理器',
    hint: manager && !pmVersion ? `安装或启用 ${manager}，或补全 PATH` : '',
  });

  const depsStatus: PreflightCheck['status'] = !hasPkg || !pkgValid ? 'warn' : installed ? 'pass' : 'warn';
  checks.push({
    id: 'dependencies',
    label: '依赖就绪',
    status: depsStatus,
    detail: !hasPkg
      ? '无需检查依赖'
      : installed
        ? `node_modules 已存在${manager ? '，可直接开始任务' : ''}`
        : '尚未安装 node_modules',
    hint: hasPkg && !installed ? '可执行下方「准备依赖」，或让任务中的 Agent 自行安装' : '',
  });
  if (hasPkg && pkgValid && !installed && manager) {
    const command = installCommandFor(manager, hasLockfile, installed);
    actions.push({
      id: 'install',
      label: '准备依赖',
      description: manager === 'npm' ? '使用 npm 安装项目依赖（固定命令，最长 10 分钟）' : `使用 ${manager} 安装项目依赖（固定命令，最长 10 分钟）`,
      command,
    });
  }

  if (hasPkg && pkgValid) {
    const hasTest = scripts.includes('test');
    const hasBuild = scripts.includes('build');
    checks.push({
      id: 'scripts',
      label: '验证与构建脚本',
      status: hasTest || hasBuild ? 'pass' : 'warn',
      detail: scripts.length
        ? `可用脚本：${scripts.slice(0, 8).join('、')}${hasTest ? '' : '（无 test）'}${hasBuild ? '' : '（无 build）'}`
        : 'package.json 未定义 scripts',
      hint: hasTest || hasBuild ? '' : '补上 test / build 脚本，验证者和验收单才能自动引用测试证据',
    });
  } else if (!hasPkg) {
    checks.push({
      id: 'scripts',
      label: '验证与构建脚本',
      status: 'warn',
      detail: '非 Node 项目，跳过 npm 脚本检查',
      hint: '可在任务验收单中人工补充验证证据',
    });
  }

  const free = diskFree(dir);
  if (free !== null) {
    checks.push({
      id: 'disk',
      label: '磁盘空间',
      status: free < 200 * 1024 ** 2 ? 'fail' : free < 1024 ** 3 ? 'warn' : 'pass',
      detail: `可用 ${fmtBytes(free)}`,
      hint: free < 1024 ** 3 ? '空间偏紧：worktree 与依赖安装可能占满磁盘' : '',
    });
  }

  const failed = checks.some((c) => c.status === 'fail');
  const warns = checks.filter((c) => c.status === 'warn');
  const ready = !failed;
  const summary = failed
    ? '发现阻塞项，请先修复标红的检查项'
    : warns.length
      ? `可以开始，但有 ${warns.length} 项建议处理`
      : '环境就绪，可以开始任务';

  return {
    workspaceId: ws.id,
    workspaceName: ws.name,
    path: dir,
    checkedAt,
    ready,
    summary,
    checks,
    actions,
    packageManager: manager,
    git,
    scripts,
    dependenciesInstalled: installed,
    diskFreeBytes: free,
    nodeVersion,
  };
}

async function countDirty(dir: string): Promise<number> {
  try {
    const { execGit } = require('./git') as typeof import('./git');
    const res = await execGit(dir, ['status', '--porcelain'], { timeoutMs: 5000, allowFailure: true });
    return String(res.stdout || '')
      .split(/\r?\n/)
      .filter((l) => l.trim()).length;
  } catch {
    return 0;
  }
}

/** 准备依赖：执行预检推导出的固定安装命令；返回安装输出和最新预检。 */
export async function prepareWorkspaceDependencies(store: WebStore, workspaceId: string): Promise<PrepareResult> {
  const before = await preflightWorkspace(store, workspaceId);
  const action = before.actions.find((a) => a.id === 'install');
  if (!action) {
    return {
      ok: true,
      workspaceId,
      command: '',
      output: before.dependenciesInstalled ? '依赖已就绪，无需安装' : '当前工作区没有需要安装的 Node 依赖',
      durationMs: 0,
      preflight: before,
    };
  }
  if (before.checks.find((c) => c.id === 'packageManager')?.status === 'fail') {
    throw new BadRequestError(before.checks.find((c) => c.id === 'packageManager')?.hint || '包管理器不可用，无法准备依赖');
  }
  const started = Date.now();
  const output = await new Promise<string>((resolve) => {
    exec(
      action.command,
      {
        cwd: before.path,
        timeout: 600_000,
        maxBuffer: 6 * 1024 * 1024,
        windowsHide: true,
        env: { ...process.env, CI: '1', npm_config_fund: 'false', npm_config_audit: 'false' },
      },
      (err: any, stdout: any, stderr: any) => {
        const text = `${stdout || ''}\n${stderr || ''}`.trim();
        const tail = text.length > 12000 ? `…（已截断）\n${text.slice(-12000)}` : text;
        if (err) resolve(`${tail}${tail ? '\n' : ''}[失败] ${err.message || '安装命令执行失败'}`);
        else resolve(tail || '安装命令执行完成（无输出）');
      }
    );
  });
  const durationMs = Date.now() - started;
  const after = await preflightWorkspace(store, workspaceId);
  const ok = after.dependenciesInstalled || after.actions.every((a) => a.id !== 'install');
  return { ok, workspaceId, command: action.command, output, durationMs, preflight: after };
}
