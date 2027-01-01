#!/usr/bin/env node
/**
 * 任务详情页布局验证脚本（真实浏览器 + CDP 量化测量）。
 *
 * 目标：验证「任务详情页 = 区域独立滚动 + 对话输入框常驻视口底部」改造。
 * - 用 /api/tasks 找一个消息最多的任务，打开前端 hash 路由 #/tasks/<id>；
 * - 在顶部 / 中部 / 底部滚动位置分别测量 document、.task-page、各滚动容器与输入框（textarea）位置；
 * - 默认输出 JSON 报告并断言；--baseline 只记录数值不断言（退出码 0）。
 *
 * 用法：
 *   node scripts/verify-task-layout.cjs --baseline --data-dir D:\\workspace\\starup\\.tmp\\live-current --keep-artifacts
 *   node scripts/verify-task-layout.cjs                       # 起临时服务 + 断言
 *   node scripts/verify-task-layout.cjs --base-url http://127.0.0.1:3200 --json
 *
 * 依赖：先 npm run build（dist/web/cli.js）与 npm run web:build（web/dist，静态资源）；
 * 浏览器使用本机 Edge/Chrome 无头模式（dist/web/cdpBrowser.js 的 findBrowserExecutable / CdpClient）。
 * 所有临时数据（数据副本、浏览器用户目录、截图）都落在系统临时目录，不写仓库；结束时清理。
 */
'use strict';

const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const { spawn } = require('child_process');

const REPO_ROOT = path.resolve(__dirname, '..');
const VIEWPORT = { width: 1440, height: 900 };
/** 任务视图 tab（点开验证/产出物，确认它们的内容也在各自的滚动容器里） */
const TAB_LABELS = ['验证', '产出物'];
/** Composer（输入框整体）底边到视口底边允许的最大间隙（px）：页面底 padding 14 + compact composer-wrap 底 padding 10 = 24。 */
const COMPOSER_BOTTOM_GAP_MAX_PX = 28;
/** 输入框在不同滚动位置之间的允许漂移（px）：「固定」意味着漂移为 0。 */
const PINNED_DRIFT_MAX_PX = 1;
/** 退化模式阈值：视口高度 ≤ 此值 / 宽度 ≤ NARROW_FALLBACK_MAX_WIDTH 时，设计上退化为
 * 「.task-page 整页滚动 + 对话卡片 sticky 贴底」（见 task.css 的 @media (max-width:1180px), (max-height:520px)）。 */
const SHORT_VIEWPORT_MAX_HEIGHT = 520;
const NARROW_FALLBACK_MAX_WIDTH = 1180;
/** 滚动判定容差：scrollHeight 超出 clientHeight 超过该值才算「实际可滚」。 */
const SCROLL_EPSILON = 2;
/** 三个主滚动位置（断言用）；chat-* 为附加观测（只记录不断言）。 */
const MAIN_STATES = ['top', 'mid', 'bottom'];
const EXTRA_STATES = ['chat-top', 'chat-bottom'];
const REQUIRED_DATA_FILES = ['web.db', 'web.db-wal', 'web.db-shm'];

function delay(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function parseArgs(argv) {
  const opts = { baseline: false, json: false, keepArtifacts: false };
  const withValue = new Set(['port', 'base-url', 'data-dir', 'task-id', 'timeout-ms', 'min-messages', 'browser', 'screenshot-dir', 'viewport']);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const eq = a.indexOf('=');
    const key = eq >= 0 ? a.slice(2, eq) : a.slice(2);
    if (withValue.has(key)) {
      const v = eq >= 0 ? a.slice(eq + 1) : argv[++i];
      opts[camel(key)] = v;
    } else if (key === 'baseline' || key === 'json' || key === 'keep-artifacts') {
      opts[camel(key)] = true;
    } else if (key === 'help') {
      opts.help = true;
    } else {
      throw new Error(`未知参数：${a}`);
    }
  }
  return opts;
}

function camel(s) {
  return s.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
}

function log(msg) {
  process.stderr.write(`[verify-task-layout] ${msg}\n`);
}

function copyDataSnapshot(sourceDir, targetDir) {
  fs.mkdirSync(targetDir, { recursive: true });
  const copied = [];
  for (const f of REQUIRED_DATA_FILES) {
    const src = path.join(sourceDir, f);
    if (!fs.existsSync(src)) continue;
    fs.copyFileSync(src, path.join(targetDir, f));
    copied.push(f);
  }
  if (!copied.includes('web.db')) {
    throw new Error(`数据目录里没有 web.db：${sourceDir}（用 --data-dir 指定含 web.db 的数据目录）`);
  }
  return copied;
}

function isPortFree(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.once('listening', () => srv.close(() => resolve(true)));
    srv.listen(port, '127.0.0.1');
  });
}

async function pickFreePort() {
  for (let port = 3310; port <= 3399; port++) {
    if (await isPortFree(port)) return port;
  }
  throw new Error('33xx 段没有空闲端口；用 --port 指定端口');
}

function killChild(proc) {
  if (!proc || proc.exitCode !== null) return;
  try {
    if (process.platform === 'win32') {
      const killer = spawn('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      killer.on('error', () => {});
      return;
    }
    proc.kill();
  } catch {
    /* ignore */
  }
}

/** 轻量 HTTP GET：用 node:http 而不是全局 fetch，规避 Node 24 undici 在 connection: close 下的断言崩溃。 */
function httpGet(url, timeoutMs = 15000) {
  const http = require('http');
  return new Promise((resolve, reject) => {
    const req = http.get(url, { timeout: timeoutMs }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode || 0, text: Buffer.concat(chunks).toString('utf8') }));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error(`请求超时：${url}`)));
    req.on('error', reject);
  });
}

async function fetchJson(url, timeoutMs = 15000) {
  const res = await httpGet(url, timeoutMs);
  if (res.status < 200 || res.status >= 300) throw new Error(`GET ${url} → HTTP ${res.status}`);
  return JSON.parse(res.text);
}

