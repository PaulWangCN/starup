/**
 * 回归：候选记忆机制已移除。
 * 用户消息 / 任务描述命中「记住 / 以后 / 不要 / 必须」等触发词时不再产生任何候选，
 * memory_candidates 表保持不变（无写入），会话摘要也不含 [candidates] 段。
 * 不调用真实大模型：executeRun 用空实现替换并立即结算本轮结果。
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { WebStore } from '../store';
import { McpManager } from '../mcp';
import { WebRunner } from '../runner';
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

async function setup(label: string): Promise<{ store: WebStore; runner: WebRunner; workspaceId: string }> {
  const dir = fs.mkdtempSync(path.join(process.env.STARUP_TEST_TMP || os.tmpdir(), `starup-memory-no-cands-${label}-`));
  const cwd = path.join(dir, 'workspace');
  fs.mkdirSync(cwd, { recursive: true });
  const store = new WebStore(path.join(dir, 'data'));
  const mcp = new McpManager(store, () => undefined);
  const runner = new WebRunner(store, mcp, () => undefined);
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
    name: `无候选记忆测试-${label}`,
    provider: 'deepseek',
    baseUrl: 'http://127.0.0.1:1/v1',
    apiKey: 'sk-memory-no-cands-test',
    models: [{ id: 'mock-model', name: 'Mock Model' }],
    defaultModel: 'mock-model',
  });
  activateProvider(store, provider.id, 'mock-model');
  const workspaceId = `ws-${label}`;
  store.insertWorkspace({
    id: workspaceId,
    name: `无候选记忆测试工作区 ${label}`,
    path: cwd,
    baseBranch: null,
    color: '#2c5f63',
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });
  return { store, runner, workspaceId };
}

function candidateRowCount(store: WebStore): number {
  const row = (store as any).db.prepare('SELECT COUNT(*) AS n FROM memory_candidates').get() as any;
  return Number(row?.n) || 0;
}

describe('候选记忆机制已移除：触发词消息不再自动产生候选', () => {
  test('createTask autoFlow：长描述命中触发词不写候选，摘要不含 [candidates]', async () => {
    const { store, runner, workspaceId } = await setup('create-task');
    const filler = '这是一段普通的背景说明，用来描述现有模块的目录结构与历史遗留问题。'.repeat(20);
    const description = [filler, '以后所有提交信息必须用中文。', '不要自动执行 git push 到远端。'].join('\n');

    const created = await runner.createTask({
      workspaceId,
      title: '长描述任务',
      description,
      isolation: false,
      autoFlow: true,
    });
    const taskId = created.task.id;
    expect(candidateRowCount(store)).toBe(0);
    const digest = runner.memoryService.getSessionDigest(taskId, workspaceId);
    expect(digest.block).not.toContain('[candidates]');
    expect(digest.block).not.toContain('action=decide');
  });

  test('startTaskFromChat：goal / 验收标准命中触发词不写候选', async () => {
    const { store, runner, workspaceId } = await setup('start-from-chat');
    const chat = await runner.createChatSession({ workspaceId, isolation: false });
    const started = await runner.startTaskFromChat(chat.id, {
      title: '转任务候选',
      goal: '以后所有接口都必须返回统一的 JSON 结构。',
      acceptance: ['不要修改已有公共 API 签名'],
      autoStart: false,
    });
    expect(started.task.id).toBe(chat.id);
    expect(candidateRowCount(store)).toBe(0);
    const digest = runner.memoryService.getSessionDigest(chat.id, workspaceId);
    expect(digest.block).not.toContain('[candidates]');
    expect(digest.block).not.toContain('action=decide');
  });

  test('sendMessage：普通对话里的触发词消息同样不产生候选，但消息照常落库', async () => {
    const { store, runner, workspaceId } = await setup('send-message');
    // 指定非默认标题：避免首轮触发异步辅助模型总结标题（测试里不调用真实模型）
    const chat = await runner.createChatSession({ workspaceId, title: '无候选记忆回归', isolation: false });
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
    const text = '以后回复请用简体中文，记住：提交信息必须用中文。';
    await runner.sendMessage(chat.id, text);
    expect(store.listMessages(chat.id).some((m) => m.role === 'user' && m.content === text)).toBe(true);
    expect(candidateRowCount(store)).toBe(0);
    const digest = runner.memoryService.getSessionDigest(chat.id, workspaceId);
    expect(digest.block).not.toContain('[candidates]');
    expect(digest.block).not.toContain('action=decide');
  });
});
