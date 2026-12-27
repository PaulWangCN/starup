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

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const yaml = require('js-yaml');
const { mergeMacUpdateInfo } = require('./merge-mac-update-info.cjs');

const ROOT = path.resolve(__dirname, '..');
const BASE_CONFIG = path.join(ROOT, 'electron-builder.yml');
const OUT_DIR = path.join(ROOT, 'release');
const TMP_DIR = path.join(ROOT, '.tmp');
const MAC_ARCHS = ['x64', 'arm64'];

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

function main() {
  const baseConfig = readYaml(BASE_CONFIG);
  fs.mkdirSync(TMP_DIR, { recursive: true });
  const builderCli = resolveBuilderCli();
  const infos = {};

  for (const arch of MAC_ARCHS) {
    const configPath = path.join(TMP_DIR, `electron-builder.mac-${arch}.yml`);
    fs.writeFileSync(configPath, yaml.dump(buildSingleArchConfig(baseConfig, arch)), 'utf8');
    console.log(`\n=== 打包 macOS ${arch}（单架构，串行）===`);
    const result = spawnSync(
      process.execPath,
      [builderCli, '--mac', '--config', configPath, '--publish', 'never'],
      { cwd: ROOT, stdio: 'inherit' }
    );
    if (result.error) throw new Error(`启动 electron-builder 失败：${result.error.message}`);
    if (result.status !== 0) {
      throw new Error(`electron-builder --mac ${arch} 失败（退出码 ${result.status === null ? `signal ${result.signal}` : result.status}）`);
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
}

module.exports = { buildSingleArchConfig };

if (require.main === module) {
  try {
    main();
  } catch (error) {
    console.error(`macOS 打包失败：${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
