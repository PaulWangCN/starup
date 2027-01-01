/**
 * 桌面端托盘与关闭行为纯逻辑单测（不启动 Electron，可离线运行）。
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  TRAY_FALLBACK_ICON_PNG_BASE64,
  TRAY_HINT_MARKER_FILENAME,
  TRAY_TOOLTIP,
  buildBackgroundHint,
  buildTrayMenuTemplate,
  createTrayHintTracker,
  decideWindowCloseAction,
  pickFirstExistingPath,
  resolveTrayHintMarkerPath,
  shouldResizeTrayIcon,
  trayIconCandidates,
  trayIconSize,
} from '../tray';

describe('decideWindowCloseAction', () => {
  it('正常关闭且有托盘时隐藏窗口到后台', () => {
    expect(decideWindowCloseAction({ isQuitting: false, trayAvailable: true })).toBe('hide');
    expect(decideWindowCloseAction({ isQuitting: false })).toBe('hide');
  });

  it('真正退出流程中放行窗口关闭', () => {
    expect(decideWindowCloseAction({ isQuitting: true, trayAvailable: true })).toBe('close');
    expect(decideWindowCloseAction({ isQuitting: true, trayAvailable: false })).toBe('close');
  });

  it('托盘不可用时退化为直接关闭，避免窗口隐藏后无法恢复', () => {
    expect(decideWindowCloseAction({ isQuitting: false, trayAvailable: false })).toBe('close');
  });
});

describe('托盘菜单与文案', () => {
  it('菜单包含显示主窗口、检查更新、退出并停止全部任务与退出 StarUp，退出项在最后', () => {
    const menu = buildTrayMenuTemplate();
    const items = menu.filter((entry): entry is Extract<typeof entry, { type: 'item' }> => entry.type === 'item');
    expect(items.map((item) => item.id)).toEqual(['show', 'check-updates', 'quit-stop-tasks', 'quit']);
    expect(items[0].label).toBe('显示主窗口');
    expect(items[1].label).toBe('检查更新…');
    expect(items[2].label).toBe('退出并停止全部任务');
    expect(items[3].label).toBe('退出 StarUp');
    expect(menu[menu.length - 1]).toEqual({ type: 'item', id: 'quit', label: '退出 StarUp' });
    expect(menu.some((entry) => entry.type === 'separator')).toBe(true);
    expect(TRAY_TOOLTIP).toBe('StarUp');
  });

  it('每次返回新数组，外部修改不影响后续调用', () => {
    const first = buildTrayMenuTemplate();
    first.pop();
    expect(buildTrayMenuTemplate()).toHaveLength(5);
  });

  it('首次隐藏提示按平台给出退出方式，并区分只退界面与停止全部任务', () => {
    const win = buildBackgroundHint('win32');
    expect(win.title).toContain('后台运行');
    expect(win.body).toContain('右键点击系统托盘');
    expect(win.body).toContain('退出 StarUp');
    expect(win.body).toContain('退出并停止全部任务');
    expect(win.body).toContain('只关闭界面');

    const mac = buildBackgroundHint('darwin');
    expect(mac.title).toContain('后台运行');
    expect(mac.body).toContain('菜单栏');
    expect(mac.body).toContain('退出 StarUp');
    expect(mac.body).toContain('退出并停止全部任务');
    expect(mac.body).not.toContain('右键');
  });
});

describe('托盘图标候选与尺寸', () => {
  it('Windows 开发态优先 build/icon.ico，打包态优先 resourcesPath/icon.ico', () => {
    const dev = trayIconCandidates({ platform: 'win32', isDev: true, appPath: 'C:/app', resourcesPath: 'C:/res' });
    expect(dev).toEqual([path.join('C:/app', 'build', 'icon.ico'), path.join('C:/app', 'build', 'icon.png')]);

    const packaged = trayIconCandidates({ platform: 'win32', isDev: false, appPath: 'C:/app', resourcesPath: 'C:/res' });
    expect(packaged).toEqual([path.join('C:/res', 'icon.ico'), path.join('C:/res', 'icon.png')]);
  });

  it('macOS 优先 png（菜单栏图标可缩放到 16px）', () => {
    const dev = trayIconCandidates({ platform: 'darwin', isDev: true, appPath: '/app', resourcesPath: '/res' });
    expect(dev).toEqual([path.join('/app', 'build', 'icon.png'), path.join('/app', 'build', 'icon.ico')]);

    const packaged = trayIconCandidates({ platform: 'darwin', isDev: false, appPath: '/app', resourcesPath: '/res' });
    expect(packaged).toEqual([path.join('/res', 'icon.png'), path.join('/res', 'icon.ico')]);
  });

  it('pickFirstExistingPath 返回首个存在的候选，缺失返回 null', () => {
    const existing = new Set(['b', 'c']);
    expect(pickFirstExistingPath(['a', 'b', 'c'], (file) => existing.has(file))).toBe('b');
    expect(pickFirstExistingPath(['a', 'x'], (file) => existing.has(file))).toBeNull();
    expect(pickFirstExistingPath([], () => true)).toBeNull();
    expect(
      pickFirstExistingPath(['a', 'b'], (file) => {
        if (file === 'a') throw new Error('boom');
        return existing.has(file);
      })
    ).toBe('b');
  });

  it('尺寸与是否缩放：Windows .ico 直接用，其它位图缩放', () => {
    expect(trayIconSize('darwin')).toBe(16);
    expect(trayIconSize('win32')).toBe(32);
    expect(trayIconSize('linux')).toBe(32);

    expect(shouldResizeTrayIcon('win32', 'C:/res/icon.ico')).toBe(false);
    expect(shouldResizeTrayIcon('win32', 'C:/res/icon.ICO')).toBe(false);
    expect(shouldResizeTrayIcon('win32', 'C:/res/icon.png')).toBe(true);
    expect(shouldResizeTrayIcon('darwin', '/res/icon.png')).toBe(true);
    expect(shouldResizeTrayIcon('darwin', '/res/icon.ico')).toBe(true);
  });

  it('兜底 PNG 是合法的 16x16 RGBA PNG', () => {
    const buffer = Buffer.from(TRAY_FALLBACK_ICON_PNG_BASE64, 'base64');
    expect(buffer.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
    expect(buffer.subarray(12, 16).toString('ascii')).toBe('IHDR');
    expect(buffer.readUInt32BE(16)).toBe(16);
    expect(buffer.readUInt32BE(20)).toBe(16);
    expect(buffer[24]).toBe(8); // bit depth
    expect(buffer[25]).toBe(6); // RGBA
    expect(buffer.subarray(buffer.length - 8, buffer.length - 4).toString('ascii')).toBe('IEND');
  });
});

describe('首次隐藏提示去重', () => {
  it('标记路径固定在 userData 下', () => {
    expect(resolveTrayHintMarkerPath('/data/user')).toBe(path.join('/data/user', TRAY_HINT_MARKER_FILENAME));
    expect(resolveTrayHintMarkerPath('')).toBe(path.join('.', TRAY_HINT_MARKER_FILENAME));
  });

  it('首次 claim 为 true 并写入标记，之后与重启后均为 false', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'starup-tray-hint-'));
    try {
      const marker = resolveTrayHintMarkerPath(dir);
      const tracker = createTrayHintTracker(marker);
      expect(tracker.claim()).toBe(true);
      expect(fs.existsSync(marker)).toBe(true);
      expect(tracker.claim()).toBe(false);

      const restarted = createTrayHintTracker(marker);
      expect(restarted.claim()).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('写标记失败不抛错，且本进程内仍只提示一次', () => {
    const tracker = createTrayHintTracker('/cannot/write/marker', {
      exists: () => false,
      writeMarker: () => {
        throw new Error('EPERM');
      },
    });
    expect(tracker.claim()).toBe(true);
    expect(tracker.claim()).toBe(false);
  });

  it('标记已存在时不再提示；exists 抛错时按未提示处理', () => {
    expect(
      createTrayHintTracker('/marker', { exists: () => true, writeMarker: () => undefined }).claim()
    ).toBe(false);

    let written = false;
    const tracker = createTrayHintTracker('/marker', {
      exists: () => {
        throw new Error('EIO');
      },
      writeMarker: () => {
        written = true;
      },
    });
    expect(tracker.claim()).toBe(true);
    expect(written).toBe(true);
    expect(tracker.claim()).toBe(false);
  });
});
