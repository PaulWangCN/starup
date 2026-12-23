/**
 * 2.6 夜航 / 无人值守权限守卫单测（不访问外网、不调用真实大模型）。
 * 覆盖：默认守卫与归一化、纯函数真值表、夜航任务 askFallback 校验与持久化、
 *       runner 在夜航任务上的拒绝/放行/审计、非夜航与已终结任务的人工审批、
 *       会话授权优先、shutdown 落库 cancelled、启动清理过期审批、HTTP API 读写。
 */
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { WebStore } from '../store';
import { WebRunner } from '../runner';
import { McpManager } from '../mcp';
import { NightShiftService } from '../nightShift';
import { createWebApp } from '../app';
import {
  DEFAULT_NIGHT_GUARD_POLICY,
  NIGHT_JOB_ASK_FALLBACKS,
  loadNightGuardPolicy,
  loadPolicy,
  normalizeAskFallback,
  normalizeNightGuardPolicy,
  resolveUnattendedAsk,
  saveNightGuardPolicy,
  savePolicy,
} from '../policy';
import type { ApprovalRequest, NightJob, NightJobAskFallback, NightJobStatus, SessionRow } from '../types';

function sessionRow(id: string, kind: SessionRow['kind'], cwd: string, parentTaskId: string | null = null): SessionRow {
  const now = Date.now();
  return {
    id,
    kind,
    title: `守卫单测-${id}`,
    description: '',
    workspaceId: 'ws-test',
    workspacePath: cwd,
    agentId: 'builtin-assistant',
    agentName: '总控助手',
    agentIcon: 'assistant',
    agentColor: '#000',
    cwd,
    isolation: false,
    gitMode: 'direct',
    branch: null,
    baseBranch: null,
    worktreeId: null,
    modelConfigId: null,
    modelId: null,
    taskStatus: kind === 'task' ? 'discussion' : null,
    taskOrder: null,
    statusChangedAt: null,
    boardId: null,
    autoFlow: false,
    parentTaskId,
    planStepId: null,
    budgetMaxCostUsd: 0,
    budgetMaxTokens: 0,
    budgetMaxWallMinutes: 0,
    archivedAt: null,
    createdAt: now,
    updatedAt: now,
    lastMessageAt: now,
  };
}

async function waitFor(cond: () => boolean, timeoutMs = 3000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor 超时');
    await new Promise((r) => setTimeout(r, 10));
  }
}

function freshStore(): { tmp: string; store: WebStore; cwd: string } {
  const tmp = fs.mkdtempSync(path.join(process.env.STARUP_TEST_TMP || os.tmpdir(), 'starup-guard-'));
  const cwd = path.join(tmp, 'work');
  fs.mkdirSync(cwd, { recursive: true });
  process.env.STARUP_DEFAULT_WORKSPACE_ROOT = path.join(tmp, 'default-workspace');
  const store = new WebStore(path.join(tmp, 'data'));
  return { tmp, store, cwd };
}

function cleanup(tmp: string, store: WebStore): void {
  try {
    store.close();
  } catch {
    /* ignore */
  }
  delete process.env.STARUP_DEFAULT_WORKSPACE_ROOT;
  fs.rmSync(tmp, { recursive: true, force: true });
}

