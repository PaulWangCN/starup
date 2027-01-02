/**
 * 更新传输适配层：代理规则判定、三条传输栈选择、transportCaps、alternates、
 * Node 代理 CONNECT 隧道（本地回环假代理 + 自签 TLS）、重定向、abort 与 net.fetch 响应适配。
 * 离线测试：不访问外网、不启动 Electron。
 */
import * as http from 'http';
import * as https from 'https';
import * as net from 'net';
import { createUpdateFetch, parseProxyRule, proxyRuleUsesProxy, toChunkStream } from '../update-fetch';
import type { FetchLike, FetchResponseLike } from '../updater';

const AnyReadableStream: any = (globalThis as any).ReadableStream;

// 测试用自签证书（SAN: DNS localhost / IP 127.0.0.1，有效期 2025–2035），仅用于本地回环 TLS。
const TEST_CERT = [
  '-----BEGIN CERTIFICATE-----',
  'MIIC/DCCAeSgAwIBAgIJARmOrgx10+JTMA0GCSqGSIb3DQEBCwUAMB0xGzAZBgNV',
  'BAMMElN0YXJVcCBVcGRhdGUgVGVzdDAeFw0yNTAxMDEwMDAwMDBaFw0zNTAxMDEw',
  'MDAwMDBaMB0xGzAZBgNVBAMMElN0YXJVcCBVcGRhdGUgVGVzdDCCASIwDQYJKoZI',
  'hvcNAQEBBQADggEPADCCAQoCggEBAIsaPOPcqSblFCyosBz6aHeo+J8RiSPgRb8O',
  'NCuSj+xy80ZtOhcnQEX3g2VhVl68kbmoPug6m5t25GFF9znhycQAKozcjxfSbfWW',
  'Hy+A0ncU5kN7zo0QI/9nPH+LjZEZDGxbHUnqxYrv0EXKJ9GGXIiIxl1pZ5ABEdIA',
  'D7S3DsxKQbRmnY0vun6731zRzJFU/6EZZeawZ//F7/LE2zDcAspOH62DI89ahB1r',
  'ZRGkT1X9m4U40+pK605VlmaICWb5djLrCiKr89Y6hBMKj4GikwRWj+r52QZZ7fLb',
  'AIV2xd8AfYd+L3Ia/Tm9jR+Erq4kqyuKrbvlGQh/WmrNofceMS0CAwEAAaM/MD0w',
  'DwYDVR0TAQH/BAUwAwEB/zAOBgNVHQ8BAf8EBAMCAqQwGgYDVR0RBBMwEYIJbG9j',
  'YWxob3N0hwR/AAABMA0GCSqGSIb3DQEBCwUAA4IBAQB6YR3NOrT83O75rsGZvMA1',
  '867ymTkTu46CXIOjlMFdeLRv4i7WHn2ppKqVSNCByikNfxzWD9BchIpUbQnMcXKp',
  '2xjsVtBmoFjjn3Hop1/hMq61LENComQ/044htGFWP1EBAMHPcPuCtotb5lSnrcdx',
  'dHSC0BYnrHMnEAqR9e5oPdwqv8DcICqaUK/wJkX3rWUpNtJyEjUZ8+Sh1FSG8F0d',
  'E8p4nfZIIiktJQRd0bT3/3nKEahpGjDFuepORxzRoIm9QiE4NMrNFGc2EXWHkGLv',
  '+p5tEnF4idVvmp4Cfju+u9S/G8vkr9J7CGmGZFEwuglCUQ3qNgDWbMzyN/tXE1UG',
  '-----END CERTIFICATE-----',
  '',
].join('\n');

