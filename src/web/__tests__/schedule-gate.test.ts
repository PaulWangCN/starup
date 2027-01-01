/**
 * 定时任务前置检查（gate）单测：不访问外网、不调用真实大模型、不启动真实定时器。
 * 覆盖：gateCommand 校验/持久化/清空、退出码 0 放行、非 0 / 超时 / 执行出错跳过、
 *       跳过不消耗模型额度与不计入连续失败、手动 runNow、chat 目标、真实受控执行。
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { WebStore } from '../store';
import { ControlledExecResult } from '../sandbox';
import { SCHEDULE_AUTO_PAUSE_AFTER, SCHEDULE_GATE_TIMEOUT_MS, ScheduleOrchestratorLike, ScheduleRunnerLike, ScheduleService } from '../scheduler';
import { Schedule } from '../types';

const WS_ID = 'ws-test';
const WS_NAME = '测试工作区';

function freshStore(): { tmp: string; store: WebStore; wsDir: string } {
  const tmp = fs.mkdtempSync(path.join(process.env.STARUP_TEST_TMP || os.tmpdir(), 'starup-schedule-gate-'));
  const wsDir = path.join(tmp, 'workspace');
  fs.mkdirSync(wsDir, { recursive: true });
  const store = new WebStore(path.join(tmp, 'data'));
  const now = Date.now();
  store.insertWorkspace({ id: WS_ID, name: WS_NAME, path: wsDir, baseBranch: null, color: null, gitHabit: '', createdAt: now, updatedAt: now });
  return { tmp, store, wsDir };
}

function cleanup(tmp: string, store: WebStore): void {
  try {
    store.close();
  } catch {
    /* ignore */
  }
  fs.rmSync(tmp, { recursive: true, force: true });
}

class FakeRunner implements ScheduleRunnerLike {
  taskCalls: any[] = [];
  chatCalls: any[] = [];
  sent: Array<{ id: string; content: string }> = [];

  async createTask(body: any): Promise<{ task: { id: string; title?: string } }> {
    this.taskCalls.push(body);
    return { task: { id: `task-${this.taskCalls.length}`, title: body.title } };
  }

  async createChatSession(body: any): Promise<{ id: string; title?: string }> {
    this.chatCalls.push(body);
    return { id: `chat-${this.chatCalls.length}`, title: body.title };
  }

  async sendMessage(id: string, content: string): Promise<any> {
    this.sent.push({ id, content });
    return { ok: true };
  }

  async deleteSession(): Promise<any> {
    return { ok: true };
  }
}

class FakeOrchestrator implements ScheduleOrchestratorLike {
  getWorkflow(): any {
    return { phase: 'idle' };
  }
  approvePlan(): any {
    return null;
  }
}

/** 构造受控执行结果（默认退出码 0）。 */
function execResult(patch: { exitCode?: number | null; timedOut?: boolean; stdout?: string; stderr?: string; error?: string } = {}): ControlledExecResult {
  const { exitCode = 0, timedOut = false, stdout = '', stderr = '', error } = patch;
  return {
    success: exitCode === 0 && !timedOut,
    stdout,
    stderr,
    error,
    metadata: {
      backend: 'local',
      backendSetting: 'local',
      exitCode: timedOut ? null : exitCode,
      signal: null,
      durationMs: 5,
      timedOut,
      aborted: false,
      truncated: false,
    },
  };
}

type GateCall = { command: string; cwd: string; timeoutMs: number; maxOutput: number };

/** 可编排的假 gate 执行器：记录调用并按预设返回/抛错。 */
function makeGateExec(impl: (call: GateCall) => Promise<ControlledExecResult> | ControlledExecResult): {
  calls: GateCall[];
  fn: (opts: GateCall) => Promise<ControlledExecResult>;
} {
  const calls: GateCall[] = [];
  const fn = async (opts: GateCall) => {
    calls.push(opts);
    return impl(opts);
  };
  return { calls, fn };
}

