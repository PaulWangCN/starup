/**
 * Web 控制台浏览器通知纯逻辑单测（web/src/lib/browserNotify.ts）：
 * - decideBrowserNotifications：仅 hidden && enabled && permission==='granted' 时为新 key 产生通知；
 * - nextSeenKeys 收敛（条目消失后再出现可重新通知）、按 key 去重、非法输入安全降级；
 * - normalizeBrowserNotifyItems：标题/正文回退与截断、跳转目标字段保留；
 * - browserNotificationTarget：chat → /chat/:id，task → /tasks/:id，否则 /inbox。
 * 纯函数测试，不依赖 DOM / Electron / 网络。
 */
interface BrowserNotifyItem {
  key: string;
  id: string;
  title: string;
  body: string;
  taskId?: string;
  sessionId?: string;
  targetKind?: 'task' | 'chat';
}

interface BrowserNotifyModule {
  BROWSER_NOTIFY_STORAGE_KEY: string;
  BROWSER_NOTIFY_TITLE_MAX: number;
  BROWSER_NOTIFY_BODY_MAX: number;
  decideBrowserNotifications(
    prevSeenKeys: Iterable<string> | null | undefined,
    items: unknown,
    options?: { hidden?: boolean; enabled?: boolean; permission?: string | null },
  ): { items: BrowserNotifyItem[]; notifications: BrowserNotifyItem[]; nextSeenKeys: string[] };
  normalizeBrowserNotifyItems(items: unknown): BrowserNotifyItem[];
  collectBrowserInboxItems(view: unknown): unknown[];
  browserNotificationTarget(item: unknown): string;
  truncateBrowserNotifyText(text: string, max: number): string;
}

const notify = require('../../../web/src/lib/browserNotify') as BrowserNotifyModule;
const { decideBrowserNotifications, normalizeBrowserNotifyItems, collectBrowserInboxItems, browserNotificationTarget } = notify;

const rawItems = [
  {
    id: 'waiting:s1',
    group: 'waiting',
    taskId: 'task-1',
    taskTitle: '任务一',
    summary: '需要你回答问题',
    detail: '详细说明',
    targetKind: 'task',
  },
  {
    id: 'waiting:chat',
    group: 'waiting',
    taskId: '',
    taskTitle: '对话提问',
    summary: '',
    detail: '请确认是否继续',
    sessionId: 'sess-9',
    targetKind: 'chat',
  },
];

describe('browser notify · decideBrowserNotifications', () => {
  const granted = { hidden: true, enabled: true, permission: 'granted' };

  test('仅 hidden + enabled + permission=granted 同时满足才通知新 key', () => {
    expect(decideBrowserNotifications([], rawItems, granted).notifications.map((i) => i.key)).toEqual([
      'waiting:s1',
      'waiting:chat',
    ]);
    expect(decideBrowserNotifications([], rawItems, { ...granted, hidden: false }).notifications).toEqual([]);
    expect(decideBrowserNotifications([], rawItems, { ...granted, enabled: false }).notifications).toEqual([]);
    for (const permission of ['default', 'denied', 'unsupported', null, undefined]) {
      expect(decideBrowserNotifications([], rawItems, { ...granted, permission }).notifications).toEqual([]);
    }
    // 即使不通知，已见集合仍随快照收敛
    expect(decideBrowserNotifications([], rawItems, { hidden: false }).nextSeenKeys).toEqual([
      'waiting:s1',
      'waiting:chat',
    ]);
  });

  test('按已见 key 去重；条目消失后再出现可重新通知', () => {
    const first = decideBrowserNotifications(['waiting:s1'], rawItems, granted);
    expect(first.notifications.map((i) => i.key)).toEqual(['waiting:chat']);
    expect(first.nextSeenKeys).toEqual(['waiting:s1', 'waiting:chat']);

    const afterRemoval = decideBrowserNotifications(first.nextSeenKeys, [rawItems[0]], granted);
    expect(afterRemoval.notifications).toEqual([]);
    expect(afterRemoval.nextSeenKeys).toEqual(['waiting:s1']);

    const reappeared = decideBrowserNotifications(afterRemoval.nextSeenKeys, rawItems, granted);
    expect(reappeared.notifications.map((i) => i.key)).toEqual(['waiting:chat']);
  });

  test('快照内重复 key 只通知一次；空/非法输入安全降级', () => {
    const dup = decideBrowserNotifications([], [rawItems[0], rawItems[0]], granted);
    expect(dup.notifications).toHaveLength(1);
    expect(dup.nextSeenKeys).toEqual(['waiting:s1']);

    expect(decideBrowserNotifications(null, null, granted)).toEqual({ items: [], notifications: [], nextSeenKeys: [] });
    expect(decideBrowserNotifications(undefined, 'oops', undefined)).toEqual({
      items: [],
      notifications: [],
      nextSeenKeys: [],
    });
  });
});

