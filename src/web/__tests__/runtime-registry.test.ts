/**
 * runtime 实例登记与租约判活测试：
 * - 原子写/读取/删除（临时文件不残留、损坏记录跳过）
 * - 判活：state、心跳过期、进程已死（真实已退出子进程 pid）
 * - liveInstances / pruneDeadInstances
 */
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  RUNTIME_HEARTBEAT_STALE_MS,
  isInstanceLive,
  isProcessAlive,
  liveInstances,
  newRuntimeId,
  pruneDeadInstances,
  readRuntimeInstance,
  readRuntimeInstances,
  removeRuntimeInstance,
  runtimeInstancesDir,
  writeRuntimeInstance,
  type RuntimeInstanceState,
} from '../runtimeRegistry';

let tmpBase = '';

beforeAll(() => {
  tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'starup-runtime-registry-'));
});

afterAll(() => {
  try {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  } catch {
    /* Windows 偶发占用，忽略清理失败 */
  }
});

function freshDataDir(name: string): string {
  const dir = path.join(tmpBase, name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function deadPid(): number {
  // spawnSync 返回的进程已退出，其 pid 一定已死（且短期内不会被系统复用）。
  const res = spawnSync(process.execPath, ['-e', ''], { windowsHide: true });
  if (!res.pid) throw new Error('无法获取已退出子进程的 pid');
  return res.pid;
}

function makeInstance(overrides: Partial<RuntimeInstanceState> = {}): RuntimeInstanceState {
  const now = Date.now();
  return {
    id: 'v27-1-3-test-a',
    version: '27.1.3',
    pid: process.pid,
    port: 43210,
    url: 'http://127.0.0.1:43210',
    state: 'active',
    startedAt: now - 1000,
    heartbeatAt: now,
    drainMode: null,
    ...overrides,
  };
}

describe('runtimeRegistry 实例登记', () => {
  test('原子写入、读取、列表与删除；不残留临时文件', () => {
    const dataDir = freshDataDir('roundtrip');
    const inst = makeInstance();
    const file = writeRuntimeInstance(dataDir, inst);
    expect(file).toBe(path.join(runtimeInstancesDir(dataDir), `${inst.id}.json`));
    expect(readRuntimeInstance(dataDir, inst.id)).toEqual(inst);
    const files = fs.readdirSync(runtimeInstancesDir(dataDir));
    expect(files).toEqual([`${inst.id}.json`]);

    // 覆盖写同一实例：状态更新为新内容，仍只有一个文件
    const drained: RuntimeInstanceState = { ...inst, state: 'draining', drainingAt: Date.now(), drainMode: 'finish-tasks' };
    writeRuntimeInstance(dataDir, drained);
    expect(readRuntimeInstance(dataDir, inst.id)).toEqual(drained);

    removeRuntimeInstance(dataDir, inst.id);
    expect(readRuntimeInstance(dataDir, inst.id)).toBeNull();
    expect(fs.readdirSync(runtimeInstancesDir(dataDir))).toEqual([]);
  });

  test('readRuntimeInstances 跳过损坏 JSON 与非法记录，并按启动时间排序', () => {
    const dataDir = freshDataDir('corrupt');
    const dir = runtimeInstancesDir(dataDir);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'broken.json'), '{not json', 'utf8');
    fs.writeFileSync(path.join(dir, 'shape.json'), JSON.stringify({ id: 'shape', foo: 1 }), 'utf8');
    fs.writeFileSync(path.join(dir, 'ignored.txt'), 'x', 'utf8');
    const late = makeInstance({ id: 'later-instance', startedAt: 2000, heartbeatAt: 2000 });
    const early = makeInstance({ id: 'earlier-instance', startedAt: 1000, heartbeatAt: 1000 });
    writeRuntimeInstance(dataDir, late);
    writeRuntimeInstance(dataDir, early);
    const list = readRuntimeInstances(dataDir);
    expect(list.map((i) => i.id)).toEqual(['earlier-instance', 'later-instance']);
  });

  test('非法 id 写读都拒绝或返回 null，不会越出 instances 目录', () => {
    const dataDir = freshDataDir('badid');
    expect(() => writeRuntimeInstance(dataDir, makeInstance({ id: '../escape' }))).toThrow();
    expect(readRuntimeInstance(dataDir, '../escape')).toBeNull();
    expect(removeRuntimeInstance(dataDir, '../escape')).toBeUndefined();
  });

  test('newRuntimeId 生成安全且唯一的 id', () => {
    const a = newRuntimeId('27.1.3');
    const b = newRuntimeId('27.1.3');
    expect(a).not.toBe(b);
    expect(a).toMatch(/^[A-Za-z0-9][A-Za-z0-9._-]*$/);
    expect(a.startsWith('27.1.3-')).toBe(true);
    // 版本号中的异常字符被清洗为安全字符
    expect(newRuntimeId('1.0/../../x')).toMatch(/^[A-Za-z0-9][A-Za-z0-9._-]*$/);
    expect(newRuntimeId('1.0/../../x')).not.toContain('..');
  });
});

