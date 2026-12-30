/**
 * 按需 git 交付动作：commit（提交到任务分支，保留 worktree/分支）/ merge（合并到基线分支，本地不推送）
 * / push（推送到 origin：已合并推基线，否则推任务分支）。
 *
 * 设计要点：
 * - 验收只标记状态，不在此自动执行任何 git 写入；动作由界面或总控工具按需触发。
 * - 不在主仓工作树里直接 merge：主仓可能停在别的分支、有未提交改动，或是用户正在编辑。
 * - 所有会改 `.git` 元数据 / refs 的片段都在仓库锁（repoLock）内串行。
 * - 进度持久化到 `task_deliveries`，每次状态变化触发 `onChange(taskId)` 与 `emitEvent`。
 * - 合并/推送在未获工作区 git 习惯授权且未带 confirmed 时返回 needsConfirmation（不写状态）。
 * - 不清理任务 worktree / 分支（由工作树管理页兜底）。
 */
import * as fs from 'fs';
import * as path from 'path';
import { v4 as uuid } from 'uuid';
import { WebStore, type TaskDeliveryRow } from './store';
import type { DeliveryAction, DeliveryStatus, SessionRow, TaskDeliveryView, WorktreeRecord } from './types';
import { currentBranch, execGit, fallbackGitIdentityArgs, getRepoRoot, gitText, isAncestor, isDirty, revParse } from './git';
import { withRepoLock } from './repoLock';
import { commitWorkspaceAll, removeWorktreeMetadata } from './workspaces';
import { isLinkedWorktreeDeps, unlinkWorktreeDeps } from './worktreeDeps';
import { buildPushFailureMessages, classifyPushFailure } from './pushFailure';
import { detectGitOperationInProgress } from './gitOpState';
import { resolveGitHabit } from './gitHabit';

/** 事件类型与 TaskEventLog / tasks 路由约定的子集一致；收到后 lead 可记录为 task_events 并广播。 */
export interface DeliveryEvent {
  type: 'info' | 'failure' | 'delivered';
  title: string;
  detail?: string;
  status?: 'running' | 'done' | 'failed' | 'info';
}

/** 保留导出兼容（合并冲突自动处理已下线，仅类型兼容旧引用）。 */
export interface MergeConflictInfo {
  taskId: string;
  baseBranch: string;
  baseTip: string;
  taskBranch: string;
  workDir: string;
  taskTip: string;
  repoRoot: string;
  conflictFiles: string[];
  baseCommits?: Array<{ sha: string; author: string; subject: string }>;
  baseCommitCount?: number;
}

export interface DeliveryDeps {
  store: WebStore;
  /** 进度/结果事件回调（可选）。 */
  emitEvent?: (taskId: string, e: DeliveryEvent) => void;
  /** 状态变更通知（可选）：用于让前端刷新任务视图/广播 `tasks`。 */
  onChange?: (taskId: string) => void;
  /**
   * 合并冲突自动处理回调（可选）：runMerge 检测到冲突且仍有额度时调用。
   * 返回 resolved=true 表示冲突已解决，交付会重试合并；不传时保持原有直接失败行为。
   */
  onMergeConflict?: (info: MergeConflictInfo) => Promise<{ resolved: boolean; error?: string }>;
  /** 合并冲突自动处理次数上限（默认 1 次）。 */
  maxConflictAttempts?: number;
  /** 时间源（测试可注入）。 */
  now?: () => number;
}

export interface DeliveryActionResult {
  started: boolean;
  delivery: TaskDeliveryView | null;
  /** started=false 时的原因（路由层转成 409 提示）；started=true 时为空。 */
  reason?: string;
  /** 需要用户确认（habit 未授权合并/推送且未带 confirmed）。 */
  needsConfirmation?: boolean;
}

/** 兼容保留：动作化后统一返回 DeliveryActionResult。 */
export type DeliveryRetryResult = DeliveryActionResult;

const MAX_ERROR_CHARS = 900;
const DELIVERY_LOCK_WAIT_MS = 240_000;
const FETCH_TIMEOUT_MS = 20_000;
const PUSH_TIMEOUT_MS = 90_000;
const INTEGRATION_DIR = 'starup-integration';
const DELIVERY_ACTIONS: DeliveryAction[] = ['commit', 'merge', 'push'];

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
    action: row.lastAction ?? null,
    commit: row.commit,
    mergeCommit: row.mergeCommit ?? null,
    mergedAt: row.mergedAt ?? null,
    pushedAt: row.pushedAt,
    error: row.error,
    attempts: row.attempts,
    conflictAttempts: row.conflictAttempts ?? 0,
    conflictFiles: Array.isArray(row.conflictFiles) ? row.conflictFiles : [],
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

/** 解析 `git log --format=%h%x09%an%x09%s` 输出为提交摘要列表。 */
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

/** 冲突时基线相对任务分支多出的提交；任何失败降级为空列表 / 0。 */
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
  constructor(public readonly detail: string, public readonly title = '跳过交付动作') {}
}

