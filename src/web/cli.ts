#!/usr/bin/env node
/**
 * StarUp 2.0 Web 控制台入口：node dist/web/cli.js
 * 环境变量：STARUP_WEB_PORT / PORT（默认 3200）、STARUP_WEB_HOST（默认 127.0.0.1）、STARUP_DATA_DIR
 * 命令行：--port <n>、--host <addr>、--data-dir <dir>
 */
import * as path from 'path';
import * as fs from 'fs';
import * as http from 'http';
import * as dotenv from 'dotenv';
import { WebStore } from './store';
import { importEnvProviderIfNeeded } from './providers';
import { McpManager } from './mcp';
import { WebRunner } from './runner';
import { createWebApp } from './app';

function readArg(argv: string[], name: string): string | undefined {
  const eq = argv.find((a) => a.startsWith(`--${name}=`));
  if (eq) return eq.slice(name.length + 3);
  const idx = argv.indexOf(`--${name}`);
  if (idx >= 0 && idx + 1 < argv.length && !argv[idx + 1].startsWith('--')) return argv[idx + 1];
  return undefined;
}

function readVersion(): string {
  try {
    return String(require('../../package.json').version || '2.0.0');
  } catch {
    return '2.0.0';
  }
}

async function main(): Promise<void> {
  const cwd = process.cwd();
  // 加载仓库根目录 .env（若存在）；不覆盖已有环境变量
  try {
    dotenv.config({ path: path.join(cwd, '.env') });
  } catch {
    /* ignore */
  }
  const argv = process.argv.slice(2);
  const portRaw = readArg(argv, 'port') || process.env.STARUP_WEB_PORT || process.env.PORT || '3200';
  const port = Number(portRaw);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    console.error(`无效的端口：${portRaw}`);
    process.exitCode = 1;
    return;
  }
  const host = readArg(argv, 'host') || process.env.STARUP_WEB_HOST || '127.0.0.1';
  const dataDir = path.resolve(
    readArg(argv, 'data-dir') || process.env.STARUP_DATA_DIR || path.join(cwd, '.starup')
  );
  if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });

  const store = new WebStore(dataDir);
  try {
    importEnvProviderIfNeeded(store);
  } catch (e) {
    console.warn('[starup] 导入 .env 模型配置失败（已忽略）：', (e as Error)?.message || e);
  }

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
    version: readVersion(),
  });
  broadcastRef = broadcast;

  const server = http.createServer(app);
  // SSE 长连接：禁用超时，心跳由各自通道维护
  server.requestTimeout = 0;
  server.headersTimeout = 60000;
  server.keepAliveTimeout = 65000;

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.removeListener('error', reject);
      resolve();
    });
  }).catch((err: any) => {
    if (err && err.code === 'EADDRINUSE') {
      console.error(`端口 ${port} 已被占用。请先关闭占用该端口的进程，或用 --port 指定其他端口。`);
    } else {
      console.error('启动 Web 服务失败：', err?.message || err);
    }
    store.close();
    process.exitCode = 1;
    throw err;
  });

  const shownHost = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host;
  console.log('');
  console.log('  StarUp 2.0 Console');
  console.log(`  ➜ 本地访问:  http://${shownHost}:${port}`);
  console.log(`  ➜ 数据目录:  ${dataDir}`);
  console.log(`  ➜ 版本:      v${readVersion()}`);
  console.log('');

  // 后台恢复自动启动的 MCP（不阻塞 HTTP 就绪）
  mcp.init().catch((e) => console.warn('[starup] MCP 自动启动失败：', (e as Error)?.message || e));

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`\n[starup] 收到 ${signal}，正在关闭…`);
    const force = setTimeout(() => {
      try {
        process.exit(0);
      } catch {
        /* ignore */
      }
    }, 6000);
    force.unref?.();
    try {
      closeSse();
    } catch {
      /* ignore */
    }
    try {
      server.close();
      (server as any).closeAllConnections?.();
    } catch {
      /* ignore */
    }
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
    clearTimeout(force);
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

if (require.main === module) {
  main().catch((err) => {
    if (err && err.code !== 'EADDRINUSE') console.error(err);
    process.exit(1);
  });
}

export { main };
