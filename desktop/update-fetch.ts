/**
 * 桌面端更新传输适配层：按系统代理在 Electron net.fetch（Chromium 网络栈，遵循系统代理与证书）
 * 与 Node 全局 fetch（undici，直连）之间选择，并把 net.fetch 响应适配成 updater 的 FetchResponseLike。
 * 纯逻辑、依赖注入，不直接 import electron，便于离线测试。
 */
import type { FetchLike, FetchResponseLike } from './updater';

export interface UpdateFetchDeps {
  /** Electron net.fetch；非 Electron 环境或测试可省略。 */
  netFetch?: (url: string, init?: any) => Promise<any>;
  /** 通常为 session.defaultSession.resolveProxy；返回 Chromium 代理判定字符串。 */
  resolveProxy?: (url: string) => Promise<string>;
  /** 兜底：Node 全局 fetch。 */
  nodeFetch: FetchLike;
  /** 测试用时钟，默认 Date.now。 */
  now?: () => number;
  /** 每个 origin 代理判定的缓存时长，默认 30000ms。 */
  proxyCacheTtlMs?: number;
}

/** 适配后的响应体：可异步迭代产出 Uint8Array/Buffer，且总有 cancel()。 */
export interface ChunkStreamLike extends AsyncIterable<any> {
  cancel(): any;
}

const DEFAULT_PROXY_CACHE_TTL_MS = 30000;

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
      try {
        body.removeListener?.('data', onData);
      } catch {
        /* ignore */
      }
      try {
        body.removeListener?.('end', onEnd);
      } catch {
        /* ignore */
      }
      try {
        body.removeListener?.('error', onError);
      } catch {
        /* ignore */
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
        value: async function* (): AsyncGenerator<any> {
          /* 普通对象无字节可产出 */
        },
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
    [Symbol.asyncIterator]: async function* (): AsyncGenerator<any> {
      /* 无字节可产出 */
    },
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

function originOf(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return String(url || '');
  }
}

export function createUpdateFetch(deps: UpdateFetchDeps): FetchLike {
  const nodeFetch = deps.nodeFetch;
  const netFetch = deps.netFetch;
  const resolveProxy = deps.resolveProxy;
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now();
  const ttlRaw = Number(deps.proxyCacheTtlMs);
  const ttl =
    deps.proxyCacheTtlMs !== undefined && Number.isFinite(ttlRaw) && ttlRaw >= 0
      ? ttlRaw
      : DEFAULT_PROXY_CACHE_TTL_MS;

  // 缺少任一依赖时直接退化为 nodeFetch 透传。
  if (typeof netFetch !== 'function' || typeof resolveProxy !== 'function') {
    return (url, init) => nodeFetch(url, init);
  }
  const netFetchFn = netFetch;
  const resolveProxyFn = resolveProxy;

  // 每个工厂独立的代理判定缓存（按 origin）。
  const proxyCache = new Map<string, { usesProxy: boolean; at: number }>();

  async function originUsesProxy(url: string): Promise<boolean> {
    const origin = originOf(url);
    const cached = proxyCache.get(origin);
    if (cached && now() - cached.at < ttl) return cached.usesProxy;
    let rule = '';
    try {
      rule = String((await resolveProxyFn(url)) || '');
    } catch {
      // 解析失败视为无代理，不缓存失败结果，下次请求可恢复。
      return false;
    }
    const usesProxy = proxyRuleUsesProxy(rule);
    proxyCache.set(origin, { usesProxy, at: now() });
    return usesProxy;
  }

  return async (url, init) => {
    let useNet = false;
    try {
      useNet = await originUsesProxy(url);
    } catch {
      useNet = false;
    }
    if (useNet) {
      // net.fetch 失败直接向上抛，不自动重试（下载内核已有重试逻辑）；init 原样透传。
      const raw = await netFetchFn(url, init);
      return wrapNetResponse(raw);
    }
    return nodeFetch(url, init);
  };
}
