/**
 * AI 自我迭代（Evolution）底座。
 *
 * 两件事，全部基于真实数据、可审计：
 *  1. 个人习惯档案（evolution_preferences）：手工规则 + 从真实返工/验收驳回/补充指令中确定性推导出的候选。
 *  2. 任务指标、趋势与洞察：由真实任务样本聚合，用于给用户提供基于证据的提示（不自动改动任何设置）。
 *
 * 说明：本模块只读写 SQLite 中的任务/评论/验收/用量数据与 evolution.* 设置项；
 * 所有变更都写入 evolution_events，形成可追溯的成长轨迹。
 * 历史遗留的 evolution_proposals / evolution_versions 表仅作只读迁移来源（见 getEvolutionPromptAdditions）。
 */
import { randomUUID } from 'crypto';
import type { StoredUsage, TaskEventBrief, WebStore } from './store';
import { BadRequestError, NotFoundError } from './types';
import { stripReviewGradesBlock } from './reviewCriteria';
import type {
  EvolutionEventRow,
  EvolutionInsight,
  EvolutionMetrics,
  EvolutionOverview,
  EvolutionPreference,
  EvolutionPreferenceCategory,
  EvolutionPreferenceEvidence,
  EvolutionPreferenceEvidenceSample,
  EvolutionPreferenceRow,
  EvolutionPreferenceSource,
  EvolutionPreferenceStatus,
  EvolutionTrendPoint,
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
/** 自我迭代补充的提示词（JSON 字符串数组）；历史版本快照中的 promptAdditions 迁移到此后只读这里。 */
export const EVOLUTION_SETTING_PROMPT_ADDITIONS = 'evolution.prompt_additions';

export const PROFILE_PROMPT_MAX_CHARS = 4000;
export const PROMPT_ADDITION_MAX_CHARS = 800;
export const PROMPT_ADDITIONS_MAX = 12;
/** 给出指标/洞察结论所需的最少已终结任务样本数。 */
export const MIN_SAMPLE_COUNT = 3;
/** 习惯信号统计窗口（天 / 任务数 / 扫描的最大任务数）。 */
export const SIGNAL_WINDOW_DAYS = 30;
export const SIGNAL_WINDOW_TASKS = 50;
export const SIGNAL_SAMPLE_SCAN = 120;

// ---------------------------------------------------------------------------
// 提示词补充（历史版本快照一次性迁移）
// ---------------------------------------------------------------------------

function normalizePromptAddition(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  if (!text) return null;
  if (text.length > PROMPT_ADDITION_MAX_CHARS) return null;
  return text;
}

function normalizePromptAdditions(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    const text = normalizePromptAddition(item);
    if (text && !out.includes(text)) out.push(text);
  }
  return out.slice(0, PROMPT_ADDITIONS_MAX);
}

/**
 * 当前生效的自我迭代提示词补充。
 * 旧数据里 promptAdditions 只存在于 evolution_versions 快照中：首次读取时（设置项缺失）
 * 从当前生效版本快照迁移并固化写入 evolution.prompt_additions，之后不再读版本表。
 */
export function getEvolutionPromptAdditions(store: WebStore): string[] {
  const raw = store.getSetting(EVOLUTION_SETTING_PROMPT_ADDITIONS);
  if (raw !== null && raw !== undefined) return normalizePromptAdditions(parseJson<unknown>(raw, []));
  let additions: string[] = [];
  const version = store.getCurrentEvolutionVersion();
  if (version) {
    const snapshot = parseJson<{ promptAdditions?: unknown } | null>(version.snapshot, null);
    additions = normalizePromptAdditions(snapshot?.promptAdditions);
  }
  store.setSetting(EVOLUTION_SETTING_PROMPT_ADDITIONS, JSON.stringify(additions));
  return additions;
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
    logEvolutionEvent(store, now, 'settings', next ? '开启自动学习：任务完成后自动从真实信号中推导习惯候选' : '关闭自动学习：不再自动推导，仅保留手动「重新分析」', { key: EVOLUTION_SETTING_AUTO_LEARN, from: prev, to: next });
  }
  return buildEvolutionOverview(store, { now });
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
  evidence: EvolutionPreferenceEvidence;
}

