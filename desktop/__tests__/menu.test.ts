import {
  DESKTOP_MENU_NAMES,
  buildMacMenuTemplate,
  buildPopupMenuTemplate,
  isDesktopMenuName,
  type DesktopMenuActions,
} from '../menu';

function makeActions() {
  const calls: string[] = [];
  const actions: DesktopMenuActions = {
    newChat: () => calls.push('newChat'),
    openSettings: () => calls.push('openSettings'),
    checkUpdates: () => calls.push('checkUpdates'),
    openDataDir: () => calls.push('openDataDir'),
    openLogsDir: () => calls.push('openLogsDir'),
    showAbout: () => calls.push('showAbout'),
  };
  return { actions, calls };
}

describe('desktop menu templates', () => {
  it('只接受 file / help 两个菜单名', () => {
    expect(DESKTOP_MENU_NAMES).toEqual(['file', 'help']);
    expect(isDesktopMenuName('file')).toBe(true);
    expect(isDesktopMenuName('help')).toBe(true);
    expect(isDesktopMenuName('application')).toBe(false);
    expect(isDesktopMenuName('edit')).toBe(false);
    expect(isDesktopMenuName('view')).toBe(false);
    expect(isDesktopMenuName(null)).toBe(false);
    expect(isDesktopMenuName({})).toBe(false);
  });

  it('Windows 文件菜单放新建/设置/打开目录/退出', () => {
    const { actions, calls } = makeActions();
    const items = buildPopupMenuTemplate('file', actions, 'win32');
    const labels = items.map((item) => (item.type === 'separator' ? '---' : item.label));
    expect(labels).toEqual([
      '新建对话',
      '设置…',
      '---',
      '打开数据目录',
      '打开日志目录',
      '---',
      '退出 StarUp',
    ]);
    expect(items[0].accelerator).toBe('CmdOrCtrl+N');
    expect(items[1].accelerator).toBe('CmdOrCtrl+,');
    expect(items.some((item) => item.role === 'quit')).toBe(true);

    const byLabel = (label: string) => items.find((item) => item.label === label)!;
    byLabel('新建对话').click?.({} as never, undefined, {} as never);
    byLabel('设置…').click?.({} as never, undefined, {} as never);
    byLabel('打开数据目录').click?.({} as never, undefined, {} as never);
    byLabel('打开日志目录').click?.({} as never, undefined, {} as never);
    expect(calls).toEqual(['newChat', 'openSettings', 'openDataDir', 'openLogsDir']);
  });

  it('Windows 帮助菜单放检查更新与关于', () => {
    const { actions, calls } = makeActions();
    const items = buildPopupMenuTemplate('help', actions, 'win32');
    const labels = items.map((item) => (item.type === 'separator' ? '---' : item.label));
    expect(labels).toEqual(['检查更新…', '---', '关于 StarUp']);

    const byLabel = (label: string) => items.find((item) => item.label === label)!;
    byLabel('检查更新…').click?.({} as never, undefined, {} as never);
    byLabel('关于 StarUp').click?.({} as never, undefined, {} as never);
    expect(calls).toEqual(['checkUpdates', 'showAbout']);
  });

  it('macOS 原生菜单保留应用/编辑/窗口三组', () => {
    const { actions } = makeActions();
    const template = buildMacMenuTemplate(actions);
    expect(template.map((item) => item.label)).toEqual(['StarUp', '编辑', '窗口']);
    const appItems = template[0].submenu as Array<{ label?: string; role?: string }>;
    const appLabels = appItems.map((item) => item.label);
    expect(appLabels).toEqual(
      expect.arrayContaining(['关于 StarUp', '检查更新…', '新建对话', '设置…', '退出 StarUp'])
    );
    expect(appLabels).not.toEqual(expect.arrayContaining(['文件', '视图', '帮助']));
  });
});
