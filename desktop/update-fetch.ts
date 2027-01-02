/**
 * 桌面端更新传输适配层：按系统代理在三条传输栈之间选择——
 * - node 直连：Node 全局 fetch（无代理 / DIRECT）；
 * - node-proxy：Node 内置 http/https/tls 自实现 HTTP 代理 CONNECT 隧道 + Node 流式（HTTP/HTTPS 代理）；
 * - chromium：Electron net.fetch（Chromium 网络栈，用于 SOCKS 代理或无法用 HTTP 隧道实现的规则）。
 * 纯逻辑、依赖注入，不直接 import electron，便于离线测试；不依赖第三方包。
 */
import * as http from 'http';
import * as net from 'net';
import * as tls from 'tls';
import * as zlib from 'zlib';
import type { FetchLike, FetchResponseLike } from './updater';

export interface UpdateTransportCaps {
  kind: 'node' | 'node-proxy' | 'chromium';
  /** 该传输同一 host 可用的最大并行连接数：node / node-proxy 为 Infinity；chromium 为 6。 */
  maxConnectionsPerHost: number;
  /** 该传输是否可靠响应 init.signal 的 abort：node / node-proxy 为 true；chromium 为 false。 */
  honorsAbortSignal: boolean;
}

export interface UpdateFetchLike extends FetchLike {
  /** 按 resolveProxy 结果解析该 URL 实际会走的传输能力（不发起网络请求）。 */
  transportCaps(url: string): Promise<UpdateTransportCaps>;
  /** 主传输失败时的备选传输（另一个栈）；退化模式不提供。 */
  alternates?: FetchLike[];
}

/** 经代理建立 TLS 隧道时可注入的 TLS 选项（测试用自签 CA）；默认使用系统证书。 */
export interface UpdateTlsOptions {
  ca?: string | Buffer | Array<string | Buffer>;
  rejectUnauthorized?: boolean;
  servername?: string;
  minVersion?: tls.SecureVersion;
  maxVersion?: tls.SecureVersion;
}

export interface UpdateFetchDeps {
  /** Electron net.fetch；非 Electron 环境或测试可省略。 */
  netFetch?: (url: string, init?: any) => Promise<any>;
  /** 通常为 session.defaultSession.resolveProxy；返回 Chromium 代理判定字符串。 */
  resolveProxy?: (url: string) => Promise<string>;
  /** Node 全局 fetch（直连）。 */
  nodeFetch: FetchLike;
  /** 测试用时钟，默认 Date.now。 */
  now?: () => number;
  /** 每个 origin 代理判定的缓存时长，默认 30000ms。 */
  proxyCacheTtlMs?: number;
  /** 经代理建立 TLS 隧道时的附加选项（测试注入自签 CA）。 */
  tlsOptions?: UpdateTlsOptions;
  /** 连接代理 / 隧道握手 / 等响应头的超时毫秒数，默认 15000；<=0 关闭。 */
  proxyConnectTimeoutMs?: number;
  /** 单个请求最多跟随的重定向跳数，默认 5。 */
  maxRedirects?: number;
}

/** 适配后的响应体：可异步迭代产出 Uint8Array/Buffer，且总有 cancel()。 */
export interface ChunkStreamLike extends AsyncIterable<any> {
  cancel(): any;
}

const DEFAULT_PROXY_CACHE_TTL_MS = 30000;
const DEFAULT_PROXY_TIMEOUT_MS = 15000;
const DEFAULT_MAX_REDIRECTS = 5;
const CHROMIUM_MAX_CONNECTIONS_PER_HOST = 6;

/** 解析 resolveProxy 返回值：DIRECT 之前的 PROXY/HTTPS/SOCKS/SOCKS5 项视为使用代理。 */
export function proxyRuleUsesProxy(rule: string): boolean {
  const text = typeof rule === 'string' ? rule : '';
  for (const raw of text.split(';')) {
    const entry = raw.trim();
    if (!entry) continue;
    const upper = entry.toUpperCase();
    if (/^DIRECT(\s|$)/.test(upper)) return false;
    if (/^(PROXY|HTTPS|SOCKS5|SOCKS|SOCKS4)\s/.test(upper)) return true;
  }
  return false;
}

function makeCancel(body: any): () => Promise<void> {
  const cancelFn = body && typeof body.cancel === 'function' ? body.cancel.bind(body) : null;
  const destroyFn = body && typeof body.destroy === 'function' ? body.destroy.bind(body) : null;
  return async () => {
    try {
      if (cancelFn) {
        await cancelFn();
        return;
      }
      if (destroyFn) await destroyFn();
    } catch {
      /* 释放失败不阻断调用方 */
    }
  };
}

function wrapAsyncIterable(body: any): ChunkStreamLike {
  return {
    [Symbol.asyncIterator]: () => body[Symbol.asyncIterator](),
    cancel: makeCancel(body),
  };
}

