/**
 * 更新传输适配层：系统代理判定、net.fetch / node fetch 选择、代理判定缓存与响应体适配。
 * 离线测试：不访问网络、不启动 Electron。
 */
import { createUpdateFetch, proxyRuleUsesProxy, toChunkStream } from '../update-fetch';
import type { FetchLike, FetchResponseLike } from '../updater';

const AnyReadableStream: any = (globalThis as any).ReadableStream;

function headersOf(entries: Record<string, string>): { get(name: string): string | null } {
  const map = new Map<string, string>();
  for (const [key, value] of Object.entries(entries)) map.set(key.toLowerCase(), value);
  return { get: (name: string) => map.get(String(name).toLowerCase()) ?? null };
}

/** 模拟 net.fetch 的 Response：headers 按 Headers 规范大小写不敏感。 */
function mockNetResponse(
  body: any,
  options: { status?: number; headers?: Record<string, string>; text?: string; json?: any } = {}
): any {
  const status = options.status ?? 200;
  const rawHeaders = options.headers ?? {};
  const lowered = new Map<string, string>();
  for (const [key, value] of Object.entries(rawHeaders)) lowered.set(key.toLowerCase(), value);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get: (name: string) => lowered.get(String(name).toLowerCase()) ?? null,
      forEach: (cb: (value: string, key: string) => void) => {
        for (const [key, value] of lowered) cb(value, key);
      },
    },
    body,
    text: async () => options.text ?? '',
    json: async () => options.json ?? {},
  };
}

function okResponse(): FetchResponseLike {
  return {
    ok: true,
    status: 200,
    headers: headersOf({ 'content-type': 'application/json' }),
    body: null,
    text: async () => 'ok',
    json: async () => ({}),
  };
}

async function collect(iterable: AsyncIterable<any>): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of iterable) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return Buffer.concat(chunks);
}

describe('proxyRuleUsesProxy', () => {
  test('DIRECT 与空串判定为不使用代理', () => {
    expect(proxyRuleUsesProxy('DIRECT')).toBe(false);
    expect(proxyRuleUsesProxy('direct')).toBe(false);
    expect(proxyRuleUsesProxy('')).toBe(false);
    expect(proxyRuleUsesProxy('   ')).toBe(false);
    expect(proxyRuleUsesProxy('; ;direct ;')).toBe(false);
  });

  test('存在 PROXY / SOCKS5 / HTTPS 规则时判定为使用代理', () => {
    expect(proxyRuleUsesProxy('PROXY 127.0.0.1:7890; DIRECT')).toBe(true);
    expect(proxyRuleUsesProxy('SOCKS5 127.0.0.1:1080; DIRECT')).toBe(true);
    expect(proxyRuleUsesProxy('HTTPS proxy:443; PROXY x:1')).toBe(true);
    expect(proxyRuleUsesProxy('SOCKS 127.0.0.1:1080')).toBe(true);
    expect(proxyRuleUsesProxy('  proxy   127.0.0.1:7890 ;  direct ')).toBe(true);
  });

  test('DIRECT 在代理项之前时判定为不使用代理', () => {
    expect(proxyRuleUsesProxy('DIRECT; PROXY 127.0.0.1:7890')).toBe(false);
  });
});

