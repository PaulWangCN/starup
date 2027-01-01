/**
 * 版本化 runtime 快照目录：<dataDir>/runtimes/versions/<version>/。
 *
 * 宿主在启动新版本 runtime 前，把当前安装包的可执行产物（dist/、web/dist/、package.json）
 * 固化到按版本隔离的目录，旧 runtime 继续跑旧版本目录、新 runtime 跑新版本目录，互不覆盖。
 * 所有文件系统操作可经 RuntimeBundleFs 注入，便于测试幂等、半成品恢复与失败清理。
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

export interface RuntimeBundleManifest {
  version: string;
  createdAt: number;
}

export interface RuntimeBundleFs {
  existsSync(target: string): boolean;
  mkdirSync(dir: string, options?: { recursive?: boolean }): void;
  readFileSync(file: string, encoding: 'utf8'): string;
  writeFileSync(file: string, data: string, encoding?: 'utf8'): void;
  readdirSync(dir: string): string[];
  statSync(target: string): { isDirectory(): boolean; isFile(): boolean };
  copyFileSync(source: string, target: string): void;
  cpSync(
    source: string,
    target: string,
    options?: { recursive?: boolean; force?: boolean; dereference?: boolean }
  ): void;
  renameSync(from: string, to: string): void;
  rmSync(target: string, options?: { recursive?: boolean; force?: boolean }): void;
}

export const DEFAULT_RUNTIME_BUNDLE_FS: RuntimeBundleFs = {
  existsSync: (target) => fs.existsSync(target),
  mkdirSync: (dir, options) => {
    fs.mkdirSync(dir, options);
  },
  readFileSync: (file, encoding) => fs.readFileSync(file, encoding),
  writeFileSync: (file, data, encoding) => {
    fs.writeFileSync(file, data, encoding ?? 'utf8');
  },
  readdirSync: (dir) => fs.readdirSync(dir),
  statSync: (target) => fs.statSync(target),
  copyFileSync: (source, target) => {
    fs.copyFileSync(source, target);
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

export interface MaterializeRuntimeBundleOptions {
  dataDir: string;
  version: string;
  /** 安装包根目录（含 dist/、package.json，可选 web/dist/ 与 node_modules/）。 */
  sourceRoot: string;
  /** 可注入的 fs 实现；缺省用默认 Node 实现。 */
  fs?: RuntimeBundleFs;
  /** 可注入的时钟（manifest.createdAt）。 */
  now?: () => number;
  /**
   * 是否把 sourceRoot/node_modules 一并拷进版本目录（让快照自包含、脱离安装目录也能 require 依赖）。
   * 缺省：源目录存在 node_modules 时拷贝。
   */
  includeNodeModules?: boolean;
}

export interface RuntimeBundleResult {
  /** 版本快照目录绝对路径。 */
  dir: string;
  manifest: RuntimeBundleManifest;
  /** true 表示本次新建了快照；false 表示已有就绪快照直接复用。 */
  created: boolean;
}

const SAFE_VERSION_RE = /^[A-Za-z0-9][A-Za-z0-9._+-]*$/;

/**
 * 路径是否位于 asar 归档内。打包态 `app.getAppPath()` 返回 `.../resources/app.asar`，
 * 其中的 dist / web/dist / node_modules 都以虚拟目录形式出现在该路径下。
 *
 * 诊断/负向自证钩子：设置 `STARUP_RUNTIME_FORCE_CP_SYNC=1` 时把 asar 路径当作普通目录处理，
 * 还原 v27.1.4 对 asar 直接 `fs.cpSync` 的行为，供 `scripts/electron-smoke-packaged.cjs --self-test`
 * 证明打包态冒烟门禁确实能拦住该回归。正常运行时不要设置该变量。
 */
export function isAsarArchivePath(target: string): boolean {
  if (process.env.STARUP_RUNTIME_FORCE_CP_SYNC === '1') return false;
  return /(^|[\\/])[^\\/]+\.asar([\\/]|$)/i.test(String(target ?? ''));
}