interface RawPattern {
  patternKey: string;
  title: string;
  instruction: string;
  category: Category;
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

export function isSignalWindow(sample: EvolutionTaskSample, now: number, days = SIGNAL_WINDOW_DAYS): boolean {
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
  const recent = samples.filter((s) => s.completedAt <= now && isSignalWindow(s, now));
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

function toPreference(row: EvolutionPreferenceRow): EvolutionPreference {
  const evidence = parseJson<EvolutionPreferenceEvidence>(row.evidence, { count: 0, summary: '' });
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
    appliedCount: finite(row.applied_count),
    lastAppliedAt: row.last_applied_at ?? null,
  };
}

function pct(value: number): string {
  return `${(value * 100).toFixed(1).replace(/\.0$/, '')}%`;
}

// ---------------------------------------------------------------------------
// 公开读接口：overview
// ---------------------------------------------------------------------------

export interface EvolutionOverviewOptions {
  now?: number;
  /** 写接口内部使用：避免 overview 递归触发自动学习。 */
  skipAutoLearn?: boolean;
}

function buildInsights(terminalDesc: EvolutionTaskSample[], now: number, windowTerminal: EvolutionTaskSample[]): EvolutionInsight[] {
  const insights: EvolutionInsight[] = [];
  const overall = computeEvolutionMetrics(terminalDesc.slice(0, 50));
  const windowMetrics = computeEvolutionMetrics(windowTerminal);
  if (overall.sampleCount < MIN_SAMPLE_COUNT) {
    insights.push({
      id: 'sample-low',
      level: 'info',
      title: '样本还不足',
      detail: `目前只有 ${overall.sampleCount} 个已终结任务，至少积累 ${MIN_SAMPLE_COUNT} 个后才能给出可靠的指标与习惯建议。`,
    });
  }
  if (overall.deliveredCount > 0 && overall.passRate !== null) {
    if (overall.passRate >= 0.7) {
      insights.push({ id: 'pass-good', level: 'good', title: '一次通过率良好', detail: `近 ${overall.sampleCount} 个已终结任务中，${overall.deliveredCount} 个交付任务的一次通过率为 ${pct(overall.passRate)}。` });
    } else if (overall.passRate < 0.5) {
      insights.push({ id: 'pass-low', level: 'warn', title: '返工偏多', detail: `近 ${overall.sampleCount} 个已终结任务的一次通过率为 ${pct(overall.passRate)}，平均返工 ${overall.avgReworks?.toFixed(2) ?? '—'} 次；可到「我的习惯」查看基于证据的建议。` });
    }
  }
  if (windowMetrics.failedCount > 0) {
    const counts = new Map<string, number>();
    for (const s of windowTerminal) if (s.outcome === 'failed') counts.set(s.failureKind ?? '其他/未知', (counts.get(s.failureKind ?? '其他/未知') ?? 0) + 1);
    const top = [...counts.entries()].sort((a, b) => b[1] - a[1])[0];
    if (top) {
      const kindLabel = FAILURE_PAUSE_LABELS[top[0]] ?? top[0];
      insights.push({ id: 'failure-mix', level: 'info', title: '失败原因分布', detail: `近 ${SIGNAL_WINDOW_DAYS} 天 ${windowMetrics.failedCount} 个失败任务中，最多的是「${kindLabel}」（${top[1]} 个）。` });
    }
  }
  // 最近 7 天 vs 前 7 天的走势
  const last7 = terminalDesc.filter((s) => s.completedAt >= now - 7 * DAY_MS);
  const prev7 = terminalDesc.filter((s) => s.completedAt >= now - 14 * DAY_MS && s.completedAt < now - 7 * DAY_MS);
  if (last7.length >= MIN_SAMPLE_COUNT && prev7.length >= MIN_SAMPLE_COUNT) {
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
 * 默认在首次/有新信号时自动执行一次习惯推导（evolution.auto_learn 默认 true）；skipAutoLearn 供写接口内部使用。
 */
export function buildEvolutionOverview(store: WebStore, opts: EvolutionOverviewOptions = {}): EvolutionOverview {
  const now = opts.now ?? Date.now();
  const autoLearn = isAutoLearnEnabled(store);
  // 先构建一次样本，自动学习复用其前缀（SIGNAL_SAMPLE_SCAN）；此前同一次请求会把样本构建两遍。
  // maybeAutoLearn 只写设置 / evolution_* 表，不改任务事实，因此样本不会因此过期。
  const samples = buildEvolutionTaskSamples(store, { maxTasks: 200 });
  if (!opts.skipAutoLearn && autoLearn) {
    maybeAutoLearn(store, now, { samples: samples.slice(0, SIGNAL_SAMPLE_SCAN) });
  }

  const terminalAsc = samples.filter((s) => s.outcome !== 'open').sort((a, b) => a.completedAt - b.completedAt);
  const overallMetrics = computeEvolutionMetrics(terminalAsc.slice(-SIGNAL_WINDOW_TASKS));

  const preferences = store.listEvolutionPreferences().map((row) => toPreference(row));

  const windowSamples = samples.filter((s) => s.completedAt <= now && isSignalWindow(s, now));
  const windowTerminal = windowSamples.filter((s) => s.outcome !== 'open');

  const insights = buildInsights(terminalAsc.slice().reverse(), now, windowTerminal);

  const lastLearnedRaw = store.getSetting(EVOLUTION_SETTING_LAST_LEARNED);
  const lastLearnedAt = lastLearnedRaw && Number.isFinite(Number(lastLearnedRaw)) ? Number(lastLearnedRaw) : null;

  return {
    generatedAt: now,
    preferences,
    metrics: {
      overall: overallMetrics,
      trend: buildTrend(samples, now, 14),
    },
    insights,
    learning: { autoLearn, lastLearnedAt },
    samples: {
      windowTasks: windowSamples.length,
      windowDays: SIGNAL_WINDOW_DAYS,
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
  const samples = buildEvolutionTaskSamples(store, { maxTasks: SIGNAL_SAMPLE_SCAN });
  const drafts = derivePreferenceCandidates(samples, now);
  const windowSamples = samples.filter((s) => s.completedAt <= now && isSignalWindow(s, now));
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
    : windowSamples.length < MIN_SAMPLE_COUNT
      ? `样本不足：近 ${SIGNAL_WINDOW_DAYS} 天只有 ${windowSamples.length} 个任务可分析，至少需要 ${MIN_SAMPLE_COUNT} 个。`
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
  const samples = opts.samples ?? buildEvolutionTaskSamples(store, { maxTasks: SIGNAL_SAMPLE_SCAN });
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

/** 新建习惯：手工新增（默认）直接 active；系统/学习写入可指定 candidate。 */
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
  return toPreference(row);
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
  return toPreference(updated);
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
  if (existing.status === 'active') return toPreference(existing);
  if (existing.status !== 'candidate') throw new BadRequestError('只有候选习惯可以采纳');
  store.updateEvolutionPreference(id, { status: 'active', accepted_at: existing.accepted_at ?? now, updated_at: now });
  logEvolutionEvent(store, now, 'preference_accepted', `采纳习惯「${existing.title}」`, { preferenceId: id, evidence: parseJson<unknown>(existing.evidence, {}) });
  return toPreference(store.getEvolutionPreference(id)!);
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
// 给 runner 注入的系统提示块
// ---------------------------------------------------------------------------

/**
 * 构造注入给 runner 系统提示的「个人习惯与自我迭代补充」块。
 * - 只包含 active 偏好，以及 evolution.prompt_additions 设置项里的提示词补充；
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

  const additions = getEvolutionPromptAdditions(store);
  if (additions.length > 0) {
    const lines = additions.map((text, i) => `${i + 1}. ${text}`);
    sections.push(`### 补充提示词\n${lines.join('\n')}`);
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
