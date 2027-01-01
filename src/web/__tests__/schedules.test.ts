/**
 * StarUp 5.0 定时任务单测（不访问外网、不调用真实大模型、不启动真实定时器）。
 * 覆盖：Cron 解析与下一次触发、DOM/DOW OR 语义、闰年与不可能日期、
 *       ScheduleService 的校验/持久化/编辑/启停、到点触发 task/chat、
 *       离线补跑一次、缺口推进、连续失败自动暂停、成功清零、手动试跑、
 *       自动批准计划（防重复）、并发保护、HTTP API 读写。
 */
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { WebStore } from '../store';
import { WebRunner } from '../runner';
import { McpManager } from '../mcp';
import { createWebApp } from '../app';
import { nextCronAfter, normalizeIntervalMinutes, parseCron, validateCron } from '../cron';
import { SCHEDULE_AUTO_PAUSE_AFTER, ScheduleOrchestratorLike, ScheduleRunnerLike, ScheduleService } from '../scheduler';
import { ConflictError, Schedule } from '../types';

function local(y: number, mo: number, d: number, h = 0, m = 0, s = 0, ms = 0): Date {
  return new Date(y, mo - 1, d, h, m, s, ms);
}

const WS_ID = 'ws-test';
const WS_NAME = '测试工作区';

function freshStore(): { tmp: string; store: WebStore; wsDir: string } {
  const tmp = fs.mkdtempSync(path.join(process.env.STARUP_TEST_TMP || os.tmpdir(), 'starup-schedules-'));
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
  deleted: string[] = [];
  taskImpl: ((body: any) => Promise<{ task: { id: string; title?: string } }>) | null = null;
  chatImpl: ((body: any) => Promise<{ id: string; title?: string }>) | null = null;
  sendImpl: ((id: string, content: string) => Promise<any>) | null = null;
  deleteImpl: ((id: string) => Promise<any>) | null = null;

  async createTask(body: any): Promise<{ task: { id: string; title?: string } }> {
    this.taskCalls.push(body);
    if (this.taskImpl) return this.taskImpl(body);
    const n = this.taskCalls.length;
    return { task: { id: `task-${n}`, title: body.title } };
  }

  async createChatSession(body: any): Promise<{ id: string; title?: string }> {
    this.chatCalls.push(body);
    if (this.chatImpl) return this.chatImpl(body);
    const n = this.chatCalls.length;
    return { id: `chat-${n}`, title: body.title };
  }

  async sendMessage(id: string, content: string): Promise<any> {
    this.sent.push({ id, content });
    if (this.sendImpl) return this.sendImpl(id, content);
    return { ok: true };
  }

  async deleteSession(id: string): Promise<any> {
    this.deleted.push(id);
    if (this.deleteImpl) return this.deleteImpl(id);
    return { ok: true };
  }
}

class FakeOrchestrator implements ScheduleOrchestratorLike {
  workflows = new Map<string, any>();
  approveCalls: string[] = [];
  getWorkflow(taskId: string): any {
    return this.workflows.get(taskId) ?? { phase: 'idle' };
  }
  approvePlan(taskId: string): any {
    this.approveCalls.push(taskId);
    const wf = this.workflows.get(taskId);
    if (wf) {
      wf.plan = { ...(wf.plan || {}), approvedAt: Date.now() };
      wf.phase = 'executing';
    }
    return wf;
  }
}

describe('5.0 定时任务 — Cron 解析与下一次触发', () => {
  test('解析 5 字段：通配、列表、范围、步长；周 7 等价周日', () => {
    const f = parseCron('0 9 * * 1-5');
    expect(f.minutes).toEqual([0]);
    expect(f.hours).toEqual([9]);
    expect(f.daysOfMonth).toEqual(Array.from({ length: 31 }, (_, i) => i + 1));
    expect(f.months).toEqual(Array.from({ length: 12 }, (_, i) => i + 1));
    expect(f.daysOfWeek).toEqual([1, 2, 3, 4, 5]);
    expect(f.domRestricted).toBe(false);
    expect(f.dowRestricted).toBe(true);

    expect(parseCron('*/15 * * * *').minutes).toEqual([0, 15, 30, 45]);
    expect(parseCron('0 8-18/2 * * *').hours).toEqual([8, 10, 12, 14, 16, 18]);
    expect(parseCron('0 9,17 * * *').hours).toEqual([9, 17]);
    expect(parseCron('0 0 * * 7').daysOfWeek).toEqual([0]);
    expect(parseCron('0 0 * * 0').daysOfWeek).toEqual([0]);
    expect(parseCron('0 0 * * 5-7').daysOfWeek).toEqual([0, 5, 6]);
    expect(parseCron('  0   9   *  *  1-5 ').expr).toBe('0 9 * * 1-5');
    expect(() => parseCron('0 9 * * 7-7')).not.toThrow();
  });

  test('非法表达式给出带字段的 BadRequestError', () => {
    const bad = ['', '   ', '0 9 * *', '0 9 * * * *', '60 9 * * *', '0 24 * * *', '0 9 0 * *', '0 9 32 * *', '0 9 * 13 *', '0 9 * * 8', '*/0 * * * *', '5-1 * * * *', 'abc * * * *', '0 9 * -1 *', '0 9 * * 1,,2', '0 9 * * 1/'];
    for (const expr of bad) {
      expect(() => parseCron(expr)).toThrow(/Cron|请填写/);
    }
  });

  test('严格晚于 afterMs：整点边界不重复触发，同分钟之后跳到下一次', () => {
    const at = nextCronAfter('0 9 * * *', local(2026, 1, 1, 9, 0, 0).getTime());
    expect(at).toBe(local(2026, 1, 2, 9, 0, 0).getTime());
    const before = nextCronAfter('0 9 * * *', local(2026, 1, 1, 8, 59, 30).getTime());
    expect(before).toBe(local(2026, 1, 1, 9, 0, 0).getTime());
    const afterSameMinute = nextCronAfter('0 9 * * *', local(2026, 1, 1, 9, 0, 30).getTime());
    expect(afterSameMinute).toBe(local(2026, 1, 2, 9, 0, 0).getTime());
    const every15 = nextCronAfter('*/15 * * * *', local(2026, 1, 1, 10, 0, 0).getTime());
    expect(every15).toBe(local(2026, 1, 1, 10, 15, 0).getTime());
  });

  test('工作日：周五之后是周一', () => {
    const friday = local(2026, 1, 2, 10, 0, 0);
    expect(friday.getDay()).toBe(5);
    const next = new Date(nextCronAfter('0 9 * * 1-5', friday.getTime()) as number);
    expect(next.getDay()).toBe(1);
    expect([next.getFullYear(), next.getMonth() + 1, next.getDate(), next.getHours(), next.getMinutes()]).toEqual([2026, 1, 5, 9, 0]);
  });

  test('日与周同时受限时按 OR 语义', () => {
    const base = local(2026, 2, 7, 0, 0, 0).getTime(); // 周六
    const n1 = new Date(nextCronAfter('0 0 13 * 5', base) as number);
    expect([n1.getMonth() + 1, n1.getDate()]).toEqual([2, 13]);
    // 31 号在近期没有，但每周五满足，所以下一个是 2/13 周五而不是 3/31
    const n2 = new Date(nextCronAfter('0 0 31 * 5', base) as number);
    expect([n2.getMonth() + 1, n2.getDate(), n2.getDay()]).toEqual([2, 13, 5]);
  });

  test('闰年 2/29 可解，2/31 等不可能日期返回 null 并由 validateCron 拒绝', () => {
    const leap = nextCronAfter('0 0 29 2 *', local(2026, 3, 1, 0, 0, 0).getTime());
    expect(leap).toBe(local(2028, 2, 29, 0, 0, 0).getTime());
    expect(nextCronAfter('0 0 31 2 *', Date.now())).toBeNull();
    expect(() => validateCron('0 0 31 2 *', Date.now())).toThrow(/5 年内没有可执行时间/);
    const v = validateCron('  0  9 * * 1-5 ', local(2026, 1, 2, 10, 0, 0).getTime());
    expect(v.expr).toBe('0 9 * * 1-5');
    expect(v.nextRunAt).toBe(local(2026, 1, 5, 9, 0, 0).getTime());
  });

  test('normalizeIntervalMinutes 只接受 1..525600 的整数分钟', () => {
    expect(normalizeIntervalMinutes(1)).toBe(1);
    expect(normalizeIntervalMinutes('30')).toBe(30);
    expect(normalizeIntervalMinutes(525600)).toBe(525600);
    for (const bad of [0, -1, 1.5, 525601, 'abc', null, undefined, NaN, Infinity]) {
      expect(() => normalizeIntervalMinutes(bad)).toThrow(/运行间隔/);
    }
  });
});

