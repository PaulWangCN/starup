/**
 * 桌面端 Windows 通知身份（AUMID 快捷方式）纯逻辑单测（不启动 Electron，可离线运行）。
 */
import * as path from 'path';
import {
  DISABLED_SHORTCUT_SUFFIX,
  NOTIFY_SHORTCUT_POWERSHELL_SCRIPT,
  SHORTCUT_SCRIPT_ENV_KEYS,
  STARUP_AUMID,
  STARUP_SHORTCUT_NAME,
  buildNotifyShortcutPlan,
  buildShortcutScriptArgs,
  buildShortcutScriptEnv,
  planNotifyIdentityRepair,
  quoteWindowsArgument,
  shortcutContainsAumid,
  startMenuProgramsDirs,
  type NotifyIdentityScanInput,
} from '../notify-identity';

const USER_PROGRAMS = path.win32.join('C:\\Users\\dev\\AppData\\Roaming', 'Microsoft', 'Windows', 'Start Menu', 'Programs');
const SYSTEM_PROGRAMS = path.win32.join('C:\\ProgramData', 'Microsoft', 'Windows', 'Start Menu', 'Programs');
const ENV = { APPDATA: 'C:\\Users\\dev\\AppData\\Roaming', ProgramData: 'C:\\ProgramData' };
const EXE = 'D:\\tools\\starup\\install\\StarUp\\StarUp.exe';
const DEV_EXE = 'D:\\dev\\starup\\node_modules\\electron\\dist\\electron.exe';
const APP_PATH = 'D:\\dev\\starup';
const ICON = 'D:\\dev\\starup\\build\\icon.ico';

const USER_STARUP = path.win32.join(USER_PROGRAMS, STARUP_SHORTCUT_NAME);
const USER_ELECTRON = path.win32.join(USER_PROGRAMS, 'Electron.lnk');
const SYSTEM_STARUP = path.win32.join(SYSTEM_PROGRAMS, STARUP_SHORTCUT_NAME);
const SYSTEM_OTHER = path.win32.join(SYSTEM_PROGRAMS, 'OtherApp.lnk');

/** 模拟 .lnk 字节：AUMID 以 UTF-16LE 存在任意偏移（含奇数偏移）都要能被识别。 */
function lnkWithAumid(aumid: string = STARUP_AUMID, oddOffset = false): Buffer {
  const head = Buffer.from(oddOffset ? 'L\0\0x\0' : 'L\0\0\0', 'utf16le');
  return Buffer.concat([head, Buffer.from(aumid, 'utf16le'), Buffer.alloc(4)]);
}

const LNK_NO_AUMID = Buffer.from('L\0\0\0plain shortcut without app id', 'utf16le');

function scanInput(files: Record<string, Buffer | null>, overrides: Partial<NotifyIdentityScanInput> = {}): NotifyIdentityScanInput {
  const all = Object.keys(files);
  return {
    platform: 'win32',
    isE2E: false,
    isPackaged: true,
    execPath: EXE,
    appPath: APP_PATH,
    iconFile: ICON,
    env: ENV,
    listShortcuts: (dir: string) => all.filter((file) => file.startsWith(path.win32.join(dir, '')) || file.startsWith(dir + '\\')),
    readFile: (file: string) => (file in files ? files[file] : null),
    ...overrides,
  };
}

describe('notify-identity 常量与目录', () => {
  it('常量与 electron-builder appId / electron-builder.yml 保持一致', () => {
    expect(STARUP_AUMID).toBe('com.starup.desktop');
    expect(STARUP_SHORTCUT_NAME).toBe('StarUp.lnk');
    expect(DISABLED_SHORTCUT_SUFFIX).toBe('.disabled');
  });

  it('开始菜单程序目录：用户级在前、系统级在后；缺环境变量时跳过', () => {
    expect(startMenuProgramsDirs(ENV)).toEqual([USER_PROGRAMS, SYSTEM_PROGRAMS]);
    expect(startMenuProgramsDirs({ APPDATA: 'C:\\Users\\dev\\AppData\\Roaming' })).toEqual([USER_PROGRAMS]);
    expect(startMenuProgramsDirs({ ProgramData: 'C:\\ProgramData' })).toEqual([SYSTEM_PROGRAMS]);
    expect(startMenuProgramsDirs({})).toEqual([]);
    expect(startMenuProgramsDirs(null)).toEqual([]);
  });
});

