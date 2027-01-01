/**
 * 桌面端自绘托盘菜单纯逻辑（不依赖 electron 运行时，可离线单测）。
 *
 * 约定：
 * - Windows 的托盘右键菜单用透明无边框窗口自绘；macOS 原生 NSMenu、Linux 原生 Tray.setContextMenu；
 * - 本文件只做「数据转换 / 键盘焦点导航 / 屏幕内定位」等纯计算，不触碰任何 Electron API；
 * - 定位结果必须始终落在工作区内（多屏负坐标同样成立），取整后再夹紧。
 */
import { buildTrayMenuTemplate, type TrayMenuAction } from './tray';

// ------------------------------------------------------------ 主题
export type TrayMenuTheme = 'light' | 'dark';

export interface TrayMenuThemeInput {
  /** 渲染层（界面设置）显式主题；未设置时回退系统主题。 */
  uiTheme?: TrayMenuTheme | string | null;
  /** 系统是否偏好深色（对应 nativeTheme.shouldUseDarkColors）。 */
  systemPrefersDark?: boolean;
}

/** 菜单主题：界面显式 light/dark 优先，否则跟随系统偏好。 */
export function resolveTrayMenuTheme(input: TrayMenuThemeInput): TrayMenuTheme {
  const ui = input && typeof input.uiTheme === 'string' ? input.uiTheme : '';
  if (ui === 'light' || ui === 'dark') return ui;
  return input && input.systemPrefersDark === true ? 'dark' : 'light';
}

// ------------------------------------------------------------ 渲染项
export type TrayMenuRenderEntry =
  | { type: 'separator' }
  | { type: 'item'; id: TrayMenuAction; label: string };

/** 把经典菜单模板（desktop/tray.ts）转成自绘菜单页面渲染用的扁平条目。 */
export function trayMenuRenderItems(): TrayMenuRenderEntry[] {
  return buildTrayMenuTemplate().map((entry) =>
    entry.type === 'separator'
      ? { type: 'separator' as const }
      : { type: 'item' as const, id: entry.id, label: entry.label }
  );
}

// ------------------------------------------------------------ 键盘焦点导航
export type TrayMenuEntryLike = { type: 'separator' } | { type: 'item'; id: string; label: string };

/** 可选中（非分隔线）条目的下标列表。 */
export function selectableMenuIndexes(entries: readonly TrayMenuEntryLike[]): number[] {
  const result: number[] = [];
  if (!Array.isArray(entries)) return result;
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    if (entry && entry.type === 'item') result.push(i);
  }
  return result;
}

/** 默认焦点：第一个可选中条目下标；没有可选中条目时返回 -1。 */
export function firstMenuFocus(entries: readonly TrayMenuEntryLike[]): number {
  const selectable = selectableMenuIndexes(entries);
  return selectable.length ? selectable[0] : -1;
}

/**
 * 移动键盘焦点：跳过分隔线并在可选中条目之间循环。
 * - current 不在可选中条目上（含 -1）时，按方向落到最近的可选中条目（无则回绕首/尾）；
 * - delta 为 0 时保持当前（不可选中则回到首个可选中条目）；
 * - 没有可选中条目时返回 -1。
 */
export function moveMenuFocus(
  current: number,
  delta: number,
  entries: readonly TrayMenuEntryLike[]
): number {
  const selectable = selectableMenuIndexes(entries);
  const count = selectable.length;
  if (!count) return -1;
  const step = Number.isFinite(delta) ? Math.trunc(delta) : 0;
  const wrap = (pos: number): number => ((pos % count) + count) % count;
  const position = Number.isFinite(current) ? Math.trunc(current) : -1;

  if (step === 0) {
    return selectable.indexOf(position) >= 0 ? position : selectable[0];
  }

  const currentPos = selectable.indexOf(position);
  if (currentPos >= 0) {
    return selectable[wrap(currentPos + step)];
  }

  if (step > 0) {
    let start = selectable.findIndex((index) => index > position);
    if (start < 0) start = 0;
    return selectable[wrap(start + step - 1)];
  }

  let start = -1;
  for (let i = 0; i < count; i += 1) {
    if (selectable[i] < position) start = i;
  }
  if (start < 0) start = count - 1;
  return selectable[wrap(start + step + 1)];
}

// ------------------------------------------------------------ 屏幕内定位
export interface TrayMenuPoint {
  x: number;
  y: number;
}

