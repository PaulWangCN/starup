// 评测页 · 定时回归计划面板：计划列表、启停、立即运行、新建 / 编辑 / 删除。
import { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  CalendarClock,
  History,
  Info,
  Loader2,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Repeat,
  Trash2,
} from 'lucide-react';
import { api, errMsg } from '../../api';
import type { EvalSchedule } from '../../types';
import { Badge, Button, ConfirmDialog, EmptyState, Switch } from '../ui';
import { cx } from '../../lib/cx';
import { formatDateTime, relativeTime } from '../../lib/format';
import { useToast } from '../ToastProvider';
import { EvalScheduleFormModal } from './EvalScheduleFormModal';
import {
  AUTO_PAUSE_THRESHOLD,
  SCHEDULE_VERDICT_META,
  fmtCount,
  relativeFuture,
  scheduleDisplayName,
  scheduleTriggerText,
  shortDateTime,
  shortRunId,
} from './evalWatchShared';

export interface EvalSchedulesPanelProps {
  workspaceId: string;
  workspaceName?: string;
  /** null 表示定时回归数据尚未成功加载；[] 表示加载成功但该工作区还没有计划。 */
  schedules: EvalSchedule[] | null;
  loading: boolean;
  error: string | null;
  /** 当前工作区已有评测在运行（手动、回归门或任一计划触发）时禁用「立即运行」。 */
  isRunning: boolean;
  onRetry: () => void;
  onOpenRun: (runId: string) => void;
  /** 任一变更成功后触发页面静默刷新（与 overview 同轮）。 */
  onChanged: () => void;
}

interface ScheduleCardProps {
  schedule: EvalSchedule;
  toggling: boolean;
  toggleBusy: boolean;
  runningNow: boolean;
  runBusy: boolean;
  isRunning: boolean;
  onToggle: (schedule: EvalSchedule, enabled: boolean) => void;
  onRunNow: (schedule: EvalSchedule) => void;
  onOpenRun: (runId: string) => void;
  onEdit: (schedule: EvalSchedule) => void;
  onDelete: (schedule: EvalSchedule) => void;
}

