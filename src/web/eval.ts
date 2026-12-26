/**
 * 回归评测与升级回归门（v1）。
 *
 * 把任务 Trace 里反复出现的失败命令沉淀为可复跑的回归用例；每次运行在受控执行器里按快照逐条执行，
 * 保存结果并与基线（pinned 优先，其次上一次 completed 运行）比较，给出 pass / blocked / inconclusive 结论。
 *
 * 边界：
 * - 只读写自己的表（eval_cases / eval_runs / eval_run_items / eval_baselines）与 exec_audit，不改任务事实；
 * - 命令一律经 sandbox.runControlledExec（受控环境清洗、超时、进程树清理），测试可注入等价 exec；
 * - 回归门判断的是「相对基线的回退」，而不是绝对全绿：既有未修复的失败不阻断，但 passRate 如实显示；
 * - 单条用例异常只影响自己，绝不中断整次运行；运行器级异常把 run 标 failed / inconclusive。
 */
import * as fs from 'fs';
import * as path from 'path';
import { v4 as uuid } from 'uuid';
import { WebStore, type EvalCaseRecord } from './store';
import {
  BadRequestError,
  ConflictError,
  NotFoundError,
  type EvalBaseline,
  type EvalBaselineSource,
  type EvalCandidate,
  type EvalCandidateCommand,
  type EvalCase,
  type EvalCaseCreateInput,
  type EvalCaseSource,
  type EvalCaseUpdateInput,
  type EvalGateVerdict,
  type EvalItemDelta,
  type EvalItemStatus,
  type EvalOverview,
  type EvalRun,
  type EvalRunItem,
  type EvalRunStartInput,
  type EvalRunStartResult,
  type EvalRunSummary,
  type EvalRunTrigger,
  type TaskEvent,
  type TaskTrace,
  type TraceFailureKind,
} from './types';
import { TRACE_FAILURE_LABELS, buildTaskTrace } from './trace';
import {
  loadExecPolicy,
  runControlledExec,
  type ControlledExecResult,
  type ExecPolicy,
} from './sandbox';

// ---------------------------------------------------------------- 对外常量

/** 单条用例超时下限（毫秒）。 */
export const MIN_EVAL_TIMEOUT_MS = 5000;
/** 单条用例超时上限（毫秒）。 */
export const MAX_EVAL_TIMEOUT_MS = 600000;
/** 未指定/非法超时的默认值（毫秒）。 */
export const DEFAULT_EVAL_TIMEOUT_MS = 120000;
export const MAX_EVAL_COMMAND_LENGTH = 2000;
export const MAX_EVAL_TITLE_LENGTH = 120;
export const MAX_EVAL_DESCRIPTION_LENGTH = 2000;
/** outputExcerpt 的字符上限（含省略号）。 */
export const MAX_EVAL_OUTPUT_CHARS = 4000;
export const DEFAULT_EVAL_RUN_LIMIT = 20;
export const MAX_EVAL_RUN_LIMIT = 50;

/** 交给受控执行器的输出上限：比落库摘录宽，便于定位失败；最终仍由 sandbox 有界截断。 */
const EVAL_EXEC_MAX_OUTPUT = 16000;
/** 候选扫描：最多看最近多少个任务、输出多少个候选、每个候选保留多少条命令。 */
const MAX_CANDIDATE_SCAN_TASKS = 60;
const MAX_EVAL_CANDIDATES = 8;
const MAX_CANDIDATE_COMMANDS = 6;
/** error / verdictReason 这类说明文本的软上限。 */
const MAX_EVAL_ERROR_CHARS = 1000;

/** 受控执行函数签名（默认 runControlledExec；测试可注入等价桩）。 */
export type EvalExecFn = (opts: {
  command: string;
  cwd: string;
  timeoutMs: number;
  maxOutput: number;
  policy: ExecPolicy;
}) => Promise<ControlledExecResult>;

const FAILURE_KINDS: TraceFailureKind[] = [
  'budget_exceeded',
  'loop_detected',
  'rate_limited',
  'quota_exhausted',
  'approval_denied',
  'hook_blocked',
  'receipt_failed',
  'tests_failed',
  'review_failed',
  'model_error',
  'tool_error',
  'interrupted',
  'unknown',
];

export function isTraceFailureKind(value: unknown): value is TraceFailureKind {
  return typeof value === 'string' && (FAILURE_KINDS as string[]).includes(value);
}

// ---------------------------------------------------------------- 基础工具

function compareStr(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function clip(text: string, max: number): string {
  const s = String(text ?? '');
  if (s.length <= max) return s;
  return s.slice(0, Math.max(0, max - 1)) + '…';
}

function errorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message || err.name : typeof err === 'string' ? err : String(err);
  return clip(raw || '未知错误', 500);
}

/** 截断输出摘录：总长（含省略号）不超过 max。 */
export function truncateEvalOutput(text: string, max: number = MAX_EVAL_OUTPUT_CHARS): string {
  const s = typeof text === 'string' ? text : '';
  if (s.length <= max) return s;
  if (max <= 0) return '';
  return s.slice(0, max - 1) + '…';
}

/** 超时归一：非法/缺省 → 默认 120000；有限数值钳制到 5000..600000（整数）。 */
export function normalizeEvalTimeoutMs(value: unknown, fallback: number = DEFAULT_EVAL_TIMEOUT_MS): number {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN;
  if (!Number.isFinite(n)) return fallback;
  return Math.min(MAX_EVAL_TIMEOUT_MS, Math.max(MIN_EVAL_TIMEOUT_MS, Math.trunc(n)));
}

