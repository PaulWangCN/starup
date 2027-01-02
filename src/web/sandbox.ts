/**
 * 受控命令执行后端（安全底座）。
 *
 * 所有模型触发的 shell 命令（exec_command）与第三方 stdio MCP 子进程都从这里取环境：
 *  - 环境清洗：默认只保留运行必需的宿主变量，疑似敏感变量（KEY/TOKEN/SECRET/PASSWORD/...
 *    DATABASE_URL/REDIS_URL/连接串/*_DSN 等）一律剥离；设置 exec_env_passthrough（JSON 字符串数组）
 *    可额外透传宿主变量，但敏感变量即使写进 passthrough 也不会被透传。
 *  - 执行后端：设置 exec_backend = local（默认，受控本地执行）| docker | auto。
 *    docker 后端使用一次性容器（--rm --init --network none --memory 2g --cpus 2 --pids-limit 512，
 *    仅挂载任务工作目录到 /workspace）；显式 docker 而本机不可用时失败关闭（不静默降级）；
 *    auto 探测到 Docker 可用才用 docker，否则退回 local 并在 metadata 记录实际 backend。
 *  - 统一超时（默认 120s，1000..600000ms）、输出截断（默认 30000 字符）、中止与进程树清理。
 *
 * 本模块不依赖 store/app（避免循环引用）：设置通过结构化的 getSetting 读取，审计由调用方记录。
 */
import { spawn, ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

export type ExecBackendSetting = 'local' | 'docker' | 'auto';
export type EffectiveExecBackend = 'local' | 'docker';

export const EXEC_BACKEND_SETTING = 'exec_backend';
export const EXEC_DOCKER_IMAGE_SETTING = 'exec_docker_image';
export const EXEC_ENV_PASSTHROUGH_SETTING = 'exec_env_passthrough';
export const DEFAULT_EXEC_BACKEND: ExecBackendSetting = 'local';
export const DEFAULT_DOCKER_IMAGE = 'node:22-bookworm-slim';
export const DEFAULT_EXEC_TIMEOUT_MS = 120000;
export const MIN_EXEC_TIMEOUT_MS = 1000;
export const MAX_EXEC_TIMEOUT_MS = 600000;
export const DEFAULT_MAX_OUTPUT = 30000;
export const DOCKER_PROBE_TIMEOUT_MS = 1500;
export const DOCKER_PROBE_CACHE_TTL_MS = 60000;

// ------------------------------------------------------------------ 环境清洗

/**
 * 疑似敏感变量名：名称包含密钥/令牌/口令/凭据/Cookie/认证字样，或连接串/DSN。
 * 宁可多剥一层，也不把宿主密钥交给模型可执行的命令或第三方 MCP。
 */
const SENSITIVE_ENV_RE =
  /(KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|COOKIE|AUTH|DATABASE_URL|REDIS_URL|CONNECTION|CONNSTR|CONNECTION_STRING|DSN|CERTIFICATE|PRIVATE_KEY)/i;

/** 运行必需的宿主变量白名单（大小写不敏感；另允许 LC_* 前缀）。 */
const BASE_ALLOWED_ENV = new Set(
  [
    'PATH',
    'PATHEXT',
    'HOME',
    'USERPROFILE',
    'APPDATA',
    'LOCALAPPDATA',
    'TEMP',
    'TMP',
    'TMPDIR',
    'SystemRoot',
    'SystemDrive',
    'ComSpec',
    'windir',
    'OS',
    'NUMBER_OF_PROCESSORS',
    'PROCESSOR_ARCHITECTURE',
    'PROCESSOR_IDENTIFIER',
    'PROCESSOR_LEVEL',
    'PROCESSOR_REVISION',
    'SHELL',
    'TERM',
    'COLORTERM',
    'LANG',
    'CI',
    'NODE_ENV',
    'ProgramFiles',
    'ProgramFiles(x86)',
    'ProgramData',
    'ProgramW6432',
    'CommonProgramFiles',
    'CommonProgramFiles(x86)',
    'HOMEDRIVE',
    'HOMEPATH',
    'USERNAME',
    'COMPUTERNAME',
    'PWD',
    '_profile',
  ].map((n) => n.toUpperCase())
);

const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function isSensitiveEnvName(name: string): boolean {
  return SENSITIVE_ENV_RE.test(String(name || ''));
}

export function isBaseAllowedEnvName(name: string): boolean {
  const upper = String(name || '').toUpperCase();
  return BASE_ALLOWED_ENV.has(upper) || upper.startsWith('LC_');
}

export interface ParsedEnvPassthrough {
  /** 允许额外透传的变量名（已去重、已剔除敏感/非法名称）。 */
  names: string[];
  /** 因疑似敏感而被拒绝的变量名。 */
  rejected: string[];
  /** 格式非法（非数组、非字符串、非法变量名）的条目。 */
  invalid: string[];
}

/** 解析 exec_env_passthrough 设置（JSON 字符串数组或数组）。敏感变量永远不允许透传。 */
export function parseEnvPassthrough(raw: string | string[] | null | undefined): ParsedEnvPassthrough {
  const out: ParsedEnvPassthrough = { names: [], rejected: [], invalid: [] };
  if (raw === null || raw === undefined) return out;
  let value: unknown = raw;
  if (typeof raw === 'string') {
    const text = raw.trim();
    if (!text) return out;
    try {
      value = JSON.parse(text);
    } catch {
      out.invalid.push(text.slice(0, 80));
      return out;
    }
  }
  if (!Array.isArray(value)) {
    out.invalid.push(String(value).slice(0, 80));
    return out;
  }
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item !== 'string') {
      out.invalid.push(String(item).slice(0, 80));
      continue;
    }
    const name = item.trim();
    if (!ENV_NAME_RE.test(name)) {
      out.invalid.push(name.slice(0, 80));
      continue;
    }
    const upper = name.toUpperCase();
    if (isSensitiveEnvName(name)) {
      if (!out.rejected.includes(name)) out.rejected.push(name);
      continue;
    }
    if (seen.has(upper)) continue;
    seen.add(upper);
    out.names.push(name);
  }
  return out;
}

