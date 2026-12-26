/**
 * OTLP/HTTP JSON 可观测性导出测试（阶段七）。
 *
 * 全部离线：文档映射是纯函数；推送用 Node 内置 http 起的本地 mock collector 与 opts.fetchImpl 假实现；
 * HTTP 集成用临时数据目录 + startWebServer(apiOnly) 与本地 mock collector，不调用真实模型、不访问外网、
 * 不读写真实用户数据目录。所有 env 用例都显式传 env，或临时改写 process.env 并在用例/全局钩子中恢复。
 */
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as http from 'http';
import type { AddressInfo } from 'net';
import * as os from 'os';
import * as path from 'path';
import {
  OTLP_DEFAULT_TIMEOUT_MS,
  OTLP_ERROR_ENDPOINT_INVALID,
  OTLP_ERROR_ENDPOINT_USERINFO,
  OTLP_MAX_FAILURE_EVENTS,
  OTLP_MAX_HEADERS,
  OTLP_MAX_ROOT_ATTRIBUTES,
  OTLP_MAX_TIMEOUT_MS,
  OTLP_MIN_TIMEOUT_MS,
  OTLP_NO_ENDPOINT_MESSAGE,
  OTLP_SCOPE_NAME,
  OTLP_TRACES_PATH,
  buildOtlpTrace,
  getOtelExporterStatus,
  msToUnixNano,
  parseOtelHeaders,
  pushOtlpTrace,
  resolveOtelConfig,
  traceIdForTask,
  traceSpanId,
} from '../otel';
import { startWebServer, type RunningWebServer } from '../server';
import { WebStore } from '../store';
import {
  BadRequestError,
  HttpError,
  type OtlpPushResult,
  type OtlpTraceDocument,
  type SessionRow,
  type TaskPlan,
  type TaskRun,
  type TaskTrace,
  type TraceFailure,
  type TraceFailureKind,
  type TraceOutcome,
  type TraceSpan,
  type TraceSpanStatus,
  type TraceStats,
} from '../types';

jest.setTimeout(60000);

const NOW = 1_800_000_000_000;

const OTEL_ENV_KEYS = [
  'OTEL_EXPORTER_OTLP_ENDPOINT',
  'OTEL_EXPORTER_OTLP_TRACES_ENDPOINT',
  'OTEL_SERVICE_NAME',
  'OTEL_EXPORTER_OTLP_TIMEOUT',
  'OTEL_EXPORTER_OTLP_HEADERS',
] as const;

function clearOtelEnv(): void {
  for (const key of OTEL_ENV_KEYS) delete process.env[key];
}

function setOtelEnv(vars: Partial<Record<(typeof OTEL_ENV_KEYS)[number], string>>): void {
  clearOtelEnv();
  for (const [key, value] of Object.entries(vars)) {
    if (typeof value === 'string') process.env[key] = value;
  }
}

function envFor(endpoint: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return { OTEL_EXPORTER_OTLP_ENDPOINT: endpoint, ...extra };
}

// ─────────────────────────── 类型化访问辅助（OTLP span 是 Record<string, unknown>） ───────────────────────────

type JsonSpan = Record<string, any>;
type JsonAttr = { key: string; value: Record<string, any> };

function docSpans(doc: OtlpTraceDocument): JsonSpan[] {
  return doc.resourceSpans[0].scopeSpans[0].spans as JsonSpan[];
}

function attrList(attrs: unknown): JsonAttr[] {
  return Array.isArray(attrs) ? (attrs as JsonAttr[]) : [];
}

function attrMap(attrs: unknown): Record<string, Record<string, any>> {
  const out: Record<string, Record<string, any>> = {};
  for (const attr of attrList(attrs)) out[attr.key] = attr.value;
  return out;
}

function rootSpanOf(doc: OtlpTraceDocument): JsonSpan {
  return docSpans(doc)[0];
}

function resourceAttrMap(doc: OtlpTraceDocument): Record<string, Record<string, any>> {
  return attrMap(doc.resourceSpans[0].resource.attributes);
}

// ─────────────────────────── 临时目录 / store / 服务器生命周期 ───────────────────────────

let tmpBase = '';
let seq = 0;
const savedOtelEnv: Record<string, string | undefined> = {};

beforeAll(() => {
  tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'starup-otel-'));
  for (const key of OTEL_ENV_KEYS) savedOtelEnv[key] = process.env[key];
});

afterAll(() => {
  for (const key of OTEL_ENV_KEYS) {
    if (savedOtelEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedOtelEnv[key];
  }
  try {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  } catch {
    /* Windows 文件句柄延迟释放时忽略清理失败（临时目录） */
  }
});

// ─────────────────────────── 本地 mock collector ───────────────────────────

type CollectorHandler = (
  req: http.IncomingMessage,
  res: http.ServerResponse,
  body: string,
  url: string
) => void;

interface ReceivedRequest {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

let collector: http.Server;
let collectorPort = 0;
let collectorUrl = '';
let collectorHandler: CollectorHandler;
let received: ReceivedRequest[] = [];

const defaultCollector: CollectorHandler = (_req, res) => {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end('{}');
};

beforeEach(async () => {
  clearOtelEnv();
  collectorHandler = defaultCollector;
  received = [];
  collector = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      const url = req.url || '';
      received.push({ method: req.method || '', url, headers: req.headers, body });
      collectorHandler(req, res, body, url);
    });
  });
  await new Promise<void>((resolve) => collector.listen(0, '127.0.0.1', resolve));
  collectorPort = (collector.address() as AddressInfo).port;
  collectorUrl = `http://127.0.0.1:${collectorPort}`;
});

afterEach(async () => {
  clearOtelEnv();
  await new Promise<void>((resolve) => {
    try {
      collector.closeAllConnections();
    } catch {
      /* ignore */
    }
    collector.close(() => resolve());
  });
});

// ─────────────────────────── 假 fetch / Response ───────────────────────────

function fakeResponse(status: number, body: string, statusText = ''): Response {
  return {
    status,
    statusText,
    text: async () => body,
  } as unknown as Response;
}

function fakeFetchReturning(status: number, body: string, statusText = ''): typeof fetch {
  return (async () => fakeResponse(status, body, statusText)) as unknown as typeof fetch;
}

function fakeFetchReject(error: unknown): typeof fetch {
  return (async () => {
    throw error;
  }) as unknown as typeof fetch;
}

async function expectReject(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (err) {
    return err as Error;
  }
  throw new Error('期望 Promise 被拒绝，但它成功了');
}

function errWith(over: { message?: string; name?: string; code?: string; cause?: unknown }): Error {
  const err = new Error(over.message ?? '');
  if (over.name) err.name = over.name;
  if (over.code !== undefined) (err as { code?: string }).code = over.code;
  if (over.cause !== undefined) (err as { cause?: unknown }).cause = over.cause;
  return err;
}

// ─────────────────────────── TaskTrace 工厂（纯内存构造） ───────────────────────────

function mkStats(over: Partial<TraceStats> = {}): TraceStats {
  return {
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
    approvals: 0,
    approvalsPending: 0,
    approvalsDenied: 0,
    receipts: 0,
    receiptFailed: 0,
    spansTotal: 0,
    spansTruncated: false,
    ...over,
  };
}

function mkSpan(id: string, over: Partial<TraceSpan> = {}): TraceSpan {
  return {
    id,
    kind: 'tool',
    name: 'read_file',
    title: '读取文件',
    status: 'ok',
    startedAt: NOW + 100,
    endedAt: NOW + 200,
    durationMs: 100,
    runId: null,
    detail: '读取 a.ts',
    ...over,
  };
}

function mkTrace(over: Partial<TaskTrace> = {}): TaskTrace {
  return {
    taskId: 'task-abc',
    title: '交付登录功能',
    sessionId: 'task-abc',
    agentName: 'Tester',
    cwd: 'D:\\repo\\secret',
    boardId: 'board-1',
    taskStatus: 'executing',
    generatedAt: NOW + 2_000,
    outcome: 'delivered',
    failureKind: null,
    failureSummary: null,
    startedAt: NOW,
    endedAt: NOW + 1_000,
    durationMs: 1_000,
    plan: null,
    receipt: null,
    stats: mkStats(),
    failures: [],
    spans: [],
    ...over,
  };
}

function mkFailure(over: Partial<TraceFailure> = {}): TraceFailure {
  return {
    kind: 'tests_failed',
    label: '测试失败',
    message: 'vitest 失败',
    at: NOW + 500,
    runId: 'run-1',
    source: 'event',
    ...over,
  };
}

function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

// ═══════════════════════════ 1. ID 确定性 ═══════════════════════════

describe('ID 确定性', () => {
  test('traceIdForTask 是 32 位小写 hex、确定性、非全零且与公式一致', () => {
    const id = traceIdForTask('task-1');
    expect(id).toMatch(/^[0-9a-f]{32}$/);
    expect(id).not.toMatch(/^0+$/);
    expect(id).toBe(traceIdForTask('task-1'));
    expect(id).toBe(sha256Hex('starup:task:task-1').slice(0, 32));
    expect(traceIdForTask('task-2')).not.toBe(id);
    const empty = traceIdForTask('');
    expect(empty).toMatch(/^[0-9a-f]{32}$/);
    expect(empty).not.toMatch(/^0+$/);
    expect(empty).toBe(sha256Hex('starup:task:').slice(0, 32));
  });

  test('traceSpanId 是 16 位小写 hex，同任务同来源稳定、不同任务/来源/root 互不相同', () => {
    const root = traceSpanId('task-1', 'root');
    expect(root).toMatch(/^[0-9a-f]{16}$/);
    expect(root).not.toMatch(/^0+$/);
    expect(root).toBe(traceSpanId('task-1', 'root'));
    expect(root).toBe(sha256Hex('starup:span:task-1:root').slice(0, 16));

    const a = traceSpanId('task-1', 'tool:a');
    const b = traceSpanId('task-1', 'tool:b');
    expect(a).toMatch(/^[0-9a-f]{16}$/);
    expect(a).toBe(traceSpanId('task-1', 'tool:a'));
    expect(a).not.toBe(b);
    expect(a).not.toBe(root);
    expect(traceSpanId('task-2', 'tool:a')).not.toBe(a);
  });

  test('buildOtlpTrace 的根/子 spanId 与 traceSpanId 公式一致', () => {
    const trace = mkTrace({ taskId: 'task-id-check', spans: [mkSpan('tool:1'), mkSpan('run:1', { kind: 'run', runId: 'run-1' })] });
    const list = docSpans(buildOtlpTrace(trace));
    expect(list[0].spanId).toBe(traceSpanId('task-id-check', 'root'));
    expect(list[1].spanId).toBe(traceSpanId('task-id-check', 'tool:1'));
    expect(list[2].spanId).toBe(traceSpanId('task-id-check', 'run:1'));
    expect(list.every((s) => s.traceId === traceIdForTask('task-id-check'))).toBe(true);
  });
});

// ═══════════════════════════ 2. 文档结构 ═══════════════════════════