/** 启动临时 Web 服务（数据目录指向副本），返回 { baseUrl, stop, logs }。 */
async function startTempServer(opts, dataDir) {
  const cliPath = path.join(REPO_ROOT, 'dist', 'web', 'cli.js');
  const indexHtml = path.join(REPO_ROOT, 'web', 'dist', 'index.html');
  if (!fs.existsSync(cliPath) || !fs.existsSync(indexHtml)) {
    throw new Error('缺少构建产物 dist/web/cli.js 或 web/dist/index.html；请先在仓库根目录运行 npm run build && npm run web:build');
  }
  const port = opts.port ? Number(opts.port) : await pickFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const logs = [];
  const child = spawn(
    process.execPath,
    [cliPath, '--port', String(port), '--host', '127.0.0.1', '--data-dir', dataDir],
    {
      cwd: REPO_ROOT,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      // 关闭定时任务，避免复制的数据副本触发外部副作用。
      env: { ...process.env, STARUP_DISABLE_SCHEDULES: '1' },
    }
  );
  const collect = (chunk) => {
    const text = chunk.toString('utf8');
    if (logs.length < 200) logs.push(text.trimEnd());
  };
  child.stdout.on('data', collect);
  child.stderr.on('data', collect);
  child.on('exit', (code) => collect(Buffer.from(`[server exit] code=${code}`)));

  const deadline = Date.now() + Math.min(90000, Number(opts.timeoutMs) || 90000);
  let lastErr = null;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) break;
    try {
      const res = await httpGet(`${baseUrl}/`, 5000);
      if (res.status >= 200 && res.status < 300) return { baseUrl, stop: () => killChild(child), logs };
      lastErr = new Error(`GET / → HTTP ${res.status}`);
    } catch (e) {
      lastErr = e;
    }
    await delay(250);
  }
  killChild(child);
  const tail = logs.join('\n').slice(-3000);
  throw new Error(`Web 服务未能在预期时间内就绪（${baseUrl}）：${String(lastErr?.message || lastErr)}\n--- 服务输出 ---\n${tail}`);
}

/** 找一个消息最多的任务（优先已结束、非 running，避免页面持续推送/轮询）。 */
async function pickTask(baseUrl, opts) {
  const countMessages = async (id) => {
    try {
      const body = await fetchJson(`${baseUrl}/api/sessions/${encodeURIComponent(id)}/messages`);
      return Array.isArray(body?.messages) ? body.messages.length : 0;
    } catch {
      return 0;
    }
  };
  if (opts.taskId) {
    return { id: String(opts.taskId), title: '(由 --task-id 指定)', status: null, running: false, messages: await countMessages(String(opts.taskId)) };
  }
  const list = await fetchJson(`${baseUrl}/api/tasks`);
  const tasks = Array.isArray(list?.tasks) ? list.tasks : [];
  if (!tasks.length) {
    throw new Error('数据目录里没有看板任务（GET /api/tasks 返回 0 条）；请用 --data-dir 指向含任务与消息的数据副本');
  }
  const candidates = tasks
    .map((t) => ({
      id: t.id,
      title: String(t.title || ''),
      status: t.task?.status ?? null,
      running: !!t.running,
      lastMessageAt: Number(t.lastMessageAt) || 0,
    }))
    .sort((a, b) => Number(a.running) - Number(b.running) || b.lastMessageAt - a.lastMessageAt || (a.id < b.id ? -1 : 1));
  const minMessages = Number(opts.minMessages) || 6;
  let best = null;
  for (const c of candidates.slice(0, 16)) {
    const messages = await countMessages(c.id);
    const better = !best || messages > best.messages || (messages === best.messages && Number(c.running) < Number(best.running));
    if (better) best = { ...c, messages };
    if (best.messages >= minMessages && best.messages > messages) break;
  }
  if (!best || best.messages < minMessages) {
    throw new Error(`没有找到消息数 ≥ ${minMessages} 的任务（最多只有 ${best ? best.messages : 0} 条消息）；用 --task-id 指定任务或换含会话消息的数据副本`);
  }
  return best;
}

/** 复用仓库的 CDP 客户端与浏览器探测（dist/web/cdpBrowser.js）。 */
function loadCdpBrowser() {
  const mod = path.join(REPO_ROOT, 'dist', 'web', 'cdpBrowser.js');
  if (!fs.existsSync(mod)) throw new Error('缺少 dist/web/cdpBrowser.js；请先运行 npm run build');
  return require(mod);
}

async function launchBrowser(opts, tmpRoot) {
  const { CdpClient, findBrowserExecutable } = loadCdpBrowser();
  const exe = opts.browser || findBrowserExecutable();
  if (!exe || !fs.existsSync(exe)) {
    throw new Error('本机未找到 Chrome / Edge；可用 --browser 或环境变量 STARUP_BROWSER_PATH 指定浏览器可执行文件');
  }
  const userDataDir = path.join(tmpRoot, 'browser-profile');
  fs.mkdirSync(userDataDir, { recursive: true });
  const proc = spawn(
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
      '--mute-audio',
      '--remote-debugging-port=0',
      `--user-data-dir=${userDataDir}`,
      'about:blank',
    ],
    { stdio: 'ignore', windowsHide: true }
  );
  proc.on('error', () => {});
  const cleanup = async () => {
    try {
      await client?.send('Browser.close', {}, undefined, 3000);
    } catch {
      /* ignore */
    }
    try {
      client?.close();
    } catch {
      /* ignore */
    }
    killChild(proc);
    await delay(200);
    try {
      fs.rmSync(userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
    } catch {
      /* 临时目录清理失败不影响结论 */
    }
  };
  let client = null;
  try {
    const port = await readDevToolsPort(userDataDir, 20000);
    const version = await fetchJson(`http://127.0.0.1:${port}/json/version`, 8000);
    if (!version.webSocketDebuggerUrl) throw new Error('浏览器没有返回调试 WebSocket 地址');
    client = await CdpClient.connect(version.webSocketDebuggerUrl, 12000);
    const created = await client.send('Target.createTarget', { url: 'about:blank' });
    const attached = await client.send('Target.attachToTarget', { targetId: created.targetId, flatten: true });
    return { client, sid: attached.sessionId, cleanup, exe };
  } catch (e) {
    await cleanup();
    throw e;
  }
}

async function readDevToolsPort(userDataDir, timeoutMs) {
  const file = path.join(userDataDir, 'DevToolsActivePort');
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const first = String(fs.readFileSync(file, 'utf8')).split(/\r?\n/)[0]?.trim();
      const port = Number(first);
      if (port > 0 && port < 65536) return port;
    } catch {
      /* 还没写入，继续等 */
    }
    await delay(120);
  }
  throw new Error('浏览器没有在预期时间内开放调试端口');
}

