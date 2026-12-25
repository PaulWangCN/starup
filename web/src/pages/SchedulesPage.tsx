import { useCallback, useEffect, useRef, useState } from 'react';
import type { LucideIcon } from 'lucide-react';
import {
  Activity,
  AlarmClock,
  AlertTriangle,
  ArrowUpRight,
  Bot,
  CalendarClock,
  CalendarDays,
  CalendarRange,
  ChevronDown,
  CircleAlert,
  CircleCheck,
  CirclePause,
  CirclePlay,
  CircleSlash,
  CircleX,
  Clock3,
  FolderGit2,
  GitBranch,
  Hash,
  History,
  Inbox,
  ListTodo,
  MessageSquare,
  Pause,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Repeat,
  RotateCcw,
  ShieldCheck,
  Sparkles,
  Trash2,
  Zap,
} from 'lucide-react';
import { api, errMsg } from '../api';
import {
  Badge,
  Button,
  ConfirmDialog,
  ErrorBanner,
  Field,
  IconButton,
  InlineError,
  Input,
  Modal,
  Select,
  Switch,
  Textarea,
  type BadgeVariant,
} from '../components/ui';
import { useToast } from '../components/ToastProvider';
import { useInvalidate } from '../lib/events';
import { cx } from '../lib/cx';
import { firstLine, formatDate, formatDateTime, relativeTime } from '../lib/format';
import { navigate } from '../router';
import type {
  Agent,
  Schedule,
  ScheduleInput,
  ScheduleMeta,
  ScheduleRun,
  ScheduleRunStatus,
  ScheduleTarget,
  ScheduleTriggerType,
  Workspace,
} from '../types';
import '../styles/schedules.css';

// ------------------------------------------------------------------ 常量与纯函数

type Preset = 'daily' | 'weekdays' | 'weekly' | 'custom' | 'interval' | 'once';
type ScheduleStatus = 'active' | 'paused' | 'auto_paused' | 'done';
type RunFilter = 'all' | 'failed' | 'manual';
type IntervalUnit = 'minute' | 'hour';
type BusyAction = 'run' | 'pause' | 'resume';
interface BusyState {
  id: string;
  action: BusyAction;
}

const WEEKDAY_NAMES = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'] as const;

const WEEKDAY_OPTIONS: { value: string; label: string }[] = [
  { value: '1', label: '周一' },
  { value: '2', label: '周二' },
  { value: '3', label: '周三' },
  { value: '4', label: '周四' },
  { value: '5', label: '周五' },
  { value: '6', label: '周六' },
  { value: '0', label: '周日' },
];

const PRESET_OPTIONS: { value: Preset; label: string; hint: string; icon: LucideIcon }[] = [
  { value: 'daily', label: '每天', hint: '固定时刻', icon: CalendarDays },
  { value: 'weekdays', label: '工作日', hint: '周一至周五', icon: CalendarRange },
  { value: 'weekly', label: '每周', hint: '指定星期', icon: CalendarClock },
  { value: 'interval', label: '固定间隔', hint: '每 N 分钟 / 小时', icon: Repeat },
  { value: 'once', label: '仅一次', hint: '指定日期时间', icon: AlarmClock },
  { value: 'custom', label: '自定义 Cron', hint: '5 字段表达式', icon: Hash },
];

const CRON_EXAMPLES: { label: string; expr: string }[] = [
  { label: '每天 9 点', expr: '0 9 * * *' },
  { label: '工作日 9 点', expr: '0 9 * * 1-5' },
  { label: '每小时', expr: '0 * * * *' },
  { label: '每月 1 号 8 点', expr: '0 8 1 * *' },
  { label: '每 15 分钟', expr: '*/15 * * * *' },
];

const TARGET_OPTIONS: { value: ScheduleTarget; label: string; tag: string; desc: string; icon: LucideIcon }[] = [
  {
    value: 'task',
    label: '创建任务',
    tag: '进入看板',
    desc: '每次触发创建一个看板任务，走完「计划 → 执行 → 验收」，可自动确认计划并隔离 worktree。',
    icon: ListTodo,
  },
  {
    value: 'chat',
    label: '发起对话',
    tag: '新建会话',
    desc: '每次触发新建一个对话并直接发送下面的内容，适合定时汇报、巡检与查询，不进入看板。',
    icon: MessageSquare,
  },
];

const SCHED_STATUS: Record<
  ScheduleStatus,
  { label: string; variant: BadgeVariant; dot?: boolean; icon?: LucideIcon }
> = {
  active: { label: '启用中', variant: 'success', dot: true },
  paused: { label: '已暂停', variant: 'neutral' },
  auto_paused: { label: '已自动暂停', variant: 'warn', dot: true },
  done: { label: '一次性已执行', variant: 'outline', icon: CircleCheck },
};

const RUN_STATUS: Record<ScheduleRunStatus, { label: string; variant: BadgeVariant; icon: LucideIcon }> = {
  started: { label: '已启动', variant: 'accent', icon: CirclePlay },
  failed: { label: '失败', variant: 'danger', icon: CircleX },
  skipped: { label: '已跳过', variant: 'neutral', icon: CircleSlash },
};

const RUN_FILTERS: { key: RunFilter; label: string }[] = [
  { key: 'all', label: '全部' },
  { key: 'failed', label: '失败' },
  { key: 'manual', label: '手动' },
];

const LOCAL_TZ = (() => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || '本机时区';
  } catch {
    return '本机时区';
  }
})();

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

function parseTime(value: string): { hour: number; minute: number } | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec(value.trim());
  if (!m) return null;
  const hour = Number(m[1]);
  const minute = Number(m[2]);
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;
  return { hour, minute };
}

/** 把 HH:mm 与「周」字段拼成 5 字段 cron；时间非法返回 null。 */
function cronFromTime(time: string, dow: string): string | null {
  const t = parseTime(time);
  if (!t) return null;
  return `${t.minute} ${t.hour} * * ${dow}`;
}

interface PresetMatch {
  preset: Preset;
  time: string;
  weekday: string;
}

/** 编辑时把已有 cronExpr 反向映射到友好预设；匹配不上则落到自定义 Cron。 */
function presetFromCron(expr: string | null | undefined): PresetMatch {
  const fallback: PresetMatch = { preset: 'custom', time: '09:00', weekday: '1' };
  const parts = (expr ?? '').trim().split(/\s+/).filter(Boolean);
  if (parts.length !== 5) return fallback;
  const [mi, ho, dom, mon, dow] = parts;
  if (!/^\d{1,2}$/.test(mi) || !/^\d{1,2}$/.test(ho) || dom !== '*' || mon !== '*') return fallback;
  const minute = Number(mi);
  const hour = Number(ho);
  if (minute < 0 || minute > 59 || hour < 0 || hour > 23) return fallback;
  const time = `${pad2(hour)}:${pad2(minute)}`;
  if (dow === '*') return { preset: 'daily', time, weekday: '1' };
  if (dow === '1-5') return { preset: 'weekdays', time, weekday: '1' };
  if (/^[0-6]$/.test(dow)) return { preset: 'weekly', time, weekday: dow };
  if (dow === '7') return { preset: 'weekly', time, weekday: '0' };
  return fallback;
}

function describeInterval(minutes: number | null | undefined): string {
  const m = Number(minutes);
  if (!Number.isFinite(m) || m <= 0) return '固定间隔';
  if (m % 1440 === 0) return `每 ${m / 1440} 天`;
  if (m % 60 === 0 && m >= 60) return `每 ${m / 60} 小时`;
  return `每 ${m} 分钟`;
}

/** 给常见 cron 生成人话描述；返回 null 时界面展示原始表达式。 */
function describeCron(expr: string): string | null {
  const parts = expr.trim().split(/\s+/).filter(Boolean);
  if (parts.length !== 5) return null;
  const [mi, ho, dom, mon, dow] = parts;
  if (dom !== '*' || mon !== '*') return null;

  const hm = (() => {
    if (!/^\d{1,2}$/.test(mi) || !/^\d{1,2}$/.test(ho)) return null;
    const m = Number(mi);
    const h = Number(ho);
    if (m > 59 || h > 23) return null;
    return `${pad2(h)}:${pad2(m)}`;
  })();

  if (hm) {
    if (dow === '*') return `每天 ${hm}`;
    if (dow === '1-5') return `工作日 ${hm}`;
    if (/^[0-6]$/.test(dow)) return `每${WEEKDAY_NAMES[Number(dow)]} ${hm}`;
    if (dow === '7') return `每${WEEKDAY_NAMES[0]} ${hm}`;
    if (/^[0-6](,[0-6])+$/.test(dow)) {
      const days = Array.from(new Set(dow.split(',').map(Number))).sort((a, b) => a - b);
      return `每${days.map((d) => WEEKDAY_NAMES[d]).join('、')} ${hm}`;
    }
    return null;
  }

  if (mi === '*' && ho === '*') {
    if (dow === '*') return '每分钟';
    if (dow === '1-5') return '每个工作日每分钟';
    return null;
  }
  const everyMinutes = /^\*\/(\d+)$/.exec(mi);
  if (everyMinutes && ho === '*') {
    const n = Number(everyMinutes[1]);
    if (n > 0 && dow === '*') return `每 ${n} 分钟`;
    return null;
  }
  const everyHours = /^\*\/(\d+)$/.exec(ho);
  if (everyHours) {
    const n = Number(everyHours[1]);
    if (n > 0 && /^\d{1,2}$/.test(mi) && Number(mi) <= 59 && dow === '*') {
      return `每 ${n} 小时（第 ${Number(mi)} 分）`;
    }
    return null;
  }
  if (mi === '*' && /^\d{1,2}$/.test(ho) && Number(ho) <= 23 && dow === '*') {
    return `每天 ${pad2(Number(ho))}:00 起每小时`;
  }
  return null;
}