describe('2.6 夜航无人值守权限守卫 — 策略与配置', () => {
  let tmp = '';
  let store: WebStore;

  beforeEach(() => {
    const f = freshStore();
    tmp = f.tmp;
    store = f.store;
  });

  afterEach(() => cleanup(tmp, store));

  test('默认全局守卫为 deny；只接受 deny/allow；读写持久化', () => {
    expect(DEFAULT_NIGHT_GUARD_POLICY.onAsk).toBe('deny');
    expect(loadNightGuardPolicy(store)).toEqual({ onAsk: 'deny' });
    expect(NIGHT_JOB_ASK_FALLBACKS).toEqual(['inherit', 'deny', 'allow']);
    expect(normalizeAskFallback('inherit')).toBe('inherit');
    expect(normalizeAskFallback('allow')).toBe('allow');
    expect(normalizeAskFallback('bogus')).toBeNull();
    expect(normalizeAskFallback(undefined)).toBeNull();
    expect(normalizeNightGuardPolicy({ onAsk: 'allow' })).toEqual({ onAsk: 'allow' });
    expect(normalizeNightGuardPolicy({ onAsk: 'maybe' })).toEqual({ onAsk: 'deny' });
    expect(normalizeNightGuardPolicy(null)).toEqual({ onAsk: 'deny' });

    expect(saveNightGuardPolicy(store, { onAsk: 'allow' })).toEqual({ onAsk: 'allow' });
    expect(loadNightGuardPolicy(store)).toEqual({ onAsk: 'allow' });
    // 非法值不允许把守卫静默放宽：回落为 deny
    expect(saveNightGuardPolicy(store, { onAsk: 'bogus' })).toEqual({ onAsk: 'deny' });
    expect(loadNightGuardPolicy(store)).toEqual({ onAsk: 'deny' });
    // 损坏的设置 JSON 同样回落默认
    store.setSetting('night_guard_policy', '{not-json');
    expect(loadNightGuardPolicy(store)).toEqual({ onAsk: 'deny' });
  });

  test('resolveUnattendedAsk 只接管未授权的 ask，任务策略优先于全局', () => {
    const deny = { onAsk: 'deny' as const };
    const allow = { onAsk: 'allow' as const };
    // 非无人值守（白天）、已获会话授权、auto/deny 一律不改写
    expect(resolveUnattendedAsk({ effect: 'ask', granted: false, unattended: false, guard: deny })).toEqual({ apply: false });
    expect(resolveUnattendedAsk({ effect: 'ask', granted: true, unattended: true, guard: deny })).toEqual({ apply: false });
    expect(resolveUnattendedAsk({ effect: 'auto', granted: false, unattended: true, guard: deny })).toEqual({ apply: false });
    expect(resolveUnattendedAsk({ effect: 'deny', granted: false, unattended: true, guard: allow })).toEqual({ apply: false });
    // 全局默认拒绝
    expect(resolveUnattendedAsk({ effect: 'ask', granted: false, unattended: true, guard: deny })).toEqual({
      apply: true,
      effect: 'deny',
      source: 'global',
      configured: 'deny',
    });
    // 全局放行，但任务没覆盖（inherit / 缺省）→ 跟随全局
    expect(resolveUnattendedAsk({ effect: 'ask', granted: false, unattended: true, guard: allow, jobFallback: 'inherit' })).toEqual({
      apply: true,
      effect: 'auto',
      source: 'global',
      configured: 'allow',
    });
    expect(resolveUnattendedAsk({ effect: 'ask', granted: false, unattended: true, guard: allow })).toEqual({
      apply: true,
      effect: 'auto',
      source: 'global',
      configured: 'allow',
    });
    // 任务级覆盖全局：任务 deny 挡住全局 allow，任务 allow 放宽全局 deny
    expect(resolveUnattendedAsk({ effect: 'ask', granted: false, unattended: true, guard: allow, jobFallback: 'deny' })).toEqual({
      apply: true,
      effect: 'deny',
      source: 'job',
      configured: 'deny',
    });
    expect(resolveUnattendedAsk({ effect: 'ask', granted: false, unattended: true, guard: deny, jobFallback: 'allow' })).toEqual({
      apply: true,
      effect: 'auto',
      source: 'job',
      configured: 'allow',
    });
  });
});

