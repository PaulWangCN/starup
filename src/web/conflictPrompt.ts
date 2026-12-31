/**
 * 合并冲突自动处理通知的消息构造（纯函数，便于单测）。
 *
 * 从 runner.runConflictResolveTurn 抽出：把冲突信息与「基线相对任务分支新增的提交」
 * （冲突上下文）组装成投递给总控的任务对话消息，并返回规整后的摘要供事件 payload 复用。
 */
import type { MergeConflictInfo } from './delivery';

/** 冲突上下文里最多列出的基线新增提交条数（与 delivery.ts 的 MAX_BASE_COMMIT_LIST 保持一致）。 */
export const MAX_CONFLICT_BASE_COMMITS = 8;

export interface ConflictResolveMessage {
  /** 投递到任务对话的完整通知文本。 */
  text: string;
  /** 规整后的冲突文件列表。 */
  files: string[];
  /** 规整后的基线新增提交摘要（最多 8 条；旧调用方不传时为空数组）。 */
  baseCommits: Array<{ sha: string; author: string; subject: string }>;
  /** 基线新增提交总数（缺省回退为列出的条数）。 */
  baseCommitCount: number;
}

export function buildConflictResolveMessage(info: MergeConflictInfo): ConflictResolveMessage {
  const files = (Array.isArray(info?.conflictFiles) ? info.conflictFiles : []).map((f) => String(f));
  const listText = files.length ? files.join('、') : '（未提供）';
  // 基线相对任务分支新增的提交（旧调用方不传时为空，不为消息追加该节）
  const baseCommits = (Array.isArray(info?.baseCommits) ? info.baseCommits : [])
    .map((c) => ({
      sha: String(c?.sha ?? '').trim(),
      author: String(c?.author ?? '').replace(/\s+/g, ' ').trim(),
      subject: String(c?.subject ?? '').replace(/\s+/g, ' ').trim(),
    }))
    .filter((c) => c.sha)
    .slice(0, MAX_CONFLICT_BASE_COMMITS);
  const baseCommitCount =
    typeof info?.baseCommitCount === 'number' && Number.isFinite(info.baseCommitCount) && info.baseCommitCount >= 0
      ? Math.floor(info.baseCommitCount)
      : baseCommits.length;
  const baseSection: string[] = baseCommits.length
    ? ['', '## 基线新增的提交（供判断冲突上下文）', ...baseCommits.map((c) => `- ${c.sha} ${c.author}: ${c.subject}`)]
    : [];
  const text = [
    '合并冲突自动处理通知（系统自动发起，非用户发言）',
    '交付时把任务分支合并到基线分支发生冲突，需要你在当前任务工作目录中把基线合入任务分支并解决冲突后提交。本轮结束后系统会自动重试交付。',
    '',
    '## 冲突信息',
    `- 冲突文件：${listText}`,
    `- baseBranch（目标基线分支）：${info.baseBranch}`,
    `- baseTip（本次尝试合并的基线提交）：${info.baseTip}`,
    `- taskBranch（任务分支）：${info.taskBranch}`,
    `- 工作目录：${info.workDir}`,
    `- taskTip（冲突时任务分支提交）：${info.taskTip}`,
    `- 主仓根目录：${info.repoRoot}`,
    ...baseSection,
    '',
    '## 处理规则',
    `- 先把基线提交合入任务分支：在任务工作目录（${info.workDir}）执行 git merge ${info.baseTip}（若 git 提示需要提交身份，用 -c user.name/-c user.email 兜底）；合并会再次报冲突，然后逐个解决。只有在任务分支上包含基线新增提交，重试合并到基线时才不会再次冲突。`,
    '- 智能合并原则：逐个阅读冲突文件双方（任务分支与基线分支）的改动与上下文；没有实质矛盾时保留双方的有效改动（必要时合并逻辑），并运行相关验证（类型检查、相关测试）确认合并结果可用。',
    '- 功能矛盾：若双方改动在功能上相互矛盾、无法同时成立，必须调用 ask_user 让用户选择后再继续；不要在普通回复里提问后就结束本轮，也不要在没有用户选择时自行取舍。',
    `- 只能提交到当前任务分支（${info.taskBranch}）：解决冲突并验证后，把合并结果提交到当前任务分支（完成 git merge 产生的提交）；不要切换/修改基线分支（${info.baseBranch}），不要 push 到远端。`,
    '- 本轮结束后系统会自动重试交付；不要自行 push、不要改动基线分支、不要手动触发合并。',
  ].join('\n');
  return { text, files, baseCommits, baseCommitCount };
}