/** 运行列表条数：非法/缺省 → 默认 20；有限数值钳制到 1..50。 */
export function normalizeEvalRunLimit(value: unknown): number {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN;
  if (!Number.isFinite(n)) return DEFAULT_EVAL_RUN_LIMIT;
  return Math.min(MAX_EVAL_RUN_LIMIT, Math.max(1, Math.trunc(n)));
}

function requireWorkspace(store: WebStore, workspaceId: unknown) {
  if (typeof workspaceId !== 'string' || !workspaceId.trim()) {
    throw new BadRequestError('workspaceId 不能为空');
  }
  const id = workspaceId.trim();
  const workspace = store.getWorkspaceRow(id);
  if (!workspace) throw new NotFoundError('工作区不存在');
  return workspace;
}

// ---------------------------------------------------------------- cwd 校验（真实路径、必须仍在工作区内）

function stripLongPathPrefix(p: string): string {
  if (process.platform !== 'win32') return p;
  if (p.startsWith('\\\\?\\UNC\\')) return '\\\\' + p.slice(8);
  if (p.startsWith('\\\\?\\')) return p.slice(4);
  return p;
}

function isCaseInsensitiveFs(): boolean {
  return process.platform === 'win32' || process.platform === 'darwin';
}

function pathKey(p: string): string {
  const normalized = path.resolve(p);
  return isCaseInsensitiveFs() ? normalized.toLowerCase() : normalized;
}

function isInsideRoot(rootKey: string, candidateKey: string): boolean {
  if (candidateKey === rootKey) return true;
  const sep = path.sep;
  const prefix = rootKey.endsWith(sep) ? rootKey : rootKey + sep;
  return candidateKey.startsWith(prefix);
}

/**
 * 校验并规范化评测用例的 cwd：
 * - 只接受相对工作区根的路径（默认 '.'）；拒绝 NUL、绝对路径（含盘符/UNC/前导斜杠）与任何 `..` 段；
 * - 工作区根与目标目录都解析真实路径后再比较包含关系（符号链接逃逸会被拒绝）；
 * - 目标必须存在且是目录；
 * - 返回规范化 POSIX 相对路径（根为 '.'）与真实绝对路径。
 */
export function resolveEvalCwd(workspacePath: string, cwdInput: unknown): { cwd: string; abs: string } {
  if (cwdInput !== undefined && cwdInput !== null && typeof cwdInput !== 'string') {
    throw new BadRequestError('cwd 必须是字符串');
  }
  const raw = typeof cwdInput === 'string' ? cwdInput.trim() : '';
  if (raw.includes('\0')) throw new BadRequestError('cwd 不能包含空字符');
  if (raw) {
    if (raw.startsWith('/') || raw.startsWith('\\') || /^[A-Za-z]:/.test(raw) || path.isAbsolute(raw)) {
      throw new BadRequestError('cwd 必须是工作区内的相对路径');
    }
  }
  const segments = raw.split(/[\\/]+/).filter((seg) => seg !== '' && seg !== '.');
  if (segments.some((seg) => seg === '..')) {
    throw new BadRequestError('cwd 不能越出工作区（不允许 ..）');
  }

  const wsInput = typeof workspacePath === 'string' ? workspacePath.trim() : '';
  if (!wsInput) throw new BadRequestError('工作区目录不存在或不可访问');
  let wsReal: string;
  try {
    wsReal = stripLongPathPrefix(fs.realpathSync.native(wsInput));
  } catch {
    throw new BadRequestError('工作区目录不存在或不可访问');
  }
  try {
    if (!fs.statSync(wsReal).isDirectory()) throw new BadRequestError('工作区路径不是目录');
  } catch (err) {
    if (err instanceof BadRequestError) throw err;
    throw new BadRequestError('工作区目录不可访问');
  }

  const candidate = path.resolve(wsReal, ...segments);
  let real: string;
  try {
    real = stripLongPathPrefix(fs.realpathSync.native(candidate));
  } catch {
    throw new BadRequestError(`cwd 不存在：${raw || '.'}`);
  }
  let isDir = false;
  try {
    isDir = fs.statSync(real).isDirectory();
  } catch {
    isDir = false;
  }
  if (!isDir) throw new BadRequestError(`cwd 不是目录：${raw || '.'}`);

  const rootKey = pathKey(wsReal);
  const realKey = pathKey(real);
  if (!isInsideRoot(rootKey, realKey)) {
    throw new BadRequestError('cwd 越出工作区（符号链接或路径解析到工作区之外）');
  }

  const rel = path.relative(path.resolve(wsReal), path.resolve(real));
  const posixRel = rel === '' ? '.' : rel.split(path.sep).join('/');
  return { cwd: posixRel, abs: real };
}

// ---------------------------------------------------------------- 字段校验

function normalizeTitle(value: unknown): string {
  if (typeof value !== 'string') throw new BadRequestError('title 必须是字符串');
  const title = value.trim();
  if (!title) throw new BadRequestError('用例标题不能为空');
  if (title.length > MAX_EVAL_TITLE_LENGTH) {
    throw new BadRequestError(`用例标题过长（最多 ${MAX_EVAL_TITLE_LENGTH} 字符）`);
  }
  return title;
}

