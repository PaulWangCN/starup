/**
 * 任务级可观测性 v1：从既有持久事实推导「任务 Trace + 失败归因 + 可靠性聚合」。
 *
 * 设计约束：
 * - 只读：不新增表/列，不改写任何原始数据；
 * - 纯推导：所有结论都能回溯到 task_runs / task_events / usage / run_waits /
 *   approvals / delivery_receipts / task_plan 的既有字段；
 * - 历史信号与最终归因分离：failures 记录发生过的失败（含已恢复的），
 *   failureKind / failureSummary 只描述「此刻还未解决的失败根因」。
 */
import { WebStore, type StoredUsage } from './store';
import {
  NotFoundError,
  type ApprovalRequest,
  type DeliveryReceipt,
  type RateLimitWaitRow,
  type ReliabilityOverview,
  type ReliabilityTaskRow,
  type ReliabilityTotals,
  type SessionRow,
  type TaskEvent,
  type TaskPlan,
  type TaskRun,
  type TaskTrace,
  type TraceFailure,
  type TraceFailureBucket,
  type TraceFailureKind,
  type TraceOutcome,
  type TracePlanSummary,
  type TraceReceiptSummary,
  type TraceSpan,
  type TraceSpanKind,
  type TraceSpanStatus,
  type TraceStats,
} from './types';

export const MAX_TRACE_SPANS = 400;
export const MAX_TRACE_FAILURES = 50;

const SPAN_DETAIL_MAX = 600;
const FAILURE_MESSAGE_MAX = 500;
/** task_events 可能很多；审批/回执按既有列表接口的上限读取（远超实际单任务数量）。 */
const APPROVAL_FETCH_LIMIT = 200;
const RECEIPT_FETCH_LIMIT = 200;
const DEFAULT_OVERVIEW_LIMIT = 50;
const MAX_OVERVIEW_LIMIT = 200;

/** 中文失败归因标签（前端可自行映射图标/颜色，但语义以这里为准）。 */
export const TRACE_FAILURE_LABELS: Record<TraceFailureKind, string> = {
  budget_exceeded: '预算超限',
  loop_detected: '检测到循环调用',
  quota_exhausted: '模型额度耗尽',
  rate_limited: '供应商限流',
  approval_denied: '审批被拒绝',
  hook_blocked: 'Hook 拦截',
  receipt_failed: '交付回执未通过',
  tests_failed: '测试未通过',
  review_failed: '验收未通过',
  model_error: '模型调用失败',
  tool_error: '工具执行失败',
  interrupted: '运行被中断',
  unknown: '未知原因',
};

// ---------------------------------------------------------------- 失败文本分类

/**
 * 归类优先级（与产品口径一致）：
 * 预算 > 循环守卫 > 额度 > 限流 > 审批 > Hook > 回执 > 测试 > 验收 > 中断 > 模型 > 工具。
 * - 额度（quota/billing/余额）必须先于限流判断：供应商的「额度不足」常与 429 同现，
 *   但它是永久错误，不能归因为可恢复的 429 限流；
 * - 回执先于测试/验收：「机器验证未通过（交付回执）：npm test failed」的根因是回执；
 * - 模型先于工具：「模型调用失败：工具执行超时」根因是模型/上游，不是工具本身。
 */
const FAILURE_TEXT_PATTERNS: Array<[TraceFailureKind, RegExp]> = [
  ['budget_exceeded', /预算|budget|max[_\s-]?runs|最大运行次数|运行次数上限|用量上限/i],
  [
    'loop_detected',
    /loop[\s_-]?(?:detected|guard|limit)|循环调用|调用循环|重复调用|重复工具|重复执行|检测到.{0,6}循环|熔断|run\s*guard|死循环|same tool|duplicate (?:tool )?call/i,
  ],
  ['quota_exhausted', /额度|余额|配额|quota|billing|insufficient|欠费|credit|payment|账户.{0,4}(?:额度|余额|受限)/i],
  ['rate_limited', /429|rate[\s_-]?limit|too many requests|限流|请求过于频繁|速率限制|throttl/i],
  [
    'approval_denied',
    /审批.{0,8}(?:拒绝|被拒|驳回)|拒绝.{0,6}审批|approval.{0,12}den(?:y|ied)|用户拒绝|(?:审批|请求|操作|权限|调用).{0,4}(?:被拒绝|被拒)/i,
  ],
  ['hook_blocked', /hook.{0,24}(?:阻止|拦截|block)|钩子.{0,8}(?:阻止|拦截)|pre_tool_use|post_tool_use.{0,8}(?:block|阻止)/i],
  [
    'receipt_failed',
    /回执|receipt|机器验证.{0,6}(?:未通过|失败|无法判定)|payload[_\s-]?hash.{0,8}(?:不匹配|校验失败|mismatch)/i,
  ],
  [
    'tests_failed',
    /测试.{0,12}(?:失败|未通过|不通过|报错|出错)|单测.{0,8}(?:失败|未通过|不通过)|\btests?\s+(?:failed|failing|failure)\b|\b(?:jest|vitest|pytest|mocha)\b.{0,24}(?:fail|失败|未通过)|\d+\s+(?:tests?\s+)?failed\b|\bfailing tests?\b|\bTest Suites?:.*failed/i,
  ],
  [
    'review_failed',
    /验收.{0,12}(?:未通过|不通过|失败|出错)|评审.{0,12}(?:未通过|不通过|失败)|review.{0,20}(?:fail|error|未通过|不通过|reject)|report_review/i,
  ],
  [
    'interrupted',
    /中断|interrupted|运行被停止|运行已停止|被停止|已停止|用户停止|abort|cancel|取消|重启|restart|停机|shutdown|服务退出|进程退出|runtime_error/i,
  ],
  [
    'model_error',
    /\bmodel\b|\bllm\b|模型|供应商|\bprovider\b|API\s*Key|鉴权|认证失败|context length|上下文.{0,4}(?:过长|超限|长度)|stream|流式|network|ECONN|ETIMEDOUT|ENOTFOUND|socket|fetch failed|timeout|timed out|超时|HTTP\s*5\d\d|\b50[0234]\b|\b(?:400|401|403|408)\b|返回格式|协议错误|JSON\s*(?:解析|格式|无效)/i,
  ],
  [
    'tool_error',
    /工具|tool|命令|command|exec|exit code|退出码|shell|bash|permission denied|ENOENT|EACCES|文件不存在|写入失败|读取失败|执行失败|操作失败/i,
  ],
];

