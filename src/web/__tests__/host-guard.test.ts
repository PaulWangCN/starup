/**
 * 来源守卫（Host / Origin / Sec-Fetch-Site）离线单测 + HTTP 集成测试。
 * 不访问外网、不调用模型；集成部分使用临时 WebStore + createWebApp({ apiOnly: true })，
 * 通过 http.request 改写 Host / Origin / Sec-Fetch-Site 头验证守卫行为。
 */
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { WebStore } from '../store';
import { McpManager } from '../mcp';
import { WebRunner } from '../runner';
import { createWebApp, WebAppOptions } from '../app';
import {
  evaluateRequestSource,
  parseAllowList,
  parseHostHeader,
  parseOriginHeader,
  RequestSourceInput,
} from '../hostGuard';

jest.setTimeout(60000);

const TOKEN = 'host-guard-desktop-token-1a2b3c';
let tmpBase = '';
let oldDefaultRoot: string | undefined;
let seq = 0;

interface Fixture {
  port: number;
  close: () => Promise<void>;
}

async function startFixture(extra: WebAppOptions = {}): Promise<Fixture> {
  seq += 1;
  const store = new WebStore(path.join(tmpBase, `data-${seq}`));
  const noop = () => undefined;
  const mcp = new McpManager(store, noop);
  const runner = new WebRunner(store, mcp, noop);
  const ctx = createWebApp(store, mcp, runner, { apiOnly: true, version: 'test-host-guard', ...extra });
  const server = http.createServer(ctx.app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as any).port as number;
  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    try {
      ctx.closeSse();
    } catch {
      /* ignore */
    }
    await new Promise<void>((resolve) => {
      try {
        server.close(() => resolve());
        (server as any).closeAllConnections?.();
      } catch {
        resolve();
      }
    });
    try {
      await runner.shutdown();
    } catch {
      /* ignore */
    }
    try {
      await mcp.shutdown();
    } catch {
      /* ignore */
    }
    try {
      store.close();
    } catch {
      /* ignore */
    }
  };
  return { port, close };
}

interface RawResponse {
  status: number;
  body: any;
  headers: http.IncomingHttpHeaders;
}

function request(
  port: number,
  opts: { method?: string; path?: string; headers?: Record<string, string>; body?: string } = {}
): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(opts.headers || {})) {
      if (typeof v === 'string') headers[k] = v;
    }
    const payload = opts.body;
    if (payload !== undefined) {
      if (!Object.keys(headers).some((k) => k.toLowerCase() === 'content-type')) headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = String(Buffer.byteLength(payload));
    }
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method: opts.method || 'GET',
        path: opts.path || '/api/health',
        setHost: false,
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(Buffer.from(c)));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let body: any = text;
          try {
            body = text ? JSON.parse(text) : null;
          } catch {
            /* 非 JSON 响应保留文本 */
          }
          resolve({ status: res.statusCode || 0, body, headers: res.headers });
        });
      }
    );
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

function evaluate(overrides: Partial<RequestSourceInput> = {}) {
  return evaluateRequestSource({
    method: 'GET',
    path: '/api/health',
    host: '127.0.0.1:3200',
    localPort: 3200,
    ...overrides,
  });
}

beforeAll(() => {
  tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'starup-host-guard-'));
  oldDefaultRoot = process.env.STARUP_DEFAULT_WORKSPACE_ROOT;
  process.env.STARUP_DEFAULT_WORKSPACE_ROOT = path.join(tmpBase, 'default-workspace-root');
});

afterAll(() => {
  if (oldDefaultRoot === undefined) delete process.env.STARUP_DEFAULT_WORKSPACE_ROOT;
  else process.env.STARUP_DEFAULT_WORKSPACE_ROOT = oldDefaultRoot;
  try {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  } catch {
    /* Windows 下偶发占用，忽略清理失败 */
  }
});

