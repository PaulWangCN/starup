/**
 * 更新时机策略纯逻辑单测（不启动 Electron，可离线运行）。
 */
import {
  DEFAULT_PAUSE_WAIT_TIMEOUT_MS,
  DEFAULT_QUIET_HOURS,
  DEFAULT_UPDATE_TIMING_STRATEGY,
  UPDATE_TIMING_STRATEGIES,
  decideUpdateInstall,
  formatClockMinutes,
  isUpdateTimingStrategy,
  isWithinQuietHours,
  minutesUntilQuietWindow,
  nextQuietWindowStart,
  normalizeUpdateTimingStrategy,
  parseClockMinutes,
  sanitizeQuietHours,
} from '../updateStrategy';

/** 本地时间构造，避免测试依赖运行机器时区。 */
function at(hour: number, minute: number, second = 0): number {
  return new Date(2027, 0, 1, hour, minute, second, 0).getTime();
}

describe('策略取值与归一', () => {
  it('默认策略为 rolling，合法取值共四个', () => {
    expect(DEFAULT_UPDATE_TIMING_STRATEGY).toBe('rolling');
    expect([...UPDATE_TIMING_STRATEGIES]).toEqual(['rolling', 'immediate', 'idle-window', 'quiet-hours']);
    expect(isUpdateTimingStrategy('rolling')).toBe(true);
    expect(isUpdateTimingStrategy('quiet-hours')).toBe(true);
    expect(isUpdateTimingStrategy('never')).toBe(false);
    expect(isUpdateTimingStrategy(null)).toBe(false);
  });

  it('未知值一律回退 rolling', () => {
    expect(normalizeUpdateTimingStrategy(undefined)).toBe('rolling');
    expect(normalizeUpdateTimingStrategy('bogus')).toBe('rolling');
    expect(normalizeUpdateTimingStrategy('immediate')).toBe('immediate');
    expect(normalizeUpdateTimingStrategy('idle-window')).toBe('idle-window');
  });
});

describe('静默时段解析与跨零点判断', () => {
  it('parseClockMinutes 解析 HH:MM / H:MM 并拒绝非法值', () => {
    expect(parseClockMinutes('02:00')).toBe(120);
    expect(parseClockMinutes('2:05')).toBe(125);
    expect(parseClockMinutes('23:59')).toBe(1439);
    expect(parseClockMinutes('24:00')).toBeNull();
    expect(parseClockMinutes('12:60')).toBeNull();
    expect(parseClockMinutes('noon')).toBeNull();
    expect(parseClockMinutes(120)).toBeNull();
  });

  it('formatClockMinutes 取模到一天并补零', () => {
    expect(formatClockMinutes(120)).toBe('02:00');
    expect(formatClockMinutes(0)).toBe('00:00');
    expect(formatClockMinutes(1440)).toBe('00:00');
    expect(formatClockMinutes(-60)).toBe('23:00');
  });

  it('sanitizeQuietHours 非法或起止相同回退默认值', () => {
    expect(sanitizeQuietHours({ start: '01:30', end: '05:15' })).toEqual({ start: '01:30', end: '05:15' });
    expect(sanitizeQuietHours({ start: '03:00', end: '03:00' })).toEqual(DEFAULT_QUIET_HOURS);
    expect(sanitizeQuietHours({ start: 'oops', end: '06:00' })).toEqual(DEFAULT_QUIET_HOURS);
    expect(sanitizeQuietHours(null)).toEqual(DEFAULT_QUIET_HOURS);
  });

  it('同一天内的时段：起点含、终点不含', () => {
    const quiet = { start: '02:00', end: '06:00' };
    expect(isWithinQuietHours(at(2, 0), quiet)).toBe(true);
    expect(isWithinQuietHours(at(5, 59, 59), quiet)).toBe(true);
    expect(isWithinQuietHours(at(6, 0), quiet)).toBe(false);
    expect(isWithinQuietHours(at(1, 59), quiet)).toBe(false);
    expect(isWithinQuietHours(at(12, 0), quiet)).toBe(false);
  });

  it('跨零点时段（22:00–02:00）覆盖午夜前后', () => {
    const quiet = { start: '22:00', end: '02:00' };
    expect(isWithinQuietHours(at(22, 0), quiet)).toBe(true);
    expect(isWithinQuietHours(at(23, 30), quiet)).toBe(true);
    expect(isWithinQuietHours(at(0, 30), quiet)).toBe(true);
    expect(isWithinQuietHours(at(1, 59), quiet)).toBe(true);
    expect(isWithinQuietHours(at(2, 0), quiet)).toBe(false);
    expect(isWithinQuietHours(at(12, 0), quiet)).toBe(false);
    expect(isWithinQuietHours(at(21, 59), quiet)).toBe(false);
  });

  it('minutesUntilQuietWindow：时段内为 0，时段外给出到起点的分钟数（含跨零点）', () => {
    const quiet = { start: '22:00', end: '02:00' };
    expect(minutesUntilQuietWindow(at(23, 0), quiet)).toBe(0);
    expect(minutesUntilQuietWindow(at(12, 0), quiet)).toBe(600);
    expect(minutesUntilQuietWindow(at(23, 0), { start: '02:00', end: '06:00' })).toBe(180);
    expect(minutesUntilQuietWindow(at(1, 0), { start: '02:00', end: '06:00' })).toBe(60);
    expect(nextQuietWindowStart(at(23, 0), { start: '02:00', end: '06:00' })).toBe(at(2, 0) + 24 * 60 * 60 * 1000);
    expect(nextQuietWindowStart(at(3, 0), { start: '02:00', end: '06:00' })).toBe(at(3, 0));
  });
});

