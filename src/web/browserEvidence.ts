/**
 * StarUp 2.6 浏览器验收证据：使用本机已安装的 Chrome / Edge（无头模式）+ Chrome DevTools Protocol 采集
 * 真实页面截图、控制台错误、运行时异常、网络失败与 4xx/5xx 响应，作为验收单的只读证据。
 *
 * 不引入 Playwright 等新依赖：Node 22 自带 WebSocket，直接走 CDP。浏览器不可用时返回清晰错误，
 * 不影响任务本身；证据截图保存在数据目录 evidence/<taskId>/ 下，不写入工作区仓库。
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawn, ChildProcess } from 'child_process';
import { randomUUID } from 'crypto';
import { BadRequestError } from './types';

export interface BrowserNetworkFailure {
  url: string;
  status?: number;
  error?: string;
  type?: string;
}

export interface BrowserEvidence {
  id: string;
  taskId: string;
  stepId: string | null;
  url: string;
  finalUrl: string;
  title: string;
  status: 'passed' | 'failed';
  screenshotFile: string | null;
  consoleErrors: string[];
  networkFailures: BrowserNetworkFailure[];
  error: string | null;
  createdAt: number;
}

export interface BrowserEvidenceRepository {
  insertBrowserEvidence(evidence: BrowserEvidence): void;
  listBrowserEvidenceByTask(taskId: string): BrowserEvidence[];
  getBrowserEvidence(id: string): BrowserEvidence | null;
}

export interface CaptureBrowserEvidenceInput {
  taskId: string;
  stepId?: string | null;
  url: string;
  waitMs?: number;
  fullPage?: boolean;
  timeoutMs?: number;
}

export interface BrowserCaptureResult {
  finalUrl: string;
  title: string;
  screenshotPng: Buffer;
  consoleErrors: string[];
  networkFailures: BrowserNetworkFailure[];
  viewport: { width: number; height: number };
}

const MAX_CONSOLE_ERRORS = 40;
const MAX_NETWORK_FAILURES = 40;
const MAX_TEXT_CHARS = 600;

export function validateEvidenceUrl(raw: unknown): string {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (!text) throw new BadRequestError('缺少要验收的页面地址 url');
  if (text.length > 2048) throw new BadRequestError('页面地址过长（最多 2048 字符）');
  let parsed: URL;
  try {
    parsed = new URL(text);
  } catch {
    throw new BadRequestError('页面地址不是合法 URL，请包含 http:// 或 https://');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new BadRequestError('浏览器验收只支持 http/https 地址');
  }
  return parsed.toString();
}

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

class CdpClient {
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
      const res = await fetch(url);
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

function killTree(proc: ChildProcess): void {
  try {
    if (proc.pid && process.platform === 'win32') {
      spawn('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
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

/**
 * 启动无头浏览器采集页面证据。调用方负责关闭返回的 cleanup（或使用 captureBrowserEvidence 封装）。
 */
export async function capturePageWithBrowser(url: string, opts: { waitMs?: number; fullPage?: boolean; timeoutMs?: number } = {}): Promise<BrowserCaptureResult> {
  const exe = findBrowserExecutable();
  if (!exe) {
    throw new Error('本机未找到 Chrome / Edge / Chromium，无法采集浏览器证据；可通过环境变量 STARUP_BROWSER_PATH 指定浏览器可执行文件');
  }
  const timeoutMs = Math.min(60000, Math.max(8000, Number(opts.timeoutMs) || 30000));
  const waitMs = Math.min(10000, Math.max(0, Number(opts.waitMs) || 800));
  const userDataDir = path.join(os.tmpdir(), `starup-evidence-${randomUUID()}`);
  fs.mkdirSync(userDataDir, { recursive: true });
  let proc: ChildProcess | null = null;
  let client: CdpClient | null = null;
  try {
    proc = spawn(
      exe,
      [
        '--headless=new',
        '--disable-gpu',
        '--hide-scrollbars',
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-extensions',
        '--disable-background-networking',
        '--disable-component-update',
        '--disable-sync',
        '--metrics-recording-only',
        '--mute-audio',
        '--remote-debugging-port=0',
        `--user-data-dir=${userDataDir}`,
        'about:blank',
      ],
      { stdio: 'ignore', windowsHide: true }
    );
    proc.on('error', () => {
      /* 由下方超时/连接错误统一报告 */
    });
    const port = await readDevToolsPort(userDataDir, Math.min(15000, timeoutMs));
    const version = await waitForJson<{ webSocketDebuggerUrl?: string }>(`http://127.0.0.1:${port}/json/version`, Math.min(8000, timeoutMs));
    if (!version.webSocketDebuggerUrl) throw new Error('浏览器没有返回调试 WebSocket 地址');
    client = await CdpClient.connect(version.webSocketDebuggerUrl, Math.min(10000, timeoutMs));

    const consoleErrors: string[] = [];
    const networkFailures: BrowserNetworkFailure[] = [];
    const pushUnique = (list: string[], text: string) => {
      const v = clipText(text);
      if (!v) return;
      if (!list.includes(v) && list.length < MAX_CONSOLE_ERRORS) list.push(v);
    };

    const created = await client.send<{ targetId: string }>('Target.createTarget', { url: 'about:blank' });
    const attached = await client.send<{ sessionId: string }>('Target.attachToTarget', { targetId: created.targetId, flatten: true });
    const sid = attached.sessionId;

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
    const requestUrls = new Map<string, string>();
    let loaded = false;
    const loadWaiters: Array<() => void> = [];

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

    try {
      await client.send('Browser.close', {}, undefined, 3000);
    } catch {
      /* ignore */
    }
    return { finalUrl, title, screenshotPng, consoleErrors, networkFailures, viewport };
  } finally {
    client?.close();
    if (proc && !proc.killed) killTree(proc);
    await delay(150);
    try {
      // Windows 上浏览器退出可能稍慢，重试清理临时用户目录。
      let lastErr: any;
      for (let i = 0; i < 4; i++) {
        try {
          fs.rmSync(userDataDir, { recursive: true, force: true });
          lastErr = null;
          break;
        } catch (e) {
          lastErr = e;
          await delay(200);
        }
      }
      if (lastErr) {
        /* 清理失败不覆盖主错误 */
      }
    } catch {
      /* ignore */
    }
  }
}

