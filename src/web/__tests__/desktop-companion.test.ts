/**
 * 桌面顺手包渲染层纯逻辑单测：
 * - collectInboxSnapshot：从 InboxView 提取去重收件箱项、空白折叠、标题/正文截断与空值边界；
 * - countRunningTasks：从 Session[] 统计运行中任务数（只认 running === true、按 id 去重、上限 1000）；
 * - sanitize/resolveDesktopCompanionPreferences：偏好字段白名单裁剪与默认值回退；
 * - isDesktopCompanionSupported：桌面桥能力判断。
 * 纯函数测试，不依赖 DOM / Electron / 网络，不调用模型。
 *
 * 被测模块在前端目录（web/src/lib/desktopCompanion.ts）。这里用 require 按运行时加载，
 * 不写顶层 import：后端 tsc 编译（rootDir=src）不会把前端文件拉进编译图。
 */

interface InboxSnapshotItem {
  id: string;
  key: string;
  title: string;
  body: string;
}

interface DesktopCompanionPreferences {
  preventSleep: boolean;
  inboxNotifications: boolean;
  inboxNotificationsSilent: boolean;
}

interface DesktopCompanionModule {
  DEFAULT_DESKTOP_COMPANION_PREFERENCES: DesktopCompanionPreferences;
  COMPANION_INBOX_TITLE_MAX: number;
  COMPANION_INBOX_BODY_MAX: number;
  COMPANION_INBOX_LIMIT: number;
  COMPANION_INBOX_KEY_MAX: number;
  COMPANION_RUNNING_TASKS_MAX: number;
  COMPANION_POLL_INTERVAL_MS: number;
  truncateCompanionText(text: string, max: number): string;
  collectInboxSnapshot(view: unknown, options?: { limit?: number; titleMax?: number; bodyMax?: number }): InboxSnapshotItem[];
  countRunningTasks(sessions: unknown): number;
  sanitizeDesktopCompanionPreferences(input: unknown): Partial<DesktopCompanionPreferences>;
  resolveDesktopCompanionPreferences(input: unknown): DesktopCompanionPreferences;
  isDesktopCompanionSupported(bridge: unknown): boolean;
}

const companion = require('../../../web/src/lib/desktopCompanion') as DesktopCompanionModule;
const {
  DEFAULT_DESKTOP_COMPANION_PREFERENCES,
  truncateCompanionText,
  collectInboxSnapshot,
  countRunningTasks,
  sanitizeDesktopCompanionPreferences,
  resolveDesktopCompanionPreferences,
  isDesktopCompanionSupported,
} = companion;

function inboxView(groups: Array<Array<Record<string, unknown>>>) {
  return {
    total: groups.reduce((n, items) => n + items.length, 0),
    groups: groups.map((items, i) => ({
      key: i === 0 ? 'approval' : 'acceptance',
      label: `组 ${i}`,
      description: '',
      count: items.length,
      items,
    })),
    handled: [],
  };
}

describe('桌面顺手包常量与默认值（与主进程保持一致）', () => {
  test('默认偏好、通知上限、轮询周期与主进程约定一致', () => {
    expect(DEFAULT_DESKTOP_COMPANION_PREFERENCES).toEqual({
      preventSleep: true,
      inboxNotifications: true,
      inboxNotificationsSilent: false,
    });
    expect(companion.COMPANION_INBOX_TITLE_MAX).toBe(120);
    expect(companion.COMPANION_INBOX_BODY_MAX).toBe(240);
    expect(companion.COMPANION_INBOX_LIMIT).toBe(50);
    expect(companion.COMPANION_INBOX_KEY_MAX).toBe(200);
    expect(companion.COMPANION_RUNNING_TASKS_MAX).toBe(1000);
    expect(companion.COMPANION_POLL_INTERVAL_MS).toBe(8000);
  });
});

