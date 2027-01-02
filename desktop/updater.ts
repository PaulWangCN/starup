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
  /** 若失败来自上游 HTTP 响应，记录状态码（如 403 限流、404 该版本尚无更新清单）。 */
  httpStatus?: number;
  constructor(code: UpdateFailureCode, message: string, httpStatus?: number) {
    super(message);
    this.name = 'UpdateError';
    this.code = code;
    this.httpStatus = httpStatus;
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

export interface ReleaseCandidate {
  version: string;
  tag: string;
  parsed: number[];
  release: GitHubRelease;
}

/**
 * 列出严格高于当前版本的稳定版本候选，按版本号从高到低排序。
 * 跳过草稿、预发布与无法解析的 tag。Atom 回退可能需要逐个尝试（订阅里可能混入尚未发布 Release 的 tag）。
 */
export function listCandidateReleases(payload: unknown, currentVersion: string): ReleaseCandidate[] {
  if (!Array.isArray(payload)) return [];
  const currentParsed = parseSemver(currentVersion) || [0, 0, 0];
  const out: ReleaseCandidate[] = [];
  for (const raw of payload) {
    const release = raw as GitHubRelease;
    if (!release || typeof release !== 'object') continue;
    if (release.draft || release.prerelease) continue;
    const tag = typeof release.tag_name === 'string' ? release.tag_name.trim() : '';
    const parsed = parseSemver(tag);
    if (!parsed) continue;
    if (compareSemver(parsed, currentParsed) <= 0) continue;
    out.push({ parsed, tag, release, version: parsed.join('.') });
  }
  out.sort((a, b) => compareSemver(b.parsed, a.parsed));
  return out;
}

/**
 * 从 Releases 列表选择严格高于当前版本的最高稳定版本。
 * 跳过草稿、预发布与无法解析的 tag。
 */
export function selectLatestRelease(
  payload: unknown,
  currentVersion: string
): ReleaseCandidate | null {
  return listCandidateReleases(payload, currentVersion)[0] ?? null;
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

/** GitHub Releases Atom 订阅地址：`${releasesUrl}.atom`（已带 .atom 时不重复拼接）。 */
export function releasesAtomUrl(releasesUrl: string): string {
  const base = trimBase(releasesUrl);
  return /\.atom$/i.test(base) ? base : `${base}.atom`;
}

/** 解码 XML/HTML 基本实体（&amp; 最后处理，避免二次解码）。 */
function decodeXmlEntities(input: string): string {
  const fromCodePoint = (code: number): string => {
    if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return '';
    try {
      return String.fromCodePoint(code);
    } catch {
      return '';
    }
  };
  return String(input || '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) => fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec: string) => fromCodePoint(Number(dec)))
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&');
}

/** 去掉 HTML 标签并解码实体，得到纯文本（用于 Atom 的 content/summary）。 */
function htmlToPlainText(input: string): string {
  const withBreaks = String(input || '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(?:p|div|li|h[1-6]|tr|pre)>/gi, '\n')
    .replace(/<[^>]*>/g, '');
  return decodeXmlEntities(withBreaks)
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function atomTagText(entry: string, tagName: string): string {
  const re = new RegExp(`<${tagName}\\b[^>]*>([\\s\\S]*?)<\\/${tagName}>`, 'i');
  const match = re.exec(entry);
  return match ? match[1] : '';
}

function normalizeGithubHref(href: string): string {
  const value = String(href || '').trim();
  if (!value) return '';
  if (value.startsWith('/')) return `https://github.com${value}`;
  return value;
}

function atomEntryLink(entry: string): string {
  const linkRe = /<link\b[^>]*>/gi;
  let fallback = '';
  let match: RegExpExecArray | null;
  while ((match = linkRe.exec(entry))) {
    const hrefMatch = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(match[0]);
    const href = hrefMatch ? normalizeGithubHref(decodeXmlEntities(hrefMatch[1] ?? hrefMatch[2] ?? '')) : '';
    if (!href) continue;
    if (/\/releases\/tag\//i.test(href)) return href;
    if (!fallback && /\/releases\//i.test(href)) fallback = href;
  }
  return fallback;
}

function decodeAtomTag(value: string): string {
  const raw = String(value || '').trim();
  if (!raw) return '';
  try {
    return decodeURIComponent(raw).trim();
  } catch {
    return raw;
  }
}

function atomEntryTag(href: string, entry: string): string {
  const fromHref = /\/releases\/tag\/([^/?#]+)/i.exec(href || '');
  if (fromHref) return decodeAtomTag(fromHref[1]);
  const idText = decodeXmlEntities(atomTagText(entry, 'id')).trim();
  const fromId =
    /Repository\/\d+\/([^/?#]+)$/.exec(idText) || /\/releases\/tag\/([^/?#]+)$/.exec(idText);
  if (fromId) return decodeAtomTag(fromId[1]);
  return '';
}

/** 仅按 tag 判断预发布；无法判断时返回 false（不主动排除）。 */
function isPrereleaseTag(tag: string): boolean {
  const match = /^v?\d{1,4}\.\d{1,4}\.\d{1,6}(.*)$/.exec(String(tag || '').trim());
  if (!match) return false;
  return match[1].length > 0;
}

function atomContentText(raw: string): string {
  const value = String(raw || '').trim();
  if (!value) return '';
  const cdata = /^<!\[CDATA\[([\s\S]*?)\]\]>$/.exec(value);
  if (cdata) return htmlToPlainText(cdata[1]);
  // Atom 的 content 是 XML 转义后的 HTML：先解 XML 实体，再去标签，最后解 HTML 实体。
  return htmlToPlainText(decodeXmlEntities(value));
}

/** 解析 GitHub Releases Atom 订阅为 GitHubRelease 数组（无 assets 信息）。 */
export function parseReleasesAtom(xml: string): GitHubRelease[] {
  if (typeof xml !== 'string' || !/<feed\b/i.test(xml)) return [];
  const releases: GitHubRelease[] = [];
  const entryRe = /<entry\b[^>]*>([\s\S]*?)<\/entry>/gi;
  let match: RegExpExecArray | null;
  while ((match = entryRe.exec(xml))) {
    const entry = match[1];
    const href = atomEntryLink(entry);
    const tag = atomEntryTag(href, entry);
    if (!tag) continue;
    const title = htmlToPlainText(atomTagText(entry, 'title'));
    const updated = decodeXmlEntities(atomTagText(entry, 'updated') || atomTagText(entry, 'published')).trim();
    const rawContent = atomTagText(entry, 'content') || atomTagText(entry, 'summary');
    releases.push({
      tag_name: tag,
      name: title || `StarUp ${tag}`,
      body: atomContentText(rawContent),
      html_url: href || undefined,
      published_at: updated || undefined,
      draft: false,
      prerelease: isPrereleaseTag(tag),
    });
  }
  return releases;
}

/** 请求 GitHub Releases Atom 订阅（不经过 GitHub API，不受 API 限流影响）。 */
export async function fetchReleasesAtom(
  fetchImpl: FetchLike,
  releasesUrl: string,
  timeoutMs = 10000
): Promise<GitHubRelease[]> {
  const url = releasesAtomUrl(releasesUrl);
  const res = await requestText(
    fetchImpl,
    url,
    { headers: { Accept: 'application/atom+xml, application/xml;q=0.9, text/xml;q=0.8' } },
    timeoutMs,
    '检查更新'
  );
  if (!res.ok) throw new UpdateError('network', `更新服务返回 HTTP ${res.status}，请稍后重试`);
  if (!/<feed\b/i.test(res.text)) {
    throw new UpdateError('network', '更新服务返回了无法识别的数据，请稍后重试');
  }
  return parseReleasesAtom(res.text);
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
  /**
   * 发布资产列表是否可知。API 正常路径为 true（默认），会与 release.assets 做交叉校验；
   * Atom 回退路径拿不到资产列表，传 false 跳过「清单/安装包是否在当前发布」「资产大小一致」两项交叉校验，
   * 仍校验清单版本、文件条目、sha512 与 size 合法性及资产名安全性。
   */
  assetsKnown?: boolean;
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

  const assetsKnown = options.assetsKnown !== false;
  const releaseAssets: GitHubReleaseAsset[] = Array.isArray(release.assets)
    ? (release.assets as GitHubReleaseAsset[])
    : [];
  const byName = (name: string) => releaseAssets.find((a) => a && typeof a === 'object' && a.name === name);
  if (assetsKnown) {
    const manifestAsset = byName(manifestName);
    if (!manifestAsset) return fail('当前发布缺少更新清单，请前往 GitHub Release 手动下载安装包。');
    if (typeof manifestAsset.size === 'number' && manifestAsset.size > 512 * 1024) {
      return fail('更新清单大小异常，已拒绝使用，请前往 GitHub Release 手动下载。');
    }
  }

  const manifestUrl = expectedAssetUrl(options.downloadBase, tag, manifestName);
  const res = await requestText(
    options.fetchImpl,
    manifestUrl,
    { headers: { Accept: 'application/octet-stream' } },
    options.timeoutMs || 10000,
    '获取更新清单'
  );
  if (!res.ok) throw new UpdateError('network', `更新服务返回 HTTP ${res.status}，请稍后重试`, res.status);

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
  const releaseAsset = assetsKnown ? byName(assetName) : undefined;
  if (assetsKnown && !releaseAsset) {
    return fail('更新清单引用的安装包不在当前发布中，已拒绝使用，请前往 GitHub Release 下载。');
  }
  if (!isValidSha512(entry.sha512) || !Number.isSafeInteger(entry.size) || entry.size <= 0) {
    return fail('更新清单中的校验信息无效，已拒绝自动更新，请前往 GitHub Release 下载。');
  }
  if (releaseAsset && typeof releaseAsset.size === 'number' && releaseAsset.size !== entry.size) {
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

// ------------------------------------------------------------ 并行分片下载
/** 低于该大小的文件走单流（一次请求），避免多次往返；达到阈值的安装包按多连接分片下载。 */
const SEGMENTED_MIN_FILE_BYTES = 4 * 1024 * 1024;
const SEGMENTED_MIN_SEGMENT_BYTES = 1024 * 1024;
const SEGMENTED_MAX_SEGMENT_BYTES = 2 * 1024 * 1024;
const SEGMENTED_MAX_CONNECTIONS = 8;

/** 传输层能力（由传输实现通过可选方法 `transportCaps(url)` 提供；用鸭子类型探测，不 import update-fetch）。 */
export interface TransportCaps {
  kind: 'node' | 'node-proxy' | 'chromium';
  maxConnectionsPerHost: number;
  honorsAbortSignal: boolean;
}

/** updater 侧使用的 fetch 扩展形态：可附带能力探测方法与备选传输列表。 */
export type TransportAwareFetch = FetchLike & {
  transportCaps?: (url: string) => Promise<TransportCaps>;
  alternates?: FetchLike[];
};

function defaultTransportCaps(): TransportCaps {
  return { kind: 'node', maxConnectionsPerHost: SEGMENTED_MAX_CONNECTIONS, honorsAbortSignal: true };
}

function sanitizeTransportCaps(raw: any): TransportCaps | null {
  if (!raw || typeof raw !== 'object') return null;
  const kind = raw.kind === 'node' || raw.kind === 'node-proxy' || raw.kind === 'chromium' ? raw.kind : 'node';
  const limit = Number(raw.maxConnectionsPerHost);
  const maxConnectionsPerHost =
    Number.isFinite(limit) && limit >= 1 ? Math.floor(limit) : SEGMENTED_MAX_CONNECTIONS;
  const honorsAbortSignal = typeof raw.honorsAbortSignal === 'boolean' ? raw.honorsAbortSignal : true;
  return { kind, maxConnectionsPerHost, honorsAbortSignal };
}

/**
 * 探测 fetchImpl 对某个 URL 的传输能力（鸭子类型，不 import update-fetch）。
 * 缺少 transportCaps 方法、抛错或返回值非法时回退默认能力：8 连接上限、响应 AbortSignal。
 */
export async function probeTransportCaps(fetchImpl: FetchLike, url: string): Promise<TransportCaps> {
  const probe = (fetchImpl as TransportAwareFetch).transportCaps;
  if (typeof probe !== 'function') return defaultTransportCaps();
  try {
    return sanitizeTransportCaps(await probe.call(fetchImpl, url)) ?? defaultTransportCaps();
  } catch {
    return defaultTransportCaps();
  }
}

/** 取首个备选传输（切换目标）；没有则返回 null。 */
function alternateTransportOf(fetchImpl: FetchLike): FetchLike | null {
  const alternates = (fetchImpl as TransportAwareFetch).alternates;
  if (!Array.isArray(alternates) || !alternates.length) return null;
  return typeof alternates[0] === 'function' ? alternates[0] : null;
}

/** 网络重试与超时的生产默认值；测试可通过 DownloadUpdateOptions 覆盖为更小的值。 */
const DEFAULT_SEGMENT_ATTEMPTS = 5;
const DEFAULT_STREAM_ATTEMPTS = 4;
const DEFAULT_RETRY_BASE_DELAY_MS = 500;
const DEFAULT_RETRY_MAX_DELAY_MS = 8000;
const DEFAULT_RETRY_JITTER_MS = 300;
const DEFAULT_HEADERS_TIMEOUT_MS = 30000;
const DEFAULT_IDLE_TIMEOUT_MS = 20000;

/** 下载重试参数：分片/单流的最大尝试次数（含首次）与指数退避范围。 */
export interface DownloadRetryOptions {
  /** 每个分片最多尝试次数（含首次），默认 5。 */
  segmentAttempts?: number;
  /** 单流整次下载最多尝试次数（含首次），默认 4。 */
  streamAttempts?: number;
  /** 退避基数（毫秒），默认 500。 */
  baseDelayMs?: number;
  /** 单次退避上限（毫秒），默认 8000。 */
  maxDelayMs?: number;
  /** 退避随机抖动上限（毫秒），默认 300。 */
  jitterMs?: number;
}

interface ResolvedRetryPolicy {
  segmentAttempts: number;
  streamAttempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
  jitterMs: number;
}

interface DownloadTuning {
  policy: ResolvedRetryPolicy;
  headersTimeoutMs: number;
  idleTimeoutMs: number;
}

function numericOption(value: unknown, fallback: number, min: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min) return fallback;
  return Math.floor(value);
}

function resolveDownloadTuning(options: {
  retry?: DownloadRetryOptions;
  headersTimeoutMs?: number;
  idleTimeoutMs?: number;
}): DownloadTuning {
  const retry = options.retry || {};
  const maxDelayMs = numericOption(retry.maxDelayMs, DEFAULT_RETRY_MAX_DELAY_MS, 0);
  const baseDelayMs = Math.min(maxDelayMs, numericOption(retry.baseDelayMs, DEFAULT_RETRY_BASE_DELAY_MS, 0));
  return {
    policy: {
      segmentAttempts: Math.max(1, numericOption(retry.segmentAttempts, DEFAULT_SEGMENT_ATTEMPTS, 1)),
      streamAttempts: Math.max(1, numericOption(retry.streamAttempts, DEFAULT_STREAM_ATTEMPTS, 1)),
      baseDelayMs,
      maxDelayMs,
      jitterMs: numericOption(retry.jitterMs, DEFAULT_RETRY_JITTER_MS, 0),
    },
    headersTimeoutMs: Math.max(1, numericOption(options.headersTimeoutMs, DEFAULT_HEADERS_TIMEOUT_MS, 1)),
    idleTimeoutMs: Math.max(1, numericOption(options.idleTimeoutMs, DEFAULT_IDLE_TIMEOUT_MS, 1)),
  };
}

/** 第 attempt 次重试（从 1 起）前的退避毫秒数：指数增长 + 抖动，上限 maxDelayMs。 */
function retryDelayForAttempt(attempt: number, policy: ResolvedRetryPolicy): number {
  const exponential = Math.min(policy.maxDelayMs, policy.baseDelayMs * Math.pow(2, Math.max(0, attempt - 1)));
  const jitter = policy.jitterMs > 0 ? Math.floor(Math.random() * (policy.jitterMs + 1)) : 0;
  return Math.max(0, Math.floor(exponential) + jitter);
}

/** 可被中止的等待；返回 true 表示等待正常结束，false 表示等待期间被中止。 */
function waitAbortable(ms: number, signal?: AbortSignal): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    if (signal?.aborted) {
      resolve(false);
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve(true);
    }, Math.max(0, ms));
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

interface RequestGuard {
  signal: AbortSignal;
  readonly timedOut: boolean;
  readonly honorsAbortSignal: boolean;
  onHeaders(): void;
  touch(): void;
  /** 等待响应：不响应 signal 的传输靠竞速计时器触发超时，晚到的响应会立刻释放 body。 */
  awaitResponse(fetchPromise: Promise<FetchResponseLike>): Promise<FetchResponseLike>;
  /** 等待流的下一块：不响应 signal 的传输靠竞速计时器触发空闲超时。 */
  nextChunk<T>(iterator: AsyncIterator<T>): Promise<IteratorResult<T>>;
  dispose(): void;
}

/** 内部标记：竞速模式下超时或外部中止先于底层 Promise 结束。 */
class RequestGuardAbortError extends Error {
  constructor() {
    super('request guard aborted');
    this.name = 'RequestGuardAbortError';
  }
}

/**
 * 为单次 HTTP 请求建立超时守卫：从发起到收到响应头受 headersTimeoutMs 限制，
 * 之后每收到一块数据重置 idleTimeoutMs 空闲计时；超时只中止本次请求，不影响整个下载，
 * 也区别于用户中止（外部 signal）。
 * honorsAbortSignal=false 的传输（如 Chromium net.fetch）不响应 AbortSignal，
 * 因此改用「超时竞速」：计时器一到立刻唤醒等待方，晚到的响应 body 会被立即取消释放连接。
 */
function createRequestGuard(
  external: AbortSignal | undefined,
  headersTimeoutMs: number,
  idleTimeoutMs: number,
  honorsAbortSignal = true
): RequestGuard {
  const controller = new AbortController();
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let waiters: Array<() => void> = [];
  const wakeAll = (): void => {
    const list = waiters;
    waiters = [];
    for (const wake of list) wake();
  };
  const arm = (ms: number): void => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      timedOut = true;
      if (!controller.signal.aborted) controller.abort();
      wakeAll();
    }, Math.max(1, ms));
  };
  const onExternalAbort = (): void => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (!controller.signal.aborted) controller.abort();
    wakeAll();
  };
  if (external) {
    if (external.aborted) controller.abort();
    else external.addEventListener('abort', onExternalAbort, { once: true });
  }
  if (!controller.signal.aborted) arm(headersTimeoutMs);

  /** 竞速：guard 已中止/计时器触发时立即抛内部标记；晚到的结果交给 onLate 释放。 */
  const race = <T>(promise: Promise<T>, onLate: (value: T) => void): Promise<T> => {
    if (honorsAbortSignal) return promise;
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const wake = (): void => {
        if (settled) return;
        settled = true;
        reject(new RequestGuardAbortError());
      };
      promise.then(
        (value) => {
          if (settled) {
            try {
              onLate(value);
            } catch {
              /* 释放晚到结果失败不影响主流程 */
            }
            return;
          }
          settled = true;
          const idx = waiters.indexOf(wake);
          if (idx >= 0) waiters.splice(idx, 1);
          resolve(value);
        },
        (err) => {
          if (settled) return;
          settled = true;
          const idx = waiters.indexOf(wake);
          if (idx >= 0) waiters.splice(idx, 1);
          reject(err);
        }
      );
      if (controller.signal.aborted) {
        wake();
        return;
      }
      waiters.push(wake);
    });
  };

  return {
    signal: controller.signal,
    get timedOut() {
      return timedOut;
    },
    honorsAbortSignal,
    onHeaders() {
      if (!controller.signal.aborted) arm(idleTimeoutMs);
    },
    touch() {
      if (!controller.signal.aborted) arm(idleTimeoutMs);
    },
    awaitResponse(fetchPromise) {
      return race(fetchPromise, (res) => {
        // 超时/中止后才返回的响应必须立刻释放 body，避免占住连接池。
        void drainResponseBody(res);
      });
    },
    nextChunk(iterator) {
      return race(iterator.next(), () => undefined);
    },
    dispose() {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (external) external.removeEventListener('abort', onExternalAbort);
    },
  };
}

/**
 * 提前结束流迭代时通知迭代器收尾（等价于 for-await 的自动 return）。
 * 不等待其完成：底层读取可能卡在不响应 signal 的传输里，必须由 drainResponseBody 先解除。
 */
function closeBodyIterator(iterator: AsyncIterator<any> | null): void {
  if (!iterator || typeof iterator.return !== 'function') return;
  try {
    const result = iterator.return();
    if (result && typeof (result as any).catch === 'function') (result as any).catch(() => undefined);
  } catch {
    /* 收尾失败不影响结果 */
  }
}

interface SegmentedManifest {
  version: 1;
  size: number;
  sha512: string;
  segmentSize: number;
  completed: number[];
}

function fileSizeOrZero(filePath: string): number {
  try {
    const stat = fs.statSync(filePath);
    return stat.isFile() ? stat.size : 0;
  } catch {
    return 0;
  }
}

function segmentManifestPath(partPath: string): string {
  return `${partPath}.json`;
}

function segmentLayout(size: number): { segmentSize: number; totalSegments: number } {
  const desired = Math.ceil(size / (SEGMENTED_MAX_CONNECTIONS * 3));
  const segmentSize = Math.max(SEGMENTED_MIN_SEGMENT_BYTES, Math.min(SEGMENTED_MAX_SEGMENT_BYTES, desired));
  return { segmentSize, totalSegments: Math.max(1, Math.ceil(size / segmentSize)) };
}

function segmentBounds(index: number, segmentSize: number, size: number): { start: number; end: number; length: number } {
  const start = index * segmentSize;
  const end = Math.min(size, start + segmentSize) - 1;
  return { start, end, length: Math.max(0, end - start + 1) };
}

function completedSegmentBytes(completed: Iterable<number>, segmentSize: number, size: number): number {
  let total = 0;
  for (const index of completed) total += segmentBounds(index, segmentSize, size).length;
  return total;
}

function parseContentRange(value: string | null): { start: number; end: number; total: number | null } | null {
  const match = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec((value || '').trim());
  if (!match) return null;
  const start = Number(match[1]);
  const end = Number(match[2]);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end < start) return null;
  return { start, end, total: match[3] === '*' ? null : Number(match[3]) };
}

/**
 * 读取并行分片下载的进度清单（`<part>.json`）。清单与 .part 预分配大小不匹配、字段非法或校验和不同则视为无效。
 * `expectedSha512` 省略时只做结构校验（用于启动/重启时恢复进度展示）。
 */
function readSegmentedManifest(partPath: string, expectedSize: number, expectedSha512?: string): SegmentedManifest | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(segmentManifestPath(partPath), 'utf8')) as Partial<SegmentedManifest> | null;
    if (!parsed || parsed.version !== 1 || parsed.size !== expectedSize) return null;
    if (typeof parsed.sha512 !== 'string' || !isValidSha512(parsed.sha512)) return null;
    if (expectedSha512 && parsed.sha512 !== expectedSha512) return null;
    const layout = segmentLayout(expectedSize);
    if (parsed.segmentSize !== layout.segmentSize || !Array.isArray(parsed.completed)) return null;
    if (parsed.completed.length > layout.totalSegments) return null;
    const completed: number[] = [];
    for (const value of parsed.completed) {
      if (!Number.isInteger(value) || value < 0 || value >= layout.totalSegments) return null;
      if (!completed.includes(value)) completed.push(value);
    }
    // 分片引擎总是把 .part 预分配为完整大小；文件缺失或大小不符说明缓存已被清理/替换。
    if (fileSizeOrZero(partPath) !== expectedSize) return null;
    return { version: 1, size: expectedSize, sha512: parsed.sha512, segmentSize: layout.segmentSize, completed };
  } catch {
    return null;
  }
}

/** 已下载字节数：分片下载按清单里的已完成分片统计，单流下载回退为 .part 文件大小。 */
export function downloadedBytesForAsset(destPath: string, expectedSize: number): number {
  if (!Number.isFinite(expectedSize) || expectedSize <= 0) return 0;
  const partPath = `${destPath}.part`;
  const manifest = readSegmentedManifest(partPath, expectedSize);
  if (manifest) {
    return Math.min(expectedSize, completedSegmentBytes(manifest.completed, manifest.segmentSize, expectedSize));
  }
  return Math.min(expectedSize, fileSizeOrZero(partPath));
}

async function openSegmentedPart(partPath: string, expectedSize: number, resume: boolean): Promise<fs.promises.FileHandle> {
  let handle: fs.promises.FileHandle | null = null;
  try {
    handle = await fs.promises.open(partPath, resume ? 'r+' : 'w+');
    const stat = await handle.stat();
    if (stat.size !== expectedSize) await handle.truncate(expectedSize);
    return handle;
  } catch (err: any) {
    await handle?.close().catch(() => undefined);
    if (err instanceof UpdateError) throw err;
    throw new UpdateError('io', `无法写入安装包：${friendlyNetworkError(err)}`);
  }
}

interface SegmentedRunArgs {
  url: string;
  destPath: string;
  partPath: string;
  expectedSize: number;
  expectedSha512: string;
  fetchImpl: FetchLike;
  signal?: AbortSignal;
  onProgress?: (downloadedBytes: number, totalBytes: number) => void;
  onVerifying?: () => void;
  /** 传入已校验的清单表示续传；null 表示全新分片下载。 */
  manifest: SegmentedManifest | null;
  tuning: DownloadTuning;
}

/**
 * 多连接 Range 分片下载：所有连接写入同一个预分配的 .part（按分片偏移定位写），分片完成后原子落盘进度清单。
 * 单个分片中断时从「分片内已写入偏移」续请求（不重下已收字节），网络类错误按指数退避重试。
 * 返回 null 表示服务器忽略 Range（整包 200 返回），调用方应清理缓存后回退单流下载。
 */
async function runSegmentedDownload(args: SegmentedRunArgs): Promise<DownloadUpdateResult | null> {
  const { url, destPath, partPath, expectedSize, expectedSha512, fetchImpl, signal, tuning } = args;
  const manifestPath = segmentManifestPath(partPath);
  const layout = segmentLayout(expectedSize);
  const completed = new Set<number>(args.manifest?.completed ?? []);
  const inFlight = new Map<number, number>();
  let completedBytes = completedSegmentBytes(completed, layout.segmentSize, expectedSize);
  let lastReportAt = 0;
  // 传输能力探测：分片并发按 maxConnectionsPerHost 对齐（Chromium 每 host 仅 6 连接）；
  // honorsAbortSignal=false 的传输超时改用竞速，并在离开时释放 body。
  let currentFetch = fetchImpl;
  let caps = await probeTransportCaps(currentFetch, url);
  const alternateFetch = alternateTransportOf(fetchImpl);
  let switchedTransport = false;
  let switchingTransport: Promise<void> | null = null;

  const cleanupFiles = async (): Promise<void> => {
    await fs.promises.unlink(partPath).catch(() => undefined);
    await fs.promises.unlink(manifestPath).catch(() => undefined);
    await fs.promises.unlink(`${manifestPath}.tmp`).catch(() => undefined);
  };

  const handle = await openSegmentedPart(partPath, expectedSize, !!args.manifest);
  let handleClosed = false;
  const closeHandle = async (): Promise<void> => {
    if (handleClosed) return;
    handleClosed = true;
    await handle.close().catch(() => undefined);
  };

  let manifestChain: Promise<void> = Promise.resolve();
  const persistManifest = (): Promise<void> => {
    const manifest: SegmentedManifest = {
      version: 1,
      size: expectedSize,
      sha512: expectedSha512,
      segmentSize: layout.segmentSize,
      completed: [...completed].sort((a, b) => a - b),
    };
    const payload = JSON.stringify(manifest);
    manifestChain = manifestChain
      .then(async () => {
        const tmpPath = `${manifestPath}.tmp`;
        await fs.promises.writeFile(tmpPath, payload, 'utf8');
        try {
          await fs.promises.rename(tmpPath, manifestPath);
        } catch {
          await fs.promises.unlink(manifestPath).catch(() => undefined);
          await fs.promises.rename(tmpPath, manifestPath);
        }
      })
      .catch(() => undefined);
    return manifestChain;
  };
  await persistManifest();

  const report = (force: boolean): void => {
    if (!args.onProgress) return;
    const now = Date.now();
    if (!force && now - lastReportAt < 100) return;
    lastReportAt = now;
    let active = 0;
    for (const bytes of inFlight.values()) active += bytes;
    args.onProgress(Math.min(expectedSize, completedBytes + active), expectedSize);
  };

  const localAbort = new AbortController();

  let fallback = false;
  let fatal: unknown = null;
  let nextIndex = 0;
  const takeNextSegment = (): number => {
    while (nextIndex < layout.totalSegments && completed.has(nextIndex)) nextIndex += 1;
    return nextIndex < layout.totalSegments ? nextIndex++ : -1;
  };

  // 并发闸门：每个 worker 取新分片前检查正在进行的请求数，达到当前传输上限就等分片完成唤醒；
  // 切换传输后上限随新 caps 更新，新分片立即遵守新上限（避免把 Chromium 每 host 6 连接打满）。
  let activeLimit = Math.max(1, Math.min(SEGMENTED_MAX_CONNECTIONS, caps.maxConnectionsPerHost));
  let activeSlots = 0;
  let slotWaiters: Array<() => void> = [];
  const wakeSlotWaiters = (): void => {
    const list = slotWaiters;
    slotWaiters = [];
    for (const wake of list) wake();
  };
  const abortFromOuter = (): void => {
    localAbort.abort();
    wakeSlotWaiters();
  };
  if (signal) {
    if (signal.aborted) localAbort.abort();
    else signal.addEventListener('abort', abortFromOuter, { once: true });
  }
  const acquireSlot = async (): Promise<boolean> => {
    for (;;) {
      if (fallback || fatal) return false;
      if (localAbort.signal.aborted) return false;
      if (activeSlots < activeLimit) {
        activeSlots += 1;
        return true;
      }
      await new Promise<void>((resolve) => slotWaiters.push(resolve));
    }
  };
  const releaseSlot = (): void => {
    activeSlots = Math.max(0, activeSlots - 1);
    wakeSlotWaiters();
  };

  /**
   * 首片超时/断流自动换传输：某个分片「本次尝试 0 字节且为网络/超时类失败」时，
   * 切到首个备选传输并重新探测能力（并发上限同步更新），整个过程只切换一次。
   * 返回 true 表示调用方应立即重试（不退避）；并发失败的其他分片共用这一次切换。
   */
  const switchTransportOnce = async (): Promise<boolean> => {
    if (!alternateFetch) return false;
    if (switchedTransport) {
      if (switchingTransport) {
        // 其他分片正在切换：等它完成后直接用新传输重试。
        await switchingTransport;
        return true;
      }
      return false;
    }
    switchedTransport = true;
    switchingTransport = (async () => {
      const nextCaps = await probeTransportCaps(alternateFetch, url);
      currentFetch = alternateFetch;
      caps = nextCaps;
      activeLimit = Math.max(1, Math.min(SEGMENTED_MAX_CONNECTIONS, nextCaps.maxConnectionsPerHost));
      wakeSlotWaiters();
    })();
    try {
      await switchingTransport;
    } finally {
      switchingTransport = null;
    }
    return true;
  };

  /** 失败后的退避等待（指数 + 抖动）；等待期间被中止会立即结束，由调用方循环顶部统一抛出 aborted。 */
  const backoff = async (attempt: number): Promise<void> => {
    const delay = retryDelayForAttempt(attempt, tuning.policy);
    if (delay <= 0) return;
    await waitAbortable(delay, localAbort.signal);
  };

  const downloadSegment = async (index: number): Promise<void> => {
    const { start, end, length } = segmentBounds(index, layout.segmentSize, expectedSize);
    const maxAttempts = Math.max(1, tuning.policy.segmentAttempts);
    // 本分片跨 attempt 累计已写入字节：重试从该偏移续请求，进度不回退；切换传输也不清零。
    let received = 0;
    let lastError: UpdateError | null = null;
    // 切换传输后的首次重试不退避。
    let immediateRetry = false;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      if (localAbort.signal.aborted) throw new UpdateError('aborted', '已暂停下载');
      if (attempt > 1 && !immediateRetry) await backoff(attempt - 1);
      immediateRetry = false;
      if (localAbort.signal.aborted) throw new UpdateError('aborted', '已暂停下载');

      const requestStart = start + received;
      const need = end - requestStart + 1;
      // 本次尝试快照当前传输与能力：切换发生在失败分支，下一次尝试自然使用新传输。
      const attemptFetch = currentFetch;
      const guard = createRequestGuard(
        localAbort.signal,
        tuning.headersTimeoutMs,
        tuning.idleTimeoutMs,
        caps.honorsAbortSignal
      );
      let res: FetchResponseLike | null = null;
      let bodyIterator: AsyncIterator<any> | null = null;
      let bodyDone = false;
      let attemptReceived = 0;
      try {
        try {
          res = await guard.awaitResponse(
            attemptFetch(url, {
              headers: {
                'User-Agent': 'StarUp-Updater',
                'Accept-Encoding': 'identity',
                Range: `bytes=${requestStart}-${end}`,
              },
              redirect: 'follow',
              signal: guard.signal,
            })
          );
        } catch (err: any) {
          if (localAbort.signal.aborted) throw new UpdateError('aborted', '已暂停下载');
          lastError = new UpdateError(
            'network',
            guard.timedOut
              ? '下载超时：服务器长时间未响应，正在重试'
              : `下载连接失败：${friendlyNetworkError(err)}`
          );
          // 本次尝试 0 字节的网络/超时失败：有备选传输且尚未切换时立即切换并重试一次。
          if (await switchTransportOnce()) immediateRetry = true;
          continue;
        }
        guard.onHeaders();

        if (res.status === 200) {
          // 服务器忽略 Range、整包返回：无法按分片校验偏移，交给调用方回退单流下载。
          await drainResponseBody(res);
          bodyDone = true;
          inFlight.delete(index);
          fallback = true;
          localAbort.abort();
          wakeSlotWaiters();
          return;
        }
        if (res.status === 416) {
          await drainResponseBody(res);
          bodyDone = true;
          inFlight.delete(index);
          throw new UpdateError('network', '下载已中断，请重试以重新开始');
        }
        if (res.status !== 206) {
          await drainResponseBody(res);
          bodyDone = true;
          lastError = new UpdateError('network', `下载更新失败：服务器返回 HTTP ${res.status}`);
          if (res.status >= 500 || res.status === 408 || res.status === 429) {
            if (await switchTransportOnce()) immediateRetry = true;
            continue;
          }
          inFlight.delete(index);
          throw lastError;
        }
        const range = parseContentRange(res.headers.get('content-range'));
        if (
          !range ||
          range.start !== requestStart ||
          range.end !== end ||
          (range.total !== null && range.total !== expectedSize)
        ) {
          await drainResponseBody(res);
          bodyDone = true;
          lastError = new UpdateError('network', '下载响应范围异常，将重试');
          continue;
        }
        if (!res.body) {
          lastError = new UpdateError('network', '下载响应为空，请重试');
          continue;
        }

        let interrupted: UpdateError | null = null;
        const iterator = (res.body as AsyncIterable<Uint8Array>)[Symbol.asyncIterator]();
        bodyIterator = iterator;
        try {
          for (;;) {
            const step = await guard.nextChunk(iterator);
            if (step.done) break;
            const raw = step.value;
            if (localAbort.signal.aborted) throw new UpdateError('aborted', '已暂停下载');
            guard.touch();
            const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
            if (!chunk.length) continue;
            if (attemptReceived + chunk.length > need) {
              throw new UpdateError('asset', '下载内容超出预期大小，已中止');
            }
            const chunkStart = requestStart + attemptReceived;
            let offset = 0;
            while (offset < chunk.length) {
              const { bytesWritten } = await handle.write(chunk, offset, chunk.length - offset, chunkStart + offset);
              if (!bytesWritten) throw new UpdateError('io', '写入安装包失败：磁盘空间不足或目录不可写');
              offset += bytesWritten;
            }
            attemptReceived += chunk.length;
            received += chunk.length;
            inFlight.set(index, received);
            report(false);
          }
        } catch (err: any) {
          if (
            err instanceof UpdateError &&
            (err.code === 'asset' || err.code === 'io' || err.code === 'aborted')
          ) {
            inFlight.delete(index);
            throw err;
          }
          if (localAbort.signal.aborted) throw new UpdateError('aborted', '已暂停下载');
          interrupted = new UpdateError(
            'network',
            guard.timedOut || err instanceof RequestGuardAbortError
              ? '下载超时：连接长时间没有数据，正在重试'
              : `下载中断：${friendlyNetworkError(err)}`
          );
        }
        if (!interrupted && attemptReceived < need) {
          interrupted = new UpdateError('network', `下载中断：分片 ${index + 1} 未收全（${received} / ${length} 字节）`);
        }
        if (interrupted) {
          lastError = interrupted;
          // 本次尝试 0 字节且为网络/超时类失败：切换传输后立即重试一次（已有字节进度不清零）。
          if (attemptReceived === 0 && (await switchTransportOnce())) immediateRetry = true;
          continue;
        }
        // 分片完整写入：记录进度并原子持久化清单。
        bodyDone = true;
        inFlight.delete(index);
        completed.add(index);
        completedBytes += length;
        await persistManifest();
        report(true);
        return;
      } finally {
        // 凡未读完就离开（读流抛错、中止、未收全、超限、写失败、非 206/416、range 异常等）都释放响应体，避免占住连接池。
        if (!bodyDone && res) {
          await drainResponseBody(res);
          closeBodyIterator(bodyIterator);
        }
        guard.dispose();
      }
    }
    inFlight.delete(index);
    throw lastError ?? new UpdateError('network', '下载失败，请重试');
  };

  const worker = async (): Promise<void> => {
    for (;;) {
      if (fallback || fatal) return;
      if (!(await acquireSlot())) {
        if (localAbort.signal.aborted && !fallback && !fatal) {
          fatal = new UpdateError('aborted', '已暂停下载');
        }
        return;
      }
      const index = takeNextSegment();
      if (index < 0) {
        releaseSlot();
        return;
      }
      try {
        await downloadSegment(index);
      } catch (err: any) {
        releaseSlot();
        if (fallback) return;
        if (!fatal) fatal = err;
        localAbort.abort();
        wakeSlotWaiters();
        return;
      }
      releaseSlot();
    }
  };

  try {
    // 并发取「8 连接上限、传输能力上限与剩余分片数」三者最小值（Chromium 每 host 仅 6 连接）。
    const workerCount = Math.max(
      1,
      Math.min(SEGMENTED_MAX_CONNECTIONS, caps.maxConnectionsPerHost, layout.totalSegments - completed.size)
    );
    await Promise.all(Array.from({ length: workerCount }, () => worker()));
    if (signal) signal.removeEventListener('abort', abortFromOuter);
    if (fallback) {
      await closeHandle();
      await manifestChain;
      await cleanupFiles();
      return null;
    }
    if (fatal) throw fatal;
    await manifestChain;
    await closeHandle();
    if (completed.size !== layout.totalSegments) {
      throw new UpdateError('network', '下载中断，请重试继续下载');
    }
    args.onProgress?.(expectedSize, expectedSize);
    args.onVerifying?.();
    if (signal?.aborted) throw new UpdateError('aborted', '已暂停下载');
    const digest = await sha512FileBase64(partPath);
    if (digest !== expectedSha512) {
      await cleanupFiles();
      throw new UpdateError('integrity', '安装包完整性校验失败，已删除损坏文件，请重新下载');
    }
    await fs.promises.unlink(manifestPath).catch(() => undefined);
    await replaceFile(partPath, destPath);
    return { filePath: destPath, size: expectedSize };
  } catch (err: any) {
    if (signal) signal.removeEventListener('abort', abortFromOuter);
    await closeHandle();
    await manifestChain;
    if (fallback) {
      await cleanupFiles();
      return null;
    }
    if (err instanceof UpdateError) throw err;
    throw new UpdateError('network', `下载失败：${friendlyNetworkError(err)}`);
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
  /** 响应头超时（毫秒）：从发起到收到响应头的最长等待，默认 30000。 */
  headersTimeoutMs?: number;
  /** 空闲超时（毫秒）：连接超过该时间没有新数据即中止本次请求并重试，默认 20000。 */
  idleTimeoutMs?: number;
  /** 重试参数（分片/单流最大尝试次数与指数退避），默认见 DownloadRetryOptions。 */
  retry?: DownloadRetryOptions;
}

export interface DownloadUpdateResult {
  filePath: string;
  size: number;
}

/**
 * 下载安装包到 destPath：先写 .part（支持 HTTP Range 续传与分片内断点续传），大小与 SHA-512 全部通过后原子改名。
 * 网络类错误（连接失败、断流、5xx/408/429、超时）会自动重试并续传；非网络错误（大小异常、写入失败、完整性）立即失败。
 * 网络中断保留 .part 以便续传；完整性校验失败会删除损坏的 .part。
 */
export async function downloadUpdateAsset(options: DownloadUpdateOptions): Promise<DownloadUpdateResult> {
  const { url, destPath, expectedSize, expectedSha512, fetchImpl, signal } = options;
  if (!isValidSha512(expectedSha512) || !Number.isSafeInteger(expectedSize) || expectedSize <= 0) {
    throw new UpdateError('asset', '安装包校验信息无效，已拒绝下载');
  }
  const tuning = resolveDownloadTuning(options);
  try {
    await fs.promises.mkdir(path.dirname(destPath), { recursive: true });
  } catch (err: any) {
    throw new UpdateError('io', `无法创建更新目录：${friendlyNetworkError(err)}`);
  }
  const partPath = `${destPath}.part`;
  const manifestPath = segmentManifestPath(partPath);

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

  // 并行分片续传：存在有效进度清单时按已完成分片继续，不必重下整包。
  const resumeManifest = readSegmentedManifest(partPath, expectedSize, expectedSha512);
  let parallelAllowed = true;
  if (resumeManifest) {
    const resumed = await runSegmentedDownload({
      url,
      destPath,
      partPath,
      expectedSize,
      expectedSha512,
      fetchImpl,
      signal,
      onProgress: options.onProgress,
      onVerifying: options.onVerifying,
      manifest: resumeManifest,
      tuning,
    });
    if (resumed) return resumed;
    // 服务器不支持 Range：分片引擎已清理 .part 与清单，此后只能回退单流全量下载。
    parallelAllowed = false;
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
    await fs.promises.unlink(manifestPath).catch(() => undefined);
    existing = 0;
  }
  if (existing === expectedSize) {
    options.onVerifying?.();
    const digest = await sha512FileBase64(partPath);
    if (digest === expectedSha512) {
      await fs.promises.unlink(manifestPath).catch(() => undefined);
      await replaceFile(partPath, destPath);
      return { filePath: destPath, size: expectedSize };
    }
    await fs.promises.unlink(partPath).catch(() => undefined);
    await fs.promises.unlink(manifestPath).catch(() => undefined);
    existing = 0;
  }
  if (signal?.aborted) throw new UpdateError('aborted', '已暂停下载');

  // 全新的大文件优先多连接并行分片；服务器忽略 Range 时回退下方的单流下载。
  if (parallelAllowed && existing === 0 && expectedSize >= SEGMENTED_MIN_FILE_BYTES) {
    const segmented = await runSegmentedDownload({
      url,
      destPath,
      partPath,
      expectedSize,
      expectedSha512,
      fetchImpl,
      signal,
      onProgress: options.onProgress,
      onVerifying: options.onVerifying,
      manifest: null,
      tuning,
    });
    if (segmented) return segmented;
  }

  return downloadSingleStream({
    url,
    destPath,
    partPath,
    manifestPath,
    expectedSize,
    expectedSha512,
    fetchImpl,
    signal,
    onProgress: options.onProgress,
    onVerifying: options.onVerifying,
    tuning,
  });
}

interface SingleStreamArgs {
  url: string;
  destPath: string;
  partPath: string;
  manifestPath: string;
  expectedSize: number;
  expectedSha512: string;
  fetchImpl: FetchLike;
  signal?: AbortSignal;
  onProgress?: (downloadedBytes: number, totalBytes: number) => void;
  onVerifying?: () => void;
  tuning: DownloadTuning;
}

/**
 * 单流下载：网络中断后自动重试，每次重试前重新读取 .part 大小并以 Range 续传；
 * 响应头超时（headersTimeoutMs）与空闲超时（idleTimeoutMs）会中止本次请求并触发重试。
 */
async function downloadSingleStream(args: SingleStreamArgs): Promise<DownloadUpdateResult> {
  const { url, destPath, partPath, manifestPath, expectedSize, expectedSha512, fetchImpl, signal, tuning } = args;
  const maxAttempts = Math.max(1, tuning.policy.streamAttempts);
  let lastError: UpdateError | null = null;
  // 传输能力探测与备选传输：单流同样按 caps 决定超时方式，并在 0 字节网络失败时切换一次。
  let currentFetch = fetchImpl;
  let caps = await probeTransportCaps(currentFetch, url);
  const alternateFetch = alternateTransportOf(fetchImpl);
  let switchedTransport = false;
  let immediateRetry = false;

  const switchTransportOnce = async (): Promise<boolean> => {
    if (switchedTransport || !alternateFetch) return false;
    switchedTransport = true;
    caps = await probeTransportCaps(alternateFetch, url);
    currentFetch = alternateFetch;
    return true;
  };

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    if (signal?.aborted) throw new UpdateError('aborted', '已暂停下载');
    if (attempt > 1 && !immediateRetry) {
      const delay = retryDelayForAttempt(attempt - 1, tuning.policy);
      if (delay > 0) await waitAbortable(delay, signal);
      if (signal?.aborted) throw new UpdateError('aborted', '已暂停下载');
    }
    immediateRetry = false;

    // 每次尝试都重新读取 .part 大小：上次中断留下的字节用 Range 续传。
    let existing = 0;
    try {
      const stat = await fs.promises.stat(partPath);
      existing = stat.isFile() ? stat.size : 0;
    } catch (err: any) {
      if (!err || err.code !== 'ENOENT') {
        throw new UpdateError('io', `无法读取下载缓存：${friendlyNetworkError(err)}`);
      }
    }
    if (existing > expectedSize) {
      await fs.promises.unlink(partPath).catch(() => undefined);
      await fs.promises.unlink(manifestPath).catch(() => undefined);
      existing = 0;
    }
    if (existing === expectedSize) {
      args.onVerifying?.();
      const digest = await sha512FileBase64(partPath);
      if (digest === expectedSha512) {
        await fs.promises.unlink(manifestPath).catch(() => undefined);
        await replaceFile(partPath, destPath);
        return { filePath: destPath, size: expectedSize };
      }
      await fs.promises.unlink(partPath).catch(() => undefined);
      await fs.promises.unlink(manifestPath).catch(() => undefined);
      existing = 0;
    }

    const headers: Record<string, string> = {
      'User-Agent': 'StarUp-Updater',
      'Accept-Encoding': 'identity',
    };
    if (existing > 0) headers.Range = `bytes=${existing}-`;

    const guard = createRequestGuard(
      signal,
      tuning.headersTimeoutMs,
      tuning.idleTimeoutMs,
      caps.honorsAbortSignal
    );
    let res: FetchResponseLike | null = null;
    let bodyIterator: AsyncIterator<any> | null = null;
    let bodyDone = false;
    let attemptReceived = 0;
    try {
      try {
        const attemptFetch = currentFetch;
        res = await guard.awaitResponse(
          attemptFetch(url, { headers, redirect: 'follow', signal: guard.signal })
        );
      } catch (err: any) {
        if (signal?.aborted) throw new UpdateError('aborted', '已暂停下载');
        lastError = new UpdateError(
          'network',
          guard.timedOut
            ? '下载超时：服务器长时间未响应，正在重试'
            : `下载连接失败：${friendlyNetworkError(err)}`
        );
        // 本次尝试 0 字节的网络/超时失败：有备选传输且尚未切换时立即切换并重试一次。
        if (await switchTransportOnce()) immediateRetry = true;
        continue;
      }
      guard.onHeaders();
      if (res.status === 416) {
        await drainResponseBody(res);
        bodyDone = true;
        await fs.promises.unlink(partPath).catch(() => undefined);
        await fs.promises.unlink(manifestPath).catch(() => undefined);
        throw new UpdateError('network', '下载已中断，请重试以重新开始');
      }
      if (!res.ok) {
        await drainResponseBody(res);
        bodyDone = true;
        lastError = new UpdateError('network', `下载更新失败：服务器返回 HTTP ${res.status}`);
        if (res.status >= 500 || res.status === 408 || res.status === 429) {
          if (await switchTransportOnce()) immediateRetry = true;
          continue;
        }
        throw lastError;
      }
      let append = false;
      if (existing > 0 && res.status === 206) {
        const contentRange = res.headers.get('content-range') || '';
        const m = /^bytes (\d+)-(\d+)\/(\d+|\*)$/i.exec(contentRange.trim());
        if (!m || Number(m[1]) !== existing) {
          await drainResponseBody(res);
          bodyDone = true;
          // 服务端返回的范围与请求不一致：不自动重试，避免反复打到同一个异常响应。
          throw new UpdateError('network', '下载响应范围异常，请重试');
        }
        append = true;
      } else if (res.status !== 200) {
        await drainResponseBody(res);
        bodyDone = true;
        throw new UpdateError('network', `下载更新失败：服务器返回 HTTP ${res.status}`);
      }
      if (!res.body) {
        lastError = new UpdateError('network', '下载响应为空，请重试');
        continue;
      }

      let downloaded = append ? existing : 0;
      let lastReportAt = 0;
      let handle: fs.promises.FileHandle | null = null;
      let interrupted: UpdateError | null = null;
      const iterator = (res.body as AsyncIterable<Uint8Array>)[Symbol.asyncIterator]();
      bodyIterator = iterator;
      try {
        handle = await fs.promises.open(partPath, append ? 'a' : 'w');
        for (;;) {
          const step = await guard.nextChunk(iterator);
          if (step.done) break;
          const raw = step.value;
          if (signal?.aborted) throw new UpdateError('aborted', '已暂停下载');
          guard.touch();
          const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
          if (!chunk.length) continue;
          downloaded += chunk.length;
          attemptReceived += chunk.length;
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
          if (args.onProgress && (now - lastReportAt >= 120 || downloaded === expectedSize)) {
            lastReportAt = now;
            args.onProgress(downloaded, expectedSize);
          }
        }
        if (args.onProgress) args.onProgress(downloaded, expectedSize);
      } catch (err: any) {
        await handle?.close().catch(() => undefined);
        handle = null;
        if (err instanceof UpdateError && (err.code === 'asset' || err.code === 'io' || err.code === 'aborted')) {
          throw err;
        }
        if (signal?.aborted) throw new UpdateError('aborted', '已暂停下载');
        interrupted = new UpdateError(
          'network',
          guard.timedOut || err instanceof RequestGuardAbortError
            ? '下载超时：连接长时间没有数据，正在重试'
            : `下载中断：${friendlyNetworkError(err)}`
        );
      } finally {
        if (handle) await handle.close().catch(() => undefined);
      }
      if (interrupted) {
        lastError = interrupted;
        // 本次尝试 0 字节的网络/超时失败：切换传输后立即重试一次（已有 .part 进度保留）。
        if (attemptReceived === 0 && (await switchTransportOnce())) immediateRetry = true;
        continue;
      }
      if (downloaded !== expectedSize) {
        // 服务端提前结束响应：保留 .part 以便续传，按网络错误重试或交给上层重试。
        lastError = new UpdateError(
          'network',
          `下载未完成（已下载 ${downloaded} / ${expectedSize} 字节），请重试继续下载`
        );
        if (attemptReceived === 0 && (await switchTransportOnce())) immediateRetry = true;
        continue;
      }
      // 完整读完响应体，无需再释放。
      bodyDone = true;
      args.onVerifying?.();
      if (signal?.aborted) throw new UpdateError('aborted', '已暂停下载');
      const digest = await sha512FileBase64(partPath);
      if (digest !== expectedSha512) {
        await fs.promises.unlink(partPath).catch(() => undefined);
        await fs.promises.unlink(manifestPath).catch(() => undefined);
        throw new UpdateError('integrity', '安装包完整性校验失败，已删除损坏文件，请重新下载');
      }
      await fs.promises.unlink(manifestPath).catch(() => undefined);
      await replaceFile(partPath, destPath);
      return { filePath: destPath, size: expectedSize };
    } finally {
      // 未读完就离开（超时、中止、未收全、写失败、非 200/206、416、range 异常等）都释放响应体。
      if (!bodyDone && res) {
        await drainResponseBody(res);
        closeBodyIterator(bodyIterator);
      }
      guard.dispose();
    }
  }
  throw lastError ?? new UpdateError('network', '下载失败，请重试');
}
