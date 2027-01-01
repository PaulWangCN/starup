import {
  AlertTriangle,
  ArrowUpCircle,
  ChevronRight,
  Download,
  Loader2,
  Pause,
  Play,
  Rocket,
  ShieldCheck,
} from 'lucide-react';
import type { ReactNode } from 'react';
import { cx } from '../../lib/cx';
import { useUpdate } from './UpdateProvider';
import { clampPercent } from './updateFormat';
import '../../styles/update-pill.css';

/** 只有这些阶段（且存在 latestVersion）才在侧栏出现更新入口。 */
const VISIBLE_PHASES: ReadonlySet<StarUpUpdatePhase> = new Set([
  'available',
  'downloading',
  'verifying',
  'paused',
  'ready',
  'installing',
  'error',
]);

function pillPercent(phase: StarUpUpdatePhase, percent: number): number {
  const pct = clampPercent(percent);
  if (pct >= 100) return 100;
  if (pct <= 0) return 0;
  if (phase === 'downloading') return Math.max(1, Math.min(99, Math.floor(pct)));
  return Math.round(pct);
}

/**
 * 侧栏底部（主题切换上方）的非侵入式更新入口。
 * - 仅桌面端、且有已知新版本（latestVersion）时出现；
 * - 点击只打开更新中心，不重新检查、不打断下载；
 * - ready 时以蓝紫渐提高亮，进度阶段显示百分比与极细进度条。
 */
export function UpdatePill() {
  const update = useUpdate();
  if (!update || !update.state) return null;

  const state = update.state;
  const phase = state.phase;
  const latest = state.latestVersion;
  if (!latest || !VISIBLE_PHASES.has(phase)) return null;

  const pct = pillPercent(phase, state.percent);
  const version = `v${latest}`;
  const readyMode = state.installMode;
  const readyAction =
    readyMode === 'guided-dmg' ? '打开安装包' : readyMode === 'silent' || readyMode === 'auto-replace' ? '重启安装' : '查看详情';

  let title = '';
  let sub = '';
  let aria = '';
  let icon: ReactNode;
  let side: ReactNode;

  switch (phase) {
    case 'available':
      title = '发现新版本';
      sub = `${version} · 查看更新`;
      aria = `发现新版本 ${latest}，点击查看更新详情`;
      icon = <ArrowUpCircle size={15} strokeWidth={1.9} aria-hidden="true" />;
      side = <ChevronRight size={14} className="update-pill-arrow" aria-hidden="true" />;
      break;
    case 'downloading':
      title = '正在下载更新';
      sub = version;
      aria = `正在下载更新 ${latest}，${pct}%，点击查看进度`;
      icon = <Download size={15} strokeWidth={1.9} aria-hidden="true" />;
      side = (
        <span className="update-pill-pct" aria-hidden="true">
          {pct}%
        </span>
      );
      break;
    case 'verifying':
      title = '正在校验安装包';
      sub = `${version} · 请稍候`;
      aria = `正在校验安装包 ${latest}，点击查看进度`;
      icon = <ShieldCheck size={15} strokeWidth={1.9} aria-hidden="true" />;
      side = <Loader2 size={13} className="update-spin update-pill-spinner" aria-hidden="true" />;
      break;
    case 'paused':
      title = '更新已暂停';
      sub = `${version} · 继续下载`;
      aria = `更新已暂停，已下载 ${pct}%，点击继续`;
      icon = <Pause size={15} strokeWidth={1.9} aria-hidden="true" />;
      side = (
        <span className="update-pill-play" aria-hidden="true">
          <Play aria-hidden="true" size={11} strokeWidth={2.2} />
        </span>
      );
      break;
    case 'ready':
      title = '更新已就绪';
      sub = `${version} · ${readyAction}`;
      aria = `更新已就绪，新版本 ${latest}，点击${readyAction === '查看详情' ? '查看' : readyAction}`;
      icon = <Rocket size={15} strokeWidth={1.9} aria-hidden="true" />;
      side = <ChevronRight size={15} strokeWidth={2} className="update-pill-arrow" aria-hidden="true" />;
      break;
    case 'installing':
      title = '正在重启更新…';
      sub = `${version} · 请稍候`;
      aria = `正在重启更新，新版本 ${latest}`;
      icon = <Loader2 size={15} className="update-spin" aria-hidden="true" />;
      side = <Loader2 size={13} className="update-spin update-pill-spinner" aria-hidden="true" />;
      break;
    case 'error':
      title = '更新下载失败';
      sub = `${version} · 查看原因`;
      aria = `更新下载失败，新版本 ${latest}，点击查看原因`;
      icon = <AlertTriangle size={15} strokeWidth={1.9} aria-hidden="true" />;
      side = <ChevronRight size={14} className="update-pill-arrow" aria-hidden="true" />;
      break;
    default:
      return null;
  }

  const barPercent = phase === 'downloading' ? Math.max(pct > 0 ? 4 : 0, clampPercent(state.percent)) : 0;

  return (
    <button
      type="button"
      className={cx('update-pill', `is-${phase}`)}
      onClick={update.openPanel}
      aria-haspopup="dialog"
      aria-label={aria}
      title={aria}
    >
      <span className="update-pill-medallion" aria-hidden="true">
        {icon}
      </span>
      <span className="update-pill-body">
        <span className="update-pill-title">{title}</span>
        <span className="update-pill-sub">{sub}</span>
      </span>
      <span className="update-pill-side">{side}</span>
      {phase === 'downloading' ? (
        <span className="update-pill-bar" aria-hidden="true">
          <span className="update-pill-bar-fill" style={{ width: `${barPercent}%` }} />
        </span>
      ) : null}
      {phase === 'verifying' ? (
        <span className="update-pill-bar is-indeterminate" aria-hidden="true">
          <span className="update-pill-bar-fill" />
        </span>
      ) : null}
    </button>
  );
}
