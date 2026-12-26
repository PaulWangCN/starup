/**
 * OTLP/HTTP JSON 可观测性导出（阶段七）。
 *
 * 设计约束：
 * - 映射是确定性的纯函数：同一 TaskTrace + 同一 version/time 产出同一文档；
 * - 默认脱敏：只导出机器标识、枚举、计数与时间戳；title / detail / summary / cwd /
 *   message / 命令输出等自由文本一律不进入文档；Collector 的错误文本也先打码再截断；
 * - 配置每次调用时从 env 读取（不在模块加载时缓存），status 只暴露主机名与非敏感开关，
 *   绝不返回完整 URL、路径、查询串、请求头或令牌；
 * - 推送是没有重试、没有后台队列的单次 POST：失败就如实报错，不制造重复副作用。
 */
import { createHash } from 'crypto';
import {
  BadRequestError,
  HttpError,
  type OtelEndpointSource,
  type OtelExporterStatus,
  type OtlpPushResult,
  type OtlpTraceDocument,
  type TaskTrace,
  type TraceOutcome,
  type TraceSpan,
} from './types';

// ─────────────────────────── 常量 ───────────────────────────

export const OTLP_SCOPE_NAME = 'starup.trace';
export const OTLP_TRACES_PATH = '/v1/traces';
export const OTLP_DEFAULT_TIMEOUT_MS = 10_000;
export const OTLP_MIN_TIMEOUT_MS = 1_000;
export const OTLP_MAX_TIMEOUT_MS = 30_000;

/** 根 span 的固定名称（任务级根节点）。 */
export const OTLP_ROOT_SPAN_NAME = 'starup.task';
/** 写入 resource / scope 的版本占位符。 */
export const OTLP_UNKNOWN_VERSION = 'unknown';
/** 默认 service.name；OTEL_SERVICE_NAME 非空时覆盖。 */
export const OTLP_DEFAULT_SERVICE_NAME = 'starup';
/** 写入 resource attributes 的 schema 标识。 */
export const OTLP_TRACE_SCHEMA = 'starup.trace/v1';
/** 根 span attributes 的硬上限；超出时按固定顺序取前 32 条。 */
export const OTLP_MAX_ROOT_ATTRIBUTES = 32;
/** 根 span 的失败事件上限（trace.failures 本身最多 50 条，这里再次兜底）。 */
export const OTLP_MAX_FAILURE_EVENTS = 50;
/** 自定义请求头最多解析 32 条。 */
export const OTLP_MAX_HEADERS = 32;

/** 解析配置时使用的固定中文原因（不含任何原始取值）。 */
export const OTLP_ERROR_ENDPOINT_INVALID = 'OTLP Collector 地址必须是 http(s) URL';
export const OTLP_ERROR_ENDPOINT_USERINFO = '地址不能包含用户名或密码';
export const OTLP_NO_ENDPOINT_MESSAGE =
  '尚未配置 OTLP Collector：请设置环境变量 OTEL_EXPORTER_OTLP_ENDPOINT 或 OTEL_EXPORTER_OTLP_TRACES_ENDPOINT 后重启 StarUp';

const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const HEADER_KEY_MAX = 128;
const HEADER_VALUE_MAX = 4096;

/** 字符串属性上限：id / name / agent / status。 */
const LIMIT_ID = 200;
const LIMIT_NAME = 160;
const LIMIT_AGENT = 120;
const LIMIT_STATUS = 120;
/** 子 span 的 OTLP name 总长上限。 */
const LIMIT_SPAN_NAME = 120;
/** 仅用于 span.kind 拼接的短标签上限（枚举值远短于此）。 */
const LIMIT_KIND = 40;
/** Collector 错误 / 部分拒绝消息上限。 */
const LIMIT_COLLECTOR_MESSAGE = 300;
/** 读取 Collector 响应时最多解析 / 保留的字符数，避免超大响应占用内存。 */
const MAX_RESPONSE_TEXT = 64_000;
/** 网络错误码上限。 */
const LIMIT_ERROR_CODE = 64;

// ─────────────────────────── 类型 ───────────────────────────

/** OTLP AnyValue 的 JSON 形式（只使用 string / int / double / bool 四种）。 */
export type OtlpAnyValue =
  | { stringValue: string }
  | { intValue: string }
  | { doubleValue: number }
  | { boolValue: boolean };

export interface OtlpAttribute {
  key: string;
  value: OtlpAnyValue;
}

export interface OtlpSpanStatus {
  code: number;
  message?: string;
}

export interface OtlpEvent {
  name: string;
  timeUnixNano: string;
  attributes: OtlpAttribute[];
}

