import { useCallback, useEffect, useMemo, useState } from 'react';
import '../styles/ops.css';
import {
  CheckCircle2,
  CircleAlert,
  Clock,
  ListTodo,
  MoonStar,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Rocket,
  ShieldCheck,
  Trash2,
  XCircle,
} from 'lucide-react';
import { api, errMsg } from '../api';
import type { Agent, NightJob, NightJobAskFallback, NightJobInput, NightJobStatus, NightReport, Workspace } from '../types';
import { Badge, Button, Field, Input, Modal, Select, Switch, Textarea, EmptyState } from '../components/ui';
import { useToast } from '../components/ToastProvider';
import { useInvalidate } from '../lib/events';
import { cx } from '../lib/cx';
import { formatDate, relativeTime } from '../lib/format';
import { navigate } from '../router';

const STATUS_LABEL: Record<NightJobStatus, string> = {
  queued: '已排期',
  running: '执行中',
  awaiting_plan: '待确认计划',
  awaiting_acceptance: '待你验收',
  completed: '已完成',
  failed: '失败',
  cancelled: '已取消',
};

const STATUS_VARIANT: Record<NightJobStatus, 'neutral' | 'accent' | 'success' | 'danger' | 'warn' | 'purple' | 'outline'> = {
  queued: 'outline',
  running: 'accent',
  awaiting_plan: 'warn',
  awaiting_acceptance: 'warn',
  completed: 'success',
  failed: 'danger',
  cancelled: 'neutral',
};

const ASK_FALLBACK_OPTIONS: Array<{ value: NightJobAskFallback; label: string }> = [
  { value: 'inherit', label: '跟随全局夜航守卫' },
  { value: 'deny', label: '直接拒绝（推荐）' },
  { value: 'allow', label: '自动放行（写审计记录）' },
];

