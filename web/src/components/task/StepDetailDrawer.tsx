// 步骤执行详情抽屉：右侧 480–560px（移动端全宽）。展示步骤元信息、错误/产出，以及
// 来自 `GET /api/sessions/:id/messages` 的实时执行过程（思考/工具调用/助手文本），打开时每秒轮询、关闭即停。
import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  AlertTriangle,
  Brain,
  Check,
  ChevronDown,
  Clock,
  ExternalLink,
  Layers,
  ListChecks,
  Loader2,
  MessageSquareText,
  RotateCcw,
  Sparkles,
  Wrench,
  X,
} from 'lucide-react';
import { api, errMsg } from '../../api';
import { useDialogBehavior } from '../ui/dialog';
import { navigate } from '../../router';
import { cx } from '../../lib/cx';
import { formatClock, formatDuration, prettyJson, truncate } from '../../lib/format';
import type {
  Agent,
  LiveToolCall,
  MessagesResponse,
  PlanStep,
  ProviderConfig,
  StepUsageView,
  TaskPlan,
  TaskRun,
  UiMessage,
} from '../../types';
import {
  computeStepWaves,
  findStepRun,
  resolveEffectiveStepModel,
  resolveStepAgent,
  stepElapsedMs,
  stepStatusLabel,
  stepTimeLabel,
  type DefaultModelRef,
} from './task-time';
import '../../styles/task-drawer.css';

export interface StepDetailDrawerProps {
  step: PlanStep | null;
  steps: PlanStep[];
  agents: Agent[];
  /** 模型配置列表：把生效模型的 configId 展示为供应商名称。 */
  providers?: ProviderConfig[];
  /** 全局默认模型引用；无默认时生效模型显示「跟随全局默认模型」。 */
  defaultModel?: DefaultModelRef | null;
  runs?: TaskRun[];
  plan?: TaskPlan | null;
  usage?: StepUsageView | null;
  /** 任务页的 1s 时钟（运行中每秒更新；非运行时可传入任意当前时间）。 */
  now: number;
  onClose: () => void;
  /** 点击依赖步骤时切换到该步骤详情。 */
  onSelectStep?: (stepId: string) => void;
}

interface Snapshot {
  stepId: string;
  data: MessagesResponse;
  fetchedAt: number;
  changedAt: number;
  sig: string;
}

type AnyToolCall = {
  id: string;
  name: string;
  arguments: string;
  status?: LiveToolCall['status'];
  result?: string | null;
  success?: boolean | null;
  durationMs?: number | null;
};

function snapshotSignature(res: MessagesResponse): string {
  const msgs = res.messages ?? [];
  const last = msgs[msgs.length - 1];
  const live = res.live;
  const lastTools = last?.toolCalls ?? [];
  const lastTool = lastTools[lastTools.length - 1];
  return [
    res.eventSeq ?? 0,
    msgs.length,
    last?.id ?? '',
    last?.content?.length ?? 0,
    last?.reasoning?.length ?? 0,
    lastTools.length,
    lastTool ? `${lastTool.name}:${lastTool.success === false ? 'e' : 'd'}:${lastTool.result?.length ?? 0}` : '',
    res.running ? 1 : 0,
    live
      ? `${live.iteration}:${live.content.length}:${live.reasoning.length}:${live.toolCalls
          .map((t) => `${t.status === 'running' ? 'r' : t.status === 'error' ? 'e' : 'd'}:${t.name}:${t.result?.length ?? 0}`)
          .join(',')}`
      : '',
  ].join('|');
}

