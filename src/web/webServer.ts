import { spawn, type ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as net from 'net';
import * as path from 'path';
import { killProcessTree, normalizeNullRedirects, sanitizeHostEnv, type ExecAuditEvent, type ExecPolicy } from './sandbox';

/**
 * 本地 Web 开发服务器运行时（web_server 工具后端）。
 *
 * 与 bash 的受控执行不同，开发服务器需要常驻后台：这里用独立进程启动、端口探测就绪，
 * 由工具显式 stop 或 run 结束时统一 stopAll，避免常驻服务被 bash 超时强杀或遗留孤儿进程。
 * 仅支持本地执行后端；所有进程都在会话 cwd 内启动并使用清洗后的宿主环境。
 */

const MAX_LOG_CHARS = 30000;
const MAX_SERVERS = 3;
const MAX_COMMAND_CHARS = 4000;
export const DEV_SERVER_DEFAULT_LOG_LINES = 80;

interface ServerEntry {
  id: string;
  command: string;
  cwdDisplay: string;
  child: ChildProcess;
  pid: number;
  port: number;
  startedAt: number;
  log: string;
  logTruncated: boolean;
  running: boolean;
  exitCode: number | null;
  exitSignal: string | null;
  stopped: boolean;
  exitedAt?: number;
}

export interface DevServerRuntimeOptions {
  cwd: string;
  signal?: AbortSignal;
  policy?: ExecPolicy;
  onAudit?: (event: ExecAuditEvent) => void;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
}

function tailLines(text: string, maxLines: number): string {
  const lines = String(text || '').split(/\r?\n/);
  // 末尾通常有一个空行；去掉后仍保留空行的真实结构。
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  if (lines.length <= maxLines) return lines.join('\n');
  return `…（仅显示最后 ${maxLines} 行，共 ${lines.length} 行）\n` + lines.slice(-maxLines).join('\n');
}

function clampInt(raw: unknown, fallback: number, min: number, max: number): number {
  const n = typeof raw === 'number' ? raw : Number.parseInt(String(raw ?? ''), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

function appendLog(entry: ServerEntry, chunk: string): void {
  entry.log += chunk;
  if (entry.log.length > MAX_LOG_CHARS) {
    entry.log = entry.log.slice(entry.log.length - MAX_LOG_CHARS);
    entry.logTruncated = true;
  }
}

function probeTcp(host: string, port: number, timeoutMs = 800): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const done = (ok: boolean) => {
      if (settled) return;
      settled = true;
      try {
        socket.destroy();
      } catch {
        /* ignore */
      }
      resolve(ok);
    };
    const socket = net.connect({ host, port });
    const timer = setTimeout(() => done(false), timeoutMs);
    timer.unref?.();
    socket.once('connect', () => {
      clearTimeout(timer);
      done(true);
    });
    socket.once('error', () => {
      clearTimeout(timer);
      done(false);
    });
  });
}

async function portOpen(port: number): Promise<boolean> {
  if (await probeTcp('127.0.0.1', port)) return true;
  if (await probeTcp('::1', port)) return true;
  return false;
}

function resolveWorkdir(rootCwd: string, raw?: unknown): { abs: string; display: string } {
  const root = fs.realpathSync(rootCwd);
  const requested = typeof raw === 'string' && raw.trim() ? raw.trim() : '.';
  const candidate = path.isAbsolute(requested) ? requested : path.resolve(root, requested);
  let abs: string;
  try {
    abs = fs.realpathSync(candidate);
  } catch (e: any) {
    throw new Error(`无法访问 cwd：${e?.message || e}`);
  }
  const norm = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p);
  const rootN = norm(root);
  const absN = norm(abs);
  if (absN !== rootN && !absN.startsWith(rootN + path.sep)) {
    throw new Error('cwd 必须位于会话工作目录内');
  }
  const st = fs.statSync(abs);
  if (!st.isDirectory()) throw new Error(`cwd 不是目录：${requested}`);
  return { abs, display: path.relative(root, abs) || '.' };
}