describe('evaluateRequestSource 纯函数矩阵', () => {
  test('Host 回环与端口规则', () => {
    expect(evaluate().allowed).toBe(true);
    expect(evaluate({ host: 'localhost:3200' }).allowed).toBe(true);
    expect(evaluate({ host: '[::1]:3200' }).allowed).toBe(true);
    expect(evaluate({ host: 'LOCALHOST:3200' }).allowed).toBe(true);
    expect(evaluate({ host: '127.0.0.1:80', localPort: 80 }).allowed).toBe(true);
    expect(evaluate({ host: '127.0.0.1', localPort: 80 }).allowed).toBe(true);
    // 未传 localPort 时按 80 处理
    expect(evaluate({ host: '127.0.0.1', localPort: undefined }).allowed).toBe(true);
    expect(evaluate({ host: '127.0.0.1:8080', localPort: undefined }).code).toBe('host_port_mismatch');
    expect(evaluate({ host: '127.0.0.1:3201', localPort: 3200 })).toMatchObject({
      allowed: false,
      status: 403,
      code: 'host_port_mismatch',
    });
    // Host 省略端口但服务不在 80
    expect(evaluate({ host: 'localhost', localPort: 3200 }).code).toBe('host_port_mismatch');
    // 外部 Host 与子域伪装
    expect(evaluate({ host: 'evil.example:3200' })).toMatchObject({
      allowed: false,
      status: 403,
      code: 'host_not_allowed',
    });
    expect(evaluate({ host: '127.0.0.1.evil.example:3200' }).code).toBe('host_not_allowed');
    expect(evaluate({ host: 'localhost.evil.example:3200' }).code).toBe('host_not_allowed');
  });

  test('Host 缺失 / 畸形一律 403', () => {
    for (const host of [undefined, null, '', '   ']) {
      expect(evaluate({ host: host as any })).toMatchObject({ allowed: false, status: 403, code: 'host_missing' });
    }
    const malformed = [
      'evil.example/path',
      '127.0.0.1:abc',
      '127.0.0.1:',
      ':3200',
      '127.0.0.1:0',
      '127.0.0.1:65536',
      '127.0.0.1:3200:80',
      '::1:3200',
      '[::1',
      '[]:3200',
      '[::1]3200',
      '[::1]:3200x',
      'user@127.0.0.1',
      '127.0.0.1 :3200',
      'http://127.0.0.1:3200',
      '127.0.0.1?x=1',
      'bad_host:3200',
    ];
    for (const host of malformed) {
      expect({ host, ...evaluate({ host }) }).toMatchObject({ allowed: false, status: 403, code: 'host_malformed' });
    }
  });

  test('显式 allowedHosts 追加外部 Host（带端口精确匹配、无端口任意端口）', () => {
    const allowedHosts = ['console.lan:4321', '192.168.1.20', 'bad host', 'https://x.example'];
    expect(evaluate({ host: 'console.lan:4321', localPort: 3200, allowedHosts }).allowed).toBe(true);
    expect(evaluate({ host: 'console.lan:9999', allowedHosts }).code).toBe('host_not_allowed');
    expect(evaluate({ host: 'console.lan', allowedHosts }).code).toBe('host_not_allowed');
    expect(evaluate({ host: '192.168.1.20:3200', allowedHosts }).allowed).toBe(true);
    expect(evaluate({ host: '192.168.1.20', allowedHosts }).allowed).toBe(true);
    expect(evaluate({ host: 'evil.lan:4321', allowedHosts }).code).toBe('host_not_allowed');
    // 显式允许的外部 Host 同时允许其同主机（同端口）Origin
    expect(evaluate({ host: 'console.lan:4321', allowedHosts, origin: 'http://console.lan:4321' }).allowed).toBe(true);
    expect(evaluate({ host: 'console.lan:4321', allowedHosts, origin: 'http://console.lan:5555' }).code).toBe(
      'origin_not_allowed'
    );
    expect(evaluate({ host: '192.168.1.20', allowedHosts, origin: 'http://192.168.1.20:9999' }).allowed).toBe(true);
    // 外部 Host 不会放行其他外部来源
    expect(evaluate({ host: '192.168.1.20', allowedHosts, origin: 'https://evil.example' }).code).toBe(
      'origin_not_allowed'
    );
  });

  test('Origin 规则：缺失放行、回环任意端口放行、配置匹配、其余拒绝', () => {
    expect(evaluate({ origin: undefined }).allowed).toBe(true);
    expect(evaluate({ origin: '' }).allowed).toBe(true);
    expect(evaluate({ origin: 'http://localhost:5173' }).allowed).toBe(true);
    expect(evaluate({ origin: 'http://127.0.0.1:5173' }).allowed).toBe(true);
    expect(evaluate({ origin: 'http://[::1]:5173' }).allowed).toBe(true);
    expect(evaluate({ origin: 'https://localhost:8443' }).allowed).toBe(true);
    expect(evaluate({ origin: 'https://evil.example' })).toMatchObject({
      allowed: false,
      status: 403,
      code: 'origin_not_allowed',
    });
    expect(evaluate({ origin: 'http://localhost.evil.example:5173' }).code).toBe('origin_not_allowed');
    expect(evaluate({ origin: 'http://192.168.1.50:3200' }).code).toBe('origin_not_allowed');
    const malformedOrigins = [
      'null',
      'file://localhost',
      'javascript:alert(1)',
      'http://localhost:5173/path',
      'http://user@localhost:5173',
      'not-an-origin',
    ];
    for (const origin of malformedOrigins) {
      expect({ origin, ...evaluate({ origin }) }).toMatchObject({ allowed: false, status: 403, code: 'origin_malformed' });
    }
    expect(evaluate({ origin: 'https://panel.example.com', allowedOrigins: ['https://panel.example.com'] }).allowed).toBe(
      true
    );
    expect(evaluate({ origin: 'http://panel.example.com', allowedOrigins: ['https://panel.example.com'] }).code).toBe(
      'origin_not_allowed'
    );
    // 默认端口与结尾斜杠归一化后等价
    expect(
      evaluate({ origin: 'https://panel.example.com:443', allowedOrigins: ['https://panel.example.com'] }).allowed
    ).toBe(true);
    expect(
      evaluate({ origin: 'http://panel.example.com:8080', allowedOrigins: ['http://panel.example.com:8080/'] }).allowed
    ).toBe(true);
  });

  test('Sec-Fetch-Site 规则', () => {
    for (const secFetchSite of [undefined, '', 'same-origin', 'same-site', 'none', 'SAME-ORIGIN']) {
      expect(evaluate({ secFetchSite }).allowed).toBe(true);
    }
    expect(evaluate({ secFetchSite: 'cross-site' })).toMatchObject({
      allowed: false,
      status: 403,
      code: 'sec_fetch_site_cross_site',
    });
    expect(evaluate({ secFetchSite: 'same-origin, cross-site' }).code).toBe('sec_fetch_site_cross_site');
    expect(evaluate({ secFetchSite: 'other' }).code).toBe('sec_fetch_site_invalid');
  });

  test('Origin / Sec-Fetch-Site 仅对 /api/* 全部及非 GET/HEAD 生效', () => {
    const evil = { origin: 'https://evil.example', secFetchSite: 'cross-site' };
    // 非 API 的 GET / HEAD 不检查来源
    expect(evaluate({ path: '/', method: 'GET', ...evil }).allowed).toBe(true);
    expect(evaluate({ path: '/chat', method: 'HEAD', ...evil }).allowed).toBe(true);
    // /api 与 /api/*（大小写不敏感、带查询串）都检查
    for (const path of ['/api', '/api/health', '/API/health', '/api/health?x=1', '/api?x=1', '/api/sse/events']) {
      expect({ path, ...evaluate({ path, method: 'GET', ...evil }) }).toMatchObject({ allowed: false, status: 403 });
    }
    // 非 GET/HEAD 对任意路径检查
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']) {
      expect(evaluate({ path: '/other', method, origin: 'https://evil.example' })).toMatchObject({
        allowed: false,
        status: 403,
        code: 'origin_not_allowed',
      });
      expect(
        evaluate({ path: '/other', method, origin: 'http://localhost:5173', secFetchSite: 'cross-site' })
      ).toMatchObject({ allowed: false, status: 403 });
      expect(
        evaluate({ path: '/other', method, origin: 'http://localhost:5173', secFetchSite: 'same-origin' }).allowed
      ).toBe(true);
    }
    // 解析辅助函数
    expect(parseHostHeader('127.0.0.1:3200')).toEqual({ hostname: '127.0.0.1', port: 3200 });
    expect(parseHostHeader('bad host')).toBeNull();
    expect(parseOriginHeader('http://localhost:5173/')).toEqual({
      origin: 'http://localhost:5173',
      hostname: 'localhost',
      port: 5173,
    });
    expect(parseOriginHeader('null')).toBeNull();
    expect(parseAllowList('a.lan, b.lan;c.lan  ,, a.lan')).toEqual(['a.lan', 'b.lan', 'c.lan']);
    expect(parseAllowList(['x', ' x ', 'y'])).toEqual(['x', 'y']);
    expect(parseAllowList(undefined)).toEqual([]);
  });
});