function normalizeCommand(value: unknown): string {
  if (typeof value !== 'string') throw new BadRequestError('command 必须是字符串');
  const command = value.trim();
  if (!command) throw new BadRequestError('命令不能为空');
  if (command.includes('\0')) throw new BadRequestError('命令不能包含空字符');
  if (command.length > MAX_EVAL_COMMAND_LENGTH) {
    throw new BadRequestError(`命令过长（最多 ${MAX_EVAL_COMMAND_LENGTH} 字符）`);
  }
  return command;
}

function normalizeDescription(value: unknown): string {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw new BadRequestError('description 必须是字符串');
  const description = value.trim();
  if (description.length > MAX_EVAL_DESCRIPTION_LENGTH) {
    throw new BadRequestError(`用例描述过长（最多 ${MAX_EVAL_DESCRIPTION_LENGTH} 字符）`);
  }
  return description;
}

// ---------------------------------------------------------------- 候选（失败任务里可沉淀的命令）

function extractCandidateCommands(events: TaskEvent[]): EvalCandidateCommand[] {
  const ranked: Array<EvalCandidateCommand & { rank: number; order: number }> = [];
  for (const e of events) {
    if (e.type !== 'test_result' && e.type !== 'command_run') continue;
    const payload: any = e.payload && typeof e.payload === 'object' ? e.payload : {};
    const rawCommand = payload.command;
    if (typeof rawCommand !== 'string') continue;
    const command = rawCommand.trim();
    if (!command) continue;
    const kind: EvalCandidateCommand['kind'] = e.type === 'test_result' ? 'test' : 'command';
    const status: EvalCandidateCommand['status'] = e.status === 'failed' ? 'failed' : e.status === 'done' ? 'done' : 'other';
    // 排序优先级：failed test > failed command > done test > done command > other。
    const rank = status === 'failed' ? (kind === 'test' ? 0 : 1) : status === 'done' ? (kind === 'test' ? 2 : 3) : 4;
    const eventTitle = typeof e.title === 'string' ? e.title.trim() : '';
    ranked.push({
      command,
      kind,
      status,
      title: eventTitle || command,
      at: e.endedAt ?? e.startedAt ?? 0,
      rank,
      order: ranked.length,
    });
  }
  ranked.sort((a, b) => a.rank - b.rank || a.order - b.order);
  const seen = new Set<string>();
  const out: EvalCandidateCommand[] = [];
  for (const item of ranked) {
    if (seen.has(item.command)) continue; // 按 command 精确去重，保留优先级最高的一次
    seen.add(item.command);
    out.push({ command: item.command, kind: item.kind, status: item.status, title: item.title, at: item.at });
    if (out.length >= MAX_CANDIDATE_COMMANDS) break;
  }
  return out;
}

/**
 * 从该工作区最近的失败/失败类暂停任务里提取可沉淀命令（最多 8 个候选，每个最多 6 条命令）。
 * 最近任务优先（updatedAt / lastMessageAt 倒序），最多扫描最近 60 个任务。
 */
export function buildEvalCandidates(
  store: WebStore,
  workspaceId: string,
  now?: number | { now?: number }
): EvalCandidate[] {
  const wsId = typeof workspaceId === 'string' ? workspaceId.trim() : '';
  if (!wsId) return [];
  let nowMs = Date.now();
  if (typeof now === 'number' && Number.isFinite(now)) nowMs = now;
  else if (now && typeof now === 'object' && typeof now.now === 'number' && Number.isFinite(now.now)) nowMs = now.now;

  const sessions = store
    .listTaskSessionRows()
    .filter((s) => s.workspaceId === wsId && s.kind === 'task')
    .sort(
      (a, b) =>
        b.updatedAt - a.updatedAt ||
        (b.lastMessageAt || 0) - (a.lastMessageAt || 0) ||
        compareStr(b.id, a.id)
    )
    .slice(0, MAX_CANDIDATE_SCAN_TASKS);

  const candidates: EvalCandidate[] = [];
  for (const session of sessions) {
    if (candidates.length >= MAX_EVAL_CANDIDATES) break;
    let trace: TaskTrace;
    try {
      trace = buildTaskTrace(store, session.id, { now: nowMs });
    } catch {
      continue; // 单个任务 Trace 推导失败不影响其它候选
    }
    const failing = trace.outcome === 'failed' || (trace.outcome === 'paused' && trace.failureKind != null);
    if (!failing || !trace.failureKind) continue;
    const events = store.listTaskEvents(session.id);
    const commands = extractCandidateCommands(events);
    if (commands.length === 0) continue;
    let latestEventAt = 0;
    for (const e of events) {
      const t = e.endedAt ?? e.startedAt ?? 0;
      if (t > latestEventAt) latestEventAt = t;
    }
    const failureKind = trace.failureKind;
    candidates.push({
      taskId: session.id,
      taskTitle: trace.title || session.title || '',
      failureKind,
      failureLabel: TRACE_FAILURE_LABELS[failureKind] ?? failureKind,
      failureSummary: trace.failureSummary ?? null,
      at: trace.endedAt ?? latestEventAt ?? 0,
      commands,
    });
  }
  return candidates;
}

// ---------------------------------------------------------------- 运行 / 基线读取

/** 读取一次运行（含逐条 items）；不存在抛 NotFoundError。 */
export function getEvalRun(store: WebStore, runId: string): EvalRun {
  const id = typeof runId === 'string' ? runId.trim() : '';
  if (!id) throw new NotFoundError('评测运行不存在');
  const summary = store.getEvalRunSummary(id);
  if (!summary) throw new NotFoundError('评测运行不存在');
  return { ...summary, items: store.listEvalRunItems(id) };
}

