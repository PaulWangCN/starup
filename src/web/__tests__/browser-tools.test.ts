/**
 * 交互式浏览器（browser）与本地开发服务器（web_server）的运行与策略回归测试。
 * 运行时用例只访问本机回环测试页，真实浏览器缺失时跳过（与 cdp-browser e2e 同策略）。
 */
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { AddressInfo } from 'net';
import { BrowserToolRuntime } from '../browserTools';
import { DevServerRuntime } from '../webServer';
import { findBrowserExecutable } from '../cdpBrowser';
import { assessToolCall, DEFAULT_AUTONOMY_POLICY } from '../policy';
import { builtinToolDefs, DELEGATE_READONLY_TOOL_NAMES, isBuiltinToolName } from '../tools';

const hasBrowser = !!findBrowserExecutable();

const PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><title>Browser Tools Test</title></head>
<body>
  <h1>Browser Tools Test</h1>
  <input id="name" placeholder="你的名字">
  <select id="mood"><option value="happy">开心</option><option value="sad">难过</option></select>
  <button id="greet">打招呼</button>
  <div id="out">等待</div>
  <script>
    document.getElementById('greet').addEventListener('click', function () {
      document.getElementById('out').textContent = '你好，' + document.getElementById('name').value + '（' + document.getElementById('mood').value + '）';
    });
    console.error('TEST_CONSOLE_ERROR');
  </script>
</body></html>`;

function listen(handler: http.RequestListener): Promise<{ server: http.Server; url: string; port: number }> {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as AddressInfo).port;
      resolve({ server, port, url: `http://127.0.0.1:${port}/` });
    });
  });
}

