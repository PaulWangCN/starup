/**
 * 桌面顺手包 · 运行中任务防休眠纯逻辑（不依赖 electron 运行时，可离线单测）。
 *
 * 语义：
 * - 仅当「运行中任务数 > 0」且「开关开启」时保持系统唤醒（powerSaveBlocker.start('prevent-app-suspension')）。
 * - 任务数归零、关闭开关或 dispose（窗口 closed / before-quit）时立即释放。
 * - 重复 update 幂等：不会重复 start，也不会重复 stop。
 * - 依赖抛出的异常一律吞掉，不影响主进程；不支持时安全降级为不阻止休眠。
 */

export type PowerSaveBlockerKind = 'prevent-app-suspension';

export interface PresenceInput {
  /** 运行中任务数（由渲染层心跳 / 后端任务快照计算） */
  runningTaskCount: number;
  /** 用户偏好开关 */
  enabled: boolean;
}

export interface PresenceControllerDeps {
  /** 对应 Electron powerSaveBlocker.start，返回 blocker id */
  start: (kind: PowerSaveBlockerKind) => number;
  /** 对应 Electron powerSaveBlocker.stop */
  stop: (id: number) => void;
  /** 可选：环境是否支持 powerSaveBlocker，缺省视为支持 */
  isSupported?: () => boolean;
}

export interface PresenceController {
  /** 根据最新快照启停，返回当前是否处于阻止休眠状态 */
  update(input: PresenceInput): boolean;
  /** 当前是否已持有防休眠 blocker */
  isActive(): boolean;
  /** 释放（幂等）；dispose 后 update 不再启动 */
  dispose(): void;
}

/** 是否需要阻止应用挂起（系统休眠） */
export function shouldPreventSleep(input: PresenceInput | null | undefined): boolean {
  if (!input || input.enabled !== true) return false;
  const count = Number(input.runningTaskCount);
  if (!Number.isFinite(count)) return false;
  return count > 0;
}

export function createPresenceController(deps: PresenceControllerDeps | null | undefined): PresenceController {
  let active = false;
  let blockerId: number | undefined;
  let disposed = false;

  const supported = (): boolean => {
    if (!deps || typeof deps.start !== 'function' || typeof deps.stop !== 'function') return false;
    if (typeof deps.isSupported !== 'function') return true;
    try {
      return Boolean(deps.isSupported());
    } catch {
      return false;
    }
  };

  const startBlocker = (): void => {
    if (!supported()) return;
    try {
      const id = deps!.start('prevent-app-suspension');
      blockerId = typeof id === 'number' ? id : undefined;
      active = true;
    } catch {
      blockerId = undefined;
      active = false;
    }
  };

  const stopBlocker = (): void => {
    if (!active) return;
    const id = blockerId;
    active = false;
    blockerId = undefined;
    if (!deps || typeof deps.stop !== 'function') return;
    try {
      if (typeof id === 'number') deps.stop(id);
    } catch {
      // 异常不外抛：释放失败也不能影响退出/关闭流程
    }
  };

  const update = (input: PresenceInput): boolean => {
    if (disposed) return false;
    if (shouldPreventSleep(input)) {
      if (!active) startBlocker();
    } else if (active) {
      stopBlocker();
    }
    return active;
  };

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    stopBlocker();
  };

  return {
    update,
    isActive: () => active,
    dispose,
  };
}