function fromReader(body: any): ChunkStreamLike {
  const reader = body.getReader();
  const iterate = async function* (): AsyncGenerator<any> {
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) return;
        if (value !== undefined && value !== null) yield value;
      }
    } finally {
      try {
        if (typeof reader.releaseLock === 'function') reader.releaseLock();
      } catch {
        /* ignore */
      }
    }
  };
  return {
    [Symbol.asyncIterator]: () => iterate(),
    cancel: async () => {
      try {
        if (typeof reader.cancel === 'function') await reader.cancel();
      } catch {
        /* ignore */
      }
      try {
        if (typeof reader.releaseLock === 'function') reader.releaseLock();
      } catch {
        /* ignore */
      }
    },
  };
}

function fromNodeReadable(body: any): ChunkStreamLike {
  const iterate = async function* (): AsyncGenerator<any> {
    const chunks: any[] = [];
    let ended = false;
    let failure: any = null;
    let wake: (() => void) | null = null;
    const notify = () => {
      const w = wake;
      wake = null;
      if (w) w();
    };
    const onData = (chunk: any) => {
      chunks.push(chunk);
      notify();
    };
    const onEnd = () => {
      ended = true;
      notify();
    };
    const onError = (err: any) => {
      failure = err || new Error('stream error');
      ended = true;
      notify();
    };
    const cleanup = () => {
      for (const [name, fn] of [['data', onData], ['end', onEnd], ['error', onError]] as const) {
        try {
          body.removeListener?.(name, fn);
        } catch {
          /* ignore */
        }
      }
    };
    body.on('data', onData);
    body.on('end', onEnd);
    body.on('error', onError);
    try {
      while (true) {
        if (chunks.length) {
          yield chunks.shift();
          continue;
        }
        if (failure) throw failure;
        if (ended) return;
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }
    } finally {
      cleanup();
    }
  };
  return { [Symbol.asyncIterator]: () => iterate(), cancel: makeCancel(body) };
}

function augmentPlainBody(body: any): ChunkStreamLike {
  try {
    if (typeof body[Symbol.asyncIterator] !== 'function') {
      Object.defineProperty(body, Symbol.asyncIterator, {
        value: async function* (): AsyncGenerator<any> {},
        enumerable: false,
        configurable: true,
        writable: true,
      });
    }
    if (typeof body.cancel !== 'function') {
      Object.defineProperty(body, 'cancel', {
        value: makeCancel(body),
        enumerable: false,
        configurable: true,
        writable: true,
      });
    }
  } catch {
    /* 冻结对象无法扩展 */
  }
  if (typeof body[Symbol.asyncIterator] === 'function' && typeof body.cancel === 'function') {
    return body as ChunkStreamLike;
  }
  return {
    [Symbol.asyncIterator]: async function* (): AsyncGenerator<any> {},
    cancel: makeCancel(body),
  };
}

/** 把 web ReadableStream / async iterable / Node Readable / 带 cancel 的普通对象统一成可异步迭代且带 cancel 的流。 */
export function toChunkStream(body: any): ChunkStreamLike | null {
  if (body === null || body === undefined) return null;
  if (typeof body !== 'object' && typeof body !== 'function') return null;
  if (typeof body[Symbol.asyncIterator] === 'function') {
    if (typeof body.cancel === 'function') return body as ChunkStreamLike;
    return wrapAsyncIterable(body);
  }
  if (typeof body.getReader === 'function') return fromReader(body);
  if (typeof body.on === 'function' && (typeof body.read === 'function' || typeof body.pipe === 'function')) {
    return fromNodeReadable(body);
  }
  if (typeof body.cancel === 'function' || typeof body.destroy === 'function') return augmentPlainBody(body);
  return null;
}

function toHeadersLike(raw: any): { get(name: string): string | null } {
  if (raw && typeof raw.get === 'function') {
    // 优先委托原生 get（Electron / MDN Headers 本就大小写不敏感）；若取不到且对象可枚举，
    // 回退到自建的小写索引，兼容大小写敏感的 get 实现。
    let fallback: Map<string, string> | null = null;
    const buildFallback = (): Map<string, string> => {
      if (fallback) return fallback;
      fallback = new Map<string, string>();
      try {
        if (typeof raw.forEach === 'function') {
          raw.forEach((value: any, key: any) => {
            if (value !== undefined && value !== null) fallback!.set(String(key).toLowerCase(), String(value));
          });
        } else if (typeof raw[Symbol.iterator] === 'function') {
          for (const pair of raw as Iterable<any>) {
            if (pair) fallback.set(String(pair[0]).toLowerCase(), String(pair[1]));
          }
        }
      } catch {
        /* ignore */
      }
      return fallback;
    };
    return {
      get: (name: string) => {
        try {
          const value = raw.get(name);
          if (value !== undefined && value !== null) return String(value);
        } catch {
          /* fall through */
        }
        return buildFallback().get(String(name).toLowerCase()) ?? null;
      },
    };
  }
  const map = new Map<string, string>();
  if (raw && typeof raw === 'object') {
    if (typeof raw[Symbol.iterator] === 'function') {
      try {
        for (const pair of raw as Iterable<any>) {
          if (!pair) continue;
          map.set(String(pair[0]).toLowerCase(), String(pair[1]));
        }
      } catch {
        /* ignore */
      }
    } else {
      for (const [key, value] of Object.entries(raw)) {
        if (value === undefined || value === null) continue;
        map.set(key.toLowerCase(), Array.isArray(value) ? value.join(', ') : String(value));
      }
    }
  }
  return { get: (name: string) => map.get(String(name).toLowerCase()) ?? null };
}

