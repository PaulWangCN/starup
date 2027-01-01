/**
 * runtime 进程实例登记：<dataDir>/runtimes/instances/<id>.json。
 *
 * 常驻 runtime 进程启动后写一份实例记录（status/active/draining/stopped）并周期刷新心跳；
 * 宿主（Electron 主进程 / CLI）通过它发现可用实例、判断存活、在升级时向旧版本发 drain。
 * 进程意外退出时记录会残留，由 isInstanceLive / pruneDeadInstances 按心跳与 pid 判死。
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import type { RuntimeDrainMode } from './runtimeControl';

export type RuntimeInstanceStateValue = 'starting' | 'active' | 'draining' | 'stopped';

export interface RuntimeInstanceState {
  id: string;
  version: string;
  pid: number;
  port: number;
  url: string;
  state: RuntimeInstanceStateValue;
  startedAt: number;
  heartbeatAt: number;
  drainingAt?: number;
  stoppedAt?: number;
  drainMode?: RuntimeDrainMode | null;
  /**
   * runtime 进程实际使用的可执行文件路径（process.execPath）。
   * 宿主复用实例时据此判断是否跑在安装目录之外的引擎副本上（Windows 打包态 rolling 的前提）。
   */
  executablePath?: string;
}

/** 心跳超过该时长未刷新即视为失联（runtimeMain 每 2s 刷新一次，留足抖动余量）。 */
export const RUNTIME_HEARTBEAT_STALE_MS = 15_000;

export interface LiveInstanceOptions {
  now?: number;
  staleMs?: number;
}

const INSTANCE_STATES: readonly RuntimeInstanceStateValue[] = ['starting', 'active', 'draining', 'stopped'];
const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function sanitizeVersionForId(version: string): string {
  const cleaned = String(version ?? '')
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/\.{2,}/g, '.')
    .replace(/^-+|-+$/g, '');
  return cleaned || 'runtime';
}

export function runtimeInstancesDir(dataDir: string): string {
  return path.join(path.resolve(dataDir), 'runtimes', 'instances');
}

export function runtimeInstanceFile(dataDir: string, id: string): string {
  if (!SAFE_ID_RE.test(id)) throw new Error(`非法的 runtime 实例 id：${String(id)}`);
  return path.join(runtimeInstancesDir(dataDir), `${id}.json`);
}

/** 生成新的 runtime 实例 id（只含安全字符，可直接用作文件名）。 */
export function newRuntimeId(version?: string): string {
  const stamp = Date.now().toString(36);
  const rand = crypto.randomBytes(4).toString('hex');
  return `${sanitizeVersionForId(version || 'runtime')}-${stamp}-${rand}`;
}

function normalizeInstance(raw: any): RuntimeInstanceState | null {
  if (!raw || typeof raw !== 'object') return null;
  if (typeof raw.id !== 'string' || !SAFE_ID_RE.test(raw.id)) return null;
  if (typeof raw.version !== 'string' || !raw.version) return null;
  if (typeof raw.pid !== 'number' || !Number.isInteger(raw.pid) || raw.pid <= 0) return null;
  if (typeof raw.state !== 'string' || !INSTANCE_STATES.includes(raw.state as RuntimeInstanceStateValue)) return null;
  const heartbeatAt = Number(raw.heartbeatAt);
  if (!Number.isFinite(heartbeatAt)) return null;
  const startedAt = Number(raw.startedAt);
  const out: RuntimeInstanceState = {
    id: raw.id,
    version: raw.version,
    pid: raw.pid,
    port: Number.isFinite(Number(raw.port)) ? Number(raw.port) : 0,
    url: typeof raw.url === 'string' ? raw.url : '',
    state: raw.state as RuntimeInstanceStateValue,
    startedAt: Number.isFinite(startedAt) ? startedAt : heartbeatAt,
    heartbeatAt,
    drainMode: raw.drainMode === 'finish-tasks' || raw.drainMode === 'pause-at-boundary' ? raw.drainMode : null,
  };
  if (Number.isFinite(Number(raw.drainingAt))) out.drainingAt = Number(raw.drainingAt);
  if (Number.isFinite(Number(raw.stoppedAt))) out.stoppedAt = Number(raw.stoppedAt);
  if (typeof raw.executablePath === 'string' && raw.executablePath) out.executablePath = raw.executablePath;
  return out;
}

/** 原子写实例记录：先写同目录临时文件再 rename，读方不会看到半截 JSON。 */
export function writeRuntimeInstance(dataDir: string, instance: RuntimeInstanceState): string {
  const file = runtimeInstanceFile(dataDir, instance.id);
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(instance, null, 2)}\n`, 'utf8');
    fs.renameSync(tmp, file);
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      /* ignore */
    }
    throw err;
  }
  return file;
}

export function readRuntimeInstance(dataDir: string, id: string): RuntimeInstanceState | null {
  let file: string;
  try {
    file = runtimeInstanceFile(dataDir, id);
  } catch {
    return null;
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return normalizeInstance(parsed);
  } catch {
    return null;
  }
}

/** 读取全部实例记录（跳过损坏/非法文件；目录不存在时返回空数组）。 */
export function readRuntimeInstances(dataDir: string): RuntimeInstanceState[] {
  const dir = runtimeInstancesDir(dataDir);
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const out: RuntimeInstanceState[] = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
      const inst = normalizeInstance(parsed);
      if (inst) out.push(inst);
    } catch {
      /* 损坏或半截写入的记录跳过 */
    }
  }
  out.sort((a, b) => a.startedAt - b.startedAt || a.id.localeCompare(b.id));
  return out;
}

export function removeRuntimeInstance(dataDir: string, id: string): void {
  let file: string;
  try {
    file = runtimeInstanceFile(dataDir, id);
  } catch {
    return;
  }
  try {
    fs.rmSync(file, { force: true });
  } catch {
    /* ignore */
  }
}

/** 进程是否存在；EPERM（存在但无权限发信号）同样视为存活。 */
export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    return !!err && err.code === 'EPERM';
  }
}

/** 实例是否存活：未标记停止、心跳未过期、进程仍在。 */
export function isInstanceLive(inst: RuntimeInstanceState, opts: LiveInstanceOptions = {}): boolean {
  if (!inst || inst.state === 'stopped') return false;
  const now = opts.now ?? Date.now();
  const staleMs = opts.staleMs ?? RUNTIME_HEARTBEAT_STALE_MS;
  if (!Number.isFinite(inst.heartbeatAt)) return false;
  if (now - inst.heartbeatAt > staleMs) return false;
  return isProcessAlive(inst.pid);
}

/** 当前存活实例列表（按启动时间升序）。 */
export function liveInstances(dataDir: string, opts: LiveInstanceOptions = {}): RuntimeInstanceState[] {
  return readRuntimeInstances(dataDir).filter((inst) => isInstanceLive(inst, opts));
}

/** 清理已死实例记录，返回被清理的记录。 */
export function pruneDeadInstances(dataDir: string, opts: LiveInstanceOptions = {}): RuntimeInstanceState[] {
  const removed: RuntimeInstanceState[] = [];
  for (const inst of readRuntimeInstances(dataDir)) {
    if (isInstanceLive(inst, opts)) continue;
    removeRuntimeInstance(dataDir, inst.id);
    removed.push(inst);
  }
  return removed;
}
