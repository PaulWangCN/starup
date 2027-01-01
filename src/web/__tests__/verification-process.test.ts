/**
 * 「验证过程」查看器前端纯逻辑契约测试（web/src/lib/verificationProcess.ts）。
 * 覆盖：review 运行 ↔ 验证结论产物配对（最新在前）、事件流转「过程条目」归约、工具参数/结果摘要。
 * 按运行时 require 加载，不写顶层 import。
 */
export {};

interface TaskRunLike {
  id: string;
  taskId: string;
  stepId: string | null;
  stageId: string;
  agentId: string;
  kind: 'plan' | 'step' | 'review';
  status: 'running' | 'completed' | 'failed' | 'stopped';
  sessionId: string | null;
  error: string | null;
  summary: string | null;
  startedAt: number;
  finishedAt: number | null;
}
interface ArtifactLike {
  id: string;
  createdAt: number;
  record: { round: number; passed: boolean; summary?: string; findings?: unknown[] } | null;
}
interface RoundLike<A = ArtifactLike> {
  run: TaskRunLike;
  artifact: A | null;
  round: number;
  outcome: 'running' | 'passed' | 'failed' | 'stopped';
}
interface EntryLike {
  kind: 'iteration' | 'tool' | 'text';
  key: string;
  [k: string]: unknown;
}
interface StateLike {
  entries: EntryLike[];
  iteration: number;
  runEnded: boolean;
  runStatus: string | null;
  truncated: boolean;
  eventCount: number;
  nextKey: number;
}
interface ProcessLib {
  buildReviewRounds<A extends ArtifactLike>(runs: TaskRunLike[], artifacts: A[]): RoundLike<A>[];
  reviewOutcomeLabel(outcome: string): string;
  compactLine(text: string | null | undefined, maxLen?: number): string;
  summarizeToolArgs(toolName: string | null | undefined, rawArgs: string | null | undefined, maxLen?: number): string;
  summarizeToolResult(text: string | null | undefined, maxLen?: number): string;
  formatToolDuration(ms: number | null | undefined): string;
  createVerificationProcessState(): StateLike;
  applyVerificationEvent(state: StateLike, evt: Record<string, unknown>): StateLike;
  buildEntriesFromMessages(messages: Array<Record<string, unknown>>, maxEntries?: number): EntryLike[];
}

const lib = require('../../../web/src/lib/verificationProcess') as ProcessLib;

const T = 1_700_000_000_000;

function run(over: Partial<TaskRunLike> = {}): TaskRunLike {
  return {
    id: 'run1',
    taskId: 'task1',
    stepId: null,
    stageId: 'review',
    agentId: 'agent-coordinator',
    kind: 'review',
    status: 'completed',
    sessionId: 'sess-review-1',
    error: null,
    summary: '通过',
    startedAt: T,
    finishedAt: T + 60_000,
    ...over,
  };
}

function artifact(id: string, createdAt: number, round: number, passed: boolean): ArtifactLike {
  return { id, createdAt, record: { round, passed, summary: passed ? 'ok' : '未通过', findings: [] } };
}

