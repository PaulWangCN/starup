import { useEffect, useRef, useState, type ReactNode } from 'react';
import {
  CalendarClock,
  Inbox,
  LayoutGrid,
  MessageSquare,
  Moon,
  Settings,
  SquareKanban,
  Sun,
} from 'lucide-react';
import type { RouteName } from '../../router';
import { navigate } from '../../router';
import { useTheme } from '../../hooks/useTheme';
import { cx } from '../../lib/cx';
import { api } from '../../api';
import { useInvalidate } from '../../lib/events';
import { getDesktopBridge, hasDesktopTitleBar, markPendingNewChat, requestNewChat } from '../../lib/desktop';
import { UpdatePill } from '../update/UpdatePill';
import { useUpdate } from '../update/UpdateProvider';
import { DesktopCompanion } from '../desktop/DesktopCompanion';
import { DesktopTitleBar } from './DesktopTitleBar';

interface NavItem {
  name: RouteName;
  label: string;
  icon: ReactNode;
  hint: string;
}

const NAV_ITEMS: NavItem[] = [
  { name: 'chat', label: '对话', hint: '与总控助手的研发对话，需要时自动生成专家，敏感动作先问你', icon: <MessageSquare size={17} /> },
  { name: 'tasks', label: '任务', hint: '任务计划、执行进度与人工验收', icon: <SquareKanban size={17} /> },
  { name: 'inbox', label: '收件箱', hint: '所有需要你决定和验收的事', icon: <Inbox size={17} /> },
  { name: 'schedules', label: '自动化', hint: '定时任务：让总控助手按你的节奏自动巡检、汇报与开发', icon: <CalendarClock size={17} /> },
  { name: 'capabilities', label: '能力', hint: '按需接入扩展与治理工具：MCP、Hooks、代码图谱、记忆、用量、可靠性与评测', icon: <LayoutGrid size={17} /> },
  { name: 'settings', label: '设置', hint: '模型、外观、自主权与工作区', icon: <Settings size={17} /> },
];

/** 归属「能力」一级入口的页面：扩展连接、代码图谱与治理洞察。 */
const CAPABILITY_ROUTE_NAMES: RouteName[] = [
  'mcp',
  'hooks',
  'codegraph',
  'memory',
  'usage',
  'reliability',
  'evals',
  'iteration',
];

/** 仍由「设置」承载的管理页（模型），以及由「任务」覆盖的看板路由。 */
const SETTINGS_ROUTE_NAMES: RouteName[] = ['models'];
const TASK_ROUTE_NAMES: RouteName[] = ['board'];

function isNavItemActive(item: NavItem, routeName: RouteName): boolean {
  if (item.name === 'capabilities') return routeName === 'capabilities' || CAPABILITY_ROUTE_NAMES.includes(routeName);
  if (item.name === 'tasks') return routeName === 'tasks' || TASK_ROUTE_NAMES.includes(routeName);
  if (item.name === 'settings') return routeName === 'settings' || SETTINGS_ROUTE_NAMES.includes(routeName);
  return routeName === item.name;
}

export interface AppShellProps {
  routeName: RouteName;
  children: ReactNode;
}

