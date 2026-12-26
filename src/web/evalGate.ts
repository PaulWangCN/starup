/**
 * 可移植 CI 回归门（门禁包 v1）— 纯逻辑 / 无头执行端。
 *
 * 门禁包（EvalGateBundle）是网页端导出的自包含快照：选定基线运行的统计 + 导出时点的启用用例
 * （标题/命令/cwd/超时/基线结果）与 payloadHash。CI 端只依赖本模块即可在任意干净检出中复跑：
 * - 不启动服务、不落库、不读用户数据目录/策略设置、不调用模型；
 * - 命令一律经受控执行器（默认 sandbox.runControlledExec），固定 local 后端策略（不读用户设置）；
 * - 判定口径与网页端 EvalService 共用 evalCore（执行结果解释 / delta / tally / gate），避免两套漂移；
 * - 退出码：0 通过 / 1 阻断或完整性失败（由 CLI 映射）/ 2 无法判定 / 64 用法错 / 70 内部错。
 *
 * 依赖方向：evalGate.ts → evalCore.ts / sandbox.ts；eval.ts → evalGate.ts（构建端 buildEvalGateBundle 在 eval.ts），
 * 不存在 eval.ts ↔ evalGate.ts 循环依赖。
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import {
  MAX_EVAL_BUNDLE_CASES,
  MAX_EVAL_ERROR_CHARS,
  MAX_EVAL_TIMEOUT_MS,
  MIN_EVAL_TIMEOUT_MS,
  clip,
  computeEvalDelta,
  errorMessage,
  evaluateEvalGate,
  interpretEvalExecResult,
  resolveEvalCwd,
  tallyEvalItems,
} from './evalCore';
import {
  DEFAULT_DOCKER_IMAGE,
  runControlledExec,
  type ControlledExecResult,
  type ExecPolicy,
} from './sandbox';
import type {
  EvalGateBundle,
  EvalGateBundleBaseline,
  EvalGateBundleCase,
  EvalGateBundlePayload,
  EvalGateExitCode,
  EvalGateItem,
  EvalGatePolicy,
  EvalGateReport,
  EvalGateVerdict,
  EvalItemStatus,
} from './types';

// ---------------------------------------------------------------- 对外常量

export const EVAL_GATE_BUNDLE_FORMAT = 'starup.eval-gate/v1' as const;
export const EVAL_GATE_REPORT_FORMAT = 'starup.eval-gate-report/v1' as const;
export { MAX_EVAL_BUNDLE_CASES } from './evalCore';

/** 退出码：0 通过 / 1 阻断或完整性失败 / 2 无法判定 / 64 用法错误 / 70 内部错误。 */
export const EVAL_GATE_EXIT_CODES = { pass: 0, blocked: 1, inconclusive: 2, usage: 64, internal: 70 } as const;

/** 交给受控执行器的输出上限：与网页端评测一致（16000），落库/报告摘录另截断到 4000。 */
const EVAL_GATE_EXEC_MAX_OUTPUT = 16000;
/** 报告 durationMs 的安全上限（24 小时），避免异常时钟把报告写成离谱数值。 */
const MAX_GATE_DURATION_MS = 24 * 60 * 60 * 1000;
/** payloadHash 格式：64 位小写十六进制。 */
const PAYLOAD_HASH_RE = /^[0-9a-f]{64}$/;
const GATE_ITEM_STATUSES: EvalItemStatus[] = ['passed', 'failed', 'error', 'skipped'];

export type EvalGateExecFn = (opts: {
  command: string;
  cwd: string;
  timeoutMs: number;
  maxOutput: number;
  policy: ExecPolicy;
}) => Promise<ControlledExecResult>;

export interface RunEvalGateOptions {
  /** 工作区根目录（CLI 传入已解析路径；本函数内部仍做 path.resolve + realpath + 目录校验）。 */
  root: string;
  /** 受控执行函数；默认 sandbox.runControlledExec；测试可注入桩。 */
  exec?: EvalGateExecFn;
  /** 时钟；默认 Date.now。 */
  now?: () => number;
  /** 可选质量下限策略；默认 { minPassRate: null }（只看相对基线回退）。 */
  policy?: EvalGatePolicy;
  /** 报告里的 harnessVersion；默认 bundle.harnessVersion（生成端版本）。 */
  harnessVersion?: string;
  /** 报告里的 cliVersion；默认 readHarnessVersion()（当前包版本）。 */
  cliVersion?: string;
}

