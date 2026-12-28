/**
 * 本地 Web 控制台来源守卫（Host / Origin / Sec-Fetch-Site）。
 *
 * 威胁模型：本机浏览器访问恶意网页时，网页可借 DNS rebinding（Host 指向 127.0.0.1 但域名属于攻击者）
 * 或跨站请求（fetch / 表单 POST 直接打本机端口）访问本机控制台。默认只监听 127.0.0.1 并不足够：
 * 浏览器仍会把请求发到本机，因此这里在进入任何业务路由（包括桌面前端的令牌校验）之前做来源校验：
 * - Host：只允许回环名 127.0.0.1 / localhost / ::1；Host 带端口时须等于实际监听端口
 *   （req.socket.localPort），不带端口时仅在显式 allowedHosts 或实际端口为 80 时放行；
 *   缺失或畸形一律 403。可通过 allowedHosts / STARUP_ALLOWED_HOSTS 追加外部 Host（如局域网 IP）。
 * - Origin：缺失放行（curl、CLI、同源 GET 等）；回环 Origin 任意端口放行（兼容 Vite 开发服务器
 *   http://localhost:5173）；显式 allowedOrigins / STARUP_ALLOWED_ORIGINS 或与 allowedHosts 同主机的
 *   来源放行；其余 403。
 * - Sec-Fetch-Site：缺失 / same-origin / same-site / none 放行；cross-site（或未知取值）拒绝。
 * - Origin / Sec-Fetch-Site 只对 /api/* 全部请求及非 GET/HEAD 请求生效（GET 静态资源与 SPA 导航
 *   不携带 Origin，也不应被跨站 Sec-Fetch-Site 吓阻；页面本身不包含敏感数据，API 已有守卫）。
 *
 * 本模块纯逻辑部分（evaluateRequestSource / parseAllowList）不依赖 Express 与 IO，便于离线单测。
 */

export const LOOPBACK_HOSTNAMES = ['127.0.0.1', 'localhost', '::1'] as const;
export const ALLOWED_HOSTS_ENV = 'STARUP_ALLOWED_HOSTS';
export const ALLOWED_ORIGINS_ENV = 'STARUP_ALLOWED_ORIGINS';

const LOOPBACK_HOST_SET = new Set<string>(LOOPBACK_HOSTNAMES);
const ALLOWED_FETCH_SITES = new Set(['same-origin', 'same-site', 'none']);
const HOSTNAME_PATTERN = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/;
const IPV6_LITERAL_PATTERN = /^[0-9a-f:.]+$/;

export type SourceRejectCode =
  | 'host_missing'
  | 'host_malformed'
  | 'host_port_mismatch'
  | 'host_not_allowed'
  | 'origin_malformed'
  | 'origin_not_allowed'
  | 'sec_fetch_site_cross_site'
  | 'sec_fetch_site_invalid';

export interface RequestSourceInput {
  /** HTTP 方法；缺省按 GET 处理。 */
  method?: string;
  /** 请求路径（可带查询串）；缺省为 '/'。 */
  path?: string;
  /** Host 请求头（含可选端口）。 */
  host?: string | null;
  /** Origin 请求头。 */
  origin?: string | null;
  /** Sec-Fetch-Site 请求头。 */
  secFetchSite?: string | null;
  /** 实际监听端口（req.socket.localPort）；缺省按 80 处理。 */
  localPort?: number;
  /** 追加允许的 Host 列表（host 或 host:port）。 */
  allowedHosts?: readonly string[];
  /** 追加允许的 Origin 列表（完整的 scheme://host[:port]）。 */
  allowedOrigins?: readonly string[];
}

export interface RequestSourceDecision {
  allowed: boolean;
  /** 拒绝时的 HTTP 状态码（固定 403）。 */
  status?: number;
  /** 拒绝时的稳定错误码，便于测试与日志。 */
  code?: SourceRejectCode;
  /** 拒绝时的中文说明。 */
  message?: string;
}

export interface ParsedHostEntry {
  hostname: string;
  port?: number;
}

interface ParsedOrigin {
  /** WHATWG URL 规范化后的序列化 Origin（小写主机、省略默认端口）。 */
  origin: string;
  hostname: string;
  port: number;
}

function reject(code: SourceRejectCode, message: string, status = 403): RequestSourceDecision {
  return { allowed: false, status, code, message };
}

