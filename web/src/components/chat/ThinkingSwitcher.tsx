import { useEffect, useRef, useState } from 'react';
import { Brain, Check, ChevronDown, Loader2 } from 'lucide-react';
import { api, errMsg } from '../../api';
import type { Session, ThinkingEffort } from '../../types';
import { useToast } from '../ToastProvider';

interface EffortOption {
  value: ThinkingEffort;
  label: string;
  short: string;
  desc: string;
}

/** 会话级思考强度：auto 跟随模型默认，其余四档显式覆盖当前会话的下一次运行。 */
const EFFORT_OPTIONS: EffortOption[] = [
  { value: 'auto', label: '自动', short: '自动', desc: '跟随模型默认策略，由模型自行决定是否思考' },
  { value: 'off', label: '关闭', short: '关闭', desc: '不请求思考过程，回复更快、更省 token' },
  { value: 'low', label: '低', short: '低', desc: '少量思考，适合改写、问答等简单任务' },
  { value: 'medium', label: '中', short: '中', desc: '均衡思考强度，日常编码与分析的稳妥选择' },
  { value: 'high', label: '高', short: '高', desc: '深度思考，适合复杂推理与多步任务（更慢、更费 token）' },
];

const LABEL_OF: Record<ThinkingEffort, string> = {
  auto: '自动',
  off: '关闭',
  low: '低',
  medium: '中',
  high: '高',
};

export interface ThinkingSwitcherProps {
  session: Session;
  onChanged: (session: Session) => void;
  running?: boolean;
}

/**
 * 对话页输入框底栏（发送按钮左侧）的思考强度切换器：按会话保存（不影响其他会话与全局默认）。
 * 当前运行启动时已锁定强度，运行中切换仅对下一次请求生效。
 */
export function ThinkingSwitcher({ session, onChanged, running = false }: ThinkingSwitcherProps) {
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState<ThinkingEffort | null>(null);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const current = (session.thinkingEffort ?? 'auto') as ThinkingEffort;
  // 防止切换会话后旧弹层残留
  useEffect(() => {
    setOpen(false);
  }, [session.id]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  const choose = async (effort: ThinkingEffort) => {
    if (busy) return;
    setOpen(false);
    if (effort === current) return;
    setBusy(effort);
    try {
      const res = await api.setSessionThinking(session.id, effort);
      onChanged(res.session);
      toast.success(
        running
          ? `思考强度已设为「${LABEL_OF[effort]}」，将在下一次请求生效`
          : `思考强度已设为「${LABEL_OF[effort]}」`,
      );
    } catch (e) {
      toast.error(errMsg(e, '切换思考强度失败'));
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="think-switch" ref={wrapRef}>
      <button
        type="button"
        className={'think-switch-btn' + (open ? ' is-open' : '') + (current !== 'auto' ? ' is-custom' : '')}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={`思考强度：${LABEL_OF[current] ?? '自动'}`}
        title={
          current === 'auto'
            ? '思考强度：自动（跟随模型默认）'
            : `思考强度：${LABEL_OF[current]}（仅当前会话）`
        }
        disabled={!!busy}
        onClick={() => setOpen((v) => !v)}
      >
        {busy ? <Loader2 size={13} className="spin" aria-hidden="true" /> : <Brain size={13} aria-hidden="true" />}
        <span className="think-switch-label">
          思考 <strong>{busy ? LABEL_OF[busy] : LABEL_OF[current] ?? '自动'}</strong>
        </span>
        <ChevronDown size={12} aria-hidden="true" className="think-switch-caret" />
      </button>
      {open && (
        <div className="think-menu" role="listbox" aria-label="选择思考强度">
          <div className="think-menu-head">
            <span>思考强度</span>
            <em>{running ? '运行中切换 → 下一次请求生效' : '仅作用于当前会话'}</em>
          </div>
          {EFFORT_OPTIONS.map((opt) => {
            const active = opt.value === current;
            return (
              <button
                key={opt.value}
                type="button"
                role="option"
                aria-selected={active}
                className={'think-menu-item' + (active ? ' is-active' : '')}
                onClick={() => void choose(opt.value)}
              >
                <span className="think-menu-item-main">
                  <strong>{opt.label}</strong>
                  <span>{opt.desc}</span>
                </span>
                {active && <Check size={13} aria-hidden="true" />}
              </button>
            );
          })}
          <div className="think-menu-foot">不同供应商对档位的支持不同：不支持的档位会自动退化为该供应商的推理默认值。</div>
        </div>
      )}
    </div>
  );
}