function ScheduleCard({
  schedule: s,
  toggling,
  toggleBusy,
  runningNow,
  runBusy,
  isRunning,
  onToggle,
  onRunNow,
  onOpenRun,
  onEdit,
  onDelete,
}: ScheduleCardProps) {
  const name = scheduleDisplayName(s);
  const autoPaused = s.autoPausedAt != null;
  const verdict = s.lastVerdict ? SCHEDULE_VERDICT_META[s.lastVerdict] : null;
  const showLastError =
    !!s.lastError && !autoPaused && (s.consecutiveFailures > 0 || s.lastVerdict !== 'pass');
  const failureCount = Math.max(s.consecutiveFailures, AUTO_PAUSE_THRESHOLD);

  const statusBadge = s.running ? (
    <Badge variant="accent" icon={<Loader2 className="spin" size={11} aria-hidden="true" />} title="由该计划触发的一轮评测正在执行">
      运行中
    </Badge>
  ) : autoPaused ? (
    <Badge variant="warn" dot title={`连续 ${AUTO_PAUSE_THRESHOLD} 次运行失败已自动暂停；重新启用会清零连续失败计数`}>
      自动暂停
    </Badge>
  ) : s.enabled ? (
    <Badge variant="success" dot>
      已启用
    </Badge>
  ) : (
    <Badge variant="neutral" title="已手动停用，不参与自动排期">
      已暂停
    </Badge>
  );

  const runTitle = s.running
    ? '该计划触发的一轮评测正在运行，请等待完成'
    : isRunning
      ? '当前工作区已有评测正在运行，请等待完成'
      : '立即按回归门口径运行一次（不等待下次排期）';
  const runDisabled = s.running || isRunning || (runBusy && !runningNow);
  const metaBusy = toggleBusy || runBusy;

  return (
    <article
      className={cx(
        'evals-sched',
        !s.enabled && 'is-paused',
        autoPaused && 'is-auto-paused',
        s.running && 'is-running',
      )}
      aria-label={`定时计划 ${name}`}
    >
      <div className="evals-sched-main">
        <header className="evals-sched-head">
          <div className="evals-sched-heading">
            <h3 className="evals-sched-name" title={name}>
              {name}
            </h3>
            <div className="evals-sched-badges">
              {statusBadge}
              {verdict && (
                <Badge variant={verdict.tone} title={`上次完成运行的门禁结论：${verdict.shortLabel}`}>
                  {verdict.label}
                </Badge>
              )}
            </div>
          </div>
          <div className="evals-sched-switch">
            <span className={cx('evals-case-switch-text', s.enabled && 'is-on')} aria-hidden="true">
              {s.enabled ? '已启用' : autoPaused ? '重新启用' : '已暂停'}
            </span>
            <Switch
              checked={s.enabled}
              onChange={(next) => onToggle(s, next)}
              loading={toggling}
              disabled={toggleBusy && !toggling}
              label={
                s.enabled
                  ? `暂停定时计划「${name}」`
                  : autoPaused
                    ? `重新启用定时计划「${name}」并清零连续失败计数`
                    : `启用定时计划「${name}」`
              }
            />
          </div>
        </header>

        <div className="evals-sched-meta">
          <span className="evals-meta evals-sched-trigger">
            <Repeat size={12} aria-hidden="true" />
            {s.triggerType === 'cron' ? (
              <span>
                Cron · <code title={s.cronExpr ?? undefined}>{s.cronExpr || '—'}</code>
                <span className="evals-sched-tz">（本机时区）</span>
              </span>
            ) : (
              <span>{scheduleTriggerText(s)}</span>
            )}
          </span>

          <span
            className="evals-meta"
            title={
              s.enabled && s.nextRunAt != null
                ? `下次运行：${formatDateTime(s.nextRunAt)}（本机时区）`
                : undefined
            }
          >
            <CalendarClock size={12} aria-hidden="true" />
            {s.enabled && s.nextRunAt != null ? (
              <span>
                下次运行 {relativeFuture(s.nextRunAt)}
                <span className="evals-sched-abs"> · {shortDateTime(s.nextRunAt)}</span>
              </span>
            ) : autoPaused ? (
              <span>自动暂停中，不参与排期</span>
            ) : s.enabled ? (
              <span>下次运行待排期</span>
            ) : (
              <span>已暂停，不再自动运行</span>
            )}
          </span>

          <span
            className="evals-meta"
            title={s.lastRunAt != null ? `上次触发：${formatDateTime(s.lastRunAt)}` : undefined}
          >
            <History size={12} aria-hidden="true" />
            {s.lastRunAt != null ? (
              <span>
                上次运行 {relativeTime(s.lastRunAt)}
                <span className="evals-sched-abs"> · {shortDateTime(s.lastRunAt)}</span>
              </span>
            ) : (
              <span>尚未运行</span>
            )}
          </span>

          {s.lastRunId && (
            <button
              type="button"
              className="evals-linkbtn"
              onClick={() => onOpenRun(s.lastRunId as string)}
              title={`查看上次运行明细（${s.lastRunId}）`}
              aria-label={`查看定时计划「${name}」上次运行的明细`}
            >
              <span>运行 #{shortRunId(s.lastRunId)}</span>
            </button>
          )}
        </div>

        {autoPaused ? (
          <p className="evals-sched-notice is-warn" role="note">
            <AlertTriangle size={13} aria-hidden="true" />
            <span title={s.lastError ?? undefined}>
              已自动暂停：连续 {fmtCount(failureCount)} 次运行失败
              {s.lastError ? `（最近原因：${s.lastError}）` : ''}。重新启用会清零连续失败计数并重新排期。
            </span>
          </p>
        ) : showLastError ? (
          <p className="evals-sched-notice" role="note">
            <AlertTriangle size={13} aria-hidden="true" />
            <span title={s.lastError ?? undefined}>
              最近一次运行失败：{s.lastError}
              {s.consecutiveFailures > 0
                ? ` · 已连续失败 ${fmtCount(s.consecutiveFailures)}/${AUTO_PAUSE_THRESHOLD} 次，达到上限会自动暂停`
                : ''}
            </span>
          </p>
        ) : s.consecutiveFailures > 0 ? (
          <p className="evals-sched-notice" role="note">
            <AlertTriangle size={13} aria-hidden="true" />
            <span>
              已连续失败 {fmtCount(s.consecutiveFailures)}/{AUTO_PAUSE_THRESHOLD} 次，达到上限会自动暂停。
            </span>
          </p>
        ) : null}
      </div>

      <footer className="evals-sched-actions">
        <Button
          size="sm"
          variant="secondary"
          icon={<Play size={12} aria-hidden="true" />}
          loading={runningNow}
          disabled={runDisabled}
          ariaLabel={`立即运行定时计划「${name}」`}
          title={runTitle}
          onClick={() => onRunNow(s)}
        >
          立即运行
        </Button>
        <Button
          size="sm"
          variant="ghost"
          icon={<Pencil size={12} aria-hidden="true" />}
          disabled={metaBusy}
          ariaLabel={`编辑定时计划「${name}」`}
          onClick={() => onEdit(s)}
        >
          编辑
        </Button>
        <Button
          size="sm"
          variant="danger-ghost"
          icon={<Trash2 size={12} aria-hidden="true" />}
          disabled={metaBusy}
          ariaLabel={`删除定时计划「${name}」`}
          onClick={() => onDelete(s)}
        >
          删除
        </Button>
      </footer>
    </article>
  );
}

