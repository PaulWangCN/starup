/**
 * MessageActions 动作栏单测：分叉入口只对普通对话（chat）提供，复制与消息时间常驻。
 * 任务会话不传 onFork → 「从此处分叉对话」按钮整体不渲染；普通对话空闲可点、运行中禁用并给出原因；
 * 时间是消息固有属性：createdAt 有效时即使既不可分叉也不可复制（如只有附件的用户消息）仍渲染时间，
 * 只有分叉/复制/时间三者皆无（例如 createdAt 无效）时整个动作栏才不渲染。
 * 无 DOM 环境：用 react-dom/server 的 renderToStaticMarkup 断言真实渲染出来的标记。
 *
 * 前端组件按仓库既有做法用 require 载入（见 teamConstellationModel.test.ts）：
 * 后端构建（根 tsconfig）不会把 web/src 下的 .tsx 拉进 src 的 rootDir。
 */
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

// MessageActions 内部调用 useToast()（无 Provider 会抛错，createPortal 在 SSR 下也不可用），这里只替换掉 hook。
jest.mock('../../../web/src/components/ToastProvider', () => ({
  useToast: () => ({ success: () => undefined, error: () => undefined, info: () => undefined }),
}));

// 依赖链里的 SubagentCard 静态 import 了 Markdown（react-markdown / remark-gfm 是 ESM-only），测试不需要它。
jest.mock('../../../web/src/components/Markdown', () => ({
  Markdown: () => null,
}));

interface MessageLike {
  id: string;
  role: 'user' | 'assistant' | 'system' | 'error';
  content: string;
  createdAt: number;
}

interface MessageActionsProps {
  message: MessageLike;
  onFork?: (message: MessageLike) => void;
  forking?: boolean;
  forkDisabledReason?: string | null;
}

const { MessageActions } = require('../../../web/src/components/chat/MessageItem') as {
  MessageActions: (props: MessageActionsProps) => React.ReactElement | null;
};
const { canForkSession, buildForkAction } = require('../../../web/src/components/chat/forkAvailability') as {
  canForkSession: (session: { kind?: string } | null | undefined) => boolean;
  buildForkAction: (opts: {
    message: MessageLike;
    onFork?: (message: MessageLike) => void;
    forking?: boolean;
    forkDisabledReason?: string | null;
  }) => { label: string; title: string; disabled: boolean; onPress: () => void } | null;
};

const { formatDateTime, formatMessageTime } = require('../../../web/src/lib/format') as {
  formatDateTime: (ts: number) => string;
  formatMessageTime: (ts: number, now?: number) => string;
};

const FORK_LABEL = '从此处分叉对话';
const COPY_LABEL = '复制消息';
const FORK_DEFAULT_TITLE = '从此处分叉对话：新建一个分支对话，只保留截至这条消息的历史';
const RUNNING_REASON = '当前对话正在运行，请等待结束或停止后再分叉';
const FIXED_TS = new Date(2026, 4, 20, 14, 5, 0).getTime();

const message = (content: string, createdAt: number = FIXED_TS): MessageLike => ({
  id: 'm1',
  role: 'assistant',
  content,
  createdAt,
});
const noopFork = () => undefined;

/** 取出某个 aria-label 按钮的开标签（用来逐属性断言 disabled / title）。 */
function buttonTag(markup: string, label: string): string | null {
  const match = markup.match(new RegExp(`<button[^>]*aria-label="${label}"[^>]*>`));
  return match ? match[0] : null;
}

/** 取出消息时间 span（class / title / 文本）。 */
function timeSpan(markup: string): { title: string; text: string } | null {
  const match = markup.match(/<span class="msg-action-time" title="([^"]*)">([^<]*)<\/span>/);
  return match ? { title: match[1], text: match[2] } : null;
}

function renderActions(props: {
  content?: string;
  createdAt?: number;
  taskSession?: boolean;
  onFork?: (m: MessageLike) => void;
  forking?: boolean;
  forkDisabledReason?: string | null;
}): string {
  const {
    content = '这是消息正文',
    createdAt = FIXED_TS,
    taskSession = false,
    onFork,
    forking,
    forkDisabledReason = null,
  } = props;
  // 与 ChatPanel 一致：任务会话不把 onFork 传下来。
  const effectiveOnFork = taskSession ? undefined : onFork;
  return renderToStaticMarkup(
    React.createElement(MessageActions, {
      message: message(content, createdAt),
      onFork: effectiveOnFork,
      forking,
      forkDisabledReason,
    }),
  );
}

