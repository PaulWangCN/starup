import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { v4 as uuid } from 'uuid';
import { WebStore } from './store';
import { loadExecPolicy, sanitizeHostEnv } from './sandbox';
import {
  BadRequestError,
  ConflictError,
  HttpError,
  McpLog,
  McpRuntime,
  McpServer,
  McpServerRow,
  McpTransport,
  NotFoundError,
  ToolInfo,
} from './types';

/**
 * 加载 MCP SDK：@modelcontextprotocol/sdk 同时提供 CJS 入口，优先 require（Node 与 Jest 都可直接加载）；
 * 若未来版本变为纯 ESM，再退回原生动态 import。
 */
const importEsm = async (specifier: string): Promise<any> => {
  try {
    return require(specifier);
  } catch (requireError) {
    const nativeImport = new Function('specifier', 'return import(specifier)') as (s: string) => Promise<any>;
    try {
      return await nativeImport(specifier);
    } catch {
      throw requireError;
    }
  }
};

export const MCP_START_TIMEOUT_MS = 20000;
export const MCP_CALL_TIMEOUT_MS = 60000;
const MAX_LOGS = 200;

interface LiveServer {
  client: any;
  transport: any;
  child: any;
  tools: ToolInfo[];
  pid: number | null;
}

export interface McpCandidate {
  name: string;
  transport: McpTransport;
  command?: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  alreadyExists: boolean;
}

export interface OpencodeImportView {
  sourcePath: string;
  available: boolean;
  candidates: McpCandidate[];
}

export function opencodeConfigPath(): string {
  const envPath = process.env.OPENCODE_CONFIG;
  if (envPath && envPath.trim()) return path.resolve(envPath.trim());
  return path.join(os.homedir(), '.config', 'opencode', 'opencode.json');
}

/** 去掉 JSONC 注释与尾随逗号（仅用于读取用户手写的 opencode 配置）。 */
function parseJsonLoose(text: string): any {
  let out = '';
  let inStr = false;
  let esc = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    const n = text[i + 1];
    if (inStr) {
      out += c;
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') {
      inStr = true;
      out += c;
      continue;
    }
    if (c === '/' && n === '/') {
      while (i < text.length && text[i] !== '\n') i++;
      out += '\n';
      continue;
    }
    if (c === '/' && n === '*') {
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++;
      i++;
      out += ' ';
      continue;
    }
    out += c;
  }
  // 去掉 } 或 ] 前的尾随逗号（字符串内部的逗号不受影响）
  return JSON.parse(out.replace(/,(\s*[}\]])/g, '$1'));
}

function toStrRecord(v: any): Record<string, string> {
  const out: Record<string, string> = {};
  if (v && typeof v === 'object' && !Array.isArray(v)) {
    for (const [k, val] of Object.entries(v)) {
      if (val !== undefined && val !== null && typeof val !== 'object') out[k] = String(val);
    }
  }
  return out;
}

function candidateFromOpencode(name: string, cfg: any, existingNames: Set<string>): McpCandidate | null {
  if (!cfg || typeof cfg !== 'object') return null;
  if (cfg.enabled === false) return null;
  const rawType = String(cfg.type ?? cfg.transport ?? '').toLowerCase();
  if (rawType === 'local' || rawType === 'stdio') {
    const commandArr = Array.isArray(cfg.command) ? cfg.command.map((x: any) => String(x)) : [];
    const command = commandArr.length > 0 ? commandArr[0] : typeof cfg.command === 'string' ? cfg.command : '';
    if (!command) return null;
    const args = commandArr.length > 0 ? commandArr.slice(1) : Array.isArray(cfg.args) ? cfg.args.map((x: any) => String(x)) : [];
    return {
      name,
      transport: 'stdio',
      command,
      args,
      cwd: typeof cfg.cwd === 'string' ? cfg.cwd : '',
      env: toStrRecord(cfg.environment ?? cfg.env),
      alreadyExists: existingNames.has(name),
    };
  }
  if (rawType === 'remote' || rawType === 'http' || rawType === 'streamable-http' || rawType === 'streamablehttp' || rawType === 'streamableHttp'.toLowerCase()) {
    if (!cfg.url) return null;
    return {
      name,
      transport: 'http',
      url: String(cfg.url),
      headers: toStrRecord(cfg.headers),
      alreadyExists: existingNames.has(name),
    };
  }
  if (rawType === 'sse') {
    if (!cfg.url) return null;
    return { name, transport: 'sse', url: String(cfg.url), headers: toStrRecord(cfg.headers), alreadyExists: existingNames.has(name) };
  }
  return null;
}