describe('5.0 定时任务 — 表持久化', () => {
  let tmp = '';
  let store: WebStore;

  beforeEach(() => {
    const f = freshStore();
    tmp = f.tmp;
    store = f.store;
  });

  afterEach(() => cleanup(tmp, store));

  function row(overrides: Partial<Schedule> = {}): Schedule {
    const now = Date.now();
    return {
      id: 'sch-1',
      name: '测试任务',
      prompt: '汇总今天的变更',
      triggerType: 'cron',
      cronExpr: '0 9 * * 1-5',
      intervalMinutes: null,
      runAt: null,
      nextRunAt: now + 60000,
      enabled: true,
      autoPaused: false,
      target: 'task',
      workspaceId: null,
      workspaceName: null,
      agentId: null,
      agentName: null,
      isolation: true,
      autoApprovePlan: true,
      gateCommand: '',
      lastRunAt: null,
      lastStatus: null,
      lastError: null,
      consecutiveFailures: 0,
      createdAt: now,
      updatedAt: now,
      ...overrides,
    };
  }

  test('插入、读取、列表、更新（部分字段 + 空值）、级联删除运行记录', () => {
    store.insertSchedule(row());
    store.insertSchedule(row({ id: 'sch-2', name: '第二个', triggerType: 'interval', cronExpr: null, intervalMinutes: 15, enabled: false }));
    expect(store.listScheduleRows().map((s) => s.id)).toEqual(['sch-1', 'sch-2']);
    expect(store.getScheduleRow('sch-2')!.intervalMinutes).toBe(15);
    expect(store.getScheduleRow('sch-2')!.enabled).toBe(false);
    expect(store.getScheduleRow('missing')).toBeNull();

    const updated = store.updateScheduleRow('sch-1', {
      name: '改名',
      cronExpr: null,
      triggerType: 'once',
      runAt: 123456789,
      nextRunAt: 123456789,
      enabled: false,
      autoPaused: true,
      lastStatus: 'failed',
      lastError: 'boom',
      consecutiveFailures: 3,
    })!;
    expect(updated.name).toBe('改名');
    expect(updated.triggerType).toBe('once');
    expect(updated.cronExpr).toBeNull();
    expect(updated.intervalMinutes).toBeNull();
    expect(updated.runAt).toBe(123456789);
    expect(updated.nextRunAt).toBe(123456789);
    expect(updated.enabled).toBe(false);
    expect(updated.autoPaused).toBe(true);
    expect(updated.lastStatus).toBe('failed');
    expect(updated.lastError).toBe('boom');
    expect(updated.consecutiveFailures).toBe(3);

    const now = Date.now();
    store.insertScheduleRun({
      id: 'sr-1',
      scheduleId: 'sch-1',
      scheduleName: '改名',
      trigger: 'schedule',
      status: 'started',
      target: 'task',
      scheduledFor: now,
      startedAt: now,
      finishedAt: now,
      sessionId: null,
      taskId: 'task-1',
      autoApprovePlan: true,
      summary: '已创建任务',
      error: null,
    });
    store.insertScheduleRun({
      id: 'sr-2',
      scheduleId: 'sch-2',
      scheduleName: '第二个',
      trigger: 'manual',
      status: 'failed',
      target: 'chat',
      scheduledFor: now,
      startedAt: now + 1,
      finishedAt: now + 2,
      sessionId: 'chat-1',
      taskId: null,
      autoApprovePlan: false,
      summary: '',
      error: '模型错误',
    });
    expect(store.getScheduleRun('sr-1')!.taskId).toBe('task-1');
    expect(store.listScheduleRuns('sch-1').map((r) => r.id)).toEqual(['sr-1']);
    expect(store.listScheduleRuns().map((r) => r.id)).toEqual(['sr-2', 'sr-1']);
    expect(store.listScheduleRuns(undefined, 1).map((r) => r.id)).toEqual(['sr-2']);
    expect(store.getScheduleRun('sr-2')).toMatchObject({ trigger: 'manual', status: 'failed', target: 'chat', error: '模型错误' });

    expect(store.deleteScheduleRow('sch-1')).toBe(true);
    expect(store.deleteScheduleRow('sch-1')).toBe(false);
    expect(store.getScheduleRow('sch-1')).toBeNull();
    expect(store.listScheduleRuns('sch-1')).toEqual([]);
    expect(store.listScheduleRuns('sch-2')).toHaveLength(1);
  });

  test('listDueScheduleRows 只返回启用且到期的记录，按时间排序', () => {
    const now = Date.now();
    store.insertSchedule(row({ id: 'late', nextRunAt: now + 5000 }));
    store.insertSchedule(row({ id: 'due-late', nextRunAt: now }));
    store.insertSchedule(row({ id: 'due-early', nextRunAt: now - 1000 }));
    store.insertSchedule(row({ id: 'disabled', nextRunAt: now - 5000, enabled: false }));
    store.insertSchedule(row({ id: 'null-next', nextRunAt: null }));
    expect(store.listDueScheduleRows(now).map((s) => s.id)).toEqual(['due-early', 'due-late']);
  });
});

