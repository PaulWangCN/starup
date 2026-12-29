/**
 * 交付回执（Delivery Receipt）。
 *
 * 把「代理说做完了」变成「机器可核验、可复现的交付证据」：
 * - 收集 Git 事实（分支、HEAD、工作树状态、改动文件、diff stat）；
 * - 在干净的临时 worktree（HEAD）里运行验证命令（工作树干净时），否则在真实工作目录运行并如实标记 dirty；
 * - 逐项记录命令、退出码、耗时与输出尾部，给出 verified / failed / inconclusive 判定；
 * - 用规范化内容的 sha256 作为 payload_hash，供之后重算校验，发现篡改。
 *
 * 本模块独立于 sandbox.ts，使用受控 spawn（shell:true、windowsHide、清洗敏感环境变量）。
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createHash, randomUUID } from 'crypto';
import { spawn, spawnSync, execFile, type ChildProcess } from 'child_process';
import type { DeliveryReceipt, DeliveryReceiptStatus, ReceiptCheck, ReceiptCheckStatus } from './types';
import {
  isLinkedWorktreeDeps,
  linkWorktreeDeps,
  removeWorktreeMetadata,
  unlinkWorktreeDeps,
} from './worktreeDeps';

// 全量套件在并行负载下可能明显超过 5 分钟；单命令超时放宽到 10 分钟，避免把慢误判成失败而触发返工。
export const DEFAULT_RECEIPT_TIMEOUT_MS = 600_000;
export const MIN_RECEIPT_TIMEOUT_MS = 1_000;
export const MAX_RECEIPT_TIMEOUT_MS = 3_600_000;
/** 每项检查保存的输出尾部上限（字符）。 */
export const RECEIPT_OUTPUT_TAIL = 6_000;
const OUTPUT_BUFFER_LIMIT = 200_000;
const MAX_LISTED_FILES = 500;
const MAX_COMMANDS = 20;
const MAX_DIFF_STAT = 8_000;

// ------------------------------------------------------------------ 依赖与设置

export interface ReceiptCommandSpec {
  command: string;
  label: string;
}

export interface ReceiptRunContext {
  cwd: string;
  timeoutMs: number;
  env: Record<string, string>;
}

export interface RawReceiptCheck {
  exitCode: number | null;
  durationMs: number;
  timedOut: boolean;
  output: string;
}

export interface ReceiptStoreLike {
  dataDir?: string;
  getSetting?(key: string): string | null | undefined;
  setSetting?(key: string, value: string): void;
  createDeliveryReceipt?(receipt: DeliveryReceipt): void;
  getDeliveryReceipt?(id: string): DeliveryReceipt | null;
}

export interface ReceiptDeps {
  store?: ReceiptStoreLike;
  /** 覆盖 settings 读取（测试用）；未提供时读 store.getSetting。 */
  getSetting?: (key: string) => string | null | undefined;
  /** 覆盖 settings 写入（测试用）；未提供时写 store.setSetting。 */
  setSetting?: (key: string, value: string) => void;
  env?: NodeJS.ProcessEnv;
  /** 测试注入：替换命令执行器（默认使用受控 spawn）。 */
  runCommand?: (spec: ReceiptCommandSpec, ctx: ReceiptRunContext) => Promise<RawReceiptCheck>;
}

export interface GenerateReceiptOptions {
  taskId?: string | null;
  sessionId?: string | null;
  workspaceId?: string | null;
  cwd: string;
  /** 显式验证命令；提供时不再读 receipt_commands / 自动探测（空数组表示不运行任何检查）。 */
  commands?: unknown;
  /** true：要求仅在干净检出验证（工作树 dirty 时判 inconclusive）；false：直接在真实 cwd 验证；缺省：优先干净 worktree，dirty 时在真实 cwd 验证。 */
  clean?: boolean;
  /** 每项检查超时（毫秒）。 */
  timeoutMs?: number;
}

/** maybeGenerateTaskReceipt 的可选项：与 generateDeliveryReceipt 相同。 */
export type MaybeGenerateReceiptOptions = GenerateReceiptOptions;

interface ReceiptSettings {
  enabled: boolean;
  commands?: ReceiptCommandSpec[];
  timeoutMs?: number;
}

function resolveSetting(deps: ReceiptDeps, key: string): string | undefined {
  let value: unknown;
  try {
    if (deps.getSetting) value = deps.getSetting(key);
    else if (deps.store?.getSetting) value = deps.store.getSetting(key);
  } catch {
    return undefined;
  }
  if (value === null || value === undefined) return undefined;
  const text = String(value);
  return text === '' ? undefined : text;
}

export function isReceiptEnabled(deps: ReceiptDeps): boolean {
  const raw = resolveSetting(deps, 'receipt_enabled');
  if (raw === undefined) return true;
  return !/^(0|false|off|no|disabled)$/i.test(raw.trim());
}

function clampTimeout(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_RECEIPT_TIMEOUT_MS;
  return Math.min(MAX_RECEIPT_TIMEOUT_MS, Math.max(MIN_RECEIPT_TIMEOUT_MS, Math.round(value)));
}