function scheduleLiteral(over: Partial<Schedule> = {}): Schedule {
  const now = Date.now();
  return {
    id: 'sch-gate-fixture',
    name: '前置检查夹具',
    prompt: '做点事',
    triggerType: 'interval',
    cronExpr: null,
    intervalMinutes: 10,
    runAt: null,
    nextRunAt: now + 60_000,
    enabled: true,
    autoPaused: false,
    target: 'task',
    workspaceId: null,
    workspaceName: null,
    agentId: 'builtin-assistant',
    agentName: null,
    isolation: false,
    autoApprovePlan: false,
    gateCommand: '',
    lastRunAt: null,
    lastStatus: null,
    lastError: null,
    consecutiveFailures: 0,
    createdAt: now,
    updatedAt: now,
    ...over,
  };
}

// ════════════════════════════════════════════════════════════════
// 1. 校验与持久化
// ════════════════════════════════════════════════════════════════

describe('定时任务前置检查 — 校验与持久化', () => {
  let tmp = '';
  let store: WebStore;
  let wsDir = '';
  let runner: FakeRunner;
  let svc: ScheduleService;

  beforeEach(() => {
    const f = freshStore();
    tmp = f.tmp;
    store = f.store;
    wsDir = f.wsDir;
    runner = new FakeRunner();
    svc = new ScheduleService(store, runner, new FakeOrchestrator(), () => {}, 60_000);
  });

  afterEach(() => cleanup(tmp, store));

  test('创建：默认空串、去首尾空白、null/空串归一、store 行字段透传', async () => {
    const plain = await svc.createSchedule({ workspaceId: WS_ID, prompt: 'p', triggerType: 'interval', intervalMinutes: 5 });
    expect(plain.gateCommand).toBe('');
    expect(store.getScheduleRow(plain.id)!.gateCommand).toBe('');

    const withGate = await svc.createSchedule({
      workspaceId: WS_ID,
      prompt: 'p',
      triggerType: 'interval',
      intervalMinutes: 5,
      gateCommand: '  git diff --quiet HEAD -- . || exit 1  ',
    });
    expect(withGate.gateCommand).toBe('git diff --quiet HEAD -- . || exit 1');
    expect(store.getScheduleRow(withGate.id)!.gateCommand).toBe('git diff --quiet HEAD -- . || exit 1');
    expect(svc.getSchedule(withGate.id).gateCommand).toBe('git diff --quiet HEAD -- . || exit 1');

    const blank = await svc.createSchedule({ workspaceId: WS_ID, prompt: 'p', triggerType: 'interval', intervalMinutes: 5, gateCommand: '   ' });
    expect(blank.gateCommand).toBe('');
    const nulled = await svc.createSchedule({ workspaceId: WS_ID, prompt: 'p', triggerType: 'interval', intervalMinutes: 5, gateCommand: null });
    expect(nulled.gateCommand).toBe('');

    // 插入-读取往返（含旧行默认值）
    store.insertSchedule(scheduleLiteral({ id: 'sch-legacy-gate' }));
    expect(store.getScheduleRow('sch-legacy-gate')!.gateCommand).toBe('');
    expect(svc.listSchedules().filter((s) => s.gateCommand !== '')).toHaveLength(1);
  });

  test('创建校验：非字符串与超长报 BadRequest 且不留任务', async () => {
    await expect(
      svc.createSchedule({ workspaceId: WS_ID, prompt: 'p', triggerType: 'interval', intervalMinutes: 5, gateCommand: 123 as any })
    ).rejects.toThrow(/前置检查脚本必须是字符串/);
    await expect(
      svc.createSchedule({ workspaceId: WS_ID, prompt: 'p', triggerType: 'interval', intervalMinutes: 5, gateCommand: ['a'] as any })
    ).rejects.toThrow(/前置检查脚本必须是字符串/);
    await expect(
      svc.createSchedule({ workspaceId: WS_ID, prompt: 'p', triggerType: 'interval', intervalMinutes: 5, gateCommand: true as any })
    ).rejects.toThrow(/前置检查脚本必须是字符串/);
    await expect(
      svc.createSchedule({ workspaceId: WS_ID, prompt: 'p', triggerType: 'interval', intervalMinutes: 5, gateCommand: 'x'.repeat(2001) })
    ).rejects.toThrow(/前置检查脚本过长/);
    expect(svc.listSchedules()).toHaveLength(0);

    // 恰好 2000 字符合法
    const max = await svc.createSchedule({ workspaceId: WS_ID, prompt: 'p', triggerType: 'interval', intervalMinutes: 5, gateCommand: 'y'.repeat(2000) });
    expect(max.gateCommand).toHaveLength(2000);
  });

  test('更新：设置 / 清空 / 未传保留原值；非法值不改动', async () => {
    const s = await svc.createSchedule({ workspaceId: WS_ID, prompt: 'p', triggerType: 'interval', intervalMinutes: 5 });

    const set = await svc.updateSchedule(s.id, { gateCommand: '  node -e "process.exit(0)" ' });
    expect(set.gateCommand).toBe('node -e "process.exit(0)"');
    expect(store.getScheduleRow(s.id)!.gateCommand).toBe('node -e "process.exit(0)"');

    // 只改名称不动 gate
    const renamed = await svc.updateSchedule(s.id, { name: '改名' });
    expect(renamed.gateCommand).toBe('node -e "process.exit(0)"');

    // 非法值报错且不落库
    await expect(svc.updateSchedule(s.id, { gateCommand: 42 as any })).rejects.toThrow(/前置检查脚本必须是字符串/);
    await expect(svc.updateSchedule(s.id, { gateCommand: 'z'.repeat(2001) })).rejects.toThrow(/前置检查脚本过长/);
    expect(store.getScheduleRow(s.id)!.gateCommand).toBe('node -e "process.exit(0)"');

    // 空串 / 空白 / null 清空
    expect((await svc.updateSchedule(s.id, { gateCommand: '' })).gateCommand).toBe('');
    await svc.updateSchedule(s.id, { gateCommand: 'echo hi' });
    expect((await svc.updateSchedule(s.id, { gateCommand: '   ' })).gateCommand).toBe('');
    await svc.updateSchedule(s.id, { gateCommand: 'echo hi' });
    expect((await svc.updateSchedule(s.id, { gateCommand: null })).gateCommand).toBe('');
    expect(store.getScheduleRow(s.id)!.gateCommand).toBe('');
  });
});

