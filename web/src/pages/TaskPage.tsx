import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  FileText,
  GitBranch,
  ListChecks,
  Loader2,
  MessageSquare,
  Pause,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Send,
  ShieldCheck,
  Sparkles,
  SquareKanban,
  Trash2,
  X,
} from 'lucide-react';
import { api, errMsg, type WorkflowAction } from '../api';
import { navigate } from '../router';
import { useToast } from '../components/ToastProvider';
import { Button, Badge } from '../components/ui';
import { cx } from '../lib/cx';
import { fmtDuration, fmtTime, nextActionText, pauseKindHint, PHASE_ORDER, readableMultiline } from '../lib/taskStatusText';
import {
  TASK_PHASE_LABELS,
  type ApprovalRequest,
  type GitStatus,
  type PlanRevision,
  type Session,
  type TaskEvent,
  type TaskPhase,
  type UiMessage,
  type WorkflowView,
} from '../types';

type Tab = 'overview' | 'process' | 'changes' | 'verify' | 'artifacts';

const TABS: Array<{ key: Tab; label: string }> = [
  { key: 'overview', label: '概览' },
  { key: 'process', label: '过程' },
  { key: 'changes', label: '改动' },
  { key: 'verify', label: '验证' },
  { key: 'artifacts', label: '产出物' },
];

const ARTIFACT_LABEL: Record<string, string> = {
  plan: '计划',
  step: '步骤产出',
  review: '验证结论',
  note: '备注',
  doc: '文档',
  test: '测试',
  code: '代码',
};

const EVENT_PHASE_LABEL: Record<string, string> = {
  understand: '需求',
  plan: '计划',
  execute: '执行',
  verify: '验证',
  accept: '验收',
  feedback: '反馈',
  system: '系统',
};

interface DraftStep {
  id?: string;
  title: string;
  description: string;
  instruction: string;
  agentId: string;
  acceptanceText: string;
}

interface PlanDraft {
  summary: string;
  steps: DraftStep[];
}

function phaseTone(phase: TaskPhase | undefined): string {
  switch (phase) {
    case 'plan_review':
      return 'is-plan';
    case 'developing':
      return 'is-dev';
    case 'verifying':
      return 'is-verify';
    case 'awaiting_acceptance':
      return 'is-accept';
    case 'delivered':
      return 'is-done';
    case 'cancelled':
      return 'is-cancel';
    default:
      return 'is-clarify';
  }
}

function stepIcon(status: string) {
  if (status === 'completed') return <Check size={13} />;
  if (status === 'running') return <Loader2 size={13} className="spin" />;
  if (status === 'failed') return <X size={13} />;
  return <span className="task-step-dot" />;
}

function statusLabel(status: string): string {
  switch (status) {
    case 'pending':
      return '待执行';
    case 'running':
      return '执行中';
    case 'completed':
      return '已完成';
    case 'failed':
      return '失败';
    case 'blocked':
      return '阻塞';
    case 'skipped':
      return '已跳过';
    case 'cancelled':
      return '已取消';
    default:
      return status;
  }
}