function originOf(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return String(url || '');
  }
}

/**
 * 包装 net.fetch 响应为 FetchResponseLike。
 * body 用惰性 getter：whatwg 流一旦 getReader() 就被锁定，提前取会破坏 text()/json()（检查更新与取清单路径）。
 */
function wrapNetResponse(raw: any): FetchResponseLike {
  const status = Number(raw && raw.status) || 0;
  const ok = raw && typeof raw.ok === 'boolean' ? raw.ok : status >= 200 && status < 300;
  let bodyResolved = false;
  let bodyStream: ChunkStreamLike | null = null;
  return {
    ok,
    status,
    headers: toHeadersLike(raw && raw.headers),
    get body() {
      if (!bodyResolved) {
        bodyResolved = true;
        try {
          bodyStream = toChunkStream(raw ? raw.body : null);
        } catch {
          bodyStream = null;
        }
      }
      return bodyStream;
    },
    text: async () => {
      if (raw && typeof raw.text === 'function') return await raw.text();
      return '';
    },
    json: async () => {
      if (raw && typeof raw.json === 'function') return await raw.json();
      return {};
    },
  };
}

// ------------------------------------------------------------ 代理规则解析与传输能力

interface ProxyEndpoint {
  host: string;
  port: number;
  scheme: 'http' | 'https';
}

export type ProxyRoute =
  | { kind: 'direct' }
  | { kind: 'http-proxy'; proxy: ProxyEndpoint }
  | { kind: 'chromium'; reason: string };

function stripIpv6Brackets(host: string): string {
  const text = String(host || '');
  return text.startsWith('[') && text.endsWith(']') ? text.slice(1, -1) : text;
}

function parseProxyEndpoint(raw: string): ProxyEndpoint | null {
  const text = String(raw || '').trim();
  if (!text) return null;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) {
    try {
      const parsed = new URL(text);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
      const port = Number(parsed.port) || (parsed.protocol === 'https:' ? 443 : 80);
      if (!parsed.hostname || !Number.isFinite(port) || port <= 0 || port > 65535) return null;
      return {
        host: stripIpv6Brackets(parsed.hostname),
        port,
        scheme: parsed.protocol === 'https:' ? 'https' : 'http',
      };
    } catch {
      return null;
    }
  }
  const bracketed = /^\[([^\]]+)\]:(\d+)$/.exec(text);
  const plain = bracketed ? null : /^([^\s:]+):(\d+)$/.exec(text);
  const host = bracketed ? bracketed[1] : plain ? plain[1] : '';
  const port = Number(bracketed ? bracketed[2] : plain ? plain[2] : NaN);
  if (!host || !Number.isFinite(port) || port <= 0 || port > 65535) return null;
  return { host, port, scheme: 'http' };
}

/** 把 Chromium resolveProxy 的规则串解析成传输路线：HTTP(S) 代理可走 Node 隧道，SOCKS/未知交给 Chromium。 */
export function parseProxyRule(rule: string): ProxyRoute {
  const text = typeof rule === 'string' ? rule : '';
  for (const raw of text.split(';')) {
    const entry = raw.trim();
    if (!entry) continue;
    const match = /^([A-Za-z][A-Za-z0-9_-]*)(?:\s+(.*))?$/.exec(entry);
    if (!match) return { kind: 'chromium', reason: `无法识别的代理规则：${entry}` };
    const token = match[1].toUpperCase();
    const arg = (match[2] || '').trim();
    if (token === 'DIRECT') return { kind: 'direct' };
    if (token === 'PROXY' || token === 'HTTPS') {
      const endpoint = parseProxyEndpoint(arg);
      if (!endpoint) return { kind: 'chromium', reason: `代理地址无法解析：${entry}` };
      return {
        kind: 'http-proxy',
        proxy: {
          host: endpoint.host,
          port: endpoint.port,
          scheme: endpoint.scheme === 'https' || token === 'HTTPS' ? 'https' : 'http',
        },
      };
    }
    if (token === 'SOCKS' || token === 'SOCKS4' || token === 'SOCKS5') {
      return { kind: 'chromium', reason: `${token} 代理交给 Chromium 网络栈` };
    }
    return { kind: 'chromium', reason: `不支持的代理规则：${entry}` };
  }
  return { kind: 'direct' };
}

