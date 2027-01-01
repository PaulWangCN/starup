import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import '../styles/codegraph.css';
import {
  Activity,
  AlertTriangle,
  ArrowRight,
  Braces,
  Check,
  Clock,
  Copy,
  Crosshair,
  Database,
  FileCode2,
  FolderGit2,
  FolderTree,
  Gauge,
  GitBranch,
  Hash,
  History,
  Info,
  Layers,
  Link2,
  Loader2,
  Map as MapIcon,
  Network,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Waypoints,
  Zap,
} from 'lucide-react';
import { api, errMsg } from '../api';
import type { CodeGraphData, CodeGraphStatus, Workspace } from '../types';
import { Badge, Button, EmptyState, ErrorBanner } from '../components/ui';
import { useToast } from '../components/ToastProvider';
import { copyText } from '../lib/clipboard';
import { cx } from '../lib/cx';
import { GraphCanvas } from '../components/codegraph/GraphCanvas';
import { SearchPanel } from '../components/codegraph/SearchPanel';
import { SettingsPanel, type CodeGraphConfigPatch } from '../components/codegraph/SettingsPanel';
import {
  fmtBig,
  fmtBytes,
  fmtInt,
  fmtTime,
  fullTime,
  langClass,
  languageLabel,
  timeAgo,
} from '../components/codegraph/format';

type Busy = null | 'rebuild' | 'sync' | 'refresh';

// ---------- 小工具 ----------

/** 读取地址栏里的 workspaceId（同时兼容 ?workspaceId= 与 hash 里的查询串）。 */
function readUrlWorkspace(): string {
  try {
    const fromSearch = new URLSearchParams(window.location.search).get('workspaceId')?.trim();
    if (fromSearch) return fromSearch;
    const hash = window.location.hash || '';
    const qIdx = hash.indexOf('?');
    if (qIdx >= 0) {
      return new URLSearchParams(hash.slice(qIdx + 1)).get('workspaceId')?.trim() ?? '';
    }
  } catch {
    /* 地址栏不可读时忽略 */
  }
  return '';
}

function writeUrlWorkspace(workspaceId: string) {
  try {
    const url = new URL(window.location.href);
    if (url.searchParams.get('workspaceId') === workspaceId) return;
    url.searchParams.set('workspaceId', workspaceId);
    window.history.replaceState(window.history.state, '', url.toString());
  } catch {
    /* 忽略：仅影响刷新后回选工作区 */
  }
}

interface ActivityMeta {
  label: string;
  tone: 'accent' | 'success' | 'warn' | 'purple' | 'neutral';
  icon: ReactNode;
}

/** 按 kind 关键词映射活动类型（后端可能给出 search / sync / rebuild / map / reference / context 等）。 */
function activityMeta(kind: string | null | undefined): ActivityMeta {
  const k = String(kind ?? '').toLowerCase();
  if (k.includes('search')) return { label: '检索', tone: 'accent', icon: <Search aria-hidden="true" size={11} /> };
  if (k.includes('reference')) return { label: '引用', tone: 'purple', icon: <Link2 aria-hidden="true" size={11} /> };
  if (k.includes('context')) return { label: '上下文', tone: 'accent', icon: <FileCode2 aria-hidden="true" size={11} /> };
  if (k.includes('repo') || k.includes('map')) return { label: '仓库地图', tone: 'purple', icon: <MapIcon aria-hidden="true" size={11} /> };
  if (k.includes('rebuild') || k.includes('index') || k.includes('build')) {
    return { label: '重建', tone: 'success', icon: <Database aria-hidden="true" size={11} /> };
  }
  if (k.includes('sync')) return { label: '同步', tone: 'success', icon: <RefreshCw aria-hidden="true" size={11} /> };
  if (k.includes('config') || k.includes('setting')) {
    return { label: '设置', tone: 'neutral', icon: <SlidersHorizontal aria-hidden="true" size={11} /> };
  }
  if (k.includes('error') || k.includes('fail') || k.includes('warn')) {
    return { label: '异常', tone: 'warn', icon: <AlertTriangle aria-hidden="true" size={11} /> };
  }
  return { label: kind ? String(kind) : '事件', tone: 'neutral', icon: <Activity aria-hidden="true" size={11} /> };
}

const USAGE_CELLS: { key: keyof CodeGraphStatus['usage']; label: string; hint: string }[] = [
  { key: 'searches', label: '检索', hint: 'Agent 调用代码检索的次数' },
  { key: 'references', label: '引用', hint: '符号引用查询次数' },
  { key: 'contexts', label: '上下文', hint: '按符号取上下文片段的次数' },
  { key: 'impacts', label: '影响面', hint: '修改影响面（code_impact）查询次数' },
  { key: 'toolCalls', label: '工具调用', hint: '代码索引工具累计调用次数' },
];

// ---------- 装饰性组件 ----------