describe('truncateCompanionText：按 Unicode 码点截断', () => {
  test('未超长原样返回，超长保留 max-1 个字符并追加省略号', () => {
    expect(truncateCompanionText('短文本', 10)).toBe('短文本');
    expect(truncateCompanionText('abcdef', 6)).toBe('abcdef');
    expect(truncateCompanionText('abcdefg', 6)).toBe('abcde…');
    expect(truncateCompanionText('abcdef   ', 7).length).toBeLessThanOrEqual(7);
  });

  test('代理对（emoji）按码点计数，不会被截成半个字符；max<=1 与 0 的边界', () => {
    const emoji = '😀'.repeat(130);
    const cut = truncateCompanionText(emoji, 120);
    expect(Array.from(cut)).toHaveLength(120);
    expect(cut.endsWith('…')).toBe(true);
    expect(cut).not.toContain('\uFFFD');
    expect(truncateCompanionText('abc', 1)).toBe('…');
    expect(truncateCompanionText('abc', 0)).toBe('');
    expect(truncateCompanionText('abc', -3)).toBe('');
  });
});

describe('collectInboxSnapshot：从 InboxView 提取去重收件箱项', () => {
  test('按组顺序提取条目：title=taskTitle，body=summary，缺失时回退 detail / 默认标题', () => {
    const view = inboxView([
      [
        {
          id: 'approval:1',
          group: 'approval',
          taskId: 't1',
          taskTitle: '任务一',
          summary: '需要批准执行命令',
          detail: 'rm -rf build',
          createdAt: 1,
        },
        {
          id: 'plan:2',
          group: 'plan',
          taskId: 't2',
          taskTitle: '',
          summary: '计划待确认',
          detail: '详细计划正文',
          createdAt: 2,
        },
      ],
      [
        {
          id: 'failure:3',
          group: 'failure',
          taskId: 't3',
          taskTitle: '任务三',
          summary: '',
          detail: '仅详情兜底',
          createdAt: 3,
        },
      ],
    ]);

    expect(collectInboxSnapshot(view)).toEqual([
      { id: 'approval:1', key: 'approval:1', title: '任务一', body: '需要批准执行命令', taskId: 't1' },
      { id: 'plan:2', key: 'plan:2', title: '计划待确认', body: '详细计划正文', taskId: 't2' },
      { id: 'failure:3', key: 'failure:3', title: '任务三', body: '仅详情兜底', taskId: 't3' },
    ]);
  });

  test('保留跳转目标字段：taskId/sessionId/targetKind；缺省不附带，非法 targetKind 丢弃', () => {
    const view = inboxView([
      [
        { id: 'chat:1', taskTitle: '对话提问', summary: '请确认', sessionId: 'sess-1', targetKind: 'chat' },
        { id: 'task:1', taskTitle: '任务验收', taskId: '  task-1  ', targetKind: 'task' },
        { id: 'bad:1', taskTitle: '非法目标', taskId: 'task-2', targetKind: 'bogus' },
        { id: 'plain', taskTitle: '无目标' },
      ],
    ]);
    const items = collectInboxSnapshot(view);
    expect(items[0]).toMatchObject({ sessionId: 'sess-1', targetKind: 'chat' });
    expect(items[0]).not.toHaveProperty('taskId');
    expect(items[1]).toMatchObject({ taskId: 'task-1', targetKind: 'task' });
    expect(items[1]).not.toHaveProperty('sessionId');
    expect(items[2]).toMatchObject({ taskId: 'task-2' });
    expect(items[2]).not.toHaveProperty('targetKind');
    expect(items[3]).not.toHaveProperty('taskId');
    expect(items[3]).not.toHaveProperty('sessionId');
    expect(items[3]).not.toHaveProperty('targetKind');
  });

  test('没有任何标题/摘要/详情时回退默认标题且 body 为空', () => {
    const view = inboxView([[{ id: 'x', taskTitle: '', summary: '', detail: '' }]]);
    expect(collectInboxSnapshot(view)).toEqual([{ id: 'x', key: 'x', title: '新收件箱事项', body: '' }]);
  });

  test('按稳定 id 去重（同组与跨组都只保留首次出现），跳过缺失/空白 id 与非对象条目', () => {
    const view = {
      total: 6,
      groups: [
        {
          key: 'approval',
          items: [
            { id: 'same', taskTitle: '首次出现', summary: '第一份' },
            { id: 'same', taskTitle: '重复项', summary: '应被忽略' },
            { id: '   ', taskTitle: '空白 id' },
            { taskTitle: '无 id' },
            null,
            'oops',
          ],
        },
        {
          key: 'acceptance',
          items: [{ id: 'same', taskTitle: '跨组重复' }, { id: 42, taskTitle: '数字 id 归一为字符串' }],
        },
      ],
      handled: [],
    };
    expect(collectInboxSnapshot(view)).toEqual([
      { id: 'same', key: 'same', title: '首次出现', body: '第一份' },
      { id: '42', key: '42', title: '数字 id 归一为字符串', body: '' },
    ]);
  });

  test('标题正文折叠空白为单行；超长按码点截断并带省略号（默认 120 / 240）', () => {
    const longTitle = `前${'标'.repeat(130)}`;
    const longSummary = `摘要\n第二行\t${'文'.repeat(300)}`;
    const view = inboxView([[{ id: 'long', taskTitle: `  任务\n标题  `, summary: longSummary, detail: 'detail' }]]);
    const [first] = collectInboxSnapshot(view);
    expect(first.title).toBe('任务 标题');
    expect(first.body.startsWith('摘要 第二行 文')).toBe(true);
    expect(first.body).not.toContain('\n');
    expect(Array.from(first.body)).toHaveLength(240);
    expect(first.body.endsWith('…')).toBe(true);

    const [second] = collectInboxSnapshot(inboxView([[{ id: 'long2', taskTitle: longTitle, summary: 'ok' }]]));
    expect(Array.from(second.title)).toHaveLength(120);
    expect(second.title.endsWith('…')).toBe(true);
  });

  test('id/key 超长裁剪到 200 字符（与 preload 一致）', () => {
    const longId = 'k'.repeat(230);
    const [item] = collectInboxSnapshot(inboxView([[{ id: longId, taskTitle: 't' }]]));
    expect(item.id).toBe('k'.repeat(200));
    expect(item.key).toBe('k'.repeat(200));
  });

  test('默认最多 50 条，可用 limit 覆盖；非法/空输入返回空数组', () => {
    const many = inboxView([
      Array.from({ length: 60 }, (_, i) => ({ id: `id-${i}`, taskTitle: `任务 ${i}` })),
    ]);
    const all = collectInboxSnapshot(many);
    expect(all).toHaveLength(50);
    expect(all[0].id).toBe('id-0');
    expect(all[49].id).toBe('id-49');
    expect(collectInboxSnapshot(many, { limit: 3 }).map((i) => i.id)).toEqual(['id-0', 'id-1', 'id-2']);

    for (const bad of [undefined, null, 'oops', 123, [], {}, { groups: null }, { groups: 'x' }, { groups: [null, { items: 'no' }, { items: [null, 1] }] }]) {
      expect(collectInboxSnapshot(bad)).toEqual([]);
    }
  });

  test('相同 id 的不同原始内容不会重复计数；无变化重复调用结果稳定（幂等）', () => {
    const view = inboxView([[{ id: 'a', taskTitle: 'A', summary: 'S' }]]);
    const once = collectInboxSnapshot(view);
    const twice = collectInboxSnapshot(view);
    expect(twice).toEqual(once);
  });
});