describe('browser notify · normalizeBrowserNotifyItems', () => {
  test('标题/正文回退并截断，保留跳转目标字段', () => {
    const items = normalizeBrowserNotifyItems(rawItems);
    expect(items[0]).toEqual({
      key: 'waiting:s1',
      id: 'waiting:s1',
      title: '任务一',
      body: '需要你回答问题',
      taskId: 'task-1',
      targetKind: 'task',
    });
    expect(items[1]).toEqual({
      key: 'waiting:chat',
      id: 'waiting:chat',
      title: '对话提问',
      body: '请确认是否继续',
      sessionId: 'sess-9',
      targetKind: 'chat',
    });

    const longTitle = '标'.repeat(notify.BROWSER_NOTIFY_TITLE_MAX + 20);
    const longBody = '文'.repeat(notify.BROWSER_NOTIFY_BODY_MAX + 20);
    const [long] = normalizeBrowserNotifyItems([{ id: 'l', taskTitle: longTitle, summary: longBody }]);
    expect(Array.from(long.title)).toHaveLength(notify.BROWSER_NOTIFY_TITLE_MAX);
    expect(long.title.endsWith('…')).toBe(true);
    expect(Array.from(long.body)).toHaveLength(notify.BROWSER_NOTIFY_BODY_MAX);
    expect(long.body.endsWith('…')).toBe(true);

    // 无标题/摘要/详情时使用默认标题
    const [fallback] = normalizeBrowserNotifyItems([{ id: 'f' }]);
    expect(fallback.title).toBe('StarUp · 待你处理');
    expect(fallback.body).toBe('');
  });

  test('非法条目跳过；targetKind 非已知枚举被丢弃', () => {
    expect(normalizeBrowserNotifyItems([null, 'x', 1, {}, { id: '   ' }])).toEqual([]);
    const [item] = normalizeBrowserNotifyItems([{ id: 'x', taskId: 't', targetKind: 'other' }]);
    expect(item).toEqual({ key: 'x', id: 'x', title: 'StarUp · 待你处理', body: '', taskId: 't' });
  });
});

describe('browser notify · collectBrowserInboxItems 与跳转目标', () => {
  test('优先使用扁平 items；缺失时展开 groups[].items', () => {
    expect(collectBrowserInboxItems({ items: rawItems, groups: [] })).toEqual(rawItems);
    expect(
      collectBrowserInboxItems({
        groups: [
          { items: [rawItems[0]] },
          { items: [rawItems[1]] },
          { items: 'bad' },
          null,
        ],
      }),
    ).toEqual(rawItems);
    expect(collectBrowserInboxItems(null)).toEqual([]);
    expect(collectBrowserInboxItems({ groups: 'x' })).toEqual([]);
  });

  test('跳转目标：chat+sessionId → /chat/:id；taskId → /tasks/:id；否则 /inbox', () => {
    expect(browserNotificationTarget({ targetKind: 'chat', sessionId: 'sess-9', taskId: 'task-1' })).toBe('/chat/sess-9');
    expect(browserNotificationTarget({ targetKind: 'task', sessionId: 'sess-9', taskId: 'task-1' })).toBe('/tasks/task-1');
    expect(browserNotificationTarget({ taskId: 'a b' })).toBe('/tasks/a%20b');
    expect(browserNotificationTarget({ sessionId: 'sess-9' })).toBe('/inbox');
    expect(browserNotificationTarget({ targetKind: 'chat', taskId: 'task-1' })).toBe('/tasks/task-1');
    expect(browserNotificationTarget({})).toBe('/inbox');
    expect(browserNotificationTarget(null)).toBe('/inbox');
  });
});
