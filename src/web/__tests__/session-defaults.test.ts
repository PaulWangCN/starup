/**
 * 新建会话弹窗默认选中逻辑：列表加载中不误报、数据晚到后回填默认项、不覆盖用户手动选择。
 * 纯函数测试，不依赖 DOM / 网络。
 *
 * 被测模块在前端目录（web/src/lib/sessionDefaults.ts）。这里用 require 按运行时加载，
 * 不写顶层 import：后端 tsc 编译（rootDir=src）不会把前端文件拉进编译图。
 */
interface WorkspaceLike {
  id: string;
  isDefault: boolean;
}
interface AgentLike {
  id: string;
  enabled: boolean;
}
interface Selection {
  workspaceId: string;
  agentId: string;
}
interface SessionDefaultsModule {
  EMPTY_SESSION_SELECTION: Selection;
  pickDefaultWorkspaceId(workspaces: WorkspaceLike[]): string;
  pickDefaultAgentId(agents: AgentLike[], initialAgentId?: string | null): string;
  resolveSessionSelection(
    current: Selection,
    sources: { workspaces: WorkspaceLike[]; agents: AgentLike[]; initialAgentId?: string | null },
  ): Selection;
}

const sessionDefaults = require('../../../web/src/lib/sessionDefaults') as SessionDefaultsModule;
const {
  EMPTY_SESSION_SELECTION,
  pickDefaultAgentId,
  pickDefaultWorkspaceId,
  resolveSessionSelection,
} = sessionDefaults;

const ws = (id: string, isDefault = false): WorkspaceLike => ({ id, isDefault });
const agent = (id: string, enabled = true): AgentLike => ({ id, enabled });

describe('pickDefaultWorkspaceId', () => {
  test('默认工作区 isDefault 优先，其次是列表第一个，空列表返回空串', () => {
    const workspaces = [ws('a'), ws('b', true), ws('c')];
    expect(pickDefaultWorkspaceId(workspaces)).toBe('b');
    expect(pickDefaultWorkspaceId([ws('a'), ws('b')])).toBe('a');
    expect(pickDefaultWorkspaceId([])).toBe('');
  });
});

describe('pickDefaultAgentId', () => {
  test('initialAgentId 仅在启用时优先，否则回退到第一个启用 Agent', () => {
    const agents = [agent('off', false), agent('first'), agent('preferred'), agent('other')];
    expect(pickDefaultAgentId(agents, 'preferred')).toBe('preferred');
    expect(pickDefaultAgentId(agents, 'off')).toBe('first');
    expect(pickDefaultAgentId(agents, 'missing')).toBe('first');
    expect(pickDefaultAgentId(agents)).toBe('first');
    expect(pickDefaultAgentId([agent('off', false)])).toBe('');
    expect(pickDefaultAgentId([])).toBe('');
  });
});

describe('resolveSessionSelection', () => {
  test('列表尚未加载（加载中）时保持空选中，不提前填入也不误清空', () => {
    const current = resolveSessionSelection(EMPTY_SESSION_SELECTION, { workspaces: [], agents: [] });
    expect(current).toEqual({ workspaceId: '', agentId: '' });
    // 已有选择时列表暂时为空（例如刷新）也不清空
    const kept = { workspaceId: 'w1', agentId: 'a1' };
    expect(resolveSessionSelection(kept, { workspaces: [], agents: [] })).toBe(kept);
  });

  test('数据晚到后补全默认工作区与第一个启用 Agent，并返回新对象', () => {
    const next = resolveSessionSelection(EMPTY_SESSION_SELECTION, {
      workspaces: [ws('a'), ws('default', true)],
      agents: [agent('off', false), agent('a1'), agent('a2')],
    });
    expect(next).toEqual({ workspaceId: 'default', agentId: 'a1' });
  });

  test('工作区先到、Agent 还在加载：先补工作区，Agent 保持空串', () => {
    const partial = resolveSessionSelection(EMPTY_SESSION_SELECTION, {
      workspaces: [ws('a'), ws('default', true)],
      agents: [],
    });
    expect(partial).toEqual({ workspaceId: 'default', agentId: '' });
    // Agent 到达后只补 Agent，不回退已选的工作区（即使此时默认工作区已换）
    const full = resolveSessionSelection(partial, {
      workspaces: [ws('new-default', true), ws('default')],
      agents: [agent('a1')],
    });
    expect(full).toEqual({ workspaceId: 'default', agentId: 'a1' });
  });

  test('入口指定的 initialAgentId 在 Agent 数据到达后生效（启用时）', () => {
    const next = resolveSessionSelection(EMPTY_SESSION_SELECTION, {
      workspaces: [ws('w')],
      agents: [agent('a1'), agent('a2')],
      initialAgentId: 'a2',
    });
    expect(next.agentId).toBe('a2');
    // 未启用 / 不存在则回退第一个启用 Agent
    expect(
      resolveSessionSelection(EMPTY_SESSION_SELECTION, {
        workspaces: [ws('w')],
        agents: [agent('a1'), agent('a2', false)],
        initialAgentId: 'a2',
      }).agentId,
    ).toBe('a1');
  });

  test('用户手动选择的工作区与 Agent 在列表刷新后保持不变', () => {
    const manual = { workspaceId: 'b', agentId: 'a2' };
    const next = resolveSessionSelection(manual, {
      workspaces: [ws('default', true), ws('b'), ws('c')],
      agents: [agent('a1'), agent('a2')],
    });
    expect(next).toBe(manual);
    // 默认工作区换了也不影响手选
    const refreshed = resolveSessionSelection(manual, {
      workspaces: [ws('c', true), ws('b')],
      agents: [agent('a2'), agent('a1')],
    });
    expect(refreshed).toBe(manual);
  });

  test('已选工作区被删除或 Agent 被停用后回退到当前默认 / 第一个启用 Agent', () => {
    const next = resolveSessionSelection(
      { workspaceId: 'gone', agentId: 'disabled' },
      { workspaces: [ws('default', true), ws('b')], agents: [agent('disabled', false), agent('enabled')] },
    );
    expect(next).toEqual({ workspaceId: 'default', agentId: 'enabled' });
  });

  test('列表已加载但没有任何启用 Agent 时清空 Agent，不保留失效选择', () => {
    const next = resolveSessionSelection(
      { workspaceId: 'b', agentId: 'disabled' },
      { workspaces: [ws('default', true), ws('b')], agents: [agent('disabled', false)] },
    );
    expect(next).toEqual({ workspaceId: 'b', agentId: '' });
  });

  test('完全加载且有默认项时幂等（不会在 effect 中反复触发更新）', () => {
    const once = resolveSessionSelection(EMPTY_SESSION_SELECTION, {
      workspaces: [ws('default', true), ws('b')],
      agents: [agent('a1')],
    });
    const twice = resolveSessionSelection(once, {
      workspaces: [ws('default', true), ws('b')],
      agents: [agent('a1')],
    });
    expect(twice).toBe(once);
  });
});
