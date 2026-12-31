import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import {
  READING_PREFS_EVENT,
  applyReadingPrefs,
  normalizeReadingPrefs,
  readReadingPrefs,
  type ReadingPrefs,
} from '../lib/readingPrefs';

export type Theme = 'dark' | 'light';
export type ThemePreference = Theme | 'system';

interface ThemeContextValue {
  /** 解析后的实际主题（偏好为 system 时跟随系统）。 */
  theme: Theme;
  /** 用户偏好：显式浅色 / 显式深色 / 跟随系统。 */
  preference: ThemePreference;
  /** 设为显式主题（等同把偏好设为 light / dark）。 */
  setTheme: (theme: Theme) => void;
  setPreference: (preference: ThemePreference) => void;
  toggleTheme: () => void;
}

const ThemeContext = createContext<ThemeContextValue | null>(null);

const THEME_STORAGE_KEY = 'starup.theme';
const DARK_MEDIA_QUERY = '(prefers-color-scheme: dark)';

function readInitialPreference(): ThemePreference {
  try {
    // 默认浅色（纸感）。只有用户此前显式选择过深色 / 跟随系统时才沿用存储值。
    const stored = localStorage.getItem(THEME_STORAGE_KEY);
    return stored === 'dark' || stored === 'system' ? stored : 'light';
  } catch {
    return 'light';
  }
}

function darkMediaQuery(): MediaQueryList | null {
  try {
    if (typeof window.matchMedia !== 'function') return null;
    return window.matchMedia(DARK_MEDIA_QUERY);
  } catch {
    return null;
  }
}

export function ThemeProvider({ children }: { children: ReactNode }) {
  const [preference, setPreferenceState] = useState<ThemePreference>(readInitialPreference);
  const [systemDark, setSystemDark] = useState<boolean>(() => darkMediaQuery()?.matches ?? false);
  // 解析后的主题直接派生：偏好为 system 时取系统当前深浅，否则取显式偏好。
  const theme: Theme = preference === 'system' ? (systemDark ? 'dark' : 'light') : preference;

  // 应用到 DOM。
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    document.documentElement.style.colorScheme = theme;
  }, [theme]);

  // 持久化偏好（存 'light' | 'dark' | 'system'）。
  useEffect(() => {
    try {
      localStorage.setItem(THEME_STORAGE_KEY, preference);
    } catch {
      // 忽略存储不可用
    }
  }, [preference]);

  // 偏好为 system 时监听系统深浅变化；切换为显式偏好或卸载时停止监听。
  useEffect(() => {
    if (preference !== 'system') return;
    const mql = darkMediaQuery();
    if (!mql) return;
    setSystemDark(mql.matches);
    const onChange = () => setSystemDark(mql.matches);
    if (typeof mql.addEventListener === 'function') {
      mql.addEventListener('change', onChange);
      return () => mql.removeEventListener('change', onChange);
    }
    // 旧版 Safari 只有 addListener / removeListener
    mql.addListener(onChange);
    return () => mql.removeListener(onChange);
  }, [preference]);

  // 阅读偏好：挂载时应用一次，并跟随 storage（跨标签页）与同页自定义事件同步。
  useEffect(() => {
    applyReadingPrefs(readReadingPrefs());
    const syncReading = () => {
      applyReadingPrefs(readReadingPrefs());
    };
    const onCustom = (event: Event) => {
      const detail = (event as CustomEvent<ReadingPrefs | undefined>).detail;
      applyReadingPrefs(detail ? normalizeReadingPrefs(detail) : readReadingPrefs());
    };
    const onStorage = (event: StorageEvent) => {
      if (event.key === null || event.key.startsWith('starup.reading')) syncReading();
      if (event.key === null || event.key === THEME_STORAGE_KEY) setPreferenceState(readInitialPreference());
    };
    window.addEventListener(READING_PREFS_EVENT, onCustom);
    window.addEventListener('storage', onStorage);
    return () => {
      window.removeEventListener(READING_PREFS_EVENT, onCustom);
      window.removeEventListener('storage', onStorage);
    };
  }, []);

  const setPreference = useCallback((next: ThemePreference) => setPreferenceState(next), []);
  const setTheme = useCallback((next: Theme) => setPreferenceState(next), []);
  const toggleTheme = useCallback(() => {
    setPreferenceState(theme === 'dark' ? 'light' : 'dark');
  }, [theme]);
  const value = useMemo<ThemeContextValue>(
    () => ({ theme, preference, setTheme, setPreference, toggleTheme }),
    [theme, preference, setTheme, setPreference, toggleTheme],
  );

  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}

export function useTheme(): ThemeContextValue {
  const ctx = useContext(ThemeContext);
  if (!ctx) throw new Error('useTheme 必须在 ThemeProvider 内使用');
  return ctx;
}
