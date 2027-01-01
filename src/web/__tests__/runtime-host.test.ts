/**
 * RuntimeHost 测试：同版本复用、旧版本 drain、新版本 materialize+launch+等待 active、
 * 超时/提前退出清理子进程、drainAll 与 listLive。全部用注入的 launch/fetch，不拉起真实进程。
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { RuntimeHost, type ChildLike, type RuntimeFetch, type RuntimeLaunchSpec } from '../runtimeHost';
import { materializeRuntimeBundle, runtimeVersionDir } from '../runtimeBundle';
import { readRuntimeInstances, writeRuntimeInstance, type RuntimeInstanceState } from '../runtimeRegistry';

let tmpBase = '';
let seq = 0;

beforeAll(() => {
  tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'starup-runtime-host-'));
});

afterAll(() => {
  try {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
});

function makeDataDir(name: string): string {
  seq += 1;
  const dir = path.join(tmpBase, `${name}-${seq}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function makeSourceRoot(): string {
  seq += 1;
  const root = path.join(tmpBase, `src-${seq}`);
  fs.mkdirSync(path.join(root, 'dist', 'web'), { recursive: true });
  fs.writeFileSync(path.join(root, 'dist', 'web', 'runtimeMain.js'), '// entry\n', 'utf8');
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'starup', version: '27.2.0' }), 'utf8');
  fs.mkdirSync(path.join(root, 'web', 'dist'), { recursive: true });
  fs.writeFileSync(path.join(root, 'web', 'dist', 'index.html'), '<!doctype html>', 'utf8');
  return root;
}

let portSeq = 43000;
function writeLive(dataDir: string, id: string, version: string, overrides: Partial<RuntimeInstanceState> = {}): RuntimeInstanceState {
  portSeq += 1;
  const now = Date.now();
  const inst: RuntimeInstanceState = {
    id,
    version,
    pid: process.pid,
    port: portSeq,
    url: `http://127.0.0.1:${portSeq}`,
    state: 'active',
    startedAt: now - 1000,
    heartbeatAt: now,
    drainMode: null,
    ...overrides,
  };
  writeRuntimeInstance(dataDir, inst);
  return inst;
}

interface FetchCall {
  url: string;
  method?: string;
  body: any;
  headers: Record<string, string>;
}

function makeFetch(respond?: (call: FetchCall) => { ok: boolean; status: number } | Promise<{ ok: boolean; status: number }>) {
  const calls: FetchCall[] = [];
  const fn: RuntimeFetch = async (url, init) => {
    const call: FetchCall = {
      url,
      method: init?.method,
      body: init?.body ? JSON.parse(init.body) : undefined,
      headers: init?.headers ?? {},
    };
    calls.push(call);
    if (respond) return respond(call);
    return { ok: true, status: 202 };
  };
  return { fetch: fn, calls };
}

function argValue(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  return idx >= 0 ? args[idx + 1] : undefined;
}

/** 假 launcher：校验 bundle 目录后把实例登记写成 active，并返回假子进程。 */
function activeLauncher(
  dataDir: string,
  version: string,
  expectedBundleDir: string,
  onSpawn?: (call: { bundleDir: string; args: string[] }) => void
): { launch: (bundleDir: string, args: string[]) => RuntimeLaunchSpec | ChildLike; kill: jest.Mock; spawned: string[][] } {
  const kill = jest.fn();
  const spawned: string[][] = [];
  const launch = (bundleDir: string, args: string[]): RuntimeLaunchSpec | ChildLike => {
    spawned.push(args);
    onSpawn?.({ bundleDir, args });
    expect(bundleDir).toBe(expectedBundleDir);
    const runtimeId = argValue(args, '--runtime-id');
    expect(runtimeId).toBeTruthy();
    writeLive(dataDir, String(runtimeId), version, { port: 44111, url: 'http://127.0.0.1:44111' });
    const child: ChildLike = { pid: 44111, exitCode: null, kill };
    return child;
  };
  return { launch, kill, spawned };
}

