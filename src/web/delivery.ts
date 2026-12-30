/**
 * 验收后自动交付：commit（任务工作区未提交改动）→ 在临时 integration worktree 中安全合并到 base
 * → 更新本地 base（主仓干净且在 base 时 ff-only，否则 update-ref CAS）→ push → 清理。
 *
 * 设计要点：
 * - 不在主仓工作树里直接 merge：主仓可能停在别的分支、有未提交改动，或是用户正在编辑。
 * - 所有会改 `.git` 元数据 / refs 的片段都在仓库锁（repoLock）内串行；多个任务同时验收时
 *   base 只前进、不丢提交；push 也在锁内，避免 A 的合并结果被 B 用旧 base 覆盖推送。
 * - 失败可重试且幂等：push 失败时本地 base 已包含 merge commit；重试发现任务分支已是 base
 *   祖先则复用现有合并结果，只重试 push，不会产生重复 merge commit。
 * - 进度持久化到 `task_deliveries`，每次状态变化触发 `onChange(taskId)` 与 `emitEvent`。
 */
import * as fs from 'fs';
import * as path from 'path';
import { v4 as uuid } from 'uuid';
import { WebStore, type TaskDeliveryRow } from './store';
import type { DeliveryStatus, SessionRow, TaskDeliveryView, WorktreeRecord } from './types';
import { currentBranch, execGit, fallbackGitIdentityArgs, getRepoRoot, gitText, isAncestor, isDirty, revParse } from './git';
import { withRepoLock } from './repoLock';
import { cleanupStepWorkspace, cleanupWorktree, commitWorkspaceAll, removeWorktreeMetadata } from './workspaces';
import { isLinkedWorktreeDeps, unlinkWorktreeDeps } from './worktreeDeps';
import { buildPushFailureMessages, classifyPushFailure } from './pushFailure';
import { detectGitOperationInProgress } from './gitOpState';

/** 事件类型与 TaskEventLog / tasks 路由约定的子集一致；收到后 lead 可记录为 task_events 并广播。 */
export interface DeliveryEvent {
  type: 'info' | 'failure' | 'delivered';
  title: string;
  detail?: string;
  status?: 'running' | 'done' | 'failed' | 'info';
}

/**
 * 合并冲突上下文：仅在 worktree 模式把任务分支合并到 base 因冲突失败、且能列出冲突文件时产生，
 * 供上层（总控）在任务对话中自动处理；此时主仓工作树、base 分支与任务分支均未被改动。
 */
export interface MergeConflictInfo {
  /** 发生冲突的看板任务 id。 */
  taskId: string;
  /** 合并目标分支（登记基线）。 */
  baseBranch: string;
  /** 实际尝试合并的基线提交（临时集成 worktree 的起点）。 */
  baseTip: string;
  /** 任务分支名（被合并方）。 */
  taskBranch: string;
  /** 任务 worktree 目录。 */
  workDir: string;
  /** 冲突时任务分支 tip。 */
  taskTip: string;
  /** 主仓根目录。 */
  repoRoot: string;
  /** 冲突文件相对路径（非空）。 */
  conflictFiles: string[];
  /**
   * 冲突时基线（baseTip）相对任务分支多出的提交摘要（`git log <baseTip> ^<taskTip>`，最多 8 条），
   * 供总控判断冲突上下文；计算失败或无数据时为空数组。
   */
  baseCommits?: Array<{ sha: string; author: string; subject: string }>;
  /** 冲突时基线相对任务分支多出的提交总数（`git rev-list --count <baseTip> ^<taskTip>`）；无数据时为 0。 */
  baseCommitCount?: number;
}

export interface DeliveryDeps {
  store: WebStore;
  /** 进度/结果事件回调（可选）：每个状态变化与完成/失败/跳过/清理 warning 都会调用。 */
  emitEvent?: (taskId: string, e: DeliveryEvent) => void;
  /** 状态变更通知（可选）：用于让前端刷新任务视图/广播 `tasks`。 */
  onChange?: (taskId: string) => void;
  /**
   * 合并冲突回调（可选）：仅在 worktree 合并因冲突失败、且冲突文件非空时调用；
   * 调用发生在交付已落盘为 failed 之后，回调抛出的异常会被吞掉，不影响交付状态与事件。
   */
  onMergeConflict?: (taskId: string, info: MergeConflictInfo) => void;
  /** 时间源（测试可注入）。 */
  now?: () => number;
}

export interface DeliveryRetryResult {
  started: boolean;
  delivery: TaskDeliveryView | null;
  /** started=false 时的原因（供路由转成 409/400 提示）；started=true 时为空。 */
  reason?: string;
}

const MAX_ERROR_CHARS = 900;
const DELIVERY_LOCK_WAIT_MS = 240_000;
const FETCH_TIMEOUT_MS = 20_000;
const PUSH_TIMEOUT_MS = 90_000;
const INTEGRATION_DIR = 'starup-integration';

/** 非交互环境：禁止 git / 凭据管理器弹出终端或浏览器提示。 */
const NO_PROMPT_ENV: NodeJS.ProcessEnv = {
  GIT_TERMINAL_PROMPT: '0',
  GCM_INTERACTIVE: 'never',
  GIT_ASKPASS: '',
  SSH_ASKPASS: '',
};

/** 把持久化行映射为共享视图（TaskDeliveryView）。 */
export function toDeliveryView(row: TaskDeliveryRow | null | undefined): TaskDeliveryView | null {
  if (!row) return null;
  return {
    status: row.status,
    commit: row.commit,
    pushedAt: row.pushedAt,
    error: row.error,
    attempts: row.attempts,
    branch: row.branch,
    baseBranch: row.baseBranch,
    updatedAt: row.updatedAt,
  };
}

function clipError(input: string): string {
  const text = String(input ?? '').replace(/\r\n/g, '\n').trim() || '未知错误';
  return text.length > MAX_ERROR_CHARS ? `${text.slice(0, MAX_ERROR_CHARS - 1)}…` : text;
}

function errText(e: unknown): string {
  const anyE = e as { stderr?: unknown; stdout?: unknown; message?: unknown };
  const parts: string[] = [];
  for (const p of [anyE?.stderr, anyE?.stdout, anyE?.message]) {
    const s = String(p ?? '').trim();
    if (s) parts.push(s);
  }
  const text = parts.join('\n').replace(/[ \t]+/g, ' ').replace(/\n+/g, ' ').trim() || '未知错误';
  return text.length > 420 ? `${text.slice(0, 419)}…` : text;
}