interface DeliveryTarget {
  mode: 'worktree' | 'direct';
  /** 主仓根目录（锁 key、refs 更新都基于它） */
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

type PersistFn = (patch: Partial<Omit<TaskDeliveryRow, 'taskId'>>, ev?: DeliveryEvent) => void;
type FailFn = (error: string, detail?: string) => void;

function actionLabel(action: DeliveryAction): string {
  return action === 'commit' ? '提交' : action === 'merge' ? '合并' : '推送';
}

function defaultCommitMessage(taskId: string, action: DeliveryAction, custom?: string): string {
  const c = String(custom ?? '').trim().replace(/\s+/g, ' ').slice(0, 400);
  if (c) return c;
  const short = taskId.slice(0, 8);
  return action === 'merge' ? `chore(task): 交付提交 ${short}` : `chore(task): 任务改动 ${short}`;
}

export class DeliveryManager {
  private readonly store: WebStore;
  private readonly emit?: (taskId: string, e: DeliveryEvent) => void;
  private readonly onChange?: (taskId: string) => void;
  private readonly onMergeConflict?: (info: MergeConflictInfo) => Promise<{ resolved: boolean; error?: string }>;
  private readonly maxConflictAttempts: number;
  private readonly now: () => number;
  private readonly running = new Map<string, Promise<void>>();

  constructor(deps: DeliveryDeps) {
    if (!deps || !deps.store) throw new Error('DeliveryManager 需要传入 store');
    this.store = deps.store;
    this.emit = deps.emitEvent;
    this.onChange = deps.onChange;
    this.onMergeConflict = deps.onMergeConflict;
    const rawMax = deps.maxConflictAttempts;
    this.maxConflictAttempts =
      typeof rawMax === 'number' && Number.isFinite(rawMax) && rawMax >= 0 ? Math.floor(rawMax) : 1;
    this.now = deps.now ?? (() => Date.now());
    this.recoverInterrupted();
  }

