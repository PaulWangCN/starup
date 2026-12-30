/**
 * 仓库级串行锁（进程内）。
 *
 * 多个任务共享同一个 Git 仓库（主仓 + 各任务/步骤 worktree 共享 `.git` 元数据与
 * refs/index），并发的 `git worktree add/remove/prune`、`commit`、`merge`、
 * `update-ref` 会互相踩踏。这里按「仓库 git common dir 的 realpath」建 key，
 * 用进程内 Promise 串行链保证同一仓库的短 Git 操作互斥；不同仓库互不阻塞。
 *
 * 设计约束：
 * - 只包短 Git 元数据操作；LLM 调用、长网络操作不要放进锁里。
 * - 同一异步调用链内可重入（同一 key 嵌套直接执行），避免上层锁调用下层函数
 *   （如交付流程 → cleanupWorktree → removeWorktreeMetadata）自锁。
 * - `fn` 抛错/超时也会释放锁；等待超时抛 `RepoLockTimeoutError`（默认 60s）。
 */
import { spawn } from 'child_process';
import { AsyncLocalStorage } from 'node:async_hooks';
import * as fs from 'fs';
import * as path from 'path';

export const DEFAULT_REPO_LOCK_TIMEOUT_MS = 60_000;

/** 等待仓库锁超时。 */
export class RepoLockTimeoutError extends Error {
  readonly code = 'REPO_LOCK_TIMEOUT';
  readonly key: string;
  readonly timeoutMs: number;
  constructor(key: string, timeoutMs: number) {
    super(`等待仓库锁超时（${timeoutMs}ms）：${key}。可能有其他任务正在执行 Git 操作，请稍后重试`);
    this.name = 'RepoLockTimeoutError';
    this.key = key;
    this.timeoutMs = timeoutMs;
  }
}

export interface RepoLockOptions {
  /** 等待锁的超时毫秒数，默认 60000。 */
  timeoutMs?: number;
}

/** 当前异步调用链已持有的锁 key 集合（用于同 key 重入）。 */
const heldLocks = new AsyncLocalStorage<ReadonlySet<string>>();
/** 每个 key 的串行链尾：一个永不 reject 的 gate Promise。 */
const chains = new Map<string, Promise<void>>();

const KEY_PREFIX = /^(git|dir):/;

/** 判断传入的是否是已解析的锁 key（`git:<commonDir>` / `dir:<dir>`），而非目录路径。 */
export function isRepoLockKey(value: string): boolean {
  return KEY_PREFIX.test(String(value || ''));
}

function normalizeLockPath(p: string): string {
  let s = path.normalize(p).replace(/[\\/]+/g, '/');
  if (s.length > 1) s = s.replace(/\/+$/g, '');
  // Windows 文件系统大小写不敏感：统一小写，避免 `D:\x` 与 `d:/X` 落成两把锁。
  if (process.platform === 'win32') s = s.toLowerCase();
  return s;
}

function safeRealpath(p: string): string {
  const abs = path.resolve(p);
  try {
    return fs.realpathSync.native(abs);
  } catch {
    return abs;
  }
}

