/**
 * 新建会话弹窗默认工作区逻辑：列表加载中不误报、数据晚到后回填默认项、不覆盖用户手动选择。
 * Agent 管理已删除：弹窗不再有 Agent 选择（新会话固定由内置总控 `builtin-assistant` 承担），
 * 被测模块只剩工作区选择。纯函数测试，不依赖 DOM / 网络。
 *
 * 被测模块在前端目录（web/src/lib/sessionDefaults.ts）。这里用 require 按运行时加载，
 * 不写顶层 import：后端 tsc 编译（rootDir=src）不会把前端文件拉进编译图。
 */
interface WorkspaceLike {
  id: string;
  isDefault: boolean;
}
interface SessionDefaultsModule {
  pickDefaultWorkspaceId(workspaces: WorkspaceLike[]): string;
  resolveWorkspaceSelection(current: string, workspaces: WorkspaceLike[]): string;
}

const sessionDefaults = require('../../../web/src/lib/sessionDefaults') as SessionDefaultsModule;
const { pickDefaultWorkspaceId, resolveWorkspaceSelection } = sessionDefaults;

const ws = (id: string, isDefault = false): WorkspaceLike => ({ id, isDefault });

describe('pickDefaultWorkspaceId', () => {
  test('默认工作区 isDefault 优先，其次是列表第一个，空列表返回空串', () => {
    const workspaces = [ws('a'), ws('b', true), ws('c')];
    expect(pickDefaultWorkspaceId(workspaces)).toBe('b');
    expect(pickDefaultWorkspaceId([ws('a'), ws('b')])).toBe('a');
    expect(pickDefaultWorkspaceId([])).toBe('');
  });
});

describe('resolveWorkspaceSelection', () => {
  test('列表尚未加载（加载中）时保持当前选择，不提前填入也不误清空', () => {
    // 空选中 → 仍为空；已有选择时列表暂时为空（例如刷新）也不清空
    expect(resolveWorkspaceSelection('', [])).toBe('');
    expect(resolveWorkspaceSelection('w1', [])).toBe('w1');
  });

  test('数据晚到后补全默认工作区', () => {
    expect(resolveWorkspaceSelection('', [ws('a'), ws('default', true)])).toBe('default');
  });

  test('用户手动选择的工作区在列表刷新后保持不变', () => {
    expect(resolveWorkspaceSelection('b', [ws('default', true), ws('b'), ws('c')])).toBe('b');
    // 默认工作区换了也不影响手选
    expect(resolveWorkspaceSelection('b', [ws('c', true), ws('b')])).toBe('b');
  });

  test('已选工作区被删除后回退到当前默认工作区', () => {
    expect(resolveWorkspaceSelection('gone', [ws('default', true), ws('b')])).toBe('default');
  });

  test('完全加载且有默认项时幂等（不会在 effect 中反复触发更新）', () => {
    const once = resolveWorkspaceSelection('', [ws('default', true), ws('b')]);
    expect(once).toBe('default');
    expect(resolveWorkspaceSelection(once, [ws('default', true), ws('b')])).toBe(once);
  });
});