interface ResolvedTransport {
  caps: UpdateTransportCaps;
  proxy?: ProxyEndpoint;
}

const CAPS_NODE: UpdateTransportCaps = {
  kind: 'node',
  maxConnectionsPerHost: Infinity,
  honorsAbortSignal: true,
};
const CAPS_NODE_PROXY: UpdateTransportCaps = {
  kind: 'node-proxy',
  maxConnectionsPerHost: Infinity,
  honorsAbortSignal: true,
};
const CAPS_CHROMIUM: UpdateTransportCaps = {
  kind: 'chromium',
  maxConnectionsPerHost: CHROMIUM_MAX_CONNECTIONS_PER_HOST,
  honorsAbortSignal: false,
};

function copyCaps(caps: UpdateTransportCaps): UpdateTransportCaps {
  return { kind: caps.kind, maxConnectionsPerHost: caps.maxConnectionsPerHost, honorsAbortSignal: caps.honorsAbortSignal };
}

function transportForRoute(route: ProxyRoute): ResolvedTransport {
  if (route.kind === 'http-proxy') return { caps: CAPS_NODE_PROXY, proxy: route.proxy };
  if (route.kind === 'chromium') return { caps: CAPS_CHROMIUM };
  return { caps: CAPS_NODE };
}

// ------------------------------------------------------------ Node 代理隧道传输（仅用 Node 内置模块）

interface NodeProxyContext {
  proxy: ProxyEndpoint;
  tlsOptions?: UpdateTlsOptions;
  connectTimeoutMs: number;
  maxRedirects: number;
}

function makeAbortError(signal?: AbortSignal): Error {
  const reason: any = signal ? (signal as any).reason : undefined;
  if (reason instanceof Error) return reason;
  const err = new Error(typeof reason === 'string' && reason ? reason : 'The operation was aborted');
  err.name = 'AbortError';
  return err;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal && signal.aborted) throw makeAbortError(signal);
}

function destroyQuietly(target: any): void {
  try {
    if (target && typeof target.destroy === 'function') target.destroy();
  } catch {
    /* 释放失败不阻断 */
  }
}

function formatHostHeader(host: string, port: number, defaultPort: number): string {
  const hostText = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  return port === defaultPort ? hostText : `${hostText}:${port}`;
}

function connectTcp(host: string, port: number, timeoutMs: number, signal?: AbortSignal): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) {
      reject(makeAbortError(signal));
      return;
    }
    const socket = net.connect({ host, port });
    // 持久 noop 监听器：后续主动 destroy 时 socket 的 error 事件不会变成未捕获异常。
    socket.on('error', () => {});
    let settled = false;
    let timer: NodeJS.Timeout | null = null;
    function cleanup(): void {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (signal) signal.removeEventListener('abort', onAbort);
      socket.removeListener('connect', onConnect);
      socket.removeListener('error', onFail);
    }
    function onFail(err: any): void {
      if (settled) return;
      settled = true;
      cleanup();
      destroyQuietly(socket);
      reject(err instanceof Error ? err : new Error(String(err)));
    }
    function onAbort(): void {
      onFail(makeAbortError(signal));
    }
    function onConnect(): void {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(socket);
    }
    socket.once('connect', onConnect);
    socket.once('error', onFail);
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    if (timeoutMs > 0) {
      timer = setTimeout(() => onFail(new Error(`连接代理 ${host}:${port} 超时`)), timeoutMs);
    }
  });
}

function wrapClientTls(
  socket: net.Socket,
  host: string,
  tlsOptions: UpdateTlsOptions | undefined,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<tls.TLSSocket> {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) {
      destroyQuietly(socket);
      reject(makeAbortError(signal));
      return;
    }
    let settled = false;
    let timer: NodeJS.Timeout | null = null;
    const options: tls.ConnectionOptions = {
      socket,
      servername: tlsOptions && tlsOptions.servername !== undefined
        ? tlsOptions.servername
        : net.isIP(host) ? undefined : host,
    };
    if (tlsOptions) {
      if (tlsOptions.ca !== undefined) options.ca = tlsOptions.ca;
      if (tlsOptions.rejectUnauthorized !== undefined) options.rejectUnauthorized = tlsOptions.rejectUnauthorized;
      if (tlsOptions.minVersion !== undefined) options.minVersion = tlsOptions.minVersion;
      if (tlsOptions.maxVersion !== undefined) options.maxVersion = tlsOptions.maxVersion;
    }
    let tlsSocket: tls.TLSSocket;
    try {
      tlsSocket = tls.connect(options);
    } catch (err) {
      destroyQuietly(socket);
      reject(err);
      return;
    }
    tlsSocket.on('error', () => {});
    function cleanup(): void {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (signal) signal.removeEventListener('abort', onAbort);
      tlsSocket.removeListener('secureConnect', onSecure);
      tlsSocket.removeListener('error', onFail);
    }
    function onFail(err: any): void {
      if (settled) return;
      settled = true;
      cleanup();
      destroyQuietly(tlsSocket);
      destroyQuietly(socket);
      reject(err instanceof Error ? err : new Error(String(err)));
    }
    function onAbort(): void {
      onFail(makeAbortError(signal));
    }
    function onSecure(): void {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(tlsSocket);
    }
    tlsSocket.once('secureConnect', onSecure);
    tlsSocket.once('error', onFail);
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    if (timeoutMs > 0) {
      timer = setTimeout(() => onFail(new Error(`与 ${host} 的 TLS 握手超时`)), timeoutMs);
    }
  });
}

