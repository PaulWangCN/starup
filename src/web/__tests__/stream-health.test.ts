/**
 * 流式健康守卫测试（不访问外网、不调用真实大模型）：
 * - 纯函数：工具参数重复退化检测（尾部窗口 ≥16KB、周期 ≤256）、增量守卫、SSE 行分类
 * - LLMService mock SSE：流式工具参数重复超 16KB 时中止并抛出含「工具参数输出重复退化」的不可重试错误
 * - 空闲超时重臂：仅 keepalive / 注释 / 空行不能续命；真实 content delta 定期到达时正常成功
 */
import { LLMService, LLMRequestOptions } from '../../core/llm/LLMService';
import { LLMRequestError } from '../../core/llm/requestPolicy';
import {
  STREAM_DEGENERATION_CHECK_STEP_CHARS,
  STREAM_DEGENERATION_MAX_PERIOD,
  STREAM_DEGENERATION_WINDOW_CHARS,
  StreamDegenerationGuard,
  TOOL_ARGUMENT_DEGENERATION_TAG,
  classifySseLine,
  detectRepetitiveDegeneration,
  formatToolArgumentDegenerationError,
  isRealSseDataLine,
} from '../../core/llm/streamHealth';

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

const FAST: LLMRequestOptions = {
  maxRetries: 0,
  baseDelayMs: 1,
  maxDelayMs: 2,
  requestTimeoutMs: 5000,
  streamIdleTimeoutMs: 2000,
};

const MSGS: any[] = [{ role: 'user', content: 'ping' }];

/** 确定性的伪随机文本（无 ≤256 的周期），用于「正常输出不命中」用例。 */
function pseudoText(length: number, seed = 20261228): string {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789{}":,_-';
  let s = seed >>> 0;
  let out = '';
  for (let i = 0; i < length; i++) {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    out += alphabet[s % alphabet.length];
  }
  return out;
}

interface SseMockOptions {
  /** 每个 chunk 读取前延迟（毫秒）。 */
  delayMs?: number;
  /** chunks 读完后挂起直到 signal 中止。 */
  hang?: boolean;
  signal?: AbortSignal;
  /** 记录是否调用了 reader.cancel()。 */
  state?: { cancelled: boolean };
}

function sseResponse(chunks: string[], opts: SseMockOptions = {}): any {
  const enc = new TextEncoder();
  let i = 0;
  const abortLike = () => Object.assign(new Error('This operation was aborted'), { name: 'AbortError' });
  const reader = {
    read: async () => {
      if (i < chunks.length) {
        if (opts.delayMs) await new Promise((resolve) => setTimeout(resolve, opts.delayMs));
        return { value: enc.encode(chunks[i++]), done: false };
      }
      if (opts.hang) {
        return new Promise((_resolve, reject) => {
          const sig = opts.signal;
          if (!sig) return;
          if (sig.aborted) reject(abortLike());
          else sig.addEventListener('abort', () => reject(abortLike()), { once: true });
        });
      }
      return { value: undefined, done: true };
    },
    cancel: async () => {
      if (opts.state) opts.state.cancelled = true;
    },
  };
  return {
    ok: true,
    status: 200,
    headers: { get: (k: string) => (String(k).toLowerCase() === 'content-type' ? 'text/event-stream' : null) },
    body: { getReader: () => reader },
  };
}

let originalFetch: any;
let fetchMock: jest.Mock;

function installFetch(handler: (call: number, init: any) => any): void {
  fetchMock = jest.fn(async (_url: any, init?: any) => handler((fetchMock as any).mock.calls.length, init));
  (global as any).fetch = fetchMock;
}

function openaiService(): LLMService {
  return new LLMService({
    provider: 'deepseek',
    protocol: 'openai',
    apiKey: 'test-key',
    baseUrl: 'https://mock.local/v1',
    model: 'deepseek-chat',
  } as any);
}

