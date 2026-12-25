import { useState } from 'react';
import { CircleCheck, FlaskConical, Play, RotateCcw, Sparkles, Undo2, X } from 'lucide-react';
import {
  evolutionApi,
  evoErrMsg,
  type EvolutionOverview,
  type EvolutionProposal,
  type EvolutionVersion,
} from '../../evolutionApi';
import {
  Chip,
  EvoEvaluation,
  EVAL_LABELS,
  fmtShortTime,
  fmtTime,
  KIND_LABELS,
  PROPOSAL_STATUS_LABELS,
  VERSION_STATUS_LABELS,
  snapshotSummary,
} from './shared';

interface ToastLike {
  success: (message: string) => void;
  error: (message: string) => void;
}

interface Props {
  overview: EvolutionOverview;
  reload: (silent?: boolean) => Promise<void>;
  toast: ToastLike;
}

const EVENT_LABELS: Record<string, string> = {
  learning: '学习',
  proposal_generated: '生成提案',
  applied: '应用版本',
  rollback: '回滚',
  proposal_rejected: '忽略提案',
  proposal_superseded: '提案让位',
  preference_accepted: '采纳习惯',
  preference_dismissed: '忽略候选',
  preference_created: '新增习惯',
  preference_updated: '编辑习惯',
  preference_deleted: '删除习惯',
  settings: '设置',
};

function statusTone(status: EvolutionProposal['status']): 'neutral' | 'ok' | 'warn' | 'danger' | 'accent' | 'line' {
  switch (status) {
    case 'trial':
      return 'warn';
    case 'active':
      return 'accent';
    case 'rolled_back':
      return 'danger';
    case 'rejected':
    case 'superseded':
      return 'neutral';
    default:
      return 'line';
  }
}

