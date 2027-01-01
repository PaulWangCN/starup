/**
 * 「总控派发子代理」提示词硬门槛 + complete_task 可观测性回归测试。
 * 只断言提示词文案与 complete_task 的事件/返回文案，不改动任务成功的语义。
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { WebStore } from '../store';
import { WorkflowOrchestrator, type WorkflowRunnerLike } from '../orchestrator';
import type { WorkflowHookContext, WorkflowHooks, WorkflowRunInfo, WorkflowTurnResult } from '../runner';
import type { SessionRow } from '../types';
import { BUILTIN_ROLE_TEMPLATES, COORDINATOR_AGENT_ID } from '../roles';

jest.setTimeout(60000);

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'starup-dispatch-threshold-'));
const cleanups: Array<() => void> = [];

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
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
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
  fs.writeFileSync(path.join(cwd, 'README.md'), '# dispatch threshold fixture\n', 'utf8');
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
  const now = Date.now();
  const row: SessionRow = {
    id,
    kind: 'task',
    title: `派发门槛测试任务 ${id}`,
    description: '派发硬门槛测试任务',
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
    createdAt: now,
    updatedAt: now,
    lastMessageAt: now,
  };
  store.createTask(row, now);
  return row;
}

function hookCtx(taskId: string, stepId: string | null = null): WorkflowHookContext {
  return { taskId, runId: 'fake-run', agentId: COORDINATOR_AGENT_ID, stageId: 'stage-in_progress', stepId };
}

async function waitFor(fn: () => boolean, timeoutMs = 20000, label = '条件'): Promise<void> {
  const start = Date.now();
  while (!fn()) {
    if (Date.now() - start > timeoutMs) throw new Error(`等待${label}超时`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

let fakeSeq = 0;

/** 极简伪 Runner：记录提示词与系统通道，模型输出由回调决定；不调用大模型。 */
class CaptureRunner implements WorkflowRunnerLike {
  workflowHooks: WorkflowHooks | null = null;
  prompts: string[] = [];
  /** 总控回合的系统通道记录（content 应为 null；指令走 systemDirective）。 */
  turns: Array<{ content: string | null; directive: string; record: string }> = [];
  private resolveCoordinator: ((r: WorkflowTurnResult) => void) | null = null;
  constructor(
    private readonly store: WebStore,
    private readonly onWorker: (call: { cwd: string }) => string = () => '子代理完成'
  ) {}

  async createWorkflowSession(
    taskRow: SessionRow,
    opts: Parameters<WorkflowRunnerLike['createWorkflowSession']>[1]
  ): Promise<SessionRow> {
    const now = Date.now();
    const row: SessionRow = {
      ...taskRow,
      id: `fake-session-${++fakeSeq}`,
      kind: 'step',
      agentId: String(opts.agentId ?? ''),
      cwd: opts.cwd ?? taskRow.cwd,
      branch: opts.branch !== undefined ? opts.branch : taskRow.branch,
      worktreeId: opts.worktreeId !== undefined ? opts.worktreeId : taskRow.worktreeId,
      gitMode: opts.gitMode ?? taskRow.gitMode,
      taskStatus: null,
      taskOrder: null,
      statusChangedAt: null,
      parentTaskId: taskRow.id,
      createdAt: now,
      updatedAt: now,
      lastMessageAt: now,
    };
    this.store.insertSession(row);
    return row;
  }

  async runWorkflowTurn(
    sessionId: string,
    content: string | null,
    wf: WorkflowRunInfo,
    opts: { attachmentIds?: string[]; systemDirective?: string; systemRecord?: string } = {}
  ): Promise<{ runId: string; result: Promise<WorkflowTurnResult>; eventSeq?: number }> {
    const session = this.store.getSessionRow(sessionId);
    if (!session) throw new Error(`session missing: ${sessionId}`);
    const runId = `fake-run-${++fakeSeq}`;
    const text = typeof content === 'string' ? content.trim() : '';
    if (text) this.store.addMessage(sessionId, { role: 'user', content: text });
    else if (opts.systemRecord) this.store.addMessage(sessionId, { role: 'system', content: opts.systemRecord });
    if (wf.mode === 'worker') {
      const reply = this.onWorker({ cwd: session.cwd });
      this.store.addMessage(sessionId, { role: 'assistant', content: reply });
      return { runId, result: Promise.resolve({ status: 'completed' }), eventSeq: 0 };
    }
    if (wf.mode === 'review') {
      // 只读验证子代理：默认提交通过的验证结论，让 submit_verification 通过、complete_task 门禁放行。
      const ctx: WorkflowHookContext = {
        taskId: wf.taskId,
        runId,
        agentId: session.agentId,
        stageId: wf.stageId,
        stepId: wf.stepId,
      };
      if (this.workflowHooks?.recordVerification) {
        await this.workflowHooks.recordVerification(ctx, {
          passed: true,
          summary: '只读验证通过：改动与任务目标一致，验证命令通过。',
          findings: [],
          commands: [{ command: 'npm test', exitCode: 0, evidence: 'all tests passed' }],
        });
      }
      return { runId, result: Promise.resolve({ status: 'completed' }), eventSeq: 0 };
    }
    const directive = (opts.systemDirective ?? '').trim();
    this.turns.push({ content, directive, record: opts.systemRecord ?? '' });
    this.prompts.push([text, directive].filter(Boolean).join('\n'));
    const result = new Promise<WorkflowTurnResult>((resolve) => {
      this.resolveCoordinator = resolve;
    });
    return { runId, result, eventSeq: 0 };
  }

  finishCoordinator(): void {
    const resolve = this.resolveCoordinator;
    this.resolveCoordinator = null;
    if (resolve) resolve({ status: 'completed' });
  }

