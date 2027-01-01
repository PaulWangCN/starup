import type { CSSProperties, ReactNode } from 'react';
import { AlertCircle, Loader2, RefreshCw } from 'lucide-react';
import { cx } from '../../lib/cx';
import { Button } from './Button';

export type BadgeVariant = 'neutral' | 'accent' | 'success' | 'danger' | 'warn' | 'purple' | 'outline';

export interface BadgeProps {
  children: ReactNode;
  variant?: BadgeVariant;
  dot?: boolean;
  dotColor?: string;
  mono?: boolean;
  icon?: ReactNode;
  className?: string;
  title?: string;
}

export function Badge({ children, variant = 'neutral', dot, dotColor, mono, icon, className, title }: BadgeProps) {
  const style = dotColor ? ({ '--badge-dot': dotColor } as CSSProperties) : undefined;
  return (
    <span title={title} className={cx('badge', `badge-${variant}`, mono && 'mono', className)} style={style}>
      {dot && <span className="badge-dot" aria-hidden="true" />}
      {icon && (
        <span className="badge-icon" aria-hidden="true">
          {icon}
        </span>
      )}
      {children}
    </span>
  );
}

export function Spinner({ size = 16, className }: { size?: number; className?: string }) {
  return <Loader2 size={size} className={cx('spin', className)} aria-hidden="true" />;
}

export interface EmptyStateProps {
  icon?: ReactNode;
  title: string;
  description?: ReactNode;
  action?: ReactNode;
  compact?: boolean;
  className?: string;
}

export function EmptyState({ icon, title, description, action, compact, className }: EmptyStateProps) {
  return (
    <div className={cx('empty-state', compact && 'is-compact', className)}>
      {icon && <div className="empty-icon">{icon}</div>}
      <div className="empty-title">{title}</div>
      {description && <div className="empty-desc">{description}</div>}
      {action && <div className="empty-action">{action}</div>}
    </div>
  );
}

export function ErrorBanner({
  message,
  onRetry,
  retryLabel = '重试',
  className,
}: {
  message: string;
  onRetry?: () => void;
  retryLabel?: string;
  className?: string;
}) {
  return (
    <div className={cx('error-banner', className)} role="alert">
      <AlertCircle size={15} aria-hidden="true" />
      <span className="error-banner-text">{message}</span>
      {onRetry && (
        <Button size="sm" variant="secondary" icon={<RefreshCw aria-hidden="true" size={12} />} onClick={onRetry}>
          {retryLabel}
        </Button>
      )}
    </div>
  );
}

export function InlineError({ message }: { message?: string | null }) {
  if (!message) return null;
  return (
    <div className="inline-error" role="alert">
      <AlertCircle size={14} aria-hidden="true" />
      <span>{message}</span>
    </div>
  );
}
