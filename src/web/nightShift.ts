/**
 * StarUp 2.4 夜航队列：把任务排到夜里，到点交给编排器串行执行；
 * 可自动批准执行计划，早报按「已完成 / 待你验收 / 待确认计划 / 失败」聚合。
 * 不引入第二套调度器：到点仍走 runner.createTask + orchestrator，与手动创建任务完全一致。
 */
import { WebStore } from './store';
import {
  BadRequestError,
  ConflictError,
  NotFoundError,
  NightJob,
  NightJobAskFallback,
  NightJobInput,
  NightJobStatus,
  NightReport,
  NightReportGroup,
} from './types';
import { buildInbox } from './inbox';
import { isFailurePause } from './taskPhase';
import { normalizeAskFallback } from './policy';
import { COORDINATOR_AGENT_ID } from './roles';

/** 夜航任务级 ask 兜底：缺省 inherit；非法取值直接 400，避免静默放宽。 */
function parseAskFallback(input: Record<string, any>, fallback: NightJobAskFallback): NightJobAskFallback {
  if (input.askFallback === undefined || input.askFallback === null || input.askFallback === '') return fallback;
  const parsed = normalizeAskFallback(input.askFallback);
  if (!parsed) throw new BadRequestError('askFallback 只能是 inherit、deny 或 allow');
  return parsed;
}

export interface NightRunnerLike {
  createTask(body: any): Promise<{ task: { id: string }; runId: string | null }>;
}

export interface NightOrchestratorLike {
  getWorkflow(taskId: string): any;
  approvePlan(taskId: string): any;
  start(taskId: string): any;
  cancel(taskId: string): any;
}

const ACTIVE_STATUSES: NightJobStatus[] = ['queued', 'running'];

export function nightReportWindow(now = Date.now()): { since: number; until: number } {
  const d = new Date(now);
  const start = new Date(now);
  if (d.getHours() < 12) {
    // 凌晨到中午：从昨天 18:00 开始算「昨晚」
    start.setDate(start.getDate() - 1);
    start.setHours(18, 0, 0, 0);
  } else {
    start.setHours(0, 0, 0, 0);
  }
  return { since: start.getTime(), until: now };
}

export function parseScheduleTime(v: unknown, fallback: number): number {
  if (v === undefined || v === null || v === '') return fallback;
  const n = typeof v === 'number' ? v : Date.parse(String(v));
  if (!Number.isFinite(n) || n <= 0) throw new BadRequestError('执行时间不是合法时间');
  return Math.floor(n);
}

export class NightShiftService {
  private timer: NodeJS.Timeout | null = null;
  private processing = false;
  private stopped = false;
  private approving = new Set<string>();

  constructor(
    private readonly store: WebStore,
    private readonly runner: NightRunnerLike,
    private readonly orchestrator: NightOrchestratorLike,
    private readonly onChange: (entity: string, id?: string) => void = () => {},
    private readonly tickMs = 5000
  ) {}