function readReceiptSettings(deps: ReceiptDeps): ReceiptSettings {
  const enabled = isReceiptEnabled(deps);
  let commands: ReceiptCommandSpec[] | undefined;
  const rawCommands = resolveSetting(deps, 'receipt_commands');
  if (rawCommands !== undefined) {
    try {
      const parsed = JSON.parse(rawCommands);
      if (Array.isArray(parsed)) {
        commands = normalizeReceiptCommands(parsed, { strict: false });
      } else {
        console.warn('[receipt] 设置项 receipt_commands 必须是 JSON 数组，已忽略并回退到自动探测');
      }
    } catch {
      console.warn('[receipt] 设置项 receipt_commands 不是合法 JSON，已忽略并回退到自动探测');
    }
  }
  let timeoutMs: number | undefined;
  const rawTimeout = resolveSetting(deps, 'receipt_timeout_ms');
  if (rawTimeout !== undefined) {
    const n = Number(rawTimeout);
    if (Number.isFinite(n) && n > 0) timeoutMs = clampTimeout(n);
  }
  return { enabled, commands, timeoutMs };
}

/** 回执设置的对外视图：commands 为 null 表示未显式配置（自动探测 package.json 脚本）；[] 表示显式不运行任何检查。 */
export interface ReceiptSettingsView {
  enabled: boolean;
  commands: ReceiptCommandSpec[] | null;
  timeoutMs: number;
  autoDetected: boolean;
}

/** 读取当前回执设置（供 GET /api/receipts/settings 与保存后的回显）。 */
export function getReceiptSettingsView(deps: ReceiptDeps): ReceiptSettingsView {
  const enabled = isReceiptEnabled(deps);
  let commands: ReceiptCommandSpec[] | null = null;
  const rawCommands = resolveSetting(deps, 'receipt_commands');
  if (rawCommands !== undefined) {
    try {
      const parsed = JSON.parse(rawCommands);
      if (Array.isArray(parsed)) commands = normalizeReceiptCommands(parsed, { strict: false });
    } catch {
      /* 非法 JSON 视为未配置 */
    }
  }
  const rawTimeout = resolveSetting(deps, 'receipt_timeout_ms');
  const n = rawTimeout !== undefined ? Number(rawTimeout) : NaN;
  const timeoutMs = Number.isFinite(n) && n > 0 ? clampTimeout(n) : DEFAULT_RECEIPT_TIMEOUT_MS;
  return { enabled, commands, timeoutMs, autoDetected: commands === null };
}

/**
 * 保存回执设置：{ enabled?, commands?, timeoutMs? }。
 * commands 传 null 或 '' 清空（恢复自动探测）；传数组时逐项严格校验；timeoutMs 传 null 恢复默认。
 * 写入键：receipt_enabled / receipt_commands / receipt_timeout_ms。校验失败抛出中文 Error，由路由转成 400。
 */
export function saveReceiptSettings(deps: ReceiptDeps, input: { enabled?: unknown; commands?: unknown; timeoutMs?: unknown }): ReceiptSettingsView {
  const write = (key: string, value: string): void => {
    if (deps.setSetting) deps.setSetting(key, value);
    else if (deps.store?.setSetting) deps.store.setSetting(key, value);
    else throw new Error('回执设置存储不可用');
  };
  const body = input && typeof input === 'object' ? input : {};
  const writes: Array<[string, string]> = [];
  if (body.enabled !== undefined) {
    if (typeof body.enabled !== 'boolean') throw new Error('enabled 必须是布尔值');
    writes.push(['receipt_enabled', body.enabled ? '1' : '0']);
  }
  if (body.commands !== undefined) {
    if (body.commands === null || body.commands === '') {
      writes.push(['receipt_commands', '']);
    } else {
      const specs = normalizeReceiptCommands(body.commands, { strict: true });
      writes.push(['receipt_commands', JSON.stringify(specs.map((s) => ({ command: s.command, label: s.label })))]);
    }
  }
  if (body.timeoutMs !== undefined) {
    if (body.timeoutMs === null || body.timeoutMs === '') {
      writes.push(['receipt_timeout_ms', '']);
    } else {
      const n = Number(body.timeoutMs);
      if (!Number.isFinite(n) || n < MIN_RECEIPT_TIMEOUT_MS || n > MAX_RECEIPT_TIMEOUT_MS) {
        throw new Error(`timeoutMs 必须在 ${MIN_RECEIPT_TIMEOUT_MS} 到 ${MAX_RECEIPT_TIMEOUT_MS} 毫秒之间`);
      }
      writes.push(['receipt_timeout_ms', String(Math.round(n))]);
    }
  }
  // 先全部校验，再统一写入，避免半保存。
  for (const [key, value] of writes) write(key, value);
  return getReceiptSettingsView(deps);
}

