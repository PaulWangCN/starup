/**
 * StarUp 无头浏览器底座：使用本机已安装的 Chrome / Edge / Chromium（无头模式）+ Chrome DevTools Protocol
 * 采集页面截图、控制台错误、网络失败，以及带请求校验的可读正文。
 *
 * 不引入 Playwright 等新依赖：Node 22 自带 WebSocket，直接走 CDP。浏览器不可用时返回清晰错误，
 * 临时用户目录写在系统临时目录下，用完即删，不写入工作区仓库。
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawn, ChildProcess } from 'child_process';
import { randomUUID } from 'crypto';

export interface BrowserNetworkFailure {
  url: string;
  status?: number;
  error?: string;
  type?: string;
}

export interface BrowserCaptureResult {
  finalUrl: string;
  title: string;
  screenshotPng: Buffer;
  consoleErrors: string[];
  networkFailures: BrowserNetworkFailure[];
  viewport: { width: number; height: number };
}

export interface BrowserCaptureOptions {
  waitMs?: number;
  fullPage?: boolean;
  timeoutMs?: number;
  /** 出网代理（如 http://127.0.0.1:7897）；不传则浏览器直连。 */
  proxyUrl?: string;
}

/** 页面正文读取结果；text 不做截断，截断由调用方按自己的上限处理。 */
export interface ReadableCaptureResult {
  finalUrl: string;
  title: string;
  text: string;
  blockedRequests: number;
}

export interface RequestValidationDecision {
  allowed: boolean;
  reason?: string;
}

export type RequestValidator = (url: string) => Promise<RequestValidationDecision>;

export interface CaptureReadableOptions {
  timeoutMs?: number;
  waitMs?: number;
  signal?: AbortSignal;
  validateRequest?: RequestValidator;
  /** 出网代理（如 http://127.0.0.1:7897）；不传则浏览器直连。 */
  proxyUrl?: string;
}

/** 找不到浏览器时的统一文案（沿用的既有提示）。 */
export const BROWSER_NOT_FOUND_MESSAGE =
  '本机未找到 Chrome / Edge / Chromium，无法采集浏览器证据；可通过环境变量 STARUP_BROWSER_PATH 指定浏览器可执行文件';

const MAX_CONSOLE_ERRORS = 40;
const MAX_NETWORK_FAILURES = 40;
const MAX_TEXT_CHARS = 600;
/** 正文安全上限：避免超大页面把整页文本塞进内存/事件流，调用方仍需自行截断。 */
const MAX_READABLE_TEXT_CHARS = 200000;