export function EvolutionTuning({ overview, reload, toast }: Props) {
  const [busy, setBusy] = useState<string | null>(null);
  const [confirmRollback, setConfirmRollback] = useState<string | null>(null);
  const [showResolved, setShowResolved] = useState(false);
  const [showAllEvents, setShowAllEvents] = useState(false);

  const proposals = overview.proposals;
  const open = proposals.filter((p) => p.status === 'draft' || p.status === 'trial' || p.status === 'active');
  const resolved = proposals.filter((p) => p.status === 'rejected' || p.status === 'rolled_back' || p.status === 'superseded');
  const history = overview.version.history;
  const active = overview.version.active;
  const events = overview.events;
  const shownEvents = showAllEvents ? events : events.slice(0, 10);

  const run = async (key: string, fn: () => Promise<unknown>, okMsg: string): Promise<boolean> => {
    setBusy(key);
    try {
      await fn();
      await reload(true);
      toast.success(okMsg);
      return true;
    } catch (e) {
      toast.error(evoErrMsg(e, '操作失败'));
      return false;
    } finally {
      setBusy(null);
    }
  };

  const generate = async () => {
    setBusy('generate');
    try {
      const res = await evolutionApi.generateProposals();
      await reload(true);
      const np = res.createdProposals?.length ?? 0;
      const npref = res.createdPreferences?.length ?? 0;
      if (np > 0 || npref > 0) {
        toast.success(`分析完成：新增 ${np} 条调优提案${npref > 0 ? `、${npref} 条候选习惯` : ''}${res.message ? `。${res.message}` : ''}`);
      } else {
        toast.success(res.message || '分析完成：当前没有需要调整的明显信号');
      }
    } catch (e) {
      toast.error(evoErrMsg(e, '生成提案失败'));
    } finally {
      setBusy(null);
    }
  };

  const apply = async (p: EvolutionProposal, mode: 'trial' | 'active') => {
    await run(
      `${mode}-${p.id}`,
      () => evolutionApi.applyProposal(p.id, mode),
      mode === 'trial' ? `已开始试用「${p.title}」，后续任务会对比试用基线` : `已启用「${p.title}」，下一次任务开始生效`
    );
  };

  const reject = async (p: EvolutionProposal) => {
    await run(`reject-${p.id}`, () => evolutionApi.rejectProposal(p.id), `已忽略「${p.title}」`);
  };

  const rollbackProposal = async (p: EvolutionProposal) => {
    const ok = await run(`rollback-${p.id}`, () => evolutionApi.rollbackProposal(p.id, '用户评估后手动回滚'), `已回滚「${p.title}」，恢复为应用前的配置`);
    if (ok) setConfirmRollback(null);
  };

  const rollbackVersion = async (v: EvolutionVersion) => {
    const ok = await run(`rollback-v-${v.id}`, () => evolutionApi.rollbackVersion(v.version, '用户手动回滚'), `已回滚 v${v.version}，恢复为应用前的配置`);
    if (ok) setConfirmRollback(null);
  };

  const renderProposal = (p: EvolutionProposal) => {
    const isCurrent = !!active && p.versionId === active.id;
    const rollbackBusy = busy === `rollback-${p.id}` || (!!active && busy === `rollback-v-${active.id}`);
    return (
      <article key={p.id} className={`evo-proposal is-${p.status}`}>
        <div className="evo-proposal-head">
          <div className="evo-pref-title">
            <Chip tone="line">{KIND_LABELS[p.kind] || p.kind}</Chip>
            <Chip tone={statusTone(p.status)}>{PROPOSAL_STATUS_LABELS[p.status] || p.status}</Chip>
            {p.versionNumber !== null && (
              <span className="evo-muted">
                已应用为 harness v{p.versionNumber}
                {p.mode === 'trial' ? '（试用）' : ''}
              </span>
            )}
          </div>
          <time className="evo-muted">{fmtShortTime(p.createdAt)}</time>
        </div>
        <h3 className="evo-proposal-title">{p.title}</h3>
        <p className="evo-proposal-rationale">{p.rationale}</p>

        <div className="evo-proposal-grid">
          <div>
            <span className="evo-kicker">证据</span>
            {p.evidence.signals.length > 0 && (
              <dl className="evo-signals">
                {p.evidence.signals.map((s, i) => (
                  <div key={`${s.label}-${i}`} className="evo-signal">
                    <dt>{s.label}</dt>
                    <dd title={s.detail || undefined}>
                      <strong>{typeof s.value === 'number' ? Math.round(s.value * 100) / 100 : s.value}</strong>
                      {s.detail && <span>{s.detail}</span>}
                    </dd>
                  </div>
                ))}
              </dl>
            )}
            {p.evidence.sampleTasks.length > 0 && (
              <ul className="evo-samples">
                {p.evidence.sampleTasks.slice(0, 4).map((s) => (
                  <li key={`${s.id}-${s.kind}`}>
                    <span className="evo-sample-task" title={`任务 ${s.id}`}>
                      {s.title || s.id.slice(0, 8)}
                    </span>
                    {s.quote && <q className="evo-sample-quote">{s.quote.length > 80 ? `${s.quote.slice(0, 80)}…` : s.quote}</q>}
                  </li>
                ))}
              </ul>
            )}
          </div>
          <div>
            <span className="evo-kicker">具体改动（可逆，可随时回滚）</span>
            <ul className="evo-change-list">
              {p.patchSummary.map((line, i) => (
                <li key={i}>{line}</li>
              ))}
            </ul>
          </div>
        </div>

        {p.evaluation && isCurrent && (p.status === 'trial' || p.status === 'active') ? (
          <EvoEvaluation
            evaluation={p.evaluation}
            onRollback={isCurrent ? () => void rollbackProposal(p) : undefined}
            rollbackBusy={rollbackBusy}
            rollbackLabel="回滚该提案"
          />
        ) : p.status === 'trial' && !isCurrent ? (
          <p className="evo-note-line">该试用版本已被更新的版本取代，效果评估已归档在版本时间线中。</p>
        ) : p.recommendation === 'observe' && p.evaluation && isCurrent ? (
          <p className="evo-note-line">效果仍在观察中：{EVAL_LABELS[p.evaluation.status] || ''}，样本 {p.evaluation.sampleSize}/{p.evaluation.minSamples}。</p>
        ) : null}

        <div className="evo-proposal-foot">
          {p.status === 'draft' && (
            <>
              <span className="evo-muted">默认以「试用」方式应用：先记录当前基线，再观察后续任务表现；可一键回滚。</span>
              <div className="evo-row-actions">
                <button type="button" className="evo-btn evo-btn-primary evo-btn-sm" disabled={busy !== null} onClick={() => void apply(p, 'trial')}>
                  <Play size={13} strokeWidth={1.7} aria-hidden /> {busy === `trial-${p.id}` ? '应用中…' : '开始试用'}
                </button>
                <button type="button" className="evo-btn evo-btn-sm" disabled={busy !== null} onClick={() => void apply(p, 'active')}>
                  <CircleCheck size={13} strokeWidth={1.7} aria-hidden /> {busy === `active-${p.id}` ? '应用中…' : '直接启用'}
                </button>
                <button type="button" className="evo-btn evo-btn-sm evo-btn-quiet" disabled={busy !== null} onClick={() => void reject(p)}>
                  <X size={13} strokeWidth={1.7} aria-hidden /> {busy === `reject-${p.id}` ? '处理中…' : '忽略'}
                </button>
              </div>
            </>
          )}
          {(p.status === 'trial' || p.status === 'active') && isCurrent && (
            <>
              {confirmRollback === `p-${p.id}` ? (
                <div className="evo-row-actions evo-confirm">
                  <span className="evo-confirm-text">确认回滚？将恢复到应用前的配置并保留历史。</span>
                  <button type="button" className="evo-btn evo-btn-danger evo-btn-sm" disabled={rollbackBusy} onClick={() => void rollbackProposal(p)}>
                    <RotateCcw size={13} strokeWidth={1.7} aria-hidden /> {rollbackBusy ? '回滚中…' : '确认回滚'}
                  </button>
                  <button type="button" className="evo-btn evo-btn-sm" disabled={rollbackBusy} onClick={() => setConfirmRollback(null)}>
                    取消
                  </button>
                </div>
              ) : (
                <>
                  <span className="evo-muted">
                    {p.mode === 'trial' ? '试用中：基线已固定，效果只根据应用后新终结的任务计算。' : '已直接启用：同样保留应用前基线，可随时回滚。'}
                  </span>
                  <button type="button" className="evo-btn evo-btn-sm" disabled={rollbackBusy} onClick={() => setConfirmRollback(`p-${p.id}`)}>
                    <Undo2 size={13} strokeWidth={1.7} aria-hidden /> 回滚
                  </button>
                </>
              )}
            </>
          )}
          {(p.status === 'rejected' || p.status === 'rolled_back' || p.status === 'superseded') && (
            <span className="evo-muted">
              {p.status === 'rejected'
                ? '你已忽略这条提案；同一模式在数据没有新变化前不会重复生成。'
                : p.status === 'rolled_back'
                  ? `${fmtShortTime(p.rolledBackAt)} 已回滚，恢复为应用前的配置。`
                  : '已被更新的版本或提案取代。'}
            </span>
          )}
        </div>
      </article>
    );
  };

  return (
    <div className="evo-tuning">
      <section className="evo-panel" aria-label="自动调优">
        <div className="evo-panel-head">
          <div>
            <h2>调优提案</h2>
            <p>
              StarUp 根据最近 {overview.samples.windowDays} 天、最近 {overview.samples.windowTasks} 个任务的一次通过率、返工、验收驳回、失败与成本数据，给出具体、可逆、低风险的调整建议。没有明显信号时不会为凑数编造提案。
            </p>
          </div>
          <div className="evo-panel-actions">
            <button type="button" className="evo-btn evo-btn-primary" disabled={busy === 'generate' || busy !== null} onClick={() => void generate()}>
              <Sparkles size={14} strokeWidth={1.7} aria-hidden /> {busy === 'generate' ? '分析中…' : '生成调优提案'}
            </button>
          </div>
        </div>

        <div className="evo-guardrail">
          <FlaskConical size={14} strokeWidth={1.7} aria-hidden />
          <div>
            <strong>白名单与可逆性</strong>
            <p>
              提案只能做三类改动：激活或新增习惯偏好、追加有限的提示词补充（合计上限 {overview.whitelist.profilePromptMaxChars} 字符）、调整以下白名单设置。密钥、模型 Provider、沙箱与审计类设置永远不在可调范围内；每次应用都会生成新版本并记录完整快照，回滚会恢复为应用前的配置。回归只给建议，不会自动回滚。
            </p>
            <ul className="evo-whitelist">
              {overview.whitelist.settings.map((s) => (
                <li key={s.key}>
                  <code>{s.key}</code>
                  <span>{s.label}</span>
                  <span className="evo-muted">
                    {s.kind === 'boolean'
                      ? `开 / 关（默认${s.defaultValue === '1' ? '开' : '关'}）`
                      : s.kind === 'enum'
                        ? `可选：${(s.values || []).map((v) => `${v}（${s.valueLabels?.[v] || v}）`).join(' / ')}，默认 ${s.defaultValue}`
                        : `${s.min}–${s.max}，默认 ${s.defaultValue}`}
                    ，当前 {overview.settings[s.key] ?? s.defaultValue}
                  </span>
                </li>
              ))}
            </ul>
          </div>
        </div>

        {open.length === 0 ? (
          <div className="evo-empty">
            <strong>当前没有待决定的调优提案</strong>
            <p>点右上角「生成调优提案」或页面顶部「重新分析」，基于真实任务数据重新计算。样本不足时会如实告知，不会生成没有证据的建议。</p>
          </div>
        ) : (
          <div className="evo-proposal-list">{open.map(renderProposal)}</div>
        )}

        {resolved.length > 0 && (
          <div className="evo-archived">
            <button type="button" className="evo-link-btn" aria-expanded={showResolved} onClick={() => setShowResolved((v) => !v)}>
              {showResolved ? '收起' : '查看'}已处理的提案（{resolved.length}）
            </button>
            {showResolved && <div className="evo-proposal-list evo-proposal-list-resolved">{resolved.map(renderProposal)}</div>}
          </div>
        )}
      </section>

      <section className="evo-panel" aria-label="版本时间线">
        <div className="evo-panel-head">
          <div>
            <h2>版本时间线</h2>
            <p>每次试用、启用或回滚都会生成一个新的 harness 版本并保留完整快照；当前生效版本即下一次任务使用的配置。</p>
          </div>
          {active ? (
            <div className="evo-panel-actions">
              <Chip tone="accent">当前 harness v{active.version}{active.trial ? ' · 试用中' : ''}</Chip>
            </div>
          ) : (
            <div className="evo-panel-actions">
              <Chip tone="neutral">尚未产生版本</Chip>
            </div>
          )}
        </div>
        {history.length === 0 ? (
          <div className="evo-empty evo-empty-sm">
            <strong>还没有应用过任何调优</strong>
            <p>应用一条调优提案后，这里会出现 v1 版本及其快照。</p>
          </div>
        ) : (
          <ol className="evo-timeline">
            {history.map((v) => {
              const isActive = !!active && active.id === v.id;
              const isTrial = v.status === 'trial' || (isActive && v.trial);
              const showEval = !!v.evaluation && (isActive || v.status === 'trial');
              const rbBusy = busy === `rollback-v-${v.id}`;
              return (
                <li key={v.id} className={`evo-version ${isActive ? 'is-active' : ''} is-${v.status}`}>
                  <div className="evo-version-rail" aria-hidden>
                    <span className="evo-version-dot" />
                  </div>
                  <div className="evo-version-body">
                    <div className="evo-version-head">
                      <strong className="evo-version-no">v{v.version}</strong>
                      <Chip tone={isActive ? (isTrial ? 'warn' : 'accent') : v.status === 'rolled_back' ? 'danger' : 'neutral'}>
                        {isActive ? (isTrial ? '试用中 · 当前生效' : '当前生效') : VERSION_STATUS_LABELS[v.status] || v.status}
                      </Chip>
                      <Chip tone="line">{v.kind === 'rollback' ? '回滚版本' : '应用版本'}</Chip>
                      {v.proposalId && <span className="evo-muted">来自调优提案</span>}
                      <time className="evo-muted" title={fmtTime(v.createdAt)}>
                        {fmtShortTime(v.createdAt)}
                      </time>
                    </div>
                    <p className="evo-version-note">{v.note}</p>
                    <p className="evo-version-snap">{snapshotSummary(v).join(' · ')}</p>
                    {v.snapshot.promptAdditions.length > 0 && (
                      <ul className="evo-version-prompts">
                        {v.snapshot.promptAdditions.map((t, i) => (
                          <li key={i}>
                            <q>{t}</q>
                          </li>
                        ))}
                      </ul>
                    )}
                    {v.snapshot && Object.keys(v.snapshot.settings || {}).length > 0 && (
                      <p className="evo-version-settings">
                        {Object.entries(v.snapshot.settings).map(([k, val]) => (
                          <span key={k}>
                            <code>{k}</code> = <strong>{val}</strong>
                          </span>
                        ))}
                      </p>
                    )}
                    {showEval && v.evaluation && (
                      <EvoEvaluation
                        evaluation={v.evaluation}
                        onRollback={isActive ? () => void rollbackVersion(v) : undefined}
                        rollbackBusy={rbBusy}
                        rollbackLabel="回滚此版本"
                      />
                    )}
                    {v.status === 'rolled_back' && (
                      <p className="evo-note-line">
                        已于 {fmtShortTime(v.rolledBackAt)} 回滚{v.evaluation ? ` · 回滚前评估：${EVAL_LABELS[v.evaluation.status]}` : ''}
                      </p>
                    )}
                    {v.status === 'superseded' && v.evaluation && v.trial && (
                      <p className="evo-note-line">试用被新版本取代前的评估：{EVAL_LABELS[v.evaluation.status]}（样本 {v.evaluation.sampleSize}）</p>
                    )}
                    {isActive && (
                      <div className="evo-version-foot">
                        {confirmRollback === `v-${v.id}` ? (
                          <div className="evo-row-actions evo-confirm">
                            <span className="evo-confirm-text">
                              确认回滚 v{v.version}？将恢复为它应用前的配置，并记为新版本。
                            </span>
                            <button type="button" className="evo-btn evo-btn-danger evo-btn-sm" disabled={rbBusy} onClick={() => void rollbackVersion(v)}>
                              <RotateCcw size={13} strokeWidth={1.7} aria-hidden /> {rbBusy ? '回滚中…' : '确认回滚'}
                            </button>
                            <button type="button" className="evo-btn evo-btn-sm" disabled={rbBusy} onClick={() => setConfirmRollback(null)}>
                              取消
                            </button>
                          </div>
                        ) : (
                          <>
                            <span className="evo-muted">回滚会保留历史链：旧版本标记已回滚，恢复结果记为一个新版本。</span>
                            <button type="button" className="evo-btn evo-btn-sm" disabled={busy !== null} onClick={() => setConfirmRollback(`v-${v.id}`)}>
                              <Undo2 size={13} strokeWidth={1.7} aria-hidden /> 回滚此版本
                            </button>
                          </>
                        )}
                      </div>
                    )}
                  </div>
                </li>
              );
            })}
          </ol>
        )}
      </section>

      <section className="evo-panel" aria-label="成长轨迹">
        <div className="evo-panel-head">
          <div>
            <h2>成长轨迹</h2>
            <p>每次学习、采纳、应用与回滚都会留下记录，累计 {events.length} 条。</p>
          </div>
        </div>
        {events.length === 0 ? (
          <div className="evo-empty evo-empty-sm">
            <strong>还没有记录</strong>
            <p>StarUp 首次学习到习惯、或你应用第一个调优版本后，这里会出现轨迹。</p>
          </div>
        ) : (
          <>
            <ul className="evo-events">
              {shownEvents.map((e) => (
                <li key={e.id} className="evo-event">
                  <span className="evo-event-type">{EVENT_LABELS[e.type] || e.type}</span>
                  <span className="evo-event-summary">{e.summary}</span>
                  <time className="evo-muted" title={fmtTime(e.createdAt)}>
                    {fmtShortTime(e.createdAt)}
                  </time>
                </li>
              ))}
            </ul>
            {events.length > 10 && (
              <button type="button" className="evo-link-btn" onClick={() => setShowAllEvents((v) => !v)}>
                {showAllEvents ? '收起' : `展开全部 ${events.length} 条`}
              </button>
            )}
          </>
        )}
      </section>
    </div>
  );
}
