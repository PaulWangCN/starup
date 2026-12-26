/**
 * 任务级可观测性 v1（Trace / 失败归因 / 可靠性总览）测试。
 *
 * 全部使用临时数据目录与内存构造的持久事实，不调用真实模型、不读取真实用户数据目录。
 * 时间统一用 NOW 作为虚拟基线（未来时间，避免与真实 Date.now() 驱动的后台清理任务交叉）。
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { startWebServer, type RunningWebServer } from '../server';
import { WebStore } from '../store';
import {
  MAX_TRACE_FAILURES,
  MAX_TRACE_SPANS,
  TRACE_FAILURE_LABELS,
  buildReliabilityOverview,
  buildTaskTrace,
  classifyFailureText,
} from '../trace';
import {
  NotFoundError,
  type ApprovalRequest,
  type DeliveryReceipt,
  type SessionRow,
  TaskEvent,
  TaskEventType,
  type TaskPlan,
  type TaskRun,
  type TaskTrace,
  type TraceFailureKind,
  type TraceSpan,
} from '../types';

jest.setTimeout(60000);

const NOW = 1_800_000_000_000;

let tmpBase = '';
let stores: WebStore[] = [];
let servers: RunningWebServer[] = [];
let seq = 0;

beforeAll(() => {
  tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'starup-trace-'));
});

afterEach(async () => {
  for (const s of stores) {
    try {
      s.close();
    } catch {
      /* already closed */
    }
  }
  stores = [];
  for (const srv of servers) {
    try {
      await srv.close();
    } catch {
      /* already closed */
    }
  }
  servers = [];
});

afterAll(() => {
  try {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  } catch {
    /* Windows 文件句柄延迟释放时忽略清理失败（临时目录） */
  }
});

function freshStore(label = 'data'): WebStore {
  seq += 1;
  const store = new WebStore(path.join(tmpBase, `${label}-${seq}`));
  stores.push(store);
  return store;
}

// ─────────────────────────── 工厂函数（只通过 WebStore 公开方法造数据） ───────────────────────────

function mkSession(id: string, over: Partial<SessionRow> = {}): SessionRow {
  return {
    id,
    kind: 'task',
    title: `任务 ${id}`,
    description: '',
    workspaceId: 'ws-1',
    workspacePath: 'D:\\tmp\\ws',
    agentId: 'agent-1',
    agentName: 'Tester',
    agentIcon: '',
    agentColor: '#888888',
    cwd: 'D:\\tmp\\ws',
    isolation: false,
    gitMode: 'direct',
    branch: null,
    baseBranch: null,
    worktreeId: null,
    modelConfigId: null,
    modelId: null,
    taskStatus: 'executing',
    taskOrder: 0,
    statusChangedAt: NOW,
    boardId: 'board-1',
    autoFlow: false,
    parentTaskId: null,
    planStepId: null,
    budgetMaxCostUsd: 0,
    budgetMaxTokens: 0,
    budgetMaxWallMinutes: 0,
    archivedAt: null,
    createdAt: NOW,
    updatedAt: NOW,
    lastMessageAt: NOW,
    ...over,
  };
}

function seedTask(store: WebStore, id: string, over: Partial<SessionRow> = {}): SessionRow {
  const row = mkSession(id, over);
  store.insertSession(row);
  return row;
}

function mkPlan(taskId: string, over: Partial<TaskPlan> = {}): TaskPlan {
  return {
    taskId,
    summary: '完成需求并验证',
    status: 'executing',
    pauseReason: null,
    pauseKind: null,
    error: null,
    runCount: 1,
    version: 1,
    approvedAt: NOW,
    acceptedAt: null,
    reworkCount: 0,
    createdAt: NOW,
    updatedAt: NOW,
    ...over,
  };
}

function mkRun(taskId: string, id: string, over: Partial<TaskRun> = {}): TaskRun {
  return {
    id,
    taskId,
    stepId: null,
    stageId: 'stage-1',
    agentId: 'agent-1',
    kind: 'step',
    status: 'completed',
    sessionId: `sess-${id}`,
    error: null,
    summary: null,
    startedAt: NOW,
    finishedAt: NOW + 100,
    ...over,
  };
}

let eventSeq = 0;
function seedEvent(
  store: WebStore,
  taskId: string,
  over: Partial<Omit<TaskEvent, 'type'>> & { type: TaskEventType },
): TaskEvent {
  eventSeq += 1;
  return store.insertTaskEvent({
    id: `evt-${eventSeq}`,
    taskId,
    phase: 'execute',
    actorKind: 'agent',
    actorName: 'Tester',
    title: '',
    detail: '',
    status: 'info',
    parentId: null,
    runId: null,
    startedAt: NOW,
    endedAt: null,
    artifactId: null,
    payload: {},
    ...over,
    type: over.type,
  });
}

function seedUsage(store: WebStore, taskId: string, id: string, over: Record<string, any> = {}): void {
  store.insertUsage({
    id,
    sessionId: taskId,
    runId: null,
    taskId,
    agentId: 'agent-1',
    configId: 'cfg-1',
    provider: 'deepseek',
    model: 'deepseek-chat',
    protocol: 'openai',
    promptTokens: 100,
    completionTokens: 20,
    totalTokens: 120,
    cachedTokens: 0,
    reasoningTokens: 0,
    costUsd: 0.01,
    source: 'run',
    createdAt: NOW,
    ...over,
  });
}

function seedApproval(
  store: WebStore,
  taskId: string,
  id: string,
  over: Partial<ApprovalRequest> = {},
): ApprovalRequest {
  const approval: ApprovalRequest = {
    id,
    taskId,
    sessionId: taskId,
    runId: null,
    agentName: 'Tester',
    toolName: 'write_file',
    actionKey: 'write:write_file',
    category: 'write',
    title: '写入文件',
    detail: '修改 a.txt',
    target: 'a.txt',
    effect: 'write',
    risk: 'medium',
    status: 'approved',
    decisionNote: '',
    createdAt: NOW,
    decidedAt: NOW,
    ...over,
  };
  store.insertApproval(approval);
  return approval;
}

function seedReceipt(
  store: WebStore,
  taskId: string,
  id: string,
  over: Partial<DeliveryReceipt> = {},
): DeliveryReceipt {
  const receipt: DeliveryReceipt = {
    id,
    taskId,
    sessionId: taskId,
    workspaceId: 'ws-1',
    createdAt: NOW,
    status: 'verified',
    clean: true,
    commit: 'abc123',
    branch: 'main',
    dirty: false,
    dirtyFiles: [],
    changedFiles: ['a.txt'],
    diffStat: '',
    mode: 'worktree',
    noRepo: false,
    checks: [
      {
        label: 'test',
        command: 'npm test',
        exitCode: 0,
        durationMs: 10,
        timedOut: false,
        output: 'ok',
        outputSha256: 'x',
        status: 'passed',
      },
    ],
    summary: '全部检查通过',
    reason: '',
    cwd: 'D:\\tmp\\ws',
    durationMs: 100,
    payloadHash: 'hash',
    ...over,
  };
  store.createDeliveryReceipt(receipt);
  return receipt;
}

function span(trace: TaskTrace, id: string): TraceSpan {
  const found = trace.spans.find((s) => s.id === id);
  if (!found) throw new Error(`span not found: ${id}; have ${trace.spans.map((s) => s.id).join(', ')}`);
  return found;
}

// ─────────────────────────── 1. classifyFailureText ───────────────────────────

describe('classifyFailureText', () => {
  test('识别预算/循环/额度/限流/审批/Hook/回执/测试/验收/中断/模型/工具 12 类失败', () => {
    const cases: Array<[string, TraceFailureKind]> = [
      ['任务预算已触发：Token 预算已用尽', 'budget_exceeded'],
      ['已达到看板的最大运行次数（20），流程暂停', 'budget_exceeded'],
      ['检测到重复工具调用循环，已终止本轮', 'loop_detected'],
      ['重复调用守卫熔断：同一工具连续调用 5 次', 'loop_detected'],
      ['账户额度不足，请充值后重试', 'quota_exhausted'],
      ['You exceeded your current quota, please check your plan and billing details', 'quota_exhausted'],
      ['HTTP 429 Too Many Requests: rate limit exceeded', 'rate_limited'],
      ['HTTP 429：请求过于频繁，已进入冷却', 'rate_limited'],
      ['审批被拒绝：用户拒绝写入 .env', 'approval_denied'],
      ['操作未执行：需要用户批准的操作被拒绝', 'approval_denied'],
      ['Hook "guard-write" 阻止了该操作：禁止修改 .env', 'hook_blocked'],
      ['机器验证未通过（交付回执）：npm test failed', 'receipt_failed'],
      ['测试失败：3 项未通过', 'tests_failed'],
      ['Tests: 2 failed, 1 passed', 'tests_failed'],
      ['验收未通过：缺少 README', 'review_failed'],
      ['验收运行失败：reviewer 未提交验收结论', 'review_failed'],
      ['运行被中断：服务重启', 'interrupted'],
      ['模型调用失败：上游返回 502 Bad Gateway', 'model_error'],
      ['命令执行失败：exit code 1', 'tool_error'],
    ];
    for (const [text, kind] of cases) {
      expect(classifyFailureText(text)).toBe(kind);
    }
    // 中文标签齐全且非空
    for (const kind of Object.keys(TRACE_FAILURE_LABELS) as TraceFailureKind[]) {
      expect(typeof TRACE_FAILURE_LABELS[kind]).toBe('string');
      expect(TRACE_FAILURE_LABELS[kind].length).toBeGreaterThan(0);
    }
    expect(TRACE_FAILURE_LABELS.quota_exhausted).toContain('额度');
  });

  test('优先级：quota 高于 429/限流，budget/loop 最优先，回执高于测试，未知文本返回 null', () => {
    expect(classifyFailureText('HTTP 429 Too Many Requests: insufficient quota')).toBe('quota_exhausted');
    expect(classifyFailureText('账户额度不足（429 rate limit）')).toBe('quota_exhausted');
    expect(classifyFailureText('任务预算已触发：成本预算超限；HTTP 429 rate limit')).toBe('budget_exceeded');
    expect(classifyFailureText('检测到循环调用（429 rate limit）')).toBe('loop_detected');
    expect(classifyFailureText('交付回执未通过：npm test failed')).toBe('receipt_failed');
    expect(classifyFailureText('')).toBeNull();
    expect(classifyFailureText('   ')).toBeNull();
    expect(classifyFailureText('未知错误')).toBeNull();
    expect(classifyFailureText('执行完毕')).toBeNull();
  });
});

// ─────────────────────────── 2. 时间线 / stats / failures ───────────────────────────