export interface ParseOtlpTraceOptions {
  serviceName?: string;
  version?: string;
  now?: number;
}

export interface PushOtlpTraceOptions {
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  now?: number;
  version?: string;
  serviceName?: string;
}

export interface OtlpHeaderEntry {
  name: string;
  value: string;
}

/** resolveOtelConfig 的完整结果：公开字段进 status，其余只供请求 / 打码使用。 */
export interface ResolvedOtelConfig extends OtelExporterStatus {
  /** 解析后的最终 traces URL；未配置或配置非法时为 null。绝不进入 status / 错误消息 / 日志。 */
  endpoint: string | null;
  /** 解析后的自定义请求头（按出现顺序；仅用于请求，绝不进入 status / 日志）。 */
  headers: OtlpHeaderEntry[];
  /** OTEL_SERVICE_NAME 是否提供了非空值（决定它是否覆盖调用方传入的 serviceName）。 */
  serviceNameFromEnv: boolean;
  /** 原始 traces/base 取值，仅用于把 Collector 错误文本里回显的地址打码。 */
  endpointRaw: string | null;
}

// ─────────────────────────── 基础工具 ───────────────────────────

function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

/** 理论上 sha256 前缀可能全零；保证输出不是全零（仍保持确定性）。 */
function ensureNonZeroHex(hex: string): string {
  return /^0+$/.test(hex) ? `${hex.slice(0, -1)}1` : hex;
}

/**
 * 任务 Trace ID：sha256(`starup:task:${taskId}`) 前 16 字节 → 32 位小写 hex。
 * 同一任务永远得到同一 traceId；不同任务不同（哈希碰撞可忽略）。
 */
export function traceIdForTask(taskId: string): string {
  return ensureNonZeroHex(sha256Hex(`starup:task:${String(taskId)}`).slice(0, 32));
}

/**
 * Span ID：sha256(`starup:span:${taskId}:${sourceSpanId}`) 前 8 字节 → 16 位小写 hex。
 * root 使用独立命名空间（sourceSpanId = 'root'），与任何真实 TraceSpan.id 互不冲突
 * （除非调用方真的把某个 span.id 设成 'root'，那属于调用方违约）。
 */
export function traceSpanId(taskId: string, sourceSpanId: string): string {
  return ensureNonZeroHex(sha256Hex(`starup:span:${String(taskId)}:${String(sourceSpanId)}`).slice(0, 16));
}

/** 按 UTF-16 长度截断，且不把代理对切成半个字符。 */
function clipText(value: string, maxLength: number): string {
  if (value.length <= maxLength) return value;
  let out = value.slice(0, maxLength);
  const last = out.charCodeAt(out.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) out = out.slice(0, -1);
  return out;
}

/**
 * 清洗自由文本：控制字符（\u0000-\u001f、\u007f）替换为空格、折叠空白、trim，再按上限截断。
 * 这不是「脱敏」——需要脱敏的字段根本不会进入导出文档。
 */
export function sanitizeOtelText(value: unknown, maxLength: number): string {
  if (typeof value !== 'string') return '';
  const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  return clipText(cleaned, maxLength);
}

function cleanId(value: unknown): string {
  return sanitizeOtelText(value, LIMIT_ID);
}