export class DevServerRuntime {
  private readonly rootCwd: string;
  private readonly signal?: AbortSignal;
  private readonly policy?: ExecPolicy;
  private readonly onAudit?: (event: ExecAuditEvent) => void;
  private readonly servers = new Map<string, ServerEntry>();
  private seq = 0;
  private closed = false;
  private readonly onAbort = () => {
    void this.stopAll();
  };

  constructor(opts: DevServerRuntimeOptions) {
    this.rootCwd = opts.cwd;
    this.signal = opts.signal;
    this.policy = opts.policy;
    this.onAudit = opts.onAudit;
    this.signal?.addEventListener('abort', this.onAbort);
  }

  async execute(args: any): Promise<{ success: boolean; result?: string; error?: string; metadata?: Record<string, any> }> {
    try {
      const action = String(args?.action ?? 'start').trim().toLowerCase();
      if (action === 'start') return await this.start(args);
      if (action === 'logs') return this.logs(args);
      if (action === 'stop') return await this.stop(args);
      if (action === 'list') return this.list();
      return { success: false, error: `未知 action：${action || '(空)'}（支持 start / logs / stop / list）` };
    } catch (e: any) {
      return { success: false, error: `web_server 执行失败：${e?.message || e}` };
    }
  }

  private runningCount(): number {
    let n = 0;
    for (const s of this.servers.values()) if (s.running) n += 1;
    return n;
  }

  private latest(): ServerEntry | undefined {
    let found: ServerEntry | undefined;
    for (const s of this.servers.values()) found = s;
    return found;
  }

  private pick(args: any): ServerEntry | undefined {
    const raw = typeof args?.serverId === 'string' ? args.serverId.trim() : '';
    if (raw) return this.servers.get(raw);
    return this.latest();
  }

  private renderLogs(s: ServerEntry, tail: number): string {
    const state = s.running ? '运行中' : `已退出（exitCode=${s.exitCode ?? 'null'}${s.exitSignal ? `，signal=${s.exitSignal}` : ''}）`;
    const head = `[${s.id}] ${state} pid=${s.pid} port=${s.port} url=http://localhost:${s.port}/ 工作目录=${s.cwdDisplay}`;
    const body = s.log.trim() ? tailLines(s.log, tail) : '（暂无输出）';
    return `${head}\n最近输出：\n${body}`;
  }

