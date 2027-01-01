/**
 * 自绘托盘菜单纯逻辑单测（不启动 Electron，可离线运行）。
 */
import {
  TRAY_MENU_ACTIONS,
  clampTrayMenuSize,
  computeTrayMenuPlacement,
  firstMenuFocus,
  isTrayMenuAction,
  moveMenuFocus,
  resolveTrayMenuTheme,
  selectableMenuIndexes,
  trayMenuRenderItems,
  type TrayMenuRenderEntry,
} from '../trayMenu';

const fullHd = { x: 0, y: 0, width: 1920, height: 1040 };
const MENU_SIZE = { width: 220, height: 132 };
const sampleEntries: TrayMenuRenderEntry[] = [
  { type: 'item', id: 'show', label: '显示主窗口' },
  { type: 'item', id: 'check-updates', label: '检查更新…' },
  { type: 'separator' },
  { type: 'item', id: 'quit', label: '退出 StarUp' },
];

describe('resolveTrayMenuTheme', () => {
  it('界面显式主题优先于系统偏好', () => {
    expect(resolveTrayMenuTheme({ uiTheme: 'light', systemPrefersDark: true })).toBe('light');
    expect(resolveTrayMenuTheme({ uiTheme: 'dark', systemPrefersDark: false })).toBe('dark');
  });

  it('界面未设置时跟随系统偏好', () => {
    expect(resolveTrayMenuTheme({ systemPrefersDark: true })).toBe('dark');
    expect(resolveTrayMenuTheme({ systemPrefersDark: false })).toBe('light');
    expect(resolveTrayMenuTheme({ uiTheme: null, systemPrefersDark: true })).toBe('dark');
    expect(resolveTrayMenuTheme({ uiTheme: 'system', systemPrefersDark: true })).toBe('dark');
    expect(resolveTrayMenuTheme({})).toBe('light');
  });
});

describe('trayMenuRenderItems', () => {
  it('保持托盘模板顺序与分隔线位置', () => {
    const items = trayMenuRenderItems();
    expect(items).toEqual([
      { type: 'item', id: 'show', label: '显示主窗口' },
      { type: 'item', id: 'check-updates', label: '检查更新…' },
      { type: 'separator' },
      { type: 'item', id: 'quit-stop-tasks', label: '退出并停止全部任务' },
      { type: 'item', id: 'quit', label: '退出 StarUp' },
    ]);
  });

  it('每次返回新数组，外部修改不影响后续调用', () => {
    const first = trayMenuRenderItems();
    first.pop();
    expect(trayMenuRenderItems()).toHaveLength(5);
  });

  it('动作白名单只允许 show / check-updates / quit-stop-tasks / quit', () => {
    expect([...TRAY_MENU_ACTIONS]).toEqual(['show', 'check-updates', 'quit-stop-tasks', 'quit']);
    expect(isTrayMenuAction('show')).toBe(true);
    expect(isTrayMenuAction('quit')).toBe(true);
    expect(isTrayMenuAction('quit-stop-tasks')).toBe(true);
    expect(isTrayMenuAction('open-settings')).toBe(false);
    expect(isTrayMenuAction(null)).toBe(false);
  });
});

