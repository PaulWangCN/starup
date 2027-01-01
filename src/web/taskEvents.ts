import { randomUUID as uuid } from 'crypto';
import { Store } from './store';
import { splitReviewGradesBlock } from './reviewCriteria';
import { parseVerificationRecord } from './verificationRecord';
import { canonicalToolName, normalizeToolArgs } from './tools';
import {
  SessionRow,
  TaskArtifact,
  TaskEvent,
  TaskEventPhase,
  TaskEventType,
} from './types';

export interface TaskEventInput {
  type: TaskEventType;
  phase?: TaskEventPhase;
  actorKind?: 'user' | 'agent' | 'system' | 'tool';
  actorName?: string;
  title: string;
  detail?: string;
  status?: 'running' | 'done' | 'failed' | 'stopped' | 'waiting' | 'info';
  parentId?: string | null;
  runId?: string | null;
  startedAt?: number;
  endedAt?: number | null;
  artifactId?: string | null;
  payload?: Record<string, any>;
}

const FAILURE_PAUSE = new Set(['plan_failed', 'step_failed', 'review_failed', 'review_error', 'runtime_error', 'budget']);

export function phaseForStageKind(kind: string | undefined): TaskEventPhase {
  switch (kind) {
    case 'discussion':
      return 'understand';
    case 'planning':
      return 'plan';
    case 'execution':
      return 'execute';
    case 'review':
    case 'testing':
      return 'verify';
    case 'done':
      return 'accept';
    default:
      return 'system';
  }
}

/** 工具事件分类，供 runner 记录与旧记录投影共用。 */
export function toolEventType(toolName: string): { type: TaskEventType; phase: TaskEventPhase } {
  // 统一按 canonical 名判断：旧名 write_file/edit_file/apply_patch → file_changed、exec_command → command_run
  // 经 canonicalToolName 归一后同样命中。
  const name = canonicalToolName(toolName);
  if (name === 'write' || name === 'edit' || name === 'apply_patch') {
    return { type: 'file_changed', phase: 'execute' };
  }
  if (name === 'bash') return { type: 'command_run', phase: 'execute' };
  return { type: 'tool_call', phase: 'execute' };
}

export function isTestCommand(command: string): boolean {
  return /\b(npm|pnpm|yarn|bun)\s+(run\s+)?test\b|\b(vitest|jest|pytest|mocha|ava|playwright\s+test|go\s+test|cargo\s+test|dotnet\s+test|mvn\s+test|gradle\s+test)\b/i.test(
    command
  );
}

export class TaskEventLog {
  private projected = new Set<string>();

  constructor(private store: Store) {}

  /** 批量读取投影标记，供单次请求内的多次 ensureProjected（如度量聚合）复用。 */
  primeProjected(taskIds: string[]): void {
    if (taskIds.length === 0) return;
    const marks = this.store.getSettingsByPrefix('task_events_projected:');
    for (const id of taskIds) {
      if (marks.get(this.projectionKey(id)) === '1') this.projected.add(id);
    }
  }

  /** 记录一条任务事件；sessionId 可以是任务主会话或隐藏的步骤会话（自动归到根任务）。 */
  record(sessionId: string, input: TaskEventInput): TaskEvent | null {
    const root = this.resolveRootTask(sessionId);
    if (!root) return null;
    this.ensureProjected(root.id);
    const now = Date.now();
    const startedAt = input.startedAt ?? now;
    const event: Omit<TaskEvent, 'seq'> = {
      id: `evt-${uuid()}`,
      taskId: root.id,
      type: input.type,
      phase: input.phase ?? 'system',
      actorKind: input.actorKind ?? 'system',
      actorName: input.actorName ?? '系统',
      title: input.title,
      detail: input.detail ?? '',
      status: input.status ?? 'info',
      parentId: input.parentId ?? null,
      runId: input.runId ?? null,
      startedAt,
      endedAt: input.endedAt ?? null,
      artifactId: input.artifactId ?? null,
      payload: input.payload ?? {},
    };
    // seq 由 store.insertTaskEvent 统一分配并返回，事件记录不再绕过 store 直接 prepare。
    return this.store.insertTaskEvent(event);
  }

  private resolveRootTask(sessionId: string): SessionRow | null {
    const row = this.store.getSessionRow(sessionId);
    if (!row) return null;
    if (row.kind === 'task') return row;
    if (row.kind === 'step' && row.parentTaskId) {
      const parent = this.store.getSessionRow(row.parentTaskId);
      return parent && parent.kind === 'task' ? parent : null;
    }
    return null;
  }