/** 纯函数：把错误/暂停/回执文本归类为失败原因；无法归类返回 null。 */
export function classifyFailureText(text: string): TraceFailureKind | null {
  if (typeof text !== 'string' || !text.trim()) return null;
  for (const [kind, pattern] of FAILURE_TEXT_PATTERNS) {
    if (pattern.test(text)) return kind;
  }
  return null;
}

// ---------------------------------------------------------------- 小工具

function truncateText(text: string, max: number): string {
  if (text.length <= max) return text;
  return text.slice(0, max - 1) + '…';
}

function clipDetail(text: string | null | undefined): string | undefined {
  const t = (text ?? '').trim();
  if (!t) return undefined;
  return truncateText(t, SPAN_DETAIL_MAX);
}

function clipFailureMessage(text: string): string {
  return truncateText(text.trim(), FAILURE_MESSAGE_MAX);
}

function asNonEmptyString(value: unknown): string {
  return typeof value === 'string' && value.trim() ? value.trim() : '';
}

function joinNonEmpty(parts: Array<string | null | undefined>, sep = '；'): string {
  return parts.map((p) => (p ?? '').trim()).filter(Boolean).join(sep);
}

function compareStr(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function durationBetween(startedAt: number, endedAt: number | null): number | null {
  if (endedAt == null) return null;
  return Math.max(0, endedAt - startedAt);
}

function normalizeMaxSpans(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return MAX_TRACE_SPANS;
  const n = Math.trunc(value);
  return Math.min(MAX_TRACE_SPANS, Math.max(1, n));
}

function normalizeLimit(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_OVERVIEW_LIMIT;
  const n = Math.trunc(value);
  return Math.min(MAX_OVERVIEW_LIMIT, Math.max(1, n));
}

// ---------------------------------------------------------------- 语义常量

/** 手动 / 门禁 / 计划待确认 / 等你回复 / 应用更新中断 的暂停不是失败。 */
const NON_FAILURE_PAUSE_KINDS = new Set(['manual', 'gate', 'plan_review', 'awaiting_user', 'interrupted_by_update']);
/** 属于失败类的 pauseKind（含预算、评审失败/出错、运行时错误、限流、计划/步骤失败）。 */
const FAILURE_PAUSE_KINDS = new Set([
  'budget',
  'review_failed',
  'review_error',
  'runtime_error',
  'rate_limited',
  'plan_failed',
  'step_failed',
]);

/** pauseKind → 失败归因兜底映射（文本分类优先）。 */
const PAUSE_KIND_FAILURE: Record<string, TraceFailureKind> = {
  budget: 'budget_exceeded',
  review_failed: 'review_failed',
  review_error: 'review_failed',
  runtime_error: 'interrupted',
  rate_limited: 'rate_limited',
  plan_failed: 'unknown',
  step_failed: 'unknown',
};

const RUN_KIND_LABELS: Record<string, string> = {
  plan: '规划',
  step: '执行',
  review: '验收',
};

const SPAN_KIND_ORDER: Record<TraceSpanKind, number> = {
  run: 0,
  plan: 1,
  step: 2,
  approval: 3,
  tool: 4,
  command: 5,
  hook: 6,
  model: 7,
  wait: 8,
  test: 9,
  review: 10,
  milestone: 11,
  failure: 12,
  pause: 13,
  event: 14,
};

// ---------------------------------------------------------------- 事件 → span 映射

interface EventSpanMapping {
  kind: TraceSpanKind;
  name: string;
  /** tool_call 的状态口径与通用事件不同（只有 failed/done 有明确语义）。 */
  toolCall?: boolean;
}

/** 只映射对时间线有信息量的事件；run_started/run_finished/user_message/agent_message 等由 run/model span 表达，跳过。 */
function mapEventToSpan(event: TaskEvent): EventSpanMapping | null {
  const payload = (event.payload ?? {}) as Record<string, any>;
  switch (event.type) {
    case 'tool_call': {
      if (payload.hookBlocked === true) {
        return { kind: 'hook', name: asNonEmptyString(payload.hookEvent) || 'hook', toolCall: true };
      }
      return { kind: 'tool', name: asNonEmptyString(payload.tool) || event.type, toolCall: true };
    }
    case 'command_run':
      return { kind: 'command', name: 'exec' };
    case 'file_changed':
      return { kind: 'event', name: 'file_changed' };
    case 'test_result':
      return { kind: 'test', name: 'tests' };
    case 'review_submitted':
      return { kind: 'review', name: 'review' };
    case 'loop_detected':
      return { kind: 'failure', name: 'loop_detected' };
    case 'failure':
      return { kind: 'failure', name: 'failure' };
    case 'paused':
      return { kind: 'pause', name: 'paused' };
    case 'plan_submitted':
    case 'plan_approved':
    case 'plan_edited':
      return { kind: 'plan', name: event.type };
    case 'step_started':
    case 'step_finished':
      return { kind: 'step', name: event.type };
    case 'step_verification':
      return { kind: 'step', name: 'step_verification' };
    case 'degraded_passed':
    case 'degraded_failed':
      return { kind: 'milestone', name: event.type };
    case 'accepted':
    case 'delivered':
    case 'rework_requested':
      return { kind: 'milestone', name: event.type };
    // 审批由 approvals 表覆盖，不再重复生成 span。
    case 'approval_requested':
    case 'approval_decided':
      return null;
    default:
      return null;
  }
}

function mapEventStatus(status: string, toolCall: boolean): TraceSpanStatus {
  if (status === 'failed') return 'failed';
  if (status === 'done') return 'ok';
  if (toolCall) return 'info';
  if (status === 'stopped') return 'stopped';
  if (status === 'waiting') return 'waiting';
  return 'info';
}

// ---------------------------------------------------------------- 上下文收集

interface TraceContext {
  taskId: string;
  plan: TaskPlan | null;
  runs: TaskRun[];
  events: TaskEvent[];
  usage: StoredUsage[];
  waits: RateLimitWaitRow[];
  approvals: ApprovalRequest[];
  /** 按 createdAt 倒序（最新在前）。 */
  receipts: DeliveryReceipt[];
  latestReceipt: DeliveryReceipt | null;
}

function pickLatestReceipt(receipts: DeliveryReceipt[]): DeliveryReceipt | null {
  let latest: DeliveryReceipt | null = null;
  for (const r of receipts) {
    if (!latest || r.createdAt > latest.createdAt) latest = r;
  }
  return latest;
}

function latestFailedRun(runs: TaskRun[]): TaskRun | null {
  // listTaskRuns 按 startedAt 升序返回；从后往前找最近开始的 failed run。
  for (let i = runs.length - 1; i >= 0; i -= 1) {
    if (runs[i].status === 'failed') return runs[i];
  }
  return null;
}

function receiptFailureMessage(receipt: DeliveryReceipt): string {
  return asNonEmptyString(receipt.reason) || asNonEmptyString(receipt.summary);
}

function eventTime(event: TaskEvent): number {
  return event.endedAt ?? event.startedAt;
}

function eventText(event: TaskEvent): string {
  return joinNonEmpty([event.title, event.detail], '\n');
}

// ---------------------------------------------------------------- outcome 判定

/**
 * outcome 只由 plan / runs 的权威状态决定，不看事件文本：
 * 1. plan.acceptedAt != null 或 status==='completed' → delivered（人工验收优先于其它字段）；
 * 2. planning / executing / review → active；
 * 3. paused → paused；failed → failed；cancelled → unknown（已取消不是交付/失败/暂停）；
 * 4. 没有 plan：最新 run failed→failed、running→active、stopped→paused（用户主动停止视为暂停）、
 *    无 run 或最新 run completed 但无计划 → idle。
 */
function resolveOutcome(plan: TaskPlan | null, runs: TaskRun[]): TraceOutcome {
  if (plan) {
    if (plan.acceptedAt != null || plan.status === 'completed') return 'delivered';
    if (plan.status === 'planning' || plan.status === 'executing' || plan.status === 'review') return 'active';
    if (plan.status === 'paused') return 'paused';
    if (plan.status === 'failed') return 'failed';
    if (plan.status === 'cancelled') return 'unknown';
  }
  const latest = runs.length ? runs[runs.length - 1] : null;
  if (!latest) return 'idle';
  if (latest.status === 'failed') return 'failed';
  if (latest.status === 'running') return 'active';
  if (latest.status === 'stopped') return 'paused';
  return 'idle';
}

// ---------------------------------------------------------------- 历史失败信号

function buildFailures(ctx: TraceContext, outcome: TraceOutcome): TraceFailure[] {
  const { plan, runs, events, approvals, latestReceipt } = ctx;
  const raw: TraceFailure[] = [];
  const push = (
    kind: TraceFailureKind,
    message: string,
    at: number,
    runId: string | null,
    source: TraceFailure['source']
  ) => {
    if (!Number.isFinite(at)) return;
    const msg = clipFailureMessage(message || TRACE_FAILURE_LABELS[kind]);
    raw.push({ kind, label: TRACE_FAILURE_LABELS[kind], message: msg, at, runId, source });
  };

  const loopEvents = events.filter((e) => e.type === 'loop_detected');
  const hookEvents = events.filter((e) => e.type === 'tool_call' && e.payload?.hookBlocked === true);
  const failureEvents = events.filter((e) => e.type === 'failure' && e.status === 'failed');
  const pausedEvents = events.filter((e) => e.type === 'paused');
  const failedTests = events.filter((e) => e.type === 'test_result' && e.status === 'failed');
  const failedReviews = events.filter((e) => e.type === 'review_submitted' && e.status === 'failed');
  const deniedApprovalEvents = events.filter((e) => e.type === 'approval_decided' && e.payload?.decision === 'deny');

  // 1) task_runs：每个 failed run 一条；error 无法归类时用同 run 的 loop_detected / hookBlocked / 被拒绝审批推断。
  for (const run of runs) {
    if (run.status !== 'failed') continue;
    const at = run.finishedAt ?? run.startedAt;
    const errorText = asNonEmptyString(run.error);
    let kind = classifyFailureText(errorText);
    let message = errorText;
    if (!kind) {
      const loop = loopEvents.find((e) => e.runId === run.id);
      const hook = hookEvents.find((e) => e.runId === run.id);
      const denied = approvals.find((a) => a.status === 'denied' && a.runId === run.id);
      if (loop) {
        kind = 'loop_detected';
        message = errorText || asNonEmptyString(loop.detail) || asNonEmptyString(loop.title);
      } else if (hook) {
        kind = 'hook_blocked';
        message = errorText || asNonEmptyString(hook.detail) || asNonEmptyString(hook.title);
      } else if (denied) {
        kind = 'approval_denied';
        message = errorText || asNonEmptyString(denied.decisionNote) || `审批被拒绝：${denied.title}`;
      } else {
        kind = 'unknown';
      }
    }
    push(kind, message, at, run.id, 'run');
  }

  // 2) task_events：历史失败信号。
  for (const e of loopEvents) {
    push('loop_detected', asNonEmptyString(e.detail) || asNonEmptyString(e.title), eventTime(e), e.runId ?? null, 'event');
  }

  for (const e of failureEvents) {
    const classified = classifyFailureText(eventText(e));
    // 规格：按 title+detail 分类，无匹配则 unknown（不凭 pauseKind 猜测文本里没有的根因）。
    const kind: TraceFailureKind = classified ?? 'unknown';
    push(kind, asNonEmptyString(e.detail) || asNonEmptyString(e.title), eventTime(e), e.runId ?? null, 'event');
  }

  for (const e of pausedEvents) {
    const payload = (e.payload ?? {}) as Record<string, any>;
    const pauseKind = asNonEmptyString(payload.pauseKind) || null;
    if (pauseKind && NON_FAILURE_PAUSE_KINDS.has(pauseKind)) continue; // 手动/门禁/计划待确认暂停不算失败
    const classified = classifyFailureText(eventText(e));
    let kind: TraceFailureKind | null = classified;
    if (!kind && pauseKind && FAILURE_PAUSE_KINDS.has(pauseKind)) {
      kind = PAUSE_KIND_FAILURE[pauseKind] ?? 'unknown';
    }
    if (!kind) continue;
    push(kind, asNonEmptyString(e.detail) || asNonEmptyString(e.title), eventTime(e), e.runId ?? null, 'event');
  }

  for (const e of hookEvents) {
    push('hook_blocked', asNonEmptyString(e.detail) || asNonEmptyString(e.title), eventTime(e), e.runId ?? null, 'event');
  }

  for (const e of failedTests) {
    push('tests_failed', asNonEmptyString(e.detail) || asNonEmptyString(e.title), eventTime(e), e.runId ?? null, 'event');
  }

  // review_submitted 失败也是真实的验收失败历史（即使后续返工通过，已交付任务的 historical failures 不应丢失它）。
  for (const e of failedReviews) {
    push('review_failed', asNonEmptyString(e.detail) || asNonEmptyString(e.title), eventTime(e), e.runId ?? null, 'event');
  }

  // approval_decided(deny)：只有同 run 最终 failed 或任务最终 failed 才算失败；被拒后改道成功不误报。
  for (const e of deniedApprovalEvents) {
    const run = e.runId ? runs.find((r) => r.id === e.runId) : null;
    const finalFailure = outcome === 'failed';
    if (!(run && run.status === 'failed') && !finalFailure) continue;
    push(
      'approval_denied',
      asNonEmptyString(e.detail) || asNonEmptyString(e.title) || '审批被拒绝',
      eventTime(e),
      e.runId ?? null,
      'event'
    );
  }

  // 3) plan：pauseKind 失败类或 error/pauseReason 文本可分类时记录；manual/gate/plan_review 不算失败。
  if (plan) {
    const pauseKind = plan.pauseKind ?? null;
    if (!(pauseKind && NON_FAILURE_PAUSE_KINDS.has(pauseKind))) {
      const text = joinNonEmpty([plan.pauseReason, plan.error], '\n');
      let kind: TraceFailureKind | null = null;
      if (pauseKind === 'budget') kind = 'budget_exceeded';
      else if (pauseKind === 'review_failed' || pauseKind === 'review_error') kind = 'review_failed';
      else if (pauseKind === 'runtime_error') kind = 'interrupted';
      else if (pauseKind === 'rate_limited') {
        kind = classifyFailureText(text) === 'quota_exhausted' ? 'quota_exhausted' : 'rate_limited';
      } else {
        kind = classifyFailureText(text);
      }
      if (kind) {
        const message =
          asNonEmptyString(plan.pauseReason) || asNonEmptyString(plan.error) || asNonEmptyString(plan.summary);
        push(kind, message, plan.updatedAt, null, 'plan');
      }
    }
  }

  // 4) receipt：只看最新一份；失败时记录 receipt_failed。
  if (latestReceipt && latestReceipt.status === 'failed') {
    push('receipt_failed', receiptFailureMessage(latestReceipt) || '交付回执未通过', latestReceipt.createdAt, null, 'receipt');
  }

  // 去重：完全相同的 (kind, runId, at) 只保留一条（先写入的 runs 优先于 events/plan/receipt）。
  const seen = new Set<string>();
  const deduped: TraceFailure[] = [];
  for (const f of raw) {
    const key = `${f.kind}\u0000${f.runId ?? ''}\u0000${f.at}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(f);
  }

  deduped.sort(
    (a, b) =>
      b.at - a.at ||
      compareStr(a.kind, b.kind) ||
      compareStr(a.runId ?? '', b.runId ?? '') ||
      compareStr(a.source, b.source) ||
      compareStr(a.message, b.message)
  );
  return deduped.slice(0, MAX_TRACE_FAILURES);
}

// ---------------------------------------------------------------- 最终失败归因

interface RootCause {
  kind: TraceFailureKind;
  message: string | null;
}

/**
 * 未解决失败的根因优先级（与产品口径一致）：
 * 1. plan.pauseKind === 'budget' → budget_exceeded；
 * 2. pauseKind === 'review_failed' 且最新回执 failed → receipt_failed（回执是更具体的根因）；
 * 3. pauseKind === 'review_failed' / 'review_error' → review_failed；
 * 4. pauseKind === 'rate_limited' → 文本里额度优先于限流；pauseKind === 'runtime_error' → interrupted；
 * 5. plan.error / pauseReason 文本可分类 → 对应类型（覆盖 step_failed / plan_failed / failed 计划的错误文本）；
 * 6. 最近一次 failed run：同 run 有 loop_detected → loop_detected；否则归类 run.error；否则同 run 的
 *    hookBlocked → hook_blocked；否则同 run 被拒绝的审批 → approval_denied；
 * 7. 最新失败信号（failures 已按 at 倒序）中第一个非 unknown 的归因；
 * 8. 仍无法归类 → unknown（message 取 run.error / plan.pauseReason / plan.error，可能为 null）。
 */
function resolveRootCause(ctx: TraceContext, failures: TraceFailure[]): RootCause {
  const { plan, runs, events, approvals, latestReceipt } = ctx;
  const pauseKind = plan?.pauseKind ?? null;
  const planReason = asNonEmptyString(plan?.pauseReason);
  const planError = asNonEmptyString(plan?.error);
  const failedReceipt = latestReceipt && latestReceipt.status === 'failed' ? latestReceipt : null;

  if (pauseKind === 'budget') {
    return { kind: 'budget_exceeded', message: planReason || planError || null };
  }
  if (pauseKind === 'review_failed' && failedReceipt) {
    return {
      kind: 'receipt_failed',
      message: receiptFailureMessage(failedReceipt) || planReason || planError || null,
    };
  }
  if (pauseKind === 'review_failed' || pauseKind === 'review_error') {
    const failedReview = [...events].reverse().find((e) => e.type === 'review_submitted' && e.status === 'failed');
    const reviewText = failedReview
      ? asNonEmptyString(failedReview.detail) || asNonEmptyString(failedReview.title)
      : '';
    return { kind: 'review_failed', message: planReason || planError || reviewText || null };
  }
  if (pauseKind === 'rate_limited') {
    const textKind = classifyFailureText(joinNonEmpty([planError, planReason], '\n'));
    return {
      kind: textKind === 'quota_exhausted' ? 'quota_exhausted' : 'rate_limited',
      message: planReason || planError || null,
    };
  }
  if (pauseKind === 'runtime_error') {
    return { kind: 'interrupted', message: planReason || planError || null };
  }

  // 5) plan 文本（失败计划的 error / pauseReason，或 step_failed / plan_failed 的原因）。
  const planTextKind = classifyFailureText(joinNonEmpty([planError, planReason], '\n'));
  if (planTextKind) {
    return { kind: planTextKind, message: planError || planReason || null };
  }

  // 6) 最近一次 failed run。
  const run = latestFailedRun(runs);
  const runError = asNonEmptyString(run?.error);
  if (run) {
    const loop = events.find((e) => e.type === 'loop_detected' && e.runId === run.id);
    if (loop) {
      return {
        kind: 'loop_detected',
        message: asNonEmptyString(loop.detail) || asNonEmptyString(loop.title) || runError || null,
      };
    }
    const runKind = classifyFailureText(runError);
    if (runKind) return { kind: runKind, message: runError || null };
    const hook = events.find((e) => e.type === 'tool_call' && e.payload?.hookBlocked === true && e.runId === run.id);
    if (hook) {
      return {
        kind: 'hook_blocked',
        message: asNonEmptyString(hook.detail) || asNonEmptyString(hook.title) || runError || null,
      };
    }
    const denied = approvals.find((a) => a.status === 'denied' && a.runId === run.id);
    if (denied) {
      return {
        kind: 'approval_denied',
        message: asNonEmptyString(denied.decisionNote) || `审批被拒绝：${denied.title}`,
      };
    }
  }

  // 7) 最新失败信号（failures 已倒序）。
  const signal = failures.find((f) => f.kind !== 'unknown');
  if (signal) {
    return { kind: signal.kind, message: signal.message || runError || planReason || planError || null };
  }

  // 8) 兜底。
  return {
    kind: 'unknown',
    message: runError || planReason || planError || (failedReceipt ? receiptFailureMessage(failedReceipt) : '') || null,
  };
}

function resolveFailure(
  ctx: TraceContext,
  outcome: TraceOutcome,
  failures: TraceFailure[]
): { kind: TraceFailureKind | null; summary: string | null } {
  if (outcome === 'delivered' || outcome === 'active' || outcome === 'idle' || outcome === 'unknown') {
    return { kind: null, summary: null };
  }
  const plan = ctx.plan;
  const pauseKind = plan?.pauseKind ?? null;
  const pauseReason = asNonEmptyString(plan?.pauseReason);
  const planError = asNonEmptyString(plan?.error);

  if (outcome === 'paused') {
    if (pauseKind && NON_FAILURE_PAUSE_KINDS.has(pauseKind)) {
      return { kind: null, summary: null };
    }
    const failurePause = pauseKind != null && FAILURE_PAUSE_KINDS.has(pauseKind);
    if (!failurePause) {
      // 没有失败类 pauseKind 时，只有 plan.error / pauseReason 文本明确指向失败才算。
      const textKind = classifyFailureText(joinNonEmpty([planError, pauseReason], '\n'));
      if (!textKind) return { kind: null, summary: null };
      const msg = planError || pauseReason || null;
      return { kind: textKind, summary: msg ? clipFailureMessage(msg) : null };
    }
  }

  const root = resolveRootCause(ctx, failures);
  let summary = root.message ? root.message.trim() : '';
  if (!summary) {
    // 只回退到真实消息文本；历史条目在没有原文时会回退为中文标签占位，不能当作 failureSummary。
    const sameKindMessage = failures.find(
      (f) => f.kind === root.kind && f.message && f.message !== TRACE_FAILURE_LABELS[f.kind]
    )?.message;
    summary = pauseReason || planError || sameKindMessage || '';
  }
  return {
    kind: root.kind,
    summary: summary ? clipFailureMessage(summary) : null,
  };
}

// ---------------------------------------------------------------- spans

function buildSpans(ctx: TraceContext, now: number): TraceSpan[] {
  const { runs, events, usage, waits, approvals } = ctx;
  const spans: TraceSpan[] = [];

  for (const run of runs) {
    const endedAt = run.finishedAt ?? null;
    let status: TraceSpanStatus = 'info';
    if (run.status === 'completed') status = 'ok';
    else if (run.status === 'failed') status = 'failed';
    else if (run.status === 'stopped') status = 'stopped';
    else if (run.status === 'running') status = 'waiting';
    spans.push({
      id: `run:${run.id}`,
      kind: 'run',
      name: run.kind,
      title: `${RUN_KIND_LABELS[run.kind] ?? run.kind} · ${run.agentId || '未知 Agent'}`,
      status,
      startedAt: run.startedAt,
      endedAt,
      durationMs: durationBetween(run.startedAt, endedAt),
      runId: run.id,
      detail: clipDetail(asNonEmptyString(run.error) || run.summary),
    });
  }

  for (const u of usage) {
    spans.push({
      id: `usage:${u.id}`,
      kind: 'model',
      name: u.model || 'model',
      title: `${u.provider || '未知供应商'} / ${u.model || '未知模型'}`,
      status: 'ok',
      startedAt: u.createdAt,
      endedAt: null,
      durationMs: null,
      runId: u.runId ?? null,
      detail: clipDetail(
        `tokens: ${u.promptTokens}+${u.completionTokens}=${u.totalTokens}，cached: ${u.cachedTokens}，cost: $${Number(u.costUsd || 0).toFixed(6)}`
      ),
    });
  }

  for (const w of waits) {
    const endedAt = w.ended_at ?? null;
    let status: TraceSpanStatus;
    if (endedAt == null) status = 'waiting';
    else if (w.outcome === 'interrupted') status = 'stopped';
    else status = 'ok';
    spans.push({
      id: `wait:${w.id}`,
      kind: 'wait',
      name: 'rate_limit',
      title: `限流等待 · ${w.provider_key || '未知供应商'}（第 ${w.attempt + 1} 次尝试）`,
      status,
      startedAt: w.started_at,
      endedAt,
      durationMs: Math.max(0, (endedAt ?? now) - w.started_at),
      runId: w.run_id ?? null,
      detail: clipDetail(`reason: ${w.reason || 'rate_limit'}，outcome: ${w.outcome ?? '等待中'}，attempt: ${w.attempt + 1}`),
    });
  }

  for (const a of approvals) {
    const endedAt = a.decidedAt ?? null;
    let status: TraceSpanStatus;
    if (a.status === 'pending') status = 'waiting';
    else if (a.status === 'approved') status = 'ok';
    else if (a.status === 'denied') status = 'failed';
    else status = 'stopped';
    spans.push({
      id: `approval:${a.id}`,
      kind: 'approval',
      name: a.actionKey || a.toolName || 'approval',
      title: `审批：${a.title}`,
      status,
      startedAt: a.createdAt,
      endedAt,
      durationMs: durationBetween(a.createdAt, endedAt),
      runId: a.runId ?? null,
      detail: clipDetail(joinNonEmpty([a.detail, a.target && `目标：${a.target}`, a.decisionNote && `备注：${a.decisionNote}`])),
    });
  }

  for (const e of events) {
    const mapping = mapEventToSpan(e);
    if (!mapping) continue;
    if (!Number.isFinite(e.startedAt)) continue;
    const endedAt = e.endedAt ?? null;
    spans.push({
      id: `event:${e.id}`,
      kind: mapping.kind,
      name: mapping.name,
      title: e.title || mapping.name,
      status: mapEventStatus(e.status, mapping.toolCall === true),
      startedAt: e.startedAt,
      endedAt,
      durationMs: durationBetween(e.startedAt, endedAt),
      runId: e.runId ?? null,
      detail: clipDetail(e.detail),
    });
  }

  spans.sort(
    (a, b) =>
      a.startedAt - b.startedAt ||
      SPAN_KIND_ORDER[a.kind] - SPAN_KIND_ORDER[b.kind] ||
      compareStr(a.id, b.id)
  );
  return spans;
}

function summarizeSpans(
  spans: TraceSpan[],
  maxSpans: number
): { spans: TraceSpan[]; total: number; truncated: boolean } {
  const total = spans.length;
  const kept = total > maxSpans ? spans.slice(total - maxSpans) : spans.slice();
  return { spans: kept, total, truncated: total > kept.length };
}

// ---------------------------------------------------------------- Trace 主入口

/** 一个 Trace 所需的全部持久事实；批量聚合时由调用方一次查询后按 taskId 传入。 */
type TraceData = {
  plan: TaskPlan | null;
  runs: TaskRun[];
  events: TaskEvent[];
  usage: StoredUsage[];
  waits: RateLimitWaitRow[];
  approvals: ApprovalRequest[];
  receipts: DeliveryReceipt[];
};

function buildTaskTraceFromData(
  row: SessionRow,
  data: TraceData,
  opts: { now?: number; maxSpans?: number } = {}
): TaskTrace {
  const taskId = row.id;
  const now = typeof opts.now === 'number' && Number.isFinite(opts.now) ? opts.now : Date.now();
  const maxSpans = normalizeMaxSpans(opts.maxSpans);
  const { plan, runs, events, usage, waits, approvals, receipts } = data;
  const latestReceipt = pickLatestReceipt(receipts);

  const ctx: TraceContext = {
    taskId,
    plan,
    runs,
    events,
    usage,
    waits,
    approvals,
    receipts,
    latestReceipt,
  };

  const outcome = resolveOutcome(plan, runs);
  const failures = buildFailures(ctx, outcome);
  const { kind: failureKind, summary: failureSummary } = resolveFailure(ctx, outcome, failures);
  const allSpans = buildSpans(ctx, now);
  const { spans, total: spansTotal, truncated: spansTruncated } = summarizeSpans(allSpans, maxSpans);

  // ---- stats 口径 ----
  let runsCompleted = 0;
  let runsFailed = 0;
  let runsStopped = 0;
  for (const r of runs) {
    if (r.status === 'completed') runsCompleted += 1;
    else if (r.status === 'failed') runsFailed += 1;
    else if (r.status === 'stopped') runsStopped += 1;
  }

  let promptTokens = 0;
  let completionTokens = 0;
  let cachedTokens = 0;
  let costUsd = 0;
  for (const u of usage) {
    promptTokens += u.promptTokens || 0;
    completionTokens += u.completionTokens || 0;
    cachedTokens += u.cachedTokens || 0;
    costUsd += u.costUsd || 0;
  }

  // toolCalls 口径：tool_call 事件（含被 Hook 拦截而 status='failed' 的调用、因审批被拒的失败调用）
  // + command_run 事件（受控命令执行也算一次工具调用）。file_changed / test_result 不计入。
  // toolFailures 是这两类事件中 status==='failed' 的数量。
  let toolCalls = 0;
  let toolFailures = 0;
  for (const e of events) {
    if (e.type !== 'tool_call' && e.type !== 'command_run') continue;
    toolCalls += 1;
    if (e.status === 'failed') toolFailures += 1;
  }

  // 限流等待：未收口的等待计到 now；rateLimitRecovered 的口径是「已收口且 outcome 不为 interrupted」。
  // 账本实际 outcome 取值为 resumed（冷却结束恢复调用）、run_ended（run 收尾时兜底收口）、
  // interrupted（用户停止/中止）；按契约 resumed 与 run_ended 都计为恢复，只有 interrupted 不计。
  let rateLimitWaitMs = 0;
  let rateLimitRecovered = 0;
  for (const w of waits) {
    rateLimitWaitMs += Math.max(0, (w.ended_at ?? now) - w.started_at);
    if (w.ended_at != null && w.outcome !== 'interrupted') rateLimitRecovered += 1;
  }

  let approvalsPending = 0;
  let approvalsDenied = 0;
  for (const a of approvals) {
    if (a.status === 'pending') approvalsPending += 1;
    else if (a.status === 'denied') approvalsDenied += 1;
  }

  let receiptFailed = 0;
  for (const r of receipts) {
    if (r.status === 'failed') receiptFailed += 1;
  }

  const stats: TraceStats = {
    runs: runs.length,
    runsCompleted,
    runsFailed,
    runsStopped,
    modelCalls: usage.length,
    promptTokens,
    completionTokens,
    cachedTokens,
    cacheHitRate: promptTokens > 0 ? cachedTokens / promptTokens : null,
    costUsd,
    toolCalls,
    toolFailures,
    rateLimitWaits: waits.length,
    rateLimitWaitMs,
    rateLimitRecovered,
    approvals: approvals.length,
    approvalsPending,
    approvalsDenied,
    receipts: receipts.length,
    receiptFailed,
    spansTotal,
    spansTruncated,
  };

  // ---- 起止时间 ----
  // startedAt：最早 run.startedAt、事件 startedAt、plan.createdAt 的最小值。
  let startedAt: number | null = null;
  const considerStart = (t: number | null | undefined) => {
    if (typeof t !== 'number' || !Number.isFinite(t)) return;
    if (startedAt == null || t < startedAt) startedAt = t;
  };
  if (plan) considerStart(plan.createdAt);
  for (const r of runs) considerStart(r.startedAt);
  for (const e of events) considerStart(e.startedAt);

  // endedAt：仅 delivered / failed / paused 有终态意义，取最晚活动时间（含等待、审批、用量、回执）；
  // active / idle / unknown 为 null。durationMs 是粗粒度墙钟时长，未扣除限流等待与审批等待。
  let endedAt: number | null = null;
  if (outcome === 'delivered' || outcome === 'failed' || outcome === 'paused') {
    const considerEnd = (t: number | null | undefined) => {
      if (typeof t !== 'number' || !Number.isFinite(t)) return;
      if (endedAt == null || t > endedAt) endedAt = t;
    };
    if (plan) {
      considerEnd(plan.updatedAt);
      considerEnd(plan.acceptedAt);
      considerEnd(plan.approvedAt);
    }
    for (const r of runs) considerEnd(r.finishedAt ?? r.startedAt);
    for (const e of events) considerEnd(e.endedAt ?? e.startedAt);
    for (const rec of receipts) considerEnd(rec.createdAt);
    for (const a of approvals) considerEnd(a.decidedAt ?? a.createdAt);
    for (const w of waits) considerEnd(w.ended_at ?? w.started_at);
    for (const u of usage) considerEnd(u.createdAt);
  }
  const durationMs = endedAt != null && startedAt != null ? Math.max(0, endedAt - startedAt) : null;

  const planSummary: TracePlanSummary | null = plan
    ? {
        status: plan.status,
        summary: plan.summary ?? '',
        pauseKind: plan.pauseKind ?? null,
        pauseReason: plan.pauseReason ?? null,
        error: plan.error ?? null,
        runCount: plan.runCount ?? 0,
      }
    : null;

  const receiptSummary: TraceReceiptSummary | null = latestReceipt
    ? { id: latestReceipt.id, status: latestReceipt.status, createdAt: latestReceipt.createdAt }
    : null;

  return {
    taskId: row.id,
    title: row.title || '',
    // 看板任务的会话行本身就是任务会话，row.id 即会话 id。
    sessionId: row.id,
    agentName: row.agentName,
    cwd: row.cwd,
    boardId: row.boardId ?? '',
    taskStatus: row.taskStatus ?? '',
    generatedAt: now,
    outcome,
    failureKind,
    failureSummary,
    startedAt,
    endedAt,
    durationMs,
    plan: planSummary,
    receipt: receiptSummary,
    stats,
    failures,
    spans,
  };
}

function buildTaskTraceWithContext(
  store: WebStore,
  taskId: string,
  opts: { now?: number; maxSpans?: number } = {}
): TaskTrace {
  if (typeof taskId !== 'string' || !taskId.trim()) throw new NotFoundError('任务不存在');
  const row = store.getSessionRow(taskId);
  if (!row || row.kind !== 'task') throw new NotFoundError('任务不存在');
  const data: TraceData = {
    plan: store.getTaskPlan(taskId),
    runs: store.listTaskRuns(taskId),
    events: store.listTaskEvents(taskId),
    usage: store.listUsageByTask(taskId),
    waits: store.listRateLimitWaitsForTask(taskId),
    approvals: store.listApprovals({ taskId, limit: APPROVAL_FETCH_LIMIT }),
    receipts: store.listDeliveryReceiptsByTask(taskId, RECEIPT_FETCH_LIMIT),
  };
  return buildTaskTraceFromData(row, data, opts);
}

/** 构建单个任务的 Trace（只读推导，任务不存在或不是看板任务时抛 NotFoundError）。 */
export function buildTaskTrace(
  store: WebStore,
  taskId: string,
  opts: { now?: number; maxSpans?: number } = {}
): TaskTrace {
  return buildTaskTraceWithContext(store, taskId, opts);
}

// ---------------------------------------------------------------- 可靠性总览

/** 聚合最近 limit 个任务（按 updatedAt 降序）的可靠性总览；tasks 与 totals 互斥计数口径一致。 */
export function buildReliabilityOverview(
  store: WebStore,
  opts: { limit?: number; now?: number } = {}
): ReliabilityOverview {
  const now = typeof opts.now === 'number' && Number.isFinite(opts.now) ? opts.now : Date.now();
  const limit = normalizeLimit(opts.limit);

  const allTasks = store.listTaskSessionRows();
  const totalTasks = allTasks.length;
  // 内存按 updatedAt 降序（store 默认按 lastMessageAt 排），同刻用 lastMessageAt、id 保证顺序稳定。
  const sorted = [...allTasks].sort(
    (a, b) =>
      b.updatedAt - a.updatedAt ||
      (b.lastMessageAt || 0) - (a.lastMessageAt || 0) ||
      compareStr(a.id, b.id)
  );
  const windowRows = sorted.slice(0, limit);

  const totals: ReliabilityTotals = {
    tasks: 0,
    delivered: 0,
    failedTasks: 0,
    pausedTasks: 0,
    activeTasks: 0,
    otherTasks: 0,
    runs: 0,
    runsCompleted: 0,
    runsFailed: 0,
    runsStopped: 0,
    modelCalls: 0,
    promptTokens: 0,
    completionTokens: 0,
    cachedTokens: 0,
    cacheHitRate: null,
    costUsd: 0,
    toolCalls: 0,
    toolFailures: 0,
    rateLimitWaits: 0,
    rateLimitWaitMs: 0,
    rateLimitRecovered: 0,
    approvalsPending: 0,
    approvalsDenied: 0,
    receiptsVerified: 0,
    receiptsFailed: 0,
    receiptsInconclusive: 0,
  };

  const tasks: ReliabilityTaskRow[] = [];
  const buckets = new Map<TraceFailureKind, number>();
  // 窗口内任务的所有派生事实按批读取（每类一条 IN 查询），替代逐任务 7 次查询的 N+1。
  const windowIds = windowRows.map((r) => r.id);
  const plansById = new Map(store.listTaskPlans().map((p) => [p.taskId, p]));
  const runsByTask = store.listTaskRunsForTasks(windowIds);
  const eventsByTask = store.listTaskEventsForTasks(windowIds);
  const usageByTask = store.listUsageByTasks(windowIds);
  const waitsByTask = store.listRateLimitWaitsForTasks(windowIds);
  const approvalsByTask = store.listApprovalsForTasks(windowIds, APPROVAL_FETCH_LIMIT);
  const receiptsByTask = store.listDeliveryReceiptsByTasks(windowIds, RECEIPT_FETCH_LIMIT);

  for (const row of windowRows) {
    const trace = buildTaskTraceFromData(
      row,
      {
        plan: plansById.get(row.id) ?? null,
        runs: runsByTask.get(row.id) ?? [],
        events: eventsByTask.get(row.id) ?? [],
        usage: usageByTask.get(row.id) ?? [],
        waits: waitsByTask.get(row.id) ?? [],
        approvals: approvalsByTask.get(row.id) ?? [],
        receipts: receiptsByTask.get(row.id) ?? [],
      },
      { now }
    );
    const s = trace.stats;
    const receiptStatus = trace.receipt?.status ?? null;
    tasks.push({
      taskId: trace.taskId,
      title: trace.title,
      taskStatus: trace.taskStatus,
      outcome: trace.outcome,
      failureKind: trace.failureKind,
      runs: s.runs,
      runsFailed: s.runsFailed,
      modelCalls: s.modelCalls,
      totalTokens: s.promptTokens + s.completionTokens,
      cachedTokens: s.cachedTokens,
      cacheHitRate: s.cacheHitRate,
      costUsd: s.costUsd,
      rateLimitWaits: s.rateLimitWaits,
      rateLimitWaitMs: s.rateLimitWaitMs,
      pendingApprovals: s.approvalsPending,
      receiptStatus,
      updatedAt: row.updatedAt,
    });

    // 互斥结果桶：失败优先于暂停（paused 且 failureKind != null 计入 failedTasks）。
    totals.tasks += 1;
    if (trace.outcome === 'delivered') totals.delivered += 1;
    else if (trace.outcome === 'failed' || (trace.outcome === 'paused' && trace.failureKind != null)) {
      totals.failedTasks += 1;
    } else if (trace.outcome === 'paused') totals.pausedTasks += 1;
    else if (trace.outcome === 'active') totals.activeTasks += 1;
    else totals.otherTasks += 1;

    totals.runs += s.runs;
    totals.runsCompleted += s.runsCompleted;
    totals.runsFailed += s.runsFailed;
    totals.runsStopped += s.runsStopped;
    totals.modelCalls += s.modelCalls;
    totals.promptTokens += s.promptTokens;
    totals.completionTokens += s.completionTokens;
    totals.cachedTokens += s.cachedTokens;
    totals.costUsd += s.costUsd;
    totals.toolCalls += s.toolCalls;
    totals.toolFailures += s.toolFailures;
    totals.rateLimitWaits += s.rateLimitWaits;
    totals.rateLimitWaitMs += s.rateLimitWaitMs;
    totals.rateLimitRecovered += s.rateLimitRecovered;
    totals.approvalsPending += s.approvalsPending;
    totals.approvalsDenied += s.approvalsDenied;

    // 回执状态每个任务只按最新一份计一次。
    if (receiptStatus === 'verified') totals.receiptsVerified += 1;
    else if (receiptStatus === 'failed') totals.receiptsFailed += 1;
    else if (receiptStatus === 'inconclusive') totals.receiptsInconclusive += 1;

    if (trace.failureKind) {
      buckets.set(trace.failureKind, (buckets.get(trace.failureKind) ?? 0) + 1);
    }
  }
  totals.cacheHitRate = totals.promptTokens > 0 ? totals.cachedTokens / totals.promptTokens : null;

  const failureBuckets: TraceFailureBucket[] = [...buckets.entries()]
    .map(([kind, count]) => ({ kind, label: TRACE_FAILURE_LABELS[kind], count }))
    .sort((a, b) => b.count - a.count || compareStr(a.kind, b.kind));

  return {
    generatedAt: now,
    limit,
    totalTasks,
    totals,
    failureBuckets,
    tasks,
  };
}
