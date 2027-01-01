import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { Crosshair, Loader2, MousePointer2, RotateCcw, X } from 'lucide-react';
import type { CodeGraphData, CodeGraphNode } from '../../types';
import { Button } from '../ui';
import { cx } from '../../lib/cx';
import { fmtInt, fmtScore, langClass, languageLabel } from './format';

const COMPACT_W = 640;
const ROOT_GROUP = '· 根目录';

/** 宽屏 16:10 左右，窄屏用竖向舞台；SVG viewBox 与真实像素一一对应，字号不随缩放变形。 */
function computeHeight(width: number): number {
  if (width < COMPACT_W) return 470;
  return Math.round(Math.max(380, Math.min(580, width * 0.52)));
}

interface Positioned {
  node: CodeGraphNode;
  x: number;
  y: number;
  r: number;
  rank: number;
  g: number;
}

interface GroupLabel {
  key: string;
  x: number;
  y: number;
}

interface GraphLayout {
  nodes: Positioned[];
  labels: GroupLabel[];
  width: number;
  height: number;
}

function hash01(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return ((h >>> 0) % 10000) / 10000;
}

function cleanDir(n: CodeGraphNode): string {
  return (n.dir || '').replace(/\\/g, '/').replace(/^\.?\/+/, '').replace(/\/+$/, '');
}

function topDir(n: CodeGraphNode): string {
  const raw = cleanDir(n);
  if (!raw || raw === '.') {
    const parts = n.path.replace(/\\/g, '/').split('/');
    return parts.length > 1 ? parts[0] : ROOT_GROUP;
  }
  return raw.split('/')[0] || ROOT_GROUP;
}

function secondDir(n: CodeGraphNode): string {
  const raw = cleanDir(n);
  const segs = raw && raw !== '.' ? raw.split('/') : n.path.replace(/\\/g, '/').split('/').slice(0, -1);
  if (segs.length >= 2) return `${segs[0]}/${segs[1]}`;
  if (segs.length === 1) return segs[0];
  return ROOT_GROUP;
}

function groupKeyLabel(key: string): string {
  return key === ROOT_GROUP ? '根目录' : key;
}

function truncateLabel(text: string, max: number): string {
  const raw = text || '';
  if (raw.length <= max) return raw;
  return `${raw.slice(0, Math.max(1, max - 1))}…`;
}

interface LabelPlacement {
  text: string;
  dx: number;
  dy: number;
  anchor: 'middle' | 'start' | 'end';
}

interface LabelRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

function nodeLabelText(node: CodeGraphNode, compact: boolean): string {
  return truncateLabel(node.label || node.path.split('/').pop() || node.path, compact ? 16 : 22);
}

/** 估算等宽标签的视觉宽度（含中文回退），用于默认标签贪心避让。 */
function estimateLabelWidth(text: string, fontSize = 10.2): number {
  let w = 0;
  for (const ch of text) {
    w += /[\u2E80-\u9FFF\uFF00-\uFFEF]/.test(ch) ? fontSize : fontSize * 0.6;
  }
  return w;
}

function rectsOverlap(a: LabelRect, b: LabelRect, gap = 0): boolean {
  return (
    a.x < b.x + b.w + gap &&
    a.x + a.w + gap > b.x &&
    a.y < b.y + b.h + gap &&
    a.y + a.h + gap > b.y
  );
}

/**
 * 确定性布局：按顶层目录聚类成「星群」，簇内用椭圆向日葵散点，再做少量斥力 / 簇心回弹迭代，
 * 最后等比适配到舞台。80 个节点约 46 次 O(n²) 迭代，耗时在数毫秒量级，结果与窗口历史无关。
 */
