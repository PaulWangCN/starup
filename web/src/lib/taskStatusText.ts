// 面向用户的状态文案：把内部 paused/pause_kind/阶段键翻译成「发生了什么、你需要做什么」。
import type { PauseKind, TaskPhase } from '../types';

export const PAUSE_KIND_TEXT: Record<PauseKind, { label: string; hint: string }> = {
  manual: { label: '已按你的要求暂停', hint: '点击「继续」恢复自动流程。' },
  gate: { label: '等你确认下一步', hint: '检查当前产出后点击「继续」。' },
  plan_review: { label: '计划待你确认', hint: '计划还没有执行；确认、修改或重写后再开始。' },
  review_failed: { label: '验证未通过', hint: '查看验证意见，可让主控修复后重试。' },
  review_error: { label: '验证没有跑完', hint: '验证过程出错，重试即可，已完成的改动会保留。' },
  budget: { label: '达到运行预算上限', hint: '调整看板预算或重试；已有产出不会丢失。' },
  step_failed: { label: '某一步执行失败', hint: '查看失败步骤与原因，补充说明后重试。' },
  plan_failed: { label: '计划生成失败', hint: '主控没有给出可用计划，点击「重试」重新规划。' },
  runtime_error: { label: '运行出错，已安全暂停', hint: '错误信息见下方；重试即可从断点继续。' },
  rate_limited: { label: '供应商限流，等待后自动继续', hint: '正在等待供应商冷却；无需操作，冷却结束后会从当前步骤自动继续，也可以随时暂停任务。' },
};

export function pauseKindLabel(kind: PauseKind | null | undefined): string {
  return kind ? PAUSE_KIND_TEXT[kind]?.label ?? '已暂停' : '已暂停';
}

export function pauseKindHint(kind: PauseKind | null | undefined): string {
  return kind ? PAUSE_KIND_TEXT[kind]?.hint ?? '' : '';
}

export const PHASE_ORDER: TaskPhase[] = [
  'clarifying',
  'plan_review',
  'developing',
  'verifying',
  'awaiting_acceptance',
  'delivered',
];

/** 一句话告诉用户现在该做什么（任务主页顶部与看板卡片共用）。 */
export function nextActionText(
  phase: TaskPhase,
  ctx?: { planAwaiting?: boolean; running?: boolean; pauseKind?: PauseKind | null }
): string {
  const paused = ctx?.pauseKind && !ctx.running ? pausedNextText(ctx.pauseKind) : null;
  if (paused && phase !== 'cancelled' && phase !== 'delivered') return paused;
  switch (phase) {
    case 'clarifying':
      return '先和主控把需求聊清楚，主控会自动创建任务并生成计划；计划仍需你确认后才会改代码。';
    case 'plan_review':
      if (ctx?.planAwaiting) return '主控已给出执行计划：确认、修改或让它重写；确认后才会开始改代码。';
      if (ctx?.running) return '主控正在梳理需求并编写执行计划，写好后会请你确认。';
      if (ctx?.pauseKind) return `计划阶段已暂停：${pauseKindLabel(ctx.pauseKind)}。处理下方原因后重试。`;
      return '等待主控开始梳理计划；也可以先和主控把需求聊清楚。';
    case 'developing':
      return '主控正在按计划开发；你可以随时补充说明，下一阶段会生效。';
    case 'verifying':
      return '验证者正在只读检查改动并运行测试，通过后进入验收。';
    case 'awaiting_acceptance':
      return 'AI 认为已经完成。请验收：接受交付、继续修改，或打回重做。';
    case 'delivered':
      return '已验收交付；只记录在本任务工作区，不会自动提交或合并到主分支。';
    case 'cancelled':
      return '任务已取消，历史记录与产出仍保留。';
  }
}

/** 暂停/失败时「此刻」该告诉用户下一步做什么：保留了什么、怎么恢复。 */
function pausedNextText(kind: PauseKind): string | null {
  switch (kind) {
    case 'review_error':
      return '验证过程出错；已完成的改动都已保留，点击重试只重跑验证。';
    case 'step_failed':
      return '某一步执行失败；已完成的步骤和改动都已保留，查看原因后重试即可。';
    case 'plan_failed':
      return '计划生成失败；可查看原因后重试，或补充需求让主控重新规划。';
    case 'review_failed':
      return '验证未通过，需要返工；已保留当前改动，可查看验证意见后重试。';
    case 'runtime_error':
      return '自动流程出错并已暂停；已完成的工作都已保留，查看原因后重试或继续。';
    case 'rate_limited':
      return '供应商限流；已保留当前进度，冷却结束后会自动继续，无需守着页面。';
    case 'budget':
      return '已达到自动执行上限，流程已暂停；确认后点击继续。';
    case 'manual':
      return '任务已暂停；点击「继续执行」从暂停处恢复。';
    case 'gate':
      return '流程到达人工确认点；确认后点击继续进入下一阶段。';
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