function clipText(v: unknown, max = MAX_TEXT_CHARS): string {
  const t = String(v ?? '').replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max)}…` : t;
}

/** 在常见安装位置查找 Chromium 内核浏览器；可用 STARUP_BROWSER_PATH 显式指定。 */
export function findBrowserExecutable(): string | null {
  const env = process.env.STARUP_BROWSER_PATH;
  if (env && fs.existsSync(env)) return env;
  const candidates: string[] = [];
  if (process.platform === 'win32') {
    const roots = [process.env['PROGRAMFILES'], process.env['PROGRAMFILES(X86)'], process.env['LOCALAPPDATA']].filter(Boolean) as string[];
    for (const root of roots) {
      candidates.push(path.join(root, 'Google', 'Chrome', 'Application', 'chrome.exe'));
      candidates.push(path.join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
      candidates.push(path.join(root, 'Chromium', 'Application', 'chrome.exe'));
    }
  } else if (process.platform === 'darwin') {
    candidates.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Chromium.app/Contents/MacOS/Chromium'
    );
  } else {
    candidates.push(
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/usr/bin/microsoft-edge',
      '/snap/bin/chromium'
    );
  }
  for (const p of candidates) {
    try {
      if (fs.existsSync(p)) return p;
    } catch {
      /* ignore */
    }
  }
  return null;
}

interface CdpPending {
  resolve: (value: any) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

/** 极简 CDP 客户端：Node 内置 WebSocket + JSON 帧，带调用超时与事件订阅。 */
export class CdpClient {
  private seq = 0;
  private pending = new Map<number, CdpPending>();
  private listeners: Array<(msg: any) => void> = [];
  private closed = false;

  constructor(private ws: WebSocket) {
    ws.addEventListener('message', (ev: any) => {
      let msg: any;
      try {
        msg = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString('utf8'));
      } catch {
        return;
      }
      if (msg.id && this.pending.has(msg.id)) {
        const p = this.pending.get(msg.id)!;
        this.pending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.error) p.reject(new Error(String(msg.error.message || 'CDP 调用失败')));
        else p.resolve(msg.result);
        return;
      }
      for (const fn of this.listeners) fn(msg);
    });
    ws.addEventListener('close', () => {
      this.closed = true;
      for (const [, p] of this.pending) {
        clearTimeout(p.timer);
        p.reject(new Error('浏览器调试连接已关闭'));
      }
      this.pending.clear();
    });
    ws.addEventListener('error', () => {
      /* close 事件随后触发并拒绝所有等待 */
    });
  }

  static connect(url: string, timeoutMs = 10000): Promise<CdpClient> {
    return new Promise((resolve, reject) => {
      let settled = false;
      const ws = new WebSocket(url);
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          ws.close();
        } catch {
          /* ignore */
        }
        reject(new Error('连接浏览器调试端口超时（浏览器启动过慢或被安全软件拦截）'));
      }, timeoutMs);
      ws.addEventListener(
        'open',
        () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(new CdpClient(ws));
        },
        { once: true }
      );
      ws.addEventListener(
        'error',
        () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(new Error('无法连接浏览器调试端口'));
        },
        { once: true }
      );
    });
  }

  on(fn: (msg: any) => void): void {
    this.listeners.push(fn);
  }

  send<T = any>(method: string, params: Record<string, unknown> = {}, sessionId?: string, timeoutMs = 15000): Promise<T> {
    if (this.closed) return Promise.reject(new Error('浏览器调试连接已关闭'));
    const id = ++this.seq;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`浏览器操作超时：${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
      } catch (e: any) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new Error(String(e?.message || e)));
      }
    });
  }

  close(): void {
    try {
      this.ws.close();
    } catch {
      /* ignore */
    }
  }
}

async function readDevToolsPort(userDataDir: string, timeoutMs: number): Promise<number> {
  const file = path.join(userDataDir, 'DevToolsActivePort');
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const text = fs.readFileSync(file, 'utf8');
      const first = text.split(/\r?\n/)[0]?.trim();
      const port = Number(first);
      if (port > 0 && port < 65536) return port;
    } catch {
      /* 还没写入，继续等 */
    }
    await new Promise((r) => setTimeout(r, 120));
  }
  throw new Error('浏览器没有在预期时间内开放调试端口（可能被安全策略禁用）');
}

async function waitForJson<T>(url: string, timeoutMs: number): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastErr: any;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { headers: { connection: 'close' } });
      if (res.ok) return (await res.json()) as T;
      lastErr = new Error(`HTTP ${res.status}`);
    } catch (e) {
      lastErr = e;
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`无法读取浏览器调试信息：${String((lastErr as any)?.message || lastErr || '超时')}`);
}

function delay(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** 等待 promise 落定，但最多等 ms 毫秒；超时计时器 unref，避免拖住进程退出。 */
function settleWithin(promise: Promise<unknown>, ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(() => resolve(), ms);
    if (typeof (timer as any).unref === 'function') (timer as any).unref();
    const done = () => {
      clearTimeout(timer);
      resolve();
    };
    promise.then(done, done);
  });
}

function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  const err = new Error('浏览器采集已取消');
  err.name = 'AbortError';
  throw err;
}

function killTree(proc: ChildProcess): void {
  try {
    if (proc.pid && process.platform === 'win32') {
      const killer = spawn('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      killer.on('error', () => {
        /* 忽略：浏览器可能已自行退出 */
      });
      // 不阻塞调用方进程（测试/服务）的事件循环退出。
      killer.unref();
      return;
    }
  } catch {
    /* ignore */
  }
  try {
    proc.kill();
  } catch {
    /* ignore */
  }
}

