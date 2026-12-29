import { useCallback, useEffect, useState } from 'react';
import {
  ArrowUpRight,
  Check,
  CircleAlert,
  CircleDot,
  Copy,
  ExternalLink,
  GitBranch,
  Lightbulb,
  RefreshCw,
  Rocket,
  ShieldCheck,
} from 'lucide-react';
import { api, errMsg } from '../../api';
import type { SelfIterationSuggestion, SelfIterationStatus, Workspace } from '../../types';
import { Chip, fmtShortTime } from './shared';
import { copyText } from '../../lib/clipboard';
import { navigate } from '../../router';

interface ToastLike {
  success: (message: string) => void;
  error: (message: string) => void;
}

interface Props {
  toast: ToastLike;
  /** 父级收到失效事件或点击刷新时递增，用来触发重新取数（不重复轮询）。 */
  refreshKey: number;
  onChanged?: () => void;
}

const CATEGORY_LABEL: Record<string, string> = {
  reliability: '可靠性',
  throughput: '效率',
  experience: '体验',
  quality: '质量',
  operations: '运营',
};
const PRIORITY_LABEL: Record<string, string> = { high: '高优先', medium: '中优先', low: '低优先' };

export function EvolutionSource({ toast, refreshKey, onChanged }: Props) {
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
      if (!silent) setError(errMsg(e, '加载源码自迭代状态失败'));
    } finally {
      if (!silent) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load(false);
  }, [load, refreshKey]);

  const refresh = async () => {
    setRefreshing(true);
    await load(true);
    setRefreshing(false);
    onChanged?.();
  };

  const saveSettings = async (patch: { sourceWorkspaceId?: string | null; autoSuggest?: boolean }) => {
    setSaving(true);
    try {
      const st = await api.putSelfIterationSettings(patch);
      setStatus(st);
      setSourceId(st.settings.sourceWorkspaceId || '');
      setAutoSuggest(st.settings.autoSuggest);
      toast.success('源码自迭代设置已保存');
    } catch (e) {
      toast.error(errMsg(e, '保存源码自迭代设置失败'));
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

  if (loading && !status) {
    return (
      <section className="evo-panel" aria-label="源码进化">
        <div className="evo-skeleton evo-skeleton-title" />
        <div className="evo-skeleton evo-skeleton-line" />
        <div className="evo-skeleton evo-skeleton-block" />
        <p className="evo-muted">正在分析源码自迭代就绪状态…</p>
      </section>
    );
  }

  if (error && !status) {
    return (
      <section className="evo-panel" aria-label="源码进化">
        <div className="evo-error" role="alert">
          <CircleAlert size={15} strokeWidth={1.7} aria-hidden />
          <div>
            <strong>源码自迭代状态加载失败</strong>
            <p>{error}</p>
          </div>
          <button type="button" className="evo-btn evo-btn-sm" onClick={() => void load(false)}>
            重试
          </button>
        </div>
      </section>
    );
  }

  if (!status) return null;

  const readyCount = status.loop.filter((l) => l.ready).length;
  const loopTotal = status.loop.length;
  const suggestionCount = status.suggestions.length;

  return (
    <div className="evo-source">
      <section className="evo-panel" aria-label="源码进化">
        <div className="evo-panel-head">
          <div>
            <h2>源码进化</h2>
            <p>
              把 StarUp 绑定到它自己的源码仓库：根据真实运行数据给出改进建议，每条建议都可转成普通开发任务，走计划确认、只读验证、人工验收、检查点与 Git，而不是让 AI 直接改正在运行的自己。它与「我的习惯」「自动调优」并存，是另一条进化路径。
            </p>
          </div>
          <div className="evo-panel-actions">
            <button type="button" className="evo-btn evo-btn-sm" onClick={() => void refresh()}>
              <RefreshCw size={13} strokeWidth={1.7} aria-hidden className={refreshing ? 'evo-spin' : undefined} /> {refreshing ? '分析中…' : '刷新源码分析'}
            </button>
            <button type="button" className="evo-btn evo-btn-sm evo-btn-primary" onClick={() => navigate('/board')}>
              去看板安排任务 <ArrowUpRight size={13} strokeWidth={1.7} aria-hidden />
            </button>
          </div>
        </div>

        <div className="evo-source-stats">
          <div className="evo-source-stat">
            <span>闭环就绪度</span>
            <strong>
              {readyCount}
              <small> / {loopTotal}</small>
            </strong>
            <em>{readyCount === loopTotal ? '全部能力就绪' : `还有 ${loopTotal - readyCount} 项待补`}</em>
          </div>
          <div className="evo-source-stat">
            <span>可执行建议</span>
            <strong>{suggestionCount}</strong>
            <em>{status.settings.autoSuggest ? '由运行数据确定性生成' : '自动建议已关闭'}</em>
          </div>
          <div className="evo-source-stat">
            <span>已交付任务</span>
            <strong>{status.stats.delivered}</strong>
            <em>共 {status.stats.tasks} 个任务</em>
          </div>
          <div className="evo-source-stat">
            <span>团队记忆</span>
            <strong>{status.stats.memories}</strong>
            <em>可复用约定与经验</em>
          </div>
          <div className="evo-source-stat">
            <span>可用模型接入</span>
            <strong>{status.stats.enabledProviders}</strong>
            <em>运行版本 v{status.runtimeVersion}</em>
          </div>
        </div>

        <div className="evo-source-grid">
          <div className="evo-source-main">
            <div className="evo-subhead">
              <h3>自迭代闭环</h3>
              <span>
                {readyCount} / {loopTotal} 就绪
              </span>
            </div>
            <ol className="evo-loop">
              {status.loop.map((step, i) => (
                <li key={step.key} className={`evo-loop-step ${step.ready ? 'is-ready' : 'is-gap'}`}>
                  <span className="evo-loop-index" aria-hidden>
                    {step.ready ? <Check size={12} strokeWidth={2} /> : <CircleDot size={12} strokeWidth={1.8} />}
                  </span>
                  <div className="evo-loop-body">
                    <div className="evo-loop-title">
                      <span className="evo-loop-seq">{String(i + 1).padStart(2, '0')}</span>
                      <strong>{step.title}</strong>
                      <Chip tone={step.ready ? 'ok' : 'warn'}>{step.ready ? '已就绪' : '待补齐'}</Chip>
                    </div>
                    <p>{step.detail}</p>
                  </div>
                </li>
              ))}
            </ol>

            <div className="evo-subhead">
              <h3>改进建议</h3>
              <span>{suggestionCount} 条 · 转成任务后由总控自动推进并等你验收</span>
            </div>
            {!status.settings.autoSuggest ? (
              <div className="evo-empty evo-empty-sm">
                <strong>自动建议已关闭</strong>
                <p>打开右侧「自动建议」后，会根据真实任务数据、失败模式与成本重新生成本次建议。</p>
              </div>
            ) : status.suggestions.length === 0 ? (
              <div className="evo-empty evo-empty-sm">
                <strong>暂时没有需要优先处理的问题</strong>
                <p>当前运行数据里没有触发建议的明确信号。继续积累任务后刷新分析。</p>
              </div>
            ) : (
              <ul className="evo-suggestions">
                {status.suggestions.map((s) => (
                  <li key={s.id} className="evo-suggestion">
                    <div className="evo-pref-title">
                      <Chip tone={s.priority === 'high' ? 'danger' : s.priority === 'medium' ? 'warn' : 'neutral'}>
                        {PRIORITY_LABEL[s.priority] || s.priority}
                      </Chip>
                      <Chip tone="line">{CATEGORY_LABEL[s.category] || s.category}</Chip>
                    </div>
                    <h4>{s.title}</h4>
                    <p className="evo-suggestion-detail">{s.detail}</p>
                    <dl className="evo-suggestion-meta">
                      <div>
                        <dt>证据</dt>
                        <dd>{s.evidence}</dd>
                      </div>
                      <div>
                        <dt>改动方向</dt>
                        <dd>{s.proposedChange}</dd>
                      </div>
                      <div>
                        <dt>验收标准</dt>
                        <dd>{s.acceptance}</dd>
                      </div>
                    </dl>
                    <div className="evo-suggestion-foot">
                      <span className="evo-muted">转成的任务将自动定位到当前源码工作区</span>
                      <button type="button" className="evo-btn evo-btn-primary evo-btn-sm" disabled={busySuggestion === s.id} onClick={() => void convert(s)}>
                        <Lightbulb size={13} strokeWidth={1.7} aria-hidden /> {busySuggestion === s.id ? '转换中…' : '转成开发任务'}
                      </button>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </div>

          <aside className="evo-source-side">
            <div className="evo-side-block">
              <div className="evo-side-title">
                <GitBranch size={14} strokeWidth={1.7} aria-hidden />
                <h3>源码绑定</h3>
              </div>
              <p className="evo-side-desc">指向需要被迭代的 StarUp 仓库；建议只会转到这个工作区。</p>
              <div className="evo-source-current">
                <div className="evo-source-line">
                  <span>运行版本</span>
                  <Chip tone="accent">v{status.runtimeVersion}</Chip>
                </div>
                <div className="evo-source-line">
                  <span>源码仓库</span>
                  <strong>{status.source.workspaceName || '尚未绑定'}</strong>
                </div>
                {status.source.workspaceId && (
                  <>
                    <div className="evo-source-path" title={status.source.path || ''}>
                      {status.source.path}
                    </div>
                    <div className="evo-source-badges">
                      {status.source.isStarUpRepo && <Chip tone="ok">StarUp 仓库 v{status.source.repoVersion || '?'}</Chip>}
                      {status.source.branch && <Chip tone="line">{status.source.branch}</Chip>}
                      {status.source.dirtyFiles !== null && (
                        <Chip tone={status.source.dirtyFiles > 0 ? 'warn' : 'ok'}>
                          {status.source.dirtyFiles > 0 ? `${status.source.dirtyFiles} 个未提交改动` : '工作区干净'}
                        </Chip>
                      )}
                    </div>
                    <p className="evo-side-desc">{status.source.note}</p>
                  </>
                )}
              </div>
              <label className="evo-field">
                <span>绑定到源码工作区</span>
                <select
                  className="evo-input evo-select"
                  value={sourceId}
                  disabled={saving}
                  onChange={(e) => {
                    const next = e.target.value;
                    setSourceId(next);
                    void saveSettings({ sourceWorkspaceId: next || null });
                  }}
                >
                  <option value="">不绑定源码工作区</option>
                  {workspaces.map((w) => (
                    <option key={w.id} value={w.id}>
                      {w.name} · {w.path}
                    </option>
                  ))}
                </select>
                <small className="evo-muted">建议选择已提交、工作区干净的 StarUp 源码仓库；运行版与开发版分开更安全。</small>
              </label>
              <label className="evo-toggle-row">
                <input
                  type="checkbox"
                  className="evo-checkbox"
                  checked={autoSuggest}
                  disabled={saving}
                  onChange={(e) => {
                    const v = e.target.checked;
                    setAutoSuggest(v);
                    void saveSettings({ autoSuggest: v });
                  }}
                />
                <div>
                  <strong>自动建议</strong>
                  <span>根据任务一次验收通过率、返工、失败与成本账本等运行数据，自动计算改进建议。</span>
                </div>
              </label>
            </div>

            <div className="evo-side-block">
              <div className="evo-side-title">
                <ShieldCheck size={14} strokeWidth={1.7} aria-hidden />
                <h3>就绪检查</h3>
              </div>
              <ul className="evo-checks">
                {status.readiness.map((check) => (
                  <li key={check.id} className={`is-${check.status}`}>
                    <span className="evo-check-icon" aria-hidden>
                      {check.status === 'pass' ? '✓' : check.status === 'warn' ? '!' : '×'}
                    </span>
                    <div>
                      <strong>{check.label}</strong>
                      <p>{check.detail}</p>
                    </div>
                  </li>
                ))}
              </ul>
            </div>

            <div className="evo-side-block">
              <div className="evo-side-title">
                <Rocket size={14} strokeWidth={1.7} aria-hidden />
                <h3>发布与失败恢复</h3>
              </div>
              <p className="evo-side-desc">自迭代改动先构建、在新实例验收，再替换正在运行的实例；任何一步不通过都不合并、不推送。</p>
              <ol className="evo-deploy">
                {status.deploy.commands.map((cmd, i) => (
                  <li key={cmd.label}>
                    <div className="evo-deploy-label">
                      <span className="evo-deploy-index">{i + 1}</span>
                      <strong>{cmd.label}</strong>
                      <em>{cmd.description}</em>
                    </div>
                    <div className="evo-command">
                      <code>{cmd.command}</code>
                      <button type="button" className="evo-icon-btn" onClick={() => void copy(cmd.command, cmd.label)} aria-label={`复制${cmd.label}命令`}>
                        <Copy size={13} strokeWidth={1.7} aria-hidden />
                      </button>
                    </div>
                  </li>
                ))}
              </ol>
              <div className="evo-rollback-note">
                <strong>失败时怎么退回来</strong>
                <p>{status.deploy.rollback}</p>
              </div>
              <ul className="evo-caveats">
                {status.deploy.caveats.map((c, i) => (
                  <li key={i}>{c}</li>
                ))}
              </ul>
            </div>

            <div className="evo-side-block evo-why">
              <div className="evo-side-title">
                <CircleAlert size={14} strokeWidth={1.7} aria-hidden />
                <h3>为什么不直接改自己</h3>
              </div>
              <p>
                正在运行的实例如果一边执行任务一边改自己的代码与数据，很容易把错误带进下一次启动。所以这里采用更稳的方式：
                <strong>建议 → 普通任务 → 计划确认 → 独立验证 → 你验收 → 检查点/回滚 → 你决定发布</strong>。
              </p>
              <button type="button" className="evo-link-btn" onClick={() => navigate('/night')}>
                想把自迭代任务放到晚上跑？去夜航 <ExternalLink size={12} strokeWidth={1.7} aria-hidden />
              </button>
            </div>
          </aside>
        </div>
        <p className="evo-source-foot">分析基于 {fmtShortTime(status.generatedAt ?? Date.now())} 的运行数据。源码进化与习惯调优互不影响，但都会写入同一条成长轨迹。</p>
      </section>
    </div>
  );
}