  stopSession(): { ok: true; stopping: boolean } {
    return { ok: true, stopping: false };
  }

  notify(): void {
    /* no-op */
  }
}

describe('总控派发硬门槛：提示词', () => {
  test('内置总控 systemPrompt 写入派发硬门槛，且不再有「简单或中等任务直接自己做」', () => {
    const prompt = BUILTIN_ROLE_TEMPLATES[0].systemPrompt;
    expect(prompt).toContain('派发硬门槛');
    expect(prompt).toContain('dispatch_worker');
    expect(prompt).toContain('单点小改');
    expect(prompt).toContain('2 个及以上可独立完成/交付/验证的工作块');
    expect(prompt).toContain('需要改动 2 个及以上文件');
    expect(prompt).toContain('跨文件调研');
    expect(prompt).not.toContain('简单或中等任务直接自己做');
    // 保留原有约定：只读委派、用户决策与「不编造」结尾
    expect(prompt).toContain('delegate_task');
    expect(prompt).toContain('ask_user');
    expect(prompt).toContain('不要编造已经完成的工作');
  });

  test('start() 不写 user / system 消息：只经 systemDirective 驱动；硬门槛保留在系统提示词', async () => {
    const { cwd, store } = setup('start');
    const taskId = 'task-start-prompt';
    createTask(store, taskId, cwd);
    const runner = new CaptureRunner(store);
    const orch = new WorkflowOrchestrator(store, runner);

    orch.start(taskId);
    await waitFor(() => runner.turns.length === 1, 10000, '总控启动消息');
    const turn = runner.turns[0];
    // 纯系统触发：不写用户消息，也不再落 role:'system' 的「开始任务」记录。
    expect(turn.content).toBeNull();
    expect(turn.directive).toContain('开始任务');
    expect(turn.directive).toContain('complete_task');
    expect(turn.directive).toContain('submit_verification');
    expect(turn.directive).not.toContain('【开始任务】');
    expect(turn.directive).toContain('任务理解与方案');
    expect(turn.record).toBe('');
    const stored = store.listMessages(taskId);
    expect(stored.filter((m) => m.role === 'user')).toHaveLength(0);
    expect(stored.filter((m) => m.role === 'system')).toHaveLength(0);
    // 常驻的派发硬门槛说明留在 runner 系统提示词（内置总控模板），不在本轮 directive 里大段重复。
    const systemPrompt = BUILTIN_ROLE_TEMPLATES[0].systemPrompt;
    expect(systemPrompt).toContain('派发硬门槛');
    expect(turn.directive).not.toContain('派发硬门槛');
    expect(turn.directive).not.toContain('单点小改');

    runner.finishCoordinator();
    await waitFor(() => !orch.getWorkflow(taskId).running, 10000, '总控回合结束');
  });
});

describe('complete_task 可观测性（不改变成功语义）', () => {
  test('全程未派发 worker：仍然完成，payload 带 workerCount/workerless，返回文案追加提醒', async () => {
    const { cwd, store } = setup('no-worker');
    const taskId = 'task-no-worker';
    createTask(store, taskId, cwd);
    const runner = new CaptureRunner(store);
    const orch = new WorkflowOrchestrator(store, runner);
    const h = runner.workflowHooks!;

    const verify = await h.submitVerification!(hookCtx(taskId), {});
    expect(verify.success).toBe(true);
    const res = await h.completeTask!(hookCtx(taskId), { summary: '单点小改：只改了一个文件的文案，无需派发子代理。' });
    expect(res.success).toBe(true);
    expect(res.result).toContain('全程未派发子代理（workerCount=0）');
    expect(res.result).toContain('summary');
    const event = store.listTaskEvents(taskId).find((e) => e.payload?.kind === 'task_completed');
    expect(event).toBeTruthy();
    expect(event!.payload).toMatchObject({ kind: 'task_completed', workerCount: 0, workerless: true });
    expect(orch.getWorkflow(taskId).plan?.status).toBe('completed');
  });

  test('派发并合并过 worker：payload 带 workerCount=1 且 workerless=false，返回文案不追加未派发提醒', async () => {
    const { cwd, store } = setup('with-worker');
    const taskId = 'task-with-worker';
    createTask(store, taskId, cwd);
    const runner = new CaptureRunner(store, ({ cwd: workerCwd }) => {
      fs.writeFileSync(path.join(workerCwd, 'worker.txt'), 'from worker\n', 'utf8');
      return '已完成：新增 worker.txt，未运行测试。';
    });
    const orch = new WorkflowOrchestrator(store, runner);
    const h = runner.workflowHooks!;

    const dispatched = await h.dispatchWorker!(hookCtx(taskId), { name: '实现 A', task: '新增 worker.txt' });
    expect(dispatched.success).toBe(true);
    await waitFor(() => orch.getWorkflow(taskId).workers.some((w) => w.status === 'reported'), 20000, '子代理汇报');
    const w = orch.getWorkflow(taskId).workers[0];
    const merged = await h.mergeWorker!(hookCtx(taskId), { worker_id: w.id });
    expect(merged.success).toBe(true);

    const verify = await h.submitVerification!(hookCtx(taskId), {});
    expect(verify.success).toBe(true);
    const res = await h.completeTask!(hookCtx(taskId), { summary: '子代理改动已合并并验证。' });
    expect(res.success).toBe(true);
    expect(res.result).not.toContain('全程未派发子代理');
    const event = store.listTaskEvents(taskId).find((e) => e.payload?.kind === 'task_completed');
    expect(event!.payload).toMatchObject({ kind: 'task_completed', workerCount: 1, workerless: false });
  });
});