function cleanName(value: unknown): string {
  return sanitizeOtelText(value, LIMIT_NAME);
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** 毫秒 → 纳秒十进制字符串（OTLP JSON int64 用字符串）。 */
export function msToUnixNano(ms: number): string {
  return (BigInt(Math.round(ms)) * 1_000_000n).toString();
}

// ─────────────────────────── OTLP AnyValue 构造 ───────────────────────────

function stringAttr(key: string, value: unknown, maxLength: number): OtlpAttribute | null {
  if (typeof value !== 'string') return null;
  return { key, value: { stringValue: sanitizeOtelText(value, maxLength) } };
}

function stringAttrClean(key: string, cleaned: string): OtlpAttribute {
  return { key, value: { stringValue: cleaned } };
}

function intAttr(key: string, value: unknown): OtlpAttribute | null {
  const n = finiteNumber(value);
  if (n === null) return null;
  return { key, value: { intValue: String(Math.round(n)) } };
}

function doubleAttr(key: string, value: unknown): OtlpAttribute | null {
  const n = finiteNumber(value);
  if (n === null) return null;
  return { key, value: { doubleValue: n } };
}

function boolAttr(key: string, value: boolean): OtlpAttribute {
  return { key, value: { boolValue: value } };
}

// ─────────────────────────── 状态映射 ───────────────────────────

/**
 * 根 span 状态：
 * - delivered → OK(1)；
 * - failed，或 paused 且带未解决根因（failureKind）→ ERROR(2)，message 只允许是 failureKind 枚举（缺省 'failed'），
 *   绝不使用 failureSummary 等自由文本；
 * - 其余（active / idle / unknown / 无根因的 paused）→ UNSET(0)。
 */
function rootStatusFor(outcome: TraceOutcome, failureKind: string | null): OtlpSpanStatus {
  if (outcome === 'delivered') return { code: 1 };
  if (outcome === 'failed' || (outcome === 'paused' && failureKind)) {
    return { code: 2, message: sanitizeOtelText(failureKind, LIMIT_STATUS) || 'failed' };
  }
  return { code: 0 };
}

/** 子 span 状态：ok / info → OK(1)；failed / stopped → ERROR(2, message=status)；waiting 等 → UNSET(0)。 */
function childStatusFor(status: TraceSpan['status'] | string): OtlpSpanStatus {
  if (status === 'ok' || status === 'info') return { code: 1 };
  if (status === 'failed' || status === 'stopped') return { code: 2, message: status };
  return { code: 0 };
}

/**
 * 「任务仍在推进」= 尚未进入终态。按契约：outcome ∈ active | paused | idle 时为 true；
 * delivered / failed / unknown 为 false（unknown 无法证明任务仍在进行）。
 */
function isTaskInProgress(outcome: TraceOutcome): boolean {
  return outcome === 'active' || outcome === 'paused' || outcome === 'idle';
}

// ─────────────────────────── TaskTrace → OTLP JSON ───────────────────────────

/**
 * 把 TaskTrace 映射为 OTLP/HTTP JSON（ExportTraceServiceRequest）。
 * 纯函数：不修改 trace，不读 env，不产生 I/O。默认脱敏（白名单字段）。
 */
export function buildOtlpTrace(trace: TaskTrace, opts: ParseOtlpTraceOptions = {}): OtlpTraceDocument {
  const taskId = typeof trace.taskId === 'string' ? trace.taskId : String(trace.taskId ?? '');
  const spans: TraceSpan[] = Array.isArray(trace.spans) ? trace.spans : [];
  const failures = Array.isArray(trace.failures) ? trace.failures : [];
  const nowOpt = finiteNumber(opts.now);
  const generatedAt = finiteNumber(trace.generatedAt);

  // ── 根时间线（毫秒）：缺省依次回退；保证 rootEnd >= rootStart ──
  let earliestSpanStart: number | null = null;
  for (const s of spans) {
    const t = finiteNumber(s?.startedAt);
    if (t !== null && (earliestSpanStart === null || t < earliestSpanStart)) earliestSpanStart = t;
  }
  const rootStart =
    finiteNumber(trace.startedAt) ?? earliestSpanStart ?? generatedAt ?? nowOpt ?? Date.now();
  let rootEnd =
    finiteNumber(trace.endedAt) ?? nowOpt ?? generatedAt ?? finiteNumber(trace.startedAt) ?? rootStart;
  if (!(rootEnd >= rootStart)) rootEnd = rootStart;

  const traceId = traceIdForTask(taskId);
  const rootSpanId = traceSpanId(taskId, 'root');
  const outcome: TraceOutcome = trace.outcome;
  const failureKind = trace.failureKind ?? null;

  // ── 根 span attributes（固定顺序；最多 32 条）──
  const rootAttributes: OtlpAttribute[] = [];
  const addRootAttr = (attr: OtlpAttribute | null): void => {
    if (attr) rootAttributes.push(attr);
  };

  addRootAttr(stringAttr('starup.task.id', taskId, LIMIT_ID));
  addRootAttr(stringAttr('starup.task.status', trace.taskStatus, LIMIT_STATUS));
  addRootAttr(stringAttr('starup.task.outcome', outcome, LIMIT_STATUS));
  if (failureKind != null) addRootAttr(stringAttr('starup.failure.kind', failureKind, LIMIT_STATUS));
  addRootAttr(stringAttr('starup.agent.name', trace.agentName, LIMIT_AGENT));
  if (trace.plan) addRootAttr(stringAttr('starup.plan.status', trace.plan.status, LIMIT_STATUS));
  if (trace.receipt) addRootAttr(stringAttr('starup.receipt.status', trace.receipt.status, LIMIT_STATUS));

  const stats = trace.stats;
  if (stats) {
    addRootAttr(intAttr('starup.stats.runs', stats.runs));
    addRootAttr(intAttr('starup.stats.runs_failed', stats.runsFailed));
    addRootAttr(intAttr('starup.stats.runs_stopped', stats.runsStopped));
    addRootAttr(intAttr('starup.stats.model_calls', stats.modelCalls));
    addRootAttr(intAttr('starup.stats.prompt_tokens', stats.promptTokens));
    addRootAttr(intAttr('starup.stats.completion_tokens', stats.completionTokens));
    addRootAttr(intAttr('starup.stats.cached_tokens', stats.cachedTokens));
    // cacheHitRate 为 null（没有提示词用量）时不导出该属性。
    addRootAttr(doubleAttr('starup.stats.cache_hit_rate', stats.cacheHitRate));
    addRootAttr(doubleAttr('starup.stats.cost_usd', stats.costUsd));
    addRootAttr(intAttr('starup.stats.tool_calls', stats.toolCalls));
    addRootAttr(intAttr('starup.stats.tool_failures', stats.toolFailures));
    addRootAttr(intAttr('starup.stats.rate_limit_waits', stats.rateLimitWaits));
    addRootAttr(intAttr('starup.stats.rate_limit_wait_ms', stats.rateLimitWaitMs));
    addRootAttr(intAttr('starup.stats.approvals', stats.approvals));
    addRootAttr(intAttr('starup.stats.approvals_denied', stats.approvalsDenied));
    addRootAttr(intAttr('starup.stats.receipts', stats.receipts));
    addRootAttr(intAttr('starup.stats.receipt_failed', stats.receiptFailed));
    addRootAttr(intAttr('starup.stats.spans_total', stats.spansTotal));
    addRootAttr(boolAttr('starup.stats.spans_truncated', stats.spansTruncated === true));
  }
  addRootAttr(intAttr('starup.stats.failures_total', failures.length));
  addRootAttr(boolAttr('starup.task.in_progress', isTaskInProgress(outcome)));
  const cappedRootAttributes = rootAttributes.slice(0, OTLP_MAX_ROOT_ATTRIBUTES);

  // ── 失败事件（只含枚举/来源/runId，不含 message / label 等自由文本）──
  const events: OtlpEvent[] = failures.slice(0, OTLP_MAX_FAILURE_EVENTS).map((failure) => {
    const attributes: OtlpAttribute[] = [];
    const kindAttr = stringAttr('starup.failure.kind', failure?.kind, LIMIT_STATUS);
    if (kindAttr) attributes.push(kindAttr);
    const sourceAttr = stringAttr('starup.failure.source', failure?.source, LIMIT_STATUS);
    if (sourceAttr) attributes.push(sourceAttr);
    const runId = cleanId(failure?.runId);
    if (runId) attributes.push(stringAttrClean('starup.failure.run_id', runId));
    const at = finiteNumber(failure?.at);
    const clampedAt = at === null ? rootStart : Math.min(Math.max(at, rootStart), rootEnd);
    return { name: 'starup.failure', timeUnixNano: msToUnixNano(clampedAt), attributes };
  });

  const rootSpan: Record<string, unknown> = {
    traceId,
    spanId: rootSpanId,
    name: OTLP_ROOT_SPAN_NAME,
    kind: 1, // SPAN_KIND_INTERNAL
    startTimeUnixNano: msToUnixNano(rootStart),
    endTimeUnixNano: msToUnixNano(rootEnd),
    attributes: cappedRootAttributes,
    events,
    status: rootStatusFor(outcome, failureKind),
  };

  // ── run span 的 spanId 映射：runId → 第一条 run span 的 spanId ──
  const runSpanByRunId = new Map<string, string>();
  for (const s of spans) {
    if (!s || s.kind !== 'run') continue;
    const runId = typeof s.runId === 'string' ? s.runId : '';
    if (!runId || runSpanByRunId.has(runId)) continue;
    const sourceKey = typeof s.id === 'string' ? s.id : String(s.id ?? '');
    runSpanByRunId.set(runId, traceSpanId(taskId, sourceKey));
  }

  // ── 子 span（顺序与 trace.spans 一致）──
  const childSpans: Array<Record<string, unknown>> = spans.map((s) => {
    const sourceKey = typeof s.id === 'string' ? s.id : String(s.id ?? '');
    const spanId = traceSpanId(taskId, sourceKey);
    const kindNumber = s.kind === 'model' ? 3 : 1; // CLIENT for model calls, INTERNAL otherwise

    const start = finiteNumber(s.startedAt) ?? rootStart;
    const ended = finiteNumber(s.endedAt);
    const duration = finiteNumber(s.durationMs);
    let end: number;
    if (ended !== null) end = ended;
    else if (duration !== null) end = start + duration; // open span 仅有耗时（如已收口的 model 调用）
    else end = rootEnd; // 真正仍 open 的 span 暂以根 end 收尾
    if (!Number.isFinite(end) || end < start) end = start;

    // 父节点：run span 一律挂根；其余按 runId 挂对应 run span；找不到或缺失则挂根。
    let parentSpanId = rootSpanId;
    if (s.kind !== 'run') {
      const runId = typeof s.runId === 'string' ? s.runId : '';
      const mapped = runId ? runSpanByRunId.get(runId) : undefined;
      if (mapped && mapped !== spanId) parentSpanId = mapped;
    }

    const kindLabel = sanitizeOtelText(s.kind, LIMIT_KIND) || 'span';
    const spanName = cleanName(s.name);
    const otlpName = clipText(
      spanName ? `starup.${kindLabel}.${spanName}` : `starup.${kindLabel}`,
      LIMIT_SPAN_NAME
    );

    const attributes: OtlpAttribute[] = [];
    const kindAttr = stringAttr('starup.span.kind', s.kind, LIMIT_STATUS);
    if (kindAttr) attributes.push(kindAttr);
    attributes.push(stringAttrClean('starup.span.name', spanName));
    const statusAttr = stringAttr('starup.span.status', s.status, LIMIT_STATUS);
    if (statusAttr) attributes.push(statusAttr);
    attributes.push(stringAttrClean('starup.span.source_id', cleanId(sourceKey)));
    attributes.push(boolAttr('starup.span.open', s.endedAt == null));
    const runId = cleanId(s.runId);
    if (runId) attributes.push(stringAttrClean('starup.run.id', runId));

    return {
      traceId,
      spanId,
      parentSpanId,
      name: otlpName,
      kind: kindNumber,
      startTimeUnixNano: msToUnixNano(start),
      endTimeUnixNano: msToUnixNano(end),
      attributes,
      status: childStatusFor(s.status),
    };
  });

  // ── resource / scope ──
  const version = cleanName(opts.version) || OTLP_UNKNOWN_VERSION;
  const serviceName = cleanName(opts.serviceName) || OTLP_DEFAULT_SERVICE_NAME;

  return {
    resourceSpans: [
      {
        resource: {
          attributes: [
            { key: 'service.name', value: { stringValue: serviceName } },
            { key: 'service.version', value: { stringValue: version } },
            { key: 'telemetry.sdk.name', value: { stringValue: 'starup' } },
            { key: 'telemetry.sdk.language', value: { stringValue: 'typescript' } },
            { key: 'telemetry.sdk.version', value: { stringValue: version } },
            { key: 'starup.trace.schema', value: { stringValue: OTLP_TRACE_SCHEMA } },
          ],
        },
        scopeSpans: [
          {
            scope: { name: OTLP_SCOPE_NAME, version },
            spans: [rootSpan, ...childSpans],
          },
        ],
      },
    ],
  };
}

// ─────────────────────────── 环境配置解析 ───────────────────────────

function readEnvString(env: NodeJS.ProcessEnv | undefined, key: string): string {
  if (!env || typeof env !== 'object') return '';
  const raw = (env as Record<string, unknown>)[key];
  return typeof raw === 'string' ? raw : '';
}

function readEnvTrimmed(env: NodeJS.ProcessEnv | undefined, key: string): string {
  return readEnvString(env, key).trim();
}

/**
 * OTEL_EXPORTER_OTLP_TIMEOUT（毫秒整数）：
 * 缺失 / 非法（非纯十进制整数）/ ≤0 → 默认 10000；随后钳制到 1000..30000。
 */
function parseOtelTimeout(raw: string): number {
  const text = raw.trim();
  if (!/^\d+$/.test(text)) return OTLP_DEFAULT_TIMEOUT_MS;
  const n = Number(text);
  if (!Number.isFinite(n) || n <= 0) return OTLP_DEFAULT_TIMEOUT_MS;
  return Math.min(OTLP_MAX_TIMEOUT_MS, Math.max(OTLP_MIN_TIMEOUT_MS, Math.floor(n)));
}

/**
 * OTEL_EXPORTER_OTLP_HEADERS：逗号分隔的 key=value。
 * - 首个 '=' 分割，key/value 各自 trim；值可含 '='；
 * - key 必须匹配 HTTP token 且 ≤128；
 * - 值拒绝 CR/LF（解码前后都检查），≤4096；尝试 decodeURIComponent，失败保留原值；
 * - 非法项忽略；最多 32 条（按有效条数计）。
 */
export function parseOtelHeaders(raw: string): OtlpHeaderEntry[] {
  const out: OtlpHeaderEntry[] = [];
  if (typeof raw !== 'string' || !raw) return out;
  for (const part of raw.split(',')) {
    if (out.length >= OTLP_MAX_HEADERS) break;
    const item = part.trim();
    if (!item) continue;
    const eq = item.indexOf('=');
    if (eq <= 0) continue;
    const name = item.slice(0, eq).trim();
    let value = item.slice(eq + 1).trim();
    if (!name || name.length > HEADER_KEY_MAX || !HEADER_NAME_RE.test(name)) continue;
    if (/[\r\n]/.test(value)) continue;
    try {
      value = decodeURIComponent(value);
    } catch {
      /* 非法百分号编码：保留原值 */
    }
    if (/[\r\n]/.test(value)) continue; // 防止 %0d%0a 在解码后注入换行
    if (value.length > HEADER_VALUE_MAX) continue;
    out.push({ name, value });
  }
  return out;
}

/** 解析全部 OTEL_* 环境变量（每次调用现读，不缓存）。 */
export function resolveOtelConfig(env: NodeJS.ProcessEnv = process.env): ResolvedOtelConfig {
  const source = env ?? process.env;
  const tracesRaw = readEnvTrimmed(source, 'OTEL_EXPORTER_OTLP_TRACES_ENDPOINT');
  const baseRaw = readEnvTrimmed(source, 'OTEL_EXPORTER_OTLP_ENDPOINT');
  const rawService = readEnvTrimmed(source, 'OTEL_SERVICE_NAME');
  const sanitizedService = sanitizeOtelText(rawService, LIMIT_NAME);
  const serviceNameFromEnv = sanitizedService.length > 0;
  const serviceName = serviceNameFromEnv ? sanitizedService : OTLP_DEFAULT_SERVICE_NAME;
  const timeoutMs = parseOtelTimeout(readEnvString(source, 'OTEL_EXPORTER_OTLP_TIMEOUT'));
  const headers = parseOtelHeaders(readEnvString(source, 'OTEL_EXPORTER_OTLP_HEADERS'));

  let endpointSource: OtelEndpointSource | null = null;
  let endpointRaw: string | null = null;
  if (tracesRaw) {
    endpointSource = 'traces';
    endpointRaw = tracesRaw;
  } else if (baseRaw) {
    endpointSource = 'base';
    endpointRaw = baseRaw;
  }

  let endpoint: string | null = null;
  let endpointHost: string | null = null;
  let error: string | null = null;
  if (endpointRaw !== null) {
    let parsed: URL | null = null;
    try {
      parsed = new URL(endpointRaw);
    } catch {
      parsed = null;
    }
    if (!parsed) {
      error = OTLP_ERROR_ENDPOINT_INVALID;
    } else if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      error = OTLP_ERROR_ENDPOINT_INVALID;
    } else if (parsed.username !== '' || parsed.password !== '') {
      error = OTLP_ERROR_ENDPOINT_USERINFO;
    } else if (!parsed.hostname) {
      error = OTLP_ERROR_ENDPOINT_INVALID;
    } else {
      // hash 从不属于 HTTP 请求；去掉，避免它混进 endpointHost / 请求地址。
      parsed.hash = '';
      if (endpointSource === 'base') {
        // 保留 base 的子路径与查询串；去掉末尾斜杠后追加 /v1/traces。
        const basePath = parsed.pathname.replace(/\/+$/, '');
        parsed.pathname = `${basePath}${OTLP_TRACES_PATH}`;
      }
      endpoint = parsed.href;
      endpointHost = parsed.host;
    }
  }

  return {
    configured: endpoint !== null,
    endpointHost,
    endpointSource,
    serviceName,
    timeoutMs,
    headersConfigured: headers.length > 0,
    error,
    endpoint,
    headers,
    serviceNameFromEnv,
    endpointRaw,
  };
}

