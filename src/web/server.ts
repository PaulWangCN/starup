/**
 * 可嵌入的 StarUp Web 服务：命令行（src/web/cli.ts）与桌面端（desktop/main.ts）共用。
 * 与旧 cli.ts 的 main() 不同，这里不注册信号处理、不调用 process.exit，由调用方决定生命周期。
 */
import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';
import { monitorEventLoopDelay } from 'perf_hooks';
import type { AddressInfo } from 'net';
import { WebStore } from './store';
import { McpManager } from './mcp';
import { WebRunner } from './runner';
import { createWebApp } from './app';
import type { RuntimeControl } from './runtimeControl';
import type { RuntimeRouteDeps } from './runtimeRoutes';

export interface StartWebServerOptions {
  port?: number;
  host?: string;
  dataDir: string;
  version?: string;
  /** 前端静态资源目录；缺省为已编译的 web/dist。 */
  distDir?: string;
  /** 仅 API（测试或嵌入场景）。 */
  apiOnly?: boolean;
  /** 桌面端本机令牌；设置后所有请求都必须携带 X-StarUp-Desktop-Token。 */
  authToken?: string;
  /** 桌面端模式：启用首次启动引导状态。 */
  desktop?: boolean;
  /**
   * 静态加密主密钥（32 字节的 hex/base64）。桌面端由 Electron safeStorage 解出后传入；
   * 不传则使用数据目录下的 .secret.key（首次自动生成）。
   */
  masterKey?: string;
  /** 主密钥来源标记：桌面端 safeStorage 解出时传 'safeStorage'（状态接口原样展示）。 */
  masterKeySource?: 'masterKey' | 'safeStorage';
  /** 来源守卫：追加允许的 Host（数组或逗号分隔字符串；合并 STARUP_ALLOWED_HOSTS）。 */
  allowedHosts?: readonly string[] | string;
  /** 来源守卫：追加允许的 Origin（数组或逗号分隔字符串；合并 STARUP_ALLOWED_ORIGINS）。 */
  allowedOrigins?: readonly string[] | string;
  /**
   * 运行时进程化：传入后暴露 /api/runtime/status 与 /api/runtime/drain 控制接口。
   * control 缺省时尝试从 runner 读取（getRuntimeControl()），再缺省用空闲占位实现。
   */
  runtime?: RuntimeRouteDeps;
}

export interface RunningWebServer {
  server: http.Server;
  app: any;
  host: string;
  /** 实际监听端口（port=0 时由系统分配）。 */
  port: number;
  /** 实际可访问地址，例如 http://127.0.0.1:53421。 */
  url: string;
  dataDir: string;
  store: WebStore;
  mcp: McpManager;
  runner: WebRunner;
  /** 运行时实例 id（仅传入 runtime 选项时存在）。 */
  runtimeId?: string;
  /** 幂等：关闭 SSE、HTTP 连接、后台运行器、MCP 与数据库；不退出进程。 */
  close: () => Promise<void>;
}

function packageVersion(): string {
  try {
    return String(require('../../package.json').version || '0.0.0');
  } catch {
    return '0.0.0';
  }
}

function formatHostForUrl(host: string): string {
  if (host.includes(':') && !host.startsWith('[')) return `[${host}]`;
  return host;
}

/**
 * 可选接入 runner 暴露的运行态控制（getRuntimeControl() 或 runtimeControl 属性）。
 * runner 未提供时返回 undefined，由 runtimeRoutes 退回空闲占位控制（status 报告 0、drain 立即完成）。
 */
function resolveRunnerRuntimeControl(
  runner: unknown,
  runtimeId: string,
  version: string
): Partial<RuntimeControl> | undefined {
  const candidate = runner as any;
  if (!candidate) return undefined;
  try {
    if (typeof candidate.getRuntimeControl === 'function') {
      const resolved = candidate.getRuntimeControl({ runtimeId, version });
      if (resolved && typeof resolved === 'object') return resolved as Partial<RuntimeControl>;
    }
    if (candidate.runtimeControl && typeof candidate.runtimeControl === 'object') {
      return candidate.runtimeControl as Partial<RuntimeControl>;
    }
  } catch {
    /* 运行态控制读取失败不影响启动 */
  }
  return undefined;
}