/** 等待浏览器子进程真正退出（最多 timeoutMs），避免关闭后仍残留句柄拖住事件循环。 */
function waitProcessExit(proc: ChildProcess | null, timeoutMs: number): Promise<void> {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    let timer: NodeJS.Timeout | undefined;
    const finish = () => {
      if (timer) clearTimeout(timer);
      proc.removeListener('exit', finish);
      proc.removeListener('close', finish);
      resolve();
    };
    timer = setTimeout(finish, timeoutMs);
    if (typeof (timer as any).unref === 'function') (timer as any).unref();
    proc.once('exit', finish);
    proc.once('close', finish);
  });
}

export interface BrowserSession {
  client: CdpClient;
  sid: string;
  /** 初始 about:blank 页的 targetId（供多标签会话自行 attach/关闭）。 */
  targetId: string;
  /** 关闭浏览器、落地进程并清理临时用户目录（幂等）。 */
  dispose: () => Promise<void>;
}

function browserProxyArg(proxyUrl?: string): string | null {
  const raw = String(proxyUrl ?? '').trim();
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    if (!['http:', 'https:', 'socks5:', 'socks4:'].includes(parsed.protocol)) return null;
    if (!parsed.hostname) return null;
    return `--proxy-server=${parsed.protocol}//${parsed.host}`;
  } catch {
    return null;
  }
}

export async function openBrowserSession(
  timeoutMs: number,
  signal?: AbortSignal,
  proxyUrl?: string
): Promise<BrowserSession> {
  const exe = findBrowserExecutable();
  if (!exe) throw new Error(BROWSER_NOT_FOUND_MESSAGE);
  throwIfAborted(signal);
  const userDataDir = path.join(os.tmpdir(), `starup-evidence-${randomUUID()}`);
  fs.mkdirSync(userDataDir, { recursive: true });
  let proc: ChildProcess | null = null;
  let client: CdpClient | null = null;
  let disposed = false;
  const onAbort = () => {
    try {
      client?.close();
    } catch {
      /* ignore */
    }
    if (proc && !proc.killed) killTree(proc);
  };
  signal?.addEventListener('abort', onAbort);
  const dispose = async () => {
    if (disposed) return;
    disposed = true;
    signal?.removeEventListener('abort', onAbort);
    try {
      if (client) {
        try {
          await client.send('Browser.close', {}, undefined, 3000);
        } catch {
          /* ignore */
        }
      }
    } catch {
      /* ignore */
    }
    client?.close();
    if (proc && !proc.killed) killTree(proc);
    // 等进程退出（最多 2 秒）再清理临时目录，避免退出中的浏览器仍占用文件或句柄。
    await waitProcessExit(proc, 2000);
    await delay(50);
    try {
      // Windows 上浏览器退出可能稍慢，重试清理临时用户目录。
      for (let i = 0; i < 4; i++) {
        try {
          fs.rmSync(userDataDir, { recursive: true, force: true });
          break;
        } catch {
          await delay(200);
        }
      }
    } catch {
      /* 清理失败不覆盖主错误 */
    }
  };
  try {
    const proxyArg = browserProxyArg(proxyUrl);
    proc = spawn(
      exe,
      [
        '--headless=new',
        '--disable-gpu',
        '--hide-scrollbars',
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-extensions',
        // 代理环境下 QUIC（UDP）常不可用，浏览器会卡在升级超时；强制走 TCP/HTTP(S)。
        '--disable-quic',
        '--disable-background-networking',
        '--disable-component-update',
        '--disable-sync',
        '--metrics-recording-only',
        '--mute-audio',
        '--remote-debugging-port=0',
        `--user-data-dir=${userDataDir}`,
        ...(proxyArg ? [proxyArg] : []),
        'about:blank',
      ],
      { stdio: 'ignore', windowsHide: true }
    );
    proc.on('error', () => {
      /* 由下方超时/连接错误统一报告 */
    });
    const port = await readDevToolsPort(userDataDir, Math.min(15000, timeoutMs));
    throwIfAborted(signal);
    const version = await waitForJson<{ webSocketDebuggerUrl?: string }>(`http://127.0.0.1:${port}/json/version`, Math.min(8000, timeoutMs));
    if (!version.webSocketDebuggerUrl) throw new Error('浏览器没有返回调试 WebSocket 地址');
    client = await CdpClient.connect(version.webSocketDebuggerUrl, Math.min(10000, timeoutMs));
    throwIfAborted(signal);
    const created = await client.send<{ targetId: string }>('Target.createTarget', { url: 'about:blank' });
    const attached = await client.send<{ sessionId: string }>('Target.attachToTarget', { targetId: created.targetId, flatten: true });
    return { client, sid: attached.sessionId, targetId: created.targetId, dispose };
  } catch (e) {
    await dispose();
    throw e;
  }
}