async function evaluate(client, sid, expression, timeoutMs = 30000) {
  const res = await client.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, sid, timeoutMs);
  if (res?.exceptionDetails) {
    const d = res.exceptionDetails;
    throw new Error(`页面脚本异常：${d.exception?.description || d.text || '未知错误'}`);
  }
  return res?.result?.value;
}

/**
 * 页面内测量脚本：在浏览器上下文里执行（每次 Runtime.evaluate 自带一份函数定义）。
 * 包含 applyScroll(state) 与 collectLayout()，返回可直接 JSON 序列化的布局快照。
 */
const PAGE_HELPERS = `
  function r2(v) { return Math.round(v * 100) / 100; }
  function rectOf(el) {
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { top: r2(r.top), bottom: r2(r.bottom), left: r2(r.left), right: r2(r.right), width: r2(r.width), height: r2(r.height) };
  }
  function isScrollOverflow(oy) { return oy === 'auto' || oy === 'scroll' || oy === 'overlay'; }
  function describe(el) {
    if (!el) return null;
    const cs = getComputedStyle(el);
    const overflowY = cs.overflowY;
    const scrollable = el.scrollHeight > el.clientHeight + ${SCROLL_EPSILON};
    return {
      exists: true,
      overflowY: overflowY,
      overflowX: cs.overflowX,
      position: cs.position,
      display: cs.display,
      clientHeight: el.clientHeight,
      scrollHeight: el.scrollHeight,
      scrollTop: r2(el.scrollTop),
      maxScrollTop: r2(Math.max(0, el.scrollHeight - el.clientHeight)),
      scrollable: scrollable,
      scrollContainer: scrollable && isScrollOverflow(overflowY),
      rect: rectOf(el)
    };
  }
  function box(sel) { return describe(document.querySelector(sel)); }
  function ancestorsOf(el) {
    const out = [];
    let p = el ? el.parentElement : null;
    while (p) { out.push(p); p = p.parentElement; }
    const de = document.documentElement;
    if (de && out.indexOf(de) < 0) out.push(de);
    return out;
  }
  function collectLayout() {
    const sc = document.scrollingElement || document.documentElement;
    const vh = window.innerHeight;
    const vw = window.innerWidth;
    const page = document.querySelector('.task-page');
    const chatScroll = document.querySelector('.chat-scroll');
    const ta = document.querySelector('.task-chat-embed textarea.composer-input') || document.querySelector('.task-chat-embed textarea');
    const taRect = rectOf(ta);
    const taWrap = rectOf(document.querySelector('.task-chat-embed .composer-wrap'));
    const composerEl = document.querySelector('.task-chat-embed .composer');
    const composerRect = rectOf(composerEl);
    const pageAncestors = ancestorsOf(page).map(function (el) {
      const cs = getComputedStyle(el);
      return {
        tag: el.tagName.toLowerCase(),
        cls: String(el.className || '').slice(0, 80),
        id: el.id || '',
        overflowY: cs.overflowY,
        clientHeight: el.clientHeight,
        scrollHeight: el.scrollHeight,
        maxScrollTop: r2(Math.max(0, el.scrollHeight - el.clientHeight)),
        scrollable: el.scrollHeight > el.clientHeight + ${SCROLL_EPSILON}
      };
    });
    const side = document.querySelector('.task-col-side');
    const sideScrollers = [];
    if (side) {
      const nodes = [side].concat(Array.prototype.slice.call(side.querySelectorAll('*')));
      for (const el of nodes) {
        const cs = getComputedStyle(el);
        const oy = cs.overflowY;
        if (!isScrollOverflow(oy)) continue;
        const overflow = el.scrollHeight > el.clientHeight + ${SCROLL_EPSILON};
        if (!overflow && el !== side) continue;
        sideScrollers.push({
          tag: el.tagName.toLowerCase(),
          cls: String(el.className || '').slice(0, 80),
          overflowY: oy,
          clientHeight: el.clientHeight,
          scrollHeight: el.scrollHeight,
          scrollable: overflow
        });
      }
    }
    const chatMessages = document.querySelectorAll('.chat-messages > *');
    return {
      url: location.href,
      viewport: { width: vw, height: vh, devicePixelRatio: window.devicePixelRatio },
      document: {
        scrollHeight: sc ? sc.scrollHeight : 0,
        clientHeight: sc ? sc.clientHeight : 0,
        maxScrollY: sc ? r2(Math.max(0, sc.scrollHeight - sc.clientHeight)) : 0,
        scrollY: r2(window.scrollY),
        innerHeight: vh,
        bodyOverflowY: document.body ? getComputedStyle(document.body).overflowY : null,
        htmlOverflowY: getComputedStyle(document.documentElement).overflowY,
        wholePageScrollable: sc ? sc.scrollHeight > sc.clientHeight + ${SCROLL_EPSILON} : false
      },
      containers: {
        '.task-page': box('.task-page'),
        '.task-overview': box('.task-overview'),
        '.task-col-main': box('.task-col-main'),
        '.task-main-scroll': box('.task-main-scroll'),
        '.task-tab-scroll': box('.task-tab-scroll'),
        '.task-col-side': box('.task-col-side'),
        '.task-chat-card': box('.task-chat-card'),
        '.task-chat-embed': box('.task-chat-embed'),
        '.chat-panel': box('.chat-panel'),
        '.chat-scroll': box('.chat-scroll'),
        '.chat-messages': box('.chat-messages')
      },
      pageScrollAncestors: pageAncestors,
      sidePanelScrollers: sideScrollers,
      textarea: ta ? {
        exists: true,
        rect: taRect,
        topGap: r2(taRect.top),
        bottomGap: r2(vh - taRect.bottom),
        inViewport: taRect.top >= 0 && taRect.bottom <= vh && taRect.height > 0,
        wrapperRect: taWrap
      } : { exists: false },
      composer: composerEl ? {
        exists: true,
        rect: composerRect,
        topGap: r2(composerRect.top),
        bottomGap: r2(vh - composerRect.bottom),
        inViewport: composerRect.top >= 0 && composerRect.bottom <= vh && composerRect.height > 0
      } : { exists: false },
      messages: {
        messageNodes: chatMessages.length,
        chatScrollExists: !!chatScroll,
        chatScrollScrollTop: chatScroll ? r2(chatScroll.scrollTop) : null
      },
      loadingPlaceholder: !!document.querySelector('.task-loading')
    };
  }
  function applyScroll(state) {
    const page = document.querySelector('.task-page');
    const key = String(state);
    const ratio = key === 'top' || key === 'chat-top' ? 0 : key === 'mid' ? 0.5 : 1;
    // 分区滚动版：宽屏任务内容在 .task-main-scroll 里滚；≤1180px 单列退化时由 .task-overview 整体滚动。
    // 旧版整页滚动两者都不成立，退化为滚页面本身（--baseline 用）。
    const mainEl = document.querySelector('.task-main-scroll');
    const mainScrolls = !!(mainEl && isScrollOverflow(getComputedStyle(mainEl).overflowY) && mainEl.scrollHeight > mainEl.clientHeight + ${SCROLL_EPSILON});
    const overviewEl = document.querySelector('.task-overview');
    const overviewScrolls = !!(overviewEl && isScrollOverflow(getComputedStyle(overviewEl).overflowY) && overviewEl.scrollHeight > overviewEl.clientHeight + ${SCROLL_EPSILON});
    if (key === 'chat-top' || key === 'chat-bottom') {
      if (mainEl) mainEl.scrollTop = 0;
      if (overviewEl) overviewEl.scrollTop = 0;
    } else if (mainScrolls) {
      mainEl.scrollTop = Math.max(0, mainEl.scrollHeight - mainEl.clientHeight) * ratio;
    } else if (overviewScrolls) {
      overviewEl.scrollTop = Math.max(0, overviewEl.scrollHeight - overviewEl.clientHeight) * ratio;
    }
    const targets = [];
    if (page) targets.push(page);
    ancestorsOf(page).forEach(function (el) {
      const oy = getComputedStyle(el).overflowY;
      if (isScrollOverflow(oy) || el === document.documentElement) targets.push(el);
    });
    for (const el of targets) {
      const max = Math.max(0, el.scrollHeight - el.clientHeight);
      el.scrollTop = max * ratio;
    }
    const sc = document.scrollingElement || document.documentElement;
    window.scrollTo(0, Math.max(0, sc.scrollHeight - window.innerHeight) * ratio);
    const chat = document.querySelector('.chat-scroll');
    if (chat) {
      if (key === 'chat-top') chat.scrollTop = 0;
      else if (key === 'chat-bottom') chat.scrollTop = Math.max(0, chat.scrollHeight - chat.clientHeight);
    }
  }
`;