describe('decideUpdateInstall · rolling（默认）', () => {
  it('有运行中任务也直接安装，并说明不会中断', () => {
    const decision = decideUpdateInstall({ strategy: 'rolling', activeRuns: 3, now: at(12, 0) });
    expect(decision.action).toBe('install');
    expect(decision.install).toBe(true);
    expect(decision.message).toContain('3 个任务正在运行');
    expect(decision.message).toContain('不会中断');
    expect(decision.drainMode).toBeUndefined();
  });

  it('没有运行中任务也直接安装', () => {
    const decision = decideUpdateInstall({ strategy: 'rolling', activeRuns: 0, now: at(12, 0) });
    expect(decision.action).toBe('install');
    expect(decision.install).toBe(true);
  });
});

describe('decideUpdateInstall · immediate', () => {
  it('有任务且未发 drain：先暂停任务（pause-at-boundary）', () => {
    const decision = decideUpdateInstall({ strategy: 'immediate', activeRuns: 2, now: at(12, 0) });
    expect(decision.action).toBe('pause-tasks');
    expect(decision.install).toBe(false);
    expect(decision.drainMode).toBe('pause-at-boundary');
    expect(decision.message).toBe('将中断 2 个运行中任务，更新后自动继续，预计 30 秒');
    expect(decision.remainingSeconds).toBe(30);
  });

  it('已发 drain 且任务未停：继续等待并递减剩余秒数', () => {
    const requestedAt = at(12, 0);
    const wait1 = decideUpdateInstall({
      strategy: 'immediate',
      activeRuns: 2,
      now: requestedAt + 1_000,
      pauseRequestedAt: requestedAt,
    });
    expect(wait1.action).toBe('wait-paused');
    expect(wait1.install).toBe(false);
    expect(wait1.remainingSeconds).toBe(29);
    expect(wait1.message).toContain('2 个运行中任务');

    const wait2 = decideUpdateInstall({
      strategy: 'immediate',
      activeRuns: 1,
      now: requestedAt + 10_000,
      pauseRequestedAt: requestedAt,
    });
    expect(wait2.action).toBe('wait-paused');
    expect(wait2.remainingSeconds).toBe(20);
  });

  it('任务全部到安全点（activeRuns 归零）：立即安装', () => {
    const requestedAt = at(12, 0);
    const decision = decideUpdateInstall({
      strategy: 'immediate',
      activeRuns: 0,
      now: requestedAt + 5_000,
      pauseRequestedAt: requestedAt,
    });
    expect(decision.action).toBe('install');
    expect(decision.install).toBe(true);
    expect(decision.message).toContain('自动继续');
  });

  it('等待超过上限：不再等，直接安装', () => {
    const requestedAt = at(12, 0);
    const decision = decideUpdateInstall({
      strategy: 'immediate',
      activeRuns: 2,
      now: requestedAt + DEFAULT_PAUSE_WAIT_TIMEOUT_MS,
      pauseRequestedAt: requestedAt,
    });
    expect(decision.action).toBe('install');
    expect(decision.message).toContain('超时');
  });

  it('没有任务时不需要 drain，直接安装', () => {
    const decision = decideUpdateInstall({ strategy: 'immediate', activeRuns: 0, now: at(12, 0) });
    expect(decision.action).toBe('install');
    expect(decision.drainMode).toBeUndefined();
  });

  it('支持自定义等待上限（预计秒数随上限变化）', () => {
    const decision = decideUpdateInstall({
      strategy: 'immediate',
      activeRuns: 1,
      now: at(12, 0),
      pauseTimeoutMs: 8_000,
    });
    expect(decision.action).toBe('pause-tasks');
    expect(decision.message).toContain('预计 8 秒');
  });
});

