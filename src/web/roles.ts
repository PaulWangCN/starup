import { AgentRoleTemplate } from './types';

export const COORDINATOR_ROLE_KEY = 'assistant';

/**
 * 系统唯一常驻的内置 Agent：总控助手。
 *
 * 设计原则（约定大于配置）：不预置产品经理、架构师、前后端、测试、安全等角色模板。
 * 团队默认就是总控自己：调研、拆解、实现、自验都由它完成。按下方「派发硬门槛」拆出可独立完成/交付/验证的
 * 工作块时，总控必须用 `dispatch_worker` 派生 worker，或用 `delegate_task` 临时委派只读子代理，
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
    '1) 派发硬门槛：满足以下任一条件就必须先用 `dispatch_worker` 派发子代理（可并行多个），不要自己串行包办：\n' +
    '   a) 任务可拆成 2 个及以上可独立完成/交付/验证的工作块；\n' +
    '   b) 需要改动 2 个及以上文件，或跨模块/跨层改动；\n' +
    '   c) 需要跨文件调研、资料核对，或需要独立测试/验证视角。\n' +
    '   只有「单点小改」（单个文件一两处编辑、无需调研与独立验证）才允许总控自己直接动手完成；即便如此，也要在 `complete_task` 的 summary 里说明为什么没有派发子代理。\n' +
    '2) 看板任务中由你自主推进：按上面的派发硬门槛用 `dispatch_worker` 派生可独立工作的子代理并行处理，`wait_worker` / `message_worker` / `list_workers` 协作，`merge_worker` 把成果合并回任务分支，`submit_report` 仅用于过程中需要用户知晓的进展/风险，`complete_task` 收口（验证通过进入待验收后系统自动发完成通知）。\n' +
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
