/**
 * 只读验证进度旁路（纯可见性，不参与验证门禁）：
 * 把只读验证子代理会话的 iteration / tool_call_start / tool_call_end 事件映射为任务会话的
 * tool_progress 事件，带 2 秒节流（尾部定时器保证最后一条更新不丢）与 20 秒心跳。
 * 只写任务会话事件流，不落库、不写 task_events、失败不影响验证流程与结果。
 */
import type { SessionEvent } from './types';

/** tool_progress 事件的 name 固定为发起验证的工具名。 */
export const VERIFY_PROGRESS_TOOL_NAME = 'submit_verification';
/** 同一轮内两条 tool_progress 的最小间隔（中间更新合并，只发最新状态）。 */
export const VERIFY_PROGRESS_THROTTLE_MS = 2000;
/** 状态长期不变时的保活心跳间隔（step / detail / startedAt 不变）。 */
export const VERIFY_PROGRESS_HEARTBEAT_MS = 20000;
/** detail 里关键参数的最大展示长度。 */
const DETAIL_VALUE_MAX = 60;

export interface VerifyProgressPayload {
  type: 'tool_progress';
  name: string;
  round?: number;
  step?: number;
  detail?: string;
  startedAt?: number;
}

export interface VerifyProgressState {
  /** 轮内进展计数：模型往返（iteration）+ 工具调用次数，单调不减。 */
  step: number;
  /** 当前动作摘要（一行中文），未知时省略。 */
  detail?: string;
}