async function measureState(client, sid, state) {
  const expr = `(async () => {${PAGE_HELPERS}
    applyScroll(${JSON.stringify(state)});
    await new Promise(function (res) { requestAnimationFrame(function () { requestAnimationFrame(function () { setTimeout(res, 80); }); }); });
    return collectLayout();
  })()`;
  return evaluate(client, sid, expr);
}

async function captureScreenshot(client, sid, file) {
  try {
    const res = await client.send('Page.captureScreenshot', { format: 'png', fromSurface: true, captureBeyondViewport: false }, sid, 20000);
    if (!res?.data) return false;
    fs.writeFileSync(file, Buffer.from(res.data, 'base64'));
    return true;
  } catch {
    return false;
  }
}

/** 等页面渲染出任务详情 + 对话输入框，并等布局稳定（连续两次采样一致）。 */
async function waitForTaskPage(client, sid, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let snap = null;
  while (Date.now() < deadline) {
    snap = await evaluate(
      client,
      sid,
      `(() => {
        const ta = document.querySelector('.task-chat-embed textarea.composer-input') || document.querySelector('.task-chat-embed textarea');
        const chat = document.querySelector('.chat-scroll');
        const page = document.querySelector('.task-page');
        return {
          readyState: document.readyState,
          hasPage: !!page,
          hasEmbed: !!document.querySelector('.task-chat-embed'),
          hasComposer: !!ta,
          loading: !!document.querySelector('.task-loading'),
          emptyText: document.querySelector('.task-empty p') ? String(document.querySelector('.task-empty p').textContent || '').slice(0, 200) : null,
          chatScrollHeight: chat ? chat.scrollHeight : 0,
          docScrollHeight: document.documentElement.scrollHeight
        };
      })()`
    );
    if (snap.hasComposer && !snap.loading) break;
    await delay(250);
  }
  await evaluate(client, sid, `(async () => { if (document.fonts && document.fonts.ready) { try { await document.fonts.ready; } catch (e) {} } return true; })()`);
  // 布局稳定：连续两次签名的边界一致（SSE 推送/字体/图片可能导致重排）。
  let prev = '';
  let stable = 0;
  const stableDeadline = Date.now() + 8000;
  while (Date.now() < stableDeadline) {
    const sig = await evaluate(
      client,
      sid,
      `(() => {
        const page = document.querySelector('.task-page');
        const chat = document.querySelector('.chat-scroll');
        const ta = document.querySelector('.task-chat-embed textarea.composer-input');
        const r = ta ? ta.getBoundingClientRect() : { top: 0, bottom: 0 };
        return [page ? page.scrollHeight : 0, chat ? chat.scrollHeight : 0, document.documentElement.scrollHeight, Math.round(r.top), Math.round(r.bottom)].join('|');
      })()`
    );
    if (sig === prev) stable += 1;
    else stable = 0;
    prev = sig;
    if (stable >= 2) break;
    await delay(350);
  }
  return snap;
}

