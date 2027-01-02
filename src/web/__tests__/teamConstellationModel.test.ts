/**
 * 团队视图模型测试：验证 classifyEvent 归类与方向、describeSignal / describeSignalBrief 文案、
 * statusMeta 映射，以及 latestSignalByWorker / latestSignalFor 的取最新逻辑。
 * 被测模块在前端目录（web/src/components/task/teamConstellationModel.ts），按运行时 require 加载，不写顶层 import。
 */
type WorkerStatus = 'queued' | 'running' | 'idle' | 'reported' | 'merged' | 'stopped' | 'failed';

interface WorkerLike {
  id: string;
  name: string;
  role?: string;
  status?: WorkerStatus;
}

interface EventLike {
  id: string;
  title: string;
  status: string;
  startedAt: number;
  endedAt?: number | null;
  payload: Record<string, unknown> | null;
}

interface SignalLike {
  id: string;
  workerId: string;
  workerName: string;
  kind: 'dispatch' | 'message' | 'report' | 'merge' | 'failure' | 'stop';
  direction: 'to_worker' | 'to_controller';
  label: string;
  at: number;
}

interface StatusMetaLike {
  label: string;
  tone: 'running' | 'queued' | 'idle' | 'reported' | 'merged' | 'stopped' | 'failed';
}

interface MetricsLike {
  tokens?: number;
  model?: string | null;
  toolCallsDone?: number;
  toolCallsTotal?: number;
  activity?: number[];
}

interface MetricsViewLike {
  bars: number[];
  hasActivity: boolean;
  toolText: string;
  toolTitle: string;
  toolHasData: boolean;
  tokensText: string;
  tokensTitle: string;
  tokensHasData: boolean;
  modelText: string;
  modelTitle: string;
  modelHasData: boolean;
  hasMetrics: boolean;
}

interface ModelModule {
  STATUS_META: Record<string, StatusMetaLike>;
  statusMeta(status: string): StatusMetaLike;
  classifyEvent(event: EventLike, workers: WorkerLike[]): SignalLike | null;
  describeSignal(signal: SignalLike): string;
  describeSignalBrief(signal: SignalLike): string;
  latestSignalByWorker(events: EventLike[], workers: WorkerLike[]): Map<string, SignalLike>;
  latestSignalFor(events: EventLike[], workers: WorkerLike[], workerId: string): SignalLike | null;
  SPARKLINE_BUCKETS: number;
  normalizeActivity(raw: unknown): number[];
  sparklineHeights(activity: unknown): number[];
  formatCompactTokens(n: number): string;
  buildWorkerMetricsView(metrics?: MetricsLike | null): MetricsViewLike;
  computeLayout?: unknown;
  clipLinkEndpoints?: unknown;
  borderPointTowards?: unknown;
  CORNER_RADIUS_PX?: unknown;
  BEAM_LIFETIME_MS?: unknown;
  RECENT_REPLAY_MS?: unknown;
}

const model = require('../../../web/src/components/task/teamConstellationModel') as ModelModule;
const {
  STATUS_META, statusMeta, classifyEvent, describeSignal, describeSignalBrief,
  latestSignalByWorker, latestSignalFor,
  SPARKLINE_BUCKETS, normalizeActivity, sparklineHeights, formatCompactTokens, buildWorkerMetricsView,
} = model;

function worker(id: string, name: string, status: WorkerStatus = 'running'): WorkerLike {
  return { id, name, role: '实现', status };
}

function event(id: string, overrides: Partial<EventLike> = {}): EventLike {
  return {
    id,
    title: '',
    status: 'info',
    startedAt: 1000,
    endedAt: null,
    payload: {},
    ...overrides,
  };
}

const WORKERS: WorkerLike[] = [
  worker('w1', '实现-折叠组件'),
  worker('w2', '实现-测试'),
];