describe('5.0 定时任务 — 创建/编辑/启停校验', () => {
  let tmp = '';
  let store: WebStore;
  let runner: FakeRunner;
  let orchestrator: FakeOrchestrator;
  let svc: ScheduleService;
  const changes: Array<[string, string | undefined]> = [];

  beforeEach(() => {
    const f = freshStore();
    tmp = f.tmp;
    store = f.store;
    runner = new FakeRunner();
    orchestrator = new FakeOrchestrator();
    changes.length = 0;
    svc = new ScheduleService(store, runner, orchestrator, (entity, id) => changes.push([entity, id]), 60_000);
  });

  afterEach(() => cleanup(tmp, store));

  test('创建 interval：默认值、显式工作区、非 Git 工作区自动关闭隔离', async () => {
    const before = Date.now();
    const s = await svc.createSchedule({ workspaceId: WS_ID, prompt: '整理昨晚的失败任务\n并汇报', triggerType: 'interval', intervalMinutes: 15 });
    expect(s.id).toMatch(/^sch-/);
    expect(s.name).toBe('整理昨晚的失败任务');
    expect(s.enabled).toBe(true);
    expect(s.autoPaused).toBe(false);
    expect(s.target).toBe('task');
    expect(s.agentId).toBe('builtin-assistant');
    expect(s.workspaceId).toBe(WS_ID);
    expect(s.workspaceName).toBe(WS_NAME);
    expect(s.agentName).toBe('总控助手');
    expect(s.isolation).toBe(false);
    // 无人值守默认不自动批准计划（失败关闭），必须显式开启
    expect(s.autoApprovePlan).toBe(false);
    expect(s.consecutiveFailures).toBe(0);
    expect(s.nextRunAt).toBeGreaterThanOrEqual(before + 15 * 60000);
    expect(s.nextRunAt!).toBeLessThanOrEqual(Date.now() + 15 * 60000);
    expect(changes).toContainEqual(['schedules', s.id]);
    expect(svc.getSchedule(s.id)).toMatchObject({ id: s.id, name: '整理昨晚的失败任务' });
    expect(svc.listSchedules()).toHaveLength(1);
    expect(svc.meta().autoPauseAfter).toBe(5);
    expect(typeof svc.meta().timezone).toBe('string');
    expect(svc.meta().timezone.length).toBeGreaterThan(0);
  });

  test('创建校验：prompt、name、触发字段、目标、工作区、隔离（固定总控）', async () => {
    await expect(svc.createSchedule({ workspaceId: WS_ID, prompt: '', triggerType: 'interval', intervalMinutes: 5 } as any)).rejects.toThrow(/任务内容/);
    await expect(svc.createSchedule({ workspaceId: WS_ID, prompt: 'x'.repeat(20001), triggerType: 'interval', intervalMinutes: 5 })).rejects.toThrow(/过长/);
    await expect(svc.createSchedule({ workspaceId: WS_ID, prompt: 'x'.repeat(121), name: 'x'.repeat(121), triggerType: 'interval', intervalMinutes: 5 })).rejects.toThrow(/名称过长/);
    await expect(svc.createSchedule({ workspaceId: WS_ID, prompt: 'x', triggerType: 'hourly' as any } as any)).rejects.toThrow(/触发方式/);
    await expect(svc.createSchedule({ workspaceId: WS_ID, prompt: 'x' } as any)).rejects.toThrow(/请选择触发方式/);
    await expect(svc.createSchedule({ workspaceId: WS_ID, prompt: 'x', triggerType: 'cron', cronExpr: '0 9 * *' })).rejects.toThrow(/Cron/);
    await expect(svc.createSchedule({ workspaceId: WS_ID, prompt: 'x', triggerType: 'cron', cronExpr: '0 0 31 2 *' })).rejects.toThrow(/5 年内没有可执行时间/);
    await expect(svc.createSchedule({ workspaceId: WS_ID, prompt: 'x', triggerType: 'interval', intervalMinutes: 0 })).rejects.toThrow(/运行间隔/);
    await expect(svc.createSchedule({ workspaceId: WS_ID, prompt: 'x', triggerType: 'once', runAt: Date.now() - 1000 })).rejects.toThrow(/晚于当前时间/);
    await expect(svc.createSchedule({ workspaceId: WS_ID, prompt: 'x', triggerType: 'once', runAt: 'not-a-date' as any })).rejects.toThrow(/不是合法时间/);
    await expect(svc.createSchedule({ workspaceId: WS_ID, prompt: 'x', triggerType: 'interval', intervalMinutes: 5, target: 'nope' as any })).rejects.toThrow(/运行目标/);
    await expect(svc.createSchedule({ prompt: 'x', triggerType: 'interval', intervalMinutes: 5, workspaceId: 'missing' })).rejects.toThrow(/工作区不存在/);
    await expect(svc.createSchedule({ workspaceId: WS_ID, prompt: 'x', triggerType: 'interval', intervalMinutes: 5, isolation: true })).rejects.toThrow(/不能开启隔离工作树/);
    await expect(svc.createSchedule({ workspaceId: WS_ID, prompt: 'x', triggerType: 'interval', intervalMinutes: 5, autoApprovePlan: 'yes' as any })).rejects.toThrow(/autoApprovePlan 必须是布尔值/);

    // Agent 管理已删除：定时任务固定使用内置总控，请求传入的历史/未知 agentId 被忽略而不是报错
    const legacyAgent = await svc.createSchedule({ workspaceId: WS_ID, prompt: '旧 agentId 回退总控', triggerType: 'interval', intervalMinutes: 5, agentId: 'missing' });
    expect(legacyAgent.agentId).toBe('builtin-assistant');
    expect(legacyAgent.agentName).toBe('总控助手');
    svc.removeSchedule(legacyAgent.id);

    // 失败请求不应留下任何任务
    expect(svc.listSchedules()).toHaveLength(0);
  });

  test('chat 目标强制关闭隔离；once/cron 字段归一化', async () => {
    const chat = await svc.createSchedule({
      workspaceId: WS_ID,
      prompt: '汇报今日进展',
      triggerType: 'cron',
      cronExpr: '  0   9 * * 1-5 ',
      target: 'chat',
      isolation: true,
      intervalMinutes: 99,
    } as any);
    expect(chat.target).toBe('chat');
    expect(chat.isolation).toBe(false);
    expect(chat.cronExpr).toBe('0 9 * * 1-5');
    expect(chat.intervalMinutes).toBeNull();
    expect(chat.runAt).toBeNull();
    expect(chat.nextRunAt).toBeGreaterThan(Date.now());

    const runAt = Date.now() + 2 * 60000;
    const once = await svc.createSchedule({ workspaceId: WS_ID, prompt: '一次性提醒', triggerType: 'once', runAt, cronExpr: '0 9 * * *' } as any);
    expect(once.runAt).toBe(runAt);
    expect(once.nextRunAt).toBe(runAt);
    expect(once.cronExpr).toBeNull();
    expect(once.intervalMinutes).toBeNull();

    const named = await svc.createSchedule({ workspaceId: WS_ID, prompt: 'p', name: '  自定义名称  ', triggerType: 'interval', intervalMinutes: 1 });
    expect(named.name).toBe('自定义名称');
    const unsaved = await svc.createSchedule({ workspaceId: WS_ID, prompt: 'p', name: '   ', triggerType: 'interval', intervalMinutes: 1 });
    expect(unsaved.name).toBe('p');
  });

  test('编辑：仅改名称/prompt 不动 nextRunAt；改触发配置重算并清掉无关字段', async () => {
    const s = await svc.createSchedule({ workspaceId: WS_ID, prompt: '原名', triggerType: 'cron', cronExpr: '0 9 * * 1-5' });
    const next0 = s.nextRunAt;
    const renamed = await svc.updateSchedule(s.id, { name: '新名称', prompt: '新内容' });
    expect(renamed.name).toBe('新名称');
    expect(renamed.prompt).toBe('新内容');
    expect(renamed.triggerType).toBe('cron');
    expect(renamed.cronExpr).toBe('0 9 * * 1-5');
    expect(renamed.nextRunAt).toBe(next0);
    expect(renamed.updatedAt).toBeGreaterThanOrEqual(s.updatedAt);

    // 改触发类型为 interval，补齐 intervalMinutes；旧 cron 字段清空。
    const asInterval = await svc.updateSchedule(s.id, { triggerType: 'interval', intervalMinutes: 30 });
    expect(asInterval.triggerType).toBe('interval');
    expect(asInterval.cronExpr).toBeNull();
    expect(asInterval.intervalMinutes).toBe(30);
    expect(asInterval.nextRunAt).toBeGreaterThan(Date.now() + 29 * 60000);

    // 改回 cron 未提供 cronExpr：原 cronExpr 已在切换时清空，应报错且不改动记录。
    await expect(svc.updateSchedule(s.id, { triggerType: 'cron' })).rejects.toThrow(/Cron 表达式/);
    expect(svc.getSchedule(s.id).triggerType).toBe('interval');

    const asCron = await svc.updateSchedule(s.id, { triggerType: 'cron', cronExpr: '30 8 * * *' });
    expect(asCron.cronExpr).toBe('30 8 * * *');
    expect(asCron.intervalMinutes).toBeNull();
    const nextCron = asCron.nextRunAt!;
    const d = new Date(nextCron);
    expect([d.getHours(), d.getMinutes()]).toEqual([8, 30]);

    // 格式错误的更新不应破坏原记录。
    await expect(svc.updateSchedule(s.id, { cronExpr: '99 * * * *' })).rejects.toThrow(/Cron/);
    expect(svc.getSchedule(s.id).cronExpr).toBe('30 8 * * *');
    expect(svc.getSchedule(s.id).nextRunAt).toBe(nextCron);
    await expect(svc.updateSchedule(s.id, { prompt: '   ' })).rejects.toThrow(/任务内容/);
    await expect(svc.updateSchedule('missing', { name: 'x' })).rejects.toThrow(/定时任务不存在/);
  });

  test('pause/resume：暂停清空 nextRunAt；恢复重算并清零失败；单次过期拒绝恢复', async () => {
    const s = await svc.createSchedule({ workspaceId: WS_ID, prompt: 'p', triggerType: 'interval', intervalMinutes: 10 });
    store.updateScheduleRow(s.id, { consecutiveFailures: 2, autoPaused: true, lastError: '旧错误', enabled: false, nextRunAt: null });
    // 暂停中的任务再次 pause 应幂等
    const paused = svc.pauseSchedule(s.id);
    expect(paused.enabled).toBe(false);
    expect(paused.autoPaused).toBe(false);
    expect(paused.nextRunAt).toBeNull();
    expect(paused.consecutiveFailures).toBe(2);

    const resumed = await svc.resumeSchedule(s.id);
    expect(resumed.enabled).toBe(true);
    expect(resumed.autoPaused).toBe(false);
    expect(resumed.consecutiveFailures).toBe(0);
    expect(resumed.lastError).toBeNull();
    expect(resumed.nextRunAt).toBeGreaterThan(Date.now());
    // 已在运行中再次 resume 幂等
    const again = await svc.resumeSchedule(s.id);
    expect(again.nextRunAt).toBe(resumed.nextRunAt);

    const active = svc.pauseSchedule(s.id);
    expect(active.enabled).toBe(false);
    expect(active.nextRunAt).toBeNull();
    expect(active.autoPaused).toBe(false);

    const once = await svc.createSchedule({ workspaceId: WS_ID, prompt: '一次性', triggerType: 'once', runAt: Date.now() + 60 * 60 * 1000 });
    svc.pauseSchedule(once.id);
    store.updateScheduleRow(once.id, { runAt: Date.now() - 1000 });
    await expect(svc.resumeSchedule(once.id)).rejects.toThrow(/晚于当前时间/);
    expect(svc.getSchedule(once.id).enabled).toBe(false);

    expect(() => svc.pauseSchedule('missing')).toThrow(/定时任务不存在/);
    await expect(svc.resumeSchedule('missing')).rejects.toThrow(/定时任务不存在/);
  });

  test('PATCH enabled 切换等价启停；删除任务会同时清理运行记录', async () => {
    const s = await svc.createSchedule({ workspaceId: WS_ID, prompt: 'p', triggerType: 'interval', intervalMinutes: 10 });
    const off = await svc.updateSchedule(s.id, { enabled: false });
    expect(off.enabled).toBe(false);
    expect(off.nextRunAt).toBeNull();
    const on = await svc.updateSchedule(s.id, { enabled: true });
    expect(on.enabled).toBe(true);
    expect(on.nextRunAt).toBeGreaterThan(Date.now());

    store.insertScheduleRun({
      id: 'sr-x',
      scheduleId: s.id,
      scheduleName: s.name,
      trigger: 'manual',
      status: 'started',
      target: 'task',
      scheduledFor: Date.now(),
      startedAt: Date.now(),
      finishedAt: Date.now(),
      sessionId: null,
      taskId: 'task-x',
      autoApprovePlan: true,
      summary: '',
      error: null,
    });
    svc.removeSchedule(s.id);
    expect(store.getScheduleRow(s.id)).toBeNull();
    expect(store.listScheduleRuns(s.id)).toEqual([]);
    expect(() => svc.removeSchedule(s.id)).toThrow(/定时任务不存在/);
    expect(() => svc.listRuns(s.id)).toThrow(/定时任务不存在/);
    expect(svc.listRuns()).toHaveLength(0);
  });
});

