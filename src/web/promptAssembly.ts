/**
 * 系统提示词拼装（上下文结构治理）。
 *
 * 结构约定：静态系统提示必须放在最前，作为稳定前缀（利于 KV / prompt cache 命中）；
 * 动态块（工作区约定 AGENTS.md、个人习惯/自我迭代补充、长期记忆）按稳定顺序追加在后。
 * 原来每轮自动注入的代码图谱 repoMap 已移除——模型需要时按需调用 code_search /
 * code_references / code_context 即可，仓库地图改由工具结果按需返回。
 */

export interface DynamicPromptBlocks {
  /** 工作区约定文档块（agentDocs.injectForRoot().block），每个 run 内保持稳定。 */
  agentDocs?: string;
  /** 自我迭代产生的个人习惯与调优补充（evolution.buildProfilePromptBlock）。 */
  profile?: string;
  /** 长期记忆注入块（按本轮用户消息检索，可能逐轮变化，放在最后）。 */
  memory?: string;
  /** 预留：调用方可追加的其他动态块（按数组顺序拼在 memory 之后）。 */
  extra?: string[];
}

/** 去掉首尾空白与空块，保留顺序。 */
function clean(block: string | null | undefined): string {
  return typeof block === 'string' ? block.trim() : '';
}

/**
 * 拼装最终系统提示：`静态系统提示` + `AGENTS.md` + `个人习惯` + `长期记忆` + `extra`。
 * 空块被跳过；无动态块时返回原始静态提示（trim 后与原值相等，保留原文本不改写）。
 */
export function composeSystemPrompt(staticSystemPrompt: string, dynamic: DynamicPromptBlocks = {}): string {
  const base = typeof staticSystemPrompt === 'string' ? staticSystemPrompt : '';
  const parts: string[] = [];
  if (base.trim()) parts.push(base);
  const docs = clean(dynamic.agentDocs);
  if (docs) parts.push(docs);
  const profile = clean(dynamic.profile);
  if (profile) parts.push(profile);
  const memory = clean(dynamic.memory);
  if (memory) parts.push(memory);
  if (Array.isArray(dynamic.extra)) {
    for (const item of dynamic.extra) {
      const block = clean(item);
      if (block) parts.push(block);
    }
  }
  return parts.join('\n\n');
}

/** 测试/可观测性辅助：返回各块的角色顺序（空块不列出）。 */
export function systemPromptSectionOrder(staticSystemPrompt: string, dynamic: DynamicPromptBlocks = {}): string[] {
  const order: string[] = [];
  if (typeof staticSystemPrompt === 'string' && staticSystemPrompt.trim()) order.push('static');
  if (clean(dynamic.agentDocs)) order.push('agentDocs');
  if (clean(dynamic.profile)) order.push('profile');
  if (clean(dynamic.memory)) order.push('memory');
  if (Array.isArray(dynamic.extra) && dynamic.extra.some((item) => clean(item))) order.push('extra');
  return order;
}
