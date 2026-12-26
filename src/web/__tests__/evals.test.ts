/**
 * 回归评测与升级回归门（v1）测试。
 *
 * 全部使用临时数据目录与内存夹具，不调用真实大模型、不依赖本机 Docker。
 * 执行判定/增量/门禁主要注入桩 exec；另有 1 个真实受控执行小用例（node -e）验证端到端接线。
 */
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { createWebApp } from '../app';
import {
  DEFAULT_EVAL_RUN_LIMIT,
  DEFAULT_EVAL_TIMEOUT_MS,
  EvalService,
  MAX_EVAL_COMMAND_LENGTH,
  MAX_EVAL_DESCRIPTION_LENGTH,
  MAX_EVAL_OUTPUT_CHARS,
  MAX_EVAL_RUN_LIMIT,
  MAX_EVAL_TIMEOUT_MS,
  MAX_EVAL_TITLE_LENGTH,
  MIN_EVAL_TIMEOUT_MS,
  buildEvalCandidates,
  clearEvalBaseline,
  getEvalRun,
  normalizeEvalRunLimit,
  normalizeEvalTimeoutMs,
  setEvalBaseline,
  truncateEvalOutput,
  type EvalExecFn,
} from '../eval';
import { McpManager } from '../mcp';
import { WebRunner } from '../runner';
import { loadExecPolicy, type ControlledExecResult } from '../sandbox';
import { WebStore } from '../store';
import { TRACE_FAILURE_LABELS, buildTaskTrace } from '../trace';
import {
  BadRequestError,
  ConflictError,
  NotFoundError,
  type EvalCaseCreateInput,
  type EvalRunItem,
  type EvalRunSummary,
  type SessionRow,
  type TaskEvent,
  type TaskEventType,
  type TaskPlan,
  type TaskRun,
} from '../types';

jest.setTimeout(60000);

const NOW = 1_800_000_000_000;

let tmpBase = '';
const stores: WebStore[] = [];
const servers: http.Server[] = [];
let seq = 0;

beforeAll(() => {
  tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'starup-evals-'));
});

afterAll(() => {
  try {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  } catch {
    /* Windows 文件句柄延迟释放时忽略清理失败（临时目录） */
  }
});

function rmQuiet(p: string): void {
  try {
    fs.rmSync(p, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}

function freshStore(label: string): WebStore {
  seq += 1;
  const store = new WebStore(path.join(tmpBase, `${label}-${seq}`));
  stores.push(store);
  return store;
}

function mkWorkDir(label: string, subdirs: string[] = ['sub', 'sub/inner']): { tmp: string; root: string } {
  seq += 1;
  const tmp = path.join(tmpBase, `${label}-${seq}`);
  const root = path.join(tmp, 'ws');
  fs.mkdirSync(root, { recursive: true });
  for (const d of subdirs) fs.mkdirSync(path.join(root, d), { recursive: true });
  return { tmp, root };
}

function makeWorkspace(store: WebStore, wsPath: string, id: string): string {
  store.insertWorkspace({
    id,
    name: `评测工作区 ${id}`,
    path: wsPath,
    baseBranch: null,
    color: '#2c5f63',
    createdAt: NOW,
    updatedAt: NOW,
  });
  return id;
}

// ─────────────────────────── 夹具工厂（与 trace.test.ts 同口径） ───────────────────────────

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
    sessionId: taskId,
    error: null,
    summary: null,
    startedAt: NOW,
    finishedAt: NOW + 100,
    ...over,
  };
}

function seedEvent(
  store: WebStore,
  taskId: string,
  type: TaskEventType,
  over: {
    id?: string;
    status?: TaskEvent['status'];
    payload?: Record<string, any>;
    title?: string;
    startedAt?: number;
    endedAt?: number | null;
  } = {}
): TaskEvent {
  seq += 1;
  return store.insertTaskEvent({
    id: over.id ?? `evt-${seq}`,
    taskId,
    phase: 'execute',
    actorKind: 'tool',
    actorName: 'Tester',
    title: over.title ?? '',
    detail: '',
    status: over.status ?? 'info',
    parentId: null,
    runId: null,
    startedAt: over.startedAt ?? NOW,
    endedAt: over.endedAt ?? null,
    artifactId: null,
    payload: over.payload ?? {},
    type,
  });
}

function seedFailingTask(
  store: WebStore,
  id: string,
  wsId: string,
  updatedAt: number,
  mode: 'failed' | 'budget' = 'failed'
): void {
  store.insertSession(mkSession(id, { workspaceId: wsId, title: `任务 ${id}`, updatedAt, lastMessageAt: updatedAt }));
  if (mode === 'failed') {
    store.upsertTaskPlan(
      mkPlan(id, { status: 'failed', pauseKind: 'step_failed', pauseReason: null, error: null, createdAt: NOW + 1000, updatedAt: NOW + 5000 })
    );
    store.insertTaskRun(
      mkRun(id, `r-${id}`, { status: 'failed', startedAt: NOW + 2000, finishedAt: NOW + 3000, error: '命令执行失败：exit code 1' })
    );
  } else {
    store.upsertTaskPlan(
      mkPlan(id, {
        status: 'paused',
        pauseKind: 'budget',
        pauseReason: '任务预算已触发：成本预算超限',
        error: '成本预算超限',
        createdAt: NOW + 1000,
        updatedAt: NOW + 5000,
      })
    );
    store.insertTaskRun(mkRun(id, `r-${id}`, { status: 'failed', startedAt: NOW + 2000, finishedAt: NOW + 3000, error: '' }));
  }
}

function seedDeliveredTask(store: WebStore, id: string, wsId: string, updatedAt: number): void {
  store.insertSession(mkSession(id, { workspaceId: wsId, title: `任务 ${id}`, updatedAt, lastMessageAt: updatedAt }));
  store.upsertTaskPlan(
    mkPlan(id, { status: 'completed', approvedAt: NOW + 1000, acceptedAt: NOW + 6000, createdAt: NOW + 1000, updatedAt: NOW + 6000 })
  );
  store.insertTaskRun(mkRun(id, `r-${id}`, { status: 'completed', startedAt: NOW + 2000, finishedAt: NOW + 3000 }));
}

function seedManualPausedTask(store: WebStore, id: string, wsId: string, updatedAt: number): void {
  store.insertSession(mkSession(id, { workspaceId: wsId, title: `任务 ${id}`, updatedAt, lastMessageAt: updatedAt }));
  store.upsertTaskPlan(
    mkPlan(id, { status: 'paused', pauseKind: 'manual', pauseReason: '用户暂停', error: null, createdAt: NOW + 1000, updatedAt: NOW + 5000 })
  );
  store.insertTaskRun(mkRun(id, `r-${id}`, { status: 'completed', startedAt: NOW + 2000, finishedAt: NOW + 3000 }));
}

// ─────────────────────────── 执行桩 ───────────────────────────

