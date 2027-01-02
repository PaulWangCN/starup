/**
 * 更新下载：大文件多连接 Range 分片并行、进度清单续传、服务器忽略 Range 时回退单流、完整性校验清理。
 * 全部使用内存数据与临时目录，不访问网络。
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  downloadedBytesForAsset,
  downloadUpdateAsset,
  type FetchLike,
  type FetchResponseLike,
} from '../updater';

const URL = 'https://downloads.github.test/StarUp-26.12.4-win-x64.exe';
const SEGMENT = 1024 * 1024;

function createBinary(size: number): Buffer {
  const buffer = Buffer.alloc(size);
  for (let i = 0; i < size; i += 1) buffer[i] = (i * 31 + (i >> 8) * 17 + 7) & 0xff;
  return buffer;
}

function sha512(data: Buffer): string {
  return crypto.createHash('sha512').update(data).digest('base64');
}

function parseRange(header: string | undefined): { start: number; end: number } | null {
  const m = /^bytes=(\d+)-(\d+)$/.exec(header ?? '');
  if (!m) return null;
  return { start: Number(m[1]), end: Number(m[2]) };
}

function headersOf(entries: Record<string, string>): { get(name: string): string | null } {
  const normalized: Record<string, string> = {};
  for (const [key, value] of Object.entries(entries)) normalized[key.toLowerCase()] = value;
  return { get: (name: string) => normalized[String(name).toLowerCase()] ?? null };
}

/** 模拟 206 分片响应：按 64KB 分块、每块间隔 1ms，让多个连接真正并发在飞行中。 */
function rangedResponse(source: Buffer, start: number, end: number, total: number): FetchResponseLike {
  const slice = source.subarray(start, end + 1);
  const body = (async function* () {
    for (let offset = 0; offset < slice.length; offset += 65536) {
      await new Promise((resolve) => setTimeout(resolve, 1));
      yield slice.subarray(offset, Math.min(slice.length, offset + 65536));
    }
  })();
  return {
    ok: true,
    status: 206,
    headers: headersOf({ 'content-range': `bytes ${start}-${end}/${total}`, 'content-length': String(slice.length) }),
    body,
    text: async () => '',
    json: async () => ({}),
  };
}

function fullResponse(data: Buffer): FetchResponseLike {
  const body = (async function* () {
    for (let offset = 0; offset < data.length; offset += 512 * 1024) {
      await new Promise((resolve) => setTimeout(resolve, 0));
      yield data.subarray(offset, Math.min(data.length, offset + 512 * 1024));
    }
  })();
  return {
    ok: true,
    status: 200,
    headers: headersOf({ 'content-length': String(data.length) }),
    body,
    text: async () => '',
    json: async () => ({}),
  };
}

type CapsFetch = FetchLike & {
  transportCaps?: (url: string) => Promise<{
    kind: 'node' | 'node-proxy' | 'chromium';
    maxConnectionsPerHost: number;
    honorsAbortSignal: boolean;
  }>;
  alternates?: FetchLike[];
};

/** 给响应体挂上 cancel 计数（真实传输的 cancel 会关闭底层连接/释放连接池）。 */
function withCancel<T extends FetchResponseLike>(response: T, onCancel: () => void): T {
  const body = response.body;
  if (body && typeof body === 'object') {
    body.cancel = async () => {
      onCancel();
    };
  }
  return response;
}