  /** 旧数据投影：任务第一次需要事件时间线时，把消息/阶段历史/计划/步骤/评审投影成事件并落库。 */
  private projectionKey(taskId: string): string {
    return `task_events_projected:${taskId}`;
  }
  ensureProjected(taskId: string): void {
    if (this.projected.has(taskId) || this.store.getSetting(this.projectionKey(taskId)) === '1') {
      this.projected.add(taskId);
      return;
    }
    const row = this.store.getSessionRow(taskId);
    if (!row || row.kind !== 'task') return;
    const board = row.boardId ? this.store.getBoardRow(row.boardId) : null;
    const agents = new Map(this.store.listAgentRows().map((a) => [a.id, a.name] as const));
    const stageName = (id: string | null) => board?.stages.find((s) => s.id === id)?.name ?? id ?? '';
    const stageKind = (id: string | null) => board?.stages.find((s) => s.id === id)?.kind;
    const messages = this.store.listMessages(taskId);
    const history = this.store.listTaskHistory(taskId);
    const plan = this.store.getTaskPlan(taskId);
    const steps = this.store.listPlanSteps(taskId);
    const runs = this.store.listTaskRuns(taskId);
    const artifacts = this.store.listTaskArtifacts(taskId);
    if (messages.length === 0 && !plan && runs.length === 0 && artifacts.length === 0 && history.length <= 1) {
      this.store.setSetting(this.projectionKey(taskId), '1');
      this.projected.add(taskId);
      return;
    }

    interface Draft {
      at: number;
      order: number;
      input: TaskEventInput;
    }
    const drafts: Draft[] = [];
    let order = 0;
    const push = (at: number, input: TaskEventInput) => drafts.push({ at, order: order++, input });

    push(row.createdAt, {
      type: 'task_created',
      phase: 'understand',
      actorKind: 'user',
      actorName: '你',
      title: `创建任务：${row.title}`,
      detail: row.description || '',
      status: 'done',
    });

    for (const m of messages) {
      if (m.role === 'user') {
        push(m.createdAt, {
          type: 'user_message',
          phase: 'understand',
          actorKind: 'user',
          actorName: '你',
          title: clip(firstLine(m.content), 60),
          detail: m.content,
          status: 'done',
          payload: { messageId: m.id },
        });
      } else if (m.role === 'assistant') {
        if (m.content.trim()) {
          push(m.createdAt, {
            type: 'agent_message',
            phase: 'understand',
            actorKind: 'agent',
            actorName: row.agentName,
            title: clip(firstLine(m.content), 60),
            detail: m.content,
            status: 'done',
            payload: { messageId: m.id },
          });
        }
        (m.toolCalls ?? []).forEach((call, i) => {
          // 旧记录投影：历史工具调用可能记录旧名（exec_command 等）与旧参数键，先归一到 canonical 名与参数再分类、提取命令。
          const canonicalName = canonicalToolName(call.name);
          const args = normalizeToolArgs(canonicalName, parseArgs(call.arguments));
          const cmd = canonicalName === 'bash' ? String((args as any)?.command ?? '') : '';
          const cls = isTestCommand(cmd)
            ? ({ type: 'test_result', phase: 'verify' } as const)
            : toolEventType(canonicalName);
          push(m.createdAt + i, {
            ...cls,
            actorKind: 'agent',
            actorName: row.agentName,
            title: cmd ? `${call.name} · ${clip(firstLine(cmd), 48)}` : call.name,
            detail: safeJson(args),
            status: call.success === false ? 'failed' : 'done',
            payload: { toolName: call.name, projected: true },
          });
        });
      } else if (m.role === 'system') {
        push(m.createdAt, {
          type: 'info',
          phase: 'system',
          actorKind: 'system',
          actorName: '系统',
          title: clip(firstLine(m.content), 60),
          detail: m.content,
          status: 'info',
          payload: { messageId: m.id },
        });
      } else if (m.role === 'error') {
        push(m.createdAt, {
          type: 'failure',
          phase: 'system',
          actorKind: 'system',
          actorName: '系统',
          title: clip(firstLine(m.content), 60) || '执行出错',
          detail: m.content,
          status: 'failed',
        });
      }
    }

    history.slice(1).forEach((h) => {
      push(h.changedAt, {
        type: 'stage_changed',
        phase: phaseForStageKind(stageKind(h.toStatus)),
        actorKind: 'system',
        actorName: '系统',
        title: `进入「${stageName(h.toStatus)}」`,
        detail: `${stageName(h.fromStatus)} → ${stageName(h.toStatus)}`,
        status: 'done',
        payload: { from: h.fromStatus, to: h.toStatus },
      });
    });

    if (plan) {
      // 新架构由总控直驱，不再提交分步计划；无步骤的旧行不再投影出「0 步计划」的伪事件。
      if (steps.length > 0) {
        push(plan.createdAt, {
          type: 'plan_submitted',
          phase: 'plan',
          actorKind: 'agent',
          actorName: agentDisplay(agents, (board?.coordinatorAgentId || steps[0]?.agentId || row.agentId) ?? '') || '主控',
          title: `提交执行计划（${steps.length} 步）`,
          detail: plan.summary,
          status: 'done',
          payload: { version: plan.version ?? 1, projected: true },
        });
        if (plan.approvedAt) {
          push(plan.approvedAt, {
            type: 'plan_approved',
            phase: 'plan',
            actorKind: 'user',
            actorName: '你',
            title: '批准执行计划',
            status: 'done',
          });
        }
      }
      if (plan.pauseKind && plan.pauseKind !== 'plan_review' && plan.pauseKind !== 'manual' && plan.pauseKind !== 'awaiting_user') {
        push(Math.max(plan.updatedAt, plan.createdAt + 1), {
          type: 'paused',
          phase: plan.pauseKind === 'plan_failed' ? 'plan' : plan.pauseKind === 'review_error' || plan.pauseKind === 'review_failed' ? 'verify' : 'execute',
          actorKind: 'system',
          actorName: '系统',
          title: plan.pauseReason || pauseTitle(plan.pauseKind),
          detail: plan.error || '',
          status: FAILURE_PAUSE.has(plan.pauseKind) ? 'failed' : 'waiting',
          payload: { pauseKind: plan.pauseKind },
        });
      }
      if (plan.acceptedAt) {
        push(plan.acceptedAt, {
          type: 'accepted',
          phase: 'accept',
          actorKind: 'user',
          actorName: '你',
          title: '验收通过，任务交付',
          status: 'done',
        });
      }
    }

    const stepTitle = (id: string | null) => steps.find((s) => s.id === id)?.title ?? '';
    for (const s of steps) {
      if (s.startedAt) {
        push(s.startedAt, {
          type: 'step_started',
          phase: 'execute',
          actorKind: 'agent',
          actorName: agentDisplay(agents, s.agentId) || s.agentId,
          title: `开始：${s.title}`,
          detail: s.description || '',
          status: s.status === 'running' ? 'running' : 'done',
          payload: { stepId: s.id, seq: s.seq, projected: true },
        });
      }
      const terminal = ['completed', 'failed', 'blocked', 'skipped', 'cancelled'].includes(s.status);
      if (terminal && (s.finishedAt || s.startedAt)) {
        const failed = s.status === 'failed' || s.status === 'blocked';
        push(s.finishedAt ?? s.startedAt!, {
          type: 'step_finished',
          phase: 'execute',
          actorKind: 'agent',
          actorName: agentDisplay(agents, s.agentId) || s.agentId,
          title:
            s.status === 'completed'
              ? `完成：${s.title}`
              : failed
                ? `失败：${s.title}`
                : `${s.status === 'skipped' ? '跳过' : '停止'}：${s.title}`,
          detail: failed ? s.error || s.output || '' : s.output || '',
          status: failed ? 'failed' : s.status === 'completed' ? 'done' : 'stopped',
          startedAt: s.startedAt ?? s.finishedAt!,
          endedAt: s.finishedAt ?? s.startedAt!,
          payload: { stepId: s.id, seq: s.seq, status: s.status, projected: true },
        });
      }
    }

    for (const run of runs) {
      if (run.kind === 'step') continue;
      const isReview = run.kind === 'review';
      push(run.startedAt, {
        type: 'run_started',
        phase: isReview ? 'verify' : 'plan',
        actorKind: 'agent',
        actorName: agentDisplay(agents, run.agentId) || run.agentId,
        title: isReview ? `验证：${stepTitle(run.stepId) ? `${stepTitle(run.stepId)} · ` : ''}${run.kind === 'review' ? '评审' : ''}` : '主控开始制定计划',
        status: 'running',
        runId: run.id,
        payload: { kind: run.kind, projected: true },
      });
      if (run.finishedAt) {
        push(run.finishedAt, {
          type: 'run_finished',
          phase: isReview ? 'verify' : 'plan',
          actorKind: 'agent',
          actorName: agentDisplay(agents, run.agentId) || run.agentId,
          title: run.status === 'completed' ? (isReview ? '验证运行结束' : '计划生成结束') : run.status === 'stopped' ? '已停止' : '运行失败',
          detail: run.error || run.summary || '',
          status: run.status === 'completed' ? 'done' : run.status === 'stopped' ? 'stopped' : 'failed',
          startedAt: run.startedAt,
          endedAt: run.finishedAt,
          runId: run.id,
          payload: { kind: run.kind, projected: true },
        });
      }
    }

    for (const art of artifacts) {
      if (art.type === 'review') {
        const passed = reviewPassed(art);
        // 逐条验收结果块只用于结构化展示：事件详情保留人类可读正文，逐条结果放入 payload。
        const parsed = splitReviewGradesBlock(art.content);
        const failed = parsed.grades.filter((g) => !g.passed);
        push(art.createdAt, {
          type: 'review_submitted',
          phase: 'verify',
          actorKind: 'agent',
          actorName: agentDisplay(agents, runs.find((r) => r.kind === 'review')?.agentId ?? '') || '验证者',
          title: art.title || (passed ? '验证通过' : '验证未通过'),
          detail: parsed.body,
          status: passed ? 'done' : 'failed',
          artifactId: art.id,
          payload: {
            passed,
            projected: true,
            ...(parsed.grades.length
              ? {
                  totalCriteria: parsed.grades.length,
                  passedCriteria: parsed.grades.length - failed.length,
                  failedCriteriaIds: failed.map((g) => g.criteriaId),
                  grades: parsed.grades.map((g) => ({
                    criteriaId: g.criteriaId,
                    stepSeq: g.stepSeq,
                    stepTitle: g.stepTitle,
                    criterion: g.text,
                    passed: g.passed,
                    evidence: g.evidence,
                  })),
                }
              : {}),
          },
        });
      }
    }

    drafts.sort((a, b) => a.at - b.at || a.order - b.order);
    drafts.forEach((d, i) => {
      const input = d.input;
      this.store.insertTaskEvent({
        id: `evt-${uuid()}`,
        taskId,
        seq: i + 1,
        type: input.type,
        phase: input.phase ?? 'system',
        actorKind: input.actorKind ?? 'system',
        actorName: input.actorName ?? '系统',
        title: input.title,
        detail: input.detail ?? '',
        status: input.status ?? 'info',
        parentId: input.parentId ?? null,
        runId: input.runId ?? null,
        startedAt: input.startedAt ?? d.at,
        endedAt: input.endedAt ?? null,
        artifactId: input.artifactId ?? null,
        payload: { ...(input.payload ?? {}), projected: true },
      });
    });
    this.store.setSetting(this.projectionKey(taskId), '1');
    this.projected.add(taskId);
  }
}

