import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { spawn } from 'child_process';
import { Worker } from 'worker_threads';
import { randomUUID as uuid } from 'crypto';
import { WebStore } from './store';
import {
  BadRequestError,
  ConflictError,
  GitInfo,
  HttpError,
  ManagedWorktree,
  NotFoundError,
  SessionRow,
  Workspace,
  WorktreeInfo,
  WorktreeRecord,
} from './types';
import {
  addWorktree,
  commitAll,
  currentBranch,
  dirSizeBytes,
  execGit,
  fallbackGitIdentityArgs,
  getGitInfo,
  getRepoRoot,
  gitText,
  hasCommits,
  isBranchMerged,
  isDirty,
  normalizeFsPath,
  refExists,
  shortHead,
  slugifyBranch,
  syncBaseForWorktree,
} from './git';
import type { BaseSyncResult } from './git';
import { repoLockKeyFor, withRepoLock } from './repoLock';
import { isLinkedWorktreeDeps, linkWorktreeDeps, removeWorktreeMetadata, unlinkWorktreeDeps } from './worktreeDeps';
// 共享纯类型统一来自单一类型源；仅类型导入/导出，运行期零依赖、零代码生成。
import type { GitFileDiff } from '../shared/apiTypes';
export type { GitFileDiff } from '../shared/apiTypes';
export { removeWorktreeMetadata } from './worktreeDeps';

export type WorkspaceRow = Omit<Workspace, 'git' | 'sessionCount' | 'isDefault'>;

/** 工作区 git 习惯文本上限（字符）。 */
export const MAX_GIT_HABIT_CHARS = 4000;

/** 默认 worktree 根目录：数据目录所在盘的 `<盘符>:\starup-worktrees`；非 Windows 放在用户主目录。 */
export function defaultWorktreeRoot(dataDir: string): string {
  if (process.platform === 'win32') {
    const root = path.parse(path.resolve(dataDir)).root;
    return path.join(root, 'starup-worktrees');
  }
  return path.join(os.homedir(), 'starup-worktrees');
}

export function getWorktreeRoot(store: WebStore): string {
  const saved = store.getSetting('worktree_root');
  return saved && saved.trim() ? saved.trim() : defaultWorktreeRoot(store.dataDir);
}

/**
 * 默认工作区的自动创建位置：优先 `STARUP_DEFAULT_WORKSPACE_ROOT`（自动化测试/部署可覆盖），
 * 否则 Windows 放在数据目录所在盘的 `<盘符>:\starup-workspace`，其他平台放在 `~/starup-workspace`。
 */
export function defaultWorkspaceRoot(dataDir: string): string {
  const override = (process.env.STARUP_DEFAULT_WORKSPACE_ROOT || '').trim();
  if (override) return path.resolve(override);
  if (process.platform === 'win32') {
    const root = path.parse(path.resolve(dataDir)).root;
    return path.join(root, 'starup-workspace');
  }
  return path.join(os.homedir(), 'starup-workspace');
}

/**
 * 返回当前默认工作区；未指定（或指向已不存在的工作区）时自动在合适位置创建并登记，
 * 保证系统始终有一个可用的默认工作区。
 */
export function ensureDefaultWorkspace(store: WebStore): WorkspaceRow {
  const savedId = store.getSetting('default_workspace_id');
  if (savedId) {
    const saved = store.getWorkspaceRow(savedId);
    if (saved) {
      try {
        if (!fs.existsSync(saved.path)) fs.mkdirSync(saved.path, { recursive: true });
      } catch {
        /* 目录不可用时保留记录，创建会话时会给出明确错误 */
      }
      return saved;
    }
  }
  const rows = store.listWorkspaceRows();
  const preferred = defaultWorkspaceRoot(store.dataDir);
  let chosen = rows.find((r) => isSamePath(r.path, preferred)) ?? null;
  if (!chosen) {
    const candidates = [preferred, path.join(store.dataDir, 'default-workspace')];
    let target = '';
    for (const candidate of candidates) {
      try {
        fs.mkdirSync(candidate, { recursive: true });
        const st = fs.statSync(candidate);
        if (st.isDirectory()) {
          target = fs.realpathSync.native(candidate);
          break;
        }
      } catch {
        /* 尝试下一个候选位置 */
      }
    }
    if (!target) {
      throw new BadRequestError(`无法创建默认工作区目录，请检查目录权限或在系统设置中指定默认工作区：${preferred}`);
    }
    chosen = rows.find((r) => isSamePath(r.path, target)) ?? null;
    if (!chosen) {
      const now = Date.now();
      const row: WorkspaceRow = {
        id: uuid(),
        name: '默认工作区',
        path: target,
        baseBranch: null,
        color: null,
        createdAt: now,
        updatedAt: now,
      };
      store.insertWorkspace(row);
      chosen = row;
    }
  }
  store.setSetting('default_workspace_id', chosen.id);
  return chosen;
}

/** 在系统设置中指定已有工作区为默认工作区。 */
export function setDefaultWorkspace(store: WebStore, rawId: unknown): WorkspaceRow {
  const id = typeof rawId === 'string' ? rawId.trim() : '';
  if (!id) throw new BadRequestError('请选择一个工作区作为默认工作区');
  ensureDefaultWorkspace(store);
  const row = store.getWorkspaceRow(id);
  if (!row) throw new NotFoundError('工作区不存在');
  if (!fs.existsSync(row.path)) throw new BadRequestError(`工作区目录不存在：${row.path}`);
  store.setSetting('default_workspace_id', row.id);
  return row;
}

function isSamePath(a: string, b: string): boolean {
  const na = normalizeFsPath(a).toLowerCase();
  const nb = normalizeFsPath(b).toLowerCase();
  return na === nb;
}

