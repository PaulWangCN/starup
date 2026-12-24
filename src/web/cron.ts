/**
 * StarUp 5.0 轻量 Cron 解析器（5 字段：分 时 日 月 周，本机时区）。
 * 只做 StarUp 定时任务需要的事：严格校验、计算下一次触发时间；
 * 不引入额外依赖，也不支持秒级字段与非标准扩展（如 L / W / #）。
 */
import { BadRequestError } from './types';

export interface CronFields {
  minutes: number[];
  hours: number[];
  daysOfMonth: number[];
  months: number[];
  daysOfWeek: number[];
  domRestricted: boolean;
  dowRestricted: boolean;
  expr: string;
}

const FIELD_RANGES: Array<{ min: number; max: number; label: string }> = [
  { min: 0, max: 59, label: '分' },
  { min: 0, max: 23, label: '时' },
  { min: 1, max: 31, label: '日' },
  { min: 1, max: 12, label: '月' },
  { min: 0, max: 7, label: '周' },
];

const MAX_DAYS_AHEAD = 366 * 5 + 2;

function parseField(raw: string, index: number): { values: number[]; wildcard: boolean } {
  const range = FIELD_RANGES[index];
  const values = new Set<number>();
  for (const part of raw.split(',')) {
    if (!part) throw new BadRequestError(`Cron ${range.label}字段存在空项`);
    const [base, stepRaw, extra] = part.split('/');
    if (extra !== undefined || base === '' || stepRaw === '') {
      throw new BadRequestError(`Cron ${range.label}字段格式不正确：${part}`);
    }
    let step = 1;
    if (stepRaw !== undefined) {
      if (!/^\d+$/.test(stepRaw)) throw new BadRequestError(`Cron ${range.label}字段步长必须是正整数`);
      step = Number(stepRaw);
      if (step < 1) throw new BadRequestError(`Cron ${range.label}字段步长必须大于 0`);
    }
    let lo: number;
    let hi: number;
    if (base === '*') {
      lo = range.min;
      hi = range.max;
    } else if (base.includes('-')) {
      const [a, b, more] = base.split('-');
      if (more !== undefined || !/^\d+$/.test(a) || !/^\d+$/.test(b)) {
        throw new BadRequestError(`Cron ${range.label}字段范围格式不正确：${part}`);
      }
      lo = Number(a);
      hi = Number(b);
      if (lo > hi) throw new BadRequestError(`Cron ${range.label}字段范围起点不能大于终点：${part}`);
    } else {
      if (!/^\d+$/.test(base)) throw new BadRequestError(`Cron ${range.label}字段不是数字：${part}`);
      lo = Number(base);
      hi = stepRaw !== undefined ? range.max : lo;
    }
    if (lo < range.min || hi > range.max) {
      throw new BadRequestError(`Cron ${range.label}字段超出范围 ${range.min}-${range.max}：${part}`);
    }
    for (let v = lo; v <= hi; v += step) {
      if (index === 4 && v === 7) values.add(0);
      else values.add(v);
    }
  }
  const sorted = [...values].sort((a, b) => a - b);
  if (sorted.length === 0) throw new BadRequestError(`Cron ${range.label}字段没有可用取值`);
  return { values: sorted, wildcard: raw === '*' };
}

/** 解析并校验 5 字段 Cron；非法表达式抛出 BadRequestError（带字段级提示）。 */
export function parseCron(expr: string): CronFields {
  const normalized = String(expr ?? '').trim().replace(/\s+/g, ' ');
  if (!normalized) throw new BadRequestError('请填写 Cron 表达式');
  const parts = normalized.split(' ');
  if (parts.length !== 5) {
    throw new BadRequestError('Cron 表达式需要 5 个字段（分 时 日 月 周），例如 0 9 * * 1-5');
  }
  const [minutes, hours, daysOfMonth, months, daysOfWeek] = parts.map((part, i) => parseField(part, i));
  return {
    minutes: minutes.values,
    hours: hours.values,
    daysOfMonth: daysOfMonth.values,
    months: months.values,
    daysOfWeek: daysOfWeek.values,
    domRestricted: !daysOfMonth.wildcard,
    dowRestricted: !daysOfWeek.wildcard,
    expr: normalized,
  };
}

/** 计算严格晚于 afterMs 的下一次触发时间（本机时区）；5 年内无解返回 null。 */
export function nextCronAfter(exprOrFields: string | CronFields, afterMs: number): number | null {
  const f = typeof exprOrFields === 'string' ? parseCron(exprOrFields) : exprOrFields;
  if (!Number.isFinite(afterMs)) return null;
  // 先对齐到下一分钟，避免同一分钟内重复触发。
  const first = new Date(Math.floor(afterMs / 60000) * 60000);
  first.setMinutes(first.getMinutes() + 1);
  let cursor = new Date(first.getFullYear(), first.getMonth(), first.getDate());
  for (let i = 0; i < MAX_DAYS_AHEAD; i++) {
    const y = cursor.getFullYear();
    const mo = cursor.getMonth() + 1;
    const d = cursor.getDate();
    if (f.months.includes(mo)) {
      const domMatch = f.daysOfMonth.includes(d);
      const dowMatch = f.daysOfWeek.includes(cursor.getDay());
      const dayMatch =
        f.domRestricted && f.dowRestricted
          ? domMatch || dowMatch
          : f.domRestricted
            ? domMatch
            : f.dowRestricted
              ? dowMatch
              : true;
      if (dayMatch) {
        for (const h of f.hours) {
          for (const m of f.minutes) {
            const cand = new Date(y, mo - 1, d, h, m, 0, 0);
            // 夏令时跳过的本地时间会被 Date 归一化成另一个时刻，需跳过以免提前/错位触发。
            if (
              cand.getFullYear() !== y ||
              cand.getMonth() !== mo - 1 ||
              cand.getDate() !== d ||
              cand.getHours() !== h ||
              cand.getMinutes() !== m
            ) {
              continue;
            }
            const ts = cand.getTime();
            if (ts > afterMs) return ts;
          }
        }
      }
    }
    cursor = new Date(y, mo - 1, d + 1);
  }
  return null;
}

/** 校验表达式并在未来 5 年内有可执行时间；返回规范化后的表达式与首次触发时间。 */
export function validateCron(expr: string, afterMs: number): { expr: string; nextRunAt: number } {
  const fields = parseCron(expr);
  const nextRunAt = nextCronAfter(fields, afterMs);
  if (nextRunAt === null) {
    throw new BadRequestError('Cron 表达式在未来 5 年内没有可执行时间，请检查日期与月份组合');
  }
  return { expr: fields.expr, nextRunAt };
}

/** 把时长换算成分钟（用于 API 层友好校验）；不支持 0。 */
export function normalizeIntervalMinutes(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < 1 || n > 525600) {
    throw new BadRequestError('运行间隔必须是 1 到 525600 之间的整数分钟（最长 365 天）');
  }
  return n;
}
