/**
 * StarUp 桌面端更新核心（纯 Node 模块，不依赖 Electron 运行时）。
 *
 * 负责：
 * - 解析日历版本号并按数字比较；
 * - 从 GitHub Releases 选择高于当前版本的稳定版；
 * - 读取 electron-builder 生成的 latest*.yml，选择当前平台/架构的安装包并校验元数据；
 * - 流式下载、断点续传、SHA-512 校验与原子落盘。
 *
 * 安装（Windows NSIS 静默安装 / macOS 应用包替换）由 UpdateManager 注入的回调完成。
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import * as YAML from 'yaml';

export type UpdatePhase =
  | 'idle'
  | 'checking'
  | 'available'
  | 'downloading'
  | 'verifying'
  | 'paused'
  | 'ready'
  | 'installing'
  | 'up-to-date'
  | 'error';

export type UpdateErrorCode = 'network' | 'asset' | 'integrity' | 'permission' | 'install' | 'io' | 'unknown';
export type UpdateFailureCode = UpdateErrorCode | 'aborted';
export type UpdateInstallMode = 'silent' | 'auto-replace' | 'guided-dmg' | 'none';

export interface UpdateState {
  phase: UpdatePhase;
  currentVersion: string;
  latestVersion?: string;
  releaseName?: string;
  releaseNotes?: string;
  releaseUrl?: string;
  publishedAt?: string;
  assetName?: string;
  assetSize?: number;
  sha512?: string;
  downloadedBytes: number;
  percent: number;
  bytesPerSecond?: number;
  etaSeconds?: number;
  error?: string;
  errorCode?: UpdateErrorCode;
  checkedAt?: number;
  readyAt?: number;
  platform: string;
  arch: string;
  installMode?: UpdateInstallMode;
  canInstall: boolean;
  canPause: boolean;
  canResume: boolean;
  supportsAutoUpdate: boolean;
  notice?: string;
}

export interface UpdateInstallPlan {
  mode: UpdateInstallMode;
  filePath: string;
  version: string;
  assetName: string;
}

export class UpdateError extends Error {
  code: UpdateFailureCode;
  constructor(code: UpdateFailureCode, message: string) {
    super(message);
    this.name = 'UpdateError';
    this.code = code;
  }
}

/** 仅描述更新核心实际使用的 fetch 子集，便于测试注入与避免 DOM 类型依赖。 */
export interface FetchResponseLike {
  ok: boolean;
  status: number;
  headers: { get(name: string): string | null };
  body: any;
  text(): Promise<string>;
  json(): Promise<any>;
}

export type FetchLike = (
  url: string,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    signal?: AbortSignal;
    redirect?: 'follow' | 'error' | 'manual';
  }
) => Promise<FetchResponseLike>;

export interface GitHubReleaseAsset {
  name?: unknown;
  size?: unknown;
  browser_download_url?: unknown;
}

export interface GitHubRelease {
  tag_name?: unknown;
  name?: unknown;
  body?: unknown;
  html_url?: unknown;
  published_at?: unknown;
  draft?: unknown;
  prerelease?: unknown;
  assets?: unknown;
}

export interface UpdateAsset {
  name: string;
  url: string;
  size: number;
  sha512: string;
}

export interface UpdateCandidate {
  latestVersion: string;
  tag: string;
  releaseName: string;
  notes: string;
  releaseUrl: string;
  publishedAt?: string;
  asset: UpdateAsset | null;
  unavailableReason?: string;
}

export interface ManifestFile {
  url: string;
  sha512: string;
  size: number;
}

export interface ParsedUpdateManifest {
  version?: string;
  files: ManifestFile[];
}

const MAX_RELEASE_NOTES = 6000;
const SAFE_ASSET_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,180}$/;
const SHA512_BASE64 = /^[A-Za-z0-9+/]{86}==$/;

