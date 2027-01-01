/**
 * 桌面更新时机策略（纯逻辑，不依赖 electron 运行时，可离线单测）。
 *
 * 取值：
 * - rolling（默认）：更新不中断任务——直接安装重启；新版本启动时 RuntimeHost.ensureRuntime()
 *   会给旧版本 runtime 发 drain(finish-tasks)，老任务在旧进程跑完、新任务进新版本。
 * - immediate：安装前先向 runtime 发 drain(pause-at-boundary)，让运行中任务在安全点暂停，
 *   等它们全部暂停（或超时）后安装；新版本 runtime 启动后自动续跑。
 * - idle-window：等到没有运行中任务（activeRuns === 0）再安装；等待期间冻结自动启动
 *   （POST /api/runtime/autostart {frozen:true}），避免新任务源源不断让空窗永远不来。
 * - quiet-hours：只在用户设定的静默时段（如 02:00–06:00，可跨零点）内安装，时段外等待。
 */

export type UpdateTimingStrategy = 'rolling' | 'immediate' | 'idle-window' | 'quiet-hours';

export const UPDATE_TIMING_STRATEGIES: readonly UpdateTimingStrategy[] = [
  'rolling',
  'immediate',
  'idle-window',
  'quiet-hours',
];

export const DEFAULT_UPDATE_TIMING_STRATEGY: UpdateTimingStrategy = 'rolling';

export interface QuietHours {
  /** 起点 HH:MM（24 小时制，含） */
  start: string;
  /** 终点 HH:MM（24 小时制，不含） */
  end: string;
}

export const DEFAULT_QUIET_HOURS: Readonly<QuietHours> = Object.freeze({ start: '02:00', end: '06:00' });

/** immediate 模式等待任务到达安全点的默认上限：超时后仍安装（任务会被暂停并在新版本续跑）。 */
export const DEFAULT_PAUSE_WAIT_TIMEOUT_MS = 30_000;

export function isUpdateTimingStrategy(value: unknown): value is UpdateTimingStrategy {
  return typeof value === 'string' && (UPDATE_TIMING_STRATEGIES as readonly string[]).includes(value);
}

/** 任意输入归一为合法策略；未知值回退默认 rolling。 */
export function normalizeUpdateTimingStrategy(value: unknown): UpdateTimingStrategy {
  return isUpdateTimingStrategy(value) ? value : DEFAULT_UPDATE_TIMING_STRATEGY;
}

/** 解析 HH:MM（允许 H:MM / 00:00–23:59）；非法返回 null。 */
export function parseClockMinutes(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const match = /^(\d{1,2}):(\d{2})$/.exec(value.trim());
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (!Number.isInteger(hour) || !Number.isInteger(minute)) return null;
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;
  return hour * 60 + minute;
}