describe('菜单焦点导航', () => {
  it('selectableMenuIndexes 跳过分隔线', () => {
    expect(selectableMenuIndexes(sampleEntries)).toEqual([0, 1, 3]);
    expect(selectableMenuIndexes([{ type: 'separator' }])).toEqual([]);
    expect(selectableMenuIndexes([])).toEqual([]);
  });

  it('firstMenuFocus 返回第一个可选中条目，没有时返回 -1', () => {
    expect(firstMenuFocus(sampleEntries)).toBe(0);
    expect(firstMenuFocus([{ type: 'separator' }, { type: 'item', id: 'show', label: '显示主窗口' }])).toBe(1);
    expect(firstMenuFocus([{ type: 'separator' }])).toBe(-1);
  });

  it('下移跳过分隔线并循环', () => {
    expect(moveMenuFocus(0, 1, sampleEntries)).toBe(1);
    expect(moveMenuFocus(1, 1, sampleEntries)).toBe(3);
    expect(moveMenuFocus(3, 1, sampleEntries)).toBe(0);
  });

  it('上移跳过分隔线并循环', () => {
    expect(moveMenuFocus(3, -1, sampleEntries)).toBe(1);
    expect(moveMenuFocus(1, -1, sampleEntries)).toBe(0);
    expect(moveMenuFocus(0, -1, sampleEntries)).toBe(3);
  });

  it('跨多项移动与超大步长按模计算', () => {
    expect(moveMenuFocus(0, 2, sampleEntries)).toBe(3);
    expect(moveMenuFocus(0, 3, sampleEntries)).toBe(0);
    expect(moveMenuFocus(0, 7, sampleEntries)).toBe(1);
    expect(moveMenuFocus(3, -7, sampleEntries)).toBe(1);
  });

  it('当前焦点无效或不在可选中条目上时落到方向上最近的可选中条目', () => {
    expect(moveMenuFocus(-1, 1, sampleEntries)).toBe(0);
    expect(moveMenuFocus(-1, -1, sampleEntries)).toBe(3);
    expect(moveMenuFocus(2, 1, sampleEntries)).toBe(3); // 分隔线上向下 → 退出
    expect(moveMenuFocus(2, -1, sampleEntries)).toBe(1); // 分隔线上向上 → 检查更新
    expect(moveMenuFocus(99, 1, sampleEntries)).toBe(0); // 越界向下回绕到首个
    expect(moveMenuFocus(99, -1, sampleEntries)).toBe(3);
  });

  it('delta 为 0 保持有效焦点，无效焦点回到首个可选中条目', () => {
    expect(moveMenuFocus(1, 0, sampleEntries)).toBe(1);
    expect(moveMenuFocus(2, 0, sampleEntries)).toBe(0);
    expect(moveMenuFocus(-1, 0, sampleEntries)).toBe(0);
  });

  it('没有可选中条目时返回 -1', () => {
    expect(moveMenuFocus(0, 1, [{ type: 'separator' }])).toBe(-1);
    expect(firstMenuFocus([])).toBe(-1);
  });
});

