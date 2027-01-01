/**
 * 回归：总控轮次绝不向任务对话落 role:'system' 消息。
 * 覆盖继续 / 重试 / 验证上限「继续修复」/「打回重做（无理由）」/ 评审批注（rework 与 instruction 两种模式）/
 * 更新中断自动续跑：每轮都由 systemDirective 驱动（非空），任务会话 listMessages 里没有任何 role:'system'，
 * 用户原话仍以 role:'user' 原样落库。
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { WebStore } from '../store';
import { WorkflowOrchestrator, type WorkflowRunnerLike } from '../orchestrator';
import type { WorkflowHookContext, WorkflowHooks, WorkflowRunInfo, WorkflowTurnResult } from '../runner';
import type { SessionRow, UiMessage } from '../types';
import { COORDINATOR_AGENT_ID } from '../roles';
import { MAX_VERIFICATION_ROUNDS } from '../verificationRecord';

jest.setTimeout(120000);

const tmpRoot = fs.mkdtempSync(path.join(process.env.STARUP_TEST_TMP || os.tmpdir(), 'starup-coord-no-sys-'));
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

function writeFile(dir: string, rel: string, content: string): void {
  const p = path.join(dir, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content, 'utf8');
}

function setup(name: string): { store: WebStore; cwd: string; dir: string } {
  const dir = fs.mkdtempSync(path.join(tmpRoot, `${name}-`));
  const cwd = path.join(dir, 'repo');
  fs.mkdirSync(cwd, { recursive: true });
  writeFile(cwd, 'README.md', '# no system record fixture\n');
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
  return { store, cwd, dir };
}

function createTask(store: WebStore, id: string, cwd: string): SessionRow {
  const t = Date.now();
  const row: SessionRow = {
    id,
    kind: 'task',
    title: `总控无系统记录 ${id}`,
    description: '实现一个小功能并通过验证',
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
    createdAt: t,
    updatedAt: t,
    lastMessageAt: t,
  };
  store.createTask(row, t);
  return row;
}

interface CoordCall {
  sessionId: string;
  content: string | null;
  directive: string;
  record: string;
}

let seq = 0;

function hookCtx(taskId: string): WorkflowHookContext {
  return { taskId, runId: 'fake-run-coordinator', agentId: COORDINATOR_AGENT_ID, stageId: 'stage-in_progress', stepId: null };
}

function failArgs(): Record<string, unknown> {
  return {
    passed: false,
    summary: '发现 1 个未解决的重要问题。',
    findings: [
      { severity: 'important', file: 'src/a.ts', line: 12, title: '缺少边界检查', evidence: '未处理 x === 0', suggestion: '补齐分支' },
    ],
    commands: [{ command: 'npm test', exitCode: 1, evidence: '1 failing' }],
  };
}

/** 伪 Runner：按真实契约落库——user 原话落 role:'user'；只有显式 systemRecord 才落 role:'system'；纯 directive 不落消息。 */
class StubRunner implements WorkflowRunnerLike {
  workflowHooks: WorkflowHooks | null = null;
  coordCalls: CoordCall[] = [];
  constructor(protected readonly store: WebStore) {}

