// 面向用户的状态文案：把内部 paused/pause_kind/阶段键翻译成「发生了什么、你需要做什么」。
import type { PauseKind, TaskPhase } from '../types';

/** 前端先于共享类型认识「等你回复」暂停类型：本地放宽键集合，后端类型合并后自然收敛。 */
export type UiPauseKind = PauseKind | 'awaiting_user';

export const PAUSE_KIND_TEXT: Record<UiPauseKind, { label: string; hint: string }> = {
  manual: { label: '已按你的要求暂停', hint: '点击「继续」恢复总控与子代理执行。' },
  gate: { label: '等你确认下一步', hint: '检查当前产出后点击「继续」。' },
  plan_review: { label: '任务已暂停', hint: '点击「继续」恢复总控与子代理执行。' },
  review_failed: { label: '验证未通过', hint: '验证未通过：可让总控继续修复、打回重做，或直接验收当前交付。' },
  review_error: { label: '验证没有跑完', hint: '处理出错原因后重试即可，已完成的改动会保留。' },
  budget: { label: '达到运行预算上限', hint: '调整看板预算或重试；已有产出不会丢失。' },
  step_failed: { label: '子代理执行失败', hint: '查看失败原因与汇报，补充说明后重试。' },
  plan_failed: { label: '执行失败', hint: '查看错误原因，点击「重试」重新开始。' },
  runtime_error: { label: '运行出错，已安全暂停', hint: '错误信息见下方；重试即可继续，已有进度会保留。' },
  rate_limited: { label: '供应商限流，等待后自动继续', hint: '正在等待供应商冷却；无需操作，冷却结束后会自动继续，也可以随时暂停任务。' },
  awaiting_user: { label: '等你回复后继续', hint: '总控在任务对话里等你回复；查看对话中的方案或说明并回复，或点击「继续执行」。' },
};

export function pauseKindLabel(kind: UiPauseKind | null | undefined): string {
  return kind ? PAUSE_KIND_TEXT[kind]?.label ?? '已暂停' : '已暂停';
}

export function pauseKindHint(kind: UiPauseKind | null | undefined): string {
  return kind ? PAUSE_KIND_TEXT[kind]?.hint ?? '' : '';
}

/** 新总控模式下的阶段顺序：需求澄清在对话中完成，验证随执行与验收单呈现，验收后进入交付再落地已交付。 */
export const PHASE_ORDER: TaskPhase[] = ['developing', 'awaiting_acceptance', 'delivering', 'delivered'];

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
    case 'delivering':
      return 'delivering';
    case 'delivered':
    case 'done':
    case 'completed':
      return 'delivered';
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
    case 'delivering':
      return '交付中';
    case 'delivered':
      return '已交付';
    case 'cancelled':
      return '已取消';
    default:
      return '准备中';
  }
}

/** 一句话告诉用户现在该做什么（任务主页顶部与看板卡片共用）。 */
export function nextActionText(
  phase: TaskPhase | string,
  ctx?: { running?: boolean; pauseKind?: UiPauseKind | null; verificationCap?: boolean }
): string {
  const raw = phase || '';
  if (raw === 'cancelled' || raw === 'delivered' || raw === 'done' || raw === 'completed') {
    if (raw === 'cancelled') return '任务已取消，历史记录与产出仍保留。';
    return '已验收完成；代码保留在任务分支 / 工作树，可在「成果与交付」按需提交、合并或推送。';
  }
  if (raw === 'delivering') {
    return '已验收，正在提交 / 合并到基线并推送；完成后进入「已交付」，若合并冲突需处理会在这里提示。';
  }
  const paused = ctx?.pauseKind && !ctx.running ? pausedNextText(ctx.pauseKind, !!ctx.verificationCap) : null;
  if (paused) return paused;
  if (raw === 'paused') return '任务已暂停；点击「继续」恢复总控与子代理执行。';
  switch (normalizePhase(raw)) {
    case 'developing':
      return ctx?.running
        ? '总控正在推进任务：派发子代理并行执行、汇总进展；你可以随时在下方补充要求。'
        : '任务已就绪；点击「开始执行」让总控派发子代理。';
    case 'awaiting_acceptance':
      return '总控认为任务已完成。请验收：接受交付，或打回重做并说明问题。';
    case 'delivering':
      return '已验收，正在提交 / 合并到基线并推送；完成后进入「已交付」，若合并冲突需处理会在这里提示。';
    case 'delivered':
      return '已验收完成；代码保留在任务分支 / 工作树，可在「成果与交付」按需提交、合并或推送。';
    case 'cancelled':
      return '任务已取消，历史记录与产出仍保留。';
    default:
      return '准备中';
  }
}

/** 后端推导的「等你处理」提示：标题 + 细节，任一可缺省。 */
export interface TaskAttentionLike {
  kind?: string;
  title?: string;
  detail?: string;
}