describe('computeTrayMenuPlacement', () => {
  it('above-right：右边缘对齐锚点 x、底边对齐锚点 y', () => {
    expect(
      computeTrayMenuPlacement({
        anchor: { x: 1000, y: 1040 },
        size: MENU_SIZE,
        workArea: fullHd,
        prefer: 'above-right',
      })
    ).toEqual({ x: 780, y: 908 });
  });

  it('above-right：左侧放不下时翻到锚点右侧', () => {
    // 锚点贴近屏幕左边缘：anchor.x - width < 0 → 改为左边缘贴 anchor.x
    expect(
      computeTrayMenuPlacement({
        anchor: { x: 100, y: 500 },
        size: MENU_SIZE,
        workArea: fullHd,
        prefer: 'above-right',
      })
    ).toEqual({ x: 100, y: 368 });
  });

  it('above-right：上方放不下时翻到锚点下方', () => {
    expect(
      computeTrayMenuPlacement({
        anchor: { x: 1200, y: 60 },
        size: MENU_SIZE,
        workArea: fullHd,
        prefer: 'above-right',
      })
    ).toEqual({ x: 980, y: 60 });
  });

  it('above-right：左上角同时放不下时翻转后再夹紧进工作区', () => {
    expect(
      computeTrayMenuPlacement({
        anchor: { x: 50, y: 40 },
        size: MENU_SIZE,
        workArea: fullHd,
        prefer: 'above-right',
      })
    ).toEqual({ x: 50, y: 40 });
  });

  it('below-left：左上角对齐锚点，越界则夹回工作区', () => {
    expect(
      computeTrayMenuPlacement({
        anchor: { x: 300, y: 200 },
        size: MENU_SIZE,
        workArea: fullHd,
        prefer: 'below-left',
      })
    ).toEqual({ x: 300, y: 200 });

    // 贴近右下角：右/下越界后被夹紧
    expect(
      computeTrayMenuPlacement({
        anchor: { x: 1900, y: 1030 },
        size: MENU_SIZE,
        workArea: fullHd,
        prefer: 'below-left',
      })
    ).toEqual({ x: 1700, y: 908 });
  });

  it('默认方向为 above-right', () => {
    expect(
      computeTrayMenuPlacement({
        anchor: { x: 1000, y: 1040 },
        size: MENU_SIZE,
        workArea: fullHd,
      })
    ).toEqual({ x: 780, y: 908 });
  });

  it('负坐标副屏（主屏左侧/上方）同样成立', () => {
    const leftScreen = { x: -1920, y: 0, width: 1920, height: 1040 };
    expect(
      computeTrayMenuPlacement({
        anchor: { x: -100, y: 1040 },
        size: MENU_SIZE,
        workArea: leftScreen,
        prefer: 'above-right',
      })
    ).toEqual({ x: -320, y: 908 });

    // 贴近左侧副屏左边缘 → 翻转到锚点右侧
    expect(
      computeTrayMenuPlacement({
        anchor: { x: -1900, y: 900 },
        size: MENU_SIZE,
        workArea: leftScreen,
        prefer: 'above-right',
      })
    ).toEqual({ x: -1900, y: 768 });

    const topScreen = { x: 0, y: -1080, width: 1920, height: 1080 };
    expect(
      computeTrayMenuPlacement({
        anchor: { x: 800, y: -100 },
        size: MENU_SIZE,
        workArea: topScreen,
        prefer: 'above-right',
      })
    ).toEqual({ x: 580, y: -232 });
  });

  it('负坐标工作区越界时夹紧到工作区左上角', () => {
    const leftScreen = { x: -1920, y: 0, width: 1920, height: 1040 };
    expect(
      computeTrayMenuPlacement({
        anchor: { x: -2000, y: 10 },
        size: MENU_SIZE,
        workArea: leftScreen,
        prefer: 'below-left',
      })
    ).toEqual({ x: -1920, y: 10 });
  });

  it('菜单比工作区还大时贴工作区左上角（不出现负越界）', () => {
    const small = { x: 100, y: 50, width: 400, height: 300 };
    const big = { width: 800, height: 600 };
    expect(
      computeTrayMenuPlacement({ anchor: { x: 300, y: 250 }, size: big, workArea: small, prefer: 'above-right' })
    ).toEqual({ x: 100, y: 50 });
    expect(
      computeTrayMenuPlacement({ anchor: { x: 300, y: 250 }, size: big, workArea: small, prefer: 'below-left' })
    ).toEqual({ x: 100, y: 50 });
  });

  it('结果始终为整数且落在工作区内', () => {
    const area = { x: -1280, y: 40, width: 1280, height: 720 };
    const sizes = [
      { width: 220.4, height: 132.6 },
      { width: 199.5, height: 400.5 },
      { width: 1280, height: 720 },
    ];
    const anchors = [
      { x: -1279.6, y: 40.2 },
      { x: -1.4, y: 759.5 },
      { x: -640.5, y: 400.5 },
      { x: -2000, y: -500 },
    ];
    for (const prefer of ['above-right', 'below-left'] as const) {
      for (const size of sizes) {
        for (const anchor of anchors) {
          const point = computeTrayMenuPlacement({ anchor, size, workArea: area, prefer });
          expect(Number.isInteger(point.x)).toBe(true);
          expect(Number.isInteger(point.y)).toBe(true);
          expect(point.x).toBeGreaterThanOrEqual(area.x);
          expect(point.y).toBeGreaterThanOrEqual(area.y);
          const width = Math.round(size.width);
          const height = Math.round(size.height);
          if (width <= area.width) expect(point.x + width).toBeLessThanOrEqual(area.x + area.width);
          if (height <= area.height) expect(point.y + height).toBeLessThanOrEqual(area.y + area.height);
        }
      }
    }
  });

  it('坏输入不产生 NaN', () => {
    const point = computeTrayMenuPlacement({
      anchor: { x: Number.NaN, y: Number.POSITIVE_INFINITY },
      size: { width: Number.NaN, height: Number.NaN },
      workArea: fullHd,
    });
    expect(Number.isFinite(point.x)).toBe(true);
    expect(Number.isFinite(point.y)).toBe(true);
    expect(point).toEqual({ x: 0, y: 0 });
  });
});

describe('clampTrayMenuSize', () => {
  it('把测量尺寸夹在 120..800 之间并取整', () => {
    expect(clampTrayMenuSize({ width: 220, height: 132 })).toEqual({ width: 220, height: 132 });
    expect(clampTrayMenuSize({ width: 10, height: 50 })).toEqual({ width: 120, height: 120 });
    expect(clampTrayMenuSize({ width: 5000, height: 4000 })).toEqual({ width: 800, height: 800 });
    expect(clampTrayMenuSize({ width: 220.6, height: 131.4 })).toEqual({ width: 221, height: 131 });
    expect(clampTrayMenuSize(null)).toEqual({ width: 120, height: 120 });
    expect(clampTrayMenuSize({ width: Number.NaN, height: undefined })).toEqual({ width: 120, height: 120 });
  });
});
