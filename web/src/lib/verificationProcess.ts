/**
 * 「验证过程」查看器纯逻辑：review 轮次配对 + 验证子代理事件流归约/摘要格式化。
 * 不依赖 React / DOM，便于在 src/web/__tests__ 下直接单测。
 */
import type { SessionEvent, TaskRun, UiMessage, VerificationRecord } from '../types';
import { sortNewestFirst } from './verification';
import type { ToolProgress, ToolProgressEvent } from './toolProgress';

// ------------------------------------------------------------------ 轮次配对

export interface ReviewArtifactLike {
  id: string;
  createdAt: number;
  record: VerificationRecord | null;
}

export type ReviewRoundOutcome = 'running' | 'passed' | 'failed' | 'stopped';

export interface ReviewRound<A extends ReviewArtifactLike = ReviewArtifactLike> {
  run: TaskRun;
  artifact: A | null;
  /** 展示用轮次：优先结构化验证记录的 round，缺失时按运行先后尝试编号。 */
  round: number;
  outcome: ReviewRoundOutcome;
}

/** 产物创建时间与运行区间的容差（record_verification 落产物到 updateTaskRun 之间只差毫秒级）。 */
const ARTIFACT_MATCH_TOLERANCE_MS = 5000;

function roundOutcome(run: TaskRun, record: VerificationRecord | null): ReviewRoundOutcome {
  if (run.status === 'running') return 'running';
  if (run.status === 'stopped') return 'stopped';
  if (record) return record.passed ? 'passed' : 'failed';
  return run.status === 'completed' ? 'passed' : 'failed';
}

/**
 * 把 review 运行与验证结论产物配对并按轮次列出（最新在前）。
 * 配对规则：产物 createdAt 落在运行 [startedAt - 容差, finishedAt + 容差] 内（运行中则无上界），
 * 多个候选取离运行结束时间最近的一个；每个产物只归属一轮。配对不上时 artifact 为 null。
 */
export function buildReviewRounds<A extends ReviewArtifactLike>(
  runs: readonly TaskRun[],
  artifacts: readonly A[],
): ReviewRound<A>[] {
  const reviewRuns = runs
    .filter((r) => r.kind === 'review')
    .slice()
    .sort((a, b) => a.startedAt - b.startedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const remaining = artifacts.slice().sort((a, b) => a.createdAt - b.createdAt);
  const out: ReviewRound<A>[] = [];
  reviewRuns.forEach((run, index) => {
    const lo = run.startedAt - ARTIFACT_MATCH_TOLERANCE_MS;
    const hi = run.finishedAt != null ? run.finishedAt + ARTIFACT_MATCH_TOLERANCE_MS : Number.POSITIVE_INFINITY;
    const ref = run.finishedAt != null ? run.finishedAt : run.startedAt;
    let bestIdx = -1;
    let bestDist = Number.POSITIVE_INFINITY;
    remaining.forEach((a, i) => {
      if (a.createdAt < lo || a.createdAt > hi) return;
      const dist = Math.abs(a.createdAt - ref);
      if (dist < bestDist) {
        bestDist = dist;
        bestIdx = i;
      }
    });
    const artifact = bestIdx >= 0 ? remaining.splice(bestIdx, 1)[0] : null;
    const record = artifact?.record ?? null;
    const recRound = record && Number.isFinite(record.round) && record.round >= 1 ? Math.floor(record.round) : null;
    out.push({ run, artifact, round: recRound ?? index + 1, outcome: roundOutcome(run, record) });
  });
  return sortNewestFirst(
    out.map((r) => ({ id: r.run.id, r })),
    (x) => x.r.run.startedAt,
  ).map((x) => x.r);
}

const OUTCOME_LABEL: Record<ReviewRoundOutcome, string> = {
  running: '验证中',
  passed: '通过',
  failed: '未通过',
  stopped: '已停止',
};

export function reviewOutcomeLabel(outcome: ReviewRoundOutcome): string {
  return OUTCOME_LABEL[outcome] ?? outcome;
}

// ------------------------------------------------------------------ 摘要格式化

/** 单行化并截断：换行/连续空白压成单个空格，超长加省略号。 */
export function compactLine(text: string | null | undefined, maxLen = 160): string {
  const flat = String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!flat) return '';
  return flat.length > maxLen ? `${flat.slice(0, maxLen)}…` : flat;
}

