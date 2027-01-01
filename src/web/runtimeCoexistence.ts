/**
 * 滚动升级共存期判定与收尾监听。
 *
 * 新版 runtime 启动时若发现还有其它存活的 runtime（老版本正在跑它手上的任务），不能马上做恢复收敛
 * （无认领的活跃计划可能属于老 runtime 两轮之间的任务）；等老 runtime 全部退出后再执行一次收尾，
 * 把旧 runtime 排空期间写成 `paused + interrupted_by_update` 的任务自动续跑。
 */
import { liveInstances, type RuntimeInstanceState } from './runtimeRegistry';

/** 共存期轮询间隔（毫秒）。 */
export const RUNTIME_COEXISTENCE_POLL_MS = 2000;

/** 除自己之外，是否还有存活的 runtime（active / draining）。 */
export function hasCoexistingRuntime(live: RuntimeInstanceState[], selfRuntimeId?: string): boolean {
  return (live || []).some(
    (inst) =>
      !!inst &&
      inst.id !== selfRuntimeId &&
      (inst.state === 'active' || inst.state === 'draining')
  );
}

export interface WatchCoexistenceEndOptions {
  dataDir: string;
  selfRuntimeId?: string;
  /** 可注入的实例枚举（测试用）；缺省读 <dataDir>/runtimes/instances。 */
  listLive?: (dataDir: string) => RuntimeInstanceState[];
  intervalMs?: number;
  /** 其它 runtime 全部退出时回调一次（只回调一次，随后自动停止轮询）。 */
  onEnd: () => void;
}

/** 轮询直到其它 runtime 全部退出，然后回调 onEnd；返回取消函数。定时器 unref（不阻止进程退出）。 */
export function watchCoexistenceEnd(options: WatchCoexistenceEndOptions): () => void {
  const list = options.listLive ?? ((dataDir: string) => liveInstances(dataDir));
  const intervalMs = options.intervalMs && options.intervalMs > 0 ? options.intervalMs : RUNTIME_COEXISTENCE_POLL_MS;
  let stopped = false;
  const timer = setInterval(() => {
    if (stopped) return;
    let live: RuntimeInstanceState[] = [];
    try {
      live = list(options.dataDir);
    } catch {
      live = [];
    }
    if (hasCoexistingRuntime(live, options.selfRuntimeId)) return;
    stopped = true;
    clearInterval(timer);
    options.onEnd();
  }, intervalMs);
  timer.unref?.();
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}
