import { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  ChevronRight,
  Gauge,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Trash2,
} from 'lucide-react';
import { api, errMsg } from '../../api';
import type { AutonomyPolicy, PolicyCategory, PolicyEffect, ProductMetrics, SettingsInfo } from '../../types';
import { useToast } from '../ToastProvider';
import { cx } from '../../lib/cx';
import { formatDuration, relativeTime } from '../../lib/format';

const EFFECT_LABEL: Record<PolicyEffect, string> = { auto: '自动允许', ask: '先问我', deny: '禁止' };
const EFFECT_ORDER: PolicyEffect[] = ['auto', 'ask', 'deny'];

const PLAN_OPTIONS: Array<{ value: 'always' | 'auto'; title: string; desc: string }> = [
  { value: 'always', title: '计划先给我确认', desc: '主控生成计划后暂停，等你批准或修改才开始写代码（最高把关强度）。' },
  { value: 'auto', title: '直接开干（默认）', desc: '风险驱动：计划生成后直接推进执行，发布、读取密钥、删除等高风险动作仍会先问你；验收照旧由你把关。' },
];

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

export function AssistantPanel({ settings, onSettings }: { settings: SettingsInfo; onSettings: (next: SettingsInfo) => void }) {
  const toast = useToast();
  const [savingPlan, setSavingPlan] = useState(false);
  const [savingIter, setSavingIter] = useState(false);
  const [savingPolicy, setSavingPolicy] = useState<PolicyCategory | 'all' | null>(null);
  const [savingGuard, setSavingGuard] = useState(false);
  const [metrics, setMetrics] = useState<ProductMetrics | null>(null);
  const [metricsLoading, setMetricsLoading] = useState(true);
  const [metricsError, setMetricsError] = useState<string | null>(null);
  const [metricsAt, setMetricsAt] = useState<number>(0);

  const planDefault = settings.planApprovalDefault ?? 'auto';
  const savedIterations = settings.maxIterations ?? DEFAULT_MAX_ITERATIONS;
  const [iterDraft, setIterDraft] = useState(String(savedIterations));
  const policy = settings.autonomyPolicy;
  const categories = settings.policyCategories ?? [];
  const nightGuard = settings.nightGuardPolicy ?? { onAsk: 'deny' as const };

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
    void loadMetrics(false);
  }, [loadMetrics]);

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

  const savePlanDefault = async (value: 'always' | 'auto') => {
    if (value === planDefault || savingPlan) return;
    setSavingPlan(true);
    try {
      const res = await api.putSettings({ planApprovalDefault: value });
      onSettings(res);
      toast.success(value === 'always' ? '新任务默认先确认计划' : '新任务默认直接开干');
    } catch (e) {
      toast.error(errMsg(e, '保存计划确认默认值失败'));
    } finally {
      setSavingPlan(false);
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

  const saveNightGuard = async (onAsk: 'deny' | 'allow') => {
    if (nightGuard.onAsk === onAsk || savingGuard) return;
    setSavingGuard(true);
    try {
      const res = await api.putSettings({ nightGuardPolicy: { onAsk } });
      onSettings(res);
      toast.success(onAsk === 'deny' ? '夜航守卫已更新：无人值守时拒绝需要批准的动作' : '夜航守卫已更新：无人值守时自动放行需要批准的动作');
    } catch (e) {
      toast.error(errMsg(e, '保存夜航守卫失败'));
    } finally {
      setSavingGuard(false);
    }
  };

  const q = metrics?.quality;
  const t = metrics?.tasks;
  const e = metrics?.effort;
  const a = metrics?.adoption;

  return (
    <>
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
              决定新任务是否先确认计划，以及 Agent 在读写文件、执行命令、联网、发布、读取密钥、删除这几类动作上需要多大人为把关。日常开发建议保持默认。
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

        <div className="asst-block">
          <div className="asst-block-head">
            <h3>新任务的计划确认</h3>
            <span className="asst-block-hint">设为「计划先给我确认」后，所有交互式新任务的计划都会先停下等你批准</span>
          </div>
          <div className="asst-plan-options" role="radiogroup" aria-label="新任务计划确认默认值">
            {PLAN_OPTIONS.map((opt) => {
              const on = planDefault === opt.value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  role="radio"
                  aria-checked={on}
                  disabled={savingPlan}
                  className={cx('asst-plan-option', on && 'is-on')}
                  onClick={() => void savePlanDefault(opt.value)}
                >
                  <span className="asst-radio" aria-hidden="true">{on && <span className="asst-radio-dot" />}</span>
                  <span className="asst-plan-text">
                    <span className="asst-plan-title">{opt.title}</span>
                    <span className="asst-plan-desc">{opt.desc}</span>
                  </span>
                </button>
              );
            })}
          </div>
        </div>

        <div className="asst-block">
          <div className="asst-block-head">
            <h3>动作级自主权</h3>
            <span className="asst-block-hint">只读查询始终自动；越敏感的动作越建议「先问我」或「禁止」</span>
          </div>
          {!policy || categories.length === 0 ? (
            <div className="asst-policy-empty">
              <AlertTriangle size={14} /> 暂无策略数据，请刷新设置后重试。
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
          <div className="asst-policy asst-night-guard" role="radiogroup" aria-label="夜航 / 无人值守守卫">
            <div className="asst-policy-row">
              <div className="asst-policy-info">
                <span className="asst-policy-name">夜航 / 无人值守守卫</span>
                <span className="asst-policy-desc">
                  夜间自动运行时遇到上面设为「先问我」的动作：默认一律拒绝并告知 Agent 换方案，不创建审批、不挂起等待。单个夜航任务可在创建时单独覆盖。
                </span>
              </div>
              <div className="asst-policy-seg">
                <button
                  type="button"
                  role="radio"
                  aria-checked={nightGuard.onAsk === 'deny'}
                  disabled={savingGuard}
                  className={cx('asst-seg-btn', nightGuard.onAsk === 'deny' && 'is-on is-deny')}
                  onClick={() => void saveNightGuard('deny')}
                >
                  拒绝（推荐）
                </button>
                <button
                  type="button"
                  role="radio"
                  aria-checked={nightGuard.onAsk === 'allow'}
                  disabled={savingGuard}
                  className={cx('asst-seg-btn', nightGuard.onAsk === 'allow' && 'is-on is-auto')}
                  onClick={() => void saveNightGuard('allow')}
                >
                  自动放行
                </button>
              </div>
            </div>
          </div>
        </div>
      </section>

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
              <RefreshCw size={13} className={cx(metricsLoading && 'spin')} />
              刷新
            </button>
          </div>
        </div>

        {metricsError && (
          <div className="asst-metrics-error" role="alert">
            <AlertTriangle size={14} /> {metricsError}
          </div>
        )}

        {!metrics && metricsLoading ? (
          <div className="asst-metrics-loading">正在计算度量…</div>
        ) : metrics && q && t && e && a ? (
          <>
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
                hint={`计划审批、权限审批与打回等，共 ${e.totalHumanInterventions} 次`}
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
                任务 {t.total} 个 · 进行中 {t.active} · 待验收 {t.awaitingAcceptance} · 已交付 {t.delivered} · 已取消 {t.cancelled}
              </span>
              <span>
                平均模型运行 {e.avgRunsPerTask === null ? '—' : e.avgRunsPerTask.toFixed(1)} 次/任务 · 计划被人工修改 {a.tasksWithPlanEdits} 次 · 高级配置使用率 {pct(a.advancedConfigUsageRate)}（自定义看板 {a.boardsCustom}/{a.boardsTotal}，自定义 Agent {a.agentsCustom}/{a.agentsTotal}）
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
                  {metrics.suggestions.map((s) => (
                    <li key={s.id}>
                      <span className="asst-suggestion-icon" aria-hidden="true">
                        {s.id.includes('unused') || s.id.includes('delete') || s.id.includes('zero') ? <Trash2 size={13} /> : s.id.includes('approval') ? <ShieldCheck size={13} /> : s.id.includes('accept') || s.id.includes('good') ? <CheckCircle2 size={13} /> : <Gauge size={13} />}
                      </span>
                      <span className="asst-suggestion-text">
                        <strong>{s.title}</strong>
                        <span>{s.detail}</span>
                      </span>
                      <ChevronRight size={13} className="asst-suggestion-chevron" aria-hidden="true" />
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </>
        ) : null}
      </section>
    </>
  );
}