/** 导出器配置快照：只暴露主机名与非敏感开关，绝不返回请求头、令牌或完整 URL。 */
export function getOtelExporterStatus(env: NodeJS.ProcessEnv = process.env): OtelExporterStatus {
  const cfg = resolveOtelConfig(env);
  return {
    configured: cfg.configured,
    endpointHost: cfg.endpointHost,
    endpointSource: cfg.endpointSource,
    serviceName: cfg.serviceName,
    timeoutMs: cfg.timeoutMs,
    headersConfigured: cfg.headersConfigured,
    error: cfg.error,
  };
}

// ─────────────────────────── 推送（单次 POST，不重试） ───────────────────────────

function countDocumentSpans(doc: OtlpTraceDocument): number {
  let total = 0;
  for (const rs of doc.resourceSpans) {
    for (const ss of rs.scopeSpans) total += ss.spans.length;
  }
  return total;
}

/** 网络错误码：只取错误 / cause 链上的 code 或 name（绝不使用 message）。 */
function networkErrorCode(err: unknown): string {
  const chain: unknown[] = [];
  let cursor: unknown = err;
  for (let depth = 0; depth < 5 && cursor && typeof cursor === 'object'; depth += 1) {
    chain.push(cursor);
    cursor = (cursor as { cause?: unknown }).cause;
  }
  const safe = (raw: string): string => raw.replace(/[^A-Za-z0-9_.-]/g, '').slice(0, LIMIT_ERROR_CODE);
  // 先找 code（Node 网络错误在 cause.code 上，如 ECONNREFUSED）；再退回 name（如 TimeoutError）。
  for (const item of chain) {
    const code = (item as { code?: unknown }).code;
    if (typeof code === 'string') {
      const out = safe(code);
      if (out) return out;
    }
  }
  for (const item of chain) {
    const name = (item as { name?: unknown }).name;
    if (typeof name !== 'string') continue;
    // 顶层常见的是 fetch 的泛化 TypeError('fetch failed')；优先取更有信息量的具体名称（如 cause 上的 TimeoutError）。
    if (name === 'Error' || name === 'TypeError') continue;
    const out = safe(name);
    if (out) return out;
  }
  for (const item of chain) {
    const name = (item as { name?: unknown }).name;
    if (typeof name !== 'string') continue;
    const out = safe(name);
    if (out) return out;
  }
  return 'UNKNOWN';
}

