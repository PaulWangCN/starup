/**
 * 结构化验证门禁回归测试：submit_verification 拉起只读验证子代理（同时指纹复用/回传记录）、
 * 验证记录新鲜度、findings 严重度/证据过滤、自动返工与轮次上限暂停；
 * complete_task 只做收口：当前改动没有通过的验证记录时快速失败、绝不拉起验证。
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { WebStore } from '../store';
import { COMPLETION_REPORT_TITLE, WorkflowOrchestrator, type WorkflowRunnerLike } from '../orchestrator';
import { isIncompleteVerificationRecord } from '../verificationRecord';
import type { WorkflowHookContext, WorkflowHooks, WorkflowRunInfo, WorkflowTurnResult } from '../runner';
import type { SessionRow, TaskArtifact, VerificationRecord } from '../types';
import { COORDINATOR_AGENT_ID } from '../roles';
import {
  formatVerificationContent,
  normalizeVerificationFindings,
  parseVerificationRecord,
  buildVerificationRecord,
} from '../verificationRecord';
import { reviewPassed } from '../taskEvents';
import { assessToolCall, DEFAULT_AUTONOMY_POLICY } from '../policy';
import { buildAcceptanceReport } from '../acceptanceReport';

jest.setTimeout(120000);

let tmpRoot = '';
const cleanups: Array<() => void> = [];

beforeAll(() => {
  tmpRoot = fs.mkdtempSync(path.join(process.env.STARUP_TEST_TMP || os.tmpdir(), 'starup-verify-gate-'));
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

function writeFile(dir: string, rel: string, content: string): void {
  const p = path.join(dir, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content, 'utf8');
}

function setup(name: string): { cwd: string; store: WebStore } {
  const dir = fs.mkdtempSync(path.join(tmpRoot, `${name}-`));
  const cwd = path.join(dir, 'repo');
  fs.mkdirSync(cwd, { recursive: true });
  writeFile(cwd, 'README.md', '# verification gate fixture\n');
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
    title: `验证门禁任务 ${id}`,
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

interface ReviewCall {
  index: number;
  sessionId: string;
  prompt: string;
  /** 验证工单是否以系统记录（而非用户原话）交付：隐藏子会话不冒充用户发言。 */
  asSystemRecord: boolean;
  ctx: WorkflowHookContext;
}

type ReviewArgs = Record<string, unknown> | null;

let fakeSeq = 0;

/** 伪 Runner：模型输出由 onReview 决定；review 模式调用 recordVerification hook 落库。 */
class FakeRunner implements WorkflowRunnerLike {
  workflowHooks: WorkflowHooks | null = null;
  reviewCalls: ReviewCall[] = [];
  /** 总控 / 合并等非 review 回合记录（用于断言交给总控的提示词）。 */
  coordinatorCalls: Array<{ content: string; wf: WorkflowRunInfo; sessionId: string }> = [];
  /** stopSession 调用记录。 */
  stopped: string[] = [];
  constructor(
    private readonly store: WebStore,
    public onReview: (call: ReviewCall) => ReviewArgs | Promise<ReviewArgs>
  ) {}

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
    opts: { attachmentIds?: string[]; systemDirective?: string; systemRecord?: string } = {}
  ): Promise<{ runId: string; result: Promise<WorkflowTurnResult>; message?: any; eventSeq?: number }> {
    const runId = `fake-run-${++fakeSeq}`;
    const ctx: WorkflowHookContext = {
      taskId: wf.taskId,
      runId,
      agentId: COORDINATOR_AGENT_ID,
      stageId: wf.stageId,
      stepId: wf.stepId,
    };
    const result: WorkflowTurnResult = { status: 'completed' };
    if (wf.mode === 'review') {
      // 验证工单由编排器以系统记录交付（content 为空 + systemRecord）；隐藏子会话不冒充用户原话。
      const asSystemRecord = content == null && !!opts.systemRecord;
      const prompt = content ?? opts.systemRecord ?? '';
      const call: ReviewCall = { index: this.reviewCalls.length, sessionId, prompt, asSystemRecord, ctx };
      this.reviewCalls.push(call);
      const args = await this.onReview(call);
      if (args && this.workflowHooks?.recordVerification) {
        const res = await this.workflowHooks.recordVerification(ctx, args);
        if (!res.success) result.status = 'completed';
      }
      return { runId, result: Promise.resolve(result), message: undefined, eventSeq: 0 };
    }
    // 总控 / 合并等非 review 回合：落库消息（真实 Runner 同款语义）并记录提示词。
    const text = content ?? opts.systemRecord ?? '';
    this.coordinatorCalls.push({ content: text, wf, sessionId });
    const message = this.store.addMessage(sessionId, { role: content == null ? 'system' : 'user', content: text });
    return { runId, result: Promise.resolve({ status: 'completed' } as WorkflowTurnResult), message, eventSeq: 0 };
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

function reviewsOf(store: WebStore, taskId: string): TaskArtifact[] {
  return store.listTaskArtifacts(taskId).filter((a) => a.type === 'review');
}

function recordOf(art: TaskArtifact): VerificationRecord {
  const rec = parseVerificationRecord(art.content);
  if (!rec) throw new Error('验证产物缺少结构化记录');
  return rec;
}

const PASS_ARGS = {
  passed: true,
  summary: '改动符合任务目标，测试通过。',
  findings: [],
  commands: [{ command: 'npm test', exitCode: 0, evidence: 'all tests passed' }],
};

function failArgs(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    passed: false,
    summary: '发现 1 个未解决的重要问题。',
    findings: [
      {
        severity: 'important',
        file: 'src/a.ts',
        line: 12,
        title: '缺少边界检查',
        evidence: 'diff: if (x > 0) 未处理 x === 0',
        suggestion: '补齐 x===0 分支',
      },
    ],
    commands: [{ command: 'npm test', exitCode: 1, evidence: '1 failing' }],
    ...overrides,
  };
}