async function captureLayout(client, sid, opts, artifactDir) {
  const consoleErrors = [];
  const networkFailures = [];
  const requestUrls = new Map();
  const pushUnique = (list, text) => {
    const v = String(text || '').replace(/\s+/g, ' ').trim().slice(0, 300);
    if (v && !list.includes(v) && list.length < 30) list.push(v);
  };
  client.on((msg) => {
    if (msg.sessionId !== sid) return;
    if (msg.method === 'Runtime.exceptionThrown') {
      const d = msg.params?.exceptionDetails;
      pushUnique(consoleErrors, `[exception] ${d?.exception?.description || d?.text || '未捕获异常'}`);
    } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') {
      const text = (msg.params.args || []).map((a) => a?.value ?? a?.description ?? '').filter(Boolean).join(' ');
      pushUnique(consoleErrors, `[console.error] ${text}`);
    } else if (msg.method === 'Log.entryAdded' && msg.params?.entry?.level === 'error') {
      pushUnique(consoleErrors, `[log] ${msg.params.entry.text}`);
    } else if (msg.method === 'Network.requestWillBeSent') {
      const id = msg.params?.requestId;
      if (id && requestUrls.size < 2000) requestUrls.set(id, String(msg.params?.request?.url || ''));
    } else if (msg.method === 'Network.responseReceived') {
      const r = msg.params?.response;
      if (r && Number(r.status) >= 400) {
        pushUnique(networkFailures, `HTTP ${r.status} ${String(r.url).slice(0, 200)}`);
      }
    } else if (msg.method === 'Network.loadingFailed') {
      if (msg.params?.canceled) return;
      const url = requestUrls.get(msg.params?.requestId) || '(未知请求)';
      pushUnique(networkFailures, `${String(url).slice(0, 200)} → ${msg.params?.errorText || '加载失败'}`);
    }
  });

  await client.send('Page.enable', {}, sid);
  await client.send('Runtime.enable', {}, sid);
  await client.send('Log.enable', {}, sid);
  await client.send('Network.enable', {}, sid);
  try {
    await client.send('Emulation.setDeviceMetricsOverride', { ...VIEWPORT, deviceScaleFactor: 1, mobile: false }, sid);
  } catch {
    /* 旧版本不支持时使用默认视口 */
  }

  const taskUrl = `${opts.baseUrl.replace(/\/+$/, '')}/#/tasks/${encodeURIComponent(opts.taskId)}`;
  await client.send('Page.navigate', { url: taskUrl }, sid, 25000);
  const ready = await waitForTaskPage(client, sid, Math.min(45000, Number(opts.timeoutMs) || 45000));

  const states = {};
  const screenshots = {};
  const shotsDir = artifactDir ? path.join(artifactDir, 'screenshots') : null;
  if (shotsDir) fs.mkdirSync(shotsDir, { recursive: true });
  for (const state of [...MAIN_STATES, ...EXTRA_STATES]) {
    states[state] = await measureState(client, sid, state);
    if (shotsDir) {
      const file = path.join(shotsDir, `${state}.png`);
      screenshots[state] = (await captureScreenshot(client, sid, file)) ? file : null;
    }
  }
  const pageInfo = await evaluate(client, sid, `({ title: document.title, bodyText: (document.body ? String(document.body.innerText || '').slice(0, 400) : '') })`).catch(() => null);
  const tabs = await captureTabs(client, sid);

  return { taskUrl, ready, states, screenshots, consoleErrors, networkFailures, pageInfo, tabs };
}

/** 依次点开「验证」「产出物」tab：确认它们的内容在 .task-tab-scroll 里滚，且页面整体不滚。 */
async function captureTabs(client, sid) {
  const out = {};
  for (const label of TAB_LABELS) {
    const clicked = await evaluate(
      client,
      sid,
      `(() => {
        const btn = Array.from(document.querySelectorAll('.task-tab')).find((b) => String(b.textContent || '').trim().startsWith(${JSON.stringify(label)}));
        if (!btn) return false;
        btn.click();
        return true;
      })()`
    ).catch(() => false);
    if (!clicked) {
      out[label] = { clicked: false };
      continue;
    }
    await delay(600);
    out[label] = await evaluate(
      client,
      sid,
      `(async () => {
        ${PAGE_HELPERS}
        await new Promise(function (res) { setTimeout(res, 150); });
        const sc = document.scrollingElement || document.documentElement;
        const tabBox = describe(document.querySelector('.task-tab-scroll'));
        const inner = describe(document.querySelector('.task-tab-scroll > *'));
        const pageEl = document.querySelector('.task-page');
        const pageMax = pageEl ? Math.max(0, pageEl.scrollHeight - pageEl.clientHeight) : 0;
        return {
          clicked: true,
          tabScroll: tabBox,
          hasContent: !!(inner && inner.exists),
          wholePageScrollable: sc.scrollHeight > sc.clientHeight + ${SCROLL_EPSILON} || pageMax > ${SCROLL_EPSILON}
        };
      })()`
    ).catch((e) => ({ clicked: true, error: String(e && e.message ? e.message : e) }));
  }
  // 点回「对话」tab，便于其它采样与截图
  await evaluate(
    client,
    sid,
    `(() => {
      const btn = Array.from(document.querySelectorAll('.task-tab')).find((b) => String(b.textContent || '').trim().startsWith('对话'));
      if (btn) btn.click();
      return true;
    })()`
  ).catch(() => {});
  await delay(300);
  return out;
}