/** 从 Collector 的错误响应中提取候选文本：JSON.message → JSON.error → 原始文本 → statusText → 默认。 */
function extractCollectorFailure(limitedText: string, statusText: string): string {
  let candidate = '';
  if (limitedText.trim()) {
    try {
      const parsed: unknown = JSON.parse(limitedText);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const rec = parsed as Record<string, unknown>;
        if (typeof rec.message === 'string' && rec.message.trim()) candidate = rec.message;
        else if (typeof rec.error === 'string' && rec.error.trim()) candidate = rec.error;
      }
    } catch {
      /* 非 JSON：退回原始文本 */
    }
    if (!candidate) candidate = limitedText;
  }
  if (!candidate.trim()) candidate = statusText.trim() ? statusText : '请求被拒绝';
  return candidate;
}

/**
 * 把 Collector 错误文本里回显的敏感值打码：完整 endpoint URL、原始取值、路径+查询串，
 * 以及所有自定义请求头的值。长的先替换，避免短片段先破坏长片段。
 */
function redactCollectorDetail(detail: string, cfg: ResolvedOtelConfig, endpointUrl: string): string {
  const secrets: string[] = [];
  const add = (value: unknown): void => {
    if (typeof value === 'string' && value.length > 0) secrets.push(value);
  };
  add(endpointUrl);
  add(cfg.endpointRaw);
  try {
    const u = new URL(endpointUrl);
    add(`${u.pathname}${u.search}`);
    const decodedPath = decodeURIComponent(u.pathname);
    if (decodedPath && decodedPath !== u.pathname) add(`${decodedPath}${u.search}`);
    // 查询串里的参数值（如 ?token=...）同样视为配置秘密；过短的值容易误伤普通文案，跳过。
    for (const [, value] of u.searchParams) {
      if (value.length >= 3) {
        add(value);
        const encoded = encodeURIComponent(value);
        if (encoded !== value) add(encoded);
      }
    }
  } catch {
    /* endpointUrl 来自 new URL()，理论上不会抛 */
  }
  for (const h of cfg.headers) {
    add(h.value);
    // "Bearer xxx" 之类的凭证：Collector 可能只回显后半段。
    for (const part of h.value.split(/\s+/)) {
      if (part.length >= 6) add(part);
    }
  }
  const unique = Array.from(new Set(secrets)).sort((a, b) => b.length - a.length);
  let out = detail;
  for (const secret of unique) {
    if (!out.includes(secret)) continue;
    out = out.split(secret).join('***');
  }
  return out;
}