/** 校验并保存 worktree 根目录；目录不存在则创建。仅影响之后新建的 worktree。 */
export function setWorktreeRoot(store: WebStore, raw: unknown): string {
  const input = typeof raw === 'string' ? raw.trim().replace(/^"|"$/g, '') : '';
  if (!input) throw new BadRequestError('Worktree 根目录不能为空');
  if (!path.isAbsolute(input)) throw new BadRequestError('Worktree 根目录必须是绝对路径（例如 D:\\starup-worktrees）');
  const resolved = path.resolve(input);
  if (path.parse(resolved).root.toLowerCase() === resolved.toLowerCase()) {
    throw new BadRequestError('不能把磁盘根目录直接作为 Worktree 根目录，请使用其下的子目录');
  }
  const existing = fs.existsSync(resolved) ? fs.realpathSync.native(resolved) : resolved;
  try {
    if (!fs.existsSync(resolved)) fs.mkdirSync(resolved, { recursive: true });
    const st = fs.statSync(resolved);
    if (!st.isDirectory()) throw new BadRequestError(`路径已存在但不是目录：${resolved}`);
    // 允许访问即视为可写（Windows 的 access 检查不可靠，实际创建失败时再报错）
    fs.accessSync(resolved, fs.constants.W_OK);
  } catch (e: any) {
    if (e instanceof HttpError) throw e;
    throw new BadRequestError(`无法创建或写入 Worktree 根目录：${e?.message || e}`);
  }
  // 在仓库内会让 worktree 目录被仓库跟踪、且出现嵌套 worktree 的混乱，故拒绝。
  // 注意 setWorktreeRoot 是同步函数，这里用一个轻量同步探测避免阻塞接口。
  try {
    let cur = existing;
    for (;;) {
      if (fs.existsSync(path.join(cur, '.git'))) {
        throw new BadRequestError('Worktree 根目录不能位于 Git 仓库内，请选择仓库之外的独立目录');
      }
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
      // 只向上检查到用户主目录/盘符以下，避免把主目录里的某个 .git 误判？主目录通常是干净的。
      if (path.parse(cur).root === cur) break;
    }
  } catch (e: any) {
    if (e instanceof HttpError) throw e;
    /* 忽略探测异常 */
  }
  store.setSetting('worktree_root', resolved);
  return resolved;
}

/**
 * 工作区 git 探测需要拉起 git 子进程；列表页每 5 秒轮询一次，逐个工作区实时探测
 * 会让一次 GET /api/workspaces 耗时上百毫秒。这里按「路径 + 基线分支」做 10 秒
 * 短期记忆，并在本应用修改工作区时显式失效；仓库外部变化最多延迟一个 TTL。
 */
const WORKSPACE_GIT_TTL_MS = 10_000;
const WORKSPACE_GIT_CACHE_MAX = 256;
const workspaceGitCache = new Map<string, { git: GitInfo; expiresAt: number }>();

export function invalidateWorkspaceGitCache(): void {
  workspaceGitCache.clear();
}

/** 工作区 git 探测（10 秒短期缓存）。创建会话等热路径复用它，避免与工作区列表重复 spawn git。 */
export async function workspaceGitInfo(row: WorkspaceRow): Promise<GitInfo> {
  const key = `${normalizeFsPath(row.path)}\0${row.baseBranch ?? ''}`;
  const now = Date.now();
  const hit = workspaceGitCache.get(key);
  if (hit && hit.expiresAt > now) return hit.git;
  const git = await getGitInfo(row.path, row.baseBranch);
  if (workspaceGitCache.size >= WORKSPACE_GIT_CACHE_MAX) {
    for (const [k, v] of workspaceGitCache) {
      if (v.expiresAt <= now) workspaceGitCache.delete(k);
    }
    if (workspaceGitCache.size >= WORKSPACE_GIT_CACHE_MAX) {
      const oldest = workspaceGitCache.keys().next().value;
      if (oldest !== undefined) workspaceGitCache.delete(oldest);
    }
  }
  workspaceGitCache.set(key, { git, expiresAt: now + WORKSPACE_GIT_TTL_MS });
  return git;
}

function workspaceViewFromRow(row: WorkspaceRow, git: GitInfo, sessionCount: number, defaultId: string): Workspace {
  return {
    ...row,
    git,
    sessionCount,
    isDefault: defaultId === row.id,
  };
}

export async function workspaceView(store: WebStore, row: WorkspaceRow): Promise<Workspace> {
  const git = await workspaceGitInfo(row);
  const def = ensureDefaultWorkspace(store);
  return workspaceViewFromRow(row, git, store.countSessionsByWorkspace(row.id), def.id);
}

export async function listWorkspaces(store: WebStore): Promise<Workspace[]> {
  const def = ensureDefaultWorkspace(store);
  const rows = store.listWorkspaceRows();
  const counts = store.countSessionsByWorkspaceAll();
  const gits = await Promise.all(rows.map((r) => workspaceGitInfo(r)));
  return rows.map((row, i) => workspaceViewFromRow(row, gits[i], counts.get(row.id) ?? 0, def.id));
}

export async function createWorkspace(store: WebStore, body: any): Promise<Workspace> {
  const rawPath = typeof body?.path === 'string' ? body.path.trim().replace(/^"|"$/g, '') : '';
  if (!rawPath) throw new BadRequestError('请填写工作区目录路径');
  if (!path.isAbsolute(rawPath)) throw new BadRequestError('工作区路径必须是本机绝对路径');
  let st: fs.Stats;
  try {
    st = fs.statSync(rawPath);
  } catch {
    throw new BadRequestError(`目录不存在：${rawPath}`);
  }
  if (!st.isDirectory()) throw new BadRequestError(`路径不是目录：${rawPath}`);
  const canonical = fs.realpathSync.native(path.resolve(rawPath));
  for (const existing of store.listWorkspaceRows()) {
    try {
      if (isSamePath(existing.path, canonical)) throw new ConflictError(`该目录已添加为工作区「${existing.name}」`);
    } catch (e) {
      if (e instanceof HttpError) throw e;
    }
  }
  const gitInfo = await getGitInfo(canonical, null);
  let baseBranch: string | null = typeof body?.baseBranch === 'string' && body.baseBranch.trim() ? body.baseBranch.trim() : null;
  if (baseBranch) {
    if (!gitInfo.isRepo || !gitInfo.hasCommits) {
      baseBranch = null;
    } else if (!(await refExists(gitInfo.repoRoot as string, baseBranch))) {
      throw new BadRequestError(`基线分支不存在：${baseBranch}`);
    }
  }
  const now = Date.now();
  const name = (typeof body?.name === 'string' && body.name.trim()) || path.basename(canonical) || canonical;
  const color = typeof body?.color === 'string' && body.color.trim() ? body.color.trim() : null;
  const gitHabit = typeof body?.gitHabit === 'string' ? body.gitHabit.trim().slice(0, MAX_GIT_HABIT_CHARS) : '';
  const row: WorkspaceRow = { id: uuid(), name, path: canonical, baseBranch, color, gitHabit, createdAt: now, updatedAt: now };
  store.insertWorkspace(row);
  invalidateWorkspaceGitCache();
  return workspaceView(store, row);
}