describe('5.0 定时任务 — 到点触发、失败保护与自动批准', () => {
  let tmp = '';
  let store: WebStore;
  let runner: FakeRunner;
  let orchestrator: FakeOrchestrator;
  let svc: ScheduleService;

  beforeEach(() => {
    const f = freshStore();
    tmp = f.tmp;
    store = f.store;
    runner = new FakeRunner();
    orchestrator = new FakeOrchestrator();
    svc = new ScheduleService(store, runner, orchestrator, () => {}, 60_000);
  });

  afterEach(() => cleanup(tmp, store));

  test('单次任务：未到点不触发；到点触发一次并自动停用', async () => {
    const runAt = Date.now() + 60_000;
    const s = await svc.createSchedule({ workspaceId: WS_ID, prompt: '发布前检查', name: '上线检查', triggerType: 'once', runAt, autoApprovePlan: true });
    expect(await svc.tick(runAt - 1000)).toEqual([]);
    expect(runner.taskCalls).toHaveLength(0);

    const runs = await svc.tick(runAt);
    expect(runs).toHaveLength(1);
    const run = runs[0];
    expect(run).toMatchObject({ scheduleId: s.id, scheduleName: '上线检查', trigger: 'schedule', status: 'started', target: 'task', scheduledFor: runAt, taskId: 'task-1', autoApprovePlan: true, error: null });
    expect(run.summary).toContain('已创建任务');
    expect(runner.taskCalls).toHaveLength(1);
    expect(runner.taskCalls[0]).toMatchObject({
      description: '发布前检查',
      workspaceId: WS_ID,
      agentId: 'builtin-assistant',
      isolation: false,
      autoFlow: true,
    });
    expect(runner.taskCalls[0].title).toContain('上线检查');
    expect(runner.taskCalls[0].title).toMatch(/\d{2}-\d{2} \d{2}:\d{2}/);

    const after = svc.getSchedule(s.id);
    expect(after.enabled).toBe(false);
    expect(after.autoPaused).toBe(false);
    expect(after.nextRunAt).toBeNull();
    expect(after.lastStatus).toBe('started');
    expect(after.lastRunAt).toBeGreaterThan(0);
    expect(after.consecutiveFailures).toBe(0);
    expect(after.lastError).toBeNull();

    // 已停用后不再触发
    expect(await svc.tick(runAt + 60_000)).toEqual([]);
    expect(runner.taskCalls).toHaveLength(1);
    expect(svc.listRuns(s.id)).toHaveLength(1);
  });

  test('interval 任务：离线错过多次只补跑一次，nextRunAt 对齐间隔并严格晚于 now', async () => {
    const s = await svc.createSchedule({ workspaceId: WS_ID, prompt: '定期巡检', triggerType: 'interval', intervalMinutes: 5 });
    const anchor = s.nextRunAt!;
    const now = anchor + 12 * 60000 + 1000; // 已错过 5m、10m 两次
    const runs = await svc.tick(now);
    expect(runs).toHaveLength(1);
    expect(runs[0].scheduledFor).toBe(anchor);
    expect(runner.taskCalls).toHaveLength(1);
    const after = svc.getSchedule(s.id);
    expect(after.enabled).toBe(true);
    // (now - anchor) = 12m1s => floor(12m1s/5m)=2 => 第 3 个间隔：anchor + 15m
    expect(after.nextRunAt).toBe(anchor + 15 * 60000);
    expect(after.nextRunAt!).toBeGreaterThan(now);

    // 下一轮未到点不跑
    expect(await svc.tick(anchor + 14 * 60000)).toEqual([]);
    const second = await svc.tick(anchor + 15 * 60000);
    expect(second).toHaveLength(1);
    expect(second[0].scheduledFor).toBe(anchor + 15 * 60000);
    expect(svc.getSchedule(s.id).nextRunAt).toBe(anchor + 20 * 60000);
    expect(runner.taskCalls).toHaveLength(2);
  });

  test('cron 任务：到点触发后 nextRunAt 推进到下一次触发时间', async () => {
    const s = await svc.createSchedule({ workspaceId: WS_ID, prompt: '每日早报', triggerType: 'cron', cronExpr: '0 9 * * *' });
    const due = s.nextRunAt!;
    const runs = await svc.tick(due);
    expect(runs).toHaveLength(1);
    expect(runs[0].status).toBe('started');
    expect(svc.getSchedule(s.id).nextRunAt).toBe(nextCronAfter('0 9 * * *', due));
    expect(svc.getSchedule(s.id).enabled).toBe(true);
    expect(await svc.tick(due)).toEqual([]);
    expect(runner.taskCalls).toHaveLength(1);
  });

  test('chat 目标：新建对话并发送 prompt；固定由内置总控执行', async () => {
    const s = await svc.createSchedule({ workspaceId: WS_ID, prompt: '总结今天的收件箱', triggerType: 'interval', intervalMinutes: 60, target: 'chat' });
    const due = s.nextRunAt!;
    const runs = await svc.tick(due);
    expect(runs).toHaveLength(1);
    const run = runs[0];
    expect(run).toMatchObject({ status: 'started', target: 'chat', sessionId: 'chat-1', taskId: null, error: null });
    expect(run.summary).toBe('已发起对话');
    expect(runner.chatCalls).toHaveLength(1);
    expect(runner.chatCalls[0]).toMatchObject({ title: expect.stringContaining(s.name), workspaceId: WS_ID, isolation: false });
    expect(runner.chatCalls[0].agentId).toBe('builtin-assistant');
    expect(runner.taskCalls).toHaveLength(0);
    expect(runner.sent).toEqual([{ id: 'chat-1', content: '总结今天的收件箱' }]);
    expect(runner.deleted).toEqual([]);
    expect(svc.getSchedule(s.id).lastStatus).toBe('started');
  });

  test('chat 发起失败：清理空会话，记录 failed 与错误，保持后续补跑', async () => {
    runner.sendImpl = async () => {
      throw new Error('模型调用失败');
    };
    const s = await svc.createSchedule({ workspaceId: WS_ID, prompt: '会失败', triggerType: 'interval', intervalMinutes: 10, target: 'chat' });
    const runs = await svc.tick(s.nextRunAt! + 1000);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ status: 'failed', sessionId: null, taskId: null, error: '模型调用失败' });
    expect(runner.deleted).toEqual(['chat-1']);
    const after = svc.getSchedule(s.id);
    expect(after.enabled).toBe(true);
    expect(after.lastStatus).toBe('failed');
    expect(after.lastError).toBe('模型调用失败');
    expect(after.consecutiveFailures).toBe(1);
    expect(after.nextRunAt).toBeGreaterThan(s.nextRunAt! + 1000);
  });

  test('task 创建失败：写 failed 运行、累计失败；成功一次后清零', async () => {
    runner.taskImpl = async () => {
      throw new Error('尚未配置模型');
    };
    const s = await svc.createSchedule({ workspaceId: WS_ID, prompt: '会失败', triggerType: 'interval', intervalMinutes: 10 });
    let now = s.nextRunAt! + 1000;
    await svc.tick(now);
    await svc.tick(now + 1);
    expect(runner.taskCalls).toHaveLength(1);
    let cur = svc.getSchedule(s.id);
    expect(cur.enabled).toBe(true);
    expect(cur.consecutiveFailures).toBe(1);
    expect(cur.lastStatus).toBe('failed');
    expect(cur.lastError).toBe('尚未配置模型');
    expect(svc.listRuns(s.id)[0]).toMatchObject({ status: 'failed', error: '尚未配置模型', taskId: null });

    // 第二次手动触发到期（把 nextRunAt 拨到 now+2000 再推进）再失败一次。
    store.updateScheduleRow(s.id, { nextRunAt: now + 2000 });
    const runs = await svc.tick(now + 3000);
    expect(runs[0].status).toBe('failed');
    cur = svc.getSchedule(s.id);
    expect(cur.consecutiveFailures).toBe(2);

    // 成功后清零并恢复 lastError。
    runner.taskImpl = null;
    now = cur.nextRunAt!;
    const ok = await svc.tick(now + 1000);
    expect(ok[0].status).toBe('started');
    cur = svc.getSchedule(s.id);
    expect(cur.consecutiveFailures).toBe(0);
    expect(cur.lastError).toBeNull();
    expect(cur.lastStatus).toBe('started');
    expect(cur.autoPaused).toBe(false);
  });

  test(`连续失败 ${SCHEDULE_AUTO_PAUSE_AFTER} 次自动暂停；后续 tick 不再触发；resume 后恢复`, async () => {
    runner.taskImpl = async () => {
      throw new Error('持续失败');
    };
    const s = await svc.createSchedule({ workspaceId: WS_ID, prompt: '坏任务', triggerType: 'interval', intervalMinutes: 10 });
    expect(SCHEDULE_AUTO_PAUSE_AFTER).toBe(5);
    let due = s.nextRunAt!;
    for (let i = 1; i <= SCHEDULE_AUTO_PAUSE_AFTER; i++) {
      const runs = await svc.tick(due + 1000);
      expect(runs[0].status).toBe('failed');
      const cur = svc.getSchedule(s.id);
      expect(cur.consecutiveFailures).toBe(i);
      if (i < SCHEDULE_AUTO_PAUSE_AFTER) {
        expect(cur.enabled).toBe(true);
        expect(cur.autoPaused).toBe(false);
        due = cur.nextRunAt!;
      } else {
        expect(cur.enabled).toBe(false);
        expect(cur.autoPaused).toBe(true);
        expect(cur.nextRunAt).toBeNull();
        expect(cur.lastError).toBe('持续失败');
      }
    }
    expect(runner.taskCalls).toHaveLength(SCHEDULE_AUTO_PAUSE_AFTER);
    expect(svc.listRuns(s.id)).toHaveLength(SCHEDULE_AUTO_PAUSE_AFTER);
    expect(await svc.tick(Date.now() + 365 * 24 * 60 * 60 * 1000)).toEqual([]);
    expect(runner.taskCalls).toHaveLength(SCHEDULE_AUTO_PAUSE_AFTER);

    // 自动暂停后手动立即运行：仍失败，但不改变停用/自动暂停状态（防无限重试）。
    const manual = await svc.runNow(s.id);
    expect(manual).toMatchObject({ trigger: 'manual', status: 'failed', error: '持续失败' });
    let cur = svc.getSchedule(s.id);
    expect(cur.enabled).toBe(false);
    expect(cur.autoPaused).toBe(true);
    expect(cur.consecutiveFailures).toBe(SCHEDULE_AUTO_PAUSE_AFTER + 1);
    expect(runner.taskCalls).toHaveLength(SCHEDULE_AUTO_PAUSE_AFTER + 1);

    // 恢复：清零失败并重新计算下次触发。
    runner.taskImpl = null;
    const resumed = await svc.resumeSchedule(s.id);
    expect(resumed.enabled).toBe(true);
    expect(resumed.autoPaused).toBe(false);
    expect(resumed.consecutiveFailures).toBe(0);
    expect(resumed.lastError).toBeNull();
    expect(resumed.nextRunAt).toBeGreaterThan(Date.now());
    const runs = await svc.tick(resumed.nextRunAt! + 1000);
    expect(runs[0].status).toBe('started');
    cur = svc.getSchedule(s.id);
    expect(cur.consecutiveFailures).toBe(0);
    expect(cur.lastStatus).toBe('started');
  });

  test('手动立即运行：paused 也可试跑且不改 nextRunAt / enabled；运行记录 trigger=manual', async () => {
    const s = await svc.createSchedule({ workspaceId: WS_ID, prompt: '试跑一下', name: '试跑', triggerType: 'interval', intervalMinutes: 10 });
    const next0 = s.nextRunAt;
    const resumedBefore = svc.getSchedule(s.id);
    const run = await svc.runNow(s.id);
    expect(run).toMatchObject({ trigger: 'manual', status: 'started', target: 'task', taskId: 'task-1' });
    // scheduledFor 为手动触发的时刻；execute 内会再取一次 startedAt，两次 Date.now() 可能差 1ms
    expect(run.scheduledFor).toBeLessThanOrEqual(run.startedAt);
    expect(run.startedAt - run.scheduledFor).toBeLessThan(1000);
    let cur = svc.getSchedule(s.id);
    expect(cur.nextRunAt).toBe(resumedBefore.nextRunAt);
    expect(cur.enabled).toBe(true);
    expect(runner.taskCalls).toHaveLength(1);

    const paused = svc.pauseSchedule(s.id);
    const beforePaused = { nextRunAt: paused.nextRunAt, enabled: paused.enabled };
    const run2 = await svc.runNow(s.id);
    expect(run2.status).toBe('started');
    cur = svc.getSchedule(s.id);
    expect(cur.enabled).toBe(false);
    expect(cur.nextRunAt).toBeNull();
    expect(beforePaused).toEqual({ nextRunAt: null, enabled: false });
    expect(runner.taskCalls).toHaveLength(2);

    // 手动运行也写审计，按时间倒序。
    const runs = svc.listRuns(s.id);
    expect(runs.map((r) => r.trigger)).toEqual(['manual', 'manual']);
    expect(svc.listRuns(undefined, 1).map((r) => r.id)).toEqual([run2.id]);
    await expect(svc.runNow('missing')).rejects.toThrow(/定时任务不存在/);
  });

  test('自动批准：仅启用且 autoApprovePlan 的任务，plan_review 且 pauseKind=plan_review 时批准一次', async () => {
    let createdId = '';
    runner.taskImpl = async (body) => {
      createdId = `task-auto-${runner.taskCalls.length}`;
      orchestrator.workflows.set(createdId, {
        phase: 'plan_review',
        plan: { pauseKind: 'plan_review', approvedAt: null },
      });
      return { task: { id: createdId, title: body.title } };
    };
    const auto = await svc.createSchedule({ workspaceId: WS_ID, prompt: '自动批准', triggerType: 'interval', intervalMinutes: 10, autoApprovePlan: true });
    const manualApproval = await svc.createSchedule({ workspaceId: WS_ID, prompt: '人工确认', triggerType: 'interval', intervalMinutes: 10, autoApprovePlan: false });
    // 只触发自动批准的任务：把另一个暂停，避免同时到点。
    svc.pauseSchedule(manualApproval.id);
    await svc.tick(auto.nextRunAt!);
    const wf = orchestrator.workflows.get(createdId)!;
    expect(wf.phase).toBe('plan_review');
    expect(wf.plan.approvedAt).toBeNull();

    // 下一轮巡检发现 plan_review 并批准。
    await svc.tick(auto.nextRunAt! + 5000);
    expect(orchestrator.approveCalls).toEqual([createdId]);
    expect(orchestrator.workflows.get(createdId)!.plan.approvedAt).toBeGreaterThan(0);
    // 再次巡检不会重复调用。
    await svc.tick(auto.nextRunAt! + 10_000);
    await svc.tick(auto.nextRunAt! + 15_000);
    expect(orchestrator.approveCalls).toEqual([createdId]);

    // autoApprovePlan=false 的任务即使停在 plan_review 也不自动批准。
    await svc.resumeSchedule(manualApproval.id);
    const tasks: string[] = [];
    runner.taskImpl = async () => {
      const id = `task-manual-${runner.taskCalls.length}`;
      tasks.push(id);
      orchestrator.workflows.set(id, { phase: 'plan_review', plan: { pauseKind: 'plan_review', approvedAt: null } });
      return { task: { id, title: '人工确认' } };
    };
    const cur = svc.getSchedule(manualApproval.id);
    await svc.tick(cur.nextRunAt!);
    expect(tasks).toHaveLength(1);
    await svc.tick(cur.nextRunAt! + 5000);
    expect(orchestrator.approveCalls).toEqual([createdId]);

    // 不是 plan_review 暂停（如 ask 等待中）不自动批准。
    runner.taskImpl = async () => {
      const id = 'task-ask';
      orchestrator.workflows.set(id, { phase: 'plan_review', plan: { pauseKind: 'ask', approvedAt: null } });
      return { task: { id, title: '等待回答' } };
    };
    const ask = await svc.createSchedule({ workspaceId: WS_ID, prompt: '等待回答', triggerType: 'once', runAt: Date.now() + 60_000, autoApprovePlan: true });
    await svc.tick(ask.nextRunAt!);
    await svc.tick(ask.nextRunAt! + 5000);
    expect(orchestrator.approveCalls).toEqual([createdId]);
  });

  test('并发保护：同一任务运行中，手动运行与删除报 ConflictError，定时 tick 不重复触发', async () => {
    let release!: (v: { task: { id: string; title?: string } }) => void;
    const gate = new Promise<{ task: { id: string; title?: string } }>((resolve) => {
      release = resolve;
    });
    runner.taskImpl = async () => gate;
    const s = await svc.createSchedule({ workspaceId: WS_ID, prompt: '慢任务', triggerType: 'interval', intervalMinutes: 10 });
    const due = s.nextRunAt!;
    const tickPromise = svc.tick(due);
    // 等 createTask 被调用，此时运行中的标记仍被占用。
    for (let i = 0; i < 50 && runner.taskCalls.length === 0; i++) await new Promise((r) => setTimeout(r, 2));
    expect(runner.taskCalls).toHaveLength(1);
    await expect(svc.runNow(s.id)).rejects.toBeInstanceOf(ConflictError);
    expect(() => svc.removeSchedule(s.id)).toThrow(ConflictError);

    // 运行期间到点的另一次 tick 不会再次创建。
    store.updateScheduleRow(s.id, { nextRunAt: due });
    expect(await svc.tick(due + 1)).toEqual([]);
    expect(runner.taskCalls).toHaveLength(1);

    release({ task: { id: 'task-slow', title: '慢任务' } });
    const runs = await tickPromise;
    expect(runs).toHaveLength(1);
    expect(runs[0].status).toBe('started');
    expect(runs[0].taskId).toBe('task-slow');
    svc.removeSchedule(s.id);
    expect(store.getScheduleRow(s.id)).toBeNull();
  });
});

