/**
 * 桌面顺手包 · 收件箱桌面通知纯逻辑测试：
 * 规范化（截断/去重）、背景门控与静音、见证集合收敛（项消失后可再通知）、
 * 点击聚焦窗口并打开收件箱、Notification 不支持/抛错时安全降级。
 */
import {
  DEFAULT_INBOX_NOTIFICATION_TITLE,
  INBOX_NOTIFICATION_BODY_MAX,
  INBOX_NOTIFICATION_TITLE_MAX,
  createInboxNotifier,
  decideInboxNotifications,
  normalizeInboxItems,
  truncateNotificationText,
  type InboxNotificationItem,
  type InboxNotificationOptions,
} from '../inbox-notify';

describe('desktop inbox notify · normalizeInboxItems', () => {
  test('跳过无效条目并规范化 id/title/body', () => {
    const items = normalizeInboxItems([
      null,
      'string',
      42,
      {},
      { id: '' },
      { id: '   ' },
      { id: '  a1  ', title: '  标题\n换行\t和   空白  ', body: '  正文\n第二行  ' },
      { id: 7, title: '数字 id', body: 'ok' },
    ]);
    expect(items).toEqual([
      { key: 'a1', id: 'a1', title: '标题 换行 和 空白', body: '正文 第二行' },
      { key: '7', id: '7', title: '数字 id', body: 'ok' },
    ]);
  });

  test('非数组输入返回空列表', () => {
    expect(normalizeInboxItems(null)).toEqual([]);
    expect(normalizeInboxItems(undefined)).toEqual([]);
    expect(normalizeInboxItems({ id: 'a' })).toEqual([]);
    expect(normalizeInboxItems('abc')).toEqual([]);
  });

  test('按稳定 key 去重并保留首次出现，显式 key 优先于 id', () => {
    const items = normalizeInboxItems([
      { id: 'a', title: '第一条', body: 'first' },
      { id: 'a', title: '重复', body: 'dup' },
      { id: 'b', key: '  shared  ', title: 'B', body: 'body-b' },
      { id: 'c', key: 'shared', title: 'C', body: 'body-c' },
    ]);
    expect(items.map((i) => i.key)).toEqual(['a', 'shared']);
    expect(items[0].title).toBe('第一条');
    expect(items[1]).toEqual({ key: 'shared', id: 'b', title: 'B', body: 'body-b' });
  });

  test('title 缺失时使用默认标题，body 可缺省为空串', () => {
    const items = normalizeInboxItems([{ id: 'x' }]);
    expect(items).toEqual([
      { key: 'x', id: 'x', title: DEFAULT_INBOX_NOTIFICATION_TITLE, body: '' },
    ]);
  });

  test('超长 title/body 截断并追加省略号，长度不超过上限', () => {
    const longTitle = '标'.repeat(INBOX_NOTIFICATION_TITLE_MAX + 50);
    const longBody = '文'.repeat(INBOX_NOTIFICATION_BODY_MAX + 50);
    const [item] = normalizeInboxItems([{ id: 'long', title: longTitle, body: longBody }]);
    expect(Array.from(item.title)).toHaveLength(INBOX_NOTIFICATION_TITLE_MAX);
    expect(item.title.endsWith('…')).toBe(true);
    expect(Array.from(item.body)).toHaveLength(INBOX_NOTIFICATION_BODY_MAX);
    expect(item.body.endsWith('…')).toBe(true);
  });

  test('支持自定义上限与回退标题；恰好等于上限不截断', () => {
    expect(truncateNotificationText('abcde', 5)).toBe('abcde');
    expect(truncateNotificationText('abcdef', 5)).toBe('abcd…');
    expect(truncateNotificationText('abcdef', 1)).toBe('…');
    expect(truncateNotificationText('abcdef', 0)).toBe('');
    // 代理对（emoji）不被截半
    expect(truncateNotificationText('😀😀😀', 2)).toBe('😀…');

    const items = normalizeInboxItems(
      [
        { id: 'a', title: '一二三四五', body: '1' },
        { id: 'b' },
      ],
      { titleMax: 4, bodyMax: 2, fallbackTitle: '  自定义   回退  ' },
    );
    expect(items[0].title).toBe('一二三…');
    expect(items[0].body).toBe('1');
    // 回退标题同样折叠空白并受 titleMax 约束
    expect(items[1].title).toBe('自定义…');

    const longFallback = normalizeInboxItems([{ id: 'd' }], { titleMax: 10, fallbackTitle: '  自定义   回退  ' });
    expect(longFallback[0].title).toBe('自定义 回退');

    const emptyFallback = normalizeInboxItems([{ id: 'c' }], { fallbackTitle: '   ' });
    expect(emptyFallback[0].title).toBe(DEFAULT_INBOX_NOTIFICATION_TITLE);
  });

  test('保留跳转目标字段 taskId/sessionId/targetKind；缺省不附带，非法 targetKind 丢弃', () => {
    const items = normalizeInboxItems([
      { id: 't1', title: '任务', taskId: '  task-1  ', targetKind: 'task' },
      { id: 'c1', title: '对话', taskId: '', sessionId: '  sess-2  ', targetKind: 'chat' },
      { id: 'bad', title: '非法目标', taskId: 'task-3', targetKind: 'other' },
      { id: 'none', title: '无目标字段' },
    ]);
    expect(items[0]).toEqual({
      key: 't1',
      id: 't1',
      title: '任务',
      body: '',
      taskId: 'task-1',
      targetKind: 'task',
    });
    expect(items[1]).toEqual({
      key: 'c1',
      id: 'c1',
      title: '对话',
      body: '',
      sessionId: 'sess-2',
      targetKind: 'chat',
    });
    // targetKind 非已知枚举被丢弃，taskId 仍保留
    expect(items[2]).toEqual({ key: 'bad', id: 'bad', title: '非法目标', body: '', taskId: 'task-3' });
    expect('taskId' in items[3]).toBe(false);
    expect('sessionId' in items[3]).toBe(false);
    expect('targetKind' in items[3]).toBe(false);
  });
});

