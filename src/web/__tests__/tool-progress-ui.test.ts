/**
 * submit_verification 只读验证进度可见化（前端纯逻辑）契约测试。
 * 覆盖：
 * - 已用时格式化与进度文案（有/无 round、有/无 detail，有/无 startedAt）；
 * - tool_progress 事件归约：只挂到正在运行的同名工具调用、找不到时返回 null（调用方保持原状态）、
 *   tool_call_end 之后的收尾清除路径（progress: null 覆盖）；
 * - 事件字段净化：非法/空字段被丢弃，空进度事件被忽略。
 * 被测模块在前端目录（web/src/lib/toolProgress.ts），按运行时 require 加载，不写顶层 import。
 */
export {};

interface ToolProgress {
  round?: number;
  step?: number;
  detail?: string;
  startedAt?: number;
}
interface ToolCallLike {
  id: string;
  name: string;
  arguments?: string;
  status: 'running' | 'done' | 'error';
  result?: string | null;
  success?: boolean | null;
  durationMs?: number | null;
  progress?: ToolProgress | null;
}
interface ProgressModule {
  progressLabel(toolName: string | null | undefined): string;
  formatElapsed(ms: number | null | undefined): string;
  elapsedMs(startedAt: number | null | undefined, now: number): number | null;
  toolProgressHeadline(toolName: string | null | undefined, progress: ToolProgress | null | undefined, now: number): string;
  toolProgressSummary(toolName: string | null | undefined, progress: ToolProgress | null | undefined, now: number): string;
  toolProgressDetailLine(progress: ToolProgress | null | undefined): string;
  attachToolProgress<T extends ToolCallLike>(calls: T[], evt: Record<string, unknown>): T[] | null;
}

const {
  progressLabel,
  formatElapsed,
  elapsedMs,
  toolProgressHeadline,
  toolProgressSummary,
  toolProgressDetailLine,
  attachToolProgress,
} = require('../../../web/src/lib/toolProgress') as ProgressModule;

const START = 1_700_000_000_000;

function call(id: string, name: string, status: ToolCallLike['status'], extra: Partial<ToolCallLike> = {}): ToolCallLike {
  return { id, name, arguments: '{}', status, ...extra };
}

describe('只读验证进度：已用时格式化', () => {
  test('0s / 65s / 1h+ 的格式', () => {
    expect(formatElapsed(0)).toBe('00:00');
    expect(formatElapsed(999)).toBe('00:00');
    expect(formatElapsed(1_000)).toBe('00:01');
    expect(formatElapsed(65_000)).toBe('01:05');
    expect(formatElapsed(12 * 60_000 + 30_000)).toBe('12:30');
    expect(formatElapsed(3_599_000)).toBe('59:59');
    expect(formatElapsed(3_600_000)).toBe('1:00:00');
    expect(formatElapsed(3_723_000)).toBe('1:02:03');
    expect(formatElapsed(36_000_000)).toBe('10:00:00');
  });

  test('负数 / 非法值兜底为 0', () => {
    expect(formatElapsed(-5_000)).toBe('00:00');
    expect(formatElapsed(Number.NaN)).toBe('00:00');
    expect(formatElapsed(null)).toBe('00:00');
    expect(formatElapsed(undefined)).toBe('00:00');
  });

  test('elapsedMs：以 startedAt 起算，startedAt 缺失或非法时为 null', () => {
    expect(elapsedMs(START, START + 12_300)).toBe(12_300);
    expect(elapsedMs(START + 5_000, START)).toBe(0); // 时钟倒退按 0
    expect(elapsedMs(undefined, START)).toBeNull();
    expect(elapsedMs(Number.NaN, START)).toBeNull();
  });
});

describe('只读验证进度：文案拼装', () => {
  test('工具名 → 标签', () => {
    expect(progressLabel('submit_verification')).toBe('只读验证');
    // 进度旁路基名已从 complete_task 改为 submit_verification，旧名退化为通用标签
    expect(progressLabel('complete_task')).toBe('执行进度');
    expect(progressLabel('bash')).toBe('执行进度');
    expect(progressLabel(null)).toBe('执行进度');
  });

  test('头部紧凑文案：有/无轮次', () => {
    const now = START + 12 * 60_000 + 30_000;
    expect(toolProgressHeadline('submit_verification', { round: 2, startedAt: START }, now)).toBe('只读验证 第 2 轮 · 12:30');
    expect(toolProgressHeadline('submit_verification', { startedAt: START }, now)).toBe('只读验证 · 12:30');
    expect(toolProgressHeadline('submit_verification', { round: 3 }, now)).toBe('只读验证 第 3 轮');
    expect(toolProgressHeadline('submit_verification', null, now)).toBe('');
  });

  test('展开体进度行：轮次 / 已用时 / 步数各自缺省时不留空段', () => {
    const now = START + 12 * 60_000 + 30_000;
    expect(toolProgressSummary('submit_verification', { round: 2, step: 58, startedAt: START }, now)).toBe(
      '只读验证 第 2 轮 · 已用时 12:30 · 第 58 步',
    );
    expect(toolProgressSummary('submit_verification', { step: 58, startedAt: START }, now)).toBe(
      '只读验证 · 已用时 12:30 · 第 58 步',
    );
    expect(toolProgressSummary('submit_verification', { round: 2, startedAt: START }, now)).toBe(
      '只读验证 第 2 轮 · 已用时 12:30',
    );
    // 只有 step（startedAt 缺失）时不出现「已用时」段
    expect(toolProgressSummary('submit_verification', { round: 1, step: 3 }, now)).toBe('只读验证 第 1 轮 · 第 3 步');
    expect(toolProgressSummary('submit_verification', null, now)).toBe('');
  });

  test('当前动作行：有 detail 才出现，且带「当前：」前缀', () => {
    expect(toolProgressDetailLine({ detail: 'bash · 运行全量单测' })).toBe('当前：bash · 运行全量单测');
    expect(toolProgressDetailLine({ detail: '  ' })).toBe('');
    expect(toolProgressDetailLine({})).toBe('');
    expect(toolProgressDetailLine(null)).toBe('');
  });
});