describe('runtimeRegistry 判活', () => {
  test('isProcessAlive：当前进程存活，已退出进程为死，非法 pid 为死', () => {
    expect(isProcessAlive(process.pid)).toBe(true);
    expect(isProcessAlive(deadPid())).toBe(false);
    expect(isProcessAlive(0)).toBe(false);
    expect(isProcessAlive(-1)).toBe(false);
    expect(isProcessAlive(Number.NaN)).toBe(false);
    expect(isProcessAlive(1.5)).toBe(false);
  });

  test('isInstanceLive：active + 新心跳 + 存活进程为活；stopped / 心跳过期 / 进程已死为死', () => {
    const now = 1_000_000;
    const base = makeInstance({ heartbeatAt: now - 1000, pid: process.pid });
    expect(isInstanceLive(base, { now })).toBe(true);
    // 心跳刚好在过期边界内仍算活，超过 staleMs 判死
    expect(isInstanceLive({ ...base, heartbeatAt: now - RUNTIME_HEARTBEAT_STALE_MS }, { now })).toBe(true);
    expect(isInstanceLive({ ...base, heartbeatAt: now - RUNTIME_HEARTBEAT_STALE_MS - 1 }, { now })).toBe(false);
    // 自定义 staleMs
    expect(isInstanceLive({ ...base, heartbeatAt: now - 500 }, { now, staleMs: 100 })).toBe(false);
    // 已停止 / 已死进程
    expect(isInstanceLive({ ...base, state: 'stopped' }, { now })).toBe(false);
    expect(isInstanceLive({ ...base, pid: deadPid() }, { now })).toBe(false);
    // starting / draining 只要心跳与进程都在，仍视为 live（宿主需要看到它们）
    expect(isInstanceLive({ ...base, state: 'starting' }, { now })).toBe(true);
    expect(isInstanceLive({ ...base, state: 'draining' }, { now })).toBe(true);
  });

  test('liveInstances 只返回存活实例；pruneDeadInstances 清理死亡记录并保留活的', () => {
    const dataDir = freshDataDir('live');
    const now = Date.now();
    const alive = makeInstance({ id: 'alive-instance', heartbeatAt: now });
    const stopped = makeInstance({ id: 'stopped-instance', state: 'stopped', heartbeatAt: now, stoppedAt: now });
    const stale = makeInstance({ id: 'stale-instance', heartbeatAt: now - RUNTIME_HEARTBEAT_STALE_MS - 5000 });
    const dead = makeInstance({ id: 'dead-instance', pid: deadPid(), heartbeatAt: now });
    for (const inst of [alive, stopped, stale, dead]) writeRuntimeInstance(dataDir, inst);

    expect(liveInstances(dataDir, { now }).map((i) => i.id)).toEqual(['alive-instance']);

    const pruned = pruneDeadInstances(dataDir, { now });
    expect(pruned.map((i) => i.id).sort()).toEqual(['dead-instance', 'stale-instance', 'stopped-instance']);
    expect(readRuntimeInstances(dataDir).map((i) => i.id)).toEqual(['alive-instance']);
  });

  test('空数据目录返回空列表，不报错', () => {
    const dataDir = freshDataDir('empty');
    expect(readRuntimeInstances(dataDir)).toEqual([]);
    expect(liveInstances(dataDir)).toEqual([]);
    expect(pruneDeadInstances(dataDir)).toEqual([]);
  });
});
