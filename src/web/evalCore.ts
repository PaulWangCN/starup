/**
 * 回归评测与升级回归门的纯逻辑内核（无数据库 / 无子进程 / 无网络依赖）。
 *
 * 这里集中存放「判定口径」：执行结果解释、基线增量、门禁结论、cwd 安全解析与输出截断。
 * - `eval.ts`（网页端 EvalService / 评测运行）与 `evalGate.ts`（无头 CI 门禁包）共用同一套口径，避免两处漂移；
 * - 本模块只依赖 `types.ts` 与 `sandbox.ts` 的类型，绝不 import `eval.ts` / `evalGate.ts` / `store.ts`。
 */
import * as fs from 'fs';
import * as path from 'path';
import {
  BadRequestError,
  type EvalBaselineSource,
  type EvalGateBundleBaselineSource,
  type EvalGateVerdict,
  type EvalItemDelta,
  type EvalItemStatus,
  type EvalRunItem,
} from './types';
import type { ControlledExecResult, ExecPolicy } from './sandbox';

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
/** 可移植门禁包单包用例上限。 */
export const MAX_EVAL_BUNDLE_CASES = 200;
/** error / verdictReason 这类说明文本的软上限。 */
export const MAX_EVAL_ERROR_CHARS = 1000;

/** 受控执行函数签名（默认 runControlledExec；测试可注入等价桩）。 */
export type EvalExecFn = (opts: {
  command: string;
  cwd: string;
  timeoutMs: number;
  maxOutput: number;
  policy: ExecPolicy;
}) => Promise<ControlledExecResult>;

// ---------------------------------------------------------------- 基础工具

export function compareStr(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function clip(text: string, max: number): string {
  const s = String(text ?? '');
  if (s.length <= max) return s;
  return s.slice(0, Math.max(0, max - 1)) + '…';
}

export function errorMessage(err: unknown): string {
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

// ---------------------------------------------------------------- 执行结果解释（EvalService 与无头门禁共用）

export interface EvalExecInterpretation {
  status: EvalItemStatus;
  exitCode: number | null;
  durationMs: number;
  outputExcerpt: string;
  error: string | null;
  timedOut: boolean;
  /** 审计用的实际后端（缺失回退 local）。 */
  backend: string;
}

/**
 * 把受控执行结果解释为单条用例判定：
 * - timedOut → error；success && exitCode===0 → passed；
 * - exitCode 非零 → failed；其余（缺退出码/执行失败）→ error。
 * 输出摘录 = stdout + stderr + error（换行拼接，≤4000 字符）；error 文本 ≤1000 字符。
 */
export function interpretEvalExecResult(
  result: ControlledExecResult | null | undefined,
  opts: { timeoutMs: number; startedAt: number; finishedAt: number }
): EvalExecInterpretation {
  const meta: any = result && typeof result === 'object' && (result as any).metadata ? (result as any).metadata : {};
  const exitCode = typeof meta.exitCode === 'number' && Number.isFinite(meta.exitCode) ? meta.exitCode : null;
  const durationMs =
    typeof meta.durationMs === 'number' && Number.isFinite(meta.durationMs)
      ? Math.max(0, meta.durationMs)
      : Math.max(0, opts.finishedAt - opts.startedAt);
  const timedOut = !!meta.timedOut;
  const success = !!(result && (result as any).success);
  const stdout = typeof result?.stdout === 'string' ? result.stdout : '';
  const stderr = typeof result?.stderr === 'string' ? result.stderr : '';
  const rawError = typeof result?.error === 'string' ? result.error.trim() : '';

  let status: EvalItemStatus;
  let error: string | null = null;
  if (timedOut) {
    status = 'error';
    error = `命令执行超时（${opts.timeoutMs}ms）`;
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

  return {
    status,
    exitCode,
    durationMs,
    outputExcerpt,
    error: error === null ? null : clip(error, MAX_EVAL_ERROR_CHARS),
    timedOut,
    backend: typeof meta.backend === 'string' && meta.backend ? meta.backend : 'local',
  };
}

// ---------------------------------------------------------------- 运行判定

/** 与基线对比：unknown = 尚无基线；new = 基线未包含；regression = 基线通过而本次未通过；fixed = 基线未通过而本次通过。 */
export function computeEvalDelta(hasBaseline: boolean, baselineStatus: EvalItemStatus | null, current: EvalItemStatus): EvalItemDelta {
  if (!hasBaseline) return 'unknown';
  if (baselineStatus === null) return 'new';
  if (baselineStatus === 'passed') return current === 'passed' ? 'same' : 'regression';
  return current === 'passed' ? 'fixed' : 'same';
}

export interface EvalTally {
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

export function tallyEvalItems(items: EvalRunItem[]): EvalTally {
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

/**
 * 升级回归门结论：无基线 → inconclusive；有回归 → blocked；否则 pass。
 * 接受网页端基线来源（pinned/previous/none）与可移植门禁包来源（pinned/previous/explicit）；'explicit' 视为有基线。
 */
export function evaluateEvalGate(
  items: EvalRunItem[],
  baselineRunId: string | null,
  baselineSource: EvalBaselineSource | EvalGateBundleBaselineSource,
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
