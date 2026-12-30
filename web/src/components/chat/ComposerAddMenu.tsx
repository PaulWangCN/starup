import { useCallback, useEffect, useId, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent, ReactNode } from 'react';
import { Plus } from 'lucide-react';
import './composer-add-menu.css';

/** 菜单项配置：数组驱动，新增附件入口只需在 Composer 的配置数组里追加一项。 */
export interface ComposerAddMenuItem {
  id: string;
  icon: ReactNode;
  /** 菜单项名称（主文案）。 */
  label: string;
  /** 菜单项简短说明（辅助文案）。 */
  description: string;
  onSelect: () => void;
  disabled?: boolean;
}

export interface ComposerAddMenuProps {
  items: readonly ComposerAddMenuItem[];
  /** 发送中 / 上传中禁用「+」并收起菜单。 */
  disabled?: boolean;
  /** 变化时收起菜单（例如切换会话 draftId 变化）。 */
  resetKey?: string;
  /** 菜单顶部小标题，默认「添加」。 */
  heading?: string;
  /** 菜单的无障碍名称，默认「添加附件」。 */
  menuLabel?: string;
  /** 菜单底部小字提示（例如附件数量上限）。 */
  footerNote?: string;
  /** 「+」按钮的无障碍名称。 */
  triggerLabel?: string;
  /** 「+」按钮的悬停提示。 */
  triggerTitle?: string;
}

/**
 * dsh 风格的输入框「+」添加菜单：点击「+」在其上方弹出，顶部小标题 + 菜单项列表 + 底部提示。
 * 点「+」开/关；点击外部、按 Esc、切换会话（resetKey 变化）或进入禁用状态（发送/上传中）时关闭。
 * 打开后焦点落在第一个可用菜单项，支持 ↑/↓/Home/End 在菜单项间移动，Esc 关闭并把焦点还给「+」。
 */
export function ComposerAddMenu({
  items,
  disabled = false,
  resetKey,
  heading = '添加',
  menuLabel = '添加附件',
  footerNote,
  triggerLabel = '添加附件',
  triggerTitle,
}: ComposerAddMenuProps) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const menuId = useId();

  const closeMenu = useCallback((restoreFocus = false) => {
    setOpen(false);
    if (restoreFocus) triggerRef.current?.focus();
  }, []);

  // 切换会话（resetKey 变化）：收起菜单，避免旧菜单悬空。
  useEffect(() => {
    setOpen(false);
  }, [resetKey]);

  // 进入发送中 / 上传中：禁用「+」并关闭已经打开的菜单。
  useEffect(() => {
    if (disabled) setOpen(false);
  }, [disabled]);

  // 点击外部或按 Esc 关闭；打开后把焦点移到第一个可用菜单项，保证纯键盘可达。
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      closeMenu(true);
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    const firstItem = menuRef.current?.querySelector<HTMLButtonElement>(
      '[role="menuitem"]:not(:disabled)',
    );
    firstItem?.focus();
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open, closeMenu]);

  const handleMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const key = event.key;
    if (key !== 'ArrowDown' && key !== 'ArrowUp' && key !== 'Home' && key !== 'End') return;
    const enabledItems = Array.from(
      menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)') ?? [],
    );
    if (enabledItems.length === 0) return;
    event.preventDefault();
    const current = enabledItems.indexOf(document.activeElement as HTMLButtonElement);
    let next: number;
    if (key === 'Home') next = 0;
    else if (key === 'End') next = enabledItems.length - 1;
    else if (key === 'ArrowDown') next = current < 0 ? 0 : (current + 1) % enabledItems.length;
    else next = current <= 0 ? enabledItems.length - 1 : current - 1;
    enabledItems[next].focus();
  };

  const handleSelect = (item: ComposerAddMenuItem) => {
    if (item.disabled) return;
    closeMenu(true);
    item.onSelect();
  };

  return (
    <div className="composer-add" ref={wrapRef}>
      <button
        ref={triggerRef}
        type="button"
        className="composer-tool-btn composer-add-trigger"
        onClick={() => {
          if (disabled) return;
          setOpen((prev) => !prev);
        }}
        disabled={disabled}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        aria-label={triggerLabel}
        title={triggerTitle ?? triggerLabel}
      >
        <Plus size={18} aria-hidden="true" />
      </button>
      {open && (
        <div
          id={menuId}
          ref={menuRef}
          className="composer-add-menu"
          role="menu"
          aria-label={menuLabel}
          onKeyDown={handleMenuKeyDown}
        >
          <div className="composer-add-menu-title">{heading}</div>
          {items.map((item) => (
            <button
              key={item.id}
              type="button"
              role="menuitem"
              className="composer-add-menu-item"
              disabled={item.disabled}
              onClick={() => handleSelect(item)}
            >
              <span className="composer-add-menu-icon" aria-hidden="true">
                {item.icon}
              </span>
              <span className="composer-add-menu-body">
                <span className="composer-add-menu-label">{item.label}</span>
                <span className="composer-add-menu-desc">{item.description}</span>
              </span>
            </button>
          ))}
          {footerNote && <div className="composer-add-menu-foot">{footerNote}</div>}
        </div>
      )}
    </div>
  );
}