export async function updateWorkspace(store: WebStore, id: string, body: any): Promise<Workspace> {
  const current = store.getWorkspaceRow(id);
  if (!current) throw new NotFoundError('工作区不存在');
  const next: WorkspaceRow = { ...current };
  if (body?.name !== undefined) {
    const name = String(body.name).trim();
    if (!name) throw new BadRequestError('工作区名称不能为空');
    next.name = name;
  }
  const gitInfo = await getGitInfo(current.path, null);
  if (body?.baseBranch !== undefined) {
    const raw = body.baseBranch === null ? '' : String(body.baseBranch).trim();
    if (!raw) {
      next.baseBranch = null;
    } else {
      if (!gitInfo.isRepo || !gitInfo.hasCommits) {
        throw new BadRequestError('该工作区不是 Git 仓库或尚无提交，无法设置基线分支');
      }
      if (!(await refExists(gitInfo.repoRoot as string, raw))) throw new BadRequestError(`分支不存在：${raw}`);
      next.baseBranch = raw;
    }
  }
  if (body?.color !== undefined) {
    next.color = body.color === null ? null : typeof body.color === 'string' && body.color.trim() ? body.color.trim() : null;
  }
  if (body?.gitHabit !== undefined) {
    // 非字符串忽略（保持原值）；字符串 trim 后最长 4000 字符。
    if (typeof body.gitHabit === 'string') next.gitHabit = body.gitHabit.trim().slice(0, MAX_GIT_HABIT_CHARS);
  }
  next.updatedAt = Date.now();
  store.updateWorkspace(next);
  invalidateWorkspaceGitCache();
  return workspaceView(store, next);
}

export interface DeleteWorkspaceResult {
  ok: true;
  movedSessions: number;
  movedTasks: number;
  defaultWorkspaceId: string;
  message: string;
}

/**
 * 删除工作区（不删除磁盘文件）：
 * - 默认工作区不可删除，需先在系统设置中更换默认工作区；
 * - 其他工作区下的所有会话/任务迁移到默认工作区，会话的执行目录 cwd 与 worktree 保持不变。
 */
export function deleteWorkspace(store: WebStore, id: string): DeleteWorkspaceResult {
  const current = store.getWorkspaceRow(id);
  if (!current) throw new NotFoundError('工作区不存在');
  const def = ensureDefaultWorkspace(store);
  if (def.id === id) {
    throw new ConflictError('默认工作区不能删除；请先在「设置」中把其他工作区设为默认工作区');
  }
  const now = Date.now();
  const moved = store.deleteWorkspaceAndMoveSessions(id, def.id, def.path, now);
  invalidateWorkspaceGitCache();
  const movedNote =
    moved.movedSessions > 0
      ? `，${moved.movedSessions} 个会话/任务已移至默认工作区「${def.name}」`
      : '';
  return {
    ok: true,
    movedSessions: moved.movedSessions,
    movedTasks: moved.movedTasks,
    defaultWorkspaceId: def.id,
    message: `已删除工作区「${current.name}」${movedNote}；磁盘文件、worktree 与分支均已保留`,
  };
}

/** 归档工作区下全部普通会话与看板任务（软归档，可恢复）。 */
export function archiveWorkspaceSessions(
  store: WebStore,
  id: string,
  now = Date.now()
): { ok: true; archived: number; message: string } {
  const current = store.getWorkspaceRow(id);
  if (!current) throw new NotFoundError('工作区不存在');
  const archived = store.archiveSessionsByWorkspace(id, now);
  return {
    ok: true,
    archived,
    message:
      archived > 0
        ? `已归档工作区「${current.name}」下的 ${archived} 个会话`
        : `工作区「${current.name}」下没有未归档的会话`,
  };
}

export type FolderOpener = (dir: string) => void;

/** 用系统文件管理器打开工作区目录。 */
export function openFolderInOs(dir: string): void {
  let command: string;
  let args: string[];
  if (process.platform === 'win32') {
    command = 'explorer.exe';
    args = [path.resolve(dir)];
  } else if (process.platform === 'darwin') {
    command = 'open';
    args = [path.resolve(dir)];
  } else {
    command = 'xdg-open';
    args = [path.resolve(dir)];
  }
  try {
    const child = spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: false });
    child.on('error', () => {
      /* 浏览器端无法感知失败，忽略以免进程崩溃 */
    });
    child.unref();
  } catch {
    /* ignore */
  }
}

export function revealWorkspace(
  store: WebStore,
  id: string,
  opener: FolderOpener = openFolderInOs
): { ok: true; path: string } {
  const row = store.getWorkspaceRow(id);
  if (!row) throw new NotFoundError('工作区不存在');
  if (!fs.existsSync(row.path)) throw new BadRequestError(`工作区目录不存在：${row.path}`);
  opener(row.path);
  return { ok: true, path: row.path };
}

