/**
 * 桌面端精简菜单模板。
 *
 * Windows / Linux 不再常驻原生菜单栏：顶部标题条只保留「文件」「帮助」两枚入口，
 * 点击后通过原生 Menu.popup 弹出下列模板；macOS 仍使用系统原生应用菜单，
 * 但同样收敛为「应用 / 编辑 / 窗口」三组，不再出现视图菜单。
 */
import type { MenuItemConstructorOptions } from 'electron';

export const DESKTOP_APP_NAME = 'StarUp';
export const DESKTOP_MENU_NAMES = ['file', 'help'] as const;
export type DesktopMenuName = (typeof DESKTOP_MENU_NAMES)[number];

export function isDesktopMenuName(value: unknown): value is DesktopMenuName {
  return typeof value === 'string' && (DESKTOP_MENU_NAMES as readonly string[]).includes(value);
}

export interface DesktopMenuActions {
  newChat: () => void;
  openSettings: () => void;
  checkUpdates: () => void;
  openDataDir: () => void;
  openLogsDir: () => void;
  showAbout: () => void;
}

export function buildFileMenuItems(
  actions: DesktopMenuActions,
  platform: NodeJS.Platform = process.platform
): MenuItemConstructorOptions[] {
  const items: MenuItemConstructorOptions[] = [
    { label: '新建对话', accelerator: 'CmdOrCtrl+N', click: () => actions.newChat() },
    { label: '设置…', accelerator: 'CmdOrCtrl+,', click: () => actions.openSettings() },
    { type: 'separator' },
    { label: '打开数据目录', click: () => actions.openDataDir() },
    { label: '打开日志目录', click: () => actions.openLogsDir() },
  ];
  if (platform !== 'darwin') {
    items.push({ type: 'separator' }, { role: 'quit', label: `退出 ${DESKTOP_APP_NAME}` });
  }
  return items;
}

export function buildHelpMenuItems(actions: DesktopMenuActions): MenuItemConstructorOptions[] {
  return [
    { label: '检查更新…', click: () => actions.checkUpdates() },
    { type: 'separator' },
    { label: `关于 ${DESKTOP_APP_NAME}`, click: () => actions.showAbout() },
  ];
}

export function buildEditMenuItems(): MenuItemConstructorOptions[] {
  return [
    { role: 'undo', label: '撤销' },
    { role: 'redo', label: '重做' },
    { type: 'separator' },
    { role: 'cut', label: '剪切' },
    { role: 'copy', label: '复制' },
    { role: 'paste', label: '粘贴' },
    { type: 'separator' },
    { role: 'selectAll', label: '全选' },
  ];
}

/** Windows / Linux 顶部标题条菜单按钮的原生弹出模板。 */
export function buildPopupMenuTemplate(
  name: DesktopMenuName,
  actions: DesktopMenuActions,
  platform: NodeJS.Platform = process.platform
): MenuItemConstructorOptions[] {
  if (name === 'help') return buildHelpMenuItems(actions);
  return buildFileMenuItems(actions, platform);
}

/** macOS 原生应用菜单：只保留应用、编辑、窗口。 */
export function buildMacMenuTemplate(actions: DesktopMenuActions): MenuItemConstructorOptions[] {
  const application: MenuItemConstructorOptions[] = [
    { label: `关于 ${DESKTOP_APP_NAME}`, click: () => actions.showAbout() },
    { label: '检查更新…', click: () => actions.checkUpdates() },
    { type: 'separator' },
    { label: '新建对话', accelerator: 'CmdOrCtrl+N', click: () => actions.newChat() },
    { label: '设置…', accelerator: 'CmdOrCtrl+,', click: () => actions.openSettings() },
    { type: 'separator' },
    { role: 'services', label: '服务' },
    { type: 'separator' },
    { role: 'hide', label: `隐藏 ${DESKTOP_APP_NAME}` },
    { role: 'hideOthers', label: '隐藏其他' },
    { role: 'unhide', label: '全部显示' },
    { type: 'separator' },
    { role: 'quit', label: `退出 ${DESKTOP_APP_NAME}` },
  ];
  return [
    { label: DESKTOP_APP_NAME, submenu: application },
    { label: '编辑', submenu: buildEditMenuItems() },
    {
      label: '窗口',
      submenu: [
        { role: 'minimize', label: '最小化' },
        { role: 'zoom', label: '缩放' },
        { type: 'separator' },
        { role: 'front', label: '前置全部窗口' },
      ],
    },
  ];
}
