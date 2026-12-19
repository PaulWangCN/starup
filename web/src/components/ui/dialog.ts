import { useEffect, useRef, type RefObject } from 'react';

const stack: symbol[] = [];

function syncBodyLock(): void {
  document.body.classList.toggle('overlay-open', stack.length > 0);
}

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(',');

/**
 * 统一对话框行为：Esc 关闭（仅最上层响应）、遮罩/抽屉的焦点圈定、打开时聚焦、关闭时还原焦点、body 滚动锁定。
 */
export function useDialogBehavior(
  open: boolean,
  onClose: () => void,
  panelRef: RefObject<HTMLElement | null>,
  initialFocus: 'first' | 'panel' = 'first',
): void {
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const initialRef = useRef(initialFocus);
  initialRef.current = initialFocus;

  useEffect(() => {
    if (!open) return;
    const token = Symbol('overlay');
    stack.push(token);
    syncBodyLock();
    const prevFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;

    const focusTimer = window.setTimeout(() => {
      const panel = panelRef.current;
      if (!panel) return;
      if (panel.contains(document.activeElement)) return;
      if (initialRef.current === 'panel') {
        panel.focus({ preventScroll: true });
        return;
      }
      const preferred = panel.querySelector<HTMLElement>('[data-autofocus]');
      const first = panel.querySelector<HTMLElement>(FOCUSABLE_SELECTOR);
      (preferred ?? first ?? panel).focus({ preventScroll: true });
    }, 30);

    const onKeyDown = (e: KeyboardEvent) => {
      if (stack[stack.length - 1] !== token) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onCloseRef.current();
        return;
      }
      if (e.key === 'Tab') {
        const panel = panelRef.current;
        if (!panel) return;
        const focusables = Array.from(panel.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
          (el) => el.offsetWidth > 0 || el.offsetHeight > 0 || el === document.activeElement,
        );
        if (focusables.length === 0) {
          e.preventDefault();
          panel.focus({ preventScroll: true });
          return;
        }
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        const active = document.activeElement;
        if (e.shiftKey) {
          if (active === first || active === panel || !panel.contains(active)) {
            e.preventDefault();
            last.focus();
          }
        } else if (active === last || !panel.contains(active)) {
          e.preventDefault();
          first.focus();
        }
      }
    };

    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.clearTimeout(focusTimer);
      document.removeEventListener('keydown', onKeyDown, true);
      const idx = stack.indexOf(token);
      if (idx >= 0) stack.splice(idx, 1);
      syncBodyLock();
      if (prevFocus && prevFocus.isConnected) {
        window.setTimeout(() => {
          if (prevFocus.isConnected && (stack.length === 0 || prevFocus.closest('[role="dialog"]') === panelRef.current)) {
            prevFocus.focus({ preventScroll: true });
          }
        }, 0);
      }
    };
  }, [open, panelRef]);
}
