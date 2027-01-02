import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { AlertTriangle, Gauge, KeyRound, ShieldAlert } from 'lucide-react';
import type { QuotaErrorCode, QuotaStatusResponse, QuotaWindowView } from '../../types';
import { api, errMsg } from '../../api';
import { cx } from '../../lib/cx';
import '../../styles/quota-strip.css';

/** 页面可见时每 60s 拉一次额度状态。 */
const POLL_INTERVAL_MS = 60_000;
/** 回到前台（visibilitychange / focus）触发刷新的最小间隔，避免频繁切换窗口时反复打接口。 */
const WAKE_MIN_INTERVAL_MS = 15_000;

type QuotaWindowKey = QuotaWindowView['key'];

/** 固定三行顺序（rolling → weekly → monthly），后端缺失的窗口不渲染对应行。 */
const WINDOW_ORDER: QuotaWindowKey[] = ['rolling', 'weekly', 'monthly'];

const WINDOW_LABELS: Record<QuotaWindowKey, { short: string; full: string }> = {
  rolling: { short: '5h', full: '5 小时额度' },
  weekly: { short: '周', full: '周额度' },
  monthly: { short: '月', full: '月额度' },
};

function clampPercent(percent: number): number {
  if (!Number.isFinite(percent)) return 0;
  return Math.max(0, Math.min(100, percent));
}

function toneOf(percent: number): 'ok' | 'warn' | 'danger' {
  if (percent >= 90) return 'danger';
  if (percent >= 75) return 'warn';
  return 'ok';
}

/** resetsAt ISO 字符串 → 本地时间「YYYY-MM-DD HH:mm」；为空或非法时返回 null（提示里省略重置信息）。 */
function formatReset(iso: string | null): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** 单行提示：「5 小时额度：已用 41%，剩余 59%，重置于 YYYY-MM-DD HH:mm[，已触发限流]」。 */
function windowTitle(win: QuotaWindowView, errorNote: string | null): string {
  const used = Math.round(clampPercent(win.percent));
  const remaining = Math.max(0, 100 - used);
  const parts = [`${WINDOW_LABELS[win.key].full}：已用 ${used}%，剩余 ${remaining}%`];
  const reset = formatReset(win.resetsAt);
  if (reset) parts.push(`重置于 ${reset}`);
  let text = parts.join('，');
  if (win.status === 'rate-limited') text += '，已触发限流';
  if (errorNote) text += `；最近一次查询失败：${errorNote}`;
  return text;
}

interface ErrorHint {
  icon: ReactNode;
  text: string;
}

/** 无数据时的紧凑提示：错误码 → 图标 + 短文案。 */
function errorHint(code: QuotaErrorCode | null): ErrorHint {
  switch (code) {
    case 'key_missing':
      return { icon: <KeyRound aria-hidden="true" size={13} strokeWidth={1.9} />, text: '未配置 Key' };
    case 'unauthorized':
    case 'forbidden':
      return { icon: <ShieldAlert aria-hidden="true" size={13} strokeWidth={1.9} />, text: '额度 401/403' };
    case 'rate_limited':
      return { icon: <Gauge aria-hidden="true" size={13} strokeWidth={1.9} />, text: '额度限流' };
    default:
      return { icon: <AlertTriangle aria-hidden="true" size={13} strokeWidth={1.9} />, text: '额度不可用' };
  }
}

/**
 * 左侧导航栏底部的套餐额度状态条（位于主题切换按钮正上方）。
 * - 挂载拉一次；页面可见时每 60s 轮询；回到前台且距上次请求 >15s 时补拉；
 * - 未拿到首个响应 / 厂家不支持 / 请求失败且无旧数据时不渲染（不占位）；
 * - 固定三行高度，正常 / 告警 / 失败 / 过期状态切换都不改变高度，不顶动下方主题切换按钮。
 */
export function QuotaStrip() {
  const [status, setStatus] = useState<QuotaStatusResponse | null>(null);
  const [transportError, setTransportError] = useState<string | null>(null);
  const aliveRef = useRef(true);
  const inFlightRef = useRef(false);
  const lastAttemptRef = useRef(0);

  const load = useCallback(async () => {
    if (inFlightRef.current) return;
    inFlightRef.current = true;
    lastAttemptRef.current = Date.now();
    try {
      const next = await api.getQuota();
      if (!aliveRef.current) return;
      setStatus(next);
      setTransportError(null);
    } catch (e) {
      if (!aliveRef.current) return;
      // 请求本身失败（无响应）：从未拿到过数据时保持不渲染；已有旧数据时保留旧数据并标记过期
      setTransportError(errMsg(e, '无法获取额度状态'));
    } finally {
      inFlightRef.current = false;
    }
  }, []);

  useEffect(() => {
    aliveRef.current = true;
    void load();
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void load();
    }, POLL_INTERVAL_MS);
    const onWake = () => {
      if (document.visibilityState !== 'visible') return;
      if (Date.now() - lastAttemptRef.current <= WAKE_MIN_INTERVAL_MS) return;
      void load();
    };
    document.addEventListener('visibilitychange', onWake);
    window.addEventListener('focus', onWake);
    return () => {
      aliveRef.current = false;
      inFlightRef.current = false;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onWake);
      window.removeEventListener('focus', onWake);
    };
  }, [load]);

  if (!status || !status.supported) return null;

  const windows = WINDOW_ORDER.map((key) => status.windows.find((w) => w.key === key)).filter(
    (w): w is QuotaWindowView => w !== undefined,
  );
  const errorMessage = status.error?.message ?? transportError;
  const stale = errorMessage !== null;

  if (windows.length === 0) {
    const hint = errorHint(status.error?.code ?? null);
    const tip = errorMessage ?? hint.text;
    return (
      <div
        className="quota-strip is-error-only"
        role="status"
        aria-label={`套餐额度：${hint.text}${errorMessage ? `，${errorMessage}` : ''}`}
        title={tip}
      >
        <span className="quota-error" role="img" aria-label={tip} title={tip}>
          <span className="quota-error-icon" aria-hidden="true">
            {hint.icon}
          </span>
          <span className="quota-error-text">{hint.text}</span>
        </span>
      </div>
    );
  }

  return (
    <div
      className={cx('quota-strip', stale && 'is-stale')}
      role="group"
      aria-label={stale && errorMessage ? `套餐额度（最近一次查询失败：${errorMessage}）` : '套餐额度'}
    >
      {windows.map((win) => {
        const pct = clampPercent(win.percent);
        const used = Math.round(pct);
        const title = windowTitle(win, errorMessage);
        return (
          <div
            key={win.key}
            className={cx('quota-row', `is-${toneOf(pct)}`)}
            role="meter"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={used}
            aria-label={title}
            title={title}
          >
            <span className="quota-row-label" aria-hidden="true">
              {WINDOW_LABELS[win.key].short}
            </span>
            <span className="quota-row-track" aria-hidden="true">
              <span className="quota-row-fill" style={{ width: `${pct}%` }} />
            </span>
            <span className="quota-row-pct" aria-hidden="true">
              {used}%
            </span>
          </div>
        );
      })}
    </div>
  );
}
