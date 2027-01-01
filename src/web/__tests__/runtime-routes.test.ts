/**
 * runtime 控制路由与 runtime 进程入口测试：
 * - /api/runtime/status 与 /api/runtime/drain 经 startWebServer 真实 HTTP 可达（走桌面令牌鉴权，不被 /api 404 兜底拦截）
 * - 缺省 control 与注入 control 两种模式
 * - runtimeMain.parseRuntimeArgs 参数/环境变量解析（主密钥只走 env）
 * - startRuntimeProcess：实例登记 active、心跳刷新、drain 后 stopped 且服务关闭
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { startWebServer, type RunningWebServer } from '../server';
import type { RuntimeControl } from '../runtimeControl';
import { parseRuntimeArgs, startRuntimeProcess, type RuntimeCliArgs } from '../runtimeMain';
import { readRuntimeInstance } from '../runtimeRegistry';

jest.setTimeout(60000);

const TOKEN = 'runtime-routes-token-7b2e';
let tmpBase = '';
const servers: RunningWebServer[] = [];

beforeAll(() => {
  tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'starup-runtime-routes-'));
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
    /* ignore */
  }
});

async function call(
  srv: RunningWebServer,
  method: string,
  urlPath: string,
  options: { token?: string | null; body?: any } = {}
): Promise<{ status: number; data: any }> {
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
  return { status: res.status, data };
}