test('完整任务 Trace：spans 映射与排序、stats 口径、历史 failures 倒序', () => {
  const store = freshStore('timeline');
  seedTask(store, 't1', { title: '实现登录', taskStatus: 'executing', updatedAt: NOW + 6200 });
  store.upsertTaskPlan(
    mkPlan('t1', {
      status: 'executing',
      summary: '登录改造',
      createdAt: NOW + 1000,
      updatedAt: NOW + 6200,
      approvedAt: NOW + 1050,
    }),
  );
  store.insertTaskRun(mkRun('t1', 'r-plan', { kind: 'plan', agentId: 'planner', status: 'completed', startedAt: NOW + 1100, finishedAt: NOW + 2000 }));
  store.insertTaskRun(mkRun('t1', 'r-step-1', { kind: 'step', agentId: 'coder', status: 'completed', startedAt: NOW + 2100, finishedAt: NOW + 2500 }));
  store.insertTaskRun(mkRun('t1', 'r-step-2', { kind: 'step', agentId: 'coder', status: 'failed', startedAt: NOW + 3000, finishedAt: NOW + 5000, error: '' }));
  store.insertTaskRun(mkRun('t1', 'r-step-3', { kind: 'step', agentId: 'coder', status: 'stopped', startedAt: NOW + 5200, finishedAt: NOW + 5500 }));
  store.insertTaskRun(mkRun('t1', 'r-review', { kind: 'review', agentId: 'reviewer', status: 'running', startedAt: NOW + 6000, finishedAt: null }));

  // 会话事件
  seedEvent(store, 't1', { type: 'user_message', title: '用户消息', status: 'info', startedAt: NOW + 1050, endedAt: NOW + 1060 });
  seedEvent(store, 't1', { type: 'run_started', runId: 'r-plan', title: '开始规划', status: 'running', startedAt: NOW + 1100 });
  seedEvent(store, 't1', { type: 'plan_submitted', runId: 'r-plan', title: '提交计划', status: 'done', startedAt: NOW + 1200, endedAt: NOW + 1300 });
  seedEvent(store, 't1', { type: 'step_started', runId: 'r-step-1', title: '步骤 1 开始', status: 'info', startedAt: NOW + 2100 });
  const readEvent = seedEvent(store, 't1', {
    type: 'tool_call', runId: 'r-step-1', title: 'read_file', detail: '读取 src/a.ts', status: 'done',
    startedAt: NOW + 2200, endedAt: NOW + 2300, payload: { tool: 'read_file' },
  });
  seedEvent(store, 't1', {
    type: 'tool_call', runId: 'r-step-1', title: 'grep_search', detail: '搜索路由', status: 'running',
    startedAt: NOW + 2250, endedAt: null, payload: { tool: 'grep_search' },
  });
  const hugeEvent = seedEvent(store, 't1', {
    type: 'tool_call', runId: 'r-step-1', title: '大输出', detail: 'x'.repeat(1000), status: 'done',
    startedAt: NOW + 2350, endedAt: NOW + 2360, payload: { tool: 'read_file' },
  });
  seedEvent(store, 't1', {
    type: 'tool_call', runId: 'r-step-1', title: 'write_file 失败', detail: '写入失败：权限不足', status: 'failed',
    startedAt: NOW + 2400, endedAt: NOW + 2500, payload: { tool: 'write_file' },
  });
  seedEvent(store, 't1', { type: 'approval_requested', runId: 'r-step-1', title: '审批请求', status: 'waiting', startedAt: NOW + 2300 });
  seedEvent(store, 't1', {
    type: 'approval_decided', runId: 'r-step-1', title: '审批被拒绝', detail: '审批被拒绝：删除文件', status: 'failed',
    startedAt: NOW + 2515, endedAt: NOW + 2516, payload: { decision: 'deny' },
  });
  seedEvent(store, 't1', {
    type: 'command_run', runId: 'r-step-2', title: 'exec_command', detail: 'exit code 1', status: 'failed',
    startedAt: NOW + 2600, endedAt: NOW + 2700, payload: { tool: 'exec_command', command: 'npm test' },
  });
  seedEvent(store, 't1', { type: 'test_result', runId: 'r-step-2', title: 'npm test', detail: 'Tests: 2 failed', status: 'failed', startedAt: NOW + 2800, endedAt: NOW + 2900 });
  seedEvent(store, 't1', {
    type: 'loop_detected', runId: 'r-step-2', title: '检测到重复工具调用循环，已终止本轮', detail: 'write_file 连续调用 5 次', status: 'failed',
    startedAt: NOW + 3000, endedAt: NOW + 3100,
  });
  const hookEvent = seedEvent(store, 't1', {
    type: 'tool_call', runId: 'r-step-2', title: 'write_file', detail: 'Hook "guard" 阻止了该操作：禁止写入', status: 'failed',
    startedAt: NOW + 3200, endedAt: NOW + 3300, payload: { tool: 'write_file', hookBlocked: true, hookEvent: 'pre_tool_use' },
  });
  seedEvent(store, 't1', { type: 'review_submitted', runId: 'r-step-2', title: '验收未通过', detail: '缺少测试', status: 'failed', startedAt: NOW + 3400, endedAt: NOW + 3500 });
  seedEvent(store, 't1', {
    type: 'paused', runId: 'r-step-2', title: '已暂停', detail: '用户暂停', status: 'waiting',
    startedAt: NOW + 3600, payload: { pauseKind: 'manual' },
  });
  seedEvent(store, 't1', { type: 'accepted', title: '已验收', status: 'done', startedAt: NOW + 3700, endedAt: NOW + 3710 });

  // 用量
  seedUsage(store, 't1', 'u1', { runId: 'r-step-1', provider: 'deepseek', model: 'deepseek-chat', promptTokens: 100, completionTokens: 40, totalTokens: 140, cachedTokens: 20, costUsd: 0.01, createdAt: NOW + 2250 });
  seedUsage(store, 't1', 'u2', { runId: 'r-step-2', provider: 'moonshot', model: 'kimi-k2', promptTokens: 50, completionTokens: 10, totalTokens: 60, cachedTokens: 10, costUsd: 0.02, createdAt: NOW + 2750 });

  // 限流等待：w1 已恢复，w2 仍开放
  const w1 = store.beginRateLimitWait({ sessionId: 't1', runId: 'r-step-1', taskId: 't1', providerKey: 'deepseek|https://api.deepseek.com', attempt: 0, reason: '429 Too Many Requests', startedAt: NOW + 4000, resumeAt: NOW + 4300 });
  const w2 = store.beginRateLimitWait({ sessionId: 't1', runId: 'r-step-2', taskId: 't1', providerKey: 'moonshot|https://api.moonshot.cn', attempt: 1, reason: 'rate limit', startedAt: NOW + 4600, resumeAt: NOW + 5000 });
  store.endRateLimitWait(w1, NOW + 4500, 'resumed');

  // 审批：approved / pending / denied（denied 对应 run 最终 completed，不应计入失败）
  seedApproval(store, 't1', 'ap-ok', { runId: 'r-step-1', title: '写入配置', actionKey: 'write:write_file', status: 'approved', createdAt: NOW + 4200, decidedAt: NOW + 4300 });
  seedApproval(store, 't1', 'ap-pending', { runId: 'r-step-3', title: '推送代码', actionKey: 'publish:git-push', status: 'pending', createdAt: NOW + 4400, decidedAt: null });
  seedApproval(store, 't1', 'ap-denied', { runId: 'r-step-1', title: '删除文件', actionKey: 'delete:delete_file', status: 'denied', createdAt: NOW + 2300, decidedAt: NOW + 2310, decisionNote: '不允许删除' });

  // 回执：旧失败 + 最新通过
  seedReceipt(store, 't1', 'rcpt-old', { status: 'failed', reason: 'npm test failed', createdAt: NOW + 3800 });
  seedReceipt(store, 't1', 'rcpt-ok', { status: 'verified', summary: '全部通过', createdAt: NOW + 5900 });

  const trace = buildTaskTrace(store, 't1', { now: NOW + 6500 });

  expect(trace.taskId).toBe('t1');
  expect(trace.title).toBe('实现登录');
  expect(trace.generatedAt).toBe(NOW + 6500);
  expect(trace.plan).toMatchObject({ status: 'executing', summary: '登录改造' });
  expect(trace.receipt).toEqual({ id: 'rcpt-ok', status: 'verified', createdAt: NOW + 5900 });

  // ── 排序稳定：startedAt 升序，同刻按 kind 固定顺序 ──
  for (let i = 1; i < trace.spans.length; i += 1) {
    expect(trace.spans[i].startedAt).toBeGreaterThanOrEqual(trace.spans[i - 1].startedAt);
  }
  // 同一时刻（NOW+2250）：tool 在 model 之前
  const idxGrep = trace.spans.findIndex((s) => s.kind === 'tool' && s.name === 'grep_search');
  const idxUsage = trace.spans.findIndex((s) => s.id === 'usage:u1');
  expect(idxGrep).toBeGreaterThanOrEqual(0);
  expect(idxUsage).toBeGreaterThanOrEqual(0);
  expect(trace.spans[idxGrep].startedAt).toBe(NOW + 2250);
  expect(trace.spans[idxUsage].startedAt).toBe(NOW + 2250);
  expect(idxGrep).toBeLessThan(idxUsage);

  // ── run spans ──
  expect(trace.spans.filter((s) => s.kind === 'run')).toHaveLength(5);
  expect(span(trace, 'run:r-step-2')).toMatchObject({ kind: 'run', name: 'step', title: '执行 · coder', status: 'failed', runId: 'r-step-2', startedAt: NOW + 3000, endedAt: NOW + 5000, durationMs: 2000 });
  expect(span(trace, 'run:r-review')).toMatchObject({ name: 'review', title: '验收 · reviewer', status: 'waiting', endedAt: null, durationMs: null });
  expect(span(trace, 'run:r-plan')).toMatchObject({ name: 'plan', title: '规划 · planner', status: 'ok', endedAt: NOW + 2000, durationMs: 900 });
  expect(span(trace, 'run:r-step-3')).toMatchObject({ status: 'stopped', endedAt: NOW + 5500, durationMs: 300 });

  // ── model spans ──
  expect(trace.spans.filter((s) => s.kind === 'model')).toHaveLength(2);
  const u1 = span(trace, 'usage:u1');
  expect(u1).toMatchObject({ kind: 'model', name: 'deepseek-chat', title: 'deepseek / deepseek-chat', status: 'ok', runId: 'r-step-1', startedAt: NOW + 2250, endedAt: null, durationMs: null });
  expect(u1.detail).toContain('140');
  expect(u1.detail).toContain('cached: 20');
  expect(u1.detail).toContain('0.010000');
  expect(span(trace, 'usage:u2')).toMatchObject({ name: 'kimi-k2', title: 'moonshot / kimi-k2', runId: 'r-step-2' });

  // ── wait spans ──
  const waits = trace.spans.filter((s) => s.kind === 'wait');
  expect(waits).toHaveLength(2);
  expect(waits[0]).toMatchObject({ name: 'rate_limit', status: 'ok', runId: 'r-step-1', startedAt: NOW + 4000, endedAt: NOW + 4500, durationMs: 500 });
  expect(waits[0].title).toContain('deepseek');
  expect(waits[0].title).toContain('第 1 次尝试');
  expect(waits[0].detail).toContain('429 Too Many Requests');
  expect(waits[0].detail).toContain('resumed');
  expect(waits[1]).toMatchObject({ status: 'waiting', runId: 'r-step-2', startedAt: NOW + 4600, endedAt: null, durationMs: 1900 });
  expect(waits[1].title).toContain('moonshot');
  expect(waits[1].title).toContain('第 2 次尝试');

  // ── approval spans ──
  const approvals = trace.spans.filter((s) => s.kind === 'approval');
  expect(approvals).toHaveLength(3);
  expect(span(trace, 'approval:ap-ok')).toMatchObject({ name: 'write:write_file', title: '审批：写入配置', status: 'ok', startedAt: NOW + 4200, endedAt: NOW + 4300, durationMs: 100 });
  expect(span(trace, 'approval:ap-pending')).toMatchObject({ title: '审批：推送代码', status: 'waiting', endedAt: null, durationMs: null });
  expect(span(trace, 'approval:ap-denied')).toMatchObject({ title: '审批：删除文件', status: 'failed', endedAt: NOW + 2310, durationMs: 10 });

  // ── 事件 spans ──
  expect(span(trace, `event:${readEvent.id}`)).toMatchObject({ kind: 'tool', name: 'read_file', title: 'read_file', status: 'ok', startedAt: NOW + 2200, endedAt: NOW + 2300, durationMs: 100 });
  const huge = span(trace, `event:${hugeEvent.id}`);
  expect(huge.kind).toBe('tool');
  const hugeDetail = huge.detail ?? '';
  expect(hugeDetail.length).toBeLessThanOrEqual(600);
  expect(hugeDetail.endsWith('…')).toBe(true);
  expect(hugeDetail.length).toBe(600);
  const hook = span(trace, `event:${hookEvent.id}`);
  expect(hook).toMatchObject({ kind: 'hook', name: 'pre_tool_use', status: 'failed', runId: 'r-step-2' });
  expect(hook.detail).toContain('阻止了该操作');
  const toolSpans = trace.spans.filter((s) => s.kind === 'tool');
  expect(toolSpans).toHaveLength(4);
  const grep = toolSpans.find((s) => s.name === 'grep_search');
  expect(grep).toMatchObject({ status: 'info', endedAt: null, durationMs: null });
  const writeFail = toolSpans.find((s) => s.name === 'write_file');
  expect(writeFail).toMatchObject({ status: 'failed', runId: 'r-step-1', startedAt: NOW + 2400, endedAt: NOW + 2500, durationMs: 100 });
  expect(span(trace, `event:${trace.spans.find((s) => s.kind === 'command')?.id.split(':')[1]}`)).toMatchObject({ kind: 'command', name: 'exec', status: 'failed', runId: 'r-step-2' });
  const byKind = (kind: string) => trace.spans.filter((s) => s.kind === kind);
  expect(byKind('test')).toHaveLength(1);
  expect(byKind('test')[0]).toMatchObject({ name: 'tests', status: 'failed', runId: 'r-step-2' });
  expect(byKind('review')).toHaveLength(1);
  expect(byKind('review')[0]).toMatchObject({ name: 'review', status: 'failed' });
  expect(byKind('failure')).toHaveLength(1);
  expect(byKind('failure')[0]).toMatchObject({ name: 'loop_detected', status: 'failed', runId: 'r-step-2', startedAt: NOW + 3000, endedAt: NOW + 3100 });
  expect(byKind('pause')).toHaveLength(1);
  expect(byKind('pause')[0]).toMatchObject({ name: 'paused', status: 'waiting', endedAt: null });
  expect(byKind('plan')).toHaveLength(1);
  expect(byKind('plan')[0]).toMatchObject({ name: 'plan_submitted', status: 'ok', runId: 'r-plan' });
  expect(byKind('step')).toHaveLength(1);
  expect(byKind('step')[0]).toMatchObject({ name: 'step_started', status: 'info' });
  expect(byKind('milestone')).toHaveLength(1);
  expect(byKind('milestone')[0]).toMatchObject({ name: 'accepted', status: 'ok' });

  // 未映射事件不产生 span
  const spanIds = trace.spans.map((s) => s.id);
  expect(spanIds.some((id) => id.startsWith('event:') && trace.spans.find((s) => s.id === id)?.name === 'approval_requested')).toBe(false);
  expect(trace.spans.some((s) => s.name === 'user_message' || s.name === 'run_started' || s.title === '审批请求')).toBe(false);

  // ── stats ──
  expect(trace.stats).toMatchObject({
    runs: 5,
    runsCompleted: 2,
    runsFailed: 1,
    runsStopped: 1,
    modelCalls: 2,
    promptTokens: 150,
    completionTokens: 50,
    cachedTokens: 30,
    cacheHitRate: 0.2,
    toolCalls: 6, // 5 次 tool_call（含 hookBlocked、running、超长 detail）+ 1 次 command_run
    toolFailures: 3, // write_file failed + hookBlocked tool_call failed + command_run failed
    rateLimitWaits: 2,
    rateLimitWaitMs: 2400, // 500 + 1900（开放等待按 now 计算）
    rateLimitRecovered: 1, // 仅 w1 resumed
    approvals: 3,
    approvalsPending: 1,
    approvalsDenied: 1,
    receipts: 2,
    receiptFailed: 1,
    spansTotal: 25, // 5 runs + 2 models + 2 waits + 3 approvals + 13 events
    spansTruncated: false,
  });
  expect(trace.stats.costUsd).toBeCloseTo(0.03, 10);

  // ── outcome / failureKind（active） ──
  expect(trace.outcome).toBe('active');
  expect(trace.failureKind).toBeNull();
  expect(trace.failureSummary).toBeNull();
  expect(trace.startedAt).toBe(NOW + 1000);
  expect(trace.endedAt).toBeNull();
  expect(trace.durationMs).toBeNull();

  // ── failures：历史信号倒序，loop(run) 优先于事件，deny 审批不误报 ──
  expect(trace.failures.map((f) => f.kind)).toEqual([
    'loop_detected', // run r-step-2 收尾 NOW+5000，error 为空 → 同 run 的 loop_detected 事件
    'review_failed', // review_submitted failed @3500
    'hook_blocked', // hookBlocked tool_call @3300
    'loop_detected', // loop_detected 事件 @3100
    'tests_failed', // test_result failed @2900
  ]);
  expect(trace.failures.map((f) => f.at)).toEqual([NOW + 5000, NOW + 3500, NOW + 3300, NOW + 3100, NOW + 2900]);
  expect(trace.failures[0]).toMatchObject({ kind: 'loop_detected', source: 'run', runId: 'r-step-2', at: NOW + 5000, label: TRACE_FAILURE_LABELS.loop_detected, message: 'write_file 连续调用 5 次' });
  expect(trace.failures[1]).toMatchObject({ source: 'event', runId: 'r-step-2', label: TRACE_FAILURE_LABELS.review_failed });
  expect(trace.failures[3]).toMatchObject({ source: 'event', runId: 'r-step-2' });
  expect(trace.failures.some((f) => f.kind === 'approval_denied')).toBe(false);
  expect(trace.failures.some((f) => f.kind === 'receipt_failed')).toBe(false); // 最新回执 verified，旧失败不计入失败列表

  // ── 截断：只保留最近 maxSpans 条，仍按时间升序 ──
  const full = buildTaskTrace(store, 't1', { now: NOW + 6500, maxSpans: 9999 });
  expect(full.spans).toHaveLength(25);
  expect(full.stats.spansTruncated).toBe(false);
  expect(MAX_TRACE_SPANS).toBe(400);
  const cut = buildTaskTrace(store, 't1', { now: NOW + 6500, maxSpans: 4 });
  expect(cut.spans).toHaveLength(4);
  expect(cut.stats.spansTotal).toBe(25);
  expect(cut.stats.spansTruncated).toBe(true);
  expect(cut.spans.map((s) => s.id)).toEqual(full.spans.slice(-4).map((s) => s.id));
  for (let i = 1; i < cut.spans.length; i += 1) {
    expect(cut.spans[i].startedAt).toBeGreaterThanOrEqual(cut.spans[i - 1].startedAt);
  }
});

