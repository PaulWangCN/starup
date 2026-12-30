import { useCallback, useEffect, useState } from 'react';
import '../styles/evolution.css';
import { CircleAlert, RefreshCw } from 'lucide-react';
import { evolutionApi, evoErrMsg, type EvolutionOverview, type EvolutionTrendPoint } from '../evolutionApi';
import { useToast } from '../components/ToastProvider';
import { useInvalidate } from '../lib/events';
import { EvolutionHabits } from '../components/evolution/EvolutionHabits';
import { EvolutionSource } from '../components/evolution/EvolutionSource';
import {
  MetricsStrip,
  fmtCost,
  fmtDay,
  fmtNum,
  fmtPct,
  fmtShortTime,
  fmtTokens,
} from '../components/evolution/shared';

type TabKey = 'habits' | 'source';

const TABS: Array<{ key: TabKey; label: string; hint: string }> = [
  { key: 'habits', label: '我的习惯', hint: '偏好档案与候选建议' },
  { key: 'source', label: '源码进化', hint: '绑定源码、建议转任务、发布与恢复' },
];

/** 14 天轻量趋势：用纯 SVG 画按天一次通过率，悬浮显示当天样本。 */
function TrendChart({ trend }: { trend: EvolutionTrendPoint[] }) {
  const W = 392;
  const H = 92;
  const top = 8;
  const chartH = 64;
  const slot = W / trend.length;
  const barW = Math.max(8, slot - 10);
  const points = trend;
  const anyData = points.some((p) => p.passRate !== null);
  const firstLabel = points[0]?.date || '';
  const lastLabel = points[points.length - 1]?.date || '';
  return (
    <div className="evo-trend">
      <div className="evo-trend-head">
        <span className="evo-trend-title">近 14 天 · 按天一次通过率</span>
        <span className="evo-trend-legend">
          <i className="evo-trend-key" aria-hidden /> 一次通过率（0–100%）
        </span>
      </div>
      <div className="evo-trend-plot">
        <svg viewBox={`0 0 ${W} ${H}`} className="evo-trend-svg" role="img" aria-label="近 14 天按天一次通过率柱状图">
          <line x1={0} y1={top + chartH} x2={W} y2={top + chartH} className="evo-trend-axis" />
          <line x1={0} y1={top + chartH / 2} x2={W} y2={top + chartH / 2} className="evo-trend-grid" />
          {points.map((p, i) => {
            const x = i * slot + (slot - barW) / 2;
            if (p.passRate === null) {
              return (
                <rect key={p.date} x={x} y={top + chartH - 2} width={barW} height={2} rx={1} className="evo-trend-bar is-empty">
                  <title>{`${p.date}：暂无已验收任务${p.sampleCount ? `（${p.sampleCount} 个终态任务，均失败或尚未验收）` : ''}`}</title>
                </rect>
              );
            }
            const h = Math.max(3, Math.round(p.passRate * chartH));
            return (
              <rect key={p.date} x={x} y={top + chartH - h} width={barW} height={h} rx={2} className="evo-trend-bar">
                <title>{`${p.date}：一次通过率 ${fmtPct(p.passRate)} · 已验收 ${p.deliveredCount} · 失败 ${p.failedCount}`}</title>
              </rect>
            );
          })}
        </svg>
        <div className="evo-trend-axis-labels">
          <span>{firstLabel ? fmtDay(firstLabel) : ''}</span>
          <span>{lastLabel ? fmtDay(lastLabel) : ''}</span>
        </div>
      </div>
      {!anyData && <p className="evo-muted evo-trend-empty">近 14 天还没有已验收任务，暂时画不出通过率趋势。完成并验收第一个任务后这里会亮起来。</p>}
    </div>
  );
}

