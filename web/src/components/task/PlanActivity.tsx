// 规划活动：计划卡内的实时规划摘要 + 规划失败回看 + 规划运行历史列表。
// 规划进行中时按 sessionId 每秒轮询 `GET /api/sessions/:id/messages`（页面隐藏时跳过；卸载/空闲即停），
// 完整思考/正文/工具调用由 StepDetailDrawer 的会话模式展示（点击「查看规划过程」打开）。
import { useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, Check, ChevronDown, ChevronRight, Clock, Eye, History, Loader2, Minus, ShieldCheck } from 'lucide-react';
import { api, errMsg } from '../../api';
import type { MessagesResponse, PlanStep, TaskPlan, TaskRun, WorkflowView } from '../../types';
import { Button } from '../ui';
import { fmtDuration, fmtTime } from '../../lib/taskStatusText';
import { cx } from '../../lib/cx';
import { computePlanTiming, readPlanExtras } from './task-time';
import '../../styles/task-flow.css';

export interface PlanActivityProps {
  /** 任务全部运行记录（内部只取 kind==='plan'，按 startedAt 倒序）。 */
  runs: TaskRun[];
  /** 当前计划是否正在生成（plan.status==='planning' 且任务运行中、未暂停等待确认）。 */
  planning: boolean;
  /** 计划是否因规划失败而暂停（pauseKind==='plan_failed'）。 */
  planFailed: boolean;
  /** 计划错误摘要（计划卡已有错误展示，这里作为补充提示）。 */
  planError?: string | null;
  now: number;
  /** 打开指定规划运行的过程抽屉。 */
  onOpenRun: (run: TaskRun) => void;
}

interface MessageSnap {
  sid: string;
  data: MessagesResponse | null;
  error: string | null;
  loading: boolean;
}

function usePlanMessages(sessionId: string | null, live: boolean) {
  const reqSeqRef = useRef(0);
  const [snap, setSnap] = useState<MessageSnap | null>(null);

  useEffect(() => {
    const seq = ++reqSeqRef.current;
    if (!sessionId) return;
    let cancelled = false;
    let inFlight = false;
    setSnap((prev) =>
      prev && prev.sid === sessionId
        ? { ...prev, loading: !prev.data }
        : { sid: sessionId, data: null, error: null, loading: true },
    );
    const poll = async () => {
      if (inFlight) return;
      inFlight = true;
      try {
        const res = await api.getMessages(sessionId);
        if (cancelled || seq !== reqSeqRef.current) return;
        setSnap({ sid: sessionId, data: res, error: null, loading: false });
      } catch (e) {
        if (cancelled || seq !== reqSeqRef.current) return;
        const msg = errMsg(e, '读取规划会话失败');
        setSnap((prev) =>
          prev && prev.sid === sessionId
            ? { ...prev, error: msg, loading: false }
            : { sid: sessionId, data: null, error: msg, loading: false },
        );
      } finally {
        inFlight = false;
      }
    };
    void poll();
    if (!live) {
      return () => {
        cancelled = true;
      };
    }
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'hidden') return;
      void poll();
    }, 1000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [sessionId, live]);

  return sessionId && snap && snap.sid === sessionId ? snap : null;
}

const SUBMIT_TOOL = 'submit_plan';

function prettyToolName(name: string): string {
  return name === SUBMIT_TOOL ? 'submit_plan（提交计划）' : name;
}

function clip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