export function parseSemver(input: unknown): number[] | null {
  if (typeof input !== 'string') return null;
  const m = /^v?(\d{1,4})\.(\d{1,4})\.(\d{1,6})$/.exec(input.trim());
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

export function compareSemver(a: number[], b: number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const diff = (a[i] || 0) - (b[i] || 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

export function isValidSha512(value: unknown): value is string {
  return typeof value === 'string' && SHA512_BASE64.test(value);
}

function trimBase(base: string): string {
  return String(base || '').replace(/\/+$/, '');
}

export function expectedAssetUrl(downloadBase: string, tag: string, assetName: string): string {
  return `${trimBase(downloadBase)}/${encodeURIComponent(tag)}/${encodeURIComponent(assetName)}`;
}

/** 根据平台/架构选安装包文件名。不支持的平台返回 null。 */
export function assetNameForTarget(version: string, platform: string, arch: string): string | null {
  if (!parseSemver(version)) return null;
  if (platform === 'win32') {
    return arch === 'x64' ? `StarUp-${version}-win-x64-setup.exe` : null;
  }
  if (platform === 'darwin') {
    if (arch !== 'x64' && arch !== 'arm64') return null;
    return `StarUp-${version}-mac-${arch}.dmg`;
  }
  return null;
}

export function manifestNameForPlatform(platform: string): string | null {
  if (platform === 'win32') return 'latest.yml';
  if (platform === 'darwin') return 'latest-mac.yml';
  return null;
}

export function platformDisplayName(platform: string, arch: string): string {
  const os = platform === 'win32' ? 'Windows' : platform === 'darwin' ? 'macOS' : platform;
  return `${os} ${arch}`;
}

/**
 * 从 Releases 列表选择严格高于当前版本的最高稳定版本。
 * 跳过草稿、预发布与无法解析的 tag。
 */
export function selectLatestRelease(
  payload: unknown,
  currentVersion: string
): { version: string; tag: string; parsed: number[]; release: GitHubRelease } | null {
  if (!Array.isArray(payload)) return null;
  let best: { parsed: number[]; tag: string; release: GitHubRelease } | null = null;
  for (const raw of payload) {
    const release = raw as GitHubRelease;
    if (!release || typeof release !== 'object') continue;
    if (release.draft || release.prerelease) continue;
    const tag = typeof release.tag_name === 'string' ? release.tag_name.trim() : '';
    const parsed = parseSemver(tag);
    if (!parsed) continue;
    if (!best || compareSemver(parsed, best.parsed) > 0) best = { parsed, tag, release };
  }
  const currentParsed = parseSemver(currentVersion) || [0, 0, 0];
  if (!best || compareSemver(best.parsed, currentParsed) <= 0) return null;
  return { ...best, version: best.parsed.join('.') };
}

function safeGithubUrl(value: unknown, fallback: string): string {
  if (typeof value === 'string' && /^https:\/\/github\.com\//i.test(value.trim())) return value.trim();
  return fallback;
}

async function requestText(
  fetchImpl: FetchLike,
  url: string,
  init: { headers?: Record<string, string>; signal?: AbortSignal },
  timeoutMs: number,
  label: string
): Promise<{ ok: boolean; status: number; text: string }> {
  const controller = new AbortController();
  const callerSignal = init.signal;
  let abortedByCaller = false;
  const onCallerAbort = () => {
    abortedByCaller = true;
    controller.abort();
  };
  if (callerSignal) {
    if (callerSignal.aborted) controller.abort();
    else callerSignal.addEventListener('abort', onCallerAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, {
      method: 'GET',
      headers: { 'User-Agent': 'StarUp-Updater', ...(init.headers || {}) },
      signal: controller.signal,
      redirect: 'follow',
    });
    let text = '';
    try {
      text = await res.text();
    } catch (err) {
      if (abortedByCaller) throw new UpdateError('aborted', '已暂停下载');
      if (controller.signal.aborted) throw new UpdateError('network', `${label}超时，请稍后重试`);
      throw err;
    }
    return { ok: Boolean(res.ok), status: Number(res.status) || 0, text };
  } catch (err: any) {
    if (err instanceof UpdateError) throw err;
    if (abortedByCaller) throw new UpdateError('aborted', '已暂停下载');
    if (controller.signal.aborted) throw new UpdateError('network', `${label}超时，请稍后重试`);
    const message = err && err.message ? String(err.message).slice(0, 140) : '网络不可用';
    throw new UpdateError('network', `${label}失败：${message}`);
  } finally {
    clearTimeout(timer);
    if (callerSignal) callerSignal.removeEventListener('abort', onCallerAbort);
  }
}

/** 请求 GitHub Releases 列表；返回原始数组，由 selectLatestRelease 处理。 */
export async function fetchReleases(
  fetchImpl: FetchLike,
  apiBase: string,
  repo: string,
  timeoutMs = 10000
): Promise<unknown[]> {
  const url = `${trimBase(apiBase)}/repos/${repo}/releases?per_page=30`;
  const res = await requestText(
    fetchImpl,
    url,
    { headers: { Accept: 'application/vnd.github+json' } },
    timeoutMs,
    '检查更新'
  );
  if (!res.ok) throw new UpdateError('network', `更新服务返回 HTTP ${res.status}，请稍后重试`);
  let payload: unknown;
  try {
    payload = JSON.parse(res.text);
  } catch {
    throw new UpdateError('network', '更新服务返回了无法识别的数据，请稍后重试');
  }
  if (!Array.isArray(payload)) throw new UpdateError('network', '更新服务返回了无法识别的数据，请稍后重试');
  return payload;
}

/** 解析 electron-builder 的 latest.yml / latest-mac.yml（支持 files 数组与顶层单文件两种结构）。 */
export function parseUpdateManifest(text: string): ParsedUpdateManifest {
  let doc: any;
  try {
    doc = YAML.parse(text);
  } catch {
    throw new UpdateError('asset', '更新清单格式无法解析');
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    throw new UpdateError('asset', '更新清单格式无法识别');
  }
  const rawFiles: any[] = Array.isArray(doc.files)
    ? doc.files
    : [{ url: doc.path, sha512: doc.sha512, size: doc.size }];
  const files: ManifestFile[] = [];
  for (const raw of rawFiles) {
    if (!raw || typeof raw !== 'object') continue;
    const url = typeof raw.url === 'string' ? raw.url : '';
    if (!url) continue;
    files.push({
      url,
      sha512: typeof raw.sha512 === 'string' ? raw.sha512.trim() : '',
      size: Number(raw.size),
    });
  }
  return {
    version: doc.version !== undefined && doc.version !== null ? String(doc.version) : undefined,
    files,
  };
}

export interface ResolveCandidateOptions {
  repo: string;
  platform: string;
  arch: string;
  downloadBase: string;
  releasesUrl: string;
  fetchImpl: FetchLike;
  timeoutMs?: number;
}

/**
 * 把一条 GitHub Release 解析为更新候选。
 * 清单或资产缺失/不一致时不抛错，而是返回 asset=null 与 unavailableReason，让用户可回退到发布页。
 * 网络错误会抛出 UpdateError('network')。
 */
export async function resolveUpdateCandidate(
  release: GitHubRelease,
  version: string,
  tag: string,
  options: ResolveCandidateOptions
): Promise<UpdateCandidate> {
  const latestVersion = version;
  const htmlUrl = safeGithubUrl(release.html_url, options.releasesUrl);
  const releaseName =
    typeof release.name === 'string' && release.name.trim() ? release.name.trim() : `StarUp ${latestVersion}`;
  const rawNotes = typeof release.body === 'string' ? release.body.trim() : '';
  const notes = rawNotes.length > MAX_RELEASE_NOTES ? `${rawNotes.slice(0, MAX_RELEASE_NOTES)}…` : rawNotes;
  const publishedAt = typeof release.published_at === 'string' ? release.published_at : undefined;
  const base: UpdateCandidate = {
    latestVersion,
    tag,
    releaseName,
    notes,
    releaseUrl: htmlUrl,
    publishedAt,
    asset: null,
  };
  const fail = (reason: string): UpdateCandidate => ({ ...base, unavailableReason: reason });

  const manifestName = manifestNameForPlatform(options.platform);
  const assetName = assetNameForTarget(latestVersion, options.platform, options.arch);
  if (!manifestName || !assetName) {
    return fail(`当前平台（${platformDisplayName(options.platform, options.arch)}）暂不支持应用内更新，请前往发布页下载。`);
  }

  const releaseAssets: GitHubReleaseAsset[] = Array.isArray(release.assets)
    ? (release.assets as GitHubReleaseAsset[])
    : [];
  const byName = (name: string) => releaseAssets.find((a) => a && typeof a === 'object' && a.name === name);
  const manifestAsset = byName(manifestName);
  if (!manifestAsset) return fail('当前发布缺少更新清单，请前往 GitHub Release 手动下载安装包。');
  if (typeof manifestAsset.size === 'number' && manifestAsset.size > 512 * 1024) {
    return fail('更新清单大小异常，已拒绝使用，请前往 GitHub Release 手动下载。');
  }

  const manifestUrl = expectedAssetUrl(options.downloadBase, tag, manifestName);
  const res = await requestText(
    options.fetchImpl,
    manifestUrl,
    { headers: { Accept: 'application/octet-stream' } },
    options.timeoutMs || 10000,
    '获取更新清单'
  );
  if (!res.ok) throw new UpdateError('network', `更新服务返回 HTTP ${res.status}，请稍后重试`);

  let manifest: ParsedUpdateManifest;
  try {
    manifest = parseUpdateManifest(res.text);
  } catch (err: any) {
    return fail(`${err?.message || '更新清单格式异常'}，请前往 GitHub Release 手动下载。`);
  }
  if (manifest.version && manifest.version !== latestVersion) {
    return fail('更新清单版本与发布不一致，已拒绝使用，请前往 GitHub Release 手动下载。');
  }
  const entry = manifest.files.find((f) => f.url === assetName);
  if (!entry) return fail('当前发布尚未提供适用于此设备的安装包，请稍后重试或前往 GitHub Release 下载。');
  if (!SAFE_ASSET_NAME.test(assetName)) {
    return fail('更新资产名称不安全，已拒绝使用，请前往 GitHub Release 下载。');
  }
  const releaseAsset = byName(assetName);
  if (!releaseAsset) return fail('更新清单引用的安装包不在当前发布中，已拒绝使用，请前往 GitHub Release 下载。');
  if (!isValidSha512(entry.sha512) || !Number.isSafeInteger(entry.size) || entry.size <= 0) {
    return fail('更新清单中的校验信息无效，已拒绝自动更新，请前往 GitHub Release 下载。');
  }
  if (typeof releaseAsset.size === 'number' && releaseAsset.size !== entry.size) {
    return fail('更新清单与发布资产大小不一致，已拒绝自动更新，请前往 GitHub Release 下载。');
  }

  return {
    ...base,
    asset: {
      name: assetName,
      url: expectedAssetUrl(options.downloadBase, tag, assetName),
      size: entry.size,
      sha512: entry.sha512,
    },
  };
}

/** 以流式方式计算文件 SHA-512 的 base64 值（与 electron-builder 清单一致）。 */
export function sha512FileBase64(filePath: string): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const hash = crypto.createHash('sha512');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', (err: any) => reject(new UpdateError('io', `读取安装包失败：${err?.message || err}`)));
    stream.on('end', () => resolve(hash.digest('base64')));
  });
}

function friendlyNetworkError(err: any): string {
  const message = err && err.message ? String(err.message) : '网络不可用';
  return message.length > 160 ? `${message.slice(0, 160)}…` : message;
}

async function replaceFile(sourcePath: string, destPath: string): Promise<void> {
  try {
    await fs.promises.rename(sourcePath, destPath);
  } catch (err: any) {
    if (err && (err.code === 'EEXIST' || err.code === 'EPERM' || err.code === 'EACCES')) {
      try {
        await fs.promises.unlink(destPath);
      } catch (unlinkErr: any) {
        if (!unlinkErr || unlinkErr.code !== 'ENOENT') {
          throw new UpdateError('io', `无法替换旧安装包：${friendlyNetworkError(unlinkErr)}`);
        }
      }
      try {
        await fs.promises.rename(sourcePath, destPath);
        return;
      } catch (renameErr: any) {
        throw new UpdateError('io', `无法写入安装包：${friendlyNetworkError(renameErr)}`);
      }
    }
    throw new UpdateError('io', `无法写入安装包：${friendlyNetworkError(err)}`);
  }
}

async function drainResponseBody(res: FetchResponseLike): Promise<void> {
  try {
    if (res.body && typeof res.body.cancel === 'function') await res.body.cancel();
  } catch {
    /* 释放失败不影响结果 */
  }
}

export interface DownloadUpdateOptions {
  url: string;
  destPath: string;
  expectedSize: number;
  expectedSha512: string;
  fetchImpl: FetchLike;
  signal?: AbortSignal;
  onProgress?: (downloadedBytes: number, totalBytes: number) => void;
  /** 文件下载完成、开始计算 SHA-512 前触发。 */
  onVerifying?: () => void;
}

export interface DownloadUpdateResult {
  filePath: string;
  size: number;
}

/**
 * 下载安装包到 destPath：先写 .part（支持 HTTP Range 续传），大小与 SHA-512 全部通过后原子改名。
 * 网络中断保留 .part 以便续传；完整性校验失败会删除损坏的 .part。
 */
export async function downloadUpdateAsset(options: DownloadUpdateOptions): Promise<DownloadUpdateResult> {
  const { url, destPath, expectedSize, expectedSha512, fetchImpl, signal } = options;
  if (!isValidSha512(expectedSha512) || !Number.isSafeInteger(expectedSize) || expectedSize <= 0) {
    throw new UpdateError('asset', '安装包校验信息无效，已拒绝下载');
  }
  try {
    await fs.promises.mkdir(path.dirname(destPath), { recursive: true });
  } catch (err: any) {
    throw new UpdateError('io', `无法创建更新目录：${friendlyNetworkError(err)}`);
  }
  const partPath = `${destPath}.part`;

  // 已下载完成的文件：先校验再复用。
  try {
    const stat = await fs.promises.stat(destPath);
    if (stat.isFile() && stat.size === expectedSize) {
      const digest = await sha512FileBase64(destPath);
      if (digest === expectedSha512) return { filePath: destPath, size: expectedSize };
    }
    await fs.promises.unlink(destPath).catch(() => undefined);
  } catch (err: any) {
    if (!err || err.code !== 'ENOENT') {
      if (err instanceof UpdateError) throw err;
      throw new UpdateError('io', `无法读取已有安装包：${friendlyNetworkError(err)}`);
    }
  }

  let existing = 0;
  try {
    existing = (await fs.promises.stat(partPath)).size;
  } catch (err: any) {
    if (!err || err.code !== 'ENOENT') {
      throw new UpdateError('io', `无法读取下载缓存：${friendlyNetworkError(err)}`);
    }
  }
  if (existing > expectedSize) {
    await fs.promises.unlink(partPath).catch(() => undefined);
    existing = 0;
  }
  if (existing === expectedSize) {
    options.onVerifying?.();
    const digest = await sha512FileBase64(partPath);
    if (digest === expectedSha512) {
      await replaceFile(partPath, destPath);
      return { filePath: destPath, size: expectedSize };
    }
    await fs.promises.unlink(partPath).catch(() => undefined);
    existing = 0;
  }
  if (signal?.aborted) throw new UpdateError('aborted', '已暂停下载');

  const headers: Record<string, string> = {
    'User-Agent': 'StarUp-Updater',
    'Accept-Encoding': 'identity',
  };
  if (existing > 0) headers.Range = `bytes=${existing}-`;

  let res: FetchResponseLike;
  try {
    res = await fetchImpl(url, { headers, redirect: 'follow', signal });
  } catch (err: any) {
    if (signal?.aborted) throw new UpdateError('aborted', '已暂停下载');
    throw new UpdateError('network', `下载连接失败：${friendlyNetworkError(err)}`);
  }
  if (res.status === 416) {
    await fs.promises.unlink(partPath).catch(() => undefined);
    throw new UpdateError('network', '下载已中断，请重试以重新开始');
  }
  if (!res.ok) {
    await drainResponseBody(res);
    throw new UpdateError('network', `下载更新失败：服务器返回 HTTP ${res.status}`);
  }
  let append = false;
  if (existing > 0 && res.status === 206) {
    const contentRange = res.headers.get('content-range') || '';
    const m = /^bytes (\d+)-(\d+)\/(\d+|\*)$/i.exec(contentRange.trim());
    if (!m || Number(m[1]) !== existing) {
      await drainResponseBody(res);
      throw new UpdateError('network', '下载响应范围异常，请重试');
    }
    append = true;
  } else if (res.status !== 200) {
    await drainResponseBody(res);
    throw new UpdateError('network', `下载更新失败：服务器返回 HTTP ${res.status}`);
  }
  if (!res.body) throw new UpdateError('network', '下载响应为空，请重试');

  let downloaded = append ? existing : 0;
  let lastReportAt = 0;
  let handle: fs.promises.FileHandle | null = null;
  try {
    handle = await fs.promises.open(partPath, append ? 'a' : 'w');
    for await (const raw of res.body as AsyncIterable<Uint8Array>) {
      if (signal?.aborted) throw new UpdateError('aborted', '已暂停下载');
      const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
      if (!chunk.length) continue;
      downloaded += chunk.length;
      if (downloaded > expectedSize) {
        throw new UpdateError('asset', '下载内容超出预期大小，已中止');
      }
      let offset = 0;
      while (offset < chunk.length) {
        const { bytesWritten } = await handle.write(chunk, offset, chunk.length - offset);
        if (!bytesWritten) throw new UpdateError('io', '写入安装包失败：磁盘空间不足或目录不可写');
        offset += bytesWritten;
      }
      const now = Date.now();
      if (options.onProgress && (now - lastReportAt >= 120 || downloaded === expectedSize)) {
        lastReportAt = now;
        options.onProgress(downloaded, expectedSize);
      }
    }
    if (options.onProgress) options.onProgress(downloaded, expectedSize);
  } catch (err: any) {
    await handle?.close().catch(() => undefined);
    handle = null;
    if (err instanceof UpdateError) throw err;
    if (signal?.aborted) throw new UpdateError('aborted', '已暂停下载');
    throw new UpdateError('network', `下载中断：${friendlyNetworkError(err)}`);
  } finally {
    if (handle) await handle.close().catch(() => undefined);
  }

  if (downloaded !== expectedSize) {
    // 保留 .part，下次从当前位置续传。
    throw new UpdateError(
      'network',
      `下载未完成（已下载 ${downloaded} / ${expectedSize} 字节），请重试继续下载`
    );
  }
  options.onVerifying?.();
  if (signal?.aborted) throw new UpdateError('aborted', '已暂停下载');
  const digest = await sha512FileBase64(partPath);
  if (digest !== expectedSha512) {
    await fs.promises.unlink(partPath).catch(() => undefined);
    throw new UpdateError('integrity', '安装包完整性校验失败，已删除损坏文件，请重新下载');
  }
  await replaceFile(partPath, destPath);
  return { filePath: destPath, size: expectedSize };
}
