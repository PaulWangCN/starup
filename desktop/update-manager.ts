/**
 * StarUp 桌面端更新状态机（不依赖 Electron 运行时，便于单元测试）。
 *
 * 状态流转：
 *   idle → checking → available → downloading → verifying → ready → installing
 *                                  ↘ paused（可续传）      ↘ error（可重试）
 * 以及 checking → up-to-date / error，下载可被暂停并跨进程重启恢复。
 *
 * 主进程通过构造参数注入网络实现、状态订阅与真实安装执行器（performInstall）。
 */
import * as fs from 'fs';
import * as path from 'path';
import {
  UpdateError,
  assetNameForTarget,
  compareSemver,
  downloadedBytesForAsset,
  downloadUpdateAsset,
  expectedAssetUrl,
  fetchReleases,
  fetchReleasesAtom,
  listCandidateReleases,
  manifestNameForPlatform,
  parseSemver,
  resolveUpdateCandidate,
  sha512FileBase64,
  type DownloadRetryOptions,
  type FetchLike,
  type UpdateAsset,
  type UpdateCandidate,
  type UpdateErrorCode,
  type UpdateFailureCode,
  type UpdateInstallMode,
  type UpdateInstallPlan,
  type UpdatePhase,
  type UpdateState,
} from './updater';

export interface UpdateInstallResult {
  action: 'restarting' | 'opened' | 'manual';
}

export interface UpdateManagerOptions {
  currentVersion: string;
  platform?: string;
  arch?: string;
  repo: string;
  apiBase: string;
  releasesUrl: string;
  downloadBase: string;
  updateDir: string;
  fetchImpl: FetchLike;
  /** 发现新版本后自动后台下载，默认 true。 */
  autoDownload?: boolean;
  now?: () => number;
  timeoutMs?: number;
  /** 透传给 downloadUpdateAsset 的重试参数（留空用下载内核默认值；测试可调小）。 */
  downloadRetry?: DownloadRetryOptions;
  /** 网络错误后状态机层自动重连的退避毫秒数；默认 [1500, 3000, 6000]，传 [] 关闭。 */
  networkRetryDelaysMs?: number[];
  /** macOS：当前应用是否位于可写的「应用程序」目录，可执行自替换更新。 */
  canAutoReplaceMac?: () => boolean;
  /** 每次状态变化时通知（主进程转发给渲染层）。 */
  onState?: (state: UpdateState) => void;
  /** 真正执行安装：返回 restarting 表示应用即将退出完成更新；opened/manual 表示已打开安装包等待用户操作。 */
  performInstall?: (plan: UpdateInstallPlan) => Promise<UpdateInstallResult>;
}

interface PendingRecord {
  version: string;
  tag: string;
  releaseName: string;
  releaseNotes: string;
  releaseUrl: string;
  publishedAt?: string;
  checkedAt: number;
  readyAt?: number;
  asset: UpdateAsset;
}

interface Failure {
  code: UpdateFailureCode;
  message: string;
}

const SAFE_ASSET_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,180}$/;
const DOWNLOAD_FILE_PATTERN = /^StarUp-[A-Za-z0-9._-]+\.(?:exe|dmg|zip)(?:\.part(?:\.json(?:\.tmp)?)?)?$/;
/** 下载因网络错误彻底失败后，状态机层自动重连的默认退避（毫秒）。 */
const DEFAULT_NETWORK_RETRY_DELAYS_MS = [1500, 3000, 6000];

/** 可被中止的等待：返回 false 表示等待期间被中止。 */
function abortableDelay(ms: number, signal: AbortSignal): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    if (signal.aborted) {
      resolve(false);
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve(true);
    }, Math.max(0, ms));
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function statFileSize(filePath: string): number {
  try {
    const stat = fs.statSync(filePath);
    return stat.isFile() ? stat.size : 0;
  } catch {
    return 0;
  }
}

function percentOf(downloaded: number, total: number): number {
  if (!Number.isFinite(total) || total <= 0) return 0;
  return Math.min(100, Math.max(0, Math.round((downloaded / total) * 1000) / 10));
}

function mapErrorCode(code: UpdateFailureCode): UpdateErrorCode {
  return code === 'aborted' ? 'unknown' : code;
}

