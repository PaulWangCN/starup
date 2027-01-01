/**
 * 任务计时起点（前端纯逻辑）契约测试：
 * - resolveTaskStartMs：优先 startedAt，缺失回退 createdAt，startedAt < createdAt 被 clamp，非法/全缺返回 null；
 * - taskElapsedMs：进行中/待验收算到 now，已完成/已取消停在验收/状态切换时刻；起点用 startedAt；
 *   绝不产生负数或 NaN（非法输入返回 null，不出现「—」以外的错误值）。
 */
export {};

interface TaskElapsedModule {
  resolveTaskStartMs(task: { createdAt?: number | null; startedAt?: number | null }): number | null;
  taskElapsedMs(
    task: {
      createdAt: number;
      startedAt?: number | null;
      acceptedAt: number | null;
      statusChangedAt: number | null;
      updatedAt: number;
    },
    phase: 'clarifying' | 'developing' | 'awaiting_acceptance' | 'done' | 'cancelled',
    now?: number
  ): number | null;
}

const { resolveTaskStartMs, taskElapsedMs } = require('../../../web/src/lib/taskStatusText') as TaskElapsedModule;

const MIN = 60_000;
const HOUR = 60 * MIN;
const CREATED = 1_700_000_000_000;

function task(over: Partial<Parameters<TaskElapsedModule['taskElapsedMs']>[0]> = {}) {
  return {
    createdAt: CREATED,
    acceptedAt: null,
    statusChangedAt: null,
    updatedAt: CREATED,
    ...over,
  };
}

describe('resolveTaskStartMs：计时起点', () => {
  test('优先 startedAt（真正开工时刻）', () => {
    expect(resolveTaskStartMs({ createdAt: CREATED, startedAt: CREATED + 8 * HOUR })).toBe(CREATED + 8 * HOUR);
  });

  test('无 startedAt（缺失 / null）回退 createdAt', () => {
    expect(resolveTaskStartMs({ createdAt: CREATED })).toBe(CREATED);
    expect(resolveTaskStartMs({ createdAt: CREATED, startedAt: null })).toBe(CREATED);
  });

  test('startedAt 早于 createdAt 时 clamp 到 createdAt', () => {
    expect(resolveTaskStartMs({ createdAt: CREATED, startedAt: CREATED - 5 * MIN })).toBe(CREATED);
  });

  test('非法 startedAt（NaN / 0 / 负数 / Infinity）回退 createdAt', () => {
    for (const bad of [Number.NaN, 0, -1, Number.POSITIVE_INFINITY]) {
      expect(resolveTaskStartMs({ createdAt: CREATED, startedAt: bad })).toBe(CREATED);
    }
  });

  test('createdAt 不可用但 startedAt 合法时用 startedAt；都不可用返回 null', () => {
    expect(resolveTaskStartMs({ createdAt: 0, startedAt: CREATED })).toBe(CREATED);
    expect(resolveTaskStartMs({ createdAt: null, startedAt: CREATED })).toBe(CREATED);
    expect(resolveTaskStartMs({})).toBeNull();
    expect(resolveTaskStartMs({ createdAt: Number.NaN, startedAt: null })).toBeNull();
  });
});

describe('taskElapsedMs：任务总时长', () => {
  test('进行中 / 待验收：从 startedAt 算到 now（不把创建后的等待算进去）', () => {
    const startedAt = CREATED + 8 * HOUR + 54 * MIN;
    const now = startedAt + 10 * MIN;
    expect(taskElapsedMs(task({ startedAt }), 'developing', now)).toBe(10 * MIN);
    expect(taskElapsedMs(task({ startedAt }), 'awaiting_acceptance', now)).toBe(10 * MIN);
  });

  test('无 startedAt 回退 createdAt', () => {
    const now = CREATED + 30 * MIN;
    expect(taskElapsedMs(task({ startedAt: null }), 'developing', now)).toBe(30 * MIN);
    expect(taskElapsedMs(task(), 'developing', now)).toBe(30 * MIN);
  });

  test('startedAt < createdAt 被 clamp：不会比创建至今更长', () => {
    const now = CREATED + 5 * MIN;
    expect(taskElapsedMs(task({ startedAt: CREATED - 2 * HOUR }), 'developing', now)).toBe(5 * MIN);
  });

  test('已完成 / 已取消：停在验收 / 状态切换时刻', () => {
    const startedAt = CREATED + 1 * HOUR;
    expect(taskElapsedMs(task({ startedAt, acceptedAt: startedAt + 20 * MIN, updatedAt: startedAt + 99 * MIN }), 'done', startedAt + 500 * MIN)).toBe(
      20 * MIN
    );
    expect(taskElapsedMs(task({ startedAt, statusChangedAt: startedAt + 7 * MIN, updatedAt: startedAt + 99 * MIN }), 'cancelled', startedAt + 500 * MIN)).toBe(
      7 * MIN
    );
    // 缺 acceptedAt / statusChangedAt 时回退 updatedAt
    expect(taskElapsedMs(task({ startedAt, updatedAt: startedAt + 3 * MIN }), 'done', startedAt + 500 * MIN)).toBe(3 * MIN);
  });

  test('时钟倒退或结束早于开工：clamp 到 0，不出现负数', () => {
    const startedAt = CREATED + HOUR;
    expect(taskElapsedMs(task({ startedAt }), 'developing', startedAt - 5 * MIN)).toBe(0);
    expect(taskElapsedMs(task({ startedAt, acceptedAt: startedAt - 5 * MIN }), 'done', startedAt + HOUR)).toBe(0);
  });

  test('无任何可用起点 / 非法 now：返回 null（不产生 NaN）', () => {
    expect(taskElapsedMs(task({ createdAt: 0, startedAt: null }), 'developing', CREATED)).toBeNull();
    expect(taskElapsedMs(task({ createdAt: Number.NaN }), 'developing', CREATED)).toBeNull();
    expect(taskElapsedMs(task({ startedAt: CREATED }), 'developing', Number.NaN)).toBeNull();
  });

  test('867b0020 场景：创建后 8h54m 才开工，显示约 10 分钟而不是 9 小时', () => {
    const startedAt = CREATED + 8 * HOUR + 54 * MIN;
    const now = startedAt + 10 * MIN + 12_000;
    const ms = taskElapsedMs(task({ startedAt }), 'developing', now);
    expect(ms).toBe(10 * MIN + 12_000);
    // 旧的 createdAt 口径会算成 9 小时 4 分
    expect(taskElapsedMs(task({ startedAt: null }), 'developing', now)).toBe(9 * HOUR + 4 * MIN + 12_000);
  });
});