describe('statusMeta / STATUS_META', () => {
  test.each([
    ['queued', '排队中', 'queued'],
    ['running', '执行中', 'running'],
    ['idle', '空闲', 'idle'],
    ['reported', '已汇报', 'reported'],
    ['merged', '已合并', 'merged'],
    ['stopped', '已停止', 'stopped'],
    ['failed', '失败', 'failed'],
  ])('%s → %s / %s', (status, label, tone) => {
    expect(statusMeta(status)).toEqual({ label, tone });
    expect(STATUS_META[status]).toEqual({ label, tone });
  });

  test('未知状态回退：保留原状态名且 tone 为 queued', () => {
    expect(statusMeta('paused')).toEqual({ label: 'paused', tone: 'queued' });
    expect(statusMeta('')).toEqual({ label: '未知', tone: 'queued' });
  });
});

describe('classifyEvent：按 payload kind / interaction 归类与方向', () => {
  const base = { workerId: 'w1' };

  test('worker_dispatch → dispatch / to_worker', () => {
    const signal = classifyEvent(
      event('e1', { payload: { ...base, kind: 'worker_dispatch' }, startedAt: 1234 }),
      WORKERS,
    );
    expect(signal).toEqual({
      id: 'e1',
      workerId: 'w1',
      workerName: '实现-折叠组件',
      kind: 'dispatch',
      direction: 'to_worker',
      label: '派发任务',
      at: 1234,
    });
  });

  test.each([
    ['worker_message', undefined, 'message', 'to_worker'],
    [undefined, 'message', 'message', 'to_worker'],
    [undefined, 'report', 'report', 'to_controller'],
    ['worker_merged', undefined, 'merge', 'to_controller'],
    [undefined, 'merge', 'merge', 'to_controller'],
    ['worker_merge_conflict', undefined, 'failure', 'to_controller'],
    ['worker_start_failed', undefined, 'failure', 'to_controller'],
    [undefined, 'merge_conflict', 'failure', 'to_controller'],
    [undefined, 'start_failed', 'failure', 'to_controller'],
    [undefined, 'failure', 'failure', 'to_controller'],
    [undefined, 'stop', 'stop', 'to_controller'],
  ])('kind=%s interaction=%s → %s / %s', (kind, interaction, expectedKind, direction) => {
    const payload: Record<string, unknown> = { ...base };
    if (kind) payload.kind = kind;
    if (interaction) payload.interaction = interaction;
    const signal = classifyEvent(event('e2', { payload }), WORKERS);
    expect(signal).not.toBeNull();
    expect(signal!.workerId).toBe('w1');
    expect(signal!.kind).toBe(expectedKind);
    expect(signal!.direction).toBe(direction);
  });

  test('payload.direction 覆盖默认方向', () => {
    const toController = classifyEvent(
      event('e3', { payload: { ...base, kind: 'worker_message', direction: 'worker_to_controller' } }),
      WORKERS,
    );
    expect(toController!.direction).toBe('to_controller');
    const toWorker = classifyEvent(
      event('e4', { payload: { ...base, interaction: 'merge', direction: 'controller_to_worker' } }),
      WORKERS,
    );
    expect(toWorker!.direction).toBe('to_worker');
    const bogus = classifyEvent(
      event('e5', { payload: { ...base, interaction: 'report', direction: 'sideways' } }),
      WORKERS,
    );
    expect(bogus!.direction).toBe('to_controller');
  });

  test('worker_event 按 event.status 归类，其余状态返回 null', () => {
    const kindOf = (status: string) =>
      classifyEvent(event('e6', { payload: { ...base, kind: 'worker_event' }, status }), WORKERS)?.kind ?? null;
    expect(kindOf('failed')).toBe('failure');
    expect(kindOf('stopped')).toBe('stop');
    expect(kindOf('done')).toBe('report');
    expect(kindOf('running')).toBeNull();
    expect(kindOf('waiting')).toBeNull();
  });

  test('label 与 at 取值（startedAt 优先，回退 endedAt / 0）', () => {
    const merged = classifyEvent(
      event('e7', { payload: { ...base, interaction: 'merge' }, startedAt: 0, endedAt: 999 }),
      WORKERS,
    );
    expect(merged!.label).toBe('合并成果');
    expect(merged!.at).toBe(999);
    const report = classifyEvent(
      event('e8', { payload: { ...base, interaction: 'report' }, startedAt: 0, endedAt: null }),
      WORKERS,
    );
    expect(report!.label).toBe('完成汇报');
    expect(report!.at).toBe(0);
  });
});