/** 读取代理对 CONNECT 的响应头（到 \r\n\r\n 为止），返回状态码与可能多读出的字节。 */
function readConnectResponse(
  socket: net.Socket | tls.TLSSocket,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<{ status: number; rest: Buffer }> {
  const MAX_HEAD_BYTES = 32 * 1024;
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) {
      reject(makeAbortError(signal));
      return;
    }
    let buffer = Buffer.alloc(0);
    let settled = false;
    let timer: NodeJS.Timeout | null = null;
    function cleanup(): void {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (signal) signal.removeEventListener('abort', onAbort);
      socket.removeListener('data', onData);
      socket.removeListener('error', onFail);
      socket.removeListener('close', onClose);
    }
    function onFail(err: any): void {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err instanceof Error ? err : new Error(String(err)));
    }
    function onAbort(): void {
      onFail(makeAbortError(signal));
    }
    function onClose(): void {
      onFail(new Error('代理在 CONNECT 握手期间关闭了连接'));
    }
    function onData(chunk: Buffer | string): void {
      if (settled) return;
      buffer = Buffer.concat([buffer, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
      const idx = buffer.indexOf('\r\n\r\n');
      if (idx < 0) {
        if (buffer.length > MAX_HEAD_BYTES) onFail(new Error('代理 CONNECT 响应头过大'));
        return;
      }
      const headText = buffer.subarray(0, idx).toString('latin1');
      const rest = buffer.subarray(idx + 4);
      const statusLine = (headText.split('\r\n')[0] || '').trim();
      const match = /^HTTP\/\d(?:\.\d)?\s+(\d{3})/.exec(statusLine);
      if (!match) {
        onFail(new Error(`代理 CONNECT 响应异常：${statusLine.slice(0, 80)}`));
        return;
      }
      settled = true;
      cleanup();
      resolve({ status: Number(match[1]), rest });
    }
    socket.on('data', onData);
    socket.once('error', onFail);
    socket.once('close', onClose);
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    if (timeoutMs > 0) {
      timer = setTimeout(() => onFail(new Error('等待代理 CONNECT 响应超时')), timeoutMs);
    }
  });
}

/** 与代理建立 TCP（HTTPS 代理再叠加 TLS）连接。 */
async function openProxySocket(
  proxy: ProxyEndpoint,
  ctx: NodeProxyContext,
  signal?: AbortSignal
): Promise<net.Socket | tls.TLSSocket> {
  const raw = await connectTcp(proxy.host, proxy.port, ctx.connectTimeoutMs, signal);
  if (proxy.scheme !== 'https') return raw;
  try {
    return await wrapClientTls(raw, proxy.host, ctx.tlsOptions, ctx.connectTimeoutMs, signal);
  } catch (err) {
    destroyQuietly(raw);
    throw err;
  }
}

/** 经 HTTP(S) 代理建立到目标 https 站点的 CONNECT 隧道，并在隧道上完成与目标站点的 TLS 握手。 */
async function openTlsTunnel(
  proxy: ProxyEndpoint,
  targetHost: string,
  targetPort: number,
  ctx: NodeProxyContext,
  signal?: AbortSignal
): Promise<tls.TLSSocket> {
  const baseSocket = await openProxySocket(proxy, ctx, signal);
  try {
    const authority = `${targetHost.includes(':') ? `[${targetHost}]` : targetHost}:${targetPort}`;
    const head = [
      `CONNECT ${authority} HTTP/1.1`,
      `Host: ${authority}`,
      'Proxy-Connection: keep-alive',
      'User-Agent: StarUp-Updater',
      '',
      '',
    ].join('\r\n');
    await new Promise<void>((resolve, reject) => {
      try {
        baseSocket.write(head, 'latin1', (err?: Error | null) => {
          if (err) reject(err);
          else resolve();
        });
      } catch (err) {
        reject(err);
      }
    });
    const response = await readConnectResponse(baseSocket, ctx.connectTimeoutMs, signal);
    if (response.status !== 200) {
      throw new Error(`代理 CONNECT 失败：HTTP ${response.status}`);
    }
    baseSocket.pause();
    if (response.rest.length) baseSocket.unshift(response.rest);
    return await wrapClientTls(baseSocket as net.Socket, targetHost, ctx.tlsOptions, ctx.connectTimeoutMs, signal);
  } catch (err) {
    destroyQuietly(baseSocket);
    throw err;
  }
}

