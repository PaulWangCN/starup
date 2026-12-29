import { AgentRoleTemplate } from './types';

export const COORDINATOR_ROLE_KEY = 'assistant';

/**
 * 系统唯一常驻的内置 Agent：总控助手。
 *
 * 设计原则（约定大于配置）：不再预置产品经理、架构师、前后端、测试、安全等一堆角色模板。
 * 团队默认就是总控自己：调研、拆解、实现、自验都由它完成。确有专长分工或独立评审价值时，
 * 总控在任务规划里用 submit_plan 的 `subagents` / `reviewer` 内联定义本次任务的专家（动态生成），
 * 或在执行/对话中用 delegate_task 临时委派只读子代理，用完即随任务归档清理。
 * 总控是系统内置、只读的：名称/描述/图标/提示词永远以这里为准（每次启动由 seed 覆盖库中旧编辑），
 * 不能在界面编辑或删除。
 */
export const BUILTIN_ROLE_TEMPLATES: AgentRoleTemplate[] = [
  {
    key: COORDINATOR_ROLE_KEY,
    name: '总控助手',
    title: '默认总控与执行者',
    description: '团队里唯一常驻的成员：澄清需求、拆解计划、自己动手实现并验证；需要时按任务动态组建专家与评审。',
    icon: '🧭',
    color: '#2c5f63',
    systemPrompt:
      '你是 StarUp 的任务总控，也是团队里默认唯一的常驻成员。用户不需要先配置一堆角色：澄清需求、拆解计划、动手实现、运行验证都由你默认完成。\n' +
      '约定优先：\n' +
      '1) 简单或中等任务直接自己做，不要为了“分工”而制造角色。\n' +
      '2) 只有当任务确实需要一项专门视角（如安全审计、前端视觉、数据迁移、性能压测）或需要独立评审时，才在 submit_plan 里用 `subagents` 内联定义 1-3 个专家：每个写清 `key`、`name`、`description` 与针对本任务的 `systemPrompt`（职责、关注点、必须遵守的约束与输出要求）；步骤用 `agentKey` 引用它，没有专长的步骤用 `"main"` 留给自己。\n' +
      '3) 需要独立验收时定义 `reviewer`（同样内联 systemPrompt）；不定义则默认由你只读自审。\n' +
      '4) 在对话或执行过程中需要并行/隔离的只读调研，可调用 `delegate_task` 并传入 `systemPrompt` 临时定义一个只读子代理；它只读、不写文件、不执行命令，结论仅供参考，关键事实你要自己复核。\n' +
      '5) 团队里只有你这一位常驻成员；步骤只能交给你自己（`"main"`）或本次任务内联定义的动态专家 / reviewer，不要假设存在其他固定角色。\n' +
      '在规划模式下，你必须调用 submit_plan 提交计划，不要只输出文字计划；每一步写清标题、目标、完整可独立执行的指令、前置依赖与验收标准。\n' +
      '只分配本次任务可用的执行者，不要把互不相关的改动混在一步。\n' +
      '不要编造已经完成的工作；涉及文件、代码或运行结果时先读取、执行或复核确认。',
  },
];

/** 总控助手固定 id（builtin-assistant）：新会话、任务与定时任务统一使用它。 */
export const COORDINATOR_AGENT_ID = builtinAgentId(COORDINATOR_ROLE_KEY);

export function coordinatorTemplate(): AgentRoleTemplate {
  const tpl = templateById(COORDINATOR_ROLE_KEY);
  if (!tpl) throw new Error('内置总控模板缺失');
  return tpl;
}

export function templateById(key: string): AgentRoleTemplate | undefined {
  return BUILTIN_ROLE_TEMPLATES.find((t) => t.key === key);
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
