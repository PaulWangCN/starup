import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Bell, BellOff, Monitor, VolumeX } from 'lucide-react';
import '../../styles/desktop-companion.css';
import { cx } from '../../lib/cx';
import { getDesktopPreferences, isDesktop, setDesktopPreferences } from '../../lib/desktop';
import {
  DEFAULT_DESKTOP_COMPANION_PREFERENCES,
  resolveDesktopCompanionPreferences,
  sanitizeDesktopCompanionPreferences,
  type DesktopCompanionPreferenceKey,
  type DesktopCompanionPreferences,
} from '../../lib/desktopCompanion';

interface CompanionToggleRow {
  key: DesktopCompanionPreferenceKey;
  label: string;
  desc: string;
  icon: ReactNode;
  disabled?: boolean;
}

/**
 * 设置页 · 桌面顺手包区块（仅 Electron 桌面端渲染）。
 * 三个偏好开关：运行中防休眠、收件箱桌面通知、通知静音；
 * 通过 preload 桥读取 / 保存，主进程持久化到 USER_DATA_DIR/desktop-preferences.json 并立即生效。
 */
export function DesktopCompanionPanel() {
  const desktop = isDesktop();
  const [prefs, setPrefs] = useState<DesktopCompanionPreferences>({ ...DEFAULT_DESKTOP_COMPANION_PREFERENCES });
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState<DesktopCompanionPreferenceKey | null>(null);
  const [error, setError] = useState<string | null>(null);
  const reqRef = useRef(0);

  const load = useCallback(async () => {
    if (!isDesktop()) {
      setLoading(false);
      return;
    }
    const reqId = ++reqRef.current;
    setLoading(true);
    setError(null);
    try {
      const loaded = await getDesktopPreferences();
      if (reqId !== reqRef.current) return;
      setPrefs(resolveDesktopCompanionPreferences(loaded));
    } catch {
      if (reqId !== reqRef.current) return;
      setPrefs({ ...DEFAULT_DESKTOP_COMPANION_PREFERENCES });
      setError('读取桌面顺手包偏好失败，已显示默认值。');
    } finally {
      if (reqId === reqRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!desktop) return;
    void load();
    return () => {
      reqRef.current += 1;
    };
  }, [desktop, load]);

  if (!desktop) return null;

  const toggle = async (key: DesktopCompanionPreferenceKey) => {
    if (saving || loading) return;
    const previous = prefs;
    const patch = sanitizeDesktopCompanionPreferences({ [key]: !prefs[key] });
    if (typeof patch[key] !== 'boolean') return;
    setSaving(key);
    setError(null);
    // 乐观更新，开关立即响应；保存返回后以主进程规范化后的完整偏好为准
    setPrefs((cur) => ({ ...cur, ...patch }));
    try {
      const saved = await setDesktopPreferences(patch);
      setPrefs(resolveDesktopCompanionPreferences(saved));
    } catch {
      setPrefs(previous);
      setError('保存桌面顺手包偏好失败，请重试。');
    } finally {
      setSaving(null);
    }
  };

  const rows: CompanionToggleRow[] = [
    {
      key: 'preventSleep',
      label: '运行中防休眠',
      desc: '有运行中的任务时阻止系统休眠；任务归零或彻底退出应用时自动释放。点击关闭按钮只隐藏到系统托盘，后台任务与本地服务继续运行。',
      icon: <Monitor size={14} aria-hidden="true" />,
    },
    {
      key: 'inboxNotifications',
      label: '收件箱桌面通知',
      desc: '窗口隐藏或未聚焦时，新收件箱事项弹出系统桌面通知；同一事项只提醒一次，点击通知聚焦主窗口并打开收件箱。',
      icon: prefs.inboxNotifications ? <Bell size={14} aria-hidden="true" /> : <BellOff size={14} aria-hidden="true" />,
    },
    {
      key: 'inboxNotificationsSilent',
      label: '通知静音',
      desc: prefs.inboxNotifications
        ? '只展示系统通知，不播放提示音。'
        : '收件箱桌面通知已关闭，静音设置暂不生效。',
      icon: <VolumeX size={14} aria-hidden="true" />,
      disabled: !prefs.inboxNotifications,
    },
  ];

  return (
    <section className="section-card dc-panel" aria-labelledby="settings-desktop-companion-title">
      <div className="section-head">
        <div className="section-head-main">
          <h2 className="section-title" id="settings-desktop-companion-title">
            <span className="section-icon">
              <Monitor size={16} aria-hidden="true" />
            </span>
            桌面顺手包
          </h2>
          <p className="section-desc">
            桌面端专属：运行任务期间保持系统唤醒、新收件箱事项弹出桌面通知。偏好保存到本机{' '}
            <code className="mono">desktop-preferences.json</code>，修改后立即生效。
          </p>
        </div>
        <div className="section-head-side">
          {loading ? (
            <span className="dc-status" role="status">
              读取中…
            </span>
          ) : (
            <span className="dc-status is-ready" role="status">
              已生效
            </span>
          )}
        </div>
      </div>

      {error && (
        <div className="dc-error" role="alert">
          {error}
        </div>
      )}

      <div className="about-grid dc-grid">
        {rows.map((row) => {
          const on = prefs[row.key] === true;
          const busy = saving === row.key;
          const disabled = loading || row.disabled === true || (saving !== null && !busy);
          return (
            <div className="about-row dc-row" key={row.key}>
              <span className="about-key">
                {row.icon}
                {row.label}
              </span>
              <span className="about-val">
                <span className="about-muted dc-desc">{row.desc}</span>
              </span>
              <span className="about-action">
                <button
                  type="button"
                  role="switch"
                  aria-checked={on}
                  aria-label={row.label}
                  title={row.label}
                  className={cx('dc-switch', on && 'is-on', busy && 'is-busy')}
                  disabled={disabled}
                  onClick={() => void toggle(row.key)}
                >
                  <span className="dc-switch-thumb" aria-hidden="true" />
                </button>
              </span>
            </div>
          );
        })}
      </div>
    </section>
  );
}
