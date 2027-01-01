/**
 * 完成通知文案与提示词回归：
 * - 工具描述 / 总控人设 / 启动与反馈指令 / Runner 总控工作模式系统提示都要求：
 *   `submit_report` 只用于过程中的进展/风险/取舍，不用它提前宣布任务完成；
 *   完成通知由系统在只读验证通过、进入待验收后自动发送；
 * - 旧的「submit_report → complete_task」序列不再出现在启动指令中；
 * - 手动 submit_report 的返回文案也提示上述语义。
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { WebStore } from '../store';
import { McpManager } from '../mcp';
import { WebRunner } from '../runner';
import { WorkflowOrchestrator, type WorkflowRunnerLike } from '../orchestrator';
import { workflowToolDefs } from '../tools';
import { BUILTIN_ROLE_TEMPLATES, COORDINATOR_AGENT_ID } from '../roles';
import type { SessionRow } from '../types';
import type { WorkflowHookContext, WorkflowRunInfo, WorkflowTurnResult } from '../runner';

jest.setTimeout(30000);

let tmpRoot = '';
const cleanups: Array<() => void> = [];

beforeAll(() => {
  tmpRoot = fs.mkdtempSync(path.join(process.env.STARUP_TEST_TMP || os.tmpdir(), 'starup-completion-notice-'));
});

afterEach(() => {
  while (cleanups.length) {
    try {
      cleanups.pop()!();
    } catch {
      /* ignore */
    }
  }
});

