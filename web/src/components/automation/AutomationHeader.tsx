import type { ReactNode } from 'react';
import '../../styles/automation.css';

export interface AutomationHeaderProps {
  title: string;
  description: ReactNode;
  actions?: ReactNode;
  aside?: ReactNode;
}

/**
 * 自动化页头部：定时任务的标题、操作区与概览。
 * 顶部操作栏只在存在 actions 时渲染，避免出现空壳。
 */
export function AutomationHeader({ title, description, actions, aside }: AutomationHeaderProps) {
  return (
    <header className="auto-hero">
      {actions && (
        <div className="auto-hero-top">
          <div className="auto-hero-actions">{actions}</div>
        </div>
      )}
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