interface EffectiveBaseline {
  source: EvalBaselineSource;
  runId: string | null;
  pinned: EvalBaseline | null;
}

/**
 * 解析当前有效基线：pinned 行有效（运行存在、同工作区、completed）→ pinned；
 * 否则最近一次 completed → previous；否则 none。失效的 pinned 行会被清理，避免界面与运行口径不一致。
 * 注意：这只看「已经存在」的运行，因此在插入新运行之前调用即满足「严格早于本次」。
 */
function resolveEffectiveBaseline(store: WebStore, workspaceId: string): EffectiveBaseline {
  let pinned = store.getEvalBaseline(workspaceId);
  if (pinned) {
    const run = store.getEvalRunSummary(pinned.runId);
    if (run && run.workspaceId === workspaceId && run.status === 'completed') {
      return { source: 'pinned', runId: run.id, pinned };
    }
    // 钉住的运行已失效（被删除/不是 completed/跨工作区）：回退并清理陈旧钉住记录。
    try {
      store.deleteEvalBaseline(workspaceId);
    } catch {
      /* 清理失败不阻断解析；仍回退到 previous/none */
    }
    pinned = null;
  }
  const latest = store.getLatestCompletedEvalRun(workspaceId);
  if (latest) return { source: 'previous', runId: latest.id, pinned: null };
  return { source: 'none', runId: null, pinned: null };
}

/**
 * 把一次已完成的运行钉为基线。工作区不存在 → NotFoundError；
 * 运行不存在 / 不属于该工作区 / 尚未 completed → BadRequestError。
 */
export function setEvalBaseline(store: WebStore, workspaceId: string, runId: string, now: number = Date.now()): EvalBaseline {
  const workspace = requireWorkspace(store, workspaceId);
  const rid = typeof runId === 'string' ? runId.trim() : '';
  if (!rid) throw new BadRequestError('runId 不能为空');
  const run = store.getEvalRunSummary(rid);
  if (!run) throw new BadRequestError('基线运行不存在，无法设为基线');
  if (run.workspaceId !== workspace.id) throw new BadRequestError('基线运行不属于该工作区，无法设为基线');
  if (run.status !== 'completed') {
    throw new BadRequestError(`只有已完成的运行才能设为基线（当前状态：${run.status}）`);
  }
  const setAt = typeof now === 'number' && Number.isFinite(now) ? now : Date.now();
  const baseline: EvalBaseline = { workspaceId: workspace.id, runId: run.id, setAt };
  store.upsertEvalBaseline(baseline);
  return baseline;
}

/** 清除基线（幂等）；工作区不存在 → NotFoundError。 */
export function clearEvalBaseline(store: WebStore, workspaceId: string): { ok: true } {
  const workspace = requireWorkspace(store, workspaceId);
  store.deleteEvalBaseline(workspace.id);
  return { ok: true };
}

// ---------------------------------------------------------------- 运行判定

function computeEvalDelta(hasBaseline: boolean, baselineStatus: EvalItemStatus | null, current: EvalItemStatus): EvalItemDelta {
  if (!hasBaseline) return 'unknown';
  if (baselineStatus === null) return 'new';
  if (baselineStatus === 'passed') return current === 'passed' ? 'same' : 'regression';
  return current === 'passed' ? 'fixed' : 'same';
}

interface EvalTally {
  total: number;
  passed: number;
  failed: number;
  error: number;
  skipped: number;
  regressions: number;
  fixed: number;
  same: number;
  newCases: number;
}

function tallyEvalItems(items: EvalRunItem[]): EvalTally {
  const t: EvalTally = { total: items.length, passed: 0, failed: 0, error: 0, skipped: 0, regressions: 0, fixed: 0, same: 0, newCases: 0 };
  for (const it of items) {
    if (it.status === 'passed') t.passed += 1;
    else if (it.status === 'failed') t.failed += 1;
    else if (it.status === 'error') t.error += 1;
    else t.skipped += 1;
    if (it.delta === 'regression') t.regressions += 1;
    else if (it.delta === 'fixed') t.fixed += 1;
    else if (it.delta === 'same') t.same += 1;
    else if (it.delta === 'new') t.newCases += 1;
  }
  return t;
}

/** 升级回归门结论：无基线 → inconclusive；有回归 → blocked；否则 pass。 */
export function evaluateEvalGate(
  items: EvalRunItem[],
  baselineRunId: string | null,
  baselineSource: EvalBaselineSource,
  tally: EvalTally = tallyEvalItems(items)
): { verdict: EvalGateVerdict; reason: string } {
  if (baselineSource === 'none' || !baselineRunId) {
    return {
      verdict: 'inconclusive',
      reason: '尚无基线：本次运行没有可对比的基线，无法判断回归；可先将一次已完成的运行设为基线，再运行升级回归门',
    };
  }
  if (tally.regressions > 0) {
    const regressed = items.filter((it) => it.delta === 'regression');
    const titles = regressed.slice(0, 3).map((it) => clip(it.title || it.caseId, 30));
    const more = regressed.length > titles.length ? ` 等 ${regressed.length} 项` : '';
    return {
      verdict: 'blocked',
      reason: `检测到 ${tally.regressions} 个回归（基线通过、本次未通过）：${titles.join('、')}${more}`,
    };
  }
  return {
    verdict: 'pass',
    reason: `无回归：${tally.passed}/${tally.total} 通过，${tally.fixed} 修复，${tally.same} 持平，${tally.newCases} 新用例`,
  };
}

// ---------------------------------------------------------------- Overview

