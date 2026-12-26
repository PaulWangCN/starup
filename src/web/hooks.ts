/**
 * Hooks v1：工作区级生命周期钩子。
 *
 * 设计约束（安全姿态）：
 * - 清单只来自工作区根目录 `.starup/hooks.json`；清单只能声明「有什么钩子」，永远不能声明「已信任」。
 * - 只有用户通过 UI/API 显式启用、且当前清单的 sha256 指纹与启用时一致时才执行；清单改动后自动失效。
 * - 所有命令都在 workspace cwd 下经 `sandbox.runControlledExec` 以本地受控后端执行（环境清洗、超时、
 *   进程树清理、输出截断）；不经过工具分派，因此不存在钩子递归触发钩子的问题。
 * - pre_tool_use 只支持阻止/放行与附加上下文，不能修改工具参数，也不能扩大工具权限。
 * - 清单非法 / 未启用 / 指纹变化时静默不执行（不写 skipped 噪声审计，避免每个工具调用都落库）；
 *   审计只记录真实执行与运行期主动跳过的决定（如 session_end 预算耗尽）。
 */
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { WebStore } from './store';
import { runControlledExec } from './sandbox';
import type {
  HookAuditRecord,
  HookAuditStatus,
  HookAuditSummary,
  HookDefinition,
  HookDiagnostic,
  HookEvent,
  HookTrustInfo,
  HookTrustState,
  HooksManifestView,
  HooksView,
} from './types';

/** 清单相对工作区根目录的路径（写入 UI 与文档）。 */
export const HOOK_MANIFEST_RELATIVE_PATH = '.starup/hooks.json';
export const HOOK_EVENTS: readonly HookEvent[] = ['pre_tool_use', 'post_tool_use', 'session_start', 'session_end'];
export const HOOK_TOOL_EVENTS: readonly HookEvent[] = ['pre_tool_use', 'post_tool_use'];
export const HOOK_MIN_TIMEOUT_MS = 1000;
export const HOOK_MAX_TIMEOUT_MS = 60000;
export const HOOK_DEFAULT_TIMEOUT_MS = 15000;
export const HOOK_MAX_HOOKS = 64;
export const HOOK_MAX_MANIFEST_BYTES = 256 * 1024;
export const HOOK_MAX_COMMAND_LENGTH = 4000;
export const HOOK_MAX_MATCHER_LENGTH = 200;
export const HOOK_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
/** 单条 hook 注入给模型的文本上限（additionalContext / session_start / post stdout）。 */
export const HOOK_OUTPUT_LIMIT = 4000;
/** post_tool_use 多个 hook 合计追加到工具结果的文本上限。 */
export const HOOK_POST_TOTAL_LIMIT = 8000;
/** session_start 动态提示块合计上限。 */
export const HOOK_SESSION_CONTEXT_TOTAL_LIMIT = 12000;
/** session_end 全部 hook 的执行预算（尽力执行，不拖住 run 收尾）。 */
export const HOOK_SESSION_END_BUDGET_MS = 15000;
export const HOOK_EXCERPT_LIMIT = 600;

// ---------------------------------------------------------------------------- 工具函数

export function sha256Hex(input: string | Buffer): string {
  return crypto.createHash('sha256').update(input).digest('hex');
}

export function hookManifestPath(workspacePath: string): string {
  return path.join(path.resolve(workspacePath), '.starup', 'hooks.json');
}

export function hookDisplayName(hook: { id: string; name?: string }): string {
  const name = (hook.name || '').trim();
  return name && name !== hook.id ? name : hook.id;
}

function clip(text: string, max: number): string {
  if (max <= 0) return '';
  if (text.length <= max) return text;
  if (max <= 1) return text.slice(0, max);
  return `${text.slice(0, max - 1)}…`;
}