function summarizeGitOutput(stderr: string, stdout: string): string {
  const raw = `${String(stderr ?? '')}\n${String(stdout ?? '')}`.replace(/\r/g, '\n');
  const lines = raw
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  if (!lines.length) return '';
  // 过滤常见进度行，优先保留错误原因
  const useful = lines.filter(
    (l) => !/^(To |Counting objects|Compressing objects|Writing objects|Enumerating objects|remote: (Counting|Compressing|Writing|Enumerating|Total))/i.test(l)
  );
  const picked = (useful.length ? useful : lines).slice(0, 6).join(' ');
  return picked.length > 420 ? `${picked.slice(0, 419)}…` : picked;
}

function dirExists(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function normKey(p: string): string {
  const abs = path.resolve(p);
  return process.platform === 'win32' ? abs.toLowerCase() : abs;
}

function isInsideDir(child: string, parent: string): boolean {
  if (!child || !parent) return false;
  const c = normKey(child);
  const p = normKey(parent);
  return c === p || c.startsWith(p + path.sep);
}

/** 取仓库 git common dir（绝对路径）；非 Git 仓库返回 null。 */
async function resolveCommonDir(repoDir: string): Promise<string | null> {
  try {
    const out = await gitText(repoDir, ['rev-parse', '--path-format=absolute', '--git-common-dir'], true);
    if (out) return path.resolve(out);
    const rel = await gitText(repoDir, ['rev-parse', '--git-common-dir'], true);
    if (!rel) return null;
    return path.isAbsolute(rel) ? path.resolve(rel) : path.resolve(repoDir, rel);
  } catch {
    return null;
  }
}

async function hasOriginRemote(repoRoot: string): Promise<boolean> {
  const r = await execGit(repoRoot, ['remote'], { allowFailure: true, timeoutMs: 15000 }).catch(() => null);
  if (!r || r.code !== 0) return false;
  return r.stdout
    .split(/\r?\n/)
    .map((s) => s.trim())
    .includes('origin');
}

async function conflictFilesOf(dir: string): Promise<string[]> {
  const r = await execGit(dir, ['diff', '--name-only', '--diff-filter=U'], { allowFailure: true, timeoutMs: 15000 }).catch(() => null);
  if (!r || r.code !== 0) return [];
  return r.stdout
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
}

interface BaseCommitBrief {
  sha: string;
  author: string;
  subject: string;
}

const MAX_BASE_COMMIT_LIST = 8;
const MAX_BASE_COMMIT_SUBJECT = 100;

function cleanLine(input: unknown): string {
  return String(input ?? '')
    .replace(/[\t\r\n]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

/** 解析 `git log --format=%h%x09%an%x09%s` 输出为提交摘要列表（subject 截断，去掉制表符/换行）。 */
function parseBaseCommits(stdout: string): BaseCommitBrief[] {
  const out: BaseCommitBrief[] = [];
  for (const raw of String(stdout ?? '').replace(/\r\n/g, '\n').split('\n')) {
    const line = raw.trimEnd();
    if (!line.trim()) continue;
    const parts = line.split('\t');
    const sha = cleanLine(parts[0]);
    if (!sha) continue;
    const author = cleanLine(parts[1]);
    let subject = cleanLine(parts.slice(2).join(' '));
    if (subject.length > MAX_BASE_COMMIT_SUBJECT) subject = `${subject.slice(0, MAX_BASE_COMMIT_SUBJECT - 1)}…`;
    out.push({ sha, author, subject });
    if (out.length >= MAX_BASE_COMMIT_LIST) break;
  }
  return out;
}

/**
 * 冲突时基线相对任务分支多出的提交（baseTip 可达而 taskTip 不可达）。
 * 任何失败都降级为空列表 / 0，绝不影响冲突回调。
 */
async function baseCommitsAheadOf(
  dir: string,
  baseTip: string,
  taskTip: string
): Promise<{ commits: BaseCommitBrief[]; count: number }> {
  const empty = { commits: [] as BaseCommitBrief[], count: 0 };
  try {
    if (!baseTip || !taskTip || baseTip.startsWith('-') || taskTip.startsWith('-')) return empty;
    const log = await execGit(
      dir,
      ['log', '--no-merges', `--format=%h%x09%an%x09%s`, '-n', String(MAX_BASE_COMMIT_LIST), baseTip, `^${taskTip}`],
      { allowFailure: true, timeoutMs: 20000 }
    ).catch(() => null);
    const commits = log && log.code === 0 ? parseBaseCommits(log.stdout) : [];
    const cnt = await execGit(dir, ['rev-list', '--count', baseTip, `^${taskTip}`], {
      allowFailure: true,
      timeoutMs: 20000,
    }).catch(() => null);
    let count = 0;
    if (cnt && cnt.code === 0) {
      const n = Number.parseInt(cnt.stdout.trim(), 10);
      if (Number.isFinite(n) && n >= 0) count = n;
    }
    if (!count && commits.length > 0) count = commits.length;
    return { commits, count };
  } catch {
    return empty;
  }
}

async function abortMergeIfInProgress(dir: string): Promise<void> {
  const r = await execGit(dir, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'], { allowFailure: true, timeoutMs: 15000 }).catch(() => null);
  if (r && r.code === 0) {
    await execGit(dir, ['merge', '--abort'], { allowFailure: true, timeoutMs: 60000 }).catch(() => undefined);
  }
}

interface WorktreeEntry {
  path: string;
  branch: string;
}

async function listWorktreeEntries(repoRoot: string): Promise<WorktreeEntry[]> {
  const r = await execGit(repoRoot, ['worktree', 'list', '--porcelain'], { allowFailure: true, timeoutMs: 20000 }).catch(() => null);
  if (!r || r.code !== 0) return [];
  const out: WorktreeEntry[] = [];
  let cur: WorktreeEntry | null = null;
  for (const line of r.stdout.replace(/\r\n/g, '\n').split('\n')) {
    if (line.startsWith('worktree ')) {
      if (cur) out.push(cur);
      cur = { path: line.slice('worktree '.length).trim(), branch: '' };
    } else if (line.startsWith('branch ') && cur) {
      cur.branch = line
        .slice('branch '.length)
        .trim()
        .replace(/^refs\/heads\//, '');
    }
  }
  if (cur) out.push(cur);
  return out;
}

/** 移除 integration 临时 worktree（force + 目录 rmSync + 精确元数据清理，幂等）。 */
async function removeIntegrationWorktree(repoRoot: string, intDir: string): Promise<void> {
  if (!intDir) return;
  // 防御：任何 worktree 删除前先解除 node_modules 链接，绝不让 git/rmSync 跟随链接清空主仓依赖。
  if (!unlinkWorktreeDeps(intDir) || isLinkedWorktreeDeps(intDir)) return;
  try {
    await execGit(repoRoot, ['worktree', 'remove', '--force', '--force', intDir], { allowFailure: true, timeoutMs: 60000 }).catch(() => undefined);
  } catch {
    /* ignore */
  }
  try {
    if (fs.existsSync(intDir)) fs.rmSync(intDir, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
  try {
    await removeWorktreeMetadata(repoRoot, intDir);
  } catch {
    /* ignore */
  }
  try {
    const parent = path.dirname(intDir);
    if (path.basename(parent) === INTEGRATION_DIR && fs.existsSync(parent) && fs.readdirSync(parent).length === 0) fs.rmdirSync(parent);
  } catch {
    /* ignore */
  }
}

/** 无法继续但属于「跳过」而非失败（如非 Git 工作区）。 */
class DeliverySkip {
  constructor(public readonly detail: string, public readonly title = '跳过自动交付') {}
}

interface DeliveryTarget {
  mode: 'worktree' | 'direct';
  /** 主仓根目录（锁 key、refs 更新、worktree 清理都基于它） */
  repoRoot: string;
  commonDir: string;
  /** 提交阶段的工作目录（任务 worktree 或 direct 的会话 cwd） */
  workDir: string;
  /** 任务分支（worktree）或 direct 当前分支 */
  branch: string;
  /** 合并目标分支（worktree 为登记基线；direct 即当前分支） */
  baseBranch: string;
  worktree: WorktreeRecord | null;
  workDirExists: boolean;
}

export class DeliveryManager {
  private readonly store: WebStore;
  private readonly emit?: (taskId: string, e: DeliveryEvent) => void;
  private readonly onChange?: (taskId: string) => void;
  private readonly onMergeConflict?: (taskId: string, info: MergeConflictInfo) => void;
  private readonly now: () => number;
  private readonly running = new Map<string, Promise<void>>();

  constructor(deps: DeliveryDeps) {
    if (!deps || !deps.store) throw new Error('DeliveryManager 需要传入 store');
    this.store = deps.store;
    this.emit = deps.emitEvent;
    this.onChange = deps.onChange;
    this.onMergeConflict = deps.onMergeConflict;
    this.now = deps.now ?? (() => Date.now());
    this.recoverInterrupted();
  }

  /** 服务重启后把上次进程遗留的进行中状态收口为 failed（可重试，不自动重跑）。 */
  private recoverInterrupted(): void {
    let rows: TaskDeliveryRow[] = [];
    try {
      rows = this.store.listTaskDeliveries();
    } catch {
      return;
    }
    for (const row of rows) {
      if (row.status === 'pending' || row.status === 'committing' || row.status === 'merging' || row.status === 'pushing') {
        try {
          this.store.upsertTaskDelivery({
            ...row,
            status: 'failed',
            error: clipError(`上次自动交付未完成（状态：${row.status}），服务可能已重启；请点击重试`),
            updatedAt: this.now(),
          });
        } catch {
          /* ignore */
        }
      }
    }
  }

  private safeEmit(taskId: string, event: DeliveryEvent): void {
    try {
      this.emit?.(taskId, event);
    } catch {
      /* 事件回调失败不影响交付 */
    }
  }

  private safeChange(taskId: string): void {
    try {
      this.onChange?.(taskId);
    } catch {
      /* ignore */
    }
  }

  /** 合并冲突回调：在 failed 已落盘后调用，异常吞掉，不影响交付状态与事件。 */
  private safeMergeConflict(taskId: string, info: MergeConflictInfo): void {
    try {
      this.onMergeConflict?.(taskId, info);
    } catch {
      /* 回调失败不影响交付 */
    }
  }

  /** 读取任务当前交付视图（含进行中状态）；无记录返回 null。 */
  getDelivery(taskId: string): TaskDeliveryView | null {
    const id = String(taskId || '').trim();
    if (!id) return null;
    return toDeliveryView(this.store.getTaskDelivery(id));
  }

  isRunning(taskId: string): boolean {
    return this.running.has(String(taskId || '').trim());
  }

  /**
   * 启动自动交付（幂等）：同一任务正在运行时忽略；已 done/skipped/failed 时忽略
   * （failed 只能走 retry，避免验收回调意外重复触发覆盖失败原因）。攻击性异常不会同步抛出。
   */
  start(taskId: string): void {
    const id = String(taskId || '').trim();
    if (!id) return;
    if (this.running.has(id)) return;
    const existing = this.store.getTaskDelivery(id);
    if (existing && (existing.status === 'done' || existing.status === 'skipped' || existing.status === 'failed')) return;
    this.begin(id, existing);
  }

  /**
   * 重试失败的交付：仅当任务是已验收（plan.acceptedAt 存在）且 delivery.status === 'failed'
   * 时允许，异步重新进入流程并立即返回 { started: true, delivery }；否则返回 started:false +
   * 当前 delivery 与 reason（不抛错，路由层可据此返回 409/400）。
   */
  retry(taskId: string): DeliveryRetryResult {
    const id = String(taskId || '').trim();
    const existing = id ? this.store.getTaskDelivery(id) : null;
    const view = toDeliveryView(existing);
    if (!id) return { started: false, delivery: null, reason: '任务不存在' };
    if (this.running.has(id)) return { started: false, delivery: view, reason: '自动交付正在进行中' };
    const task = this.store.getSessionRow(id);
    if (!task || task.kind !== 'task') return { started: false, delivery: view, reason: '任务不存在' };
    const plan = this.store.getTaskPlan(id);
    if (!plan || plan.acceptedAt == null) return { started: false, delivery: view, reason: '任务尚未验收通过，无法重试交付' };
    if (!existing) return { started: false, delivery: null, reason: '该任务尚无自动交付记录' };
    if (existing.status !== 'failed') {
      return { started: false, delivery: view, reason: `当前交付状态为 ${existing.status}，仅失败状态可重试` };
    }
    const row = this.begin(id, existing);
    return { started: true, delivery: toDeliveryView(row) };
  }

  /** 等待进行中的交付结束（测试/关闭流程用）；不传 taskId 等待全部。 */
  async waitForIdle(taskId?: string): Promise<void> {
    if (taskId) {
      const id = String(taskId).trim();
      for (;;) {
        const p = this.running.get(id);
        if (!p) return;
        await p.catch(() => undefined);
      }
    }
    while (this.running.size > 0) {
      await Promise.all([...this.running.values()].map((p) => p.catch(() => undefined)));
    }
  }

  /** 写入 pending（attempts+1）并异步启动；返回写入的初始行。 */
  private begin(taskId: string, existing: TaskDeliveryRow | null): TaskDeliveryRow {
    const initial: TaskDeliveryRow = {
      taskId,
      status: 'pending',
      commit: existing?.commit ?? null,
      branch: existing?.branch ?? null,
      baseBranch: existing?.baseBranch ?? null,
      error: null,
      attempts: (existing?.attempts ?? 0) + 1,
      pushedAt: null,
      updatedAt: this.now(),
    };
    this.store.upsertTaskDelivery(initial);
    this.safeChange(taskId);
    this.launch(taskId, initial);
    return initial;
  }

  private launch(taskId: string, initial: TaskDeliveryRow): void {
    const entry: { promise: Promise<void> } = { promise: Promise.resolve() };
    const run = this.executeDelivery(taskId, initial).catch((e) => {
      this.failUnexpected(taskId, initial, e);
    });
    entry.promise = run.finally(() => {
      if (this.running.get(taskId) === entry.promise) this.running.delete(taskId);
    });
    this.running.set(taskId, entry.promise);
  }

  private failUnexpected(taskId: string, initial: TaskDeliveryRow, e: unknown): void {
    try {
      const cur = this.store.getTaskDelivery(taskId) ?? initial;
      const msg = clipError(`自动交付异常：${errText(e)}`);
      this.store.upsertTaskDelivery({ ...cur, status: 'failed', error: msg, updatedAt: this.now() });
      this.safeChange(taskId);
      this.safeEmit(taskId, { type: 'failure', title: '自动交付失败', detail: msg, status: 'failed' });
    } catch {
      /* ignore */
    }
  }

  private async resolveTarget(task: SessionRow): Promise<DeliveryTarget> {
    const cwd = String(task.cwd || task.workspacePath || '').trim();
    if (task.gitMode === 'worktree') {
      if (!task.worktreeId) throw new Error('任务为 worktree 模式但缺少 worktree 记录');
      const rec = this.store.getWorktreeRecord(task.worktreeId);
      if (!rec) throw new Error('任务 worktree 记录不存在');
      if (rec.removedAt !== null) throw new Error('任务 worktree 已清理，无法自动交付');
      if (!dirExists(rec.repoRoot)) throw new Error(`主仓库目录不存在：${rec.repoRoot}`);
      const commonDir = await resolveCommonDir(rec.repoRoot);
      if (!commonDir) throw new Error(`无法定位 Git 公共目录：${rec.repoRoot}`);
      if (!rec.branch || !rec.baseBranch) throw new Error('任务 worktree 记录缺少分支信息');
      return {
        mode: 'worktree',
        repoRoot: rec.repoRoot,
        commonDir,
        workDir: rec.path,
        branch: rec.branch,
        baseBranch: rec.baseBranch,
        worktree: rec,
        workDirExists: dirExists(rec.path),
      };
    }
    // direct：会话工作区即主仓（或子目录），提交与推送直接作用在当前分支
    const workDir = cwd || task.workspacePath;
    if (!workDir || !dirExists(workDir)) throw new Error(`任务工作目录不存在：${workDir || '(空)'}`);
    const repoRoot = await getRepoRoot(workDir);
    if (!repoRoot) throw new DeliverySkip('当前工作区不是 Git 仓库，已跳过自动交付');
    const branch = await currentBranch(repoRoot);
    if (!branch) throw new Error('任务工作区处于分离 HEAD 状态，请先切回分支后重试');
    const commonDir = await resolveCommonDir(repoRoot);
    if (!commonDir) throw new Error(`无法定位 Git 公共目录：${repoRoot}`);
    return {
      mode: 'direct',
      repoRoot,
      commonDir,
      workDir,
      branch,
      baseBranch: branch,
      worktree: null,
      workDirExists: true,
    };
  }

  private async executeDelivery(taskId: string, initial: TaskDeliveryRow): Promise<void> {
    let row: TaskDeliveryRow = initial;
    const persist = (patch: Partial<Omit<TaskDeliveryRow, 'taskId'>>, ev?: DeliveryEvent): void => {
      row = { ...row, ...patch, taskId, updatedAt: this.now() };
      try {
        this.store.upsertTaskDelivery(row);
      } catch {
        /* 持久化失败不打断交付 */
      }
      this.safeChange(taskId);
      if (ev) this.safeEmit(taskId, ev);
    };
    const fail = (error: string, detail?: string): void => {
      const msg = clipError(error);
      persist({ status: 'failed', error: msg }, { type: 'failure', title: '自动交付失败', detail: detail ?? msg, status: 'failed' });
    };
    const skip = (detail: string, title = '无改动无需交付'): void => {
      persist({ status: 'skipped', error: null }, { type: 'info', title, detail, status: 'done' });
    };

    // 1. 校验任务与验收状态
    const task = this.store.getSessionRow(taskId);
    if (!task || task.kind !== 'task') {
      fail('任务不存在或不是看板任务，无法自动交付');
      return;
    }
    const plan = this.store.getTaskPlan(taskId);
    if (!plan) {
      fail('任务还没有计划，无法自动交付');
      return;
    }
    if (plan.acceptedAt == null) {
      fail('任务尚未验收通过，无法自动交付');
      return;
    }
    const priorCommit = initial.commit;

    let target: DeliveryTarget;
    try {
      target = await this.resolveTarget(task);
    } catch (e) {
      if (e instanceof DeliverySkip) {
        skip(e.detail, e.title);
        return;
      }
      fail(errText(e));
      return;
    }

    // 1.5 主仓正在进行中的人工 git 操作（rebase / merge / cherry-pick / revert / am / bisect）：
    // 此时提交或推进分支可能打乱用户的人工操作，安全中止且不改动任何分支或工作区。
    // 该检测发生在交付自身创建临时集成 worktree 之前，不会误伤交付自己的合并。
    const gitOp = await detectGitOperationInProgress(target.repoRoot);
    if (gitOp) {
      fail(
        `主仓库当前正处于进行中的 git 操作（${gitOp.label}）：${target.repoRoot}。自动交付已安全中止，未改动任何分支或工作区；请先完成或中止该操作后重试`
      );
      return;
    }

    // 2. 提交阶段
    persist(
      { status: 'committing', branch: target.branch, baseBranch: target.baseBranch, error: null },
      {
        type: 'info',
        title: '自动交付：提交任务改动',
        detail: `正在检查并提交任务工作区（分支 ${target.branch}）的未提交改动…`,
        status: 'running',
      }
    );
    const commitMessage = `chore(task): 验收交付 ${taskId.slice(0, 8)}`;
    let newCommit = false;
    if (target.mode === 'worktree') {
      if (target.workDirExists) {
        try {
          const res = await commitWorkspaceAll(target.workDir, commitMessage);
          newCommit = res.committed;
          if (res.committed) {
            this.safeEmit(taskId, {
              type: 'info',
              title: '自动交付：已提交任务改动',
              detail: `${res.shortCommit ?? ''} ${commitMessage}`.trim(),
              status: 'info',
            });
          }
        } catch (e) {
          fail(`提交任务改动失败：${errText(e)}`);
          return;
        }
      } else {
        this.safeEmit(taskId, {
          type: 'info',
          title: '自动交付提示',
          detail: '任务 worktree 目录已不存在，跳过未提交改动提交，直接使用已有分支提交',
          status: 'info',
        });
      }
    } else {
      // direct：提交前再确认仍在普通分支上（用户可能在执行期间切换分支）
      const cur0 = await currentBranch(target.repoRoot);
      if (!cur0) {
        fail('任务工作区处于分离 HEAD 状态，请先切回分支后重试');
        return;
      }
      if (cur0 !== target.branch) {
        target.branch = cur0;
        target.baseBranch = cur0;
        persist({ branch: cur0, baseBranch: cur0 });
      }
      try {
        const res = await commitWorkspaceAll(target.workDir, commitMessage);
        newCommit = res.committed;
        if (res.committed) {
          this.safeEmit(taskId, {
            type: 'info',
            title: '自动交付：已提交工作区改动',
            detail: `${res.shortCommit ?? ''} ${commitMessage}`.trim(),
            status: 'info',
          });
        }
      } catch (e) {
        fail(`提交工作区改动失败：${errText(e)}`);
        return;
      }
    }

    let taskTip: string | null = null;
    if (target.mode === 'worktree') {
      taskTip = await revParse(target.repoRoot, `refs/heads/${target.branch}`);
      if (!taskTip) {
        fail(`任务分支 ${target.branch} 不存在，无法交付`);
        return;
      }
    } else {
      taskTip = await revParse(target.repoRoot, 'HEAD');
      if (!taskTip) {
        fail('无法读取任务工作区 HEAD，无法交付');
        return;
      }
    }

    // 3-5. 合并 / 更新 base / 推送：整段持有仓库锁，使并发交付在 base 上严格串行
    const outcome: { status: DeliveryStatus | null } = { status: null };
    const lockWarnings: string[] = [];
    try {
      await withRepoLock(
        target.repoRoot,
        async () => {
          const commonDir = (await resolveCommonDir(target.repoRoot)) || target.commonDir;
          const localBaseRef = `refs/heads/${target.baseBranch}`;
          const remoteBaseRef = `refs/remotes/origin/${target.baseBranch}`;
          const hasOrigin = await hasOriginRemote(target.repoRoot);

          if (target.mode === 'direct') {
            if (hasOrigin) {
              const fetched = await execGit(target.repoRoot, ['fetch', '--no-tags', 'origin', target.baseBranch], {
                allowFailure: true,
                timeoutMs: FETCH_TIMEOUT_MS,
                env: NO_PROMPT_ENV,
              }).catch(() => null);
              if (!fetched || fetched.code !== 0) lockWarnings.push('fetch origin 失败，已使用本地状态继续');
            }
            const remoteTip = hasOrigin ? await revParse(target.repoRoot, remoteBaseRef) : null;
            let needPush = false;
            if (hasOrigin) {
              if (remoteTip && !(await isAncestor(target.repoRoot, remoteTip, taskTip as string))) {
                fail(`本地分支 ${target.branch} 与远端 origin/${target.branch} 分叉，无法自动交付，请先同步远端后重试`);
                outcome.status = 'failed';
                return;
              }
              needPush = !remoteTip || remoteTip !== taskTip;
            }
            if (!needPush && !newCommit) {
              if (priorCommit) {
                // 重试场景：远端已是该提交（或远端已不存在），交付目标已达成
                if (hasOrigin) {
                  const pushedAt = this.now();
                  persist(
                    { status: 'done', commit: taskTip, pushedAt, error: null },
                    { type: 'delivered', title: '自动交付完成', detail: `远端 origin/${target.branch} 已包含提交 ${taskTip.slice(0, 8)}`, status: 'done' }
                  );
                } else {
                  persist(
                    { status: 'done', commit: taskTip, pushedAt: null, error: null },
                    { type: 'delivered', title: '自动交付完成', detail: `未配置远端 origin，提交已保存在本地分支 ${target.branch}`, status: 'done' }
                  );
                }
                outcome.status = 'done';
                return;
              }
              skip(`任务工作区没有新的改动，当前分支 ${target.branch} 无需交付`);
              outcome.status = 'skipped';
              return;
            }
            if (!hasOrigin) {
              persist(
                { status: 'done', commit: taskTip, pushedAt: null, error: null },
                { type: 'delivered', title: '自动交付完成', detail: `未配置远端 origin，提交已保存在本地分支 ${target.branch}（${taskTip.slice(0, 8)}）`, status: 'done' }
              );
              outcome.status = 'done';
              return;
            }
            persist(
              { status: 'pushing', commit: taskTip, error: null },
              { type: 'info', title: '自动交付：推送到远端', detail: `正在推送分支 ${target.branch} 到 origin…`, status: 'running' }
            );
            const pushed = await execGit(target.repoRoot, ['push', 'origin', `${taskTip}:refs/heads/${target.branch}`], {
              allowFailure: true,
              timeoutMs: PUSH_TIMEOUT_MS,
              env: NO_PROMPT_ENV,
            }).catch((e) => ({ code: -1, stdout: '', stderr: String((e as Error)?.message || e) }));
            if (pushed.code !== 0) {
              const detail = summarizeGitOutput(pushed.stderr, pushed.stdout) || `git push 退出码 ${pushed.code}`;
              const cls = classifyPushFailure(pushed.stderr, pushed.stdout);
              const msg = buildPushFailureMessages(
                cls,
                detail,
                `提交已保存在本地分支 ${target.branch}（${taskTip.slice(0, 8)}）`,
                { direct: true }
              );
              fail(msg.error, msg.eventDetail);
              outcome.status = 'failed';
              return;
            }
            const pushedAt = this.now();
            persist(
              { status: 'done', commit: taskTip, pushedAt, error: null },
              { type: 'delivered', title: '自动交付完成', detail: `已提交并推送到 origin/${target.branch}（${taskTip.slice(0, 8)}）`, status: 'done' }
            );
            outcome.status = 'done';
            return;
          }

          // ---- worktree 模式：临时 integration worktree 中合并，不触碰主仓工作树
          const localBase = await revParse(target.repoRoot, localBaseRef);
          if (!localBase) {
            fail(`基线分支 ${target.baseBranch} 不存在，无法交付`);
            outcome.status = 'failed';
            return;
          }
          if (hasOrigin) {
            const fetched = await execGit(target.repoRoot, ['fetch', '--no-tags', 'origin', target.baseBranch], {
              allowFailure: true,
              timeoutMs: FETCH_TIMEOUT_MS,
              env: NO_PROMPT_ENV,
            }).catch(() => null);
            if (!fetched || fetched.code !== 0) lockWarnings.push('fetch origin 失败，已使用本地基线继续');
          }
          let baseTip = localBase;
          const remoteBase = hasOrigin ? await revParse(target.repoRoot, remoteBaseRef) : null;
          if (remoteBase && (remoteBase === localBase || (await isAncestor(target.repoRoot, localBase, remoteBase)))) baseTip = remoteBase;

          const alreadyMerged = await isAncestor(target.repoRoot, taskTip as string, baseTip);
          if (alreadyMerged && !newCommit && !priorCommit) {
            skip(`任务分支 ${target.branch} 相对 ${target.baseBranch} 没有新的提交，且工作区无未提交改动`);
            outcome.status = 'skipped';
            return;
          }

          let intDir = '';
          try {
            let mergeSha = baseTip;
            if (!alreadyMerged) {
              persist(
                { status: 'merging', commit: null, error: null },
                {
                  type: 'info',
                  title: `自动交付：合并到 ${target.baseBranch}`,
                  detail: `正在临时工作树中把 ${target.branch} 合并到 ${target.baseBranch}…`,
                  status: 'running',
                }
              );
              const intRoot = path.join(commonDir, INTEGRATION_DIR);
              try {
                fs.mkdirSync(intRoot, { recursive: true });
              } catch (e) {
                fail(`创建临时集成目录失败：${errText(e)}`);
                outcome.status = 'failed';
                return;
              }
              let added = false;
              let addDetail = '';
              for (let attempt = 0; attempt < 2 && !added; attempt++) {
                intDir = path.join(intRoot, `${taskId.slice(0, 8)}-${uuid().slice(0, 8)}`);
                const add = await execGit(target.repoRoot, ['worktree', 'add', '--detach', intDir, baseTip], {
                  allowFailure: true,
                  timeoutMs: 120000,
                }).catch((e) => ({ code: -1, stdout: '', stderr: String((e as Error)?.message || e) }));
                if (add.code === 0) {
                  added = true;
                  break;
                }
                addDetail = summarizeGitOutput(add.stderr, add.stdout) || `git worktree add 退出码 ${add.code}`;
                await removeIntegrationWorktree(target.repoRoot, intDir);
                intDir = '';
              }
              if (!added) {
                fail(`创建临时集成工作树失败（base ${target.baseBranch}）：${addDetail}`);
                outcome.status = 'failed';
                return;
              }
              const mergeMsg = `chore(task): 合并交付 ${taskId.slice(0, 8)}（${target.branch} → ${target.baseBranch}）`;
              const identity = await fallbackGitIdentityArgs(intDir);
              const merged = await execGit(intDir, [...identity, 'merge', '--no-ff', '--no-edit', '-m', mergeMsg, taskTip as string], {
                allowFailure: true,
                timeoutMs: 180000,
                env: NO_PROMPT_ENV,
              }).catch((e) => ({ code: -1, stdout: '', stderr: String((e as Error)?.message || e) }));
              if (merged.code !== 0) {
                const conflictFiles = await conflictFilesOf(intDir);
                // 冲突时基线相对任务分支多出的提交（标注冲突上下文），失败/为空降级为 []/0，不影响冲突回调
                const baseAhead =
                  conflictFiles.length > 0
                    ? await baseCommitsAheadOf(intDir, baseTip, taskTip as string)
                    : { commits: [] as BaseCommitBrief[], count: 0 };
                await execGit(intDir, ['merge', '--abort'], { allowFailure: true, timeoutMs: 60000 }).catch(() => undefined);
                await removeIntegrationWorktree(target.repoRoot, intDir);
                intDir = '';
                if (conflictFiles.length > 0) {
                  const briefList = baseAhead.commits.slice(0, 3).map((c) => `${c.sha} ${c.subject}`).join('；');
                  const baseNote =
                    baseAhead.count > 0
                      ? `基线新增 ${baseAhead.count} 个提交${briefList ? `：${briefList}${baseAhead.count > 3 ? ' 等' : ''}` : ''}。`
                      : '';
                  fail(`合并到 ${target.baseBranch} 发生冲突：${conflictFiles.join('、')}。${baseNote}已通知总控在任务对话中自动处理（主仓与 ${target.baseBranch} 未被改动）`);
                  // 先 fail 落盘再通知总控：回调异常不得影响交付状态与事件
                  this.safeMergeConflict(taskId, {
                    taskId,
                    baseBranch: target.baseBranch,
                    baseTip,
                    taskBranch: target.branch,
                    workDir: target.workDir,
                    taskTip: taskTip as string,
                    repoRoot: target.repoRoot,
                    conflictFiles: [...conflictFiles],
                    baseCommits: baseAhead.commits.map((c) => ({ ...c })),
                    baseCommitCount: baseAhead.count,
                  });
                } else {
                  const brief = summarizeGitOutput(merged.stderr, merged.stdout) || `git merge 退出码 ${merged.code}`;
                  fail(`合并到 ${target.baseBranch} 失败：${brief}。需处理后重试（主仓与 ${target.baseBranch} 未被改动）`);
                }
                outcome.status = 'failed';
                return;
              }
              const sha = await revParse(intDir, 'HEAD');
              if (!sha) {
                fail('合并完成但无法读取合并提交，已中止交付');
                outcome.status = 'failed';
                return;
              }
              mergeSha = sha;
            }

            // 更新本地 base 分支（仅当 mergeSha 前进）
            if (mergeSha !== localBase) {
              let updated = false;
              let lastReason = '';
              for (let attempt = 0; attempt < 3 && !updated; attempt++) {
                const curBase = await revParse(target.repoRoot, localBaseRef);
                if (!curBase) {
                  lastReason = '基线分支被删除';
                  break;
                }
                if (curBase === mergeSha) {
                  updated = true;
                  break;
                }
                if (!(await isAncestor(target.repoRoot, curBase, mergeSha))) {
                  lastReason = `${target.baseBranch} 在交付期间被其它操作推进，无法安全快进`;
                  break;
                }
                const mainBranch = await currentBranch(target.repoRoot);
                const mainDirty = await isDirty(target.repoRoot);
                if (mainBranch === target.baseBranch && !mainDirty) {
                  const ff = await execGit(target.repoRoot, ['merge', '--ff-only', mergeSha], {
                    allowFailure: true,
                    timeoutMs: 120000,
                    env: NO_PROMPT_ENV,
                  }).catch((e) => ({ code: -1, stdout: '', stderr: String((e as Error)?.message || e) }));
                  if (ff.code === 0) {
                    updated = true;
                    break;
                  }
                  lockWarnings.push(
                    `主仓工作树快进失败（${summarizeGitOutput(ff.stderr, ff.stdout) || `退出码 ${ff.code}`}），已改用 update-ref 推进 ${target.baseBranch}`
                  );
                  await abortMergeIfInProgress(target.repoRoot);
                }
                // 主仓不在 base 分支或有未提交改动：不动工作树，用 CAS 推进 ref
                const cas = await execGit(target.repoRoot, ['update-ref', localBaseRef, mergeSha, curBase], {
                  allowFailure: true,
                  timeoutMs: 30000,
                }).catch((e) => ({ code: -1, stdout: '', stderr: String((e as Error)?.message || e) }));
                if (cas.code === 0) {
                  updated = true;
                  break;
                }
                lastReason = summarizeGitOutput(cas.stderr, cas.stdout) || 'update-ref 比较失败';
                // CAS 失败（base 被外部推进）：循环重读 curBase 再试
              }
              if (!updated) {
                fail(`更新基线分支 ${target.baseBranch} 失败：${lastReason || '基线在交付期间被并发修改'}；尚未推送，请重试`);
                outcome.status = 'failed';
                return;
              }
            }

            if (!hasOrigin) {
              const detail = `未配置远端 origin，已仅合并到本地 ${target.baseBranch}（${mergeSha.slice(0, 8)}）`;
              persist(
                { status: 'done', commit: mergeSha, pushedAt: null, error: null },
                { type: 'delivered', title: '自动交付完成', detail, status: 'done' }
              );
              outcome.status = 'done';
              return;
            }

            // 推送需要一个 HEAD 指向 mergeSha 的 worktree：合并用的 integration worktree 可复用；
            // 若是「已合并」（重试/快进）场景则临时建一个 detached worktree。
            if (!intDir) {
              const intRoot = path.join(commonDir, INTEGRATION_DIR);
              try {
                fs.mkdirSync(intRoot, { recursive: true });
              } catch {
                /* worktree add 会再次报错并给出原因 */
              }
              const dir2 = path.join(intRoot, `${taskId.slice(0, 8)}-${uuid().slice(0, 8)}`);
              const add = await execGit(target.repoRoot, ['worktree', 'add', '--detach', dir2, mergeSha], {
                allowFailure: true,
                timeoutMs: 120000,
              }).catch((e) => ({ code: -1, stdout: '', stderr: String((e as Error)?.message || e) }));
              if (add.code !== 0) {
                const brief = summarizeGitOutput(add.stderr, add.stdout) || `退出码 ${add.code}`;
                fail(`推送前创建临时集成工作树失败：${brief}；合并结果已保存在本地 ${target.baseBranch}（${mergeSha.slice(0, 8)}），请重试`);
                outcome.status = 'failed';
                return;
              }
              intDir = dir2;
            }
            persist(
              { status: 'pushing', commit: mergeSha, error: null },
              {
                type: 'info',
                title: `自动交付：推送到 origin/${target.baseBranch}`,
                detail: `正在推送 ${target.baseBranch} 到远端 origin…`,
                status: 'running',
              }
            );
            const pushed = await execGit(intDir, ['push', 'origin', `HEAD:refs/heads/${target.baseBranch}`], {
              allowFailure: true,
              timeoutMs: PUSH_TIMEOUT_MS,
              env: NO_PROMPT_ENV,
            }).catch((e) => ({ code: -1, stdout: '', stderr: String((e as Error)?.message || e) }));
            if (pushed.code !== 0) {
              const detail = summarizeGitOutput(pushed.stderr, pushed.stdout) || `git push 退出码 ${pushed.code}`;
              const cls = classifyPushFailure(pushed.stderr, pushed.stdout);
              const msg = buildPushFailureMessages(
                cls,
                detail,
                `合并结果已保存在本地 ${target.baseBranch}（${mergeSha.slice(0, 8)}）`
              );
              fail(msg.error, msg.eventDetail);
              outcome.status = 'failed';
              return;
            }
            const pushedAt = this.now();
            persist(
              { status: 'done', commit: mergeSha, pushedAt, error: null },
              { type: 'delivered', title: '自动交付完成', detail: `已合并并推送到 origin/${target.baseBranch}（${mergeSha.slice(0, 8)}）`, status: 'done' }
            );
            outcome.status = 'done';
          } finally {
            if (intDir) await removeIntegrationWorktree(target.repoRoot, intDir);
          }
        },
        { timeoutMs: DELIVERY_LOCK_WAIT_MS }
      );
    } catch (e) {
      fail(`自动交付失败：${errText(e)}`);
      outcome.status = 'failed';
    }

    for (const w of lockWarnings) {
      this.safeEmit(taskId, { type: 'info', title: '自动交付提示', detail: w, status: 'info' });
    }

    // 5. 清理（仅 done 后；尽力而为，失败只记 warning 不影响 done）
    if (outcome.status === 'done') {
      try {
        await this.cleanupAfterDelivery(taskId, task, target);
      } catch (e) {
        this.safeEmit(taskId, {
          type: 'info',
          title: '自动交付清理提示',
          detail: `交付已完成，但清理工作树失败：${errText(e)}`,
          status: 'info',
        });
      }
    }
  }

  /** done 后的清理：删除该任务的步骤 worktree/分支 + 任务 worktree 与已合并分支；不删会话与工作区。 */
  private async cleanupAfterDelivery(taskId: string, task: SessionRow, target: DeliveryTarget): Promise<void> {
    const warnings: string[] = [];
    const repoRoot = target.repoRoot;
    if (!dirExists(repoRoot)) return;
    try {
      await withRepoLock(
        repoRoot,
        async () => {
          const taskShort = taskId.slice(0, 8);
          const commonDir = await resolveCommonDir(repoRoot);
          const stepRoot = commonDir ? path.join(commonDir, 'starup-step-worktrees', taskShort) : '';
          const entries = await listWorktreeEntries(repoRoot);
          const stepSessions = this.store
            .listSessionRows()
            .filter((s) => s.parentTaskId === taskId && s.kind === 'step' && !s.worktreeId);
          const dirs = new Map<string, { dir: string; branch: string }>();
          const branches = new Set<string>();
          const recordDir = (dir: string, branch: string): void => {
            const d = String(dir || '').trim();
            if (!d) return;
            const key = normKey(d);
            const b = String(branch || '').trim();
            const prev = dirs.get(key);
            if (!prev) dirs.set(key, { dir: d, branch: b });
            else if (b && !prev.branch) prev.branch = b;
          };
          if (stepRoot) {
            // 仍登记在 git 的步骤 worktree（带分支映射）
            for (const ent of entries) {
              if (isInsideDir(ent.path, stepRoot)) recordDir(ent.path, ent.branch);
            }
            // 目录残留兜底（目录还在但已不在 worktree 列表里）
            try {
              for (const name of fs.readdirSync(stepRoot)) {
                const full = path.join(stepRoot, name);
                if (dirExists(full)) recordDir(full, '');
              }
            } catch {
              /* 目录不存在 */
            }
          }
          for (const s of stepSessions) {
            const dir = String(s.cwd || '').trim();
            const branch = String(s.branch || '').trim();
            if (stepRoot && isInsideDir(dir, stepRoot)) recordDir(dir, branch);
            if (branch.startsWith(`starup-step-${taskShort}-`)) branches.add(branch);
          }
          // 该任务全部 starup-step-<task8>-* 分支（引用兜底）
          const refs = await execGit(repoRoot, ['for-each-ref', '--format=%(refname:short)', `refs/heads/starup-step-${taskShort}-*`], {
            allowFailure: true,
            timeoutMs: 20000,
          }).catch(() => null);
          if (refs && refs.code === 0) {
            for (const line of refs.stdout.split(/\r?\n/)) {
              const b = line.trim();
              if (b) branches.add(b);
            }
          }
          for (const item of dirs.values()) {
            let branch = item.branch;
            if (!branch) {
              const rec = stepSessions.find((s) => normKey(String(s.cwd || '').trim()) === normKey(item.dir));
              if (rec && rec.branch) branch = String(rec.branch);
            }
            if (branch) branches.delete(branch);
            try {
              await cleanupStepWorkspace(repoRoot, { dir: item.dir, branch }, { throwOnError: true });
            } catch (e) {
              warnings.push(`清理步骤工作树失败（${item.dir}）：${errText(e)}`);
            }
          }
          for (const branch of branches) {
            try {
              const del = await execGit(repoRoot, ['branch', '-D', branch], { allowFailure: true, timeoutMs: 30000 });
              if (del.code !== 0) {
                const brief = summarizeGitOutput(del.stderr, del.stdout);
                if (brief) warnings.push(`删除步骤分支失败（${branch}）：${brief}`);
              }
            } catch (e) {
              warnings.push(`删除步骤分支失败（${branch}）：${errText(e)}`);
            }
          }
          if (stepRoot && dirExists(stepRoot)) {
            try {
              if (fs.readdirSync(stepRoot).length === 0) fs.rmdirSync(stepRoot);
            } catch {
              /* ignore */
            }
          }

          // 任务 worktree 与已合并分支（仅 worktree 模式；direct 模式不动用户当前分支）
          if (target.mode === 'worktree' && task.worktreeId) {
            const rec = this.store.getWorktreeRecord(task.worktreeId);
            if (rec) {
              if (rec.removedAt === null) {
                try {
                  await cleanupWorktree(this.store, rec.id, { force: true, deleteBranch: true });
                } catch (e) {
                  warnings.push(`清理任务 worktree 失败：${errText(e)}`);
                }
              }
              // 记录已清理但分支仍残留（之前清理时未删分支）：确认已合并进 base 后删除
              const branchTip = await revParse(repoRoot, `refs/heads/${rec.branch}`);
              if (branchTip && (await isAncestor(repoRoot, rec.branch, `refs/heads/${target.baseBranch}`))) {
                const del = await execGit(repoRoot, ['branch', '-D', rec.branch], { allowFailure: true, timeoutMs: 30000 });
                if (del.code !== 0) {
                  const brief = summarizeGitOutput(del.stderr, del.stdout);
                  if (brief) warnings.push(`删除任务分支失败（${rec.branch}）：${brief}`);
                }
              }
            }
          }
        },
        { timeoutMs: DELIVERY_LOCK_WAIT_MS }
      );
    } catch (e) {
      warnings.push(`清理交付工作树失败：${errText(e)}`);
    }
    for (const w of warnings) {
      this.safeEmit(taskId, { type: 'info', title: '自动交付清理提示', detail: w, status: 'info' });
    }
  }
}
