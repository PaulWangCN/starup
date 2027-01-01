import { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  ChevronRight,
  EyeOff,
  Gauge,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Sparkles,
  Trash2,
} from 'lucide-react';
import { api, errMsg } from '../../api';
import type {
  AutonomyPolicy,
  PolicyCategory,
  PolicyEffect,
  ProductMetricsDismissal,
  ProductMetricsSuggestion,
  ProductMetrics,
  SettingsInfo,
} from '../../types';
import { useToast } from '../ToastProvider';
import { cx } from '../../lib/cx';
import { formatDate, formatDuration, relativeTime } from '../../lib/format';
import { navigate } from '../../router';

const EFFECT_LABEL: Record<PolicyEffect, string> = { auto: '自动允许', ask: '先问我', deny: '禁止' };
const EFFECT_ORDER: PolicyEffect[] = ['auto', 'ask', 'deny'];

const MIN_MAX_ITERATIONS = 8;
const MAX_MAX_ITERATIONS = 500;
const DEFAULT_MAX_ITERATIONS = 120;
const ITERATION_PRESETS = [60, 120, 200, 300];

function pct(v: number | null | undefined): string {
  if (v === null || v === undefined) return '—';
  return `${Math.round(v * 100)}%`;
}

function MetricCard({ label, value, hint, tone }: { label: string; value: string; hint: string; tone?: 'warn' | 'good' | 'bad' }) {
  return (
    <div className={cx('asst-metric', tone && `is-${tone}`)}>
      <span className="asst-metric-label">{label}</span>
      <span className="asst-metric-value">{value}</span>
      <span className="asst-metric-hint">{hint}</span>
    </div>
  );
}

type AssistantPanelSection = 'all' | 'workstyle' | 'metrics';

/** 忽略建议的默认时长（与后端默认一致）。 */
const DISMISS_DAYS = 30;

/** 建议图标：按建议 id 里的关键词选，未知规则回退到量规图标。 */
function suggestionIcon(id: string) {
  const key = id.toLowerCase();
  if (key.includes('approval') || key.includes('policy') || key.includes('autonomy')) return <ShieldCheck aria-hidden="true" size={13} />;
  if (key.includes('verify') || key.includes('review') || key.includes('false') || key.includes('rework')) return <AlertTriangle aria-hidden="true" size={13} />;
  if (key.includes('accept') || key.includes('pass')) return <CheckCircle2 aria-hidden="true" size={13} />;
  if (key.includes('unused') || key.includes('idle') || key.includes('cleanup')) return <Trash2 aria-hidden="true" size={13} />;
  return <Gauge aria-hidden="true" size={13} />;
}

/** 建议副标题：样本量单位随规则而定，识别不出时用通用说法。 */
function suggestionSampleLabel(s: ProductMetricsSuggestion): string {
  const key = s.id.toLowerCase();
  const n = s.sampleSize;
  if (key.includes('approval') || key.includes('policy') || key.includes('autonomy')) return `样本 ${n} 次审批`;
  if (key.includes('review') || key.includes('verify') || key.includes('false') || key.includes('completion')) return `样本 ${n} 次验证`;
  if (key.includes('task') || key.includes('accept') || key.includes('rework') || key.includes('deliver')) return `样本 ${n} 个任务`;
  return `窗口样本 ${n}`;
}

type MetricDeltaUnit = 'pp' | 'count';

function windowValueText(v: number | null, unit: MetricDeltaUnit): string {
  if (v === null) return '—';
  return unit === 'pp' ? pct(v) : `${v.toFixed(1)} 次`;
}

/** 与上一等长窗口的差值：比率用百分点（pp），次数用「次」；任一侧没有数据时返回 null（显示「—」）。 */
function describeWindowDelta(
  current: number | null,
  previous: number | null,
  unit: MetricDeltaUnit,
  lowerIsBetter: boolean,
): { text: string; tone: 'good' | 'bad' | 'flat' } | null {
  if (current === null || previous === null) return null;
  const raw = unit === 'pp' ? (current - previous) * 100 : current - previous;
  const rounded = Math.round(raw * 10) / 10;
  if (rounded === 0) return { text: '持平', tone: 'flat' };
  const abs = Math.abs(rounded);
  const num = Number.isInteger(abs) ? abs.toFixed(0) : abs.toFixed(1);
  const improved = lowerIsBetter ? rounded < 0 : rounded > 0;
  return { text: `${rounded > 0 ? '↑' : '↓'}${num}${unit === 'pp' ? 'pp' : ' 次'}`, tone: improved ? 'good' : 'bad' };
}

