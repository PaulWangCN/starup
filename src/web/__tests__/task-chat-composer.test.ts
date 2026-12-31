/**
 * 任务页「与总控对话」Composer 纯逻辑测试：覆盖附件上传分流、发送/插话参数组装（无附件不带 attachmentIds）、
 * 发送禁用判定与占位文案，以及运行中排队消息的状态判定（忙/阻塞/失败/动作文案、队首自动发送条件、
 * 运行切换时的失败记录清理）。被测模块在 web/src/lib，按运行时 require 加载，不写顶层 import。
 */
interface TaskChatComposerModule {
  attachmentUploadKind(file: { type: string }): 'image' | 'text';
  buildTaskMessagePayload(
    content: string,
    attachmentIds: ReadonlyArray<string | null | undefined>,
  ): { content: string; attachmentIds?: string[] };
  TASK_NO_MODEL_MESSAGE: string;
  taskModelMissing(session: { model: unknown } | null | undefined): boolean;
  sendFailureFallback(hasAttachments: boolean): string;
  steerFailureFallback(hasAttachments: boolean): string;
  queuedSendFailureFallback(hasAttachments: boolean): string;
  taskComposerAvailability(input: {
    hasSession: boolean;
    modelMissing: boolean;
    worktreeRemoved: boolean;
    delivered: boolean;
  }): { sendDisabled: boolean; sendDisabledReason: string };
  TASK_DELIVERED_PLACEHOLDER: string;
  TASK_FEEDBACK_PLACEHOLDER: string;
  taskComposerPlaceholder(delivered: boolean): string;
  taskChatRunning(workflowRunning: boolean, sessionRunning: boolean): boolean;
}

interface TaskChatQueueModule {
  taskQueuedMessageId(now: number, seq: number): string;
  queueItemSummary(text: string): string;
  appendQueuedMessage<T>(queue: ReadonlyArray<T>, item: T): T[];
  removeQueuedMessage<T extends { id: string }>(queue: ReadonlyArray<T>, id: string): T[];
  queueItemBusy(itemId: string, steeringId: string | null, autoSendingId: string | null): boolean;
  queueItemBlocked(steeringId: string | null, autoSendingId: string | null): boolean;
  queueItemFailed(itemId: string, autoFailed: ReadonlySet<string>, busy: boolean): boolean;
  queueItemActionLabel(state: { steering: boolean; autoSending: boolean; failed: boolean }): string;
  shouldAutoSendQueueHead(input: {
    running: boolean;
    sending: boolean;
    autoBusy: boolean;
    steering: boolean;
    headId: string | null;
    autoFailed: ReadonlySet<string>;
  }): boolean;
  steerResultRemovesQueued(res: { mode?: unknown } | null | undefined): boolean;
  nextAutoFailedOnRunningChange(prevRunning: boolean, running: boolean, autoFailed: Set<string>): Set<string>;
  canMoveQueuedMessage<T extends { id: string }>(queue: ReadonlyArray<T>, id: string, direction: -1 | 1): boolean;
  moveQueuedMessage<T extends { id: string }>(queue: ReadonlyArray<T>, id: string, direction: -1 | 1): T[];
  editQueuedMessageText<T extends { id: string; text: string }>(
    queue: ReadonlyArray<T>,
    id: string,
    text: string,
  ): T[];
}

interface QueuedItem {
  id: string;
  text: string;
  attachments: unknown[];
  createdAt: number;
}

const composer = require('../../../web/src/lib/taskChatComposer') as TaskChatComposerModule;
const queue = require('../../../web/src/lib/taskChatQueue') as TaskChatQueueModule;

describe('attachmentUploadKind：附件上传分流', () => {
  test('image/* 走图片上传，其余走文本附件上传', () => {
    expect(composer.attachmentUploadKind({ type: 'image/png' })).toBe('image');
    expect(composer.attachmentUploadKind({ type: 'image/jpeg' })).toBe('image');
    expect(composer.attachmentUploadKind({ type: 'image/webp' })).toBe('image');
    expect(composer.attachmentUploadKind({ type: 'text/plain' })).toBe('text');
    expect(composer.attachmentUploadKind({ type: 'application/octet-stream' })).toBe('text');
  });

  test('空 MIME 或缺少扩展名也按文本附件处理', () => {
    expect(composer.attachmentUploadKind({ type: '' })).toBe('text');
    expect(composer.attachmentUploadKind({ type: 'Image/PNG' })).toBe('text');
  });
});

