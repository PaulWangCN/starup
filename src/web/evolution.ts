/**
 * AI 自我迭代（Evolution）底座。
 *
 * 三件事，全部基于真实数据、可逆、可审计：
 *  1. 个人习惯档案（evolution_preferences）：手工规则 + 从真实返工/验收驳回/补充指令中确定性推导出的候选。
 *  2. 证据驱动的调优提案（evolution_proposals）+ 版本化快照（evolution_versions）：只允许白名单设置、提示词补充与偏好激活。
 *  3. 试用评估：激活后新交付/失败任务相对应用前基线的指标对比；回归只给建议，默认不自动回滚。
 *
 * 说明：本模块只读写 SQLite 中的任务/评论/验收/用量数据与白名单设置；
 * 所有变更都写入 evolution_events，形成可追溯的成长轨迹。
 */
import { randomUUID } from 'crypto';
import type { StoredUsage, TaskEventBrief, WebStore } from './store';
import { BadRequestError, NotFoundError } from './types';
import { stripReviewGradesBlock } from './reviewCriteria';
import type {
  EvolutionEvaluation,
  EvolutionEvent,
  EvolutionEventRow,
  EvolutionInsight,
  EvolutionMetricDelta,
  EvolutionMetrics,
  EvolutionOverview,
  EvolutionPatch,
  EvolutionPreference,
  EvolutionPreferenceCategory,
  EvolutionPreferenceEvidence,
  EvolutionPreferenceEvidenceSample,
  EvolutionPreferenceRow,
  EvolutionPreferenceSource,
  EvolutionPreferenceStatus,
  EvolutionProposal,
  EvolutionProposalEvidence,
  EvolutionProposalKind,
  EvolutionProposalMode,
  EvolutionProposalRow,
  EvolutionProposalStatus,
  EvolutionSettingChange,
  EvolutionSnapshot,
  EvolutionTrendPoint,
  EvolutionTrialBaseline,
  EvolutionVersion,
  EvolutionVersionRow,
  EvolutionWhitelistSettingInfo,
  SessionRow,
  TaskArtifact,
  TaskEvent,
  TaskInstruction,
  TaskPlan,
  TaskReviewComment,
  TaskRun,
} from './types';

export const EVOLUTION_SETTING_AUTO_LEARN = 'evolution.auto_learn';
export const EVOLUTION_SETTING_LAST_LEARNED = 'evolution.last_learned_at';

export const PROFILE_PROMPT_MAX_CHARS = 4000;
export const PROMPT_ADDITION_MAX_CHARS = 800;
export const PROMPT_ADDITIONS_MAX = 12;
export const MIN_TRIAL_SAMPLES = 3;
export const PROPOSAL_WINDOW_DAYS = 30;
export const PROPOSAL_WINDOW_TASKS = 50;
export const PROPOSAL_SAMPLE_SCAN = 120;

/** 试用回归判定阈值（写死并随 API 暴露，避免黑盒）。 */
export const REGRESSION_THRESHOLDS = {
  passRateDrop: 0.15,
  failureRateRise: 0.15,
  avgReworksRise: 0.5,
  costRisePct: 0.4,
} as const;
/** 改善判定阈值。 */
export const IMPROVEMENT_THRESHOLDS = {
  passRateRise: 0.1,
  failureRateDrop: 0.1,
  avgReworksDrop: 0.3,
  costDropPct: 0.15,
} as const;

// ---------------------------------------------------------------------------
// 白名单设置
// ---------------------------------------------------------------------------

export type EvolutionSettingKey = 'autoCompact' | 'memoryAutoExtract' | 'plan_approval_default';

const SETTING_RULES: Record<EvolutionSettingKey, EvolutionWhitelistSettingInfo> = {
  autoCompact: {
    key: 'autoCompact',
    label: '自动上下文压缩',
    description: '上下文接近上限时自动摘要历史消息；由 runner/context 读取。关闭后长任务更容易触发上下文超限。',
    kind: 'boolean',
    values: ['0', '1'],
    valueLabels: { '0': '关闭', '1': '开启' },
    defaultValue: '1',
  },
  memoryAutoExtract: {
    key: 'memoryAutoExtract',
    label: '自动记忆提炼',
    description: '一轮对话/任务结束后自动把值得长期保留的事实写入记忆；由 runner 自动提炼流程读取。关闭后不会自动沉淀记忆。',
    kind: 'boolean',
    values: ['0', '1'],
    valueLabels: { '0': '关闭', '1': '开启' },
    defaultValue: '1',
  },
  plan_approval_default: {
    key: 'plan_approval_default',
    label: '计划确认策略',
    description: '由编排器读取：设为 auto 时交互式任务自动批准计划（默认行为）；always 时所有任务都先停下来等待你确认计划。',
    kind: 'enum',
    values: ['auto', 'always'],
    valueLabels: { auto: '自动批准计划（默认）', always: '总是等待确认计划' },
    defaultValue: 'auto',
  },
};

export function isEvolutionSettingKey(key: unknown): key is EvolutionSettingKey {
  return typeof key === 'string' && Object.prototype.hasOwnProperty.call(SETTING_RULES, key);
}

export function whitelistSettingInfos(): EvolutionWhitelistSettingInfo[] {
  return Object.values(SETTING_RULES).map((info) => ({
    ...info,
    values: info.values ? [...info.values] : undefined,
    valueLabels: info.valueLabels ? { ...info.valueLabels } : undefined,
  }));
}

/** 把任意输入规整为白名单设置允许的字符串值；非法返回 null。 */
export function normalizeSettingValue(key: string, raw: unknown): string | null {
  if (!isEvolutionSettingKey(key)) return null;
  const rule = SETTING_RULES[key];
  if (raw === null || raw === undefined) return null;
  if (rule.kind === 'boolean') {
    let s: string;
    if (typeof raw === 'boolean') s = raw ? '1' : '0';
    else if (typeof raw === 'number') s = raw === 1 ? '1' : raw === 0 ? '0' : String(raw);
    else if (typeof raw === 'string') s = raw.trim();
    else return null;
    return rule.values?.includes(s) ? s : null;
  }
  if (rule.kind === 'integer') {
    const n = typeof raw === 'number' ? raw : Number(String(raw).trim());
    if (!Number.isFinite(n) || !Number.isInteger(n)) return null;
    if (rule.min !== undefined && n < rule.min) return null;
    if (rule.max !== undefined && n > rule.max) return null;
    return String(n);
  }
  const s = typeof raw === 'string' ? raw.trim() : String(raw);
  return rule.values?.includes(s) ? s : null;
}

/** 某个白名单设置当前实际生效的值（显式设置非法/缺失时回退默认值）。 */
export function effectiveEvolutionSetting(store: WebStore, key: EvolutionSettingKey): string {
  const raw = store.getSetting(key);
  if (raw !== null && raw !== undefined) {
    const norm = normalizeSettingValue(key, raw);
    if (norm !== null) return norm;
  }
  return SETTING_RULES[key].defaultValue ?? '';
}

// ---------------------------------------------------------------------------
// Patch 校验 / 合并 / 描述
// ---------------------------------------------------------------------------

function normalizePromptAddition(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  if (!text) return null;
  if (text.length > PROMPT_ADDITION_MAX_CHARS) return null;
  return text;
}

function emptySnapshot(): EvolutionSnapshot {
  return { promptAdditions: [], settings: {}, preferenceIds: [], preferenceStates: {} };
}

function normalizeSnapshot(raw: unknown): EvolutionSnapshot {
  const snap = raw && typeof raw === 'object' ? (raw as Partial<EvolutionSnapshot>) : {};
  const settings: Record<string, string> = {};
  if (snap.settings && typeof snap.settings === 'object') {
    for (const [key, value] of Object.entries(snap.settings)) {
      const norm = normalizeSettingValue(key, value);
      if (norm !== null) settings[key] = norm;
    }
  }
  const additions = Array.isArray(snap.promptAdditions)
    ? snap.promptAdditions.map((x) => normalizePromptAddition(x)).filter((x): x is string => !!x)
    : [];
  const preferenceIds = Array.isArray(snap.preferenceIds)
    ? [...new Set(snap.preferenceIds.filter((x): x is string => typeof x === 'string' && x.length > 0))]
    : [];
  const preferenceStates: Record<string, EvolutionPreferenceStatus> = {};
  if (snap.preferenceStates && typeof snap.preferenceStates === 'object') {
    for (const [id, status] of Object.entries(snap.preferenceStates)) {
      if (status === 'active' || status === 'candidate' || status === 'archived') preferenceStates[id] = status;
    }
  }
  for (const id of Object.keys(preferenceStates)) {
    if (preferenceStates[id] === 'active' && !preferenceIds.includes(id)) preferenceIds.push(id);
  }
  for (const id of preferenceIds) if (!preferenceStates[id]) preferenceStates[id] = 'active';
  return {
    promptAdditions: [...new Set(additions)].slice(0, PROMPT_ADDITIONS_MAX),
    settings,
    preferenceIds,
    preferenceStates,
  };
}

function normalizePatchInput(raw: unknown): unknown {
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw);
    } catch {
      throw new BadRequestError('patch 不是合法的 JSON');
    }
  }
  return raw;
}

/**
 * 校验并规范化 patch。任何未知字段/未知设置键/越界值/非法偏好 id 都会抛出 BadRequestError。
 * 只允许：promptAdditions（≤12 条、每条 ≤800 字）、preferenceIds（已存在的偏好）、settings（白名单 3 个键）。
 */
export function normalizeEvolutionPatch(store: WebStore, rawInput: unknown): EvolutionPatch {
  const raw = normalizePatchInput(rawInput);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new BadRequestError('patch 必须是对象，且至少包含 promptAdditions / preferenceIds / settings 之一');
  }
  const keys = Object.keys(raw as Record<string, unknown>);
  const allowedKeys = new Set(['promptAdditions', 'preferenceIds', 'settings']);
  for (const k of keys) {
    if (!allowedKeys.has(k)) throw new BadRequestError(`patch 包含未知字段：${k}`);
  }
  if (keys.length === 0) throw new BadRequestError('patch 不能为空');

  const out: EvolutionPatch = {};

  if ('promptAdditions' in raw) {
    const list = (raw as { promptAdditions?: unknown }).promptAdditions;
    if (!Array.isArray(list)) throw new BadRequestError('promptAdditions 必须是字符串数组');
    if (list.length > PROMPT_ADDITIONS_MAX) throw new BadRequestError(`promptAdditions 最多 ${PROMPT_ADDITIONS_MAX} 条`);
    const additions: string[] = [];
    for (const item of list) {
      if (typeof item !== 'string') throw new BadRequestError('promptAdditions 的每一项都必须是字符串');
      const text = normalizePromptAddition(item);
      if (!text) throw new BadRequestError(`promptAdditions 为空或超过 ${PROMPT_ADDITION_MAX_CHARS} 字`);
      if (!additions.includes(text)) additions.push(text);
    }
    if (additions.length) out.promptAdditions = additions;
  }

  if ('preferenceIds' in raw) {
    const list = (raw as { preferenceIds?: unknown }).preferenceIds;
    if (!Array.isArray(list)) throw new BadRequestError('preferenceIds 必须是字符串数组');
    if (list.length > 20) throw new BadRequestError('preferenceIds 最多 20 条');
    const ids: string[] = [];
    for (const item of list) {
      if (typeof item !== 'string' || !item.trim()) throw new BadRequestError('preferenceIds 的每一项都必须是偏好 id');
      const pref = store.getEvolutionPreference(item);
      if (!pref) throw new BadRequestError(`调优提案引用了不存在的偏好：${item}`);
      if (!ids.includes(pref.id)) ids.push(pref.id);
    }
    if (ids.length) out.preferenceIds = ids;
  }

  if ('settings' in raw) {
    const list = (raw as { settings?: unknown }).settings;
    if (!Array.isArray(list)) throw new BadRequestError('settings 必须是 {key, value} 数组');
    const settings: EvolutionSettingChange[] = [];
    const seen = new Set<string>();
    for (const item of list) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) throw new BadRequestError('settings 的每一项都必须是 {key, value}');
      const { key, value, ...rest } = item as { key?: unknown; value?: unknown };
      if (Object.keys(rest).length > 0) throw new BadRequestError('settings 条目只允许 key 与 value 两个字段');
      if (typeof key !== 'string' || !isEvolutionSettingKey(key)) {
        throw new BadRequestError(`设置 ${String(key)} 不在调优白名单内（禁止修改密钥、Provider、沙箱、审计等安全设置）`);
      }
      if (seen.has(key)) throw new BadRequestError(`settings 中重复设置：${key}`);
      const norm = normalizeSettingValue(key, value);
      if (norm === null) throw new BadRequestError(`设置 ${key} 的值不合法：${String(value)}`);
      seen.add(key);
      settings.push({ key, value: norm });
    }
    if (settings.length) out.settings = settings;
  }

  if (!out.promptAdditions && !out.preferenceIds && !out.settings) throw new BadRequestError('patch 没有产生任何有效改动');
  return out;
}

function normalizePatchFromStored(store: WebStore, row: Pick<EvolutionProposalRow, 'patch'>): EvolutionPatch | null {
  try {
    return normalizeEvolutionPatch(store, row.patch);
  } catch {
    return null;
  }
}