describe('OTLP 文档结构', () => {
  test('resource attributes、scope 与默认占位符', () => {
    const withOpts = buildOtlpTrace(mkTrace(), { serviceName: '  starup-测试  ', version: '1.2.3' });
    expect(withOpts.resourceSpans).toHaveLength(1);
    const rs = withOpts.resourceSpans[0];
    expect(rs.resource.attributes).toEqual([
      { key: 'service.name', value: { stringValue: 'starup-测试' } },
      { key: 'service.version', value: { stringValue: '1.2.3' } },
      { key: 'telemetry.sdk.name', value: { stringValue: 'starup' } },
      { key: 'telemetry.sdk.language', value: { stringValue: 'typescript' } },
      { key: 'telemetry.sdk.version', value: { stringValue: '1.2.3' } },
      { key: 'starup.trace.schema', value: { stringValue: 'starup.trace/v1' } },
    ]);
    expect(rs.scopeSpans).toHaveLength(1);
    expect(rs.scopeSpans[0].scope).toEqual({ name: 'starup.trace', version: '1.2.3' });
    expect(OTLP_SCOPE_NAME).toBe('starup.trace');
    expect(OTLP_TRACES_PATH).toBe('/v1/traces');

    const defaults = buildOtlpTrace(mkTrace());
    expect(resourceAttrMap(defaults)['service.name']).toEqual({ stringValue: 'starup' });
    expect(resourceAttrMap(defaults)['service.version']).toEqual({ stringValue: 'unknown' });
    expect(resourceAttrMap(defaults)['telemetry.sdk.version']).toEqual({ stringValue: 'unknown' });
    expect(defaults.resourceSpans[0].scopeSpans[0].scope).toEqual({ name: 'starup.trace', version: 'unknown' });

    const blanks = buildOtlpTrace(mkTrace(), { serviceName: '   ', version: '  ' });
    expect(resourceAttrMap(blanks)['service.name']).toEqual({ stringValue: 'starup' });
    expect(resourceAttrMap(blanks)['service.version']).toEqual({ stringValue: 'unknown' });
  });

  test('根 span 字段、顺序与纳秒时间戳（毫秒四舍五入 × 1e6）', () => {
    const spans = [
      mkSpan('tool:1', { startedAt: NOW + 100, endedAt: NOW + 200 }),
      mkSpan('model:1', { kind: 'model', name: 'deepseek-chat', startedAt: NOW + 300, endedAt: NOW + 400 }),
    ];
    const trace = mkTrace({ taskId: 'task-root', startedAt: NOW + 10.4, endedAt: NOW + 10.6, spans });
    const doc = buildOtlpTrace(trace, { now: NOW + 9999, version: '2.0.0' });
    const list = docSpans(doc);
    expect(list).toHaveLength(3);
    const root = list[0];
    expect(root.spanId).toBe(traceSpanId('task-root', 'root'));
    expect('parentSpanId' in root).toBe(false);
    expect(root.parentSpanId).toBeUndefined();
    expect(root.name).toBe('starup.task');
    expect(root.kind).toBe(1);
    expect(root.traceId).toBe(traceIdForTask('task-root'));
    expect(root.startTimeUnixNano).toBe((BigInt(Math.round(NOW + 10.4)) * 1_000_000n).toString());
    expect(root.endTimeUnixNano).toBe((BigInt(Math.round(NOW + 10.6)) * 1_000_000n).toString());
    expect(typeof root.startTimeUnixNano).toBe('string');
    expect(typeof root.endTimeUnixNano).toBe('string');
    expect(root.startTimeUnixNano).toMatch(/^\d+$/);
    expect(root.endTimeUnixNano).toMatch(/^\d+$/);
    expect(msToUnixNano(NOW)).toBe((BigInt(NOW) * 1_000_000n).toString());
    expect(root.events).toEqual([]);
    // 顺序：根第一，其后严格保持 trace.spans 原顺序
    expect(list.slice(1).map((s) => s.spanId)).toEqual([
      traceSpanId('task-root', 'tool:1'),
      traceSpanId('task-root', 'model:1'),
    ]);
    expect(list.slice(1).map((s) => s.name)).toEqual(['starup.tool.read_file', 'starup.model.deepseek-chat']);
    expect(list.every((s) => s.traceId === root.traceId)).toBe(true);
  });

  test('根时间线回退：最早 span → generatedAt/now，并保证 end >= start', () => {
    // 缺 startedAt/endedAt：start = 最早 span.startedAt，end = opts.now
    const first = mkSpan('tool:earliest', { startedAt: NOW + 100, endedAt: NOW + 200 });
    const later = mkSpan('tool:later', { startedAt: NOW + 300, endedAt: NOW + 400 });
    const d1 = buildOtlpTrace(mkTrace({ startedAt: null, endedAt: null, generatedAt: NOW + 500, spans: [later, first] }), {
      now: NOW + 900,
    });
    expect(rootSpanOf(d1).startTimeUnixNano).toBe(msToUnixNano(NOW + 100));
    expect(rootSpanOf(d1).endTimeUnixNano).toBe(msToUnixNano(NOW + 900));

    // 既无 startedAt 也无 spans：start 回退 generatedAt；无 opts.now 时 end 也取 generatedAt
    const d2 = buildOtlpTrace(mkTrace({ startedAt: null, endedAt: null, generatedAt: NOW + 500, spans: [] }));
    expect(rootSpanOf(d2).startTimeUnixNano).toBe(msToUnixNano(NOW + 500));
    expect(rootSpanOf(d2).endTimeUnixNano).toBe(msToUnixNano(NOW + 500));

    // 无 spans 且无 generatedAt：start 回退 opts.now
    const d2b = buildOtlpTrace(
      mkTrace({ startedAt: null, endedAt: null, generatedAt: Number.NaN, spans: [] }),
      { now: NOW + 777 }
    );
    expect(rootSpanOf(d2b).startTimeUnixNano).toBe(msToUnixNano(NOW + 777));
    expect(rootSpanOf(d2b).endTimeUnixNano).toBe(msToUnixNano(NOW + 777));

    // startedAt 有、endedAt 缺失：end 取 opts.now ?? generatedAt
    const d3 = buildOtlpTrace(mkTrace({ startedAt: NOW + 100, endedAt: null, generatedAt: NOW + 500, spans: [] }));
    expect(rootSpanOf(d3).startTimeUnixNano).toBe(msToUnixNano(NOW + 100));
    expect(rootSpanOf(d3).endTimeUnixNano).toBe(msToUnixNano(NOW + 500));
    const d4 = buildOtlpTrace(
      mkTrace({ startedAt: NOW + 100, endedAt: null, generatedAt: NOW + 500, spans: [] }),
      { now: NOW + 650 }
    );
    expect(rootSpanOf(d4).endTimeUnixNano).toBe(msToUnixNano(NOW + 650));

    // endedAt 早于 startedAt → 钳制为 start；endedAt 缺失且 generatedAt 早于 start → 同为 start
    const d5 = buildOtlpTrace(mkTrace({ startedAt: NOW + 800, endedAt: NOW + 300, spans: [] }));
    expect(rootSpanOf(d5).startTimeUnixNano).toBe(msToUnixNano(NOW + 800));
    expect(rootSpanOf(d5).endTimeUnixNano).toBe(msToUnixNano(NOW + 800));
    const d6 = buildOtlpTrace(mkTrace({ startedAt: NOW + 800, endedAt: null, generatedAt: NOW + 500, spans: [] }));
    expect(rootSpanOf(d6).startTimeUnixNano).toBe(msToUnixNano(NOW + 800));
    expect(rootSpanOf(d6).endTimeUnixNano).toBe(msToUnixNano(NOW + 800));

    // 非法 startedAt（NaN）按缺失处理
    const d7 = buildOtlpTrace(
      mkTrace({ startedAt: Number.NaN, endedAt: NOW + 900, generatedAt: NOW + 200, spans: [first] })
    );
    expect(rootSpanOf(d7).startTimeUnixNano).toBe(msToUnixNano(NOW + 100));
    expect(rootSpanOf(d7).endTimeUnixNano).toBe(msToUnixNano(NOW + 900));
  });

  test.each([
    ['delivered', null, { code: 1 }],
    ['failed', 'tool_error', { code: 2, message: 'tool_error' }],
    ['failed', null, { code: 2, message: 'failed' }],
    ['paused', 'budget_exceeded', { code: 2, message: 'budget_exceeded' }],
    ['paused', null, { code: 0 }],
    ['active', null, { code: 0 }],
    ['idle', null, { code: 0 }],
    ['unknown', null, { code: 0 }],
  ] as Array<[TraceOutcome, TraceFailureKind | null, Record<string, unknown>]>)(
    '根 span 状态映射：outcome=%s failureKind=%s',
    (outcome, failureKind, expected) => {
      const trace = mkTrace({ outcome, failureKind, failureSummary: 'SECRET_SUMMARY_NOT_IN_STATUS' });
      const root = rootSpanOf(buildOtlpTrace(trace));
      expect(root.status).toEqual(expected);
      expect(JSON.stringify(root.status)).not.toContain('SECRET_SUMMARY_NOT_IN_STATUS');
    }
  );

  test('未知/越界 outcome 按未定处理（code 0）', () => {
    const root = rootSpanOf(buildOtlpTrace(mkTrace({ outcome: 'weird' as TraceOutcome })));
    expect(root.status).toEqual({ code: 0 });
  });

  test.each([
    ['ok', { code: 1 }],
    ['info', { code: 1 }],
    ['failed', { code: 2, message: 'failed' }],
    ['stopped', { code: 2, message: 'stopped' }],
    ['waiting', { code: 0 }],
  ] as Array<[TraceSpanStatus, Record<string, unknown>]>)('子 span 状态映射：%s', (status, expected) => {
    const trace = mkTrace({ spans: [mkSpan('tool:status', { status })] });
    const child = docSpans(buildOtlpTrace(trace))[1];
    expect(child.status).toEqual(expected);
  });
});

// ═══════════════════════════ 3. 父子树 ═══════════════════════════

describe('父子树与 runId 映射', () => {
  const taskId = 'task-tree';
  const trace = mkTrace({
    taskId,
    spans: [
      mkSpan('run:r1', { kind: 'run', name: 'execute', runId: 'r1', startedAt: NOW + 10, endedAt: NOW + 900 }),
      mkSpan('tool:r1-1', { runId: 'r1', startedAt: NOW + 20 }),
      mkSpan('tool:missing-run', { runId: 'r-404' }),
      mkSpan('tool:no-run', { runId: null }),
      mkSpan('run:r2', { kind: 'run', name: 'review', runId: 'r2', startedAt: NOW + 30, endedAt: NOW + 950 }),
      mkSpan('tool:r2-1', { runId: 'r2' }),
      // 同一 runId 的第二个 run span：映射取第一条
      mkSpan('run:dup', { kind: 'run', name: 'dup', runId: 'r1' }),
      mkSpan('tool:after-dup', { runId: 'r1' }),
      // run span 的 runId 与自身 id 相同：不得自指
      mkSpan('run:self', { kind: 'run', name: 'self', runId: 'run:self' }),
      mkSpan('tool:self-run', { runId: 'run:self' }),
      // runId 恰好等于某个 run span 的 id（不是其 runId）：不应命中映射
      mkSpan('tool:run-id-as-runId', { runId: 'run:r1' }),
      // 非 run span 无 kind 的 model 子 span 也按 runId 归属
      mkSpan('model:r2', { kind: 'model', name: 'deepseek-chat', runId: 'r2' }),
    ],
  });
  const doc = buildOtlpTrace(trace);
  const spans = docSpans(doc);
  const bySourceId = new Map<string, JsonSpan>();
  spans.slice(1).forEach((s, i) => bySourceId.set(trace.spans[i].id, s));
  const rootId = spans[0].spanId;

  test('根 span 第一且无 parentSpanId；子 span 顺序、spanId 与 traceSpanId 一致', () => {
    expect(spans[0].name).toBe('starup.task');
    expect(spans[0].spanId).toBe(traceSpanId(taskId, 'root'));
    expect(spans[0].parentSpanId).toBeUndefined();
    expect(spans.slice(1)).toHaveLength(trace.spans.length);
    trace.spans.forEach((src, i) => {
      const s = spans[i + 1];
      expect(s.spanId).toBe(traceSpanId(taskId, src.id));
      expect(s.traceId).toBe(spans[0].traceId);
    });
  });

  test('run span 父 = 根；有 runId 的子 span 指向首个对应 run span；缺失/找不到 = 根', () => {
    const run1 = bySourceId.get('run:r1')!;
    const run2 = bySourceId.get('run:r2')!;
    const runDup = bySourceId.get('run:dup')!;
    const runSelf = bySourceId.get('run:self')!;

    expect(run1.parentSpanId).toBe(rootId);
    expect(run2.parentSpanId).toBe(rootId);
    expect(runDup.parentSpanId).toBe(rootId);
    expect(runSelf.parentSpanId).toBe(rootId);
    expect(runSelf.spanId).toBe(traceSpanId(taskId, 'run:self'));

    expect(bySourceId.get('tool:r1-1')!.parentSpanId).toBe(run1.spanId);
    expect(bySourceId.get('tool:r2-1')!.parentSpanId).toBe(run2.spanId);
    expect(bySourceId.get('model:r2')!.parentSpanId).toBe(run2.spanId);
    // 同 runId 的第二个 run span 不抢映射
    expect(bySourceId.get('tool:after-dup')!.parentSpanId).toBe(run1.spanId);
    expect(runDup.spanId).not.toBe(run1.spanId);
    // runId 与自身 id 相同的 run span 被其他 span 引用时指向它
    expect(bySourceId.get('tool:self-run')!.parentSpanId).toBe(runSelf.spanId);
    expect(runSelf.parentSpanId).not.toBe(runSelf.spanId);
    // runId 等于 run span 的 id 不等于 runId → 不命中
    expect(bySourceId.get('tool:run-id-as-runId')!.parentSpanId).toBe(rootId);

    // 缺失或找不到 run
    expect(bySourceId.get('tool:missing-run')!.parentSpanId).toBe(rootId);
    expect(bySourceId.get('tool:no-run')!.parentSpanId).toBe(rootId);
  });

  test('所有子 span 的 parentSpanId 都是本次文档中真实存在且不等于自身的 spanId', () => {
    const known = new Set(spans.slice(1).map((s) => s.spanId));
    expect(known.has(rootId)).toBe(false);
    const allWithRoot = new Set([rootId, ...known]);
    for (const s of spans.slice(1)) {
      expect(typeof s.parentSpanId).toBe('string');
      expect(allWithRoot.has(s.parentSpanId)).toBe(true);
      expect(s.parentSpanId).not.toBe(s.spanId);
    }
    expect(spans[0].parentSpanId).toBeUndefined();
  });
});

// ═══════════════════════════ 4. 属性 ═══════════════════════════

