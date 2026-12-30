/**
 * 回归：自动流程（真实 WorkflowOrchestrator + 真实 WebRunner.runWorkflowTurn）里，
 * 编排器生成的模板提示词（start/resume/retry/打回模板/补充要求模板等，含「必须/不要」触发词）
 * 不得产出长期记忆候选；只有显式传入的用户原文（打回原因、补充要求、评审批注正文等）才会被捕获。
 * 不调用真实大模型：executeRun 用空实现替换并立即结算本轮结果。
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { WebStore } from '../store';
import { McpManager } from '../mcp';
import { WebRunner } from '../runner';
import { WorkflowOrchestrator } from '../orchestrator';
import { activateProvider, createProvider } from '../providers';

jest.setTimeout(30_000);

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length) {
    try {
      await cleanups.pop()!();
    } catch {
      /* ignore */
    }
  }
});

async function setup(label: string): Promise<{ store: WebStore; runner: WebRunner; orch: WorkflowOrchestrator; workspaceId: string }> {
  const dir = fs.mkdtempSync(path.join(process.env.STARUP_TEST_TMP || os.tmpdir(), `starup-coord-capture-${label}-`));
  const cwd = path.join(dir, 'workspace');
  fs.mkdirSync(cwd, { recursive: true });
  const store = new WebStore(path.join(dir, 'data'));
  store.setSetting('memoryAutoExtract', '1');
  const mcp = new McpManager(store, () => undefined);
  const runner = new WebRunner(store, mcp, () => undefined);
  const orch = new WorkflowOrchestrator(store, runner);
  cleanups.push(async () => {
    try {
      await runner.shutdown();
    } catch {
      /* ignore */
    }
    try {
      await mcp.shutdown();
    } catch {
      /* ignore */
    }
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
  const provider = createProvider(store, {
    name: `总控捕获测试-${label}`,
    provider: 'deepseek',
    baseUrl: 'http://127.0.0.1:1/v1',
    apiKey: 'sk-coord-capture-test',
    models: [{ id: 'mock-model', name: 'Mock Model' }],
    defaultModel: 'mock-model',
  });
  activateProvider(store, provider.id, 'mock-model');
  const workspaceId = `ws-coord-${label}`;
  store.insertWorkspace({
    id: workspaceId,
    name: `总控捕获测试工作区 ${label}`,
    path: cwd,
    baseBranch: null,
    color: '#2c5f63',
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });
  return { store, runner, orch, workspaceId };
}

/** 替换 executeRun：不调模型，立即结算本轮（失败状态不触发自动续推）并释放会话占用。 */
function stubRuns(runner: WebRunner): void {
  (runner as any).executeRun = async (sessionId: string, run: any) => {
    try {
      (runner as any).runs.delete(sessionId);
    } catch {
      /* ignore */
    }
    try {
      run?.resolveOutcome?.({ status: 'failed', error: 'stub' });
    } catch {
      /* ignore */
    }
    try {
      run?.resolveDone?.();
    } catch {
      /* ignore */
    }
  };
}

async function waitIdle(orch: WorkflowOrchestrator, taskId: string): Promise<void> {
  const started = Date.now();
  // 先等编排器真正发起这一轮（busy 占位），再等它释放。
  while (true) {
    if (!orch.getWorkflow(taskId).running) return;
    if (Date.now() - started > 10_000) throw new Error('等待总控回合结束超时');
    await new Promise((r) => setTimeout(r, 5));
  }
}

describe('总控模板提示词不产出记忆候选（显式 captureText 才捕获）', () => {
  test('start() 模板不产生候选；rework / addInstruction 的用户原文被捕获', async () => {
    const { runner, orch, workspaceId } = await setup('flow');
    stubRuns(runner);
    const created = await runner.createTask({
      workspaceId,
      title: '总控捕获回归',
      description: '',
      isolation: false,
      autoFlow: false,
    });
    const taskId = created.task.id;
    const texts = () => runner.memoryService.listCandidates({ workspaceId }).map((c) => c.text);

    // 1) autoFlow 起点 start()：注入的是「【开始任务】…必须…不要…」模板 → 不得产生任何候选
    orch.start(taskId);
    // start -> beginCoordinatorFlow 同步发起一轮（runWorkflowTurn 已经落库消息并捕获候选），再等本轮结束
    await new Promise((r) => setTimeout(r, 20));
    await waitIdle(orch, taskId);
    const afterStart = texts();
    expect(afterStart.some((t) => t.includes('【开始任务】') || t.includes('dispatch_worker'))).toBe(false);
    expect(afterStart).toEqual([]);

    // 2) rework：只捕获用户打回原因原文，不捕获【打回重做】模板
    orch.rework(taskId, '以后提交信息必须用中文');
    await new Promise((r) => setTimeout(r, 20));
    await waitIdle(orch, taskId);
    const afterRework = texts();
    expect(afterRework).toContain('以后提交信息必须用中文');
    expect(afterRework.some((t) => t.includes('【打回重做】') || t.includes('submit_report'))).toBe(false);

    // 3) addInstruction：只捕获用户补充要求原文，不捕获【补充要求】模板
    orch.addInstruction(taskId, '以后所有测试都要留下验证命令');
    await new Promise((r) => setTimeout(r, 20));
    await waitIdle(orch, taskId);
    const afterInstruction = texts();
    expect(afterInstruction).toContain('以后所有测试都要留下验证命令');
    expect(afterInstruction.some((t) => t.includes('【补充要求】') || t.includes('请纳入后续工作'))).toBe(false);
    // 之前捕获的用户原文仍在，且没有增长出模板垃圾
    expect(afterInstruction).toContain('以后提交信息必须用中文');
    expect(afterInstruction.some((t) => t.includes('【开始任务】'))).toBe(false);
  });

  test('addReviewComments / editPlan 只捕获用户原文，不捕获批注模板与「调整了任务要求」模板', async () => {
    const { store, runner, orch, workspaceId } = await setup('review');
    stubRuns(runner);
    const created = await runner.createTask({
      workspaceId,
      title: '评审批注捕获回归',
      description: '',
      isolation: false,
      autoFlow: false,
    });
    const taskId = created.task.id;
    const row = store.getSessionRow(taskId)!;
    const texts = () => runner.memoryService.listCandidates({ workspaceId }).map((c) => c.text);

    // 先让任务有 plan，处于空闲可接收补充要求的阶段
    orch.start(taskId);
    await new Promise((r) => setTimeout(r, 20));
    await waitIdle(orch, taskId);

    store.insertReviewComment({
      id: 'rc-1',
      taskId,
      filePath: 'src/a.ts',
      lineNo: 12,
      side: 'new',
      lineText: 'const x = 1;',
      body: '以后这类常量都必须提取到常量文件',
      status: 'open',
      createdAt: Date.now(),
      sentAt: null,
    });
    orch.addReviewComments(taskId);
    await new Promise((r) => setTimeout(r, 20));
    await waitIdle(orch, taskId);
    const afterComments = texts();
    expect(afterComments.some((t) => t.includes('以后这类常量都必须提取到常量文件'))).toBe(true);
    expect(afterComments.some((t) => t.includes('不要静默忽略') || t.includes('用户在改动页留下了'))).toBe(false);

    orch.editPlan(taskId, { feedback: '以后所有新增接口都必须补单元测试' });
    await new Promise((r) => setTimeout(r, 20));
    await waitIdle(orch, taskId);
    const afterEdit = texts();
    expect(afterEdit).toContain('以后所有新增接口都必须补单元测试');
    expect(afterEdit.some((t) => t.includes('用户调整了任务要求'))).toBe(false);
    expect(row.kind).toBe('task');
  });
});