function mergeSnapshot(store: WebStore, prev: EvolutionSnapshot, patch: EvolutionPatch): EvolutionSnapshot {
  const snapshot = normalizeSnapshot(prev);
  if (patch.promptAdditions?.length) {
    for (const text of patch.promptAdditions) {
      if (!snapshot.promptAdditions.includes(text)) snapshot.promptAdditions.push(text);
    }
    snapshot.promptAdditions = snapshot.promptAdditions.slice(-PROMPT_ADDITIONS_MAX);
  }
  if (patch.preferenceIds?.length) {
    for (const id of patch.preferenceIds) {
      if (!store.getEvolutionPreference(id)) continue;
      if (!snapshot.preferenceIds.includes(id)) snapshot.preferenceIds.push(id);
      snapshot.preferenceStates[id] = 'active';
    }
  }
  if (patch.settings?.length) {
    for (const { key, value } of patch.settings) snapshot.settings[key] = value;
  }
  return normalizeSnapshot(snapshot);
}

/** 生成人类可读的改动清单（用于界面「具体改动预览」）。 */
export function describeEvolutionPatch(store: WebStore, patch: EvolutionPatch): string[] {
  const lines: string[] = [];
  for (const text of patch.promptAdditions ?? []) {
    lines.push(`系统提示补充一段（${text.length} 字）：${text.length > 60 ? `${text.slice(0, 60)}…` : text}`);
  }
  for (const id of patch.preferenceIds ?? []) {
    const pref = store.getEvolutionPreference(id);
    lines.push(pref ? `启用习惯「${pref.title}」` : `启用习惯 ${id}`);
  }
  for (const change of patch.settings ?? []) {
    const rule = SETTING_RULES[change.key as EvolutionSettingKey];
    if (!rule) continue;
    const label = rule.valueLabels?.[change.value] ?? change.value;
    const current = effectiveEvolutionSetting(store, rule.key as EvolutionSettingKey);
    const curLabel = rule.valueLabels?.[current] ?? current;
    lines.push(`${rule.label}（${rule.key}）：${curLabel} → ${label}`);
  }
  return lines;
}

/** patch 是否已被当前生效状态满足（用于「不再重复提案」与「新版本落地后自动收尾旧提案」）。 */
export function isEvolutionPatchSatisfied(store: WebStore, patch: EvolutionPatch): boolean {
  for (const change of patch.settings ?? []) {
    if (!isEvolutionSettingKey(change.key)) return false;
    if (effectiveEvolutionSetting(store, change.key) !== change.value) return false;
  }
  for (const id of patch.preferenceIds ?? []) {
    const pref = store.getEvolutionPreference(id);
    if (!pref || pref.status !== 'active') return false;
  }
  if (patch.promptAdditions?.length) {
    const current = store.getCurrentEvolutionVersion();
    const snap = normalizeSnapshot(current ? JSON.parse(current.snapshot) : null);
    for (const text of patch.promptAdditions) {
      if (!snap.promptAdditions.includes(text)) return false;
    }
  }
  return true;
}

// ---------------------------------------------------------------------------
// 设置项便捷函数（供路由使用）
// ---------------------------------------------------------------------------

export function isAutoLearnEnabled(store: WebStore): boolean {
  return store.getSetting(EVOLUTION_SETTING_AUTO_LEARN) !== '0';
}

export function setAutoLearn(store: WebStore, enabled: boolean, opts: { now?: number } = {}): EvolutionOverview {
  const now = opts.now ?? Date.now();
  const prev = isAutoLearnEnabled(store);
  const next = !!enabled;
  if (prev !== next) {
    store.setSetting(EVOLUTION_SETTING_AUTO_LEARN, next ? '1' : '0');
    logEvolutionEvent(store, now, 'settings', next ? '开启自动学习：任务完成后自动从真实信号中推导习惯候选与调优提案' : '关闭自动学习：不再自动推导，仅保留手动「重新分析」', { key: EVOLUTION_SETTING_AUTO_LEARN, from: prev, to: next });
  }
  return buildEvolutionOverview(store, { now });
}

function setEvolutionSettingDirect(store: WebStore, key: EvolutionSettingKey, value: string): void {
  store.setSetting(key, value);
}

// ---------------------------------------------------------------------------
// 任务样本与指标
// ---------------------------------------------------------------------------

const FAILURE_PAUSE_KINDS = new Set(['plan_failed', 'step_failed', 'review_failed', 'review_error', 'runtime_error', 'budget']);
/** 样本构建实际消费的事件类型；其余事件只用于计算最后事件时间（SQL GROUP BY 聚合）。 */
const EVOLUTION_SAMPLE_EVENT_TYPES = ['rework_requested', 'accepted', 'review_submitted'];
const DAY_MS = 24 * 60 * 60 * 1000;

export interface EvolutionTaskSample {
  id: string;
  title: string;
  createdAt: number;
  startedAt: number;
  acceptedAt: number | null;
  completedAt: number;
  outcome: 'accepted' | 'failed' | 'open';
  reworkCount: number;
  costUsd: number;
  tokens: number;
  hasUsage: boolean;
  durationMin: number;
  compactions: number;
  isolation: boolean;
  planFailed: boolean;
  runFailureCount: number;
  instructionCount: number;
  reviewCommentCount: number;
  reworkTexts: Array<{ text: string; at: number }>;
  reviewFailureTexts: Array<{ text: string; at: number }>;
  commentTexts: Array<{ text: string; at: number }>;
  instructionTexts: Array<{ text: string; at: number }>;
  failureTexts: string[];
  failureKind: string | null;
}

function finite(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

type EvolutionTaskFacts = {
  /**
   * 只承载样本真正用到的事件子集：rework_requested / accepted / review_submitted（见 EVOLUTION_SAMPLE_EVENT_TYPES）。
   * 其余事件只参与 lastEventAt，由 facts.lastEventAt 直接给出，不再加载整表的全部事件行。
   */
  events: Array<TaskEvent | TaskEventBrief>;
  /** 该任务全部事件的最后 started_at（无事件为 0）；缺省时由 events 推得（仅非批量路径）。 */
  lastEventAt?: number;
  plan: TaskPlan | null;
  runs: TaskRun[];
  instructions: TaskInstruction[];
  comments: TaskReviewComment[];
  artifacts: TaskArtifact[];
  usage: StoredUsage[];
  compactions: Map<string, number>;
};

function buildTaskSample(store: WebStore, row: SessionRow, facts?: EvolutionTaskFacts): EvolutionTaskSample {
  const events = facts ? facts.events : store.listTaskEvents(row.id);
  const plan: TaskPlan | null = facts ? facts.plan : store.getTaskPlan(row.id) ?? null;
  const runs: TaskRun[] = facts ? facts.runs : store.listTaskRuns(row.id);
  const instructions = (facts ? facts.instructions : store.listInstructions(row.id)).filter((i) => i.status !== 'dismissed');
  const comments = facts ? facts.comments : store.listReviewComments(row.id);
  const artifacts = facts ? facts.artifacts : store.listTaskArtifacts(row.id);
  const usage: StoredUsage[] = facts ? facts.usage : store.listUsageByTask(row.id);

  const reworkEvents = events.filter((e) => e.type === 'rework_requested');
  const acceptedEvents = events.filter((e) => e.type === 'accepted');

  let acceptedAt: number | null = plan?.acceptedAt ?? null;
  if (acceptedAt === null && acceptedEvents.length > 0) {
    const lastAccepted = Math.max(...acceptedEvents.map((e) => finite(e.startedAt)));
    const lastRework = reworkEvents.length ? Math.max(...reworkEvents.map((e) => finite(e.startedAt))) : -Infinity;
    if ((plan?.reworkCount ?? 0) === 0 && lastAccepted > lastRework) acceptedAt = lastAccepted;
  }

  const planFailed = plan?.pauseKind === 'plan_failed' || runs.some((r) => r.kind === 'plan' && r.status === 'failed');
  const failurePause = !!plan?.pauseKind && FAILURE_PAUSE_KINDS.has(plan.pauseKind);

  let outcome: 'accepted' | 'failed' | 'open' = 'open';
  if (acceptedAt !== null) outcome = 'accepted';
  else if (plan && (plan.status === 'failed' || (plan.status === 'paused' && failurePause))) outcome = 'failed';
  else if (!plan && row.taskStatus === 'failed') outcome = 'failed';

  const finishedRuns = runs.length ? Math.max(...runs.map((r) => finite(r.finishedAt ?? r.startedAt))) : 0;
  const lastEventAt =
    facts && facts.lastEventAt !== undefined
      ? finite(facts.lastEventAt)
      : events.length
        ? Math.max(...events.map((e) => finite(e.startedAt)))
        : 0;
  let completedAt: number;
  if (outcome === 'accepted') completedAt = acceptedAt as number;
  else if (outcome === 'failed') completedAt = Math.max(finite(plan?.updatedAt), finishedRuns, row.updatedAt);
  else completedAt = Math.max(row.updatedAt, finite(plan?.updatedAt), lastEventAt);

  const startedAt = Math.min(
    ...runs.map((r) => finite(r.startedAt)),
    finite(plan?.createdAt) || Infinity,
    row.createdAt,
  );

  const reworkTexts = reworkEvents.map((e) => ({ text: [e.detail, e.title].filter(Boolean).join(' ').trim(), at: finite(e.startedAt) }));
  const reviewFailureTexts: Array<{ text: string; at: number }> = events
    .filter((e) => e.type === 'review_submitted' && e.status === 'failed')
    .map((e) => ({ text: [e.detail, e.title].filter(Boolean).join(' ').trim(), at: finite(e.startedAt) }));
  if (reviewFailureTexts.length === 0) {
    for (const a of artifacts) {
      if (a.type === 'review' && /未通过/.test(a.title)) reviewFailureTexts.push({ text: `${a.title} ${stripReviewGradesBlock(a.content)}`, at: finite(a.createdAt) });
    }
  }
  const commentTexts = comments.map((c) => ({ text: [c.body, c.filePath].filter(Boolean).join(' ').trim(), at: finite(c.createdAt) }));
  const instructionTexts = instructions.map((i) => ({ text: i.content, at: finite(i.createdAt) }));
  const failureTexts: string[] = [];
  if (plan?.error) failureTexts.push(plan.error);
  if (plan?.pauseReason) failureTexts.push(plan.pauseReason);
  for (const r of runs) if (r.error) failureTexts.push(r.error);
  const failureKind = plan?.pauseKind ?? (plan?.status === 'failed' ? 'plan_failed' : null);

  let costUsd = 0;
  let tokens = 0;
  for (const u of usage) {
    costUsd += finite(u.costUsd);
    tokens += finite(u.totalTokens);
  }

  let compactions: number;
  if (facts) {
    compactions = facts.compactions.get(row.id) ?? 0;
    const seenSessions = new Set<string>([row.id]);
    for (const r of runs) {
      if (r.sessionId && !seenSessions.has(r.sessionId)) {
        seenSessions.add(r.sessionId);
        compactions += facts.compactions.get(r.sessionId) ?? 0;
      }
    }
  } else {
    compactions = store.listCompactions(row.id, 500).length;
    const seenSessions = new Set<string>([row.id]);
    for (const r of runs) {
      if (r.sessionId && !seenSessions.has(r.sessionId)) {
        seenSessions.add(r.sessionId);
        compactions += store.listCompactions(r.sessionId, 500).length;
      }
    }
  }

  const started = Number.isFinite(startedAt) ? startedAt : row.createdAt;
  const durationMin = Math.max(0, (completedAt - started) / 60000);

  return {
    id: row.id,
    title: row.title || '未命名任务',
    createdAt: row.createdAt,
    startedAt: started,
    acceptedAt,
    completedAt,
    outcome,
    reworkCount: Math.max(plan?.reworkCount ?? 0, reworkEvents.length),
    costUsd,
    tokens,
    hasUsage: usage.length > 0,
    durationMin,
    compactions,
    isolation: row.isolation === true,
    planFailed,
    runFailureCount: runs.filter((r) => r.status === 'failed').length,
    instructionCount: instructions.length,
    reviewCommentCount: comments.length,
    reworkTexts,
    reviewFailureTexts,
    commentTexts,
    instructionTexts,
    failureTexts,
    failureKind,
  };
}

/** 读取最近的任务样本（默认最多 200 个），每个样本聚合验收、返工、评论、失败、用量。 */
export function buildEvolutionTaskSamples(store: WebStore, opts: { maxTasks?: number } = {}): EvolutionTaskSample[] {
  const maxTasks = Math.max(1, Math.min(500, opts.maxTasks ?? 200));
  const rows = store.listTaskSessionRows().slice(0, maxTasks);
  if (rows.length === 0) return [];
  // 批量读取全部样本任务的事实（每类一条 IN 查询），避免逐任务十余次查询的 N+1。
  const ids = rows.map((r) => r.id);
  // 样本只消费三类事件（返工、验收、评审提交）；其余事件仅贡献“最后事件时间”，由 SQL 聚合给出。
  // 避免在这里加载全部任务的全部事件行（16 列行构造 + payload JSON.parse 是演化总览冷路径的最大开销）。
  const eventsByTask = store.listTaskEventBriefsForTasks(ids, EVOLUTION_SAMPLE_EVENT_TYPES);
  const lastEventAtByTask = store.getTaskEventLastAtForTasks(ids);
  const plansById = new Map(store.listTaskPlans().map((p) => [p.taskId, p]));
  const runsByTask = store.listTaskRunsForTasks(ids);
  const instructionsByTask = store.listInstructionsForTasks(ids);
  const commentsByTask = store.listReviewCommentsForTasks(ids);
  const artifactsByTask = store.listTaskArtifactsForTasks(ids);
  const usageByTask = store.listUsageByTasks(ids);
  const sessionIds = new Set<string>(ids);
  for (const list of runsByTask.values()) {
    for (const r of list) if (r.sessionId) sessionIds.add(r.sessionId);
  }
  const compactions = store.countCompactionsBySessions([...sessionIds]);
  return rows.map((row) =>
    buildTaskSample(store, row, {
      events: eventsByTask.get(row.id) ?? [],
      lastEventAt: lastEventAtByTask.get(row.id) ?? 0,
      plan: plansById.get(row.id) ?? null,
      runs: runsByTask.get(row.id) ?? [],
      instructions: instructionsByTask.get(row.id) ?? [],
      comments: commentsByTask.get(row.id) ?? [],
      artifacts: artifactsByTask.get(row.id) ?? [],
      usage: usageByTask.get(row.id) ?? [],
      compactions,
    })
  );
}

export function emptyEvolutionMetrics(): EvolutionMetrics {
  return {
    sampleCount: 0,
    deliveredCount: 0,
    failedCount: 0,
    passRate: null,
    reworkRate: null,
    avgReworks: null,
    failureRate: null,
    avgCostPerDelivered: null,
    avgTokensPerDelivered: null,
    avgDurationMin: null,
    avgCompactionsPerDelivered: null,
  };
}

/** 由已终结任务样本计算指标（open 任务不计入）。 */
export function computeEvolutionMetrics(samples: EvolutionTaskSample[]): EvolutionMetrics {
  const terminal = samples.filter((s) => s.outcome !== 'open');
  const accepted = terminal.filter((s) => s.outcome === 'accepted');
  const failed = terminal.filter((s) => s.outcome === 'failed');
  const n = terminal.length;
  const delivered = accepted.length;
  if (n === 0) return emptyEvolutionMetrics();
  const withUsage = accepted.filter((s) => s.hasUsage);
  return {
    sampleCount: n,
    deliveredCount: delivered,
    failedCount: failed.length,
    passRate: delivered > 0 ? accepted.filter((s) => s.reworkCount === 0).length / delivered : null,
    reworkRate: delivered > 0 ? accepted.filter((s) => s.reworkCount > 0).length / delivered : null,
    avgReworks: delivered > 0 ? accepted.reduce((a, s) => a + s.reworkCount, 0) / delivered : null,
    failureRate: failed.length / n,
    avgCostPerDelivered: withUsage.length > 0 ? withUsage.reduce((a, s) => a + s.costUsd, 0) / withUsage.length : null,
    avgTokensPerDelivered: delivered > 0 ? accepted.reduce((a, s) => a + s.tokens, 0) / delivered : null,
    avgDurationMin: delivered > 0 ? accepted.reduce((a, s) => a + s.durationMin, 0) / delivered : null,
    avgCompactionsPerDelivered: delivered > 0 ? accepted.reduce((a, s) => a + s.compactions, 0) / delivered : null,
  };
}

function localDateKey(ts: number): string {
  const d = new Date(ts);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function buildTrend(samples: EvolutionTaskSample[], now: number, days = 14): EvolutionTrendPoint[] {
  const points: EvolutionTrendPoint[] = [];
  const byDay = new Map<string, EvolutionTaskSample[]>();
  for (const s of samples) {
    if (s.outcome === 'open') continue;
    const key = localDateKey(s.completedAt);
    const list = byDay.get(key) ?? [];
    list.push(s);
    byDay.set(key, list);
  }
  const today = new Date(now);
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(today.getFullYear(), today.getMonth(), today.getDate() - i);
    const key = localDateKey(d.getTime());
    const list = byDay.get(key) ?? [];
    const m = computeEvolutionMetrics(list);
    points.push({
      date: key,
      sampleCount: m.sampleCount,
      deliveredCount: m.deliveredCount,
      failedCount: m.failedCount,
      passRate: m.passRate,
      reworkRate: m.reworkRate,
      avgReworks: m.avgReworks,
      failureRate: m.failureRate,
      avgCostPerDelivered: m.avgCostPerDelivered,
      avgTokensPerDelivered: m.avgTokensPerDelivered,
    });
  }
  return points;
}

// ---------------------------------------------------------------------------
// 确定性习惯候选推导
// ---------------------------------------------------------------------------

type Category = EvolutionPreferenceCategory;

interface LearningDraft {
  patternKey: string;
  title: string;
  instruction: string;
  category: Category;
  proposalKind: EvolutionProposalKind;
  evidence: EvolutionPreferenceEvidence;
}

interface RawPattern {
  patternKey: string;
  title: string;
  instruction: string;
  category: Category;
  proposalKind: EvolutionProposalKind;
  summary: (hits: number, distinct: number, windowTasks: number) => string;
  minHits: number;
  minDistinct: number;
  /** 返回某任务命中的证据片段（空数组表示未命中）。 */
  extract: (s: EvolutionTaskSample) => Array<{ text: string; at: number; kind: string }>;
}

const VERIFY_NEG = /(没有|没|未|不|缺少|缺乏|无)\s*(实际)?\s*(运行|执行|跑)?\s*(任何)?\s*(测试|验证|校验)|(测试|验证|校验)[^。；;\n]{0,10}(没有|未|并未|不曾|不充分|缺失|缺少|不足)|缺少[^。；;\n]{0,8}(测试|验证|校验|证据)|no\s+(tests?|verification)|untested|without\s+(running\s+)?tests?|not\s+(been\s+)?(tested|verified)|did\s+not\s+(run|verify)/i;
const VERIFY_NEG_CMD = /(未|没有|没|尚未|忘记|忘了|漏|不|No|no|not|never|without|skipped)\s*(实际)?\s*(运行|执行|跑|run|ran|running)?\s*(了)?\s*(npm|pnpm|yarn|bun|pytest|vitest|jest|go|cargo|mvn|gradle|dotnet|make|tsc|mocha|playwright|cypress|测试|验证|校验)/;

function looksLikeVerificationFailure(text: string): boolean {
  if (!text) return false;
  if (VERIFY_NEG_CMD.test(text)) return true;
  if (VERIFY_NEG.test(text)) return true;
  // 有「测试失败/构建失败」类结果证据也算：说明交付前没有把验证跑通。
  return /(测试|构建|类型检查|编译)[^。；;\n]{0,8}失败|\btests?\s+(failed|failing)\b|build\s+failed|type\s*check\s+failed/i.test(text);
}

const SCOPE_RE = /(范围蔓延|扩大范围|扩大了范围|超出范围|超出需求|超范围|范围过大|改动过大|scope\s+creep|out\s+of\s+scope|beyond\s+(the\s+)?scope|额外(改动|修改|重构|新增)|无关(改动|修改|变更|重构)|不相关(改动|修改|变更)|顺手(改|重构|更新|删)|over[-\s]?engineer)/i;

const SELF_CHECK_RE = /(自查|自检|对照验收|逐条(核对|检查|确认|对照)|逐项(核对|检查|确认|对照)|核对验收|验收标准[^。；;\n]{0,12}(核对|检查|对照|遗漏|漏|未覆盖|不符合|没满足|未满足)|遗漏[^。；;\n]{0,8}验收|漏掉[^。；;\n]{0,8}(验收|需求|要求)|未满足[^。；;\n]{0,8}验收|验收(项|点|标准)[^。；;\n]{0,8}(未|没))/i;

const SECOND_PASS_RE = /(又|再次|仍然|还是|反复|多次|始终)[^。；;\n]{0,10}(未通过|不通过|失败|打回|退回|返工)|第[二三四五2-5]次(才)?(通过|验收)|再次(修改|返工|补救)|重新(修改|返工|提交)|返工[^。；;\n]{0,6}(后|才)|still\s+(failing|fails|not\s+passing|broken)|failed\s+again|second\s+(attempt|round|review)/i;

const RISK_RE = /(风险|回滚|备份|破坏性|不可逆|生产环境|线上环境|权限过大|安全|危险|删除)[^。；;\n]{0,12}(说明|确认|提示|警告)|(说明|确认|提示|警告|交代)[^。；;\n]{0,10}(风险|回滚方案|备份方案|影响范围)|risky|risk|rollback\s+plan|backup\s+first|before\s+(deleting|modifying|touching)\s+production/i;

const CONCISE_RE = /(太啰嗦|啰嗦|太长|冗长|精简|简洁|简明|篇幅|太长不看|重点不突出|不要展开|结论先行|too\s+(long|verbose)|wordy|concise|tl;?dr|shorter|verbosity)/i;

function compactText(text: string, max = 180): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, max);
}