  /** 服务重启后把上次进程遗留的进行中状态收口为 failed（不自动重跑）。 */
  private recoverInterrupted(): void {
    let rows: TaskDeliveryRow[] = [];
    try {
      rows = this.store.listTaskDeliveries();
    } catch {
      return;
    }
    for (const row of rows) {
      if (
        row.status === 'pending' ||
        row.status === 'committing' ||
        row.status === 'merging' ||
        row.status === 'pushing' ||
        row.status === 'resolving'
      ) {
        try {
          this.store.upsertTaskDelivery({
            ...row,
            status: 'failed',
            error: clipError(`上次 git 交付动作未完成（状态：${row.status}），服务可能已重启；请重新触发交付动作`),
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
   * 触发一个 git 交付动作（commit / merge / push）：
   * - 同任务单飞：进行中时返回 started:false；
   * - merge / push 在工作区 git 习惯未授权且未带 confirmed 时返回 needsConfirmation（不写状态）；
   * - push 在未配置 origin 时返回 started:false；
   * - 成功入队后异步执行，调用方可用 waitForIdle 等待完成。
   */
  async startAction(
    taskId: string,
    action: DeliveryAction,
    opts: { confirmed?: boolean; commitMessage?: string } = {}
  ): Promise<DeliveryActionResult> {
    const id = String(taskId || '').trim();
    const act = (DELIVERY_ACTIONS as string[]).includes(String(action)) ? (action as DeliveryAction) : null;
    if (!id) return { started: false, delivery: null, reason: '任务不存在' };
    const existing = this.store.getTaskDelivery(id);
    const current = toDeliveryView(existing);
    if (!act) return { started: false, delivery: current, reason: `不支持的交付动作：${String(action)}` };
    if (this.running.has(id)) return { started: false, delivery: current, reason: '交付动作正在进行中，请稍候' };
    const task = this.store.getSessionRow(id);
    if (!task || task.kind !== 'task') return { started: false, delivery: current, reason: '任务不存在' };
    let target: DeliveryTarget;
    try {
      target = await this.resolveTarget(task);
    } catch (e) {
      if (e instanceof DeliverySkip) return { started: false, delivery: current, reason: e.detail };
      return { started: false, delivery: current, reason: errText(e) };
    }
    if (act === 'merge' || act === 'push') {
      const habit = await resolveGitHabit(this.store, task.workspaceId, task.workspacePath || target.repoRoot).catch(() => ({
        source: 'none' as const,
        text: '',
        allowsMerge: false,
        allowsPush: false,
      }));
      const allowed = act === 'merge' ? habit.allowsMerge : habit.allowsPush;
      if (!allowed && !opts.confirmed) {
        const label = act === 'merge' ? '合并到基线分支' : '推送到远端';
        const prefix = habit.source === 'none' ? '工作区未约定 git 交付习惯' : '工作区 git 约定未授权该动作';
        return {
          started: false,
          delivery: current,
          needsConfirmation: true,
          reason: `${prefix}：执行「${label}」需先征得用户确认（confirmed: true）`,
        };
      }
    }
    if (act === 'push') {
      const hasOrigin = await hasOriginRemote(target.repoRoot).catch(() => false);
      if (!hasOrigin) return { started: false, delivery: current, reason: '未配置远端 origin，无法推送' };
    }
    const initial = this.begin(id, act, existing);
    this.launch(id, act, opts, initial);
    return { started: true, delivery: toDeliveryView(initial) };
  }

  /** 等待进行中的交付结束（测试/路由/关闭流程用）；不传 taskId 等待全部。 */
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

  /** 写入 pending（attempts+1）并返回初始行。 */
  private begin(taskId: string, action: DeliveryAction, existing: TaskDeliveryRow | null): TaskDeliveryRow {
    const initial: TaskDeliveryRow = {
      taskId,
      status: 'pending',
      lastAction: action,
      commit: existing?.commit ?? null,
      mergeCommit: existing?.mergeCommit ?? null,
      mergedAt: existing?.mergedAt ?? null,
      branch: existing?.branch ?? null,
      baseBranch: existing?.baseBranch ?? null,
      error: null,
      attempts: (existing?.attempts ?? 0) + 1,
      conflictAttempts: 0,
      conflictFiles: [],
      pushedAt: existing?.pushedAt ?? null,
      updatedAt: this.now(),
    };
    this.store.upsertTaskDelivery(initial);
    this.safeChange(taskId);
    return initial;
  }

  /**
   * 验收后自动交付：不阻塞调用方、不抛错。
   * 流水线：commit → 工作区 git 习惯 allowsMerge 时自动 merge（confirmed:false，不绕过授权）；不自动 push。
   * 与 startAction 共用同任务单飞槽位（同步占位），避免并发触发。
   */
  autoDeliverAfterAccept(taskId: string): void {
    const id = String(taskId || '').trim();
    if (!id || this.running.has(id)) return;
    const entry: { promise: Promise<void> } = { promise: Promise.resolve() };
    const run = this.executeAutoDeliver(id).catch((e) => {
      try {
        const msg = clipError(`自动交付异常：${errText(e)}`);
        const cur = this.store.getTaskDelivery(id);
        if (cur) {
          this.store.upsertTaskDelivery({ ...cur, status: 'failed', error: msg, updatedAt: this.now() });
          this.safeChange(id);
        }
        this.safeEmit(id, { type: 'failure', title: '自动交付失败', detail: msg, status: 'failed' });
      } catch {
        /* ignore */
      }
    });
    entry.promise = run.finally(() => {
      if (this.running.get(id) === entry.promise) this.running.delete(id);
    });
    this.running.set(id, entry.promise);
  }

  private async executeAutoDeliver(taskId: string): Promise<void> {
    const task = this.store.getSessionRow(taskId);
    if (!task || task.kind !== 'task') return;
    const commitInitial = this.begin(taskId, 'commit', this.store.getTaskDelivery(taskId));
    await this.executeAction(taskId, 'commit', {}, commitInitial);
    const afterCommit = this.store.getTaskDelivery(taskId);
    if (!afterCommit || afterCommit.status === 'failed') return;
    // 提交期间任务可能被重新打开/取消：只对仍处于已验收的任务继续自动合并/推送。
    const plan = this.store.getTaskPlan(taskId);
    if (!plan || plan.acceptedAt == null) return;
    let allowsMerge = false;
    let allowsPush = false;
    let requiresPush = false;
    try {
      const habit = await resolveGitHabit(this.store, task.workspaceId, task.workspacePath || task.cwd || null);
      allowsMerge = habit.allowsMerge === true;
      allowsPush = habit.allowsPush === true;
      requiresPush = habit.requiresPush === true;
    } catch {
      allowsMerge = false;
      allowsPush = false;
      requiresPush = false;
    }
    if (allowsMerge) {
      const mergeInitial = this.begin(taskId, 'merge', this.store.getTaskDelivery(taskId));
      await this.executeAction(taskId, 'merge', { confirmed: false }, mergeInitial);
    }
    // 约定明确要求推送：合并（或 direct 模式提交）成功后自动 push；未授权推送或无远端时失败会进入待处理。
    if (requiresPush && allowsPush) {
      const planAfter = this.store.getTaskPlan(taskId);
      if (!planAfter || planAfter.acceptedAt == null) return;
      const cur = this.store.getTaskDelivery(taskId);
      const isDirect = task.gitMode !== 'worktree';
      // 本地交付闭环口径与 taskPhase.isDeliveryClosed 保持一致：
      // direct 模式 commit 为 done 或 skipped（工作区本就干净）都算本地闭环；
      // worktree 模式必须已合并（merge 完成并记录 mergedAt/mergeCommit）。
      const localDone = !!cur && (cur.status === 'done' || cur.status === 'skipped');
      const closedLocally =
        localDone && (isDirect || (cur.status === 'done' && (cur.mergedAt != null || !!cur.mergeCommit)));
      if (!closedLocally) return;
      const pushInitial = this.begin(taskId, 'push', cur);
      await this.executeAction(taskId, 'push', { confirmed: false }, pushInitial);
    }
  }

  private launch(taskId: string, action: DeliveryAction, opts: { confirmed?: boolean; commitMessage?: string }, initial: TaskDeliveryRow): void {
    const entry: { promise: Promise<void> } = { promise: Promise.resolve() };
    const run = this.executeAction(taskId, action, opts, initial).catch((e) => {
      this.failUnexpected(taskId, action, initial, e);
    });
    entry.promise = run.finally(() => {
      if (this.running.get(taskId) === entry.promise) this.running.delete(taskId);
    });
    this.running.set(taskId, entry.promise);
  }

  private failUnexpected(taskId: string, action: DeliveryAction, initial: TaskDeliveryRow, e: unknown): void {
    try {
      const cur = this.store.getTaskDelivery(taskId) ?? initial;
      const label = actionLabel(action);
      const msg = clipError(`git 交付异常（${label}）：${errText(e)}`);
      this.store.upsertTaskDelivery({ ...cur, status: 'failed', error: msg, updatedAt: this.now() });
      this.safeChange(taskId);
      this.safeEmit(taskId, { type: 'failure', title: `${label}失败`, detail: msg, status: 'failed' });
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
      if (rec.removedAt !== null) throw new Error('任务 worktree 已清理，无法执行 git 交付动作');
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
    // direct：会话工作区即主仓（或子目录），git 动作直接作用在当前分支
    const workDir = cwd || task.workspacePath;
    if (!workDir || !dirExists(workDir)) throw new Error(`任务工作目录不存在：${workDir || '(空)'}`);
    const repoRoot = await getRepoRoot(workDir);
    if (!repoRoot) throw new DeliverySkip('当前工作区不是 Git 仓库，无法执行 git 交付动作');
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

  private async executeAction(
    taskId: string,
    action: DeliveryAction,
    opts: { confirmed?: boolean; commitMessage?: string },
    initial: TaskDeliveryRow
  ): Promise<void> {
    let row: TaskDeliveryRow = initial;
    const persist: PersistFn = (patch, ev) => {
      row = { ...row, ...patch, taskId, updatedAt: this.now() };
      try {
        this.store.upsertTaskDelivery(row);
      } catch {
        /* 持久化失败不打断交付动作 */
      }
      this.safeChange(taskId);
      if (ev) this.safeEmit(taskId, ev);
    };
    const fail: FailFn = (error, detail) => {
      const msg = clipError(error);
      persist({ status: 'failed', error: msg }, { type: 'failure', title: `${actionLabel(action)}失败`, detail: detail ?? msg, status: 'failed' });
    };
    const task = this.store.getSessionRow(taskId);
    if (!task || task.kind !== 'task') {
      fail('任务不存在或不是看板任务，无法执行交付动作');
      return;
    }
    let target: DeliveryTarget;
    try {
      target = await this.resolveTarget(task);
    } catch (e) {
      if (e instanceof DeliverySkip) {
        persist({ status: 'skipped', error: null }, { type: 'info', title: '跳过交付动作', detail: e.detail, status: 'done' });
        return;
      }
      fail(errText(e));
      return;
    }
    // 主仓正在进行中的人工 git 操作（rebase / merge / cherry-pick / revert / am / bisect）：
    // 安全中止且不改动任何分支或工作区；检测发生在自身创建临时集成 worktree 之前。
    const gitOp = await detectGitOperationInProgress(target.repoRoot).catch(() => null);
    if (gitOp) {
      fail(
        `主仓库当前正处于进行中的 git 操作（${gitOp.label}）：${target.repoRoot}。交付动作已安全中止，未改动任何分支或工作区；请先完成或中止该操作后重试`
      );
      return;
    }
    if (action === 'commit') {
      await this.runCommit(taskId, target, opts, persist, fail);
      return;
    }
    if (action === 'merge') {
      await this.runMerge(taskId, target, opts, persist, fail);
      return;
    }
    await this.runPush(taskId, target, persist, fail);
  }

  /** 提交任务工作区改动到任务分支（保留 worktree 与分支，可逆）。 */
  private async runCommit(
    taskId: string,
    target: DeliveryTarget,
    opts: { commitMessage?: string },
    persist: PersistFn,
    fail: FailFn
  ): Promise<void> {
    persist(
      { status: 'committing', lastAction: 'commit', branch: target.branch, baseBranch: target.baseBranch, error: null },
      { type: 'info', title: '提交任务改动', detail: `正在检查并提交任务工作区（分支 ${target.branch}）的未提交改动…`, status: 'running' }
    );
    const message = defaultCommitMessage(taskId, 'commit', opts.commitMessage);
    let committed = false;
    let tip: string | null = null;
    if (target.mode === 'worktree') {
      if (!target.workDirExists) {
        fail(`任务工作树目录不存在：${target.workDir}，无法提交`);
        return;
      }
      try {
        const res = await commitWorkspaceAll(target.workDir, message);
        committed = res.committed;
        if (res.committed) {
          this.safeEmit(taskId, { type: 'info', title: '已提交任务改动', detail: `${res.shortCommit ?? ''} ${message}`.trim(), status: 'info' });
        }
      } catch (e) {
        fail(`提交任务改动失败：${errText(e)}`);
        return;
      }
      tip = await revParse(target.repoRoot, `refs/heads/${target.branch}`);
      if (!tip) {
        fail(`任务分支 ${target.branch} 不存在，无法提交`);
        return;
      }
    } else {
      // direct：提交前再确认仍在普通分支上（用户可能在执行期间切换分支）
      const cur = await currentBranch(target.repoRoot);
      if (!cur) {
        fail('任务工作区处于分离 HEAD 状态，请先切回分支后重试');
        return;
      }
      if (cur !== target.branch) {
        target.branch = cur;
        target.baseBranch = cur;
        persist({ branch: cur, baseBranch: cur });
      }
      try {
        const res = await commitWorkspaceAll(target.workDir, message);
        committed = res.committed;
        if (res.committed) {
          this.safeEmit(taskId, { type: 'info', title: '已提交工作区改动', detail: `${res.shortCommit ?? ''} ${message}`.trim(), status: 'info' });
        }
      } catch (e) {
        fail(`提交工作区改动失败：${errText(e)}`);
        return;
      }
      tip = await revParse(target.repoRoot, 'HEAD');
      if (!tip) {
        fail('无法读取任务工作区 HEAD，无法提交');
        return;
      }
    }
    if (!committed) {
      persist(
        { status: 'skipped', lastAction: 'commit', commit: tip, branch: target.branch, baseBranch: target.baseBranch, error: null },
        { type: 'info', title: '无需提交', detail: `任务工作区没有未提交改动（分支 ${target.branch} @ ${tip.slice(0, 8)}）`, status: 'done' }
      );
      return;
    }
    persist(
      { status: 'done', lastAction: 'commit', commit: tip, branch: target.branch, baseBranch: target.baseBranch, error: null },
      { type: 'delivered', title: '提交完成', detail: `已提交到任务分支 ${target.branch}（${tip.slice(0, 8)}）：${message}`, status: 'done' }
    );
  }

  /** 把任务分支合并到基线分支（本地，不推送）：先自动提交脏改动，不清理任务 worktree。 */
  private async runMerge(
    taskId: string,
    target: DeliveryTarget,
    opts: { commitMessage?: string },
    persist: PersistFn,
    fail: FailFn
  ): Promise<void> {
    const commitMsg = defaultCommitMessage(taskId, 'merge', opts.commitMessage);
    if (target.mode === 'direct') {
      // direct：当前分支即基线，无独立任务分支可合并；提交未提交改动并记录合并结果（不推送）。
      persist(
        { status: 'committing', lastAction: 'merge', branch: target.branch, baseBranch: target.baseBranch, error: null },
        { type: 'info', title: `合并到当前分支 ${target.branch}`, detail: 'direct 模式：当前分支即基线，正在提交未提交改动…', status: 'running' }
      );
      const cur = await currentBranch(target.repoRoot);
      if (!cur) {
        fail('任务工作区处于分离 HEAD 状态，请先切回分支后重试');
        return;
      }
      if (cur !== target.branch) {
        target.branch = cur;
        target.baseBranch = cur;
        persist({ branch: cur, baseBranch: cur });
      }
      try {
        const res = await commitWorkspaceAll(target.workDir, commitMsg);
        if (res.committed) {
          this.safeEmit(taskId, { type: 'info', title: '已提交工作区改动', detail: `${res.shortCommit ?? ''} ${commitMsg}`.trim(), status: 'info' });
        }
      } catch (e) {
        fail(`提交工作区改动失败：${errText(e)}`);
        return;
      }
      const tip = await revParse(target.repoRoot, 'HEAD');
      if (!tip) {
        fail('无法读取任务工作区 HEAD，无法合并');
        return;
      }
      persist(
        { status: 'done', lastAction: 'merge', commit: tip, mergeCommit: tip, mergedAt: this.now(), branch: target.branch, baseBranch: target.baseBranch, error: null },
        { type: 'delivered', title: '合并完成', detail: `当前分支 ${target.branch} 的改动已提交（${tip.slice(0, 8)}）；未推送远端`, status: 'done' }
      );
      return;
    }

    // worktree：先自动提交脏改动，再在临时集成 worktree 中合并进基线本地分支。
    persist(
      { status: 'committing', lastAction: 'merge', branch: target.branch, baseBranch: target.baseBranch, error: null },
      { type: 'info', title: `合并到 ${target.baseBranch}`, detail: `正在提交任务分支 ${target.branch} 的未提交改动…`, status: 'running' }
    );
    if (target.workDirExists) {
      try {
        const res = await commitWorkspaceAll(target.workDir, commitMsg);
        if (res.committed) {
          this.safeEmit(taskId, { type: 'info', title: '已提交任务改动', detail: `${res.shortCommit ?? ''} ${commitMsg}`.trim(), status: 'info' });
        }
      } catch (e) {
        fail(`提交任务改动失败：${errText(e)}`);
        return;
      }
    } else {
      this.safeEmit(taskId, { type: 'info', title: '交付提示', detail: '任务 worktree 目录已不存在，跳过未提交改动提交，直接使用已有分支提交', status: 'info' });
    }
    let taskTip = await revParse(target.repoRoot, `refs/heads/${target.branch}`);
    if (!taskTip) {
      fail(`任务分支 ${target.branch} 不存在，无法合并`);
      return;
    }
    const lockWarnings: string[] = [];
    for (;;) {
      const outcome = await this.mergeWorktreeAttempt(taskId, target, taskTip, persist, fail, lockWarnings);
      if (outcome.kind !== 'conflict') break;
      const current = this.store.getTaskDelivery(taskId);
      const attempt = (current?.conflictAttempts ?? 0) + 1;
      const conflictFiles = outcome.conflictFiles;
      const head = `合并到 ${target.baseBranch} 发生冲突：${conflictFiles.join('、')}。${outcome.baseNote}`;
      const canAutoResolve = !!this.onMergeConflict && attempt <= this.maxConflictAttempts;
      if (!canAutoResolve) {
        const msg = !this.onMergeConflict
          ? `${head}合并已中止（主仓与 ${target.baseBranch} 未被改动）；请在任务分支解决冲突后重试合并`
          : `${head}已达到自动处理冲突次数上限（${this.maxConflictAttempts} 次）；合并已中止（主仓与 ${target.baseBranch} 未被改动）。请在任务分支解决冲突后重试合并`;
        const clipped = clipError(msg);
        persist(
          {
            status: 'failed',
            lastAction: 'merge',
            commit: taskTip,
            conflictFiles,
            conflictAttempts: attempt,
            error: clipped,
          },
          { type: 'failure', title: '合并冲突自动处理失败', detail: clipped, status: 'failed' }
        );
        break;
      }
      const resolvingMsg = clipError(`${head}正在自动解决冲突（第 ${attempt} 次）。`);
      persist(
        {
          status: 'resolving',
          lastAction: 'merge',
          commit: taskTip,
          conflictFiles,
          conflictAttempts: attempt,
          error: resolvingMsg,
        },
        { type: 'info', title: '合并冲突，正在自动解决', detail: resolvingMsg, status: 'running' }
      );
      let res: { resolved: boolean; error?: string };
      try {
        res = await this.onMergeConflict!(outcome.info);
      } catch (err) {
        res = { resolved: false, error: errText(err) };
      }
      if (!res || !res.resolved) {
        const reason = res?.error ? `：${String(res.error).slice(0, 300)}` : '';
        const msg = clipError(
          `${head}自动处理冲突失败${reason}；合并已中止（主仓与 ${target.baseBranch} 未被改动）。请在任务分支解决冲突后重试合并`
        );
        persist(
          {
            status: 'failed',
            lastAction: 'merge',
            commit: taskTip,
            conflictFiles,
            conflictAttempts: attempt,
            error: msg,
          },
          { type: 'failure', title: '合并冲突自动处理失败', detail: msg, status: 'failed' }
        );
        break;
      }
      this.safeEmit(taskId, {
        type: 'info',
        title: '冲突已自动处理，重试合并',
        detail: `冲突文件：${conflictFiles.join('、')}`,
        status: 'info',
      });
      const nextTip = await revParse(target.repoRoot, `refs/heads/${target.branch}`);
      if (!nextTip) {
        fail(`任务分支 ${target.branch} 不存在，无法合并`);
        break;
      }
      taskTip = nextTip;
    }
    for (const w of lockWarnings) {
      this.safeEmit(taskId, { type: 'info', title: 'git 交付提示', detail: w, status: 'info' });
    }
  }

  /** 在仓库锁内做一次 worktree 合并尝试：done / failed（已持久化失败）/ conflict（返回冲突上下文供上层自动处理）。 */
  private async mergeWorktreeAttempt(
    taskId: string,
    target: DeliveryTarget,
    taskTip: string,
    persist: PersistFn,
    fail: FailFn,
    lockWarnings: string[]
  ): Promise<
    | { kind: 'done' }
    | { kind: 'failed' }
    | { kind: 'conflict'; conflictFiles: string[]; baseNote: string; info: MergeConflictInfo }
  > {
    let outcome:
      | { kind: 'done' }
      | { kind: 'failed' }
      | { kind: 'conflict'; conflictFiles: string[]; baseNote: string; info: MergeConflictInfo } = {
      kind: 'failed',
    };
    try {
      await withRepoLock(
        target.repoRoot,
        async () => {
          const commonDir = (await resolveCommonDir(target.repoRoot)) || target.commonDir;
          const localBaseRef = `refs/heads/${target.baseBranch}`;
          const remoteBaseRef = `refs/remotes/origin/${target.baseBranch}`;
          const hasOrigin = await hasOriginRemote(target.repoRoot);
          const localBase = await revParse(target.repoRoot, localBaseRef);
          if (!localBase) {
            fail(`基线分支 ${target.baseBranch} 不存在，无法合并`);
            outcome = { kind: 'failed' };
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
          const alreadyMerged = await isAncestor(target.repoRoot, taskTip, baseTip);
          if (alreadyMerged) {
            if (baseTip !== localBase) {
              const adv = await execGit(target.repoRoot, ['update-ref', localBaseRef, baseTip, localBase], { allowFailure: true, timeoutMs: 30000 }).catch(() => null);
              if (!adv || adv.code !== 0) lockWarnings.push(`更新本地基线 ${target.baseBranch} 到 ${baseTip.slice(0, 8)} 失败（可能被并发推进）`);
            }
            const curRow = this.store.getTaskDelivery(taskId);
            persist(
              {
                status: 'done',
                lastAction: 'merge',
                commit: taskTip,
                mergeCommit: baseTip,
                mergedAt: curRow?.mergedAt ?? this.now(),
                branch: target.branch,
                baseBranch: target.baseBranch,
                error: null,
              },
              { type: 'delivered', title: '合并完成', detail: `任务分支 ${target.branch} 已包含在 ${target.baseBranch} 中（${baseTip.slice(0, 8)}），无需重复合并`, status: 'done' }
            );
            outcome = { kind: 'done' };
            return;
          }

          let intDir = '';
          try {
            persist(
              { status: 'merging', lastAction: 'merge', commit: taskTip, error: null },
              {
                type: 'info',
                title: `合并到 ${target.baseBranch}`,
                detail: `正在临时工作树中把 ${target.branch} 合并到 ${target.baseBranch}…`,
                status: 'running',
              }
            );
            const intRoot = path.join(commonDir, INTEGRATION_DIR);
            try {
              fs.mkdirSync(intRoot, { recursive: true });
            } catch (e) {
              fail(`创建临时集成目录失败：${errText(e)}`);
              outcome = { kind: 'failed' };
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
              outcome = { kind: 'failed' };
              return;
            }
            const mergeMsg = `chore(task): 合并交付 ${taskId.slice(0, 8)}（${target.branch} → ${target.baseBranch}）`;
            const identity = await fallbackGitIdentityArgs(intDir);
            const merged = await execGit(intDir, [...identity, 'merge', '--no-ff', '--no-edit', '-m', mergeMsg, taskTip], {
              allowFailure: true,
              timeoutMs: 180000,
              env: NO_PROMPT_ENV,
            }).catch((e) => ({ code: -1, stdout: '', stderr: String((e as Error)?.message || e) }));
            if (merged.code !== 0) {
              const conflictFiles = await conflictFilesOf(intDir);
              const baseAhead =
                conflictFiles.length > 0
                  ? await baseCommitsAheadOf(intDir, baseTip, taskTip)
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
                outcome = {
                  kind: 'conflict',
                  conflictFiles,
                  baseNote,
                  info: {
                    taskId,
                    baseBranch: target.baseBranch,
                    baseTip,
                    taskBranch: target.branch,
                    workDir: target.workDir,
                    taskTip,
                    repoRoot: target.repoRoot,
                    conflictFiles,
                    baseCommits: baseAhead.commits,
                    baseCommitCount: baseAhead.count,
                  },
                };
              } else {
                const brief = summarizeGitOutput(merged.stderr, merged.stdout) || `git merge 退出码 ${merged.code}`;
                fail(`合并到 ${target.baseBranch} 失败：${brief}。合并已中止（主仓与 ${target.baseBranch} 未被改动）`);
                outcome = { kind: 'failed' };
              }
              return;
            }
            const mergeSha = await revParse(intDir, 'HEAD');
            if (!mergeSha) {
              fail('合并完成但无法读取合并提交，已中止');
              outcome = { kind: 'failed' };
              return;
            }
            // 更新本地 base 分支（主仓干净且在 base 时 ff-only，否则 update-ref CAS 推进）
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
                  lastReason = `${target.baseBranch} 在合并期间被其它操作推进，无法安全快进`;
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
                const cas = await execGit(target.repoRoot, ['update-ref', localBaseRef, mergeSha, curBase], {
                  allowFailure: true,
                  timeoutMs: 30000,
                }).catch((e) => ({ code: -1, stdout: '', stderr: String((e as Error)?.message || e) }));
                if (cas.code === 0) {
                  updated = true;
                  break;
                }
                lastReason = summarizeGitOutput(cas.stderr, cas.stdout) || 'update-ref 比较失败';
              }
              if (!updated) {
                fail(`更新基线分支 ${target.baseBranch} 失败：${lastReason || '基线在合并期间被并发修改'}；尚未推送，请重试合并`);
                outcome = { kind: 'failed' };
                return;
              }
            }
            persist(
              {
                status: 'done',
                lastAction: 'merge',
                commit: taskTip,
                mergeCommit: mergeSha,
                mergedAt: this.now(),
                branch: target.branch,
                baseBranch: target.baseBranch,
                error: null,
              },
              {
                type: 'delivered',
                title: '合并完成',
                detail: `已把 ${target.branch} 合并到本地 ${target.baseBranch}（${mergeSha.slice(0, 8)}）；未推送远端，需要时再执行推送`,
                status: 'done',
              }
            );
            outcome = { kind: 'done' };
          } finally {
            if (intDir) await removeIntegrationWorktree(target.repoRoot, intDir);
          }
        },
        { timeoutMs: DELIVERY_LOCK_WAIT_MS }
      );
    } catch (e) {
      fail(`合并到 ${target.baseBranch} 失败：${errText(e)}`);
      outcome = { kind: 'failed' };
    }
    return outcome;
  }

  /** 推送到 origin：任务分支已合并进基线则推送基线分支，否则推送任务分支。 */
  private async runPush(taskId: string, target: DeliveryTarget, persist: PersistFn, fail: FailFn): Promise<void> {
    const lockWarnings: string[] = [];
    const pushOpts = { allowFailure: true, timeoutMs: PUSH_TIMEOUT_MS, env: NO_PROMPT_ENV };
    try {
      await withRepoLock(
        target.repoRoot,
        async () => {
          if (target.mode === 'direct') {
            const cur = await currentBranch(target.repoRoot);
            if (!cur) {
              fail('任务工作区处于分离 HEAD 状态，请先切回分支后重试');
              return;
            }
            if (cur !== target.branch) {
              target.branch = cur;
              target.baseBranch = cur;
              persist({ branch: cur, baseBranch: cur });
            }
            const branch = target.branch;
            const taskTip = await revParse(target.repoRoot, 'HEAD');
            if (!taskTip) {
              fail('无法读取任务工作区 HEAD，无法推送');
              return;
            }
            if (!(await hasOriginRemote(target.repoRoot))) {
              fail('未配置远端 origin，无法推送');
              return;
            }
            const fetched = await execGit(target.repoRoot, ['fetch', '--no-tags', 'origin', branch], {
              allowFailure: true,
              timeoutMs: FETCH_TIMEOUT_MS,
              env: NO_PROMPT_ENV,
            }).catch(() => null);
            if (!fetched || fetched.code !== 0) lockWarnings.push('fetch origin 失败，已使用本地远端引用继续');
            const remoteTip = await revParse(target.repoRoot, `refs/remotes/origin/${branch}`);
            if (remoteTip && !(await isAncestor(target.repoRoot, remoteTip, taskTip))) {
              fail(`本地分支 ${branch} 与远端 origin/${branch} 分叉，无法推送；请先同步远端后重试`);
              return;
            }
            if (remoteTip && remoteTip === taskTip) {
              const curRow = this.store.getTaskDelivery(taskId);
              persist(
                { status: 'done', lastAction: 'push', commit: taskTip, pushedAt: curRow?.pushedAt ?? this.now(), error: null },
                { type: 'delivered', title: '推送完成', detail: `远端 origin/${branch} 已包含提交 ${taskTip.slice(0, 8)}，无需重复推送`, status: 'done' }
              );
              return;
            }
            persist(
              { status: 'pushing', lastAction: 'push', commit: taskTip, branch, baseBranch: branch, error: null },
              { type: 'info', title: `推送到 origin/${branch}`, detail: `正在推送分支 ${branch} 到远端 origin…`, status: 'running' }
            );
            const pushed = await execGit(target.repoRoot, ['push', 'origin', `${taskTip}:refs/heads/${branch}`], pushOpts).catch((e) => ({
              code: -1,
              stdout: '',
              stderr: String((e as Error)?.message || e),
            }));
            if (pushed.code !== 0) {
              const detail = summarizeGitOutput(pushed.stderr, pushed.stdout) || `git push 退出码 ${pushed.code}`;
              const cls = classifyPushFailure(pushed.stderr, pushed.stdout);
              const msg = buildPushFailureMessages(cls, detail, `提交已保存在本地分支 ${branch}（${taskTip.slice(0, 8)}）`, { direct: true });
              fail(msg.error, msg.eventDetail);
              return;
            }
            persist(
              { status: 'done', lastAction: 'push', commit: taskTip, pushedAt: this.now(), error: null },
              { type: 'delivered', title: '推送完成', detail: `已推送分支 ${branch} 到 origin（${taskTip.slice(0, 8)}）`, status: 'done' }
            );
            return;
          }

          // worktree：已合并进基线则推送基线分支，否则推送任务分支
          const taskTip = await revParse(target.repoRoot, `refs/heads/${target.branch}`);
          if (!taskTip) {
            fail(`任务分支 ${target.branch} 不存在，无法推送`);
            return;
          }
          if (!(await hasOriginRemote(target.repoRoot))) {
            fail('未配置远端 origin，无法推送');
            return;
          }
          const localBase = await revParse(target.repoRoot, `refs/heads/${target.baseBranch}`);
          const merged = localBase ? await isAncestor(target.repoRoot, taskTip, localBase) : false;
          const pushBranch = merged ? target.baseBranch : target.branch;
          const pushSha = merged ? (localBase as string) : taskTip;
          persist(
            { status: 'pushing', lastAction: 'push', commit: taskTip, branch: target.branch, baseBranch: target.baseBranch, error: null },
            {
              type: 'info',
              title: `推送到 origin/${pushBranch}`,
              detail: merged
                ? `任务分支 ${target.branch} 已合并到 ${target.baseBranch}，正在推送基线分支 ${target.baseBranch} 到 origin…`
                : `正在推送任务分支 ${target.branch} 到 origin…`,
              status: 'running',
            }
          );
          const pushed = await execGit(target.repoRoot, ['push', 'origin', `${pushSha}:refs/heads/${pushBranch}`], pushOpts).catch((e) => ({
            code: -1,
            stdout: '',
            stderr: String((e as Error)?.message || e),
          }));
          if (pushed.code !== 0) {
            const detail = summarizeGitOutput(pushed.stderr, pushed.stdout) || `git push 退出码 ${pushed.code}`;
            const cls = classifyPushFailure(pushed.stderr, pushed.stdout);
            const keep = merged
              ? `合并结果已保存在本地 ${target.baseBranch}（${pushSha.slice(0, 8)}）`
              : `提交已保存在本地分支 ${target.branch}（${pushSha.slice(0, 8)}）`;
            const msg = buildPushFailureMessages(cls, detail, keep);
            fail(msg.error, msg.eventDetail);
            return;
          }
          persist(
            {
              status: 'done',
              lastAction: 'push',
              commit: taskTip,
              ...(merged ? { mergeCommit: localBase } : {}),
              pushedAt: this.now(),
              error: null,
            },
            {
              type: 'delivered',
              title: '推送完成',
              detail: merged
                ? `已推送基线分支 ${target.baseBranch} 到 origin（${pushSha.slice(0, 8)}）`
                : `已推送任务分支 ${target.branch} 到 origin（${pushSha.slice(0, 8)}）`,
              status: 'done',
            }
          );
        },
        { timeoutMs: DELIVERY_LOCK_WAIT_MS }
      );
    } catch (e) {
      fail(`推送失败：${errText(e)}`);
    }
    for (const w of lockWarnings) {
      this.safeEmit(taskId, { type: 'info', title: 'git 交付提示', detail: w, status: 'info' });
    }
  }
}
