/**
 * 运行时控制面路由（/api/runtime/*）：
 * - GET  /api/runtime/status        当前 runtime 身份、版本、drain 与活跃 run 概览
 * - POST /api/runtime/drain         进入排空（finish-tasks / pause-at-boundary）
 * - POST /api/runtime/autostart     冻结/解冻 autoFlow 自动开始（更新时机策略）
 *
 * 依赖由 createWebApp 经 WebAppOptions.runtime 注入（缺省都落到 WebRunner 上），
 * 单测可直接用轻量替身调用 registerRuntimeRoutes。
 */
import {
  isRuntimeDrainMode,
  type RuntimeControl,
  type RuntimeDrainMode,
} from './runtimeControl';

export interface RuntimeRouteDeps {
  /** 运行时控制面（缺省不注册 /status 与 /drain）。 */
  control?: RuntimeControl;
  /** 冻结/解冻自动开始，返回最新状态（缺省不注册 /autostart）。 */
  setAutoStartFrozen?: (frozen: boolean) => { frozen: boolean; pending: number };
  /** 当前自动开始冻结状态（缺省用 setAutoStartFrozen 的返回值之外不提供查询）。 */
  isAutoStartFrozen?: () => boolean;
  /** 冻结期间被推迟的自动开始任务 id（按入队顺序）。 */
  listPendingAutoStart?: () => string[];
}

function statusBody(control: RuntimeControl, deps: RuntimeRouteDeps): Record<string, unknown> {
  const status = control.getStatus();
  return {
    runtimeId: control.runtimeId,
    version: control.version,
    draining: control.isDraining(),
    activeRuns: status.activeRuns,
    activeTaskIds: status.activeTaskIds,
    autoStartFrozen: deps.isAutoStartFrozen ? deps.isAutoStartFrozen() === true : false,
    pendingAutoStart: deps.listPendingAutoStart ? deps.listPendingAutoStart() : [],
  };
}

/** 把运行时控制面路由挂到 express app 上（幂等片段：各路由独立，缺依赖就不注册）。 */
export function registerRuntimeRoutes(app: any, deps: RuntimeRouteDeps): void {
  const control = deps.control;

  if (control) {
    app.get('/api/runtime/status', (req: any, res: any) => {
      try {
        res.json(statusBody(control, deps));
      } catch (e: any) {
        res.status(500).json({ error: (e && e.message) || '读取运行时状态失败' });
      }
    });

    app.post('/api/runtime/drain', (req: any, res: any) => {
      const raw = req.body?.mode;
      const mode: RuntimeDrainMode = isRuntimeDrainMode(raw) ? raw : 'finish-tasks';
      if (raw !== undefined && !isRuntimeDrainMode(raw)) {
        res.status(400).json({ error: 'mode 必须是 finish-tasks 或 pause-at-boundary' });
        return;
      }
      const rawTimeout = req.body?.timeoutMs;
      const timeoutMs = rawTimeout === undefined || rawTimeout === null ? undefined : Number(rawTimeout);
      if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs < 0)) {
        res.status(400).json({ error: 'timeoutMs 必须是非负数' });
        return;
      }
      // 排空可能要等在跑任务结束：这里只发起，不阻塞 HTTP 响应。
      let drainError: string | null = null;
      void control.beginDrain(timeoutMs === undefined ? { mode } : { mode, timeoutMs }).catch((e: any) => {
        drainError = (e && e.message) || '进入排空失败';
      });
      try {
        res.json({ ok: true, ...statusBody(control, deps), mode, drainError });
      } catch (e: any) {
        res.status(500).json({ error: (e && e.message) || '进入排空失败' });
      }
    });
  }

  if (deps.setAutoStartFrozen) {
    const setFrozen = deps.setAutoStartFrozen;
    app.post('/api/runtime/autostart', (req: any, res: any) => {
      const raw = req.body?.frozen;
      if (typeof raw !== 'boolean') {
        res.status(400).json({ error: 'frozen 必须是布尔值' });
        return;
      }
      try {
        const state = setFrozen(raw);
        res.json({ frozen: state.frozen === true, pending: Number(state.pending) || 0 });
      } catch (e: any) {
        res.status(500).json({ error: (e && e.message) || '设置自动开始冻结失败' });
      }
    });
  }
}
