/**
 * 消息角色判定（前端统一入口）。
 *
 * 后端 `UiMessage.role` 已扩展为 'user' | 'assistant' | 'error' | 'system'：
 * - user：用户消息，永远按原文展示为「你」的气泡；
 * - system：系统通知 / 系统触发记录（开始任务、继续任务、重试任务、打回重做、批注通知、合并冲突通知等），
 *   以「系统通知」身份展示，不是用户气泡，也不是助手气泡；
 * - assistant：模型输出；error：执行错误。
 *
 * 这里统一按字符串收窄角色，既兼容共享类型暂时还没并入 'system' 的时间差，
 * 也避免各处再靠消息正文前缀嗅探（例如 `【自动通知`）猜角色。
 */
/** 前端可识别的消息角色；'unknown' 兜底未预期的历史/未来取值。 */
export type MessageRole = 'user' | 'assistant' | 'error' | 'system' | 'unknown';

/** 只要求有 role 字段：UiMessage 与测试里的轻量消息对象都能传入。 */
export interface MessageRoleCarrier {
  role?: string | null;
}

/** 把消息 role 收窄为前端已知角色；未知取值返回 'unknown'（按助手/代理兜底展示）。 */
export function messageRole(message: MessageRoleCarrier): MessageRole {
  const role = message.role;
  if (role === 'user' || role === 'assistant' || role === 'error' || role === 'system') return role;
  return 'unknown';
}

export function isUserMessage(message: MessageRoleCarrier): boolean {
  return messageRole(message) === 'user';
}

export function isSystemMessage(message: MessageRoleCarrier): boolean {
  return messageRole(message) === 'system';
}

export function isAssistantMessage(message: MessageRoleCarrier): boolean {
  return messageRole(message) === 'assistant';
}

export function isErrorMessage(message: MessageRoleCarrier): boolean {
  return messageRole(message) === 'error';
}

/** 角色展示文案（系统通知 / 你 / 助手），供消息渲染与搜索命中标签共用。 */
export function messageRoleLabel(role: string | null | undefined): string {
  switch (role) {
    case 'user':
      return '你';
    case 'assistant':
      return '助手';
    case 'error':
      return '错误';
    case 'system':
      return '系统通知';
    default:
      return role || '消息';
  }
}
