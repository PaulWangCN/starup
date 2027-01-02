import * as fs from 'fs';
import * as path from 'path';
import {
  openBrowserSession,
  RequestGate,
  type BrowserSession,
  type RequestValidator,
} from './cdpBrowser';

/**
 * 面向 Web 项目验证的交互式浏览器运行时（browser 工具后端）。
 *
 * 复用 cdpBrowser 的零依赖 CDP 底座：每个会话一个标签页，支持导航、可访问性快照（ref）、
 * 点击/输入/按键/下拉/悬停、等待、页面内求值、截图、控制台与网络诊断、视口切换。
 * 安全边界：公网 http(s) 请求（含子资源）逐个过 RequestValidator；回环地址只有当前页面
 * 主动导航到 localhost/127.0.0.1/[::1] 时才放行（用于验证本地开发服务）。
 */

const MAX_SESSIONS = 4;
const MAX_REFS = 150;
const MAX_SNAPSHOT_TEXT = 12000;
const MAX_EVAL_CHARS = 20000;
const MAX_ERRORS = 40;
const MAX_WARNINGS = 20;
const MAX_NETWORK = 40;
const MAX_BLOCKED = 20;
const DEFAULT_WIDTH = 1280;
const DEFAULT_HEIGHT = 800;
const DEFAULT_NAV_LOAD_WAIT_MS = 8000;

export interface BrowserToolRuntimeOptions {
  cwd: string;
  proxyUrl?: string;
  signal?: AbortSignal;
  validateRequest?: RequestValidator;
}

export interface BrowserToolResult {
  success: boolean;
  result?: string;
  error?: string;
  metadata?: Record<string, any>;
}

interface PageState {
  name: string;
  targetId: string;
  sid: string;
  allowLocal: boolean;
  pausedChain: Promise<void>;
  loadWaiters: Array<() => void>;
  requestUrls: Map<string, string>;
  blockedUrls: Set<string>;
  errors: string[];
  warnings: string[];
  networkFailures: string[];
  httpErrors: string[];
  blocked: string[];
}

interface KeySpec {
  key: string;
  code: string;
  vk: number;
  text?: string;
}

const KEY_SPECS: Record<string, KeySpec> = {
  Enter: { key: 'Enter', code: 'Enter', vk: 13, text: '\r' },
  Tab: { key: 'Tab', code: 'Tab', vk: 9 },
  Escape: { key: 'Escape', code: 'Escape', vk: 27 },
  Backspace: { key: 'Backspace', code: 'Backspace', vk: 8 },
  Delete: { key: 'Delete', code: 'Delete', vk: 46 },
  ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', vk: 38 },
  ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', vk: 40 },
  ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', vk: 37 },
  ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', vk: 39 },
  Space: { key: ' ', code: 'Space', vk: 32, text: ' ' },
  Home: { key: 'Home', code: 'Home', vk: 36 },
  End: { key: 'End', code: 'End', vk: 35 },
  PageUp: { key: 'PageUp', code: 'PageUp', vk: 33 },
  PageDown: { key: 'PageDown', code: 'PageDown', vk: 34 },
};

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
}

/** 等待 promise 完成或超时；完成时清除超时计时器，避免遗留句柄拖住进程/测试退出。 */
function withTimeout(promise: Promise<void>, ms: number): Promise<void> {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(finish, Math.max(0, ms));
    promise.then(finish, finish);
  });
}