interface PatternHitGroup {
  sample: EvolutionTaskSample;
  hits: Array<{ text: string; at: number; kind: string }>;
}

function collectPatternHits(samples: EvolutionTaskSample[], extract: RawPattern['extract']): PatternHitGroup[] {
  const groups: PatternHitGroup[] = [];
  for (const sample of samples) {
    const hits = extract(sample).filter((h) => h.text && h.text.trim());
    if (hits.length > 0) groups.push({ sample, hits });
  }
  return groups;
}

const RAW_PATTERNS: RawPattern[] = [
  {
    patternKey: 'verify_before_deliver',
    title: '交付前必须实际运行验证',
    instruction: '交付前必须实际运行与改动相关的构建、测试或可复现验证，并在回执中写明执行了什么、结果如何；未运行验证时须明确说明原因，禁止声称已验证。',
    category: 'verification',
    proposalKind: 'verification',
    minHits: 2,
    minDistinct: 2,
    summary: (hits, distinct, windowTasks) => `近 ${windowTasks} 个任务中有 ${distinct} 个任务（共 ${hits} 次）的验收反馈提到未运行测试/缺少验证或验证失败。`,
    extract: (s) => {
      const out: Array<{ text: string; at: number; kind: string }> = [];
      for (const item of s.reviewFailureTexts) if (looksLikeVerificationFailure(item.text)) out.push({ ...item, kind: 'acceptance_rejected' });
      for (const item of s.reworkTexts) if (looksLikeVerificationFailure(item.text)) out.push({ ...item, kind: 'rework' });
      for (const item of s.commentTexts) if (looksLikeVerificationFailure(item.text)) out.push({ ...item, kind: 'review_comment' });
      return out;
    },
  },
  {
    patternKey: 'minimal_delivery_scope',
    title: '先完成最小可交付范围',
    instruction: '严格围绕当前任务目标与验收标准改动；先完成最小可交付范围并验证通过，再考虑必要的收尾。不要顺手重构无关代码、扩大范围或引入额外改动。',
    category: 'workflow',
    proposalKind: 'workflow',
    minHits: 2,
    minDistinct: 2,
    summary: (hits, distinct, windowTasks) => `近 ${windowTasks} 个任务中有 ${distinct} 个任务（共 ${hits} 次）因范围蔓延、无关改动或过度扩展被要求返工。`,
    extract: (s) => {
      const out: Array<{ text: string; at: number; kind: string }> = [];
      for (const item of s.reworkTexts) if (SCOPE_RE.test(item.text)) out.push({ ...item, kind: 'rework' });
      for (const item of s.reviewFailureTexts) if (SCOPE_RE.test(item.text)) out.push({ ...item, kind: 'acceptance_rejected' });
      for (const item of s.commentTexts) if (SCOPE_RE.test(item.text)) out.push({ ...item, kind: 'review_comment' });
      for (const item of s.instructionTexts) if (SCOPE_RE.test(item.text)) out.push({ ...item, kind: 'instruction' });
      return out;
    },
  },
  {
    patternKey: 'self_check_acceptance',
    title: '交付前对照验收标准自查',
    instruction: '提交交付物前，逐条对照验收标准自查并把对照结果写入回执；发现遗漏先补齐再交付，避免同一问题在评审中反复出现。',
    category: 'verification',
    proposalKind: 'verification',
    minHits: 2,
    minDistinct: 2,
    summary: (hits, distinct, windowTasks) => `近 ${windowTasks} 个任务中有 ${distinct} 个任务（共 ${hits} 次）因验收标准遗漏被驳回，或在返工/二次评审后才明确要求逐条对照验收。`,
    extract: (s) => {
      const out: Array<{ text: string; at: number; kind: string }> = [];
      for (const item of s.reworkTexts) {
        if (SELF_CHECK_RE.test(item.text) || SECOND_PASS_RE.test(item.text)) out.push({ ...item, kind: 'rework' });
      }
      for (const item of s.reviewFailureTexts) {
        if (SELF_CHECK_RE.test(item.text) || SECOND_PASS_RE.test(item.text)) out.push({ ...item, kind: 'acceptance_rejected' });
      }
      for (const item of s.commentTexts) if (SELF_CHECK_RE.test(item.text) || SECOND_PASS_RE.test(item.text)) out.push({ ...item, kind: 'review_comment' });
      for (const item of s.instructionTexts) if (SELF_CHECK_RE.test(item.text)) out.push({ ...item, kind: 'instruction' });
      return out;
    },
  },
  {
    patternKey: 'state_risks_and_rollback',
    title: '涉及风险操作先说明并给出回滚方式',
    instruction: '改动涉及删除、覆盖、权限、生产环境或其他不可逆操作时，先说明影响范围、风险与回滚/备份方式，得到确认后再执行。',
    category: 'safety',
    proposalKind: 'verification',
    minHits: 2,
    minDistinct: 2,
    summary: (hits, distinct, windowTasks) => `近 ${windowTasks} 个任务中有 ${distinct} 个任务（共 ${hits} 次）在补充指令或评审意见中被要求说明风险、影响范围或回滚方式。`,
    extract: (s) => {
      const out: Array<{ text: string; at: number; kind: string }> = [];
      for (const item of s.instructionTexts) if (RISK_RE.test(item.text)) out.push({ ...item, kind: 'instruction' });
      for (const item of s.reworkTexts) if (RISK_RE.test(item.text)) out.push({ ...item, kind: 'rework' });
      for (const item of s.reviewFailureTexts) if (RISK_RE.test(item.text)) out.push({ ...item, kind: 'acceptance_rejected' });
      for (const item of s.commentTexts) if (RISK_RE.test(item.text)) out.push({ ...item, kind: 'review_comment' });
      return out;
    },
  },
  {
    patternKey: 'concise_report',
    title: '回执结论先行、保持精简',
    instruction: '回执与汇报先给结论，再列关键改动与验证结果；省略过程性复述与客套，不堆砌无关细节。',
    category: 'communication',
    proposalKind: 'profile_prompt',
    minHits: 2,
    minDistinct: 2,
    summary: (hits, distinct, windowTasks) => `近 ${windowTasks} 个任务中有 ${distinct} 个任务（共 ${hits} 次）被要求精简篇幅或调整汇报方式。`,
    extract: (s) => {
      const out: Array<{ text: string; at: number; kind: string }> = [];
      for (const item of s.instructionTexts) if (CONCISE_RE.test(item.text)) out.push({ ...item, kind: 'instruction' });
      for (const item of s.reworkTexts) if (CONCISE_RE.test(item.text)) out.push({ ...item, kind: 'rework' });
      for (const item of s.reviewFailureTexts) if (CONCISE_RE.test(item.text)) out.push({ ...item, kind: 'acceptance_rejected' });
      for (const item of s.commentTexts) if (CONCISE_RE.test(item.text)) out.push({ ...item, kind: 'review_comment' });
      return out;
    },
  },
];

