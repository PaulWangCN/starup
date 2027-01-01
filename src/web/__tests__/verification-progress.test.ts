/**
 * submit_verification 只读验证进度可见性（tool_progress）回归测试：
 * - 纯映射 / 节流 / 尾部补发 / 心跳 / stop 清理（注入时钟与定时器直接单测）；
 * - 编排器在验证轮运行期间向任务会话发 tool_progress，结束后不再发事件、无残留定时器。
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { WebStore } from '../store';
import { WorkflowOrchestrator, type WorkflowRunnerLike } from '../orchestrator';
import type { WorkflowHookContext, WorkflowHooks, WorkflowRunInfo, WorkflowTurnResult } from '../runner';
import type { SessionEvent, SessionRow } from '../types';
import { COORDINATOR_AGENT_ID } from '../roles';
import {
  VERIFY_PROGRESS_HEARTBEAT_MS,
  VERIFY_PROGRESS_THROTTLE_MS,
  VERIFY_PROGRESS_TOOL_NAME,
  VerifyProgressReporter,
  applyVerifyProgressEvent,
  describeVerifyToolProgress,
  type VerifyProgressPayload,
  type VerifyProgressState,
} from '../verifyProgress';

jest.setTimeout(120000);

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** 可控时钟 + 定时器：确定性验证节流 / 尾部补发 / 心跳 / stop 清理。 */
class FakeTimers {
  time = 0;
  private seq = 0;
  private pending = new Map<number, { at: number; fn: () => void }>();
  now = () => this.time;
  set = (fn: () => void, ms: number): unknown => {
    const id = ++this.seq;
    this.pending.set(id, { at: this.time + ms, fn });
    return id;
  };
  clear = (handle: unknown): void => {
    this.pending.delete(handle as number);
  };
  pendingCount(): number {
    return this.pending.size;
  }
  advance(ms: number): void {
    const target = this.time + ms;
    for (;;) {
      let nextId: number | null = null;
      let nextAt = Infinity;
      for (const [id, t] of this.pending) {
        if (t.at <= target && t.at < nextAt) {
          nextAt = t.at;
          nextId = id;
        }
      }
      if (nextId == null) break;
      const task = this.pending.get(nextId)!;
      this.pending.delete(nextId);
      this.time = task.at;
      task.fn();
    }
    this.time = target;
  }
}

type ToolProgressEvent = Extract<SessionEvent, { type: 'tool_progress' }>;

describe('只读验证进度：事件映射与 detail 生成', () => {
  test('detail：bash 优先用 description；否则命令首行；非 bash 用关键参数；解析不了只用工具名', () => {
    expect(describeVerifyToolProgress('bash', JSON.stringify({ command: 'npx jest', description: '运行全量单测' }))).toBe(
      'bash · 运行全量单测'
    );
    expect(describeVerifyToolProgress('bash', JSON.stringify({ command: 'npm test -- --runInBand\n| tail -20' }))).toBe(
      'bash · npm test -- --runInBand'
    );
    expect(describeVerifyToolProgress('read', JSON.stringify({ file_path: 'src/widget.ts' }))).toBe('read · src/widget.ts');
    expect(describeVerifyToolProgress('bash', '{不是 JSON')).toBe('bash');
    expect(describeVerifyToolProgress('bash', undefined)).toBe('bash');
    expect(describeVerifyToolProgress('', JSON.stringify({ a: 1 }))).toBe('tool');
    const longDesc = 'x'.repeat(80);
    expect(describeVerifyToolProgress('bash', JSON.stringify({ description: longDesc }))).toBe(`bash · ${'x'.repeat(60)}…`);
  });

  test('事件映射：iteration / tool_call_start / tool_call_end 让 step 递增；tool_call_start 更新 detail', () => {
    const state: VerifyProgressState = { step: 0 };
    expect(applyVerifyProgressEvent(state, { type: 'text_delta', delta: 'x' })).toBe(false);
    expect(state.step).toBe(0);
    expect(applyVerifyProgressEvent(state, { type: 'iteration', iteration: 1 })).toBe(true);
    expect(state.step).toBe(1);
    expect(state.detail).toBeUndefined();
    expect(
      applyVerifyProgressEvent(state, {
        type: 'tool_call_start',
        iteration: 1,
        toolCall: { id: 'c1', name: 'bash', arguments: JSON.stringify({ command: 'npm test', description: '运行全量单测' }) },
      })
    ).toBe(true);
    expect(state.step).toBe(2);
    expect(state.detail).toBe('bash · 运行全量单测');
    expect(applyVerifyProgressEvent(state, { type: 'tool_call_end', iteration: 1, id: 'c1', name: 'bash' })).toBe(true);
    expect(state.step).toBe(3);
    expect(state.detail).toBe('bash · 运行全量单测');
    expect(applyVerifyProgressEvent(state, null)).toBe(false);
  });
});