describe('2.6 夜航无人值守权限守卫 — 夜航任务策略', () => {
  let tmp = '';
  let store: WebStore;

  beforeEach(() => {
    const f = freshStore();
    tmp = f.tmp;
    store = f.store;
  });

  afterEach(() => cleanup(tmp, store));

  function harness() {
    const wf: any = { phase: 'clarifying', running: true, plan: null };
    const runner = { createTask: jest.fn(async () => ({ task: { id: 'task-1' }, runId: 'run-1' })) };
    const orch: any = {
      getWorkflow: jest.fn(() => wf),
      approvePlan: jest.fn(),
      start: jest.fn(),
      cancel: jest.fn(),
    };
    const svc = new NightShiftService(store, runner as any, orch, () => undefined, 60000);
    svc.start(false);
    return { wf, runner, orch, svc };
  }

  test('askFallback 默认 inherit，可创建/编辑；非法值与已开始任务被拒', async () => {
    const h = harness();
    const def = h.svc.createJob({ title: '默认策略', prompt: '整理文档', scheduledFor: Date.now() + 60_000 });
    expect(def.askFallback).toBe('inherit');
    expect(store.getNightJob(def.id)!.askFallback).toBe('inherit');

    const allow = h.svc.createJob({ title: '显式放行', prompt: '整理文档', scheduledFor: Date.now() + 60_000, askFallback: 'allow' });
    expect(allow.askFallback).toBe('allow');

    expect(() =>
      h.svc.createJob({ title: '非法策略', prompt: '整理文档', scheduledFor: Date.now() + 60_000, askFallback: 'always' as any })
    ).toThrow(/askFallback/);

    // 排队中可编辑并持久化
    const patched = h.svc.updateJob(def.id, { askFallback: 'deny' });
    expect(patched.askFallback).toBe('deny');
    expect(store.getNightJob(def.id)!.askFallback).toBe('deny');
    expect(() => h.svc.updateJob(def.id, { askFallback: 'nope' as any })).toThrow(/askFallback/);
    expect(store.getNightJob(def.id)!.askFallback).toBe('deny');

    // 旧库升级路径：缺列时 ensureColumn 补列，旧行默认 inherit
    // （直接断言新建库列与默认值；旧库兼容由 store 的 ensureColumn 机制保证）
    const cols = (store as any).db.prepare('PRAGMA table_info(night_jobs)').all() as Array<{ name: string; dflt_value: string }>;
    const col = cols.find((c) => c.name === 'ask_fallback');
    expect(col).toBeTruthy();
    expect(String(col!.dflt_value)).toContain('inherit');

    // 到点开工后进入 running，不再允许修改策略
    const due = h.svc.createJob({ title: '到点任务', prompt: '跑测试', scheduledFor: Date.now() - 1000, askFallback: 'allow' });
    await h.svc.tick(Date.now() + 1000);
    const running = store.getNightJob(due.id)!;
    expect(running.status).toBe('running');
    expect(running.taskId).toBe('task-1');
    expect(() => h.svc.updateJob(due.id, { askFallback: 'deny' })).toThrow(/只有排队中/);
    expect(store.getNightJob(due.id)!.askFallback).toBe('allow');

    // 活跃夜航按任务可查；终结后不再命中
    expect(store.getActiveNightJobByTaskId('task-1')?.id).toBe(due.id);
    expect(store.getActiveNightJobByTaskId('no-such-task')).toBeNull();
    store.updateNightJob(due.id, { status: 'completed', finishedAt: Date.now() });
    expect(store.getActiveNightJobByTaskId('task-1')).toBeNull();
  });
});