/** 依据采集数据生成断言结果（--baseline 模式只记录不断言，但仍会算出来供对照）。 */
function buildChecks(states, tabs, viewport) {
  const checks = [];
  const check = (name, pass, detail) => checks.push({ name, pass: !!pass, detail });
  const stateKeys = Object.keys(states);
  /** 设计约定：视口宽 ≤ 1180px 或高 ≤ 520px 时退化为「.task-page 整页滚动 + 对话卡片 sticky 贴底」
   *  （见 task.css 的 @media (max-width:1180px), (max-height:520px)）：这些尺寸下没有可分给两栏的竖向高度。 */
  const vw = viewport ? Number(viewport.width) : 0;
  const vh = viewport ? Number(viewport.height) : 0;
  const fallbackViewport = (vw > 0 && vw <= NARROW_FALLBACK_MAX_WIDTH) || (vh > 0 && vh <= SHORT_VIEWPORT_MAX_HEIGHT);
  const maxDocScrollY = Math.max(0, ...stateKeys.map((k) => states[k].document.maxScrollY));
  const maxPageScrollTop = Math.max(0, ...stateKeys.map((k) => (states[k].containers['.task-page'] ? states[k].containers['.task-page'].maxScrollTop : 0)));
  const maxAncestorScroll = Math.max(0, ...stateKeys.map((k) => Math.max(0, ...(states[k].pageScrollAncestors || []).map((a) => a.maxScrollTop))));
  check(
    fallbackViewport
      ? `退化视口（宽 ≤ ${NARROW_FALLBACK_MAX_WIDTH}px 或高 ≤ ${SHORT_VIEWPORT_MAX_HEIGHT}px）用 .task-page 整页滚动 + 对话卡片 sticky 贴底：document / 祖先容器仍不可滚`
      : '无整页滚动（document / 祖先容器 / .task-page 都不可滚）',
    maxDocScrollY <= SCROLL_EPSILON && maxAncestorScroll <= SCROLL_EPSILON && (fallbackViewport || maxPageScrollTop <= SCROLL_EPSILON),
    `document.maxScrollY=${maxDocScrollY}, .task-page.maxScrollTop=${maxPageScrollTop}, 祖先容器 maxScrollTop=${maxAncestorScroll}（阈值 ≤ ${SCROLL_EPSILON}px${fallbackViewport ? '；退化视口允许 .task-page 滚' : ''}）`
  );
  const top = states.top || {};
  const mainScroll = top.containers ? top.containers['.task-main-scroll'] : null;
  const overview = top.containers ? top.containers['.task-overview'] : null;
  const taskPage = top.containers ? top.containers['.task-page'] : null;
  const mainIsScroller = !!(mainScroll && mainScroll.exists && isScrollOverflow(mainScroll.overflowY));
  const overviewIsScroller = !!(overview && overview.exists && isScrollOverflow(overview.overflowY));
  const taskPageIsScroller = !!(taskPage && taskPage.exists && isScrollOverflow(taskPage.overflowY));
  for (const key of stateKeys) {
    const st = states[key];
    if (!st) {
      check(`滚动位置 ${key} 下输入框贴视口底部`, false, '缺少该状态采样');
      continue;
    }
    const ta = st.textarea;
    const comp = st.composer || { exists: false };
    // 贴底 = Composer（输入框整体，含底部发送按钮行）底边距视口底 ≤ 阈值且不越界，textarea 完整落在视口内。
    const composerPinned = comp.exists && comp.bottomGap >= -1 && comp.bottomGap <= COMPOSER_BOTTOM_GAP_MAX_PX;
    const textareaVisible = ta.exists && ta.topGap >= 0 && ta.bottomGap >= 0 && ta.inViewport;
    check(
      `${key} 下输入框贴视口底部且完整可见`,
      composerPinned && textareaVisible,
      comp.exists
        ? `composer.bottomGap=${comp.bottomGap}px（0..${COMPOSER_BOTTOM_GAP_MAX_PX}）, textarea topGap=${ta.topGap}px bottomGap=${ta.bottomGap}px inViewport=${ta.inViewport}`
        : '未找到 .task-chat-embed 内的 .composer'
    );
  }
  // 「固定」= 输入框在任务内容/消息滚动前后位置不漂移。
  const taTops = stateKeys.map((k) => (states[k] && states[k].textarea && states[k].textarea.exists ? states[k].textarea.topGap : NaN));
  const compBottoms = stateKeys.map((k) => (states[k] && states[k].composer && states[k].composer.exists ? states[k].composer.bottomGap : NaN));
  const drift = (arr) => (arr.some((v) => Number.isNaN(v)) ? NaN : Math.max(...arr) - Math.min(...arr));
  const taDrift = drift(taTops);
  const compDrift = drift(compBottoms);
  check(
    '输入框在各滚动状态下位置固定（不随任务内容/消息滚动漂移）',
    Number.isFinite(taDrift) && Number.isFinite(compDrift) && taDrift <= PINNED_DRIFT_MAX_PX && compDrift <= PINNED_DRIFT_MAX_PX,
    `textarea.topGap 漂移=${Number.isFinite(taDrift) ? taDrift + 'px' : 'n/a'}，composer.bottomGap 漂移=${Number.isFinite(compDrift) ? compDrift + 'px' : 'n/a'}（阈值 ≤ ${PINNED_DRIFT_MAX_PX}px）`
  );
  const chatScroll = top.containers ? top.containers['.chat-scroll'] : null;
  check(
    '消息区 .chat-scroll 是独立可滚容器',
    !!(chatScroll && chatScroll.exists && chatScroll.scrollContainer),
    chatScroll
      ? `.chat-scroll clientHeight=${chatScroll.clientHeight}, scrollHeight=${chatScroll.scrollHeight}, overflowY=${chatScroll.overflowY}, scrollable=${chatScroll.scrollable}`
      : '未找到 .chat-scroll'
  );
  const chatBottom = states['chat-bottom'];
  check(
    '消息区可实际滚动（滚到底后 scrollTop > 0）',
    !!(chatBottom && chatBottom.messages && Number(chatBottom.messages.chatScrollScrollTop) > 0),
    chatBottom && chatBottom.messages ? `chat-bottom 状态 chatScrollScrollTop=${chatBottom.messages.chatScrollScrollTop}` : '缺少 chat-bottom 采样'
  );
  // 任务内容区：宽屏在 .task-main-scroll 里滚；退化视口（窄屏 / 极矮）由 .task-page 整页滚。
  // 主列只剩一张对话卡片时（待验收 / 已完成等块级模块已移除）不存在 .task-main-scroll，此时以对话消息区 .chat-scroll 可滚为准。
  const chatOnlyMain = !(mainScroll && mainScroll.exists) && !!(chatScroll && chatScroll.exists && chatScroll.scrollable);
  check(
    '任务内容区有自己的滚动容器（宽屏 .task-main-scroll；主列只剩对话卡片时为 .chat-scroll；退化视口 .task-page）',
    mainIsScroller || (fallbackViewport && taskPageIsScroller) || chatOnlyMain,
    mainIsScroller
      ? `.task-main-scroll overflowY=${mainScroll.overflowY}, clientHeight=${mainScroll.clientHeight}, scrollHeight=${mainScroll.scrollHeight}, 可滚=${mainScroll.scrollable}`
      : chatOnlyMain
        ? `主列只有对话卡片（无 .task-main-scroll）→ .chat-scroll 可滚：clientHeight=${chatScroll.clientHeight}, scrollHeight=${chatScroll.scrollHeight}`
        : fallbackViewport && taskPageIsScroller
          ? `.task-page（退化视口） overflowY=${taskPage.overflowY}, clientHeight=${taskPage.clientHeight}, scrollHeight=${taskPage.scrollHeight}, 可滚=${taskPage.scrollable}`
          : '既没有可滚的 .task-main-scroll / .chat-scroll，也不是退化视口的 .task-page（旧版整页滚动布局？）'
  );
  const midState = states.mid;
  const midScroller =
    mainIsScroller && mainScroll.scrollable
      ? '.task-main-scroll'
      : fallbackViewport && taskPageIsScroller && taskPage.scrollable
        ? '.task-page'
        : null;
  if (midScroller && midState) {
    const midInfo = midState.containers[midScroller];
    check(
      `任务内容区可实际滚动（滚到中部后 ${midScroller}.scrollTop > 0）`,
      !!midInfo && Number(midInfo.scrollTop) > 0,
      `mid 状态 ${midScroller}.scrollTop=${midInfo ? midInfo.scrollTop : 'n/a'}`
    );
  }
  const sideScrollable = (top.sidePanelScrollers || []).filter((s) => s.scrollable && isScrollOverflow(s.overflowY));
  for (const label of TAB_LABELS) {
    const t = tabs ? tabs[label] : null;
    if (!t || !t.clicked) {
      check(`「${label}」tab 可点开且内容在自己的滚动容器里`, false, '未找到该 tab 按钮或点击失败');
      continue;
    }
    const box = t.tabScroll;
    // 退化视口（整页滚动）下 tab 内容不再自带滚动容器，但必须仍能被滚到。
    const ok = fallbackViewport
      ? !!(box && box.exists && box.clientHeight > 0 && t.hasContent)
      : !!(box && box.exists && isScrollOverflow(box.overflowY) && box.clientHeight > 0 && t.hasContent && !t.wholePageScrollable);
    check(
      `「${label}」tab 可点开且内容可查看${fallbackViewport ? '（退化视口：随 .task-page 整页滚动）' : '且在自己的滚动容器里'}`,
      ok,
      box && box.exists
        ? `.task-tab-scroll overflowY=${box.overflowY}, clientHeight=${box.clientHeight}, scrollHeight=${box.scrollHeight}, 可滚=${box.scrollable}, 内容存在=${t.hasContent}, 整页可滚=${t.wholePageScrollable}`
        : `未找到 .task-tab-scroll${t.error ? `（${t.error}）` : ''}`
    );
  }
  check(
    '右侧面板内容可滚到（宽屏独立可滚容器；退化视口随 .task-page 整页滚动）',
    sideScrollable.length > 0 || (fallbackViewport && taskPageIsScroller),
    sideScrollable.length > 0
      ? sideScrollable.map((s) => `${s.tag}.${s.cls}(overflowY=${s.overflowY}, ${s.clientHeight}/${s.scrollHeight})`).join('; ')
      : fallbackViewport && taskPageIsScroller
        ? `退化视口：由 .task-page 整页滚动（${taskPage.clientHeight}/${taskPage.scrollHeight}）`
        : `未找到实际可滚的右侧容器；.task-col-side=${JSON.stringify(top.containers ? top.containers['.task-col-side'] : null)}`
  );
  return checks;
}

