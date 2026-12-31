/**
 * 更新核心单测：版本选择、更新清单解析、平台资产匹配、断点续传与 SHA-512 完整性校验。
 * 全部使用内存/临时目录与注入的 fetch，不访问网络、不启动安装器。
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  UpdateError,
  assetNameForTarget,
  compareSemver,
  downloadUpdateAsset,
  expectedAssetUrl,
  fetchReleases,
  fetchReleasesAtom,
  manifestNameForPlatform,
  parseReleasesAtom,
  parseSemver,
  parseUpdateManifest,
  releasesAtomUrl,
  resolveUpdateCandidate,
  selectLatestRelease,
  sha512FileBase64,
  type FetchLike,
  type FetchResponseLike,
  type GitHubRelease,
} from '../updater';

const API_BASE = 'https://api.github.test';
const DOWNLOAD_BASE = 'https://downloads.github.test/starup/releases';
const RELEASES_URL = 'https://github.com/owner/starup/releases';
const REPO = 'owner/starup';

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

function textResponse(body: string, status = 200, headers: Record<string, string> = {}): FetchResponseLike {
  return new TestResponse(status, body, null, headers);
}

function jsonResponse(payload: unknown, status = 200): FetchResponseLike {
  return new TestResponse(status, JSON.stringify(payload), null, { 'content-type': 'application/json' });
}

function streamResponse(chunks: Buffer[], status = 200, headers: Record<string, string> = {}): FetchResponseLike {
  const body = (async function* () {
    for (const chunk of chunks) yield chunk;
  })();
  return new TestResponse(status, '', body, headers);
}

function sha512(data: Buffer | string): string {
  return crypto.createHash('sha512').update(data).digest('base64');
}

function createBinary(size = 180 * 1024): Buffer {
  const buffer = Buffer.alloc(size);
  for (let i = 0; i < size; i++) buffer[i] = (i * 31 + (i >> 8) * 17 + 7) & 0xff;
  return buffer;
}

function release(overrides: Partial<GitHubRelease> = {}): GitHubRelease {
  return {
    tag_name: 'v26.12.2',
    name: 'StarUp 26.12.2',
    body: '本次更新说明',
    html_url: 'https://github.com/owner/starup/releases/tag/v26.12.2',
    published_at: '2026-12-20T08:00:00Z',
    draft: false,
    prerelease: false,
    assets: [],
    ...overrides,
  };
}

function manifestText(version: string, assetName: string, digest: string, size: number): string {
  return [
    `version: '${version}'`,
    'files:',
    `  - url: ${assetName}`,
    `    sha512: '${digest}'`,
    `    size: ${size}`,
    `path: ${assetName}`,
    `sha512: '${digest}'`,
    'releaseDate: 2026-12-20T08:00:00.000Z',
    '',
  ].join('\n');
}

describe('desktop updater version and platform primitives', () => {
  test('parses and compares calendar versions numerically', () => {
    expect(parseSemver('26.12.1')).toEqual([26, 12, 1]);
    expect(parseSemver('v26.12.10')).toEqual([26, 12, 10]);
    expect(parseSemver(' 26.12.2 ')).toEqual([26, 12, 2]);
    for (const bad of ['', '26.12', '26.12.1-beta.1', 'v1.2.3.4', 'not-a-version', null, undefined, 123]) {
      expect(parseSemver(bad as any)).toBeNull();
    }
    expect(compareSemver([26, 12, 10], [26, 12, 9])).toBeGreaterThan(0);
    expect(compareSemver([26, 12, 1], [25, 12, 99])).toBeGreaterThan(0);
    expect(compareSemver([26, 12, 1], [26, 12, 1])).toBe(0);
    expect(compareSemver([26, 9, 30], [26, 10, 1])).toBeLessThan(0);
  });

  test('resolves release asset names and manifests for Windows x64 and macOS x64/arm64', () => {
    expect(assetNameForTarget('26.12.2', 'win32', 'x64')).toBe('StarUp-26.12.2-win-x64-setup.exe');
    expect(assetNameForTarget('26.12.2', 'win32', 'arm64')).toBeNull();
    expect(assetNameForTarget('26.12.2', 'darwin', 'arm64')).toBe('StarUp-26.12.2-mac-arm64.dmg');
    expect(assetNameForTarget('26.12.2', 'darwin', 'x64')).toBe('StarUp-26.12.2-mac-x64.dmg');
    expect(assetNameForTarget('26.12.2', 'linux', 'x64')).toBeNull();
    expect(assetNameForTarget('bad', 'win32', 'x64')).toBeNull();
    expect(manifestNameForPlatform('win32')).toBe('latest.yml');
    expect(manifestNameForPlatform('darwin')).toBe('latest-mac.yml');
    expect(manifestNameForPlatform('linux')).toBeNull();
  });

  test('selects the highest stable release newer than current and ignores drafts/prereleases', () => {
    const payload = [
      release({ tag_name: 'v26.12.9' }),
      release({ tag_name: 'v26.12.10', name: '', body: '', html_url: 'javascript:alert(1)' }),
      release({ tag_name: 'v27.1.1', draft: true }),
      release({ tag_name: 'v27.1.2', prerelease: true }),
      release({ tag_name: 'nightly' }),
      null,
      'garbage',
    ];
    const best = selectLatestRelease(payload, '26.12.1');
    expect(best).not.toBeNull();
    expect(best!.version).toBe('26.12.10');
    expect(best!.tag).toBe('v26.12.10');
  });

  test('returns null when no stable release is newer than current', () => {
    expect(selectLatestRelease([release({ tag_name: 'v26.12.1' })], '26.12.1')).toBeNull();
    expect(selectLatestRelease([release({ tag_name: 'v26.3.9' })], '26.12.1')).toBeNull();
    expect(selectLatestRelease([], '26.12.1')).toBeNull();
    expect(selectLatestRelease({ message: 'rate limited' }, '26.12.1')).toBeNull();
  });
});

describe('desktop updater release manifest resolution', () => {
  const binary = createBinary(4096);
  const digest = sha512(binary);
  const assetName = 'StarUp-26.12.2-win-x64-setup.exe';
  const manifest = manifestText('26.12.2', assetName, digest, binary.length);

  function options(fetchImpl: FetchLike, overrides: Record<string, unknown> = {}) {
    return {
      repo: REPO,
      platform: 'win32',
      arch: 'x64',
      downloadBase: DOWNLOAD_BASE,
      releasesUrl: RELEASES_URL,
      fetchImpl,
      ...overrides,
    };
  }

  function releaseWithAssets(extraAssets: any[] = []): GitHubRelease {
    return release({
      assets: [
        { name: 'latest.yml', size: Buffer.byteLength(manifest), browser_download_url: 'https://untrusted.example/ignored' },
        { name: assetName, size: binary.length },
        ...extraAssets,
      ],
    });
  }

  test('parses both electron-builder manifest layouts and rejects invalid YAML', () => {
    const parsed = parseUpdateManifest(manifest);
    expect(parsed.version).toBe('26.12.2');
    expect(parsed.files).toEqual([{ url: assetName, sha512: digest, size: binary.length }]);

    const topLevel = parseUpdateManifest(`version: 26.12.2\npath: ${assetName}\nsha512: '${digest}'\nsize: ${binary.length}\n`);
    expect(topLevel.version).toBe('26.12.2');
    expect(topLevel.files).toEqual([{ url: assetName, sha512: digest, size: binary.length }]);

    expect(() => parseUpdateManifest('version: [unterminated')).toThrow(UpdateError);
  });

  test('resolves a matching Windows candidate with verified sha512 and size', async () => {
    const requested: string[] = [];
    const fetchImpl: FetchLike = async (url) => {
      requested.push(url);
      return textResponse(manifest);
    };
    const candidate = await resolveUpdateCandidate(releaseWithAssets(), '26.12.2', 'v26.12.2', options(fetchImpl));
    expect(candidate.unavailableReason).toBeUndefined();
    expect(candidate.asset).toEqual({
      name: assetName,
      url: expectedAssetUrl(DOWNLOAD_BASE, 'v26.12.2', assetName),
      size: binary.length,
      sha512: digest,
    });
    expect(candidate.releaseName).toBe('StarUp 26.12.2');
    expect(candidate.notes).toBe('本次更新说明');
    expect(requested).toEqual([expectedAssetUrl(DOWNLOAD_BASE, 'v26.12.2', 'latest.yml')]);
  });

  test('resolves a matching macOS arm64 candidate and truncates overly long notes', async () => {
    const macName = 'StarUp-26.12.2-mac-arm64.dmg';
    const macManifest = manifestText('26.12.2', macName, digest, binary.length);
    const fetchImpl: FetchLike = async (url) => {
      expect(url).toBe(expectedAssetUrl(DOWNLOAD_BASE, 'v26.12.2', 'latest-mac.yml'));
      return textResponse(macManifest);
    };
    const longBody = '更'.repeat(6500);
    const candidate = await resolveUpdateCandidate(
      release({
        body: longBody,
        html_url: 'https://evil.example/release',
        assets: [
          { name: 'latest-mac.yml', size: 200 },
          { name: macName, size: binary.length },
        ],
      }),
      '26.12.2',
      'v26.12.2',
      options(fetchImpl, { platform: 'darwin', arch: 'arm64' })
    );
    expect(candidate.asset?.name).toBe(macName);
    expect(candidate.releaseUrl).toBe(RELEASES_URL);
    expect(candidate.notes.length).toBeLessThanOrEqual(6001);
    expect(candidate.notes.endsWith('…')).toBe(true);
  });

  test('returns a manual-download fallback instead of throwing for missing or inconsistent assets', async () => {
    const noManifest = await resolveUpdateCandidate(release({ assets: [] }), '26.12.2', 'v26.12.2', options(async () => textResponse(manifest)));
    expect(noManifest.asset).toBeNull();
    expect(noManifest.unavailableReason).toContain('缺少更新清单');

    const fetchManifest = async () => textResponse(manifest);
    const manifestWithoutAsset = manifestText('26.12.2', 'StarUp-26.12.2-win-arm64-setup.exe', digest, binary.length);
    const noEntry = await resolveUpdateCandidate(release({ assets: [{ name: 'latest.yml', size: 20 }, { name: assetName, size: binary.length }] }), '26.12.2', 'v26.12.2', options(async () => textResponse(manifestWithoutAsset)));
    expect(noEntry.asset).toBeNull();
    expect(noEntry.unavailableReason).toContain('此设备的安装包');

    const wrongDigest = manifestText('26.12.2', assetName, 'not-a-sha', binary.length);
    const badSha = await resolveUpdateCandidate(release({ assets: [{ name: 'latest.yml', size: 20 }, { name: assetName, size: binary.length }] }), '26.12.2', 'v26.12.2', options(async () => textResponse(wrongDigest)));
    expect(badSha.asset).toBeNull();
    expect(badSha.unavailableReason).toContain('校验信息无效');

    const wrongVersion = manifestText('26.12.9', assetName, digest, binary.length);
    const badVersion = await resolveUpdateCandidate(releaseWithAssets(), '26.12.2', 'v26.12.2', options(async () => textResponse(wrongVersion)));
    expect(badVersion.asset).toBeNull();
    expect(badVersion.unavailableReason).toContain('版本与发布不一致');

    const wrongSize = manifestText('26.12.2', assetName, digest, binary.length + 1);
    const badSize = await resolveUpdateCandidate(release({ assets: [{ name: 'latest.yml', size: 20 }, { name: assetName, size: binary.length }] }), '26.12.2', 'v26.12.2', options(async () => textResponse(wrongSize)));
    expect(badSize.asset).toBeNull();
    expect(badSize.unavailableReason).toContain('大小不一致');

    const unsupported = await resolveUpdateCandidate(releaseWithAssets(), '26.12.2', 'v26.12.2', options(async () => textResponse(manifest), { platform: 'linux', arch: 'x64' }));
    expect(unsupported.asset).toBeNull();
    expect(unsupported.unavailableReason).toContain('暂不支持应用内更新');

    const brokenYaml = await resolveUpdateCandidate(releaseWithAssets(), '26.12.2', 'v26.12.2', options(async () => textResponse('version: [broken')));
    expect(brokenYaml.asset).toBeNull();
    expect(brokenYaml.unavailableReason).toContain('手动下载');
    expect(fetchManifest).toBeDefined();
  });

  test('surfaces network failures while checking releases or fetching manifests', async () => {
    await expect(fetchReleases(async () => jsonResponse({ message: 'x' }), API_BASE, REPO)).rejects.toMatchObject({ code: 'network' });
    await expect(fetchReleases(async () => textResponse('upstream error', 502), API_BASE, REPO)).rejects.toMatchObject({ code: 'network' });
    await expect(fetchReleases(async () => textResponse('not json'), API_BASE, REPO)).rejects.toMatchObject({ code: 'network' });
    await expect(
      resolveUpdateCandidate(releaseWithAssets(), '26.12.2', 'v26.12.2', options(async () => textResponse('server down', 500)))
    ).rejects.toMatchObject({ code: 'network' });
  });

  test('skips release-asset cross checks when assets are unknown but keeps manifest validation', async () => {
    const atomRelease = release({ assets: undefined });
    const ok = await resolveUpdateCandidate(
      atomRelease,
      '26.12.2',
      'v26.12.2',
      options(async () => textResponse(manifest), { assetsKnown: false })
    );
    expect(ok.unavailableReason).toBeUndefined();
    expect(ok.asset).toEqual({
      name: assetName,
      url: expectedAssetUrl(DOWNLOAD_BASE, 'v26.12.2', assetName),
      size: binary.length,
      sha512: digest,
    });

    const noEntryManifest = manifestText('26.12.2', 'StarUp-26.12.2-win-arm64-setup.exe', digest, binary.length);
    const noEntry = await resolveUpdateCandidate(
      atomRelease,
      '26.12.2',
      'v26.12.2',
      options(async () => textResponse(noEntryManifest), { assetsKnown: false })
    );
    expect(noEntry.asset).toBeNull();
    expect(noEntry.unavailableReason).toContain('此设备的安装包');

    const wrongVersion = manifestText('26.12.9', assetName, digest, binary.length);
    const badVersion = await resolveUpdateCandidate(
      atomRelease,
      '26.12.2',
      'v26.12.2',
      options(async () => textResponse(wrongVersion), { assetsKnown: false })
    );
    expect(badVersion.asset).toBeNull();
    expect(badVersion.unavailableReason).toContain('版本与发布不一致');

    const wrongDigest = manifestText('26.12.2', assetName, 'not-a-sha', binary.length);
    const badSha = await resolveUpdateCandidate(
      atomRelease,
      '26.12.2',
      'v26.12.2',
      options(async () => textResponse(wrongDigest), { assetsKnown: false })
    );
    expect(badSha.asset).toBeNull();
    expect(badSha.unavailableReason).toContain('校验信息无效');

    const zeroSize = manifestText('26.12.2', assetName, digest, 0);
    const badSize = await resolveUpdateCandidate(
      atomRelease,
      '26.12.2',
      'v26.12.2',
      options(async () => textResponse(zeroSize), { assetsKnown: false })
    );
    expect(badSize.asset).toBeNull();
    expect(badSize.unavailableReason).toContain('校验信息无效');

    // API 正常路径（assetsKnown 默认 true）仍要求发布资产列表存在
    const apiNoAssets = await resolveUpdateCandidate(
      release({ assets: [] }),
      '26.12.2',
      'v26.12.2',
      options(async () => textResponse(manifest))
    );
    expect(apiNoAssets.asset).toBeNull();
    expect(apiNoAssets.unavailableReason).toContain('缺少更新清单');
  });
});

describe('desktop updater Atom feed fallback', () => {
  const ATOM_URL = `${RELEASES_URL}.atom`;
  const feed = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<feed xmlns="http://www.w3.org/2005/Atom" xmlns:media="http://search.yahoo.com/mrss/">',
    '  <id>tag:github.com,2008:https://github.com/owner/starup/releases</id>',
    '  <link type="text/html" rel="alternate" href="https://github.com/owner/starup/releases"/>',
    '  <link type="application/atom+xml" rel="self" href="https://github.com/owner/starup/releases.atom"/>',
    '  <title>Release notes from starup</title>',
    '  <updated>2026-12-23T00:00:00Z</updated>',
    '  <entry>',
    '    <id>tag:github.com,2008:Repository/123/v26.12.2</id>',
    '    <updated>2026-12-20T08:00:00Z</updated>',
    '    <link rel="alternate" type="text/html" href="https://github.com/owner/starup/releases/tag/v26.12.2"/>',
    '    <title>StarUp 26.12.2 &amp; fixes</title>',
    '    <content type="html">&lt;h2&gt;更新亮点&lt;/h2&gt;&lt;p&gt;修复 &amp;amp; 优化 &lt;code&gt;updater&lt;/code&gt;&lt;/p&gt;</content>',
    '  </entry>',
    '  <entry>',
    '    <id>tag:github.com,2008:Repository/123/v26.12.10</id>',
    '    <updated>2026-12-21T08:00:00Z</updated>',
    '    <link rel="alternate" type="text/html" href="https://github.com/owner/starup/releases/tag/v26.12.10"/>',
    '    <title>v26.12.10</title>',
    '    <content type="html">plain notes &amp; more</content>',
    '  </entry>',
    '  <entry>',
    '    <id>tag:github.com,2008:Repository/123/v27.0.0-beta.1</id>',
    '    <updated>2026-12-22T08:00:00Z</updated>',
    '    <link rel="alternate" type="text/html" href="https://github.com/owner/starup/releases/tag/v27.0.0-beta.1"/>',
    '    <title>v27.0.0-beta.1</title>',
    '    <content type="html">&lt;p&gt;beta&lt;/p&gt;</content>',
    '  </entry>',
    '  <entry>',
    '    <id>tag:github.com,2008:Repository/123/nightly</id>',
    '    <updated>2026-12-23T08:00:00Z</updated>',
    '    <link rel="alternate" type="text/html" href="https://github.com/owner/starup/releases/tag/nightly"/>',
    '    <title>nightly</title>',
    '    <content type="html">nightly build</content>',
    '  </entry>',
    '</feed>',
  ].join('\n');

  test('parses Atom entries with escaping, HTML content and non-semver tags', () => {
    const releases = parseReleasesAtom(feed);
    expect(releases.map((r) => r.tag_name)).toEqual(['v26.12.2', 'v26.12.10', 'v27.0.0-beta.1', 'nightly']);

    const first = releases[0];
    expect(first.name).toBe('StarUp 26.12.2 & fixes');
    expect(first.html_url).toBe('https://github.com/owner/starup/releases/tag/v26.12.2');
    expect(first.published_at).toBe('2026-12-20T08:00:00Z');
    expect(first.draft).toBe(false);
    expect(first.prerelease).toBe(false);
    expect(first.assets).toBeUndefined();
    expect(String(first.body)).toContain('更新亮点');
    expect(String(first.body)).toContain('修复 & 优化 updater');
    expect(String(first.body)).not.toContain('<');
    expect(String(first.body)).not.toContain('&amp;');

    expect(String(releases[1].body)).toBe('plain notes & more');
    expect(releases[2].prerelease).toBe(true);
    // 无法判断的 tag 不按 prerelease 排除（非 semver 由 selectLatestRelease 跳过）
    expect(releases[3].prerelease).toBe(false);

    const best = selectLatestRelease(releases, '26.12.1');
    expect(best?.version).toBe('26.12.10');
    expect(best?.tag).toBe('v26.12.10');
    expect(selectLatestRelease(releases, '26.12.10')).toBeNull();

    const relative = parseReleasesAtom(
      '<feed><entry><link href="/owner/starup/releases/tag/v26.12.3"/><title>t</title></entry></feed>'
    );
    expect(relative[0].tag_name).toBe('v26.12.3');
    expect(relative[0].html_url).toBe('https://github.com/owner/starup/releases/tag/v26.12.3');
    expect(parseReleasesAtom('<feed></feed>')).toEqual([]);
    expect(parseReleasesAtom('<html>not a feed</html>')).toEqual([]);
  });

  test('fetches the Atom feed without touching the GitHub API and rejects invalid responses', async () => {
    expect(releasesAtomUrl(RELEASES_URL)).toBe(ATOM_URL);
    expect(releasesAtomUrl(ATOM_URL)).toBe(ATOM_URL);

    const requested: string[] = [];
    const fetchImpl: FetchLike = async (url) => {
      requested.push(url);
      return textResponse(feed, 200, { 'content-type': 'application/atom+xml' });
    };
    const releases = await fetchReleasesAtom(fetchImpl, RELEASES_URL);
    expect(requested).toEqual([ATOM_URL]);
    expect(releases.map((r) => r.tag_name)).toEqual(['v26.12.2', 'v26.12.10', 'v27.0.0-beta.1', 'nightly']);

    await expect(fetchReleasesAtom(async () => textResponse('rate limited', 403), RELEASES_URL)).rejects.toMatchObject({
      code: 'network',
    });
    await expect(
      fetchReleasesAtom(async () => textResponse('<html>not a feed</html>'), RELEASES_URL)
    ).rejects.toMatchObject({ code: 'network' });
  });
});

describe('desktop updater asset download', () => {
  let tmp = '';
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'starup-updater-test-'));
  });
  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  test('streams a fresh download, reports progress, verifies sha512 and leaves no .part file', async () => {
    const binary = createBinary(150 * 1024);
    const digest = sha512(binary);
    const dest = path.join(tmp, 'nested', 'installer.exe');
    const chunks = [binary.subarray(0, 20_000), binary.subarray(20_000, 90_000), binary.subarray(90_000)];
    let sentInit: any;
    const fetchImpl: FetchLike = async (url, init) => {
      expect(url).toBe('https://downloads.github.test/installer.exe');
      sentInit = init;
      return streamResponse(chunks, 200, { 'content-length': String(binary.length) });
    };
    const progress: Array<[number, number]> = [];
    let verifying = 0;
    const result = await downloadUpdateAsset({
      url: 'https://downloads.github.test/installer.exe',
      destPath: dest,
      expectedSize: binary.length,
      expectedSha512: digest,
      fetchImpl,
      onProgress: (done, total) => progress.push([done, total]),
      onVerifying: () => { verifying++; },
    });
    expect(result).toEqual({ filePath: dest, size: binary.length });
    expect(fs.readFileSync(dest).equals(binary)).toBe(true);
    expect(fs.existsSync(`${dest}.part`)).toBe(false);
    expect(await sha512FileBase64(dest)).toBe(digest);
    expect(progress[progress.length - 1]).toEqual([binary.length, binary.length]);
    expect(verifying).toBe(1);
    expect(sentInit?.headers?.Range).toBeUndefined();
    expect(sentInit?.headers?.['Accept-Encoding']).toBe('identity');
  });

  test('resumes a partial .part file using an HTTP Range request with Content-Range validation', async () => {
    const binary = createBinary(120 * 1024);
    const digest = sha512(binary);
    const dest = path.join(tmp, 'installer.exe');
    const existing = 50_000;
    fs.writeFileSync(`${dest}.part`, binary.subarray(0, existing));
    let sentRange: string | undefined;
    const fetchImpl: FetchLike = async (_url, init) => {
      sentRange = init?.headers?.Range;
      expect(sentRange).toBe(`bytes=${existing}-`);
      return streamResponse(
        [binary.subarray(existing, 90_000), binary.subarray(90_000)],
        206,
        { 'content-range': `bytes ${existing}-${binary.length - 1}/${binary.length}` }
      );
    };
    const result = await downloadUpdateAsset({
      url: 'https://downloads.github.test/installer.exe',
      destPath: dest,
      expectedSize: binary.length,
      expectedSha512: digest,
      fetchImpl,
    });
    expect(result.size).toBe(binary.length);
    expect(fs.readFileSync(dest).equals(binary)).toBe(true);
    expect(fs.existsSync(`${dest}.part`)).toBe(false);
    expect(sentRange).toBe(`bytes=${existing}-`);
  });

  test('restarts cleanly when the server ignores Range and returns the whole file', async () => {
    const binary = createBinary(80 * 1024);
    const digest = sha512(binary);
    const dest = path.join(tmp, 'installer.exe');
    fs.writeFileSync(`${dest}.part`, Buffer.alloc(30_000, 1));
    let rangeHeader: string | undefined;
    const fetchImpl: FetchLike = async (_url, init) => {
      rangeHeader = init?.headers?.Range;
      return streamResponse([binary], 200);
    };
    const result = await downloadUpdateAsset({
      url: 'https://downloads.github.test/installer.exe',
      destPath: dest,
      expectedSize: binary.length,
      expectedSha512: digest,
      fetchImpl,
    });
    expect(rangeHeader).toBe('bytes=30000-');
    expect(result.size).toBe(binary.length);
    expect(fs.readFileSync(dest).equals(binary)).toBe(true);
  });

  test('reuses an already complete and valid file without touching the network', async () => {
    const binary = createBinary(64 * 1024);
    const digest = sha512(binary);
    const dest = path.join(tmp, 'installer.exe');
    fs.writeFileSync(dest, binary);
    const fetchImpl = jest.fn(async () => {
      throw new Error('network should not be called');
    });
    const result = await downloadUpdateAsset({
      url: 'https://downloads.github.test/installer.exe',
      destPath: dest,
      expectedSize: binary.length,
      expectedSha512: digest,
      fetchImpl: fetchImpl as unknown as FetchLike,
    });
    expect(result).toEqual({ filePath: dest, size: binary.length });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  test('deletes a corrupted download and reports an integrity error', async () => {
    const binary = createBinary(100 * 1024);
    const digest = sha512(binary);
    const dest = path.join(tmp, 'installer.exe');
    const corrupt = Buffer.from(binary);
    corrupt[10] ^= 0xff;
    const fetchImpl: FetchLike = async () => streamResponse([corrupt], 200);
    await expect(
      downloadUpdateAsset({
        url: 'https://downloads.github.test/installer.exe',
        destPath: dest,
        expectedSize: binary.length,
        expectedSha512: digest,
        fetchImpl,
      })
    ).rejects.toMatchObject({ code: 'integrity' });
    expect(fs.existsSync(dest)).toBe(false);
    expect(fs.existsSync(`${dest}.part`)).toBe(false);
  });

  test('rejects oversized bodies and missing content range without leaving a completed file', async () => {
    const binary = createBinary(8 * 1024);
    const digest = sha512(binary);
    const dest = path.join(tmp, 'installer.exe');
    const tooBig = Buffer.concat([binary, Buffer.from([1])]);
    await expect(
      downloadUpdateAsset({
        url: 'https://downloads.github.test/installer.exe',
        destPath: dest,
        expectedSize: binary.length,
        expectedSha512: digest,
        fetchImpl: async () => streamResponse([tooBig], 200),
      })
    ).rejects.toMatchObject({ code: 'asset' });
    expect(fs.existsSync(dest)).toBe(false);

    const dest2 = path.join(tmp, 'installer2.exe');
    fs.writeFileSync(`${dest2}.part`, binary.subarray(0, 1024));
    let cancelled = false;
    const badRangeResponse = new TestResponse(
      206,
      '',
      { cancel: async () => { cancelled = true; } },
      { 'content-range': `bytes 2048-${binary.length - 1}/${binary.length}` }
    );
    await expect(
      downloadUpdateAsset({
        url: 'https://downloads.github.test/installer2.exe',
        destPath: dest2,
        expectedSize: binary.length,
        expectedSha512: digest,
        fetchImpl: async () => badRangeResponse,
      })
    ).rejects.toMatchObject({ code: 'network' });
    expect(cancelled).toBe(true);
    expect(fs.existsSync(dest2)).toBe(false);
    expect(fs.statSync(`${dest2}.part`).size).toBe(1024);
  });

  test('单流下载中断后自动重试并从已接收偏移续传', async () => {
    const binary = createBinary(150 * 1024);
    const digest = sha512(binary);
    const dest = path.join(tmp, 'installer.exe');
    const firstCut = 50_000;
    let calls = 0;
    const ranges: Array<string | undefined> = [];
    const fetchImpl: FetchLike = async (_url, init) => {
      calls += 1;
      ranges.push(init?.headers?.Range);
      if (calls === 1) {
        const body = (async function* () {
          yield binary.subarray(0, firstCut);
          throw new Error('socket hang up');
        })();
        return new TestResponse(200, '', body, { 'content-length': String(binary.length) });
      }
      return streamResponse([binary.subarray(firstCut, 100_000), binary.subarray(100_000)], 206, {
        'content-range': `bytes ${firstCut}-${binary.length - 1}/${binary.length}`,
      });
    };
    const result = await downloadUpdateAsset({
      url: 'https://downloads.github.test/installer.exe',
      destPath: dest,
      expectedSize: binary.length,
      expectedSha512: digest,
      fetchImpl,
      retry: { baseDelayMs: 1, maxDelayMs: 1, jitterMs: 0 },
    });
    expect(result.size).toBe(binary.length);
    expect(ranges).toEqual([undefined, `bytes=${firstCut}-`]);
    expect(fs.readFileSync(dest).equals(binary)).toBe(true);
    expect(fs.existsSync(`${dest}.part`)).toBe(false);
  });

  test('单流下载连接失败多次后自动重试成功', async () => {
    const binary = createBinary(90 * 1024);
    const digest = sha512(binary);
    const dest = path.join(tmp, 'installer.exe');
    let failures = 2;
    let calls = 0;
    const fetchImpl: FetchLike = async () => {
      calls += 1;
      if (failures > 0) {
        failures -= 1;
        throw new Error('connect ETIMEDOUT');
      }
      return streamResponse([binary], 200, { 'content-length': String(binary.length) });
    };
    const result = await downloadUpdateAsset({
      url: 'https://downloads.github.test/installer.exe',
      destPath: dest,
      expectedSize: binary.length,
      expectedSha512: digest,
      fetchImpl,
      retry: { baseDelayMs: 1, maxDelayMs: 1, jitterMs: 0 },
    });
    expect(calls).toBe(3);
    expect(result.size).toBe(binary.length);
    expect(fs.readFileSync(dest).equals(binary)).toBe(true);
  });

  test('单流下载超出重试预算后失败并保留 .part 以便续传', async () => {
    const binary = createBinary(90 * 1024);
    const digest = sha512(binary);
    const dest = path.join(tmp, 'installer.exe');
    let calls = 0;
    const fetchImpl: FetchLike = async () => {
      calls += 1;
      if (calls === 1) {
        const body = (async function* () {
          yield binary.subarray(0, 20_000);
          throw new Error('socket hang up');
        })();
        return new TestResponse(200, '', body, { 'content-length': String(binary.length) });
      }
      throw new Error('connect ECONNREFUSED');
    };
    await expect(
      downloadUpdateAsset({
        url: 'https://downloads.github.test/installer.exe',
        destPath: dest,
        expectedSize: binary.length,
        expectedSha512: digest,
        fetchImpl,
        retry: { streamAttempts: 3, baseDelayMs: 1, maxDelayMs: 1, jitterMs: 0 },
      })
    ).rejects.toMatchObject({ code: 'network' });
    expect(calls).toBe(3);
    expect(fs.existsSync(dest)).toBe(false);
    expect(fs.existsSync(`${dest}.part`)).toBe(true);
    expect(fs.statSync(`${dest}.part`).size).toBe(20_000);
  });

  test('响应头长时间未返回时按超时中止并自动重试成功', async () => {
    const binary = createBinary(60 * 1024);
    const digest = sha512(binary);
    const dest = path.join(tmp, 'installer.exe');
    let hungOnce = false;
    const fetchImpl: FetchLike = async (_url, init) => {
      if (!hungOnce) {
        hungOnce = true;
        const signal = init?.signal;
        return await new Promise<FetchResponseLike>((_resolve, reject) => {
          if (!signal) return;
          if (signal.aborted) {
            reject(new Error('The operation was aborted'));
            return;
          }
          signal.addEventListener('abort', () => reject(new Error('The operation was aborted')), { once: true });
        });
      }
      return streamResponse([binary], 200, { 'content-length': String(binary.length) });
    };
    const result = await downloadUpdateAsset({
      url: 'https://downloads.github.test/installer.exe',
      destPath: dest,
      expectedSize: binary.length,
      expectedSha512: digest,
      fetchImpl,
      headersTimeoutMs: 40,
      retry: { baseDelayMs: 1, maxDelayMs: 1, jitterMs: 0 },
    });
    expect(hungOnce).toBe(true);
    expect(result.size).toBe(binary.length);
    expect(fs.readFileSync(dest).equals(binary)).toBe(true);
  });

});