describe('RuntimeHost.ensureRuntime', () => {
  test('存在同版本 active 实例时直接复用其 url，不调用 launch', async () => {
    const dataDir = makeDataDir('reuse');
    const same = writeLive(dataDir, 'same-version', '27.1.3');
    const { fetch, calls } = makeFetch();
    const launch = jest.fn(() => {
      throw new Error('同版本存活时不应启动新进程');
    });
    const host = new RuntimeHost({ dataDir, version: '27.1.3', launch, fetch, sleep: async () => undefined, log: () => undefined });
    const res = await host.ensureRuntime();
    expect(res.reused).toBe(true);
    expect(res.runtimeId).toBe(same.id);
    expect(res.url).toBe(same.url);
    expect(res.drained).toEqual([]);
    expect(res.child).toBeUndefined();
    expect(launch).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
  });

  test('复用同版本实例时向旧版本 live 实例发 drain（带桌面令牌头与 finish-tasks）', async () => {
    const dataDir = makeDataDir('drain-old');
    const same = writeLive(dataDir, 'same-version', '27.1.3');
    const old = writeLive(dataDir, 'old-version', '27.0.0');
    const draining = writeLive(dataDir, 'already-draining', '27.0.0', { state: 'draining' });
    const { fetch, calls } = makeFetch();
    const host = new RuntimeHost({
      dataDir,
      version: '27.1.3',
      launch: jest.fn() as any,
      fetch,
      desktopToken: 'token-abc',
      sleep: async () => undefined,
      log: () => undefined,
    });
    const res = await host.ensureRuntime();
    expect(res.reused).toBe(true);
    expect(res.runtimeId).toBe(same.id);
    expect(res.drained).toEqual([old.id]);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(`${old.url}/api/runtime/drain`);
    expect(calls[0].method).toBe('POST');
    expect(calls[0].body).toEqual({ mode: 'finish-tasks' });
    expect(calls[0].headers['x-starup-desktop-token']).toBe('token-abc');
    // 已经在 draining 的实例不重复打扰
    expect(res.drained).not.toContain(draining.id);
  });

  test('旧实例 drain 失败只记日志，不阻断宿主复用', async () => {
    const dataDir = makeDataDir('drain-fail');
    const same = writeLive(dataDir, 'same-version', '27.1.3');
    writeLive(dataDir, 'old-version', '27.0.0');
    const logs: string[] = [];
    const { fetch, calls } = makeFetch(() => {
      throw new Error('ECONNREFUSED');
    });
    const host = new RuntimeHost({
      dataDir,
      version: '27.1.3',
      launch: jest.fn() as any,
      fetch,
      sleep: async () => undefined,
      log: (m) => logs.push(m),
    });
    const res = await host.ensureRuntime();
    expect(res.reused).toBe(true);
    expect(res.runtimeId).toBe(same.id);
    expect(res.drained).toEqual([]);
    expect(calls).toHaveLength(1);
    expect(logs.join('\n')).toMatch(/drain 失败/);
  });

  test('无同版本实例时 materialize bundle、启动新版本进程、等待 active，并给旧版本发 drain', async () => {
    const dataDir = makeDataDir('start-new');
    const old = writeLive(dataDir, 'old-version', '27.1.3');
    const sourceRoot = makeSourceRoot();
    const expectedDir = runtimeVersionDir(dataDir, '27.2.0');
    const { launch, spawned } = activeLauncher(dataDir, '27.2.0', expectedDir, ({ bundleDir }) => {
      expect(fs.existsSync(path.join(bundleDir, 'manifest.json'))).toBe(true);
      expect(fs.existsSync(path.join(bundleDir, 'dist', 'web', 'runtimeMain.js'))).toBe(true);
    });
    const { fetch, calls } = makeFetch();
    const host = new RuntimeHost({
      dataDir,
      version: '27.2.0',
      sourceRoot,
      launch,
      fetch,
      sleep: async () => undefined,
      log: () => undefined,
      pollIntervalMs: 5,
      startTimeoutMs: 1000,
    });
    const res = await host.ensureRuntime();
    expect(res.reused).toBe(false);
    expect(res.url).toBe('http://127.0.0.1:44111');
    expect(res.port).toBe(44111);
    expect(res.child?.pid).toBe(44111);
    expect(res.drained).toEqual([old.id]);
    expect(spawned).toHaveLength(1);
    const args = spawned[0];
    expect(argValue(args, '--data-dir')).toBe(dataDir);
    expect(argValue(args, '--version')).toBe('27.2.0');
    expect(argValue(args, '--host')).toBe('127.0.0.1');
    expect(argValue(args, '--port')).toBe('0');
    // 新实例的 runtimeId 由 host 生成并登记
    expect(argValue(args, '--runtime-id')).toBe(res.runtimeId);
    expect(calls.map((c) => c.url)).toEqual([`${old.url}/api/runtime/drain`]);
    const insts = readRuntimeInstances(dataDir);
    expect(insts.find((i) => i.id === res.runtimeId)?.state).toBe('active');
  });

  test('已有就绪版本快照时可省略 sourceRoot', async () => {
    const dataDir = makeDataDir('preready');
    materializeRuntimeBundle({ dataDir, version: '27.2.0', sourceRoot: makeSourceRoot() });
    const expectedDir = runtimeVersionDir(dataDir, '27.2.0');
    const { launch } = activeLauncher(dataDir, '27.2.0', expectedDir);
    const host = new RuntimeHost({
      dataDir,
      version: '27.2.0',
      launch,
      fetch: makeFetch().fetch,
      sleep: async () => undefined,
      log: () => undefined,
      pollIntervalMs: 5,
      startTimeoutMs: 1000,
    });
    const res = await host.ensureRuntime();
    expect(res.reused).toBe(false);
    expect(res.url).toBe('http://127.0.0.1:44111');
  });

  test('既无 sourceRoot 也无就绪快照时报错', async () => {
    const dataDir = makeDataDir('nobundle');
    const host = new RuntimeHost({
      dataDir,
      version: '27.9.9',
      launch: jest.fn() as any,
      fetch: makeFetch().fetch,
      sleep: async () => undefined,
      log: () => undefined,
    });
    await expect(host.ensureRuntime()).rejects.toThrow(/缺少 runtime 版本快照/);
  });

  test('新进程超时未进入 active：杀子进程并报错', async () => {
    const dataDir = makeDataDir('timeout');
    materializeRuntimeBundle({ dataDir, version: '27.2.0', sourceRoot: makeSourceRoot() });
    const kill = jest.fn();
    const host = new RuntimeHost({
      dataDir,
      version: '27.2.0',
      launch: () => ({ pid: 45000, exitCode: null, kill }),
      fetch: makeFetch().fetch,
      sleep: async () => undefined,
      log: () => undefined,
      startTimeoutMs: 30,
      pollIntervalMs: 5,
    });
    await expect(host.ensureRuntime()).rejects.toThrow(/未进入 active/);
    expect(kill).toHaveBeenCalled();
  });

  test('子进程启动后提前退出：立即报错并清理', async () => {
    const dataDir = makeDataDir('early-exit');
    materializeRuntimeBundle({ dataDir, version: '27.2.0', sourceRoot: makeSourceRoot() });
    const kill = jest.fn();
    const host = new RuntimeHost({
      dataDir,
      version: '27.2.0',
      launch: () => ({ pid: 45001, exitCode: 1, kill }),
      fetch: makeFetch().fetch,
      sleep: async () => undefined,
      log: () => undefined,
      startTimeoutMs: 5000,
      pollIntervalMs: 5,
    });
    await expect(host.ensureRuntime()).rejects.toThrow(/提前退出/);
    expect(kill).toHaveBeenCalled();
  });

  test('launch 返回 RuntimeLaunchSpec（真实 spawn 路径）：模拟执行器写入 active 实例', async () => {
    const dataDir = makeDataDir('spec');
    materializeRuntimeBundle({ dataDir, version: '27.2.0', sourceRoot: makeSourceRoot() });
    const expectedDir = runtimeVersionDir(dataDir, '27.2.0');
    let runtimeIdSeen = '';
    // 用 node 执行真实子进程：子进程按 runtimeMain 协议写一份 active 实例登记后退出。
    const script = [
      "const fs=require('fs'),path=require('path');",
      'const argv=process.argv;',
      "const get=(k)=>argv[argv.indexOf(k)+1];",
      "const dir=path.join(get('--data-dir'),'runtimes','instances');",
      'fs.mkdirSync(dir,{recursive:true});',
      'const now=Date.now();',
      "fs.writeFileSync(path.join(dir,get('--runtime-id')+'.json'),JSON.stringify({id:get('--runtime-id'),version:get('--version'),pid:process.pid,port:45002,url:'http://127.0.0.1:45002',state:'active',startedAt:now,heartbeatAt:now,drainMode:null}));",
    ].join('');
    const host = new RuntimeHost({
      dataDir,
      version: '27.2.0',
      launch: (_bundleDir, args) => {
        runtimeIdSeen = String(argValue(args, '--runtime-id'));
        return { command: process.execPath, args: ['-e', script, '--', ...args] };
      },
      fetch: makeFetch().fetch,
      sleep: async (ms) => new Promise((r) => setTimeout(r, ms)),
      log: () => undefined,
      startTimeoutMs: 5000,
      pollIntervalMs: 10,
    });
    const res = await host.ensureRuntime();
    expect(res.reused).toBe(false);
    expect(res.runtimeId).toBe(runtimeIdSeen);
    expect(res.instance.url).toBe('http://127.0.0.1:45002');
    expect(res.child?.pid).toBeGreaterThan(0);
    expect(readRuntimeInstances(dataDir).some((i) => i.id === runtimeIdSeen)).toBe(true);
    expect(fs.existsSync(expectedDir)).toBe(true);
  });
});