export function isProposalSignalWindow(sample: EvolutionTaskSample, now: number, days = PROPOSAL_WINDOW_DAYS): boolean {
  return sample.completedAt >= now - days * DAY_MS;
}

function deriveDraftsFromHits(samples: EvolutionTaskSample[], windowTasks: number): LearningDraft[] {
  const drafts: LearningDraft[] = [];
  for (const pattern of RAW_PATTERNS) {
    const groups = collectPatternHits(samples, pattern.extract);
    const hits = groups.reduce((a, g) => a + g.hits.length, 0);
    const distinct = groups.length;
    if (hits < pattern.minHits || distinct < pattern.minDistinct || distinct < 2) continue;
    const sampleTasks: EvolutionPreferenceEvidenceSample[] = groups
      .flatMap((g) => g.hits.map((h) => ({ sample: g.sample, hit: h })))
      .sort((a, b) => b.hit.at - a.hit.at)
      .slice(0, 4)
      .map(({ sample, hit }) => ({ id: sample.id, title: sample.title, at: hit.at || null, quote: compactText(hit.text), kind: hit.kind }));
    drafts.push({
      patternKey: pattern.patternKey,
      title: pattern.title,
      instruction: pattern.instruction,
      category: pattern.category,
      proposalKind: pattern.proposalKind,
      evidence: {
        patternKey: pattern.patternKey,
        count: hits,
        distinctTasks: distinct,
        windowTasks,
        summary: pattern.summary(hits, distinct, windowTasks),
        sampleTasks,
      },
    });
  }
  return drafts.sort((a, b) => b.evidence.count - a.evidence.count);
}

/**
 * 从任务样本推导习惯候选（纯函数，不落库）。
 * 只有近 30 天内、命中次数与去重任务数都达到门槛（默认各 ≥2）的模式才会生成；证据不足不生成。
 */
export function derivePreferenceCandidates(samples: EvolutionTaskSample[], now: number = Date.now()): LearningDraft[] {
  const recent = samples.filter((s) => s.completedAt <= now && isProposalSignalWindow(s, now));
  return deriveDraftsFromHits(recent, recent.length);
}

// ---------------------------------------------------------------------------
// 事件与行转换
// ---------------------------------------------------------------------------

export function logEvolutionEvent(store: WebStore, now: number, type: string, summary: string, detail: Record<string, unknown> = {}): void {
  const row: EvolutionEventRow = {
    id: `evt_${randomUUID()}`,
    type,
    summary,
    detail: JSON.stringify(detail ?? {}),
    created_at: now,
  };
  store.insertEvolutionEvent(row);
}

function parseJson<T>(text: string | null | undefined, fallback: T): T {
  if (!text) return fallback;
  try {
    const value = JSON.parse(text);
    return value === null || value === undefined ? fallback : (value as T);
  } catch {
    return fallback;
  }
}

function toPreference(row: EvolutionPreferenceRow, versionsAsc?: EvolutionVersionRow[]): EvolutionPreference {
  const evidence = parseJson<EvolutionPreferenceEvidence>(row.evidence, { count: 0, summary: '' });
  let appliedCount = finite(row.applied_count);
  let lastAppliedAt = row.last_applied_at ?? null;
  if (versionsAsc) {
    for (const v of versionsAsc) {
      const snap = normalizeSnapshot(parseJson<unknown>(v.snapshot, null));
      if (snap.preferenceIds.includes(row.id)) {
        appliedCount += 1;
        if (lastAppliedAt === null || v.created_at > lastAppliedAt) lastAppliedAt = v.created_at;
      }
    }
  }
  return {
    id: row.id,
    title: row.title,
    instruction: row.instruction,
    category: row.category as Category,
    source: row.source as EvolutionPreferenceSource,
    status: row.status as EvolutionPreferenceStatus,
    evidence,
    patternKey: row.pattern_key,
    createdAt: finite(row.created_at),
    updatedAt: finite(row.updated_at),
    acceptedAt: row.accepted_at ?? null,
    appliedCount,
    lastAppliedAt,
  };
}

function toVersion(row: EvolutionVersionRow): EvolutionVersion {
  const baseline = parseJson<EvolutionTrialBaseline | null>(row.baseline, null);
  return {
    id: row.id,
    version: Number(row.version),
    note: row.note,
    kind: row.kind === 'rollback' ? 'rollback' : 'apply',
    proposalId: row.proposal_id,
    parentVersionId: row.parent_version_id,
    snapshot: normalizeSnapshot(parseJson<unknown>(row.snapshot, null)),
    status: row.status as EvolutionVersion['status'],
    trial: Number(row.trial) === 1,
    createdAt: finite(row.created_at),
    rolledBackAt: row.rolled_back_at ?? null,
    baseline: baseline && typeof baseline === 'object' ? baseline : null,
    prevSnapshot: row.prev_snapshot ? normalizeSnapshot(parseJson<unknown>(row.prev_snapshot, null)) : null,
    evaluation: null,
  };
}

function toEvent(row: EvolutionEventRow): EvolutionEvent {
  return {
    id: row.id,
    type: row.type,
    summary: row.summary,
    detail: parseJson<unknown>(row.detail, {}),
    createdAt: finite(row.created_at),
  };
}

function loadSnapshot(row: EvolutionVersionRow | null | undefined): EvolutionSnapshot {
  if (!row) return emptySnapshot();
  return normalizeSnapshot(parseJson<unknown>(row.snapshot, null));
}

// ---------------------------------------------------------------------------
// 版本评估
// ---------------------------------------------------------------------------

function pct(value: number): string {
  return `${(value * 100).toFixed(1).replace(/\.0$/, '')}%`;
}

function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}

/**
 * 评估某个版本的效果：比较「版本激活后（到 windowEnd 或现在）内终结的任务」相对版本记录的基线。
 * 试用样本 < MIN_TRIAL_SAMPLES 时一律 inconclusive；否则按回归/改善阈值给出结论。
 * 回归时 recommendation='rollback'（仅建议，自动回滚默认关闭）。
 */
export function evaluateEvolutionVersion(
  version: Pick<EvolutionVersion, 'id' | 'version' | 'createdAt' | 'rolledBackAt' | 'baseline'>,
  samples: EvolutionTaskSample[],
  opts: { now?: number; windowEnd?: number | null; active?: boolean } = {},
): EvolutionEvaluation | null {
  const baseline = version.baseline;
  if (!baseline || !baseline.metrics) return null;
  const now = opts.now ?? Date.now();
  const from = baseline.capturedAt ?? version.createdAt;
  const to = opts.windowEnd ?? (opts.active === false ? version.rolledBackAt ?? undefined : undefined);
  const trialSamples = samples.filter(
    (s) => s.outcome !== 'open' && s.completedAt >= from && (to === undefined ? s.completedAt <= now : s.completedAt <= to),
  );
  const trial = computeEvolutionMetrics(trialSamples);
  const base = baseline.metrics;
  const deltas: EvolutionMetricDelta = {
    passRate: null,
    avgReworks: null,
    failureRate: null,
    avgCostPerDelivered: null,
    avgTokensPerDelivered: null,
    avgDurationMin: null,
  };
  const deltaKeys: Array<keyof EvolutionMetricDelta> = ['passRate', 'avgReworks', 'failureRate', 'avgCostPerDelivered', 'avgTokensPerDelivered', 'avgDurationMin'];
  for (const key of deltaKeys) {
    const b = base[key];
    const t = trial[key];
    if (b === null || t === null || !Number.isFinite(b) || !Number.isFinite(t)) continue;
    deltas[key] = round4(t - b);
  }
  const reasons: string[] = [];
  const regressions: string[] = [];
  const improvements: string[] = [];
  const sampleSize = trialSamples.length;
  const baseEval: EvolutionEvaluation = {
    status: 'inconclusive',
    recommendation: 'observe',
    sampleSize,
    baselineSampleSize: base.sampleCount,
    minSamples: MIN_TRIAL_SAMPLES,
    windowFrom: from,
    windowTo: to === undefined ? now : to,
    trial,
    baseline: base,
    deltas,
    regressions,
    improvements,
    reasons,
  };
  if (sampleSize < MIN_TRIAL_SAMPLES) {
    reasons.push(`试用样本不足：${sampleSize}/${MIN_TRIAL_SAMPLES} 个已终结任务，暂无法判定效果。`);
    return baseEval;
  }

  // 回归判定
  if (base.passRate !== null && trial.passRate !== null && trial.passRate - base.passRate <= -REGRESSION_THRESHOLDS.passRateDrop) {
    regressions.push(`一次通过率下降 ${pct(base.passRate)} → ${pct(trial.passRate)}（阈值 −${Math.round(REGRESSION_THRESHOLDS.passRateDrop * 100)} 个百分点）`);
  }
  if (base.failureRate !== null && trial.failureRate !== null && trial.failureRate - base.failureRate >= REGRESSION_THRESHOLDS.failureRateRise) {
    regressions.push(`失败率上升 ${pct(base.failureRate)} → ${pct(trial.failureRate)}（阈值 +${Math.round(REGRESSION_THRESHOLDS.failureRateRise * 100)} 个百分点）`);
  }
  if (base.avgReworks !== null && trial.avgReworks !== null && trial.avgReworks - base.avgReworks >= REGRESSION_THRESHOLDS.avgReworksRise) {
    regressions.push(`平均返工次数上升 ${base.avgReworks.toFixed(2)} → ${trial.avgReworks.toFixed(2)}（阈值 +${REGRESSION_THRESHOLDS.avgReworksRise}）`);
  }
  if (base.avgCostPerDelivered !== null && trial.avgCostPerDelivered !== null && base.avgCostPerDelivered > 0) {
    const rise = (trial.avgCostPerDelivered - base.avgCostPerDelivered) / base.avgCostPerDelivered;
    if (rise >= REGRESSION_THRESHOLDS.costRisePct) {
      regressions.push(`每交付任务平均成本上升 ${pct(rise)}（阈值 +${Math.round(REGRESSION_THRESHOLDS.costRisePct * 100)}%）`);
    }
  }

  // 改善判定
  if (base.passRate !== null && trial.passRate !== null && trial.passRate - base.passRate >= IMPROVEMENT_THRESHOLDS.passRateRise) {
    improvements.push(`一次通过率提升 ${pct(base.passRate)} → ${pct(trial.passRate)}（阈值 +${Math.round(IMPROVEMENT_THRESHOLDS.passRateRise * 100)} 个百分点）`);
  }
  if (base.failureRate !== null && trial.failureRate !== null && base.failureRate - trial.failureRate >= IMPROVEMENT_THRESHOLDS.failureRateDrop) {
    improvements.push(`失败率下降 ${pct(base.failureRate)} → ${pct(trial.failureRate)}（阈值 −${Math.round(IMPROVEMENT_THRESHOLDS.failureRateDrop * 100)} 个百分点）`);
  }
  if (base.avgReworks !== null && trial.avgReworks !== null && base.avgReworks - trial.avgReworks >= IMPROVEMENT_THRESHOLDS.avgReworksDrop) {
    improvements.push(`平均返工次数下降 ${base.avgReworks.toFixed(2)} → ${trial.avgReworks.toFixed(2)}（阈值 −${IMPROVEMENT_THRESHOLDS.avgReworksDrop}）`);
  }
  if (base.avgCostPerDelivered !== null && trial.avgCostPerDelivered !== null && base.avgCostPerDelivered > 0) {
    const drop = (base.avgCostPerDelivered - trial.avgCostPerDelivered) / base.avgCostPerDelivered;
    if (drop >= IMPROVEMENT_THRESHOLDS.costDropPct) {
      improvements.push(`每交付任务平均成本下降 ${pct(drop)}（阈值 −${Math.round(IMPROVEMENT_THRESHOLDS.costDropPct * 100)}%）`);
    }
  }

  let status: EvolutionEvaluation['status'];
  if (regressions.length > 0) status = 'regressing';
  else if (improvements.length > 0) status = 'improving';
  else status = 'neutral';
  baseEval.status = status;
  baseEval.recommendation = status === 'regressing' ? 'rollback' : status === 'improving' ? 'keep' : 'observe';
  if (status === 'regressing') {
    reasons.push('试用版本出现显著回归，建议回滚到应用前的快照。');
  } else if (status === 'improving') {
    reasons.push('试用版本在至少一项核心指标上显著改善，建议保留继续观察。');
  } else {
    reasons.push('试用指标相对基线没有达到显著改善或回归阈值，建议继续观察。');
  }
  return baseEval;
}