function computeLayout(data: CodeGraphData, width: number, height: number): GraphLayout {
  const nodes = data.nodes;
  if (!nodes.length) return { nodes: [], labels: [], width, height };
  const compact = width < COMPACT_W;

  const build = (keyOf: (n: CodeGraphNode) => string): Map<string, CodeGraphNode[]> => {
    const m = new Map<string, CodeGraphNode[]>();
    for (const n of nodes) {
      const k = keyOf(n);
      const arr = m.get(k);
      if (arr) arr.push(n);
      else m.set(k, [n]);
    }
    return m;
  };

  // 只有顶层一个目录时（如所有文件都在 src 下），下钻到二级目录再分簇，避免全部堆成一团。
  let grouped = build(topDir);
  if (grouped.size < 2) {
    const refined = build(secondDir);
    if (refined.size > grouped.size) grouped = refined;
  }
  const groupEntries = [...grouped.entries()].sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]));
  const G = groupEntries.length;
  const cx = width / 2;
  const cy = height / 2;

  // 聚类中心：两簇时左右并排（宽屏横向空间远多于纵向）；三簇及以上按 sqrt(节点数)
  // 权重均匀铺在椭圆环上，最大的簇在正上方。
  const centers: { x: number; y: number }[] = [];
  const wideRx = width * 0.232;
  if (G === 1) {
    centers.push({ x: cx, y: cy });
  } else if (G === 2) {
    centers.push({ x: cx - wideRx, y: cy });
    centers.push({ x: cx + wideRx, y: cy });
  } else {
    const rx = width * (compact ? 0.27 : 0.31);
    const ry = height * (compact ? 0.32 : 0.29);
    const weights = groupEntries.map(([, list]) => Math.sqrt(list.length));
    const total = weights.reduce((a, b) => a + b, 0) || 1;
    let cursor = -Math.PI / 2 - ((Math.PI * 2 * weights[0]) / total) / 2;
    for (let g = 0; g < G; g++) {
      const sector = (Math.PI * 2 * weights[g]) / total;
      const angle = cursor + sector / 2;
      centers.push({ x: cx + Math.cos(angle) * rx, y: cy + Math.sin(angle) * ry });
      cursor += sector;
    }
  }

  let maxScore = -Infinity;
  let minScore = Infinity;
  for (const n of nodes) {
    const s = Number.isFinite(n.score) ? n.score : 0;
    if (s > maxScore) maxScore = s;
    if (s < minScore) minScore = s;
  }
  const degreeOf = (n: CodeGraphNode) => Math.max(0, n.imports || 0) + Math.max(0, n.importedBy || 0);
  let maxDeg = 1;
  for (const n of nodes) maxDeg = Math.max(maxDeg, degreeOf(n));
  const scoreNorm = (s: number) => {
    if (!(maxScore > minScore)) return 0.5;
    return Math.min(1, Math.max(0, (s - minScore) / (maxScore - minScore)));
  };

  // 仅用于决定默认展示哪些标签：按得分 / 度数排序取前若干名。
  const rankOrder = [...nodes].sort(
    (a, b) => b.score - a.score || degreeOf(b) - degreeOf(a) || a.path.localeCompare(b.path),
  );
  const rank = new Map<string, number>();
  rankOrder.forEach((n, i) => rank.set(n.id, i));

  // 聚焦视野是「中心文件 + 一跳邻居」的星图：中心固定居中，邻居均匀铺在椭圆环上。
  // 这比把 30 多个邻居当成普通目录簇塞在一侧更均衡，也不会让高连接度节点的射线挤成一团。
  if (data.focus !== null) {
    const focal = nodes.find((n) => n.path === data.focus || n.id === data.focus);
    if (focal) {
      const radiusOf = (n: CodeGraphNode): number => {
        const sNorm = scoreNorm(Number.isFinite(n.score) ? n.score : 0);
        const dNorm = Math.sqrt(Math.min(1, degreeOf(n) / maxDeg));
        return 4.4 + 5.2 * (0.6 * Math.sqrt(sNorm) + 0.4 * dNorm);
      };
      const focusR = Math.min(compact ? 11.5 : 14, radiusOf(focal) + 3.2);
      const ring = nodes
        .filter((n) => n !== focal)
        .sort((a, b) => (rank.get(a.id) ?? 0) - (rank.get(b.id) ?? 0));
      const rx = width * (compact ? 0.33 : 0.37);
      const ry = height * (compact ? 0.3 : 0.345);
      const star: Positioned[] = [
        { node: focal, x: cx, y: cy, r: focusR, rank: rank.get(focal.id) ?? 0, g: 0 },
      ];
      for (let i = 0; i < ring.length; i++) {
        const n = ring[i];
        const angle = -Math.PI / 2 + (i * Math.PI * 2) / Math.max(1, ring.length) + (hash01(`${n.id}:a`) - 0.5) * 0.08;
        const drift = 0.94 + hash01(`${n.id}:r`) * 0.08;
        star.push({
          node: n,
          x: cx + Math.cos(angle) * rx * drift,
          y: cy + Math.sin(angle) * ry * drift,
          r: radiusOf(n),
          rank: rank.get(n.id) ?? 0,
          g: 0,
        });
      }
      return { nodes: star, labels: [], width, height };
    }
  }

  // 每个簇用椭圆向日葵散点铺开；基准步长按最大簇的可用半径 × sqrt(节点数) 反推，
  // 小簇按数量比例获得额外放大，避免小目录被压成一个点。
  const maxRx = G === 1 ? width * 0.29 : G === 2 ? width * (compact ? 0.2 : 0.195) : width * 0.13;
  const maxRy = G === 1 ? height * 0.32 : G === 2 ? height * 0.34 : height * 0.2;
  const stepX = maxRx / Math.sqrt(nodes.length);
  const stepY = maxRy / Math.sqrt(nodes.length);
  const pos: Positioned[] = [];
  for (let g = 0; g < G; g++) {
    const c = centers[g];
    const sorted = [...groupEntries[g][1]].sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
    const boost = Math.pow(nodes.length / Math.max(1, sorted.length), 0.24);
    const sx = stepX * boost * (compact ? 0.92 : 1);
    const sy = stepY * boost * (compact ? 0.92 : 1);
    for (let i = 0; i < sorted.length; i++) {
      const n = sorted[i];
      const sNorm = scoreNorm(Number.isFinite(n.score) ? n.score : 0);
      const dNorm = Math.sqrt(Math.min(1, degreeOf(n) / maxDeg));
      const r = 4.4 + 5.2 * (0.6 * Math.sqrt(sNorm) + 0.4 * dNorm);
      const radius = Math.sqrt(i + 0.35);
      const th = i * 2.399963229728653 + g * 1.37 + (hash01(n.id) - 0.5) * 0.6;
      pos.push({
        node: n,
        x: c.x + Math.cos(th) * radius * sx,
        y: c.y + Math.sin(th) * radius * sy,
        r,
        rank: rank.get(n.id) ?? 0,
        g,
      });
    }
  }

  // 只做局部去重与簇心回弹，不用边弹簧拉扯簇：跨目录依赖只影响连线，不移动节点，
  // 这样大簇不会被拽向舞台中心压成一条竖带。
  const ITER = 46;
  for (let it = 0; it < ITER; it++) {
    const damp = 1 - (it / ITER) * 0.72;
    // 节点间斥力：避免圆点重叠，也间接把标签推开
    for (let i = 0; i < pos.length; i++) {
      const pi = pos[i];
      for (let j = i + 1; j < pos.length; j++) {
        const pj = pos[j];
        let dx = pj.x - pi.x;
        let dy = pj.y - pi.y;
        let d2 = dx * dx + dy * dy;
        const minD = pi.r + pj.r + (compact ? 17 : 21);
        if (d2 < 1e-4) {
          dx = (hash01(pj.node.id) - 0.5) * 4 + 0.3;
          dy = (hash01(`${pj.node.id}:y`) - 0.5) * 4 + 0.3;
          d2 = dx * dx + dy * dy;
        }
        if (d2 < minD * minD) {
          const d = Math.sqrt(d2);
          const push = ((minD - d) / d) * 0.5 * 0.52 * damp;
          const px = dx * push;
          const py = dy * push;
          pi.x -= px;
          pi.y -= py;
          pj.x += px;
          pj.y += py;
        }
      }
    }
    // 簇心回弹：保持目录分组清晰
    for (const p of pos) {
      const c = centers[p.g];
      p.x += (c.x - p.x) * 0.016 * damp;
      p.y += (c.y - p.y) * 0.016 * damp;
    }
  }

  // 等比适配到舞台（含节点半径与标签留白），保证任何尺寸下都不溢出
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const p of pos) {
    if (p.x - p.r < minX) minX = p.x - p.r;
    if (p.x + p.r > maxX) maxX = p.x + p.r;
    if (p.y - p.r < minY) minY = p.y - p.r;
    if (p.y + p.r > maxY) maxY = p.y + p.r;
  }
  const padX = compact ? 20 : 36;
  const padTop = compact ? 26 : 26;
  const padBottom = 30;
  const bw = Math.max(1, maxX - minX);
  const bh = Math.max(1, maxY - minY);
  const availW = Math.max(10, width - padX * 2);
  const availH = Math.max(10, height - padTop - padBottom);
  const scale = Math.max(0.2, Math.min(availW / bw, availH / bh));
  const offX = padX + (availW - bw * scale) / 2 - minX * scale;
  const offY = padTop + (availH - bh * scale) / 2 - minY * scale;

  const placed: Positioned[] = pos.map((p) => ({
    node: p.node,
    x: p.x * scale + offX,
    y: p.y * scale + offY,
    r: Math.min(p.r, compact ? 9.5 : 11.5),
    rank: p.rank,
    g: p.g,
  }));

  // 目录簇标签：放在各簇成员的上方居中
  const labels: GroupLabel[] = [];
  for (let g = 0; g < G; g++) {
    const members = placed.filter((p) => p.g === g);
    if (!members.length) continue;
    let sumX = 0;
    let top = Infinity;
    for (const p of members) {
      sumX += p.x;
      top = Math.min(top, p.y - p.r);
    }
    labels.push({
      key: groupEntries[g][0],
      x: sumX / members.length,
      y: Math.max(14, top - 15),
    });
  }

  return { nodes: placed, labels, width, height };
}

