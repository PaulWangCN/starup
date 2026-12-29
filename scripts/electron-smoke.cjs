#!/usr/bin/env node
'use strict';

/**
 * StarUp 桌面端真实 Electron 窗口冒烟验收（Windows / macOS，零额外依赖，Node >= 24）。
 *
 *   node scripts/electron-smoke.cjs                 # 构建 + 启动真实 Electron 窗口 + 巡检 + 截图 + 清理
 *   node scripts/electron-smoke.cjs --skip-build    # 复用现有 dist/ 与 web/dist/
 *
 * 设计：
 * - 用打包同款入口启动真实 Electron 进程（electron.exe . -> dist/desktop/main.js），不经过浏览器；
 * - 通过主进程已支持的环境变量完全隔离测试数据：STARUP_DESKTOP_USER_DATA / STARUP_DESKTOP_DATA_DIR 指向临时目录，
 *   STARUP_DESKTOP_E2E=1 打开调试端口支持并跳过多实例锁；STARUP_DESKTOP_DEBUG_PORT 打开 CDP；
 * - 用 Node 内置 fetch + WebSocket 连接 DevTools 协议（不安装 Playwright/Puppeteer）；
 * - 首次启动的桌面引导页（/api/setup）是预期行为：记录它出现，然后经同源 POST /api/setup/complete 完成后重载；
 * - 逐路由检查真实渲染结果（标题 / h1 / 主区文本 / 截图字节数）、console 与 page error、API 4xx/5xx、请求失败；
 * - 校验默认浅色主题、浅/深切换与持久化、松石青强调色、计算样式与已加载 CSS 中无紫色渐变；
 * - 用 CDP Page.captureScreenshot 保存真实 Electron 渲染内容截图；
 * - Windows 下用 PowerShell + user32 探测真实窗口是否可见（MainWindowHandle / IsWindowVisible / 窗口矩形）；
 * - 主进程日志（<临时 userData>/logs/main.log）与子进程输出检查 crash / uncaught；
 * - 结束时经 CDP Browser.close 优雅退出，超时用 taskkill /T /F 兜底，并清理临时目录；stdout 只输出 JSON 报告。
 *
 * 退出码：0 全部通过；1 存在失败项（报告 failures 中列明）；2 用法错误。
 */

const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const IS_WIN = process.platform === 'win32';
const ELECTRON_BIN = path.join(
  ROOT,
  'node_modules',
  'electron',
  'dist',
  IS_WIN ? 'electron.exe' : process.platform === 'darwin' ? 'Electron.app/Contents/MacOS/Electron' : 'electron',
);
const DEFAULT_SCREENSHOT_DIR = path.join(ROOT, 'docs', 'screenshots');

/** @type {{skipBuild:boolean, holdMs:number, timeoutMs:number, reportPath:string|null, screenshotDir:string, help:boolean}} */
const OPTIONS = parseArgs(process.argv.slice(2));

/** 巡检路由。required=任务要求必检的 7 个页面（首页/初始对话、对话、看板、模型、设置、自我迭代、评测）；其余为附加覆盖。 */
const ROUTES = [
  { name: 'chat', label: '对话', hash: '#/chat', title: '对话 · StarUp', root: '.chat-page', required: true },
  { name: 'inbox', label: '收件箱', hash: '#/inbox', title: '收件箱 · StarUp', required: false },
  { name: 'board', label: '看板', hash: '#/board', title: '看板 · StarUp', required: true },
  { name: 'tasks', label: '任务', hash: '#/tasks', title: '任务 · StarUp', required: true },
  { name: 'schedules', label: '定时任务', hash: '#/schedules', title: '定时任务 · StarUp', required: false },
  { name: 'capabilities', label: '能力', hash: '#/capabilities', title: '能力 · StarUp', root: '.capabilities-page', required: false },
  { name: 'models', label: '模型', hash: '#/models', title: '模型 · StarUp', required: true },
  { name: 'codegraph', label: '代码图谱', hash: '#/codegraph', title: '代码图谱 · StarUp', required: false },
  { name: 'mcp', label: 'MCP', hash: '#/mcp', title: 'MCP · StarUp', required: false },
  { name: 'settings', label: '设置', hash: '#/settings', title: '设置 · StarUp', required: true },
  { name: 'memory', label: '记忆', hash: '#/memory', title: '记忆 · StarUp', required: false },
  { name: 'usage', label: '用量', hash: '#/usage', title: '用量 · StarUp', required: false },
  { name: 'iteration', label: '自我迭代', hash: '#/iteration', title: '自迭代 · StarUp', required: true },
  { name: 'hooks', label: 'Hooks', hash: '#/hooks', title: 'Hooks · StarUp', root: '.hooks-page', required: false },
  { name: 'reliability', label: '可靠性', hash: '#/reliability', title: '可靠性 · StarUp', root: '.reliability-page', required: false },
  { name: 'evals', label: '评测', hash: '#/evals', title: '评测 · StarUp', root: '.evals-page', required: true },
];

const SCREENSHOTS = {
  homeLight: 'electron-home-light.png',
  homeDark: 'electron-home-dark.png',
  selfIteration: 'electron-self-iteration.png',
  reliability: 'electron-reliability.png',
  evals: 'electron-evals.png',
  capabilities: 'electron-capabilities.png',
};

/** 路由巡检（浅色）阶段额外留存的关键页面截图，不改动既有截图文件名。 */
const ROUTE_LIGHT_SCREENSHOTS = {
  board: 'electron-board-light.png',
  tasks: 'electron-tasks-light.png',
  inbox: 'electron-inbox-light.png',
  schedules: 'electron-schedules-light.png',
  models: 'electron-models-light.png',
  settings: 'electron-settings-light.png',
  memory: 'electron-memory-light.png',
  usage: 'electron-usage-light.png',
};

/** 深色主题下额外留存的关键页面截图（首页深色已有 electron-home-dark.png）。 */
const DARK_ROUTE_SCREENSHOTS = [
  { name: 'board', hash: '#/board', title: '看板 · StarUp', file: 'electron-board-dark.png' },
  { name: 'tasks', hash: '#/tasks', title: '任务 · StarUp', file: 'electron-tasks-dark.png' },
  { name: 'inbox', hash: '#/inbox', title: '收件箱 · StarUp', file: 'electron-inbox-dark.png' },
  { name: 'schedules', hash: '#/schedules', title: '定时任务 · StarUp', file: 'electron-schedules-dark.png' },
  { name: 'models', hash: '#/models', title: '模型 · StarUp', file: 'electron-models-dark.png' },
  { name: 'settings', hash: '#/settings', title: '设置 · StarUp', file: 'electron-settings-dark.png' },
  { name: 'capabilities', hash: '#/capabilities', title: '能力 · StarUp', root: '.capabilities-page', file: 'electron-capabilities-dark.png' },
  { name: 'evals', hash: '#/evals', title: '评测 · StarUp', root: '.evals-page', file: 'electron-evals-dark.png' },
  { name: 'reliability', hash: '#/reliability', title: '可靠性 · StarUp', root: '.reliability-page', file: 'electron-reliability-dark.png' },
  { name: 'iteration', hash: '#/iteration', title: '自迭代 · StarUp', file: 'electron-self-iteration-dark.png' },
];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function log(message) {
  process.stderr.write(`[electron-smoke] ${message}\n`);
}

function parseArgs(argv) {
  const opts = { skipBuild: false, holdMs: 0, timeoutMs: 90000, reportPath: null, screenshotDir: DEFAULT_SCREENSHOT_DIR, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const [key, inline] = arg.includes('=') ? [arg.slice(0, arg.indexOf('=')), arg.slice(arg.indexOf('=') + 1)] : [arg, undefined];
    const value = () => (inline !== undefined ? inline : argv[++i]);
    if (key === '--skip-build') opts.skipBuild = true;
    else if (key === '--hold') opts.holdMs = Math.max(0, Number(value()) || 0);
    else if (key === '--timeout') opts.timeoutMs = Math.max(10000, Number(value()) || 90000);
    else if (key === '--report') opts.reportPath = path.resolve(ROOT, value());
    else if (key === '--screenshot-dir') opts.screenshotDir = path.resolve(ROOT, value());
    else if (key === '--help' || key === '-h') opts.help = true;
    else {
      process.stderr.write(`未知参数：${arg}\n`);
      opts.help = true;
      opts.badArgs = true;
    }
  }
  return opts;
}

function usage() {
  process.stdout.write(
    [
      '用法：node scripts/electron-smoke.cjs [选项]',
      '',
      '  --skip-build          跳过 npm run build / build:desktop / web:build',
      '  --hold=<ms>           巡检与截图完成后保持窗口打开 N 毫秒（供人工/CUA 观察），再关闭',
      '  --timeout=<ms>        等待 Electron 页面/启动的总超时（默认 90000）',
      '  --report=<file>       额外把 JSON 报告写入文件',
      '  --screenshot-dir=dir  截图输出目录（默认 docs/screenshots）',
      '  --help                显示帮助',
      '',
      '退出码：0 通过；1 有失败项；2 用法错误。stdout 仅输出 JSON 报告。',
    ].join('\n') + '\n',
  );
}

function truncate(text, max) {
  const str = String(text == null ? '' : text);
  return str.length > max ? `${str.slice(0, max)}…(${str.length} chars)` : str;
}

function tailLines(text, count) {
  return String(text || '')
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0)
    .slice(-count);
}

function isMainModule() {
  return require.main === module;
}

