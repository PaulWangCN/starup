/**
 * 前端消息角色判定（纯函数测试）：任务页 / 对话页 / 子代理详情按 role 区分
 * user（你）、system（系统通知）、assistant（助手/总控）、error（执行错误），
 * 不再靠正文前缀嗅探；system 不能被当成 user 或 assistant。
 * 被测模块在前端目录（web/src/lib/messageRole.ts），按运行时 require 加载，不写顶层 import。
 */
export {};

interface RoleModule {
  messageRole(message: { role?: string | null }): string;
  isUserMessage(message: { role?: string | null }): boolean;
  isSystemMessage(message: { role?: string | null }): boolean;
  isAssistantMessage(message: { role?: string | null }): boolean;
  isErrorMessage(message: { role?: string | null }): boolean;
  messageRoleLabel(role?: string | null): string;
}

const {
  messageRole,
  isUserMessage,
  isSystemMessage,
  isAssistantMessage,
  isErrorMessage,
  messageRoleLabel,
} = require('../../../web/src/lib/messageRole') as RoleModule;

describe('messageRole：消息角色统一判定', () => {
  test('已知角色原样返回，未知/缺失角色归为 unknown', () => {
    expect(messageRole({ role: 'user' })).toBe('user');
    expect(messageRole({ role: 'assistant' })).toBe('assistant');
    expect(messageRole({ role: 'error' })).toBe('error');
    expect(messageRole({ role: 'system' })).toBe('system');
    expect(messageRole({ role: 'tool' })).toBe('unknown');
    expect(messageRole({ role: null })).toBe('unknown');
    expect(messageRole({})).toBe('unknown');
  });

  test('system 消息既不是 user 也不是 assistant / error', () => {
    const systemMsg = { id: 's1', role: 'system', content: '【开始任务】请现在开始推进这个任务。', createdAt: 1000 };
    expect(isSystemMessage(systemMsg)).toBe(true);
    expect(isUserMessage(systemMsg)).toBe(false);
    expect(isAssistantMessage(systemMsg)).toBe(false);
    expect(isErrorMessage(systemMsg)).toBe(false);
  });

  test('user 消息即使正文带【自动通知】/【开始任务】前缀也仍是 user（按 role 判定，不按正文嗅探）', () => {
    const userMsg = { id: 'u1', role: 'user', content: '【自动通知】用户自己打的字', createdAt: 1000 };
    expect(isUserMessage(userMsg)).toBe(true);
    expect(isSystemMessage(userMsg)).toBe(false);
  });

  test('其它角色互斥', () => {
    expect(isUserMessage({ role: 'user' })).toBe(true);
    expect(isAssistantMessage({ role: 'assistant' })).toBe(true);
    expect(isErrorMessage({ role: 'error' })).toBe(true);
    expect(isSystemMessage({ role: 'assistant' })).toBe(false);
    expect(isUserMessage({ role: 'error' })).toBe(false);
    expect(isAssistantMessage({ role: 'system' })).toBe(false);
  });

  test('messageRoleLabel：系统通知 / 你 / 助手 / 错误与兜底', () => {
    expect(messageRoleLabel('system')).toBe('系统通知');
    expect(messageRoleLabel('user')).toBe('你');
    expect(messageRoleLabel('assistant')).toBe('助手');
    expect(messageRoleLabel('error')).toBe('错误');
    expect(messageRoleLabel(undefined)).toBe('消息');
    expect(messageRoleLabel('')).toBe('消息');
    expect(messageRoleLabel('custom-role')).toBe('custom-role');
  });
});
