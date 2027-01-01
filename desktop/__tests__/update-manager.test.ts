/**
 * 更新状态机测试：检查更新、用户确认后下载、暂停与跨重启续传、完整性校验、安装失败恢复，
 * 以及 Windows 静默安装与 macOS 引导式/自助替换两种安装计划。全部离线运行。
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { UpdateManager, type UpdateManagerOptions } from '../update-manager';
import {
  assetNameForTarget,
  expectedAssetUrl,
  manifestNameForPlatform,
  type FetchLike,
  type FetchResponseLike,
  type UpdateInstallPlan,
  type UpdateState,
} from '../updater';

jest.setTimeout(20000);

const API_BASE = 'https://api.github.test';
const DOWNLOAD_BASE = 'https://downloads.github.test/starup/releases';
const RELEASES_URL = 'https://github.com/owner/starup/releases';
const REPO = 'owner/starup';

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

class TestResponse implements FetchResponseLike {
  ok: boolean;
  status: number;
  headers: { get(name: string): string | null };
  body: any;
  private readonly textValue: string;

  constructor(status: number, textValue: string, body: any, headers: Record<string, string> = {}) {
    this.status = status;
    this.ok = status >= 200 && status < 300;
    this.textValue = textValue;
    this.body = body;
    const normalized: Record<string, string> = {};
    for (const [key, value] of Object.entries(headers)) normalized[key.toLowerCase()] = value;
    this.headers = { get: (name: string) => normalized[String(name).toLowerCase()] ?? null };
  }

  async text(): Promise<string> {
    return this.textValue;
  }

  async json(): Promise<any> {
    return JSON.parse(this.textValue);
  }
}

function sha512(data: Buffer): string {
  return crypto.createHash('sha512').update(data).digest('base64');
}

function createBinary(size: number): Buffer {
  const buffer = Buffer.alloc(size);
  for (let i = 0; i < size; i++) buffer[i] = (i * 17 + (i >> 9) * 29 + 11) & 0xff;
  return buffer;
}

type DownloadMode = 'normal' | 'corrupt' | 'delayed' | 'fail' | 'truncated';

class UpdateFixture {
  readonly apiBase = API_BASE;
  readonly downloadBase = DOWNLOAD_BASE;
  readonly releasesUrl = RELEASES_URL;
  readonly repo = REPO;
  readonly platform: string;
  readonly arch: string;
  readonly version: string;
  readonly tag: string;
  readonly binary: Buffer;
  readonly digest: string;
  readonly assetName: string;
  readonly manifestName: string | null;

  omitManifestEntry = false;
  failApi = false;
  /** 模拟 GitHub API 限流：非 0 时 Releases API 返回该 HTTP 状态码。 */
  apiStatus = 0;
  /** 是否让 `${releasesUrl}.atom` 返回有效 Atom 订阅（默认关闭，保持旧测试的离线语义）。 */
  atomEnabled = false;
  failAtom = false;
  atomStatus = 200;
  /** 额外模拟只存在于 Atom 订阅、尚未发布 Release 的 tag（其 latest*.yml 会 404）。 */
  atomExtraTags: string[] = [];
  /** 模拟所有版本的更新清单都不存在（404）。 */
  manifestMissing = false;
  /** 额外模拟前 N 次下载请求建立连接失败（用于测试自动重连）。 */
  failDownloadTimes = 0;
  downloadMode: DownloadMode = 'normal';
  chunkDelayMs = 30;
  readonly calls: Array<{ url: string; range?: string }> = [];
  readonly fetchImpl: FetchLike;

  constructor(options: { platform?: string; arch?: string; version?: string; binarySize?: number } = {}) {
    this.platform = options.platform ?? 'win32';
    this.arch = options.arch ?? 'x64';
    this.version = options.version ?? '26.12.2';
    this.tag = `v${this.version}`;
    this.binary = createBinary(options.binarySize ?? 256 * 1024);
    this.digest = sha512(this.binary);
    this.assetName =
      assetNameForTarget(this.version, this.platform, this.arch) ??
      `StarUp-${this.version}-${this.platform}-${this.arch}.bin`;
    this.manifestName = manifestNameForPlatform(this.platform);
    this.fetchImpl = async (url, init) => this.fetch(url, init);
  }

  private manifestText(assetName: string): string {
    return [
      `version: '${this.version}'`,
      'files:',
      `  - url: ${assetName}`,
      `    sha512: '${this.digest}'`,
      `    size: ${this.binary.length}`,
      `path: ${assetName}`,
      `sha512: '${this.digest}'`,
      '',
    ].join('\n');
  }

  private releasesPayload(): unknown[] {
    const assets: any[] = [];
    if (this.manifestName) assets.push({ name: this.manifestName, size: 512 });
    assets.push({ name: this.assetName, size: this.binary.length });
    return [
      {
        tag_name: this.tag,
        name: `StarUp ${this.version}`,
        body: `## StarUp ${this.version}\n\n- 桌面端更新体验优化`,
        html_url: `${RELEASES_URL}/tag/${this.tag}`,
        published_at: '2026-12-20T08:00:00Z',
        draft: false,
        prerelease: false,
        assets,
      },
    ];
  }

  private atomFeed(): string {
    const extraEntries = this.atomExtraTags
      .map((tag) =>
        [
          '  <entry>',
          `    <id>tag:github.com,2008:Repository/1/${tag}</id>`,
          '    <updated>2026-12-21T08:00:00Z</updated>',
          `    <link rel="alternate" type="text/html" href="${RELEASES_URL}/tag/${tag}"/>`,
          `    <title>${tag}</title>`,
          `    <content type="html">&lt;p&gt;chore(release): ${tag}&lt;/p&gt;</content>`,
          '  </entry>',
        ].join('\n')
      )
      .join('\n');
    const releaseEntries = (this.releasesPayload() as any[])
      .map((release) => {
        const body = String(release.body || '')
          .replace(/&/g, '&amp;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;');
        return [
          '  <entry>',
          `    <id>tag:github.com,2008:Repository/1/${release.tag_name}</id>`,
          `    <updated>${release.published_at}</updated>`,
          `    <link rel="alternate" type="text/html" href="${release.html_url}"/>`,
          `    <title>${release.name}</title>`,
          `    <content type="html">${body}</content>`,
          '  </entry>',
        ].join('\n');
      })
      .join('\n');
    const entries = [extraEntries, releaseEntries].filter(Boolean).join('\n');
    return [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<feed xmlns="http://www.w3.org/2005/Atom">',
      '  <id>tag:github.com,2008:https://github.com/owner/starup/releases</id>',
      '  <title>Release notes from starup</title>',
      entries,
      '</feed>',
    ].join('\n');
  }

  private async fetch(url: string, init?: { headers?: Record<string, string>; signal?: AbortSignal }): Promise<FetchResponseLike> {
    this.calls.push({ url, range: init?.headers?.Range });
    if (url === `${API_BASE}/repos/${REPO}/releases?per_page=30`) {
      if (this.failApi) throw new Error('getaddrinfo ENOTFOUND api.github.test');
      if (this.apiStatus && this.apiStatus !== 200) {
        return new TestResponse(
          this.apiStatus,
          JSON.stringify({ message: 'API rate limit exceeded' }),
          null,
          { 'content-type': 'application/json' }
        );
      }
      return new TestResponse(200, JSON.stringify(this.releasesPayload()), null, { 'content-type': 'application/json' });
    }
    if (url === `${RELEASES_URL}.atom`) {
      if (!this.atomEnabled) return new TestResponse(404, 'not found', null);
      if (this.failAtom) throw new Error('getaddrinfo github.test');
      if (this.atomStatus !== 200) return new TestResponse(this.atomStatus, 'atom error', null);
      return new TestResponse(200, this.atomFeed(), null, { 'content-type': 'application/atom+xml' });
    }
    if (!this.manifestMissing && this.manifestName && url === expectedAssetUrl(DOWNLOAD_BASE, this.tag, this.manifestName)) {
      const listed = this.omitManifestEntry ? 'StarUp-26.12.2-win-arm64-setup.exe' : this.assetName;
      return new TestResponse(200, this.manifestText(listed), null);
    }
    if (url === expectedAssetUrl(DOWNLOAD_BASE, this.tag, this.assetName)) {
      return this.downloadResponse(init);
    }
    return new TestResponse(404, 'not found', null);
  }

  private downloadResponse(init?: { headers?: Record<string, string>; signal?: AbortSignal }): FetchResponseLike {
    if (this.downloadMode === 'fail') throw new Error('socket hang up');
    if (this.failDownloadTimes > 0) {
      this.failDownloadTimes -= 1;
      throw new Error('socket hang up');
    }
    const range = init?.headers?.Range;
    let start = 0;
    if (range) {
      const match = /^bytes=(\d+)-$/.exec(range);
      if (!match) return new TestResponse(400, 'bad range', null);
      start = Number(match[1]);
    }
    if (start > this.binary.length) return new TestResponse(416, '', null);

    if (this.downloadMode === 'delayed') {
      const chunkSize = 32 * 1024;
      const chunks: Buffer[] = [];
      for (let offset = start; offset < this.binary.length; offset += chunkSize) {
        chunks.push(this.binary.subarray(offset, Math.min(this.binary.length, offset + chunkSize)));
      }
      const signal = init?.signal;
      const body = (async function* () {
        for (const chunk of chunks) {
          await delay(30);
          if (signal?.aborted) {
            const err = new Error('The operation was aborted');
            err.name = 'AbortError';
            throw err;
          }
          yield chunk;
        }
      })();
      const headers: Record<string, string> = start > 0 ? { 'content-range': `bytes ${start}-${this.binary.length - 1}/${this.binary.length}` } : {};
      return new TestResponse(start > 0 ? 206 : 200, '', body, headers);
    }

    if (this.downloadMode === 'truncated') {
      // 模拟连接中断：只发一半数据就结束响应（保留 .part 供续传）。
      const halfBytes = Math.floor(this.binary.length / 2);
      const truncatedBytes = this.binary.subarray(0, halfBytes);
      const truncatedBody = (async function* () {
        yield truncatedBytes;
      })();
      return new TestResponse(200, '', truncatedBody, { 'content-length': String(this.binary.length) });
    }

    let payload = this.binary;
    if (this.downloadMode === 'corrupt') {
      payload = Buffer.from(this.binary);
      payload[0] ^= 0xff;
    }
    if (start > 0) {
      return new TestResponse(206, '', (async function* () { yield payload.subarray(start); })(), {
        'content-range': `bytes ${start}-${payload.length - 1}/${payload.length}`,
      });
    }
    const half = Math.floor(payload.length / 2);
    const body = (async function* () {
      yield payload.subarray(0, half);
      yield payload.subarray(half);
    })();
    return new TestResponse(200, '', body, { 'content-length': String(payload.length) });
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('waitFor timed out');
    await delay(10);
  }
}

