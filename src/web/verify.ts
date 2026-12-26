/**
 * 交付回执的无头校验核心（`starup verify` 的库实现）。
 *
 * 与 receipt.ts 的分工：
 * - receipt.ts 负责「生成 + 落库 + HTTP 导出」的底层事实与 payload_hash 算法；
 * - 本模块负责无头场景的编排：fresh 生成（不接触 store / 设置 / .env / 数据目录）、
 *   对已有回执做「payload_hash + 结论自洽性」校验、以及 `--rerun` 复验（先验完整性再执行）。
 *
 * 所有函数均不启动服务、不调用大模型、不依赖 Electron / Web 前端；命令执行沿用
 * receipt.ts 的受控 spawn（shell:true、windowsHide、清洗敏感环境变量、超时杀进程树）。
 */
import * as fs from 'fs';
import * as path from 'path';
import { execFile } from 'child_process';
import { createHash } from 'crypto';
import {
  DEFAULT_RECEIPT_TIMEOUT_MS,
  MAX_RECEIPT_TIMEOUT_MS,
  MIN_RECEIPT_TIMEOUT_MS,
  RECEIPT_OUTPUT_TAIL,
  buildReceiptEnv,
  generateDeliveryReceipt,
  normalizeReceiptCommands,
  runShellCommand,
  tailReceiptOutput,
  verifyDeliveryReceipt,
  type RawReceiptCheck,
  type ReceiptDeps,
} from './receipt';
import type { DeliveryReceipt, DeliveryReceiptStatus, ReceiptCheck, ReceiptCheckStatus } from './types';

// ------------------------------------------------------------------ 退出码约定

/**
 * 退出码约定（与 CLI --help 保持一致）：
 * - 0 verified：检查全部通过 / 完整性有效且回执状态为 verified；
 * - 1 failed：检查失败、完整性校验失败（哈希不匹配 / 结论自相矛盾）、复验不一致或复验仍失败；
 * - 2 inconclusive：无可运行检查 / 无记录命令 / 命令无法执行 / 非 Git 等情况无法判定；
 * - 64 用法错误（由 CLI 层使用）；
 * - 70 内部错误（意外异常 / 输出文件无法写入，由 CLI 层使用）。
 */
export const VERIFY_EXIT_CODES = {
  verified: 0,
  failed: 1,
  inconclusive: 2,
  usage: 64,
  internal: 70,
} as const;

export type VerifyVerdict = 'verified' | 'failed' | 'inconclusive';
export type VerifyVerdictExitCode = 0 | 1 | 2;
export type VerifyExitCode = 0 | 1 | 2 | 64 | 70;

/** 回执状态 / 复验结论 → 退出码（0 / 1 / 2）。 */
export function verifyExitCodeForStatus(status: DeliveryReceiptStatus | VerifyVerdict): VerifyVerdictExitCode {
  if (status === 'verified') return 0;
  if (status === 'failed') return 1;
  return 2;
}

// ------------------------------------------------------------------ 输入解析与结构校验

export type ReceiptParseResult = { ok: true; receipt: DeliveryReceipt } | { ok: false; error: string };

const RECEIPT_STATUSES: DeliveryReceiptStatus[] = ['verified', 'failed', 'inconclusive'];
const CHECK_STATUSES: ReceiptCheckStatus[] = ['passed', 'failed', 'error'];

