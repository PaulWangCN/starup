/**
 * 验收标准结构化解析回归：
 * - extractAcceptanceCriteria 把任务描述里的「验收标准」小节解析为固定编号清单 C1..Cn；
 * - formatAcceptanceCriteriaList 输出提示词用的清单行；
 * - Runner 的 coordinator 系统提示词只在 coordinator 模式、且任务带验收标准时注入自查块。
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { WebStore } from '../store';
import { McpManager } from '../mcp';
import { WebRunner } from '../runner';
import type { SessionRow } from '../types';
import type { WorkflowRunInfo } from '../runner';
import {
  extractAcceptanceCriteria,
  formatAcceptanceCriteriaList,
  MAX_ACCEPTANCE_CRITERIA,
  MAX_CRITERION_TEXT_CHARS,
} from '../acceptanceCriteria';

jest.setTimeout(60000);

let tmpRoot = '';
const cleanups: Array<() => void> = [];

beforeAll(() => {
  tmpRoot = fs.mkdtempSync(path.join(process.env.STARUP_TEST_TMP || os.tmpdir(), 'starup-acceptance-criteria-'));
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

describe('extractAcceptanceCriteria 解析规则', () => {
  test('产品度量模板描述：3 条 C1..C3 且去掉结尾标点', () => {
    const desc = '产品度量建议：优先加强验证者规则。\n\n样本量：111\n\n验收标准：\n1. 甲；\n2. 乙；\n3. 丙。';
    const criteria = extractAcceptanceCriteria(desc);
    expect(criteria).toEqual([
      { id: 'C1', text: '甲' },
      { id: 'C2', text: '乙' },
      { id: 'C3', text: '丙' },
    ]);
  });

  test('## 验收标准 + `- ` 列表', () => {
    const desc = '目标说明\n\n## 验收标准\n- 新增验收标准解析模块\n- 补齐单元测试\n\n## 备注\n- 不动前端';
    const criteria = extractAcceptanceCriteria(desc);
    expect(criteria).toEqual([
      { id: 'C1', text: '新增验收标准解析模块' },
      { id: 'C2', text: '补齐单元测试' },
    ]);
  });

  test('**验收标准** 粗体标题，支持标题内联条款', () => {
    expect(extractAcceptanceCriteria('**验收标准**\n1. 甲\n2. 乙')).toEqual([
      { id: 'C1', text: '甲' },
      { id: 'C2', text: '乙' },
    ]);
    expect(extractAcceptanceCriteria('### 验收标准：\n1. 甲\n2. 乙')).toEqual([
      { id: 'C1', text: '甲' },
      { id: 'C2', text: '乙' },
    ]);
  });

  test('标题行内联条款：验收标准：1. 甲；2. 乙', () => {
    expect(extractAcceptanceCriteria('需求描述\n\n验收标准：1. 甲；2. 乙')).toEqual([
      { id: 'C1', text: '甲' },
      { id: 'C2', text: '乙' },
    ]);
    expect(extractAcceptanceCriteria('验收标准: 1. 甲; 2. 乙。')).toEqual([
      { id: 'C1', text: '甲' },
      { id: 'C2', text: '乙' },
    ]);
    // 内联只有一段文本时作为单条条款
    expect(extractAcceptanceCriteria('验收标准：全部测试通过')).toEqual([{ id: 'C1', text: '全部测试通过' }]);
  });

  test('（1）括号编号与 1、1) 多种编号形式', () => {
    expect(extractAcceptanceCriteria('验收标准：\n（1）甲\n（2）乙\n(3) 丙')).toEqual([
      { id: 'C1', text: '甲' },
      { id: 'C2', text: '乙' },
      { id: 'C3', text: '丙' },
    ]);
    expect(extractAcceptanceCriteria('验收标准：\n1、甲\n2) 乙\n3. 丙')).toEqual([
      { id: 'C1', text: '甲' },
      { id: 'C2', text: '乙' },
      { id: 'C3', text: '丙' },
    ]);
  });

  test('续行合并与行内标记清理', () => {
    const desc = [
      '## 验收标准',
      '1. **新增** `acceptanceCriteria` 模块，',
      '   导出解析函数',
      '2. __补齐__ 单元测试。',
    ].join('\n');
    expect(extractAcceptanceCriteria(desc)).toEqual([
      { id: 'C1', text: '新增 acceptanceCriteria 模块， 导出解析函数' },
      { id: 'C2', text: '补齐 单元测试' },
    ]);
  });

  test('空行后不是条款项 / 新标题 / 无小节时结束或返回空', () => {
    expect(extractAcceptanceCriteria('## 验收标准\n1. 甲\n\n补充说明一段普通文字\n2. 乙')).toEqual([
      { id: 'C1', text: '甲' },
    ]);
    expect(extractAcceptanceCriteria('## 验收标准\n1. 甲\n## 其他\n2. 乙')).toEqual([{ id: 'C1', text: '甲' }]);
    expect(extractAcceptanceCriteria('只描述目标，没有验收标准小节\n1. 不是条款')).toEqual([]);
    expect(extractAcceptanceCriteria('')).toEqual([]);
    expect(extractAcceptanceCriteria(null)).toEqual([]);
    expect(extractAcceptanceCriteria(undefined)).toEqual([]);
  });

  test('超过 12 条截断；超长文本截断并加省略号', () => {
    const lines = ['验收标准：', ...Array.from({ length: MAX_ACCEPTANCE_CRITERIA + 5 }, (_, i) => `${i + 1}. 条款${i + 1}`)];
    const criteria = extractAcceptanceCriteria(lines.join('\n'));
    expect(criteria).toHaveLength(MAX_ACCEPTANCE_CRITERIA);
    expect(criteria[0]).toEqual({ id: 'C1', text: '条款1' });
    expect(criteria[MAX_ACCEPTANCE_CRITERIA - 1].id).toBe(`C${MAX_ACCEPTANCE_CRITERIA}`);

    const long = '长'.repeat(MAX_CRITERION_TEXT_CHARS + 50);
    const [item] = extractAcceptanceCriteria(`验收标准：\n1. ${long}`);
    expect(item.text.endsWith('…')).toBe(true);
    expect(item.text.startsWith('长长')).toBe(true);
    expect(item.text.length).toBeLessThanOrEqual(MAX_CRITERION_TEXT_CHARS + 1);
  });

  test('formatAcceptanceCriteriaList 输出精确形态；无条款返回空串', () => {
    expect(
      formatAcceptanceCriteriaList([
        { id: 'C1', text: '甲' },
        { id: 'C2', text: '乙' },
      ])
    ).toBe('- [C1] 甲\n- [C2] 乙');
    expect(formatAcceptanceCriteriaList([])).toBe('');
  });
});

describe('coordinator 系统提示词：验收标准自查块', () => {
  function mkRunner(): { store: WebStore; runner: WebRunner; dir: string } {
    const dir = fs.mkdtempSync(path.join(tmpRoot, 'prompt-'));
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

  function sessionRow(overrides: Partial<SessionRow> & { id: string; kind: SessionRow['kind'] }): SessionRow {
    const at = Date.now();
    return {
      title: '验收标准提示词',
      description: '',
      workspaceId: 'ws-test',
      workspacePath: tmpRoot,
      agentId: 'builtin-assistant',
      agentName: '总控助手',
      agentIcon: 'assistant',
      agentColor: '#2c5f63',
      cwd: tmpRoot,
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
      ...overrides,
    } as SessionRow;
  }

  test('带验收标准的任务 + coordinator 工具集 → 系统提示词含自查块与 [C1]；非 coordinator 模式不出现', async () => {
    const { store, runner } = mkRunner();
    const agent = { name: '测试总控', systemPrompt: '' } as any;
    runner.workflowHooks = { saveArtifact: () => ({ success: true }) } as any;

    // 任务行（带验收标准）
    const taskRow = sessionRow({
      id: 'task-ac-prompt',
      kind: 'task',
      description: '实现验收标准解析\n\n验收标准：\n1. 解析固定编号\n2. 复用同一清单',
    });
    store.createTask(taskRow, Date.now());
    const wf: WorkflowRunInfo = { mode: 'coordinator', taskId: taskRow.id, stageId: 'in_progress', stepId: null };
    const toolset = await (runner as any).buildToolset(taskRow, agent, wf, 'run-prompt', false, false);
    const sys: string = await (runner as any).buildSystemPrompt(taskRow, agent, toolset);
    expect(sys).toContain('## 验收标准自查（交付前必做）');
    expect(sys).toContain('任务的验收标准清单（编号固定；只读验证子代理按同一份编号逐条核对）：');
    expect(sys).toContain('- [C1] 解析固定编号');
    expect(sys).toContain('- [C2] 复用同一清单');
    expect(sys).toContain('调用 submit_verification 提交只读验证前逐条自查');

    // 任务行（无验收标准）→ 回退文案
    const plainRow = sessionRow({ id: 'task-ac-plain', kind: 'task', description: '没有列验收标准的任务' });
    store.createTask(plainRow, Date.now());
    const wfPlain: WorkflowRunInfo = { mode: 'coordinator', taskId: plainRow.id, stageId: 'in_progress', stepId: null };
    const toolsetPlain = await (runner as any).buildToolset(plainRow, agent, wfPlain, 'run-prompt', false, false);
    const sysPlain: string = await (runner as any).buildSystemPrompt(plainRow, agent, toolsetPlain);
    expect(sysPlain).toContain('## 验收标准自查（交付前必做）');
    expect(sysPlain).toContain('任务未显式列出验收标准');
    expect(sysPlain).not.toContain('[C1]');

    // 非 coordinator 模式（chat 只读咨询）不出现自查块
    const chatRow = sessionRow({
      id: 'chat-ac-prompt',
      kind: 'chat',
      description: '验收标准：\n1. 不该出现',
      taskStatus: null,
    });
    store.insertSession(chatRow);
    const chatToolset = await (runner as any).buildToolset(chatRow, agent, null, 'run-chat', false, false);
    const chatSys: string = await (runner as any).buildSystemPrompt(chatRow, agent, chatToolset);
    expect(chatSys).not.toContain('## 验收标准自查（交付前必做）');
    expect(chatSys).not.toContain('调用 submit_verification 提交只读验证前逐条自查');
  });
});