describe('classifyEvent：按标题与名称匹配子代理', () => {
  test('标题派发 / 发送消息 / 已合并 / 失败 / 停止 / 完成汇报', () => {
    const w = [worker('w9', '实现-Alpha')];
    const cases: Array<[string, string, string]> = [
      ['派发子代理：实现-Alpha', 'dispatch', 'to_worker'],
      ['向子代理发送消息：实现-Alpha', 'message', 'to_worker'],
      ['已合并子代理：实现-Alpha', 'merge', 'to_controller'],
      ['启动失败：实现-Alpha', 'failure', 'to_controller'],
      ['运行失败：实现-Alpha', 'failure', 'to_controller'],
      ['合并子代理失败：实现-Alpha', 'failure', 'to_controller'],
      ['子代理已停止：实现-Alpha', 'stop', 'to_controller'],
      ['子代理实现-Alpha完成并汇报', 'report', 'to_controller'],
      ['子代理实现-Alpha已完成', 'report', 'to_controller'],
    ];
    for (const [title, kind, direction] of cases) {
      const signal = classifyEvent(event('ex', { title }), w);
      expect(signal).not.toBeNull();
      expect(signal!.workerId).toBe('w9');
      expect(signal!.kind).toBe(kind);
      expect(signal!.direction).toBe(direction);
    }
  });

  test('按 payload.workerName / payload.name 匹配', () => {
    expect(classifyEvent(
      event('e10', { title: '派发子代理', payload: { workerName: '实现-测试', interaction: 'dispatch' } }),
      WORKERS,
    )!.workerId).toBe('w2');
    expect(classifyEvent(
      event('e11', { title: '派发子代理', payload: { name: '实现-折叠组件', interaction: 'dispatch' } }),
      WORKERS,
    )!.workerId).toBe('w1');
  });

  test('无法匹配子代理或无法识别意图时返回 null', () => {
    expect(classifyEvent(event('e12', { title: '派发子代理', payload: { workerId: 'nope' } }), WORKERS)).toBeNull();
    expect(classifyEvent(event('e13', { title: '普通事件', payload: { workerId: 'w1' } }), WORKERS)).toBeNull();
    expect(classifyEvent(event('e14', { title: '派发子代理', payload: null }), WORKERS)).toBeNull();
  });
});

describe('describeSignal 文案', () => {
  function signal(kind: SignalLike['kind']): SignalLike {
    return {
      id: 's', workerId: 'w1', workerName: '实现-折叠组件', kind,
      direction: kind === 'dispatch' || kind === 'message' ? 'to_worker' : 'to_controller',
      label: '', at: 1,
    };
  }

  test.each([
    ['dispatch', '总控向子代理「实现-折叠组件」派发任务'],
    ['message', '总控向子代理「实现-折叠组件」发送消息'],
    ['report', '子代理「实现-折叠组件」向总控完成汇报'],
    ['merge', '子代理「实现-折叠组件」向总控回传并合并成果'],
    ['failure', '子代理「实现-折叠组件」向总控报告执行失败'],
    ['stop', '子代理「实现-折叠组件」已停止'],
  ] as Array<[SignalLike['kind'], string]>)('%s', (kind, expected) => {
    expect(describeSignal(signal(kind))).toBe(expected);
  });

  test('describeSignalBrief 省略重复的名称', () => {
    expect(describeSignalBrief(signal('dispatch'))).toBe('总控派发任务');
    expect(describeSignalBrief(signal('message'))).toBe('总控发送消息');
    expect(describeSignalBrief(signal('report'))).toBe('向总控完成汇报');
    expect(describeSignalBrief(signal('merge'))).toBe('向总控回传并合并成果');
    expect(describeSignalBrief(signal('failure'))).toBe('向总控报告执行失败');
    expect(describeSignalBrief(signal('stop'))).toBe('已停止');
  });
});

