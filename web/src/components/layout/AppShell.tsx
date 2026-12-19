import type { ReactNode } from 'react';
import {
  Bot,
  Cpu,
  MessageSquare,
  Moon,
  Plug,
  Settings,
  Sparkles,
  SquareKanban,
  Sun,
} from 'lucide-react';
import type { RouteName } from '../../router';
import { navigate } from '../../router';
import { useTheme } from '../../hooks/useTheme';
import { cx } from '../../lib/cx';

interface NavItem {
  name: RouteName;
  label: string;
  icon: ReactNode;
  hint: string;
}

const NAV_ITEMS: NavItem[] = [
  { name: 'chat', label: '对话', hint: '与 Agent 的全自动会话', icon: <MessageSquare size={17} /> },
  { name: 'board', label: '看板', hint: '任务与人工状态标签', icon: <SquareKanban size={17} /> },
  { name: 'agents', label: 'Agent', hint: '角色、模型与技能编排', icon: <Bot size={17} /> },
  { name: 'models', label: '模型', hint: '模型配置与全局默认', icon: <Cpu size={17} /> },
  { name: 'skills', label: 'Skills', hint: '技能目录与全局开关', icon: <Sparkles size={17} /> },
  { name: 'mcp', label: 'MCP', hint: 'MCP 服务托管与日志', icon: <Plug size={17} /> },
  { name: 'settings', label: '设置', hint: 'Worktree 根目录、外观与关于', icon: <Settings size={17} /> },
];

export interface AppShellProps {
  routeName: RouteName;
  children: ReactNode;
}

/** 应用外框：左侧固定导航 + 右侧页面内容 */
export function AppShell({ routeName, children }: AppShellProps) {
  const { theme, toggleTheme } = useTheme();

  return (
    <div className="app-shell">
      <aside className="app-sidebar" aria-label="主导航">
        <button type="button" className="brand" onClick={() => navigate('/chat')} title="StarUp 2.0">
          <span className="brand-mark" aria-hidden="true">
            <Sparkles size={17} strokeWidth={2.2} />
          </span>
          <span className="brand-text">
            <span className="brand-name">StarUp</span>
            <span className="brand-sub">2.0 · CONSOLE</span>
          </span>
        </button>

        <nav className="app-nav" aria-label="页面">
          <div className="nav-section-label">工作台</div>
          {NAV_ITEMS.slice(0, 2).map((item) => (
            <NavButton key={item.name} item={item} active={routeName === item.name} />
          ))}
          <div className="nav-section-label">编排</div>
          {NAV_ITEMS.slice(2).map((item) => (
            <NavButton key={item.name} item={item} active={routeName === item.name} />
          ))}
        </nav>

        <div className="app-sidebar-foot">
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
            <span className="mono">v2.0</span>
          </div>
        </div>
      </aside>

      <main className="app-main">{children}</main>
    </div>
  );
}

function NavButton({ item, active }: { item: NavItem; active: boolean }) {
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
      {active && <span className="nav-active-bar" aria-hidden="true" />}
    </button>
  );
}
