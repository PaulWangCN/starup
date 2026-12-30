// 评测：把失败任务的机器证据固化为回归用例，用真实命令对比基线，在升级、换模型或改提示词前发现可靠性回退。
import { useCallback, useEffect, useRef, useState, type FormEvent, type RefObject } from 'react';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  CircleHelp,
  CircleSlash,
  Copy,
  Download,
  Eye,
  FileDown,
  FlaskConical,
  FolderGit2,
  History,
  Info,
  ListChecks,
  Loader2,
  Pencil,
  Pin,
  PinOff,
  Play,
  Plus,
  RefreshCw,
  ShieldCheck,
  Terminal,
  Timer,
  Trash2,
  XCircle,
} from 'lucide-react';
import { api } from '../api';
import type {
  EvalAlert,
  EvalBaselineSource,
  EvalCandidate,
  EvalCandidateCommand,
  EvalCase,
  EvalCaseCreateInput,
  EvalCaseSource,
  EvalGateVerdict,
  EvalItemDelta,
  EvalItemStatus,
  EvalOverview,
  EvalRun,
  EvalRunItem,
  EvalRunStatus,
  EvalRunSummary,
  EvalRunTrigger,
  EvalSchedule,
  TraceFailureKind,
  Workspace,
} from '../types';
import { useInvalidate } from '../lib/events';
import { cx } from '../lib/cx';
import {
  Badge,
  Button,
  ConfirmDialog,
  Drawer,
  EmptyState,
  ErrorBanner,
  Field,
  IconButton,
  InlineError,
  Input,
  Modal,
  Select,
  Switch,
  Textarea,
  type BadgeVariant,
} from '../components/ui';
import { useToast } from '../components/ToastProvider';
import { EvalAlertsPanel } from '../components/evals/EvalAlertsPanel';
import { EvalSchedulesPanel } from '../components/evals/EvalSchedulesPanel';
import { formatDateTime, formatDuration, relativeTime, truncate } from '../lib/format';
import { navigate } from '../router';
import '../styles/evals.css';

const WS_STORAGE_KEY = 'starup.evals.workspaceId';
const RUN_LIMIT = 20;
const POLL_IDLE_MS = 2000;
const POLL_RUNNING_MS = 900;
const ALERT_LIMIT = 50;
const MIN_TIMEOUT_MS = 5000;
const MAX_TIMEOUT_MS = 600000;
const DEFAULT_TIMEOUT_MS = 120000;

// ---------- 中文映射（集中定义，避免把内部枚举裸露给用户） ----------

const FAILURE_LABEL: Record<TraceFailureKind, string> = {
  budget_exceeded: '超出运行预算',
  loop_detected: '重复调用熔断',
  rate_limited: '供应商限流',
  quota_exhausted: '额度或计费受限',
  approval_denied: '审批未通过',
  hook_blocked: 'Hooks 阻止',
  receipt_failed: '交付回执失败',
  tests_failed: '测试未通过',
  review_failed: '验证未通过',
  model_error: '模型调用失败',
  tool_error: '工具执行失败',
  interrupted: '运行被中断',
  unknown: '未知失败',
};

const VERDICT_META: Record<EvalGateVerdict, { label: string; short: string; tone: BadgeVariant; fallbackReason: string }> = {
  pass: {
    label: '通过 · 无回归',
    short: '通过',
    tone: 'success',
    fallbackReason: '相对基线没有发现回退。',
  },
  blocked: {
    label: '已阻断 · 检测到回退',
    short: '已阻断',
    tone: 'danger',
    fallbackReason: '存在由通过变为未通过的用例，先修复回退再继续升级。',
  },
  inconclusive: {
    label: '待基线 / 结论不足',
    short: '结论不足',
    tone: 'warn',
    fallbackReason: '尚无有效基线或运行未完成，不能宣称通过。',
  },
};

const ITEM_STATUS_META: Record<EvalItemStatus, { label: string; tone: BadgeVariant }> = {
  passed: { label: '通过', tone: 'success' },
  failed: { label: '失败', tone: 'danger' },
  error: { label: '错误', tone: 'danger' },
  skipped: { label: '跳过', tone: 'neutral' },
};

const DELTA_META: Record<EvalItemDelta, { label: string; tone: BadgeVariant; hint: string }> = {
  regression: { label: '回退', tone: 'danger', hint: '基线通过，本次未通过' },
  fixed: { label: '修复', tone: 'success', hint: '基线未通过，本次通过' },
  same: { label: '持平', tone: 'neutral', hint: '与基线同属通过或同属未通过' },
  new: { label: '新增', tone: 'accent', hint: '基线中没有这个用例' },
  unknown: { label: '无基线', tone: 'outline', hint: '尚无基线可比较' },
};

const RUN_STATUS_LABEL: Record<EvalRunStatus, string> = {
  running: '运行中',
  completed: '已完成',
  failed: '运行失败',
};

const BASELINE_SOURCE_LABEL: Record<EvalBaselineSource, string> = {
  pinned: '固定基线',
  previous: '上次完成',
  none: '尚无基线',
};

const TRIGGER_LABEL: Record<EvalRunTrigger, string> = {
  manual: '手动运行',
  gate: '回归门',
};

// ---------- 格式化辅助 ----------

function errorText(e: unknown, fallback = '请求失败'): string {
  if (e instanceof Error && e.message) return e.message;
  if (typeof e === 'string' && e) return e;
  return fallback;
}

function failureLabel(kind: string | null | undefined, fallback?: string): string {
  if (!kind) return fallback || '未知失败';
  return FAILURE_LABEL[kind as TraceFailureKind] ?? fallback ?? '未知失败';
}

function shortId(id: string | null | undefined, len = 8): string {
  if (!id) return '—';
  // 运行 ID 形如 `evalrun-<uuid>`：展示时省去公共前缀，截短后仍能区分不同运行。
  const core = id.startsWith('evalrun-') ? id.slice('evalrun-'.length) : id;
  return core.length > len ? `${core.slice(0, len)}…` : core;
}

function fmtPercent(rate: number | null | undefined): string {
  if (rate == null || !Number.isFinite(rate)) return '—';
  const pct = rate * 100;
  return `${Number.isInteger(pct) ? pct.toFixed(0) : pct.toFixed(1)}%`;
}