/**
 * 递归复制目录树（源可位于 asar 归档内）。
 *
 * Electron 主进程的 asar fs 支持 stat / readdir / copyFile，但 `fs.cpSync` 对 asar 内目录
 * 会报 `ENOENT, dist not found in ...app.asar`（cpSync 走的是未适配 asar 的原生实现）。
 * 打包态必须逐项遍历并用 copyFileSync 拷出文件，版本快照才能从安装包固化出来。
 * statSync 会跟随归档内的符号链接，等价于 cpSync 的 `dereference: true`。
 */
function copyTreeFromAsar(fsImpl: RuntimeBundleFs, source: string, target: string): void {
  const stat = fsImpl.statSync(source);
  if (stat.isDirectory()) {
    fsImpl.mkdirSync(target, { recursive: true });
    for (const entry of fsImpl.readdirSync(source)) {
      copyTreeFromAsar(fsImpl, path.join(source, entry), path.join(target, entry));
    }
    return;
  }
  if (stat.isFile()) {
    fsImpl.copyFileSync(source, target);
    return;
  }
  throw new Error(`不支持的 runtime 快照源条目类型：${source}`);
}

function copyTree(
  fsImpl: RuntimeBundleFs,
  source: string,
  target: string,
  options: { dereference?: boolean } = {}
): void {
  if (isAsarArchivePath(source)) {
    copyTreeFromAsar(fsImpl, source, target);
    return;
  }
  fsImpl.cpSync(source, target, {
    recursive: true,
    force: true,
    ...(options.dereference ? { dereference: true } : {}),
  });
}

/** 版本号转目录名：只允许安全字符，拒绝路径分隔符与 `.`/`..`，避免目录穿越。 */
export function runtimeBundleVersionSlug(version: string): string {
  const raw = String(version ?? '').trim();
  if (!raw || !SAFE_VERSION_RE.test(raw) || raw.includes('..')) {
    throw new Error(`非法的 runtime 版本号：${String(version)}`);
  }
  return raw;
}

export function runtimeVersionsDir(dataDir: string): string {
  return path.join(path.resolve(dataDir), 'runtimes', 'versions');
}

export function runtimeVersionDir(dataDir: string, version: string): string {
  return path.join(runtimeVersionsDir(dataDir), runtimeBundleVersionSlug(version));
}

export function readRuntimeBundleManifest(
  dataDir: string,
  version: string,
  fsImpl: RuntimeBundleFs = DEFAULT_RUNTIME_BUNDLE_FS
): RuntimeBundleManifest | null {
  let file: string;
  try {
    file = path.join(runtimeVersionDir(dataDir, version), 'manifest.json');
  } catch {
    return null;
  }
  try {
    const parsed = JSON.parse(fsImpl.readFileSync(file, 'utf8'));
    if (!parsed || parsed.version !== version) return null;
    const createdAt = Number(parsed.createdAt);
    if (!Number.isFinite(createdAt)) return null;
    return { version: parsed.version, createdAt };
  } catch {
    return null;
  }
}

/** 版本快照是否完整就绪：manifest 版本一致、dist/ 与 package.json 都在（可选要求 node_modules）。 */
export function isRuntimeBundleReady(
  dataDir: string,
  version: string,
  fsImpl: RuntimeBundleFs = DEFAULT_RUNTIME_BUNDLE_FS,
  requireNodeModules = false
): boolean {
  let dir: string;
  try {
    dir = runtimeVersionDir(dataDir, version);
  } catch {
    return false;
  }
  const manifest = readRuntimeBundleManifest(dataDir, version, fsImpl);
  if (!manifest || manifest.version !== version) return false;
  if (!fsImpl.existsSync(path.join(dir, 'dist')) || !fsImpl.existsSync(path.join(dir, 'package.json'))) return false;
  if (requireNodeModules && !fsImpl.existsSync(path.join(dir, 'node_modules'))) return false;
  return true;
}

