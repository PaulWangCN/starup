// 面向用户的状态文案：把内部 paused/pause_kind/阶段键翻译成「发生了什么、你需要做什么」。
import type { PauseKind, TaskPhase } from '../types';

/**
 * 前端先于共享类型认识个别暂停类型：本地放宽键集合，后端类型合并后自然收敛。
 * - awaiting_user：等你回复；
 * - interrupted_by_update：桌面端更新（immediate 策略）在安全点暂停任务，新版本启动后自动继续。
 */
export type UiPauseKind = PauseKind | 'awaiting_user' | 'interrupted_by_update';

export const PAUSE_KIND_TEXT: Record<UiPauseKind, { label: string; hint: string }> = {
  manual: { label: '已按你的要求暂停', hint: '点击「继续」恢复总控与子代理执行。' },
  gate: { label: '等你确认下一步', hint: '检查当前产出后点击「继续」。' },
  plan_review: { label: '任务已暂停', hint: '点击「继续」恢复总控与子代理执行。' },
  review_failed: { label: '验证未通过', hint: '验证未通过：在页头选择继续修复 / 打回重做 / 验收当前交付。' },
  review_error: { label: '验证没有跑完', hint: '处理出错原因后重试即可，已完成的改动会保留。' },
  budget: { label: '达到运行预算上限', hint: '调整看板预算或重试；已有产出不会丢失。' },
  step_failed: { label: '子代理执行失败', hint: '查看失败原因与汇报，补充说明后重试。' },
  plan_failed: { label: '执行失败', hint: '查看错误原因，点击「重试」重新开始。' },
  runtime_error: { label: '运行出错，已安全暂停', hint: '错误信息见下方；重试即可继续，已有进度会保留。' },
  rate_limited: { label: '供应商限流，等待后自动继续', hint: '正在等待供应商冷却；无需操作，冷却结束后会自动继续，也可以随时暂停任务。' },
  awaiting_user: { label: '等你回复后继续', hint: '总控在任务对话里等你回复；查看对话中的方案或说明并回复，或点击「继续执行」。' },
  interrupted_by_update: {
    label: '更新中断',
    hint: '更新中断，已自动继续：StarUp 重启更新时任务在安全点暂停，新版本启动后会自动接着跑；也可以点击「继续」立即恢复。',
  },
};

/** 把后端可能下发的旧/新阶段字符串归一为当前 TaskPhase 集合，便于高亮与文案分发。 */
export function normalizePhase(phase: string | null | undefined): TaskPhase {
  switch (phase) {
    case 'developing':
    case 'planning':
    case 'executing':
    case 'paused':
    case 'plan_review':
    case 'clarifying':
    case 'verifying':
    case 'review':
    case 'reporting':
      return 'developing';
    case 'awaiting_acceptance':
      return 'awaiting_acceptance';
    case 'done':
    case 'completed':
    // 历史阶段值 delivering / delivered 已收敛为「已完成」。
    case 'delivering':
    case 'delivered':
      return 'done';
    case 'cancelled':
      return 'cancelled';
    default:
      return 'developing';
  }
}

const EXTRA_PHASE_LABELS: Record<string, string> = {
  planning: '执行中',
  executing: '执行中',
  paused: '已暂停',
  completed: '已完成',
  done: '已完成',
  failed: '执行失败',
};

/** 阶段展示名：兼容新旧阶段取值，不再出现「计划待确认」之类的审批文案。 */
export function phaseDisplayLabel(phase: string | null | undefined): string {
  if (!phase) return '准备中';
  if (EXTRA_PHASE_LABELS[phase]) return EXTRA_PHASE_LABELS[phase];
  const normalized = normalizePhase(phase);
  switch (normalized) {
    case 'developing':
      return '执行中';
    case 'awaiting_acceptance':
      return '待你验收';
    case 'done':
      return '已完成';
    case 'cancelled':
      return '已取消';
    default:
      return '准备中';
  }
}