/** 窗口指标与上一窗口的对比单元：`80% ↑5pp`（上窗口 `75%`）。 */
function WindowStat({
  label,
  current,
  previous,
  lowerIsBetter,
  unit = 'pp',
}: {
  label: string;
  current: number | null;
  previous: number | null;
  lowerIsBetter?: boolean;
  unit?: MetricDeltaUnit;
}) {
  const delta = describeWindowDelta(current, previous, unit, Boolean(lowerIsBetter));
  return (
    <div className="asst-window-stat">
      <span className="asst-window-stat-label">{label}</span>
      <span className="asst-window-stat-value">
        {windowValueText(current, unit)}
        <span className={cx('asst-window-stat-delta', delta && `is-${delta.tone}`)}>{delta ? delta.text : '—'}</span>
      </span>
      <span className="asst-window-stat-prev">上窗口 {windowValueText(previous, unit)}</span>
    </div>
  );
}

/** 忽略到期时间的人话说法。 */
function untilRemain(ts: number): string {
  const diff = ts - Date.now();
  if (diff <= 0) return '已到期';
  const day = Math.floor(diff / 86_400_000);
  if (day >= 1) return `${day} 天后到期`;
  const hour = Math.max(1, Math.round(diff / 3_600_000));
  return `${hour} 小时后到期`;
}