function decodeBody(buf: Buffer, encoding: string | null): string {
  const enc = String(encoding || '').trim().toLowerCase();
  try {
    if (enc === 'gzip' || enc === 'x-gzip') return zlib.gunzipSync(buf).toString('utf8');
    if (enc === 'deflate') return zlib.inflateSync(buf).toString('utf8');
    if (enc === 'br') return zlib.brotliDecompressSync(buf).toString('utf8');
  } catch {
    /* 解压失败按原始字节返回 */
  }
  return buf.toString('utf8');
}

/** 把 Node IncomingMessage 包装成带背压的 ChunkStreamLike；cancel()/提前 break 会立刻销毁 socket。 */
function createNodeResponseBody(
  res: http.IncomingMessage,
  socket: net.Socket,
  finish: () => void
): ChunkStreamLike {
  let closed = false;
  function close(): void {
    if (closed) return;
    closed = true;
    try {
      res.destroy();
    } catch {
      /* ignore */
    }
    destroyQuietly(socket);
    try {
      finish();
    } catch {
      /* ignore */
    }
  }
  const iterate = async function* (): AsyncGenerator<Buffer> {
    const iterator: AsyncIterator<any> = (res as any)[Symbol.asyncIterator]();
    try {
      while (true) {
        const step = await iterator.next();
        if (step.done) return;
        const value = step.value;
        if (value === undefined || value === null) continue;
        yield Buffer.isBuffer(value) ? value : Buffer.from(value);
      }
    } finally {
      try {
        if (typeof iterator.return === 'function') await iterator.return();
      } catch {
        /* ignore */
      }
      close();
    }
  };
  return {
    [Symbol.asyncIterator]: () => iterate(),
    cancel: async () => {
      close();
    },
  };
}

function normalizeHeaders(raw: any): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const [key, value] of Object.entries(raw)) {
    if (value === undefined || value === null) continue;
    out[key] = Array.isArray(value) ? value.join(', ') : String(value);
  }
  return out;
}

function stripSensitiveHeaders(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    const lower = key.toLowerCase();
    if (lower === 'authorization' || lower === 'cookie' || lower === 'proxy-authorization') continue;
    out[key] = value;
  }
  return out;
}