const TEST_KEY = [
  '-----BEGIN PRIVATE KEY-----',
  'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQCLGjzj3Kkm5RQs',
  'qLAc+mh3qPifEYkj4EW/DjQrko/scvNGbToXJ0BF94NlYVZevJG5qD7oOpubduRh',
  'Rfc54cnEACqM3I8X0m31lh8vgNJ3FOZDe86NECP/Zzx/i42RGQxsWx1J6sWK79BF',
  'yifRhlyIiMZdaWeQARHSAA+0tw7MSkG0Zp2NL7p+u99c0cyRVP+hGWXmsGf/xe/y',
  'xNsw3ALKTh+tgyPPWoQda2URpE9V/ZuFONPqSutOVZZmiAlm+XYy6woiq/PWOoQT',
  'Co+BopMEVo/q+dkGWe3y2wCFdsXfAH2Hfi9yGv05vY0fhK6uJKsriq275RkIf1pq',
  'zaH3HjEtAgMBAAECggEAHPHygjLQQv7vpgRbE0ibFO1FAOqn+B5qvQEiY3+9saTQ',
  '0RKZACjjg7unrKCm1ZNVGoYzQuUxLJY+mywxL+r3LnEfaYzavMkFpxEcP6kFgpCH',
  'grrgRfO6HeMYUG0UYgFNl72U+GThQtI4q1EP3JZiKmoVpunwSiOi1uk6226tJl6t',
  'x1cmZtsJQTSev++Ac2WeCF5AsSghlzUSS2gQoAJK3+gIf0BgWmcjv0Oy585rzXPO',
  'Zluc0473srbdrUU9mz3P7QBONkYD3H3fvYchpIrzeFhlOu4JDqMpvYByd6A/uYYD',
  'ORRcKqLwwkE7AvgtbZq/ZGbeJNLPTzN9TgRIyQOj2QKBgQC/GRxzN99WI5YTjOs4',
  '4WjpJ90AB6+vybjpu4Bb/WlmpJ8IznZai3rQgjhLNn5s6OKJslqb43ucYgX7y/Uk',
  '/VRLFfKlgQERMZnDD8yq48QMYY9TCZ/hQSY0c0xPJDNBYWiYtXklizT+2N36ZHAK',
  'heqoEkxPDEnnp9rBR7tsJRdUdQKBgQC6WGfwJiQQdXy9chniGts1UjVCOrBqzq8T',
  'E0BPYxL33TAR1JA7M7FBrhqpRSvjtubNK8b4iAp37prJzI0o3/oLGwN+J8kKSia9',
  'gQ4MkeGpHo4CdcXZ92KZ0mn623iIZRAoTe2bQSXlWf0l+IXcysCUfsW9SgRhQqFQ',
  'Hji4Yl3y2QKBgCLvZ0kVBMpNlSkb0QDEDJbbR8ayoQak/R4VviCTEkrGe6BzhiWF',
  'bD1kIQB3BOPKK2f66B+plbaAIRHoNne9rERRzds920EWbULAx6zSGMwepcILd2QJ',
  'sf9SuLebKZehRCruuigH6/dPFD2rUORLmRuCxNqKp5QnFpHRGE1r9njlAoGBAKZ0',
  'A9wbZcmh+NwMyRwUm00E8vgHDsFJgE/MuXxwZmgsFx1GP9PyN9sQl1YuqKbPIVmS',
  'SjiE5Lz+0RuDcXBaqbMz3SnahhV/6R0L463MvcNgvL9rzmEGPvhiYTKoywEjLYyj',
  'F6TATAaUHLHHTmPMZLwAhcexDzqF1yyG4mmpzHv5AoGAXY+77iMhLa7W+irTIoGk',
  '8ngufu7v8CisKU2Z6LuIcdajsWka2WpuQMO/6i2WyKoXmYMs2FIqEj7jcHWNIDuG',
  'BgX5GyyXDn6qMtpGSkss2gHJuc5IPUT61VRUHLrSqRs2PjV1kmakbVkjoO2Iwtv5',
  '2NAZjPWnR6w/nuDUUhkScm0=',
  '-----END PRIVATE KEY-----',
  '',
].join('\n');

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

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timeout');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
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