function probeGitCommonDir(dir: string, args: string[]): Promise<string> {
  return new Promise((resolve) => {
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const finish = (value: string): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(value);
    };
    let child;
    try {
      child = spawn('git', ['-C', dir, ...args], {
        cwd: dir,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch {
      finish('');
      return;
    }
    let out = '';
    timer = setTimeout(() => {
      try { child.kill(); } catch { /* ignore */ }
      finish('');
    }, 15000);
    timer.unref?.();
    child.stdout.on('data', (d) => { out += String(d); });
    child.stderr.on('data', () => { /* 非 git 目录等错误不关心 */ });
    child.on('error', () => finish(''));
    child.on('close', (code) => {
      if (code === 0) finish(out.trim().split(/\r?\n/)[0] || '');
      else finish('');
    });
  });
}

/**
 * 目录 → 已解析锁 key 的短期缓存（只缓存 `git:` 结果）。
 * 同一仓库的连续操作（创建会话时 lock → addWorktree 内层 lock → cleanup 等）会反复调用
 * `repoLockKeyFor`，每次都 spawn 一次 `rev-parse --git-common-dir`；缓存后同一目录在 TTL 内只解析一次。
 * 非 Git 目录不缓存：它可能在之后被 `git init` 成仓库，退化的 `dir:` key 不能沿用。
 */
const KEY_CACHE_TTL_MS = 30_000;
const KEY_CACHE_MAX = 256;
const keyCache = new Map<string, { key: string; expiresAt: number }>();

/**
 * 解析锁 key：传入目录时用 `git rev-parse --git-common-dir` 取仓库 git common dir
 * 的 realpath（同一仓库的任意 worktree、子目录得到同一把锁）；非 Git 目录退化为
 * 目录 realpath。已解析的 key（`git:` / `dir:` 前缀）原样返回。
 */
export async function repoLockKeyFor(dirOrKey: string): Promise<string> {
  const raw = String(dirOrKey || '').trim();
  if (isRepoLockKey(raw)) return raw;
  const abs = path.resolve(raw || '.');
  const cacheKey = normalizeLockPath(abs);
  const now = Date.now();
  const hit = keyCache.get(cacheKey);
  if (hit && hit.expiresAt > now) return hit.key;
  let common = await probeGitCommonDir(abs, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  if (!common) {
    // 旧版 git 不认 --path-format：回退相对路径，相对 dir 解析。
    const rel = await probeGitCommonDir(abs, ['rev-parse', '--git-common-dir']);
    if (rel) common = path.isAbsolute(rel) ? rel : path.resolve(abs, rel);
  }
  if (common) {
    const key = `git:${normalizeLockPath(safeRealpath(path.resolve(common)))}`;
    if (keyCache.size >= KEY_CACHE_MAX) {
      for (const [k, v] of keyCache) {
        if (v.expiresAt <= now) keyCache.delete(k);
      }
      if (keyCache.size >= KEY_CACHE_MAX) {
        const oldest = keyCache.keys().next().value;
        if (oldest !== undefined) keyCache.delete(oldest);
      }
    }
    keyCache.set(cacheKey, { key, expiresAt: now + KEY_CACHE_TTL_MS });
    return key;
  }
  return `dir:${normalizeLockPath(safeRealpath(abs))}`;
}

/**
 * 在仓库锁内执行 `fn`（同步/异步均可）。
 * 同一 key 串行执行；等待超过 `timeoutMs` 抛 `RepoLockTimeoutError`；`fn` 抛错也释放锁。
 * 同一异步调用链内重复获取同一 key 直接执行（可重入）。
 */
export async function withRepoLock<T>(
  keyOrDir: string,
  fn: () => Promise<T> | T,
  opts: RepoLockOptions = {},
): Promise<T> {
  const key = isRepoLockKey(String(keyOrDir || '').trim()) ? String(keyOrDir).trim() : await repoLockKeyFor(keyOrDir);
  const held = heldLocks.getStore();
  if (held?.has(key)) return await fn();

  const rawTimeout = Number(opts.timeoutMs);
  const timeoutMs = Number.isFinite(rawTimeout) && rawTimeout > 0
    ? Math.floor(rawTimeout)
    : DEFAULT_REPO_LOCK_TIMEOUT_MS;

  const prev = chains.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const tail = prev.then(() => gate);
  chains.set(key, tail);

  // 等待前一个持有者释放；超时后放弃排队并立即释放自己的 gate，保证后续排队者不被卡死。
  let timer: NodeJS.Timeout | undefined;
  const acquired = await new Promise<boolean>((resolve) => {
    let done = false;
    timer = setTimeout(() => {
      if (done) return;
      done = true;
      resolve(false);
    }, timeoutMs);
    timer.unref?.();
    prev.then(() => {
      if (done) return;
      done = true;
      resolve(true);
    });
  });
  if (timer) clearTimeout(timer);

  if (!acquired) {
    release();
    // 下一个排队者拿到锁后，它若成为链尾会自行清理；这里只清理自己留下的链尾。
    void tail.then(() => {
      if (chains.get(key) === tail) chains.delete(key);
    });
    throw new RepoLockTimeoutError(key, timeoutMs);
  }

  try {
    const next = new Set(held ?? []);
    next.add(key);
    return await heldLocks.run(next, async () => await fn());
  } finally {
    release();
    // 若之后已有人排队，chains.get(key) 已不是 tail，由最后一位清理。
    if (chains.get(key) === tail) chains.delete(key);
  }
}

/** 当前调用链是否已持有某个仓库锁（key 为目录或已解析 key）。 */
export async function isRepoLocked(keyOrDir: string): Promise<boolean> {
  const key = isRepoLockKey(keyOrDir) ? keyOrDir : await repoLockKeyFor(keyOrDir);
  return heldLocks.getStore()?.has(key) === true;
}
