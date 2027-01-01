/**
 * 宿主侧 runtime 编排（Electron 主进程 / CLI 共用；纯 Node，不依赖 electron，可单测）。
 *
 * ensureRuntime()：
 *  1. 读 liveInstances：存在同版本 active 实例 → 复用其 url（reused: true）。
 *  2. 否则确保版本化 bundle 就绪，spawn runtime 进程（由注入的 launch 完成），
 *     轮询实例登记直到 active（默认 20s 超时；失败清理子进程并报错）。
 *  3. 存在旧版本 live 实例 → 向它们 POST /api/runtime/drain {mode:'finish-tasks'}
 *     （带桌面令牌头；失败只记日志不阻断，旧实例跑完手上任务后自行退出）。
 */
import { spawn, type ChildProcess } from 'child_process';
import * as path from 'path';
import {
  isRuntimeBundleReady,
  materializeRuntimeBundle,
  runtimeVersionDir,
  type RuntimeBundleFs,
} from './runtimeBundle';
import {
  liveInstances,
  newRuntimeId,
  readRuntimeInstance,
  type LiveInstanceOptions,
  type RuntimeInstanceState,
} from './runtimeRegistry';
import type { RuntimeDrainMode } from './runtimeControl';

export const DEFAULT_RUNTIME_START_TIMEOUT_MS = 20_000;
export const DEFAULT_RUNTIME_POLL_INTERVAL_MS = 100;
const DRAIN_REQUEST_TIMEOUT_MS = 5_000;

export interface RuntimeLaunchSpec {
  command: string;
  args: string[];
  env?: NodeJS.ProcessEnv;
  cwd?: string;
}

export interface ChildLike {
  pid?: number;
  exitCode?: number | null;
  /** ChildProcess.kill 只接受 Signals; 替身可接受任意字符串。 */
  kill?: (signal?: any) => unknown;
}

/** 返回真实子进程、RuntimeLaunchSpec（由 host 执行 spawn）或只带 kill 的替身。 */
export type RuntimeLauncher = (
  bundleDir: string,
  args: string[]
) => ChildProcess | RuntimeLaunchSpec | ChildLike | undefined;

export type RuntimeFetch = (
  url: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string; signal?: any }
) => Promise<{ ok: boolean; status: number }>;

export interface RuntimeHostOptions {
  dataDir: string;
  version: string;
  /** 安装包根目录（含 dist/、web/dist/、package.json）；已就绪的版本快照可省略。 */
  sourceRoot?: string;
  launch: RuntimeLauncher;
  /** 注入 fetch（缺省 globalThis.fetch）。 */
  fetch?: RuntimeFetch;
  /** 桌面端本机令牌；缺省读环境变量 STARUP_DESKTOP_TOKEN。 */
  desktopToken?: string;
  host?: string;
  port?: number;
  startTimeoutMs?: number;
  pollIntervalMs?: number;
  /** drain 旧实例的模式，默认 finish-tasks。 */
  drainMode?: RuntimeDrainMode;
  /** 注入给 materializeRuntimeBundle 的 fs。 */
  bundleFs?: RuntimeBundleFs;
  staleMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  log?: (message: string) => void;
}

export interface EnsureRuntimeResult {
  runtimeId: string;
  version: string;
  url: string;
  port: number;
  instance: RuntimeInstanceState;
  /** true 表示复用了已存在的同版本 live 实例。 */
  reused: boolean;
  /** 本次新拉起的子进程（复用已有实例时没有）。 */
  child?: ChildLike;
  /** 已发出 drain 的旧版本实例 id。 */
  drained: string[];
}

export interface DrainAttempt {
  runtimeId: string;
  version: string;
  url: string;
  ok: boolean;
  status?: number;
  error?: string;
}

