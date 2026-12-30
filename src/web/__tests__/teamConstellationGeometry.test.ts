/**
 * 团队关系视图（TeamConstellation）连线几何测试：
 * 验证 clipLinkEndpoints / borderPointTowards 把总控与子代理之间的连线裁剪到两个圆角方块的可见边框上：
 * 端点落在边框、线段不进入方块内部、方向与角度和中心连线一致；覆盖宽屏/窄屏/密集布局与退化情况。
 * 被测模块在前端目录（web/src/components/task/teamConstellationModel.ts），按运行时 require 加载，不写顶层 import。
 */
interface Point {
  x: number;
  y: number;
}
interface LinkEndpoints {
  start: Point;
  end: Point;
}
interface LayoutLike {
  width: number;
  height: number;
  narrow: boolean;
  dense: boolean;
  controller: Point;
  controllerSize: number;
  nodeSize: number;
  nodes: Record<string, Point>;
  orbit: { cx: number; cy: number; rx: number; ry: number } | null;
}
interface ModelModule {
  CORNER_RADIUS_PX: number;
  computeLayout(widthPx: number, workers: Array<{ id: string }>): LayoutLike;
  borderPointTowards(center: Point, size: number, toward: Point, cornerRadius?: number): Point;
  clipLinkEndpoints(from: Point, to: Point, fromSize: number, toSize: number, cornerRadius?: number): LinkEndpoints;
}

const model = require('../../../web/src/components/task/teamConstellationModel') as ModelModule;
const { CORNER_RADIUS_PX, computeLayout, borderPointTowards, clipLinkEndpoints } = model;

/** 圆角方形的有符号距离：<0 内部、=0 边框上、>0 外部（尺寸与 CSS border-box 一致，四角等半径圆角）。 */
function roundedSquareSdf(point: Point, center: Point, size: number, radius: number = CORNER_RADIUS_PX): number {
  const half = size / 2;
  const r = Math.min(Math.max(radius, 0), half);
  const inner = Math.max(half - r, 0);
  const qx = Math.abs(point.x - center.x) - inner;
  const qy = Math.abs(point.y - center.y) - inner;
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
}

function expectOnBorder(point: Point, center: Point, size: number, radius: number = CORNER_RADIUS_PX): void {
  expect(Number.isFinite(point.x) && Number.isFinite(point.y)).toBe(true);
  expect(Math.abs(roundedSquareSdf(point, center, size, radius))).toBeLessThan(1e-6);
}

function expectOutside(point: Point, center: Point, size: number, radius: number = CORNER_RADIUS_PX): void {
  expect(roundedSquareSdf(point, center, size, radius)).toBeGreaterThanOrEqual(-1e-6);
}

/** 通用校验：端点贴边、方向与中心连线一致且不反转、线段内部采样点都在两个方块之外。 */
function expectLinkClipped(
  link: LinkEndpoints,
  from: Point,
  fromSize: number,
  to: Point,
  toSize: number,
  radius: number = CORNER_RADIUS_PX,
): void {
  expectOnBorder(link.start, from, fromSize, radius);
  expectOnBorder(link.end, to, toSize, radius);
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const dist = Math.hypot(dx, dy);
  const ux = dx / dist;
  const uy = dy / dist;
  const startAlong = (link.start.x - from.x) * ux + (link.start.y - from.y) * uy;
  const endAlong = (link.end.x - from.x) * ux + (link.end.y - from.y) * uy;
  expect(Math.abs((link.start.x - from.x) * uy - (link.start.y - from.y) * ux)).toBeLessThan(1e-6);
  expect(Math.abs((link.end.x - from.x) * uy - (link.end.y - from.y) * ux)).toBeLessThan(1e-6);
  expect(endAlong).toBeGreaterThan(startAlong + 1e-6);
  for (let i = 1; i < 40; i += 1) {
    const t = i / 40;
    const p = {
      x: link.start.x + (link.end.x - link.start.x) * t,
      y: link.start.y + (link.end.y - link.start.y) * t,
    };
    expectOutside(p, from, fromSize, radius);
    expectOutside(p, to, toSize, radius);
  }
}

function workers(count: number): Array<{ id: string }> {
  return Array.from({ length: count }, (_, index) => ({ id: `w${index + 1}` }));
}

