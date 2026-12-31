import { lazy, Suspense, useEffect, useRef, type ReactNode } from 'react';
import {
  Activity,
  BookmarkCheck,
  Brain,
  ChartNoAxesColumn,
  Network,
  Plug,
  RefreshCw,
  Sparkles,
  Webhook,
} from 'lucide-react';
import { navigate, type RouteName } from '../router';
import { cx } from '../lib/cx';
import '../styles/capabilities.css';

// 子页面按需加载：每个能力页单独成 chunk，避免首屏把 7 个能力页全打进能力页主 chunk。
const McpPage = lazy(() => import('./McpPage').then((m) => ({ default: m.McpPage })));
const HooksPage = lazy(() => import('./HooksPage').then((m) => ({ default: m.HooksPage })));
const CodeGraphPage = lazy(() => import('./CodeGraphPage').then((m) => ({ default: m.CodeGraphPage })));
const MemoryPage = lazy(() => import('./MemoryPage').then((m) => ({ default: m.MemoryPage })));
const UsagePage = lazy(() => import('./UsagePage').then((m) => ({ default: m.UsagePage })));
const ReliabilityPage = lazy(() => import('./ReliabilityPage').then((m) => ({ default: m.ReliabilityPage })));
const SelfIterationPage = lazy(() => import('./SelfIterationPage').then((m) => ({ default: m.SelfIterationPage })));
const SearchCachePage = lazy(() => import('./SearchCachePage').then((m) => ({ default: m.SearchCachePage })));

type CapabilityId = 'mcp' | 'hooks' | 'codegraph' | 'memory' | 'usage' | 'reliability' | 'iteration' | 'searchcache';

interface CapabilityItem {
  id: CapabilityId;
  label: string;
  hint: string;
  icon: ReactNode;
}

interface CapabilityGroup {
  id: string;
  label: string;
  items: CapabilityItem[];
}

/**
 * 能力页二级菜单：分组只按「用户为什么来这里」组织——
 * 扩展（接外部能力）、代码与记忆（让总控更懂仓库）、洞察与治理（复盘与改进）。
 * 菜单项 id 同时是 hash 路由名（#/mcp、#/hooks…），原独立地址保持可直接访问。
 */
const CAPABILITY_GROUPS: CapabilityGroup[] = [
  {
    id: 'extend',
    label: '扩展',
    items: [
      { id: 'mcp', label: 'MCP', hint: '托管 MCP 服务，把外部工具与数据源接入 Agent。', icon: <Plug size={15} aria-hidden="true" /> },
      {
        id: 'hooks',
        label: 'Hooks',
        hint: '在工具调用前后或会话起止时，执行你显式授权的命令。',
        icon: <Webhook size={15} aria-hidden="true" />,
      },
    ],
  },
  {
    id: 'code',
    label: '代码与记忆',
    items: [
      {
        id: 'codegraph',
        label: '代码图谱',
        hint: '本地代码索引、依赖图与符号检索，支持修改影响面分析与按需取用代码。',
        icon: <Network size={15} aria-hidden="true" />,
      },
      { id: 'memory', label: '记忆', hint: '查看长期记忆库：项目约定、关键决策与踩坑经验。', icon: <Brain size={15} aria-hidden="true" /> },
    ],
  },
  {
    id: 'insight',
    label: '洞察与治理',
    items: [
      { id: 'usage', label: '用量与成本', hint: '查看模型调用账本、token 消耗与成本估算。', icon: <ChartNoAxesColumn size={15} aria-hidden="true" /> },
      { id: 'reliability', label: '可靠性', hint: '任务级 Trace、失败归因与运行质量指标。', icon: <Activity size={15} aria-hidden="true" /> },
      { id: 'iteration', label: '自迭代', hint: '审阅习惯偏好与源码进化建议，让 StarUp 慢慢更懂你。', icon: <RefreshCw size={15} aria-hidden="true" /> },
      {
        id: 'searchcache',
        label: '搜索缓存',
        hint: '本地联网搜索缓存：查看缓存结果集与结果项状态，支持复核、标失效与删除。',
        icon: <BookmarkCheck size={15} aria-hidden="true" />,
      },
    ],
  },
];

/** 能力页壳承接的路由名：`#/capabilities` 之外，各子页的原地址也直接落在壳里。 */
const CAPABILITY_ROUTE_NAMES: RouteName[] = ['mcp', 'hooks', 'codegraph', 'memory', 'usage', 'reliability', 'iteration', 'searchcache'];

