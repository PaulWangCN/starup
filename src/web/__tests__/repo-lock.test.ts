import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  DEFAULT_REPO_LOCK_TIMEOUT_MS,
  RepoLockTimeoutError,
  isRepoLocked,
  isRepoLockKey,
  repoLockKeyFor,
  withRepoLock,
} from '../repoLock';

let tmpRoot: string;
const cleanups: Array<() => void> = [];

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_CONFIG_GLOBAL: path.join(tmpRoot, 'empty-gitconfig'), GIT_CONFIG_NOSYSTEM: '1' },
  }).trim();
}

function makeRepo(name: string, withWorktree = false): { repo: string; wt: string } {
  const repo = path.join(tmpRoot, name);
  fs.mkdirSync(repo, { recursive: true });
  git(repo, ['init', '-b', 'master']);
  git(repo, ['config', 'user.name', 'Starup Tester']);
  git(repo, ['config', 'user.email', 'tester@starup.local']);
  git(repo, ['config', 'core.autocrlf', 'false']);
  fs.writeFileSync(path.join(repo, 'README.md'), '# lock fixture\n', 'utf8');
  git(repo, ['add', '-A']);
  git(repo, ['-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'init']);
  const wt = path.join(tmpRoot, `${name}-wt`);
  if (withWorktree) git(repo, ['worktree', 'add', '-q', '-b', 'lock-wt-branch', wt, 'master']);
  return { repo, wt };
}

function deferred<T = void>(): { promise: Promise<T>; resolve: (v: T) => void; reject: (e: unknown) => void } {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

beforeAll(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'starup-repo-lock-'));
  fs.writeFileSync(path.join(tmpRoot, 'empty-gitconfig'), '', 'utf8');
});

