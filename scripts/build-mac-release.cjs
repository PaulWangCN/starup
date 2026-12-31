'use strict';

// 串行构建 macOS 双架构安装包（x64、arm64），并合并 latest-mac.yml。
//
// 为什么不能在 CI 里直接跑 `electron-builder --mac --x64` / `--arm64`：
// electron-builder 的 `computeArchToTargetNamesMap` 在 `mac.target` 显式写了 arch 列表时会忽略 CLI 的
// `--x64` / `--arm64`，所以两次调用都会把两个架构各打一遍。单次 `--mac` 同时打两个架构时，
// 同一进程会并行执行两个 dmgbuild，两个 DMG 同时挂载/卸载会偶发
// `hdiutil: couldn't eject ... Resource busy`（26.12.6 / 26.12.8 发布均因此失败）。
//
// 因此本脚本为每个架构生成一份把 `mac.target` 收窄为单架构的临时配置（.tmp/electron-builder.mac-<arch>.yml），
// 依次调用 electron-builder（每次只打包一个架构，dmgbuild 不会并行），保存各自的 latest-mac.yml，
// 最后用 merge-mac-update-info 合并成 electron-updater 期望的双架构清单。
// 基础配置 electron-builder.yml 保持显式双架构，避免误用单次 `--mac` 时静默丢掉一个架构。
//
// 发布韧性（26.12.24 发布时 macOS 步骤在 2m16s 后偶发退出码 1，日志需仓库写权限才能看）：
// - 每个架构的 electron-builder 调用失败后自动重试（默认最多 3 次，间隔 15s），重试前清理该架构的半成品、
//   上次遗留的 latest-mac.yml 与挂载失败的残留 DMG 卷，避免半成品污染下一次尝试；
// - 捕获子进程 stdout/stderr 尾部写入错误消息，失败不再只有「退出码 1」；
// - GitHub Actions 下额外输出一行 `::error title=macOS 打包失败::…` 注解，未登录也能从 check-runs API 读到失败原因。

const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const yaml = require('js-yaml');
const { mergeMacUpdateInfo } = require('./merge-mac-update-info.cjs');

const ROOT = path.resolve(__dirname, '..');
const BASE_CONFIG = path.join(ROOT, 'electron-builder.yml');
const OUT_DIR = path.join(ROOT, 'release');
const TMP_DIR = path.join(ROOT, '.tmp');
const MAC_ARCHS = ['x64', 'arm64'];
const DEFAULT_MAX_ATTEMPTS = 3;
const DEFAULT_RETRY_DELAY_MS = 15000;
const DEFAULT_TAIL_CHARS = 1500;
/** 内存中保留的输出上限（字符数）；只需够截出尾部即可，避免构建日志撑爆内存。 */
const OUTPUT_BUFFER_CAP = 8192;

/**
 * 基于基础配置生成只打包单一架构的 macOS 配置（不修改入参）。
 * @param {object} baseConfig electron-builder.yml 解析结果
 * @param {'x64'|'arm64'} arch
 */
function buildSingleArchConfig(baseConfig, arch) {
  if (!MAC_ARCHS.includes(arch)) throw new Error(`不支持的 macOS 架构：${arch}`);
  const mac = { ...(baseConfig.mac || {}) };
  const rawTargets = Array.isArray(mac.target) ? mac.target : [mac.target || 'dmg', 'zip'];
  mac.target = rawTargets.map((entry) => {
    const target = typeof entry === 'string' ? { target: entry } : { ...entry };
    return { ...target, arch: [arch] };
  });
  return { ...baseConfig, mac };
}

function readYaml(file) {
  const info = yaml.load(fs.readFileSync(file, 'utf8'));
  if (!info || typeof info !== 'object') throw new Error(`${file} 解析结果不是对象`);
  return info;
}

function resolveBuilderCli() {
  try {
    return require.resolve('electron-builder/cli.js');
  } catch {
    return path.join(ROOT, 'node_modules', 'electron-builder', 'cli.js');
  }
}

function readPackageVersion() {
  try {
    return String(JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version || '');
  } catch {
    return '';
  }
}

/** 取输出尾部（统一换行、尽量对齐到完整行），用于错误消息与诊断。 */
function tailOutput(text, maxChars = DEFAULT_TAIL_CHARS) {
  const normalized = String(text === undefined || text === null ? '' : text)
    .replace(/\r\n?/g, '\n')
    .trimEnd();
  const limit = Math.max(1, Number(maxChars) || DEFAULT_TAIL_CHARS);
  if (normalized.length <= limit) return normalized;
  const sliced = normalized.slice(-limit);
  const nl = sliced.indexOf('\n');
  const aligned = nl >= 0 && nl < sliced.length - 1 ? sliced.slice(nl + 1) : sliced;
  return `…${aligned}`;
}

/** 转义 GitHub Actions workflow command 数据段（百分号与换行）。 */
function escapeAnnotation(text) {
  return String(text === undefined || text === null ? '' : text)
    .replace(/%/g, '%25')
    .replace(/\r/g, '%0D')
    .replace(/\n/g, '%0A');
}