function publicEvidencePath(taskId: string, id: string): string {
  return `evidence/${taskId}/${id}.png`;
}

/** 采集并持久化一条浏览器证据；截图文件保存在数据目录，元数据写入仓库。 */
export async function captureBrowserEvidence(
  repo: BrowserEvidenceRepository,
  dataDir: string,
  input: CaptureBrowserEvidenceInput
): Promise<BrowserEvidence> {
  const url = validateEvidenceUrl(input.url);
  if (!input.taskId) throw new BadRequestError('缺少任务 ID');
  const id = `be-${randomUUID()}`;
  const createdAt = Date.now();
  let title = '';
  let finalUrl = url;
  let screenshotFile: string | null = null;
  let consoleErrors: string[] = [];
  let networkFailures: BrowserNetworkFailure[] = [];
  let error: string | null = null;

  try {
    const result = await capturePageWithBrowser(url, { waitMs: input.waitMs, fullPage: input.fullPage, timeoutMs: input.timeoutMs });
    title = result.title;
    finalUrl = result.finalUrl;
    consoleErrors = result.consoleErrors;
    networkFailures = result.networkFailures;
    const rel = publicEvidencePath(input.taskId, id);
    const abs = path.join(dataDir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, result.screenshotPng);
    screenshotFile = rel;
  } catch (e: any) {
    error = clipText(e?.message || e || '浏览器证据采集失败', 1200);
  }

  const failed = !!error || consoleErrors.length > 0 || networkFailures.length > 0;
  const evidence: BrowserEvidence = {
    id,
    taskId: input.taskId,
    stepId: input.stepId ?? null,
    url,
    finalUrl,
    title,
    status: failed ? 'failed' : 'passed',
    screenshotFile,
    consoleErrors,
    networkFailures,
    error,
    createdAt,
  };
  repo.insertBrowserEvidence(evidence);
  return evidence;
}

export function readEvidenceScreenshot(dataDir: string, evidence: BrowserEvidence | null | undefined): Buffer | null {
  if (!evidence?.screenshotFile) return null;
  // 截图路径只允许落在数据目录 evidence/ 下，且必须等于该证据自己的固定路径，杜绝目录穿越与跨任务读取。
  const evidenceRoot = path.resolve(dataDir, 'evidence');
  const expected = path.resolve(evidenceRoot, evidence.taskId, `${evidence.id}.png`);
  const abs = path.resolve(dataDir, evidence.screenshotFile);
  if (abs !== expected || !abs.startsWith(evidenceRoot + path.sep)) return null;
  try {
    return fs.readFileSync(abs);
  } catch {
    return null;
  }
}

/** 验收单/界面使用的简短证据摘要。 */
export function evidenceSummary(evidence: BrowserEvidence): string {
  if (evidence.status === 'passed') return `页面 ${evidence.title || evidence.finalUrl} 加载正常，无控制台错误与网络失败`;
  const parts: string[] = [];
  if (evidence.error) parts.push(`采集失败：${evidence.error}`);
  if (evidence.consoleErrors.length) parts.push(`${evidence.consoleErrors.length} 个控制台/运行时错误`);
  if (evidence.networkFailures.length) parts.push(`${evidence.networkFailures.length} 个网络失败或 4xx/5xx 响应`);
  return parts.join('；') || '页面验收存在问题';
}
