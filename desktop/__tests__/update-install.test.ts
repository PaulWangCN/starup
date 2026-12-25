/**
 * 安装辅助测试：Windows 静默安装参数、macOS 自助替换位置判定、替换脚本转义与回滚逻辑。
 * 不实际运行安装器；仅在 macOS/Linux 上对生成的 shell 脚本做语法检查。
 */
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  buildMacReplaceScript,
  canAutoReplaceMacApp,
  isMacBundleInApplications,
  launchMacHelper,
  launchWindowsInstaller,
  shellSingleQuote,
  stageMacAppFromDmg,
  windowsInstallerArgs,
} from '../update-install';
import { UpdateError } from '../updater';

describe('desktop update install helpers', () => {
  let tmp = '';

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'starup-install-test-'));
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  function makeFakeBundle(bundlePath: string): void {
    fs.mkdirSync(path.join(bundlePath, 'Contents'), { recursive: true });
    fs.writeFileSync(path.join(bundlePath, 'Contents', 'Info.plist'), 'fake plist');
  }

  test('uses electron-builder assisted installer silent-upgrade arguments on Windows', () => {
    expect(windowsInstallerArgs()).toEqual(['--updated', '--force-run', '/S']);
  });

  test('single-quotes POSIX shell values safely', () => {
    expect(shellSingleQuote('StarUp')).toBe("'StarUp'");
    expect(shellSingleQuote("O'Brien's Apps")).toBe("'O'\\''Brien'\\''s Apps'");
    expect(shellSingleQuote('$HOME `x` "y"')).toBe('\'$HOME `x` "y"\'');
    expect(shellSingleQuote('/Applications/Star Up.app')).toBe("'/Applications/Star Up.app'");
  });

  test('recognizes only /Applications/StarUp.app and ~/Applications/StarUp.app', () => {
    const root = path.resolve('/');
    const applications = path.resolve('/Applications');
    const home = path.join(root, 'Users', 'alice');
    expect(isMacBundleInApplications(path.join(applications, 'StarUp.app'), home)).toBe(true);
    expect(isMacBundleInApplications(path.join(home, 'Applications', 'StarUp.app'), home)).toBe(true);
    expect(isMacBundleInApplications(path.join(home, 'Applications', 'Other.app'), home)).toBe(false);
    expect(isMacBundleInApplications(path.join(home, 'Downloads', 'StarUp.app'), home)).toBe(false);
    // 系统级 /Applications 不依赖当前用户目录，任何用户都可自助更新。
    expect(isMacBundleInApplications(path.join(applications, 'StarUp.app'), path.join(root, 'Users', 'bob'))).toBe(true);
    // 用户级 ~/Applications 只匹配当前用户，别的用户的目录不算。
    expect(isMacBundleInApplications(path.join(home, 'Applications', 'StarUp.app'), path.join(root, 'Users', 'bob'))).toBe(false);
    expect(isMacBundleInApplications('', home)).toBe(false);
    expect(isMacBundleInApplications(path.join(applications, 'StarUp.app'), '')).toBe(false);
  });

  test('allows self-replace only for packaged, writable macOS bundles outside App Translocation', () => {
    const home = path.join(tmp, 'home');
    const bundle = path.join(home, 'Applications', 'StarUp.app');
    makeFakeBundle(bundle);

    expect(canAutoReplaceMacApp({ bundlePath: bundle, packaged: true, platform: 'darwin', homeDir: home })).toBe(true);
    expect(canAutoReplaceMacApp({ bundlePath: bundle, packaged: false, platform: 'darwin', homeDir: home })).toBe(false);
    expect(canAutoReplaceMacApp({ bundlePath: bundle, packaged: true, platform: 'win32', homeDir: home })).toBe(false);
    expect(canAutoReplaceMacApp({ bundlePath: path.join(home, 'Downloads', 'StarUp.app'), packaged: true, platform: 'darwin', homeDir: home })).toBe(false);
    expect(canAutoReplaceMacApp({ bundlePath: path.join(home, 'Applications', 'StarUp.app'), packaged: true, platform: 'darwin', homeDir: path.join(tmp, 'other-home') })).toBe(false);

    // 模拟从隔离目录（App Translocation）启动：即便包在 ~/Applications 也不自助替换。
    const quarantinedHome = path.join(tmp, 'AppTranslocation', 'home');
    const quarantinedBundle = path.join(quarantinedHome, 'Applications', 'StarUp.app');
    makeFakeBundle(quarantinedBundle);
    expect(canAutoReplaceMacApp({ bundlePath: quarantinedBundle, packaged: true, platform: 'darwin', homeDir: quarantinedHome })).toBe(false);

    const incompleteBundle = path.join(tmp, 'home2', 'Applications', 'StarUp.app');
    fs.mkdirSync(incompleteBundle, { recursive: true });
    expect(canAutoReplaceMacApp({ bundlePath: incompleteBundle, packaged: true, platform: 'darwin', homeDir: path.join(tmp, 'home2') })).toBe(false);
  });

  test('builds a safely quoted macOS replace script that waits, backs up, reopens and rolls back', () => {
    const appPath = "/Applications/O'Brien's Apps/StarUp.app";
    const stagedAppPath = '/tmp/stage/StarUp.app';
    const backupPath = "/Applications/O'Brien's Apps/.StarUp.app.starup-backup-4321";
    const logFile = '/tmp/stage/logs/mac-update.log';
    const script = buildMacReplaceScript({ appPath, stagedAppPath, backupPath, logFile, pid: 4321 });

    expect(script.startsWith('#!/bin/sh\n')).toBe(true);
    expect(script).toContain(`APP_PATH=${shellSingleQuote(appPath)}`);
    expect(script).toContain(`STAGED_APP=${shellSingleQuote(stagedAppPath)}`);
    expect(script).toContain(`BACKUP_PATH=${shellSingleQuote(backupPath)}`);
    expect(script).toContain(`LOG_FILE=${shellSingleQuote(logFile)}`);
    expect(script).toContain('APP_PID=4321');
    expect(script).toContain('while kill -0 "$APP_PID" 2>/dev/null; do');
    expect(script).toContain('sleep 0.6');
    expect(script).toContain('mv "$APP_PATH" "$BACKUP_PATH"');
    expect(script).toContain('mv "$STAGED_APP" "$APP_PATH"');
    expect(script).toContain('rollback complete');
    expect(script).toContain('mv "$BACKUP_PATH" "$APP_PATH"');
    expect(script).toContain('/usr/bin/open -n "$APP_PATH" --args --updated');
    expect(script).not.toContain(`APP_PATH=${appPath}`);

    if (process.platform !== 'win32' && fs.existsSync('/bin/sh')) {
      const checked = spawnSync('/bin/sh', ['-n'], { input: script, encoding: 'utf8' });
      expect(checked.status).toBe(0);
    }
  });

  test('rejects invalid PIDs and relative or multiline paths in the replace script', () => {
    const base = {
      appPath: '/Applications/StarUp.app',
      stagedAppPath: '/tmp/StarUp.app',
      backupPath: '/Applications/.StarUp.app.backup',
      logFile: '/tmp/mac-update.log',
      pid: 123,
    };
    for (const pid of [0, -1, 1.5, NaN]) {
      expect(() => buildMacReplaceScript({ ...base, pid })).toThrow();
    }
    expect(() => buildMacReplaceScript({ ...base, appPath: 'Applications/StarUp.app' })).toThrow();
    expect(() => buildMacReplaceScript({ ...base, stagedAppPath: 'relative/StarUp.app' })).toThrow();
    expect(() => buildMacReplaceScript({ ...base, appPath: '/Applications/StarUp.app\nrm -rf /' })).toThrow();
    expect(() => buildMacReplaceScript({ ...base, logFile: '' })).toThrow();
  });

  test('refuses to launch non-executable or missing update artifacts', async () => {
    await expect(launchWindowsInstaller('/tmp/not-an-installer.zip')).rejects.toBeInstanceOf(UpdateError);
    await expect(launchWindowsInstaller('/tmp/not-an-installer.zip')).rejects.toMatchObject({ code: 'install' });
    await expect(launchWindowsInstaller(path.join(tmp, 'missing-installer.exe'))).rejects.toMatchObject({ code: 'asset' });
    await expect(launchMacHelper(path.join(tmp, 'missing-helper.sh'))).rejects.toMatchObject({ code: 'install' });
  });

  test('wraps DMG staging failures as install errors and cleans up the mount directory', async () => {
    const stagingRoot = path.join(tmp, 'stage-test');
    const missingDmg = path.join(tmp, 'missing.dmg');
    await expect(
      stageMacAppFromDmg({ dmgPath: missingDmg, stagingRoot, expectedVersion: '26.12.2' })
    ).rejects.toMatchObject({ code: 'install' });
    expect(fs.existsSync(path.join(stagingRoot, 'mnt'))).toBe(false);
  });
});
