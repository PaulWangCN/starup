/**
 * 开工「任务理解与方案」可见正文回归：
 * - Runner 总控工作模式系统提示词：开工第一轮在调用任何工具之前，先用**可见正文**（不是思考 / reasoning）
 *   以 Markdown 写出「任务理解与方案」，写完必须立刻在本轮继续调用工具推进；并说明这不属于被禁止的「只输出方案」；
 * - 编排器 start() 的本轮 systemDirective 同样要求先用可见正文写出任务理解与方案，且不再落 role:'system' 的「开始任务」记录；
 * - 例外：由对话转来的任务（task_created 事件 payload.fromChat === true）方案已在对话中确认，
 *   start() 的 directive 不再要求先写「任务理解与方案」正文，但仍要求直接开工并走 submit_verification / complete_task；
 * - 全新任务（对话里没有任何消息）首次开工不再因缺 anchor message 抛「未能创建本轮消息」。
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { WebStore } from '../store';
import { McpManager } from '../mcp';
import { WebRunner } from '../runner';
import { WorkflowOrchestrator, type WorkflowRunnerLike } from '../orchestrator';
import { ensureDefaultBoard } from '../boards';
import { COORDINATOR_AGENT_ID } from '../roles';
import type { SessionRow, UiMessage } from '../types';
import type { WorkflowHooks, WorkflowRunInfo, WorkflowTurnResult } from '../runner';

jest.setTimeout(60000);

const tmpRoot = fs.mkdtempSync(path.join(process.env.STARUP_TEST_TMP || os.tmpdir(), 'starup-visible-plan-'));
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
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 120 });
  } catch {
    /* ignore */
  }
});

function makeDir(name: string): string {
  const dir = fs.mkdtempSync(path.join(tmpRoot, `${name}-`));
  cleanups.push(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 120 });
    } catch {
      /* ignore */
    }
  });
  return dir;
}

function makeStore(dir: string): WebStore {
  const store = new WebStore(path.join(dir, 'data'));
  cleanups.push(() => {
    try {
      store.close();
    } catch {
      /* ignore */
    }
  });
  return store;
}

function createTask(store: WebStore, id: string, cwd: string): SessionRow {
  const at = Date.now();
  const row: SessionRow = {
    id,
    kind: 'task',
    title: `可见方案测试 ${id}`,
    description: '开工第一轮先在可见正文写出任务理解与方案',
    workspaceId: 'ws-test',
    workspacePath: cwd,
    agentId: COORDINATOR_AGENT_ID,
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
    createdAt: at,
    updatedAt: at,
    lastMessageAt: at,
  };
  store.createTask(row, at);
  return row;
}

interface HeldTurn {
  content: string | null;
  directive: string;
  record: string;
}

/**
 * 桩 Runner：与真实 Runner 契约一致——没有用户原话也没有 systemRecord 时不落任何消息；
 * 回合挂起直到测试显式放行（便于观察 busy/运行态与失败事件）。
 */
class HeldRunner implements WorkflowRunnerLike {
  workflowHooks: WorkflowHooks | null = null;
  turns: HeldTurn[] = [];
  private releasers: Array<(r: WorkflowTurnResult) => void> = [];
  constructor(private readonly store: WebStore) {
    void this.store;
  }

  async createWorkflowSession(): Promise<SessionRow> {
    throw new Error('本用例不创建子会话');
  }

  async runWorkflowTurn(
    _sessionId: string,
    content: string | null,
    _wf: WorkflowRunInfo,
    opts: { attachmentIds?: string[]; systemDirective?: string; systemRecord?: string } = {}
  ): Promise<{ runId: string; result: Promise<WorkflowTurnResult>; message?: UiMessage; eventSeq: number }> {
    this.turns.push({
      content,
      directive: (opts.systemDirective ?? '').trim(),
      record: (opts.systemRecord ?? '').trim(),
    });
    const result = new Promise<WorkflowTurnResult>((resolve) => {
      this.releasers.push(resolve);
    });
    return { runId: `held-${this.turns.length}`, result, eventSeq: 0 };
  }

  releaseAll(result: WorkflowTurnResult = { status: 'completed' }): void {
    for (const resolve of this.releasers.splice(0)) resolve(result);
  }

