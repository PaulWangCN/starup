import type { SubagentToolMeta } from './apiTypes';

/** 工作子代理状态的最小形状（与前端 WorkflowWorker 结构兼容）。 */
export interface SubagentWorkerLike {
  status: string;
}

/** 解析所需的最小工具调用形状（UiToolCall / LiveToolCall 都满足）。 */
export interface SubagentCallLike {
  name: string;
  arguments?: string;
  result?: string | null;
  success?: boolean | null;
  durationMs?: number | null;
  status?: string;
  subagent?: SubagentToolMeta | null;
}

/** 子代理工具调用：delegate_task（只读子代理）与 dispatch_worker（工作子代理）。 */
export type SubagentKind = 'delegate' | 'worker';

/** 子代理展示态：执行中 / 已完成 / 失败 / 已停止。 */
export type SubagentPhase = 'running' | 'done' | 'failed' | 'stopped';

export type ToolCallStatus = 'running' | 'done' | 'error' | 'pending';

/** 从工具调用（结构化 meta + 参数 + 结果文本）解析出的子代理信息。 */
export interface SubagentInfo {
  kind: SubagentKind;
  title: string;
  role: string | null;
  agentName: string | null;
  model: string | null;
  sessionId: string | null;
  workerId: string | null;
  turns: number | null;
  durationMs: number | null;
  /** 交给子代理的任务说明（delegate: task；worker: task）。 */
  prompt: string | null;
  /** 只读子代理的临时专家系统提示词（仅 delegate_task 可能有）。 */
  systemPrompt: string | null;
  /** 只读子代理的结论正文（去掉结果头部元信息行）。 */
  resultText: string | null;
  /** 失败/停止时的说明文本。 */
  errorText: string | null;
}

export function isSubagentTool(name: string | null | undefined): boolean {
  return name === 'delegate_task' || name === 'dispatch_worker';
}

export function toolCallStatus(call: SubagentCallLike): ToolCallStatus {
  if (call.status === 'running' || call.status === 'done' || call.status === 'error') {
    return call.status;
  }
  if (call.success === true) return 'done';
  if (call.success === false) return 'error';
  return 'pending';
}

/** worker 运行中的状态集合（其余为终态）。 */
export function isWorkerRunningStatus(status: string): boolean {
  return status === 'queued' || status === 'running' || status === 'idle';
}

export function phaseLabel(phase: SubagentPhase, worker: SubagentWorkerLike | null): string {
  if (phase === 'running') return '执行中';
  if (phase === 'failed') return '失败';
  if (phase === 'stopped') return '已停止';
  return worker?.status === 'merged' ? '已合并' : '已完成';
}

export function resolveSubagentPhase(
  call: SubagentCallLike,
  info: SubagentInfo,
  worker: SubagentWorkerLike | null,
): SubagentPhase {
  const callState = toolCallStatus(call);
  if (info.kind === 'worker') {
    if (worker) {
      if (isWorkerRunningStatus(worker.status)) return 'running';
      if (worker.status === 'failed') return 'failed';
      if (worker.status === 'stopped') return 'stopped';
      return 'done';
    }
    if (callState === 'running' || callState === 'pending') return 'running';
    if (callState === 'error') return 'failed';
    // 已派发成功但还查不到 worker 状态：仍在异步执行，不能当完成。
    return callState === 'done' ? 'running' : 'failed';
  }
  if (callState === 'running' || callState === 'pending') return 'running';
  if (callState === 'error') {
    return /已停止/.test(info.errorText ?? '') ? 'stopped' : 'failed';
  }
  return 'done';
}

