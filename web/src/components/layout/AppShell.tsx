import { useEffect, useRef, useState, type ReactNode } from 'react';
import {
  Activity,
  Bot,
  Brain,
  CalendarClock,
  ChartNoAxesColumn,
  FlaskConical,
  Inbox,
  Network,
  Cpu,
  MessageSquare,
  Moon,
  MoonStar,
  Plug,
  RefreshCw,
  Settings,
  Sparkles,
  SquareKanban,
  Sun,
  Webhook,
} from 'lucide-react';
import type { RouteName } from '../../router';
import { navigate } from '../../router';
import { useTheme } from '../../hooks/useTheme';
import { cx } from '../../lib/cx';
import { api } from '../../api';
import { useInvalidate } from '../../lib/events';
import { getDesktopBridge, markPendingNewChat, requestNewChat } from '../../lib/desktop';
import { UpdatePill } from '../update/UpdatePill';
import { useUpdate } from '../update/UpdateProvider';

interface NavItem {
  name: RouteName;
  label: string;
  icon: ReactNode;
  hint: string;
}

const NAV_ITEMS: NavItem[] = [
  { name: 'chat', label: '对话', hint: '与 Agent 的研发对话，敏感动作先问你', icon: <MessageSquare size={17} /> },
  { name: 'inbox', label: '收件箱', hint: '所有需要你决定和验收的事', icon: <Inbox size={17} /> },
  { name: 'board', label: '看板', hint: '团队任务总览：阶段、进展、是否在等你', icon: <SquareKanban size={17} /> },
  { name: 'night', label: '夜航', hint: '到点自动开工，早上直接看结果与待办', icon: <MoonStar size={17} /> },
  { name: 'schedules', label: '定时任务', hint: '让 Agent 按你的节奏自动巡检、汇报与开发', icon: <CalendarClock size={17} /> },
  { name: 'agents', label: 'Agent', hint: '角色、模型与技能编排', icon: <Bot size={17} /> },
  { name: 'models', label: '模型', hint: '模型配置与全局默认', icon: <Cpu size={17} /> },
  { name: 'codegraph', label: '代码图谱', hint: '本地代码索引、依赖图谱与符号检索：让 Agent 先看地图，再读代码', icon: <Network size={17} /> },
  { name: 'skills', label: 'Skills', hint: '技能目录与全局开关', icon: <Sparkles size={17} /> },
  { name: 'mcp', label: 'MCP', hint: 'MCP 服务托管与日志', icon: <Plug size={17} /> },
  { name: 'settings', label: '设置', hint: '自动化权限、外观与高级选项', icon: <Settings size={17} /> },
  { name: 'memory', label: '记忆', hint: '长期记忆库：团队约定、决策与踩坑经验', icon: <Brain size={17} /> },
  { name: 'usage', label: '用量', hint: '模型调用账本、token 消耗与成本估算', icon: <ChartNoAxesColumn size={17} /> },
  { name: 'reliability', label: '可靠性', hint: '任务级 Trace、失败归因与运行质量指标', icon: <Activity size={17} /> },
  { name: 'evals', label: '评测', hint: '失败样本沉淀、回归评测与升级门禁', icon: <FlaskConical size={17} /> },
  { name: 'iteration', label: '自迭代', hint: '绑定源码仓库，让 StarUp 改进自己', icon: <RefreshCw size={17} /> },
  { name: 'hooks', label: 'Hooks', hint: '工作区生命周期钩子：工具前后与会话起止时执行你显式授权的命令', icon: <Webhook size={17} /> },
];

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
  const desktop = getDesktopBridge() !== null;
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
    <div className="app-shell">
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
          {NAV_ITEMS.slice(0, 5).map((item) => (
            <NavButton key={item.name} item={item} active={routeName === item.name || (item.name === 'board' && routeName === 'tasks')} badge={item.name === 'inbox' ? inboxCount : 0} />
          ))}
          <div className="nav-section-label">编排</div>
          {NAV_ITEMS.slice(5, 11).map((item) => (
            <NavButton key={item.name} item={item} active={routeName === item.name} />
          ))}
          <div className="nav-section-label">洞察</div>
          {NAV_ITEMS.slice(11).map((item) => (
            <NavButton key={item.name} item={item} active={routeName === item.name} />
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