describe('desktop inbox notify · decideInboxNotifications', () => {
  const items = [
    { id: 'a', title: '事项 A', body: 'alpha' },
    { id: 'b', title: '事项 B', body: 'beta' },
  ];

  test('窗口在前台（未隐藏/未聚焦）时不出通知，但见证集合仍随快照收敛', () => {
    const decision = decideInboxNotifications({
      items,
      seenKeys: [],
      muted: false,
      windowBackgrounded: false,
    });
    expect(decision.notifications).toEqual([]);
    expect(decision.nextSeenKeys).toEqual(['a', 'b']);
    expect(decision.items.map((i) => i.key)).toEqual(['a', 'b']);
  });

  test('窗口在后台时只为不在见证集合中的新 key 出通知', () => {
    const decision = decideInboxNotifications({
      items,
      seenKeys: ['a'],
      muted: false,
      windowBackgrounded: true,
    });
    expect(decision.notifications.map((i) => i.key)).toEqual(['b']);
    expect(decision.notifications[0]).toMatchObject({ id: 'b', title: '事项 B', body: 'beta' });
    expect(decision.nextSeenKeys).toEqual(['a', 'b']);
  });

  test('静音时不出通知，但见证集合仍收敛（取消静音后不会补弹旧项）', () => {
    const mutedDecision = decideInboxNotifications({
      items,
      seenKeys: ['a'],
      muted: true,
      windowBackgrounded: true,
    });
    expect(mutedDecision.notifications).toEqual([]);
    expect(mutedDecision.nextSeenKeys).toEqual(['a', 'b']);

    const unmuted = decideInboxNotifications({
      items,
      seenKeys: mutedDecision.nextSeenKeys,
      muted: false,
      windowBackgrounded: true,
    });
    expect(unmuted.notifications).toEqual([]);
  });

  test('项消失后从见证集合移除，再次出现时可重新通知', () => {
    const first = decideInboxNotifications({
      items,
      seenKeys: [],
      muted: false,
      windowBackgrounded: true,
    });
    expect(first.notifications.map((i) => i.key)).toEqual(['a', 'b']);

    // 事项 B 消失（被处理/删除）
    const afterRemoval = decideInboxNotifications({
      items: [items[0]],
      seenKeys: first.nextSeenKeys,
      muted: false,
      windowBackgrounded: true,
    });
    expect(afterRemoval.notifications).toEqual([]);
    expect(afterRemoval.nextSeenKeys).toEqual(['a']);

    // 同 key 再次出现（如重新打开/重复触发）→ 可再通知
    const reappeared = decideInboxNotifications({
      items,
      seenKeys: afterRemoval.nextSeenKeys,
      muted: false,
      windowBackgrounded: true,
    });
    expect(reappeared.notifications.map((i) => i.key)).toEqual(['b']);
  });

  test('快照内重复 key 只产生一条通知；缺省字段按非静音/前台处理', () => {
    const duplicated = decideInboxNotifications({
      items: [items[0], items[0]],
      seenKeys: [],
      windowBackgrounded: true,
    });
    expect(duplicated.notifications).toHaveLength(1);
    expect(duplicated.nextSeenKeys).toEqual(['a']);

    const defaults = decideInboxNotifications({ items });
    expect(defaults.notifications).toEqual([]);
    expect(defaults.nextSeenKeys).toEqual(['a', 'b']);

    const empty = decideInboxNotifications(null);
    expect(empty).toEqual({ items: [], notifications: [], nextSeenKeys: [] });
  });
});

