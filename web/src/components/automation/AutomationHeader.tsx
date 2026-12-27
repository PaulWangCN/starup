import type { ReactNode } from 'react';
import { CalendarClock, MoonStar } from 'lucide-react';
import { cx } from '../../lib/cx';
import '../../styles/automation.css';

export type AutomationTab = 'schedules' | 'night';

export interface AutomationHeaderProps {
  /** 当前所在页，仅影响二级切换的高亮 */
  active: AutomationTab;
  title: string;
  description: ReactNode;
  actions?: ReactNode;
  aside?: ReactNode;
}

const TABS: Array<{ key: AutomationTab; href: string; label: string; icon: ReactNode }> = [
  { key: 'schedules', href: '#/schedules', label: '定时任务', icon: <CalendarClock size={15} aria-hidden="true" /> },
  { key: 'night', href: '#/night', label: '夜航', icon: <MoonStar size={15} aria-hidden="true" /> },
];

/**
 * 自动化页共享头部：定时任务 / 夜航 共用同一套标题、操作区与二级切换。
 * 两个页面各自保留原路由与逻辑，只把头部换成这个组件，视觉上成为同一模块的两页。
 */
export function AutomationHeader({ active, title, description, actions, aside }: AutomationHeaderProps) {
  return (
    <header className="auto-hero">
      <div className="auto-hero-top">
        <nav className="auto-tabs" aria-label="自动化">
          {TABS.map((tab) => (
            <a
              key={tab.key}
              href={tab.href}
              className={cx('auto-tab', active === tab.key && 'is-active')}
              aria-current={active === tab.key ? 'page' : undefined}
            >
              {tab.icon}
              <span>{tab.label}</span>
            </a>
          ))}
        </nav>
        {actions && <div className="auto-hero-actions">{actions}</div>}
      </div>
      <div className="auto-hero-body">
        <div className="auto-hero-copy">
          <h1 className="auto-title">{title}</h1>
          <p className="auto-desc">{description}</p>
        </div>
        {aside && <div className="auto-hero-aside">{aside}</div>}
      </div>
    </header>
  );
}