/** 未索引引导里的迷你依赖图（纯 SVG 装饰，颜色来自主题 token 与语言色板）。 */
function HeroArt() {
  return (
    <svg className="cg-art" viewBox="0 0 440 320" aria-hidden="true" focusable="false">
      <defs>
        <linearGradient id="cgArtEdge" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stopColor="var(--accent)" stopOpacity="0.55" />
          <stop offset="100%" stopColor="var(--accent)" stopOpacity="0.08" />
        </linearGradient>
      </defs>

      <g className="cg-art-rings">
        <circle cx="220" cy="160" r="64" className="cg-art-ring is-inner" />
        <circle cx="220" cy="160" r="112" className="cg-art-ring is-mid" />
        <circle cx="220" cy="160" r="152" className="cg-art-ring is-outer" />
      </g>

      <g className="cg-art-orbit">
        <circle cx="220" cy="160" r="112" className="cg-art-orbitline" />
        <circle cx="332" cy="160" r="3" className="cg-art-orbitdot" />
      </g>

      <g className="cg-art-links">
        <path d="M220 160 Q160 130 118 84" />
        <path d="M220 160 Q280 120 322 98" />
        <path d="M220 160 Q300 170 352 214" />
        <path d="M220 160 Q150 210 104 232" />
        <path d="M220 160 Q232 100 222 46" />
        <path d="M220 160 Q210 230 206 286" />
        <path d="M220 160 Q280 220 318 284" />
        <path d="M220 160 Q130 150 66 158" />
        <path className="is-soft" d="M118 84 Q170 52 222 46" />
        <path className="is-soft" d="M322 98 Q352 150 352 214" />
        <path className="is-soft" d="M104 232 Q70 200 66 158" />
        <path className="is-soft" d="M352 214 Q340 250 318 284" />
      </g>

      <g className="cg-art-nodes">
        <g className="cg-art-node cg-lang-ts" transform="translate(118 84)">
          <circle className="cg-art-halo" r="15" />
          <circle className="cg-art-disc" r="6.5" />
        </g>
        <g className="cg-art-node cg-lang-py" transform="translate(322 98)">
          <circle className="cg-art-halo" r="13" />
          <circle className="cg-art-disc" r="5.5" />
        </g>
        <g className="cg-art-node cg-lang-go" transform="translate(352 214)">
          <circle className="cg-art-halo" r="14" />
          <circle className="cg-art-disc" r="6" />
        </g>
        <g className="cg-art-node cg-lang-rs" transform="translate(104 232)">
          <circle className="cg-art-halo" r="13" />
          <circle className="cg-art-disc" r="5.5" />
        </g>
        <g className="cg-art-node cg-lang-js" transform="translate(222 46)">
          <circle className="cg-art-halo" r="12" />
          <circle className="cg-art-disc" r="5" />
        </g>
        <g className="cg-art-node cg-lang-css" transform="translate(206 286)">
          <circle className="cg-art-halo" r="12" />
          <circle className="cg-art-disc" r="5" />
        </g>
        <g className="cg-art-node cg-lang-ts" transform="translate(318 284)">
          <circle className="cg-art-halo" r="12" />
          <circle className="cg-art-disc" r="5" />
        </g>
        <g className="cg-art-node cg-lang-md" transform="translate(66 158)">
          <circle className="cg-art-halo" r="10" />
          <circle className="cg-art-disc" r="4.2" />
        </g>
      </g>

      <g className="cg-art-hub" transform="translate(220 160)">
        <circle className="cg-art-hub-glow" r="44" />
        <circle className="cg-art-hub-ring" r="27" />
        <circle className="cg-art-hub-disc" r="19" />
        <text className="cg-art-glyph" y="4" textAnchor="middle" aria-hidden="true">
          {'</>'}
        </text>
      </g>

      <g className="cg-art-labels" aria-hidden="true">
        <text x="118" y="66" textAnchor="middle">src/web</text>
        <text x="322" y="80" textAnchor="middle">server</text>
        <text x="368" y="236" textAnchor="middle">pkg</text>
        <text x="94" y="254" textAnchor="middle">lib</text>
        <text x="318" y="306" textAnchor="middle">tests</text>
        <text x="58" y="140" textAnchor="middle">docs</text>
      </g>
    </svg>
  );
}

function PageSkeleton() {
  return (
    <div className="cg-skeleton" aria-busy="true" aria-label="正在读取代码索引状态">
      <div className="cg-skel cg-skel-ribbon" />
      <div className="cg-deck">
        {[0, 1, 2, 3, 4, 5].map((i) => (
          <div key={i} className="cg-skel cg-skel-stat" style={{ animationDelay: `${i * 70}ms` }} />
        ))}
      </div>
      <div className="cg-skel cg-skel-graph" />
    </div>
  );
}

function GraphSkeleton() {
  return (
    <div className="cg-graph-skel" role="status" aria-live="polite">
      <div className="cg-graph-skel-orbit" aria-hidden="true">
        <i />
        <i />
        <i />
        <i />
      </div>
      <span className="cg-graph-skel-text">
        <Loader2 size={14} className="spin" aria-hidden="true" />
        正在加载依赖图谱…
      </span>
    </div>
  );
}

// ---------- 页面 ----------