describe('clipLinkEndpoints：水平 / 垂直 / 斜向基本求交', () => {
  test('水平连线裁剪到两侧直边（总控 68 → 子代理 48）', () => {
    const link = clipLinkEndpoints({ x: 300, y: 140 }, { x: 520, y: 140 }, 68, 48);
    expect(link.start.x).toBeCloseTo(334, 6);
    expect(link.start.y).toBeCloseTo(140, 6);
    expect(link.end.x).toBeCloseTo(496, 6);
    expect(link.end.y).toBeCloseTo(140, 6);
  });

  test('水平反向（子代理在总控左侧）与垂直方向', () => {
    const left = clipLinkEndpoints({ x: 300, y: 140 }, { x: 100, y: 140 }, 68, 48);
    expect(left.start.x).toBeCloseTo(266, 6);
    expect(left.end.x).toBeCloseTo(124, 6);
    const down = clipLinkEndpoints({ x: 200, y: 100 }, { x: 200, y: 320 }, 68, 48);
    expect(down.start.x).toBeCloseTo(200, 6);
    expect(down.start.y).toBeCloseTo(134, 6);
    expect(down.end.x).toBeCloseTo(200, 6);
    expect(down.end.y).toBeCloseTo(296, 6);
  });

  test('斜向连线（3-4-5）：端点落在圆角圆弧上，严格位于 AABB 边角之内', () => {
    const controller = { x: 200, y: 200 };
    const node = { x: 360, y: 320 };
    const link = clipLinkEndpoints(controller, node, 68, 48);
    expectLinkClipped(link, controller, 68, node, 48);
    const controllerInner = 68 / 2 - CORNER_RADIUS_PX;
    const nodeInner = 48 / 2 - CORNER_RADIUS_PX;
    // 命中圆角的标志：两个方向的偏移都超过 inner = half - radius
    expect(Math.abs(link.start.x - controller.x)).toBeGreaterThan(controllerInner);
    expect(Math.abs(link.start.y - controller.y)).toBeGreaterThan(controllerInner);
    expect(Math.abs(link.end.x - node.x)).toBeGreaterThan(nodeInner);
    expect(Math.abs(link.end.y - node.y)).toBeGreaterThan(nodeInner);
  });

  test('cornerRadius = 0 退化为 AABB 矩形求交', () => {
    const controller = { x: 200, y: 200 };
    const node = { x: 360, y: 320 };
    const link = clipLinkEndpoints(controller, node, 68, 48, 0);
    // 方向 (0.8, 0.6)：half 34 / 0.8 = 42.5 → 偏移 (34, 25.5)；子代理 half 24 → 偏移 (24, 18)
    expect(link.start.x).toBeCloseTo(234, 6);
    expect(link.start.y).toBeCloseTo(225.5, 6);
    expect(link.end.x).toBeCloseTo(336, 6);
    expect(link.end.y).toBeCloseTo(302, 6);
    expectLinkClipped(link, controller, 68, node, 48, 0);
  });
});

describe('clipLinkEndpoints：退化情况', () => {
  test('两中心重合：原样返回中心点，不产生 NaN', () => {
    const p = { x: 180, y: 120 };
    const link = clipLinkEndpoints(p, { x: 180, y: 120 }, 68, 48);
    expect(link.start).toEqual({ x: 180, y: 120 });
    expect(link.end).toEqual({ x: 180, y: 120 });
  });

  test('两方块重叠：两端点按比例收缩到同一点，不交叉、不反转', () => {
    const from = { x: 100, y: 100 };
    const to = { x: 120, y: 100 }; // 中心距 20 < 34 + 24，方块重叠
    const link = clipLinkEndpoints(from, to, 68, 48);
    expect(Number.isFinite(link.start.x) && Number.isFinite(link.start.y)).toBe(true);
    expect(link.start.x).toBeCloseTo(link.end.x, 9);
    expect(link.start.y).toBeCloseTo(link.end.y, 9);
    // 收缩点仍位于中心连线方向 from→to 之间
    expect(link.start.x).toBeGreaterThan(from.x);
    expect(link.start.x).toBeLessThan(to.x);
    expect(link.start.y).toBeCloseTo(100, 9);
  });

  test('极小中心距与非法尺寸：结果保持有限且不反转', () => {
    const tiny = clipLinkEndpoints({ x: 100, y: 100 }, { x: 100.000001, y: 100 }, 68, 48);
    expect(Number.isFinite(tiny.start.x) && Number.isFinite(tiny.end.x)).toBe(true);
    expect(Math.abs(tiny.end.x - tiny.start.x)).toBeLessThan(1e-3);

    const zeroSize = clipLinkEndpoints({ x: 100, y: 100 }, { x: 260, y: 100 }, 0, 48);
    expect(zeroSize.start).toEqual({ x: 100, y: 100 });
    expect(zeroSize.end.x).toBeCloseTo(236, 6);

    const badSize = clipLinkEndpoints({ x: 100, y: 100 }, { x: 260, y: 100 }, Number.NaN, Number.NaN);
    expect(Number.isFinite(badSize.start.x) && Number.isFinite(badSize.end.x)).toBe(true);
  });

  test('borderPointTowards 的零方向与非法尺寸回退到中心点', () => {
    expect(borderPointTowards({ x: 50, y: 60 }, 48, { x: 50, y: 60 })).toEqual({ x: 50, y: 60 });
    expect(borderPointTowards({ x: 50, y: 60 }, 0, { x: 90, y: 60 })).toEqual({ x: 50, y: 60 });
  });
});