async function performRequest(
  url: string,
  method: string,
  headers: Record<string, string>,
  ctx: NodeProxyContext,
  signal?: AbortSignal
): Promise<FetchResponseLike> {
  throwIfAborted(signal);
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`无效的请求地址：${url}`);
  }
  const isHttps = parsed.protocol === 'https:';
  if (!isHttps && parsed.protocol !== 'http:') throw new Error(`不支持的协议：${parsed.protocol}`);
  const targetHost = stripIpv6Brackets(parsed.hostname);
  const targetPort = Number(parsed.port) || (isHttps ? 443 : 80);

  const requestHeaders: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers || {})) {
    if (value === undefined || value === null) continue;
    const lower = key.toLowerCase();
    if (lower === 'host' || lower === 'connection' || lower === 'proxy-connection') continue;
    requestHeaders[key] = String(value);
  }
  if (!Object.keys(requestHeaders).some((k) => k.toLowerCase() === 'accept-encoding')) {
    requestHeaders['Accept-Encoding'] = 'identity';
  }
  requestHeaders['Host'] = formatHostHeader(targetHost, targetPort, isHttps ? 443 : 80);

  let socket: net.Socket;
  let requestPath: string;
  if (isHttps) {
    socket = await openTlsTunnel(ctx.proxy, targetHost, targetPort, ctx, signal);
    requestPath = `${parsed.pathname || '/'}${parsed.search || ''}`;
  } else {
    socket = await openProxySocket(ctx.proxy, ctx, signal);
    requestPath = `${parsed.protocol}//${parsed.host}${parsed.pathname || '/'}${parsed.search || ''}`;
  }
  throwIfAborted(signal);
  if (socket.destroyed) throw new Error('下载连接在发送请求前已关闭');

  const state: { res: http.IncomingMessage | null } = { res: null };
  const req = await new Promise<http.ClientRequest>((resolve, reject) => {
    const clientReq = http.request({
      method,
      path: requestPath,
      headers: requestHeaders,
      host: targetHost,
      port: targetPort,
      setHost: false,
      createConnection: () => socket,
    } as http.RequestOptions);
    // 持久 noop 监听器：abort/失败路径 destroy 请求时不会产生未捕获的 'error' 事件。
    clientReq.on('error', () => {});
    socket.on('error', () => {});
    let settled = false;
    let timer: NodeJS.Timeout | null = null;
    const cleanup = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (signal) signal.removeEventListener('abort', onAbort);
      clientReq.removeListener('response', onResponse);
      clientReq.removeListener('error', onError);
      socket.removeListener('error', onError);
      socket.removeListener('close', onSocketClose);
    };
    const fail = (err: any) => {
      if (settled) return;
      settled = true;
      cleanup();
      destroyQuietly(clientReq);
      destroyQuietly(socket);
      reject(err instanceof Error ? err : new Error(String(err)));
    };
    const onAbort = () => fail(makeAbortError(signal));
    const onError = (err: any) => fail(err);
    const onSocketClose = () => fail(new Error('连接在收到响应前已关闭'));
    const onResponse = (response: http.IncomingMessage) => {
      if (settled) {
        destroyQuietly(response);
        return;
      }
      settled = true;
      cleanup();
      state.res = response;
      resolve(clientReq);
    };
    clientReq.once('response', onResponse);
    clientReq.once('error', onError);
    socket.once('error', onError);
    socket.once('close', onSocketClose);
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    if (ctx.connectTimeoutMs > 0) {
      timer = setTimeout(() => fail(new Error('等待服务器响应头超时')), ctx.connectTimeoutMs);
    }
    if (signal && signal.aborted) {
      fail(makeAbortError(signal));
      return;
    }
    try {
      clientReq.end();
    } catch (err) {
      fail(err);
    }
  });
  if (!state.res) throw new Error('未收到服务器响应');
  const response: http.IncomingMessage = state.res;

  const status = Number(response.statusCode) || 0;
  const bodyless = method === 'HEAD' || status === 204 || status === 304;
  let released = false;
  // 响应头阶段结束后，请求层错误只用于防止 unhandled error；响应体错误由异步迭代器感知。
  req.on('error', () => {});
  response.on('error', () => {});
  const finish = () => {
    if (released) return;
    released = true;
    if (signal) signal.removeEventListener('abort', onBodyAbort);
    destroyQuietly(response);
    destroyQuietly(socket);
  };
  const onBodyAbort = () => {
    const err = makeAbortError(signal);
    try {
      response.destroy(err);
    } catch {
      /* ignore */
    }
    destroyQuietly(socket);
  };
  if (bodyless) {
    finish();
    return {
      ok: status >= 200 && status < 300,
      status,
      headers: toHeadersLike(response.headers),
      body: null,
      text: async () => '',
      json: async () => ({}),
    };
  }
  if (signal) {
    if (signal.aborted) onBodyAbort();
    else signal.addEventListener('abort', onBodyAbort, { once: true });
  }

  const headersLike = toHeadersLike(response.headers);
  let bodyStream: ChunkStreamLike | null = null;
  const getBody = (): ChunkStreamLike => {
    if (!bodyStream) bodyStream = createNodeResponseBody(response, socket, finish);
    return bodyStream;
  };
  const text = async (): Promise<string> => {
    const stream = getBody();
    const chunks: Buffer[] = [];
    for await (const chunk of stream) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    return decodeBody(Buffer.concat(chunks), headersLike.get('content-encoding'));
  };
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: headersLike,
    get body() {
      return getBody();
    },
    text,
    json: async () => JSON.parse(await text()),
  };
}

/** node-proxy 传输：发请求并手动跟随 3xx（最多 maxRedirects 跳，跨 origin 剥离敏感头）。 */
async function nodeProxyFetch(startUrl: string, init: any, ctx: NodeProxyContext): Promise<FetchResponseLike> {
  const signal: AbortSignal | undefined = init && init.signal ? init.signal : undefined;
  const redirectMode = init && init.redirect ? String(init.redirect) : 'follow';
  let url = startUrl;
  let method = String((init && init.method) || 'GET').toUpperCase();
  let headers = normalizeHeaders(init && init.headers);
  for (let hop = 0; ; hop += 1) {
    throwIfAborted(signal);
    const res = await performRequest(url, method, headers, ctx, signal);
    const status = res.status;
    const isRedirect = status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
    const location = res.headers.get('location');
    if (!isRedirect || !location) return res;
    if (redirectMode === 'manual') return res;
    if (redirectMode === 'error') {
      await cancelQuietly(res);
      throw new Error(`重定向被拒绝：HTTP ${status}`);
    }
    if (hop >= ctx.maxRedirects) {
      await cancelQuietly(res);
      throw new Error(`重定向次数超过上限（${ctx.maxRedirects}）`);
    }
    await cancelQuietly(res);
    let nextUrl: string;
    try {
      nextUrl = new URL(location, url).toString();
    } catch {
      throw new Error(`重定向地址无效：${location}`);
    }
    if (originOf(url) !== originOf(nextUrl)) headers = stripSensitiveHeaders(headers);
    if (status === 303 || ((status === 301 || status === 302) && method === 'POST')) {
      method = 'GET';
      for (const key of Object.keys(headers)) {
        const lower = key.toLowerCase();
        if (lower === 'content-length' || lower === 'content-type') delete headers[key];
      }
    }
    url = nextUrl;
  }
}