describe('根 span attributes', () => {
  const trace = mkTrace({
    taskId: 'task-attrs',
    agentName: '  Agent\tOne\n  ',
    taskStatus: 'executing',
    outcome: 'paused',
    failureKind: 'tests_failed',
    failureSummary: 'SECRET',
    plan: { status: 'paused', summary: 'SECRET', pauseKind: 'tests_failed', pauseReason: 'SECRET', error: 'SECRET', runCount: 2 },
    receipt: { id: 'rc-1', status: 'failed', createdAt: NOW + 900 },
    stats: mkStats({
      runs: 3,
      runsFailed: 1,
      runsStopped: 2,
      modelCalls: 4,
      promptTokens: 100,
      completionTokens: 40,
      cachedTokens: 25,
      cacheHitRate: 0.25,
      costUsd: 0.0123,
      toolCalls: 6,
      toolFailures: 1,
      rateLimitWaits: 2,
      rateLimitWaitMs: 1500,
      approvals: 3,
      approvalsDenied: 1,
      receipts: 2,
      receiptFailed: 1,
      spansTotal: 420,
      spansTruncated: true,
    }),
    failures: [mkFailure(), mkFailure({ at: NOW + 600 })],
  });
  const root = rootSpanOf(buildOtlpTrace(trace));
  const attrs = attrMap(root.attributes);

  test('基础枚举/标识与 AnyValue 类型（string/int/double/bool）', () => {
    expect(attrs['starup.task.id']).toEqual({ stringValue: 'task-attrs' });
    expect(attrs['starup.task.status']).toEqual({ stringValue: 'executing' });
    expect(attrs['starup.task.outcome']).toEqual({ stringValue: 'paused' });
    expect(attrs['starup.failure.kind']).toEqual({ stringValue: 'tests_failed' });
    expect(attrs['starup.agent.name']).toEqual({ stringValue: 'Agent One' });
    expect(attrs['starup.plan.status']).toEqual({ stringValue: 'paused' });
    expect(attrs['starup.receipt.status']).toEqual({ stringValue: 'failed' });

    const expectedInts: Record<string, number> = {
      runs: 3,
      runs_failed: 1,
      runs_stopped: 2,
      model_calls: 4,
      prompt_tokens: 100,
      completion_tokens: 40,
      cached_tokens: 25,
      tool_calls: 6,
      tool_failures: 1,
      rate_limit_waits: 2,
      rate_limit_wait_ms: 1500,
      approvals: 3,
      approvals_denied: 1,
      receipts: 2,
      receipt_failed: 1,
      spans_total: 420,
      failures_total: 2,
    };
    for (const [name, value] of Object.entries(expectedInts)) {
      expect(attrs[`starup.stats.${name}`]).toEqual({ intValue: String(value) });
    }
    expect(attrs['starup.stats.cache_hit_rate']).toEqual({ doubleValue: 0.25 });
    expect(attrs['starup.stats.cost_usd']).toEqual({ doubleValue: 0.0123 });
    expect(attrs['starup.stats.spans_truncated']).toEqual({ boolValue: true });
    expect(attrs['starup.task.in_progress']).toEqual({ boolValue: true });
    expect(root.status).toEqual({ code: 2, message: 'tests_failed' });
  });

  test('属性数为 28（≤32），key 不重复，且完整时全部保留', () => {
    const keys = attrList(root.attributes).map((a) => a.key);
    expect(keys).toHaveLength(28);
    expect(keys.length).toBeLessThanOrEqual(OTLP_MAX_ROOT_ATTRIBUTES);
    expect(OTLP_MAX_ROOT_ATTRIBUTES).toBe(32);
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys[0]).toBe('starup.task.id');
    expect(keys.slice(-2)).toEqual(['starup.stats.failures_total', 'starup.task.in_progress']);
  });

  test('cacheHitRate 为 null 时省略该属性；0 是有效值保留', () => {
    const nullRoot = rootSpanOf(buildOtlpTrace(mkTrace({ stats: mkStats({ cacheHitRate: null }) })));
    expect(attrMap(nullRoot.attributes)['starup.stats.cache_hit_rate']).toBeUndefined();
    expect(attrList(nullRoot.attributes).map((a) => a.key)).not.toContain('starup.stats.cache_hit_rate');

    const zeroRoot = rootSpanOf(buildOtlpTrace(mkTrace({ stats: mkStats({ cacheHitRate: 0, promptTokens: 10 }) })));
    expect(attrMap(zeroRoot.attributes)['starup.stats.cache_hit_rate']).toEqual({ doubleValue: 0 });
  });

  test('非有限数值跳过该属性，其余属性不受影响', () => {
    const broken = mkTrace({
      stats: mkStats({
        costUsd: Number.NaN,
        promptTokens: Number.POSITIVE_INFINITY,
        completionTokens: Number.NEGATIVE_INFINITY,
        cacheHitRate: Number.NaN,
        toolCalls: 2,
        spansTruncated: true,
      }),
    });
    const brokenAttrs = attrMap(rootSpanOf(buildOtlpTrace(broken)).attributes);
    expect(brokenAttrs['starup.stats.cost_usd']).toBeUndefined();
    expect(brokenAttrs['starup.stats.prompt_tokens']).toBeUndefined();
    expect(brokenAttrs['starup.stats.completion_tokens']).toBeUndefined();
    expect(brokenAttrs['starup.stats.cache_hit_rate']).toBeUndefined();
    expect(brokenAttrs['starup.stats.tool_calls']).toEqual({ intValue: '2' });
    expect(brokenAttrs['starup.stats.spans_truncated']).toEqual({ boolValue: true });
    // 浮点成本 0 保留
    expect(brokenAttrs['starup.stats.cost_usd']).toBeUndefined();
    const zeroCost = attrMap(rootSpanOf(buildOtlpTrace(mkTrace({ stats: mkStats({ costUsd: 0 }) }))).attributes);
    expect(zeroCost['starup.stats.cost_usd']).toEqual({ doubleValue: 0 });
  });

  test('缺少可选字段时省略对应属性', () => {
    const minimal = mkTrace({ failureKind: null, plan: null, receipt: null });
    const minimalAttrs = attrMap(rootSpanOf(buildOtlpTrace(minimal)).attributes);
    expect(minimalAttrs['starup.failure.kind']).toBeUndefined();
    expect(minimalAttrs['starup.plan.status']).toBeUndefined();
    expect(minimalAttrs['starup.receipt.status']).toBeUndefined();
    expect(minimalAttrs['starup.task.id']).toEqual({ stringValue: 'task-abc' });
    expect(minimalAttrs['starup.stats.failures_total']).toEqual({ intValue: '0' });
    // 缺 stats 对象时不崩溃（只保留 task.in_progress 与 failures_total）
    const noStats = buildOtlpTrace({ ...minimal, stats: undefined as unknown as TraceStats });
    const noStatsAttrs = attrMap(rootSpanOf(noStats).attributes);
    expect(noStatsAttrs['starup.task.id']).toEqual({ stringValue: 'task-abc' });
    expect(noStatsAttrs['starup.task.in_progress']).toEqual({ boolValue: false });
  });

  test.each([
    ['active', true],
    ['paused', true],
    ['idle', true],
    ['delivered', false],
    ['failed', false],
    ['unknown', false],
  ] as Array<[TraceOutcome, boolean]>)('in_progress 口径：outcome=%s → %s', (outcome, expected) => {
    const attrsOfOutcome = attrMap(
      rootSpanOf(buildOtlpTrace(mkTrace({ outcome, failureKind: null }))).attributes
    );
    expect(attrsOfOutcome['starup.task.in_progress']).toEqual({ boolValue: expected });
  });

  test('字符串属性清洗控制字符/折叠空白/截断（id≤200、name≤160、agent/status≤120）', () => {
    const longAgent = `  Agent\u0000\u0001\n\t  ${'a'.repeat(300)}  `;
    const longStatus = `run\u007fning\n${'s'.repeat(300)}`;
    const longTaskId = `task\u0001${'t'.repeat(300)}`;
    const trace = mkTrace({ taskId: longTaskId, agentName: longAgent, taskStatus: longStatus });
    const attrs = attrMap(rootSpanOf(buildOtlpTrace(trace)).attributes);
    const agent = attrs['starup.agent.name'].stringValue as string;
    expect(agent.length).toBe(120);
    expect(agent.startsWith('Agent a')).toBe(true);
    expect(agent).not.toMatch(/[\u0000-\u001f\u007f]/);
    expect(agent).not.toMatch(/\s{2,}/);
    const status = attrs['starup.task.status'].stringValue as string;
    expect(status.length).toBe(120);
    expect(status.startsWith('run ning s')).toBe(true);
    expect(status).not.toMatch(/[\u0000-\u001f\u007f]/);
    const id = attrs['starup.task.id'].stringValue as string;
    expect(id.length).toBe(200);
    expect(id.startsWith('task t')).toBe(true);
    expect(id).not.toMatch(/[\u0000-\u001f\u007f]/);
    // traceId 仍基于原始 taskId，而不是截断后的属性值
    expect(rootSpanOf(buildOtlpTrace(trace)).traceId).toBe(traceIdForTask(longTaskId));
    // 空白 agent 归空串
    const blank = attrMap(rootSpanOf(buildOtlpTrace(mkTrace({ agentName: ' \n\t\u0000 ' }))).attributes);
    expect(blank['starup.agent.name']).toEqual({ stringValue: '' });
  });
});

describe('子 span attributes 与名称', () => {
  test('model=tool 的 kind 数值、name、状态、source_id、open、run.id', () => {
    const taskId = 'task-attrs-child';
    const trace = mkTrace({
      taskId,
      spans: [
        mkSpan('model:1', {
          kind: 'model',
          name: 'deepseek-chat',
          status: 'info',
          startedAt: NOW + 100,
          endedAt: null,
          durationMs: 250,
          runId: null,
        }),
        mkSpan('tool:1', {
          kind: 'tool',
          name: '  read\n\tfile\u0000  ',
          status: 'ok',
          startedAt: NOW + 300,
          endedAt: NOW + 350,
          durationMs: 50,
          runId: 'run-1',
        }),
      ],
    });
    const list = docSpans(buildOtlpTrace(trace));
    const model = list[1];
    expect(model.kind).toBe(3); // SPAN_KIND_CLIENT
    expect(model.name).toBe('starup.model.deepseek-chat');
    expect(model.startTimeUnixNano).toBe(msToUnixNano(NOW + 100));
    expect(model.endTimeUnixNano).toBe(msToUnixNano(NOW + 350)); // start + durationMs
    expect(model.parentSpanId).toBe(traceSpanId(taskId, 'root'));
    const modelAttrs = attrMap(model.attributes);
    expect(attrList(model.attributes).map((a) => a.key)).toEqual([
      'starup.span.kind',
      'starup.span.name',
      'starup.span.status',
      'starup.span.source_id',
      'starup.span.open',
    ]);
    expect(modelAttrs['starup.span.kind']).toEqual({ stringValue: 'model' });
    expect(modelAttrs['starup.span.name']).toEqual({ stringValue: 'deepseek-chat' });
    expect(modelAttrs['starup.span.status']).toEqual({ stringValue: 'info' });
    expect(modelAttrs['starup.span.source_id']).toEqual({ stringValue: 'model:1' });
    expect(modelAttrs['starup.span.open']).toEqual({ boolValue: true });
    expect(modelAttrs['starup.run.id']).toBeUndefined();

    const tool = list[2];
    expect(tool.kind).toBe(1); // SPAN_KIND_INTERNAL
    expect(tool.name).toBe('starup.tool.read file');
    expect(tool.parentSpanId).toBe(traceSpanId(taskId, 'root'));
    const toolAttrs = attrMap(tool.attributes);
    expect(attrList(tool.attributes).map((a) => a.key)).toEqual([
      'starup.span.kind',
      'starup.span.name',
      'starup.span.status',
      'starup.span.source_id',
      'starup.span.open',
      'starup.run.id',
    ]);
    expect(toolAttrs['starup.span.name']).toEqual({ stringValue: 'read file' });
    expect(toolAttrs['starup.span.open']).toEqual({ boolValue: false });
    expect(toolAttrs['starup.run.id']).toEqual({ stringValue: 'run-1' });
    // 只导出白名单属性，不含 title / detail 等自由文本
    expect(Object.keys(toolAttrs).sort()).toEqual([
      'starup.run.id',
      'starup.span.kind',
      'starup.span.name',
      'starup.span.open',
      'starup.span.source_id',
      'starup.span.status',
    ]);
  });

  test('span.name 为空/纯空白时名称退化为 starup.<kind>；名称截断 120、属性 name 截断 160', () => {
    const longName = 'x'.repeat(300);
    const longId = `tool:${'i'.repeat(260)}`;
    const trace = mkTrace({
      taskId: 'task-long-name',
      spans: [
        mkSpan('tool:long', { name: longName }),
        mkSpan('tool:blank', { name: ' \n\t\u0000 ' }),
        mkSpan('tool:weird', { name: 'a\u0000b\tc\n  d' }),
        mkSpan(longId, { name: 'read', runId: `ru\u0000${'n'.repeat(260)}` }),
      ],
    });
    const list = docSpans(buildOtlpTrace(trace));
    expect(list[1].name).toBe(`starup.tool.${'x'.repeat(108)}`);
    expect(list[1].name.length).toBe(120);
    expect(attrMap(list[1].attributes)['starup.span.name']).toEqual({ stringValue: 'x'.repeat(160) });

    expect(list[2].name).toBe('starup.tool');
    expect(attrMap(list[2].attributes)['starup.span.name']).toEqual({ stringValue: '' });

    expect(list[3].name).toBe('starup.tool.a b c d');
    expect(attrMap(list[3].attributes)['starup.span.name']).toEqual({ stringValue: 'a b c d' });

    expect(list[4].spanId).toBe(traceSpanId('task-long-name', longId));
    expect(list[4].name).toBe('starup.tool.read');
    const longAttrs = attrMap(list[4].attributes);
    expect(longAttrs['starup.span.source_id']).toEqual({ stringValue: longId.slice(0, 200) });
    expect(longAttrs['starup.run.id']).toEqual({ stringValue: ('ru ' + 'n'.repeat(260)).slice(0, 200) });
    expect((longAttrs['starup.run.id'].stringValue as string).length).toBe(200);
    expect(longAttrs['starup.span.source_id'].stringValue).not.toContain('\u0000');
  });

  test('子 span 时间：非法 startedAt 回退根 start；endedAt 缺失按 durationMs/根 end；负时长钳制为 0', () => {
    const trace = mkTrace({
      taskId: 'task-child-time',
      startedAt: NOW,
      endedAt: NOW + 1000,
      spans: [
        mkSpan('tool:bad-start', { startedAt: Number.NaN, endedAt: NOW + 900, durationMs: null }),
        mkSpan('tool:bad-both', { startedAt: Number.NaN, endedAt: null, durationMs: null }),
        mkSpan('tool:negative', { startedAt: NOW + 500, endedAt: NOW + 400, durationMs: -100 }),
        mkSpan('tool:negative-dur', { startedAt: NOW + 500, endedAt: null, durationMs: -50 }),
        mkSpan('tool:fraction', { startedAt: NOW + 10, endedAt: null, durationMs: 12.6 }),
        mkSpan('tool:open-zero', { startedAt: NOW + 20, endedAt: null, durationMs: 0 }),
        mkSpan('tool:closed-duration-ignored', { startedAt: NOW + 30, endedAt: NOW + 60, durationMs: 9999 }),
      ],
    });
    const list = docSpans(buildOtlpTrace(trace));
    const at = (i: number) => ({
      start: list[i].startTimeUnixNano as string,
      end: list[i].endTimeUnixNano as string,
      open: attrMap(list[i].attributes)['starup.span.open'].boolValue as boolean,
    });

    expect(at(1)).toEqual({ start: msToUnixNano(NOW), end: msToUnixNano(NOW + 900), open: false });
    expect(at(2)).toEqual({ start: msToUnixNano(NOW), end: msToUnixNano(NOW + 1000), open: true });
    expect(at(3)).toEqual({ start: msToUnixNano(NOW + 500), end: msToUnixNano(NOW + 500), open: false });
    expect(at(4)).toEqual({ start: msToUnixNano(NOW + 500), end: msToUnixNano(NOW + 500), open: true });
    expect(at(5)).toEqual({ start: msToUnixNano(NOW + 10), end: msToUnixNano(NOW + 22.6), open: true });
    expect(at(6)).toEqual({ start: msToUnixNano(NOW + 20), end: msToUnixNano(NOW + 20), open: true });
    // endedAt 存在时忽略 durationMs
    expect(at(7)).toEqual({ start: msToUnixNano(NOW + 30), end: msToUnixNano(NOW + 60), open: false });
  });
});

