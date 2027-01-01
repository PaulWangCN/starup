/**
 * 子代理只读派生指标（src/web/workerMetrics.ts）测试。
 * 覆盖：正常有数据（tokens / model / toolCalls / activity 形状）、sessionId 为 null、无用量行，
 * 以及用最小替身数据源验证 24 桶精确分桶与区间裁剪。
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { WebStore, type StoredUsage } from '../store';
import { buildWorkerMetrics, WORKER_ACTIVITY_BUCKETS, type WorkerMetricsInput, type WorkerMetricsSource } from '../workerMetrics';
import type { UiMessage, UiToolCall } from '../../shared/apiTypes';

function usageRow(overrides: Partial<StoredUsage> = {}): StoredUsage {
  return {
    id: 'u-' + Math.random().toString(36).slice(2),
    sessionId: 'worker-sess',
    runId: 'run-1',
    taskId: 'task-1',
    agentId: 'agent-worker',
    configId: 'cfg-1',
    provider: 'deepseek',
    model: 'deepseek-chat',
    protocol: 'openai',
    promptTokens: 1000,
    completionTokens: 500,
    totalTokens: 1500,
    cachedTokens: 0,
    reasoningTokens: 0,
    costUsd: 0.01,
    priced: true,
    source: 'worker',
    createdAt: 1_000_000,
    ...overrides,
  };
}

function worker(overrides: Partial<WorkerMetricsInput> = {}): WorkerMetricsInput {
  return {
    sessionId: 'worker-sess',
    status: 'merged',
    createdAt: 999_000,
    updatedAt: 1_100_000,
    mergedAt: 1_100_000,
    ...overrides,
  };
}

function zeros(): number[] {
  return new Array<number>(WORKER_ACTIVITY_BUCKETS).fill(0);
}

describe('workerMetrics.buildWorkerMetrics', () => {
  let tmpDir = '';
  let store: WebStore;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(process.env.STARUP_TEST_TMP || os.tmpdir(), 'starup-worker-metrics-'));
    store = new WebStore(path.join(tmpDir, 'data'));
  });

  afterEach(() => {
    try {
      store.close();
    } catch {
      /* ignore */
    }
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  });

  test('正常有数据：tokens 求和 + 最近模型 + 工具调用完成度 + activity 形状', () => {
    const sid = 'worker-sess';
    const base = Date.now() - 10_000;
    store.insertUsage(usageRow({ sessionId: sid, model: 'model-a', promptTokens: 1000, completionTokens: 500, totalTokens: 1500, createdAt: base }));
    store.insertUsage(usageRow({ sessionId: sid, model: 'model-b', promptTokens: 200, completionTokens: 100, totalTokens: 300, createdAt: base + 2000 }));
    store.insertUsage(usageRow({ sessionId: sid, model: 'model-b', promptTokens: 400, completionTokens: 100, totalTokens: 500, createdAt: base + 4000 }));
    // 另一个会话的用量不应被计入
    store.insertUsage(usageRow({ sessionId: 'other-sess', model: 'other-model', totalTokens: 9999, createdAt: base + 3000 }));

    const m1 = store.addMessage(sid, {
      role: 'assistant',
      content: '先读文件',
      toolCalls: [
        { id: 'c1', name: 'read', arguments: '{"file_path":"a.ts"}', result: '内容', success: true },
        { id: 'c2', name: 'bash', arguments: '{"command":"ls"}', result: null, success: null },
      ],
    });
    const m2 = store.addMessage(sid, {
      role: 'assistant',
      content: '再写文件',
      toolCalls: [
        { id: 'c3', name: 'write', arguments: '{"file_path":"b.ts"}', result: '', success: true },
        { id: 'c4', name: 'bash', arguments: '{"command":"false"}', result: '失败信息', success: false },
        { id: 'c5', name: 'edit', arguments: '{}' } as UiToolCall,
      ],
    });
    const end = m2.createdAt + 1000;
    const createdAt = base - 1000;
    const metrics = buildWorkerMetrics(
      store,
      worker({ createdAt, updatedAt: end, mergedAt: end })
    );

    expect(metrics.tokens).toBe(2300);
    expect(metrics.model).toBe('model-b');
    expect(metrics.toolCallsDone).toBe(3);
    expect(metrics.toolCallsTotal).toBe(5);
    expect(metrics.activity).toHaveLength(24);
    // 3 条用量行 + 2 条消息都落在 [createdAt, mergedAt] 内
    expect(metrics.activity.reduce((a, b) => a + b, 0)).toBe(5);
  });

  test('running worker 的区间终点取 now', () => {
    const sid = 'worker-running';
    const msg = store.addMessage(sid, { role: 'assistant', content: '进行中' });
    const metrics = buildWorkerMetrics(
      store,
      worker({ sessionId: sid, status: 'running', createdAt: msg.createdAt - 3000, updatedAt: 0, mergedAt: null }),
      msg.createdAt + 3000
    );
    expect(metrics.activity).toHaveLength(24);
    expect(metrics.activity.reduce((a, b) => a + b, 0)).toBe(1);
    // 区间 [t-3000, t+3000]，消息恰在中点 → 第 12 桶
    expect(metrics.activity[12]).toBe(1);
  });

  test('sessionId 为 null：返回全 0 / null / 24 个 0', () => {
    const metrics = buildWorkerMetrics(store, worker({ sessionId: null, status: 'queued', mergedAt: null }), 2_000_000);
    expect(metrics).toEqual({ tokens: 0, model: null, toolCallsDone: 0, toolCallsTotal: 0, activity: zeros() });
  });

  test('无用量行：tokens 0 / model null，工具调用与 activity 仍来自消息', () => {
    const sid = 'worker-no-usage';
    const msg = store.addMessage(sid, {
      role: 'assistant',
      content: '只跑了工具',
      toolCalls: [
        { id: 'c1', name: 'read', arguments: '{}', result: 'ok', success: true },
        { id: 'c2', name: 'glob', arguments: '{}', result: null, success: null },
      ],
    });
    const metrics = buildWorkerMetrics(
      store,
      worker({ sessionId: sid, createdAt: msg.createdAt - 1000, updatedAt: msg.createdAt + 1000, mergedAt: msg.createdAt + 1000 })
    );
    expect(metrics.tokens).toBe(0);
    expect(metrics.model).toBeNull();
    expect(metrics.toolCallsDone).toBe(1);
    expect(metrics.toolCallsTotal).toBe(2);
    expect(metrics.activity).toHaveLength(24);
    expect(metrics.activity.reduce((a, b) => a + b, 0)).toBe(1);
  });

  test('会话完全无数据：返回零值形状', () => {
    const metrics = buildWorkerMetrics(store, worker({ sessionId: 'worker-empty', createdAt: 1_000, updatedAt: 2_000, mergedAt: 2_000 }));
    expect(metrics).toEqual({ tokens: 0, model: null, toolCallsDone: 0, toolCallsTotal: 0, activity: zeros() });
  });
});

