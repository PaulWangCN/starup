import { Store } from './store';
import { buildPhaseInfoFromBatch, failurePauseTitle, isFailurePause, loadTaskBatchContext } from './taskPhase';
import {
  HandledItem,
  InboxGroup,
  InboxItem,
  InboxView,
} from './types';

const GROUP_DEFS: Array<{ key: InboxGroup['key']; label: string; description: string }> = [
  { key: 'waiting', label: '等你回复', description: '总控或对话 AI 在等你的回复、确认或回答提问，或任务执行出错等你处理；处理后会从这里消失' },
  { key: 'approval', label: '待批准动作', description: 'AI 想执行受控操作，等你决定是否允许' },
  { key: 'report', label: '总控汇报', description: '总控认为有必要让你知道的进展/风险，以及任务通过验证进入待验收时系统自动发出的完成通知' },
];

/**
 * 全局收件箱：只接收两类内容——需要人批准的受控动作，以及总控认为有必要时主动提交的汇报。
 * 子代理的汇报只交给总控决策，并只在任务对话中展示；任务阶段变化、失败不再自动进入收件箱，
 * 唯一自动写入的汇报是 submit_verification 通过只读验证、complete_task 收口进入待验收时由系统插入的完成通知。
 */
export function buildInbox(store: Store): InboxView {
  const items: InboxItem[] = [];
  const tasks = store.listTaskSessionRows();
  const batch = loadTaskBatchContext(store);
  const titleOf = new Map<string, string>();
  // 已取消任务一律视为关闭；已完成任务只有在没有任何 attention（无待答提问 / 待审批 / 交付失败）时才算关闭：
  // 已完成任务仍有待处理事项时必须让用户看到（提问进 waiting、审批进 approval、交付失败进 waiting 派生待办），
  // 只有真正收尾的已完成任务才把遗留汇报一并视为已处理。
  const closedTaskIds = new Set<string>();
  const phaseByTask = new Map<string, ReturnType<typeof buildPhaseInfoFromBatch>>();
  for (const t of tasks) {
    titleOf.set(t.id, t.title);
    const info = buildPhaseInfoFromBatch(batch, t);
    phaseByTask.set(t.id, info);
    if (info.phase === 'cancelled' || (info.phase === 'done' && !info.attention)) closedTaskIds.add(t.id);
  }

  // 「等你回复」：总控结束本轮后等你回复（awaiting_user），以及尚未回答的 ask_user 提问。
  // 任务提问归属任务（带 taskId）；普通对话页会话（kind === 'chat'）的提问同样进入 waiting 分组，
  // 以 targetKind='chat' + sessionId 标识，前端据此跳到对话页。会话已删除/已归档/非对话的提问不展示。
  // 同一任务有 pending 提问时只展示提问条目，不再重复加 awaiting_user 条目。
  const pendingQuestions = store.listQuestions({ status: 'pending', limit: 200 });
  const tasksWithQuestions = new Set<string>();
  for (const q of pendingQuestions) {
    const detailParts = [q.detail || ''];
    if (q.options.length > 0) detailParts.push(`选项：${q.options.join(' / ')}`);
    const detail = detailParts.filter(Boolean).join('\n');
    if (q.taskId) {
      if (closedTaskIds.has(q.taskId) || !titleOf.has(q.taskId)) continue;
      tasksWithQuestions.add(q.taskId);
      items.push({
        id: `question:${q.id}`,
        group: 'waiting',
        taskId: q.taskId,
        taskTitle: titleOf.get(q.taskId) || q.taskTitle || '任务',
        summary: `总控在等你回答：${q.title}`,
        detail,
        createdAt: q.createdAt,
      });
      continue;
    }
    // taskId 为空：可能是历史脏数据——提问落库时该 run 仍持有「提升为任务前」的 chat 快照，
    // 把 task_id 写成了 null，而会话行现在已是任务（kind='task'）或步骤（kind='step'）。
    // 这类提问按会话行当前归属补算到对应任务，避免会话已进任务却永远不进收件箱。
    const row = store.getSessionRow(q.sessionId);
    const ownerTaskId =
      row?.kind === 'task' ? row.id : row?.kind === 'step' && row.parentTaskId ? row.parentTaskId : null;
    if (ownerTaskId) {
      if (closedTaskIds.has(ownerTaskId) || !titleOf.has(ownerTaskId)) continue;
      tasksWithQuestions.add(ownerTaskId);
      const ownerRow = ownerTaskId === row?.id ? row : store.getSessionRow(ownerTaskId);
      items.push({
        id: `question:${q.id}`,
        group: 'waiting',
        taskId: ownerTaskId,
        taskTitle: titleOf.get(ownerTaskId) || ownerRow?.title || q.taskTitle || '任务',
        summary: `总控在等你回答：${q.title}`,
        detail,
        createdAt: q.createdAt,
      });
      continue;
    }
    // 其余 taskId 为空的提问属于普通对话页会话：仅在会话存在、是 chat 且未归档时展示。
    if (!row || row.kind !== 'chat' || row.archivedAt != null) continue;
    items.push({
      id: `question:${q.id}`,
      group: 'waiting',
      taskId: q.sessionId,
      taskTitle: row.title.trim() || '对话',
      summary: `AI 在等你回答：${q.title}`,
      detail,
      createdAt: q.createdAt,
      targetKind: 'chat',
      sessionId: q.sessionId,
    });
  }
  for (const t of tasks) {
    if (closedTaskIds.has(t.id) || tasksWithQuestions.has(t.id)) continue;
    const plan = batch.plans.get(t.id);
    if (!plan || plan.pauseKind !== 'awaiting_user') continue;
    items.push({
      id: `waiting:${t.id}`,
      group: 'waiting',
      taskId: t.id,
      taskTitle: t.title,
      summary: '总控在等你回复',
      detail: plan.pauseReason || '总控已结束本轮输出，正在等你回复；在任务对话中回复后会继续推进。',
      createdAt: plan.updatedAt,
    });
  }
  // 失败暂停（runtime_error / plan_failed / step_failed 等 FAILURE_PAUSE_KINDS）的未关闭任务派生 waiting 待办：
  // 总控回合因模型/网络错误结束时任务停在「等你处理」（developing），用户需到任务页重试或取消；
  // 已有 pending 提问时只展示提问条目不重复；已完成/已取消等非 developing 阶段不派生；重试后 pauseKind 清空即消失。
  for (const t of tasks) {
    if (closedTaskIds.has(t.id) || tasksWithQuestions.has(t.id)) continue;
    const plan = batch.plans.get(t.id);
    if (!plan || !isFailurePause(plan.pauseKind)) continue;
    const info = phaseByTask.get(t.id);
    if (!info || info.phase !== 'developing') continue;
    items.push({
      id: `failpause:${t.id}`,
      group: 'waiting',
      taskId: t.id,
      taskTitle: t.title || '任务',
      summary: `任务执行出错，等你处理：${failurePauseTitle(plan.pauseKind)}`,
      detail: plan.pauseReason || plan.error || '任务执行出错并已暂停；到任务页查看详情后重试或取消。',
      createdAt: plan.updatedAt,
    });
  }
  // 交付失败（已完成任务 attention kind=delivery、waitingOnYou）进入「等你回复」派生待办：
  // 已完成任务虽在 closedTaskIds 里，但该派生待办单独判断、不被 closed 跳过；
  // 冲突自动处理中/交付进行中不会产生该 attention；交付成功后 attention 消失，该派生条目自动消失。
  for (const t of tasks) {
    const info = phaseByTask.get(t.id);
    if (!info || info.phase !== 'done' || !info.waitingOnYou || info.attention?.kind !== 'delivery') continue;
    const delivery = batch.deliveries.get(t.id) ?? null;
    const files = delivery?.conflictFiles ?? [];
    const detailParts = [delivery?.error || '', info.attention.detail || ''];
    if (files.length) detailParts.push(`冲突文件：${files.join('、')}`);
    const detail = detailParts.filter(Boolean).join('\n');
    items.push({
      id: `delivery:${t.id}`,
      group: 'waiting',
      taskId: t.id,
      taskTitle: t.title || '任务',
      summary: `交付失败，需要你处理：${info.attention.title}`,
      detail: detail || '交付动作失败，请查看任务交付记录并重试。',
      createdAt: delivery?.updatedAt ?? t.updatedAt,
    });
  }

  for (const approval of store.listApprovals({ status: 'pending', limit: 200 })) {
    const taskTitle = approval.taskTitle || approval.sessionTitle || '对话';
    items.push({
      id: `approval:${approval.id}`,
      group: 'approval',
      taskId: approval.taskId || approval.sessionId,
      taskTitle,
      summary: `${approval.agentName || 'AI'} 请求：${approval.title}`,
      detail: [approval.detail, approval.effect].filter(Boolean).join('\n'),
      rationale: approval.rationale ?? null,
      createdAt: approval.createdAt,
      approvalId: approval.id,
      actionKey: approval.actionKey,
    });
  }

  let reportCount = 0;
  for (const report of store.listReports()) {
    if (reportCount >= 100) break;
    // 已读汇报（例如任务验收通过后批量标记）与终态任务的遗留汇报都不再占用收件箱。
    if (report.readAt != null || closedTaskIds.has(report.taskId)) continue;
    reportCount += 1;
    const taskTitle = titleOf.get(report.taskId) || '任务';
    items.push({
      id: report.id,
      group: 'report',
      taskId: report.taskId,
      taskTitle,
      summary: report.title,
      detail: report.summary || report.body || '',
      rationale: report.body ?? null,
      createdAt: report.createdAt,
      reportId: report.id,
    });
  }

  items.sort((a, b) => b.createdAt - a.createdAt);
  const groups: InboxGroup[] = GROUP_DEFS.map((def) => {
    const list = items.filter((i) => i.group === def.key);
    return { ...def, count: list.length, items: list };
  });
  const total = groups.reduce((n, g) => n + g.count, 0);

  // 处理过的历史：最近 20 条关键人工决定。
  const recent = store.listRecentTaskEvents(
    ['accepted', 'approval_decided', 'rework_requested', 'instruction_added', 'paused'],
    20
  );
  const handled: HandledItem[] = recent.map((e) => {
    let action = e.title;
    if (e.type === 'accepted') action = '验收通过';
    else if (e.type === 'rework_requested') action = '打回重做';
    else if (e.type === 'instruction_added') action = '追加指令';
    else if (e.type === 'approval_decided') action = e.payload?.decision === 'deny' ? '拒绝动作' : '批准动作';
    else if (e.type === 'paused') action = '暂停';
    return {
      id: e.id,
      taskId: e.taskId,
      taskTitle: e.taskTitle || '任务',
      action,
      detail: e.title === action ? e.detail || '' : e.title,
      at: e.endedAt ?? e.startedAt,
    };
  });

  return { total, items, groups, handled };
}