/** 路由名 → 当前选中的二级菜单项；`#/capabilities`（入口）默认落到 MCP。 */
function activeCapabilityOf(routeName: RouteName | undefined): CapabilityId {
  if (!routeName || routeName === 'capabilities') return 'mcp';
  return CAPABILITY_ROUTE_NAMES.includes(routeName) ? (routeName as CapabilityId) : 'mcp';
}

function CapabilityFallback() {
  return (
    <div className="page-loading cap-loading" role="status" aria-live="polite">
      <span className="page-loading-spinner" aria-hidden="true" />
      <span>页面加载中…</span>
    </div>
  );
}

/**
 * 主导航一级入口「能力」：左侧分组二级菜单 + 右侧内容区，布局与交互与设置页一致。
 * 路由即菜单项：点击菜单调用 navigate(#/mcp…)；从 App 传入的 routeName 决定选中项与内容。
 */
export function CapabilitiesPage({ routeName }: { routeName?: RouteName } = {}) {
  const active = activeCapabilityOf(routeName);
  const pageRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const navRef = useRef<HTMLElement | null>(null);
  const navItemRefs = useRef<Partial<Record<CapabilityId, HTMLButtonElement | null>>>({});

  // 切换二级菜单后，右侧内容区滚动回顶部。
  // 宽屏滚动容器是 .cap-content；窄屏（<=900px）页面整体滚动，需要同时复位 .capabilities-page。
  useEffect(() => {
    const el = contentRef.current;
    if (el) {
      if (typeof el.scrollTo === 'function') el.scrollTo({ top: 0 });
      else el.scrollTop = 0;
    }
    const pageEl = pageRef.current;
    if (pageEl) {
      if (typeof pageEl.scrollTo === 'function') pageEl.scrollTo({ top: 0 });
      else pageEl.scrollTop = 0;
    }
  }, [active]);

  // 窄屏横向二级菜单：把选中项滚入可视区域。
  useEffect(() => {
    const nav = navRef.current;
    const item = navItemRefs.current[active];
    if (!nav || !item) return;
    const navRect = nav.getBoundingClientRect();
    const itemRect = item.getBoundingClientRect();
    if (itemRect.left < navRect.left) nav.scrollLeft += itemRect.left - navRect.left - 12;
    else if (itemRect.right > navRect.right) nav.scrollLeft += itemRect.right - navRect.right + 12;
  }, [active]);

  return (
    <div className="page capabilities-page" ref={pageRef}>
      <div className="page-head">
        <div className="page-head-main">
          <div className="page-title-row">
            <span className="page-title-icon" aria-hidden="true">
              <Sparkles size={18} />
            </span>
            <h1 className="page-title">能力</h1>
          </div>
          <p className="page-desc">
            默认就能开工，不必先配置——总控会自动选模型、拆任务、按需生成专家。这里按需接入扩展、代码索引与治理工具，打开什么，才需要关心什么。
          </p>
        </div>
      </div>

      <div className="cap-layout">
        <nav className="cap-nav" aria-label="能力分区" ref={navRef}>
          {CAPABILITY_GROUPS.map((group) => (
            <div className="cap-nav-group" key={group.id}>
              <div className="cap-nav-group-label">{group.label}</div>
              <div className="cap-nav-items">
                {group.items.map((item) => {
                  const isActive = item.id === active;
                  return (
                    <button
                      key={item.id}
                      ref={(el) => {
                        navItemRefs.current[item.id] = el;
                      }}
                      type="button"
                      className={cx('cap-nav-item', isActive && 'is-active')}
                      aria-current={isActive ? 'true' : undefined}
                      title={item.hint}
                      onClick={() => navigate(`/${item.id}`)}
                    >
                      <span className="cap-nav-icon" aria-hidden="true">
                        {item.icon}
                      </span>
                      <span className="cap-nav-label">{item.label}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          ))}
        </nav>

        <div className="cap-content" ref={contentRef}>
          <div className="cap-panel">
            <Suspense fallback={<CapabilityFallback />}>
              {active === 'mcp' && <McpPage embedded />}
              {active === 'hooks' && <HooksPage embedded />}
              {active === 'codegraph' && <CodeGraphPage embedded />}
              {active === 'memory' && <MemoryPage embedded />}
              {active === 'usage' && <UsagePage embedded />}
              {active === 'reliability' && <ReliabilityPage embedded />}
              {active === 'iteration' && <SelfIterationPage embedded />}
              {active === 'searchcache' && <SearchCachePage embedded />}
            </Suspense>
          </div>
        </div>
      </div>
    </div>
  );
}