// ════════════════════════════════════════════════════════════════
// 2. 执行语义（注入假 gate 执行器）
// ════════════════════════════════════════════════════════════════

describe('定时任务前置检查 — 执行语义', () => {
  let tmp = '';
  let store: WebStore;
  let wsDir = '';
  let runner: FakeRunner;
  let svc: ScheduleService;

  beforeEach(() => {
    const f = freshStore();
    tmp = f.tmp;
    store = f.store;
    wsDir = f.wsDir;
    runner = new FakeRunner();
    svc = new ScheduleService(store, runner, new FakeOrchestrator(), () => {}, 60_000);
  });

  afterEach(() => cleanup(tmp, store));

  const withGate = (impl: (call: GateCall) => Promise<ControlledExecResult> | ControlledExecResult) => {
    const g = makeGateExec(impl);
    svc.gateExec = g.fn;
    return g;
  };

  test('未配置前置检查：不调用 gate 执行器，直接创建任务 started', async () => {
    const g = withGate(() => execResult({ exitCode: 1 }));
    const s = await svc.createSchedule({ workspaceId: WS_ID, prompt: '跑一下', triggerType: 'interval', intervalMinutes: 5 });
    const run = (await svc.runNow(s.id))!;
    expect(run.status).toBe('started');
    expect(run.taskId).toBe('task-1');
    expect(g.calls).toHaveLength(0);
    expect(runner.taskCalls).toHaveLength(1);
  });

  test('退出码 0：放行并创建任务；gate 收到命令、工作区目录与 60s 超时', async () => {
    const g = withGate(() => execResult({ exitCode: 0 }));
    const s = await svc.createSchedule({ workspaceId: WS_ID, prompt: '跑一下', triggerType: 'interval', intervalMinutes: 5, gateCommand: 'node -e "process.exit(0)"' });
    const run = (await svc.runNow(s.id))!;
    expect(run.status).toBe('started');
    expect(run.taskId).toBe('task-1');
    expect(run.error).toBeNull();
    expect(runner.taskCalls).toHaveLength(1);
    expect(g.calls).toHaveLength(1);
    expect(g.calls[0].command).toBe('node -e "process.exit(0)"');
    expect(g.calls[0].timeoutMs).toBe(SCHEDULE_GATE_TIMEOUT_MS);
    expect(SCHEDULE_GATE_TIMEOUT_MS).toBe(60_000);
    expect(path.resolve(g.calls[0].cwd)).toBe(path.resolve(wsDir));
    expect(g.calls[0].maxOutput).toBeGreaterThan(0);
    expect(svc.getSchedule(s.id)).toMatchObject({ lastStatus: 'started', consecutiveFailures: 0 });
  });

  test('退出码非 0：skipped、不调用 runner、不增加失败计数、不自动暂停', async () => {
    const g = withGate(() => execResult({ exitCode: 1, stderr: '工作区有未提交改动\n' }));
    const s = await svc.createSchedule({
      workspaceId: WS_ID,
      prompt: '跑一下',
      triggerType: 'interval',
      intervalMinutes: 5,
      gateCommand: 'git diff --quiet HEAD -- . || exit 1',
    });
    const next0 = s.nextRunAt;
    const run = (await svc.runNow(s.id))!;
    expect(g.calls).toHaveLength(1);
    expect(runner.taskCalls).toHaveLength(0);
    expect(run).toMatchObject({ scheduleId: s.id, trigger: 'manual', status: 'skipped', target: 'task', taskId: null, sessionId: null });
    expect(run.summary).toBe('前置检查未通过（退出码 1），已跳过本次运行');
    expect(run.error).toContain('工作区有未提交改动');
    expect(run.error!.length).toBeLessThanOrEqual(500);

    const after = svc.getSchedule(s.id);
    expect(after.lastStatus).toBe('skipped');
    expect(after.lastError).toBeNull();
    expect(after.lastRunAt).toBe(run.startedAt);
    expect(after.consecutiveFailures).toBe(0);
    expect(after.enabled).toBe(true);
    expect(after.autoPaused).toBe(false);
    // 手动运行不改触发节奏
    expect(after.nextRunAt).toBe(next0);
    expect(svc.listRuns(s.id)).toHaveLength(1);
    expect(svc.listRuns(s.id)[0].status).toBe('skipped');
  });

  test('已有失败计数时跳过：不清零、不加一、不触发自动暂停', async () => {
    withGate(() => execResult({ exitCode: 2 }));
    const s = await svc.createSchedule({ workspaceId: WS_ID, prompt: '跑一下', triggerType: 'interval', intervalMinutes: 5, gateCommand: 'exit 2' });
    store.updateScheduleRow(s.id, { consecutiveFailures: SCHEDULE_AUTO_PAUSE_AFTER - 1 });
    for (let i = 0; i < 3; i++) {
      const run = (await svc.runNow(s.id))!;
      expect(run.status).toBe('skipped');
    }
    const after = svc.getSchedule(s.id);
    expect(after.consecutiveFailures).toBe(SCHEDULE_AUTO_PAUSE_AFTER - 1);
    expect(after.enabled).toBe(true);
    expect(after.autoPaused).toBe(false);
    expect(after.nextRunAt).not.toBeNull();
  });

  test('超时：skipped 且摘要说明超时', async () => {
    withGate(() => execResult({ timedOut: true, error: '命令执行超时（60000ms）' }));
    const s = await svc.createSchedule({ workspaceId: WS_ID, prompt: '跑一下', triggerType: 'interval', intervalMinutes: 5, gateCommand: 'sleep 999' });
    const run = (await svc.runNow(s.id))!;
    expect(run.status).toBe('skipped');
    expect(run.summary).toBe('前置检查超时（60 秒），已跳过本次运行');
    expect(run.error).toContain('超时');
    expect(runner.taskCalls).toHaveLength(0);
    expect(svc.getSchedule(s.id)).toMatchObject({ lastStatus: 'skipped', consecutiveFailures: 0, lastError: null });
  });

  test('执行出错（抛异常 / 退出码缺失）：skipped，不向上抛，也不计失败', async () => {
    svc.gateExec = async () => {
      throw new Error('spawn 失败：ENOENT');
    };
    const s = await svc.createSchedule({ workspaceId: WS_ID, prompt: '跑一下', triggerType: 'interval', intervalMinutes: 5, gateCommand: 'no-such-binary' });
    const run = (await svc.runNow(s.id))!;
    expect(run.status).toBe('skipped');
    expect(run.summary).toBe('前置检查执行出错，已跳过本次运行');
    expect(run.error).toContain('spawn 失败');
    expect(runner.taskCalls).toHaveLength(0);
    expect(svc.getSchedule(s.id)).toMatchObject({ lastStatus: 'skipped', consecutiveFailures: 0, enabled: true, autoPaused: false });

    withGate(() => execResult({ exitCode: null }));
    const run2 = (await svc.runNow(s.id))!;
    expect(run2.status).toBe('skipped');
    expect(run2.summary).toBe('前置检查执行出错，已跳过本次运行');
    expect(runner.taskCalls).toHaveLength(0);
  });

  test('工作区被删除：无法定位目录时 skipped 并说明原因', async () => {
    withGate(() => execResult({ exitCode: 0 }));
    const s = await svc.createSchedule({ workspaceId: WS_ID, prompt: '跑一下', triggerType: 'interval', intervalMinutes: 5, gateCommand: 'echo ok' });
    store.updateScheduleRow(s.id, { workspaceId: 'workspace-gone' });
    const run = (await svc.runNow(s.id))!;
    expect(run.status).toBe('skipped');
    expect(run.summary).toContain('前置检查未能定位工作区');
    expect(run.error).toContain('工作区');
    expect(runner.taskCalls).toHaveLength(0);
  });

  test('error 摘要截断到 500 字以内并保留尾部', async () => {
    withGate(() => execResult({ exitCode: 3, stderr: `HEAD-${'x'.repeat(2000)}-TAIL-MARK` }));
    const s = await svc.createSchedule({ workspaceId: WS_ID, prompt: '跑一下', triggerType: 'interval', intervalMinutes: 5, gateCommand: 'exit 3' });
    const run = (await svc.runNow(s.id))!;
    expect(run.status).toBe('skipped');
    expect(run.error!.length).toBeLessThanOrEqual(500);
    expect(run.error!.startsWith('…')).toBe(true);
    expect(run.error!.endsWith('-TAIL-MARK')).toBe(true);
  });

  test('chat 目标同样受前置检查约束：不通过时不创建对话、不发消息', async () => {
    withGate(() => execResult({ exitCode: 1 }));
    const s = await svc.createSchedule({ workspaceId: WS_ID, prompt: '汇报', triggerType: 'interval', intervalMinutes: 5, target: 'chat', gateCommand: 'exit 1' });
    const run = (await svc.runNow(s.id))!;
    expect(run.status).toBe('skipped');
    expect(run.target).toBe('chat');
    expect(runner.chatCalls).toHaveLength(0);
    expect(runner.sent).toHaveLength(0);
  });

  test('定时触发（tick）：跳过时仍推进 nextRunAt、写运行历史、不消耗额度', async () => {
    const g = withGate(() => execResult({ exitCode: 4 }));
    const s = await svc.createSchedule({ workspaceId: WS_ID, prompt: '定期巡检', triggerType: 'interval', intervalMinutes: 5, gateCommand: 'exit 4' });
    const anchor = s.nextRunAt!;
    const runs = await svc.tick(anchor);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ scheduleId: s.id, trigger: 'schedule', status: 'skipped', scheduledFor: anchor, taskId: null });
    expect(runs[0].summary).toContain('退出码 4');
    expect(g.calls).toHaveLength(1);
    expect(runner.taskCalls).toHaveLength(0);
    const after = svc.getSchedule(s.id);
    expect(after.nextRunAt).toBe(anchor + 5 * 60000);
    expect(after.enabled).toBe(true);
    expect(after.autoPaused).toBe(false);
    expect(after.consecutiveFailures).toBe(0);
    expect(after.lastStatus).toBe('skipped');
    expect(after.lastError).toBeNull();
    expect(svc.listRuns(s.id)).toHaveLength(1);

    // 下一次到点仍会再检查：gate 变通过后正常创建任务
    svc.gateExec = async () => execResult({ exitCode: 0 });
    const runs2 = await svc.tick(anchor + 5 * 60000);
    expect(runs2).toHaveLength(1);
    expect(runs2[0].status).toBe('started');
    expect(runner.taskCalls).toHaveLength(1);
    expect(svc.getSchedule(s.id).lastStatus).toBe('started');
  });

  test('构造参数可注入 gateExec（等价于覆盖字段）', async () => {
    const g = makeGateExec(() => execResult({ exitCode: 1, stderr: '不满足条件' }));
    const local = new ScheduleService(store, runner, new FakeOrchestrator(), () => {}, 60_000, { gateExec: g.fn });
    const s = await local.createSchedule({ workspaceId: WS_ID, prompt: '跑一下', triggerType: 'interval', intervalMinutes: 5, gateCommand: 'exit 1' });
    const run = (await local.runNow(s.id))!;
    expect(run.status).toBe('skipped');
    expect(g.calls).toHaveLength(1);
    expect(runner.taskCalls).toHaveLength(0);
  });
});