/** 规范化命令列表（请求体 / 设置项）。strict（默认）下非法输入抛错；非 strict 下跳过非法项。 */
export function normalizeReceiptCommands(raw: unknown, opts: { strict?: boolean } = {}): ReceiptCommandSpec[] {
  const strict = opts.strict !== false;
  if (!Array.isArray(raw)) {
    if (strict) throw new Error('commands 必须是数组（每项为字符串或 { command, label? }）');
    return [];
  }
  if (strict && raw.length > MAX_COMMANDS) throw new Error(`commands 最多 ${MAX_COMMANDS} 项`);
  const out: ReceiptCommandSpec[] = [];
  for (let i = 0; i < raw.length; i++) {
    if (out.length >= MAX_COMMANDS) break;
    const item = raw[i];
    let command = '';
    let label = '';
    if (typeof item === 'string') {
      command = item.trim();
    } else if (item && typeof item === 'object' && typeof (item as { command?: unknown }).command === 'string') {
      command = (item as { command: string }).command.trim();
      const rawLabel = (item as { label?: unknown }).label;
      if (typeof rawLabel === 'string') label = rawLabel.trim().slice(0, 80);
    }
    if (!command) {
      if (strict) throw new Error(`commands 第 ${i + 1} 项缺少有效的 command 字符串`);
      continue;
    }
    command = command.slice(0, 2_000);
    if (!label) label = command.length > 120 ? `${command.slice(0, 117)}…` : command;
    out.push({ command, label });
  }
  return out;
}

// ------------------------------------------------------------------ 自动探测命令

function isLongRunningScript(value: string): boolean {
  const s = value.toLowerCase();
  if (/(^|[\s;&|])(--watch|-w)(?=$|[\s;&|])/.test(s)) return true;
  const tokens = s.split(/[\s;&|]+/).filter(Boolean);
  const longRunning = new Set([
    'watch',
    'serve',
    'dev',
    'start',
    'nodemon',
    'concurrently',
    'live-server',
    'http-server',
    'webpack-dev-server',
    'browser-sync',
    '--parallel',
    '-p',
  ]);
  return tokens.some((t) => longRunning.has(t));
}

/**
 * 自动探测可运行的验证命令：package.json scripts 中的 typecheck / type-check / build / test。
 * 排除 watch / serve / dev 等常驻脚本；jest 场景追加 --maxWorkers=50% 做有界并行，
 * 避免全量套件在单进程串行下超过回执超时。
 */
export function detectReceiptCommands(cwd: string): ReceiptCommandSpec[] {
  try {
    const pkgPath = path.join(cwd, 'package.json');
    if (!fs.existsSync(pkgPath)) return [];
    const stat = fs.statSync(pkgPath);
    if (!stat.isFile() || stat.size > 2 * 1024 * 1024) return [];
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    const scripts = pkg && typeof pkg.scripts === 'object' && pkg.scripts ? (pkg.scripts as Record<string, unknown>) : {};
    const out: ReceiptCommandSpec[] = [];
    for (const name of ['typecheck', 'type-check', 'build', 'test']) {
      const raw = scripts[name];
      if (typeof raw !== 'string' || !raw.trim()) continue;
      const value = raw.trim();
      if (isLongRunningScript(value)) continue;
      let command = `npm run ${name}`;
      if (name === 'test' && /^jest(\s|$)/.test(value)) command += ' -- --maxWorkers=50%';
      out.push({ command, label: `npm run ${name}` });
    }
    return out;
  } catch {
    return [];
  }
}

// ------------------------------------------------------------------ 环境与输出

/** 清洗敏感环境变量（*KEY* / *TOKEN* / *SECRET* / *PASSWORD* 等），保留 PATH / SystemRoot 等必需变量。 */
export function buildReceiptEnv(base: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  const sensitive = /(KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTHORIZATION)/i;
  for (const [k, v] of Object.entries(base)) {
    if (typeof v !== 'string') continue;
    if (sensitive.test(k)) continue;
    out[k] = v;
  }
  out.CI = 'true';
  out.NO_COLOR = '1';
  out.GIT_TERMINAL_PROMPT = '0';
  return out;
}

function appendTail(current: string, chunk: string, max: number): string {
  if (!chunk) return current;
  const next = current + chunk;
  return next.length > max ? next.slice(next.length - max) : next;
}