export function EvalSchedulesPanel({
  workspaceId,
  workspaceName,
  schedules,
  loading,
  error,
  isRunning,
  onRetry,
  onOpenRun,
  onChanged,
}: EvalSchedulesPanelProps) {
  const toast = useToast();
  const aliveRef = useRef(true);
  const [form, setForm] = useState<{ key: number; mode: 'create' | 'edit'; schedule?: EvalSchedule } | null>(null);
  const formKeyRef = useRef(0);
  const [togglingId, setTogglingId] = useState<string | null>(null);
  const togglingRef = useRef(false);
  const [runningId, setRunningId] = useState<string | null>(null);
  const runningRef = useRef(false);
  const [deleting, setDeleting] = useState<EvalSchedule | null>(null);
  const [deletePending, setDeletePending] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const deleteRef = useRef(false);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  const openCreate = () => {
    formKeyRef.current += 1;
    setForm({ key: formKeyRef.current, mode: 'create' });
  };

  const openEdit = (s: EvalSchedule) => {
    formKeyRef.current += 1;
    setForm({ key: formKeyRef.current, mode: 'edit', schedule: s });
  };

  const handleSaved = (saved: EvalSchedule, mode: 'create' | 'edit') => {
    setForm(null);
    const name = scheduleDisplayName(saved);
    toast.success(mode === 'create' ? `已创建定时计划「${name}」` : `已保存定时计划「${name}」`);
    onChanged();
  };

  const handleToggle = async (s: EvalSchedule, enabled: boolean) => {
    if (togglingRef.current) return;
    togglingRef.current = true;
    setTogglingId(s.id);
    const name = scheduleDisplayName(s);
    const wasAutoPaused = s.autoPausedAt != null;
    try {
      await api.updateEvalSchedule(s.id, { enabled });
      if (!aliveRef.current) return;
      if (enabled && wasAutoPaused) {
        toast.success(`已重新启用定时计划「${name}」，连续失败计数已清零并重新排期`);
      } else if (enabled) {
        toast.success(`已启用定时计划「${name}」`);
      } else {
        toast.info(`已暂停定时计划「${name}」`);
      }
      onChanged();
    } catch (e) {
      if (!aliveRef.current) return;
      toast.error(`切换计划状态失败：${errMsg(e, '请稍后重试')}`);
      // 失败可能来自计划已被删除或状态已变化：静默刷新回真实状态。
      onChanged();
    } finally {
      togglingRef.current = false;
      if (aliveRef.current) setTogglingId(null);
    }
  };

  const handleRunNow = async (s: EvalSchedule) => {
    if (runningRef.current) return;
    runningRef.current = true;
    setRunningId(s.id);
    const name = scheduleDisplayName(s);
    try {
      const res = await api.runEvalScheduleNow(s.id);
      if (!aliveRef.current) return;
      toast.success(`已触发定时计划「${name}」的回归门运行（#${shortRunId(res.runId)}）`);
      onChanged();
    } catch (e) {
      if (!aliveRef.current) return;
      toast.error(`立即运行失败：${errMsg(e, '请稍后重试')}`);
      // 409 可能是当前工作区已有运行在跑：刷新让按钮禁用态与运行中状态跟上。
      onChanged();
    } finally {
      runningRef.current = false;
      if (aliveRef.current) setRunningId(null);
    }
  };

  const askDelete = (s: EvalSchedule) => {
    if (deleteRef.current) return;
    setDeleteError(null);
    setDeleting(s);
  };

  const closeDelete = () => {
    if (deleteRef.current) return;
    setDeleteError(null);
    setDeleting(null);
  };

  const confirmDelete = async () => {
    const target = deleting;
    if (!target || deleteRef.current) return;
    deleteRef.current = true;
    setDeletePending(true);
    setDeleteError(null);
    try {
      await api.deleteEvalSchedule(target.id);
      if (!aliveRef.current) return;
      toast.success(`已删除定时计划「${scheduleDisplayName(target)}」；其活跃告警已标记为已恢复并保留为历史`);
      setDeleting(null);
      onChanged();
    } catch (e) {
      if (aliveRef.current) setDeleteError(errMsg(e, '删除定时计划失败，请稍后重试'));
    } finally {
      deleteRef.current = false;
      if (aliveRef.current) setDeletePending(false);
    }
  };

  const loaded = schedules !== null;
  const list = schedules ?? [];
  const enabledCount = list.filter((s) => s.enabled).length;
  const autoPausedCount = list.filter((s) => s.autoPausedAt != null).length;

  return (
    <section className="evals-panel evals-schedules" aria-label="定时回归">
      <header className="evals-panel-head evals-schedules-head">
        <div className="evals-panel-heading">
          <span className="evals-panel-icon" aria-hidden="true">
            <CalendarClock size={14} />
          </span>
          <h2 className="evals-panel-title">定时回归</h2>
          {loaded && (
            <span className="evals-panel-count">
              {fmtCount(enabledCount)} 启用 / {fmtCount(list.length)} 个计划
            </span>
          )}
          {loaded && autoPausedCount > 0 && (
            <span
              className="evals-sched-paused-pill"
              title={`连续 ${AUTO_PAUSE_THRESHOLD} 次运行失败会自动暂停；重新启用会清零连续失败计数`}
            >
              <AlertTriangle size={11} aria-hidden="true" />
              {fmtCount(autoPausedCount)} 个自动暂停
            </span>
          )}
          <span className="evals-panel-sub">
            把回归门禁交给计划：按间隔或 5 字段 Cron（本机时区）自动运行；发现回退生成告警，后续通过自动恢复，连续失败自动暂停
          </span>
        </div>
        <Button
          size="sm"
          variant="secondary"
          icon={<Plus size={13} aria-hidden="true" />}
          ariaLabel="新建定时回归计划"
          onClick={openCreate}
        >
          新建计划
        </Button>
      </header>

      {!loaded ? (
        loading ? (
          <p className="evals-scheds-state" role="status">
            <Loader2 className="spin" size={13} aria-hidden="true" />
            正在加载定时计划…
          </p>
        ) : error ? (
          <div className="evals-watch-error" role="alert">
            <AlertTriangle size={14} aria-hidden="true" />
            <span className="evals-watch-error-text">定时计划加载失败：{error}</span>
            <Button
              size="sm"
              variant="secondary"
              icon={<RefreshCw size={12} aria-hidden="true" />}
              onClick={onRetry}
            >
              重试
            </Button>
          </div>
        ) : (
          <p className="evals-scheds-state">定时计划暂不可用。</p>
        )
      ) : list.length === 0 ? (
        <div className="evals-scheds-empty">
          <EmptyState
            compact
            icon={<CalendarClock size={22} aria-hidden="true" />}
            title="还没有定时回归计划"
            description="创建一个计划，让回归门按间隔或 Cron 自动运行：检测到回退或运行失败会生成告警，后续门禁通过自动恢复；连续 5 次运行失败会自动暂停。"
            action={
              <Button
                variant="primary"
                size="sm"
                icon={<Plus size={12} aria-hidden="true" />}
                ariaLabel="新建第一个定时回归计划"
                onClick={openCreate}
              >
                新建计划
              </Button>
            }
          />
        </div>
      ) : (
        <>
          <div className="evals-scheds">
            {list.map((s) => (
              <ScheduleCard
                key={s.id}
                schedule={s}
                toggling={togglingId === s.id}
                toggleBusy={togglingId !== null}
                runningNow={runningId === s.id}
                runBusy={runningId !== null}
                isRunning={isRunning}
                onToggle={handleToggle}
                onRunNow={handleRunNow}
                onOpenRun={onOpenRun}
                onEdit={openEdit}
                onDelete={askDelete}
              />
            ))}
          </div>
          <p className="evals-scheds-foot">
            <Info size={12} aria-hidden="true" />
            <span>
              计划只运行当前工作区已启用的回归用例，走回归门禁口径且不调用模型。连续 {AUTO_PAUSE_THRESHOLD} 次运行失败自动暂停；重新启用会清零连续失败计数并重新排期。
            </span>
          </p>
        </>
      )}

      {loaded && error && (
        <div className="evals-watch-stale" role="status">
          <AlertTriangle size={13} aria-hidden="true" />
          <span>刷新定时计划失败，当前显示上一次成功加载的结果：{error}</span>
          <Button
            size="sm"
            variant="secondary"
            icon={<RefreshCw size={12} aria-hidden="true" />}
            onClick={onRetry}
          >
            重试
          </Button>
        </div>
      )}

      {form && (
        <EvalScheduleFormModal
          key={form.key}
          mode={form.mode}
          schedule={form.schedule}
          workspaceId={workspaceId}
          workspaceName={workspaceName}
          onClose={() => setForm(null)}
          onSaved={handleSaved}
        />
      )}

      <ConfirmDialog
        open={deleting !== null}
        title="删除定时回归计划"
        description={
          deleting ? (
            <>
              确定删除定时计划「<b>{scheduleDisplayName(deleting)}</b>」吗？删除后不再自动运行，该计划仍活跃的告警会被标记为「已恢复」并保留在历史告警中。
            </>
          ) : undefined
        }
        confirmLabel="删除计划"
        cancelLabel="取消"
        danger
        loading={deletePending}
        error={deleteError}
        onConfirm={confirmDelete}
        onClose={closeDelete}
      >
        {deleting && (
          <div className="evals-sched-delete-body">
            <div className="evals-sched-delete-row">
              <span>触发方式</span>
              <b>
                {deleting.triggerType === 'cron' ? (
                  <>
                    Cron · <code>{deleting.cronExpr || '—'}</code>
                  </>
                ) : (
                  scheduleTriggerText(deleting)
                )}
              </b>
            </div>
            <div className="evals-sched-delete-row">
              <span>当前状态</span>
              <b>
                {deleting.running
                  ? '运行中'
                  : deleting.autoPausedAt != null
                    ? '自动暂停'
                    : deleting.enabled
                      ? deleting.nextRunAt != null
                        ? `已启用 · 下次运行 ${shortDateTime(deleting.nextRunAt)}`
                        : '已启用'
                      : '已暂停'}
              </b>
            </div>
            <p className="evals-sched-delete-note">
              删除后该计划的历史告警仍会保留（标记为已恢复，不关联恢复运行）。
            </p>
          </div>
        )}
      </ConfirmDialog>
    </section>
  );
}