export interface SanitizedEnv {
  env: Record<string, string>;
  /** 保留的宿主变量名。 */
  kept: string[];
  /** 因疑似敏感被剥离的宿主变量名。 */
  strippedSensitive: string[];
  /** 非敏感但不在基础白名单、也未在 passthrough 中的宿主变量名。 */
  strippedOther: string[];
  /** 实际生效的额外透传变量名。 */
  passthrough: string[];
  /** passthrough 中因疑似敏感被拒绝的变量名。 */
  rejectedPassthrough: string[];
}

/**
 * 深拷贝上传入的宿主环境并做清洗。仅保留基础白名单变量 + passthrough 中显式列出的非敏感变量。
 * 返回的 env 与原 sourceEnv 不共享引用，调用方可安全地再叠加显式声明的变量。
 */
export function sanitizeHostEnv(
  sourceEnv: Record<string, string | undefined>,
  passthroughRaw?: string | string[] | null
): SanitizedEnv {
  const parsed = parseEnvPassthrough(passthroughRaw);
  const extraAllowed = new Set(parsed.names.map((n) => n.toUpperCase()));
  const env: Record<string, string> = {};
  const kept: string[] = [];
  const strippedSensitive: string[] = [];
  const strippedOther: string[] = [];
  const passthrough: string[] = [];
  for (const [name, value] of Object.entries(sourceEnv || {})) {
    if (value === undefined || value === null) continue;
    const upper = name.toUpperCase();
    if (isSensitiveEnvName(name)) {
      strippedSensitive.push(name);
      continue;
    }
    if (isBaseAllowedEnvName(name)) {
      env[name] = String(value);
      kept.push(name);
      continue;
    }
    if (extraAllowed.has(upper)) {
      env[name] = String(value);
      kept.push(name);
      passthrough.push(name);
      continue;
    }
    strippedOther.push(name);
  }
  return { env, kept, strippedSensitive, strippedOther, passthrough, rejectedPassthrough: parsed.rejected };
}