/** 为会话创建独立 worktree（新分支 + 新目录），返回登记记录。 */
export async function provisionWorktree(
  store: WebStore,
  opts: { sessionId: string; workspaceId: string; repoRoot: string; baseBranch: string; title: string }
): Promise<WorktreeRecord & { baseSync?: BaseSyncResult }> {
  const root = getWorktreeRoot(store);
  // 根若位于某个 git 仓库内，worktree 目录会被仓库扫描并干扰状态。
  // 这两次独立的 git 探测并行执行；同时拿到的锁 key 直接传给 withRepoLock，省去再解析一次。
  const [repoAtRoot, lockKey] = await Promise.all([getRepoRoot(root), repoLockKeyFor(opts.repoRoot)]);
  if (repoAtRoot) {
    throw new BadRequestError(`Worktree 根目录位于 Git 仓库内（${root}），请在「设置」中改为仓库之外的独立目录`);
  }
  // 开工前同步远端基线：fetch 属网络操作，必须在仓库锁外执行（失败自动降级为本地基线，绝不抛错）。
  // 远端快进领先本地时 baseCommit 为远端 tip，直接作为 worktree 的起点提交；否则沿用 baseBranch。
  const baseSync = await syncBaseForWorktree(opts.repoRoot, opts.baseBranch);
  const baseStart = baseSync.baseCommit ?? opts.baseBranch;
  const repoName = path.basename(opts.repoRoot) || 'repo';
  const short = opts.sessionId.replace(/-/g, '').slice(0, 6) || Math.random().toString(36).slice(2, 8);
  // 分支/目录查重与 `git worktree add` 必须在同一把仓库锁内完成，否则两个并发会话可能选中同一个名字。
  return withRepoLock(lockKey, async () => {
    let branch = '';
    let targetPath = '';
    let found = false;
    for (let i = 0; i < 6; i++) {
      const suffix = i === 0 ? short : `${short}${i}`;
      branch = `starup/${slugifyBranch(opts.title)}-${suffix}`;
      if (await refExists(opts.repoRoot, branch)) continue;
      const safe = branch.replace(/\//g, '-');
      targetPath = path.join(root, repoName, safe);
      if (fs.existsSync(targetPath)) continue;
      found = true;
      break;
    }
    if (!found) throw new ConflictError('无法生成唯一的 worktree 分支名，请重试');
    try {
      fs.mkdirSync(path.dirname(targetPath), { recursive: true });
      await addWorktree(opts.repoRoot, baseStart, branch, targetPath);
      // 新 worktree 没有 node_modules：按需挂接主仓依赖，避免 build/test 因找不到 tsc/jest 失败。
      linkWorktreeDeps(targetPath, { repoCwd: opts.repoRoot, requireIgnored: true });
    } catch (e: any) {
      // 失败时尽量不留半成品目录（genuine worktree 若已创建由 git 管理，不贸然删除）
      throw new BadRequestError(`创建 worktree 失败：${e?.message || e}`);
    }
    const rec: WorktreeRecord = {
      id: uuid(),
      sessionId: opts.sessionId,
      repoRoot: opts.repoRoot,
      repoName,
      path: targetPath,
      branch,
      baseBranch: opts.baseBranch,
      createdAt: Date.now(),
      removedAt: null,
    };
    store.insertWorktree(rec);
    // baseSync 是瞬态字段（insertWorktree 为具名参数绑定，不会持久化）：仅在采用了远端基线或需要提示时附加。
    if (baseSync.usedRemote || baseSync.note) {
      return { ...rec, baseSync };
    }
    return rec;
  }, { timeoutMs: 300000 });
}

function pathIsDir(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

export interface StepWorkspaceSpec {
  dir: string;
  branch: string;
}

/**
 * 创建并行步骤的独立 worktree（新分支，基于 baseCommit）。
 * 在仓库锁内执行，避免与其它任务的 worktree add/remove/prune 竞态。
 */
export async function createStepWorkspace(
  repoDir: string,
  spec: { dir: string; branch: string; baseCommit: string }
): Promise<void> {
  if (!spec.dir || !spec.branch || !spec.baseCommit) throw new BadRequestError('创建步骤工作树参数不完整');
  await withRepoLock(repoDir, async () => {
    fs.mkdirSync(path.dirname(spec.dir), { recursive: true });
    await execGit(repoDir, ['worktree', 'add', '-b', spec.branch, spec.dir, spec.baseCommit], { timeoutMs: 120000 });
    linkWorktreeDeps(spec.dir, { repoCwd: repoDir, requireIgnored: true });
  }, { timeoutMs: 300000 });
}

/**
 * 清理并行步骤的独立 worktree 与分支（幂等）。
 * 默认尽力而为不抛错（编排层 finally 调用）；`throwOnError: true` 时把失败抛给调用方收集 warning。
 */
export async function cleanupStepWorkspace(
  repoDir: string,
  spec: StepWorkspaceSpec,
  opts: { throwOnError?: boolean } = {}
): Promise<void> {
  const dir = String(spec?.dir || '').trim();
  const branch = String(spec?.branch || '').trim();
  if (!dir && !branch) return;
  const rmDir = (): void => {
    if (!dir) return;
    try {
      // 先解除 node_modules 链接，避免 rmSync 递归进入链接指向的主仓依赖目录。
      if (!unlinkWorktreeDeps(dir)) return;
      if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  };
  if (!pathIsDir(repoDir)) {
    rmDir();
    return;
  }
  try {
    await withRepoLock(repoDir, async () => {
      if (dir) {
        // junction/symlink 必须先解除；解除失败则跳过删除，宁可不清理也不能波及共享依赖。
        if (!unlinkWorktreeDeps(dir)) {
          if (opts.throwOnError) throw new ConflictError('无法解除 worktree 的 node_modules 链接，已中止清理以保护依赖目录');
          return;
        }
        await execGit(repoDir, ['worktree', 'remove', '--force', dir], { allowFailure: true, timeoutMs: 60000 }).catch(() => undefined);
        rmDir();
        await removeWorktreeMetadata(repoDir, dir).catch(() => false);
      }
      if (branch) {
        await execGit(repoDir, ['branch', '-D', branch], { allowFailure: true, timeoutMs: 30000 }).catch(() => undefined);
      }
    }, { timeoutMs: 300000 });
  } catch (e: any) {
    if (opts.throwOnError) throw e;
  }
}

export interface WorkspaceCommitResult {
  committed: boolean;
  commit: string | null;
  shortCommit: string | null;
  message: string;
  files: string[];
}

/**
 * 把工作目录内全部未提交改动提交（`git add -A` + commit），仓库锁内完成。
 * 与 `commitSessionChanges` 不同：没有改动时不抛错，返回 `committed: false`；错误原样抛出给调用方分类。
 */
export async function commitWorkspaceAll(dir: string, message: string): Promise<WorkspaceCommitResult> {
  if (!pathIsDir(dir)) throw new BadRequestError('工作区目录不存在，无法提交');
  const repoRoot = await getRepoRoot(dir);
  if (!repoRoot) throw new BadRequestError('当前目录不是 Git 仓库，无法提交');
  const msg = String(message || '').trim();
  if (!msg) throw new BadRequestError('提交信息不能为空');
  return withRepoLock(repoRoot, async () => {
    const before = await execGit(dir, ['status', '--porcelain'], { allowFailure: true, timeoutMs: 60000 });
    if (!before.stdout.trim()) {
      return { committed: false, commit: null, shortCommit: null, message: msg, files: [] };
    }
    const files = before.stdout
      .split(/\r?\n/)
      .map((l) => l.slice(3).trim())
      .filter(Boolean);
    try {
      const res = await commitAll(dir, msg); // commitAll 内部同样按仓库锁可重入
      const full = (await gitText(dir, ['rev-parse', 'HEAD'], true)) || res.commit;
      return { committed: true, commit: full, shortCommit: res.commit || full.slice(0, 7), message: msg, files };
    } catch (e: any) {
      if (/没有可提交/.test(String(e?.message || e))) {
        return { committed: false, commit: null, shortCommit: null, message: msg, files: [] };
      }
      throw e;
    }
  }, { timeoutMs: 300000 });
}

/** 列表摘要只读记录并检查目录，不探测 Git 状态；缺省字段表示未检查。 */
export function worktreeSummary(rec: WorktreeRecord): WorktreeInfo {
  const exists = rec.removedAt === null && pathIsDir(rec.path);
  return {
    id: rec.id,
    repoRoot: rec.repoRoot,
    repoName: rec.repoName,
    path: rec.path,
    branch: rec.branch,
    baseBranch: rec.baseBranch,
    removedAt: rec.removedAt,
    exists,
  };
}

/** 计算 worktree 展示信息（含改动、合并状态与可选占用空间）；清理和详情需要实时探测。 */
export async function worktreeInfo(rec: WorktreeRecord, withSize: boolean): Promise<WorktreeInfo> {
  const base = worktreeSummary(rec);
  if (rec.removedAt !== null) {
    return { ...base, exists: false };
  }
  const exists = pathIsDir(rec.path);
  if (!exists) {
    let merged: boolean | undefined;
    try {
      merged = await isBranchMerged(rec.repoRoot, rec.branch, rec.baseBranch);
    } catch {
      merged = undefined;
    }
    return { ...base, exists: false, error: 'worktree 目录不存在', ...(merged !== undefined ? { merged } : {}) };
  }
  try {
    // 两次独立 git 探测并行（各自子进程），省一个串行 RTT。
    const [dirty, merged] = await Promise.all([
      isDirty(rec.path),
      isBranchMerged(rec.repoRoot, rec.branch, rec.baseBranch),
    ]);
    const sizeBytes = withSize ? dirSizeBytes(rec.path) : undefined;
    return { ...base, exists: true, dirty, merged, ...(sizeBytes !== undefined ? { sizeBytes } : {}) };
  } catch (e: any) {
    return { ...base, exists: true, error: e?.message || String(e) };
  }
}

function managedWorktreeSummary(rec: WorktreeRecord, session?: SessionRow): ManagedWorktree {
  const base = {
    id: rec.id,
    sessionId: rec.sessionId ?? null,
    sessionTitle: session ? session.title : null,
    sessionExists: !!session,
    repoRoot: rec.repoRoot,
    repoName: rec.repoName,
    path: rec.path,
    branch: rec.branch,
    baseBranch: rec.baseBranch,
    createdAt: rec.createdAt,
    removedAt: rec.removedAt,
    dirty: null,
    merged: null,
    sizeBytes: null,
  };
  if (rec.removedAt !== null) return { ...base, exists: false, status: 'removed' };
  if (!pathIsDir(rec.path)) {
    return { ...base, exists: false, status: 'missing', error: 'worktree 目录不存在' };
  }
  return { ...base, exists: true, status: 'active' };
}

/** 实时探测 Git 状态与目录占用；只用于单条详情，默认列表不调用。 */
async function probeManagedWorktree(
  base: ManagedWorktree,
  rec: WorktreeRecord,
  includeSize = true
): Promise<ManagedWorktree> {
  if (base.status === 'removed') return base;
  if (base.status === 'missing') {
    let merged: boolean | null = null;
    try {
      merged = await isBranchMerged(rec.repoRoot, rec.branch, rec.baseBranch);
    } catch {
      merged = null;
    }
    return { ...base, merged };
  }
  try {
    const [dirty, merged] = await Promise.all([
      isDirty(rec.path),
      isBranchMerged(rec.repoRoot, rec.branch, rec.baseBranch),
    ]);
    const probed: ManagedWorktree = { ...base, dirty, merged };
    if (!includeSize) {
      delete probed.sizeBytes;
      return probed;
    }
    probed.sizeBytes = dirSizeBytes(rec.path);
    return probed;
  } catch (e: any) {
    return { ...base, error: e?.message || String(e) };
  }
}

/**
 * 受管 worktree 列表默认只读数据库并检查目录是否存在，不执行 git 或递归统计体积。
 * 调用方需要完整状态时可传 `{ probe: true }`，或对单条使用 `getManagedWorktree`。
 */
export async function listManagedWorktrees(
  store: WebStore,
  opts: { probe?: boolean } = {}
): Promise<ManagedWorktree[]> {
  const records = store.listWorktreeRecords();
  if (records.length === 0) return [];
  // 只按记录实际引用的会话逐个读取，避免为了几条 worktree 记录把全部会话/任务行读出来。
  const sessions = new Map<string, ReturnType<WebStore['getSessionRow']>>();
  for (const rec of records) {
    if (rec.sessionId && !sessions.has(rec.sessionId)) sessions.set(rec.sessionId, store.getSessionRow(rec.sessionId));
  }
  const out: ManagedWorktree[] = [];
  for (const rec of records) {
    const base = managedWorktreeSummary(rec, rec.sessionId ? sessions.get(rec.sessionId) ?? undefined : undefined);
    out.push(opts.probe === true ? await probeManagedWorktree(base, rec) : base);
  }
  return out;
}

export async function getManagedWorktree(
  store: WebStore,
  worktreeId: string,
  opts: { probe?: boolean; includeSize?: boolean } = { probe: true }
): Promise<ManagedWorktree> {
  const rec = store.getWorktreeRecord(worktreeId);
  if (!rec) throw new NotFoundError('worktree 记录不存在');
  const base = managedWorktreeSummary(rec, rec.sessionId ? store.getSessionRow(rec.sessionId) ?? undefined : undefined);
  return opts.probe === false ? base : probeManagedWorktree(base, rec, opts.includeSize !== false);
}

const DIR_SIZE_WORKER_SOURCE = `
const { parentPort, workerData } = require('worker_threads');
const fs = require('fs');
const path = require('path');
function sizeOf(dir) {
  let total = 0;
  const stack = [dir];
  let guard = 0;
  while (stack.length > 0 && guard < 500000) {
    guard++;
    const cur = stack.pop();
    let entries;
    try { entries = fs.readdirSync(cur, { withFileTypes: true }); } catch { continue; }
    for (const ent of entries) {
      const full = path.join(cur, ent.name);
      try {
        if (ent.isSymbolicLink()) continue;
        if (ent.isDirectory()) stack.push(full);
        else if (ent.isFile()) total += fs.statSync(full).size;
      } catch {}
    }
  }
  return total;
}
const out = {};
for (const target of workerData) out[target.id] = sizeOf(target.path);
parentPort.postMessage(out);
`;

function scanWorktreeSizes(targets: Array<{ id: string; path: string }>): Promise<Record<string, number>> {
  return new Promise<Record<string, number>>((resolve) => {
    let settled = false;
    let worker: Worker | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const finish = (value: Record<string, number>) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try {
        if (worker) void worker.terminate().catch(() => {});
      } catch { /* worker 已退出 */ }
      resolve(value);
    };
    try {
      worker = new Worker(DIR_SIZE_WORKER_SOURCE, { eval: true, workerData: targets });
    } catch {
      resolve({});
      return;
    }
    timer = setTimeout(() => finish({}), 60000);
    timer.unref?.();
    worker.once('message', (out) => finish(out && typeof out === 'object' ? out : {}));
    worker.once('error', () => finish({}));
    worker.once('exit', () => finish({}));
  });
}

interface SizeScan {
  key: string;
  startedAt: number;
  done: boolean;
  promise: Promise<Record<string, number>>;
}

const sizeScans = new WeakMap<WebStore, SizeScan>();
const SIZE_SCAN_TTL_MS = 10000;

/**
 * 在独立工作线程中顺序统计全部活动 worktree 的目录占用。
 * 大 worktree 的递归 stat 可达数秒，放到工作线程避免阻塞主事件循环；失败时返回空表。
 * 同一组目标的并发/紧随刷新复用同一次扫描（10s 展示缓存），避免连点刷新堆积多个扫描线程；
 * 目录占用只用于展示，清理判定始终实时执行，不使用这里的缓存。
 */
export async function measureWorktreeSizes(store: WebStore): Promise<Record<string, number>> {
  const targets = store.listWorktreeRecords()
    .filter((rec) => rec.removedAt === null)
    .map((rec) => ({ id: rec.id, path: rec.path }))
    .filter((t) => pathIsDir(t.path));
  if (targets.length === 0) return {};
  const key = targets.map((t) => `${t.id}\0${t.path}`).join('\n');
  const cached = sizeScans.get(store);
  if (cached && cached.key === key && (!cached.done || Date.now() - cached.startedAt < SIZE_SCAN_TTL_MS)) {
    return cached.promise;
  }
  const entry: SizeScan = { key, startedAt: Date.now(), done: false, promise: Promise.resolve({}) };
  entry.promise = scanWorktreeSizes(targets).then((sizes) => {
    entry.done = true;
    if (Object.keys(sizes).length === 0) sizeScans.delete(store);
    return sizes;
  });
  sizeScans.set(store, entry);
  return entry.promise;
}

export interface CleanupResult {
  ok: true;
  removed: true;
  message: string;
}

/**
 * 清理 worktree：仅干净且已合并（或 force）才允许；missing 记录允许直接销账。
 * 强制时使用 git worktree remove --force --force 并以 -D 语义删分支。
 */
export async function cleanupWorktree(
  store: WebStore,
  worktreeId: string,
  opts: { force?: boolean; deleteBranch?: boolean } = {}
): Promise<CleanupResult> {
  const rec = store.getWorktreeRecord(worktreeId);
  if (!rec) throw new NotFoundError('worktree 记录不存在');
  if (rec.removedAt !== null) return { ok: true, removed: true, message: 'worktree 已清理，无需重复操作' };
  const force = !!opts.force;
  const deleteBranchFlag = !!opts.deleteBranch;
  // worktree remove 会改 `.git/worktrees/*` 元数据；与其它任务的 add/remove/commit/merge 互斥。
  return withRepoLock(rec.repoRoot, async () => {
    const fresh = store.getWorktreeRecord(worktreeId);
    if (!fresh) throw new NotFoundError('worktree 记录不存在');
    if (fresh.removedAt !== null) return { ok: true, removed: true, message: 'worktree 已清理，无需重复操作' };
    const exists = pathIsDir(fresh.path);
    let merged = false;
    try {
      merged = await isBranchMerged(fresh.repoRoot, fresh.branch, fresh.baseBranch);
    } catch {
      merged = false;
    }
    if (exists) {
      let dirty = false;
      try {
        dirty = await isDirty(fresh.path);
      } catch (e: any) {
        throw new ConflictError(`无法检查 worktree 状态：${e?.message || e}`);
      }
      if (dirty && !force) {
        throw new ConflictError('该 worktree 有未提交的更改，直接清理会丢失这些内容。如确认放弃，请使用「强制清理」。');
      }
      if (!merged && !force) {
        throw new ConflictError('该 worktree 的分支尚未合并到基线，清理可能丢失已提交的工作。请先合并，或确认后使用「强制清理」。');
      }
      // junction/symlink 必须先解除：git worktree remove 可能跟随链接清空主仓 node_modules。
      if (!unlinkWorktreeDeps(fresh.path) || isLinkedWorktreeDeps(fresh.path)) {
        throw new ConflictError('无法解除 worktree 的 node_modules 链接，已中止清理以保护依赖目录');
      }
      try {
        const args = ['worktree', 'remove'];
        if (force) args.push('--force', '--force');
        args.push(fresh.path);
        await execGit(fresh.repoRoot, args, { timeoutMs: 180000 });
      } catch (e: any) {
        // 删除失败时恢复依赖链接，避免一个仍然存在的 worktree 失去 node_modules。
        if (pathIsDir(fresh.path)) linkWorktreeDeps(fresh.path, { repoCwd: fresh.repoRoot, requireIgnored: true });
        throw new ConflictError(`git worktree remove 失败：${e?.message || e}`);
      }
    } else {
      // 目录已不存在：精确删除该 worktree 的 `.git/worktrees/<name>` 元数据。
      // 不再执行全局 `git worktree prune`：并发场景下可能误伤其它任务刚创建、目录尚未落全的 worktree。
      try {
        await removeWorktreeMetadata(fresh.repoRoot, fresh.path);
      } catch {
        /* 元数据清理失败不阻断销账 */
      }
    }
    store.markWorktreeRemoved(fresh.id, Date.now());
    const messages: string[] = ['worktree 已清理'];
    if (deleteBranchFlag) {
      try {
        if (await refExists(fresh.repoRoot, fresh.branch)) {
          await execGit(fresh.repoRoot, ['branch', force ? '-D' : '-d', fresh.branch], { timeoutMs: 30000 });
          messages.push(`分支 ${fresh.branch} 已删除`);
        }
      } catch (e: any) {
        messages.push(`分支未删除：${String(e?.message || e).split(/\r?\n/)[0]}`);
      }
    }
    return { ok: true, removed: true, message: messages.join('；') };
  }, { timeoutMs: 300000 });
}

export interface MergeResult {
  ok: true;
  alreadyMerged?: boolean;
  mergeCommit?: string;
  worktreeCleaned: boolean;
  cleanupMessage?: string;
  branch: string;
  baseBranch: string;
}

/** 把 worktree 分支 --no-ff 合并回基线分支，成功后自动清理干净 worktree（保留分支）。 */
export async function mergeSessionWorktree(store: WebStore, session: SessionRow): Promise<MergeResult> {
  if (session.gitMode !== 'worktree' || !session.worktreeId) {
    throw new BadRequestError('仅独立 worktree 会话支持合并回基线；直接模式请在工作区内自行管理分支');
  }
  const rec = store.getWorktreeRecord(session.worktreeId);
  if (!rec) throw new NotFoundError('worktree 记录不存在');
  // 合并、清理 worktree 与分支删除都在仓库锁内：同一仓库的多个合并请求串行，避免并发改主仓工作树/refs。
  return withRepoLock(rec.repoRoot, async () => {
    const fresh = store.getWorktreeRecord(rec.id);
    if (!fresh) throw new NotFoundError('worktree 记录不存在');
    if (fresh.removedAt !== null) throw new ConflictError('该会话的 worktree 已清理，无法合并');
    if (!pathIsDir(fresh.path)) throw new ConflictError('worktree 目录不存在，无法合并；请先检查目录是否被手动删除');
    if (!(await refExists(fresh.repoRoot, fresh.branch))) throw new ConflictError(`分支 ${fresh.branch} 不存在，无法合并`);
    if (!(await refExists(fresh.repoRoot, fresh.baseBranch))) throw new ConflictError(`基线分支 ${fresh.baseBranch} 不存在，无法合并`);
    let dirty: boolean;
    try {
      dirty = await isDirty(fresh.path);
    } catch (e: any) {
      throw new ConflictError(`无法检查 worktree 状态：${e?.message || e}`);
    }
    if (dirty) throw new ConflictError('worktree 中有未提交的更改，请先在「提交更改」中提交后再合并');
    const cur = await currentBranch(fresh.repoRoot);
    if (cur !== fresh.baseBranch) {
      throw new ConflictError(`目标工作区当前在分支「${cur || '分离 HEAD'}」，请先将工作区切回基线分支「${fresh.baseBranch}」再合并`);
    }
    if (await isDirty(fresh.repoRoot)) {
      throw new ConflictError('目标工作区有未提交的更改，请先提交或暂存后再合并');
    }
    const alreadyMerged = await isBranchMerged(fresh.repoRoot, fresh.branch, fresh.baseBranch);
    let mergeCommit: string | undefined;
    if (!alreadyMerged) {
      try {
        const identity = await fallbackGitIdentityArgs(fresh.repoRoot);
        await execGit(
          fresh.repoRoot,
          [...identity, 'merge', '--no-ff', '--no-edit', '-m', `合并分支 ${fresh.branch} 到 ${fresh.baseBranch}`, fresh.branch],
          { timeoutMs: 300000 }
        );
      } catch (e: any) {
        // 有冲突时 Git 会停在 merging 状态：务必 abort，保证目标工作区可继续使用
        const inMerge = await execGit(fresh.repoRoot, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'], { allowFailure: true }).catch(() => null);
        if (inMerge && inMerge.code === 0) {
          await execGit(fresh.repoRoot, ['merge', '--abort'], { allowFailure: true }).catch(() => undefined);
        }
        const firstLine = String(e?.stderr || e?.message || e).trim().split(/\r?\n/)[0] || '未知错误';
        throw new ConflictError(`合并冲突，已中止合并，目标工作区保持原状：${firstLine}`);
      }
      mergeCommit = (await shortHead(fresh.repoRoot)) || undefined;
    }
    // 成功后自动清理干净且已合并的 worktree，保留分支（cleanupWorktree 同 key 可重入）
    let worktreeCleaned = false;
    let cleanupMessage: string | undefined;
    try {
      const res = await cleanupWorktree(store, fresh.id, { force: false, deleteBranch: false });
      worktreeCleaned = true;
      cleanupMessage = res.message;
    } catch (e: any) {
      cleanupMessage = `已合并，但未自动清理 worktree：${e?.message || e}`;
    }
    return {
      ok: true,
      ...(alreadyMerged ? { alreadyMerged: true } : {}),
      ...(mergeCommit ? { mergeCommit } : {}),
      worktreeCleaned,
      ...(cleanupMessage ? { cleanupMessage } : {}),
      branch: fresh.branch,
      baseBranch: fresh.baseBranch,
    };
  }, { timeoutMs: 360000 });
}

export interface GitStatusView {
  isRepo: boolean;
  repoRoot: string | null;
  currentBranch: string | null;
  head: string | null;
  dirty: boolean;
  changedFiles: Array<{ path: string; status: string }>;
  ahead?: number | null;
  isWorktree: boolean;
  worktreePath: string | null;
  worktreeBranch: string | null;
  baseBranch: string | null;
  worktreeExists: boolean;
  worktreeRemovedAt: number | null;
  merged: boolean | null;
}

export async function parseChangedFiles(dir: string): Promise<Array<{ path: string; status: string }>> {
  try {
    // 不能走 gitText：它对输出 trim 会吃掉首行的状态列前导空格（如 " M README.md" → "M README.md"），
    // 导致 slice(3) 把路径首字符也切掉。这里直接消费原始 stdout。
    const r = await execGit(dir, ['status', '--porcelain'], { allowFailure: true });
    if (r.code !== 0) return [];
    return r.stdout
      .replace(/\r\n/g, '\n')
      .split('\n')
      .filter((l) => l.trim().length > 0)
      .map((line) => ({ status: line.slice(0, 2), path: line.slice(3) }));
  } catch {
    return [];
  }
}

/**
 * 纯 JS 向上查找 `.git`（目录，或 linked worktree 的 `.git` 文件），不启动任何子进程。
 * 找不到任何 `.git` 时可以确定目录不在 Git 仓库内，免去每次 `sessionGitStatus` 空转 4 个 git 进程
 * （Windows 上实测约 95–100ms/次）。只做「是否可能属于仓库」的粗筛：找到时仍交给 git 自己判定，
 * `.git` 损坏/无效或裸仓库时行为与原先完全一致（git 失败回退为 null）。`GIT_DIR` 环境变量直接
 * 指定仓库时跳过快速路径，避免漏判。
 */
function hasGitAncestor(dir: string): boolean {
  if (process.env.GIT_DIR) return true;
  let cur = path.resolve(dir);
  for (;;) {
    try {
      if (fs.existsSync(path.join(cur, '.git'))) return true;
    } catch {
      /* 探测异常（权限等）时继续向上，最终交给 git 判定 */
    }
    const parent = path.dirname(cur);
    if (parent === cur) return false;
    cur = parent;
  }
}

export async function sessionGitStatus(store: WebStore, session: SessionRow): Promise<GitStatusView> {
  const rec = session.worktreeId ? store.getWorktreeRecord(session.worktreeId) : null;
  const isWorktree = session.gitMode === 'worktree' && !!rec;
  const dirExists = pathIsDir(session.cwd);
  // 仓库根、分支、HEAD 与工作区状态是四条互不依赖的只读 git 命令：同一轮并行执行，
  // 避免 Windows 上「先探测仓库根、再起 3 个进程」两轮串行的累计延迟（实测约省一半）。
  // 非仓库目录时四条命令各自失败回退为 null/null/[]，与串行版语义一致；
  // 先用纯 JS 判断目录是否可能位于仓库内，否则直接走回退值，不 spawn 任何 git 进程。
  let repoRoot: string | null = null;
  let branch: string | null = null;
  let head: string | null = null;
  let changedFiles: Array<{ path: string; status: string }> = [];
  if (dirExists && hasGitAncestor(session.cwd)) {
    [repoRoot, branch, head, changedFiles] = await Promise.all([
      getRepoRoot(session.cwd),
      currentBranch(session.cwd),
      shortHead(session.cwd),
      parseChangedFiles(session.cwd),
    ]);
  }
  if (!repoRoot) {
    branch = null;
    head = null;
    changedFiles = [];
  }
  const worktreeExists = rec ? pathIsDir(rec.path) : false;
  let merged: boolean | null = null;
  if (rec && rec.removedAt === null && worktreeExists) {
    try {
      merged = await isBranchMerged(rec.repoRoot, rec.branch, rec.baseBranch);
    } catch {
      merged = null;
    }
  }
  return {
    isRepo: !!repoRoot,
    repoRoot,
    currentBranch: branch,
    head,
    dirty: changedFiles.length > 0,
    changedFiles,
    ahead: null,
    isWorktree,
    worktreePath: rec ? rec.path : null,
    worktreeBranch: rec ? rec.branch : null,
    baseBranch: rec ? rec.baseBranch : session.baseBranch ?? null,
    worktreeExists,
    worktreeRemovedAt: rec?.removedAt ?? null,
    merged,
  };
}

export interface CommitResult {
  ok: true;
  hash: string;
  shortHash: string;
  message: string;
}

const DIFF_MAX_CHARS = 100_000;

/**
 * 读取任务工作区里单个改动文件的行级差异。
 * 只允许读取当前改动列表中的文件，避免把任意路径探测变成文件读取接口。
 */
export async function sessionFileDiff(
  store: WebStore,
  session: SessionRow,
  filePath: unknown
): Promise<GitFileDiff> {
  const rel = typeof filePath === 'string' ? filePath.trim() : '';
  if (!rel) throw new BadRequestError('请指定要查看差异的文件');
  if (rel.length > 1000 || rel.includes('\0')) throw new BadRequestError('文件路径不合法');
  if (!pathIsDir(session.cwd)) throw new BadRequestError('会话工作目录不存在');
  const status = await sessionGitStatus(store, session);
  if (!status.isRepo) throw new BadRequestError('当前会话目录不是 Git 仓库');
  const changed = status.changedFiles.find((f) => f.path === rel);
  if (!changed) throw new BadRequestError('该文件不在当前改动列表中，请先刷新改动列表');

  const untracked = changed.status === '??';
  if (untracked) {
    const root = path.resolve(session.cwd);
    const abs = path.resolve(root, rel);
    if (abs !== root && !abs.startsWith(root + path.sep)) throw new BadRequestError('文件路径不合法');
    let buf: Buffer;
    try {
      buf = fs.readFileSync(abs);
    } catch {
      throw new BadRequestError('无法读取该新文件');
    }
    const sample = buf.subarray(0, Math.min(buf.length, 8000));
    if (sample.includes(0)) return { path: rel, diff: '', truncated: false, binary: true, untracked: true };
    const text = buf.toString('utf8').replace(/\r\n/g, '\n');
    const lines = text.split('\n');
    if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
    const header = `--- /dev/null\n+++ b/${rel}\n@@ -0,0 +1,${lines.length} @@`;
    const body = lines.map((line) => `+${line}`).join('\n');
    const full = `${header}\n${body}`;
    const truncated = full.length > DIFF_MAX_CHARS;
    return { path: rel, diff: truncated ? full.slice(0, DIFF_MAX_CHARS) : full, truncated, binary: false, untracked: true };
  }

  let r = await execGit(session.cwd, ['diff', 'HEAD', '--no-color', '--', rel], { allowFailure: true });
  if (r.code !== 0 || !r.stdout.trim()) {
    const staged = await execGit(session.cwd, ['diff', '--cached', '--no-color', '--', rel], { allowFailure: true });
    if (staged.code === 0 && staged.stdout.trim()) r = staged;
  }
  const raw = (r.stdout || '').replace(/\r\n/g, '\n');
  const binary = /^Binary files .* differ$/m.test(raw);
  if (r.code !== 0 && !raw.trim()) return { path: rel, diff: '', truncated: false, binary: false, untracked: false };
  const truncated = raw.length > DIFF_MAX_CHARS;
  return {
    path: rel,
    diff: truncated ? raw.slice(0, DIFF_MAX_CHARS) : raw,
    truncated,
    binary,
    untracked: false,
  };
}

export async function commitSessionChanges(session: SessionRow, message: unknown): Promise<CommitResult> {
  const msg = typeof message === 'string' ? message.trim() : '';
  if (!msg) throw new BadRequestError('请填写提交信息');
  if (msg.length > 5000) throw new BadRequestError('提交信息过长（最多 5000 字符）');
  if (!pathIsDir(session.cwd)) throw new BadRequestError('会话工作目录不存在，无法提交');
  const repoRoot = await getRepoRoot(session.cwd);
  if (!repoRoot) throw new BadRequestError('当前会话目录不是 Git 仓库，无法提交');
  try {
    const res = await commitAll(session.cwd, msg);
    const hash = (await gitText(session.cwd, ['rev-parse', 'HEAD'], true)) || res.commit;
    return { ok: true, hash, shortHash: res.commit || hash.slice(0, 7), message: msg };
  } catch (e: any) {
    const detail = String(e?.message || e).split(/\r?\n/).filter((l: string) => l.trim()).slice(0, 2).join(' ');
    if (/没有可提交|nothing to commit|no changes added/i.test(detail)) {
      throw new BadRequestError('没有可提交的更改');
    }
    throw new BadRequestError(`提交失败：${detail}`);
  }
}