describe('buildTaskMessagePayload：发送 / 插话参数组装', () => {
  test('无附件时只带 content，不出现 attachmentIds 字段（不是空数组）', () => {
    const payload = composer.buildTaskMessagePayload('你好', []);
    expect(payload).toEqual({ content: '你好' });
    expect('attachmentIds' in payload).toBe(false);
  });

  test('有附件时按原顺序带上 attachmentIds', () => {
    const payload = composer.buildTaskMessagePayload('看这两张图', ['att-1', 'att-2']);
    expect(payload).toEqual({ content: '看这两张图', attachmentIds: ['att-1', 'att-2'] });
  });

  test('过滤空字符串 / null / undefined，过滤后为空仍不带 attachmentIds', () => {
    expect(composer.buildTaskMessagePayload('x', ['', null, undefined])).toEqual({ content: 'x' });
    expect(composer.buildTaskMessagePayload('x', ['', 'att-1', undefined, 'att-2'])).toEqual({
      content: 'x',
      attachmentIds: ['att-1', 'att-2'],
    });
  });

  test('附件消息允许空正文（纯附件消息）', () => {
    expect(composer.buildTaskMessagePayload('', ['att-1'])).toEqual({ content: '', attachmentIds: ['att-1'] });
  });
});

describe('taskModelMissing：无可用模型守卫', () => {
  test('会话已加载但 model === null 时视为缺模型（发送 / 插话 / 处理未解决都要先拦）', () => {
    expect(composer.taskModelMissing({ model: null })).toBe(true);
  });

  test('会话未加载（null / undefined）不算缺模型', () => {
    expect(composer.taskModelMissing(null)).toBe(false);
    expect(composer.taskModelMissing(undefined)).toBe(false);
  });

  test('会话已解析出模型时不算缺模型', () => {
    expect(composer.taskModelMissing({ model: { configId: 'c1', model: 'm1' } })).toBe(false);
  });
});

describe('失败提示文案：有附件 / 无附件', () => {
  test('发送失败提示', () => {
    expect(composer.sendFailureFallback(false)).toBe('发送失败');
    expect(composer.sendFailureFallback(true)).toBe('附件上传或发送失败，请重试');
  });

  test('插话失败提示', () => {
    expect(composer.steerFailureFallback(false)).toBe('插话失败，请重试');
    expect(composer.steerFailureFallback(true)).toBe('插话附件上传或发送失败，请重试');
  });

  test('排队自动发送失败提示保留在队列', () => {
    expect(composer.queuedSendFailureFallback(false)).toBe('排队消息发送失败，已保留在队列');
    expect(composer.queuedSendFailureFallback(true)).toBe('排队消息附件上传或发送失败，已保留在队列');
  });
});

describe('taskComposerAvailability：发送禁用与提示', () => {
  test('会话未加载时禁用并提示正在加载', () => {
    const state = composer.taskComposerAvailability({
      hasSession: false,
      modelMissing: false,
      worktreeRemoved: false,
      delivered: false,
    });
    expect(state.sendDisabled).toBe(true);
    expect(state.sendDisabledReason).toBe('正在加载会话…');
  });

  test('未配置模型时禁用并引导前往模型设置', () => {
    const state = composer.taskComposerAvailability({
      hasSession: true,
      modelMissing: true,
      worktreeRemoved: false,
      delivered: false,
    });
    expect(state.sendDisabled).toBe(true);
    expect(state.sendDisabledReason).toBe(composer.TASK_NO_MODEL_MESSAGE);
    expect(state.sendDisabledReason).toContain('尚未配置可用模型');
  });

  test('worktree 已清理且未交付：禁用并说明目录不存在', () => {
    const state = composer.taskComposerAvailability({
      hasSession: true,
      modelMissing: false,
      worktreeRemoved: true,
      delivered: false,
    });
    expect(state.sendDisabled).toBe(true);
    expect(state.sendDisabledReason).toContain('worktree 已清理');
  });

  test('已交付任务即使 worktree 已清理也允许继续反馈', () => {
    const state = composer.taskComposerAvailability({
      hasSession: true,
      modelMissing: false,
      worktreeRemoved: true,
      delivered: true,
    });
    expect(state).toEqual({ sendDisabled: false, sendDisabledReason: '' });
  });

  test('可发送时不禁用，reason 为空串', () => {
    const state = composer.taskComposerAvailability({
      hasSession: true,
      modelMissing: false,
      worktreeRemoved: false,
      delivered: false,
    });
    expect(state).toEqual({ sendDisabled: false, sendDisabledReason: '' });
  });

  test('worktree 清理优先于模型缺失提示（与 ChatPanel 判定顺序一致）', () => {
    const state = composer.taskComposerAvailability({
      hasSession: true,
      modelMissing: true,
      worktreeRemoved: true,
      delivered: false,
    });
    expect(state.sendDisabled).toBe(true);
    expect(state.sendDisabledReason).toContain('worktree 已清理');
  });
});