describe('canForkSession：只有普通对话提供分叉入口', () => {
  test('普通对话（chat）→ true', () => {
    expect(canForkSession({ kind: 'chat' })).toBe(true);
  });

  test('任务会话（task）→ false', () => {
    expect(canForkSession({ kind: 'task' })).toBe(false);
  });

  test('会话缺失（null / undefined）→ false', () => {
    expect(canForkSession(null)).toBe(false);
    expect(canForkSession(undefined)).toBe(false);
  });

  test('会话缺 kind 字段 → false', () => {
    expect(canForkSession({})).toBe(false);
  });
});

describe('buildForkAction：分叉按钮的文案、禁用态与点击触发', () => {
  test('未传 onFork（任务会话）→ 返回 null，不渲染分叉按钮', () => {
    expect(buildForkAction({ message: message('任务会话消息') })).toBeNull();
  });

  test('传了 onFork 且可用：点击触发 onFork 并带上该条消息', () => {
    const target = message('普通对话消息');
    const onFork = jest.fn();
    const action = buildForkAction({ message: target, onFork, forkDisabledReason: null });
    expect(action).not.toBeNull();
    expect(action?.label).toBe(FORK_LABEL);
    expect(action?.title).toBe(FORK_DEFAULT_TITLE);
    expect(action?.disabled).toBe(false);
    action?.onPress();
    expect(onFork).toHaveBeenCalledTimes(1);
    expect(onFork).toHaveBeenCalledWith(target);
  });

  test('运行中：禁用并给出原因提示（按钮 disabled，无法点击）', () => {
    const action = buildForkAction({ message: message('x'), onFork: noopFork, forkDisabledReason: RUNNING_REASON });
    expect(action?.disabled).toBe(true);
    expect(action?.title).toBe(RUNNING_REASON);
  });

  test('分叉进行中（forking）：禁用且 title 仍为默认文案', () => {
    const action = buildForkAction({ message: message('x'), onFork: noopFork, forking: true });
    expect(action?.disabled).toBe(true);
    expect(action?.title).toBe(FORK_DEFAULT_TITLE);
  });
});

describe('MessageActions：任务会话（不传 onFork）', () => {
  test('只渲染「复制消息」，不渲染「从此处分叉对话」', () => {
    const markup = renderActions({ taskSession: true });
    expect(buttonTag(markup, COPY_LABEL)).not.toBeNull();
    expect(buttonTag(markup, FORK_LABEL)).toBeNull();
    expect(markup).not.toContain(FORK_LABEL);
    expect(markup.match(/<button/g)).toHaveLength(1);
  });

  test('动作栏由 canForkSession(task)=false 推出不传 onFork，同样不渲染分叉按钮', () => {
    const session = { kind: 'task' };
    const canFork = canForkSession(session);
    expect(canFork).toBe(false);
    const markup = renderToStaticMarkup(
      React.createElement(MessageActions, {
        message: message('任务会话里的消息'),
        onFork: canFork ? noopFork : undefined,
        forkDisabledReason: null,
      }),
    );
    expect(buttonTag(markup, FORK_LABEL)).toBeNull();
    expect(buttonTag(markup, COPY_LABEL)).not.toBeNull();
  });
});

describe('MessageActions：普通对话空闲（onFork 已传，forkDisabledReason = null）', () => {
  test('渲染可用的「从此处分叉对话」，title 为默认文案', () => {
    const markup = renderActions({ onFork: noopFork, forkDisabledReason: null });
    const fork = buttonTag(markup, FORK_LABEL);
    expect(fork).not.toBeNull();
    expect(fork).not.toContain('disabled');
    expect(fork).toContain(`title="${FORK_DEFAULT_TITLE}"`);
    // 复制按钮仍在
    expect(buttonTag(markup, COPY_LABEL)).not.toBeNull();
  });
});