// 结构化记录纯函数
describe('验证记录归一与格式化', () => {
  test('缺证据 / file / line 的 finding 被丢弃；nit 不阻断；未解决 important 强制未通过', () => {
    const dropped = { value: 0 };
    const rec = buildVerificationRecord(
      {
        passed: true,
        summary: 'ok',
        findings: [
          { severity: 'nit', file: 'src/a.ts', line: 3, title: '命名小问题', evidence: 'const Foo = 1' },
          { severity: 'important', file: 'src/b.ts', line: 4, title: '无证据', evidence: '' },
          { severity: 'important', file: 'src/c.ts', line: 0, title: '无行号', evidence: '原文' },
          { severity: 'important', file: '', line: 5, title: '无文件', evidence: '原文' },
        ],
        commands: [{ command: 'npm test', exitCode: 0, evidence: 'ok' }],
      },
      { round: 1, dropped }
    );
    expect(dropped.value).toBe(3);
    expect(rec.findings).toHaveLength(1);
    expect(rec.findings[0].severity).toBe('nit');
    expect(rec.passed).toBe(true);
    const blocked = buildVerificationRecord(
      {
        passed: true,
        summary: '故意说通过',
        findings: [{ severity: 'important', file: 'src/a.ts', line: 1, title: '真问题', evidence: 'const x = 1' }],
      },
      { round: 1 }
    );
    expect(blocked.passed).toBe(false);
  });

  test('上一轮 findings 未复评时按 open 带入；disputed 无理由视为 open', () => {
    const prev = normalizeVerificationFindings(
      [{ severity: 'important', file: 'src/a.ts', line: 2, title: '旧问题', evidence: 'old' }],
      []
    ).findings;
    expect(prev[0].id).toBe('F1');
    const next = normalizeVerificationFindings(
      [{ id: 'F1', severity: 'important', file: 'src/a.ts', line: 2, title: '旧问题', evidence: 'new', disposition: 'disputed' }],
      prev
    );
    expect(next.findings[0].disposition).toBe('open');
    const carried = normalizeVerificationFindings([], prev);
    expect(carried.findings[0].disposition).toBe('open');
  });

  test('内容格式化与解析可往返；reviewPassed 优先结构化记录', () => {
    const rec = buildVerificationRecord(
      {
        passed: true,
        summary: '没有未通过项，验证通过。',
        findings: [],
        commands: [{ command: 'npm test', exitCode: 0, evidence: 'ok' }],
      },
      { round: 2, fingerprint: 'fp-1' }
    );
    const content = formatVerificationContent(rec);
    const parsed = parseVerificationRecord(content);
    expect(parsed).toMatchObject({ round: 2, passed: true, summary: '没有未通过项，验证通过。', fingerprint: 'fp-1' });
    expect(parsed?.commands).toHaveLength(1);
    expect(reviewPassed({ title: '验收通过 · 第 2 轮', content })).toBe(true);
    expect(reviewPassed({ title: '验收未通过 · 第 2 轮', content: '' })).toBe(false);
  });

  test('review 模式策略：写文件与写入类命令被拒绝，验证命令允许', () => {
    const w = assessToolCall('write', { file_path: 'a.ts', content: 'x' }, 'review', DEFAULT_AUTONOMY_POLICY);
    expect(w.effect).toBe('deny');
    const cmd = assessToolCall('bash', { command: 'echo hi > out.txt' }, 'review', DEFAULT_AUTONOMY_POLICY);
    expect(cmd.effect).toBe('deny');
    expect(cmd.hardDeny).toContain('验证阶段只读');
    const test = assessToolCall('bash', { command: 'npm test' }, 'review', DEFAULT_AUTONOMY_POLICY);
    expect(test.hardDeny).toBeUndefined();
    expect(test.effect).not.toBe('deny');
  });
});