describe('shortcutContainsAumid', () => {
  it('识别 UTF-16LE 的 AUMID（任意字节偏移）', () => {
    expect(shortcutContainsAumid(lnkWithAumid(), STARUP_AUMID)).toBe(true);
    expect(shortcutContainsAumid(lnkWithAumid(STARUP_AUMID, true), STARUP_AUMID)).toBe(true);
  });

  it('不含 AUMID、空内容或 null 返回 false', () => {
    expect(shortcutContainsAumid(LNK_NO_AUMID, STARUP_AUMID)).toBe(false);
    expect(shortcutContainsAumid(lnkWithAumid('com.other.app'), STARUP_AUMID)).toBe(false);
    expect(shortcutContainsAumid(Buffer.alloc(0), STARUP_AUMID)).toBe(false);
    expect(shortcutContainsAumid(null, STARUP_AUMID)).toBe(false);
    expect(shortcutContainsAumid(undefined, STARUP_AUMID)).toBe(false);
  });
});

describe('quoteWindowsArgument', () => {
  it('普通路径加上双引号', () => {
    expect(quoteWindowsArgument('D:\\dev\\starup')).toBe('"D:\\dev\\starup"');
    expect(quoteWindowsArgument('  D:\\dev\\a b  ')).toBe('"D:\\dev\\a b"');
  });

  it('空值或含双引号返回 null', () => {
    expect(quoteWindowsArgument('')).toBeNull();
    expect(quoteWindowsArgument('   ')).toBeNull();
    expect(quoteWindowsArgument('D:\\bad"path')).toBeNull();
  });
});

describe('buildNotifyShortcutPlan', () => {
  it('打包安装版：目标为当前 exe，无参数，工作目录为 exe 所在目录', () => {
    const plan = buildNotifyShortcutPlan({ lnkPath: USER_STARUP, isPackaged: true, execPath: EXE, appPath: APP_PATH, iconFile: ICON });
    expect(plan).toEqual({
      lnkPath: USER_STARUP,
      target: EXE,
      args: '',
      workdir: path.win32.dirname(EXE),
      iconFile: ICON,
      aumid: STARUP_AUMID,
      description: 'StarUp',
    });
  });

  it('打包态缺图标时回退用 exe 自身图标', () => {
    const plan = buildNotifyShortcutPlan({ lnkPath: USER_STARUP, isPackaged: true, execPath: EXE, appPath: APP_PATH });
    expect(plan?.iconFile).toBe(EXE);
    expect(buildNotifyShortcutPlan({ lnkPath: USER_STARUP, isPackaged: true, execPath: EXE, appPath: APP_PATH, iconFile: '   ' })?.iconFile).toBe(EXE);
  });

  it('开发态：目标为 electron.exe，参数为带引号的 app 路径，工作目录为 app 路径', () => {
    const plan = buildNotifyShortcutPlan({ lnkPath: USER_STARUP, isPackaged: false, execPath: DEV_EXE, appPath: APP_PATH, iconFile: ICON });
    expect(plan).toEqual({
      lnkPath: USER_STARUP,
      target: DEV_EXE,
      args: `"${APP_PATH}"`,
      workdir: APP_PATH,
      iconFile: ICON,
      aumid: STARUP_AUMID,
      description: 'StarUp',
    });
  });

  it('开发态 app 路径非法或缺少 exe 时不生成计划', () => {
    expect(buildNotifyShortcutPlan({ lnkPath: USER_STARUP, isPackaged: false, execPath: DEV_EXE, appPath: 'D:\\bad"app' })).toBeNull();
    expect(buildNotifyShortcutPlan({ lnkPath: USER_STARUP, isPackaged: false, execPath: DEV_EXE, appPath: '  ' })).toBeNull();
    expect(buildNotifyShortcutPlan({ lnkPath: USER_STARUP, isPackaged: true, execPath: '', appPath: APP_PATH })).toBeNull();
    expect(buildNotifyShortcutPlan({ lnkPath: '   ', isPackaged: true, execPath: EXE, appPath: APP_PATH })).toBeNull();
  });
});