/** 校验解析后的 JSON 是否具备继续校验/复验所需的最小结构（不做哈希判断）。 */
export function validateReceiptShape(value: unknown): ReceiptParseResult {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, error: '回执必须是 JSON 对象' };
  }
  const r = value as Record<string, unknown>;
  if (typeof r.status !== 'string' || !RECEIPT_STATUSES.includes(r.status as DeliveryReceiptStatus)) {
    return { ok: false, error: '回执缺少合法的 status（应为 verified / failed / inconclusive）' };
  }
  if (!Array.isArray(r.checks)) {
    return { ok: false, error: '回执缺少 checks 数组' };
  }
  for (let i = 0; i < r.checks.length; i++) {
    const c = r.checks[i] as Record<string, unknown> | null;
    if (!c || typeof c !== 'object' || Array.isArray(c)) {
      return { ok: false, error: `checks[${i}] 必须是对象` };
    }
    if (typeof c.command !== 'string' || !c.command.trim()) {
      return { ok: false, error: `checks[${i}].command 必须是非空字符串` };
    }
    if (typeof c.status !== 'string' || !CHECK_STATUSES.includes(c.status as ReceiptCheckStatus)) {
      return { ok: false, error: `checks[${i}].status 必须是 passed / failed / error` };
    }
    if (c.exitCode !== undefined && c.exitCode !== null && typeof c.exitCode !== 'number') {
      return { ok: false, error: `checks[${i}].exitCode 必须是数字或 null` };
    }
    if (c.timedOut !== undefined && typeof c.timedOut !== 'boolean') {
      return { ok: false, error: `checks[${i}].timedOut 必须是布尔值` };
    }
  }
  if (r.payloadHash !== undefined && typeof r.payloadHash !== 'string') {
    return { ok: false, error: 'payloadHash 必须是字符串' };
  }
  return { ok: true, receipt: r as unknown as DeliveryReceipt };
}

/** 解析回执 JSON 文本并校验最小结构。 */
export function parseReceiptJson(text: string): ReceiptParseResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(String(text ?? ''));
  } catch (e) {
    return { ok: false, error: `回执不是合法 JSON：${e instanceof Error ? e.message : String(e)}` };
  }
  return validateReceiptShape(parsed);
}

// ------------------------------------------------------------------ 完整性校验

export interface ReceiptIntegrity {
  /** payloadHash 匹配且结论字段与检查记录自洽。 */
  valid: boolean;
  expected: string;
  actual: string;
  problems: string[];
}

/**
 * 完整校验一份回执：
 * 1) verifyDeliveryReceipt 重算 payload_hash 并比对（覆盖全部影响结论的字段）；
 * 2) 结论自洽性：即使有人重算了哈希，verified / failed / inconclusive 与 checks 状态矛盾也会被判无效。
 *    （这类校验只使用生成器必然满足的不变量，避免误伤旧回执。）
 */
export function verifyReceiptIntegrity(receipt: DeliveryReceipt | null | undefined): ReceiptIntegrity {
  const hash = verifyDeliveryReceipt(receipt as DeliveryReceipt);
  if (!receipt || typeof receipt !== 'object') {
    return { valid: false, expected: hash.expected, actual: hash.actual, problems: ['回执不是对象'] };
  }
  const problems: string[] = [];
  if (!hash.actual) problems.push('缺少 payloadHash');
  else if (!hash.valid) problems.push('payloadHash 与回执内容不匹配');

  const checks = Array.isArray(receipt.checks) ? receipt.checks : [];
  const passed = checks.filter((c) => c && c.status === 'passed').length;
  const failed = checks.filter((c) => c && c.status === 'failed').length;

  if (receipt.status === 'verified') {
    if (checks.length === 0) problems.push('回执声明 verified，但没有任何检查记录');
    else if (passed !== checks.length) problems.push('回执声明 verified，但并非所有检查都是 passed');
  } else if (receipt.status === 'failed') {
    if (failed === 0) problems.push('回执声明 failed，但没有任何失败检查');
  } else if (receipt.status === 'inconclusive') {
    if (failed > 0) problems.push('存在失败检查，回执状态应为 failed 而不是 inconclusive');
  } else {
    problems.push('回执 status 非法');
  }
  if (receipt.clean === true && receipt.dirty === true) {
    problems.push('clean 与 dirty 不能同时为 true');
  }
  if (receipt.mode === 'worktree' && (receipt.clean !== true || receipt.dirty === true || !receipt.commit)) {
    problems.push('mode=worktree 要求 clean=true、dirty=false 且记录 commit');
  }
  return { valid: hash.valid && problems.length === 0, expected: hash.expected, actual: hash.actual, problems };
}

