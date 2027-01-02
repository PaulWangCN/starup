import { useEffect, useRef, useState, type ReactNode } from 'react';
import {
  Bell,
  BellRing,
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
import { setAttentionCount } from '../../lib/attention';
import {
  browserNotificationSupported,
  collectBrowserInboxItems,
  currentNotificationPermission,
  decideBrowserNotifications,
  readBrowserNotifyEnabled,
  requestBrowserNotificationPermission,
  showBrowserNotification,
  writeBrowserNotifyEnabled,
} from '../../lib/browserNotify';
import { useToast } from '../ToastProvider';
import { UpdatePill } from '../update/UpdatePill';
import { useUpdate } from '../update/UpdateProvider';
import { DesktopCompanion } from '../desktop/DesktopCompanion';
import { DesktopTitleBar } from './DesktopTitleBar';
import { QuotaStrip } from './QuotaStrip';

interface NavItem {
  name: RouteName;
  label: string;
  icon: ReactNode;
  hint: string;
}

const NAV_ITEMS: NavItem[] = [
  { name: 'chat', label: '对话', hint: '与总控助手的研发对话，需要时自动生成专家，敏感动作先问你', icon: <MessageSquare aria-hidden="true" size={17} /> },
  { name: 'tasks', label: '任务', hint: '任务计划、执行进度与人工验收', icon: <SquareKanban aria-hidden="true" size={17} /> },
  { name: 'inbox', label: '收件箱', hint: '所有需要你决定和验收的事', icon: <Inbox aria-hidden="true" size={17} /> },
  { name: 'schedules', label: '自动化', hint: '定时任务：让总控助手按你的节奏自动巡检、汇报与开发', icon: <CalendarClock aria-hidden="true" size={17} /> },
  { name: 'capabilities', label: '能力', hint: '按需接入扩展与治理工具：MCP、Hooks、代码图谱、记忆、用量与可靠性', icon: <LayoutGrid aria-hidden="true" size={17} /> },
  { name: 'settings', label: '设置', hint: '模型、外观、自主权与工作区', icon: <Settings aria-hidden="true" size={17} /> },
];

/** 归属「能力」一级入口的页面：扩展连接、代码图谱与治理洞察。 */
const CAPABILITY_ROUTE_NAMES: RouteName[] = [
  'mcp',
  'hooks',
  'codegraph',
  'memory',
  'usage',
  'reliability',
  'knowledge',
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
  const toast = useToast();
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
  // 浏览器通知仅非桌面端可用；偏好默认 off，持久化在 localStorage['starup.browserNotify']
  const [browserNotifyOn, setBrowserNotifyOn] = useState<boolean>(() => !desktop && readBrowserNotifyEnabled());
  const browserNotifyOnRef = useRef(browserNotifyOn);
  browserNotifyOnRef.current = browserNotifyOn;
  // 已见 key 集合：会话内存即可；null 表示尚未建立基线（首个快照只建基线、不补弹旧事项）
  const seenKeysRef = useRef<Set<string> | null>(null);

  const applyBrowserNotifications = (view: unknown) => {
    const items = collectBrowserInboxItems(view);
    if (seenKeysRef.current === null) {
      // 首个快照只建立基线，避免打开页面时把已有待处理事项全部通知一遍
      seenKeysRef.current = new Set(
        decideBrowserNotifications([], items, { hidden: false, enabled: false, permission: 'default' }).nextSeenKeys,
      );
      return;
    }
    const decision = decideBrowserNotifications(seenKeysRef.current, items, {
      hidden: document.visibilityState === 'hidden',
      enabled: !desktop && browserNotifyOnRef.current,
      permission: currentNotificationPermission(),
    });
    seenKeysRef.current = new Set(decision.nextSeenKeys);
    for (const item of decision.notifications) showBrowserNotification(item);
  };

  const loadInbox = async () => {
    try {
      const res = await api.getInbox();
      setInboxCount(res.total);
      // 标题栏计数（App.tsx 订阅同一份内存状态，不重复轮询）
      setAttentionCount(res.total);
      if (!desktop) applyBrowserNotifications(res);
    } catch {
      /* 角标失败不打扰主流程 */
    }
  };

  const toggleBrowserNotify = async () => {
    if (browserNotifyOn) {
      writeBrowserNotifyEnabled(false);
      browserNotifyOnRef.current = false;
      setBrowserNotifyOn(false);
      toast.info('已关闭浏览器通知');
      return;
    }
    if (!browserNotificationSupported()) {
      toast.error('当前浏览器不支持系统通知，无法开启浏览器通知');
      return;
    }
    let permission = currentNotificationPermission();
    if (permission === 'default') {
      permission = await requestBrowserNotificationPermission();
    }
    if (permission === 'denied') {
      toast.error('浏览器已拒绝通知权限，请在地址栏的站点设置中允许通知后重试');
      return;
    }
    if (permission !== 'granted') {
      toast.error('未能获得通知权限，浏览器通知未开启');
      return;
    }
    writeBrowserNotifyEnabled(true);
    browserNotifyOnRef.current = true;
    setBrowserNotifyOn(true);
    toast.success('已开启浏览器通知：窗口在后台时，新的待处理事项会弹出系统通知');
  };

  useEffect(() => {
    void loadInbox();
    // 版本号由后端统一提供，避免侧栏硬编码在发版后过时
    void api
      .getSettings()
      .then((info) => setVersion(info.version || ''))
      .catch(() => undefined);
    const timer = window.setInterval(() => {
      // 浏览器通知开启时，页面隐藏期间也要继续拉取才能感知新事项；否则沿用原有行为
      if (document.visibilityState !== 'hidden' || (!desktop && browserNotifyOnRef.current)) void loadInbox();
    }, 8000);
    return () => window.clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 回到前台时刷新并收敛已见集合，避免隐藏期间积压的事项在可见后补弹
  useEffect(() => {
    if (desktop) return;
    const onVisibilityChange = () => {
      if (document.visibilityState !== 'hidden') void loadInbox();
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => document.removeEventListener('visibilitychange', onVisibilityChange);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [desktop]);

  useInvalidate(['inbox', 'tasks', 'workflow', 'approvals'], () => void loadInbox());

  // 桌面端原生菜单 / 托盘命令：订阅一次，卸载时取消订阅
  useEffect(() => {
    const bridge = getDesktopBridge();
    if (!bridge) return;
    let unsubscribe: (() => void) | undefined;
    try {
      unsubscribe = bridge.onCommand((command) => {
        if (command.startsWith('open-task:')) {
          // 桌面通知点击直达任务主页
          const taskId = command.slice('open-task:'.length).trim();
          if (taskId) navigate(`/tasks/${encodeURIComponent(taskId)}`);
        } else if (command.startsWith('open-session:')) {
          // 桌面通知点击直达对话会话
          const sessionId = command.slice('open-session:'.length).trim();
          if (sessionId) navigate(`/chat/${encodeURIComponent(sessionId)}`);
        } else if (command === 'open-settings') navigate('/settings');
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
        <button type="button" className="brand" onClick={() => navigate('/chat')} title="StarUp">
          <span className="brand-mark" aria-hidden="true">
            S
          </span>
          <span className="brand-text">
            <span className="brand-name">StarUp</span>
            <span className="brand-sub">{desktop ? 'DESKTOP' : 'CONSOLE'}</span>
          </span>
        </button>

        <nav className="app-nav" aria-label="页面">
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
          {!desktop && (
            <button
              type="button"
              className={cx('theme-toggle', 'notify-toggle', browserNotifyOn && 'is-on')}
              onClick={() => void toggleBrowserNotify()}
              title={
                browserNotifyOn
                  ? '浏览器通知已开启：点击关闭；窗口在后台时新的待处理事项会弹出系统通知'
                  : '浏览器通知已关闭：点击开启；开启后窗口在后台时新的待处理事项会弹出系统通知'
              }
              aria-label={browserNotifyOn ? '关闭浏览器通知' : '开启浏览器通知'}
              aria-pressed={browserNotifyOn}
            >
              <span className="theme-toggle-icon" aria-hidden="true">
                {browserNotifyOn ? <BellRing aria-hidden="true" size={15} /> : <Bell aria-hidden="true" size={15} />}
              </span>
              <span className="theme-toggle-label">浏览器通知</span>
              <span className="theme-toggle-state">{browserNotifyOn ? 'ON' : 'OFF'}</span>
            </button>
          )}
          <QuotaStrip />
          <button
            type="button"
            className="theme-toggle"
            onClick={toggleTheme}
            title={theme === 'dark' ? '切换到浅色主题' : '切换到深色主题'}
            aria-label={theme === 'dark' ? '切换到浅色主题' : '切换到深色主题'}
          >
            <span className="theme-toggle-icon" aria-hidden="true">
              {theme === 'dark' ? <Moon aria-hidden="true" size={15} /> : <Sun aria-hidden="true" size={15} />}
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