/** 生成单行 GitHub Actions 错误注解命令。 */
function formatAnnotation(title, message) {
  return `::error title=${escapeAnnotation(title)}::${escapeAnnotation(message)}`;
}

/** 把一次尝试的终态（exit code / signal / 启动错误）描述成可读文本。 */
function describeExit(result) {
  if (!result || typeof result !== 'object') return '未知错误';
  if (result.error) return `启动失败（${result.error.message || result.error}）`;
  if (result.signal) return `被信号 ${result.signal} 终止`;
  return `退出码 ${result.status === undefined || result.status === null ? '未知' : result.status}`;
}

/** 是否还值得重试：非末次尝试且不是「可执行文件/模块不存在」这类必然失败的启动错误。 */
function shouldRetry(result, attempt, maxAttempts = DEFAULT_MAX_ATTEMPTS) {
  if (attempt >= maxAttempts) return false;
  if (result && result.error && result.error.code === 'ENOENT') return false;
  return true;
}

/**
 * 注入式重试循环：每次尝试前调用 cleanup（失败也继续），失败后记录摘要与输出尾部。
 * runAttempt 返回 { ok, status?, signal?, error?, output? }；抛错也按失败处理。
 * @returns {Promise<{ ok: boolean, attempts: number, failures: Array<{attempt:number, summary:string, tail:string}>, result?: object }>}
 */
async function runWithRetries(options) {
  const maxAttempts = Math.max(1, Number(options && options.maxAttempts) || 1);
  const delayMs = Math.max(0, Number(options && options.delayMs) || 0);
  const sleep = (options && options.sleep) || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const log = (options && options.log) || (() => {});
  const failures = [];
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (typeof options.cleanup === 'function') {
      try {
        await options.cleanup(attempt);
      } catch (e) {
        log(`清理前次残留失败（已忽略）：${e && e.message ? e.message : e}`);
      }
    }
    let result;
    try {
      result = await options.runAttempt(attempt);
    } catch (e) {
      result = { ok: false, error: e };
    }
    if (result && result.ok) return { ok: true, attempts: attempt, failures, result };
    const tail = tailOutput(result && result.output, options.tailChars || DEFAULT_TAIL_CHARS);
    const summary = describeExit(result);
    failures.push({ attempt, summary, tail });
    log(`第 ${attempt}/${maxAttempts} 次尝试失败：${summary}`);
    if (!shouldRetry(result, attempt, maxAttempts)) break;
    if (delayMs > 0) await sleep(delayMs);
  }
  return { ok: false, attempts: failures.length, failures };
}

