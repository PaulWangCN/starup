/**
 * 桌面端可嵌入服务测试：随机端口启动、令牌鉴权（含静态资源）、首次启动引导状态与优雅关闭。
 * 不访问外网、不拉起真实模型；不调用 process.exit（若服务误退出进程，Jest 会直接失败）。
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { startWebServer, RunningWebServer } from '../server';

jest.setTimeout(60000);

const TOKEN = 'desktop-test-token-3f9c1d7a';
let tmpBase = '';
let servers: RunningWebServer[] = [];

async function start(desktop = true, apiOnly = true, dataName = 'data'): Promise<RunningWebServer> {
  const srv = await startWebServer({
    port: 0,
    host: '127.0.0.1',
    dataDir: path.join(tmpBase, dataName),
    version: '26.12.1',
    authToken: TOKEN,
    desktop,
    apiOnly,
  });
  servers.push(srv);
  return srv;
}

async function call(
  srv: RunningWebServer,
  method: string,
  urlPath: string,
  options: { token?: string | null; body?: any } = {}
): Promise<{ status: number; data: any; headers: Headers }> {
  const headers: Record<string, string> = {};
  const token = options.token === undefined ? TOKEN : options.token;
  if (token !== null) headers['X-StarUp-Desktop-Token'] = token;
  if (options.body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${srv.url}${urlPath}`, {
    method,
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });
  const text = await res.text();
  let data: any = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  return { status: res.status, data, headers: res.headers };
}

beforeAll(() => {
  tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'starup-desktop-server-'));
});

afterAll(async () => {
  for (const srv of servers) {
    try {
      await srv.close();
    } catch {
      /* ignore */
    }
  }
  try {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  } catch {
    /* Windows 下偶发占用，忽略清理失败 */
  }
});