async function cancelQuietly(res: FetchResponseLike): Promise<void> {
  try {
    if (res && res.body && typeof res.body.cancel === 'function') await res.body.cancel();
  } catch {
    /* 释放失败不阻断重定向 */
  }
}

export function createUpdateFetch(deps: UpdateFetchDeps): UpdateFetchLike {
  const nodeFetch = deps.nodeFetch;
  const netFetch = deps.netFetch;
  const resolveProxy = deps.resolveProxy;
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now();
  const ttlRaw = Number(deps.proxyCacheTtlMs);
  const ttl =
    deps.proxyCacheTtlMs !== undefined && Number.isFinite(ttlRaw) && ttlRaw >= 0
      ? ttlRaw
      : DEFAULT_PROXY_CACHE_TTL_MS;
  const timeoutRaw = Number(deps.proxyConnectTimeoutMs);
  const connectTimeoutMs =
    deps.proxyConnectTimeoutMs !== undefined && Number.isFinite(timeoutRaw)
      ? Math.max(0, timeoutRaw)
      : DEFAULT_PROXY_TIMEOUT_MS;
  const maxRedirectsRaw = Number(deps.maxRedirects);
  const maxRedirects =
    deps.maxRedirects !== undefined && Number.isFinite(maxRedirectsRaw) && maxRedirectsRaw >= 0
      ? Math.floor(maxRedirectsRaw)
      : DEFAULT_MAX_REDIRECTS;

  // 缺少 netFetch 或 resolveProxy 时退化为 node 直连透传（不提供 alternates）。
  if (typeof netFetch !== 'function' || typeof resolveProxy !== 'function') {
    return Object.assign(
      async (url: string, init?: any) => nodeFetch(url, init),
      { transportCaps: async (): Promise<UpdateTransportCaps> => copyCaps(CAPS_NODE) }
    ) as UpdateFetchLike;
  }
  const netFetchFn = netFetch;
  const resolveProxyFn = resolveProxy;

  // 每个工厂独立的代理判定缓存（按 origin）。
  const transportCache = new Map<string, { transport: ResolvedTransport; at: number }>();

  async function resolveTransport(url: string): Promise<ResolvedTransport> {
    const origin = originOf(url);
    const cached = transportCache.get(origin);
    if (cached && now() - cached.at < ttl) return cached.transport;
    let rule = '';
    try {
      rule = String((await resolveProxyFn(url)) || '');
    } catch {
      // 解析失败视为无代理，不缓存失败结果，下次请求可恢复。
      return { caps: CAPS_NODE };
    }
    const transport = transportForRoute(parseProxyRule(rule));
    transportCache.set(origin, { transport, at: now() });
    return transport;
  }

  async function viaChromium(url: string, init?: any): Promise<FetchResponseLike> {
    // net.fetch 失败直接向上抛，不自动重试（下载内核已有重试逻辑）；init 原样透传。
    const raw = await netFetchFn(url, init);
    return wrapNetResponse(raw);
  }

  // 备选传输：对当前 URL 解析出的主传输取另一栈——主传输是 node / node-proxy 时走 Chromium；
  // 主传输是 Chromium（SOCKS/复杂规则）时走 node 直连。
  const alternateFetch: FetchLike = async (url, init) => {
    let resolved: ResolvedTransport;
    try {
      resolved = await resolveTransport(url);
    } catch {
      resolved = { caps: CAPS_NODE };
    }
    if (resolved.caps.kind === 'chromium') return nodeFetch(url, init);
    return viaChromium(url, init as any);
  };

  return Object.assign(
    async (url: string, init?: any): Promise<FetchResponseLike> => {
      let resolved: ResolvedTransport;
      try {
        resolved = await resolveTransport(url);
      } catch {
        resolved = { caps: CAPS_NODE };
      }
      if (resolved.caps.kind === 'chromium') return viaChromium(url, init);
      if (resolved.caps.kind === 'node-proxy' && resolved.proxy) {
        return nodeProxyFetch(url, init, {
          proxy: resolved.proxy,
          tlsOptions: deps.tlsOptions,
          connectTimeoutMs,
          maxRedirects,
        });
      }
      return nodeFetch(url, init);
    },
    {
      transportCaps: async (url: string): Promise<UpdateTransportCaps> => {
        const resolved = await resolveTransport(url);
        return copyCaps(resolved.caps);
      },
      alternates: [alternateFetch],
    }
  ) as UpdateFetchLike;
}
