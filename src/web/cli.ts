#!/usr/bin/env node
/**
 * StarUp Web 控制台入口：node dist/web/cli.js
 * 运维环境变量：STARUP_WEB_PORT / PORT（默认 3200）、STARUP_WEB_HOST（默认 127.0.0.1）、STARUP_DATA_DIR
 * 命令行：--port <n>、--host <addr>、--data-dir <dir>、--allowed-hosts / --allowed-origins（逗号分隔的扩展来源白名单）
 * 模型/Agent/看板配置全部保存在 SQLite（<data-dir>/web.db），不读取 .env。
 * 服务的创建与关闭逻辑位于 ./server.ts，命令行入口只负责参数解析、日志与进程信号。
 */
import * as path from 'path';
import * as fs from 'fs';
import { startWebServer, RunningWebServer } from './server';

function readArg(argv: string[], name: string): string | undefined {
  const eq = argv.find((a) => a.startsWith(`--${name}=`));
  if (eq) return eq.slice(name.length + 3);
  const idx = argv.indexOf(`--${name}`);
  if (idx >= 0 && idx + 1 < argv.length && !argv[idx + 1].startsWith('--')) return argv[idx + 1];
  return undefined;
}

function readVersion(): string {
  try {
    return String(require('../../package.json').version || '3.0.0');
  } catch {
    return '3.0.0';
  }
}

async function main(): Promise<void> {
  const cwd = process.cwd();
  const argv = process.argv.slice(2);
  const portRaw = readArg(argv, 'port') || process.env.STARUP_WEB_PORT || process.env.PORT || '3200';
  const port = Number(portRaw);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    console.error(`无效的端口：${portRaw}`);
    process.exitCode = 1;
    return;
  }
  const host = readArg(argv, 'host') || process.env.STARUP_WEB_HOST || '127.0.0.1';
  // 来源守卫白名单（除回环外追加允许的外部 Host / Origin），逗号分隔；不传则仅允许本机回环。
  const allowedHosts = readArg(argv, 'allowed-hosts') || process.env.STARUP_ALLOWED_HOSTS || undefined;
  const allowedOrigins = readArg(argv, 'allowed-origins') || process.env.STARUP_ALLOWED_ORIGINS || undefined;
  const dataDir = path.resolve(
    readArg(argv, 'data-dir') || process.env.STARUP_DATA_DIR || path.join(cwd, '.starup')
  );
  if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });

  let started: RunningWebServer;
  try {
    started = await startWebServer({ port, host, dataDir, version: readVersion(), allowedHosts, allowedOrigins });
  } catch (err: any) {
    if (err && err.code === 'EADDRINUSE') {
      console.error(`端口 ${port} 已被占用。请先关闭占用该端口的进程，或用 --port 指定其他端口。`);
    } else {
      console.error('启动 Web 服务失败：', err?.message || err);
    }
    process.exitCode = 1;
    throw err;
  }

  const shownHost = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host;
  console.log('');
  console.log(`  StarUp ${readVersion()} Console`);
  console.log(`  ➜ 本地访问:  http://${shownHost}:${started.port}`);
  console.log(`  ➜ 数据目录:  ${dataDir}`);
  console.log(`  ➜ 版本:      v${readVersion()}`);
  console.log('');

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
      await started.close();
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