// ---------------------------------------------------------------------------
// 公开读接口：overview
// ---------------------------------------------------------------------------

export interface EvolutionOverviewOptions {
  now?: number;
  /** 生成流程内部使用：避免 overview 递归触发自动学习。 */
  skipAutoLearn?: boolean;
}

function buildInsights(terminalDesc: EvolutionTaskSample[], now: number, windowTerminal: EvolutionTaskSample[]): EvolutionInsight[] {
  const insights: EvolutionInsight[] = [];
  const overall = computeEvolutionMetrics(terminalDesc.slice(0, 50));
  const windowMetrics = computeEvolutionMetrics(windowTerminal);
  if (overall.sampleCount < MIN_TRIAL_SAMPLES) {
    insights.push({
      id: 'sample-low',
      level: 'info',
      title: '样本还不足',
      detail: `目前只有 ${overall.sampleCount} 个已终结任务，至少积累 ${MIN_TRIAL_SAMPLES} 个后才能给出可靠的指标与调优建议。`,
    });
  }
  if (overall.deliveredCount > 0 && overall.passRate !== null) {
    if (overall.passRate >= 0.7) {
      insights.push({ id: 'pass-good', level: 'good', title: '一次通过率良好', detail: `近 ${overall.sampleCount} 个已终结任务中，${overall.deliveredCount} 个交付任务的一次通过率为 ${pct(overall.passRate)}。` });
    } else if (overall.passRate < 0.5) {
      insights.push({ id: 'pass-low', level: 'warn', title: '返工偏多', detail: `近 ${overall.sampleCount} 个已终结任务的一次通过率为 ${pct(overall.passRate)}，平均返工 ${overall.avgReworks?.toFixed(2) ?? '—'} 次；可到「自动调优」查看基于证据的建议。` });
    }
  }
  if (windowMetrics.failedCount > 0) {
    const counts = new Map<string, number>();
    for (const s of windowTerminal) if (s.outcome === 'failed') counts.set(s.failureKind ?? '其他/未知', (counts.get(s.failureKind ?? '其他/未知') ?? 0) + 1);
    const top = [...counts.entries()].sort((a, b) => b[1] - a[1])[0];
    if (top) {
      const kindLabel = FAILURE_PAUSE_LABELS[top[0]] ?? top[0];
      insights.push({ id: 'failure-mix', level: 'info', title: '失败原因分布', detail: `近 ${PROPOSAL_WINDOW_DAYS} 天 ${windowMetrics.failedCount} 个失败任务中，最多的是「${kindLabel}」（${top[1]} 个）。` });
    }
  }
  // 最近 7 天 vs 前 7 天的走势
  const last7 = terminalDesc.filter((s) => s.completedAt >= now - 7 * DAY_MS);
  const prev7 = terminalDesc.filter((s) => s.completedAt >= now - 14 * DAY_MS && s.completedAt < now - 7 * DAY_MS);
  if (last7.length >= MIN_TRIAL_SAMPLES && prev7.length >= MIN_TRIAL_SAMPLES) {
    const a = computeEvolutionMetrics(last7);
    const b = computeEvolutionMetrics(prev7);
    if (a.passRate !== null && b.passRate !== null) {
      const diff = a.passRate - b.passRate;
      if (Math.abs(diff) >= 0.1) {
        insights.push({
          id: 'trend-pass',
          level: diff > 0 ? 'good' : 'warn',
          title: diff > 0 ? '一次通过率在回升' : '一次通过率在下降',
          detail: `最近 7 天一次通过率 ${pct(a.passRate)}，前 7 天 ${pct(b.passRate)}（${diff > 0 ? '+' : ''}${Math.round(diff * 100)} 个百分点）。`,
        });
      }
    }
  }
  if (windowTerminal.some((s) => s.outcome === 'accepted' && s.reworkCount > 0 && s.reworkTexts.length === 0 && s.reviewFailureTexts.length === 0)) {
    insights.push({ id: 'missing-reason', level: 'info', title: '部分返工没有留下文字原因', detail: '返工原因只记录了次数、没有可分析的文本；在打回或验收时写清原因，能让习惯学习更准确。' });
  }
  return insights;
}

const FAILURE_PAUSE_LABELS: Record<string, string> = {
  plan_failed: '规划失败',
  step_failed: '步骤执行失败',
  review_failed: '验收未通过',
  review_error: '验收运行失败',
  runtime_error: '运行时错误',
  budget: '预算/额度耗尽',
  plan_review: '等待计划确认',
  review_error_budget: '预算耗尽',
};

/**
 * GET /api/evolution/overview 的数据源；也是各写接口的返回基础。
 * 默认在首次/有新信号时自动执行一次习惯推导（evolution.auto_learn 默认 true）；skipAutoLearn 供生成流程内部使用。
 */
export function buildEvolutionOverview(store: WebStore, opts: EvolutionOverviewOptions = {}): EvolutionOverview {
  const now = opts.now ?? Date.now();
  const autoLearn = isAutoLearnEnabled(store);
  // 先构建一次样本，自动学习复用其前缀（PROPOSAL_SAMPLE_SCAN）；此前同一次请求会把样本构建两遍。
  // maybeAutoLearn 只写设置 / evolution_* 表，不改任务事实，因此样本不会因此过期。
  const samples = buildEvolutionTaskSamples(store, { maxTasks: 200 });
  if (!opts.skipAutoLearn && autoLearn) {
    maybeAutoLearn(store, now, { samples: samples.slice(0, PROPOSAL_SAMPLE_SCAN) });
  }

  const terminalAsc = samples.filter((s) => s.outcome !== 'open').sort((a, b) => a.completedAt - b.completedAt);
  const overallMetrics = computeEvolutionMetrics(terminalAsc.slice(-PROPOSAL_WINDOW_TASKS));

  const prefRows = store.listEvolutionPreferences();
  const versionRows = store.listEvolutionVersions();
  const history = versionRows.map(toVersion);
  const currentRow = versionRows.find((v) => v.status === 'active' || v.status === 'trial') ?? null;
  const current = currentRow ? history.find((v) => v.id === currentRow.id) ?? null : null;
  const versionsAsc = [...versionRows].sort((a, b) => Number(a.version) - Number(b.version));
  const historyAsc = [...history].sort((a, b) => a.version - b.version);

  // 版本评估
  for (const version of history) {
    const vrow = versionRows.find((r) => r.id === version.id);
    let windowEnd: number | null = null;
    if (!current || version.id !== current.id) {
      if (vrow?.rolled_back_at) windowEnd = vrow.rolled_back_at;
      else {
        const next = historyAsc.find((x) => x.version > version.version);
        windowEnd = next ? next.createdAt : null;
      }
    }
    version.evaluation =
      version.baseline && (version.status === 'trial' || version.status === 'active' || version.status === 'rolled_back' || version.status === 'superseded')
        ? evaluateEvolutionVersion(version, samples, { now, windowEnd, active: !!current && version.id === current.id && windowEnd === null })
        : null;
  }
  const activeVersion = current;

  const preferences = prefRows.map((row) => toPreference(row, versionsAsc));

  const draftRows = store.listEvolutionProposals();
  const rowsByVersion = new Map(versionRows.map((v) => [v.id, v]));
  const proposals: EvolutionProposal[] = draftRows.map((row) => {
    const patch = normalizePatchFromStored(store, row) ?? {};
    const versionRow = row.version_id ? rowsByVersion.get(row.version_id) : undefined;
    const version = versionRow ? history.find((v) => v.id === versionRow.id) ?? null : null;
    const status = row.status as EvolutionProposalStatus;
    const evalForProposal =
      version?.evaluation && (status === 'trial' || status === 'active' || status === 'rolled_back' || status === 'superseded') ? version.evaluation : null;
    const recommendation: EvolutionProposal['recommendation'] =
      status === 'trial' && evalForProposal?.recommendation === 'rollback' ? 'rollback' : evalForProposal?.recommendation ?? null;
    return {
      id: row.id,
      kind: row.kind as EvolutionProposalKind,
      title: row.title,
      rationale: row.rationale,
      evidence: parseJson<EvolutionProposalEvidence>(row.evidence, { signals: [], sampleTasks: [] }),
      patch,
      patchSummary: describeEvolutionPatch(store, patch),
      status,
      mode: (row.mode as EvolutionProposalMode | null) ?? null,
      dedupeKey: row.dedupe_key,
      createdAt: finite(row.created_at),
      appliedAt: row.applied_at ?? null,
      rolledBackAt: row.rolled_back_at ?? null,
      versionId: row.version_id ?? null,
      versionNumber: version ? version.version : null,
      beforeMetrics: parseJson<EvolutionMetrics | null>(row.before_metrics, null),
      afterMetrics: evalForProposal ? evalForProposal.trial : null,
      evaluation: evalForProposal,
      recommendation,
    };
  });

  // 试用 / 基线指标
  const trialVersion = activeVersion && activeVersion.status === 'trial' && activeVersion.evaluation ? activeVersion : null;
  const baselineMetrics = trialVersion?.evaluation ? trialVersion.evaluation.baseline : activeVersion?.baseline?.metrics ?? null;

  const windowSamples = samples.filter((s) => s.completedAt <= now && isProposalSignalWindow(s, now));
  const windowTerminal = windowSamples.filter((s) => s.outcome !== 'open');

  const insights = buildInsights(terminalAsc.slice().reverse(), now, windowTerminal);

  const events = store.listEvolutionEvents(80).map(toEvent);
  const lastLearnedRaw = store.getSetting(EVOLUTION_SETTING_LAST_LEARNED);
  const lastLearnedAt = lastLearnedRaw && Number.isFinite(Number(lastLearnedRaw)) ? Number(lastLearnedRaw) : null;

  const settings: Record<string, string> = {};
  for (const key of Object.keys(SETTING_RULES) as EvolutionSettingKey[]) {
    settings[key] = effectiveEvolutionSetting(store, key);
  }

  return {
    generatedAt: now,
    version: { active: activeVersion, history },
    preferences,
    proposals,
    metrics: {
      overall: overallMetrics,
      baseline: baselineMetrics,
      trial: trialVersion?.evaluation ? trialVersion.evaluation.trial : null,
      trend: buildTrend(samples, now, 14),
    },
    insights,
    learning: { autoLearn, lastLearnedAt },
    events,
    whitelist: {
      settings: whitelistSettingInfos(),
      promptAdditionsMaxChars: PROMPT_ADDITION_MAX_CHARS,
      profilePromptMaxChars: PROFILE_PROMPT_MAX_CHARS,
      minTrialSamples: MIN_TRIAL_SAMPLES,
      regressionThresholds: { ...REGRESSION_THRESHOLDS },
      improvementThresholds: { ...IMPROVEMENT_THRESHOLDS },
    },
    settings,
    samples: {
      windowTasks: windowSamples.length,
      windowDays: PROPOSAL_WINDOW_DAYS,
      inProgress: samples.filter((s) => s.outcome === 'open').length,
      terminal: terminalAsc.length,
    },
  };
}

// ---------------------------------------------------------------------------
// 习惯推导：候选落库 + 自动学习
// ---------------------------------------------------------------------------

function insertLearnedPreference(store: WebStore, draft: LearningDraft, now: number): EvolutionPreferenceRow | null {
  if (store.getEvolutionPreferenceByPattern(draft.patternKey)) return null;
  const row: EvolutionPreferenceRow = {
    id: `pref_${randomUUID()}`,
    title: draft.title,
    instruction: draft.instruction,
    category: draft.category,
    source: 'learned',
    status: 'candidate',
    evidence: JSON.stringify(draft.evidence),
    pattern_key: draft.patternKey,
    created_at: now,
    updated_at: now,
    accepted_at: null,
    applied_count: 0,
    last_applied_at: null,
  };
  try {
    store.insertEvolutionPreference(row);
    return row;
  } catch {
    // 唯一索引冲突（并发学习）时视为已存在
    return null;
  }
}

export interface EvolutionLearnResult {
  created: EvolutionPreference[];
  windowTasks: number;
  autoLearn: boolean;
  message: string;
}

/** 手动或自动执行一次习惯推导：把达标的模式落为 candidate 偏好（同一 patternKey 永不重复生成）。 */
export function learnEvolutionPreferences(store: WebStore, opts: { now?: number; force?: boolean } = {}): EvolutionLearnResult {
  const now = opts.now ?? Date.now();
  const autoLearn = isAutoLearnEnabled(store);
  if (!autoLearn && !opts.force) {
    return { created: [], windowTasks: 0, autoLearn, message: '自动学习已关闭；未执行推导。' };
  }
  const samples = buildEvolutionTaskSamples(store, { maxTasks: PROPOSAL_SAMPLE_SCAN });
  const drafts = derivePreferenceCandidates(samples, now);
  const windowSamples = samples.filter((s) => s.completedAt <= now && isProposalSignalWindow(s, now));
  const created: EvolutionPreferenceRow[] = [];
  for (const draft of drafts) {
    const row = insertLearnedPreference(store, draft, now);
    if (row) created.push(row);
  }
  store.setSetting(EVOLUTION_SETTING_LAST_LEARNED, String(now));
  if (created.length > 0) {
    logEvolutionEvent(store, now, 'learning', `从 ${windowSamples.length} 个近期任务中学习到 ${created.length} 条习惯候选`, {
      created: created.map((r) => ({ id: r.id, patternKey: r.pattern_key, title: r.title, count: parseJson<EvolutionPreferenceEvidence>(r.evidence, { count: 0, summary: '' }).count })),
      windowTasks: windowSamples.length,
    });
  }
  const prefs = created.map((r) => toPreference(r));
  const message = created.length > 0
    ? `学习到 ${created.length} 条习惯候选，请在「我的习惯」中查看证据并采纳或忽略。`
    : windowSamples.length < MIN_TRIAL_SAMPLES
      ? `样本不足：近 ${PROPOSAL_WINDOW_DAYS} 天只有 ${windowSamples.length} 个任务可分析，至少需要 ${MIN_TRIAL_SAMPLES} 个。`
      : '暂未发现新的重复模式；已有候选不会重复生成。';
  return { created: prefs, windowTasks: windowSamples.length, autoLearn, message };
}