/** 去掉一次性入口令牌，任何报告/日志中都不能落盘 desktop_token 明文。 */
function redactSecrets(text) {
  return String(text == null ? '' : text).replace(/([?&]desktop_token=)[^&#\s]*/gi, '$1<redacted>');
}

// ---------------------------------------------------------------- 构建

function runNpmScript(script, timeoutMs = 300000) {
  const started = Date.now();
  const res = spawnSync(`npm run ${script}`, {
    cwd: ROOT,
    shell: true,
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 32 * 1024 * 1024,
    windowsHide: true,
    env: { ...process.env, FORCE_COLOR: '0', NO_COLOR: '1' },
  });
  const output = `${res.stdout || ''}\n${res.stderr || ''}`;
  return {
    script,
    exitCode: res.status,
    signal: res.signal,
    ms: Date.now() - started,
    error: res.error ? String(res.error.message || res.error) : null,
    tail: tailLines(output, 8),
  };
}

function checkArtifacts() {
  const required = [
    ['dist/desktop/main.js', 'Electron 主进程编译产物'],
    ['dist/web/server.js', '内嵌本地服务编译产物'],
    ['web/dist/index.html', '前端构建产物'],
  ];
  const out = [];
  for (const [rel, label] of required) {
    const full = path.join(ROOT, rel);
    try {
      const stat = fs.statSync(full);
      out.push({ file: rel, label, exists: true, bytes: stat.size, mtime: stat.mtime.toISOString() });
    } catch {
      out.push({ file: rel, label, exists: false });
    }
  }
  return out;
}

// ---------------------------------------------------------------- CDP 客户端

class CdpClient {
  constructor(wsUrl, label = 'cdp') {
    this.wsUrl = wsUrl;
    this.label = label;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
    this.closed = false;
    this.ws = null;
  }

  async connect(timeoutMs = 10000) {
    if (typeof WebSocket !== 'function') throw new Error('当前 Node 缺少全局 WebSocket（需要 Node >= 22/24）');
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`${this.label}: WebSocket 连接超时`)), timeoutMs);
      this.ws.addEventListener(
        'open',
        () => {
          clearTimeout(timer);
          resolve();
        },
        { once: true },
      );
      this.ws.addEventListener(
        'error',
        (event) => {
          clearTimeout(timer);
          reject(new Error(`${this.label}: WebSocket 连接失败 ${event && event.message ? event.message : ''}`.trim()));
        },
        { once: true },
      );
    });
    this.ws.addEventListener('message', (event) => this.handleMessage(event.data));
    this.ws.addEventListener('close', () => {
      this.closed = true;
      for (const entry of this.pending.values()) {
        clearTimeout(entry.timer);
        entry.reject(new Error(`${this.label}: CDP 连接已关闭`));
      }
      this.pending.clear();
    });
  }

  handleMessage(data) {
    let text;
    if (typeof data === 'string') text = data;
    else if (data instanceof ArrayBuffer) text = Buffer.from(data).toString('utf8');
    else if (ArrayBuffer.isView(data)) text = Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('utf8');
    else text = String(data);
    let message;
    try {
      message = JSON.parse(text);
    } catch {
      return;
    }
    if (message.id) {
      const entry = this.pending.get(message.id);
      if (!entry) return;
      this.pending.delete(message.id);
      clearTimeout(entry.timer);
      if (message.error) entry.reject(new Error(`${this.label}: ${message.error.message || JSON.stringify(message.error)}`));
      else entry.resolve(message.result || {});
      return;
    }
    if (message.method) {
      const handlers = this.listeners.get(message.method);
      if (handlers) {
        for (const fn of handlers) {
          try {
            fn(message.params || {});
          } catch (err) {
            log(`事件处理异常 ${message.method}: ${err && err.message}`);
          }
        }
      }
    }
  }

  on(method, fn) {
    if (!this.listeners.has(method)) this.listeners.set(method, []);
    this.listeners.get(method).push(fn);
  }

  waitEvent(method, timeoutMs = 15000) {
    return new Promise((resolve, reject) => {
      const once = (params) => {
        clearTimeout(timer);
        const list = this.listeners.get(method) || [];
        const idx = list.indexOf(once);
        if (idx >= 0) list.splice(idx, 1);
        resolve(params);
      };
      const timer = setTimeout(() => {
        const list = this.listeners.get(method) || [];
        const idx = list.indexOf(once);
        if (idx >= 0) list.splice(idx, 1);
        reject(new Error(`${this.label}: 等待事件 ${method} 超时`));
      }, timeoutMs);
      this.on(method, once);
    });
  }

  send(method, params = {}, timeoutMs = 15000) {
    if (this.closed || !this.ws) return Promise.reject(new Error(`${this.label}: 连接未就绪`));
    const id = this.nextId;
    this.nextId += 1;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${this.label}: ${method} 超时（${timeoutMs}ms）`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  close() {
    try {
      if (this.ws) this.ws.close();
    } catch {
      /* ignore */
    }
  }
}

async function evaluate(cdp, expression, options = {}) {
  const { awaitPromise = true, timeoutMs = 15000 } = options;
  const res = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise, userGesture: true }, timeoutMs);
  if (res.exceptionDetails) {
    const desc = (res.exceptionDetails.exception && res.exceptionDetails.exception.description) || res.exceptionDetails.text || 'evaluate error';
    throw new Error(`页面脚本异常: ${String(desc).split('\n')[0]}`);
  }
  return res.result ? res.result.value : undefined;
}

async function waitFor(cdp, fnOrExpr, options = {}) {
  const { timeoutMs = 15000, intervalMs = 120, label = 'condition' } = options;
  const expression = typeof fnOrExpr === 'function' ? `(${fnOrExpr.toString()})()` : fnOrExpr;
  const started = Date.now();
  let lastError = null;
  while (Date.now() - started < timeoutMs) {
    try {
      const value = await evaluate(cdp, expression);
      if (value) return value;
    } catch (err) {
      lastError = err;
    }
    await sleep(intervalMs);
  }
  throw new Error(`等待超时（${label}, ${timeoutMs}ms）${lastError ? `: ${lastError.message}` : ''}`);
}

// ---------------------------------------------------------------- 进程与端口工具

function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === 'EPERM');
  }
}

async function waitProcessExit(pid, timeoutMs) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (!isProcessAlive(pid)) return true;
    await sleep(150);
  }
  return !isProcessAlive(pid);
}

function killTree(pid) {
  try {
    if (IS_WIN) {
      const res = spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { encoding: 'utf8', windowsHide: true, timeout: 15000 });
      return { tool: 'taskkill /PID /T /F', exitCode: res.status, output: tailLines(`${res.stdout || ''}\n${res.stderr || ''}`, 4) };
    }
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      process.kill(pid, 'SIGKILL');
    }
    return { tool: 'kill -9 -pid', exitCode: 0 };
  } catch (err) {
    return { tool: IS_WIN ? 'taskkill /PID /T /F' : 'kill', error: String(err && err.message) };
  }
}

/** Windows 上用 PowerShell + user32 确认真实顶层窗口可见（不依赖第三方包）。非 Windows 返回 null。 */
function probeWindowVisibility(pid, electronExe) {
  if (!IS_WIN) return null;
  const script = [
    '$ErrorActionPreference = "Stop"',
    'Add-Type -TypeDefinition @"',
    'using System;',
    'using System.Runtime.InteropServices;',
    'public static class StarUpWinProbe {',
    '  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }',
    '  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);',
    '  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);',
    '  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);',
    '  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();',
    '  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, System.Text.StringBuilder text, int count);',
    '}',
    '"@',
    `$targetPid = ${Number(pid)}`,
    `$exePath = ${JSON.stringify(String(electronExe || ''))}`,
    '$own = Get-Process -Id $targetPid -ErrorAction SilentlyContinue',
    '$procs = @(Get-Process -Name electron -ErrorAction SilentlyContinue | Where-Object { try { $_.Path -eq $exePath } catch { $false } })',
    'if ($own -and ($procs.Id -notcontains $own.Id)) { $procs = @($own) + $procs }',
    '$win = $null',
    'foreach ($p in $procs) { if ($p.MainWindowHandle -ne 0 -and ($win -eq $null -or $p.Id -eq $targetPid)) { $win = $p } }',
    '$result = [ordered]@{ found = $false; sessionId = $own.SessionId; electronPids = @($procs | ForEach-Object { $_.Id }) }',
    'if ($win -ne $null) {',
    '  $h = $win.MainWindowHandle',
    '  $rect = New-Object StarUpWinProbe+RECT',
    '  [void][StarUpWinProbe]::GetWindowRect($h, [ref]$rect)',
    '  $fg = [StarUpWinProbe]::GetForegroundWindow()',
    '  $sb = New-Object System.Text.StringBuilder 512',
    '  [void][StarUpWinProbe]::GetWindowText($fg, $sb, 512)',
    '  $result.found = $true',
    '  $result.pid = $win.Id',
    '  $result.handle = $h.ToInt64()',
    '  $result.title = $win.MainWindowTitle',
    '  $result.isVisible = [StarUpWinProbe]::IsWindowVisible($h)',
    '  $result.isMinimized = [StarUpWinProbe]::IsIconic($h)',
    '  $result.responding = $win.Responding',
    '  $result.rect = [ordered]@{ left = $rect.Left; top = $rect.Top; right = $rect.Right; bottom = $rect.Bottom; width = ($rect.Right - $rect.Left); height = ($rect.Bottom - $rect.Top) }',
    '  $result.foreground = ($fg -eq $h)',
    '  $result.foregroundTitle = $sb.ToString()',
    '}',
    '$result | ConvertTo-Json -Depth 6 -Compress',
  ].join('\n');
  const res = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], {
    encoding: 'utf8',
    timeout: 20000,
    windowsHide: true,
    maxBuffer: 1024 * 1024,
  });
  const raw = String(res.stdout || '').trim();
  if (!raw) {
    return { found: false, error: truncate(String(res.stderr || res.error || 'PowerShell 探测无输出').trim(), 400) };
  }
  try {
    const parsed = JSON.parse(raw.split(/\r?\n/).filter(Boolean).pop());
    return parsed;
  } catch (err) {
    return { found: false, error: `无法解析窗口探测输出: ${truncate(raw, 300)}` };
  }
}

// ---------------------------------------------------------------- 页面内脚本

/** 收集当前路由的渲染事实（标题、hash、h1、主区文本、主题与关键颜色）。 */
function pageSnapshotFn() {
  const root = document.documentElement;
  const rootStyle = getComputedStyle(root);
  const main = document.querySelector('main.app-main');
  const text = (main && main.innerText ? main.innerText : '').replace(/\s+/g, ' ').trim();
  const h1 = Array.from(document.querySelectorAll('main.app-main h1'))
    .map((el) => (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  const themeBtn = document.querySelector('.theme-toggle');
  const sidebar = document.querySelector('.app-sidebar');
  const shell = document.querySelector('.app-shell');
  const titlebar = document.querySelector('.desktop-titlebar');
  const sidebarBrand = document.querySelector('.app-sidebar .brand');
  const mainRect = main ? main.getBoundingClientRect() : null;
  const bodyStyle = getComputedStyle(document.body);
  const sidebarStyle = sidebar ? getComputedStyle(sidebar) : null;
  return {
    title: document.title,
    hash: location.hash,
    href: location.href,
    pathname: location.pathname,
    readyState: document.readyState,
    hasShell: Boolean(document.querySelector('.app-shell')),
    hasOnboarding: Boolean(document.querySelector('.onboarding')),
    pageLoading: Boolean(document.querySelector('.page-loading')),
    mainTextLength: text.length,
    mainTextSample: text.slice(0, 180),
    h1,
    navItems: Array.from(document.querySelectorAll('.app-nav .nav-item .nav-label'))
      .map((el) => (el.textContent || '').trim())
      .filter(Boolean),
    theme: root.dataset.theme || '',
    storedTheme: (() => {
      try {
        return localStorage.getItem('starup.theme');
      } catch {
        return null;
      }
    })(),
    themeToggleLabel: themeBtn ? (themeBtn.innerText || '').replace(/\s+/g, ' ').trim() : null,
    accentRaw: rootStyle.getPropertyValue('--accent').trim(),
    accentHoverRaw: rootStyle.getPropertyValue('--accent-hover').trim(),
    purpleRaw: rootStyle.getPropertyValue('--purple').trim(),
    bgVarRaw: rootStyle.getPropertyValue('--bg').trim(),
    sidebarVarRaw: rootStyle.getPropertyValue('--bg-sidebar').trim(),
    bodyBg: bodyStyle.backgroundColor,
    bodyColor: bodyStyle.color,
    sidebarBg: sidebarStyle ? sidebarStyle.backgroundColor : null,
    mainBg: main ? getComputedStyle(main).backgroundColor : null,
    sidebarLabel: (() => {
      const sub = document.querySelector('.brand-sub');
      return sub ? (sub.textContent || '').trim() : null;
    })(),
    desktopBridge: Boolean(window.starupDesktop),
    hasDesktopTitlebar: Boolean(titlebar),
    desktopTitlebarMenus: titlebar
      ? Array.from(titlebar.querySelectorAll('.desktop-titlebar-menu-button'))
          .map((el) => (el.textContent || '').trim())
          .filter(Boolean)
      : [],
    desktopTitlebarHeight: titlebar ? Math.round(titlebar.getBoundingClientRect().height) : null,
    desktopTitlebarTop: titlebar ? Math.round(titlebar.getBoundingClientRect().top) : null,
    desktopShellClass: Boolean(shell && shell.classList.contains('has-desktop-titlebar')),
    sidebarBrandDisplay: sidebarBrand ? getComputedStyle(sidebarBrand).display : null,
    mainTop: mainRect ? Math.round(mainRect.top) : null,
    viewport: { width: window.innerWidth, height: window.innerHeight, dpr: window.devicePixelRatio || 1 },
  };
}

/**
 * 扫描“计算样式”和“已加载样式表”中的渐变，判断是否存在紫色/紫罗兰色端点。
 * 规则：色相 235°–325°，饱和度 >= 0.30，亮度 0.12–0.90，alpha > 0.05；松石青（~182°）与石墨灰（低饱和）不会命中。
 * 同时返回松石青校验所需的 --accent / --purple 原始值。
 */
function pageGradientScanFn() {
  const PURPLE = { hueMin: 235, hueMax: 325, satMin: 0.3, lightMin: 0.12, lightMax: 0.9, alphaMin: 0.05 };

  function rgbToHsl(r, g, b) {
    const rn = r / 255;
    const gn = g / 255;
    const bn = b / 255;
    const max = Math.max(rn, gn, bn);
    const min = Math.min(rn, gn, bn);
    const l = (max + min) / 2;
    const d = max - min;
    let h = 0;
    let s = 0;
    if (d !== 0) {
      s = d / (1 - Math.abs(2 * l - 1));
      if (max === rn) h = 60 * (((gn - bn) / d) % 6);
      else if (max === gn) h = 60 * ((bn - rn) / d + 2);
      else h = 60 * ((rn - gn) / d + 4);
      if (h < 0) h += 360;
    }
    return { h, s, l };
  }

  function parseColors(text) {
    const colors = [];
    const pushHsl = (h, s, l, a, raw) => colors.push({ hue: Math.round(h), sat: Number(s.toFixed(3)), light: Number(l.toFixed(3)), alpha: Number(a.toFixed(3)), raw });
    const pushRgb = (r, g, b, a, raw) => {
      const hsl = rgbToHsl(r, g, b);
      pushHsl(hsl.h, hsl.s, hsl.l, a, raw);
    };
    const clamp = (v, max) => Math.max(0, Math.min(max, v));
    let m;
    const rgbRe = /rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:\s*[,/]\s*([\d.]+)(%?))?\s*\)/gi;
    while ((m = rgbRe.exec(text))) {
      const a = m[4] === undefined ? 1 : Number(m[4]) / (m[5] === '%' ? 100 : 1);
      pushRgb(clamp(Number(m[1]), 255), clamp(Number(m[2]), 255), clamp(Number(m[3]), 255), a, m[0]);
    }
    const hexRe = /#([0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})\b/gi;
    while ((m = hexRe.exec(text))) {
      let hex = m[1];
      if (hex.length === 3 || hex.length === 4) hex = hex.split('').map((c) => c + c).join('');
      const r = parseInt(hex.slice(0, 2), 16);
      const g = parseInt(hex.slice(2, 4), 16);
      const b = parseInt(hex.slice(4, 6), 16);
      const a = hex.length === 8 ? parseInt(hex.slice(6, 8), 16) / 255 : 1;
      pushRgb(r, g, b, a, m[0]);
    }
    const hslRe = /hsla?\(\s*([\d.]+)(?:deg)?[,\s]+([\d.]+)%[,\s]+([\d.]+)%(?:\s*[,/]\s*([\d.]+)(%?))?\s*\)/gi;
    while ((m = hslRe.exec(text))) {
      const a = m[4] === undefined ? 1 : Number(m[4]) / (m[5] === '%' ? 100 : 1);
      pushHsl(Number(m[1]) % 360, clamp(Number(m[2]) / 100, 1), clamp(Number(m[3]) / 100, 1), a, m[0]);
    }
    const oklchRe = /oklch\(\s*([\d.]+)(%?)\s+([\d.]+)\s+([\d.]+)(?:deg)?(?:\s*\/\s*([\d.]+)(%?))?\s*\)/gi;
    while ((m = oklchRe.exec(text))) {
      const l = m[2] === '%' ? Number(m[1]) / 100 : Number(m[1]);
      const c = Number(m[3]);
      const a = m[5] === undefined ? 1 : Number(m[5]) / (m[6] === '%' ? 100 : 1);
      colors.push({ hue: Math.round(Number(m[4]) % 360), chroma: c, oklchLight: Number(l.toFixed(3)), alpha: Number(a.toFixed(3)), raw: m[0], oklch: true });
    }
    return colors;
  }

  function isPurpleColor(c) {
    if (c.alpha <= PURPLE.alphaMin) return false;
    if (c.oklch) return c.hue >= 275 && c.hue <= 330 && c.chroma > 0.04 && c.oklchLight > 0.2 && c.oklchLight < 0.9;
    return c.hue >= PURPLE.hueMin && c.hue <= PURPLE.hueMax && c.sat >= PURPLE.satMin && c.light >= PURPLE.lightMin && c.light <= PURPLE.lightMax;
  }

  const result = {
    rule: PURPLE,
    computed: { elementsChecked: 0, gradientOwners: 0, gradientSamples: [], purple: [] },
    css: { sheets: 0, rulesScanned: 0, gradientRules: 0, gradientSamples: [], purple: [], inaccessibleSheets: 0 },
    accent: {},
  };

  const describe = (el) => {
    const cls = typeof el.className === 'string' ? el.className : el.className && el.className.baseVal ? el.className.baseVal : '';
    return `${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ''}${cls ? `.${cls.trim().split(/\s+/).slice(0, 3).join('.')}` : ''}`;
  };
  const inspectValue = (owner, pseudo, prop, value, sink) => {
    if (!value || value === 'none' || value.indexOf('gradient') < 0) return false;
    result.computed.gradientOwners += 1;
    const colors = parseColors(value);
    const bad = colors.filter(isPurpleColor);
    const sample = { owner: owner + pseudo, property: prop, value: value.length > 180 ? `${value.slice(0, 180)}…` : value, colors: colors.map((c) => c.raw).slice(0, 6) };
    if (result.computed.gradientSamples.length < 12) result.computed.gradientSamples.push(sample);
    if (bad.length) {
      result.computed.purple.push({ owner: owner + pseudo, property: prop, value: value.length > 260 ? `${value.slice(0, 260)}…` : value, colors: bad });
    }
    return true;
  };

  const all = Array.from(document.querySelectorAll('body *'));
  const limit = Math.min(all.length, 3000);
  for (let i = 0; i < limit; i += 1) {
    const el = all[i];
    const name = describe(el);
    const cs = getComputedStyle(el);
    result.computed.elementsChecked += 1;
    inspectValue(name, '', 'backgroundImage', cs.backgroundImage, 'computed');
    if (cs.background && cs.background.indexOf('gradient') >= 0) inspectValue(name, '', 'background', cs.background, 'computed');
    for (const pseudo of ['::before', '::after']) {
      let ps;
      try {
        ps = getComputedStyle(el, pseudo);
      } catch {
        continue;
      }
      if (!ps) continue;
      if (ps.content === 'none' || ps.content === 'normal') continue;
      inspectValue(name, pseudo, 'backgroundImage', ps.backgroundImage, 'computed');
    }
  }

  const gradientFnRe = /(?:repeating-)?(?:linear|radial|conic)-gradient\([^;{}]*/gi;
  const scanCssText = (cssText, source) => {
    if (!cssText || cssText.indexOf('gradient') < 0) return;
    let m;
    gradientFnRe.lastIndex = 0;
    while ((m = gradientFnRe.exec(cssText))) {
      const value = m[0].replace(/\s+/g, ' ').trim();
      result.css.gradientRules += 1;
      const colors = parseColors(value);
      const bad = colors.filter(isPurpleColor);
      if (result.css.gradientSamples.length < 12) {
        result.css.gradientSamples.push({ source, value: value.length > 180 ? `${value.slice(0, 180)}…` : value });
      }
      if (bad.length && result.css.purple.length < 30) {
        result.css.purple.push({ source, value: value.length > 260 ? `${value.slice(0, 260)}…` : value, colors: bad });
      }
    }
  };
  const walkRules = (rules, sheetHref) => {
    for (let i = 0; i < rules.length; i += 1) {
      const rule = rules[i];
      result.css.rulesScanned += 1;
      if (rule.cssRules && rule.cssRules.length) walkRules(rule.cssRules, sheetHref);
      let text = '';
      try {
        text = rule.cssText || '';
      } catch {
        text = '';
      }
      if (text.indexOf('gradient') >= 0) scanCssText(text, sheetHref);
    }
  };
  for (const sheet of Array.from(document.styleSheets)) {
    result.css.sheets += 1;
    let rules;
    try {
      rules = sheet.cssRules;
    } catch {
      result.css.inaccessibleSheets += 1;
      continue;
    }
    if (!rules) continue;
    walkRules(rules, sheet.href || 'inline-style');
  }

  const rootStyle = getComputedStyle(document.documentElement);
  const accent = rootStyle.getPropertyValue('--accent').trim();
  const accentHover = rootStyle.getPropertyValue('--accent-hover').trim();
  const purple = rootStyle.getPropertyValue('--purple').trim();
  const accentColors = parseColors(accent);
  const purpleTokenColors = parseColors(purple);
  result.accent = {
    accent,
    accentHover,
    purple,
    accentColors,
    purpleTokenColors,
    accentIsTeal: accentColors.length > 0 && accentColors.every((c) => c.hue >= 150 && c.hue <= 205 && c.sat >= 0.15),
    purpleTokenIsQuietGraphite: purpleTokenColors.length > 0 && purpleTokenColors.every((c) => !isPurpleColor(c)),
  };
  return result;
}

// ---------------------------------------------------------------- 报告

function createReport() {
  return {
    ok: false,
    tool: 'scripts/electron-smoke.cjs',
    startedAt: new Date().toISOString(),
    durationMs: 0,
    environment: {
      platform: process.platform,
      arch: process.arch,
      node: process.version,
      electronExe: ELECTRON_BIN,
      cwd: ROOT,
    },
    build: { skipped: OPTIONS.skipBuild, steps: [], artifacts: [] },
    temp: { userDataDir: null, dataDir: null, removed: null },
    electron: { pid: null, debugPort: null, browser: null, userAgent: null, exitCode: null, signal: null, gracefulExit: false, forceKilled: false },
    window: { cdp: null, desktopProbe: null },
    startup: {
      launchedAtMs: null,
      cdpReadyMs: null,
      pageTargetUrl: null,
      tokenStrippedFromAddress: null,
      onboardingShownOnFirstRun: null,
      setupBefore: null,
      setupCompletedViaApi: null,
      reloadMs: null,
      appShellReadyMs: null,
    },
    home: null,
    theme: {
      defaultTheme: null,
      defaultIsLight: null,
      toggledTheme: null,
      toggleBackTheme: null,
      storedAfterToggle: null,
      storedAfterToggleBack: null,
      light: null,
      dark: null,
      toggleChangedBackground: null,
    },
    routes: [],
    gradientScan: { lightHome: null, darkHome: null },
    console: { exceptions: [], errors: [], warnings: [], browserLogs: [] },
    network: { totalRequests: 0, apiResponses: [], api4xx: [], api5xx: [], failedRequests: [], externalHosts: [] },
    mainProcess: { logFile: null, logLines: 0, suspiciousLines: [], lastLines: [], stdoutTail: [], stderrTail: [], exit: null },
    screenshots: {},
    cua: { note: '脚本内用 CDP Page.captureScreenshot 与 Windows user32 探测；CUA 人工/工具复核见 docs/testing/electron-smoke.md' },
    cleanup: { browserCloseSent: false, processExited: false, forceKill: null, tempDirRemoved: false },
    failures: [],
    warnings: [],
    ok: false,
  };
}

function addFailure(report, code, message, detail) {
  const item = { code, message };
  if (detail !== undefined) item.detail = detail;
  report.failures.push(item);
  log(`FAIL [${code}] ${message}`);
}

function addWarning(report, code, message, detail) {
  const item = { code, message };
  if (detail !== undefined) item.detail = detail;
  report.warnings.push(item);
  log(`WARN [${code}] ${message}`);
}

// ---------------------------------------------------------------- 主流程

async function main() {
  const report = createReport();
  const started = Date.now();
  let child = null;
  let pageCdp = null;
  let browserCdp = null;
  let tempRoot = null;
  let holdTimer = null;
  const stdoutChunks = [];
  const stderrChunks = [];
  const MAX_CAPTURE = 256 * 1024;

  // 事件采集状态
  const state = {
    route: 'boot',
    inflight: new Map(),
    apiResponses: [],
    failures: [],
  };

  function setRoute(name) {
    state.route = name;
  }

  try {
    // ---------- 1. 构建
    log(OPTIONS.skipBuild ? '跳过构建（--skip-build）' : '构建：npm run build / build:desktop / web:build');
    if (!OPTIONS.skipBuild) {
      for (const script of ['build', 'build:desktop', 'web:build']) {
        const step = runNpmScript(script);
        report.build.steps.push(step);
        log(`  npm run ${script} -> exit=${step.exitCode} ${step.ms}ms`);
        if (step.exitCode !== 0) {
          addFailure(report, 'BUILD_FAILED', `npm run ${script} 失败（exit=${step.exitCode}）`, step.tail);
          break;
        }
      }
    }
    report.build.artifacts = checkArtifacts();
    for (const artifact of report.build.artifacts) {
      if (!artifact.exists) addFailure(report, 'ARTIFACT_MISSING', `缺少构建产物 ${artifact.file}（${artifact.label}）`);
    }
    if (report.failures.length) return; // 构建失败无法继续

    if (!fs.existsSync(ELECTRON_BIN)) {
      addFailure(report, 'ELECTRON_BIN_MISSING', `找不到 Electron 可执行文件：${ELECTRON_BIN}`);
      return;
    }

    // ---------- 2. 临时数据目录与调试端口
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'starup-electron-smoke-'));
    const dataDir = path.join(tempRoot, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    report.temp.userDataDir = tempRoot;
    report.temp.dataDir = dataDir;
    const debugPort = await getFreePort();
    report.electron.debugPort = debugPort;
    log(`临时 userData=${tempRoot}，CDP 端口=${debugPort}`);

    // ---------- 3. 启动真实 Electron
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    Object.assign(env, {
      STARUP_DESKTOP_E2E: '1',
      STARUP_DESKTOP_USER_DATA: tempRoot,
      STARUP_DESKTOP_DATA_DIR: dataDir,
      STARUP_DESKTOP_DEBUG_PORT: String(debugPort),
      STARUP_UPDATE_DISABLE_AUTOCHECK: '1',
      STARUP_UPDATE_AUTO_DOWNLOAD: '0',
      FORCE_COLOR: '0',
      NO_COLOR: '1',
    });
    report.startup.launchedAtMs = Date.now() - started;
    const launchStarted = Date.now();
    // windowsHide:false -> 真实可见窗口；detached 在 POSIX 下便于整组清理
    child = spawn(ELECTRON_BIN, ['.'], {
      cwd: ROOT,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: false,
      detached: !IS_WIN,
    });
    report.electron.pid = child.pid;
    let exitInfo = null;
    const exitPromise = new Promise((resolve) => {
      child.once('exit', (code, signal) => {
        exitInfo = { code, signal, at: Date.now() };
        resolve(exitInfo);
      });
    });
    child.once('error', (err) => {
      addFailure(report, 'ELECTRON_SPAWN_FAILED', `无法启动 Electron：${err.message}`);
    });
    child.stdout.on('data', (chunk) => {
      if (stdoutChunks.join('').length < MAX_CAPTURE) stdoutChunks.push(chunk.toString('utf8'));
    });
    child.stderr.on('data', (chunk) => {
      if (stderrChunks.join('').length < MAX_CAPTURE) stderrChunks.push(chunk.toString('utf8'));
    });

    // ---------- 4. 等待 CDP 页面目标（跳过加载中 data: 页面）
    const cdpBase = `http://127.0.0.1:${debugPort}`;
    let target = null;
    let browserVersion = null;
    const cdpDeadline = Date.now() + Math.min(OPTIONS.timeoutMs, 120000);
    let lastProbe = '';
    while (Date.now() < cdpDeadline) {
      if (exitInfo) {
        addFailure(report, 'ELECTRON_EXITED_EARLY', `Electron 在页面就绪前退出（code=${exitInfo.code}, signal=${exitInfo.signal}）`, tailLines(stderrChunks.join(''), 12));
        break;
      }
      try {
        const listRes = await fetch(`${cdpBase}/json/list`, { signal: AbortSignal.timeout(2000) });
        if (listRes.ok) {
          const list = await listRes.json();
          const pages = list.filter((t) => t.type === 'page');
          lastProbe = pages.map((t) => redactSecrets(t.url)).join(' | ');
          const appPage = pages.find((t) => /^http:\/\/127\.0\.0\.1:\d+\//.test(t.url || ''));
          if (appPage) {
            target = appPage;
            break;
          }
        }
      } catch {
        /* DevTools 端点尚未监听 */
      }
      await sleep(200);
    }
    if (!target) {
      if (!report.failures.length) {
        addFailure(report, 'CDP_TARGET_TIMEOUT', '等待 Electron 页面目标超时', { lastProbe, stdout: tailLines(stdoutChunks.join(''), 10), stderr: tailLines(stderrChunks.join(''), 10) });
      }
      return;
    }
    report.startup.cdpReadyMs = Date.now() - launchStarted;
    report.startup.pageTargetUrl = redactSecrets(target.url);
    try {
      const versionRes = await fetch(`${cdpBase}/json/version`, { signal: AbortSignal.timeout(3000) });
      if (versionRes.ok) browserVersion = await versionRes.json();
    } catch {
      /* 非关键 */
    }
    if (browserVersion) {
      report.electron.browser = browserVersion.Browser || null;
      report.electron.userAgent = browserVersion['User-Agent'] || null;
    }
    report.window.cdp = {
      targetId: target.id || null,
      title: target.title || null,
      url: redactSecrets(target.url),
      webSocketDebuggerUrl: target.webSocketDebuggerUrl || null,
    };

    // ---------- 5. 连接 CDP 并挂事件采集
    pageCdp = new CdpClient(target.webSocketDebuggerUrl, 'page');
    await pageCdp.connect(10000);

    pageCdp.on('Runtime.exceptionThrown', (params) => {
      const details = params.exceptionDetails || {};
      const text = (details.exception && (details.exception.description || details.exception.value)) || details.text || 'unknown exception';
      report.console.exceptions.push({
        route: state.route,
        text: truncate(String(text), 800),
        url: details.url || null,
        line: details.lineNumber,
        column: details.columnNumber,
      });
    });
    pageCdp.on('Runtime.consoleAPICalled', (params) => {
      const type = params.type || 'log';
      const text = (params.args || [])
        .map((a) => (a.value !== undefined ? String(a.value) : a.description !== undefined ? String(a.description) : a.type || ''))
        .join(' ')
        .trim();
      if (type === 'error' || type === 'assert') {
        report.console.errors.push({ route: state.route, type, text: truncate(text, 800), url: params.stackTrace && params.stackTrace.callFrames && params.stackTrace.callFrames[0] ? params.stackTrace.callFrames[0].url : null });
      } else if (type === 'warning') {
        report.console.warnings.push({ route: state.route, type, text: truncate(text, 400) });
      }
    });
    pageCdp.on('Log.entryAdded', (params) => {
      const entry = params.entry || {};
      const level = entry.level || 'info';
      if (level === 'error' || level === 'warning') {
        report.console.browserLogs.push({
          route: state.route,
          level,
          source: entry.source || null,
          text: truncate(entry.text || '', 600),
          url: entry.url || null,
        });
      }
    });
    pageCdp.on('Network.requestWillBeSent', (params) => {
      const req = params.request || {};
      const url = req.url || '';
      let sse = /\/api\/events(?:\?|$)/.test(url) || /\/api\/sessions\/[^/]+\/events(?:\?|$)/.test(url);
      state.inflight.set(params.requestId, { url, method: req.method || 'GET', type: params.type || '', startedAt: Date.now(), sse });
      report.network.totalRequests += 1;
      try {
        const parsed = new URL(url);
        const ourOrigin = `http://127.0.0.1:${debugPort}`;
        if (/^https?:$/.test(parsed.protocol) && parsed.origin !== new URL(target.url).origin && parsed.origin !== ourOrigin) {
          if (!report.network.externalHosts.includes(parsed.origin)) report.network.externalHosts.push(parsed.origin);
        }
      } catch {
        /* data: 等非 URL */
      }
    });
    pageCdp.on('Network.responseReceived', (params) => {
      const response = params.response || {};
      const url = response.url || '';
      const entry = state.inflight.get(params.requestId);
      if (entry) {
        if ((response.mimeType || '').includes('text/event-stream')) entry.sse = true;
        entry.status = response.status;
      }
      let pathname = '';
      let origin = '';
      try {
        const parsed = new URL(url);
        pathname = parsed.pathname;
        origin = parsed.origin;
      } catch {
        /* ignore */
      }
      if (origin && origin === new URL(target.url).origin && pathname.startsWith('/api/')) {
        const item = {
          route: state.route,
          method: entry ? entry.method : 'GET',
          path: pathname + (new URL(url).search || ''),
          status: response.status,
          mimeType: response.mimeType || null,
        };
        report.network.apiResponses.push(item);
        if (response.status >= 500) report.network.api5xx.push(item);
        else if (response.status >= 400) report.network.api4xx.push(item);
      }
    });
    pageCdp.on('Network.loadingFinished', (params) => {
      state.inflight.delete(params.requestId);
    });
    pageCdp.on('Network.loadingFailed', (params) => {
      const entry = state.inflight.get(params.requestId);
      state.inflight.delete(params.requestId);
      const errorText = params.errorText || 'unknown';
      if (params.canceled || /ERR_ABORTED/i.test(errorText)) return;
      const url = entry ? entry.url : `(request ${params.requestId})`;
      let origin = '';
      try {
        origin = new URL(url).origin;
      } catch {
        /* ignore */
      }
      const item = { route: state.route, url: truncate(url, 300), method: entry ? entry.method : null, type: params.type || (entry ? entry.type : null), errorText, ourOrigin: origin === new URL(target.url).origin };
      state.failures.push(item);
      if (item.ourOrigin) report.network.failedRequests.push(item);
    });

    await pageCdp.send('Runtime.enable');
    await pageCdp.send('Log.enable');
    await pageCdp.send('Page.enable');
    await pageCdp.send('Network.enable', { maxPostDataSize: 0 });
    await pageCdp.send('Network.setCacheDisabled', { cacheDisabled: true }).catch(() => undefined);

    // ---------- 6. 首屏：应出现桌面引导（或直接 app-shell）
    const firstState = await waitFor(
      pageCdp,
      () => {
        const boot = document.querySelector('.onboarding.is-boot');
        const onboarding = document.querySelector('.onboarding');
        const shell = document.querySelector('.app-shell');
        if (shell) return { kind: 'shell', title: document.title, url: location.href };
        if (onboarding && !boot) return { kind: 'onboarding', title: document.title, url: location.href };
        return null;
      },
      { timeoutMs: 40000, label: '首屏（引导页或 app-shell）' },
    ).catch(async (err) => {
      const diag = await evaluate(
        pageCdp,
        `(() => ({ title: document.title, url: location.href, readyState: document.readyState, body: (document.body && document.body.innerText || '').slice(0, 400), html: (document.getElementById('root') && document.getElementById('root').innerHTML || '').slice(0, 200) }))()`,
      ).catch((e) => ({ error: e.message }));
      addFailure(report, 'FIRST_SCREEN_TIMEOUT', 'Electron 首屏未就绪', { error: err.message, diag });
      return { kind: 'none' };
    });
    if (firstState.kind === 'none') return;
    report.startup.onboardingShownOnFirstRun = firstState.kind === 'onboarding';
    log(`首屏：${firstState.kind}（${firstState.url}）`);

    // 读取 / 完成首次引导（与桌面端“跳过 / 完成”按钮调用同一 API）
    const setupBeforeLoad = await evaluate(pageCdp, `fetch('/api/setup', { credentials: 'same-origin' }).then((r) => r.json().then((j) => ({ status: r.status, body: j })))`).catch((err) => ({ error: err.message }));
    report.startup.setupBefore = setupBeforeLoad;
    const completedAlready = setupBeforeLoad && setupBeforeLoad.body && setupBeforeLoad.body.completed === true;
    if (!completedAlready) {
      const complete = await evaluate(
        pageCdp,
        `fetch('/api/setup/complete', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: '{}' }).then((r) => r.json().then((j) => ({ status: r.status, body: j })))`,
      ).catch((err) => ({ error: err.message }));
      report.startup.setupCompletedViaApi = complete;
      if (!complete || complete.status !== 200 || !complete.body || !complete.body.completed) {
        addFailure(report, 'SETUP_COMPLETE_FAILED', '无法经 /api/setup/complete 完成首次引导', complete);
        return;
      }
    } else {
      report.startup.setupCompletedViaApi = { skipped: true, reason: '首次加载时 setup.completed 已为 true（非全新数据目录？）' };
    }

    // 重载以捕获完整首屏网络请求，并进入正常 app-shell
    setRoute('home');
    report.network.totalRequests = 0; // 从重载开始统计数据，引导阶段请求记入 report.startup.setupBefore / setupCompletedViaApi
    const loadEvent = pageCdp.waitEvent('Page.loadEventFired', 20000).catch(() => null);
    const reloadStarted = Date.now();
    await pageCdp.send('Page.reload', { ignoreCache: true });
    await loadEvent;
    await waitFor(pageCdp, () => Boolean(document.querySelector('.app-shell')) && document.title === '对话 · StarUp', {
      timeoutMs: 30000,
      label: '重载后 app-shell / 首页',
    }).catch(async (err) => {
      const diag = await evaluate(pageCdp, `(() => ({ title: document.title, url: location.href, text: (document.body && document.body.innerText || '').slice(0, 300), onboarding: Boolean(document.querySelector('.onboarding')), boot: Boolean(document.querySelector('.onboarding.is-boot')) }))()`).catch((e) => ({ error: e.message }));
      addFailure(report, 'RELOAD_SHELL_TIMEOUT', '完成引导后重载未进入首页 app-shell', { error: err.message, diag });
      return null;
    });
    if (report.failures.some((f) => f.code === 'RELOAD_SHELL_TIMEOUT')) return;
    report.startup.reloadMs = Date.now() - reloadStarted;
    report.startup.appShellReadyMs = Date.now() - launchStarted;
    // 一次性 desktop_token 不得停留在最终地址栏（应已被 302 换为 HttpOnly Cookie 并从 URL 移除）
    const addressAfterBoot = await evaluate(pageCdp, `({ href: location.href, search: location.search, hash: location.hash })`);
    report.startup.addressAfterBoot = { href: redactSecrets(addressAfterBoot.href), hash: addressAfterBoot.hash };
    report.startup.tokenStrippedFromAddress = !/desktop_token=/.test(addressAfterBoot.href || '');
    if (!report.startup.tokenStrippedFromAddress) addFailure(report, 'TOKEN_IN_ADDRESS', '最终页面地址仍包含 desktop_token 查询参数（应被 302 去掉并换成 HttpOnly Cookie）');

    // ---------- 工具：等待网络安静、路由就绪、采样、截图
    async function settle({ quietMs = 450, maxMs = 4000, minMs = 250 } = {}) {
      const begin = Date.now();
      let quietSince = 0;
      await sleep(minMs);
      while (Date.now() - begin < maxMs) {
        const pending = Array.from(state.inflight.values()).filter((r) => !r.sse && Date.now() - r.startedAt < 8000 && !/\/api\/events(?:\?|$)/.test(r.url));
        if (pending.length === 0) {
          if (!quietSince) quietSince = Date.now();
          if (Date.now() - quietSince >= quietMs) return true;
        } else {
          quietSince = 0;
        }
        await sleep(80);
      }
      return false;
    }

    async function screenshot(widthExpected) {
      const shot = await pageCdp.send('Page.captureScreenshot', { format: 'png', fromSurface: true, captureBeyondViewport: false }, 20000);
      const buffer = Buffer.from(shot.data || '', 'base64');
      const png = buffer.length > 24 && buffer.slice(1, 4).toString('ascii') === 'PNG';
      const width = png ? buffer.readUInt32BE(16) : null;
      const height = png ? buffer.readUInt32BE(20) : null;
      return { buffer, png, bytes: buffer.length, width, height, fitsViewport: widthExpected ? width === widthExpected.width && height === widthExpected.height : null };
    }

    async function saveShot(shot, filePath) {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, shot.buffer);
      return { file: path.relative(ROOT, filePath).split(path.sep).join('/'), bytes: shot.bytes, width: shot.width, height: shot.height, png: shot.png };
    }

    function issuesForRoute(routeName) {
      return {
        exceptions: report.console.exceptions.filter((e) => e.route === routeName),
        consoleErrors: report.console.errors.filter((e) => e.route === routeName),
        api4xx: report.network.api4xx.filter((e) => e.route === routeName),
        api5xx: report.network.api5xx.filter((e) => e.route === routeName),
        failedRequests: report.network.failedRequests.filter((e) => e.route === routeName),
        browserLogErrors: report.console.browserLogs.filter((e) => e.route === routeName && e.level === 'error'),
      };
    }

    function evaluateRouteFailures(routeName, required) {
      const issues = issuesForRoute(routeName);
      const prefix = required ? '' : '（附加路由）';
      if (issues.exceptions.length) addFailure(report, 'PAGE_EXCEPTION', `${prefix}路由 ${routeName} 出现未捕获异常`, issues.exceptions);
      if (issues.consoleErrors.length) addFailure(report, 'CONSOLE_ERROR', `${prefix}路由 ${routeName} 出现 console.error`, issues.consoleErrors);
      if (issues.api5xx.length) addFailure(report, 'API_5XX', `${prefix}路由 ${routeName} 出现 API 5xx`, issues.api5xx);
      if (issues.failedRequests.length) addFailure(report, 'REQUEST_FAILED', `${prefix}路由 ${routeName} 出现本机请求失败`, issues.failedRequests);
      const csp = issues.browserLogErrors.filter((e) => /content security policy|refused to (load|execute|apply|connect)/i.test(e.text || ''));
      if (csp.length) addFailure(report, 'CSP_VIOLATION', `${prefix}路由 ${routeName} 出现 CSP 违规`, csp);
      return issues;
    }

    const savedShots = {};
    let darkHomeShot = null;
    const shotDir = OPTIONS.screenshotDir;
    const homeBefore = await evaluate(pageCdp, `(${pageSnapshotFn.toString()})()`);
    const viewport = homeBefore.viewport;

    // ---------- 7. 首屏采样 + 浅色截图
    await waitFor(pageCdp, () => Boolean(document.querySelector('.chat-page')) && !document.querySelector('.page-loading'), { timeoutMs: 15000, label: '首页对话内容' });
    await settle();
    setRoute('home');
    const homeSnap = await evaluate(pageCdp, `(${pageSnapshotFn.toString()})()`);
    const homeScanLight = await evaluate(pageCdp, `(${pageGradientScanFn.toString()})()`);
    const shotHomeLight = await screenshot(viewport);
    savedShots[SCREENSHOTS.homeLight] = await saveShot(shotHomeLight, path.join(shotDir, SCREENSHOTS.homeLight));
    report.screenshots[SCREENSHOTS.homeLight] = savedShots[SCREENSHOTS.homeLight];
    report.home = {
      ready: homeSnap.hasShell && !homeSnap.pageLoading && homeSnap.mainTextLength > 0,
      hash: homeSnap.hash,
      required: true,
      snapshot: homeSnap,
      gradientScan: homeScanLight,
      screenshot: { bytes: shotHomeLight.bytes, width: shotHomeLight.width, height: shotHomeLight.height, png: shotHomeLight.png, savedTo: savedShots[SCREENSHOTS.homeLight].file },
    };
    report.gradientScan.lightHome = homeScanLight;

    // 桌面自绘标题条（Windows / Linux）与精简菜单入口校验
    if (process.platform !== 'darwin') {
      if (!homeSnap.hasDesktopTitlebar || !homeSnap.desktopShellClass) {
        addFailure(report, 'TITLEBAR_MISSING', '桌面端未渲染自绘标题条 .desktop-titlebar');
      }
      if (JSON.stringify(homeSnap.desktopTitlebarMenus) !== JSON.stringify(['文件', '帮助'])) {
        addFailure(report, 'TITLEBAR_MENUS', `标题条只应保留「文件」「帮助」两个菜单入口，实际 ${JSON.stringify(homeSnap.desktopTitlebarMenus)}`);
      }
      if (homeSnap.desktopTitlebarHeight !== 40 || homeSnap.desktopTitlebarTop !== 0) {
        addFailure(report, 'TITLEBAR_GEOMETRY', `标题条应为顶部 40px，实际 top=${homeSnap.desktopTitlebarTop} height=${homeSnap.desktopTitlebarHeight}`);
      }
      if (homeSnap.sidebarBrandDisplay !== 'none') {
        addFailure(report, 'TITLEBAR_BRAND_DUP', `自绘标题条启用后侧栏原品牌区应隐藏，实际 display=${homeSnap.sidebarBrandDisplay}`);
      }
      if (homeSnap.mainTop !== 40) {
        addFailure(report, 'TITLEBAR_OFFSET', `主内容区应从 40px 开始，实际 mainTop=${homeSnap.mainTop}`);
      }
    } else if (homeSnap.hasDesktopTitlebar) {
      addFailure(report, 'TITLEBAR_MACOS', 'macOS 应使用原生标题栏与原生应用菜单，不应渲染自绘标题条');
    }

    // ---------- 8. 主题校验（默认浅色 -> 深色 -> 还原浅色）
    report.theme.light = {
      theme: homeSnap.theme,
      storedTheme: homeSnap.storedTheme,
      toggleLabel: homeSnap.themeToggleLabel,
      bodyBg: homeSnap.bodyBg,
      sidebarBg: homeSnap.sidebarBg,
      mainBg: homeSnap.mainBg,
      accent: homeSnap.accentRaw,
      purple: homeSnap.purpleRaw,
    };
    report.theme.defaultTheme = homeSnap.theme;
    report.theme.defaultIsLight = homeSnap.theme === 'light' && /浅色/.test(homeSnap.themeToggleLabel || '');
    if (homeSnap.theme !== 'light') addFailure(report, 'THEME_DEFAULT', `全新数据目录首屏主题应为 light，实际为 ${homeSnap.theme || '(空)'}`);
    if (!homeSnap.themeToggleLabel || !/浅色/.test(homeSnap.themeToggleLabel)) addWarning(report, 'THEME_LABEL', `首屏主题按钮文案不是预期的浅色：${homeSnap.themeToggleLabel}`);

    // 切到深色
    setRoute('home');
    const clickToggle = `(() => { const b = document.querySelector('.theme-toggle'); if (!b) return false; b.click(); return true; })()`;
    const clickedDark = await evaluate(pageCdp, clickToggle);
    if (!clickedDark) addFailure(report, 'THEME_TOGGLE_MISSING', '找不到主题切换按钮 .theme-toggle');
    else {
      await waitFor(pageCdp, () => document.documentElement.dataset.theme === 'dark', { timeoutMs: 5000, label: '切换到深色主题' }).catch((err) => addFailure(report, 'THEME_TOGGLE_DARK', err.message));
      await sleep(450);
      const darkSnap = await evaluate(pageCdp, `(${pageSnapshotFn.toString()})()`);
      const darkScan = await evaluate(pageCdp, `(${pageGradientScanFn.toString()})()`);
      const shotHomeDark = await screenshot(viewport);
      darkHomeShot = shotHomeDark;
      savedShots[SCREENSHOTS.homeDark] = await saveShot(shotHomeDark, path.join(shotDir, SCREENSHOTS.homeDark));
      report.screenshots[SCREENSHOTS.homeDark] = savedShots[SCREENSHOTS.homeDark];
      report.gradientScan.darkHome = darkScan;
      report.theme.dark = {
        theme: darkSnap.theme,
        storedTheme: darkSnap.storedTheme,
        toggleLabel: darkSnap.themeToggleLabel,
        bodyBg: darkSnap.bodyBg,
        sidebarBg: darkSnap.sidebarBg,
        mainBg: darkSnap.mainBg,
        accent: darkSnap.accentRaw,
        purple: darkSnap.purpleRaw,
        screenshot: { bytes: shotHomeDark.bytes, width: shotHomeDark.width, height: shotHomeDark.height, png: shotHomeDark.png, savedTo: savedShots[SCREENSHOTS.homeDark].file },
      };
      report.theme.toggledTheme = darkSnap.theme;
      report.theme.storedAfterToggle = darkSnap.storedTheme;
      report.theme.toggleChangedBackground = darkSnap.bodyBg !== homeSnap.bodyBg;
      if (darkSnap.theme !== 'dark') addFailure(report, 'THEME_TOGGLE_DARK', '点击主题按钮后 data-theme 未变为 dark');
      if (darkSnap.storedTheme !== 'dark') addFailure(report, 'THEME_PERSIST', `切换深色后 localStorage['starup.theme'] 应为 dark，实际 ${darkSnap.storedTheme}`);
      if (!report.theme.toggleChangedBackground) addFailure(report, 'THEME_NO_VISUAL_CHANGE', `浅/深主题 body 背景色相同（${darkSnap.bodyBg}）`);
      if (shotHomeDark.bytes <= 12000) addFailure(report, 'SCREENSHOT_BLANK', `深色首页截图过小（${shotHomeDark.bytes} B），疑似空白`);
      // 深色下也必须无紫色渐变、强调色为松石青
      if (darkScan.computed.purple.length || darkScan.css.purple.length) addFailure(report, 'PURPLE_GRADIENT_DARK', '深色主题仍存在紫色渐变', { computed: darkScan.computed.purple.slice(0, 5), css: darkScan.css.purple.slice(0, 5) });
      if (!darkScan.accent.accentIsTeal) addFailure(report, 'ACCENT_NOT_TEAL_DARK', `深色主题强调色不是松石青：${darkScan.accent.accent}`);
      if (!darkScan.accent.purpleTokenIsQuietGraphite) addFailure(report, 'PURPLE_TOKEN_DARK', `深色主题 --purple 令牌仍偏紫：${darkScan.accent.purple}`);

      // 切回浅色
      await evaluate(pageCdp, clickToggle);
      await waitFor(pageCdp, () => document.documentElement.dataset.theme === 'light', { timeoutMs: 5000, label: '切回浅色主题' }).catch((err) => addFailure(report, 'THEME_TOGGLE_LIGHT', err.message));
      await sleep(350);
      const backSnap = await evaluate(pageCdp, `(${pageSnapshotFn.toString()})()`);
      report.theme.toggleBackTheme = backSnap.theme;
      report.theme.storedAfterToggleBack = backSnap.storedTheme;
      if (backSnap.theme !== 'light') addFailure(report, 'THEME_TOGGLE_LIGHT', '再次点击主题按钮后 data-theme 未回到 light');
      if (backSnap.storedTheme !== 'light') addFailure(report, 'THEME_PERSIST', `切回浅色后 localStorage['starup.theme'] 应为 light，实际 ${backSnap.storedTheme}`);
      if (backSnap.bodyBg !== homeSnap.bodyBg) addFailure(report, 'THEME_ROUNDTRIP', `浅→深→浅后背景色未还原：${homeSnap.bodyBg} -> ${backSnap.bodyBg}`);
    }

    // 浅色首页的样式断言
    if (homeScanLight.computed.purple.length || homeScanLight.css.purple.length) {
      addFailure(report, 'PURPLE_GRADIENT_LIGHT', '浅色首页仍存在紫色渐变', { computed: homeScanLight.computed.purple.slice(0, 5), css: homeScanLight.css.purple.slice(0, 5) });
    }
    if (!homeScanLight.accent.accentIsTeal) addFailure(report, 'ACCENT_NOT_TEAL_LIGHT', `浅色主题强调色不是松石青：${homeScanLight.accent.accent}`);
    if (!homeScanLight.accent.purpleTokenIsQuietGraphite) addFailure(report, 'PURPLE_TOKEN_LIGHT', `浅色主题 --purple 令牌仍偏紫：${homeScanLight.accent.purple}`);
    if (shotHomeLight.bytes <= 12000) addFailure(report, 'SCREENSHOT_BLANK', `浅色首页截图过小（${shotHomeLight.bytes} B），疑似空白`);
    if (!shotHomeLight.png || (report.theme.toggledTheme === 'dark' && (!darkHomeShot || !darkHomeShot.png))) addFailure(report, 'SCREENSHOT_INVALID', '首页截图不是合法 PNG');

    // ---------- 9. Windows 真实窗口可见性探测（在窗口仍打开时执行）
    report.window.desktopProbe = probeWindowVisibility(child.pid, ELECTRON_BIN);
    const probe = report.window.desktopProbe;
    if (probe) {
      if (!probe.found) addFailure(report, 'WINDOW_NOT_FOUND', '未能在桌面会话中找到 Electron 顶层窗口', probe);
      else {
        if (!probe.isVisible) addFailure(report, 'WINDOW_NOT_VISIBLE', 'Electron 主窗口存在但 IsWindowVisible=false', probe);
        if (probe.rect && (probe.rect.width < 400 || probe.rect.height < 300)) addFailure(report, 'WINDOW_TOO_SMALL', `Electron 窗口尺寸异常：${probe.rect.width}x${probe.rect.height}`, probe);
        if (probe.responding === false) addFailure(report, 'WINDOW_NOT_RESPONDING', 'Electron 主窗口无响应', probe);
      }
    } else {
      addWarning(report, 'WINDOW_PROBE_SKIPPED', '非 Windows 平台：跳过 user32 顶层窗口探测');
    }

    // ---------- 10. 逐路由巡检
    const homeIssues = evaluateRouteFailures('home', true);
    report.home.issues = homeIssues;
    for (const spec of ROUTES) {
      setRoute(spec.name);
      const routeStarted = Date.now();
      try {
        await evaluate(pageCdp, `(() => { if (location.hash === ${JSON.stringify(spec.hash)}) { window.dispatchEvent(new HashChangeEvent('hashchange')); } else { location.hash = ${JSON.stringify(spec.hash)}; } return true; })()`);
      } catch (err) {
        addFailure(report, 'ROUTE_NAVIGATE_FAILED', `无法导航到 ${spec.hash}：${err.message}`);
      }
      // waitFor 会把函数序列化后在页面里执行，因此路由名/title/root 必须作为字面量内联，不能引用 Node 侧闭包变量
      const rootExpr = spec.root ? `Boolean(document.querySelector(${JSON.stringify(spec.root)}))` : 'true';
      const readyExpr = `(() => {
        const shell = document.querySelector('.app-shell');
        const loading = Boolean(document.querySelector('.page-loading'));
        const main = document.querySelector('main.app-main');
        const text = ((main && main.innerText) || '').trim();
        return Boolean(shell) && !loading && document.title === ${JSON.stringify(spec.title)} && text.length > 0 && (${rootExpr});
      })()`;
      let ready = false;
      let readyError = null;
      try {
        await waitFor(pageCdp, readyExpr, { timeoutMs: 15000, intervalMs: 100, label: `${spec.name} 路由就绪` });
        ready = true;
      } catch (err) {
        readyError = err.message;
      }
      const readyMs = Date.now() - routeStarted;
      if (ready) {
        await settle({ minMs: 220, quietMs: 400, maxMs: 3500 });
      }
      const snap = await evaluate(pageCdp, `(${pageSnapshotFn.toString()})()`).catch((err) => ({ error: err.message }));
      const scan = ready ? await evaluate(pageCdp, `(${pageGradientScanFn.toString()})()`).catch((err) => ({ error: err.message })) : null;
      let routeShot = null;
      if (ready && snap && !snap.error) {
        try {
          routeShot = await screenshot(snap.viewport);
        } catch (err) {
          addWarning(report, 'ROUTE_SCREENSHOT_FAILED', `路由 ${spec.name} 截图失败：${err.message}`);
        }
      }
      let selfIterationSaved = null;
      let reliabilitySaved = null;
      let evalsSaved = null;
      let capabilitiesSaved = null;
      if (spec.name === 'iteration' && routeShot) {
        selfIterationSaved = await saveShot(routeShot, path.join(shotDir, SCREENSHOTS.selfIteration));
        report.screenshots[SCREENSHOTS.selfIteration] = selfIterationSaved;
      }
      if (spec.name === 'reliability' && routeShot) {
        reliabilitySaved = await saveShot(routeShot, path.join(shotDir, SCREENSHOTS.reliability));
        report.screenshots[SCREENSHOTS.reliability] = reliabilitySaved;
      }
      if (spec.name === 'evals' && routeShot) {
        evalsSaved = await saveShot(routeShot, path.join(shotDir, SCREENSHOTS.evals));
        report.screenshots[SCREENSHOTS.evals] = evalsSaved;
      }
      if (spec.name === 'capabilities' && routeShot) {
        capabilitiesSaved = await saveShot(routeShot, path.join(shotDir, SCREENSHOTS.capabilities));
        report.screenshots[SCREENSHOTS.capabilities] = capabilitiesSaved;
      }
      const extraLightFile = ROUTE_LIGHT_SCREENSHOTS[spec.name];
      if (extraLightFile && routeShot) {
        savedShots[extraLightFile] = await saveShot(routeShot, path.join(shotDir, extraLightFile));
        report.screenshots[extraLightFile] = savedShots[extraLightFile];
      }
      const routeIssues = evaluateRouteFailures(spec.name, spec.required);
      const readyDiag = ready ? null : await evaluate(pageCdp, `(() => ({ title: document.title, url: location.href, hash: location.hash, loading: Boolean(document.querySelector('.page-loading')), text: ((document.querySelector('main.app-main') || document.body || {}).innerText || '').slice(0, 300) }))()`).catch((e) => ({ error: e.message }));
      const blank = !ready || !snap || snap.error || !snap.hasShell || snap.pageLoading || snap.mainTextLength === 0;
      const entry = {
        name: spec.name,
        label: spec.label,
        hash: spec.hash,
        required: spec.required,
        ready,
        readyMs,
        readyError,
        readyDiag,
        blank,
        title: snap && !snap.error ? snap.title : null,
        hashActual: snap && !snap.error ? snap.hash : null,
        h1: snap && !snap.error ? snap.h1 : [],
        mainTextLength: snap && !snap.error ? snap.mainTextLength : 0,
        mainTextSample: snap && !snap.error ? snap.mainTextSample : null,
        theme: snap && !snap.error ? snap.theme : null,
        screenshot: routeShot ? { bytes: routeShot.bytes, width: routeShot.width, height: routeShot.height, png: routeShot.png } : null,
        selfIterationScreenshot: selfIterationSaved,
        gradientPurple: scan && !scan.error ? { computed: scan.computed.purple.length, css: scan.css.purple.length, samples: scan.computed.purple.slice(0, 3).concat(scan.css.purple.slice(0, 3)) } : null,
        accentIsTeal: scan && !scan.error ? scan.accent.accentIsTeal : null,
        issues: routeIssues,
      };
      report.routes.push(entry);
      if (blank) addFailure(report, 'ROUTE_BLANK', `${spec.required ? '' : '（附加路由）'}路由 ${spec.name}（${spec.hash}）未就绪/空白`, { readyError, readyDiag, title: entry.title, textLen: entry.mainTextLength });
      else if (routeShot && routeShot.bytes <= 12000) addFailure(report, 'ROUTE_SCREENSHOT_BLANK', `${spec.required ? '' : '（附加路由）'}路由 ${spec.name} 截图仅 ${routeShot.bytes} B，疑似空白`);
      if (ready && scan && !scan.error) {
        if (scan.computed.purple.length || scan.css.purple.length) addFailure(report, 'PURPLE_GRADIENT_ROUTE', `路由 ${spec.name} 存在紫色渐变`, { computed: scan.computed.purple.slice(0, 3), css: scan.css.purple.slice(0, 3) });
        if (!scan.accent.accentIsTeal) addFailure(report, 'ACCENT_NOT_TEAL_ROUTE', `路由 ${spec.name} 强调色不是松石青：${scan.accent.accent}`);
      }
      log(`路由 ${spec.name.padEnd(10)} ready=${ready} ${readyMs}ms ${entry.blank ? 'BLANK' : `text=${entry.mainTextLength}`} h1=[${entry.h1.join(' / ')}]`);
    }

    // ---------- 10b. 深色主题关键页面截图（验证深浅两套令牌在主要页面的实际呈现）
    if (report.theme.toggledTheme === 'dark') {
      const toggleTheme = `(() => { const b = document.querySelector('.theme-toggle'); if (!b) return false; b.click(); return true; })()`;
      const clickedBackDark = await evaluate(pageCdp, toggleTheme);
      if (!clickedBackDark) {
        addWarning(report, 'DARK_SCREENSHOT_SKIPPED', '找不到主题切换按钮，跳过深色关键页面截图');
      } else {
        try {
          await waitFor(pageCdp, () => document.documentElement.dataset.theme === 'dark', { timeoutMs: 5000, label: '深色截图切换主题' });
          await sleep(250);
          for (const spec of DARK_ROUTE_SCREENSHOTS) {
            setRoute(spec.name);
            try {
              await evaluate(pageCdp, `(() => { if (location.hash === ${JSON.stringify(spec.hash)}) { window.dispatchEvent(new HashChangeEvent('hashchange')); } else { location.hash = ${JSON.stringify(spec.hash)}; } return true; })()`);
              const rootExpr = spec.root ? `Boolean(document.querySelector(${JSON.stringify(spec.root)}))` : 'true';
              const readyExpr = `(() => {
                const shell = document.querySelector('.app-shell');
                const loading = Boolean(document.querySelector('.page-loading'));
                const main = document.querySelector('main.app-main');
                const text = ((main && main.innerText) || '').trim();
                return Boolean(shell) && !loading && document.title === ${JSON.stringify(spec.title)} && text.length > 0 && (${rootExpr});
              })()`;
              await waitFor(pageCdp, readyExpr, { timeoutMs: 15000, intervalMs: 100, label: `${spec.name} 深色路由就绪` });
              await settle({ minMs: 200, quietMs: 400, maxMs: 3000 });
              const snap = await evaluate(pageCdp, `(${pageSnapshotFn.toString()})()`);
              const shot = await screenshot(snap.viewport);
              savedShots[spec.file] = await saveShot(shot, path.join(shotDir, spec.file));
              report.screenshots[spec.file] = savedShots[spec.file];
              if (shot.bytes <= 12000) addFailure(report, 'DARK_SCREENSHOT_BLANK', `深色截图 ${spec.file} 仅 ${shot.bytes} B，疑似空白`);
              log(`深色截图 ${spec.name.padEnd(12)} ${shot.bytes} B`);
            } catch (err) {
              addWarning(report, 'DARK_SCREENSHOT_FAILED', `深色截图 ${spec.name} 失败：${err.message}`);
            }
          }
        } finally {
          await evaluate(pageCdp, toggleTheme);
          await waitFor(pageCdp, () => document.documentElement.dataset.theme === 'light', { timeoutMs: 5000, label: '深色截图后恢复浅色' }).catch((err) => addWarning(report, 'DARK_SCREENSHOT_RESTORE', err.message));
          await sleep(150);
        }
      }
    }

    // self-iteration 截图断言
    if (!report.screenshots[SCREENSHOTS.selfIteration]) {
      addFailure(report, 'SCREENSHOT_MISSING', `未生成 ${SCREENSHOTS.selfIteration}（自我迭代页未就绪）`);
    } else if (report.screenshots[SCREENSHOTS.selfIteration].bytes <= 12000) {
      addFailure(report, 'SCREENSHOT_BLANK', `${SCREENSHOTS.selfIteration} 仅 ${report.screenshots[SCREENSHOTS.selfIteration].bytes} B，疑似空白`);
    }
    // reliability 截图断言
    if (!report.screenshots[SCREENSHOTS.reliability]) {
      addFailure(report, 'SCREENSHOT_MISSING', `未生成 ${SCREENSHOTS.reliability}（可靠性页未就绪）`);
    } else if (report.screenshots[SCREENSHOTS.reliability].bytes <= 12000) {
      addFailure(report, 'SCREENSHOT_BLANK', `${SCREENSHOTS.reliability} 仅 ${report.screenshots[SCREENSHOTS.reliability].bytes} B，疑似空白`);
    }
    // evals 截图断言
    if (!report.screenshots[SCREENSHOTS.evals]) {
      addFailure(report, 'SCREENSHOT_MISSING', `未生成 ${SCREENSHOTS.evals}（评测页未就绪）`);
    } else if (report.screenshots[SCREENSHOTS.evals].bytes <= 12000) {
      addFailure(report, 'SCREENSHOT_BLANK', `${SCREENSHOTS.evals} 仅 ${report.screenshots[SCREENSHOTS.evals].bytes} B，疑似空白`);
    }

    // 全局 console / 网络问题归类（未归属到已知路由的事件）
    // home 路由的异常已在上方 evaluateRouteFailures('home') 计入，这里只补充 boot 阶段
    const bootExceptions = report.console.exceptions.filter((e) => e.route === 'boot');
    const bootErrors = report.console.errors.filter((e) => e.route === 'boot');
    if (bootExceptions.length) addFailure(report, 'PAGE_EXCEPTION', '启动阶段出现未捕获异常', bootExceptions);
    if (bootErrors.length) addFailure(report, 'CONSOLE_ERROR', '启动阶段出现 console.error', bootErrors);
    const cspLogs = report.console.browserLogs.filter((e) => e.route === 'boot' && /content security policy|refused to (load|execute|apply|connect)/i.test(e.text || ''));
    if (cspLogs.length) addFailure(report, 'CSP_VIOLATION', '启动阶段浏览器日志出现 CSP 违规', cspLogs.slice(0, 10));
    const nonCspLogErrors = report.console.browserLogs.filter((e) => e.level === 'error' && !/content security policy|refused to/i.test(e.text || ''));
    if (nonCspLogErrors.length) {
      addWarning(report, 'BROWSER_LOG_ERRORS', `浏览器日志有 ${nonCspLogErrors.length} 条 error（多为 4xx 资源/接口的自动记录，详见 console.browserLogs）`, nonCspLogErrors.slice(0, 10));
    }

    // ---------- 11. --hold 保持窗口供人工 / CUA 复核
    if (OPTIONS.holdMs > 0) {
      log(`保持窗口打开 ${OPTIONS.holdMs}ms（pid=${child.pid}，--hold）供人工/CUA 复核…`);
      await sleep(OPTIONS.holdMs);
      if (OPTIONS.holdMs >= 1000) report.window.holdMs = OPTIONS.holdMs;
    }
  } catch (err) {
    addFailure(report, 'SCRIPT_ERROR', `冒烟脚本异常：${err && err.message ? err.message : String(err)}`, err && err.stack ? String(err.stack).split('\n').slice(0, 6) : undefined);
  } finally {
    // ---------- 12. 关闭 Electron、检查退出与日志、清理临时目录
    if (holdTimer) clearTimeout(holdTimer);
    const pid = child && child.pid;
    if (pageCdp) pageCdp.close();
    if (pid && isProcessAlive(pid)) {
      let browserWs = null;
      try {
        const versionRes = await fetch(`http://127.0.0.1:${report.electron.debugPort}/json/version`, { signal: AbortSignal.timeout(2000) });
        if (versionRes.ok) browserWs = (await versionRes.json()).webSocketDebuggerUrl || null;
      } catch {
        /* ignore */
      }
      if (browserWs) {
        try {
          browserCdp = new CdpClient(browserWs, 'browser');
          await browserCdp.connect(3000);
          await browserCdp.send('Browser.close', {}, 3000);
          report.cleanup.browserCloseSent = true;
        } catch (err) {
          // Electron 收到 Browser.close 后会立即断开 CDP 连接，send() 因此等不到回包；连接已关闭即视为关闭指令已送达
          if (browserCdp && browserCdp.closed) {
            report.cleanup.browserCloseSent = true;
            report.cleanup.browserCloseNote = 'Browser.close 已发送并在收到回包前连接关闭（Electron 关闭行为）';
          } else {
            report.cleanup.browserCloseError = String(err && err.message ? err.message : err);
          }
        } finally {
          if (browserCdp) browserCdp.close();
        }
      }
      // 等待优雅退出（before-quit 里还有异步清理）
      report.cleanup.processExited = await waitProcessExit(pid, report.cleanup.browserCloseSent ? 12000 : 1500);
      if (!report.cleanup.processExited) {
        report.electron.forceKilled = true;
        const killed = killTree(pid);
        report.cleanup.forceKill = killed;
        await sleep(600);
        report.cleanup.processExited = !isProcessAlive(pid);
        if (!report.cleanup.processExited) addFailure(report, 'PROCESS_NOT_EXITED', `清理失败：Electron 进程 ${pid} 仍在运行`, killed);
        else addWarning(report, 'FORCE_KILLED', `Electron 未在 12s 内优雅退出，已用 ${killed.tool} 兜底终止`);
      }
      // 再确认没有指向同一临时目录的残留 electron 进程（仅 Windows 可枚举命令行）
      if (IS_WIN) {
        try {
          const query = spawnSync(
            'powershell.exe',
            ['-NoProfile', '-NonInteractive', '-Command', `Get-CimInstance Win32_Process -Filter "Name='electron.exe'" | Where-Object { $_.CommandLine -like '*${path.basename(tempRoot || '')}*' -or $_.CommandLine -like '*starup-electron-smoke-*' } | Select-Object -ExpandProperty ProcessId`],
            { encoding: 'utf8', timeout: 15000, windowsHide: true },
          );
          const leftovers = String(query.stdout || '')
            .split(/\r?\n/)
            .map((s) => s.trim())
            .filter((s) => /^\d+$/.test(s));
          report.cleanup.leftoverElectronProcesses = leftovers;
          if (leftovers.length) {
            for (const lp of leftovers) killTree(Number(lp));
            addWarning(report, 'LEFTOVER_KILLED', `发现并清理了残留 Electron 进程：${leftovers.join(', ')}`);
          }
        } catch {
          /* 忽略清理探测异常 */
        }
      }
    } else if (pid) {
      report.cleanup.processExited = true;
    }

    // 读取主进程日志
    if (tempRoot) {
      const logFile = path.join(tempRoot, 'logs', 'main.log');
      report.mainProcess.logFile = logFile;
      try {
        if (fs.existsSync(logFile)) {
          const content = fs.readFileSync(logFile, 'utf8');
          const lines = content.split(/\r?\n/).filter((l) => l.trim());
          report.mainProcess.logLines = lines.length;
          const suspicious = lines.filter((l) => /uncaughtException|unhandledRejection|渲染进程退出|启动失败|启动异常|本地服务启动失败|窗口无响应|\[desktop\] 创建窗口失败/i.test(l));
          report.mainProcess.suspiciousLines = suspicious.map((l) => truncate(l, 500));
          report.mainProcess.lastLines = lines.slice(-12).map((l) => truncate(l, 400));
        } else {
          addWarning(report, 'MAIN_LOG_MISSING', `主进程日志文件不存在：${logFile}`);
        }
      } catch (err) {
        addWarning(report, 'MAIN_LOG_READ_FAILED', `读取主进程日志失败：${err.message}`);
      }
    }
    report.mainProcess.stdoutTail = tailLines(stdoutChunks.join(''), 15).map((l) => truncate(l, 400));
    report.mainProcess.stderrTail = tailLines(stderrChunks.join(''), 15).map((l) => truncate(l, 400));

    // 临时目录清理（Windows 进程刚退出时文件句柄可能延迟释放，重试）
    if (tempRoot) {
      for (let attempt = 0; attempt < 12; attempt += 1) {
        try {
          fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
          if (!fs.existsSync(tempRoot)) break;
        } catch {
          /* retry */
        }
        await sleep(250);
      }
      report.temp.removed = !fs.existsSync(tempRoot);
      report.cleanup.tempDirRemoved = report.temp.removed;
      if (!report.temp.removed) addWarning(report, 'TEMP_DIR_REMAINS', `临时目录未能删除：${tempRoot}`);
    }

    // 进程收尾在 finally 里进行，但 exit 事件可能晚于上次断言；等 exit 回调刷新 exitCode 再判断是否优雅退出
    if (child && child.exitCode === null && report.cleanup.processExited) {
      await Promise.race([new Promise((resolve) => child.once('exit', resolve)), sleep(1000)]);
    }
    if (child && child.exitCode !== null) report.electron.exitCode = child.exitCode;
    if (child && child.signalCode !== null) report.electron.signal = child.signalCode;
    report.electron.gracefulExit = report.cleanup.processExited && !report.electron.forceKilled && report.electron.exitCode === 0;
  }

  // 进程退出码/信号：给 exit 事件一点时间刷新
  if (child) {
    await sleep(150);
    report.electron.exitCode = child.exitCode;
    report.electron.signal = child.signalCode;
    report.electron.gracefulExit = report.cleanup.processExited && !report.electron.forceKilled && report.electron.exitCode === 0;
    report.mainProcess.exit = { code: child.exitCode, signal: child.signalCode };
    if (report.cleanup.processExited && !report.electron.forceKilled && child.exitCode !== 0) {
      addFailure(report, 'ELECTRON_BAD_EXIT', `Electron 退出码异常：${child.exitCode}（signal=${child.signalCode}）`);
    }
  }
  if (report.mainProcess.suspiciousLines && report.mainProcess.suspiciousLines.length) {
    addFailure(report, 'MAIN_LOG_CRASH', '主进程日志中出现 crash / uncaught / 启动失败痕迹', report.mainProcess.suspiciousLines);
  }
  if (report.electron.forceKilled) {
    // 已由 finally 记录 warning；强制结束不应算通过项中的优雅退出失败，但是否失败取决于进程是否仍存活
  }
  if (!report.cleanup.processExited && report.electron.pid) {
    addFailure(report, 'PROCESS_NOT_EXITED', `Electron 进程 ${report.electron.pid} 在脚本结束时仍存活`);
  }

  report.durationMs = Date.now() - started;
  report.ok = report.failures.length === 0;
  log(`完成：${report.ok ? 'PASS' : 'FAIL'}（${(report.durationMs / 1000).toFixed(1)}s，失败 ${report.failures.length} 项，警告 ${report.warnings.length} 项）`);
  return report;
}

async function entry() {
  if (OPTIONS.help) {
    usage();
    process.exit(OPTIONS.badArgs ? 2 : 0);
  }
  const report = await main();
  const json = JSON.stringify(report, null, 2);
  if (OPTIONS.reportPath) {
    try {
      fs.mkdirSync(path.dirname(OPTIONS.reportPath), { recursive: true });
      fs.writeFileSync(OPTIONS.reportPath, `${json}\n`, 'utf8');
    } catch (err) {
      log(`写入 --report 失败：${err.message}`);
    }
  }
  process.stdout.write(`${json}\n`);
  process.exit(report.ok ? 0 : 1);
}

if (isMainModule()) {
  entry().catch((err) => {
    process.stderr.write(`[electron-smoke] 未捕获脚本错误：${err && err.stack ? err.stack : err}\n`);
    process.exit(1);
  });
}

module.exports = { main, ROUTES, SCREENSHOTS, OPTIONS, probeWindowVisibility };
