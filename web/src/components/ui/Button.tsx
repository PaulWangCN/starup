import type { ButtonHTMLAttributes, ReactNode } from 'react';
import { Loader2 } from 'lucide-react';
import { cx } from '../../lib/cx';

export type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger' | 'danger-ghost';
export type ButtonSize = 'sm' | 'md';

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  loading?: boolean;
  icon?: ReactNode;
  /** 撑满父容器宽度 */
  fullWidth?: boolean;
  /** 无可见文字或需要更明确语义时的 aria-label */
  ariaLabel?: string;
}

export function Button({
  variant = 'secondary',
  size = 'md',
  loading = false,
  icon,
  fullWidth = false,
  className,
  children,
  disabled,
  type = 'button',
  ariaLabel,
  ...rest
}: ButtonProps) {
  return (
    <button
      type={type}
      aria-label={ariaLabel}
      className={cx(
        'btn',
        `btn-${variant}`,
        size === 'sm' && 'btn-sm',
        loading && 'is-loading',
        fullWidth && 'btn-block',
        className,
      )}
      disabled={disabled || loading}
      {...rest}
    >
      {loading ? (
        <Loader2 size={size === 'sm' ? 13 : 14} className="spin" aria-hidden="true" />
      ) : icon ? (
        <span className="btn-icon-slot" aria-hidden="true">
          {icon}
        </span>
      ) : null}
      {children !== undefined && children !== null && <span className="btn-label">{children}</span>}
    </button>
  );
}

export interface IconButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'aria-label'> {
  /** 无障碍名称，同时作为悬停提示 */
  label: string;
  variant?: 'ghost' | 'secondary' | 'danger-ghost';
  size?: ButtonSize;
  active?: boolean;
  loading?: boolean;
  /** 与 children 二选一；两者都给时 icon 优先 */
  icon?: ReactNode;
  children?: ReactNode;
}

export function IconButton({
  label,
  variant = 'ghost',
  size = 'md',
  active = false,
  loading = false,
  icon,
  className,
  children,
  disabled,
  type = 'button',
  title,
  ...rest
}: IconButtonProps) {
  return (
    <button
      type={type}
      aria-label={label}
      title={title ?? label}
      aria-pressed={active || undefined}
      className={cx('icon-btn', `icon-btn-${variant}`, size === 'sm' && 'icon-btn-sm', active && 'is-active', className)}
      disabled={disabled || loading}
      {...rest}
    >
      {loading ? <Loader2 className="spin" size={15} aria-hidden="true" /> : (icon ?? children)}
    </button>
  );
}