// ------------------------------------------------------------------ 执行策略设置

export interface ExecSettingReader {
  getSetting(key: string): string | null;
}

export interface ExecPolicy {
  backend: ExecBackendSetting;
  dockerImage: string;
  envPassthrough: string[];
}

export function isValidDockerImage(image: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._/:@-]{0,199}$/.test(String(image || ''));
}

export function normalizeExecBackend(raw: unknown): ExecBackendSetting {
  const v = String(raw ?? '').trim().toLowerCase();
  return v === 'docker' || v === 'auto' ? v : 'local';
}

export function loadExecPolicy(store: ExecSettingReader): ExecPolicy {
  const backend = normalizeExecBackend(store.getSetting(EXEC_BACKEND_SETTING));
  const rawImage = String(store.getSetting(EXEC_DOCKER_IMAGE_SETTING) || '').trim();
  const dockerImage = isValidDockerImage(rawImage) ? rawImage : DEFAULT_DOCKER_IMAGE;
  const envPassthrough = parseEnvPassthrough(store.getSetting(EXEC_ENV_PASSTHROUGH_SETTING)).names;
  return { backend, dockerImage, envPassthrough };
}

// ------------------------------------------------------------------ 进程树清理

export function killProcessTree(child: ChildProcess): void {
  const pid = child.pid;
  if (!pid) return;
  if (process.platform === 'win32') {
    try {
      const killer = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      killer.on('error', () => {
        try {
          child.kill();
        } catch {
          /* ignore */
        }
      });
    } catch {
      try {
        child.kill();
      } catch {
        /* ignore */
      }
    }
  } else {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      try {
        child.kill('SIGKILL');
      } catch {
        /* ignore */
      }
    }
  }
}

// ------------------------------------------------------------------ Docker 探测与命令组装

export interface DockerProbeResult {
  available: boolean;
  version?: string;
  error?: string;
}

export interface DockerProbeRawResult {
  code: number | null;
  stdout: string;
  stderr: string;
  error?: string;
  timedOut?: boolean;
}

export type DockerProbeRunner = (bin: string, args: string[], timeoutMs: number) => Promise<DockerProbeRawResult>;

const runnerIds = new WeakMap<DockerProbeRunner, number>();
let runnerSeq = 0;
function runnerCacheKey(runner?: DockerProbeRunner): string {
  if (!runner) return 'default';
  let id = runnerIds.get(runner);
  if (!id) {
    id = ++runnerSeq;
    runnerIds.set(runner, id);
  }
  return `runner#${id}`;
}

let dockerProbeCache: { key: string; at: number; value: DockerProbeResult } | null = null;
let dockerProbeInflight: { key: string; promise: Promise<DockerProbeResult> } | null = null;

function defaultDockerProbeRunner(bin: string, args: string[], timeoutMs: number): Promise<DockerProbeRawResult> {
  return new Promise((resolve) => {
    let child: ChildProcess;
    let done = false;
    let timedOut = false;
    let stdout = '';
    let stderr = '';
    const finish = (code: number | null, error?: string) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ code, stdout, stderr, error, timedOut });
    };
    try {
      child = spawn(bin, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e: any) {
      resolve({ code: null, stdout: '', stderr: '', error: e?.message || String(e) });
      return;
    }
    const timer = setTimeout(() => {
      if (done) return;
      timedOut = true;
      killProcessTree(child);
      finish(null, `Docker 探测超时（${timeoutMs}ms）`);
    }, Math.max(100, timeoutMs));
    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdout.length < 4096) stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length < 4096) stderr += chunk.toString('utf8');
    });
    child.on('error', (e: any) => finish(null, e?.message || String(e)));
    child.on('close', (code) => finish(code));
  });
}