describe('workerMetrics 24 桶分桶（最小数据源替身）', () => {
  function fakeMsg(createdAt: number, toolCalls?: UiToolCall[]): UiMessage {
    return { id: `m-${createdAt}`, role: 'assistant', content: '', createdAt, toolCalls } as UiMessage;
  }

  test('区间 [createdAt, mergedAt] 等分 24 桶，区间外事件被裁剪', () => {
    const usage: StoredUsage[] = [
      usageRow({ createdAt: 999, totalTokens: 10 }), // < start，排除
      usageRow({ createdAt: 1000, totalTokens: 10 }), // bucket 0
      usageRow({ createdAt: 1099, totalTokens: 10 }), // bucket 0
      usageRow({ createdAt: 1100, totalTokens: 10 }), // bucket 1
      usageRow({ createdAt: 3400, totalTokens: 10 }), // === end → bucket 23
      usageRow({ createdAt: 3401, totalTokens: 10 }), // > end，排除
    ];
    const messages: UiMessage[] = [
      fakeMsg(2200), // bucket 12
      fakeMsg(3399), // bucket 23
      fakeMsg(3500), // > end，排除（但其工具调用仍计入 toolCalls）
      fakeMsg(2000, [{ id: 'c1', name: 'read', arguments: '{}', result: 'ok', success: true }]),
    ];
    const source: WorkerMetricsSource = {
      listUsageBySession: () => usage,
      listMessages: () => messages,
    };
    const metrics = buildWorkerMetrics(
      source,
      worker({ sessionId: 's', createdAt: 1000, updatedAt: 3400, mergedAt: 3400 })
    );
    const expected = zeros();
    expected[0] = 2;
    expected[1] = 1;
    expected[10] = 1; // 带工具调用的消息（createdAt 2000）
    expected[12] = 1;
    expected[23] = 2;
    expect(metrics.activity).toEqual(expected);
    expect(metrics.tokens).toBe(60);
    expect(metrics.model).toBe('deepseek-chat');
    expect(metrics.toolCallsTotal).toBe(1);
    expect(metrics.toolCallsDone).toBe(1);
  });

  test('最近模型取最后一条非空 model；totalTokens 缺失时退回 输入 + 输出', () => {
    const usage: StoredUsage[] = [
      usageRow({ createdAt: 1000, model: 'first', promptTokens: 100, completionTokens: 50, totalTokens: 150 }),
      usageRow({ createdAt: 1100, model: '  ', promptTokens: 10, completionTokens: 5, totalTokens: 0 }),
    ];
    const source: WorkerMetricsSource = {
      listUsageBySession: () => usage,
      listMessages: () => [],
    };
    const metrics = buildWorkerMetrics(
      source,
      worker({ sessionId: 's', status: 'reported', createdAt: 1000, updatedAt: 1200, mergedAt: null })
    );
    expect(metrics.model).toBe('first');
    expect(metrics.tokens).toBe(165);
    // 区间 [1000, 1200]（reported 用 updatedAt），两条用量分别落在第 0 / 12 桶
    expect(metrics.activity[0]).toBe(1);
    expect(metrics.activity[12]).toBe(1);
    expect(metrics.activity.reduce((a, b) => a + b, 0)).toBe(2);
  });
});