  private async start(args: any) {
    if (this.closed) return { success: false, error: '本次运行已结束，无法再启动服务器。' };
    const command = typeof args?.command === 'string' ? args.command.trim() : '';
    if (!command) return { success: false, error: '缺少 command：请提供启动开发/预览服务的命令（如 npm run dev）。' };
    if (command.length > MAX_COMMAND_CHARS) return { success: false, error: `command 过长（上限 ${MAX_COMMAND_CHARS} 字符）。` };
    const port = Number(args?.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      return { success: false, error: '缺少或非法 port：请提供开发服务器监听的本地端口（1-65535），例如 Vite 的 5173。' };
    }
    if (this.runningCount() >= MAX_SERVERS) {
      return { success: false, error: `同时最多运行 ${MAX_SERVERS} 个服务器，请先 web_server{action:"stop"} 停止不再需要的实例。` };
    }
    const timeoutMs = clampInt(args?.timeoutMs, 30000, 3000, 120000);
    let workdir: { abs: string; display: string };
    try {
      workdir = resolveWorkdir(this.rootCwd, args?.cwd);
    } catch (e: any) {
      return { success: false, error: e?.message || String(e) };
    }
    const sanitized = sanitizeHostEnv(process.env as Record<string, string | undefined>, this.policy?.envPassthrough);
    const env: Record<string, string> = { ...sanitized.env };
    // 避免开发服务器尝试自动打开系统浏览器。
    if (!env.BROWSER) env.BROWSER = 'none';

    const id = `s${++this.seq}`;
    let child: ChildProcess;
    try {
      child = spawn(normalizeNullRedirects(command), {
        cwd: workdir.abs,
        shell: true,
        windowsHide: true,
        detached: process.platform !== 'win32',
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (e: any) {
      return { success: false, error: `启动开发服务器失败：${e?.message || e}` };
    }
    const startedAt = Date.now();
    const entry: ServerEntry = {
      id,
      command,
      cwdDisplay: workdir.display,
      child,
      pid: child.pid ?? -1,
      port,
      startedAt,
      log: '',
      logTruncated: false,
      running: true,
      exitCode: null,
      exitSignal: null,
      stopped: false,
    };
    this.servers.set(id, entry);
    child.stdout?.on('data', (buf) => appendLog(entry, String(buf)));
    child.stderr?.on('data', (buf) => appendLog(entry, String(buf)));
    child.on('error', (err) => {
      appendLog(entry, `\n[spawn error] ${err?.message || err}\n`);
      entry.running = false;
      entry.exitCode = entry.exitCode ?? -1;
    });
    const markExit = (code: number | null, sig: string | null) => {
      if (!entry.running) return;
      entry.running = false;
      entry.exitCode = code;
      entry.exitSignal = sig;
      entry.exitedAt = Date.now();
    };
    child.on('exit', (code, sig) => markExit(code, sig ? String(sig) : null));
    child.on('close', (code, sig) => markExit(code, sig ? String(sig) : null));

    const abortSignal = this.signal;
    const deadline = startedAt + timeoutMs;
    let ready = false;
    let aborted = false;
    while (Date.now() < deadline) {
      if (abortSignal?.aborted) {
        aborted = true;
        break;
      }
      if (!entry.running) break;
      if (await portOpen(port)) {
        ready = true;
        break;
      }
      await delay(250);
    }

    if (!ready) {
      const reason = aborted
        ? '运行已中止'
        : !entry.running
          ? `进程提前退出（exitCode=${entry.exitCode ?? 'null'}）`
          : `在 ${timeoutMs}ms 内未检测到端口 ${port} 开始监听`;
      this.killEntry(entry);
      await this.waitExit(entry, 2000);
      this.audit(entry, aborted || Date.now() >= deadline);
      const result = `${id} 启动失败：${reason}。\n--- 输出 ---\n${entry.log.trim() ? tailLines(entry.log, DEV_SERVER_DEFAULT_LOG_LINES) : '（无输出）'}`;
      return { success: false, error: result, metadata: { serverId: id, port, command, failed: true } };
    }

    // 端口打开后再稍等片刻，让开发服务器完成首批响应准备。
    await delay(150);
    if (!entry.running) {
      this.audit(entry, false);
      return {
        success: false,
        error: `${id} 启动后立即退出（exitCode=${entry.exitCode ?? 'null'}）。\n--- 输出 ---\n${entry.log.trim() ? tailLines(entry.log, DEV_SERVER_DEFAULT_LOG_LINES) : '（无输出）'}`,
        metadata: { serverId: id, port, command, failed: true },
      };
    }
    const initial = entry.log.trim() ? `\n最近输出：\n${tailLines(entry.log, 12)}` : '';
    // 成功启动也写入执行审计，便于回执与排障时确认服务由哪个运行启动、监听了哪个端口。
    this.audit(entry, false);
    return {
      success: true,
      result:
        `${id} 已启动：http://localhost:${port}/（pid=${entry.pid}，工作目录=${workdir.display}，命令：${command}）\n` +
        `可继续用 browser{action:"navigate", url:"http://localhost:${port}/"} 验证页面；结束时用 web_server{action:"stop", serverId:"${id}"}，或 action:"logs" 查看输出。${initial}`,
      metadata: { serverId: id, port, pid: entry.pid, url: `http://localhost:${port}/`, command, cwd: workdir.display, ready: true },
    };
  }

  private logs(args: any) {
    const entry = this.pick(args);
    if (!entry) return { success: false, error: '当前没有由 web_server 启动的服务器。' };
    const tail = clampInt(args?.tail, DEV_SERVER_DEFAULT_LOG_LINES, 1, 500);
    return {
      success: true,
      result: this.renderLogs(entry, tail),
      metadata: { serverId: entry.id, port: entry.port, pid: entry.pid, running: entry.running, exitCode: entry.exitCode },
    };
  }

  private async stop(args: any) {
    const raw = typeof args?.serverId === 'string' ? args.serverId.trim() : '';
    const targets: ServerEntry[] = raw
      ? (this.servers.get(raw) ? [this.servers.get(raw)!] : [])
      : Array.from(this.servers.values()).filter((s) => s.running);
    if (raw && targets.length === 0) return { success: false, error: `未找到服务器 ${raw}。` };
    if (targets.length === 0) return { success: true, result: '当前没有运行中的服务器。' };
    const lines: string[] = [];
    for (const entry of targets) {
      if (entry.running) {
        const start = Date.now();
        this.killEntry(entry);
        await this.waitExit(entry, 2500);
        this.audit(entry, false);
        lines.push(
          entry.running
            ? `${entry.id} 已发送停止信号但进程仍在退出中（pid=${entry.pid}，已等待 ${Date.now() - start}ms）。`
            : `${entry.id} 已停止（pid=${entry.pid}，exitCode=${entry.exitCode ?? 'null'}）。`
        );
      } else {
        lines.push(`${entry.id} 此前已退出（exitCode=${entry.exitCode ?? 'null'}）。`);
      }
    }
    return { success: true, result: lines.join('\n'), metadata: { stopped: targets.map((t) => t.id) } };
  }

  private list() {
    const all = Array.from(this.servers.values());
    if (all.length === 0) return { success: true, result: '当前没有由 web_server 启动的服务器。' };
    const lines = all.map(
      (s) =>
        `${s.id} ${s.running ? '运行中' : '已退出'} port=${s.port} pid=${s.pid} url=http://localhost:${s.port}/ 命令：${s.command}`
    );
    return { success: true, result: lines.join('\n'), metadata: { servers: all.map((s) => ({ id: s.id, port: s.port, running: s.running })) } };
  }

  private killEntry(entry: ServerEntry): void {
    entry.stopped = true;
    if (!entry.running) return;
    try {
      killProcessTree(entry.child);
    } catch {
      /* ignore */
    }
  }

  private waitExit(entry: ServerEntry, timeoutMs: number): Promise<void> {
    if (!entry.running) return Promise.resolve();
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        entry.child.removeListener('exit', finish);
        entry.child.removeListener('close', finish);
        resolve();
      };
      const timer = setTimeout(finish, timeoutMs);
      timer.unref?.();
      entry.child.once('exit', finish);
      entry.child.once('close', finish);
    });
  }

  private audit(entry: ServerEntry, timedOut: boolean): void {
    try {
      this.onAudit?.({
        command: entry.command,
        backend: 'local',
        exitCode: entry.exitCode,
        durationMs: Date.now() - entry.startedAt,
        timedOut,
      });
    } catch {
      /* 审计失败不影响工具结果 */
    }
  }

  /** 停止所有运行中的服务器（幂等）。 */
  async stopAll(): Promise<void> {
    const running = Array.from(this.servers.values()).filter((s) => s.running);
    for (const entry of running) this.killEntry(entry);
    await Promise.all(running.map((entry) => this.waitExit(entry, 2500)));
  }

  /** run 结束时调用：释放事件监听并清理所有子进程。 */
  async closeAll(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.signal?.removeEventListener('abort', this.onAbort);
    await this.stopAll();
  }
}
