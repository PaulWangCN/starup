/**
 * 计划阶段推导（只读、无副作用、不调用模型）：
 * 把 plan_revisions（历史快照）+ 当前 task_plans / plan_steps + task_runs + task_events
 * 拼成完整的「计划阶段」时间线。每次重规划都会归档旧计划并写入占位计划，
 * 这里保证任意时刻（规划中 / 规划失败 / 执行中 / 已验收）phases 都保留最新可用的步骤，
 * 重规划不会让工作流图归零。
 */
import type { WebStore } from './store';
import type {
  PlanPhase,
  PlanRevision,
  PlanRevisionStep,
  PlanStep,
  StepStatus,
  TaskEvent,
  TaskPlan,
  TaskRun,
} from './types';

export interface BuildPlanPhasesDeps {
  now?: () => number;
}

interface PhaseReason {
  reason: string;
  label: string;
}

const REASON_LABELS: Record<string, string> = {
  first: '首次规划',
  retry: '重试规划',
  rework: '手动返工',
  auto_rework: '自动返工',
  regenerate: '手动重写',
  edit: '计划调整',
  unknown: '计划调整',
};

function reasonLabel(reason: string): string {
  return REASON_LABELS[reason] ?? REASON_LABELS.unknown;
}

/** 摘要截断到 ~120 字，供阶段头部展示「为何重规划」。 */
function briefComment(text: string, max = 120): string {
  const t = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!t) return '';
  return t.length > max ? `${t.slice(0, max)}…` : t;
}

const VALID_STEP_STATUS: StepStatus[] = ['pending', 'running', 'completed', 'failed', 'blocked', 'skipped', 'cancelled'];

function normalizeStatus(raw: unknown): StepStatus | null {
  return typeof raw === 'string' && (VALID_STEP_STATUS as string[]).includes(raw) ? (raw as StepStatus) : null;
}

