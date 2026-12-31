const {
  tailOutput,
  escapeAnnotation,
  formatAnnotation,
  describeExit,
  shouldRetry,
  runWithRetries,
} = require('../../scripts/build-mac-release.cjs');

describe('build-mac-release 失败诊断与重试纯逻辑', () => {
  it('tailOutput 保留短输出原文并统一换行', () => {
    expect(tailOutput('a\r\nb\rc', 100)).toBe('a\nb\nc');
    expect(tailOutput('', 100)).toBe('');
    expect(tailOutput(undefined, 100)).toBe('');
  });

  it('tailOutput 超长时截取尾部并对齐到完整行', () => {
    const text = ['line-one', 'line-two-xxxxxxxxxx', 'line-three-yyyyyyyyyy', 'line-four-zzzzzzzzzz'].join('\n');
    const tail = tailOutput(text, 24);
    expect(tail.startsWith('…')).toBe(true);
    // 截取后的正文不超过上限，且不包含被截断的半行
    expect(tail.slice(1).length).toBeLessThanOrEqual(24);
    expect(tail).toBe('…line-four-zzzzzzzzzz');
  });

  it('escapeAnnotation / formatAnnotation 输出单行合法注解', () => {
    expect(escapeAnnotation('50% a\nb\rc')).toBe('50%25 a%0Ab%0Dc');
    const line = formatAnnotation('macOS 打包失败', '退出码 1 50%\n尾部');
    expect(line).toBe('::error title=macOS 打包失败::退出码 1 50%25%0A尾部');
    expect(line.includes('\n')).toBe(false);
  });

  it('describeExit 区分退出码、信号与启动错误', () => {
    expect(describeExit({ status: 0 })).toBe('退出码 0');
    expect(describeExit({ status: 1 })).toBe('退出码 1');
    expect(describeExit({ signal: 'SIGKILL' })).toBe('被信号 SIGKILL 终止');
    expect(describeExit({ error: new Error('spawn nope ENOENT') })).toBe('启动失败（spawn nope ENOENT）');
    expect(describeExit(null)).toBe('未知错误');
  });

  it('shouldRetry 仅在非末次且非 ENOENT 启动错误时重试', () => {
    expect(shouldRetry({ status: 1 }, 1, 3)).toBe(true);
    expect(shouldRetry({ status: 1 }, 3, 3)).toBe(false);
    const enoent = Object.assign(new Error('not found'), { code: 'ENOENT' });
    expect(shouldRetry({ error: enoent }, 1, 3)).toBe(false);
  });

  it('runWithRetries 失败后清理并重试，成功返回尝试次数与历史失败', async () => {
    const cleaned: number[] = [];
    const slept: number[] = [];
    const results = [
      { ok: false, status: 1, output: 'first fail\r\nline' },
      { ok: false, status: 1, output: 'second fail' },
      { ok: true, status: 0, output: 'done' },
    ];
    let calls = 0;
    const outcome = await runWithRetries({
      maxAttempts: 3,
      delayMs: 15,
      sleep: async (ms: number) => {
        slept.push(ms);
      },
      cleanup: async (attempt: number) => {
        cleaned.push(attempt);
      },
      runAttempt: async () => results[calls++],
    });
    expect(outcome.ok).toBe(true);
    expect(outcome.attempts).toBe(3);
    expect(calls).toBe(3);
    expect(cleaned).toEqual([1, 2, 3]);
    expect(slept).toEqual([15, 15]);
    expect(outcome.failures).toHaveLength(2);
    expect(outcome.failures[0]).toMatchObject({ attempt: 1, summary: '退出码 1', tail: 'first fail\nline' });
    expect(outcome.failures[1]).toMatchObject({ attempt: 2, summary: '退出码 1', tail: 'second fail' });
  });

  it('runWithRetries 全部失败后返回末次输出尾部，并吞掉单次 cleanup/attempt 抛错继续重试', async () => {
    let calls = 0;
    const sleeps: number[] = [];
    const outcome = await runWithRetries({
      maxAttempts: 2,
      delayMs: 5,
      sleep: async (ms: number) => {
        sleeps.push(ms);
      },
      cleanup: async () => {
        throw new Error('cleanup boom');
      },
      runAttempt: async (attempt: number) => {
        calls += 1;
        if (attempt === 1) throw new Error('spawn failed');
        return { ok: false, status: 1, output: 'final tail line' };
      },
    });
    expect(outcome.ok).toBe(false);
    expect(calls).toBe(2);
    expect(sleeps).toEqual([5]);
    expect(outcome.failures).toHaveLength(2);
    expect(outcome.failures[0].summary).toBe('启动失败（spawn failed）');
    expect(outcome.failures[1]).toMatchObject({ attempt: 2, summary: '退出码 1', tail: 'final tail line' });
  });

  it('runWithRetries 遇到 ENOENT 启动错误不重试', async () => {
    let calls = 0;
    const enoent = Object.assign(new Error('spawn electron-builder ENOENT'), { code: 'ENOENT' });
    const outcome = await runWithRetries({
      maxAttempts: 3,
      delayMs: 0,
      runAttempt: async () => {
        calls += 1;
        return { ok: false, error: enoent, output: '' };
      },
    });
    expect(outcome.ok).toBe(false);
    expect(calls).toBe(1);
    expect(outcome.failures).toHaveLength(1);
  });
});