// ═══════════════════════════ 5. 默认脱敏 ═══════════════════════════

describe('默认脱敏与失败事件', () => {
  const M = 'SECRET_MARKER_9f3a';

  function sensitiveTrace(over: Partial<TaskTrace> = {}): TaskTrace {
    return mkTrace({
      title: `${M}_title`,
      cwd: `C:\\work\\${M}_cwd`,
      sessionId: `${M}_session`,
      boardId: `${M}_board`,
      failureSummary: `${M}_failureSummary`,
      agentName: 'Tester 007',
      plan: {
        status: 'paused',
        summary: `${M}_plan_summary`,
        pauseKind: `${M}_pause_kind`,
        pauseReason: `${M}_pause_reason`,
        error: `${M}_plan_error`,
        runCount: 2,
      },
      receipt: { id: `${M}_receipt_id`, status: 'failed', createdAt: NOW + 900 },
      spans: [
        mkSpan('run:1', {
          kind: 'run',
          name: 'execute',
          title: `${M}_run_title`,
          detail: `${M}_run_detail ${M}_command_output`,
          runId: 'run-1',
          startedAt: NOW + 100,
          endedAt: NOW + 500,
        }),
        mkSpan('tool:1', {
          kind: 'tool',
          name: 'read_file',
          title: `${M}_tool_title`,
          detail: `${M}_tool_detail ${M}_command_output`,
          runId: 'run-1',
          status: 'failed',
          startedAt: NOW + 200,
          endedAt: NOW + 300,
        }),
      ],
      failures: [
        {
          kind: 'tests_failed',
          label: `${M}_failure_label`,
          message: `${M}_failure_message ${M}_command_output`,
          at: NOW + 250,
          runId: 'run-1',
          source: 'event',
        },
        {
          kind: 'tool_error',
          label: `${M}_failure_label2`,
          message: `${M}_failure_message2`,
          at: NOW + 260,
          runId: null,
          source: 'run',
        },
      ],
      ...over,
    });
  }

  test('title/cwd/plan/receipt/span.title/span.detail/failure.message 等自由文本不进入文档', () => {
    const trace = sensitiveTrace({ outcome: 'delivered', failureKind: null });
    const doc = buildOtlpTrace(trace, { now: NOW + 2000, version: '1.0.0' });
    const serialized = JSON.stringify(doc);
    expect(serialized).not.toContain(M);
    expect(serialized).not.toContain('SECRET');
    expect(serialized).not.toContain('C:\\\\work');
    // 自由文本字段名本身也不应出现（键或值）
    // 注意：span.status 允许出现 { code, message }（message 仅取 failureKind 或 failed），
    // 因此这里不禁止 "message" 这个键，而是禁止自由文本字段名，并另行断言 status.message 的取值受限。
    for (const forbiddenKey of [
      '"title"',
      '"detail"',
      '"failureSummary"',
      '"cwd"',
      '"summary"',
      '"pauseReason"',
      '"pauseKind"',
      '"error"',
      '"label"',
      '"command"',
      '"sessionId"',
      '"boardId"',
      '"receiptId"',
    ]) {
      expect(serialized).not.toContain(forbiddenKey);
    }
    for (const s of docSpans(doc)) {
      if (s.status && typeof s.status.message === 'string') {
        expect(['failed', 'delivered', 'paused', 'tests_failed', 'tool_error']).toContain(s.status.message);
      }
    }
    // 机器标识与白名单枚举保留
    expect(serialized).toContain('Tester 007');
    expect(serialized).toContain('starup.tool.read_file');
    expect(serialized).toContain('starup.run.execute');
    expect(serialized).toContain('"starup.task"');
    const root = rootSpanOf(doc);
    expect(attrMap(root.attributes)['starup.agent.name']).toEqual({ stringValue: 'Tester 007' });
    expect(attrMap(root.attributes)['starup.plan.status']).toEqual({ stringValue: 'paused' });
    expect(attrMap(root.attributes)['starup.receipt.status']).toEqual({ stringValue: 'failed' });
    expect(root.status).toEqual({ code: 1 });
    // 子 span 仍只含白名单属性：kind/name/status/source_id/open/run.id
    for (const child of docSpans(doc).slice(1)) {
      expect(Object.keys(attrMap(child.attributes)).every((k) => k.startsWith('starup.span.') || k === 'starup.run.id')).toBe(true);
    }
  });

  test('失败态根 span 的 status.message 只取 failureKind（或 failed），不含 failureSummary', () => {
    const failed = sensitiveTrace({ outcome: 'failed', failureKind: 'tests_failed' });
    const root = rootSpanOf(buildOtlpTrace(failed));
    expect(root.status).toEqual({ code: 2, message: 'tests_failed' });
    expect(JSON.stringify(root)).not.toContain(M);

    const paused = sensitiveTrace({ outcome: 'paused', failureKind: 'tool_error' });
    const pausedRoot = rootSpanOf(buildOtlpTrace(paused));
    expect(pausedRoot.status).toEqual({ code: 2, message: 'tool_error' });
    expect(JSON.stringify(pausedRoot)).not.toContain(M);

    const noKind = sensitiveTrace({ outcome: 'failed', failureKind: null });
    const noKindRoot = rootSpanOf(buildOtlpTrace(noKind));
    expect(noKindRoot.status).toEqual({ code: 2, message: 'failed' });
    expect(JSON.stringify(noKindRoot)).not.toContain(M);
  });

  test('根 span 的 events 只含 kind/source/run_id，时间钳制在根 [start,end]，不含 message/label', () => {
    const trace = mkTrace({
      taskId: 'task-events',
      startedAt: NOW,
      endedAt: NOW + 1000,
      failures: [
        mkFailure({
          kind: 'tests_failed',
          at: NOW - 5000,
          runId: 'run-1',
          source: 'event',
          label: `${M}_label1`,
          message: `${M}_msg1`,
        }),
        mkFailure({
          kind: 'tool_error',
          at: NOW + 250,
          runId: null,
          source: 'run',
          label: `${M}_label2`,
          message: `${M}_msg2`,
        }),
        mkFailure({
          kind: 'model_error',
          at: NOW + 99999,
          runId: 'run-2',
          source: 'event',
          label: `${M}_label3`,
          message: `${M}_msg3`,
        }),
        mkFailure({
          kind: 'budget_exceeded',
          at: Number.NaN,
          runId: null,
          source: 'plan',
          label: `${M}_label4`,
          message: `${M}_msg4`,
        }),
        mkFailure({
          kind: 'interrupted',
          at: NOW + 400,
          runId: 'r'.repeat(250),
          source: 'receipt',
          label: `${M}_label5`,
          message: `${M}_msg5`,
        }),
      ],
    });
    const root = rootSpanOf(buildOtlpTrace(trace));
    const events = root.events as JsonSpan[];
    expect(events).toHaveLength(5);
    for (const ev of events) {
      expect(ev.name).toBe('starup.failure');
      expect(typeof ev.timeUnixNano).toBe('string');
      expect(ev.timeUnixNano).toMatch(/^\d+$/);
    }
    expect(events[0].timeUnixNano).toBe(msToUnixNano(NOW));
    expect(attrMap(events[0].attributes)).toEqual({
      'starup.failure.kind': { stringValue: 'tests_failed' },
      'starup.failure.source': { stringValue: 'event' },
      'starup.failure.run_id': { stringValue: 'run-1' },
    });
    expect(Object.keys(attrMap(events[0].attributes)).sort()).toEqual([
      'starup.failure.kind',
      'starup.failure.run_id',
      'starup.failure.source',
    ]);

    expect(events[1].timeUnixNano).toBe(msToUnixNano(NOW + 250));
    expect(attrMap(events[1].attributes)).toEqual({
      'starup.failure.kind': { stringValue: 'tool_error' },
      'starup.failure.source': { stringValue: 'run' },
    });
    expect(Object.keys(attrMap(events[1].attributes)).sort()).toEqual([
      'starup.failure.kind',
      'starup.failure.source',
    ]);

    expect(events[2].timeUnixNano).toBe(msToUnixNano(NOW + 1000)); // > rootEnd → rootEnd
    expect(events[3].timeUnixNano).toBe(msToUnixNano(NOW)); // 非法 at → rootStart
    expect(events[4].timeUnixNano).toBe(msToUnixNano(NOW + 400));
    expect(attrMap(events[4].attributes)['starup.failure.run_id']).toEqual({ stringValue: 'r'.repeat(200) });
    expect(attrMap(events[4].attributes)['starup.failure.source']).toEqual({ stringValue: 'receipt' });

    const eventJson = JSON.stringify(events);
    expect(eventJson).not.toContain(M);
    expect(eventJson).not.toContain('"message"');
    expect(eventJson).not.toContain('"label"');
    expect(eventJson).not.toContain('run_id":"run-2""'); // 仅为确认 run-2 仅出现在它自己的事件
    expect(attrMap(root.attributes)['starup.stats.failures_total']).toEqual({ intValue: '5' });
    // delivered 任务即使有历史失败信号，根状态仍为 OK
    expect(root.status).toEqual({ code: 1 });
  });

  test('失败事件最多 50 条（trace.failures 更多时截断，failures_total 仍按实际总数）', () => {
    const failures = Array.from({ length: 60 }, (_, i) =>
      mkFailure({ at: NOW + i * 10, runId: null, label: `${M}_L${i}`, message: `${M}_M${i}` })
    );
    const root = rootSpanOf(buildOtlpTrace(mkTrace({ taskId: 'task-many-events', failures })));
    const events = root.events as JsonSpan[];
    expect(OTLP_MAX_FAILURE_EVENTS).toBe(50);
    expect(events).toHaveLength(50);
    expect(events[0].timeUnixNano).toBe(msToUnixNano(NOW));
    expect(events[49].timeUnixNano).toBe(msToUnixNano(NOW + 490));
    expect(JSON.stringify(events)).not.toContain(M);
    expect(attrMap(root.attributes)['starup.stats.failures_total']).toEqual({ intValue: '60' });
  });

  test('失败事件时间在根 end < start 时仍落在唯一时间点', () => {
    const trace = mkTrace({
      startedAt: NOW + 500,
      endedAt: NOW + 100, // 会被钳制为 start
      failures: [mkFailure({ at: NOW + 200 }), mkFailure({ at: NOW + 900 })],
    });
    const root = rootSpanOf(buildOtlpTrace(trace));
    const events = root.events as JsonSpan[];
    expect(events[0].timeUnixNano).toBe(msToUnixNano(NOW + 500));
    expect(events[1].timeUnixNano).toBe(msToUnixNano(NOW + 500));
  });
});

// ═══════════════════════════ 6. 环境配置解析 ═══════════════════════════