export function SelfIterationPage({ embedded = false }: { embedded?: boolean } = {}) {
  const toast = useToast();
  const [overview, setOverview] = useState<EvolutionOverview | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [analyzing, setAnalyzing] = useState(false);
  const [tab, setTab] = useState<TabKey>('habits');
  const [sourceRefreshKey, setSourceRefreshKey] = useState(0);

  const load = useCallback(async (silent = false) => {
    try {
      if (!silent) setLoading(true);
      const ov = await evolutionApi.overview();
      setOverview(ov);
      setError(null);
    } catch (e) {
      if (!silent) setError(evoErrMsg(e, '加载自我迭代数据失败'));
      else toast.error(evoErrMsg(e, '刷新自我迭代数据失败'));
    } finally {
      if (!silent) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 其它页面/后台任务写入 evolution 事件时静默刷新；源码自迭代相关事件同步触发源码区刷新。
  useInvalidate(['evolution', 'self-iteration'], () => {
    void load(true);
    setSourceRefreshKey((k) => k + 1);
  });

  const analyze = async () => {
    setAnalyzing(true);
    try {
      const res = await evolutionApi.learn();
      await load(true);
      const created = res.created?.length ?? 0;
      if (created > 0) {
        toast.success(`分析完成：新增 ${created} 条候选习惯。${res.message || ''}`.trim());
      } else {
        toast.success(res.message || '分析完成：样本不足或运行良好，当前没有需要新增的习惯');
      }
    } catch (e) {
      toast.error(evoErrMsg(e, '重新分析失败'));
    } finally {
      setAnalyzing(false);
    }
  };

  const manualRefresh = async () => {
    setLoading(true);
    await load(false);
    setSourceRefreshKey((k) => k + 1);
  };

  const prefs = overview?.preferences ?? [];
  const activePrefCount = prefs.filter((p) => p.status === 'active').length;
  const candidateCount = prefs.filter((p) => p.status === 'candidate').length;
  const overall = overview?.metrics.overall;
  const trend = overview?.metrics.trend ?? [];

  const headActions = (
    <button type="button" className="evo-btn evo-btn-primary" disabled={analyzing} onClick={() => void analyze()}>
      <RefreshCw size={14} strokeWidth={1.7} aria-hidden className={analyzing ? 'evo-spin' : undefined} />
      {analyzing ? '正在分析…' : '重新分析 / 学习'}
    </button>
  );

  return (
    <div className={embedded ? 'evo-page is-embedded' : 'evo-page'}>
      {embedded ? (
        <header className="evo-embedded-head">
          <div className="embed-head">
            <div className="embed-head-main">
              <h2 className="embed-title">
                <span className="embed-icon" aria-hidden="true">
                  <RefreshCw size={16} />
                </span>
                自我迭代
              </h2>
              <p className="embed-desc">让 StarUp 越用越贴合你的习惯。每一次学习都来自真实任务证据，候选习惯由你决定是否采纳。</p>
            </div>
            <div className="embed-head-side">{headActions}</div>
          </div>
        </header>
      ) : (
        <header className="evo-head">
          <div className="evo-head-main">
            <span className="evo-eyebrow">Evolution · 自我迭代</span>
            <h1>自我迭代</h1>
            <p className="evo-sub">让 StarUp 越用越贴合你的习惯。每一次学习都来自真实任务证据，候选习惯由你决定是否采纳。</p>
          </div>
          <div className="evo-head-actions">{headActions}</div>
        </header>
      )}

      {loading && !overview ? (
        <div className="evo-loading" aria-busy="true" aria-label="正在加载自我迭代数据">
          <div className="evo-skeleton evo-skeleton-metrics" />
          <div className="evo-skeleton evo-skeleton-block" />
          <div className="evo-skeleton evo-skeleton-block" />
        </div>
      ) : error && !overview ? (
        <div className="evo-error" role="alert">
          <CircleAlert size={16} strokeWidth={1.7} aria-hidden />
          <div>
            <strong>自我迭代数据加载失败</strong>
            <p>{error}</p>
          </div>
          <button type="button" className="evo-btn evo-btn-sm" onClick={() => void load(false)}>
            重试
          </button>
        </div>
      ) : (
        <>
          {error && overview && (
            <div className="evo-error evo-error-inline" role="alert">
              <CircleAlert size={14} strokeWidth={1.7} aria-hidden />
              <span>{error}</span>
              <button type="button" className="evo-btn evo-btn-xs" onClick={() => void load(false)}>
                重试
              </button>
            </div>
          )}

          {overview && overall && (
            <section className="evo-overview" aria-label="成长概览">
              <div className="evo-overview-head">
                <div>
                  <h2>成长概览</h2>
                  <p>
                    统计窗口：最近 {overview.samples.windowDays} 天，共分析 {overview.samples.windowTasks} 个近期任务（终态 {overview.samples.terminal} 个
                    {overview.samples.inProgress > 0 ? `，进行中 ${overview.samples.inProgress} 个` : ''}）。一次通过率、返工只统计已验收任务；失败率统计全部终态任务。
                  </p>
                </div>
                <div className="evo-overview-tools">
                  <span className="evo-muted">更新于 {fmtShortTime(overview.generatedAt)}</span>
                  <button type="button" className="evo-icon-btn" title="刷新数据" aria-label="刷新数据" onClick={() => void manualRefresh()}>
                    <RefreshCw size={13} strokeWidth={1.7} aria-hidden className={loading ? 'evo-spin' : undefined} />
                  </button>
                </div>
              </div>

              {overall.sampleCount === 0 ? (
                <div className="evo-empty">
                  <strong>还没有可统计的任务样本</strong>
                  <p>
                    当任务被验收或失败后，这里会显示一次通过率、返工、失败率与每交付任务成本。
                    {overview.samples.inProgress > 0 ? `当前有 ${overview.samples.inProgress} 个任务正在进行，完成后会自动进入统计。` : '先去看板完成一个任务，或让 StarUp 在后续任务里积累数据。'}
                  </p>
                </div>
              ) : (
                <MetricsStrip metrics={overall} />
              )}

              <div className="evo-overview-body">
                <TrendChart trend={trend} />
                <div className="evo-overview-side">
                  {overview.insights.length > 0 ? (
                    <div className="evo-insights-box">
                      <span className="evo-kicker">观察</span>
                      <ul className="evo-insights">
                        {overview.insights.map((ins) => (
                          <li key={ins.id} className={`is-${ins.level}`}>
                            <strong>{ins.title}</strong>
                            <span>{ins.detail}</span>
                          </li>
                        ))}
                      </ul>
                    </div>
                  ) : (
                    <div className="evo-insights-box evo-insights-empty">
                      <span className="evo-kicker">观察</span>
                      <p className="evo-muted">当前数据没有暴露出明显的改进或风险信号。</p>
                    </div>
                  )}
                  {overview.insights.length === 0 && overall.sampleCount > 0 && (
                    <p className="evo-muted evo-insight-foot">
                      最近成本 {fmtCost(overall.avgCostPerDelivered)} / 交付任务{overall.avgTokensPerDelivered !== null ? ` · 约 ${fmtTokens(overall.avgTokensPerDelivered)} tokens` : ''}
                      {overall.avgReworks !== null ? ` · 平均返工 ${fmtNum(overall.avgReworks)} 次` : ''}。
                    </p>
                  )}
                </div>
              </div>
            </section>
          )}

          <nav className="evo-tabs" role="tablist" aria-label="自我迭代分区">
            {TABS.map((t) => {
              const selected = tab === t.key;
              return (
                <button
                  key={t.key}
                  type="button"
                  role="tab"
                  id={`evo-tab-${t.key}`}
                  aria-selected={selected}
                  aria-controls={`evo-panel-${t.key}`}
                  className={`evo-tab ${selected ? 'is-active' : ''}`}
                  onClick={() => setTab(t.key)}
                >
                  <span className="evo-tab-label">
                    {t.label}
                    {t.key === 'habits' && (activePrefCount > 0 || candidateCount > 0) && (
                      <span className="evo-tab-count" title={`${activePrefCount} 条生效${candidateCount > 0 ? `，${candidateCount} 条待采纳` : ''}`}>
                        {activePrefCount}
                        {candidateCount > 0 ? ` + ${candidateCount}` : ''}
                      </span>
                    )}
                  </span>
                  <span className="evo-tab-hint">{t.hint}</span>
                </button>
              );
            })}
          </nav>

          <div className="evo-tabpanel" role="tabpanel" id={`evo-panel-${tab}`} aria-labelledby={`evo-tab-${tab}`}>
            {tab === 'habits' &&
              (overview ? (
                <EvolutionHabits overview={overview} reload={load} toast={toast} />
              ) : (
                <div className="evo-empty">
                  <strong>习惯档案暂不可用</strong>
                  <p>数据尚未加载成功，请点击上方重试。</p>
                </div>
              ))}
            {tab === 'source' && <EvolutionSource toast={toast} refreshKey={sourceRefreshKey} onChanged={() => void load(true)} />}
          </div>
        </>
      )}
    </div>
  );
}