  /** 启动定时巡检；在测试中可传入 autoStart=false 手动调用 tick()。 */
  start(autoStart = true): void {
    if (!autoStart || this.timer) return;
    this.timer = setInterval(() => {
      void this.tick().catch(() => {
        /* 定时巡检失败不终止进程，下个周期重试 */
      });
    }, this.tickMs);
    this.timer.unref?.();
    setImmediate(() => {
      void this.tick().catch(() => {});
    });
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private emit(id?: string): void {
    try {
      this.onChange('night', id);
    } catch {
      /* 广播失败不影响队列 */
    }
  }

  private enrich(job: NightJob): NightJob {
    const ws = job.workspaceId ? this.store.getWorkspaceRow(job.workspaceId) : null;
    let taskTitle: string | null = null;
    let taskPhase: string | null = null;
    let taskPhaseLabel: string | null = null;
    if (job.taskId) {
      try {
        const row = this.store.getSessionRow(job.taskId);
        taskTitle = row?.title ?? null;
        const wf = this.orchestrator.getWorkflow(job.taskId);
        taskPhase = wf.phase ?? null;
        taskPhaseLabel = wf.phaseLabel ?? null;
      } catch {
        /* 任务或工作流已不存在时仍保留队列记录 */
      }
    }
    // 夜航任务固定由内置总控执行：历史旧 agentId 的展示统一回退总控。
    return { ...job, agentId: COORDINATOR_AGENT_ID, workspaceName: ws?.name ?? null, taskTitle, taskPhase, taskPhaseLabel };
  }

  listJobs(): NightJob[] {
    return this.store.listNightJobs().map((j) => this.enrich(j));
  }

  getJob(id: string): NightJob {
    const job = this.store.getNightJob(id);
    if (!job) throw new NotFoundError('夜航任务不存在');
    return this.enrich(job);
  }

  createJob(input: NightJobInput & Record<string, any>): NightJob {
    const prompt = typeof input?.prompt === 'string' ? input.prompt.trim() : '';
    if (!prompt) throw new BadRequestError('请填写夜航任务要做的事');
    if (prompt.length > 20000) throw new BadRequestError('任务描述过长（最多 20000 字符）');
    let workspaceId = typeof input.workspaceId === 'string' && input.workspaceId.trim() ? input.workspaceId.trim() : null;
    if (workspaceId) {
      if (!this.store.getWorkspaceRow(workspaceId)) throw new BadRequestError('指定的工作区不存在');
    }
    // Agent 管理已删除：夜航任务固定由内置总控执行，忽略请求传入的 agentId。
    const agentId = COORDINATOR_AGENT_ID;
    // 历史旧 agentId 不再校验：运行时与展示统一回退内置总控。
    let title = typeof input.title === 'string' ? input.title.trim() : '';
    if (!title) {
      const first = prompt.split(/\r?\n/)[0].trim();
      title = first.length > 48 ? `${first.slice(0, 48)}…` : first;
    }
    if (title.length > 120) throw new BadRequestError('标题过长（最多 120 字符）');
    const now = Date.now();
    const scheduledFor = parseScheduleTime(input.scheduledFor, now);
    // 无人值守失败关闭：夜航任务默认不自动批准计划，必须由用户显式开启 autoApprovePlan。
    const autoApprovePlan = typeof input.autoApprovePlan === 'boolean' ? input.autoApprovePlan : false;
    const askFallback = parseAskFallback(input, 'inherit');
    const job: NightJob = {
      id: `nj-${now.toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
      title,
      prompt,
      workspaceId,
      workspaceName: null,
      agentId,
      scheduledFor,
      status: 'queued',
      taskId: null,
      taskTitle: null,
      taskPhase: null,
      taskPhaseLabel: null,
      autoApprovePlan,
      askFallback,
      error: '',
      createdAt: now,
      startedAt: null,
      finishedAt: null,
    };
    this.store.insertNightJob(job);
    this.emit(job.id);
    return this.enrich(job);
  }

  /** 修改排队中的任务时间或自动批准策略；已开始的任务不可改。 */
  updateJob(id: string, input: Partial<NightJobInput> & Record<string, any>): NightJob {
    const cur = this.store.getNightJob(id);
    if (!cur) throw new NotFoundError('夜航任务不存在');
    if (cur.status !== 'queued') throw new BadRequestError('只有排队中的夜航任务可以修改');
    const patch: Partial<NightJob> = {};
    if (input.scheduledFor !== undefined) patch.scheduledFor = parseScheduleTime(input.scheduledFor, Date.now());
    if (typeof input.autoApprovePlan === 'boolean') patch.autoApprovePlan = input.autoApprovePlan;
    if (input.askFallback !== undefined) patch.askFallback = parseAskFallback(input, cur.askFallback);
    if (typeof input.title === 'string' && input.title.trim()) patch.title = input.title.trim().slice(0, 120);
    if (typeof input.prompt === 'string' && input.prompt.trim()) patch.prompt = input.prompt.trim();
    const next = this.store.updateNightJob(id, patch);
    if (!next) throw new NotFoundError('夜航任务不存在');
    this.emit(id);
    return this.enrich(next);
  }

  /** 立即排队执行；若是等待计划确认的任务，则立即批准。 */
  async runNow(id: string): Promise<NightJob> {
    const cur = this.store.getNightJob(id);
    if (!cur) throw new NotFoundError('夜航任务不存在');
    if (cur.status === 'queued') {
      this.store.updateNightJob(id, { scheduledFor: Date.now() });
      await this.tick();
      return this.getJob(id);
    }
    if (cur.status === 'awaiting_plan') return this.approveJob(id);
    if (cur.status === 'failed') throw new BadRequestError('失败任务不会自动重试，请到任务页处理原因后重新创建夜航任务');
    return this.getJob(id);
  }

  approveJob(id: string): NightJob {
    const job = this.store.getNightJob(id);
    if (!job) throw new NotFoundError('夜航任务不存在');
    if (!job.taskId) throw new BadRequestError('任务尚未开始，无可批准的计划');
    const wf = this.orchestrator.getWorkflow(job.taskId);
    if (wf.phase === 'plan_review' && wf.plan?.pauseKind === 'plan_review') {
      try {
        this.orchestrator.approvePlan(job.taskId);
      } catch (e) {
        if (!(e instanceof ConflictError)) throw e;
      }
      this.store.updateNightJob(id, { status: 'running', error: '' });
      this.emit(id);
      return this.getJob(id);
    }
    if (wf.phase === 'plan_review' && !wf.running) {
      try {
        this.orchestrator.start(job.taskId);
      } catch {
        /* 编排器会在状态中反映失败 */
      }
    }
    return this.getJob(id);
  }

  async cancelJob(id: string): Promise<NightJob> {
    const job = this.store.getNightJob(id);
    if (!job) throw new NotFoundError('夜航任务不存在');
    if (['completed', 'failed', 'cancelled'].includes(job.status)) throw new BadRequestError('任务已结束，无需取消');
    if (job.taskId) {
      try {
        const wf = this.orchestrator.getWorkflow(job.taskId);
        if (wf.phase !== 'delivered' && wf.phase !== 'cancelled') this.orchestrator.cancel(job.taskId);
      } catch {
        /* 若任务已不可取消，仍把队列项标记为取消 */
      }
    }
    const next = this.store.updateNightJob(id, { status: 'cancelled', finishedAt: Date.now() });
    this.emit(id);
    return next ? this.enrich(next) : this.getJob(id);
  }

  /** 手动移除排队项或历史记录；正在运行的任务必须先取消。 */
  removeJob(id: string): void {
    const job = this.store.getNightJob(id);
    if (!job) throw new NotFoundError('夜航任务不存在');
    if (job.status === 'running') throw new BadRequestError('任务正在运行，请先取消后再移除');
    this.store.deleteNightJob(id);
    this.emit(id);
  }

  /** 同步工作流进度到队列状态。 */
  private reconcileOne(job: NightJob): NightJob {
    if (!job.taskId || ['queued', 'completed', 'cancelled'].includes(job.status)) return job;
    let wf: any;
    try {
      wf = this.orchestrator.getWorkflow(job.taskId);
    } catch {
      if (job.status !== 'failed') {
        return this.store.updateNightJob(job.id, { status: 'failed', error: '关联任务已不存在', finishedAt: Date.now() }) ?? job;
      }
      return job;
    }
    const plan = wf.plan;
    const pauseKind = plan?.pauseKind ?? null;
    let patch: Partial<NightJob> | null = null;
    if (wf.phase === 'delivered') {
      if (job.status !== 'completed') patch = { status: 'completed', finishedAt: Date.now(), error: '' };
    } else if (wf.phase === 'cancelled') {
      if (job.status !== 'cancelled') patch = { status: 'cancelled', finishedAt: Date.now() };
    } else if (wf.phase === 'awaiting_acceptance') {
      if (job.status !== 'awaiting_acceptance') patch = { status: 'awaiting_acceptance' };
    } else if (wf.phase === 'plan_review' && pauseKind === 'plan_review' && !plan?.approvedAt) {
      if (job.autoApprovePlan) {
        if (!this.approving.has(job.id)) {
          this.approving.add(job.id);
          try {
            this.orchestrator.approvePlan(job.taskId);
            patch = { status: 'running', error: '' };
          } catch (e) {
            if (!(e instanceof ConflictError)) {
              patch = { status: 'failed', error: (e as Error)?.message || '自动批准计划失败', finishedAt: Date.now() };
            }
          } finally {
            this.approving.delete(job.id);
          }
        }
      } else if (job.status !== 'awaiting_plan') {
        patch = { status: 'awaiting_plan' };
      }
    } else if ((pauseKind && isFailurePause(pauseKind)) || plan?.status === 'failed') {
      if (job.status !== 'failed') {
        patch = {
          status: 'failed',
          error: String(plan?.error || plan?.pauseReason || '任务执行失败，请到任务页查看原因'),
          finishedAt: Date.now(),
        };
      }
    } else if (plan?.status === 'paused' && pauseKind) {
      if (job.status !== 'failed') {
        patch = { status: 'failed', error: String(plan?.pauseReason || '任务已暂停，需要人工处理后继续'), finishedAt: Date.now() };
      }
    } else if (wf.phase === 'plan_review' && !wf.running) {
      // 已批准的计划正在启动 run 的短暂时隙里不要误判为“等待确认”；未批准时才进入等待。
      if (!plan?.approvedAt && job.status !== 'awaiting_plan') patch = { status: 'awaiting_plan' };
    } else if (job.status === 'awaiting_plan' && (wf.running || plan?.approvedAt)) {
      patch = { status: 'running', error: '' };
    } else if (!wf.running && wf.phase === 'clarifying') {
      // 任务起始阶段可能有一个极短的异步空隙；若一直没有 run，才判定为需要人工
      if (job.status === 'running' && job.startedAt && Date.now() - job.startedAt > 30000) {
        patch = { status: 'failed', error: '任务创建后没有进入计划阶段，请到任务页查看', finishedAt: Date.now() };
      }
    }
    if (!patch) return job;
    const next = this.store.updateNightJob(job.id, patch);
    if (next) this.emit(job.id);
    return next ?? job;
  }

  private reconcileAll(): void {
    for (const job of this.store.listNightJobs()) {
      if (['queued', 'completed', 'cancelled'].includes(job.status)) continue;
      this.reconcileOne(job);
    }
  }

  private workflowIsBusy(job: NightJob): boolean {
    if (job.status !== 'running') return false;
    if (!job.taskId) return true;
    try {
      const wf = this.orchestrator.getWorkflow(job.taskId);
      return !!wf.running || wf.phase === 'developing' || wf.phase === 'verifying';
    } catch {
      return false;
    }
  }

  /** 巡检一次：同步状态 → 自动批准等待中的计划 → 取最早到期的排队项启动。 */
  async tick(now = Date.now()): Promise<void> {
    if (this.stopped || this.processing) return;
    this.reconcileAll();
    const jobs = this.store.listNightJobs();
    if (jobs.some((j) => this.workflowIsBusy(j))) return;
    const due = jobs
      .filter((j) => j.status === 'queued' && j.scheduledFor <= now)
      .sort((a, b) => a.scheduledFor - b.scheduledFor || a.createdAt - b.createdAt);
    if (!due.length) return;
    const job = due[0];
    this.processing = true;
    try {
      this.store.updateNightJob(job.id, { status: 'running', startedAt: Date.now(), error: '' });
      this.emit(job.id);
      const result = await this.runner.createTask({
        title: job.title,
        description: job.prompt,
        ...(job.workspaceId ? { workspaceId: job.workspaceId } : {}),
        agentId: COORDINATOR_AGENT_ID,
        autoFlow: true,
      });
      this.store.updateNightJob(job.id, { taskId: result.task.id, status: 'running' });
      this.emit(job.id);
    } catch (e: any) {
      this.store.updateNightJob(job.id, {
        status: 'failed',
        error: String(e?.message || e || '创建夜航任务失败'),
        finishedAt: Date.now(),
      });
      this.emit(job.id);
    } finally {
      this.processing = false;
    }
  }

  report(now = Date.now(), window?: { since?: number; until?: number }): NightReport {
    const defaults = nightReportWindow(now);
    const since = window?.since ?? defaults.since;
    const until = window?.until ?? defaults.until;
    if (!Number.isFinite(since) || !Number.isFinite(until) || since > until) throw new BadRequestError('早报时间范围不合法');
    const all = this.listJobs();
    const selected = all.filter((j) => {
      const at = j.finishedAt ?? j.startedAt ?? j.scheduledFor;
      return at >= since && at <= until;
    });
    const groups: NightReportGroup[] = [
      {
        key: 'completed',
        label: '已完成',
        description: '已交付（已验收或自动完成）',
        jobs: selected.filter((j) => j.status === 'completed'),
      },
      {
        key: 'awaitingAcceptance',
        label: '待你验收',
        description: 'AI 已完成开发与验证，等你接受交付',
        jobs: selected.filter((j) => j.status === 'awaiting_acceptance'),
      },
      {
        key: 'awaitingPlan',
        label: '待确认计划',
        description: '计划已生成，尚未批准执行',
        jobs: selected.filter((j) => j.status === 'awaiting_plan'),
      },
      {
        key: 'failed',
        label: '失败',
        description: '需要到任务页处理原因后重试',
        jobs: selected.filter((j) => j.status === 'failed'),
      },
      {
        key: 'active',
        label: '排队 / 运行中',
        description: '仍在夜航队列里等待或执行',
        jobs: selected.filter((j) => ACTIVE_STATUSES.includes(j.status)),
      },
      {
        key: 'cancelled',
        label: '已取消',
        description: '被取消的夜航任务',
        jobs: selected.filter((j) => j.status === 'cancelled'),
      },
    ];
    const count = (key: NightJobStatus | NightJobStatus[]) => {
      const keys = Array.isArray(key) ? key : [key];
      return selected.filter((j) => keys.includes(j.status)).length;
    };
    const counts = {
      total: selected.length,
      completed: count('completed'),
      awaitingAcceptance: count('awaiting_acceptance'),
      awaitingPlan: count('awaiting_plan'),
      failed: count('failed'),
      active: count(ACTIVE_STATUSES),
      cancelled: count('cancelled'),
    };
    const inbox = buildInbox(this.store);
    const approvalGroup = inbox.groups.find((g) => g.key === 'approval');
    const planGroup = inbox.groups.find((g) => g.key === 'plan');
    const acceptanceGroup = inbox.groups.find((g) => g.key === 'acceptance');
    const highlights: string[] = [];
    if (selected.length === 0) {
      highlights.push('这个时段没有夜航任务。你可以在睡前把任务排进夜航，让 AI 在你休息时继续推进。');
    } else {
      highlights.push(
        `共 ${selected.length} 项：已完成 ${counts.completed}、待你验收 ${counts.awaitingAcceptance}、待确认计划 ${counts.awaitingPlan}、失败 ${counts.failed}、进行中 ${counts.active}、已取消 ${counts.cancelled}。`
      );
      const firstFail = groups.find((g) => g.key === 'failed')?.jobs[0];
      if (firstFail) highlights.push(`失败项「${firstFail.title}」：${firstFail.error || '请到任务页查看原因'}`);
      const firstAccept = groups.find((g) => g.key === 'awaitingAcceptance')?.jobs[0];
      if (firstAccept) highlights.push(`「${firstAccept.title}」已完成，等待你验收交付。`);
      const firstPlan = groups.find((g) => g.key === 'awaitingPlan')?.jobs[0];
      if (firstPlan) highlights.push(`「${firstPlan.title}」的计划等待你确认，确认后才会继续写代码。`);
      if (counts.completed > 0 && counts.failed === 0 && counts.awaitingAcceptance === 0) {
        highlights.push('这轮夜航全部顺利完成，可以查看交付物或继续安排下一批。');
      }
    }
    const recommendations = inbox.groups
      .filter((g) => g.count > 0)
      .flatMap((g) =>
        g.items.slice(0, 3).map((item) => ({
          id: `${g.key}-${item.id}`,
          title: `${g.label}：${item.taskTitle}`,
          detail: item.summary || item.detail,
          ...(item.taskId ? { taskId: item.taskId } : {}),
        }))
      )
      .slice(0, 8);
    return {
      generatedAt: now,
      since,
      until,
      title: '夜航早报',
      counts,
      groups,
      highlights,
      recommendations,
      inboxTotal: inbox.total,
      pendingApprovals: approvalGroup?.count ?? 0,
      pendingPlans: planGroup?.count ?? 0,
      awaitingAcceptance: acceptanceGroup?.count ?? 0,
    };
  }
}