describe('环境配置解析（getOtelExporterStatus / resolveOtelConfig）', () => {
  const STATUS_KEYS = [
    'configured',
    'endpointHost',
    'endpointSource',
    'error',
    'headersConfigured',
    'serviceName',
    'timeoutMs',
  ];

  test('无任何 OTEL_* 环境变量 → 未配置且 error 为 null', () => {
    const status = getOtelExporterStatus({});
    expect(status).toEqual({
      configured: false,
      endpointHost: null,
      endpointSource: null,
      serviceName: 'starup',
      timeoutMs: OTLP_DEFAULT_TIMEOUT_MS,
      headersConfigured: false,
      error: null,
    });
    expect(OTLP_DEFAULT_TIMEOUT_MS).toBe(10_000);
    expect(OTLP_MIN_TIMEOUT_MS).toBe(1_000);
    expect(OTLP_MAX_TIMEOUT_MS).toBe(30_000);
    expect(Object.keys(status).sort()).toEqual(STATUS_KEYS);
    const cfg = resolveOtelConfig({});
    expect(cfg.endpoint).toBeNull();
    expect(cfg.headers).toEqual([]);
    expect(cfg.endpointRaw).toBeNull();
  });

  test('OTEL_EXPORTER_OTLP_TRACES_ENDPOINT 优先于 base，作为完整地址不追加路径', () => {
    const env: NodeJS.ProcessEnv = {
      OTEL_EXPORTER_OTLP_ENDPOINT: 'http://base.local:4318/ignored',
      OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: 'https://traces.example.com:4319/custom/otlp?token=HIDDEN_TOKEN#frag',
    };
    const status = getOtelExporterStatus(env);
    expect(status).toMatchObject({
      configured: true,
      endpointHost: 'traces.example.com:4319',
      endpointSource: 'traces',
      error: null,
    });
    const cfg = resolveOtelConfig(env);
    expect(cfg.endpoint).toBe('https://traces.example.com:4319/custom/otlp?token=HIDDEN_TOKEN');
    expect(JSON.stringify(status)).not.toContain('HIDDEN_TOKEN');
    expect(JSON.stringify(status)).not.toContain('custom/otlp');
    expect(JSON.stringify(status)).not.toContain('base.local');

    // 空白 traces 值视为未设置，回退到 base
    const fallback = getOtelExporterStatus({
      OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: '   ',
      OTEL_EXPORTER_OTLP_ENDPOINT: 'http://base.local:4318',
    });
    expect(fallback.endpointHost).toBe('base.local:4318');
    expect(fallback.endpointSource).toBe('base');
  });

  test('base URL 去掉末尾斜杠、清掉 hash 后追加 /v1/traces，并保留子路径与查询串', () => {
    const cases: Array<[string, string]> = [
      ['http://h:4318', 'http://h:4318/v1/traces'],
      ['http://h:4318/', 'http://h:4318/v1/traces'],
      ['http://h:4318/otel', 'http://h:4318/otel/v1/traces'],
      ['http://h:4318/otel/', 'http://h:4318/otel/v1/traces'],
      ['http://h:4318/otel///', 'http://h:4318/otel/v1/traces'],
      ['http://h:4318/otel/?tenant=abc#frag', 'http://h:4318/otel/v1/traces?tenant=abc'],
      ['https://h/otel', 'https://h/otel/v1/traces'],
      ['http://[::1]:4318/otel', 'http://[::1]:4318/otel/v1/traces'],
    ];
    for (const [base, expected] of cases) {
      const cfg = resolveOtelConfig({ OTEL_EXPORTER_OTLP_ENDPOINT: base });
      expect(cfg.configured).toBe(true);
      expect(cfg.endpointSource).toBe('base');
      expect(cfg.endpoint).toBe(expected);
      expect(cfg.error).toBeNull();
    }
    expect(resolveOtelConfig({ OTEL_EXPORTER_OTLP_ENDPOINT: 'http://[::1]:4318/otel' }).endpointHost).toBe('[::1]:4318');
    expect(getOtelExporterStatus({ OTEL_EXPORTER_OTLP_ENDPOINT: 'https://h/otel' }).endpointHost).toBe('h');
  });

  test.each([
    ['base', 'ftp://collector.secret/private', OTLP_ERROR_ENDPOINT_INVALID, ['ftp://', 'collector.secret', '/private']],
    ['traces', 'not a url secret.host/value', OTLP_ERROR_ENDPOINT_INVALID, ['not a url', 'secret.host', '/value']],
    ['traces', 'file:///etc/secret.host', OTLP_ERROR_ENDPOINT_INVALID, ['file://', 'secret.host', '/etc']],
    ['traces', 'http://alice:s3cr3t@collector.secret:4318/v1/traces', OTLP_ERROR_ENDPOINT_USERINFO, ['alice', 's3cr3t', 'collector.secret', '4318', '/v1/traces', 'http://']],
    ['base', 'https://onlyuser@collector.secret/otel', OTLP_ERROR_ENDPOINT_USERINFO, ['onlyuser', 'collector.secret', '/otel', 'https://']],
    ['base', 'http://:onlypass@collector.secret/otel', OTLP_ERROR_ENDPOINT_USERINFO, ['onlypass', 'collector.secret', '/otel', ':onlypass']],
  ] as Array<[string, string, string, string[]]>)(
    '非法地址（%s）→ configured=false，保留来源，error 不含原始取值',
    (source, raw, expectedError, leaks) => {
      const env: NodeJS.ProcessEnv =
        source === 'traces'
          ? { OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: raw }
          : { OTEL_EXPORTER_OTLP_ENDPOINT: raw };
      const status = getOtelExporterStatus(env);
      expect(status.configured).toBe(false);
      expect(status.endpointHost).toBeNull();
      expect(status.endpointSource).toBe(source);
      expect(status.error).toBe(expectedError);
      const serialized = JSON.stringify(status);
      for (const leak of leaks) expect(serialized).not.toContain(leak);
      expect(serialized).not.toContain(raw);
      const cfg = resolveOtelConfig(env);
      expect(cfg.endpoint).toBeNull();
      expect(cfg.endpointHost).toBeNull();
      expect(cfg.configured).toBe(false);
    }
  );

  test.each([
    [undefined, 10_000],
    ['', 10_000],
    ['   ', 10_000],
    ['abc', 10_000],
    ['1e3', 10_000],
    ['1.5', 10_000],
    ['+5000', 10_000],
    ['0', 10_000],
    ['-5', 10_000],
    ['999999999999999999999999999', 30_000],
    ['999', 1_000],
    ['1000', 1_000],
    ['5000', 5_000],
    [' 7500 ', 7_500],
    ['30000', 30_000],
    ['30001', 30_000],
    ['100000', 30_000],
  ] as Array<[string | undefined, number]>)(
    'OTEL_EXPORTER_OTLP_TIMEOUT=%j → %i ms',
    (raw, expected) => {
      const env: NodeJS.ProcessEnv = raw === undefined ? {} : { OTEL_EXPORTER_OTLP_TIMEOUT: raw };
      expect(getOtelExporterStatus(env).timeoutMs).toBe(expected);
    }
  );

  test('OTEL_SERVICE_NAME 清洗截断，空/纯空白/纯控制字符回退 starup', () => {
    const clean = (raw: string): string => getOtelExporterStatus({ OTEL_SERVICE_NAME: raw }).serviceName;
    expect(clean('  checkout-service  ')).toBe('checkout-service');
    expect(clean('my\u0000service\nname\t')).toBe('my service name');
    expect(clean('')).toBe('starup');
    expect(clean('   ')).toBe('starup');
    expect(clean('\u0001\u0002\n')).toBe('starup');
    expect(clean('s'.repeat(300)).length).toBe(160);
    expect(getOtelExporterStatus({}).serviceName).toBe('starup');
  });

  test('parseOtelHeaders：值内等号、URL 解码、失败保留原值、非法名/换行/超限忽略', () => {
    const raw = [
      'Authorization=Bearer%20abc%3D%3D',
      'X-Custom=a=b=c',
      'X-Note=a%2Cb',
      'X-Raw=100%ZZ',
      'X-Empty=',
      'X-OK=  padded  ',
      'X-Encoded%20Name=1',
      'X-Bad Key=1',
      'X-Bad-Newline=line1%0Aline2',
      'X-Bad-Literal=line1\r\nline2',
      'X-Bad-CRLF=line1%0D%0Aline2',
      '=nokey',
      'NoEquals',
      'X-Colon:Name=1',
      'X-Paren(Name)=1',
      'X-Slash/Name=1',
      'X-At@Name=1',
      `X-LongValue=${'v'.repeat(4097)}`,
      `${'k'.repeat(129)}=1`,
      "X-Token!#$%&'*+-.^_`|~z=token-ok",
    ].join(', ');
    expect(parseOtelHeaders(raw)).toEqual([
      { name: 'Authorization', value: 'Bearer abc==' },
      { name: 'X-Custom', value: 'a=b=c' },
      { name: 'X-Note', value: 'a,b' },
      { name: 'X-Raw', value: '100%ZZ' },
      { name: 'X-Empty', value: '' },
      { name: 'X-OK', value: 'padded' },
      // header 名不做 URL 解码：'%' 是 HTTP token 的合法字符，因此按字面保留
      { name: 'X-Encoded%20Name', value: '1' },
      { name: "X-Token!#$%&'*+-.^_`|~z", value: 'token-ok' },
    ]);
    expect(parseOtelHeaders('')).toEqual([]);
    expect(parseOtelHeaders('NoEquals, =v, Bad Key=v, X-Nl=%0A')).toEqual([]);

    // 边界：128 字符 header 名、4096 字符值可以通过；129 / 4097 被忽略
    const key128 = 'K'.repeat(128);
    expect(parseOtelHeaders(`${key128}=1`)).toEqual([{ name: key128, value: '1' }]);
    expect(parseOtelHeaders(`${'K'.repeat(129)}=1`)).toEqual([]);
    const value4096 = 'v'.repeat(4096);
    expect(parseOtelHeaders(`X-Max=${value4096}`)).toEqual([{ name: 'X-Max', value: value4096 }]);
    expect(parseOtelHeaders(`X-Over=${value4096}v`)).toEqual([]);
  });

  test('parseOtelHeaders 最多 32 条（按有效条数计），非法项不占名额', () => {
    const many = Array.from({ length: 40 }, (_, i) => `X-H${i}=v${i}`).join(',');
    const parsed = parseOtelHeaders(many);
    expect(OTLP_MAX_HEADERS).toBe(32);
    expect(parsed).toHaveLength(32);
    expect(parsed[0]).toEqual({ name: 'X-H0', value: 'v0' });
    expect(parsed[31]).toEqual({ name: 'X-H31', value: 'v31' });
    expect(parsed.some((h) => h.name === 'X-H32')).toBe(false);

    const withInvalid = [
      'Bad Key=1',
      ...Array.from({ length: 33 }, (_, i) => `X-V${i}=ok${i}`),
    ].join(',');
    expect(parseOtelHeaders(withInvalid)).toHaveLength(32);
  });

  test('status 只暴露 headersConfigured，绝不暴露 header 值 / 名称；仅非法项时为 false', () => {
    const env = envFor('http://collector.local:4318', {
      OTEL_EXPORTER_OTLP_HEADERS:
        'Authorization=Bearer%20TOP_SECRET_HEADER_VALUE, X-Api-Key=OTHER_SECRET_HEADER',
    });
    const cfg = resolveOtelConfig(env);
    expect(cfg.headers).toEqual([
      { name: 'Authorization', value: 'Bearer TOP_SECRET_HEADER_VALUE' },
      { name: 'X-Api-Key', value: 'OTHER_SECRET_HEADER' },
    ]);
    expect(cfg.headersConfigured).toBe(true);
    const status = getOtelExporterStatus(env);
    expect(status.headersConfigured).toBe(true);
    expect(Object.keys(status).sort()).toEqual(STATUS_KEYS);
    const rawStatus = JSON.stringify(status);
    for (const leak of ['TOP_SECRET_HEADER_VALUE', 'OTHER_SECRET_HEADER', 'Authorization', 'X-Api-Key', 'Bearer']) {
      expect(rawStatus).not.toContain(leak);
    }

    const badOnly = getOtelExporterStatus({
      OTEL_EXPORTER_OTLP_ENDPOINT: 'http://collector.local:4318',
      OTEL_EXPORTER_OTLP_HEADERS: 'Bad Key=1, NoEquals, X-Bad=line%0Abreak, =empty',
    });
    expect(badOnly.headersConfigured).toBe(false);
    expect(resolveOtelConfig({ OTEL_EXPORTER_OTLP_HEADERS: 'Bad Key=1' }).headers).toEqual([]);
  });

  test('每次调用现读 process.env，不在模块加载时缓存', () => {
    setOtelEnv({ OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: 'http://first.otel.test:4318/custom/traces' });
    expect(getOtelExporterStatus().endpointHost).toBe('first.otel.test:4318');
    expect(getOtelExporterStatus().endpointSource).toBe('traces');

    setOtelEnv({ OTEL_EXPORTER_OTLP_ENDPOINT: 'https://second.otel.test/otel' });
    const second = getOtelExporterStatus();
    expect(second.endpointHost).toBe('second.otel.test');
    expect(second.endpointSource).toBe('base');
    expect(resolveOtelConfig().endpoint).toBe('https://second.otel.test/otel/v1/traces');

    clearOtelEnv();
    expect(getOtelExporterStatus()).toMatchObject({
      configured: false,
      endpointHost: null,
      endpointSource: null,
      error: null,
    });
  });
});

// ═══════════════════════════ 7. 推送 pushOtlpTrace ═══════════════════════════