/**
 * 把 sourceRoot 的运行产物固化到版本目录：dist/、web/dist/（若存在）、package.json、node_modules/（若存在），
 * 并写 manifest.json。幂等：已就绪直接返回 created:false；先写临时目录再 rename，
 * 目标已存在但不完整（半成品/旧版本残留）时先清掉再替换，失败会清掉临时目录。
 */
export function materializeRuntimeBundle(options: MaterializeRuntimeBundleOptions): RuntimeBundleResult {
  const fsImpl = options.fs ?? DEFAULT_RUNTIME_BUNDLE_FS;
  const now = options.now ?? Date.now;
  const version = options.version;
  const target = runtimeVersionDir(options.dataDir, version);
  const sourceRoot = path.resolve(options.sourceRoot);
  const sourceNodeModules = path.join(sourceRoot, 'node_modules');
  const includeNodeModules = options.includeNodeModules ?? fsImpl.existsSync(sourceNodeModules);

  if (isRuntimeBundleReady(options.dataDir, version, fsImpl, includeNodeModules)) {
    const manifest = readRuntimeBundleManifest(options.dataDir, version, fsImpl) as RuntimeBundleManifest;
    return { dir: target, manifest, created: false };
  }

  const sourceDist = path.join(sourceRoot, 'dist');
  const sourcePackage = path.join(sourceRoot, 'package.json');
  if (!fsImpl.existsSync(sourceDist)) {
    throw new Error(`源目录缺少 dist/：${sourceDist}`);
  }
  if (!fsImpl.existsSync(sourcePackage)) {
    throw new Error(`源目录缺少 package.json：${sourcePackage}`);
  }

  const parent = path.dirname(target);
  fsImpl.mkdirSync(parent, { recursive: true });
  const tmp = path.join(parent, `.tmp-${path.basename(target)}-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
  try {
    fsImpl.mkdirSync(tmp, { recursive: true });
    copyTree(fsImpl, sourceDist, path.join(tmp, 'dist'));
    const sourceWebDist = path.join(sourceRoot, 'web', 'dist');
    if (fsImpl.existsSync(sourceWebDist)) {
      copyTree(fsImpl, sourceWebDist, path.join(tmp, 'web', 'dist'));
    }
    // 版本目录要能脱离安装目录独立运行：依赖也随快照一起固化，否则 dist 里的 require 解析不到模块。
    if (includeNodeModules && fsImpl.existsSync(sourceNodeModules)) {
      // dereference：源码目录里的依赖可能是指向别处的 junction/符号链接（如 worktree 共享 node_modules），
      // 必须解引用后真实拷贝，快照才能脱离安装目录独立运行。
      copyTree(fsImpl, sourceNodeModules, path.join(tmp, 'node_modules'), { dereference: true });
    }
    fsImpl.writeFileSync(path.join(tmp, 'package.json'), fsImpl.readFileSync(sourcePackage, 'utf8'), 'utf8');
    const manifest: RuntimeBundleManifest = { version, createdAt: now() };
    fsImpl.writeFileSync(path.join(tmp, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    // 目标目录存在但不完整（半成品 / 旧版本残留）：清掉后整体替换。
    if (fsImpl.existsSync(target)) fsImpl.rmSync(target, { recursive: true, force: true });
    fsImpl.renameSync(tmp, target);
    return { dir: target, manifest, created: true };
  } catch (err) {
    try {
      fsImpl.rmSync(tmp, { recursive: true, force: true });
    } catch {
      /* 清理失败不掩盖原始错误 */
    }
    // 并发竞争：另一个进程已把同一版本写就绪，直接复用其结果。
    if (isRuntimeBundleReady(options.dataDir, version, fsImpl, includeNodeModules)) {
      const manifest = readRuntimeBundleManifest(options.dataDir, version, fsImpl) as RuntimeBundleManifest;
      return { dir: target, manifest, created: false };
    }
    throw err;
  }
}
