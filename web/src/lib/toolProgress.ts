/**
 * 长耗时工具（本期只有 submit_verification 的只读验证）实时进度：事件归约与文案格式化（纯函数，不依赖 React）。
 *
 * 后端在只读验证进行中会往会话 SSE 推 `tool_progress` 事件（name / round / step / detail / startedAt）；
 * 这里负责把进度挂到正在运行的同名 LiveToolCall 上，以及把进度渲染成可读文案，
 * 便于在 src/web/__tests__ 下直接单测。
 */
import type { LiveToolCall } from '../types';

export interface ToolProgress {
  /** 只读验证第几轮（从 1 起）。 */
  round?: number;
  /** 轮内进展计数（模型往返 + 工具调用次数，单调递增）。 */
  step?: number;
  /** 当前动作摘要，一行中文，如 'bash · 运行全量单测'。 */
  detail?: string;
  /** 本轮验证开始时间（epoch ms），界面据此每秒刷新「已用时」。 */
  startedAt?: number;
}

/** tool_progress 事件携带的字段（与 SessionEvent 上同名字段一致）。 */
export interface ToolProgressEvent extends ToolProgress {
  name?: string;
}

/** 工具名 → 进度标签；未登记的工具退化为通用的「执行进度」。 */
export const PROGRESS_LABELS: Record<string, string> = {
  submit_verification: '只读验证',
};

export function progressLabel(toolName: string | null | undefined): string {
  const key = (toolName ?? '').trim();
  return PROGRESS_LABELS[key] ?? '执行进度';
}

/** 正整数（轮次 / 步数）；非法值返回 null。 */
function positiveInt(n: number | null | undefined): number | null {
  if (typeof n !== 'number' || !Number.isFinite(n) || n < 1) return null;
  return Math.floor(n);
}

/** 已用时格式化：0s → 00:00，65s → 01:05，超过 1 小时 → 1:02:03。 */
export function formatElapsed(ms: number | null | undefined): string {
  const total = Math.max(0, Math.floor((typeof ms === 'number' && Number.isFinite(ms) ? ms : 0) / 1000));
  const p = (n: number) => String(n).padStart(2, '0');
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return h > 0 ? `${h}:${p(m)}:${p(s)}` : `${p(m)}:${p(s)}`;
}

/** 自 startedAt 到 now 的已用时（ms）；startedAt 非法返回 null。 */
export function elapsedMs(startedAt: number | null | undefined, now: number): number | null {
  if (typeof startedAt !== 'number' || !Number.isFinite(startedAt)) return null;
  return Math.max(0, now - startedAt);
}

/** 头部（折叠态也可见）的紧凑进度：「只读验证 第 2 轮 · 12:30」；无轮次时「只读验证 · 12:30」。 */
export function toolProgressHeadline(
  toolName: string | null | undefined,
  progress: ToolProgress | null | undefined,
  now: number,
): string {
  if (!progress) return '';
  const label = progressLabel(toolName);
  const round = positiveInt(progress.round);
  const elapsed = elapsedMs(progress.startedAt, now);
  const parts = [round !== null ? `${label} 第 ${round} 轮` : label];
  if (elapsed !== null) parts.push(formatElapsed(elapsed));
  return parts.join(' · ');
}

/** 展开体「结果」区的进度行：「只读验证 第 2 轮 · 已用时 12:30 · 第 58 步」。 */
export function toolProgressSummary(
  toolName: string | null | undefined,
  progress: ToolProgress | null | undefined,
  now: number,
): string {
  if (!progress) return '';
  const label = progressLabel(toolName);
  const round = positiveInt(progress.round);
  const step = positiveInt(progress.step);
  const elapsed = elapsedMs(progress.startedAt, now);
  const parts = [round !== null ? `${label} 第 ${round} 轮` : label];
  if (elapsed !== null) parts.push(`已用时 ${formatElapsed(elapsed)}`);
  if (step !== null) parts.push(`第 ${step} 步`);
  return parts.join(' · ');
}

/** 当前动作行：「当前：bash · 运行全量单测」；无 detail 时返回空串（不渲染该行）。 */
export function toolProgressDetailLine(progress: ToolProgress | null | undefined): string {
  const detail = (progress?.detail ?? '').trim();
  return detail ? `当前：${detail}` : '';
}

/** 从事件里提炼出净化的进度对象（丢弃非法/空字段）。 */
function normalizeProgress(evt: ToolProgressEvent): ToolProgress | null {
  const out: ToolProgress = {};
  const round = positiveInt(evt.round);
  if (round !== null) out.round = round;
  const step = positiveInt(evt.step);
  if (step !== null) out.step = step;
  const detail = typeof evt.detail === 'string' ? evt.detail.trim() : '';
  if (detail) out.detail = detail;
  if (typeof evt.startedAt === 'number' && Number.isFinite(evt.startedAt)) out.startedAt = evt.startedAt;
  return Object.keys(out).length ? out : null;
}

/**
 * 把 tool_progress 事件挂到**正在运行的同名** LiveToolCall 上（不可变更新，其余对象引用保持不变）。
 * 同名运行中的 call 理论上只有一个；若出现多个（并发重入），只挂到最后一个（最近启动的那个）。
 * 找不到运行中的同名 call（resync 重放、迟到事件等）时返回 null，调用方应保持原状态不动，也不要新建卡片。
 */
export function attachToolProgress<T extends Pick<LiveToolCall, 'name' | 'status' | 'progress'>>(
  calls: T[],
  evt: ToolProgressEvent,
): T[] | null {
  const name = (evt.name ?? '').trim();
  if (!name) return null;
  const progress = normalizeProgress(evt);
  if (!progress) return null;
  let target = -1;
  for (let i = calls.length - 1; i >= 0; i -= 1) {
    const c = calls[i];
    if (c.name === name && c.status === 'running') {
      target = i;
      break;
    }
  }
  if (target < 0) return null;
  return calls.map((c, i) => (i === target ? { ...c, progress } : c));
}