function finiteOrNull(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

/** 从归档修订的 comment/kind 判定触发原因。 */
function reasonFromRevision(rev: PlanRevision): PhaseReason {
  const comment = String(rev.comment ?? '').trim();
  if (rev.kind === 'edited') return { reason: 'edit', label: reasonLabel('edit') };
  if (rev.kind === 'feedback') {
    if (/^验收打回/.test(comment) || /打回/.test(comment) && !/自动/.test(comment)) return { reason: 'rework', label: reasonLabel('rework') };
    if (/自动返工|自动验收/.test(comment)) return { reason: 'auto_rework', label: reasonLabel('auto_rework') };
    if (/继续修改|要求重写|要求主控重写计划|手动重写/.test(comment)) return { reason: 'regenerate', label: reasonLabel('regenerate') };
    return { reason: 'rework', label: reasonLabel('rework') };
  }
  if (/自动返工/.test(comment)) return { reason: 'auto_rework', label: reasonLabel('auto_rework') };
  if (/累计.*打回|次打回|重新规划/.test(comment)) return { reason: 'rework', label: reasonLabel('rework') };
  if (/重写|继续修改/.test(comment)) return { reason: 'regenerate', label: reasonLabel('regenerate') };
  return { reason: 'first', label: reasonLabel('first') };
}

/** 把归档步骤快照补全为完整 PlanStep（旧数据缺少的字段按默认值与关联运行推断）。 */
function revisionStepToPlanStep(
  raw: PlanRevisionStep,
  index: number,
  taskId: string,
  phaseCreatedAt: number,
  phaseEndedAt: number | null,
  runs: TaskRun[]
): PlanStep {
  const seq = Number.isFinite(Number(raw?.seq)) && Number(raw.seq) > 0 ? Number(raw.seq) : index + 1;
  const id = String(raw?.id ?? `${taskId}:rev-step-${seq}`);
  const stepRuns = runs.filter((r) => r.stepId === id).sort((a, b) => a.startedAt - b.startedAt);
  const latestRun = stepRuns[stepRuns.length - 1];
  let status = normalizeStatus(raw?.status);
  if (!status) {
    if (latestRun) {
      status =
        latestRun.status === 'completed'
          ? 'completed'
          : latestRun.status === 'failed'
            ? 'failed'
            : latestRun.status === 'running'
              ? 'running'
              : 'pending';
    } else {
      status = 'pending';
    }
  }
  const attempts =
    typeof raw?.attempts === 'number' && Number.isFinite(raw.attempts) ? Math.max(0, raw.attempts) : stepRuns.length > 0 ? stepRuns.length : status === 'pending' ? 0 : 1;
  const startedAt = finiteOrNull(raw?.startedAt) ?? finiteOrNull(latestRun?.startedAt) ?? (status === 'pending' ? null : phaseCreatedAt);
  const finishedAt =
    finiteOrNull(raw?.finishedAt) ??
    finiteOrNull(latestRun?.finishedAt) ??
    (status === 'completed' || status === 'failed' || status === 'skipped' || status === 'cancelled' ? phaseEndedAt : null);
  const updatedAt = finiteOrNull(raw?.updatedAt) ?? finishedAt ?? startedAt ?? phaseEndedAt ?? phaseCreatedAt;
  return {
    id,
    taskId,
    seq,
    title: String(raw?.title ?? ''),
    description: String(raw?.description ?? ''),
    instruction: String(raw?.instruction ?? ''),
    agentId: String(raw?.agentId ?? ''),
    modelConfigId: raw?.modelConfigId ?? null,
    modelId: raw?.modelId ?? null,
    dependsOn: Array.isArray(raw?.dependsOn) ? raw.dependsOn.filter((d): d is string => typeof d === 'string') : [],
    acceptance: Array.isArray(raw?.acceptance) ? raw.acceptance.filter((a): a is string => typeof a === 'string') : [],
    status,
    attempts,
    output: null,
    error: raw?.error ?? latestRun?.error ?? null,
    sessionId: raw?.sessionId ?? latestRun?.sessionId ?? null,
    startedAt,
    finishedAt,
    updatedAt,
  };
}

interface RevisionGroup {
  version: number;
  revisions: PlanRevision[];
  /** 代表修订：优先 feedback > edited > submitted，用于 summary/comment/reason。 */
  representative: PlanRevision;
  /** 步骤最完整的修订（feedback 优先，其次 steps 数量多者）。 */
  stepsSource: PlanRevision;
  createdAt: number;
}

function buildRevisionGroups(revisions: PlanRevision[]): RevisionGroup[] {
  const sorted = [...revisions].sort((a, b) => {
    const ta = Number(a.createdAt) || 0;
    const tb = Number(b.createdAt) || 0;
    return ta - tb || (Number(a.version) || 0) - (Number(b.version) || 0);
  });
  const byVersion = new Map<number, PlanRevision[]>();
  for (const rev of sorted) {
    const version = Number(rev.version) || 1;
    const list = byVersion.get(version) ?? [];
    list.push(rev);
    byVersion.set(version, list);
  }
  const rank = (r: PlanRevision) => (r.kind === 'feedback' ? 3 : r.kind === 'edited' ? 2 : r.kind === 'approved' ? 0 : 1);
  const groups: RevisionGroup[] = [];
  for (const [version, revs] of byVersion.entries()) {
    const meaningful = revs.filter((r) => r.kind !== 'approved');
    const pool = meaningful.length > 0 ? meaningful : revs;
    const representative = [...pool].sort((a, b) => rank(b) - rank(a) || (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0))[0];
    const stepsSource = [...pool].sort((a, b) => {
      const byRank = rank(b) - rank(a);
      if (byRank !== 0) return byRank;
      return (Array.isArray(b.steps) ? b.steps.length : 0) - (Array.isArray(a.steps) ? a.steps.length : 0);
    })[0];
    const createdAt = Math.min(...revs.map((r) => Number(r.createdAt) || 0).filter((n) => Number.isFinite(n)));
    groups.push({ version, revisions: revs, representative, stepsSource, createdAt: Number.isFinite(createdAt) ? createdAt : 0 });
  }
  groups.sort((a, b) => a.version - b.version || a.createdAt - b.createdAt);
  return groups;
}

/** 从任务事件里找最近一次触发重规划的原因（rework_requested / plan_regenerated）。 */
function reasonFromEvents(events: TaskEvent[], afterTime: number): { reason: string; comment: string } | null {
  const relevant = events.filter((e) => {
    if (e.type !== 'rework_requested' && e.type !== 'plan_regenerated') return false;
    if (e.startedAt < afterTime) return false;
    return true;
  });
  const last = relevant[relevant.length - 1];
  if (!last) return null;
  const payload = (last.payload ?? {}) as Record<string, any>;
  const comment = briefComment(last.detail || last.title || '');
  if (last.type === 'plan_regenerated') {
    return { reason: 'regenerate', comment };
  }
  const auto = payload.auto === true || payload.autoRework === true || payload.source === 'auto' || /自动返工|自动验收/.test(last.title ?? '');
  if (auto) return { reason: 'auto_rework', comment };
  return { reason: 'rework', comment };
}

/**
 * 推导任务完整的计划阶段时间线（按版本升序）：
 * - 每个历史计划版本对应一个已结束的 phase（来自 plan_revisions 快照）；
 * - 当前 task_plans 对应最后一个 active phase（steps 为空时也保留：规划占位 / 规划失败暂停）；
 * - runs 按 stepId 归属到包含该步骤的阶段，计划运行按阶段时间区间归属。
 */
export function buildPlanPhases(store: WebStore, taskId: string, deps: BuildPlanPhasesDeps = {}): PlanPhase[] {
  const clock = deps.now ?? Date.now;
  let plan: TaskPlan | null = null;
  let currentSteps: PlanStep[] = [];
  let revisions: PlanRevision[] = [];
  let runs: TaskRun[] = [];
  let events: TaskEvent[] = [];
  try {
    plan = store.getTaskPlan(taskId);
    currentSteps = store.listPlanSteps(taskId);
    revisions = store.listPlanRevisions(taskId);
    runs = store.listTaskRuns(taskId);
    events = store.listTaskEvents(taskId);
  } catch {
    return [];
  }
  const planVersion = plan ? Number(plan.version) || 1 : 0;
  const groups = buildRevisionGroups(revisions);

  interface DraftPhase {
    version: number;
    kind: PlanPhase['kind'];
    reason: string;
    comment: string;
    summary: string;
    createdAt: number;
    endedAt: number | null;
    active: boolean;
    stepsSource: 'current' | PlanRevisionStep[] | 'empty';
    rawSteps?: PlanRevisionStep[];
    /** 供运行归属使用：该阶段「开始生效」的边界时刻（归档 feedback 早于下一份计划提交时以归档时刻为界）。 */
    feedbackAt?: number;
  }
  const drafts: DraftPhase[] = [];

  // 1) 历史阶段：与当前 plan 同版本的分组不作为历史阶段（当前阶段优先展示）。
  let firstHistory = true;
  for (const group of groups) {
    if (plan && group.version === planVersion) continue;
    if (plan && group.version > planVersion) continue;
    const rep = group.representative;
    const src = group.stepsSource;
    const steps = Array.isArray(src.steps) ? src.steps : [];
    const summary = String(rep.summary || src.summary || '').trim();
    // 空的归档快照（没有步骤也没有摘要）跳过，避免噪声阶段。
    if (steps.length === 0 && !summary) continue;
    const info = reasonFromRevision(rep);
    let reason = info.reason;
    let label = info.label;
    if (firstHistory && reason === 'first') {
      // 首个历史版本是首次规划。
      reason = 'first';
      label = reasonLabel('first');
    }
    drafts.push({
      version: group.version,
      kind: firstHistory ? 'initial' : 'replan',
      reason,
      comment: briefComment(rep.comment || src.comment || label),
      summary,
      createdAt: group.createdAt,
      endedAt: null,
      active: false,
      stepsSource: steps,
      rawSteps: steps,
      feedbackAt: group.revisions
        .filter((r) => r.kind === 'feedback' && Number.isFinite(Number(r.createdAt)))
        .reduce((m, r) => Math.max(m, Number(r.createdAt)), 0) || undefined,
    });
    firstHistory = false;
  }

  // 2) 当前阶段：task_plans（可能 steps 为空：规划占位 / 规划失败）。
  if (plan) {
    const reps = groups.find((g) => g.version === planVersion);
    const sameVersionSteps = currentSteps.length > 0 ? null : ranksSameVersionSteps(reps);
    let reason = 'first';
    let comment = '';
    if (reps) {
      const info = reasonFromRevision(reps.representative);
      if (info.reason !== 'first') {
        reason = info.reason;
      } else if (drafts.length > 0) {
        reason = 'retry';
      }
      comment = reps.representative.comment || '';
    }
    if (reason === 'first' || reason === 'retry') {
      // 当前占位阶段（重规划进行中）：归档后尚未提交新计划，从最近一次归档/事件判断原因。
      const lastHist = drafts.length > 0 ? drafts[drafts.length - 1] : null;
      if (lastHist) {
        if (lastHist.reason === 'rework' || lastHist.reason === 'auto_rework' || lastHist.reason === 'regenerate') {
          reason = lastHist.reason;
          if (!comment) comment = lastHist.comment;
        }
      }
      const lastRevisionTime = revisions.reduce((m, r) => Math.max(m, Number(r.createdAt) || 0), 0);
      const eventInfo = reasonFromEvents(events, lastRevisionTime);
      if (eventInfo) {
        // 归档之后出现的事件优先（例如验收打回、继续修改、自动返工）；同版本提交后的重规划事件已在前一步反映。
        reason = eventInfo.reason;
        if (!comment) comment = eventInfo.comment;
      }
      if (reason === 'first' && drafts.length > 0 && plan.autoReworkCount && plan.autoReworkCount > 0) {
        reason = 'auto_rework';
      }
      if (reason === 'first' && drafts.length > 0) reason = 'retry';
      if (!comment && draftLastComment(drafts)) comment = draftLastComment(drafts);
    }
    if (!comment) comment = briefComment(plan.feedback || '') || reasonLabel(reason);
    const hasSteps = currentSteps.length > 0;
    drafts.push({
      version: planVersion,
      kind: drafts.length === 0 ? 'initial' : 'replan',
      reason,
      comment: briefComment(comment),
      summary: String(plan.summary || ''),
      createdAt: Number(plan.createdAt) || clock(),
      endedAt: null,
      active: true,
      stepsSource: hasSteps ? 'current' : sameVersionSteps && sameVersionSteps.length > 0 ? sameVersionSteps : 'empty',
      rawSteps: hasSteps ? undefined : sameVersionSteps ?? [],
    });
  } else if (drafts.length > 0) {
    // 理论兜底：没有当前计划但有历史归档（例如手动清空）——保留最后一份可用快照作为活动阶段。
    const last = drafts[drafts.length - 1];
    last.active = true;
    last.endedAt = null;
  }

  // 3) 计算阶段时间边界（endedAt = 下一阶段 createdAt；末阶段 endedAt=null）。
  for (let i = 0; i < drafts.length; i++) {
    if (drafts[i].active) {
      drafts[i].endedAt = null;
      continue;
    }
    const next = drafts[i + 1];
    drafts[i].endedAt = next ? Math.max(drafts[i].createdAt, next.createdAt) : null;
  }

  // 4) 物化 steps 与 runs：步骤运行按 stepId 归属到包含该步骤的阶段；
  //    计划/评审等无 stepId 的运行按 startedAt 落入「开始时刻已存在的最近阶段」，
  //    早于首个阶段时间（首个规划 run 通常早于其提交修订的 createdAt）归入第一个阶段。
  let prevCreatedAt = 0;
  const built: PlanPhase[] = drafts.map((d) => {
    const createdAt = Math.max(d.createdAt, prevCreatedAt);
    prevCreatedAt = createdAt;
    const endedAt = d.endedAt;
    let steps: PlanStep[];
    if (d.stepsSource === 'current') {
      steps = currentSteps.map((s) => ({ ...s, dependsOn: [...(s.dependsOn ?? [])], acceptance: [...(s.acceptance ?? [])] }));
    } else if (Array.isArray(d.stepsSource)) {
      steps = d.stepsSource.map((raw, idx) => revisionStepToPlanStep(raw, idx, taskId, createdAt, endedAt, runs));
    } else {
      steps = [];
    }
    return {
      version: d.version,
      kind: d.kind,
      reason: d.reason,
      reasonLabel: reasonLabel(d.reason),
      comment: d.comment,
      summary: d.summary,
      createdAt,
      endedAt,
      active: d.active,
      steps,
      runs: [] as TaskRun[],
    };
  });
  if (built.length > 0) {
    for (let i = 0; i < built.length - 1; i++) built[i].endedAt = built[i + 1].createdAt;
    if (built[built.length - 1].active) built[built.length - 1].endedAt = null;
    // 运行归属边界：后续阶段从「上一阶段归档/本阶段占位创建」的时刻开始接管计划/评审运行。
    const startAt: number[] = [];
    for (let i = 0; i < built.length; i++) {
      let st: number;
      if (i === 0) st = -Infinity;
      else if (drafts[i].active) st = built[i].createdAt;
      else st = Math.min(built[i].createdAt, drafts[i - 1]?.feedbackAt ?? Infinity);
      if (i > 0) st = Math.max(st, startAt[i - 1]);
      startAt.push(st);
    }
    const phaseByStep = new Map<string, number>();
    built.forEach((p, idx) => {
      for (const s of p.steps) if (!phaseByStep.has(s.id)) phaseByStep.set(s.id, idx);
    });
    const leftovers: TaskRun[] = [];
    for (const r of runs) {
      const idx = r.stepId ? phaseByStep.get(r.stepId) : undefined;
      if (idx !== undefined) {
        built[idx].runs.push(r);
      } else {
        leftovers.push(r);
      }
    }
    leftovers.sort((a, b) => (Number(a.startedAt) || 0) - (Number(b.startedAt) || 0));
    for (const r of leftovers) {
      const started = Number(r.startedAt) || 0;
      let idx = 0;
      for (let i = 0; i < built.length; i++) {
        if (started >= startAt[i]) idx = i;
        else break;
      }
      built[idx].runs.push(r);
    }
  }
  for (const p of built) p.runs.sort((a, b) => (Number(a.startedAt) || 0) - (Number(b.startedAt) || 0));
  return built;
}

function ranksSameVersionSteps(group: RevisionGroup | undefined): PlanRevisionStep[] | null {
  if (!group) return null;
  const withSteps = group.revisions
    .filter((r) => Array.isArray(r.steps) && r.steps.length > 0)
    .sort((a, b) => {
      const rank = (r: PlanRevision) => (r.kind === 'feedback' ? 3 : r.kind === 'edited' ? 2 : 1);
      return rank(b) - rank(a) || (Array.isArray(b.steps) ? b.steps.length : 0) - (Array.isArray(a.steps) ? a.steps.length : 0);
    });
  return withSteps.length > 0 ? withSteps[0].steps : null;
}

function draftLastComment(drafts: Array<{ comment: string }>): string {
  for (let i = drafts.length - 1; i >= 0; i--) {
    if (drafts[i].comment) return drafts[i].comment;
  }
  return '';
}
