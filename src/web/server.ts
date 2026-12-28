/**
 * 可嵌入的 StarUp Web 服务：命令行（src/web/cli.ts）与桌面端（desktop/main.ts）共用。
 * 与旧 cli.ts 的 main() 不同，这里不注册信号处理、不调用 process.exit，由调用方决定生命周期。
 */
import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';
import type { AddressInfo } from 'net';
import { WebStore } from './store';
import { McpManager } from './mcp';
import { WebRunner } from './runner';
import { createWebApp } from './app';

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
  const runner = new WebRunner(store, mcp, (entity, id) => {
    try {
      broadcastRef(entity, id);
    } catch {
      /* ignore */
    }
  });
  const { app, broadcast, closeSse } = createWebApp(store, mcp, runner, {
    version,
    distDir: options.distDir,
    apiOnly: options.apiOnly,
    authToken: options.authToken,
    desktop: options.desktop,
    allowedHosts: options.allowedHosts,
    allowedOrigins: options.allowedOrigins,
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

  let closing: Promise<void> | null = null;
  const close = (): Promise<void> => {
    if (closing) return closing;
    closing = (async () => {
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

  return { server, app, host, port, url, dataDir, store, mcp, runner, close };
}
