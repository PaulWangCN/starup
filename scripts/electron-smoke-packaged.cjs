#!/usr/bin/env node
/**
 * StarUp 打包态冒烟（electron-smoke-packaged）
 *
 * 验证 electron-builder 产出的 win-unpacked（`app.isPackaged=true`，`app.getAppPath()` 指向
 * `resources/app.asar`）能否真实启动：runtime 快照从 asar 物化到 `<dataDir>/runtimes/versions/<version>/`、
 * 常驻 runtime 实例进入 active、`/api/health` 通过。开发态 `electron-smoke.cjs`（electron.exe .，
 * isPackaged=false）不覆盖 asar 分支——v27.1.4 启动崩溃（fs.cpSync 读 app.asar 报 ENOENT）就是这样漏出去的。
 *
 * 用法：
 *   node scripts/electron-smoke-packaged.cjs                 # 构建 → 暂存目录打包 → 启动断言 → 清理
 *   node scripts/electron-smoke-packaged.cjs --app-dir=release/win-unpacked --report=report.json
 *   node scripts/electron-smoke-packaged.cjs --self-test     # 负向自证：还原 v27.1.4 cpSync 行为必须失败
 *
 * 退出码：0 通过 / 1 断言失败 / 2 参数或环境错误。stdout 只输出 JSON 报告，日志写 stderr。
 */
'use strict';

const { spawn, spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..');
const IS_WIN = process.platform === 'win32';
const DEFAULT_TIMEOUT_MS = 180000;
const HEALTH_TIMEOUT_MS = 8000;

function log(message) {
  process.stderr.write(`[electron-smoke-packaged] ${message}\n`);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseArgs(argv) {
  const opts = {
    appDir: '',
    report: '',
    timeoutMs: DEFAULT_TIMEOUT_MS,
    skipBuild: false,
    keep: false,
    selfTest: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const raw = String(argv[i]);
    if (raw === '--help' || raw === '-h') {
      opts.help = true;
      continue;
    }
    if (raw === '--skip-build') {
      opts.skipBuild = true;
      continue;
    }
    if (raw === '--keep') {
      opts.keep = true;
      continue;
    }
    if (raw === '--self-test') {
      opts.selfTest = true;
      continue;
    }
    const eq = raw.indexOf('=');
    const flag = eq >= 0 ? raw.slice(0, eq) : raw;
    let value = eq >= 0 ? raw.slice(eq + 1) : undefined;
    if (flag === '--app-dir' || flag === '--report' || flag === '--timeout') {
      if (value === undefined) {
        i += 1;
        value = argv[i];
      }
      if (typeof value !== 'string' || value === '') return { error: `${flag} 缺少取值` };
      if (flag === '--app-dir') opts.appDir = value;
      else if (flag === '--report') opts.report = value;
      else {
        const ms = Number(value);
        if (!Number.isFinite(ms) || ms < 5000) return { error: `--timeout 需要 ≥ 5000 的毫秒数，收到 ${value}` };
        opts.timeoutMs = Math.floor(ms);
      }
      continue;
    }
    return { error: `未知参数：${raw}` };
  }
  return { opts };
}

function usage() {
  return [
    '用法：node scripts/electron-smoke-packaged.cjs [选项]',
    '',
    '  --app-dir=<dir>   跳过构建与打包，直接验证已有 win-unpacked 目录',
    '  --report=<file>   写 JSON 报告到文件（stdout 始终输出报告）',
    '  --timeout=<ms>    启动与断言总超时，默认 180000（最小 5000）',
    '  --skip-build      跳过 npm run build / build:desktop / web:build',
    '  --keep            保留临时 userData/dataDir/暂存目录便于排查',
    '  --self-test       负向自证：模拟 v27.1.4 的 cpSync 行为，要求冒烟必须失败',
    '  --help            显示本帮助',
  ].join('\n');
}

function runChecked(label, command, args, options = {}) {
  log(`${label}：${command} ${args.join(' ')}`);
  const res = spawnSync(command, args, {
    cwd: options.cwd || REPO_ROOT,
    env: options.env || process.env,
    stdio: ['ignore', 'inherit', 'inherit'],
    windowsHide: true,
    // Windows 上 Node ≥ 20 不允许不经 shell 直接 spawn npm.cmd（EINVAL）。
    shell: Boolean(options.shell),
  });
  if (res.error) throw new Error(`${label} 启动失败：${res.error.message}`);
  if (res.status !== 0) throw new Error(`${label} 失败（exitCode=${res.status}）`);
}

function runNpm(label, script, cwd, env) {
  runChecked(label, IS_WIN ? 'npm.cmd' : 'npm', ['run', script], { cwd: cwd || REPO_ROOT, env, shell: IS_WIN });
}

function readRepoPackage() {
  return JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
}

/** 从 app.asar 内 package.json 读版本（失败回退仓库 package.json）。 */
function readAppVersion(appDir) {
  const asarFile = path.join(appDir, 'resources', 'app.asar');
  try {
    const asar = require(path.join(REPO_ROOT, 'node_modules', '@electron', 'asar'));
    const pkg = JSON.parse(asar.extractFile(asarFile, 'package.json').toString('utf8'));
    if (pkg && typeof pkg.version === 'string' && pkg.version) return pkg.version;
  } catch (err) {
    log(`从 app.asar 读取版本失败，回退仓库 package.json：${err && err.message ? err.message : err}`);
  }
  return readRepoPackage().version;
}

function resolveElectronVersion() {
  try {
    const pkg = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, 'node_modules', 'electron', 'package.json'), 'utf8')
    );
    if (pkg && typeof pkg.version === 'string' && pkg.version) return pkg.version;
  } catch {
    /* ignore */
  }
  const repo = readRepoPackage();
  const range = (repo.devDependencies && repo.devDependencies.electron) || '';
  const fixed = /^\d+\.\d+\.\d+/.exec(range);
  if (fixed) return fixed[0];
  throw new Error('无法确定 electron 版本（node_modules/electron/package.json 不可读）');
}