// ---------------------------------------------------------------- 版本读取

/** 读取包根 package.json 的 version；任何失败都返回 '0.0.0'（不抛）。 */
export function readHarnessVersion(): string {
  try {
    const pkgPath = path.resolve(__dirname, '..', '..', 'package.json');
    const parsed = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    if (parsed && typeof parsed.version === 'string' && parsed.version.trim()) return parsed.version.trim();
    return '0.0.0';
  } catch {
    return '0.0.0';
  }
}

// ---------------------------------------------------------------- 规范化 JSON 与哈希

/**
 * 重建参与哈希的 payload（只取类型声明字段，按固定字段顺序）：
 * 未知字段不进入哈希；baseline 与 cases 都逐字段重建，数组保持顺序。
 */
function rebuildBundlePayload(payload: EvalGateBundlePayload | Omit<EvalGateBundle, 'payloadHash'>): EvalGateBundlePayload {
  const src: any = payload && typeof payload === 'object' ? payload : {};
  const b: any = src.baseline && typeof src.baseline === 'object' ? src.baseline : {};
  const baseline: EvalGateBundleBaseline = {
    runId: b.runId,
    source: b.source,
    capturedAt: b.capturedAt,
    total: b.total,
    passed: b.passed,
    failed: b.failed,
    error: b.error,
    skipped: b.skipped,
  };
  const rawCases: any[] = Array.isArray(src.cases) ? src.cases : [];
  const cases: EvalGateBundleCase[] = rawCases.map((c: any) => {
    const o = c && typeof c === 'object' ? c : {};
    return {
      caseId: o.caseId,
      title: o.title,
      description: o.description,
      command: o.command,
      cwd: o.cwd,
      timeoutMs: o.timeoutMs,
      baselineStatus: o.baselineStatus === undefined ? null : o.baselineStatus,
    };
  });
  return {
    format: src.format,
    exportedAt: src.exportedAt,
    harnessVersion: src.harnessVersion,
    workspaceName: src.workspaceName,
    baseline,
    cases,
  };
}

/** 规范化 JSON：对象键排序（递归），数组保持顺序；undefined 按 null 处理。 */
function canonicalJson(value: unknown): string {
  if (value === undefined) return 'null';
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return '[' + value.map((v) => canonicalJson(v)).join(',') + ']';
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return '{' + keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(',') + '}';
}

/** 计算门禁包 payloadHash：SHA-256(规范化 JSON) 的 64 位小写 hex（键序/未知字段无关）。 */
export function computeEvalGateBundleHash(payload: EvalGateBundlePayload | Omit<EvalGateBundle, 'payloadHash'>): string {
  const rebuilt = rebuildBundlePayload(payload);
  return crypto.createHash('sha256').update(canonicalJson(rebuilt), 'utf8').digest('hex');
}

/** 校验门禁包 payloadHash 是否与内容匹配；expected = 重算值，actual = 包内声明值。 */
export function verifyEvalGateBundle(bundle: EvalGateBundle): { valid: boolean; expected: string; actual: string } {
  const actual = bundle && typeof (bundle as any).payloadHash === 'string' ? (bundle as any).payloadHash : '';
  const expected = computeEvalGateBundleHash(bundle);
  return { valid: actual.length > 0 && actual === expected, expected, actual };
}

// ---------------------------------------------------------------- 严格解析

function fail(message: string): never {
  throw new Error(message);
}

function isPlainObject(value: unknown): value is Record<string, any> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function requireNonEmptyString(value: unknown, field: string, max: number): string {
  if (typeof value !== 'string') fail(`${field} 必须是字符串`);
  if (value.trim().length === 0) fail(`${field} 不能为空`);
  if (value.length > max) fail(`${field} 过长（最多 ${max} 字符）`);
  return value;
}