describe('countRunningTasks：从 Session[] 统计运行中任务数', () => {
  test('只统计 running === true 的会话', () => {
    const sessions = [
      { id: 'a', running: true, kind: 'task' },
      { id: 'b', running: false, kind: 'task' },
      { id: 'c', running: true, kind: 'chat' },
      { id: 'd', kind: 'task' },
      { id: 'e', running: 'true' },
      { id: 'f', running: 1 },
      { id: 'g', running: null },
    ];
    expect(countRunningTasks(sessions)).toBe(2);
    expect(countRunningTasks([{ id: 'only', running: true }])).toBe(1);
    expect(countRunningTasks([{ id: 'off', running: false }])).toBe(0);
  });

  test('相同 id 只计一次；无 id 的运行中会话仍计入', () => {
    expect(
      countRunningTasks([
        { id: 'dup', running: true },
        { id: 'dup', running: true },
        { id: 'other', running: true },
        { running: true },
        { running: true },
      ])
    ).toBe(4);
  });

  test('非数组与垃圾条目返回 0；结果上限裁剪为 1000', () => {
    for (const bad of [undefined, null, 'x', 42, {}, true]) {
      expect(countRunningTasks(bad)).toBe(0);
    }
    expect(countRunningTasks([null, 'x', 1, [], { running: false }])).toBe(0);

    const many = Array.from({ length: 1200 }, (_, i) => ({ id: `s-${i}`, running: true }));
    expect(countRunningTasks(many)).toBe(1000);
  });
});