function buildManager(fx: UpdateFixture, updateDir: string, overrides: Partial<UpdateManagerOptions> = {}) {
  const states: UpdateState[] = [];
  const defaultInstall = jest.fn(async (_plan: UpdateInstallPlan) => ({ action: 'restarting' as const }));
  const performInstall = (overrides.performInstall ?? defaultInstall) as unknown as jest.Mock;
  const manager = new UpdateManager({
    currentVersion: '26.12.1',
    platform: fx.platform,
    arch: fx.arch,
    repo: fx.repo,
    apiBase: fx.apiBase,
    releasesUrl: fx.releasesUrl,
    downloadBase: fx.downloadBase,
    updateDir,
    fetchImpl: fx.fetchImpl,
    timeoutMs: 5000,
    onState: (state) => states.push(state),
    ...overrides,
    performInstall,
  });
  return { manager, states, performInstall };
}

describe('desktop update manager', () => {
  let tmpRoot = '';

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'starup-update-manager-'));
  });

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  function makeUpdateDir(name = 'updates'): string {
    return path.join(tmpRoot, name);
  }

  test('checks, downloads, verifies and installs a Windows update, then recovers ready state after restart', async () => {
    const fx = new UpdateFixture();
    const updateDir = makeUpdateDir();
    const { manager, states, performInstall } = buildManager(fx, updateDir);

    const checked = await manager.checkForUpdates({ manual: true });
    expect(checked).toMatchObject({
      phase: 'available',
      currentVersion: '26.12.1',
      latestVersion: '26.12.2',
      releaseName: 'StarUp 26.12.2',
      assetName: 'StarUp-26.12.2-win-x64-setup.exe',
      assetSize: fx.binary.length,
      sha512: fx.digest,
      installMode: 'silent',
      canInstall: false,
      supportsAutoUpdate: true,
    });
    expect(checked.releaseUrl).toBe(`${RELEASES_URL}/tag/v26.12.2`);
    expect(checked.releaseNotes).toContain('- 桌面端更新体验优化');
    expect(manager.getPendingInfo()).toMatchObject({ version: '26.12.2', ready: false });
    expect(fs.existsSync(path.join(updateDir, 'pending.json'))).toBe(true);

    const ready = await manager.startDownload();
    expect(ready.phase).toBe('ready');
    expect(ready.percent).toBe(100);
    expect(ready.downloadedBytes).toBe(fx.binary.length);
    expect(ready.canInstall).toBe(true);
    expect(ready.canPause).toBe(false);
    expect(ready.canResume).toBe(false);
    const info = manager.getPendingInfo()!;
    expect(info.ready).toBe(true);
    expect(fs.readFileSync(info.filePath).equals(fx.binary)).toBe(true);
    expect(fs.existsSync(`${info.filePath}.part`)).toBe(false);
    const phases = states.map((state) => state.phase);
    expect(phases).toEqual(expect.arrayContaining(['checking', 'available', 'downloading', 'verifying', 'ready']));

    const applied = await manager.applyUpdate();
    expect(applied).toEqual({ ok: true, action: 'restarting' });
    expect(performInstall).toHaveBeenCalledTimes(1);
    expect(performInstall).toHaveBeenCalledWith({
      mode: 'silent',
      filePath: info.filePath,
      version: '26.12.2',
      assetName: 'StarUp-26.12.2-win-x64-setup.exe',
    });
    expect(manager.getState()).toMatchObject({ phase: 'installing', canInstall: false, canPause: false });

    const restarted = buildManager(fx, updateDir);
    expect(restarted.manager.getState()).toMatchObject({
      phase: 'ready',
      latestVersion: '26.12.2',
      downloadedBytes: fx.binary.length,
      percent: 100,
      installMode: 'silent',
      canInstall: true,
      supportsAutoUpdate: true,
    });
    expect(restarted.manager.getPendingInfo()).toMatchObject({ version: '26.12.2', ready: true });
  });

  test('发现新版本后不会自动下载，只有用户显式 startDownload 才进入 downloading', async () => {
    const fx = new UpdateFixture();
    const updateDir = makeUpdateDir('manual-confirm');
    const { manager } = buildManager(fx, updateDir);
    const assetUrl = expectedAssetUrl(DOWNLOAD_BASE, fx.tag, fx.assetName);

    const checked = await manager.checkForUpdates({ manual: true });
    expect(checked.phase).toBe('available');
    expect(checked.downloadedBytes).toBe(0);
    expect(checked.readyAt).toBeUndefined();
    expect(fx.calls.some((call) => call.url === assetUrl)).toBe(false);

    // 等待超过原先的自动下载延迟（450ms），状态与网络请求都必须保持不变。
    await delay(700);
    const idle = manager.getState();
    expect(idle.phase).toBe('available');
    expect(idle.downloadedBytes).toBe(0);
    expect(idle.percent).toBe(0);
    expect(idle.readyAt).toBeUndefined();
    expect(fx.calls.some((call) => call.url === assetUrl)).toBe(false);
    expect(fs.existsSync(path.join(updateDir, `${fx.assetName}.part`))).toBe(false);
    expect(fs.existsSync(path.join(updateDir, fx.assetName))).toBe(false);

    const ready = await manager.startDownload();
    expect(ready.phase).toBe('ready');
    expect(ready.percent).toBe(100);
    expect(typeof ready.readyAt).toBe('number');
    expect(fs.readFileSync(path.join(updateDir, fx.assetName)).equals(fx.binary)).toBe(true);
  });

  test('存在未下完的断点时重新检查停在 paused，不会自动续传，只有显式下载才继续', async () => {
    const fx = new UpdateFixture();
    const updateDir = makeUpdateDir('paused-no-resume');
    const { manager } = buildManager(fx, updateDir, {
      downloadRetry: { streamAttempts: 1, baseDelayMs: 1, maxDelayMs: 1, jitterMs: 0 },
      networkRetryDelaysMs: [],
    });
    const assetUrl = expectedAssetUrl(DOWNLOAD_BASE, fx.tag, fx.assetName);
    const downloadCalls = () => fx.calls.filter((call) => call.url === assetUrl).length;
    await manager.checkForUpdates({ manual: true });

    fx.downloadMode = 'truncated';
    const failed = await manager.startDownload();
    const partial = failed.downloadedBytes;
    expect(failed.phase).toBe('error');
    expect(failed.errorCode).toBe('network');
    expect(failed.canResume).toBe(true);
    expect(partial).toBe(Math.floor(fx.binary.length / 2));
    expect(fs.existsSync(path.join(updateDir, `${fx.assetName}.part`))).toBe(true);

    fx.downloadMode = 'normal';
    const rechecked = await manager.checkForUpdates({ manual: true });
    expect(rechecked.phase).toBe('paused');
    expect(rechecked.latestVersion).toBe('26.12.2');
    expect(rechecked.downloadedBytes).toBe(partial);
    expect(rechecked.canResume).toBe(true);
    expect(rechecked.readyAt).toBeUndefined();
    expect(downloadCalls()).toBe(1);

    // 等待超过原先的自动下载延迟（450ms），断点文件不得被自动续传。
    await delay(700);
    const stillPaused = manager.getState();
    expect(stillPaused.phase).toBe('paused');
    expect(stillPaused.downloadedBytes).toBe(partial);
    expect(stillPaused.readyAt).toBeUndefined();
    expect(downloadCalls()).toBe(1);

    const resumed = await manager.startDownload();
    expect(resumed.phase).toBe('ready');
    expect(resumed.percent).toBe(100);
    expect(resumed.downloadedBytes).toBe(fx.binary.length);
    expect(fs.readFileSync(path.join(updateDir, fx.assetName)).equals(fx.binary)).toBe(true);
    const ranges = fx.calls.filter((call) => call.url === assetUrl && call.range);
    expect(ranges).toHaveLength(1);
    expect(ranges[0].range).toBe(`bytes=${partial}-`);
  });

  test('reports up-to-date correctly and surfaces API failures as recoverable error states', async () => {
    const currentFx = new UpdateFixture({ version: '26.12.2' });
    const upToDate = buildManager(currentFx, makeUpdateDir('current'), { currentVersion: '26.12.2' });
    const state = await upToDate.manager.checkForUpdates({ manual: true });
    expect(state).toMatchObject({ phase: 'up-to-date', canInstall: false, canPause: false });
    expect(state.latestVersion).toBeUndefined();
    expect(typeof state.checkedAt).toBe('number');
    expect(fs.existsSync(path.join(makeUpdateDir('current'), 'pending.json'))).toBe(false);

    const fx = new UpdateFixture();
    fx.failApi = true;
    const { manager } = buildManager(fx, makeUpdateDir('offline'));
    const failed = await manager.checkForUpdates({ manual: true });
    expect(failed.phase).toBe('error');
    expect(failed.errorCode).toBe('network');
    expect(failed.error).toContain('检查更新失败');
    expect(failed.latestVersion).toBeUndefined();

    fx.failApi = false;
    const retried = await manager.checkForUpdates({ manual: true });
    expect(retried.phase).toBe('available');
    expect(retried.latestVersion).toBe('26.12.2');
    expect(retried.error).toBeUndefined();
  });

  test('falls back to the Releases Atom feed when the GitHub API is rate limited (HTTP 403)', async () => {
    const fx = new UpdateFixture();
    fx.apiStatus = 403;
    fx.atomEnabled = true;
    const updateDir = makeUpdateDir('atom-fallback');
    const { manager } = buildManager(fx, updateDir);

    const checked = await manager.checkForUpdates({ manual: true });
    expect(checked.phase).toBe('available');
    expect(checked.latestVersion).toBe('26.12.2');
    expect(checked.releaseName).toBe('StarUp 26.12.2');
    expect(checked.assetName).toBe(fx.assetName);
    expect(checked.assetSize).toBe(fx.binary.length);
    expect(checked.sha512).toBe(fx.digest);
    expect(checked.error).toBeUndefined();
    expect(checked.releaseNotes).toContain('桌面端更新体验优化');
    expect(fx.calls.some((call) => call.url === `${API_BASE}/repos/${REPO}/releases?per_page=30`)).toBe(true);
    expect(fx.calls.some((call) => call.url === `${RELEASES_URL}.atom`)).toBe(true);

    // 回退成功时后续下载、校验与安装流程照常。
    const ready = await manager.startDownload();
    expect(ready.phase).toBe('ready');
    expect(ready.canInstall).toBe(true);
    expect(ready.sha512).toBe(fx.digest);
  });

  test('keeps manifest validation in the Atom fallback path', async () => {
    const fx = new UpdateFixture();
    fx.apiStatus = 429;
    fx.atomEnabled = true;
    fx.omitManifestEntry = true;
    const { manager } = buildManager(fx, makeUpdateDir('atom-fallback-missing'));
    const checked = await manager.checkForUpdates({ manual: true });
    expect(checked.phase).toBe('available');
    expect(checked.latestVersion).toBe('26.12.2');
    expect(checked.supportsAutoUpdate).toBe(false);
    expect(checked.canInstall).toBe(false);
    expect(checked.notice).toContain('此设备的安装包');
    expect(manager.getPendingInfo()).toBeNull();
  });

  test('Atom 回退跳过只有 tag 尚无 Release 的条目（清单 404），继续找到下一个可用版本', async () => {
    const fx = new UpdateFixture();
    fx.apiStatus = 403;
    fx.atomEnabled = true;
    fx.atomExtraTags = ['v26.12.9'];
    const { manager } = buildManager(fx, makeUpdateDir('atom-skip-unreleased-tag'));
    const checked = await manager.checkForUpdates({ manual: true });
    expect(checked.phase).toBe('available');
    expect(checked.latestVersion).toBe('26.12.2');
    expect(checked.assetName).toBe(fx.assetName);
    expect(checked.error).toBeUndefined();
    expect(fx.calls.some((call) => call.url === expectedAssetUrl(DOWNLOAD_BASE, 'v26.12.9', fx.manifestName!))).toBe(
      true
    );
    expect(fx.calls.some((call) => call.url === expectedAssetUrl(DOWNLOAD_BASE, fx.tag, fx.manifestName!))).toBe(true);
  });

  test('Atom 回退里所有候选都没有发布清单时视为已是最新，而不是报错', async () => {
    const fx = new UpdateFixture();
    fx.apiStatus = 403;
    fx.atomEnabled = true;
    fx.atomExtraTags = ['v26.12.9', 'v26.12.8'];
    // 当前 fixture 的真实 Release v26.12.2 也模拟为未发布（清单 404），使全部候选都被跳过
    fx.manifestMissing = true;
    const { manager } = buildManager(fx, makeUpdateDir('atom-all-unreleased'));
    const checked = await manager.checkForUpdates({ manual: true });
    expect(checked.phase).toBe('up-to-date');
    expect(checked.error).toBeUndefined();
  });

  test('reports a clear rate-limit error when both API and Atom fallback fail', async () => {
    const fx = new UpdateFixture();
    fx.apiStatus = 403;
    fx.atomEnabled = true;
    fx.atomStatus = 503;
    const { manager } = buildManager(fx, makeUpdateDir('both-fail'));
    const failed = await manager.checkForUpdates({ manual: true });
    expect(failed.phase).toBe('error');
    expect(failed.errorCode).toBe('network');
    expect(failed.error).toContain('HTTP 403');
    expect(failed.error).toContain('HTTP 503');
    expect(failed.error).toContain('限流');
    expect(failed.error).toContain('请稍后重试');
    expect(failed.latestVersion).toBeUndefined();

    const networkFx = new UpdateFixture();
    networkFx.failApi = true;
    networkFx.atomEnabled = true;
    networkFx.failAtom = true;
    const network = buildManager(networkFx, makeUpdateDir('both-network-fail'));
    const offline = await network.manager.checkForUpdates({ manual: true });
    expect(offline.phase).toBe('error');
    expect(offline.errorCode).toBe('network');
    expect(offline.error).toContain('检查更新失败');
    expect(offline.error).toContain('备用更新源');
  });

  test('falls back to manual download when assets are missing or the platform is unsupported', async () => {
    const fx = new UpdateFixture();
    fx.omitManifestEntry = true;
    const { manager } = buildManager(fx, makeUpdateDir());
    const fallback = await manager.checkForUpdates({ manual: true });
    expect(fallback.phase).toBe('available');
    expect(fallback.latestVersion).toBe('26.12.2');
    expect(fallback.supportsAutoUpdate).toBe(false);
    expect(fallback.canInstall).toBe(false);
    expect(fallback.installMode).toBe('none');
    expect(fallback.notice).toContain('此设备的安装包');
    expect(manager.getPendingInfo()).toBeNull();
    const callsBefore = fx.calls.length;
    const noDownload = await manager.startDownload();
    expect(noDownload.phase).toBe('available');
    expect(fx.calls.length).toBe(callsBefore);

    const linuxFx = new UpdateFixture({ platform: 'linux', arch: 'x64' });
    const linux = buildManager(linuxFx, makeUpdateDir('linux'));
    const unsupported = await linux.manager.checkForUpdates({ manual: true });
    expect(unsupported.phase).toBe('available');
    expect(unsupported.supportsAutoUpdate).toBe(false);
    expect(unsupported.canInstall).toBe(false);
    expect(unsupported.notice).toContain('暂不支持应用内更新');
  });

  test('deletes a corrupted package after an integrity failure and succeeds on retry', async () => {
    const fx = new UpdateFixture();
    const updateDir = makeUpdateDir();
    fx.downloadMode = 'corrupt';
    const { manager, states, performInstall } = buildManager(fx, updateDir);
    await manager.checkForUpdates({ manual: true });
    const failed = await manager.startDownload();
    expect(failed.phase).toBe('error');
    expect(failed.errorCode).toBe('integrity');
    expect(failed.error).toContain('完整性校验失败');
    expect(failed.canInstall).toBe(false);
    expect(failed.canResume).toBe(false);
    const info = manager.getPendingInfo()!;
    expect(info.ready).toBe(false);
    expect(fs.existsSync(info.filePath)).toBe(false);
    expect(fs.existsSync(`${info.filePath}.part`)).toBe(false);
    expect(states.some((state) => state.phase === 'error' && state.errorCode === 'integrity')).toBe(true);

    fx.downloadMode = 'normal';
    const ready = await manager.startDownload();
    expect(ready.phase).toBe('ready');
    expect(fs.readFileSync(info.filePath).equals(fx.binary)).toBe(true);
    const applied = await manager.applyUpdate();
    expect(applied).toEqual({ ok: true, action: 'restarting' });
    expect(performInstall).toHaveBeenCalledTimes(1);
  });

  test('pauses with a partial file, persists across restart, and resumes with HTTP Range', async () => {
    const fx = new UpdateFixture();
    fx.downloadMode = 'delayed';
    const updateDir = makeUpdateDir();
    const { manager } = buildManager(fx, updateDir);
    await manager.checkForUpdates({ manual: true });

    const running = manager.startDownload();
    await waitFor(() => {
      const state = manager.getState();
      return state.phase === 'downloading' && state.downloadedBytes > 0 && state.downloadedBytes < fx.binary.length;
    });
    const paused = await manager.pauseDownload();
    await running;
    expect(paused.phase).toBe('paused');
    expect(paused.canResume).toBe(true);
    expect(paused.canPause).toBe(false);
    expect(paused.downloadedBytes).toBeGreaterThan(0);
    expect(paused.downloadedBytes).toBeLessThan(fx.binary.length);
    expect(paused.error).toBeUndefined();
    const filePath = path.join(updateDir, 'StarUp-26.12.2-win-x64-setup.exe');
    expect(fs.existsSync(filePath)).toBe(false);
    expect(fs.statSync(`${filePath}.part`).size).toBe(paused.downloadedBytes);

    const restarted = buildManager(fx, updateDir);
    const restored = restarted.manager.getState();
    expect(restored).toMatchObject({
      phase: 'paused',
      latestVersion: '26.12.2',
      downloadedBytes: paused.downloadedBytes,
      canResume: true,
      canPause: false,
      installMode: 'silent',
    });
    expect(restored.readyAt).toBeUndefined();
    expect(restored.percent).toBeGreaterThan(0);
    expect(restored.percent).toBeLessThan(100);

    const resumed = await restarted.manager.startDownload();
    expect(resumed.phase).toBe('ready');
    expect(resumed.percent).toBe(100);
    expect(resumed.downloadedBytes).toBe(fx.binary.length);
    expect(fs.readFileSync(filePath).equals(fx.binary)).toBe(true);
    expect(fs.existsSync(`${filePath}.part`)).toBe(false);
    const downloadCall = fx.calls.find((call) => call.url === expectedAssetUrl(DOWNLOAD_BASE, fx.tag, fx.assetName) && call.range);
    expect(downloadCall?.range).toBe(`bytes=${paused.downloadedBytes}-`);
    expect(restarted.manager.getPendingInfo()).toMatchObject({ ready: true });
  });

  test('refuses to install a tampered ready package and allows a clean redownload', async () => {
    const fx = new UpdateFixture();
    const updateDir = makeUpdateDir();
    const { manager, performInstall } = buildManager(fx, updateDir);
    await manager.checkForUpdates({ manual: true });
    await manager.startDownload();
    const info = manager.getPendingInfo()!;
    const tampered = Buffer.from(fs.readFileSync(info.filePath));
    tampered[Math.floor(tampered.length / 2)] ^= 0x5a;
    fs.writeFileSync(info.filePath, tampered);

    const result = await manager.applyUpdate();
    expect(result.ok).toBe(false);
    expect(result.error).toContain('完整性校验失败');
    expect(performInstall).not.toHaveBeenCalled();
    expect(manager.getState()).toMatchObject({
      phase: 'error',
      errorCode: 'integrity',
      canInstall: false,
      downloadedBytes: 0,
      percent: 0,
    });
    expect(fs.existsSync(info.filePath)).toBe(false);

    const redownloaded = await manager.startDownload();
    expect(redownloaded.phase).toBe('ready');
    expect(fs.readFileSync(info.filePath).equals(fx.binary)).toBe(true);
  });

  test('keeps a verified package ready when launching the installer fails', async () => {
    const fx = new UpdateFixture();
    const performInstall = jest.fn(async () => {
      throw new Error('安装程序被系统策略阻止');
    });
    const { manager } = buildManager(fx, makeUpdateDir(), { performInstall });
    await manager.checkForUpdates({ manual: true });
    await manager.startDownload();
    const result = await manager.applyUpdate();
    expect(result).toEqual({ ok: false, error: '安装程序被系统策略阻止' });
    const state = manager.getState();
    expect(state.phase).toBe('ready');
    expect(state.canInstall).toBe(true);
    expect(state.error).toBeUndefined();
    expect(manager.getPendingInfo()).toMatchObject({ ready: true });
  });

  test('uses guided-dmg on macOS when self-replace is unavailable and auto-replace when available', async () => {
    const guidedFx = new UpdateFixture({ platform: 'darwin', arch: 'arm64' });
    const guidedInstall = jest.fn(async (_plan: UpdateInstallPlan) => ({ action: 'opened' as const }));
    const guidedDir = makeUpdateDir('guided');
    const guided = buildManager(guidedFx, guidedDir, {
      canAutoReplaceMac: () => false,
      performInstall: guidedInstall,
    });
    const available = await guided.manager.checkForUpdates({ manual: true });
    expect(available).toMatchObject({
      phase: 'available',
      assetName: 'StarUp-26.12.2-mac-arm64.dmg',
      installMode: 'guided-dmg',
      supportsAutoUpdate: true,
    });
    const guidedReady = await guided.manager.startDownload();
    expect(guidedReady).toMatchObject({ phase: 'ready', canInstall: true, installMode: 'guided-dmg' });
    const guidedResult = await guided.manager.applyUpdate();
    expect(guidedResult).toEqual({ ok: true, action: 'opened' });
    expect(guidedInstall).toHaveBeenCalledWith({
      mode: 'guided-dmg',
      filePath: path.join(guidedDir, 'StarUp-26.12.2-mac-arm64.dmg'),
      version: '26.12.2',
      assetName: 'StarUp-26.12.2-mac-arm64.dmg',
    });
    expect(guided.manager.getState()).toMatchObject({ phase: 'ready', canInstall: true, installMode: 'guided-dmg' });
    expect(guidedFx.calls.some((call) => call.url === expectedAssetUrl(DOWNLOAD_BASE, 'v26.12.2', 'latest-mac.yml'))).toBe(true);

    const autoFx = new UpdateFixture({ platform: 'darwin', arch: 'arm64' });
    const autoInstall = jest.fn(async (_plan: UpdateInstallPlan) => ({ action: 'restarting' as const }));
    const auto = buildManager(autoFx, makeUpdateDir('auto'), {
      canAutoReplaceMac: () => true,
      performInstall: autoInstall,
    });
    const autoChecked = await auto.manager.checkForUpdates({ manual: true });
    expect(autoChecked.installMode).toBe('auto-replace');
    const autoReady = await auto.manager.startDownload();
    expect(autoReady).toMatchObject({ phase: 'ready', canInstall: true, installMode: 'auto-replace' });
    const autoResult = await auto.manager.applyUpdate();
    expect(autoResult).toEqual({ ok: true, action: 'restarting' });
    expect(autoInstall).toHaveBeenCalledWith(expect.objectContaining({ mode: 'auto-replace' }));
    expect(auto.manager.getState().phase).toBe('installing');
  });

  test('drops a pending update and its package once the installed version catches up', async () => {
    const fx = new UpdateFixture();
    const updateDir = makeUpdateDir();
    const first = buildManager(fx, updateDir);
    await first.manager.checkForUpdates({ manual: true });
    await first.manager.startDownload();
    const info = first.manager.getPendingInfo()!;
    expect(fs.existsSync(info.filePath)).toBe(true);

    const upgraded = buildManager(fx, updateDir, { currentVersion: '26.12.2' });
    expect(upgraded.manager.getState()).toMatchObject({ phase: 'idle', currentVersion: '26.12.2' });
    expect(upgraded.manager.getPendingInfo()).toBeNull();
    expect(fs.existsSync(path.join(updateDir, 'pending.json'))).toBe(false);
    expect(fs.existsSync(info.filePath)).toBe(false);
  });

  test('网络错误后自动重连成功，重连期间给出提示并在进度恢复后清除', async () => {
    const fx = new UpdateFixture();
    const updateDir = makeUpdateDir();
    const { manager, states } = buildManager(fx, updateDir, {
      downloadRetry: { streamAttempts: 1, baseDelayMs: 1, maxDelayMs: 1, jitterMs: 0 },
      networkRetryDelaysMs: [2, 2, 2],
    });
    await manager.checkForUpdates({ manual: true });
    fx.failDownloadTimes = 1;
    const ready = await manager.startDownload();
    expect(ready.phase).toBe('ready');
    expect(ready.notice).toBeUndefined();
    expect(fs.readFileSync(manager.getPendingInfo()!.filePath).equals(fx.binary)).toBe(true);
    expect(fx.failDownloadTimes).toBe(0);
    const reconnect = states.find(
      (state) => state.phase === 'downloading' && typeof state.notice === 'string' && state.notice.includes('自动重连')
    );
    expect(reconnect).toBeTruthy();
    expect(reconnect!.canPause).toBe(true);
    expect(reconnect!.error).toBeUndefined();
    expect(states.some((state) => state.phase === 'error')).toBe(false);
    const finalState = manager.getState();
    expect(finalState.notice).toBeUndefined();
  });

  test('网络持续不可用时按退避自动重连，耗尽后进入 error 且之后可重新下载', async () => {
    const fx = new UpdateFixture();
    const updateDir = makeUpdateDir();
    const { manager, states } = buildManager(fx, updateDir, {
      downloadRetry: { streamAttempts: 1, baseDelayMs: 1, maxDelayMs: 1, jitterMs: 0 },
      networkRetryDelaysMs: [2, 2, 2],
    });
    await manager.checkForUpdates({ manual: true });
    fx.failDownloadTimes = 10;
    const failed = await manager.startDownload();
    expect(failed.phase).toBe('error');
    expect(failed.errorCode).toBe('network');
    expect(failed.canResume).toBe(false);
    expect(failed.notice).toBeUndefined();
    // 首次下载 + 3 次自动重连，共 4 次下载尝试。
    expect(fx.failDownloadTimes).toBe(6);
    const notices = states.filter(
      (state) => state.phase === 'downloading' && typeof state.notice === 'string' && state.notice.includes('自动重连')
    );
    expect(notices.length).toBe(3);

    fx.failDownloadTimes = 0;
    const ready = await manager.startDownload();
    expect(ready.phase).toBe('ready');
    expect(fs.readFileSync(manager.getPendingInfo()!.filePath).equals(fx.binary)).toBe(true);
  });

  test('自动重连退避等待中暂停会立即结束并进入 paused', async () => {
    const fx = new UpdateFixture();
    const updateDir = makeUpdateDir();
    const { manager, states } = buildManager(fx, updateDir, {
      downloadRetry: { streamAttempts: 1, baseDelayMs: 1, maxDelayMs: 1, jitterMs: 0 },
      networkRetryDelaysMs: [10000],
    });
    await manager.checkForUpdates({ manual: true });
    fx.failDownloadTimes = 5;
    const startedAt = Date.now();
    const running = manager.startDownload();
    await waitFor(() => {
      const state = manager.getState();
      return state.phase === 'downloading' && typeof state.notice === 'string' && state.notice.includes('自动重连');
    });
    const paused = await manager.pauseDownload();
    const result = await running;
    expect(Date.now() - startedAt).toBeLessThan(3000);
    expect(paused.phase).toBe('paused');
    expect(result.phase).toBe('paused');
    expect(paused.notice).toBeUndefined();
    expect(states.some((state) => state.phase === 'error')).toBe(false);
  });

  test('完整性校验失败不会触发自动重连', async () => {
    const fx = new UpdateFixture();
    fx.downloadMode = 'corrupt';
    const { manager, states } = buildManager(fx, makeUpdateDir(), {
      downloadRetry: { streamAttempts: 1, baseDelayMs: 1, maxDelayMs: 1, jitterMs: 0 },
      networkRetryDelaysMs: [2, 2, 2],
    });
    await manager.checkForUpdates({ manual: true });
    const failed = await manager.startDownload();
    expect(failed.phase).toBe('error');
    expect(failed.errorCode).toBe('integrity');
    const assetCalls = fx.calls.filter((call) => call.url === expectedAssetUrl(DOWNLOAD_BASE, fx.tag, fx.assetName));
    expect(assetCalls).toHaveLength(1);
    expect(states.some((state) => typeof state.notice === 'string' && state.notice.includes('自动重连'))).toBe(false);
  });

});