/** 扫描 OpenCode 的 mcp 配置，生成可在本应用预填的候选（不自动启动、不写盘）。 */
export function readOpencodeMcp(store: WebStore): OpencodeImportView {
  const sourcePath = opencodeConfigPath();
  if (!fs.existsSync(sourcePath)) return { sourcePath, available: false, candidates: [] };
  let parsed: any;
  try {
    parsed = parseJsonLoose(fs.readFileSync(sourcePath, 'utf8'));
  } catch {
    return { sourcePath, available: true, candidates: [] };
  }
  const existingNames = new Set(store.listMcpRows().map((r) => r.name));
  const candidates: McpCandidate[] = [];
  const servers = parsed?.mcp?.servers ?? parsed?.mcp;
  if (servers && typeof servers === 'object' && !Array.isArray(servers)) {
    for (const [name, cfg] of Object.entries(servers)) {
      const c = candidateFromOpencode(name, cfg, existingNames);
      if (c) candidates.push(c);
    }
  }
  return { sourcePath, available: true, candidates };
}

function resolveSlug(store: WebStore, name: string, requested: unknown, excludeId?: string): string {
  const rows = store.listMcpRows().filter((r) => r.id !== excludeId);
  const base = typeof requested === 'string' && requested.trim() ? requested.trim() : '';
  if (base) {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/.test(base)) {
      throw new BadRequestError('slug 只能包含字母、数字、下划线和连字符，且以字母或数字开头，最长 48 字符');
    }
    if (rows.some((r) => r.slug === base)) throw new ConflictError(`slug 已被使用：${base}`);
    return base;
  }
  let stem = name
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  if (!stem || !/^[a-z0-9]/.test(stem)) stem = `mcp-${uuid().replace(/-/g, '').slice(0, 6)}`;
  let slug = stem;
  let n = 2;
  while (rows.some((r) => r.slug === slug)) {
    slug = `${stem.slice(0, 42)}-${n++}`;
  }
  return slug;
}