describe('验证轮次：buildReviewRounds 配对与排序', () => {
  test('review 运行按时间窗口与产物配对，最新在前；非 review 运行被忽略', () => {
    const runs: TaskRunLike[] = [
      run({ id: 'r1', sessionId: 's1', startedAt: T, finishedAt: T + 60_000 }),
      run({ id: 'p1', kind: 'step', sessionId: 's0', startedAt: T - 10_000, finishedAt: T - 1_000 }),
      run({ id: 'r2', sessionId: 's2', startedAt: T + 100_000, finishedAt: T + 160_000 }),
    ];
    const arts = [artifact('a1', T + 55_000, 1, false), artifact('a2', T + 155_000, 2, true)];
    const rounds = lib.buildReviewRounds(runs, arts);
    expect(rounds.map((r) => r.run.id)).toEqual(['r2', 'r1']);
    expect(rounds[0].artifact?.id).toBe('a2');
    expect(rounds[1].artifact?.id).toBe('a1');
    expect(rounds.map((r) => r.round)).toEqual([2, 1]);
    expect(rounds.map((r) => r.outcome)).toEqual(['passed', 'failed']);
    // 不修改入参
    expect(runs[0].id).toBe('r1');
  });

  test('未配到产物的运行：artifact 为 null，按状态给出 outcome，轮次回退到尝试序号', () => {
    const runs: TaskRunLike[] = [run({ id: 'r1', status: 'failed', startedAt: T, finishedAt: T + 5_000 })];
    const rounds = lib.buildReviewRounds(runs, []);
    expect(rounds[0].artifact).toBeNull();
    expect(rounds[0].outcome).toBe('failed');
    expect(rounds[0].round).toBe(1);
    const running = lib.buildReviewRounds([run({ id: 'r2', status: 'running', finishedAt: null })], [artifact('old', T - 999_999, 1, true)]);
    expect(running[0].outcome).toBe('running');
    expect(running[0].artifact).toBeNull();
  });

  test('运行中的 review 可配到运行期间产出的结论；每个产物只归属一轮', () => {
    const runs: TaskRunLike[] = [run({ id: 'r1', status: 'running', finishedAt: null, startedAt: T })];
    const arts = [artifact('a1', T + 5_000, 1, true)];
    const rounds = lib.buildReviewRounds(runs, arts);
    expect(rounds[0].artifact?.id).toBe('a1');
    // 运行中的轮次即使已落结论产物也仍显示「验证中」，结束后才按结论显示通过/未通过
    expect(rounds[0].outcome).toBe('running');
    const none = lib.buildReviewRounds([run({ id: 'r1', status: 'running', finishedAt: null, startedAt: T })], []);
    expect(none[0].outcome).toBe('running');
  });

  test('无 sessionId 的旧数据仍参与配对（artifact 有则结论可用），outcome 依 run 状态', () => {
    const runs: TaskRunLike[] = [
      run({ id: 'r1', sessionId: null, startedAt: T, finishedAt: T + 30_000 }),
      run({ id: 'r2', status: 'stopped', sessionId: null, startedAt: T + 60_000, finishedAt: T + 70_000 }),
    ];
    const rounds = lib.buildReviewRounds(runs, [artifact('a1', T + 25_000, 1, true)]);
    expect(rounds[1].run.sessionId).toBeNull();
    expect(rounds[1].artifact?.id).toBe('a1');
    expect(rounds[0].outcome).toBe('stopped');
    expect(lib.reviewOutcomeLabel('passed')).toBe('通过');
    expect(lib.reviewOutcomeLabel('failed')).toBe('未通过');
    expect(lib.reviewOutcomeLabel('running')).toBe('验证中');
    expect(lib.reviewOutcomeLabel('stopped')).toBe('已停止');
  });
});

describe('摘要格式化', () => {
  test('summarizeToolArgs：按工具挑关键参数，单行限长；非 JSON 退回原文', () => {
    expect(lib.summarizeToolArgs('bash', '{"command":"npm test","description":"跑单测"}')).toBe(
      'command: npm test · description: 跑单测',
    );
    expect(lib.summarizeToolArgs('read', '{"file_path":"src/a.ts","offset":10}')).toBe(
      'file_path: src/a.ts · offset: 10',
    );
    expect(lib.summarizeToolArgs('grep', '{"pattern":"foo","path":"src"}')).toBe('pattern: foo · path: src');
    expect(lib.summarizeToolArgs('submit_verification', '{"passed":true}')).toBe('{"passed":true}');
    expect(lib.summarizeToolArgs('bash', 'not-json\n  raw')).toBe('not-json raw');
    expect(lib.summarizeToolArgs('bash', '')).toBe('');
    expect(lib.summarizeToolArgs('bash', null)).toBe('');
    expect(lib.summarizeToolArgs('bash', JSON.stringify({ command: 'x'.repeat(300) }), 20)).toBe(
      'command: ' + 'x'.repeat(11) + '…',
    );
  });

  test('summarizeToolResult / compactLine 压平空白并限长', () => {
    expect(lib.compactLine('a\n\n b\t c  ')).toBe('a b c');
    expect(lib.compactLine('abcdef', 3)).toBe('abc…');
    expect(lib.compactLine(null)).toBe('');
    expect(lib.summarizeToolResult('  第一行\n第二行  ', 100)).toBe('第一行 第二行');
    expect(lib.summarizeToolResult(undefined)).toBe('');
  });

  test('formatToolDuration', () => {
    expect(lib.formatToolDuration(850)).toBe('850ms');
    expect(lib.formatToolDuration(12_340)).toBe('12.3s');
    expect(lib.formatToolDuration(125_000)).toBe('2m05s');
    expect(lib.formatToolDuration(null)).toBe('');
    expect(lib.formatToolDuration(Number.NaN)).toBe('');
  });
});

function feed(events: Array<Record<string, unknown>>): StateLike {
  return events.reduce((s, evt) => lib.applyVerificationEvent(s, evt), lib.createVerificationProcessState());
}