/** 把规划会话状态压缩成一句实时摘要：正在思考 / 正在调用工具 / 已生成 N 字 / 提交失败等。 */
export function describePlanActivity(data: MessagesResponse | null): string {
  if (!data) return '正在连接规划会话…';
  const live = data.live;
  if (live) {
    const runningTools = live.toolCalls.filter((t) => t.status === 'running');
    if (runningTools.length) {
      const t = runningTools[runningTools.length - 1];
      return `正在调用 ${prettyToolName(t.name)}…`;
    }
    if (live.toolCalls.length) {
      const last = live.toolCalls[live.toolCalls.length - 1];
      if (last.name === SUBMIT_TOOL) {
        return last.status === 'error' || last.success === false
          ? 'submit_plan 提交未通过，等待主控修正…'
          : '已调用 submit_plan，等待结果…';
      }
    }
    const contentLen = live.content.trim().length;
    const reasoningLen = live.reasoning.trim().length;
    if (contentLen > 0) return `正在生成计划正文（已生成 ${contentLen} 字）…`;
    if (reasoningLen > 0) return `正在思考（已思考 ${reasoningLen} 字）…`;
    if (live.toolCalls.length) {
      const last = live.toolCalls[live.toolCalls.length - 1];
      return `已完成 ${prettyToolName(last.name)}，等待下一步…`;
    }
    return data.running ? '主控正在思考…' : '规划会话已结束';
  }

  const messages = data.messages ?? [];
  const assistantChars = messages.reduce((n, m) => n + (m.role === 'assistant' ? (m.content?.length ?? 0) : 0), 0);
  const tools = messages.flatMap((m) => m.toolCalls ?? []);
  const lastSubmit = [...tools].reverse().find((t) => t.name === SUBMIT_TOOL);
  if (lastSubmit) {
    const failed = lastSubmit.success === false;
    if (failed) {
      const reason = lastSubmit.result ? `：${clip(lastSubmit.result, 80)}` : '';
      return `submit_plan 提交失败${reason}`;
    }
    return assistantChars > 0
      ? `已生成 ${assistantChars} 字，submit_plan 已提交`
      : 'submit_plan 已提交';
  }
  const lastError = [...messages].reverse().find((m) => m.role === 'error' || m.isError);
  if (lastError) return `规划出错：${clip(lastError.content || '未知错误', 80)}`;
  if (data.running) {
    return assistantChars > 0 ? `已生成 ${assistantChars} 字，正在继续规划…` : '主控正在思考…';
  }
  const lastAssistant = [...messages].reverse().find((m) => m.role === 'assistant');
  if (lastAssistant) {
    return assistantChars > 0 ? `已生成 ${assistantChars} 字` : '规划会话结束，未产生正文';
  }
  return '规划会话没有产生正文';
}