describe('只读验证进度：上报器节流 / 尾部补发 / 心跳 / stop', () => {
  function build(round = 2) {
    const clock = new FakeTimers();
    const sent: VerifyProgressPayload[] = [];
    const reporter = new VerifyProgressReporter({
      round,
      startedAt: 12345,
      emit: (p) => sent.push(p),
      now: clock.now,
      setTimer: clock.set,
      clearTimer: clock.clear,
    });
    return { clock, sent, reporter };
  }

  test('start 先发 step=0；2s 内合并更新，尾部定时器补发最新状态', () => {
    const { clock, sent, reporter } = build();
    reporter.start();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toEqual({
      type: 'tool_progress',
      name: VERIFY_PROGRESS_TOOL_NAME,
      round: 2,
      step: 0,
      startedAt: 12345,
    });

    reporter.push({ type: 'iteration', iteration: 1 });
    clock.advance(500);
    reporter.push({
      type: 'tool_call_start',
      iteration: 1,
      toolCall: { id: 'c1', name: 'bash', arguments: JSON.stringify({ command: 'npm test', description: '运行全量单测' }) },
    } as SessionEvent);
    clock.advance(1400);
    // 节流窗口（2s）内不重复发：中间更新被合并
    expect(sent).toHaveLength(1);
    clock.advance(100);
    // 尾部定时器在 2s 边界补发最新状态（step=2 + 最新 detail）
    expect(sent).toHaveLength(2);
    expect(sent[1]).toMatchObject({ step: 2, detail: 'bash · 运行全量单测', startedAt: 12345, round: 2 });
    reporter.stop();
  });

  test('超过 2s 无变化时心跳重发相同 step/detail，startedAt 不变；20s 前不发', () => {
    const { clock, sent, reporter } = build();
    reporter.start();
    clock.advance(VERIFY_PROGRESS_HEARTBEAT_MS - 1);
    expect(sent).toHaveLength(1);
    clock.advance(1);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toEqual(sent[0]);
    clock.advance(VERIFY_PROGRESS_HEARTBEAT_MS);
    expect(sent).toHaveLength(3);
    expect(sent[2]).toEqual(sent[0]);
    reporter.stop();
  });

  test('stop 清掉尾部补发与心跳定时器，之后 push 不再发事件', () => {
    const { clock, sent, reporter } = build();
    reporter.start();
    reporter.push({ type: 'iteration', iteration: 1 });
    expect(clock.pendingCount()).toBeGreaterThan(0);
    reporter.stop();
    expect(clock.pendingCount()).toBe(0);
    expect(reporter.hasPendingTimers()).toBe(false);
    const before = sent.length;
    reporter.push({ type: 'iteration', iteration: 2 });
    clock.advance(VERIFY_PROGRESS_HEARTBEAT_MS * 3);
    expect(sent).toHaveLength(before);
  });

  test('emit 抛错不影响上报器状态（进度是纯旁路）', () => {
    const clock = new FakeTimers();
    const reporter = new VerifyProgressReporter({
      round: 1,
      emit: () => {
        throw new Error('emit failed');
      },
      now: clock.now,
      setTimer: clock.set,
      clearTimer: clock.clear,
    });
    expect(() => reporter.start()).not.toThrow();
    expect(() => reporter.push({ type: 'iteration', iteration: 1 })).not.toThrow();
    expect(() => clock.advance(VERIFY_PROGRESS_THROTTLE_MS)).not.toThrow();
    expect(() => reporter.stop()).not.toThrow();
    expect(clock.pendingCount()).toBe(0);
  });
});