describe('planNotifyIdentityRepair · 门控', () => {
  it('非 Windows 与 E2E 直接跳过', () => {
    expect(planNotifyIdentityRepair(scanInput({}, { platform: 'darwin' }))).toBeNull();
    expect(planNotifyIdentityRepair(scanInput({}, { platform: 'linux' }))).toBeNull();
    expect(planNotifyIdentityRepair(scanInput({ [USER_ELECTRON]: lnkWithAumid() }, { isE2E: true }))).toBeNull();
    expect(planNotifyIdentityRepair(null)).toBeNull();
    expect(planNotifyIdentityRepair(undefined)).toBeNull();
  });

  it('没有开始菜单目录或缺少 execPath 时跳过', () => {
    expect(planNotifyIdentityRepair(scanInput({}, { env: {} }))).toBeNull();
    expect(planNotifyIdentityRepair(scanInput({}, { execPath: '   ' }))).toBeNull();
  });
});

describe('planNotifyIdentityRepair · 冲突与补建', () => {
  it('开始菜单没有任何快捷方式：补建用户级 StarUp.lnk（安装版指向 StarUp.exe）', () => {
    const plan = planNotifyIdentityRepair(scanInput({}));
    expect(plan).not.toBeNull();
    expect(plan!.disable).toEqual([]);
    expect(plan!.unmanaged).toEqual([]);
    expect(plan!.create).toMatchObject({
      lnkPath: USER_STARUP,
      target: EXE,
      args: '',
      workdir: path.win32.dirname(EXE),
      iconFile: ICON,
      aumid: STARUP_AUMID,
      description: 'StarUp',
    });
  });

  it('开发态补建：目标为 electron.exe，带 app 路径参数与 build 图标', () => {
    const plan = planNotifyIdentityRepair(scanInput({}, { isPackaged: false, execPath: DEV_EXE, appPath: APP_PATH }));
    expect(plan!.create).toMatchObject({ target: DEV_EXE, args: `"${APP_PATH}"`, workdir: APP_PATH, iconFile: ICON });
  });

  it('已存在带 AUMID 的 StarUp.lnk：通知身份正常，什么都不做', () => {
    expect(planNotifyIdentityRepair(scanInput({ [USER_STARUP]: lnkWithAumid() }))).toBeNull();
    expect(planNotifyIdentityRepair(scanInput({ [SYSTEM_STARUP]: lnkWithAumid() }))).toBeNull();
  });

  it('开始菜单里抢占 AUMID 的 Electron.lnk：用户级停用（disable），已有 StarUp.lnk 时不补建', () => {
    const plan = planNotifyIdentityRepair(
      scanInput({ [USER_STARUP]: lnkWithAumid(), [USER_ELECTRON]: lnkWithAumid(), [SYSTEM_STARUP]: lnkWithAumid() })
    );
    expect(plan).toEqual({ disable: [USER_ELECTRON], unmanaged: [], create: null });
  });

  it('只有冲突项、没有 StarUp 快捷方式：同时停用并补建', () => {
    const plan = planNotifyIdentityRepair(scanInput({ [USER_ELECTRON]: lnkWithAumid() }));
    expect(plan!.disable).toEqual([USER_ELECTRON]);
    expect(plan!.unmanaged).toEqual([]);
    expect(plan!.create?.lnkPath).toBe(USER_STARUP);
  });

  it('系统级开始菜单的冲突项只告警（unmanaged），不列入可停用列表', () => {
    const plan = planNotifyIdentityRepair(scanInput({ [SYSTEM_STARUP]: lnkWithAumid(), [SYSTEM_OTHER]: lnkWithAumid() }));
    expect(plan).toEqual({ disable: [], unmanaged: [SYSTEM_OTHER], create: null });
  });

  it('StarUp.lnk 存在但不含 AUMID：视为缺失，补建计划覆盖同名用户级路径', () => {
    const plan = planNotifyIdentityRepair(scanInput({ [USER_STARUP]: LNK_NO_AUMID, [SYSTEM_STARUP]: LNK_NO_AUMID }));
    expect(plan!.disable).toEqual([]);
    expect(plan!.create?.lnkPath).toBe(USER_STARUP);
  });

  it('别的快捷方式不含 AUMID 时忽略（不误伤用户自己的快捷方式）', () => {
    expect(planNotifyIdentityRepair(scanInput({ [USER_STARUP]: lnkWithAumid(), [USER_ELECTRON]: LNK_NO_AUMID }))).toBeNull();
  });

  it('大小写不同的 StarUp.lnk 也认作本应用快捷方式', () => {
    const lower = path.win32.join(USER_PROGRAMS, 'starup.lnk');
    expect(planNotifyIdentityRepair(scanInput({ [lower]: lnkWithAumid() }))).toBeNull();
  });

  it('只扫描 .lnk；列目录或读文件抛错时按无内容处理，不抛出', () => {
    const files: Record<string, Buffer | null> = { [USER_STARUP]: lnkWithAumid(), [path.win32.join(USER_PROGRAMS, 'readme.txt')]: lnkWithAumid() };
    const base = scanInput(files);
    expect(planNotifyIdentityRepair({ ...base, listShortcuts: () => { throw new Error('denied'); } })?.create?.lnkPath).toBe(USER_STARUP);
    expect(planNotifyIdentityRepair({ ...base, readFile: () => { throw new Error('denied'); } })?.create?.lnkPath).toBe(USER_STARUP);
    expect(planNotifyIdentityRepair(scanInput({ [path.win32.join(USER_PROGRAMS, 'readme.txt')]: lnkWithAumid() }))?.disable).toEqual([]);
  });
});

