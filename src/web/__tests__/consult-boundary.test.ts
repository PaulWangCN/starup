import * as http from 'node:http';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { WebStore } from '../store';
import { McpManager } from '../mcp';
import { WebRunner } from '../runner';
import { DELEGATE_READONLY_TOOL_NAMES } from '../tools';
import { ConflictError } from '../types';
import { WorkflowOrchestrator } from '../orchestrator';
import { createWebApp } from '../app';
jest.setTimeout(60_000);

describe('普通咨询的只读边界与独立开发任务', () => {
  let tmp: string;
  let cwd: string;
  let store: WebStore;
  let runner: WebRunner;
  let orchestrator: WorkflowOrchestrator;
  let mcp: McpManager;
  let server: http.Server;
  let mockServer: http.Server;
  let base: string;
  let providerId: string;
  let workspaceId: string;
  const received: any[] = [];
  let rawAttempt = false;
  let activeSessionId = '';
  let denyWrite: (() => void) | null = null;
  let consultExecTurn: 'read' | 'write' | null = null;
  let promotionRejected = false;
  let childWriteRejection: { resolve: (detail: string) => void } | null = null;
  // 总控闸门：把总控首轮回复挂起到测试显式放行，确保断言执行时自动流程仍在进行（避免与本地 mock 的完成竞态）。
  let holdCoordinatorReply: Promise<void> | null = null;
  let releaseCoordinatorReply: (() => void) | null = null;
  // 对话轮内 start_task 回归：轮内放行、自动流程延后、并发/外部直调仍冲突。
  let startTaskFlow = false;
  let startTaskProbed = false;
  let concurrentRejected = false;
  let wrongRunRejected = false;
  let concurrentPromoted = false;
  // 对话轮内并发走 HTTP 路由 POST /sessions/:id/start-task 时应得 409（与直接调用抛 ConflictError 等价）。
  let httpConcurrentStatus: number | null = null;
  function sse(chunks: any[]): string {
    return chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n';
  }
  function text(text: string): string {
    return sse([
      { choices: [{ delta: { content: text }, finish_reason: null }] },
      { choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 } },
    ]);
  }
  function call(name: string, args: Record<string, unknown>, index = 0): string {
    return sse([{
      choices: [{
        delta: { tool_calls: [{ index, id: `call-${name}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] },
        finish_reason: 'tool_calls',
      }],
      usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 },
    }]);
  }
  function tools(payload: any): string[] {
    return (payload.tools ?? []).map((t: any) => t.function?.name);
  }
  async function waitFor<T>(fn: () => Promise<T | null | undefined | false>, ms = 8_000): Promise<T> {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      const v = await fn();
      if (v) return v;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error('等待条件超时');
  }
  async function waitIdle(id: string): Promise<void> {
    await waitFor(async () => !runner.isSessionRunning(id));
  }
  async function send(id: string, content: string): Promise<string> {
    const r = await apiResponse('POST', `/sessions/${id}/messages`, { content });
    expect(r.status).toBe(202);
    await waitIdle(id);
    return r.data.runId;
  }

  async function api(method: string, url: string, body?: unknown): Promise<any> {
    return (await apiResponse(method, url, body)).data;
  }

  async function apiResponse(method: string, url: string, body?: unknown): Promise<{ status: number; data: any }> {
    const res = await fetch(base + '/api' + url, {
      method,
      headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, data: text ? JSON.parse(text) : null };
  }

  beforeAll(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'starup-consult-boundary-'));
    cwd = path.join(tmp, 'work');
    fs.mkdirSync(cwd, { recursive: true });
    fs.writeFileSync(path.join(cwd, 'fixture.txt'), 'fixed fixture\n', 'utf8');
    store = new WebStore(path.join(tmp, 'data'));
    store.setSetting('memoryAutoExtract', '0');
    mockServer = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (b) => (raw += b));
      req.on('end', () => {
        const payload = raw ? JSON.parse(raw) : {};
        received.push(payload);
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        const names = tools(payload);
        const last = payload.messages?.at(-1);
        const hasToolResult = payload.messages?.some((message: any) => message.role === 'tool');
        const isReadOnlyChild = String(payload.messages?.[0]?.content ?? '').includes('通过 delegate_task 委派的只读子代理');
        // 只读咨询的隐藏/显式写调用：确认没有执行、没有审批，并让当前轮正常收尾。
        if (denyWrite) {
          denyWrite();
          denyWrite = null;
          setTimeout(() => {
            void runner.startTaskFromChat(activeSessionId, { autoStart: false })
              .catch((error) => { promotionRejected = error instanceof ConflictError; });
          }, 0);
          res.end(call('write', { file_path: 'escaped.txt', content: 'must not write' }));
          return;
        }
        // 对话轮内主控直接调用 start_task：先在会话仍为 chat 且 run 进行中时探测外部并发直调（应 ConflictError），
        // 再让主控发起转任务并简短收尾（本轮工具集仍是只读）。
        if (startTaskFlow && names.includes('start_task')) {
          const startTaskCall = () =>
            call('start_task', {
              title: '对话内建任务',
              goal: '把当前对话转成任务并进入规划',
              acceptance: ['规划进入任务流程'],
            });
          if (last?.role === 'tool') {
            res.end(text('任务已建立，总控已开始推进。'));
            return;
          }
          if (startTaskProbed) {
            res.end(startTaskCall());
            return;
          }
          // 首次探测：本轮仍在运行时，外部直调 / 过期 fromRunId / HTTP 路由三种并发入口都应被拒绝（ConflictError / 409），
          // 且不会转换会话；探测在响应发出前 await 完成，避免与随后的 start_task 放行产生时序竞争。
          startTaskProbed = true;
          void (async () => {
            try {
              await runner.startTaskFromChat(activeSessionId, { autoStart: false }).then(
                () => { concurrentPromoted = true; },
                (error) => { concurrentRejected = error instanceof ConflictError; }
              );
              await runner
                .startTaskFromChat(activeSessionId, { autoStart: false }, { fromRunId: 'stale-run-id' })
                .then(
                  () => { concurrentPromoted = true; },
                  (error) => { wrongRunRejected = error instanceof ConflictError; }
                );
              const viaHttp = await apiResponse('POST', `/sessions/${activeSessionId}/start-task`, {
                title: '并发抢建任务',
                goal: '咨询轮次内不应被外部提升为任务',
                autoStart: false,
              });
              httpConcurrentStatus = viaHttp.status;
              if (viaHttp.status === 201) concurrentPromoted = true;
            } catch {
              httpConcurrentStatus = -1;
            }
            if (!res.writableEnded) res.end(startTaskCall());
          })();
          return;
        }
        // 独立开发任务用于验证真正进入任务模式：转任务后的总控运行使用协调工具集，咨询边界不再拦截它。
        if (names.includes('dispatch_worker') && names.includes('complete_task')) {
          if (last?.role === 'tool') {
            res.end(text('总控已推进。'));
          } else {
            // 总控首轮回复可用闸门挂起：保持任务处于「总控运行中」，直到测试放行后才会结束本轮。
            const reply = () => {
              if (res.writableEnded) return;
              res.end(text('总控已开始推进。'));
            };
            const gate = holdCoordinatorReply;
            if (gate) void gate.then(reply);
            else reply();
          }
          return;
        }
        // 咨询命令执行用例（默认开启）：read 模式发起只读命令（需审批），write 模式发起会写文件的命令（应被硬拒绝）。
        if (consultExecTurn) {
          if (last?.role === 'tool') {
            res.end(text('本轮查询结束。'));
            return;
          }
          const cmd = consultExecTurn === 'read' ? 'node -v' : 'echo nope > escaped.txt';
          res.end(call('bash', { command: cmd, description: consultExecTurn === 'read' ? '查看 Node 版本' : '尝试写文件' }));
          return;
        }
        // 隐藏写工具必须在只读策略处被拒；将拒绝结果回给模型以验证它不执行。
        if (rawAttempt) {
          if (hasToolResult) {
            res.end(text('只给文字建议。'));
          } else {
            res.end(call('write', { file_path: 'must-not-write.txt', content: 'unexpected' }));
          }
          return;
        }
        // 只读子代理的工具集不包含 write，硬拒绝后模型应收到 tool 结果并收尾。
        if (isReadOnlyChild) {
          if (last?.role === 'tool') {
            childWriteRejection?.resolve(String(last.content ?? ''));
            childWriteRejection = null;
            res.end(text('只给文字建议。'));
          } else {
            res.end(call('write', { file_path: 'escaped.txt', content: 'must not write' }));
          }
          return;
        }
        if (names.includes('delegate_task')) {
          if (last?.role === 'tool') res.end(text('只给文字建议。'));
          else res.end(call('delegate_task', { task: '核对本地资料后给出只读结论', label: '只读核对' }));
          return;
        }
        res.end(text('只给文字方案，未改动工作区。'));
      });
    });
    await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', () => resolve()));
    mockServer.keepAliveTimeout = 1;
    const noop = () => undefined;
    mcp = new McpManager(store, noop);
    runner = new WebRunner(store, mcp, noop);
    orchestrator = new WorkflowOrchestrator(store, runner);
    const ctx = createWebApp(store, mcp, runner, { apiOnly: true, orchestrator } as any);
    server = http.createServer(ctx.app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    base = `http://127.0.0.1:${(server.address() as any).port}`;
    const created = await apiResponse('POST', '/providers', {
      name: 'Mock Consult LLM', provider: 'deepseek',
      baseUrl: `http://127.0.0.1:${(mockServer.address() as any).port}/v1`,
      apiKey: 'sk-mock-consult-test', models: [{ id: 'mock-chat', name: 'Mock Chat' }],
      defaultModel: 'mock-chat',
    });
    expect(created.status).toBe(201);
    providerId = created.data.provider.id;
    expect((await apiResponse('POST', `/providers/${providerId}/activate`, { model: 'mock-chat' })).status).toBe(200);
    const workspace = await apiResponse('POST', '/workspaces', { path: cwd, name: '咨询边界工作区' });
    expect({ status: workspace.status, workspace: workspace.data }).toMatchObject({ status: 201, workspace: { workspace: { id: expect.any(String) } } });
    workspaceId = workspace.data.workspace.id;
  });

  async function createConsult(): Promise<string> {
    // Agent 管理已删除：长期 Agent 写接口返回 404；咨询会话固定使用内置总控（模型走全局默认 mock-chat）
    expect((await apiResponse('POST', '/agents', { name: `咨询助手-${Date.now()}` })).status).toBe(404);
    const created = await apiResponse('POST', '/sessions', { workspaceId, agentId: 'builtin-assistant', title: '咨询边界', isolation: false });
    expect({ status: created.status, body: created.data }).toMatchObject({ status: 201, body: { session: { id: expect.any(String) } } });
    expect(created.data.session.agentId).toBe('builtin-assistant');
    return created.data.session.id;
  }

  afterEach(() => {
    jest.restoreAllMocks();
    received.length = 0;
    rawAttempt = false;
    activeSessionId = '';
    denyWrite = null;
    consultExecTurn = null;
    promotionRejected = false;
    startTaskFlow = false;
    startTaskProbed = false;
    concurrentRejected = false;
    wrongRunRejected = false;
    concurrentPromoted = false;
    httpConcurrentStatus = null;
    releaseCoordinatorReply?.();
    releaseCoordinatorReply = null;
    holdCoordinatorReply = null;
  });

  afterAll(async () => {
    await mcp.shutdown();
    await runner.shutdown();
    runner.codeIndexService.close();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    });
    await new Promise<void>((resolve) => {
      mockServer.close(() => resolve());
      mockServer.closeAllConnections?.();
    });
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('普通咨询真实请求默认携带只读工具与受控 bash，不含 MCP/写入；隐藏工具即使被模型调用，也在审批前拦截', async () => {
    const sid = await createConsult();
    const mcpTool = jest.spyOn(mcp, 'callTool');
    const mcpRow = await apiResponse('POST', '/mcp', {
      name: 'Consult Test', slug: 'consult-test', transport: 'stdio', command: process.execPath,
      args: [path.join(process.cwd(), 'src', 'web', '__tests__', 'fixtures', 'echo-mcp-server.cjs')],
    });
    expect({ data: mcpRow.data, id: mcpRow.data?.server?.id ?? mcpRow.data?.id }).toMatchObject({ id: expect.any(String) });
    expect(mcpRow.status).toBe(201);
    const serverId = mcpRow.data?.server?.id ?? mcpRow.data?.id;
    await waitFor(async () => {
      const list = await api('GET', '/mcp');
      const server = (list.servers ?? list).find((s: any) => s.id === serverId);
      return server?.runtime?.status === 'running' && server.runtime.tools?.length;
    });
    await send(sid, '讨论实现思路，不要改文件');
    const main = received.find((p) => tools(p).includes('start_task'));
    expect(main).toBeDefined();
    expect(tools(main)).not.toEqual(expect.arrayContaining(['write']));
    expect(tools(main)).not.toEqual(expect.arrayContaining(['edit', 'submit_plan', 'mcp__consult-test__write_remote']));
    expect(main.tools).not.toHaveLength(0);
    // 4 个 ACP 上下文管理工具（compress/decompress/search_context/acp_status）仅在内存/会话内生效，属于只读咨询边界内
    // 原 memory 单工具拆为 9 个具名记忆工具（add_memory / search_memory / …）：工具数 +8，上限由 20 调到 28
    expect(main.tools.length).toBeLessThanOrEqual(28);
    expect(tools(main)).toEqual(expect.arrayContaining(['compress', 'decompress', 'search_context', 'acp_status']));
    // 咨询工具集含 9 个具名记忆工具，但不含任何写文件工具
    expect(tools(main)).toEqual(
      expect.arrayContaining([
        'add_memory',
        'search_memory',
        'list_memories',
        'update_memory',
        'forget_memory',
        'list_memory_candidates',
        'decide_memory_candidate',
        'dismiss_memory_candidate',
        'consolidate_memories',
      ])
    );
    expect(tools(main)).not.toEqual(expect.arrayContaining(['write', 'edit']));
    // 普通咨询会话无需任何开关即默认携带受控 bash（逐条审批），提示词为默认咨询命令执行说明而非固定只读
    expect(tools(main)).toContain('bash');
    expect(main.messages[0].content).toContain('默认可执行只读/查询类命令');
    expect(main.messages[0].content).not.toContain('本轮固定只读');
    expect(mcpTool).not.toHaveBeenCalled();
    expect(tools(main)).toContain('start_task');
    expect(tools(main)).toContain('ask_user');
    expect(tools(main)).toContain('delegate_task');
    const row = store.getSessionRow(sid)!;
    const visibleReadOnly = (await (runner as any).buildToolset(row, store.getAgentRow(row.agentId)!))
      .defs.map((def: { function: { name: string } }) => def.function.name).filter((name: string) => DELEGATE_READONLY_TOOL_NAMES.has(name));
    expect(visibleReadOnly).toContain('read');
    expect(tools(main)).toEqual(expect.arrayContaining(visibleReadOnly));
    expect(tools(main)).not.toEqual(expect.arrayContaining(['memory_save', 'save_artifact', 'save_browser_evidence', 'report_review']));

    // 即使不依赖过滤，伪造隐藏工具调用仍不能执行写盘。
    rawAttempt = true;
    const sid2 = await createConsult();
    await send(sid2, '讨论实现步骤');
    const first = received.find((p) => tools(p).includes('start_task'));
    expect(first).toBeDefined();
    rawAttempt = false;
    await send(sid2, '实现细节先讨论一下');
    expect(received.some((p) => p.messages.some((m: any) => m.role === 'tool' && String(m.content).includes('本轮普通咨询中不可用')))).toBe(true);
    expect(fs.existsSync(path.join(cwd, 'must-not-write.txt'))).toBe(false);
    expect(store.listApprovals({ status: 'pending' })).toHaveLength(0);
    expect(mcpTool).not.toHaveBeenCalled();
    await mcp.stop(serverId);
  });

  it('用户明确确认落地：先建立结构化任务并清掉只读标记，独立任务页可见任务并进入总控模式', async () => {
    const sid = await createConsult();
    // 挂住总控首轮回复，保证“自动流程进行中”的断言稳定落在总控运行期间，而不是依赖本地 mock 的响应快慢。
    let releaseCoordinator: () => void = () => undefined;
    holdCoordinatorReply = new Promise<void>((resolve) => { releaseCoordinator = resolve; });
    releaseCoordinatorReply = releaseCoordinator;
    let taskId = '';
    try {
      const r = await apiResponse('POST', `/sessions/${sid}/start-task`, {
        title: '有边界的独立任务', goal: '实现功能并通过验收', acceptance: ['修改落盘', '验证通过'], autoStart: true,
      });
      expect(r.status).toBe(201);
      expect(r.data.task.kind).toBe('task');
      taskId = r.data.task.id;
      const taskList = await api('GET', '/tasks');
      expect(JSON.stringify(taskList)).toContain(taskId);
      // 等总控自动流程真正接管任务后再断言入口占用，避免「转任务 → 自动启动」异步间隙造成竞态。
      await waitFor(async () => orchestrator.getWorkflow(taskId).running);
      // 规划未结束时消息入口已被占用（返回 409）；不要通过 restart 或 session 发送绕开。
      const busyMessage = await apiResponse('POST', `/sessions/${taskId}/messages`, { content: '请规划步骤' });
      expect(busyMessage.status).toBe(409);
      // 咨询刚转任务、总控仍在运行时，重试上一条消息也不能抢过任务的控制边界。
      expect((await apiResponse('POST', `/sessions/${taskId}/retry`)).status).toBe(409);
    } finally {
      releaseCoordinator();
      holdCoordinatorReply = null;
      releaseCoordinatorReply = null;
    }
    const taskPayload = await waitFor(async () => {
      const p = received.find((payload) => tools(payload).includes('dispatch_worker') && tools(payload).includes('complete_task'));
      if (p) return p;
      return null;
    }, 15_000);
    expect(taskPayload).toBeDefined();
    expect(taskPayload.messages[0].content).not.toContain('本轮固定只读');
    expect(taskPayload.messages[0].content).toContain('总控工作模式');
    expect(tools(taskPayload)).toContain('write');
    expect(tools(taskPayload)).toContain('bash');
    expect(tools(taskPayload)).toContain('dispatch_worker');
    expect(tools(taskPayload)).toContain('complete_task');
    expect(tools(taskPayload)).not.toContain('start_task');
    expect(tools(taskPayload)).not.toContain('submit_plan');
    // 放行后总控本轮应正常收尾，再结束本用例，避免把运行中的编排器留给后续用例。
    await waitFor(async () => !orchestrator.getWorkflow(taskId).running);
    await runner.stopSession(taskId);
    await waitIdle(taskId);
  });

  it('对话轮内主控调用 start_task：同轮放行转任务，自动流程等本轮收尾后触发，外部并发仍 ConflictError', async () => {
    const sid = await createConsult();
    activeSessionId = sid;
    startTaskFlow = true;
    const original = runner.onAutoFlowTask;
    let triggered = 0;
    let sawRunningAtTrigger: boolean | null = null;
    runner.onAutoFlowTask = (taskId) => {
      if (taskId === sid) {
        triggered += 1;
        sawRunningAtTrigger = runner.isSessionRunning(sid);
      }
      original?.(taskId);
    };
    try {
      await send(sid, '需求已确认，请开始开发');
      expect(store.getSessionRow(sid)?.kind).toBe('task');
      await waitFor(async () => concurrentRejected && wrongRunRejected && httpConcurrentStatus !== null);
      expect(startTaskProbed).toBe(true);
      // 外部并发经 HTTP 路由发起的转任务同样被 409 拒绝
      expect(httpConcurrentStatus).toBe(409);
      // 外部并发直调与携带过期 fromRunId 的调用都不会把会话转成任务
      expect(concurrentPromoted).toBe(false);
      // 自动流程只在旧对话 run 收尾（runs.delete + run_end）之后触发
      await waitFor(async () => triggered > 0);
      expect(triggered).toBe(1);
      expect(sawRunningAtTrigger).toBe(false);
      // start_task 成功后本轮不置 terminalToolSuccess：同一轮继续拿到工具结果并给用户简短回复，
      // 且该轮工具集仍是咨询边界（只读检索 + 受控 bash，没有 write / submit_plan）。
      const toolResultPayload = await waitFor(async () => {
        const p = received.find((payload) =>
          payload.messages?.some((m: any) => m.role === 'tool' && String(m.content).includes('任务 ID：'))
        );
        return p ?? null;
      });
      expect(tools(toolResultPayload)).not.toContain('write');
      expect(tools(toolResultPayload)).not.toContain('submit_plan');
      expect(tools(toolResultPayload)).toContain('bash');
      expect(tools(toolResultPayload)).toContain('start_task');
      expect(toolResultPayload.messages[0].content).toContain('默认可执行只读/查询类命令');
      expect(toolResultPayload.messages[0].content).not.toContain('本轮固定只读');
      expect(received.some((payload) => {
        const lastMsg = payload.messages?.at(-1);
        return lastMsg?.role === 'tool' && String(lastMsg.content).includes('任务 ID：');
      })).toBe(true);
      // 随后由自动流程进入总控模式：出现协调工具，且任务侧工具集不再包含 start_task
      const taskPayload = await waitFor(async () => {
        const p = received.find((payload) => tools(payload).includes('dispatch_worker') && tools(payload).includes('complete_task'));
        return p ?? null;
      }, 15_000);
      expect(tools(taskPayload)).not.toContain('start_task');
      expect(tools(taskPayload)).not.toContain('submit_plan');
      expect(tools(taskPayload)).toContain('write');
      expect(tools(taskPayload)).toContain('bash');
      expect(tools(taskPayload)).toContain('dispatch_worker');
      expect(taskPayload.messages[0].content).not.toContain('本轮固定只读');
      expect(taskPayload.messages[0].content).toContain('总控工作模式');
      await runner.stopSession(sid);
      await waitIdle(sid);
    } finally {
      runner.onAutoFlowTask = original;
    }
  });

  it('咨询运行中尝试转换或转发写请求不越界；结束后通过显式落地入口进入任务', async () => {
    const sid = await createConsult();
    let reject: () => void = () => undefined;
    const reachedWrite = new Promise<void>((r) => { reject = r; });
    activeSessionId = sid;
    denyWrite = reject;
    const attemptWriteTurn = await runner.sendMessage(sid, '先讨论方案，不要写盘');
    await reachedWrite;
    await waitFor(async () => promotionRejected);
    expect(store.getSessionRow(sid)?.kind).toBe('chat');
    await waitIdle(sid);
    expect(fs.existsSync(path.join(cwd, 'escaped.txt'))).toBe(false);
    expect(store.listApprovals({ status: 'pending' })).toHaveLength(0);
    expect(attemptWriteTurn.runId).toBeTruthy();
    // autoStart=false：会话转成 task，但即便默认看板 autoFlow=true 也不得触发自动流程。
    const originalAutoFlow = runner.onAutoFlowTask;
    let autoFlowTriggered = 0;
    runner.onAutoFlowTask = (taskId) => {
      if (taskId === sid) autoFlowTriggered += 1;
      originalAutoFlow?.(taskId);
    };
    try {
      const sameSession = await runner.startTaskFromChat(sid, { autoStart: false });
      expect(store.getSessionRow(sid)?.kind).toBe('task');
      expect(sameSession.task.id).toBe(sid);
      const board = store.getBoardRow(sameSession.boardId)!;
      expect(board.autoFlow).toBe(true);
      // 自动流程通过 setImmediate 触发；这里排空事件循环（不使用固定 sleep）后断言未触发。
      for (let i = 0; i < 8; i += 1) await new Promise<void>((resolve) => setImmediate(resolve));
      expect(autoFlowTriggered).toBe(0);
    } finally {
      runner.onAutoFlowTask = originalAutoFlow;
    }
  });

  it('咨询内委派只读子代理：写入请求被拒绝且不会绕过审计落盘', async () => {
    const sid = await createConsult();
    // 先发一句普通咨询触发委派，然后直接验证在只读咨询里实际委派出的子代理。
    const settled = new Promise<string>((resolve) => { childWriteRejection = { resolve }; });
    const attemptWriteTurn = runner.sendMessage(sid, '先讨论方案，不要写盘');
    // 通知信号可能在 sendMessage 的 Promise 返回前到达，不能把同步 resolve 的 Promise 留到之后再监听。
    const childResult = await Promise.race([settled, new Promise<string>((resolve) => setTimeout(() => resolve('STAGE_TIMEOUT'), 16_000))]);
    expect(childResult).toContain('只读子代理只能调用只读检索工具');
    expect(childResult).toContain('禁止调用 write');
    expect(childResult).not.toContain('write_file');
    expect(fs.existsSync(path.join(cwd, 'escaped.txt'))).toBe(false);
    await waitIdle(sid);
    expect(store.listApprovals({ status: 'pending' })).toHaveLength(0);
  });
  it('普通咨询默认可执行受控命令：无需开关即带 bash，只读命令逐条审批执行，变更命令硬拒绝并引导建任务，判定不依赖历史开关字段', async () => {
    const sid = await createConsult();
    // 会话开关已移除：对外不再暴露 allowConsultExec 字段，旧路由已下线
    const before = await api('GET', `/sessions/${sid}`);
    expect(before.session.allowConsultExec).toBeUndefined();
    expect((await apiResponse('POST', `/sessions/${sid}/consult-exec`, { allow: true })).status).toBe(404);

    // 只读命令：无需任何开关，工具集默认含 bash、不含 write/edit/MCP；提示词为默认咨询命令执行说明
    consultExecTurn = 'read';
    received.length = 0;
    const r1 = await apiResponse('POST', `/sessions/${sid}/messages`, { content: '查一下当前 Node 版本，不要改任何文件' });
    expect(r1.status).toBe(202);
    const pending = await waitFor(async () => {
      const list = store.listApprovals({ status: 'pending' });
      return list.length ? list[0] : null;
    }, 10_000);
    expect(pending.toolName).toBe('bash');
    expect(pending.category).toBe('exec');
    expect(pending.actionKey).toBe('exec:command');
    expect(pending.sessionId).toBe(sid);
    // 默认策略 exec=auto，但咨询轮仍强制审批：未批准前不会执行
    expect(store.listExecAudit(50).some((a) => a.command === 'node -v')).toBe(false);
    const decided = await apiResponse('POST', `/approvals/${pending.id}`, { decision: 'approve_once', note: '' });
    expect(decided.status).toBe(200);
    await waitIdle(sid);
    const main = received.find((p) => tools(p).includes('bash'));
    expect(main).toBeDefined();
    expect(tools(main)).toContain('start_task');
    expect(tools(main)).not.toContain('write');
    expect(tools(main)).not.toContain('edit');
    expect(tools(main)).not.toContain('mcp__consult-test__write_remote');
    const mainPrompt = String(main.messages[0].content);
    expect(mainPrompt).toContain('默认可执行只读/查询类命令');
    expect(mainPrompt).toContain('每条命令都需要用户批准');
    expect(mainPrompt).toContain('会被硬拒绝');
    expect(mainPrompt).toContain('start_task');
    expect(mainPrompt).not.toContain('本轮固定只读');
    expect(mainPrompt).not.toContain('已开启');
    const audit = store.listExecAudit(50).find((a) => a.command === 'node -v');
    expect(audit).toBeDefined();
    expect(audit?.exitCode).toBe(0);
    expect(
      received.some((p) => p.messages?.some((m: any) => m.role === 'tool' && String(m.content).includes(process.version)))
    ).toBe(true);

    // 变更类命令：不弹审批、不执行、不落盘，硬拒绝并提示 start_task
    const auditCountBefore = store.listExecAudit(50).length;
    consultExecTurn = 'write';
    received.length = 0;
    await send(sid, '把结果写到 escaped.txt');
    expect(store.listApprovals({ status: 'pending' })).toHaveLength(0);
    expect(fs.existsSync(path.join(cwd, 'escaped.txt'))).toBe(false);
    expect(store.listExecAudit(50).length).toBe(auditCountBefore);
    const toolTexts = received
      .flatMap((p) => p.messages ?? [])
      .filter((m: any) => m.role === 'tool')
      .map((m: any) => String(m.content));
    expect(toolTexts.some((c: string) => c.includes('咨询轮不能执行') && c.includes('start_task'))).toBe(true);

    // 存量旧会话：把 allow_consult_exec 置 0（旧数据），咨询会话仍默认带 bash 能力（判定不依赖该字段）
    const legacyAuditBefore = store.listExecAudit(50).length;
    store.updateSession(sid, { allowConsultExec: false, updatedAt: Date.now() });
    expect(store.getSessionRow(sid)?.allowConsultExec).toBe(false);
    consultExecTurn = 'read';
    received.length = 0;
    const legacyRun = await apiResponse('POST', `/sessions/${sid}/messages`, { content: '再查一次 Node 版本' });
    expect(legacyRun.status).toBe(202);
    const legacyPending = await waitFor(async () => {
      const list = store.listApprovals({ status: 'pending' });
      return list.length ? list[0] : null;
    }, 10_000);
    expect(legacyPending.toolName).toBe('bash');
    expect(legacyPending.category).toBe('exec');
    const legacyApproved = await apiResponse('POST', `/approvals/${legacyPending.id}`, { decision: 'approve_once', note: '' });
    expect(legacyApproved.status).toBe(200);
    await waitIdle(sid);
    const legacyMain = received.find((p) => tools(p).includes('bash'));
    expect(legacyMain).toBeDefined();
    expect(tools(legacyMain)).toContain('start_task');
    expect(tools(legacyMain)).not.toContain('write');
    expect(tools(legacyMain)).not.toContain('edit');
    expect(String(legacyMain.messages[0].content)).toContain('默认可执行只读/查询类命令');
    expect(String(legacyMain.messages[0].content)).not.toContain('本轮固定只读');
    expect(store.listExecAudit(50).length).toBeGreaterThan(legacyAuditBefore);
  });

});
