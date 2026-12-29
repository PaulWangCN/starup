// 任务计划（步骤流程）的时间与拓扑辅助：纯函数，无 React 依赖，便于流程图、抽屉与任务页共享。
import type { Agent, PlanStep, ProviderConfig, StepStatus, TaskPlan, TaskRun, WorkflowView } from '../../types';

/** 总控内置 Agent 的固定 id（旧数据步骤可能仍是它）。 */
export const BUILTIN_AGENT_ID = 'builtin-assistant';

const STEP_STATUS_LABELS: Record<StepStatus, string> = {
  pending: '待执行',
  running: '进行中',
  completed: '已完成',
  failed: '失败',
  blocked: '受阻',
  skipped: '已跳过',
  cancelled: '已取消',
};

export function stepStatusLabel(status: StepStatus | string): string {
  return STEP_STATUS_LABELS[status as StepStatus] ?? status ?? '未知';
}

/**
 * 秒表格式：`mm:ss`，满一小时为 `h:mm:ss`（小时不补零）。负数/非法值按 0。
 */
export function formatStopwatch(ms: number): string {
  const totalSec = Number.isFinite(ms) ? Math.max(0, Math.floor(ms / 1000)) : 0;
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  const mm = String(m).padStart(2, '0');
  const ss = String(s).padStart(2, '0');
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

/**
 * 单个步骤的耗时（毫秒）：
 * - 有 startedAt 且有 finishedAt → finishedAt - startedAt
 * - running 且已开始 → now - startedAt
 * - 其余（pending、旧数据缺时间戳等）→ null（界面显示 —）
 */
export function stepElapsedMs(step: Pick<PlanStep, 'status' | 'startedAt' | 'finishedAt'>, now: number): number | null {
  if (!step.startedAt) return null;
  if (step.status === 'running') return Math.max(0, now - step.startedAt);
  if (step.finishedAt && step.finishedAt >= step.startedAt) return step.finishedAt - step.startedAt;
  return null;
}

/** 步骤耗时文案：`mm:ss` / `h:mm:ss`，未开始或无法确定显示 `—`。 */
export function stepTimeLabel(step: Pick<PlanStep, 'status' | 'startedAt' | 'finishedAt'>, now: number): string {
  const ms = stepElapsedMs(step, now);
  return ms == null ? '—' : formatStopwatch(ms);
}

/**
 * 计划当前是否处于「活跃执行」——用于决定计时器是否需要每秒跳动。
 * 有步骤在运行，或任务正在执行（executing / review）且该计划已经开始（有步骤开始过或已批准）。
 */
export function isPlanTimingActive(
  wf: Pick<WorkflowView, 'running'> | null | undefined,
  plan: TaskPlan | null | undefined,
  steps: PlanStep[],
): boolean {
  if (!plan) return false;
  if (steps.some((s) => s.status === 'running')) return true;
  if (!wf?.running) return false;
  if (plan.status !== 'executing' && plan.status !== 'review') return false;
  return !!plan.approvedAt || steps.some((s) => s.startedAt != null);
}

export interface PlanTiming {
  /** 计划总耗时（毫秒）；无法确定起点时为 null（界面显示 —）。 */
  elapsedMs: number | null;
  /** `mm:ss` / `h:mm:ss`，无法确定时为 `—`。 */
  label: string;
  /** 是否正在计时（运行中每秒跳动）。 */
  active: boolean;
  /** 是否已有确定的起点（已批准或已有步骤开始）。 */
  started: boolean;
}

/**
 * 计划总耗时。
 * 起点：最早的步骤 startedAt；若 plan.approvedAt 更早则用批准时间；都没开始则退回 plan.createdAt（仅在已完成/失败等终态兜底）。
 * 终点：活跃时取 now；否则取最后步骤 finishedAt / plan.acceptedAt / wf.acceptedAt / plan.updatedAt，再 clamp 到 now。
 * 返工重做会创建新计划并重置步骤 startedAt，因此自然只统计当前计划的活跃区间；旧数据缺 approvedAt 也能用 startedAt 兜底。
 */
export function computePlanTiming(
  wf: Pick<WorkflowView, 'running' | 'acceptedAt'> | null | undefined,
  plan: TaskPlan | null | undefined,
  steps: PlanStep[],
  now: number,
): PlanTiming {
  if (!plan) return { elapsedMs: null, label: '—', active: false, started: false };
  const active = isPlanTimingActive(wf, plan, steps);
  const currentNow = Math.max(Number.isFinite(now) ? now : 0, Date.now());

  const startedTimes = steps.map((s) => s.startedAt).filter((t): t is number => typeof t === 'number' && Number.isFinite(t));
  let start: number | null = startedTimes.length ? Math.min(...startedTimes) : null;
  if (typeof plan.approvedAt === 'number' && Number.isFinite(plan.approvedAt) && (start == null || plan.approvedAt < start)) {
    start = plan.approvedAt;
  }
  if (start == null && (plan.status === 'completed' || plan.status === 'failed' || plan.status === 'cancelled' || plan.status === 'paused')) {
    // 旧数据/未开始就结束的计划：用创建时间兜底，至少给出一个可解释的耗时。
    start = plan.createdAt ?? null;
  }
  if (start == null) return { elapsedMs: null, label: '—', active, started: false };

  let end: number | null = null;
  if (active) {
    end = currentNow;
  } else {
    const finishedTimes = steps
      .map((s) => s.finishedAt)
      .filter((t): t is number => typeof t === 'number' && Number.isFinite(t) && t >= start!);
    const lastFinished = finishedTimes.length ? Math.max(...finishedTimes) : null;
    const hasUnfinishedStarted = steps.some((s) => s.startedAt != null && s.finishedAt == null);
    if (plan.status === 'completed') {
      end = lastFinished ?? plan.acceptedAt ?? wf?.acceptedAt ?? plan.updatedAt ?? currentNow;
    } else if (lastFinished != null && !hasUnfinishedStarted) {
      // 所有已开始的步骤都已结束（已进入验证/待验收或暂停在验证阶段）：定格在最后完成的步骤。
      end = lastFinished;
    } else {
      end = plan.updatedAt ?? plan.acceptedAt ?? wf?.acceptedAt ?? currentNow;
    }
    if (end > currentNow) end = currentNow;
  }
  const elapsedMs = Math.max(0, end - start);
  return { elapsedMs, label: formatStopwatch(elapsedMs), active, started: true };
}

export interface StepWave {
  /** 0 基波次序号 */
  index: number;
  steps: PlanStep[];
}

export interface StepWaves {
  waves: StepWave[];
  byId: Map<string, PlanStep>;
  /** stepId → 波次序号（0 基） */
  waveOf: Map<string, number>;
  /** stepId → 依赖的 stepId 列表（已过滤不存在/自依赖） */
  depsOf: Map<string, string[]>;
}

/**
 * 按 dependsOn 计算 DAG 波次：wave(step) = 0（无依赖）或 1 + max(wave(dep))。
 * 忽略指向不存在步骤/自依赖的边；遇到环时断开回边（把被访问中的节点当作深度 0），仍保证每个步骤只出现一次。
 */
export function computeStepWaves(steps: PlanStep[]): StepWaves {
  const byId = new Map<string, PlanStep>();
  for (const s of steps) byId.set(s.id, s);
  const depsOf = new Map<string, string[]>();
  for (const s of steps) {
    const seen = new Set<string>();
    const deps: string[] = [];
    for (const dep of s.dependsOn ?? []) {
      if (dep === s.id || !byId.has(dep) || seen.has(dep)) continue;
      seen.add(dep);
      deps.push(dep);
    }
    depsOf.set(s.id, deps);
  }
  const memo = new Map<string, number>();
  const visiting = new Set<string>();
  const depth = (id: string): number => {
    const cached = memo.get(id);
    if (cached != null) return cached;
    if (visiting.has(id)) return 0; // 环：断开回边
    visiting.add(id);
    let d = 0;
    for (const dep of depsOf.get(id) ?? []) {
      d = Math.max(d, depth(dep) + 1);
    }
    visiting.delete(id);
    memo.set(id, d);
    return d;
  };
  for (const s of steps) depth(s.id);

  const maxWave = steps.reduce((m, s) => Math.max(m, memo.get(s.id) ?? 0), 0);
  const buckets: PlanStep[][] = Array.from({ length: steps.length ? maxWave + 1 : 0 }, () => []);
  for (const s of steps) buckets[memo.get(s.id) ?? 0].push(s);
  for (const b of buckets) b.sort((a, b2) => a.seq - b2.seq || a.id.localeCompare(b2.id));

  const waves: StepWave[] = [];
  const waveOf = new Map<string, number>();
  buckets.forEach((bucketSteps, index) => {
    if (!bucketSteps.length) return;
    const waveIndex = waves.length;
    waves.push({ index: waveIndex, steps: bucketSteps });
    for (const s of bucketSteps) waveOf.set(s.id, waveIndex);
  });
  return { waves, byId, waveOf, depsOf };
}

/** 某一波次是否处于并行执行/可并行状态。 */
export function waveParallelLabel(wave: StepWave): { text: string; live: boolean } | null {
  if (wave.steps.length < 2) return null;
  const running = wave.steps.filter((s) => s.status === 'running').length;
  if (running >= 2) return { text: '并行中', live: true };
  if (running === 1) return { text: `可并行 · 另 ${wave.steps.length - 1} 步待执行`, live: false };
  return { text: '可并行', live: false };
}

/** Agent 的展示信息（名称/色点/角色/来源），流程图节点与详情抽屉共用。 */
export interface ResolvedAgent {
  id: string;
  name: string;
  /** 可安全写入 CSS 的颜色（hex 或 `var(--accent)`）。 */
  color: string;
  icon: string;
  origin: 'builtin' | 'user' | 'dynamic' | 'unknown';
  isBuiltin: boolean;
  isDynamic: boolean;
  /** 角色徽标：总控 / 专家 / Agent */
  roleLabel: string;
}

export function shortId(id: string): string {
  const cleaned = id.replace(/^(dyn-task-|dyn-session-|dyn-|builtin-)/, '');
  const tail = cleaned.split(/[-_:]/).filter(Boolean).pop() ?? cleaned;
  return (tail.length > 8 ? tail.slice(0, 8) : tail) || id.slice(0, 8);
}

/**
 * 解析步骤执行人：
 * - 优先在 wf.agents（含本任务动态专家）里按 id 查找，拿到真实 name / color / icon；
 * - step.agentId 为空时回退关联 run 的 agentId；
 * - 查不到时用 id 判别：builtin-assistant（或空）→ 总控；dyn-* → 专家 <短 id>；其余失效引用 → 总控；
 * - 任何情况都返回可展示名称，绝不返回「—」。
 */
export function resolveStepAgent(
  agentId: string | null | undefined,
  agents: Agent[] | null | undefined,
  fallbackAgentId?: string | null,
): ResolvedAgent {
  const rawId = (agentId || fallbackAgentId || '').trim();
  const id = rawId || BUILTIN_AGENT_ID;
  const found = (agents ?? []).find((a) => a.id === id);
  if (found) {
    const isBuiltin = found.id === BUILTIN_AGENT_ID || found.origin === 'builtin' || found.builtin === true;
    const isDynamic = found.origin === 'dynamic';
    const origin: ResolvedAgent['origin'] = isBuiltin ? 'builtin' : isDynamic ? 'dynamic' : 'user';
    const fallbackName = isBuiltin ? '总控' : isDynamic ? `专家 ${shortId(found.id)}` : `Agent ${shortId(found.id)}`;
    return {
      id: found.id,
      name: (found.name || '').trim() || fallbackName,
      color: (found.color || '').trim() || 'var(--accent)',
      icon: found.icon || 'agent',
      origin,
      isBuiltin,
      isDynamic,
      roleLabel: isBuiltin ? '总控' : isDynamic ? '专家' : 'Agent',
    };
  }
  if (id === BUILTIN_AGENT_ID) {
    return { id, name: '总控', color: 'var(--accent)', icon: 'agent', origin: 'builtin', isBuiltin: true, isDynamic: false, roleLabel: '总控' };
  }
  if (/^dyn-/.test(id)) {
    return { id, name: `专家 ${shortId(id)}`, color: 'var(--accent)', icon: 'agent', origin: 'dynamic', isBuiltin: false, isDynamic: true, roleLabel: '专家' };
  }
  // 已移除的长期 Agent 或其他失效引用：统一回退显示为总控（执行同样由总控兜底）。
  return { id, name: '总控', color: 'var(--accent)', icon: 'agent', origin: 'builtin', isBuiltin: true, isDynamic: false, roleLabel: '总控' };
}

/** 找到步骤关联的执行 run（用于 agentId 兜底）。 */
export function findStepRun(step: Pick<PlanStep, 'id'>, runs: TaskRun[] | null | undefined): TaskRun | null {
  if (!runs?.length) return null;
  const related = runs.filter((r) => r.stepId === step.id);
  if (!related.length) return null;
  // 优先最近的 step 运行
  return related.reduce((latest, r) => (r.startedAt >= latest.startedAt ? r : latest));
}

/** 可选的后端扩展字段（自动返工 / 降级 / 验证反馈）——字段不存在时全部返回 undefined，不报错不占位。 */
export interface PlanExtraFields {
  autoReworkCount?: number;
  maxAutoRework?: number;
  feedback?: unknown;
  degraded?: boolean;
}

export function readPlanExtras(plan: TaskPlan | null | undefined, wf: WorkflowView | null | undefined): {
  autoReworkCount: number | null;
  maxAutoRework: number;
  feedback: string | null;
  degraded: boolean;
} {
  const p = (plan ?? {}) as unknown as PlanExtraFields;
  const w = (wf ?? {}) as unknown as PlanExtraFields;
  const countRaw = p.autoReworkCount ?? w.autoReworkCount;
  const maxRaw = p.maxAutoRework ?? w.maxAutoRework;
  const autoReworkCount = typeof countRaw === 'number' && Number.isFinite(countRaw) ? Math.max(0, Math.floor(countRaw)) : null;
  const maxAutoRework = typeof maxRaw === 'number' && Number.isFinite(maxRaw) && maxRaw > 0 ? Math.floor(maxRaw) : 3;
  const feedbackRaw = p.feedback ?? w.feedback;
  let feedback: string | null = null;
  if (typeof feedbackRaw === 'string') {
    feedback = feedbackRaw.trim() || null;
  } else if (feedbackRaw && typeof feedbackRaw === 'object') {
    const obj = feedbackRaw as { summary?: unknown; message?: unknown; reason?: unknown; text?: unknown };
    const candidate = obj.summary ?? obj.message ?? obj.reason ?? obj.text;
    if (typeof candidate === 'string' && candidate.trim()) feedback = candidate.trim();
  }
  const degraded = p.degraded === true || w.degraded === true;
  return { autoReworkCount, maxAutoRework, feedback, degraded };
}

/** 步骤最终会使用的模型来源：步骤覆盖 > Agent 绑定 > 全局默认。 */
export type EffectiveStepModelSource = '本步骤指定' | 'Agent 绑定' | '全局默认';

export interface EffectiveStepModel {
  /** 形如 `供应商名 / 模型 id`；无任何默认时为「跟随全局默认模型」。 */
  label: string;
  /** 该模型来自哪一级配置。 */
  source: EffectiveStepModelSource;
}

/** 全局默认模型引用（ProvidersResponse 的 defaultConfigId / defaultModel）。 */
export interface DefaultModelRef {
  configId: string;
  modelId: string;
}

/** 模型展示名：`供应商名（缺失时退回配置 id） / 模型 id`；任一项为空返回空串。 */
export function providerModelLabel(
  providers: ReadonlyArray<Pick<ProviderConfig, 'id' | 'name'>> | null | undefined,
  configId: string | null | undefined,
  modelId: string | null | undefined,
): string {
  if (!configId || !modelId) return '';
  const provider = (providers ?? []).find((p) => p.id === configId);
  return `${provider?.name ?? configId} / ${modelId}`;
}

/**
 * 解析步骤的生效模型（纯函数，只读推导）：
 * 1. 步骤指定：step.modelConfigId && step.modelId
 * 2. Agent 绑定：按 step.agentId 在 agents 中查找，要求 modelConfigId && modelId 都存在
 * 3. 全局默认：defaultModel；无默认时 label 为「跟随全局默认模型」、source 为「全局默认」
 */
export function resolveEffectiveStepModel(
  step: Pick<PlanStep, 'agentId' | 'modelConfigId' | 'modelId'>,
  agents: ReadonlyArray<Pick<Agent, 'id' | 'modelConfigId' | 'modelId'>> | null | undefined,
  providers: ReadonlyArray<Pick<ProviderConfig, 'id' | 'name'>> | null | undefined,
  defaultModel: DefaultModelRef | null | undefined,
): EffectiveStepModel {
  if (step.modelConfigId && step.modelId) {
    return {
      label: providerModelLabel(providers, step.modelConfigId, step.modelId),
      source: '本步骤指定',
    };
  }
  const agent = (agents ?? []).find((a) => a.id === step.agentId);
  if (agent?.modelConfigId && agent.modelId) {
    return {
      label: providerModelLabel(providers, agent.modelConfigId, agent.modelId),
      source: 'Agent 绑定',
    };
  }
  if (defaultModel?.configId && defaultModel.modelId) {
    return {
      label: providerModelLabel(providers, defaultModel.configId, defaultModel.modelId),
      source: '全局默认',
    };
  }
  return { label: '跟随全局默认模型', source: '全局默认' };
}