// ─────────────────────────── 3. failures 去重 / 截断 / 消息长度 ───────────────────────────

test('failures 去重：相同 (kind, runId, at) 只保留一条，run 来源优先', () => {
  const store = freshStore('dedupe');
  seedTask(store, 'dup');
  store.upsertTaskPlan(mkPlan('dup', { status: 'executing', createdAt: NOW + 1000, updatedAt: NOW + 6000 }));
  // run 收尾与 loop 事件同一时刻、error 为空：run 条目与事件条目应合并为 1 条
  store.insertTaskRun(mkRun('dup', 'r1', { status: 'failed', startedAt: NOW + 1000, finishedAt: NOW + 5000, error: '' }));
  seedEvent(store, 'dup', { type: 'loop_detected', runId: 'r1', title: '检测到重复工具调用循环，已终止本轮', detail: 'loop detail', status: 'failed', startedAt: NOW + 4900, endedAt: NOW + 5000 });
  // 两条同 run、同收尾时刻的 budget 失败事件（不同 id）应合并为 1 条
  seedEvent(store, 'dup', { type: 'failure', runId: 'r1', title: '任务预算已触发：预算超限', status: 'failed', startedAt: NOW + 5000, endedAt: null });
  seedEvent(store, 'dup', { type: 'failure', runId: 'r1', title: '任务预算已触发：成本预算超限', status: 'failed', startedAt: NOW + 4950, endedAt: NOW + 5000 });

  const trace = buildTaskTrace(store, 'dup', { now: NOW + 7000 });
  expect(trace.outcome).toBe('active');
  expect(trace.failureKind).toBeNull();
  expect(trace.failures).toHaveLength(2);
  expect(trace.failures.map((f) => f.kind)).toEqual(['budget_exceeded', 'loop_detected']); // 同 at=5000，按 kind 字典序
  const loops = trace.failures.filter((f) => f.kind === 'loop_detected');
  expect(loops).toHaveLength(1);
  expect(loops[0]).toMatchObject({ runId: 'r1', at: NOW + 5000, source: 'run', message: 'loop detail' });
  const budgets = trace.failures.filter((f) => f.kind === 'budget_exceeded');
  expect(budgets).toHaveLength(1);
  expect(budgets[0].at).toBe(NOW + 5000);
});

test('failures 最多保留最近 50 条（at 倒序），每条 message 不超过 500 字符', () => {
  const store = freshStore('many');
  seedTask(store, 'many');
  store.upsertTaskPlan(mkPlan('many', { status: 'executing', createdAt: NOW + 1000, updatedAt: NOW + 9000 }));
  for (let i = 0; i < 60; i += 1) {
    seedEvent(store, 'many', {
      type: 'test_result', status: 'failed', title: `测试失败 #${i}`, detail: i === 59 ? `Tests: 1 failed ${'y'.repeat(700)}` : 'Tests: 1 failed',
      startedAt: NOW + 1000 + i, endedAt: NOW + 1000 + i,
    });
  }
  const trace = buildTaskTrace(store, 'many', { now: NOW + 10000 });
  expect(MAX_TRACE_FAILURES).toBe(50);
  expect(trace.failures).toHaveLength(50);
  expect(trace.failures.every((f) => f.kind === 'tests_failed' && f.source === 'event')).toBe(true);
  expect(trace.failures[0].at).toBe(NOW + 1059);
  expect(trace.failures[49].at).toBe(NOW + 1010);
  for (let i = 1; i < trace.failures.length; i += 1) {
    expect(trace.failures[i].at).toBeLessThanOrEqual(trace.failures[i - 1].at);
  }
  expect(trace.failures[0].message.length).toBe(500);
  expect(trace.failures[0].message.endsWith('…')).toBe(true);
  expect(trace.failures.every((f) => f.message.length <= 500)).toBe(true);
});

// ─────────────────────────── 4. outcome / failureKind 判定 ───────────────────────────

test('delivered：历史 failures 保留，但 failureKind/failureSummary 归零', () => {
  const store = freshStore('delivered');
  seedTask(store, 't-deliv', { taskStatus: 'done', updatedAt: NOW + 9000 });
  store.upsertTaskPlan(mkPlan('t-deliv', { status: 'completed', acceptedAt: NOW + 9000, approvedAt: NOW + 1500, createdAt: NOW + 1000, updatedAt: NOW + 9000 }));
  store.insertTaskRun(mkRun('t-deliv', 'r1', { status: 'failed', startedAt: NOW + 1000, finishedAt: NOW + 2000, error: '模型调用失败：上游返回 502' }));
  store.insertTaskRun(mkRun('t-deliv', 'r2', { status: 'completed', startedAt: NOW + 3000, finishedAt: NOW + 8000 }));
  seedEvent(store, 't-deliv', { type: 'test_result', status: 'failed', title: 'npm test', detail: 'Tests: 1 failed', startedAt: NOW + 4000, endedAt: NOW + 4100 });
  seedReceipt(store, 't-deliv', 'rc-old', { status: 'failed', reason: 'npm test failed', createdAt: NOW + 4500 });
  seedReceipt(store, 't-deliv', 'rc-new', { status: 'verified', createdAt: NOW + 8500 });

  const trace = buildTaskTrace(store, 't-deliv', { now: NOW + 20000 });
  expect(trace.outcome).toBe('delivered');
  expect(trace.failureKind).toBeNull();
  expect(trace.failureSummary).toBeNull();
  expect(trace.failures.map((f) => f.kind)).toEqual(['tests_failed', 'model_error']);
  expect(trace.failures[1]).toMatchObject({ source: 'run', runId: 'r1', message: '模型调用失败：上游返回 502' });
  expect(trace.receipt).toEqual({ id: 'rc-new', status: 'verified', createdAt: NOW + 8500 });
  expect(trace.stats).toMatchObject({ runs: 2, runsFailed: 1, runsCompleted: 1, receipts: 2, receiptFailed: 1 });
  expect(trace.startedAt).toBe(NOW + 1000);
  expect(trace.endedAt).toBe(NOW + 9000);
  expect(trace.durationMs).toBe(8000);
});

test('paused(manual/gate/plan_review)：非失败暂停 failureKind=null，但历史失败信号与 endedAt 保留', () => {
  const store = freshStore('paused-benign');
  for (const kind of ['manual', 'gate', 'plan_review'] as const) {
    const id = `t-pause-${kind}`;
    seedTask(store, id, { updatedAt: NOW + 3000 });
    store.upsertTaskPlan(mkPlan(id, { status: 'paused', pauseKind: kind, pauseReason: kind === 'manual' ? '用户暂停' : kind === 'gate' ? '等待门禁确认' : '计划待确认', createdAt: NOW + 1000, updatedAt: NOW + 3000 }));
    store.insertTaskRun(mkRun(id, `r-${kind}`, { status: 'failed', startedAt: NOW + 1100, finishedAt: NOW + 2000, error: '命令执行失败：exit code 1' }));
    const trace = buildTaskTrace(store, id, { now: NOW + 9000 });
    expect(trace.outcome).toBe('paused');
    expect(trace.failureKind).toBeNull();
    expect(trace.failureSummary).toBeNull();
    expect(trace.failures).toHaveLength(1);
    expect(trace.failures[0]).toMatchObject({ kind: 'tool_error', source: 'run', runId: `r-${kind}`, at: NOW + 2000 });
    expect(trace.startedAt).toBe(NOW + 1000);
    expect(trace.endedAt).toBe(NOW + 3000);
    expect(trace.durationMs).toBe(2000);
  }
});

