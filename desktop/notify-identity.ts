/**
 * 桌面通知身份（Windows 应用名称与图标）纯逻辑（不依赖 electron 运行时，可离线单测）。
 *
 * 背景：Windows toast 顶栏的应用名称与图标不来自 Notification 构造参数，而来自开始菜单里
 * 「AppUserModelID 相同」的快捷方式（Electron 文档 tutorial/notifications 的 Windows 一节）。
 * NSIS 安装版由 electron-builder 创建带 AUMID 的 StarUp.lnk；但下面两种情况会让通知身份出错：
 * - 开发态（electron .）或未安装的绿色版没有任何带 AUMID 的快捷方式 → Windows 回退到进程 exe 的元数据；
 * - 开始菜单里存在别的快捷方式（例如指向 dev electron.exe 的 Electron.lnk）也声明了同一个 AUMID
 *   → Windows 把该 AUMID 解析成它，通知顶栏显示成 Electron 并使用 Electron 图标。
 *
 * 本模块只做决定：扫描结果 → 需要停用哪些冲突快捷方式、是否需要补建 StarUp 快捷方式，
 * 并生成一次性 PowerShell 注册脚本与参数。真正的文件操作与进程调用在 main.ts（best-effort）。
 */
import * as path from 'path';

/** 与 main.ts 里 `app.setAppUserModelId` 和 electron-builder `appId` 保持同一取值。 */
export const STARUP_AUMID = 'com.starup.desktop';
export const STARUP_SHORTCUT_NAME = 'StarUp.lnk';
export const DISABLED_SHORTCUT_SUFFIX = '.disabled';

/** 启动参数（PowerShell 脚本与 Electron 补丁共用，避免外部输入直接拼进脚本）。 */
export const SHORTCUT_SCRIPT_ENV_KEYS = Object.freeze({
  lnkPath: 'STARUP_NOTIFY_LNK_PATH',
  target: 'STARUP_NOTIFY_TARGET',
  args: 'STARUP_NOTIFY_ARGS',
  workdir: 'STARUP_NOTIFY_WORKDIR',
  iconFile: 'STARUP_NOTIFY_ICON',
  aumid: 'STARUP_NOTIFY_AUMID',
  description: 'STARUP_NOTIFY_DESCRIPTION',
});

/** 创建开始菜单快捷方式所需的全部字段。 */
export interface NotifyShortcutPlan {
  lnkPath: string;
  target: string;
  /** 传给目标程序的命令行参数（打包版为空串；开发态为带引号的 app 路径）。 */
  args: string;
  workdir: string;
  /** .ico/.exe 路径（PowerShell 会拼成 `icon,0`）。 */
  iconFile: string;
  aumid: string;
  description: string;
}

/** 扫描开始菜单后要执行的动作。 */
export interface NotifyIdentityPlan {
  /** 用户级开始菜单里声明了本应用 AUMID、但文件名不是 StarUp 的快捷方式：重命名为 .disabled（可逆）。 */
  disable: string[];
  /** 系统级开始菜单里的同类冲突：通常没有写权限，只告警不处理。 */
  unmanaged: string[];
  /** 没有任何带 AUMID 的 StarUp 快捷方式时，需要补建的用户级 StarUp.lnk。 */
  create: NotifyShortcutPlan | null;
}

export interface NotifyIdentityScanInput {
  platform: string;
  /** E2E / 临时数据目录运行时跳过，不碰真实开始菜单。 */
  isE2E: boolean;
  isPackaged: boolean;
  execPath: string;
  appPath: string;
  /** StarUp 的图标文件（.ico 优先）；缺省时用目标 exe 自身图标。 */
  iconFile?: string;
  env: Record<string, string | undefined>;
  /** 递归列出目录下所有 .lnk 的绝对路径；目录不存在时返回空数组。 */
  listShortcuts: (dir: string) => string[];
  readFile: (file: string) => Buffer | null;
}