describe('验证过程事件流归约（applyVerificationEvent）', () => {
  test('迭代 + 文本流式增量 + assistant_message 收尾替换为完整文本', () => {
    const state = feed([
      { type: 'iteration', iteration: 1 },
      { type: 'text_delta', delta: '先看一下 ' },
      { type: 'text_delta', delta: '改动' },
    ]);
    const streaming = state.entries[1] as EntryLike;
    expect(state.entries[0]).toMatchObject({ kind: 'iteration', iteration: 1 });
    expect(streaming).toMatchObject({ kind: 'text', text: '先看一下 改动', streaming: true });
    const done = lib.applyVerificationEvent(state, {
      type: 'assistant_message',
      message: { content: '先看一下改动，然后运行测试。' },
    });
    expect(done.entries).toHaveLength(2);
    expect(done.entries[1]).toMatchObject({ kind: 'text', text: '先看一下改动，然后运行测试。', streaming: false });
    // 原始状态对象不被改写
    expect(streaming.text).toBe('先看一下 改动');
  });

  test('没有流式文本时 assistant_message 追加文本；空消息不产生条目', () => {
    const state = feed([
      { type: 'iteration', iteration: 1 },
      { type: 'assistant_message', message: { content: '  ' } },
      { type: 'assistant_message', message: { content: '完成复核' } },
    ]);
    expect(state.entries.filter((e) => e.kind === 'text')).toEqual([
      expect.objectContaining({ text: '完成复核', streaming: false }),
    ]);
    // 新迭代会先收尾上一段流式文本
    const next = lib.applyVerificationEvent(
      feed([{ type: 'text_delta', delta: '半截文本' }]),
      { type: 'iteration', iteration: 2 },
    );
    expect(next.entries[0]).toMatchObject({ kind: 'text', text: '半截文本', streaming: false });
    expect(next.entries[1]).toMatchObject({ kind: 'iteration', iteration: 2 });
  });

  test('工具调用：start 记录名称与参数摘要，end 按 id 补结果/报错/耗时', () => {
    const started = feed([
      { type: 'tool_call_start', toolCall: { id: 't1', name: 'bash', arguments: '{"command":"npx jest"}' } },
    ]);
    expect(started.entries[0]).toMatchObject({
      kind: 'tool',
      toolId: 't1',
      name: 'bash',
      argsSummary: 'command: npx jest',
      status: 'running',
      resultSummary: '',
      durationMs: null,
    });
    const ok = lib.applyVerificationEvent(started, {
      type: 'tool_call_end',
      id: 't1',
      name: 'bash',
      success: true,
      result: 'Tests: 12 passed\nTime: 3.2s',
      durationMs: 3200,
    });
    expect(ok.entries[0]).toMatchObject({
      status: 'done',
      resultSummary: 'Tests: 12 passed Time: 3.2s',
      durationMs: 3200,
      progress: null,
    });
    const err = lib.applyVerificationEvent(started, {
      type: 'tool_call_end',
      id: 't1',
      name: 'bash',
      success: false,
      error: '命令执行失败：退出码 1',
      result: '长输出',
      durationMs: 500,
    });
    expect(err.entries[0]).toMatchObject({ status: 'error', resultSummary: '命令执行失败：退出码 1' });
  });

  test('只有 tool_call_end（重放截断）也能补出已结束条目；无名无 id 忽略', () => {
    const state = feed([
      { type: 'tool_call_end', id: 't9', name: 'read', success: true, result: '文件内容', durationMs: 12 },
      { type: 'tool_call_end', success: true, result: '无主事件' },
    ]);
    expect(state.entries).toHaveLength(1);
    expect(state.entries[0]).toMatchObject({ kind: 'tool', name: 'read', status: 'done', argsSummary: '' });
    expect(state.eventCount).toBe(2);
  });

  test('tool_progress 挂到运行中的同名工具条目（已验证 submit_verification 标签）', () => {
    const state = feed([
      { type: 'tool_call_start', toolCall: { id: 'v1', name: 'submit_verification', arguments: '{}' } },
      { type: 'tool_progress', name: 'submit_verification', round: 2, step: 58, detail: 'bash · 运行全量单测', startedAt: T },
      { type: 'tool_progress', name: 'other', round: 2, detail: 'x' },
    ]);
    expect(state.entries[0]).toMatchObject({
      progress: { round: 2, step: 58, detail: 'bash · 运行全量单测', startedAt: T },
    });
    const ended = lib.applyVerificationEvent(state, {
      type: 'tool_call_end',
      id: 'v1',
      name: 'submit_verification',
      success: true,
      result: '已记录第 2 轮验证结论：通过。',
    });
    expect(ended.entries[0]).toMatchObject({ status: 'done', progress: null });
  });

  test('run_end / resync 标记收尾与截断；无关事件只累加 eventCount 且不新增条目', () => {
    const base = feed([{ type: 'text_delta', delta: '流式中' }]);
    const ended = lib.applyVerificationEvent(base, { type: 'run_end', status: 'completed' });
    expect(ended).toMatchObject({ runEnded: true, runStatus: 'completed' });
    expect(ended.entries[0]).toMatchObject({ kind: 'text', streaming: false });
    const audit = lib.applyVerificationEvent(base, { type: 'reasoning_delta', delta: 'xx' });
    expect(audit.entries).toHaveLength(1);
    expect(audit.eventCount).toBe(base.eventCount + 1);
    const resync = lib.applyVerificationEvent(base, { type: 'resync', seq: 100 });
    expect(resync).toMatchObject({ truncated: true, runEnded: true });
    // 非法事件原样返回
    expect(lib.applyVerificationEvent(base, null as unknown as Record<string, unknown>)).toBe(base);
  });

  test('迭代重置当前轮次；run_start 清零 iteration 计数', () => {
    const state = feed([
      { type: 'iteration', iteration: 1 },
      { type: 'iteration', iteration: 2 },
      { type: 'run_start' },
    ]);
    expect(state.iteration).toBe(0);
    expect(state.entries.filter((e) => e.kind === 'iteration')).toHaveLength(2);
  });
});