afterAll(() => {
  try {
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch {
    /* ignore */
  }
});

function writeFile(dir: string, rel: string, content: string): void {
  const p = path.join(dir, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content, 'utf8');
}

function createTask(store: WebStore, id: string, cwd: string): SessionRow {
  const at = Date.now();
  const row: SessionRow = {
    id,
    kind: 'task',
    title: `完成通知提示词任务 ${id}`,
    description: '确认完成通知文案与提示词语义',
    workspaceId: 'ws-test',
    workspacePath: cwd,
    agentId: 'builtin-assistant',
    agentName: '总控助手',
    agentIcon: 'assistant',
    agentColor: '#2c5f63',
    cwd,
    isolation: false,
    gitMode: 'direct',
    branch: null,
    baseBranch: null,
    worktreeId: null,
    modelConfigId: null,
    modelId: null,
    taskStatus: 'in_progress',
    taskOrder: null,
    statusChangedAt: null,
    boardId: 'board-default',
    autoFlow: false,
    parentTaskId: null,
    planStepId: null,
    parentSessionId: null,
    budgetMaxCostUsd: 0,
    budgetMaxTokens: 0,
    budgetMaxWallMinutes: 0,
    archivedAt: null,
    createdAt: at,
    updatedAt: at,
    lastMessageAt: at,
  };
  store.createTask(row, at);
  return row;
}

function hookCtx(taskId: string): WorkflowHookContext {
  return { taskId, runId: 'fake-run-coordinator', agentId: COORDINATOR_AGENT_ID, stageId: 'stage-in_progress', stepId: null };
}

let promptSeq = 0;

/** 极简伪 Runner：记录总控收到的每轮输入与系统通道，并按契约落库，回合立即完成。 */
class PromptRunner implements WorkflowRunnerLike {
  workflowHooks: WorkflowRunnerLike['workflowHooks'] = null;
  coordinatorPrompts: string[] = [];
  coordinatorTurns: Array<{ content: string | null; directive: string; record: string }> = [];
  constructor(private readonly store: WebStore) {}
  async createWorkflowSession(): Promise<SessionRow> {
    throw new Error('本用例不创建子会话');
  }
  async runWorkflowTurn(
    _sessionId: string,
    content: string | null,
    wf: WorkflowRunInfo,
    opts: { attachmentIds?: string[]; systemDirective?: string; systemRecord?: string } = {}
  ): Promise<{ runId: string; result: Promise<WorkflowTurnResult>; eventSeq: number }> {
    const runId = `fake-run-${++promptSeq}`;
    if (wf.mode === 'coordinator') {
      const text = typeof content === 'string' ? content.trim() : '';
      const directive = (opts.systemDirective ?? '').trim();
      this.coordinatorTurns.push({ content, directive, record: opts.systemRecord ?? '' });
      this.coordinatorPrompts.push([text, directive].filter(Boolean).join('\n'));
      if (text) this.store.addMessage(wf.taskId, { role: 'user', content: text });
      else if (opts.systemRecord) this.store.addMessage(wf.taskId, { role: 'system', content: opts.systemRecord });
    }
    return { runId, result: Promise.resolve({ status: 'completed' }), eventSeq: 0 };
  }
  stopSession(): { ok: true; stopping: boolean } {
    return { ok: true, stopping: false };
  }
  notify(): void {
    /* no-op */
  }
}

async function waitIdle(orch: WorkflowOrchestrator, taskId: string): Promise<void> {
  const started = Date.now();
  while (orch.getWorkflow(taskId).running) {
    if (Date.now() - started > 10000) throw new Error('等待总控回合结束超时');
    await new Promise((r) => setTimeout(r, 5));
  }
}

describe('完成通知：工具描述与提示词', () => {
  test('workflowToolDefs(coordinator)：submit_report 只用于过程汇报，complete_task 说明系统自动发完成通知', () => {
    const defs = workflowToolDefs('coordinator');
    const byName = new Map(defs.map((d) => [d.function.name, d.function]));
    const submit = byName.get('submit_report') as any;
    expect(submit).toBeTruthy();
    expect(submit.description).toContain('不要用它宣布任务完成或等待验收');
    expect(submit.description).toContain('系统会自动向用户收件箱发送完成通知');
    expect(submit.description).not.toContain('完成摘要');
    const complete = byName.get('complete_task') as any;
    expect(complete).toBeTruthy();
    expect(complete.description).toContain('任务完成，等你验收');
    expect(complete.description).toContain('无需事先用 submit_report 汇报完成');
    expect(complete.description).toContain('先调用 submit_verification');
    const verify = byName.get('submit_verification') as any;
    expect(verify).toBeTruthy();
    expect(verify.description).toContain('只读验证');
    expect(verify.description).toContain('complete_task');
    expect(verify.parameters.properties).toEqual({});
  });

  test('内置总控人设：submit_report 仅用于过程进展/风险，完成通知由系统在待验收时自动发', () => {
    const prompt = BUILTIN_ROLE_TEMPLATES[0].systemPrompt;
    expect(prompt).toContain('`submit_report` 仅用于过程中需要用户知晓的进展/风险');
    expect(prompt).toContain('验证通过进入待验收后系统自动发完成通知');
    expect(prompt).not.toContain('`submit_report` 向用户汇报，`complete_task` 收口');
  });

  test('start() 启动指令不再含「submit_report → complete_task」序列；submit_report 返回文案与打回/反馈指令都要求不要用 submit_report 宣布完成', async () => {
    // 说明：完成通知/不要用 submit_report 宣布完成的常驻说明保留在 Runner 总控系统提示词与工具描述里（见其它用例与下方 Runner 测试）；
    // 编排器本轮指令只给当前触发要点，且用户原话以原文落 role:'user'，不再被系统文案前后包裹。
    const dir = fs.mkdtempSync(path.join(tmpRoot, 'orch-'));
    const cwd = path.join(dir, 'repo');
    fs.mkdirSync(cwd, { recursive: true });
    const store = new WebStore(path.join(dir, 'data'));
    const runner = new PromptRunner(store);
    const orch = new WorkflowOrchestrator(store, runner);
    cleanups.push(() => {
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
    const taskId = 'task-completion-prompts';
    createTask(store, taskId, cwd);

    orch.start(taskId);
    const started = Date.now();
    while (runner.coordinatorPrompts.length < 1) {
      if (Date.now() - started > 10000) throw new Error('等待启动指令超时');
      await new Promise((r) => setTimeout(r, 5));
    }
    const startTurn = runner.coordinatorTurns[0];
    expect(startTurn.content).toBeNull();
    expect(startTurn.directive).toContain('complete_task');
    expect(startTurn.directive).toContain('submit_verification');
    expect(startTurn.directive).not.toContain('submit_report → complete_task');
    expect(startTurn.directive).not.toContain('运行验证 → submit_report');
    expect(startTurn.directive).not.toContain('【开始任务】');
    expect(store.listMessages(taskId).some((m) => m.role === 'user')).toBe(false);
    // 开工不再落 role:'system' 的「开始任务」记录（任务对话里不出现无价值的系统通知卡片）
    expect(store.listMessages(taskId).some((m) => m.role === 'system')).toBe(false);
    expect(startTurn.directive).toContain('任务理解与方案');
    await waitIdle(orch, taskId);

    // 手动 submit_report 仍可用，但返回文案提醒不要用它宣布任务完成
    const hooks = runner.workflowHooks!;
    const rep = await hooks.submitReport!(hookCtx(taskId), { title: '进度同步', summary: '正在运行相关测试' });
    expect(rep.success).toBe(true);
    expect(rep.result).toContain('不要用 submit_report 宣布任务完成或等待验收');
    expect(rep.result).toContain('任务完成通知由系统在 submit_verification 通过只读验证、complete_task 收口进入待验收后自动发送');
    const reports = store.listReports(taskId);
    expect(reports).toHaveLength(1);
    expect(reports[0].title).toBe('进度同步');

    // 打回重做：用户原话逐字落 role:'user'，系统说明走 systemDirective
    orch.rework(taskId, '请补充边界测试');
    const t1 = Date.now();
    while (runner.coordinatorTurns.length < 2) {
      if (Date.now() - t1 > 10000) throw new Error('等待打回指令超时');
      await new Promise((r) => setTimeout(r, 5));
    }
    const reworkTurn = runner.coordinatorTurns[1];
    expect(reworkTurn.content).toBe('请补充边界测试');
    expect(reworkTurn.directive).toContain('重新完成验证');
    expect(reworkTurn.directive).not.toContain('请补充边界测试');
    expect(reworkTurn.directive).not.toContain('【打回重做】');
    expect(reworkTurn.directive).not.toContain('向用户汇报并调用 complete_task');
    const reworkMsg = [...store.listMessages(taskId)].reverse().find((m) => m.role === 'user');
    expect(reworkMsg?.content).toBe('请补充边界测试');
    await waitIdle(orch, taskId);

    // 待验收阶段反馈：同样原文落库，无前后缀
    await orch.continueFromAwaitingAcceptance(taskId, '请补充边界测试的断言');
    const t2 = Date.now();
    while (runner.coordinatorTurns.length < 3) {
      if (Date.now() - t2 > 10000) throw new Error('等待待验收反馈指令超时');
      await new Promise((r) => setTimeout(r, 5));
    }
    const feedbackTurn = runner.coordinatorTurns[2];
    expect(feedbackTurn.content).toBe('请补充边界测试的断言');
    expect(feedbackTurn.directive).toContain('重新提交验收');
    expect(feedbackTurn.directive).not.toContain('请补充边界测试的断言');
    expect(feedbackTurn.directive).not.toContain('【验收阶段反馈】');
    const feedbackMsg = [...store.listMessages(taskId)].reverse().find((m) => m.role === 'user');
    expect(feedbackMsg?.content).toBe('请补充边界测试的断言');
    await waitIdle(orch, taskId);
  });

  test('Runner 总控工作模式系统提示：submit_report 不用于宣布完成，说明系统自动发送完成通知', async () => {
    const dir = fs.mkdtempSync(path.join(tmpRoot, 'runner-'));
    const store = new WebStore(path.join(dir, 'data'));
    const mcp = new McpManager(store, () => undefined);
    const runner = new WebRunner(store, mcp, () => undefined);
    cleanups.push(() => {
      try {
        void mcp.shutdown();
      } catch {
        /* ignore */
      }
      try {
        runner.codeIndexService.close();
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
    const row = {
      id: 'ses-task-prompt',
      title: '总控提示词测试',
      kind: 'task',
      cwd: dir,
      workspacePath: dir,
      workspaceId: 'ws-test',
      agentId: 'builtin-assistant',
      gitMode: 'direct',
      taskStatus: 'in_progress',
      boardId: 'board-default',
    } as any;
    const agent = { name: '测试总控', systemPrompt: '' } as any;
    runner.workflowHooks = { saveArtifact: () => ({ success: true }) } as any;
    const wf: WorkflowRunInfo = { mode: 'coordinator', taskId: row.id, stageId: 'in_progress', stepId: null };
    const toolset = await (runner as any).buildToolset(row, agent, wf, 'run-prompt', false, false);
    const names = toolset.defs.map((d: any) => d.function.name);
    expect(names).toEqual(expect.arrayContaining(['submit_report', 'complete_task']));
    const sys = await (runner as any).buildSystemPrompt(row, agent, toolset);
    expect(sys).toContain('## 总控工作模式');
    expect(sys).toContain('更不要用它宣布任务完成或等待验收');
    expect(sys).toContain('任务完成通知由系统在只读验证通过、任务进入待验收后自动发到用户收件箱');
    expect(sys).toContain('不要在 `complete_task` 之前用 `submit_report` 发送完成/待验收汇报');
    expect(sys).toContain('（仅限过程中的进展/风险/取舍，不用于宣布任务完成）');
    expect(sys).not.toContain('重要结论、风险/取舍、需要用户知晓的进展');
  });
});

describe('总控系统提示词：git 交付约定（有约定 / 无约定）', () => {
  function mkRunner(): { store: WebStore; runner: WebRunner; dir: string } {
    const dir = fs.mkdtempSync(path.join(tmpRoot, 'git-habit-prompt-'));
    const store = new WebStore(path.join(dir, 'data'));
    const mcp = new McpManager(store, () => undefined);
    const runner = new WebRunner(store, mcp, () => undefined);
    cleanups.push(() => {
      try {
        void mcp.shutdown();
      } catch {
        /* ignore */
      }
      try {
        runner.codeIndexService.close();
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
    return { store, runner, dir };
  }

  async function coordinatorSystemPrompt(runner: WebRunner, row: SessionRow): Promise<string> {
    const agent = { name: '测试总控', systemPrompt: '' } as any;
    (runner as any).workflowHooks = runner.workflowHooks ?? { saveArtifact: () => ({ success: true }) };
    const wf: WorkflowRunInfo = { mode: 'coordinator', taskId: row.id, stageId: 'in_progress', stepId: null };
    const toolset = await (runner as any).buildToolset(row, agent, wf, 'run-prompt', false, false);
    expect(toolset.defs.map((d: any) => d.function.name)).toContain('git_deliver');
    return await (runner as any).buildSystemPrompt(row, agent, toolset);
  }

  test('无约定：注入「git 交付约定」块，明确默认只报告、merge/push 前必须 ask_user', async () => {
    const { store, runner, dir } = mkRunner();
    const row = createTask(store, 'task-prompt-habit-none', dir);
    writeFile(dir, 'README.md', '# 无约定工作区\n');
    const sys = await coordinatorSystemPrompt(runner, row);
    expect(sys).toContain('## git 交付约定');
    expect(sys).toContain('验收只标记状态，不执行任何 git 操作；代码保留在任务分支/工作树');
    expect(sys).toContain('`git_deliver` 工具');
    expect(sys).toContain('当前工作区没有约定 git 交付习惯：默认只报告、不动手');
    expect(sys).toContain('必须先用 `ask_user` 征得用户同意，再带 `confirmed: true` 调用 `git_deliver`');
    expect(sys).not.toContain('约定文本：');
    expect(sys).not.toContain('允许合并 =');
  });

  test('工作区设置约定：注入约定文本与解析结果；未授权动作提示先 ask_user', async () => {
    const { store, runner, dir } = mkRunner();
    const row = createTask(store, 'task-prompt-habit-workspace', dir);
    store.insertWorkspace({
      id: 'ws-test',
      name: '约定工作区',
      path: dir,
      baseBranch: null,
      color: null,
      gitHabit: '可以合并到基线；不要推送',
      createdAt: 1,
      updatedAt: 1,
    });
    const sys = await coordinatorSystemPrompt(runner, row);
    expect(sys).toContain('## git 交付约定');
    expect(sys).toContain('约定来源：工作区设置');
    expect(sys).toContain('> 可以合并到基线；不要推送');
    expect(sys).toContain('解析结果：允许合并 = 是；允许推送 = 否');
    expect(sys).not.toContain('合并未获授权');
    expect(sys).toContain('推送未获授权');
    expect(sys).not.toContain('当前工作区没有约定 git 交付习惯');
  });

  test('协议来源为工作区根 AGENTS.md 的 git 小节：解析结果反映未授权动作', async () => {
    const { store, runner, dir } = mkRunner();
    const row = createTask(store, 'task-prompt-habit-agents', dir);
    writeFile(dir, 'AGENTS.md', '# 项目约定\n\n## 提交与推送规则\n- 可以推送到 origin\n- 禁止合并到基线\n\n## 代码风格\n- 2 空格缩进\n');
    const sys = await coordinatorSystemPrompt(runner, row);
    expect(sys).toContain('## git 交付约定');
    expect(sys).toContain('约定来源：工作区 AGENTS.md/CLAUDE.md');
    expect(sys).toContain('> - 可以推送到 origin');
    expect(sys).toContain('解析结果：允许合并 = 否；允许推送 = 是');
    expect(sys).toContain('合并未获授权');
    expect(sys).not.toContain('推送未获授权');
    expect(sys).not.toContain('当前工作区没有约定 git 交付习惯');
  });
});