/**
 * 启动无头浏览器采集页面证据（截图 + 控制台错误 + 网络失败）。
 * 进程与临时目录由内部清理，调用方无需额外关闭。
 */
export async function capturePageWithBrowser(url: string, opts: BrowserCaptureOptions = {}): Promise<BrowserCaptureResult> {
  const timeoutMs = Math.min(60000, Math.max(8000, Number(opts.timeoutMs) || 30000));
  const waitMs = Math.min(10000, Math.max(0, Number(opts.waitMs) || 800));
  const session = await openBrowserSession(timeoutMs, undefined, opts.proxyUrl);
  const { client, sid } = session;
  try {
    const consoleErrors: string[] = [];
    const networkFailures: BrowserNetworkFailure[] = [];
    const requestUrls = new Map<string, string>();
    let loaded = false;
    const loadWaiters: Array<() => void> = [];
    const pushUnique = (list: string[], text: string) => {
      const v = clipText(text);
      if (!v) return;
      if (!list.includes(v) && list.length < MAX_CONSOLE_ERRORS) list.push(v);
    };

    client.on((msg: any) => {
      if (msg.sessionId !== sid) return;
      if (msg.method === 'Runtime.exceptionThrown') {
        const d = msg.params?.exceptionDetails;
        const text = d?.exception?.description || d?.text || '未捕获的页面异常';
        pushUnique(consoleErrors, `[exception] ${text}`);
      } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') {
        const text = (msg.params.args || [])
          .map((a: any) => a?.value ?? a?.description ?? a?.unserializableValue ?? '')
          .filter(Boolean)
          .join(' ');
        pushUnique(consoleErrors, `[console.error] ${text || '(无文本参数)'}`);
      } else if (msg.method === 'Log.entryAdded' && msg.params?.entry?.level === 'error') {
        const e = msg.params.entry;
        pushUnique(consoleErrors, `[log] ${e.text}${e.url ? ` (${e.url})` : ''}`);
      } else if (msg.method === 'Network.loadingFailed') {
        if (msg.params?.canceled) return;
        const id = msg.params?.requestId;
        const req = requestUrls.get(id) || '';
        const f: BrowserNetworkFailure = { url: clipText(req || '(未知请求)', 500), error: clipText(msg.params?.errorText || '网络请求失败', 300), type: msg.params?.type };
        if (!networkFailures.some((x) => x.url === f.url && x.error === f.error) && networkFailures.length < MAX_NETWORK_FAILURES) networkFailures.push(f);
      } else if (msg.method === 'Network.requestWillBeSent') {
        const id = msg.params?.requestId;
        if (id && requestUrls.size < 4000) requestUrls.set(id, String(msg.params?.request?.url || ''));
      } else if (msg.method === 'Network.responseReceived') {
        const r = msg.params?.response;
        if (r && Number(r.status) >= 400) {
          const f: BrowserNetworkFailure = { url: clipText(r.url, 500), status: Number(r.status), type: msg.params?.type };
          if (!networkFailures.some((x) => x.url === f.url && x.status === f.status) && networkFailures.length < MAX_NETWORK_FAILURES) networkFailures.push(f);
        }
      } else if (msg.method === 'Page.loadEventFired') {
        loaded = true;
        loadWaiters.splice(0).forEach((fn) => fn());
      }
    });

    await client.send('Page.enable', {}, sid);
    await client.send('Runtime.enable', {}, sid);
    await client.send('Log.enable', {}, sid);
    await client.send('Network.enable', {}, sid);
    const viewport = { width: 1440, height: 900 };
    try {
      await client.send('Emulation.setDeviceMetricsOverride', { ...viewport, deviceScaleFactor: 1, mobile: false }, sid);
    } catch {
      /* 某些旧版本不支持，使用默认视口 */
    }

    await client.send('Page.navigate', { url }, sid, Math.min(20000, timeoutMs));
    const loadDeadline = Date.now() + Math.min(12000, timeoutMs);
    while (!loaded && Date.now() < loadDeadline) await delay(120);
    await delay(waitMs);

    let finalUrl = url;
    let title = '';
    try {
      const info = await client.send<{ result?: { value?: any } }>(
        'Runtime.evaluate',
        { expression: 'JSON.stringify({url: location.href, title: document.title})', returnByValue: true },
        sid
      );
      const parsed = JSON.parse(String(info?.result?.value || '{}'));
      finalUrl = typeof parsed.url === 'string' && parsed.url ? parsed.url : url;
      title = typeof parsed.title === 'string' ? parsed.title : '';
    } catch {
      /* 保留初始 URL */
    }
    const shot = await client.send<{ data?: string }>('Page.captureScreenshot', { format: 'png', captureBeyondViewport: !!opts.fullPage }, sid, 20000);
    if (!shot?.data) throw new Error('浏览器没有返回截图数据');
    const screenshotPng = Buffer.from(shot.data, 'base64');
    if (screenshotPng.length < 100) throw new Error('浏览器截图数据为空');

    return { finalUrl, title, screenshotPng, consoleErrors, networkFailures, viewport };
  } finally {
    await session.dispose();
  }
}