function openaiData(payload: any): string {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

beforeAll(() => {
  originalFetch = (global as any).fetch;
});
afterAll(() => {
  (global as any).fetch = originalFetch;
});
beforeEach(() => {
  for (const key of Object.keys(process.env)) {
    if (key.startsWith('STARUP_LLM_')) delete process.env[key];
  }
});
afterEach(() => {
  jest.restoreAllMocks();
  (global as any).fetch = originalFetch;
});

// ---------------------------------------------------------------------------
// 1. 纯函数：工具参数重复退化检测
// ---------------------------------------------------------------------------

describe('detectRepetitiveDegeneration（纯函数）', () => {
  it('常量符合约定：窗口 16384、最大周期 256、检测步长 1024', () => {
    expect(STREAM_DEGENERATION_WINDOW_CHARS).toBe(16384);
    expect(STREAM_DEGENERATION_MAX_PERIOD).toBe(256);
    expect(STREAM_DEGENERATION_CHECK_STEP_CHARS).toBe(1024);
    expect(TOOL_ARGUMENT_DEGENERATION_TAG).toBe('工具参数输出重复退化');
  });

  it('周期 ≤256 的重复单元连续输出 ≥16KB：命中并给出周期与预览', () => {
    const unit = '{"path":"src/a.ts"},';
    const text = unit.repeat(Math.ceil(STREAM_DEGENERATION_WINDOW_CHARS / unit.length) + 2);
    const report = detectRepetitiveDegeneration(text);
    expect(report.degenerate).toBe(true);
    expect(report.period).toBe(unit.length);
    expect(report.repeats).toBeGreaterThanOrEqual(Math.floor(STREAM_DEGENERATION_WINDOW_CHARS / unit.length));
    // 窗口起点未必与重复单元对齐：预览是窗口开头的周期片段，必然出现在重复文本中
    expect(report.unitPreview).toBeTruthy();
    expect(text.includes(report.unitPreview!)).toBe(true);
  });

  it('周期正好 256 的重复单元同样命中（边界）', () => {
    const unit = pseudoText(256, 7);
    const text = unit.repeat(65);
    const report = detectRepetitiveDegeneration(text);
    expect(report.degenerate).toBe(true);
    expect(report.period).toBe(256);
  });

  it('正常大段文本（≥16KB、无短周期）不命中', () => {
    const report = detectRepetitiveDegeneration(pseudoText(40000));
    expect(report).toEqual({ degenerate: false });
  });

  it('重复内容不足 16KB 不命中（16383 字符边界）', () => {
    const unit = '{"path":"src/a.ts"},';
    const text = unit.repeat(Math.ceil(16383 / unit.length)).slice(0, 16383);
    expect(text.length).toBe(16383);
    expect(detectRepetitiveDegeneration(text).degenerate).toBe(false);
  });

  it('周期 257（超过上限）的重复不命中', () => {
    const unit = pseudoText(257, 11);
    const text = unit.repeat(Math.ceil((STREAM_DEGENERATION_WINDOW_CHARS + 512) / unit.length));
    const report = detectRepetitiveDegeneration(text);
    expect(report.degenerate).toBe(false);
  });

  it('错误文案包含固定标识、周期与重复次数', () => {
    const msg = formatToolArgumentDegenerationError('DeepSeek', { degenerate: true, period: 12, repeats: 1365, unitPreview: '{"a":"b"},"c' });
    expect(msg).toContain(TOOL_ARGUMENT_DEGENERATION_TAG);
    expect(msg).toContain('周期 12');
    expect(msg).toContain('1365');
    expect(msg).toContain('已中止当前流');
  });
});

describe('StreamDegenerationGuard（增量守卫）', () => {
  it('长度不足窗口时不检测；达到窗口且新增 ≥ 步长后命中', () => {
    const guard = new StreamDegenerationGuard();
    const unit = '{"a":"repeat"},';
    expect(guard.append(unit.repeat(500))).toBeNull(); // 7500 字符 < 16384
    expect(guard.length).toBeLessThan(STREAM_DEGENERATION_WINDOW_CHARS);
    const hit = guard.append(unit.repeat(700)); // 累计 18000 字符
    expect(hit).not.toBeNull();
    expect(hit!.degenerate).toBe(true);
    expect(hit!.period).toBe(unit.length);
  });

  it('正常长文本逐块追加不命中；finish() 对未满步长的尾部补检命中', () => {
    const guard = new StreamDegenerationGuard();
    // 前 800 字符是杂音，后面是 'ab' 周期串：整个窗口尚无 ≤256 的周期
    const head = 'x'.repeat(800) + 'ab'.repeat((STREAM_DEGENERATION_WINDOW_CHARS - 800) / 2);
    expect(head.length).toBe(STREAM_DEGENERATION_WINDOW_CHARS);
    expect(guard.append(head)).toBeNull(); // 首次检测：窗口不周期
    // 再追加 800 字符（< 1024 步长，append 不触发检测），窗口滑过后全是 'ab' 周期
    expect(guard.append('ab'.repeat(400))).toBeNull();
    const hit = guard.finish();
    expect(hit).not.toBeNull();
    expect(hit!.period).toBe(2);
    expect(guard.finish()).toBeNull(); // 同一长度不重复检测
  });
});

// ---------------------------------------------------------------------------
// 2. 纯函数：SSE 行分类
// ---------------------------------------------------------------------------

describe('classifySseLine / isRealSseDataLine', () => {
  it('keepalive 注释、普通注释、空行、真实 data 与其他字段正确分类', () => {
    expect(classifySseLine(': keepalive')).toEqual({ kind: 'keepalive', comment: 'keepalive' });
    expect(classifySseLine(': ping')).toEqual({ kind: 'keepalive', comment: 'ping' });
    expect(classifySseLine(':heartbeat')).toEqual({ kind: 'keepalive', comment: 'heartbeat' });
    expect(classifySseLine(':')).toEqual({ kind: 'keepalive', comment: '' });
    expect(classifySseLine(': some note')).toEqual({ kind: 'comment', comment: 'some note' });
    expect(classifySseLine('')).toEqual({ kind: 'blank' });
    expect(classifySseLine('   ')).toEqual({ kind: 'blank' });
    expect(classifySseLine('data:')).toEqual({ kind: 'blank' });
    expect(classifySseLine('data:    ')).toEqual({ kind: 'blank' });
    expect(classifySseLine('data: {"a":1}')).toEqual({ kind: 'data', data: '{"a":1}' });
    expect(classifySseLine('data:{"a":1}\r')).toEqual({ kind: 'data', data: '{"a":1}' });
    expect(classifySseLine('event: ping')).toEqual({ kind: 'other' });
    expect(classifySseLine('id: 42')).toEqual({ kind: 'other' });
    expect(classifySseLine('retry: 1000')).toEqual({ kind: 'other' });

    expect(isRealSseDataLine('data: {"a":1}')).toBe(true);
    expect(isRealSseDataLine(': keepalive')).toBe(false);
    expect(isRealSseDataLine('')).toBe(false);
    expect(isRealSseDataLine('event: ping')).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 3. LLMService mock SSE：工具参数重复退化
// ---------------------------------------------------------------------------

describe('LLMService 流式健康守卫（mock SSE）', () => {
  it('OpenAI 兼容流：工具参数重复单元超 16KB 时中止并抛出含退化标识的不可重试错误', async () => {
    const unit = '{"path":"src/a.ts"},'; // 周期 21
    const perChunk = unit.repeat(100); // 2100 字符 / chunk
    const chunks: string[] = [];
    for (let n = 0; n < 10; n++) {
      const fn: any = { arguments: perChunk };
      if (n === 0) fn.name = 'write_file';
      chunks.push(openaiData({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: fn }] } }] }));
    }
    const state = { cancelled: false };
    installFetch((_call, init) => sseResponse(chunks, { state, signal: init.signal }));
    const err = await openaiService()
      .chatStream(MSGS, undefined, { onChunk: () => undefined }, { ...FAST, maxRetries: 2 })
      .catch((e) => e);
    expect(err).toBeInstanceOf(LLMRequestError);
    expect(err.message).toContain(TOOL_ARGUMENT_DEGENERATION_TAG);
    expect(err.message).toContain('周期 20');
    expect(err.retryable).toBe(false);
    // 退化错误不触发重试，且已中止上游读取
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(state.cancelled).toBe(true);
  });

  it('Anthropic 流：input_json_delta 累积出现重复退化同样中止报错', async () => {
    const unit = '{"path":"src/b.ts"},'; // 周期 21
    const perChunk = unit.repeat(100);
    const chunks: string[] = [
      'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":3}}}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_1","name":"write_file"}}\n\n',
    ];
    for (let n = 0; n < 10; n++) {
      chunks.push(
        'event: content_block_delta\ndata: ' +
          JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: perChunk } }) +
          '\n\n'
      );
    }
    const state = { cancelled: false };
    installFetch((_call, init) => sseResponse(chunks, { state, signal: init.signal }));
    const svc = new LLMService({
      provider: 'anthropic',
      protocol: 'anthropic',
      apiKey: 'test-key',
      baseUrl: 'https://mock.local',
      model: 'claude-test',
    } as any);
    const err = await svc
      .chatStream(MSGS, [{ type: 'function', function: { name: 'write_file', parameters: { type: 'object', properties: {} } } }], { onChunk: () => undefined }, { ...FAST, maxRetries: 2 })
      .catch((e) => e);
    expect(err).toBeInstanceOf(LLMRequestError);
    expect(err.message).toContain(TOOL_ARGUMENT_DEGENERATION_TAG);
    expect(err.retryable).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(state.cancelled).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 4. 空闲超时重臂：keepalive 不续命，真实增量才重臂
// ---------------------------------------------------------------------------

describe('LLMService 流空闲超时重臂（mock SSE）', () => {
  it('只收到 ": keepalive"、注释与空行：不重臂，streamIdleTimeoutMs 很小时按流超时报错', async () => {
    installFetch((_call, init) =>
      sseResponse([': keepalive\n\n', '\n', ': keepalive\n\n', '\n\n'], { hang: true, signal: init.signal })
    );
    const started = Date.now();
    const err = await openaiService()
      .chatStream(MSGS, undefined, { onChunk: () => undefined }, { ...FAST, streamIdleTimeoutMs: 40 })
      .catch((e) => e);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(err).toBeInstanceOf(LLMRequestError);
    expect(err.message).toContain('流式响应超过 40ms 未收到新数据');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('周期性 keepalive 持续到达也不能无限续命：仍按空闲超时失败', async () => {
    const keepalives = Array.from({ length: 20 }, () => ': keepalive\n\n');
    installFetch((_call, init) => sseResponse(keepalives, { delayMs: 15, hang: true, signal: init.signal }));
    const started = Date.now();
    const err = await openaiService()
      .chatStream(MSGS, undefined, { onChunk: () => undefined }, { ...FAST, streamIdleTimeoutMs: 50 })
      .catch((e) => e);
    expect(err).toBeInstanceOf(LLMRequestError);
    expect(err.message).toContain('流式响应超过 50ms 未收到新数据');
    expect(Date.now() - started).toBeLessThan(2000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('真实 content delta 定期到达：每次重臂，总耗时超过空闲超时仍正常成功', async () => {
    const chars = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];
    const chunks = chars.map((c) => openaiData({ choices: [{ index: 0, delta: { content: c } }] }));
    chunks.push('data: [DONE]\n\n');
    installFetch((_call, init) => sseResponse(chunks, { delayMs: 15, signal: init.signal }));
    const received: string[] = [];
    const started = Date.now();
    const result = await openaiService().chatStream(MSGS, undefined, { onChunk: (c) => received.push(c) }, { ...FAST, streamIdleTimeoutMs: 50 });
    const elapsed = Date.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(100); // 总耗时明显超过 50ms 空闲超时
    expect(result.content).toBe('abcdefgh');
    expect(received).toEqual(chars);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});


