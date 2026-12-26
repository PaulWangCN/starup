// 评测页 · 持续回归（定时计划与回归告警）共用的展示映射与时间格式。
import type { BadgeVariant } from '../ui';
import type { EvalAlertKind, EvalAlertStatus, EvalGateVerdict, EvalSchedule, EvalScheduleTriggerType } from '../../types';

/** 连续运行失败达到该次数后后端自动暂停计划；仅用于界面文案，实际判定以后端为准。 */
export const AUTO_PAUSE_THRESHOLD = 5;

export const ALERT_KIND_META: Record<EvalAlertKind, { label: string; tone: BadgeVariant }> = {
  regression: { label: '回归', tone: 'danger' },
  run_failed: { label: '运行失败', tone: 'warn' },
};

export const ALERT_STATUS_META: Record<EvalAlertStatus, { label: string; tone: BadgeVariant; note: string }> = {
  open: { label: '待确认', tone: 'danger', note: '新出现的回归或运行失败，等待人工确认。' },
  acknowledged: { label: '已确认', tone: 'neutral', note: '已知悉但问题仍在；后续门禁通过后会自动恢复。' },
  resolved: { label: '已恢复', tone: 'success', note: '后续运行已使告警自动关闭。' },
};

export const SCHEDULE_VERDICT_META: Record<EvalGateVerdict, { label: string; shortLabel: string; tone: BadgeVariant }> = {
  pass: { label: '上次通过', shortLabel: '通过', tone: 'success' },
  blocked: { label: '上次检测到回归', shortLabel: '有回归', tone: 'danger' },
  inconclusive: { label: '上次无法判定', shortLabel: '无法判定', tone: 'warn' },
};

/** 数字按中文千分位展示；非有限值回退为 0。 */
export function fmtCount(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return '0';
  return Math.round(n).toLocaleString('zh-CN');
}

/** 通过率（0..1）→ 百分比文本；后端为 null 时显示「—」。 */
export function fmtPassRate(rate: number | null | undefined): string {
  if (rate === null || rate === undefined || !Number.isFinite(rate)) return '—';
  const pct = rate * 100;
  const digits = Math.abs(pct - Math.round(pct)) < 0.05 ? 0 : 1;
  return `${pct.toFixed(digits)}%`;
}

export function scheduleDisplayName(schedule: Pick<EvalSchedule, 'name'>): string {
  const trimmed = (schedule.name ?? '').trim();
  return trimmed || '未命名计划';
}

/** 触发摘要：间隔 →「每 30 分钟 / 每小时 / 每天」；Cron →「Cron · 0 2 * * *」。 */
export function formatInterval(minutes: number | null | undefined): string {
  if (minutes === null || minutes === undefined || !Number.isFinite(minutes) || minutes <= 0) return '按间隔';
  const m = Math.round(minutes);
  if (m % 1440 === 0) return m === 1440 ? '每天' : `每 ${m / 1440} 天`;
  if (m % 60 === 0) return m === 60 ? '每小时' : `每 ${m / 60} 小时`;
  return `每 ${m} 分钟`;
}

export function intervalHuman(minutes: number): string {
  const m = Math.max(1, Math.round(minutes));
  const days = Math.floor(m / 1440);
  const hours = Math.floor((m % 1440) / 60);
  const mins = m % 60;
  const parts: string[] = [];
  if (days) parts.push(`${days} 天`);
  if (hours) parts.push(`${hours} 小时`);
  if (mins) parts.push(`${mins} 分钟`);
  return parts.join(' ') || `${m} 分钟`;
}

export interface ScheduleTriggerLike {
  triggerType: EvalScheduleTriggerType;
  intervalMinutes: number | null;
  cronExpr: string | null;
}

/** 列表里的触发摘要文本（Cron 表达式由调用方决定是否用等宽代码标签渲染）。 */
export function scheduleTriggerText(schedule: ScheduleTriggerLike): string {
  if (schedule.triggerType === 'cron') {
    const expr = (schedule.cronExpr ?? '').trim();
    return expr ? `Cron · ${expr}` : 'Cron';
  }
  return formatInterval(schedule.intervalMinutes);
}

/** 未来相对时间（用于「下次运行」）；短于 1 秒视为即将运行。 */
export function relativeFuture(ts: number, now = Date.now()): string {
  const diff = ts - now;
  if (diff <= 1000) return '即将运行';
  const sec = Math.round(diff / 1000);
  if (sec < 60) return `${sec} 秒后`;
  const min = Math.round(sec / 60);
  if (min < 60) return `${min} 分钟后`;
  const hour = Math.floor(min / 60);
  const remMin = min % 60;
  if (hour < 24) return remMin ? `${hour} 小时 ${remMin} 分钟后` : `${hour} 小时后`;
  const day = Math.floor(hour / 24);
  const remHour = hour % 24;
  return remHour ? `${day} 天 ${remHour} 小时后` : `${day} 天后`;
}

/** 短时间：当年 MM-DD HH:mm，跨年 YYYY-MM-DD；不依赖页面内私有工具。 */
export function shortDateTime(ts: number): string {
  const d = new Date(ts);
  const now = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  if (d.getFullYear() === now.getFullYear()) {
    return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  }
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** 运行 ID 的短形式：去掉 `evalrun-` 前缀后取 8 位，避免所有运行都只显示同一个前缀。 */
export function shortRunId(id: string | null | undefined): string {
  if (!id) return '';
  const raw = id.startsWith('evalrun-') ? id.slice('evalrun-'.length) : id;
  return raw.length > 8 ? raw.slice(0, 8) : raw;
}