describe('parseProxyRule', () => {
  test('DIRECT / HTTP 代理 / SOCKS 与复杂规则的分流', () => {
    expect(parseProxyRule('DIRECT')).toEqual({ kind: 'direct' });
    expect(parseProxyRule('')).toEqual({ kind: 'direct' });
    expect(parseProxyRule('PROXY 127.0.0.1:7897; DIRECT')).toEqual({
      kind: 'http-proxy',
      proxy: { host: '127.0.0.1', port: 7897, scheme: 'http' },
    });
    expect(parseProxyRule('HTTPS proxy.local:443')).toEqual({
      kind: 'http-proxy',
      proxy: { host: 'proxy.local', port: 443, scheme: 'https' },
    });
    expect(parseProxyRule('SOCKS5 127.0.0.1:1080; DIRECT').kind).toBe('chromium');
    expect(parseProxyRule('SOCKS 127.0.0.1:1080').kind).toBe('chromium');
    expect(parseProxyRule('PAC_COMPLEX_RULE').kind).toBe('chromium');
    expect(parseProxyRule('PROXY bad-port').kind).toBe('chromium');
  });
});

describe('createUpdateFetch 传输选择', () => {
  test('DIRECT 走 nodeFetch，SOCKS 走 netFetch，HTTP 代理走 node-proxy；transportCaps 不发请求', async () => {
    const netCalls: string[] = [];
    const nodeCalls: string[] = [];
    const fetchImpl = createUpdateFetch({
      netFetch: async (url) => {
        netCalls.push(url);
        return mockNetResponse(null, { text: 'via-net' });
      },
      resolveProxy: async (url) =>
        url.includes('socks.test')
          ? 'SOCKS5 127.0.0.1:1080; DIRECT'
          : url.includes('direct.test')
            ? 'DIRECT'
            : 'PROXY 127.0.0.1:7890; DIRECT',
      nodeFetch: async (url) => {
        nodeCalls.push(url);
        return okResponse();
      },
    });

    const socks = await fetchImpl('https://socks.test/a');
    expect(await socks.text()).toBe('via-net');
    const direct = await fetchImpl('https://direct.test/b');
    expect(await direct.text()).toBe('ok');
    expect(netCalls).toEqual(['https://socks.test/a']);
    expect(nodeCalls).toEqual(['https://direct.test/b']);

    await expect(fetchImpl.transportCaps('https://direct.test/x')).resolves.toEqual({
      kind: 'node',
      maxConnectionsPerHost: Infinity,
      honorsAbortSignal: true,
    });
    await expect(fetchImpl.transportCaps('https://socks.test/x')).resolves.toEqual({
      kind: 'chromium',
      maxConnectionsPerHost: 6,
      honorsAbortSignal: false,
    });
    await expect(fetchImpl.transportCaps('https://proxy.test/x')).resolves.toEqual({
      kind: 'node-proxy',
      maxConnectionsPerHost: Infinity,
      honorsAbortSignal: true,
    });
    expect(netCalls).toHaveLength(1);
    expect(nodeCalls).toHaveLength(1);
  });

  test('alternates 按 URL 选择另一栈：node 路径备选 netFetch，chromium 路径备选 nodeFetch', async () => {
    const netCalls: string[] = [];
    const nodeCalls: string[] = [];
    const fetchImpl = createUpdateFetch({
      netFetch: async (url) => {
        netCalls.push(url);
        return mockNetResponse(null, { text: 'chromium' });
      },
      resolveProxy: async (url) =>
        url.includes('socks.test') ? 'SOCKS5 127.0.0.1:1080' : 'DIRECT',
      nodeFetch: async (url) => {
        nodeCalls.push(url);
        return okResponse();
      },
    });
    expect(Array.isArray(fetchImpl.alternates)).toBe(true);
    expect(fetchImpl.alternates).toHaveLength(1);
    const alt = fetchImpl.alternates![0];
    expect(await (await alt('https://direct.test/a')).text()).toBe('chromium');
    expect(await (await alt('https://socks.test/b')).text()).toBe('ok');
    expect(netCalls).toEqual(['https://direct.test/a']);
    expect(nodeCalls).toEqual(['https://socks.test/b']);
  });

  test('缺少 netFetch 或 resolveProxy 时退化为 nodeFetch 透传，caps=node 且无 alternates', async () => {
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
      expect(impl.alternates).toBeUndefined();
      await expect(impl.transportCaps('https://github.com/releases')).resolves.toEqual({
        kind: 'node',
        maxConnectionsPerHost: Infinity,
        honorsAbortSignal: true,
      });
    }
    expect(netUsed).toBe(0);
    expect(nodeUsed).toBe(3);
  });

  test('resolveProxy 抛错或拒绝时回退 nodeFetch 且不抛错', async () => {
    const netUsed: string[] = [];
    const nodeUsed: string[] = [];
    const mk = (resolveProxy: (url: string) => Promise<string> | string) =>
      createUpdateFetch({
        netFetch: async (url) => {
          netUsed.push(url);
          return mockNetResponse(null);
        },
        resolveProxy: resolveProxy as any,
        nodeFetch: async (url) => {
          nodeUsed.push(url);
          return okResponse();
        },
      });
    const throwing = mk(() => {
      throw new Error('resolveProxy boom');
    });
    const rejecting = mk(async () => {
      throw new Error('resolveProxy rejected');
    });

    await expect(throwing('https://github.com/a')).resolves.toBeTruthy();
    await expect(rejecting('https://github.com/b')).resolves.toBeTruthy();
    expect(netUsed).toEqual([]);
    expect(nodeUsed).toEqual(['https://github.com/a', 'https://github.com/b']);
    await expect(throwing.transportCaps('https://github.com/c')).resolves.toMatchObject({ kind: 'node' });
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
        return url.startsWith('https://github.com/') ? 'SOCKS5 127.0.0.1:1080; DIRECT' : 'DIRECT';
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

    await fetchImpl('https://api.github.com/repos/a/releases');
    expect(resolved).toHaveLength(2);
    expect(nodeUsed).toEqual(['https://api.github.com/repos/a/releases']);

    clock += 29_999;
    await fetchImpl('https://github.com/repos/d/releases');
    expect(resolved).toHaveLength(2);

    clock += 1;
    await fetchImpl('https://github.com/repos/e/releases');
    expect(resolved).toHaveLength(3);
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

    await second('https://github.com/a');
    expect(secondResolves).toBe(1);

    clock += 999;
    await first('https://github.com/c');
    expect(firstResolves).toBe(1);

    clock += 1;
    await first('https://github.com/d');
    expect(firstResolves).toBe(2);
  });

  test('netFetch 拒绝时直接抛错不重试，init 原样透传（SOCKS 走 Chromium）', async () => {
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
      resolveProxy: async () => 'SOCKS5 127.0.0.1:1080',
      nodeFetch: async () => okResponse(),
    });

    await expect(fetchImpl('https://github.com/download', init)).rejects.toThrow('net fetch failed');
    expect(netCalls).toBe(1);
    expect(seenInit[0]).toBe(init);
  });

  test('HTTP 代理请求失败直接抛错，不偷偷回退 netFetch', async () => {
    let netCalls = 0;
    const fetchImpl = createUpdateFetch({
      netFetch: async () => {
        netCalls += 1;
        return mockNetResponse(null);
      },
      resolveProxy: async () => 'PROXY 127.0.0.1:1',
      nodeFetch: async () => okResponse(),
      proxyConnectTimeoutMs: 500,
    });
    await expect(fetchImpl('https://github.com/download')).rejects.toBeTruthy();
    expect(netCalls).toBe(0);
  });
});