function describeSchedule(schedule: Schedule): string {
  if (schedule.triggerType === 'interval') return describeInterval(schedule.intervalMinutes);
  if (schedule.triggerType === 'once') {
    return schedule.runAt != null ? `仅一次 · ${formatFullDateTime(schedule.runAt)}` : '仅一次';
  }
  const expr = (schedule.cronExpr ?? '').trim();
  if (!expr) return 'Cron 计划';
  return describeCron(expr) ?? `Cron · ${expr}`;
}

function formatFullDateTime(ms: number): string {
  const d = new Date(ms);
  const now = new Date();
  const year = d.getFullYear() === now.getFullYear() ? '' : `${d.getFullYear()}-`;
  return `${year}${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function toLocalInput(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function roundUpToFiveMinutes(ms: number): number {
  const step = 5 * 60000;
  return Math.ceil(ms / step) * step;
}

function nextAt(hour: number, minute: number, forceTomorrow = false): number {
  const d = new Date();
  d.setHours(hour, minute, 0, 0);
  if (forceTomorrow || d.getTime() <= Date.now()) d.setDate(d.getDate() + 1);
  return d.getTime();
}

function formatNextWhen(ts: number): { hm: string; day: string } {
  const d = new Date(ts);
  const now = new Date();
  const startOfDay = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diffDays = Math.round((startOfDay(d) - startOfDay(now)) / 86400000);
  let day: string;
  if (diffDays === 0) day = '今天';
  else if (diffDays === 1) day = '明天';
  else if (diffDays === -1) day = '昨天';
  else if (diffDays > 1 && diffDays < 7) day = WEEKDAY_NAMES[d.getDay()];
  else day = `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${WEEKDAY_NAMES[d.getDay()]}`;
  return { hm: `${pad2(d.getHours())}:${pad2(d.getMinutes())}`, day };
}

function formatCountdown(ts: number): string {
  const diff = ts - Date.now();
  if (diff <= 0) return '即将触发';
  const mins = Math.ceil(diff / 60000);
  if (mins < 60) return `${mins} 分钟后`;
  const hours = Math.floor(mins / 60);
  const restMin = mins % 60;
  if (hours < 24) return restMin > 0 ? `${hours} 小时 ${restMin} 分钟后` : `${hours} 小时后`;
  const days = Math.floor(hours / 24);
  const restHours = hours % 24;
  return restHours > 0 ? `${days} 天 ${restHours} 小时后` : `${days} 天后`;
}

interface CronFieldSpec {
  name: string;
  min: number;
  max: number;
}

const CRON_FIELDS: CronFieldSpec[] = [
  { name: '分钟', min: 0, max: 59 },
  { name: '小时', min: 0, max: 23 },
  { name: '日', min: 1, max: 31 },
  { name: '月', min: 1, max: 12 },
  { name: '周', min: 0, max: 7 },
];

function validateCronField(raw: string, field: CronFieldSpec): string | null {
  for (const part of raw.split(',')) {
    if (!part) return `${field.name}字段存在空项（例如 1,,2）`;
    const segments = part.split('/');
    if (segments.length > 2) return `${field.name}字段格式不正确：${part}`;
    const [rangePart, stepPart] = segments;
    if (stepPart !== undefined) {
      if (!/^\d+$/.test(stepPart) || Number(stepPart) < 1) {
        return `${field.name}字段的步长必须是正整数：${part}`;
      }
    }
    if (rangePart === '*') continue;
    const m = /^(\d+)(?:-(\d+))?$/.exec(rangePart);
    if (!m) return `${field.name}字段格式不正确：${part}（可用 *、数字、a-b、*/n 或逗号列表）`;
    if (stepPart !== undefined && m[2] === undefined) {
      return `${field.name}字段的步长需要配合范围或 * 使用：${part}`;
    }
    const lo = Number(m[1]);
    const hi = m[2] !== undefined ? Number(m[2]) : lo;
    if (lo < field.min || lo > field.max || hi < field.min || hi > field.max) {
      return `${field.name}字段超出范围（${field.min}–${field.max}）：${part}`;
    }
    if (lo > hi) return `${field.name}字段范围起点不能大于终点：${part}`;
  }
  return null;
}

function validateCronExpression(expr: string): string | null {
  const trimmed = expr.trim();
  if (!trimmed) return '请填写 Cron 表达式';
  const parts = trimmed.split(/\s+/);
  if (parts.length !== 5) return `Cron 需要 5 个字段（分 时 日 月 周），当前有 ${parts.length} 个`;
  for (let i = 0; i < 5; i++) {
    const err = validateCronField(parts[i], CRON_FIELDS[i]);
    if (err) return err;
  }
  return null;
}

/** 一次性任务的「已执行」判定：只跑过一次性的计划时间后，后端会停用并清空 nextRunAt。 */
function isOnceDone(schedule: Schedule): boolean {
  return (
    schedule.triggerType === 'once' &&
    !schedule.enabled &&
    !schedule.autoPaused &&
    schedule.lastRunAt != null &&
    (schedule.runAt == null || schedule.runAt <= schedule.lastRunAt)
  );
}

function statusOf(schedule: Schedule): ScheduleStatus {
  if (schedule.autoPaused) return 'auto_paused';
  if (isOnceDone(schedule)) return 'done';
  if (!schedule.enabled) return 'paused';
  return 'active';
}

function statusRank(status: ScheduleStatus): number {
  return status === 'active' ? 0 : status === 'auto_paused' ? 1 : status === 'paused' ? 2 : 3;
}

function sortSchedules(list: Schedule[]): Schedule[] {
  return [...list].sort((a, b) => {
    const diff = statusRank(statusOf(a)) - statusRank(statusOf(b));
    if (diff !== 0) return diff;
    const na = a.nextRunAt ?? Number.POSITIVE_INFINITY;
    const nb = b.nextRunAt ?? Number.POSITIVE_INFINITY;
    if (na !== nb) return na - nb;
    return b.createdAt - a.createdAt;
  });
}

// ------------------------------------------------------------------ 子组件：运行记录条目

function RunItem({ run, showName = true }: { run: ScheduleRun; showName?: boolean }) {
  const meta = RUN_STATUS[run.status] ?? RUN_STATUS.skipped;
  const StatusIcon = meta.icon;
  const linkPath = run.taskId ? `/tasks/${run.taskId}` : run.sessionId ? `/chat/${run.sessionId}` : null;
  const linkLabel = run.taskId ? '打开任务' : '打开对话';

  return (
    <div className={cx('sched-run', `is-${run.status}`)}>
      <div className="sched-run-top">
        <span className={cx('sched-run-dot', `is-${run.status}`)} aria-hidden="true">
          <StatusIcon size={13} />
        </span>
        {showName && (
          <span className="sched-run-name" title={run.scheduleName}>
            {run.scheduleName}
          </span>
        )}
        <Badge variant={meta.variant} className={cx('sched-run-badge', `is-${run.status}`)}>
          {meta.label}
        </Badge>
        <span className={cx('sched-run-trigger', run.trigger === 'manual' && 'is-manual')}>
          {run.trigger === 'manual' ? <Zap size={11} aria-hidden="true" /> : <Clock3 size={11} aria-hidden="true" />}
          {run.trigger === 'manual' ? '手动' : '定时'}
        </span>
      </div>
      {run.summary && <p className="sched-run-summary">{run.summary}</p>}
      {run.error && (
        <div className="sched-run-error" role="note">
          <CircleAlert size={13} aria-hidden="true" />
          <div className="sched-run-error-text">
            <span className="sr-only">错误信息：</span>
            {run.error}
          </div>
        </div>
      )}
      <div className="sched-run-foot">
        <span className="sched-run-time" title={formatDateTime(run.startedAt)}>
          {formatDate(run.startedAt)}
          <span className="sched-run-rel">· {relativeTime(run.startedAt)}</span>
        </span>
        {linkPath && (
          <button type="button" className="sched-run-link" onClick={() => navigate(linkPath)}>
            {linkLabel}
            <ArrowUpRight size={13} aria-hidden="true" />
          </button>
        )}
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ 子组件：计划卡片

interface ScheduleCardProps {
  schedule: Schedule;
  busy: BusyState | null;
  expanded: boolean;
  historyRuns: ScheduleRun[];
  historyLoading: boolean;
  historyError: string | null;
  autoPauseAfter: number;
  onRun: (s: Schedule) => void;
  onPause: (s: Schedule) => void;
  onResume: (s: Schedule) => void;
  onEdit: (s: Schedule) => void;
  onDelete: (s: Schedule) => void;
  onToggleHistory: (s: Schedule) => void;
  onRetryHistory: (id: string) => void;
}

function ScheduleCard({
  schedule,
  busy,
  expanded,
  historyRuns,
  historyLoading,
  historyError,
  autoPauseAfter,
  onRun,
  onPause,
  onResume,
  onEdit,
  onDelete,
  onToggleHistory,
  onRetryHistory,
}: ScheduleCardProps) {
  const status = statusOf(schedule);
  const st = SCHED_STATUS[status];
  const StatusIcon = st.icon;
  const busyAction = busy?.id === schedule.id ? busy.action : null;
  const locked = busy !== null;
  const targetLabel = schedule.target === 'chat' ? '发起对话' : '创建任务';
  const ruleText = describeSchedule(schedule);
  const isCron = schedule.triggerType === 'cron';
  const RuleIcon = schedule.triggerType === 'interval' ? Repeat : schedule.triggerType === 'once' ? AlarmClock : CalendarClock;
  const showCode = isCron && !!schedule.cronExpr && ruleText !== `Cron · ${schedule.cronExpr.trim()}`;
  const titleId = `sched-title-${schedule.id}`;
  const historyId = `sched-history-${schedule.id}`;
  const nextRun = schedule.nextRunAt;
  const showNext = status === 'active' && nextRun != null;
  const nextWhen = showNext && nextRun != null ? formatNextWhen(nextRun) : null;
  const canResume = status === 'paused' || status === 'auto_paused';
  const remaining = Math.max(1, autoPauseAfter - schedule.consecutiveFailures);
  const lastMeta = schedule.lastStatus ? RUN_STATUS[schedule.lastStatus] : null;

  return (
    <article className={cx('sched-card', `is-${status}`, expanded && 'is-expanded', busyAction && 'is-busy')} aria-labelledby={titleId}>
      <span className="sched-rail" aria-hidden="true" />
      <div className="sched-card-main">
        <div className="sched-card-top">
          <div className="sched-card-id">
            <div className="sched-badges">
              <Badge
                variant={st.variant}
                dot={st.dot}
                icon={StatusIcon ? <StatusIcon size={12} aria-hidden="true" /> : undefined}
                className={cx('sched-status', `is-${status}`)}
              >
                {st.label}
              </Badge>
              <Badge
                variant={schedule.target === 'chat' ? 'purple' : 'accent'}
                icon={
                  schedule.target === 'chat' ? (
                    <MessageSquare size={12} aria-hidden="true" />
                  ) : (
                    <ListTodo size={12} aria-hidden="true" />
                  )
                }
              >
                {targetLabel}
              </Badge>
              {schedule.target === 'task' && schedule.isolation && (
                <Badge variant="outline" icon={<GitBranch size={12} aria-hidden="true" />}>
                  独立 worktree
                </Badge>
              )}
            </div>
            <h3 id={titleId} className="sched-card-title">
              {schedule.name}
            </h3>
            <p className="sched-prompt" title={schedule.prompt}>
              {schedule.prompt}
            </p>
          </div>

          <div className={cx('sched-when', showNext ? 'is-upcoming' : 'is-idle')}>
            <div className="sched-when-label">
              <Clock3 size={12} aria-hidden="true" />
              下一次运行
            </div>
            {showNext && nextWhen ? (
              <>
                <div className="sched-when-time">
                  <span className="sched-when-hm">{nextWhen.hm}</span>
                  <span className="sched-when-day">{nextWhen.day}</span>
                </div>
                <div className="sched-when-rel">
                  <span className="sched-pulse" aria-hidden="true" />
                  {formatCountdown(nextRun as number)}
                </div>
              </>
            ) : (
              <>
                <div className="sched-when-off">—</div>
                <div className="sched-when-note">
                  {status === 'auto_paused'
                    ? '恢复后重新计算时间'
                    : status === 'done'
                      ? '本次计划已结束'
                      : '恢复后继续按计划运行'}
                </div>
              </>
            )}
          </div>
        </div>

        <div className="sched-card-mid">
          <div className="sched-rule" title={ruleText}>
            <span className="sched-rule-icon" aria-hidden="true">
              <RuleIcon size={14} />
            </span>
            <span className="sched-rule-text">{ruleText}</span>
            {showCode && <code className="sched-rule-code">{schedule.cronExpr}</code>}
          </div>
          <div className="sched-facts">
            <span className="sched-fact">
              <FolderGit2 size={13} aria-hidden="true" />
              <span className="sched-fact-k">工作区</span>
              <span className="sched-fact-v" title={schedule.workspaceName ?? undefined}>
                {schedule.workspaceName || '默认工作区'}
              </span>
            </span>
            <span className="sched-fact">
              <Bot size={13} aria-hidden="true" />
              <span className="sched-fact-k">Agent</span>
              <span className="sched-fact-v" title={schedule.agentName ?? undefined}>
                {schedule.agentName || '主控 Agent'}
              </span>
            </span>
            {schedule.target === 'task' && (
              <span className="sched-fact">
                <ShieldCheck size={13} aria-hidden="true" />
                <span className="sched-fact-k">计划</span>
                <span className="sched-fact-v">{schedule.autoApprovePlan ? '自动确认计划并执行' : '需人工确认计划'}</span>
              </span>
            )}
          </div>
        </div>

        <div className="sched-last">
          <span className="sched-last-label">最近运行</span>
          {schedule.lastRunAt != null ? (
            <>
              {lastMeta && (
                <Badge variant={lastMeta.variant} className={cx('sched-last-badge', `is-${schedule.lastStatus}`)}>
                  {lastMeta.label}
                </Badge>
              )}
              <span className="sched-last-time" title={formatDateTime(schedule.lastRunAt)}>
                {formatDate(schedule.lastRunAt)}
                <span className="sched-last-rel">· {relativeTime(schedule.lastRunAt)}</span>
              </span>
            </>
          ) : (
            <span className="sched-last-none">尚未运行过</span>
          )}
        </div>

        {schedule.lastError && (
          <div className="sched-error" role="note">
            <CircleAlert size={14} aria-hidden="true" />
            <div className="sched-error-body">
              <span className="sched-error-label">最近一次错误</span>
              <span className="sched-error-text">{schedule.lastError}</span>
            </div>
          </div>
        )}

        {schedule.consecutiveFailures > 0 && (
          <div className={cx('sched-failures', status === 'auto_paused' && 'is-paused')}>
            <AlertTriangle size={14} aria-hidden="true" />
            {status === 'auto_paused' ? (
              <span>
                已连续失败 <strong>{schedule.consecutiveFailures}</strong> 次，系统已自动暂停。点击「恢复运行」会清零失败计数并重新计算下一次时间。
              </span>
            ) : status === 'done' ? (
              <span>
                {schedule.lastStatus === 'failed' ? '计划执行时运行失败' : '上一次运行失败'}，已连续失败 <strong>{schedule.consecutiveFailures}</strong> 次；编辑并把执行时间改到未来后可重新启用。
              </span>
            ) : status === 'paused' ? (
              <span>
                已连续失败 <strong>{schedule.consecutiveFailures}</strong> 次；点击「恢复」后会清零失败计数并重新计算下一次时间。
              </span>
            ) : (
              <span>
                已连续失败 <strong>{schedule.consecutiveFailures}</strong> 次，再失败 <strong>{remaining}</strong> 次将自动暂停。
              </span>
            )}
          </div>
        )}

        <div className="sched-card-foot">
          <div className="sched-actions">
            <Button
              size="sm"
              variant={status === 'active' ? 'primary' : 'secondary'}
              icon={<Play size={13} aria-hidden="true" />}
              loading={busyAction === 'run'}
              disabled={locked && busyAction !== 'run'}
              onClick={() => onRun(schedule)}
              title={
                status === 'active'
                  ? '按当前配置立即运行一次，不影响原有排期'
                  : status === 'done'
                    ? '按当前配置立即再运行一次'
                    : '暂停中也可以立即试跑一次，不会改变下一次运行时间'
              }
            >
              立即运行
            </Button>
            {status === 'active' && (
              <Button
                size="sm"
                variant="ghost"
                icon={<Pause size={13} aria-hidden="true" />}
                loading={busyAction === 'pause'}
                disabled={locked && busyAction !== 'pause'}
                onClick={() => onPause(schedule)}
                title="暂停后不再自动触发，可随时恢复"
              >
                暂停
              </Button>
            )}
            {canResume && (
              <Button
                size="sm"
                variant={status === 'auto_paused' ? 'secondary' : 'ghost'}
                icon={<RotateCcw size={13} aria-hidden="true" />}
                loading={busyAction === 'resume'}
                disabled={locked && busyAction !== 'resume'}
                onClick={() => onResume(schedule)}
                title={
                  status === 'auto_paused'
                    ? '恢复运行并清零连续失败次数，下一次时间将重新计算'
                    : '按当前规则重新计算下一次运行时间并继续启用'
                }
              >
                {status === 'auto_paused' ? '恢复运行' : '恢复'}
              </Button>
            )}
            <Button
              size="sm"
              variant="ghost"
              icon={<Pencil size={13} aria-hidden="true" />}
              disabled={locked}
              onClick={() => onEdit(schedule)}
            >
              编辑
            </Button>
          </div>
          <div className="sched-card-tools">
            <button
              type="button"
              className={cx('sched-history-toggle', expanded && 'is-open')}
              aria-expanded={expanded}
              aria-controls={historyId}
              onClick={() => onToggleHistory(schedule)}
            >
              <History size={14} aria-hidden="true" />
              <span>运行记录</span>
              <ChevronDown size={14} aria-hidden="true" className="sched-caret" />
            </button>
            <IconButton
              label={`删除定时任务「${schedule.name}」`}
              variant="danger-ghost"
              disabled={locked}
              onClick={() => onDelete(schedule)}
            >
              <Trash2 size={15} />
            </IconButton>
          </div>
        </div>

        {expanded && (
          <div id={historyId} className="sched-history" role="region" aria-label={`「${schedule.name}」的运行记录`}>
            <div className="sched-history-head">
              <span className="sched-history-title">
                <History size={13} aria-hidden="true" />
                该计划最近运行
                <span className="sched-history-hint">最多显示 20 条</span>
              </span>
              <button
                type="button"
                className="sched-link-btn"
                disabled={historyLoading}
                onClick={() => onRetryHistory(schedule.id)}
              >
                {historyLoading ? '加载中…' : '刷新'}
              </button>
            </div>
            {historyLoading ? (
              <div className="sched-history-state">
                <RefreshCw size={14} className="spin" aria-hidden="true" />
                正在读取运行记录…
              </div>
            ) : historyError ? (
              <div className="sched-history-state is-error" role="alert">
                <CircleAlert size={14} aria-hidden="true" />
                <span className="sched-history-error-text">{historyError}</span>
                <button type="button" className="sched-link-btn" onClick={() => onRetryHistory(schedule.id)}>
                  重试
                </button>
              </div>
            ) : historyRuns.length === 0 ? (
              <div className="sched-history-state">
                这条计划还没有运行记录。到点后会自动出现在这里，也可以点「立即运行」试跑一次。
              </div>
            ) : (
              <div className="sched-history-list">
                {historyRuns.map((run) => (
                  <RunItem key={run.id} run={run} showName={false} />
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    </article>
  );
}

// ------------------------------------------------------------------ 页面主体

export function SchedulesPage() {
  const toast = useToast();

  const [schedules, setSchedules] = useState<Schedule[]>([]);
  const [meta, setMeta] = useState<ScheduleMeta>({ timezone: '', autoPauseAfter: 5 });
  const [recentRuns, setRecentRuns] = useState<ScheduleRun[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [, setTick] = useState(0);
  const [runFilter, setRunFilter] = useState<RunFilter>('all');

  const [busy, setBusy] = useState<BusyState | null>(null);

  // 展开的卡片与它的运行历史
  const expandedIdRef = useRef<string | null>(null);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [historyRuns, setHistoryRuns] = useState<ScheduleRun[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState<string | null>(null);

  // 删除确认
  const [deleteTarget, setDeleteTarget] = useState<Schedule | null>(null);
  const [deleteLoading, setDeleteLoading] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  // 下拉选项
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [agents, setAgents] = useState<Agent[]>([]);
  const [optionsLoading, setOptionsLoading] = useState(false);

  // 新建 / 编辑表单
  const [modalOpen, setModalOpen] = useState(false);
  const [editing, setEditing] = useState<Schedule | null>(null);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [promptError, setPromptError] = useState<string | null>(null);
  const [triggerError, setTriggerError] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [prompt, setPrompt] = useState('');
  const [preset, setPreset] = useState<Preset>('daily');
  const [time, setTime] = useState('09:00');
  const [weekday, setWeekday] = useState('1');
  const [cronExpr, setCronExpr] = useState('0 9 * * *');
  const [intervalValue, setIntervalValue] = useState('30');
  const [intervalUnit, setIntervalUnit] = useState<IntervalUnit>('minute');
  const [onceAt, setOnceAt] = useState('');
  const [target, setTarget] = useState<ScheduleTarget>('task');
  const [isolation, setIsolation] = useState(false);
  const [autoApprove, setAutoApprove] = useState(false);
  const [workspaceId, setWorkspaceId] = useState('');
  const [agentId, setAgentId] = useState('');

  const autoPauseAfter = meta?.autoPauseAfter || 5;
  const timezone = meta?.timezone || LOCAL_TZ;
  const firstLoading = !loaded && !loadError;

  // ---------------- 数据加载

  const load = useCallback(async (silent: boolean): Promise<string | null> => {
    try {
      const [listRes, runsRes] = await Promise.all([api.getSchedules(), api.getRecentScheduleRuns(30)]);
      setSchedules(Array.isArray(listRes.schedules) ? listRes.schedules : []);
      setMeta(listRes.meta && typeof listRes.meta === 'object' ? listRes.meta : { timezone: '', autoPauseAfter: 5 });
      setRecentRuns(Array.isArray(runsRes.runs) ? runsRes.runs : []);
      setLoadError(null);
      setLoaded(true);
      return null;
    } catch (e) {
      const msg = errMsg(e, '加载定时任务失败');
      if (!silent) setLoadError(msg);
      return msg;
    }
  }, []);

  const refreshHistory = useCallback(async (id: string, silent = false): Promise<void> => {
    if (!silent) {
      setHistoryLoading(true);
      setHistoryError(null);
    }
    try {
      const res = await api.getScheduleRuns(id, 20);
      if (expandedIdRef.current !== id) return;
      setHistoryRuns(Array.isArray(res.runs) ? res.runs : []);
      setHistoryError(null);
    } catch (e) {
      if (expandedIdRef.current !== id) return;
      const msg = errMsg(e, '加载运行记录失败');
      if (!silent) setHistoryError(msg);
      else setHistoryError((prev) => prev ?? msg);
    } finally {
      if (expandedIdRef.current === id) setHistoryLoading(false);
    }
  }, []);

  const refreshAfterChange = useCallback(async () => {
    await load(true);
    const id = expandedIdRef.current;
    if (id) await refreshHistory(id, true);
  }, [load, refreshHistory]);

  const refresh = useCallback(async () => {
    setRefreshing(true);
    const err = await load(true);
    const id = expandedIdRef.current;
    if (id) await refreshHistory(id, true);
    if (err) toast.error(err);
    setRefreshing(false);
  }, [load, refreshHistory, toast]);

  useEffect(() => {
    void load(false);
  }, [load]);

  // 每 10 秒静默轮询（页面隐藏时跳过），顺便推进倒计时
  useEffect(() => {
    const timer = window.setInterval(() => {
      if (document.hidden) return;
      setTick((t) => (t + 1) % 100000);
      void load(true);
      const id = expandedIdRef.current;
      if (id) void refreshHistory(id, true);
    }, 10000);
    return () => window.clearInterval(timer);
  }, [load, refreshHistory]);

  // SSE：后端在创建 / 编辑 / 运行 / 暂停 / 恢复 / 删除后广播 schedules 实体
  useInvalidate(['schedules'], () => {
    void load(true);
    const id = expandedIdRef.current;
    if (id) void refreshHistory(id, true);
  });

  // 展开中的计划被删除或过滤掉后收起历史
  useEffect(() => {
    if (!loaded) return;
    const id = expandedIdRef.current;
    if (id && !schedules.some((s) => s.id === id)) {
      expandedIdRef.current = null;
      setExpandedId(null);
      setHistoryRuns([]);
      setHistoryError(null);
      setHistoryLoading(false);
    }
  }, [schedules, loaded]);

  // ---------------- 运行历史展开

  const toggleHistory = (schedule: Schedule) => {
    const id = schedule.id;
    if (expandedIdRef.current === id) {
      expandedIdRef.current = null;
      setExpandedId(null);
      setHistoryRuns([]);
      setHistoryError(null);
      setHistoryLoading(false);
      return;
    }
    expandedIdRef.current = id;
    setExpandedId(id);
    setHistoryRuns([]);
    setHistoryError(null);
    setHistoryLoading(true);
    void refreshHistory(id);
  };

  // ---------------- 卡片操作

  const handleRun = async (schedule: Schedule) => {
    if (busy) return;
    setBusy({ id: schedule.id, action: 'run' });
    try {
      const res = await api.runSchedule(schedule.id);
      const run = res.run;
      if (!res.ok || run?.status === 'failed') {
        toast.error(`「${schedule.name}」运行失败：${run?.error || run?.summary || '未知错误'}`);
      } else if (run?.status === 'skipped') {
        toast.info(`「${schedule.name}」本次已跳过：${run?.error || run?.summary || '未满足执行条件'}`);
      } else {
        const runTarget = run?.target ?? schedule.target;
        toast.success(runTarget === 'chat' ? `已为「${schedule.name}」发起对话` : `已为「${schedule.name}」创建任务`);
      }
      await refreshAfterChange();
    } catch (e) {
      toast.error(errMsg(e, '立即运行失败，请稍后重试'));
      await refreshAfterChange();
    } finally {
      setBusy(null);
    }
  };

  const handlePause = async (schedule: Schedule) => {
    if (busy) return;
    setBusy({ id: schedule.id, action: 'pause' });
    try {
      await api.pauseSchedule(schedule.id);
      toast.success(`已暂停「${schedule.name}」`);
      await refreshAfterChange();
    } catch (e) {
      toast.error(errMsg(e, '暂停失败，请稍后重试'));
    } finally {
      setBusy(null);
    }
  };

  const handleResume = async (schedule: Schedule) => {
    if (busy) return;
    setBusy({ id: schedule.id, action: 'resume' });
    try {
      await api.resumeSchedule(schedule.id);
      toast.success(
        statusOf(schedule) === 'auto_paused'
          ? `已恢复「${schedule.name}」，连续失败计数已清零`
          : `已恢复「${schedule.name}」，将按计划继续运行`,
      );
      await refreshAfterChange();
    } catch (e) {
      toast.error(errMsg(e, '恢复失败，请稍后重试'));
    } finally {
      setBusy(null);
    }
  };

  const askDelete = (schedule: Schedule) => {
    if (busy) return;
    setDeleteError(null);
    setDeleteTarget(schedule);
  };

  const closeDelete = () => {
    if (deleteLoading) return;
    setDeleteTarget(null);
    setDeleteError(null);
  };

  const confirmDelete = async () => {
    if (!deleteTarget || deleteLoading) return;
    const targetSchedule = deleteTarget;
    setDeleteLoading(true);
    setDeleteError(null);
    try {
      await api.deleteSchedule(targetSchedule.id);
      toast.success(`已删除定时任务「${targetSchedule.name}」`);
      if (expandedIdRef.current === targetSchedule.id) {
        expandedIdRef.current = null;
        setExpandedId(null);
        setHistoryRuns([]);
        setHistoryError(null);
        setHistoryLoading(false);
      }
      setDeleteTarget(null);
      await refreshAfterChange();
    } catch (e) {
      const msg = errMsg(e, '删除失败，请稍后重试');
      setDeleteError(msg);
      toast.error(msg);
    } finally {
      setDeleteLoading(false);
    }
  };

  // ---------------- 下拉选项与表单

  const loadOptions = useCallback(async () => {
    setOptionsLoading(true);
    try {
      const [wsRes, agentRes] = await Promise.all([api.getWorkspaces(), api.listAgents()]);
      setWorkspaces(Array.isArray(wsRes.workspaces) ? wsRes.workspaces : []);
      setAgents(Array.isArray(agentRes.agents) ? agentRes.agents : []);
    } catch {
      /* 选项加载失败不阻塞表单：保留已有选项，仍可使用默认值保存 */
    } finally {
      setOptionsLoading(false);
    }
  }, []);

  const resetErrors = () => {
    setFormError(null);
    setPromptError(null);
    setTriggerError(null);
  };

  const openCreate = () => {
    resetErrors();
    setEditing(null);
    setName('');
    setPrompt('');
    setPreset('daily');
    setTime('09:00');
    setWeekday('1');
    setCronExpr('0 9 * * *');
    setIntervalValue('30');
    setIntervalUnit('minute');
    setOnceAt(toLocalInput(roundUpToFiveMinutes(Date.now() + 10 * 60000)));
    setTarget('task');
    setIsolation(false);
    setAutoApprove(false);
    setWorkspaceId('');
    setAgentId('');
    setModalOpen(true);
    void loadOptions();
  };

  const openEdit = (schedule: Schedule) => {
    resetErrors();
    setEditing(schedule);
    setName(schedule.name);
    setPrompt(schedule.prompt);
    setTarget(schedule.target);
    setIsolation(schedule.target === 'task' ? schedule.isolation : false);
    setAutoApprove(schedule.target === 'task' ? schedule.autoApprovePlan : true);
    setWorkspaceId(schedule.workspaceId ?? '');
    setAgentId(schedule.agentId ?? '');

    // 先填默认值，再按实际触发方式回填
    setTime('09:00');
    setWeekday('1');
    setCronExpr('0 9 * * *');
    setIntervalValue('30');
    setIntervalUnit('minute');
    setOnceAt(toLocalInput(roundUpToFiveMinutes(Date.now() + 60 * 60000)));

    if (schedule.triggerType === 'interval') {
      const minutes = Math.max(1, Math.round(schedule.intervalMinutes ?? 30));
      setPreset('interval');
      if (minutes % 60 === 0) {
        setIntervalValue(String(minutes / 60));
        setIntervalUnit('hour');
      } else {
        setIntervalValue(String(minutes));
        setIntervalUnit('minute');
      }
    } else if (schedule.triggerType === 'once') {
      setPreset('once');
      const at = schedule.runAt ?? schedule.nextRunAt ?? roundUpToFiveMinutes(Date.now() + 60 * 60000);
      setOnceAt(toLocalInput(at));
    } else {
      const expr = (schedule.cronExpr ?? '').trim() || '0 9 * * *';
      const matched = presetFromCron(expr);
      setPreset(matched.preset);
      setTime(matched.time);
      setWeekday(matched.weekday);
      setCronExpr(expr);
    }
    setModalOpen(true);
    void loadOptions();
  };

  const closeModal = () => {
    if (saving) return;
    setModalOpen(false);
    setEditing(null);
    setFormError(null);
  };

  const handleSubmit = async () => {
    if (saving) return;
    let hasError = false;

    const trimmedPrompt = prompt.trim();
    if (!trimmedPrompt) {
      setPromptError('请填写要让 Agent 做什么');
      hasError = true;
    } else {
      setPromptError(null);
    }

    let triggerType: ScheduleTriggerType = 'cron';
    let nextCron: string | null = null;
    let nextInterval: number | null = null;
    let nextRunAt: number | null = null;
    let trigErr: string | null = null;

    if (preset === 'interval') {
      const raw = intervalValue.trim();
      if (!/^\d+$/.test(raw)) {
        trigErr = '请输入正整数间隔';
      } else {
        const n = Number(raw);
        const minutes = intervalUnit === 'hour' ? n * 60 : n;
        if (minutes < 1 || minutes > 525600) {
          trigErr = '间隔需在 1 分钟到 365 天（525600 分钟）之间';
        } else {
          triggerType = 'interval';
          nextInterval = minutes;
        }
      }
    } else if (preset === 'once') {
      const ms = onceAt ? new Date(onceAt).getTime() : NaN;
      if (!onceAt || !Number.isFinite(ms)) {
        trigErr = '请选择执行的日期与时间';
      } else if (ms <= Date.now()) {
        trigErr = '执行时间必须晚于当前时间，请调整到未来';
      } else {
        triggerType = 'once';
        nextRunAt = ms;
      }
    } else {
      const built =
        preset === 'custom'
          ? cronExpr.trim().replace(/\s+/g, ' ')
          : preset === 'daily'
            ? cronFromTime(time, '*')
            : preset === 'weekdays'
              ? cronFromTime(time, '1-5')
              : cronFromTime(time, weekday);
      if (!built) {
        trigErr = '请选择有效的执行时间（24 小时制，例如 09:00）';
      } else {
        const err = validateCronExpression(built);
        if (err) trigErr = err;
        else {
          triggerType = 'cron';
          nextCron = built;
        }
      }
    }

    if (trigErr) {
      setTriggerError(trigErr);
      hasError = true;
    } else {
      setTriggerError(null);
    }
    if (hasError) return;

    const finalName = name.trim() || firstLine(trimmedPrompt).slice(0, 120).trim() || '未命名任务';
    const payload: ScheduleInput = {
      name: finalName,
      prompt: trimmedPrompt,
      triggerType,
      cronExpr: triggerType === 'cron' ? nextCron : null,
      intervalMinutes: triggerType === 'interval' ? nextInterval : null,
      runAt: triggerType === 'once' ? nextRunAt : null,
      workspaceId: workspaceId || null,
      agentId: agentId || null,
      target,
      isolation: target === 'task' ? isolation : false,
      autoApprovePlan: target === 'task' ? autoApprove : false,
    };

    setSaving(true);
    setFormError(null);
    try {
      if (editing) {
        const wasDone = statusOf(editing) === 'done';
        const res = await api.updateSchedule(editing.id, payload);
        let savedToast = '已保存修改';
        let resumeFailed = false;
        // 一次性任务执行后会停用；改到未来时间保存后顺手重新启用，避免用户还要多点一次「恢复」
        if (wasDone && !res.schedule.enabled && res.schedule.triggerType === 'once') {
          try {
            await api.resumeSchedule(editing.id);
            savedToast = '已保存并重新启用，将在新时间运行';
          } catch (e) {
            resumeFailed = true;
            toast.error(`已保存修改，但重新启用失败：${errMsg(e, '请在卡片上点击「恢复」重试')}`);
          }
        }
        if (!resumeFailed) toast.success(savedToast);
        setModalOpen(false);
        setEditing(null);
        await refreshAfterChange();
      } else {
        const res = await api.createSchedule(payload);
        toast.success(`已创建定时任务「${res.schedule.name}」`);
        setModalOpen(false);
        await refreshAfterChange();
      }
    } catch (e) {
      setFormError(errMsg(e, editing ? '保存失败，请稍后重试' : '创建失败，请稍后重试'));
    } finally {
      setSaving(false);
    }
  };

  // ---------------- 派生数据

  const sorted = sortSchedules(schedules);
  let activeCount = 0;
  let pausedCount = 0;
  let autoPausedCount = 0;
  for (const s of schedules) {
    const st = statusOf(s);
    if (st === 'active') activeCount++;
    else if (st === 'paused') pausedCount++;
    else if (st === 'auto_paused') autoPausedCount++;
  }
  const recentFailed = recentRuns.filter((r) => r.status === 'failed').length;
  const recentManual = recentRuns.filter((r) => r.trigger === 'manual').length;
  const filteredRuns =
    runFilter === 'all' ? recentRuns : runFilter === 'failed' ? recentRuns.filter((r) => r.status === 'failed') : recentRuns.filter((r) => r.trigger === 'manual');
  const filterCounts: Record<RunFilter, number> = {
    all: recentRuns.length,
    failed: recentFailed,
    manual: recentManual,
  };

  // 表单：实时规则预览
  let previewHuman = '';
  let previewCode: string | null = null;
  if (preset === 'daily' || preset === 'weekdays' || preset === 'weekly') {
    const c = preset === 'daily' ? cronFromTime(time, '*') : preset === 'weekdays' ? cronFromTime(time, '1-5') : cronFromTime(time, weekday);
    if (c) {
      previewCode = c;
      previewHuman = describeCron(c) ?? `Cron · ${c}`;
    } else {
      previewHuman = '请选择 24 小时制时间，例如 09:00';
    }
  } else if (preset === 'custom') {
    const normalized = cronExpr.trim().replace(/\s+/g, ' ');
    const err = validateCronExpression(normalized);
    if (err) {
      previewHuman = `表达式尚不可用：${err}`;
    } else {
      previewCode = normalized;
      previewHuman = describeCron(normalized) ?? '自定义 Cron 计划（按本机时区计算）';
    }
  } else if (preset === 'interval') {
    const raw = intervalValue.trim();
    if (!/^\d+$/.test(raw)) {
      previewHuman = '请输入正整数间隔';
    } else {
      const n = Number(raw);
      const minutes = intervalUnit === 'hour' ? n * 60 : n;
      if (minutes < 1 || minutes > 525600) previewHuman = '间隔需在 1 分钟到 365 天之间';
      else {
        previewHuman = `${describeInterval(minutes)}运行一次，从保存时刻开始计算`;
        previewCode = `interval=${minutes}m`;
      }
    }
  } else {
    const ms = onceAt ? new Date(onceAt).getTime() : NaN;
    if (!onceAt || !Number.isFinite(ms)) previewHuman = '请选择执行的日期与时间';
    else previewHuman = `仅一次 · ${formatFullDateTime(ms)}${ms <= Date.now() ? '（已过期，请调整到未来）' : '（本机时区）'}`;
  }

  return (
    <div className="page sched-page">
      <div className="sched-inner">
        <header className="sched-hero">
          <div className="sched-hero-decor" aria-hidden="true">
            <span className="sched-orbit sched-orbit-1" />
            <span className="sched-orbit sched-orbit-2" />
            <span className="sched-orbit sched-orbit-3" />
            <span className="sched-orbit-dot sched-orbit-dot-1" />
            <span className="sched-orbit-dot sched-orbit-dot-2" />
          </div>
          <div className="sched-hero-main">
            <div className="sched-hero-copy">
              <div className="sched-eyebrow">
                <Sparkles size={13} aria-hidden="true" />
                自动化 · 让 Agent 按你的节奏工作
              </div>
              <h1 className="sched-title">定时任务</h1>
              <p className="sched-desc">
                到点自动开工：发起对话做巡检汇报，或把需求送进看板走完「计划 → 执行 → 验收」。连续失败 {autoPauseAfter} 次会自动暂停，避免空转。
              </p>
              <div className="sched-hero-actions">
                <Button
                  variant="ghost"
                  icon={<RefreshCw size={15} aria-hidden="true" />}
                  loading={refreshing}
                  onClick={() => void refresh()}
                  aria-label="刷新定时任务列表"
                >
                  刷新
                </Button>
                <Button variant="primary" icon={<Plus size={16} aria-hidden="true" />} onClick={openCreate}>
                  新建定时任务
                </Button>
              </div>
            </div>

            <div className="sched-stats" role="group" aria-label="定时任务概览">
              <div className="sched-stat is-accent">
                <span className="sched-stat-icon">
                  <CirclePlay size={15} aria-hidden="true" />
                </span>
                <div className="sched-stat-body">
                  <div className="sched-stat-value">{loaded ? activeCount : '—'}</div>
                  <div className="sched-stat-label">启用中</div>
                  <div className="sched-stat-hint">正在按计划自动运行</div>
                </div>
              </div>
              <div className="sched-stat is-neutral">
                <span className="sched-stat-icon">
                  <CirclePause size={15} aria-hidden="true" />
                </span>
                <div className="sched-stat-body">
                  <div className="sched-stat-value">{loaded ? pausedCount : '—'}</div>
                  <div className="sched-stat-label">已暂停</div>
                  <div className="sched-stat-hint">
                    {autoPausedCount > 0 ? `另有 ${autoPausedCount} 个被自动暂停` : '手动暂停，随时可恢复'}
                  </div>
                </div>
              </div>
              <div className={cx('sched-stat', autoPausedCount > 0 && 'is-warn')}>
                <span className="sched-stat-icon">
                  <CircleAlert size={15} aria-hidden="true" />
                </span>
                <div className="sched-stat-body">
                  <div className="sched-stat-value">{loaded ? autoPausedCount : '—'}</div>
                  <div className="sched-stat-label">自动暂停</div>
                  <div className="sched-stat-hint">连续失败 {autoPauseAfter} 次后触发</div>
                </div>
              </div>
              <div className={cx('sched-stat', recentFailed > 0 && 'is-danger')}>
                <span className="sched-stat-icon">
                  <CircleX size={15} aria-hidden="true" />
                </span>
                <div className="sched-stat-body">
                  <div className="sched-stat-value">{loaded ? recentFailed : '—'}</div>
                  <div className="sched-stat-label">最近运行失败</div>
                  <div className="sched-stat-hint">最近 {recentRuns.length} 条运行记录内</div>
                </div>
              </div>
            </div>
          </div>
        </header>

        <div className="sched-layout">
          <section className="sched-list" aria-label="定时任务列表">
            <div className="sched-list-head">
              <div className="sched-list-title">
                <h2>任务计划</h2>
                <span className="sched-count-pill">{loaded ? schedules.length : '—'}</span>
              </div>
              <span className="sched-list-note">启用中优先，其次按下一次运行时间排序</span>
            </div>

            {loadError && <ErrorBanner message={loadError} onRetry={() => void refresh()} className="sched-load-error" />}

            {firstLoading ? (
              <div className="sched-skeleton-list" aria-hidden="true">
                {[0, 1, 2].map((i) => (
                  <div key={i} className="sched-skeleton-card">
                    <div className="sched-skeleton-row">
                      <span className="sched-skeleton sched-sk-badge" />
                      <span className="sched-skeleton sched-sk-badge is-short" />
                    </div>
                    <span className="sched-skeleton sched-sk-title" />
                    <span className="sched-skeleton sched-sk-line" />
                    <span className="sched-skeleton sched-sk-line is-short" />
                    <div className="sched-skeleton-row sched-skeleton-foot">
                      <span className="sched-skeleton sched-sk-btn" />
                      <span className="sched-skeleton sched-sk-btn is-short" />
                    </div>
                  </div>
                ))}
                <span className="sr-only">正在加载定时任务…</span>
              </div>
            ) : sorted.length === 0 && !loadError ? (
              <div className="sched-empty">
                <div className="sched-empty-art" aria-hidden="true">
                  <span className="sched-empty-ring sched-empty-ring-1" />
                  <span className="sched-empty-ring sched-empty-ring-2" />
                  <span className="sched-empty-icon">
                    <CalendarClock size={30} />
                  </span>
                  <span className="sched-empty-dot sched-empty-dot-1" />
                  <span className="sched-empty-dot sched-empty-dot-2" />
                </div>
                <h3>还没有定时任务</h3>
                <p>
                  给 Agent 定一个节奏：每天早上整理收件箱与待验收任务、每周一巡检依赖，或者每隔一段时间自动推进看板任务。
                </p>
                <Button variant="primary" icon={<Plus size={16} aria-hidden="true" />} onClick={openCreate}>
                  新建第一个定时任务
                </Button>
              </div>
            ) : sorted.length === 0 ? (
              <div className="sched-empty is-quiet">
                <div className="sched-empty-art" aria-hidden="true">
                  <span className="sched-empty-icon">
                    <CalendarClock size={28} />
                  </span>
                </div>
                <h3>暂时读不到任务计划</h3>
                <p>点击上方「重试」重新加载，或稍后刷新页面。</p>
              </div>
            ) : (
              <div className="sched-cards">
                {sorted.map((schedule) => (
                  <ScheduleCard
                    key={schedule.id}
                    schedule={schedule}
                    busy={busy}
                    expanded={expandedId === schedule.id}
                    historyRuns={expandedId === schedule.id ? historyRuns : []}
                    historyLoading={expandedId === schedule.id && historyLoading}
                    historyError={expandedId === schedule.id ? historyError : null}
                    autoPauseAfter={autoPauseAfter}
                    onRun={handleRun}
                    onPause={handlePause}
                    onResume={handleResume}
                    onEdit={openEdit}
                    onDelete={askDelete}
                    onToggleHistory={toggleHistory}
                    onRetryHistory={(id) => void refreshHistory(id)}
                  />
                ))}
              </div>
            )}
          </section>

          <aside className="sched-aside" aria-label="最近运行">
            <div className="sched-aside-panel">
              <div className="sched-aside-head">
                <div className="sched-aside-title">
                  <span className="sched-aside-icon" aria-hidden="true">
                    <History size={16} />
                  </span>
                  <h2>最近运行</h2>
                  <Badge variant="neutral" className="sched-aside-count">
                    {recentRuns.length}
                  </Badge>
                </div>
                <p className="sched-aside-desc">每次定时触发或手动试跑都会留下记录，可直接跳转到关联的任务或对话。</p>
                <div className="sched-filter" role="group" aria-label="筛选最近运行">
                  {RUN_FILTERS.map((f) => {
                    const active = runFilter === f.key;
                    return (
                      <button
                        key={f.key}
                        type="button"
                        className={cx('sched-filter-chip', active && 'is-active')}
                        aria-pressed={active}
                        onClick={() => setRunFilter(f.key)}
                      >
                        {f.label}
                        <span className="sched-filter-count">{loaded ? filterCounts[f.key] : '—'}</span>
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="sched-runs">
                {firstLoading ? (
                  <div className="sched-run-skeletons" aria-hidden="true">
                    {[0, 1, 2, 3].map((i) => (
                      <div key={i} className="sched-run-skeleton">
                        <div className="sched-skeleton-row">
                          <span className="sched-skeleton sched-sk-badge is-short" />
                          <span className="sched-skeleton sched-sk-badge" />
                        </div>
                        <span className="sched-skeleton sched-sk-line" />
                        <span className="sched-skeleton sched-sk-line is-short" />
                      </div>
                    ))}
                  </div>
                ) : filteredRuns.length === 0 ? (
                  <div className="sched-runs-empty">
                    <span className="sched-runs-empty-icon" aria-hidden="true">
                      <Inbox size={22} />
                    </span>
                    <p>{recentRuns.length === 0 ? '还没有运行记录。计划到点触发或点击「立即运行」后，结果会出现在这里。' : `没有「${RUN_FILTERS.find((f) => f.key === runFilter)?.label ?? ''}」相关的运行记录。`}</p>
                    {recentRuns.length > 0 && runFilter !== 'all' && (
                      <button type="button" className="sched-link-btn" onClick={() => setRunFilter('all')}>
                        查看全部记录
                      </button>
                    )}
                  </div>
                ) : (
                  <div className="sched-run-list">
                    {filteredRuns.map((run) => (
                      <RunItem key={run.id} run={run} />
                    ))}
                  </div>
                )}
              </div>
              <div className="sched-aside-foot">
                <Activity size={12} aria-hidden="true" />
                每 10 秒自动刷新 · 展示最近 30 条运行
              </div>
            </div>
          </aside>
        </div>
      </div>

      {/* ---------------- 新建 / 编辑弹层 ---------------- */}
      <Modal
        open={modalOpen}
        onClose={closeModal}
        title={editing ? '编辑定时任务' : '新建定时任务'}
        subtitle={
          editing
            ? '修改保存后立即生效；调整触发规则会按新规则重新计算下一次运行时间。'
            : '告诉 Agent 在什么时间、做什么事。创建后立即启用，可随时暂停。'
        }
        width={700}
        className="sched-modal"
        footer={
          <>
            <span className="modal-foot-note">新建后立即启用；可随时在卡片上暂停、恢复或再次编辑。</span>
            <Button variant="secondary" onClick={closeModal} disabled={saving}>
              取消
            </Button>
            <Button variant="primary" loading={saving} onClick={() => void handleSubmit()}>
              {editing ? '保存修改' : '创建定时任务'}
            </Button>
          </>
        }
      >
        <form
          className="sched-form"
          noValidate
          onSubmit={(e) => {
            e.preventDefault();
            void handleSubmit();
          }}
        >
          {formError && <InlineError message={formError} />}

          <Field
            label="名称"
            htmlFor="sched-name"
            hint="可选，最多 120 字；留空会自动取任务内容的首行。"
            extra={<span className="sched-counter">{name.length} / 120</span>}
          >
            <Input
              id="sched-name"
              value={name}
              maxLength={120}
              autoComplete="off"
              placeholder="例如：每日晨报 · 收件箱与待验收整理"
              onChange={(e) => setName(e.target.value)}
            />
          </Field>

          <Field
            label="要做什么"
            htmlFor="sched-prompt"
            required
            error={promptError}
            hint="写清楚目标、范围与约束，Agent 每次运行都会按这段内容执行。"
            extra={<span className="sched-counter">{prompt.length.toLocaleString()} / 20,000</span>}
          >
            <Textarea
              id="sched-prompt"
              data-autofocus
              rows={5}
              value={prompt}
              maxLength={20000}
              invalid={!!promptError}
              aria-required="true"
              aria-invalid={!!promptError}
              placeholder={
                '例如：每天整理一次未读收件箱和待验收任务，给出今日优先级建议\n例如：每周一检查依赖是否有安全更新，有不兼容风险先停下来问我'
              }
              onChange={(e) => {
                setPrompt(e.target.value);
                if (promptError) setPromptError(null);
              }}
            />
          </Field>

          <div className="sched-section">
            <div className="sched-section-head">
              <span className="sched-section-title">触发方式</span>
              <span className="sched-section-hint">按本机时区 {timezone} 计算</span>
            </div>

            <div className="sched-presets" role="radiogroup" aria-label="触发方式">
              {PRESET_OPTIONS.map((opt) => {
                const Icon = opt.icon;
                const selected = preset === opt.value;
                return (
                  <label key={opt.value} className={cx('sched-preset', selected && 'is-active')}>
                    <input
                      type="radio"
                      name="sched-preset"
                      className="sched-radio-input"
                      value={opt.value}
                      checked={selected}
                      onChange={() => {
                        setPreset(opt.value);
                        setTriggerError(null);
                      }}
                    />
                    <span className="sched-preset-icon" aria-hidden="true">
                      <Icon size={16} />
                    </span>
                    <span className="sched-preset-body">
                      <span className="sched-preset-label">{opt.label}</span>
                      <span className="sched-preset-hint">{opt.hint}</span>
                    </span>
                  </label>
                );
              })}
            </div>

            <div className="sched-config">
              {preset === 'daily' && (
                <Field
                  label="每天的执行时间"
                  htmlFor="sched-time"
                  hint="每天在此时运行；如需只在某些日期运行，请改用「工作日」「每周」或自定义 Cron。"
                >
                  <Input
                    id="sched-time"
                    type="time"
                    className="sched-time-input"
                    value={time}
                    invalid={!!triggerError}
                    aria-invalid={!!triggerError}
                    aria-describedby={triggerError ? 'sched-trigger-error' : undefined}
                    onChange={(e) => {
                      setTime(e.target.value);
                      setTriggerError(null);
                    }}
                  />
                </Field>
              )}

              {preset === 'weekdays' && (
                <Field
                  label="工作日的执行时间"
                  htmlFor="sched-time"
                  hint="周一至周五在此时运行；周末与法定节假日不触发。"
                >
                  <Input
                    id="sched-time"
                    type="time"
                    className="sched-time-input"
                    value={time}
                    invalid={!!triggerError}
                    aria-invalid={!!triggerError}
                    aria-describedby={triggerError ? 'sched-trigger-error' : undefined}
                    onChange={(e) => {
                      setTime(e.target.value);
                      setTriggerError(null);
                    }}
                  />
                </Field>
              )}

              {preset === 'weekly' && (
                <div className="sched-config-row">
                  <Field label="星期几" htmlFor="sched-weekday">
                    <Select
                      id="sched-weekday"
                      value={weekday}
                      invalid={!!triggerError}
                      onChange={(e) => {
                        setWeekday(e.target.value);
                        setTriggerError(null);
                      }}
                    >
                      {WEEKDAY_OPTIONS.map((d) => (
                        <option key={d.value} value={d.value}>
                          {d.label}
                        </option>
                      ))}
                    </Select>
                  </Field>
                  <Field label="执行时间" htmlFor="sched-time" hint={`每${WEEKDAY_NAMES[Number(weekday)] ?? '周'}在此时运行。`}>
                    <Input
                      id="sched-time"
                      type="time"
                      className="sched-time-input"
                      value={time}
                      invalid={!!triggerError}
                      aria-invalid={!!triggerError}
                      aria-describedby={triggerError ? 'sched-trigger-error' : undefined}
                      onChange={(e) => {
                        setTime(e.target.value);
                        setTriggerError(null);
                      }}
                    />
                  </Field>
                </div>
              )}

              {preset === 'custom' && (
                <>
                  <Field
                    label="Cron 表达式（5 字段）"
                    htmlFor="sched-cron"
                    hint={`分 时 日 月 周，本机时区 ${timezone}；例如 0 9 * * 1-5 表示工作日每天 09:00。`}
                  >
                    <Input
                      id="sched-cron"
                      mono
                      className="sched-cron-input"
                      value={cronExpr}
                      spellCheck={false}
                      autoComplete="off"
                      autoCapitalize="off"
                      placeholder="0 9 * * 1-5"
                      invalid={!!triggerError}
                      aria-invalid={!!triggerError}
                      aria-describedby={triggerError ? 'sched-trigger-error' : undefined}
                      onChange={(e) => {
                        setCronExpr(e.target.value);
                        setTriggerError(null);
                      }}
                    />
                  </Field>
                  <div className="sched-cron-examples">
                    <span className="sched-examples-label">常用例子</span>
                    <div className="sched-examples-list">
                      {CRON_EXAMPLES.map((ex) => {
                        const active = cronExpr.trim().replace(/\s+/g, ' ') === ex.expr;
                        return (
                          <button
                            key={ex.expr}
                            type="button"
                            className={cx('sched-example', active && 'is-active')}
                            title={`${ex.label}：${ex.expr}`}
                            onClick={() => {
                              setCronExpr(ex.expr);
                              setTriggerError(null);
                            }}
                          >
                            <span className="sched-example-label">{ex.label}</span>
                            <code>{ex.expr}</code>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                </>
              )}

              {preset === 'interval' && (
                <Field
                  label="运行间隔"
                  htmlFor="sched-interval"
                  hint="最短 1 分钟，最长 365 天；下一次时间从保存时刻开始计算，不会受上次运行时长影响。"
                >
                  <div className="sched-interval-row">
                    <Input
                      id="sched-interval"
                      type="number"
                      inputMode="numeric"
                      min={1}
                      step={1}
                      className="sched-interval-input"
                      value={intervalValue}
                      invalid={!!triggerError || !/^\d+$/.test(intervalValue.trim())}
                      aria-invalid={!!triggerError}
                      aria-describedby={triggerError ? 'sched-trigger-error' : undefined}
                      onChange={(e) => {
                        setIntervalValue(e.target.value);
                        setTriggerError(null);
                      }}
                    />
                    <Select
                      id="sched-interval-unit"
                      aria-label="间隔单位"
                      wrapperClassName="sched-interval-unit"
                      value={intervalUnit}
                      onChange={(e) => {
                        setIntervalUnit(e.target.value as IntervalUnit);
                        setTriggerError(null);
                      }}
                    >
                      <option value="minute">分钟</option>
                      <option value="hour">小时</option>
                    </Select>
                  </div>
                </Field>
              )}

              {preset === 'once' && (
                <>
                  <Field
                    label="执行时间"
                    htmlFor="sched-once"
                    hint="仅执行一次，且必须晚于当前时间；到点后会显示为「一次性已执行」。"
                  >
                    <Input
                      id="sched-once"
                      type="datetime-local"
                      className="sched-once-input"
                      value={onceAt}
                      invalid={!!triggerError}
                      aria-invalid={!!triggerError}
                      aria-describedby={triggerError ? 'sched-trigger-error' : undefined}
                      onChange={(e) => {
                        setOnceAt(e.target.value);
                        setTriggerError(null);
                      }}
                    />
                  </Field>
                  <div className="sched-quick-row">
                    <span className="sched-examples-label">快捷选择</span>
                    <div className="sched-quick-list">
                      <button
                        type="button"
                        className="sched-quick"
                        onClick={() => {
                          setOnceAt(toLocalInput(roundUpToFiveMinutes(Date.now() + 30 * 60000)));
                          setTriggerError(null);
                        }}
                      >
                        30 分钟后
                      </button>
                      <button
                        type="button"
                        className="sched-quick"
                        onClick={() => {
                          setOnceAt(toLocalInput(nextAt(23, 0)));
                          setTriggerError(null);
                        }}
                      >
                        今晚 23:00
                      </button>
                      <button
                        type="button"
                        className="sched-quick"
                        onClick={() => {
                          setOnceAt(toLocalInput(nextAt(8, 0, true)));
                          setTriggerError(null);
                        }}
                      >
                        明早 08:00
                      </button>
                    </div>
                  </div>
                </>
              )}
            </div>

            {triggerError && (
              <div className="field-error sched-trigger-error" id="sched-trigger-error" role="alert">
                <CircleAlert size={13} aria-hidden="true" />
                <span>{triggerError}</span>
              </div>
            )}

            <div className="sched-preview" aria-live="polite">
              <span className="sched-preview-label">
                <Sparkles size={12} aria-hidden="true" />
                规则预览
              </span>
              <span className="sched-preview-text">{previewHuman}</span>
              {previewCode && <code className="sched-preview-code">{previewCode}</code>}
            </div>
          </div>

          <div className="sched-section">
            <div className="sched-section-head">
              <span className="sched-section-title">运行目标</span>
              <span className="sched-section-hint">每次触发会怎样执行</span>
            </div>
            <div className="sched-targets" role="radiogroup" aria-label="运行目标">
              {TARGET_OPTIONS.map((opt) => {
                const Icon = opt.icon;
                const selected = target === opt.value;
                return (
                  <label key={opt.value} className={cx('sched-target', selected && 'is-active', opt.value === 'chat' && 'is-chat')}>
                    <input
                      type="radio"
                      name="sched-target"
                      className="sched-radio-input"
                      value={opt.value}
                      checked={selected}
                      onChange={() => setTarget(opt.value)}
                    />
                    <span className="sched-target-icon" aria-hidden="true">
                      <Icon size={18} />
                    </span>
                    <span className="sched-target-body">
                      <span className="sched-target-head">
                        <span className="sched-target-label">{opt.label}</span>
                        <span className="sched-target-tag">{opt.tag}</span>
                      </span>
                      <span className="sched-target-desc">{opt.desc}</span>
                    </span>
                    <span className="sched-target-radio" aria-hidden="true" />
                  </label>
                );
              })}
            </div>

            {target === 'task' ? (
              <div className="sched-switches">
                <div className="sched-switch-row">
                  <div className="sched-switch-copy">
                    <button type="button" className="sched-switch-title" onClick={() => setAutoApprove((v) => !v)}>
                      自动确认计划并执行
                    </button>
                    <span className="sched-switch-hint">默认关闭：每次运行创建任务并停在计划确认，等你处理；开启后计划生成即自动确认并开始执行。</span>
                  </div>
                  <Switch checked={autoApprove} onChange={setAutoApprove} label="自动确认计划并执行" />
                </div>
                <div className="sched-switch-row">
                  <div className="sched-switch-copy">
                    <button type="button" className="sched-switch-title" onClick={() => setIsolation((v) => !v)}>
                      在独立 worktree 中运行
                    </button>
                    <span className="sched-switch-hint">仅 Git 仓库可用；关闭则直接在当前工作区运行。</span>
                  </div>
                  <Switch checked={isolation} onChange={setIsolation} label="在独立 worktree 中运行" />
                </div>
              </div>
            ) : (
              <div className="sched-note">
                <MessageSquare size={13} aria-hidden="true" />
                <span>每次触发都会新建一个对话并把上面的内容作为消息发给 Agent，不进入看板，也不会占用 worktree。</span>
              </div>
            )}
          </div>

          <div className="sched-form-grid">
            <Field
              label="工作区"
              htmlFor="sched-workspace"
              hint={optionsLoading ? '正在加载工作区…' : '留空则使用默认工作区。'}
            >
              <Select
                id="sched-workspace"
                value={workspaceId}
                disabled={optionsLoading && workspaces.length === 0}
                onChange={(e) => setWorkspaceId(e.target.value)}
              >
                <option value="">默认工作区</option>
                {workspaceId && !workspaces.some((w) => w.id === workspaceId) && (
                  <option value={workspaceId}>
                    {editing && editing.workspaceId === workspaceId ? editing.workspaceName || workspaceId : workspaceId}
                  </option>
                )}
                {workspaces.map((w) => (
                  <option key={w.id} value={w.id}>
                    {w.name}
                  </option>
                ))}
              </Select>
            </Field>
            <Field
              label="Agent"
              htmlFor="sched-agent"
              hint={optionsLoading ? '正在加载 Agent…' : '留空则使用主控 Agent。'}
            >
              <Select
                id="sched-agent"
                value={agentId}
                disabled={optionsLoading && agents.length === 0}
                onChange={(e) => setAgentId(e.target.value)}
              >
                <option value="">主控 Agent</option>
                {agentId && !agents.some((a) => a.id === agentId) && (
                  <option value={agentId}>
                    {editing && editing.agentId === agentId ? editing.agentName || agentId : agentId}
                  </option>
                )}
                {agents.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.name}
                  </option>
                ))}
              </Select>
            </Field>
          </div>
        </form>
      </Modal>

      <ConfirmDialog
        open={deleteTarget !== null}
        title="删除这个定时任务？"
        description={
          deleteTarget ? (
            <>
              将删除「<strong>{deleteTarget.name}</strong>」的触发计划与它的全部运行记录。已经创建出的任务或对话<strong>不会被删除</strong>，仍可在看板或对话中继续查看；此操作不可撤销。
            </>
          ) : undefined
        }
        confirmLabel="删除计划"
        cancelLabel="保留"
        danger
        loading={deleteLoading}
        error={deleteError}
        onConfirm={() => void confirmDelete()}
        onClose={closeDelete}
      />
    </div>
  );
}
