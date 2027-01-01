/**
 * merge 运行模式（合并冲突自动处理）的运行器测试：
 * - runConflictResolveTurn 不向任务对话落任何消息（冲突通知经本轮 systemDirective 只交给模型）与 system 任务事件，并以 merge 模式启动运行；
 * - 冲突通知全文进入本轮 system prompt 的「本轮系统指令」块：包含冲突文件、baseBranch/baseTip/taskBranch/工作目录与智能合并、ask_user、只提交任务分支等规则；
 * - merge 运行的提示词使用专用『合并冲突自动处理』块、不输出通用任务协作工作流块，工具集不含编排/委派工具；
 * - sendMessage 按 resolveTaskRunMode 进入 merge；merge 回合结束记录 run_finished 并调用 onTaskRunSettled；
 * - 校验任务会话存在、当前未运行、precheckRunnable 通过。
 */
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { startWebServer, type RunningWebServer } from '../server';
import type { MergeConflictInfo } from '../delivery';

jest.setTimeout(60_000);

let tmpRoot = '';
let wsPath = '';
let workspaceId = '';
let srv: RunningWebServer;
let mockServer: http.Server;
let mockBase = '';
let llmRequests: any[] = [];
let settledCalls: string[] = [];

function chunk(delta: any, finish: string | null = null, extra: any = {}): string {
  return `data: ${JSON.stringify({
    id: 'chatcmpl-mock',
    object: 'chat.completion.chunk',
    created: 1,
    model: 'mock-model',
    choices: [{ index: 0, delta, finish_reason: finish }],
    ...extra,
  })}\n\n`;
}

function sseText(text: string): string {
  return [
    chunk({ role: 'assistant', content: text }, null),
    chunk({}, 'stop', { usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 } }),
    'data: [DONE]\n\n',
  ].join('');
}

async function api(method: string, urlPath: string, body?: unknown): Promise<{ status: number; data: any }> {
  const res = await fetch(srv.url + '/api' + urlPath, {
    method,
    headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, data: text ? JSON.parse(text) : null };
}

async function waitFor<T>(fn: () => T | null | undefined | false, ms = 12_000): Promise<T> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const v = fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error('等待条件超时');
}

async function newTask(title: string): Promise<string> {
  const r = await api('POST', '/tasks', {
    title,
    workspaceId,
    agentId: 'builtin-assistant',
    isolation: false,
    autoFlow: false,
  });
  if (r.status !== 201) throw new Error(`创建任务失败：${r.status} ${JSON.stringify(r.data)}`);
  return r.data.task.id as string;
}

function makeInfo(taskId: string): MergeConflictInfo {
  return {
    taskId,
    baseBranch: 'master',
    baseTip: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    taskBranch: 'starup/session-conflict-test',
    workDir: wsPath,
    taskTip: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
    repoRoot: wsPath,
    conflictFiles: ['src/app.ts', 'README.md'],
  };
}