test('paused(budget)：failureKind=budget_exceeded，failureSummary 取预算原因', () => {
  const store = freshStore('paused-budget');
  seedTask(store, 't-budget', { updatedAt: NOW + 5000 });
  store.upsertTaskPlan(mkPlan('t-budget', { status: 'paused', pauseKind: 'budget', pauseReason: '任务预算已触发：成本预算超限', error: '成本预算超限', createdAt: NOW + 1000, updatedAt: NOW + 5000 }));
  store.insertTaskRun(mkRun('t-budget', 'r1', { status: 'failed', startedAt: NOW + 4000, finishedAt: NOW + 4900, error: '' }));
  const trace = buildTaskTrace(store, 't-budget', { now: NOW + 9000 });
  expect(trace.outcome).toBe('paused');
  expect(trace.failureKind).toBe('budget_exceeded');
  expect(trace.failureSummary).toBe('任务预算已触发：成本预算超限');
  expect(trace.failures.map((f) => `${f.kind}@${f.at}`)).toEqual([`budget_exceeded@${NOW + 5000}`, `unknown@${NOW + 4900}`]);
  expect(trace.failures[0]).toMatchObject({ source: 'plan', label: TRACE_FAILURE_LABELS.budget_exceeded });
  expect(trace.endedAt).toBe(NOW + 5000);
  expect(trace.durationMs).toBe(4000);
});

test('paused(review_failed)：最新回执 failed 时优先 receipt_failed，否则 review_failed', () => {
  const store = freshStore('paused-review');

  seedTask(store, 't-review-receipt', { updatedAt: NOW + 5000 });
  store.upsertTaskPlan(mkPlan('t-review-receipt', { status: 'paused', pauseKind: 'review_failed', pauseReason: '机器验证已连续 2 次未通过：npm test failed', error: '回执未通过', createdAt: NOW + 1000, updatedAt: NOW + 5000 }));
  seedReceipt(store, 't-review-receipt', 'rc-old', { status: 'verified', createdAt: NOW + 1000 });
  seedReceipt(store, 't-review-receipt', 'rc-new', { status: 'failed', reason: 'npm test failed（2 项断言失败）', summary: '回执未通过', createdAt: NOW + 4900 });
  const withReceipt = buildTaskTrace(store, 't-review-receipt', { now: NOW + 9000 });
  expect(withReceipt.outcome).toBe('paused');
  expect(withReceipt.failureKind).toBe('receipt_failed');
  expect(withReceipt.failureSummary).toBe('npm test failed（2 项断言失败）');
  expect(withReceipt.stats).toMatchObject({ receipts: 2, receiptFailed: 1 });
  expect(withReceipt.receipt).toMatchObject({ id: 'rc-new', status: 'failed' });
  expect(withReceipt.failures).toContainEqual(expect.objectContaining({ kind: 'receipt_failed', source: 'receipt', at: NOW + 4900 }));
  expect(withReceipt.failures.some((f) => f.kind === 'review_failed' && f.source === 'plan')).toBe(true);

  seedTask(store, 't-review-noreceipt', { updatedAt: NOW + 5000 });
  store.upsertTaskPlan(mkPlan('t-review-noreceipt', { status: 'paused', pauseKind: 'review_failed', pauseReason: '验收未通过：缺少 README', error: null, createdAt: NOW + 1000, updatedAt: NOW + 5000 }));
  seedReceipt(store, 't-review-noreceipt', 'rc-ok', { status: 'verified', createdAt: NOW + 4000 });
  const noReceipt = buildTaskTrace(store, 't-review-noreceipt', { now: NOW + 9000 });
  expect(noReceipt.outcome).toBe('paused');
  expect(noReceipt.failureKind).toBe('review_failed');
  expect(noReceipt.failureSummary).toBe('验收未通过：缺少 README');
  expect(noReceipt.failures.some((f) => f.kind === 'receipt_failed')).toBe(false);
});

test('paused(runtime_error)→interrupted；paused(rate_limited) 按文本区分 rate_limited / quota_exhausted', () => {
  const store = freshStore('paused-runtime');

  seedTask(store, 't-runtime', { updatedAt: NOW + 3000 });
  store.upsertTaskPlan(mkPlan('t-runtime', { status: 'paused', pauseKind: 'runtime_error', pauseReason: '编排器内部错误：步骤状态丢失', error: '编排器内部错误：步骤状态丢失', createdAt: NOW + 1000, updatedAt: NOW + 3000 }));
  const runtime = buildTaskTrace(store, 't-runtime', { now: NOW + 9000 });
  expect(runtime.outcome).toBe('paused');
  expect(runtime.failureKind).toBe('interrupted');
  expect(runtime.failureSummary).toBe('编排器内部错误：步骤状态丢失');
  expect(runtime.failures[0]).toMatchObject({ kind: 'interrupted', source: 'plan', at: NOW + 3000 });

  seedTask(store, 't-rate', { updatedAt: NOW + 3000 });
  store.upsertTaskPlan(mkPlan('t-rate', { status: 'paused', pauseKind: 'rate_limited', pauseReason: 'HTTP 429 Too Many Requests：限流等待超时', error: null, createdAt: NOW + 1000, updatedAt: NOW + 3000 }));
  const rate = buildTaskTrace(store, 't-rate', { now: NOW + 9000 });
  expect(rate.failureKind).toBe('rate_limited');
  expect(rate.failureSummary).toContain('429');

  seedTask(store, 't-quota', { updatedAt: NOW + 3000 });
  store.upsertTaskPlan(mkPlan('t-quota', { status: 'paused', pauseKind: 'rate_limited', pauseReason: '账户额度不足（429 rate limit）', error: null, createdAt: NOW + 1000, updatedAt: NOW + 3000 }));
  const quota = buildTaskTrace(store, 't-quota', { now: NOW + 9000 });
  expect(quota.failureKind).toBe('quota_exhausted');
  expect(quota.failureSummary).toBe('账户额度不足（429 rate limit）');
  expect(quota.failures[0]).toMatchObject({ kind: 'quota_exhausted', source: 'plan' });
});

test('failed：review_failed 在最新回执 verified 时为 review_failed；pauseKind=budget 恒为 budget_exceeded', () => {
  const store = freshStore('failed-review');

  seedTask(store, 't-rf', { updatedAt: NOW + 5000 });
  store.upsertTaskPlan(mkPlan('t-rf', { status: 'failed', pauseKind: 'review_failed', pauseReason: '验收未通过：功能缺失', error: '验收未通过：功能缺失', createdAt: NOW + 1000, updatedAt: NOW + 5000 }));
  seedReceipt(store, 't-rf', 'rc-ok', { status: 'verified', createdAt: NOW + 4500 });
  const rf = buildTaskTrace(store, 't-rf', { now: NOW + 9000 });
  expect(rf.outcome).toBe('failed');
  expect(rf.failureKind).toBe('review_failed');
  expect(rf.failureSummary).toBe('验收未通过：功能缺失');
  expect(rf.endedAt).toBe(NOW + 5000);
  expect(rf.durationMs).toBe(4000);
  expect(rf.failures.some((f) => f.kind === 'receipt_failed')).toBe(false);

  seedTask(store, 't-rfr', { updatedAt: NOW + 6000 });
  store.upsertTaskPlan(mkPlan('t-rfr', { status: 'failed', pauseKind: 'review_failed', pauseReason: '机器验证连续 3 次未通过：Tests: 2 failed', error: '回执失败', createdAt: NOW + 1000, updatedAt: NOW + 6000 }));
  seedReceipt(store, 't-rfr', 'rc-old', { status: 'verified', createdAt: NOW + 4000 });
  seedReceipt(store, 't-rfr', 'rc-new', { status: 'failed', reason: 'Tests: 2 failed', createdAt: NOW + 5500 });
  const rfr = buildTaskTrace(store, 't-rfr', { now: NOW + 9000 });
  expect(rfr.outcome).toBe('failed');
  expect(rfr.failureKind).toBe('receipt_failed');
  expect(rfr.failureSummary).toBe('Tests: 2 failed');
  expect(rfr.failures.map((f) => f.kind)).toEqual(expect.arrayContaining(['receipt_failed', 'review_failed']));

  seedTask(store, 't-budget', { updatedAt: NOW + 4000 });
  store.upsertTaskPlan(mkPlan('t-budget', { status: 'failed', pauseKind: 'budget', pauseReason: '任务预算已触发：Token 预算已用尽', error: null, createdAt: NOW + 1000, updatedAt: NOW + 4000 }));
  store.insertTaskRun(mkRun('t-budget', 'r1', { status: 'failed', startedAt: NOW + 2000, finishedAt: NOW + 3000, error: '模型调用失败：上游返回 500' }));
  const budget = buildTaskTrace(store, 't-budget', { now: NOW + 9000 });
  expect(budget.outcome).toBe('failed');
  expect(budget.failureKind).toBe('budget_exceeded');
  expect(budget.failureSummary).toBe('任务预算已触发：Token 预算已用尽');
  expect(budget.failures.map((f) => f.kind)).toEqual(['budget_exceeded', 'model_error']);
});

test('failed：loop_detected 与最新 failed run 同 run 时优先；quota 优先于 429；rate_limited / interrupted / model_error / tool_error / unknown', () => {
  const store = freshStore('failed-kinds');
  const failedPlan = (id: string, updatedAt: number, over: Partial<TaskPlan> = {}) => {
    seedTask(store, id, { updatedAt });
    store.upsertTaskPlan(mkPlan(id, { status: 'failed', pauseKind: 'step_failed', pauseReason: null, error: null, createdAt: NOW + 1000, updatedAt, ...over }));
  };
  const traceOf = (id: string) => buildTaskTrace(store, id, { now: NOW + 9000 });

  // loop_detected 优先于 run.error 的 model_error
  failedPlan('t-loop', NOW + 3500);
  store.insertTaskRun(mkRun('t-loop', 'r-loop', { status: 'failed', startedAt: NOW + 2000, finishedAt: NOW + 3500, error: '模型调用失败：上游超时' }));
  seedEvent(store, 't-loop', { type: 'loop_detected', runId: 'r-loop', title: '检测到重复工具调用循环，已终止本轮', detail: 'repeat 5x', status: 'failed', startedAt: NOW + 3400, endedAt: NOW + 3450 });
  const loop = traceOf('t-loop');
  expect(loop.outcome).toBe('failed');
  expect(loop.failureKind).toBe('loop_detected');
  expect(loop.failureSummary).toBe('repeat 5x');
  expect(loop.failures[0]).toMatchObject({ kind: 'model_error', source: 'run', runId: 'r-loop', at: NOW + 3500, message: '模型调用失败：上游超时' });
  expect(loop.failures[1]).toMatchObject({ kind: 'loop_detected', source: 'event', runId: 'r-loop', at: NOW + 3450 });

  // rate_limited
  failedPlan('t-rate', NOW + 3500);
  store.insertTaskRun(mkRun('t-rate', 'r-rate', { status: 'failed', startedAt: NOW + 2000, finishedAt: NOW + 3500, error: 'HTTP 429 Too Many Requests: rate limit exceeded' }));
  const rate = traceOf('t-rate');
  expect(rate.failureKind).toBe('rate_limited');
  expect(rate.failureSummary).toBe('HTTP 429 Too Many Requests: rate limit exceeded');
  expect(rate.failures[0]).toMatchObject({ kind: 'rate_limited', source: 'run', runId: 'r-rate', at: NOW + 3500 });

  // quota_exhausted 优先于 rate_limited
  failedPlan('t-quota', NOW + 3500);
  store.insertTaskRun(mkRun('t-quota', 'r-quota', { status: 'failed', startedAt: NOW + 2000, finishedAt: NOW + 3500, error: 'HTTP 429 Too Many Requests: insufficient quota' }));
  const quota = traceOf('t-quota');
  expect(quota.failureKind).toBe('quota_exhausted');
  expect(quota.failureSummary).toContain('insufficient quota');

  // interrupted（runtime_error）
  failedPlan('t-interrupted', NOW + 3500, { pauseKind: 'runtime_error', pauseReason: '运行被中断：服务重启' });
  const interrupted = traceOf('t-interrupted');
  expect(interrupted.failureKind).toBe('interrupted');
  expect(interrupted.failureSummary).toBe('运行被中断：服务重启');
  expect(interrupted.failures.filter((f) => f.source === 'plan')).toHaveLength(1); // pauseReason 与 error 相同文本只计一条

  // model_error
  failedPlan('t-model', NOW + 3500);
  store.insertTaskRun(mkRun('t-model', 'r-model', { status: 'failed', startedAt: NOW + 2000, finishedAt: NOW + 3500, error: '模型调用失败：上游返回 503' }));
  const model = traceOf('t-model');
  expect(model.failureKind).toBe('model_error');
  expect(model.failureSummary).toBe('模型调用失败：上游返回 503');

  // tool_error
  failedPlan('t-tool', NOW + 3500);
  store.insertTaskRun(mkRun('t-tool', 'r-tool', { status: 'failed', startedAt: NOW + 2000, finishedAt: NOW + 3500, error: '命令执行失败：exit code 1' }));
  const tool = traceOf('t-tool');
  expect(tool.failureKind).toBe('tool_error');
  expect(tool.failureSummary).toBe('命令执行失败：exit code 1');

  // unknown：文本无法归类
  failedPlan('t-unknown', NOW + 3500);
  store.insertTaskRun(mkRun('t-unknown', 'r-unknown', { status: 'failed', startedAt: NOW + 2000, finishedAt: NOW + 3500, error: '执行状态异常' }));
  const unknown = traceOf('t-unknown');
  expect(unknown.failureKind).toBe('unknown');
  expect(unknown.failureSummary).toBe('执行状态异常');
  expect(unknown.failures[0]).toMatchObject({ kind: 'unknown', source: 'run', runId: 'r-unknown', at: NOW + 3500, message: '执行状态异常', label: TRACE_FAILURE_LABELS.unknown });

  // unknown 且没有任何文本：failureSummary 为 null，历史条目 message 回退标签
  failedPlan('t-notext', NOW + 3500, { pauseKind: 'plan_failed' });
  store.insertTaskRun(mkRun('t-notext', 'r-notext', { status: 'failed', startedAt: NOW + 2000, finishedAt: NOW + 3500, error: null }));
  const noText = traceOf('t-notext');
  expect(noText.outcome).toBe('failed');
  expect(noText.failureKind).toBe('unknown');
  expect(noText.failureSummary).toBeNull();
  expect(noText.failures).toHaveLength(1);
  expect(noText.failures[0]).toMatchObject({ kind: 'unknown', source: 'run', runId: 'r-notext', message: TRACE_FAILURE_LABELS.unknown });
});