function toLocalInput(ts: number): string {
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

function tonightAt(hour: number, minute = 0): number {
  const d = new Date();
  d.setHours(hour, minute, 0, 0);
  if (d.getTime() <= Date.now()) d.setDate(d.getDate() + 1);
  return d.getTime();
}

export function NightShiftPage() {
  const toast = useToast();
  const [jobs, setJobs] = useState<NightJob[]>([]);
  const [report, setReport] = useState<NightReport | null>(null);
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [agents, setAgents] = useState<Agent[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [modalOpen, setModalOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [prompt, setPrompt] = useState('');
  const [title, setTitle] = useState('');
  const [workspaceId, setWorkspaceId] = useState('');
  const [agentId, setAgentId] = useState('');
  const [scheduled, setScheduled] = useState(() => toLocalInput(tonightAt(23, 0)));
  const [autoApprovePlan, setAutoApprovePlan] = useState(false);
  const [askFallback, setAskFallback] = useState<NightJobAskFallback>('inherit');

  const load = useCallback(async (silent = false) => {
    try {
      if (!silent) setLoading(true);
      const res = await api.getNightShift();
      setJobs(res.jobs);
      setReport(res.report);
      setError(null);
    } catch (e) {
      if (!silent) setError(errMsg(e, '加载夜航队列失败'));
    } finally {
      if (!silent) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load(false);
    const timer = window.setInterval(() => {
      if (document.visibilityState !== 'hidden') void load(true);
    }, 6000);
    return () => window.clearInterval(timer);
  }, [load]);

  useInvalidate(['night', 'tasks', 'workflow', 'inbox'], () => void load(true));

  const refresh = async () => {
    setRefreshing(true);
    await load(true);
    setRefreshing(false);
  };

  const openCreate = async () => {
    setEditingId(null);
    setPrompt('');
    setTitle('');
    setWorkspaceId('');
    setAgentId('');
    setScheduled(toLocalInput(tonightAt(23, 0)));
    setAutoApprovePlan(false);
    setAskFallback('inherit');
    setFormError(null);
    setModalOpen(true);
    try {
      const [w, a] = await Promise.all([api.getWorkspaces(), api.listAgents()]);
      setWorkspaces(w.workspaces || []);
      setAgents(a.agents || []);
    } catch {
      /* 工作区与 Agent 为可选信息，加载失败仍可创建任务 */
    }
  };

  const openEdit = async (job: NightJob) => {
    if (job.status !== 'queued') return;
    setEditingId(job.id);
    setPrompt(job.prompt);
    setTitle(job.title);
    setWorkspaceId(job.workspaceId || '');
    setAgentId(job.agentId || '');
    setScheduled(toLocalInput(job.scheduledFor));
    setAutoApprovePlan(job.autoApprovePlan);
    setAskFallback(job.askFallback ?? 'inherit');
    setFormError(null);
    setModalOpen(true);
    try {
      const [w, a] = await Promise.all([api.getWorkspaces(), api.listAgents()]);
      setWorkspaces(w.workspaces || []);
      setAgents(a.agents || []);
    } catch {
      /* 工作区与 Agent 为可选信息，加载失败仍可编辑任务 */
    }
  };

  const submit = async () => {
    if (!prompt.trim()) {
      setFormError('请写清楚夜航任务要做的事');
      return;
    }
    const ts = new Date(scheduled).getTime();
    if (!Number.isFinite(ts)) {
      setFormError('请选择有效的计划开工时间');
      return;
    }
    const body: NightJobInput = {
      prompt: prompt.trim(),
      title: title.trim() || undefined,
      workspaceId: workspaceId || null,
      agentId: agentId || null,
      scheduledFor: ts,
      autoApprovePlan,
      askFallback,
    };
    setSaving(true);
    setFormError(null);
    try {
      if (editingId) {
        await api.updateNightJob(editingId, body);
        toast.success('夜航任务已更新');
      } else {
        await api.createNightJob(body);
        toast.success(autoApprovePlan ? '已加入夜航：到点自动开工并确认计划' : '已加入夜航：到点开工，计划等你确认');
      }
      setModalOpen(false);
      await load(true);
    } catch (e) {
      setFormError(errMsg(e, editingId ? '更新夜航任务失败' : '创建夜航任务失败'));
    } finally {
      setSaving(false);
    }
  };

  const runAction = async (job: NightJob, action: 'run' | 'approve' | 'cancel' | 'delete') => {
    if (action === 'cancel' && !window.confirm(`取消夜航任务「${job.title}」吗？已产生的改动会保留在任务工作区。`)) return;
    if (action === 'delete' && !window.confirm(`从夜航队列移除「${job.title}」吗？不会删除已创建的任务。`)) return;
    setBusyId(job.id);
    try {
      if (action === 'run') {
        await api.runNightJob(job.id);
        toast.success('已请求立即开始，队列会按顺序执行');
      } else if (action === 'approve') {
        await api.approveNightJob(job.id);
        toast.success('计划已确认，AI 继续执行');
      } else if (action === 'cancel') {
        await api.cancelNightJob(job.id);
        toast.success('夜航任务已取消');
      } else {
        await api.deleteNightJob(job.id);
        toast.success('已从队列移除');
      }
      await load(true);
    } catch (e) {
      toast.error(errMsg(e, '操作失败'));
    } finally {
      setBusyId(null);
    }
  };

  const counts = report?.counts;
  const activeJobs = useMemo(
    () => jobs.filter((j) => ['running', 'awaiting_plan', 'awaiting_acceptance'].includes(j.status) || j.status === 'queued'),
    [jobs]
  );
  const finishedJobs = useMemo(
    () => jobs.filter((j) => ['completed', 'failed', 'cancelled'].includes(j.status)),
    [jobs]
  );

  return (
    <div className="night-page">
      <header className="night-head">
        <div>
          <div className="night-eyebrow"><MoonStar size={13} /> 夜航 · 把不需要你盯着的工作留到晚上</div>
          <h1>夜航</h1>
          <p>把想做的改进排进队列。到点后 AI 会按顺序开工、自己确认计划、完成开发与验证；遇到失败会停下并说明原因，绝不乱改。早上打开就是一份可以直接决定和验收的早报。</p>
        </div>
        <div className="night-head-actions">
          <Button variant="ghost" size="sm" icon={<RefreshCw size={13} className={cx(refreshing && 'spin')} />} onClick={() => void refresh()}>
            刷新
          </Button>
          <Button variant="primary" size="sm" icon={<Plus size={14} />} onClick={() => void openCreate()}>
            安排夜航任务
          </Button>
        </div>
      </header>

      {error && (
        <div className="ov-error" role="alert">
          {error}
          <button type="button" onClick={() => void load(false)}>重试</button>
        </div>
      )}

      <section className="night-stats" aria-label="夜航概览">
        <div className="night-stat"><span>排队中</span><strong>{jobs.filter((j) => j.status === 'queued').length}</strong><em>到点自动开工</em></div>
        <div className="night-stat"><span>执行中</span><strong>{counts?.active ?? 0}</strong><em>同一时间只跑一件</em></div>
        <div className="night-stat is-warn"><span>待你确认计划</span><strong>{counts?.awaitingPlan ?? 0}</strong><em>关掉自动确认时出现</em></div>
        <div className="night-stat is-accent"><span>待你验收</span><strong>{counts?.awaitingAcceptance ?? 0}</strong><em>早报里优先看</em></div>
        <div className="night-stat is-ok"><span>已完成</span><strong>{counts?.completed ?? 0}</strong><em>可接受交付</em></div>
        <div className="night-stat is-danger"><span>失败</span><strong>{counts?.failed ?? 0}</strong><em>不会自动重试</em></div>
      </section>

      <div className="night-layout">
        <section className="night-queue" aria-label="夜航队列">
          <div className="night-section-head">
            <div>
              <h2>队列与进展</h2>
              <p>从 {formatDate(report?.since ?? Date.now())} 至今 · 最近同步 {relativeTime(report?.generatedAt)}</p>
            </div>
            <Badge variant="outline" mono>{jobs.length} 项</Badge>
          </div>

          {loading ? (
            <div className="ov-loading">正在加载夜航队列…</div>
          ) : jobs.length === 0 ? (
            <EmptyState
              icon={<MoonStar size={22} />}
              title="夜航队列还是空的"
              description="写下一件希望 AI 在你休息时推进的事，例如整理文档、补一组测试或修复一个已知问题。"
              action={<Button variant="primary" icon={<Plus size={14} />} onClick={() => void openCreate()}>安排第一件夜航任务</Button>}
            />
          ) : (
            <>
              {activeJobs.length > 0 && (
                <div className="night-group">
                  <div className="night-group-title"><span className="night-dot is-live" /> 进行中的安排 <Badge variant="neutral">{activeJobs.length}</Badge></div>
                  {activeJobs.map((job) => (
                    <NightJobCard key={job.id} job={job} busy={busyId === job.id} onAction={runAction} onEdit={(j) => void openEdit(j)} />
                  ))}
                </div>
              )}
              {finishedJobs.length > 0 && (
                <div className="night-group">
                  <div className="night-group-title"><span className="night-dot" /> 已结束的记录 <Badge variant="neutral">{finishedJobs.length}</Badge></div>
                  {finishedJobs.map((job) => (
                    <NightJobCard key={job.id} job={job} busy={busyId === job.id} onAction={runAction} onEdit={(j) => void openEdit(j)} />
                  ))}
                </div>
              )}
            </>
          )}
        </section>

        <aside className="night-report" aria-label="早报">
          <div className="night-report-head">
            <div className="night-report-icon"><Rocket size={17} /></div>
            <div>
              <h2>{report?.title || '夜航早报'}</h2>
              <p>每次打开都会按当前队列重新汇总</p>
            </div>
          </div>
          {report ? (
            <>
              {report.highlights.length > 0 && (
                <ul className="night-highlights">
                  {report.highlights.map((h, i) => <li key={i}>{h}</li>)}
                </ul>
              )}
              <div className="night-report-counts">
                <button type="button" onClick={() => navigate('/inbox')}>
                  <strong>{report.awaitingAcceptance}</strong><span>等你验收</span>
                </button>
                <span className="night-report-count"><strong>{report.pendingPlans}</strong><span>待确认计划</span></span>
                <span className="night-report-count"><strong>{report.pendingApprovals}</strong><span>待批敏感动作</span></span>
              </div>
              {report.groups.filter((g) => g.jobs.length > 0).map((group) => (
                <div key={group.key} className="night-report-group">
                  <div className="night-report-group-head">
                    <strong>{group.label}<Badge variant="outline">{group.jobs.length}</Badge></strong>
                    <span>{group.description}</span>
                  </div>
                  {group.jobs.slice(0, 4).map((job) => (
                    <button key={job.id} type="button" className="night-report-row" onClick={() => job.taskId && navigate(`/tasks/${job.taskId}`)} disabled={!job.taskId}>
                      <span className="night-report-row-title">{job.title}</span>
                      <span className="night-report-row-meta">{job.taskPhaseLabel || STATUS_LABEL[job.status]}{job.error ? ` · ${job.error}` : ''}</span>
                    </button>
                  ))}
                </div>
              ))}
              {report.recommendations.length > 0 && (
                <div className="night-next">
                  <div className="night-next-title"><ListTodo size={13} /> 接下来可以做什么</div>
                  {report.recommendations.map((rec) => (
                    <div key={rec.id} className="night-next-item">
                      <strong>{rec.title}</strong>
                      <span>{rec.detail}</span>
                      {rec.taskId && <button type="button" onClick={() => navigate(`/tasks/${rec.taskId}`)}>查看任务</button>}
                    </div>
                  ))}
                </div>
              )}
              <div className="night-report-foot">
                <ShieldCheck size={13} />
                夜航遵守动作级权限：需要你确认的动作由夜航守卫处理——默认直接拒绝并告知 Agent 换方案，只有你明确设为自动放行才执行，且会留下审计记录。
              </div>
            </>
          ) : (
            <div className="ov-loading">正在汇总早报…</div>
          )}
        </aside>
      </div>

      <Modal
        open={modalOpen}
        onClose={() => !saving && setModalOpen(false)}
        title={editingId ? '编辑夜航任务' : '安排一件夜航任务'}
        subtitle={editingId ? '只有还在排队的任务可以修改；已开始的任务保持原策略。' : '到点自动开工，按计划执行、开发和验证。它只做你写下的这一件事。'}
        width={640}
        footer={
          <>
            <Button onClick={() => setModalOpen(false)} disabled={saving}>取消</Button>
            <Button variant="primary" icon={<MoonStar size={14} />} loading={saving} onClick={() => void submit()}>
              {editingId ? '保存修改' : '加入夜航队列'}
            </Button>
          </>
        }
      >
        <div className="form-stack">
          <Field label="要做什么" htmlFor="night-prompt" required hint="把目标、范围和不希望改动的地方写清楚，便于自动验收。">
            <Textarea
              id="night-prompt"
              rows={5}
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              placeholder="例如：为设置页的导出说明补全键盘操作提示，并补一组对应测试；不要改 API 行为。"
              maxLength={20000}
            />
          </Field>
          <Field label="标题（可选）" htmlFor="night-title" hint="留空时自动取任务描述的第一行。">
            <Input id="night-title" value={title} onChange={(e) => setTitle(e.target.value)} placeholder="例如：补齐设置页的无障碍提示" maxLength={120} />
          </Field>
          <div className="form-grid-2">
            <Field label="工作区（可选）" hint="不选时由系统使用默认工作区。">
              <Select value={workspaceId} onChange={(e) => setWorkspaceId(e.target.value)}>
                <option value="">使用默认工作区</option>
                {workspaces.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}
              </Select>
            </Field>
            <Field label="主控 Agent（可选）">
              <Select value={agentId} onChange={(e) => setAgentId(e.target.value)}>
                <option value="">使用默认主控</option>
                {agents.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
              </Select>
            </Field>
          </div>
          <Field label="计划开工时间" htmlFor="night-schedule" required>
            <Input id="night-schedule" type="datetime-local" value={scheduled} onChange={(e) => setScheduled(e.target.value)} />
          </Field>
          <div className="night-quick-times">
            <span>快捷时间</span>
            <button type="button" onClick={() => setScheduled(toLocalInput(Date.now() + 30_000))}>30 秒后</button>
            <button type="button" onClick={() => setScheduled(toLocalInput(tonightAt(23, 0)))}>今晚 23:00</button>
            <button type="button" onClick={() => setScheduled(toLocalInput(tonightAt(8, 0)))}>明早 08:00</button>
          </div>
          <label className="night-switch-row">
            <Switch checked={autoApprovePlan} onChange={setAutoApprovePlan} label="自动确认执行计划" />
            <div>
              <strong>自动确认执行计划</strong>
              <span>无人值守默认关闭：计划会停下等你确认；开启后 AI 生成计划就直接开始开发（高风险动作仍按下方守卫策略处理）。</span>
            </div>
          </label>
          <Field
            label="无人值守时遇到「先问我」的动作"
            hint="只影响夜航自动运行期间需要你批准的动作（如推送、读密钥、删除）；白天交互审批不变。默认跟随全局夜航守卫，全局默认是直接拒绝。"
          >
            <Select value={askFallback} onChange={(e) => setAskFallback(e.target.value as NightJobAskFallback)}>
              {ASK_FALLBACK_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>{opt.label}</option>
              ))}
            </Select>
          </Field>
          <div className="night-safety-note">
            <CircleAlert size={14} />
            夜航不会绕过权限：策略为「禁止」的动作始终被拦下；策略为「先问我」的动作按上面的守卫处理，默认直接拒绝并写进结果，不会挂起等待。任务失败会停下并写明原因，不会整夜重试。
          </div>
          {formError && <div className="inline-error">{formError}</div>}
        </div>
      </Modal>
    </div>
  );
}

function NightJobCard({
  job,
  busy,
  onAction,
  onEdit,
}: {
  job: NightJob;
  busy: boolean;
  onAction: (job: NightJob, action: 'run' | 'approve' | 'cancel' | 'delete') => Promise<void>;
  onEdit: (job: NightJob) => void;
}) {
  return (
    <article className={cx('night-card', `is-${job.status}`)}>
      <div className="night-card-main">
        <div className="night-card-top">
          <Badge variant={STATUS_VARIANT[job.status]} dot>{STATUS_LABEL[job.status]}</Badge>
          {job.taskPhaseLabel && <Badge variant="outline">{job.taskPhaseLabel}</Badge>}
          {job.autoApprovePlan && <Badge variant="neutral">自动确认计划</Badge>}
          {job.askFallback === 'deny' && <Badge variant="neutral">守卫：拒绝需批准动作</Badge>}
          {job.askFallback === 'allow' && <Badge variant="warn">守卫：自动放行</Badge>}
          <span className="night-card-time" title={`排期 ${formatDate(job.scheduledFor)}`}><Clock size={12} /> {job.status === 'queued' ? formatDate(job.scheduledFor) : relativeTime(job.startedAt ?? job.createdAt)}</span>
        </div>
        <button type="button" className="night-card-title" onClick={() => job.taskId && navigate(`/tasks/${job.taskId}`)} disabled={!job.taskId}>
          {job.title}
        </button>
        <p className="night-card-prompt">{job.prompt}</p>
        <div className="night-card-meta">
          <span>工作区 · {job.workspaceName || '默认'}</span>
          {job.startedAt && <span>开始于 {formatDate(job.startedAt)}</span>}
          {job.finishedAt && <span>结束于 {formatDate(job.finishedAt)}</span>}
        </div>
        {job.error && (
          <div className="night-card-error"><XCircle size={14} /> {job.error}</div>
        )}
      </div>
      <div className="night-card-actions">
        {job.status === 'queued' && (
          <Button size="sm" variant="primary" icon={<Play size={13} />} loading={busy} onClick={() => void onAction(job, 'run')}>
            立即开始
          </Button>
        )}
        {job.status === 'queued' && (
          <Button size="sm" variant="ghost" icon={<Pencil size={13} />} disabled={busy} onClick={() => onEdit(job)}>
            编辑
          </Button>
        )}
        {job.status === 'awaiting_plan' && (
          <Button size="sm" variant="primary" icon={<CheckCircle2 size={13} />} loading={busy} onClick={() => void onAction(job, 'approve')}>
            确认计划
          </Button>
        )}
        {job.status === 'awaiting_acceptance' && job.taskId && (
          <Button size="sm" variant="primary" icon={<Rocket size={13} />} onClick={() => navigate(`/tasks/${job.taskId}`)}>
            去验收
          </Button>
        )}
        {(job.status === 'completed' || job.status === 'failed') && job.taskId && (
          <Button size="sm" variant="secondary" icon={<Rocket size={13} />} onClick={() => navigate(`/tasks/${job.taskId}`)}>
            打开任务
          </Button>
        )}
        {['queued', 'running', 'awaiting_plan', 'awaiting_acceptance'].includes(job.status) && (
          <Button size="sm" variant="ghost" loading={busy} onClick={() => void onAction(job, 'cancel')}>
            取消
          </Button>
        )}
        {job.status !== 'running' && (
          <Button size="sm" variant="ghost" ariaLabel="从队列移除" icon={<Trash2 size={13} />} loading={busy} onClick={() => void onAction(job, 'delete')} />
        )}
      </div>
    </article>
  );
}