beforeAll(async () => {
  mockServer = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      let payload: any = {};
      try {
        payload = JSON.parse(raw || '{}');
      } catch {
        payload = {};
      }
      llmRequests.push(payload);
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache' });
      res.end(sseText('已完成合并冲突处理并运行了相关验证。'));
    });
  });
  await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', () => resolve()));
  mockBase = `http://127.0.0.1:${(mockServer.address() as any).port}/v1`;

  tmpRoot = fs.mkdtempSync(path.join(process.env.STARUP_TEST_TMP || os.tmpdir(), 'starup-merge-mode-'));
  wsPath = path.join(tmpRoot, 'workspace');
  fs.mkdirSync(wsPath, { recursive: true });
  fs.writeFileSync(path.join(wsPath, 'README.md'), '# merge mode test\n', 'utf8');
  srv = await startWebServer({ port: 0, host: '127.0.0.1', dataDir: path.join(tmpRoot, 'data'), apiOnly: true });
  srv.runner.onTaskRunSettled = (taskId) => {
    settledCalls.push(taskId);
  };

  const provider = await api('POST', '/providers', {
    name: 'Merge Mock Provider',
    provider: 'openai',
    baseUrl: mockBase,
    apiKey: 'sk-mock-merge-mode',
    defaultModel: 'mock-model',
    models: [{ id: 'mock-model', source: 'manual' }],
    maxTokens: 512,
  });
  if (provider.status !== 201) throw new Error(`创建模型配置失败：${provider.status} ${JSON.stringify(provider.data)}`);
  const activated = await api('POST', `/providers/${provider.data.provider.id}/activate`, { model: 'mock-model' });
  if (activated.status !== 200) throw new Error(`激活模型失败：${activated.status}`);
  const ws = await api('POST', '/workspaces', { path: wsPath, name: 'merge 测试工作区' });
  if (ws.status !== 201) throw new Error(`创建工作区失败：${ws.status} ${JSON.stringify(ws.data)}`);
  workspaceId = ws.data.workspace.id;
});

afterAll(async () => {
  try {
    await srv?.close();
  } catch {
    /* ignore */
  }
  try {
    (mockServer as any)?.closeAllConnections?.();
    await new Promise<void>((resolve) => mockServer.close(() => resolve()));
  } catch {
    /* ignore */
  }
  try {
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  } catch {
    /* ignore */
  }
});