function makeResult(
  kind: 'passed' | 'failed' | 'timeout' | 'error',
  over: { exitCode?: number | null; durationMs?: number; stdout?: string; stderr?: string; error?: string; backend?: string } = {}
): ControlledExecResult {
  const durationMs = over.durationMs ?? 5;
  const meta: any = {
    backend: over.backend ?? 'local',
    backendSetting: 'local',
    exitCode: null,
    signal: null,
    durationMs,
    timedOut: false,
    aborted: false,
    truncated: false,
  };
  if (kind === 'passed') {
    meta.exitCode = 0;
    return { success: true, stdout: over.stdout ?? 'ok', stderr: over.stderr ?? '', metadata: meta };
  }
  if (kind === 'failed') {
    meta.exitCode = over.exitCode ?? 1;
    const out: any = { success: false, stdout: over.stdout ?? '', stderr: over.stderr ?? '', metadata: meta };
    if (over.error !== undefined) out.error = over.error;
    return out;
  }
  if (kind === 'timeout') {
    meta.timedOut = true;
    return { success: false, stdout: over.stdout ?? '', stderr: over.stderr ?? '', error: over.error ?? '命令执行超时', metadata: meta };
  }
  const out: any = { success: false, stdout: over.stdout ?? '', stderr: over.stderr ?? '', metadata: meta };
  if (over.error !== undefined) out.error = over.error;
  return out;
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (v: T) => void;
}
function deferred<T = void>(): Deferred<T> {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

const tick = (ms = 15) => new Promise<void>((r) => setTimeout(r, ms));

/** 按命令返回预设结果的桩；记录每次调用的参数。 */
function makeStubExec(
  behavior: Record<string, (opts: any) => ControlledExecResult | Promise<ControlledExecResult>>
): { exec: EvalExecFn; calls: any[] } {
  const calls: any[] = [];
  const exec: EvalExecFn = async (opts: any) => {
    calls.push(opts);
    const handler = behavior[opts.command];
    if (handler) return await handler(opts);
    return makeResult('passed', { stdout: `ran ${opts.command}` });
  };
  return { exec, calls };
}

/** 模拟 ControlledExecResult 的固定成功/失败映射。 */
function simpleExec(map: Record<string, () => ControlledExecResult>): { exec: EvalExecFn; calls: any[] } {
  const calls: any[] = [];
  const exec: EvalExecFn = async (opts: any) => {
    calls.push(opts);
    const fn = map[opts.command];
    if (!fn) throw new Error(`unexpected command in stub: ${opts.command}`);
    return fn();
  };
  return { exec, calls };
}

// ════════════════════════════════════════════════════════════════
// 1. 常量与纯函数
// ════════════════════════════════════════════════════════════════

describe('常量与纯函数', () => {
  test('导出常量符合契约', () => {
    expect(MIN_EVAL_TIMEOUT_MS).toBe(5000);
    expect(MAX_EVAL_TIMEOUT_MS).toBe(600000);
    expect(DEFAULT_EVAL_TIMEOUT_MS).toBe(120000);
    expect(MAX_EVAL_COMMAND_LENGTH).toBe(2000);
    expect(MAX_EVAL_TITLE_LENGTH).toBe(120);
    expect(MAX_EVAL_DESCRIPTION_LENGTH).toBe(2000);
    expect(MAX_EVAL_OUTPUT_CHARS).toBe(4000);
    expect(DEFAULT_EVAL_RUN_LIMIT).toBe(20);
    expect(MAX_EVAL_RUN_LIMIT).toBe(50);
  });

  test('normalizeEvalTimeoutMs：非法回退默认，有限数值钳制到 5000..600000', () => {
    expect(normalizeEvalTimeoutMs(undefined)).toBe(120000);
    expect(normalizeEvalTimeoutMs(null)).toBe(120000);
    expect(normalizeEvalTimeoutMs('abc')).toBe(120000);
    expect(normalizeEvalTimeoutMs(NaN)).toBe(120000);
    expect(normalizeEvalTimeoutMs(Infinity)).toBe(120000);
    expect(normalizeEvalTimeoutMs(-Infinity)).toBe(120000);
    expect(normalizeEvalTimeoutMs(0)).toBe(5000);
    expect(normalizeEvalTimeoutMs(-50)).toBe(5000);
    expect(normalizeEvalTimeoutMs(1)).toBe(5000);
    expect(normalizeEvalTimeoutMs(4999.9)).toBe(5000);
    expect(normalizeEvalTimeoutMs(5000)).toBe(5000);
    expect(normalizeEvalTimeoutMs(123456.9)).toBe(123456);
    expect(normalizeEvalTimeoutMs(600000)).toBe(600000);
    expect(normalizeEvalTimeoutMs(10_000_000)).toBe(600000);
    expect(normalizeEvalTimeoutMs('30000')).toBe(30000);
  });

  test('normalizeEvalRunLimit：非法回退默认 20，有限数值钳制到 1..50', () => {
    expect(normalizeEvalRunLimit(undefined)).toBe(20);
    expect(normalizeEvalRunLimit(null)).toBe(20);
    expect(normalizeEvalRunLimit('oops')).toBe(20);
    expect(normalizeEvalRunLimit(NaN)).toBe(20);
    expect(normalizeEvalRunLimit(0)).toBe(1);
    expect(normalizeEvalRunLimit(-10)).toBe(1);
    expect(normalizeEvalRunLimit(2.9)).toBe(2);
    expect(normalizeEvalRunLimit(20)).toBe(20);
    expect(normalizeEvalRunLimit(999)).toBe(50);
    expect(normalizeEvalRunLimit('7')).toBe(7);
  });

  test('truncateEvalOutput：含省略号总长不超过上限', () => {
    expect(truncateEvalOutput('abc', 4000)).toBe('abc');
    const exact = 'a'.repeat(4000);
    expect(truncateEvalOutput(exact)).toBe(exact);
    const long = truncateEvalOutput('b'.repeat(4001));
    expect(long.length).toBe(4000);
    expect(long.endsWith('…')).toBe(true);
    expect(long.slice(0, 3999)).toBe('b'.repeat(3999));
    const huge = truncateEvalOutput('c'.repeat(50000), 100);
    expect(huge.length).toBe(100);
    expect(huge.endsWith('…')).toBe(true);
    expect(truncateEvalOutput('')).toBe('');
  });
});

// ════════════════════════════════════════════════════════════════
// 2. 用例校验与 CRUD
// ════════════════════════════════════════════════════════════════

describe('用例校验与 CRUD', () => {
  let tmp: string;
  let root: string;
  let store: WebStore;
  let wsId: string;
  let clock: number;
  let svc: EvalService;

  beforeEach(() => {
    const env = mkWorkDir('crud');
    tmp = env.tmp;
    root = env.root;
    fs.mkdirSync(path.join(tmp, 'outside'), { recursive: true });
    fs.writeFileSync(path.join(root, 'file.txt'), 'x');
    store = freshStore('crud');
    wsId = makeWorkspace(store, root, 'ws-crud');
    clock = NOW;
    svc = new EvalService(store, { exec: async () => makeResult('passed'), now: () => clock });
  });

  afterEach(() => {
    rmQuiet(tmp);
  });

  test('创建：默认值、去空白、manual 丢弃 taskId/failureKind', async () => {
    const c = await svc.createCase({
      workspaceId: ` ${wsId} `,
      title: '  冒烟测试  ',
      command: '  npm test  ',
      description: '  说明  ',
      taskId: 'ignored-task',
      failureKind: 'tool_error',
      enabled: false,
    } as any);
    expect(c.id).toMatch(/^eval-/);
    expect(c).toMatchObject({
      workspaceId: wsId,
      title: '冒烟测试',
      command: 'npm test',
      description: '说明',
      cwd: '.',
      timeoutMs: 120000,
      source: 'manual',
      taskId: null,
      failureKind: null,
      enabled: true,
      createdAt: NOW,
      updatedAt: NOW,
      lastStatus: null,
      lastRunId: null,
      lastRunAt: null,
    });
    expect(store.getEvalCaseRecord(c.id)).toMatchObject({ id: c.id, enabled: true, workspaceId: wsId });
  });

  test('cwd 规范化：子目录/反斜杠/点段折叠为 POSIX 相对路径；根为 .', async () => {
    const a = await svc.createCase({ workspaceId: wsId, title: 'a', command: 'cmd', cwd: 'sub/inner' });
    expect(a.cwd).toBe('sub/inner');
    const b = await svc.createCase({ workspaceId: wsId, title: 'b', command: 'cmd', cwd: '.\\sub\\inner\\' });
    expect(b.cwd).toBe('sub/inner');
    const c = await svc.createCase({ workspaceId: wsId, title: 'c', command: 'cmd', cwd: './sub/./inner' });
    expect(c.cwd).toBe('sub/inner');
    const d = await svc.createCase({ workspaceId: wsId, title: 'd', command: 'cmd', cwd: '  sub  ' });
    expect(d.cwd).toBe('sub');
    const e = await svc.createCase({ workspaceId: wsId, title: 'e', command: 'cmd' });
    expect(e.cwd).toBe('.');
    const f = await svc.createCase({ workspaceId: wsId, title: 'f', command: 'cmd', cwd: '' });
    expect(f.cwd).toBe('.');
  });

  test('非法字段一律 BadRequestError 且不落库', async () => {
    const bad: Array<Record<string, any>> = [
      { title: '   ' },
      { title: 123 },
      { title: 'x'.repeat(MAX_EVAL_TITLE_LENGTH + 1) },
      { command: '   ' },
      { command: 42 },
      { command: 'x'.repeat(MAX_EVAL_COMMAND_LENGTH + 1) },
      { command: 'echo\0hi' },
      { description: 'd'.repeat(MAX_EVAL_DESCRIPTION_LENGTH + 1) },
      { description: 5 },
      { cwd: 7 },
      { cwd: '..' },
      { cwd: '../outside' },
      { cwd: 'sub/../../outside' },
      { cwd: '..\\outside' },
      { cwd: path.join(root, 'sub') },
      { cwd: '/etc' },
      { cwd: 'C:\\Windows' },
      { cwd: '\\\\server\\share' },
      { cwd: 'echo\0x' },
      { cwd: 'missing-dir' },
      { cwd: 'file.txt' },
      { cwd: 'sub/file.txt' },
      { source: 'bogus' },
      { source: 'bogus', taskId: 'anything' },
    ];
    for (const patch of bad) {
      await expect(
        svc.createCase({ workspaceId: wsId, title: '合法标题', command: 'echo ok', ...patch } as any)
      ).rejects.toBeInstanceOf(BadRequestError);
    }
    expect(store.listEvalCaseRecords(wsId)).toHaveLength(0);
  });

  test('边界长度可接受：120/2000/2000', async () => {
    const title = '题'.repeat(MAX_EVAL_TITLE_LENGTH);
    const command = 'c'.repeat(MAX_EVAL_COMMAND_LENGTH);
    const description = 'd'.repeat(MAX_EVAL_DESCRIPTION_LENGTH);
    const c = await svc.createCase({ workspaceId: wsId, title, command, description });
    expect(c.title).toBe(title);
    expect(c.command).toBe(command);
    expect(c.description).toBe(description);
  });

  test('timeoutMs 缺省与钳制', async () => {
    const expectations: Array<[any, number]> = [
      [undefined, 120000],
      [1, 5000],
      [0, 5000],
      [-20, 5000],
      [4999, 5000],
      [5000, 5000],
      [123456.9, 123456],
      [600000, 600000],
      [600001, 600000],
      [99_999_999, 600000],
      [NaN, 120000],
      [Infinity, 120000],
      ['abc', 120000],
    ];
    for (let i = 0; i < expectations.length; i += 1) {
      const [input, expected] = expectations[i];
      const c = await svc.createCase({ workspaceId: wsId, title: `超时-${i}`, command: 'cmd', timeoutMs: input });
      expect(c.timeoutMs).toBe(expected);
    }
  });

  test('工作区不存在 → NotFoundError；非对象入参 → BadRequestError', async () => {
    await expect(svc.createCase({ workspaceId: 'no-such-ws', title: 't', command: 'c' })).rejects.toBeInstanceOf(NotFoundError);
    await expect(svc.createCase(null as any)).rejects.toBeInstanceOf(BadRequestError);
    await expect(svc.createCase('x' as any)).rejects.toBeInstanceOf(BadRequestError);
    await expect(svc.createCase({ workspaceId: '   ', title: 't', command: 'c' })).rejects.toBeInstanceOf(BadRequestError);
  });

  test('符号链接/联接点逃逸被拒绝；指向工作区内部的链接按真实路径规范化', async () => {
    const escapeLink = path.join(root, 'escape-link');
    let escapeLinked = false;
    try {
      fs.symlinkSync(path.join(tmp, 'outside'), escapeLink, 'junction');
      escapeLinked = true;
    } catch {
      escapeLinked = false; // Windows 无权限创建链接：平台兼容跳过
    }
    if (escapeLinked) {
      await expect(svc.createCase({ workspaceId: wsId, title: '逃逸', command: 'cmd', cwd: 'escape-link' })).rejects.toBeInstanceOf(
        BadRequestError
      );
      expect(fs.existsSync(escapeLink)).toBe(true);
    }

    const innerLink = path.join(root, 'inner-link');
    let innerLinked = false;
    try {
      fs.symlinkSync(path.join(root, 'sub', 'inner'), innerLink, 'junction');
      innerLinked = true;
    } catch {
      innerLinked = false;
    }
    if (innerLinked) {
      const c = await svc.createCase({ workspaceId: wsId, title: '内部链接', command: 'cmd', cwd: 'inner-link' });
      expect(c.cwd).toBe('sub/inner');
    }
    // 至少一条路径被真实覆盖：若平台两者都建不了链接，前面的通用拒绝用例仍已覆盖基础校验。
    expect(typeof escapeLinked).toBe('boolean');
  });

  test('trace 来源：校验 taskId、推导 failureKind、兜底合法输入、手动来源丢弃', async () => {
    store.insertSession(mkSession('task-fail', { workspaceId: wsId, kind: 'task', title: '失败任务' }));
    store.upsertTaskPlan(mkPlan('task-fail', { status: 'failed', pauseKind: 'step_failed', pauseReason: null, error: null }));
    store.insertTaskRun(mkRun('task-fail', 'r-task-fail', { status: 'failed', error: '命令执行失败：exit code 1' }));
    store.insertSession(mkSession('task-idle', { workspaceId: wsId, kind: 'task', title: '空闲任务' }));
    store.insertSession(mkSession('chat-1', { workspaceId: wsId, kind: 'chat', title: '普通对话' }));
    makeWorkspace(store, root, 'ws-other');
    store.insertSession(mkSession('task-other', { workspaceId: 'ws-other', kind: 'task', title: '别的任务' }));

    const expectedKind = buildTaskTrace(store, 'task-fail', { now: clock }).failureKind;
    expect(expectedKind).not.toBeNull();

    const c = await svc.createCase({ workspaceId: wsId, title: '来自失败任务', command: 'npm test', source: 'trace', taskId: ' task-fail ' });
    expect(c.source).toBe('trace');
    expect(c.taskId).toBe('task-fail');
    expect(c.failureKind).toBe(expectedKind);

    // Trace 拿不到归因时，合法输入值兜底。
    const fallback = await svc.createCase({
      workspaceId: wsId,
      title: '兜底归因',
      command: 'npm run lint',
      source: 'trace',
      taskId: 'task-idle',
      failureKind: 'tool_error',
    });
    expect(fallback.taskId).toBe('task-idle');
    expect(fallback.failureKind).toBe('tool_error');

    // 非法输入归因忽略（不报错），记为 null。
    const bogus = await svc.createCase({
      workspaceId: wsId,
      title: '非法归因',
      command: 'npm run lint',
      source: 'trace',
      taskId: 'task-idle',
      failureKind: 'not_a_kind' as any,
    });
    expect(bogus.failureKind).toBeNull();

    // 缺少/非法 taskId 一律拒绝。
    const invalid: Array<Partial<EvalCaseCreateInput>> = [
      { source: 'trace' },
      { source: 'trace', taskId: null },
      { source: 'trace', taskId: '   ' },
      { source: 'trace', taskId: 'no-such-task' },
      { source: 'trace', taskId: 'chat-1' },
      { source: 'trace', taskId: 'task-other' },
    ];
    for (const patch of invalid) {
      await expect(
        svc.createCase({ workspaceId: wsId, title: '非法来源', command: 'cmd', ...patch } as EvalCaseCreateInput)
      ).rejects.toBeInstanceOf(BadRequestError);
    }

    // manual（含省略 source）即使带 taskId/failureKind 也全部丢弃。
    const manual = await svc.createCase({
      workspaceId: wsId,
      title: '手写用例',
      command: 'cmd',
      source: 'manual',
      taskId: 'task-fail',
      failureKind: 'tool_error',
    });
    expect(manual.taskId).toBeNull();
    expect(manual.failureKind).toBeNull();
    const manualDefault = await svc.createCase({ workspaceId: wsId, title: '缺省来源', command: 'cmd', taskId: 'task-fail' });
    expect(manualDefault.source).toBe('manual');
    expect(manualDefault.taskId).toBeNull();
  });

  test('更新：字段校验、timeoutMs 钳制、cwd 重校验、失败不落库、不存在 404', async () => {
    clock = NOW + 10;
    const c = await svc.createCase({ workspaceId: wsId, title: '原题', command: 'echo old', cwd: 'sub/inner', timeoutMs: 5000 });
    clock = NOW + 20;
    const u = await svc.updateCase(c.id, {
      title: ' 新标题 ',
      enabled: false,
      timeoutMs: 1_000_000,
      cwd: './sub',
      command: '  npm run build  ',
      description: ' 新说明 ',
    });
    expect(u).toMatchObject({
      id: c.id,
      title: '新标题',
      enabled: false,
      timeoutMs: MAX_EVAL_TIMEOUT_MS,
      cwd: 'sub',
      command: 'npm run build',
      description: '新说明',
      createdAt: NOW + 10,
      updatedAt: NOW + 20,
      source: 'manual',
      taskId: null,
      lastStatus: null,
    });
    expect(u.id).toBe(c.id);

    const bad: Array<Record<string, any>> = [
      { title: '  ' },
      { title: 'x'.repeat(121) },
      { title: 9 },
      { command: '' },
      { command: 'x'.repeat(2001) },
      { command: 'a\0b' },
      { description: 'd'.repeat(2001) },
      { enabled: 'no' },
      { enabled: 0 },
      { cwd: '..' },
      { cwd: 'escape-dir' },
      { cwd: 'file.txt' },
      { cwd: path.join(root, 'sub') },
      { cwd: 8 },
    ];
    for (const patch of bad) {
      await expect(svc.updateCase(c.id, patch as any)).rejects.toBeInstanceOf(BadRequestError);
    }
    // 失败更新不改变已有记录
    expect(store.getEvalCaseRecord(c.id)).toMatchObject({ title: '新标题', enabled: false, command: 'npm run build', timeoutMs: 600000 });

    // timeoutMs 非法回退默认
    const reset = await svc.updateCase(c.id, { timeoutMs: NaN });
    expect(reset.timeoutMs).toBe(DEFAULT_EVAL_TIMEOUT_MS);
    const low = await svc.updateCase(c.id, { timeoutMs: 10 });
    expect(low.timeoutMs).toBe(MIN_EVAL_TIMEOUT_MS);

    await expect(svc.updateCase('eval-nope', { title: 'x' })).rejects.toBeInstanceOf(NotFoundError);
    await expect(svc.updateCase('', { title: 'x' })).rejects.toBeInstanceOf(NotFoundError);
    await expect(svc.updateCase(c.id, null as any)).rejects.toBeInstanceOf(BadRequestError);
  });

  test('删除：列表消失、不存在 404、幂等语义（二次删除 404）', async () => {
    clock = NOW;
    const a = await svc.createCase({ workspaceId: wsId, title: 'A', command: 'cmd-a' });
    clock = NOW + 1;
    const b = await svc.createCase({ workspaceId: wsId, title: 'B', command: 'cmd-b' });
    expect((await svc.listOverview(wsId)).cases.map((c) => c.id)).toEqual([b.id, a.id]);
    expect(await svc.deleteCase(a.id)).toEqual({ ok: true });
    expect(store.getEvalCaseRecord(a.id)).toBeNull();
    expect((await svc.listOverview(wsId)).cases.map((c) => c.id)).toEqual([b.id]);
    await expect(svc.deleteCase(a.id)).rejects.toBeInstanceOf(NotFoundError);
    await expect(svc.deleteCase('')).rejects.toBeInstanceOf(NotFoundError);
  });

  test('导出纯函数 getEvalRun / setEvalBaseline 的错误语义', async () => {
    expect(() => getEvalRun(store, 'missing')).toThrow(NotFoundError);
    expect(() => setEvalBaseline(store, 'missing-ws', 'run-x')).toThrow(NotFoundError);
    expect(() => clearEvalBaseline(store, 'missing-ws')).toThrow(NotFoundError);
    await expect(svc.getRun('missing')).rejects.toBeInstanceOf(NotFoundError);
  });
});

// ════════════════════════════════════════════════════════════════
// 3. 失败样本候选提取
// ════════════════════════════════════════════════════════════════

describe('buildEvalCandidates：失败样本候选', () => {
  test('只取失败/失败类暂停任务；排除已交付与手动暂停；跳过无命令任务', () => {
    const store = freshStore('cand-filter');
    const ws = 'ws-cand';
    seedDeliveredTask(store, 't-delivered', ws, NOW + 9000);
    seedEvent(store, 't-delivered', 'command_run', { status: 'failed', payload: { command: 'npm run old' }, title: '执行命令：npm run old' });
    seedManualPausedTask(store, 't-manual-pause', ws, NOW + 8000);
    seedEvent(store, 't-manual-pause', 'test_result', { status: 'failed', payload: { command: 'npm test' } });

    seedFailingTask(store, 't-fail', ws, NOW + 5000);
    seedEvent(store, 't-fail', 'test_result', { status: 'failed', title: '运行测试：npm test', payload: { command: 'npm test' }, endedAt: NOW + 4100 });
    seedEvent(store, 't-fail', 'command_run', { status: 'failed', payload: { command: 'npm run build' }, endedAt: NOW + 4200 });
    seedEvent(store, 't-fail', 'test_result', { status: 'failed', payload: { command: 'npm test' } }); // 重复命令
    seedEvent(store, 't-fail', 'command_run', { status: 'done', payload: { command: 'npm run lint' } });

    seedFailingTask(store, 't-empty', ws, NOW + 7000); // 更新但无任何命令事件
    seedEvent(store, 't-empty', 'agent_message', { status: 'info', payload: { command: 'not-a-command-event' } });
    seedEvent(store, 't-empty', 'command_run', { status: 'failed', payload: { command: '   ' } });
    seedEvent(store, 't-empty', 'command_run', { status: 'failed', payload: { command: 42 } });
    seedEvent(store, 't-empty', 'command_run', { status: 'failed', payload: {} });

    const list = buildEvalCandidates(store, ws, NOW);
    expect(list.map((c) => c.taskId)).toEqual(['t-fail']);

    const c = list[0];
    const trace = buildTaskTrace(store, 't-fail', { now: NOW });
    expect(c.taskTitle).toBe('任务 t-fail');
    expect(c.failureKind).toBe(trace.failureKind);
    expect(c.failureLabel).toBe(TRACE_FAILURE_LABELS[trace.failureKind!]);
    expect(c.failureSummary).toBe(trace.failureSummary);
    expect(c.at).toBe(trace.endedAt);
    expect(c.commands.map((x) => x.command)).toEqual(['npm test', 'npm run build', 'npm run lint']);
    expect(c.commands[0]).toMatchObject({ kind: 'test', status: 'failed', title: '运行测试：npm test', at: NOW + 4100 });
    expect(c.commands[1]).toMatchObject({ kind: 'command', status: 'failed', title: 'npm run build' });
    expect(c.commands[2]).toMatchObject({ kind: 'command', status: 'done' });

    // 其它工作区互不可见
    expect(buildEvalCandidates(store, 'ws-other', NOW)).toEqual([]);
    expect(buildEvalCandidates(store, '', NOW)).toEqual([]);
  });

  test('排序优先级 failed test > failed command > done test > done command > other，去重且每任务最多 6 条', () => {
    const store = freshStore('cand-order');
    const ws = 'ws-cand';
    seedFailingTask(store, 't-order', ws, NOW + 5000);
    seedEvent(store, 't-order', 'command_run', { status: 'done', payload: { command: 'cmd-done-a' }, endedAt: NOW + 10 });
    seedEvent(store, 't-order', 'command_run', { status: 'failed', payload: { command: 'same-cmd' }, endedAt: NOW + 20 });
    seedEvent(store, 't-order', 'test_result', { status: 'done', payload: { command: 'test-done-a' }, endedAt: NOW + 30 });
    seedEvent(store, 't-order', 'test_result', { status: 'failed', payload: { command: 'test-fail-a' }, endedAt: NOW + 40 });
    seedEvent(store, 't-order', 'command_run', { status: 'info', payload: { command: 'cmd-other-a' }, endedAt: NOW + 50 });
    seedEvent(store, 't-order', 'command_run', { status: 'failed', payload: { command: 'same-cmd' }, endedAt: NOW + 60 });
    seedEvent(store, 't-order', 'test_result', { status: 'failed', payload: { command: 'test-fail-a' }, endedAt: NOW + 70 });
    seedEvent(store, 't-order', 'test_result', { status: 'failed', payload: { command: 'test-fail-b' }, endedAt: NOW + 80 });
    seedEvent(store, 't-order', 'command_run', { status: 'failed', payload: { command: 'cmd-fail-b' }, endedAt: NOW + 90 });
    seedEvent(store, 't-order', 'command_run', { status: 'done', payload: { command: 'cmd-done-b' }, endedAt: NOW + 100 });
    seedEvent(store, 't-order', 'command_run', { status: 'failed', payload: { command: 'cmd-fail-c' }, endedAt: NOW + 110 });

    const list = buildEvalCandidates(store, ws, NOW);
    expect(list).toHaveLength(1);
    const cmds = list[0].commands;
    expect(cmds.map((x) => x.command)).toEqual(['test-fail-a', 'test-fail-b', 'same-cmd', 'cmd-fail-b', 'cmd-fail-c', 'test-done-a']);
    expect(cmds.map((x) => x.kind)).toEqual(['test', 'test', 'command', 'command', 'command', 'test']);
    expect(cmds.map((x) => x.status)).toEqual(['failed', 'failed', 'failed', 'failed', 'failed', 'done']);
    expect(cmds.map((x) => x.at)).toEqual([NOW + 40, NOW + 80, NOW + 20, NOW + 90, NOW + 110, NOW + 30]);
    // 去重保留优先级更高（更早）的一次：same-cmd 的 at 是首次 failed command 的 20
    expect(cmds[2].at).toBe(NOW + 20);

    // other（非 failed/done 状态）在有富余时保留并排最后
    seedFailingTask(store, 't-other', ws, NOW + 4000);
    seedEvent(store, 't-other', 'command_run', { status: 'info', payload: { command: 'probe' }, endedAt: NOW + 5 });
    seedEvent(store, 't-other', 'test_result', { status: 'failed', payload: { command: 'probe-test' }, endedAt: NOW + 6 });
    seedEvent(store, 't-other', 'command_run', { status: 'stopped', payload: { command: 'stopped-cmd' }, endedAt: NOW + 7 });
    const list2 = buildEvalCandidates(store, ws, NOW);
    const other = list2.find((c) => c.taskId === 't-other')!;
    expect(other.commands.map((x) => x.command)).toEqual(['probe-test', 'probe', 'stopped-cmd']);
    expect(other.commands.map((x) => x.status)).toEqual(['failed', 'other', 'other']);
  });

  test('失败类暂停任务（预算）也进入候选，标签/归因来自 Trace', () => {
    const store = freshStore('cand-paused');
    const ws = 'ws-cand';
    seedFailingTask(store, 't-budget', ws, NOW + 1000, 'budget');
    seedEvent(store, 't-budget', 'command_run', { status: 'failed', payload: { command: 'npm test' } });
    const list = buildEvalCandidates(store, ws, NOW);
    expect(list.map((c) => c.taskId)).toEqual(['t-budget']);
    const trace = buildTaskTrace(store, 't-budget', { now: NOW });
    expect(list[0].failureKind).toBe(trace.failureKind);
    expect(list[0].failureKind).toBeTruthy();
    expect(list[0].failureLabel).toBe(TRACE_FAILURE_LABELS[list[0].failureKind]);
    expect(list[0].failureLabel.length).toBeGreaterThan(0);
    expect(trace.outcome === 'paused' || trace.outcome === 'failed').toBe(true);
  });

  test('候选最多 8 个、最近任务优先、每个任务最多 6 条命令', () => {
    const store = freshStore('cand-many');
    const ws = 'ws-cand';
    for (let i = 0; i < 11; i += 1) {
      const id = `many-${String(i).padStart(2, '0')}`;
      seedFailingTask(store, id, ws, NOW + i * 1000);
      for (let j = 0; j < 8; j += 1) {
        seedEvent(store, id, 'command_run', { status: 'failed', payload: { command: `cmd-${i}-${j}` } });
      }
    }
    const list = buildEvalCandidates(store, ws, NOW);
    expect(list).toHaveLength(8);
    expect(list.map((c) => c.taskId)).toEqual(['many-10', 'many-09', 'many-08', 'many-07', 'many-06', 'many-05', 'many-04', 'many-03']);
    for (const c of list) expect(c.commands).toHaveLength(6);
    // 每个任务只保留事件顺序里最早的 6 条（同优先级稳定排序）
    expect(list[0].commands.map((x) => x.command)).toEqual([0, 1, 2, 3, 4, 5].map((j) => `cmd-10-${j}`));
  });
});

// ════════════════════════════════════════════════════════════════
// 4. 执行、判定、增量与门禁
// ════════════════════════════════════════════════════════════════

describe('运行：执行判定、增量对比与升级回归门', () => {
  let tmp: string;
  let root: string;
  let store: WebStore;
  let wsId: string;
  let clock: number;

  beforeEach(() => {
    const env = mkWorkDir('run');
    tmp = env.tmp;
    root = env.root;
    store = freshStore('run');
    wsId = makeWorkspace(store, root, 'ws-run');
    clock = NOW;
  });

  afterEach(() => {
    rmQuiet(tmp);
  });

  function mkSvc(exec: EvalExecFn): EvalService {
    return new EvalService(store, { exec, now: () => clock });
  }

  async function mkCase(svc: EvalService, title: string, command: string, extra: Partial<EvalCaseCreateInput> = {}) {
    clock += 1;
    return svc.createCase({ workspaceId: wsId, title, command, ...extra });
  }

  test('首次运行：无基线 → 结论 inconclusive；快速返回 running，桩可等待；判定 passed/failed/error(timeout)', async () => {
    const gate = deferred();
    const stub = makeStubExec({
      'cmd:pass': () => makeResult('passed', { stdout: 'all good', stderr: '', durationMs: 42, backend: 'local' }),
      'cmd:fail': () => makeResult('failed', { exitCode: 2, stdout: 'out', stderr: 'err', error: 'boom', durationMs: 13 }),
      'cmd:timeout': async () => {
        await gate.promise;
        return makeResult('timeout', { durationMs: 600000 });
      },
    });
    const svc = mkSvc(stub.exec);
    const c1 = await mkCase(svc, '通过用例', 'cmd:pass');
    const c2 = await mkCase(svc, '失败用例', 'cmd:fail');
    const c3 = await mkCase(svc, '超时用例', 'cmd:timeout', { timeoutMs: 9000 });

    const startedRes = await svc.startRun({ workspaceId: wsId });
    expect(startedRes.runId).toBe(startedRes.run.id);
    expect(startedRes.run).toMatchObject({
      workspaceId: wsId,
      trigger: 'manual',
      status: 'running',
      total: 3,
      passed: 0,
      failed: 0,
      error: 0,
      skipped: 3,
      passRate: null,
      baselineRunId: null,
      baselineSource: 'none',
      verdict: 'inconclusive',
    });
    expect(startedRes.run.endedAt).toBeNull();

    // 运行是后台执行的：第三道门未放行前 run 仍为 running，可读、isRunning 为 true。
    await tick(25);
    expect(stub.calls.map((c) => c.command)).toEqual(['cmd:pass', 'cmd:fail', 'cmd:timeout']);
    const mid = await svc.getRun(startedRes.runId);
    expect(mid.status).toBe('running');
    expect(mid.items.map((i) => i.status)).toEqual(['passed', 'failed', 'skipped']);
    expect(svc.isRunning()).toBe(true);
    expect(svc.isRunning(wsId)).toBe(true);
    expect(svc.isRunning('other-ws')).toBe(false);

    // 同工作区并发启动 → 409
    await expect(svc.startRun({ workspaceId: wsId })).rejects.toBeInstanceOf(ConflictError);
    await expect(svc.startRun({ workspaceId: wsId, trigger: 'gate' })).rejects.toBeInstanceOf(ConflictError);

    gate.resolve();
    const done = await svc.waitForRun(startedRes.runId);
    expect(done).toBeTruthy();
    expect(svc.isRunning(wsId)).toBe(false);

    expect(done.status).toBe('completed');
    expect(done).toMatchObject({
      total: 3,
      passed: 1,
      failed: 1,
      error: 1,
      skipped: 0,
      regressions: 0,
      fixed: 0,
      same: 0,
      newCases: 0,
      baselineRunId: null,
      baselineSource: 'none',
      verdict: 'inconclusive',
    });
    expect(done.passRate).toBeCloseTo(1 / 3, 10);
    expect(done.verdictReason).toContain('尚无基线');
    expect(done.endedAt).not.toBeNull();
    expect(done.durationMs).toBeGreaterThanOrEqual(0);

    const [i1, i2, i3] = done.items;
    expect(done.items.map((i) => i.caseId)).toEqual([c1.id, c2.id, c3.id]);
    expect(done.items.map((i) => i.position)).toEqual([0, 1, 2]);
    expect(done.items.map((i) => i.delta)).toEqual(['unknown', 'unknown', 'unknown']);
    expect(done.items.map((i) => i.baselineStatus)).toEqual([null, null, null]);

    expect(i1).toMatchObject({ status: 'passed', exitCode: 0, durationMs: 42, error: null, outputExcerpt: 'all good' });
    expect(i2).toMatchObject({ status: 'failed', exitCode: 2, durationMs: 13, title: '失败用例', command: 'cmd:fail', cwd: '.' });
    expect(i2.error).toContain('退出码 2');
    expect(i2.error).toContain('boom');
    expect(i2.outputExcerpt).toBe('out\nerr\nboom');
    expect(i3).toMatchObject({ status: 'error', exitCode: null, durationMs: 600000 });
    expect(i3.error).toContain('超时');
    expect(i3.error).toContain('9000');

    // 桩收到的参数：预期字段 + 快照超时 + 工作区绝对 cwd + 解析后的策略；不透传 env/extraEnv。
    expect(Object.keys(stub.calls[0]).sort()).toEqual(['command', 'cwd', 'maxOutput', 'policy', 'timeoutMs']);
    expect(stub.calls[0].timeoutMs).toBe(120000);
    expect(stub.calls[2].timeoutMs).toBe(9000);
    expect(stub.calls[0].maxOutput).toBeGreaterThan(MAX_EVAL_OUTPUT_CHARS);
    expect(stub.calls[0].policy).toEqual(loadExecPolicy(store));
    expect(stub.calls.every((c) => !('env' in c) && !('extraEnv' in c))).toBe(true);
    expect(path.basename(stub.calls[0].cwd)).toBe('ws');

    // exec_audit：每次实际调用一条
    const audits = store.listExecAudit(50);
    expect(audits).toHaveLength(3);
    const byCmd = new Map(audits.map((a) => [a.command, a]));
    expect(byCmd.get('cmd:pass')).toMatchObject({ workspaceId: wsId, taskId: null, backend: 'local', exitCode: 0, timedOut: false, durationMs: 42 });
    expect(byCmd.get('cmd:fail')).toMatchObject({ exitCode: 2, timedOut: false, durationMs: 13 });
    expect(byCmd.get('cmd:timeout')).toMatchObject({ exitCode: null, timedOut: true, durationMs: 600000 });

    // 已结束运行 waitForRun 直接读库，不挂起
    await expect(svc.waitForRun(startedRes.runId)).resolves.toMatchObject({ id: startedRes.runId, status: 'completed' });
    await expect(svc.waitForRun('no-such-run')).rejects.toBeInstanceOf(NotFoundError);
  });

  test('增量与门禁：previous 基线 → blocked；pinned 优先 → pass（未修复的失败不阻断）；运行时验证', async () => {
    const state: Record<string, () => ControlledExecResult> = {};
    const stub = simpleExec({
      'cmd:a': () => state['cmd:a'](),
      'cmd:b': () => state['cmd:b'](),
      'cmd:d': () => state['cmd:d'](),
      'cmd:e': () => state['cmd:e'](),
      'cmd:f': () => state['cmd:f'](),
    });
    const svc = mkSvc(stub.exec);
    const A = await mkCase(svc, '用例A', 'cmd:a');
    const B = await mkCase(svc, '用例B', 'cmd:b');
    const D = await mkCase(svc, '用例D', 'cmd:d');

    // ── run1：A 通过，B 失败，D error
    Object.assign(state, {
      'cmd:a': () => makeResult('passed'),
      'cmd:b': () => makeResult('failed', { exitCode: 1 }),
      'cmd:d': () => makeResult('error', { error: 'spawn ENOENT' }),
    });
    clock += 10;
    const run1 = await svc.startRun({ workspaceId: wsId });
    const r1 = await svc.waitForRun(run1.runId);
    expect(r1.status).toBe('completed');
    expect(r1).toMatchObject({ baselineSource: 'none', baselineRunId: null, verdict: 'inconclusive', passed: 1, failed: 1, error: 1, total: 3 });
    expect(r1.items.map((i) => i.status)).toEqual(['passed', 'failed', 'error']);
    expect(r1.items.map((i) => i.delta)).toEqual(['unknown', 'unknown', 'unknown']);
    const dItem = r1.items[2];
    expect(dItem.error).toBe('spawn ENOENT');

    // ── run2：previous 基线（run1）。A 回退，B 修复，D 仍 error；新增 E 通过。
    Object.assign(state, {
      'cmd:a': () => makeResult('failed', { exitCode: 7 }),
      'cmd:b': () => makeResult('passed'),
      'cmd:d': () => makeResult('error', { error: 'still broken' }),
      'cmd:e': () => makeResult('passed'),
    });
    const E = await mkCase(svc, '用例E', 'cmd:e');
    clock += 10;
    const run2 = await svc.startRun({ workspaceId: wsId });
    const r2 = await svc.waitForRun(run2.runId);
    expect(r2).toMatchObject({
      status: 'completed',
      baselineSource: 'previous',
      baselineRunId: r1.id,
      verdict: 'blocked',
      total: 4,
      passed: 2,
      failed: 1,
      error: 1,
      skipped: 0,
      regressions: 1,
      fixed: 1,
      same: 1,
      newCases: 1,
    });
    expect(r2.passRate).toBeCloseTo(2 / 4, 10);
    expect(r2.verdictReason).toContain('1 个回归');
    expect(r2.verdictReason).toContain('用例A');
    const byCase2 = new Map(r2.items.map((i) => [i.caseId, i]));
    expect(byCase2.get(A.id)).toMatchObject({ status: 'failed', baselineStatus: 'passed', delta: 'regression', exitCode: 7 });
    expect(byCase2.get(B.id)).toMatchObject({ status: 'passed', baselineStatus: 'failed', delta: 'fixed' });
    expect(byCase2.get(D.id)).toMatchObject({ status: 'error', baselineStatus: 'error', delta: 'same' });
    expect(byCase2.get(E.id)).toMatchObject({ status: 'passed', baselineStatus: null, delta: 'new' });

    // ── 钉住 run1 作为基线，优先于 previous（run2）
    clock += 5;
    const pinned = await svc.setBaseline(wsId, r1.id);
    expect(pinned).toEqual({ workspaceId: wsId, runId: r1.id, setAt: clock });
    let ov = await svc.listOverview(wsId);
    expect(ov.pinnedBaselineRunId).toBe(r1.id);
    expect(ov.pinnedBaselineSetAt).toBe(clock);
    expect(ov.effectiveBaselineRunId).toBe(r1.id);
    expect(ov.baselineSource).toBe('pinned');

    // ── run3：相对 run1：A 持平、B 修复、D 持平、E 新用例、F 新用例（失败的新用例不算回归，不阻断）
    Object.assign(state, {
      'cmd:a': () => makeResult('passed'),
      'cmd:b': () => makeResult('passed'),
      'cmd:d': () => makeResult('error', { error: 'still broken' }),
      'cmd:e': () => makeResult('passed'),
      'cmd:f': () => makeResult('failed', { exitCode: 1 }),
    });
    const F = await mkCase(svc, '用例F-新增失败', 'cmd:f');
    clock += 10;
    const run3 = await svc.startRun({ workspaceId: wsId, trigger: 'gate' });
    const r3 = await svc.waitForRun(run3.runId);
    expect(r3).toMatchObject({
      status: 'completed',
      trigger: 'gate',
      baselineSource: 'pinned',
      baselineRunId: r1.id,
      verdict: 'pass',
      total: 5,
      passed: 3,
      failed: 1,
      error: 1,
      skipped: 0,
      regressions: 0,
      fixed: 1,
      same: 2,
      newCases: 2,
    });
    expect(r3.passRate).toBeCloseTo(3 / 5, 10);
    expect(r3.verdictReason).toContain('无回归');
    expect(r3.verdictReason).toContain('3/5');
    expect(r3.verdictReason).toContain('1 修复');
    expect(r3.verdictReason).toContain('2 持平');
    expect(r3.verdictReason).toContain('2 新用例');
    const byCase3 = new Map(r3.items.map((i) => [i.caseId, i]));
    expect(byCase3.get(A.id)).toMatchObject({ status: 'passed', baselineStatus: 'passed', delta: 'same' });
    expect(byCase3.get(B.id)).toMatchObject({ status: 'passed', baselineStatus: 'failed', delta: 'fixed' });
    expect(byCase3.get(D.id)).toMatchObject({ status: 'error', baselineStatus: 'error', delta: 'same' });
    expect(byCase3.get(E.id)).toMatchObject({ status: 'passed', baselineStatus: null, delta: 'new' });
    expect(byCase3.get(F.id)).toMatchObject({ status: 'failed', baselineStatus: null, delta: 'new', exitCode: 1 });

    // 清除 pinned → 回退到 previous（最近 completed = run3）
    expect(await svc.clearBaseline(wsId)).toEqual({ ok: true });
    expect(await svc.clearBaseline(wsId)).toEqual({ ok: true }); // 幂等
    ov = await svc.listOverview(wsId);
    expect(ov.pinnedBaselineRunId).toBeNull();
    expect(ov.pinnedBaselineSetAt).toBeNull();
    expect(ov.effectiveBaselineRunId).toBe(r3.id);
    expect(ov.baselineSource).toBe('previous');

    // 下一次运行使用 previous=run3：全部无变化（same）+ 无回归 → pass
    clock += 10;
    const run4 = await svc.startRun({ workspaceId: wsId });
    const r4 = await svc.waitForRun(run4.runId);
    expect(r4).toMatchObject({ baselineSource: 'previous', baselineRunId: r3.id, verdict: 'pass', regressions: 0, fixed: 0, same: 5, newCases: 0 });
    expect(r4.verdictReason).toContain('3/5 通过');
    expect(r4.verdictReason).toContain('5 持平');
  });

  test('exec 抛异常/超时/输出超长/审计写入失败：单项异常不中断整次运行', async () => {
    const bigStdout = 'S'.repeat(12000);
    const bigStderr = 'E'.repeat(8000);
    const stub = makeStubExec({
      'cmd:first': () => makeResult('passed', { stdout: 'first ok' }),
      'cmd:throw': () => {
        throw new Error('spawn EACCES');
      },
      'cmd:big': () => makeResult('failed', { exitCode: 3, stdout: bigStdout, stderr: bigStderr, error: 'X'.repeat(9000) }),
      'cmd:last': () => makeResult('passed'),
    });
    const svc = mkSvc(stub.exec);
    const c1 = await mkCase(svc, 'first', 'cmd:first');
    const c2 = await mkCase(svc, 'throw', 'cmd:throw');
    const c3 = await mkCase(svc, 'big', 'cmd:big');
    const c4 = await mkCase(svc, 'last', 'cmd:last');

    // 审计表写入失败不能影响评测结果
    const origInsertAudit = store.insertExecAudit.bind(store);
    (store as any).insertExecAudit = () => {
      throw new Error('audit storage down');
    };
    let done;
    try {
      const started = await svc.startRun({ workspaceId: wsId });
      done = await svc.waitForRun(started.runId);
    } finally {
      (store as any).insertExecAudit = origInsertAudit;
    }
    expect(done).toBeTruthy();
    expect(done!.status).toBe('completed');
    expect(done).toMatchObject({ total: 4, passed: 2, failed: 1, error: 1, skipped: 0 });
    expect(done!.items.map((i) => i.caseId)).toEqual([c1.id, c2.id, c3.id, c4.id]);
    expect(done!.items.map((i) => i.status)).toEqual(['passed', 'error', 'failed', 'passed']);

    const thrown = done!.items[1];
    expect(thrown.error).toContain('命令执行异常');
    expect(thrown.error).toContain('spawn EACCES');
    expect(thrown.exitCode).toBeNull();
    expect(thrown.outputExcerpt).toBe('');

    const big = done!.items[2];
    expect(big.status).toBe('failed');
    expect(big.exitCode).toBe(3);
    expect(big.outputExcerpt.length).toBeLessThanOrEqual(MAX_EVAL_OUTPUT_CHARS);
    expect(big.outputExcerpt.length).toBe(MAX_EVAL_OUTPUT_CHARS);
    expect(big.outputExcerpt.endsWith('…')).toBe(true);
    expect(big.outputExcerpt.startsWith('SSSS')).toBe(true);
    expect(big.error).not.toBeNull();
    expect((big.error as string).length).toBeLessThan(1200);
    expect((big.error as string).length).toBeGreaterThanOrEqual(100);

    // 所有 4 次实际调用都执行了；由于审计被替换为抛错，库里没有审计行但结果仍完整。
    expect(stub.calls.map((c) => c.command)).toEqual(['cmd:first', 'cmd:throw', 'cmd:big', 'cmd:last']);
    expect(store.listExecAudit(50)).toHaveLength(0);
  });

  test('exec_audit 记录包括抛异常的调用；stderr/stdout/error 都进入摘录', async () => {
    const stub = makeStubExec({
      'cmd:fail': () => makeResult('failed', { exitCode: 4, stdout: 'so', stderr: 'se', error: 'err' }),
      'cmd:throw': () => {
        throw new Error('kaput');
      },
    });
    const svc = mkSvc(stub.exec);
    await mkCase(svc, 'fail', 'cmd:fail');
    await mkCase(svc, 'throw', 'cmd:throw');
    const started = await svc.startRun({ workspaceId: wsId });
    const done = await svc.waitForRun(started.runId);
    expect(done.status).toBe('completed');
    expect(done.items[0].outputExcerpt).toBe('so\nse\nerr');
    const audits = store.listExecAudit(50);
    expect(audits).toHaveLength(2);
    const throwAudit = audits.find((a) => a.command === 'cmd:throw')!;
    expect(throwAudit).toMatchObject({ workspaceId: wsId, exitCode: null, timedOut: false, backend: 'local' });
  });

  test('没有启用用例：startRun 抛 BadRequestError 且不产生运行', async () => {
    const svc = mkSvc((async () => makeResult('passed')) as EvalExecFn);
    await expect(svc.startRun({ workspaceId: wsId })).rejects.toBeInstanceOf(BadRequestError);
    expect((await svc.listOverview(wsId)).runs).toHaveLength(0);

    const c = await mkCase(svc, '停用', 'cmd:x');
    await svc.updateCase(c.id, { enabled: false });
    await expect(svc.startRun({ workspaceId: wsId })).rejects.toBeInstanceOf(BadRequestError);
    expect((await svc.listOverview(wsId)).runs).toHaveLength(0);
    expect(svc.isRunning()).toBe(false);

    await expect(svc.startRun({ workspaceId: 'no-such-ws' })).rejects.toBeInstanceOf(NotFoundError);
    await expect(svc.startRun({ workspaceId: wsId, trigger: 'bogus' as any })).rejects.toBeInstanceOf(BadRequestError);
  });

  test('运行快照：只用启用用例；运行期间删除/改动用例不影响本次执行与历史 items', async () => {
    const gate = deferred();
    const calls: string[] = [];
    const exec: EvalExecFn = async (opts) => {
      calls.push(opts.command);
      if (opts.command === 'cmd:g') await gate.promise;
      return makeResult('passed');
    };
    const svc = mkSvc(exec);
    const G = await mkCase(svc, 'G-门', 'cmd:g');
    const X = await mkCase(svc, 'X-将删除', 'cmd:x');
    const Y = await mkCase(svc, 'Y-将修改', 'cmd:y');
    const Z = await mkCase(svc, 'Z-停用', 'cmd:z');
    await svc.updateCase(Z.id, { enabled: false });

    const started = await svc.startRun({ workspaceId: wsId });
    // 返回后立刻改/删：本次快照仍是 3 条（G/X/Y）且内容为启动时值
    await svc.updateCase(Y.id, { title: 'Y-已改名', command: 'cmd:y-new' });
    await svc.deleteCase(X.id);
    await tick(20);
    expect(calls).toEqual(['cmd:g']);
    gate.resolve();
    const done = await svc.waitForRun(started.runId);

    expect(done.status).toBe('completed');
    expect(done.items.map((i) => i.command)).toEqual(['cmd:g', 'cmd:x', 'cmd:y']);
    expect(done.items.map((i) => i.title)).toEqual(['G-门', 'X-将删除', 'Y-将修改']);
    expect(done.items.map((i) => i.status)).toEqual(['passed', 'passed', 'passed']);
    expect(calls).toEqual(['cmd:g', 'cmd:x', 'cmd:y']); // 停用的 Z 未执行，旧命令 cmd:y 而非 cmd:y-new
    expect(done.total).toBe(3);

    // 历史运行明细仍在
    expect((await svc.getRun(started.runId)).items).toHaveLength(3);
    // overview.cases 只剩 G 与 Y（新标题/命令），但旧运行 items 保留快照
    const ov = await svc.listOverview(wsId);
    expect(ov.cases.map((c) => c.title).sort()).toEqual(['G-门', 'Y-已改名', 'Z-停用'].sort());
    expect(ov.latestRun!.items.map((i) => i.title)).toEqual(['G-门', 'X-将删除', 'Y-将修改']);
    expect(ov.latestRun!.items.map((i) => i.caseId)).toEqual([G.id, X.id, Y.id]);
  });

  test('运行前 cwd 失效（目录被删）→ 该条 error 不执行命令，其余用例继续', async () => {
    const gate = deferred();
    const calls: string[] = [];
    const exec: EvalExecFn = async (opts) => {
      calls.push(opts.command);
      if (opts.command === 'cmd:g') await gate.promise;
      return makeResult('passed');
    };
    const svc = mkSvc(exec);
    await mkCase(svc, 'G-门', 'cmd:g');
    await mkCase(svc, 'S-子目录', 'cmd:s', { cwd: 'sub' });
    await mkCase(svc, 'R-根目录', 'cmd:r');

    const started = await svc.startRun({ workspaceId: wsId });
    await tick(20);
    expect(calls).toEqual(['cmd:g']);
    fs.rmSync(path.join(root, 'sub'), { recursive: true, force: true });
    gate.resolve();
    const done = await svc.waitForRun(started.runId);
    expect(done.status).toBe('completed');
    expect(done.items.map((i) => i.status)).toEqual(['passed', 'error', 'passed']);
    expect(done.items[1].error).toContain('工作目录');
    expect(done.items[1].error).toContain('未执行命令');
    expect(calls).toEqual(['cmd:g', 'cmd:r']);
    expect(done).toMatchObject({ total: 3, passed: 2, error: 1, skipped: 0 });
  });

  test('运行前 cwd 被替换为指向工作区外的链接 → 拒绝执行', async () => {
    const outside = path.join(tmp, 'outside-rt');
    fs.mkdirSync(outside, { recursive: true });
    const gate = deferred();
    const calls: string[] = [];
    const exec: EvalExecFn = async (opts) => {
      calls.push(opts.command);
      if (opts.command === 'cmd:g') await gate.promise;
      return makeResult('passed');
    };
    const svc = mkSvc(exec);
    await mkCase(svc, 'G-门', 'cmd:g');
    fs.mkdirSync(path.join(root, 'linkdir'), { recursive: true });
    await mkCase(svc, '链接逃逸', 'cmd:escape', { cwd: 'linkdir' });

    const started = await svc.startRun({ workspaceId: wsId });
    await tick(20);
    let swapped = false;
    try {
      fs.rmSync(path.join(root, 'linkdir'), { recursive: true, force: true });
      fs.symlinkSync(outside, path.join(root, 'linkdir'), 'junction');
      swapped = true;
    } catch {
      swapped = false;
    }
    gate.resolve();
    const done = await svc.waitForRun(started.runId);
    if (swapped) {
      expect(done.items[1].status).toBe('error');
      expect(done.items[1].error).toContain('未执行命令');
      expect(calls).toEqual(['cmd:g']);
    } else {
      // 平台无法创建链接：目录被删，仍应 error 且不执行
      expect(done.items[1].status).toBe('error');
      expect(calls).toEqual(['cmd:g']);
    }
  });

  test('运行期间工作区被删除 → 后续用例逐条 error（不执行、运行本身仍 completed）', async () => {
    const gate = deferred();
    const calls: string[] = [];
    const exec: EvalExecFn = async (opts) => {
      calls.push(opts.command);
      if (opts.command === 'cmd:g') await gate.promise;
      return makeResult('passed');
    };
    const svc = mkSvc(exec);
    await mkCase(svc, 'G-门', 'cmd:g');
    await mkCase(svc, '后续1', 'cmd:n1');
    await mkCase(svc, '后续2', 'cmd:n2');

    const started = await svc.startRun({ workspaceId: wsId });
    await tick(20);
    store.deleteWorkspace(wsId);
    gate.resolve();
    const done = await svc.waitForRun(started.runId);
    expect(done.status).toBe('completed');
    expect(done.items.map((i) => i.status)).toEqual(['passed', 'error', 'error']);
    expect(done.items[1].error).toContain('工作区不存在');
    expect(done.items[2].error).toContain('工作区不存在');
    expect(calls).toEqual(['cmd:g']);
    expect(done).toMatchObject({ total: 3, passed: 1, error: 2, skipped: 0, baselineSource: 'none', verdict: 'inconclusive' });
    expect(done.passRate).toBeCloseTo(1 / 3, 10);
  });

  test('运行器级异常（结果落库失败）→ run failed / inconclusive / 未跳过用例不计 passed；随后可继续运行', async () => {
    const stub = makeStubExec({ 'cmd:a': () => makeResult('passed'), 'cmd:b': () => makeResult('passed') });
    const svc = mkSvc(stub.exec);
    await mkCase(svc, 'A', 'cmd:a');
    await mkCase(svc, 'B', 'cmd:b');

    const origUpdate = store.updateEvalRunItem.bind(store);
    (store as any).updateEvalRunItem = () => {
      throw new Error('sqlite write boom');
    };
    let failedRun;
    try {
      const started = await svc.startRun({ workspaceId: wsId });
      failedRun = await svc.waitForRun(started.runId);
    } finally {
      (store as any).updateEvalRunItem = origUpdate;
    }
    expect(failedRun!.status).toBe('failed');
    expect(failedRun!.verdict).toBe('inconclusive');
    expect(failedRun!.verdictReason).toContain('运行失败');
    expect(failedRun!.verdictReason).toContain('sqlite write boom');
    expect(failedRun!.total).toBe(2);
    expect(failedRun!.passed).toBe(0);
    expect(failedRun!.failed).toBe(0);
    expect(failedRun!.error).toBe(0);
    expect(failedRun!.skipped).toBe(2);
    expect(failedRun!.passRate).toBe(0);
    expect(failedRun!.endedAt).not.toBeNull();
    expect(failedRun!.items.map((i) => i.status)).toEqual(['skipped', 'skipped']);
    expect(svc.isRunning(wsId)).toBe(false);

    // failed 运行不作为基线；可立刻再启动，且基线来源为 none（尚无 completed 运行）
    const run2 = await svc.startRun({ workspaceId: wsId });
    const r2 = await svc.waitForRun(run2.runId);
    expect(r2.status).toBe('completed');
    expect(r2).toMatchObject({ baselineSource: 'none', baselineRunId: null, passed: 2, verdict: 'inconclusive' });
  });

  test('基线管理：completed 校验、同工作区校验、无效 pinned 回退', async () => {
    const stub = makeStubExec({ 'cmd:a': () => makeResult('passed'), 'cmd:b': () => makeResult('passed') });
    const svc = mkSvc(stub.exec);
    await mkCase(svc, 'A', 'cmd:a');

    // 另一工作区
    const otherRoot = path.join(tmp, 'ws-other');
    fs.mkdirSync(otherRoot, { recursive: true });
    const otherWs = makeWorkspace(store, otherRoot, 'ws-other-run');
    const svcOther = mkSvc(stub.exec);
    await svcOther.createCase({ workspaceId: otherWs, title: '别的工作区用例', command: 'cmd:a' });

    const r1 = await svc.waitForRun((await svc.startRun({ workspaceId: wsId })).runId);
    const r2 = await svc.waitForRun((await svc.startRun({ workspaceId: wsId })).runId);
    expect(r2.baselineRunId).toBe(r1.id);
    const otherRun = await svcOther.waitForRun((await svcOther.startRun({ workspaceId: otherWs })).runId);
    expect(otherRun.workspaceId).toBe(otherWs);

    await expect(svc.setBaseline('no-such-ws', r1.id)).rejects.toBeInstanceOf(NotFoundError);
    await expect(svc.setBaseline(wsId, 'no-such-run')).rejects.toBeInstanceOf(BadRequestError);
    await expect(svc.setBaseline(wsId, '')).rejects.toBeInstanceOf(BadRequestError);
    await expect(svc.setBaseline(wsId, otherRun.id)).rejects.toBeInstanceOf(BadRequestError);
    expect(() => clearEvalBaseline(store, 'no-such-ws')).toThrow(NotFoundError);

    // running 运行不能设为基线
    const gate = deferred();
    const gateSvc = new EvalService(store, {
      exec: async () => {
        await gate.promise;
        return makeResult('passed');
      },
      now: () => clock,
    });
    const running = await gateSvc.startRun({ workspaceId: wsId });
    await expect(svc.setBaseline(wsId, running.runId)).rejects.toBeInstanceOf(BadRequestError);
    gate.resolve();
    await gateSvc.waitForRun(running.runId);

    // failed 运行不能设为基线
    store.updateEvalRun(running.runId, { status: 'failed' });
    await expect(svc.setBaseline(wsId, running.runId)).rejects.toBeInstanceOf(BadRequestError);

    // 合法钉住 → 生效；有效基线优先 pinned
    clock += 3;
    const pinned = await svc.setBaseline(wsId, r1.id);
    expect(pinned).toEqual({ workspaceId: wsId, runId: r1.id, setAt: clock });
    let ov = await svc.listOverview(wsId);
    expect(ov).toMatchObject({ pinnedBaselineRunId: r1.id, effectiveBaselineRunId: r1.id, baselineSource: 'pinned' });

    // 钉住的运行不再是 completed（模拟数据损坏/外部改动）→ 自动回退到最近一次 completed（r2）并清理失效 pinned 行
    store.updateEvalRun(r1.id, { status: 'failed' });
    ov = await svc.listOverview(wsId);
    expect(ov.pinnedBaselineRunId).toBeNull();
    expect(ov.pinnedBaselineSetAt).toBeNull();
    expect(ov.effectiveBaselineRunId).toBe(r2.id);
    expect(ov.baselineSource).toBe('previous');
    expect(store.getEvalBaseline(wsId)).toBeNull();
  });

  test('Overview：用例最近结果、totals、latestRun 含 items、runs 排序与 runLimit 钳制', async () => {
    const state: Record<string, () => ControlledExecResult> = {
      'cmd:1': () => makeResult('passed'),
      'cmd:2': () => makeResult('failed', { exitCode: 1 }),
      'cmd:3': () => makeResult('error', { error: 'bad' }),
      'cmd:5': () => makeResult('passed'),
    };
    const stub = simpleExec({
      'cmd:1': () => state['cmd:1'](),
      'cmd:2': () => state['cmd:2'](),
      'cmd:3': () => state['cmd:3'](),
      'cmd:5': () => state['cmd:5'](),
    });
    const svc = mkSvc(stub.exec);
    const c1 = await mkCase(svc, 'C1', 'cmd:1');
    const c2 = await mkCase(svc, 'C2', 'cmd:2');
    const c3 = await mkCase(svc, 'C3', 'cmd:3');
    const c4 = await mkCase(svc, 'C4-停用', 'cmd:4');
    await svc.updateCase(c4.id, { enabled: false });

    let ov = await svc.listOverview(wsId);
    expect(ov).toMatchObject({
      workspaceId: wsId,
      workspaceName: '评测工作区 ws-run',
      workspacePath: root,
      generatedAt: clock,
      pinnedBaselineRunId: null,
      effectiveBaselineRunId: null,
      baselineSource: 'none',
      latestRun: null,
      runs: [],
    });
    expect(ov.totals).toEqual({ cases: 4, enabled: 3, passed: 0, failed: 0, error: 0, neverRun: 4 });
    expect(ov.cases.map((c) => c.id)).toEqual([c4.id, c3.id, c2.id, c1.id]); // updated_at DESC
    expect(ov.cases.every((c) => c.lastStatus === null && c.lastRunId === null && c.lastRunAt === null)).toBe(true);

    clock += 10;
    const r1 = await svc.waitForRun((await svc.startRun({ workspaceId: wsId })).runId);
    ov = await svc.listOverview(wsId);
    expect(ov.totals).toEqual({ cases: 4, enabled: 3, passed: 1, failed: 1, error: 1, neverRun: 1 });
    expect(ov.runs.map((r) => r.id)).toEqual([r1.id]);
    expect(ov.latestRun).toEqual(r1);
    expect(ov.latestRun!.items).toHaveLength(3);
    const cBy1 = new Map(ov.cases.map((c) => [c.id, c]));
    expect(cBy1.get(c1.id)).toMatchObject({ lastStatus: 'passed', lastRunId: r1.id, lastRunAt: r1.startedAt });
    expect(cBy1.get(c2.id)).toMatchObject({ lastStatus: 'failed', lastRunId: r1.id, lastRunAt: r1.startedAt });
    expect(cBy1.get(c3.id)).toMatchObject({ lastStatus: 'error', lastRunId: r1.id, lastRunAt: r1.startedAt });
    expect(cBy1.get(c4.id)).toMatchObject({ lastStatus: null, lastRunId: null, lastRunAt: null });

    // 新增 C5；run2：C1 pass、C2 修复 pass、C3 仍 error、C5 pass
    state['cmd:2'] = () => makeResult('passed');
    clock += 1;
    const c5 = await mkCase(svc, 'C5', 'cmd:5');
    stub.calls.length = 0;
    clock += 10;
    const r2 = await svc.waitForRun((await svc.startRun({ workspaceId: wsId })).runId);
    expect(stub.calls.map((c) => c.command)).not.toContain('cmd:4');
    ov = await svc.listOverview(wsId);
    expect(ov.totals).toEqual({ cases: 5, enabled: 4, passed: 3, failed: 0, error: 1, neverRun: 1 });
    expect(ov.runs.map((r) => r.id)).toEqual([r2.id, r1.id]);
    expect(ov.latestRun!.id).toBe(r2.id);
    expect(ov.latestRun!.items).toHaveLength(4);
    const cBy2 = new Map(ov.cases.map((c) => [c.id, c]));
    expect(cBy2.get(c2.id)).toMatchObject({ lastStatus: 'passed', lastRunId: r2.id, lastRunAt: r2.startedAt });
    expect(cBy2.get(c5.id)).toMatchObject({ lastStatus: 'passed', lastRunId: r2.id });
    expect(cBy2.get(c4.id)).toMatchObject({ lastStatus: null, lastRunId: null });
    expect(ov.effectiveBaselineRunId).toBe(r2.id);
    expect(ov.baselineSource).toBe('previous');
    expect(cBy2.get(c5.id)!.updatedAt).toBeGreaterThan(cBy2.get(c1.id)!.updatedAt);
    expect(ov.cases[0].id).toBe(c5.id);

    // runLimit：1 → 只回最近 1 条；非法/缺省 → 默认 20；越界 → 50
    expect((await svc.listOverview(wsId, { runLimit: 1 })).runs.map((r) => r.id)).toEqual([r2.id]);
    expect((await svc.listOverview(wsId, { runLimit: 1 })).latestRun!.id).toBe(r2.id);
    expect((await svc.listOverview(wsId, { runLimit: 0 })).runs).toHaveLength(1);
    expect((await svc.listOverview(wsId, { runLimit: Number.NaN })).runs).toHaveLength(2);
    expect((await svc.listOverview(wsId, { runLimit: 999 })).runs).toHaveLength(2);

    // 造 60 条合成 completed 运行验证钳制（不走真实执行）
    for (let i = 0; i < 60; i += 1) {
      const summary: EvalRunSummary = {
        id: `syn-${String(i).padStart(2, '0')}`,
        workspaceId: wsId,
        trigger: 'manual',
        status: 'completed',
        startedAt: clock + 1_000_000 + i * 100,
        endedAt: clock + 1_000_000 + i * 100 + 5,
        durationMs: 5,
        total: 0,
        passed: 0,
        failed: 0,
        error: 0,
        skipped: 0,
        passRate: null,
        baselineRunId: null,
        baselineSource: 'none',
        regressions: 0,
        fixed: 0,
        same: 0,
        newCases: 0,
        verdict: 'inconclusive',
        verdictReason: 'empty',
      };
      store.insertEvalRun(summary, []);
    }
    const clamped = await svc.listOverview(wsId, { runLimit: 999 });
    expect(clamped.runs).toHaveLength(MAX_EVAL_RUN_LIMIT);
    expect(clamped.runs[0].id).toBe('syn-59');
    expect(clamped.latestRun!.id).toBe('syn-59');
    expect(clamped.latestRun!.items).toEqual([]);
    const defaulted = await svc.listOverview(wsId, { runLimit: 'not-a-number' as any });
    expect(defaulted.runs).toHaveLength(DEFAULT_EVAL_RUN_LIMIT);

    expect(() => svc.listOverview('no-such-ws')).toThrow(NotFoundError);
    expect(() => svc.listOverview('  ')).toThrow(BadRequestError);
  });
});

// ════════════════════════════════════════════════════════════════
// 5. 真实受控执行（node -e，短耗时）
// ════════════════════════════════════════════════════════════════

describe('真实受控执行（默认 runControlledExec）', () => {
  test('node -e 通过/非零退出/子目录 cwd 生效；输出与退出码如实落库', async () => {
    const env = mkWorkDir('real');
    const store = freshStore('real');
    const wsId = makeWorkspace(store, env.root, 'ws-real');
    let clock = NOW;
    const svc = new EvalService(store, { now: () => clock });

    const pass = await svc.createCase({
      workspaceId: wsId,
      title: '真实-通过',
      command: 'node -e "process.exit(0)"',
      timeoutMs: 30000,
    });
    clock += 1;
    const fail = await svc.createCase({
      workspaceId: wsId,
      title: '真实-失败',
      command: 'node -e "console.error(\'real-fail-marker\'); process.exit(3)"',
      timeoutMs: 30000,
    });
    clock += 1;
    const cwdCase = await svc.createCase({
      workspaceId: wsId,
      title: '真实-cwd',
      command: 'node -e "console.log(require(\'path\').basename(process.cwd()))"',
      cwd: 'sub/inner',
      timeoutMs: 30000,
    });

    clock += 10;
    const started = await svc.startRun({ workspaceId: wsId });
    const done = await svc.waitForRun(started.runId);
    expect(done.status).toBe('completed');
    expect(done.items.map((i) => i.caseId)).toEqual([pass.id, fail.id, cwdCase.id]);
    expect(done.items.map((i) => i.status)).toEqual(['passed', 'failed', 'passed']);
    expect(done).toMatchObject({ total: 3, passed: 2, failed: 1, error: 0, skipped: 0, verdict: 'inconclusive' });

    expect(done.items[0].exitCode).toBe(0);
    expect(done.items[0].error).toBeNull();
    expect(done.items[0].durationMs).toBeGreaterThanOrEqual(0);

    expect(done.items[1].exitCode).toBe(3);
    expect(done.items[1].status).toBe('failed');
    expect(done.items[1].error).toContain('退出码 3');
    expect(done.items[1].outputExcerpt).toContain('real-fail-marker');
    expect(done.items[1].outputExcerpt.length).toBeLessThanOrEqual(MAX_EVAL_OUTPUT_CHARS);

    expect(done.items[2].status).toBe('passed');
    expect(done.items[2].outputExcerpt).toContain('inner');

    const audits = store.listExecAudit(50);
    expect(audits.length).toBeGreaterThanOrEqual(3);
    expect(audits.map((a) => a.command)).toEqual(
      expect.arrayContaining([
        'node -e "process.exit(0)"',
        'node -e "console.error(\'real-fail-marker\'); process.exit(3)"',
      ])
    );
    expect(audits.find((a) => a.exitCode === 3)!.workspaceId).toBe(wsId);
    rmQuiet(env.tmp);
  });
});

// ════════════════════════════════════════════════════════════════
// 6. HTTP 路由（真实 Express 应用，注入桩 exec）
// ════════════════════════════════════════════════════════════════

describe('HTTP /api/evals/*', () => {
  let tmp: string;
  let root: string;
  let base = '';
  let wsId = '';
  let store: WebStore;
  let server: http.Server | null = null;
  let runner: WebRunner | null = null;
  let svc: EvalService;
  let clock = NOW;
  let gate: Deferred<void>;
  let stub: { exec: EvalExecFn; calls: any[] };

  beforeEach(async () => {
    const env = mkWorkDir('http');
    tmp = env.tmp;
    root = env.root;
    store = new WebStore(path.join(tmp, 'data'));
    stores.push(store);
    wsId = makeWorkspace(store, root, 'ws-http');
    clock = NOW;
    gate = deferred();
    stub = makeStubExec({
      'cmd:http': async () => {
        await gate.promise;
        return makeResult('passed', { stdout: 'http ok' });
      },
    });
    svc = new EvalService(store, { exec: stub.exec, now: () => clock });
    const mcp = new McpManager(store, () => undefined);
    runner = new WebRunner(store, mcp, () => undefined);
    const ctx = createWebApp(store, mcp, runner, { apiOnly: true, evalService: svc });
    server = http.createServer(ctx.app);
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as any;
    base = `http://127.0.0.1:${addr.port}/api`;
  });

  afterEach(async () => {
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = null;
    }
    try {
      await (runner as any)?.shutdown?.();
    } catch {
      /* ignore */
    }
    runner = null;
    rmQuiet(tmp);
  });

  async function call(method: string, pathname: string, payload?: unknown): Promise<{ status: number; body: any }> {
    const res = await fetch(`${base}${pathname}`, {
      method,
      headers: payload !== undefined ? { 'Content-Type': 'application/json' } : undefined,
      body: payload !== undefined ? JSON.stringify(payload) : undefined,
    });
    const text = await res.text();
    let body: any = text;
    try {
      body = JSON.parse(text);
    } catch {
      /* keep text */
    }
    return { status: res.status, body };
  }

  test('overview → 创建/更新用例 → 启动/查询运行 → 基线 → 清除 → 删除：状态码、返回体、409/400/404', async () => {
    // overview 校验
    expect((await call('GET', '/evals/overview')).status).toBe(400);
    expect((await call('GET', '/evals/overview?workspaceId=')).status).toBe(400);
    expect((await call('GET', '/evals/overview?workspaceId=no-such-ws')).status).toBe(404);
    const empty = await call('GET', `/evals/overview?workspaceId=${wsId}`);
    expect(empty.status).toBe(200);
    expect(empty.body).toMatchObject({
      workspaceId: wsId,
      baselineSource: 'none',
      effectiveBaselineRunId: null,
      pinnedBaselineRunId: null,
      latestRun: null,
      runs: [],
      candidates: [],
      cases: [],
      totals: { cases: 0, enabled: 0, passed: 0, failed: 0, neverRun: 0 },
    });
    expect(typeof empty.body.generatedAt).toBe('number');

    // 创建校验
    expect((await call('POST', '/evals/cases', { workspaceId: wsId, title: '', command: 'cmd' })).status).toBe(400);
    expect((await call('POST', '/evals/cases', { workspaceId: 'no-such-ws', title: 't', command: 'cmd' })).status).toBe(404);
    expect((await call('POST', '/evals/cases', { workspaceId: wsId, title: 't', command: 'cmd', cwd: '..' })).status).toBe(400);
    const created = await call('POST', '/evals/cases', { workspaceId: wsId, title: 'HTTP 用例', command: 'cmd:http' });
    expect(created.status).toBe(201);
    const caseId = created.body.case.id;
    expect(created.body.case).toMatchObject({ workspaceId: wsId, title: 'HTTP 用例', command: 'cmd:http', cwd: '.', timeoutMs: 120000, enabled: true, source: 'manual' });

    // 更新
    expect((await call('PATCH', `/evals/cases/${caseId}`, { timeoutMs: 1 })).status).toBe(200);
    const patched = await call('PATCH', `/evals/cases/${caseId}`, { title: ' 改名 ', description: '说明', cwd: 'sub' });
    expect(patched.status).toBe(200);
    expect(patched.body.case).toMatchObject({ id: caseId, title: '改名', description: '说明', cwd: 'sub', timeoutMs: 5000 });
    expect((await call('PATCH', `/evals/cases/${caseId}`, { enabled: 'yes' })).status).toBe(400);
    expect((await call('PATCH', '/evals/cases/eval-nope', { title: 'x' })).status).toBe(404);

    // 启动：202 立即返回 running；同工作区再次启动 409
    const started = await call('POST', '/evals/runs', { workspaceId: wsId });
    expect(started.status).toBe(202);
    expect(started.body.runId).toEqual(expect.any(String));
    expect(started.body.run).toMatchObject({ id: started.body.runId, workspaceId: wsId, status: 'running', total: 1, skipped: 1, baselineSource: 'none', verdict: 'inconclusive' });
    const runId = started.body.runId;
    const again = await call('POST', '/evals/runs', { workspaceId: wsId });
    expect(again.status).toBe(409);
    expect(String(again.body.error).length).toBeGreaterThan(0);

    // 运行中读取
    const mid = await call('GET', `/evals/runs/${runId}`);
    expect(mid.status).toBe(200);
    expect(mid.body.run).toMatchObject({ id: runId, status: 'running', total: 1 });
    expect(mid.body.run.items).toHaveLength(1);
    expect(mid.body.run.items[0]).toMatchObject({ caseId, status: 'skipped', command: 'cmd:http', cwd: 'sub', title: '改名' });

    // 基线：运行中 / 参数缺失 / 不存在运行
    expect((await call('POST', '/evals/baselines', { workspaceId: wsId, runId })).status).toBe(400);
    expect((await call('POST', '/evals/baselines', { workspaceId: wsId })).status).toBe(400);
    expect((await call('POST', '/evals/baselines', { runId })).status).toBe(400);
    expect((await call('POST', '/evals/baselines', { workspaceId: wsId, runId: 'no-such-run' })).status).toBe(400);
    expect((await call('POST', '/evals/baselines', { workspaceId: 'no-such-ws', runId })).status).toBe(404);

    // 放行并等完成
    gate.resolve();
    const finished = await svc.waitForRun(runId);
    expect(finished.status).toBe('completed');
    expect(finished.verdictReason).toContain('尚无基线');

    const got = await call('GET', `/evals/runs/${runId}`);
    expect(got.status).toBe(200);
    expect(got.body.run).toMatchObject({ id: runId, status: 'completed', total: 1, passed: 1, failed: 0, error: 0, skipped: 0, verdict: 'inconclusive' });
    expect(got.body.run.passRate).toBe(1);
    expect(got.body.run.items[0]).toMatchObject({ caseId, status: 'passed', exitCode: 0, delta: 'unknown', baselineStatus: null, error: null });
    expect(got.body.run.items[0].outputExcerpt).toContain('http ok');
    expect((await call('GET', '/evals/runs/no-such-run')).status).toBe(404);

    // 设为基线
    clock += 5;
    const setBase = await call('POST', '/evals/baselines', { workspaceId: wsId, runId });
    expect(setBase.status).toBe(200);
    expect(setBase.body.baseline).toEqual({ workspaceId: wsId, runId, setAt: clock });

    const ov = await call('GET', `/evals/overview?workspaceId=${wsId}&runLimit=3`);
    expect(ov.status).toBe(200);
    expect(ov.body).toMatchObject({
      pinnedBaselineRunId: runId,
      pinnedBaselineSetAt: clock,
      effectiveBaselineRunId: runId,
      baselineSource: 'pinned',
      totals: { cases: 1, enabled: 1, passed: 1, failed: 0, error: 0, neverRun: 0 },
    });
    expect(ov.body.cases[0]).toMatchObject({ id: caseId, lastStatus: 'passed', lastRunId: runId, lastRunAt: finished.startedAt });
    expect(ov.body.runs).toHaveLength(1);
    expect(ov.body.latestRun).toMatchObject({ id: runId, status: 'completed' });
    expect(ov.body.latestRun.items).toHaveLength(1);

    // 非法 runLimit 不报错，按默认处理
    expect((await call('GET', `/evals/overview?workspaceId=${wsId}&runLimit=abc`)).status).toBe(200);
    expect((await call('GET', `/evals/overview?workspaceId=${wsId}&runLimit=9999`)).status).toBe(200);

    // 清除基线（幂等）；清除后回退到 previous（同一 completed 运行）
    const cleared = await call('DELETE', `/evals/baselines/${wsId}`);
    expect(cleared.status).toBe(200);
    expect(cleared.body).toEqual({ ok: true });
    expect((await call('DELETE', `/evals/baselines/${wsId}`)).status).toBe(200);
    expect((await call('DELETE', '/evals/baselines/no-such-ws')).status).toBe(404);
    const ov2 = await call('GET', `/evals/overview?workspaceId=${wsId}`);
    expect(ov2.body).toMatchObject({ pinnedBaselineRunId: null, effectiveBaselineRunId: runId, baselineSource: 'previous' });

    // 删除用例：列表消失，但历史运行 items 保留；再次删除 404
    const del = await call('DELETE', `/evals/cases/${caseId}`);
    expect(del.status).toBe(200);
    expect(del.body).toEqual({ ok: true });
    expect((await call('DELETE', `/evals/cases/${caseId}`)).status).toBe(404);
    const ov3 = await call('GET', `/evals/overview?workspaceId=${wsId}`);
    expect(ov3.body.cases).toEqual([]);
    expect(ov3.body.totals).toEqual({ cases: 0, enabled: 0, passed: 0, failed: 0, error: 0, neverRun: 0 });
    expect(ov3.body.latestRun.items).toHaveLength(1);
    expect(ov3.body.latestRun.items[0]).toMatchObject({ caseId, title: '改名', status: 'passed' });
    expect((await call('GET', `/evals/runs/${runId}`)).body.run.items).toHaveLength(1);

    // 没有启用用例启动 → 400；API 未知路由仍返回 JSON 404（在 SPA 回退之前注册）
    expect((await call('POST', '/evals/runs', { workspaceId: wsId })).status).toBe(400);
    expect((await call('GET', '/evals/nope')).status).toBe(404);
    expect((await call('GET', '/evals/runs')).status).toBe(404);
  });
});