describe('HTTP 集成（createWebApp apiOnly）', () => {
  test('默认只允许回环 Host + 实际端口；非法 Host / 错端口 / 跨站来源 403', async () => {
    const fx = await startFixture();
    try {
      const p = fx.port;
      const host = `127.0.0.1:${p}`;
      // 默认回环、无 Origin（CLI / Node fetch 场景）200
      expect((await request(p, { headers: { Host: host } })).status).toBe(200);
      expect((await request(p, { headers: { Host: `localhost:${p}` } })).status).toBe(200);
      expect((await request(p, { headers: { Host: `[::1]:${p}` } })).status).toBe(200);

      // evil Host 403
      const evilHost = await request(p, { headers: { Host: `evil.example:${p}` } });
      expect(evilHost.status).toBe(403);
      expect(evilHost.body).toMatchObject({ code: 'host_not_allowed' });
      // 错端口 403
      const wrongPort = await request(p, { headers: { Host: `127.0.0.1:${p + 1}` } });
      expect(wrongPort.status).toBe(403);
      expect(wrongPort.body.code).toBe('host_port_mismatch');
      // Host 省略端口但服务不在 80 → 403
      expect((await request(p, { headers: { Host: '127.0.0.1' } })).status).toBe(403);

      // evil Origin 访问 API 403
      const evilOrigin = await request(p, { headers: { Host: host, Origin: 'https://evil.example' } });
      expect(evilOrigin.status).toBe(403);
      expect(evilOrigin.body.code).toBe('origin_not_allowed');

      // cross-site 403（即便 Host / Origin 均为回环）
      const crossSite = await request(p, {
        headers: { Host: host, Origin: `http://127.0.0.1:${p}`, 'Sec-Fetch-Site': 'cross-site' },
      });
      expect(crossSite.status).toBe(403);
      expect(crossSite.body.code).toBe('sec_fetch_site_cross_site');

      // 同源 / same-site / none 放行
      for (const site of ['same-origin', 'same-site', 'none']) {
        const res = await request(p, {
          headers: { Host: host, Origin: `http://127.0.0.1:${p}`, 'Sec-Fetch-Site': site },
        });
        expect({ site, status: res.status }).toMatchObject({ site, status: 200 });
      }

      // 非 API 的 GET 不检查 Origin / Sec-Fetch-Site（不返回 403）
      const nonApi = await request(p, {
        path: '/favicon.ico',
        headers: { Host: host, Origin: 'https://evil.example', 'Sec-Fetch-Site': 'cross-site' },
      });
      expect(nonApi.status).not.toBe(403);

      // 非 GET/HEAD（写操作）即便路径不是 /api 也检查跨站 Origin
      const writeEvil = await request(p, {
        method: 'POST',
        path: '/anything',
        body: '{}',
        headers: { Host: host, Origin: 'https://evil.example' },
      });
      expect(writeEvil.status).toBe(403);
    } finally {
      await fx.close();
    }
  });

  test('Vite 开发代理模拟（changeOrigin 改写 Host + 回环 Origin 5173）放行', async () => {
    const fx = await startFixture();
    try {
      const res = await request(fx.port, {
        headers: {
          Host: `127.0.0.1:${fx.port}`,
          Origin: 'http://localhost:5173',
          'Sec-Fetch-Site': 'same-origin',
        },
      });
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ ok: true });
      // 回环 Origin 任意端口都放行（127.0.0.1 / [::1]）
      expect(
        (await request(fx.port, { headers: { Host: `127.0.0.1:${fx.port}`, Origin: 'http://127.0.0.1:5173' } })).status
      ).toBe(200);
      expect(
        (await request(fx.port, { headers: { Host: `127.0.0.1:${fx.port}`, Origin: 'http://[::1]:5173' } })).status
      ).toBe(200);
    } finally {
      await fx.close();
    }
  });

  test('allowedHosts 选项：显式外部 Host 200，其他外部 Host 与恶意外部 Origin 仍 403', async () => {
    const fx = await startFixture({ allowedHosts: ['console.lan:4321', '192.168.1.20'] });
    try {
      const ok = await request(fx.port, { headers: { Host: 'console.lan:4321' } });
      expect(ok.status).toBe(200);
      expect((await request(fx.port, { headers: { Host: 'console.lan:9999' } })).status).toBe(403);
      expect((await request(fx.port, { headers: { Host: 'evil.lan:4321' } })).status).toBe(403);
      expect((await request(fx.port, { headers: { Host: '192.168.1.20:3200' } })).status).toBe(200);
      // 外部 Host 同主机 Origin 放行
      expect(
        (await request(fx.port, { headers: { Host: 'console.lan:4321', Origin: 'http://console.lan:4321' } })).status
      ).toBe(200);
      // 外部 Origin 与允许的外部 Host 不同主机 → 403
      const badOrigin = await request(fx.port, {
        headers: { Host: 'console.lan:4321', Origin: 'https://evil.example' },
      });
      expect(badOrigin.status).toBe(403);
      expect(badOrigin.body.code).toBe('origin_not_allowed');
    } finally {
      await fx.close();
    }
  });

  test('allowedOrigins 选项与环境变量 STARUP_ALLOWED_HOSTS / STARUP_ALLOWED_ORIGINS', async () => {
    const oldHosts = process.env.STARUP_ALLOWED_HOSTS;
    const oldOrigins = process.env.STARUP_ALLOWED_ORIGINS;
    process.env.STARUP_ALLOWED_HOSTS = 'env.lan:8080, second.lan';
    process.env.STARUP_ALLOWED_ORIGINS = 'https://panel.example.com';
    const fx = await startFixture({ allowedOrigins: ['https://extra.example.com'] });
    try {
      expect((await request(fx.port, { headers: { Host: 'env.lan:8080' } })).status).toBe(200);
      expect((await request(fx.port, { headers: { Host: 'second.lan:1234' } })).status).toBe(200);
      expect((await request(fx.port, { headers: { Host: 'other.lan:8080' } })).status).toBe(403);
      for (const origin of ['https://panel.example.com', 'https://extra.example.com']) {
        const res = await request(fx.port, {
          headers: { Host: `127.0.0.1:${fx.port}`, Origin: origin },
        });
        expect({ origin, status: res.status }).toMatchObject({ origin, status: 200 });
      }
      const denied = await request(fx.port, {
        headers: { Host: `127.0.0.1:${fx.port}`, Origin: 'http://panel.example.com' },
      });
      expect(denied.status).toBe(403);
    } finally {
      await fx.close();
      if (oldHosts === undefined) delete process.env.STARUP_ALLOWED_HOSTS;
      else process.env.STARUP_ALLOWED_HOSTS = oldHosts;
      if (oldOrigins === undefined) delete process.env.STARUP_ALLOWED_ORIGINS;
      else process.env.STARUP_ALLOWED_ORIGINS = oldOrigins;
    }
  });

  test('桌面令牌模式：非法 Host 先于令牌校验回 403，令牌缺失 401，合法请求 200', async () => {
    const fx = await startFixture({ authToken: TOKEN });
    try {
      const host = `127.0.0.1:${fx.port}`;
      // 合法 Host、无令牌 → 401
      expect((await request(fx.port, { headers: { Host: host } })).status).toBe(401);
      // 合法 Host + 令牌 → 200
      const ok = await request(fx.port, { headers: { Host: host, 'X-StarUp-Desktop-Token': TOKEN } });
      expect(ok.status).toBe(200);
      // evil Host 无令牌 → 403（不是 401，证明守卫先于令牌中间件）
      const evilHostNoToken = await request(fx.port, { headers: { Host: `evil.example:${fx.port}` } });
      expect(evilHostNoToken.status).toBe(403);
      expect(evilHostNoToken.body.code).toBe('host_not_allowed');
      // evil Host 带正确令牌同样 403
      expect(
        (await request(fx.port, { headers: { Host: `evil.example:${fx.port}`, 'X-StarUp-Desktop-Token': TOKEN } })).status
      ).toBe(403);
      // 合法 Host + 正确令牌 + 恶意外部 Origin → 403
      const evilOrigin = await request(fx.port, {
        headers: { Host: host, Origin: 'https://evil.example', 'X-StarUp-Desktop-Token': TOKEN },
      });
      expect(evilOrigin.status).toBe(403);
      expect(evilOrigin.body.code).toBe('origin_not_allowed');
      // 合法 Host + 恶意外部 Origin 无令牌 → 仍 403（来源守卫在前）
      expect((await request(fx.port, { headers: { Host: host, Origin: 'https://evil.example' } })).status).toBe(403);
      // 正确令牌 + 回环 Origin + 正确 Host → 200
      const desktopOk = await request(fx.port, {
        headers: { Host: host, Origin: `http://127.0.0.1:${fx.port}`, 'X-StarUp-Desktop-Token': TOKEN },
      });
      expect(desktopOk.status).toBe(200);
      // 错误令牌 → 401
      expect(
        (await request(fx.port, { headers: { Host: host, 'X-StarUp-Desktop-Token': 'wrong-token' } })).status
      ).toBe(401);
    } finally {
      await fx.close();
    }
  });
});


