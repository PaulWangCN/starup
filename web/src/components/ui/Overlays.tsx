import { useRef, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { AlertCircle, X } from 'lucide-react';
import { cx } from '../../lib/cx';
import { Button, IconButton } from './Button';
import { useDialogBehavior } from './dialog';

export interface ModalProps {
  open: boolean;
  onClose: () => void;
  title?: ReactNode;
  subtitle?: ReactNode;
  width?: number;
  children: ReactNode;
  footer?: ReactNode;
  className?: string;
  bodyClassName?: string;
  hideClose?: boolean;
  role?: 'dialog' | 'alertdialog';
  /** 无障碍名称；默认取 title 文本 */
  ariaLabel?: string;
}

export function Modal({
  open,
  onClose,
  title,
  subtitle,
  width = 480,
  children,
  footer,
  className,
  bodyClassName,
  hideClose,
  role = 'dialog',
  ariaLabel,
}: ModalProps) {
  const panelRef = useRef<HTMLDivElement>(null);
  useDialogBehavior(open, onClose, panelRef, 'first');
  if (!open) return null;
  const label = ariaLabel ?? (typeof title === 'string' ? title : '对话框');
  return createPortal(
    <div
      className="overlay overlay-modal"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={panelRef}
        className={cx('modal-panel', className)}
        role={role}
        aria-modal="true"
        aria-label={label}
        tabIndex={-1}
        style={{ width, maxWidth: 'calc(100vw - 32px)' }}
      >
        {(title || !hideClose) && (
          <div className="modal-head">
            <div className="modal-title-wrap">
              {title && <h2 className="modal-title">{title}</h2>}
              {subtitle && <p className="modal-subtitle">{subtitle}</p>}
            </div>
            {!hideClose && (
              <IconButton label="关闭" onClick={onClose}>
                <X aria-hidden="true" size={17} />
              </IconButton>
            )}
          </div>
        )}
        <div className={cx('modal-body', bodyClassName)}>{children}</div>
        {footer && <div className="modal-foot">{footer}</div>}
      </div>
    </div>,
    document.body,
  );
}

export interface DrawerProps {
  open: boolean;
  onClose: () => void;
  width?: number;
  title?: ReactNode;
  subtitle?: ReactNode;
  header?: ReactNode;
  headerClassName?: string;
  children: ReactNode;
  footer?: ReactNode;
  bodyClassName?: string;
  ariaLabel?: string;
}

export function Drawer({
  open,
  onClose,
  width = 520,
  title,
  subtitle,
  header,
  headerClassName,
  children,
  footer,
  bodyClassName,
  ariaLabel,
}: DrawerProps) {
  const panelRef = useRef<HTMLDivElement>(null);
  useDialogBehavior(open, onClose, panelRef, 'panel');
  if (!open) return null;
  const label = ariaLabel ?? (typeof title === 'string' ? title : '详情');
  return createPortal(
    <div
      className="overlay overlay-drawer"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <aside
        ref={panelRef}
        className="drawer-panel"
        role="dialog"
        aria-modal="true"
        aria-label={label}
        tabIndex={-1}
        style={{ width: `min(${width}px, 94vw)` }}
      >
        <div className={cx('drawer-head', headerClassName)}>
          <div className="drawer-head-main">
            {header ?? (
              <div className="drawer-title-wrap">
                {title && <h2 className="drawer-title">{title}</h2>}
                {subtitle && <p className="drawer-subtitle">{subtitle}</p>}
              </div>
            )}
          </div>
          <IconButton label="关闭" onClick={onClose} className="drawer-close">
            <X aria-hidden="true" size={18} />
          </IconButton>
        </div>
        <div className={cx('drawer-body', bodyClassName)}>{children}</div>
        {footer && <div className="drawer-foot">{footer}</div>}
      </aside>
    </div>,
    document.body,
  );
}

export interface ConfirmDialogProps {
  open: boolean;
  title: string;
  description?: ReactNode;
  children?: ReactNode;
  confirmLabel?: string;
  cancelLabel?: string;
  danger?: boolean;
  loading?: boolean;
  error?: string | null;
  confirmDisabled?: boolean;
  onConfirm: () => void;
  onClose: () => void;
}

export function ConfirmDialog({
  open,
  title,
  description,
  children,
  confirmLabel = '确认',
  cancelLabel = '取消',
  danger = false,
  loading = false,
  error,
  confirmDisabled = false,
  onConfirm,
  onClose,
}: ConfirmDialogProps) {
  return (
    <Modal
      open={open}
      onClose={() => {
        if (!loading) onClose();
      }}
      title={title}
      width={452}
      role="alertdialog"
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={loading}>
            {cancelLabel}
          </Button>
          <Button
            variant={danger ? 'danger' : 'primary'}
            onClick={onConfirm}
            loading={loading}
            disabled={confirmDisabled}
            data-autofocus
          >
            {confirmLabel}
          </Button>
        </>
      }
    >
      {description && <div className="confirm-desc">{description}</div>}
      {children}
      {error && (
        <div className="inline-error" role="alert">
          <AlertCircle size={14} aria-hidden="true" />
          <span>{error}</span>
        </div>
      )}
    </Modal>
  );
}
