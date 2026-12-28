import { useCallback, useEffect, useState } from 'react';
import '../styles/insights.css';
import { Activity, AlertTriangle, BarChart3, Brain, Coins, Download, RefreshCw, Shield, ShieldAlert, TrendingDown, Zap } from 'lucide-react';
import { api, errMsg } from '../api';
import type { CostReport, UsageSummary } from '../types';
import { Button, EmptyState } from '../components/ui';
import { cx } from '../lib/cx';
import { pricingSourceLabel } from '../lib/modelCatalog';
import { navigate } from '../router';

const SOURCE_LABEL: Record<string, string> = {
  chat: '对话', agent: 'Agent', task: '看板任务', step: '任务步骤', verify: '验证者', plan: '总控规划',
  compact: '上下文压缩', memory: '记忆提炼', commit: '提交信息起草', title: '标题生成', test: '连通测试', delegation: '只读子代理',
  other: '其它',
};

function fmt(n: number): string {
  if (!Number.isFinite(n)) return '0';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 10_000) return `${(n / 1_000).toFixed(1)}K`;
  return Math.round(n).toLocaleString();
}
function money(n: number): string {
  if (!n) return '$0.00';
  if (n < 0.01) return `$${n.toFixed(5)}`;
  return `$${n.toFixed(2)}`;
}