/** 自动学习：仅在 auto_learn 开启、有足够样本且距上次自动学习超过冷却时间时运行；任务完成后调用。 */
export function maybeAutoLearn(
  store: WebStore,
  now: number = Date.now(),
  opts: { minIntervalMs?: number; samples?: EvolutionTaskSample[] } = {}
): boolean {
  if (!isAutoLearnEnabled(store)) return false;
  const minInterval = opts.minIntervalMs ?? 2 * 60 * 1000;
  const lastRaw = store.getSetting(EVOLUTION_SETTING_LAST_LEARNED);
  const last = lastRaw ? Number(lastRaw) : NaN;
  if (Number.isFinite(last) && last <= now && now - last < minInterval) return false;
  // 自动学习只生成习惯候选；提案仍由用户点击「重新分析」或显式调用生成接口产生。
  const samples = opts.samples ?? buildEvolutionTaskSamples(store, { maxTasks: PROPOSAL_SAMPLE_SCAN });
  const drafts = derivePreferenceCandidates(samples, now);
  let created = 0;
  for (const draft of drafts) {
    if (insertLearnedPreference(store, draft, now)) created += 1;
  }
  store.setSetting(EVOLUTION_SETTING_LAST_LEARNED, String(now));
  if (created > 0) {
    logEvolutionEvent(store, now, 'learning', `自动学习：从近期任务中推导出 ${created} 条习惯候选`, { createdCount: created });
  }
  return created > 0;
}

// ---------------------------------------------------------------------------
// 生成调优提案
// ---------------------------------------------------------------------------

interface ProposalCandidate {
  kind: EvolutionProposalKind;
  dedupeKey: string;
  title: string;
  rationale: string;
  evidence: EvolutionProposalEvidence;
  patch: EvolutionPatch;
  score: number;
}

export interface EvolutionGenerateResult extends EvolutionOverview {
  createdPreferences: EvolutionPreference[];
  createdProposals: EvolutionProposal[];
  message: string;
}

const CONTEXT_OVERFLOW_RE = /(上下文|context)[^。；;\n]{0,12}(超限|超过|过长|溢出|上限|长度|超限|窗口|too long|limit)|too\s+many\s+tokens|prompt\s+(is\s+)?too\s+long|context\s+(length|window|limit)|maximum\s+context|token\s+limit/i;

/**
 * 生成习惯候选与调优提案（持久化、去重）。
 * - 只有真实聚合信号达到门槛才生成；样本不足或运行良好时返回空并说明原因。
 * - 同一 dedupeKey 只生成一次；提案 patch 必须能通过白名单校验，且不能已经被当前状态满足。
 */
export function generateEvolutionProposals(store: WebStore, opts: { now?: number; forceLearn?: boolean } = {}): EvolutionGenerateResult {
  const now = opts.now ?? Date.now();
  const samples = buildEvolutionTaskSamples(store, { maxTasks: PROPOSAL_SAMPLE_SCAN });
  const recent = samples.filter((s) => s.completedAt <= now && isProposalSignalWindow(s, now));
  const windowTerminal = recent.filter((s) => s.outcome !== 'open');
  const overallMetrics = computeEvolutionMetrics(windowTerminal);

  const drafts = derivePreferenceCandidates(samples, now);
  const createdPrefs: EvolutionPreferenceRow[] = [];
  const candidates: ProposalCandidate[] = [];

  for (const draft of drafts) {
    let pref = store.getEvolutionPreferenceByPattern(draft.patternKey);
    if (!pref) {
      const inserted = insertLearnedPreference(store, draft, now);
      if (inserted) {
        createdPrefs.push(inserted);
        pref = inserted;
      }
    }
    if (!pref || pref.status !== 'candidate') continue; // 已被采纳或忽略的模式不再提案
    const dedupeKey = `pref:${draft.patternKey}`;
    if (store.getEvolutionProposalByDedupe(dedupeKey)) continue;
    const evidence = draft.evidence;
    candidates.push({
      kind: draft.proposalKind,
      dedupeKey,
      title: `固化习惯：${draft.title}`,
      rationale: `${evidence.summary} 采纳后会启用这条习惯并写入后续任务的系统提示；可随时停用，或在「自动调优」中回滚。`,
      evidence: {
        signals: [
          { label: '命中次数', value: evidence.count, detail: `近 ${evidence.windowTasks ?? recent.length} 个任务窗口内命中` },
          { label: '涉及任务', value: evidence.distinctTasks ?? evidence.sampleTasks?.length ?? 0, detail: '去重后的任务数' },
        ],
        sampleTasks: evidence.sampleTasks ?? [],
        metrics: overallMetrics,
        patternKey: draft.patternKey,
        preferenceId: pref.id,
      },
      patch: { preferenceIds: [pref.id] },
      score: evidence.count,
    });
  }

  // ---- 白名单设置类提案（只有当前状态确实不同、且信号达标时才生成） ----

  // 1) 自动上下文压缩被关闭 + 近期出现上下文相关失败
  if (effectiveEvolutionSetting(store, 'autoCompact') === '0') {
    const hits = recent.filter((s) => s.outcome === 'failed' && s.failureTexts.some((t) => CONTEXT_OVERFLOW_RE.test(t)));
    if (hits.length >= 2) {
      const sampleTasks = hits.slice(0, 4).map((s) => ({
        id: s.id,
        title: s.title,
        at: s.completedAt,
        quote: compactText(s.failureTexts.find((t) => CONTEXT_OVERFLOW_RE.test(t)) ?? ''),
        kind: 'failure',
      }));
      candidates.push({
        kind: 'context',
        dedupeKey: 'setting:autoCompact:1',
        title: '启用自动上下文压缩',
        rationale: `近 ${PROPOSAL_WINDOW_DAYS} 天有 ${hits.length} 个任务因上下文超限或长度相关错误失败，而自动上下文压缩当前关闭。开启后上下文接近上限时会自动摘要历史消息，降低长任务反复失败的概率。`,
        evidence: {
          signals: [
            { label: '上下文相关失败', value: hits.length, detail: '失败原因包含上下文超限 / prompt too long / token limit 等关键词' },
            { label: '当前设置', value: 'autoCompact=0', detail: '自动上下文压缩已关闭' },
          ],
          sampleTasks,
          metrics: overallMetrics,
        },
        patch: { settings: [{ key: 'autoCompact', value: '1' }] },
        score: hits.length,
      });
    }
  }

  // 2) 自动记忆提炼被关闭 + 用户反复补充同类指令
  if (effectiveEvolutionSetting(store, 'memoryAutoExtract') === '0') {
    const groups = recent
      .map((s) => ({ s, items: s.instructionTexts }))
      .filter((g) => g.items.length > 0);
    const hits = groups.reduce((a, g) => a + g.items.length, 0);
    if (hits >= 4 && groups.length >= 2) {
      const sampleTasks = groups
        .flatMap((g) => g.items.map((item) => ({ s: g.s, item })))
        .sort((a, b) => b.item.at - a.item.at)
        .slice(0, 4)
        .map(({ s, item }) => ({ id: s.id, title: s.title, at: item.at || null, quote: compactText(item.text), kind: 'instruction' }));
      candidates.push({
        kind: 'context',
        dedupeKey: 'setting:memoryAutoExtract:1',
        title: '开启自动记忆提炼',
        rationale: `近 ${PROPOSAL_WINDOW_DAYS} 天有 ${groups.length} 个任务、总共 ${hits} 次人工补充指令，而自动记忆提炼当前关闭。开启后，值得长期保留的事实会在任务结束后自动沉淀，减少每次重新交代。若你更倾向手工维护记忆，可以忽略本建议。`,
        evidence: {
          signals: [
            { label: '人工补充指令', value: hits, detail: `分布在 ${groups.length} 个任务中` },
            { label: '当前设置', value: 'memoryAutoExtract=0', detail: '自动记忆提炼已关闭' },
          ],
          sampleTasks,
          metrics: overallMetrics,
        },
        patch: { settings: [{ key: 'memoryAutoExtract', value: '1' }] },
        score: hits * 0.5,
      });
    }
  }

  // 3) 反复在规划阶段失败 + 当前不是「总是等待确认计划」→ 让计划先经人工确认
  const planFailed = recent.filter((s) => s.outcome === 'failed' && s.planFailed);
  if (effectiveEvolutionSetting(store, 'plan_approval_default') !== 'always' && planFailed.length >= 2) {
    const sampleTasks = planFailed.slice(0, 4).map((s) => ({
      id: s.id,
      title: s.title,
      at: s.completedAt,
      quote: compactText(s.failureTexts[0] ?? '计划阶段失败'),
      kind: 'plan_failed',
    }));
    candidates.push({
      kind: 'autonomy',
      dedupeKey: 'setting:plan_approval_default:always',
      title: '计划先经你确认再执行',
      rationale: `近 ${PROPOSAL_WINDOW_DAYS} 天有 ${planFailed.length} 个任务在规划阶段失败（共 ${recent.length} 个任务）。把计划确认策略设为「总是等待确认」后，每个任务会先停下来让你确认或修改计划，减少带着错误计划直接执行造成的浪费；代价是每个任务多一次确认。`,
      evidence: {
        signals: [
          { label: '规划阶段失败', value: planFailed.length, detail: `占近 ${PROPOSAL_WINDOW_DAYS} 天任务的 ${windowTerminal.length ? Math.round((planFailed.length / windowTerminal.length) * 100) : 0}%` },
          { label: '当前设置', value: 'plan_approval_default=auto', detail: '交互式任务自动批准计划' },
        ],
        sampleTasks,
        metrics: overallMetrics,
      },
      patch: { settings: [{ key: 'plan_approval_default', value: 'always' }] },
      score: planFailed.length + 0.5,
    });
  }

  // ---- 过滤已被满足/已存在的提案，按分数取前 6 条 ----
  candidates.sort((a, b) => b.score - a.score);
  const createdProposals: EvolutionProposalRow[] = [];
  const MIN_SCORE: Record<string, number> = { 'setting:autoCompact:1': 2, 'setting:memoryAutoExtract:1': 2, 'setting:plan_approval_default:always': 2 };
  for (const cand of candidates) {
    if (createdProposals.length >= 6) break;
    if ((MIN_SCORE[cand.dedupeKey] ?? 2) > cand.score) continue;
    if (store.getEvolutionProposalByDedupe(cand.dedupeKey)) continue;
    try {
      const patch = normalizeEvolutionPatch(store, cand.patch);
      if (isEvolutionPatchSatisfied(store, patch)) continue;
      if (store.getEvolutionProposalByDedupe(cand.dedupeKey)) continue;
      const row: EvolutionProposalRow = {
        id: `prop_${randomUUID()}`,
        kind: cand.kind,
        title: cand.title,
        rationale: cand.rationale,
        evidence: JSON.stringify(cand.evidence),
        patch: JSON.stringify(patch),
        status: 'draft',
        mode: null,
        before_metrics: null,
        dedupe_key: cand.dedupeKey,
        created_at: now,
        applied_at: null,
        rolled_back_at: null,
        version_id: null,
      };
      store.insertEvolutionProposal(row);
      createdProposals.push(row);
      logEvolutionEvent(store, now, 'proposal_generated', `生成调优提案「${cand.title}」`, { proposalId: row.id, kind: cand.kind, dedupeKey: cand.dedupeKey, patchSummary: describeEvolutionPatch(store, patch) });
    } catch {
      // 并发生成触发唯一索引冲突或 patch 校验失败：跳过，不影响其他提案
    }
  }

  if (createdPrefs.length > 0) {
    store.setSetting(EVOLUTION_SETTING_LAST_LEARNED, String(now));
    logEvolutionEvent(store, now, 'learning', `从 ${recent.length} 个近期任务中学习到 ${createdPrefs.length} 条习惯候选`, {
      created: createdPrefs.map((r) => ({ id: r.id, patternKey: r.pattern_key, title: r.title })),
      windowTasks: recent.length,
    });
  }

  let message: string;
  if (createdProposals.length > 0) {
    message = `生成 ${createdProposals.length} 条调优提案${createdPrefs.length > 0 ? `、${createdPrefs.length} 条习惯候选` : ''}。`;
  } else if (createdPrefs.length > 0) {
    message = `学习到 ${createdPrefs.length} 条习惯候选；暂无新的调优提案。`;
  } else if (recent.length < MIN_TRIAL_SAMPLES) {
    message = `样本不足：近 ${PROPOSAL_WINDOW_DAYS} 天只有 ${recent.length} 个已记录任务（含进行中），至少需要 ${MIN_TRIAL_SAMPLES} 个可分析样本；未生成提案。`;
  } else {
    message = '运行良好，或相关建议已在列表中；未生成新的提案。';
  }

  const overview = buildEvolutionOverview(store, { now, skipAutoLearn: true });
  const proposalsById = new Map(overview.proposals.map((p) => [p.id, p]));
  const prefsById = new Map(overview.preferences.map((p) => [p.id, p]));
  return {
    ...overview,
    createdPreferences: createdPrefs.map((r) => prefsById.get(r.id) ?? toPreference(r)),
    createdProposals: createdProposals.map((r) => proposalsById.get(r.id)).filter((p): p is EvolutionProposal => !!p),
    message,
  };
}