// ------------------------------------------------------------------ 校验已有回执（--receipt）

export interface ReceiptVerifyReport {
  mode: 'verify';
  /** 总体结论：完整性无效时固定为 failed；否则取回执自身记录的 status。 */
  status: VerifyVerdict;
  exitCode: VerifyVerdictExitCode;
  integrityValid: boolean;
  expected: string;
  actual: string;
  problems: string[];
  receiptId: string | null;
  receiptStatus: DeliveryReceiptStatus | null;
  payloadHash: string | null;
  summary: string;
  reason: string;
  receipt: DeliveryReceipt;
}

/** 校验一份已解析的回执；不执行任何命令。 */
export function verifyReceipt(receipt: DeliveryReceipt): ReceiptVerifyReport {
  const integrity = verifyReceiptIntegrity(receipt);
  const receiptId = receipt && typeof receipt.id === 'string' ? receipt.id : null;
  const receiptStatus = receipt && typeof receipt.status === 'string' ? receipt.status : null;
  const payloadHash = receipt && typeof receipt.payloadHash === 'string' ? receipt.payloadHash : null;
  if (!integrity.valid) {
    return {
      mode: 'verify',
      status: 'failed',
      exitCode: 1,
      integrityValid: false,
      expected: integrity.expected,
      actual: integrity.actual,
      problems: integrity.problems,
      receiptId,
      receiptStatus,
      payloadHash,
      summary: '回执完整性校验失败',
      reason: integrity.problems.length > 0 ? integrity.problems.join('；') : 'payloadHash 不匹配',
      receipt,
    };
  }
  return {
    mode: 'verify',
    status: receipt.status,
    exitCode: verifyExitCodeForStatus(receipt.status),
    integrityValid: true,
    expected: integrity.expected,
    actual: integrity.actual,
    problems: [],
    receiptId,
    receiptStatus,
    payloadHash,
    summary: String(receipt.summary ?? ''),
    reason: String(receipt.reason ?? ''),
    receipt,
  };
}

// ------------------------------------------------------------------ fresh 生成

export interface FreshReceiptOptions {
  workspaceDir: string;
  /** 显式验证命令（非空时使用；未传 / 空数组时自动探测 package.json 脚本）。 */
  commands?: string[];
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  runCommand?: ReceiptDeps['runCommand'];
}

/**
 * 无头生成一份新的交付回执：不传 store / getSetting，因此不读设置、不写数据库、不碰数据目录。
 * 命令默认从 package.json 探测；也可由 commands 显式覆盖。
 */
export async function generateFreshReceipt(opts: FreshReceiptOptions): Promise<DeliveryReceipt> {
  const workspaceDir = path.resolve(String(opts.workspaceDir ?? '.'));
  const hasExplicit = Array.isArray(opts.commands) && opts.commands.length > 0;
  const commands = hasExplicit ? normalizeReceiptCommands(opts.commands, { strict: true }) : undefined;
  const timeoutMs = opts.timeoutMs !== undefined ? clampVerifyTimeoutMs(opts.timeoutMs) : undefined;
  return generateDeliveryReceipt(
    { env: opts.env, runCommand: opts.runCommand },
    { cwd: workspaceDir, commands, timeoutMs }
  );
}

/** 每项检查超时钳制到 [MIN_RECEIPT_TIMEOUT_MS, MAX_RECEIPT_TIMEOUT_MS]；非有限值回退默认值。 */
export function clampVerifyTimeoutMs(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_RECEIPT_TIMEOUT_MS;
  return Math.min(MAX_RECEIPT_TIMEOUT_MS, Math.max(MIN_RECEIPT_TIMEOUT_MS, Math.round(value)));
}

// ------------------------------------------------------------------ 工作区 Git 探测

export interface WorkspaceGitFacts {
  isRepo: boolean;
  branch: string | null;
  commit: string | null;
  dirty: boolean;
  reason: string;
}