export default function PlanActivity({ runs, planning, planFailed, planError, now, onOpenRun }: PlanActivityProps) {
  const planRuns = useMemo(
    () => runs.filter((r) => r.kind === 'plan').sort((a, b) => b.startedAt - a.startedAt),
    [runs],
  );
  const activeRun = planRuns.find((r) => r.status === 'running') ?? null;
  const latestRun = planRuns[0] ?? null;
  const focusRun = activeRun ?? (planFailed ? latestRun : null);
  const focusLive = !!activeRun;
  const snap = usePlanMessages(focusRun?.sessionId ?? null, focusLive);
  // 只有规划进行中/规划运行在跑时才启用秒级时钟，避免整页任务页每秒重渲染。
  const tickActive = planning || !!activeRun;
  const [liveNow, setLiveNow] = useState(() => Date.now());
  useEffect(() => {
    if (!tickActive) return;
    setLiveNow(Date.now());
    const timer = window.setInterval(() => {
      if (document.visibilityState !== 'hidden') setLiveNow(Date.now());
    }, 1000);
    return () => window.clearInterval(timer);
  }, [tickActive]);
  const viewNow = tickActive ? Math.max(now, liveNow) : now;

  const showLive = planning || !!activeRun;
  const showFailed = !showLive && planFailed;
  if (!showLive && !showFailed && planRuns.length === 0) return null;

  const elapsedMs = activeRun?.startedAt ? Math.max(0, viewNow - activeRun.startedAt) : null;
  const activityText = describePlanActivity(snap?.data ?? null);
  const failedError = (focusRun?.error || planError || '').trim();
  const failedSessionId = showFailed ? focusRun?.sessionId ?? null : null;

  return (
    <div className="task-plan-activity">
      {showLive && (
        <div className="task-plan-live" role="status" aria-live="polite">
          <div className="task-plan-live-main">
            <span className="task-plan-live-dot" aria-hidden="true" />
            <div className="task-plan-live-text">
              <strong>{activeRun ? activityText : '主控正在启动规划会话…'}</strong>
              <span className="task-plan-live-meta">
                {activeRun ? (
                  <>
                    已耗时 {fmtDuration(elapsedMs ?? 0)} · 每秒刷新
                    {snap?.error ? ' · 读取会话失败，自动重试中' : ''}
                    {snap?.data?.rateLimit ? ' · 供应商限流，等待自动恢复' : ''}
                  </>
                ) : (
                  '正在创建规划运行'
                )}
              </span>
            </div>
          </div>
          {activeRun?.sessionId ? (
            <Button size="sm" variant="secondary" icon={<Eye size={13} />} onClick={() => onOpenRun(activeRun)}>
              查看规划过程
            </Button>
          ) : null}
        </div>
      )}

      {showFailed && (
        <div className="task-plan-live is-failed" role="alert">
          <div className="task-plan-live-main">
            <AlertTriangle size={15} aria-hidden="true" />
            <div className="task-plan-live-text">
              <strong>
                规划未完成
                {failedError ? `：${clip(failedError, 140)}` : '，请查看规划过程后重试'}
              </strong>
              <span className="task-plan-live-meta">
                {snap?.error
                  ? `读取规划会话失败：${snap.error}`
                  : failedSessionId
                    ? `${activityText}${focusRun?.startedAt ? ` · 最近一次规划 ${fmtTime(focusRun.startedAt)}` : ''}`
                    : '本次规划没有留下可查看的会话（以计划卡中的错误信息为准）'}
              </span>
            </div>
          </div>
          {failedSessionId ? (
            <Button
              size="sm"
              variant="secondary"
              icon={<Eye size={13} />}
              onClick={() => focusRun && onOpenRun(focusRun)}
            >
              查看规划过程
            </Button>
          ) : null}
        </div>
      )}

      {planRuns.length > 0 && (
        <details className="task-plan-runs" open={planRuns.length > 1 || planFailed || undefined}>
          <summary className="task-plan-runs-summary">
            <History size={12} aria-hidden="true" />
            规划记录
            <span className="task-plan-runs-count">{planRuns.length}</span>
            <ChevronDown size={13} className="task-plan-runs-chev" aria-hidden="true" />
          </summary>
          <div className="task-plan-runs-list">
            {planRuns.map((r, i) => {
              const ordinal = planRuns.length - i;
              const label = planRuns.length === 1 ? '规划' : `第 ${ordinal} 次规划`;
              const statusText =
                r.status === 'running'
                  ? '进行中'
                  : r.status === 'completed'
                    ? '已完成'
                    : r.status === 'failed'
                      ? '失败'
                      : '已停止';
              const ms =
                r.finishedAt && r.startedAt
                  ? Math.max(0, r.finishedAt - r.startedAt)
                  : r.status === 'running' && r.startedAt
                    ? Math.max(0, viewNow - r.startedAt)
                    : null;
              const isLive = activeRun?.id === r.id;
              return (
                <button
                  key={r.id}
                  type="button"
                  className={cx('task-plan-run', `is-${r.status}`, isLive && 'is-live')}
                  onClick={() => r.sessionId && onOpenRun(r)}
                  disabled={!r.sessionId}
                  title={r.sessionId ? '查看本次规划过程（思考、正文、工具调用）' : '该次规划没有留下可查看的会话'}
                >
                  <span className="task-plan-run-icon" aria-hidden="true">
                    {r.status === 'running' ? (
                      <Loader2 size={13} className="spin" />
                    ) : r.status === 'completed' ? (
                      <Check size={13} />
                    ) : r.status === 'failed' ? (
                      <AlertTriangle size={13} />
                    ) : (
                      <Minus size={13} />
                    )}
                  </span>
                  <span className="task-plan-run-main">
                    <span className="task-plan-run-title">
                      {label}
                      <span className={cx('task-plan-run-status', `is-${r.status}`)}>{statusText}</span>
                      {r.sessionId ? (
                        <span className="task-plan-run-link">
                          查看过程 <ChevronRight size={11} aria-hidden="true" />
                        </span>
                      ) : (
                        <span className="task-plan-run-link is-disabled">无会话记录</span>
                      )}
                    </span>
                    <span className="task-plan-run-meta">
                      {fmtTime(r.startedAt)} 开始
                      {ms != null ? ` · 耗时 ${fmtDuration(ms)}` : ''}
                      {r.error ? ` · ${clip(r.error, 90)}` : ''}
                    </span>
                  </span>
                </button>
              );
            })}
          </div>
        </details>
      )}
    </div>
  );
}

