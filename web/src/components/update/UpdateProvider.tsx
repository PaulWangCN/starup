import {
  createContext,
  lazy,
  Suspense,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { errMsg } from '../../api';
import {
  DEFAULT_STARUP_UPDATE_POLICY,
  applyDesktopUpdate,
  cancelDesktopUpdateAutoInstall,
  checkDesktopUpdates,
  getDesktopBridge,
  getDesktopUpdatePolicy,
  getDesktopUpdateState,
  onDesktopUpdateState,
  pauseDesktopUpdateDownload,
  setDesktopUpdatePolicy,
  startDesktopUpdateDownload,
} from '../../lib/desktop';
import { useToast } from '../ToastProvider';
const UpdateCenter = lazy(() => import('./UpdateCenter').then((m) => ({ default: m.UpdateCenter })));

/**
 * 桌面更新中心对外暴露的上下文能力。
 * 浏览器 Web 模式 / 未包裹 UpdateProvider 时 useUpdate() 返回 null。
 */
export interface UpdateContextValue {
  /** 最新更新状态快照；浏览器模式为 null。挂载后、收到主进程推送或窗口回到前台时更新。 */
  state: StarUpUpdateState | null;
  /** 更新中心弹窗是否打开。 */
  panelOpen: boolean;
  /** 打开更新中心（只展示当前状态，不会自动发起检查）。 */
  openPanel: () => void;
  /** 关闭更新中心（不打断后台下载）。 */
  closePanel: () => void;
  /** 打开更新中心并发起一次手动检查（菜单「检查更新…」与设置页共用同一入口）。 */
  checkNow: () => Promise<void>;
  /** 开始 / 继续下载；失败时以 toast 提示。 */
  startDownload: () => Promise<void>;
  /** 暂停下载（保留断点）；失败时以 toast 提示。 */
  pauseDownload: () => Promise<void>;
  /** 应用已下载的更新：成功返回主进程结果，失败时 toast 并返回结果 / null。 */
  applyUpdate: () => Promise<StarUpUpdateApplyResult | null>;
  /** 当前更新安装时机策略（rolling / immediate / idle-window / quiet-hours 与静默时段）。 */
  policy: StarUpUpdatePolicy | null;
  /** 修改更新安装时机策略与静默时段。 */
  updatePolicy: (patch: {
    strategy?: StarUpUpdateStrategy;
    quietHours?: Partial<StarUpUpdateQuietHours>;
  }) => Promise<void>;
  /** 取消当前自动安装等待（解冻自动启动 / 停止等待空窗或静默时段）。 */
  cancelAutoInstall: () => Promise<void>;
}

const UpdateContext = createContext<UpdateContextValue | null>(null);

/** 下载 / 就绪 / 安装等“进行中”阶段：失败回退时不应被一次检查异常覆盖。 */
const ACTIVE_PHASES: ReadonlySet<StarUpUpdatePhase> = new Set([
  'downloading',
  'verifying',
  'paused',
  'ready',
  'installing',
]);

function createPlaceholderState(bridge: StarUpDesktopBridge | null): StarUpUpdateState | null {
  if (!bridge) return null;
  const platform = bridge.platform || '';
  return {
    phase: 'idle',
    currentVersion: bridge.version || '',
    downloadedBytes: 0,
    percent: 0,
    platform,
    arch: bridge.arch || '',
    canInstall: false,
    canPause: false,
    canResume: false,
    supportsAutoUpdate: platform === 'win32' || platform === 'darwin',
  };
}

export function UpdateProvider({ children }: { children: ReactNode }) {
  // 在首次渲染时读取一次桌面桥：preload 在页面脚本执行前注入，整个会话内保持稳定。
  const [bridge] = useState<StarUpDesktopBridge | null>(() => getDesktopBridge());
  const desktop = bridge !== null;
  const [state, setState] = useState<StarUpUpdateState | null>(() => createPlaceholderState(bridge));
  const [panelOpen, setPanelOpen] = useState(false);
  const [policy, setPolicy] = useState<StarUpUpdatePolicy | null>(() =>
    bridge
      ? {
          strategy: DEFAULT_STARUP_UPDATE_POLICY.strategy,
          quietHours: { ...DEFAULT_STARUP_UPDATE_POLICY.quietHours },
        }
      : null,
  );
  const toast = useToast();

  // 读取更新时机策略（主进程持久化在桌面偏好里）；旧版 preload 无该桥时保留默认值。
  useEffect(() => {
    if (!desktop) return;
    let disposed = false;
    getDesktopUpdatePolicy()
      .then((next) => {
        if (!disposed) setPolicy(next);
      })
      .catch(() => undefined);
    return () => {
      disposed = true;
    };
  }, [desktop]);

  /** 单调序号：事件或动作提交后递增，避免较早发出的 getState 响应覆盖较新的状态。 */
  const seqRef = useRef(0);

  const commit = useCallback((next: StarUpUpdateState | null | undefined) => {
    if (!next || typeof next !== 'object') return;
    seqRef.current += 1;
    setState(next);
  }, []);

  // 挂载：先订阅主进程推送，再拉取一次快照；回到前台时轻量补拉，防止漏事件。
  useEffect(() => {
    if (!desktop) return;
    let disposed = false;
    let seqAtPull = 0;
    let pulling = false;

    const pull = () => {
      if (disposed || pulling) return;
      pulling = true;
      seqAtPull = seqRef.current;
      getDesktopUpdateState()
        .then((next) => {
          if (disposed || !next || typeof next !== 'object') return;
          // 拉取期间若有事件 / 动作提交了更新的状态，丢弃这次较旧的快照。
          if (seqRef.current !== seqAtPull) return;
          seqRef.current += 1;
          setState(next);
        })
        .catch(() => {
          /* 拉取失败不打扰用户：保留当前展示，等待下一次事件或重试 */
        })
        .finally(() => {
          pulling = false;
        });
    };

    const unsubscribe = onDesktopUpdateState((next) => {
      if (disposed || !next || typeof next !== 'object') return;
      seqRef.current += 1;
      setState(next);
    });

    pull();

    const handleFocus = () => pull();
    const handleVisibility = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') pull();
    };
    window.addEventListener('focus', handleFocus);
    document.addEventListener('visibilitychange', handleVisibility);

    return () => {
      disposed = true;
      unsubscribe();
      window.removeEventListener('focus', handleFocus);
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, [desktop]);

  const openPanel = useCallback(() => {
    if (!desktop) return;
    setPanelOpen(true);
  }, [desktop]);

  const closePanel = useCallback(() => {
    setPanelOpen(false);
  }, []);

  const checkNow = useCallback(async () => {
    if (!desktop) return;
    setPanelOpen(true);
    const seqAtRequest = seqRef.current;
    try {
      const next = await checkDesktopUpdates({ manual: true });
      if (next && typeof next === 'object') {
        // 请求期间主进程已经推送过更新的事件时，以事件为准，避免旧快照回退状态。
        if (seqRef.current === seqAtRequest) commit(next);
        return;
      }
      // 旧版 preload 没有更新桥：给出明确提示而不是静默无响应。
      toast.info('当前版本暂不支持应用内检查更新，请前往 GitHub Release 查看新版本。');
    } catch (err) {
      const message = errMsg(err, '检查更新失败，请稍后重试');
      seqRef.current += 1;
      setState((prev) => {
        if (!prev) return prev;
        if (ACTIVE_PHASES.has(prev.phase)) return prev;
        return {
          ...prev,
          phase: 'error',
          error: message,
          errorCode: 'unknown',
          canPause: false,
          canResume: false,
        };
      });
    }
  }, [desktop, commit, toast]);

  const startDownload = useCallback(async () => {
    if (!desktop) return;
    const seqAtRequest = seqRef.current;
    try {
      const next = await startDesktopUpdateDownload();
      if (next && typeof next === 'object') {
        // 正常会先收到 downloading 事件（序号已变化），此时不再提交 IPC 返回值。
        if (seqRef.current === seqAtRequest) commit(next);
        return;
      }
      toast.info('当前版本暂不支持应用内下载更新，请前往 GitHub Release 下载。');
    } catch (err) {
      toast.error(errMsg(err, '无法开始下载更新，请稍后重试'));
    }
  }, [desktop, commit, toast]);

  const pauseDownload = useCallback(async () => {
    if (!desktop) return;
    const seqAtRequest = seqRef.current;
    try {
      const next = await pauseDesktopUpdateDownload();
      if (next && typeof next === 'object') {
        // paused 事件通常先到；仅在没有任何事件时用返回值兜底。
        if (seqRef.current === seqAtRequest) commit(next);
      }
    } catch (err) {
      toast.error(errMsg(err, '暂停下载失败，请稍后重试'));
    }
  }, [desktop, commit, toast]);

  const applyUpdate = useCallback(async (): Promise<StarUpUpdateApplyResult | null> => {
    if (!desktop) return null;
    try {
      const result = await applyDesktopUpdate();
      if (!result || typeof result !== 'object') {
        toast.error('当前版本暂不支持应用内安装更新，请前往 GitHub Release 手动下载。');
        return null;
      }
      if (!result.ok) {
        const fallback =
          result.action === 'unavailable'
            ? '当前环境无法自动安装更新，请前往 GitHub Release 手动下载。'
            : '无法启动更新安装，请稍后重试。';
        toast.error(result.error || fallback);
        return result;
      }
      if (result.action === 'restarting') {
        // 主进程随后会退出并重启；先把界面切到安装中，避免重复点击。
        seqRef.current += 1;
        setState((prev) => (prev ? { ...prev, phase: 'installing', canInstall: false, canPause: false, canResume: false } : prev));
      } else if (result.action === 'opened' || result.action === 'manual') {
        // 引导式安装：应用不退出，主进程会把状态恢复为 ready；这里顺手补拉一次确保同步。
        getDesktopUpdateState()
          .then((next) => {
            if (next && typeof next === 'object') commit(next);
          })
          .catch(() => undefined);
      }
      return result;
    } catch (err) {
      toast.error(errMsg(err, '无法启动更新安装，请稍后重试'));
      return null;
    }
  }, [desktop, toast, commit]);

  const updatePolicy = useCallback(
    async (patch: { strategy?: StarUpUpdateStrategy; quietHours?: Partial<StarUpUpdateQuietHours> }) => {
      if (!desktop) return;
      try {
        const next = await setDesktopUpdatePolicy(patch);
        setPolicy(next);
      } catch (err) {
        toast.error(errMsg(err, '保存更新策略失败，请稍后重试'));
      }
    },
    [desktop, toast],
  );

  const cancelAutoInstall = useCallback(async () => {
    if (!desktop) return;
    try {
      const schedule = await cancelDesktopUpdateAutoInstall();
      if (schedule && typeof schedule === 'object') {
        seqRef.current += 1;
        setState((prev) => (prev ? { ...prev, schedule } : prev));
      }
    } catch (err) {
      toast.error(errMsg(err, '取消自动安装等待失败，请稍后重试'));
    }
  }, [desktop, toast]);

  const value = useMemo<UpdateContextValue | null>(() => {
    if (!desktop) return null;
    return {
      state,
      panelOpen,
      openPanel,
      closePanel,
      checkNow,
      startDownload,
      pauseDownload,
      applyUpdate,
      policy,
      updatePolicy,
      cancelAutoInstall,
    };
  }, [
    desktop,
    state,
    panelOpen,
    openPanel,
    closePanel,
    checkNow,
    startDownload,
    pauseDownload,
    applyUpdate,
    policy,
    updatePolicy,
    cancelAutoInstall,
  ]);

  return (
    <UpdateContext.Provider value={value}>
      {children}
      <Suspense fallback={null}>{panelOpen && state ? <UpdateCenter /> : null}</Suspense>
    </UpdateContext.Provider>
  );
}

/**
 * 读取更新上下文。
 * - 浏览器 Web 模式：返回 null（调用方安全降级，不显示更新入口）；
 * - 桌面端：返回状态与动作；组件必须位于 UpdateProvider 内。
 */
export function useUpdate(): UpdateContextValue | null {
  return useContext(UpdateContext);
}