test('approval_denied：run 失败时回退到同 run 的 denied 审批；approval_decided deny 仅在 run/任务失败时计入', () => {
  const store = freshStore('denied');

  // run.error 为空、无审批事件 → 回退同 runId 的 denied 审批
  seedTask(store, 't-denied', { updatedAt: NOW + 3500 });
  store.upsertTaskPlan(mkPlan('t-denied', { status: 'failed', pauseKind: 'step_failed', createdAt: NOW + 1000, updatedAt: NOW + 3500 }));
  store.insertTaskRun(mkRun('t-denied', 'r-d', { status: 'failed', startedAt: NOW + 2000, finishedAt: NOW + 3500, error: '' }));
  seedApproval(store, 't-denied', 'ap-d', { runId: 'r-d', title: '执行部署', status: 'denied', decisionNote: '禁止部署到生产', createdAt: NOW + 2500, decidedAt: NOW + 2600 });
  const denied = buildTaskTrace(store, 't-denied', { now: NOW + 9000 });
  expect(denied.outcome).toBe('failed');
  expect(denied.failureKind).toBe('approval_denied');
  expect(denied.failureSummary).toBe('禁止部署到生产');
  expect(denied.failures).toContainEqual(expect.objectContaining({ kind: 'approval_denied', source: 'run', runId: 'r-d', at: NOW + 3500 }));
  expect(denied.stats).toMatchObject({ approvals: 1, approvalsDenied: 1, approvalsPending: 0 });

  // 任务失败时，approval_decided deny 事件计入
  seedTask(store, 't-deny-event', { updatedAt: NOW + 3500 });
  store.upsertTaskPlan(mkPlan('t-deny-event', { status: 'failed', pauseKind: 'step_failed', createdAt: NOW + 1000, updatedAt: NOW + 3500 }));
  store.insertTaskRun(mkRun('t-deny-event', 'r-e', { status: 'failed', startedAt: NOW + 2000, finishedAt: NOW + 3500, error: '' }));
  seedEvent(store, 't-deny-event', { type: 'approval_decided', runId: 'r-e', title: '审批被拒绝', detail: '审批被拒绝：执行 git push', status: 'failed', startedAt: NOW + 3000, endedAt: NOW + 3010, payload: { decision: 'deny' } });
  const viaEvent = buildTaskTrace(store, 't-deny-event', { now: NOW + 9000 });
  expect(viaEvent.outcome).toBe('failed');
  expect(viaEvent.failureKind).toBe('approval_denied');
  expect(viaEvent.failureSummary).toBe('审批被拒绝：执行 git push');
  expect(viaEvent.failures.map((f) => `${f.kind}@${f.at}:${f.source}`)).toEqual([
    `unknown@${NOW + 3500}:run`,
    `approval_denied@${NOW + 3010}:event`,
  ]);
});

test('failed run 无文本时回退到同 run 的 hookBlocked 事件；hook_blocked 作为根因时 summary 取 hook 消息', () => {
  const store = freshStore('hook-root');
  seedTask(store, 't-hook', { updatedAt: NOW + 3500 });
  store.upsertTaskPlan(mkPlan('t-hook', { status: 'failed', pauseKind: 'step_failed', createdAt: NOW + 1000, updatedAt: NOW + 3500 }));
  store.insertTaskRun(mkRun('t-hook', 'r-h', { status: 'failed', startedAt: NOW + 2000, finishedAt: NOW + 3500, error: '运行中止' }));
  seedEvent(store, 't-hook', { type: 'tool_call', runId: 'r-h', title: 'write_file', detail: 'Hook "no-write" 阻止了该操作：禁止修改 .env', status: 'failed', startedAt: NOW + 3000, endedAt: NOW + 3100, payload: { tool: 'write_file', hookBlocked: true, hookEvent: 'pre_tool_use' } });
  const trace = buildTaskTrace(store, 't-hook', { now: NOW + 9000 });
  expect(trace.outcome).toBe('failed');
  expect(trace.failureKind).toBe('hook_blocked');
  expect(trace.failureSummary).toBe('Hook "no-write" 阻止了该操作：禁止修改 .env');
  // run 条目保留 run.error 原文；根因仍归为 hook_blocked，summary 取 hook 详情
  expect(trace.failures[0]).toMatchObject({ kind: 'hook_blocked', source: 'run', runId: 'r-h', at: NOW + 3500, message: '运行中止' });
  expect(trace.failures.some((f) => f.source === 'event' && f.kind === 'hook_blocked' && f.message.includes('禁止修改 .env'))).toBe(true);
  expect(trace.stats).toMatchObject({ toolCalls: 1, toolFailures: 1 });
});

test('failed：pauseReason 文本（无 pauseKind）可分类时作为根因；否则回退最近 failed run 的 error', () => {
  const store = freshStore('failed-text');
  seedTask(store, 't-text', { updatedAt: NOW + 4000 });
  store.upsertTaskPlan(mkPlan('t-text', { status: 'failed', pauseKind: null, pauseReason: '验收未通过：缺少 README', error: null, createdAt: NOW + 1000, updatedAt: NOW + 4000 }));
  store.insertTaskRun(mkRun('t-text', 'r-text', { status: 'failed', startedAt: NOW + 2000, finishedAt: NOW + 3000, error: '模型调用失败：上游返回 500' }));
  const text = buildTaskTrace(store, 't-text', { now: NOW + 9000 });
  expect(text.failureKind).toBe('review_failed');
  expect(text.failureSummary).toBe('验收未通过：缺少 README');
  expect(text.failures.map((f) => f.kind)).toEqual(['review_failed', 'model_error']);

  seedTask(store, 't-nullkind', { updatedAt: NOW + 4000 });
  store.upsertTaskPlan(mkPlan('t-nullkind', { status: 'failed', pauseKind: null, pauseReason: null, error: null, createdAt: NOW + 1000, updatedAt: NOW + 4000 }));
  store.insertTaskRun(mkRun('t-nullkind', 'r-nullkind', { status: 'failed', startedAt: NOW + 2000, finishedAt: NOW + 3000, error: '命令执行失败：exit code 1' }));
  const fallback = buildTaskTrace(store, 't-nullkind', { now: NOW + 9000 });
  expect(fallback.outcome).toBe('failed');
  expect(fallback.failureKind).toBe('tool_error');
  expect(fallback.failureSummary).toBe('命令执行失败：exit code 1');
});

test('failureSummary / failures.message 截断到 500 字符', () => {
  const store = freshStore('long');
  seedTask(store, 't-long', { updatedAt: NOW + 3000 });
  store.upsertTaskPlan(mkPlan('t-long', { status: 'failed', pauseKind: 'step_failed', pauseReason: null, error: null, createdAt: NOW + 1000, updatedAt: NOW + 3000 }));
  const longError = `模型调用失败：上游返回 500 ${'z'.repeat(800)}`;
  store.insertTaskRun(mkRun('t-long', 'r1', { status: 'failed', startedAt: NOW + 1500, finishedAt: NOW + 2500, error: longError }));
  const trace = buildTaskTrace(store, 't-long', { now: NOW + 9000 });
  expect(trace.failureKind).toBe('model_error');
  expect(trace.failureSummary).not.toBeNull();
  expect(trace.failureSummary!.length).toBe(500);
  expect(trace.failureSummary!.endsWith('…')).toBe(true);
  expect(trace.failures[0].message.length).toBe(500);
  expect(trace.failures[0].message.endsWith('…')).toBe(true);
  expect(trace.failures[0].at).toBe(NOW + 2500);
});

test('paused 事件：失败类 pauseKind 产出失败信号，manual/gate/plan_review 与非失败 paused 事件跳过', () => {
  const store = freshStore('paused-events');
  seedTask(store, 't-pe', { updatedAt: NOW + 6000 });
  store.upsertTaskPlan(mkPlan('t-pe', { status: 'executing', createdAt: NOW + 1000, updatedAt: NOW + 6000 }));
  seedEvent(store, 't-pe', { type: 'paused', runId: 'r1', title: '等待门禁', detail: '等待门禁确认', status: 'waiting', startedAt: NOW + 1000, payload: { pauseKind: 'gate' } });
  seedEvent(store, 't-pe', { type: 'paused', runId: 'r1', title: '已暂停', detail: '用户手动暂停', status: 'waiting', startedAt: NOW + 1100, payload: { pauseKind: 'manual' } });
  seedEvent(store, 't-pe', { type: 'paused', runId: 'r1', title: '计划待确认', detail: '等待计划确认', status: 'waiting', startedAt: NOW + 1200, payload: { pauseKind: 'plan_review' } });
  seedEvent(store, 't-pe', { type: 'paused', runId: 'r1', title: '等待确认', detail: '需要用户确认后继续', status: 'waiting', startedAt: NOW + 1300, payload: { pauseKind: 'step_failed' } });
  seedEvent(store, 't-pe', { type: 'paused', runId: 'r1', title: '预算不足', detail: 'Token 预算已用尽，请调整预算', status: 'waiting', startedAt: NOW + 1400, payload: { pauseKind: 'budget' } });
  const trace = buildTaskTrace(store, 't-pe', { now: NOW + 9000 });
  expect(trace.outcome).toBe('active');
  expect(trace.failureKind).toBeNull();
  // step_failed 的 paused 事件没有可识别文本，归为 unknown；budget 归为 budget_exceeded
  expect(trace.failures).toHaveLength(2);
  expect(trace.failures[0]).toMatchObject({ kind: 'budget_exceeded', source: 'event', runId: 'r1', at: NOW + 1400 });
  expect(trace.failures[1]).toMatchObject({ kind: 'unknown', source: 'event', runId: 'r1', at: NOW + 1300 });
  expect(trace.spans.filter((s) => s.kind === 'pause')).toHaveLength(5);
});

