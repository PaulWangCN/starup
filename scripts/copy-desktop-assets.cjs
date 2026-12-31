'use strict';

// 把桌面端静态资源（不经过 tsc 的 HTML 等）复制到 dist/desktop，供 Electron 主进程加载。
// 由 `npm run build:desktop` 在 tsc 之后调用；任何源文件缺失都非零退出，避免打包出缺页面的桌面端。

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

/** 需要复制的桌面端静态资源（相对仓库根目录）。 */
const DESKTOP_ASSETS = ['desktop/tray-menu.html'];

/**
 * 复制桌面端静态资源到 <rootDir>/dist/desktop。
 * @param {{ rootDir?: string }} [options]
 * @returns {{ ok: boolean, copied: Array<{ from: string, to: string }>, missing: string | null }}
 */
function copyDesktopAssets(options = {}) {
  const rootDir = path.resolve(options.rootDir || ROOT);
  const copied = [];
  for (const relative of DESKTOP_ASSETS) {
    const from = path.join(rootDir, relative);
    const to = path.join(rootDir, 'dist', 'desktop', path.basename(relative));
    if (!fs.existsSync(from)) {
      return { ok: false, copied, missing: relative };
    }
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(from, to);
    copied.push({ from, to });
  }
  return { ok: true, copied, missing: null };
}

module.exports = { DESKTOP_ASSETS, copyDesktopAssets };

if (require.main === module) {
  try {
    const outcome = copyDesktopAssets();
    if (!outcome.ok) {
      console.error(`[copy-desktop-assets] 缺少源文件：${outcome.missing}`);
      process.exitCode = 1;
    } else {
      for (const item of outcome.copied) {
        console.log(`[copy-desktop-assets] ${path.relative(ROOT, item.from)} -> ${path.relative(ROOT, item.to)}`);
      }
    }
  } catch (error) {
    console.error(`[copy-desktop-assets] 复制失败：${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