/** 输出尾部截断：保留末尾 max 个字符（默认 6000）。 */
export function tailReceiptOutput(raw: string, max: number = RECEIPT_OUTPUT_TAIL): string {
  const text = String(raw ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const limit = Math.max(64, Math.trunc(max) || RECEIPT_OUTPUT_TAIL);
  if (text.length <= limit) return text;
  const marker = '…（输出过长，仅保留末尾）\n';
  return marker + text.slice(text.length - (limit - marker.length));
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function textSnippet(value: string, max: number): string {
  const t = String(value ?? '').trim();
  return t.length > max ? `${t.slice(0, max)}…` : t;
}

// ------------------------------------------------------------------ Git 事实

interface GitFacts {
  isRepo: boolean;
  branch: string | null;
  commit: string | null;
  dirty: boolean;
  dirtyFiles: string[];
  changedFiles: string[];
  diffStat: string;
  reason: string;
}

function gitExec(args: string[], cwd: string, env: NodeJS.ProcessEnv, timeout = 15_000): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    try {
      execFile(
        'git',
        args,
        { cwd, windowsHide: true, timeout, maxBuffer: 16 * 1024 * 1024, encoding: 'utf8', env },
        (err, stdout, stderr) => {
          resolve({ ok: !err, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
        }
      );
    } catch (e) {
      resolve({ ok: false, stdout: '', stderr: e instanceof Error ? e.message : String(e) });
    }
  });
}

function emptyGitFacts(reason: string): GitFacts {
  return { isRepo: false, branch: null, commit: null, dirty: false, dirtyFiles: [], changedFiles: [], diffStat: '', reason };
}

function unquoteGitPath(value: string): string {
  let p = value.trim();
  if (p.length >= 2 && p.startsWith('"') && p.endsWith('"')) {
    p = p.slice(1, -1);
    try {
      p = JSON.parse(`"${p.replace(/\\"/g, '"').replace(/(?<!\\)"/g, '\\"')}"`);
    } catch {
      /* 保留去引号后的文本 */
    }
  }
  return p;
}

function statusPath(rest: string): string {
  let p = rest;
  const arrow = p.indexOf(' -> ');
  if (arrow >= 0) p = p.slice(arrow + 4);
  return unquoteGitPath(p).replace(/\\/g, '/');
}

async function collectGitFacts(cwd: string, env: NodeJS.ProcessEnv): Promise<GitFacts> {
  if (!fs.existsSync(cwd)) return emptyGitFacts('工作目录不存在或不可访问');
  let stat: fs.Stats;
  try {
    stat = fs.statSync(cwd);
  } catch {
    return emptyGitFacts('工作目录不存在或不可访问');
  }
  if (!stat.isDirectory()) return emptyGitFacts('工作目录不存在或不可访问');

  const inside = await gitExec(['rev-parse', '--is-inside-work-tree'], cwd, env);
  if (!inside.ok || inside.stdout.trim() !== 'true') {
    return emptyGitFacts(textSnippet(inside.stderr || '不是 Git 仓库', 300) || '不是 Git 仓库');
  }

  let branch: string | null = null;
  const sym = await gitExec(['symbolic-ref', '--short', '-q', 'HEAD'], cwd, env);
  if (sym.ok && sym.stdout.trim()) {
    branch = sym.stdout.trim();
  } else {
    const abbrev = await gitExec(['rev-parse', '--abbrev-ref', 'HEAD'], cwd, env);
    if (abbrev.ok && abbrev.stdout.trim() && abbrev.stdout.trim() !== 'HEAD') branch = abbrev.stdout.trim();
  }

  let commit: string | null = null;
  const head = await gitExec(['rev-parse', '--verify', 'HEAD'], cwd, env);
  if (head.ok && /^[0-9a-f]{7,64}$/i.test(head.stdout.trim())) commit = head.stdout.trim();

  const dirtyFiles: string[] = [];
  const untracked: string[] = [];
  const dirtySet = new Set<string>();
  const untrackedSet = new Set<string>();
  const status = await gitExec(['-c', 'core.quotepath=false', 'status', '--porcelain=v1'], cwd, env);
  if (status.ok) {
    for (const line of status.stdout.split(/\r?\n/)) {
      if (line.length < 4) continue;
      const code = line.slice(0, 2);
      const p = statusPath(line.slice(3));
      if (!p) continue;
      if (!dirtySet.has(p)) {
        dirtySet.add(p);
        if (dirtyFiles.length < MAX_LISTED_FILES) dirtyFiles.push(p);
      }
      if (code.includes('?')) {
        if (!untrackedSet.has(p)) {
          untrackedSet.add(p);
          if (untracked.length < MAX_LISTED_FILES) untracked.push(p);
        }
      }
    }
  }

  const changedFiles: string[] = [];
  const changedSet = new Set<string>();
  const addChanged = (p: string) => {
    if (!p || changedSet.has(p)) return;
    changedSet.add(p);
    if (changedFiles.length < MAX_LISTED_FILES) changedFiles.push(p);
  };
  const diffBaseArgs = ['-c', 'core.quotepath=false'];
  const changed = commit
    ? await gitExec([...diffBaseArgs, 'diff', '--name-only', 'HEAD'], cwd, env)
    : await gitExec([...diffBaseArgs, 'diff', '--cached', '--name-only'], cwd, env);
  if (changed.ok) {
    for (const line of changed.stdout.split(/\r?\n/)) {
      const p = unquoteGitPath(line).replace(/\\/g, '/');
      if (p) addChanged(p);
    }
  }
  for (const p of untracked) addChanged(p);

  let diffStat = '';
  const statRes = commit
    ? await gitExec([...diffBaseArgs, 'diff', '--stat', 'HEAD'], cwd, env)
    : await gitExec([...diffBaseArgs, 'diff', '--cached', '--stat'], cwd, env);
  if (statRes.ok && statRes.stdout.trim()) diffStat = textSnippet(statRes.stdout, MAX_DIFF_STAT);

  const dirty = dirtyFiles.length > 0;
  return { isRepo: true, branch, commit, dirty, dirtyFiles, changedFiles, diffStat, reason: '' };
}

// ------------------------------------------------------------------ 受控命令执行

function killChildTree(child: ChildProcess): void {
  try {
    if (process.platform === 'win32' && child.pid) {
      try {
        const r = spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
        if (!r.error && r.status === 0) return;
      } catch {
        /* fallthrough */
      }
    }
    child.kill('SIGKILL');
  } catch {
    try {
      child.kill('SIGKILL');
    } catch {
      /* ignore */
    }
  }
}

/** 受控执行单条 shell 命令；stdout/stderr 合并，仅保留尾部；超时杀死整个子进程树。 */
export function runShellCommand(
  command: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number
): Promise<RawReceiptCheck> {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    let settled = false;
    let timedOut = false;
    let output = '';
    let timer: NodeJS.Timeout | undefined;
    let safety: NodeJS.Timeout | undefined;

    const finish = (exitCode: number | null, extra?: string) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (safety) clearTimeout(safety);
      if (extra) output = appendTail(output, `${output && !output.endsWith('\n') ? '\n' : ''}${extra}`, OUTPUT_BUFFER_LIMIT);
      resolve({
        exitCode: timedOut ? null : exitCode,
        durationMs: Math.max(0, Date.now() - startedAt),
        timedOut,
        output: tailReceiptOutput(output),
      });
    };

    let child: ChildProcess;
    try {
      child = spawn(command, {
        cwd,
        shell: true,
        windowsHide: true,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (e) {
      finish(null, `无法启动命令：${e instanceof Error ? e.message : String(e)}`);
      return;
    }

    child.stdout?.on('data', (chunk: Buffer | string) => {
      if (settled) return;
      output = appendTail(output, String(chunk), OUTPUT_BUFFER_LIMIT);
    });
    child.stderr?.on('data', (chunk: Buffer | string) => {
      if (settled) return;
      output = appendTail(output, String(chunk), OUTPUT_BUFFER_LIMIT);
    });
    child.on('error', (err) => {
      finish(null, `命令执行失败：${err.message}`);
    });
    child.on('close', (code) => {
      finish(typeof code === 'number' ? code : null);
    });

    timer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      output = appendTail(output, `\n[receipt] 检查超过 ${timeoutMs}ms 未结束，已终止\n`, OUTPUT_BUFFER_LIMIT);
      killChildTree(child);
      // 极端情况下子进程树未释放管道：兜底结束，避免回执生成永久挂起。
      safety = setTimeout(() => finish(null), 1_500);
    }, timeoutMs);
  });
}

