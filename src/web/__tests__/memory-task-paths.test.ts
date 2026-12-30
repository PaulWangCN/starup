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

  test('(c) runWorkflowTurn：coordinator 捕获候选，worker/step/review 编排提示不写入候选', async () => {
    const { store, runner, workspaceId } = await setup('workflow-turn');
    const created = await runner.createTask({
      workspaceId,
      title: '流程轮次任务',
      description: '',
      isolation: false,
      autoFlow: false,
    });
    const taskId = created.task.id;
    const taskRow = store.getSessionRow(taskId)!;
    // 不真正调用模型：runWorkflowTurn 之后由 beginRun 排入的 executeRun 用空实现替换
    (runner as any).executeRun = async () => undefined;

    const coordinatorText = '以后所有提交都必须附带可复跑的测试命令。';
    await runner.runWorkflowTurn(taskId, coordinatorText, {
      mode: 'coordinator',
      taskId,
      stageId: taskRow.taskStatus,
      stepId: null,
    });
    const afterCoordinator = runner.memoryService.listCandidates({ workspaceId });
    expect(afterCoordinator.map((c) => c.text)).toContain(coordinatorText);
    const coordCand = afterCoordinator.find((c) => c.text === coordinatorText);
    expect(coordCand?.src).toBe(taskId);
    expect(coordCand?.workspaceId).toBe(workspaceId);

    // 非 coordinator 模式：编排器生成的提示词（含触发词也不应进入候选）
    const modes = [
      { mode: 'worker' as const, text: '不要修改已有公共 API 签名，必须保留所有导出函数。' },
      { mode: 'step' as const, text: '必须仅修改指定文件，不要新增依赖。' },
      { mode: 'review' as const, text: '以后评审必须给出文件路径与行号证据。' },
    ];
    const beforeCount = afterCoordinator.length;
    for (const item of modes) {
      const stepRow = (await runner.createWorkflowSession(taskRow, {
        agentId: 'builtin-assistant',
        title: `步骤-${item.mode}`,
        description: '步骤父会话',
      })) as SessionRow;
      await runner.runWorkflowTurn(stepRow.id, item.text, {
        mode: item.mode,
        taskId,
        stageId: taskRow.taskStatus,
        stepId: `step-${item.mode}`,
      });
      // 消息照常落库
      const msgs = store.listMessages(stepRow.id);
      expect(msgs.some((m) => m.role === 'user' && m.content === item.text)).toBe(true);
    }
    const afterNonCoordinator = runner.memoryService.listCandidates({ workspaceId });
    expect(afterNonCoordinator.length).toBe(beforeCount);
    for (const item of modes) {
      expect(afterNonCoordinator.some((c) => c.text === item.text)).toBe(false);
    }
  });
});
