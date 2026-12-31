// 阅读偏好：阅读宽度 / 内容字号 / 信息密度 / 动效。
// 纯 localStorage + document.documentElement.dataset 实现；首屏由 /theme-init.js 同步应用避免闪烁。

export type ReadingWidth = 'standard' | 'wide' | 'full';
export type ReadingFontSize = 'small' | 'standard' | 'large';
export type ReadingDensity = 'comfortable' | 'compact';
export type ReadingMotion = 'system' | 'reduce';

export interface ReadingPrefs {
  width: ReadingWidth;
  fontSize: ReadingFontSize;
  density: ReadingDensity;
  motion: ReadingMotion;
}

export const READING_PREFS_KEY = 'starup.reading';
/** 同页同步事件：applyReadingPrefs 应用后派发，detail 为规范化后的 ReadingPrefs。 */
export const READING_PREFS_EVENT = 'starup:reading-prefs';

export const DEFAULT_READING_PREFS: ReadingPrefs = {
  width: 'standard',
  fontSize: 'standard',
  density: 'comfortable',
  motion: 'system',
};

const WIDTH_VALUES: readonly ReadingWidth[] = ['standard', 'wide', 'full'];
const FONT_SIZE_VALUES: readonly ReadingFontSize[] = ['small', 'standard', 'large'];
const DENSITY_VALUES: readonly ReadingDensity[] = ['comfortable', 'compact'];
const MOTION_VALUES: readonly ReadingMotion[] = ['system', 'reduce'];

function pick<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value) ? (value as T) : fallback;
}

/** 把任意输入（JSON 解析结果 / 事件 detail / 部分补丁）归一成合法偏好，字段非法时逐项回退默认。 */
export function normalizeReadingPrefs(raw: unknown): ReadingPrefs {
  const source = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  return {
    width: pick(source.width, WIDTH_VALUES, DEFAULT_READING_PREFS.width),
    fontSize: pick(source.fontSize, FONT_SIZE_VALUES, DEFAULT_READING_PREFS.fontSize),
    density: pick(source.density, DENSITY_VALUES, DEFAULT_READING_PREFS.density),
    motion: pick(source.motion, MOTION_VALUES, DEFAULT_READING_PREFS.motion),
  };
}

export function readReadingPrefs(): ReadingPrefs {
  try {
    const raw = localStorage.getItem(READING_PREFS_KEY);
    if (!raw) return { ...DEFAULT_READING_PREFS };
    return normalizeReadingPrefs(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_READING_PREFS };
  }
}

let lastAppliedKey: string | null = null;

function prefsKey(prefs: ReadingPrefs): string {
  return `${prefs.width}|${prefs.fontSize}|${prefs.density}|${prefs.motion}`;
}

/**
 * 把阅读偏好写到 <html data-read-width / data-read-font-size / data-density / data-motion>，
 * 并派发 READING_PREFS_EVENT 供同页组件同步（监听方只更新状态，不要再调用本函数）。
 * 幂等：与上次应用的值相同时不重复写 DOM、不重复派发，避免事件回声。
 */
export function applyReadingPrefs(prefs: ReadingPrefs): ReadingPrefs {
  const next = normalizeReadingPrefs(prefs);
  const key = prefsKey(next);
  if (key === lastAppliedKey) return next;
  lastAppliedKey = key;
  if (typeof document !== 'undefined') {
    const { dataset } = document.documentElement;
    dataset.readWidth = next.width;
    dataset.readFontSize = next.fontSize;
    dataset.density = next.density;
    dataset.motion = next.motion;
  }
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
    try {
      window.dispatchEvent(new CustomEvent<ReadingPrefs>(READING_PREFS_EVENT, { detail: next }));
    } catch {
      // 忽略事件派发失败
    }
  }
  return next;
}

/** 读-合并-写 localStorage['starup.reading'] 并即时应用。 */
export function saveReadingPrefs(patch: Partial<ReadingPrefs>): ReadingPrefs {
  const next = normalizeReadingPrefs({ ...readReadingPrefs(), ...patch });
  try {
    localStorage.setItem(READING_PREFS_KEY, JSON.stringify(next));
  } catch {
    // 忽略存储不可用
  }
  return applyReadingPrefs(next);
}