function buildCheck(spec: ReceiptCommandSpec, raw: RawReceiptCheck): ReceiptCheck {
  const output = tailReceiptOutput(String(raw?.output ?? ''), RECEIPT_OUTPUT_TAIL);
  const exitCode = typeof raw?.exitCode === 'number' && Number.isFinite(raw.exitCode) ? Math.trunc(raw.exitCode) : null;
  const timedOut = !!raw?.timedOut;
  const durationMs = Number.isFinite(Number(raw?.durationMs)) ? Math.max(0, Math.round(Number(raw.durationMs))) : 0;
  const status: ReceiptCheckStatus = timedOut ? 'failed' : exitCode === 0 ? 'passed' : exitCode === null ? 'error' : 'failed';
  return {
    command: spec.command,
    label: spec.label || spec.command,
    exitCode,
    durationMs,
    timedOut,
    output,
    outputSha256: sha256Hex(output),
    status,
  };
}

// ------------------------------------------------------------------ 临时 worktree

async function createCleanWorktree(
  repoCwd: string,
  commit: string,
  dir: string,
  env: NodeJS.ProcessEnv
): Promise<{ ok: boolean; error?: string }> {
  // 复用同名的残留目录时也必须先解除 node_modules 链接，避免 rmSync 递归进入主仓依赖。
  unlinkWorktreeDeps(dir);
  try {
    if (!isLinkedWorktreeDeps(dir)) fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
  const res = await gitExec(['worktree', 'add', '--detach', dir, commit], repoCwd, env, 60_000);
  if (res.ok) return { ok: true };
  return { ok: false, error: textSnippet(res.stderr || res.stdout || 'git worktree add 失败', 240) };
}

function linkNodeModules(repoCwd: string, worktreeDir: string, notes: string[]): boolean {
  if (!fs.existsSync(path.join(repoCwd, 'node_modules'))) return false;
  const ok = linkWorktreeDeps(worktreeDir, { repoCwd, requireIgnored: false });
  if (!ok && !fs.existsSync(path.join(worktreeDir, 'node_modules'))) {
    notes.push('临时工作树未能链接 node_modules，依赖缺失可能导致检查无法执行');
    return false;
  }
  return ok;
}

async function removeCleanWorktree(
  repoCwd: string,
  dir: string,
  _linkedNodeModules: boolean,
  env: NodeJS.ProcessEnv
): Promise<void> {
  // 先解除 junction/symlink 本身，绝不递归删除链接指向的真实 node_modules。
  // 解除失败时不调用 git worktree remove / rmSync：它们可能跟随链接清空主仓依赖。
  if (!unlinkWorktreeDeps(dir) || isLinkedWorktreeDeps(dir)) return;
  const res = await gitExec(['worktree', 'remove', '--force', dir], repoCwd, env, 30_000);
  if (!res.ok) {
    try {
      unlinkWorktreeDeps(dir);
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 2 });
    } catch {
      /* ignore */
    }
    // 只精确清理本临时 worktree 的元数据，不用全局 prune（并发场景可能误删其它任务刚建的元数据）。
    await removeWorktreeMetadata(repoCwd, dir).catch(() => false);
  }
  try {
    unlinkWorktreeDeps(dir);
    if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 2 });
  } catch {
    /* ignore */
  }
}