describe('startWebServer（桌面端嵌入）', () => {
  test('port=0 分配随机端口，只监听 127.0.0.1，并返回真实地址', async () => {
    const srv = await start();
    expect(srv.port).toBeGreaterThan(0);
    expect(srv.host).toBe('127.0.0.1');
    expect(srv.url).toBe(`http://127.0.0.1:${srv.port}`);
    const health = await call(srv, 'GET', '/api/health');
    expect(health.status).toBe(200);
    expect(health.data).toMatchObject({ ok: true, version: '26.12.1' });
    expect(health.headers.get('x-content-type-options')).toBe('nosniff');
    expect(health.headers.get('x-frame-options')).toBe('DENY');
  });

  test('开启令牌后，缺少或错误令牌的 API 请求一律 401，正确令牌才放行', async () => {
    const srv = await start();
    const missing = await call(srv, 'GET', '/api/health', { token: null });
    expect(missing.status).toBe(401);
    expect(missing.data.error).toMatch(/未授权/);
    const wrong = await call(srv, 'GET', '/api/health', { token: 'wrong-token-with-same-length-000000' });
    expect(wrong.status).toBe(401);
    const wrongLength = await call(srv, 'GET', '/api/health', { token: 'short' });
    expect(wrongLength.status).toBe(401);
    // 写接口同样被拦截，且不会写入数据
    const unauthWrite = await call(srv, 'POST', '/api/providers', {
      token: null,
      body: { name: '未授权配置', provider: 'openai-compatible', baseUrl: 'http://127.0.0.1:9/v1', models: [{ id: 'x' }] },
    });
    expect(unauthWrite.status).toBe(401);
    const ok = await call(srv, 'GET', '/api/setup');
    expect(ok.status).toBe(200);
    // 默认工作区机制已移除：首次启动不会自动创建工作区。
    expect(ok.data).toEqual({ completed: false, hasProvider: false, hasWorkspace: false, skipped: false });
  });

  test('静态资源与 SPA 回退也受令牌保护', async () => {
    const distDir = path.join(tmpBase, 'static-dist');
    fs.mkdirSync(distDir, { recursive: true });
    fs.writeFileSync(path.join(distDir, 'index.html'), '<!doctype html><title>StarUp Test</title>', 'utf8');
    const srv = await startWebServer({
      port: 0,
      dataDir: path.join(tmpBase, 'data-static'),
      version: '26.12.1',
      authToken: TOKEN,
      desktop: true,
      distDir,
    });
    servers.push(srv);
    const noToken = await fetch(`${srv.url}/`);
    expect(noToken.status).toBe(401);
    const withToken = await fetch(`${srv.url}/chat`, { headers: { 'X-StarUp-Desktop-Token': TOKEN } });
    expect(withToken.status).toBe(200);
    expect(await withToken.text()).toContain('StarUp Test');
  });

  test('首次导航用 desktop_token 换取 HttpOnly Cookie 并重定向，后续资源自动携带 Cookie', async () => {
    const distDir = path.join(tmpBase, 'static-dist-cookie');
    fs.mkdirSync(distDir, { recursive: true });
    fs.writeFileSync(path.join(distDir, 'index.html'), '<!doctype html><title>StarUp Cookie</title>', 'utf8');
    const srv = await startWebServer({
      port: 0,
      dataDir: path.join(tmpBase, 'data-cookie'),
      version: '26.12.1',
      authToken: TOKEN,
      desktop: true,
      distDir,
    });
    servers.push(srv);
    const boot = await fetch(`${srv.url}/?desktop_token=${TOKEN}`, { redirect: 'manual' });
    expect(boot.status).toBe(302);
    expect(boot.headers.get('location')).toBe('/');
    const setCookie = boot.headers.get('set-cookie') || '';
    expect(setCookie).toContain(`starup_desktop_session=${TOKEN}`);
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=Strict');
    const cookie = setCookie.split(';')[0];
    // 无 Cookie、无请求头 → 401
    const denied = await fetch(`${srv.url}/api/setup`);
    expect(denied.status).toBe(401);
    // 浏览器后续导航与 API 请求自动带 Cookie
    const page = await fetch(`${srv.url}/chat`, { headers: { Cookie: cookie } });
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('StarUp Cookie');
    const api = await fetch(`${srv.url}/api/setup`, { headers: { Cookie: cookie } });
    expect(api.status).toBe(200);
    expect(((await api.json()) as any).completed).toBe(false);
    // 错误令牌不换 Cookie
    const bad = await fetch(`${srv.url}/?desktop_token=wrong`, { redirect: 'manual' });
    expect(bad.status).toBe(401);
    expect(bad.headers.get('set-cookie')).toBeNull();
  });

  test('首次启动引导：未配置模型时跳过 → skipped=true；配置模型后完成 → skipped=false', async () => {
    // 场景 A：欢迎页直接“稍后设置”
    const srvSkip = await start(true, true, 'data-skip');
    const before = await call(srvSkip, 'GET', '/api/setup');
    expect(before.data).toEqual({ completed: false, hasProvider: false, hasWorkspace: false, skipped: false });
    const skipped = await call(srvSkip, 'POST', '/api/setup/complete');
    expect(skipped.status).toBe(200);
    expect(skipped.data).toMatchObject({ completed: true, skipped: true, hasProvider: false, hasWorkspace: false });
    const list = await call(srvSkip, 'GET', '/api/workspaces');
    expect(list.status).toBe(200);
    expect(list.data.workspaces).toEqual([]);
    // 重启后仍保持已完成
    const persisted = await call(srvSkip, 'GET', '/api/setup');
    expect(persisted.data.completed).toBe(true);
    expect(persisted.data.skipped).toBe(true);

    // 场景 B：保存一个无真实 Key 的模型后完成引导（不要求联网校验 Key）
    const srvDone = await start(true, true, 'data-done');
    const created = await call(srvDone, 'POST', '/api/providers', {
      body: {
        name: 'DeepSeek',
        provider: 'deepseek',
        protocol: 'openai',
        baseUrl: 'https://api.deepseek.com/v1',
        models: [{ id: 'deepseek-flash', name: 'DeepSeek Flash' }],
        defaultModel: 'deepseek-flash',
        modelsSource: 'preset',
      },
    });
    expect(created.status).toBe(201);
    const afterProvider = await call(srvDone, 'GET', '/api/setup');
    expect(afterProvider.data).toMatchObject({ completed: false, hasProvider: true });
    const finished = await call(srvDone, 'POST', '/api/setup/complete');
    expect(finished.data).toMatchObject({ completed: true, hasProvider: true, skipped: false, hasWorkspace: false });
    const providers = await call(srvDone, 'GET', '/api/providers');
    expect(providers.data.providers.length).toBe(1);
    expect(providers.data.defaultConfigId).toBe(providers.data.providers[0].id);
  });

  test('完成引导不再创建/切换默认工作区，也不改动既有工作区列表与设置', async () => {
    const srv = await start(true, true, 'data-setup-workspace');
    const listBefore = await call(srv, 'GET', '/api/workspaces');
    expect(listBefore.status).toBe(200);
    expect(listBefore.data.workspaces).toEqual([]);

    // 用户在引导里选择 / 新建了一个项目目录
    const pickedDir = path.join(tmpBase, 'onboarding-picked-project');
    fs.mkdirSync(pickedDir, { recursive: true });
    const created = await call(srv, 'POST', '/api/workspaces', {
      body: { path: pickedDir, name: '引导选中的项目' },
    });
    expect(created.status).toBe(201);
    const picked = created.data.workspace;
    expect(picked.isDefault).toBeUndefined();

    const settingsBefore = await call(srv, 'GET', '/api/settings');
    for (const key of ['defaultWorkspaceId', 'defaultWorkspaceName', 'defaultWorkspacePath', 'defaultWorkspaceAutoRoot']) {
      expect(settingsBefore.data[key]).toBeUndefined();
    }

    // 不带 / 带上 workspaceId 完成引导都成功，且不会把任何工作区设为默认
    const plain = await call(srv, 'POST', '/api/setup/complete');
    expect(plain.status).toBe(200);
    expect(plain.data).toMatchObject({ completed: true, hasWorkspace: true });
    const finished = await call(srv, 'POST', '/api/setup/complete', { body: { workspaceId: picked.id } });
    expect(finished.status).toBe(200);
    expect(finished.data).toMatchObject({ completed: true, hasWorkspace: true });
    const unknown = await call(srv, 'POST', '/api/setup/complete', { body: { workspaceId: 'no-such-workspace' } });
    expect(unknown.status).toBe(200);
    expect(unknown.data.completed).toBe(true);

    const list = await call(srv, 'GET', '/api/workspaces');
    expect(list.data.workspaces.map((w: any) => w.id)).toEqual([picked.id]);
    for (const w of list.data.workspaces) expect(w.isDefault).toBeUndefined();
    const settings = await call(srv, 'GET', '/api/settings');
    for (const key of ['defaultWorkspaceId', 'defaultWorkspaceName', 'defaultWorkspacePath', 'defaultWorkspaceAutoRoot']) {
      expect(settings.data[key]).toBeUndefined();
    }

    // 即使目录被删，完成引导也不报错回退
    fs.rmSync(pickedDir, { recursive: true, force: true });
    const missingDir = await call(srv, 'POST', '/api/setup/complete', { body: { workspaceId: picked.id } });
    expect(missingDir.status).toBe(200);
    expect(missingDir.data.completed).toBe(true);
  });

  test('Web 模式不要求桌面引导：/api/setup 始终返回 completed=true', async () => {
    const srv = await start(false, true, 'data-web');
    const status = await call(srv, 'GET', '/api/setup');
    expect(status.data.completed).toBe(true);
    expect(status.data.skipped).toBe(false);
    const completed = await call(srv, 'POST', '/api/setup/complete');
    expect(completed.data.completed).toBe(true);
  });

  test('close() 幂等且不退出进程；关闭后端口不再提供服务', async () => {
    const srv = await start();
    const url = `${srv.url}/api/health`;
    const ok = await fetch(url, { headers: { 'X-StarUp-Desktop-Token': TOKEN } });
    expect(ok.status).toBe(200);
    await Promise.all([srv.close(), srv.close()]);
    await expect(fetch(url, { headers: { 'X-StarUp-Desktop-Token': TOKEN } })).rejects.toThrow();
    await srv.close();
  });
});