describe('borderPointTowards：圆角方形边框求交', () => {
  test('默认圆角与 CSS 令牌 --radius-md(12px) 一致', () => {
    expect(CORNER_RADIUS_PX).toBe(12);
  });

  test('直边命中：水平 / 垂直方向距离恰为半边长', () => {
    expect(borderPointTowards({ x: 200, y: 150 }, 68, { x: 500, y: 150 })).toEqual({ x: 234, y: 150 });
    const up = borderPointTowards({ x: 200, y: 150 }, 48, { x: 200, y: 0 });
    expect(up.x).toBeCloseTo(200, 9);
    expect(up.y).toBeCloseTo(126, 9);
  });

  test('圆角命中：45° 方向沿圆弧求交，内收于 AABB 角点', () => {
    const center = { x: 0, y: 0 };
    const half = 34;
    const inner = half - CORNER_RADIUS_PX;
    // 45° 时判别式 dot² - (2·inner² - r²) = r²，故 t = inner·√2 + r
    const expectedOffset = (inner * Math.SQRT2 + CORNER_RADIUS_PX) / Math.SQRT2;
    const p = borderPointTowards(center, 68, { x: 1, y: 1 });
    expect(p.x).toBeCloseTo(expectedOffset, 9);
    expect(p.y).toBeCloseTo(expectedOffset, 9);
    expect(p.x).toBeLessThan(half - 1e-6);
    expect(Math.hypot(p.x - inner, p.y - inner)).toBeCloseTo(CORNER_RADIUS_PX, 9);
    expect(Math.abs(roundedSquareSdf(p, center, 68))).toBeLessThan(1e-9);
  });

  test('cornerRadius = 0 时退化为 AABB 矩形求交', () => {
    const p = borderPointTowards({ x: 0, y: 0 }, 68, { x: 3, y: 4 }, 0);
    // 主方向为 y（0.8）：命中 y = ±half = 34，x = 34 · 3/4 = 25.5
    expect(p.x).toBeCloseTo(25.5, 9);
    expect(p.y).toBeCloseTo(34, 9);
  });

  test('圆角半径不小于半边长时按圆形处理', () => {
    const center = { x: 100, y: 100 };
    const p = borderPointTowards(center, 20, { x: 103, y: 104 }, 100);
    expect(Math.hypot(p.x - center.x, p.y - center.y)).toBeCloseTo(10, 9);
    expect(Math.abs(roundedSquareSdf(p, center, 20, 100))).toBeLessThan(1e-9);
  });
});