test('failed run 的 error 无法归类且无事件回退 → unknown；failure 事件无匹配文本归 unknown，根因 summary 回退 run.error', () => {
  const store = freshStore('failure-events');
  seedTask(store, 't-fe', { updatedAt: NOW + 5000 });
  store.upsertTaskPlan(mkPlan('t-fe', { status: 'failed', pauseKind: 'step_failed', pauseReason: null, error: null, createdAt: NOW + 1000, updatedAt: NOW + 5000 }));
  store.insertTaskRun(mkRun('t-fe', 'r-mystery', { status: 'failed', startedAt: NOW + 2000, finishedAt: NOW + 3000, error: '命运多舛' }));
  seedEvent(store, 't-fe', { type: 'failure', runId: 'r-mystery', title: '某一步失败了', detail: '没有可识别关键词', status: 'failed', startedAt: NOW + 4000, endedAt: NOW + 4100 });
  // 非 failed 的 failure 事件不计入
  seedEvent(store, 't-fe', { type: 'failure', runId: 'r-mystery', title: '测试失败：可恢复', detail: 'Tests: 1 failed', status: 'info', startedAt: NOW + 4200, endedAt: NOW + 4300 });
  const trace = buildTaskTrace(store, 't-fe', { now: NOW + 9000 });
  expect(trace.outcome).toBe('failed');
  expect(trace.failureKind).toBe('unknown');
  expect(trace.failureSummary).toBe('命运多舛');
  expect(trace.failures.map((f) => `${f.kind}@${f.at}`)).toEqual([`unknown@${NOW + 4100}`, `unknown@${NOW + 3000}`]);
  expect(trace.failures.every((f) => f.kind === 'unknown')).toBe(true);
  expect(trace.failures[0]).toMatchObject({ source: 'event', runId: 'r-mystery', message: '没有可识别关键词' });
  // run 条目保留原始 error 文本
  expect(trace.failures[1]).toMatchObject({ source: 'run', message: '命运多舛' });
});

// ─────────────────────────── 5. 无 plan 的 outcome 回退与 NotFound ───────────────────────────

test('无 plan 时按最新 run 回退 outcome（failed / paused / active / idle）', () => {
  const store = freshStore('noplan');

  seedTask(store, 'np-failed', { updatedAt: NOW + 5000 });
  store.insertTaskRun(mkRun('np-failed', 'r-np-f1', { status: 'completed', startedAt: NOW + 1000, finishedAt: NOW + 2000 }));
  store.insertTaskRun(mkRun('np-failed', 'r-np-f2', { status: 'failed', startedAt: NOW + 3000, finishedAt: NOW + 4000, error: '命令执行失败：exit code 1' }));
  const failed = buildTaskTrace(store, 'np-failed', { now: NOW + 9000 });
  expect(failed.plan).toBeNull();
  expect(failed.receipt).toBeNull();
  expect(failed.outcome).toBe('failed');
  expect(failed.failureKind).toBe('tool_error');
  expect(failed.failureSummary).toBe('命令执行失败：exit code 1');
  expect(failed.startedAt).toBe(NOW + 1000);
  expect(failed.endedAt).toBe(NOW + 4000);
  expect(failed.durationMs).toBe(3000);
  expect(failed.failures).toHaveLength(1);
  expect(failed.failures[0]).toMatchObject({ kind: 'tool_error', source: 'run', runId: 'r-np-f2', at: NOW + 4000 });
  expect(failed.stats.cacheHitRate).toBeNull();

  seedTask(store, 'np-stopped', { updatedAt: NOW + 5000 });
  store.insertTaskRun(mkRun('np-stopped', 'r1', { status: 'stopped', startedAt: NOW + 1000, finishedAt: NOW + 2000 }));
  const stopped = buildTaskTrace(store, 'np-stopped', { now: NOW + 9000 });
  expect(stopped.plan).toBeNull();
  expect(stopped.outcome).toBe('paused');
  expect(stopped.failureKind).toBeNull();
  expect(stopped.failureSummary).toBeNull();
  expect(stopped.failures).toEqual([]); // stopped run 不是失败
  expect(stopped.endedAt).toBe(NOW + 2000);
  expect(stopped.durationMs).toBe(1000);
  expect(stopped.stats).toMatchObject({ runs: 1, runsStopped: 1, runsFailed: 0 });

  seedTask(store, 'np-running', { updatedAt: NOW + 5000 });
  store.insertTaskRun(mkRun('np-running', 'r-np-running', { status: 'running', startedAt: NOW + 1000, finishedAt: null }));
  const running = buildTaskTrace(store, 'np-running', { now: NOW + 9000 });
  expect(running.outcome).toBe('active');
  expect(running.failureKind).toBeNull();
  expect(running.failures).toEqual([]);
  expect(running.startedAt).toBe(NOW + 1000);
  expect(running.endedAt).toBeNull();
  expect(running.durationMs).toBeNull();

  seedTask(store, 'np-empty', { updatedAt: NOW + 5000 });
  const empty = buildTaskTrace(store, 'np-empty', { now: NOW + 9000 });
  expect(empty.outcome).toBe('idle');
  expect(empty.failureKind).toBeNull();
  expect(empty.failureSummary).toBeNull();
  expect(empty.spans).toEqual([]);
  expect(empty.failures).toEqual([]);
  expect(empty.plan).toBeNull();
  expect(empty.receipt).toBeNull();
  expect(empty.startedAt).toBeNull();
  expect(empty.endedAt).toBeNull();
  expect(empty.durationMs).toBeNull();
  expect(empty.stats).toEqual({
    runs: 0, runsCompleted: 0, runsFailed: 0, runsStopped: 0,
    modelCalls: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, cacheHitRate: null, costUsd: 0,
    toolCalls: 0, toolFailures: 0,
    rateLimitWaits: 0, rateLimitWaitMs: 0, rateLimitRecovered: 0,
    approvals: 0, approvalsPending: 0, approvalsDenied: 0,
    receipts: 0, receiptFailed: 0,
    spansTotal: 0, spansTruncated: false,
  });
});

test('buildTaskTrace：不存在的任务与非 task 会话抛 NotFoundError', () => {
  const store = freshStore('notfound');
  seedTask(store, 'chat-1', { kind: 'chat', title: '普通对话', taskStatus: null });
  expect(() => buildTaskTrace(store, 'missing')).toThrow(NotFoundError);
  expect(() => buildTaskTrace(store, 'chat-1')).toThrow(NotFoundError);
});

// ─────────────────────────── 6. 可靠性总览 ───────────────────────────