export interface TrayMenuSize {
  width: number;
  height: number;
}

export interface TrayMenuRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type TrayMenuPlacementPreference = 'above-right' | 'below-left';

export interface TrayMenuPlacementInput {
  /** 触发菜单的光标点（显示时记录）。 */
  anchor: TrayMenuPoint;
  /** 菜单尺寸（测量得到的宽高）。 */
  size: TrayMenuSize;
  /** 目标显示器工作区（可能为负坐标）。 */
  workArea: TrayMenuRect;
  /** 首选放置方向：above-right=右边缘对齐锚点且位于锚点上方；below-left=左上角对齐锚点向下。 */
  prefer?: TrayMenuPlacementPreference;
}

function finiteOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function clampNumber(value: number, min: number, max: number): number {
  if (max < min) return min;
  return value < min ? min : value > max ? max : value;
}

/**
 * 计算自绘菜单窗口在屏幕上的左上角坐标（整数）。
 * - above-right：菜单右边缘对齐锚点 x、底边对齐锚点 y；左侧/上方放不下时翻转到锚点右侧/下方；
 * - below-left：左上角对齐锚点；
 * - 最后统一夹紧进 workArea（菜单比工作区还大时贴工作区左上角）。
 */
export function computeTrayMenuPlacement(input: TrayMenuPlacementInput): TrayMenuPoint {
  const anchorX = Math.round(finiteOr(input?.anchor?.x, 0));
  const anchorY = Math.round(finiteOr(input?.anchor?.y, 0));
  const width = Math.max(0, Math.round(finiteOr(input?.size?.width, 0)));
  const height = Math.max(0, Math.round(finiteOr(input?.size?.height, 0)));
  const areaX = Math.round(finiteOr(input?.workArea?.x, 0));
  const areaY = Math.round(finiteOr(input?.workArea?.y, 0));
  const areaWidth = Math.max(0, Math.round(finiteOr(input?.workArea?.width, 0)));
  const areaHeight = Math.max(0, Math.round(finiteOr(input?.workArea?.height, 0)));
  const left = areaX;
  const top = areaY;
  const right = areaX + areaWidth;
  const bottom = areaY + areaHeight;
  const prefer: TrayMenuPlacementPreference = input?.prefer === 'below-left' ? 'below-left' : 'above-right';

  let x: number;
  let y: number;
  if (prefer === 'below-left') {
    x = anchorX;
    y = anchorY;
    if (x + width > right) x = right - width;
    if (y + height > bottom) y = bottom - height;
  } else {
    x = anchorX - width;
    y = anchorY - height;
    // 左侧放不下 → 翻到锚点右侧；仍放不下交由下方夹紧。
    if (x < left) x = anchorX;
    if (x + width > right) x = right - width;
    // 上方放不下 → 翻到锚点下方；仍放不下交由下方夹紧。
    if (y < top) y = anchorY;
    if (y + height > bottom) y = bottom - height;
  }

  x = clampNumber(Math.round(x), left, Math.max(left, right - width));
  y = clampNumber(Math.round(y), top, Math.max(top, bottom - height));
  return { x, y };
}

/** 测量结果尺寸夹紧（自绘窗口测量值异常时的兜底范围，像素）。 */
export const TRAY_MENU_MIN_SIZE = 120;
export const TRAY_MENU_MAX_SIZE = 800;

export function clampTrayMenuSize(size: Partial<TrayMenuSize> | null | undefined): TrayMenuSize {
  const rawWidth = Math.round(finiteOr(size?.width, TRAY_MENU_MIN_SIZE));
  const rawHeight = Math.round(finiteOr(size?.height, TRAY_MENU_MIN_SIZE));
  return {
    width: clampNumber(rawWidth, TRAY_MENU_MIN_SIZE, TRAY_MENU_MAX_SIZE),
    height: clampNumber(rawHeight, TRAY_MENU_MIN_SIZE, TRAY_MENU_MAX_SIZE),
  };
}

/** 自绘菜单可执行的 IPC 动作白名单。 */
export const TRAY_MENU_ACTIONS: readonly TrayMenuAction[] = Object.freeze([
  'show',
  'check-updates',
  'quit-stop-tasks',
  'quit',
] as TrayMenuAction[]);

export function isTrayMenuAction(value: unknown): value is TrayMenuAction {
  return typeof value === 'string' && (TRAY_MENU_ACTIONS as readonly string[]).includes(value);
}
