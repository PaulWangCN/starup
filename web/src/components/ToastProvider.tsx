import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { CheckCircle2, Info, X, XCircle } from 'lucide-react';
import './toast.css';

type ToastKind = 'success' | 'error' | 'info';

interface ToastItem {
  id: number;
  kind: ToastKind;
  message: string;
}

interface ToastApi {
  success: (message: string) => void;
  error: (message: string) => void;
  info: (message: string) => void;
}

const ToastContext = createContext<ToastApi | null>(null);

export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<ToastItem[]>([]);
  const nextId = useRef(1);

  const dismiss = useCallback((id: number) => {
    setItems((prev) => prev.filter((t) => t.id !== id));
  }, []);

  const push = useCallback(
    (kind: ToastKind, message: string) => {
      const text = (message || '').trim();
      if (!text) return;
      const id = nextId.current++;
      setItems((prev) => {
        // 相同内容去重，避免连续请求失败刷屏
        const filtered = prev.filter((t) => !(t.kind === kind && t.message === text));
        return [...filtered.slice(-4), { id, kind, message: text }];
      });
      const ttl = kind === 'error' ? 6500 : 4000;
      window.setTimeout(() => dismiss(id), ttl);
    },
    [dismiss],
  );

  const api = useMemo<ToastApi>(
    () => ({
      success: (m) => push('success', m),
      error: (m) => push('error', m),
      info: (m) => push('info', m),
    }),
    [push],
  );

  return (
    <ToastContext.Provider value={api}>
      {children}
      {createPortal(
        <div className="toast-viewport" role="region" aria-label="通知" aria-live="polite">
          {items.map((t) => (
            <div key={t.id} className={`toast toast-${t.kind}`} role={t.kind === 'error' ? 'alert' : 'status'}>
              <span className="toast-icon" aria-hidden="true">
                {t.kind === 'success' ? <CheckCircle2 aria-hidden="true" size={16} /> : t.kind === 'error' ? <XCircle aria-hidden="true" size={16} /> : <Info aria-hidden="true" size={16} />}
              </span>
              <span className="toast-message">{t.message}</span>
              <button type="button" className="toast-close" aria-label="关闭通知" title="关闭通知" onClick={() => dismiss(t.id)}>
                <X aria-hidden="true" size={14} />
              </button>
            </div>
          ))}
        </div>,
        document.body,
      )}
    </ToastContext.Provider>
  );
}

export function useToast(): ToastApi {
  const ctx = useContext(ToastContext);
  if (!ctx) throw new Error('useToast 必须在 ToastProvider 内使用');
  return ctx;
}
