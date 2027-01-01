import {
  buildRuntimeFailureHtml,
  describeRuntimeStartupFailure,
  escapeHtml,
  extractErrorMessage,
  runRuntimeStartup,
  runtimeFailurePageUrl,
  type RuntimeStartupFailureInfo,
} from '../runtimeStartup';

function baseFailure(overrides: Partial<RuntimeStartupFailureInfo> = {}): RuntimeStartupFailureInfo {
  return {
    message: 'ENOENT: no such file or directory, open \'app.asar/dist/web/runtimeMain.js\'',
    dataDir: 'C:\\Users\\tester\\AppData\\Roaming\\StarUp\\data',
    logsDir: 'C:\\Users\\tester\\AppData\\Roaming\\StarUp\\logs',
    version: '27.1.5',
    hints: ['确认 app.asar 可读取', '确认目录可写'],
    ...overrides,
  };
}

describe('runtimeStartup.describeRuntimeStartupFailure', () => {
  test('整理出错误消息 / 数据目录 / 日志目录 / 版本 / 排查建议', () => {
    const info = describeRuntimeStartupFailure({
      error: new Error('物化 runtime 快照失败：ENOENT app.asar'),
      dataDir: 'D:\\data',
      logsDir: 'D:\\logs',
      version: '27.1.5',
    });
    expect(info.message).toBe('物化 runtime 快照失败：ENOENT app.asar');
    expect(info.dataDir).toBe('D:\\data');
    expect(info.logsDir).toBe('D:\\logs');
    expect(info.version).toBe('27.1.5');
    expect(info.hints.length).toBeGreaterThanOrEqual(3);
    expect(info.hints.join('\n')).toMatch(/app\.asar/);
    expect(info.hints.join('\n')).toMatch(/权限|可写/);
    expect(info.hints.join('\n')).toMatch(/磁盘/);
  });

  test('非 Error 值也能得到可读消息（不抛异常）', () => {
    expect(extractErrorMessage('字符串错误')).toBe('字符串错误');
    expect(extractErrorMessage({ message: '带 message 的对象' })).toBe('带 message 的对象');
    expect(extractErrorMessage(undefined)).toBe('未知错误');
    expect(extractErrorMessage(null)).toBe('未知错误');
    expect(extractErrorMessage({})).toBe('未知错误');
    const info = describeRuntimeStartupFailure({ error: 42, dataDir: '', logsDir: '', version: '0.0.0' });
    expect(info.message).toBe('42');
    expect(info.dataDir).toBe('');
  });
});

