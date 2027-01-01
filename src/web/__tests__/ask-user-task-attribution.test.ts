/**
 * 「对话中 start_task 提升为任务后，原 run 的 ask_user / 审批任务归属丢失」回归：
 * - 同一 run 内 start_task 把 chat 提升为 task 后，后续 ask_user 落库的 agent_questions.task_id 是任务 id（不是 null）；
 * - 同 run 后续需要审批的工具调用，pending 审批的 task_id 同样是任务 id，且审批可用授权作用域按任务归属；
 * - 提问 / 审批落库与处理（回答、决定）后 invalidate 回调收到 entity='inbox'（前端侧栏角标据此立即刷新）；
 * - 收件箱 waiting 组包含提升后的提问（total 计入），作为任务条目（不带 targetKind='chat'）；
 * - 用量记账归属到任务（usage.taskId 为任务 id），不再记成无归属的 chat 用量。
 */
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { WebStore } from '../store';
import { McpManager } from '../mcp';
import { WebRunner } from '../runner';
import { buildInbox } from '../inbox';
import { activateProvider, createProvider } from '../providers';

jest.setTimeout(90_000);

let tmp = '';
let cwd = '';
let store: WebStore;
let runner: WebRunner;
let mcp: McpManager;
let mockServer: http.Server;
let baseUrl = '';
let workspaceId = '';

const received: any[] = [];