describe('推送 pushOtlpTrace', () => {
  test('200 {} 成功：结果、请求路径、自定义头、强制 Content-Type/Accept 与合法 OTLP body', async () => {
    const spans = [
      mkSpan('run:r1', { kind: 'run', name: 'execute', runId: 'r1', startedAt: NOW + 100, endedAt: NOW + 200 }),
      mkSpan('tool:1', { runId: 'r1', startedAt: NOW + 150, endedAt: NOW + 180 }),
    ];
    const trace = mkTrace({ taskId: 'push-task-1', spans, startedAt: NOW, endedAt: NOW + 1000 });
    const env = envFor(collectorUrl, {
      OTEL_SERVICE_NAME: '  order-service  ',
      OTEL_EXPORTER_OTLP_HEADERS:
        'Authorization=Bearer%20abc%3D%3D, X-Custom=a=b=c, Content-Type=text/plain, Accept=text/plain',
    });
    const result = await pushOtlpTrace(trace, { env, now: NOW + 5000, version: '9.9.9' });
    expect(result).toEqual({
      ok: true,
      partial: false,
      httpStatus: 200,
      endpointHost: `127.0.0.1:${collectorPort}`,
      traceId: traceIdForTask('push-task-1'),
      spanCount: 3,
      rejectedSpans: 0,
      collectorMessage: null,
      pushedAt: NOW + 5000,
    });
    expect(OTLP_TRACES_PATH).toBe('/v1/traces');

    expect(received).toHaveLength(1);
    const req = received[0];
    expect(req.method).toBe('POST');
    expect(req.url).toBe('/v1/traces');
    expect(req.headers.authorization).toBe('Bearer abc==');
    expect(req.headers['x-custom']).toBe('a=b=c');
    expect(req.headers['content-type']).toBe('application/json');
    expect(req.headers.accept).toBe('application/json');

    const sent = JSON.parse(req.body) as OtlpTraceDocument;
    // service.name 属于文档内容而非请求头：文档里有，请求头里没有
    expect(req.headers['x-service-name']).toBeUndefined();
    expect(Object.keys(req.headers).some((k) => String(req.headers[k as keyof typeof req.headers]).includes('order-service'))).toBe(false);
    expect(resourceAttrMap(sent)['service.name']).toEqual({ stringValue: 'order-service' });
    expect(resourceAttrMap(sent)['service.version']).toEqual({ stringValue: '9.9.9' });
    expect(sent.resourceSpans[0].scopeSpans[0].scope).toEqual({ name: 'starup.trace', version: '9.9.9' });
    const sentSpans = docSpans(sent);
    expect(sentSpans).toHaveLength(3);
    expect(sentSpans[0].name).toBe('starup.task');
    expect(sentSpans[0].traceId).toBe(traceIdForTask('push-task-1'));
    expect(sentSpans[0].startTimeUnixNano).toBe(msToUnixNano(NOW));
    expect(sentSpans[0].endTimeUnixNano).toBe(msToUnixNano(NOW + 1000));
    expect(result.spanCount).toBe(sentSpans.length);

    // 计算标题型 fake：不被使用（默认 fetch 是真实实现）
    expect(result.endpointHost).toBe(`127.0.0.1:${collectorPort}`);
  });

  test('serviceName 优先级：非空 OTEL_SERVICE_NAME > opts.serviceName > starup', async () => {
    collectorHandler = defaultCollector;
    await pushOtlpTrace(mkTrace(), {
      env: envFor(collectorUrl),
      serviceName: 'caller-svc',
      version: '1.0.0',
      now: NOW,
    });
    await pushOtlpTrace(mkTrace(), {
      env: envFor(collectorUrl, { OTEL_SERVICE_NAME: '  env-svc  ' }),
      serviceName: 'caller-svc',
      version: '1.0.0',
      now: NOW,
    });
    await pushOtlpTrace(mkTrace(), {
      env: envFor(collectorUrl, { OTEL_SERVICE_NAME: '   ' }),
      version: '1.0.0',
      now: NOW,
    });
    expect(received).toHaveLength(3);
    const names = received.map((r) => {
      const sent = JSON.parse(r.body) as OtlpTraceDocument;
      return resourceAttrMap(sent)['service.name'].stringValue;
    });
    expect(names).toEqual(['caller-svc', 'env-svc', 'starup']);
    // 请求头不包含 serviceName，也不把 version 写进请求头
    for (const r of received) {
      expect(JSON.stringify(r.headers)).not.toContain('caller-svc');
      expect(r.headers['x-starup-service']).toBeUndefined();
    }
  });

  test('真实请求路径：base 子路径 + 查询串追加 /v1/traces；traces endpoint 原样且优先', async () => {
    collectorHandler = defaultCollector;
    const r1 = await pushOtlpTrace(mkTrace({ taskId: 'push-base' }), {
      env: envFor(`${collectorUrl}/otel//?tenant=t1#frag`),
      now: NOW + 10,
    });
    const r2 = await pushOtlpTrace(mkTrace({ taskId: 'push-traces' }), {
      env: {
        OTEL_EXPORTER_OTLP_ENDPOINT: `${collectorUrl}/base-ignored`,
        OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: `${collectorUrl}/custom/trace-path?x=1#frag`,
      },
      now: NOW + 20,
    });
    expect(received.map((r) => r.url)).toEqual(['/otel/v1/traces?tenant=t1', '/custom/trace-path?x=1']);
    expect(received.every((r) => r.method === 'POST')).toBe(true);
    expect(r1.endpointHost).toBe(`127.0.0.1:${collectorPort}`);
    expect(r2.endpointHost).toBe(`127.0.0.1:${collectorPort}`);
    expect(r1.ok).toBe(true);
    expect(r2.ok).toBe(true);
    // 结果里只出现 host，不出现路径 / 查询串
    for (const result of [r1, r2]) {
      const serialized = JSON.stringify(result);
      expect(serialized).not.toContain('/otel');
      expect(serialized).not.toContain('tenant');
      expect(serialized).not.toContain('trace-path');
      expect(serialized).not.toContain('frag');
      expect(serialized).not.toContain(collectorUrl);
    }
  });

  test('200 partialSuccess（数字 rejectedSpans）→ ok=false, partial=true，errorMessage 清洗截断', async () => {
    collectorHandler = (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ partialSuccess: { rejectedSpans: 3, errorMessage: '  spans\nover\tlimit  ' } }));
    };
    const trace = mkTrace({ taskId: 'push-partial', spans: [mkSpan('tool:1')] });
    const result = await pushOtlpTrace(trace, { env: envFor(collectorUrl), now: NOW + 100 });
    expect(result).toEqual({
      ok: false,
      partial: true,
      httpStatus: 200,
      endpointHost: `127.0.0.1:${collectorPort}`,
      traceId: traceIdForTask('push-partial'),
      spanCount: 2,
      rejectedSpans: 3,
      collectorMessage: 'spans over limit',
      pushedAt: NOW + 100,
    });
    expect(received).toHaveLength(1);
  });

  test('200 partialSuccess（字符串 rejectedSpans + 超长 errorMessage 截断 300）', async () => {
    collectorHandler = (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ partialSuccess: { rejectedSpans: '7', errorMessage: 'x'.repeat(400) } }));
    };
    const result = await pushOtlpTrace(mkTrace(), { env: envFor(collectorUrl), now: NOW });
    expect(result.ok).toBe(false);
    expect(result.partial).toBe(true);
    expect(result.httpStatus).toBe(200);
    expect(result.rejectedSpans).toBe(7);
    expect(result.collectorMessage).toBe('x'.repeat(300));
    expect(result.collectorMessage).toHaveLength(300);
  });

  test.each([
    [{ rejectedSpans: 0 }, 0, true],
    [{ rejectedSpans: '0' }, 0, true],
    [{ rejectedSpans: 2.9 }, 2, false],
    [{ rejectedSpans: '3.9' }, 3, false],
    [{ rejectedSpans: ' 12 ' }, 12, false],
    [{ rejectedSpans: '-3' }, 0, true],
    [{ rejectedSpans: -2 }, 0, true],
    [{ rejectedSpans: 'abc' }, 0, true],
    [{ rejectedSpans: null }, 0, true],
    [{ rejectedSpans: true }, 0, true],
    [undefined, 0, true],
  ] as Array<[Record<string, unknown> | undefined, number, boolean]>)(
    'partialSuccess.rejectedSpans 兼容数字/字符串并向下取整：%j',
    async (partialSuccess, expectedRejected, expectedOk) => {
      const body = partialSuccess === undefined ? '{}' : JSON.stringify({ partialSuccess });
      const fetchImpl = fakeFetchReturning(200, body);
      const result = await pushOtlpTrace(mkTrace(), {
        env: envFor('http://collector.unit.test:4318'),
        fetchImpl,
        now: NOW + 1,
      });
      expect(result.httpStatus).toBe(200);
      expect(result.rejectedSpans).toBe(expectedRejected);
      expect(result.ok).toBe(expectedOk);
      expect(result.partial).toBe(!expectedOk);
      expect(result.collectorMessage).toBeNull();
      expect(result.pushedAt).toBe(NOW + 1);
      expect(result.endpointHost).toBe('collector.unit.test:4318');
    }
  );

  test.each([
    [200, 'OK', 'text/plain'],
    [200, 'not-json{', 'application/json'],
    [200, '[]', 'application/json'],
    [202, '', 'application/json'],
    [204, '', 'text/plain'],
  ] as Array<[number, string, string]>)(
    '2xx 空响应 / 非 JSON 视为无部分拒绝（HTTP %i，%j）',
    async (status, body) => {
      const fetchImpl = fakeFetchReturning(status, body, 'OK');
      const result = await pushOtlpTrace(mkTrace(), {
        env: envFor('http://collector.unit.test:4318'),
        fetchImpl,
        now: NOW,
      });
      expect(result.ok).toBe(true);
      expect(result.partial).toBe(false);
      expect(result.rejectedSpans).toBe(0);
      expect(result.collectorMessage).toBeNull();
      expect(result.httpStatus).toBe(status);
    }
  );

  test('collector 在 partialSuccess.errorMessage 中回显的 header 值 / 路径被打码', async () => {
    collectorHandler = (req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          partialSuccess: {
            rejectedSpans: 1,
            errorMessage: `denied auth=${req.headers.authorization} at ${req.url} token=PARTIAL_SECRET_QUERY`,
          },
        })
      );
    };
    const env = envFor(`${collectorUrl}/secret-otlp?token=PARTIAL_SECRET_QUERY`, {
      OTEL_EXPORTER_OTLP_HEADERS: 'Authorization=Bearer%20PARTIAL_SECRET_TOKEN',
    });
    const result = await pushOtlpTrace(mkTrace(), { env, now: NOW });
    expect(result.partial).toBe(true);
    expect(result.rejectedSpans).toBe(1);
    expect(result.ok).toBe(false);
    expect(result.collectorMessage).not.toBeNull();
    const msg = result.collectorMessage as string;
    for (const leak of ['PARTIAL_SECRET_TOKEN', 'PARTIAL_SECRET_QUERY', '/secret-otlp', 'Bearer ']) {
      expect(msg).not.toContain(leak);
    }
    expect(msg).toContain('denied');
    expect(msg).not.toContain(collectorUrl);
  });

  test('请求细节：POST、解析后的 URL、自定义头 + 强制 JSON 头、AbortSignal、body', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchImpl = (async (url: any, init: any) => {
      calls.push({ url: String(url), init: init as RequestInit });
      return fakeResponse(200, '{}');
    }) as unknown as typeof fetch;
    const env = envFor('https://collector.sig.test:4319/otel/', {
      OTEL_EXPORTER_OTLP_TIMEOUT: '2500',
      OTEL_EXPORTER_OTLP_HEADERS:
        'X-One=1, Content-Type=text/plain, Accept=text/plain, content-type=application/xml, X-Two=a=b',
    });
    const trace = mkTrace({ taskId: 'push-signal' });
    const result = await pushOtlpTrace(trace, {
      env,
      fetchImpl,
      now: NOW,
      version: '3.4.5',
      serviceName: 'sig-svc',
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://collector.sig.test:4319/otel/v1/traces');
    expect(calls[0].init.method).toBe('POST');
    expect(calls[0].init.signal).toBeInstanceOf(AbortSignal);
    expect((calls[0].init.signal as AbortSignal).aborted).toBe(false);
    const headers = calls[0].init.headers as Record<string, string>;
    expect(headers['X-One']).toBe('1');
    expect(headers['X-Two']).toBe('a=b');
    expect(headers['Content-Type']).toBe('application/json');
    expect(headers['Accept']).toBe('application/json');
    expect(Object.keys(headers).filter((k) => k.toLowerCase() === 'content-type')).toEqual(['Content-Type']);
    expect(Object.keys(headers).filter((k) => k.toLowerCase() === 'accept')).toEqual(['Accept']);
    expect(typeof calls[0].init.body).toBe('string');
    const sent = JSON.parse(String(calls[0].init.body)) as OtlpTraceDocument;
    expect(sent.resourceSpans[0].scopeSpans[0].spans).toHaveLength(1 + trace.spans.length);
    expect(resourceAttrMap(sent)['service.name']).toEqual({ stringValue: 'sig-svc' });
    expect(resourceAttrMap(sent)['service.version']).toEqual({ stringValue: '3.4.5' });
    expect(result.ok).toBe(true);
    expect(result.traceId).toBe(traceIdForTask('push-signal'));
    expect(result.spanCount).toBe(1);
    expect(result.pushedAt).toBe(NOW);
    expect(result.endpointHost).toBe('collector.sig.test:4319');
  });

  test('非 2xx：错误含 Collector 文本、打码回显的 header 与路径、只请求一次', async () => {
    collectorHandler = (req, res) => {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          message: `invalid credentials ${req.headers.authorization} key=${req.headers['x-api-key']} at ${req.headers.host}${req.url}`,
        })
      );
    };
    const env = envFor(`${collectorUrl}/secret-path?api_key=QUERY_SECRET_401`, {
      OTEL_EXPORTER_OTLP_HEADERS: 'Authorization=Bearer%20HDR_SECRET_401, X-Api-Key=KEY_SECRET_401',
    });
    const err = await expectReject(pushOtlpTrace(mkTrace(), { env, now: NOW }));
    expect(err).toBeInstanceOf(HttpError);
    const httpErr = err as HttpError;
    expect(httpErr.status).toBe(502);
    expect(httpErr.message.startsWith('Collector 返回 HTTP 401：')).toBe(true);
    expect(httpErr.message).toContain('invalid credentials');
    // 允许出现 host（用于定位 Collector），但不得出现路径、查询串、header 值或完整 URL
    expect(httpErr.message).toContain(`127.0.0.1:${collectorPort}`);
    for (const leak of [
      'QUERY_SECRET_401',
      'HDR_SECRET_401',
      'KEY_SECRET_401',
      '/secret-path',
      'api_key=',
      'Bearer ',
      'user:pass',
    ]) {
      expect(httpErr.message).not.toContain(leak);
    }
    expect(httpErr.message).not.toContain(collectorUrl);
    expect(received).toHaveLength(1); // 不自动重试
  });

  test.each([
    ['JSON error 字段', 400, '{"error":"bad payload"}', 'Bad Request', 'Collector 返回 HTTP 400：bad payload'],
    ['非 JSON 文本清洗', 500, '  upstream\n  exploded\t badly  ', '', 'Collector 返回 HTTP 500：upstream exploded badly'],
    ['空 body 回退 statusText', 502, '', 'Bad Gateway From Test', 'Collector 返回 HTTP 502：Bad Gateway From Test'],
    ['空白 body 回退 statusText', 503, '   \n ', 'Collector Down', 'Collector 返回 HTTP 503：Collector Down'],
    ['超长 detail 截断 300', 422, JSON.stringify({ message: 'e'.repeat(500) }), '', `Collector 返回 HTTP 422：${'e'.repeat(300)}`],
    ['空错误响应最终兜底', 500, '', '', 'Collector 返回 HTTP 500：请求被拒绝'],
  ] as Array<[string, number, string, string, string]>)(
    '非 2xx 详情提取：%s',
    async (_label, status, body, statusText, expected) => {
      const env = envFor('https://collector.errors.test:4318/tenant/secret?token=ERR_QUERY_SECRET', {
        OTEL_EXPORTER_OTLP_HEADERS: 'Authorization=Bearer%20ERR_HDR_SECRET',
      });
      const err = await expectReject(
        pushOtlpTrace(mkTrace(), { env, fetchImpl: fakeFetchReturning(status, body, statusText), now: NOW })
      );
      expect(err).toBeInstanceOf(HttpError);
      const httpErr = err as HttpError;
      expect(httpErr.status).toBe(502);
      expect(httpErr.message).toBe(expected);
      for (const leak of [
        'ERR_QUERY_SECRET',
        'ERR_HDR_SECRET',
        '/tenant/secret',
        'collector.errors.test',
        'tenant=secret',
        'https://',
      ]) {
        expect(httpErr.message).not.toContain(leak);
      }
    }
  );

  test.each([
    [
      '错误自身的 code',
      errWith({
        message: 'connect ECONNREFUSED http://user:pass@collector.internal/secret?token=NET_SECRET',
        code: 'ECONNREFUSED',
      }),
      'ECONNREFUSED',
    ],
    [
      '嵌套 cause.code',
      errWith({
        name: 'TypeError',
        message: 'fetch failed',
        cause: errWith({ message: 'getaddrinfo ENOTFOUND collector.cause.test NET_SECRET', code: 'ENOTFOUND' }),
      }),
      'ENOTFOUND',
    ],
    [
      '顶层 TypeError + cause TimeoutError（优先具体名称）',
      errWith({
        name: 'TypeError',
        message: 'fetch failed at http://collector.name.test/secret NET_SECRET',
        cause: errWith({ name: 'TimeoutError', message: 'The operation was aborted due to timeout' }),
      }),
      'TimeoutError',
    ],
    [
      '顶层 TimeoutError（name）',
      errWith({
        name: 'TimeoutError',
        message: 'aborted at http://collector.name.test/secret NET_SECRET',
      }),
      'TimeoutError',
    ],
    [
      '不可打印的 code 被清洗',
      errWith({ message: 'SECRET URL', code: 'E SECRET/\n' }),
      'ESECRET',
    ],
    [
      '无 code 时回退顶层 name',
      errWith({ name: 'AbortError', message: 'aborted NET_SECRET' }),
      'AbortError',
    ],
  ] as Array<[string, Error, string]>)(
    '网络异常只保留 host 与安全错误码/名称：%s',
    async (_label, error, expectedCode) => {
      const env = envFor('http://collector.net.test:4318/private?token=NET_SECRET', {
        OTEL_EXPORTER_OTLP_HEADERS: 'Authorization=Bearer%20NET_HDR_SECRET',
      });
      const err = await expectReject(pushOtlpTrace(mkTrace(), { env, fetchImpl: fakeFetchReject(error), now: NOW }));
      expect(err).toBeInstanceOf(HttpError);
      const httpErr = err as HttpError;
      expect(httpErr.status).toBe(502);
      expect(httpErr.message).toBe(
        `推送 OTLP 失败：无法连接 Collector collector.net.test:4318（${expectedCode}）`
      );
      for (const leak of [
        'NET_SECRET',
        'NET_HDR_SECRET',
        'user:pass',
        'http://',
        '/private',
        'fetch failed',
        'aborted',
        'SECRET URL',
        'The operation',
      ]) {
        expect(httpErr.message).not.toContain(leak);
      }
    }
  );

  test('真实 fetch：连接被拒绝 → 502，只含 host 与错误码', async () => {
    const closed = http.createServer();
    await new Promise<void>((resolve) => closed.listen(0, '127.0.0.1', resolve));
    const deadPort = (closed.address() as AddressInfo).port;
    await new Promise<void>((resolve) => closed.close(() => resolve()));
    const env = envFor(`http://127.0.0.1:${deadPort}/private?token=REAL_NET_SECRET`, {
      OTEL_EXPORTER_OTLP_HEADERS: 'Authorization=Bearer%20REAL_HDR_SECRET',
    });
    const err = await expectReject(pushOtlpTrace(mkTrace(), { env, now: NOW }));
    expect(err).toBeInstanceOf(HttpError);
    const httpErr = err as HttpError;
    expect(httpErr.status).toBe(502);
    expect(httpErr.message.startsWith(`推送 OTLP 失败：无法连接 Collector 127.0.0.1:${deadPort}（`)).toBe(true);
    expect(httpErr.message).toMatch(/^推送 OTLP 失败：无法连接 Collector 127\.0\.0\.1:\d+（[A-Za-z0-9_.-]+）$/);
    for (const leak of ['REAL_NET_SECRET', 'REAL_HDR_SECRET', '/private', 'token=', 'fetch failed', 'http://']) {
      expect(httpErr.message).not.toContain(leak);
    }
  });

  test('真实 fetch：超时（OTEL_EXPORTER_OTLP_TIMEOUT=1000 钳制下限）→ 502，不泄露地址', async () => {
    collectorHandler = () => {
      /* 永不响应，触发 AbortSignal.timeout */
    };
    const env = envFor(`${collectorUrl}/hang?token=TIMEOUT_SECRET`, {
      OTEL_EXPORTER_OTLP_HEADERS: 'Authorization=Bearer%20TIMEOUT_HDR_SECRET',
      OTEL_EXPORTER_OTLP_TIMEOUT: '1000',
    });
    const started = Date.now();
    const err = await expectReject(pushOtlpTrace(mkTrace(), { env, now: NOW }));
    const elapsed = Date.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(900);
    expect(elapsed).toBeLessThan(8000);
    expect(err).toBeInstanceOf(HttpError);
    const httpErr = err as HttpError;
    expect(httpErr.status).toBe(502);
    expect(httpErr.message).toMatch(
      new RegExp(`^推送 OTLP 失败：无法连接 Collector 127\\.0\\.0\\.1:${collectorPort}（[A-Za-z0-9_.-]+）$`)
    );
    // 仅取 code 或 name，不拼 err.message 原文；不泄露 URL / query / header
    for (const leak of ['TIMEOUT_SECRET', 'TIMEOUT_HDR_SECRET', '/hang', 'token=', 'aborted', 'timeout', 'http://']) {
      expect(httpErr.message).not.toContain(leak);
    }
    expect(received).toHaveLength(1); // 请求确实到达了 Collector
  });

  test('未配置 → BadRequestError 400，不发起任何请求', async () => {
    let called = 0;
    const fetchImpl = (async () => {
      called += 1;
      return fakeResponse(200, '{}');
    }) as unknown as typeof fetch;
    const err = await expectReject(pushOtlpTrace(mkTrace(), { env: {}, fetchImpl }));
    expect(err).toBeInstanceOf(BadRequestError);
    expect(err).toBeInstanceOf(HttpError);
    expect((err as HttpError).status).toBe(400);
    expect(err.message).toBe(OTLP_NO_ENDPOINT_MESSAGE);
    expect(err.message).toContain('OTEL_EXPORTER_OTLP_ENDPOINT');
    expect(err.message).toContain('OTEL_EXPORTER_OTLP_TRACES_ENDPOINT');

    // 仅空白同样视为未配置
    const blank = await expectReject(
      pushOtlpTrace(mkTrace(), {
        env: { OTEL_EXPORTER_OTLP_ENDPOINT: '   ', OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: '\t' },
        fetchImpl,
      })
    );
    expect(blank).toBeInstanceOf(BadRequestError);
    expect((blank as HttpError).status).toBe(400);
    expect(blank.message).toBe(OTLP_NO_ENDPOINT_MESSAGE);
    expect(called).toBe(0);
  });

  test.each([
    ['ftp://user:pass@secret.host/private', 'OTLP Collector 地址必须是 http(s) URL', ['ftp://', 'user', 'pass', 'secret.host', '/private']],
    ['not a url with secret.host', 'OTLP Collector 地址必须是 http(s) URL', ['not a url', 'secret.host', 'with']],
    ['http://alice:s3cr3t@collector.secret:4318/v1/traces', '地址不能包含用户名或密码', ['alice', 's3cr3t', 'collector.secret', '4318', 'http://']],
    ['https://tokenonly@collector.secret/otel', '地址不能包含用户名或密码', ['tokenonly', 'collector.secret', 'https://']],
  ] as Array<[string, string, string[]]>)(
    '配置非法 → BadRequestError 400，错误不含原始 URL：%s',
    async (endpoint, reason, leaks) => {
      let called = 0;
      const fetchImpl = (async () => {
        called += 1;
        return fakeResponse(200, '{}');
      }) as unknown as typeof fetch;
      const err = await expectReject(pushOtlpTrace(mkTrace(), { env: envFor(endpoint), fetchImpl }));
      expect(err).toBeInstanceOf(BadRequestError);
      expect(err).toBeInstanceOf(HttpError);
      expect((err as HttpError).status).toBe(400);
      expect(err.message).toBe(`OTLP Collector 配置无效：${reason}`);
      for (const leak of leaks) expect(err.message).not.toContain(leak);
      expect(called).toBe(0);
    }
  );
});