/** 工作区评测总览：用例（含最近结果）、候选、最近运行与最新运行明细、有效基线与统计。 */
export function buildEvalOverview(
  store: WebStore,
  workspaceId: string,
  opts: { runLimit?: number; now?: number } = {}
): EvalOverview {
  const workspace = requireWorkspace(store, workspaceId);
  const now = typeof opts.now === 'number' && Number.isFinite(opts.now) ? opts.now : Date.now();
  const runLimit = normalizeEvalRunLimit(opts.runLimit);
  const wsId = workspace.id;

  const records = store.listEvalCaseRecords(wsId);
  const latestByCase = store.getLatestCompletedEvalItemsByCase(wsId);
  const cases: EvalCase[] = records.map((rec) => {
    const last = latestByCase.get(rec.id);
    return {
      ...rec,
      lastStatus: last ? last.status : null,
      lastRunId: last ? last.runId : null,
      lastRunAt: last ? last.runAt : null,
    };
  });

  const runs = store.listEvalRunSummaries(wsId, runLimit);
  let latestRun: EvalRun | null = null;
  if (runs.length > 0) {
    const head = runs[0];
    latestRun = { ...head, items: store.listEvalRunItems(head.id) };
  }

  const baseline = resolveEffectiveBaseline(store, wsId);

  const totals: EvalOverview['totals'] = { cases: cases.length, enabled: 0, passed: 0, failed: 0, error: 0, neverRun: 0 };
  for (const c of cases) {
    if (c.enabled) totals.enabled += 1;
    if (c.lastStatus === 'passed') totals.passed += 1;
    else if (c.lastStatus === 'failed') totals.failed += 1;
    else if (c.lastStatus === 'error') totals.error += 1;
    else if (c.lastStatus === null) totals.neverRun += 1;
  }

  const candidates = buildEvalCandidates(store, wsId, now);

  return {
    workspaceId: wsId,
    workspaceName: workspace.name,
    workspacePath: workspace.path,
    generatedAt: now,
    cases,
    candidates,
    runs,
    latestRun,
    pinnedBaselineRunId: baseline.pinned ? baseline.pinned.runId : null,
    pinnedBaselineSetAt: baseline.pinned ? baseline.pinned.setAt : null,
    effectiveBaselineRunId: baseline.runId,
    baselineSource: baseline.source,
    totals,
  };
}

// ---------------------------------------------------------------- 服务

export interface EvalServiceOptions {
  exec?: EvalExecFn;
  now?: () => number;
  /** 变更回调（路由层用来广播 SSE 失效）；后台运行完成/失败也会触发。 */
  onChange?: (workspaceId: string) => void;
}

export class EvalService {
  private readonly store: WebStore;
  private readonly exec: EvalExecFn;
  private readonly now: () => number;
  private onChange?: (workspaceId: string) => void;
  /** 本进程内正在后台执行的运行；waitForRun 用它等待收口。 */
  private readonly pending = new Map<string, Promise<void>>();
  private readonly pendingWorkspace = new Map<string, string>();
  /** 同工作区并发启动闸门（数据库里 running 行同样生效）。 */
  private readonly activeByWorkspace = new Set<string>();

  constructor(store: WebStore, opts: EvalServiceOptions = {}) {
    this.store = store;
    this.exec = opts.exec ?? runControlledExec;
    this.now = opts.now ?? (() => Date.now());
    this.onChange = opts.onChange;
  }

  /** 路由层注入广播监听（也覆盖外部传入的 evalService 实例）。 */
  setChangeListener(listener?: (workspaceId: string) => void): void {
    this.onChange = listener;
  }

  private notify(workspaceId: string): void {
    try {
      this.onChange?.(workspaceId);
    } catch {
      /* 广播失败不影响已持久化的结果 */
    }
  }

  listOverview(workspaceId: string, opts?: { runLimit?: number }): EvalOverview {
    return buildEvalOverview(this.store, workspaceId, { runLimit: opts?.runLimit, now: this.now() });
  }

  async createCase(input: EvalCaseCreateInput): Promise<EvalCase> {
    const raw: any = input;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new BadRequestError('请求体必须是对象');
    const workspace = requireWorkspace(this.store, raw.workspaceId);

    const title = normalizeTitle(raw.title);
    const command = normalizeCommand(raw.command);
    const description = normalizeDescription(raw.description);
    const timeoutMs = normalizeEvalTimeoutMs(raw.timeoutMs, DEFAULT_EVAL_TIMEOUT_MS);
    const { cwd } = resolveEvalCwd(workspace.path, raw.cwd);

    let source: EvalCaseSource = 'manual';
    if (raw.source !== undefined && raw.source !== null) {
      if (raw.source !== 'trace' && raw.source !== 'manual') {
        throw new BadRequestError("source 只能是 'trace' 或 'manual'");
      }
      source = raw.source;
    }

    let taskId: string | null = null;
    let failureKind: TraceFailureKind | null = null;
    if (source === 'trace') {
      const tid = typeof raw.taskId === 'string' ? raw.taskId.trim() : '';
      if (!tid) throw new BadRequestError('trace 来源必须提供 taskId');
      const task = this.store.getSessionRow(tid);
      if (!task || task.kind !== 'task' || task.workspaceId !== workspace.id) {
        throw new BadRequestError('taskId 必须是该工作区内的任务');
      }
      taskId = task.id;
      // 失败归因优先由任务 Trace 推导；拿不到时允许输入合法枚举值兜底（仅 trace 来源传入的值生效）。
      let derived: TraceFailureKind | null = null;
      try {
        derived = buildTaskTrace(this.store, task.id, { now: this.now() }).failureKind;
      } catch {
        derived = null;
      }
      failureKind = derived ?? (isTraceFailureKind(raw.failureKind) ? raw.failureKind : null);
    }

    const now = this.now();
    const record: EvalCaseRecord = {
      id: `eval-${uuid()}`,
      workspaceId: workspace.id,
      taskId,
      title,
      description,
      command,
      cwd,
      timeoutMs,
      source,
      failureKind,
      enabled: true,
      createdAt: now,
      updatedAt: now,
    };
    this.store.insertEvalCase(record);
    this.notify(workspace.id);
    return { ...record, lastStatus: null, lastRunId: null, lastRunAt: null };
  }

