/**
 * 桌面主进程访问常驻 runtime 控制接口的轻量 HTTP 客户端（纯 Node，可单测）。
 *
 * 约定（见 src/web/runtimeRoutes.ts 与另一个 worker 正在补的 autostart 路由）：
 * - GET  /api/runtime/status    → 运行态（activeRuns / activeTaskIds / state / draining）
 * - POST /api/runtime/drain     → { mode, timeoutMs? } 进入 drain（202）
 * - POST /api/runtime/autostart → { frozen } 冻结/解冻自动启动新任务（老版本可能 404，按不支持容忍）
 * 所有请求带桌面令牌头 x-starup-desktop-token（与桌面页面同源鉴权）。
 */

export type RuntimeDrainMode = 'finish-tasks' | 'pause-at-boundary';

export interface RuntimeStatusSummary {
  runtimeId: string;
  version: string;
  state: string;
  draining: boolean;
  activeRuns: number;
  activeTaskIds: string[];
}

export interface RuntimeFetchResponse {
  ok: boolean;
  status: number;
  json?: () => Promise<unknown>;
}

export type RuntimeFetchLike = (
  url: string,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    signal?: unknown;
  }
) => Promise<RuntimeFetchResponse>;

export interface RuntimeHttpClientOptions {
  /** runtime 根地址，如 http://127.0.0.1:12345 */
  baseUrl: string;
  /** 桌面令牌（持久化在 userData/desktop.token） */
  desktopToken: string;
  /** 可注入 fetch（缺省 globalThis.fetch） */
  fetchImpl?: RuntimeFetchLike;
  /** 单个请求超时毫秒数，默认 3000 */
  timeoutMs?: number;
}

const DEFAULT_REQUEST_TIMEOUT_MS = 3000;

function toCount(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
}

/** 把 GET /api/runtime/status 的响应体归一为 RuntimeStatusSummary；非法返回 null。 */
export function normalizeRuntimeStatus(raw: unknown): RuntimeStatusSummary | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const activeTaskIds = Array.isArray(record.activeTaskIds)
    ? record.activeTaskIds.filter((id): id is string => typeof id === 'string').slice(0, 500)
    : [];
  return {
    runtimeId: typeof record.runtimeId === 'string' ? record.runtimeId : '',
    version: typeof record.version === 'string' ? record.version : '',
    state: typeof record.state === 'string' ? record.state : 'active',
    draining: record.draining === true || record.state === 'draining',
    activeRuns: toCount(record.activeRuns),
    activeTaskIds,
  };
}

export class RuntimeHttpClient {
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly fetchImpl: RuntimeFetchLike | null;
  private readonly timeoutMs: number;

  constructor(options: RuntimeHttpClientOptions) {
    this.baseUrl = String(options?.baseUrl || '').replace(/\/+$/, '');
    this.token = String(options?.desktopToken || '');
    const injected = options?.fetchImpl;
    const globalFetch = (globalThis as any).fetch as RuntimeFetchLike | undefined;
    this.fetchImpl = injected || globalFetch || null;
    this.timeoutMs =
      typeof options?.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
        ? options.timeoutMs
        : DEFAULT_REQUEST_TIMEOUT_MS;
  }

  private async request(
    pathname: string,
    method: 'GET' | 'POST',
    body: Record<string, unknown> | undefined,
    timeoutMs?: number
  ): Promise<RuntimeFetchResponse | null> {
    if (!this.baseUrl) return null;
    const fetchImpl = this.fetchImpl;
    if (!fetchImpl) return null;
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const limit = typeof timeoutMs === 'number' && timeoutMs > 0 ? timeoutMs : this.timeoutMs;
    const timer = controller
      ? setTimeout(() => {
          try {
            controller.abort();
          } catch {
            /* ignore */
          }
        }, limit)
      : null;
    (timer as any)?.unref?.();
    try {
      return await fetchImpl(`${this.baseUrl}${pathname}`, {
        method,
        headers: {
          'content-type': 'application/json',
          ...(this.token ? { 'x-starup-desktop-token': this.token } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
        ...(controller ? { signal: controller.signal } : {}),
      });
    } catch {
      return null;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /** 读取运行态；请求失败或响应非法返回 null。 */
  async status(): Promise<RuntimeStatusSummary | null> {
    const res = await this.request('/api/runtime/status', 'GET', undefined);
    if (!res || !res.ok || typeof res.json !== 'function') return null;
    try {
      return normalizeRuntimeStatus(await res.json());
    } catch {
      return null;
    }
  }

  /** 请求进入 drain（202 接受即返回 true）；请求失败返回 false。 */
  async drain(mode: RuntimeDrainMode = 'finish-tasks', timeoutMs?: number): Promise<boolean> {
    const body: Record<string, unknown> = { mode };
    if (typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0) body.timeoutMs = timeoutMs;
    const res = await this.request('/api/runtime/drain', 'POST', body);
    return !!res && res.ok;
  }

  /**
   * 冻结 / 解冻自动启动新任务。
   * 老版本 runtime 还没有该路由（404）时返回 false，由调用方按「不支持」降级。
   */
  async setAutostartFrozen(frozen: boolean): Promise<boolean> {
    const res = await this.request('/api/runtime/autostart', 'POST', { frozen: frozen === true });
    return !!res && res.ok;
  }
}