describe('只读验证进度：tool_progress 事件归约（attachToolProgress）', () => {
  const evt = (over: Record<string, unknown> = {}) => ({
    name: 'submit_verification',
    round: 2,
    step: 58,
    detail: 'bash · 运行全量单测',
    startedAt: START,
    ...over,
  });

  test('挂到正在运行的同名 call 上，其余字段与对象引用不变', () => {
    const other = call('t1', 'read', 'done', { result: 'ok' });
    const target = call('t2', 'submit_verification', 'running');
    const after = call('t3', 'submit_verification', 'done', { success: true, result: '完成' });
    const calls = [other, target, after];
    const next = attachToolProgress(calls, evt());
    expect(next).not.toBeNull();
    const out = next as ToolCallLike[];
    expect(out).toHaveLength(3);
    // 不可变更新：原数组/原对象不被改写
    expect(calls[1].progress).toBeUndefined();
    expect(target.progress).toBeUndefined();
    // 非运行中、非同名调用保持原对象引用（避免无谓重渲染）
    expect(out[0]).toBe(other);
    expect(out[2]).toBe(after);
    expect(out[1]).not.toBe(target);
    expect(out[1].id).toBe('t2');
    expect(out[1].name).toBe('submit_verification');
    expect(out[1].status).toBe('running');
    expect(out[1].progress).toEqual({
      round: 2,
      step: 58,
      detail: 'bash · 运行全量单测',
      startedAt: START,
    });
  });

  test('后续事件覆盖旧进度（步数单调推进）', () => {
    const first = attachToolProgress([call('t1', 'submit_verification', 'running')], evt()) as ToolCallLike[];
    const second = attachToolProgress(first, evt({ round: 2, step: 59, detail: 'bash · 运行定向单测' })) as ToolCallLike[];
    expect(second[0].progress).toEqual({
      round: 2,
      step: 59,
      detail: 'bash · 运行定向单测',
      startedAt: START,
    });
    // 最新一版没带 round / detail 时，旧值不残留（进度对象整体替换）
    const third = attachToolProgress(second, evt({ round: undefined, detail: undefined, step: 60 })) as ToolCallLike[];
    expect(third[0].progress).toEqual({ step: 60, startedAt: START });
  });

  test('找不到运行中的同名 call（resync 重放 / 迟到事件）时返回 null，不新建卡片', () => {
    // 没有同名 call
    expect(attachToolProgress([call('t1', 'bash', 'running')], evt())).toBeNull();
    // 同名但已结束（验证结束后才到的迟到事件）
    expect(attachToolProgress([call('t1', 'submit_verification', 'done', { success: true })], evt())).toBeNull();
    expect(attachToolProgress([call('t1', 'submit_verification', 'error')], evt())).toBeNull();
    // 空列表 / 缺 name
    expect(attachToolProgress([], evt())).toBeNull();
    expect(attachToolProgress([call('t1', 'submit_verification', 'running')], evt({ name: undefined }))).toBeNull();
  });

  test('净化事件字段：非法 round/step 与非数值 startedAt 被丢弃，空进度事件被忽略', () => {
    const calls = [call('t1', 'submit_verification', 'running')];
    const cleaned = attachToolProgress(calls, {
      name: 'submit_verification',
      round: 0,
      step: -3,
      detail: '  ',
      startedAt: Number.NaN,
    });
    expect(cleaned).toBeNull(); // 没有任何有效字段 → 整个事件忽略
    const partial = attachToolProgress(calls, {
      name: 'submit_verification',
      round: 1.9,
      step: Number.NaN,
      detail: '  edit · 改一处文案  ',
      startedAt: START,
    }) as ToolCallLike[];
    expect(partial[0].progress).toEqual({ round: 1, detail: 'edit · 改一处文案', startedAt: START });
  });

  test('收尾：tool_call_end 的 patch 以 progress: null 覆盖，结束态不再显示进度', () => {
    // 复刻 useChatSession 的 tool_call_end 归约：{ ...t, ...patch }
    const running = attachToolProgress([call('t1', 'submit_verification', 'running')], evt()) as ToolCallLike[];
    expect(running[0].progress).toBeTruthy();
    const patch = {
      status: 'done' as const,
      success: true,
      result: '验证通过',
      durationMs: 780_000,
      progress: null,
    };
    const ended = running.map((t) => ({ ...t, ...patch }));
    expect(ended[0].progress).toBeNull();
    expect(ended[0].status).toBe('done');
    expect(ended[0].result).toBe('验证通过');
    // 结束后的迟到进度事件不会再挂上去
    expect(attachToolProgress(ended, evt())).toBeNull();
  });
});