function gitExec(
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  timeout = 15_000
): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    try {
      execFile(
        'git',
        args,
        { cwd, windowsHide: true, timeout, maxBuffer: 8 * 1024 * 1024, encoding: 'utf8', env },
        (err, stdout, stderr) => {
          resolve({ ok: !err, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
        }
      );
    } catch (e) {
      resolve({ ok: false, stdout: '', stderr: e instanceof Error ? e.message : String(e) });
    }
  });
}

/**
 * 探测当前工作区的 Git 事实（复验用的轻量探测）。
 * 传入的 env 会先经 buildReceiptEnv 清洗，git 不会拿到敏感环境变量。
 */
export async function probeWorkspaceGit(
  workspaceDir: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<WorkspaceGitFacts> {
  const cwd = path.resolve(String(workspaceDir ?? '.'));
  let usable = false;
  try {
    usable = fs.existsSync(cwd) && fs.statSync(cwd).isDirectory();
  } catch {
    usable = false;
  }
  const empty = (reason: string): WorkspaceGitFacts => ({ isRepo: false, branch: null, commit: null, dirty: false, reason });
  if (!usable) return empty('工作目录不存在或不可访问');

  const gitEnv: NodeJS.ProcessEnv = {
    ...buildReceiptEnv(env),
    GIT_TERMINAL_PROMPT: '0',
    GIT_OPTIONAL_LOCKS: '0',
  };
  const inside = await gitExec(['rev-parse', '--is-inside-work-tree'], cwd, gitEnv);
  if (!inside.ok || inside.stdout.trim() !== 'true') return empty('不是 Git 仓库');

  let branch: string | null = null;
  const sym = await gitExec(['symbolic-ref', '--short', '-q', 'HEAD'], cwd, gitEnv);
  if (sym.ok && sym.stdout.trim()) {
    branch = sym.stdout.trim();
  } else {
    const abbrev = await gitExec(['rev-parse', '--abbrev-ref', 'HEAD'], cwd, gitEnv);
    if (abbrev.ok && abbrev.stdout.trim() && abbrev.stdout.trim() !== 'HEAD') branch = abbrev.stdout.trim();
  }

  let commit: string | null = null;
  const head = await gitExec(['rev-parse', '--verify', 'HEAD'], cwd, gitEnv);
  if (head.ok && /^[0-9a-f]{7,64}$/i.test(head.stdout.trim())) commit = head.stdout.trim();

  const status = await gitExec(['-c', 'core.quotepath=false', 'status', '--porcelain=v1'], cwd, gitEnv);
  const dirty = status.ok && status.stdout.trim().length > 0;
  return { isRepo: true, branch, commit, dirty, reason: '' };
}

// ------------------------------------------------------------------ 复验（--rerun）

export interface RerunCheckComparison {
  index: number;
  command: string;
  label: string;
  recordedStatus: ReceiptCheckStatus;
  recordedPassed: boolean;
  rerunStatus: ReceiptCheckStatus;
  rerunPassed: boolean;
  /** recordedPassed === rerunPassed */
  matched: boolean;
  /** 本次复验产生的检查记录（输出同样截断并带 outputSha256）。 */
  check: ReceiptCheck;
}

export interface RerunReceiptOptions {
  receipt: DeliveryReceipt;
  workspaceDir: string;
  /** 每项检查超时；缺省使用 DEFAULT_RECEIPT_TIMEOUT_MS，并钳制到允许范围。 */
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  /** 测试注入：替换命令执行器（默认 runShellCommand）。 */
  runCommand?: (command: string, cwd: string, env: NodeJS.ProcessEnv, timeoutMs: number) => Promise<RawReceiptCheck>;
  /** 测试注入：替换 Git 探测（默认 probeWorkspaceGit）。 */
  probeGit?: (workspaceDir: string, env: NodeJS.ProcessEnv) => Promise<WorkspaceGitFacts>;
}

export interface RerunReceiptReport {
  mode: 'rerun';
  status: VerifyVerdict;
  exitCode: VerifyVerdictExitCode;
  integrityValid: boolean;
  expected: string;
  actual: string;
  problems: string[];
  receiptId: string | null;
  receiptStatus: DeliveryReceiptStatus | null;
  payloadHash: string | null;
  workspace: string;
  timeoutMs: number;
  timeoutSource: 'option' | 'default';
  git: WorkspaceGitFacts;
  recordedGit: { commit: string | null; branch: string | null; dirty: boolean; clean: boolean; noRepo: boolean };
  checks: RerunCheckComparison[];
  mismatches: number;
  summary: string;
  reason: string;
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function buildCheckFromRaw(command: string, label: string, raw: RawReceiptCheck): ReceiptCheck {
  const output = tailReceiptOutput(String(raw?.output ?? ''), RECEIPT_OUTPUT_TAIL);
  const exitCode = typeof raw?.exitCode === 'number' && Number.isFinite(raw.exitCode) ? Math.trunc(raw.exitCode) : null;
  const timedOut = !!raw?.timedOut;
  const durationMs = Number.isFinite(Number(raw?.durationMs)) ? Math.max(0, Math.round(Number(raw.durationMs))) : 0;
  const status: ReceiptCheckStatus = timedOut ? 'failed' : exitCode === 0 ? 'passed' : exitCode === null ? 'error' : 'failed';
  return {
    command,
    label: label || command,
    exitCode,
    durationMs,
    timedOut,
    output,
    outputSha256: sha256Hex(output),
    status,
  };
}

function describeCheckResult(status: ReceiptCheckStatus, check: ReceiptCheck): string {
  if (status === 'passed') return 'passed';
  if (status === 'failed') {
    if (check.timedOut) return 'failed（超时）';
    return `failed（退出码 ${check.exitCode !== null ? check.exitCode : 'null'}）`;
  }
  return 'error（未能正常执行）';
}

/**
 * 在当前工作区按回执记录的检查命令重新执行，并逐项对比 passed。
 *
 * 判定顺序（绝不把无法确认的情况标成 verified）：
 * 1. 回执完整性无效 → failed(1)，且不执行回执中的任何命令；
 * 2. 工作区不存在 / 回执没有记录任何检查 → inconclusive(2)；
 * 3. 任一检查「回执 passed ↔ 复验 failed」或「回执非 passed ↔ 复验 passed」→ failed(1)（复验不一致）；
 * 4. 任一检查复验未能正常执行（error）→ inconclusive(2)；
 * 5. 复验仍有失败检查（与回执记录一致）→ failed(1)；
 * 6. 当前工作区不是 Git 仓库，或回执记录为非 Git 而当前是 Git 仓库 → inconclusive(2)；
 * 7. 其余（全部通过且逐项一致）→ verified(0)。
 * 当前 HEAD / 工作树状态与回执记录不同只作为提示写入 reason，不改变逐项对比结论。
 */
export async function rerunReceipt(options: RerunReceiptOptions): Promise<RerunReceiptReport> {
  const receipt = options?.receipt;
  const integrity = verifyReceiptIntegrity(receipt);
  const workspace = path.resolve(String(options?.workspaceDir ?? '.'));
  const hasTimeoutOption = options?.timeoutMs !== undefined;
  const timeoutMs = hasTimeoutOption ? clampVerifyTimeoutMs(Number(options?.timeoutMs)) : DEFAULT_RECEIPT_TIMEOUT_MS;
  const timeoutSource: 'option' | 'default' = hasTimeoutOption ? 'option' : 'default';
  const recordedGit = {
    commit: receipt && typeof receipt.commit === 'string' ? receipt.commit : null,
    branch: receipt && typeof receipt.branch === 'string' ? receipt.branch : null,
    dirty: !!(receipt && receipt.dirty),
    clean: !!(receipt && receipt.clean),
    noRepo: !!(receipt && receipt.noRepo),
  };
  const base = {
    mode: 'rerun' as const,
    integrityValid: integrity.valid,
    expected: integrity.expected,
    actual: integrity.actual,
    problems: integrity.problems,
    receiptId: receipt && typeof receipt.id === 'string' ? receipt.id : null,
    receiptStatus: receipt && typeof receipt.status === 'string' ? receipt.status : null,
    payloadHash: receipt && typeof receipt.payloadHash === 'string' ? receipt.payloadHash : null,
    workspace,
    timeoutMs,
    timeoutSource,
    recordedGit,
  };
  const emptyGit: WorkspaceGitFacts = { isRepo: false, branch: null, commit: null, dirty: false, reason: '' };

  if (!integrity.valid) {
    const reason = integrity.problems.length > 0 ? integrity.problems.join('；') : 'payloadHash 不匹配';
    return {
      ...base,
      status: 'failed',
      exitCode: 1,
      git: { ...emptyGit, reason: '回执完整性校验失败，未执行任何命令' },
      checks: [],
      mismatches: 0,
      summary: '回执完整性校验失败，未执行复验',
      reason,
    };
  }

  let workspaceUsable = false;
  try {
    workspaceUsable = fs.existsSync(workspace) && fs.statSync(workspace).isDirectory();
  } catch {
    workspaceUsable = false;
  }
  if (!workspaceUsable) {
    return {
      ...base,
      status: 'inconclusive',
      exitCode: 2,
      git: { ...emptyGit, reason: '工作目录不存在或不可访问' },
      checks: [],
      mismatches: 0,
      summary: '无法复验：工作区不存在或不可访问',
      reason: `工作目录不存在或不可访问：${options?.workspaceDir ?? workspace}`,
    };
  }

  const checkEnv = buildReceiptEnv(options.env ?? process.env);
  const recordedChecks: ReceiptCheck[] = receipt.checks ?? [];

  let git: WorkspaceGitFacts;
  try {
    git = options.probeGit
      ? await options.probeGit(workspace, checkEnv)
      : await probeWorkspaceGit(workspace, options.env ?? process.env);
  } catch (e) {
    return {
      ...base,
      status: 'inconclusive',
      exitCode: 2,
      git: { ...emptyGit, reason: 'Git 状态探测失败' },
      checks: [],
      mismatches: 0,
      summary: '无法复验：探测工作区 Git 状态失败',
      reason: `探测工作区 Git 状态失败：${e instanceof Error ? e.message : String(e)}`,
    };
  }

  if (recordedChecks.length === 0) {
    return {
      ...base,
      status: 'inconclusive',
      exitCode: 2,
      git,
      checks: [],
      mismatches: 0,
      summary: '无法复验：回执没有记录任何检查命令',
      reason: '回执 checks 为空，没有可以重新执行的检查（存在失败检查之外的无法判定情形；不会把空检查当作通过）',
    };
  }

  const runOne =
    options.runCommand ??
    ((command: string, cwd: string, env: NodeJS.ProcessEnv, timeout: number) => runShellCommand(command, cwd, env, timeout));

  const comparisons: RerunCheckComparison[] = [];
  for (let i = 0; i < recordedChecks.length; i++) {
    const rec = recordedChecks[i];
    const command = typeof rec?.command === 'string' ? rec.command : '';
    const label = typeof rec?.label === 'string' && rec.label.trim() ? rec.label : command;
    const recordedStatus: ReceiptCheckStatus = rec?.status === 'passed' || rec?.status === 'failed' ? rec.status : 'error';
    let raw: RawReceiptCheck;
    try {
      raw = await runOne(command, workspace, { ...checkEnv }, timeoutMs);
    } catch (e) {
      raw = {
        exitCode: null,
        durationMs: 0,
        timedOut: false,
        output: `[starup verify] 复验执行异常：${e instanceof Error ? e.message : String(e)}`,
      };
    }
    const check = buildCheckFromRaw(command, label, raw);
    const recordedPassed = recordedStatus === 'passed';
    const rerunPassed = check.status === 'passed';
    comparisons.push({
      index: i,
      command,
      label,
      recordedStatus,
      recordedPassed,
      rerunStatus: check.status,
      rerunPassed,
      matched: recordedPassed === rerunPassed,
      check,
    });
  }

  const mismatches = comparisons.filter((c) => !c.matched).length;
  const definiteMismatches = comparisons.filter((c) => !c.matched && c.rerunStatus !== 'error');
  const errorItems = comparisons.filter((c) => c.rerunStatus === 'error');
  const failedItems = comparisons.filter((c) => c.rerunStatus === 'failed');

  let status: VerifyVerdict;
  if (definiteMismatches.length > 0) status = 'failed';
  else if (errorItems.length > 0) status = 'inconclusive';
  else if (failedItems.length > 0) status = 'failed';
  else if (!git.isRepo) status = 'inconclusive';
  else if (recordedGit.noRepo) status = 'inconclusive';
  else status = 'verified';

  const parts: string[] = [];
  let summary: string;
  if (status === 'failed') {
    if (definiteMismatches.length > 0) {
      summary = `复验不一致：${definiteMismatches.length}/${comparisons.length} 项检查与回执记录不同`;
      for (const c of definiteMismatches) {
        parts.push(
          `\`${c.label}\`：回执记录 ${c.recordedStatus}（passed=${c.recordedPassed}），复验结果 ${describeCheckResult(
            c.rerunStatus,
            c.check
          )}（passed=${c.rerunPassed}）`
        );
      }
    } else {
      summary = `复验未通过：${failedItems.length}/${comparisons.length} 项检查仍然失败（与回执记录一致）`;
      for (const c of failedItems) {
        parts.push(`\`${c.label}\`：复验失败${c.check.timedOut ? '（超时）' : `（退出码 ${c.check.exitCode ?? 'null'}）`}`);
      }
    }
  } else if (status === 'inconclusive') {
    if (errorItems.length > 0) {
      summary = `无法判定：${errorItems.length} 项检查未能正常执行`;
      for (const c of errorItems) {
        parts.push(`\`${c.label}\`：复验未能正常执行（回执记录 ${c.recordedStatus}）`);
      }
    } else if (!git.isRepo) {
      summary = '无法确认交付来源：当前工作区不是 Git 仓库';
      parts.push('复验要求当前工作区是 Git 仓库；非 Git 目录中的执行结果不能作为可复验的交付证据');
    } else {
      summary = '无法确认交付来源：回执记录为非 Git 工作区，但当前工作区是 Git 仓库';
      parts.push('回执记录 noRepo=true，而当前工作区是 Git 仓库，验证环境不一致');
    }
  } else {
    summary = `${comparisons.length} 项检查复验通过，与回执记录一致`;
  }

  // 来源差异提示（不改变逐项对比结论，但如实写入 reason）。
  if (git.isRepo) {
    if (git.commit && recordedGit.commit && git.commit !== recordedGit.commit) {
      parts.push(
        `当前 HEAD ${git.commit.slice(0, 12)} 与回执记录的提交 ${recordedGit.commit.slice(0, 12)} 不同（复验在当前工作区执行）`
      );
    } else if (!git.commit && recordedGit.commit) {
      parts.push('当前仓库尚无提交，与回执记录的 commit 不同');
    }
    if (recordedGit.dirty !== git.dirty) {
      parts.push(`当前工作树${git.dirty ? '有未提交/未跟踪改动（dirty）' : '干净（clean）'}，与回执记录（${recordedGit.dirty ? 'dirty' : 'clean'}）不同`);
    }
  }
  if (mismatches > 0 && status === 'inconclusive') {
    parts.push(`${mismatches} 项检查与回执记录的 passed 不一致，但复验未能正常执行，无法判定`);
  }

  return {
    ...base,
    status,
    exitCode: verifyExitCodeForStatus(status),
    git,
    checks: comparisons,
    mismatches,
    summary: summary.slice(0, 500),
    reason: parts.join('；').slice(0, 6_000),
  };
}
