import { useCallback, useEffect, useState } from 'react';
import '../styles/ops.css';
import {
  Activity,
  BadgeCheck,
  Check,
  CheckCircle2,
  CircleAlert,
  CircleDot,
  Copy,
  ExternalLink,
  Flag,
  GitBranch,
  History,
  Lightbulb,
  RefreshCw,
  Rocket,
  ShieldCheck,
  Sparkles,
  Target,
  Wrench,
  XCircle,
} from 'lucide-react';
import { api, errMsg } from '../api';
import type { SelfIterationSuggestion, SelfIterationStatus, Workspace } from '../types';
import { Badge, Button, Field, Select, Switch, EmptyState } from '../components/ui';
import { useToast } from '../components/ToastProvider';
import { useInvalidate } from '../lib/events';
import { cx } from '../lib/cx';
import { copyText } from '../lib/clipboard';
import { navigate } from '../router';

const CATEGORY_LABEL: Record<string, string> = {
  reliability: '可靠性',
  throughput: '效率',
  experience: '体验',
  quality: '质量',
  operations: '运营',
};
const PRIORITY_LABEL: Record<string, string> = { high: '高优先', medium: '中优先', low: '低优先' };
const PRIORITY_VARIANT: Record<string, 'danger' | 'warn' | 'neutral'> = { high: 'danger', medium: 'warn', low: 'neutral' };