/**
 * 默认模式的打包：构建 → 把打包所需源文件复制到隔离暂存目录（避开 worktree 里 junction 的 node_modules，
 * electron-builder 在 junction 下收集不到传递依赖）→ 暂存目录内 `npm ci --omit=dev` → electron-builder --dir。
 */
function buildStagedApp(opts) {
  const env = { ...process.env };
  if (!opts.skipBuild) {
    runNpm('构建后端主进程', 'build');
    runNpm('构建桌面主进程', 'build:desktop');
    runNpm('构建前端', 'web:build');
  } else {
    log('--skip-build：复用现有 dist / web/dist');
  }
  for (const rel of ['dist/web/runtimeMain.js', 'dist/desktop/main.js', 'web/dist/index.html']) {
    if (!fs.existsSync(path.join(REPO_ROOT, rel))) {
      throw new Error(`缺少构建产物 ${rel}；请先运行 npm run build && npm run build:desktop && npm run web:build`);
    }
  }
  const stageDir = path.join(REPO_ROOT, '.tmp', `packaged-smoke-stage-${process.pid}-${crypto.randomBytes(3).toString('hex')}`);
  fs.rmSync(stageDir, { recursive: true, force: true });
  fs.mkdirSync(stageDir, { recursive: true });
  for (const file of ['package.json', 'package-lock.json', 'electron-builder.yml']) {
    fs.copyFileSync(path.join(REPO_ROOT, file), path.join(stageDir, file));
  }
  for (const dir of ['dist', 'web/dist', 'build']) {
    const from = path.join(REPO_ROOT, dir);
    if (fs.existsSync(from)) fs.cpSync(from, path.join(stageDir, dir), { recursive: true });
  }
  log(`暂存目录就绪：${stageDir}`);
  runChecked('安装生产依赖', IS_WIN ? 'npm.cmd' : 'npm', ['ci', '--omit=dev', '--ignore-scripts'], {
    cwd: stageDir,
    env,
    shell: IS_WIN,
  });
  const electronVersion = resolveElectronVersion();
  const builderCli = path.join(REPO_ROOT, 'node_modules', 'electron-builder', 'cli.js');
  if (!fs.existsSync(builderCli)) throw new Error(`找不到 electron-builder CLI：${builderCli}`);
  runChecked(
    '打包 win-unpacked',
    process.execPath,
    [builderCli, '--win', '--dir', '--config', 'electron-builder.yml', `-c.electronVersion=${electronVersion}`],
    { cwd: stageDir, env }
  );
  const appDir = path.join(stageDir, 'release', 'win-unpacked');
  if (!fs.existsSync(path.join(appDir, executableName()))) {
    throw new Error(`打包未产出预期目录：${appDir}`);
  }
  return { appDir, stageDir };
}