function edgePath(
  a: { x: number; y: number },
  b: { x: number; y: number },
  sameGroup: boolean,
  width: number,
  height: number,
  seed: number,
  compact: boolean,
): string {
  const mx = (a.x + b.x) / 2;
  const my = (a.y + b.y) / 2;
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const dist = Math.hypot(dx, dy) || 1;
  let cxp: number;
  let cyp: number;
  if (sameGroup) {
    const bend = Math.min(compact ? 24 : 44, dist * 0.16) * (seed % 2 === 0 ? 1 : -1);
    cxp = mx + (-dy / dist) * bend;
    cyp = my + (dx / dist) * bend;
  } else {
    // 跨目录的依赖像航线一样向舞台中心收拢，避免横穿节点
    cxp = mx + (width / 2 - mx) * 0.34;
    cyp = my + (height / 2 - my) * 0.34;
  }
  return `M ${a.x.toFixed(1)} ${a.y.toFixed(1)} Q ${cxp.toFixed(1)} ${cyp.toFixed(1)} ${b.x.toFixed(1)} ${b.y.toFixed(1)}`;
}

export interface GraphCanvasProps {
  data: CodeGraphData;
  /** 正在重新拉取图谱（保留旧图并覆盖一层加载提示） */
  loading?: boolean;
  /** 聚焦某个文件（path）；null 表示返回全局视野。请求由父组件发起。 */
  onFocusNode: (path: string | null) => Promise<void> | void;
  className?: string;
}

