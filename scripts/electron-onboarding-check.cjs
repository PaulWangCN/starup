#!/usr/bin/env node
'use strict';

/**
 * 真实 Electron 首次启动引导 → 新会话 流程验收（零额外依赖，Node >= 24）。
 *
 * 用户在首次安装时最容易踩到的流程问题：没有配置大模型、在引导里选好工作区，进入桌面后
 * 自动弹出的「新会话」却提示没有工作区 / Agent。本脚本用全新临时数据目录启动真实
 * Electron 窗口，通过 CDP 驱动界面完整走一遍：
 *   引导第 1 步「开始设置」→ 第 2 步「暂不配置模型」→ 第 3 步选工作区（若有）→「开始使用 StarUp」
 *   → 桌面自动弹出新会话 → 等数据到达后「创建对话」按钮可用 → 点击创建 → 会话建立。
 * 任一步出现「请选择一个工作区 / Agent」类错误提示或按钮长期不可用即判失败。
 *
 * 用法：node scripts/electron-onboarding-check.cjs [--skip-build] [--screenshot-dir=dir]
 * 退出码：0 通过；1 失败；2 用法错误。stdout 输出 JSON 报告，过程日志写 stderr。
 */

const { spawn } = require('node:child_process');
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

const args = process.argv.slice(2);
const opts = { skipBuild: false, screenshotDir: path.join(ROOT, '.tmp'), help: false };
for (let i = 0; i < args.length; i += 1) {
  const a = args[i];
  if (a === '--skip-build') opts.skipBuild = true;
  else if (a.startsWith('--screenshot-dir=')) opts.screenshotDir = path.resolve(ROOT, a.slice('--screenshot-dir='.length));
  else if (a === '--help' || a === '-h') opts.help = true;
  else {
    process.stderr.write(`未知参数：${a}\n`);
    opts.help = true;
    opts.bad = true;
  }
}
if (opts.help) {
  process.stdout.write('用法：node scripts/electron-onboarding-check.cjs [--skip-build] [--screenshot-dir=dir]\n');
  process.exit(opts.bad ? 2 : 0);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (msg) => process.stderr.write(`[electron-onboarding] ${msg}\n`);

function runNpm(script) {
  return new Promise((resolve) => {
    const child = spawn('npm', ['run', script], {
      cwd: ROOT,
      shell: IS_WIN,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      env: { ...process.env, FORCE_COLOR: '0', NO_COLOR: '1' },
    });
    let tail = '';
    const collect = (d) => {
      tail = (tail + d.toString('utf8')).slice(-4000);
    };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    child.on('exit', (code) => resolve({ code, tail }));
  });
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

class Cdp {
  constructor(url) {
    this.url = url;
    this.nextId = 1;
    this.pending = new Map();
    this.ws = null;
  }
  connect() {
    return new Promise((resolve, reject) => {
      this.ws = new WebSocket(this.url);
      const timer = setTimeout(() => reject(new Error('CDP WebSocket 连接超时')), 10000);
      this.ws.addEventListener('open', () => {
        clearTimeout(timer);
        resolve();
      });
      this.ws.addEventListener('error', () => {
        clearTimeout(timer);
        reject(new Error('CDP WebSocket 连接失败'));
      });
      this.ws.addEventListener('message', (ev) => {
        const text = typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString('utf8');
        let msg;
        try {
          msg = JSON.parse(text);
        } catch {
          return;
        }
        if (!msg.id) return;
        const p = this.pending.get(msg.id);
        if (!p) return;
        this.pending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.error) p.reject(new Error(`${msg.error.message || 'CDP error'}`));
        else p.resolve(msg.result || {});
      });
    });
  }
  send(method, params = {}, timeoutMs = 15000) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} 超时`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  close() {
    try {
      this.ws && this.ws.close();
    } catch {
      /* ignore */
    }
  }
}

async function evaluate(cdp, expression, timeoutMs = 15000) {
  const res = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, userGesture: true }, timeoutMs);
  if (res.exceptionDetails) {
    const desc = res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'evaluate error';
    throw new Error(`页面脚本异常: ${String(desc).split('\n')[0]}`);
  }
  return res.result ? res.result.value : undefined;
}

async function waitFor(cdp, expression, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    try {
      last = await evaluate(cdp, expression);
      if (last) return last;
    } catch (err) {
      last = String(err.message || err);
    }
    await sleep(150);
  }
  throw new Error(`等待超时：${label}（最后结果：${typeof last === 'string' ? last : JSON.stringify(last)}）`);
}

const clickButton = (text) => `(() => {
  const buttons = Array.from(document.querySelectorAll('button'));
  const needle = ${JSON.stringify(text)}.replace(/\\s+/g, '');
  const el = buttons.find((b) => (b.textContent || '').replace(/\\s+/g, '').includes(needle));
  if (!el) return { found: false, buttons: buttons.map((b) => (b.textContent || '').trim()).slice(0, 20) };
  const disabled = el.disabled === true || el.getAttribute('aria-disabled') === 'true';
  if (!disabled) el.click();
  return { found: true, disabled };
})()`;

async function clickWhenEnabled(cdp, text, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await evaluate(cdp, clickButton(text));
    if (last && last.found && !last.disabled) return true;
    await sleep(150);
  }
  throw new Error(`按钮不可用或未出现：${label || text}（${JSON.stringify(last)}）`);
}

async function snapshot(cdp, file) {
  try {
    const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, Buffer.from(shot.data, 'base64'));
    return file;
  } catch (err) {
    return { error: String(err.message || err) };
  }
}

async function main() {
  const started = Date.now();
  const report = {
    ok: false,
    tool: 'scripts/electron-onboarding-check.cjs',
    startedAt: new Date().toISOString(),
    steps: [],
    failures: [],
    consoleErrors: [],
    screenshots: {},
  };
  const step = (name, detail) => {
    report.steps.push({ name, atMs: Date.now() - started, ...(detail ? { detail } : {}) });
    log(`✓ ${name}`);
  };
  const fail = (code, message, detail) => {
    report.failures.push({ code, message, ...(detail !== undefined ? { detail } : {}) });
    log(`✗ [${code}] ${message}`);
  };

  let child = null;
  let cdp = null;
  let tempRoot = null;

  try {
    if (!opts.skipBuild) {
      for (const script of ['build', 'build:desktop', 'web:build']) {
        const res = await runNpm(script);
        if (res.code !== 0) {
          fail('BUILD_FAILED', `npm run ${script} 失败（exit=${res.code}）`, res.tail);
          break;
        }
      }
    }
    if (report.failures.length) return;

    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'starup-onboarding-e2e-'));
    const dataDir = path.join(tempRoot, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    const debugPort = await getFreePort();
    report.temp = { userDataDir: tempRoot, dataDir, debugPort: null };

    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    Object.assign(env, {
      STARUP_DESKTOP_E2E: '1',
      STARUP_DESKTOP_USER_DATA: tempRoot,
      STARUP_DESKTOP_DATA_DIR: dataDir,
      STARUP_DESKTOP_DEBUG_PORT: String(debugPort),
      STARUP_UPDATE_DISABLE_AUTOCHECK: '1',
      FORCE_COLOR: '0',
      NO_COLOR: '1',
    });
    child = spawn(ELECTRON_BIN, ['.'], { cwd: ROOT, env, stdio: ['ignore', 'ignore', 'ignore'], windowsHide: false, detached: !IS_WIN });
    report.electronPid = child.pid;
    report.temp.debugPort = debugPort;

    // 等 CDP 页面目标
    const cdpBase = `http://127.0.0.1:${debugPort}`;
    let target = null;
    const deadline = Date.now() + 90000;
    while (Date.now() < deadline) {
      try {
        const res = await fetch(`${cdpBase}/json/list`, { signal: AbortSignal.timeout(2000) });
        if (res.ok) {
          const list = await res.json();
          target = list.find((t) => t.type === 'page' && /^http:\/\/127\.0\.0\.1:\d+\//.test(t.url || ''));
          if (target) break;
        }
      } catch {
        /* 尚未监听 */
      }
      await sleep(200);
    }
    if (!target) {
      fail('CDP_TARGET_TIMEOUT', '等待 Electron 页面目标超时');
      return;
    }
    cdp = new Cdp(target.webSocketDebuggerUrl);
    await cdp.connect();
    await cdp.send('Runtime.enable');
    await cdp.send('Page.enable');
    cdp.ws.addEventListener('message', (ev) => {
      try {
        const msg = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString('utf8'));
        if (msg.method === 'Runtime.exceptionThrown') {
          report.consoleErrors.push(String(msg.params?.exceptionDetails?.exception?.description || msg.params?.exceptionDetails?.text || 'exception').slice(0, 500));
        }
        if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') {
          const text = (msg.params.args || []).map((a) => (a.value !== undefined ? String(a.value) : a.description || '')).join(' ').slice(0, 500);
          if (text) report.consoleErrors.push(text);
        }
      } catch {
        /* ignore */
      }
    });

    // 1. 首次启动出现引导（全新数据目录）
    await waitFor(cdp, `Boolean(document.querySelector('.onboarding') && !document.querySelector('.onboarding.is-boot'))`, 45000, '首次启动引导页');
    step('首次启动显示引导页', await evaluate(cdp, `document.querySelector('.onboarding-step-title, .onboarding h1, .onboarding h2')?.textContent || ''`));

    // 2. 第 1 步 → 开始设置
    await clickWhenEnabled(cdp, '开始设置', 15000, '引导: 开始设置');
    await waitFor(cdp, `(() => { const b = Array.from(document.querySelectorAll('button')).find((x) => (x.textContent || '').includes('暂不配置模型')); return Boolean(b); })()`, 15000, '引导第 2 步');
    step('进入模型配置步骤');

    // 3. 第 2 步 → 暂不配置模型（未配置任何大模型）
    await clickWhenEnabled(cdp, '暂不配置模型', 30000, '引导: 暂不配置模型');
    await waitFor(cdp, `(() => { const b = Array.from(document.querySelectorAll('button')).find((x) => (x.textContent || '').includes('开始使用 StarUp')); return Boolean(b) && !b.disabled; })()`, 20000, '引导第 3 步');
    step('未配置大模型，跳过模型配置进入工作区步骤');

    // 4. 第 3 步：等工作区列表加载完毕，选中第一个工作区（若有）
    await waitFor(
      cdp,
      `(() => {
        const loading = document.querySelector('.ob-ws-tools .btn-loading, .ob-ws-tools button[disabled]');
        const list = document.querySelectorAll('.ob-ws-list .ob-ws');
        const empty = document.querySelector('.ob-empty-ws');
        return (list.length > 0 || Boolean(empty)) && !loading;
      })()`,
      15000,
      '工作区列表加载完成',
    );
    const wsInfo = await evaluate(
      cdp,
      `(() => {
        const items = Array.from(document.querySelectorAll('.ob-ws-list .ob-ws'));
        const before = items.map((x) => ({ text: (x.textContent || '').replace(/\\s+/g, ' ').trim(), selected: x.classList.contains('is-selected') }));
        if (items.length > 0 && !items.some((x) => x.classList.contains('is-selected'))) items[0].click();
        return { count: items.length, before, empty: Boolean(document.querySelector('.ob-empty-ws')) };
      })()`,
    );
    await sleep(250);
    const selectedWs = await evaluate(
      cdp,
      `Array.from(document.querySelectorAll('.ob-ws-list .ob-ws.is-selected')).map((x) => (x.textContent || '').replace(/\\s+/g, ' ').trim())`,
    );
    report.workspaceStep = { count: wsInfo.count, empty: wsInfo.empty, selected: selectedWs };
    step('工作区步骤就绪', { count: wsInfo.count, empty: wsInfo.empty });
    report.screenshots.onboardingWorkspace = await snapshot(cdp, path.join(opts.screenshotDir, 'onboarding-e2e-step3.png'));

    // 5. 完成引导 → 进入桌面并自动弹出新会话
    await clickWhenEnabled(cdp, '开始使用 StarUp', 15000, '引导: 开始使用 StarUp');
    await waitFor(cdp, `Boolean(document.querySelector('.chat-page')) && !document.querySelector('.onboarding')`, 20000, '进入对话页');
    step('引导完成，进入对话页');

    await waitFor(cdp, `Boolean(document.querySelector('.modal-panel'))`, 10000, '自动弹出新会话弹窗');
    step('桌面自动弹出新会话弹窗');

    // 6. 记录弹窗等待数据期间的状态：数据到达后不预选任何工作区（必须由用户显式选择）
    const modalStateExpr = `(() => {
          const panel = document.querySelector('.modal-panel');
          if (!panel) return { closed: true };
          const btn = Array.from(panel.querySelectorAll('button')).find((b) => (b.textContent || '').includes('创建对话'));
          const errors = Array.from(panel.querySelectorAll('.field-error, .inline-error')).map((e) => (e.textContent || '').trim()).filter(Boolean);
          const selects = Array.from(panel.querySelectorAll('select')).map((s) => ({ value: s.value, optionCount: s.options.length, text: s.options[s.selectedIndex] ? s.options[s.selectedIndex].textContent.trim() : '' }));
          // Agent 只有一个启用项时是固定选中卡片（总控助手），多个时才渲染为第二个 select。
          const agentFixed = panel.querySelector('.cs-agent-fixed');
          const agent = (selects[1] && selects[1].value)
            ? selects[1]
            : agentFixed
              ? { value: 'fixed', text: (agentFixed.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 80) }
              : null;
          return { title: panel.querySelector('.modal-title')?.textContent || '', btnText: btn ? btn.textContent.trim() : null, btnDisabled: btn ? Boolean(btn.disabled) : null, errors, selects, agent, agentSelected: Boolean(agent && agent.value) };
        })()`;
    const modalStates = [];
    const pollDeadline = Date.now() + 15000;
    let loaded = null;
    while (Date.now() < pollDeadline) {
      const state = await evaluate(cdp, modalStateExpr);
      if (modalStates.length === 0 || JSON.stringify({ ...modalStates[modalStates.length - 1] }) !== JSON.stringify(state)) {
        modalStates.push({ atMs: Date.now() - started, ...state });
      }
      if (state.closed) break;
      if (state.selects && state.selects.length > 0 && state.selects[0].optionCount > 1) {
        loaded = state;
        break;
      }
      await sleep(120);
    }
    report.modalStates = modalStates;
    const misleading = modalStates.filter((s) => (s.errors || []).some((e) => e.includes('请选择一个')));
    if (misleading.length) fail('MISLEADING_VALIDATION', '新会话弹窗在数据加载期间误报缺少工作区/Agent', misleading);
    if (!loaded) {
      fail('CREATE_MODAL_NOT_LOADED', '新会话弹窗的工作区列表未在 15 秒内加载完成', modalStates.slice(-3));
      return;
    }
    if (loaded.btnDisabled !== true || !loaded.selects || loaded.selects[0].value) {
      fail('UNEXPECTED_PRESELECTED_WORKSPACE', '新会话弹窗在没有停留会话时不应预选工作区，且未选择前「创建对话」应保持禁用', loaded);
      return;
    }
    step('新会话弹窗数据加载完成：未预选工作区且未选择前无法提交', { selects: loaded.selects, agent: loaded.agent });

    // 手动选择第一个工作区（新规则要求用户显式指定工作区）
    const picked = await evaluate(
      cdp,
      `(() => {
        const el = document.querySelector('.modal-panel select');
        if (!el) return null;
        const opt = Array.from(el.options).find((o) => o.value);
        if (!opt) return null;
        const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set;
        setter.call(el, opt.value);
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return { value: opt.value, text: (opt.textContent || '').trim() };
      })()`,
    );
    if (!picked) {
      fail('WORKSPACE_SELECT_FAILED', '新会话弹窗中找不到可选的工作区', loaded.selects);
      return;
    }
    await sleep(200);

    // 7. 等待「创建对话」可用并点击 → 会话建立
    let readyState = null;
    const enableDeadline = Date.now() + 8000;
    while (Date.now() < enableDeadline) {
      const state = await evaluate(cdp, modalStateExpr);
      if (state.closed) break;
      if (state.btnText === '创建对话' && state.btnDisabled === false) {
        readyState = state;
        break;
      }
      await sleep(120);
    }
    if (!readyState) {
      fail('CREATE_BUTTON_NOT_READY', '选择工作区后「创建对话」按钮未在 8 秒内变为可用', loaded);
      return;
    }
    if (!readyState.selects || readyState.selects.length < 1 || readyState.selects.some((s) => !s.value) || !readyState.agentSelected) {
      fail('SELECTION_MISSING', '选择工作区后弹窗仍有未选择项', { selects: readyState.selects, agent: readyState.agent });
      return;
    }
    step('「创建对话」按钮可用（已手动选择工作区）', { selects: readyState.selects, agent: readyState.agent });
    report.screenshots.createModal = await snapshot(cdp, path.join(opts.screenshotDir, 'onboarding-e2e-create-modal.png'));

    // 7. 点击创建对话 → 会话建立
    await clickWhenEnabled(cdp, '创建对话', 5000, '弹窗: 创建对话');
    await waitFor(cdp, `!document.querySelector('.modal-panel')`, 10000, '新会话弹窗关闭');
    await sleep(800);
    const after = await evaluate(
      cdp,
      `(() => {
        const text = (document.body.innerText || '');
        const bad = ['请选择一个工作区', '请选择一个可用的 Agent', '未配置工作区', '还没有工作区'].filter((s) => text.includes(s));
        return {
          badTexts: bad,
          hasComposer: Boolean(document.querySelector('.composer textarea, .composer [contenteditable="true"], .chat-composer textarea, .composer input')),
          sessionItems: document.querySelectorAll('.session-item, .chat-session-item, .conv-item').length,
          bodyHead: text.slice(0, 400),
        };
      })()`,
    );
    report.afterCreate = after;
    if (after.badTexts.length) fail('ERROR_TEXT_AFTER_CREATE', '创建对话后页面仍出现配置缺失提示', after.badTexts);
    const modalGone = await evaluate(cdp, `!document.querySelector('.modal-panel')`);
    if (!modalGone) fail('MODAL_STILL_OPEN', '点击创建对话后弹窗未关闭');
    step('点击创建对话成功，弹窗关闭并进入会话');
    report.screenshots.afterCreate = await snapshot(cdp, path.join(opts.screenshotDir, 'onboarding-e2e-after-create.png'));

    if (report.consoleErrors.length) fail('CONSOLE_ERRORS', '页面出现 console error / 未捕获异常', report.consoleErrors.slice(0, 5));
    report.ok = report.failures.length === 0;
  } catch (err) {
    fail('UNEXPECTED', String(err && err.message ? err.message : err));
    try {
      if (cdp) {
        report.screenshots.failure = await snapshot(cdp, path.join(opts.screenshotDir, 'onboarding-e2e-failure.png'));
        report.failureState = await evaluate(cdp, `({ url: location.href, text: (document.body.innerText || '').slice(0, 1200) })`);
      }
    } catch {
      /* ignore */
    }
  } finally {
    try {
      if (cdp) {
        await cdp.send('Browser.close', {}, 3000).catch(() => {});
        cdp.close();
      }
    } catch {
      /* ignore */
    }
    if (child && !child.killed) {
      await sleep(800);
      try {
        if (child.exitCode === null) {
          if (IS_WIN) spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
          else child.kill('SIGKILL');
        }
      } catch {
        /* ignore */
      }
    }
    await sleep(600);
    try {
      if (tempRoot && tempRoot.includes('starup-onboarding-e2e-')) fs.rmSync(tempRoot, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
    report.durationMs = Date.now() - started;
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    process.exit(report.ok ? 0 : 1);
  }
}

main();