describe('merge 运行模式 — runConflictResolveTurn', () => {
  test('不落任务对话消息：冲突通知经本轮系统指令交给模型，记录 system 任务事件，并以 merge 模式启动运行', async () => {
    const taskId = await newTask('合并冲突自动处理测试');
    const info = makeInfo(taskId);
    llmRequests = [];
    settledCalls = [];
    const messagesBefore = srv.store.listMessages(taskId).length;

    const turn = await srv.runner.runConflictResolveTurn(taskId, info);
    expect(turn.runId).toBeTruthy();
    // 冲突处理轮不产生对话消息（不改用 messageId 锚定一轮系统通知）
    expect((turn as any).messageId).toBeUndefined();

    // 任务对话里不落 role:'system'（也不落 user）消息：冲突通知只经本轮 systemDirective 给模型
    const messagesAfter = srv.store.listMessages(taskId);
    expect(messagesAfter.length).toBe(messagesBefore);
    expect(messagesAfter.some((m) => m.role === 'system' || m.role === 'user')).toBe(false);

    const infoEvent = srv.store
      .listTaskEvents(taskId)
      .find((e) => e.type === 'info' && e.actorKind === 'system' && e.payload?.kind === 'merge_conflict');
    expect(infoEvent).toBeTruthy();
    expect(infoEvent!.payload).toMatchObject({
      conflictFiles: ['src/app.ts', 'README.md'],
      baseBranch: 'master',
      baseTip: info.baseTip,
      taskBranch: 'starup/session-conflict-test',
      taskTip: info.taskTip,
      workDir: wsPath,
      repoRoot: wsPath,
    });
    // 事件只做追溯，不再指向任何对话消息
    expect(infoEvent!.payload).not.toHaveProperty('messageId');
    expect(infoEvent!.detail).toContain('src/app.ts');

    const result = await turn.result;
    expect(result.status).toBe('completed');
    const finished = await waitFor(() =>
      srv.store.listTaskEvents(taskId).find((e) => e.type === 'run_finished' && e.runId === turn.runId)
    );
    expect(finished.status).toBe('done');
    await waitFor(() => settledCalls.includes(taskId));

    const mergeReq = llmRequests.find((r) =>
      String(r?.messages?.[0]?.content || '').includes('## 合并冲突自动处理')
    );
    expect(mergeReq).toBeTruthy();
    const sys = String(mergeReq!.messages[0].content);
    expect(sys).not.toContain('## 任务协作工作流');
    // 冲突通知全文进入本轮系统提示词的「本轮系统指令」块（只给模型看，不落任务对话）
    expect(sys).toContain('## 本轮系统指令\n合并冲突自动处理通知（系统自动发起，非用户发言）');
    for (const expected of [
      'src/app.ts',
      'README.md',
      'master',
      info.baseTip,
      'starup/session-conflict-test',
      wsPath,
      '智能合并',
      '保留双方的有效改动',
      '相关验证',
      'ask_user',
      '不要在普通回复里提问后就结束本轮',
      '只能提交到当前任务分支',
      '不要 push',
      '自动重试交付',
    ]) {
      expect(sys).toContain(expected);
    }
    const toolNames: string[] = (mergeReq!.tools || []).map((t: any) => t?.function?.name);
    expect(toolNames).toEqual(expect.arrayContaining(['read', 'write', 'edit', 'bash', 'ask_user']));
    for (const forbidden of ['submit_plan', 'report_review', 'capture_browser_evidence', 'delegate_task']) {
      expect(toolNames).not.toContain(forbidden);
    }
    // 送入模型的上下文里没有 user 消息，也没有单独的 role:'system' 记录消息（通知嵌在系统提示词里）
    expect((mergeReq!.messages || []).some((m: any) => m.role === 'user')).toBe(false);
    expect(
      (mergeReq!.messages || [])
        .slice(1)
        .some(
          (m: any) =>
            m.role === 'system' && typeof m.content === 'string' && m.content.includes('合并冲突自动处理通知')
        )
    ).toBe(false);
  });

  test('校验任务会话存在、当前未运行、precheckRunnable 通过', async () => {
    const base = makeInfo('unknown');
    await expect(srv.runner.runConflictResolveTurn('no-such-task', base)).rejects.toThrow(/任务会话不存在/);

    const chat = await api('POST', '/sessions', {
      workspaceId,
      agentId: 'builtin-assistant',
      title: '冲突单测对话',
      isolation: false,
    });
    expect(chat.status).toBe(201);
    await expect(srv.runner.runConflictResolveTurn(chat.data.session.id, makeInfo(chat.data.session.id))).rejects.toThrow(/只有任务会话/);

    const runningTask = await newTask('运行中任务');
    (srv.runner as any).runs.set(runningTask, { fake: true });
    try {
      await expect(srv.runner.runConflictResolveTurn(runningTask, makeInfo(runningTask))).rejects.toThrow(/正在执行/);
    } finally {
      (srv.runner as any).runs.delete(runningTask);
    }

    const missingCwdTask = await newTask('工作目录缺失任务');
    const row = srv.store.getSessionRow(missingCwdTask)!;
    srv.store.updateSession(missingCwdTask, { cwd: path.join(wsPath, 'missing-dir') });
    try {
      const before = srv.store.listMessages(missingCwdTask).length;
      await expect(srv.runner.runConflictResolveTurn(missingCwdTask, makeInfo(missingCwdTask))).rejects.toThrow(/工作目录不存在/);
      expect(srv.store.listMessages(missingCwdTask).length).toBe(before);
    } finally {
      srv.store.updateSession(missingCwdTask, { cwd: row.cwd });
    }
  });

  test('sendMessage 按 resolveTaskRunMode 进入 merge 模式，结束后触发 onTaskRunSettled', async () => {
    const taskId = await newTask('消息触发合并冲突处理');
    llmRequests = [];
    settledCalls = [];
    srv.runner.resolveTaskRunMode = (id) => (id === taskId ? 'merge' : undefined);
    try {
      const sent = await srv.runner.sendMessage(taskId, '请按冲突通知处理合并冲突');
      expect(sent.ok).toBe(true);
      await waitFor(() => !srv.runner.isSessionRunning(taskId));

      const req = llmRequests.find((r) => String(r?.messages?.[0]?.content || '').includes('## 合并冲突自动处理'));
      expect(req).toBeTruthy();
      const sys = String(req!.messages[0].content);
      expect(sys).not.toContain('## 任务协作工作流');
      const toolNames: string[] = (req!.tools || []).map((t: any) => t?.function?.name);
      expect(toolNames).toEqual(expect.arrayContaining(['write', 'edit', 'bash', 'ask_user']));
      expect(toolNames).not.toContain('submit_plan');
      expect(toolNames).not.toContain('report_review');

      await waitFor(() => settledCalls.includes(taskId));
      const finished = await waitFor(() =>
        srv.store.listTaskEvents(taskId).find((e) => e.type === 'run_finished' && e.runId === sent.runId)
      );
      expect(finished.status).toBe('done');
    } finally {
      delete srv.runner.resolveTaskRunMode;
    }
  });

  test('resolveTaskRunMode 返回 undefined 时 sendMessage 走普通任务对话，不输出 merge 提示词', async () => {
    const taskId = await newTask('普通任务对话');
    llmRequests = [];
    settledCalls = [];
    srv.runner.resolveTaskRunMode = () => undefined;
    try {
      const sent = await srv.runner.sendMessage(taskId, '普通任务对话消息');
      expect(sent.ok).toBe(true);
      await waitFor(() => !srv.runner.isSessionRunning(taskId));
      const req = llmRequests.find((r) =>
        (r?.messages || []).some(
          (m: any) => m.role === 'user' && typeof m.content === 'string' && m.content.includes('普通任务对话消息')
        )
      );
      expect(req).toBeTruthy();
      expect(String(req!.messages[0].content)).not.toContain('## 合并冲突自动处理');
    } finally {
      delete srv.runner.resolveTaskRunMode;
    }
  });

  test('已验收交付任务发送消息：重开任务、清除 acceptedAt 与旧交付，并让总控按反馈继续', async () => {
    const taskId = await newTask('验收后反馈');
    llmRequests = [];
    settledCalls = [];
    const at = Date.now();
    srv.store.upsertTaskPlan({
      taskId,
      status: 'completed',
      summary: '初版交付',
      version: 1,
      runCount: 0,
      acceptedAt: at,
      approvedAt: at,
      createdAt: at,
      updatedAt: at,
      pauseKind: null,
      pauseReason: null,
      error: null,
      reworkCount: 0,
      autoReworkCount: 0,
      feedback: null,
      degraded: false,
      schedulingVersion: 0,
    } as any);
    srv.store.updateTask(taskId, { status: 'done' });
    srv.store.upsertTaskDelivery({
      taskId,
      status: 'done',
      lastAction: 'merge',
      commit: 'deadbeef',
      mergeCommit: 'deadbeef',
      mergedAt: at,
      branch: 'master',
      baseBranch: 'master',
      error: null,
      attempts: 1,
      pushedAt: null,
      updatedAt: at,
    });

    const sent = await srv.runner.sendMessage(taskId, '语气不对，请更温柔一点');
    expect(sent.ok).toBe(true);
    // 用户原话逐字落 role:'user'，不再被系统文案包裹
    expect(sent.message.role).toBe('user');
    expect(sent.message.content).toBe('语气不对，请更温柔一点');
    expect(srv.store.getTaskPlan(taskId)?.acceptedAt).toBeNull();
    expect(srv.store.getTaskDelivery(taskId)).toBeNull();
    expect(srv.store.getSessionRow(taskId)?.taskStatus).toBe('in_progress');

    await waitFor(() => !srv.runner.isSessionRunning(taskId));
    const req = llmRequests.find((r) =>
      (r?.messages || []).some(
        (m: any) => m.role === 'user' && typeof m.content === 'string' && m.content.includes('语气不对')
      )
    );
    expect(req).toBeTruthy();
    const events = srv.store.listTaskEvents(taskId).filter((e) => e.type === 'rework_requested');
    expect(events).toHaveLength(1);
    expect(events[0].detail).toContain('语气不对');
  });
});
