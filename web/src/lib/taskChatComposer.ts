/**
 * 任务页「与总控对话」Composer 的纯逻辑（无 DOM / 无 React 依赖，供 TaskPage 与测试共用）：
 * - 待发送附件按 MIME 分流上传（图片 → uploadAttachment，其他 → uploadTextAttachment）
 * - 组装发送 / 插话参数：无附件时不带 attachmentIds 字段（不传空数组）
 * - 发送 / 插话 / 排队发送失败时的兜底文案
 * - 发送禁用判定与输入框占位文案（与对话页 ChatPanel 的 Composer 保持同一语义）
 */

/** 待发送附件的上传分流：图片走 dataURL 图片上传，其余按文本附件上传。 */
export type TaskAttachmentUploadKind = 'image' | 'text';

export function attachmentUploadKind(file: { type: string }): TaskAttachmentUploadKind {
  return file.type.startsWith('image/') ? 'image' : 'text';
}

/** 发送 / 插话请求体：有附件才带 attachmentIds，无附件时保持只传 content。 */
export interface TaskMessagePayload {
  content: string;
  attachmentIds?: string[];
}

export function buildTaskMessagePayload(
  content: string,
  attachmentIds: ReadonlyArray<string | null | undefined>,
): TaskMessagePayload {
  const ids = attachmentIds.filter((id): id is string => typeof id === 'string' && id.length > 0);
  return ids.length > 0 ? { content, attachmentIds: ids } : { content };
}

/** 未配置可用模型时的统一提示（与对话页一致）。 */
export const TASK_NO_MODEL_MESSAGE = '尚未配置可用模型，请先前往「设置 → 模型」配置';

/**
 * 会话模型状态守卫：任务会话已加载但解析不出可用模型（session.model === null）。
 * 发消息 / 插话 / 排队自动发送 / 「处理未解决」等动作在下发前都要先查它，
 * 否则后端可能先改了任务状态再因无模型启动失败（例如验收卡片把任务重启成执行中后卡住，造成「半重开」）。
 */
export function taskModelMissing(session: { model: unknown } | null | undefined): boolean {
  return !!session && session.model === null;
}

export function sendFailureFallback(hasAttachments: boolean): string {
  return hasAttachments ? '附件上传或发送失败，请重试' : '发送失败';
}

export function steerFailureFallback(hasAttachments: boolean): string {
  return hasAttachments ? '插话附件上传或发送失败，请重试' : '插话失败，请重试';
}

export function queuedSendFailureFallback(hasAttachments: boolean): string {
  return hasAttachments ? '排队消息附件上传或发送失败，已保留在队列' : '排队消息发送失败，已保留在队列';
}

export interface TaskComposerAvailabilityInput {
  /** 任务会话是否已加载（session 仍为空时禁用发送） */
  hasSession: boolean;
  /** 会话未解析出可用模型（session.model === null） */
  modelMissing: boolean;
  /** 会话的独立 worktree 已被清理（session.worktree?.removedAt 非空） */
  worktreeRemoved: boolean;
  /** 已验收交付的任务：worktree 清理后仍允许继续反馈（后端会重建工作区并重开任务） */
  delivered: boolean;
}

export interface TaskComposerAvailability {
  sendDisabled: boolean;
  sendDisabledReason: string;
}

/**
 * 与 ChatPanel 的 sendDisabled / sendDisabledReason 同语义：
 * 加载中、未配置模型、worktree 已清理且非已交付任务时禁用发送；已交付任务即使 worktree 已清理也允许反馈。
 */
export function taskComposerAvailability(input: TaskComposerAvailabilityInput): TaskComposerAvailability {
  if (!input.hasSession) return { sendDisabled: true, sendDisabledReason: '正在加载会话…' };
  if (input.worktreeRemoved && !input.delivered) {
    return {
      sendDisabled: true,
      sendDisabledReason: '该会话的独立 worktree 已清理，目录不存在；请新建对话或看板任务继续',
    };
  }
  if (input.modelMissing) return { sendDisabled: true, sendDisabledReason: TASK_NO_MODEL_MESSAGE };
  return { sendDisabled: false, sendDisabledReason: '' };
}

/** 已交付任务的输入框占位提示：说明发送后任务会重新进入执行中。 */
export const TASK_DELIVERED_PLACEHOLDER = '对交付有反馈？直接说，发送后任务会重新进入执行中，总控按反馈继续修改…';
/** 进行中 / 待验收任务的输入框占位提示：保留任务页原有语义（Enter 发送说明由 Composer 底栏提示）。 */
export const TASK_FEEDBACK_PLACEHOLDER = '继续和总控沟通，或补充要求…';

export function taskComposerPlaceholder(delivered: boolean): string {
  return delivered ? TASK_DELIVERED_PLACEHOLDER : TASK_FEEDBACK_PLACEHOLDER;
}

/**
 * 对话区的「运行中」信号：任务工作流运行（wf.running）或任务会话自身有活跃 run（session.running）。
 * 用户在任务概览对话里直接发起的 run 通常只体现在 session.running 上（此时 wf.running 仍为 false），
 * 若只看 wf.running 会导致运行中无法排队 / 插话 / 停止生成。
 */
export function taskChatRunning(workflowRunning: boolean, sessionRunning: boolean): boolean {
  return workflowRunning || sessionRunning;
}