describe('createUpdateFetch 传输选择', () => {
  test('有代理时走 netFetch，DIRECT 时走 nodeFetch', async () => {
    const netCalls: Array<{ url: string; init: any }> = [];
    const nodeCalls: string[] = [];
    const fetchImpl = createUpdateFetch({
      netFetch: async (url, init) => {
        netCalls.push({ url, init });
        return mockNetResponse(null, { text: 'via-net' });
      },
      resolveProxy: async (url) => (url.includes('proxied.test') ? 'PROXY 127.0.0.1:7890; DIRECT' : 'DIRECT'),
      nodeFetch: async (url) => {
        nodeCalls.push(url);
        return okResponse();
      },
    });

    const proxied = await fetchImpl('https://proxied.test/a');
    expect(await proxied.text()).toBe('via-net');
    const direct = await fetchImpl('https://direct.test/b');
    expect(await direct.text()).toBe('ok');

    expect(netCalls).toHaveLength(1);
    expect(netCalls[0].url).toBe('https://proxied.test/a');
    expect(nodeCalls).toEqual(['https://direct.test/b']);
  });

  test('缺少 netFetch 或 resolveProxy 时整体退化为 nodeFetch 透传', async () => {
    let netUsed = 0;
    let nodeUsed = 0;
    const nodeFetch: FetchLike = async () => {
      nodeUsed += 1;
      return okResponse();
    };
    const onlyNet = createUpdateFetch({
      netFetch: async () => {
        netUsed += 1;
        return mockNetResponse(null);
      },
      nodeFetch,
    });
    const onlyResolve = createUpdateFetch({ resolveProxy: async () => 'PROXY 1.2.3.4:80', nodeFetch });
    const plain = createUpdateFetch({ nodeFetch });

    for (const impl of [onlyNet, onlyResolve, plain]) {
      const res = await impl('https://github.com/releases');
      expect(res.ok).toBe(true);
    }
    expect(netUsed).toBe(0);
    expect(nodeUsed).toBe(3);
  });

  test('resolveProxy 抛错或拒绝时回退 nodeFetch 且不抛错', async () => {
    const netUsed: string[] = [];
    const nodeUsed: string[] = [];
    const throwing = createUpdateFetch({
      netFetch: async (url) => {
        netUsed.push(url);
        return mockNetResponse(null);
      },
      resolveProxy: () => {
        throw new Error('resolveProxy boom');
      },
      nodeFetch: async (url) => {
        nodeUsed.push(url);
        return okResponse();
      },
    });
    const rejecting = createUpdateFetch({
      netFetch: async (url) => {
        netUsed.push(url);
        return mockNetResponse(null);
      },
      resolveProxy: async () => {
        throw new Error('resolveProxy rejected');
      },
      nodeFetch: async (url) => {
        nodeUsed.push(url);
        return okResponse();
      },
    });

    await expect(throwing('https://github.com/a')).resolves.toBeTruthy();
    await expect(rejecting('https://github.com/b')).resolves.toBeTruthy();
    expect(netUsed).toEqual([]);
    expect(nodeUsed).toEqual(['https://github.com/a', 'https://github.com/b']);
  });

  test('同一 origin 的 resolveProxy 在 TTL 内只调用一次，过期后重新解析；不同 origin 各自解析', async () => {
    let clock = 1_000_000;
    const resolved: string[] = [];
    const netUsed: string[] = [];
    const nodeUsed: string[] = [];
    const fetchImpl = createUpdateFetch({
      netFetch: async (url) => {
        netUsed.push(url);
        return mockNetResponse(null);
      },
      resolveProxy: async (url) => {
        resolved.push(url);
        return url.startsWith('https://github.com/') ? 'PROXY 127.0.0.1:7890; DIRECT' : 'DIRECT';
      },
      nodeFetch: async (url) => {
        nodeUsed.push(url);
        return okResponse();
      },
      now: () => clock,
    });

    await fetchImpl('https://github.com/repos/a/releases');
    await fetchImpl('https://github.com/repos/b/releases');
    await fetchImpl('https://github.com/repos/c/releases');
    expect(resolved).toHaveLength(1);
    expect(netUsed).toHaveLength(3);
    expect(nodeUsed).toHaveLength(0);

    // 不同 origin 单独解析
    await fetchImpl('https://api.github.com/repos/a/releases');
    expect(resolved).toHaveLength(2);
    expect(nodeUsed).toEqual(['https://api.github.com/repos/a/releases']);

    // TTL 内不重复解析
    clock += 29_999;
    await fetchImpl('https://github.com/repos/d/releases');
    expect(resolved).toHaveLength(2);

    // 过期后重新解析
    clock += 1;
    await fetchImpl('https://github.com/repos/e/releases');
    expect(resolved).toHaveLength(3);
    // a/b/c/d/e 共 5 次走 netFetch；api.github.com 那次走 nodeFetch
    expect(netUsed).toHaveLength(5);
  });

  test('proxyCacheTtlMs 可配置，且缓存为每个工厂独立', async () => {
    let clock = 10_000;
    let firstResolves = 0;
    let secondResolves = 0;
    const mk = (onResolve: () => void) =>
      createUpdateFetch({
        netFetch: async () => mockNetResponse(null),
        resolveProxy: async () => {
          onResolve();
          return 'DIRECT';
        },
        nodeFetch: async () => okResponse(),
        now: () => clock,
        proxyCacheTtlMs: 1_000,
      });
    const first = mk(() => {
      firstResolves += 1;
    });
    const second = mk(() => {
      secondResolves += 1;
    });

    await first('https://github.com/a');
    await first('https://github.com/b');
    expect(firstResolves).toBe(1);

    // 另一个工厂有自己的缓存
    await second('https://github.com/a');
    expect(secondResolves).toBe(1);

    clock += 999;
    await first('https://github.com/c');
    expect(firstResolves).toBe(1);

    clock += 1;
    await first('https://github.com/d');
    expect(firstResolves).toBe(2);
  });

  test('netFetch 拒绝时直接抛错不重试，init 原样透传', async () => {
    let netCalls = 0;
    const seenInit: any[] = [];
    const controller = new AbortController();
    const init = {
      method: 'GET',
      headers: { 'User-Agent': 'StarUp-Updater', Range: 'bytes=0-99' },
      signal: controller.signal,
      redirect: 'follow' as const,
    };
    const fetchImpl = createUpdateFetch({
      netFetch: async (_url, receivedInit) => {
        netCalls += 1;
        seenInit.push(receivedInit);
        throw new Error('net fetch failed');
      },
      resolveProxy: async () => 'PROXY 127.0.0.1:7890',
      nodeFetch: async () => okResponse(),
    });

    await expect(fetchImpl('https://github.com/download', init)).rejects.toThrow('net fetch failed');
    expect(netCalls).toBe(1);
    expect(seenInit[0]).toBe(init);
  });
});