  async updateCase(id: string, patch: EvalCaseUpdateInput): Promise<EvalCase> {
    const caseId = typeof id === 'string' ? id.trim() : '';
    const current = caseId ? this.store.getEvalCaseRecord(caseId) : null;
    if (!current) throw new NotFoundError('用例不存在');
    const p: any = patch;
    if (!p || typeof p !== 'object' || Array.isArray(p)) throw new BadRequestError('请求体必须是对象');

    const next: EvalCaseRecord = { ...current };
    if (p.title !== undefined) next.title = normalizeTitle(p.title);
    if (p.description !== undefined) next.description = normalizeDescription(p.description);
    if (p.command !== undefined) next.command = normalizeCommand(p.command);
    if (p.timeoutMs !== undefined) next.timeoutMs = normalizeEvalTimeoutMs(p.timeoutMs, DEFAULT_EVAL_TIMEOUT_MS);
    if (p.enabled !== undefined) {
      if (typeof p.enabled !== 'boolean') throw new BadRequestError('enabled 必须是布尔值');
      next.enabled = p.enabled;
    }
    if (p.cwd !== undefined) {
      const workspace = this.store.getWorkspaceRow(current.workspaceId);
      if (!workspace) throw new NotFoundError('工作区不存在');
      next.cwd = resolveEvalCwd(workspace.path, p.cwd).cwd;
    }
    next.updatedAt = this.now();
    this.store.updateEvalCase(next);

    const latest = this.store.getLatestCompletedEvalItemsByCase(current.workspaceId).get(current.id);
    this.notify(current.workspaceId);
    return {
      ...next,
      lastStatus: latest ? latest.status : null,
      lastRunId: latest ? latest.runId : null,
      lastRunAt: latest ? latest.runAt : null,
    };
  }

  /** 删除用例（只删用例本身；历史运行里的 items 快照保留）。 */
  async deleteCase(id: string): Promise<{ ok: true }> {
    const caseId = typeof id === 'string' ? id.trim() : '';
    const current = caseId ? this.store.getEvalCaseRecord(caseId) : null;
    if (!current) throw new NotFoundError('用例不存在');
    this.store.deleteEvalCase(current.id);
    this.notify(current.workspaceId);
    return { ok: true };
  }

  /**
   * 启动一次运行：解析有效基线、写入 running 运行与用例快照后立刻返回，命令在后台顺序执行。
   * 同一工作区已有 running 运行时抛 ConflictError；没有启用用例时抛 BadRequestError。
   */
  async startRun(input: EvalRunStartInput): Promise<EvalRunStartResult> {
    const raw: any = input;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new BadRequestError('请求体必须是对象');
    const workspace = requireWorkspace(this.store, raw.workspaceId);

    let trigger: EvalRunTrigger = 'manual';
    if (raw.trigger !== undefined && raw.trigger !== null) {
      if (raw.trigger !== 'manual' && raw.trigger !== 'gate') {
        throw new BadRequestError("trigger 只能是 'manual' 或 'gate'");
      }
      trigger = raw.trigger;
    }

    if (this.store.hasRunningEvalRun(workspace.id) || this.activeByWorkspace.has(workspace.id)) {
      throw new ConflictError('该工作区已有正在运行的回归评测，请等待完成后再启动');
    }

    const cases = this.store
      .listEvalCaseRecords(workspace.id)
      .filter((c) => c.enabled)
      .sort((a, b) => a.createdAt - b.createdAt || compareStr(a.id, b.id));
    if (cases.length === 0) throw new BadRequestError('没有启用的评测用例，无法启动运行');

    // 基线必须在插入本次运行之前解析（此时库里所有 completed 运行都严格早于本次）。
    const baseline = resolveEffectiveBaseline(this.store, workspace.id);
    const baselineItems = new Map<string, EvalItemStatus>();
    if (baseline.runId) {
      for (const item of this.store.listEvalRunItems(baseline.runId)) baselineItems.set(item.caseId, item.status);
    }

    const now = this.now();
    const runId = `evalrun-${uuid()}`;
    const run: EvalRunSummary = {
      id: runId,
      workspaceId: workspace.id,
      trigger,
      status: 'running',
      startedAt: now,
      endedAt: null,
      durationMs: null,
      total: cases.length,
      passed: 0,
      failed: 0,
      error: 0,
      skipped: cases.length,
      passRate: null,
      baselineRunId: baseline.runId,
      baselineSource: baseline.source,
      regressions: 0,
      fixed: 0,
      same: 0,
      newCases: 0,
      verdict: 'inconclusive',
      verdictReason: '运行中：尚未得出结论',
    };
    const items: Array<EvalRunItem & { timeoutMs: number }> = cases.map((c, position) => {
      const inBaseline = baseline.runId !== null && baselineItems.has(c.id);
      return {
        caseId: c.id,
        title: c.title,
        command: c.command,
        cwd: c.cwd,
        status: 'skipped' as EvalItemStatus,
        exitCode: null,
        durationMs: null,
        outputExcerpt: '',
        error: null,
        baselineStatus: inBaseline ? baselineItems.get(c.id)! : null,
        delta: baseline.runId === null ? 'unknown' : inBaseline ? 'unknown' : 'new',
        position,
        timeoutMs: c.timeoutMs,
      };
    });
    this.store.insertEvalRun(run, items);

    // 同步占位后再排入后台：同一 tick 内的第二次 startRun 会被 409 拒绝。
    this.activeByWorkspace.add(workspace.id);
    const task = Promise.resolve()
      .then(() => this.executeRun(runId))
      .catch(() => {
        /* 收口逻辑已在 executeRun 内部完成；这里只避免未处理拒绝 */
      });
    this.pending.set(runId, task);
    this.pendingWorkspace.set(runId, workspace.id);

    return { runId, run };
  }