/** 解析 Host 头：仅接受 `host[:port]` / `[ipv6][:port]`，拒绝空白、路径、凭据、非法端口等畸形输入。 */
export function parseHostHeader(raw: unknown): ParsedHostEntry | null {
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  if (!text || text.length > 255) return null;
  if (/[\s/?#@\\]/.test(text)) return null;
  let hostname = '';
  let portText: string | undefined;
  if (text.startsWith('[')) {
    const end = text.indexOf(']');
    if (end < 0) return null;
    hostname = text.slice(1, end).toLowerCase();
    if (!hostname || !IPV6_LITERAL_PATTERN.test(hostname) || !hostname.includes(':')) return null;
    const rest = text.slice(end + 1);
    if (rest) {
      if (!rest.startsWith(':')) return null;
      portText = rest.slice(1);
    }
  } else {
    const firstColon = text.indexOf(':');
    // 未加方括号的多个冒号不是合法 Host（IPv6 必须写成 [::1]）。
    if (firstColon !== text.lastIndexOf(':')) return null;
    if (firstColon >= 0) {
      hostname = text.slice(0, firstColon).toLowerCase();
      portText = text.slice(firstColon + 1);
    } else {
      hostname = text.toLowerCase();
    }
    if (!hostname || !HOSTNAME_PATTERN.test(hostname)) return null;
  }
  let port: number | undefined;
  if (portText !== undefined) {
    if (!/^\d{1,5}$/.test(portText)) return null;
    port = Number(portText);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  }
  return { hostname, port };
}

/** 解析 Origin 头：只接受 http/https 的序列化 Origin（容忍一个结尾斜杠），拒绝路径、查询、凭据、`null`。 */
export function parseOriginHeader(raw: unknown): ParsedOrigin | null {
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  if (!text || text.length > 512 || text.toLowerCase() === 'null') return null;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (url.username || url.password || url.search || url.hash) return null;
  if (url.pathname !== '/' && url.pathname !== '') return null;
  const hostname = url.hostname.replace(/^\[/, '').replace(/\]$/, '').toLowerCase();
  if (!hostname) return null;
  const port = url.port ? Number(url.port) : url.protocol === 'https:' ? 443 : 80;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { origin: url.origin, hostname, port };
}

/** 把字符串（逗号 / 分号 / 空白分隔）或数组解析成去重后的白名单条目列表。 */
export function parseAllowList(value: unknown): string[] {
  const rawItems: string[] = [];
  if (Array.isArray(value)) {
    for (const item of value) if (typeof item === 'string') rawItems.push(item);
  } else if (typeof value === 'string') {
    rawItems.push(...value.split(/[\s,;]+/));
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of rawItems) {
    const text = item.trim();
    if (!text || seen.has(text)) continue;
    seen.add(text);
    out.push(text);
  }
  return out;
}

function allowedHostEntries(list: readonly string[] | undefined): ParsedHostEntry[] {
  const out: ParsedHostEntry[] = [];
  for (const item of parseAllowList(list)) {
    const parsed = parseHostHeader(item);
    if (parsed) out.push(parsed);
  }
  return out;
}

function allowedOriginSet(list: readonly string[] | undefined): Set<string> {
  const out = new Set<string>();
  for (const item of parseAllowList(list)) {
    const parsed = parseOriginHeader(item);
    if (parsed) out.add(parsed.origin);
  }
  return out;
}

function normalizePathname(raw: string): string {
  let p = raw || '/';
  if (/^https?:\/\//i.test(p)) {
    try {
      p = new URL(p).pathname || '/';
    } catch {
      p = '/';
    }
  }
  const cut = p.search(/[?#]/);
  if (cut >= 0) p = p.slice(0, cut);
  if (!p.startsWith('/')) p = `/${p}`;
  return p.toLowerCase();
}

function resolveLocalPort(localPort: unknown): number {
  const n = typeof localPort === 'number' ? localPort : Number(localPort);
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : 80;
}

/**
 * 判断一次请求的来源是否可信。纯函数：不读环境变量、不访问 req/res。
 * 返回 { allowed: true } 或 { allowed: false, status: 403, code, message }。
 */
export function evaluateRequestSource(input: RequestSourceInput = {}): RequestSourceDecision {
  // 1) Host 校验（对所有请求生效：DNS rebinding 防护先于一切业务逻辑）。
  const rawHost = typeof input.host === 'string' ? input.host : '';
  if (!rawHost.trim()) return reject('host_missing', '缺少 Host 请求头');
  const host = parseHostHeader(rawHost);
  if (!host) return reject('host_malformed', 'Host 请求头格式非法');
  const entries = allowedHostEntries(input.allowedHosts);
  const actualPort = resolveLocalPort(input.localPort);
  const headerPort = host.port ?? 80;
  const explicitlyAllowed = entries.some((entry) => {
    if (entry.hostname !== host.hostname) return false;
    // 配置不带端口：该主机名的任意端口均放行；配置带端口：Host 端口（省略按 80）必须一致。
    return entry.port === undefined || entry.port === headerPort;
  });
  if (!explicitlyAllowed) {
    if (!LOOPBACK_HOST_SET.has(host.hostname)) {
      return reject('host_not_allowed', '请求 Host 不在允许范围内（仅允许本机回环地址；可用 STARUP_ALLOWED_HOSTS 追加）');
    }
    if (host.port !== undefined) {
      if (host.port !== actualPort) {
        return reject('host_port_mismatch', '请求 Host 端口与实际服务端口不一致');
      }
    } else if (actualPort !== 80) {
      return reject('host_port_mismatch', '请求 Host 未带端口，但服务不在默认 80 端口');
    }
  }

  // 2) Origin / Sec-Fetch-Site 只对 /api/* 全部请求及非 GET/HEAD 请求生效。
  const method = String(input.method || 'GET').toUpperCase();
  const pathname = normalizePathname(String(input.path || '/'));
  const isApi = pathname === '/api' || pathname.startsWith('/api/');
  const requiresSourceCheck = isApi || (method !== 'GET' && method !== 'HEAD');
  if (!requiresSourceCheck) return { allowed: true };

  // 3) Origin：缺失放行；回环来源任意端口放行；配置白名单或与 allowedHosts 同主机放行；其余拒绝。
  const originRaw = typeof input.origin === 'string' ? input.origin.trim() : '';
  if (originRaw) {
    const origin = parseOriginHeader(originRaw);
    if (!origin) return reject('origin_malformed', 'Origin 请求头格式非法');
    const loopback = LOOPBACK_HOST_SET.has(origin.hostname);
    const configured =
      allowedOriginSet(input.allowedOrigins).has(origin.origin) ||
      entries.some((entry) => {
        if (entry.hostname !== origin.hostname) return false;
        return entry.port === undefined || entry.port === origin.port;
      });
    if (!loopback && !configured) {
      return reject('origin_not_allowed', '不允许的跨来源请求（仅允许本机回环来源；可用 STARUP_ALLOWED_ORIGINS 追加）');
    }
  }

  // 4) Sec-Fetch-Site：缺失 / same-origin / same-site / none 放行，cross-site 或未知取值拒绝。
  const siteRaw = typeof input.secFetchSite === 'string' ? input.secFetchSite.trim().toLowerCase() : '';
  if (siteRaw) {
    const tokens = siteRaw
      .split(',')
      .map((t) => t.trim())
      .filter(Boolean);
    if (tokens.includes('cross-site')) {
      return reject('sec_fetch_site_cross_site', '拒绝跨站请求（Sec-Fetch-Site: cross-site）');
    }
    if (!tokens.length || tokens.some((t) => !ALLOWED_FETCH_SITES.has(t))) {
      return reject('sec_fetch_site_invalid', `不支持的 Sec-Fetch-Site 取值：${siteRaw.slice(0, 40)}`);
    }
  }
  return { allowed: true };
}

function requestPathname(req: any): string {
  const raw = typeof req?.originalUrl === 'string' ? req.originalUrl : typeof req?.url === 'string' ? req.url : '/';
  return raw;
}

export interface HostOriginGuardOptions {
  /** 追加允许的 Host（数组或逗号分隔字符串）。 */
  allowedHosts?: readonly string[] | string;
  /** 追加允许的 Origin（数组或逗号分隔字符串）。 */
  allowedOrigins?: readonly string[] | string;
  /** 环境变量来源，默认 process.env；合并 STARUP_ALLOWED_HOSTS / STARUP_ALLOWED_ORIGINS。 */
  env?: Record<string, string | undefined>;
}

/**
 * 创建 Express 来源守卫中间件。白名单在创建时一次性解析（env 与显式选项合并），
 * 之后每个请求仅做纯函数判断；拒绝时返回 403 JSON `{ error, code }`。
 */
export function createHostOriginGuard(
  options: HostOriginGuardOptions = {}
): (req: any, res: any, next: any) => void {
  const env = options.env ?? process.env;
  const hosts = [...parseAllowList(options.allowedHosts), ...parseAllowList(env[ALLOWED_HOSTS_ENV])];
  const origins = [...parseAllowList(options.allowedOrigins), ...parseAllowList(env[ALLOWED_ORIGINS_ENV])];
  return function hostOriginGuard(req: any, res: any, next: any): void {
    const headers = req?.headers || {};
    const decision = evaluateRequestSource({
      method: req?.method,
      path: requestPathname(req),
      host: headers.host,
      origin: headers.origin,
      secFetchSite: headers['sec-fetch-site'],
      localPort: req?.socket?.localPort,
      allowedHosts: hosts,
      allowedOrigins: origins,
    });
    if (decision.allowed) {
      next();
      return;
    }
    res.status(decision.status || 403).json({ error: decision.message || '请求来源不被允许', code: decision.code });
  };
}