/**
 * 任务是否处于「待你处理」：执行中（developing）或交付中（delivering）且后端给出了 attention
 * （等你回答/回复/确认、待审批、失败、交付失败/合并冲突等）。
 * 与看板总览 `laneOf` 同口径；待验收/已交付/已取消即使带 attention 也不算。
 */
export function isAttentionWaiting(
  phase: string | null | undefined,
  attention: { kind?: string } | null | undefined,
): boolean {
  const p = normalizePhase(phase);
  return (p === 'developing' || p === 'delivering') && !!attention;
}

/** 状态药丸文案：待你处理时统一显示「待你处理」，其余沿用阶段展示名。 */
export function taskStatusDisplayLabel(
  phase: string | null | undefined,
  attention: { kind?: string } | null | undefined,
): string {
  return isAttentionWaiting(phase, attention) ? '待你处理' : phaseDisplayLabel(phase);
}

/** 「此刻」标题：待你处理时展示后端 attention 的标题，其余沿用 nextActionText。 */
export function taskStatusNextText(
  phase: string | null | undefined,
  ctx: {
    running?: boolean;
    pauseKind?: UiPauseKind | null;
    attention?: TaskAttentionLike | null;
    verificationCap?: boolean;
  } = {}
): string {
  if (isAttentionWaiting(phase, ctx.attention)) {
    const title = (ctx.attention?.title ?? '').trim();
    if (title) return title;
    return taskAttentionHint(ctx.attention) || '待你处理';
  }
  return nextActionText(phase ?? '', { running: ctx.running, pauseKind: ctx.pauseKind, verificationCap: ctx.verificationCap });
}

/** attention 的细节说明（等待卡片标题下的一行提示）；无内容返回空串。 */
export function taskAttentionHint(attention: TaskAttentionLike | null | undefined): string {
  return (attention?.detail ?? '').trim();
}

/** 暂停/失败时「此刻」该告诉用户下一步做什么：保留了什么、怎么恢复。 */
function pausedNextText(kind: UiPauseKind, verificationCap = false): string | null {
  switch (kind) {
    case 'review_error':
      return '验证过程出错；已完成的改动都已保留，点击重试只重跑验证。';
    case 'step_failed':
      return '子代理执行失败；已完成的工作与改动都已保留，查看原因后重试即可。';
    case 'plan_failed':
      return '主控执行失败；已有进度都已保留，查看原因后点击重试。';
    case 'review_failed':
      return verificationCap
        ? '只读验证连续多轮未通过，已保留当前改动；请选择继续修复、打回重做，或验收当前交付。'
        : '验证未通过，已保留当前改动；可让总控继续修复、打回重做，或验收当前交付。';
    case 'runtime_error':
      return '自动流程出错并已暂停；已完成的工作都已保留，查看原因后重试或继续。';
    case 'rate_limited':
      return '供应商限流；已保留当前进度，冷却结束后会自动继续，无需守着页面。';
    case 'budget':
      return '已达到自动执行上限，流程已暂停；确认后点击继续。';
    case 'manual':
      return '任务已暂停；点击「继续」恢复总控与子代理执行。';
    case 'gate':
      return '流程到达人工确认点；确认后点击继续进入下一阶段。';
    case 'awaiting_user':
      return '总控在等你回复；查看任务对话中的方案/说明并回复，或点击继续执行。';
    default:
      return null;
  }
}

/** 与后端 readableMultiline 一致：还原被模型转义成字面量 "\n" 的多行文本（仅当整段没有真实换行时）。 */
export function readableMultiline(value: string | null | undefined): string {
  const s = value ?? '';
  if (!s || /[\r\n]/.test(s) || !/\\[nrt]/.test(s)) return s;
  return s.replace(/\\r\\n|\\n/g, '\n').replace(/\\r/g, '\n').replace(/\\t/g, '\t');
}

/** 卡片显示的任务总时长（毫秒）：创建 → 验收/取消；进行中与待验收算到当前时刻，与任务页「用时」同口径。 */
export function taskElapsedMs(
  task: { createdAt: number; acceptedAt: number | null; statusChangedAt: number | null; updatedAt: number },
  phase: TaskPhase,
  now = Date.now(),
): number | null {
  if (!task.createdAt || !Number.isFinite(task.createdAt)) return null;
  // 已验收（交付中 / 已交付）或已取消：计时停在验收 / 状态切换时刻，不再随 now 增长。
  if (phase === 'delivering') {
    const end = task.acceptedAt ?? task.statusChangedAt ?? task.updatedAt;
    if (!end || !Number.isFinite(end)) return null;
    return Math.max(0, end - task.createdAt);
  }
  const ended = phase === 'delivered' || phase === 'cancelled';
  const end = ended ? task.acceptedAt ?? task.statusChangedAt ?? task.updatedAt : now;
  if (!end || !Number.isFinite(end)) return null;
  return Math.max(0, end - task.createdAt);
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