function sse(chunks: any[]): string {
  return chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n';
}
function text(content: string): string {
  return sse([
    { choices: [{ delta: { content }, finish_reason: null }] },
    { choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 } },
  ]);
}
function call(name: string, args: Record<string, unknown>, index = 0): string {
  return sse([
    {
      choices: [
        {
          delta: { tool_calls: [{ index, id: `call-${name}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] },
          finish_reason: 'tool_calls',
        },
      ],
      usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 },
    },
  ]);
}
function toolNames(payload: any): string[] {
  return (payload.tools ?? []).map((t: any) => t.function?.name);
}
async function waitFor<T>(fn: () => T | null | undefined | false | Promise<T | null | undefined | false>, ms = 15_000): Promise<T> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const v = await fn();
    if (v) return v as T;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error('等待条件超时');
}
async function waitIdle(id: string): Promise<void> {
  await waitFor(() => !runner.isSessionRunning(id));
}

beforeAll(async () => {
  tmp = fs.mkdtempSync(path.join(process.env.STARUP_TEST_TMP || os.tmpdir(), 'starup-ask-user-attribution-'));
  cwd = path.join(tmp, 'work');
  fs.mkdirSync(cwd, { recursive: true });
  store = new WebStore(path.join(tmp, 'data'));

  // 脚本化假 LLM：同一轮对话依次 start_task → bash(node -v，需审批) → ask_user → 纯文本收尾。
  mockServer = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (b) => (raw += b));
    req.on('end', () => {
      const payload = raw ? JSON.parse(raw) : {};
      received.push(payload);
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const messages: any[] = payload.messages ?? [];
      const last = messages.at(-1);
      const lastTool = last?.role === 'tool' ? String(last.content ?? '') : '';
      const names = toolNames(payload);
      if (!names.includes('start_task') && !names.includes('dispatch_worker')) {
        res.end(text('（非预期请求）'));
        return;
      }
      // 1) 首轮：主控调用 start_task 把本轮对话提升为任务
      if (!messages.some((m) => m.role === 'tool')) {
        res.end(
          call('start_task', {
            title: '提升后提问与审批归属',
            goal: '验证提升为任务后的提问与审批归属到任务',
            acceptance: ['提问进入收件箱'],
          })
        );
        return;
      }
      // 2) start_task 之后同一 run 内：发起需要审批的命令（咨询轮 bash 逐条审批）
      if (lastTool.includes('任务 ID：')) {
        res.end(call('bash', { command: 'node -v', description: '查看 Node 版本' }));
        return;
      }
      // 3) 命令结果回来后：提问（本轮已提升为任务，提问归属任务）
      if (!lastTool.includes('用户回答了你提出的问题')) {
        const asked = messages.some((m) => m.role === 'tool' && String(m.content ?? '').includes('用户回答'));
        if (!asked) {
          res.end(
            call('ask_user', {
              title: '采用哪种方案？',
              detail: '提升为任务后发起的提问',
              options: ['方案 A', '方案 B'],
              allowMultiple: false,
              allowFreeText: true,
            })
          );
          return;
        }
      }
      res.end(text('本轮结束，等待你的选择。'));
    });
  });
  await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', () => resolve()));
  mockServer.keepAliveTimeout = 1;
  baseUrl = `http://127.0.0.1:${(mockServer.address() as any).port}/v1`;

  const provider = createProvider(store, {
    name: 'Mock Attribution LLM',
    provider: 'deepseek',
    baseUrl,
    apiKey: 'sk-mock-attribution',
    models: [{ id: 'mock-chat', name: 'Mock Chat' }],
    defaultModel: 'mock-chat',
  });
  activateProvider(store, provider.id, 'mock-chat');
  workspaceId = 'ws-attribution';
  store.insertWorkspace({
    id: workspaceId,
    name: '归属测试工作区',
    path: cwd,
    baseBranch: null,
    color: '#2c5f63',
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });
});

afterAll(async () => {
  try {
    await runner?.shutdown();
  } catch {
    /* ignore */
  }
  try {
    await mcp?.shutdown();
  } catch {
    /* ignore */
  }
  await new Promise<void>((resolve) => {
    mockServer?.close(() => resolve());
    mockServer?.closeAllConnections?.();
  });
  try {
    (runner as any)?.codeIndexService?.close?.();
  } catch {
    /* ignore */
  }
  try {
    store?.close();
  } catch {
    /* ignore */
  }
  try {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch {
    /* ignore */
  }
});

test('对话轮内 start_task 提升为任务后：同一 run 的 ask_user 与审批归属任务，invalidate 广播 inbox，收件箱 waiting 可见', async () => {
  const invalidations: Array<{ entity: string; id?: string }> = [];
  mcp = new McpManager(store, () => undefined);
  runner = new WebRunner(store, mcp, (entity, id) => {
    invalidations.push({ entity, id });
  });
  received.length = 0;

  const chat = await runner.createChatSession({ workspaceId, title: '提升前后归属', isolation: false });
  const sid = chat.id;
  expect(store.getSessionRow(sid)?.kind).toBe('chat');
  invalidations.length = 0;

  const { runId } = await runner.sendMessage(sid, '需求已确认，请开始开发并确认方案');

  // 1) 待批准动作：审批单 task_id 归属提升后的任务（不是 null）
  const approval = await waitFor(() => {
    const list = store.listApprovals({ status: 'pending' });
    return list.length ? list[0] : null;
  });
  expect(store.getSessionRow(sid)?.kind).toBe('task');
  expect(approval.taskId).toBe(sid);
  expect(approval.sessionId).toBe(sid);
  expect(approval.runId).toBe(runId);
  // 审批落库后立刻广播 inbox（角标立即出现，不等轮询）
  expect(invalidations.some((v) => v.entity === 'inbox')).toBe(true);

  invalidations.length = 0;
  const decided = await runner.decideApproval(approval.id, { decision: 'approve_once', note: '' });
  expect(decided.status).toBe('approved');
  expect(invalidations.some((v) => v.entity === 'inbox')).toBe(true);

  // 2) 待答提问：agent_questions.task_id 归属任务（提升前会写成 null）
  const question = await waitFor(() => {
    const list = store.listQuestions({ status: 'pending' });
    return list.length ? list[0] : null;
  });
  expect(question.sessionId).toBe(sid);
  expect(question.runId).toBe(runId);
  expect(question.taskId).toBe(sid);
  expect(invalidations.some((v) => v.entity === 'inbox')).toBe(true);
  expect(invalidations.some((v) => v.entity === 'tasks' && v.id === sid)).toBe(true);

  // 3) 收件箱 waiting 组包含该提问，且按任务条目呈现（不是 targetKind='chat' 的对话提问）
  const inbox = buildInbox(store);
  const waiting = inbox.groups.find((g) => g.key === 'waiting')!;
  const item = waiting.items.find((i) => i.id === `question:${question.id}`);
  expect(item).toBeDefined();
  expect(item!.taskId).toBe(sid);
  expect(item!.summary).toBe('总控在等你回答：采用哪种方案？');
  expect(item!.targetKind).toBeUndefined();
  expect(inbox.total).toBeGreaterThanOrEqual(1);

  // 4) 回答后：问题从收件箱消失，invalidate 再次广播 inbox
  invalidations.length = 0;
  const answered = await runner.answerQuestion(question.id, { selected: ['方案 A'] });
  expect(answered.status).toBe('answered');
  expect(invalidations.some((v) => v.entity === 'inbox')).toBe(true);
  await waitIdle(sid);
  expect(store.listQuestions({ status: 'pending' })).toHaveLength(0);
  expect(buildInbox(store).total).toBe(0);

  // 5) 用量记账归属任务：只有提升前的那一次模型调用还是对话用量（task_id 为空、source=chat），
  //    提升之后同一 run 的模型调用都计入任务（task_id = 任务 id、source = task）。
  const usageRows = store.listUsageBySession(sid);
  expect(usageRows.length).toBeGreaterThanOrEqual(3);
  const unownedChat = usageRows.filter((u) => u.taskId === null && u.source === 'chat');
  expect(unownedChat.length).toBeLessThanOrEqual(1);
  expect(usageRows.filter((u) => u.taskId === sid && u.source === 'task').length).toBeGreaterThanOrEqual(2);
});