  stopSession(): { ok: true; stopping: boolean } {
    return { ok: true, stopping: false };
  }

  notify(): void {
    /* noop */
  }
}

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 20000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`等待超时：${label}`);
}

function failures(store: WebStore, taskId: string) {
  return store.listTaskEvents(taskId).filter((e) => e.type === 'failure');
}

describe('开工第一轮：可见的「任务理解与方案」', () => {
  test('Runner 总控工作模式系统提示词要求先用可见正文写出任务理解与方案，写完立即继续调用工具', async () => {
    const dir = makeDir('runner');
    const store = makeStore(dir);
    const mcp = new McpManager(store, () => undefined);
    const runner = new WebRunner(store, mcp, () => undefined);
    cleanups.push(() => {
      try {
        void mcp.shutdown();
      } catch {
        /* ignore */
      }
      try {
        runner.codeIndexService.close();
      } catch {
        /* ignore */
      }
    });
    const row = {
      id: 'ses-visible-plan-prompt',
      title: '可见方案提示词测试',
      kind: 'task',
      cwd: dir,
      workspacePath: dir,
      workspaceId: 'ws-test',
      agentId: COORDINATOR_AGENT_ID,
      gitMode: 'direct',
      taskStatus: 'in_progress',
      boardId: 'board-default',
    } as any;
    const agent = { name: '测试总控', systemPrompt: '' } as any;
    runner.workflowHooks = { saveArtifact: () => ({ success: true }) } as any;
    const wf: WorkflowRunInfo = { mode: 'coordinator', taskId: row.id, stageId: 'in_progress', stepId: null };
    const toolset = await (runner as any).buildToolset(row, agent, wf, 'run-visible-plan', false, false);
    const sys = await (runner as any).buildSystemPrompt(row, agent, toolset);

    expect(sys).toContain('## 总控工作模式');
    // 开工第一轮先用可见正文（不是思考过程）写出任务理解与方案
    expect(sys).toContain('开工第一轮');
    expect(sys).toContain('任务理解与方案');
    expect(sys).toContain('**可见正文**');
    expect(sys).toContain('不是思考 / reasoning');
    expect(sys).toContain('Markdown 结构（小标题 + 列表、多段）');
    // 与「不要只输出方案」不冲突：写明写完必须继续调用工具推进，禁止的是写完就停
    expect(sys).toContain('不属于下面被禁止的「只输出方案」');
    expect(sys).toContain('写完必须立刻在本轮继续调用工具推进');
    expect(sys).toContain('这不是让你不要写方案');
    // 原有约束仍在
    expect(sys).toContain('只输出方案/进度汇报都不算推进');
  });

  test('全新任务首次 start()：不落「开始任务」系统记录、不因缺 anchor message 失败，总控回合正常在途', async () => {
    const dir = makeDir('start');
    const cwd = path.join(dir, 'repo');
    fs.mkdirSync(cwd, { recursive: true });
    const store = makeStore(dir);
    ensureDefaultBoard(store);
    const taskId = 'task-visible-plan-start';
    createTask(store, taskId, cwd);
    expect(store.listMessages(taskId)).toHaveLength(0);

    const runner = new HeldRunner(store);
    const orch = new WorkflowOrchestrator(store, runner);

    orch.start(taskId);
    await waitFor(() => runner.turns.length === 1, '总控启动消息');
    // 等挂起的 beginCoordinatorRun 走完（若抛错会被记成 failure 事件并释放 busy）
    await new Promise((r) => setTimeout(r, 30));

    const turn = runner.turns[0];
    expect(turn.content).toBeNull();
    // 不再落 role:'system' 的「开始任务」记录；只经 systemDirective 驱动
    expect(turn.record).toBe('');
    expect(store.listMessages(taskId)).toHaveLength(0);
    // 启动指令要求先用可见正文写出任务理解与方案，再派发/动手
    expect(turn.directive).toContain('任务理解与方案');
    expect(turn.directive).toContain('可见正文');
    expect(turn.directive).toContain('开始任务');
    // 缺 anchor message 不再抛「未能创建本轮消息」：回合保持运行且无失败事件
    expect(orch.getWorkflow(taskId).running).toBe(true);
    expect(failures(store, taskId)).toEqual([]);

    runner.releaseAll();
    await waitFor(() => !orch.getWorkflow(taskId).running, '总控回合结束');
    expect(failures(store, taskId)).toEqual([]);
  });

  test('看板新建任务（task_created 事件无 fromChat）：start() 仍要求先用可见正文写出「任务理解与方案」', async () => {
    const dir = makeDir('board-created');
    const cwd = path.join(dir, 'repo');
    fs.mkdirSync(cwd, { recursive: true });
    const store = makeStore(dir);
    ensureDefaultBoard(store);
    const taskId = 'task-board-created-start';
    createTask(store, taskId, cwd);
    // 看板新建任务写入的 task_created 事件没有 payload（无 fromChat）
    store.insertTaskEvent({
      id: 'evt-board-created',
      taskId,
      type: 'task_created',
      phase: 'understand',
      actorKind: 'agent',
      actorName: '测试总控',
      title: '新建任务：看板创建',
      detail: '看板创建的任务',
      status: 'done',
      parentId: null,
      runId: null,
      startedAt: Date.now(),
      endedAt: null,
      artifactId: null,
      payload: {},
    });
    const runner = new HeldRunner(store);
    const orch = new WorkflowOrchestrator(store, runner);

    orch.start(taskId);
    await waitFor(() => runner.turns.length === 1, '总控启动消息');
    await new Promise((r) => setTimeout(r, 30));

    const turn = runner.turns[0];
    expect(turn.directive).toContain('开始任务');
    expect(turn.directive).toContain('任务理解与方案');
    expect(turn.directive).toContain('可见正文');
    expect(turn.directive).toContain('先在调用任何工具之前');
    expect(turn.directive).toContain('submit_verification');
    expect(turn.directive).toContain('complete_task');
    expect(failures(store, taskId)).toEqual([]);

    runner.releaseAll();
    await waitFor(() => !orch.getWorkflow(taskId).running, '总控回合结束');
  });

  test('由对话转来的任务（task_created + payload.fromChat）：start() 不再要求重复输出「任务理解与方案」正文，但仍要求开工、验证与收尾', async () => {
    const dir = makeDir('from-chat');
    const cwd = path.join(dir, 'repo');
    fs.mkdirSync(cwd, { recursive: true });
    const store = makeStore(dir);
    ensureDefaultBoard(store);
    const taskId = 'task-from-chat-start';
    createTask(store, taskId, cwd);
    // 与 runner.startTaskFromChat 写入的事件一致：task_created 且 payload.fromChat === true
    store.insertTaskEvent({
      id: 'evt-task-created-from-chat',
      taskId,
      type: 'task_created',
      phase: 'understand',
      actorKind: 'agent',
      actorName: '测试总控',
      title: '从对话创建任务：需求与方案已在对话中确认',
      detail: '需求与方案已在对话中确认',
      status: 'done',
      parentId: null,
      runId: null,
      startedAt: Date.now(),
      endedAt: null,
      artifactId: null,
      payload: { fromChat: true },
    });
    const runner = new HeldRunner(store);
    const orch = new WorkflowOrchestrator(store, runner);

    orch.start(taskId);
    await waitFor(() => runner.turns.length === 1, '总控启动消息');
    await new Promise((r) => setTimeout(r, 30));

    const turn = runner.turns[0];
    expect(turn.content).toBeNull();
    expect(turn.directive).toContain('由对话转来');
    expect(turn.directive).toContain('无需再重复输出「任务理解与方案」正文');
    // 不再包含「先在调用任何工具之前用可见正文写出…」的强制要求
    expect(turn.directive).not.toContain('先在调用任何工具之前');
    expect(turn.directive).not.toContain('可见正文');
    // 直接开工 + 仍要只读验证与收尾
    expect(turn.directive).toContain('直接开始推进');
    expect(turn.directive).toContain('submit_verification');
    expect(turn.directive).toContain('complete_task');
    expect(orch.getWorkflow(taskId).running).toBe(true);
    expect(failures(store, taskId)).toEqual([]);

    runner.releaseAll();
    await waitFor(() => !orch.getWorkflow(taskId).running, '总控回合结束');
    expect(failures(store, taskId)).toEqual([]);
  });
});