function executableName() {
  if (IS_WIN) return 'StarUp.exe';
  if (process.platform === 'darwin') return 'StarUp.app/Contents/MacOS/StarUp';
  return 'starup';
}

function validateAppDir(appDir) {
  const resolved = path.resolve(appDir);
  const exe = path.join(resolved, executableName());
  const asar = path.join(resolved, 'resources', 'app.asar');
  if (!fs.existsSync(exe)) return { error: `app-dir 缺少可执行文件：${exe}` };
  if (!fs.existsSync(asar)) return { error: `app-dir 缺少 resources/app.asar：${asar}` };
  return { appDir: resolved, exe, asar };
}

function readMainLog(userData) {
  const file = path.join(userData, 'logs', 'main.log');
  try {
    return { file, text: fs.readFileSync(file, 'utf8') };
  } catch {
    return { file, text: '' };
  }
}

function readInstances(dataDir) {
  const dir = path.join(dataDir, 'runtimes', 'instances');
  const out = [];
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return out;
  }
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    try {
      out.push(JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')));
    } catch {
      /* 写了一半的实例文件，跳过 */
    }
  }
  return out;
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === 'EPERM');
  }
}

function findActiveInstance(dataDir) {
  const alive = readInstances(dataDir).filter(
    (inst) =>
      inst &&
      inst.state === 'active' &&
      typeof inst.url === 'string' &&
      inst.url &&
      Number.isFinite(Number(inst.heartbeatAt)) &&
      Date.now() - Number(inst.heartbeatAt) < 15000 &&
      isPidAlive(Number(inst.pid))
  );
  return alive[0] || null;
}

function checkBundle(dataDir, version) {
  const dir = path.join(dataDir, 'runtimes', 'versions', version);
  const distDir = path.join(dir, 'dist');
  const manifestFile = path.join(dir, 'manifest.json');
  let manifest = null;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
  } catch {
    manifest = null;
  }
  const check = {
    dir,
    distExists: fs.existsSync(distDir),
    manifestFileExists: fs.existsSync(manifestFile),
    manifestVersion: manifest && typeof manifest.version === 'string' ? manifest.version : null,
    manifestOk: Boolean(manifest && manifest.version === version && Number.isFinite(Number(manifest.createdAt))),
    runtimeMainExists: fs.existsSync(path.join(distDir, 'web', 'runtimeMain.js')),
    serverExists: fs.existsSync(path.join(distDir, 'web', 'server.js')),
    webIndexExists: fs.existsSync(path.join(dir, 'web', 'dist', 'index.html')),
    packageJsonExists: fs.existsSync(path.join(dir, 'package.json')),
    nodeModulesExists: fs.existsSync(path.join(dir, 'node_modules')),
  };
  check.ok = check.distExists && check.manifestOk && check.runtimeMainExists && check.serverExists;
  return check;
}

async function checkHealth(activeInstance, userData) {
  const tokenFile = path.join(userData, 'desktop.token');
  let token = '';
  try {
    token = fs.readFileSync(tokenFile, 'utf8').trim();
  } catch {
    token = '';
  }
  const url = String(activeInstance.url).replace(/\/+$/, '') + '/api/health';
  const headers = token ? { 'x-starup-desktop-token': token } : {};
  let lastError = '';
  let status = 0;
  const deadline = Date.now() + HEALTH_TIMEOUT_MS;
  for (;;) {
    try {
      const res = await fetch(url, { headers, signal: AbortSignal.timeout(4000) });
      status = res.status;
      let body = null;
      try {
        body = await res.json();
      } catch {
        body = null;
      }
      if (res.status === 200 && body && body.ok === true) {
        return { url, status, ok: true, version: body.version || null, tokenUsed: Boolean(token), error: '' };
      }
      lastError = `HTTP ${res.status}`;
    } catch (err) {
      lastError = err && err.message ? err.message : String(err);
    }
    if (Date.now() >= deadline) break;
    await sleep(400);
  }
  return { url, status, ok: false, version: null, tokenUsed: Boolean(token), error: lastError };
}

