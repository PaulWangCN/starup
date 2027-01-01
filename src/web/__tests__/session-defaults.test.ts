/**
 * 新会话弹窗工作区选择逻辑：不自动预选、不回填默认 / 第一个工作区、不覆盖手选、无效 initial 返回空。
 * Agent 管理已删除：弹窗不再有 Agent 选择（新会话固定由内置总控 `builtin-assistant` 承担），
 * 被测模块只剩工作区选择。纯函数测试，不依赖 DOM / 网络。
 *
 * 被测模块在前端目录（web/src/lib/sessionDefaults.ts）。这里用 require 按运行时加载，
 * 不写顶层 import：后端 tsc 编译（rootDir=src）不会把前端文件拉进编译图。
 */
interface WorkspaceLike {
  id: string;
}
interface SessionDefaultsModule {
  resolveWorkspaceSelection(current: string, workspaces: WorkspaceLike[]): string;
  resolveInitialWorkspaceId(initial: string | undefined, workspaces: WorkspaceLike[]): string;
}

const sessionDefaults = require('../../../web/src/lib/sessionDefaults') as SessionDefaultsModule;
const { resolveWorkspaceSelection, resolveInitialWorkspaceId } = sessionDefaults;

const ws = (id: string): WorkspaceLike => ({ id });

describe('resolveWorkspaceSelection', () => {
  test('当前选择仍有效时保持不变', () => {
    expect(resolveWorkspaceSelection('b', [ws('a'), ws('b'), ws('c')])).toBe('b');
  });

  test('当前为空时不回填任何默认 / 第一个工作区（即使只有一个工作区）', () => {
    expect(resolveWorkspaceSelection('', [ws('a'), ws('b')])).toBe('');
    expect(resolveWorkspaceSelection('', [ws('only')])).toBe('');
    expect(resolveWorkspaceSelection('', [])).toBe('');
  });

  test('当前选择已失效（被删除）时返回空串而不是回填第一个', () => {
    expect(resolveWorkspaceSelection('gone', [ws('a'), ws('b')])).toBe('');
  });

  test('结果幂等（不会在 effect 中反复变化）', () => {
    expect(resolveWorkspaceSelection('', [ws('a'), ws('b')])).toBe('');
    expect(resolveWorkspaceSelection('a', [ws('a'), ws('b')])).toBe('a');
  });
});

describe('resolveInitialWorkspaceId', () => {
  test('initial 在列表中存在时返回它', () => {
    expect(resolveInitialWorkspaceId('b', [ws('a'), ws('b')])).toBe('b');
  });

  test('initial 为空、未定义或不在列表中时返回空串', () => {
    expect(resolveInitialWorkspaceId(undefined, [ws('a')])).toBe('');
    expect(resolveInitialWorkspaceId('', [ws('a')])).toBe('');
    expect(resolveInitialWorkspaceId('gone', [ws('a'), ws('b')])).toBe('');
    expect(resolveInitialWorkspaceId('a', [])).toBe('');
  });
});
