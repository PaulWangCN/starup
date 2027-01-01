import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const { DESKTOP_ASSETS, copyDesktopAssets } = require('../../scripts/copy-desktop-assets.cjs');

const ROOT = path.resolve(__dirname, '..', '..');
const htmlPath = path.join(ROOT, 'desktop', 'tray-menu.html');
const preloadPath = path.join(ROOT, 'desktop', 'tray-menu-preload.ts');
const packageJsonPath = path.join(ROOT, 'package.json');

describe('桌面端自绘托盘菜单页面', () => {
  const html = fs.readFileSync(htmlPath, 'utf8');

  it('单文件内联样式与脚本，含 role="menu"/menuitem/separator', () => {
    expect(html).toContain('<!doctype html>');
    expect(html).toContain('role="menu"');
    expect(html).toContain("sep.setAttribute('role', 'separator')");
    expect(html).toContain("item.setAttribute('role', 'menuitem')");
    expect(html).toMatch(/<style>[\s\S]*<\/style>/);
    expect(html).toMatch(/<script>[\s\S]*<\/script>/);
  });

  it('无任何外部资源或网络请求', () => {
    expect(html).not.toMatch(/https?:\/\//i);
    expect(html).not.toMatch(/<link\b/i);
    expect(html).not.toMatch(/<script[^>]+\bsrc\s*=/i);
    expect(html).not.toMatch(/<img\b/i);
    expect(html).not.toMatch(/@import\b/i);
    expect(html).not.toMatch(/\burl\s*\(/i);
    expect(html).not.toMatch(/\b(fetch|XMLHttpRequest|WebSocket|EventSource|sendBeacon)\b/);
  });

  it('对齐 design tokens 的浅/深色视觉参数', () => {
    for (const token of ['#ffffff', '#1b1b19', '#e2e1dc', '#161a20', '#dfe3e7']) {
      expect(html).toContain(token);
    }
    expect(html).toContain('rgba(28, 28, 24, 0.045)');
    expect(html).toContain('0 10px 32px rgba(24, 24, 20, 0.13), 0 0 0 1px rgba(24, 24, 20, 0.05)');
    expect(html).toContain('rgba(255, 255, 255, 0.09)');
    expect(html).toContain('rgba(255, 255, 255, 0.05)');
    expect(html).toContain('0 16px 40px rgba(0, 0, 0, 0.55), 0 0 0 1px rgba(255, 255, 255, 0.07)');
    expect(html).toContain('border-radius: 12px');
    expect(html).toContain('border-radius: 7px');
    expect(html).toContain('font-size: 13px');
    expect(html).toContain('background: transparent');
    expect(html).toContain('padding: 12px');
    expect(html).toContain('overflow: hidden');
    expect(html).toContain('height: 1px');
  });

  it('脚本通过 window.starupTrayMenu 工作并实现键盘/尺寸/就绪约定', () => {
    expect(html).toContain('window.starupTrayMenu');
    expect(html).toContain("api.onUpdate(applyUpdate)");
    expect(html).toContain("api.select(id)");
    expect(html).toContain('api.measure({ width: width, height: height })');
    expect(html).toContain('api.close()');
    expect(html).toContain("api.ready()");
    expect(html).toContain("document.documentElement.setAttribute('data-theme', theme)");
    expect(html).toContain("case 'ArrowDown'");
    expect(html).toContain("case 'ArrowUp'");
    expect(html).toContain("case 'Enter'");
    expect(html).toContain("case 'Escape'");
    // 未收到 update 前菜单容器与 body 均隐藏（页面全透明无内容）
    expect(html).toMatch(/id="tray-menu"[^>]*\bhidden\b/);
    expect(html).toContain('document.body.hidden = false');
  });
});

describe('桌面端自绘托盘菜单 preload', () => {
  const source = fs.readFileSync(preloadPath, 'utf8');

  it('通过 contextBridge 暴露冻结的 window.starupTrayMenu', () => {
    expect(source).toContain("contextBridge.exposeInMainWorld('starupTrayMenu', Object.freeze(bridge))");
  });

  it('IPC 频道与动作白名单固定', () => {
    for (const channel of ['tray-menu:update', 'tray-menu:ready', 'tray-menu:measure', 'tray-menu:action', 'tray-menu:close']) {
      expect(source).toContain(channel);
    }
    expect(source).toContain("['show', 'check-updates', 'quit-stop-tasks', 'quit']");
    expect(source).toContain('clampMenuDimension');
    expect(source).toContain('removeListener');
  });
});

describe('桌面端静态资源复制接线', () => {
  it('package.json 的 build:desktop 在 tsc 之后复制静态资源', () => {
    const pkg = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'));
    expect(pkg.scripts['build:desktop']).toBe('tsc -p tsconfig.desktop.json && node scripts/copy-desktop-assets.cjs');
  });

  it('复制脚本包含 tray-menu.html', () => {
    expect(DESKTOP_ASSETS).toContain('desktop/tray-menu.html');
  });

  it('把 tray-menu.html 复制到 dist/desktop，源缺失时失败', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'starup-desktop-assets-'));
    try {
      fs.mkdirSync(path.join(tmpRoot, 'desktop'), { recursive: true });
      fs.writeFileSync(path.join(tmpRoot, 'desktop', 'tray-menu.html'), '<!doctype html><title>t</title>', 'utf8');

      const ok = copyDesktopAssets({ rootDir: tmpRoot });
      expect(ok.ok).toBe(true);
      const target = path.join(tmpRoot, 'dist', 'desktop', 'tray-menu.html');
      expect(fs.readFileSync(target, 'utf8')).toBe('<!doctype html><title>t</title>');

      fs.rmSync(path.join(tmpRoot, 'desktop', 'tray-menu.html'));
      fs.rmSync(path.join(tmpRoot, 'dist'), { recursive: true, force: true });
      const missing = copyDesktopAssets({ rootDir: tmpRoot });
      expect(missing.ok).toBe(false);
      expect(missing.missing).toBe('desktop/tray-menu.html');
      expect(fs.existsSync(path.join(tmpRoot, 'dist', 'desktop', 'tray-menu.html'))).toBe(false);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