describe('decideUpdateInstall · idle-window', () => {
  it('有任务且未冻结：先冻结自动启动再等待', () => {
    const decision = decideUpdateInstall({ strategy: 'idle-window', activeRuns: 4, now: at(12, 0) });
    expect(decision.action).toBe('freeze-autostart');
    expect(decision.autostartFrozen).toBe(true);
    expect(decision.install).toBe(false);
    expect(decision.message).toContain('4 个运行中任务');
  });

  it('已冻结但任务仍在跑：继续等待；任务逐步减少时文案跟随', () => {
    const wait1 = decideUpdateInstall({
      strategy: 'idle-window',
      activeRuns: 4,
      autostartFrozen: true,
      now: at(12, 0),
    });
    expect(wait1.action).toBe('wait-idle');
    expect(wait1.autostartFrozen).toBe(true);
    expect(wait1.install).toBe(false);

    const wait2 = decideUpdateInstall({
      strategy: 'idle-window',
      activeRuns: 1,
      autostartFrozen: true,
      now: at(12, 5),
    });
    expect(wait2.action).toBe('wait-idle');
    expect(wait2.message).toContain('1 个运行中任务');
  });

  it('activeRuns 归零后立即安装', () => {
    const decision = decideUpdateInstall({
      strategy: 'idle-window',
      activeRuns: 0,
      autostartFrozen: true,
      now: at(12, 10),
    });
    expect(decision.action).toBe('install');
    expect(decision.install).toBe(true);
  });

  it('没有任务时不必冻结，直接安装', () => {
    const decision = decideUpdateInstall({ strategy: 'idle-window', activeRuns: 0, now: at(12, 0) });
    expect(decision.action).toBe('install');
    expect(decision.autostartFrozen).toBeUndefined();
  });
});

describe('decideUpdateInstall · quiet-hours', () => {
  const quiet = { start: '02:00', end: '06:00' };

  it('时段内直接安装（即使有任务）', () => {
    const decision = decideUpdateInstall({
      strategy: 'quiet-hours',
      activeRuns: 2,
      now: at(3, 0),
      quietHours: quiet,
    });
    expect(decision.action).toBe('install');
    expect(decision.install).toBe(true);
    expect(decision.message).toContain('02:00–06:00');
  });

  it('时段外等待并给出下一个窗口起点', () => {
    const decision = decideUpdateInstall({
      strategy: 'quiet-hours',
      activeRuns: 0,
      now: at(23, 0),
      quietHours: quiet,
    });
    expect(decision.action).toBe('wait-quiet');
    expect(decision.install).toBe(false);
    expect(decision.until).toBe(at(2, 0) + 24 * 60 * 60 * 1000);
    expect(decision.message).toContain('02:00–06:00');
  });

  it('边界时刻：起点安装、终点等待', () => {
    const start = decideUpdateInstall({ strategy: 'quiet-hours', activeRuns: 0, now: at(2, 0), quietHours: quiet });
    expect(start.action).toBe('install');
    const end = decideUpdateInstall({ strategy: 'quiet-hours', activeRuns: 0, now: at(6, 0), quietHours: quiet });
    expect(end.action).toBe('wait-quiet');
  });

  it('跨零点时段（22:00–02:00）：午夜前后都安装，白天等待', () => {
    const night = { start: '22:00', end: '02:00' };
    expect(decideUpdateInstall({ strategy: 'quiet-hours', activeRuns: 1, now: at(23, 0), quietHours: night }).action).toBe('install');
    expect(decideUpdateInstall({ strategy: 'quiet-hours', activeRuns: 1, now: at(1, 0), quietHours: night }).action).toBe('install');
    const noon = decideUpdateInstall({ strategy: 'quiet-hours', activeRuns: 0, now: at(12, 0), quietHours: night });
    expect(noon.action).toBe('wait-quiet');
    expect(noon.until).toBe(at(22, 0));
  });

  it('未提供 quietHours 时用默认 02:00–06:00', () => {
    expect(decideUpdateInstall({ strategy: 'quiet-hours', activeRuns: 0, now: at(3, 0) }).action).toBe('install');
    expect(decideUpdateInstall({ strategy: 'quiet-hours', activeRuns: 0, now: at(12, 0) }).action).toBe('wait-quiet');
  });
});

describe('取消等待与异常输入', () => {
  it('取消时解冻自动启动（仅冻结过才发解冻）', () => {
    const frozen = decideUpdateInstall({
      strategy: 'idle-window',
      activeRuns: 3,
      autostartFrozen: true,
      cancelled: true,
      now: at(12, 0),
    });
    expect(frozen.action).toBe('cancel');
    expect(frozen.install).toBe(false);
    expect(frozen.autostartFrozen).toBe(false);

    const notFrozen = decideUpdateInstall({
      strategy: 'quiet-hours',
      activeRuns: 0,
      cancelled: true,
      now: at(12, 0),
    });
    expect(notFrozen.action).toBe('cancel');
    expect(notFrozen.autostartFrozen).toBeUndefined();
  });

  it('activeRuns 为负数或非数字时按 0 处理', () => {
    expect(decideUpdateInstall({ strategy: 'idle-window', activeRuns: -5, now: at(12, 0) }).action).toBe('install');
    expect(
      decideUpdateInstall({ strategy: 'immediate', activeRuns: Number.NaN as unknown as number, now: at(12, 0) }).action
    ).toBe('install');
  });
});