export function UsagePage() {
  const [days, setDays] = useState(30);
  const [data, setData] = useState<UsageSummary | null>(null);
  const [cost, setCost] = useState<CostReport | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async (d: number, silent = false) => {
    try {
      if (!silent) setLoading(true);
      const [res, costRes] = await Promise.all([api.getUsage(d), api.getCostReport(d)]);
      setData(res);
      setCost(costRes);
      setError(null);
    } catch (e) {
      if (!silent) setError(errMsg(e, '加载用量数据失败'));
    } finally {
      if (!silent) setLoading(false);
    }
  }, []);

  useEffect(() => { void load(days, false); }, [days, load]);

  const refresh = async () => {
    setRefreshing(true);
    await load(days, true);
    setRefreshing(false);
  };

  const t = data?.totals;
  const maxDay = Math.max(1, ...(data?.byDay.map((d) => d.totalTokens) ?? [0]));
  const cacheRate = t && t.promptTokens > 0 ? Math.round((t.cachedTokens / t.promptTokens) * 100) : 0;
  const pricingRows = cost?.byPricingSource.filter((p) => p.calls > 0) ?? [];

  return (
    <div className="ins-page">
      <header className="ins-head">
        <div>
          <div className="ins-eyebrow"><BarChart3 size={13} /> 模型调用账本 · 本地估算</div>
          <h1>用量与成本</h1>
          <p>每一次模型调用（对话、规划、执行、验证、压缩、记忆提炼）都会记账。成本优先按随包内置模型目录自动计价，手动填写的参考价优先覆盖；目录未收录且未填价的调用明确记为「未定价」，不猜价。实际账单以供应商为准。</p>
        </div>
        <div className="ins-head-actions">
          <div className="ins-range" role="group" aria-label="统计区间">
            {[7, 30, 90].map((d) => (
              <button key={d} type="button" className={cx('ins-range-btn', days === d && 'is-active')} onClick={() => setDays(d)}>
                {d} 天
              </button>
            ))}
          </div>
          <Button variant="ghost" size="sm" icon={<RefreshCw size={13} className={cx(refreshing && 'spin')} />} onClick={() => void refresh()}>
            刷新
          </Button>
        </div>
      </header>

      {error && (
        <div className="ov-error" role="alert">
          {error}
          <button type="button" onClick={() => void load(days)}>重试</button>
        </div>
      )}

      {loading && !data ? (
        <div className="ov-loading">正在汇总用量…</div>
      ) : !data || !t ? null : (
        <>
          <section className="ins-stats ins-stats-5" aria-label="用量概览">
            <div className="ins-stat ins-stat-accent">
              <span className="ins-stat-label"><Zap size={12} /> 今日调用</span>
              <strong>{data.today.calls}</strong>
              <span className="ins-stat-sub">{fmt(data.today.totalTokens)} tokens · 估算 {money(data.today.costUsd)}</span>
            </div>
            <div className="ins-stat">
              <span className="ins-stat-label"><Activity size={12} /> 近 {data.days} 天调用</span>
              <strong>{t.calls}</strong>
              <span className="ins-stat-sub">输入 {fmt(t.promptTokens)} · 输出 {fmt(t.completionTokens)}</span>
            </div>
            <div className="ins-stat">
              <span className="ins-stat-label"><Coins size={12} /> 估算成本</span>
              <strong>{money(t.costUsd)}</strong>
              <span className="ins-stat-sub">{t.pricedCalls} 次已定价{t.unpricedCalls > 0 ? ` · ${t.unpricedCalls} 次未定价` : ''}</span>
              {pricingRows.length > 0 && (
                <span className="ins-stat-sub ins-pricing-line">{pricingRows.map((p) => `${pricingSourceLabel(p.source)} ${p.calls} 次`).join(' · ')}</span>
              )}
            </div>
            <div className="ins-stat">
              <span className="ins-stat-label"><TrendingDown size={12} /> 缓存命中</span>
              <strong>{cacheRate}%</strong>
              <span className="ins-stat-sub">{fmt(t.cachedTokens)} cached tokens · 推理 {fmt(t.reasoningTokens)}</span>
            </div>
            <div className="ins-stat">
              <span className="ins-stat-label"><Brain size={12} /> 记忆与压缩节省</span>
              <strong>{fmt(data.savings.tokensSaved)}</strong>
              <span className="ins-stat-sub">压缩 {data.savings.compactions} 次 · 记忆 {data.savings.memories} 条 / 引用 {data.savings.memoryUses} 次</span>
            </div>
          </section>

          {cost && (cost.totals.calls > 0 || cost.byTask.length > 0) && (
            <section className="ins-card ins-cost-card" aria-label="成本归因与预算预警">
              <div className="ins-card-head">
                <div>
                  <h2><ShieldAlert size={14} /> 成本归因与预算预警</h2>
                  <p>近 {cost.days} 天成本按任务、Agent 与模型归因；任务预算为累计口径，未定价调用不计入估算成本，但会单独提示。价格来源：自动目录 / 手动覆盖 / 未定价。</p>
                </div>
                <div className="ins-cost-head-actions">
                  <span className="ins-cost-total mono">{money(cost.totals.costUsd)}</span>
                  {pricingRows.length > 0 && (
                    <div className="ins-pricing-sources" role="list" aria-label="计价来源分布">
                      {pricingRows.map((p) => (
                        <span
                          key={p.source}
                          role="listitem"
                          className={cx('ins-pricing-chip', `is-${p.source}`)}
                          title={`${p.calls} 次调用 · 估算 ${money(p.costUsd)} · 占成本 ${(p.costShare * 100).toFixed(1)}%${p.unpricedCalls > 0 ? ` · ${p.unpricedCalls} 次未定价` : ''}`}
                        >
                          {pricingSourceLabel(p.source)} {p.calls} 次
                          {p.source !== 'unknown' && p.costUsd > 0 ? ` · ${money(p.costUsd)}` : ''}
                        </span>
                      ))}
                    </div>
                  )}
                  <div className="ins-cost-exports">
                    <a
                      className="ins-cost-export"
                      href={api.costReportExportUrl(cost.days, 'markdown', false)}
                      title="导出当前区间的 Markdown 成本摘要（含任务标题）"
                    >
                      <Download size={12} /> Markdown
                    </a>
                    <a
                      className="ins-cost-export"
                      href={api.costReportExportUrl(cost.days, 'markdown', true)}
                      title="隐藏任务与 Agent 名称，只保留用量与成本"
                    >
                      <Shield size={12} /> 脱敏摘要
                    </a>
                    <a
                      className="ins-cost-export"
                      href={api.costReportExportUrl(cost.days, 'csv', true)}
                      title="按任务导出脱敏 CSV，可用表格软件打开"
                    >
                      <Shield size={12} /> 脱敏 CSV
                    </a>
                  </div>
                </div>
              </div>

              {cost.alerts.length > 0 && (
                <div className="ins-cost-alerts" role="list">
                  {cost.alerts.slice(0, 6).map((a, i) => (
                    <div key={`${a.kind}-${i}`} className={cx('ins-cost-alert', `is-${a.kind}`)} role="listitem">
                      <AlertTriangle size={13} />
                      <div>
                        <strong>{a.title}</strong>
                        <span>{a.detail}</span>
                      </div>
                    </div>
                  ))}
                </div>
              )}

              <div className="ins-cost-grid">
                <div className="ins-cost-block ins-cost-block-wide">
                  <h3>按任务</h3>
                  {cost.byTask.length === 0 ? (
                    <div className="ins-hint">本周期没有任务级调用。</div>
                  ) : (
                    <div className="ins-table-wrap">
                      <table className="ins-table">
                        <thead>
                          <tr><th>任务</th><th>阶段</th><th className="num">调用</th><th className="num">Tokens</th><th className="num">估算成本</th><th>预算</th></tr>
                        </thead>
                        <tbody>
                          {cost.byTask.slice(0, 8).map((t) => (
                            <tr key={t.taskId} className="ins-cost-row" onClick={() => navigate(`/tasks/${encodeURIComponent(t.taskId)}`)}>
                              <td><strong className="ins-cost-task-title" title={t.title}>{t.title}</strong><span className="ins-table-sub">#{t.taskId.slice(0, 8)}</span></td>
                              <td>{t.phaseLabel}</td>
                              <td className="num">{t.calls}{t.unpricedCalls > 0 ? ` (${t.unpricedCalls} 未定价)` : ''}</td>
                              <td className="num">{fmt(t.totalTokens)}</td>
                              <td className="num">{money(t.costUsd)}</td>
                              <td>
                                {t.budget?.configured ? (
                                  <span className={cx('ins-cost-pill', t.budget.exceeded ? 'is-exceeded' : t.budget.near ? 'is-near' : 'is-ok')}>
                                    {t.budget.exceeded ? '已超预算' : t.budget.near ? '接近上限' : '预算内'}
                                    {t.budget.maxCostUsd > 0 ? ` · ${Math.round((t.budget.costRatio ?? 0) * 100)}%` : ''}
                                  </span>
                                ) : (
                                  <span className="ins-cost-pill is-none">未设预算</span>
                                )}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>

                <div className="ins-cost-block">
                  <h3>按 Agent</h3>
                  {cost.byAgent.filter((a) => a.calls > 0).length === 0 ? (
                    <div className="ins-hint">本周期没有 Agent 调用。</div>
                  ) : (
                    <div className="ins-table-wrap">
                      <table className="ins-table">
                        <thead><tr><th>Agent</th><th className="num">调用</th><th className="num">成本</th><th className="num">占比</th></tr></thead>
                        <tbody>
                          {cost.byAgent.filter((a) => a.calls > 0).slice(0, 6).map((a) => (
                            <tr key={a.agentId ?? 'unassigned'}>
                              <td>{a.name}{a.calls > 0 && !a.enabled && a.agentId ? <span className="ins-table-sub">已停用</span> : null}</td>
                              <td className="num">{a.calls}{a.unpricedCalls > 0 ? ` · ${a.unpricedCalls} 未定价` : ''}</td>
                              <td className="num">{money(a.costUsd)}</td>
                              <td className="num">{Math.round(a.costShare * 100)}%</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>

                <div className="ins-cost-block">
                  <h3>按模型</h3>
                  {cost.byModel.length === 0 ? (
                    <div className="ins-hint">本周期没有模型调用。</div>
                  ) : (
                    <div className="ins-table-wrap">
                      <table className="ins-table">
                        <thead><tr><th>模型</th><th className="num">调用</th><th className="num">缓存命中</th><th className="num">成本</th></tr></thead>
                        <tbody>
                          {cost.byModel.slice(0, 6).map((m) => (
                            <tr key={`${m.provider}-${m.model}`}>
                              <td><span className="mono">{m.model}</span><span className="ins-table-sub">{m.provider}</span></td>
                              <td className="num">{m.calls}{m.unpricedCalls > 0 ? ` · ${m.unpricedCalls} 未定价` : ''}</td>
                              <td className="num">{m.promptTokens > 0 ? `${Math.round(m.cacheRate * 100)}%` : '—'}</td>
                              <td className="num">
                                {money(m.costUsd)}
                                <span className="ins-table-sub">{pricingSourceLabel(m.pricingSource)}</span>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>
              </div>

              <div className="ins-usage-note">
                {cost.totals.untrackedCalls > 0 && `未归属任务的调用 ${cost.totals.untrackedCalls} 次（${money(cost.totals.costUntrackedUsd)}），仍计入总成本；`}
                {cost.totals.unpricedCalls > 0 && `未定价调用 ${cost.totals.unpricedCalls} 次，实际成本可能高于当前估算；`}
                预算统计为任务累计口径，可能包含本周期之前的调用；金额均为本地估算，实际账单以供应商为准。
                「自动目录」来自随包内置模型目录快照，可在模型配置中手动覆盖；「未定价」表示目录与手填价均缺失，成本不会按 0 猜测。
              </div>
            </section>
          )}

          {t.calls === 0 ? (
            <EmptyState
              icon={<BarChart3 size={22} />}
              title="还没有模型调用记录"
              description={`近 ${data.days} 天没有产生模型调用。去对话页发一条消息，或到看板创建任务，调用后这里会自动出现账本与成本估算。`}
            />
          ) : (
            <div className="ins-usage-grid">
              <section className="ins-card ins-usage-chart-card">
                <div className="ins-card-head">
                  <div>
                    <h2>每日 token 用量</h2>
                    <p>按自然日汇总输入、输出与推理 tokens，悬停柱体查看当日明细。</p>
                  </div>
                </div>
                <div className="ins-bars" role="img" aria-label="每日 token 用量柱状图">
                  {data.byDay.map((d) => {
                    const h = Math.max(3, Math.round((d.totalTokens / maxDay) * 100));
                    const dayLabel = d.day.slice(5);
                    return (
                      <div key={d.day} className="ins-bar-col" title={`${d.day}\n调用 ${d.calls} 次\n输入 ${fmt(d.promptTokens)} · 输出 ${fmt(d.completionTokens)}\n合计 ${fmt(d.totalTokens)} tokens · ${money(d.costUsd)}`}>
                        <div className="ins-bar-track">
                          <div className={cx('ins-bar-fill', d.totalTokens === 0 && 'is-zero')} style={{ height: `${h}%` }}>
                            {d.totalTokens > 0 && <span>{fmt(d.totalTokens)}</span>}
                          </div>
                        </div>
                        <span className="ins-bar-label">{dayLabel}</span>
                      </div>
                    );
                  })}
                </div>
              </section>

              <section className="ins-card ins-usage-side">
                <div className="ins-card-head">
                  <div>
                    <h2>调用来源</h2>
                    <p>token 花在哪些环节上。</p>
                  </div>
                </div>
                <div className="ins-source-list">
                  {data.bySource.length === 0 && <div className="ins-hint">暂无来源数据</div>}
                  {data.bySource.map((s) => {
                    const pct = t.totalTokens > 0 ? Math.round((s.totalTokens / t.totalTokens) * 100) : 0;
                    return (
                      <div key={s.source} className="ins-source-row">
                        <div className="ins-source-top">
                          <span>{SOURCE_LABEL[s.source] ?? s.source}</span>
                          <span className="mono">{fmt(s.totalTokens)} · {pct}% · {money(s.costUsd)}</span>
                        </div>
                        <div className="ins-source-bar"><span style={{ width: `${Math.max(2, pct)}%` }} /></div>
                      </div>
                    );
                  })}
                </div>
                <div className="ins-usage-note">
                   价格优先采用手动填写的参考价，其次采用随包内置模型目录自动价；两者都缺失的调用记为未定价、不计入估算成本，可在「设置 → 模型与 Agent → 模型」补充参考价或从厂商同步模型目录。
                </div>
              </section>

              <section className="ins-card ins-usage-table-card">
                <div className="ins-card-head">
                  <div>
                    <h2>按模型统计</h2>
                    <p>近 {data.days} 天各供应商与模型的使用明细，含计价来源与缓存写 tokens。</p>
                  </div>
                </div>
                <div className="ins-table-wrap">
                  <table className="ins-table">
                    <thead>
                      <tr><th>供应商 / 模型</th><th className="num">调用</th><th className="num">输入</th><th className="num">输出</th><th className="num">合计</th><th>计价来源</th><th className="num">估算成本</th></tr>
                    </thead>
                    <tbody>
                      {data.byModel.map((m) => (
                        <tr key={`${m.provider}-${m.model}`}>
                          <td><span className="mono">{m.model}</span><span className="ins-table-sub">{m.provider}</span></td>
                          <td className="num">{m.calls}</td>
                          <td className="num">{fmt(m.promptTokens)}</td>
                          <td className="num">{fmt(m.completionTokens)}</td>
                          <td className="num">{fmt(m.totalTokens)}</td>
                          <td><span className={cx('ins-pricing-chip', `is-${m.pricingSource ?? 'unknown'}`)}>{pricingSourceLabel(m.pricingSource)}</span></td>
                          <td className="num">{money(m.costUsd)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </section>

              <section className="ins-card ins-usage-table-card">
                <div className="ins-card-head">
                  <div>
                    <h2>最近调用</h2>
                    <p>最近 {Math.min(data.recent.length, 20)} 条模型调用账本，按时间倒序。</p>
                  </div>
                </div>
                <div className="ins-table-wrap">
                  <table className="ins-table">
                    <thead>
                      <tr><th>时间</th><th>模型</th><th>来源</th><th>协议</th><th className="num">输入 / 输出</th><th className="num">缓存</th><th className="num">成本</th></tr>
                    </thead>
                    <tbody>
                      {data.recent.slice(0, 20).map((r) => (
                        <tr key={r.id}>
                          <td className="mono ins-nowrap">{new Date(r.createdAt).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false })}</td>
                          <td><span className="mono">{r.model}</span><span className="ins-table-sub">{r.provider}</span></td>
                          <td>{SOURCE_LABEL[r.source] ?? r.source}</td>
                          <td className="mono ins-table-dim">{r.protocol}</td>
                          <td className="num">{fmt(r.promptTokens)} / {fmt(r.completionTokens)}</td>
                          <td className="num">
                            {r.cachedTokens ? fmt(r.cachedTokens) : '—'}
                            {r.cacheWriteTokens ? <span className="ins-table-sub">写 {fmt(r.cacheWriteTokens)}</span> : null}
                          </td>
                          <td className="num">
                            {r.priced ? money(r.costUsd) : <span className="ins-table-dim">未定价</span>}
                            <span className="ins-table-sub">{pricingSourceLabel(r.pricingSource)}</span>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </section>
            </div>
          )}
        </>
      )}
    </div>
  );
}