afterAll(() => {
  while (cleanups.length) {
    try {
      cleanups.pop()!();
    } catch {
      /* ignore */
    }
  }
  try {
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch {
    /* ignore */
  }
});

describe('repoLockKeyFor / 锁 key 归一', () => {
  test('同一仓库的主仓、子目录、worktree 解析出同一把锁；不同仓库互不相同', async () => {
    const a = makeRepo('repo-a', true);
    const b = makeRepo('repo-b');
    const sub = path.join(a.repo, 'src', 'nested');
    fs.mkdirSync(sub, { recursive: true });

    const keyMain = await repoLockKeyFor(a.repo);
    const keySub = await repoLockKeyFor(sub);
    const keyWt = await repoLockKeyFor(a.wt);
    const keyB = await repoLockKeyFor(b.repo);

    expect(keyMain.startsWith('git:')).toBe(true);
    expect(isRepoLockKey(keyMain)).toBe(true);
    expect(keySub).toBe(keyMain);
    expect(keyWt).toBe(keyMain);
    expect(keyB.startsWith('git:')).toBe(true);
    expect(keyB).not.toBe(keyMain);
    // 已解析的 key 原样返回
    expect(await repoLockKeyFor(keyMain)).toBe(keyMain);
  });

  test('Windows 下大小写与斜杠差异归一到同一把锁', async () => {
    const a = makeRepo('repo-case');
    const key = await repoLockKeyFor(a.repo);
    expect(isRepoLockKey(key)).toBe(true);
    expect(key).not.toContain('\\');
    if (process.platform === 'win32') {
      expect(key).toBe(key.toLowerCase());
      const upper = a.repo.replace(/\//g, '\\').toUpperCase();
      expect(await repoLockKeyFor(upper)).toBe(key);
      const withTrailing = `${a.repo}${path.sep}`;
      expect(await repoLockKeyFor(withTrailing)).toBe(key);
    } else {
      // 大小写敏感文件系统：key 保留真实路径大小写（mkdtemp 后缀可能含大写字母），同一路径重复解析保持稳定
      expect(await repoLockKeyFor(a.repo)).toBe(key);
    }
  });

  test('非 Git 目录退化为目录锁（dir: 前缀），已解析 key 判定正确', async () => {
    const plain = path.join(tmpRoot, 'plain-dir');
    fs.mkdirSync(plain, { recursive: true });
    const key = await repoLockKeyFor(plain);
    expect(key.startsWith('dir:')).toBe(true);
    expect(isRepoLockKey(key)).toBe(true);
    expect(isRepoLockKey(plain)).toBe(false);
    expect(isRepoLockKey('D:\\repo')).toBe(false);
    expect(isRepoLockKey('')).toBe(false);
    expect(DEFAULT_REPO_LOCK_TIMEOUT_MS).toBe(60000);
  });
});

describe('withRepoLock 互斥语义', () => {
  test('同一 key 严格串行：后一个在前一个释放后才开始', async () => {
    const { repo } = makeRepo('repo-serial');
    const events: string[] = [];
    let active = 0;
    let maxActive = 0;
    const firstIn = deferred();
    const order: number[] = [];
    // 用已解析 key 保证三个任务按 1→2→3 顺序排队（目录传参需要异步解析 key，入队顺序不定）
    const key = await repoLockKeyFor(repo);

    const task = (id: number, holdMs: number) =>
      withRepoLock(key, async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        events.push(`start-${id}`);
        if (id === 1) firstIn.resolve();
        await sleep(holdMs);
        events.push(`end-${id}`);
        order.push(id);
        active -= 1;
        return id;
      });

    // 并发发起：三把锁即使同时提交也按串行进入
    const all = Promise.all([task(1, 60), task(2, 20), task(3, 10)]);
    await firstIn.promise;
    expect(await isRepoLocked(repo)).toBe(false); // 外部调用链不算持有
    const results = await all;
    expect(results).toEqual([1, 2, 3]);
    expect(maxActive).toBe(1);
    expect(events).toEqual(['start-1', 'end-1', 'start-2', 'end-2', 'start-3', 'end-3']);
    expect(order).toEqual([1, 2, 3]);
    // 全部释放后锁表清空：再获取立即执行
    expect(await withRepoLock(repo, () => 'again')).toBe('again');
  });

  test('同一仓库不同 worktree 目录走同一把锁', async () => {
    const { repo, wt } = makeRepo('repo-shared', true);
    const events: string[] = [];
    const gate = deferred();
    const started = deferred();
    const keyMain = await repoLockKeyFor(repo);
    const keyWt = await repoLockKeyFor(wt);
    expect(keyWt).toBe(keyMain);
    const p1 = withRepoLock(repo, async () => {
      events.push('main-start');
      started.resolve();
      await gate.promise;
      events.push('main-end');
    });
    await started.promise;
    // 已解析 key 后直接排队，确保此时第二把锁确实在等待
    const p2 = withRepoLock(keyWt, async () => {
      events.push('wt-start');
    });
    await sleep(80);
    expect(events).toEqual(['main-start']);
    gate.resolve();
    await Promise.all([p1, p2]);
    expect(events).toEqual(['main-start', 'main-end', 'wt-start']);
  });

  test('不同仓库互不阻塞（并行执行）', async () => {
    const a = makeRepo('repo-p-a');
    const b = makeRepo('repo-p-b');
    const inA = deferred();
    const inB = deferred();
    const releaseA = deferred();
    let startedA = false;
    let startedB = false;

    const pA = withRepoLock(a.repo, async () => {
      startedA = true;
      inA.resolve();
      await releaseA.promise;
      return 'A';
    });
    const pB = withRepoLock(b.repo, async () => {
      startedB = true;
      inB.resolve();
      return 'B';
    });
    // 两把锁都进入后 A 才被放行：若相互阻塞这里会超时
    await Promise.all([inA.promise, inB.promise]);
    expect(startedA && startedB).toBe(true);
    releaseA.resolve();
    expect(await Promise.all([pA, pB])).toEqual(['A', 'B']);
  });

  test('fn 同步/异步均可；抛错也释放锁', async () => {
    const { repo } = makeRepo('repo-error');
    expect(await withRepoLock(repo, () => 42)).toBe(42);
    await expect(
      withRepoLock(repo, async () => {
        await sleep(10);
        throw new Error('boom');
      })
    ).rejects.toThrow('boom');
    // fn 同步抛错：withRepoLock 返回 rejected Promise 并释放锁
    await expect(
      withRepoLock(repo, () => {
        throw new Error('sync-boom');
      })
    ).rejects.toThrow('sync-boom');
    // 锁已被释放：后续调用正常执行
    expect(await withRepoLock(repo, async () => 'after-error')).toBe('after-error');
  });

  test('等待超时抛 RepoLockTimeoutError，超时者不执行 fn，且不阻塞后续排队者', async () => {
    const { repo } = makeRepo('repo-timeout');
    const holder = deferred();
    const entered = deferred();
    let fn2Called = false;
    const p1 = withRepoLock(repo, async () => {
      entered.resolve();
      await holder.promise;
      return 'held';
    });
    // 确定性等待 p1 真正进入临界区（固定 sleep 在高负载下可能先于 p1 拿到锁而竞态）
    await entered.promise;
    const key = await repoLockKeyFor(repo);

    const timedOut = withRepoLock(
      repo,
      () => {
        fn2Called = true;
        return 'should-not-run';
      },
      { timeoutMs: 60 }
    );
    // 超时期间锁仍被 p1 持有
    await expect(timedOut).rejects.toBeInstanceOf(RepoLockTimeoutError);
    await expect(timedOut).rejects.toMatchObject({ code: 'REPO_LOCK_TIMEOUT', key, timeoutMs: 60 });
    expect(fn2Called).toBe(false);

    // 超时者放弃后，后来者仍能排队并在 p1 释放后执行
    let order3 = false;
    const p3 = withRepoLock(repo, async () => {
      order3 = true;
      return 'third';
    });
    await sleep(20);
    expect(order3).toBe(false);
    holder.resolve();
    expect(await p1).toBe('held');
    expect(await p3).toBe('third');
    expect(order3).toBe(true);
    expect(fn2Called).toBe(false);
  });

  test('同一调用链可重入（嵌套同 key 不自锁），内部抛错正常传播', async () => {
    const { repo } = makeRepo('repo-reenter');
    const events: string[] = [];
    const out = await withRepoLock(repo, async () => {
      events.push('outer-start');
      const inner = await withRepoLock(repo, async () => {
        events.push('inner');
        expect(await isRepoLocked(repo)).toBe(true);
        return 'inner-value';
      });
      events.push('outer-end');
      return inner;
    });
    expect(out).toBe('inner-value');
    expect(events).toEqual(['outer-start', 'inner', 'outer-end']);

    await expect(
      withRepoLock(repo, async () => {
        await withRepoLock(repo, async () => {
          throw new Error('inner-boom');
        });
      })
    ).rejects.toThrow('inner-boom');
    // 外层与内层都释放
    expect(await withRepoLock(repo, () => 'free')).toBe('free');
    expect(await isRepoLocked(repo)).toBe(false);
  });
});