export function AssistantPanel({
  settings,
  onSettings,
  section = 'all',
  onJumpToSection,
}: {
  settings: SettingsInfo;
  onSettings: (next: SettingsInfo) => void;
  /** 只渲染指定分区（设置页二级菜单用）；默认 all 保持整块渲染。 */
  section?: AssistantPanelSection;
  /** 建议动作 kind='jump' 时切到设置页目标分区，并滚动到 anchor（若存在）。 */
  onJumpToSection?: (section: string, anchor?: string) => void;
}) {
  const showWorkstyle = section !== 'metrics';
  const showMetrics = section !== 'workstyle';
  const toast = useToast();
  const [savingIter, setSavingIter] = useState(false);
  const [savingPolicy, setSavingPolicy] = useState<PolicyCategory | 'all' | null>(null);
  const [metrics, setMetrics] = useState<ProductMetrics | null>(null);
  const [metricsLoading, setMetricsLoading] = useState(true);
  const [metricsError, setMetricsError] = useState<string | null>(null);
  const [metricsAt, setMetricsAt] = useState<number>(0);
  /** 正在处理中的建议动作（`act:id` / `dismiss:id` / `restore:id`），防止重复点击。 */
  const [busySuggestion, setBusySuggestion] = useState<string | null>(null);

  const savedIterations = settings.maxIterations ?? DEFAULT_MAX_ITERATIONS;
  const [iterDraft, setIterDraft] = useState(String(savedIterations));
  const policy = settings.autonomyPolicy;
  const categories = settings.policyCategories ?? [];

  const loadMetrics = useCallback(async (silent = false) => {
    if (!silent) {
      setMetricsLoading(true);
      setMetricsError(null);
    }
    try {
      const res = await api.getMetrics();
      setMetrics(res);
      setMetricsAt(res.generatedAt);
      setMetricsError(null);
    } catch (e) {
      if (!silent) setMetricsError(errMsg(e, '加载产品度量失败'));
    } finally {
      if (!silent) setMetricsLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!showMetrics) return;
    void loadMetrics(false);
  }, [loadMetrics, showMetrics]);

  useEffect(() => {
    setIterDraft(String(settings.maxIterations ?? DEFAULT_MAX_ITERATIONS));
  }, [settings.maxIterations]);

  const parsedIterations = Number(iterDraft);
  const iterationsValid =
    iterDraft.trim() !== '' && Number.isInteger(parsedIterations) && parsedIterations >= MIN_MAX_ITERATIONS && parsedIterations <= MAX_MAX_ITERATIONS;
  const iterationsDirty = iterationsValid && parsedIterations !== savedIterations;

  const saveIterations = async () => {
    if (!iterationsValid || !iterationsDirty || savingIter) return;
    setSavingIter(true);
    try {
      const res = await api.putSettings({ maxIterations: parsedIterations });
      onSettings(res);
      toast.success(`单次运行最大推理轮数已设为 ${parsedIterations} 轮`);
    } catch (e) {
      toast.error(errMsg(e, '保存最大推理轮数失败'));
    } finally {
      setSavingIter(false);
    }
  };

  const savePolicy = async (next: AutonomyPolicy) => {
    setSavingPolicy('all');
    try {
      const res = await api.putSettings({ autonomyPolicy: next });
      onSettings(res);
      toast.success('自主权限策略已更新');
    } catch (e) {
      toast.error(errMsg(e, '保存自主权限策略失败'));
    } finally {
      setSavingPolicy(null);
    }
  };

  const changePolicy = (cat: PolicyCategory, effect: PolicyEffect) => {
    if (!policy || policy[cat] === effect) return;
    void savePolicy({ ...policy, [cat]: effect });
  };

  /** 忽略一条建议 DISMISS_DAYS 天：后端记录忽略期限，这里重新拉一次度量让它挪到「已忽略」。 */
  const dismissSuggestion = async (s: ProductMetricsSuggestion) => {
    if (busySuggestion) return;
    setBusySuggestion(`dismiss:${s.id}`);
    try {
      await api.dismissMetricSuggestion(s.id, DISMISS_DAYS);
      toast.success(`已忽略「${s.title}」${DISMISS_DAYS} 天，到期后自动恢复`);
      await loadMetrics(true);
    } catch (e) {
      toast.error(errMsg(e, '忽略建议失败'));
    } finally {
      setBusySuggestion(null);
    }
  };

  /** 恢复一条已忽略的建议。 */
  const restoreSuggestion = async (d: ProductMetricsDismissal) => {
    if (busySuggestion) return;
    setBusySuggestion(`restore:${d.id}`);
    try {
      await api.restoreMetricSuggestion(d.id);
      toast.success(`已恢复建议「${d.title}」`);
      await loadMetrics(true);
    } catch (e) {
      toast.error(errMsg(e, '恢复建议失败'));
    } finally {
      setBusySuggestion(null);
    }
  };

  /** 执行建议动作：跳到设置分区，或把建议转成看板任务并打开任务主页。 */
  const runSuggestionAction = async (s: ProductMetricsSuggestion) => {
    const action = s.action;
    if (!action || busySuggestion) return;
    if (action.kind === 'jump') {
      if (!onJumpToSection) {
        toast.error('当前页面无法跳转到对应设置，请从左侧菜单进入');
        return;
      }
      onJumpToSection(action.section, action.anchor);
      return;
    }
    setBusySuggestion(`act:${s.id}`);
    try {
      const res = await api.createTaskFromMetricSuggestion(s.id);
      toast.success('已根据建议创建任务，正在打开任务主页');
      navigate(`/tasks/${res.task.id}`);
    } catch (e) {
      toast.error(errMsg(e, '从建议创建任务失败'));
    } finally {
      setBusySuggestion(null);
    }
  };

  const q = metrics?.quality;
  const t = metrics?.tasks;
  const e = metrics?.effort;
  const a = metrics?.adoption;

  return (
    <>
      {showWorkstyle && (
        <section className="section-card" aria-labelledby="settings-workstyle-title">
          <div className="section-head">
            <div className="section-head-main">
              <h2 className="section-title" id="settings-workstyle-title">
                <span className="section-icon">
                  <ShieldCheck size={16} aria-hidden="true" />
                </span>
                工作方式与自主权
              </h2>
              <p className="section-desc">
                决定 Agent 在读写文件、执行命令、联网、发布、读取密钥、删除这几类动作上需要多大人为把关。日常开发建议保持默认。
              </p>
            </div>
          </div>

          <div className="asst-block">
            <div className="asst-block-head">
              <h3>单次运行最大推理轮数</h3>
              <span className="asst-block-hint">
                一次对话 / 任务运行中，模型最多连续「思考 → 调用工具」多少轮；默认 {DEFAULT_MAX_ITERATIONS}，可设 {MIN_MAX_ITERATIONS}–{MAX_MAX_ITERATIONS}
              </span>
            </div>
            <div className="asst-iter-row">
              <div className="asst-policy-seg asst-iter-presets" role="radiogroup" aria-label="最大推理轮数快捷值">
                {ITERATION_PRESETS.map((n) => {
                  const on = iterationsValid && parsedIterations === n;
                  return (
                    <button
                      key={n}
                      type="button"
                      role="radio"
                      aria-checked={on}
                      disabled={savingIter}
                      className={cx('asst-seg-btn', on && 'is-on is-auto')}
                      onClick={() => setIterDraft(String(n))}
                    >
                      {n} 轮
                    </button>
                  );
                })}
              </div>
              <div className="asst-iter-custom">
                <label htmlFor="asst-max-iterations">自定义</label>
                <input
                  id="asst-max-iterations"
                  className={cx('input asst-iter-input', !iterationsValid && 'is-invalid')}
                  type="number"
                  inputMode="numeric"
                  min={MIN_MAX_ITERATIONS}
                  max={MAX_MAX_ITERATIONS}
                  step={1}
                  value={iterDraft}
                  aria-invalid={!iterationsValid}
                  disabled={savingIter}
                  onChange={(e) => setIterDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      void saveIterations();
                    }
                  }}
                />
                <span className="asst-iter-unit">轮</span>
                <button
                  type="button"
                  className="asst-iter-save"
                  disabled={!iterationsDirty || savingIter}
                  onClick={() => void saveIterations()}
                >
                  {savingIter ? '保存中…' : iterationsDirty ? '保存' : '已保存'}
                </button>
              </div>
            </div>
            {!iterationsValid ? (
              <div className="asst-iter-error" role="alert">
                <AlertTriangle size={12} aria-hidden="true" /> 请输入 {MIN_MAX_ITERATIONS}–{MAX_MAX_ITERATIONS} 之间的整数
              </div>
            ) : (
              <p className="asst-footnote">
                <Gauge size={12} aria-hidden="true" />
                调高后长任务（多文件排查、连续工具调用）更不容易中途停下，但更耗时、更费 token；对正在运行的任务，下次运行生效。达到上限后 Agent 会明确提示，可发送「继续」接着处理。
              </p>
            )}
          </div>

          <div className="asst-block" id="asst-policy">
            <div className="asst-block-head">
              <h3>动作级自主权</h3>
              <span className="asst-block-hint">只读查询始终自动；越敏感的动作越建议「先问我」或「禁止」</span>
            </div>
            {!policy || categories.length === 0 ? (
              <div className="asst-policy-empty">
                <AlertTriangle aria-hidden="true" size={14} /> 暂无策略数据，请刷新设置后重试。
              </div>
            ) : (
              <div className="asst-policy" role="table" aria-label="动作级自主权限策略">
                {categories.map((cat) => {
                  const current = policy[cat.key] ?? 'ask';
                  return (
                    <div key={cat.key} className="asst-policy-row" role="row">
                      <div className="asst-policy-info" role="cell">
                        <span className="asst-policy-name">{cat.label}</span>
                        <span className="asst-policy-desc">{cat.description}</span>
                      </div>
                      <div className="asst-policy-seg" role="radiogroup" aria-label={`${cat.label}策略`}>
                        {EFFECT_ORDER.map((ef) => {
                          const on = current === ef;
                          return (
                            <button
                              key={ef}
                              type="button"
                              role="radio"
                              aria-checked={on}
                              disabled={savingPolicy !== null}
                              className={cx('asst-seg-btn', on && `is-on is-${ef}`)}
                              onClick={() => changePolicy(cat.key, ef)}
                            >
                              {EFFECT_LABEL[ef]}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
            <p className="asst-footnote">
              <ShieldCheck size={12} aria-hidden="true" />
              白天交互时，策略要求「先问我」的动作会暂停那一步，并在「收件箱」等你允许本次、本会话内都允许或拒绝；拒绝结果会返回给 Agent 以便换方案。
            </p>
          </div>
        </section>
      )}

      {showMetrics && (
        <section className="section-card" aria-labelledby="settings-metrics-title">
          <div className="section-head">
            <div className="section-head-main">
              <h2 className="section-title" id="settings-metrics-title">
                <span className="section-icon">
                  <Activity size={16} aria-hidden="true" />
                </span>
                产品度量
              </h2>
              <p className="section-desc">
                衡量「打对一次就交付」是否真的变好：一次通过率、误报完成率、人工介入次数，以及哪些高级配置其实没人用。
              </p>
            </div>
            <div className="section-head-side">
              {metricsAt > 0 && <span className="asst-metrics-at">统计于 {relativeTime(metricsAt)}</span>}
              <button type="button" className="asst-refresh" onClick={() => void loadMetrics(false)} disabled={metricsLoading} aria-label="刷新产品度量">
                <RefreshCw aria-hidden="true" size={13} className={cx(metricsLoading && 'spin')} />
                刷新
              </button>
            </div>
          </div>

          {metricsError && (
            <div className="asst-metrics-error" role="alert">
              <AlertTriangle aria-hidden="true" size={14} /> {metricsError}
            </div>
          )}

          {!metrics && metricsLoading ? (
            <div className="asst-metrics-loading">正在计算度量…</div>
          ) : metrics && q && t && e && a ? (
            <>
              <div className={cx('asst-window', metrics.window.fallback && 'is-fallback')}>
                <div className="asst-window-head">
                  <span className="asst-window-label">{metrics.window.label}</span>
                  {metrics.window.fallback && (
                    <span className="asst-window-fallback">
                      <AlertTriangle size={11} aria-hidden="true" />
                      窗口内样本不足（已验收 {metrics.window.acceptedTasks} 个 / 任务 {metrics.window.totalTasks} 个），指标与建议改用全部历史数据
                    </span>
                  )}
                </div>
                <div className="asst-window-grid">
                  <WindowStat label="一次通过率" current={metrics.windowed.firstPassAcceptanceRate} previous={metrics.previousWindow.firstPassAcceptanceRate} />
                  <WindowStat label="误报完成率" current={metrics.windowed.falseCompletionRate} previous={metrics.previousWindow.falseCompletionRate} lowerIsBetter />
                  <WindowStat label="打回重做率" current={metrics.windowed.reworkRate} previous={metrics.previousWindow.reworkRate} lowerIsBetter />
                  <WindowStat
                    label="平均人工介入"
                    current={metrics.windowed.avgHumanInterventionsPerTask}
                    previous={metrics.previousWindow.avgHumanInterventionsPerTask}
                    unit="count"
                    lowerIsBetter
                  />
                </div>
                <p className="asst-window-note">
                  箭头为与上一等长窗口的对比（上窗口 {metrics.previousWindow.acceptedTasks} 个已验收任务；当前窗口 {metrics.windowed.acceptedTasks} 个）
                </p>
              </div>

              <div className="asst-metrics-grid">
                <MetricCard
                  label="一次通过率"
                  value={pct(q.firstPassAcceptanceRate)}
                  hint={q.accepted > 0 ? `${q.firstPassAccepted} / ${q.accepted} 个已验收任务未被计划打回` : '还没有验收记录'}
                  tone={q.firstPassAcceptanceRate !== null ? (q.firstPassAcceptanceRate >= 0.8 ? 'good' : q.firstPassAcceptanceRate < 0.5 ? 'bad' : undefined) : undefined}
                />
                <MetricCard
                  label="误报完成率"
                  value={pct(q.falseCompletionRate)}
                  hint={q.reviewPassed + q.reviewFailed === 0 ? '暂无验证记录' : `验证未通过 ${q.reviewFailed} 次 / 共 ${q.reviewPassed + q.reviewFailed} 次验证`}
                  tone={q.falseCompletionRate !== null ? (q.falseCompletionRate > 0.3 ? 'bad' : q.falseCompletionRate < 0.1 ? 'good' : undefined) : undefined}
                />
                <MetricCard
                  label="打回重做率"
                  value={pct(q.reworkRate)}
                  hint={`共 ${q.reworked} 个任务被验收打回`}
                  tone={q.reworkRate !== null ? (q.reworkRate > 0.25 ? 'warn' : q.reworkRate < 0.1 ? 'good' : undefined) : undefined}
                />
                <MetricCard
                  label="平均人工介入"
                  value={e.avgHumanInterventionsPerTask === null ? '—' : `${e.avgHumanInterventionsPerTask.toFixed(1)} 次`}
                hint={`权限审批与打回等，共 ${e.totalHumanInterventions} 次`}
                />
                <MetricCard
                  label="平均任务周期"
                  value={e.avgTaskDurationMs === null ? '—' : formatDuration(e.avgTaskDurationMs)}
                  hint={e.medianTimeToKickoffMs === null ? '创建到首次执行的中位数 —' : `创建到首次执行中位数 ${formatDuration(e.medianTimeToKickoffMs)}`}
                />
                <MetricCard
                  label="审批拦截率"
                  value={pct(q.approvalBlockRate)}
                  hint={`已决定 ${q.approvalsDecided} 次，其中拒绝 ${q.approvalsDenied} 次`}
                />
              </div>

              <div className="asst-metrics-foot">
                <span>
                  任务 {t.total} 个 · 进行中 {t.active} · 待验收 {t.awaitingAcceptance} · 已完成 {t.delivered} · 已取消 {t.cancelled}
                </span>
                <span>
                  平均模型运行 {e.avgRunsPerTask === null ? '—' : e.avgRunsPerTask.toFixed(1)} 次/任务 · 计划被人工修改 {a.tasksWithPlanEdits} 次 · 高级配置使用率 {pct(a.advancedConfigUsageRate)}（自定义看板 {a.boardsCustom}/{a.boardsTotal}）
                </span>
              </div>

              {metrics.suggestions.length > 0 && (
                <div className="asst-suggestions">
                  <div className="asst-suggestions-head">
                    <Sparkles size={14} aria-hidden="true" />
                    <h3>可以删减的复杂度</h3>
                    <span>基于当前使用数据自动生成</span>
                  </div>
                  <ul className="asst-suggestion-list">
                    {metrics.suggestions.map((s) => {
                      const action = s.action;
                      const acting = busySuggestion === `act:${s.id}`;
                      const dismissing = busySuggestion === `dismiss:${s.id}`;
                      const disabled = busySuggestion !== null;
                      const body = (
                        <>
                          <span className="asst-suggestion-icon" aria-hidden="true">
                            {suggestionIcon(s.id)}
                          </span>
                          <span className="asst-suggestion-text">
                            <strong>{s.title}</strong>
                            <span className="asst-suggestion-meta">
                              {s.sampleSize > 0 ? suggestionSampleLabel(s) : '基于当前使用数据'}
                            </span>
                            <span className="asst-suggestion-detail">{s.detail}</span>
                          </span>
                        </>
                      );
                      return (
                        <li key={s.id}>
                          {action ? (
                            <button
                              type="button"
                              className="asst-suggestion-main is-actionable"
                              disabled={disabled}
                              onClick={() => void runSuggestionAction(s)}
                              aria-label={`${action.label}：${s.title}`}
                            >
                              {body}
                              <span className="asst-suggestion-cta">{acting ? '处理中…' : action.label}</span>
                              <ChevronRight size={13} className="asst-suggestion-chevron" aria-hidden="true" />
                            </button>
                          ) : (
                            <div className="asst-suggestion-main">{body}</div>
                          )}
                          <button
                            type="button"
                            className="asst-suggestion-dismiss"
                            disabled={disabled}
                            onClick={() => void dismissSuggestion(s)}
                            aria-label={`忽略建议 ${DISMISS_DAYS} 天：${s.title}`}
                            title={`${DISMISS_DAYS} 天内不再提示，可在「已忽略的建议」里恢复`}
                          >
                            <EyeOff size={12} aria-hidden="true" />
                            {dismissing ? '忽略中…' : `忽略 ${DISMISS_DAYS} 天`}
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                </div>
              )}

              {metrics.dismissedSuggestions.length > 0 && (
                <div className="asst-suggestions asst-suggestions-dismissed">
                  <div className="asst-suggestions-head">
                    <EyeOff size={14} aria-hidden="true" />
                    <h3>已忽略 {metrics.dismissedSuggestions.length} 条建议</h3>
                    <span>到期后自动恢复</span>
                  </div>
                  <ul className="asst-dismissed-list">
                    {metrics.dismissedSuggestions.map((d) => {
                      const restoring = busySuggestion === `restore:${d.id}`;
                      return (
                        <li key={d.id}>
                          <span className="asst-dismissed-text">
                            <strong>{d.title}</strong>
                            <span>
                              {formatDate(d.dismissedUntil)} 恢复 · {untilRemain(d.dismissedUntil)}
                            </span>
                          </span>
                          <button
                            type="button"
                            className="asst-dismissed-restore"
                            disabled={busySuggestion !== null}
                            onClick={() => void restoreSuggestion(d)}
                            aria-label={`恢复建议：${d.title}`}
                          >
                            <RotateCcw size={12} aria-hidden="true" />
                            {restoring ? '恢复中…' : '恢复'}
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                </div>
              )}
            </>
          ) : null}
        </section>
      )}
    </>
  );
}