function firstLine(text: string): string {
  return (text || '').split(/\r?\n/).find((l) => l.trim())?.trim() ?? '';
}
function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}
function parseArgs(raw: string | undefined): any {
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    return { raw };
  }
}
function safeJson(value: unknown): string {
  try {
    const s = JSON.stringify(value ?? {});
    return s.length > 4000 ? `${s.slice(0, 4000)}…` : s;
  } catch {
    return '';
  }
}
function agentDisplay(agents: Map<string, string>, agentId: string | null | undefined): string {
  if (!agentId) return '';
  return agents.get(agentId) ?? agentId.replace(/^builtin-/, '');
}
export function reviewPassed(art: Pick<TaskArtifact, 'title' | 'content'>): boolean {
  // 结构化验证记录以 record.passed 为准（避免摘要正文里的措辞影响判定）。
  const record = parseVerificationRecord(art.content);
  if (record) return record.passed;
  const title = art.title || '';
  if (/验收未通过/.test(title)) return false;
  if (/验收通过/.test(title)) return true;
  const head = `${art.title}\n${art.content}`.slice(0, 600);
  if (/未通过|不通过|未达标|阻塞|blocked|failed/i.test(head)) return false;
  return /通过|passed|pass\b|approved/i.test(head);
}
function pauseTitle(kind: string): string {
  switch (kind) {
    case 'plan_failed':
      return '计划生成失败';
    case 'step_failed':
      return '步骤执行失败';
    case 'review_failed':
      return '验证未通过，需要返工';
    case 'review_error':
      return '验证执行出错';
    case 'runtime_error':
      return '工作流执行出错';
    case 'budget':
      return '已达到自动执行上限';
    case 'gate':
      return '等待人工确认';
    case 'interrupted_by_update':
      return '应用更新，任务将自动继续';
    default:
      return '任务已暂停';
  }
}

/** 读取事件（含旧数据的一次性投影），可按 afterSeq 增量拉取。 */
export function listTaskEventsWithProjection(store: Store, taskId: string, afterSeq = 0): TaskEvent[] {
  new TaskEventLog(store).ensureProjected(taskId);
  return store.listTaskEvents(taskId, afterSeq);
}