describe('buildReliabilityOverview', () => {
  function seedReliabilityFixture(store: WebStore): void {
    // 普通对话不是任务会话，不进入总览（updatedAt 最大，用来确认被排除）
    seedTask(store, 'chat-x', { kind: 'chat', title: '随口一问', taskStatus: null, updatedAt: NOW + 99999, lastMessageAt: NOW + 99999 });

    // A：delivered；有历史失败 run 但最终成功；回执先 failed 后 verified；等待已恢复 1000ms
    seedTask(store, 'task-a', { title: '任务 A', taskStatus: 'done', updatedAt: NOW + 7000 });
    store.upsertTaskPlan(mkPlan('task-a', { status: 'completed', acceptedAt: NOW + 6500, approvedAt: NOW + 1050, createdAt: NOW + 1000, updatedAt: NOW + 6500 }));
    store.insertTaskRun(mkRun('task-a', 'rA-old', { status: 'failed', startedAt: NOW + 1100, finishedAt: NOW + 1500, error: '模型调用失败：上游返回 502' }));
    store.insertTaskRun(mkRun('task-a', 'rA1', { status: 'completed', startedAt: NOW + 2000, finishedAt: NOW + 3000 }));
    store.insertTaskRun(mkRun('task-a', 'rA2', { status: 'completed', startedAt: NOW + 4000, finishedAt: NOW + 6000 }));
    seedUsage(store, 'task-a', 'uA', { promptTokens: 100, completionTokens: 20, totalTokens: 120, cachedTokens: 50, costUsd: 0.1, createdAt: NOW + 2500 });
    const wA = store.beginRateLimitWait({ sessionId: 'task-a', runId: 'rA2', taskId: 'task-a', providerKey: 'p|a', attempt: 0, reason: '429', startedAt: NOW + 4100, resumeAt: NOW + 4600 });
    store.endRateLimitWait(wA, NOW + 5100, 'resumed'); // 1000ms
    seedApproval(store, 'task-a', 'apA', { runId: 'rA1', status: 'approved', createdAt: NOW + 2200, decidedAt: NOW + 2300 });
    seedReceipt(store, 'task-a', 'rcA-old', { status: 'failed', reason: 'flush', createdAt: NOW + 5000 });
    seedReceipt(store, 'task-a', 'rcA-ok', { status: 'verified', createdAt: NOW + 6300 });

    // B：active；1 个 pending 审批；1 段开放等待（按 now 计算 91000ms）；2 个工具事件
    seedTask(store, 'task-b', { title: '任务 B', updatedAt: NOW + 6500 });
    store.upsertTaskPlan(mkPlan('task-b', { status: 'executing', createdAt: NOW + 1000, updatedAt: NOW + 6500 }));
    store.insertTaskRun(mkRun('task-b', 'rB1', { status: 'running', startedAt: NOW + 2000, finishedAt: null }));
    seedUsage(store, 'task-b', 'uB', { promptTokens: 300, completionTokens: 30, totalTokens: 330, cachedTokens: 150, costUsd: 0.05, createdAt: NOW + 2500 });
    store.beginRateLimitWait({ sessionId: 'task-b', runId: 'rB1', taskId: 'task-b', providerKey: 'p|b', attempt: 0, reason: '429', startedAt: NOW + 9000, resumeAt: NOW + 9500 }); // 开放等待：now-(NOW+9000)=91000
    seedApproval(store, 'task-b', 'apB', { runId: 'rB1', status: 'pending', createdAt: NOW + 3000, decidedAt: null });
    seedEvent(store, 'task-b', { type: 'tool_call', runId: 'rB1', title: 'read_file', detail: 'ok', status: 'done', startedAt: NOW + 2100, endedAt: NOW + 2200, payload: { tool: 'read_file' } });
    seedEvent(store, 'task-b', { type: 'command_run', runId: 'rB1', title: 'exec_command', detail: 'exit 0', status: 'done', startedAt: NOW + 2300, endedAt: NOW + 2400, payload: { tool: 'exec_command' } });

    // C：failed；loop_detected（run + loop 事件同 run）；旧回执 verified、最新回执 failed；等待被 interrupted；1 工具失败 + 1 命令成功；1 条 denied 审批
    seedTask(store, 'task-c', { title: '任务 C', taskStatus: 'blocked', updatedAt: NOW + 6000 });
    store.upsertTaskPlan(mkPlan('task-c', { status: 'failed', pauseKind: 'step_failed', pauseReason: null, error: null, createdAt: NOW + 1000, updatedAt: NOW + 6000 }));
    store.insertTaskRun(mkRun('task-c', 'rC1', { status: 'failed', startedAt: NOW + 1500, finishedAt: NOW + 5000, error: '检测到重复工具调用循环，已终止本轮' }));
    store.insertTaskRun(mkRun('task-c', 'rC0', { status: 'completed', startedAt: NOW + 1200, finishedAt: NOW + 1400 }));
    seedUsage(store, 'task-c', 'uC', { promptTokens: 50, completionTokens: 10, totalTokens: 60, cachedTokens: 0, costUsd: 0.02, createdAt: NOW + 2000 });
    const wC = store.beginRateLimitWait({ sessionId: 'task-c', runId: 'rC1', taskId: 'task-c', providerKey: 'p|c', attempt: 0, reason: '429', startedAt: NOW + 3000, resumeAt: NOW + 3300 });
    store.endRateLimitWait(wC, NOW + 3400, 'interrupted'); // 400ms，未恢复
    seedEvent(store, 'task-c', { type: 'loop_detected', runId: 'rC1', title: '检测到重复工具调用循环，已终止本轮', detail: 'repeat 5x', status: 'failed', startedAt: NOW + 3200, endedAt: NOW + 3300 });
    seedEvent(store, 'task-c', { type: 'tool_call', runId: 'rC1', title: 'write_file', detail: '写入失败：磁盘只读', status: 'failed', startedAt: NOW + 3400, endedAt: NOW + 3500, payload: { tool: 'write_file' } });
    seedEvent(store, 'task-c', { type: 'command_run', runId: 'rC1', title: 'exec_command', detail: 'exit 0', status: 'done', startedAt: NOW + 3600, endedAt: NOW + 3700, payload: { tool: 'exec_command' } });
    seedApproval(store, 'task-c', 'apC', { runId: 'rC0', title: '删除旧文件', status: 'denied', createdAt: NOW + 1300, decidedAt: NOW + 1350 });
    seedReceipt(store, 'task-c', 'rcC-old', { status: 'verified', createdAt: NOW + 4000 });
    seedReceipt(store, 'task-c', 'rcC-new', { status: 'failed', reason: 'npm test failed', createdAt: NOW + 5500 });

    // D：paused(manual) → pausedTasks；无失败
    seedTask(store, 'task-d', { title: '任务 D', updatedAt: NOW + 5500 });
    store.upsertTaskPlan(mkPlan('task-d', { status: 'paused', pauseKind: 'manual', pauseReason: '用户暂停', error: null, createdAt: NOW + 1000, updatedAt: NOW + 5500 }));
    store.insertTaskRun(mkRun('task-d', 'rD1', { status: 'completed', startedAt: NOW + 2000, finishedAt: NOW + 3000 }));

    // E：paused(budget) 且带失败归因 → failedTasks + failureBuckets.budget_exceeded；最新回执 inconclusive；缓存全命中；等待恢复 200ms
    seedTask(store, 'task-e', { title: '任务 E', updatedAt: NOW + 5000 });
    store.upsertTaskPlan(mkPlan('task-e', { status: 'paused', pauseKind: 'budget', pauseReason: '任务预算已触发：Token 预算用尽', error: null, createdAt: NOW + 1000, updatedAt: NOW + 5000 }));
    store.insertTaskRun(mkRun('task-e', 'rE1', { status: 'failed', startedAt: NOW + 2000, finishedAt: NOW + 4500, error: '任务预算已触发：Token 预算用尽' }));
    seedUsage(store, 'task-e', 'uE', { promptTokens: 50, completionTokens: 0, totalTokens: 50, cachedTokens: 50, costUsd: 0.01, createdAt: NOW + 2500 });
    const wE = store.beginRateLimitWait({ sessionId: 'task-e', runId: 'rE1', taskId: 'task-e', providerKey: 'p|e', attempt: 0, reason: '429', startedAt: NOW + 3000, resumeAt: NOW + 3100 });
    store.endRateLimitWait(wE, NOW + 3200, 'resumed'); // 200ms
    seedReceipt(store, 'task-e', 'rcE-old', { status: 'failed', reason: 'first', createdAt: NOW + 4500 });
    seedReceipt(store, 'task-e', 'rcE-inc', { status: 'inconclusive', createdAt: NOW + 5200 });

    // F：failed(quota_exhausted)；无 usage / 无回执 / 无等待
    seedTask(store, 'task-f', { title: '任务 F', updatedAt: NOW + 4500 });
    store.upsertTaskPlan(mkPlan('task-f', { status: 'failed', pauseKind: 'step_failed', pauseReason: null, error: null, createdAt: NOW + 1000, updatedAt: NOW + 4500 }));
    store.insertTaskRun(mkRun('task-f', 'rF1', { status: 'failed', startedAt: NOW + 2000, finishedAt: NOW + 4000, error: 'HTTP 429 Too Many Requests: insufficient quota' }));

    // G：failed(receipt_failed)；pauseKind review_failed + 最新回执 failed
    seedTask(store, 'task-g', { title: '任务 G', updatedAt: NOW + 4000 });
    store.upsertTaskPlan(mkPlan('task-g', { status: 'failed', pauseKind: 'review_failed', pauseReason: '机器验证连续 2 次未通过：npm test failed', error: '回执失败', createdAt: NOW + 1000, updatedAt: NOW + 4000 }));
    store.insertTaskRun(mkRun('task-g', 'rG1', { status: 'failed', startedAt: NOW + 2000, finishedAt: NOW + 3000, error: '' }));
    seedReceipt(store, 'task-g', 'rcG-new', { status: 'failed', reason: 'npm test failed', createdAt: NOW + 3500 });
  }

  test('多任务汇总：totals 互斥计数、failureBuckets 排序、cacheHitRate、最新回执状态计数、任务行字段', () => {
    const store = freshStore('overview');
    seedReliabilityFixture(store);
    const now = NOW + 100000;
    const overview = buildReliabilityOverview(store, { now });

    expect(overview.generatedAt).toBe(now);
    expect(overview.limit).toBe(50);
    expect(overview.totalTasks).toBe(7); // chat-x 不是任务会话
    expect(overview.tasks.map((t) => t.taskId)).toEqual(['task-a', 'task-b', 'task-c', 'task-d', 'task-e', 'task-f', 'task-g']);
    expect(overview.tasks.some((t) => t.taskId === 'chat-x')).toBe(false);
    for (let i = 1; i < overview.tasks.length; i += 1) {
      expect(overview.tasks[i - 1].updatedAt).toBeGreaterThanOrEqual(overview.tasks[i].updatedAt);
    }

    // 任务行
    const row = (id: string) => {
      const found = overview.tasks.find((t) => t.taskId === id);
      if (!found) throw new Error(`row not found: ${id}`);
      return found;
    };

    expect(row('task-a')).toMatchObject({
      title: '任务 A', outcome: 'delivered', failureKind: null,
      runs: 3, runsFailed: 1, modelCalls: 1,
      totalTokens: 120, cachedTokens: 50, cacheHitRate: 0.5,
      rateLimitWaits: 1, rateLimitWaitMs: 1000,
      pendingApprovals: 0, receiptStatus: 'verified', updatedAt: NOW + 7000,
    });
    expect(row('task-a').costUsd).toBeCloseTo(0.1, 10);

    expect(row('task-b')).toMatchObject({
      title: '任务 B', outcome: 'active', failureKind: null,
      runs: 1, runsFailed: 0, modelCalls: 1,
      totalTokens: 330, cachedTokens: 150, cacheHitRate: 0.5,
      rateLimitWaits: 1, rateLimitWaitMs: 91000, // 开放等待：now - (NOW+9000)
      pendingApprovals: 1, receiptStatus: null, updatedAt: NOW + 6500,
    });
    expect(row('task-b').costUsd).toBeCloseTo(0.05, 10);

    expect(row('task-c')).toMatchObject({
      title: '任务 C', outcome: 'failed', failureKind: 'loop_detected',
      runs: 2, runsFailed: 1, modelCalls: 1,
      totalTokens: 60, cachedTokens: 0, cacheHitRate: 0,
      rateLimitWaits: 1, rateLimitWaitMs: 400,
      pendingApprovals: 0, receiptStatus: 'failed', updatedAt: NOW + 6000,
    });
    expect(row('task-c').costUsd).toBeCloseTo(0.02, 10);

    expect(row('task-d')).toMatchObject({
      title: '任务 D', outcome: 'paused', failureKind: null,
      runs: 1, runsFailed: 0, modelCalls: 0, totalTokens: 0, cachedTokens: 0, cacheHitRate: null,
      rateLimitWaits: 0, rateLimitWaitMs: 0, pendingApprovals: 0, receiptStatus: null, updatedAt: NOW + 5500,
    });

    expect(row('task-e')).toMatchObject({
      title: '任务 E', outcome: 'paused', failureKind: 'budget_exceeded',
      runs: 1, runsFailed: 1, modelCalls: 1,
      totalTokens: 50, cachedTokens: 50, cacheHitRate: 1,
      rateLimitWaits: 1, rateLimitWaitMs: 200, pendingApprovals: 0, receiptStatus: 'inconclusive', updatedAt: NOW + 5000,
    });

    expect(row('task-f')).toMatchObject({
      title: '任务 F', outcome: 'failed', failureKind: 'quota_exhausted',
      runs: 1, runsFailed: 1, modelCalls: 0, totalTokens: 0, cachedTokens: 0, cacheHitRate: null,
      rateLimitWaits: 0, rateLimitWaitMs: 0, pendingApprovals: 0, receiptStatus: null, updatedAt: NOW + 4500,
    });

    expect(row('task-g')).toMatchObject({
      title: '任务 G', outcome: 'failed', failureKind: 'receipt_failed',
      runs: 1, runsFailed: 1, modelCalls: 0, pendingApprovals: 0, receiptStatus: 'failed', updatedAt: NOW + 4000,
    });

    // totals
    expect(overview.totals).toMatchObject({
      tasks: 7,
      delivered: 1, // A
      failedTasks: 4, // C、E（暂停但带失败归因）、F、G
      pausedTasks: 1, // D
      activeTasks: 1, // B
      otherTasks: 0,
      runs: 10, // A:3, B:1, C:2, D:1, E:1, F:1, G:1
      runsCompleted: 4, // A:2, C:rC0, D:1
      runsFailed: 5, // A:1（历史）, C:1, E:1, F:1, G:1
      runsStopped: 0,
      modelCalls: 4, // A、B、C、E
      promptTokens: 500, // 100+300+50+50
      completionTokens: 60, // 20+30+10+0
      cachedTokens: 250, // 50+150+0+50
      cacheHitRate: 0.5,
      toolCalls: 4, // B: tool_call+command_run；C: tool_call+command_run
      toolFailures: 1, // C 的 write_file tool_call failed（command_run 成功）
      rateLimitWaits: 4,
      rateLimitWaitMs: 92600, // 1000+91000+400+200
      rateLimitRecovered: 2, // A resumed、E resumed（C interrupted、B 开放不计）
      approvalsPending: 1, // B
      approvalsDenied: 1, // C
      receiptsVerified: 1, // A 最新 verified（旧 failed 不计）
      receiptsFailed: 2, // C 最新 failed、G 最新 failed（E 最新 inconclusive；A 旧 failed 不计）
      receiptsInconclusive: 1, // E 最新 inconclusive
    });
    expect(overview.totals.costUsd).toBeCloseTo(0.18, 10);
    // 互斥分类合计等于 tasks
    expect(
      overview.totals.delivered + overview.totals.failedTasks + overview.totals.pausedTasks + overview.totals.activeTasks + overview.totals.otherTasks,
    ).toBe(overview.totals.tasks);
    // 行求和
    const sum = (pick: (r: (typeof overview.tasks)[number]) => number) => overview.tasks.reduce((acc, r) => acc + pick(r), 0);
    expect(sum((r) => r.runs)).toBe(overview.totals.runs);
    expect(sum((r) => r.runsFailed)).toBe(overview.totals.runsFailed);
    expect(sum((r) => r.modelCalls)).toBe(overview.totals.modelCalls);
    expect(sum((r) => r.totalTokens)).toBe(overview.totals.promptTokens + overview.totals.completionTokens);
    expect(sum((r) => r.cachedTokens)).toBe(overview.totals.cachedTokens);
    expect(sum((r) => r.rateLimitWaits)).toBe(overview.totals.rateLimitWaits);
    expect(sum((r) => r.rateLimitWaitMs)).toBe(overview.totals.rateLimitWaitMs);
    expect(sum((r) => r.pendingApprovals)).toBe(overview.totals.approvalsPending);
    expect(overview.tasks.filter((r) => r.receiptStatus === 'verified')).toHaveLength(overview.totals.receiptsVerified);
    expect(overview.tasks.filter((r) => r.receiptStatus === 'failed')).toHaveLength(overview.totals.receiptsFailed);
    expect(overview.tasks.filter((r) => r.receiptStatus === 'inconclusive')).toHaveLength(overview.totals.receiptsInconclusive);

    // failureBuckets：count 降序、相同 count 按 kind 字典序；只按最终 failureKind 计数（历史失败 run 不计）
    // 四个最终失败任务各命中一个不同的 kind，count 均为 1，按 kind 字典序排列
    expect(overview.failureBuckets).toEqual([
      { kind: 'budget_exceeded', label: TRACE_FAILURE_LABELS.budget_exceeded, count: 1 },
      { kind: 'loop_detected', label: TRACE_FAILURE_LABELS.loop_detected, count: 1 },
      { kind: 'quota_exhausted', label: TRACE_FAILURE_LABELS.quota_exhausted, count: 1 },
      { kind: 'receipt_failed', label: TRACE_FAILURE_LABELS.receipt_failed, count: 1 },
    ]);
    expect(overview.failureBuckets.reduce((acc, b) => acc + b.count, 0)).toBe(overview.totals.failedTasks);
    expect(sum((r) => r.runsFailed)).toBeGreaterThan(overview.totals.failedTasks); // A 的历史失败 run 不进入 buckets
  });

  test('limit 钳制到 1..200（默认 50），窗口截断后 totalTasks 仍为全部任务数', () => {
    const store = freshStore('overview-limits');
    seedReliabilityFixture(store);
    const now = NOW + 100000;

    const one = buildReliabilityOverview(store, { now, limit: 1 });
    expect(one.limit).toBe(1);
    expect(one.totalTasks).toBe(7);
    expect(one.tasks.map((t) => t.taskId)).toEqual(['task-a']);
    expect(one.totals.tasks).toBe(1);
    expect(one.totals.delivered).toBe(1);
    expect(one.failureBuckets).toEqual([]); // 窗口内只有 delivered 任务
    expect(one.totals.cacheHitRate).toBe(0.5);
    expect(one.totals.receiptsVerified).toBe(1);

    const two = buildReliabilityOverview(store, { now, limit: 2 });
    expect(two.tasks.map((t) => t.taskId)).toEqual(['task-a', 'task-b']);
    expect(two.totalTasks).toBe(7);
    expect(two.totals).toMatchObject({ tasks: 2, delivered: 1, activeTasks: 1, failedTasks: 0, pausedTasks: 0, receiptsVerified: 1, receiptsFailed: 0, rateLimitRecovered: 1 });
    expect(two.totals.cacheHitRate).toBeCloseTo(200 / 400, 10);

    const zero = buildReliabilityOverview(store, { now, limit: 0 });
    expect(zero.limit).toBe(1);
    expect(zero.tasks).toHaveLength(1);

    const negative = buildReliabilityOverview(store, { now, limit: -3 });
    expect(negative.limit).toBe(1);
    expect(negative.tasks).toHaveLength(1);

    const nan = buildReliabilityOverview(store, { now, limit: Number.NaN });
    expect(nan.limit).toBe(50);
    expect(nan.tasks).toHaveLength(7);

    const fallback = buildReliabilityOverview(store, { now });
    expect(fallback.limit).toBe(50);
    expect(fallback.tasks).toHaveLength(7);

    const big = buildReliabilityOverview(store, { now, limit: 9999 });
    expect(big.limit).toBe(200);
    expect(big.tasks).toHaveLength(7);
    expect(big.totalTasks).toBe(7);
    expect(big.failureBuckets).toEqual(buildReliabilityOverview(store, { now }).failureBuckets);

    const four = buildReliabilityOverview(store, { now, limit: 4 });
    expect(four.tasks.map((t) => t.taskId)).toEqual(['task-a', 'task-b', 'task-c', 'task-d']);
    expect(four.totals).toMatchObject({ tasks: 4, delivered: 1, failedTasks: 1, pausedTasks: 1, activeTasks: 1, otherTasks: 0 });
    expect(four.failureBuckets).toEqual([{ kind: 'loop_detected', label: TRACE_FAILURE_LABELS.loop_detected, count: 1 }]);
  });

  test('空库：totals 全 0、cacheHitRate=null、failureBuckets=[]、totalTasks=0', () => {
    const store = freshStore('overview-empty');
    seedTask(store, 'only-chat', { kind: 'chat', title: '对话', taskStatus: null });
    const overview = buildReliabilityOverview(store, { now: NOW });
    expect(overview.tasks).toEqual([]);
    expect(overview.failureBuckets).toEqual([]);
    expect(overview.totalTasks).toBe(0);
    expect(overview.limit).toBe(50);
    expect(overview.totals).toMatchObject({
      tasks: 0, delivered: 0, failedTasks: 0, pausedTasks: 0, activeTasks: 0, otherTasks: 0,
      runs: 0, runsCompleted: 0, runsFailed: 0, runsStopped: 0,
      modelCalls: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, cacheHitRate: null, costUsd: 0,
      toolCalls: 0, toolFailures: 0,
      rateLimitWaits: 0, rateLimitWaitMs: 0, rateLimitRecovered: 0,
      approvalsPending: 0, approvalsDenied: 0,
      receiptsVerified: 0, receiptsFailed: 0, receiptsInconclusive: 0,
    });
  });
});

