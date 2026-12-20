import { Fragment, useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { ChevronDown } from 'lucide-react';
import { cx } from '../../lib/cx';
import { Button, IconButton, type ButtonSize, type ButtonVariant } from './Button';

export interface MenuItem {
  key: string;
  label: ReactNode;
  icon?: ReactNode;
  danger?: boolean;
  disabled?: boolean;
  separatorBefore?: boolean;
  onSelect: () => void;
}

export interface MenuProps {
  label: ReactNode;
  icon?: ReactNode;
  items: MenuItem[];
  variant?: ButtonVariant;
  size?: ButtonSize;
  align?: 'left' | 'right';
  disabled?: boolean;
  className?: string;
  title?: string;
  ariaLabel?: string;
  /** 只显示图标触发器（用于列表行/工作区右侧的更多操作） */
  iconOnly?: boolean;
}

/** 带按钮触发器的下拉菜单（Escape 优先关闭菜单，不穿透到抽屉） */
export function Menu({
  label,
  icon,
  items,
  variant = 'secondary',
  size = 'sm',
  align = 'left',
  disabled,
  className,
  title,
  ariaLabel,
  iconOnly = false,
}: MenuProps) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  const close = useCallback(() => setOpen(false), []);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) close();
    };
    // 使用 window capture，保证先于抽屉/对话框的 Escape 处理
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        e.preventDefault();
        close();
        return;
      }
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        const panel = panelRef.current;
        if (!panel) return;
        const nodes = Array.from(panel.querySelectorAll<HTMLButtonElement>('button.menu-item:not([disabled])'));
        if (!nodes.length) return;
        e.preventDefault();
        const current = nodes.indexOf(document.activeElement as HTMLButtonElement);
        const next = e.key === 'ArrowDown' ? (current + 1 + nodes.length) % nodes.length : (current - 1 + nodes.length) % nodes.length;
        nodes[next].focus();
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKey, true);
    const timer = window.setTimeout(() => {
      const first = panelRef.current?.querySelector<HTMLButtonElement>('button.menu-item:not([disabled])');
      first?.focus({ preventScroll: true });
    }, 20);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKey, true);
      window.clearTimeout(timer);
    };
  }, [open, close]);

  const panel = open ? (
        <div ref={panelRef} className={cx('menu-panel', align === 'right' && 'is-right')} role="menu">
          {items.map((it) => (
            <Fragment key={it.key}>
              {it.separatorBefore && <div className="menu-sep" role="separator" />}
              <button
                type="button"
                role="menuitem"
                className={cx('menu-item', it.danger && 'is-danger')}
                disabled={it.disabled}
                onClick={() => {
                  setOpen(false);
                  it.onSelect();
                }}
              >
                {it.icon && (
                  <span className="menu-item-icon" aria-hidden="true">
                    {it.icon}
                  </span>
                )}
                <span className="menu-item-label">{it.label}</span>
              </button>
            </Fragment>
          ))}
        </div>
  ) : null;

  if (iconOnly) {
    return (
      <div className={cx('menu-wrap', className)} ref={rootRef}>
        <IconButton
          label={ariaLabel || (typeof title === 'string' ? title : '更多操作')}
          title={title}
          size="sm"
          icon={icon}
          active={open}
          disabled={disabled}
          aria-haspopup="menu"
          aria-expanded={open}
          onClick={() => setOpen((o) => !o)}
        />
        {panel}
      </div>
    );
  }

  return (
    <div className={cx('menu-wrap', className)} ref={rootRef}>
      <Button
        variant={variant}
        size={size}
        icon={icon}
        title={title}
        ariaLabel={ariaLabel}
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={disabled}
        onClick={() => setOpen((o) => !o)}
      >
        {label}
        <ChevronDown size={13} className="menu-caret" aria-hidden="true" />
      </Button>
      {panel}
    </div>
  );
}