describe('taskComposerPlaceholder：输入框占位提示', () => {
  test('已交付任务提示发送后会重新进入执行中', () => {
    const text = composer.taskComposerPlaceholder(true);
    expect(text).toBe(composer.TASK_DELIVERED_PLACEHOLDER);
    expect(text).toContain('重新进入执行中');
  });

  test('未交付任务保留任务页原有沟通提示', () => {
    const text = composer.taskComposerPlaceholder(false);
    expect(text).toBe(composer.TASK_FEEDBACK_PLACEHOLDER);
    expect(text).toContain('继续和总控沟通');
  });
});

describe('排队消息：队列操作与状态判定', () => {
  const item = (id: string): QueuedItem => ({ id, text: id, attachments: [], createdAt: 1 });

  test('任务排队 id 形如 queue-<时间>-<序号>', () => {
    expect(queue.taskQueuedMessageId(1700000000000, 1)).toBe('queue-1700000000000-1');
    expect(queue.taskQueuedMessageId(1700000000000, 2)).not.toBe(queue.taskQueuedMessageId(1700000000000, 1));
  });

  test('queueItemSummary 折叠换行与连续空白并去首尾空格', () => {
    expect(queue.queueItemSummary('  第一行\n\n第二行\t  第三列  ')).toBe('第一行 第二行 第三列');
    expect(queue.queueItemSummary('   \n\t ')).toBe('');
  });

  test('appendQueuedMessage 追加到队尾且不修改原数组', () => {
    const before = [item('a')];
    const after = queue.appendQueuedMessage(before, item('b'));
    expect(before.map((x) => x.id)).toEqual(['a']);
    expect(after.map((x) => x.id)).toEqual(['a', 'b']);
  });

  test('removeQueuedMessage 按 id 移除且不修改原数组', () => {
    const before = [item('a'), item('b'), item('c')];
    const after = queue.removeQueuedMessage(before, 'b');
    expect(before.map((x) => x.id)).toEqual(['a', 'b', 'c']);
    expect(after.map((x) => x.id)).toEqual(['a', 'c']);
    expect(queue.removeQueuedMessage(before, 'missing').map((x) => x.id)).toEqual(['a', 'b', 'c']);
  });

  test('queueItemBusy：插话中或自动发送中的项为忙', () => {
    expect(queue.queueItemBusy('a', 'a', null)).toBe(true);
    expect(queue.queueItemBusy('a', null, 'a')).toBe(true);
    expect(queue.queueItemBusy('a', 'b', 'c')).toBe(false);
    expect(queue.queueItemBusy('a', null, null)).toBe(false);
  });

  test('queueItemBlocked：存在任一在途插话/自动发送时其它项被阻塞', () => {
    expect(queue.queueItemBlocked(null, null)).toBe(false);
    expect(queue.queueItemBlocked('a', null)).toBe(true);
    expect(queue.queueItemBlocked(null, 'a')).toBe(true);
    expect(queue.queueItemBlocked('a', 'b')).toBe(true);
  });

  test('queueItemFailed：失败集合只对非忙项生效', () => {
    const failed = new Set(['a']);
    expect(queue.queueItemFailed('a', failed, false)).toBe(true);
    expect(queue.queueItemFailed('a', failed, true)).toBe(false);
    expect(queue.queueItemFailed('b', failed, false)).toBe(false);
  });

  test('queueItemActionLabel：插话中 > 发送中 > 失败重试 > 点击插话', () => {
    expect(queue.queueItemActionLabel({ steering: true, autoSending: false, failed: false })).toBe('插话中…');
    expect(queue.queueItemActionLabel({ steering: false, autoSending: true, failed: false })).toBe('发送中…');
    expect(queue.queueItemActionLabel({ steering: false, autoSending: false, failed: true })).toBe('重试插话');
    expect(queue.queueItemActionLabel({ steering: false, autoSending: false, failed: false })).toBe('点击插话');
    // 同时满足时按优先级取高
    expect(queue.queueItemActionLabel({ steering: true, autoSending: true, failed: true })).toBe('插话中…');
  });

  test('shouldAutoSendQueueHead：运行结束且空闲时自动发送队首', () => {
    const base = {
      running: false,
      sending: false,
      autoBusy: false,
      steering: false,
      headId: 'a',
      autoFailed: new Set<string>(),
    };
    expect(queue.shouldAutoSendQueueHead(base)).toBe(true);
  });

  test('shouldAutoSendQueueHead：运行中 / 正在发送 / 有在途自动发送或插话 / 无队首 均不发送', () => {
    const base = {
      running: false,
      sending: false,
      autoBusy: false,
      steering: false,
      headId: 'a',
      autoFailed: new Set<string>(),
    };
    expect(queue.shouldAutoSendQueueHead({ ...base, running: true })).toBe(false);
    expect(queue.shouldAutoSendQueueHead({ ...base, sending: true })).toBe(false);
    expect(queue.shouldAutoSendQueueHead({ ...base, autoBusy: true })).toBe(false);
    expect(queue.shouldAutoSendQueueHead({ ...base, steering: true })).toBe(false);
    expect(queue.shouldAutoSendQueueHead({ ...base, headId: null })).toBe(false);
  });

  test('shouldAutoSendQueueHead：队首已失败则本轮跳过，失败的是其它项不影响队首', () => {
    const base = {
      running: false,
      sending: false,
      autoBusy: false,
      steering: false,
      headId: 'a',
      autoFailed: new Set<string>(),
    };
    expect(queue.shouldAutoSendQueueHead({ ...base, autoFailed: new Set(['a']) })).toBe(false);
    expect(queue.shouldAutoSendQueueHead({ ...base, autoFailed: new Set(['b']) })).toBe(true);
  });

  test('steerResultRemovesQueued：steered / sent 两种成功 mode 都移出队列，无法识别时不丢队列项', () => {
    // 有活跃 run：注入当前运行
    expect(queue.steerResultRemovesQueued({ mode: 'steered' })).toBe(true);
    // 无活跃 run：后端退化为普通发送并启动新一轮，同样已提交成功
    expect(queue.steerResultRemovesQueued({ mode: 'sent' })).toBe(true);
    // 响应缺失或 mode 不可识别：保留排队项，由调用方提示重试
    expect(queue.steerResultRemovesQueued({})).toBe(false);
    expect(queue.steerResultRemovesQueued({ mode: 'unknown' })).toBe(false);
    expect(queue.steerResultRemovesQueued(null)).toBe(false);
    expect(queue.steerResultRemovesQueued(undefined)).toBe(false);
  });

  test('nextAutoFailedOnRunningChange：运行 → 停止时清空失败记录', () => {
    const failed = new Set(['a']);
    const cleared = queue.nextAutoFailedOnRunningChange(true, false, failed);
    expect(cleared.size).toBe(0);
    // 返回新集合，不修改入参
    expect(failed.has('a')).toBe(true);
  });

  test('nextAutoFailedOnRunningChange：运行开始或状态不变时保留失败记录', () => {
    const failed = new Set(['a']);
    expect(queue.nextAutoFailedOnRunningChange(false, true, failed)).toBe(failed);
    expect(queue.nextAutoFailedOnRunningChange(false, false, failed)).toBe(failed);
    expect(queue.nextAutoFailedOnRunningChange(true, true, failed)).toBe(failed);
  });

  test('canMoveQueuedMessage：队首不能上移、队尾不能下移，未知 id 一律不可移动', () => {
    const list = [item('a'), item('b'), item('c')];
    expect(queue.canMoveQueuedMessage(list, 'a', -1)).toBe(false);
    expect(queue.canMoveQueuedMessage(list, 'a', 1)).toBe(true);
    expect(queue.canMoveQueuedMessage(list, 'b', -1)).toBe(true);
    expect(queue.canMoveQueuedMessage(list, 'b', 1)).toBe(true);
    expect(queue.canMoveQueuedMessage(list, 'c', 1)).toBe(false);
    expect(queue.canMoveQueuedMessage(list, 'c', -1)).toBe(true);
    expect(queue.canMoveQueuedMessage(list, 'missing', 1)).toBe(false);
    expect(queue.canMoveQueuedMessage(list, 'missing', -1)).toBe(false);
    expect(queue.canMoveQueuedMessage([], 'a', 1)).toBe(false);
  });

  test('moveQueuedMessage：上移 / 下移只交换相邻两项，不修改原数组，保留字段与其它项顺序', () => {
    const base: QueuedItem[] = [
      { id: 'a', text: '甲', attachments: ['f1'], createdAt: 1 },
      { id: 'b', text: '乙', attachments: [], createdAt: 2 },
      { id: 'c', text: '丙', attachments: ['f2', 'f3'], createdAt: 3 },
    ];
    const down = queue.moveQueuedMessage(base, 'a', 1);
    expect(down.map((x) => x.id)).toEqual(['b', 'a', 'c']);
    expect(base.map((x) => x.id)).toEqual(['a', 'b', 'c']);
    // 移动不丢失附件与时间戳
    expect(down.find((x) => x.id === 'a')).toEqual({ id: 'a', text: '甲', attachments: ['f1'], createdAt: 1 });
    expect(down.find((x) => x.id === 'c')?.attachments).toEqual(['f2', 'f3']);

    const up = queue.moveQueuedMessage(base, 'c', -1);
    expect(up.map((x) => x.id)).toEqual(['a', 'c', 'b']);
    expect(base.map((x) => x.id)).toEqual(['a', 'b', 'c']);

    // 边界与未知 id：原样返回入参（引用相等，便于调用方判断是否发生变化）
    expect(queue.moveQueuedMessage(base, 'a', -1)).toBe(base);
    expect(queue.moveQueuedMessage(base, 'c', 1)).toBe(base);
    expect(queue.moveQueuedMessage(base, 'missing', 1)).toBe(base);
    expect(queue.moveQueuedMessage([], 'a', 1)).toEqual([]);
  });

  test('moveQueuedMessage：连续移动可把队尾提到队首（顺序完全由迁移结果决定）', () => {
    let list = [item('a'), item('b'), item('c')];
    list = queue.moveQueuedMessage(list, 'c', -1);
    list = queue.moveQueuedMessage(list, 'c', -1);
    expect(list.map((x) => x.id)).toEqual(['c', 'a', 'b']);
    list = queue.moveQueuedMessage(list, 'c', 1);
    expect(list.map((x) => x.id)).toEqual(['a', 'c', 'b']);
  });

  test('editQueuedMessageText：替换文本、保留附件 / id / createdAt 与顺序，不修改原数组', () => {
    const base = [
      { id: 'a', text: '旧内容', attachments: ['f1'] as unknown[], createdAt: 1 },
      { id: 'b', text: '别动我', attachments: [] as unknown[], createdAt: 2 },
    ];
    const next = queue.editQueuedMessageText(base, 'a', '  新内容\n第二行  ');
    expect(next).not.toBe(base);
    expect(next[0]).toEqual({ id: 'a', text: '新内容\n第二行', attachments: ['f1'], createdAt: 1 });
    expect(next[1]).toBe(base[1]);
    expect(base[0].text).toBe('旧内容');
  });

  test('editQueuedMessageText：空文本 / 纯空白 / 未知 id 原样返回入参（不产生空消息）', () => {
    const base = [{ id: 'a', text: '原文', attachments: [] as unknown[], createdAt: 1 }];
    expect(queue.editQueuedMessageText(base, 'a', '')).toBe(base);
    expect(queue.editQueuedMessageText(base, 'a', '   \n\t ')).toBe(base);
    expect(queue.editQueuedMessageText(base, 'missing', '新文本')).toBe(base);
    expect(base[0].text).toBe('原文');
  });
});

describe('taskChatRunning：对话区「运行中」信号', () => {
  test('工作流运行或会话 run 运行任一为真即视为运行中', () => {
    // 用户对话直接发起的 run：wf.running 为 false、session.running 为 true，仍必须视为运行中（可排队 / 插话 / 停止）
    expect(composer.taskChatRunning(false, true)).toBe(true);
    // 工作流阶段运行（派发子代理 / 验证等）
    expect(composer.taskChatRunning(true, false)).toBe(true);
    expect(composer.taskChatRunning(true, true)).toBe(true);
  });

  test('两者都为 false 时才视为空闲', () => {
    expect(composer.taskChatRunning(false, false)).toBe(false);
  });
});