function oneLine(text: string, max: number): string {
  return clip(String(text || '').replace(/\s+/g, ' ').trim(), max);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeTimeout(value: unknown): number {
  const n = Number.isFinite(Number(value)) ? Math.round(Number(value)) : HOOK_DEFAULT_TIMEOUT_MS;
  return Math.min(HOOK_MAX_TIMEOUT_MS, Math.max(HOOK_MIN_TIMEOUT_MS, n));
}

// ---------------------------------------------------------------------------- 清单校验

export interface ManifestValidationResult {
  valid: boolean;
  hooks: HookDefinition[];
  diagnostics: HookDiagnostic[];
}

/**
 * 严格校验清单原始对象。任何 error 级诊断都会使整份清单失效（hooks 返回空数组），
 * 校验失败时不会执行其中任何一条（不做「跳过坏的、执行好的」）。
 */
export function validateHookManifest(raw: unknown): ManifestValidationResult {
  const diagnostics: HookDiagnostic[] = [];
  const err = (pathStr: string, message: string, hookId?: string | null) => {
    diagnostics.push({ path: pathStr, message, hookId: hookId ?? null, severity: 'error' });
  };
  const warn = (pathStr: string, message: string, hookId?: string | null) => {
    diagnostics.push({ path: pathStr, message, hookId: hookId ?? null, severity: 'warning' });
  };

  if (!isPlainObject(raw)) {
    err('', '清单根节点必须是 JSON 对象（形如 { "version": 1, "hooks": [ ... ] }）。');
    return { valid: false, hooks: [], diagnostics };
  }

  // 顶层未知字段：忽略，但若出现 trusted / enabled 之类字段要明确告诉用户清单不能自我授权。
  for (const key of Object.keys(raw)) {
    if (key === 'version' || key === 'hooks' || key === '$schema') continue;
    if (/trust|enable|approv|授权|信任/i.test(key)) {
      warn(key, `忽略未知字段 "${key}"：清单不能自行声明信任，只有你在 StarUp 界面显式启用后钩子才会执行。`);
    } else {
      warn(key, `忽略未知字段 "${key}"。`);
    }
  }

  if (raw.version === undefined) {
    err('version', '缺少 version 字段（当前仅支持 version: 1）。');
  } else if (raw.version !== 1) {
    err('version', `不支持的清单版本 ${JSON.stringify(raw.version)}（当前仅支持 version: 1）。`);
  }

  const hooks: HookDefinition[] = [];
  const seenIds = new Map<string, number>();

  if (!Array.isArray(raw.hooks)) {
    err('hooks', raw.hooks === undefined ? '缺少 hooks 数组。' : 'hooks 必须是数组。');
    return { valid: false, hooks: [], diagnostics };
  }
  if (raw.hooks.length > HOOK_MAX_HOOKS) {
    err('hooks', `Hook 数量（${raw.hooks.length}）超过上限 ${HOOK_MAX_HOOKS}，请拆分或精简清单。`);
  }
  if (raw.hooks.length === 0) {
    warn('hooks', '清单中没有任何 Hook。');
  }

  raw.hooks.forEach((entry, index) => {
    const at = `hooks[${index}]`;
    if (!isPlainObject(entry)) {
      err(at, 'Hook 定义必须是对象。');
      return;
    }
    const rawId = entry.id;
    const idValid = typeof rawId === 'string' && HOOK_ID_RE.test(rawId);
    const hookId = typeof rawId === 'string' && rawId.trim() ? rawId.trim().slice(0, 64) : null;
    let hookOk = true;

    if (rawId === undefined) {
      err(`${at}.id`, '缺少 id（1–64 位字母、数字、下划线或连字符）。', hookId);
      hookOk = false;
    } else if (!idValid) {
      err(`${at}.id`, `id ${JSON.stringify(rawId)} 非法：必须匹配 [a-zA-Z0-9_-]{1,64}。`, hookId);
      hookOk = false;
    } else if (seenIds.has(rawId)) {
      err(`${at}.id`, `id "${rawId}" 重复（已在 hooks[${seenIds.get(rawId)}] 使用）；每个 Hook 的 id 必须唯一。`, rawId);
      hookOk = false;
    } else {
      seenIds.set(rawId, index);
    }

    // name
    let name = typeof rawId === 'string' ? rawId : '';
    if (entry.name !== undefined) {
      if (typeof entry.name !== 'string') {
        err(`${at}.name`, 'name 必须是字符串。', hookId);
        hookOk = false;
      } else {
        const trimmed = entry.name.trim();
        if (trimmed.length > 120) {
          err(`${at}.name`, `name 最长 120 个字符（当前 ${trimmed.length}）。`, hookId);
          hookOk = false;
        } else if (trimmed) {
          name = trimmed;
        }
      }
    }

    // events
    const events: HookEvent[] = [];
    if (entry.events === undefined) {
      err(`${at}.events`, `缺少 events 数组；可选值：${HOOK_EVENTS.join(' / ')}。`, hookId);
      hookOk = false;
    } else if (!Array.isArray(entry.events) || entry.events.length === 0) {
      err(`${at}.events`, `events 必须是非空数组；可选值：${HOOK_EVENTS.join(' / ')}。`, hookId);
      hookOk = false;
    } else {
      for (const ev of entry.events) {
        if (typeof ev !== 'string' || !(HOOK_EVENTS as readonly string[]).includes(ev)) {
          err(`${at}.events`, `未知事件 ${JSON.stringify(ev)}；可选值：${HOOK_EVENTS.join(' / ')}。`, hookId);
          hookOk = false;
          continue;
        }
        const typed = ev as HookEvent;
        if (!events.includes(typed)) events.push(typed);
      }
    }
    const hasToolEvent = events.some((ev) => HOOK_TOOL_EVENTS.includes(ev));

    // matcher：仅工具事件生效
    let matcher: string | null = null;
    if (entry.matcher !== undefined && entry.matcher !== null) {
      if (typeof entry.matcher !== 'string') {
        err(`${at}.matcher`, 'matcher 必须是字符串（工具名正则或含 * / ? 的通配符）。', hookId);
        hookOk = false;
      } else {
        const m = entry.matcher.trim();
        if (m.length > HOOK_MAX_MATCHER_LENGTH) {
          err(`${at}.matcher`, `matcher 最长 ${HOOK_MAX_MATCHER_LENGTH} 个字符。`, hookId);
          hookOk = false;
        } else if (m) {
          const matcherError = checkMatcher(m);
          if (matcherError) {
            err(`${at}.matcher`, matcherError, hookId);
            hookOk = false;
          } else if (hasToolEvent) {
            matcher = m;
          } else {
            warn(`${at}.matcher`, 'matcher 仅对工具事件（pre_tool_use / post_tool_use）生效，会话事件会忽略它。', hookId);
          }
        }
      }
    }

    // command
    let command = '';
    if (entry.command === undefined) {
      err(`${at}.command`, '缺少 command（要在 workspace 根目录执行的命令）。', hookId);
      hookOk = false;
    } else if (typeof entry.command !== 'string') {
      err(`${at}.command`, 'command 必须是字符串。', hookId);
      hookOk = false;
    } else {
      command = entry.command.trim();
      if (!command) {
        err(`${at}.command`, 'command 不能为空。', hookId);
        hookOk = false;
      } else if (command.length > HOOK_MAX_COMMAND_LENGTH) {
        err(`${at}.command`, `command 最长 ${HOOK_MAX_COMMAND_LENGTH} 个字符（当前 ${command.length}）。`, hookId);
        hookOk = false;
      } else if (command.includes('\0')) {
        err(`${at}.command`, 'command 不能包含空字符。', hookId);
        hookOk = false;
      }
    }

    // timeoutMs：数字则钳制到 1000–60000 并提示；非数字报错
    let timeoutMs = HOOK_DEFAULT_TIMEOUT_MS;
    if (entry.timeoutMs !== undefined) {
      if (typeof entry.timeoutMs !== 'number' || !Number.isFinite(entry.timeoutMs)) {
        err(`${at}.timeoutMs`, `timeoutMs 必须是数字（允许范围 ${HOOK_MIN_TIMEOUT_MS}–${HOOK_MAX_TIMEOUT_MS} 毫秒）。`, hookId);
        hookOk = false;
      } else {
        timeoutMs = normalizeTimeout(entry.timeoutMs);
        if (timeoutMs !== Math.round(entry.timeoutMs)) {
          warn(
            `${at}.timeoutMs`,
            `timeoutMs=${Math.round(entry.timeoutMs)} 超出允许范围，已钳制为 ${timeoutMs}（${HOOK_MIN_TIMEOUT_MS}–${HOOK_MAX_TIMEOUT_MS} 毫秒）。`,
            hookId
          );
        }
      }
    }

    // description
    let description = '';
    if (entry.description !== undefined) {
      if (typeof entry.description !== 'string') {
        err(`${at}.description`, 'description 必须是字符串。', hookId);
        hookOk = false;
      } else {
        description = entry.description.trim().slice(0, 500);
      }
    }

    // 未知字段
    const known = new Set(['id', 'name', 'events', 'matcher', 'command', 'timeoutMs', 'description']);
    for (const key of Object.keys(entry)) {
      if (!known.has(key)) warn(`${at}.${key}`, `忽略未知字段 "${key}"。`, hookId);
    }

    if (hookOk && events.length > 0) {
      hooks.push({ id: (rawId as string).trim(), name: name || (rawId as string).trim(), events, matcher, command, timeoutMs, description });
    }
  });

  const hasError = diagnostics.some((d) => d.severity === 'error');
  return { valid: !hasError, hooks: hasError ? [] : hooks, diagnostics };
}

/**
 * matcher 是否按“通配符整串匹配”解释：只含简单 `*` / `?` 通配符（如 `*`、`write_*`、`mcp__*`）。
 * 一旦出现 `.*`、`|`、`^`、`$`、括号、字符类或反斜杠，就按正则表达式解释（如 `write_.*`、`^(write|edit)_.*$`），
 * 避免正则里常见的 `.*` 被误当成“字面点号 + 通配符”。
 */
function isGlobMatcher(m: string): boolean {
  if (!m.includes('*') && !m.includes('?')) return false;
  return !/\.\*|\.\+|\.\?|[()|^$\[\]{}\\]/.test(m);
}

function compileHookMatcher(m: string): RegExp {
  if (isGlobMatcher(m)) {
    const pattern = m.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
    return new RegExp(`^${pattern}$`);
  }
  return new RegExp(m);
}

/** 校验 matcher 能否编译；合法返回 null，否则返回可读错误信息。 */
function checkMatcher(matcher: string): string | null {
  try {
    compileHookMatcher(matcher);
    return null;
  } catch (e: any) {
    return isGlobMatcher(matcher)
      ? `matcher 通配符无法编译为匹配式：${e?.message || e}`
      : `matcher 不是合法的正则表达式：${e?.message || e}`;
  }
}

/**
 * 工具事件是否匹配 hook 的 matcher（空 = 匹配所有工具）。
 * 简单通配符（`*`、`write_*`、`*file*`）整串匹配；正则（`write_.*`、`^(write|edit)_` 等）按 search 语义匹配。
 */
export function matchHookTool(matcher: string | null | undefined, toolName: string): boolean {
  const m = (matcher ?? '').trim();
  if (!m) return true;
  try {
    return compileHookMatcher(m).test(toolName);
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------- 读取清单 / 信任

/**
 * 读取并校验工作区清单。永远不会抛出：文件缺失、过大、不可读、JSON 语法错误都会转成可读诊断。
 * hash 覆盖清单文件原始字节的 sha256；文件缺失/过大/不可读时为 null。
 */
export function readHooksManifest(workspacePath: string): HooksManifestView {
  const base = {
    exists: false,
    valid: false,
    hash: null as string | null,
    path: '',
    relativePath: HOOK_MANIFEST_RELATIVE_PATH,
    sizeBytes: 0,
    mtimeMs: null as number | null,
    hooks: [] as HookDefinition[],
    diagnostics: [] as HookDiagnostic[],
    parseError: null as string | null,
  };
  let abs: string;
  try {
    abs = hookManifestPath(workspacePath || '.');
  } catch {
    return {
      ...base,
      path: HOOK_MANIFEST_RELATIVE_PATH,
      diagnostics: [{ path: '', message: '工作区路径无效，无法定位钩子清单。', severity: 'error' }],
    };
  }
  base.path = abs;

  let stat: fs.Stats;
  try {
    stat = fs.statSync(abs);
  } catch (e: any) {
    if (e && e.code === 'ENOENT') {
      return {
        ...base,
        diagnostics: [
          {
            path: '',
            message: `未找到工作区钩子清单 ${HOOK_MANIFEST_RELATIVE_PATH}。在该文件创建合法的 version: 1 清单并由你显式启用后，钩子才会运行。`,
            severity: 'warning',
          },
        ],
      };
    }
    return {
      ...base,
      diagnostics: [{ path: '', message: `无法读取钩子清单 ${HOOK_MANIFEST_RELATIVE_PATH}：${e?.message || e}`, severity: 'error' }],
    };
  }
  base.exists = true;
  base.sizeBytes = Number(stat.size) || 0;
  base.mtimeMs = Number(stat.mtimeMs) || null;

  if (!stat.isFile()) {
    return {
      ...base,
      diagnostics: [{ path: '', message: `${HOOK_MANIFEST_RELATIVE_PATH} 不是普通文件，拒绝读取。`, severity: 'error' }],
    };
  }
  if (stat.size > HOOK_MAX_MANIFEST_BYTES) {
    return {
      ...base,
      diagnostics: [
        {
          path: '',
          message: `钩子清单过大（${stat.size} 字节，上限 ${HOOK_MAX_MANIFEST_BYTES} 字节 / 256 KB），已拒绝加载。`,
          severity: 'error',
        },
      ],
    };
  }

  let buffer: Buffer;
  try {
    buffer = fs.readFileSync(abs);
  } catch (e: any) {
    return {
      ...base,
      diagnostics: [{ path: '', message: `无法读取钩子清单 ${HOOK_MANIFEST_RELATIVE_PATH}：${e?.message || e}`, severity: 'error' }],
    };
  }
  base.sizeBytes = buffer.length;
  base.hash = sha256Hex(buffer);
  let text = buffer.toString('utf8');
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);

  let parsed: unknown;
  try {
    if (!text.trim()) throw new Error('清单文件为空');
    parsed = JSON.parse(text);
  } catch (e: any) {
    const message = `钩子清单不是合法的 JSON：${e?.message || e}`;
    base.parseError = message;
    base.diagnostics = [{ path: '', message, severity: 'error' }];
    return base;
  }

  const result = validateHookManifest(parsed);
  base.diagnostics = result.diagnostics;
  base.hooks = result.hooks;
  base.valid = result.valid;
  return base;
}

export interface HookTrustResolution {
  state: HookTrustState;
  effective: boolean;
  trust: HookTrustInfo;
  stateMessage: string;
}

/**
 * 由清单与持久化信任记录推导当前授权状态：
 * missing → invalid → disabled → stale（指纹不一致）→ trusted。
 */
export function resolveHookTrust(manifest: HooksManifestView, record: { enabled: boolean; manifestHash: string | null; enabledAt: number | null; updatedAt: number | null } | null): HookTrustResolution {
  const trust: HookTrustInfo = {
    enabled: !!record?.enabled,
    manifestHash: record?.manifestHash ?? null,
    enabledAt: record?.enabledAt ?? null,
    updatedAt: record?.updatedAt ?? null,
    effective: false,
  };
  let state: HookTrustState;
  let stateMessage: string;
  if (!manifest.exists) {
    state = 'missing';
    stateMessage = `未找到 ${HOOK_MANIFEST_RELATIVE_PATH}。请先在工作区根目录创建钩子清单，再回来检查并启用。`;
  } else if (!manifest.valid || !manifest.hash) {
    state = 'invalid';
    const first = manifest.diagnostics.find((d) => d.severity === 'error');
    stateMessage = `清单校验未通过，钩子不会执行：${first?.message ?? manifest.parseError ?? '未知错误'}`;
  } else if (!trust.enabled) {
    state = 'disabled';
    stateMessage = '未启用：只有你显式启用当前清单后，钩子才会在工具调用与会话生命周期中运行。';
  } else if (trust.manifestHash !== manifest.hash) {
    state = 'stale';
    stateMessage = '清单在启用后发生了变化（指纹不一致）：需要重新核对内容并确认启用后才会执行。';
  } else {
    state = 'trusted';
    stateMessage = '已启用：当前清单指纹与启用时一致，匹配的钩子会在对应事件上运行。';
    trust.effective = true;
  }
  return { state, effective: state === 'trusted', trust, stateMessage };
}

export interface ActiveHooks {
  active: boolean;
  state: HookTrustState;
  hooks: HookDefinition[];
  manifest: HooksManifestView;
}

/**
 * 运行时取当前工作区生效的 Hook 集合。未信任/清单非法/缺失时 active=false（调用方直接跳过，不审计）。
 * 永远不抛异常：读取或信任查询失败一律按未授权处理（失败关闭）。
 */
export function resolveActiveHooks(store: WebStore, workspaceId: string, workspacePath: string): ActiveHooks {
  let manifest: HooksManifestView;
  try {
    manifest = readHooksManifest(workspacePath);
  } catch {
    return {
      active: false,
      state: 'invalid',
      hooks: [],
      manifest: {
        exists: false,
        valid: false,
        hash: null,
        path: '',
        relativePath: HOOK_MANIFEST_RELATIVE_PATH,
        sizeBytes: 0,
        mtimeMs: null,
        hooks: [],
        diagnostics: [{ path: '', message: '读取钩子清单失败。', severity: 'error' }],
        parseError: null,
      },
    };
  }
  let record: { enabled: boolean; manifestHash: string | null; enabledAt: number | null; updatedAt: number | null } | null = null;
  try {
    record = workspaceId ? store.getHookTrust(workspaceId) : null;
  } catch {
    record = null;
  }
  const resolution = resolveHookTrust(manifest, record);
  return {
    active: resolution.effective,
    state: resolution.state,
    hooks: resolution.effective ? manifest.hooks : [],
    manifest,
  };
}

// ---------------------------------------------------------------------------- 视图与信任写操作

export function getHooksView(
  store: WebStore,
  workspaceId: string,
  workspacePath: string,
  opts: { auditLimit?: number } = {}
): HooksView {
  const manifest = readHooksManifest(workspacePath);
  let record: ReturnType<WebStore['getHookTrust']> = null;
  try {
    record = store.getHookTrust(workspaceId);
  } catch {
    record = null;
  }
  const resolution = resolveHookTrust(manifest, record);
  const summary: HookAuditSummary = store.getHookAuditSummary(workspaceId);
  const limit = Math.min(200, Math.max(1, Math.trunc(Number(opts.auditLimit) || 20)));
  return {
    workspaceId,
    workspacePath: path.resolve(workspacePath || '.'),
    manifest,
    trust: resolution.trust,
    state: resolution.state,
    effective: resolution.effective,
    stateMessage: resolution.stateMessage,
    auditSummary: summary,
    recentAudit: store.listHookAudit(workspaceId, limit),
  };
}

export class HooksTrustError extends Error {
  constructor(message: string, readonly statusCode: number = 400) {
    super(message);
    this.name = 'HooksTrustError';
  }
}

/**
 * 显式启用 / 停用工作区 Hooks。
 * - enabled=true 要求清单存在、校验通过；可传 expectedHash（界面展示给用户的指纹）防 TOCTOU，
 *   若当前清单指纹与 expectedHash 不一致则拒绝（409），要求刷新后重新确认。
 * - enabled=false 立即停止（后续解析 active=false），保留上次启用指纹用于界面说明。
 */
export function setHooksTrust(
  store: WebStore,
  workspaceId: string,
  workspacePath: string,
  enabled: boolean,
  opts: { expectedHash?: string | null } = {}
): HooksView {
  if (enabled) {
    const manifest = readHooksManifest(workspacePath);
    if (!manifest.exists) {
      throw new HooksTrustError(`未找到钩子清单 ${HOOK_MANIFEST_RELATIVE_PATH}，请先在工作区根目录创建清单后再启用。`, 400);
    }
    if (!manifest.valid || !manifest.hash) {
      const first = manifest.diagnostics.find((d) => d.severity === 'error');
      throw new HooksTrustError(`钩子清单校验未通过，无法启用：${first?.message ?? manifest.parseError ?? '未知错误'}`, 400);
    }
    const expected = opts.expectedHash === undefined || opts.expectedHash === null ? '' : String(opts.expectedHash).trim();
    if (expected && expected !== manifest.hash) {
      throw new HooksTrustError('清单在你确认后已发生变化（指纹不一致），请刷新并重新核对内容后再启用。', 409);
    }
    store.setHookTrust(workspaceId, true, manifest.hash);
  } else {
    store.setHookTrust(workspaceId, false, null);
  }
  return getHooksView(store, workspaceId, workspacePath);
}

// ---------------------------------------------------------------------------- 执行

interface HookExecOutcome {
  kind: 'ok' | 'exit' | 'timeout' | 'aborted' | 'error';
  exitCode: number | null;
  timedOut: boolean;
  aborted: boolean;
  durationMs: number;
  stdout: string;
  stderr: string;
  error: string;
  json: Record<string, unknown> | null;
}

function parseHookJson(stdout: string): Record<string, unknown> | null {
  const text = (stdout || '').trim();
  if (!text.startsWith('{') || !text.endsWith('}')) return null;
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch {
    /* 不是 JSON：按纯文本处理 */
  }
  return null;
}

function isAbortError(e: any): boolean {
  return !!e && (e.name === 'AbortError' || e.code === 'ABORT_ERR');
}

async function executeHook(
  hook: HookDefinition,
  event: HookEvent,
  ctx: HookPayloadContext,
  payload: Record<string, unknown>,
  timeoutMs: number
): Promise<HookExecOutcome> {
  const startedAt = Date.now();
  // 清单与信任属于工作区根目录（ctx.workspacePath）；命令本身在会话工作目录（ctx.cwd，通常即工作区根目录）下执行。
  const commandCwd = ctx.cwd || ctx.workspacePath;
  const env: Record<string, string> = {
    STARUP_HOOK_EVENT: event,
    STARUP_HOOK_ID: hook.id,
    STARUP_HOOK_NAME: hook.name || hook.id,
    STARUP_HOOK_WORKSPACE: ctx.workspacePath,
    STARUP_HOOK_CWD: commandCwd,
    STARUP_HOOKS_MANIFEST: hookManifestPath(ctx.workspacePath),
  };
  if (ctx.workspaceId) env.STARUP_HOOK_WORKSPACE_ID = ctx.workspaceId;
  if (ctx.sessionId) env.STARUP_HOOK_SESSION_ID = ctx.sessionId;
  if (ctx.runId) env.STARUP_HOOK_RUN_ID = ctx.runId;
  if (ctx.taskId) env.STARUP_HOOK_TASK_ID = ctx.taskId;
  if (ctx.toolName) env.STARUP_HOOK_TOOL = ctx.toolName;
  if (ctx.toolUseId) env.STARUP_HOOK_TOOL_USE_ID = ctx.toolUseId;

  let input: string;
  try {
    input = JSON.stringify(payload);
  } catch {
    input = JSON.stringify({ hookEvent: event, hookId: hook.id, note: 'payload 序列化失败' });
  }

  let result: Awaited<ReturnType<typeof runControlledExec>>;
  try {
    result = await runControlledExec({
      command: hook.command,
      cwd: commandCwd,
      // 钩子是用户显式启用的工作区本地命令：固定走本地受控执行（环境清洗 + 超时 + 进程树清理 + 输出截断）。
      policy: { backend: 'local' },
      timeoutMs,
      maxOutput: 30000,
      input,
      extraEnv: env,
      signal: ctx.signal,
    });
  } catch (e: any) {
    return {
      kind: isAbortError(e) ? 'aborted' : 'error',
      exitCode: null,
      timedOut: false,
      aborted: isAbortError(e),
      durationMs: Math.max(0, Date.now() - startedAt),
      stdout: '',
      stderr: '',
      error: e?.message || String(e),
      json: null,
    };
  }

  const meta = result.metadata;
  const stdout = String(result.stdout ?? '').trim();
  const stderr = String(result.stderr ?? '').trim();
  const timedOut = !!meta.timedOut;
  const aborted = !!meta.aborted;
  // 超时/中止时进程被强制终止，不同平台回收的退出码不一致（Windows 常为 1），审计里统一记 null，由 status 说明真实结果。
  const rawExitCode = meta.exitCode === undefined || meta.exitCode === null ? null : Number(meta.exitCode);
  const exitCode = timedOut || aborted ? null : rawExitCode;
  let kind: HookExecOutcome['kind'];
  if (timedOut) kind = 'timeout';
  else if (aborted) kind = 'aborted';
  else if (exitCode === null) kind = 'error';
  else if (exitCode === 0) kind = 'ok';
  else kind = 'exit';
  return {
    kind,
    exitCode,
    timedOut,
    aborted,
    durationMs: Math.max(0, Number(meta.durationMs) || Date.now() - startedAt),
    stdout,
    stderr,
    error: kind === 'error' ? String(result.error || '命令未能启动') : '',
    json: parseHookJson(stdout),
  };
}

function excerptOf(out: HookExecOutcome): string {
  const parts: string[] = [];
  if (out.stdout) parts.push(out.stdout);
  if (out.stderr) parts.push(`[stderr] ${out.stderr}`);
  if (!parts.length && out.error) parts.push(out.error);
  return oneLine(parts.join(' '), HOOK_EXCERPT_LIMIT);
}

/** 把一次执行映射为审计状态：exit 2 在 pre_tool_use 下是 blocked，其余非零为 error。 */
function auditStatusFor(out: HookExecOutcome, blocked: boolean): HookAuditStatus {
  if (blocked) return 'blocked';
  if (out.kind === 'timeout') return 'timeout';
  if (out.kind === 'ok') return 'allowed';
  if (out.kind === 'aborted') return 'skipped';
  return 'error';
}

function describeExecFailure(out: HookExecOutcome, timeoutMs: number, _forPost: boolean = false): string {
  if (out.kind === 'timeout') return `执行超时（${timeoutMs}ms），已终止进程树`;
  if (out.kind === 'aborted') return '运行已停止，钩子被中止';
  if (out.kind === 'error') return `无法执行：${oneLine(out.error || out.stderr || '命令未能启动', 300)}`;
  const detail = oneLine(out.stderr || out.stdout || '', 300);
  const base = `执行失败（退出码 ${out.exitCode ?? 'null'}）`;
  return detail ? `${base}：${detail}` : base;
}

// ---------------------------------------------------------------------------- 运行时上下文与结果类型

export interface HookPayloadContext {
  workspaceId?: string | null;
  /** 工作区根目录（清单位置与信任归属）。 */
  workspacePath: string;
  /** Hook 命令的执行目录（会话 cwd）；缺省等于 workspacePath。 */
  cwd?: string | null;
  sessionId?: string | null;
  runId?: string | null;
  taskId?: string | null;
  toolName?: string | null;
  toolUseId?: string | null;
  toolInput?: unknown;
  toolSuccess?: boolean;
  toolResult?: unknown;
  signal?: AbortSignal;
}

function writeHookAudit(
  store: WebStore,
  ctx: HookPayloadContext,
  hook: Pick<HookDefinition, 'id' | 'name' | 'command'>,
  event: HookEvent,
  fields: {
    status: HookAuditStatus;
    exitCode?: number | null;
    durationMs?: number;
    outputExcerpt?: string;
    reason?: string;
  }
): HookAuditRecord | null {
  try {
    return store.insertHookAudit({
      workspaceId: ctx.workspaceId ?? null,
      hookId: hook.id,
      hookName: hook.name || hook.id,
      event,
      sessionId: ctx.sessionId ?? null,
      taskId: ctx.taskId ?? null,
      runId: ctx.runId ?? null,
      toolName: ctx.toolName ?? null,
      command: hook.command,
      status: fields.status,
      exitCode: fields.exitCode ?? null,
      durationMs: fields.durationMs ?? 0,
      outputExcerpt: fields.outputExcerpt ?? '',
      reason: fields.reason ?? '',
    });
  } catch {
    /* 审计失败不能影响工具执行或会话收尾 */
    return null;
  }
}

function buildPayload(event: HookEvent, hook: HookDefinition, ctx: HookPayloadContext, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    hook: { event, id: hook.id, name: hook.name || hook.id },
    hookEvent: event,
    hookId: hook.id,
    hookName: hook.name || hook.id,
    timestamp: new Date().toISOString(),
    workspaceId: ctx.workspaceId ?? null,
    workspacePath: ctx.workspacePath,
    cwd: ctx.cwd || ctx.workspacePath,
    sessionId: ctx.sessionId ?? null,
    runId: ctx.runId ?? null,
    taskId: ctx.taskId ?? null,
    toolName: ctx.toolName ?? null,
    toolUseId: ctx.toolUseId ?? null,
    ...extra,
  };
}

export interface PreToolHookOutcome {
  blocked: boolean;
  blockedBy?: { id: string; name: string; reason: string; auditId: string | null };
  /** 允许执行的 pre hook 给出的 additionalContext（按出现顺序拼接，已限长）。 */
  additionalContext: string;
  /** 失败/超时/纯文本输出等要给模型或任务事件看的提示。 */
  notices: string[];
  /** pre 失败（非阻塞）标记，便于调用方记录。 */
  hadError: boolean;
  audit: HookAuditRecord[];
}

export interface PostToolHookOutcome {
  /** 追加到工具结果末尾的文本（已带 [hook:<name>] 前缀；空串表示无）。 */
  appendText: string;
  audit: HookAuditRecord[];
}

export interface SessionStartHookOutcome {
  /** 可直接作为 composeSystemPrompt(..., { extra: [promptBlock] }) 的动态提示块；无内容时为空串。 */
  promptBlock: string;
  audit: HookAuditRecord[];
}

export interface SessionEndHookOutcome {
  audit: HookAuditRecord[];
}

function sessionContextText(hook: HookDefinition, out: HookExecOutcome): { text: string; ignoredDecision: boolean } {
  if (out.json) {
    const decision = out.json.decision;
    if (decision === 'block' || decision === 'deny') {
      return { text: '', ignoredDecision: true };
    }
    const ac = out.json.additionalContext;
    return { text: typeof ac === 'string' ? ac.trim() : '', ignoredDecision: false };
  }
  return { text: out.stdout || '', ignoredDecision: false };
}

// ---------------------------------------------------------------------------- 四个事件入口

/**
 * pre_tool_use：在真实工具分派前运行。返回 blocked=true 时调用方不得执行工具。
 * 除 block 外任何失败（非零退出码、超时、启动失败、非法 decision）都不阻止工具，但会写入 error/timeout 审计并给出 notices。
 */
export async function runPreToolUseHooks(store: WebStore, ctx: HookPayloadContext): Promise<PreToolHookOutcome> {
  const outcome: PreToolHookOutcome = { blocked: false, additionalContext: '', notices: [], hadError: false, audit: [] };
  if (!ctx.toolName) return outcome;
  let active: HookDefinition[] = [];
  try {
    const resolved = resolveActiveHooks(store, ctx.workspaceId ?? '', ctx.workspacePath);
    if (!resolved.active) return outcome;
    active = resolved.hooks.filter((h) => h.events.includes('pre_tool_use') && matchHookTool(h.matcher, ctx.toolName as string));
  } catch {
    return outcome;
  }
  if (!active.length) return outcome;

  let remainingContext = HOOK_OUTPUT_LIMIT;
  for (const hook of active) {
    if (ctx.signal?.aborted) break;
    const timeoutMs = Math.min(HOOK_MAX_TIMEOUT_MS, Math.max(HOOK_MIN_TIMEOUT_MS, hook.timeoutMs));
    const payload = buildPayload('pre_tool_use', hook, ctx, {
      toolInput: ctx.toolInput === undefined ? null : ctx.toolInput,
    });
    let out: HookExecOutcome;
    try {
      out = await executeHook(hook, 'pre_tool_use', ctx, payload, timeoutMs);
    } catch (e: any) {
      out = {
        kind: 'error',
        exitCode: null,
        timedOut: false,
        aborted: false,
        durationMs: 0,
        stdout: '',
        stderr: '',
        error: e?.message || String(e),
        json: null,
      };
    }
    const label = hookDisplayName(hook);
    const excerpt = excerptOf(out);
    let blocked = false;
    let reason = '';
    let status: HookAuditStatus;

    if (out.kind === 'ok') {
      const json = out.json;
      if (json) {
        const decision = typeof json.decision === 'string' ? json.decision.trim().toLowerCase() : '';
        if (decision === 'block') {
          blocked = true;
          reason = typeof json.reason === 'string' && json.reason.trim() ? json.reason.trim() : '钩子判定该操作应被阻止（未给出原因）';
        } else if (decision === '' || decision === 'allow') {
          if (typeof json.reason === 'string' && json.reason.trim()) reason = json.reason.trim();
          const ac = typeof json.additionalContext === 'string' ? json.additionalContext.trim() : '';
          if (ac) {
            const piece = clip(ac, remainingContext);
            remainingContext -= piece.length;
            if (piece) outcome.additionalContext = outcome.additionalContext ? `${outcome.additionalContext}\n\n${piece}` : piece;
          }
        } else {
          // 未知 decision：按失败处理（不阻塞），明确审计并提示
          outcome.hadError = true;
          outcome.notices.push(`[hook:${label}] 输出未知的 decision ${JSON.stringify(json.decision)}，已忽略并放行`);
          const rec = writeHookAudit(store, ctx, hook, 'pre_tool_use', {
            status: 'error',
            exitCode: out.exitCode,
            durationMs: out.durationMs,
            outputExcerpt: excerpt,
            reason: `未知 decision：${String(json.decision).slice(0, 80)}`,
          });
          if (rec) outcome.audit.push(rec);
          continue;
        }
      } else if (out.stdout) {
        // 纯文本 stdout 不是结构化决策，按提示处理（不阻止）
        outcome.notices.push(`[hook:${label}] ${oneLine(out.stdout, 300)}`);
        if (!reason) reason = oneLine(out.stdout, 300);
      }
      status = blocked ? 'blocked' : 'allowed';
    } else if (out.kind === 'exit' && out.exitCode === 2) {
      blocked = true;
      const jsonReason = out.json && typeof out.json.reason === 'string' && out.json.reason.trim() ? out.json.reason.trim() : '';
      reason = jsonReason || oneLine(out.stdout || '', 500) || oneLine(out.stderr || '', 500) || '钩子以退出码 2 结束（阻止该操作）';
      status = 'blocked';
    } else {
      status = auditStatusFor(out, false);
      outcome.hadError = true;
      if (out.kind !== 'aborted') outcome.notices.push(`[hook:${label}] ${describeExecFailure(out, timeoutMs, false)}`);
      reason = describeExecFailure(out, timeoutMs, false);
    }

    const rec = writeHookAudit(store, ctx, hook, 'pre_tool_use', {
      status,
      exitCode: out.exitCode,
      durationMs: out.durationMs,
      outputExcerpt: excerpt,
      reason: reason ? reason.slice(0, 1000) : status === 'allowed' ? '允许' : '',
    });
    if (rec) outcome.audit.push(rec);
    if (blocked) {
      outcome.blocked = true;
      outcome.blockedBy = { id: hook.id, name: label, reason: reason.slice(0, 500), auditId: rec?.id ?? null };
      return outcome;
    }
  }
  return outcome;
}

/**
 * post_tool_use：在工具执行后运行，不能回滚工具。
 * exit 0 的 stdout（纯文本）或 JSON additionalContext 追加到工具结果（单条 ≤4000，合计 ≤8000）；
 * 失败/超时只审计并附加一条简短提示，不影响原工具成败。信号已中止时跳过剩余钩子并审计 skipped。
 */
export async function runPostToolUseHooks(store: WebStore, ctx: HookPayloadContext): Promise<PostToolHookOutcome> {
  const outcome: PostToolHookOutcome = { appendText: '', audit: [] };
  if (!ctx.toolName) return outcome;
  let active: HookDefinition[] = [];
  try {
    const resolved = resolveActiveHooks(store, ctx.workspaceId ?? '', ctx.workspacePath);
    if (!resolved.active) return outcome;
    active = resolved.hooks.filter((h) => h.events.includes('post_tool_use') && matchHookTool(h.matcher, ctx.toolName as string));
  } catch {
    return outcome;
  }
  if (!active.length) return outcome;

  let remaining = HOOK_POST_TOTAL_LIMIT;
  const resultForPayload = (() => {
    if (ctx.toolResult === undefined) return null;
    if (typeof ctx.toolResult === 'string') return clip(ctx.toolResult, 8000);
    try {
      return clip(JSON.stringify(ctx.toolResult), 8000);
    } catch {
      return null;
    }
  })();

  for (const hook of active) {
    const label = hookDisplayName(hook);
    if (ctx.signal?.aborted) {
      const rec = writeHookAudit(store, ctx, hook, 'post_tool_use', {
        status: 'skipped',
        reason: '运行已停止，跳过 post_tool_use 钩子',
      });
      if (rec) outcome.audit.push(rec);
      continue;
    }
    const timeoutMs = Math.min(HOOK_MAX_TIMEOUT_MS, Math.max(HOOK_MIN_TIMEOUT_MS, hook.timeoutMs));
    const payload = buildPayload('post_tool_use', hook, ctx, {
      toolInput: ctx.toolInput === undefined ? null : ctx.toolInput,
      toolSuccess: ctx.toolSuccess === undefined ? null : !!ctx.toolSuccess,
      toolResult: resultForPayload,
    });
    let out: HookExecOutcome;
    try {
      out = await executeHook(hook, 'post_tool_use', ctx, payload, timeoutMs);
    } catch (e: any) {
      out = {
        kind: 'error',
        exitCode: null,
        timedOut: false,
        aborted: false,
        durationMs: 0,
        stdout: '',
        stderr: '',
        error: e?.message || String(e),
        json: null,
      };
    }
    const excerpt = excerptOf(out);
    let status: HookAuditStatus;
    let reason = '';
    let appended = '';

    // 预算按最终追加的整块文本（含 `[hook:<name>]` 前缀）计算：单块 ≤ HOOK_OUTPUT_LIMIT，多块合计 ≤ HOOK_POST_TOTAL_LIMIT。
    const prefix = `[hook:${label}]\n`;
    const bodyBudget = (cap: number) => Math.max(0, Math.min(cap, HOOK_OUTPUT_LIMIT - prefix.length, remaining - prefix.length));

    if (out.kind === 'ok') {
      status = 'allowed';
      const json = out.json;
      if (json) {
        const decision = typeof json.decision === 'string' ? json.decision.trim().toLowerCase() : '';
        if (decision === 'block' || decision === 'deny') {
          reason = 'post_tool_use 钩子不能回滚已执行的工具，已忽略 block 决策';
        }
        const ac = typeof json.additionalContext === 'string' ? json.additionalContext.trim() : '';
        if (ac) appended = clip(ac, bodyBudget(HOOK_OUTPUT_LIMIT));
      } else if (out.stdout) {
        appended = clip(out.stdout, bodyBudget(HOOK_OUTPUT_LIMIT));
      }
    } else if (out.kind === 'aborted') {
      status = 'skipped';
      reason = '运行已停止，post_tool_use 钩子被中止';
    } else {
      status = out.kind === 'timeout' ? 'timeout' : 'error';
      reason = describeExecFailure(out, timeoutMs, true);
      // 失败/超时只附加简短提示，不影响原工具结果
      appended = clip(reason, Math.min(500, bodyBudget(9999)));
    }

    if (appended) {
      const block = `${prefix}${appended}`;
      remaining -= block.length;
      outcome.appendText = outcome.appendText ? `${outcome.appendText}\n\n${block}` : block;
    }
    const rec = writeHookAudit(store, ctx, hook, 'post_tool_use', {
      status,
      exitCode: out.exitCode,
      durationMs: out.durationMs,
      outputExcerpt: excerpt,
      reason: reason ? reason.slice(0, 1000) : status === 'allowed' ? '完成' : '',
    });
    if (rec) outcome.audit.push(rec);
  }
  return outcome;
}

/**
 * session_start：仅非委派主 run 调用。exit 0 的 stdout（纯文本）或 JSON additionalContext
 * 汇总成动态提示块（放在系统提示的末尾，不进入静态前缀，不破坏前缀缓存）；失败只审计不影响会话。
 */
export async function runSessionStartHooks(store: WebStore, ctx: HookPayloadContext): Promise<SessionStartHookOutcome> {
  const outcome: SessionStartHookOutcome = { promptBlock: '', audit: [] };
  let active: HookDefinition[] = [];
  try {
    const resolved = resolveActiveHooks(store, ctx.workspaceId ?? '', ctx.workspacePath);
    if (!resolved.active) return outcome;
    active = resolved.hooks.filter((h) => h.events.includes('session_start'));
  } catch {
    return outcome;
  }
  if (!active.length) return outcome;

  const sections: string[] = [];
  let remaining = HOOK_SESSION_CONTEXT_TOTAL_LIMIT;
  for (const hook of active) {
    if (ctx.signal?.aborted) break;
    const timeoutMs = Math.min(HOOK_MAX_TIMEOUT_MS, Math.max(HOOK_MIN_TIMEOUT_MS, hook.timeoutMs));
    const payload = buildPayload('session_start', hook, ctx);
    let out: HookExecOutcome;
    try {
      out = await executeHook(hook, 'session_start', ctx, payload, timeoutMs);
    } catch (e: any) {
      out = { kind: 'error', exitCode: null, timedOut: false, aborted: false, durationMs: 0, stdout: '', stderr: '', error: e?.message || String(e), json: null };
    }
    const label = hookDisplayName(hook);
    const excerpt = excerptOf(out);
    let status: HookAuditStatus;
    let reason = '';
    let text = '';
    if (out.kind === 'ok') {
      status = 'allowed';
      const extracted = sessionContextText(hook, out);
      text = extracted.text;
      if (extracted.ignoredDecision) reason = 'session_start 钩子不能阻止会话启动，已忽略 block 决策';
      if (out.json && typeof out.json.reason === 'string' && out.json.reason.trim()) reason = out.json.reason.trim().slice(0, 1000);
    } else if (out.kind === 'exit' && out.exitCode === 2) {
      // 会话级事件没有「阻止」语义：exit 2 也只记为 error
      status = 'error';
      reason = `退出码 2（session_start 不支持阻止语义）：${oneLine(out.stderr || out.stdout || '', 300)}`.slice(0, 1000);
    } else {
      status = auditStatusFor(out, false);
      reason = describeExecFailure(out, timeoutMs, false);
    }
    const rec = writeHookAudit(store, ctx, hook, 'session_start', {
      status,
      exitCode: out.exitCode,
      durationMs: out.durationMs,
      outputExcerpt: excerpt,
      reason: reason || (status === 'allowed' ? '完成' : ''),
    });
    if (rec) outcome.audit.push(rec);

    if (status === 'allowed' && text) {
      if (remaining <= 0) continue;
      const piece = clip(text, Math.min(HOOK_OUTPUT_LIMIT, remaining));
      remaining -= piece.length;
      if (piece) sections.push(`### ${label}（${hook.id}）\n\n${piece}`);
    }
  }

  if (sections.length) {
    outcome.promptBlock = [
      '## 工作区 Hook 上下文（session_start）',
      '',
      '以下内容由工作区 `.starup/hooks.json` 中用户显式启用的钩子在本次运行开始时产生，属于动态上下文；如与用户最新指令冲突，以用户指令为准。',
      '',
      ...sections.flatMap((s) => [s, '']),
    ]
      .join('\n')
      .trimEnd();
  }
  return outcome;
}

/**
 * session_end：run 结束（含失败/停止）时尽力执行并审计，不向模型注入内容、不抛异常。
 * 总预算 HOOK_SESSION_END_BUDGET_MS；预算耗尽后剩余钩子记 skipped 审计。
 */
export async function runSessionEndHooks(store: WebStore, ctx: HookPayloadContext, opts: { budgetMs?: number } = {}): Promise<SessionEndHookOutcome> {
  const outcome: SessionEndHookOutcome = { audit: [] };
  let active: HookDefinition[] = [];
  try {
    const resolved = resolveActiveHooks(store, ctx.workspaceId ?? '', ctx.workspacePath);
    if (!resolved.active) return outcome;
    active = resolved.hooks.filter((h) => h.events.includes('session_end'));
  } catch {
    return outcome;
  }
  if (!active.length) return outcome;

  const budget = Math.max(0, Number.isFinite(Number(opts.budgetMs)) ? Number(opts.budgetMs) : HOOK_SESSION_END_BUDGET_MS);
  const startedAt = Date.now();
  for (const hook of active) {
    const elapsed = Date.now() - startedAt;
    const left = budget - elapsed;
    if (left < 250) {
      const rec = writeHookAudit(store, ctx, hook, 'session_end', {
        status: 'skipped',
        reason: 'session_end 总预算已耗尽，跳过执行',
      });
      if (rec) outcome.audit.push(rec);
      continue;
    }
    // 每个钩子仍遵守自身的 timeoutMs；若剩余预算更小则以剩余预算为上限（不低于 250ms，由 sandbox 钳制下限）
    const timeoutMs = Math.min(HOOK_MAX_TIMEOUT_MS, Math.max(HOOK_MIN_TIMEOUT_MS, Math.min(hook.timeoutMs, left)));
    const payload = buildPayload('session_end', hook, ctx);
    let out: HookExecOutcome;
    try {
      out = await executeHook(hook, 'session_end', ctx, payload, timeoutMs);
    } catch (e: any) {
      out = { kind: 'error', exitCode: null, timedOut: false, aborted: false, durationMs: 0, stdout: '', stderr: '', error: e?.message || String(e), json: null };
    }
    const status = auditStatusFor(out, false);
    let reason = '';
    if (out.kind === 'ok') {
      if (out.json && typeof out.json.reason === 'string' && out.json.reason.trim()) reason = out.json.reason.trim().slice(0, 1000);
      else reason = '完成';
    } else if (out.kind === 'exit') {
      reason = describeExecFailure(out, timeoutMs, false);
    } else if (out.kind !== 'aborted') {
      reason = describeExecFailure(out, timeoutMs, false);
    } else {
      reason = 'session_end 钩子被中止';
    }
    const rec = writeHookAudit(store, ctx, hook, 'session_end', {
      status,
      exitCode: out.exitCode,
      durationMs: out.durationMs,
      outputExcerpt: excerptOf(out),
      reason: reason.slice(0, 1000),
    });
    if (rec) outcome.audit.push(rec);
  }
  return outcome;
}
