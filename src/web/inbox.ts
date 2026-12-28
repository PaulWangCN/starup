import { Store } from './store';
import { buildPhaseInfoFromBatch, loadTaskBatchContext } from './taskPhase';
import {
  HandledItem,
  InboxGroup,
  InboxItem,
  InboxView,
} from './types';

const GROUP_DEFS: Array<{ key: InboxGroup['key']; label: string; description: string }> = [
  { key: 'approval', label: '待批准动作', description: 'AI 想执行受控操作，等你决定是否允许' },
  { key: 'plan', label: '待确认计划', description: '计划已生成或流程到达确认点，等你确认后继续' },
  { key: 'failure', label: '失败待处理', description: '执行或验证中断，等你重试、打回或取消' },
  { key: 'acceptance', label: '待验收', description: '开发与验证已完成，等你验收交付' },
];

/**
 * 全局收件箱（推导视图，不另存状态）：只列出"现在需要人做决定"的事项，按用户能理解的动作分组。
 * 正在运行、已交付、已取消的任务不会出现在这里；处理过的历史见 handled。
 */
export function buildInbox(store: Store): InboxView {
  const items: InboxItem[] = [];
  const tasks = store.listTaskSessionRows();
  const batch = loadTaskBatchContext(store);
  const titleOf = new Map<string, string>();
  for (const t of tasks) titleOf.set(t.id, t.title);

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

  for (const row of tasks) {
    if (row.archivedAt) continue;
    const info = buildPhaseInfoFromBatch(batch, row);
    const attention = info.attention;
    if (!attention) continue;
    const plan = batch.plans.get(row.id) ?? null;
    const at = row.statusChangedAt ?? row.updatedAt ?? row.createdAt;
    if (attention.kind === 'approval') continue; // 由 approvals 表逐条列出
    if (attention.kind === 'plan') {
      const steps = batch.steps.get(row.id) ?? [];
      items.push({
        id: `plan:${row.id}`,
        group: 'plan',
        taskId: row.id,
        taskTitle: row.title,
        summary: `计划已生成（${steps.length} 步），确认后开始执行`,
        detail: attention.detail,
        createdAt: plan?.updatedAt ?? at,
      });
    } else if (attention.kind === 'gate') {
      items.push({
        id: `gate:${row.id}`,
        group: 'gate',
        taskId: row.id,
        taskTitle: row.title,
        summary: attention.title,
        detail: attention.detail,
        createdAt: at,
      });
    } else if (attention.kind === 'failure') {
      items.push({
        id: `failure:${row.id}`,
        group: 'failure',
        taskId: row.id,
        taskTitle: row.title,
        summary: attention.title,
        detail: attention.detail,
        createdAt: plan?.updatedAt ?? at,
      });
    } else if (attention.kind === 'acceptance') {
      items.push({
        id: `acceptance:${row.id}`,
        group: 'acceptance',
        taskId: row.id,
        taskTitle: row.title,
        summary: `开发已完成，等你验收`,
        detail: attention.detail,
        createdAt: plan?.updatedAt ?? at,
      });
    }
  }

  items.sort((a, b) => b.createdAt - a.createdAt);
  const groups: InboxGroup[] = GROUP_DEFS.map((def) => {
    const list = items.filter((i) => i.group === def.key || (def.key === 'plan' && i.group === 'gate'));
    return { ...def, count: list.length, items: list };
  });
  const total = groups.reduce((n, g) => n + g.count, 0);

  // 处理过的历史：最近 20 条关键人工决定。
  const recent = store.listRecentTaskEvents(
    ['accepted', 'approval_decided', 'plan_approved', 'plan_edited', 'rework_requested', 'instruction_added', 'paused'],
    20
  );
  const handled: HandledItem[] = recent.map((e) => {
    let action = e.title;
    if (e.type === 'accepted') action = '验收通过';
    else if (e.type === 'plan_approved') action = '批准计划';
    else if (e.type === 'plan_edited') action = '编辑计划';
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

  return { total, groups, handled };
}