export interface ProbeDockerOptions {
  /** docker 可执行文件；默认取 STARUP_DOCKER_BIN 或 'docker'。 */
  bin?: string;
  timeoutMs?: number;
  force?: boolean;
  cacheTtlMs?: number;
  /** 依赖注入（测试用）。 */
  runner?: DockerProbeRunner;
}

/**
 * 探测 Docker 可用性：`docker version --format {{.Server.Version}}`，短超时，结果缓存 60s，
 * 并发调用共享同一次探测，避免拖慢每次命令执行。
 */
export async function probeDocker(opts: ProbeDockerOptions = {}): Promise<DockerProbeResult> {
  const bin = opts.bin || process.env.STARUP_DOCKER_BIN || 'docker';
  const key = `${bin}|${opts.runner ? 'custom' : 'default'}|${runnerCacheKey(opts.runner)}`;
  const ttl = Math.max(0, opts.cacheTtlMs ?? DOCKER_PROBE_CACHE_TTL_MS);
  const now = Date.now();
  if (!opts.force && dockerProbeCache && dockerProbeCache.key === key && now - dockerProbeCache.at < ttl) {
    return dockerProbeCache.value;
  }
  if (!opts.force && dockerProbeInflight && dockerProbeInflight.key === key) {
    return dockerProbeInflight.promise;
  }
  const timeoutMs = Math.max(100, Math.min(opts.timeoutMs ?? DOCKER_PROBE_TIMEOUT_MS, 10000));
  const runner = opts.runner || defaultDockerProbeRunner;
  const promise = (async (): Promise<DockerProbeResult> => {
    let value: DockerProbeResult;
    try {
      const res = await runner(bin, ['version', '--format', '{{.Server.Version}}'], timeoutMs);
      const version = String(res.stdout || '').trim().split(/\r?\n/)[0].slice(0, 60);
      if (res.code === 0 && version) {
        value = { available: true, version };
      } else {
        const reason = res.timedOut
          ? `Docker 探测超时（${timeoutMs}ms）`
          : res.error || String(res.stderr || '').trim().slice(0, 300) || `docker version 退出码 ${res.code ?? 'null'}`;
        value = { available: false, error: reason };
      }
    } catch (e: any) {
      value = { available: false, error: e?.message || String(e) };
    }
    dockerProbeCache = { key, at: Date.now(), value };
    return value;
  })();
  dockerProbeInflight = { key, promise };
  try {
    return await promise;
  } finally {
    if (dockerProbeInflight && dockerProbeInflight.promise === promise) dockerProbeInflight = null;
  }
}

/** 把宿主工作目录转换为容器 bind mount 可接受的路径（Windows 反斜杠改为正斜杠）。 */
export function dockerMountPath(cwd: string): string {
  const abs = path.resolve(cwd);
  return process.platform === 'win32' ? abs.replace(/\\/g, '/') : abs;
}

/** 组装 docker run 参数（纯函数，便于测试）。stdin=true 时加 `-i`，用于需要从管道读取输入的调用方（如 Hooks）。 */
export function buildDockerArgs(opts: { cwd: string; image?: string; command: string; stdin?: boolean }): string[] {
  const image = opts.image && isValidDockerImage(opts.image) ? opts.image : DEFAULT_DOCKER_IMAGE;
  return [
    'run',
    '--rm',
    ...(opts.stdin ? ['-i'] : []),
    '--init',
    '--network',
    'none',
    '--memory',
    '2g',
    '--cpus',
    '2',
    '--pids-limit',
    '512',
    '-v',
    `${dockerMountPath(opts.cwd)}:/workspace`,
    '-w',
    '/workspace',
    image,
    'sh',
    '-lc',
    opts.command,
  ];
}

