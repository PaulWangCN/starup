/**
 * 桌面顺手包 · 偏好持久化纯逻辑（不依赖 electron 运行时，可离线单测）。
 *
 * 偏好保存到 USER_DATA_DIR/desktop-preferences.json：
 * - 缺失、空文件、损坏 JSON 或非对象内容一律回退默认值；
 * - sanitize 只接受已知布尔键，未知键/非布尔值被丢弃；
 * - save 采用「同目录临时文件 + rename」原子替换，失败时清理临时文件。
 */
import * as fs from 'fs';
import * as path from 'path';
import {
  DEFAULT_QUIET_HOURS,
  DEFAULT_UPDATE_TIMING_STRATEGY,
  normalizeUpdateTimingStrategy,
  sanitizeQuietHours,
  type UpdateTimingStrategy,
} from './updateStrategy';

export const DESKTOP_PREFERENCES_FILENAME = 'desktop-preferences.json';

export interface DesktopPreferences {
  /** 有运行中任务时阻止系统休眠 */
  preventSleep: boolean;
  /** 新收件箱事项触发桌面通知 */
  inboxNotifications: boolean;
  /** 桌面通知静音（不播放提示音） */
  inboxNotificationsSilent: boolean;
  /** 更新安装时机策略（rolling 默认 / immediate / idle-window / quiet-hours） */
  updateStrategy: UpdateTimingStrategy;
  /** 静默更新时段起点 HH:MM（仅 quiet-hours 使用，可跨零点） */
  updateQuietStart: string;
  /** 静默更新时段终点 HH:MM（不含） */
  updateQuietEnd: string;
}

export const DEFAULT_DESKTOP_PREFERENCES: Readonly<DesktopPreferences> = Object.freeze({
  preventSleep: true,
  inboxNotifications: true,
  inboxNotificationsSilent: false,
  updateStrategy: DEFAULT_UPDATE_TIMING_STRATEGY,
  updateQuietStart: DEFAULT_QUIET_HOURS.start,
  updateQuietEnd: DEFAULT_QUIET_HOURS.end,
});

const BOOLEAN_PREFERENCE_KEYS: ReadonlyArray<'preventSleep' | 'inboxNotifications' | 'inboxNotificationsSilent'> = [
  'preventSleep',
  'inboxNotifications',
  'inboxNotificationsSilent',
];

/**
 * 仅保留已知键：布尔键只接受布尔值；更新策略回退 rolling；静默时段非法/起止相同回退默认
 * （未知键与非对象输入一律回退默认）
 */
export function sanitizeDesktopPreferences(input: unknown): DesktopPreferences {
  const sanitized: DesktopPreferences = { ...DEFAULT_DESKTOP_PREFERENCES };
  if (!input || typeof input !== 'object' || Array.isArray(input)) return sanitized;
  const record = input as Record<string, unknown>;
  for (const key of BOOLEAN_PREFERENCE_KEYS) {
    const value = record[key];
    if (typeof value === 'boolean') sanitized[key] = value;
  }
  sanitized.updateStrategy = normalizeUpdateTimingStrategy(record.updateStrategy);
  const quiet = sanitizeQuietHours({ start: record.updateQuietStart, end: record.updateQuietEnd });
  sanitized.updateQuietStart = quiet.start;
  sanitized.updateQuietEnd = quiet.end;
  return sanitized;
}

/** USER_DATA_DIR/desktop-preferences.json */
export function resolveDesktopPreferencesPath(userDataDir: string): string {
  const dir = typeof userDataDir === 'string' ? userDataDir.trim() : '';
  return path.join(dir || '.', DESKTOP_PREFERENCES_FILENAME);
}

/** 读取偏好；文件缺失/损坏/不可读时回退默认值，绝不抛错 */
export function loadDesktopPreferences(filePath: string): DesktopPreferences {
  try {
    if (typeof filePath !== 'string' || !filePath.trim()) return { ...DEFAULT_DESKTOP_PREFERENCES };
    const raw = fs.readFileSync(filePath, 'utf8');
    if (!raw.trim()) return { ...DEFAULT_DESKTOP_PREFERENCES };
    return sanitizeDesktopPreferences(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_DESKTOP_PREFERENCES };
  }
}

/** 原子保存偏好（自动创建父目录），返回实际写入的规范化偏好 */
export function saveDesktopPreferences(filePath: string, input: unknown): DesktopPreferences {
  const prefs = sanitizeDesktopPreferences(input);
  if (typeof filePath !== 'string' || !filePath.trim()) {
    throw new Error('桌面偏好保存路径为空');
  }
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  try {
    fs.writeFileSync(tmpPath, `${JSON.stringify(prefs, null, 2)}\n`, 'utf8');
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // 清理失败不掩盖原始错误
    }
    throw err;
  }
  return prefs;
}
