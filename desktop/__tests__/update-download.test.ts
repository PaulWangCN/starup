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

});