export interface ExecBackendStatus {
  backendSetting: ExecBackendSetting;
  effectiveBackend: EffectiveExecBackend;
  dockerAvailable: boolean;
  dockerImage: string;
  /** 显式 docker 但不可用：命令会失败关闭（不会降级）。 */
  failClosed: boolean;
  /** auto 模式下 Docker 不可用、实际回退到 local。 */
  fallbackActive: boolean;
  dockerVersion?: string;
  dockerError?: string;
}

/** 计算 /api/security/status 的 exec 视图（探测走缓存，短超时）。 */
export async function getExecBackendStatus(policy: ExecPolicy): Promise<ExecBackendStatus> {
  // 状态接口需要如实反映本机 Docker 是否可用（探测有缓存且带 1.5s 短超时）。
  const probe = await probeDocker();
  const effectiveBackend: EffectiveExecBackend =
    policy.backend === 'docker'
      ? 'docker'
      : policy.backend === 'auto' && probe.available
        ? 'docker'
        : 'local';
  return {
    backendSetting: policy.backend,
    effectiveBackend,
    dockerAvailable: probe.available,
    dockerImage: policy.dockerImage,
    failClosed: policy.backend === 'docker' && !probe.available,
    fallbackActive: policy.backend === 'auto' && !probe.available,
    dockerVersion: probe.version,
    dockerError: probe.available ? undefined : probe.error,
  };
}

// ------------------------------------------------------------------ Windows 空重定向归一

/**
 * Windows 本地 shell 是 cmd.exe，没有 PowerShell 的 `$null` 空设备：
 * `somecmd > $null` / `somecmd 2>$null` 会把 `$null` 当普通文件名，在当前目录静默生成名为 `$null` 的文件
 * （退出码仍为 0，调用方和模型都察觉不到）。本函数把重定向目标 `$null` 归一成 cmd 的空设备 `nul`，
 * 保留原操作符与数字 fd 前缀：`> $null` → `>nul`、`2>$null` → `2>nul`、`>> $null` → `>>nul`。
 *
 * 不误伤：`-eq $null` 等非重定向用法、fd 复制（`2>&1`、`>&2`）、双引号内的文本（cmd 不做重定向解析）。
 * 纯函数，便于单测。
 */
export function normalizeNullRedirects(command: string): string {
  if (!command || !/\$null/i.test(command)) return command;
  let out = '';
  // cmd.exe 只把双引号当引号（单引号是普通字符），这里只跟踪双引号状态。
  let inDoubleQuote = false;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (ch === '"') {
      inDoubleQuote = !inDoubleQuote;
      out += ch;
      continue;
    }
    if (!inDoubleQuote && ch === '>') {
      // 操作符可能是 `>` 或 `>>`；随后允许空白，再看目标是否是独立的 `$null` 变量
      let j = i + 1;
      if (command[j] === '>') j++;
      let k = j;
      while (k < command.length && (command[k] === ' ' || command[k] === '\t')) k++;
      const m = /^\$null(?![A-Za-z0-9_$.])/i.exec(command.slice(k));
      if (m) {
        out += command.slice(i, j) + 'nul';
        i = k + m[0].length - 1;
        continue;
      }
    }
    out += ch;
  }
  return out;
}

/**
 * 兜底清理：命令仍可能绕过归一（如二次解析的字符串）而在 cwd 生成名为 `$null` 的普通文件。
 * 只删「执行前不存在、执行后出现」的那个文件；执行前就存在的同名文件不动。尽力而为，失败不影响命令结果。
 */
function cleanupWinNullRedirectArtifact(artifactPath: string | undefined, existedBefore: boolean): void {
  if (!artifactPath || existedBefore) return;
  try {
    if (fs.existsSync(artifactPath) && fs.statSync(artifactPath).isFile()) fs.unlinkSync(artifactPath);
  } catch {
    /* ignore */
  }
}

// ------------------------------------------------------------------ 受控执行

