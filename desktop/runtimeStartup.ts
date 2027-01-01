/**
 * runtime 版本快照物化 / 启动失败的诊断降级（纯逻辑，不依赖 electron，便于单测）。
 *
 * 事故背景：打包态主进程物化 runtime 快照失败时，旧逻辑直接 dialog.showErrorBox + app.quit()，
 * 用户双击即报错退出。现在改为：把失败信息整理成结构化对象 + 在窗口内加载诊断页，
 * 并提供「重试启动」「退出」两个入口（IPC 由 main.ts 注册、preload.ts 暴露）。
 */

export interface RuntimeStartupFailureInfo {
  /** 用户可读的错误消息（来自异常 message）。 */
  message: string;
  /** 数据目录（DATA_DIR）。 */
  dataDir: string;
  /** 日志目录（LOGS_DIR）。 */
  logsDir: string;
  /** StarUp 版本号。 */
  version: string;
  /** 排查建议（固定顺序）。 */
  hints: string[];
}

export interface RuntimeStartupFailureInput {
  error: unknown;
  dataDir: string;
  logsDir: string;
  version: string;
}

export type RuntimeStartupOutcome<T> =
  | { ok: true; runtime: T }
  | { ok: false; failure: RuntimeStartupFailureInfo; error: unknown };

const DEFAULT_ERROR_MESSAGE = '未知错误';

/** 从任意异常值提取可读错误消息（不抛异常）。 */
export function extractErrorMessage(error: unknown): string {
  try {
    if (error instanceof Error && error.message) return String(error.message);
    if (typeof error === 'string' && error.trim()) return error;
    if (error && typeof error === 'object') {
      const message = (error as { message?: unknown }).message;
      if (typeof message === 'string' && message.trim()) return message;
    }
    if (error === undefined || error === null) return DEFAULT_ERROR_MESSAGE;
    const text = String(error);
    return text && text !== '[object Object]' ? text : DEFAULT_ERROR_MESSAGE;
  } catch {
    return DEFAULT_ERROR_MESSAGE;
  }
}

/** 把启动异常整理成诊断页所需的结构化信息。 */
export function describeRuntimeStartupFailure(input: RuntimeStartupFailureInput): RuntimeStartupFailureInfo {
  return {
    message: extractErrorMessage(input.error),
    dataDir: String(input.dataDir || ''),
    logsDir: String(input.logsDir || ''),
    version: String(input.version || '0.0.0'),
    hints: [
      '确认安装目录中的 resources/app.asar 可正常读取（未被杀毒软件/安全软件锁定或损坏），必要时重新安装 StarUp。',
      '确认数据目录与日志目录存在且当前用户可写、所在磁盘空间充足。',
      '查看日志目录下的 main.log 与 runtime.log，获取完整错误堆栈。',
      '处理后点击「重试启动」再次启动本地工作台；仍失败可点击「退出」后重启 StarUp。',
    ],
  };
}

/** HTML 文本转义（诊断页所有用户可见文本都需经过它）。 */
export function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * 生成 runtime 启动失败的窗口内诊断页（完整 HTML 文档）。
 * 页面只包含内联样式与内联脚本（受 meta CSP 约束），错误文本全部转义；
 * 按钮通过 preload 暴露的 window.starupDesktop.retryRuntimeStartup / quitApp 走 IPC。
 */