function defaultLog(message: string): void {
  console.warn(message);
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

/** 默认 node 启动规格：用当前可执行文件（Electron 下可设 ELECTRON_RUN_AS_NODE=1）跑 runtimeMain。 */
export function nodeRuntimeLaunchSpec(
  bundleDir: string,
  args: string[],
  env: NodeJS.ProcessEnv = process.env,
  execPath: string = process.execPath
): RuntimeLaunchSpec {
  return {
    command: execPath,
    args: [path.join(bundleDir, 'dist', 'web', 'runtimeMain.js'), ...args],
    env,
    cwd: bundleDir,
  };
}

export class RuntimeHost {
  private readonly opts: RuntimeHostOptions;
  private readonly fetchImpl: RuntimeFetch;
  private readonly log: (message: string) => void;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private readonly desktopToken?: string;

  constructor(options: RuntimeHostOptions) {
    this.opts = options;
    const globalFetch = (globalThis as any).fetch as RuntimeFetch | undefined;
    const fetchImpl = options.fetch ?? globalFetch;
    if (!fetchImpl) throw new Error('RuntimeHost 缺少 fetch 实现（请注入 fetch 或使用 Node >= 18）');
    this.fetchImpl = fetchImpl;
    this.log = options.log ?? defaultLog;
    this.sleep = options.sleep ?? defaultSleep;
    this.now = options.now ?? Date.now;
    this.desktopToken = options.desktopToken ?? process.env.STARUP_DESKTOP_TOKEN ?? undefined;
  }

  private liveOpts(): LiveInstanceOptions {
    return this.opts.staleMs !== undefined ? { now: this.now(), staleMs: this.opts.staleMs } : { now: this.now() };
  }

  /** 当前存活实例列表。 */
  listLive(): RuntimeInstanceState[] {
    return liveInstances(this.opts.dataDir, this.liveOpts());
  }

  private runtimeArgs(runtimeId: string): string[] {
    const args = [
      '--data-dir',
      this.opts.dataDir,
      '--host',
      this.opts.host || '127.0.0.1',
      '--port',
      String(this.opts.port ?? 0),
      '--version',
      this.opts.version,
      '--runtime-id',
      runtimeId,
    ];
    return args;
  }

  private ensureBundleDir(): string {
    const { dataDir, version, bundleFs } = this.opts;
    if (this.opts.sourceRoot) {
      return materializeRuntimeBundle({
        dataDir,
        version,
        sourceRoot: this.opts.sourceRoot,
        ...(bundleFs ? { fs: bundleFs } : {}),
      }).dir;
    }
    if (isRuntimeBundleReady(dataDir, version, bundleFs)) return runtimeVersionDir(dataDir, version);
    throw new Error(`缺少 runtime 版本快照：${version}（需要 sourceRoot 或预先 materialize）`);
  }

  private startChild(bundleDir: string, args: string[], env: NodeJS.ProcessEnv): ChildLike | undefined {
    const launched = this.opts.launch(bundleDir, args);
    if (!launched) return undefined;
    const spec = launched as RuntimeLaunchSpec;
    if (typeof spec.command === 'string' && Array.isArray(spec.args)) {
      const child = spawn(spec.command, spec.args, {
        env: spec.env ?? env,
        cwd: spec.cwd ?? bundleDir,
        stdio: 'ignore',
        windowsHide: true,
      });
      child.unref?.();
      return child;
    }
    return launched as ChildLike;
  }

  private async waitForActive(runtimeId: string, child: ChildLike | undefined): Promise<RuntimeInstanceState> {
    const timeoutMs = this.opts.startTimeoutMs ?? DEFAULT_RUNTIME_START_TIMEOUT_MS;
    const pollMs = this.opts.pollIntervalMs ?? DEFAULT_RUNTIME_POLL_INTERVAL_MS;
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const inst = readRuntimeInstance(this.opts.dataDir, runtimeId);
      if (inst && inst.state === 'active' && inst.url) return inst;
      const exitCode = child?.exitCode;
      if (exitCode !== undefined && exitCode !== null) {
        throw new Error(`runtime ${this.opts.version} 启动后提前退出（exitCode=${exitCode}, runtimeId=${runtimeId}）`);
      }
      if (Date.now() >= deadline) {
        throw new Error(`runtime ${this.opts.version} 在 ${timeoutMs}ms 内未进入 active（runtimeId=${runtimeId}）`);
      }
      await this.sleep(pollMs);
    }
  }

  private async postDrain(inst: RuntimeInstanceState, mode: RuntimeDrainMode): Promise<DrainAttempt> {
    const url = `${String(inst.url).replace(/\/+$/, '')}/api/runtime/drain`;
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (this.desktopToken) headers['x-starup-desktop-token'] = this.desktopToken;
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = controller
      ? setTimeout(() => {
          try {
            controller.abort();
          } catch {
            /* ignore */
          }
        }, DRAIN_REQUEST_TIMEOUT_MS)
      : null;
    (timer as any)?.unref?.();
    try {
      const res = await this.fetchImpl(url, {
        method: 'POST',
        headers,
        body: JSON.stringify({ mode }),
        ...(controller ? { signal: controller.signal } : {}),
      });
      if (!res || !res.ok) {
        return { runtimeId: inst.id, version: inst.version, url: inst.url, ok: false, status: res?.status, error: `HTTP ${res?.status ?? 'unknown'}` };
      }
      return { runtimeId: inst.id, version: inst.version, url: inst.url, ok: true, status: res.status };
    } catch (err) {
      return { runtimeId: inst.id, version: inst.version, url: inst.url, ok: false, error: (err as Error)?.message || String(err) };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /** 向所有旧版本 live 实例发 drain；失败只记日志不阻断。 */
  private async drainInstances(instances: RuntimeInstanceState[], mode: RuntimeDrainMode): Promise<string[]> {
    const drained: string[] = [];
    for (const inst of instances) {
      if (!inst.url) continue;
      const attempt = await this.postDrain(inst, mode);
      if (attempt.ok) {
        drained.push(inst.id);
      } else {
        this.log(`[runtime-host] 向旧 runtime ${inst.id}（${inst.version}）发送 drain 失败：${attempt.error}`);
      }
    }
    return drained;
  }

  async ensureRuntime(): Promise<EnsureRuntimeResult> {
    const { dataDir, version } = this.opts;
    const live = this.listLive();
    const same = live.find((inst) => inst.version === version && inst.state === 'active' && !!inst.url);
    if (same) {
      const stale = live.filter((inst) => inst.id !== same.id && inst.version !== version && inst.state !== 'draining');
      const drained = await this.drainInstances(stale, this.opts.drainMode ?? 'finish-tasks');
      return {
        runtimeId: same.id,
        version: same.version,
        url: same.url,
        port: same.port,
        instance: same,
        reused: true,
        drained,
      };
    }

    const bundleDir = this.ensureBundleDir();
    const runtimeId = newRuntimeId(version);
    const args = this.runtimeArgs(runtimeId);
    const child = this.startChild(bundleDir, args, process.env);
    let instance: RuntimeInstanceState;
    try {
      instance = await this.waitForActive(runtimeId, child);
    } catch (err) {
      try {
        child?.kill?.();
      } catch {
        /* 清理失败不掩盖原始错误 */
      }
      throw err;
    }
    const stale = live.filter((inst) => inst.id !== runtimeId && inst.version !== version && inst.state !== 'draining');
    const drained = await this.drainInstances(stale, this.opts.drainMode ?? 'finish-tasks');
    return {
      runtimeId,
      version,
      url: instance.url,
      port: instance.port,
      instance,
      reused: false,
      ...(child ? { child } : {}),
      drained,
    };
  }

  /** 向全部 live 实例（或按 predicate 过滤）发 drain。 */
  async drainAll(mode: RuntimeDrainMode = 'finish-tasks', filter?: (inst: RuntimeInstanceState) => boolean): Promise<DrainAttempt[]> {
    const targets = this.listLive().filter((inst) => (filter ? filter(inst) : true));
    const results: DrainAttempt[] = [];
    for (const inst of targets) {
      if (!inst.url) continue;
      const attempt = await this.postDrain(inst, mode);
      if (!attempt.ok) {
        this.log(`[runtime-host] 向 runtime ${inst.id}（${inst.version}）发送 drain 失败：${attempt.error}`);
      }
      results.push(attempt);
    }
    return results;
  }
}
