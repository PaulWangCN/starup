/**
 * 运行时进程化：宿主（Electron 主进程 / CLI）与常驻 runtime 进程之间的控制契约。
 * 这里只有纯类型与小工具，不依赖 store/runner，便于 server.ts、runtimeRoutes.ts、
 * runtimeMain.ts 与宿主侧 runtimeHost.ts 共用，也便于单测注入轻量替身。
 */

export type RuntimeDrainMode = 'finish-tasks' | 'pause-at-boundary';

export const RUNTIME_DRAIN_MODES: readonly RuntimeDrainMode[] = ['finish-tasks', 'pause-at-boundary'];

/** drain 缺省超时：finish-tasks 允许在跑任务自然结束，给足 30 分钟兜底。 */
export const DEFAULT_RUNTIME_DRAIN_TIMEOUT_MS = 30 * 60 * 1000;

export interface RuntimeControlStatus {
  activeRuns: number;
  activeTaskIds: string[];
}

export interface RuntimeDrainOptions {
  mode: RuntimeDrainMode;
  timeoutMs?: number;
}

/**
 * 由上层（runner）实现的运行时控制面：查询在跑任务、进入 drain。
 * 缺省实现见 createDefaultRuntimeControl（status 报告空闲、drain 立即完成）。
 */
export interface RuntimeControl {
  runtimeId: string;
  version: string;
  getStatus(): RuntimeControlStatus;
  beginDrain(opts: RuntimeDrainOptions): Promise<void>;
  isDraining(): boolean;
}

export function isRuntimeDrainMode(value: unknown): value is RuntimeDrainMode {
  return typeof value === 'string' && (RUNTIME_DRAIN_MODES as readonly string[]).includes(value);
}

export interface RuntimeControlHooks {
  /** beginDrain 首次生效时回调（runtimeMain 用来同步实例登记与日志）。 */
  onDrain?: (opts: RuntimeDrainOptions) => void;
}

/** 缺省控制实现：不接真实运行器时使用，避免宿主/路由为可选控制面写分支。 */
export function createDefaultRuntimeControl(
  runtimeId: string,
  version: string,
  hooks: RuntimeControlHooks = {}
): RuntimeControl {
  let draining = false;
  return {
    runtimeId,
    version,
    getStatus: () => ({ activeRuns: 0, activeTaskIds: [] }),
    isDraining: () => draining,
    beginDrain: async (opts) => {
      if (draining) return;
      draining = true;
      try {
        hooks.onDrain?.(opts);
      } catch {
        /* 回调失败不影响 drain 状态 */
      }
    },
  };
}

/**
 * 把调用方传入的部分实现（runner 注入）补全为完整 RuntimeControl：
 * 缺失或缺省抛错的字段退回缺省行为；drain 缺省时只翻转本地 draining 标记并立即完成。
 */
export function resolveRuntimeControl(
  runtimeId: string,
  version: string,
  partial?: Partial<RuntimeControl>,
  hooks: RuntimeControlHooks = {}
): RuntimeControl {
  if (!partial) return createDefaultRuntimeControl(runtimeId, version, hooks);
  let draining = false;
  return {
    runtimeId,
    version,
    getStatus: () => {
      try {
        const status = partial.getStatus?.();
        if (status) {
          return {
            activeRuns: Number.isFinite(status.activeRuns) ? Math.max(0, Number(status.activeRuns)) : 0,
            activeTaskIds: Array.isArray(status.activeTaskIds) ? status.activeTaskIds.map(String) : [],
          };
        }
      } catch {
        /* 读取运行态失败时报告空闲，避免控制接口整体 500 */
      }
      return { activeRuns: 0, activeTaskIds: [] };
    },
    isDraining: () => {
      try {
        if (typeof partial.isDraining === 'function') return !!partial.isDraining();
      } catch {
        /* ignore */
      }
      return draining;
    },
    beginDrain: async (opts) => {
      if (draining) return;
      draining = true;
      try {
        hooks.onDrain?.(opts);
      } catch {
        /* ignore */
      }
      if (typeof partial.beginDrain === 'function') await partial.beginDrain(opts);
    },
  };
}