export function SelfIterationPage() {
  const toast = useToast();
  const [status, setStatus] = useState<SelfIterationStatus | null>(null);
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sourceId, setSourceId] = useState('');
  const [autoSuggest, setAutoSuggest] = useState(true);
  const [saving, setSaving] = useState(false);
  const [busySuggestion, setBusySuggestion] = useState<string | null>(null);

  const load = useCallback(async (silent = false) => {
    try {
      if (!silent) setLoading(true);
      const [st, ws] = await Promise.all([api.getSelfIteration(), api.getWorkspaces()]);
      setStatus(st);
      setSourceId(st.settings.sourceWorkspaceId || '');
      setAutoSuggest(st.settings.autoSuggest);
      setWorkspaces(ws.workspaces || []);
      setError(null);
    } catch (e) {
      if (!silent) setError(errMsg(e, '加载自迭代中心失败'));
    } finally {
      if (!silent) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load(false);
  }, [load]);

  useInvalidate(['self-iteration', 'tasks', 'workflow', 'settings', 'workspaces'], () => void load(true));

  const refresh = async () => {
    setRefreshing(true);
    await load(true);
    setRefreshing(false);
  };

  const saveSettings = async (patch: { sourceWorkspaceId?: string | null; autoSuggest?: boolean }) => {
    setSaving(true);
    try {
      const st = await api.putSelfIterationSettings(patch);
      setStatus(st);
      setSourceId(st.settings.sourceWorkspaceId || '');
      setAutoSuggest(st.settings.autoSuggest);
      toast.success('自迭代设置已保存');
    } catch (e) {
      toast.error(errMsg(e, '保存自迭代设置失败'));
      await load(true);
    } finally {
      setSaving(false);
    }
  };

  const convert = async (suggestion: SelfIterationSuggestion) => {
    setBusySuggestion(suggestion.id);
    try {
      const res = await api.createTaskFromSuggestion(suggestion.id);
      setStatus(res.status);
      toast.success('已转成自迭代任务，正在打开任务主页');
      navigate(`/tasks/${res.task.id}`);
    } catch (e) {
      toast.error(errMsg(e, '转换失败'));
    } finally {
      setBusySuggestion(null);
    }
  };

  const copy = async (text: string, label: string) => {
    const ok = await copyText(text);
    if (ok) toast.success(`${label} 已复制`);
    else toast.error('复制失败，请手动选择文本');
  };

  const readyCount = status?.loop.filter((l) => l.ready).length ?? 0;
  const loopTotal = status?.loop.length ?? 0;
  const suggestionCount = status?.suggestions.length ?? 0;

  return (
    <div className="iter-page">
      <header className="iter-head">
        <div>
          <div className="iter-eyebrow"><RefreshCw size={13} /> 自迭代中心 · 让 StarUp 在护栏内改进自己</div>
          <h1>自迭代</h1>
          <p>把它绑定到 StarUp 自己的源码仓库，它会根据真实运行数据提出改进建议。每条建议都能一键转成普通开发任务：走计划确认、只读验证、人工验收、检查点和 Git，而不是让 AI 直接改正在运行的自己。</p>
        </div>
        <div className="iter-head-actions">
          <Button variant="ghost" size="sm" icon={<RefreshCw size={13} className={cx(refreshing && 'spin')} />} onClick={() => void refresh()}>
            刷新分析
          </Button>
          <Button variant="primary" size="sm" icon={<Lightbulb size={14} />} onClick={() => navigate('/board')}>
            去看板安排任务
          </Button>
        </div>
      </header>

      {error && (
        <div className="ov-error" role="alert">
          {error}
          <button type="button" onClick={() => void load(false)}>重试</button>
        </div>
      )}

      {loading && !status ? (
        <div className="ov-loading">正在分析自迭代就绪状态…</div>
      ) : status && (
        <>
          <section className="iter-stats" aria-label="自迭代概览">
            <div className="iter-stat">
              <span>闭环就绪度</span>
              <strong>{readyCount}<small> / {loopTotal}</small></strong>
              <em>{readyCount === loopTotal ? '全部能力就绪' : `还有 ${loopTotal - readyCount} 项待补`}</em>
            </div>
            <div className="iter-stat is-accent"><span>本次可执行建议</span><strong>{suggestionCount}</strong><em>{status.settings.autoSuggest ? '由运行数据确定性生成' : '自动建议已关闭'}</em></div>
            <div className="iter-stat"><span>已交付任务</span><strong>{status.stats.delivered}</strong><em>共 {status.stats.tasks} 个任务</em></div>
            <div className="iter-stat"><span>团队记忆</span><strong>{status.stats.memories}</strong><em>可复用约定与经验</em></div>
            <div className="iter-stat"><span>可用模型接入</span><strong>{status.stats.enabledProviders}</strong><em>运行版本 v{status.runtimeVersion}</em></div>
          </section>

          <div className="iter-layout">
            <div className="iter-main">
              <section className="iter-card">
                <div className="iter-card-head">
                  <div className="iter-card-icon is-violet"><RefreshCw size={16} /></div>
                  <div>
                    <h2>自迭代闭环</h2>
                    <p>从「知道自己是谁」到「安全发布」，缺哪一步一眼看见；未就绪项会直接出现在下方改进建议里。</p>
                  </div>
                  <Badge variant={readyCount === loopTotal ? 'success' : 'warn'}>{readyCount} / {loopTotal} 就绪</Badge>
                </div>
                <div className="iter-loop">
                  {status.loop.map((step, i) => (
                    <div key={step.key} className={cx('iter-loop-step', step.ready ? 'is-ready' : 'is-gap')}>
                      <div className="iter-loop-index">{step.ready ? <Check size={13} /> : <CircleDot size={13} />}</div>
                      <div className="iter-loop-body">
                        <div className="iter-loop-title">
                          <span className="iter-loop-seq">{String(i + 1).padStart(2, '0')}</span>
                          <strong>{step.title}</strong>
                          <Badge variant={step.ready ? 'success' : 'warn'}>{step.ready ? '已就绪' : '待补齐'}</Badge>
                        </div>
                        <p>{step.detail}</p>
                      </div>
                    </div>
                  ))}
                </div>
              </section>

              <section className="iter-card">
                <div className="iter-card-head">
                  <div className="iter-card-icon"><Lightbulb size={16} /></div>
                  <div>
                    <h2>改进建议</h2>
                    <p>每一条都带证据、改动方向和验收标准。转成任务后不会直接改线上实例，仍需你确认计划并验收。</p>
                  </div>
                  <Badge variant="outline">{suggestionCount} 条</Badge>
                </div>
                {!status.settings.autoSuggest ? (
                  <EmptyState
                    icon={<Lightbulb size={22} />}
                    title="自动建议已关闭"
                    description="打开「自动建议」后，会根据真实任务数据、失败模式与成本重新生成本次建议。"
                    compact
                  />
                ) : status.suggestions.length === 0 ? (
                  <EmptyState
                    icon={<CheckCircle2 size={22} />}
                    title="暂时没有需要优先处理的问题"
                    description="当前运行数据里没有触发建议的明确信号。继续积累任务后刷新分析。"
                    compact
                  />
                ) : (
                  <div className="iter-suggestions">
                    {status.suggestions.map((s) => (
                      <article key={s.id} className="iter-suggestion">
                        <div className="iter-suggestion-head">
                          <div className="iter-suggestion-badges">
                            <Badge variant={PRIORITY_VARIANT[s.priority] || 'neutral'} dot>{PRIORITY_LABEL[s.priority] || s.priority}</Badge>
                            <Badge variant="purple">{CATEGORY_LABEL[s.category] || s.category}</Badge>
                          </div>
                          <h3>{s.title}</h3>
                          <p>{s.detail}</p>
                        </div>
                        <div className="iter-suggestion-evidence">
                          <div><span><Activity size={12} /> 证据</span><p>{s.evidence}</p></div>
                          <div><span><Wrench size={12} /> 改动方向</span><p>{s.proposedChange}</p></div>
                          <div><span><Flag size={12} /> 验收标准</span><p>{s.acceptance}</p></div>
                        </div>
                        <div className="iter-suggestion-foot">
                          <span className="iter-suggestion-hint">转成的任务将自动定位到当前源码工作区</span>
                          <Button
                            variant="primary"
                            size="sm"
                            icon={<Sparkles size={13} />}
                            loading={busySuggestion === s.id}
                            onClick={() => void convert(s)}
                          >
                            转成开发任务
                          </Button>
                        </div>
                      </article>
                    ))}
                  </div>
                )}
              </section>

              <section className="iter-card">
                <div className="iter-card-head">
                  <div className="iter-card-icon is-warn"><History size={16} /></div>
                  <div>
                    <h2>发布与失败恢复</h2>
                    <p>自迭代改动先构建、在新实例验收，再替换正在运行的实例；任何一步不通过都不合并、不推送。</p>
                  </div>
                  <Badge variant="warn">需要重启实例</Badge>
                </div>
                <ol className="iter-deploy-steps">
                  {status.deploy.commands.map((cmd, i) => (
                    <li key={cmd.label}>
                      <div className="iter-deploy-label"><span>{i + 1}</span><strong>{cmd.label}</strong><em>{cmd.description}</em></div>
                      <div className="iter-command">
                        <code>{cmd.command}</code>
                        <button type="button" onClick={() => void copy(cmd.command, cmd.label)} aria-label={`复制${cmd.label}命令`}><Copy size={13} /></button>
                      </div>
                    </li>
                  ))}
                </ol>
                <div className="iter-rollback">
                  <div className="iter-rollback-title"><ShieldCheck size={14} /> 失败时怎么退回来</div>
                  <p>{status.deploy.rollback}</p>
                </div>
                <ul className="iter-caveats">
                  {status.deploy.caveats.map((c, i) => <li key={i}><CircleAlert size={13} /> {c}</li>)}
                </ul>
              </section>
            </div>

            <aside className="iter-side">
              <section className="iter-card iter-source-card">
                <div className="iter-card-head">
                  <div className="iter-card-icon"><GitBranch size={16} /></div>
                  <div>
                    <h2>源码绑定</h2>
                    <p>指向需要被迭代的 StarUp 仓库；建议只会转到这个工作区。</p>
                  </div>
                </div>
                <div className="iter-source-current">
                  <div className="iter-source-line">
                    <span>运行版本</span><Badge variant="accent" mono>v{status.runtimeVersion}</Badge>
                  </div>
                  <div className="iter-source-line">
                    <span>源码仓库</span>
                    <strong>{status.source.workspaceName || '尚未绑定'}</strong>
                  </div>
                  {status.source.workspaceId && (
                    <>
                      <div className="iter-source-path mono" title={status.source.path || ''}>{status.source.path}</div>
                      <div className="iter-source-badges">
                        {status.source.isStarUpRepo && <Badge variant="success" icon={<BadgeCheck size={11} />}>StarUp 仓库 v{status.source.repoVersion || '?'}</Badge>}
                        {status.source.branch && <Badge variant="outline" mono>{status.source.branch}</Badge>}
                        {status.source.dirtyFiles !== null && (
                          <Badge variant={status.source.dirtyFiles > 0 ? 'warn' : 'success'}>
                            {status.source.dirtyFiles > 0 ? `${status.source.dirtyFiles} 个未提交改动` : '工作区干净'}
                          </Badge>
                        )}
                      </div>
                      <p className="iter-source-note">{status.source.note}</p>
                    </>
                  )}
                </div>
                <Field label="绑定到源码工作区" hint="建议选择已提交、工作区干净的 StarUp 源码仓库；运行版与开发版分开更安全。">
                  <Select
                    value={sourceId}
                    disabled={saving}
                    onChange={(e) => {
                      const next = e.target.value;
                      setSourceId(next);
                      void saveSettings({ sourceWorkspaceId: next || null });
                    }}
                  >
                    <option value="">不绑定源码工作区</option>
                    {workspaces.map((w) => <option key={w.id} value={w.id}>{w.name} · {w.path}</option>)}
                  </Select>
                </Field>
                <label className="iter-switch-row">
                  <Switch
                    checked={autoSuggest}
                    disabled={saving}
                    onChange={(v) => {
                      setAutoSuggest(v);
                      void saveSettings({ autoSuggest: v });
                    }}
                    label="自动建议"
                  />
                  <div>
                    <strong>自动建议</strong>
                    <span>根据任务一次验收通过率、返工、失败与成本账本等运行数据，自动计算改进建议。</span>
                  </div>
                </label>
              </section>

              <section className="iter-card iter-readiness">
                <div className="iter-card-head">
                  <div className="iter-card-icon is-ok"><Target size={16} /></div>
                  <div>
                    <h2>就绪检查</h2>
                    <p>这些是绑定时必须确认的前提条件。</p>
                  </div>
                </div>
                <ul className="iter-checks">
                  {status.readiness.map((check) => (
                    <li key={check.id} className={`is-${check.status}`}>
                      <span className="iter-check-icon">
                        {check.status === 'pass' ? <CheckCircle2 size={15} /> : check.status === 'warn' ? <CircleAlert size={15} /> : <XCircle size={15} />}
                      </span>
                      <div><strong>{check.label}</strong><p>{check.detail}</p></div>
                    </li>
                  ))}
                </ul>
              </section>

              <section className="iter-card iter-why">
                <div className="iter-why-title"><CircleAlert size={14} /> 为什么不直接改自己</div>
                <p>正在运行的实例如果一边执行任务一边改自己的代码与数据，很容易把错误带进下一次启动。所以这里采用更稳的方式：<strong>建议 → 普通任务 → 计划确认 → 独立验证 → 你验收 → 检查点/回滚 → 你决定发布</strong>。</p>
                <button type="button" className="iter-link" onClick={() => navigate('/night')}><Rocket size={13} /> 想把自迭代任务放到晚上跑？去夜航 <ExternalLink size={12} /></button>
              </section>
            </aside>
          </div>
        </>
      )}
    </div>
  );
}