export function buildRuntimeFailureHtml(failure: RuntimeStartupFailureInfo): string {
  const message = escapeHtml(failure.message);
  const dataDir = escapeHtml(failure.dataDir);
  const logsDir = escapeHtml(failure.logsDir);
  const version = escapeHtml(failure.version);
  const hints = (failure.hints || []).map((hint) => `<li>${escapeHtml(hint)}</li>`).join('');

  const script = [
    '(function () {',
    '  var bridge = window.starupDesktop || {};',
    '  var busy = false;',
    '  var retryBtn = document.getElementById("retry");',
    '  var quitBtn = document.getElementById("quit");',
    '  var statusEl = document.getElementById("status");',
    '  function setStatus(text) {',
    '    if (statusEl) statusEl.textContent = text || "";',
    '  }',
    '  function setBusy(next) {',
    '    busy = next;',
    '    if (retryBtn) retryBtn.disabled = next;',
    '    if (quitBtn) quitBtn.disabled = next;',
    '  }',
    '  if (retryBtn) {',
    '    retryBtn.addEventListener("click", function () {',
    '      if (busy) return;',
    '      setBusy(true);',
    '      setStatus("正在重试启动本地工作台…");',
    '      var call = typeof bridge.retryRuntimeStartup === "function"',
    '        ? bridge.retryRuntimeStartup()',
    '        : Promise.resolve({ ok: false, error: "桌面桥接不可用" });',
    '      Promise.resolve(call).then(function (res) {',
    '        if (res && res.ok) return;',
    '        setBusy(false);',
    '        setStatus("重试失败：" + ((res && res.error) || "本地工作台运行时未能启动"));',
    '      }, function (err) {',
    '        setBusy(false);',
    '        setStatus("重试失败：" + ((err && err.message) || String(err)));',
    '      });',
    '    });',
    '  }',
    '  if (quitBtn) {',
    '    quitBtn.addEventListener("click", function () {',
    '      if (busy) return;',
    '      if (typeof bridge.quitApp === "function") {',
    '        try { bridge.quitApp(); } catch (_err) { window.close(); }',
    '      } else {',
    '        window.close();',
    '      }',
    '    });',
    '  }',
    '})();',
  ].join('\n');

  return [
    '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">',
    '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; script-src \'unsafe-inline\'">',
    '<meta name="color-scheme" content="dark"><meta name="viewport" content="width=device-width, initial-scale=1">',
    '<title>StarUp 启动失败</title>',
    '<style>',
    'html,body{min-height:100%;margin:0;background:#0b0d13;color:#e8ecf4;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif;}',
    'body{display:flex;align-items:flex-start;justify-content:center;padding:48px 24px;box-sizing:border-box;}',
    '.card{width:100%;max-width:760px;display:flex;flex-direction:column;gap:18px;}',
    '.head{display:flex;align-items:center;gap:14px;}',
    '.mark{width:52px;height:52px;flex:0 0 auto;border-radius:14px;background:linear-gradient(135deg,#e05a5a,#f0904a);display:flex;align-items:center;justify-content:center;box-shadow:0 12px 32px rgba(224,90,90,.28);}',
    '.mark svg{width:28px;height:28px;}',
    '.title{font-size:20px;font-weight:700;letter-spacing:.01em;}',
    '.sub{font-size:13px;color:#8f9bb3;margin-top:4px;}',
    '.panel{background:#151822;border:1px solid #262b3a;border-radius:12px;padding:16px 18px;display:flex;flex-direction:column;gap:12px;}',
    '.label{font-size:12px;color:#8f9bb3;letter-spacing:.02em;}',
    '.error{margin:0;font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:13px;line-height:1.55;color:#ffb4b4;white-space:pre-wrap;word-break:break-word;}',
    '.rows{display:flex;flex-direction:column;gap:8px;}',
    '.row{display:flex;flex-direction:column;gap:2px;}',
    '.value{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:12.5px;color:#c9d4e8;word-break:break-all;}',
    '.hints{margin:0;padding-left:20px;display:flex;flex-direction:column;gap:6px;font-size:13px;line-height:1.55;color:#c3cbdb;}',
    '.actions{display:flex;align-items:center;gap:12px;flex-wrap:wrap;}',
    '.btn{appearance:none;border:1px solid #2f3648;background:#1a1f2c;color:#e8ecf4;font-size:14px;font-weight:600;padding:10px 20px;border-radius:10px;cursor:pointer;}',
    '.btn:hover{background:#222838;}',
    '.btn:disabled{opacity:.55;cursor:default;}',
    '.btn.primary{border-color:transparent;background:linear-gradient(135deg,#4678ee,#7c5cf5);color:#fff;}',
    '.btn.primary:hover{filter:brightness(1.06);}',
    '.status{font-size:13px;color:#8f9bb3;}',
    '</style></head><body><div class="card">',
    '<div class="head"><div class="mark"><svg viewBox="0 0 32 32" fill="none"><path d="M16 5l11 22H5z" fill="none" stroke="white" stroke-width="2.6" stroke-linejoin="round"/><path d="M16 13v5.5" stroke="white" stroke-width="2.6" stroke-linecap="round"/><circle cx="16" cy="22.5" r="1.5" fill="white"/></svg></div>',
    '<div><div class="title">本地工作台运行时启动失败</div>',
    `<div class="sub">StarUp ${version} · 应用仍可运行，可排查后重试或退出</div></div></div>`,
    '<div class="panel"><div class="label">错误信息</div>',
    `<pre class="error" id="error-message">${message}</pre></div>`,
    '<div class="panel"><div class="label">环境信息</div><div class="rows">',
    '<div class="row"><span class="label">数据目录</span>',
    `<span class="value" id="data-dir">${dataDir}</span></div>`,
    '<div class="row"><span class="label">日志目录</span>',
    `<span class="value" id="logs-dir">${logsDir}</span></div>`,
    '<div class="row"><span class="label">版本</span>',
    `<span class="value" id="version">${version}</span></div>`,
    '</div></div>',
    '<div class="panel"><div class="label">排查建议</div>',
    `<ul class="hints">${hints}</ul></div>`,
    '<div class="actions">',
    '<button class="btn primary" id="retry" type="button">重试启动</button>',
    '<button class="btn" id="quit" type="button">退出</button>',
    '<span class="status" id="status"></span>',
    '</div>',
    `</div><script>${script}</script></body></html>`,
  ].join('');
}

/** 生成可直接交给 BrowserWindow.loadURL 的诊断页 data URL。 */
export function runtimeFailurePageUrl(failure: RuntimeStartupFailureInfo): string {
  return `data:text/html;charset=utf-8,${encodeURIComponent(buildRuntimeFailureHtml(failure))}`;
}

/**
 * 执行一次 runtime 启动尝试：成功返回 runtime，失败返回结构化失败信息。
 * 永不抛异常（重试失败时由调用方刷新诊断页错误信息）。
 */
export async function runRuntimeStartup<T>(
  ensureRuntime: () => Promise<T>,
  describeFailure: (error: unknown) => RuntimeStartupFailureInfo
): Promise<RuntimeStartupOutcome<T>> {
  try {
    const runtime = await ensureRuntime();
    return { ok: true, runtime };
  } catch (error) {
    let failure: RuntimeStartupFailureInfo;
    try {
      failure = describeFailure(error);
    } catch {
      failure = {
        message: extractErrorMessage(error),
        dataDir: '',
        logsDir: '',
        version: '0.0.0',
        hints: [],
      };
    }
    return { ok: false, failure, error };
  }
}