// ─────────────────────────── 7. HTTP 路由集成 ───────────────────────────

describe('HTTP 路由', () => {
  let srv: RunningWebServer;

  beforeAll(async () => {
    seq += 1;
    srv = await startWebServer({ port: 0, host: '127.0.0.1', dataDir: path.join(tmpBase, `srv-${seq}`), apiOnly: true });
    const store = srv.store;

    seedTask(store, 'http-task-1', { title: 'HTTP 任务一', taskStatus: 'executing', updatedAt: NOW + 5000 });
    store.upsertTaskPlan(mkPlan('http-task-1', { status: 'executing', summary: '接口契约', createdAt: NOW + 1000, updatedAt: NOW + 5000 }));
    store.insertTaskRun(mkRun('http-task-1', 'hr-1', { status: 'completed', startedAt: NOW + 1100, finishedAt: NOW + 2000 }));
    seedEvent(store, 'http-task-1', { type: 'tool_call', runId: 'hr-1', title: 'read_file', detail: '读取 src/a.ts', status: 'done', startedAt: NOW + 1200, endedAt: NOW + 1300, payload: { tool: 'read_file' } });
    seedUsage(store, 'http-task-1', 'hu-1', { runId: 'hr-1', promptTokens: 10, completionTokens: 5, totalTokens: 15, cachedTokens: 2, costUsd: 0.001, createdAt: NOW + 1400 });
    seedApproval(store, 'http-task-1', 'hap-1', { runId: 'hr-1', status: 'pending', title: '推送代码', actionKey: 'publish:git-push', createdAt: NOW + 1500, decidedAt: null });
    seedReceipt(store, 'http-task-1', 'hrc-1', { status: 'verified', createdAt: NOW + 1600 });

    seedTask(store, 'http-task-2', { title: 'HTTP 任务二', taskStatus: 'done', updatedAt: NOW + 4000 });
    store.upsertTaskPlan(mkPlan('http-task-2', { status: 'completed', acceptedAt: NOW + 3900, createdAt: NOW + 2000, updatedAt: NOW + 3900 }));
    seedTask(store, 'http-chat-1', { kind: 'chat', title: '普通对话', taskStatus: null, updatedAt: NOW + 9000, lastMessageAt: NOW + 9000 });
  });

  afterAll(async () => {
    try {
      await srv.close();
    } catch {
      /* already closed */
    }
  });

  async function getJson(urlPath: string): Promise<{ status: number; body: any }> {
    const res = await fetch(`${srv.url}${urlPath}`);
    const text = await res.text();
    let body: any = null;
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
    return { status: res.status, body };
  }

  test('GET /api/traces/:taskId 返回 200 与完整 TaskTrace', async () => {
    const { status, body } = await getJson('/api/traces/http-task-1');
    expect(status).toBe(200);
    expect(body.taskId).toBe('http-task-1');
    expect(body.title).toBe('HTTP 任务一');
    expect(body.outcome).toBe('active');
    expect(body.failureKind).toBeNull();
    expect(body.failureSummary).toBeNull();
    expect(body.plan).toMatchObject({ status: 'executing', summary: '接口契约' });
    expect(body.receipt).toMatchObject({ id: 'hrc-1', status: 'verified' });
    expect(Array.isArray(body.spans)).toBe(true);
    expect(body.spans.map((s: TraceSpan) => s.kind).sort()).toEqual(['approval', 'model', 'run', 'tool']);
    expect(body.spans.find((s: TraceSpan) => s.kind === 'approval')).toMatchObject({ status: 'waiting', name: 'publish:git-push' });
    expect(body.spans.find((s: TraceSpan) => s.kind === 'run')).toMatchObject({ status: 'ok', title: '执行 · agent-1' });
    expect(body.spans.find((s: TraceSpan) => s.kind === 'model')).toMatchObject({ title: 'deepseek / deepseek-chat', endedAt: null });
    expect(body.spans.find((s: TraceSpan) => s.kind === 'tool')).toMatchObject({ name: 'read_file', status: 'ok' });
    expect(body.stats).toMatchObject({
      runs: 1, runsCompleted: 1, runsFailed: 0, runsStopped: 0,
      modelCalls: 1, promptTokens: 10, completionTokens: 5, cachedTokens: 2, cacheHitRate: 0.2,
      toolCalls: 1, toolFailures: 0,
      rateLimitWaits: 0, rateLimitWaitMs: 0, rateLimitRecovered: 0,
      approvals: 1, approvalsPending: 1, approvalsDenied: 0,
      receipts: 1, receiptFailed: 0,
      spansTotal: 4, spansTruncated: false,
    });
    expect(body.failures).toEqual([]);
    expect(body.startedAt).toBe(NOW + 1000);
    expect(body.endedAt).toBeNull();
    expect(body.durationMs).toBeNull();
    expect(typeof body.generatedAt).toBe('number');
  });

  test('GET /api/traces/:taskId 对不存在任务与非任务会话返回 404 JSON', async () => {
    const missing = await getJson('/api/traces/does-not-exist');
    expect(missing.status).toBe(404);
    expect(typeof missing.body.error).toBe('string');
    expect(missing.body.error.length).toBeGreaterThan(0);

    const chat = await getJson('/api/traces/http-chat-1');
    expect(chat.status).toBe(404);
    expect(typeof chat.body.error).toBe('string');

    // 不存在的 /api 路由仍是 404（未被 trace 路由吞掉）
    const other = await getJson('/api/definitely-not-a-route');
    expect(other.status).toBe(404);
  });

  test('GET /api/reliability/overview：limit 生效并钳制，非任务不进入列表，totalTasks 为全部任务数', async () => {
    const all = await getJson('/api/reliability/overview');
    expect(all.status).toBe(200);
    expect(all.body.limit).toBe(50);
    expect(all.body.totalTasks).toBe(srv.store.listTaskSessionRows().length);
    expect(all.body.totalTasks).toBeGreaterThanOrEqual(2);
    expect(all.body.tasks.map((t: any) => t.taskId)).toEqual(['http-task-1', 'http-task-2']);
    expect(all.body.tasks.some((t: any) => t.taskId === 'http-chat-1')).toBe(false);
    expect(all.body.totals).toMatchObject({ tasks: 2, delivered: 1, activeTasks: 1, failedTasks: 0, pausedTasks: 0, otherTasks: 0 });
    expect(all.body.tasks[0]).toMatchObject({ taskId: 'http-task-1', outcome: 'active', pendingApprovals: 1, receiptStatus: 'verified', modelCalls: 1, totalTokens: 15, cachedTokens: 2, cacheHitRate: 0.2, updatedAt: NOW + 5000 });
    expect(all.body.tasks[1]).toMatchObject({ taskId: 'http-task-2', outcome: 'delivered', pendingApprovals: 0, receiptStatus: null, updatedAt: NOW + 4000 });
    expect(all.body.failureBuckets).toEqual([]);

    const one = await getJson('/api/reliability/overview?limit=1');
    expect(one.status).toBe(200);
    expect(one.body.limit).toBe(1);
    expect(one.body.totalTasks).toBe(all.body.totalTasks);
    expect(one.body.tasks).toHaveLength(1);
    expect(one.body.tasks[0].taskId).toBe('http-task-1');
    expect(one.body.totals.tasks).toBe(1);

    for (const [query, expectedLimit] of [['?limit=0', 1], ['?limit=-5', 1], ['?limit=999', 200], ['?limit=abc', 50], ['?limit=', 50]] as const) {
      const res = await getJson(`/api/reliability/overview${query}`);
      expect(res.status).toBe(200);
      expect(res.body.limit).toBe(expectedLimit);
      expect(res.body.tasks.map((t: any) => t.taskId)).toEqual(
        expectedLimit === 1 ? ['http-task-1'] : ['http-task-1', 'http-task-2']
      );
    }
  });

  test('trace 与 overview 的 HTTP 结果与直接调用构建函数一致', async () => {
    const viaHttp = await getJson('/api/traces/http-task-1');
    const direct = buildTaskTrace(srv.store, 'http-task-1', { now: viaHttp.body.generatedAt });
    expect(viaHttp.body).toEqual(JSON.parse(JSON.stringify(direct)));

    const overviewHttp = await getJson('/api/reliability/overview?limit=2');
    const overviewDirect = buildReliabilityOverview(srv.store, { now: overviewHttp.body.generatedAt, limit: 2 });
    expect(overviewHttp.body).toEqual(JSON.parse(JSON.stringify(overviewDirect)));
  });
});
