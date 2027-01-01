/**
 * 运行时引擎（可执行文件）副本：把安装目录里的 Electron 引擎（exe + dll/pak/bin/icudtl.dat …）
 * 复制到 `<dataDir>/runtimes/engine/<engineKey>/`，常驻 runtime 进程从副本启动。
 *
 * 为什么需要：Windows 打包态更新时，NSIS 安装器会结束/占用安装目录里的同名 `StarUp.exe`。
 * 如果常驻 runtime 进程跑的就是安装目录里的 exe，旧版本 runtime 会被安装器强杀，
 * 「老任务在旧进程跑完、新任务进新版本」的滚动升级就不成立。复制到安装目录之外后，
 * 安装目录被整体替换也不影响仍在运行的旧 runtime（其代码来自版本快照、引擎来自副本）。
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

export interface RuntimeEngineFs {
  existsSync(target: string): boolean;
  mkdirSync(dir: string, options?: { recursive?: boolean }): void;
  readdirSync(dir: string): string[];
  readFileSync(file: string, encoding: 'utf8'): string;
  writeFileSync(file: string, data: string, encoding?: 'utf8'): void;
  cpSync(source: string, target: string, options?: { recursive?: boolean; force?: boolean; dereference?: boolean }): void;
  renameSync(from: string, to: string): void;
  rmSync(target: string, options?: { recursive?: boolean; force?: boolean }): void;
}

export const DEFAULT_RUNTIME_ENGINE_FS: RuntimeEngineFs = {
  existsSync: (target) => fs.existsSync(target),
  mkdirSync: (dir, options) => {
    fs.mkdirSync(dir, options);
  },
  readdirSync: (dir) => fs.readdirSync(dir),
  readFileSync: (file, encoding) => fs.readFileSync(file, encoding),
  writeFileSync: (file, data, encoding) => {
    fs.writeFileSync(file, data, encoding ?? 'utf8');
  },
  cpSync: (source, target, options) => {
    fs.cpSync(source, target, options);
  },
  renameSync: (from, to) => {
    fs.renameSync(from, to);
  },
  rmSync: (target, options) => {
    fs.rmSync(target, options);
  },
};

export interface EnsureRuntimeEngineOptions {
  /** 安装目录（可执行文件所在目录，如安装包根或 node_modules/electron/dist）。 */
  sourceDir: string;
  /** 引擎根目录：`<dataDir>/runtimes/engine`。 */
  engineRoot: string;
  /** 引擎键（如 `electron-43.10.1`）：隔离目录并允许同引擎跨版本复用。 */
  engineKey: string;
  /** 安装目录里的可执行文件名（如 `StarUp.exe` / `electron.exe`）。 */
  executableName: string;
  /**
   * 副本里的可执行文件名。刻意改成与安装目录不同的名字（默认 `starup-runtime.exe`）：
   * NSIS 安装器按进程映像名结束安装目录那份应用时（如 `taskkill /im StarUp.exe`）不会误杀副本进程。
   */
  runtimeExecutableName?: string;
  fs?: RuntimeEngineFs;
  now?: () => number;
}

export interface RuntimeEngineResult {
  dir: string;
  executablePath: string;
  /** true 表示本次新复制了引擎；false 表示复用已有副本。 */
  created: boolean;
}

interface RuntimeEngineManifest {
  key: string;
  executableName: string;
  runtimeExecutableName: string;
  createdAt: number;
}

export const DEFAULT_RUNTIME_EXECUTABLE_NAME = 'starup-runtime.exe';

/** 引擎副本里的可执行文件名（与安装目录那份区分开，避免安装器按映像名误杀）。 */
export function runtimeExecutableBaseName(executableName: string): string {
  const ext = path.extname(executableName);
  if (ext.toLowerCase() === '.exe') return DEFAULT_RUNTIME_EXECUTABLE_NAME;
  return `${DEFAULT_RUNTIME_EXECUTABLE_NAME}${ext}`;
}

/** 安装目录里不需要进副本的条目：resources 装着 app.asar（代码来自版本快照，不靠它运行）。 */
const EXCLUDED_ENTRIES = new Set(['resources']);

const SAFE_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const SAFE_EXE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** 引擎键：优先 Electron 版本号（同 electron 版本的 App 升级可复用同一份引擎副本）。 */
export function runtimeEngineKey(electronVersion?: string): string {
  const v = String(electronVersion ?? process.versions.electron ?? process.versions.node ?? 'unknown').trim();
  return `electron-${v.replace(/[^0-9A-Za-z._+-]/g, '_')}`;
}

function engineDirOf(engineRoot: string, engineKey: string): string {
  if (!SAFE_KEY_RE.test(engineKey)) throw new Error(`非法的 runtime 引擎键：${engineKey}`);
  return path.join(path.resolve(engineRoot), engineKey);
}