function killTree(pid, signal) {
  if (!Number.isInteger(pid) || pid <= 0) return;
  try {
    if (IS_WIN) {
      spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true, timeout: 15000 });
    } else {
      try {
        process.kill(-pid, signal || 'SIGTERM');
      } catch {
        process.kill(pid, signal || 'SIGTERM');
      }
    }
  } catch {
    /* 进程已退出 */
  }
}

function realUserDataDir() {
  const base = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  return path.join(base, 'StarUp');
}

/**
 * 对给定的 win-unpacked 跑一次打包态冒烟，返回结构化报告（不写文件、不抛异常，除参数错误）。
 */
async function runSmoke({ appDir, timeoutMs, extraEnv }) {
  const startedAt = Date.now();
  const validated = validateAppDir(appDir);
  if (validated.error) throw new Error(validated.error);
  const version = readAppVersion(validated.appDir);
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'starup-packaged-smoke-'));
  const tmpRoot = userData;
  const isolatedUserData = path.join(tmpRoot, 'userData');
  const dataDir = path.join(tmpRoot, 'data');
  if (path.resolve(isolatedUserData).toLowerCase() === path.resolve(realUserDataDir()).toLowerCase()) {
    throw new Error('拒绝执行：隔离 userData 与真实用户目录相同');
  }
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.STARUP_RUNTIME_SOURCE_ROOT;
  delete env.STARUP_DESKTOP_DEBUG_PORT;
  Object.assign(env, {
    STARUP_DESKTOP_E2E: '1',
    STARUP_DESKTOP_USER_DATA: isolatedUserData,
    STARUP_DESKTOP_DATA_DIR: dataDir,
    STARUP_UPDATE_DISABLE_AUTOCHECK: '1',
    STARUP_UPDATE_AUTO_DOWNLOAD: '0',
    ...(extraEnv || {}),
  });

  log(`启动打包态应用：${validated.exe}（version=${version}，userData=${isolatedUserData}）`);
  let exited = null;
  let spawnError = '';
  const child = spawn(validated.exe, [], {
    cwd: path.dirname(validated.exe),
    env,
    stdio: 'ignore',
    windowsHide: true,
  });
  child.on('exit', (code, signal) => {
    exited = { code, signal };
  });
  child.on('error', (err) => {
    spawnError = err && err.message ? err.message : String(err);
  });

  const deadline = startedAt + timeoutMs;
  let bundle = checkBundle(dataDir, version);
  let active = null;
  let mainLog = readMainLog(isolatedUserData);
  let mainLogFailure = '';
  let timedOut = false;
  let exitedBeforeReady = false;
  let observedInstances = 0;
  let mainLogExisted = false;
  for (;;) {
    bundle = checkBundle(dataDir, version);
    active = findActiveInstance(dataDir);
    mainLog = readMainLog(isolatedUserData);
    mainLogExisted = fs.existsSync(mainLog.file);
    observedInstances = readInstances(dataDir).length;
    if (/运行时启动失败|本地工作台运行时未能启动/.test(mainLog.text)) {
      mainLogFailure = mainLog.text
        .split(/\r?\n/)
        .filter((line) => /运行时启动失败|运行时未能启动/.test(line))
        .slice(-1)[0]
        .slice(0, 500);
      exitedBeforeReady = true;
      break;
    }
    if (exited || spawnError) {
      exitedBeforeReady = true;
      break;
    }
    if (active && bundle.ok) break;
    if (Date.now() >= deadline) {
      timedOut = true;
      break;
    }
    await sleep(500);
  }

  let health = { url: '', status: 0, ok: false, version: null, tokenUsed: false, error: 'runtime 未 active，跳过健康检查' };
  if (active) {
    health = await checkHealth(active, isolatedUserData);
  }
  // 就绪后再读一次主日志：「运行时已启动」这行在实例 active 之后才落盘。
  mainLog = readMainLog(isolatedUserData);
  mainLogExisted = fs.existsSync(mainLog.file);

  // 记录清理前的真实退出态：清理阶段我们会主动 kill 主进程，不能把它误记为「应用自己提前退出」。
  const exitedBeforeCleanup = exited;
  // ---------- 清理：先杀主进程树，再杀 runtime 实例 ----------
  const instancePids = readInstances(dataDir)
    .map((inst) => Number(inst && inst.pid))
    .filter((pid) => pid > 0);
  killTree(child.pid, 'SIGTERM');
  for (const pid of instancePids) killTree(pid, 'SIGTERM');
  await sleep(600);
  const leftover = [child.pid, ...instancePids].filter((pid) => pid !== process.pid && isPidAlive(pid));
  for (const pid of leftover) killTree(pid, 'SIGKILL');
  await sleep(300);
  const stillAlive = [child.pid, ...instancePids].filter((pid) => pid !== process.pid && isPidAlive(pid));
  let tmpRemoved = false;
  if (!keepTmpForRun) {
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
      tmpRemoved = !fs.existsSync(tmpRoot);
    } catch {
      tmpRemoved = false;
    }
  }

  const failures = [];
  const detailOf = () => ({
    version,
    dataDir,
    userData: isolatedUserData,
    bundle,
    mainLogFailure,
  });
  if (spawnError) {
    failures.push({ code: 'PROCESS_EXITED_EARLY', message: `启动打包态应用失败：${spawnError}`, detail: detailOf() });
  } else if (exitedBeforeCleanup && !active) {
    failures.push({
      code: 'PROCESS_EXITED_EARLY',
      message: `打包态应用在 runtime 就绪前退出（exitCode=${exitedBeforeCleanup.code}, signal=${exitedBeforeCleanup.signal}）`,
      detail: detailOf(),
    });
  }
  if (!bundle.ok) {
    failures.push({
      code: 'BUNDLE_NOT_MATERIALIZED',
      message: `runtime 快照未物化到 ${bundle.dir}（distExists=${bundle.distExists}, manifestOk=${bundle.manifestOk}, runtimeMainExists=${bundle.runtimeMainExists}）`,
      detail: detailOf(),
    });
  }
  if (!active) {
    failures.push({
      code: 'RUNTIME_NOT_ACTIVE',
      message: `超时内没有 state=active 的 runtime 实例（instances=${readInstances(dataDir).length}）`,
      detail: detailOf(),
    });
  }
  if (active && !health.ok) {
    failures.push({
      code: 'RUNTIME_HEALTH_FAILED',
      message: `/api/health 未通过：${health.error || 'HTTP ' + health.status}`,
      detail: { url: health.url, status: health.status, tokenUsed: health.tokenUsed },
    });
  }
  if (mainLogFailure) {
    failures.push({
      code: 'MAIN_LOG_START_FAILED',
      message: `主进程日志记录运行时启动失败：${mainLogFailure}`,
      detail: { logFile: mainLog.file },
    });
  }
  if (timedOut && failures.length === 0) {
    failures.push({ code: 'SMOKE_TIMEOUT', message: `${timeoutMs}ms 内未就绪`, detail: detailOf() });
  }
  if (stillAlive.length > 0) {
    failures.push({
      code: 'CLEANUP_PROCESS_LEFT',
      message: `清理后仍有进程存活：${stillAlive.join(', ')}`,
      detail: { pids: stillAlive },
    });
  }

  const report = {
    ok: failures.length === 0,
    durationMs: Date.now() - startedAt,
    startedAt: new Date(startedAt).toISOString(),
    environment: { platform: process.platform, node: process.version },
    version,
    appDir: validated.appDir,
    packaged: {
      mode: 'win-unpacked',
      appAsar: validated.asar,
      appAsarExists: fs.existsSync(validated.asar),
      launchedExe: validated.exe,
    },
    isolation: { userData: isolatedUserData, dataDir, realUserDataDir: realUserDataDir(), tmpRoot },
    bundle,
    runtime: {
      instancesDir: path.join(dataDir, 'runtimes', 'instances'),
      instanceCount: observedInstances,
      activeInstance: active
        ? { id: active.id, pid: active.pid, url: active.url, state: active.state, version: active.version }
        : null,
    },
    health,
    mainLog: {
      file: mainLog.file,
      exists: mainLogExisted,
      runtimeStarted: /运行时已(启动|复用)/.test(mainLog.text),
      failureLine: mainLogFailure || null,
    },
    process: {
      pid: child.pid || null,
      exitCode: exitedBeforeCleanup ? exitedBeforeCleanup.code : null,
      signal: exitedBeforeCleanup ? exitedBeforeCleanup.signal : null,
      exitedBeforeReady,
      forcedKill: true,
    },
    cleanup: { tmpRemoved, leftoverPids: stillAlive },
    failures,
    warnings: [],
  };
  return report;
}