function createChromiumFetch(netFetch: (url: string, init?: any) => Promise<any>) {
  return createUpdateFetch({
    netFetch,
    resolveProxy: async () => 'SOCKS5 127.0.0.1:1080',
    nodeFetch: async () => okResponse(),
  });
}

describe('netFetch 响应适配（Chromium 传输）', () => {
  test('whatwg ReadableStream 响应可 for await 读出全部字节，status/ok 正确', async () => {
    const stream = new AnyReadableStream({
      start(controller: any) {
        controller.enqueue(new Uint8Array([1, 2, 3]));
        controller.enqueue(Uint8Array.from([4, 5]));
        controller.close();
      },
    });
    const fetchImpl = createChromiumFetch(async () =>
      mockNetResponse(stream, { status: 206, headers: { 'Content-Range': 'bytes 0-4/5' } })
    );

    const res = await fetchImpl('https://github.com/asset');
    expect(res.status).toBe(206);
    expect(res.ok).toBe(true);
    expect(Buffer.from(await collect(res.body)).equals(Buffer.from([1, 2, 3, 4, 5]))).toBe(true);
  });

  test('headers.get 大小写不敏感，text()/json() 可用', async () => {
    const fetchImpl = createChromiumFetch(async () =>
      mockNetResponse(null, {
        headers: { 'Content-Type': 'application/vnd.github+json' },
        text: '{"ok":true}',
        json: { ok: true },
      })
    );

    const res = await fetchImpl('https://api.github.com/repos');
    expect(res.headers.get('content-type')).toBe('application/vnd.github+json');
    expect(res.headers.get('Content-Type')).toBe('application/vnd.github+json');
    expect(res.headers.get('CONTENT-TYPE')).toBe('application/vnd.github+json');
    expect(res.headers.get('x-missing')).toBeNull();
    expect(await res.text()).toBe('{"ok":true}');
    expect(await res.json()).toEqual({ ok: true });
    expect(res.body).toBeNull();
  });

  test('普通对象 headers 也支持大小写不敏感读取', async () => {
    const fetchImpl = createChromiumFetch(async () => ({
      ok: false,
      status: 404,
      headers: { 'Content-Length': '12', 'X-RateLimit-Remaining': '0' },
      body: null,
    }));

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
    const streaming = createChromiumFetch(async () => mockNetResponse(stream));
    const res = await streaming('https://github.com/asset');
    expect(typeof res.body.cancel).toBe('function');
    await expect(Promise.resolve(res.body.cancel())).resolves.toBeUndefined();
    expect(cancelled).toBe(true);

    let bodyRead = 0;
    const fetchImpl = createChromiumFetch(async () => ({
      ok: true,
      status: 200,
      headers: { 'Content-Type': 'text/plain' },
      get body() {
        bodyRead += 1;
        return null;
      },
      text: async () => 'hello',
    }));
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
    const fetchImpl = createChromiumFetch(async () =>
      mockNetResponse(body, { headers: { 'Content-Length': '3' } })
    );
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
    const { Readable } = require('stream');
    const readable = Readable.from([Buffer.from([1, 2]), Buffer.from([3])]);
    const stream = toChunkStream(readable)!;
    expect(Buffer.from(await collect(stream)).equals(Buffer.from([1, 2, 3]))).toBe(true);
    await expect(Promise.resolve(stream.cancel())).resolves.toBeUndefined();
  });
});

