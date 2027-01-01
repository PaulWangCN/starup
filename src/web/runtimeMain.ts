/**
 * 常驻 runtime 进程入口：可在 node 下直接运行，也可由 Electron 以 ELECTRON_RUN_AS_NODE 方式拉起。
 *
 * 打开数据目录、启动 startWebServer，并维护 <dataDir>/runtimes/instances/<id>.json 实例登记：
 * starting → active（每 2s 刷新心跳）→ draining（收到 drain 或信号）→ stopped。
 * 主密钥只从环境变量 STARUP_MASTER_KEY / STARUP_MASTER_KEY_SOURCE 读取，不落命令行参数。
 */
import * as path from 'path';
import { startWebServer, type RunningWebServer } from './server';
import {
  DEFAULT_RUNTIME_DRAIN_TIMEOUT_MS,
  type RuntimeControl,
  type RuntimeDrainMode,
} from './runtimeControl';
import {
  newRuntimeId,
  removeRuntimeInstance,
  writeRuntimeInstance,
  type RuntimeInstanceState,
} from './runtimeRegistry';

export const RUNTIME_HEARTBEAT_INTERVAL_MS = 2000;

export interface RuntimeCliArgs {
  dataDir: string;
  host: string;
  port: number;
  version: string;
  runtimeId: string;
  distDir?: string;
  desktopToken?: string;
  desktop: boolean;
  masterKey?: string;
  masterKeySource?: 'masterKey' | 'safeStorage';
}

function packageVersion(): string {
  try {
    return String(require('../../package.json').version || '0.0.0');
  } catch {
    return '0.0.0';
  }
}

/** 解析 `--key value`、`--key=value` 与布尔 `--flag` 参数。 */
function parseFlags(argv: string[]): Map<string, string> {
  const flags = new Map<string, string>();
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (typeof arg !== 'string' || !arg.startsWith('--')) continue;
    const eq = arg.indexOf('=');
    if (eq > 0) {
      flags.set(arg.slice(2, eq), arg.slice(eq + 1));
      continue;
    }
    const key = arg.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) {
      flags.set(key, 'true');
      continue;
    }
    flags.set(key, next);
    i += 1;
  }
  return flags;
}

export function parseRuntimeArgs(argv: string[], env: NodeJS.ProcessEnv = process.env): RuntimeCliArgs {
  const flags = parseFlags(argv);
  if (flags.has('master-key') || flags.has('masterKey')) {
    throw new Error('主密钥不得通过命令行参数传入：请使用环境变量 STARUP_MASTER_KEY / STARUP_MASTER_KEY_SOURCE');
  }
  const dataDirRaw = flags.get('data-dir');
  if (!dataDirRaw || dataDirRaw === 'true') throw new Error('缺少必填参数 --data-dir');
  const version = flags.get('version') || packageVersion();
  const portRaw = flags.get('port');
  const port = portRaw === undefined || portRaw === 'true' ? 0 : Number(portRaw);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new RangeError(`无效的端口：${String(portRaw)}`);
  const tokenFlag = flags.get('desktop-token');
  const desktopToken = tokenFlag && tokenFlag !== 'true' ? tokenFlag : env.STARUP_DESKTOP_TOKEN || undefined;
  const desktop = flags.get('desktop') === 'true' || !!desktopToken;
  const masterKey = env.STARUP_MASTER_KEY || undefined;
  const masterKeySource: RuntimeCliArgs['masterKeySource'] = masterKey
    ? env.STARUP_MASTER_KEY_SOURCE === 'safeStorage'
      ? 'safeStorage'
      : 'masterKey'
    : undefined;
  const distDirFlag = flags.get('dist-dir');
  const distDir = distDirFlag && distDirFlag !== 'true' ? path.resolve(distDirFlag) : undefined;
  const args: RuntimeCliArgs = {
    dataDir: path.resolve(dataDirRaw),
    host: flags.get('host') || '127.0.0.1',
    port,
    version,
    runtimeId: flags.get('runtime-id') || newRuntimeId(version),
    desktop,
  };
  if (distDir) args.distDir = distDir;
  if (desktopToken) args.desktopToken = desktopToken;
  if (masterKey) {
    args.masterKey = masterKey;
    if (masterKeySource) args.masterKeySource = masterKeySource;
  }
  return args;
}