describe('5.0 定时任务 — HTTP API 读写', () => {
  let tmp = '';
  let store: WebStore;
  let mcp: McpManager;
  let runner: WebRunner;
  let server: http.Server;
  let base = '';
  let closeSse: () => void = () => {};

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
    const noop = () => undefined;
    mcp = new McpManager(store, noop);
    runner = new WebRunner(store, mcp, noop);
    const ctx = createWebApp(store, mcp, runner, { apiOnly: true });
    closeSse = ctx.closeSse;
    server = http.createServer(ctx.app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address() as any;
    base = `http://127.0.0.1:${addr.port}/api`;
  });

  afterAll(async () => {
    try {
      closeSse();
    } catch {
      /* ignore */
    }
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

  test('CRUD/启停/运行记录接口：合法返回形状、非法输入 400、不存在 404', async () => {
    const list0 = await api('GET', '/schedules');
    expect(list0.status).toBe(200);
    expect(list0.data.schedules).toEqual([]);
    expect(list0.data.meta.autoPauseAfter).toBe(5);
    expect(typeof list0.data.meta.timezone).toBe('string');

    const bad = await api('POST', '/schedules', { prompt: '每天早报', triggerType: 'cron', cronExpr: '0 9 * *' });
    expect(bad.status).toBe(400);
    expect(String(bad.data.error)).toContain('Cron');
    expect((await api('POST', '/schedules', { prompt: '', triggerType: 'interval', intervalMinutes: 5 })).status).toBe(400);
    expect((await api('POST', '/schedules', { prompt: 'x', triggerType: 'interval', intervalMinutes: 0 })).status).toBe(400);
    expect((await api('POST', '/schedules', { prompt: 'x', triggerType: 'once', runAt: 1 })).status).toBe(400);

    const noWorkspace = await api('POST', '/schedules', { name: '缺工作区', prompt: '巡检', triggerType: 'interval', intervalMinutes: 15 });
    expect(noWorkspace.status).toBe(400);
    expect(String(noWorkspace.data.error)).toContain('请选择工作区');
    const created = await api('POST', '/schedules', { name: '每 15 分钟巡检', prompt: '巡检', triggerType: 'interval', intervalMinutes: 15, workspaceId: WS_ID });
    expect(created.status).toBe(201);
    const s = created.data.schedule;
    expect(s).toMatchObject({ name: '每 15 分钟巡检', prompt: '巡检', triggerType: 'interval', intervalMinutes: 15, enabled: true, target: 'task', isolation: false, workspaceId: WS_ID, workspaceName: WS_NAME });
    expect(s.nextRunAt).toBeGreaterThan(Date.now());

    const patched = await api('PATCH', `/schedules/${s.id}`, { name: '工作日早报', triggerType: 'cron', cronExpr: '0 9 * * 1-5' });
    expect(patched.status).toBe(200);
    expect(patched.data.schedule).toMatchObject({ name: '工作日早报', triggerType: 'cron', cronExpr: '0 9 * * 1-5', intervalMinutes: null, enabled: true });
    expect(patched.data.schedule.nextRunAt).toBeGreaterThan(Date.now());
    expect((await api('PATCH', `/schedules/${s.id}`, { cronExpr: 'bad' })).status).toBe(400);
    const patchEmptyWs = await api('PATCH', `/schedules/${s.id}`, { workspaceId: '' });
    expect(patchEmptyWs.status).toBe(400);
    expect(String(patchEmptyWs.data.error)).toContain('请选择工作区');
    const patchNullWs = await api('PATCH', `/schedules/${s.id}`, { workspaceId: null });
    expect(patchNullWs.status).toBe(400);
    expect(String(patchNullWs.data.error)).toContain('请选择工作区');

    const paused = await api('POST', `/schedules/${s.id}/pause`);
    expect(paused.status).toBe(200);
    expect(paused.data.schedule).toMatchObject({ enabled: false, nextRunAt: null });
    const resumed = await api('POST', `/schedules/${s.id}/resume`);
    expect(resumed.status).toBe(200);
    expect(resumed.data.schedule.enabled).toBe(true);
    expect(resumed.data.schedule.nextRunAt).toBeGreaterThan(Date.now());

    expect((await api('GET', `/schedules/${s.id}/runs`)).data).toEqual({ runs: [] });
    expect((await api('GET', '/schedules/runs?limit=5')).data).toEqual({ runs: [] });

    // 运行一次：本测试库未配置模型，createTask 应失败，API 返回 200 + ok=false + run.error。
    const run = await api('POST', `/schedules/${s.id}/run`);
    expect(run.status).toBe(200);
    expect(run.data.ok).toBe(false);
    expect(run.data.run).toMatchObject({ scheduleId: s.id, trigger: 'manual', status: 'failed', target: 'task', taskId: null });
    expect(String(run.data.run.error).length).toBeGreaterThan(0);
    expect(String(run.data.error)).toBe(run.data.run.error);
    const afterRun = (await api('GET', `/schedules/${s.id}`)).data.schedule;
    expect(afterRun.lastStatus).toBe('failed');
    expect(afterRun.consecutiveFailures).toBe(1);
    expect(afterRun.enabled).toBe(true);
    const runs = await api('GET', `/schedules/${s.id}/runs?limit=10`);
    expect(runs.data.runs).toHaveLength(1);
    expect(runs.data.runs[0].status).toBe('failed');
    expect((await api('GET', '/schedules/runs')).data.runs).toHaveLength(1);

    // 单次过去时间、缺失对象、非法 limit 的边界。
    expect((await api('GET', '/schedules/missing')).status).toBe(404);
    expect((await api('POST', '/schedules/missing/pause')).status).toBe(404);
    expect((await api('POST', '/schedules/missing/resume')).status).toBe(404);
    expect((await api('POST', '/schedules/missing/run')).status).toBe(404);
    expect((await api('DELETE', '/schedules/missing')).status).toBe(404);
    expect((await api('GET', '/schedules/missing/runs')).status).toBe(404);
    expect((await api('GET', '/schedules/runs?limit=abc')).data.runs).toHaveLength(1);

    const del = await api('DELETE', `/schedules/${s.id}`);
    expect(del.status).toBe(200);
    expect(del.data).toEqual({ ok: true });
    expect((await api('GET', '/schedules')).data.schedules).toEqual([]);
    expect((await api('GET', `/schedules/${s.id}/runs`)).status).toBe(404);
  });

  test('chat target 强制关闭隔离；autoPaused 字段可序列化透传', async () => {
    const res = await api('POST', '/schedules', {
      prompt: '对话任务',
      triggerType: 'interval',
      intervalMinutes: 30,
      workspaceId: WS_ID,
      target: 'chat',
      isolation: true,
      autoApprovePlan: false,
    });
    expect(res.status).toBe(201);
    expect(res.data.schedule).toMatchObject({ target: 'chat', isolation: false, autoApprovePlan: false, enabled: true, autoPaused: false });
    // Agent 管理已删除：定时对话固定由内置总控承担
    expect(res.data.schedule.agentId).toBe('builtin-assistant');
    expect(res.data.schedule.agentName).toBe('总控助手');
    expect((await api('DELETE', `/schedules/${res.data.schedule.id}`)).status).toBe(200);
  });
});
