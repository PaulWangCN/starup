/**
 * 前端通用格式化（web/src/lib/format.ts）单测，重点覆盖对话消息时间 formatMessageTime：
 * 当天 → HH:mm；当年跨天 → MM-DD HH:mm；跨年 → YYYY-MM-DD HH:mm；无效值 → 空串。
 * 时间戳统一用本地时间构造并显式注入 now，避免时区/跨日导致偶发失败。
 * 被测模块在前端目录，按运行时 require 加载，不写顶层 import（见 message-role.test.ts）。
 */
export {};

interface FormatModule {
  formatMessageTime(ts: number, now?: number): string;
}

const { formatMessageTime } = require('../../../web/src/lib/format') as FormatModule;

const at = (y: number, m: number, d: number, h = 0, min = 0): number => new Date(y, m - 1, d, h, min, 0, 0).getTime();

describe('formatMessageTime：对话消息紧凑时间', () => {
  const now = at(2027, 1, 2, 17, 33);

  test('与 now 同一天 → HH:mm', () => {
    expect(formatMessageTime(at(2027, 1, 2, 9, 5), now)).toBe('09:05');
    expect(formatMessageTime(at(2027, 1, 2, 0, 0), now)).toBe('00:00');
    expect(formatMessageTime(at(2027, 1, 2, 23, 59), now)).toBe('23:59');
  });

  test('与 now 同年但不同天 → MM-DD HH:mm', () => {
    expect(formatMessageTime(at(2027, 1, 1, 12, 30), now)).toBe('01-01 12:30');
    expect(formatMessageTime(at(2027, 12, 31, 8, 7), now)).toBe('12-31 08:07');
    // 月日与时刻都相同但跨年，仍按跨年格式输出
    expect(formatMessageTime(at(2026, 1, 2, 17, 33), now)).toBe('2026-01-02 17:33');
  });

  test('跨年 → YYYY-MM-DD HH:mm', () => {
    expect(formatMessageTime(at(2026, 12, 31, 23, 59), now)).toBe('2026-12-31 23:59');
    expect(formatMessageTime(at(2028, 3, 4, 5, 6), now)).toBe('2028-03-04 05:06');
  });

  test('无效值返回空字符串', () => {
    expect(formatMessageTime(0, now)).toBe('');
    expect(formatMessageTime(-1, now)).toBe('');
    expect(formatMessageTime(Number.NaN, now)).toBe('');
    expect(formatMessageTime(Number.POSITIVE_INFINITY, now)).toBe('');
    expect(formatMessageTime(undefined as unknown as number, now)).toBe('');
  });

  test('now 缺省或非法时回退当前时间（不抛错、仍输出紧凑格式）', () => {
    // 用当前时间作消息时间：now 缺省/非法 → 回退当前时间 → 必为「当天」→ HH:mm
    expect(formatMessageTime(Date.now())).toMatch(/^\d{2}:\d{2}$/);
    expect(formatMessageTime(Date.now(), Number.NaN)).toMatch(/^\d{2}:\d{2}$/);
  });
});