function closeServer(server: http.Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

describe('browser / web_server：工具登记与权限策略', () => {
  test('内置工具已登记且不在只读委派白名单，schema 含必填 action', () => {
    expect(isBuiltinToolName('browser')).toBe(true);
    expect(isBuiltinToolName('web_server')).toBe(true);
    expect(DELEGATE_READONLY_TOOL_NAMES.has('browser')).toBe(false);
    expect(DELEGATE_READONLY_TOOL_NAMES.has('web_server')).toBe(false);
    for (const name of ['browser', 'web_server']) {
      const def = builtinToolDefs().find((d) => d.function.name === name);
      expect(def).toBeTruthy();
      expect(def!.function.parameters.required).toContain('action');
    }
  });

  test('browser：任务步骤按网络策略询问，普通对话与只读子代理拒绝，截图写入受写策略约束', () => {
    const policy = { ...DEFAULT_AUTONOMY_POLICY, network: 'ask' as const, write: 'ask' as const };
    const nav = assessToolCall('browser', { action: 'navigate', url: 'http://127.0.0.1:5173/' }, 'step', policy);
    expect(nav.category).toBe('network');
    expect(nav.effect).toBe('ask');
    expect(nav.actionKey).toBe('network:browser-navigate');
    expect(nav.hardDeny).toBeUndefined();
    const evaluate = assessToolCall('browser', { action: 'evaluate', expression: '1+1' }, 'step', policy);
    expect(evaluate.risk).toBe('medium');

    const chat = assessToolCall('browser', { action: 'navigate', url: 'http://127.0.0.1:5173/' }, 'chat', policy);
    expect(chat.effect).toBe('deny');
    expect(chat.hardDeny).toBeTruthy();
    const delegate = assessToolCall('browser', { action: 'snapshot' }, 'delegate', policy);
    expect(delegate.effect).toBe('deny');

    const shot = assessToolCall('browser', { action: 'screenshot', path: 'shot.png' }, 'step', policy);
    expect(shot.category).toBe('write');
    expect(shot.actionKey).toBe('write:browser-screenshot');
    expect(shot.effect).toBe('ask');
    const reviewShot = assessToolCall('browser', { action: 'screenshot', path: 'shot.png' }, 'review', policy);
    expect(reviewShot.effect).toBe('deny');
    expect(reviewShot.hardDeny).toBeTruthy();
  });

  test('web_server：启动命令复用命令策略，规划/只读/普通对话受限，日志与列表为只读', () => {
    const policy = { ...DEFAULT_AUTONOMY_POLICY, exec: 'auto' as const, network: 'ask' as const };
    const start = assessToolCall('web_server', { action: 'start', command: 'node server.js', port: 5173 }, 'step', policy);
    expect(start.actionKey.startsWith('exec:web_server:')).toBe(true);
    expect(start.hardDeny).toBeUndefined();

    const preview = assessToolCall('web_server', { action: 'start', command: 'npx vite --host 127.0.0.1', port: 5173 }, 'plan', policy);
    expect(preview.effect).toBe('deny');
    expect(preview.hardDeny).toBeTruthy();

    const review = assessToolCall('web_server', { action: 'start', command: 'node server.js', port: 5173 }, 'review', policy);
    expect(review.hardDeny).toBeUndefined();
    const destructive = assessToolCall('web_server', { action: 'start', command: 'rm -rf dist', port: 5173 }, 'review', policy);
    expect(destructive.hardDeny).toBeTruthy();
    expect(destructive.effect).toBe('deny');

    const logs = assessToolCall('web_server', { action: 'logs' }, 'review', policy);
    expect(logs.category).toBe('read');
    expect(logs.actionKey).toBe('read:web_server:logs');
    const list = assessToolCall('web_server', { action: 'list' }, 'step', policy);
    expect(list.category).toBe('read');
    const chat = assessToolCall('web_server', { action: 'start', command: 'node server.js', port: 5173 }, 'chat', policy);
    expect(chat.effect).toBe('deny');
  });
});

describe('DevServerRuntime：后台启动、端口就绪、日志与停止', () => {
  test('启动本地测试服务，读取日志并优雅停止（含审计事件）', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'starup-web-server-'));
    fs.writeFileSync(
      path.join(dir, 'server.cjs'),
      [
        "const http = require('http');",
        "const port = Number(process.argv[2]);",
        "http.createServer((req, res) => { res.writeHead(200, {'content-type':'text/plain'}); res.end('web-server-ok'); })",
        "  .listen(port, '127.0.0.1', () => console.log('listening on ' + port));",
      ].join('\n')
    );
    const probe = await listen((_req, res) => res.end('free'));
    const port = probe.port;
    await closeServer(probe.server);
    const audits: any[] = [];
    const runtime = new DevServerRuntime({ cwd: dir, onAudit: (e) => audits.push(e) });
    try {
      const started = await runtime.execute({ action: 'start', command: `node server.cjs ${port}`, port, timeoutMs: 15000 });
      expect(started.success).toBe(true);
      expect(started.result).toContain('s1 已启动');
      expect(started.result).toContain(`http://localhost:${port}/`);
      const body = await new Promise<string>((resolve, reject) => {
        http.get(`http://127.0.0.1:${port}/`, (res) => {
          let data = '';
          res.on('data', (c) => (data += c));
          res.on('end', () => resolve(data));
        }).on('error', reject);
      });
      expect(body).toBe('web-server-ok');
      const logs = await runtime.execute({ action: 'logs', serverId: 's1', tail: 20 });
      expect(logs.success).toBe(true);
      expect(logs.result).toContain(`listening on ${port}`);
      const list = await runtime.execute({ action: 'list' });
      expect(list.success).toBe(true);
      expect(list.result).toContain('s1');
      expect(audits.length).toBeGreaterThanOrEqual(1);
      expect(audits[0].command).toContain('node server.cjs');
    } finally {
      try {
        await runtime.stopAll();
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  }, 30000);

  test('缺少命令或端口、端口非法时返回结构化错误', async () => {
    const runtime = new DevServerRuntime({ cwd: os.tmpdir() });
    try {
      expect((await runtime.execute({ action: 'start', port: 5173 })).success).toBe(false);
      expect((await runtime.execute({ action: 'start', command: 'node x.js' })).success).toBe(false);
      const badPort = await runtime.execute({ action: 'start', command: 'node x.js', port: 70000 });
      expect(badPort.success).toBe(false);
      expect((await runtime.execute({ action: 'bogus' })).success).toBe(false);
    } finally {
      await runtime.stopAll();
    }
  });
});