interface FakeProxy {
  port: number;
  tunnels: Array<{ target: string; closed: boolean }>;
  plainRequests: string[];
  close(): Promise<void>;
}

function startFakeProxy(): Promise<FakeProxy> {
  const tunnels: Array<{ target: string; closed: boolean; sockets: net.Socket[] }> = [];
  const plainRequests: string[] = [];
  const server = net.createServer((client) => {
    let buffered = Buffer.alloc(0);
    client.on('error', () => {});
    const onData = (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk]);
      const idx = buffered.indexOf('\r\n\r\n');
      if (idx < 0) return;
      client.removeListener('data', onData);
      const head = buffered.subarray(0, idx).toString('latin1');
      const rest = buffered.subarray(idx + 4);
      const lines = head.split('\r\n');
      const [method, target] = (lines[0] || '').split(' ');
      if (String(method).toUpperCase() === 'CONNECT') {
        const lastColon = String(target).lastIndexOf(':');
        const host = String(target).slice(0, lastColon).replace(/^\[|\]$/g, '');
        const port = Number(String(target).slice(lastColon + 1));
        const entry = { target: String(target), closed: false, sockets: [] as net.Socket[] };
        tunnels.push(entry);
        entry.sockets.push(client);
        if (host === 'blocked.test') {
          client.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n');
          entry.closed = true;
          return;
        }
        const upstream = net.connect({ host: host === 'localhost' ? '127.0.0.1' : host, port });
        entry.sockets.push(upstream);
        upstream.on('connect', () => {
          client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
          if (rest.length) upstream.write(rest);
          client.pipe(upstream);
          upstream.pipe(client);
        });
        const markClosed = () => {
          entry.closed = true;
          for (const s of entry.sockets) s.destroy();
        };
        client.on('close', markClosed);
        upstream.on('close', markClosed);
        upstream.on('error', markClosed);
        return;
      }
      // 普通 HTTP 代理：请求行是绝对 URI，直接转发给目标。
      plainRequests.push(`${method} ${target}`);
      let url: URL;
      try {
        url = new URL(String(target));
      } catch {
        client.end('HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\n\r\n');
        return;
      }
      const headers: Record<string, string> = {};
      for (const line of lines.slice(1)) {
        const pos = line.indexOf(':');
        if (pos <= 0) continue;
        const key = line.slice(0, pos).trim();
        const lower = key.toLowerCase();
        if (lower === 'proxy-connection' || lower === 'connection' || lower === 'host') continue;
        headers[key] = line.slice(pos + 1).trim();
      }
      const upstreamReq = http.request(
        {
          host: url.hostname,
          port: Number(url.port) || 80,
          method: String(method),
          path: `${url.pathname}${url.search}`,
          headers,
        },
        (upstreamRes) => {
          // Node 客户端已解块，这里缓冲后以 Content-Length 重发，避免把 chunked 头与明文混发。
          const chunks: Buffer[] = [];
          upstreamRes.on('data', (chunk: Buffer) => chunks.push(chunk));
          upstreamRes.on('end', () => {
            const body = Buffer.concat(chunks);
            const out: string[] = [`HTTP/1.1 ${upstreamRes.statusCode} ${upstreamRes.statusMessage || 'OK'}`];
            for (let i = 0; i < upstreamRes.rawHeaders.length; i += 2) {
              const lower = upstreamRes.rawHeaders[i].toLowerCase();
              if (lower === 'transfer-encoding' || lower === 'connection' || lower === 'content-length') continue;
              out.push(`${upstreamRes.rawHeaders[i]}: ${upstreamRes.rawHeaders[i + 1]}`);
            }
            out.push(`Content-Length: ${body.length}`);
            out.push('Connection: close');
            client.end(Buffer.concat([Buffer.from(`${out.join('\r\n')}\r\n\r\n`, 'latin1'), body]));
          });
        }
      );
      upstreamReq.on('error', () => client.destroy());
      upstreamReq.end(rest);
    };
    client.on('data', onData);
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        port: (server.address() as net.AddressInfo).port,
        tunnels,
        plainRequests,
        close: () =>
          new Promise<void>((done) => {
            for (const t of tunnels) for (const s of t.sockets) s.destroy();
            server.close(() => done());
          }),
      });
    });
  });
}