function newDataDir(name: string): string {
  const dir = path.join(tmpBase, `${name}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

describe('runtime 控制路由（经 startWebServer）', () => {
  test('传入 runtime 选项时暴露 status/drain，且受桌面令牌保护', async () => {
    const beginDrain = jest.fn(async () => undefined);
    const control: Partial<RuntimeControl> = {
      getStatus: () => ({ activeRuns: 2, activeTaskIds: ['task-1', 'task-2'] }),
      isDraining: () => false,
      beginDrain,
    };
    const srv = await startWebServer({
      port: 0,
      dataDir: newDataDir('routes'),
      version: '27.2.0',
      apiOnly: true,
      authToken: TOKEN,
      runtime: { runtimeId: 'rt-routes-1', version: '27.2.0', control, startedAt: 123456, pid: 999 },
    });
    servers.push(srv);
    expect(srv.runtimeId).toBe('rt-routes-1');

    const unauth = await call(srv, 'GET', '/api/runtime/status', { token: null });
    expect(unauth.status).toBe(401);

    const status = await call(srv, 'GET', '/api/runtime/status');
    expect(status.status).toBe(200);
    expect(status.data).toEqual({
      runtimeId: 'rt-routes-1',
      version: '27.2.0',
      pid: 999,
      startedAt: 123456,
      state: 'active',
      draining: false,
      activeRuns: 2,
      activeTaskIds: ['task-1', 'task-2'],
    });

    const bad = await call(srv, 'POST', '/api/runtime/drain', { body: { mode: 'explode' } });
    expect(bad.status).toBe(400);
    expect(bad.data.error).toMatch(/不支持的 drain 模式/);
    expect(beginDrain).not.toHaveBeenCalled();

    const accepted = await call(srv, 'POST', '/api/runtime/drain', { body: { mode: 'pause-at-boundary', timeoutMs: 5000 } });
    expect(accepted.status).toBe(202);
    expect(accepted.data).toMatchObject({
      ok: true,
      accepted: true,
      alreadyDraining: false,
      runtimeId: 'rt-routes-1',
      mode: 'pause-at-boundary',
    });
    // beginDrain 异步触发（不阻塞 202 响应）
    await new Promise((r) => setTimeout(r, 20));
    expect(beginDrain).toHaveBeenCalledTimes(1);
    expect(beginDrain).toHaveBeenCalledWith({ mode: 'pause-at-boundary', timeoutMs: 5000 });
  });

  test('缺省 control：status 报告空闲，drain 缺省 finish-tasks 且立即完成、state 变 draining', async () => {
    const srv = await startWebServer({
      port: 0,
      dataDir: newDataDir('default-control'),
      version: '27.2.0',
      apiOnly: true,
      authToken: TOKEN,
      runtime: { runtimeId: 'rt-routes-2', version: '27.2.0' },
    });
    servers.push(srv);

    const before = await call(srv, 'GET', '/api/runtime/status');
    expect(before.status).toBe(200);
    expect(before.data).toMatchObject({
      runtimeId: 'rt-routes-2',
      version: '27.2.0',
      pid: process.pid,
      state: 'active',
      draining: false,
      activeRuns: 0,
      activeTaskIds: [],
    });

    const drain = await call(srv, 'POST', '/api/runtime/drain', { body: {} });
    expect(drain.status).toBe(202);
    expect(drain.data.mode).toBe('finish-tasks');
    await new Promise((r) => setTimeout(r, 20));
    const after = await call(srv, 'GET', '/api/runtime/status');
    expect(after.data).toMatchObject({ state: 'draining', draining: true });
    // 已 draining 时重复请求返回 alreadyDraining
    const again = await call(srv, 'POST', '/api/runtime/drain', { body: { mode: 'finish-tasks' } });
    expect(again.status).toBe(202);
    expect(again.data.alreadyDraining).toBe(true);
  });

  test('未传 runtime 选项时不暴露控制路由（仍走原有 /api 404 兜底）', async () => {
    const srv = await startWebServer({
      port: 0,
      dataDir: newDataDir('no-runtime'),
      version: '27.2.0',
      apiOnly: true,
      authToken: TOKEN,
    });
    servers.push(srv);
    expect(srv.runtimeId).toBeUndefined();
    const res = await call(srv, 'GET', '/api/runtime/status');
    expect(res.status).toBe(404);
    expect(res.data.error).toMatch(/接口不存在/);
  });
});

describe('runtimeMain.parseRuntimeArgs', () => {
  test('解析命令行参数与桌面令牌环境变量', () => {
    const args = parseRuntimeArgs(
      ['--data-dir', './some-data', '--host', '127.0.0.1', '--port', '3210', '--version', '27.2.0', '--runtime-id', 'rt-1'],
      {}
    );
    expect(args.dataDir).toBe(path.resolve('./some-data'));
    expect(args.host).toBe('127.0.0.1');
    expect(args.port).toBe(3210);
    expect(args.version).toBe('27.2.0');
    expect(args.runtimeId).toBe('rt-1');
    expect(args.desktop).toBe(false);
    expect(args.masterKey).toBeUndefined();
  });

  test('--key=value 形式、默认值，以及桌面令牌来自 --desktop-token 或 STARUP_DESKTOP_TOKEN', () => {
    const dataDir = path.join(tmpBase, 'args-data');
    const viaFlag = parseRuntimeArgs([`--data-dir=${dataDir}`, '--desktop-token=tk-flag'], {});
    expect(viaFlag.dataDir).toBe(path.resolve(dataDir));
    expect(viaFlag.port).toBe(0);
    expect(viaFlag.host).toBe('127.0.0.1');
    expect(viaFlag.desktopToken).toBe('tk-flag');
    expect(viaFlag.desktop).toBe(true);
    expect(viaFlag.runtimeId).toMatch(/^\d+\.\d+\.\d+-/);
    expect(viaFlag.version).toBeTruthy();

    const viaEnv = parseRuntimeArgs(['--data-dir', dataDir], { STARUP_DESKTOP_TOKEN: 'tk-env' });
    expect(viaEnv.desktopToken).toBe('tk-env');
    expect(viaEnv.desktop).toBe(true);
  });

  test('主密钥只读环境变量；命令行传主密钥直接拒绝', () => {
    const dataDir = path.join(tmpBase, 'args-key');
    const fromEnv = parseRuntimeArgs(['--data-dir', dataDir], {
      STARUP_MASTER_KEY: 'aa'.repeat(32),
      STARUP_MASTER_KEY_SOURCE: 'safeStorage',
    });
    expect(fromEnv.masterKey).toBe('aa'.repeat(32));
    expect(fromEnv.masterKeySource).toBe('safeStorage');
    const defaultSource = parseRuntimeArgs(['--data-dir', dataDir], { STARUP_MASTER_KEY: 'bb'.repeat(32) });
    expect(defaultSource.masterKeySource).toBe('masterKey');
    expect(() => parseRuntimeArgs(['--data-dir', dataDir, '--master-key', 'xx'], {})).toThrow(/主密钥不得通过命令行/);
  });

  test('缺少 --data-dir 或非法端口时报错', () => {
    expect(() => parseRuntimeArgs([], {})).toThrow(/缺少必填参数 --data-dir/);
    expect(() => parseRuntimeArgs(['--data-dir', path.join(tmpBase, 'x'), '--port', '99999'], {})).toThrow(/无效的端口/);
    expect(() => parseRuntimeArgs(['--data-dir', path.join(tmpBase, 'x'), '--port', 'abc'], {})).toThrow(/无效的端口/);
  });
});

describe('runtimeMain.startRuntimeProcess', () => {
  test('启动后登记 active、刷新心跳；drain 后写 draining → stopped 并关闭服务', async () => {
    const dataDir = path.join(tmpBase, 'process-drain');
    fs.mkdirSync(dataDir, { recursive: true });
    const cliArgs: RuntimeCliArgs = {
      dataDir,
      host: '127.0.0.1',
      port: 0,
      version: '27.2.0',
      runtimeId: 'rt-proc-drain',
      desktop: false,
    };
    let drainedCallback = 0;
    const handle = await startRuntimeProcess({
      args: cliArgs,
      heartbeatMs: 25,
      onDrained: () => {
        drainedCallback += 1;
      },
      log: () => undefined,
    });
    try {
      const active = readRuntimeInstance(dataDir, 'rt-proc-drain');
      expect(active).toMatchObject({
        id: 'rt-proc-drain',
        version: '27.2.0',
        pid: process.pid,
        state: 'active',
        url: handle.server.url,
        port: handle.server.port,
        drainMode: null,
        executablePath: process.execPath,
      });
      expect(handle.getInstance().state).toBe('active');
      expect(handle.isDraining()).toBe(false);

      // 心跳：等待数倍于 heartbeatMs 后 heartbeatAt 已刷新
      const firstBeat = active!.heartbeatAt;
      await new Promise((r) => setTimeout(r, 120));
      const refreshed = readRuntimeInstance(dataDir, 'rt-proc-drain');
      expect(refreshed!.state).toBe('active');
      expect(refreshed!.heartbeatAt).toBeGreaterThan(firstBeat);

      // 控制接口真实可达：status 返回 active
      const status = await fetch(`${handle.server.url}/api/runtime/status`);
      expect(status.status).toBe(200);
      const statusBody: any = await status.json();
      expect(statusBody).toMatchObject({
        runtimeId: 'rt-proc-drain',
        version: '27.2.0',
        state: 'active',
        draining: false,
        activeRuns: 0,
        activeTaskIds: [],
      });

      // 经 HTTP 触发 drain：状态变为 draining，随后 completed 关闭服务并写 stopped
      const drainRes = await fetch(`${handle.server.url}/api/runtime/drain`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'finish-tasks' }),
      });
      expect(drainRes.status).toBe(202);
      await handle.drain('finish-tasks');
      await new Promise((r) => setTimeout(r, 60));
      const stopped = readRuntimeInstance(dataDir, 'rt-proc-drain');
      expect(stopped).toMatchObject({ state: 'stopped', drainMode: 'finish-tasks' });
      expect(stopped!.drainingAt).toBeGreaterThan(0);
      expect(stopped!.stoppedAt).toBeGreaterThanOrEqual(stopped!.drainingAt!);
      expect(handle.getInstance().state).toBe('stopped');
      expect(drainedCallback).toBe(1);
      // 服务已关闭，不再可达
      await expect(fetch(`${handle.server.url}/api/runtime/status`)).rejects.toThrow();
    } finally {
      await handle.stop();
    }
  });

  test('startRuntimeProcess 在端口被占用时启动失败并清理实例登记', async () => {
    const dataDir = path.join(tmpBase, 'process-fail');
    fs.mkdirSync(dataDir, { recursive: true });
    const squatter = await startWebServer({
      port: 0,
      dataDir: newDataDir('squatter'),
      version: '27.2.0',
      apiOnly: true,
    });
    servers.push(squatter);
    await expect(
      startRuntimeProcess({
        args: { dataDir, host: '127.0.0.1', port: squatter.port, version: '27.2.0', runtimeId: 'rt-proc-fail', desktop: false },
        log: () => undefined,
      })
    ).rejects.toThrow();
    expect(readRuntimeInstance(dataDir, 'rt-proc-fail')).toBeNull();
  });

  test('生产路径控制面接到 WebRunner：/api/runtime/status 报真实活跃 run，drain 走 runner.beginDrain', async () => {
    const dataDir = path.join(tmpBase, 'process-control-wiring');
    fs.mkdirSync(dataDir, { recursive: true });
    const handle = await startRuntimeProcess({
      args: { dataDir, host: '127.0.0.1', port: 0, version: '27.2.0', runtimeId: 'rt-proc-wiring', desktop: false },
      heartbeatMs: 25,
      log: () => undefined,
    });
    try {
      // status 必须来自真实 runner（不是恒 0 的占位实现）
      const statusSpy = jest
        .spyOn(handle.server.runner, 'getStatus')
        .mockReturnValue({ activeRuns: 2, activeTaskIds: ['t-1', 't-2'] });
      const statusRes = await fetch(`${handle.server.url}/api/runtime/status`);
      expect(statusRes.status).toBe(200);
      const statusBody: any = await statusRes.json();
      expect(statusBody).toMatchObject({ activeRuns: 2, activeTaskIds: ['t-1', 't-2'] });
      statusSpy.mockRestore();

      // drain 必须走 runner 的排空语义（而不是直接关服务把在飞 run 掐掉）
      const drainSpy = jest.spyOn(handle.server.runner, 'beginDrain').mockResolvedValue(undefined);
      const res = await fetch(`${handle.server.url}/api/runtime/drain`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'finish-tasks' }),
      });
      expect(res.status).toBe(202);
      await handle.drain('finish-tasks');
      expect(drainSpy).toHaveBeenCalled();
      expect(drainSpy.mock.calls[0][0]).toMatchObject({ mode: 'finish-tasks' });
      drainSpy.mockRestore();
    } finally {
      await handle.stop();
    }
  });
});