export interface ExecAuditEvent {
  command: string;
  backend: string;
  exitCode: number | null;
  durationMs: number;
  timedOut: boolean;
}

export interface ControlledExecOptions {
  command: string;
  cwd: string;
  timeoutMs?: number;
  maxOutput?: number;
  signal?: AbortSignal;
  policy?: Partial<ExecPolicy>;
  /** 宿主环境来源（默认 process.env；测试可注入）。 */
  env?: Record<string, string | undefined>;
  /** 显式追加的环境变量（调用方自带，例如 Hooks 的 STARUP_HOOK_*）；在宿主环境清洗之后叠加。 */
  extraEnv?: Record<string, string>;
  /** 写入子进程 stdin 的内容（提供时以管道方式传入并关闭 stdin）。 */
  input?: string;
  /** 依赖注入：Docker 探测（测试用）。 */
  probeDocker?: () => Promise<DockerProbeResult>;
  dockerBin?: string;
}

export interface ControlledExecMetadata {
  /** 实际使用的执行后端；auto 回退时这里记录 local。 */
  backend: EffectiveExecBackend;
  backendSetting: ExecBackendSetting;
  exitCode: number | null;
  signal: string | null;
  durationMs: number;
  timedOut: boolean;
  aborted: boolean;
  truncated: boolean;
  dockerImage?: string;
  /** auto 回退到 local 的原因。 */
  fallbackReason?: string;
}

export interface ControlledExecResult {
  success: boolean;
  result?: string;
  error?: string;
  /** 单独的 stdout 文本（已去掉首尾空白），便于调用方解析结构化输出；result 仍保留原有的聚合语义。 */
  stdout?: string;
  /** 单独的 stderr 文本（已去掉首尾空白）。 */
  stderr?: string;
  metadata: ControlledExecMetadata;
}