describe('submit_verification 验证门禁与自动返工', () => {
  test('未验证时 submit_verification 拉起只读验证并留下 review 产物 / review run / review_submitted 事件；随后 complete_task 收口', async () => {
    const { store, cwd } = setup('gate-pass');
    const taskId = 'task-gate-pass';
    createTask(store, taskId, cwd);
    const runner = new FakeRunner(store, () => PASS_ARGS);
    const orch = new WorkflowOrchestrator(store, runner);
    const h = runner.workflowHooks!;
    const res = await h.submitVerification!(hookCtx(taskId), {});
    expect(res.success).toBe(true);
    expect(res.result).toContain('complete_task');
    expect(runner.reviewCalls).toHaveLength(1);
    const reviews = reviewsOf(store, taskId);
    expect(reviews).toHaveLength(1);
    expect(reviews[0].title).toContain('验收通过');
    expect(reviews[0].title).toContain('第 1 轮');
    expect(recordOf(reviews[0]).passed).toBe(true);
    // submit_verification 本身不收口：任务仍在执行中，完成通知尚未发出
    expect(orch.getWorkflow(taskId).plan?.status).not.toBe('completed');
    expect(store.listReports(taskId)).toHaveLength(0);
    const runs = store.listTaskRuns(taskId).filter((r) => r.kind === 'review');
    expect(runs).toHaveLength(1);
    expect(runs[0].status).toBe('completed');
    const ev = store.listTaskEvents(taskId).find((e) => e.type === 'review_submitted');
    expect(ev).toBeTruthy();
    expect(ev!.payload.passed).toBe(true);
    const done = await h.completeTask!(hookCtx(taskId), { summary: '功能已完成' });
    expect(done.success).toBe(true);
    const wf = orch.getWorkflow(taskId);
    expect(wf.plan?.status).toBe('completed');
    expect(wf.phase).toBe('awaiting_acceptance');
  });

  test('complete_task 在当前改动没有通过的验证记录时快速失败：绝不创建验证会话、不跑验证', async () => {
    const { store, cwd } = setup('complete-fastfail');
    const taskId = 'task-complete-fastfail';
    createTask(store, taskId, cwd);
    const runner = new FakeRunner(store, () => PASS_ARGS);
    const orch = new WorkflowOrchestrator(store, runner);
    const h = runner.workflowHooks!;
    const res = await h.completeTask!(hookCtx(taskId), { summary: '未经验证就想完成' });
    expect(res.success).toBe(false);
    expect(res.error).toContain('请先调用 submit_verification');
    expect(runner.reviewCalls).toHaveLength(0);
    expect(reviewsOf(store, taskId)).toHaveLength(0);
    expect(store.listReports(taskId)).toHaveLength(0);
    expect(orch.getWorkflow(taskId).plan?.status).not.toBe('completed');

    // 验证通过后改动了工作区：验证记录与当前改动指纹不一致，complete_task 仍快速失败且不重跑验证
    const v = await h.submitVerification!(hookCtx(taskId), {});
    expect(v.success).toBe(true);
    expect(runner.reviewCalls).toHaveLength(1);
    writeFile(cwd, 'src/after-verify.ts', 'export const late = 1;\n');
    const stale = await h.completeTask!(hookCtx(taskId), { summary: '验证后又改了代码' });
    expect(stale.success).toBe(false);
    expect(stale.error).toContain('请先调用 submit_verification');
    expect(runner.reviewCalls).toHaveLength(1);
    expect(orch.getWorkflow(taskId).plan?.status).not.toBe('completed');
    expect(store.listReports(taskId)).toHaveLength(0);
  });

  test('验证未通过回传 findings 并阻止完成；修复改动后复验通过且上轮 findings 被逐条复评', async () => {
    const { store, cwd } = setup('gate-fail');
    const taskId = 'task-gate-fail';
    createTask(store, taskId, cwd);
    let round = 0;
    const runner = new FakeRunner(store, () => {
      round += 1;
      if (round === 1) return failArgs();
      return {
        passed: true,
        summary: '已修复上轮问题，复验通过。',
        findings: [
          { id: 'F1', severity: 'important', file: 'src/a.ts', line: 12, title: '缺少边界检查', evidence: '已补齐 x===0 分支', disposition: 'fixed' },
        ],
        commands: [{ command: 'npm test', exitCode: 0, evidence: 'ok' }],
      };
    });
    const orch = new WorkflowOrchestrator(store, runner);
    const h = runner.workflowHooks!;
    const r1 = await h.submitVerification!(hookCtx(taskId), {});
    expect(r1.success).toBe(false);
    expect(r1.error).toContain('验证未通过（第 1 轮）');
    expect(r1.error).toContain('src/a.ts:12');
    expect(r1.error).toContain('缺少边界检查');
    expect(orch.getWorkflow(taskId).plan?.status).toBe('executing');
    expect(store.getTaskPlan(taskId)?.autoReworkCount).toBe(1);
    // 没有通过记录时 complete_task 直接失败，不跑验证，提示先 submit_verification
    const early = await h.completeTask!(hookCtx(taskId), { summary: '第一版' });
    expect(early.success).toBe(false);
    expect(early.error).toContain('submit_verification');
    expect(runner.reviewCalls).toHaveLength(1);
    // 同一改动再次 submit_verification 不重复跑验证，直接回传同一轮 findings
    const rAgain = await h.submitVerification!(hookCtx(taskId), {});
    expect(rAgain.success).toBe(false);
    expect(rAgain.error).toContain('缺少边界检查');
    expect(runner.reviewCalls).toHaveLength(1);
    // 修复改动后复验：上轮 findings 出现在 prompt 中
    writeFile(cwd, 'src/a.ts', 'export function check(x: number) {\n  return x >= 0;\n}\n');
    const r2 = await h.submitVerification!(hookCtx(taskId), {});
    expect(r2.success).toBe(true);
    expect(runner.reviewCalls).toHaveLength(2);
    const done = await h.completeTask!(hookCtx(taskId), { summary: '已修复并复验' });
    expect(done.success).toBe(true);
    expect(runner.reviewCalls[1].prompt).toContain('[F1]');
    expect(runner.reviewCalls[1].prompt).toContain('disposition');
    const reviews = reviewsOf(store, taskId);
    expect(reviews).toHaveLength(2);
    expect(reviews[1].title).toContain('验收通过');
    const rec = recordOf(reviews[1]);
    expect(rec.round).toBe(2);
    expect(rec.findings[0]).toMatchObject({ id: 'F1', disposition: 'fixed' });
    expect(rec.previousRound).toBe(1);
    expect(store.getTaskPlan(taskId)?.autoReworkCount).toBe(0);
    expect(orch.getWorkflow(taskId).phase).toBe('awaiting_acceptance');
  });

  test('声称通过但存在未解决 important finding 仍判未通过；未提交验证结论也判未通过', async () => {
    const { store, cwd } = setup('gate-forced-fail');
    const taskId = 'task-gate-forced';
    createTask(store, taskId, cwd);
    const runner = new FakeRunner(store, () => ({
      passed: true,
      summary: '我认为通过',
      findings: [{ severity: 'important', file: 'src/x.ts', line: 1, title: '真实缺陷', evidence: 'const x = 1' }],
    }));
    new WorkflowOrchestrator(store, runner);
    const r = await runner.workflowHooks!.submitVerification!(hookCtx(taskId), {});
    expect(r.success).toBe(false);
    expect(recordOf(reviewsOf(store, taskId)[0]).passed).toBe(false);
    expect(reviewsOf(store, taskId)[0].title).toContain('验收未通过');

    // 未提交结构化验证结论：门禁不可绕过（submit_verification 返回 false、不能完成），
    // 但不再落「验收未通过」无效 review 产物、不计入 autoReworkCount，返回系统侧可恢复提示。
    const { store: store2, cwd: cwd2 } = setup('gate-no-record');
    const taskId2 = 'task-gate-norecord';
    createTask(store2, taskId2, cwd2);
    const runner2 = new FakeRunner(store2, () => null);
    const orch2 = new WorkflowOrchestrator(store2, runner2);
    const r2 = await runner2.workflowHooks!.submitVerification!(hookCtx(taskId2), {});
    expect(r2.success).toBe(false);
    expect(orch2.getWorkflow(taskId2).phase).not.toBe('awaiting_acceptance');
    // 模型正常结束但没调用 record_verification：同一 reviewer 会话内被提醒一次
    expect(runner2.reviewCalls).toHaveLength(2);
    expect(runner2.reviewCalls[1].sessionId).toBe(runner2.reviewCalls[0].sessionId);
    expect(runner2.reviewCalls[1].prompt).toContain('record_verification');
    expect(reviewsOf(store2, taskId2)).toHaveLength(0);
    expect(store2.getTaskPlan(taskId2)?.autoReworkCount ?? 0).toBe(0);
    expect(r2.error).toContain('系统侧');
    expect(r2.error).toContain('重新调用 submit_verification');
    expect(r2.error).not.toContain('请逐条修复以上问题');
  });

  test('验证子代理始终不提交结构化结论：不产生产物、不计返工、不暂停，可反复重新发起新验证回合', async () => {
    const { store, cwd } = setup('gate-norecord-repeat');
    const taskId = 'task-gate-norecord-repeat';
    createTask(store, taskId, cwd);
    const runner = new FakeRunner(store, () => null);
    const orch = new WorkflowOrchestrator(store, runner);
    const h = runner.workflowHooks!;
    const r1 = await h.submitVerification!(hookCtx(taskId), {});
    expect(r1.success).toBe(false);
    expect(r1.error).toContain('系统侧');
    expect(r1.error).toContain('未提交 record_verification');
    expect(r1.error).not.toContain('请逐条修复以上问题');
    expect(runner.reviewCalls).toHaveLength(2);
    expect(reviewsOf(store, taskId)).toHaveLength(0);
    expect(store.getTaskPlan(taskId)?.autoReworkCount ?? 0).toBe(0);

    // 再多次 submit_verification 都会重新拉起新的验证回合并再次被提醒，而不会因系统侧失败累计轮次或被暂停
    for (let i = 2; i <= 4; i += 1) {
      const r = await h.submitVerification!(hookCtx(taskId), {});
      expect(r.success).toBe(false);
      expect(r.error).toContain('重新调用 submit_verification');
      expect(r.error).not.toContain('验证已连续');
    }
    expect(runner.reviewCalls).toHaveLength(8);
    // 每轮一个独立 reviewer 会话，同一轮内 nudge 复用同一会话
    const sessionIds = Array.from(new Set(runner.reviewCalls.map((c) => c.sessionId)));
    expect(sessionIds).toHaveLength(4);
    for (const sid of sessionIds) {
      expect(runner.reviewCalls.filter((c) => c.sessionId === sid)).toHaveLength(2);
    }
    expect(reviewsOf(store, taskId)).toHaveLength(0);
    const plan = store.getTaskPlan(taskId);
    expect(plan?.status).not.toBe('paused');
    expect(plan?.pauseKind ?? null).toBeNull();
    expect(plan?.autoReworkCount ?? 0).toBe(0);
    expect(store.listTaskEvents(taskId).some((e) => e.type === 'paused')).toBe(false);
    const runs = store.listTaskRuns(taskId).filter((x) => x.kind === 'review');
    expect(runs).toHaveLength(4);
    expect(runs.every((x) => x.status === 'failed')).toBe(true);
    expect(String(runs[0].summary ?? '')).toContain('未调用 record_verification');
    expect(orch.getWorkflow(taskId).phase).not.toBe('awaiting_acceptance');
  });

  test('验证子代理首次未提交结论、同一会话提醒后提交通过：任务进入待验收且返工计数为 0', async () => {
    const { store, cwd } = setup('gate-nudge-pass');
    const taskId = 'task-gate-nudge-pass';
    createTask(store, taskId, cwd);
    const runner = new FakeRunner(store, (call) => (call.index === 0 ? null : PASS_ARGS));
    const orch = new WorkflowOrchestrator(store, runner);
    const h = runner.workflowHooks!;
    const r = await h.submitVerification!(hookCtx(taskId), {});
    expect(r.success).toBe(true);
    expect(runner.reviewCalls).toHaveLength(2);
    expect(runner.reviewCalls[1].sessionId).toBe(runner.reviewCalls[0].sessionId);
    expect(runner.reviewCalls[1].prompt).toContain('record_verification');
    expect(runner.reviewCalls[1].prompt).toContain('系统提醒');
    // 验证工单与提醒都以系统记录交付（隐藏子会话不冒充用户发言，原文仍在 reviewer 会话历史里）
    expect(runner.reviewCalls[0].asSystemRecord).toBe(true);
    expect(runner.reviewCalls[1].asSystemRecord).toBe(true);
    const revs = reviewsOf(store, taskId);
    expect(revs).toHaveLength(1);
    expect(recordOf(revs[0]).passed).toBe(true);
    expect(recordOf(revs[0]).round).toBe(1);
    expect(store.getTaskPlan(taskId)?.autoReworkCount ?? 0).toBe(0);
    const done = await h.completeTask!(hookCtx(taskId), { summary: '功能已完成' });
    expect(done.success).toBe(true);
    expect(orch.getWorkflow(taskId).plan?.status).toBe('completed');
    expect(orch.getWorkflow(taskId).phase).toBe('awaiting_acceptance');
    const runs = store.listTaskRuns(taskId).filter((x) => x.kind === 'review');
    expect(runs).toHaveLength(1);
    expect(runs[0].status).toBe('completed');
  });

  test('历史遗留无效记录（未提交结论、指纹与当前改动一致）不短路，重新拉起验证并在通过后成功', async () => {
    const legacySummary = '验证子代理未调用 record_verification 提交结构化验证结论';

    // 场景 1：只是存在一条历史无效记录（autoReworkCount 尚未被污染）
    const { store, cwd } = setup('gate-legacy-invalid');
    const taskId = 'task-gate-legacy-invalid';
    createTask(store, taskId, cwd);
    const runner = new FakeRunner(store, () => PASS_ARGS);
    const orch = new WorkflowOrchestrator(store, runner);
    const fingerprint = await (orch as unknown as {
      computeWorkspaceFingerprint(cwd: string): Promise<string>;
    }).computeWorkspaceFingerprint(cwd);
    const legacy = buildVerificationRecord(
      { passed: false, summary: legacySummary, findings: [], commands: [] },
      { round: 1, reviewedAt: Date.now(), fingerprint }
    );
    expect(isIncompleteVerificationRecord(legacy)).toBe(true);
    expect(isIncompleteVerificationRecord(buildVerificationRecord({ passed: true, summary: legacySummary, findings: [] }, { round: 1 }))).toBe(false);
    store.insertTaskArtifact({
      id: 'rev-legacy-invalid',
      taskId,
      stepId: null,
      stageId: null,
      type: 'review',
      title: '验收未通过 · 第 1 轮',
      content: formatVerificationContent(legacy),
      createdAt: Date.now(),
    });
    const r = await runner.workflowHooks!.submitVerification!(hookCtx(taskId), {});
    expect(r.success).toBe(true);
    expect(runner.reviewCalls).toHaveLength(1);
    const revs = reviewsOf(store, taskId);
    expect(revs).toHaveLength(2);
    expect(recordOf(revs[1]).passed).toBe(true);
    expect(recordOf(revs[1]).round).toBe(2);
    const done = await runner.workflowHooks!.completeTask!(hookCtx(taskId), { summary: '重新提交验收' });
    expect(done.success).toBe(true);
    expect(orch.getWorkflow(taskId).phase).toBe('awaiting_acceptance');

    // 场景 2：历史无效记录已把 autoReworkCount 污染到上限并暂停在 review_failed（老任务卡死态）→ 自愈
    const { store: store2, cwd: cwd2 } = setup('gate-legacy-stuck');
    const taskId2 = 'task-gate-legacy-stuck';
    createTask(store2, taskId2, cwd2);
    const runner2 = new FakeRunner(store2, () => PASS_ARGS);
    const orch2 = new WorkflowOrchestrator(store2, runner2);
    const fingerprint2 = await (orch2 as unknown as {
      computeWorkspaceFingerprint(cwd: string): Promise<string>;
    }).computeWorkspaceFingerprint(cwd2);
    const legacy2 = buildVerificationRecord(
      { passed: false, summary: legacySummary, findings: [], commands: [] },
      { round: 1, reviewedAt: Date.now(), fingerprint: fingerprint2 }
    );
    store2.insertTaskArtifact({
      id: 'rev-legacy-stuck',
      taskId: taskId2,
      stepId: null,
      stageId: null,
      type: 'review',
      title: '验收未通过 · 第 1 轮',
      content: formatVerificationContent(legacy2),
      createdAt: Date.now(),
    });
    const basePlan = (orch2 as unknown as { ensurePlan(taskId: string): any }).ensurePlan(taskId2);
    store2.upsertTaskPlan({
      ...basePlan,
      status: 'paused',
      pauseKind: 'review_failed',
      pauseReason: '只读验证连续 3 轮未通过，已暂停等待你决策',
      error: '验证未通过',
      autoReworkCount: 3,
    });
    const r2 = await runner2.workflowHooks!.submitVerification!(hookCtx(taskId2), {});
    expect(r2.success).toBe(true);
    expect(runner2.reviewCalls).toHaveLength(1);
    const done2 = await runner2.workflowHooks!.completeTask!(hookCtx(taskId2), { summary: '重新提交验收' });
    expect(done2.success).toBe(true);
    const plan2 = store2.getTaskPlan(taskId2);
    expect(plan2?.pauseKind ?? null).toBeNull();
    expect(plan2?.status).toBe('completed');
    const revs2 = reviewsOf(store2, taskId2);
    expect(revs2).toHaveLength(2);
    expect(recordOf(revs2[1]).passed).toBe(true);
    expect(orch2.getWorkflow(taskId2).phase).toBe('awaiting_acceptance');
  });

  test('连续 3 轮验证未通过后暂停交用户决策，不再自动跑第 4 轮', async () => {
    const { store, cwd } = setup('gate-cap');
    const taskId = 'task-gate-cap';
    createTask(store, taskId, cwd);
    const runner = new FakeRunner(store, () =>
      failArgs({
        findings: [{ severity: 'important', file: 'src/a.ts', line: 1, title: '未修复的问题', evidence: 'const a = 1' }],
      })
    );
    new WorkflowOrchestrator(store, runner);
    const h = runner.workflowHooks!;
    for (let i = 1; i <= 3; i += 1) {
      writeFile(cwd, `src/change-${i}.ts`, `export const v = ${i};\n`);
      const res = await h.submitVerification!(hookCtx(taskId), {});
      expect(res.success).toBe(false);
    }
    expect(runner.reviewCalls).toHaveLength(3);
    const plan = store.getTaskPlan(taskId);
    expect(plan?.status).toBe('paused');
    expect(plan?.pauseKind).toBe('review_failed');
    expect(plan?.autoReworkCount).toBe(3);
    writeFile(cwd, 'src/change-4.ts', 'export const v = 4;\n');
    const r4 = await h.submitVerification!(hookCtx(taskId), {});
    expect(r4.success).toBe(false);
    // 新门禁文案：不再让模型 ask_user 询问，而是指向任务页三选一（系统门禁）
    expect(r4.error).not.toContain('调用 ask_user 询问');
    expect(r4.error).toContain('不要调用 ask_user');
    expect(r4.error).toContain('任务页');
    expect(r4.error).toContain('继续修复/打回重做/验收当前交付');
    expect(r4.error).toContain('用户口头确认不会解除');
    expect(runner.reviewCalls).toHaveLength(3);
    // complete_task 同样保留 3 轮门禁判断：决策态下不允许收口
    const c4 = await h.completeTask!(hookCtx(taskId), { summary: '第 4 次提交' });
    expect(c4.success).toBe(false);
    expect(c4.error).toContain('继续修复/打回重做/验收当前交付');
  });

  test('验收单聚合结构化验证记录：reviews 含 round/findings/commands，Markdown/HTML 展示验证结论', async () => {
    const { store, cwd } = setup('report-structured');
    const taskId = 'task-report-structured';
    createTask(store, taskId, cwd);
    const runner = new FakeRunner(store, (call) => {
      if (call.index === 0) return failArgs();
      return {
        passed: true,
        summary: '已修复边界检查并通过测试。',
        findings: [
          { id: 'F1', severity: 'important', file: 'src/a.ts', line: 12, title: '缺少边界检查', evidence: '已补充 x===0 分支', disposition: 'fixed' },
        ],
        commands: [{ command: 'npm test', exitCode: 0, evidence: 'all passed' }],
      };
    });
    const orch = new WorkflowOrchestrator(store, runner);
    const h = runner.workflowHooks!;
    const r1 = await h.submitVerification!(hookCtx(taskId), {});
    expect(r1.success).toBe(false);
    writeFile(cwd, 'src/a.ts', 'export const ok = true;\n');
    const r2 = await h.submitVerification!(hookCtx(taskId), {});
    expect(r2.success).toBe(true);
    const done = await h.completeTask!(hookCtx(taskId), { summary: '修复后' });
    expect(done.success).toBe(true);
    const report = await buildAcceptanceReport(store, orch, taskId);
    expect(report.reviews).toHaveLength(2);
    expect(report.reviews[0]).toMatchObject({ passed: false, round: 1 });
    expect(report.reviews[0].findings?.[0]).toMatchObject({
      severity: 'important',
      file: 'src/a.ts',
      line: 12,
      disposition: 'open',
    });
    expect(report.reviews[0].commands?.[0]).toMatchObject({ command: 'npm test', exitCode: 1 });
    expect(report.reviews[1]).toMatchObject({ passed: true, round: 2 });
    expect(report.reviews[1].findings?.[0]).toMatchObject({ id: 'F1', disposition: 'fixed' });
    expect(report.contentMarkdown).toContain('## 验证结论');
    expect(report.contentMarkdown).toContain('缺少边界检查');
    expect(report.contentMarkdown).toContain('npm test');
    expect(report.contentHtml).toContain('缺少边界检查');
  });

  test('完成通知只在验证通过并进入待验收时由系统自动插入收件箱；未通过/暂停/重复调用不产生重复汇报', async () => {
    const { store, cwd } = setup('completion-report-timing');
    const taskId = 'task-completion-report';
    createTask(store, taskId, cwd);
    let round = 0;
    const runner = new FakeRunner(store, () => {
      round += 1;
      if (round === 1) return failArgs();
      return {
        ...PASS_ARGS,
        summary: '第 2 轮复验通过。',
        findings: [
          { id: 'F1', severity: 'important', file: 'src/a.ts', line: 12, title: '缺少边界检查', evidence: '已补齐 x===0 分支', disposition: 'fixed' },
        ],
      };
    });
    const orch = new WorkflowOrchestrator(store, runner);
    const h = runner.workflowHooks!;

    // 第 1 轮验证未通过：返回 findings、任务仍在执行中，绝不能提前发完成通知
    const r1 = await h.submitVerification!(hookCtx(taskId), {});
    expect(r1.success).toBe(false);
    expect(store.listReports(taskId)).toHaveLength(0);
    expect(orch.getWorkflow(taskId).phase).not.toBe('awaiting_acceptance');

    // 同一改动再次提交（未修改）：直接回传同一轮 findings，仍不产生完成通知
    const rAgain = await h.submitVerification!(hookCtx(taskId), {});
    expect(rAgain.success).toBe(false);
    expect(store.listReports(taskId)).toHaveLength(0);

    // 修复改动后第 2 轮验证通过：submit_verification 只留验证记录，不收口、不发通知
    writeFile(cwd, 'src/a.ts', 'export function check(x: number) {\n  return x >= 0;\n}\n');
    const v2 = await h.submitVerification!(hookCtx(taskId), {});
    expect(v2.success).toBe(true);
    expect(store.listReports(taskId)).toHaveLength(0);
    expect(orch.getWorkflow(taskId).plan?.status).not.toBe('completed');
    // 随后 complete_task 收口：完成任务的同时由系统插入一条未读完成通知
    const r2 = await h.completeTask!(hookCtx(taskId), { summary: '已完成功能并修复上轮问题' });
    expect(r2.success).toBe(true);
    expect(r2.result).toContain('已标记为完成并进入待用户验收');
    expect(r2.result).toContain('系统已向用户收件箱发送「任务完成，等你验收」汇报');
    const reports = store.listReports(taskId);
    expect(reports).toHaveLength(1);
    const report = reports[0];
    expect(report.id).toMatch(/^rep-[0-9a-f]{8}$/);
    expect(report.title).toBe('任务完成，等你验收');
    expect(report.summary).toContain('已通过只读验证（第 2 轮）');
    expect(report.summary).toContain('已完成功能并修复上轮问题');
    expect(report.body).toContain('已完成功能并修复上轮问题');
    expect(report.body).toContain('验证记录（第 2 轮）与当前改动一致且已通过');
    expect(report.readAt).toBeNull();
    const completedEvent = store.listTaskEvents(taskId).find((e) => e.payload?.kind === 'task_completed');
    expect(completedEvent?.payload?.reportId).toBe(report.id);
    expect(store.listTaskEvents(taskId).some((e) => e.payload?.kind === 'report' && e.payload?.reportId === report.id)).toBe(true);

    // 重复调用 complete_task（计划已是 completed 且未被验收）不重复插入完成通知
    const r3 = await h.completeTask!(hookCtx(taskId), { summary: '重复提交完成' });
    expect(r3.success).toBe(true);
    expect(r3.result).not.toContain('系统已向用户收件箱发送');
    expect(store.listReports(taskId)).toHaveLength(1);
    expect(store.listTaskEvents(taskId).filter((e) => e.payload?.kind === 'report')).toHaveLength(1);

    // 连续验证失败直至暂停：全程不产生完成通知
    const { store: store2, cwd: cwd2 } = setup('completion-report-paused');
    const taskId2 = 'task-completion-paused';
    createTask(store2, taskId2, cwd2);
    const runner2 = new FakeRunner(store2, () =>
      failArgs({
        findings: [{ severity: 'important', file: 'src/a.ts', line: 1, title: '未修复的问题', evidence: 'const a = 1' }],
      })
    );
    new WorkflowOrchestrator(store2, runner2);
    const h2 = runner2.workflowHooks!;
    for (let i = 1; i <= 3; i += 1) {
      writeFile(cwd2, `src/change-${i}.ts`, `export const v = ${i};\n`);
      const res = await h2.submitVerification!(hookCtx(taskId2), {});
      expect(res.success).toBe(false);
    }
    expect(store2.getTaskPlan(taskId2)?.status).toBe('paused');
    expect(store2.listReports(taskId2)).toHaveLength(0);
    writeFile(cwd2, 'src/change-4.ts', 'export const v = 4;\n');
    const r4 = await h2.submitVerification!(hookCtx(taskId2), {});
    expect(r4.success).toBe(false);
    expect(store2.listReports(taskId2)).toHaveLength(0);
  });

  test('复用已有通过验证记录（不新跑验证轮）时仍自动插入完成通知：round 取该记录且 createdAt 不早于 reviewedAt', async () => {
    const { store, cwd } = setup('completion-report-reuse');
    const taskId = 'task-completion-reuse';
    createTask(store, taskId, cwd);
    const runner = new FakeRunner(store, () => PASS_ARGS);
    const orch = new WorkflowOrchestrator(store, runner);
    const h = runner.workflowHooks!;

    // 第 1 次完成：提交只读验证通过第 1 轮，complete_task 收口并自动插入完成通知
    const v1 = await h.submitVerification!(hookCtx(taskId), {});
    expect(v1.success).toBe(true);
    const first = await h.completeTask!(hookCtx(taskId), { summary: '第一次完成并等待验收' });
    expect(first.success).toBe(true);
    expect(runner.reviewCalls).toHaveLength(1);
    const rec1 = recordOf(reviewsOf(store, taskId)[0]);
    expect(rec1.round).toBe(1);
    const reviewedAt = rec1.reviewedAt;
    expect(typeof reviewedAt).toBe('number');
    const firstReports = store.listReports(taskId);
    expect(firstReports).toHaveLength(1);
    const firstReport = firstReports[0];
    expect(firstReport.title).toBe(COMPLETION_REPORT_TITLE);
    expect(firstReport.createdAt).toBeGreaterThanOrEqual(reviewedAt!);
    const firstCompleted = store.listTaskEvents(taskId).find((e) => e.payload?.kind === 'task_completed');
    expect(firstCompleted?.payload?.reportId).toBe(firstReport.id);

    // 用户打回：计划回到执行中，上一条完成通知被标记已读（收件箱消项）
    orch.rework(taskId, '请再确认一遍后重新提交验收');
    expect(store.getTaskPlan(taskId)?.status).not.toBe('completed');
    expect(store.getTaskPlan(taskId)?.acceptedAt).toBeNull();
    expect(store.listReports(taskId)[0].readAt).not.toBeNull();

    // 工作区改动未变：submit_verification 复用已有通过记录（无需重跑），complete_task 仍为新一次「待验收」发完成通知
    const beforeSecond = Date.now();
    const v2 = await h.submitVerification!(hookCtx(taskId), {});
    expect(v2.success).toBe(true);
    expect(v2.result).toContain('无需重跑只读验证');
    expect(v2.result).toContain('验证记录（第 1 轮）与当前改动一致且已通过');
    const second = await h.completeTask!(hookCtx(taskId), { summary: '复核后再次提交完成' });
    expect(second.success).toBe(true);
    expect(runner.reviewCalls).toHaveLength(1);
    expect(second.result).toContain('验证记录（第 1 轮）与当前改动一致且已通过');
    expect(second.result).toContain(`系统已向用户收件箱发送「${COMPLETION_REPORT_TITLE}」汇报`);
    const allReports = store.listReports(taskId);
    expect(allReports).toHaveLength(2);
    const fresh = allReports.find((r) => r.readAt == null);
    expect(fresh).toBeTruthy();
    expect(fresh!.id).not.toBe(firstReport.id);
    expect(fresh!.title).toBe(COMPLETION_REPORT_TITLE);
    expect(fresh!.summary).toContain('已通过只读验证（第 1 轮）');
    expect(fresh!.summary).toContain('复核后再次提交完成');
    expect(fresh!.body).toContain('复核后再次提交完成');
    expect(fresh!.body).toContain('验证记录（第 1 轮）与当前改动一致且已通过');
    expect(fresh!.createdAt).toBeGreaterThanOrEqual(reviewedAt!);
    expect(fresh!.createdAt).toBeGreaterThanOrEqual(beforeSecond);
    const completedEvents = store.listTaskEvents(taskId).filter((e) => e.payload?.kind === 'task_completed');
    expect(completedEvents).toHaveLength(2);
    expect(completedEvents[1].payload?.reportId).toBe(fresh!.id);
  });
});