// ═══════════════════════════ 8. HTTP 路由集成 ═══════════════════════════

function mkSession(id: string, over: Partial<SessionRow> = {}): SessionRow {
  return {
    id,
    kind: 'task',
    title: `任务 ${id}`,
    description: '',
    workspaceId: 'ws-1',
    workspacePath: 'D:\\tmp\\ws',
    agentId: 'agent-1',
    agentName: 'Tester',
    agentIcon: '',
    agentColor: '#888888',
    cwd: 'D:\\tmp\\ws',
    isolation: false,
    gitMode: 'direct',
    branch: null,
    baseBranch: null,
    worktreeId: null,
    modelConfigId: null,
    modelId: null,
    taskStatus: 'executing',
    taskOrder: 0,
    statusChangedAt: NOW,
    boardId: 'board-1',
    autoFlow: false,
    parentTaskId: null,
    planStepId: null,
    budgetMaxCostUsd: 0,
    budgetMaxTokens: 0,
    budgetMaxWallMinutes: 0,
    archivedAt: null,
    createdAt: NOW,
    updatedAt: NOW,
    lastMessageAt: NOW,
    ...over,
  };
}

function seedTask(store: WebStore, id: string, over: Partial<SessionRow> = {}): SessionRow {
  const row = mkSession(id, over);
  store.insertSession(row);
  return row;
}

function mkPlan(taskId: string, over: Partial<TaskPlan> = {}): TaskPlan {
  return {
    taskId,
    summary: '完成需求并验证',
    status: 'executing',
    pauseReason: null,
    pauseKind: null,
    error: null,
    runCount: 1,
    version: 1,
    approvedAt: NOW,
    acceptedAt: null,
    reworkCount: 0,
    createdAt: NOW,
    updatedAt: NOW,
    ...over,
  };
}

function mkRun(taskId: string, id: string, over: Partial<TaskRun> = {}): TaskRun {
  return {
    id,
    taskId,
    stepId: null,
    stageId: 'stage-1',
    agentId: 'agent-1',
    kind: 'step',
    status: 'completed',
    sessionId: `sess-${id}`,
    error: null,
    summary: null,
    startedAt: NOW,
    finishedAt: NOW + 100,
    ...over,
  };
}

