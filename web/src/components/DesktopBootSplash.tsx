import { Loader2, Sparkles } from 'lucide-react';

/** 桌面端启动时探测 /api/setup 的过渡画面，避免主界面闪现后再切到引导 */
export function DesktopBootSplash() {
  return (
    <div className="onboarding is-boot" role="status" aria-live="polite">
      <div className="ob-boot">
        <span className="ob-brand-mark is-lg" aria-hidden="true">
          <Sparkles aria-hidden="true" size={22} strokeWidth={2.2} />
        </span>
        <span className="ob-boot-name">StarUp</span>
        <span className="ob-boot-hint">
          <Loader2 size={13} className="spin" aria-hidden="true" />
          正在准备桌面工作台…
        </span>
      </div>
    </div>
  );
}