export async function runControlledExec(opts: ControlledExecOptions): Promise<ControlledExecResult> {
  const startedAt = Date.now();
  const setting: ExecBackendSetting = normalizeExecBackend(opts.policy?.backend ?? DEFAULT_EXEC_BACKEND);
  const image =
    opts.policy?.dockerImage && isValidDockerImage(opts.policy.dockerImage) ? opts.policy.dockerImage : DEFAULT_DOCKER_IMAGE;
  const passthrough = opts.policy?.envPassthrough ?? [];
  const rawTimeout = opts.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS;
  const timeoutMs = Math.min(MAX_EXEC_TIMEOUT_MS, Math.max(MIN_EXEC_TIMEOUT_MS, Number.isFinite(rawTimeout) ? rawTimeout : DEFAULT_EXEC_TIMEOUT_MS));
  const maxOut = opts.maxOutput ?? DEFAULT_MAX_OUTPUT;
  const baseMeta = (): ControlledExecMetadata => ({
    backend: setting === 'docker' ? 'docker' : 'local',
    backendSetting: setting,
    exitCode: null,
    signal: null,
    durationMs: 0,
    timedOut: false,
    aborted: false,
    truncated: false,
    ...(setting === 'local' ? {} : { dockerImage: image }),
  });
  const failEarly = (error: string, patch: Partial<ControlledExecMetadata> = {}): ControlledExecResult => ({
    success: false,
    error,
    metadata: { ...baseMeta(), durationMs: Date.now() - startedAt, ...patch },
  });

  if (opts.signal?.aborted) {
    return failEarly('已停止生成', { aborted: true });
  }

  // 1) 决定实际后端
  let backend: EffectiveExecBackend;
  let fallbackReason: string | undefined;
  if (setting === 'local') {
    backend = 'local';
  } else {
    let probe: DockerProbeResult;
    try {
      probe = opts.probeDocker
        ? await opts.probeDocker()
        : await probeDocker({ bin: opts.dockerBin || process.env.STARUP_DOCKER_BIN || 'docker' });
      if (!probe || typeof probe.available !== 'boolean') probe = { available: false, error: 'Docker 探测未返回有效结果' };
    } catch (e: any) {
      probe = { available: false, error: e?.message || String(e) };
    }
    if (setting === 'docker') {
      if (!probe.available) {
        return failEarly(
          `已选择 Docker 执行后端（${EXEC_BACKEND_SETTING}=docker），但本机 Docker 不可用：${probe.error || '未知原因'}。命令未执行；请启动 Docker，或把设置 ${EXEC_BACKEND_SETTING} 改为 local / auto。`,
          { backend: 'docker', dockerImage: image }
        );
      }
      backend = 'docker';
    } else {
      // auto：探测到 Docker 才用，否则回退受控本地执行并记录实际 backend
      if (probe.available) {
        backend = 'docker';
      } else {
        backend = 'local';
        fallbackReason = `Docker 不可用，已回退到受控本地执行：${probe.error || '未知原因'}`;
      }
    }
  }
  const metaBase: ControlledExecMetadata = {
    ...baseMeta(),
    backend,
    ...(backend === 'docker' ? { dockerImage: image } : {}),
    ...(fallbackReason ? { fallbackReason } : {}),
  };

  // 2) 组装启动参数（宿主环境统一清洗；docker 容器本身不继承宿主环境）
  const sanitized = sanitizeHostEnv(opts.env ?? process.env, passthrough);
  // 显式追加的环境变量来自调用方自身逻辑（不是宿主环境），不受 passthrough 限制。
  const childEnv: Record<string, string> = { ...sanitized.env };
  if (opts.extraEnv) {
    for (const [name, value] of Object.entries(opts.extraEnv)) {
      if (value === undefined || value === null) continue;
      if (!ENV_NAME_RE.test(name)) continue;
      childEnv[name] = String(value);
    }
  }
  let file: string;
  let args: string[];
  let shell: boolean;
  let launchFailurePrefix: string;
  if (backend === 'docker') {
    file = opts.dockerBin || process.env.STARUP_DOCKER_BIN || 'docker';
    args = buildDockerArgs({ cwd: opts.cwd, image, command: opts.command, stdin: opts.input !== undefined });
    shell = false;
    launchFailurePrefix = '启动 Docker 失败';
  } else {
    // Windows 本地 shell 是 cmd.exe：把重定向目标 `$null` 归一成 `nul`，避免在 cwd 静默生成 `$null` 文件。
    // 审计由调用方用原始 command 记录，这里只改真正交给 shell 的文本；docker 后端（容器内是 sh）不改。
    file = process.platform === 'win32' ? normalizeNullRedirects(opts.command) : opts.command;
    args = [];
    shell = true;
    launchFailurePrefix = '启动命令失败';
  }
  // Windows 本地执行兜底清理用：执行前记录 cwd 下是否已有名为 `$null` 的文件。
  const winNullArtifact = backend === 'local' && process.platform === 'win32' ? path.join(opts.cwd, '$null') : undefined;
  const winNullExisted = winNullArtifact ? fs.existsSync(winNullArtifact) : false;

  return await new Promise<ControlledExecResult>((resolve) => {
    let child: ChildProcess;
    let settled = false;
    let timedOut = false;
    let aborted = false;
    let finishedByTimer: NodeJS.Timeout | undefined;
    const finish = (code: number | null, sig: NodeJS.Signals | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (finishedByTimer) clearTimeout(finishedByTimer);
      try {
        opts.signal?.removeEventListener('abort', onAbort);
      } catch {
        /* ignore */
      }
      // Windows 本地执行兜底：删除本次执行新产生的 `$null` 文件（执行前已存在的同名文件不动）。
      cleanupWinNullRedirectArtifact(winNullArtifact, winNullExisted);
      const metadata: ControlledExecMetadata = {
        ...metaBase,
        exitCode: code,
        signal: sig ?? null,
        durationMs: Date.now() - startedAt,
        timedOut,
        aborted,
        truncated: outTrunc || errTrunc,
      };
      const streams = { stdout: stdout.trim(), stderr: stderr.trim() };
      const appended = (text: string, truncated: boolean) => (truncated ? text + '\n…（输出过长，已截断）' : text);
      if (aborted) {
        resolve({ success: false, error: '已停止生成', result: stdout || undefined, ...streams, metadata });
        return;
      }
      if (timedOut) {
        resolve({
          success: false,
          error: `命令执行超时（${timeoutMs}ms），已终止${stderr ? `\n${appended(stderr.trim(), errTrunc)}` : ''}`,
          result: stdout ? appended(stdout, outTrunc) : undefined,
          ...streams,
          metadata,
        });
        return;
      }
      if (code === 0) {
        let result = stdout.trim() ? appended(stdout.replace(/\s+$/, ''), outTrunc) : '';
        if (stderr.trim()) result = `${result}${result ? '\n' : ''}[stderr]\n${appended(stderr.trim(), errTrunc)}`;
        if (!result) result = '(命令执行成功，无输出)';
        resolve({ success: true, result, ...streams, metadata });
        return;
      }
      const detail = [`命令执行失败（退出码 ${code ?? 'null'}${sig ? `，信号 ${sig}` : ''}）`];
      if (stderr.trim()) detail.push(appended(stderr.trim(), errTrunc));
      resolve({
        success: false,
        error: detail.join('\n'),
        result: stdout ? appended(stdout.trimEnd(), outTrunc) : undefined,
        ...streams,
        metadata,
      });
    };
    try {
      child = spawn(file, args, {
        cwd: opts.cwd,
        shell,
        windowsHide: true,
        env: childEnv,
        stdio: [opts.input !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
      });
    } catch (e: any) {
      resolve({
        success: false,
        error: `${launchFailurePrefix}：${e?.message || e}`,
        metadata: { ...metaBase, durationMs: Date.now() - startedAt },
      });
      return;
    }
    if (opts.input !== undefined) {
      // stdin 写入失败（子进程提前退出 / 不使用输入）不应让宿主进程抛未捕获异常。
      child.stdin?.on('error', () => {
        /* ignore EPIPE */
      });
      try {
        child.stdin?.end(opts.input, 'utf8');
      } catch {
        /* ignore */
      }
    }
    let stdout = '';
    let stderr = '';
    let outTrunc = false;
    let errTrunc = false;
    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdout.length >= maxOut) {
        outTrunc = true;
        return;
      }
      stdout += chunk.toString('utf8');
      if (stdout.length > maxOut) {
        stdout = stdout.slice(0, maxOut);
        outTrunc = true;
      }
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length >= maxOut) {
        errTrunc = true;
        return;
      }
      stderr += chunk.toString('utf8');
      if (stderr.length > maxOut) {
        stderr = stderr.slice(0, maxOut);
        errTrunc = true;
      }
    });
    child.on('error', (e: any) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (finishedByTimer) clearTimeout(finishedByTimer);
      try {
        opts.signal?.removeEventListener('abort', onAbort);
      } catch {
        /* ignore */
      }
      cleanupWinNullRedirectArtifact(winNullArtifact, winNullExisted);
      resolve({
        success: false,
        error: `${launchFailurePrefix}：${e?.message || e}`,
        stdout: stdout.trim(),
        stderr: stderr.trim(),
        metadata: { ...metaBase, durationMs: Date.now() - startedAt, aborted, timedOut },
      });
    });
    child.on('close', (code, sig) => finish(code, sig));
    const onAbort = () => {
      if (settled || aborted) return;
      aborted = true;
      killProcessTree(child);
      finishedByTimer = setTimeout(() => finish(null, 'SIGKILL'), 2000);
    };
    const timer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      killProcessTree(child);
      finishedByTimer = setTimeout(() => finish(null, 'SIGKILL'), 2000);
    }, timeoutMs);
    if (opts.signal) {
      if (opts.signal.aborted) onAbort();
      else opts.signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}