function parseArgs(raw: string | null | undefined): Record<string, unknown> {
  if (!raw || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** delegate_task 成功结果：[标签: …｜子代理: …｜模型: …｜轮次: N｜耗时: 1.2s｜子会话: <uuid>] */
interface DelegateResultHead {
  agentName: string | null;
  model: string | null;
  turns: number | null;
  durationMs: number | null;
  sessionId: string | null;
}

function parseDelegateResult(result: string | null): { body: string | null; head: DelegateResultHead } {
  const head: DelegateResultHead = { agentName: null, model: null, turns: null, durationMs: null, sessionId: null };
  if (!result) return { body: null, head };
  const lines = result.split(/\r?\n/);
  let idx = 0;
  if (lines[idx]?.startsWith('只读子代理结论')) idx += 1;
  const metaLine = lines[idx]?.trim() ?? '';
  if (metaLine.startsWith('[标签:') || metaLine.startsWith('[标签：')) {
    const parts = metaLine.replace(/^\[/, '').replace(/\]$/, '').split(/[｜|]/);
    for (const part of parts) {
      const m = /^\s*([^:：]+)[:：]\s*(.*)$/.exec(part);
      if (!m) continue;
      const key = m[1].trim();
      const value = m[2].trim();
      if (key === '子代理') head.agentName = value || null;
      else if (key === '模型') head.model = value || null;
      else if (key === '轮次') {
        const n = parseInt(value, 10);
        if (Number.isFinite(n)) head.turns = n;
      } else if (key === '耗时') {
        const sec = parseFloat(value.replace(/s$/i, ''));
        if (Number.isFinite(sec)) head.durationMs = Math.round(sec * 1000);
      } else if (key === '子会话') head.sessionId = value || null;
    }
    idx += 1;
  }
  const body = lines.slice(idx).join('\n').trim();
  return { body: body || null, head };
}

/** 解析工具调用里的子代理信息：优先结构化 meta，缺失时回退参数与结果文本。 */
export function parseSubagentInfo(call: SubagentCallLike): SubagentInfo {
  const kind: SubagentKind = call.name === 'dispatch_worker' ? 'worker' : 'delegate';
  const meta: SubagentToolMeta | null = call.subagent ?? null;
  const args = parseArgs(call.arguments);
  const rawResult = typeof call.result === 'string' ? call.result : null;

  const base: SubagentInfo = {
    kind,
    title: kind === 'delegate' ? '只读子代理' : '子代理',
    role: null,
    agentName: null,
    model: null,
    sessionId: null,
    workerId: null,
    turns: null,
    durationMs: null,
    prompt: str(args.task),
    systemPrompt: kind === 'delegate' ? str(args.systemPrompt) : null,
    resultText: null,
    errorText: null,
  };

  if (meta) {
    base.title = str(meta.label) ?? base.title;
    base.role = str(meta.role);
    base.agentName = str(meta.agentName);
    base.model = str(meta.model);
    base.sessionId = str(meta.sessionId);
    base.workerId = str(meta.workerId);
    base.turns = num(meta.turns);
    base.durationMs = num(meta.durationMs);
  }

  if (kind === 'delegate') {
    base.title = str(args.label) ?? base.title;
    const callState = toolCallStatus(call);
    if (callState === 'done') {
      const { body, head } = parseDelegateResult(rawResult);
      base.resultText = body;
      base.agentName = base.agentName ?? head.agentName;
      base.model = base.model ?? head.model;
      base.turns = base.turns ?? head.turns;
      base.durationMs = base.durationMs ?? head.durationMs;
      base.sessionId = base.sessionId ?? head.sessionId;
      if (!base.sessionId && rawResult) {
        const m = /子会话[:：]\s*([0-9a-fA-F-]{20,})/.exec(rawResult);
        if (m) base.sessionId = m[1];
      }
    } else if (callState === 'error') {
      base.errorText = rawResult && rawResult.trim() ? rawResult.trim() : '子代理执行失败';
    }
    base.durationMs = base.durationMs ?? num(call.durationMs);
  } else {
    base.title = base.title !== '子代理' ? base.title : (str(args.name) ?? base.title);
    base.role = base.role ?? str(args.role);
    if (!base.workerId && rawResult) {
      const m = /(wrk-[A-Za-z0-9_-]+)/.exec(rawResult);
      if (m) base.workerId = m[1];
    }
    if (base.title === '子代理' && rawResult) {
      const m = /已派发子代理「([^」]+)」/.exec(rawResult);
      if (m) base.title = m[1];
    }
    const callState = toolCallStatus(call);
    if (callState === 'error') {
      base.errorText = rawResult && rawResult.trim() ? rawResult.trim() : '子代理派发失败';
    }
  }
  return base;
}