describe('HTTP 路由集成', () => {
  let srv: RunningWebServer;

  beforeAll(async () => {
    seq += 1;
    srv = await startWebServer({
      port: 0,
      host: '127.0.0.1',
      dataDir: path.join(tmpBase, `srv-${seq}`),
      apiOnly: true,
      version: '26.12.7-otel',
    });
    const store = srv.store;

    seedTask(store, 'http-otlp-1', {
      title: 'HTTP OTLP 敏感标题 SECRET_HTTP_TITLE',
      taskStatus: 'executing',
      updatedAt: NOW + 5000,
    });
    store.upsertTaskPlan(
      mkPlan('http-otlp-1', {
        status: 'executing',
        summary: 'SECRET_PLAN_SUMMARY_HTTP',
        createdAt: NOW + 1000,
        updatedAt: NOW + 5000,
      })
    );
    store.insertTaskRun(
      mkRun('http-otlp-1', 'hr-1', { status: 'completed', startedAt: NOW + 1100, finishedAt: NOW + 2000 })
    );
    store.insertTaskEvent({
      id: 'evt-http-1',
      taskId: 'http-otlp-1',
      phase: 'execute',
      actorKind: 'agent',
      actorName: 'Tester',
      title: 'SECRET_SPAN_TITLE_HTTP',
      detail: 'SECRET_SPAN_DETAIL_HTTP',
      status: 'done',
      parentId: null,
      runId: 'hr-1',
      startedAt: NOW + 1200,
      endedAt: NOW + 1300,
      artifactId: null,
      payload: { tool: 'read_file', command: 'SECRET_COMMAND_HTTP' },
      type: 'tool_call',
    });
    store.insertUsage({
      id: 'hu-http-1',
      sessionId: 'http-otlp-1',
      runId: 'hr-1',
      taskId: 'http-otlp-1',
      agentId: 'agent-1',
      configId: 'cfg-1',
      provider: 'deepseek',
      model: 'deepseek-chat',
      protocol: 'openai',
      promptTokens: 100,
      completionTokens: 20,
      totalTokens: 120,
      cachedTokens: 10,
      reasoningTokens: 0,
      costUsd: 0.01,
      source: 'run',
      createdAt: NOW + 1400,
    });
    seedTask(store, 'http-chat-otlp', {
      kind: 'chat',
      title: '普通对话',
      taskStatus: null,
      updatedAt: NOW + 9000,
      lastMessageAt: NOW + 9000,
    });
    seedTask(store, 'http otlp?weird', { title: '文件名净化', taskStatus: 'executing', updatedAt: NOW + 8000 });
    seedTask(store, 'L'.repeat(100), { title: '超长任务 ID', taskStatus: 'executing', updatedAt: NOW + 7000 });
  });

  afterAll(async () => {
    try {
      await srv.close();
    } catch {
      /* already closed */
    }
  });

  async function requestJson(
    method: string,
    urlPath: string
  ): Promise<{ status: number; body: any; text: string; headers: Headers }> {
    const res = await fetch(`${srv.url}${urlPath}`, { method });
    const text = await res.text();
    let body: any = null;
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
    return { status: res.status, body, text, headers: res.headers };
  }

  test('GET /api/otel/status：未配置 / 合法（不泄露 header、路径、查询串）/ 非法', async () => {
    const empty = await requestJson('GET', '/api/otel/status');
    expect(empty.status).toBe(200);
    expect(empty.headers.get('cache-control')).toBe('no-store');
    expect(empty.body).toEqual({
      configured: false,
      endpointHost: null,
      endpointSource: null,
      serviceName: 'starup',
      timeoutMs: OTLP_DEFAULT_TIMEOUT_MS,
      headersConfigured: false,
      error: null,
    });

    setOtelEnv({
      OTEL_EXPORTER_OTLP_ENDPOINT: 'https://collector.otel.test:4318/secret-otel?tenant=SECRET_TENANT#frag',
      OTEL_EXPORTER_OTLP_HEADERS:
        'Authorization=Bearer%20SECRET_STATUS_HEADER, X-Api-Key=OTHER_SECRET_STATUS_HEADER',
      OTEL_SERVICE_NAME: '  checkout-服务  ',
      OTEL_EXPORTER_OTLP_TIMEOUT: '500',
    });
    const configured = await requestJson('GET', '/api/otel/status');
    expect(configured.status).toBe(200);
    expect(configured.body).toEqual({
      configured: true,
      endpointHost: 'collector.otel.test:4318',
      endpointSource: 'base',
      serviceName: 'checkout-服务',
      timeoutMs: 1000,
      headersConfigured: true,
      error: null,
    });
    for (const leak of [
      'SECRET_STATUS_HEADER',
      'OTHER_SECRET_STATUS_HEADER',
      'Authorization',
      'X-Api-Key',
      'secret-otel',
      'SECRET_TENANT',
      'tenant=',
      '/secret-otel',
    ]) {
      expect(configured.text).not.toContain(leak);
    }

    setOtelEnv({
      OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: 'http://user:RAW_SECRET_PASS@collector.otel.test:4318/private-otel',
    });
    const invalid = await requestJson('GET', '/api/otel/status');
    expect(invalid.status).toBe(200);
    expect(invalid.body).toEqual({
      configured: false,
      endpointHost: null,
      endpointSource: 'traces',
      serviceName: 'starup',
      timeoutMs: OTLP_DEFAULT_TIMEOUT_MS,
      headersConfigured: false,
      error: OTLP_ERROR_ENDPOINT_USERINFO,
    });
    for (const leak of ['user', 'RAW_SECRET_PASS', 'collector.otel.test', '/private-otel', 'http://']) {
      expect(invalid.text).not.toContain(leak);
    }
    clearOtelEnv();
  });

  test('GET /api/traces/:taskId/otlp 的下载头、Content-Type 与脱敏 OTLP JSON', async () => {
    clearOtelEnv();
    const res = await fetch(`${srv.url}/api/traces/http-otlp-1/otlp`);
    const text = await res.text();
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('content-disposition')).toBe('attachment; filename="starup-otlp-http-otlp-1.json"');
    expect(res.headers.get('content-type')).toMatch(/^application\/json;\s*charset=utf-8$/i);

    const doc = JSON.parse(text) as OtlpTraceDocument;
    expect(doc.resourceSpans).toHaveLength(1);
    expect(resourceAttrMap(doc)['service.name']).toEqual({ stringValue: 'starup' });
    expect(resourceAttrMap(doc)['service.version']).toEqual({ stringValue: '26.12.7-otel' });
    expect(resourceAttrMap(doc)['telemetry.sdk.version']).toEqual({ stringValue: '26.12.7-otel' });
    expect(resourceAttrMap(doc)['starup.trace.schema']).toEqual({ stringValue: 'starup.trace/v1' });
    expect(doc.resourceSpans[0].scopeSpans[0].scope).toEqual({ name: OTLP_SCOPE_NAME, version: '26.12.7-otel' });

    const spans = docSpans(doc);
    const root = spans[0];
    expect(root.name).toBe('starup.task');
    expect(root.kind).toBe(1);
    expect(root.traceId).toBe(traceIdForTask('http-otlp-1'));
    expect(root.spanId).toBe(traceSpanId('http-otlp-1', 'root'));
    expect(root.parentSpanId).toBeUndefined();
    const rootAttrs = attrMap(root.attributes);
    expect(rootAttrs['starup.task.id']).toEqual({ stringValue: 'http-otlp-1' });
    expect(rootAttrs['starup.task.outcome']).toEqual({ stringValue: 'active' });
    expect(rootAttrs['starup.task.in_progress']).toEqual({ boolValue: true });
    expect(rootAttrs['starup.stats.model_calls']).toEqual({ intValue: '1' });
    expect(rootAttrs['starup.stats.tool_calls']).toEqual({ intValue: '1' });

    expect(spans).toHaveLength(4);
    expect(spans.map((s) => s.name)).toEqual(
      expect.arrayContaining(['starup.run.step', 'starup.model.deepseek-chat', 'starup.tool.read_file'])
    );
    const runSpan = spans.find((s) => s.name === 'starup.run.step')!;
    const modelSpan = spans.find((s) => s.name === 'starup.model.deepseek-chat')!;
    const toolSpan = spans.find((s) => s.name === 'starup.tool.read_file')!;
    expect(runSpan).toBeDefined();
    expect(modelSpan).toBeDefined();
    expect(toolSpan).toBeDefined();
    expect(runSpan.spanId).toBe(traceSpanId('http-otlp-1', 'run:hr-1'));
    expect(runSpan.parentSpanId).toBe(root.spanId);
    expect(modelSpan.kind).toBe(3);
    expect(modelSpan.parentSpanId).toBe(runSpan.spanId);
    expect(toolSpan.kind).toBe(1);
    expect(toolSpan.parentSpanId).toBe(runSpan.spanId);
    expect(toolSpan.spanId).not.toBe(runSpan.spanId);
    expect(attrMap(modelSpan.attributes)['starup.span.open']).toEqual({ boolValue: true });
    for (const child of spans.slice(1)) {
      expect(child.traceId).toBe(root.traceId);
      expect(typeof child.parentSpanId).toBe('string');
      expect(child.parentSpanId).not.toBe(child.spanId);
    }

    // 默认脱敏：TaskTrace 的自由文本 / 路径不得出现在导出文档中
    for (const leak of [
      'SECRET_HTTP_TITLE',
      'SECRET_PLAN_SUMMARY_HTTP',
      'SECRET_SPAN_TITLE_HTTP',
      'SECRET_SPAN_DETAIL_HTTP',
      'SECRET_COMMAND_HTTP',
      'D:\\tmp\\ws',
    ]) {
      expect(text).not.toContain(leak);
    }
    for (const forbiddenKey of ['"title"', '"detail"', '"cwd"', '"failureSummary"', '"summary"']) {
      expect(text).not.toContain(forbiddenKey);
    }
    for (const child of spans.slice(1)) {
      if (child.status && typeof child.status.message === 'string') {
        expect(['ok', 'info', 'failed', 'stopped', 'waiting']).toContain(child.status.message);
      }
    }
  });

  test('GET 下载文件名净化并截断 taskId（仅保留 [A-Za-z0-9._-]）', async () => {
    const weird = await fetch(`${srv.url}/api/traces/${encodeURIComponent('http otlp?weird')}/otlp`);
    expect(weird.status).toBe(200);
    expect(weird.headers.get('content-disposition')).toBe('attachment; filename="starup-otlp-http_otlp_weird.json"');
    expect(weird.headers.get('content-type')).toMatch(/^application\/json;\s*charset=utf-8$/i);
    await weird.text();

    const longId = 'L'.repeat(100);
    const long = await fetch(`${srv.url}/api/traces/${longId}/otlp`);
    expect(long.status).toBe(200);
    expect(long.headers.get('content-disposition')).toBe(
      `attachment; filename="starup-otlp-${'L'.repeat(80)}.json"`
    );
    const doc = JSON.parse(await long.text()) as OtlpTraceDocument;
    expect(attrMap(rootSpanOf(doc).attributes)['starup.task.id']).toEqual({ stringValue: longId });
    expect(rootSpanOf(doc).spanId).toBe(traceSpanId(longId, 'root'));
  });

  test('GET/POST 未知任务与非任务会话返回 404 JSON，POST 不发起推送', async () => {
    for (const [method, id] of [
      ['GET', 'no-such-task'],
      ['POST', 'no-such-task'],
      ['GET', 'http-chat-otlp'],
      ['POST', 'http-chat-otlp'],
    ] as Array<[string, string]>) {
      const res = await requestJson(method, `/api/traces/${id}/otlp`);
      expect(res.status).toBe(404);
      expect(typeof res.body.error).toBe('string');
      expect(res.body.error.length).toBeGreaterThan(0);
      expect(res.headers.get('content-type')).toMatch(/application\/json/);
    }
    expect(received).toHaveLength(0);
  });

  test('POST /api/traces/:taskId/otlp 推送到 mock collector 并返回结果', async () => {
    collectorHandler = (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{}');
    };
    setOtelEnv({
      OTEL_EXPORTER_OTLP_ENDPOINT: `${collectorUrl}/ingest/`,
      OTEL_EXPORTER_OTLP_HEADERS:
        'Authorization=Bearer%20HTTP_HDR_SECRET_9, X-Team=obs, Content-Type=text/plain',
      OTEL_SERVICE_NAME: 'http-otlp-svc',
    });
    const res = await requestJson('POST', '/api/traces/http-otlp-1/otlp');
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const result = res.body as OtlpPushResult;
    expect(result).toMatchObject({
      ok: true,
      partial: false,
      httpStatus: 200,
      endpointHost: `127.0.0.1:${collectorPort}`,
      traceId: traceIdForTask('http-otlp-1'),
      rejectedSpans: 0,
      collectorMessage: null,
    });
    expect(typeof result.pushedAt).toBe('number');
    expect(Number.isFinite(result.pushedAt)).toBe(true);
    expect(result.spanCount).toBeGreaterThanOrEqual(4);
    expect(res.text).not.toContain('HTTP_HDR_SECRET_9');

    expect(received).toHaveLength(1);
    const req = received[0];
    expect(req.method).toBe('POST');
    expect(req.url).toBe('/ingest/v1/traces');
    expect(req.headers.authorization).toBe('Bearer HTTP_HDR_SECRET_9');
    expect(req.headers['x-team']).toBe('obs');
    expect(req.headers['content-type']).toBe('application/json');
    expect(req.headers.accept).toBe('application/json');
    const sent = JSON.parse(req.body) as OtlpTraceDocument;
    expect(resourceAttrMap(sent)['service.name']).toEqual({ stringValue: 'http-otlp-svc' });
    expect(resourceAttrMap(sent)['telemetry.sdk.version']).toEqual({ stringValue: '26.12.7-otel' });
    expect(docSpans(sent)).toHaveLength(result.spanCount);
    expect(docSpans(sent)[0].traceId).toBe(traceIdForTask('http-otlp-1'));
    for (const leak of [
      'SECRET_HTTP_TITLE',
      'SECRET_PLAN_SUMMARY_HTTP',
      'SECRET_SPAN_TITLE_HTTP',
      'SECRET_SPAN_DETAIL_HTTP',
      'SECRET_COMMAND_HTTP',
      'HTTP_HDR_SECRET_9',
    ]) {
      expect(req.body).not.toContain(leak);
    }

    // 与 GET 导出的 span 数一致
    const exported = await requestJson('GET', '/api/traces/http-otlp-1/otlp');
    expect(docSpans(exported.body as OtlpTraceDocument)).toHaveLength(result.spanCount);
  });

  test('POST 透传 200 partialSuccess：HTTP 200 但 ok=false, partial=true', async () => {
    collectorHandler = (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ partialSuccess: { rejectedSpans: '2', errorMessage: ' 已拒绝 2 个 span ' } }));
    };
    setOtelEnv({ OTEL_EXPORTER_OTLP_ENDPOINT: collectorUrl });
    const res = await requestJson('POST', '/api/traces/http-otlp-1/otlp');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      ok: false,
      partial: true,
      httpStatus: 200,
      rejectedSpans: 2,
      collectorMessage: '已拒绝 2 个 span',
      traceId: traceIdForTask('http-otlp-1'),
      endpointHost: `127.0.0.1:${collectorPort}`,
    });
    expect(received).toHaveLength(1);
  });

  test('POST 非 2xx → 502 JSON，不泄露 header / 路径，且不重试', async () => {
    collectorHandler = (req, res) => {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ message: `collector 爆炸 ${req.headers.authorization} ${req.url}` }));
    };
    setOtelEnv({
      OTEL_EXPORTER_OTLP_ENDPOINT: `${collectorUrl}/ingest-private?token=HTTP_ERR_QUERY`,
      OTEL_EXPORTER_OTLP_HEADERS: 'Authorization=Bearer%20HTTP_ERR_HDR_SECRET',
    });
    const res = await requestJson('POST', '/api/traces/http-otlp-1/otlp');
    expect(res.status).toBe(502);
    expect(res.headers.get('content-type')).toMatch(/application\/json/);
    expect(res.body.error.startsWith('Collector 返回 HTTP 500：')).toBe(true);
    expect(res.body.error).toContain('collector 爆炸');
    for (const leak of ['HTTP_ERR_HDR_SECRET', 'HTTP_ERR_QUERY', '/ingest-private', 'Bearer ']) {
      expect(res.text).not.toContain(leak);
    }
    expect(received).toHaveLength(1);
  });

  test('POST 未配置 / 非法配置 → 400 JSON，且不发起请求', async () => {
    clearOtelEnv();
    const unconfigured = await requestJson('POST', '/api/traces/http-otlp-1/otlp');
    expect(unconfigured.status).toBe(400);
    expect(unconfigured.body).toEqual({ error: OTLP_NO_ENDPOINT_MESSAGE });

    setOtelEnv({
      OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: 'http://user:RAW_HTTP_SECRET@collector.invalid/private-otlp',
    });
    const invalid = await requestJson('POST', '/api/traces/http-otlp-1/otlp');
    expect(invalid.status).toBe(400);
    expect(invalid.body).toEqual({ error: `OTLP Collector 配置无效：${OTLP_ERROR_ENDPOINT_USERINFO}` });
    for (const leak of ['user', 'RAW_HTTP_SECRET', 'collector.invalid', '/private-otlp', 'http://']) {
      expect(invalid.text).not.toContain(leak);
    }

    setOtelEnv({
      OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: 'ftp://collector.invalid/private-otlp',
    });
    const badProtocol = await requestJson('POST', '/api/traces/http-otlp-1/otlp');
    expect(badProtocol.status).toBe(400);
    expect(badProtocol.body).toEqual({ error: `OTLP Collector 配置无效：${OTLP_ERROR_ENDPOINT_INVALID}` });
    expect(badProtocol.text).not.toContain('ftp://');
    expect(badProtocol.text).not.toContain('collector.invalid');
    expect(received).toHaveLength(0);
  });

  test('原有 GET /api/traces/:taskId 仍返回完整 TaskTrace（路由无回归）', async () => {
    const res = await requestJson('GET', '/api/traces/http-otlp-1');
    expect(res.status).toBe(200);
    expect(res.body.taskId).toBe('http-otlp-1');
    expect(res.body.title).toBe('HTTP OTLP 敏感标题 SECRET_HTTP_TITLE');
    expect(typeof res.body.outcome).toBe('string');
    expect(Array.isArray(res.body.spans)).toBe(true);
  });
});
