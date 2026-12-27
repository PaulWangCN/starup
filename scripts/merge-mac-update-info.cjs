'use strict';

// 合并 macOS 双架构的更新清单（latest-mac.yml）。
//
// 背景：electron-builder 在同一进程内打包 x64 + arm64 时会并行执行两个 dmgbuild，
// 两个 DMG 同时挂载会在卸载阶段报 `hdiutil: couldn't eject ... Resource busy`
// （StarUp 26.12.6 / 26.12.8 的 macOS 打包均因此失败）。发布工作流改为分别执行
// `--mac --x64` 与 `--mac --arm64`，每次覆盖写出只含单架构的 latest-mac.yml，
// 最后用本脚本把两个架构的 zip / dmg 条目合并成 electron-updater 期望的完整清单：
// 先 zip 后 dmg、同类型按 x64 → arm64，path / sha512 取第一个 zip（x64）。

const fs = require('fs');

const ARCH_ORDER = { x64: 0, arm64: 1 };

function classifyFile(file) {
  const url = String(file && file.url ? file.url : '');
  const typeOrder = url.endsWith('.zip') ? 0 : url.endsWith('.dmg') ? 1 : 2;
  const archMatch = url.match(/-(x64|arm64)\.[^.]+$/);
  const archOrder = archMatch ? ARCH_ORDER[archMatch[1]] : 99;
  return { typeOrder, archOrder };
}

function assertSingleArchInfo(info, label) {
  if (!info || !Array.isArray(info.files) || info.files.length === 0) {
    throw new Error(`${label} 更新清单缺少 files`);
  }
  for (const file of info.files) {
    if (!file || typeof file.url !== 'string' || typeof file.sha512 !== 'string') {
      throw new Error(`${label} 更新清单存在不完整的文件条目`);
    }
  }
}

/**
 * 合并 x64 与 arm64 两份单架构更新清单。
 * @param {object} x64Info 解析后的 x64 latest-mac.yml
 * @param {object} arm64Info 解析后的 arm64 latest-mac.yml
 * @returns {object} 合并后的清单（可直接交由 js-yaml dump）
 */
function mergeMacUpdateInfo(x64Info, arm64Info) {
  assertSingleArchInfo(x64Info, 'x64');
  assertSingleArchInfo(arm64Info, 'arm64');
  if (!x64Info.version || x64Info.version !== arm64Info.version) {
    throw new Error(`x64 与 arm64 更新清单版本不一致：${x64Info.version} / ${arm64Info.version}`);
  }

  const files = [...x64Info.files, ...arm64Info.files].sort((a, b) => {
    const ca = classifyFile(a);
    const cb = classifyFile(b);
    return ca.typeOrder - cb.typeOrder || ca.archOrder - cb.archOrder;
  });

  const urls = new Set(files.map((f) => f.url));
  for (const expected of ['zip', 'dmg']) {
    for (const arch of ['x64', 'arm64']) {
      if (!files.some((f) => f.url.endsWith(`-${arch}.${expected}`))) {
        throw new Error(`合并后的更新清单缺少 ${arch} ${expected} 条目`);
      }
    }
  }
  if (urls.size !== files.length) {
    throw new Error('更新清单中存在重复的文件条目');
  }

  const first = files[0];
  return {
    version: arm64Info.version,
    files: files.map((f) => ({ url: f.url, sha512: f.sha512, size: f.size })),
    path: first.url,
    sha512: first.sha512,
    releaseDate: arm64Info.releaseDate || x64Info.releaseDate,
  };
}

function main(argv) {
  const [x64Path, arm64Path, outPath] = argv;
  if (!x64Path || !arm64Path) {
    console.error('用法：node scripts/merge-mac-update-info.cjs <x64-latest-mac.yml> <arm64-latest-mac.yml> [out.yml]');
    return 2;
  }
  const yaml = require('js-yaml');
  const x64Info = yaml.load(fs.readFileSync(x64Path, 'utf8'));
  const arm64Info = yaml.load(fs.readFileSync(arm64Path, 'utf8'));
  const merged = mergeMacUpdateInfo(x64Info, arm64Info);
  fs.writeFileSync(outPath || arm64Path, yaml.dump(merged), 'utf8');
  console.log(`latest-mac.yml 已合并：${merged.version}，${merged.files.length} 个文件（${merged.files.map((f) => f.url).join(', ')}）`);
  return 0;
}

module.exports = { mergeMacUpdateInfo };

if (require.main === module) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    console.error(`合并 macOS 更新清单失败：${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