describe('快捷方式注册脚本', () => {
  const plan = {
    lnkPath: USER_STARUP,
    target: EXE,
    args: '',
    workdir: path.win32.dirname(EXE),
    iconFile: ICON,
    aumid: STARUP_AUMID,
    description: 'StarUp',
  };

  it('计划字段全部映射到脚本环境变量', () => {
    const env = buildShortcutScriptEnv(plan);
    expect(env).toEqual({
      STARUP_NOTIFY_LNK_PATH: USER_STARUP,
      STARUP_NOTIFY_TARGET: EXE,
      STARUP_NOTIFY_ARGS: '',
      STARUP_NOTIFY_WORKDIR: path.win32.dirname(EXE),
      STARUP_NOTIFY_ICON: ICON,
      STARUP_NOTIFY_AUMID: STARUP_AUMID,
      STARUP_NOTIFY_DESCRIPTION: 'StarUp',
    });
    expect(Object.keys(env).sort()).toEqual(Object.values(SHORTCUT_SCRIPT_ENV_KEYS).sort());
  });

  it('PowerShell 参数使用 -EncodedCommand（UTF-16LE base64），脚本从环境变量取参数', () => {
    const args = buildShortcutScriptArgs();
    expect(args.slice(0, 4)).toEqual(['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass']);
    expect(args[4]).toBe('-EncodedCommand');
    const decoded = Buffer.from(args[5], 'base64').toString('utf16le');
    expect(decoded).toBe(NOTIFY_SHORTCUT_POWERSHELL_SCRIPT);
    for (const key of Object.values(SHORTCUT_SCRIPT_ENV_KEYS)) expect(decoded).toContain(key);
  });

  it('脚本写快捷方式并以 PKEY_AppUserModel_ID 写入 AUMID，不把实际路径拼进脚本文本', () => {
    const script = NOTIFY_SHORTCUT_POWERSHELL_SCRIPT;
    expect(script).toContain('WScript.Shell');
    expect(script).toContain('9F4C2855-9F79-4B39-A8D0-E1D42DE1D5F3');
    expect(script).toContain('key.pid = 5u');
    expect(script).toContain('IPropertyStore');
    expect(script).toContain('$shortcut.Save()');
    expect(script).toContain('StarUpShortcutAumid]::Apply($lnkPath, $aumid)');
    expect(script).not.toContain(USER_STARUP);
    expect(script).not.toContain(EXE);
  });
});