const ARG_KEY_PRIORITY: Array<[RegExp, string[]]> = [
  [/^bash$|^exec$|^shell$/, ['command', 'description']],
  [/^(read|write|edit)$/, ['file_path', 'path', 'offset', 'limit']],
  [/^(glob|grep)$/, ['pattern', 'path', 'glob', 'include']],
];

function stringifyArg(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (value && typeof value === 'object') {
    try {
      return JSON.stringify(value);
    } catch {
      return '';
    }
  }
  return '';
}

/** 工具参数摘要：按工具类型挑关键字段，拼成「key: 值 · key: 值」单行；解析失败退回原文截断。 */
export function summarizeToolArgs(
  toolName: string | null | undefined,
  rawArgs: string | null | undefined,
  maxLen = 140,
): string {
  const raw = String(rawArgs ?? '').trim();
  if (!raw) return '';
  let args: Record<string, unknown> | null = null;
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) args = parsed as Record<string, unknown>;
  } catch {
    args = null;
  }
  if (!args) return compactLine(raw, maxLen);
  const name = String(toolName ?? '').trim();
  const keys = ARG_KEY_PRIORITY.find(([re]) => re.test(name))?.[1] ?? [];
  const parts: string[] = [];
  const push = (key: string) => {
    if (parts.length >= 2) return;
    const text = compactLine(stringifyArg(args?.[key]), maxLen).trim();
    if (text) parts.push(`${key}: ${text}`);
  };
  for (const key of keys) push(key);
  if (parts.length === 0) {
    for (const [key, value] of Object.entries(args)) {
      if (typeof value === 'string' && value.trim()) push(key);
      if (parts.length >= 2) break;
    }
  }
  const joined = parts.join(' · ');
  return joined ? compactLine(joined, maxLen) : compactLine(raw, maxLen);
}

/** 工具结果 / 报错摘要：压成单行并限长。 */
export function summarizeToolResult(text: string | null | undefined, maxLen = 220): string {
  return compactLine(text, maxLen);
}

/** 工具耗时：<1s → 850ms；<60s → 12.3s；≥60s → 2m05s。非法值返回空串。 */
export function formatToolDuration(ms: number | null | undefined): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const total = Math.floor(ms / 1000);
  return `${Math.floor(total / 60)}m${String(total % 60).padStart(2, '0')}s`;
}

// ------------------------------------------------------------------ 事件流归约

export type VerificationEntry =
  | { kind: 'iteration'; key: string; iteration: number }
  | {
      kind: 'tool';
      key: string;
      toolId: string;
      name: string;
      argsSummary: string;
      status: 'running' | 'done' | 'error';
      resultSummary: string;
      durationMs: number | null;
      progress: ToolProgress | null;
    }
  | { kind: 'text'; key: string; text: string; streaming: boolean };

export interface VerificationProcessState {
  entries: VerificationEntry[];
  iteration: number;
  runEnded: boolean;
  runStatus: 'completed' | 'stopped' | 'error' | null;
  /** 服务端缓冲已裁剪、无法完整回放。 */
  truncated: boolean;
  /** 已收到的有效事件数（含被忽略的非过程事件）。 */
  eventCount: number;
  nextKey: number;
}

const MAX_ENTRIES = 600;

export function createVerificationProcessState(): VerificationProcessState {
  return { entries: [], iteration: 0, runEnded: false, runStatus: null, truncated: false, eventCount: 0, nextKey: 0 };
}

function capEntries(entries: VerificationEntry[]): VerificationEntry[] {
  return entries.length > MAX_ENTRIES ? entries.slice(entries.length - MAX_ENTRIES) : entries;
}

function finalizeStreaming(entries: VerificationEntry[]): VerificationEntry[] {
  const last = entries[entries.length - 1];
  if (!last || last.kind !== 'text' || !last.streaming) return entries;
  if (!last.text.trim()) return entries.slice(0, -1);
  return [...entries.slice(0, -1), { ...last, streaming: false }];
}