// ------------------------------------------------------------------ 生成回执

function noCommandsReason(source: 'explicit' | 'settings' | 'auto' | 'none'): string {
  if (source === 'explicit') return '未提供可运行的验证命令（commands 为空）';
  if (source === 'settings') return '设置项 receipt_commands 为空数组，没有可运行的验证命令';
  return '未发现可自动运行的验证命令：当前目录没有 package.json，或 scripts 中没有可执行的 typecheck / type-check / build / test 脚本（已排除 watch / serve / dev 等常驻脚本）；可在设置 receipt_commands 中显式指定验证命令';
}

export async function generateDeliveryReceipt(
  deps: ReceiptDeps,
  opts: GenerateReceiptOptions
): Promise<DeliveryReceipt> {
  if (!opts || typeof opts.cwd !== 'string' || !opts.cwd.trim()) throw new Error('缺少工作目录 cwd');
  const startedAt = Date.now();
  const createdAt = startedAt;
  const id = `rcpt_${randomUUID()}`;
  const cwd = path.resolve(opts.cwd);
  const baseEnv = deps.env ?? process.env;
  const checkEnv = buildReceiptEnv(baseEnv);
  const gitEnv: NodeJS.ProcessEnv = { ...baseEnv, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' };
  const settings = readReceiptSettings(deps);
  const timeoutMs = clampTimeout(opts.timeoutMs ?? settings.timeoutMs ?? DEFAULT_RECEIPT_TIMEOUT_MS);

  let specSource: 'explicit' | 'settings' | 'auto' | 'none' = 'none';
  let specs: ReceiptCommandSpec[] = [];
  if (opts.commands !== undefined) {
    specs = normalizeReceiptCommands(opts.commands, { strict: true });
    specSource = 'explicit';
  } else if (settings.commands !== undefined) {
    specs = settings.commands;
    specSource = 'settings';
  } else {
    specs = detectReceiptCommands(cwd);
    specSource = specs.length > 0 ? 'auto' : 'none';
  }

  const facts = await collectGitFacts(cwd, gitEnv);
  const isRepo = facts.isRepo;
  const dirty = isRepo && facts.dirty;
  const clean = isRepo && !facts.dirty;

  const notes: string[] = [];
  let mode: 'worktree' | 'cwd' = 'cwd';
  let worktreeDir: string | null = null;
  let linkedNodeModules = false;
  let blockedReason: string | null = null;
  let cwdUsable = true;
  try {
    cwdUsable = fs.existsSync(cwd) && fs.statSync(cwd).isDirectory();
  } catch {
    cwdUsable = false;
  }

  if (!cwdUsable) {
    blockedReason = '工作目录不存在或不可访问，无法收集交付证据';
  } else if (isRepo && dirty && opts.clean === true) {
    blockedReason = `工作树存在 ${facts.dirtyFiles.length} 个未提交/未跟踪改动，而请求了 clean=true（仅用 HEAD 的干净检出验证）；当前未提交改动无法由干净检出代表，请先提交改动，或不传 clean 在真实工作目录验证`;
  }

  if (!blockedReason && isRepo && clean && facts.commit && opts.clean !== false) {
    const dir = path.join(os.tmpdir(), `starup-receipt-${id}`);
    const created = await createCleanWorktree(cwd, facts.commit, dir, gitEnv);
    if (created.ok) {
      worktreeDir = dir;
      mode = 'worktree';
      linkedNodeModules = linkNodeModules(cwd, dir, notes);
    } else {
      notes.push(`无法创建临时工作树（${created.error || '未知原因'}），改为在干净的真实工作目录中验证`);
    }
  }

  const checks: ReceiptCheck[] = [];
  let interruptedReason: string | null = null;
  const runCwd = worktreeDir ?? cwd;
  if (!blockedReason && specs.length > 0) {
    try {
      for (const spec of specs) {
        const raw = deps.runCommand
          ? await deps.runCommand(spec, { cwd: runCwd, timeoutMs, env: { ...checkEnv } })
          : await runShellCommand(spec.command, runCwd, checkEnv, timeoutMs);
        checks.push(buildCheck(spec, raw));
      }
    } catch (e) {
      interruptedReason = `验证执行意外中断：${e instanceof Error ? e.message : String(e)}`;
    }
  }
  if (worktreeDir) {
    try {
      await removeCleanWorktree(cwd, worktreeDir, linkedNodeModules, gitEnv);
    } catch (e) {
      notes.push(`清理临时工作树失败：${e instanceof Error ? e.message : String(e)}`);
    }
  }

  const failedChecks = checks.filter((c) => c.status === 'failed');
  const errorChecks = checks.filter((c) => c.status === 'error');
  let status: DeliveryReceiptStatus;
  if (failedChecks.length > 0) status = 'failed';
  else if (blockedReason || interruptedReason) status = 'inconclusive';
  else if (specs.length === 0 || checks.length === 0) status = 'inconclusive';
  else if (errorChecks.length > 0 || checks.length < specs.length) status = 'inconclusive';
  else status = 'verified';

  const dirtyNote = dirty
    ? `工作树存在 ${facts.dirtyFiles.length} 个未提交/未跟踪改动，检查在真实工作目录执行（已纳入当前未提交改动，但并不等同于 HEAD 干净检出通过）`
    : '';
  const detail: string[] = [];
  if (blockedReason) detail.push(blockedReason);
  if (interruptedReason) detail.push(interruptedReason);
  if (!blockedReason && specs.length === 0) detail.push(noCommandsReason(specSource));
  if (failedChecks.length > 0) {
    detail.push(
      `失败检查：${failedChecks
        .map((c) => `\`${c.label || c.command}\`${c.timedOut ? '（超时）' : c.exitCode !== null ? `（退出码 ${c.exitCode}）` : ''}`)
        .join('、')}`
    );
  }
  if (errorChecks.length > 0) {
    detail.push(`无法执行的检查：${errorChecks.map((c) => c.label || c.command).join('、')}（命令未能正常启动或未产生退出码）`);
  }
  if (dirtyNote) detail.push(dirtyNote);
  if (notes.length > 0) detail.push(...notes);
  const reason = detail.join('；');

  const summary =
    status === 'verified'
      ? `${checks.length} 项检查全部通过${
          mode === 'worktree'
            ? '（在干净的 HEAD 临时工作树中验证）'
            : dirty
              ? '（在真实工作目录验证，含未提交改动）'
              : '（在真实工作目录验证）'
        }`
      : status === 'failed'
        ? `${failedChecks.length}/${checks.length} 项检查失败：${failedChecks.map((c) => c.label || c.command).join('、')}`
        : `无法判定：${detail[0] || '没有可运行的验证检查'}`;

  const payload: Omit<DeliveryReceipt, 'payloadHash'> = {
    id,
    taskId: opts.taskId ?? null,
    sessionId: opts.sessionId ?? null,
    workspaceId: opts.workspaceId ?? null,
    createdAt,
    status,
    clean,
    commit: facts.commit,
    branch: facts.branch,
    dirty,
    dirtyFiles: facts.dirtyFiles,
    changedFiles: facts.changedFiles,
    diffStat: facts.diffStat,
    mode,
    noRepo: !isRepo,
    checks,
    summary: summary.slice(0, 500),
    reason: reason.slice(0, 6_000),
    cwd,
    durationMs: Math.max(0, Date.now() - startedAt),
  };
  const receipt: DeliveryReceipt = { ...payload, payloadHash: computeReceiptPayloadHash(payload) };
  if (deps.store?.createDeliveryReceipt) deps.store.createDeliveryReceipt(receipt);
  return receipt;
}

/**
 * 编排器入口：根据设置 receipt_enabled（默认 true）生成回执；任何异常只告警，不拖垮验收流程。
 */
export async function maybeGenerateTaskReceipt(
  deps: ReceiptDeps,
  opts: MaybeGenerateReceiptOptions
): Promise<DeliveryReceipt | null> {
  try {
    if (!isReceiptEnabled(deps)) return null;
    return await generateDeliveryReceipt(deps, opts);
  } catch (e) {
    console.warn(
      `[receipt] 任务 ${opts?.taskId ?? '(unknown)'} 自动生成交付回执失败（不阻断验收）：${e instanceof Error ? e.message : String(e)}`
    );
    return null;
  }
}

// ------------------------------------------------------------------ 完整性校验

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v)).join(',')}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(',')}}`;
}

/** 参与 payload_hash 的核心内容（除 payloadHash 外的全部持久化事实）。 */
export function receiptPayloadCore(
  receipt: DeliveryReceipt | Omit<DeliveryReceipt, 'payloadHash'>
): Record<string, unknown> {
  return {
    id: receipt.id,
    taskId: receipt.taskId ?? null,
    sessionId: receipt.sessionId ?? null,
    workspaceId: receipt.workspaceId ?? null,
    createdAt: receipt.createdAt,
    status: receipt.status,
    clean: !!receipt.clean,
    commit: receipt.commit ?? null,
    branch: receipt.branch ?? null,
    dirty: !!receipt.dirty,
    dirtyFiles: receipt.dirtyFiles ?? [],
    changedFiles: receipt.changedFiles ?? [],
    diffStat: receipt.diffStat ?? '',
    mode: receipt.mode === 'worktree' ? 'worktree' : 'cwd',
    noRepo: !!receipt.noRepo,
    checks: (receipt.checks ?? []).map((c) => ({
      command: c.command,
      label: c.label,
      exitCode: c.exitCode ?? null,
      durationMs: c.durationMs,
      timedOut: !!c.timedOut,
      output: c.output ?? '',
      outputSha256: c.outputSha256 ?? '',
      status: c.status,
    })),
    summary: receipt.summary ?? '',
    reason: receipt.reason ?? '',
    cwd: receipt.cwd ?? '',
    durationMs: receipt.durationMs,
  };
}

export function computeReceiptPayloadHash(receipt: DeliveryReceipt | Omit<DeliveryReceipt, 'payloadHash'>): string {
  return createHash('sha256').update(canonicalJson(receiptPayloadCore(receipt)), 'utf8').digest('hex');
}

/** 重算 payload_hash 并与回执中保存的值比对。expected = 重算值，actual = 已保存值。 */
export function verifyDeliveryReceipt(
  receipt: DeliveryReceipt | null | undefined
): { valid: boolean; expected: string; actual: string } {
  const actual = receipt && typeof receipt.payloadHash === 'string' ? receipt.payloadHash : '';
  if (!receipt || typeof receipt !== 'object') return { valid: false, expected: '', actual };
  let expected = '';
  try {
    expected = computeReceiptPayloadHash(receipt);
  } catch {
    expected = '';
  }
  return { valid: !!expected && expected === actual, expected, actual };
}

// ------------------------------------------------------------------ 导出

export function receiptToJson(receipt: DeliveryReceipt): string {
  return `${JSON.stringify(receipt, null, 2)}\n`;
}

function xmlEscape(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '');
}

