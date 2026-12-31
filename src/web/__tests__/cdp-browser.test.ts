/**
 * 无头浏览器抓取底座测试：纯逻辑部分不依赖真实浏览器；
 * 端到端用例只在找到本机浏览器时执行，且只访问本地回环地址，不依赖外网。
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as http from 'http';
import { AddressInfo } from 'net';
import {
  BROWSER_NOT_FOUND_MESSAGE,
  RequestGate,
  assertRequestAllowed,
  capturePageWithBrowser,
  captureReadableWithBrowser,
  findBrowserExecutable,
} from '../cdpBrowser';

const originalBrowserPath = process.env.STARUP_BROWSER_PATH;

afterEach(() => {
  if (originalBrowserPath === undefined) delete process.env.STARUP_BROWSER_PATH;
  else process.env.STARUP_BROWSER_PATH = originalBrowserPath;
  jest.restoreAllMocks();
});

describe('findBrowserExecutable：浏览器定位', () => {
  test('STARUP_BROWSER_PATH 指向不存在的文件时不采用该路径', () => {
    const missing = path.join(os.tmpdir(), `starup-missing-browser-${Date.now()}.exe`);
    process.env.STARUP_BROWSER_PATH = missing;
    const exe = findBrowserExecutable();
    expect(exe).not.toBe(missing);
    expect(exe === null || fs.existsSync(exe)).toBe(true);
  });

  test('STARUP_BROWSER_PATH 指向存在的文件时优先采用', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'starup-browser-path-'));
    const fake = path.join(dir, 'fake-browser.exe');
    fs.writeFileSync(fake, '');
    try {
      process.env.STARUP_BROWSER_PATH = fake;
      expect(findBrowserExecutable()).toBe(fake);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('本机没有浏览器时抛出清晰的中文错误，不引入新依赖', async () => {
    jest.resetModules();
    // 让所有候选路径都「不存在」，模拟未安装 Chrome / Edge / Chromium 的机器。
    jest.doMock('fs', () => ({ ...(jest.requireActual('fs') as typeof fs), existsSync: () => false }));
    try {
      const mod = require('../cdpBrowser') as typeof import('../cdpBrowser');
      process.env.STARUP_BROWSER_PATH = '';
      await expect(mod.captureReadableWithBrowser('http://127.0.0.1:3200/')).rejects.toThrow(mod.BROWSER_NOT_FOUND_MESSAGE);
      await expect(mod.capturePageWithBrowser('http://127.0.0.1:3200/')).rejects.toThrow(mod.BROWSER_NOT_FOUND_MESSAGE);
      expect(mod.BROWSER_NOT_FOUND_MESSAGE).toContain('STARUP_BROWSER_PATH');
      expect(BROWSER_NOT_FOUND_MESSAGE).toBe(mod.BROWSER_NOT_FOUND_MESSAGE);
    } finally {
      jest.dontMock('fs');
      jest.resetModules();
    }
  });
});

describe('RequestGate：子请求放行判定', () => {
  test('未提供校验器时默认放行', async () => {
    const gate = new RequestGate();
    expect(await gate.decide('http://127.0.0.1:3200/')).toEqual({ allowed: true });
  });

  test('校验器拒绝时带出原因，缺少原因时给默认文案', async () => {
    const gate = new RequestGate(async () => ({ allowed: false, reason: '内网地址' }));
    expect(await gate.decide('http://10.0.0.1/')).toEqual({ allowed: false, reason: '内网地址' });
    const bare = new RequestGate(async () => ({ allowed: false }));
    expect(await bare.decide('http://10.0.0.2/')).toEqual({ allowed: false, reason: '未通过请求校验' });
  });

  test('校验器抛错按拒绝处理（fail-closed）', async () => {
    const gate = new RequestGate(async () => {
      throw new Error('DNS 解析失败');
    });
    expect(await gate.decide('http://x.test/')).toEqual({ allowed: false, reason: 'DNS 解析失败' });
  });

  test('同一 URL 只校验一次，重复子请求与重定向复用结论', async () => {
    const validate = jest.fn(async (u: string) => ({ allowed: u.includes('127.0.0.1'), reason: '非回环地址' }));
    const gate = new RequestGate(validate);
    expect((await gate.decide('http://127.0.0.1:3200/')).allowed).toBe(true);
    expect((await gate.decide('http://127.0.0.1:3200/')).allowed).toBe(true);
    expect(await gate.decide('http://evil.test/x.js')).toEqual({ allowed: false, reason: '非回环地址' });
    await gate.decide('http://evil.test/x.js');
    expect(validate).toHaveBeenCalledTimes(2);
  });
});

describe('assertRequestAllowed：主文档强校验', () => {
  test('放行时 resolve，拒绝时抛出带 URL 与原因的错误', async () => {
    await expect(assertRequestAllowed('http://127.0.0.1:3200/', async () => ({ allowed: true }))).resolves.toBeUndefined();
    await expect(
      assertRequestAllowed('http://169.254.169.254/latest/meta-data/', async () => ({ allowed: false, reason: '云元数据地址' }))
    ).rejects.toThrow('已拒绝访问 http://169.254.169.254/latest/meta-data/：云元数据地址');
  });

  test('未提供校验器时直接放行', async () => {
    await expect(assertRequestAllowed('http://127.0.0.1:3200/')).resolves.toBeUndefined();
  });
});

describe('captureReadableWithBrowser：前置校验与取消', () => {
  test('主文档未通过校验时直接抛错，不启动浏览器也不重复校验', async () => {
    const validate = jest.fn(async () => ({ allowed: false, reason: '禁止访问内网' }));
    await expect(captureReadableWithBrowser('http://10.0.0.9/admin', { validateRequest: validate })).rejects.toThrow('禁止访问内网');
    expect(validate).toHaveBeenCalledTimes(1);
    expect(validate).toHaveBeenCalledWith('http://10.0.0.9/admin');
  });

  test('已取消的 signal 立即抛 AbortError', async () => {
    const ctrl = new AbortController();
    ctrl.abort();
    const validate = jest.fn(async () => ({ allowed: true }));
    const err = await captureReadableWithBrowser('http://127.0.0.1:3200/', { signal: ctrl.signal, validateRequest: validate }).catch((e) => e);
    expect(err?.name).toBe('AbortError');
    expect(String(err?.message)).toContain('已取消');
    expect(validate).not.toHaveBeenCalled();
  });
});

const hasBrowser = !!findBrowserExecutable();
const describeWithBrowser = hasBrowser ? describe : describe.skip;

describeWithBrowser('captureReadableWithBrowser：真实无头浏览器（仅本地回环）', () => {
  let server: http.Server;
  let pageUrl: string;
  let blockedUrl: string;

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      if ((req.url || '').startsWith('/blocked.js')) {
        res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' });
        res.end('window.__blocked = true;');
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(
        '<!doctype html><html><head><title>抓取测试页</title></head><body><h1>正文标题</h1><p>Hello StarUp readable text</p>' +
          '<script src="/blocked.js"></script></body></html>'
      );
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const port = (server.address() as AddressInfo).port;
    pageUrl = `http://127.0.0.1:${port}/page`;
    blockedUrl = `http://127.0.0.1:${port}/blocked.js`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  test('读取标题与正文，并拦下未通过校验的子请求', async () => {
    const validate = jest.fn(async (u: string) => ({ allowed: !u.includes('/blocked.js'), reason: '子资源被策略禁止' }));
    const result = await captureReadableWithBrowser(pageUrl, { waitMs: 200, timeoutMs: 25000, validateRequest: validate });
    expect(result.title).toBe('抓取测试页');
    expect(result.text).toContain('Hello StarUp readable text');
    expect(result.finalUrl).toBe(pageUrl);
    expect(result.blockedRequests).toBeGreaterThanOrEqual(1);
    expect(validate).toHaveBeenCalledWith(pageUrl);
    expect(validate).toHaveBeenCalledWith(blockedUrl);
  }, 60000);

  test('未提供校验器时默认放行全部请求，blockedRequests 为 0', async () => {
    const result = await captureReadableWithBrowser(pageUrl, { waitMs: 150, timeoutMs: 25000 });
    expect(result.title).toBe('抓取测试页');
    expect(result.text).toContain('正文标题');
    expect(result.blockedRequests).toBe(0);
  }, 60000);
});