export class UpdateManager {
  private readonly opts: UpdateManagerOptions;
  private readonly now: () => number;
  private readonly autoDownload: boolean;
  private readonly platform: string;
  private readonly arch: string;
  private readonly updateDir: string;
  private readonly pendingFile: string;
  private readonly supported: boolean;

  private state: UpdateState;
  private pending: PendingRecord | null = null;
  private checkPromise: Promise<UpdateState> | null = null;
  private downloadPromise: Promise<UpdateState> | null = null;
  private downloadAbort: AbortController | null = null;
  private autoDownloadTimer: NodeJS.Timeout | null = null;
  private applying = false;

  constructor(options: UpdateManagerOptions) {
    this.opts = options;
    this.now = options.now || Date.now;
    this.autoDownload = options.autoDownload !== false;
    this.platform = options.platform || process.platform;
    this.arch = options.arch || process.arch;
    this.updateDir = path.resolve(options.updateDir);
    this.pendingFile = path.join(this.updateDir, 'pending.json');
    this.supported = this.platform === 'win32' || this.platform === 'darwin';
    try {
      fs.mkdirSync(this.updateDir, { recursive: true });
    } catch {
      /* 目录不可写时，后续下载会给出明确错误 */
    }
    this.state = this.baseState();
    this.loadPending();
    this.cleanupStaleFiles();
  }

  getState(): UpdateState {
    return { ...this.state };
  }

  private baseState(): UpdateState {
    return {
      phase: 'idle',
      currentVersion: this.opts.currentVersion,
      downloadedBytes: 0,
      percent: 0,
      platform: this.platform,
      arch: this.arch,
      canInstall: false,
      canPause: false,
      canResume: false,
      supportsAutoUpdate: this.supported,
    };
  }

  private supportsInstallOnHost(): boolean {
    return this.supported;
  }

  private computeInstallMode(asset: UpdateAsset | null): UpdateInstallMode {
    if (!asset) return 'none';
    if (this.platform === 'win32') return this.arch === 'x64' ? 'silent' : 'none';
    if (this.platform === 'darwin') {
      try {
        return this.opts.canAutoReplaceMac && this.opts.canAutoReplaceMac() ? 'auto-replace' : 'guided-dmg';
      } catch {
        return 'guided-dmg';
      }
    }
    return 'none';
  }

  private filePathFor(assetName: string): string {
    return path.join(this.updateDir, assetName);
  }

  private emit(): void {
    try {
      this.opts.onState?.(this.getState());
    } catch (err) {
      console.warn('[update] onState 回调异常：', err);
    }
  }

  private setState(patch: Partial<UpdateState>): void {
    this.state = { ...this.state, ...patch };
    this.emit();
  }

  private normalizeError(err: unknown): Failure {
    if (err instanceof UpdateError) return { code: err.code, message: err.message };
    const message = (err as any)?.message ? String((err as any).message).slice(0, 200) : '更新失败，请稍后重试';
    return { code: 'unknown', message };
  }

  private clearAutoDownloadTimer(): void {
    if (this.autoDownloadTimer) {
      clearTimeout(this.autoDownloadTimer);
      this.autoDownloadTimer = null;
    }
  }

  private scheduleAutoDownload(delayMs = 450): void {
    if (!this.autoDownload) return;
    this.clearAutoDownloadTimer();
    const timer = setTimeout(() => {
      this.autoDownloadTimer = null;
      const phase = this.state.phase;
      if (phase === 'available' || phase === 'paused') {
        void this.startDownload();
      }
    }, Math.max(0, delayMs));
    if (typeof (timer as any).unref === 'function') (timer as any).unref();
    this.autoDownloadTimer = timer;
  }