function validateUrl(raw: unknown): string {
  const url = typeof raw === 'string' ? raw.trim() : '';
  if (!url) throw new BadRequestError('HTTP/SSE 服务必须填写 url');
  try {
    const u = new URL(url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('bad protocol');
  } catch {
    throw new BadRequestError('url 不是合法的 HTTP(S) 地址');
  }
  return url;
}

function boolOr(v: unknown, fallback: boolean): boolean {
  return typeof v === 'boolean' ? v : fallback;
}

/** 校验并构建 MCP 行；existing 存在时表示更新。 */
export function buildMcpRow(store: WebStore, body: any, existing?: McpServerRow): McpServerRow {
  const name = typeof body?.name === 'string' ? body.name.trim() : existing?.name ?? '';
  if (!name) throw new BadRequestError('请填写 MCP 服务名称');
  if (name.length > 80) throw new BadRequestError('MCP 服务名称最多 80 字符');
  const others = store.listMcpRows().filter((r) => r.id !== existing?.id);
  if (others.some((r) => r.name.toLowerCase() === name.toLowerCase())) {
    throw new ConflictError(`已存在同名的 MCP 服务：${name}`);
  }
  const transportRaw = body?.transport ?? existing?.transport ?? 'stdio';
  if (transportRaw !== 'stdio' && transportRaw !== 'http' && transportRaw !== 'sse') {
    throw new BadRequestError('transport 只能是 stdio、http 或 sse');
  }
  const transport = transportRaw as McpTransport;
  let command = existing?.command ?? '';
  let args: string[] = existing?.args ?? [];
  let cwd = existing?.cwd ?? '';
  let env: Record<string, string> = existing?.env ?? {};
  let url = existing?.url ?? '';
  let headers: Record<string, string> = existing?.headers ?? {};
  if (transport === 'stdio') {
    command = typeof body?.command === 'string' ? body.command.trim() : body?.command === undefined ? command : '';
    if (!command) throw new BadRequestError('stdio 服务必须填写启动命令 command');
    if (body?.args !== undefined) {
      if (Array.isArray(body.args)) {
        args = body.args.map((x: any) => String(x));
      } else if (typeof body.args === 'string') {
        args = body.args.trim() ? body.args.trim().split(/\s+/) : [];
      } else if (body.args === null) {
        args = [];
      } else {
        throw new BadRequestError('args 必须是字符串数组');
      }
    }
    if (body?.cwd !== undefined) cwd = body.cwd === null ? '' : String(body.cwd).trim();
    if (body?.env !== undefined) {
      if (body.env && typeof body.env === 'object' && !Array.isArray(body.env)) env = toStrRecord(body.env);
      else if (body.env === null) env = {};
      else throw new BadRequestError('env 必须是键值对象');
    }
    url = '';
    headers = {};
  } else {
    url = validateUrl(body?.url !== undefined ? body.url : url);
    if (body?.headers !== undefined) {
      if (body.headers && typeof body.headers === 'object' && !Array.isArray(body.headers)) headers = toStrRecord(body.headers);
      else if (body.headers === null) headers = {};
      else throw new BadRequestError('headers 必须是键值对象');
    }
    command = '';
    args = [];
    cwd = '';
    env = {};
  }
  const now = Date.now();
  return {
    id: existing?.id ?? uuid(),
    name,
    slug: resolveSlug(store, name, body?.slug !== undefined ? body.slug : existing?.slug, existing?.id),
    enabled: boolOr(body?.enabled, existing?.enabled ?? true),
    autoStart: boolOr(body?.autoStart, existing?.autoStart ?? true),
    transport,
    command,
    args,
    cwd,
    env,
    url,
    headers,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  };
}

/**
 * stdio MCP 子进程环境：默认做宿主环境清洗（只保留运行必需变量，Provider Key / Token / 连接串等一律不下发），
 * 再叠加该 MCP server 配置里显式声明的 env；需要额外透传宿主变量时用设置 exec_env_passthrough 显式声明
 * （敏感变量即使写进 passthrough 也会被拒绝）。导出供单测直接验证。
 */
export function stdioEnv(
  extra: Record<string, string>,
  passthrough: string | string[] | null = null,
  sourceEnv: Record<string, string | undefined> = process.env
): Record<string, string> {
  const { env } = sanitizeHostEnv(sourceEnv, passthrough);
  return { ...env, ...extra };
}

function flattenToolResult(res: any): string {
  const parts: string[] = [];
  const content = Array.isArray(res?.content) ? res.content : [];
  for (const c of content) {
    if (!c || typeof c !== 'object') continue;
    if (c.type === 'text' && typeof c.text === 'string') parts.push(c.text);
    else if (c.type === 'image') parts.push(`[image ${c.mimeType || 'image'}]`);
    else if (c.type === 'audio') parts.push(`[audio ${c.mimeType || 'audio'}]`);
    else if (c.type === 'resource') {
      const r = c.resource || {};
      if (typeof r.text === 'string') parts.push(r.text);
      else parts.push(`[resource ${r.uri || ''} ${r.mimeType || ''}]`.trim());
    } else if (c.type === 'resource_link') parts.push(`[resource ${c.uri || ''}]`);
    else parts.push(JSON.stringify(c));
  }
  if (parts.length === 0 && res?.structuredContent !== undefined) {
    try {
      parts.push(JSON.stringify(res.structuredContent));
    } catch {
      /* ignore */
    }
  }
  if (parts.length === 0 && res?.toolResult !== undefined) {
    try {
      parts.push(typeof res.toolResult === 'string' ? res.toolResult : JSON.stringify(res.toolResult));
    } catch {
      /* ignore */
    }
  }
  return parts.join('\n');
}

function errorText(e: any): string {
  const msg = e?.message ? String(e.message) : String(e);
  return msg.length > 800 ? msg.slice(0, 800) + '…' : msg;
}

function withTimeout<T>(p: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    p,
    new Promise<T>((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms);
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

export type McpInvalidateListener = (serverId: string, reason: 'updated' | 'removed' | 'runtime') => void;

/** MCP 运行时：管理 stdio 子进程与 HTTP/SSE 连接、工具发现和调用，全部状态保存在内存。 */
export class McpManager {
  private store: WebStore;
  private live = new Map<string, LiveServer>();
  private runtimes = new Map<string, McpRuntime>();
  private logs = new Map<string, McpLog[]>();
  private generations = new Map<string, number>();
  private onInvalidate?: McpInvalidateListener;

  constructor(store: WebStore, onInvalidate?: McpInvalidateListener) {
    this.store = store;
    this.onInvalidate = onInvalidate;
  }

  private log(id: string, level: McpLog['level'], message: string): void {
    const arr = this.logs.get(id) ?? [];
    const clipped = message.length > 1200 ? message.slice(0, 1200) + '…' : message;
    arr.push({ ts: Date.now(), level, message: clipped });
    while (arr.length > MAX_LOGS) arr.shift();
    this.logs.set(id, arr);
  }

  getLogs(id: string): McpLog[] {
    return [...(this.logs.get(id) ?? [])];
  }

  private setRuntime(id: string, rt: McpRuntime): void {
    this.runtimes.set(id, rt);
  }

  getRuntime(id: string): McpRuntime {
    const rt = this.runtimes.get(id);
    if (rt) return { ...rt, tools: [...rt.tools] };
    return { status: 'stopped', error: null, tools: [], startedAt: null, pid: null };
  }

  getServer(row: McpServerRow): McpServer {
    const rt = this.getRuntime(row.id);
    return { ...row, runtime: rt, logs: this.getLogs(row.id) };
  }

  listServers(): McpServer[] {
    return this.store.listMcpRows().map((r) => this.getServer(r));
  }

  /** 启动时调用：资源开关关闭或已被删除的服务，其运行时会被清掉；其余按 autoStart 拉起。 */
  async init(): Promise<void> {
    for (const id of [...this.live.keys()]) {
      const row = this.store.getMcpRow(id);
      if (!row || !row.enabled || !row.autoStart) await this.stop(id, true);
    }
    // 清理不存在/关闭的残余日志与运行时（关闭时保留最近日志，仅停止进程）
    for (const id of [...this.runtimes.keys()]) {
      const row = this.store.getMcpRow(id);
      if (!row) {
        await this.stop(id, true);
        this.runtimes.delete(id);
        this.logs.delete(id);
      }
    }
    for (const row of this.store.listMcpRows()) {
      if (row.enabled && row.autoStart) {
        void this.start(row.id).catch((e) => {
          this.log(row.id, 'error', `自动启动失败：${errorText(e)}`);
        });
      }
    }
  }

  /** 设置更新后调用：按新的启用/自动启动开关处理运行中的服务（不阻塞接口返回）。 */
  reconcile(): void {
    for (const row of this.store.listMcpRows()) {
      const isLive = this.live.has(row.id);
      if (row.enabled && row.autoStart && !isLive && this.getRuntime(row.id).status !== 'starting') {
        void this.start(row.id).catch(() => undefined);
      } else if ((!row.enabled || !row.autoStart) && isLive) {
        void this.stop(row.id, false).catch(() => undefined);
      }
    }
  }

  private emit(id: string, reason: 'updated' | 'removed' | 'runtime'): void {
    try {
      this.onInvalidate?.(id, reason);
    } catch {
      /* ignore */
    }
  }

  async start(id: string): Promise<McpServer> {
    const row = this.store.getMcpRow(id);
    if (!row) throw new NotFoundError('MCP 服务不存在');
    if (!row.enabled) throw new BadRequestError('该 MCP 服务已停用，请先启用后再启动');
    if (this.live.has(id)) return this.getServer(row);
    const current = this.getRuntime(id);
    if (current.status === 'starting') return this.getServer(row);
    const gen = (this.generations.get(id) ?? 0) + 1;
    this.generations.set(id, gen);
    this.setRuntime(id, { status: 'starting', error: null, tools: [], startedAt: null, pid: null });
    this.log(id, 'info', `正在启动（${row.transport}）…`);
    this.emit(id, 'runtime');

    let client: any = null;
    let transport: any = null;
    let child: any = null;
    try {
      const [{ Client }, transports] = await Promise.all([
        importEsm('@modelcontextprotocol/sdk/client/index.js'),
        row.transport === 'stdio'
          ? importEsm('@modelcontextprotocol/sdk/client/stdio.js')
          : row.transport === 'http'
            ? importEsm('@modelcontextprotocol/sdk/client/streamableHttp.js')
            : importEsm('@modelcontextprotocol/sdk/client/sse.js'),
      ]);
      if (row.transport === 'stdio') {
        transport = new transports.StdioClientTransport({
          command: row.command,
          args: row.args,
          cwd: row.cwd || undefined,
          env: stdioEnv(row.env, loadExecPolicy(this.store).envPassthrough),
          stderr: 'pipe',
        });
        child = transport.stderr;
        if (child && typeof child.on === 'function') {
          child.on('data', (chunk: Buffer) => {
            const text = String(chunk).trim();
            if (text) this.log(id, 'warn', `[stderr] ${text}`);
          });
        }
      } else if (row.transport === 'http') {
        transport = new transports.StreamableHTTPClientTransport(new URL(row.url), {
          requestInit: { headers: row.headers },
        });
      } else {
        transport = new transports.SseClientTransport(new URL(row.url), {
          requestInit: { headers: row.headers },
        });
      }
      client = new Client({ name: 'starup-web', version: '2.0.0' }, { capabilities: {} });
      await withTimeout(client.connect(transport), MCP_START_TIMEOUT_MS, `连接超时（${MCP_START_TIMEOUT_MS / 1000}s）`);
      // 拉取工具列表（支持分页）
      const tools: ToolInfo[] = [];
      let cursor: string | undefined;
      let guard = 0;
      do {
        const res: any = await withTimeout(client.listTools(cursor ? { cursor } : undefined), 15000, '获取工具列表超时');
        for (const t of res?.tools ?? []) {
          if (!t || typeof t.name !== 'string') continue;
          tools.push({ name: t.name, description: typeof t.description === 'string' ? t.description : '', inputSchema: t.inputSchema });
        }
        cursor = res?.nextCursor;
        if (++guard > 20) break;
      } while (cursor);

      if (this.generations.get(id) !== gen) {
        try {
          await client.close();
        } catch {
          /* ignore */
        }
        return this.getServer(row);
      }
      // stdio 下从 SDK transport 拿绑定进程（若可用）；否则通过子进程树也无关紧要
      let pid: number | null = null;
      const sdkChild = transport?.stderr?._readableState ? null : null;
      void sdkChild;
      // stdio SDK 暴露 transport.pid getter
      try {
        if (transport && typeof transport.pid === 'number') pid = transport.pid;
      } catch {
        pid = null;
      }
      void child;
      const live: LiveServer = { client, transport, child: null, tools, pid };
      this.live.set(id, live);
      this.setRuntime(id, { status: 'running', error: null, tools: tools.map((t) => ({ ...t })), startedAt: Date.now(), pid: pid ?? null });
      this.log(id, 'info', `启动成功，发现 ${tools.length} 个工具`);
      // 进程/连接意外断开时标记为 error；主动 stop 时 live 已被删除，不会命中
      const onClose = () => this.handleLiveClosed(id, client);
      client.onclose = onClose;
      if (typeof client.onerror === 'function' || 'onerror' in client) {
        // 协议层错误交给 onclose 统一处理，避免重复状态切换
      }
      this.emit(id, 'runtime');
      return this.getServer(row);
    } catch (e: any) {
      try {
        if (client) await withTimeout(Promise.resolve(client.close()), 3000, 'close timeout').catch(() => undefined);
        else if (transport && typeof transport.close === 'function') await withTimeout(Promise.resolve(transport.close()), 3000, 'close timeout').catch(() => undefined);
      } catch {
        /* ignore */
      }
      if (this.generations.get(id) !== gen) return this.getServer(this.store.getMcpRow(id) ?? row);
      const msg = errorText(e);
      // 确保没有残留的 live 记录
      this.live.delete(id);
      this.setRuntime(id, { status: 'error', error: msg, tools: [], startedAt: null, pid: null });
      this.log(id, 'error', `启动失败：${msg}`);
      this.emit(id, 'runtime');
      return this.getServer(row);
    }
  }

  private handleLiveClosed(id: string, client: any): void {
    const live = this.live.get(id);
    if (!live || live.client !== client) return;
    this.live.delete(id);
    this.setRuntime(id, {
      status: 'error',
      error: 'MCP 服务连接已断开（进程退出或服务不可达），可手动重启',
      tools: [],
      startedAt: null,
      pid: null,
    });
    this.log(id, 'error', 'MCP 服务连接已断开');
    this.emit(id, 'runtime');
  }

  /** 停止服务（幂等）。silent 仅用于内部清理。 */
  async stop(id: string, silent = false): Promise<McpServer | null> {
    const row = this.store.getMcpRow(id);
    this.generations.set(id, (this.generations.get(id) ?? 0) + 1);
    const live = this.live.get(id);
    if (live) this.live.delete(id);
    if (live) {
      try {
        const clientRef = live.client;
        if (clientRef) clientRef.onclose = undefined;
        await withTimeout(Promise.resolve(live.client.close()), 5000, 'close timeout').catch(() => undefined);
      } catch {
        /* ignore */
      }
    }
    if (row || !silent) {
      const prev = this.getRuntime(id);
      this.setRuntime(id, { status: 'stopped', error: null, tools: [], startedAt: null, pid: null });
      if (row && !silent && live) this.log(id, 'info', '已停止');
      if (row) {
        void prev;
        this.emit(id, 'runtime');
      }
    } else {
      this.runtimes.delete(id);
    }
    return row ? this.getServer(row) : null;
  }

  async restart(id: string): Promise<McpServer> {
    const row = this.store.getMcpRow(id);
    if (!row) throw new NotFoundError('MCP 服务不存在');
    if (!row.enabled) throw new BadRequestError('该 MCP 服务已停用，请先启用后再重启');
    await this.stop(id, true);
    return this.start(id);
  }

  /** 删除前清理：停止并丢弃日志与运行时。 */
  remove(id: string): void {
    this.generations.set(id, (this.generations.get(id) ?? 0) + 1);
    const live = this.live.get(id);
    if (live) {
      this.live.delete(id);
      try {
        if (live.client) live.client.onclose = undefined;
        void Promise.resolve(live.client.close()).catch(() => undefined);
      } catch {
        /* ignore */
      }
    }
    this.runtimes.delete(id);
    this.logs.delete(id);
  }

  /** 关闭全部：用于进程退出。 */
  async shutdown(): Promise<void> {
    for (const id of [...this.live.keys()]) {
      await this.stop(id, true).catch(() => undefined);
    }
  }

  /** 当前可注入到模型上下文的工具名（仅全局启用且运行中的服务）。 */
  getEnabledRuntimeTools(): Array<{ serverId: string; slug: string; enabled: boolean; tools: ToolInfo[] }> {
    const rows = this.store.listMcpRows();
    return rows.map((r) => {
      const live = this.live.get(r.id);
      return { serverId: r.id, slug: r.slug, enabled: r.enabled, tools: live ? [...live.tools] : [] };
    });
  }

  isRunning(id: string): boolean {
    return this.live.has(id);
  }

  /** 调用工具：仅对启用且运行中的服务、已发现的工具生效；60s 超时，永远返回结果对象而非抛出。 */
  async callTool(
    serverId: string,
    toolName: string,
    args: Record<string, unknown>
  ): Promise<{ success: boolean; result?: string; error?: string; durationMs: number }> {
    const started = Date.now();
    const row = this.store.getMcpRow(serverId);
    if (!row) return { success: false, error: 'MCP 服务不存在', durationMs: Date.now() - started };
    if (!row.enabled) return { success: false, error: 'MCP 服务已停用', durationMs: Date.now() - started };
    const live = this.live.get(serverId);
    if (!live) return { success: false, error: `MCP 服务「${row.name}」未运行，请先在 MCP 页面启动`, durationMs: Date.now() - started };
    if (!live.tools.some((t) => t.name === toolName)) {
      return { success: false, error: `MCP 服务「${row.name}」没有提供工具 ${toolName}`, durationMs: Date.now() - started };
    }
    try {
      const res: any = await withTimeout(
        live.client.callTool({ name: toolName, arguments: args ?? {} }),
        MCP_CALL_TIMEOUT_MS,
        `工具调用超时（${MCP_CALL_TIMEOUT_MS / 1000}s）`
      );
      const durationMs = Date.now() - started;
      const text = flattenToolResult(res);
      if (res?.isError) {
        const err = (text || 'MCP 工具返回错误').slice(0, 20000);
        return { success: false, error: err, durationMs };
      }
      return { success: true, result: text.slice(0, 40000), durationMs };
    } catch (e: any) {
      const msg = errorText(e);
      this.log(serverId, 'warn', `工具 ${toolName} 调用失败：${msg}`);
      return { success: false, error: msg, durationMs: Date.now() - started };
    }
  }
}

/** 导入 OpenCode 候选为本地 MCP 配置（enabled=true, autoStart=false），不启动。 */
export function importOpencodeServers(store: WebStore, names?: string[]): McpServerRow[] {
  const view = readOpencodeMcp(store);
  const wanted = Array.isArray(names) ? new Set(names) : null;
  const imported: McpServerRow[] = [];
  for (const c of view.candidates) {
    if (c.alreadyExists) continue;
    if (wanted && !wanted.has(c.name)) continue;
    const body: any = {
      name: c.name,
      transport: c.transport,
      command: c.command,
      args: c.args,
      cwd: c.cwd,
      env: c.env,
      url: c.url,
      headers: c.headers,
      enabled: true,
      autoStart: false,
    };
    try {
      const row = buildMcpRow(store, body);
      store.insertMcp(row);
      imported.push(row);
    } catch (e) {
      if (e instanceof HttpError) continue;
      throw e;
    }
  }
  return imported;
}