function clampInt(raw: unknown, fallback: number, min: number, max: number): number {
  const n = typeof raw === 'number' ? raw : Number.parseInt(String(raw ?? ''), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

function clip(text: string, max: number): string {
  const s = String(text ?? '');
  return s.length > max ? s.slice(0, max) + `…（已截断，共 ${s.length} 字符）` : s;
}

function pushCapped(list: string[], text: string, cap: number): void {
  const v = String(text ?? '').trim();
  if (!v) return;
  if (list.length >= cap) return;
  if (list[list.length - 1] === v) return;
  list.push(v);
}

function hostnameIsLoopback(host: string): boolean {
  const h = String(host || '').toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h.endsWith('.localhost') || h === '::1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h);
}

function isLoopbackUrl(url: string): boolean {
  try {
    const u = new URL(url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    return hostnameIsLoopback(u.hostname);
  } catch {
    return false;
  }
}

function normalizeNavigateUrl(raw: unknown): string {
  const text = String(raw ?? '').trim();
  if (!text) throw new Error('缺少 url：请提供要打开的 http(s) 地址。');
  if (text.length > 4096) throw new Error('url 过长（上限 4096 字符）。');
  let candidate = text;
  if (candidate.startsWith('//')) candidate = `https:${candidate}`;
  else if (!/^[a-z][a-z0-9+.-]*:/i.test(candidate)) {
    if (/^(localhost|127\.|\[::1\]|::1)(:|\/|$)/i.test(candidate)) candidate = `http://${candidate}`;
    else candidate = `https://${candidate}`;
  }
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new Error(`url 非法：${text}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`只支持 http/https 地址，收到：${parsed.protocol}`);
  }
  return parsed.href;
}

function sessionName(raw: unknown): string {
  const name = typeof raw === 'string' && raw.trim() ? raw.trim() : 'default';
  if (!/^[A-Za-z0-9_-]{1,24}$/.test(name)) {
    throw new Error('session 名称非法：仅支持 1-24 位字母、数字、下划线或连字符。');
  }
  return name;
}

function remoteText(a: any): string {
  if (!a) return '';
  if (typeof a.value === 'string') return a.value;
  if (a.value !== undefined) {
    try {
      return JSON.stringify(a.value);
    } catch {
      return String(a.value);
    }
  }
  if (a.unserializableValue) return String(a.unserializableValue);
  if (a.description) return String(a.description);
  return String(a.type || '');
}

// 在页面里复用的一组 DOM 工具函数（快照与交互共用）。
const DOM_HELPERS = `
  const __norm = (s) => String(s || '').replace(/\\s+/g, ' ').trim();
  const __visible = (el) => {
    if (!(el instanceof Element)) return false;
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none' && cs.opacity !== '0';
  };
  const __describe = (el) => {
    const tag = el.tagName.toLowerCase();
    const aria = el.getAttribute('aria-label');
    const txt = __norm(el.innerText || el.textContent).slice(0, 48);
    const ph = el.getAttribute('placeholder');
    const nm = el.getAttribute('name');
    const extra = aria || txt || ph || nm || '';
    return tag + (extra ? ' "' + extra + '"' : '');
  };
`;

const SNAPSHOT_EXPR = `(() => {
  document.querySelectorAll('[data-starup-ref]').forEach((el) => el.removeAttribute('data-starup-ref'));
  const norm = (s) => String(s || '').replace(/\\s+/g, ' ').trim();
  const visible = (el) => {
    if (!(el instanceof Element)) return false;
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none' && cs.opacity !== '0';
  };
  const nameOf = (el) => {
    const aria = el.getAttribute('aria-label');
    if (aria) return norm(aria);
    const tag = el.tagName.toLowerCase();
    if (tag === 'input' || tag === 'textarea' || tag === 'select') {
      if (el.getAttribute('placeholder')) return norm(el.getAttribute('placeholder'));
      if (el.labels && el.labels.length) { const t = norm(el.labels[0].innerText); if (t) return t; }
      if (el.getAttribute('name')) return norm(el.getAttribute('name'));
      if (el.value) return el.type === 'password' ? '••••' : norm(String(el.value)).slice(0, 40);
    }
    const txt = norm(el.innerText || el.textContent);
    if (txt) return txt.slice(0, 60);
    const title = el.getAttribute('title');
    if (title) return norm(title);
    return tag;
  };
  const selector = 'a[href],button,input:not([type=hidden]),select,textarea,[role=button],[role=link],[role=checkbox],[role=radio],[role=tab],[role=menuitem],[contenteditable=true],summary,[onclick],[tabindex]:not([tabindex="-1"])';
  const nodes = Array.from(document.querySelectorAll(selector)).filter(visible).slice(0, ${MAX_REFS});
  const refs = nodes.map((el, i) => {
    const ref = 'e' + (i + 1);
    el.setAttribute('data-starup-ref', ref);
    const tag = el.tagName.toLowerCase();
    const role = el.getAttribute('role') || tag;
    const parts = ['[' + ref + '] ' + role + ' "' + nameOf(el).replace(/"/g, "'") + '"'];
    if (tag === 'a' && el.getAttribute('href')) parts.push('href=' + String(el.getAttribute('href')).slice(0, 140));
    if (tag === 'input' || tag === 'textarea' || tag === 'select') {
      parts.push('type=' + (el.getAttribute('type') || tag));
      if (tag === 'select') parts.push('value="' + String(el.value).slice(0, 40) + '"');
      else if (el.type === 'checkbox' || el.type === 'radio') parts.push(el.checked ? 'checked' : 'unchecked');
      else if (el.type !== 'password' && el.value) parts.push('value="' + String(el.value).slice(0, 40) + '"');
      if (el.getAttribute('placeholder')) parts.push('placeholder="' + String(el.getAttribute('placeholder')).slice(0, 40) + '"');
    }
    if (el.disabled) parts.push('disabled');
    if (el.getAttribute('aria-expanded')) parts.push('expanded=' + el.getAttribute('aria-expanded'));
    if (el.getAttribute('aria-checked')) parts.push('checked=' + el.getAttribute('aria-checked'));
    return parts.join(' ');
  });
  const text = norm(document.body ? document.body.innerText : '');
  return JSON.stringify({
    url: location.href,
    title: document.title,
    readyState: document.readyState,
    refCount: refs.length,
    refs,
    text: text.slice(0, ${MAX_SNAPSHOT_TEXT}),
    textTruncated: text.length > ${MAX_SNAPSHOT_TEXT},
    totalText: text.length,
  });
})()`;

function targetPrelude(args: any, allowTextTarget = true): string {
  const ref = typeof args?.ref === 'string' ? args.ref.trim() : '';
  const selector = typeof args?.selector === 'string' ? args.selector.trim() : '';
  const text = allowTextTarget
    ? typeof args?.text === 'string'
      ? args.text
      : ''
    : typeof args?.label === 'string'
      ? args.label
      : '';
  return `
    const REF = ${JSON.stringify(ref || null)};
    const SEL = ${JSON.stringify(selector || null)};
    const TEXT = ${JSON.stringify(text || null)};
    let el = null;
    if (REF) {
      el = document.querySelector('[data-starup-ref="' + String(REF).replace(/["\\\\]/g, '') + '"]');
    } else if (SEL) {
      try { el = document.querySelector(SEL); } catch (e) { return JSON.stringify({ error: 'selector 非法：' + e.message }); }
    } else if (TEXT) {
      const nodes = Array.from(document.querySelectorAll('a,button,[role=button],[role=link],[role=tab],[role=menuitem],[role=checkbox],[role=radio],input[type=submit],input[type=button],summary,label,[onclick]'));
      const needle = TEXT.toLowerCase();
      el = nodes.find((n) => __visible(n) && (
        __norm(n.innerText || n.textContent).toLowerCase().includes(needle) ||
        String(n.getAttribute('aria-label') || '').toLowerCase().includes(needle) ||
        String(n.getAttribute('placeholder') || '').toLowerCase().includes(needle) ||
        String(n.value || '').toLowerCase().includes(needle)
      )) || null;
    } else {
      return JSON.stringify({ error: '缺少目标元素：请提供 ref（来自 snapshot）、selector 或 text。' });
    }
    if (!el) return JSON.stringify({ error: REF ? '未找到 ref=' + REF + ' 的元素：页面可能已变化，请重新 snapshot。' : SEL ? '未找到 selector 匹配的元素：' + SEL : '未找到文本包含「' + TEXT + '」的可见元素。' });
    if (el.tagName === 'LABEL') {
      const ctrl = el.control || el.querySelector('input,textarea,select,button');
      if (ctrl) el = ctrl;
    }
    if (!__visible(el)) return JSON.stringify({ error: '目标元素存在但不可见：' + __describe(el) });
  `;
}

/** 未声明 favicon 的站点会自然产生 /favicon.ico 404，不应当成页面缺陷反复打断验证。 */
function isFaviconNoise(rawUrl: unknown): boolean {
  const text = typeof rawUrl === 'string' ? rawUrl : '';
  if (!text) return false;
  try {
    return /\/favicon\.ico$/i.test(new URL(text).pathname);
  } catch {
    return /\/favicon\.ico(\?|#|$)/i.test(text);
  }
}

function buildKeySpec(raw: unknown): KeySpec {
  const name = String(raw ?? '').trim();
  if (!name) throw new Error('缺少 key：请提供按键名（如 Enter、Tab、Escape）或单个字符。');
  const known = KEY_SPECS[name] || KEY_SPECS[name.charAt(0).toUpperCase() + name.slice(1)];
  if (known) return known;
  if (name.length === 1) {
    const ch = name;
    let code = '';
    if (/[a-z]/i.test(ch)) code = 'Key' + ch.toUpperCase();
    else if (/[0-9]/.test(ch)) code = 'Digit' + ch;
    const vk = ch.toUpperCase().charCodeAt(0);
    return { key: ch, code, vk, text: ch };
  }
  throw new Error(`不支持的按键：${name}。支持 ${Object.keys(KEY_SPECS).join(' / ')} 或单个字符。`);
}

export class BrowserToolRuntime {
  private readonly opts: BrowserToolRuntimeOptions;
  private readonly gate: RequestGate;
  private browser: BrowserSession | null = null;
  private starting: Promise<BrowserSession> | null = null;
  private clientHandler: ((msg: any) => void) | null = null;
  private readonly pages = new Map<string, PageState>();
  private initialPageUnused = false;
  private closed = false;
  private readonly onAbort = () => {
    void this.closeAll();
  };

  constructor(opts: BrowserToolRuntimeOptions) {
    this.opts = opts;
    this.gate = new RequestGate(opts.validateRequest);
    opts.signal?.addEventListener('abort', this.onAbort);
  }

  async execute(args: any): Promise<BrowserToolResult> {
    try {
      if (this.closed) return { success: false, error: '本次运行已结束，浏览器已关闭。' };
      const action = String(args?.action ?? '').trim().toLowerCase();
      if (!action) {
        return { success: false, error: '缺少 action：支持 navigate / snapshot / click / type / press / select / hover / wait / evaluate / screenshot / console / resize / close。' };
      }
      const name = sessionName(args?.session);
      switch (action) {
        case 'navigate':
          return await this.navigate(name, args);
        case 'snapshot':
          return await this.snapshot(name);
        case 'click':
          return await this.click(name, args);
        case 'type':
          return await this.type(name, args);
        case 'press':
          return await this.press(name, args);
        case 'select':
          return await this.select(name, args);
        case 'hover':
          return await this.hover(name, args);
        case 'wait':
          return await this.wait(name, args);
        case 'evaluate':
          return await this.evaluate(name, args);
        case 'screenshot':
          return await this.screenshot(name, args);
        case 'console':
          return this.console(name, args);
        case 'resize':
          return await this.resize(name, args);
        case 'close':
          return await this.close(name);
        default:
          return {
            success: false,
            error: `未知 action：${action}。支持 navigate / snapshot / click / type / press / select / hover / wait / evaluate / screenshot / console / resize / close。`,
          };
      }
    } catch (e: any) {
      return { success: false, error: `browser 执行失败：${e?.message || e}` };
    }
  }

  private get client() {
    if (!this.browser) throw new Error('浏览器尚未启动。');
    return this.browser.client;
  }

  private async ensureBrowser(): Promise<BrowserSession> {
    if (this.browser) return this.browser;
    if (this.starting) return this.starting;
    if (this.closed) throw new Error('本次运行已结束，浏览器已关闭。');
    this.starting = openBrowserSession(20000, this.opts.signal, this.opts.proxyUrl)
      .then((session) => {
        if (this.closed) {
          void session.dispose();
          throw new Error('本次运行已结束，浏览器已关闭。');
        }
        this.browser = session;
        this.initialPageUnused = true;
        this.clientHandler = (msg: any) => this.onClientEvent(msg);
        session.client.on(this.clientHandler);
        return session;
      })
      .finally(() => {
        this.starting = null;
      });
    return this.starting;
  }

  private pageByName(name: string): PageState {
    const page = this.pages.get(name);
    if (!page) {
      throw new Error(`会话「${name}」尚未打开页面：请先 browser{action:"navigate", session:"${name}", url:"..."}。`);
    }
    return page;
  }

  private async ensurePage(name: string): Promise<PageState> {
    const existing = this.pages.get(name);
    if (existing) return existing;
    if (this.pages.size >= MAX_SESSIONS) {
      throw new Error(`同时最多 ${MAX_SESSIONS} 个浏览器会话，请先 close 不用的会话。`);
    }
    const session = await this.ensureBrowser();
    const client = session.client;
    let targetId: string;
    let sid: string;
    if (this.initialPageUnused) {
      this.initialPageUnused = false;
      targetId = session.targetId;
      sid = session.sid;
    } else {
      const created = await client.send<{ targetId: string }>('Target.createTarget', { url: 'about:blank' });
      const attached = await client.send<{ sessionId: string }>('Target.attachToTarget', { targetId: created.targetId, flatten: true });
      targetId = created.targetId;
      sid = attached.sessionId;
    }
    const page: PageState = {
      name,
      targetId,
      sid,
      allowLocal: false,
      pausedChain: Promise.resolve(),
      loadWaiters: [],
      requestUrls: new Map(),
      blockedUrls: new Set(),
      errors: [],
      warnings: [],
      networkFailures: [],
      httpErrors: [],
      blocked: [],
    };
    try {
      await client.send('Page.enable', {}, sid);
      await client.send('Runtime.enable', {}, sid);
      await client.send('Log.enable', {}, sid);
      await client.send('Network.enable', {}, sid);
      await client.send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] }, sid);
      await client.send(
        'Emulation.setDeviceMetricsOverride',
        { width: DEFAULT_WIDTH, height: DEFAULT_HEIGHT, deviceScaleFactor: 1, mobile: false },
        sid
      );
    } catch (e) {
      try {
        await client.send('Target.closeTarget', { targetId });
      } catch {
        /* ignore */
      }
      throw e;
    }
    this.pages.set(name, page);
    return page;
  }

  private onClientEvent(msg: any): void {
    if (!msg || typeof msg.method !== 'string') return;
    let page: PageState | undefined;
    for (const p of this.pages.values()) {
      if (p.sid === msg.sessionId) {
        page = p;
        break;
      }
    }
    if (!page) return;
    const params = msg.params || {};
    switch (msg.method) {
      case 'Fetch.requestPaused': {
        const target = page;
        target.pausedChain = target.pausedChain
          .then(() => this.onRequestPaused(target, params))
          .catch(() => {
            /* 拦截失败不应中断事件流 */
          });
        return;
      }
      case 'Page.loadEventFired': {
        const waiters = page.loadWaiters.splice(0);
        for (const resolve of waiters) {
          try {
            resolve();
          } catch {
            /* ignore */
          }
        }
        return;
      }
      case 'Page.javascriptDialogOpening': {
        const type = String(params.type || 'dialog');
        const message = String(params.message || '').slice(0, 200);
        pushCapped(page.warnings, `[dialog] 自动确认页面弹窗（${type}）：${message}`, MAX_WARNINGS);
        void this.client.send('Page.handleJavaScriptDialog', { accept: true }, page.sid).catch(() => {
          /* ignore */
        });
        return;
      }
      case 'Runtime.consoleAPICalled': {
        const type = String(params.type || '');
        const text = (Array.isArray(params.args) ? params.args : []).map(remoteText).join(' ');
        if (!text) return;
        if (type === 'error') pushCapped(page.errors, `[console.error] ${clip(text, 500)}`, MAX_ERRORS);
        else if (type === 'warning') pushCapped(page.warnings, `[console.warn] ${clip(text, 500)}`, MAX_WARNINGS);
        return;
      }
      case 'Runtime.exceptionThrown': {
        const d = params.exceptionDetails;
        const text = d?.exception?.description || d?.text || '未捕获的页面异常';
        pushCapped(page.errors, `[exception] ${clip(String(text), 500)}`, MAX_ERRORS);
        return;
      }
      case 'Log.entryAdded': {
        const entry = params.entry || {};
        const level = String(entry.level || '');
        if (level !== 'error' && level !== 'warning') return;
        if (isFaviconNoise(entry.url)) return;
        const text = `${entry.text || ''}${entry.url ? ` (${entry.url})` : ''}`;
        if (level === 'error') pushCapped(page.errors, `[log] ${clip(text, 500)}`, MAX_ERRORS);
        else pushCapped(page.warnings, `[log] ${clip(text, 500)}`, MAX_WARNINGS);
        return;
      }
      case 'Network.requestWillBeSent': {
        const requestId = String(params.requestId || '');
        const url = String(params.request?.url || '');
        if (requestId && url) {
          if (page.requestUrls.size > 400) page.requestUrls.clear();
          page.requestUrls.set(requestId, url);
        }
        return;
      }
      case 'Network.loadingFailed': {
        if (params.canceled) return;
        const errorText = String(params.errorText || '');
        if (errorText === 'net::ERR_ABORTED') return;
        const url = page.requestUrls.get(String(params.requestId || '')) || '';
        if (isFaviconNoise(url)) return;
        if (errorText === 'net::ERR_BLOCKED_BY_CLIENT' && url && page.blockedUrls.has(url)) return;
        const text = url ? `加载失败：${url}（${errorText}）` : `加载失败（${errorText}）`;
        pushCapped(page.networkFailures, clip(text, 500), MAX_NETWORK);
        return;
      }
      case 'Network.responseReceived': {
        const status = Number(params.response?.status || 0);
        const url = String(params.response?.url || '');
        if (status >= 400 && url && !/^data:/i.test(url) && !isFaviconNoise(url)) {
          pushCapped(page.httpErrors, `HTTP ${status}：${url}`, MAX_NETWORK);
        }
        return;
      }
      default:
        return;
    }
  }

  private async onRequestPaused(page: PageState, params: any): Promise<void> {
    const requestId = String(params.requestId || '');
    const url = String(params.request?.url || '');
    if (!requestId) return;
    let allow = true;
    if (/^https?:/i.test(url)) {
      if (isLoopbackUrl(url)) {
        allow = page.allowLocal;
        if (!allow) {
          page.blockedUrls.add(url);
          pushCapped(page.blocked, `已拦截回环地址：${url}（仅当本页导航到 localhost/127.0.0.1 时放行）`, MAX_BLOCKED);
        }
      } else {
        const decision = await this.gate.decide(url);
        allow = decision.allowed;
        if (!allow) {
          page.blockedUrls.add(url);
          pushCapped(page.blocked, `已拦截：${url}（${decision.reason || '未通过请求校验'}）`, MAX_BLOCKED);
        }
      }
    }
    try {
      if (allow) await this.client.send('Fetch.continueRequest', { requestId }, page.sid);
      else await this.client.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }, page.sid);
    } catch {
      /* 页面已关闭或请求已结束时忽略 */
    }
  }

  private async evaluateRaw(page: PageState, expression: string, timeoutMs = 15000): Promise<{ value: any; exception?: string }> {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const res = await this.client.send<any>(
          'Runtime.evaluate',
          { expression, returnByValue: true, awaitPromise: true, userGesture: true },
          page.sid,
          timeoutMs
        );
        if (res?.exceptionDetails) {
          const d = res.exceptionDetails;
          return { value: undefined, exception: String(d?.exception?.description || d?.text || '页面脚本异常') };
        }
        return { value: res?.result?.value };
      } catch (e: any) {
        const msg = String(e?.message || e);
        if (attempt < 2 && /context was destroyed|Cannot find context|cannot find context|Execution context/i.test(msg)) {
          await delay(300);
          continue;
        }
        throw e;
      }
    }
    return { value: undefined, exception: '页面脚本执行失败' };
  }

  private async evalJson(page: PageState, expression: string, timeoutMs = 15000): Promise<any> {
    const res = await this.evaluateRaw(page, expression, timeoutMs);
    if (res.exception) throw new Error(clip(res.exception, 800));
    if (typeof res.value !== 'string') {
      if (res.value === undefined) return undefined;
      return res.value;
    }
    try {
      return JSON.parse(res.value);
    } catch {
      throw new Error(`页面脚本返回了无法解析的内容：${clip(res.value, 300)}`);
    }
  }

  private async pageSummary(page: PageState): Promise<{ url: string; title: string; readyState: string; text: string }> {
    const expr = `JSON.stringify({ url: location.href, title: document.title, readyState: document.readyState, text: (document.body ? document.body.innerText : '').replace(/\\s+/g, ' ').trim() })`;
    try {
      const info = await this.evalJson(page, expr, 5000);
      return {
        url: String(info?.url || ''),
        title: String(info?.title || ''),
        readyState: String(info?.readyState || ''),
        text: String(info?.text || ''),
      };
    } catch {
      return { url: '', title: '', readyState: '', text: '' };
    }
  }

  private diagnosticsCounts(page: PageState): string {
    return `错误 ${page.errors.length} · 警告 ${page.warnings.length} · 网络失败 ${page.networkFailures.length} · HTTP 错误 ${page.httpErrors.length} · 被拦截 ${page.blocked.length}`;
  }

  private async navigate(name: string, args: any): Promise<BrowserToolResult> {
    const rawUrl = String(args?.url ?? '').trim();
    if (!rawUrl) return { success: false, error: '缺少 url：请提供要打开的页面地址。' };
    if (/^(javascript|data|file|chrome|devtools):/i.test(rawUrl)) {
      return { success: false, error: 'navigate 只支持 http/https 地址（不支持 javascript:/data:/file:/chrome:）。' };
    }
    const url = normalizeNavigateUrl(rawUrl);
    const loopback = isLoopbackUrl(url);
    if (!loopback) {
      const decision = await this.gate.decide(url);
      if (!decision.allowed) {
        return { success: false, error: `已拒绝访问 ${url}：${decision.reason || '未通过请求校验'}` };
      }
    }
    const waitMs = clampInt(args?.waitMs, 500, 0, 10000);
    const page = await this.ensurePage(name);
    page.allowLocal = loopback;
    page.requestUrls.clear();
    page.blockedUrls.clear();
    let loadResolved = false;
    const loadPromise = new Promise<void>((resolve) => {
      page.loadWaiters.push(() => {
        loadResolved = true;
        resolve();
      });
    });
    let nav: { errorText?: string } | null = null;
    let navTimedOut = false;
    try {
      nav = await this.client.send<{ errorText?: string }>(
        'Page.navigate',
        { url },
        page.sid,
        clampInt(args?.timeoutMs, 15000, 1000, 60000)
      );
    } catch (e: any) {
      // 慢站点/代理下 Page.navigate 的 CDP 响应可能晚于页面本身开始导航：不直接判失败，
      // 继续用 load 等待与 snapshot 判断页面实际状态（截图/等待由调用方按需继续）。
      if (!/超时/.test(String(e?.message || e))) throw e;
      navTimedOut = true;
    }
    if (nav?.errorText) {
      return { success: false, error: `导航失败：${nav.errorText}（${url}）` };
    }
    // 等 load 事件；单页应用/慢资源最多等 8 秒后回退，仍继续交给后续 wait/snapshot 判断。
    await withTimeout(loadPromise, DEFAULT_NAV_LOAD_WAIT_MS);
    if (!loadResolved) {
      // load 事件可能晚到；不阻断，仅等待固定时间。
    }
    if (waitMs > 0) await delay(waitMs);
    const info = await this.pageSummary(page);
    const preview = info.text ? clip(info.text, 600) : '（暂无可见文本）';
    const text = [
      `已导航：${info.url || url}`,
      `标题：${info.title || '（无）'} · readyState=${info.readyState || '未知'}${loadResolved ? '' : '（未等到 load 事件，可用 wait 或 snapshot 继续确认）'}${navTimedOut ? '（导航响应超时，页面可能仍在加载）' : ''}`,
      `诊断：${this.diagnosticsCounts(page)}`,
      `页面正文（前 600 字）：`,
      preview,
    ].join('\n');
    return { success: true, result: text, metadata: { action: 'navigate', session: name, url: info.url || url, title: info.title } };
  }

  private async snapshot(name: string): Promise<BrowserToolResult> {
    const page = this.pageByName(name);
    const data = await this.evalJson(page, SNAPSHOT_EXPR, 15000);
    const lines: string[] = [];
    lines.push(`URL：${data?.url || ''}`);
    lines.push(`标题：${data?.title || '（无）'} · readyState=${data?.readyState || '未知'}`);
    lines.push(`可交互元素：${Math.max(0, Number(data?.refCount) || 0)} 个（ref 仅在下一次 snapshot 前有效）`);
    for (const line of Array.isArray(data?.refs) ? data.refs : []) lines.push(String(line));
    lines.push(`页面正文（共 ${Number(data?.totalText) || 0} 字${data?.textTruncated ? `，已截断为前 ${MAX_SNAPSHOT_TEXT} 字` : ''}）：`);
    lines.push(String(data?.text || '（暂无可见文本）'));
    const result = lines.join('\n');
    return {
      success: true,
      result,
      metadata: { action: 'snapshot', session: name, url: data?.url, title: data?.title, refCount: data?.refCount || 0 },
    };
  }

  private async click(name: string, args: any): Promise<BrowserToolResult> {
    const page = this.pageByName(name);
    const expr = `(() => { ${DOM_HELPERS} ${targetPrelude(args)}
      el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      const r = el.getBoundingClientRect();
      const x = Math.min(Math.max(0, window.innerWidth - 1), Math.max(0, r.left + r.width / 2));
      const y = Math.min(Math.max(0, window.innerHeight - 1), Math.max(0, r.top + r.height / 2));
      return JSON.stringify({ x, y, width: r.width, height: r.height, label: __describe(el) });
    })()`;
    const hit = await this.evalJson(page, expr, 8000);
    if (hit?.error) return { success: false, error: String(hit.error) };
    const x = Number(hit.x);
    const y = Number(hit.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return { success: false, error: '无法计算目标元素坐标。' };
    let navigated = false;
    const navWait = new Promise<void>((resolve) => {
      page.loadWaiters.push(() => {
        navigated = true;
        resolve();
      });
    });
    const sid = page.sid;
    await this.client.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none' }, sid);
    await this.client.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 }, sid);
    await this.client.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 }, sid);
    await withTimeout(navWait, 900);
    await delay(navigated ? 250 : 150);
    const info = await this.pageSummary(page);
    return {
      success: true,
      result: `已点击 ${hit.label || '目标元素'}（${Math.round(x)},${Math.round(y)}）${navigated ? '，页面已触发导航' : ''}。\n当前 URL：${info.url || '（未知）'} · 标题：${info.title || '（无）'}\n诊断：${this.diagnosticsCounts(page)}`,
      metadata: { action: 'click', session: name, navigated, url: info.url },
    };
  }

  private async hover(name: string, args: any): Promise<BrowserToolResult> {
    const page = this.pageByName(name);
    const expr = `(() => { ${DOM_HELPERS} ${targetPrelude(args)}
      el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      const r = el.getBoundingClientRect();
      const x = Math.min(Math.max(0, window.innerWidth - 1), Math.max(0, r.left + r.width / 2));
      const y = Math.min(Math.max(0, window.innerHeight - 1), Math.max(0, r.top + r.height / 2));
      return JSON.stringify({ x, y, label: __describe(el) });
    })()`;
    const hit = await this.evalJson(page, expr, 8000);
    if (hit?.error) return { success: false, error: String(hit.error) };
    await this.client.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: Number(hit.x), y: Number(hit.y) }, page.sid);
    await delay(120);
    return {
      success: true,
      result: `已悬停在 ${hit.label || '目标元素'} 上（${Math.round(Number(hit.x))},${Math.round(Number(hit.y))}）。`,
      metadata: { action: 'hover', session: name },
    };
  }

  private async type(name: string, args: any): Promise<BrowserToolResult> {
    const page = this.pageByName(name);
    const text = typeof args?.text === 'string' ? args.text : args?.text === undefined ? '' : String(args.text);
    if (text.length > 20000) return { success: false, error: 'text 过长（上限 20000 字符）。' };
    // 兼容 value 别名（一些模型习惯用 value 表示输入文本）。
    const finalText = text === '' && typeof args?.value === 'string' ? args.value : text;
    const clear = args?.clear !== false;
    const expr = `(() => { ${DOM_HELPERS} ${targetPrelude(args, false)}
      const tag = el.tagName.toLowerCase();
      if (!(tag === 'input' || tag === 'textarea' || tag === 'select' || el.isContentEditable)) {
        return JSON.stringify({ error: '目标元素不是可输入控件：' + __describe(el) });
      }
      if (tag === 'input' && (el.type === 'checkbox' || el.type === 'radio' || el.type === 'button' || el.type === 'submit' || el.type === 'file')) {
        return JSON.stringify({ error: '目标 input 类型不支持输入：' + el.type });
      }
      el.focus();
      if (${clear ? 'true' : 'false'}) {
        if (el.isContentEditable) {
          const range = document.createRange();
          range.selectNodeContents(el);
          const sel = window.getSelection();
          sel.removeAllRanges();
          sel.addRange(range);
        } else if (typeof el.select === 'function') {
          el.select();
        }
      }
      return JSON.stringify({ label: __describe(el), tag, type: String(el.getAttribute('type') || '').toLowerCase(), editable: el.isContentEditable === true });
    })()`;
    const hit = await this.evalJson(page, expr, 8000);
    if (hit?.error) return { success: false, error: String(hit.error) };
    if (finalText.length > 0) {
      await this.client.send('Input.insertText', { text: finalText }, page.sid);
    } else if (clear) {
      // 空文本 + 替换 = 清空选区。
      await this.client.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8, nativeVirtualKeyCode: 8 }, page.sid);
      await this.client.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8, nativeVirtualKeyCode: 8 }, page.sid);
    }
    await delay(120);
    const masked = hit.type === 'password' || /password/i.test(String(hit.label || ''));
    const what = masked ? `已向 ${hit.label} 输入 ${finalText.length} 个字符（内容已隐藏）` : `已向 ${hit.label} 输入 "${clip(finalText, 200)}"`;
    return {
      success: true,
      result: `${what}${clear ? '（先替换原有内容）' : '（追加在末尾）'}。`,
      metadata: { action: 'type', session: name, length: finalText.length, clear },
    };
  }

  private async press(name: string, args: any): Promise<BrowserToolResult> {
    const page = this.pageByName(name);
    const spec = buildKeySpec(args?.key);
    const hasTarget = typeof args?.ref === 'string' || typeof args?.selector === 'string' || typeof args?.text === 'string';
    if (hasTarget) {
      const focusExpr = `(() => { ${DOM_HELPERS} ${targetPrelude(args)} el.focus(); return JSON.stringify({ ok: true, label: __describe(el) }); })()`;
      const focused = await this.evalJson(page, focusExpr, 8000);
      if (focused?.error) return { success: false, error: String(focused.error) };
    }
    const base = { key: spec.key, code: spec.code, windowsVirtualKeyCode: spec.vk, nativeVirtualKeyCode: spec.vk };
    const down: any = { type: spec.text !== undefined ? 'keyDown' : 'rawKeyDown', ...base };
    if (spec.text !== undefined) down.text = spec.text;
    await this.client.send('Input.dispatchKeyEvent', down, page.sid);
    await this.client.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base }, page.sid);
    await delay(180);
    const info = await this.pageSummary(page);
    return {
      success: true,
      result: `已按键 ${spec.key === ' ' ? 'Space' : spec.key}。当前 URL：${info.url || '（未知）'} · 诊断：${this.diagnosticsCounts(page)}`,
      metadata: { action: 'press', session: name, key: spec.key },
    };
  }

  private async select(name: string, args: any): Promise<BrowserToolResult> {
    const page = this.pageByName(name);
    const value = typeof args?.value === 'string' ? args.value : '';
    if (value === '') return { success: false, error: '缺少 value：请提供要选择的 option 值或显示文本。' };
    const expr = `(() => { ${DOM_HELPERS} ${targetPrelude(args)}
      if (el.tagName.toLowerCase() !== 'select') return JSON.stringify({ error: '目标元素不是 select：' + __describe(el) });
      const wanted = ${JSON.stringify(value)};
      const options = Array.from(el.options);
      const matched = options.find((o) => o.value === wanted || __norm(o.label || o.textContent) === wanted || __norm(o.textContent) === wanted)
        || options.find((o) => o.value === wanted || __norm(o.textContent).includes(wanted));
      if (!matched) {
        return JSON.stringify({ error: '未找到选项「' + wanted + '」，可选值：' + options.slice(0, 20).map((o) => o.value + '=' + __norm(o.textContent)).join(' | ') });
      }
      const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set;
      setter.call(el, matched.value);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return JSON.stringify({ label: __describe(el), value: el.value, text: __norm(matched.textContent) });
    })()`;
    const res = await this.evalJson(page, expr, 8000);
    if (res?.error) return { success: false, error: String(res.error) };
    return {
      success: true,
      result: `已选择 ${res.label}: value="${res.value}"（显示「${res.text}」）。`,
      metadata: { action: 'select', session: name, value: res.value },
    };
  }

  private async wait(name: string, args: any): Promise<BrowserToolResult> {
    const page = this.pageByName(name);
    const msRaw = args?.ms;
    if (msRaw !== undefined && msRaw !== null && msRaw !== '') {
      const ms = clampInt(msRaw, 500, 0, 60000);
      await delay(ms);
      const info = await this.pageSummary(page);
      return {
        success: true,
        result: `已等待 ${ms}ms。当前 URL：${info.url || '（未知）'} · readyState=${info.readyState || '未知'}`,
        metadata: { action: 'wait', session: name, waitedMs: ms },
      };
    }
    const selector = typeof args?.selector === 'string' ? args.selector.trim() : '';
    const text = typeof args?.text === 'string' && args.text ? args.text : '';
    if (!selector && !text) {
      const ms = clampInt(args?.ms, 500, 50, 10000);
      await delay(ms);
      return { success: true, result: `已等待 ${ms}ms。`, metadata: { action: 'wait', session: name, waitedMs: ms } };
    }
    const timeoutMs = clampInt(args?.timeoutMs, 10000, 100, 120000);
    const started = Date.now();
    const checkExpr = `(() => {
      ${selector ? `let selOk = false; try { selOk = !!document.querySelector(${JSON.stringify(selector)}); } catch (e) { return JSON.stringify({ selError: String(e.message || e) }); }` : 'const selOk = true;'}
      ${text ? `const body = String(document.body ? document.body.innerText : ''); const textOk = body.includes(${JSON.stringify(text)});` : 'const textOk = true;'}
      return JSON.stringify({ ok: selOk && textOk, selOk, textOk, url: location.href, title: document.title, readyState: document.readyState });
    })()`;
    let last: any = null;
    while (Date.now() - started < timeoutMs) {
      if (this.opts.signal?.aborted) return { success: false, error: '等待被中止。' };
      try {
        last = await this.evalJson(page, checkExpr, 5000);
        if (last?.selError) return { success: false, error: `selector 非法：${last.selError}` };
        if (last?.ok) {
          const waited = Date.now() - started;
          return {
            success: true,
            result: `等待条件已满足（${waited}ms）：${[selector ? `selector=${selector}` : '', text ? `text=「${text}」` : ''].filter(Boolean).join(' 且 ')}。\n当前 URL：${last.url || ''} · 标题：${last.title || '（无）'}`,
            metadata: { action: 'wait', session: name, waitedMs: waited, ok: true },
          };
        }
      } catch (e: any) {
        // 页面导航/上下文重建期间继续轮询，直到超时。
      }
      await delay(250);
    }
    return {
      success: false,
      error: `等待超时（${timeoutMs}ms）：${[selector ? `selector=${selector}${last && last.selOk === false ? ' 未出现' : ''}` : '', text ? `页面文本未包含「${text}」` : ''].filter(Boolean).join('；')}。可用 snapshot 查看当前页面。`,
      metadata: { action: 'wait', session: name, ok: false, timedOut: true },
    };
  }

  private async evaluate(name: string, args: any): Promise<BrowserToolResult> {
    const page = this.pageByName(name);
    const expression = typeof args?.expression === 'string' ? args.expression : '';
    if (!expression.trim()) return { success: false, error: '缺少 expression：请提供要在页面中执行的 JavaScript 表达式。' };
    if (expression.length > 100000) return { success: false, error: 'expression 过长（上限 100000 字符）。' };
    let res: any;
    try {
      res = await this.client.send<any>(
        'Runtime.evaluate',
        { expression, returnByValue: true, awaitPromise: true, userGesture: true },
        page.sid,
        clampInt(args?.timeoutMs, 15000, 1000, 60000)
      );
    } catch (e: any) {
      return { success: false, error: `页面求值失败：${e?.message || e}` };
    }
    if (res?.exceptionDetails) {
      const d = res.exceptionDetails;
      const text = d?.exception?.description || d?.text || '页面脚本异常';
      return { success: false, error: `页面脚本异常：${clip(String(text), 1500)}` };
    }
    const remote = res?.result || {};
    let out: string;
    if (remote.type === 'undefined') out = 'undefined';
    else if (remote.unserializableValue !== undefined) out = String(remote.unserializableValue);
    else if (remote.value !== undefined) {
      if (typeof remote.value === 'string') out = remote.value;
      else {
        try {
          out = JSON.stringify(remote.value, null, 2);
        } catch {
          out = String(remote.value);
        }
      }
    } else out = remote.description !== undefined ? String(remote.description) : '（无返回值）';
    return {
      success: true,
      result: clip(out, MAX_EVAL_CHARS),
      metadata: { action: 'evaluate', session: name, type: remote.type, truncated: out.length > MAX_EVAL_CHARS },
    };
  }

  private async screenshot(name: string, args: any): Promise<BrowserToolResult> {
    const page = this.pageByName(name);
    const fullPage = args?.fullPage === true;
    const params: any = { format: 'png', fromSurface: true };
    if (fullPage) {
      try {
        const metrics = await this.client.send<any>('Page.getLayoutMetrics', {}, page.sid);
        const size = metrics?.cssContentSize || metrics?.contentSize;
        if (size && Number(size.width) > 0 && Number(size.height) > 0) {
          params.clip = {
            x: 0,
            y: 0,
            width: Math.min(16384, Math.ceil(Number(size.width))),
            height: Math.min(16384, Math.ceil(Number(size.height))),
            scale: 1,
          };
          params.captureBeyondViewport = true;
        }
      } catch {
        /* 回退到视口截图 */
      }
    }
    const shot = await this.client.send<{ data?: string }>('Page.captureScreenshot', params, page.sid, 20000);
    if (!shot?.data) return { success: false, error: '截图失败：浏览器未返回图像数据。' };
    let resolved: { abs: string; rel: string };
    try {
      resolved = this.resolveScreenshotPath(typeof args?.path === 'string' ? args.path : undefined, name);
    } catch (e: any) {
      return { success: false, error: e?.message || String(e) };
    }
    const buf = Buffer.from(shot.data, 'base64');
    try {
      fs.mkdirSync(path.dirname(resolved.abs), { recursive: true });
      fs.writeFileSync(resolved.abs, buf);
    } catch (e: any) {
      return { success: false, error: `保存截图失败：${e?.message || e}` };
    }
    const info = await this.pageSummary(page);
    return {
      success: true,
      result: `截图已保存：${resolved.rel}（${buf.length} 字节${fullPage ? '，整页' : '，视口'}；页面：${info.title || info.url || '（未知）'}）`,
      metadata: { action: 'screenshot', session: name, path: resolved.rel, bytes: buf.length, fullPage, url: info.url },
    };
  }

  private resolveScreenshotPath(raw: string | undefined, name: string): { abs: string; rel: string } {
    const root = fs.realpathSync(this.opts.cwd);
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const requested = raw && raw.trim() ? raw.trim() : path.join('.starup', 'browser', `${name}-${stamp}.png`);
    const candidate = path.isAbsolute(requested) ? path.resolve(requested) : path.resolve(root, requested);
    let probe = candidate;
    const rest: string[] = [];
    while (!fs.existsSync(probe)) {
      const parent = path.dirname(probe);
      if (parent === probe) break;
      rest.unshift(path.basename(probe));
      probe = parent;
    }
    let base: string;
    try {
      base = fs.realpathSync(probe);
    } catch {
      base = probe;
    }
    let abs = rest.length ? path.join(base, ...rest) : base;
    if (fs.existsSync(abs)) {
      abs = fs.realpathSync(abs);
      if (fs.statSync(abs).isDirectory()) throw new Error('截图路径是一个目录，请提供 .png 文件路径。');
    }
    const norm = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p);
    const rootN = norm(root);
    const absN = norm(abs);
    if (absN !== rootN && !absN.startsWith(rootN + path.sep)) {
      throw new Error('截图路径必须位于会话工作目录内。');
    }
    const rel = path.relative(root, abs).split(path.sep).join('/');
    return { abs, rel: rel || path.basename(abs) };
  }

  private console(name: string, args: any): BrowserToolResult {
    const page = this.pageByName(name);
    const pick = (list: string[], cap: number) => list.slice(0, cap);
    const errors = pick(page.errors, MAX_ERRORS);
    const warnings = pick(page.warnings, MAX_WARNINGS);
    const networkFailures = pick(page.networkFailures, MAX_NETWORK);
    const httpErrors = pick(page.httpErrors, MAX_NETWORK);
    const blocked = pick(page.blocked, MAX_BLOCKED);
    const lines: string[] = [`会话「${name}」诊断（自页面打开或上次 clear 以来累计）：`];
    const section = (title: string, items: string[]) => {
      lines.push(`${title}（${items.length}）`);
      if (items.length === 0) return;
      items.forEach((item, i) => lines.push(`  ${i + 1}. ${item}`));
    };
    section('错误', errors);
    section('警告', warnings);
    section('网络加载失败', networkFailures);
    section('HTTP 错误', httpErrors);
    section('被安全策略拦截', blocked);
    if (!errors.length && !warnings.length && !networkFailures.length && !httpErrors.length && !blocked.length) {
      lines.push('未发现控制台错误、未捕获异常或网络失败。');
    }
    if (args?.clear === true) {
      page.errors.length = 0;
      page.warnings.length = 0;
      page.networkFailures.length = 0;
      page.httpErrors.length = 0;
      page.blocked.length = 0;
    }
    return {
      success: true,
      result: lines.join('\n'),
      metadata: {
        action: 'console',
        session: name,
        errors: errors.length,
        warnings: warnings.length,
        networkFailures: networkFailures.length,
        httpErrors: httpErrors.length,
        blocked: blocked.length,
      },
    };
  }

  private async resize(name: string, args: any): Promise<BrowserToolResult> {
    const page = this.pageByName(name);
    const width = clampInt(args?.width, DEFAULT_WIDTH, 200, 4096);
    const height = clampInt(args?.height, DEFAULT_HEIGHT, 200, 4096);
    const mobile = args?.mobile === true;
    await this.client.send(
      'Emulation.setDeviceMetricsOverride',
      { width, height, deviceScaleFactor: mobile ? 2 : 1, mobile, screenWidth: width, screenHeight: height },
      page.sid
    );
    await this.client.send('Emulation.setTouchEmulationEnabled', { enabled: mobile }, page.sid);
    await delay(250);
    const info = await this.pageSummary(page);
    return {
      success: true,
      result: `视口已调整为 ${width}×${height}${mobile ? '（移动端，DPR=2，启用触摸）' : '（桌面端，DPR=1）'}。当前 URL：${info.url || '（未知）'}`,
      metadata: { action: 'resize', session: name, width, height, mobile },
    };
  }

  private async close(name: string): Promise<BrowserToolResult> {
    const page = this.pages.get(name);
    if (!page) {
      if (this.pages.size === 0 && this.browser) {
        await this.disposeBrowser();
        return { success: true, result: '当前没有打开的浏览器会话，已关闭浏览器实例。' };
      }
      return { success: false, error: `会话「${name}」不存在或已关闭。` };
    }
    this.pages.delete(name);
    try {
      await this.client.send('Target.closeTarget', { targetId: page.targetId }, undefined, 5000);
    } catch {
      /* 目标可能已关闭 */
    }
    if (this.pages.size === 0) {
      await this.disposeBrowser();
      return { success: true, result: `已关闭会话「${name}」，并退出浏览器实例。`, metadata: { action: 'close', session: name } };
    }
    return {
      success: true,
      result: `已关闭会话「${name}」。剩余会话：${Array.from(this.pages.keys()).join('、')}`,
      metadata: { action: 'close', session: name },
    };
  }

  private async disposeBrowser(): Promise<void> {
    const session = this.browser;
    this.browser = null;
    this.initialPageUnused = false;
    if (!session) return;
    try {
      await session.dispose();
    } catch {
      /* ignore */
    }
  }

  /** 运行结束时调用：幂等关闭浏览器与全部会话。 */
  async closeAll(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.opts.signal?.removeEventListener('abort', this.onAbort);
    this.pages.clear();
    await this.disposeBrowser();
  }
}
