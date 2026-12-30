/**
 * 长期记忆「运行层接线」回归：任务/对话入口的用户原始文本都要经过按句候选捕获，
 * 而编排器生成的编排提示词（worker/step/review 等非 coordinator 流程轮次）不得污染候选队列。
 * 不调用真实大模型：runWorkflowTurn 的 executeRun 用空实现替换，只验证消息落库与候选捕获。
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { WebStore } from '../store';
import { McpManager } from '../mcp';
import { WebRunner } from '../runner';
import { activateProvider, createProvider } from '../providers';
import type { SessionRow } from '../types';

jest.setTimeout(30_000);

interface Env {
  store: WebStore;
  runner: WebRunner;
  workspaceId: string;
  close: () => Promise<void>;
}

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

async function setup(label: string): Promise<Env> {
  const dir = fs.mkdtempSync(path.join(process.env.STARUP_TEST_TMP || os.tmpdir(), `starup-memory-paths-${label}-`));
  const cwd = path.join(dir, 'workspace');
  fs.mkdirSync(cwd, { recursive: true });
  const store = new WebStore(path.join(dir, 'data'));
  store.setSetting('memoryAutoExtract', '1');
  const mcp = new McpManager(store, () => undefined);
  const runner = new WebRunner(store, mcp, () => undefined);
  const close = async () => {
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
  };
  cleanups.push(close);
  const provider = createProvider(store, {
    name: `记忆路径测试-${label}`,
    provider: 'deepseek',
    baseUrl: 'http://127.0.0.1:1/v1',
    apiKey: 'sk-memory-paths-test',
    models: [{ id: 'mock-model', name: 'Mock Model' }],
    defaultModel: 'mock-model',
  });
  activateProvider(store, provider.id, 'mock-model');
  const workspaceId = `ws-${label}`;
  store.insertWorkspace({
    id: workspaceId,
    name: `记忆路径测试工作区 ${label}`,
    path: cwd,
    baseBranch: null,
    color: '#2c5f63',
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });
  return { store, runner, workspaceId, close };
}

describe('长期记忆运行层接线：任务路径候选捕获', () => {
  test('(a) createTask autoFlow：>400 字长描述按句拆出候选并绑定任务与工作区', async () => {
    const { runner, workspaceId } = await setup('create-task');
    // 无触发词的长背景句把整段描述撑到 400 字以上（旧 captureCandidate 会整条丢弃）
    const filler = '这是一段普通的背景说明，用来描述现有模块的目录结构与历史遗留问题。'.repeat(20);
    const description = [
      filler,
      '以后所有提交信息必须用中文。',
      '不要自动执行 git push 到远端。',
    ].join('\n');
    expect(description.length).toBeGreaterThan(400);

    const created = await runner.createTask({
      workspaceId,
      title: '长描述任务',
      description,
      isolation: false,
      autoFlow: true,
    });
    const taskId = created.task.id;
    const cands = runner.memoryService.listCandidates({ workspaceId });
    const texts = cands.map((c) => c.text);
    expect(texts).toContain('以后所有提交信息必须用中文。');
    expect(texts).toContain('不要自动执行 git push 到远端。');
    for (const c of cands) {
      expect(c.src).toBe(taskId);
      expect(c.workspaceId).toBe(workspaceId);
      expect(c.scope).toBe('project');
    }
  });

  test('(b) startTaskFromChat：goal（及验收标准）产出候选并绑定来源会话', async () => {
    const { runner, workspaceId } = await setup('start-from-chat');
    const chat = await runner.createChatSession({ workspaceId, isolation: false });
    const started = await runner.startTaskFromChat(chat.id, {
      title: '转任务候选',
      goal: '以后所有接口都必须返回统一的 JSON 结构。',
      acceptance: ['不要修改已有公共 API 签名'],
      autoStart: false,
    });
    expect(started.task.id).toBe(chat.id);

    const cands = runner.memoryService.listCandidates({ workspaceId });
    const texts = cands.map((c) => c.text);
    expect(texts).toContain('以后所有接口都必须返回统一的 JSON 结构。');
    expect(texts.some((t) => t.includes('不要修改已有公共 API 签名'))).toBe(true);
    for (const c of cands) {
      expect(c.src).toBe(chat.id);
      expect(c.workspaceId).toBe(workspaceId);
    }
  });

  test('(c) runWorkflowTurn：仅 coordinator + 显式 captureText 才捕获用户原文；模板文本与非 coordinator 轮次不产生候选', async () => {
    const { store, runner, workspaceId } = await setup('workflow-turn');
    const newTask = async (title: string) => {
      const created = await runner.createTask({
        workspaceId,
        title,
        description: '流程轮次任务',
        isolation: false,
        autoFlow: false,
      });
      return created.task.id;
    };
    // 不真正调用模型：beginRun 排入的 executeRun 用空实现替换，并释放 runs 占用
    (runner as any).executeRun = async (sessionId: string, run: any) => {
      try {
        (runner as any).runs.delete(sessionId);
      } catch {
        /* ignore */
      }
      try {
        run?.resolveOutcome?.({ status: 'completed' });
      } catch {
        /* ignore */
      }
      try {
        run?.resolveDone?.();
      } catch {
        /* ignore */
      }
    };

    // (i) coordinator + captureText：捕获的是用户原文 captureText，注入模型的模板文本（含「必须/不要」）不进入候选
    const taskId = await newTask('流程轮次任务-捕获');
    const taskRow = store.getSessionRow(taskId)!;
    const userText = '以后所有提交都必须附带可复跑的测试命令。';
    const templateText =
      '【开始任务】请现在开始推进这个任务：必须先用 dispatch_worker 派发子代理，不要自己串行包办；完成后调用 complete_task。';
    await runner.runWorkflowTurn(
      taskId,
      templateText,
      { mode: 'coordinator', taskId, stageId: taskRow.taskStatus, stepId: null },
      { captureText: userText }
    );
    const afterCoordinator = runner.memoryService.listCandidates({ workspaceId });
    expect(afterCoordinator.map((c) => c.text)).toContain(userText);
    const coordCand = afterCoordinator.find((c) => c.text === userText);
    expect(coordCand?.src).toBe(taskId);
    expect(coordCand?.workspaceId).toBe(workspaceId);
    // 模板文本（含触发词）不得进入候选
    expect(afterCoordinator.some((c) => c.text.includes('dispatch_worker') || c.text.includes('【开始任务】'))).toBe(false);

    // (ii) coordinator 未传 captureText：即使消息文本含触发词也不产生候选（消息照常落库）
    const taskId2 = await newTask('流程轮次任务-无captureText');
    const taskRow2 = store.getSessionRow(taskId2)!;
    const templateOnly = '【打回重做】必须保留已经正确的部分，不要用 submit_report 提前宣布完成。';
    await runner.runWorkflowTurn(taskId2, templateOnly, {
      mode: 'coordinator',
      taskId: taskId2,
      stageId: taskRow2.taskStatus,
      stepId: null,
    });
    const afterNoCapture = runner.memoryService.listCandidates({ workspaceId });
    expect(afterNoCapture.length).toBe(afterCoordinator.length);
    expect(afterNoCapture.some((c) => c.text.includes('打回重做') || c.text.includes('submit_report'))).toBe(false);
    expect(
      store.listMessages(taskId2).some((m) => m.role === 'user' && m.content === templateOnly)
    ).toBe(true);

    // (iii) 非 coordinator 模式：编排器生成的提示词即便带触发词、甚至传了 captureText 也不进入候选
    const modes = [
      { mode: 'worker' as const, text: '不要修改已有公共 API 签名，必须保留所有导出函数。' },
      { mode: 'step' as const, text: '必须仅修改指定文件，不要新增依赖。' },
      { mode: 'review' as const, text: '以后评审必须给出文件路径与行号证据。' },
    ];
    const beforeCount = afterNoCapture.length;
    for (const item of modes) {
      const stepRow = (await runner.createWorkflowSession(taskRow2, {
        agentId: 'builtin-assistant',
        title: `步骤-${item.mode}`,
        description: '步骤父会话',
      })) as SessionRow;
      await runner.runWorkflowTurn(
        stepRow.id,
        item.text,
        {
          mode: item.mode,
          taskId: taskId2,
          stageId: taskRow2.taskStatus,
          stepId: `step-${item.mode}`,
        },
        { captureText: '以后所有步骤都必须附带验证命令。' }
      );
      // 消息照常落库
      const msgs = store.listMessages(stepRow.id);
      expect(msgs.some((m) => m.role === 'user' && m.content === item.text)).toBe(true);
    }
    const afterNonCoordinator = runner.memoryService.listCandidates({ workspaceId });
    expect(afterNonCoordinator.length).toBe(beforeCount);
    for (const item of modes) {
      expect(afterNonCoordinator.some((c) => c.text === item.text)).toBe(false);
    }
    expect(afterNonCoordinator.some((c) => c.text.includes('验证命令'))).toBe(false);
  });
});