export async function startWebServer(options: StartWebServerOptions): Promise<RunningWebServer> {
  const dataDir = path.resolve(options.dataDir);
  fs.mkdirSync(dataDir, { recursive: true });
  const host = options.host || '127.0.0.1';
  const desiredPort = options.port === undefined ? 0 : options.port;
  if (!Number.isInteger(desiredPort) || desiredPort < 0 || desiredPort > 65535) {
    throw new RangeError(`无效的端口：${desiredPort}`);
  }
  const version = options.version || packageVersion();

  const store = new WebStore(dataDir, {
    masterKey: options.masterKey,
    masterKeySource: options.masterKeySource,
  });
  let broadcastRef: (entity: string, id?: string) => void = () => undefined;
  const mcp = new McpManager(store, (serverId) => {
    try {
      broadcastRef('mcp', serverId);
    } catch {
      /* ignore */
    }
  });
  const runner = new WebRunner(
    store,
    mcp,
    (entity, id) => {
      try {
        broadcastRef(entity, id);
      } catch {
        /* ignore */
      }
    },
    // 运行时身份：runtimeId 用于任务认领（runtime_claims）与排空，缺省 local-<pid>
    { runtimeId: options.runtime?.runtimeId, version: options.runtime?.version || version }
  );
  const runtimeId = options.runtime?.runtimeId;
  const runtimeDeps: RuntimeRouteDeps | undefined = options.runtime
    ? {
        ...options.runtime,
        version: options.runtime.version || version,
        control:
          options.runtime.control ??
          resolveRunnerRuntimeControl(runner, options.runtime.runtimeId, options.runtime.version || version),
      }
    : undefined;
  const { app, broadcast, closeSse } = createWebApp(store, mcp, runner, {
    version,
    distDir: options.distDir,
    apiOnly: options.apiOnly,
    authToken: options.authToken,
    desktop: options.desktop,
    allowedHosts: options.allowedHosts,
    allowedOrigins: options.allowedOrigins,
    ...(runtimeDeps ? { runtime: runtimeDeps } : {}),
  });
  broadcastRef = broadcast;

  const server = http.createServer(app);
  // SSE 长连接：禁用超时，心跳由各自通道维护
  server.requestTimeout = 0;
  server.headersTimeout = 60000;
  server.keepAliveTimeout = 65000;

  try {
    await new Promise<void>((resolve, reject) => {
      const onError = (err: any) => {
        server.removeListener('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        server.removeListener('error', onError);
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(desiredPort, host);
    });
  } catch (err) {
    try {
      closeSse();
    } catch {
      /* ignore */
    }
    try {
      store.close();
    } catch {
      /* ignore */
    }
    throw err;
  }

  const address = server.address() as AddressInfo | null;
  const port = address && typeof address === 'object' ? address.port : desiredPort;
  const url = `http://${formatHostForUrl(host)}:${port}`;

  // 后台恢复自动启动的 MCP（不阻塞 HTTP 就绪）
  mcp.init().catch((e) => console.warn('[starup] MCP 自动启动失败：', (e as Error)?.message || e));

  // 主进程事件循环健康观测：桌面端窗口与 HTTP 服务共用 Electron 主线程，周期性的长同步工作
  // 会让界面转圈/无响应。每 15s 采样一次延迟直方图，p99 ≥ 150ms 或 max ≥ 1s 时限频（30s）打印一条警告，
  // 便于从日志区分「主线程被阻塞」与「模型/工具本身耗时长」。Jest 环境下不启用，避免干扰测试计时。
  const loopMonitor = process.env.JEST_WORKER_ID ? null : monitorEventLoopDelay({ resolution: 20 });
  if (loopMonitor) loopMonitor.enable();
  let lastLoopWarnAt = 0;
  const loopTimer = loopMonitor
    ? setInterval(() => {
        try {
          if (Date.now() - lastLoopWarnAt >= 30_000) {
            const p99Ms = loopMonitor.percentile(99) / 1e6;
            const maxMs = loopMonitor.max / 1e6;
            if (p99Ms >= 150 || maxMs >= 1000) {
              lastLoopWarnAt = Date.now();
              console.warn(`[starup] 事件循环延迟偏高：p99=${p99Ms.toFixed(0)}ms max=${maxMs.toFixed(0)}ms`);
            }
          }
          loopMonitor.reset();
        } catch {
          /* ignore */
        }
      }, 15_000)
    : null;
  loopTimer?.unref?.();

  let closing: Promise<void> | null = null;
  const close = (): Promise<void> => {
    if (closing) return closing;
    closing = (async () => {
      if (loopTimer) clearInterval(loopTimer);
      try {
        loopMonitor?.disable();
      } catch {
        /* ignore */
      }
      try {
        closeSse();
      } catch {
        /* ignore */
      }
      await new Promise<void>((resolve) => {
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          resolve();
        };
        try {
          server.close(() => done());
          (server as any).closeAllConnections?.();
        } catch {
          done();
          return;
        }
        // server.close 等待保活连接关闭；给 1.5s 兜底，避免退出被长连接卡住。
        const timer = setTimeout(done, 1500);
        timer.unref?.();
      });
      try {
        await Promise.race([runner.shutdown(), new Promise((r) => setTimeout(r, 4000))]);
      } catch {
        /* ignore */
      }
      try {
        await Promise.race([mcp.shutdown(), new Promise((r) => setTimeout(r, 3000))]);
      } catch {
        /* ignore */
      }
      try {
        store.close();
      } catch {
        /* ignore */
      }
    })();
    return closing;
  };

  return {
    server,
    app,
    host,
    port,
    url,
    dataDir,
    store,
    mcp,
    runner,
    ...(runtimeId ? { runtimeId } : {}),
    close,
  };
}