describe('netFetch 响应适配', () => {
  test('whatwg ReadableStream 响应可 for await 读出全部字节，status/ok 正确', async () => {
    const stream = new AnyReadableStream({
      start(controller: any) {
        controller.enqueue(new Uint8Array([1, 2, 3]));
        controller.enqueue(Uint8Array.from([4, 5]));
        controller.close();
      },
    });
    const fetchImpl = createUpdateFetch({
      netFetch: async () => mockNetResponse(stream, { status: 206, headers: { 'Content-Range': 'bytes 0-4/5' } }),
      resolveProxy: async () => 'PROXY 127.0.0.1:7890',
      nodeFetch: async () => okResponse(),
    });

    const res = await fetchImpl('https://github.com/asset');
    expect(res.status).toBe(206);
    expect(res.ok).toBe(true);
    expect(Buffer.from(await collect(res.body)).equals(Buffer.from([1, 2, 3, 4, 5]))).toBe(true);
  });

  test('headers.get 大小写不敏感，text()/json() 可用', async () => {
    const fetchImpl = createUpdateFetch({
      netFetch: async () =>
        mockNetResponse(null, {
          headers: { 'Content-Type': 'application/vnd.github+json' },
          text: '{"ok":true}',
          json: { ok: true },
        }),
      resolveProxy: async () => 'PROXY 127.0.0.1:7890',
      nodeFetch: async () => okResponse(),
    });

    const res = await fetchImpl('https://api.github.com/repos');
    expect(res.headers.get('content-type')).toBe('application/vnd.github+json');
    expect(res.headers.get('Content-Type')).toBe('application/vnd.github+json');
    expect(res.headers.get('CONTENT-TYPE')).toBe('application/vnd.github+json');
    expect(res.headers.get('x-missing')).toBeNull();
    expect(await res.text()).toBe('{"ok":true}');
    expect(await res.json()).toEqual({ ok: true });
    // body 为 null 时保持 null
    expect(res.body).toBeNull();
  });

  test('普通对象 headers 也支持大小写不敏感读取', async () => {
    const fetchImpl = createUpdateFetch({
      netFetch: async () => ({
        ok: false,
        status: 404,
        headers: { 'Content-Length': '12', 'X-RateLimit-Remaining': '0' },
        body: null,
      }),
      resolveProxy: async () => 'PROXY 127.0.0.1:7890',
      nodeFetch: async () => okResponse(),
    });

    const res = await fetchImpl('https://api.github.com/missing');
    expect(res.ok).toBe(false);
    expect(res.status).toBe(404);
    expect(res.headers.get('content-length')).toBe('12');
    expect(res.headers.get('X-RATELIMIT-REMAINING')).toBe('0');
    expect(res.body).toBeNull();
  });

  test('未消费时 body.cancel() 可调用且不抛错，body 惰性获取不破坏 text()', async () => {
    let cancelled = false;
    const stream = new AnyReadableStream({
      start(controller: any) {
        controller.enqueue(new Uint8Array([9, 9, 9]));
      },
      cancel() {
        cancelled = true;
      },
    });
    const streaming = createUpdateFetch({
      netFetch: async () => mockNetResponse(stream),
      resolveProxy: async () => 'PROXY 127.0.0.1:7890',
      nodeFetch: async () => okResponse(),
    });
    const res = await streaming('https://github.com/asset');
    expect(typeof res.body.cancel).toBe('function');
    await expect(Promise.resolve(res.body.cancel())).resolves.toBeUndefined();
    expect(cancelled).toBe(true);

    // 只调用 text() 而不触碰 body：适配层不应提前读取或锁定响应体
    let bodyRead = 0;
    const fetchImpl = createUpdateFetch({
      netFetch: async () => ({
        ok: true,
        status: 200,
        headers: { 'Content-Type': 'text/plain' },
        get body() {
          bodyRead += 1;
          return null;
        },
        text: async () => 'hello',
      }),
      resolveProxy: async () => 'PROXY 127.0.0.1:7890',
      nodeFetch: async () => okResponse(),
    });
    const textRes = await fetchImpl('https://github.com/latest.yml');
    expect(await textRes.text()).toBe('hello');
    expect(bodyRead).toBe(0);
  });

  test('仅带 getReader 的 whatwg 风格 body 可读出数据且 cancel() 关闭 reader', async () => {
    let readerCancelled = false;
    const chunks = [Uint8Array.from([7, 8]), Uint8Array.from([9])];
    let index = 0;
    const reader = {
      read: async () =>
        index < chunks.length ? { done: false, value: chunks[index++] } : { done: true, value: undefined },
      cancel: async () => {
        readerCancelled = true;
      },
      releaseLock: () => undefined,
    };
    const body = { getReader: () => reader };
    const fetchImpl = createUpdateFetch({
      netFetch: async () => mockNetResponse(body, { headers: { 'Content-Length': '3' } }),
      resolveProxy: async () => 'PROXY 127.0.0.1:7890',
      nodeFetch: async () => okResponse(),
    });
    const res = await fetchImpl('https://github.com/asset');
    expect(Buffer.from(await collect(res.body)).equals(Buffer.from([7, 8, 9]))).toBe(true);
    await res.body.cancel();
    expect(readerCancelled).toBe(true);
  });
});