/**
 * 已完成（done）任务里仍算「待你处理」的 attention 种类：待你审批（approval）与等你回答（question，
 * 例如验收后冲突自动处理回合发起的 ask_user）。交付失败/合并冲突（delivery）不算——任务仍是「已完成」，
 * 提示只落在卡片 danger 与任务页交付区。
 */
const DONE_WAITING_ATTENTION_KINDS: ReadonlySet<string> = new Set(['approval', 'question']);

/**
 * 任务是否处于「待你处理」：
 * - 执行中（developing）且后端给出了 attention（等你回答/回复/确认、待审批、失败等）；
 * - 已完成（done）且 attention 为 approval / question（任务已验收，但仍有一件事在等你）。
 * 与看板总览 `laneOf` 同口径；待验收/已取消不算，已完成 + delivery（交付失败/合并冲突）也不算。
 */
export function isAttentionWaiting(
  phase: string | null | undefined,
  attention: { kind?: string } | null | undefined,
): boolean {
  const p = normalizePhase(phase);
  if (p === 'developing') return !!attention;
  if (p === 'done') return !!attention && DONE_WAITING_ATTENTION_KINDS.has(attention.kind ?? '');
  return false;
}

/** 状态药丸文案：待你处理时统一显示「待你处理」，其余沿用阶段展示名。 */
export function taskStatusDisplayLabel(
  phase: string | null | undefined,
  attention: { kind?: string } | null | undefined,
): string {
  return isAttentionWaiting(phase, attention) ? '待你处理' : phaseDisplayLabel(phase);
}

/** 与后端 readableMultiline 一致：还原被模型转义成字面量 "\n" 的多行文本（仅当整段没有真实换行时）。 */
export function readableMultiline(value: string | null | undefined): string {
  const s = value ?? '';
  if (!s || /[\r\n]/.test(s) || !/\\[nrt]/.test(s)) return s;
  return s.replace(/\\r\\n|\\n/g, '\n').replace(/\\r/g, '\n').replace(/\\t/g, '\t');
}

/** 合法的时间戳（>0 且有限）；非法/缺失返回 null。 */
function validTimestamp(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}

/**
 * 任务计时起点（epoch ms）：优先用后端派生的真正开工时刻 startedAt（先创建后开工的任务不把等待时间算进时长），
 * 缺失/非法时回退 createdAt；并 clamp 到 >= createdAt（防御旧数据/时钟异常）。两者都不可用返回 null。
 */
export function resolveTaskStartMs(task: { createdAt?: number | null; startedAt?: number | null }): number | null {
  const created = validTimestamp(task.createdAt);
  const started = validTimestamp(task.startedAt);
  if (started !== null) return created !== null ? Math.max(created, started) : started;
  return created;
}

/** 卡片显示的任务总时长（毫秒）：开工（startedAt，缺失回退 createdAt）→ 验收/取消；进行中与待验收算到当前时刻，与任务页「用时」同口径。 */
export function taskElapsedMs(
  task: {
    createdAt: number;
    startedAt?: number | null;
    acceptedAt: number | null;
    statusChangedAt: number | null;
    updatedAt: number;
  },
  phase: TaskPhase,
  now = Date.now(),
): number | null {
  const start = resolveTaskStartMs(task);
  if (start === null) return null;
  // 已完成（验收通过）或已取消：计时停在验收 / 状态切换时刻，不再随 now 增长。
  const ended = phase === 'done' || phase === 'cancelled';
  const end = ended ? task.acceptedAt ?? task.statusChangedAt ?? task.updatedAt : now;
  if (!end || !Number.isFinite(end)) return null;
  return Math.max(0, end - start);
}

export function fmtDuration(ms: number): string {
  if (ms < 0 || !Number.isFinite(ms)) return '—';
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} 秒`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} 分 ${s % 60} 秒`;
  const h = Math.floor(m / 60);
  return `${h} 小时 ${m % 60} 分`;
}

export function fmtTime(ts: number | null | undefined): string {
  if (!ts) return '—';
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}
