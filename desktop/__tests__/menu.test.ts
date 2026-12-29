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
  it('只接受 application / edit 两个菜单名', () => {
    expect(DESKTOP_MENU_NAMES).toEqual(['application', 'edit']);
    expect(isDesktopMenuName('application')).toBe(true);
    expect(isDesktopMenuName('edit')).toBe(true);
    expect(isDesktopMenuName('view')).toBe(false);
    expect(isDesktopMenuName(null)).toBe(false);
    expect(isDesktopMenuName({})).toBe(false);
  });

  it('Windows 应用菜单收敛为常用动作，不再出现文件/视图/帮助', () => {
    const { actions, calls } = makeActions();
    const items = buildPopupMenuTemplate('application', actions, 'win32');
    const labels = items.map((item) => (item.type === 'separator' ? '---' : item.label));
    expect(labels).toEqual([
      '新建对话',
      '设置…',
      '---',
      '检查更新…',
      '打开数据目录',
      '打开日志目录',
      '---',
      '关于 StarUp',
      '---',
      '退出 StarUp',
    ]);
    expect(items.some((item) => item.role === 'quit')).toBe(true);
    expect(labels).not.toEqual(expect.arrayContaining(['文件']));
    expect(labels).not.toEqual(expect.arrayContaining(['视图']));
    expect(labels).not.toEqual(expect.arrayContaining(['帮助']));

    const byLabel = (label: string) => items.find((item) => item.label === label)!;
    byLabel('新建对话').click?.({} as never, undefined, {} as never);
    byLabel('设置…').click?.({} as never, undefined, {} as never);
    byLabel('检查更新…').click?.({} as never, undefined, {} as never);
    byLabel('打开数据目录').click?.({} as never, undefined, {} as never);
    byLabel('打开日志目录').click?.({} as never, undefined, {} as never);
    byLabel('关于 StarUp').click?.({} as never, undefined, {} as never);
    expect(calls).toEqual(['newChat', 'openSettings', 'checkUpdates', 'openDataDir', 'openLogsDir', 'showAbout']);
  });

  it('编辑菜单保留标准编辑 roles', () => {
    const { actions } = makeActions();
    const items = buildPopupMenuTemplate('edit', actions, 'win32');
    const roles = items.filter((item) => item.role).map((item) => item.role);
    expect(roles).toEqual(['undo', 'redo', 'cut', 'copy', 'paste', 'selectAll']);
  });

  it('macOS 原生菜单只保留应用/编辑/窗口三组', () => {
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