export function GraphCanvas({ data, loading = false, onFocusNode, className }: GraphCanvasProps) {
  const stageRef = useRef<HTMLDivElement | null>(null);
  const [size, setSize] = useState<{ w: number; h: number }>({ w: 0, h: 0 });
  const [hoverId, setHoverId] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [focusBusy, setFocusBusy] = useState<string | null>(null);

  // 舞台宽度变化时重算 layout；高度由宽度推导后写回舞台，保证 viewBox 与像素 1:1
  useLayoutEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const measure = () => {
      const w = Math.max(280, Math.round(el.clientWidth));
      const h = computeHeight(w);
      setSize((prev) => (prev.w === w && prev.h === h ? prev : { w, h }));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // 数据变化（切换工作区 / 聚焦 / 重建 / 同步）后，丢弃已不存在的选中与悬停
  useEffect(() => {
    setSelectedId((cur) => (cur && data.nodes.some((n) => n.id === cur) ? cur : null));
    setHoverId((cur) => (cur && data.nodes.some((n) => n.id === cur) ? cur : null));
  }, [data]);

  const compact = size.w < COMPACT_W;
  const layout = useMemo(
    () => (size.w > 0 && data.nodes.length ? computeLayout(data, size.w, size.h) : null),
    [data, size.w, size.h],
  );

  // 默认标签：按核心度依次挑选，并围绕节点尝试下 / 右 / 左 / 上四个方位，
  // 与已占用的节点圆点、目录标签、其他标签做碰撞检测。默认约 16 个标签，
  // 避免 80 个文件时文字互相覆盖；悬停或选中时再亮出邻居标签。
  const labelPlacements = useMemo<Map<string, LabelPlacement>>(() => {
    const result = new Map<string, LabelPlacement>();
    if (!layout) return result;
    const budget = compact ? 8 : 16;
    const occupied: LabelRect[] = [];
    for (const p of layout.nodes) {
      occupied.push({ x: p.x - p.r - 2, y: p.y - p.r - 2, w: p.r * 2 + 4, h: p.r * 2 + 4 });
    }
    for (const l of layout.labels) {
      const w = estimateLabelWidth(truncateLabel(groupKeyLabel(l.key), compact ? 18 : 28), 10);
      occupied.push({ x: l.x - w / 2 - 3, y: l.y - 10, w: w + 6, h: 13 });
    }
    const ordered = [...layout.nodes].sort((a, b) => a.rank - b.rank);
    for (const p of ordered) {
      if (result.size >= budget) break;
      const text = nodeLabelText(p.node, compact);
      const w = estimateLabelWidth(text);
      const candidates: { dx: number; dy: number; anchor: LabelPlacement['anchor']; box: LabelRect }[] = [
        {
          dx: 0,
          dy: p.r + 12.5,
          anchor: 'middle',
          box: { x: p.x - w / 2 - 4, y: p.y + p.r + 3, w: w + 8, h: 14 },
        },
        {
          dx: p.r + 6,
          dy: 3.4,
          anchor: 'start',
          box: { x: p.x + p.r + 4, y: p.y - 7, w: w + 8, h: 14 },
        },
        {
          dx: -(p.r + 6),
          dy: 3.4,
          anchor: 'end',
          box: { x: p.x - p.r - 4 - w - 8, y: p.y - 7, w: w + 8, h: 14 },
        },
        {
          dx: 0,
          dy: -(p.r + 5.5),
          anchor: 'middle',
          box: { x: p.x - w / 2 - 4, y: p.y - p.r - 17, w: w + 8, h: 14 },
        },
      ];
      const pick = candidates.find(
        (c) =>
          c.box.x >= 4 &&
          c.box.x + c.box.w <= layout.width - 4 &&
          c.box.y >= 4 &&
          c.box.y + c.box.h <= layout.height - 4 &&
          !occupied.some((r) => rectsOverlap(r, c.box, 1)),
      );
      if (!pick) continue;
      result.set(p.node.id, { text, dx: pick.dx, dy: pick.dy, anchor: pick.anchor });
      occupied.push(pick.box);
    }
    return result;
  }, [layout, compact]);

  const activeId = hoverId ?? selectedId;
  const detailNode = useMemo(
    () => (activeId ? data.nodes.find((n) => n.id === activeId) ?? null : null),
    [activeId, data.nodes],
  );

  const { neighborIds, activeEdgeIdx } = useMemo(() => {
    const ids = new Set<string>();
    const eSet = new Set<number>();
    if (!activeId) return { neighborIds: ids, activeEdgeIdx: eSet };
    ids.add(activeId);
    data.edges.forEach((e, i) => {
      if (e.from === activeId || e.to === activeId) {
        eSet.add(i);
        ids.add(e.from);
        ids.add(e.to);
      }
    });
    return { neighborIds: ids, activeEdgeIdx: eSet };
  }, [activeId, data.edges]);

  const runFocus = useCallback(
    async (path: string | null) => {
      if (focusBusy) return;
      setFocusBusy(path ?? '__global__');
      try {
        await onFocusNode(path);
      } finally {
        setFocusBusy(null);
      }
    },
    [focusBusy, onFocusNode],
  );

  const placedById = useMemo(() => {
    const m = new Map<string, Positioned>();
    layout?.nodes.forEach((p) => m.set(p.node.id, p));
    return m;
  }, [layout]);

  if (!layout) {
    return (
      <div ref={stageRef} className={cx('cg-stage', className)} style={{ height: 380 }} aria-busy="true">
        <div className="cg-graph-loading">
          <Loader2 size={15} className="spin" aria-hidden="true" />
          <span>正在排布图谱…</span>
        </div>
      </div>
    );
  }

  const { nodes: placed, labels, width, height } = layout;
  const isFocused = (node: CodeGraphNode) => data.focus !== null && (data.focus === node.path || data.focus === node.id);
  const readyCount = data.nodes.length;
  const edgeCount = data.edges.length;

  return (
    <div
      ref={stageRef}
      className={cx('cg-stage', className)}
      style={{ height: `${size.h}px` }}
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          setSelectedId(null);
          setHoverId(null);
        }
      }}
    >
      <svg
        className="cg-svg"
        viewBox={`0 0 ${width} ${height}`}
        width={width}
        height={height}
        role="group"
        aria-label={`仓库依赖图谱：${readyCount} 个文件，${edgeCount} 条依赖关系`}
      >
        <g className="cg-groups">
          {labels.map((l) => (
            <text key={l.key} x={l.x} y={l.y} textAnchor="middle" className="cg-group-label">
              {truncateLabel(groupKeyLabel(l.key), compact ? 18 : 28)}
            </text>
          ))}
        </g>

        <g className="cg-edges">
          {data.edges.map((e, i) => {
            const a = placedById.get(e.from);
            const b = placedById.get(e.to);
            if (!a || !b || a === b) return null;
            const w = Math.max(0.5, Number.isFinite(e.weight) ? e.weight : 1);
            const baseOpacity = 0.16 + Math.min(0.3, 0.08 * Math.log2(1 + w));
            const baseWidth = 0.9 + Math.min(1.1, 0.35 * Math.log2(1 + w));
            const active = activeEdgeIdx.has(i);
            return (
              <path
                key={`${e.from}->${e.to}-${i}`}
                d={edgePath(a, b, a.g === b.g, width, height, i, compact)}
                className={cx(
                  'cg-edge',
                  e.kind === 'call' ? 'cg-edge-call' : 'cg-edge-import',
                  active && 'is-active',
                  activeId && !active && 'is-dim',
                )}
                style={{ '--edge-o': baseOpacity, '--edge-w': baseWidth } as CSSProperties}
              />
            );
          })}
        </g>

        <g className="cg-nodes">
          {placed.map((p) => {
            const node = p.node;
            const isActive = activeId === node.id;
            const isNeighbor = !!activeId && neighborIds.has(node.id);
            const isSelected = selectedId === node.id;
            const isDim = !!activeId && !isNeighbor;
            const placement = labelPlacements.get(node.id);
            // 全局视野下悬停 / 选中会亮出邻居标签；聚焦视野本来就只有中心与一跳邻居，
            // 若全部亮出会在密集簇里糊成一片，因此只保留避让后的默认标签与当前节点标签。
            const showLabel =
              !!placement ||
              (activeId !== null && node.id === activeId) ||
              (activeId !== null && isNeighbor && data.focus === null);
            const focusRing = isFocused(node);
            return (
              <g
                key={node.id}
                className={cx(
                  'cg-node',
                  langClass(node.language),
                  isActive && 'is-active',
                  isSelected && 'is-selected',
                  isDim && 'is-dim',
                  focusRing && 'is-focus',
                )}
                transform={`translate(${p.x.toFixed(1)} ${p.y.toFixed(1)})`}
                tabIndex={0}
                role="button"
                aria-label={`${node.path}，${languageLabel(node.language)}，${fmtInt(node.lines)} 行，${fmtInt(node.symbols)} 个符号，${fmtInt(node.imports)} 个出向依赖`}
                aria-pressed={isSelected}
                onMouseEnter={() => setHoverId(node.id)}
                onMouseLeave={() => setHoverId((cur) => (cur === node.id ? null : cur))}
                onFocus={() => setHoverId(node.id)}
                onBlur={() => setHoverId((cur) => (cur === node.id ? null : cur))}
                onClick={() => setSelectedId((cur) => (cur === node.id ? null : node.id))}
                onDoubleClick={() => {
                  setSelectedId(node.id);
                  if (!focusRing) void runFocus(node.path);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    e.stopPropagation();
                    setSelectedId((cur) => (cur === node.id ? null : node.id));
                  }
                }}
              >
                <circle className="cg-node-halo" r={p.r * 2.15} aria-hidden="true" />
                <circle className="cg-node-disc" r={p.r} aria-hidden="true" />
                <circle className="cg-node-core" r={Math.max(1.1, p.r * 0.3)} aria-hidden="true" />
                {showLabel && (
                  <text
                    className="cg-node-label"
                    x={placement?.dx ?? 0}
                    y={placement?.dy ?? p.r + 12.5}
                    textAnchor={placement?.anchor ?? 'middle'}
                    aria-hidden="true"
                  >
                    {placement?.text ?? nodeLabelText(node, compact)}
                  </text>
                )}
              </g>
            );
          })}
        </g>
      </svg>

      <div className="cg-stage-hint" aria-hidden="true">
        <MousePointer2 aria-hidden="true" size={11} />
        <span>悬停高亮相邻 · 点击锁定详情 · 双击聚焦</span>
      </div>

      {detailNode && (
        <aside className="cg-detail" aria-live="polite" aria-label="文件详情">
          <div className="cg-detail-head">
            <span className={cx('cg-detail-dot', langClass(detailNode.language))} aria-hidden="true" />
            <div className="cg-detail-title">
              <strong title={detailNode.label}>{detailNode.label || detailNode.path.split('/').pop()}</strong>
              <span className="mono" title={detailNode.path}>
                {detailNode.path}
              </span>
            </div>
            {selectedId && (
              <button
                type="button"
                className="cg-detail-close"
                aria-label="取消选中该文件"
                title="取消选中"
                onClick={() => setSelectedId(null)}
              >
                <X aria-hidden="true" size={14} />
              </button>
            )}
          </div>

          <div className="cg-detail-meta">
            <span className={cx('cg-detail-lang', langClass(detailNode.language))}>
              <i aria-hidden="true" />
              {languageLabel(detailNode.language)}
            </span>
            <span>{fmtInt(detailNode.lines)} 行</span>
            <span>核心度 {fmtScore(detailNode.score)}</span>
          </div>

          <div className="cg-detail-stats">
            <div>
              <strong>{fmtInt(detailNode.symbols)}</strong>
              <span>符号</span>
            </div>
            <div>
              <strong>{fmtInt(detailNode.imports)}</strong>
              <span>出向依赖</span>
            </div>
            <div>
              <strong>{fmtInt(detailNode.importedBy)}</strong>
              <span>入向依赖</span>
            </div>
          </div>

          <div className="cg-detail-symbols">
            <div className="cg-detail-section-title">
              <span>顶层符号</span>
              <em>共 {fmtInt(detailNode.symbols)} 个</em>
            </div>
            {detailNode.topSymbols && detailNode.topSymbols.length > 0 ? (
              <ul>
                {detailNode.topSymbols.slice(0, 8).map((s, i) => (
                  <li key={`${s.name}-${s.line}-${i}`} title={s.signature || `${s.name} :${s.line}`}>
                    <span className="cg-sym-kind">{s.kind}</span>
                    <span className="cg-sym-name mono">{s.name}</span>
                    <span className="cg-sym-line mono">:{s.line}</span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="cg-detail-none">该文件没有记录顶层符号。</p>
            )}
          </div>

          <div className="cg-detail-foot">
            {isFocused(detailNode) ? (
              <Button
                size="sm"
                variant="secondary"
                icon={<RotateCcw aria-hidden="true" size={12} />}
                loading={focusBusy === '__global__'}
                onClick={() => void runFocus(null)}
              >
                返回全局视野
              </Button>
            ) : (
              <Button
                size="sm"
                variant="primary"
                icon={<Crosshair aria-hidden="true" size={12} />}
                loading={focusBusy === detailNode.path}
                onClick={() => void runFocus(detailNode.path)}
              >
                以此节点聚焦
              </Button>
            )}
            <span className="cg-detail-hint">
              {isFocused(detailNode) ? '当前视野中心' : '只看它和一跳邻居'}
            </span>
          </div>
        </aside>
      )}

      {loading && (
        <div className="cg-graph-loading" role="status" aria-live="polite">
          <Loader2 size={15} className="spin" aria-hidden="true" />
          <span>正在刷新图谱…</span>
        </div>
      )}
    </div>
  );
}
