/**
 * 桌面顺手包 · 防休眠纯逻辑测试：开关/任务数门控、幂等启停、dispose 释放、异常与不支持降级。
 * 不依赖 electron 运行时，全部使用注入的假 powerSaveBlocker。
 */
import {
  createPresenceController,
  shouldPreventSleep,
  type PowerSaveBlockerKind,
  type PresenceControllerDeps,
} from '../presence';

function makeHarness(overrides: Partial<PresenceControllerDeps> = {}) {
  let nextId = 100;
  const starts: PowerSaveBlockerKind[] = [];
  const stops: number[] = [];
  const deps: PresenceControllerDeps = {
    start: (kind) => {
      starts.push(kind);
      return nextId++;
    },
    stop: (id) => {
      stops.push(id);
    },
    ...overrides,
  };
  return { deps, starts, stops };
}

describe('desktop presence (防休眠纯逻辑)', () => {
  test('shouldPreventSleep 仅当任务数大于 0 且开关开启时为 true', () => {
    expect(shouldPreventSleep({ runningTaskCount: 1, enabled: true })).toBe(true);
    expect(shouldPreventSleep({ runningTaskCount: 42, enabled: true })).toBe(true);
    expect(shouldPreventSleep({ runningTaskCount: 0, enabled: true })).toBe(false);
    expect(shouldPreventSleep({ runningTaskCount: -1, enabled: true })).toBe(false);
    expect(shouldPreventSleep({ runningTaskCount: Number.NaN, enabled: true })).toBe(false);
    expect(shouldPreventSleep({ runningTaskCount: Number.POSITIVE_INFINITY, enabled: true })).toBe(false);
    expect(shouldPreventSleep({ runningTaskCount: 5, enabled: false })).toBe(false);
    expect(shouldPreventSleep(null)).toBe(false);
    expect(shouldPreventSleep(undefined)).toBe(false);
    // 运行时脏值（非严格布尔）同样不触发
    expect(shouldPreventSleep({ runningTaskCount: 5, enabled: 'true' as unknown as boolean })).toBe(false);
  });

  test('有任务且开关开启时以 prevent-app-suspension 启动，重复 update 幂等', () => {
    const { deps, starts, stops } = makeHarness();
    const controller = createPresenceController(deps);

    expect(controller.isActive()).toBe(false);
    expect(controller.update({ runningTaskCount: 2, enabled: true })).toBe(true);
    expect(controller.isActive()).toBe(true);
    expect(starts).toEqual(['prevent-app-suspension']);
    expect(stops).toEqual([]);

    // 重复调用（含任务数变化）不应重复 start
    expect(controller.update({ runningTaskCount: 2, enabled: true })).toBe(true);
    expect(controller.update({ runningTaskCount: 3, enabled: true })).toBe(true);
    expect(starts).toEqual(['prevent-app-suspension']);
    expect(stops).toEqual([]);
  });

  test('任务数归零时释放，再次出现任务时重新启动', () => {
    const { deps, starts, stops } = makeHarness();
    const controller = createPresenceController(deps);

    controller.update({ runningTaskCount: 1, enabled: true });
    expect(controller.update({ runningTaskCount: 0, enabled: true })).toBe(false);
    expect(controller.isActive()).toBe(false);
    expect(stops).toEqual([100]);

    // 再次归零不重复 stop
    expect(controller.update({ runningTaskCount: 0, enabled: true })).toBe(false);
    expect(stops).toEqual([100]);

    controller.update({ runningTaskCount: 1, enabled: true });
    expect(starts).toEqual(['prevent-app-suspension', 'prevent-app-suspension']);
    expect(controller.isActive()).toBe(true);
  });

  test('关闭开关时释放，重新开启且仍有任务时再次启动', () => {
    const { deps, starts, stops } = makeHarness();
    const controller = createPresenceController(deps);

    controller.update({ runningTaskCount: 4, enabled: true });
    expect(controller.update({ runningTaskCount: 4, enabled: false })).toBe(false);
    expect(stops).toEqual([100]);

    expect(controller.update({ runningTaskCount: 4, enabled: true })).toBe(true);
    expect(starts).toHaveLength(2);
    expect(controller.isActive()).toBe(true);
  });

  test('从未启动时关闭/归零不会调用 stop', () => {
    const { deps, starts, stops } = makeHarness();
    const controller = createPresenceController(deps);

    expect(controller.update({ runningTaskCount: 0, enabled: true })).toBe(false);
    expect(controller.update({ runningTaskCount: 3, enabled: false })).toBe(false);
    expect(starts).toEqual([]);
    expect(stops).toEqual([]);
  });

  test('dispose 释放 blocker 且幂等，dispose 后 update 不再启动', () => {
    const { deps, starts, stops } = makeHarness();
    const controller = createPresenceController(deps);

    controller.update({ runningTaskCount: 1, enabled: true });
    controller.dispose();
    expect(controller.isActive()).toBe(false);
    expect(stops).toEqual([100]);

    controller.dispose();
    expect(stops).toEqual([100]);

    expect(controller.update({ runningTaskCount: 1, enabled: true })).toBe(false);
    expect(starts).toEqual(['prevent-app-suspension']);
    expect(controller.isActive()).toBe(false);
  });

  test('dispose 在未启动时安全无副作用', () => {
    const { deps, starts, stops } = makeHarness();
    const controller = createPresenceController(deps);
    expect(() => controller.dispose()).not.toThrow();
    expect(starts).toEqual([]);
    expect(stops).toEqual([]);
  });

  test('isSupported 返回 false 时不启动也不停止（安全降级）', () => {
    const { deps, starts, stops } = makeHarness({ isSupported: () => false });
    const controller = createPresenceController(deps);

    expect(controller.update({ runningTaskCount: 2, enabled: true })).toBe(false);
    expect(controller.isActive()).toBe(false);
    controller.dispose();
    expect(starts).toEqual([]);
    expect(stops).toEqual([]);
  });

  test('isSupported 抛错按不支持降级，不向外抛', () => {
    const { deps, starts } = makeHarness({
      isSupported: () => {
        throw new Error('boom');
      },
    });
    const controller = createPresenceController(deps);
    expect(() => controller.update({ runningTaskCount: 2, enabled: true })).not.toThrow();
    expect(controller.isActive()).toBe(false);
    expect(starts).toEqual([]);
  });

  test('start 抛错不外抛，后续 update 可重试成功', () => {
    let fail = true;
    const starts: PowerSaveBlockerKind[] = [];
    const stops: number[] = [];
    const controller = createPresenceController({
      start: (kind) => {
        starts.push(kind);
        if (fail) throw new Error('powerSaveBlocker unavailable');
        return 7;
      },
      stop: (id) => stops.push(id),
    });

    expect(() => controller.update({ runningTaskCount: 1, enabled: true })).not.toThrow();
    expect(controller.isActive()).toBe(false);
    expect(starts).toHaveLength(1);

    fail = false;
    expect(controller.update({ runningTaskCount: 1, enabled: true })).toBe(true);
    expect(controller.isActive()).toBe(true);
    expect(starts).toHaveLength(2);

    controller.dispose();
    expect(stops).toEqual([7]);
  });

  test('stop 抛错不外抛，状态仍被标记为未激活', () => {
    const stops: number[] = [];
    const controller = createPresenceController({
      start: () => 9,
      stop: (id) => {
        stops.push(id);
        throw new Error('stop failed');
      },
    });

    controller.update({ runningTaskCount: 1, enabled: true });
    expect(() => controller.update({ runningTaskCount: 0, enabled: true })).not.toThrow();
    expect(controller.isActive()).toBe(false);
    expect(stops).toEqual([9]);
  });

  test('缺少依赖对象时安全降级', () => {
    const controller = createPresenceController(null);
    expect(() => controller.update({ runningTaskCount: 1, enabled: true })).not.toThrow();
    expect(controller.isActive()).toBe(false);
    expect(() => controller.dispose()).not.toThrow();
  });
});