describe('偏好字段白名单裁剪', () => {
  test('sanitize 只保留三个已知键的布尔值，unknown 键/非布尔/非对象全部丢弃', () => {
    expect(
      sanitizeDesktopCompanionPreferences({
        preventSleep: false,
        inboxNotifications: 'yes',
        inboxNotificationsSilent: true,
        evil: true,
        __proto__: { polluted: true },
      })
    ).toEqual({ preventSleep: false, inboxNotificationsSilent: true });

    for (const bad of [undefined, null, 'oops', 123, true, [], [{ preventSleep: true }]]) {
      expect(sanitizeDesktopCompanionPreferences(bad)).toEqual({});
    }
    expect(sanitizeDesktopCompanionPreferences({ preventSleep: null, inboxNotifications: 0 })).toEqual({});
  });

  test('resolve 合并默认值：缺省键回退默认，合法补丁覆盖默认，不修改默认对象', () => {
    expect(resolveDesktopCompanionPreferences(undefined)).toEqual({
      preventSleep: true,
      inboxNotifications: true,
      inboxNotificationsSilent: false,
    });
    expect(resolveDesktopCompanionPreferences({ inboxNotifications: false, inboxNotificationsSilent: true, extra: 1 })).toEqual({
      preventSleep: true,
      inboxNotifications: false,
      inboxNotificationsSilent: true,
    });
    expect(resolveDesktopCompanionPreferences({ preventSleep: 'no' })).toEqual({
      preventSleep: true,
      inboxNotifications: true,
      inboxNotificationsSilent: false,
    });
    expect(DEFAULT_DESKTOP_COMPANION_PREFERENCES.preventSleep).toBe(true);
  });
});

describe('isDesktopCompanionSupported：桌面桥能力判断', () => {
  test('同时具备 setTaskActivity 与 pushInboxItems 函数时才返回 true', () => {
    const full = { setTaskActivity: () => Promise.resolve(true), pushInboxItems: () => Promise.resolve(0), pickDirectory: () => null };
    expect(isDesktopCompanionSupported(full)).toBe(true);
    expect(isDesktopCompanionSupported({ setTaskActivity: () => true })).toBe(false);
    expect(isDesktopCompanionSupported({ pushInboxItems: () => 0 })).toBe(false);
    expect(isDesktopCompanionSupported({ setTaskActivity: true, pushInboxItems: () => 0 })).toBe(false);
    for (const bad of [undefined, null, 'bridge', 1, [], true]) {
      expect(isDesktopCompanionSupported(bad)).toBe(false);
    }
  });
});