describe('desktop updater segmented download', () => {
  let tmp = '';
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'starup-download-test-'));
  });
  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  test('大文件按多连接 Range 分片并行下载、上报进度并通过 SHA-512 校验', async () => {
    const size = 5 * SEGMENT;
    const binary = createBinary(size);
    const digest = sha512(binary);
    const dest = path.join(tmp, 'StarUp-26.12.4-win-x64.exe');
    let active = 0;
    let maxActive = 0;
    const ranges: string[] = [];
    const fetchImpl: FetchLike = async (_url, init) => {
      const range = parseRange(init?.headers?.Range);
      expect(range).not.toBeNull();
      expect(init?.headers?.['Accept-Encoding']).toBe('identity');
      ranges.push(init!.headers!.Range!);
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      const response = rangedResponse(binary, range!.start, range!.end, size);
      const inner = response.body;
      response.body = (async function* () {
        try {
          for await (const chunk of inner) yield chunk;
        } finally {
          active -= 1;
        }
      })();
      return response;
    };
    const progress: Array<[number, number]> = [];
    let verifying = 0;
    const result = await downloadUpdateAsset({
      url: URL,
      destPath: dest,
      expectedSize: size,
      expectedSha512: digest,
      fetchImpl,
      onProgress: (done, total) => progress.push([done, total]),
      onVerifying: () => {
        verifying += 1;
      },
    });
    expect(result).toEqual({ filePath: dest, size });
    expect(maxActive).toBeGreaterThanOrEqual(3);
    expect(ranges).toHaveLength(5);
    expect(new Set(ranges).size).toBe(5);
    expect(progress[progress.length - 1]).toEqual([size, size]);
    expect(verifying).toBe(1);
    expect(fs.readFileSync(dest).equals(binary)).toBe(true);
    expect(fs.existsSync(`${dest}.part`)).toBe(false);
    expect(fs.existsSync(`${dest}.part.json`)).toBe(false);
  });

  test('服务器忽略 Range（200 整包）时自动回退单流下载', async () => {
    const size = 5 * SEGMENT;
    const binary = createBinary(size);
    const digest = sha512(binary);
    const dest = path.join(tmp, 'StarUp-26.12.4-win-x64.exe');
    let ranged = 0;
    let plain = 0;
    const fetchImpl: FetchLike = async (_url, init) => {
      if (init?.headers?.Range) {
        ranged += 1;
        return fullResponse(binary);
      }
      plain += 1;
      return fullResponse(binary);
    };
    const result = await downloadUpdateAsset({
      url: URL,
      destPath: dest,
      expectedSize: size,
      expectedSha512: digest,
      fetchImpl,
    });
    expect(ranged).toBeGreaterThanOrEqual(2);
    expect(plain).toBe(1);
    expect(result.size).toBe(size);
    expect(fs.readFileSync(dest).equals(binary)).toBe(true);
    expect(fs.existsSync(`${dest}.part`)).toBe(false);
    expect(fs.existsSync(`${dest}.part.json`)).toBe(false);
  });

  test('分片下载中断后保留清单，续传只请求未完成的分片', async () => {
    const size = 5 * SEGMENT;
    const binary = createBinary(size);
    const digest = sha512(binary);
    const dest = path.join(tmp, 'StarUp-26.12.4-win-x64.exe');
    const controller = new AbortController();
    const manifestOf = (): { completed: number[]; segmentSize: number } | null => {
      try {
        return JSON.parse(fs.readFileSync(`${dest}.part.json`, 'utf8'));
      } catch {
        return null;
      }
    };
    let abortTriggered = false;
    const slowFetch: FetchLike = async (_url, init) => {
      const range = parseRange(init?.headers?.Range)!;
      const response = rangedResponse(binary, range.start, range.end, size);
      if (range.start === 0) return response;
      // 其余分片阻塞到调用方中止：避免快机器上四个分片先于 abort 回调跑完，导致断言依赖时序。
      const signal = init?.signal as AbortSignal | undefined;
      response.body = (async function* () {
        await new Promise<void>((resolve) => {
          if (!signal || signal.aborted) {
            resolve();
            return;
          }
          signal.addEventListener('abort', () => resolve(), { once: true });
        });
        throw new Error('aborted');
      })();
      return response;
    };
    await expect(
      downloadUpdateAsset({
        url: URL,
        destPath: dest,
        expectedSize: size,
        expectedSha512: digest,
        fetchImpl: slowFetch,
        signal: controller.signal,
        onProgress: () => {
          if (abortTriggered) return;
          const manifest = manifestOf();
          if (manifest && manifest.completed.length >= 1) {
            abortTriggered = true;
            controller.abort();
          }
        },
      })
    ).rejects.toMatchObject({ code: 'aborted' });
    expect(abortTriggered).toBe(true);
    expect(fs.existsSync(dest)).toBe(false);
    expect(fs.existsSync(`${dest}.part`)).toBe(true);
    const manifest = manifestOf();
    expect(manifest).toBeTruthy();
    expect(manifest!.segmentSize).toBe(SEGMENT);
    expect(manifest!.completed.length).toBeGreaterThanOrEqual(1);
    expect(manifest!.completed.length).toBeLessThan(5);
    const doneIndices = new Set<number>(manifest!.completed);
    expect(downloadedBytesForAsset(dest, size)).toBe(manifest!.completed.length * SEGMENT);

    const resumeRanges: Array<{ start: number; end: number }> = [];
    const fastFetch: FetchLike = async (_url, init) => {
      const range = parseRange(init?.headers?.Range)!;
      resumeRanges.push(range);
      return rangedResponse(binary, range.start, range.end, size);
    };
    const secondProgress: number[] = [];
    const result = await downloadUpdateAsset({
      url: URL,
      destPath: dest,
      expectedSize: size,
      expectedSha512: digest,
      fetchImpl: fastFetch,
      onProgress: (done) => secondProgress.push(done),
    });
    expect(result.size).toBe(size);
    expect(resumeRanges).toHaveLength(5 - manifest!.completed.length);
    for (const range of resumeRanges) {
      expect(doneIndices.has(Math.floor(range.start / SEGMENT))).toBe(false);
      expect(range.end).toBe(Math.min(size - 1, range.start + SEGMENT - 1));
    }
    expect(secondProgress[secondProgress.length - 1]).toBe(size);
    expect(fs.readFileSync(dest).equals(binary)).toBe(true);
    expect(fs.existsSync(`${dest}.part`)).toBe(false);
    expect(fs.existsSync(`${dest}.part.json`)).toBe(false);
  });

  test('分片内容损坏时删除 .part 与清单并报完整性错误', async () => {
    const size = 5 * SEGMENT;
    const binary = createBinary(size);
    const digest = sha512(binary);
    const dest = path.join(tmp, 'StarUp-26.12.4-win-x64.exe');
    const corrupted = Buffer.from(binary);
    corrupted[3 * SEGMENT + 123] ^= 0xff;
    const fetchImpl: FetchLike = async (_url, init) => {
      const range = parseRange(init?.headers?.Range)!;
      return rangedResponse(corrupted, range.start, range.end, size);
    };
    await expect(
      downloadUpdateAsset({
        url: URL,
        destPath: dest,
        expectedSize: size,
        expectedSha512: digest,
        fetchImpl,
      })
    ).rejects.toMatchObject({ code: 'integrity' });
    expect(fs.existsSync(dest)).toBe(false);
    expect(fs.existsSync(`${dest}.part`)).toBe(false);
    expect(fs.existsSync(`${dest}.part.json`)).toBe(false);
  });

  test('小于分片阈值的文件仍走单流请求，不带 Range', async () => {
    const size = SEGMENT;
    const binary = createBinary(size);
    const digest = sha512(binary);
    const dest = path.join(tmp, 'StarUp-26.12.4-win-x64.exe');
    const requests: Array<string | undefined> = [];
    const fetchImpl: FetchLike = async (_url, init) => {
      requests.push(init?.headers?.Range);
      return fullResponse(binary);
    };
    const result = await downloadUpdateAsset({
      url: URL,
      destPath: dest,
      expectedSize: size,
      expectedSha512: digest,
      fetchImpl,
    });
    expect(result.size).toBe(size);
    expect(requests).toEqual([undefined]);
    expect(fs.readFileSync(dest).equals(binary)).toBe(true);
  });

  test('分片中途断流后从已写入偏移继续请求，且进度不回退', async () => {
    const size = 5 * SEGMENT;
    const binary = createBinary(size);
    const digest = sha512(binary);
    const dest = path.join(tmp, 'StarUp-26.12.4-win-x64.exe');
    const ranges: Array<{ start: number; end: number }> = [];
    let interruptedOnce = false;
    const fetchImpl: FetchLike = async (_url, init) => {
      const range = parseRange(init?.headers?.Range)!;
      ranges.push(range);
      if (range.start === 0 && !interruptedOnce) {
        interruptedOnce = true;
        const body = (async function* () {
          yield binary.subarray(0, 300_000);
          throw new Error('socket hang up');
        })();
        return {
          ok: true,
          status: 206,
          headers: headersOf({ 'content-range': `bytes 0-${SEGMENT - 1}/${size}` }),
          body,
          text: async () => '',
          json: async () => ({}),
        };
      }
      return rangedResponse(binary, range.start, range.end, size);
    };
    const progress: number[] = [];
    const result = await downloadUpdateAsset({
      url: URL,
      destPath: dest,
      expectedSize: size,
      expectedSha512: digest,
      fetchImpl,
      retry: { baseDelayMs: 1, maxDelayMs: 1, jitterMs: 0 },
      onProgress: (done) => progress.push(done),
    });
    expect(result.size).toBe(size);
    expect(fs.readFileSync(dest).equals(binary)).toBe(true);
    expect(ranges).toContainEqual({ start: 300_000, end: SEGMENT - 1 });
    expect(ranges.filter((range) => range.start === 0)).toHaveLength(1);
    for (let i = 1; i < progress.length; i += 1) {
      expect(progress[i]).toBeGreaterThanOrEqual(progress[i - 1]);
    }
  });

  test('分片连接连续失败后在重试预算内恢复', async () => {
    const size = 5 * SEGMENT;
    const binary = createBinary(size);
    const digest = sha512(binary);
    const dest = path.join(tmp, 'StarUp-26.12.4-win-x64.exe');
    let failuresLeft = 2;
    const fetchImpl: FetchLike = async (_url, init) => {
      const range = parseRange(init?.headers?.Range)!;
      if (range.start === SEGMENT && failuresLeft > 0) {
        failuresLeft -= 1;
        throw new Error('read ECONNRESET');
      }
      return rangedResponse(binary, range.start, range.end, size);
    };
    const result = await downloadUpdateAsset({
      url: URL,
      destPath: dest,
      expectedSize: size,
      expectedSha512: digest,
      fetchImpl,
      retry: { baseDelayMs: 1, maxDelayMs: 1, jitterMs: 0 },
    });
    expect(failuresLeft).toBe(0);
    expect(result.size).toBe(size);
    expect(fs.readFileSync(dest).equals(binary)).toBe(true);
  });

  test('分片响应停滞时按空闲超时中止本次请求并自动重试', async () => {
    const size = 5 * SEGMENT;
    const binary = createBinary(size);
    const digest = sha512(binary);
    const dest = path.join(tmp, 'StarUp-26.12.4-win-x64.exe');
    let stalled = false;
    const fetchImpl: FetchLike = async (_url, init) => {
      const range = parseRange(init?.headers?.Range)!;
      if (range.start === 0 && !stalled) {
        stalled = true;
        const signal = init?.signal;
        const body = (async function* () {
          await new Promise<void>((resolve) => {
            if (!signal || signal.aborted) {
              resolve();
              return;
            }
            signal.addEventListener('abort', () => resolve(), { once: true });
          });
          throw new Error('request aborted by idle timeout');
        })();
        return {
          ok: true,
          status: 206,
          headers: headersOf({ 'content-range': `bytes 0-${SEGMENT - 1}/${size}` }),
          body,
          text: async () => '',
          json: async () => ({}),
        };
      }
      return rangedResponse(binary, range.start, range.end, size);
    };
    const result = await downloadUpdateAsset({
      url: URL,
      destPath: dest,
      expectedSize: size,
      expectedSha512: digest,
      fetchImpl,
      idleTimeoutMs: 40,
      headersTimeoutMs: 2000,
      retry: { baseDelayMs: 1, maxDelayMs: 1, jitterMs: 0 },
    });
    expect(stalled).toBe(true);
    expect(result.size).toBe(size);
    expect(fs.readFileSync(dest).equals(binary)).toBe(true);
  });

  test('分片重试耗尽后保留 .part 与清单，之后只续传未完成分片', async () => {
    const size = 5 * SEGMENT;
    const binary = createBinary(size);
    const digest = sha512(binary);
    const dest = path.join(tmp, 'StarUp-26.12.4-win-x64.exe');
    let failTarget = true;
    const fetchImpl: FetchLike = async (_url, init) => {
      const range = parseRange(init?.headers?.Range)!;
      if (failTarget && range.start === 2 * SEGMENT) {
        // 稍晚于其他分片失败，确保其余分片先完成，结果不依赖调度时序。
        await new Promise((resolve) => setTimeout(resolve, 900));
        throw new Error('connection refused');
      }
      return rangedResponse(binary, range.start, range.end, size);
    };
    await expect(
      downloadUpdateAsset({
        url: URL,
        destPath: dest,
        expectedSize: size,
        expectedSha512: digest,
        fetchImpl,
        retry: { segmentAttempts: 2, baseDelayMs: 1, maxDelayMs: 1, jitterMs: 0 },
      })
    ).rejects.toMatchObject({ code: 'network' });
    expect(fs.existsSync(`${dest}.part`)).toBe(true);
    expect(fs.existsSync(`${dest}.part.json`)).toBe(true);
    expect(downloadedBytesForAsset(dest, size)).toBe(4 * SEGMENT);

    failTarget = false;
    const resumedRanges: Array<{ start: number; end: number }> = [];
    const resumeFetch: FetchLike = async (_url, init) => {
      const range = parseRange(init?.headers?.Range)!;
      resumedRanges.push(range);
      return rangedResponse(binary, range.start, range.end, size);
    };
    const result = await downloadUpdateAsset({
      url: URL,
      destPath: dest,
      expectedSize: size,
      expectedSha512: digest,
      fetchImpl: resumeFetch,
      retry: { baseDelayMs: 1, maxDelayMs: 1, jitterMs: 0 },
    });
    expect(result.size).toBe(size);
    expect(resumedRanges).toEqual([{ start: 2 * SEGMENT, end: 3 * SEGMENT - 1 }]);
    expect(fs.readFileSync(dest).equals(binary)).toBe(true);
  });

  test('分片 Content-Range 异常按可重试处理，下一次成功后完成下载', async () => {
    const size = 5 * SEGMENT;
    const binary = createBinary(size);
    const digest = sha512(binary);
    const dest = path.join(tmp, 'StarUp-26.12.4-win-x64.exe');
    let badOnce = false;
    const ranges: Array<{ start: number; end: number }> = [];
    const fetchImpl: FetchLike = async (_url, init) => {
      const range = parseRange(init?.headers?.Range)!;
      ranges.push(range);
      if (range.start === 0 && !badOnce) {
        badOnce = true;
        return {
          ok: true,
          status: 206,
          headers: headersOf({ 'content-range': `bytes 0-${SEGMENT - 64}/${size}` }),
          body: (async function* () {
            yield binary.subarray(0, 64);
          })(),
          text: async () => '',
          json: async () => ({}),
        };
      }
      return rangedResponse(binary, range.start, range.end, size);
    };
    const result = await downloadUpdateAsset({
      url: URL,
      destPath: dest,
      expectedSize: size,
      expectedSha512: digest,
      fetchImpl,
      retry: { baseDelayMs: 1, maxDelayMs: 1, jitterMs: 0 },
    });
    expect(result.size).toBe(size);
    expect(ranges.filter((range) => range.start === 0)).toHaveLength(2);
    expect(fs.readFileSync(dest).equals(binary)).toBe(true);
  });

  test('并发数按传输能力上限降为 6（Chromium 每 host 6 连接）', async () => {
    const size = 8 * SEGMENT;
    const binary = createBinary(size);
    const digest = sha512(binary);
    const dest = path.join(tmp, 'StarUp-26.12.4-win-x64.exe');
    let active = 0;
    let maxActive = 0;
    let requests = 0;
    const fetchImpl = (async (_url: string, init?: any) => {
      const range = parseRange(init?.headers?.Range)!;
      requests += 1;
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      const response = rangedResponse(binary, range.start, range.end, size);
      const inner = response.body;
      response.body = (async function* () {
        try {
          for await (const chunk of inner) yield chunk;
        } finally {
          active -= 1;
        }
      })();
      return response;
    }) as CapsFetch;
    fetchImpl.transportCaps = async () => ({
      kind: 'chromium',
      maxConnectionsPerHost: 6,
      honorsAbortSignal: true,
    });
    const result = await downloadUpdateAsset({
      url: URL,
      destPath: dest,
      expectedSize: size,
      expectedSha512: digest,
      fetchImpl,
    });
    expect(result.size).toBe(size);
    expect(requests).toBe(8);
    expect(maxActive).toBeLessThanOrEqual(6);
    expect(maxActive).toBeGreaterThanOrEqual(3);
    expect(fs.readFileSync(dest).equals(binary)).toBe(true);
  });

  test('传输不响应 AbortSignal 时按响应头超时竞速重试，晚到的响应体被立即 cancel', async () => {
    const size = 5 * SEGMENT;
    const binary = createBinary(size);
    const digest = sha512(binary);
    const dest = path.join(tmp, 'StarUp-26.12.4-win-x64.exe');
    let stalled = false;
    const cancels: number[] = [];
    const startZeroTimes: number[] = [];
    const fetchImpl = (async (_url: string, init?: any) => {
      const range = parseRange(init?.headers?.Range)!;
      if (range.start === 0) startZeroTimes.push(Date.now());
      if (range.start === 0 && !stalled) {
        stalled = true;
        // 不响应 signal：150ms 后才返回；超时竞速必须提前放弃，并在它晚到时立刻 cancel 响应体。
        await new Promise((resolve) => setTimeout(resolve, 150));
        return withCancel(rangedResponse(binary, range.start, range.end, size), () => cancels.push(1));
      }
      return rangedResponse(binary, range.start, range.end, size);
    }) as CapsFetch;
    fetchImpl.transportCaps = async () => ({
      kind: 'chromium',
      maxConnectionsPerHost: 6,
      honorsAbortSignal: false,
    });
    const result = await downloadUpdateAsset({
      url: URL,
      destPath: dest,
      expectedSize: size,
      expectedSha512: digest,
      fetchImpl,
      headersTimeoutMs: 30,
      idleTimeoutMs: 2000,
      retry: { baseDelayMs: 1, maxDelayMs: 1, jitterMs: 0 },
    });
    expect(result.size).toBe(size);
    expect(stalled).toBe(true);
    // 超时竞速后立刻重试：第二次请求必须在晚到的第一次响应（150ms）之前发出。
    expect(startZeroTimes).toHaveLength(2);
    expect(startZeroTimes[1] - startZeroTimes[0]).toBeLessThan(140);
    // 晚到的响应解析后立即 cancel 其响应体。
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(cancels.length).toBeGreaterThanOrEqual(1);
    expect(fs.readFileSync(dest).equals(binary)).toBe(true);
  });

  test('传输不响应 AbortSignal 时按空闲超时竞速重试并 cancel 卡住的响应体', async () => {
    const size = 5 * SEGMENT;
    const binary = createBinary(size);
    const digest = sha512(binary);
    const dest = path.join(tmp, 'StarUp-26.12.4-win-x64.exe');
    let stalled = false;
    let cancels = 0;
    const fetchImpl = (async (_url: string, init?: any) => {
      const range = parseRange(init?.headers?.Range)!;
      if (range.start === 0 && !stalled) {
        stalled = true;
        // 永不产出数据且不响应 signal：空闲超时必须靠竞速触达，离开时 cancel 释放连接。
        const stuck = (async function* () {
          await new Promise(() => undefined);
          yield Buffer.alloc(0);
        })();
        return withCancel(
          {
            ok: true,
            status: 206,
            headers: headersOf({ 'content-range': `bytes 0-${SEGMENT - 1}/${size}` }),
            body: stuck,
            text: async () => '',
            json: async () => ({}),
          },
          () => {
            cancels += 1;
          }
        );
      }
      return rangedResponse(binary, range.start, range.end, size);
    }) as CapsFetch;
    fetchImpl.transportCaps = async () => ({
      kind: 'chromium',
      maxConnectionsPerHost: 6,
      honorsAbortSignal: false,
    });
    const result = await downloadUpdateAsset({
      url: URL,
      destPath: dest,
      expectedSize: size,
      expectedSha512: digest,
      fetchImpl,
      headersTimeoutMs: 2000,
      idleTimeoutMs: 30,
      retry: { baseDelayMs: 1, maxDelayMs: 1, jitterMs: 0 },
    });
    expect(result.size).toBe(size);
    expect(stalled).toBe(true);
    expect(cancels).toBe(1);
    expect(fs.readFileSync(dest).equals(binary)).toBe(true);
  });

  test('首片 0 字节断流切换备选传输立即重试，只切换一次且切换后不再切回', async () => {
    const size = 5 * SEGMENT;
    const binary = createBinary(size);
    const digest = sha512(binary);
    const dest = path.join(tmp, 'StarUp-26.12.4-win-x64.exe');
    let primaryStartZero = 0;
    let alternateStartZero = 0;
    let primaryTotal = 0;
    let alternateTotal = 0;
    const probes: string[] = [];
    const primary = (async (_url: string, init?: any) => {
      const range = parseRange(init?.headers?.Range)!;
      primaryTotal += 1;
      if (range.start === 0) {
        primaryStartZero += 1;
        throw new Error('fetch failed: socket hang up');
      }
      return rangedResponse(binary, range.start, range.end, size);
    }) as CapsFetch;
    primary.transportCaps = async () => {
      probes.push('primary');
      return { kind: 'node', maxConnectionsPerHost: 8, honorsAbortSignal: true };
    };
    const alternate = (async (_url: string, init?: any) => {
      const range = parseRange(init?.headers?.Range)!;
      alternateTotal += 1;
      if (range.start === 0) {
        alternateStartZero += 1;
        // 切换后的首次尝试也 0 字节断流：已切换过，不允许再切回原传输。
        if (alternateStartZero === 1) throw new Error('fetch failed: reset');
      }
      return rangedResponse(binary, range.start, range.end, size);
    }) as CapsFetch;
    alternate.transportCaps = async () => {
      probes.push('alternate');
      return { kind: 'chromium', maxConnectionsPerHost: 6, honorsAbortSignal: false };
    };
    primary.alternates = [alternate];
    const result = await downloadUpdateAsset({
      url: URL,
      destPath: dest,
      expectedSize: size,
      expectedSha512: digest,
      fetchImpl: primary,
      retry: { baseDelayMs: 30, maxDelayMs: 30, jitterMs: 0 },
    });
    expect(result.size).toBe(size);
    expect(primaryStartZero).toBe(1);
    expect(alternateStartZero).toBe(2);
    expect(primaryTotal).toBe(5);
    expect(alternateTotal).toBe(2);
    expect(probes).toEqual(['primary', 'alternate']);
    expect(fs.readFileSync(dest).equals(binary)).toBe(true);
  });

  test('单流失败分支都会 cancel 未读完的响应体（416、非 2xx、超限、读流失败）', async () => {
    const size = SEGMENT;
    const binary = createBinary(size);
    const digest = sha512(binary);
    const cases: Array<{ name: string; code: string; build: (onCancel: () => void) => FetchResponseLike }> = [
      {
        name: '416',
        code: 'network',
        build: (onCancel) =>
          withCancel(
            {
              ok: false,
              status: 416,
              headers: headersOf({}),
              body: (async function* () {})(),
              text: async () => '',
              json: async () => ({}),
            },
            onCancel
          ),
      },
      {
        name: '403',
        code: 'network',
        build: (onCancel) =>
          withCancel(
            {
              ok: false,
              status: 403,
              headers: headersOf({}),
              body: (async function* () {})(),
              text: async () => '',
              json: async () => ({}),
            },
            onCancel
          ),
      },
      {
        name: 'over-limit',
        code: 'asset',
        build: (onCancel) =>
          withCancel(
            {
              ok: true,
              status: 200,
              headers: headersOf({ 'content-length': String(size + 10) }),
              body: (async function* () {
                yield Buffer.concat([binary, Buffer.alloc(10)]);
              })(),
              text: async () => '',
              json: async () => ({}),
            },
            onCancel
          ),
      },
      {
        name: 'stream-error',
        code: 'network',
        build: (onCancel) =>
          withCancel(
            {
              ok: true,
              status: 200,
              headers: headersOf({ 'content-length': String(size) }),
              body: (async function* () {
                yield binary.subarray(0, 1024);
                throw new Error('socket hang up');
              })(),
              text: async () => '',
              json: async () => ({}),
            },
            onCancel
          ),
      },
    ];
    for (const item of cases) {
      const dest = path.join(tmp, `single-${item.name}.exe`);
      let cancels = 0;
      const fetchImpl: FetchLike = async () =>
        item.build(() => {
          cancels += 1;
        });
      await expect(
        downloadUpdateAsset({
          url: URL,
          destPath: dest,
          expectedSize: size,
          expectedSha512: digest,
          fetchImpl,
          retry: { streamAttempts: 1, baseDelayMs: 1, maxDelayMs: 1, jitterMs: 0 },
        })
      ).rejects.toMatchObject({ code: item.code });
      expect({ name: item.name, cancels }).toEqual({ name: item.name, cancels: 1 });
    }
  });

  test('分片失败分支都会 cancel 未读完或异常响应体（404、416、range 异常、断流、未收全）', async () => {
    const size = 5 * SEGMENT;
    const binary = createBinary(size);
    const digest = sha512(binary);
    const scenarios: Array<{
      name: string;
      expectCode?: string;
      build: (onCancel: () => void) => FetchResponseLike;
    }> = [
      {
        name: '404',
        expectCode: 'network',
        build: (onCancel) =>
          withCancel(
            {
              ok: false,
              status: 404,
              headers: headersOf({}),
              body: (async function* () {})(),
              text: async () => '',
              json: async () => ({}),
            },
            onCancel
          ),
      },
      {
        name: '416',
        expectCode: 'network',
        build: (onCancel) =>
          withCancel(
            {
              ok: false,
              status: 416,
              headers: headersOf({}),
              body: (async function* () {})(),
              text: async () => '',
              json: async () => ({}),
            },
            onCancel
          ),
      },
      {
        name: 'range',
        build: (onCancel) =>
          withCancel(
            {
              ok: true,
              status: 206,
              headers: headersOf({ 'content-range': `bytes 0-${SEGMENT - 64}/${size}` }),
              body: (async function* () {
                yield binary.subarray(0, 64);
              })(),
              text: async () => '',
              json: async () => ({}),
            },
            onCancel
          ),
      },
      {
        name: '中断',
        build: (onCancel) =>
          withCancel(
            {
              ok: true,
              status: 206,
              headers: headersOf({ 'content-range': `bytes 0-${SEGMENT - 1}/${size}` }),
              body: (async function* () {
                yield binary.subarray(0, 300_000);
                throw new Error('socket hang up');
              })(),
              text: async () => '',
              json: async () => ({}),
            },
            onCancel
          ),
      },
      {
        name: '未收全',
        build: (onCancel) =>
          withCancel(
            {
              ok: true,
              status: 206,
              headers: headersOf({ 'content-range': `bytes 0-${SEGMENT - 1}/${size}` }),
              body: (async function* () {
                yield binary.subarray(0, 300_000);
              })(),
              text: async () => '',
              json: async () => ({}),
            },
            onCancel
          ),
      },
    ];
    for (const scenario of scenarios) {
      const dest = path.join(tmp, `seg-${scenario.name}.exe`);
      let anomalies = 0;
      let cancels = 0;
      const fetchImpl: FetchLike = async (_url, init) => {
        const range = parseRange(init?.headers?.Range)!;
        if (range.start === 0 && anomalies === 0) {
          anomalies += 1;
          return scenario.build(() => {
            cancels += 1;
          });
        }
        return rangedResponse(binary, range.start, range.end, size);
      };
      const promise = downloadUpdateAsset({
        url: URL,
        destPath: dest,
        expectedSize: size,
        expectedSha512: digest,
        fetchImpl,
        retry: { baseDelayMs: 1, maxDelayMs: 1, jitterMs: 0 },
      });
      if (scenario.expectCode) {
        await expect(promise).rejects.toMatchObject({ code: scenario.expectCode });
      } else {
        const result = await promise;
        expect(result.size).toBe(size);
        expect(fs.readFileSync(dest).equals(binary)).toBe(true);
      }
      expect({ name: scenario.name, anomalies, cancels }).toEqual({
        name: scenario.name,
        anomalies: 1,
        cancels: 1,
      });
    }
  });

});

