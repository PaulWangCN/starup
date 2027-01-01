/**
 * runtime 控制路由：供宿主（Electron 主进程 / CLI / 旧 runtime）通过 HTTP 查询运行态与发起 drain。
 *
 * GET  /api/runtime/status  → 当前 runtime 实例状态与在跑任务
 * POST /api/runtime/drain   → 请求进入 drain（body: { mode, timeoutMs? }），立即 202，后台执行
 *
 * 依赖由 server.ts 传入（runtimeId/version/control）；control 缺省时 status 报告空闲、drain 立即完成。
 * 路由注册在 /api 404 兜底之前（见 app.ts 末尾），鉴权与其他 /api 路由一致（桌面令牌中间件）。
 */
import type { Request, Response } from 'express';
import {
  RUNTIME_DRAIN_MODES,
  isRuntimeDrainMode,
  resolveRuntimeControl,
  type RuntimeControl,
  type RuntimeDrainMode,
} from './runtimeControl';

export interface RuntimeRouteDeps {
  runtimeId: string;
  version: string;
  /** 真实执行面控制（runner 注入）；缺省用空闲占位实现。 */
  control?: Partial<RuntimeControl>;
  /** 实例启动时间戳（缺省取注册时刻）。 */
  startedAt?: number;
  /** 进程 pid（缺省当前进程，便于测试注入）。 */
  pid?: number;
  /** beginDrain 首次生效时回调（runtimeMain 用来落盘 draining 状态）。 */
  onDrain?: (mode: RuntimeDrainMode) => void;
  /** 日志输出（缺省 console.warn）。 */
  log?: (message: string) => void;
}

export interface RuntimeStatusResponse {
  runtimeId: string;
  version: string;
  pid: number;
  startedAt: number;
  state: 'active' | 'draining';
  draining: boolean;
  activeRuns: number;
  activeTaskIds: string[];
}

export interface RuntimeDrainResponse {
  ok: boolean;
  accepted: boolean;
  alreadyDraining: boolean;
  runtimeId: string;
  version: string;
  mode: RuntimeDrainMode;
  draining: boolean;
}

export function registerRuntimeRoutes(app: any, deps: RuntimeRouteDeps): RuntimeControl {
  const control = resolveRuntimeControl(deps.runtimeId, deps.version, deps.control, {
    onDrain: (opts) => {
      try {
        deps.onDrain?.(opts.mode);
      } catch {
        /* 回写状态失败不阻断 drain */
      }
    },
  });
  const startedAt = deps.startedAt ?? Date.now();
  const pid = deps.pid ?? process.pid;
  const log = deps.log ?? ((message: string) => console.warn(message));

  app.get('/api/runtime/status', (_req: Request, res: Response) => {
    const status = control.getStatus();
    const draining = control.isDraining();
    const body: RuntimeStatusResponse = {
      runtimeId: deps.runtimeId,
      version: deps.version,
      pid,
      startedAt,
      state: draining ? 'draining' : 'active',
      draining,
      activeRuns: status.activeRuns,
      activeTaskIds: status.activeTaskIds,
    };
    res.json(body);
  });

  app.post('/api/runtime/drain', (req: Request, res: Response) => {
    const body: any = req.body && typeof req.body === 'object' ? req.body : {};
    const rawMode = body.mode;
    const mode: RuntimeDrainMode = rawMode === undefined || rawMode === null ? 'finish-tasks' : rawMode;
    if (!isRuntimeDrainMode(mode)) {
      res.status(400).json({
        error: `不支持的 drain 模式：${String(rawMode)}（可选 ${RUNTIME_DRAIN_MODES.join(' / ')}）`,
      });
      return;
    }
    const rawTimeout = Number(body.timeoutMs);
    const timeoutMs = Number.isFinite(rawTimeout) && rawTimeout > 0 ? rawTimeout : undefined;
    const alreadyDraining = control.isDraining();
    if (!alreadyDraining) {
      // beginDrain 可能直到在跑任务结束才 resolve（finish-tasks）：不阻塞宿主请求，失败只记日志。
      Promise.resolve()
        .then(() => control.beginDrain({ mode, ...(timeoutMs ? { timeoutMs } : {}) }))
        .catch((err) => log(`[runtime] drain 执行失败：${(err as Error)?.message || err}`));
    }
    const payload: RuntimeDrainResponse = {
      ok: true,
      accepted: true,
      alreadyDraining,
      runtimeId: deps.runtimeId,
      version: deps.version,
      mode,
      draining: true,
    };
    res.status(202).json(payload);
  });

  return control;
}