function sanitizeProgress(evt: ToolProgressEvent): ToolProgress | null {
  const out: ToolProgress = {};
  if (typeof evt.round === 'number' && Number.isFinite(evt.round) && evt.round >= 1) out.round = Math.floor(evt.round);
  if (typeof evt.step === 'number' && Number.isFinite(evt.step) && evt.step >= 1) out.step = Math.floor(evt.step);
  const detail = typeof evt.detail === 'string' ? evt.detail.trim() : '';
  if (detail) out.detail = detail;
  if (typeof evt.startedAt === 'number' && Number.isFinite(evt.startedAt)) out.startedAt = evt.startedAt;
  return Object.keys(out).length ? out : null;
}

/**
 * 把一条会话 SSE 事件归约进「验证过程」状态；不可变更新，与过程无关的事件只累加 eventCount。
 */
export function applyVerificationEvent(
  state: VerificationProcessState,
  evt: SessionEvent | null | undefined,
): VerificationProcessState {
  if (!evt || typeof evt.type !== 'string') return state;
  const counted: VerificationProcessState = { ...state, eventCount: state.eventCount + 1 };
  switch (evt.type) {
    case 'iteration': {
      const iteration =
        typeof evt.iteration === 'number' && Number.isFinite(evt.iteration) && evt.iteration >= 0
          ? Math.floor(evt.iteration)
          : 0;
      const entries = capEntries(
        finalizeStreaming(state.entries).concat([{ kind: 'iteration', key: `k${state.nextKey}`, iteration }]),
      );
      return { ...counted, entries, iteration, nextKey: state.nextKey + 1 };
    }
    case 'text_delta': {
      const delta = typeof evt.delta === 'string' ? evt.delta : '';
      if (!delta) return counted;
      const last = state.entries[state.entries.length - 1];
      if (last && last.kind === 'text' && last.streaming) {
        return {
          ...counted,
          entries: [...state.entries.slice(0, -1), { ...last, text: last.text + delta }],
        };
      }
      return {
        ...counted,
        entries: capEntries(
          state.entries.concat([{ kind: 'text', key: `k${state.nextKey}`, text: delta, streaming: true }]),
        ),
        nextKey: state.nextKey + 1,
      };
    }
    case 'assistant_message': {
      const content = typeof evt.message?.content === 'string' ? evt.message.content.trim() : '';
      const last = state.entries[state.entries.length - 1];
      if (last && last.kind === 'text' && last.streaming) {
        if (!content) return { ...counted, entries: state.entries.slice(0, -1) };
        return { ...counted, entries: [...state.entries.slice(0, -1), { ...last, text: content, streaming: false }] };
      }
      if (!content) return counted;
      return {
        ...counted,
        entries: capEntries(
          state.entries.concat([{ kind: 'text', key: `k${state.nextKey}`, text: content, streaming: false }]),
        ),
        nextKey: state.nextKey + 1,
      };
    }
    case 'tool_call_start': {
      const tc = evt.toolCall;
      if (!tc || !tc.id) return counted;
      const name = String(tc.name ?? '').trim() || 'tool';
      const argsSummary = summarizeToolArgs(name, tc.arguments ?? '');
      const idx = state.entries.findIndex((e) => e.kind === 'tool' && e.toolId === tc.id);
      if (idx >= 0) {
        const prev = state.entries[idx] as Extract<VerificationEntry, { kind: 'tool' }>;
        const next = state.entries.slice();
        next[idx] = { ...prev, name, argsSummary, status: 'running' };
        return { ...counted, entries: next };
      }
      const entry: VerificationEntry = {
        kind: 'tool',
        key: `k${state.nextKey}`,
        toolId: tc.id,
        name,
        argsSummary,
        status: 'running',
        resultSummary: '',
        durationMs: null,
        progress: null,
      };
      return {
        ...counted,
        entries: capEntries(finalizeStreaming(state.entries).concat([entry])),
        nextKey: state.nextKey + 1,
      };
    }
    case 'tool_call_end': {
      const id = evt.id ?? '';
      const name = String(evt.name ?? '').trim();
      const success = !!evt.success;
      const resultText = success ? (evt.result ?? '') : evt.error || evt.result || '';
      const resultSummary = summarizeToolResult(resultText, 220);
      const durationMs =
        typeof evt.durationMs === 'number' && Number.isFinite(evt.durationMs) ? Math.max(0, evt.durationMs) : null;
      let idx = id ? state.entries.findIndex((e) => e.kind === 'tool' && e.toolId === id) : -1;
      if (idx < 0 && name) {
        for (let i = state.entries.length - 1; i >= 0; i -= 1) {
          const e = state.entries[i];
          if (e.kind === 'tool' && e.name === name && e.status === 'running') {
            idx = i;
            break;
          }
        }
      }
      if (idx >= 0) {
        const prev = state.entries[idx] as Extract<VerificationEntry, { kind: 'tool' }>;
        const next = state.entries.slice();
        next[idx] = {
          ...prev,
          name: name || prev.name,
          status: success ? 'done' : 'error',
          resultSummary: resultSummary || prev.resultSummary,
          durationMs,
          progress: null,
        };
        return { ...counted, entries: next };
      }
      if (!name && !id) return counted;
      const entry: VerificationEntry = {
        kind: 'tool',
        key: `k${state.nextKey}`,
        toolId: id,
        name: name || 'tool',
        argsSummary: '',
        status: success ? 'done' : 'error',
        resultSummary,
        durationMs,
        progress: null,
      };
      return {
        ...counted,
        entries: capEntries(state.entries.concat([entry])),
        nextKey: state.nextKey + 1,
      };
    }
    case 'tool_progress': {
      const name = String(evt.name ?? '').trim();
      if (!name) return counted;
      const progress = sanitizeProgress(evt);
      if (!progress) return counted;
      for (let i = state.entries.length - 1; i >= 0; i -= 1) {
        const e = state.entries[i];
        if (e.kind === 'tool' && e.name === name && e.status === 'running') {
          const next = state.entries.slice();
          next[i] = { ...e, progress };
          return { ...counted, entries: next };
        }
      }
      return counted;
    }
    case 'run_start': {
      return { ...counted, runEnded: false, runStatus: null, iteration: 0 };
    }
    case 'run_end': {
      const status = evt.status === 'completed' || evt.status === 'stopped' || evt.status === 'error' ? evt.status : null;
      return { ...counted, runEnded: true, runStatus: status, entries: finalizeStreaming(state.entries) };
    }
    case 'resync': {
      return { ...counted, truncated: true, runEnded: true };
    }
    default:
      return counted;
  }
}