describe('2.6 夜航无人值守权限守卫 — runner 集成', () => {
  let tmp = '';
  let cwd = '';
  let store: WebStore;
  let runner: WebRunner;

  beforeEach(() => {
    const f = freshStore();
    tmp = f.tmp;
    cwd = f.cwd;
    store = f.store;
    runner = new WebRunner(store, {} as any, () => undefined);
  });

  afterEach(() => cleanup(tmp, store));

  function toolset(): any {
    return { defs: [], mcpMap: new Map(), skills: [], workflow: null, memory: null };
  }

  function callWrite(row: SessionRow, relPath: string, content = 'guard test') {
    return (runner as any).executeOneTool(
      row,
      { id: `tc-${Date.now()}-${Math.random()}`, name: 'write_file', arguments: '' },
      JSON.stringify({ path: relPath, content }),
      toolset(),
      new AbortController().signal
    ) as Promise<{ success: boolean; result?: string; error?: string }>;
  }

  function insertNightJob(taskId: string, askFallback: NightJobAskFallback, status: NightJobStatus = 'running'): NightJob {
    const now = Date.now();
    const job: NightJob = {
      id: `nj-${taskId}`,
      title: '夜航守卫单测',
      prompt: '写文件',
      workspaceId: null,
      workspaceName: null,
      agentId: null,
      scheduledFor: now,
      status,
      taskId,
      taskTitle: null,
      taskPhase: null,
      taskPhaseLabel: null,
      autoApprovePlan: true,
      askFallback,
      error: '',
      createdAt: now,
      startedAt: now,
      finishedAt: null,
    };
    store.insertNightJob(job);
    return job;
  }

  function seedTask(id = 'task-guard'): SessionRow {
    const row = sessionRow(id, 'task', cwd);
    store.createTask(row, Date.now());
    return row;
  }

  test('夜航任务遇到 ask 默认拒绝：不创建审批、不挂起、文件不落盘、写 failed tool_call（byNightGuard）', async () => {
    const task = seedTask();
    insertNightJob(task.id, 'inherit');
    savePolicy(store, { write: 'ask' });

    const result = await callWrite(task, 'blocked.txt');
    expect(result.success).toBe(false);
    expect(result.error).toContain('夜航守卫已拒绝');
    expect(result.error).not.toContain('收件箱');
    expect(fs.existsSync(path.join(cwd, 'blocked.txt'))).toBe(false);

    // 没有产生任何待处理审批
    expect(store.listApprovals({})).toHaveLength(0);
    expect(store.countPendingApprovals(task.id)).toBe(0);

    const events = store.listTaskEvents(task.id);
    const guardEvent = events.find((e) => e.type === 'tool_call' && e.payload?.byNightGuard === true);
    expect(guardEvent).toBeTruthy();
    expect(guardEvent!.status).toBe('failed');
    expect(guardEvent!.actorName).toBe('夜航守卫');
    expect(guardEvent!.title).toContain('夜航守卫拒绝');
    expect(guardEvent!.payload).toMatchObject({ tool: 'write_file', guardEffect: 'deny', guardSource: 'global' });
    expect(events.some((e) => e.type === 'approval_requested')).toBe(false);
  });

  test('全局守卫设为 allow 时先写审计事件再执行，且不产生审批', async () => {
    const task = seedTask('task-allow');
    insertNightJob(task.id, 'inherit');
    savePolicy(store, { write: 'ask' });
    saveNightGuardPolicy(store, { onAsk: 'allow' });

    const result = await callWrite(task, 'allowed-global.txt', 'hello-guard');
    expect(result.success).toBe(true);
    expect(fs.readFileSync(path.join(cwd, 'allowed-global.txt'), 'utf8')).toBe('hello-guard');
    expect(store.listApprovals({})).toHaveLength(0);

    const events = store.listTaskEvents(task.id);
    const audit = events.find((e) => e.payload?.byNightGuard === true);
    expect(audit).toBeTruthy();
    expect(audit!.type).toBe('tool_call');
    expect(audit!.status).toBe('done');
    expect(audit!.actorName).toBe('夜航守卫');
    expect(audit!.title).toContain('夜航守卫放行');
    expect(audit!.payload).toMatchObject({ tool: 'write_file', guardEffect: 'allow', guardSource: 'global', nightJobId: `nj-${task.id}` });
    // 审计事件先于真实执行写入
    const toolEvent = events.find((e) => e.payload?.tool === 'write_file' && e.payload?.byNightGuard !== true);
    expect(toolEvent).toBeTruthy();
    expect(toolEvent!.status).toBe('done');
    expect(audit!.seq).toBeLessThan(toolEvent!.seq);
  });

  test('任务级 allow 可放宽全局 deny；任务级 deny 可挡住全局 allow；step 会话按 root task 判定', async () => {
    // 1) 全局 deny + 任务 allow → 放行，审计来源为任务
    const t1 = seedTask('task-job-allow');
    insertNightJob(t1.id, 'allow');
    savePolicy(store, { write: 'ask' });
    expect(loadNightGuardPolicy(store).onAsk).toBe('deny');
    const r1 = await callWrite(t1, 'job-allow.txt');
    expect(r1.success).toBe(true);
    expect(fs.existsSync(path.join(cwd, 'job-allow.txt'))).toBe(true);
    const audit = store.listTaskEvents(t1.id).find((e) => e.payload?.byNightGuard === true);
    expect(audit!.payload).toMatchObject({ guardEffect: 'allow', guardSource: 'job' });

    // 2) 全局 allow + 任务 deny → 拒绝
    saveNightGuardPolicy(store, { onAsk: 'allow' });
    const t2 = seedTask('task-job-deny');
    insertNightJob(t2.id, 'deny');
    const r2 = await callWrite(t2, 'job-deny.txt');
    expect(r2.success).toBe(false);
    expect(r2.error).toContain('夜航守卫已拒绝');
    expect(fs.existsSync(path.join(cwd, 'job-deny.txt'))).toBe(false);
    expect(store.countPendingApprovals(t2.id)).toBe(0);

    // 3) step 会话本身不是 task，但通过 parentTaskId 命中同一夜航任务
    const step = sessionRow('step-1', 'step', cwd, t2.id);
    store.insertSession(step);
    const r3 = await callWrite(step, 'step-denied.txt');
    expect(r3.success).toBe(false);
    expect(r3.error).toContain('夜航守卫已拒绝');
    expect(fs.existsSync(path.join(cwd, 'step-denied.txt'))).toBe(false);
    const stepEvents = store.listTaskEvents(t2.id);
    expect(stepEvents.some((e) => e.type === 'tool_call' && e.payload?.byNightGuard === true && e.status === 'failed')).toBe(true);
    expect(store.listApprovals({})).toHaveLength(0);
  });

  test('非夜航任务与已终结的夜航任务仍走原有人工审批（挂起→批准/拒绝）', async () => {
    savePolicy(store, { write: 'ask' });

    // 非夜航任务：没有 NightJob，保持交互审批
    const day = seedTask('task-day');
    const dayPending = callWrite(day, 'day-approved.txt');
    await waitFor(() => store.listApprovals({ status: 'pending' }).length === 1);
    const approval = store.listApprovals({ status: 'pending' })[0];
    expect(approval.taskId).toBe(day.id);
    let settled = false;
    void dayPending.then(() => {
      settled = true;
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(settled).toBe(false);
    await runner.decideApproval(approval.id, { decision: 'approve_once', note: '' });
    const dayResult = await dayPending;
    expect(dayResult.success).toBe(true);
    expect(fs.readFileSync(path.join(cwd, 'day-approved.txt'), 'utf8')).toBe('guard test');

    // 已终结（completed）的夜航任务：守卫不再接管，仍需人工批准
    const done = seedTask('task-done');
    insertNightJob(done.id, 'deny', 'completed');
    const donePending = callWrite(done, 'done-denied.txt');
    await waitFor(() => store.listApprovals({ status: 'pending' }).length === 1);
    const approval2 = store.listApprovals({ status: 'pending' })[0];
    expect(approval2.taskId).toBe(done.id);
    await runner.decideApproval(approval2.id, { decision: 'deny', note: '白天再说' });
    const doneResult = await donePending;
    expect(doneResult.success).toBe(false);
    expect(doneResult.error).not.toContain('夜航守卫已拒绝');
    expect(doneResult.error).toContain('需要用户批准');
    expect(fs.existsSync(path.join(cwd, 'done-denied.txt'))).toBe(false);
  });

  test('会话级「始终允许」优先于守卫：已授权的动作按自动允许执行', async () => {
    savePolicy(store, { write: 'ask' });
    const task = seedTask('task-grant');

    // 先在白天交互里批准「本会话始终允许」
    const first = callWrite(task, 'first.txt');
    await waitFor(() => store.listApprovals({ status: 'pending' }).length === 1);
    await runner.decideApproval(store.listApprovals({ status: 'pending' })[0].id, { decision: 'approve_session', note: '' });
    expect((await first).success).toBe(true);

    // 之后同一任务挂上活跃夜航（全局守卫为默认 deny），已授权动作不受守卫拦截、也不写守卫审计
    insertNightJob(task.id, 'inherit');
    const second = await callWrite(task, 'second.txt');
    expect(second.success).toBe(true);
    expect(fs.readFileSync(path.join(cwd, 'second.txt'), 'utf8')).toBe('guard test');
    expect(store.countPendingApprovals(task.id)).toBe(0);
    expect(store.listTaskEvents(task.id).some((e) => e.payload?.byNightGuard === true)).toBe(false);
  });

  test('shutdown 将等待中的 pending 审批落库为 cancelled，并结束等待', async () => {
    savePolicy(store, { write: 'ask' });
    const day = seedTask('task-shutdown');
    const pending = callWrite(day, 'never.txt');
    await waitFor(() => store.listApprovals({ status: 'pending' }).length === 1);
    const approval = store.listApprovals({ status: 'pending' })[0];
    expect(approval.status).toBe('pending');

    await runner.shutdown();
    const result = await pending;
    expect(result.success).toBe(false);
    const after = store.getApproval(approval.id);
    expect(after).toBeTruthy();
    expect(after!.status).toBe('cancelled');
    expect(after!.decisionNote).toBe('服务正在关闭');
    expect(after!.decidedAt).toBeGreaterThan(0);
    expect(store.countPendingApprovals(day.id)).toBe(0);
    expect(fs.existsSync(path.join(cwd, 'never.txt'))).toBe(false);
  });
});

describe('2.6 夜航无人值守权限守卫 — 设置 API 与启动清理', () => {
  let tmp = '';
  let store: WebStore;
  let mcp: McpManager;
  let runner: WebRunner;
  let server: http.Server;
  let base = '';

  async function api(method: string, urlPath: string, body?: any): Promise<{ status: number; data: any }> {
    const res = await fetch(base + urlPath, {
      method,
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let data: any = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = text;
    }
    return { status: res.status, data };
  }

  beforeAll(async () => {
    const f = freshStore();
    tmp = f.tmp;
    store = f.store;
    // 模拟上一个进程遗留的 pending 审批，createWebApp 启动时应将其标记为 expired
    const now = Date.now();
    const stale: ApprovalRequest = {
      id: 'apr-stale-on-boot',
      taskId: 'task-stale',
      sessionId: 'task-stale',
      runId: null,
      agentName: '总控助手',
      toolName: 'write_file',
      actionKey: 'write:write_file',
      category: 'write',
      title: '修改文件：stale.txt',
      detail: '',
      target: 'stale.txt',
      effect: '会修改当前任务工作区里的文件。',
      risk: 'medium',
      status: 'pending',
      decisionNote: '',
      createdAt: now,
      decidedAt: null,
    };
    store.insertApproval(stale);
    expect(store.countPendingApprovals('task-stale')).toBe(1);

    const noop = () => undefined;
    mcp = new McpManager(store, noop);
    runner = new WebRunner(store, mcp, noop);
    const ctx = createWebApp(store, mcp, runner, { apiOnly: true });
    server = http.createServer(ctx.app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address() as any;
    base = `http://127.0.0.1:${addr.port}/api`;
  });

  afterAll(async () => {
    try {
      await mcp.shutdown();
    } catch {
      /* ignore */
    }
    try {
      await runner.shutdown();
    } catch {
      /* ignore */
    }
    await new Promise<void>((resolve) => {
      try {
        server.close(() => resolve());
        (server as any).closeAllConnections?.();
      } catch {
        resolve();
      }
    });
    cleanup(tmp, store);
  });

  test('createWebApp 启动时将遗留 pending 审批标记为 expired', () => {
    const stale = store.getApproval('apr-stale-on-boot');
    expect(stale).toBeTruthy();
    expect(stale!.status).toBe('expired');
    expect(stale!.decisionNote).toContain('过期');
    expect(stale!.decidedAt).toBeGreaterThan(0);
    expect(store.countPendingApprovals('task-stale')).toBe(0);
  });

  test('GET/PUT /api/settings 读写 nightGuardPolicy，非法值 400 且不改动已保存值', async () => {
    const initial = await api('GET', '/settings');
    expect(initial.status).toBe(200);
    expect(initial.data.nightGuardPolicy).toEqual({ onAsk: 'deny' });

    const changed = await api('PUT', '/settings', { nightGuardPolicy: { onAsk: 'allow' } });
    expect(changed.status).toBe(200);
    expect(changed.data.nightGuardPolicy).toEqual({ onAsk: 'allow' });
    expect(loadNightGuardPolicy(store)).toEqual({ onAsk: 'allow' });

    const bad = await api('PUT', '/settings', { nightGuardPolicy: { onAsk: 'maybe' } });
    expect(bad.status).toBe(400);
    expect(loadNightGuardPolicy(store)).toEqual({ onAsk: 'allow' });
    expect((await api('PUT', '/settings', { nightGuardPolicy: null })).status).toBe(400);
    expect(loadNightGuardPolicy(store)).toEqual({ onAsk: 'allow' });

    // 其他设置更新不会重置守卫
    const other = await api('PUT', '/settings', { planApprovalDefault: 'always' });
    expect(other.status).toBe(200);
    expect(other.data.nightGuardPolicy).toEqual({ onAsk: 'allow' });

    const back = await api('PUT', '/settings', { nightGuardPolicy: { onAsk: 'deny' } });
    expect(back.status).toBe(200);
    expect(back.data.nightGuardPolicy).toEqual({ onAsk: 'deny' });
    expect(loadNightGuardPolicy(store)).toEqual({ onAsk: 'deny' });
  });

  test('夜航 API 创建/编辑透传 askFallback：缺省 inherit，非法值 400', async () => {
    const future = Date.now() + 60 * 60 * 1000;
    const def = await api('POST', '/night-shift/jobs', { prompt: '默认跟随全局', scheduledFor: future });
    expect(def.status).toBe(201);
    expect(def.data.job.askFallback).toBe('inherit');
    const defId = def.data.job.id as string;

    const patched = await api('PATCH', `/night-shift/jobs/${defId}`, { askFallback: 'deny' });
    expect(patched.status).toBe(200);
    expect(patched.data.job.askFallback).toBe('deny');
    expect(store.getNightJob(defId)!.askFallback).toBe('deny');

    const deny = await api('POST', '/night-shift/jobs', { prompt: '显式拒绝', scheduledFor: future, askFallback: 'deny' });
    expect(deny.status).toBe(201);
    expect(deny.data.job.askFallback).toBe('deny');
    const allow = await api('POST', '/night-shift/jobs', { prompt: '显式放行', scheduledFor: future, askFallback: 'allow' });
    expect(allow.status).toBe(201);
    expect(allow.data.job.askFallback).toBe('allow');

    const badCreate = await api('POST', '/night-shift/jobs', { prompt: '非法', scheduledFor: future, askFallback: 'always' });
    expect(badCreate.status).toBe(400);
    expect(String(badCreate.data?.error || '')).toContain('askFallback');
    const badPatch = await api('PATCH', `/night-shift/jobs/${defId}`, { askFallback: 'nope' });
    expect(badPatch.status).toBe(400);
    expect(store.getNightJob(defId)!.askFallback).toBe('deny');

    const list = await api('GET', '/night-shift');
    expect(list.status).toBe(200);
    const listed = list.data.jobs.find((j: any) => j.id === defId);
    expect(listed.askFallback).toBe('deny');
  });
});