function isScrollOverflow(oy) {
  return oy === 'auto' || oy === 'scroll' || oy === 'overlay';
}

/** 纯文本报告（--json 关闭时输出到 stdout）。 */
function formatReport(report) {
  const lines = [];
  lines.push(`任务详情页布局验证（${report.mode === 'baseline' ? '基线/只记录模式' : '断言模式'}）`);
  lines.push(`任务：${report.task.id}  ${report.task.title}（消息 ${report.task.messages} 条，状态 ${report.task.status ?? '未知'}，running=${report.task.running}）`);
  lines.push(`页面：${report.pageUrl}`);
  lines.push(`视口：${report.viewport.width}×${report.viewport.height}`);
  lines.push('');
  lines.push('── 各滚动位置：输入框与整页滚动 ──');
  for (const key of Object.keys(report.states)) {
    const s = report.states[key];
    const ta = s.textarea;
    const page = s.containers['.task-page'];
    const mainS = s.containers ? s.containers['.task-main-scroll'] : null;
    const comp = s.composer || { exists: false };
    lines.push(
      `[${key}] window.scrollY=${s.document.scrollY} doc.maxScrollY=${s.document.maxScrollY} ` +
        `.task-page(top/max)=${page ? `${page.scrollTop}/${page.maxScrollTop}` : 'n/a'} ` +
        `.task-main-scroll(top/max)=${mainS ? `${mainS.scrollTop}/${mainS.maxScrollTop}` : 'n/a'} ` +
        `composer.bottomGap=${comp.exists ? comp.bottomGap : 'n/a'} ` +
        `textarea=${ta.exists ? `top=${ta.topGap} bottomGap=${ta.bottomGap} inViewport=${ta.inViewport}` : '缺失'}`
    );
  }
  lines.push('');
  lines.push('── 滚动容器清单（top 位置采样） ──');
  const top = report.states.top || {};
  for (const [sel, info] of Object.entries(top.containers || {})) {
    if (!info) {
      lines.push(`  ${sel}: (不存在)`);
      continue;
    }
    lines.push(
      `  ${sel}: clientHeight=${info.clientHeight} scrollHeight=${info.scrollHeight} overflowY=${info.overflowY} 可滚=${info.scrollable} 滚动容器=${info.scrollContainer}`
    );
  }
  lines.push(`  .chat-scroll 消息子节点数=${top.messages ? top.messages.messageNodes : 'n/a'}`);
  const side = top.sidePanelScrollers || [];
  lines.push(`  右侧面板滚动候选: ${side.length ? side.map((s) => `${s.tag}.${s.cls}(${s.overflowY}, ${s.clientHeight}/${s.scrollHeight}, 可滚=${s.scrollable})`).join('; ') : '无'}`);
  lines.push('');
  lines.push('── Tab 内容滚动容器 ──');
  for (const [label, t] of Object.entries(report.tabs || {})) {
    const b = t && t.tabScroll;
    lines.push(
      `  「${label}」tab：${
        t && t.clicked
          ? b && b.exists
            ? `.task-tab-scroll overflowY=${b.overflowY} clientHeight=${b.clientHeight} scrollHeight=${b.scrollHeight} 可滚=${b.scrollable} 内容存在=${t.hasContent} 整页可滚=${t.wholePageScrollable}`
            : `未找到 .task-tab-scroll${t.error ? `（${t.error}）` : ''}`
          : '未找到 tab 按钮或点击失败'
      }`
    );
  }
  lines.push('');
  lines.push('── 断言 ──');
  for (const c of report.checks) lines.push(`  ${c.pass ? 'PASS' : 'FAIL'}  ${c.name} — ${c.detail}`);
  if (report.diagnostics?.consoleErrors?.length || report.diagnostics?.networkFailures?.length) {
    lines.push('');
    lines.push('── 诊断 ──');
    for (const e of report.diagnostics.consoleErrors || []) lines.push(`  console: ${e}`);
    for (const e of report.diagnostics.networkFailures || []) lines.push(`  network: ${e}`);
  }
  if (report.artifacts) lines.push(`\n产物目录：${report.artifacts}`);
  return lines.join('\n');
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    process.stdout.write(
      [
        '用法：node scripts/verify-task-layout.cjs [选项]',
        '  --port <n>            起临时服务时使用的端口（默认在 3310–3399 里挑空闲端口）',
        '  --base-url <url>      直接用已启动的服务，跳过起服务与数据副本',
        '  --data-dir <dir>      要复制 web.db 的数据目录（默认 <仓库根>/.starup）',
        '  --task-id <id>        指定任务会话 id（默认自动挑消息最多的任务）',
        '  --baseline            只记录数值不断言，退出码 0（用于记录改造前基线）',
        '  --json                只输出 JSON 报告到 stdout',
        '  --keep-artifacts      保留截图与临时数据副本，结束时打印目录',
        '  --screenshot-dir <d>  截图输出目录（默认系统临时目录）',
        '  --min-messages <n>    自动选任务时要求的最少消息数（默认 6）',
        '  --timeout-ms <n>      页面就绪与等待的超时（默认 45000）',
        '  --browser <path>      浏览器可执行文件（默认自动探测 Edge/Chrome）',
        '  --viewport <WxH>      视口尺寸（默认 1440x900；如 1100x900 检查窄屏单列断点）',
      ].join('\n') + '\n'
    );
    return 0;
  }
  if (opts.viewport) {
    const m = /^(\d+)x(\d+)$/i.exec(String(opts.viewport).trim());
    if (!m) throw new Error(`--viewport 格式应为 宽x高，例如 1440x900（收到：${opts.viewport}）`);
    VIEWPORT.width = Math.max(360, Number(m[1]));
    VIEWPORT.height = Math.max(320, Number(m[2]));
  }

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'starup-task-layout-'));
  const artifactsDir = opts.keepArtifacts || opts.screenshotDir ? path.resolve(opts.screenshotDir || path.join(tmpRoot, 'artifacts')) : tmpRoot;
  let server = null;
  let tempDataDir = null;
  let browser = null;
  let exitCode = 0;
  let report = null;
  try {
    let baseUrl;
    if (opts.baseUrl) {
      baseUrl = String(opts.baseUrl).replace(/\/+$/, '');
    } else {
      const sourceDataDir = path.resolve(opts.dataDir || process.env.STARUP_DATA_DIR || path.join(REPO_ROOT, '.starup'));
      if (!fs.existsSync(path.join(sourceDataDir, 'web.db'))) {
        throw new Error(`找不到数据目录：${sourceDataDir}（用 --data-dir 指定含 web.db 的目录；仓库根 .starup 通常不含任务数据）`);
      }
      tempDataDir = path.join(tmpRoot, 'data');
      const copied = copyDataSnapshot(sourceDataDir, tempDataDir);
      log(`已复制数据副本 → ${tempDataDir}（${copied.join(', ')}）`);
      server = await startTempServer(opts, tempDataDir);
      baseUrl = server.baseUrl;
      log(`临时服务已就绪：${baseUrl}`);
    }
    const task = await pickTask(baseUrl, opts);
    log(`选中任务 ${task.id}（${task.messages} 条消息，status=${task.status ?? '未知'}）`);
    browser = await launchBrowser(opts, tmpRoot);
    log(`无头浏览器已启动：${browser.exe}`);
    const capture = await captureLayout(browser.client, browser.sid, { ...opts, baseUrl, taskId: task.id }, artifactsDir);
    const checks = buildChecks(capture.states, capture.tabs, VIEWPORT);
    report = {
      mode: opts.baseline ? 'baseline' : 'assert',
      generatedAt: new Date().toISOString(),
      task: { id: task.id, title: task.title, messages: task.messages, status: task.status, running: task.running },
      pageUrl: capture.taskUrl,
      viewport: VIEWPORT,
      thresholds: { composerBottomGapMaxPx: COMPOSER_BOTTOM_GAP_MAX_PX, pinnedDriftMaxPx: PINNED_DRIFT_MAX_PX, scrollEpsilonPx: SCROLL_EPSILON },
      pageReady: capture.ready,
      states: capture.states,
      tabs: capture.tabs,
      checks,
      passed: checks.every((c) => c.pass),
      diagnostics: { consoleErrors: capture.consoleErrors, networkFailures: capture.networkFailures, pageInfo: capture.pageInfo },
      artifacts: opts.keepArtifacts || opts.screenshotDir ? artifactsDir : null,
      screenshots: opts.keepArtifacts || opts.screenshotDir ? capture.screenshots : undefined,
      temporary: { tmpRoot },
    };
    if (!opts.baseline && !report.passed) exitCode = 1;
  } catch (e) {
    exitCode = 2;
    report = { mode: opts.baseline ? 'baseline' : 'assert', error: String(e && e.message ? e.message : e), generatedAt: new Date().toISOString(), temporary: { tmpRoot } };
    log(`失败：${report.error}`);
  } finally {
    if (browser) await browser.cleanup();
    if (server) {
      server.stop();
      await delay(300);
    }
  }

  // 清理临时数据副本与浏览器用户目录（永远清理）；
  // --keep-artifacts 时保留 tmpRoot 里的截图产物目录，否则整个 tmpRoot 一并删除。
  for (const dir of [tempDataDir, path.join(tmpRoot, 'browser-profile')]) {
    if (!dir) continue;
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
    } catch {
      /* 清理失败不改变结论 */
    }
  }
  if (!opts.keepArtifacts) {
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
    } catch {
      /* ignore */
    }
  }

  if (opts.json) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  else process.stdout.write(`${report.error ? `${formatReportError(report)}\n` : `${formatReport(report)}\n`}`);
  if (!opts.json) process.stderr.write(`[verify-task-layout] 退出码 ${exitCode}\n`);
  return exitCode;
}

function formatReportError(report) {
  return `任务详情页布局验证失败（环境/脚本错误）：${report.error}`;
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((e) => {
    process.stderr.write(`[verify-task-layout] 脚本异常：${e && e.stack ? e.stack : e}\n`);
    process.exitCode = 2;
  });