/**
 * 请求放行闸门：把「是否允许请求某个 URL」的判定与缓存集中在一处。
 * - 未提供校验器时默认放行；
 * - 校验器返回 allowed=false 时拒绝并带上原因；
 * - 校验器抛错按拒绝处理（fail-closed），避免校验失效变成全放行；
 * - 同一 URL 在一次采集内只校验一次（重定向/重复子请求复用结论）。
 */
export class RequestGate {
  private cache = new Map<string, RequestValidationDecision>();

  constructor(private readonly validateRequest?: RequestValidator) {}

  async decide(url: string): Promise<RequestValidationDecision> {
    const key = String(url || '');
    const cached = this.cache.get(key);
    if (cached) return cached;
    let decision: RequestValidationDecision;
    if (!this.validateRequest) {
      decision = { allowed: true };
    } else {
      try {
        const res = await this.validateRequest(key);
        decision = res && res.allowed === true ? { allowed: true } : { allowed: false, reason: String(res?.reason || '未通过请求校验') };
      } catch (e: any) {
        decision = { allowed: false, reason: String(e?.message || e || '请求校验失败') };
      }
    }
    this.cache.set(key, decision);
    return decision;
  }
}

/** 主文档级别的强校验：不通过直接抛错（错误信息含被拒 URL 与原因）。 */
export async function assertRequestAllowed(url: string, validateRequest?: RequestValidator): Promise<void> {
  const decision = await new RequestGate(validateRequest).decide(url);
  if (!decision.allowed) throw new Error(`已拒绝访问 ${url}：${decision.reason || '未通过请求校验'}`);
}

const READABLE_EXPR =
  'JSON.stringify({url: location.href, title: document.title, text: (document.documentElement && document.documentElement.innerText) || (document.body && document.body.innerText) || ""})';