describe('latestSignalByWorker / latestSignalFor', () => {
  const events: EventLike[] = [
    event('e1', { startedAt: 100, payload: { workerId: 'w1', interaction: 'dispatch' } }),
    event('e2', { startedAt: 200, payload: { workerId: 'w2', interaction: 'dispatch' } }),
    event('e3', { startedAt: 300, payload: { workerId: 'w1', interaction: 'report' } }),
    event('e4', { startedAt: 150, payload: { workerId: 'w1', interaction: 'message' } }),
    event('e5', { startedAt: 400, payload: { workerId: 'unknown', interaction: 'report' } }),
    event('e6', { startedAt: 500, title: '无关事件', payload: { workerId: 'w2' } }),
  ];

  test('为每个子代理取时间戳最大的一条', () => {
    const map = latestSignalByWorker(events, WORKERS);
    expect([...map.keys()].sort()).toEqual(['w1', 'w2']);
    expect(map.get('w1')!.id).toBe('e3');
    expect(map.get('w1')!.kind).toBe('report');
    expect(map.get('w2')!.id).toBe('e2');
  });

  test('时间戳相同时后出现的事件胜出', () => {
    const same = [
      event('a', { startedAt: 50, payload: { workerId: 'w1', interaction: 'dispatch' } }),
      event('b', { startedAt: 50, payload: { workerId: 'w1', interaction: 'report' } }),
    ];
    expect(latestSignalByWorker(same, WORKERS).get('w1')!.id).toBe('b');
    expect(latestSignalFor(same, WORKERS, 'w1')!.id).toBe('b');
  });

  test('latestSignalFor 只返回指定子代理的最新信号，无匹配时返回 null', () => {
    expect(latestSignalFor(events, WORKERS, 'w1')!.id).toBe('e3');
    expect(latestSignalFor(events, WORKERS, 'w2')!.id).toBe('e2');
    expect(latestSignalFor(events, WORKERS, 'w9')).toBeNull();
    expect(latestSignalFor([], WORKERS, 'w1')).toBeNull();
  });

  test('空事件列表返回空 Map', () => {
    expect(latestSignalByWorker([], WORKERS).size).toBe(0);
  });
});

describe('星图几何导出已移除', () => {
  test('模型不再导出布局/连线相关符号', () => {
    expect(model.computeLayout).toBeUndefined();
    expect(model.clipLinkEndpoints).toBeUndefined();
    expect(model.borderPointTowards).toBeUndefined();
    expect(model.CORNER_RADIUS_PX).toBeUndefined();
    expect(model.BEAM_LIFETIME_MS).toBeUndefined();
    expect(model.RECENT_REPLAY_MS).toBeUndefined();
  });
});

describe('normalizeActivity / sparklineHeights', () => {
  test('恒定返回 24 个桶；缺失或非数组按全 0 处理', () => {
    expect(SPARKLINE_BUCKETS).toBe(24);
    for (const raw of [undefined, null, 0, 'x', {}]) {
      const buckets = normalizeActivity(raw);
      expect(buckets).toHaveLength(24);
      expect(buckets.every((value) => value === 0)).toBe(true);
    }
  });

  test('短数组补 0、长数组截断，非法项（NaN / 负数 / 非数字）归 0', () => {
    const short = normalizeActivity([1, 2, -3, Number.NaN, '4', 5]);
    expect(short).toHaveLength(24);
    expect(short.slice(0, 6)).toEqual([1, 2, 0, 0, 0, 5]);
    expect(short.slice(6).every((value) => value === 0)).toBe(true);

    const long = normalizeActivity(Array.from({ length: 30 }, (_, i) => i + 1));
    expect(long).toHaveLength(24);
    expect(long[0]).toBe(1);
    expect(long[23]).toBe(24);
  });

  test('高度按相对最大值归一；全 0 返回全 0', () => {
    const heights = sparklineHeights([0, 4, 2, 8, 0]);
    expect(heights).toHaveLength(24);
    expect(heights.slice(0, 5)).toEqual([0, 0.5, 0.25, 1, 0]);
    expect(heights.every((value) => value >= 0 && value <= 1)).toBe(true);

    const flat = sparklineHeights([0, 0, 0]);
    expect(flat).toHaveLength(24);
    expect(flat.every((value) => value === 0)).toBe(true);
    expect(sparklineHeights(undefined).every((value) => value === 0)).toBe(true);
  });
});