describe('验收标准清单：总控自查与只读验证共用编号', () => {
  const CRITERIA_DESC = '实现验收标准解析\n\n验收标准：\n1. 导出解析函数\n2. 补齐单元测试';

  test('带验收标准时验证工单注入固定编号清单与阻断口径；无验收标准时给出回退提示', async () => {
    const { store, cwd } = setup('criteria-prompt');
    const taskId = 'task-criteria-prompt';
    createTask(store, taskId, cwd);
    store.updateTask(taskId, { description: CRITERIA_DESC });
    const runner = new FakeRunner(store, () => PASS_ARGS);
    new WorkflowOrchestrator(store, runner);
    const verify = await runner.workflowHooks!.submitVerification!(hookCtx(taskId), {});
    expect(verify.success).toBe(true);
    const res = await runner.workflowHooks!.completeTask!(hookCtx(taskId), { summary: '完成' });
    expect(res.success).toBe(true);
    expect(runner.reviewCalls).toHaveLength(1);
    const prompt = runner.reviewCalls[0].prompt;
    expect(prompt).toContain('验收标准清单');
    expect(prompt).toContain('[C1] 导出解析函数');
    expect(prompt).toContain('[C2] 补齐单元测试');
    expect(prompt).toContain('不得以「基本满足」「部分完成」放过');
    expect(prompt).toContain('也不得用 nit 降级');
    expect(prompt).toContain('严重度口径');

    // 任务描述未显式列出验收标准：工单给出回退提示
    const { store: store2, cwd: cwd2 } = setup('criteria-prompt-none');
    const taskId2 = 'task-criteria-prompt-none';
    createTask(store2, taskId2, cwd2);
    const runner2 = new FakeRunner(store2, () => PASS_ARGS);
    new WorkflowOrchestrator(store2, runner2);
    const verify2 = await runner2.workflowHooks!.submitVerification!(hookCtx(taskId2), {});
    expect(verify2.success).toBe(true);
    const res2 = await runner2.workflowHooks!.completeTask!(hookCtx(taskId2), { summary: '完成' });
    expect(res2.success).toBe(true);
    expect(runner2.reviewCalls).toHaveLength(1);
    expect(runner2.reviewCalls[0].prompt).toContain('未显式列出编号验收标准');
  });

  test('验证未通过回传给总控：附带验收标准清单并保留原有 findings 文案', async () => {
    const { store, cwd } = setup('criteria-fail');
    const taskId = 'task-criteria-fail';
    createTask(store, taskId, cwd);
    store.updateTask(taskId, { description: CRITERIA_DESC });
    const runner = new FakeRunner(store, () => failArgs());
    new WorkflowOrchestrator(store, runner);
    const r = await runner.workflowHooks!.submitVerification!(hookCtx(taskId), {});
    expect(r.success).toBe(false);
    expect(r.error).toContain('验收标准清单（逐条对照修复');
    expect(r.error).toContain('[C1] 导出解析函数');
    expect(r.error).toContain('[C2] 补齐单元测试');
    expect(r.error).toContain('未解决的重要问题');
    expect(r.error).toContain('请逐条修复以上问题');
  });
});