/** 分钟数格式化为 HH:MM（24 小时制，取模到一天内）。 */
export function formatClockMinutes(totalMinutes: number): string {
  const day = 24 * 60;
  const normalized = ((Math.round(Number.isFinite(totalMinutes) ? totalMinutes : 0) % day) + day) % day;
  const hour = Math.floor(normalized / 60);
  const minute = normalized % 60;
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

/**
 * 规范化静默时段：非法或起止相同都回退默认值（起止相同意味着无限长或无窗口，语义含糊）。
 * 允许跨零点（start > end）。
 */
export function sanitizeQuietHours(input: unknown): QuietHours {
  const record =
    input && typeof input === 'object' && !Array.isArray(input) ? (input as Record<string, unknown>) : {};
  const start = parseClockMinutes(record.start);
  const end = parseClockMinutes(record.end);
  if (start === null || end === null || start === end) return { ...DEFAULT_QUIET_HOURS };
  return { start: formatClockMinutes(start), end: formatClockMinutes(end) };
}

function toDate(now: number | Date): Date {
  return now instanceof Date ? now : new Date(Number.isFinite(now) ? now : Date.now());
}

/** 一天内的分钟数（含秒的小数部分，保证边界判断精确到毫秒）。 */
function minuteOfDay(date: Date): number {
  return date.getHours() * 60 + date.getMinutes() + date.getSeconds() / 60 + date.getMilliseconds() / 60000;
}

/**
 * 当前是否位于静默时段内：起点含、终点不含。
 * 跨零点（如 22:00–02:00）时满足 t >= start || t < end。
 */
export function isWithinQuietHours(now: number | Date, quiet: QuietHours = DEFAULT_QUIET_HOURS): boolean {
  const safe = sanitizeQuietHours(quiet);
  const start = parseClockMinutes(safe.start) as number;
  const end = parseClockMinutes(safe.end) as number;
  const t = minuteOfDay(toDate(now));
  if (start < end) return t >= start && t < end;
  return t >= start || t < end;
}

/**
 * 距离下一个静默时段起点还有多少分钟：已在时段内返回 0；跨零点同样正确。
 */
export function minutesUntilQuietWindow(now: number | Date, quiet: QuietHours = DEFAULT_QUIET_HOURS): number {
  const safe = sanitizeQuietHours(quiet);
  if (isWithinQuietHours(now, safe)) return 0;
  const start = parseClockMinutes(safe.start) as number;
  const t = minuteOfDay(toDate(now));
  return t < start ? start - t : 24 * 60 - t + start;
}

/** 下一个静默时段起点的绝对时间戳（已在时段内返回当前时间）。 */
export function nextQuietWindowStart(now: number | Date, quiet: QuietHours = DEFAULT_QUIET_HOURS): number {
  const base = toDate(now);
  const minutes = minutesUntilQuietWindow(base, quiet);
  if (minutes <= 0) return base.getTime();
  return base.getTime() + Math.round(minutes * 60_000);
}

export interface UpdateDecisionInput {
  strategy: UpdateTimingStrategy;
  /** runtime 当前运行中任务数（GET /api/runtime/status 的 activeRuns） */
  activeRuns: number;
  /** 当前时间戳（毫秒） */
  now: number;
  /** 静默时段（仅 quiet-hours 使用） */
  quietHours?: QuietHours;
  /** immediate：已发出 pause-at-boundary 的时间戳（未发出传 null/undefined） */
  pauseRequestedAt?: number | null;
  /** immediate：等待任务暂停的上限毫秒数，默认 DEFAULT_PAUSE_WAIT_TIMEOUT_MS */
  pauseTimeoutMs?: number;
  /** idle-window：自动启动是否已冻结 */
  autostartFrozen?: boolean;
  /** 用户取消等待 */
  cancelled?: boolean;
}

export type UpdateDecisionAction =
  | 'install'
  | 'freeze-autostart'
  | 'wait-idle'
  | 'pause-tasks'
  | 'wait-paused'
  | 'wait-quiet'
  | 'cancel';

export interface UpdateDecision {
  action: UpdateDecisionAction;
  /** true 表示调用方现在应执行安装（等价 action === 'install'） */
  install: boolean;
  /** pause-tasks：需要向 runtime POST /api/runtime/drain 的 mode */
  drainMode?: 'pause-at-boundary';
  /** freeze-autostart / cancel：需要设置的自动启动冻结状态 */
  autostartFrozen?: boolean;
  /** wait-quiet：下一个静默时段起点时间戳 */
  until?: number;
  /** wait-paused：预计剩余等待秒数 */
  remainingSeconds?: number;
  /** 面向用户的说明 */
  message: string;
}

function runningCount(activeRuns: unknown): number {
  return typeof activeRuns === 'number' && Number.isFinite(activeRuns) ? Math.max(0, Math.trunc(activeRuns)) : 0;
}

function rollingMessage(activeRuns: number): string {
  return activeRuns > 0
    ? `有 ${activeRuns} 个任务正在运行：更新不会中断它们（老任务在旧版本运行时跑完，新任务用新版本）`
    : '没有运行中的任务，可以立即安装更新';
}

function immediateMessage(activeRuns: number, remainingMs: number): string {
  const seconds = Math.max(1, Math.ceil(remainingMs / 1000));
  return `将中断 ${activeRuns} 个运行中任务，更新后自动继续，预计 ${seconds} 秒`;
}

/**
 * 纯函数：根据策略、运行中任务数与已做过的动作，决定下一步该做什么。
 * 调用方每次轮询（activeRuns 可能变化）或状态变化时调用一次，按返回的 action 执行并回填状态。
 */
export function decideUpdateInstall(input: UpdateDecisionInput): UpdateDecision {
  const activeRuns = runningCount(input?.activeRuns);
  const now = typeof input?.now === 'number' && Number.isFinite(input.now) ? input.now : Date.now();
  const strategy = normalizeUpdateTimingStrategy(input?.strategy);

  if (input?.cancelled) {
    return {
      action: 'cancel',
      install: false,
      ...(input.autostartFrozen ? { autostartFrozen: false } : {}),
      message: '已取消自动安装，稍后可在更新中心手动安装',
    };
  }

  if (strategy === 'rolling') {
    return { action: 'install', install: true, message: rollingMessage(activeRuns) };
  }

  if (strategy === 'quiet-hours') {
    const quiet = sanitizeQuietHours(input?.quietHours);
    if (isWithinQuietHours(now, quiet)) {
      return {
        action: 'install',
        install: true,
        message: `当前处于静默更新时段（${quiet.start}–${quiet.end}），自动安装更新`,
      };
    }
    const until = nextQuietWindowStart(now, quiet);
    const waitMinutes = Math.max(1, Math.round((until - now) / 60_000));
    return {
      action: 'wait-quiet',
      install: false,
      until,
      message: `等待静默时段（${quiet.start}–${quiet.end}）自动安装，约 ${waitMinutes} 分钟后开始`,
    };
  }

  if (strategy === 'idle-window') {
    if (activeRuns <= 0) {
      return { action: 'install', install: true, message: '没有运行中的任务，自动安装更新' };
    }
    if (!input.autostartFrozen) {
      return {
        action: 'freeze-autostart',
        install: false,
        autostartFrozen: true,
        message: `等待 ${activeRuns} 个运行中任务结束后自动安装（已暂停自动启动新任务）`,
      };
    }
    return {
      action: 'wait-idle',
      install: false,
      autostartFrozen: true,
      message: `等待 ${activeRuns} 个运行中任务结束后自动安装`,
    };
  }

  // immediate
  const timeoutMs =
    typeof input.pauseTimeoutMs === 'number' && Number.isFinite(input.pauseTimeoutMs) && input.pauseTimeoutMs > 0
      ? input.pauseTimeoutMs
      : DEFAULT_PAUSE_WAIT_TIMEOUT_MS;
  if (activeRuns <= 0) {
    const paused =
      typeof input.pauseRequestedAt === 'number' && Number.isFinite(input.pauseRequestedAt) && input.pauseRequestedAt > 0;
    return {
      action: 'install',
      install: true,
      message: paused ? '运行中任务已在安全点暂停，立即安装更新（更新后自动继续）' : '没有运行中的任务，立即安装更新',
    };
  }
  const requestedAt =
    typeof input.pauseRequestedAt === 'number' && Number.isFinite(input.pauseRequestedAt) && input.pauseRequestedAt > 0
      ? input.pauseRequestedAt
      : null;
  if (requestedAt === null) {
    return {
      action: 'pause-tasks',
      install: false,
      drainMode: 'pause-at-boundary',
      remainingSeconds: Math.ceil(timeoutMs / 1000),
      message: immediateMessage(activeRuns, timeoutMs),
    };
  }
  const elapsed = Math.max(0, now - requestedAt);
  if (elapsed >= timeoutMs) {
    return {
      action: 'install',
      install: true,
      message: `等待任务到达安全点超时，直接安装更新（将中断 ${activeRuns} 个运行中任务，更新后自动继续）`,
    };
  }
  const remainingMs = timeoutMs - elapsed;
  return {
    action: 'wait-paused',
    install: false,
    remainingSeconds: Math.ceil(remainingMs / 1000),
    message: immediateMessage(activeRuns, remainingMs),
  };
}