/**
 * 启动无头浏览器读取页面可读正文（document.documentElement.innerText）。
 * 主文档与所有子请求都会过 opts.validateRequest，被拒的子请求通过 Fetch.failRequest 拦下并计入 blockedRequests。
 * 返回文本不做业务截断（仅设 20 万字符安全上限），由调用方按需截断。
 */
export async function captureReadableWithBrowser(url: string, opts: CaptureReadableOptions = {}): Promise<ReadableCaptureResult> {
  const timeoutMs = Math.min(60000, Math.max(8000, Number(opts.timeoutMs) || 30000));
  const waitMs = Math.min(10000, Math.max(0, Number(opts.waitMs) || 800));
  const signal = opts.signal;
  throwIfAborted(signal);

  const gate = new RequestGate(opts.validateRequest);
  // 主文档先校验一次：不通过就在启动浏览器之前直接抛错。
  const mainDecision = await gate.decide(url);
  if (!mainDecision.allowed) {
    throw new Error(`已拒绝访问 ${url}：${mainDecision.reason || '未通过请求校验'}`);
  }

  const session = await openBrowserSession(timeoutMs, signal, opts.proxyUrl);
  const { client, sid } = session;
  let blockedRequests = 0;
  let loaded = false;
  let pausedChain: Promise<void> = Promise.resolve();
  try {
    const handlePaused = (requestId: string, requestUrl: string): void => {
      // 串行排队：保持 continue/fail 顺序稳定，也避免并发打爆校验器。
      pausedChain = pausedChain
        .then(async () => {
          const decision = await gate.decide(requestUrl);
          try {
            if (decision.allowed) {
              await client.send('Fetch.continueRequest', { requestId }, sid);
            } else {
              blockedRequests += 1;
              await client.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }, sid);
            }
          } catch {
            /* 请求可能已被浏览器取消，忽略 */
          }
        })
        .catch(() => {
          /* 单次拦截失败不影响整体采集 */
        });
    };

    client.on((msg: any) => {
      if (msg.sessionId !== sid) return;
      if (msg.method === 'Page.loadEventFired') {
        loaded = true;
      } else if (msg.method === 'Fetch.requestPaused') {
        const requestId = msg.params?.requestId;
        const requestUrl = String(msg.params?.request?.url || '');
        if (requestId) handlePaused(requestId, requestUrl);
      }
    });

    await client.send('Page.enable', {}, sid);
    await client.send('Runtime.enable', {}, sid);
    await client.send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] }, sid);
    throwIfAborted(signal);
    await client.send('Page.navigate', { url }, sid, Math.min(20000, timeoutMs));
    const loadDeadline = Date.now() + Math.min(12000, timeoutMs);
    while (!loaded && Date.now() < loadDeadline) {
      throwIfAborted(signal);
      await delay(120);
    }
    await delay(waitMs);
    throwIfAborted(signal);
    // 等已排队的拦截决策收敛，保证 blockedRequests 计数完整（最多等 3 秒，避免慢校验拖死导航）。
    await settleWithin(pausedChain, 3000);

    let finalUrl = url;
    let title = '';
    let text = '';
    try {
      const info = await client.send<{ result?: { value?: any } }>('Runtime.evaluate', { expression: READABLE_EXPR, returnByValue: true }, sid, Math.min(15000, timeoutMs));
      const parsed = JSON.parse(String(info?.result?.value || '{}'));
      if (typeof parsed.url === 'string' && parsed.url) finalUrl = parsed.url;
      if (typeof parsed.title === 'string') title = parsed.title;
      if (typeof parsed.text === 'string') text = parsed.text;
    } catch {
      /* 页面可能已跳转/关闭，保留初始 URL 与空正文 */
    }
    if (text.length > MAX_READABLE_TEXT_CHARS) text = text.slice(0, MAX_READABLE_TEXT_CHARS);

    return { finalUrl, title, text, blockedRequests };
  } finally {
    // 收尾：先让排队中的拦截处理收敛（最多等 2 秒），再关闭浏览器与清理临时目录。
    await settleWithin(pausedChain, 2000);
    await session.dispose();
  }
}