  async getRun(id: string): Promise<EvalRun> {
    return getEvalRun(this.store, id);
  }

  /** 等待运行收敛（测试/内部用）；已结束则直接读库返回，不存在抛 NotFoundError。 */
  async waitForRun(id: string): Promise<EvalRun> {
    const runId = typeof id === 'string' ? id.trim() : '';
    const existing = getEvalRun(this.store, runId);
    if (existing.status !== 'running') return existing;
    const pending = this.pending.get(runId);
    if (pending) {
      try {
        await pending;
      } catch {
        /* executeRun 已尽力收口 */
      }
    }
    return getEvalRun(this.store, runId);
  }

  async setBaseline(workspaceId: string, runId: string): Promise<EvalBaseline> {
    const baseline = setEvalBaseline(this.store, workspaceId, runId, this.now());
    this.notify(baseline.workspaceId);
    return baseline;
  }

  async clearBaseline(workspaceId: string): Promise<{ ok: true }> {
    const workspace = requireWorkspace(this.store, workspaceId);
    const result = clearEvalBaseline(this.store, workspace.id);
    this.notify(workspace.id);
    return result;
  }

  /** 是否有运行中的评测（可按工作区过滤）；用于健康检查与并发断言。 */
  isRunning(workspaceId?: string): boolean {
    const wsId = typeof workspaceId === 'string' && workspaceId.trim() ? workspaceId.trim() : null;
    return this.store.hasRunningEvalRun(wsId);
  }

  // ------------------------------------------------------------ 后台执行

  private async executeRun(runId: string): Promise<void> {
    try {
      const run = this.store.getEvalRunSummary(runId);
      if (!run || run.status !== 'running') return;
      try {
        await this.runItems(run);
      } catch (err) {
        this.failRun(run, err);
      }
    } finally {
      this.pending.delete(runId);
      const wsId = this.pendingWorkspace.get(runId);
      this.pendingWorkspace.delete(runId);
      if (wsId) {
        this.activeByWorkspace.delete(wsId);
        this.notify(wsId);
      }
    }
  }

  private async runItems(run: EvalRunSummary): Promise<void> {
    const runId = run.id;
    const items = this.store.listEvalRunItems(runId);
    const hasBaseline = run.baselineRunId !== null;
    const baselineItems = new Map<string, EvalItemStatus>();
    if (run.baselineRunId) {
      for (const b of this.store.listEvalRunItems(run.baselineRunId)) baselineItems.set(b.caseId, b.status);
    }
    const timeouts = this.store.getEvalRunItemTimeouts(runId);

    const finalItems: EvalRunItem[] = [];
    for (const item of items) {
      const baselineStatus = hasBaseline && baselineItems.has(item.caseId) ? baselineItems.get(item.caseId)! : null;
      const timeoutMs = timeouts.get(item.caseId) ?? DEFAULT_EVAL_TIMEOUT_MS;
      const outcome = await this.executeItem(run, item, timeoutMs);
      const status = outcome.status ?? 'error';
      const delta = computeEvalDelta(hasBaseline, baselineStatus, status);
      const patch: Partial<EvalRunItem> = {
        status,
        exitCode: outcome.exitCode ?? null,
        durationMs: outcome.durationMs ?? null,
        outputExcerpt: outcome.outputExcerpt ?? '',
        error: outcome.error ?? null,
        baselineStatus,
        delta,
      };
      // 先写库：写失败按运行器级异常处理（外层 catch → failed），未落库的结果不计入通过数。
      this.store.updateEvalRunItem(runId, item.caseId, patch);
      finalItems.push({ ...item, ...patch } as EvalRunItem);
    }

    const endedAt = this.now();
    const tally = tallyEvalItems(finalItems);
    const gate = evaluateEvalGate(finalItems, run.baselineRunId, run.baselineSource, tally);
    this.store.updateEvalRun(runId, {
      status: 'completed',
      endedAt,
      durationMs: Math.max(0, endedAt - run.startedAt),
      total: tally.total,
      passed: tally.passed,
      failed: tally.failed,
      error: tally.error,
      skipped: tally.skipped,
      passRate: tally.total > 0 ? tally.passed / tally.total : null,
      regressions: tally.regressions,
      fixed: tally.fixed,
      same: tally.same,
      newCases: tally.newCases,
      verdict: gate.verdict,
      verdictReason: gate.reason,
    });
  }