/** 用 spawn 运行一次 electron-builder：stdout/stderr 实时透传，同时保留有界尾部缓冲。 */
function runBuilderOnce(builderCli, configPath) {
  return new Promise((resolve) => {
    /** @type {string[]} */
    const chunks = [];
    let buffered = 0;
    const append = (chunk) => {
      const text = chunk.toString('utf8');
      if (!text) return;
      chunks.push(text);
      buffered += text.length;
      while (buffered > OUTPUT_BUFFER_CAP && chunks.length > 1) {
        buffered -= chunks.shift().length;
      }
    };
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve({ ...result, output: chunks.join('') });
    };
    let child;
    try {
      child = spawn(process.execPath, [builderCli, '--mac', '--config', configPath, '--publish', 'never'], {
        cwd: ROOT,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (e) {
      resolve({ ok: false, error: e, output: '' });
      return;
    }
    child.stdout.on('data', (chunk) => {
      append(chunk);
      try {
        process.stdout.write(chunk);
      } catch {
        /* 输出失败不影响打包 */
      }
    });
    child.stderr.on('data', (chunk) => {
      append(chunk);
      try {
        process.stderr.write(chunk);
      } catch {
        /* 输出失败不影响打包 */
      }
    });
    child.on('error', (error) => finish({ ok: false, error }));
    child.on('close', (code, signal) =>
      finish({ ok: code === 0 && !signal, status: code, signal: signal || undefined })
    );
  });
}

/** 清理某架构上一次尝试留下的半成品与旧清单，避免被误当成本次产物。 */
function cleanupArchOutputs(arch, log) {
  const pattern = new RegExp(`-mac-${arch}\\.`);
  let names = [];
  try {
    names = fs.readdirSync(OUT_DIR);
  } catch {
    names = [];
  }
  for (const name of names) {
    if (!pattern.test(name)) continue;
    try {
      fs.rmSync(path.join(OUT_DIR, name), { recursive: true, force: true });
      log(`已清理上次残留：release/${name}`);
    } catch {
      /* 清理失败不阻断重试 */
    }
  }
  for (const leftover of [path.join(OUT_DIR, 'latest-mac.yml'), path.join(TMP_DIR, `latest-mac-${arch}.yml`)]) {
    try {
      fs.rmSync(leftover, { force: true });
    } catch {
      /* 忽略 */
    }
  }
}

/** macOS 上重试前尽力卸载同名残留 DMG 卷（上一架构/上次尝试挂载后未成功推出时会出现）。 */
function detachStaleVolumes(arch, log) {
  if (process.platform !== 'darwin') return;
  let names = [];
  try {
    names = fs.readdirSync('/Volumes');
  } catch {
    return;
  }
  const pattern = new RegExp(`^StarUp\\b.*${arch}(?:\\s+\\d+)?$`);
  for (const name of names) {
    if (!pattern.test(name)) continue;
    log(`尝试卸载残留 DMG 卷：/Volumes/${name}`);
    try {
      spawnSync('hdiutil', ['detach', path.join('/Volumes', name), '-force'], { stdio: 'ignore', timeout: 30000 });
    } catch {
      /* 卸载失败不阻断重试 */
    }
  }
}

async function main(options = {}) {
  const baseConfig = readYaml(BASE_CONFIG);
  const version = options.version || readPackageVersion();
  fs.mkdirSync(TMP_DIR, { recursive: true });
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const builderCli = resolveBuilderCli();
  const maxAttempts = Math.max(1, Number(options.maxAttempts) || DEFAULT_MAX_ATTEMPTS);
  const delayMs = options.delayMs !== undefined ? Number(options.delayMs) : DEFAULT_RETRY_DELAY_MS;
  const log = (line) => console.log(line);
  /** @type {Record<string, any>} */
  const infos = {};

  for (const arch of MAC_ARCHS) {
    const configPath = path.join(TMP_DIR, `electron-builder.mac-${arch}.yml`);
    fs.writeFileSync(configPath, yaml.dump(buildSingleArchConfig(baseConfig, arch)), 'utf8');
    console.log(`\n=== 打包 macOS ${arch}（单架构，串行，最多 ${maxAttempts} 次尝试）===`);
    const outcome = await runWithRetries({
      maxAttempts,
      delayMs,
      log,
      cleanup: () => {
        detachStaleVolumes(arch, log);
        cleanupArchOutputs(arch, log);
      },
      runAttempt: () => runBuilderOnce(builderCli, configPath),
    });
    if (!outcome.ok) {
      const detail = outcome.failures.map((f) => `第 ${f.attempt} 次 ${f.summary}`).join('；');
      const last = outcome.failures[outcome.failures.length - 1];
      throw new Error(
        `electron-builder --mac ${arch} 失败（共尝试 ${outcome.attempts} 次：${detail}）${
          last && last.tail ? `\n输出尾部：\n${last.tail}` : ''
        }`
      );
    }

    const latestPath = path.join(OUT_DIR, 'latest-mac.yml');
    if (!fs.existsSync(latestPath)) throw new Error(`macOS ${arch} 打包后未生成 release/latest-mac.yml`);
    const savedPath = path.join(TMP_DIR, `latest-mac-${arch}.yml`);
    fs.copyFileSync(latestPath, savedPath);
    const info = readYaml(savedPath);
    const foreign = (info.files || []).filter((f) => !new RegExp(`-${arch}\\.(zip|dmg)$`).test(String(f && f.url)));
    if (foreign.length > 0) {
      throw new Error(
        `macOS ${arch} 打包结果混入了其它架构产物（可能单架构配置未生效）：${foreign.map((f) => f.url).join(', ')}`
      );
    }
    infos[arch] = info;
  }

  const merged = mergeMacUpdateInfo(infos.x64, infos.arm64);
  const missing = merged.files.filter((f) => !fs.existsSync(path.join(OUT_DIR, f.url)));
  if (missing.length > 0) {
    throw new Error(`合并后的清单引用了不存在的安装包：${missing.map((f) => f.url).join(', ')}`);
  }
  fs.writeFileSync(path.join(OUT_DIR, 'latest-mac.yml'), yaml.dump(merged), 'utf8');
  console.log(`\nlatest-mac.yml 已合并：${merged.version}，${merged.files.map((f) => f.url).join(', ')}`);
  return { version, merged, root: ROOT };
}

/** 失败收口：打印原因，并在 GitHub Actions 下输出可供无登录读取的注解。 */
function reportFailure(error) {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`macOS 打包失败：${message}`);
  if (process.env.GITHUB_ACTIONS === 'true') {
    const summary = tailOutput(message, 1800).replace(/\s*\n\s*/g, ' ⏎ ');
    console.log(formatAnnotation('macOS 打包失败', `macOS 打包失败：${summary}`));
  }
}

module.exports = {
  MAC_ARCHS,
  DEFAULT_MAX_ATTEMPTS,
  buildSingleArchConfig,
  tailOutput,
  escapeAnnotation,
  formatAnnotation,
  describeExit,
  shouldRetry,
  runWithRetries,
};

if (require.main === module) {
  main().catch((error) => {
    reportFailure(error);
    process.exitCode = 1;
  });
}