(hasBrowser ? describe : describe.skip)('BrowserToolRuntime：真实无头浏览器交互验证', () => {
  let server: http.Server;
  let url = '';
  let dir = '';
  let runtime: BrowserToolRuntime;

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'starup-browser-tools-'));
    runtime = new BrowserToolRuntime({ cwd: dir, validateRequest: async () => ({ allowed: true }) });
    const started = await listen((req, res) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(PAGE);
    });
    server = started.server;
    url = started.url;
  });

  afterAll(async () => {
    if (runtime) await runtime.closeAll();
    if (server) await closeServer(server);
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  test('navigate → snapshot → type/select/click → 断言结果、控制台错误、截图与视口', async () => {
    const nav = await runtime.execute({ action: 'navigate', url });
    expect(nav.success).toBe(true);
    expect(nav.result).toContain('标题：Browser Tools Test');

    const snap1 = await runtime.execute({ action: 'snapshot' });
    expect(snap1.success).toBe(true);
    expect(snap1.result).toContain('Browser Tools Test');
    const inputRef = /\[(e\d+)\] input /.exec(snap1.result || '')?.[1];
    const selectRef = /\[(e\d+)\] select /.exec(snap1.result || '')?.[1];
    const buttonRef = /\[(e\d+)\] button "打招呼"/.exec(snap1.result || '')?.[1];
    expect(inputRef).toBeTruthy();
    expect(selectRef).toBeTruthy();
    expect(buttonRef).toBeTruthy();

    const typed = await runtime.execute({ action: 'type', ref: inputRef, text: '小明' });
    expect(typed.success).toBe(true);
    const selected = await runtime.execute({ action: 'select', ref: selectRef, value: 'sad' });
    expect(selected.success).toBe(true);
    const clicked = await runtime.execute({ action: 'click', ref: buttonRef });
    expect(clicked.success).toBe(true);

    const snap2 = await runtime.execute({ action: 'snapshot' });
    expect(snap2.result).toContain('你好，小明（sad）');

    const consoleOut = await runtime.execute({ action: 'console' });
    expect(consoleOut.success).toBe(true);
    expect(consoleOut.result).toContain('TEST_CONSOLE_ERROR');
    expect((consoleOut.metadata as any)?.errors).toBeGreaterThanOrEqual(1);

    const evalOut = await runtime.execute({ action: 'evaluate', expression: 'document.getElementById("name").value' });
    expect(evalOut.success).toBe(true);
    expect(evalOut.result).toContain('小明');

    const shotPath = path.join(dir, 'shot.png');
    const shot = await runtime.execute({ action: 'screenshot', path: 'shot.png', fullPage: true });
    expect(shot.success).toBe(true);
    expect(fs.existsSync(shotPath)).toBe(true);
    expect(fs.statSync(shotPath).size).toBeGreaterThan(1000);

    const resized = await runtime.execute({ action: 'resize', width: 390, height: 800 });
    expect(resized.success).toBe(true);
    const closed = await runtime.execute({ action: 'close' });
    expect(closed.success).toBe(true);
  }, 90000);

  test('工具说明覆盖验证所需动作', () => {
    const defs = builtinToolDefs();
    const browser = defs.find((d) => d.function.name === 'browser')!;
    const server = defs.find((d) => d.function.name === 'web_server')!;
    expect(browser.function.description).toContain('可访问性快照');
    expect(server.function.description).toContain('开发或预览服务器');
  });
});