function agoLabel(ts: number, now: number): string {
  const sec = Math.max(0, Math.floor((now - ts) / 1000));
  if (sec <= 1) return '刚刚';
  if (sec < 60) return `${sec} 秒前`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min} 分钟前`;
  return `${Math.floor(min / 60)} 小时前`;
}

/** 从工具参数 JSON 中提取最像「在做什么」的短文本（命令、路径、查询等）。 */
function toolArgPreview(raw: string): string {
  const text = (raw || '').trim();
  if (!text) return '';
  try {
    const obj = JSON.parse(text) as Record<string, unknown>;
    if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
      for (const key of ['command', 'cmd', 'file_path', 'path', 'pattern', 'query', 'url', 'task', 'label', 'description']) {
        const v = obj[key];
        if (typeof v === 'string' && v.trim()) return v.trim().replace(/\s+/g, ' ');
      }
    }
  } catch {
    /* 非 JSON 参数直接截断展示 */
  }
  return text.replace(/\s+/g, ' ');
}

function toolStatusOf(call: AnyToolCall): 'running' | 'done' | 'error' {
  if (call.status === 'running' || call.status === 'error' || call.status === 'done') return call.status;
  return call.success === false ? 'error' : 'done';
}

function peekTail(text: string, max = 170): string {
  const t = (text || '').trim();
  return t.length > max ? `…${t.slice(-max)}` : t;
}

/** 思维过程：可折叠节选（运行中显示尾部最新思考）。 */
function ReasoningView({ text, streaming }: { text: string; streaming?: boolean }) {
  const [open, setOpen] = useState(false);
  const body = (text || '').trim();
  if (!body) return null;
  return (
    <div className={cx('task-drawer-reasoning', open && 'is-open')}>
      <button
        type="button"
        className="task-drawer-reasoning-head"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
      >
        <Brain size={13} aria-hidden="true" />
        <span>思考过程</span>
        {streaming ? <span className="task-drawer-stream-dot" aria-hidden="true" /> : null}
        <span className="task-drawer-reasoning-count">{body.length.toLocaleString('en-US')} 字</span>
        <span className="task-drawer-reasoning-toggle">
          {open ? '收起' : '展开'}
          <ChevronDown size={14} className="task-drawer-chev" aria-hidden="true" />
        </span>
      </button>
      {open ? <pre className="task-drawer-reasoning-body">{body}</pre> : <p className="task-drawer-reasoning-peek">{peekTail(body)}</p>}
    </div>
  );
}

/** 工具调用卡片：名称、状态、耗时、参数/结果（可展开，过长截断）。 */
function ToolCallView({ call }: { call: AnyToolCall }) {
  const [open, setOpen] = useState(false);
  const status = toolStatusOf(call);
  const preview = toolArgPreview(call.arguments);
  const dur = call.durationMs != null && Number.isFinite(call.durationMs) ? formatDuration(call.durationMs) : '';
  const argsRaw = (call.arguments || '').trim();
  const argsText = prettyJson(argsRaw) || argsRaw;
  const resultRaw = call.result ?? '';
  const resultTrim = resultRaw.trim();
  const resultText = resultTrim ? prettyJson(resultTrim) || resultTrim : '';
  const resultOver = resultText.length > 6000;
  return (
    <div className={cx('task-drawer-tool', `is-${status}`, open && 'is-open')}>
      <button
        type="button"
        className="task-drawer-tool-head"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        title={preview ? `${call.name} · ${preview}` : call.name}
      >
        <span className="task-drawer-tool-icon" aria-hidden="true">
          {status === 'running' ? <Loader2 size={13} className="task-drawer-spin" /> : status === 'error' ? <X size={13} /> : <Check size={13} />}
        </span>
        <span className="task-drawer-tool-name">{call.name}</span>
        {preview ? <span className="task-drawer-tool-peek">{preview}</span> : <span className="task-drawer-tool-peek is-empty" />}
        {status === 'running' ? <span className="task-drawer-tool-state">运行中</span> : null}
        {dur && status !== 'running' ? <span className="task-drawer-tool-dur">{dur}</span> : null}
        <ChevronDown size={14} className="task-drawer-chev" aria-hidden="true" />
      </button>
      {open ? (
        <div className="task-drawer-tool-body">
          <div className="task-drawer-tool-label">参数</div>
          <pre className="task-drawer-code">{argsText || '（无参数）'}</pre>
          <div className="task-drawer-tool-label">结果{status === 'running' ? '（等待返回）' : ''}</div>
          {resultText ? (
            <pre className="task-drawer-code">{resultOver ? `${truncate(resultText, 6000)}\n…（结果过长，已截断）` : resultText}</pre>
          ) : (
            <div className="task-drawer-tool-empty">{status === 'running' ? '工具仍在执行…' : '（无返回内容）'}</div>
          )}
        </div>
      ) : null}
    </div>
  );
}

function AssistantMessageView({ msg }: { msg: UiMessage }) {
  if (msg.role === 'error' || msg.isError) {
    return (
      <div className="task-drawer-msg is-error">
        <div className="task-drawer-msg-meta">
          <AlertTriangle size={12} aria-hidden="true" />
          <span>执行出错{msg.createdAt ? ` · ${formatClock(msg.createdAt)}` : ''}</span>
        </div>
        <pre className="task-drawer-error-text">{msg.content || '（无错误详情）'}</pre>
      </div>
    );
  }
  const content = (msg.content || '').trim();
  const reasoning = (msg.reasoning || '').trim();
  const tools = msg.toolCalls ?? [];
  if (!content && !reasoning && !tools.length) return null;
  return (
    <div className="task-drawer-msg">
      <div className="task-drawer-msg-meta">
        <span>{msg.createdAt ? formatClock(msg.createdAt) : '助手'}</span>
        {msg.stopped ? <span className="task-drawer-msg-tag">已手动停止</span> : null}
        {msg.finishReason === 'length' ? <span className="task-drawer-msg-tag is-warn">输出达到上限</span> : null}
      </div>
      <ReasoningView text={reasoning} />
      {tools.length ? (
        <div className="task-drawer-tools">
          {tools.map((t) => (
            <ToolCallView key={t.id} call={t} />
          ))}
        </div>
      ) : null}
      {content ? <div className="task-drawer-text">{content}</div> : null}
    </div>
  );
}

function describeActivity(data: MessagesResponse | null, stepRunning: boolean, hasSnapshot: boolean): string {
  if (!stepRunning) return '';
  if (!hasSnapshot) return '正在读取执行会话…';
  const live = data?.live;
  if (!live) return data?.running ? '正在启动执行…' : '等待 Agent 输出…';
  const runningTools = live.toolCalls.filter((t) => t.status === 'running');
  if (runningTools.length) {
    const t = runningTools[runningTools.length - 1];
    const preview = toolArgPreview(t.arguments);
    return `正在运行 ${t.name}${preview ? ` · ${truncate(preview, 44)}` : ''}…`;
  }
  if (live.content.trim()) return '正在生成回复…';
  if (live.reasoning.trim()) return '正在思考…';
  if (live.toolCalls.length) {
    const last = live.toolCalls[live.toolCalls.length - 1];
    return `已完成 ${last.name}，等待下一步…`;
  }
  return data?.running ? '等待 Agent 输出…' : 'Agent 尚未产生新的输出…';
}

export default function StepDetailDrawer({
  step,
  steps,
  agents,
  providers,
  defaultModel,
  runs,
  plan,
  usage,
  now,
  onClose,
  onSelectStep,
}: StepDetailDrawerProps) {
  const open = step !== null;
  const stepId = step?.id ?? '';
  const sessionId = step?.sessionId ?? null;
  const panelRef = useRef<HTMLElement>(null);
  const reqSeqRef = useRef(0);
  const [snap, setSnap] = useState<Snapshot | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  useDialogBehavior(open, onClose, panelRef, 'panel');

  // 每次打开/切换步骤/会话变化都开启新的一代请求；旧代响应（requestSeq 不匹配）与卸载后的响应直接丢弃。
  useEffect(() => {
    const gen = ++reqSeqRef.current;
    setError(null);
    setSnap((prev) => (prev && prev.stepId === stepId ? prev : null));
    if (!open || !sessionId) {
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    const poll = async () => {
      try {
        const res = await api.getMessages(sessionId);
        if (cancelled || gen !== reqSeqRef.current) return;
        const at = Date.now();
        const sig = snapshotSignature(res);
        setSnap((prev) => {
          if (prev && prev.stepId === stepId && prev.sig === sig) return { ...prev, data: res, fetchedAt: at };
          return { stepId, data: res, fetchedAt: at, changedAt: at, sig };
        });
        setError(null);
        setLoading(false);
      } catch (e) {
        if (cancelled || gen !== reqSeqRef.current) return;
        setError(errMsg(e, '读取步骤会话失败'));
        setLoading(false);
      }
    };
    void poll();
    const timer = window.setInterval(() => {
      if (!document.hidden) void poll();
    }, 1000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [open, stepId, sessionId]);

  const layout = useMemo(() => computeStepWaves(steps), [steps]);

  if (!step) return null;

  const snapshot = snap && snap.stepId === step.id ? snap : null;
  const data = snapshot?.data ?? null;
  const running = step.status === 'running';
  const clockNow = Date.now();
  const agent = resolveStepAgent(step.agentId, agents, findStepRun(step, runs)?.agentId ?? null);
  const effectiveModel = resolveEffectiveStepModel(step, agents, providers, defaultModel);
  const modelOverride = effectiveModel.source === '本步骤指定';
  const waveIndex = layout.waveOf.get(step.id);
  const wave = waveIndex != null ? layout.waves[waveIndex] : undefined;
  const depSteps = (layout.depsOf.get(step.id) ?? [])
    .map((id) => layout.byId.get(id))
    .filter((d): d is PlanStep => !!d);
  const elapsedMs = stepElapsedMs(step, now);
  const hasError = !!(step.error && step.error.trim());
  const output = (step.output || '').trim();
  const acceptance = step.acceptance ?? [];
  const description = (step.description || '').trim();
  const activityText = describeActivity(data, running, !!snapshot);
  const stale = running && !!snapshot && clockNow - snapshot.changedAt > 15000;
  const resultLabel = stepTimeLabel(step, now);
  const userMessages = (data?.messages ?? []).filter((m) => m.role === 'user');
  const historyMessages = (data?.messages ?? []).filter((m) => m.role !== 'user');
  const live = data?.live ?? null;
  const liveHasContent = !!live && !!(live.content.trim() || live.reasoning.trim() || live.toolCalls.length);
  const liveBlock = live && liveHasContent ? (
    <div className={cx('task-drawer-live-block', running && 'is-running')}>
      <div className="task-drawer-live-block-head">
        <span className={cx('task-drawer-stream-dot', running && 'is-live')} aria-hidden="true" />
        <span>{running ? '本次运行（实时）' : '最后运行的流式输出'}</span>
      </div>
      <ReasoningView text={live.reasoning} streaming={running} />
      {live.toolCalls.length ? (
        <div className="task-drawer-tools">
          {live.toolCalls.map((t) => (
            <ToolCallView key={t.id} call={t} />
          ))}
        </div>
      ) : null}
      {live.content.trim() ? (
        <div className="task-drawer-text">
          {live.content}
          {running ? <span className="task-drawer-caret" aria-hidden="true" /> : null}
        </div>
      ) : null}
    </div>
  ) : null;

  const heartbeat = snapshot ? `心跳 ${agoLabel(snapshot.fetchedAt, clockNow)}` : error ? '刷新失败' : '连接中';
  const lastActive = snapshot ? agoLabel(snapshot.changedAt, clockNow) : error ? '—' : '连接中…';

  const headStatus = running ? 'is-running' : step.status === 'completed' ? 'is-completed' : step.status === 'failed' || step.status === 'blocked' ? 'is-failed' : 'is-idle';

  const drawer = (
    <div
      className="task-drawer-overlay"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <aside
        ref={panelRef}
        className="task-drawer-panel"
        role="dialog"
        aria-modal="true"
        aria-labelledby="task-drawer-title"
        tabIndex={-1}
      >
        <header className={cx('task-drawer-head', headStatus)}>
          <div className="task-drawer-head-row">
            <span className="task-drawer-seq">步骤 {String(step.seq).padStart(2, '0')}</span>
            <span className={cx('task-drawer-status', `is-${step.status}`)}>
              <span className="task-drawer-status-dot" aria-hidden="true" />
              {stepStatusLabel(step.status)}
            </span>
            {running ? (
              <span className="task-drawer-live">
                <span className="task-drawer-live-dot" aria-hidden="true" />
                实时
              </span>
            ) : null}
            {waveIndex != null ? <span className="task-drawer-wave">第 {waveIndex + 1} 波</span> : null}
            {plan?.version != null ? <span className="task-drawer-wave">计划 v{plan.version}</span> : null}
            <button type="button" className="task-drawer-close" onClick={onClose} aria-label="关闭步骤详情" title="关闭（Esc）">
              <X size={18} aria-hidden="true" />
            </button>
          </div>
          <h2 id="task-drawer-title" className="task-drawer-title">
            {step.title || '未命名步骤'}
          </h2>
          {running ? (
            <div className={cx('task-drawer-head-live', stale && 'is-stale')}>
              <span className="task-drawer-head-live-dot" aria-hidden="true" />
              <span className="task-drawer-head-live-text">{activityText}</span>
              <span className="task-drawer-head-live-meta">最近活动 {lastActive}</span>
            </div>
          ) : step.status === 'failed' || step.status === 'blocked' ? (
            <div className="task-drawer-head-note is-error">
              <AlertTriangle size={13} aria-hidden="true" />
              该步骤以失败结束{hasError ? '，错误信息见下方' : ''}。
            </div>
          ) : step.status === 'completed' ? (
            <div className="task-drawer-head-note">
              <Check size={13} aria-hidden="true" />
              已完成 · 耗时 {resultLabel} · 可回放下方执行记录
            </div>
          ) : step.status === 'pending' ? (
            <div className="task-drawer-head-note">尚未开始 · 等待前置步骤完成或调度</div>
          ) : null}
        </header>

        <div className="task-drawer-body">
          {hasError ? (
            <div className="task-drawer-error" role="alert">
              <div className="task-drawer-error-head">
                <AlertTriangle size={14} aria-hidden="true" />
                <span>执行错误</span>
              </div>
              <pre className="task-drawer-error-text">{step.error?.trim()}</pre>
            </div>
          ) : null}

          <dl className="task-drawer-facts">
            <div className="task-drawer-fact is-agent">
              <dt>执行 Agent</dt>
              <dd>
                <span className="task-agent-chip">
                  <span className="task-agent-dot" style={{ background: agent.color }} aria-hidden="true" />
                  <span className="task-agent-chip-name">{agent.name}</span>
                  <span className={cx('task-agent-role', agent.isDynamic && 'is-dynamic')}>{agent.roleLabel}</span>
                </span>
              </dd>
            </div>
            <div className={cx('task-drawer-fact is-model', modelOverride && 'is-override')}>
              <dt>
                <Sparkles size={12} aria-hidden="true" /> 生效模型
              </dt>
              <dd>
                <span className="task-drawer-model-label">{effectiveModel.label}</span>
                <span className="task-drawer-model-source">{effectiveModel.source}</span>
              </dd>
            </div>
            <div className="task-drawer-fact">
              <dt>
                <Clock size={12} aria-hidden="true" /> 耗时
              </dt>
              <dd className="task-drawer-num">
                {resultLabel}
                {running ? <span className="task-drawer-fact-live">计时中</span> : null}
                {elapsedMs == null && !running && step.status !== 'pending' ? <span className="task-drawer-fact-note">无时间记录</span> : null}
              </dd>
            </div>
            <div className="task-drawer-fact">
              <dt>
                <RotateCcw size={12} aria-hidden="true" /> 尝试次数
              </dt>
              <dd className="task-drawer-num">
                {Math.max(1, step.attempts || 1)} 次
                {step.attempts > 1 ? <span className="task-drawer-fact-note">已重试 {step.attempts - 1} 次</span> : null}
              </dd>
            </div>
            {waveIndex != null ? (
              <div className="task-drawer-fact">
                <dt>
                  <Layers size={12} aria-hidden="true" /> 波次
                </dt>
                <dd>
                  第 {waveIndex + 1} 波
                  {wave && wave.steps.length > 1 ? <span className="task-drawer-fact-note">与另外 {wave.steps.length - 1} 步可并行</span> : null}
                </dd>
              </div>
            ) : null}
            {usage && (usage.calls > 0 || usage.totalTokens > 0) ? (
              <div className="task-drawer-fact">
                <dt>
                  <Wrench size={12} aria-hidden="true" /> 累计用量
                </dt>
                <dd className="task-drawer-num">
                  {usage.totalTokens.toLocaleString('en-US')} tokens
                  {usage.costUsd > 0 ? ` · $${usage.costUsd.toFixed(usage.costUsd < 0.01 ? 4 : 2)}` : ''}
                  {usage.unpricedCalls > 0 ? <span className="task-drawer-fact-note">{usage.unpricedCalls} 次未计价</span> : null}
                </dd>
              </div>
            ) : null}
          </dl>

          {description ? (
            <section className="task-drawer-section">
              <h3 className="task-drawer-section-title">步骤说明</h3>
              <p className="task-drawer-desc">{description}</p>
            </section>
          ) : null}

          <section className="task-drawer-section">
            <h3 className="task-drawer-section-title">依赖</h3>
            {depSteps.length ? (
              <div className="task-drawer-deps">
                {depSteps.map((d) => (
                  <button
                    key={d.id}
                    type="button"
                    className={cx('task-drawer-dep', !onSelectStep && 'is-static')}
                    onClick={() => onSelectStep?.(d.id)}
                    disabled={!onSelectStep}
                    title={d.title}
                  >
                    <span className="task-drawer-dep-no">{String(d.seq).padStart(2, '0')}</span>
                    <span className="task-drawer-dep-title">{d.title}</span>
                  </button>
                ))}
              </div>
            ) : (
              <p className="task-drawer-muted">无前置依赖 — 可与其他无依赖步骤并行执行。</p>
            )}
          </section>

          {acceptance.length ? (
            <section className="task-drawer-section">
              <h3 className="task-drawer-section-title">
                <ListChecks size={14} aria-hidden="true" /> 验收标准
              </h3>
              <ul className="task-drawer-accept">
                {acceptance.map((item, i) => (
                  <li key={i}>
                    <Check size={13} aria-hidden="true" />
                    <span>{item}</span>
                  </li>
                ))}
              </ul>
            </section>
          ) : (
            <section className="task-drawer-section">
              <h3 className="task-drawer-section-title">
                <ListChecks size={14} aria-hidden="true" /> 验收标准
              </h3>
              <p className="task-drawer-muted">未设置验收标准。</p>
            </section>
          )}

          <section className="task-drawer-section">
            <h3 className="task-drawer-section-title">产出摘要</h3>
            {output ? (
              <pre className="task-drawer-output">{output}</pre>
            ) : running ? (
              <p className="task-drawer-muted">步骤仍在执行，完成后会在这里给出产出摘要。</p>
            ) : step.status === 'completed' ? (
              <p className="task-drawer-muted">该步骤没有单独留下产出摘要，可查看下方执行记录。</p>
            ) : step.status === 'pending' ? (
              <p className="task-drawer-muted">尚未开始。</p>
            ) : (
              <p className="task-drawer-muted">没有产出摘要。</p>
            )}
          </section>

          <section className="task-drawer-section task-drawer-live-section">
            <div className="task-drawer-live-head">
              <h3 className="task-drawer-section-title">
                <MessageSquareText size={14} aria-hidden="true" /> Agent 正在做什么
              </h3>
              {running ? (
                <span className={cx('task-drawer-heartbeat', error && 'is-error')}>
                  <span className="task-drawer-heartbeat-dot" aria-hidden="true" />
                  {heartbeat}
                </span>
              ) : null}
            </div>

            {running ? (
              <div className={cx('task-drawer-now', stale && 'is-stale')}>
                <div className="task-drawer-now-main">
                  <span className="task-drawer-live-dot" aria-hidden="true" />
                  <span className="task-drawer-now-text">{activityText}</span>
                </div>
                <div className="task-drawer-now-meta">
                  <span>最近活动 {lastActive}</span>
                  <span className="task-drawer-now-sep" aria-hidden="true">·</span>
                  <span>已运行 {resultLabel}</span>
                  {data?.rateLimit ? (
                    <>
                      <span className="task-drawer-now-sep" aria-hidden="true">·</span>
                      <span className="task-drawer-now-warn">供应商限流，等待自动恢复中</span>
                    </>
                  ) : null}
                </div>
              </div>
            ) : null}

            {!sessionId ? (
              <div className="task-drawer-empty">
                {step.status === 'pending' || running ? (
                  <>
                    <strong>尚未开始</strong>
                    <span>{running ? '正在为该步骤创建执行会话…' : `该步骤会由「${agent.name}」执行，开始后可在这里查看实时过程。`}</span>
                  </>
                ) : (
                  <>
                    <strong>没有执行会话记录</strong>
                    <span>该步骤未留下可回放的会话，可参考上方错误信息与产出摘要。</span>
                  </>
                )}
              </div>
            ) : error && !snapshot ? (
              <div className="task-drawer-inline-error" role="alert">
                <AlertTriangle size={14} aria-hidden="true" />
                <div>
                  <strong>读取执行会话失败</strong>
                  <span>{error}（每秒自动重试）</span>
                </div>
              </div>
            ) : loading && !snapshot ? (
              <div className="task-drawer-empty">
                <Loader2 size={16} className="task-drawer-spin" aria-hidden="true" />
                <span>正在读取执行会话…</span>
              </div>
            ) : snapshot ? (
              <>
                {error ? (
                  <div className="task-drawer-inline-error" role="alert">
                    <AlertTriangle size={14} aria-hidden="true" />
                    <div>
                      <strong>刷新中断，显示的是上一次结果</strong>
                      <span>{error}（自动重试中）</span>
                    </div>
                  </div>
                ) : null}
                {liveBlock}
                {historyMessages.length ? (
                  <div className={cx('task-drawer-history', liveBlock && 'has-live')}>
                    {liveBlock ? (
                      <div className="task-drawer-history-head">
                        历史记录 · {historyMessages.length} 条
                      </div>
                    ) : null}
                    {historyMessages.map((m) => (
                      <AssistantMessageView key={m.id} msg={m} />
                    ))}
                  </div>
                ) : null}
                {!liveBlock && !historyMessages.length ? (
                  <div className="task-drawer-empty">
                    <strong>暂无执行记录</strong>
                    <span>{running ? 'Agent 正在启动，输出会在几秒内出现…' : '该步骤会话中没有助手消息。'}</span>
                  </div>
                ) : null}
                {userMessages.length ? (
                  <details className="task-drawer-prompt">
                    <summary>步骤指令 / 用户消息（{userMessages.length}）</summary>
                    <div className="task-drawer-prompt-body">
                      {userMessages.map((m) => (
                        <pre key={m.id} className="task-drawer-prompt-msg">
                          {m.content}
                        </pre>
                      ))}
                    </div>
                  </details>
                ) : null}
              </>
            ) : null}
          </section>
        </div>

        <footer className="task-drawer-foot">
          <span className="task-drawer-foot-note">
            {running
              ? '打开时每秒刷新，关闭后停止轮询'
              : sessionId
                ? '步骤已结束，展示最后状态；不会继续轮询'
                : '步骤尚未开始，开始后会自动拉取实时过程'}
          </span>
          {sessionId ? (
            <button
              type="button"
              className="task-drawer-open-chat"
              onClick={() => {
                onClose();
                navigate(`/chat/${encodeURIComponent(sessionId)}`);
              }}
            >
              <ExternalLink size={13} aria-hidden="true" />
              在对话页查看完整会话
            </button>
          ) : null}
        </footer>
      </aside>
    </div>
  );

  return createPortal(drawer, document.body);
}