describe('验证过程持久化回退：会话消息 → 过程条目（buildEntriesFromMessages）', () => {
  const messages = [
    { id: 'm1', role: 'system', content: '验证工单：核对改动与验收标准', createdAt: T },
    {
      id: 'm2',
      role: 'assistant',
      content: '先看 diff 再跑测试',
      createdAt: T + 1,
      toolCalls: [
        {
          id: 'c1',
          name: 'bash',
          arguments: JSON.stringify({ command: 'git diff --stat', description: '查看改动' }),
          result: 'src/a.ts | 2 +',
          success: true,
          durationMs: 320,
        },
        {
          id: 'c2',
          name: 'bash',
          arguments: JSON.stringify({ command: 'npm test' }),
          result: 'FAIL 1 test',
          success: false,
          durationMs: 41000,
        },
      ],
    },
    { id: 'm3', role: 'assistant', content: '   ', createdAt: T + 2 },
    { id: 'm4', role: 'user', content: '忽略我', createdAt: T + 3 },
    {
      id: 'm5',
      role: 'assistant',
      content: '验证结论：通过',
      createdAt: T + 4,
      toolCalls: [{ id: 'c3', name: 'record_verification', arguments: '{"passed":true}' }],
    },
  ];

  test('只取 assistant 消息：文本 → text 条目，toolCalls → tool 条目（名/参数摘要/结果/失败态/耗时/顺序稳定）', () => {
    const entries = lib.buildEntriesFromMessages(messages);
    expect(entries.map((e) => e.kind)).toEqual(['text', 'tool', 'tool', 'text', 'tool']);
    expect(entries[0]).toMatchObject({ kind: 'text', text: '先看 diff 再跑测试', streaming: false });
    expect(entries[1]).toMatchObject({
      kind: 'tool',
      toolId: 'c1',
      name: 'bash',
      status: 'done',
      durationMs: 320,
    });
    expect(String(entries[1].argsSummary)).toContain('git diff --stat');
    expect(String(entries[1].resultSummary)).toContain('src/a.ts');
    expect(entries[2]).toMatchObject({ kind: 'tool', toolId: 'c2', name: 'bash', status: 'error', durationMs: 41000 });
    expect(String(entries[2].resultSummary)).toContain('FAIL 1 test');
    expect(entries[3]).toMatchObject({ kind: 'text', text: '验证结论：通过' });
    // success 缺失按已完成展示；没有可读参数时退回原文截断，耗时缺省 null
    expect(entries[4]).toMatchObject({
      kind: 'tool',
      toolId: 'c3',
      name: 'record_verification',
      status: 'done',
      durationMs: null,
    });
    expect(String(entries[4].argsSummary)).toContain('passed');
    // key 互不重复
    expect(new Set(entries.map((e) => e.key)).size).toBe(entries.length);
  });

  test('超过上限时保留最近的条目；空输入 / 非法输入返回空数组', () => {
    const capped = lib.buildEntriesFromMessages(messages, 2);
    expect(capped).toHaveLength(2);
    expect(capped[1]).toMatchObject({ kind: 'tool', toolId: 'c3' });
    expect(lib.buildEntriesFromMessages([])).toEqual([]);
    expect(lib.buildEntriesFromMessages(null as unknown as Array<Record<string, unknown>>)).toEqual([]);
  });
});