describe('RuntimeHost.drainAll 与 listLive', () => {
  test('listLive 只返回存活实例（心跳过期或不活跃的不算）', () => {
    const dataDir = makeDataDir('list');
    const live = writeLive(dataDir, 'live-one', '27.1.3');
    writeLive(dataDir, 'stale-one', '27.1.3', { heartbeatAt: Date.now() - 60_000 });
    writeLive(dataDir, 'stopped-one', '27.1.3', { state: 'stopped' });
    const host = new RuntimeHost({
      dataDir,
      version: '27.1.3',
      launch: jest.fn() as any,
      fetch: makeFetch().fetch,
      log: () => undefined,
    });
    expect(host.listLive().map((i) => i.id)).toEqual([live.id]);
  });

  test('drainAll 向全部 live 实例发 drain，记录每个结果（失败不抛错）', async () => {
    const dataDir = makeDataDir('drain-all');
    const a = writeLive(dataDir, 'inst-a', '27.1.3');
    const b = writeLive(dataDir, 'inst-b', '27.2.0');
    const { fetch, calls } = makeFetch((call) =>
      call.url.includes(':') && call.url === `${b.url}/api/runtime/drain`
        ? { ok: false, status: 503 }
        : { ok: true, status: 202 }
    );
    const logs: string[] = [];
    const host = new RuntimeHost({
      dataDir,
      version: '27.2.0',
      launch: jest.fn() as any,
      fetch,
      desktopToken: 'tk',
      log: (m) => logs.push(m),
    });
    const attempts = await host.drainAll('pause-at-boundary');
    expect(attempts).toHaveLength(2);
    expect(calls.map((c) => c.body)).toEqual([{ mode: 'pause-at-boundary' }, { mode: 'pause-at-boundary' }]);
    expect(calls.every((c) => c.headers['x-starup-desktop-token'] === 'tk')).toBe(true);
    const byId = new Map(attempts.map((x) => [x.runtimeId, x]));
    expect(byId.get(a.id)?.ok).toBe(true);
    expect(byId.get(a.id)?.status).toBe(202);
    expect(byId.get(b.id)?.ok).toBe(false);
    expect(byId.get(b.id)?.status).toBe(503);
    expect(logs.join('\n')).toMatch(/drain 失败/);
  });

  test('drainAll 支持 predicate 过滤', async () => {
    const dataDir = makeDataDir('drain-filter');
    const a = writeLive(dataDir, 'inst-a', '27.1.3');
    writeLive(dataDir, 'inst-b', '27.2.0');
    const { fetch, calls } = makeFetch();
    const host = new RuntimeHost({ dataDir, version: '27.2.0', launch: jest.fn() as any, fetch, log: () => undefined });
    const attempts = await host.drainAll('finish-tasks', (inst) => inst.version === '27.1.3');
    expect(attempts.map((x) => x.runtimeId)).toEqual([a.id]);
    expect(calls).toHaveLength(1);
  });
});
