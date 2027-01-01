import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from 'react';
import {
  AlertTriangle,
  ArrowRight,
  ArrowUpCircle,
  CheckCircle2,
  CloudDownload,
  Download,
  ExternalLink,
  Gauge,
  HardDriveDownload,
  Info,
  Loader2,
  PackageOpen,
  Pause,
  Play,
  RefreshCw,
  Rocket,
  ShieldCheck,
  Sparkles,
  Timer,
  WifiOff,
  X,
} from 'lucide-react';
import { cx } from '../../lib/cx';
import { Button } from '../ui/Button';
import { useDialogBehavior } from '../ui/dialog';
import { useUpdate } from './UpdateProvider';
import '../../styles/update.css';
import '../../styles/update-strategy.css';
import {
  clampPercent,
  formatBytes,
  formatCheckedAt,
  formatEta,
  formatReleaseDate,
  formatSpeed,
  isHttpUrl,
  parseReleaseNotes,
  platformLabel,
  shortDigest,
} from './updateFormat';

type BusyAction = 'check' | 'download' | 'pause' | 'apply' | 'policy' | 'cancel';

/** 更新安装时机策略选项（与主进程 desktop/updateStrategy.ts 的取值一一对应）。 */
const STRATEGY_OPTIONS: Array<{ value: StarUpUpdateStrategy; label: string; hint: string }> = [
  {
    value: 'rolling',
    label: '立即更新，不中断任务',
    hint: '老任务在旧版本运行时跑完，新任务直接用新版本。',
  },
  {
    value: 'immediate',
    label: '先暂停任务再更新',
    hint: '运行中任务在安全点暂停，更新后自动继续。',
  },
  {
    value: 'idle-window',
    label: '等任务结束后更新',
    hint: '等待运行中任务全部结束；等待期间暂停自动启动新任务。',
  },
  {
    value: 'quiet-hours',
    label: '仅在静默时段更新',
    hint: '只在设定时段内自动安装（可跨零点，如 22:00–02:00）。',
  },
];

const CLOCK_VALUE_RE = /^([01]?\d|2[0-3]):[0-5]\d$/;