export interface StartRuntimeProcessOptions {
  /** 命令行参数（不含 node 与脚本路径）；args 已给出时忽略。 */
  argv?: string[];
  /** 已解析参数（测试可直接传）。 */
  args?: RuntimeCliArgs;
  env?: NodeJS.ProcessEnv;
  /** 上层真实执行面控制（runner 接入后注入）；缺省使用空闲占位。 */
  control?: Partial<RuntimeControl>;
  heartbeatMs?: number;
  /** drain 完成且服务已关闭后回调（CLI 入口用来退出进程）。 */
  onDrained?: () => void;
  log?: (message: string) => void;
}

export interface RuntimeProcessHandle {
  args: RuntimeCliArgs;
  server: RunningWebServer;
  getInstance(): RuntimeInstanceState;
  isDraining(): boolean;
  /** 进入 drain 并等待服务关闭（幂等；路由触发的 drain 复用同一 promise）。 */
  drain(mode?: RuntimeDrainMode, timeoutMs?: number): Promise<void>;
  /** 直接停止（非 drain 路径）：写 stopped 并关闭服务。 */
  stop(): Promise<void>;
}

export async function startRuntimeProcess(options: StartRuntimeProcessOptions = {}): Promise<RuntimeProcessHandle> {
  const log = options.log ?? ((message: string) => console.log(message));
  const args = options.args ?? parseRuntimeArgs(options.argv ?? [], options.env ?? process.env);
  const heartbeatMs =
    options.heartbeatMs && options.heartbeatMs > 0 ? options.heartbeatMs : RUNTIME_HEARTBEAT_INTERVAL_MS;
  const startedAt = Date.now();
  const instance: RuntimeInstanceState = {
    id: args.runtimeId,
    version: args.version,
    pid: process.pid,
    port: args.port,
    url: '',
    state: 'starting',
    startedAt,
    heartbeatAt: startedAt,
    drainMode: null,
    executablePath: process.execPath,
  };
  const persist = (): void => {
    instance.heartbeatAt = Date.now();
    writeRuntimeInstance(args.dataDir, { ...instance });
  };
  try {
    writeRuntimeInstance(args.dataDir, { ...instance });
  } catch (err) {
    log(`[runtime] 写入实例登记失败（继续启动）：${(err as Error)?.message || err}`);
  }

  let server: RunningWebServer | null = null;
  let stopPromise: Promise<void> | null = null;
  let drainPromise: Promise<void> | null = null;
  let heartbeatTimer: NodeJS.Timeout | null = null;
  let drainingMode: RuntimeDrainMode | null = null;
  // 真实执行面控制：startWebServer 起来后从 server.runner.getRuntimeControl() 取（生产路径），
  // 测试可通过 options.control 注入；此前先用注入值占位。没有它 /api/runtime/status 恒报 0、
  // /api/runtime/drain 会直接关服务而不走 runner.beginDrain（排空语义失效）。
  let resolvedControl: Partial<RuntimeControl> | undefined = options.control;

  const onProcessExit = (): void => {
    if (instance.state === 'stopped') return;
    instance.state = 'stopped';
    instance.stoppedAt = Date.now();
    instance.heartbeatAt = instance.stoppedAt;
    try {
      writeRuntimeInstance(args.dataDir, { ...instance });
    } catch {
      /* 退出阶段尽力而为 */
    }
  };
  process.once('exit', onProcessExit);

  const stop = (): Promise<void> => {
    if (stopPromise) return stopPromise;
    stopPromise = (async () => {
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
      process.removeListener('exit', onProcessExit);
      if (server) {
        try {
          await server.close();
        } catch (err) {
          log(`[runtime] 关闭服务失败：${(err as Error)?.message || err}`);
        }
      }
      instance.state = 'stopped';
      instance.stoppedAt = Date.now();
      instance.heartbeatAt = instance.stoppedAt;
      try {
        writeRuntimeInstance(args.dataDir, { ...instance });
      } catch (err) {
        log(`[runtime] 写入停止状态失败：${(err as Error)?.message || err}`);
      }
    })();
    return stopPromise;
  };

  const drain = (mode: RuntimeDrainMode = 'finish-tasks', timeoutMs?: number): Promise<void> => {
    if (drainPromise) return drainPromise;
    drainPromise = (async () => {
      drainingMode = mode;
      instance.state = 'draining';
      instance.drainingAt = Date.now();
      instance.drainMode = mode;
      try {
        persist();
      } catch (err) {
        log(`[runtime] 写入 draining 状态失败：${(err as Error)?.message || err}`);
      }
      const budget = timeoutMs && timeoutMs > 0 ? timeoutMs : DEFAULT_RUNTIME_DRAIN_TIMEOUT_MS;
      const external = resolvedControl;
      if (external && typeof external.beginDrain === 'function') {
        let timer: NodeJS.Timeout | null = null;
        try {
          await Promise.race([
            Promise.resolve()
              .then(() => external.beginDrain!({ mode, timeoutMs: budget }))
              .catch((err) => {
                log(`[runtime] 上层 drain 失败（继续关闭）：${(err as Error)?.message || err}`);
              }),
            new Promise<void>((resolve) => {
              timer = setTimeout(resolve, budget);
              timer.unref?.();
            }),
          ]);
        } finally {
          if (timer) clearTimeout(timer);
        }
      }
      await stop();
      try {
        options.onDrained?.();
      } catch {
        /* ignore */
      }
    })();
    return drainPromise;
  };

  const control: Partial<RuntimeControl> = {
    runtimeId: args.runtimeId,
    version: args.version,
    getStatus: () => {
      try {
        const status = resolvedControl?.getStatus?.();
        if (status) return status;
      } catch {
        /* ignore */
      }
      return { activeRuns: 0, activeTaskIds: [] };
    },
    isDraining: () => {
      if (drainingMode !== null) return true;
      try {
        return !!resolvedControl?.isDraining?.();
      } catch {
        return false;
      }
    },
    beginDrain: (opts) => drain(opts.mode, opts.timeoutMs),
  };

  try {
    server = await startWebServer({
      port: args.port,
      host: args.host,
      dataDir: args.dataDir,
      version: args.version,
      ...(args.distDir ? { distDir: args.distDir } : {}),
      ...(args.desktopToken ? { authToken: args.desktopToken } : {}),
      desktop: args.desktop,
      ...(args.masterKey ? { masterKey: args.masterKey, masterKeySource: args.masterKeySource } : {}),
      runtime: { runtimeId: args.runtimeId, version: args.version, control, startedAt },
    });
  } catch (err) {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    process.removeListener('exit', onProcessExit);
    instance.state = 'stopped';
    instance.stoppedAt = Date.now();
    instance.heartbeatAt = instance.stoppedAt;
    try {
      removeRuntimeInstance(args.dataDir, args.runtimeId);
    } catch {
      /* ignore */
    }
    throw err;
  }

  instance.port = server.port;
  instance.url = server.url;
  // 生产路径：控制面接到真实 WebRunner（status 报真实活跃 run，drain 走 runner.beginDrain 的排空语义）。
  try {
    const runnerControl = (server.runner as any)?.getRuntimeControl?.({
      runtimeId: args.runtimeId,
      version: args.version,
    });
    if (runnerControl && typeof runnerControl.getStatus === 'function') resolvedControl = runnerControl;
  } catch (err) {
    log(`[runtime] 接入 WebRunner 控制面失败（继续用占位控制）：${(err as Error)?.message || err}`);
  }
  instance.state = 'active';
  instance.heartbeatAt = Date.now();
  try {
    writeRuntimeInstance(args.dataDir, { ...instance });
  } catch (err) {
    log(`[runtime] 写入 active 实例登记失败：${(err as Error)?.message || err}`);
  }

  heartbeatTimer = setInterval(() => {
    if (instance.state === 'stopped') return;
    try {
      persist();
    } catch (err) {
      log(`[runtime] 刷新心跳失败：${(err as Error)?.message || err}`);
    }
  }, heartbeatMs);
  heartbeatTimer.unref?.();

  const running = server;
  return {
    args,
    server: running,
    getInstance: () => ({ ...instance }),
    isDraining: () => drainingMode !== null,
    drain,
    stop,
  };
}

/** 进程级 CLI 入口：启动 runtime、注册 SIGTERM/SIGINT（先 drain 再退出）。 */
export async function runRuntimeCli(
  argv: string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env
): Promise<void> {
  let exiting = false;
  const exit = (code: number): void => {
    if (exiting) return;
    exiting = true;
    setImmediate(() => process.exit(code));
  };
  const handle = await startRuntimeProcess({
    argv,
    env,
    onDrained: () => exit(0),
  });
  const onSignal = (signal: string): void => {
    console.log(`[runtime] 收到 ${signal}，进入 drain…`);
    handle
      .drain('finish-tasks')
      .then(() => exit(0))
      .catch(() => exit(1));
  };
  process.on('SIGTERM', () => onSignal('SIGTERM'));
  process.on('SIGINT', () => onSignal('SIGINT'));
  console.log(
    `[runtime] runtime ${handle.args.version}（${handle.args.runtimeId}）已启动：${handle.server.url}（数据目录：${handle.args.dataDir}）`
  );
}

if (require.main === module) {
  runRuntimeCli().catch((err) => {
    console.error('[runtime] 启动失败：', err);
    process.exit(1);
  });
}