// ------------------------------------------------------------------ 持久化回退（会话消息 → 过程条目）

/**
 * 把验证子代理会话已落库的消息（UiMessage[]）还原成与事件流同构的过程条目：
 * 事件缓冲只保存在服务端内存（重启 / 超出缓冲即无法回放），消息表是持久的，
 * 因此历史轮次在事件流不可用时用这里的结果兜底（assistant 文本 + toolCalls 的工具名/参数/结果/耗时）。
 * 只取 assistant 消息；`success === false` 记为失败态，其余（含 null/undefined）按已完成展示。
 */
export function buildEntriesFromMessages(
  messages: readonly UiMessage[],
  maxEntries: number = MAX_ENTRIES,
): VerificationEntry[] {
  const entries: VerificationEntry[] = [];
  let nextKey = 0;
  for (const m of messages ?? []) {
    if (!m || m.role !== 'assistant') continue;
    const text = typeof m.content === 'string' ? m.content.trim() : '';
    if (text) {
      entries.push({ kind: 'text', key: `k${nextKey}`, text, streaming: false });
      nextKey += 1;
    }
    const toolCalls = Array.isArray(m.toolCalls) ? m.toolCalls : [];
    for (const tc of toolCalls) {
      const name = String(tc?.name ?? '').trim() || 'tool';
      const id = String(tc?.id ?? '').trim() || `m${nextKey}`;
      const resultText = typeof tc?.result === 'string' ? tc.result : '';
      const durationMs =
        typeof tc?.durationMs === 'number' && Number.isFinite(tc.durationMs) ? Math.max(0, tc.durationMs) : null;
      entries.push({
        kind: 'tool',
        key: `k${nextKey}`,
        toolId: id,
        name,
        argsSummary: summarizeToolArgs(name, typeof tc?.arguments === 'string' ? tc.arguments : ''),
        status: tc?.success === false ? 'error' : 'done',
        resultSummary: summarizeToolResult(resultText, 220),
        durationMs,
        progress: null,
      });
      nextKey += 1;
    }
  }
  return entries.length > maxEntries ? entries.slice(entries.length - maxEntries) : entries;
}