function formatScheduledTime(ts?: number): string | null {
  if (typeof ts !== 'number' || !Number.isFinite(ts) || ts <= 0) return null;
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, '0');
  const now = new Date();
  const sameDay = now.getFullYear() === d.getFullYear() && now.getMonth() === d.getMonth() && now.getDate() === d.getDate();
  return `${sameDay ? '' : `${p(d.getMonth() + 1)}-${p(d.getDate())} `}${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** ready 阶段按策略与运行中任务数生成的任务影响说明。 */
function readyTaskImpactText(
  strategy: StarUpUpdateStrategy,
  activeRuns: number,
  quiet: StarUpUpdateQuietHours,
): string {
  const n = Math.max(0, Math.trunc(Number(activeRuns) || 0));
  if (strategy === 'immediate') {
    return n > 0 ? `将中断 ${n} 个运行中任务，更新后自动继续` : '当前没有运行中的任务，将直接安装';
  }
  if (strategy === 'idle-window') {
    return n > 0
      ? `有 ${n} 个任务正在运行：等待它们全部结束后自动安装（等待期间暂停自动启动新任务）`
      : '当前没有运行中的任务，将立即安装';
  }
  if (strategy === 'quiet-hours') {
    const base = `只在静默时段（${quiet.start}–${quiet.end}）自动安装`;
    return n > 0 ? `${base}；当前有 ${n} 个任务正在运行` : base;
  }
  return n > 0
    ? `有 ${n} 个任务正在运行：更新不会中断它们（老任务在旧版本运行时跑完，新任务用新版本）`
    : '当前没有运行中的任务，可以立即安装';
}
type OrbTone = 'brand' | 'success' | 'warn';
type ChipTone = 'accent' | 'success' | 'warn' | 'danger' | 'muted';

const GUIDED_STEPS: Array<{ title: string; desc: string }> = [
  {
    title: '打开 DMG 安装包',
    desc: '点击「打开安装包」（或双击下载好的 DMG），系统会挂载新版本的磁盘映像。',
  },
  {
    title: '拖入「应用程序」并替换',
    desc: '把 StarUp 拖到 Applications 文件夹，在系统提示时选择替换旧版本。',
  },
  {
    title: '退出并重新打开 StarUp',
    desc: '回到 StarUp 退出应用（⌘Q），再从「应用程序」重新打开，即可使用新版本。',
  },
];

/** 进度类阶段：下载中不足 1% 时显示 1%，未完成前不提前显示 100%。 */
function displayPercent(phase: StarUpUpdatePhase, percent: number): number {
  const pct = clampPercent(percent);
  if (pct >= 100) return 100;
  if (pct <= 0) return 0;
  if (phase === 'downloading') return Math.max(1, Math.min(99, Math.floor(pct)));
  return Math.round(pct);
}

function resolveInstallMode(state: StarUpUpdateState): StarUpUpdateInstallMode {
  if (state.installMode) return state.installMode;
  if (state.platform === 'win32') return state.canInstall ? 'silent' : 'none';
  if (state.platform === 'darwin') return state.canInstall ? 'auto-replace' : 'guided-dmg';
  return 'none';
}

function releaseCaption(state: StarUpUpdateState): string | null {
  const parts: string[] = [];
  const name = state.releaseName?.trim();
  // 纯版本号（如 v26.12.2）已在版本胶囊中展示，不再重复。
  if (name && !/^v?\d+(\.\d+)*$/i.test(name)) parts.push(name);
  const date = formatReleaseDate(state.publishedAt);
  if (date) parts.push(`发布于 ${date}`);
  return parts.length ? parts.join(' · ') : null;
}

function errorTip(state: StarUpUpdateState): string {
  const hasLatest = !!state.latestVersion;
  switch (state.errorCode) {
    case 'integrity':
      return '安装包与官方摘要不一致，损坏的文件已被移除，重新下载即可。';
    case 'permission':
      return '请确认当前账户对应用目录或更新目录有写入权限后重试。';
    case 'install':
      return '安装程序未能启动；可以稍后重试，或前往发布页手动下载安装包。';
    case 'asset':
      return '当前发布可能缺少适合这台设备的安装包，请前往发布页选择对应版本。';
    case 'io':
      return '请检查磁盘剩余空间与更新目录权限后重试。';
    case 'network':
      return hasLatest ? '网络中断导致下载没有完成，可以直接重试下载。' : '请确认设备已联网；如果使用代理，请检查系统代理是否可用。';
    default:
      return hasLatest ? '可以直接重试下载；如果仍然失败，请前往发布页手动下载。' : '更新服务暂时不可用，稍后再试通常可以恢复。';
  }
}

function liveAnnouncement(state: StarUpUpdateState): string {
  switch (state.phase) {
    case 'checking':
      return '正在检查更新';
    case 'up-to-date':
      return '当前已是最新版本';
    case 'available':
      return `发现新版本 ${state.latestVersion ?? ''}`.trim();
    case 'downloading':
      return `正在下载更新 ${state.latestVersion ?? ''}`.trim();
    case 'verifying':
      return '正在校验安装包';
    case 'paused':
      return '下载已暂停';
    case 'ready':
      return '新版本已就绪，可以安装';
    case 'installing':
      return '正在重启更新';
    case 'error':
      return state.latestVersion ? '更新下载遇到问题' : '检查更新失败';
    default:
      return '';
  }
}

/* ------------------------------------------------------------------ */
/* 展示型小组件                                                         */
/* ------------------------------------------------------------------ */

function Orb({
  tone,
  size = 'md',
  pulse = false,
  children,
}: {
  tone: OrbTone;
  size?: 'md' | 'lg';
  pulse?: boolean;
  children: ReactNode;
}) {
  return (
    <div className={cx('update-orb', `is-${tone}`, size === 'lg' && 'is-lg', pulse && 'has-pulse')} aria-hidden="true">
      <span className="update-orb-core">{children}</span>
    </div>
  );
}

function RingOrb({
  percent,
  tone,
  children,
}: {
  percent: number;
  tone: 'brand' | 'warn';
  children: ReactNode;
}) {
  const radius = 46;
  const circumference = 2 * Math.PI * radius;
  const pct = clampPercent(percent);
  const dashOffset = circumference * (1 - pct / 100);
  return (
    <div className={cx('update-ring', `is-${tone}`)} aria-hidden="true">
      <svg className="update-ring-svg" viewBox="0 0 112 112" focusable="false">
        <defs>
          <linearGradient id="update-ring-gradient" x1="0%" y1="0%" x2="100%" y2="100%">
            <stop offset="0%" className="update-ring-stop-from" />
            <stop offset="100%" className="update-ring-stop-to" />
          </linearGradient>
        </defs>
        <circle className="update-ring-track" cx="56" cy="56" r={radius} />
        <circle
          className="update-ring-fill"
          cx="56"
          cy="56"
          r={radius}
          strokeDasharray={`${circumference} ${circumference}`}
          strokeDashoffset={dashOffset}
          transform="rotate(-90 56 56)"
        />
      </svg>
      <div className="update-ring-center">{children}</div>
    </div>
  );
}

function StatusChip({
  tone,
  live = false,
  icon,
  children,
}: {
  tone: ChipTone;
  live?: boolean;
  icon?: ReactNode;
  children: ReactNode;
}) {
  return (
    <span className={cx('update-chip', `is-${tone}`, live && 'is-live')}>
      {icon ? (
        <span className="update-chip-icon" aria-hidden="true">
          {icon}
        </span>
      ) : (
        <span className="update-chip-dot" aria-hidden="true" />
      )}
      {children}
    </span>
  );
}

function Notice({ children }: { children: ReactNode }) {
  return (
    <div className="update-notice" role="note">
      <Info size={14} aria-hidden="true" />
      <span>{children}</span>
    </div>
  );
}

function VersionRail({
  current,
  latest,
  caption,
  celebrate = false,
}: {
  current: string;
  latest: string;
  caption?: string | null;
  celebrate?: boolean;
}) {
  return (
    <div className={cx('update-rail-wrap', celebrate && 'is-celebrate')}>
      <div className="update-rail" role="group" aria-label={`当前版本 ${current}，新版本 ${latest}`}>
        <div className="update-rail-item is-current">
          <span className="update-rail-label">当前版本</span>
          <span className="update-rail-num">v{current}</span>
        </div>
        <span className="update-rail-arrow" aria-hidden="true">
          <ArrowRight aria-hidden="true" size={15} strokeWidth={1.8} />
        </span>
        <div className="update-rail-item is-next">
          <span className="update-rail-label">新版本</span>
          <span className="update-rail-num">v{latest}</span>
        </div>
      </div>
      {caption ? (
        <div className="update-rail-caption" title={caption}>
          {caption}
        </div>
      ) : null}
    </div>
  );
}

function ReleaseNotes({ notes }: { notes?: string }) {
  const blocks = useMemo(() => parseReleaseNotes(notes), [notes]);
  return (
    <section className="update-notes" aria-label="更新内容">
      <header className="update-notes-head">
        <span className="update-notes-title">
          <Sparkles size={13} aria-hidden="true" />
          更新内容
        </span>
        {blocks.length > 0 ? <span className="update-notes-count">{blocks.length} 条</span> : null}
      </header>
      <div className="update-notes-scroll" tabIndex={0} aria-label="更新说明正文，可滚动">
        {blocks.length === 0 ? (
          <p className="update-notes-empty">本次更新包含体验优化与问题修复。</p>
        ) : (
          <div className="update-notes-body">
            {blocks.map((block, index) => (
              <p key={`${index}-${block.kind}`} className={cx('update-note', `is-${block.kind}`)}>
                {block.text}
              </p>
            ))}
          </div>
        )}
      </div>
    </section>
  );
}

function IntegrityLine({ state }: { state: StarUpUpdateState }) {
  const digest = shortDigest(state.sha512);
  const hasSize = typeof state.assetSize === 'number' && Number.isFinite(state.assetSize) && state.assetSize > 0;
  const hasDigest = !!digest;
  if (!hasDigest && !hasSize) return null;
  return (
    <div className="update-integrity">
      {hasDigest ? (
        <>
          <ShieldCheck size={13} aria-hidden="true" />
          <span>安装包已通过 SHA-512 完整性校验</span>
          <code title={state.sha512 ?? undefined}>{digest}</code>
        </>
      ) : (
        <>
          <HardDriveDownload size={13} aria-hidden="true" />
          <span>安装包大小 {formatBytes(state.assetSize)}</span>
        </>
      )}
      {hasDigest && hasSize ? (
        <>
          <span className="update-dot" aria-hidden="true" />
          <span>{formatBytes(state.assetSize)}</span>
        </>
      ) : null}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* 更新中心弹窗                                                         */
/* ------------------------------------------------------------------ */

export function UpdateCenter() {
  const update = useUpdate();
  const state = update?.state ?? null;
  const panelRef = useRef<HTMLDivElement>(null);
  const [busy, setBusy] = useState<BusyAction | null>(null);
  const [openedHint, setOpenedHint] = useState(false);
  const openedTimer = useRef<number | null>(null);
  const policy = update?.policy ?? null;
  const activeStrategy: StarUpUpdateStrategy = policy?.strategy ?? 'rolling';
  const quietHours: StarUpUpdateQuietHours = policy?.quietHours ?? { start: '02:00', end: '06:00' };
  const [quietDraft, setQuietDraft] = useState<{ start: string; end: string }>({
    start: quietHours.start,
    end: quietHours.end,
  });
  useEffect(() => {
    setQuietDraft({ start: quietHours.start, end: quietHours.end });
  }, [quietHours.start, quietHours.end]);

  const closePanel = update?.closePanel ?? (() => undefined);
  // 仅在本组件挂载（panelOpen）时启用：Esc 关闭、焦点圈定、关闭后还原焦点与 body.overlay-open。
  useDialogBehavior(true, closePanel, panelRef, 'first');

  // 打开时锁定 body 滚动，关闭恢复（与 useDialogBehavior 的 overlay-open 双保险）。
  useEffect(() => {
    if (typeof document === 'undefined') return;
    const previous = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = previous;
    };
  }, []);

  useEffect(
    () => () => {
      if (openedTimer.current !== null) window.clearTimeout(openedTimer.current);
    },
    [],
  );

  const phase = state?.phase;

  // 离开 ready 后清除“已打开安装包”的提示，避免误导。
  useEffect(() => {
    if (openedHint && phase !== 'ready') setOpenedHint(false);
  }, [openedHint, phase]);

  const runCheck = async () => {
    if (!update || busy) return;
    setOpenedHint(false);
    setBusy('check');
    try {
      await update.checkNow();
    } finally {
      setBusy(null);
    }
  };

  const runDownload = async () => {
    if (!update || busy) return;
    setBusy('download');
    try {
      await update.startDownload();
    } finally {
      setBusy(null);
    }
  };

  const runPause = async () => {
    if (!update || busy) return;
    setBusy('pause');
    try {
      await update.pauseDownload();
    } finally {
      setBusy(null);
    }
  };

  const runApply = async () => {
    if (!update || busy) return;
    setBusy('apply');
    try {
      const result = await update.applyUpdate();
      if (result?.ok && (result.action === 'opened' || result.action === 'manual')) {
        setOpenedHint(true);
        if (openedTimer.current !== null) window.clearTimeout(openedTimer.current);
        openedTimer.current = window.setTimeout(() => setOpenedHint(false), 6000);
      }
    } finally {
      setBusy(null);
    }
  };

  const runPolicyChange = async (patch: {
    strategy?: StarUpUpdateStrategy;
    quietHours?: Partial<StarUpUpdateQuietHours>;
  }) => {
    if (!update || busy) return;
    setBusy('policy');
    try {
      await update.updatePolicy(patch);
    } finally {
      setBusy(null);
    }
  };

  const commitQuietDraft = (next: { start: string; end: string }) => {
    if (!update || busy) return;
    if (!CLOCK_VALUE_RE.test(next.start) || !CLOCK_VALUE_RE.test(next.end)) return;
    if (next.start === next.end) return;
    if (next.start === quietHours.start && next.end === quietHours.end) return;
    void runPolicyChange({ quietHours: next });
  };

  const runCancelWait = async () => {
    if (!update || busy) return;
    setBusy('cancel');
    try {
      await update.cancelAutoInstall();
    } finally {
      setBusy(null);
    }
  };

  if (!update || !state) return null;

  const p = state.phase;
  const current = state.currentVersion || '';
  const latest = state.latestVersion || '';
  const hasLatest = latest.length > 0;
  const platform = platformLabel(state.platform);
  const percent = clampPercent(state.percent);
  const shownPercent = displayPercent(p, percent);
  const checked = formatCheckedAt(state.checkedAt);
  const caption = releaseCaption(state);
  const speed = formatSpeed(state.bytesPerSecond);
  const eta = formatEta(state.etaSeconds);
  const releaseHref = isHttpUrl(state.releaseUrl) ? state.releaseUrl!.trim() : null;
  const checkBusy = busy === 'check' || p === 'checking';
  const busyOtherThanCheck = busy !== null && busy !== 'check';
  const downloadingLike = p === 'downloading' || p === 'verifying' || p === 'paused';
  const isVerifying = p === 'verifying';
  const isPaused = p === 'paused';
  const announcement = liveAnnouncement(state);

  const later = (options?: { label?: string; autofocus?: boolean; disabled?: boolean }) => (
    <Button
      variant="ghost"
      className="update-later"
      onClick={closePanel}
      disabled={options?.disabled}
      data-autofocus={options?.autofocus ? '' : undefined}
    >
      {options?.label ?? '稍后'}
    </Button>
  );

  const hero = (options: {
    orb: ReactNode;
    kicker: string;
    title: string;
    desc: string;
    chip?: ReactNode;
  }) => (
    <header className="update-hero">
      <div className="update-hero-orb">{options.orb}</div>
      <p className="update-kicker">{options.kicker}</p>
      <h2 id="update-dialog-title" className="update-title">
        {options.title}
      </h2>
      <p id="update-dialog-desc" className="update-desc">
        {options.desc}
      </p>
      {options.chip ? <div className="update-hero-chip">{options.chip}</div> : null}
    </header>
  );

  const renderBody = () => {
    switch (p) {
      case 'idle': {
        return (
          <>
            {hero({
              orb: (
                <Orb tone="brand">
                  <ArrowUpCircle aria-hidden="true" size={34} strokeWidth={1.7} />
                </Orb>
              ),
              kicker: 'Software Update',
              title: '检查更新',
              desc: '看看 StarUp 是否有新的版本与改进。',
              chip: <StatusChip tone="muted">等待检查</StatusChip>,
            })}
            <div className="update-hero-facts">
              <span className="update-fact">
                当前版本 <strong>v{current}</strong>
              </span>
              <span className="update-fact">{platform}</span>
            </div>
            <div className="update-actions">
              <Button
                variant="primary"
                className="update-cta"
                icon={<RefreshCw aria-hidden="true" size={15} />}
                loading={checkBusy}
                onClick={() => void runCheck()}
                data-autofocus=""
              >
                检查更新
              </Button>
              {later({ disabled: busy !== null })}
            </div>
            <p className="update-hint">只检查版本信息，不会影响你正在进行的任务。</p>
          </>
        );
      }

      case 'checking': {
        return (
          <>
            {hero({
              orb: (
                <Orb tone="brand" pulse>
                  <RefreshCw aria-hidden="true" size={30} className="update-spin" strokeWidth={1.8} />
                </Orb>
              ),
              kicker: 'Checking for Updates',
              title: '正在检查更新…',
              desc: `正在确认 v${current} 之后是否有新版本，请稍候。`,
              chip: (
                <StatusChip tone="accent" live>
                  检查中
                </StatusChip>
              ),
            })}
            <div className="update-hero-facts">
              <span className="update-fact">
                当前版本 <strong>v{current}</strong>
              </span>
            </div>
            <div className="update-actions">
              <Button variant="primary" className="update-cta" loading>
                检查中…
              </Button>
              {later({ autofocus: true })}
            </div>
            <p className="update-hint">检查在后台进行，关闭窗口也不会打断。</p>
          </>
        );
      }

      case 'up-to-date': {
        return (
          <>
            {hero({
              orb: (
                <Orb tone="success">
                  <CheckCircle2 aria-hidden="true" size={36} strokeWidth={1.6} />
                </Orb>
              ),
              kicker: "You're Up to Date",
              title: '当前已是最新版本',
              desc: `StarUp v${current} 已是最新版本，感谢你的关注。`,
              chip: (
                <StatusChip tone="success" icon={<CheckCircle2 aria-hidden="true" size={12} />}>
                  已是最新
                </StatusChip>
              ),
            })}
            {checked ? (
              <div className="update-checked">
                <span className="update-checked-dot" aria-hidden="true" />
                上次检查：<span title={checked.full ?? undefined}>{checked.short}</span>
              </div>
            ) : null}
            <div className="update-actions">
              <Button
                variant="primary"
                className="update-cta"
                icon={<RefreshCw aria-hidden="true" size={15} />}
                loading={checkBusy}
                onClick={() => void runCheck()}
                data-autofocus=""
              >
                重新检查
              </Button>
              {later({ label: '关闭', disabled: busy !== null })}
            </div>
            <p className="update-hint">发现新版本时，侧栏会安静地提醒你，不会打断正在进行的任务。</p>
          </>
        );
      }

      case 'available': {
        const manualOnly = state.supportsAutoUpdate === false;
        return (
          <>
            {hero({
              orb: (
                <Orb tone="brand">
                  {manualOnly ? <PackageOpen aria-hidden="true" size={34} strokeWidth={1.7} /> : <CloudDownload aria-hidden="true" size={34} strokeWidth={1.7} />}
                </Orb>
              ),
              kicker: 'New Release',
              title: '发现新版本',
              desc: manualOnly
                ? '这个版本需要前往发布页手动下载安装包。'
                : '新版本已经发布，下载后会自动校验，准备就绪即可安装。',
              chip: manualOnly ? (
                <StatusChip tone="warn">仅提供手动下载</StatusChip>
              ) : (
                <StatusChip tone="accent">有新版本可用</StatusChip>
              ),
            })}
            {hasLatest ? (
              <VersionRail current={current} latest={latest} caption={caption} />
            ) : null}
            {state.notice ? <Notice>{state.notice}</Notice> : null}
            <ReleaseNotes notes={state.releaseNotes} />
            <div className="update-actions">
              {manualOnly ? (
                releaseHref ? (
                  <a
                    className="btn btn-primary update-cta update-anchor-btn"
                    href={releaseHref}
                    target="_blank"
                    rel="noreferrer"
                    data-autofocus=""
                  >
                    <span className="btn-icon-slot" aria-hidden="true">
                      <ExternalLink aria-hidden="true" size={15} />
                    </span>
                    <span className="btn-label">前往 GitHub Release 下载</span>
                  </a>
                ) : null
              ) : (
                <Button
                  variant="primary"
                  className="update-cta"
                  icon={<Download aria-hidden="true" size={16} />}
                  loading={busy === 'download'}
                  onClick={() => void runDownload()}
                  data-autofocus=""
                >
                  下载更新
                </Button>
              )}
              {later({ disabled: busy !== null })}
            </div>
            <p className="update-hint">
              {manualOnly
                ? '下载完成后，运行新的安装包即可完成更新，本地数据不会丢失。'
                : '下载完成后会提示你安装，关闭窗口不会影响后台任务。'}
            </p>
          </>
        );
      }

      case 'downloading':
      case 'verifying':
      case 'paused': {
        const ringChildren = isVerifying ? (
          <ShieldCheck aria-hidden="true" size={28} strokeWidth={1.7} />
        ) : (
          <>
            <span className="update-ring-num">{shownPercent}</span>
            <span className="update-ring-unit">%</span>
          </>
        );
        const title = isVerifying ? '正在校验安装包' : isPaused ? '下载已暂停' : '正在下载新版本';
        const desc = isVerifying
          ? '安装包已下载完成，正在核对完整性，请稍候片刻。'
          : isPaused
            ? `已暂停在 ${shownPercent}%，进度已经保存，继续后会从断点接着下载。`
            : '下载在后台进行，关闭窗口也不会中断，完成后会提醒你安装。';
        const kicker = isVerifying ? 'Verifying Package' : isPaused ? 'Download Paused' : 'Downloading Update';
        return (
          <>
            {hero({
              orb: (
                <RingOrb percent={isVerifying ? 100 : percent} tone={isPaused ? 'warn' : 'brand'}>
                  {ringChildren}
                </RingOrb>
              ),
              kicker,
              title,
              desc,
              chip: isVerifying ? (
                <StatusChip tone="accent" live>
                  正在校验
                </StatusChip>
              ) : isPaused ? (
                <StatusChip tone="warn">已暂停</StatusChip>
              ) : (
                <StatusChip tone="accent" live>
                  下载中
                </StatusChip>
              ),
            })}
            {hasLatest ? <VersionRail current={current} latest={latest} caption={caption} /> : null}
            {state.notice ? <Notice>{state.notice}</Notice> : null}
            {/* 下载/校验/暂停阶段聚焦进度与主操作：说明已在 available 阶段展示，避免 720px 视口下主按钮被挤出可视区 */}
            <div className="update-progress">
              <div
                className={cx('update-bar', isPaused && 'is-paused', isVerifying && 'is-verifying')}
                role="progressbar"
                aria-label="更新下载进度"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={Math.round(percent)}
                aria-valuetext={`已下载 ${shownPercent}%`}
              >
                <span className="update-bar-fill" style={{ width: `${percent}%` }} />
              </div>
              <div className="update-progress-meta">
                <span className="update-progress-bytes">
                  已下载 <strong>{formatBytes(state.downloadedBytes)}</strong>
                  {typeof state.assetSize === 'number' && state.assetSize > 0
                    ? ` / ${formatBytes(state.assetSize)}`
                    : ''}
                </span>
                <span className="update-progress-stats">
                  {isVerifying ? (
                    <span className="update-stat">
                      <ShieldCheck size={12} aria-hidden="true" />
                      正在核对摘要
                    </span>
                  ) : isPaused ? (
                    <span className="update-stat">
                      <span className="update-stat-dot" aria-hidden="true" />
                      进度已保留
                    </span>
                  ) : (
                    <>
                      {speed ? (
                        <span className="update-stat">
                          <Gauge size={12} aria-hidden="true" />
                          {speed}
                        </span>
                      ) : null}
                      {eta ? (
                        <span className="update-stat">
                          <Timer size={12} aria-hidden="true" />
                          剩余 {eta}
                        </span>
                      ) : null}
                    </>
                  )}
                </span>
              </div>
            </div>
            <div className="update-actions">
              {isVerifying ? (
                <Button variant="primary" className="update-cta" loading>
                  正在准备…
                </Button>
              ) : isPaused ? (
                <Button
                  variant="primary"
                  className="update-cta"
                  icon={<Play aria-hidden="true" size={15} />}
                  loading={busy === 'download'}
                  disabled={state.canResume === false || (busy !== null && busy !== 'download')}
                  onClick={() => void runDownload()}
                  data-autofocus=""
                >
                  继续下载
                </Button>
              ) : (
                <Button
                  variant="primary"
                  className="update-cta"
                  icon={<Pause aria-hidden="true" size={15} />}
                  loading={busy === 'pause'}
                  disabled={state.canPause === false || (busy !== null && busy !== 'pause')}
                  onClick={() => void runPause()}
                  data-autofocus=""
                >
                  暂停下载
                </Button>
              )}
              {isVerifying ? null : later({ disabled: busy !== null })}
            </div>
            <p className="update-hint">
              {isVerifying
                ? '正在核对安装包完整性，完成后会自动开始安装。'
                : isPaused
                  ? '下载进度已保存，可以随时继续，或关闭窗口稍后再来。'
                  : '关闭窗口不会中断下载，随时可以回到这里查看进度。'}
            </p>
          </>
        );
      }

      case 'ready': {
        const mode = resolveInstallMode(state);
        const guided = mode === 'guided-dmg';
        const selfInstall = mode === 'silent' || mode === 'auto-replace';
        const applying = busy === 'apply';
        const schedule = state.schedule;
        const activeRuns = Math.max(0, Math.trunc(Number(schedule?.activeRuns) || 0));
        const waiting = schedule?.waiting === true && schedule.reason !== 'none';
        const cancelledWait = schedule?.cancelled === true;
        const impactText = readyTaskImpactText(activeStrategy, activeRuns, quietHours);
        const untilText = formatScheduledTime(schedule?.until);
        const primaryLabel =
          mode === 'silent' ? '立即重启并安装' : mode === 'auto-replace' ? '立即重启并更新' : '打开安装包';
        const hint = guided
          ? '按下方三步完成安装，本地数据不会丢失。'
          : mode === 'silent'
            ? 'StarUp 会自动关闭并安装更新，完成后自动重新打开；你的本地数据不会丢失。'
            : mode === 'auto-replace'
              ? 'StarUp 会自动替换「应用程序」中的旧版本并重新打开；你的本地数据不会丢失。'
              : '下载新的安装包后手动安装即可完成更新，本地数据不会丢失。';

        return (
          <>
            {hero({
              orb: (
                <Orb tone={guided || selfInstall ? 'brand' : 'brand'} size="lg" pulse>
                  <Rocket aria-hidden="true" size={38} strokeWidth={1.6} className="update-rocket" />
                </Orb>
              ),
              kicker: 'Ready to Install',
              title: '新版本已就绪',
              desc: guided
                ? `StarUp v${latest || current} 的安装包已下载完成，打开 DMG 并按下面三步即可完成更新。`
                : `StarUp v${latest || current} 已下载完成，随时可以安装。`,
              chip: (
                <StatusChip tone="success" icon={<ShieldCheck aria-hidden="true" size={12} />}>
                  更新包已就绪
                </StatusChip>
              ),
            })}
            {hasLatest ? (
              <VersionRail current={current} latest={latest} caption={caption} celebrate />
            ) : null}

            {!guided ? (
              <>
                <div
                  className={cx(
                    'update-task-impact',
                    activeStrategy === 'immediate' && activeRuns > 0 && 'is-warn',
                    activeStrategy === 'idle-window' && activeRuns > 0 && 'is-warn',
                  )}
                  role="status"
                >
                  <Info size={14} aria-hidden="true" />
                  <span>{impactText}</span>
                </div>

                {waiting ? (
                  <div className="update-wait" role="status" aria-live="polite">
                    <div className="update-wait-head">
                      <Timer size={14} aria-hidden="true" />
                      <span className="update-wait-title">{schedule?.message || '正在等待合适的安装时机…'}</span>
                    </div>
                    {untilText ? <div className="update-wait-sub">预计开始时间：{untilText}</div> : null}
                    <div className="update-wait-actions">
                      <Button
                        variant="secondary"
                        className="update-wait-cancel"
                        icon={<X aria-hidden="true" size={14} />}
                        loading={busy === 'cancel'}
                        disabled={busy !== null && busy !== 'cancel'}
                        onClick={() => void runCancelWait()}
                      >
                        取消自动安装
                      </Button>
                    </div>
                  </div>
                ) : cancelledWait ? (
                  <div className="update-wait is-cancelled" role="status">
                    <div className="update-wait-head">
                      <X size={14} aria-hidden="true" />
                      <span className="update-wait-title">{schedule?.message || '已取消自动安装'}</span>
                    </div>
                    <div className="update-wait-sub">
                      可点击下方按钮手动安装，或切换安装时机策略重新启用自动安装。
                    </div>
                  </div>
                ) : null}

                <div className="update-strategy" role="radiogroup" aria-label="更新安装时机">
                  <div className="update-strategy-head">
                    <span className="update-strategy-title">安装时机</span>
                    <span className="update-strategy-note">更新下载完成后按此策略自动安装</span>
                  </div>
                  <div className="update-strategy-grid">
                    {STRATEGY_OPTIONS.map((option) => {
                      const active = activeStrategy === option.value;
                      return (
                        <button
                          key={option.value}
                          type="button"
                          role="radio"
                          aria-checked={active}
                          className={cx('update-strategy-option', active && 'is-active')}
                          disabled={busy !== null}
                          onClick={() => {
                            if (!active) void runPolicyChange({ strategy: option.value });
                          }}
                        >
                          <span className="update-strategy-label">{option.label}</span>
                          <span className="update-strategy-hint">{option.hint}</span>
                        </button>
                      );
                    })}
                  </div>
                  {activeStrategy === 'quiet-hours' ? (
                    <div className="update-quiet">
                      <label className="update-quiet-field">
                        <span>开始</span>
                        <input
                          type="time"
                          value={quietDraft.start}
                          disabled={busy !== null}
                          onChange={(event) =>
                            setQuietDraft((prev) => ({ ...prev, start: event.target.value }))
                          }
                          onBlur={() => commitQuietDraft(quietDraft)}
                        />
                      </label>
                      <span className="update-quiet-sep">至</span>
                      <label className="update-quiet-field">
                        <span>结束</span>
                        <input
                          type="time"
                          value={quietDraft.end}
                          disabled={busy !== null}
                          onChange={(event) =>
                            setQuietDraft((prev) => ({ ...prev, end: event.target.value }))
                          }
                          onBlur={() => commitQuietDraft(quietDraft)}
                        />
                      </label>
                      <span className="update-quiet-note">允许跨零点（如 22:00–02:00）</span>
                    </div>
                  ) : null}
                </div>
              </>
            ) : null}

            {!guided && state.notice ? <Notice>{state.notice}</Notice> : null}

            <div className="update-actions">
              {selfInstall ? (
                <Button
                  variant="primary"
                  className="update-cta update-cta-hero"
                  icon={<Rocket aria-hidden="true" size={16} />}
                  loading={applying}
                  onClick={() => void runApply()}
                >
                  {primaryLabel}
                </Button>
              ) : guided ? (
                <Button
                  variant="primary"
                  className="update-cta update-cta-hero"
                  icon={<PackageOpen aria-hidden="true" size={16} />}
                  loading={applying}
                  onClick={() => void runApply()}
                >
                  {primaryLabel}
                </Button>
              ) : releaseHref ? (
                <a
                  className="btn btn-primary update-cta update-cta-hero update-anchor-btn"
                  href={releaseHref}
                  target="_blank"
                  rel="noreferrer"
                >
                  <span className="btn-icon-slot" aria-hidden="true">
                    <ExternalLink aria-hidden="true" size={15} />
                  </span>
                  <span className="btn-label">前往 GitHub Release 下载</span>
                </a>
              ) : null}
              {later({ autofocus: true, disabled: applying })}
            </div>

            {openedHint ? (
              <div className="update-opened" role="status">
                <CheckCircle2 size={14} aria-hidden="true" />
                已打开安装包，请按下方步骤完成安装。
              </div>
            ) : null}

            <p className="update-hint">{hint}</p>

            {guided ? (
              <div className="update-guide">
                <div className="update-guide-head">
                  <PackageOpen size={14} aria-hidden="true" />
                  <span>完成安装只需三步</span>
                </div>
                {state.notice ? (
                  <div className="update-guide-notice" role="note">
                    <Info size={14} aria-hidden="true" />
                    <span>{state.notice}</span>
                  </div>
                ) : null}
                <ol className="update-steps">
                  {GUIDED_STEPS.map((step, index) => (
                    <li key={step.title} className="update-step">
                      <span className="update-step-no" aria-hidden="true">
                        {index + 1}
                      </span>
                      <div className="update-step-text">
                        <div className="update-step-title">{step.title}</div>
                        <div className="update-step-desc">{step.desc}</div>
                      </div>
                    </li>
                  ))}
                </ol>
              </div>
            ) : null}

            <IntegrityLine state={state} />
          </>
        );
      }

      case 'installing': {
        return (
          <>
            {hero({
              orb: (
                <Orb tone="brand" size="lg" pulse>
                  <Loader2 aria-hidden="true" size={34} strokeWidth={1.8} className="update-spin" />
                </Orb>
              ),
              kicker: 'Installing Update',
              title: '正在重启更新…',
              desc: '更新已经开始安装，StarUp 会自动关闭并重新打开，请稍候片刻。',
              chip: (
                <StatusChip tone="accent" live>
                  正在安装
                </StatusChip>
              ),
            })}
            {hasLatest ? <VersionRail current={current} latest={latest} caption={caption} celebrate /> : null}
            <div className="update-installing" role="status" aria-live="polite">
              <span className="update-installing-spinner" aria-hidden="true">
                <Loader2 aria-hidden="true" size={16} className="update-spin" />
              </span>
              <div className="update-installing-text">
                <div className="update-installing-title">正在重启…</div>
                <div className="update-installing-desc">如果没有自动重新打开，请稍等几秒，或手动启动 StarUp。</div>
              </div>
            </div>
            <p className="update-hint">安装期间无需任何操作，本地数据不会丢失。</p>
          </>
        );
      }

      case 'error': {
        const retryDownload = hasLatest;
        const isNetwork = state.errorCode === 'network';
        const tip = errorTip(state);
        return (
          <>
            {hero({
              orb: (
                <Orb tone="warn">
                  {isNetwork ? <WifiOff aria-hidden="true" size={34} strokeWidth={1.7} /> : <AlertTriangle aria-hidden="true" size={34} strokeWidth={1.7} />}
                </Orb>
              ),
              kicker: hasLatest ? 'Update Interrupted' : 'Check Failed',
              title: hasLatest ? '更新下载遇到问题' : '检查更新失败',
              desc: hasLatest
                ? `新版本 v${latest} 还没有准备完成，你可以重试下载或重新检查。`
                : '暂时没能获取最新版本信息，请检查网络后重新检查。',
              chip: (
                <StatusChip tone={hasLatest ? 'warn' : 'danger'}>
                  {hasLatest ? '更新未完成' : '检查未完成'}
                </StatusChip>
              ),
            })}
            {hasLatest ? <VersionRail current={current} latest={latest} caption={caption} /> : null}
            {state.notice ? <Notice>{state.notice}</Notice> : null}
            <div className="update-error" role="alert">
              <div className="update-error-icon" aria-hidden="true">
                <AlertTriangle aria-hidden="true" size={16} />
              </div>
              <div className="update-error-text">
                <div className="update-error-msg">{state.error || '更新过程中遇到问题，请稍后重试。'}</div>
                <div className="update-error-tip">{tip}</div>
              </div>
            </div>
            <div className="update-actions">
              {retryDownload ? (
                <>
                  <Button
                    variant="primary"
                    className="update-cta"
                    icon={<RefreshCw aria-hidden="true" size={15} />}
                    loading={busy === 'download'}
                    disabled={busyOtherThanCheck}
                    onClick={() => void runDownload()}
                    data-autofocus=""
                  >
                    重试下载
                  </Button>
                  <Button
                    variant="secondary"
                    className="update-cta"
                    icon={<RefreshCw aria-hidden="true" size={15} />}
                    loading={busy === 'check'}
                    disabled={busy === 'download' || busy === 'pause' || busy === 'apply'}
                    onClick={() => void runCheck()}
                  >
                    重新检查
                  </Button>
                </>
              ) : (
                <Button
                  variant="primary"
                  className="update-cta"
                  icon={<RefreshCw aria-hidden="true" size={15} />}
                  loading={busy === 'check'}
                  disabled={busy === 'download' || busy === 'pause' || busy === 'apply'}
                  onClick={() => void runCheck()}
                  data-autofocus=""
                >
                  重新检查
                </Button>
              )}
              {later({ disabled: busy !== null })}
            </div>
            {releaseHref ? (
              <div className="update-error-links">
                <a className="update-text-link" href={releaseHref} target="_blank" rel="noreferrer">
                  前往发布页手动下载
                  <ExternalLink size={12} aria-hidden="true" />
                </a>
              </div>
            ) : null}
            <p className="update-hint">
              {retryDownload
                ? state.canResume || percent > 0
                  ? '重试会从已下载的进度继续；如果仍然失败，可以重新检查一次。'
                  : '重试会重新下载安装包；如果仍然失败，请前往发布页手动下载。'
                : '如果网络正常仍无法检查，可以稍后再试。'}
            </p>
          </>
        );
      }

      default:
        return null;
    }
  };

  const showFootCheck = p !== 'checking' && p !== 'up-to-date' && p !== 'installing' && p !== 'idle';

  return (
    <div
      className="update-overlay"
      onMouseDown={(event: ReactMouseEvent<HTMLDivElement>) => {
        if (event.target === event.currentTarget) closePanel();
      }}
    >
      <div
        ref={panelRef}
        className={cx('update-dialog', `is-${p}`)}
        role="dialog"
        aria-modal="true"
        aria-labelledby="update-dialog-title"
        aria-describedby="update-dialog-desc"
        aria-busy={p === 'checking' || p === 'verifying' || p === 'installing'}
        tabIndex={-1}
      >
        <div className="update-atmosphere" aria-hidden="true">
          <span className="update-glow update-glow-a" />
          <span className="update-glow update-glow-b" />
          <span className="update-grid" />
        </div>

        <button type="button" className="update-close" onClick={closePanel} aria-label="关闭更新中心" title="关闭（Esc）">
          <X size={16} strokeWidth={2} aria-hidden="true" />
        </button>

        <span className="sr-only" role="status" aria-live="polite">
          {announcement}
        </span>

        <div className="update-body">{renderBody()}</div>

        <footer className="update-foot">
          <span className="update-foot-brand">
            <span className="update-foot-mark" aria-hidden="true" />
            <span>StarUp</span>
            <span className="update-foot-ver">v{current || '—'}</span>
            <span className="update-foot-sep" aria-hidden="true">
              ·
            </span>
            <span>{platform}</span>
          </span>
          {showFootCheck ? (
            <button
              type="button"
              className="update-foot-check"
              onClick={() => void runCheck()}
              disabled={checkBusy || busy !== null}
            >
              <RefreshCw size={12} className={checkBusy ? 'update-spin' : undefined} aria-hidden="true" />
              {checkBusy ? '正在检查…' : '检查更新'}
            </button>
          ) : (
            <span className="update-foot-note">{downloadingLike ? '可安全关闭此窗口' : 'StarUp 桌面端'}</span>
          )}
        </footer>
      </div>
    </div>
  );
}