/** 应用外框：左侧固定导航 + 右侧页面内容 */
export function AppShell({ routeName, children }: AppShellProps) {
  const { theme, toggleTheme } = useTheme();
  const update = useUpdate();
  // 菜单命令只在挂载时订阅一次；用 ref 读取最新的更新上下文，避免因状态变化反复重订阅。
  const updateRef = useRef(update);
  updateRef.current = update;
  const [inboxCount, setInboxCount] = useState(0);
  const [version, setVersion] = useState('');
  const bridge = getDesktopBridge();
  const desktop = bridge !== null;
  const customTitleBar = hasDesktopTitleBar(bridge);
  const routeRef = useRef(routeName);
  routeRef.current = routeName;

  const loadInbox = async () => {
    try {
      const res = await api.getInbox();
      setInboxCount(res.total);
    } catch {
      /* 角标失败不打扰主流程 */
    }
  };

  useEffect(() => {
    void loadInbox();
    // 版本号由后端统一提供，避免侧栏硬编码在发版后过时
    void api
      .getSettings()
      .then((info) => setVersion(info.version || ''))
      .catch(() => undefined);
    const timer = window.setInterval(() => {
      if (document.visibilityState !== 'hidden') void loadInbox();
    }, 8000);
    return () => window.clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useInvalidate(['inbox', 'tasks', 'workflow', 'approvals'], () => void loadInbox());

  // 桌面端原生菜单 / 托盘命令：订阅一次，卸载时取消订阅
  useEffect(() => {
    const bridge = getDesktopBridge();
    if (!bridge) return;
    let unsubscribe: (() => void) | undefined;
    try {
      unsubscribe = bridge.onCommand((command) => {
        if (command === 'open-settings') navigate('/settings');
        else if (command === 'open-inbox') navigate('/inbox');
        else if (command === 'open-models') navigate('/models');
        else if (command === 'show-update') {
          // 主进程已发起检查，这里只负责打开更新中心，不重复检查。
          updateRef.current?.openPanel();
        } else if (command === 'check-updates') {
          // 菜单「检查更新…」：打开更新中心并发起一次手动检查。
          void updateRef.current?.checkNow();
        } else if (command === 'new-chat') {
          if (routeRef.current === 'chat') {
            // 已在对话页：hash 不会变化，直接通知已挂载的 ChatPage 打开新建弹窗
            requestNewChat();
          } else {
            // 其它页面：写入标记再跳转，ChatPage 挂载时消费标记
            markPendingNewChat();
            navigate('/chat');
          }
        }
      });
    } catch {
      /* preload 订阅失败时不影响主界面使用 */
    }
    return () => {
      if (typeof unsubscribe !== 'function') return;
      try {
        unsubscribe();
      } catch {
        /* 忽略卸载阶段的桥异常 */
      }
    };
  }, []);

  return (
    <div
      className={cx(
        'app-shell',
        customTitleBar && 'has-desktop-titlebar',
        customTitleBar && bridge ? `desktop-platform-${bridge.platform}` : null
      )}
    >
      {customTitleBar && bridge && <DesktopTitleBar version={version} />}
      {/* 桌面顺手包：仅在桌面桥可用时上报运行中任务数与收件箱快照（不渲染 UI） */}
      <DesktopCompanion />
      <aside className="app-sidebar" aria-label="主导航">
        <button type="button" className="brand" onClick={() => navigate('/chat')} title={`StarUp${version ? ` ${version}` : ''}`}>
          <span className="brand-mark" aria-hidden="true">
            S
          </span>
          <span className="brand-text">
            <span className="brand-name">StarUp</span>
            <span className="brand-sub">{version ? `v${version} · ${desktop ? 'DESKTOP' : 'CONSOLE'}` : desktop ? 'DESKTOP' : 'CONSOLE'}</span>
          </span>
        </button>

        <nav className="app-nav" aria-label="页面">
          <div className="nav-section-label">工作台</div>
          {NAV_ITEMS.map((item) => (
            <NavButton
              key={item.name}
              item={item}
              active={isNavItemActive(item, routeName)}
              badge={item.name === 'inbox' ? inboxCount : 0}
            />
          ))}
        </nav>

        <div className="app-sidebar-foot">
          <UpdatePill />
          <button
            type="button"
            className="theme-toggle"
            onClick={toggleTheme}
            title={theme === 'dark' ? '切换到浅色主题' : '切换到深色主题'}
            aria-label={theme === 'dark' ? '切换到浅色主题' : '切换到深色主题'}
          >
            <span className="theme-toggle-icon" aria-hidden="true">
              {theme === 'dark' ? <Moon size={15} /> : <Sun size={15} />}
            </span>
            <span className="theme-toggle-label">{theme === 'dark' ? '深色' : '浅色'}</span>
            <span className="theme-toggle-state">{theme === 'dark' ? 'DARK' : 'LIGHT'}</span>
          </button>
          <div className="app-sidebar-meta">
            <span className="local-dot" aria-hidden="true" />
            <span>本机单用户</span>
            <span className="meta-sep">·</span>
            <span className="mono">{version ? `v${version}` : '—'}</span>
          </div>
        </div>
      </aside>

      <main className="app-main">{children}</main>
    </div>
  );
}

function NavButton({ item, active, badge = 0 }: { item: NavItem; active: boolean; badge?: number }) {
  return (
    <button
      type="button"
      className={cx('nav-item', active && 'is-active')}
      aria-current={active ? 'page' : undefined}
      title={item.hint}
      onClick={() => navigate(`/${item.name}`)}
    >
      <span className="nav-icon" aria-hidden="true">
        {item.icon}
      </span>
      <span className="nav-label">{item.label}</span>
      {badge > 0 && (
        <span className="nav-badge" aria-label={`${badge} 件待处理`}>
          {badge > 99 ? '99+' : badge}
        </span>
      )}
      {active && <span className="nav-active-bar" aria-hidden="true" />}
    </button>
  );
}