let keepTmpForRun = false;

async function selfTest(opts) {
  const startedAt = Date.now();
  let stageDir = null;
  let appDir = '';
  try {
    if (opts.appDir) {
      const validated = validateAppDir(opts.appDir);
      if (validated.error) return { exitCode: 2, report: { ok: false, selfTest: true, error: validated.error } };
      appDir = validated.appDir;
    } else {
      const built = buildStagedApp(opts);
      appDir = built.appDir;
      stageDir = built.stageDir;
    }
    log('负向自证：以 STARUP_RUNTIME_FORCE_CP_SYNC=1 启动（还原 v27.1.4 对 asar 直接 cpSync 的行为），预期冒烟失败');
    const brokenRun = await runSmoke({
      appDir,
      timeoutMs: Math.min(opts.timeoutMs, 90000),
      extraEnv: { STARUP_RUNTIME_FORCE_CP_SYNC: '1' },
    });
    const gateBlocked = brokenRun.ok === false;
    const report = {
      ok: gateBlocked,
      selfTest: true,
      mode: 'legacy-cp-sync',
      durationMs: Date.now() - startedAt,
      startedAt: new Date(startedAt).toISOString(),
      appDir,
      expectation: '还原 v27.1.4 的 fs.cpSync asar 行为后，打包态冒烟必须以失败告终（exit 1）',
      brokenRunOk: brokenRun.ok,
      brokenRunFailureCodes: brokenRun.failures.map((f) => f.code),
      brokenRun,
      failures: gateBlocked
        ? []
        : [{ code: 'SELF_TEST_NOT_DETECTED', message: '还原旧版 cpSync 行为后冒烟仍然通过，门禁失效', detail: { appDir } }],
    };
    return { exitCode: gateBlocked ? 0 : 1, report };
  } finally {
    if (stageDir && !opts.keep) {
      try {
        fs.rmSync(stageDir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
  }
}

async function main() {
  const parsed = parseArgs(process.argv.slice(2));
  if (parsed.error) {
    process.stderr.write(`[electron-smoke-packaged] ${parsed.error}\n\n${usage()}\n`);
    process.exitCode = 2;
    return;
  }
  const opts = parsed.opts;
  if (opts.help) {
    process.stderr.write(`${usage()}\n`);
    process.exitCode = 0;
    return;
  }
  keepTmpForRun = opts.keep;

  let exitCode = 1;
  let report = null;
  let stageDir = null;
  try {
    if (opts.selfTest) {
      const result = await selfTest(opts);
      exitCode = result.exitCode;
      report = result.report;
    } else {
      let appDir = '';
      let staging = { mode: 'app-dir', stageDir: null };
      if (opts.appDir) {
        const validated = validateAppDir(opts.appDir);
        if (validated.error) {
          process.stderr.write(`[electron-smoke-packaged] ${validated.error}\n`);
          process.exitCode = 2;
          return;
        }
        appDir = validated.appDir;
      } else {
        const built = buildStagedApp(opts);
        appDir = built.appDir;
        stageDir = built.stageDir;
        staging = { mode: 'staged', stageDir };
      }
      report = await runSmoke({ appDir, timeoutMs: opts.timeoutMs, extraEnv: opts.extraEnv || {} });
      report.staging = staging;
      exitCode = report.ok ? 0 : 1;
      if (stageDir && !opts.keep) {
        try {
          fs.rmSync(stageDir, { recursive: true, force: true });
        } catch {
          /* ignore */
        }
      }
    }
  } catch (err) {
    const message = err && err.message ? err.message : String(err);
    log(`执行失败：${message}`);
    report = { ok: false, error: message, failures: [{ code: 'ENVIRONMENT_ERROR', message }] };
    exitCode = 1;
    if (stageDir && !opts.keep) {
      try {
        fs.rmSync(stageDir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
  }

  const json = `${JSON.stringify(report, null, 2)}\n`;
  if (opts.report) {
    try {
      const file = path.resolve(opts.report);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, json, 'utf8');
      log(`报告已写入：${file}`);
    } catch (err) {
      log(`写报告失败：${err && err.message ? err.message : err}`);
    }
  }
  process.stdout.write(json);
  process.exitCode = exitCode;
}

main().catch((err) => {
  process.stderr.write(`[electron-smoke-packaged] 未捕获错误：${err && err.stack ? err.stack : err}\n`);
  process.exitCode = 1;
});