function requireBoundedString(value: unknown, field: string, max: number): string {
  if (typeof value !== 'string') fail(`${field} 必须是字符串`);
  if (value.length > max) fail(`${field} 过长（最多 ${max} 字符）`);
  return value;
}

/** cwd 必须是相对工作区的安全路径：拒绝 NUL、绝对/盘符/前导斜杠、任何 `..` 段；允许 `.`。 */
function requireSafeCwd(value: unknown, field: string): string {
  if (typeof value !== 'string') fail(`${field} 必须是字符串`);
  if (value.includes('\0')) fail(`${field} 不能包含空字符`);
  if (value.length > 500) fail(`${field} 过长（最多 500 字符）`);
  const raw = value.trim();
  if (raw.length === 0) fail(`${field} 不能为空`);
  if (raw.startsWith('/') || raw.startsWith('\\') || /^[A-Za-z]:/.test(raw) || path.isAbsolute(raw)) {
    fail(`${field} 必须是工作区内的相对路径`);
  }
  const segments = raw.split(/[\\/]+/);
  if (segments.some((seg) => seg === '..')) fail(`${field} 不能越出工作区（不允许 ..）`);
  return raw;
}

function requireTimeoutMs(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value)) fail(`${field} 必须是整数（毫秒）`);
  if (value < MIN_EVAL_TIMEOUT_MS || value > MAX_EVAL_TIMEOUT_MS) {
    fail(`${field} 超出允许范围（${MIN_EVAL_TIMEOUT_MS}..${MAX_EVAL_TIMEOUT_MS} 毫秒）`);
  }
  return value;
}

function requireBaselineStatus(value: unknown, field: string): EvalItemStatus | null {
  if (value === null) return null;
  if (typeof value === 'string' && (GATE_ITEM_STATUSES as string[]).includes(value)) return value as EvalItemStatus;
  return fail(`${field} 必须是 null 或 passed|failed|error|skipped`);
}

function requireCount(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) fail(`${field} 必须是非负整数`);
  return value;
}

/**
 * 严格解析门禁包 JSON 文本：校验 schema（格式/必填/上限/唯一 caseId/安全 cwd/超时范围/基线计数自洽）。
 * 不比对 payloadHash 与内容（由 verifyEvalGateBundle 负责）；未知字段忽略且不进入返回对象/哈希对象。
 * 非法时返回 { ok: false, error }（中文、带字段定位），不抛异常。
 */
