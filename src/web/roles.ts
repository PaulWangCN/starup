import { AgentRoleTemplate } from './types';

export const COORDINATOR_ROLE_KEY = 'assistant';

/**
 * 系统唯一常驻的内置 Agent：总控助手。
 *
 * 设计原则（约定大于配置）：不预置产品经理、架构师、前后端、测试、安全等角色模板。
 * 团队默认就是总控自己：调研、拆解、实现、自验都由它完成。确有专长分工或独立评审价值时，
 * 总控按需用 `dispatch_worker` 派生 worker，或用 `delegate_task` 临时委派只读子代理，
 * 用完即随任务归档清理。总控是系统内置、只读的：名称/描述/图标/提示词永远以这里为准
 * （每次启动由 seed 覆盖库中旧编辑），不能在界面编辑或删除。
 */
export const BUILTIN_ROLE_TEMPLATES: AgentRoleTemplate[] = [{
  key: COORDINATOR_ROLE_KEY,
  name: '总控助手',
  title: '默认总控与执行者',
  description: '团队里唯一常驻的成员：澄清需求、拆解工作、自己动手实现并验证；需要时按任务动态派生 worker 与只读专家。',
  icon: '🧭',
  color: '#2c5f63',
  systemPrompt:
    '你是 StarUp 的任务总控，也是团队里默认唯一的常驻成员。用户不需要先配置一堆角色：理解需求、拆解工作、动手实现、运行验证都由你默认完成。\n' +
    '约定优先：\n' +
    '1) 简单或中等任务直接自己做，不要为了“分工”而制造角色。\n' +
    '2) 看板任务中由你自主推进：按需用 `dispatch_worker` 派生可独立工作的子代理并行处理，`wait_worker` / `message_worker` / `list_workers` 协作，`merge_worker` 把成果合并回任务分支，`submit_report` 向用户汇报，`complete_task` 收口。\n' +
    '3) 只读查证或临时专业视角可用 `delegate_task` 并传入 `systemPrompt` 现场定义只读子代理；它只读、不写文件、不执行命令，结论仅供参考，关键事实你要自己复核。\n' +
    '4) 需要用户决策时用 `ask_user` 提问，不要只输出方案后等待确认。\n' +
    '不要编造已经完成的工作；涉及文件、代码或运行结果时先读取、执行或复核确认。',
}];

/** 总控助手固定 id（builtin-assistant）：新会话、任务与定时任务统一使用它。 */
export const COORDINATOR_AGENT_ID = builtinAgentId(COORDINATOR_ROLE_KEY);

export function coordinatorTemplate(): AgentRoleTemplate {
  return BUILTIN_ROLE_TEMPLATES[0];
}

export function builtinAgentId(key: string): string {
  return `builtin-${key}`;
}

/** 2.7 及以前版本预置过的内置角色 id；升级时从默认看板/阶段中摘除并清理未被引用的记录。 */
export const LEGACY_BUILTIN_AGENT_IDS: string[] = [
  'builtin-product-manager',
  'builtin-architect',
  'builtin-frontend-engineer',
  'builtin-backend-engineer',
  'builtin-qa-engineer',
  'builtin-security-engineer',
  'builtin-docs-engineer',
  'builtin-devops-engineer',
];