describe('MessageActions：普通对话运行中（onFork 已传，forkDisabledReason 有值）', () => {
  test('分叉按钮存在但 disabled，title 为运行中提示', () => {
    const markup = renderActions({ onFork: noopFork, forkDisabledReason: RUNNING_REASON });
    const fork = buttonTag(markup, FORK_LABEL);
    expect(fork).not.toBeNull();
    expect(fork).toContain('disabled=""');
    expect(fork).toContain(`title="${RUNNING_REASON}"`);
    // 复制按钮不受运行状态影响
    expect(buttonTag(markup, COPY_LABEL)).not.toBeNull();
  });

  test('加载中（forkDisabledReason = 正在加载会话…）同样禁用', () => {
    const markup = renderActions({ onFork: noopFork, forkDisabledReason: '正在加载会话…' });
    const fork = buttonTag(markup, FORK_LABEL);
    expect(fork).not.toBeNull();
    expect(fork).toContain('disabled=""');
    expect(fork).toContain('title="正在加载会话…"');
  });
});

describe('MessageActions：消息时间', () => {
  test('复制按钮之后渲染 .msg-action-time，文本为紧凑时间、title 为完整时间', () => {
    const markup = renderActions({ taskSession: true });
    const copyAt = markup.indexOf(`aria-label="${COPY_LABEL}"`);
    const timeAt = markup.indexOf('msg-action-time');
    expect(copyAt).toBeGreaterThanOrEqual(0);
    expect(timeAt).toBeGreaterThan(copyAt);
    const span = timeSpan(markup);
    expect(span).not.toBeNull();
    expect(span?.text).toBe(formatMessageTime(FIXED_TS));
    expect(span?.title).toBe(formatDateTime(FIXED_TS));
  });

  test('三个动作的 DOM 顺序：分叉 → 复制 → 时间', () => {
    const markup = renderActions({ onFork: noopFork, forkDisabledReason: null });
    const forkAt = markup.indexOf(`aria-label="${FORK_LABEL}"`);
    const copyAt = markup.indexOf(`aria-label="${COPY_LABEL}"`);
    const timeAt = markup.indexOf('msg-action-time');
    expect(forkAt).toBeGreaterThanOrEqual(0);
    expect(copyAt).toBeGreaterThan(forkAt);
    expect(timeAt).toBeGreaterThan(copyAt);
  });

  test('只有附件、没有正文（content 为空）且不可分叉：仍渲染时间', () => {
    const markup = renderActions({ content: '', taskSession: true });
    expect(buttonTag(markup, COPY_LABEL)).toBeNull();
    expect(buttonTag(markup, FORK_LABEL)).toBeNull();
    expect(markup).toContain('msg-actions');
    expect(timeSpan(markup)?.text).toBe(formatMessageTime(FIXED_TS));
  });

  test('createdAt 无效（0）：不渲染时间；无正文无分叉时整体不渲染', () => {
    const withContent = renderActions({ content: '有正文', createdAt: 0, taskSession: true });
    expect(buttonTag(withContent, COPY_LABEL)).not.toBeNull();
    expect(timeSpan(withContent)).toBeNull();
    expect(withContent).not.toContain('msg-action-time');

    const empty = renderActions({ content: '', createdAt: 0, taskSession: true });
    expect(empty).toBe('');
    expect(empty).not.toContain('msg-actions');
    expect(empty).not.toContain('<button');
  });
});

describe('MessageActions：没有正文也没有 onFork', () => {
  test('时间仍渲染（时间是消息固有属性），不出现任何按钮', () => {
    const markup = renderActions({ content: '', taskSession: true });
    expect(markup).toContain('msg-actions');
    expect(markup).not.toContain('<button');
    expect(timeSpan(markup)?.text).toBe(formatMessageTime(FIXED_TS));
  });

  test('没有正文但普通对话传了 onFork：仍渲染可点击的分叉按钮（+ 时间）', () => {
    const markup = renderActions({ content: '', onFork: noopFork });
    expect(buttonTag(markup, FORK_LABEL)).not.toBeNull();
    expect(buttonTag(markup, COPY_LABEL)).toBeNull();
    expect(timeSpan(markup)).not.toBeNull();
  });
});