function clipLine(value: string, max: number): string {
  const t = value.replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max)}…` : t;
}

function parseArgs(argsJson: unknown): Record<string, unknown> | null {
  if (argsJson && typeof argsJson === 'object' && !Array.isArray(argsJson)) {
    return argsJson as Record<string, unknown>;
  }
  if (typeof argsJson !== 'string' || !argsJson.trim()) return null;
  try {
    const parsed = JSON.parse(argsJson);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch {
    /* 参数不是合法 JSON：只用工具名 */
  }
  return null;
}

/**
 * 生成 tool_progress 的 detail：
 * - 解析 tool_call.arguments JSON；bash 且有 description 用它（`bash · 运行全量单测`）；
 * - 否则取命令首行 / 关键参数（前 60 字截断）；
 * - 解析不了或没有可用参数时只返回工具名。
 */
export function describeVerifyToolProgress(name: string, args: unknown): string {
  const tool = (typeof name === 'string' ? name.trim() : '') || 'tool';
  const argsObj = parseArgs(args);
  if (!argsObj) return tool;
  const pick = (keys: string[]): string => {
    for (const key of keys) {
      const v = argsObj[key];
      if (typeof v === 'string' && v.trim()) return v;
    }
    return '';
  };
  if (tool === 'bash') {
    const desc = pick(['description']);
    if (desc) return `${tool} · ${clipLine(desc, DETAIL_VALUE_MAX)}`;
    const cmd = pick(['command']);
    if (cmd) {
      const firstLine = cmd.split(/\r?\n/).find((l) => l.trim()) ?? cmd;
      return `${tool} · ${clipLine(firstLine, DETAIL_VALUE_MAX)}`;
    }
    return tool;
  }
  const arg = pick(['file_path', 'path', 'pattern', 'query', 'title', 'command', 'url', 'id']);
  return arg ? `${tool} · ${clipLine(arg, DETAIL_VALUE_MAX)}` : tool;
}

/**
 * 把 reviewer 会话事件映射进进度状态；返回是否发生变化（需要上报）。
 * iteration / tool_call_start / tool_call_end 均让 step 递增；tool_call_start 更新 detail。
 */
export function applyVerifyProgressEvent(state: VerifyProgressState, ev: unknown): boolean {
  if (!ev || typeof ev !== 'object') return false;
  const e = ev as { type?: unknown; toolCall?: { name?: unknown; arguments?: unknown } };
  if (e.type === 'iteration') {
    state.step += 1;
    return true;
  }
  if (e.type === 'tool_call_start') {
    state.step += 1;
    state.detail = describeVerifyToolProgress(
      typeof e.toolCall?.name === 'string' ? e.toolCall.name : '',
      e.toolCall?.arguments
    );
    return true;
  }
  if (e.type === 'tool_call_end') {
    state.step += 1;
    return true;
  }
  return false;
}

export interface VerifyProgressReporterOptions {
  /** 只读验证轮次（从 1 起）。 */
  round: number;
  /** 把进度事件发给目标（任务）会话；实现方需自行保证不抛（本类也会 try/catch）。 */
  emit: (payload: VerifyProgressPayload) => void;
  /** 关联工具名，默认 submit_verification。 */
  name?: string;
  /** 本轮进度起点（epoch ms），默认构造时刻。 */
  startedAt?: number;
  throttleMs?: number;
  heartbeatMs?: number;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

/**
 * 只读验证进度上报器：start() 先发一条 step=0 的起始事件；push(ev) 摄入 reviewer 会话事件；
 * stop() 之后绝不再发任何事件，并清掉所有定时器（含尾部补发与心跳）。
 */
export class VerifyProgressReporter {
  readonly name: string;
  readonly round: number;
  readonly startedAt: number;
  private readonly emitFn: (payload: VerifyProgressPayload) => void;
  private readonly throttleMs: number;
  private readonly heartbeatMs: number;
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;
  private readonly state: VerifyProgressState = { step: 0 };
  private started = false;
  private closed = false;
  private dirty = false;
  private lastEmitAt = 0;
  private trailingTimer: unknown = null;
  private heartbeatTimer: unknown = null;

  constructor(opts: VerifyProgressReporterOptions) {
    this.round = opts.round;
    this.name = opts.name || VERIFY_PROGRESS_TOOL_NAME;
    this.now = opts.now || (() => Date.now());
    this.startedAt = typeof opts.startedAt === 'number' ? opts.startedAt : this.now();
    this.throttleMs = Math.max(0, opts.throttleMs ?? VERIFY_PROGRESS_THROTTLE_MS);
    this.heartbeatMs = Math.max(1, opts.heartbeatMs ?? VERIFY_PROGRESS_HEARTBEAT_MS);
    this.emitFn = opts.emit;
    if (opts.setTimer) {
      this.setTimer = opts.setTimer;
    } else {
      this.setTimer = (fn, ms) => {
        const handle = setTimeout(fn, ms) as unknown as { unref?: () => void };
        try {
          handle?.unref?.();
        } catch {
          /* ignore */
        }
        return handle;
      };
    }
    this.clearTimer = opts.clearTimer || ((handle) => clearTimeout(handle as NodeJS.Timeout));
  }

  /** 当前进度快照（测试与调试用）。 */
  snapshot(): VerifyProgressPayload {
    return this.buildPayload();
  }

  /** 轮次开始：立即发一条起始事件并开始心跳。重复调用无效果。 */
  start(): void {
    if (this.started || this.closed) return;
    this.started = true;
    this.flush();
  }

  /** 摄入一条 reviewer 会话事件：映射为进度状态，按节流规则上报（尾部定时器保证不丢）。 */
  push(ev: SessionEvent | unknown): void {
    if (this.closed) return;
    let changed = false;
    try {
      changed = applyVerifyProgressEvent(this.state, ev);
    } catch {
      return;
    }
    if (!changed) return;
    this.dirty = true;
    const since = this.now() - this.lastEmitAt;
    if (since >= this.throttleMs) {
      this.flush();
      return;
    }
    if (this.trailingTimer == null) {
      const wait = Math.max(0, this.throttleMs - since);
      this.trailingTimer = this.setTimer(() => {
        this.trailingTimer = null;
        if (this.closed || !this.dirty) return;
        this.flush();
      }, wait);
    }
  }

  /** 结束：退订后调用；之后不再发出任何事件并清掉所有定时器（含尾部补发与心跳）。 */
  stop(): void {
    this.closed = true;
    this.clearTimers();
    this.dirty = false;
  }

  /** 是否还有活跃定时器（测试用：断言结束后无残留定时器）。 */
  hasPendingTimers(): boolean {
    return this.trailingTimer != null || this.heartbeatTimer != null;
  }

  private clearTimers(): void {
    if (this.trailingTimer != null) {
      try {
        this.clearTimer(this.trailingTimer);
      } catch {
        /* ignore */
      }
      this.trailingTimer = null;
    }
    if (this.heartbeatTimer != null) {
      try {
        this.clearTimer(this.heartbeatTimer);
      } catch {
        /* ignore */
      }
      this.heartbeatTimer = null;
    }
  }

  private buildPayload(): VerifyProgressPayload {
    const payload: VerifyProgressPayload = {
      type: 'tool_progress',
      name: this.name,
      round: this.round,
      step: this.state.step,
      startedAt: this.startedAt,
    };
    if (this.state.detail) payload.detail = this.state.detail;
    return payload;
  }

  /** 发出当前状态（合并后的最新状态），并重置尾部定时器与心跳。 */
  private flush(): void {
    if (this.closed) return;
    if (this.trailingTimer != null) {
      try {
        this.clearTimer(this.trailingTimer);
      } catch {
        /* ignore */
      }
      this.trailingTimer = null;
    }
    const payload = this.buildPayload();
    try {
      this.emitFn(payload);
    } catch {
      /* 进度是纯旁路，发送失败不得影响验证流程 */
    }
    this.lastEmitAt = this.now();
    this.dirty = false;
    this.armHeartbeat();
  }

  private armHeartbeat(): void {
    if (this.closed) return;
    if (this.heartbeatTimer != null) {
      try {
        this.clearTimer(this.heartbeatTimer);
      } catch {
        /* ignore */
      }
      this.heartbeatTimer = null;
    }
    this.heartbeatTimer = this.setTimer(() => {
      this.heartbeatTimer = null;
      if (this.closed) return;
      this.flush();
    }, this.heartbeatMs);
  }
}