describe('computeLayout + clipLinkEndpoints：真实布局下的连线端点', () => {
  test('宽屏 2 子代理（水平对称）：精确落在两侧方块边框上', () => {
    const layout = computeLayout(1100, workers(2));
    expect(layout.narrow).toBe(false);
    expect(layout.controller).toEqual({ x: 550, y: 223 });
    const right = layout.nodes.w1;
    const left = layout.nodes.w2;
    // 角度 π 的 sin 有 1e-16 级浮点误差，坐标用 toBeCloseTo 比较
    expect(right.x).toBeCloseTo(957, 9);
    expect(right.y).toBeCloseTo(223, 9);
    expect(left.x).toBeCloseTo(143, 9);
    expect(left.y).toBeCloseTo(223, 9);

    const linkRight = clipLinkEndpoints(layout.controller, right, layout.controllerSize, layout.nodeSize);
    expect(linkRight.start.x).toBeCloseTo(584, 9);
    expect(linkRight.start.y).toBeCloseTo(223, 9);
    expect(linkRight.end.x).toBeCloseTo(933, 9);
    expect(linkRight.end.y).toBeCloseTo(223, 9);
    const linkLeft = clipLinkEndpoints(layout.controller, left, layout.controllerSize, layout.nodeSize);
    expect(linkLeft.start.x).toBeCloseTo(516, 9);
    expect(linkLeft.start.y).toBeCloseTo(223, 9);
    expect(linkLeft.end.x).toBeCloseTo(167, 9);
    expect(linkLeft.end.y).toBeCloseTo(223, 9);
  });

  test('窄屏单列（360px、1 子代理）：垂直连线只保留两方块之间的线段', () => {
    const layout = computeLayout(360, workers(1));
    expect(layout.narrow).toBe(true);
    expect(layout.controller).toEqual({ x: 180, y: 70 });
    expect(layout.controllerSize).toBe(64);
    expect(layout.nodeSize).toBe(48);
    expect(layout.nodes.w1).toEqual({ x: 180, y: 196 });
    const link = clipLinkEndpoints(layout.controller, layout.nodes.w1, layout.controllerSize, layout.nodeSize);
    expect(link.start).toEqual({ x: 180, y: 102 });
    expect(link.end).toEqual({ x: 180, y: 172 });
  });

  test('无子代理：computeLayout 不产生节点，也不影响既有布局字段', () => {
    const layout = computeLayout(900, []);
    expect(layout.nodes).toEqual({});
    expect(layout.orbit).toBeNull();
  });

  const cases: Array<[string, number, number]> = [
    ['宽屏 1100 / 1 子代理', 1100, 1],
    ['宽屏 1100 / 2 子代理', 1100, 2],
    ['宽屏 1100 / 3 子代理', 1100, 3],
    ['宽屏 1100 / 4 子代理', 1100, 4],
    ['宽屏 1100 / 6 子代理', 1100, 6],
    ['宽屏 1100 / 8 子代理', 1100, 8],
    ['宽屏 1100 / 9 子代理（密集起点）', 1100, 9],
    ['宽屏 1100 / 14 子代理（密集）', 1100, 14],
    ['宽屏 760 / 3 子代理', 760, 3],
    ['宽屏 760 / 6 子代理', 760, 6],
    ['宽屏 760 / 10 子代理（密集）', 760, 10],
    ['窄屏 600 / 1 子代理（两列布局）', 600, 1],
    ['窄屏 600 / 3 子代理（两列布局）', 600, 3],
    ['窄屏 600 / 5 子代理（两列布局）', 600, 5],
    ['窄屏 430 / 3 子代理（两列布局）', 430, 3],
    ['窄屏 360 / 4 子代理（单列）', 360, 4],
    ['窄屏 360 / 6 子代理（单列）', 360, 6],
    ['窄屏 280 / 2 子代理（最小宽度）', 280, 2],
  ];

  test.each(cases)('%s：所有连线端点贴边、方向角与原中心连线一致、不穿入方块', (_label, widthPx, count) => {
    const layout = computeLayout(widthPx, workers(count));
    const ids = Object.keys(layout.nodes);
    expect(ids).toHaveLength(count);
    for (const id of ids) {
      const node = layout.nodes[id];
      const dx = node.x - layout.controller.x;
      const dy = node.y - layout.controller.y;
      const centerDistance = Math.hypot(dx, dy);
      const link = clipLinkEndpoints(layout.controller, node, layout.controllerSize, layout.nodeSize);
      // 端点贴边 + 线段采样不进入两个方块内部
      expectLinkClipped(link, layout.controller, layout.controllerSize, node, layout.nodeSize);
      // 光束位移（边框到边框）短于中心距，且方向角与中心连线一致（to_worker）
      const beamLength = Math.hypot(link.end.x - link.start.x, link.end.y - link.start.y);
      expect(beamLength).toBeGreaterThan(0);
      expect(beamLength).toBeLessThan(centerDistance);
      expect(Math.atan2(link.end.y - link.start.y, link.end.x - link.start.x)).toBeCloseTo(Math.atan2(dy, dx), 9);
      // to_controller 反向光束与原中心连线相差 π
      const reverseAngle = Math.atan2(link.start.y - link.end.y, link.start.x - link.end.x);
      const centerAngle = Math.atan2(dy, dx);
      const diff = Math.abs(reverseAngle - centerAngle) % (Math.PI * 2);
      expect(Math.min(diff, Math.PI * 2 - diff)).toBeCloseTo(Math.PI, 9);
    }
  });
});