describe('runtimeStartup 诊断页 HTML', () => {
  test('包含错误消息、数据目录、日志目录、版本、排查建议与两个按钮', () => {
    const html = buildRuntimeFailureHtml(baseFailure());
    expect(html).toContain('StarUp 启动失败');
    expect(html).toContain('ENOENT');
    expect(html).toContain('data');
    expect(html).toContain('27.1.5');
    expect(html).toContain('确认 app.asar 可读取');
    expect(html).toContain('>重试启动<');
    expect(html).toContain('>退出<');
    expect(html).toContain("default-src 'none'");
    expect(html).toContain('Content-Security-Policy');
    // 按钮通过 preload 桥接调用 IPC，不引入外部资源
    expect(html).toContain('retryRuntimeStartup');
    expect(html).toContain('quitApp');
    expect(html).not.toMatch(/src="https?:/);
  });

  test('转义用户可见文本：错误消息里的 <script> 不会原样注入', () => {
    const evil = '</pre><script>window.__pwned=1</script><img src=x onerror="alert(1)">';
    const html = buildRuntimeFailureHtml(
      baseFailure({
        message: evil,
        dataDir: 'D:\\<b>data</b>',
        logsDir: 'D:\\logs&"x"',
        version: '1.0.0<svg/onload=alert(1)>',
        hints: ['<script>bad()</script>'],
      })
    );
    expect(html).not.toContain('<script>window.__pwned=1</script>');
    expect(html).not.toContain('<script>bad()</script>');
    expect(html).not.toContain('<img src=x onerror="alert(1)">');
    expect(html).toContain('&lt;script&gt;window.__pwned=1&lt;/script&gt;');
    expect(html).toContain('&lt;img src=x onerror=&quot;alert(1)&quot;&gt;');
    expect(html).toContain('D:\\&lt;b&gt;data&lt;/b&gt;');
    expect(html).toContain('D:\\logs&amp;&quot;x&quot;');
    expect(html).toContain('1.0.0&lt;svg/onload=alert(1)&gt;');
    // 页面中只应出现一个脚本块（我们自己的诊断页脚本）
    expect((html.match(/<script>/g) || []).length).toBe(1);
  });

  test('escapeHtml 覆盖五个基础实体', () => {
    expect(escapeHtml(`<>&"'`)).toBe('&lt;&gt;&amp;&quot;&#39;');
    expect(escapeHtml(undefined)).toBe('');
  });

  test('runtimeFailurePageUrl 返回可 loadURL 的 data URL', () => {
    const url = runtimeFailurePageUrl(baseFailure({ message: '快照失败' }));
    expect(url.startsWith('data:text/html;charset=utf-8,')).toBe(true);
    const decoded = decodeURIComponent(url.slice('data:text/html;charset=utf-8,'.length));
    expect(decoded).toContain('快照失败');
    expect(decoded).toContain('重试启动');
  });
});

describe('runtimeStartup.runRuntimeStartup（重试编排）', () => {
  function describeFailure(error: unknown): RuntimeStartupFailureInfo {
    return describeRuntimeStartupFailure({
      error,
      dataDir: 'D:\\data',
      logsDir: 'D:\\logs',
      version: '27.1.5',
    });
  }

  test('首次 ensureRuntime reject → 失败态；重试 resolve → 成功态', async () => {
    let calls = 0;
    const host = {
      async ensureRuntime() {
        calls += 1;
        if (calls === 1) throw new Error('物化 runtime 快照失败：ENOENT');
        return { runtimeId: 'rt-1', version: '27.1.5', url: 'http://127.0.0.1:4567', port: 4567, reused: false };
      },
    };

    const first = await runRuntimeStartup(() => host.ensureRuntime(), describeFailure);
    expect(first.ok).toBe(false);
    if (!first.ok) {
      expect(first.failure.message).toBe('物化 runtime 快照失败：ENOENT');
      expect(first.failure.dataDir).toBe('D:\\data');
      expect(first.failure.logsDir).toBe('D:\\logs');
      expect(first.failure.version).toBe('27.1.5');
    }

    const second = await runRuntimeStartup(() => host.ensureRuntime(), describeFailure);
    expect(second.ok).toBe(true);
    if (second.ok) {
      expect(second.runtime.runtimeId).toBe('rt-1');
      expect(second.runtime.url).toBe('http://127.0.0.1:4567');
    }
    expect(calls).toBe(2);
  });

  test('重试仍失败 → 更新为新的错误消息且不抛异常', async () => {
    let calls = 0;
    const host = {
      async ensureRuntime(): Promise<never> {
        calls += 1;
        throw new Error(calls === 1 ? '第一次失败' : '第二次失败：EACCES app.asar');
      },
    };

    const first = await runRuntimeStartup(() => host.ensureRuntime(), describeFailure);
    expect(first.ok).toBe(false);
    const firstMessage = first.ok ? '' : first.failure.message;

    const second = await runRuntimeStartup(() => host.ensureRuntime(), describeFailure);
    expect(second.ok).toBe(false);
    if (!second.ok) {
      expect(second.failure.message).toBe('第二次失败：EACCES app.asar');
      expect(second.failure.message).not.toBe(firstMessage);
    }
  });

  test('describeFailure 自身抛错也不外泄异常', async () => {
    const outcome = await runRuntimeStartup(
      async () => {
        throw new Error('boom');
      },
      () => {
        throw new Error('describe boom');
      }
    );
    // describeFailure 抛错会从 runRuntimeStartup 冒出（由调用方兜底），这里只断言同步 reject 不会被吞成成功态
    expect(outcome.ok).toBe(false);
  });
});