export interface PlanClockProps {
  wf: WorkflowView | null | undefined;
  plan: TaskPlan | null | undefined;
  steps: PlanStep[];
  /** 父级 15 秒粗粒度时钟；组内执行中时由自身 1 秒时钟驱动 */
  fallbackNow: number;
  completedSteps: number;
  failedStepCount: number;
}

/** 计划状态条（耗时 / 进度 / 自动返工 / 上次反馈）：秒级计时只在这里局部刷新。 */
export function PlanClock({ wf, plan, steps, fallbackNow, completedSteps, failedStepCount }: PlanClockProps) {
  const active = computePlanTiming(wf, plan, steps, fallbackNow).active;
  const [liveNow, setLiveNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setLiveNow(Date.now());
    const timer = window.setInterval(() => {
      if (document.visibilityState !== 'hidden') setLiveNow(Date.now());
    }, 1000);
    return () => window.clearInterval(timer);
  }, [active]);
  const timing = computePlanTiming(wf, plan, steps, active ? Math.max(fallbackNow, liveNow) : fallbackNow);
  const extras = readPlanExtras(plan, wf);
  const runningCount = steps.filter((s) => s.status === 'running').length;
  return (
    <div className="task-plan-bar" role="group" aria-label="计划执行状态">
      <div className="task-plan-bar-row">
        <div className={cx('task-plan-clock-wrap', timing.active && 'is-live')}>
          <span className="task-plan-bar-kicker">
            <Clock size={12} /> 计划耗时
          </span>
          <span className={cx('task-plan-clock', timing.active && 'is-live')}>
            {timing.active && <i className="task-plan-clock-dot" aria-hidden="true" />}
            {timing.label}
          </span>
          <span className="task-plan-clock-state">
            {timing.active ? '执行中 · 每秒更新' : timing.started ? '已定格' : '尚未开始'}
          </span>
        </div>
        <div className="task-plan-bar-stats">
          <span className="task-plan-stat">
            <b>{completedSteps}</b>/{steps.length} 已完成
          </span>
          {failedStepCount > 0 && (
            <span className="task-plan-stat is-danger">
              <b>{failedStepCount}</b> 失败
            </span>
          )}
          {runningCount > 0 && (
            <span className="task-plan-stat">
              <b>{runningCount}</b> 执行中
            </span>
          )}
        </div>
      </div>
      <div
        className={cx('task-plan-progress', completedSteps === steps.length && 'is-complete')}
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={steps.length}
        aria-valuenow={completedSteps}
        aria-label="步骤完成进度"
      >
        {completedSteps > 0 && (
          <span className="task-plan-progress-done" style={{ width: `${(completedSteps / steps.length) * 100}%` }} />
        )}
        {failedStepCount > 0 && (
          <span className="task-plan-progress-failed" style={{ width: `${(failedStepCount / steps.length) * 100}%` }} />
        )}
      </div>
      {((extras.autoReworkCount != null && extras.autoReworkCount > 0) || extras.degraded) && (
        <div className="task-plan-flags">
          {extras.autoReworkCount != null && extras.autoReworkCount > 0 && (
            <span
              className="task-plan-flag is-rework"
              title={`验证未通过后已自动返工 ${extras.autoReworkCount} 次，最多 ${extras.maxAutoRework} 次`}
            >
              <History size={11} /> 自动返工 {extras.autoReworkCount}/{extras.maxAutoRework}
            </span>
          )}
          {extras.degraded && (
            <span className="task-plan-flag is-degraded" title="验证未完全通过，按降级策略放行；建议人工复核验证结论">
              <ShieldCheck size={11} /> 降级验证通过
            </span>
          )}
        </div>
      )}
      {extras.feedback && (
        <details className="task-plan-feedback">
          <summary className="task-plan-feedback-summary">
            <span className="task-plan-feedback-label">
              <AlertTriangle size={12} /> 上次验证反馈
            </span>
            <span className="task-plan-feedback-peek">
              {extras.feedback.replace(/\s+/g, ' ').slice(0, 140)}
            </span>
            <ChevronDown size={13} className="task-plan-feedback-chev" />
          </summary>
          <p className="task-plan-feedback-body">{extras.feedback}</p>
        </details>
      )}
    </div>
  );
}