// ---------------------------------------------------------------------------
// 习惯档案 CRUD
// ---------------------------------------------------------------------------

const VALID_CATEGORIES: Category[] = ['communication', 'code_style', 'workflow', 'verification', 'safety', 'general'];
const VALID_SOURCES: EvolutionPreferenceSource[] = ['user', 'learned', 'proposal'];
const VALID_STATUSES: EvolutionPreferenceStatus[] = ['active', 'candidate', 'archived'];
export const PREFERENCE_INSTRUCTION_MAX = 500;
export const PREFERENCE_TITLE_MAX = 80;

function normalizeTitle(raw: unknown): string {
  if (typeof raw !== 'string') throw new BadRequestError('标题必须是字符串');
  const title = raw.replace(/\s+/g, ' ').trim();
  if (!title) throw new BadRequestError('标题不能为空');
  if (title.length > PREFERENCE_TITLE_MAX) throw new BadRequestError(`标题不能超过 ${PREFERENCE_TITLE_MAX} 字`);
  return title;
}

function normalizeInstruction(raw: unknown): string {
  if (typeof raw !== 'string') throw new BadRequestError('规则内容必须是字符串');
  const text = raw.trim();
  if (!text) throw new BadRequestError('规则内容不能为空');
  if (text.length > PREFERENCE_INSTRUCTION_MAX) throw new BadRequestError(`规则内容不能超过 ${PREFERENCE_INSTRUCTION_MAX} 字（当前 ${text.length} 字）`);
  return text;
}

function normalizeCategory(raw: unknown): Category {
  if (typeof raw !== 'string' || !VALID_CATEGORIES.includes(raw as Category)) {
    throw new BadRequestError(`分类必须是 ${VALID_CATEGORIES.join(' / ')} 之一`);
  }
  return raw as Category;
}

export interface CreateEvolutionPreferenceInput {
  title: string;
  instruction: string;
  category?: EvolutionPreferenceCategory;
  source?: EvolutionPreferenceSource;
  evidence?: EvolutionPreferenceEvidence | string | null;
}

/** 新建习惯：手工新增（默认）直接 active；系统/提案写入可指定 candidate。 */
export function createEvolutionPreference(store: WebStore, input: CreateEvolutionPreferenceInput, opts: { now?: number } = {}): EvolutionPreference {
  const now = opts.now ?? Date.now();
  if (!input || typeof input !== 'object') throw new BadRequestError('请求体必须是 JSON 对象');
  const title = normalizeTitle(input.title);
  const instruction = normalizeInstruction(input.instruction);
  const category = input.category === undefined || input.category === null || (input.category as string) === '' ? 'general' : normalizeCategory(input.category);
  const source: EvolutionPreferenceSource = input.source && VALID_SOURCES.includes(input.source) ? input.source : 'user';
  const status: EvolutionPreferenceStatus = source === 'user' ? 'active' : 'candidate';
  const evidenceRaw = input.evidence === undefined || input.evidence === null ? { count: 0, summary: '' } : input.evidence;
  const evidence = typeof evidenceRaw === 'string' ? evidenceRaw : JSON.stringify(evidenceRaw);
  const row: EvolutionPreferenceRow = {
    id: `pref_${randomUUID()}`,
    title,
    instruction,
    category,
    source,
    status,
    evidence,
    pattern_key: null,
    created_at: now,
    updated_at: now,
    accepted_at: status === 'active' ? now : null,
    applied_count: 0,
    last_applied_at: null,
  };
  store.insertEvolutionPreference(row);
  logEvolutionEvent(store, now, 'preference_created', `新增习惯「${title}」`, { preferenceId: row.id, category, source, status });
  return toPreference(row, store.listEvolutionVersions().sort((a, b) => Number(a.version) - Number(b.version)));
}

export interface UpdateEvolutionPreferenceInput {
  title?: string;
  instruction?: string;
  category?: EvolutionPreferenceCategory;
  status?: EvolutionPreferenceStatus;
}

/** 用户可编辑标题/规则/分类，或手动启停（active/archived）；candidate 只能通过 accept 转为 active。 */
export function updateEvolutionPreference(store: WebStore, id: string, input: UpdateEvolutionPreferenceInput, opts: { now?: number } = {}): EvolutionPreference {
  const now = opts.now ?? Date.now();
  const existing = store.getEvolutionPreference(id);
  if (!existing) throw new NotFoundError('习惯不存在');
  if (!input || typeof input !== 'object') throw new BadRequestError('请求体必须是 JSON 对象');
  const patch: Parameters<WebStore['updateEvolutionPreference']>[1] = { updated_at: now };
  if (input.title !== undefined) patch.title = normalizeTitle(input.title);
  if (input.instruction !== undefined) patch.instruction = normalizeInstruction(input.instruction);
  if (input.category !== undefined) patch.category = normalizeCategory(input.category);
  if (input.status !== undefined) {
    if (!VALID_STATUSES.includes(input.status)) throw new BadRequestError('状态必须是 active / candidate / archived 之一');
    if (existing.status === 'candidate' && input.status === 'active') {
      throw new BadRequestError('候选习惯请使用「采纳」接口（POST /api/evolution/preferences/:id/accept）');
    }
    patch.status = input.status;
    if (input.status === 'active') patch.accepted_at = existing.accepted_at ?? now;
  }
  store.updateEvolutionPreference(id, patch);
  const updated = store.getEvolutionPreference(id)!;
  const changes: string[] = [];
  if (patch.title !== undefined && patch.title !== existing.title) changes.push('标题');
  if (patch.instruction !== undefined && patch.instruction !== existing.instruction) changes.push('规则');
  if (patch.category !== undefined && patch.category !== existing.category) changes.push('分类');
  if (patch.status !== undefined && patch.status !== existing.status) changes.push(`状态 ${existing.status} → ${patch.status}`);
  logEvolutionEvent(store, now, 'preference_updated', `更新习惯「${updated.title}」${changes.length ? `：${changes.join('、')}` : ''}`, { preferenceId: id, changes, previousStatus: existing.status, status: updated.status });
  return toPreference(updated, store.listEvolutionVersions().sort((a, b) => Number(a.version) - Number(b.version)));
}

export function deleteEvolutionPreference(store: WebStore, id: string, opts: { now?: number } = {}): { ok: true; id: string } {
  const now = opts.now ?? Date.now();
  const existing = store.getEvolutionPreference(id);
  if (!existing) throw new NotFoundError('习惯不存在');
  store.deleteEvolutionPreference(id);
  logEvolutionEvent(store, now, 'preference_deleted', `删除习惯「${existing.title}」`, { preferenceId: id, title: existing.title, status: existing.status });
  return { ok: true, id };
}

/** 采纳候选：candidate → active，并记录证据与来源。 */
export function acceptEvolutionPreference(store: WebStore, id: string, opts: { now?: number } = {}): EvolutionPreference {
  const now = opts.now ?? Date.now();
  const existing = store.getEvolutionPreference(id);
  if (!existing) throw new NotFoundError('习惯不存在');
  if (existing.status === 'active') return toPreference(existing, store.listEvolutionVersions().sort((a, b) => Number(a.version) - Number(b.version)));
  if (existing.status !== 'candidate') throw new BadRequestError('只有候选习惯可以采纳');
  store.updateEvolutionPreference(id, { status: 'active', accepted_at: existing.accepted_at ?? now, updated_at: now });
  logEvolutionEvent(store, now, 'preference_accepted', `采纳习惯「${existing.title}」`, { preferenceId: id, evidence: parseJson<unknown>(existing.evidence, {}) });
  return toPreference(store.getEvolutionPreference(id)!, store.listEvolutionVersions().sort((a, b) => Number(a.version) - Number(b.version)));
}

/** 忽略候选（归档）：candidate/active → archived。归档后同一模式不会再次生成候选。 */
export function dismissEvolutionPreference(store: WebStore, id: string, opts: { now?: number } = {}): EvolutionPreference {
  const now = opts.now ?? Date.now();
  const existing = store.getEvolutionPreference(id);
  if (!existing) throw new NotFoundError('习惯不存在');
  if (existing.source === 'user') throw new BadRequestError('手工新增的习惯请直接停用或删除');
  store.updateEvolutionPreference(id, { status: 'archived', updated_at: now });
  logEvolutionEvent(store, now, 'preference_dismissed', `忽略候选习惯「${existing.title}」`, { preferenceId: id });
  return toPreference(store.getEvolutionPreference(id)!);
}

// ---------------------------------------------------------------------------
// 应用 / 回滚
// ---------------------------------------------------------------------------

function currentTerminalSamples(store: WebStore, now: number): EvolutionTaskSample[] {
  return buildEvolutionTaskSamples(store, { maxTasks: 200 })
    .filter((s) => s.outcome !== 'open' && s.completedAt <= now)
    .sort((a, b) => a.completedAt - b.completedAt);
}

/** 当新版本落地后，把已经被当前状态满足的 draft 提案标为 superseded（不触碰用户已拒绝的提案）。 */
function supersedeSatisfiedDrafts(store: WebStore, snapshot: EvolutionSnapshot, now: number, exceptId?: string): void {
  for (const row of store.listEvolutionProposals()) {
    if (row.status !== 'draft' || row.id === exceptId) continue;
    const patch = normalizePatchFromStored(store, row);
    if (!patch) continue;
    let satisfied = true;
    for (const change of patch.settings ?? []) {
      if (!isEvolutionSettingKey(change.key) || snapshot.settings[change.key] !== change.value) {
        satisfied = false;
        break;
      }
    }
    if (satisfied) {
      for (const text of patch.promptAdditions ?? []) {
        if (!snapshot.promptAdditions.includes(text)) {
          satisfied = false;
          break;
        }
      }
    }
    if (satisfied) {
      for (const id of patch.preferenceIds ?? []) {
        if (snapshot.preferenceStates[id] !== 'active') {
          satisfied = false;
          break;
        }
      }
    }
    if (satisfied) {
      store.updateEvolutionProposal(row.id, { status: 'superseded' });
      logEvolutionEvent(store, now, 'proposal_superseded', `提案「${row.title}」已被当前生效版本覆盖，自动标记为已取代`, { proposalId: row.id });
    }
  }
}

function applyPreferenceStates(store: WebStore, states: Record<string, EvolutionPreferenceStatus>, now: number, extraActive: string[] = []): void {
  for (const [id, status] of Object.entries(states)) {
    const pref = store.getEvolutionPreference(id);
    if (!pref) continue;
    if (pref.status === status) continue;
    const patch: Parameters<WebStore['updateEvolutionPreference']>[1] = { status, updated_at: now };
    if (status === 'active') patch.accepted_at = pref.accepted_at ?? now;
    store.updateEvolutionPreference(id, patch);
  }
  for (const id of extraActive) {
    const pref = store.getEvolutionPreference(id);
    if (!pref) continue;
    if (pref.status === 'active') {
      store.updateEvolutionPreference(id, { accepted_at: pref.accepted_at ?? now, updated_at: pref.accepted_at ? pref.updated_at : now });
    } else {
      store.updateEvolutionPreference(id, { status: 'active', accepted_at: pref.accepted_at ?? now, updated_at: now });
    }
  }
}

function preferenceStatesOf(store: WebStore): Record<string, EvolutionPreferenceStatus> {
  const states: Record<string, EvolutionPreferenceStatus> = {};
  for (const row of store.listEvolutionPreferences()) states[row.id] = row.status as EvolutionPreferenceStatus;
  return states;
}

export interface ApplyEvolutionOptions {
  mode?: EvolutionProposalMode;
  now?: number;
}

/**
 * 应用一条 draft 提案：
 *  - 校验 patch 白名单，叠加到当前生效快照，生成递增的新版本并置为生效（active 或 trial）；
 *  - 记录试用基线（应用前最近 ≤20 个已终结任务的指标与 id）；
 *  - 相关偏好置 active；被覆盖的 draft 提案标记 superseded；全部写入成长轨迹。
 */