export function TaskPage({ taskId }: { taskId: string }) {
  const toast = useToast();
  const [tab, setTab] = useState<Tab>('overview');
  const [session, setSession] = useState<Session | null>(null);
  const [wf, setWf] = useState<WorkflowView | null>(null);
  const [messages, setMessages] = useState<UiMessage[]>([]);
  const [events, setEvents] = useState<TaskEvent[]>([]);
  const [revisions, setRevisions] = useState<PlanRevision[]>([]);
  const [approvals, setApprovals] = useState<ApprovalRequest[]>([]);
  const [git, setGit] = useState<GitStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [draft, setDraft] = useState<PlanDraft | null>(null);
  const [draftDirty, setDraftDirty] = useState(false);
  const [chatText, setChatText] = useState('');
  const [replyMode, setReplyMode] = useState<null | 'rewrite' | 'rework' | 'continue'>(null);
  const [note, setNote] = useState('');
  const [openEvents, setOpenEvents] = useState<Record<string, boolean>>({});
  const [openArtifacts, setOpenArtifacts] = useState<Record<string, boolean>>({});
  const [showRevisions, setShowRevisions] = useState(false);
  const aliveRef = useRef(true);
  const draftDirtyRef = useRef(false);
  draftDirtyRef.current = draftDirty;

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  const load = useCallback(
    async (silent = false) => {
      try {
        const [s, w, m, e, r, a] = await Promise.all([
          api.getSession(taskId),
          api.getTaskWorkflow(taskId),
          api.getMessages(taskId),
          api.getTaskEvents(taskId),
          api.getPlanRevisions(taskId),
          api.listApprovals('pending'),
        ]);
        if (!aliveRef.current) return;
        setSession(s.session);
        setWf(w.workflow);
        setMessages(m.messages ?? []);
        setEvents(e.events ?? []);
        setRevisions(r.revisions ?? []);
        setApprovals((a.approvals ?? []).filter((x) => x.taskId === taskId || x.sessionId === taskId));
        setError(null);
      } catch (err) {
        if (aliveRef.current && !silent) setError(errMsg(err));
      } finally {
        if (aliveRef.current && !silent) setLoading(false);
      }
    },
    [taskId],
  );

  useEffect(() => {
    setLoading(true);
    setTab('overview');
    setSession(null);
    setWf(null);
    void load(false);
  }, [taskId, load]);

  // 任务进行中时轮询刷新：阶段、事件、过程、验证结果都自动更新。
  useEffect(() => {
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'hidden') return;
      void load(true);
    }, 2500);
    return () => window.clearInterval(timer);
  }, [load]);

  // 改动 tab 按需读取 git 状态
  useEffect(() => {
    if (tab !== 'changes') return;
    let cancelled = false;
    api
      .gitStatus(taskId)
      .then((g) => {
        if (!cancelled) setGit(g);
      })
      .catch(() => {
        if (!cancelled) setGit(null);
      });
    return () => {
      cancelled = true;
    };
  }, [tab, taskId, events.length]);

  const phase: TaskPhase = wf?.phase ?? session?.task?.phase ?? 'clarifying';
  const plan = wf?.plan ?? null;
  const steps = wf?.steps ?? [];
  const running = !!wf?.running;
  /** 只有「计划已提交并暂停等待确认」才是真的等你批准；生成中的 plan 行不算。 */
  const planAwaiting = phase === 'plan_review' && plan?.pauseKind === 'plan_review';

  // 计划确认中：同步可编辑草稿（用户未改动时跟随最新版本）
  const planKey = plan && plan.pauseKind === 'plan_review' ? `${plan.version ?? 1}-${plan.updatedAt}` : '';
  useEffect(() => {
    if (!plan || plan.pauseKind !== 'plan_review') {
      setDraft(null);
      setDraftDirty(false);
      return;
    }
    if (draftDirtyRef.current) return;
    const fallbackAgent =
      wf?.agents.find((a) => a.id === steps[0]?.agentId)?.id ??
      wf?.agents.find((a) => a.enabled)?.id ??
      steps[0]?.agentId ??
      'builtin-assistant';
    setDraft({
      summary: plan.summary || '',
      steps: steps.map((s) => ({
        id: s.id,
        title: s.title,
        description: s.description,
        instruction: s.instruction,
        agentId: s.agentId || fallbackAgent,
        acceptanceText: (s.acceptance ?? []).join('\n'),
      })),
    });
    setDraftDirty(false);
    // 仅在计划版本变化时重建草稿，避免轮询覆盖正在编辑的内容
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [planKey]);

  const startTime = useMemo(() => {
    const created = session?.createdAt ?? events[0]?.startedAt ?? null;
    if (!created) return null;
    return { created };
  }, [session?.createdAt, events]);

  const run = useCallback(
    async (key: string, fn: () => Promise<unknown>, okMsg?: string) => {
      setBusy(key);
      try {
        await fn();
        if (okMsg) toast.success(okMsg);
        await load(true);
        return true;
      } catch (err) {
        toast.error(errMsg(err));
        return false;
      } finally {
        if (aliveRef.current) setBusy(null);
      }
    },
    [load, toast],
  );

  const act = (action: WorkflowAction) => run(action, () => api.workflowAction(taskId, action));

  const savePlanEdits = useCallback(
    async (silent = false): Promise<boolean> => {
      if (!draft) return true;
      if (!draftDirty) return true;
      const stepsPayload = draft.steps.map((s) => ({
        ...(s.id ? { id: s.id } : {}),
        title: s.title.trim(),
        description: s.description.trim(),
        instruction: (s.instruction || s.description).trim(),
        agentId: s.agentId,
        acceptance: s.acceptanceText
          .split('\n')
          .map((x) => x.trim())
          .filter(Boolean),
      }));
      if (stepsPayload.some((s) => !s.title || !s.instruction)) {
        toast.error('每个步骤都需要标题和执行说明');
        return false;
      }
      try {
        await api.editPlan(taskId, {
          summary: draft.summary.trim() || plan?.summary || '',
          comment: '在任务主页修改了计划',
          steps: stepsPayload,
        });
        setDraftDirty(false);
        if (!silent) toast.success('计划已保存，版本已更新');
        await load(true);
        return true;
      } catch (err) {
        toast.error(errMsg(err));
        return false;
      }
    },
    [draft, draftDirty, plan?.summary, taskId, toast, load],
  );

  const approve = () =>
    run(
      'approve',
      async () => {
        if (draftDirty) {
          const saved = await savePlanEdits(true);
          if (!saved) throw new Error('计划修改未保存成功，请检查后重试');
        }
        await api.approvePlan(taskId);
      },
      '计划已批准，主控开始执行',
    );

  const submitReply = () => {
    const text = note.trim();
    if (!text) {
      toast.error(replyMode === 'rewrite' ? '请写清你希望怎么改（留空则让主控按对话重写）' : '请填写需要修改的内容');
      return;
    }
    if (replyMode === 'rework') {
      void run(
        'rework',
        async () => {
          await api.reworkTask(taskId, text);
          setReplyMode(null);
          setNote('');
          setTab('overview');
        },
        '已打回重做，主控将重新规划',
      );
    } else if (replyMode === 'continue') {
      void run(
        'continue',
        async () => {
          await api.regeneratePlan(taskId, text);
          setReplyMode(null);
          setNote('');
          setTab('overview');
        },
        '已提交修改要求，主控将重新规划',
      );
    } else if (replyMode === 'rewrite') {
      void run(
        'rewrite',
        async () => {
          await api.regeneratePlan(taskId, text || undefined);
          setReplyMode(null);
          setNote('');
        },
        '已请主控重写计划',
      );
    }
  };

  const accept = () =>
    run(
      'accept',
      async () => {
        await api.acceptTask(taskId);
      },
      '已接受交付',
    );

  const useInstruction = !!plan?.approvedAt && plan?.status !== 'completed' && plan?.status !== 'cancelled';

  const sendChat = async () => {
    const text = chatText.trim();
    if (!text) return;
    setBusy('send');
    try {
      if (useInstruction) {
        await api.addInstruction(taskId, text);
        toast.success('已记录补充说明，下一步开始前生效');
      } else {
        await api.sendMessage(taskId, text);
      }
      setChatText('');
      await load(true);
    } catch (err) {
      toast.error(errMsg(err));
    } finally {
      if (aliveRef.current) setBusy(null);
    }
  };

  const updateDraftStep = (idx: number, patch: Partial<DraftStep>) => {
    setDraft((d) => {
      if (!d) return d;
      const next = [...d.steps];
      next[idx] = { ...next[idx], ...patch };
      return { ...d, steps: next };
    });
    setDraftDirty(true);
  };

  const moveStep = (idx: number, dir: -1 | 1) => {
    setDraft((d) => {
      if (!d) return d;
      const j = idx + dir;
      if (j < 0 || j >= d.steps.length) return d;
      const next = [...d.steps];
      [next[idx], next[j]] = [next[j], next[idx]];
      return { ...d, steps: next };
    });
    setDraftDirty(true);
  };

  const addStep = () => {
    setDraft((d) => {
      if (!d) return d;
      const agentId = d.steps[d.steps.length - 1]?.agentId ?? wf?.agents.find((a) => a.enabled)?.id ?? 'builtin-assistant';
      return {
        ...d,
        steps: [...d.steps, { title: '', description: '', instruction: '', agentId, acceptanceText: '' }],
      };
    });
    setDraftDirty(true);
  };

  const removeStep = (idx: number) => {
    setDraft((d) => {
      if (!d || d.steps.length <= 1) return d;
      return { ...d, steps: d.steps.filter((_, i) => i !== idx) };
    });
    setDraftDirty(true);
  };

  const agents = wf?.agents ?? [];
  const agentName = (id: string | null | undefined) => agents.find((a) => a.id === id)?.name ?? id ?? '—';
  const reviewArtifacts = (wf?.artifacts ?? []).filter((a) => a.type === 'review');
  const reviewRuns = (wf?.runs ?? []).filter((r) => r.kind === 'review');
  const activeStepSeq = wf?.activeStepSeq ?? steps.find((s) => s.status === 'running')?.seq ?? null;
  const completedSteps = steps.filter((s) => s.status === 'completed').length;
  const ended = phase === 'delivered' || phase === 'cancelled';
  const elapsed = startTime ? Math.max(0, (ended ? wf?.acceptedAt ?? session?.updatedAt ?? Date.now() : Date.now()) - startTime.created) : null;
  const attention = session?.task?.attention ?? null;
  const showCancel = !!wf?.canCancel && phase !== 'cancelled' && phase !== 'delivered';

  if (loading && !wf) {
    return (
      <div className="task-page">
        <div className="task-loading">
          <Loader2 size={18} className="spin" /> 正在加载任务…
        </div>
      </div>
    );
  }

  if (error && !wf) {
    return (
      <div className="task-page">
        <div className="task-empty">
          <AlertTriangle size={22} />
          <p>{error}</p>
          <Button variant="secondary" onClick={() => navigate('/board')}>
            返回看板
          </Button>
        </div>
      </div>
    );
  }

  const stageIndex = PHASE_ORDER.indexOf(phase === 'cancelled' ? 'clarifying' : phase);

  const planCard = (
    <div className="task-card task-plan-card">
      <div className="task-card-head">
        <div className="task-card-title">
          <ListChecks size={16} />
          <h2>执行计划</h2>
          {plan && <span className="task-plan-ver">v{plan.version ?? 1}</span>}
          {plan && plan.pauseKind === 'plan_review' && <Badge variant="warn">待你确认</Badge>}
          {plan && running && plan.status === 'planning' && !plan.pauseKind && (
            <Badge variant="accent">
              <Loader2 size={11} className="spin" /> 生成中
            </Badge>
          )}
          {plan && plan.approvedAt && plan.pauseKind !== 'plan_review' && (
            <Badge variant="success">
              <Check size={11} /> 已批准
            </Badge>
          )}
        </div>
        {revisions.length > 0 && (
          <button type="button" className="task-link" onClick={() => setShowRevisions((v) => !v)}>
            {showRevisions ? '收起版本历史' : `版本历史 (${revisions.length})`}
          </button>
        )}
      </div>

      {!plan && (
        <div className="task-placeholder">
          <Sparkles size={16} />
          <div>
            <strong>还没有执行计划</strong>
            <p>先把需求聊清楚，然后点击「开始开发」。主控会把需求拆成可检查的步骤；计划生成后会先停下来等你确认，不会直接改代码。</p>
          </div>
        </div>
      )}

      {plan && plan.pauseKind === 'plan_review' && draft && (
        <div className="task-plan-editor">
          <p className="task-plan-note">
            <ShieldCheck size={14} /> 计划还没有执行。你可以直接批准、修改步骤，或让主控重写；批准前不会写任何代码。
          </p>
          <label className="task-field">
            <span>计划摘要</span>
            <textarea
              className="task-textarea"
              rows={2}
              value={draft.summary}
              onChange={(e) => {
                setDraft({ ...draft, summary: e.target.value });
                setDraftDirty(true);
              }}
            />
          </label>
          <div className="task-draft-steps">
            {draft.steps.map((s, i) => (
              <div className="task-draft-step" key={s.id ?? `new-${i}`}>
                <div className="task-draft-step-head">
                  <span className="task-step-no">{i + 1}</span>
                  <span className="task-draft-step-title">步骤 {i + 1}</span>
                  <div className="task-draft-step-tools">
                    <button type="button" className="task-icon-btn" title="上移" disabled={i === 0} onClick={() => moveStep(i, -1)}>
                      <ChevronDown size={14} style={{ transform: 'rotate(180deg)' }} />
                    </button>
                    <button
                      type="button"
                      className="task-icon-btn"
                      title="下移"
                      disabled={i === draft.steps.length - 1}
                      onClick={() => moveStep(i, 1)}
                    >
                      <ChevronDown size={14} />
                    </button>
                    <button
                      type="button"
                      className="task-icon-btn danger"
                      title="删除步骤"
                      disabled={draft.steps.length <= 1}
                      onClick={() => removeStep(i)}
                    >
                      <Trash2 size={13} />
                    </button>
                  </div>
                </div>
                <input
                  className="task-input"
                  value={s.title}
                  aria-label={`步骤 ${i + 1} 标题`}
                  placeholder="步骤标题"
                  onChange={(e) => updateDraftStep(i, { title: e.target.value })}
                />
                <div className="task-draft-grid">
                  <label className="task-field">
                    <span>为了什么 / 改什么（说明）</span>
                    <textarea
                      className="task-textarea"
                      rows={2}
                      value={s.description}
                      placeholder="给用户和评审看的变更说明"
                      onChange={(e) => updateDraftStep(i, { description: e.target.value })}
                    />
                  </label>
                  <label className="task-field">
                    <span>执行说明（主控照此执行）</span>
                    <textarea
                      className="task-textarea"
                      rows={3}
                      value={s.instruction}
                      placeholder="具体要做什么、做到什么程度"
                      onChange={(e) => updateDraftStep(i, { instruction: e.target.value })}
                    />
                  </label>
                </div>
                <div className="task-draft-grid">
                  <label className="task-field">
                    <span>负责 Agent</span>
                    <select className="task-input" value={s.agentId} onChange={(e) => updateDraftStep(i, { agentId: e.target.value })}>
                      {!agents.some((a) => a.id === s.agentId) && <option value={s.agentId}>{s.agentId}</option>}
                      {agents.map((a) => (
                        <option key={a.id} value={a.id}>
                          {a.name}
                          {a.enabled === false ? '（未启用）' : ''}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="task-field">
                    <span>验收标准（每行一条）</span>
                    <textarea
                      className="task-textarea"
                      rows={2}
                      value={s.acceptanceText}
                      placeholder={'例如：页面可打开\n现有测试全部通过'}
                      onChange={(e) => updateDraftStep(i, { acceptanceText: e.target.value })}
                    />
                  </label>
                </div>
              </div>
            ))}
          </div>
          <div className="task-plan-actions">
            <Button variant="ghost" size="sm" icon={<Plus size={13} />} onClick={addStep}>
              添加步骤
            </Button>
            <span className="task-grow" />
            <Button variant="secondary" size="sm" disabled={!draftDirty || busy !== null} onClick={() => void savePlanEdits(false)}>
              保存修改
            </Button>
            <Button
              variant="secondary"
              size="sm"
              icon={<RefreshCw size={13} />}
              disabled={busy !== null}
              onClick={() => {
                setReplyMode('rewrite');
                setNote('');
              }}
            >
              让主控重写
            </Button>
            <Button variant="primary" size="sm" icon={<Play size={13} />} disabled={busy !== null} onClick={() => void approve()}>
              批准并开始执行
            </Button>
          </div>
        </div>
      )}

      {plan && plan.pauseKind !== 'plan_review' && (
        <div className="task-plan-readonly">
          {plan.status === 'planning' && steps.length === 0 && !plan.error ? (
            <div className="task-placeholder">
              <Loader2 size={16} className="spin" />
              <div>
                <strong>主控正在编写执行计划…</strong>
                <p>写好之后会停下来请你确认；这期间可以继续在下方补充需求。</p>
              </div>
            </div>
          ) : (
            (plan.summary || steps.length > 0) && <p className="task-plan-summary">{plan.summary || '（暂无摘要）'}</p>
          )}
          {steps.length > 0 && (
            <ol className="task-step-list">
              {steps.map((s) => (
                <li key={s.id} className={cx('task-step', `is-${s.status}`)}>
                  <span className="task-step-badge">{stepIcon(s.status)}</span>
                  <div className="task-step-body">
                    <div className="task-step-head">
                      <strong>{s.title}</strong>
                      <span className="task-step-meta">
                        {statusLabel(s.status)}
                        {s.agentId ? ` · ${agentName(s.agentId)}` : ''}
                        {s.attempts > 1 ? ` · 第 ${s.attempts} 次尝试` : ''}
                      </span>
                    </div>
                    {s.description && <p className="task-step-desc">{s.description}</p>}
                    {s.acceptance && s.acceptance.length > 0 && (
                      <ul className="task-step-accept">
                        {s.acceptance.map((a, i) => (
                          <li key={i}>{a}</li>
                        ))}
                      </ul>
                    )}
                    {s.error && (
                      <div className="task-inline-error">
                        <AlertTriangle size={13} /> {s.error}
                      </div>
                    )}
                    {s.status === 'completed' && s.output && (
                      <details className="task-step-output">
                        <summary>查看步骤产出</summary>
                        <pre>{s.output}</pre>
                      </details>
                    )}
                  </div>
                </li>
              ))}
            </ol>
          )}
          {plan.error && (
            <div className="task-inline-error">
              <AlertTriangle size={13} /> {plan.error}
            </div>
          )}
        </div>
      )}

      {showRevisions && revisions.length > 0 && (
        <div className="task-revisions">
          <h3>计划版本历史</h3>
          {[...revisions].reverse().map((r) => (
            <details key={r.id} className="task-revision">
              <summary>
                <span className="task-rev-ver">v{r.version}</span>
                <span className="task-rev-kind">
                  {r.kind === 'submitted'
                    ? '主控提交'
                    : r.kind === 'edited'
                      ? '你修改'
                      : r.kind === 'approved'
                        ? '已批准'
                        : '反馈快照'}
                </span>
                <span className="task-rev-time">{fmtTime(r.createdAt)}</span>
                <span className="task-rev-comment">{r.comment}</span>
              </summary>
              <div className="task-revision-body">
                <p className="task-revision-summary">{r.summary}</p>
                {r.steps.map((s, i) => (
                  <div key={i} className="task-revision-step">
                    <strong>
                      {i + 1}. {s.title}
                    </strong>
                    <p>{s.instruction}</p>
                  </div>
                ))}
              </div>
            </details>
          ))}
        </div>
      )}
    </div>
  );

  return (
    <div className="task-page">
      <header className="task-head">
        <div className="task-head-top">
          <button type="button" className="task-back" onClick={() => navigate('/board')}>
            <ArrowLeft size={15} /> 看板
          </button>
          <button type="button" className="task-back" onClick={() => navigate('/inbox')}>
            <SquareKanban size={14} /> 收件箱
          </button>
        </div>
        <div className="task-head-row">
          <div className="task-head-main">
            <div className="task-title-row">
              <h1>{session?.title ?? (loading ? '加载中…' : '任务')}</h1>
              <span className={cx('task-phase-pill', phaseTone(phase))}>{TASK_PHASE_LABELS[phase]}</span>
            </div>
            <div className="task-meta">
              <span>
                <Sparkles size={12} /> 主控 {session?.agentName ?? agentName(wf?.runs.find((r) => r.kind === 'plan')?.agentId) ?? '—'}
              </span>
              <span title={session?.workspacePath}>
                <GitBranch size={12} /> {session?.branch ?? session?.workspaceName ?? '—'}
              </span>
              {elapsed !== null && (
                <span>
                  <Clock size={12} /> {ended ? `共 ${fmtDuration(elapsed)}` : `已进行 ${fmtDuration(elapsed)}`}
                </span>
              )}
              {session?.workspaceName && <span>{session.workspaceName}</span>}
            </div>
          </div>
          <div className="task-head-actions">
            <Button variant="ghost" size="sm" icon={<RefreshCw size={13} />} onClick={() => void load(true)}>
              刷新
            </Button>
            {running && wf?.canPause && (
              <Button variant="secondary" size="sm" icon={<Pause size={13} />} disabled={busy !== null} onClick={() => void act('pause')}>
                暂停
              </Button>
            )}
            {phase === 'clarifying' && (
              <Button
                variant="primary"
                size="sm"
                icon={running ? <Loader2 size={13} className="spin" /> : <Play size={13} />}
                disabled={busy !== null || running}
                onClick={() => void act('start')}
              >
                开始开发
              </Button>
            )}
            {planAwaiting && (
              <Button variant="primary" size="sm" icon={<Play size={13} />} disabled={busy !== null} onClick={() => void approve()}>
                批准并开始执行
              </Button>
            )}
            {phase === 'awaiting_acceptance' && (
              <Button variant="primary" size="sm" icon={<Check size={14} />} disabled={busy !== null} onClick={() => void accept()}>
                接受交付
              </Button>
            )}
            {!running && (phase === 'developing' || phase === 'verifying') && wf?.canRetry && (
              <Button variant="primary" size="sm" icon={<RotateCcw size={13} />} disabled={busy !== null} onClick={() => void act('retry')}>
                重试
              </Button>
            )}
            {!running && (phase === 'developing' || phase === 'verifying') && !wf?.canRetry && wf?.canStart && (
              <Button variant="primary" size="sm" icon={<Play size={13} />} disabled={busy !== null} onClick={() => void act('start')}>
                继续执行
              </Button>
            )}
          </div>
        </div>

        <div className="task-phasebar" aria-label="任务进度">
          {PHASE_ORDER.map((p, i) => {
            const state = phase === 'cancelled' ? (i === 0 ? 'done' : 'todo') : i < stageIndex ? 'done' : i === stageIndex ? 'current' : 'todo';
            return (
              <div key={p} className={cx('task-phasebar-seg', `is-${state}`)}>
                <span className="task-phasebar-dot">{state === 'done' ? <Check size={11} /> : i + 1}</span>
                <span className="task-phasebar-label">{TASK_PHASE_LABELS[p]}</span>
              </div>
            );
          })}
          {phase === 'cancelled' && <span className="task-cancelled-tag">任务已取消</span>}
        </div>
      </header>

      {attention && (
        <div className={cx('task-banner', attention.kind === 'approval' ? 'is-approval' : attention.kind === 'failure' ? 'is-danger' : 'is-wait')}>
          <AlertTriangle size={16} />
          <div>
            <strong>{attention.title}</strong>
            <p>{attention.detail}</p>
          </div>
        </div>
      )}

      {approvals.length > 0 && (
        <section className="task-approval-box">
          <div className="task-approval-title">
            <ShieldCheck size={16} /> 需要你批准的操作（{approvals.length}）
          </div>
          {approvals.map((ap) => (
            <div key={ap.id} className="task-approval-row">
              <div>
                <strong>{ap.title}</strong>
                <p>
                  {ap.agentName} 想执行 <code>{ap.toolName}</code>：{ap.detail || ap.target}
                </p>
              </div>
              <div className="task-approval-actions">
                <Button
                  size="sm"
                  variant="primary"
                  disabled={busy !== null}
                  onClick={() =>
                    void run(
                      `ap-${ap.id}`,
                      async () => {
                        await api.decideApproval(ap.id, 'approve_once', '');
                      },
                      '已允许本次操作',
                    )
                  }
                >
                  允许一次
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busy !== null}
                  onClick={() =>
                    void run(
                      `ap-${ap.id}`,
                      async () => {
                        await api.decideApproval(ap.id, 'deny', '用户在任务主页拒绝');
                      },
                      '已拒绝该操作',
                    )
                  }
                >
                  拒绝
                </Button>
              </div>
            </div>
          ))}
          <p className="task-approval-hint">更多审批可在「收件箱」集中处理。</p>
        </section>
      )}

      <nav className="task-tabs" aria-label="任务视图">
        {TABS.map((t) => {
          const count =
            t.key === 'process'
              ? events.length
              : t.key === 'artifacts'
                ? (wf?.artifacts.length ?? 0)
                : t.key === 'verify'
                  ? reviewArtifacts.length
                  : undefined;
          return (
            <button key={t.key} type="button" className={cx('task-tab', tab === t.key && 'is-active')} onClick={() => setTab(t.key)}>
              {t.label}
              {count !== undefined && count > 0 && <span className="task-tab-count">{count}</span>}
            </button>
          );
        })}
      </nav>

      {tab === 'overview' && (
        <div className="task-overview">
          <div className="task-col-main">
            {/* 此刻 */}
            <section className="task-card task-now-card">
              <div className="task-now-head">
                <div>
                  <div className="task-eyebrow">此刻</div>
                  <h2 className="task-now-title">{nextActionText(phase, { planAwaiting, running, pauseKind: plan?.pauseKind })}</h2>
                </div>
                {running && (
                  <span className="task-running-chip">
                    <Loader2 size={13} className="spin" /> 进行中
                  </span>
                )}
              </div>
              {phase === 'cancelled' && (
                <div className="task-placeholder">
                  <AlertTriangle size={16} />
                  <div>
                    <strong>任务已取消</strong>
                    <p>历史记录、产出物和改动仍保留。如需重新开始，请新建任务。</p>
                  </div>
                </div>
              )}
              {plan && phase !== 'cancelled' && (steps.length > 0 || (plan.pauseReason && plan.status === 'paused' && plan.pauseKind !== 'plan_review')) && (
                <div className="task-progress">
                  {steps.length > 0 && (
                    <>
                      <div className="task-progress-label">
                        <span>{activeStepSeq ? `正在执行步骤 ${activeStepSeq}/${steps.length}` : `已完成 ${completedSteps}/${steps.length} 步`}</span>
                        <span>{steps.length ? Math.round((completedSteps / steps.length) * 100) : 0}%</span>
                      </div>
                      <div className="task-progress-track">
                        <div className="task-progress-fill" style={{ width: `${steps.length ? (completedSteps / steps.length) * 100 : 0}%` }} />
                      </div>
                    </>
                  )}
                  {plan.pauseReason && plan.status === 'paused' && plan.pauseKind !== 'plan_review' && (
                    <div className={cx('task-pause-reason', (plan.pauseKind === 'review_failed' || plan.pauseKind === 'review_error' || plan.pauseKind === 'step_failed' || plan.pauseKind === 'plan_failed' || plan.pauseKind === 'runtime_error' || plan.pauseKind === 'budget') && 'is-danger')}>
                      <strong>{pauseKindHint(plan.pauseKind)}</strong>
                      <p>{plan.pauseReason}</p>
                      <div className="task-pause-actions">
                        {wf?.canRetry && (
                          <Button size="sm" variant="secondary" icon={<RotateCcw size={13} />} disabled={busy !== null} onClick={() => void act('retry')}>
                            重试
                          </Button>
                        )}
                        {wf?.canStart && !wf?.canRetry && (
                          <Button size="sm" variant="secondary" icon={<Play size={13} />} disabled={busy !== null} onClick={() => void act('start')}>
                            继续
                          </Button>
                        )}
                      </div>
                    </div>
                  )}
                </div>
              )}

              {phase === 'awaiting_acceptance' && plan && (
                <div className="task-accept-card">
                  <div className="task-accept-main">
                    <div className="task-accept-title">
                      <ShieldCheck size={16} /> AI 认为已经完成，等待你验收
                    </div>
                    <p>
                      {steps.length} 个步骤已完成，验证已通过。接受交付后会标记为「已交付」；不接受可以继续修改或打回重做。
                    </p>
                    <p className="task-accept-note">交付物保留在任务工作区（{session?.branch ?? '当前分支'}），不会自动提交或合并到主分支。</p>
                    <div className="task-accept-actions">
                      <Button variant="primary" icon={<Check size={14} />} disabled={busy !== null} onClick={() => void accept()}>
                        接受交付
                      </Button>
                      <Button
                        variant="secondary"
                        disabled={busy !== null}
                        onClick={() => {
                          setReplyMode('continue');
                          setNote('');
                        }}
                      >
                        继续修改
                      </Button>
                      <Button
                        variant="ghost"
                        disabled={busy !== null}
                        onClick={() => {
                          setReplyMode('rework');
                          setNote('');
                        }}
                      >
                        打回重做
                      </Button>
                    </div>
                    {replyMode && (replyMode === 'continue' || replyMode === 'rework') && phase === 'awaiting_acceptance' && (
                      <div className="task-reply-box">
                        <textarea
                          className="task-textarea"
                          rows={3}
                          autoFocus
                          value={note}
                          placeholder={
                            replyMode === 'continue'
                              ? '还想继续改什么？主控会保留当前改动，重新规划并给出新计划等你确认。'
                              : '为什么不接受？写清问题，主控会带着反馈重新规划。'
                          }
                          onChange={(e) => setNote(e.target.value)}
                        />
                        <div className="task-reply-actions">
                          <Button variant="primary" size="sm" disabled={busy !== null} onClick={() => void submitReply()}>
                            {replyMode === 'continue' ? '提交并重新规划' : '打回重做'}
                          </Button>
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={() => {
                              setReplyMode(null);
                              setNote('');
                            }}
                          >
                            取消
                          </Button>
                        </div>
                      </div>
                    )}
                  </div>
                </div>
              )}

              {phase === 'delivered' && (
                <div className="task-delivered-card">
                  <div className="task-delivered-title">
                    <Check size={16} /> 已验收交付
                  </div>
                  <p>
                    你在 {fmtTime(wf?.acceptedAt ?? null)} 接受了这次交付。变更仍在任务工作区，需要时可在对话页的上下文面板手动提交或合并。
                  </p>
                </div>
              )}

              {phase === 'clarifying' && replyMode === null && (
                <div className="task-clarify-hint">
                  <MessageSquare size={15} />
                  <div>
                    <strong>先聊清需求，再开始开发</strong>
                    <p>在下方和主控确认目标、范围与验收标准；准备好后点击右上角「开始开发」，主控才会拆计划。你也可以直接点「开始开发」，让主控根据当前对话整理需求与计划。</p>
                  </div>
                </div>
              )}
            </section>

            {/* 计划待确认时的重写输入 */}
            {replyMode === 'rewrite' && planAwaiting && (
              <section className="task-card">
                <div className="task-card-head">
                  <div className="task-card-title">
                    <RotateCcw size={15} />
                    <h2>让主控重写计划</h2>
                  </div>
                </div>
                <p className="task-plan-note">当前计划会保留在版本历史中。可以写清你希望怎么改，留空则由主控按对话重新判断。</p>
                <textarea
                  className="task-textarea"
                  rows={3}
                  autoFocus
                  value={note}
                  placeholder="例如：不要新增依赖；先写测试；步骤拆细一点……"
                  onChange={(e) => setNote(e.target.value)}
                />
                <div className="task-plan-actions">
                  <span className="task-grow" />
                  <Button variant="ghost" size="sm" onClick={() => setReplyMode(null)}>
                    取消
                  </Button>
                  <Button variant="primary" size="sm" icon={<RefreshCw size={13} />} disabled={busy !== null} onClick={() => void submitReply()}>
                    重写计划
                  </Button>
                </div>
              </section>
            )}

            {planCard}

            {/* 与主控对话 / 补充说明 */}
            <section className="task-card task-chat-card">
              <div className="task-card-head">
                <div className="task-card-title">
                  <MessageSquare size={16} />
                  <h2>与主控沟通</h2>
                  {phase === 'clarifying' && <Badge variant="accent">需求澄清</Badge>}
                </div>
                <span className="task-muted">{useInstruction ? '补充说明会在下一步开始前生效' : '对话会保留在本任务中'}</span>
              </div>
              <div className="task-chat-log">
                {messages.length === 0 && (
                  <div className="task-chat-empty">
                    <Sparkles size={15} /> 还没有对话。描述你想做的东西，主控会先和你确认需求。
                  </div>
                )}
                {messages.map((m) => {
                  if (m.role === 'error') {
                    return (
                      <div key={m.id} className="task-msg is-error">
                        <AlertTriangle size={13} /> <div>{m.content}</div>
                      </div>
                    );
                  }
                  return (
                    <div key={m.id} className={cx('task-msg', m.role === 'user' ? 'is-user' : 'is-agent')}>
                      <div className="task-msg-role">{m.role === 'user' ? '你' : session?.agentName ?? '主控'}</div>
                      <div className="task-msg-body">
                        {m.content ? <div className="task-msg-text">{m.content}</div> : null}
                        {m.toolCalls && m.toolCalls.length > 0 && (
                          <div className="task-msg-tools">
                            {m.toolCalls.map((tc) => (
                              <span key={tc.id} className={cx('task-tool-chip', tc.success === false && 'is-fail')} title={tc.result ?? tc.arguments}>
                                {tc.success === false ? <X size={11} /> : tc.success ? <Check size={11} /> : <Loader2 size={11} />}
                                {tc.name}
                              </span>
                            ))}
                          </div>
                        )}
                        {m.stopped ? <div className="task-msg-meta">已停止生成</div> : null}
                      </div>
                    </div>
                  );
                })}
                {session?.running && (
                  <div className="task-msg is-agent is-pending">
                    <div className="task-msg-role">{session.agentName || '主控'}</div>
                    <div className="task-msg-body">
                      <span className="task-typing">
                        <Loader2 size={13} className="spin" /> 正在处理…
                      </span>
                    </div>
                  </div>
                )}
              </div>
              <div className="task-composer">
                <textarea
                  className="task-textarea"
                  rows={2}
                  value={chatText}
                  placeholder={
                    useInstruction
                      ? '补充一条要求（例如：不要改某个文件、优先修复某问题），主控下一步开始前会看到…'
                      : phase === 'clarifying'
                        ? '描述需求，或回答主控的澄清问题…（Enter 发送，Shift+Enter 换行）'
                        : '继续和主控沟通…'
                  }
                  onChange={(e) => setChatText(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                      e.preventDefault();
                      void sendChat();
                    }
                  }}
                />
                <Button variant="primary" size="sm" icon={<Send size={13} />} disabled={busy !== null || !chatText.trim()} onClick={() => void sendChat()}>
                  {useInstruction ? '添加补充说明' : '发送'}
                </Button>
              </div>
            </section>
          </div>

          <aside className="task-col-side">
            <section className="task-card task-side-card">
              <h3>任务信息</h3>
              <dl className="task-facts">
                <div>
                  <dt>当前阶段</dt>
                  <dd>
                    <span className={cx('task-phase-pill is-small', phaseTone(phase))}>{TASK_PHASE_LABELS[phase]}</span>
                  </dd>
                </div>
                <div>
                  <dt>主控 Agent</dt>
                  <dd>{session?.agentName ?? '—'}</dd>
                </div>
                <div>
                  <dt>工作区</dt>
                  <dd title={session?.workspacePath}>{session?.workspaceName ?? '—'}</dd>
                </div>
                <div>
                  <dt>分支</dt>
                  <dd className="mono">{session?.branch ?? '直接目录（未隔离）'}</dd>
                </div>
                <div>
                  <dt>创建时间</dt>
                  <dd>{fmtTime(startTime?.created ?? session?.createdAt ?? null)}</dd>
                </div>
                <div>
                  <dt>最近活动</dt>
                  <dd>{fmtTime(session?.lastMessageAt ?? events[events.length - 1]?.startedAt ?? null)}</dd>
                </div>
                <div>
                  <dt>计划版本</dt>
                  <dd>{plan ? `v${plan.version ?? 1}` : '—'}</dd>
                </div>
              </dl>
              <div className="task-side-links">
                <button type="button" className="task-link" onClick={() => navigate(`/chat/${encodeURIComponent(taskId)}`)}>
                  <MessageSquare size={13} /> 在对话页打开（上下文 / Git 操作）
                </button>
                <button type="button" className="task-link" onClick={() => navigate('/inbox')}>
                  <SquareKanban size={13} /> 查看收件箱
                </button>
              </div>
            </section>

            <section className="task-card task-side-card">
              <div className="task-side-head">
                <h3>最近动态</h3>
                <button type="button" className="task-link" onClick={() => setTab('process')}>
                  查看全部
                </button>
              </div>
              <ul className="task-mini-feed">
                {[...events]
                  .slice(-6)
                  .reverse()
                  .map((ev) => (
                    <li key={ev.id} className={cx(`is-${ev.status}`)}>
                      <span className="task-feed-dot" />
                      <div>
                        <div className="task-feed-title">{ev.title}</div>
                        <div className="task-feed-meta">
                          {fmtTime(ev.endedAt ?? ev.startedAt)} · {ev.actorName}
                        </div>
                      </div>
                    </li>
                  ))}
                {events.length === 0 && <li className="task-muted">暂无动态</li>}
              </ul>
            </section>

            {showCancel && (
              <div className="task-danger-zone">
                <button
                  type="button"
                  className="task-cancel-link"
                  disabled={busy !== null}
                  onClick={() => {
                    if (window.confirm('取消这个任务？已完成的改动与历史记录会保留，但自动流程会停止。')) void act('cancel');
                  }}
                >
                  取消任务
                </button>
              </div>
            )}
          </aside>
        </div>
      )}

      {tab === 'process' && (
        <section className="task-card task-events-card">
          <div className="task-card-head">
            <div className="task-card-title">
              <ListChecks size={16} />
              <h2>任务过程</h2>
              <span className="task-muted">共 {events.length} 条事件：从需求、计划、执行到验证与你的一举一动</span>
            </div>
            {running && (
              <Badge variant="accent" dot>
                实时更新中
              </Badge>
            )}
          </div>
          {events.length === 0 && <div className="task-placeholder">还没有过程记录。开始开发后，每一步都会留痕。</div>}
          <div className="task-timeline">
            {[...events].reverse().map((ev) => {
              const open = !!openEvents[ev.id];
              const hasDetail = !!ev.detail || Object.keys(ev.payload ?? {}).length > 0;
              return (
                <div key={ev.id} className={cx('task-event', `is-${ev.status}`)}>
                  <div className="task-event-rail">
                    <span className="task-event-dot" />
                  </div>
                  <div className="task-event-body">
                    <button
                      type="button"
                      className="task-event-head"
                      disabled={!hasDetail}
                      onClick={() => hasDetail && setOpenEvents((o) => ({ ...o, [ev.id]: !o[ev.id] }))}
                    >
                      <span className="task-event-phase">{EVENT_PHASE_LABEL[ev.phase] ?? ev.phase}</span>
                      <span className="task-event-title">{ev.title}</span>
                      <span className="task-event-meta">
                        {ev.actorName} · {fmtTime(ev.startedAt)}
                        {ev.endedAt && ev.endedAt > ev.startedAt ? ` · ${fmtDuration(ev.endedAt - ev.startedAt)}` : ''}
                      </span>
                      {hasDetail && (open ? <ChevronDown size={14} /> : <ChevronRight size={14} />)}
                    </button>
                    {open && hasDetail && (
                      <div className="task-event-detail">
                        {ev.detail && <pre>{ev.detail}</pre>}
                        {typeof ev.payload?.command === 'string' && <p className="task-muted mono">$ {ev.payload.command}</p>}
                      </div>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      )}

      {tab === 'changes' && (
        <section className="task-card">
          <div className="task-card-head">
            <div className="task-card-title">
              <GitBranch size={16} />
              <h2>改动</h2>
            </div>
            <Button
              variant="ghost"
              size="sm"
              icon={<RefreshCw size={13} />}
              onClick={() =>
                void api
                  .gitStatus(taskId)
                  .then(setGit)
                  .catch(() => setGit(null))
              }
            >
              刷新
            </Button>
          </div>
          {!git && <div className="task-placeholder">正在读取工作区状态…</div>}
          {git && (
            <>
              <dl className="task-git-facts">
                <div>
                  <dt>工作目录</dt>
                  <dd className="mono">{git.worktreePath ?? git.repoRoot ?? session?.cwd ?? '—'}</dd>
                </div>
                <div>
                  <dt>当前分支</dt>
                  <dd className="mono">{git.currentBranch ?? '—'}</dd>
                </div>
                <div>
                  <dt>目标分支</dt>
                  <dd className="mono">{git.baseBranch ?? (git.isWorktree ? '—' : '直接在主目录工作')}</dd>
                </div>
                <div>
                  <dt>提交</dt>
                  <dd className="mono">{git.head ? git.head.slice(0, 10) : '—'}</dd>
                </div>
              </dl>
              {git.changedFiles.length === 0 ? (
                <div className="task-placeholder">
                  <ShieldCheck size={16} />
                  <div>
                    <strong>{git.dirty ? '工作区有未列出的改动' : '工作区干净'}</strong>
                    <p>还没有检测到未提交的文件改动。所有改动只在本任务工作区，交付不会自动提交或合并。</p>
                  </div>
                </div>
              ) : (
                <ul className="task-file-list">
                  {git.changedFiles.map((f) => (
                    <li key={f.path}>
                      <span className="task-file-status">{f.status}</span>
                      <span className="mono">{f.path}</span>
                    </li>
                  ))}
                </ul>
              )}
              <p className="task-accept-note">需要提交或合并时，请点击右侧「在对话页打开」，在上下文面板中手动操作。</p>
            </>
          )}
        </section>
      )}

      {tab === 'verify' && (
        <section className="task-card">
          <div className="task-card-head">
            <div className="task-card-title">
              <ShieldCheck size={16} />
              <h2>验证</h2>
            </div>
            <span className="task-muted">验证者为只读评审：检查改动、运行测试并给出结论</span>
          </div>
          {reviewRuns.length === 0 && reviewArtifacts.length === 0 && (
            <div className="task-placeholder">
              <ShieldCheck size={16} />
              <div>
                <strong>还没有验证记录</strong>
                <p>主控完成计划步骤后，验证者会自动开始只读检查并给出通过/退回结论。</p>
              </div>
            </div>
          )}
          {reviewRuns.length > 0 && (
            <div className="task-review-runs">
              {reviewRuns.map((r) => (
                <div key={r.id} className={cx('task-review-pill', `is-${r.status}`)}>
                  {r.status === 'completed' ? <Check size={13} /> : r.status === 'running' ? <Loader2 size={13} className="spin" /> : <X size={13} />}
                  {agentName(r.agentId)} · {r.status === 'completed' ? '已完成评审' : r.status === 'running' ? '评审中' : '未通过 / 出错'}
                  <span className="task-muted">{fmtTime(r.startedAt)}</span>
                </div>
              ))}
            </div>
          )}
          <div className="task-verify-artifacts">
            {reviewArtifacts.map((a) => (
              <div key={a.id} className="task-verify-item">
                <div className="task-verify-head">
                  <strong>{a.title}</strong>
                  <span className="task-muted">{fmtTime(a.createdAt)}</span>
                </div>
                <pre>{readableMultiline(a.content) || '（无结论文本）'}</pre>
              </div>
            ))}
          </div>
        </section>
      )}

      {tab === 'artifacts' && (
        <section className="task-card">
          <div className="task-card-head">
            <div className="task-card-title">
              <FileText size={16} />
              <h2>产出物</h2>
              <span className="task-muted">共 {wf?.artifacts.length ?? 0} 项：计划、步骤产出与验证结论</span>
            </div>
          </div>
          {(wf?.artifacts.length ?? 0) === 0 && (
            <div className="task-placeholder">
              <FileText size={16} />
              <div>
                <strong>还没有产出物</strong>
                <p>计划、每个步骤的执行结果与验证结论都会收集在这里。</p>
              </div>
            </div>
          )}
          <ul className="task-artifact-list">
            {[...(wf?.artifacts ?? [])]
              .sort((a, b) => b.createdAt - a.createdAt)
              .map((a) => {
                const open = !!openArtifacts[a.id];
                return (
                  <li key={a.id} className="task-artifact">
                    <button type="button" className="task-artifact-head" onClick={() => setOpenArtifacts((o) => ({ ...o, [a.id]: !o[a.id] }))}>
                      <span className={cx('task-artifact-type', `is-${a.type}`)}>{ARTIFACT_LABEL[a.type] ?? a.type}</span>
                      <span className="task-artifact-title">{a.title}</span>
                      <span className="task-artifact-time">{fmtTime(a.createdAt)}</span>
                      {open ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
                    </button>
                    {open && (
                      <div className="task-artifact-body">
                <pre>{readableMultiline(a.content) || '（空）'}</pre>
                      </div>
                    )}
                  </li>
                );
              })}
          </ul>
        </section>
      )}
    </div>
  );
}