// ════════════════════════════════════════════════════════════════
// 3. 真实受控执行（默认 runControlledExec）
// ════════════════════════════════════════════════════════════════

describe('定时任务前置检查 — 真实受控执行', () => {
  let tmp = '';
  let store: WebStore;
  let wsDir = '';
  let runner: FakeRunner;
  let svc: ScheduleService;

  beforeEach(() => {
    const f = freshStore();
    tmp = f.tmp;
    store = f.store;
    wsDir = f.wsDir;
    runner = new FakeRunner();
    svc = new ScheduleService(store, runner, new FakeOrchestrator(), () => {}, 60_000);
  });

  afterEach(() => cleanup(tmp, store));

  test('默认 runControlledExec：退出码 0 放行并创建任务', async () => {
    const s = await svc.createSchedule({
      workspaceId: WS_ID,
      prompt: '跑一下',
      triggerType: 'interval',
      intervalMinutes: 5,
      gateCommand: 'node -e "process.exit(0)"',
    });
    const run = (await svc.runNow(s.id))!;
    expect(run.status).toBe('started');
    expect(run.taskId).toBe('task-1');
    expect(runner.taskCalls).toHaveLength(1);
    expect(svc.getSchedule(s.id)).toMatchObject({ lastStatus: 'started', consecutiveFailures: 0, lastError: null });
  });

  test('默认 runControlledExec：非 0 退出跳过并附 stderr 摘要，模型侧完全不被调用', async () => {
    const s = await svc.createSchedule({
      workspaceId: WS_ID,
      prompt: '跑一下',
      triggerType: 'interval',
      intervalMinutes: 5,
      gateCommand: 'node -e "console.error(\'gate-stderr-marker\'); process.exit(7)"',
    });
    const run = (await svc.runNow(s.id))!;
    expect(run.status).toBe('skipped');
    expect(run.summary).toBe('前置检查未通过（退出码 7），已跳过本次运行');
    expect(run.error).toContain('gate-stderr-marker');
    expect(run.error!.length).toBeLessThanOrEqual(500);
    expect(run.taskId).toBeNull();
    expect(run.sessionId).toBeNull();
    expect(runner.taskCalls).toHaveLength(0);
    expect(runner.chatCalls).toHaveLength(0);
    const after = svc.getSchedule(s.id);
    expect(after.lastStatus).toBe('skipped');
    expect(after.lastError).toBeNull();
    expect(after.consecutiveFailures).toBe(0);
    expect(after.enabled).toBe(true);
    expect(after.autoPaused).toBe(false);
    expect(svc.listRuns(s.id).map((r) => r.status)).toEqual(['skipped']);
  });

  test('默认 runControlledExec：脚本确实在工作区目录执行（cwd 生效）', async () => {
    fs.writeFileSync(path.join(wsDir, 'gate-marker.txt'), 'ok', 'utf8');
    const s = await svc.createSchedule({
      workspaceId: WS_ID,
      prompt: '跑一下',
      triggerType: 'interval',
      intervalMinutes: 5,
      gateCommand: 'node -e "process.exit(require(\'fs\').existsSync(\'gate-marker.txt\') ? 0 : 1)"',
    });
    const run = (await svc.runNow(s.id))!;
    expect(run.status).toBe('started');
    expect(runner.taskCalls).toHaveLength(1);
  });
});