/** 导出为 JUnit XML，便于 CI / 测试平台直接消费交付证据。 */
export function receiptToJunit(receipt: DeliveryReceipt): string {
  const checks = receipt.checks ?? [];
  const failures = checks.filter((c) => c.status === 'failed').length;
  const errors = checks.filter((c) => c.status === 'error').length;
  const totalChecks = checks.length || 1;
  const skipped = checks.length === 0 ? 1 : 0;
  const totalTime = (checks.reduce((n, c) => n + (Number(c.durationMs) || 0), 0) / 1000).toFixed(3);
  const stamp = new Date(Number(receipt.createdAt) || Date.now()).toISOString();
  const lines: string[] = [];
  lines.push('<?xml version="1.0" encoding="UTF-8"?>');
  lines.push(
    `<testsuites name="StarUp Delivery Receipt" tests="${totalChecks}" failures="${failures}" errors="${errors}" skipped="${skipped}" time="${totalTime}">`
  );
  lines.push(
    `  <testsuite name="${xmlEscape(`交付回执 ${receipt.taskId ?? receipt.id}`)}" tests="${totalChecks}" failures="${failures}" errors="${errors}" skipped="${skipped}" time="${totalTime}" timestamp="${xmlEscape(stamp)}">`
  );
  const props: Array<[string, string]> = [
    ['receiptId', receipt.id],
    ['taskId', receipt.taskId ?? ''],
    ['status', receipt.status],
    ['commit', receipt.commit ?? ''],
    ['branch', receipt.branch ?? ''],
    ['dirty', String(!!receipt.dirty)],
    ['clean', String(!!receipt.clean)],
    ['mode', receipt.mode],
    ['noRepo', String(!!receipt.noRepo)],
    ['payloadHash', receipt.payloadHash],
    ['summary', receipt.summary],
    ['reason', receipt.reason],
  ];
  lines.push('    <properties>');
  for (const [k, v] of props) lines.push(`      <property name="${xmlEscape(k)}" value="${xmlEscape(v)}"/>`);
  lines.push('    </properties>');
  if (checks.length === 0) {
    lines.push('    <testcase name="交付回执判定" classname="starup.receipt" time="0">');
    lines.push(`      <skipped message="${xmlEscape(receipt.reason || receipt.summary || '没有可运行的检查')}"/>`);
    lines.push('    </testcase>');
  } else {
    checks.forEach((c, i) => {
      const name = `${i + 1}. ${c.label || c.command}`;
      const time = ((Number(c.durationMs) || 0) / 1000).toFixed(3);
      lines.push(`    <testcase name="${xmlEscape(name)}" classname="${xmlEscape(c.command)}" time="${time}">`);
      if (c.status === 'failed') {
        const msg = c.timedOut ? '检查超时' : `退出码 ${c.exitCode ?? 'null'}`;
        lines.push(
          `      <failure message="${xmlEscape(msg)}" type="${xmlEscape(c.timedOut ? 'Timeout' : 'CommandFailed')}">${xmlEscape(c.output || '')}</failure>`
        );
      } else if (c.status === 'error') {
        lines.push(`      <error message="检查无法执行" type="ExecutionError">${xmlEscape(c.output || '')}</error>`);
      }
      lines.push('    </testcase>');
    });
  }
  lines.push('  </testsuite>');
  lines.push('</testsuites>');
  return `${lines.join('\n')}\n`;
}