// ------------------------------------------------------------------ 编排器集成：真实节流参数

let tmpRoot = '';
const cleanups: Array<() => void> = [];

beforeAll(() => {
  tmpRoot = fs.mkdtempSync(path.join(process.env.STARUP_TEST_TMP || os.tmpdir(), 'starup-verify-progress-'));
});

afterEach(() => {
  while (cleanups.length) {
    try {
      cleanups.pop()!();
    } catch {
      /* ignore */
    }
  }
});

afterAll(() => {
  try {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
});

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function setup(name: string): { cwd: string; store: WebStore } {
  const dir = fs.mkdtempSync(path.join(tmpRoot, `${name}-`));
  const cwd = path.join(dir, 'repo');
  fs.mkdirSync(cwd, { recursive: true });
  fs.writeFileSync(path.join(cwd, 'README.md'), '# verification progress fixture\n', 'utf8');
  git(cwd, ['init', '-b', 'main']);
  git(cwd, ['config', 'user.name', 'Starup Tester']);
  git(cwd, ['config', 'user.email', 'tester@starup.local']);
  git(cwd, ['config', 'core.autocrlf', 'false']);
  git(cwd, ['add', '-A']);
  git(cwd, ['-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'init fixture']);
  const store = new WebStore(path.join(dir, 'data'));
  cleanups.push(() => {
    try {
      store.close();
    } catch {
      /* ignore */
    }
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      /* ignore */
    }
  });
  return { cwd, store };
}

function createTask(store: WebStore, id: string, cwd: string): SessionRow {
  const t = Date.now();
  const row: SessionRow = {
    id,
    kind: 'task',
    title: `验证进度任务 ${id}`,
    description: '实现一个小功能并通过验证',
    workspaceId: 'ws-test',
    workspacePath: cwd,
    agentId: 'builtin-assistant',
    agentName: '总控助手',
    agentIcon: 'assistant',
    agentColor: '#2c5f63',
    cwd,
    isolation: false,
    gitMode: 'direct',
    branch: null,
    baseBranch: null,
    worktreeId: null,
    modelConfigId: null,
    modelId: null,
    taskStatus: 'in_progress',
    taskOrder: null,
    statusChangedAt: null,
    boardId: 'board-default',
    autoFlow: false,
    parentTaskId: null,
    planStepId: null,
    parentSessionId: null,
    budgetMaxCostUsd: 0,
    budgetMaxTokens: 0,
    budgetMaxWallMinutes: 0,
    archivedAt: null,
    createdAt: t,
    updatedAt: t,
    lastMessageAt: t,
  };
  store.createTask(row, t);
  return row;
}

interface EvLog {
  seq: number;
  events: SessionEvent[];
  listeners: Set<(ev: SessionEvent) => void>;
}

interface ReviewInput {
  sessionId: string;
  ctx: WorkflowHookContext;
  prompt: string;
}

let fakeSeq = 0;

/** 伪 Runner：会话事件缓冲与真实 Runner 同语义；review 回合行为由 onReview 决定。 */
class ProgressFakeRunner implements WorkflowRunnerLike {
  workflowHooks: WorkflowHooks | null = null;
  stopped: string[] = [];
  private logs = new Map<string, EvLog>();
  constructor(
    private readonly store: WebStore,
    public onReview: (input: ReviewInput) => void | Promise<void>
  ) {}

  private logOf(sessionId: string): EvLog {
    let l = this.logs.get(sessionId);
    if (!l) {
      l = { seq: 0, events: [], listeners: new Set() };
      this.logs.set(sessionId, l);
    }
    return l;
  }

  /** 模拟真实 Runner 的 publish：写事件缓冲 + 分配 seq + 推给订阅者。 */
  publish(sessionId: string, payload: Record<string, unknown>): SessionEvent {
    const log = this.logOf(sessionId);
    log.seq += 1;
    const ev = { ...payload, seq: log.seq } as SessionEvent;
    log.events.push(ev);
    for (const listener of [...log.listeners]) listener(ev);
    return ev;
  }

  emitSessionEvent(sessionId: string, payload: any): void {
    this.publish(sessionId, payload);
  }

  subscribeEvents(sessionId: string, after: number, send: (ev: SessionEvent) => void): () => void {
    const log = this.logOf(sessionId);
    for (const ev of log.events) {
      if (ev.seq > after) send(ev);
    }
    log.listeners.add(send);
    return () => {
      log.listeners.delete(send);
    };
  }

  async createWorkflowSession(taskRow: SessionRow, opts: any): Promise<SessionRow> {
    const id = `fake-review-session-${++fakeSeq}`;
    const row: SessionRow = {
      ...taskRow,
      id,
      kind: 'step',
      title: typeof opts?.title === 'string' ? opts.title : '验证会话',
      description: typeof opts?.description === 'string' ? opts.description : '',
      planStepId: null,
      taskStatus: null,
      taskOrder: null,
      statusChangedAt: null,
      parentTaskId: taskRow.id,
      autoFlow: false,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      lastMessageAt: Date.now(),
    };
    this.store.insertSession(row);
    return row;
  }

  async runWorkflowTurn(
    sessionId: string,
    content: string | null,
    wf: WorkflowRunInfo,
    opts: { systemRecord?: string } = {}
  ): Promise<{ runId: string; result: Promise<WorkflowTurnResult>; message?: any; eventSeq?: number }> {
    const runId = `fake-run-${++fakeSeq}`;
    const result: WorkflowTurnResult = { status: 'completed' };
    if (wf.mode === 'review') {
      const ctx: WorkflowHookContext = {
        taskId: wf.taskId,
        runId,
        agentId: COORDINATOR_AGENT_ID,
        stageId: wf.stageId,
        stepId: wf.stepId,
      };
      await this.onReview({ sessionId, ctx, prompt: content ?? opts.systemRecord ?? '' });
      return { runId, result: Promise.resolve(result), message: undefined, eventSeq: 0 };
    }
    const text = content ?? opts.systemRecord ?? '';
    const message = this.store.addMessage(sessionId, { role: content == null ? 'system' : 'user', content: text });
    return { runId, result: Promise.resolve(result), message, eventSeq: 0 };
  }

  stopSession(sessionId: string): { ok: true; stopping: boolean } {
    this.stopped.push(sessionId);
    return { ok: true, stopping: true };
  }

  notify(): void {
    /* no-op */
  }
}

function hookCtx(taskId: string): WorkflowHookContext {
  return { taskId, runId: 'fake-run-coordinator', agentId: COORDINATOR_AGENT_ID, stageId: 'stage-in_progress', stepId: null };
}

const PASS_ARGS = {
  passed: true,
  summary: '改动符合任务目标，测试通过。',
  findings: [],
  commands: [{ command: 'npm test', exitCode: 0, evidence: 'all tests passed' }],
};

describe('submit_verification 只读验证进度可见性', () => {
  test('验证轮运行期间任务会话收到 tool_progress（step 递增 / detail 反映当前工具），结束后不再有新事件', async () => {
    const { store, cwd } = setup('progress-live');
    const taskId = 'task-progress-live';
    createTask(store, taskId, cwd);
    let runner: ProgressFakeRunner;
    runner = new ProgressFakeRunner(store, async ({ sessionId, ctx }) => {
      runner.publish(sessionId, { type: 'iteration', iteration: 1 });
      runner.publish(sessionId, {
        type: 'tool_call_start',
        iteration: 1,
        toolCall: { id: 'c1', name: 'bash', arguments: JSON.stringify({ command: 'npx jest --runInBand', description: '运行全量单测' }) },
      });
      await sleep(VERIFY_PROGRESS_THROTTLE_MS + 200);
      runner.publish(sessionId, { type: 'tool_call_end', iteration: 1, id: 'c1', name: 'bash', success: true, durationMs: 100 });
      runner.publish(sessionId, {
        type: 'tool_call_start',
        iteration: 1,
        toolCall: { id: 'c2', name: 'read', arguments: JSON.stringify({ file_path: 'src/widget.ts' }) },
      });
      await sleep(VERIFY_PROGRESS_THROTTLE_MS + 200);
      const res = await runner.workflowHooks!.recordVerification!(ctx, PASS_ARGS);
      expect(res.success).toBe(true);
    });
    const orch = new WorkflowOrchestrator(store, runner);
    const events: SessionEvent[] = [];
    const unsubscribe = runner.subscribeEvents(taskId, 0, (ev) => events.push(ev));
    try {
      const res = await runner.workflowHooks!.submitVerification!(hookCtx(taskId), {});
      expect(res.success).toBe(true);
      const done = await runner.workflowHooks!.completeTask!(hookCtx(taskId), { summary: '功能已完成' });
      expect(done.success).toBe(true);
      const progress = events.filter((e): e is ToolProgressEvent => e.type === 'tool_progress');
      // 起始 step=0；2s 节流后分别补发「bash 全量单测」（step=2）与「read」（step=4）
      expect(progress.map((p) => p.step)).toEqual([0, 2, 4]);
      expect(progress[0]).toMatchObject({ name: VERIFY_PROGRESS_TOOL_NAME, round: 1, step: 0 });
      expect(typeof progress[0].startedAt).toBe('number');
      expect(progress[0].detail).toBeUndefined();
      expect(progress[1].detail).toBe('bash · 运行全量单测');
      expect(progress[2].detail).toBe('read · src/widget.ts');
      for (const p of progress) {
        expect(p.name).toBe(VERIFY_PROGRESS_TOOL_NAME);
        expect(p.round).toBe(1);
        expect(p.startedAt).toBe(progress[0].startedAt);
      }
      // 结束后不再发 tool_progress，也没有其它事件冒出来（尾部定时器 / 心跳已清）
      const countAfter = progress.length;
      const totalAfter = events.length;
      await sleep(VERIFY_PROGRESS_THROTTLE_MS + 400);
      expect(events.filter((e) => e.type === 'tool_progress')).toHaveLength(countAfter);
      expect(events.length).toBe(totalAfter);
    } finally {
      unsubscribe();
    }
    expect(orch.getWorkflow(taskId).phase).toBe('awaiting_acceptance');
  });

  test('验证未提交结论（record==null / nudge 重试）结束时同样清掉定时器，之后不再发 tool_progress', async () => {
    const { store, cwd } = setup('progress-null');
    const taskId = 'task-progress-null';
    createTask(store, taskId, cwd);
    let reviews = 0;
    let runner: ProgressFakeRunner;
    runner = new ProgressFakeRunner(store, async ({ sessionId }) => {
      reviews += 1;
      runner.publish(sessionId, { type: 'iteration', iteration: reviews });
      runner.publish(sessionId, {
        type: 'tool_call_start',
        iteration: reviews,
        toolCall: { id: `c${reviews}`, name: 'bash', arguments: JSON.stringify({ description: '运行全量单测' }) },
      });
      // 不调用 record_verification：走 record==null / nudge 重试路径
    });
    const orch = new WorkflowOrchestrator(store, runner);
    const events: SessionEvent[] = [];
    const unsubscribe = runner.subscribeEvents(taskId, 0, (ev) => events.push(ev));
    try {
      const res = await runner.workflowHooks!.submitVerification!(hookCtx(taskId), {});
      expect(res.success).toBe(false);
      expect(reviews).toBe(2); // 首次回合 + 1 次 nudge 提醒
      const progress = events.filter((e): e is ToolProgressEvent => e.type === 'tool_progress');
      expect(progress).toHaveLength(1);
      expect(progress[0].step).toBe(0);
      await sleep(VERIFY_PROGRESS_THROTTLE_MS + 400);
      expect(events.filter((e) => e.type === 'tool_progress')).toHaveLength(1);
      expect(events.length).toBe(1);
    } finally {
      unsubscribe();
    }
    expect(orch.getWorkflow(taskId).status).not.toBe('completed');
  });
});