function readManifest(dir: string, fsImpl: RuntimeEngineFs): RuntimeEngineManifest | null {
  try {
    const parsed = JSON.parse(fsImpl.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
    if (!parsed || typeof parsed.key !== 'string' || typeof parsed.executableName !== 'string') return null;
    return {
      key: parsed.key,
      executableName: parsed.executableName,
      runtimeExecutableName:
        typeof parsed.runtimeExecutableName === 'string' && parsed.runtimeExecutableName
          ? parsed.runtimeExecutableName
          : runtimeExecutableBaseName(parsed.executableName),
      createdAt: Number(parsed.createdAt) || 0,
    };
  } catch {
    return null;
  }
}

/**
 * 可执行文件路径是否位于引擎副本根目录之内（如 `<dataDir>/runtimes/engine/<key>/starup-runtime.exe`）。
 * 宿主复用已有 runtime 实例时据此判断它是否跑在安装目录之外的引擎副本上。
 */
export function isRuntimeEngineExecutable(
  executablePath: string | undefined | null,
  engineRoot: string
): boolean {
  if (!executablePath) return false;
  const root = path.resolve(engineRoot);
  const target = path.resolve(String(executablePath));
  const rel = path.relative(root, target);
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/** 引擎副本是否就绪：manifest 一致且副本可执行文件在。 */
export function isRuntimeEngineReady(
  engineRoot: string,
  engineKey: string,
  executableName: string,
  fsImpl: RuntimeEngineFs = DEFAULT_RUNTIME_ENGINE_FS
): boolean {
  let dir: string;
  try {
    dir = engineDirOf(engineRoot, engineKey);
  } catch {
    return false;
  }
  const manifest = readManifest(dir, fsImpl);
  if (!manifest || manifest.key !== engineKey || manifest.executableName !== executableName) return false;
  return fsImpl.existsSync(path.join(dir, manifest.runtimeExecutableName));
}

/**
 * 确保引擎副本存在：复制安装目录下除 `resources`（与 `*.asar`）以外的全部条目到
 * `<engineRoot>/<engineKey>/`（临时目录写完再 rename，幂等；失败清理临时目录）。
 */
export function ensureRuntimeEngine(options: EnsureRuntimeEngineOptions): RuntimeEngineResult {
  const fsImpl = options.fs ?? DEFAULT_RUNTIME_ENGINE_FS;
  const now = options.now ?? Date.now;
  const executableName = options.executableName;
  if (!SAFE_EXE_RE.test(executableName)) throw new Error(`非法的 runtime 可执行文件名：${executableName}`);
  const runtimeName = options.runtimeExecutableName ?? runtimeExecutableBaseName(executableName);
  if (!SAFE_EXE_RE.test(runtimeName)) throw new Error(`非法的 runtime 副本可执行文件名：${runtimeName}`);
  const target = engineDirOf(options.engineRoot, options.engineKey);
  const executablePath = path.join(target, runtimeName);

  if (isRuntimeEngineReady(options.engineRoot, options.engineKey, executableName, fsImpl)) {
    return { dir: target, executablePath, created: false };
  }

  const sourceDir = path.resolve(options.sourceDir);
  const sourceExe = path.join(sourceDir, executableName);
  if (!fsImpl.existsSync(sourceExe)) {
    throw new Error(`安装目录缺少可执行文件：${sourceExe}`);
  }

  const parent = path.dirname(target);
  fsImpl.mkdirSync(parent, { recursive: true });
  const tmp = path.join(
    parent,
    `.tmp-${options.engineKey}-${process.pid}-${crypto.randomBytes(4).toString('hex')}`
  );
  try {
    fsImpl.mkdirSync(tmp, { recursive: true });
    for (const entry of fsImpl.readdirSync(sourceDir)) {
      if (EXCLUDED_ENTRIES.has(entry)) continue;
      if (/\.asar$/i.test(entry)) continue;
      if (entry === executableName) continue; // 可执行文件单独按副本名复制（见下）
      fsImpl.cpSync(path.join(sourceDir, entry), path.join(tmp, entry), {
        recursive: true,
        force: true,
        dereference: true,
      });
    }
    // 副本可执行文件改名：避免安装器按映像名（StarUp.exe）把仍在跑的旧 runtime 一起结束。
    fsImpl.cpSync(sourceExe, path.join(tmp, runtimeName), { force: true });
    const manifest: RuntimeEngineManifest = {
      key: options.engineKey,
      executableName,
      runtimeExecutableName: runtimeName,
      createdAt: now(),
    };
    fsImpl.writeFileSync(path.join(tmp, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    if (fsImpl.existsSync(target)) fsImpl.rmSync(target, { recursive: true, force: true });
    fsImpl.renameSync(tmp, target);
    return { dir: target, executablePath, created: true };
  } catch (err) {
    try {
      fsImpl.rmSync(tmp, { recursive: true, force: true });
    } catch {
      /* 清理失败不掩盖原始错误 */
    }
    // 并发竞争：另一个进程已经写就绪，直接复用。
    if (isRuntimeEngineReady(options.engineRoot, options.engineKey, executableName, fsImpl)) {
      return { dir: target, executablePath, created: false };
    }
    throw err;
  }
}