describe('Node 代理 CONNECT 隧道（本地回环离线）', () => {
  const payload = Buffer.alloc(1024);
  for (let i = 0; i < payload.length; i += 1) payload[i] = i % 251;

  let proxy: FakeProxy;
  let tlsServer: https.Server;
  let tlsPort = 0;
  let httpServer: http.Server;
  let httpPort = 0;
  const seen: Array<{ path: string; range?: string; auth?: string }> = [];
  const openSockets: net.Socket[] = [];
  let slowClosed = false;
  let slowTimers: NodeJS.Timeout[] = [];

  beforeAll(async () => {
    proxy = await startFakeProxy();
    tlsServer = https.createServer({ cert: TEST_CERT, key: TEST_KEY }, (req, res) => {
      openSockets.push(req.socket);
      req.socket.once('close', () => {
        if (req.url === '/slow') slowClosed = true;
      });
      const path = String(req.url || '/');
      seen.push({ path, range: req.headers.range, auth: req.headers.authorization });
      if (path === '/asset') {
        const m = /^bytes=(\d+)-(\d+)$/.exec(String(req.headers.range || ''));
        if (!m) {
          res.writeHead(200, { 'Content-Length': payload.length });
          res.end(payload);
          return;
        }
        const start = Number(m[1]);
        const end = Math.min(Number(m[2]), payload.length - 1);
        const slice = payload.subarray(start, end + 1);
        res.writeHead(206, {
          'Content-Range': `bytes ${start}-${end}/${payload.length}`,
          'Content-Length': slice.length,
          'Content-Type': 'application/octet-stream',
        });
        res.end(slice);
        return;
      }
      if (path === '/final') {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('final-ok');
        return;
      }
      if (path === '/redirect-cross') {
        res.writeHead(302, { Location: `https://localhost:${tlsPort}/final` });
        res.end('redirect');
        return;
      }
      if (path === '/redirect-same') {
        res.writeHead(302, { Location: '/final' });
        res.end('redirect');
        return;
      }
      if (path === '/loop') {
        res.writeHead(302, { Location: '/loop' });
        res.end('loop');
        return;
      }
      if (path === '/slow') {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
        res.write('first-chunk');
        const timer = setInterval(() => {
          if (!res.destroyed) res.write('more');
        }, 25);
        slowTimers.push(timer);
        res.on('close', () => clearInterval(timer));
        return;
      }
      if (path === '/hang') {
        // 故意不响应，等待客户端 abort。
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });
    await new Promise<void>((resolve) =>
      tlsServer.listen(0, '127.0.0.1', () => {
        tlsPort = (tlsServer.address() as net.AddressInfo).port;
        resolve();
      })
    );
    httpServer = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end(`plain-ok:${req.headers.host}:${req.url}`);
    });
    await new Promise<void>((resolve) =>
      httpServer.listen(0, '127.0.0.1', () => {
        httpPort = (httpServer.address() as net.AddressInfo).port;
        resolve();
      })
    );
  });

  afterAll(async () => {
    for (const timer of slowTimers) clearInterval(timer);
    slowTimers = [];
    for (const socket of openSockets) socket.destroy();
    await proxy.close();
    await new Promise<void>((resolve) => tlsServer.close(() => resolve()));
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  });

  function makeProxyFetch(extra: { resolveProxy?: (url: string) => Promise<string>; maxRedirects?: number } = {}) {
    return createUpdateFetch({
      netFetch: async () => {
        throw new Error('netFetch 不应被调用');
      },
      resolveProxy: extra.resolveProxy || (async () => `PROXY 127.0.0.1:${proxy.port}`),
      nodeFetch: async () => {
        throw new Error('nodeFetch 不应被调用');
      },
      tlsOptions: { ca: TEST_CERT },
      proxyConnectTimeoutMs: 2000,
      maxRedirects: extra.maxRedirects,
    });
  }

  test('CONNECT 隧道透传 Range 请求并流式读回 206 字节一致，text() 可用', async () => {
    const fetchImpl = makeProxyFetch();
    const before = proxy.tunnels.length;
    const res = await fetchImpl(`https://127.0.0.1:${tlsPort}/asset`, {
      headers: { 'User-Agent': 'StarUp-Updater', Range: 'bytes=100-259' },
      redirect: 'follow',
    });
    expect(res.status).toBe(206);
    expect(res.ok).toBe(true);
    expect(res.headers.get('Content-Range')).toBe('bytes 100-259/1024');
    const body = await collect(res.body);
    expect(body.equals(payload.subarray(100, 260))).toBe(true);
    expect(proxy.tunnels.length).toBeGreaterThan(before);
    expect(proxy.tunnels[proxy.tunnels.length - 1].target).toBe(`127.0.0.1:${tlsPort}`);

    const textRes = await fetchImpl(`https://127.0.0.1:${tlsPort}/final`);
    expect(textRes.status).toBe(200);
    expect(await textRes.text()).toBe('final-ok');
  });

  test('body.cancel() 立即释放隧道 socket', async () => {
    const fetchImpl = makeProxyFetch();
    slowClosed = false;
    const res = await fetchImpl(`https://127.0.0.1:${tlsPort}/slow`);
    const tunnel = proxy.tunnels[proxy.tunnels.length - 1];
    expect(tunnel.closed).toBe(false);
    await res.body.cancel();
    await waitFor(() => tunnel.closed, 1000);
    await waitFor(() => slowClosed, 1000);
  });

  test('3xx follow：跨 origin 剥离 Authorization，同 origin 保留；超过最大跳数报错', async () => {
    const fetchImpl = makeProxyFetch();
    seen.length = 0;
    const cross = await fetchImpl(`https://127.0.0.1:${tlsPort}/redirect-cross`, {
      headers: { Authorization: 'Bearer secret' },
      redirect: 'follow',
    });
    expect(await cross.text()).toBe('final-ok');
    const crossFinal = seen.find((entry) => entry.path === '/final');
    expect(crossFinal).toBeTruthy();
    expect(crossFinal!.auth).toBeUndefined();

    seen.length = 0;
    const same = await fetchImpl(`https://127.0.0.1:${tlsPort}/redirect-same`, {
      headers: { Authorization: 'Bearer keep' },
      redirect: 'follow',
    });
    expect(await same.text()).toBe('final-ok');
    expect(seen.find((entry) => entry.path === '/final')!.auth).toBe('Bearer keep');

    await expect(
      fetchImpl(`https://127.0.0.1:${tlsPort}/loop`, { redirect: 'follow' })
    ).rejects.toThrow('重定向次数超过上限');

    const manual = await fetchImpl(`https://127.0.0.1:${tlsPort}/redirect-same`, { redirect: 'manual' });
    expect(manual.status).toBe(302);
    expect(manual.headers.get('location')).toBe('/final');
    await manual.body.cancel();

    await expect(
      fetchImpl(`https://127.0.0.1:${tlsPort}/redirect-same`, { redirect: 'error' })
    ).rejects.toThrow('重定向被拒绝');
  });

  test('signal abort 能中断等待响应头的请求并抛 AbortError，且释放隧道', async () => {
    const fetchImpl = makeProxyFetch();
    const controller = new AbortController();
    const started = Date.now();
    const pending = fetchImpl(`https://127.0.0.1:${tlsPort}/hang`, { signal: controller.signal });
    setTimeout(() => controller.abort(), 80);
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(Date.now() - started).toBeLessThan(1500);
    const tunnel = proxy.tunnels[proxy.tunnels.length - 1];
    await waitFor(() => tunnel.closed, 1500);
  });

  test('signal abort 能中断流式响应体读取', async () => {
    const fetchImpl = makeProxyFetch();
    const controller = new AbortController();
    const res = await fetchImpl(`https://127.0.0.1:${tlsPort}/slow`, { signal: controller.signal });
    const iterator: AsyncIterator<any> = res.body[Symbol.asyncIterator]();
    const first = await iterator.next();
    expect(first.done).toBe(false);
    controller.abort();
    await expect(iterator.next()).rejects.toBeDefined();
  });

  test('代理拒绝 CONNECT 时抛错', async () => {
    const fetchImpl = makeProxyFetch();
    await expect(fetchImpl('https://blocked.test/x')).rejects.toThrow('代理 CONNECT 失败：HTTP 403');
  });

  test('http 目标经代理以绝对 URI 转发', async () => {
    const fetchImpl = makeProxyFetch();
    const url = `http://127.0.0.1:${httpPort}/plain`;
    const res = await fetchImpl(url, { method: 'GET' });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(`plain-ok:127.0.0.1:${httpPort}:/plain`);
    expect(proxy.plainRequests).toContain(`GET ${url}`);
  });
});






