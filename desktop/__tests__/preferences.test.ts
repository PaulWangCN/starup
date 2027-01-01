/**
 * 桌面顺手包 · 偏好持久化纯逻辑测试：
 * 默认值、sanitize 仅保留已知布尔键、缺失/损坏回退默认、原子写与临时文件清理。
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  DEFAULT_DESKTOP_PREFERENCES,
  DESKTOP_PREFERENCES_FILENAME,
  loadDesktopPreferences,
  resolveDesktopPreferencesPath,
  sanitizeDesktopPreferences,
  saveDesktopPreferences,
  type DesktopPreferences,
} from '../preferences';

describe('desktop preferences (偏好持久化纯逻辑)', () => {
  let tmp = '';

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'starup-desktop-prefs-test-'));
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  function prefsFile(name = 'desktop-preferences.json'): string {
    return path.join(tmp, name);
  }

  test('默认值符合预期且 sanitize 返回独立副本', () => {
    expect(DEFAULT_DESKTOP_PREFERENCES).toEqual({
      preventSleep: true,
      inboxNotifications: true,
      inboxNotificationsSilent: false,
      updateStrategy: 'rolling',
      updateQuietStart: '02:00',
      updateQuietEnd: '06:00',
    });
    const copy = sanitizeDesktopPreferences(undefined);
    expect(copy).toEqual(DEFAULT_DESKTOP_PREFERENCES);
    copy.preventSleep = false;
    expect(DEFAULT_DESKTOP_PREFERENCES.preventSleep).toBe(true);
  });

  test('sanitize 只接受已知布尔键，未知键与非布尔值被丢弃', () => {
    expect(
      sanitizeDesktopPreferences({
        preventSleep: false,
        inboxNotifications: false,
        inboxNotificationsSilent: true,
        unknownKey: 'x',
        extra: true,
      }),
    ).toEqual({
      preventSleep: false,
      inboxNotifications: false,
      inboxNotificationsSilent: true,
      updateStrategy: 'rolling',
      updateQuietStart: '02:00',
      updateQuietEnd: '06:00',
    });

    // 非布尔值逐项回退默认
    expect(
      sanitizeDesktopPreferences({
        preventSleep: 'false',
        inboxNotifications: 0,
        inboxNotificationsSilent: 'yes',
      }),
    ).toEqual(DEFAULT_DESKTOP_PREFERENCES);

    // 部分合法值合并默认
    expect(sanitizeDesktopPreferences({ inboxNotificationsSilent: true })).toEqual({
      preventSleep: true,
      inboxNotifications: true,
      inboxNotificationsSilent: true,
      updateStrategy: 'rolling',
      updateQuietStart: '02:00',
      updateQuietEnd: '06:00',
    });

    // 非对象输入
    expect(sanitizeDesktopPreferences(null)).toEqual(DEFAULT_DESKTOP_PREFERENCES);
    expect(sanitizeDesktopPreferences('nope')).toEqual(DEFAULT_DESKTOP_PREFERENCES);
    expect(sanitizeDesktopPreferences(42)).toEqual(DEFAULT_DESKTOP_PREFERENCES);
    expect(sanitizeDesktopPreferences([true, false, true])).toEqual(DEFAULT_DESKTOP_PREFERENCES);
  });

  test('resolveDesktopPreferencesPath 指向 USER_DATA_DIR/desktop-preferences.json', () => {
    expect(DESKTOP_PREFERENCES_FILENAME).toBe('desktop-preferences.json');
    expect(resolveDesktopPreferencesPath('/tmp/user-data')).toBe(
      path.join('/tmp/user-data', DESKTOP_PREFERENCES_FILENAME),
    );
    expect(resolveDesktopPreferencesPath('')).toBe(DESKTOP_PREFERENCES_FILENAME);
    expect(resolveDesktopPreferencesPath('   ')).toBe(DESKTOP_PREFERENCES_FILENAME);
  });

  test('load 在文件缺失、空文件、损坏 JSON、非对象内容时回退默认', () => {
    expect(loadDesktopPreferences(prefsFile('missing.json'))).toEqual(DEFAULT_DESKTOP_PREFERENCES);

    const empty = prefsFile('empty.json');
    fs.writeFileSync(empty, '   \n', 'utf8');
    expect(loadDesktopPreferences(empty)).toEqual(DEFAULT_DESKTOP_PREFERENCES);

    const corrupt = prefsFile('corrupt.json');
    fs.writeFileSync(corrupt, '{ not-json', 'utf8');
    expect(loadDesktopPreferences(corrupt)).toEqual(DEFAULT_DESKTOP_PREFERENCES);

    const arrayJson = prefsFile('array.json');
    fs.writeFileSync(arrayJson, '[true]', 'utf8');
    expect(loadDesktopPreferences(arrayJson)).toEqual(DEFAULT_DESKTOP_PREFERENCES);

    const nullJson = prefsFile('null.json');
    fs.writeFileSync(nullJson, 'null', 'utf8');
    expect(loadDesktopPreferences(nullJson)).toEqual(DEFAULT_DESKTOP_PREFERENCES);

    // 路径为空或指向目录：不抛错，回退默认
    expect(loadDesktopPreferences('')).toEqual(DEFAULT_DESKTOP_PREFERENCES);
    expect(loadDesktopPreferences(tmp)).toEqual(DEFAULT_DESKTOP_PREFERENCES);
  });

  test('load 读取合法偏好并过滤未知/非布尔键', () => {
    const file = prefsFile();
    fs.writeFileSync(
      file,
      JSON.stringify({
        preventSleep: false,
        inboxNotifications: true,
        inboxNotificationsSilent: true,
        legacy: 1,
      }),
      'utf8',
    );
    expect(loadDesktopPreferences(file)).toEqual({
      preventSleep: false,
      inboxNotifications: true,
      inboxNotificationsSilent: true,
      updateStrategy: 'rolling',
      updateQuietStart: '02:00',
      updateQuietEnd: '06:00',
    });

    fs.writeFileSync(file, JSON.stringify({ preventSleep: 'no', inboxNotifications: false }), 'utf8');
    expect(loadDesktopPreferences(file)).toEqual({
      preventSleep: true,
      inboxNotifications: false,
      inboxNotificationsSilent: false,
      updateStrategy: 'rolling',
      updateQuietStart: '02:00',
      updateQuietEnd: '06:00',
    });
  });

  test('save 原子写入 JSON（自动建目录、仅写已知键、不残留临时文件）', () => {
    const file = path.join(tmp, 'nested', 'user-data', 'desktop-preferences.json');
    const saved = saveDesktopPreferences(file, {
      preventSleep: false,
      inboxNotifications: true,
      inboxNotificationsSilent: true,
      garbage: 'drop-me',
    });
    expect(saved).toEqual({
      preventSleep: false,
      inboxNotifications: true,
      inboxNotificationsSilent: true,
      updateStrategy: 'rolling',
      updateQuietStart: '02:00',
      updateQuietEnd: '06:00',
    });

    const text = fs.readFileSync(file, 'utf8');
    expect(text.endsWith('\n')).toBe(true);
    expect(JSON.parse(text)).toEqual(saved);
    expect(Object.keys(JSON.parse(text)).sort()).toEqual([
      'inboxNotifications',
      'inboxNotificationsSilent',
      'preventSleep',
      'updateQuietEnd',
      'updateQuietStart',
      'updateStrategy',
    ]);
    // 同目录只留下目标文件，没有 .tmp 残留
    expect(fs.readdirSync(path.dirname(file))).toEqual(['desktop-preferences.json']);
    expect(loadDesktopPreferences(file)).toEqual(saved);
  });

  test('save 再次写入可覆盖旧内容且 sanitize 非法值', () => {
    const file = prefsFile();
    saveDesktopPreferences(file, {
      preventSleep: true,
      inboxNotifications: true,
      inboxNotificationsSilent: false,
    });
    const saved = saveDesktopPreferences(file, {
      preventSleep: 'bad' as unknown as boolean,
      inboxNotifications: false,
    } as unknown as Partial<DesktopPreferences>);
    expect(saved).toEqual({
      preventSleep: true,
      inboxNotifications: false,
      inboxNotificationsSilent: false,
      updateStrategy: 'rolling',
      updateQuietStart: '02:00',
      updateQuietEnd: '06:00',
    });
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(saved);
    const leftovers = fs.readdirSync(tmp).filter((name) => name.endsWith('.tmp'));
    expect(leftovers).toEqual([]);
  });

  test('save 拒绝空路径；写入失败时清理临时文件并保留原文件', () => {
    expect(() => saveDesktopPreferences('', {})).toThrow(/路径为空/);
    expect(() => saveDesktopPreferences('   ', {})).toThrow(/路径为空/);

    const file = prefsFile();
    const original: DesktopPreferences = {
      preventSleep: true,
      inboxNotifications: true,
      inboxNotificationsSilent: true,
      updateStrategy: 'rolling',
      updateQuietStart: '02:00',
      updateQuietEnd: '06:00',
    };
    saveDesktopPreferences(file, original);

    // 目标路径是一个非空目录：rename 必然失败
    const blocked = path.join(tmp, 'blocked');
    fs.mkdirSync(blocked);
    fs.writeFileSync(path.join(blocked, 'keep.txt'), 'x', 'utf8');
    expect(() => saveDesktopPreferences(blocked, { preventSleep: false })).toThrow();
    const leftovers = fs.readdirSync(tmp).filter((name) => name.endsWith('.tmp'));
    expect(leftovers).toEqual([]);

    // 原文件内容未被破坏
    expect(loadDesktopPreferences(file)).toEqual(original);
  });

  test('更新时机策略与静默时段持久化：合法值保留、非法值回退默认', () => {
    expect(
      sanitizeDesktopPreferences({
        updateStrategy: 'quiet-hours',
        updateQuietStart: '23:30',
        updateQuietEnd: '02:15',
      }),
    ).toMatchObject({ updateStrategy: 'quiet-hours', updateQuietStart: '23:30', updateQuietEnd: '02:15' });

    // 未知策略、非法时刻、起止相同的时段均回退默认
    expect(
      sanitizeDesktopPreferences({
        updateStrategy: 'whenever',
        updateQuietStart: '25:00',
        updateQuietEnd: 'oops',
      }),
    ).toMatchObject({ updateStrategy: 'rolling', updateQuietStart: '02:00', updateQuietEnd: '06:00' });
    expect(sanitizeDesktopPreferences({ updateQuietStart: '03:00', updateQuietEnd: '03:00' })).toMatchObject({
      updateQuietStart: '02:00',
      updateQuietEnd: '06:00',
    });

    // 往返读写保持策略
    const file = prefsFile();
    saveDesktopPreferences(file, { updateStrategy: 'immediate', updateQuietStart: '22:00', updateQuietEnd: '06:00' });
    expect(loadDesktopPreferences(file)).toMatchObject({
      updateStrategy: 'immediate',
      updateQuietStart: '22:00',
      updateQuietEnd: '06:00',
    });
  });
});