describe('desktop inbox notify · createInboxNotifier', () => {
  function makeHarness(overrides: Partial<Parameters<typeof createInboxNotifier>[0] & {}> = {}) {
    const calls: Array<{ item: InboxNotificationItem; options: InboxNotificationOptions }> = [];
    const events: string[] = [];
    const deps = {
      notify: (item: InboxNotificationItem, options: InboxNotificationOptions) => {
        calls.push({ item, options });
        return true;
      },
      showWindow: () => {
        events.push('showWindow');
      },
      openInbox: () => {
        events.push('openInbox');
      },
      ...overrides,
    };
    return { deps, calls, events };
  }

  const items = [
    { id: 'a', title: '事项 A', body: 'alpha' },
    { id: 'b', title: '事项 B', body: 'beta' },
  ];

  test('仅后台快照触发通知，点击通知依次显示聚焦窗口并打开收件箱', () => {
    const { deps, calls, events } = makeHarness();
    const notifier = createInboxNotifier(deps);

    const delivered = notifier.handleSnapshot({ items, windowBackgrounded: true });
    expect(delivered.map((i) => i.key)).toEqual(['a', 'b']);
    expect(calls.map((c) => c.item.key)).toEqual(['a', 'b']);
    expect(calls[0].options.silent).toBe(false);
    expect(events).toEqual([]);

    calls[0].options.onClick();
    expect(events).toEqual(['showWindow', 'openInbox']);

    // 重复点击幂等：不再重复聚焦/发送命令
    calls[0].options.onClick();
    expect(events).toEqual(['showWindow', 'openInbox']);
  });

  test('偏好静音时把 silent 传给通知函数，且仍会通知（静音=不出声而非不弹）', () => {
    const { deps, calls } = makeHarness();
    const notifier = createInboxNotifier(deps);
    notifier.handleSnapshot({ items: [items[0]], windowBackgrounded: true, silent: true, muted: false });
    expect(calls).toHaveLength(1);
    expect(calls[0].options.silent).toBe(true);
  });

  test('muted 时不弹通知；重复快照不重复弹；项消失后再出现可再次通知', () => {
    const { deps, calls } = makeHarness();
    const notifier = createInboxNotifier(deps);

    expect(notifier.handleSnapshot({ items, windowBackgrounded: false })).toEqual([]);
    expect(calls).toEqual([]);
    // 前台已见证，切到后台不补弹
    expect(notifier.handleSnapshot({ items, windowBackgrounded: true })).toEqual([]);
    expect(calls).toEqual([]);
    expect(notifier.getSeenKeys()).toEqual(['a', 'b']);

    // 新项 + muted → 不弹，但被见证
    expect(
      notifier.handleSnapshot({
        items: [...items, { id: 'c', title: '新事项' }],
        windowBackgrounded: true,
        muted: true,
      }),
    ).toEqual([]);
    expect(calls).toEqual([]);
    expect(notifier.getSeenKeys()).toEqual(['a', 'b', 'c']);

    // 取消静音后旧项不补弹
    expect(notifier.handleSnapshot({ items, windowBackgrounded: true })).toEqual([]);

    // 新项 d 在后台且未静音 → 弹一次
    const withD = [...items, { id: 'd', title: '事项 D' }];
    expect(notifier.handleSnapshot({ items: withD, windowBackgrounded: true }).map((i) => i.key)).toEqual(['d']);
    expect(notifier.handleSnapshot({ items: withD, windowBackgrounded: true })).toEqual([]);
    expect(calls.map((c) => c.item.key)).toEqual(['d']);

    // 项 a 消失 → 见证集合收敛
    expect(notifier.handleSnapshot({ items: withD.slice(1), windowBackgrounded: true })).toEqual([]);
    expect(notifier.getSeenKeys()).toEqual(['b', 'd']);

    // 项 a 重新出现 → 再次通知
    expect(notifier.handleSnapshot({ items: withD, windowBackgrounded: true }).map((i) => i.key)).toEqual(['a']);
  });

  test('notify 抛错或返回 false（Notification 不支持）时安全降级且不影响后续条目', () => {
    const calls: string[] = [];
    let mode: 'throw' | 'false' | 'ok' = 'throw';
    const notifier = createInboxNotifier({
      notify: (item) => {
        calls.push(item.key);
        if (mode === 'throw') throw new Error('Notification is not supported');
        if (mode === 'false') return false;
        return undefined;
      },
      showWindow: () => {},
    });

    expect(() => notifier.handleSnapshot({ items, windowBackgrounded: true })).not.toThrow();
    expect(calls).toEqual(['a', 'b']);

    // 已见证，不因失败而反复重试
    mode = 'ok';
    expect(notifier.handleSnapshot({ items, windowBackgrounded: true })).toEqual([]);
    expect(calls).toEqual(['a', 'b']);

    mode = 'false';
    const second = notifier.handleSnapshot({
      items: [...items, { id: 'c', title: 'C' }],
      windowBackgrounded: true,
    });
    expect(second).toEqual([]);
    expect(calls).toEqual(['a', 'b', 'c']);
  });

  test('notify 返回 undefined/true 视为成功送达', () => {
    const notifier = createInboxNotifier({
      notify: () => undefined,
      showWindow: () => {},
    });
    expect(notifier.handleSnapshot({ items: [items[0]], windowBackgrounded: true }).map((i) => i.key)).toEqual(['a']);
  });

  test('缺少 openInbox 时点击仅显示窗口；showWindow 抛错不影响 openInbox', () => {
    const events: string[] = [];
    const notifier = createInboxNotifier({
      notify: (_item, options) => {
        options.onClick();
      },
      showWindow: () => {
        events.push('showWindow');
        throw new Error('window gone');
      },
      openInbox: () => events.push('openInbox'),
    });
    expect(() => notifier.handleSnapshot({ items: [items[0]], windowBackgrounded: true })).not.toThrow();
    expect(events).toEqual(['showWindow', 'openInbox']);

    const noInboxEvents: string[] = [];
    const onlyWindow = createInboxNotifier({
      notify: (_item, options) => options.onClick(),
      showWindow: () => noInboxEvents.push('showWindow'),
    });
    onlyWindow.handleSnapshot({ items: [items[0]], windowBackgrounded: true });
    expect(noInboxEvents).toEqual(['showWindow']);
  });

  test('点击通知把条目传给 openTarget（优先于 openInbox）或回退 openInbox(item)', () => {
    const targetEvents: string[] = [];
    const inboxEvents: string[] = [];
    let clicked: InboxNotificationItem | undefined;
    const withTarget = createInboxNotifier({
      notify: (_item, options) => {
        options.onClick();
      },
      showWindow: () => targetEvents.push('showWindow'),
      openTarget: (item) => {
        clicked = item;
        targetEvents.push(`openTarget:${item.taskId || item.sessionId || 'none'}`);
      },
      openInbox: () => inboxEvents.push('openInbox'),
    });
    withTarget.handleSnapshot({
      items: [{ id: 't', title: '任务待验收', taskId: 'task-1', targetKind: 'task' }],
      windowBackgrounded: true,
    });
    expect(targetEvents).toEqual(['showWindow', 'openTarget:task-1']);
    expect(clicked?.taskId).toBe('task-1');
    expect(clicked?.targetKind).toBe('task');
    expect(inboxEvents).toEqual([]);

    const fallbackEvents: string[] = [];
    const fallback = createInboxNotifier({
      notify: (_item, options) => options.onClick(),
      showWindow: () => fallbackEvents.push('showWindow'),
      openInbox: (item) => fallbackEvents.push(`openInbox:${item.sessionId || item.taskId || 'none'}`),
    });
    fallback.handleSnapshot({
      items: [{ id: 'c', title: '对话提问', sessionId: 'sess-9', targetKind: 'chat' }],
      windowBackgrounded: true,
    });
    expect(fallbackEvents).toEqual(['showWindow', 'openInbox:sess-9']);
  });

  test('依赖缺失时安全降级；reset 清空见证集合后可重新通知', () => {
    const broken = createInboxNotifier(null);
    expect(() => broken.handleSnapshot({ items, windowBackgrounded: true })).not.toThrow();
    expect(broken.handleSnapshot({ items, windowBackgrounded: true })).toEqual([]);
    expect(broken.getSeenKeys()).toEqual(['a', 'b']);
    broken.reset();
    expect(broken.getSeenKeys()).toEqual([]);

    const { deps, calls } = makeHarness();
    const notifier = createInboxNotifier(deps);
    notifier.handleSnapshot({ items: [items[0]], windowBackgrounded: true });
    expect(calls).toHaveLength(1);
    notifier.reset();
    expect(notifier.handleSnapshot({ items: [items[0]], windowBackgrounded: true })).toHaveLength(1);
    expect(calls).toHaveLength(2);
  });
});