  /** 运行器级异常：标 failed / inconclusive，尽量保留已经落库的执行统计，未执行的保持 skipped。 */
  private failRun(run: EvalRunSummary, err: unknown): void {
    const runId = run.id;
    const endedAt = this.now();
    let items: EvalRunItem[] = [];
    let loaded = false;
    try {
      items = this.store.listEvalRunItems(runId);
      loaded = true;
    } catch {
      items = [];
    }
    const tally = tallyEvalItems(items);
    const total = loaded ? tally.total : run.total;
    const skipped = loaded ? tally.skipped : run.total;
    this.store.updateEvalRun(runId, {
      status: 'failed',
      endedAt,
      durationMs: Math.max(0, endedAt - run.startedAt),
      total,
      passed: tally.passed,
      failed: tally.failed,
      error: tally.error,
      skipped,
      passRate: total > 0 ? tally.passed / total : null,
      regressions: tally.regressions,
      fixed: tally.fixed,
      same: tally.same,
      newCases: tally.newCases,
      verdict: 'inconclusive',
      verdictReason: `运行失败：${errorMessage(err)}`,
    });
  }

  /**
   * 执行单条快照用例。任何可预期错误都收敛成 status='error' 的结果，不向外抛出；
   * 每次实际调用 exec 之后写一条 exec_audit（审计写入失败不影响结果）。
   */
  private async executeItem(run: EvalRunSummary, item: EvalRunItem, timeoutMs: number): Promise<Partial<EvalRunItem>> {
    const errorOutcome = (message: string, extra: Partial<EvalRunItem> = {}): Partial<EvalRunItem> => ({
      status: 'error',
      exitCode: null,
      durationMs: null,
      outputExcerpt: '',
      error: clip(message, MAX_EVAL_ERROR_CHARS),
      ...extra,
    });

    // 运行前重新校验工作区与 cwd：工作区被删、目录被删或路径逃出工作区时不执行命令。
    const workspace = this.store.getWorkspaceRow(run.workspaceId);
    if (!workspace) return errorOutcome('工作区不存在或已被删除，未执行命令');
    let resolved: { cwd: string; abs: string };
    try {
      resolved = resolveEvalCwd(workspace.path, item.cwd);
    } catch (err) {
      return errorOutcome(`工作目录无效，未执行命令：${errorMessage(err)}`);
    }

    let policy: ExecPolicy;
    try {
      policy = loadExecPolicy(this.store);
    } catch (err) {
      return errorOutcome(`无法加载执行策略，未执行命令：${errorMessage(err)}`);
    }

    const startedAt = this.now();
    let result: ControlledExecResult;
    try {
      result = await this.exec({
        command: item.command,
        cwd: resolved.abs,
        timeoutMs,
        maxOutput: EVAL_EXEC_MAX_OUTPUT,
        policy,
      });
    } catch (err) {
      const durationMs = Math.max(0, this.now() - startedAt);
      // 执行器抛错也算一次实际调用：尽力写审计，但不影响本条结果。
      try {
        this.store.insertExecAudit({
          command: item.command,
          backend: 'local',
          exitCode: null,
          durationMs,
          timedOut: false,
          workspaceId: run.workspaceId,
          taskId: null,
        });
      } catch {
        /* ignore audit failure */
      }
      return errorOutcome(`命令执行异常：${errorMessage(err)}`, { durationMs });
    }
    const finishedAt = this.now();

    const meta: any = result && typeof result === 'object' && result.metadata ? result.metadata : {};
    const exitCode = typeof meta.exitCode === 'number' && Number.isFinite(meta.exitCode) ? meta.exitCode : null;
    const durationMs =
      typeof meta.durationMs === 'number' && Number.isFinite(meta.durationMs)
        ? Math.max(0, meta.durationMs)
        : Math.max(0, finishedAt - startedAt);
    const timedOut = !!meta.timedOut;
    const success = !!(result && result.success);
    const stdout = typeof result?.stdout === 'string' ? result.stdout : '';
    const stderr = typeof result?.stderr === 'string' ? result.stderr : '';
    const rawError = typeof result?.error === 'string' ? result.error.trim() : '';

    let status: EvalItemStatus;
    let error: string | null = null;
    if (timedOut) {
      status = 'error';
      error = `命令执行超时（${timeoutMs}ms）`;
    } else if (success && exitCode === 0) {
      status = 'passed';
      error = null;
    } else if (exitCode !== null && exitCode !== 0) {
      status = 'failed';
      error = rawError ? `命令以退出码 ${exitCode} 结束：${rawError}` : `命令以退出码 ${exitCode} 结束`;
    } else {
      status = 'error';
      error = rawError || (success ? '命令执行结果缺少退出码' : '命令执行失败且未返回退出码');
    }

    const outputExcerpt = truncateEvalOutput([stdout, stderr, rawError].filter((s) => s.length > 0).join('\n'), MAX_EVAL_OUTPUT_CHARS);

    // 每次实际调用 exec 后写 exec_audit；审计失败不得影响评测结果。
    try {
      this.store.insertExecAudit({
        command: item.command,
        backend: typeof meta.backend === 'string' && meta.backend ? meta.backend : 'local',
        exitCode,
        durationMs,
        timedOut,
        workspaceId: run.workspaceId,
        taskId: null,
      });
    } catch {
      /* ignore audit failure */
    }

    return {
      status,
      exitCode,
      durationMs,
      outputExcerpt,
      error: error === null ? null : clip(error, MAX_EVAL_ERROR_CHARS),
    };
  }
}