export function applyEvolutionProposal(store: WebStore, proposalId: string, opts: ApplyEvolutionOptions = {}): { proposal: EvolutionProposal; version: EvolutionVersion; overview: EvolutionOverview; message: string } {
  const now = opts.now ?? Date.now();
  const mode: EvolutionProposalMode = opts.mode ?? 'trial';
  if (mode !== 'trial' && mode !== 'active') throw new BadRequestError('mode 必须是 trial 或 active');
  const row = store.getEvolutionProposal(proposalId);
  if (!row) throw new NotFoundError('调优提案不存在');
  if (row.status !== 'draft') throw new BadRequestError(`只有待处理的提案可以应用（当前状态：${row.status}）`);
  const patch = normalizeEvolutionPatch(store, row.patch);

  const current = store.getCurrentEvolutionVersion() ?? null;
  const currentSnapshot = loadSnapshot(current);
  if (isEvolutionPatchSatisfied(store, patch)) throw new BadRequestError('该提案的改动已经生效，无需重复应用');
  const snapshot = mergeSnapshot(store, currentSnapshot, patch);

  const terminal = currentTerminalSamples(store, now);
  const baselineSamples = terminal.slice(-20);
  const prevPrefs = preferenceStatesOf(store);
  const patchPreferencePreviousStates: Record<string, EvolutionPreferenceStatus> = {};
  for (const id of patch.preferenceIds ?? []) {
    const pref = store.getEvolutionPreference(id);
    if (pref) patchPreferencePreviousStates[id] = prevPrefs[id] ?? (pref.status as EvolutionPreferenceStatus);
  }
  // 记录「应用前」所有偏好的状态，便于通过 prev_snapshot 精确回滚
  const prevSnapshot: EvolutionSnapshot = {
    promptAdditions: [...currentSnapshot.promptAdditions],
    settings: { ...currentSnapshot.settings },
    preferenceIds: [...currentSnapshot.preferenceIds],
    preferenceStates: prevPrefs,
  };
  const baseline: EvolutionTrialBaseline = {
    capturedAt: now,
    sampleIds: baselineSamples.map((s) => s.id),
    metrics: computeEvolutionMetrics(baselineSamples),
    patchPreferencePreviousStates,
  };

  const versions = store.listEvolutionVersions();
  const nextVersionNumber = versions.reduce((m, v) => Math.max(m, Number(v.version)), 0) + 1;
  const versionRow: EvolutionVersionRow = {
    id: `ver_${randomUUID()}`,
    version: nextVersionNumber,
    created_at: now,
    note: `${mode === 'trial' ? '试用' : '启用'}提案：${row.title}`,
    proposal_id: row.id,
    parent_version_id: current?.id ?? null,
    kind: 'apply',
    snapshot: JSON.stringify(snapshot),
    prev_snapshot: JSON.stringify(prevSnapshot),
    status: mode === 'trial' ? 'trial' : 'active',
    trial: mode === 'trial' ? 1 : 0,
    baseline: JSON.stringify(baseline),
    rolled_back_at: null,
  };

  // 1) 旧版本让位：任何仍是当前生效的版本都被取代
  for (const v of versions) {
    if (v.status === 'active' || v.status === 'trial') {
      store.updateEvolutionVersion(v.id, { status: 'superseded' });
    }
  }
  const prevActiveProposal = versions.find((v) => v.status === 'active' || v.status === 'trial')?.proposal_id ?? null;

  // 2) 写入新版本
  store.insertEvolutionVersion(versionRow);

  // 3) 应用白名单设置（校验已通过，只写白名单键）
  for (const change of patch.settings ?? []) {
    if (!isEvolutionSettingKey(change.key)) throw new BadRequestError(`设置 ${change.key} 不在白名单内`);
    const norm = normalizeSettingValue(change.key, change.value);
    if (norm === null) throw new BadRequestError(`设置 ${change.key} 的值不合法`);
    setEvolutionSettingDirect(store, change.key, norm);
  }

  // 4) 激活相关偏好（其他偏好保持现状；快照里记录全部状态）
  applyPreferenceStates(store, {}, now, patch.preferenceIds ?? []);

  // 5) 更新提案
  store.updateEvolutionProposal(row.id, {
    status: mode === 'trial' ? 'trial' : 'active',
    mode,
    before_metrics: JSON.stringify(baseline.metrics),
    applied_at: now,
    rolled_back_at: null,
    version_id: versionRow.id,
  });
  // 6) 上一个试用/启用中的提案让位为 superseded
  if (prevActiveProposal && prevActiveProposal !== row.id) {
    const prevProp = store.getEvolutionProposal(prevActiveProposal);
    if (prevProp && (prevProp.status === 'trial' || prevProp.status === 'active')) {
      store.updateEvolutionProposal(prevProp.id, { status: 'superseded' });
    }
  }
  supersedeSatisfiedDrafts(store, snapshot, now, row.id);

  const patchSummary = describeEvolutionPatch(store, patch);
  logEvolutionEvent(store, now, 'applied', `${mode === 'trial' ? '开始试用' : '直接启用'}提案「${row.title}」，创建 harness v${nextVersionNumber}${mode === 'trial' ? '（试用）' : ''}`, {
    proposalId: row.id,
    versionId: versionRow.id,
    version: nextVersionNumber,
    mode,
    patch,
    patchSummary,
    baseline: { sampleCount: baseline.metrics.sampleCount, sampleIds: baseline.sampleIds },
  });

  const overview = buildEvolutionOverview(store, { now, skipAutoLearn: true });
  const proposal = overview.proposals.find((p) => p.id === row.id)!;
  const version = overview.version.history.find((v) => v.id === versionRow.id)!;
  const message = `已${mode === 'trial' ? '开始试用' : '启用'}「${row.title}」，当前 harness v${nextVersionNumber}${mode === 'trial' ? '；试用效果会在后续任务完成后对比基线显示。' : '。'}`;
  return { proposal, version, overview, message };
}

/** 拒绝提案（draft → rejected）；已拒绝的不会被重复生成，除非用户之后用新的模式/改动再次触发。 */
export function rejectEvolutionProposal(store: WebStore, proposalId: string, opts: { now?: number; reason?: string } = {}): { proposal: EvolutionProposal; overview: EvolutionOverview; message: string } {
  const now = opts.now ?? Date.now();
  const row = store.getEvolutionProposal(proposalId);
  if (!row) throw new NotFoundError('调优提案不存在');
  if (row.status !== 'draft') throw new BadRequestError('只有待处理的提案可以忽略');
  store.updateEvolutionProposal(proposalId, { status: 'rejected' });
  logEvolutionEvent(store, now, 'proposal_rejected', `忽略调优提案「${row.title}」${opts.reason ? `：${opts.reason}` : ''}`, { proposalId, reason: opts.reason ?? '' });
  const overview = buildEvolutionOverview(store, { now, skipAutoLearn: true });
  return { proposal: overview.proposals.find((p) => p.id === proposalId)!, overview, message: `已忽略「${row.title}」。` };
}

/**
 * 回滚指定版本：把该版本「应用之前」的快照恢复为一个新的 active 版本（保留完整历史链），
 * 并同步恢复白名单设置、提示词补充与偏好状态。只允许回滚当前生效的版本。
 * versionRef 可以是版本 id，也可以是版本号（如 "3"）。
 */
export function rollbackEvolutionVersion(store: WebStore, versionRef: string, opts: { now?: number; reason?: string } = {}): { version: EvolutionVersion; rolledBackVersionId: string; overview: EvolutionOverview; message: string } {
  const now = opts.now ?? Date.now();
  const ref = String(versionRef ?? '').trim();
  if (!ref) throw new BadRequestError('缺少版本标识');
  let target: EvolutionVersionRow | undefined = store.getEvolutionVersion(ref) ?? undefined;
  if (!target && /^\d+$/.test(ref)) target = store.getEvolutionVersionByNumber(Number(ref)) ?? undefined;
  if (!target) throw new NotFoundError('版本不存在');
  if (target.status === 'rolled_back') throw new BadRequestError(`v${target.version} 已经回滚过了`);
  const current = store.getCurrentEvolutionVersion();
  if (!current || current.id !== target.id) throw new BadRequestError(`只能回滚当前生效的版本（当前为${current ? ` v${current.version}` : '空'}）`);

  const prevSnapshot = normalizeSnapshot(parseJson<unknown>(target.prev_snapshot, null));
  const currentSnapshot = loadSnapshot(target);
  const baseline = parseJson<EvolutionTrialBaseline | null>(target.baseline, null);

  const versions = store.listEvolutionVersions();
  const nextVersionNumber = versions.reduce((m, v) => Math.max(m, Number(v.version)), 0) + 1;
  const rollbackRow: EvolutionVersionRow = {
    id: `ver_${randomUUID()}`,
    version: nextVersionNumber,
    created_at: now,
    note: `回滚 v${target.version}${opts.reason ? `：${opts.reason}` : ''}`,
    proposal_id: null,
    parent_version_id: target.id,
    kind: 'rollback',
    snapshot: JSON.stringify(prevSnapshot),
    prev_snapshot: JSON.stringify(currentSnapshot),
    status: 'active',
    trial: 0,
    baseline: null,
    rolled_back_at: null,
  };

  // 1) 标记旧版本与提案
  store.updateEvolutionVersion(target.id, { status: 'rolled_back', rolled_back_at: now });
  if (target.proposal_id) {
    const prop = store.getEvolutionProposal(target.proposal_id);
    if (prop) {
      store.updateEvolutionProposal(prop.id, { status: 'rolled_back', rolled_back_at: now });
    }
  }
  // 2) 历史链追加新版本
  store.insertEvolutionVersion(rollbackRow);

  // 3) 恢复白名单设置：快照里出现过的键若与恢复目标不同 → 写回目标值或删除
  const keys = new Set([...Object.keys(currentSnapshot.settings), ...Object.keys(prevSnapshot.settings)]);
  for (const key of keys) {
    if (!isEvolutionSettingKey(key)) continue;
    const before = currentSnapshot.settings[key];
    const after = prevSnapshot.settings[key];
    if (before === after) continue;
    if (after === undefined) store.setSetting(key, null);
    else setEvolutionSettingDirect(store, key, after);
  }

  // 4) 恢复偏好状态：快照记录的全部偏好 + 被应用版本激活但当时尚不存在的偏好
  const prevStates: Record<string, EvolutionPreferenceStatus> = { ...prevSnapshot.preferenceStates };
  const previousOfPatched: Record<string, EvolutionPreferenceStatus> = baseline?.patchPreferencePreviousStates ?? {};
  for (const [id, status] of Object.entries(previousOfPatched)) {
    if (!(id in prevStates)) prevStates[id] = status;
  }
  applyPreferenceStates(store, prevStates, now);

  // 5) 新快照下已被满足的 draft 提案自动收尾
  supersedeSatisfiedDrafts(store, prevSnapshot, now);

  logEvolutionEvent(store, now, 'rollback', `回滚 v${target.version} → 恢复应用前快照为 harness v${nextVersionNumber}${opts.reason ? `：${opts.reason}` : ''}`, {
    rolledBackVersionId: target.id,
    rolledBackVersion: target.version,
    newVersionId: rollbackRow.id,
    newVersion: nextVersionNumber,
    proposalId: target.proposal_id,
    reason: opts.reason ?? '',
  });

  const overview = buildEvolutionOverview(store, { now, skipAutoLearn: true });
  const version = overview.version.history.find((v) => v.id === rollbackRow.id)!;
  return {
    version,
    rolledBackVersionId: target.id,
    overview,
    message: `已回滚 v${target.version}，恢复为应用前的配置，并记录为 harness v${nextVersionNumber}。`,
  };
}

/** 按提案回滚：定位该提案创建的版本并回滚；若其版本已被更新版本取代则给出明确错误。 */
export function rollbackEvolutionProposal(store: WebStore, proposalId: string, opts: { now?: number; reason?: string } = {}): { version: EvolutionVersion; rolledBackVersionId: string; overview: EvolutionOverview; message: string } {
  const now = opts.now ?? Date.now();
  const prop = store.getEvolutionProposal(proposalId);
  if (!prop) throw new NotFoundError('调优提案不存在');
  if (prop.status === 'rolled_back') throw new BadRequestError('该提案已经回滚过了');
  if (prop.status === 'superseded') {
    const versionRow = prop.version_id ? store.getEvolutionVersion(prop.version_id) : undefined;
    if (versionRow) throw new BadRequestError(`该提案的版本 v${versionRow.version} 已被更新的版本取代；如需撤销全部改动，请回滚当前生效版本`);
    throw new BadRequestError('该提案已被取代，无法回滚');
  }
  if (prop.status !== 'trial' && prop.status !== 'active') throw new BadRequestError('只有试用中或已启用的提案可以回滚');
  if (!prop.version_id) throw new BadRequestError('该提案没有关联的版本快照，无法回滚');
  return rollbackEvolutionVersion(store, prop.version_id, { now, reason: opts.reason ?? '按提案回滚' });
}

// ---------------------------------------------------------------------------
// 给 runner 注入的系统提示块
// ---------------------------------------------------------------------------

/**
 * 构造注入给 runner 系统提示的「个人习惯与调优补充」块。
 * - 只包含 active 偏好，以及当前生效版本快照中的 promptAdditions；
 * - 总量硬上限 PROFILE_PROMPT_MAX_CHARS（4000 字符），超限按顺序截断并标注；
 * - 没有任何内容时返回空字符串。
 * 约定：runner.ts 在系统提示末尾调用 buildProfilePromptBlock(store)。
 */
export function buildProfilePromptBlock(store: WebStore, opts: { maxChars?: number; now?: number } = {}): string {
  const maxChars = Math.max(200, Math.min(12000, opts.maxChars ?? PROFILE_PROMPT_MAX_CHARS));
  const header = '## 个人习惯与自我迭代补充（由 StarUp 依据真实反馈持续积累；与当前任务冲突时，以当前任务指令与安全规则为准）';
  const sections: string[] = [];

  const activePrefs = store.listEvolutionPreferences().filter((p) => p.status === 'active');
  if (activePrefs.length > 0) {
    const lines: string[] = [];
    const sourceLabel: Record<string, string> = { user: '你亲自设定', learned: '从历史反馈学习', proposal: '提案启用' };
    for (const p of activePrefs) {
      const cat = p.category || 'general';
      const src = sourceLabel[p.source] ?? p.source;
      lines.push(`- [${cat} | 来源：${src}] ${p.title}：${p.instruction}`);
    }
    sections.push(`### 我的习惯（请在每个任务中遵守）\n${lines.join('\n')}`);
  }

  const current = store.getCurrentEvolutionVersion();
  if (current) {
    const snap = loadSnapshot(current);
    const additions = snap.promptAdditions;
    if (additions.length > 0) {
      const lines = additions.map((text, i) => `${i + 1}. ${text}`);
      sections.push(`### 调优补充（harness v${current.version}${current.status === 'trial' ? '，试用中' : ''}）\n${lines.join('\n')}`);
    }
  }

  if (sections.length === 0) return '';
  const body = sections.join('\n\n');
  let block = `${header}\n\n${body}`;
  if (block.length > maxChars) {
    const notice = '\n…（个人习惯内容已达注入上限，其余条目已省略）';
    block = block.slice(0, Math.max(0, maxChars - notice.length)).replace(/\s+$/, '') + notice;
  }
  return block;
}