describe('toChunkStream', () => {
  test('null / undefined 返回 null', () => {
    expect(toChunkStream(null)).toBeNull();
    expect(toChunkStream(undefined)).toBeNull();
  });

  test('async iterable 直接透传，保留 cancel 并可迭代', async () => {
    let cancelCalls = 0;
    const source: any = {
      async *[Symbol.asyncIterator]() {
        yield Uint8Array.from([1]);
        yield Uint8Array.from([2]);
      },
      cancel: () => {
        cancelCalls += 1;
      },
    };
    const stream = toChunkStream(source);
    expect(stream).toBe(source);
    expect(typeof stream!.cancel).toBe('function');
    expect(Buffer.from(await collect(stream!)).equals(Buffer.from([1, 2]))).toBe(true);
    await stream!.cancel();
    expect(cancelCalls).toBe(1);
  });

  test('async iterable 缺少 cancel 时补齐（优先 cancel，其次 destroy，否则 no-op）', async () => {
    let destroyCalls = 0;
    const source: any = {
      async *[Symbol.asyncIterator]() {
        yield Buffer.from([5]);
      },
      destroy: () => {
        destroyCalls += 1;
      },
    };
    const stream = toChunkStream(source)!;
    expect(Buffer.from(await collect(stream)).equals(Buffer.from([5]))).toBe(true);
    await stream.cancel();
    expect(destroyCalls).toBe(1);

    const plainIterable: any = {
      async *[Symbol.asyncIterator]() {
        yield Uint8Array.from([3]);
      },
    };
    const noop = toChunkStream(plainIterable)!;
    await expect(Promise.resolve(noop.cancel())).resolves.toBeUndefined();
  });

  test('普通 { cancel } 对象可用并保留 cancel；{ destroy } 对象补齐 cancel', async () => {
    let cancelled = 0;
    const plain: any = {
      cancel: () => {
        cancelled += 1;
      },
    };
    const stream = toChunkStream(plain);
    expect(stream).toBeTruthy();
    expect(typeof stream!.cancel).toBe('function');
    expect(typeof stream![Symbol.asyncIterator]).toBe('function');
    await stream!.cancel();
    expect(cancelled).toBe(1);

    let destroyed = 0;
    const destroyOnly: any = {
      destroy: () => {
        destroyed += 1;
      },
    };
    const wrapped = toChunkStream(destroyOnly)!;
    await wrapped.cancel();
    expect(destroyed).toBe(1);
  });

  test('Node Readable 的事件流可包装为可异步迭代', async () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { Readable } = require('stream');
    const readable = Readable.from([Buffer.from([1, 2]), Buffer.from([3])]);
    const stream = toChunkStream(readable)!;
    expect(Buffer.from(await collect(stream)).equals(Buffer.from([1, 2, 3]))).toBe(true);
    await expect(Promise.resolve(stream.cancel())).resolves.toBeUndefined();
  });
});