function formatShortDateTime(ts: number | null | undefined): string {
  if (ts == null || !Number.isFinite(ts)) return '—';
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/** 把用例超时格式化成易读文本（精确毫秒数在 title 里给出）。 */
function fmtTimeout(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '—';
  if (ms < 60_000) return `${Number((ms / 1000).toFixed(ms % 1000 === 0 ? 0 : 1))} 秒`;
  const m = Math.floor(ms / 60_000);
  const s = Math.round((ms % 60_000) / 1000);
  return s > 0 ? `${m} 分 ${s} 秒` : `${m} 分钟`;
}

function verdictMeta(verdict: EvalGateVerdict): { label: string; short: string; tone: BadgeVariant; fallbackReason: string } {
  return VERDICT_META[verdict] ?? VERDICT_META.inconclusive;
}

function itemStatusMeta(status: EvalItemStatus | null | undefined): { label: string; tone: BadgeVariant } | null {
  if (!status) return null;
  return ITEM_STATUS_META[status] ?? { label: status, tone: 'neutral' };
}

function deltaMeta(delta: EvalItemDelta): { label: string; tone: BadgeVariant; hint: string } {
  return DELTA_META[delta] ?? DELTA_META.unknown;
}

function baselineTone(source: EvalBaselineSource): BadgeVariant {
  if (source === 'pinned') return 'accent';
  if (source === 'previous') return 'neutral';
  return 'outline';
}

function safeFileId(id: string): string {
  return id.replace(/[^A-Za-z0-9._-]+/g, '-').slice(0, 80) || 'run';
}

/** 生成可安全跨平台落盘的文件名片段：去掉路径/保留字符，空白转 `-`，压缩连续 `-` 并截断。 */
function safeFilePart(raw: string): string {
  return raw
    .replace(/[\\/:*?"<>|]+/g, '')
    .replace(/\s+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80)
    .replace(/^-+|-+$/g, '');
}

/** CI 门禁包下载文件名：优先安全化工作区名，为空时退回 workspaceId；页面提示与真实下载共用同一规则。 */
function gateBundleFilename(workspaceName: string | null | undefined, workspaceId: string): string {
  const base = safeFilePart(workspaceName || '') || safeFilePart(workspaceId || '') || 'workspace';
  return `starup-eval-gate-${base}.json`;
}

function gateBundleCommand(filename: string): string {
  return `starup eval --bundle ${filename} --out eval-report.json --junit junit.xml`;
}

/** 将对象以 2 空格缩进 JSON 触发浏览器下载；与页面原有「导出 JSON」保持同一实现模式。 */
function downloadJsonFile(name: string, data: unknown): void {
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.style.display = 'none';
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// ---------- 用例表单种子 ----------

interface CaseFormSeed {
  key: number;
  mode: 'create' | 'edit';
  caseId?: string;
  title: string;
  description: string;
  command: string;
  cwd: string;
  timeoutMs: string;
  source?: EvalCaseSource;
  taskId?: string | null;
  failureKind?: TraceFailureKind | null;
  originNote?: string;
}

type LoadMode = 'initial' | 'busy' | 'manual' | 'silent';

// ============================================================================
// 子组件
// ============================================================================

function EvalsSkeleton() {
  return (
    <div className="evals-skeleton" role="status" aria-busy="true" aria-label="正在加载评测数据">
      <div className="evals-skeleton-gate">
        <span className="skeleton skeleton-line" style={{ width: 128, height: 10 }} />
        <span className="skeleton skeleton-line" style={{ width: '42%', height: 26, marginTop: 14 }} />
        <span className="skeleton skeleton-line" style={{ width: '66%' }} />
        <div className="evals-skeleton-stats">
          {[0, 1, 2, 3, 4, 5].map((i) => (
            <span key={i} className="skeleton evals-skeleton-stat" />
          ))}
        </div>
      </div>
      <div className="evals-skeleton-kpis">
        {[0, 1, 2, 3].map((i) => (
          <div key={i} className="evals-skeleton-card">
            <span className="skeleton skeleton-line" style={{ width: '46%', height: 10 }} />
            <span className="skeleton skeleton-line" style={{ width: '36%', height: 24 }} />
            <span className="skeleton skeleton-line" style={{ width: '78%' }} />
          </div>
        ))}
      </div>
      <div className="evals-skeleton-panel">
        <span className="skeleton skeleton-line" style={{ width: '30%', height: 12 }} />
        <span className="skeleton skeleton-line" style={{ width: '92%' }} />
        <span className="skeleton skeleton-line" style={{ width: '74%' }} />
        <span className="skeleton skeleton-line" style={{ width: '58%' }} />
      </div>
      <span className="evals-skeleton-caption">
        <Loader2 size={13} className="spin" aria-hidden="true" /> 正在加载评测数据…
      </span>
    </div>
  );
}

interface GatePanelProps {
  overview: EvalOverview;
  runPending: EvalRunTrigger | null;
  baselinePending: string | null;
  onStart: (trigger: EvalRunTrigger) => void;
  onClearBaseline: () => void;
  onExport: (run: EvalRun) => void;
  onOpenDetail: (runId: string) => void;
  onAddCase: () => void;
}

function GatePanel({
  overview,
  runPending,
  baselinePending,
  onStart,
  onClearBaseline,
  onExport,
  onOpenDetail,
  onAddCase,
}: GatePanelProps) {
  const latest = overview.latestRun;
  const latestRunning = latest?.status === 'running';
  const running = latestRunning || runPending !== null;
  const runningTrigger: EvalRunTrigger = runPending ?? latest?.trigger ?? 'manual';
  // 口径区分：`effectiveBaselineRunId` 是「下一次运行」会采用的基线（固定基线，否则最近一次已完成运行）；
  // 而 latestRun 的 verdict 是拿 `latestRun.baselineRunId / baselineSource` 比出来的。最新运行完成后两者通常不同
  // （下一次自动对比的正是刚刚完成的这次运行），所以主位展示本次运行实际使用的基线，再说明下一次的基线。
  const usedSource: EvalBaselineSource = latest ? latest.baselineSource : overview.baselineSource;
  const usedBaselineId: string | null = latest ? latest.baselineRunId : overview.effectiveBaselineRunId;
  const usedBaselineRun = usedBaselineId ? overview.runs.find((run) => run.id === usedBaselineId) ?? null : null;
  const usedTime = usedBaselineRun?.startedAt ?? (latest && latest.id === usedBaselineId ? latest.startedAt : null);
  const nextDiffers = !!latest && (overview.effectiveBaselineRunId !== usedBaselineId || overview.baselineSource !== usedSource);
  const inFlightBaselineId = latestRunning && latest ? latest.baselineRunId : overview.effectiveBaselineRunId;
  const pinnedTime = overview.baselineSource === 'pinned' ? overview.pinnedBaselineSetAt ?? null : null;

  let gateClass = 'is-empty';
  let icon = <CircleHelp size={26} aria-hidden="true" />;
  let title = '尚未运行';
  let reason = '还没有评测运行。添加并启用回归用例后，点击「运行回归门」；首次运行会记录结果，成为后续对比的基线。';

  if (running) {
    gateClass = 'is-running';
    icon = <Loader2 size={26} className="spin" aria-hidden="true" />;
    title = latestRunning ? (runningTrigger === 'gate' ? '正在执行回归门…' : '正在执行评测…') : runningTrigger === 'gate' ? '正在启动回归门…' : '正在启动评测…';
    reason = '正在逐条执行已启用的回归用例并对比基线，完成后本面板会自动刷新。';
  } else if (latest) {
    const meta = verdictMeta(latest.verdict);
    gateClass = `is-${latest.verdict}${latest.status === 'failed' ? ' is-failed' : ''}`;
    title = meta.label;
    reason = (latest.verdictReason || '').trim() || meta.fallbackReason;
    if (latest.verdict === 'pass') icon = <ShieldCheck size={26} aria-hidden="true" />;
    else if (latest.verdict === 'blocked') icon = <XCircle size={26} aria-hidden="true" />;
    else icon = <CircleHelp size={26} aria-hidden="true" />;
  }

  const elapsedSec = latestRunning && latest ? Math.max(0, Math.round((Date.now() - latest.startedAt) / 1000)) : null;
  const progressText = runPending
    ? `正在启动${runningTrigger === 'gate' ? '回归门' : '评测'} · 共 ${overview.totals.enabled} 条已启用用例`
    : `正在逐条执行 ${overview.totals.enabled} 条已启用用例${elapsedSec != null ? ` · 已用时 ${elapsedSec} 秒` : ''}${
        inFlightBaselineId
          ? ` · 对比基线 ${shortId(inFlightBaselineId, 8)}`
          : ' · 尚无基线，本次只记录结果'
      }`;

  let baselineNote: string;
  if (usedSource === 'pinned') {
    baselineNote = `已固定为基线${pinnedTime ? `（固定于 ${formatDateTime(pinnedTime)}）` : ''}；每次运行都与它对比，直到取消固定。`;
  } else if (usedSource === 'previous') {
    baselineNote = latest
      ? running
        ? '本次运行与上一次完成的运行自动对比。'
        : '本次运行与上一次完成的运行自动对比；未固定基线，可在下方运行历史中固定某次运行。'
      : '未固定基线：自动对比最近一次完成的运行。可在下方运行历史中固定某次运行。';
  } else {
    baselineNote = latest
      ? running
        ? '尚无基线：本次运行只记录结果，完成后会成为后续运行的对比基线。'
        : '尚无基线：本次运行只记录结果，不判定回退；完成第一次运行后，它会自动成为下一次运行的对比基线。'
      : '完成第一次运行后，它会自动成为下一次运行的对比基线。';
  }

  return (
    <section className={cx('evals-panel evals-gate', gateClass)} aria-label="升级回归门">
      <div className="evals-gate-main">
        <div className="evals-gate-top">
          <span className="evals-gate-kicker">
            <ShieldCheck size={12} aria-hidden="true" /> 升级回归门 · GATE
          </span>
          {latest && (
            <div className="evals-gate-when">
              <Badge variant={latest.trigger === 'gate' ? 'accent' : 'neutral'}>{TRIGGER_LABEL[latest.trigger]}</Badge>
              {!running && latest.status === 'failed' && (
                <Badge variant="danger" dot>
                  {RUN_STATUS_LABEL.failed}
                </Badge>
              )}
              <span title={formatDateTime(latest.startedAt)}>
                {running ? '开始于 ' : ''}
                {formatShortDateTime(latest.startedAt)}
                <span className="evals-gate-rel"> · {relativeTime(latest.startedAt)}</span>
              </span>
              {!running && latest.durationMs != null && (
                <span>
                  耗时 <b className="mono">{formatDuration(latest.durationMs)}</b>
                </span>
              )}
            </div>
          )}
        </div>

        <div className="evals-gate-verdict-row">
          <span className="evals-gate-icon" aria-hidden="true">
            {icon}
          </span>
          <div className="evals-gate-verdict-text">
            <h2 className="evals-gate-verdict">{title}</h2>
            <p className="evals-gate-reason">{reason}</p>
          </div>
        </div>

        {latest && !running && (
          <dl className="evals-gate-stats">
            <div>
              <dt>通过 / 总数</dt>
              <dd>
                <b>{latest.passed}</b>
                <span> / {latest.total}</span>
              </dd>
            </div>
            <div>
              <dt>通过率</dt>
              <dd>
                <b>{fmtPercent(latest.passRate)}</b>
              </dd>
            </div>
            <div className={cx(latest.failed + latest.error > 0 && 'is-danger')} title={`失败 ${latest.failed} 条 · 执行错误 ${latest.error} 条`}>
              <dt>未通过</dt>
              <dd>
                <b>{latest.failed + latest.error}</b>
              </dd>
            </div>
            <div className={cx(latest.regressions > 0 && 'is-danger')} title="基线通过、本次未通过的用例数">
              <dt>回退</dt>
              <dd>
                <b>{latest.regressions}</b>
              </dd>
            </div>
            <div className={cx(latest.fixed > 0 && 'is-success')} title="基线未通过、本次通过的用例数">
              <dt>修复</dt>
              <dd>
                <b>{latest.fixed}</b>
              </dd>
            </div>
            <div title="与基线同属通过或同属未通过">
              <dt>持平</dt>
              <dd>
                <b>{latest.same}</b>
              </dd>
            </div>
            <div title="基线中没有、本次新增执行的用例数">
              <dt>新增</dt>
              <dd>
                <b>{latest.newCases}</b>
              </dd>
            </div>
            {latest.skipped > 0 && (
              <div title="因停用或运行中止而未执行的用例数">
                <dt>跳过</dt>
                <dd>
                  <b>{latest.skipped}</b>
                </dd>
              </div>
            )}
          </dl>
        )}

        {running && (
          <div className="evals-gate-progress" role="status" aria-live="polite">
            <span className="evals-progress-track" aria-hidden="true">
              <span className="evals-progress-bar" />
            </span>
            <span className="evals-progress-text">{progressText}</span>
          </div>
        )}

        {!running && !latest && (
          <div className="evals-gate-cta">
            {overview.totals.enabled > 0 ? (
              <Button variant="primary" icon={<ShieldCheck size={14} />} onClick={() => onStart('gate')}>
                运行回归门
              </Button>
            ) : (
              <Button variant="primary" icon={<Plus size={13} />} onClick={onAddCase}>
                新增用例
              </Button>
            )}
            <span className="evals-gate-cta-note">
              {overview.totals.enabled > 0
                ? `将运行 ${overview.totals.enabled} 条已启用用例；首次运行只记录结果，不判定回退。`
                : '还没有启用的回归用例。先新增一条，再运行回归门。'}
            </span>
          </div>
        )}
      </div>

      <aside className="evals-gate-side" aria-label="对比基线与固定基线设置">
        <div className="evals-side-block">
          <div className="evals-side-title">
            <Pin size={12} aria-hidden="true" /> {latest ? '本次对比基线' : '对比基线'}
            <Badge variant={baselineTone(usedSource)}>{BASELINE_SOURCE_LABEL[usedSource]}</Badge>
          </div>
          {usedBaselineId ? (
            <p className="evals-baseline-main">
              <code className="evals-baseline-id" title={usedBaselineId}>
                {shortId(usedBaselineId, 10)}
              </code>
              <span>{usedTime != null ? formatShortDateTime(usedTime) : '运行时间未知'}</span>
            </p>
          ) : (
            <p className="evals-baseline-main is-muted">
              {latest ? '本次运行没有可对比的基线，只记录结果。' : '尚无基线：下一次完成的运行会成为对比基线。'}
            </p>
          )}
          <p className="evals-baseline-note">{baselineNote}</p>
          {nextDiffers && overview.baselineSource === 'previous' && overview.effectiveBaselineRunId && (
            <p className="evals-baseline-next">
              下一次运行将自动对比本次结果（<code title={overview.effectiveBaselineRunId}>{shortId(overview.effectiveBaselineRunId, 10)}</code>）。
            </p>
          )}
          {overview.baselineSource === 'pinned' && (
            <Button
              size="sm"
              variant="ghost"
              icon={<PinOff size={12} />}
              loading={baselinePending === 'clear'}
              disabled={baselinePending !== null && baselinePending !== 'clear'}
              onClick={onClearBaseline}
            >
              取消固定
            </Button>
          )}
        </div>
        {latest && (
          <div className="evals-gate-side-actions">
            <Button
              size="sm"
              variant="secondary"
              icon={<Eye size={12} />}
              title={running ? '实时查看本次运行的逐条进度' : '查看本次运行的逐条明细'}
              onClick={() => onOpenDetail(latest.id)}
            >
              查看明细
            </Button>
            {!running && (
              <Button size="sm" variant="ghost" icon={<Download size={12} />} onClick={() => onExport(latest)}>
                导出 JSON
              </Button>
            )}
          </div>
        )}
      </aside>
    </section>
  );
}

interface CiGateCardProps {
  command: string;
  exported: { filename: string; cases: number } | null;
  copied: boolean;
  commandRef: RefObject<HTMLElement | null>;
  onCopy: () => void;
}

/**
 * 可移植 CI 门禁包的复跑提示：门禁包固定基线结果，可在任意干净检出中执行。
 * 命令与真实导出的文件名保持一致；复制失败时降级为选中文本。
 */
function CiGateCard({ command, exported, copied, commandRef, onCopy }: CiGateCardProps) {
  return (
    <section className="evals-panel evals-ci" aria-label="在 CI 中复跑">
      <div className="evals-ci-head">
        <span className="evals-ci-icon" aria-hidden="true">
          <Terminal size={14} />
        </span>
        <h2 className="evals-ci-title">在 CI 中复跑</h2>
        <span className="evals-ci-kicker">PORTABLE GATE</span>
        {exported && (
          <span className="evals-ci-exported" role="status">
            <CheckCircle2 size={12} aria-hidden="true" /> 已导出 CI 门禁包 <code>{exported.filename}</code>
            <span className="evals-ci-exported-meta">· {exported.cases} 条用例</span>
          </span>
        )}
      </div>
      <p className="evals-ci-desc">
        门禁包固定了基线结果；在任意干净检出中执行：退出码 <code>0</code> 通过 · <code>1</code> 有回归或完整性失败 ·{' '}
        <code>2</code> 无法判定。
      </p>
      <div className="evals-ci-cmd-row">
        <code className="evals-ci-cmd" ref={commandRef} data-eval-gate-command>
          {command}
        </code>
        <Button
          size="sm"
          variant="secondary"
          icon={copied ? <Check size={12} /> : <Copy size={12} />}
          title="复制在 CI 中复跑的完整命令"
          onClick={onCopy}
        >
          {copied ? '已复制' : '复制命令'}
        </Button>
      </div>
    </section>
  );
}

function CandidateCard({ candidate, onPick }: { candidate: EvalCandidate; onPick: (candidate: EvalCandidate, command: EvalCandidateCommand) => void }) {
  const title = candidate.taskTitle || '未命名任务';
  const label = candidate.failureLabel || failureLabel(candidate.failureKind);
  return (
    <article className="evals-candidate">
      <header className="evals-candidate-head">
        <h3 className="evals-candidate-title" title={title}>
          {title}
        </h3>
        <span className="evals-candidate-time" title={formatDateTime(candidate.at)}>
          {relativeTime(candidate.at)}
        </span>
      </header>
      <div className="evals-candidate-tags">
        <Badge variant="danger" dot>
          {label}
        </Badge>
        <span className="evals-candidate-task mono" title={`任务 ID：${candidate.taskId}`}>
          任务 {shortId(candidate.taskId)}
        </span>
      </div>
      {candidate.failureSummary && (
        <p className="evals-candidate-summary" title={candidate.failureSummary}>
          {truncate(candidate.failureSummary, 150)}
        </p>
      )}
      <ul className="evals-candidate-cmds">
        {candidate.commands.map((cmd, index) => (
          <li key={`${cmd.at}-${index}`} className="evals-candidate-cmd">
            <div className="evals-cmd-main">
              <div className="evals-cmd-tags">
                <Badge variant={cmd.kind === 'test' ? 'accent' : 'neutral'}>{cmd.kind === 'test' ? '测试' : '命令'}</Badge>
                {cmd.status === 'failed' && <Badge variant="danger">当时失败</Badge>}
                {cmd.title && (
                  <span className="evals-cmd-title" title={cmd.title}>
                    {truncate(cmd.title, 40)}
                  </span>
                )}
              </div>
              <code className="evals-cmd-code">{cmd.command}</code>
            </div>
            <Button
              size="sm"
              variant="secondary"
              icon={<Plus size={12} />}
              ariaLabel={`把「${title}」的候选命令沉淀为回归用例`}
              onClick={() => onPick(candidate, cmd)}
            >
              沉淀为用例
            </Button>
          </li>
        ))}
      </ul>
    </article>
  );
}

interface CaseCardProps {
  item: EvalCase;
  toggling: boolean;
  onToggle: (item: EvalCase, enabled: boolean) => void;
  onEdit: (item: EvalCase) => void;
  onDelete: (item: EvalCase) => void;
}

function CaseCard({ item, toggling, onToggle, onEdit, onDelete }: CaseCardProps) {
  const statusMeta = itemStatusMeta(item.lastStatus);
  return (
    <article className={cx('evals-case', !item.enabled && 'is-disabled')}>
      <header className="evals-case-head">
        <div className="evals-case-heading">
          <h3 className="evals-case-title" title={item.title}>
            {item.title}
          </h3>
          <div className="evals-case-badges">
            <Badge variant={item.source === 'trace' ? 'accent' : 'neutral'}>{item.source === 'trace' ? '来自 Trace' : '手动'}</Badge>
            {item.failureKind && <Badge variant="outline">{failureLabel(item.failureKind)}</Badge>}
            {statusMeta ? (
              <Badge variant={statusMeta.tone} dot>
                {statusMeta.label}
              </Badge>
            ) : (
              <Badge variant="outline">未运行</Badge>
            )}
            {!item.enabled && <Badge variant="outline">已停用</Badge>}
          </div>
        </div>
        <div className="evals-case-switch" title={item.enabled ? '点击停用：停用后不参与评测运行' : '点击启用：启用后参与评测运行'}>
          <span className={cx('evals-case-switch-text', item.enabled && 'is-on')}>{item.enabled ? '已启用' : '已停用'}</span>
          <Switch
            checked={item.enabled}
            onChange={(next) => onToggle(item, next)}
            loading={toggling}
            disabled={toggling}
            label={`${item.enabled ? '停用' : '启用'}回归用例「${item.title}」`}
          />
        </div>
      </header>
      {item.description && <p className="evals-case-desc">{item.description}</p>}
      <pre className="evals-code evals-case-command">
        <code>{item.command}</code>
      </pre>
      <div className="evals-case-meta">
        <span className="evals-meta" title="相对工作区根目录的执行目录">
          <FolderGit2 size={12} aria-hidden="true" /> <code>{item.cwd || '.'}</code>
        </span>
        <span className="evals-meta" title={`超时 ${item.timeoutMs} 毫秒`}>
          <Timer size={12} aria-hidden="true" /> 超时 {fmtTimeout(item.timeoutMs)}
        </span>
        <span
          className="evals-meta"
          title={
            item.lastRunAt
              ? `最近运行于 ${formatDateTime(item.lastRunAt)}${item.lastRunId ? `（运行 ${item.lastRunId}）` : ''}`
              : '尚未在任何已完成的运行中获得结果'
          }
        >
          <History size={12} aria-hidden="true" /> {item.lastRunAt ? `最近运行 ${relativeTime(item.lastRunAt)}` : '尚未运行'}
        </span>
      </div>
      <footer className="evals-case-actions">
        <Button size="sm" variant="ghost" icon={<Pencil size={12} />} ariaLabel={`编辑回归用例「${item.title}」`} onClick={() => onEdit(item)}>
          编辑
        </Button>
        <Button size="sm" variant="danger-ghost" icon={<Trash2 size={12} />} ariaLabel={`删除回归用例「${item.title}」`} onClick={() => onDelete(item)}>
          删除
        </Button>
      </footer>
    </article>
  );
}

interface RunRowProps {
  run: EvalRunSummary;
  pinned: boolean;
  effective: boolean;
  baselineBusy: boolean;
  pinning: boolean;
  clearing: boolean;
  onOpen: (runId: string) => void;
  onPin: (runId: string) => void;
  onUnpin: () => void;
}

function RunRow({ run, pinned, effective, baselineBusy, pinning, clearing, onOpen, onPin, onUnpin }: RunRowProps) {
  const verdict = verdictMeta(run.verdict);
  const running = run.status === 'running';
  return (
    <article className={cx('evals-run', running && 'is-running', pinned && 'is-pinned')}>
      <div className="evals-run-main">
        <div className="evals-run-top">
          <span className="evals-run-time" title={formatDateTime(run.startedAt)}>
            {formatShortDateTime(run.startedAt)}
            <span className="evals-run-rel">{relativeTime(run.startedAt)}</span>
          </span>
          <Badge variant={run.trigger === 'gate' ? 'accent' : 'neutral'}>{TRIGGER_LABEL[run.trigger]}</Badge>
          {running ? (
            <Badge variant="warn" dot>
              运行中
            </Badge>
          ) : (
            <Badge variant={verdict.tone} dot>
              {verdict.label}
            </Badge>
          )}
          {run.status === 'failed' && <Badge variant="danger">运行失败</Badge>}
          {pinned && (
            <Badge variant="accent" icon={<Pin size={11} aria-hidden="true" />}>
              固定基线
            </Badge>
          )}
          {effective && !pinned && (
            <Badge variant="outline" icon={<Pin size={11} aria-hidden="true" />}>
              下次对比基线
            </Badge>
          )}
        </div>
        {running ? (
          <p className="evals-run-running">
            <Loader2 size={12} className="spin" aria-hidden="true" /> 正在执行用例{run.total > 0 ? `（${run.total} 条）` : ''}，完成后自动刷新。
          </p>
        ) : (
          <div className="evals-run-stats">
            <span>
              通过 <b>{run.passed}</b>/{run.total}
            </span>
            <span className={cx(run.failed > 0 && 'is-danger')}>
              失败 <b>{run.failed}</b>
            </span>
            <span className={cx(run.error > 0 && 'is-danger')}>
              错误 <b>{run.error}</b>
            </span>
            <span>
              通过率 <b>{fmtPercent(run.passRate)}</b>
            </span>
            <span className={cx(run.regressions > 0 && 'is-danger')}>
              回退 <b>{run.regressions}</b>
            </span>
            <span className={cx(run.fixed > 0 && 'is-success')}>
              修复 <b>{run.fixed}</b>
            </span>
            <span>
              耗时 <b>{run.durationMs != null ? formatDuration(run.durationMs) : '—'}</b>
            </span>
            <span title={run.baselineRunId ? `本次运行的对比基线 ID：${run.baselineRunId}` : '本次运行时还没有可对比的基线'}>
              基线{' '}
              <b>
                {run.baselineSource === 'none'
                  ? '无'
                  : `${BASELINE_SOURCE_LABEL[run.baselineSource]}${run.baselineRunId ? ` ${shortId(run.baselineRunId, 6)}` : ''}`}
              </b>
            </span>
          </div>
        )}
      </div>
      <div className="evals-run-actions">
        <Button
          size="sm"
          variant="secondary"
          icon={<Eye size={12} />}
          ariaLabel={`查看运行 ${shortId(run.id, 12)} 的明细`}
          onClick={() => onOpen(run.id)}
        >
          查看明细
        </Button>
        {run.status === 'completed' && !pinned && (
          <Button
            size="sm"
            variant="ghost"
            icon={<Pin size={12} />}
            loading={pinning}
            disabled={baselineBusy && !pinning}
            ariaLabel={`把运行 ${shortId(run.id, 12)} 设为固定基线`}
            onClick={() => onPin(run.id)}
          >
            设为固定基线
          </Button>
        )}
        {pinned && (
          <Button
            size="sm"
            variant="ghost"
            icon={<PinOff size={12} />}
            loading={clearing}
            disabled={baselineBusy && !clearing}
            ariaLabel="取消固定基线"
            onClick={onUnpin}
          >
            取消固定
          </Button>
        )}
      </div>
    </article>
  );
}

function EvalItemCard({ item, pending = false }: { item: EvalRunItem; pending?: boolean }) {
  // 运行中的占位项：后端已为本次运行的全部用例建行，尚未轮到的仍是 skipped 且无任何执行事实。
  const isPending = pending && item.status === 'skipped' && item.exitCode == null && item.durationMs == null;
  const statusMeta = isPending
    ? { label: '等待中', tone: 'neutral' as BadgeVariant }
    : itemStatusMeta(item.status) ?? { label: item.status, tone: 'neutral' as BadgeVariant };
  const delta = deltaMeta(item.delta);
  const baseMeta = itemStatusMeta(item.baselineStatus);
  return (
    <article className={cx('evals-item', `is-${item.status}`, isPending && 'is-pending')}>
      <header className="evals-item-head">
        <div className="evals-item-heading">
          <span className="evals-item-index mono" aria-hidden="true">
            {String(item.position + 1).padStart(2, '0')}
          </span>
          <h4 className="evals-item-title" title={item.title}>
            {item.title || '未命名用例'}
          </h4>
        </div>
        <div className="evals-item-badges">
          <Badge variant={delta.tone} title={delta.hint}>
            {delta.label}
          </Badge>
          <Badge variant={statusMeta.tone} dot>
            {statusMeta.label}
          </Badge>
        </div>
      </header>
      <pre className="evals-code evals-item-command">
        <code>{item.command}</code>
      </pre>
      <div className="evals-item-meta">
        <span className="evals-meta" title="相对工作区根目录的执行目录">
          <FolderGit2 size={12} aria-hidden="true" /> <code>{item.cwd || '.'}</code>
        </span>
        <span className="evals-meta">
          退出码 <b className="mono">{item.exitCode == null ? '—' : item.exitCode}</b>
        </span>
        <span className="evals-meta">
          耗时 <b className="mono">{item.durationMs != null ? formatDuration(item.durationMs) : '—'}</b>
        </span>
        <span className="evals-meta" title={delta.hint}>
          基线 {baseMeta ? baseMeta.label : '无'} → 本次 {statusMeta.label}
        </span>
      </div>
      {item.error && (
        <p className="evals-item-error" role="note">
          <AlertTriangle size={13} aria-hidden="true" />
          <span>{item.error}</span>
        </p>
      )}
      {isPending ? (
        <p className="evals-output-pending">
          <Loader2 size={13} className="spin" aria-hidden="true" /> 尚未执行，完成后这里会显示退出码、耗时与输出摘录。
        </p>
      ) : (
        <div className="evals-output">
          <div className="evals-output-head">
            <span className="evals-output-label">执行输出摘录</span>
            <span className="evals-output-note">最多保留 4000 字符</span>
          </div>
          {item.outputExcerpt && item.outputExcerpt.trim() ? (
            <pre className="evals-output-pre">{item.outputExcerpt}</pre>
          ) : (
            <p className="evals-output-empty">（无输出）</p>
          )}
        </div>
      )}
    </article>
  );
}

interface RunDrawerProps {
  runId: string | null;
  run: EvalRun | null;
  loading: boolean;
  error: string | null;
  onClose: () => void;
  onRetry: (runId: string) => void;
  onExport: (run: EvalRun) => void;
}

function RunDrawer({ runId, run, loading, error, onClose, onRetry, onExport }: RunDrawerProps) {
  const open = runId !== null;
  const verdict = run ? verdictMeta(run.verdict) : null;
  const items = run ? [...run.items].sort((a, b) => a.position - b.position) : [];
  const subtitle = run
    ? `${TRIGGER_LABEL[run.trigger]} · ${formatDateTime(run.startedAt)} · 运行 ${shortId(run.id, 12)}`
    : loading
      ? '正在加载运行明细…'
      : '运行明细';

  return (
    <Drawer
      open={open}
      onClose={onClose}
      width={720}
      title="评测运行明细"
      subtitle={subtitle}
      ariaLabel="评测运行明细"
      footer={
        <>
          <span className="drawer-foot-note">导出内容为该次运行的原始 JSON（含逐条用例明细与输出摘录）。</span>
          <Button variant="secondary" onClick={onClose}>
            关闭
          </Button>
          <Button variant="primary" icon={<Download size={13} />} disabled={!run} onClick={() => run && onExport(run)}>
            导出 JSON
          </Button>
        </>
      }
    >
      {error ? (
        <ErrorBanner message={`运行明细加载失败：${error}`} onRetry={() => runId && onRetry(runId)} />
      ) : !run ? (
        <div className="evals-detail-skeleton" role="status" aria-label="正在加载运行明细">
          <span className="skeleton skeleton-line" style={{ width: '34%', height: 14 }} />
          <span className="skeleton skeleton-line" style={{ width: '82%' }} />
          <span className="skeleton skeleton-line" style={{ width: '68%' }} />
          <div className="evals-skeleton-stats">
            {[0, 1, 2, 3].map((i) => (
              <span key={i} className="skeleton evals-skeleton-stat" />
            ))}
          </div>
          <span className="skeleton skeleton-line" style={{ width: '100%', height: 96, borderRadius: 10 }} />
          <span className="evals-skeleton-caption">
            <Loader2 size={13} className="spin" aria-hidden="true" /> 正在加载运行明细…
          </span>
        </div>
      ) : (
        <div className="evals-detail">
          <section className={cx('evals-detail-summary', `is-${run.verdict}`, run.status === 'failed' && 'is-failed')} aria-label="本次运行结论">
            <div className="evals-detail-verdict">
              {verdict && run.status !== 'running' && (
                <Badge variant={verdict.tone} dot>
                  {verdict.label}
                </Badge>
              )}
              {run.status === 'running' && (
                <Badge variant="warn" dot>
                  运行中
                </Badge>
              )}
              {run.status === 'failed' && (
                <Badge variant="danger" dot>
                  运行失败
                </Badge>
              )}
              <span className="evals-detail-trigger">
                {TRIGGER_LABEL[run.trigger]} · 基线{' '}
                {run.baselineSource === 'none'
                  ? '无'
                  : `${BASELINE_SOURCE_LABEL[run.baselineSource]}${run.baselineRunId ? ` ${shortId(run.baselineRunId, 8)}` : ''}`}
              </span>
            </div>
            <p className="evals-detail-reason">{(run.verdictReason || '').trim() || (verdict?.fallbackReason ?? '')}</p>
            <dl className="evals-detail-stats">
              <div>
                <dt>通过 / 总数</dt>
                <dd>
                  <b>{run.passed}</b>
                  <span> / {run.total}</span>
                </dd>
              </div>
              <div>
                <dt>通过率</dt>
                <dd>
                  <b>{fmtPercent(run.passRate)}</b>
                </dd>
              </div>
              <div className={cx(run.failed > 0 && 'is-danger')}>
                <dt>失败</dt>
                <dd>
                  <b>{run.failed}</b>
                </dd>
              </div>
              <div className={cx(run.error > 0 && 'is-danger')}>
                <dt>错误</dt>
                <dd>
                  <b>{run.error}</b>
                </dd>
              </div>
              <div>
                <dt>跳过</dt>
                <dd>
                  <b>{run.skipped}</b>
                </dd>
              </div>
              <div className={cx(run.regressions > 0 && 'is-danger')}>
                <dt>回退</dt>
                <dd>
                  <b>{run.regressions}</b>
                </dd>
              </div>
              <div className={cx(run.fixed > 0 && 'is-success')}>
                <dt>修复</dt>
                <dd>
                  <b>{run.fixed}</b>
                </dd>
              </div>
              <div>
                <dt>持平</dt>
                <dd>
                  <b>{run.same}</b>
                </dd>
              </div>
              <div>
                <dt>新增</dt>
                <dd>
                  <b>{run.newCases}</b>
                </dd>
              </div>
              <div>
                <dt>耗时</dt>
                <dd>
                  <b>{run.durationMs != null ? formatDuration(run.durationMs) : '—'}</b>
                </dd>
              </div>
              <div>
                <dt>结束时间</dt>
                <dd>{run.endedAt != null ? formatShortDateTime(run.endedAt) : '—'}</dd>
              </div>
              <div>
                <dt>运行 ID</dt>
                <dd className="mono evals-detail-id" title={run.id}>
                  {shortId(run.id, 12)}
                </dd>
              </div>
            </dl>
          </section>

          <section className="evals-detail-items" aria-label="逐条用例明细">
            <header className="evals-detail-items-head">
              <h3 className="evals-detail-items-title">逐条明细</h3>
              <span className="evals-detail-items-count">
                {items.length} 条{loading ? ' · 刷新中' : ''}
              </span>
            </header>
            {items.length === 0 ? (
              <p className="evals-inline-empty">
                {run.status === 'running' ? (
                  <>
                    <Loader2 size={13} className="spin" aria-hidden="true" /> 运行尚未结束，完成后会自动显示每条用例的结果。
                  </>
                ) : (
                  <>
                    <CircleSlash size={14} aria-hidden="true" /> 本次运行没有包含任何用例（可能当时没有启用的回归用例）。
                  </>
                )}
              </p>
            ) : (
              <>
                {run.status === 'running' && (
                  <p className="evals-inline-empty evals-inline-running">
                    <Loader2 size={13} className="spin" aria-hidden="true" /> 运行尚未结束：已完成的结果实时显示，未执行的用例标为「等待中」。
                  </p>
                )}
                <div className="evals-items">
                  {items.map((item, index) => (
                    <EvalItemCard
                      key={`${item.caseId}-${item.position}-${index}`}
                      item={item}
                      pending={run.status === 'running'}
                    />
                  ))}
                </div>
              </>
            )}
          </section>
        </div>
      )}
    </Drawer>
  );
}

interface CaseFormModalProps {
  seed: CaseFormSeed;
  workspaceId: string;
  onClose: () => void;
  onSaved: (saved: EvalCase, mode: 'create' | 'edit') => void;
}

function CaseFormModal({ seed, workspaceId, onClose, onSaved }: CaseFormModalProps) {
  const isEdit = seed.mode === 'edit';
  const [title, setTitle] = useState(seed.title);
  const [description, setDescription] = useState(seed.description);
  const [command, setCommand] = useState(seed.command);
  const [cwd, setCwd] = useState(seed.cwd || '.');
  const [timeoutText, setTimeoutText] = useState(seed.timeoutMs || String(DEFAULT_TIMEOUT_MS));
  const [fieldErrors, setFieldErrors] = useState<{ title?: string; command?: string; timeout?: string }>({});
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const aliveRef = useRef(true);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  const close = useCallback(() => {
    if (!savingRef.current) onClose();
  }, [onClose]);

  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (savingRef.current) return;
    const nextErrors: { title?: string; command?: string; timeout?: string } = {};
    const titleValue = title.trim();
    const commandValue = command.trim();
    const cwdValue = cwd.trim() || '.';
    const timeoutValue = Number(timeoutText);
    if (!titleValue) nextErrors.title = '请填写用例标题';
    if (!commandValue) nextErrors.command = '请填写要执行的命令';
    if (
      !timeoutText.trim() ||
      !Number.isFinite(timeoutValue) ||
      !Number.isInteger(timeoutValue) ||
      timeoutValue < MIN_TIMEOUT_MS ||
      timeoutValue > MAX_TIMEOUT_MS
    ) {
      nextErrors.timeout = `超时需为 ${MIN_TIMEOUT_MS}–${MAX_TIMEOUT_MS} 之间的整数（毫秒），默认 ${DEFAULT_TIMEOUT_MS}`;
    }
    setFieldErrors(nextErrors);
    setSubmitError(null);
    if (nextErrors.title || nextErrors.command || nextErrors.timeout) return;

    savingRef.current = true;
    setSaving(true);
    try {
      let saved: EvalCase;
      if (isEdit && seed.caseId) {
        const res = await api.updateEvalCase(seed.caseId, {
          title: titleValue,
          description: description.trim(),
          command: commandValue,
          cwd: cwdValue,
          timeoutMs: timeoutValue,
        });
        saved = res.case;
      } else {
        const input: EvalCaseCreateInput = {
          workspaceId,
          title: titleValue,
          description: description.trim(),
          command: commandValue,
          cwd: cwdValue,
          timeoutMs: timeoutValue,
          source: seed.source ?? 'manual',
          taskId: seed.taskId ?? null,
          failureKind: seed.failureKind ?? null,
        };
        const res = await api.createEvalCase(input);
        saved = res.case;
      }
      if (!aliveRef.current) return;
      onSaved(saved, seed.mode);
    } catch (err) {
      if (aliveRef.current) setSubmitError(errorText(err, isEdit ? '保存用例失败' : '新增用例失败'));
    } finally {
      savingRef.current = false;
      if (aliveRef.current) setSaving(false);
    }
  };

  const modalTitle = isEdit ? '编辑回归用例' : seed.source === 'trace' ? '沉淀为回归用例' : '新增回归用例';
  const modalSubtitle = isEdit
    ? '修改后会用于之后的每一次评测运行；来源与关联任务保持不变。'
    : seed.source === 'trace'
      ? '确认命令、工作目录与超时后再保存；只有保存成功才会创建用例。'
      : '写一条可在工作区中复现的命令：退出码为 0 视为通过，非零视为未通过。';

  return (
    <Modal
      open
      onClose={close}
      title={modalTitle}
      subtitle={modalSubtitle}
      width={620}
      footer={
        <>
          <Button variant="secondary" onClick={close} disabled={saving}>
            取消
          </Button>
          <Button type="submit" form="eval-case-form" variant="primary" loading={saving} icon={<CheckCircle2 size={14} />}>
            {isEdit ? '保存修改' : '保存用例'}
          </Button>
        </>
      }
    >
      <form id="eval-case-form" className="form-stack evals-case-form" onSubmit={(e) => void submit(e)} noValidate>
        {(fieldErrors.title || fieldErrors.command || fieldErrors.timeout) && (
          <span className="sr-only" role="alert">
            {[fieldErrors.title, fieldErrors.command, fieldErrors.timeout].filter(Boolean).join('；')}
          </span>
        )}
        {submitError && <InlineError message={submitError} />}
        {!isEdit && seed.originNote && (
          <div className="evals-origin-note">
            <AlertTriangle size={13} aria-hidden="true" />
            <span>{seed.originNote}</span>
          </div>
        )}
        <Field label="标题" htmlFor="eval-case-title" required error={fieldErrors.title}>
          <Input
            id="eval-case-title"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder="例如：回归：修复登录校验后运行测试"
            invalid={Boolean(fieldErrors.title)}
            aria-invalid={Boolean(fieldErrors.title) || undefined}
            maxLength={200}
            autoComplete="off"
            data-autofocus
          />
        </Field>
        <Field label="说明" htmlFor="eval-case-desc" hint="可选：记录这条用例守护的行为或来源任务，方便之后理解它为什么存在。">
          <Textarea
            id="eval-case-desc"
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder="可选：这条用例保护什么行为？"
            rows={2}
          />
        </Field>
        <Field
          label="命令"
          htmlFor="eval-case-command"
          required
          error={fieldErrors.command}
          hint="在工作区根目录（或下方 cwd）下执行；退出码为 0 视为通过，非零视为未通过。"
        >
          <Textarea
            id="eval-case-command"
            mono
            value={command}
            onChange={(e) => setCommand(e.target.value)}
            placeholder="npm test"
            rows={3}
            invalid={Boolean(fieldErrors.command)}
            aria-invalid={Boolean(fieldErrors.command) || undefined}
            spellCheck={false}
          />
        </Field>
        <div className="form-grid-2">
          <Field label="工作目录（cwd）" htmlFor="eval-case-cwd" hint="相对工作区根的路径，必须仍在工作区内；默认 .">
            <Input
              id="eval-case-cwd"
              mono
              value={cwd}
              onChange={(e) => setCwd(e.target.value)}
              placeholder="."
              spellCheck={false}
            />
          </Field>
          <Field
            label="超时（毫秒）"
            htmlFor="eval-case-timeout"
            error={fieldErrors.timeout}
            hint={`默认 ${DEFAULT_TIMEOUT_MS}（120 秒），允许 ${MIN_TIMEOUT_MS}–${MAX_TIMEOUT_MS}。`}
          >
            <Input
              id="eval-case-timeout"
              type="number"
              inputMode="numeric"
              min={MIN_TIMEOUT_MS}
              max={MAX_TIMEOUT_MS}
              step={1000}
              value={timeoutText}
              onChange={(e) => setTimeoutText(e.target.value)}
              invalid={Boolean(fieldErrors.timeout)}
              aria-invalid={Boolean(fieldErrors.timeout) || undefined}
            />
          </Field>
        </div>
        {!isEdit && seed.source === 'trace' && (
          <p className="evals-form-source">
            <span className="evals-form-source-label">关联</span>
            <Badge variant="accent">来自 Trace</Badge>
            {seed.taskId && (
              <span className="mono evals-form-source-id" title={seed.taskId}>
                任务 {shortId(seed.taskId, 12)}
              </span>
            )}
            {seed.failureKind && <Badge variant="outline">{failureLabel(seed.failureKind)}</Badge>}
          </p>
        )}
      </form>
    </Modal>
  );
}

// ============================================================================
// 页面
// ============================================================================

/** 与概览同轮加载的定时回归数据；携带 workspaceId，避免切换工作区时闪现旧工作区的计划或告警。 */
interface EvalWatchData {
  workspaceId: string;
  schedules: EvalSchedule[] | null;
  alerts: EvalAlert[] | null;
  activeAlertCount: number;
}

interface EvalWatchErrors {
  workspaceId: string;
  schedules: string | null;
  alerts: string | null;
}

export function EvalsPage({ embedded = false }: { embedded?: boolean } = {}) {
  const toast = useToast();

  const [workspaces, setWorkspaces] = useState<Workspace[] | null>(null);
  const [wsError, setWsError] = useState<string | null>(null);
  const [wsReloadKey, setWsReloadKey] = useState(0);

  const [workspaceId, setWorkspaceId] = useState('');
  const [overview, setOverview] = useState<EvalOverview | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [watch, setWatch] = useState<EvalWatchData | null>(null);
  const [watchErrors, setWatchErrors] = useState<EvalWatchErrors | null>(null);
  const [watchLoading, setWatchLoading] = useState(true);

  const [runPending, setRunPending] = useState<EvalRunTrigger | null>(null);
  const [runError, setRunError] = useState<string | null>(null);
  const [baselinePending, setBaselinePending] = useState<string | null>(null);
  const [togglingId, setTogglingId] = useState<string | null>(null);

  const [detailRunId, setDetailRunId] = useState<string | null>(null);
  const [detail, setDetail] = useState<EvalRun | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);

  const [formSeed, setFormSeed] = useState<CaseFormSeed | null>(null);
  const [deleting, setDeleting] = useState<EvalCase | null>(null);
  const [deletePending, setDeletePending] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [candidatesOpen, setCandidatesOpen] = useState(true);
  const [gateExporting, setGateExporting] = useState(false);
  const [gateExportError, setGateExportError] = useState<{ workspaceId: string; message: string } | null>(null);
  const [gateExported, setGateExported] = useState<{ workspaceId: string; filename: string; cases: number } | null>(null);
  const [gateCopied, setGateCopied] = useState(false);

  const aliveRef = useRef(true);
  const wsRef = useRef('');
  const overviewRef = useRef<EvalOverview | null>(null);
  overviewRef.current = overview;
  const detailRunIdRef = useRef<string | null>(null);
  detailRunIdRef.current = detailRunId;
  const reqRef = useRef(0);
  const pendingRef = useRef(false);
  const detailReqRef = useRef(0);
  const watchSeqRef = useRef(0);
  const runPendingRef = useRef(false);
  const baselinePendingRef = useRef(false);
  const togglingRef = useRef(false);
  const deletePendingRef = useRef(false);
  const seedRef = useRef(0);
  const lastTriggerRef = useRef<EvalRunTrigger>('gate');
  const gateExportingRef = useRef(false);
  const gateCmdRef = useRef<HTMLElement | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      // 卸载后让所有在途响应与轮询回调失效
      ++reqRef.current;
      ++detailReqRef.current;
      ++watchSeqRef.current;
      if (copyTimerRef.current != null) {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  // ---------- 概览加载（请求序号防竞态；静默刷新不打断已有数据） ----------

  // 定时计划与回归告警和概览同轮加载：共用概览的请求序号，另加自己的 watchSeq 防重试乱序。
  // 两份请求互不阻塞失败：一份失败只影响该区块，另一份成功的数据照常更新。
  const loadWatch = useCallback(async (wsId: string, seq: number) => {
    const wseq = ++watchSeqRef.current;
    const isCurrent = () => seq === reqRef.current && wsRef.current === wsId && wseq === watchSeqRef.current && aliveRef.current;
    setWatchLoading(true);
    const [schedulesRes, alertsRes] = await Promise.allSettled([
      api.getEvalSchedules(wsId),
      api.getEvalAlerts({ workspaceId: wsId, limit: ALERT_LIMIT }),
    ]);
    if (!isCurrent()) return;
    setWatch((prev) => {
      const base: EvalWatchData =
        prev && prev.workspaceId === wsId
          ? prev
          : { workspaceId: wsId, schedules: null, alerts: null, activeAlertCount: 0 };
      return {
        workspaceId: wsId,
        schedules: schedulesRes.status === 'fulfilled' ? (schedulesRes.value.schedules ?? []) : base.schedules,
        alerts: alertsRes.status === 'fulfilled' ? (alertsRes.value.alerts ?? []) : base.alerts,
        activeAlertCount:
          alertsRes.status === 'fulfilled' ? (alertsRes.value.activeCount ?? 0) : base.activeAlertCount,
      };
    });
    setWatchErrors({
      workspaceId: wsId,
      schedules: schedulesRes.status === 'rejected' ? errorText(schedulesRes.reason, '定时计划加载失败') : null,
      alerts: alertsRes.status === 'rejected' ? errorText(alertsRes.reason, '回归告警加载失败') : null,
    });
    setWatchLoading(false);
  }, []);

  const loadOverview = useCallback(
    async (wsId: string, mode: LoadMode, notify = false) => {
      if (!wsId) return;
      if (mode === 'silent' && pendingRef.current) return;
      const seq = ++reqRef.current;
      pendingRef.current = true;
      const hasData = overviewRef.current !== null && overviewRef.current.workspaceId === wsId;
      const showBusy = !hasData && (mode === 'initial' || mode === 'busy' || mode === 'manual');
      const showRefreshing = hasData && (mode === 'manual' || mode === 'busy');
      if (showBusy) setLoading(true);
      if (showRefreshing) setRefreshing(true);
      if (mode !== 'silent') setError(null);
      try {
        void loadWatch(wsId, seq);
        const res = await api.getEvalOverview(wsId, RUN_LIMIT);
        if (seq !== reqRef.current || wsRef.current !== wsId) return;
        setOverview(res);
        setError(null);
        const openId = detailRunIdRef.current;
        // 抽屉正开着且展示的就是最新运行（例如运行中）：随概览一并刷新明细
        if (openId && res.latestRun && res.latestRun.id === openId) setDetail(res.latestRun);
      } catch (e) {
        if (seq !== reqRef.current || wsRef.current !== wsId) return;
        if (mode === 'silent') return;
        const message = errorText(e, '评测数据加载失败');
        if (notify) toast.error(`刷新失败：${message}`);
        setError(message);
      } finally {
        if (seq === reqRef.current) {
          pendingRef.current = false;
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [loadWatch, toast],
  );

  // ---------- 工作区列表：首屏加载一次，默认优先上次选择 → 默认工作区 → 第一个 ----------

  useEffect(() => {
    let cancelled = false;
    setWorkspaces(null);
    setWsError(null);
    setLoading(true);
    api
      .getWorkspaces()
      .then((res) => {
        if (cancelled || !aliveRef.current) return;
        const list = res.workspaces ?? [];
        setWorkspaces(list);
        if (list.length === 0) {
          setLoading(false);
          return;
        }
        let saved = '';
        try {
          saved = localStorage.getItem(WS_STORAGE_KEY) || '';
        } catch {
          /* localStorage 不可用时忽略偏好 */
        }
        const pick = list.find((ws) => ws.id === saved) ?? list.find((ws) => ws.isDefault) ?? list[0];
        wsRef.current = pick.id;
        setWorkspaceId(pick.id);
        void loadOverview(pick.id, 'initial');
      })
      .catch((e) => {
        if (cancelled || !aliveRef.current) return;
        setWsError(errorText(e, '工作区列表加载失败'));
        setWorkspaces([]);
        setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [wsReloadKey, loadOverview]);

  const selectWorkspace = useCallback(
    (next: string) => {
      if (!next || next === wsRef.current) return;
      wsRef.current = next;
      ++reqRef.current;
      ++watchSeqRef.current;
      pendingRef.current = false;
      runPendingRef.current = false;
      baselinePendingRef.current = false;
      togglingRef.current = false;
      deletePendingRef.current = false;
      overviewRef.current = null;
      setWorkspaceId(next);
      setOverview(null);
      setWatch(null);
      setWatchErrors(null);
      setWatchLoading(true);
      setError(null);
      setLoading(true);
      setRefreshing(false);
      setRunPending(null);
      setRunError(null);
      setBaselinePending(null);
      setTogglingId(null);
      setDeleting(null);
      setDeleteError(null);
      setDeletePending(false);
      setFormSeed(null);
      setDetail(null);
      setDetailRunId(null);
      setDetailError(null);
      setDetailLoading(false);
      setGateExportError(null);
      setGateExported(null);
      setGateCopied(false);
      if (copyTimerRef.current != null) {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
      ++detailReqRef.current;
      try {
        localStorage.setItem(WS_STORAGE_KEY, next);
      } catch {
        /* localStorage 不可用时不影响使用 */
      }
      void loadOverview(next, 'initial');
    },
    [loadOverview],
  );

  // ---------- 轮询：空闲 2s / 运行中 900ms；静默刷新，隐藏窗口时暂停 ----------

  const latestStatus = overview?.latestRun?.status ?? null;
  const latestRunning = latestStatus === 'running';
  // 由定时计划触发的运行也按「运行中」加快轮询（计划运行期间 overview.latestRun 可能尚未展开）
  const scheduleRunning =
    watch !== null && watch.workspaceId === workspaceId && (watch.schedules?.some((s) => s.running) ?? false);
  const isRunning = latestRunning || runPending !== null || scheduleRunning;
  const watchForWs = watch !== null && watch.workspaceId === workspaceId ? watch : null;
  const watchErrorsForWs = watchErrors !== null && watchErrors.workspaceId === workspaceId ? watchErrors : null;

  useEffect(() => {
    if (!workspaceId) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'hidden') return;
      void loadOverview(workspaceId, 'silent');
    }, isRunning ? POLL_RUNNING_MS : POLL_IDLE_MS);
    return () => window.clearInterval(timer);
  }, [workspaceId, isRunning, loadOverview]);

  useEffect(() => {
    if (!workspaceId) return;
    const onFocus = () => {
      void loadOverview(workspaceId, 'silent');
    };
    const onVisibility = () => {
      if (document.visibilityState === 'visible') void loadOverview(workspaceId, 'silent');
    };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [workspaceId, loadOverview]);

  // 服务端广播「evals」等失效事件时静默刷新（轮询是兜底，不依赖 SSE）
  useInvalidate(['evals', 'tasks', 'sessions'], () => {
    const ws = wsRef.current;
    if (ws) void loadOverview(ws, 'silent');
  });

  const handleRefresh = useCallback(() => {
    setRunError(null);
    const ws = wsRef.current;
    if (ws) void loadOverview(ws, overviewRef.current ? 'manual' : 'initial', true);
  }, [loadOverview]);

  // 分区重试只重拉定时计划 / 告警，不阻塞也不清空已有数据
  const retryWatch = useCallback(() => {
    const ws = wsRef.current;
    if (ws) void loadWatch(ws, reqRef.current);
  }, [loadWatch]);

  // 计划 / 告警变更后的刷新必须真正发出：若恰有一轮静默刷新在途，用 manual 抢占请求序号，
  // 避免旧响应晚到覆盖新状态；有数据时 manual 只显示轻量「刷新中」，不闪骨架。
  const refreshAfterWatchChange = useCallback(() => {
    const ws = wsRef.current;
    if (ws) void loadOverview(ws, pendingRef.current ? 'manual' : 'silent');
  }, [loadOverview]);

  // ---------- 运行评测 / 回归门 ----------

  const handleStartRun = useCallback(
    async (trigger: EvalRunTrigger) => {
      const ws = wsRef.current;
      if (!ws || runPendingRef.current) return;
      lastTriggerRef.current = trigger;
      runPendingRef.current = true;
      setRunPending(trigger);
      setRunError(null);
      try {
        const res = await api.startEvalRun({ workspaceId: ws, trigger });
        if (!aliveRef.current || wsRef.current !== ws) return;
        setOverview((prev) => {
          if (!prev || prev.workspaceId !== ws) return prev;
          const summary = res.run;
          return {
            ...prev,
            latestRun: { ...summary, items: [] },
            runs: [summary, ...prev.runs.filter((run) => run.id !== res.runId)].slice(0, RUN_LIMIT),
          };
        });
        toast.success(trigger === 'gate' ? '升级回归门已开始运行' : '评测已开始运行');
        void loadOverview(ws, 'silent');
      } catch (e) {
        if (!aliveRef.current || wsRef.current !== ws) return;
        const message = errorText(e, '启动评测失败');
        setRunError(message);
        toast.error(`启动评测失败：${message}`);
        // 409 通常表示已有运行在进行：立即刷新，让界面同步到真实的运行状态
        void loadOverview(ws, 'silent');
      } finally {
        runPendingRef.current = false;
        if (aliveRef.current) setRunPending(null);
      }
    },
    [loadOverview, toast],
  );

  // ---------- 基线固定 / 取消固定 ----------

  const handleSetBaseline = useCallback(
    async (runId: string) => {
      const ws = wsRef.current;
      if (!ws || baselinePendingRef.current) return;
      baselinePendingRef.current = true;
      setBaselinePending(runId);
      try {
        await api.setEvalBaseline({ workspaceId: ws, runId });
        if (!aliveRef.current || wsRef.current !== ws) return;
        toast.success(`已将运行 ${shortId(runId, 10)} 设为固定基线`);
        await loadOverview(ws, 'manual');
      } catch (e) {
        if (aliveRef.current && wsRef.current === ws) toast.error(`设置固定基线失败：${errorText(e)}`);
      } finally {
        baselinePendingRef.current = false;
        if (aliveRef.current && wsRef.current === ws) setBaselinePending(null);
      }
    },
    [loadOverview, toast],
  );

  const handleClearBaseline = useCallback(async () => {
    const ws = wsRef.current;
    if (!ws || baselinePendingRef.current) return;
    baselinePendingRef.current = true;
    setBaselinePending('clear');
    try {
      await api.clearEvalBaseline(ws);
      if (!aliveRef.current || wsRef.current !== ws) return;
      toast.success('已取消固定基线，之后自动对比最近一次完成的运行');
      await loadOverview(ws, 'manual');
    } catch (e) {
      if (aliveRef.current && wsRef.current === ws) toast.error(`取消固定基线失败：${errorText(e)}`);
    } finally {
      baselinePendingRef.current = false;
      if (aliveRef.current && wsRef.current === ws) setBaselinePending(null);
    }
  }, [loadOverview, toast]);

  // ---------- 用例启停 / 删除 ----------

  const handleToggleCase = useCallback(
    async (item: EvalCase, enabled: boolean) => {
      const ws = wsRef.current;
      if (!ws || togglingRef.current) return;
      togglingRef.current = true;
      setTogglingId(item.id);
      try {
        const res = await api.updateEvalCase(item.id, { enabled });
        if (!aliveRef.current || wsRef.current !== ws) return;
        setOverview((prev) => {
          if (!prev || prev.workspaceId !== ws) return prev;
          const cases = prev.cases.map((c) => (c.id === item.id ? res.case : c));
          return { ...prev, cases, totals: { ...prev.totals, enabled: cases.filter((c) => c.enabled).length } };
        });
        toast.success(enabled ? `已启用用例「${item.title}」` : `已停用用例「${item.title}」`);
        void loadOverview(ws, 'silent');
      } catch (e) {
        if (aliveRef.current && wsRef.current === ws) toast.error(`切换用例状态失败：${errorText(e)}`);
      } finally {
        togglingRef.current = false;
        if (aliveRef.current && wsRef.current === ws) setTogglingId(null);
      }
    },
    [loadOverview, toast],
  );

  const askDelete = useCallback((item: EvalCase) => {
    deletePendingRef.current = false;
    setDeleteError(null);
    setDeleting(item);
  }, []);

  const closeDelete = useCallback(() => {
    if (deletePendingRef.current) return;
    setDeleteError(null);
    setDeleting(null);
  }, []);

  const confirmDelete = useCallback(async () => {
    const target = deleting;
    const ws = wsRef.current;
    if (!target || !ws || deletePendingRef.current) return;
    deletePendingRef.current = true;
    setDeletePending(true);
    setDeleteError(null);
    try {
      await api.deleteEvalCase(target.id);
      if (!aliveRef.current || wsRef.current !== ws) return;
      setOverview((prev) => {
        if (!prev || prev.workspaceId !== ws) return prev;
        const cases = prev.cases.filter((c) => c.id !== target.id);
        return { ...prev, cases, totals: { ...prev.totals, cases: cases.length, enabled: cases.filter((c) => c.enabled).length } };
      });
      toast.success(`已删除用例「${target.title}」`);
      setDeleting(null);
      void loadOverview(ws, 'silent');
    } catch (e) {
      if (aliveRef.current && wsRef.current === ws) setDeleteError(errorText(e, '删除用例失败'));
    } finally {
      deletePendingRef.current = false;
      if (aliveRef.current) setDeletePending(false);
    }
  }, [deleting, loadOverview, toast]);

  // ---------- 运行明细抽屉 ----------

  const loadDetail = useCallback(async (runId: string) => {
    const seq = ++detailReqRef.current;
    setDetailLoading(true);
    setDetailError(null);
    try {
      const res = await api.getEvalRun(runId);
      if (seq !== detailReqRef.current || detailRunIdRef.current !== runId) return;
      setDetail(res.run);
    } catch (e) {
      if (seq !== detailReqRef.current || detailRunIdRef.current !== runId) return;
      setDetailError(errorText(e, '运行明细加载失败'));
    } finally {
      if (seq === detailReqRef.current) setDetailLoading(false);
    }
  }, []);

  const openDetail = useCallback(
    (runId: string) => {
      if (detailRunIdRef.current === runId) return;
      detailRunIdRef.current = runId;
      setDetailRunId(runId);
      setDetailError(null);
      const latest = overviewRef.current?.latestRun;
      if (latest && latest.id === runId) {
        // 最近一次运行已随概览带有完整 items；运行中的情况由概览轮询持续同步
        ++detailReqRef.current;
        setDetail(latest);
        setDetailLoading(false);
        return;
      }
      setDetail(null);
      void loadDetail(runId);
    },
    [loadDetail],
  );

  const closeDetail = useCallback(() => {
    detailRunIdRef.current = null;
    ++detailReqRef.current;
    setDetailRunId(null);
    setDetail(null);
    setDetailError(null);
    setDetailLoading(false);
  }, []);

  const exportRun = useCallback(
    (run: EvalRun | null | undefined) => {
      if (!run) return;
      const name = `eval-run-${safeFileId(run.id)}.json`;
      try {
        downloadJsonFile(name, run);
        toast.success(`已导出 ${name}`);
      } catch {
        toast.error('导出失败：无法生成 JSON 文件');
      }
    },
    [toast],
  );

  // ---------- 导出可移植 CI 门禁包 ----------

  const handleExportGate = useCallback(async () => {
    const ws = wsRef.current;
    const current = overviewRef.current;
    // 门禁包始终按发起时的工作区生成；若期间切换工作区，结果只记录/下载给发起方，不污染当前工作区视图。
    if (!ws || !workspaceId || workspaceId !== ws || gateExportingRef.current) return;
    if (!current || current.workspaceId !== ws || current.effectiveBaselineRunId == null) return;
    gateExportingRef.current = true;
    setGateExporting(true);
    setGateExportError(null);
    setGateCopied(false);
    if (copyTimerRef.current != null) {
      window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
    try {
      const bundle = await api.getEvalGateBundle(ws);
      if (!aliveRef.current) return;
      const filename = gateBundleFilename(bundle.workspaceName || current.workspaceName, ws);
      downloadJsonFile(filename, bundle);
      setGateExported({ workspaceId: ws, filename, cases: bundle.cases.length });
      toast.success(`已导出 CI 门禁包 ${filename}`);
    } catch (e) {
      if (!aliveRef.current) return;
      const message = errorText(e, '无法生成 CI 门禁包');
      setGateExportError({ workspaceId: ws, message });
      toast.error(`导出 CI 门禁包失败：${message}`);
    } finally {
      gateExportingRef.current = false;
      if (aliveRef.current) setGateExporting(false);
    }
  }, [toast, workspaceId]);

  const handleCopyGateCommand = useCallback(async () => {
    const text = gateCmdRef.current?.textContent ?? '';
    if (!text) return;
    try {
      if (!navigator.clipboard?.writeText) throw new Error('clipboard unavailable');
      await navigator.clipboard.writeText(text);
      if (!aliveRef.current) return;
      setGateCopied(true);
      if (copyTimerRef.current != null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = null;
        if (aliveRef.current) setGateCopied(false);
      }, 2000);
      toast.success('已复制');
    } catch {
      if (!aliveRef.current) return;
      // 剪贴板不可用（非安全上下文 / 权限被拒）时降级：选中命令文本，用户可手动复制
      try {
        const el = gateCmdRef.current;
        if (el) {
          const range = document.createRange();
          range.selectNodeContents(el);
          const selection = window.getSelection();
          selection?.removeAllRanges();
          selection?.addRange(range);
        }
      } catch {
        /* 选中失败不影响提示 */
      }
      toast.info('剪贴板不可用，已选中命令，请按 Ctrl/⌘+C 手动复制');
    }
  }, [toast]);

  // ---------- 用例表单 ----------

  const openCreate = useCallback(() => {
    setFormSeed({
      key: ++seedRef.current,
      mode: 'create',
      title: '',
      description: '',
      command: '',
      cwd: '.',
      timeoutMs: String(DEFAULT_TIMEOUT_MS),
      source: 'manual',
      taskId: null,
      failureKind: null,
    });
  }, []);

  const openFromCandidate = useCallback((candidate: EvalCandidate, command: EvalCandidateCommand) => {
    const taskTitle = candidate.taskTitle || '未命名任务';
    const label = candidate.failureLabel || failureLabel(candidate.failureKind);
    setFormSeed({
      key: ++seedRef.current,
      mode: 'create',
      title: `回归：${taskTitle}`,
      description: `沉淀自失败任务「${taskTitle}」${command.title ? ` · ${command.title}` : ''}（${label}）`,
      command: command.command,
      cwd: '.',
      timeoutMs: String(DEFAULT_TIMEOUT_MS),
      source: 'trace',
      taskId: candidate.taskId,
      failureKind: candidate.failureKind,
      originNote: `来自失败任务「${taskTitle}」的${command.kind === 'test' ? '测试' : '命令'}${command.status === 'failed' ? '（当时失败）' : ''} · 失败归因：${label}`,
    });
  }, []);

  const openEdit = useCallback((item: EvalCase) => {
    setFormSeed({
      key: ++seedRef.current,
      mode: 'edit',
      caseId: item.id,
      title: item.title,
      description: item.description || '',
      command: item.command,
      cwd: item.cwd || '.',
      timeoutMs: String(item.timeoutMs || DEFAULT_TIMEOUT_MS),
    });
  }, []);

  const closeForm = useCallback(() => setFormSeed(null), []);

  const handleFormSaved = useCallback(
    (saved: EvalCase, mode: 'create' | 'edit') => {
      setFormSeed(null);
      toast.success(mode === 'create' ? `已新增回归用例「${saved.title}」` : `已保存用例「${saved.title}」`);
      const ws = wsRef.current;
      if (ws) void loadOverview(ws, 'silent');
    },
    [loadOverview, toast],
  );

  // ---------- 派生数据 ----------

  const cases = overview?.cases ?? [];
  const candidates = overview?.candidates ?? [];
  const runs = overview?.runs ?? [];
  const running = isRunning;
  const noEnabled = !overview || overview.totals.enabled === 0;
  const runDisabled = running || noEnabled || !overview;
  const runDisabledReason = !overview
    ? '评测数据尚未加载'
    : running
      ? '已有评测正在运行，请等待完成'
      : noEnabled
        ? '没有启用的回归用例：请先新增或启用至少一条用例'
        : '';
  const refreshAvailable = Boolean(workspaceId) && !loading;
  // 门禁包只基于当前工作区已加载的数据做可用性判断，防止切换期间的旧 overview 误放行
  const gateOverview = overview && overview.workspaceId === workspaceId ? overview : null;
  const hasGateBaseline = gateOverview?.effectiveBaselineRunId != null;
  const gateExportDisabled = !hasGateBaseline || gateExporting;
  const gateExportTitle = gateExporting
    ? '正在生成 CI 门禁包…'
    : !hasGateBaseline
      ? '先完成一次评测运行，才能生成 CI 门禁包'
      : '把固定基线结果与启用用例快照打包为 JSON，可在任意干净检出中用 starup eval --bundle 复跑';
  const predictedGateFilename = gateBundleFilename(gateOverview?.workspaceName, workspaceId);
  const exportedGate = gateExported && gateExported.workspaceId === workspaceId ? gateExported : null;
  // 导出成功后，提示区与复制命令改用与实际下载一致的文件名
  const gateFilename = exportedGate?.filename ?? predictedGateFilename;
  const gateCommand = gateBundleCommand(gateFilename);
  const gateErrorForView = gateExportError && gateExportError.workspaceId === workspaceId ? gateExportError.message : null;

  const titleBadges = (
    <>
      {overview && (
        <span className="evals-count-pill" title="已启用的回归用例 / 全部回归用例">
          {overview.totals.enabled} / {overview.totals.cases} 条已启用
        </span>
      )}
      {refreshing && (
        <span className="evals-updating" role="status">
          <Loader2 size={11} className="spin" aria-hidden="true" /> 刷新中
        </span>
      )}
    </>
  );

  const headActions = (
    <>
      <div className="evals-ws-picker">
        <FolderGit2 size={14} aria-hidden="true" className="evals-ws-icon" />
        <Select
          aria-label="选择工作区"
          value={workspaceId}
          onChange={(e) => selectWorkspace(e.target.value)}
          disabled={!workspaces || workspaces.length === 0}
          wrapperClassName="evals-ws-select"
          title={overview ? `工作区：${overview.workspaceName}（${overview.workspacePath}）` : '选择评测所属的工作区'}
        >
          {(workspaces ?? []).map((ws) => (
            <option key={ws.id} value={ws.id}>
              {ws.name}
              {ws.isDefault ? '（默认）' : ''}
            </option>
          ))}
          {workspaceId && !(workspaces ?? []).some((ws) => ws.id === workspaceId) && (
            <option value={workspaceId}>加载中…</option>
          )}
        </Select>
      </div>
      <IconButton
        label="刷新评测数据"
        icon={<RefreshCw size={15} />}
        loading={refreshing}
        disabled={!refreshAvailable}
        onClick={handleRefresh}
      />
      <Button
        variant="secondary"
        icon={<Play size={13} />}
        loading={runPending === 'manual'}
        disabled={runDisabled}
        title={runDisabledReason || '运行全部已启用用例（手动评测，不改变基线）'}
        onClick={() => void handleStartRun('manual')}
      >
        运行评测
      </Button>
      <Button
        variant="primary"
        icon={<ShieldCheck size={14} />}
        loading={runPending === 'gate'}
        disabled={runDisabled}
        title={runDisabledReason || '运行升级回归门：逐条执行并与当前基线对比，检测到回退即阻断'}
        onClick={() => void handleStartRun('gate')}
      >
        运行回归门
      </Button>
      <Button
        variant="secondary"
        icon={<FileDown size={14} />}
        loading={gateExporting}
        disabled={gateExportDisabled}
        title={gateExportTitle}
        onClick={() => void handleExportGate()}
      >
        导出 CI 门禁包
      </Button>
    </>
  );

  return (
    <div className={cx(!embedded && 'page', 'evals-page', embedded && 'is-embedded')}>
      {embedded ? (
        <header className="evals-embedded-head">
          <div className="embed-head">
            <div className="embed-head-main">
              <h2 className="embed-title">
                <span className="embed-icon" aria-hidden="true">
                  <FlaskConical size={16} />
                </span>
                回归评测与升级门
                {titleBadges}
              </h2>
              <p className="embed-desc">
                工程可靠性 · 评测：把失败任务的机器证据固化为回归用例，用真实命令对比基线：在升级、换模型或改提示词之前发现可靠性回退。
              </p>
            </div>
            <div className="embed-head-side evals-actions">{headActions}</div>
          </div>
        </header>
      ) : (
        <header className="page-head evals-head">
          <div className="page-head-main">
            <div className="evals-eyebrow">
              <FlaskConical size={12} aria-hidden="true" />
              工程可靠性 · 评测
            </div>
            <div className="page-title-row">
              <h1 className="page-title">回归评测与升级门</h1>
              {titleBadges}
            </div>
            <p className="page-desc">
              把失败任务的机器证据固化为回归用例，用真实命令对比基线：在升级、换模型或改提示词之前发现可靠性回退。
            </p>
          </div>
          <div className="page-actions evals-actions">{headActions}</div>
        </header>
      )}

      {runError && (
        <ErrorBanner
          className="evals-banner"
          message={`无法启动评测：${runError}`}
          onRetry={() => void handleStartRun(lastTriggerRef.current)}
          retryLabel="重试"
        />
      )}
      {gateErrorForView && (
        <ErrorBanner
          className="evals-banner"
          message={`导出 CI 门禁包失败：${gateErrorForView}`}
          onRetry={hasGateBaseline && !gateExporting ? () => void handleExportGate() : undefined}
          retryLabel="重试"
        />
      )}

      {wsError ? (
        <div className="evals-panel evals-fallback">
          <ErrorBanner
            message={`工作区列表加载失败：${wsError}`}
            onRetry={() => setWsReloadKey((k) => k + 1)}
          />
        </div>
      ) : workspaces === null ? (
        <EvalsSkeleton />
      ) : workspaces.length === 0 ? (
        <div className="evals-panel evals-fallback">
          <EmptyState
            icon={<FolderGit2 size={22} aria-hidden="true" />}
            title="还没有可评测的工作区"
            description="回归用例必须绑定到一个本地代码工作区。先到对话页添加工作区，再回来沉淀失败样本、运行回归门；评测只会在工作区内受控执行你写下的命令。"
            action={
              <div className="evals-empty-actions">
                <Button variant="primary" icon={<Plus size={13} />} onClick={() => navigate('/chat')}>
                  前往对话页添加工作区
                </Button>
                <Button variant="secondary" icon={<RefreshCw size={13} />} onClick={() => setWsReloadKey((k) => k + 1)}>
                  重新检查
                </Button>
              </div>
            }
          />
        </div>
      ) : !overview ? (
        error ? (
          <div className="evals-panel evals-fallback">
            <ErrorBanner
              message={`评测数据加载失败：${error}`}
              onRetry={() => void loadOverview(workspaceId, 'initial')}
            />
          </div>
        ) : (
          <EvalsSkeleton />
        )
      ) : (
        <>
          {error && (
            <ErrorBanner
              className="evals-banner"
              message={`刷新失败，当前显示的是上一次成功加载的结果：${error}`}
              onRetry={handleRefresh}
              retryLabel="重试"
            />
          )}

          <GatePanel
            overview={overview}
            runPending={runPending}
            baselinePending={baselinePending}
            onStart={(trigger) => void handleStartRun(trigger)}
            onClearBaseline={() => void handleClearBaseline()}
            onExport={exportRun}
            onOpenDetail={openDetail}
            onAddCase={openCreate}
          />

          {hasGateBaseline && (
            <CiGateCard
              command={gateCommand}
              exported={exportedGate ? { filename: exportedGate.filename, cases: exportedGate.cases } : null}
              copied={gateCopied}
              commandRef={gateCmdRef}
              onCopy={() => void handleCopyGateCommand()}
            />
          )}

          <EvalAlertsPanel
            alerts={watchForWs?.alerts ?? null}
            activeCount={watchForWs?.activeAlertCount ?? 0}
            loading={watchLoading}
            error={watchErrorsForWs?.alerts ?? null}
            onRetry={retryWatch}
            onOpenRun={openDetail}
            onChanged={refreshAfterWatchChange}
          />

          <EvalSchedulesPanel
            workspaceId={workspaceId}
            workspaceName={overview.workspaceName}
            schedules={watchForWs?.schedules ?? null}
            loading={watchLoading}
            error={watchErrorsForWs?.schedules ?? null}
            isRunning={isRunning}
            onRetry={retryWatch}
            onOpenRun={openDetail}
            onChanged={refreshAfterWatchChange}
          />

          <section className="evals-kpis" aria-label="评测指标">
            <div className="evals-kpi">
              <span className="evals-kpi-label">
                <FlaskConical size={13} aria-hidden="true" /> 已启用用例
              </span>
              <div className="evals-kpi-hero">
                <strong>{overview.totals.enabled}</strong>
                <span className="evals-kpi-unit">条</span>
              </div>
              <p className="evals-kpi-sub">
                共 {overview.totals.cases} 条用例
                {overview.totals.cases - overview.totals.enabled > 0
                  ? ` · 已停用 ${overview.totals.cases - overview.totals.enabled} 条`
                  : ''}
              </p>
            </div>
            <div className="evals-kpi">
              <span className="evals-kpi-label">
                <CheckCircle2 size={13} aria-hidden="true" /> 最近通过
              </span>
              <div className="evals-kpi-hero">
                <strong className={cx(overview.totals.passed > 0 && 'is-success')}>{overview.totals.passed}</strong>
                <span className="evals-kpi-unit">条</span>
              </div>
              <p className="evals-kpi-sub">最近的结果中判定为通过</p>
            </div>
            <div className="evals-kpi">
              <span className="evals-kpi-label">
                <XCircle size={13} aria-hidden="true" /> 最近未通过
              </span>
              <div className="evals-kpi-hero">
                <strong className={cx(overview.totals.failed + overview.totals.error > 0 && 'is-danger')}>
                  {overview.totals.failed + overview.totals.error}
                </strong>
                <span className="evals-kpi-unit">条</span>
              </div>
              <p className="evals-kpi-sub">
                失败 {overview.totals.failed} · 执行错误 {overview.totals.error}
              </p>
            </div>
            <div className="evals-kpi">
              <span className="evals-kpi-label">
                <CircleSlash size={13} aria-hidden="true" /> 尚无结果
              </span>
              <div className="evals-kpi-hero">
                <strong>{overview.totals.neverRun}</strong>
                <span className="evals-kpi-unit">条</span>
              </div>
              <p className="evals-kpi-sub">从未运行，或最新运行未覆盖</p>
            </div>
          </section>
          <p className="evals-kpi-note">
            <Info size={12} aria-hidden="true" />
            <span>
              回归门只判断相对基线的回退：既有失败不会阻断，但会如实计入「最近未通过」；尚无基线时结论为「待基线」。通过率 = 通过用例数 / 本次运行的用例总数。
            </span>
          </p>

          <section className="evals-panel evals-candidates-panel" aria-label="从失败样本沉淀回归用例">
            <header className="evals-panel-head">
              <div className="evals-panel-heading">
                <span className="evals-panel-icon" aria-hidden="true">
                  <AlertTriangle size={14} />
                </span>
                <h2 className="evals-panel-title">从失败样本沉淀</h2>
                <span className="evals-panel-count">{candidates.length} 个失败任务</span>
                <span className="evals-panel-sub">失败或暂停任务里真实执行过的命令，一键固化为回归用例</span>
              </div>
              {candidates.length > 0 && (
                <button
                  type="button"
                  className="evals-collapse-btn"
                  aria-expanded={candidatesOpen}
                  aria-controls="evals-candidates-body"
                  onClick={() => setCandidatesOpen((v) => !v)}
                >
                  {candidatesOpen ? <ChevronDown size={14} aria-hidden="true" /> : <ChevronRight size={14} aria-hidden="true" />}
                  {candidatesOpen ? '收起' : '展开'}
                </button>
              )}
            </header>
            {candidates.length === 0 ? (
              <p className="evals-inline-empty">
                <CircleSlash size={14} aria-hidden="true" /> 近期没有带可复现命令的失败任务；也可以手动新增一条回归用例。
              </p>
            ) : candidatesOpen ? (
              <div className="evals-candidates" id="evals-candidates-body">
                {candidates.map((candidate) => (
                  <CandidateCard key={candidate.taskId} candidate={candidate} onPick={openFromCandidate} />
                ))}
              </div>
            ) : null}
          </section>

          <section className="evals-panel evals-cases-panel" aria-label="回归用例">
            <header className="evals-panel-head">
              <div className="evals-panel-heading">
                <span className="evals-panel-icon" aria-hidden="true">
                  <ListChecks size={14} />
                </span>
                <h2 className="evals-panel-title">回归用例</h2>
                <span className="evals-panel-count">
                  {overview.totals.enabled} 启用 / {overview.totals.cases} 条
                </span>
                <span className="evals-panel-sub">每条用例在所属工作区受控执行，退出码为 0 视为通过</span>
              </div>
              <Button size="sm" variant="secondary" icon={<Plus size={13} />} onClick={openCreate}>
                新增用例
              </Button>
            </header>
            {cases.length === 0 ? (
              <EmptyState
                compact
                icon={<FlaskConical size={22} aria-hidden="true" />}
                title="还没有回归用例"
                description="从上方失败样本一键沉淀，或手动新增：写一条可复现的命令，期望退出码为 0。"
                action={
                  <Button variant="primary" size="sm" icon={<Plus size={12} />} onClick={openCreate}>
                    新增用例
                  </Button>
                }
              />
            ) : (
              <div className="evals-cases">
                {cases.map((item) => (
                  <CaseCard
                    key={item.id}
                    item={item}
                    toggling={togglingId === item.id}
                    onToggle={(target, enabled) => void handleToggleCase(target, enabled)}
                    onEdit={openEdit}
                    onDelete={askDelete}
                  />
                ))}
              </div>
            )}
          </section>

          <section className="evals-panel evals-history-panel" aria-label="运行历史">
            <header className="evals-panel-head">
              <div className="evals-panel-heading">
                <span className="evals-panel-icon" aria-hidden="true">
                  <History size={14} />
                </span>
                <h2 className="evals-panel-title">运行历史</h2>
                <span className="evals-panel-count">{runs.length} 次</span>
                <span className="evals-panel-sub">新 → 旧 · 最多保留最近 {RUN_LIMIT} 次，固定基线用于之后每一次对比</span>
              </div>
            </header>
            {runs.length === 0 ? (
              <p className="evals-inline-empty">
                <CircleSlash size={14} aria-hidden="true" /> 还没有运行记录。运行回归门后，每次结果都会保留在这里：可查看逐条明细、固定基线或导出 JSON。
              </p>
            ) : (
              <div className="evals-runs">
                {runs.map((run) => (
                  <RunRow
                    key={run.id}
                    run={run}
                    pinned={run.id === overview.pinnedBaselineRunId}
                    effective={run.id === overview.effectiveBaselineRunId}
                    baselineBusy={baselinePending !== null}
                    pinning={baselinePending === run.id}
                    clearing={baselinePending === 'clear'}
                    onOpen={openDetail}
                    onPin={(runId) => void handleSetBaseline(runId)}
                    onUnpin={() => void handleClearBaseline()}
                  />
                ))}
              </div>
            )}
          </section>
        </>
      )}

      {formSeed && workspaceId && (
        <CaseFormModal
          key={formSeed.key}
          seed={formSeed}
          workspaceId={workspaceId}
          onClose={closeForm}
          onSaved={handleFormSaved}
        />
      )}

      <ConfirmDialog
        open={deleting !== null}
        title="删除回归用例"
        description={
          deleting ? (
            <>
              确定删除回归用例「<strong>{deleting.title}</strong>」吗？删除后它不会再参与后续评测，此操作不可撤销。
            </>
          ) : (
            ''
          )
        }
        confirmLabel="删除用例"
        danger
        loading={deletePending}
        error={deleteError}
        onConfirm={() => void confirmDelete()}
        onClose={closeDelete}
      />

      <RunDrawer
        runId={detailRunId}
        run={detail}
        loading={detailLoading}
        error={detailError}
        onClose={closeDetail}
        onRetry={(runId) => void loadDetail(runId)}
        onExport={exportRun}
      />
    </div>
  );
}