export function CodeGraphPage({ embedded = false }: { embedded?: boolean } = {}) {
  const toast = useToast();

  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [wsId, setWsId] = useState('');
  const [bootLoading, setBootLoading] = useState(true);
  const [bootError, setBootError] = useState<string | null>(null);

  const [status, setStatus] = useState<CodeGraphStatus | null>(null);
  const [statusLoading, setStatusLoading] = useState(false);
  const [statusError, setStatusError] = useState<string | null>(null);

  const [graphLoading, setGraphLoading] = useState(false);
  const [graphError, setGraphError] = useState<string | null>(null);
  const [graph, setGraph] = useState<CodeGraphData | null>(null);
  const [focusPath, setFocusPath] = useState<string | null>(null);
  const [suggestions, setSuggestions] = useState<string[]>([]);

  const [busy, setBusy] = useState<Busy>(null);
  const [copied, setCopied] = useState(false);

  const bootSeq = useRef(0);
  const statusSeq = useRef(0);
  const graphSeq = useRef(0);
  const currentWsRef = useRef('');
  const prevSyncing = useRef(false);
  const copyTimer = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
    },
    [],
  );

  // ----- 工作区引导 -----
  const loadBoot = useCallback(async () => {
    const seq = ++bootSeq.current;
    setBootLoading(true);
    setBootError(null);
    try {
      const [wsRes, settingsRes] = await Promise.all([api.getWorkspaces(), api.getSettings().catch(() => null)]);
      if (seq !== bootSeq.current) return;
      const list = wsRes.workspaces ?? [];
      setWorkspaces(list);
      const fromUrl = readUrlWorkspace();
      const preferred =
        (fromUrl && list.some((w) => w.id === fromUrl) ? fromUrl : '') ||
        list.find((w) => w.id === settingsRes?.defaultWorkspaceId)?.id ||
        list.find((w) => w.isDefault)?.id ||
        list[0]?.id ||
        '';
      setWsId((prev) => (prev && list.some((w) => w.id === prev) ? prev : preferred));
    } catch (e) {
      if (seq === bootSeq.current) setBootError(errMsg(e, '加载工作区列表失败'));
    } finally {
      if (seq === bootSeq.current) setBootLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadBoot();
    return () => {
      bootSeq.current += 1;
    };
  }, [loadBoot]);

  useEffect(() => {
    if (!wsId) return;
    writeUrlWorkspace(wsId);
  }, [wsId]);

  // ----- 图谱 -----
  const loadGraph = useCallback(async (targetWs: string, nextFocus: string | null) => {
    if (!targetWs) return;
    const seq = ++graphSeq.current;
    setGraphLoading(true);
    setGraphError(null);
    try {
      const res = await api.getCodeGraphData({
        workspaceId: targetWs,
        limit: 80,
        focus: nextFocus || undefined,
        depth: 1,
      });
      if (seq !== graphSeq.current || currentWsRef.current !== targetWs) return;
      setGraph(res);
      setFocusPath(res.focus ?? null);
      if (res.status) {
        setStatus(res.status);
        setStatusError(null);
      }
      const names: string[] = [];
      const seen = new Set<string>();
      for (const n of res.nodes ?? []) {
        for (const s of n.topSymbols ?? []) {
          const name = (s.name ?? '').trim();
          if (!name || seen.has(name)) continue;
          seen.add(name);
          names.push(name);
          if (names.length >= 6) break;
        }
        if (names.length >= 6) break;
      }
      setSuggestions(names);
    } catch (e) {
      if (seq !== graphSeq.current || currentWsRef.current !== targetWs) return;
      setGraphError(errMsg(e, '加载依赖图谱失败'));
    } finally {
      if (seq === graphSeq.current) setGraphLoading(false);
    }
  }, []);

  // ----- 状态 -----
  const loadStatus = useCallback(
    async (targetWs: string, silent: boolean) => {
      if (!targetWs) return;
      const seq = ++statusSeq.current;
      if (!silent) {
        setStatusLoading(true);
        setStatusError(null);
      }
      try {
        const res = await api.getCodeGraphStatus(targetWs);
        if (seq !== statusSeq.current || currentWsRef.current !== targetWs) return;
        setStatus(res);
        setStatusError(null);
        if (res.indexed) {
          // 静默轮询只刷新状态；同步结束后的图谱重载由 prevSyncing 效应按当前聚焦视野完成，
          // 避免后台同步期间每 3 秒把用户正在查看的聚焦视野重置回全局。
          if (!silent) void loadGraph(targetWs, null);
        } else {
          graphSeq.current += 1;
          setGraphLoading(false);
          setGraphError(null);
          setGraph(null);
          setFocusPath(null);
          setSuggestions([]);
        }
      } catch (e) {
        if (seq !== statusSeq.current || currentWsRef.current !== targetWs) return;
        if (!silent) setStatusError(errMsg(e, '读取代码索引状态失败'));
      } finally {
        if (seq === statusSeq.current && !silent) setStatusLoading(false);
      }
    },
    [loadGraph],
  );

  // 切换工作区：清空并重新加载
  useEffect(() => {
    currentWsRef.current = wsId;
    statusSeq.current += 1;
    graphSeq.current += 1;
    prevSyncing.current = false;
    setStatus(null);
    setStatusError(null);
    setStatusLoading(!!wsId);
    setGraphLoading(false);
    setGraphError(null);
    setGraph(null);
    setFocusPath(null);
    setSuggestions([]);
    setBusy(null);
    setCopied(false);
    if (!wsId) return;
    void loadStatus(wsId, false);
  }, [wsId, loadStatus]);

  const pickWorkspace = (next: string) => {
    if (!next || next === wsId) return;
    currentWsRef.current = next;
    setWsId(next);
  };

  // 后台同步中：每 3 秒静默拉一次状态
  const syncing = !!status?.syncing;
  const jobMode = status?.jobMode ?? (syncing ? 'sync' : null);
  const rebuildingIndex = syncing && jobMode === 'rebuild';
  useEffect(() => {
    if (!wsId || !syncing) return;
    const timer = window.setInterval(() => {
      void loadStatus(wsId, true);
    }, 3000);
    return () => window.clearInterval(timer);
  }, [wsId, syncing, loadStatus]);

  // 后台同步由进行中转为完成：按当前视野重载图谱
  useEffect(() => {
    const was = prevSyncing.current;
    const now = !!status?.syncing;
    prevSyncing.current = now;
    if (was && !now && wsId && status?.indexed) {
      void loadGraph(wsId, focusPath);
    }
  }, [status?.syncing, status?.indexed, wsId, focusPath, loadGraph]);

  // ----- 操作 -----
  const safeGraphReset = () => {
    graphSeq.current += 1;
    setGraphLoading(false);
    setGraphError(null);
    setGraph(null);
    setFocusPath(null);
    setSuggestions([]);
  };

  const onRefresh = async () => {
    if (!wsId || busy) return;
    const target = wsId;
    setBusy('refresh');
    try {
      const res = await api.getCodeGraphStatus(target);
      if (currentWsRef.current !== target) return;
      setStatus(res);
      setStatusError(null);
      if (res.indexed) {
        await loadGraph(target, focusPath);
      } else {
        safeGraphReset();
      }
      toast.info('已刷新代码索引状态');
    } catch (e) {
      if (currentWsRef.current === target) toast.error(errMsg(e, '刷新失败，请稍后重试'));
    } finally {
      setBusy((cur) => (cur === 'refresh' ? null : cur));
    }
  };

  const onRebuild = async () => {
    if (!wsId || busy) return;
    const target = wsId;
    setBusy('rebuild');
    try {
      const res = await api.rebuildCodeGraph(target);
      if (currentWsRef.current !== target) return;
      setStatus(res);
      setStatusError(null);
      if (res.syncing) {
        // 兼容后端异步重建：返回 syncing=true 时交给 3 秒轮询，结束后由 prevSyncing 效应重载图谱。
        // 后台任务期间图谱查询会被保护性拒绝；此时不要立即重载旧图谱，等同步结束再刷新。
        toast.info('正在建立索引，完成后会自动刷新图谱');
      } else if (res.indexed) {
        await loadGraph(target, null);
        toast.success(`索引已就绪：${fmtInt(res.files)} 个文件，${fmtInt(res.symbols)} 个符号`);
      } else {
        safeGraphReset();
        toast.info('索引重建已完成');
      }
    } catch (e) {
      if (currentWsRef.current === target) toast.error(errMsg(e, '重建索引失败，请稍后重试'));
    } finally {
      setBusy((cur) => (cur === 'rebuild' ? null : cur));
    }
  };

  const onSync = async () => {
    if (!wsId || busy) return;
    const target = wsId;
    setBusy('sync');
    try {
      const res = await api.syncCodeGraph(target);
      if (currentWsRef.current !== target) return;
      setStatus(res);
      setStatusError(null);
      if (res.syncing) {
        toast.info('正在增量同步，完成后会自动刷新图谱');
      } else if (res.indexed) {
        await loadGraph(target, focusPath);
        toast.success(`增量同步完成：当前 ${fmtInt(res.files)} 个文件`);
      } else {
        safeGraphReset();
        toast.info('增量同步已完成');
      }
    } catch (e) {
      if (currentWsRef.current === target) toast.error(errMsg(e, '增量同步失败，请稍后重试'));
    } finally {
      setBusy((cur) => (cur === 'sync' ? null : cur));
    }
  };

  const onFocusNode = useCallback(
    async (path: string | null) => {
      const target = currentWsRef.current;
      if (!target) return;
      await loadGraph(target, path);
    },
    [loadGraph],
  );

  const onUpdateConfig = useCallback(
    async (patch: CodeGraphConfigPatch, successMessage: string): Promise<boolean> => {
      const target = currentWsRef.current;
      if (!target) return false;
      try {
        const res = await api.updateCodeGraphConfig({ workspaceId: target, ...patch });
        if (currentWsRef.current !== target) return false;
        setStatus(res);
        setStatusError(null);
        toast.success(successMessage);
        if (res.indexed) void loadGraph(target, focusPath);
        return true;
      } catch (e) {
        if (currentWsRef.current === target) toast.error(errMsg(e, '保存设置失败，请稍后重试'));
        return false;
      }
    },
    [loadGraph, focusPath, toast],
  );

  const onCopyRoot = async () => {
    const text = status?.root || currentWorkspace?.path || '';
    if (!text) return;
    const ok = await copyText(text);
    if (!ok) {
      toast.error('复制失败，请手动选择路径复制');
      return;
    }
    setCopied(true);
    toast.success('已复制仓库路径');
    if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
    copyTimer.current = window.setTimeout(() => {
      setCopied(false);
      copyTimer.current = null;
    }, 1600);
  };

  // ----- 派生数据 -----
  const currentWorkspace = useMemo(() => workspaces.find((w) => w.id === wsId) ?? null, [workspaces, wsId]);

  const langInfo = useMemo(() => {
    const entries = Object.entries(status?.languages ?? {})
      .map(([name, count]) => ({ name, count: Number(count) || 0 }))
      .filter((l) => l.count > 0)
      .sort((a, b) => b.count - a.count);
    const total = entries.reduce((sum, l) => sum + l.count, 0);
    const rows = entries.slice(0, 6);
    const rest = entries.slice(6).reduce((sum, l) => sum + l.count, 0);
    return { rows, rest, total, kinds: entries.length };
  }, [status?.languages]);

  const activity = useMemo(() => {
    const list = status?.recentActivity ?? [];
    return list.slice(0, 20);
  }, [status?.recentActivity]);

  const graphNodeCount = graph?.nodes.length ?? 0;
  const graphEdgeCount = graph?.edges.length ?? 0;
  const graphTruncated = !!graph?.truncated;
  const graphTotalFiles = Number.isFinite(graph?.totalFiles) ? Number(graph?.totalFiles) : graphNodeCount;

  const hasIndex = !!status?.indexed;
  const wsLabel = bootLoading && workspaces.length === 0 ? '加载中…' : currentWorkspace?.name ?? '选择工作区';
  const focusLabel = focusPath;

  const workspacePicker = (
    <div className="cg-ws">
      <label className="cg-ws-label" htmlFor="cg-workspace-select">
        工作区
      </label>
      <div className="cg-ws-pick">
        <FolderGit2 size={14} aria-hidden="true" />
        <select
          id="cg-workspace-select"
          className="input cg-ws-select"
          value={wsId}
          onChange={(e) => pickWorkspace(e.target.value)}
          disabled={bootLoading || workspaces.length === 0}
          aria-label="选择工作区"
          title={currentWorkspace?.path || wsLabel}
        >
          {workspaces.length === 0 && <option value="">{wsLabel}</option>}
          {workspaces.map((w) => (
            <option key={w.id} value={w.id}>
              {w.name}
              {w.isDefault ? '（默认）' : ''}
            </option>
          ))}
        </select>
      </div>
    </div>
  );

  const indexActions = (
    <div className="cg-actions" role="group" aria-label="索引操作">
      <Button
        variant="secondary"
        icon={<RefreshCw aria-hidden="true" size={14} />}
        loading={busy === 'refresh'}
        disabled={!wsId || !!busy || statusLoading}
        onClick={() => void onRefresh()}
      >
        刷新
      </Button>
      <Button
        variant="secondary"
        icon={<GitBranch aria-hidden="true" size={14} />}
        loading={busy === 'sync' || (syncing && !busy)}
        disabled={!wsId || !!busy || !hasIndex || syncing}
        onClick={() => void onSync()}
        title={!hasIndex ? '先建立索引，之后可以增量同步' : '只处理有变化的文件'}
      >
        {syncing && busy !== 'sync' ? '同步中…' : '增量同步'}
      </Button>
      <Button
        variant="primary"
        icon={<Sparkles aria-hidden="true" size={14} />}
        loading={busy === 'rebuild'}
        disabled={!wsId || !!busy || syncing}
        onClick={() => void onRebuild()}
        title={hasIndex ? '重新解析并覆盖当前索引' : '建立本地代码索引'}
      >
        {hasIndex ? '重建索引' : '建立索引'}
      </Button>
    </div>
  );

  // ----- 渲染 -----
  return (
    <div className={cx('cg-page', !embedded && 'ins-page', embedded && 'is-embedded')}>
      {embedded ? (
        <header className="cg-embedded-head">
          <div className="embed-head">
            <div className="embed-head-main">
              <h2 className="embed-title">
                <span className="embed-icon" aria-hidden="true">
                  <Network aria-hidden="true" size={16} />
                </span>
                代码图谱
              </h2>
              <p className="embed-desc">
                本地增量索引：让 Agent 按需查代码，而不是整仓库通读。本地建立文件、符号与依赖索引；需要哪段，就让工具按符号精确定位哪段。
              </p>
            </div>
            <div className="embed-head-side">
              {workspacePicker}
              {indexActions}
            </div>
          </div>
        </header>
      ) : (
        <header className="cg-head">
          <div className="cg-head-main">
            <div className="cg-eyebrow">
              <span className="cg-eyebrow-dot" aria-hidden="true" />
              CODE INTELLIGENCE
              <i aria-hidden="true">·</i>
              本地增量索引
            </div>
            <h1 className="cg-title">代码图谱</h1>
            <p className="cg-sub">
              让 Agent 按需查代码，而不是整仓库通读。
              <span>本地建立文件、符号与依赖索引；需要哪段，就让工具按符号精确定位哪段。</span>
            </p>
          </div>

          <div className="cg-head-side">
            {workspacePicker}
            {indexActions}
          </div>
        </header>
      )}

      {bootError ? (
        <div className="cg-panel cg-center-panel">
          <ErrorBanner message={bootError} onRetry={() => void loadBoot()} />
        </div>
      ) : bootLoading && workspaces.length === 0 ? (
        <PageSkeleton />
      ) : workspaces.length === 0 ? (
        <div className="cg-panel cg-center-panel">
          <EmptyState
            icon={<FolderTree aria-hidden="true" size={26} />}
            title="还没有可索引的工作区"
            description="先在「对话」或系统设置里添加一个本地工作区，再回来为它建立代码索引。"
            action={
              <Button variant="secondary" icon={<RefreshCw aria-hidden="true" size={14} />} onClick={() => void loadBoot()}>
                重新加载
              </Button>
            }
          />
        </div>
      ) : !wsId ? (
        <PageSkeleton />
      ) : statusError && !status ? (
        <div className="cg-panel cg-center-panel">
          <ErrorBanner message={statusError} onRetry={() => void loadStatus(wsId, false)} />
        </div>
      ) : !status ? (
        <PageSkeleton />
      ) : !status.indexed ? (
        // ================= 未索引：引导 =================
        <>
          {status.jobError && (
            <ErrorBanner
              message={`后台索引任务失败：${status.jobError}`}
              retryLabel="重试建立"
              onRetry={() => void onRebuild()}
            />
          )}
          <section className="cg-hero" aria-label="尚未建立代码索引">
            {(busy === 'rebuild' || syncing) && (
              <div className="cg-hero-progress" role="status" aria-live="polite">
                <i aria-hidden="true" />
                <span>正在后台解析仓库并写入本地索引，文件较多时可能需要几十秒…期间页面可继续使用。</span>
              </div>
            )}
            <div className="cg-hero-copy">
              <span className="cg-hero-chip">
                <Sparkles size={12} aria-hidden="true" />
                尚未建立索引
              </span>
              <h2 className="cg-hero-title">
                先为这个仓库画一张地图，
                <br />
                <em>再让 Agent 按需去读代码。</em>
              </h2>
              <p className="cg-hero-lead">
                代码图谱在本机解析工作区，为每个文件建立符号、导入、引用与调用索引；依赖图与符号索引用于页面可视化、修改影响面分析与按需检索。需要时由 Agent 自己调用 <code>code_search</code>、<code>code_references</code>、<code>code_impact</code>、<code>code_context</code> 按符号精确取用片段 —— 不必把整个文件、整个目录一遍遍塞进上下文。
              </p>
              <ul className="cg-hero-points">
                <li>
                  <span className="cg-point-ico">
                    <ShieldCheck aria-hidden="true" size={15} />
                  </span>
                  <div>
                    <strong>零外部请求</strong>
                    <span>解析、索引、检索全部在本机完成，源码不出机器。</span>
                  </div>
                </li>
                <li>
                  <span className="cg-point-ico">
                    <Zap aria-hidden="true" size={15} />
                  </span>
                  <div>
                    <strong>增量且只读</strong>
                    <span>同步只处理发生变化的文件；索引对 Agent 严格只读，不会改动源码。</span>
                  </div>
                </li>
                <li>
                  <span className="cg-point-ico">
                    <Gauge aria-hidden="true" size={15} />
                  </span>
                  <div>
                    <strong>省下上下文</strong>
                    <span>按符号取片段，而不是整文件读取，长期节省 token 与探索时间。</span>
                  </div>
                </li>
              </ul>
              <div className="cg-hero-actions">
                <Button
                  variant="primary"
                  icon={<Sparkles aria-hidden="true" size={15} />}
                  loading={busy === 'rebuild' || rebuildingIndex}
                  disabled={!!busy || syncing}
                  onClick={() => void onRebuild()}
                >
                  {busy === 'rebuild' || syncing ? '正在建立索引…' : '建立索引'}
                </Button>
                <span className="cg-hero-est">
                  <Clock size={12} aria-hidden="true" />
                  只有点击后才会开始，首次建立需要解析整个仓库。
                </span>
              </div>
              <div className="cg-hero-ws mono" title={status.root || currentWorkspace?.path || ''}>
                <FolderGit2 size={12} aria-hidden="true" />
                <span>{status.root || currentWorkspace?.path || wsLabel}</span>
              </div>
            </div>
            <div className="cg-hero-art">
              <HeroArt />
            </div>
          </section>

          <div className="cg-onboard-lower">
            <SettingsPanel status={status} onUpdate={onUpdateConfig} />
            <section className="cg-panel cg-outline-card" aria-label="建立索引后会发生什么">
              <div className="cg-panel-head">
                <div>
                  <h2>
                    <ArrowRight aria-hidden="true" size={15} />
                    建立索引后会发生什么
                  </h2>
                  <p>只读、本地、可随时重建；关闭开关后会停止提供代码检索工具，索引数据仍保留。</p>
                </div>
              </div>
              <ol className="cg-outline-steps">
                <li>
                  <span className="cg-step-no mono">01</span>
                  <div>
                    <strong>解析仓库</strong>
                    <p>扫描工作区源码，提取文件、顶层符号、导入与调用关系，写入本地索引库。</p>
                  </div>
                </li>
                <li>
                  <span className="cg-step-no mono">02</span>
                  <div>
                    <strong>构建依赖图谱</strong>
                    <p>按目录与依赖核心度组织文件节点，用于页面可视化与修改影响面分析；不会自动注入提示词。</p>
                  </div>
                </li>
                <li>
                  <span className="cg-step-no mono">03</span>
                  <div>
                    <strong>按需精确取用</strong>
                    <p>
                      Agent 通过 <code>code_search</code>、<code>code_references</code>、<code>code_context</code> 按符号取片段，只读子代理同样可用。
                    </p>
                  </div>
                </li>
              </ol>
              <p className="cg-outline-foot">
                <Info size={11} aria-hidden="true" />
                首次进入不会自动索引；你可以在右上角随时重建或增量同步。
              </p>
            </section>
          </div>
        </>
      ) : (
        // ================= 已索引：控制台 =================
        <>
          {status.jobError && (
            <ErrorBanner
              message={`后台索引任务失败：${status.jobError}`}
              retryLabel="重试重建"
              onRetry={() => void onRebuild()}
            />
          )}
          {statusError && (
            <ErrorBanner message={statusError} onRetry={() => void loadStatus(wsId, false)} />
          )}

          {/* 状态条 */}
          <section className={cx('cg-ribbon', syncing && 'is-syncing')} aria-label="索引状态">
            <div className="cg-ribbon-main">
              <span className={cx('cg-pulse', syncing && 'is-syncing')} aria-hidden="true" />
              <strong className="cg-ribbon-state">
                {syncing ? (rebuildingIndex ? '正在后台重建索引…' : '正在后台同步索引…') : '索引就绪'}
              </strong>
              <span className="cg-ribbon-root" title={status.root}>
                <FolderGit2 size={12} aria-hidden="true" />
                <span className="mono">{status.root || currentWorkspace?.path || '—'}</span>
                <button
                  type="button"
                  className="cg-copy"
                  onClick={() => void onCopyRoot()}
                  aria-label="复制仓库路径"
                  title="复制仓库路径"
                >
                  {copied ? <Check aria-hidden="true" size={12} /> : <Copy aria-hidden="true" size={12} />}
                </button>
              </span>
              <span className="cg-ribbon-badges">
                <Badge variant={status.settings.enabled ? 'success' : 'outline'} dot>
                  {status.settings.enabled ? 'Agent 接入已开启' : 'Agent 接入已关闭'}
                </Badge>
                {status.settings.enabled && <Badge variant="outline">按需检索</Badge>}
                {status.truncated && <Badge variant="warn">索引已截断</Badge>}
                {status.parseErrors > 0 && <Badge variant="warn">{fmtInt(status.parseErrors)} 个解析告警</Badge>}
              </span>
            </div>
            <div className="cg-ribbon-meta">
              <span title={`最近更新：${fullTime(status.updatedAt)}`}>
                <Clock size={11} aria-hidden="true" />
                更新 {timeAgo(status.updatedAt)}
              </span>
              <span title={`首次/最近一次完整构建：${fullTime(status.builtAt)}`}>构建 {fmtTime(status.builtAt)}</span>
              <span title={`最近同步：${fullTime(status.lastSyncAt)}`}>同步 {fmtTime(status.lastSyncAt, '尚未同步')}</span>
              <span className="mono cg-rev" title="索引修订版本">
                rev.{status.revision}
              </span>
            </div>
            {syncing && <div className="cg-ribbon-progress" aria-hidden="true"><i /></div>}
          </section>

          {/* 概览统计 */}
          <section className="cg-deck" aria-label="索引概览">
            <article className="cg-stat is-hero">
              <div className="cg-stat-top">
                <span className="cg-stat-ico">
                  <FileCode2 aria-hidden="true" size={14} />
                </span>
                <span className="cg-stat-label">已索引文件</span>
              </div>
              <div className="cg-stat-value">{fmtInt(status.files)}</div>
              <div className="cg-langbar" aria-hidden="true">
                {langInfo.rows.length > 0 ? (
                  <>
                    {langInfo.rows.map((l) => (
                      <i
                        key={l.name}
                        className={cx('cg-langbar-seg', langClass(l.name))}
                        style={{ width: `${langInfo.total ? Math.max(2, (l.count / langInfo.total) * 100) : 0}%` }}
                      />
                    ))}
                    {langInfo.rest > 0 && (
                      <i
                        className="cg-langbar-seg is-rest"
                        style={{ width: `${Math.max(2, (langInfo.rest / langInfo.total) * 100)}%` }}
                      />
                    )}
                  </>
                ) : (
                  <i className="cg-langbar-seg is-rest" style={{ width: '100%' }} />
                )}
              </div>
              <div className="cg-stat-sub">
                {langInfo.kinds > 0 ? `${langInfo.kinds} 种语言` : '尚未统计语言'}
                <i aria-hidden="true">·</i>
                <span className="mono">{fmtBytes(status.bytes)}</span>
                <i aria-hidden="true">·</i>
                <span>索引 {fmtBytes(status.dbBytes)}</span>
              </div>
            </article>

            <article className="cg-stat" style={{ animationDelay: '40ms' }}>
              <div className="cg-stat-top">
                <span className="cg-stat-ico">
                  <Braces aria-hidden="true" size={14} />
                </span>
                <span className="cg-stat-label">代码行数</span>
              </div>
              <div className="cg-stat-value">{fmtInt(status.lines)}</div>
              <div className="cg-stat-sub">
                {status.files > 0 ? `平均 ${fmtInt(Math.round(status.lines / status.files))} 行 / 文件` : '暂无文件'}
              </div>
            </article>

            <article className="cg-stat" style={{ animationDelay: '80ms' }}>
              <div className="cg-stat-top">
                <span className="cg-stat-ico">
                  <Hash aria-hidden="true" size={14} />
                </span>
                <span className="cg-stat-label">符号</span>
              </div>
              <div className="cg-stat-value">{fmtInt(status.symbols)}</div>
              <div className="cg-stat-sub">
                {status.files > 0 ? `约 ${(status.symbols / status.files).toFixed(1)} 个 / 文件` : '函数、类、变量等'}
              </div>
            </article>

            <article className="cg-stat" style={{ animationDelay: '120ms' }}>
              <div className="cg-stat-top">
                <span className="cg-stat-ico">
                  <Waypoints aria-hidden="true" size={14} />
                </span>
                <span className="cg-stat-label">依赖关系</span>
              </div>
              <div className="cg-stat-value">{fmtInt(status.edges)}</div>
              <div className="cg-stat-sub">
                图谱边 <i aria-hidden="true">·</i> 符号引用 {fmtInt(status.references)} 处
              </div>
            </article>

            <article
              className={cx('cg-stat', status.parseErrors > 0 || status.truncated ? 'is-warn' : 'is-ok')}
              style={{ animationDelay: '160ms' }}
            >
              <div className="cg-stat-top">
                <span className="cg-stat-ico">
                  {status.parseErrors > 0 || status.truncated ? <AlertTriangle aria-hidden="true" size={14} /> : <ShieldCheck aria-hidden="true" size={14} />}
                </span>
                <span className="cg-stat-label">解析健康</span>
              </div>
              <div className="cg-stat-value">{fmtInt(status.parseErrors)}</div>
              <div className="cg-stat-sub">
                {status.parseErrors > 0 ? '个解析告警' : '无解析告警'}
                <i aria-hidden="true">·</i>
                跳过 {fmtInt(status.skipped)} 个文件
              </div>
            </article>

            <article className="cg-stat is-save" style={{ animationDelay: '200ms' }}>
              <div className="cg-stat-top">
                <span className="cg-stat-ico">
                  <Zap aria-hidden="true" size={14} />
                </span>
                <span className="cg-stat-label">估算节省</span>
              </div>
              <div className="cg-stat-value">
                {fmtBig(status.usage.savedTokensEstimate)}
                <em className="cg-stat-unit">tokens</em>
              </div>
              <div className="cg-stat-sub">
                少读 {fmtBig(status.usage.savedChars)} 字符 <i aria-hidden="true">·</i> 按避免整文件读取估算
              </div>
            </article>
          </section>

          {/* 依赖图谱 */}
          <section className="cg-panel cg-graph-panel" aria-label="仓库依赖图谱">
            <div className="cg-panel-head cg-graph-head">
              <div>
                <h2>
                  <Network aria-hidden="true" size={15} />
                  仓库依赖图谱
                </h2>
                <p>
                  按目录聚类：每个节点是一个文件，连线表示导入或调用。悬停高亮一跳依赖，点击锁定文件详情，双击或点「以此节点聚焦」只看它和邻居。
                </p>
              </div>
              <div className="cg-graph-legend" aria-label="图例">
                <span className="cg-legend-item">
                  <i className="cg-legend-line is-import" aria-hidden="true" />
                  import
                </span>
                <span className="cg-legend-item">
                  <i className="cg-legend-line is-call" aria-hidden="true" />
                  call
                </span>
                <span className="cg-legend-item">
                  <i className="cg-legend-dot" aria-hidden="true" />
                  节点越大越核心
                </span>
              </div>
            </div>

            {(focusLabel || graphTruncated || graphTotalFiles > graphNodeCount) && (
              <div className="cg-graph-bar">
                {focusLabel && (
                  <div className="cg-focus-chip">
                    <Crosshair size={12} aria-hidden="true" />
                    <span className="cg-focus-label">聚焦</span>
                    <code className="mono" title={focusLabel}>
                      {focusLabel}
                    </code>
                    <button
                      type="button"
                      className="cg-focus-return"
                      disabled={graphLoading}
                      onClick={() => void onFocusNode(null)}
                    >
                      <RotateCcw size={11} aria-hidden="true" />
                      返回全局视野
                    </button>
                  </div>
                )}
                {(graphTruncated || (graphTotalFiles > graphNodeCount && graphNodeCount > 0)) && (
                  <Badge variant={graphTruncated ? 'warn' : 'outline'}>
                    {graphTruncated ? '视图已截断 · ' : ''}显示 {fmtInt(graphNodeCount)} / {fmtInt(Math.max(graphTotalFiles, graphNodeCount))} 个文件
                  </Badge>
                )}
              </div>
            )}

            {graphError ? (
              <ErrorBanner message={graphError} onRetry={() => void loadGraph(wsId, focusPath)} />
            ) : graph && graph.nodes.length > 0 ? (
              <GraphCanvas data={graph} loading={graphLoading} onFocusNode={onFocusNode} />
            ) : graphLoading || syncing ? (
              <GraphSkeleton />
            ) : (
              <EmptyState
                compact
                icon={<Network aria-hidden="true" size={24} />}
                title="图谱里还没有可以展示的文件"
                description="索引已完成，但没有返回任何节点。可以尝试增量同步或重建索引；如果仓库里只有被忽略的文件，也可能得到空图谱。"
                action={
                  <Button variant="secondary" size="sm" icon={<RefreshCw aria-hidden="true" size={13} />} onClick={() => void loadGraph(wsId, null)}>
                    重新加载图谱
                  </Button>
                }
              />
            )}

            <div className="cg-graph-foot">
              <span>
                <Info size={11} aria-hidden="true" />
                全局视野最多展示 80 个高核心度文件；聚焦时展示所选文件及其一跳邻居（depth=1）。图谱只读，不会改动源码。
              </span>
              {graphNodeCount > 0 && (
                <span className="mono">
                  {fmtInt(graphNodeCount)} nodes · {fmtInt(graphEdgeCount)} edges
                </span>
              )}
            </div>
          </section>

          {/* 检索 + 设置 */}
          <div className="cg-lower">
            <SearchPanel key={wsId} workspaceId={wsId} suggestions={suggestions} />
            <SettingsPanel status={status} onUpdate={onUpdateConfig} />
          </div>

          {/* 语言、用量与活动 */}
          <div className="cg-bottom">
            <section className="cg-panel cg-mini-card cg-lang-card" aria-label="语言构成">
              <div className="cg-mini-head">
                <h3>
                  <Layers aria-hidden="true" size={14} />
                  语言构成
                </h3>
                <span>{langInfo.kinds > 0 ? `${langInfo.kinds} 种语言` : '暂无统计'}</span>
              </div>
              {langInfo.total === 0 ? (
                <p className="cg-mini-empty">索引中还没有语言统计。</p>
              ) : (
                <ul className="cg-lang-list">
                  {langInfo.rows.map((l) => {
                    const pct = langInfo.total ? (l.count / langInfo.total) * 100 : 0;
                    return (
                      <li key={l.name} className={langClass(l.name)}>
                        <span className="cg-lang-name">
                          <i className="cg-lang-dot" aria-hidden="true" />
                          {languageLabel(l.name)}
                          <em className="mono">{fmtInt(l.count)}</em>
                        </span>
                        <span className="cg-lang-track" aria-hidden="true">
                          <i style={{ width: `${Math.max(2, pct)}%` }} />
                        </span>
                        <span className="cg-lang-pct mono">{pct >= 10 ? `${Math.round(pct)}%` : `${pct.toFixed(1)}%`}</span>
                      </li>
                    );
                  })}
                  {langInfo.rest > 0 && (
                    <li className="cg-lang-rest">
                      <span className="cg-lang-name">
                        <i className="cg-lang-dot" aria-hidden="true" />
                        其余语言
                        <em className="mono">{fmtInt(langInfo.rest)}</em>
                      </span>
                      <span className="cg-lang-track" aria-hidden="true">
                        <i style={{ width: `${Math.max(2, (langInfo.rest / langInfo.total) * 100)}%` }} />
                      </span>
                      <span className="cg-lang-pct mono">{Math.round((langInfo.rest / langInfo.total) * 100)}%</span>
                    </li>
                  )}
                </ul>
              )}
            </section>

            <section className="cg-panel cg-mini-card cg-usage-card" aria-label="索引使用统计">
              <div className="cg-mini-head">
                <h3>
                  <Gauge aria-hidden="true" size={14} />
                  索引使用
                </h3>
                <span>累计</span>
              </div>
              <div className="cg-usage-grid">
                {USAGE_CELLS.map((cell) => (
                  <div key={cell.key} className="cg-usage-cell" title={cell.hint}>
                    <strong className="mono">{fmtInt(status.usage[cell.key])}</strong>
                    <span>{cell.label}</span>
                  </div>
                ))}
              </div>
              <p className="cg-usage-note">
                <Zap size={11} aria-hidden="true" />
                <span>
                  已节省约 <strong>{fmtBig(status.usage.savedTokensEstimate)}</strong> tokens
                  <em>（按避免整文件读取估算，少读 {fmtBig(status.usage.savedChars)} 字符）</em>
                </span>
              </p>
            </section>

            <section className="cg-panel cg-mini-card cg-activity-card" aria-label="最近活动">
              <div className="cg-mini-head">
                <h3>
                  <History aria-hidden="true" size={14} />
                  最近活动
                </h3>
                <span>{activity.length > 0 ? `最近 ${activity.length} 条` : '新 → 旧'}</span>
              </div>
              {activity.length === 0 ? (
                <div className="cg-activity-empty">
                  <Activity size={18} aria-hidden="true" />
                  <span>还没有活动记录。Agent 检索代码、查询引用或同步索引后，事件会出现在这里。</span>
                </div>
              ) : (
                <ol className="cg-activity">
                  {activity.map((a, i) => {
                    const meta = activityMeta(a.kind);
                    return (
                      <li key={`${a.at}-${i}`} className={cx('cg-act', `is-${meta.tone}`)}>
                        <span className="cg-act-dot" title={meta.label} aria-hidden="true">
                          {meta.icon}
                        </span>
                        <div className="cg-act-body">
                          <div className="cg-act-head">
                            <span className="cg-act-kind">{meta.label}</span>
                            <time dateTime={a.at} title={fullTime(a.at)}>
                              {timeAgo(a.at)}
                            </time>
                          </div>
                          <p className="cg-act-text" title={a.text}>
                            {a.text}
                          </p>
                        </div>
                      </li>
                    );
                  })}
                </ol>
              )}
            </section>
          </div>

          <p className="cg-footnote">
            <span>
              <ShieldCheck size={11} aria-hidden="true" /> 代码图谱全程在本机运行，不发起任何外部请求，也不会修改你的源码。
            </span>
            <span className="mono">workspace · {status.workspaceId}</span>
          </p>
        </>
      )}
    </div>
  );
}