/** 用户级与系统级开始菜单「程序」目录（按优先级，用户级在前）。 */
export function startMenuProgramsDirs(env: Record<string, string | undefined> | null | undefined): string[] {
  const dirs: string[] = [];
  const appData = env && typeof env.APPDATA === 'string' ? env.APPDATA.trim() : '';
  const programData = env && typeof env.ProgramData === 'string' ? env.ProgramData.trim() : '';
  if (appData) dirs.push(path.win32.join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs'));
  if (programData) dirs.push(path.win32.join(programData, 'Microsoft', 'Windows', 'Start Menu', 'Programs'));
  return dirs;
}

/** .lnk 内容是否包含指定 AUMID（属性存储里的字符串是 UTF-16LE，任意字节偏移都算）。 */
export function shortcutContainsAumid(content: Buffer | null | undefined, aumid: string = STARUP_AUMID): boolean {
  if (!content || content.length === 0 || !aumid) return false;
  try {
    return content.indexOf(Buffer.from(aumid, 'utf16le')) >= 0;
  } catch {
    return false;
  }
}

/** Windows 命令行参数加引号；含双引号或为空时返回 null（不生成非法参数）。 */
export function quoteWindowsArgument(value: string): string | null {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  if (!trimmed || trimmed.includes('"')) return null;
  return `"${trimmed}"`;
}

export interface NotifyShortcutPlanInput {
  lnkPath: string;
  isPackaged: boolean;
  execPath: string;
  appPath: string;
  iconFile?: string;
}

/** 生成用户级 StarUp.lnk 的创建计划；参数不合法时返回 null。 */
export function buildNotifyShortcutPlan(input: NotifyShortcutPlanInput): NotifyShortcutPlan | null {
  const lnkPath = typeof input?.lnkPath === 'string' ? input.lnkPath.trim() : '';
  const execPath = typeof input?.execPath === 'string' ? input.execPath.trim() : '';
  if (!lnkPath || !execPath) return null;
  const isPackaged = input.isPackaged === true;
  let args = '';
  let workdir = path.win32.dirname(execPath);
  if (!isPackaged) {
    // 开发态：快捷方式指向 electron.exe，并把仓库根目录作为 app 参数，双击就能以开发态启动。
    const appPath = typeof input.appPath === 'string' ? input.appPath.trim() : '';
    const quoted = quoteWindowsArgument(appPath);
    if (!quoted) return null;
    args = quoted;
    workdir = appPath;
  }
  const iconCandidate = typeof input.iconFile === 'string' ? input.iconFile.trim() : '';
  return {
    lnkPath,
    target: execPath,
    args,
    workdir,
    iconFile: iconCandidate || execPath,
    aumid: STARUP_AUMID,
    description: 'StarUp',
  };
}

/**
 * 扫描开始菜单，决定是否需要停用冲突快捷方式 / 补建 StarUp.lnk。
 * 非 Windows、E2E、缺少开始菜单目录或没有任何动作时返回 null。
 */
export function planNotifyIdentityRepair(input: NotifyIdentityScanInput | null | undefined): NotifyIdentityPlan | null {
  if (!input || input.platform !== 'win32' || input.isE2E === true) return null;
  const execPath = typeof input.execPath === 'string' ? input.execPath.trim() : '';
  if (!execPath) return null;
  const dirs = startMenuProgramsDirs(input.env);
  if (dirs.length === 0) return null;
  const [userProgramsDir, ...systemProgramsDirs] = dirs;

  const disable: string[] = [];
  const unmanaged: string[] = [];
  let hasStarUpShortcut = false;
  const targetName = STARUP_SHORTCUT_NAME.toLowerCase();

  const inspect = (dir: string, isUserDir: boolean): void => {
    let files: string[] = [];
    try {
      const listed = input.listShortcuts(dir);
      if (Array.isArray(listed)) files = listed;
    } catch {
      files = [];
    }
    for (const file of files) {
      if (typeof file !== 'string' || !/\.lnk$/i.test(file)) continue;
      let content: Buffer | null = null;
      try {
        content = input.readFile(file);
      } catch {
        content = null;
      }
      if (!shortcutContainsAumid(content)) continue;
      const baseName = path.win32.basename(file).toLowerCase();
      if (baseName === targetName) {
        hasStarUpShortcut = true;
        continue;
      }
      // 别的文件名却声明了本应用 AUMID：Windows 可能把通知归到它名下（如 Electron.lnk）。
      if (isUserDir) disable.push(file);
      else unmanaged.push(file);
    }
  };

  inspect(userProgramsDir, true);
  for (const dir of systemProgramsDirs) inspect(dir, false);

  const create = hasStarUpShortcut
    ? null
    : buildNotifyShortcutPlan({
        lnkPath: path.win32.join(userProgramsDir, STARUP_SHORTCUT_NAME),
        isPackaged: input.isPackaged === true,
        execPath,
        appPath: input.appPath,
        iconFile: input.iconFile,
      });

  if (disable.length === 0 && unmanaged.length === 0 && !create) return null;
  return { disable, unmanaged, create };
}

/** 把创建计划转成脚本读取的环境变量（值不拼进脚本文本，避免转义/注入问题）。 */
export function buildShortcutScriptEnv(plan: NotifyShortcutPlan): Record<string, string> {
  return {
    [SHORTCUT_SCRIPT_ENV_KEYS.lnkPath]: plan.lnkPath,
    [SHORTCUT_SCRIPT_ENV_KEYS.target]: plan.target,
    [SHORTCUT_SCRIPT_ENV_KEYS.args]: plan.args,
    [SHORTCUT_SCRIPT_ENV_KEYS.workdir]: plan.workdir,
    [SHORTCUT_SCRIPT_ENV_KEYS.iconFile]: plan.iconFile,
    [SHORTCUT_SCRIPT_ENV_KEYS.aumid]: plan.aumid,
    [SHORTCUT_SCRIPT_ENV_KEYS.description]: plan.description,
  };
}

/**
 * 一次性 PowerShell 脚本（由 main.ts 用 `-EncodedCommand` 调起）：
 * 1) 用 WScript.Shell 写入快捷方式（目标、参数、工作目录、图标、描述）；
 * 2) 用内嵌 C# 的 IPropertyStore 给快捷方式写 System.AppUserModel.ID（PKEY {9F4C2855-…}, pid 5），
 *    这是 WScript.Shell 本身不暴露的属性，也是 Windows 解析 toast 应用身份的键。
 * 参数全部从环境变量读取，不含任何外部拼接文本。
 */
export const NOTIFY_SHORTCUT_POWERSHELL_SCRIPT = `
$ErrorActionPreference = 'Stop'
$lnkPath = $env:STARUP_NOTIFY_LNK_PATH
$target = $env:STARUP_NOTIFY_TARGET
$aumid = $env:STARUP_NOTIFY_AUMID
if (-not $lnkPath -or -not $target -or -not $aumid) { throw 'StarUp notify shortcut: missing parameters' }
$dir = Split-Path -Parent $lnkPath
if ($dir -and -not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
$shell = New-Object -ComObject WScript.Shell
$shortcut = $shell.CreateShortcut($lnkPath)
$shortcut.TargetPath = $target
$shortcut.Arguments = [string]$env:STARUP_NOTIFY_ARGS
$shortcut.WorkingDirectory = [string]$env:STARUP_NOTIFY_WORKDIR
$shortcut.Description = [string]$env:STARUP_NOTIFY_DESCRIPTION
if ($env:STARUP_NOTIFY_ICON) { $shortcut.IconLocation = ($env:STARUP_NOTIFY_ICON + ',0') }
$shortcut.WindowStyle = 1
$shortcut.Save()
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

public static class StarUpShortcutAumid
{
  [StructLayout(LayoutKind.Sequential)]
  private struct PROPERTYKEY { public Guid fmtid; public uint pid; }

  [StructLayout(LayoutKind.Sequential)]
  private struct PROPVARIANT { public ushort vt; public ushort r1; public ushort r2; public ushort r3; public IntPtr p; public IntPtr p2; }

  [ComImport, InterfaceType(ComInterfaceType.InterfaceIsIUnknown), Guid("886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99")]
  private interface IPropertyStore
  {
    [PreserveSig] int GetCount(out uint cProps);
    [PreserveSig] int GetAt(uint iProp, out PROPERTYKEY pkey);
    [PreserveSig] int GetValue(ref PROPERTYKEY key, out PROPVARIANT pv);
    [PreserveSig] int SetValue(ref PROPERTYKEY key, ref PROPVARIANT pv);
    [PreserveSig] int Commit();
  }

  [DllImport("shell32.dll", CharSet = CharSet.Unicode, PreserveSig = false)]
  private static extern void SHGetPropertyStoreFromParsingName(string pszPath, IntPtr pbc, uint flags, ref Guid riid, [MarshalAs(UnmanagedType.Interface)] out IPropertyStore store);

  public static void Apply(string lnkPath, string aumid)
  {
    Guid iid = new Guid("886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99");
    IPropertyStore store;
    SHGetPropertyStoreFromParsingName(lnkPath, IntPtr.Zero, 2u, ref iid, out store);
    if (store == null) throw new InvalidOperationException("IPropertyStore unavailable");
    try
    {
      PROPERTYKEY key = new PROPERTYKEY();
      key.fmtid = new Guid("9F4C2855-9F79-4B39-A8D0-E1D42DE1D5F3");
      key.pid = 5u;
      PROPVARIANT pv = new PROPVARIANT();
      pv.vt = 31;
      pv.p = Marshal.StringToCoTaskMemUni(aumid);
      try
      {
        int hr = store.SetValue(ref key, ref pv);
        if (hr != 0) Marshal.ThrowExceptionForHR(hr);
        hr = store.Commit();
        if (hr != 0) Marshal.ThrowExceptionForHR(hr);
      }
      finally
      {
        Marshal.FreeCoTaskMem(pv.p);
      }
    }
    finally
    {
      Marshal.ReleaseComObject(store);
    }
  }
}
'@
[StarUpShortcutAumid]::Apply($lnkPath, $aumid)
`;

/** 生成 powershell.exe 的参数列表（-EncodedCommand 为 UTF-16LE base64，避免引号转义问题）。 */
export function buildShortcutScriptArgs(script: string = NOTIFY_SHORTCUT_POWERSHELL_SCRIPT): string[] {
  return [
    '-NoProfile',
    '-NonInteractive',
    '-ExecutionPolicy',
    'Bypass',
    '-EncodedCommand',
    Buffer.from(script, 'utf16le').toString('base64'),
  ];
}