export function parseEvalGateBundle(text: string): { ok: true; bundle: EvalGateBundle } | { ok: false; error: string } {
  if (typeof text !== 'string') return { ok: false, error: '门禁包内容必须是 JSON 字符串' };
  let root: any;
  try {
    root = JSON.parse(text);
  } catch (err) {
    return { ok: false, error: `门禁包不是有效的 JSON：${errorMessage(err)}` };
  }
  try {
    if (!isPlainObject(root)) fail('门禁包顶层必须是 JSON 对象');
    if (root.format !== EVAL_GATE_BUNDLE_FORMAT) fail(`format 必须是 ${EVAL_GATE_BUNDLE_FORMAT}`);
    if (typeof root.payloadHash !== 'string' || !PAYLOAD_HASH_RE.test(root.payloadHash)) {
      fail('payloadHash 必须是 64 位小写十六进制字符串');
    }
    if (typeof root.exportedAt !== 'number' || !Number.isInteger(root.exportedAt) || root.exportedAt <= 0) {
      fail('exportedAt 必须是正整数毫秒时间戳');
    }
    const harnessVersion = requireNonEmptyString(root.harnessVersion, 'harnessVersion', 40);
    const workspaceName = requireNonEmptyString(root.workspaceName, 'workspaceName', 200);

    if (!isPlainObject(root.baseline)) fail('baseline 必须是对象');
    const rawBaseline = root.baseline;
    const baselineRunId = requireNonEmptyString(rawBaseline.runId, 'baseline.runId', 200);
    const baselineSource = rawBaseline.source;
    if (baselineSource !== 'pinned' && baselineSource !== 'previous' && baselineSource !== 'explicit') {
      fail("baseline.source 必须是 'pinned' | 'previous' | 'explicit'");
    }
    const capturedAt = rawBaseline.capturedAt;
    if (typeof capturedAt !== 'number' || !Number.isFinite(capturedAt) || capturedAt < 0) {
      fail('baseline.capturedAt 必须是非负有限数字');
    }
    const bTotal = requireCount(rawBaseline.total, 'baseline.total');
    const bPassed = requireCount(rawBaseline.passed, 'baseline.passed');
    const bFailed = requireCount(rawBaseline.failed, 'baseline.failed');
    const bError = requireCount(rawBaseline.error, 'baseline.error');
    const bSkipped = requireCount(rawBaseline.skipped, 'baseline.skipped');
    const sum = bPassed + bFailed + bError + bSkipped;
    if (bTotal !== sum) {
      fail(`baseline 计数不一致：total（${bTotal}）必须等于 passed+failed+error+skipped 之和（${sum}）`);
    }
    const baseline: EvalGateBundleBaseline = {
      runId: baselineRunId,
      source: baselineSource,
      capturedAt,
      total: bTotal,
      passed: bPassed,
      failed: bFailed,
      error: bError,
      skipped: bSkipped,
    };

    if (!Array.isArray(root.cases)) fail('cases 必须是数组');
    if (root.cases.length === 0) fail('cases 不能为空（至少 1 条用例）');
    if (root.cases.length > MAX_EVAL_BUNDLE_CASES) fail(`cases 超过上限（最多 ${MAX_EVAL_BUNDLE_CASES} 条）`);
    const seenCaseIds = new Set<string>();
    const cases: EvalGateBundleCase[] = root.cases.map((rawCase: unknown, index: number) => {
      const prefix = `cases[${index}]`;
      if (!isPlainObject(rawCase)) fail(`${prefix} 必须是对象`);
      const caseId = requireNonEmptyString(rawCase.caseId, `${prefix}.caseId`, 120);
      if (seenCaseIds.has(caseId)) fail(`${prefix}.caseId 重复：${caseId}`);
      seenCaseIds.add(caseId);
      const title = requireNonEmptyString(rawCase.title, `${prefix}.title`, 120);
      const description = requireBoundedString(rawCase.description, `${prefix}.description`, 2000);
      const command = requireNonEmptyString(rawCase.command, `${prefix}.command`, 2000);
      const cwd = requireSafeCwd(rawCase.cwd, `${prefix}.cwd`);
      const timeoutMs = requireTimeoutMs(rawCase.timeoutMs, `${prefix}.timeoutMs`);
      const baselineStatus = requireBaselineStatus(rawCase.baselineStatus, `${prefix}.baselineStatus`);
      return { caseId, title, description, command, cwd, timeoutMs, baselineStatus };
    });

    const bundle: EvalGateBundle = {
      format: EVAL_GATE_BUNDLE_FORMAT,
      exportedAt: root.exportedAt,
      harnessVersion,
      workspaceName,
      baseline,
      cases,
      payloadHash: root.payloadHash,
    };
    return { ok: true, bundle };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

// ---------------------------------------------------------------- 无头执行

function normalizeGatePolicy(policy: EvalGatePolicy | undefined): EvalGatePolicy {
  const raw: unknown = policy && typeof policy === 'object' ? (policy as any).minPassRate : null;
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 && raw <= 1) return { minPassRate: raw };
  return { minPassRate: null };
}

function safeDuration(ms: number): number {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return 0;
  return Math.min(MAX_GATE_DURATION_MS, Math.max(0, ms));
}

function formatPassRate(rate: number | null): string {
  if (rate === null || !Number.isFinite(rate)) return '0%';
  const pct = Math.round(rate * 1000) / 10;
  return `${pct}%`;
}

function copyBaseline(baseline: EvalGateBundleBaseline): EvalGateBundleBaseline {
  const b: any = baseline && typeof baseline === 'object' ? baseline : {};
  return {
    runId: b.runId,
    source: b.source,
    capturedAt: b.capturedAt,
    total: b.total,
    passed: b.passed,
    failed: b.failed,
    error: b.error,
    skipped: b.skipped,
  };
}

function currentEnvironment(): EvalGateReport['environment'] {
  return { platform: process.platform, arch: process.arch, node: process.version };
}

/**
 * 无头执行门禁包并产生报告：
 * 1. 校验工作区根目录（不抛；无效 → inconclusive / exitCode 2 / items 全 skipped，不调用 exec）；
 * 2. 顺序执行每个用例（cwd 用 resolveEvalCwd 防逃逸；单条异常只影响自身）；
 * 3. 用 evalCore 的同一套 delta/tally/gate 口径汇总结论，再套用可选的 minPassRate 策略。
 */
export async function runEvalGateBundle(bundle: EvalGateBundle, opts: RunEvalGateOptions): Promise<EvalGateReport> {
  const now = opts.now ?? (() => Date.now());
  const startedAt = now();
  const policy = normalizeGatePolicy(opts.policy);
  const harnessVersion = opts.harnessVersion ?? bundle.harnessVersion;
  const cliVersion = opts.cliVersion ?? readHarnessVersion();
  const baseline = copyBaseline(bundle.baseline);
  const execFn: EvalGateExecFn = opts.exec ?? runControlledExec;
  const cases: EvalGateBundleCase[] = Array.isArray(bundle.cases) ? bundle.cases : [];

  // 1) 工作区根目录：真实路径 + 目录校验。
  let rootReal: string | null = null;
  let rootError: string | null = null;
  try {
    const rootInput = typeof opts.root === 'string' ? opts.root.trim() : '';
    if (!rootInput) throw new Error('根目录为空');
    const resolvedRoot = path.resolve(rootInput);
    const real = fs.realpathSync.native(resolvedRoot);
    if (!fs.statSync(real).isDirectory()) throw new Error('不是目录');
    rootReal = real;
  } catch (err) {
    rootError = `工作区根目录不存在或不可访问：${errorMessage(err)}`;
  }

  const baseItem = (c: EvalGateBundleCase, position: number) => ({
    caseId: c.caseId,
    title: c.title,
    command: c.command,
    cwd: c.cwd,
    exitCode: null as number | null,
    durationMs: null as number | null,
    outputExcerpt: '',
    error: null as string | null,
    baselineStatus: c.baselineStatus,
    position,
    timeoutMs: c.timeoutMs,
  });

  const items: EvalGateItem[] = [];

  if (rootReal === null) {
    const message = rootError ?? '工作区根目录不存在或不可访问';
    cases.forEach((c, position) => {
      items.push({
        ...baseItem(c, position),
        status: 'skipped',
        error: message,
        delta: 'unknown',
      });
    });
    const tally = tallyEvalItems(items);
    const generatedAt = now();
    const passRate = tally.total > 0 ? tally.passed / tally.total : null;
    const minPassRateMet = policy.minPassRate === null ? null : passRate !== null && passRate >= policy.minPassRate;
    return {
      format: EVAL_GATE_REPORT_FORMAT,
      bundleFormat: bundle.format,
      bundlePayloadHash: bundle.payloadHash,
      generatedAt,
      startedAt,
      durationMs: Math.max(0, generatedAt - startedAt),
      harnessVersion,
      cliVersion,
      environment: currentEnvironment(),
      baseline,
      policy: { minPassRate: policy.minPassRate },
      verdict: 'inconclusive',
      verdictReason: `无法判定：${message}`,
      exitCode: EVAL_GATE_EXIT_CODES.inconclusive,
      error: message,
      totals: { ...tally, passRate, minPassRateMet },
      items,
    };
  }

  const rootDir = rootReal;
  // 固定策略：不读用户数据目录/策略设置；Docker 仅在用户显式选择时使用，CI 门禁固定 local。
  const execPolicy: ExecPolicy = { backend: 'local', dockerImage: DEFAULT_DOCKER_IMAGE, envPassthrough: [] };

  // 2) 顺序执行每个用例。
  for (let position = 0; position < cases.length; position += 1) {
    const c = cases[position];
    const base = baseItem(c, position);

    let resolved: { cwd: string; abs: string };
    try {
      resolved = resolveEvalCwd(rootDir, c.cwd);
    } catch (err) {
      const status: EvalItemStatus = 'error';
      items.push({
        ...base,
        status,
        error: clip(`工作目录无效，未执行命令：${errorMessage(err)}`, MAX_EVAL_ERROR_CHARS),
        delta: computeEvalDelta(true, c.baselineStatus, status),
      });
      continue;
    }

    const itemStartedAt = now();
    let result: ControlledExecResult;
    try {
      result = await execFn({
        command: c.command,
        cwd: resolved.abs,
        timeoutMs: c.timeoutMs,
        maxOutput: EVAL_GATE_EXEC_MAX_OUTPUT,
        policy: { ...execPolicy, envPassthrough: [] },
      });
    } catch (err) {
      const status: EvalItemStatus = 'error';
      items.push({
        ...base,
        status,
        exitCode: null,
        durationMs: safeDuration(now() - itemStartedAt),
        outputExcerpt: '',
        error: clip(`命令执行异常：${errorMessage(err)}`, MAX_EVAL_ERROR_CHARS),
        delta: computeEvalDelta(true, c.baselineStatus, status),
      });
      continue;
    }
    const itemFinishedAt = now();
    const outcome = interpretEvalExecResult(result, {
      timeoutMs: c.timeoutMs,
      startedAt: itemStartedAt,
      finishedAt: itemFinishedAt,
    });
    items.push({
      ...base,
      status: outcome.status,
      exitCode: outcome.exitCode,
      durationMs: safeDuration(outcome.durationMs),
      outputExcerpt: outcome.outputExcerpt,
      error: outcome.error === null ? null : clip(outcome.error, MAX_EVAL_ERROR_CHARS),
      delta: computeEvalDelta(true, c.baselineStatus, outcome.status),
    });
  }

  // 3) 汇总 + 基础门禁 + 最低通过率策略。
  const tally = tallyEvalItems(items);
  const gate = evaluateEvalGate(items, bundle.baseline?.runId ?? null, bundle.baseline?.source ?? 'none', tally);
  const passRate = tally.total > 0 ? tally.passed / tally.total : null;
  const minPassRate = policy.minPassRate;
  const minPassRateMet = minPassRate === null ? null : passRate !== null && passRate >= minPassRate;
  let verdict: EvalGateVerdict = gate.verdict;
  let verdictReason = gate.reason;
  if (gate.verdict === 'pass' && minPassRate !== null && minPassRateMet === false) {
    verdict = 'blocked';
    verdictReason = `未达到最低通过率：最低 ${formatPassRate(minPassRate)}，实际 ${formatPassRate(passRate)}（${tally.passed}/${tally.total} 通过）`;
  }
  const generatedAt = now();
  return {
    format: EVAL_GATE_REPORT_FORMAT,
    bundleFormat: bundle.format,
    bundlePayloadHash: bundle.payloadHash,
    generatedAt,
    startedAt,
    durationMs: Math.max(0, generatedAt - startedAt),
    harnessVersion,
    cliVersion,
    environment: currentEnvironment(),
    baseline,
    policy: { minPassRate },
    verdict,
    verdictReason,
    exitCode: EVAL_GATE_EXIT_CODES[verdict],
    error: null,
    totals: { ...tally, passRate, minPassRateMet },
    items,
  };
}

// ---------------------------------------------------------------- JUnit XML

/** XML 转义（& < > " '），并剔除 XML 1.0 不允许的控制字符。 */
function escapeXml(value: unknown): string {
  return String(value ?? '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * 把门禁报告渲染为 JUnit XML：
 * - testsuites / testsuite 的 tests/failures/errors/skipped 来自 items 实际状态，time 为各条 durationMs 之和（秒，3 位小数）；
 * - passed → 空 testcase；failed → <failure type="CommandFailed">；error → <error type="ExecutionError">；skipped → <skipped>；
 * - <properties> 至少包含 verdict/baselineRunId/baselineSource/payloadHash/passRate/minPassRate/harnessVersion/cliVersion/platform/node。
 */
export function renderEvalGateJUnit(report: EvalGateReport): string {
  const items: EvalGateItem[] = Array.isArray(report.items) ? report.items : [];
  const tests = items.length;
  let failures = 0;
  let errors = 0;
  let skipped = 0;
  let totalMs = 0;
  for (const it of items) {
    if (it.status === 'failed') failures += 1;
    else if (it.status === 'error') errors += 1;
    else if (it.status === 'skipped') skipped += 1;
    totalMs += typeof it.durationMs === 'number' && Number.isFinite(it.durationMs) ? Math.max(0, it.durationMs) : 0;
  }
  const time = (totalMs / 1000).toFixed(3);
  const generatedAt =
    typeof report.generatedAt === 'number' && Number.isFinite(report.generatedAt) ? report.generatedAt : Date.now();
  let timestamp = '';
  try {
    timestamp = new Date(generatedAt).toISOString();
  } catch {
    timestamp = new Date(0).toISOString();
  }

  const passRate = report.totals ? report.totals.passRate : null;
  const minPassRate = report.policy ? report.policy.minPassRate : null;
  const props: Array<[string, string]> = [
    ['verdict', String(report.verdict ?? '')],
    ['exitCode', String(report.exitCode ?? '')],
    ['baselineRunId', String(report.baseline?.runId ?? '')],
    ['baselineSource', String(report.baseline?.source ?? '')],
    ['payloadHash', String(report.bundlePayloadHash ?? '')],
    ['passRate', passRate === null || passRate === undefined ? 'n/a' : String(passRate)],
    ['minPassRate', minPassRate === null || minPassRate === undefined ? 'none' : String(minPassRate)],
    ['harnessVersion', String(report.harnessVersion ?? '')],
    ['cliVersion', String(report.cliVersion ?? '')],
    ['platform', String(report.environment?.platform ?? '')],
    ['arch', String(report.environment?.arch ?? '')],
    ['node', String(report.environment?.node ?? '')],
  ];

  const lines: string[] = [];
  lines.push('<?xml version="1.0" encoding="UTF-8"?>');
  lines.push(
    `<testsuites name="StarUp Eval Gate" tests="${tests}" failures="${failures}" errors="${errors}" skipped="${skipped}" time="${time}">`
  );
  lines.push(
    `  <testsuite name="StarUp Eval Gate" tests="${tests}" failures="${failures}" errors="${errors}" skipped="${skipped}" time="${time}" timestamp="${escapeXml(timestamp)}">`
  );
  lines.push('    <properties>');
  for (const [name, value] of props) {
    lines.push(`      <property name="${escapeXml(name)}" value="${escapeXml(value)}"/>`);
  }
  lines.push('    </properties>');
  items.forEach((it, index) => {
    const suffix = it.delta && it.delta !== 'same' ? ` [${it.delta}]` : '';
    const name = `${index + 1}. ${it.title ?? ''}${suffix}`;
    const itemMs = typeof it.durationMs === 'number' && Number.isFinite(it.durationMs) && it.durationMs > 0 ? it.durationMs : 0;
    const itemTime = (itemMs / 1000).toFixed(3);
    const open = `    <testcase name="${escapeXml(name)}" classname="starup.eval" time="${itemTime}"`;
    if (it.status === 'failed') {
      lines.push(`${open}>`);
      lines.push(
        `      <failure message="${escapeXml(it.error ?? '')}" type="CommandFailed">${escapeXml(it.outputExcerpt ?? '')}</failure>`
      );
      lines.push('    </testcase>');
    } else if (it.status === 'error') {
      lines.push(`${open}>`);
      lines.push(
        `      <error message="${escapeXml(it.error ?? '')}" type="ExecutionError">${escapeXml(it.outputExcerpt ?? '')}</error>`
      );
      lines.push('    </testcase>');
    } else if (it.status === 'skipped') {
      lines.push(`${open}>`);
      lines.push(`      <skipped message="${escapeXml(it.error || '未执行')}"/>`);
      lines.push('    </testcase>');
    } else {
      lines.push(`${open}/>`);
    }
  });
  lines.push('  </testsuite>');
  lines.push('</testsuites>');
  return lines.join('\n') + '\n';
}

/** 导出退出码类型别名（供 CLI 复用）。 */
export type { EvalGateExitCode };