  async createWorkflowSession(taskRow: SessionRow, opts: any): Promise<SessionRow> {
    const row: SessionRow = {
      ...taskRow,
      id: `step-${++seq}`,
      kind: 'step',
      title: typeof opts?.title === 'string' ? opts.title : '验证会话',
      description: '',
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
    opts: { attachmentIds?: string[]; systemDirective?: string; systemRecord?: string } = {}
  ): Promise<{ runId: string; result: Promise<WorkflowTurnResult>; message?: UiMessage; eventSeq?: number }> {
    const runId = `stub-run-${++seq}`;
    if (wf.mode === 'review') {
      const ctx: WorkflowHookContext = {
        taskId: wf.taskId,
        runId,
        agentId: COORDINATOR_AGENT_ID,
        stageId: wf.stageId,
        stepId: wf.stepId,
      };
      await this.workflowHooks!.recordVerification!(ctx, failArgs());
      return { runId, result: Promise.resolve({ status: 'completed' } as WorkflowTurnResult), eventSeq: 0 };
    }
    const text = typeof content === 'string' ? content.trim() : '';
    const directive = (opts.systemDirective ?? '').trim();
    const record = (opts.systemRecord ?? '').trim();
    if (wf.mode === 'coordinator') this.coordCalls.push({ sessionId, content, directive, record });
    const message = text
      ? this.store.addMessage(sessionId, { role: 'user', content: text })
      : record
        ? this.store.addMessage(sessionId, { role: 'system', content: record })
        : undefined;
    return { runId, result: Promise.resolve({ status: 'completed' } as WorkflowTurnResult), message, eventSeq: 0 };
  }

  stopSession(): { ok: true; stopping: boolean } {
    return { ok: true, stopping: false };
  }

  notify(): void {
    /* noop */
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitIdle(orch: WorkflowOrchestrator, taskId: string): Promise<void> {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    if (!orch.getWorkflow(taskId).running) return;
    await sleep(10);
  }
  throw new Error('等待总控回合结束超时');
}

function expectNoSystemMessage(store: WebStore, taskId: string): void {
  expect(store.listMessages(taskId).filter((m) => m.role === 'system')).toHaveLength(0);
}

describe('总控轮次不落 role:system 消息', () => {
  test('start / resume / retry：只经 systemDirective 驱动，任务对话没有任何消息', async () => {
    const { store, cwd } = setup('basic');
    const runner = new StubRunner(store);
    const orch = new WorkflowOrchestrator(store, runner);

    for (const [taskId, method] of [
      ['t-start', 'start'],
      ['t-resume', 'resume'],
      ['t-retry', 'retry'],
    ] as const) {
      createTask(store, taskId, cwd);
      if (method === 'retry') {
        const t = Date.now();
        store.upsertTaskPlan({
          taskId,
          summary: '中断',
          status: 'paused',
          pauseReason: '中断',
          pauseKind: 'runtime_error',
          error: '中断',
          runCount: 1,
          version: 1,
          approvedAt: t,
          acceptedAt: null,
          reworkCount: 0,
          createdAt: t,
          updatedAt: t,
        });
      }
      const before = runner.coordCalls.length;
      (orch[method] as (id: string) => unknown)(taskId);
      await waitIdle(orch, taskId);
      expect(runner.coordCalls.length).toBe(before + 1);
      const call = runner.coordCalls[before];
      expect(call.content).toBeNull();
      expect(call.directive.length).toBeGreaterThan(0);
      expect(call.record).toBe('');
      expectNoSystemMessage(store, taskId);
      expect(store.listMessages(taskId)).toHaveLength(0);
    }
  });

  test('验证上限「继续修复」与「打回重做（无理由）」：不落 role:system，findings 走 systemDirective', async () => {
    const a = setup('cap-continue');
    createTask(a.store, 't-continue', a.cwd);
    const ra = new StubRunner(a.store);
    const oa = new WorkflowOrchestrator(a.store, ra);
    for (let i = 1; i <= MAX_VERIFICATION_ROUNDS; i += 1) {
      writeFile(a.cwd, `src/change-${i}.ts`, `export const v = ${i};\n`);
      const res = await ra.workflowHooks!.completeTask!(hookCtx('t-continue'), { summary: `第 ${i} 次提交` });
      expect(res.success).toBe(false);
    }
    await oa.continueAfterVerificationCap('t-continue');
    await waitIdle(oa, 't-continue');
    expect(ra.coordCalls).toHaveLength(1);
    expect(ra.coordCalls[0].content).toBeNull();
    expect(ra.coordCalls[0].directive).toContain('继续完成修复');
    expect(ra.coordCalls[0].record).toBe('');
    expectNoSystemMessage(a.store, 't-continue');

    const b = setup('cap-rework');
    createTask(b.store, 't-rework', b.cwd);
    const rb = new StubRunner(b.store);
    const ob = new WorkflowOrchestrator(b.store, rb);
    for (let i = 1; i <= MAX_VERIFICATION_ROUNDS; i += 1) {
      writeFile(b.cwd, `src/change-${i}.ts`, `export const v = ${i};\n`);
      const res = await rb.workflowHooks!.completeTask!(hookCtx('t-rework'), { summary: `第 ${i} 次提交` });
      expect(res.success).toBe(false);
    }
    await ob.reworkAfterVerificationCap('t-rework');
    await waitIdle(ob, 't-rework');
    expect(rb.coordCalls).toHaveLength(1);
    expect(rb.coordCalls[0].content).toBeNull();
    expect(rb.coordCalls[0].directive).toContain('打回重做');
    expect(rb.coordCalls[0].record).toBe('');
    expectNoSystemMessage(b.store, 't-rework');
  });

  test('代码评审批注（instruction 与 rework 两种模式）：用户批注原文落 user，处理指令走 systemDirective，无 system 消息', async () => {
    const c = setup('review-instruction');
    createTask(c.store, 't-rc-ins', c.cwd);
    const rc = new StubRunner(c.store);
    const oc = new WorkflowOrchestrator(c.store, rc);
    c.store.insertReviewComment({
      id: 'rc-1',
      taskId: 't-rc-ins',
      filePath: 'src/a.ts',
      lineNo: 3,
      side: 'new',
      lineText: 'doThing();',
      body: '异常分支要补测试',
      status: 'open',
      createdAt: Date.now(),
      sentAt: null,
    });
    expect(oc.addReviewComments('t-rc-ins').mode).toBe('instruction');
    await waitIdle(oc, 't-rc-ins');
    expect(rc.coordCalls).toHaveLength(1);
    expect(rc.coordCalls[0].content).toContain('批注：异常分支要补测试');
    expect(rc.coordCalls[0].directive).toContain('用户在改动页留下了 1 条代码评审批注');
    expect(rc.coordCalls[0].record).toBe('');
    expectNoSystemMessage(c.store, 't-rc-ins');
    const insMsgs = c.store.listMessages('t-rc-ins').filter((m) => m.role === 'user');
    expect(insMsgs).toHaveLength(1);
    expect(insMsgs[0].content).toContain('批注：异常分支要补测试');

    const d = setup('review-rework');
    createTask(d.store, 't-rc-rw', d.cwd);
    const t = Date.now();
    d.store.upsertTaskPlan({
      taskId: 't-rc-rw',
      summary: '已完成',
      status: 'completed',
      pauseReason: null,
      pauseKind: null,
      error: null,
      runCount: 0,
      createdAt: t,
      updatedAt: t,
      version: 1,
      approvedAt: null,
      acceptedAt: null,
      reworkCount: 0,
    });
    d.store.updateTask('t-rc-rw', { status: 'done' });
    d.store.insertReviewComment({
      id: 'rc-rw-1',
      taskId: 't-rc-rw',
      filePath: 'src/b.ts',
      lineNo: 5,
      side: 'old',
      lineText: 'old();',
      body: '删掉旧逻辑',
      status: 'open',
      createdAt: t,
      sentAt: null,
    });
    const rd = new StubRunner(d.store);
    const od = new WorkflowOrchestrator(d.store, rd);
    expect(od.addReviewComments('t-rc-rw').mode).toBe('rework');
    await waitIdle(od, 't-rc-rw');
    expect(rd.coordCalls).toHaveLength(1);
    expect(rd.coordCalls[0].content).toContain('批注：删掉旧逻辑');
    expect(rd.coordCalls[0].directive).toContain('用户在改动页留下了 1 条代码评审批注');
    expect(rd.coordCalls[0].record).toBe('');
    expectNoSystemMessage(d.store, 't-rc-rw');
    const rwMsgs = d.store.listMessages('t-rc-rw').filter((m) => m.role === 'user');
    expect(rwMsgs).toHaveLength(1);
    expect(rwMsgs[0].content).toContain('批注：删掉旧逻辑');
  });

  test('应用更新中断后自动续跑：只经 systemDirective 驱动，不落 role:system', async () => {
    const e = setup('upgrade-resume');
    createTask(e.store, 't-up', e.cwd);
    const t = Date.now();
    e.store.upsertTaskPlan({
      taskId: 't-up',
      summary: '执行中',
      status: 'executing',
      pauseReason: null,
      pauseKind: null,
      error: null,
      runCount: 1,
      version: 1,
      approvedAt: t,
      acceptedAt: null,
      reworkCount: 0,
      createdAt: t,
      updatedAt: t,
    });
    const re = new StubRunner(e.store);
    const oe = new WorkflowOrchestrator(e.store, re, { listLiveRuntimeIds: () => [] });
    oe.recoverInterrupted({ fromUpgrade: true });
    await sleep(30);
    await waitIdle(oe, 't-up');
    expect(re.coordCalls).toHaveLength(1);
    expect(re.coordCalls[0].content).toBeNull();
    expect(re.coordCalls[0].directive).toContain('自动继续');
    expect(re.coordCalls[0].record).toBe('');
    expectNoSystemMessage(e.store, 't-up');
    expect(e.store.listMessages('t-up')).toHaveLength(0);
  });
});