describe('formatCompactTokens', () => {
  test.each([
    [0, '0'],
    [-5, '0'],
    [Number.NaN, '0'],
    [999, '999'],
    [1000, '1k'],
    [1234, '1.2k'],
    [12_000, '12k'],
    [129_000, '129k'],
    [999_999, '1M'],
    [1_000_000, '1M'],
    [1_200_000, '1.2M'],
    [12_500_000, '12.5M'],
    [129_000_000, '129M'],
    [999_500_000, '1B'],
    [1_200_000_000, '1.2B'],
  ])('%s → %s', (n, expected) => {
    expect(formatCompactTokens(n)).toBe(expected);
  });

  test('四舍五入进位到 1000 时升到上一个单位', () => {
    expect(formatCompactTokens(999_600)).toBe('1M');
    expect(formatCompactTokens(999_999_999)).toBe('1B');
  });
});

describe('buildWorkerMetricsView', () => {
  test('metrics 缺失时给出占位（24 根 0 高竖条 + —），不抛出', () => {
    for (const missing of [undefined, null]) {
      const view = buildWorkerMetricsView(missing);
      expect(view.bars).toHaveLength(24);
      expect(view.bars.every((value) => value === 0)).toBe(true);
      expect(view.hasActivity).toBe(false);
      expect(view.toolText).toBe('—');
      expect(view.toolHasData).toBe(false);
      expect(view.toolTitle).toBe('工具调用数据暂缺');
      expect(view.tokensText).toBe('—');
      expect(view.tokensHasData).toBe(false);
      expect(view.tokensTitle).toBe('tokens 数据暂缺');
      expect(view.modelText).toBe('—');
      expect(view.modelHasData).toBe(false);
      expect(view.modelTitle).toBe('模型信息暂缺');
      expect(view.hasMetrics).toBe(false);
    }
  });

  test('完整 metrics：归一化 sparkline、完成度 N/M、紧凑 tokens 与模型名', () => {
    const view = buildWorkerMetricsView({
      tokens: 129_000,
      model: 'gpt-5-codex',
      toolCallsDone: 12,
      toolCallsTotal: 15,
      activity: [0, 2, 4, 0, 8],
    });
    expect(view.bars).toHaveLength(24);
    expect(view.bars.slice(0, 5)).toEqual([0, 0.25, 0.5, 0, 1]);
    expect(view.hasActivity).toBe(true);
    expect(view.toolText).toBe('12/15');
    expect(view.toolTitle).toBe('工具调用 12/15');
    expect(view.toolHasData).toBe(true);
    expect(view.tokensText).toBe('129k');
    expect(view.tokensTitle).toBe('129,000 tokens');
    expect(view.tokensHasData).toBe(true);
    expect(view.modelText).toBe('gpt-5-codex');
    expect(view.modelTitle).toBe('模型 gpt-5-codex');
    expect(view.modelHasData).toBe(true);
    expect(view.hasMetrics).toBe(true);
  });

  test('部分字段缺失或非法时只对缺失项降级为 —', () => {
    const view = buildWorkerMetricsView({
      tokens: undefined,
      model: '   ',
      toolCallsDone: 3,
      activity: [1, 1],
    });
    expect(view.toolText).toBe('—');
    expect(view.tokensText).toBe('—');
    expect(view.modelText).toBe('—');
    expect(view.bars.slice(0, 2)).toEqual([1, 1]);
    expect(view.hasActivity).toBe(true);
    expect(view.hasMetrics).toBe(true);
  });

  test('tokens 为 0 视为有效数据；全 0 活动判为无活动', () => {
    const view = buildWorkerMetricsView({
      tokens: 0,
      model: 'deepseek-chat',
      toolCallsDone: 0,
      toolCallsTotal: 0,
      activity: new Array(24).fill(0),
    });
    expect(view.tokensText).toBe('0');
    expect(view.tokensTitle).toBe('0 tokens');
    expect(view.tokensHasData).toBe(true);
    expect(view.toolText).toBe('0/0');
    expect(view.hasActivity).toBe(false);
    expect(view.bars.every((value) => value === 0)).toBe(true);
    expect(view.modelText).toBe('deepseek-chat');
  });
});

// 被测模块按运行时 require 加载（见文件头），这里只加空导出让本文件成为模块：
// 否则顶层辅助函数 `event` 会与全局 `event` 声明冲突，tsc / ts-jest 报 TS2300、TS2349。
export {};