  // ------------------------------------------------------------ 持久化与清理
  private readPendingFile(): PendingRecord | null {
    try {
      const raw = JSON.parse(fs.readFileSync(this.pendingFile, 'utf8'));
      if (!raw || typeof raw !== 'object') return null;
      const version = typeof raw.version === 'string' ? raw.version : '';
      const parsedVersion = parseSemver(version);
      const parsedCurrent = parseSemver(this.opts.currentVersion) || [0, 0, 0];
      if (!parsedVersion || compareSemver(parsedVersion, parsedCurrent) <= 0) return null;
      const asset = raw.asset;
      if (!asset || typeof asset !== 'object') return null;
      if (typeof asset.name !== 'string' || !SAFE_ASSET_NAME.test(asset.name)) return null;
      if (typeof asset.url !== 'string' || !/^https?:\/\//i.test(asset.url)) return null;
      if (typeof asset.sha512 !== 'string' || !/^[A-Za-z0-9+/]{86}==$/.test(asset.sha512)) return null;
      if (!Number.isSafeInteger(asset.size) || asset.size <= 0) return null;
      return {
        version,
        tag: typeof raw.tag === 'string' ? raw.tag : `v${version}`,
        releaseName: typeof raw.releaseName === 'string' ? raw.releaseName : `StarUp ${version}`,
        releaseNotes: typeof raw.releaseNotes === 'string' ? raw.releaseNotes.slice(0, 6000) : '',
        releaseUrl: typeof raw.releaseUrl === 'string' ? raw.releaseUrl : this.opts.releasesUrl,
        publishedAt: typeof raw.publishedAt === 'string' ? raw.publishedAt : undefined,
        checkedAt: Number.isFinite(Number(raw.checkedAt)) ? Number(raw.checkedAt) : this.now(),
        readyAt: Number.isFinite(Number(raw.readyAt)) ? Number(raw.readyAt) : undefined,
        asset: { name: asset.name, url: asset.url, size: asset.size, sha512: asset.sha512 },
      };
    } catch {
      return null;
    }
  }

  private persistPending(): void {
    try {
      fs.mkdirSync(this.updateDir, { recursive: true });
      if (!this.pending) {
        try {
          fs.unlinkSync(this.pendingFile);
        } catch {
          /* 文件不存在 */
        }
        return;
      }
      fs.writeFileSync(this.pendingFile, JSON.stringify(this.pending, null, 2), 'utf8');
    } catch (err) {
      console.warn('[update] 保存待更新状态失败：', err);
    }
  }

  private metadataFromPending(record: PendingRecord): Partial<UpdateState> {
    return {
      latestVersion: record.version,
      releaseName: record.releaseName,
      releaseNotes: record.releaseNotes,
      releaseUrl: record.releaseUrl,
      publishedAt: record.publishedAt,
      assetName: record.asset.name,
      assetSize: record.asset.size,
      sha512: record.asset.sha512,
    };
  }

  private loadPending(): void {
    const record = this.readPendingFile();
    if (!record) {
      this.pending = null;
      try {
        fs.unlinkSync(this.pendingFile);
      } catch {
        /* 无待更新记录 */
      }
      return;
    }
    const finalPath = this.filePathFor(record.asset.name);
    const partPath = `${finalPath}.part`;
    const finalSize = statFileSize(finalPath);
    const partSize = downloadedBytesForAsset(finalPath, record.asset.size);
    if (finalSize === record.asset.size) {
      this.pending = record;
      const mode = this.computeInstallMode(record.asset);
      this.state = {
        ...this.baseState(),
        ...this.metadataFromPending(record),
        phase: 'ready',
        checkedAt: record.checkedAt,
        readyAt: record.readyAt || this.now(),
        downloadedBytes: record.asset.size,
        percent: 100,
        installMode: mode,
        canInstall: mode !== 'none' && this.supportsInstallOnHost(),
      };
      return;
    }
    if (partSize > 0 && partSize < record.asset.size) {
      this.pending = record;
      const mode = this.computeInstallMode(record.asset);
      this.state = {
        ...this.baseState(),
        ...this.metadataFromPending(record),
        phase: 'paused',
        checkedAt: record.checkedAt,
        downloadedBytes: partSize,
        percent: percentOf(partSize, record.asset.size),
        canResume: true,
        canPause: false,
        installMode: mode,
      };
      return;
    }
    // 文件已不存在或损坏到无法续传：丢弃记录。
    this.pending = null;
    try {
      fs.unlinkSync(this.pendingFile);
    } catch {
      /* ignore */
    }
  }

  private cleanupStaleFiles(): void {
    try {
      const keep = new Set<string>();
      if (this.pending) {
        keep.add(this.pending.asset.name);
        keep.add(`${this.pending.asset.name}.part`);
        keep.add(`${this.pending.asset.name}.part.json`);
        keep.add(`${this.pending.asset.name}.part.json.tmp`);
      }
      const entries = fs.readdirSync(this.updateDir, { withFileTypes: true });
      for (const entry of entries) {
        const full = path.join(this.updateDir, entry.name);
        if (entry.isFile() && DOWNLOAD_FILE_PATTERN.test(entry.name) && !keep.has(entry.name)) {
          try {
            fs.unlinkSync(full);
          } catch {
            /* 正在被占用则下次再清理 */
          }
        } else if (entry.isDirectory() && /^stage-/.test(entry.name)) {
          try {
            const age = Date.now() - fs.statSync(full).mtimeMs;
            if (age > 24 * 60 * 60 * 1000) fs.rmSync(full, { recursive: true, force: true });
          } catch {
            /* ignore */
          }
        }
      }
    } catch {
      /* 目录读取失败不影响更新状态 */
    }
  }

  private clearPending(): void {
    this.pending = null;
    this.persistPending();
    this.cleanupStaleFiles();
  }

  // ------------------------------------------------------------ 检查更新
  async checkForUpdates(_options: { manual?: boolean } = {}): Promise<UpdateState> {
    const phase = this.state.phase;
    if (
      phase === 'available' ||
      phase === 'downloading' ||
      phase === 'verifying' ||
      phase === 'paused' ||
      phase === 'ready' ||
      phase === 'installing'
    ) {
      return this.getState();
    }
    if (this.checkPromise) return this.checkPromise;
    const run = this.runCheck();
    this.checkPromise = run;
    try {
      return await run;
    } finally {
      if (this.checkPromise === run) this.checkPromise = null;
    }
  }

  private async runCheck(): Promise<UpdateState> {
    this.clearAutoDownloadTimer();
    const previous = this.pending;
    this.state = { ...this.baseState(), phase: 'checking' };
    this.emit();
    try {
      // GitHub API 未认证请求按 IP 限流（60 次/小时），共享出口 IP 很容易 403/429。
      // 失败时回退到不经过 API 的 Releases Atom 订阅，保证普通用户无需 gh CLI / token 也能检查更新。
      let payload: unknown[];
      let assetsKnown = true;
      try {
        payload = await fetchReleases(
          this.opts.fetchImpl,
          this.opts.apiBase,
          this.opts.repo,
          this.opts.timeoutMs || 10000
        );
      } catch (apiErr) {
        if (apiErr instanceof UpdateError && apiErr.code === 'aborted') throw apiErr;
        const apiMessage =
          apiErr instanceof UpdateError
            ? apiErr.message
            : `检查更新失败：${(apiErr as any)?.message ? String((apiErr as any).message).slice(0, 140) : '网络不可用'}`;
        try {
          payload = await fetchReleasesAtom(
            this.opts.fetchImpl,
            this.opts.releasesUrl,
            this.opts.timeoutMs || 10000
          );
          assetsKnown = false;
        } catch (atomErr) {
          if (atomErr instanceof UpdateError && atomErr.code === 'aborted') throw atomErr;
          const atomMessage =
            atomErr instanceof UpdateError
              ? atomErr.message
              : `网络不可用：${(atomErr as any)?.message ? String((atomErr as any).message).slice(0, 140) : '未知错误'}`;
          throw new UpdateError(
            'network',
            `${apiMessage}；备用更新源（GitHub Releases 订阅）也失败：${atomMessage}。可能是 GitHub API 限流或网络异常，请稍后重试。`
          );
        }
      }
      const checkedAt = this.now();
      // 逐个尝试候选：Atom 订阅里会混入「只有 tag、尚未发布 Release」的条目（该 tag 下没有 latest*.yml，
      // 请求清单会 404），仅回退路径跳过这种候选继续看下一个版本；API 路径行为保持不变（直接报错）。
      const candidates = listCandidateReleases(payload, this.opts.currentVersion);
      let candidate: UpdateCandidate | null = null;
      for (const item of candidates) {
        try {
          candidate = await resolveUpdateCandidate(item.release, item.version, item.tag, {
            repo: this.opts.repo,
            platform: this.platform,
            arch: this.arch,
            downloadBase: this.opts.downloadBase,
            releasesUrl: this.opts.releasesUrl,
            fetchImpl: this.opts.fetchImpl,
            timeoutMs: this.opts.timeoutMs || 10000,
            assetsKnown,
          });
          break;
        } catch (candidateErr) {
          if (
            !assetsKnown &&
            candidateErr instanceof UpdateError &&
            candidateErr.code === 'network' &&
            candidateErr.httpStatus === 404
          ) {
            continue;
          }
          throw candidateErr;
        }
      }
      if (!candidate) {
        this.clearPending();
        this.state = { ...this.baseState(), phase: 'up-to-date', checkedAt };
        this.emit();
        return this.getState();
      }

      if (!candidate.asset) {
        this.clearPending();
        this.state = {
          ...this.baseState(),
          phase: 'available',
          latestVersion: candidate.latestVersion,
          releaseName: candidate.releaseName,
          releaseNotes: candidate.notes,
          releaseUrl: candidate.releaseUrl,
          publishedAt: candidate.publishedAt,
          checkedAt,
          supportsAutoUpdate: false,
          canInstall: false,
          installMode: 'none',
          notice: candidate.unavailableReason || '当前发布暂不提供应用内更新安装包，请前往 GitHub Release 下载。',
        };
        this.emit();
        return this.getState();
      }

      const asset = candidate.asset;
      // 校验当前平台资产名与清单一致（防御性；resolveUpdateCandidate 已检查）。
      const expectedName = assetNameForTarget(candidate.latestVersion, this.platform, this.arch);
      if (expectedName !== asset.name || manifestNameForPlatform(this.platform) === null) {
        this.pending = null;
        this.clearPending();
        this.state = {
          ...this.baseState(),
          phase: 'available',
          latestVersion: candidate.latestVersion,
          releaseName: candidate.releaseName,
          releaseNotes: candidate.notes,
          releaseUrl: candidate.releaseUrl,
          publishedAt: candidate.publishedAt,
          checkedAt,
          supportsAutoUpdate: false,
          installMode: 'none',
          notice: candidate.unavailableReason || '当前平台暂不支持应用内更新，请前往 GitHub Release 下载。',
        };
        this.emit();
        return this.getState();
      }

      const record: PendingRecord = {
        version: candidate.latestVersion,
        tag: candidate.tag,
        releaseName: candidate.releaseName,
        releaseNotes: candidate.notes,
        releaseUrl: candidate.releaseUrl,
        publishedAt: candidate.publishedAt,
        checkedAt,
        asset,
      };
      const changedAsset = previous && previous.asset.name !== asset.name;
      this.pending = record;
      this.persistPending();
      if (changedAsset) this.cleanupStaleFiles();

      const finalPath = this.filePathFor(asset.name);
      const partPath = `${finalPath}.part`;
      const mode = this.computeInstallMode(asset);
      const finalSize = statFileSize(finalPath);
      if (finalSize === asset.size) {
        this.state = {
          ...this.baseState(),
          ...this.metadataFromPending(record),
          phase: 'ready',
          checkedAt,
          readyAt: record.readyAt || checkedAt,
          downloadedBytes: asset.size,
          percent: 100,
          installMode: mode,
          canInstall: mode !== 'none' && this.supportsInstallOnHost(),
        };
        this.emit();
        return this.getState();
      }

      const partSize = downloadedBytesForAsset(finalPath, asset.size);
      const hasPartial = partSize > 0 && partSize < asset.size;
      this.state = {
        ...this.baseState(),
        ...this.metadataFromPending(record),
        phase: hasPartial ? 'paused' : 'available',
        checkedAt,
        downloadedBytes: partSize,
        percent: percentOf(partSize, asset.size),
        installMode: mode,
        canInstall: false,
        canResume: hasPartial,
        canPause: false,
      };
      this.emit();
      if (this.autoDownload) this.scheduleAutoDownload(450);
      return this.getState();
    } catch (err) {
      const failure = this.normalizeError(err);
      const checkedAt = this.now();
      if (this.pending) {
        // 保留当前待更新包信息，让失败重试后仍可继续下载/安装。
        const record = this.pending;
        const finalSize = statFileSize(this.filePathFor(record.asset.name));
        const partSize = downloadedBytesForAsset(this.filePathFor(record.asset.name), record.asset.size);
        const mode = this.computeInstallMode(record.asset);
        if (finalSize === record.asset.size && failure.code !== 'asset' && failure.code !== 'integrity') {
          this.state = {
            ...this.baseState(),
            ...this.metadataFromPending(record),
            phase: 'ready',
            checkedAt,
            readyAt: record.readyAt || checkedAt,
            downloadedBytes: record.asset.size,
            percent: 100,
            installMode: mode,
            canInstall: mode !== 'none' && this.supportsInstallOnHost(),
          };
        } else {
          this.state = {
            ...this.baseState(),
            ...this.metadataFromPending(record),
            phase: 'error',
            checkedAt,
            downloadedBytes: Math.min(partSize, record.asset.size),
            percent: percentOf(Math.min(partSize, record.asset.size), record.asset.size),
            installMode: mode,
            canInstall: false,
            canResume: partSize > 0 && partSize < record.asset.size,
            canPause: false,
            error: failure.message,
            errorCode: mapErrorCode(failure.code),
          };
        }
      } else {
        this.state = {
          ...this.baseState(),
          phase: 'error',
          checkedAt,
          error: failure.message,
          errorCode: mapErrorCode(failure.code),
        };
      }
      this.emit();
      return this.getState();
    }
  }

  // ------------------------------------------------------------ 下载与暂停
  async startDownload(): Promise<UpdateState> {
    this.clearAutoDownloadTimer();
    if (
      this.state.phase === 'downloading' ||
      this.state.phase === 'verifying' ||
      this.state.phase === 'ready' ||
      this.state.phase === 'installing'
    ) {
      return this.getState();
    }
    if (this.downloadPromise) return this.downloadPromise;
    const record = this.pending;
    if (!record || !record.asset) {
      // 没有待下载的候选版本时，转为一次手动检查。
      return this.checkForUpdates({ manual: true });
    }
    const asset = record.asset;
    const destPath = this.filePathFor(asset.name);
    const partPath = `${destPath}.part`;
    const finalSize = statFileSize(destPath);
    if (finalSize === asset.size) {
      const mode = this.computeInstallMode(asset);
      this.state = {
        ...this.state,
        ...this.metadataFromPending(record),
        phase: 'ready',
        checkedAt: record.checkedAt,
        readyAt: record.readyAt || this.now(),
        downloadedBytes: asset.size,
        percent: 100,
        bytesPerSecond: undefined,
        etaSeconds: undefined,
        error: undefined,
        errorCode: undefined,
        canInstall: mode !== 'none' && this.supportsInstallOnHost(),
        canPause: false,
        canResume: false,
        installMode: mode,
        supportsAutoUpdate: true,
      };
      this.emit();
      return this.getState();
    }
    const existingPart = downloadedBytesForAsset(destPath, asset.size);
    const controller = new AbortController();
    this.downloadAbort = controller;
    this.state = {
      ...this.state,
      ...this.metadataFromPending(record),
      phase: 'downloading',
      downloadedBytes: existingPart,
      percent: percentOf(existingPart, asset.size),
      bytesPerSecond: undefined,
      etaSeconds: undefined,
      error: undefined,
      errorCode: undefined,
      notice: undefined,
      readyAt: undefined,
      canInstall: false,
      canPause: true,
      canResume: false,
      installMode: this.computeInstallMode(asset),
      supportsAutoUpdate: true,
    };
    this.emit();
    const run = this.runDownload(record, asset, destPath, controller, existingPart);
    this.downloadPromise = run;
    try {
      return await run;
    } finally {
      if (this.downloadPromise === run) this.downloadPromise = null;
      if (this.downloadAbort === controller) this.downloadAbort = null;
    }
  }

  private resolveNetworkRetryDelays(): number[] {
    const raw = this.opts.networkRetryDelaysMs;
    if (!Array.isArray(raw)) return DEFAULT_NETWORK_RETRY_DELAYS_MS;
    return raw.filter((value) => typeof value === 'number' && Number.isFinite(value) && value >= 0);
  }

  private async runDownload(
    record: PendingRecord,
    asset: UpdateAsset,
    destPath: string,
    controller: AbortController,
    initialBytes: number
  ): Promise<UpdateState> {
    const startedAt = this.now();
    const speedSample = { lastAt: startedAt, lastBytes: initialBytes, bps: undefined as number | undefined };
    const partPath = `${destPath}.part`;
    const retryDelays = this.resolveNetworkRetryDelays();
    let retriesUsed = 0;
    try {
      for (;;) {
        try {
          await downloadUpdateAsset({
            url: asset.url,
            destPath,
            expectedSize: asset.size,
            expectedSha512: asset.sha512,
            fetchImpl: this.opts.fetchImpl,
            signal: controller.signal,
            retry: this.opts.downloadRetry,
            onProgress: (downloadedBytes, totalBytes) => {
              const now = this.now();
              const elapsed = (now - speedSample.lastAt) / 1000;
              if (elapsed >= 0.4) {
                const delta = downloadedBytes - speedSample.lastBytes;
                if (delta > 0 && elapsed > 0) {
                  const instant = delta / elapsed;
                  speedSample.bps = speedSample.bps ? speedSample.bps * 0.55 + instant * 0.45 : instant;
                }
                speedSample.lastAt = now;
                speedSample.lastBytes = downloadedBytes;
              }
              const bps = speedSample.bps && speedSample.bps > 0 ? Math.round(speedSample.bps) : undefined;
              const etaSeconds = bps ? Math.max(0, Math.round((totalBytes - downloadedBytes) / bps)) : undefined;
              this.state = {
                ...this.state,
                downloadedBytes,
                percent: percentOf(downloadedBytes, totalBytes),
                bytesPerSecond: bps,
                etaSeconds,
                notice: undefined,
              };
              this.emit();
            },
            onVerifying: () => {
              this.state = {
                ...this.state,
                phase: 'verifying',
                downloadedBytes: asset.size,
                percent: 100,
                bytesPerSecond: undefined,
                etaSeconds: undefined,
                notice: undefined,
                canPause: false,
                canResume: false,
              };
              this.emit();
            },
          });
          break;
        } catch (err) {
          const failure = this.normalizeError(err);
          const canRetry =
            failure.code === 'network' && !controller.signal.aborted && retriesUsed < retryDelays.length;
          if (!canRetry) throw err;
          const delay = retryDelays[retriesUsed];
          retriesUsed += 1;
          const resumedBytes = downloadedBytesForAsset(destPath, asset.size);
          // 保持 downloading 状态，用 notice 告知自动重连进度，并保留用户随时暂停的能力。
          this.state = {
            ...this.state,
            phase: 'downloading',
            downloadedBytes: resumedBytes,
            percent: percentOf(resumedBytes, asset.size),
            bytesPerSecond: undefined,
            etaSeconds: undefined,
            error: undefined,
            errorCode: undefined,
            notice: `网络连接中断，正在自动重连（${retriesUsed}/${retryDelays.length}）…`,
            canInstall: false,
            canPause: true,
            canResume: false,
          };
          this.emit();
          const waited = await abortableDelay(delay, controller.signal);
          if (!waited && controller.signal.aborted) throw new UpdateError('aborted', '已暂停下载');
          // 重连开始：重置速度基线，避免把断线等待时间算进下载速度。
          speedSample.lastAt = this.now();
          speedSample.lastBytes = downloadedBytesForAsset(destPath, asset.size);
          speedSample.bps = undefined;
        }
      }

      const readyAt = this.now();
      const completed: PendingRecord = { ...record, readyAt };
      this.pending = completed;
      this.persistPending();
      const mode = this.computeInstallMode(asset);
      this.state = {
        ...this.state,
        ...this.metadataFromPending(completed),
        phase: 'ready',
        readyAt,
        downloadedBytes: asset.size,
        percent: 100,
        bytesPerSecond: undefined,
        etaSeconds: undefined,
        error: undefined,
        errorCode: undefined,
        notice: undefined,
        installMode: mode,
        canInstall: mode !== 'none' && this.supportsInstallOnHost(),
        canPause: false,
        canResume: false,
        supportsAutoUpdate: true,
      };
      this.emit();
      return this.getState();
    } catch (err) {
      const failure = this.normalizeError(err);
      const partSize = downloadedBytesForAsset(destPath, asset.size);
      if (failure.code === 'aborted' || controller.signal.aborted) {
        this.state = {
          ...this.state,
          phase: 'paused',
          downloadedBytes: partSize,
          percent: percentOf(partSize, asset.size),
          bytesPerSecond: undefined,
          etaSeconds: undefined,
          error: undefined,
          errorCode: undefined,
          notice: undefined,
          canInstall: false,
          canPause: false,
          canResume: partSize > 0 && partSize < asset.size,
        };
      } else {
        this.state = {
          ...this.state,
          phase: 'error',
          downloadedBytes: partSize,
          percent: percentOf(partSize, asset.size),
          bytesPerSecond: undefined,
          etaSeconds: undefined,
          error: failure.message,
          errorCode: mapErrorCode(failure.code),
          notice: undefined,
          canInstall: false,
          canPause: false,
          canResume: failure.code !== 'integrity' && partSize > 0 && partSize < asset.size,
        };
      }
      this.emit();
      return this.getState();
    }
  }

  async pauseDownload(): Promise<UpdateState> {
    this.clearAutoDownloadTimer();
    if (this.state.phase !== 'downloading') return this.getState();
    const controller = this.downloadAbort;
    const pending = this.downloadPromise;
    if (controller) controller.abort();
    if (pending) {
      try {
        await pending;
      } catch {
        /* runDownload 内部已消化错误 */
      }
    }
    return this.getState();
  }

  // ------------------------------------------------------------ 安装
  async applyUpdate(): Promise<{ ok: boolean; action?: 'restarting' | 'opened' | 'manual' | 'unavailable'; error?: string }> {
    if (this.applying) return { ok: false, error: '更新正在准备中，请稍候' };
    if (this.state.phase !== 'ready' || !this.pending || !this.pending.asset) {
      return { ok: false, error: '更新尚未准备好，请稍候' };
    }
    this.applying = true;
    this.clearAutoDownloadTimer();
    const record = this.pending;
    const asset = record.asset;
    const destPath = this.filePathFor(asset.name);
    const mode = this.computeInstallMode(asset);
    const guided = mode === 'guided-dmg';
    try {
      if (!guided) {
        this.setState({ phase: 'verifying', canInstall: false, canPause: false, canResume: false, error: undefined, errorCode: undefined });
      }
      const size = statFileSize(destPath);
      if (size <= 0) {
        await fs.promises.unlink(`${destPath}.part`).catch(() => undefined);
        throw new UpdateError('asset', '更新安装包不存在，请重新下载');
      }
      if (size !== asset.size) {
        await fs.promises.unlink(destPath).catch(() => undefined);
        throw new UpdateError('integrity', '安装包大小异常，已移除损坏文件，请重新下载');
      }
      const digest = await sha512FileBase64(destPath);
      if (digest !== asset.sha512) {
        await fs.promises.unlink(destPath).catch(() => undefined);
        throw new UpdateError('integrity', '安装包完整性校验失败，已移除损坏文件，请重新下载');
      }
      if (!this.opts.performInstall) {
        throw new UpdateError('install', '当前环境不支持安装更新');
      }
      const plan: UpdateInstallPlan = {
        mode,
        filePath: destPath,
        version: record.version,
        assetName: asset.name,
      };
      if (!guided) {
        this.setState({ phase: 'installing', canInstall: false, canPause: false, canResume: false, installMode: mode });
      }
      const result = await this.opts.performInstall(plan);
      if (!result || (result.action !== 'restarting' && result.action !== 'opened' && result.action !== 'manual')) {
        throw new UpdateError('install', '安装器未能启动，请稍后重试');
      }
      if (result.action === 'restarting') {
        return { ok: true, action: 'restarting' };
      }
      // 引导式安装：应用继续运行，保持 ready 以便用户随时重新打开安装包或稍后处理。
      this.setState({
        phase: 'ready',
        readyAt: this.state.readyAt || this.now(),
        installMode: mode,
        canInstall: mode !== 'none' && this.supportsInstallOnHost(),
        canPause: false,
        canResume: false,
        error: undefined,
        errorCode: undefined,
      });
      return { ok: true, action: result.action };
    } catch (err) {
      const failure = this.normalizeError(err);
      if (failure.code === 'asset' || failure.code === 'integrity') {
        this.setState({
          phase: 'error',
          error: failure.message,
          errorCode: mapErrorCode(failure.code),
          canInstall: false,
          canPause: false,
          canResume: false,
          installMode: mode,
          downloadedBytes: 0,
          percent: 0,
        });
      } else {
        this.setState({
          phase: 'ready',
          installMode: mode,
          canInstall: mode !== 'none' && this.supportsInstallOnHost(),
          canPause: false,
          canResume: false,
        });
      }
      return { ok: false, error: failure.message };
    } finally {
      this.applying = false;
    }
  }

  /** 仅用于诊断/测试：当前待更新元数据（副本）。 */
  getPendingInfo(): { version: string; assetName: string; filePath: string; ready: boolean } | null {
    if (!this.pending) return null;
    const filePath = this.filePathFor(this.pending.asset.name);
    return {
      version: this.pending.version,
      assetName: this.pending.asset.name,
      filePath,
      ready: this.state.phase === 'ready',
    };
  }
}

export type { UpdatePhase, UpdateState, UpdateInstallPlan };