/** partialSuccess.rejectedSpans：兼容 int64 的数字或字符串；向下取整且 ≥0。 */
function parseRejectedSpans(value: unknown): number {
  let n: number | null = null;
  if (typeof value === 'number') n = value;
  else if (typeof value === 'string') {
    const text = value.trim();
    if (/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(text)) n = Number(text);
  }
  if (n === null || !Number.isFinite(n) || n <= 0) return 0;
  return Math.floor(n);
}

/**
 * 把 TaskTrace 单次 POST 到 OTLP Collector（JSON，protobuf 不在本阶段范围）。
 * - 未配置 / 配置非法 → BadRequestError(400)，错误里不含原始 URL / 请求头；
 * - 非 2xx → HttpError(502)，detail 来自 Collector 响应（打码后截断 300）；
 * - 网络错误 / 超时 → HttpError(502)，只含 endpointHost 与错误码 / 名称；
 * - 2xx → 读取 partialSuccess（rejectedSpans>0 时 ok=false, partial=true）。
 * 不自动重试、不做后台队列。
 */
export async function pushOtlpTrace(trace: TaskTrace, opts: PushOtlpTraceOptions = {}): Promise<OtlpPushResult> {
  const env = opts.env ?? process.env;
  const cfg = resolveOtelConfig(env);
  const endpointUrl = cfg.endpoint;
  if (!endpointUrl || !cfg.endpointHost) {
    if (cfg.error) throw new BadRequestError(`OTLP Collector 配置无效：${cfg.error}`);
    throw new BadRequestError(OTLP_NO_ENDPOINT_MESSAGE);
  }
  const endpointHost = cfg.endpointHost;

  // OTEL_SERVICE_NAME 非空时优先；否则调用方传入的 serviceName；再否则 'starup'。
  const serviceName =
    (cfg.serviceNameFromEnv ? cfg.serviceName : '') ||
    sanitizeOtelText(opts.serviceName, LIMIT_NAME) ||
    OTLP_DEFAULT_SERVICE_NAME;
  const document = buildOtlpTrace(trace, { serviceName, version: opts.version, now: opts.now });
  const body = JSON.stringify(document);
  const traceId = traceIdForTask(trace.taskId);
  const spanCount = countDocumentSpans(document);

  // 自定义头先入表（大小写不敏感去重），随后强制 Content-Type / Accept，自定义不能覆盖它们。
  const headerMap = new Map<string, OtlpHeaderEntry>();
  for (const h of cfg.headers) headerMap.set(h.name.toLowerCase(), { name: h.name, value: h.value });
  headerMap.set('content-type', { name: 'Content-Type', value: 'application/json' });
  headerMap.set('accept', { name: 'Accept', value: 'application/json' });
  // null 原型：避免 __proto__ 之类的合法 header 名污染对象。
  const headers: Record<string, string> = Object.create(null);
  for (const h of headerMap.values()) headers[h.name] = h.value;

  const fetchImpl = opts.fetchImpl ?? fetch;
  let httpStatus = 0;
  let statusText = '';
  let rawText = '';
  try {
    const res = await fetchImpl(endpointUrl, {
      method: 'POST',
      headers,
      body,
      signal: AbortSignal.timeout(cfg.timeoutMs),
    });
    httpStatus = res.status;
    statusText = typeof res.statusText === 'string' ? res.statusText : '';
    rawText = await res.text();
  } catch (err) {
    // 绝不拼接 err.message（可能含 URL / 令牌）；只取 code 或 name。
    const code = networkErrorCode(err);
    throw new HttpError(502, `推送 OTLP 失败：无法连接 Collector ${endpointHost}（${code}）`);
  }

  const limitedText = rawText.length > MAX_RESPONSE_TEXT ? rawText.slice(0, MAX_RESPONSE_TEXT) : rawText;

  if (httpStatus < 200 || httpStatus >= 300) {
    const rawDetail = extractCollectorFailure(limitedText, statusText);
    let detail = sanitizeOtelText(
      redactCollectorDetail(rawDetail, cfg, endpointUrl),
      LIMIT_COLLECTOR_MESSAGE
    );
    if (!detail) detail = sanitizeOtelText(statusText, LIMIT_COLLECTOR_MESSAGE) || '请求被拒绝';
    throw new HttpError(502, `Collector 返回 HTTP ${httpStatus}：${detail}`);
  }

  // 2xx：解析 partialSuccess；空 / 非 JSON / 字段缺失都视为「无部分拒绝」。
  let rejectedSpans = 0;
  let collectorMessage: string | null = null;
  try {
    const parsed: unknown = limitedText.trim() ? JSON.parse(limitedText) : null;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const partial = (parsed as Record<string, unknown>).partialSuccess;
      if (partial && typeof partial === 'object' && !Array.isArray(partial)) {
        const rec = partial as Record<string, unknown>;
        rejectedSpans = parseRejectedSpans(rec.rejectedSpans);
        if (typeof rec.errorMessage === 'string') {
          const cleaned = sanitizeOtelText(
            redactCollectorDetail(rec.errorMessage, cfg, endpointUrl),
            LIMIT_COLLECTOR_MESSAGE
          );
          collectorMessage = cleaned || null;
        }
      }
    }
  } catch {
    /* 空 / 非 JSON：视为无部分拒绝 */
  }

  return {
    ok: rejectedSpans === 0,
    partial: rejectedSpans > 0,
    httpStatus,
    endpointHost,
    traceId,
    spanCount,
    rejectedSpans,
    collectorMessage,
    pushedAt: finiteNumber(opts.now) ?? Date.now(),
  };
}
