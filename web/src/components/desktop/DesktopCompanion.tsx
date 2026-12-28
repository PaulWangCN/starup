import { useEffect, useRef } from 'react';
import { api } from '../../api';
import { useInvalidate } from '../../lib/events';
import { getDesktopBridge, pushDesktopInboxItems, setDesktopTaskActivity } from '../../lib/desktop';
import {
  COMPANION_POLL_INTERVAL_MS,
  collectInboxSnapshot,
  countRunningTasks,
  isDesktopCompanionSupported,
} from '../../lib/desktopCompanion';

/**
 * 桌面顺手包 · 渲染层上报（不渲染任何 UI，挂在 AppShell 根部）。
 *
 * - 仅在桌面桥可用且支持 `setTaskActivity` / `pushInboxItems` 时启用；
 * - 挂载即上报一次，之后每 8s 轮询 `getInbox()` / `listTasks()`：窗口隐藏时也照常轮询，
 *   主进程只在窗口隐藏/未聚焦时弹通知、在有运行中任务时持有防休眠 blocker；
 * - 全局失效事件（SSE）命中收件箱/任务等事实变化时立即刷新，不等下一个周期；
 * - 卸载时上报运行中任务数 0，让主进程立即释放防休眠 blocker。
 */
export function DesktopCompanion() {
  const pollRef = useRef<() => void>(() => undefined);

  useEffect(() => {
    const bridge = getDesktopBridge();
    if (!bridge || !isDesktopCompanionSupported(bridge)) return;
    let disposed = false;

    const report = async () => {
      // 两个请求独立容错：任一失败不影响另一个上报，也不打断后续轮询
      const [inboxRes, tasksRes] = await Promise.allSettled([api.getInbox(), api.listTasks()]);
      if (disposed) return;

      if (tasksRes.status === 'fulfilled') {
        const runningCount = countRunningTasks(tasksRes.value?.tasks);
        await setDesktopTaskActivity(runningCount);
        if (disposed) return;
      }
      // 收件箱拉取失败时保持主进程已见证集合不变，避免恢复后把旧事项误判为新通知
      if (inboxRes.status === 'fulfilled') {
        await pushDesktopInboxItems(collectInboxSnapshot(inboxRes.value));
      }
    };

    const poll = () => {
      void report();
    };
    pollRef.current = poll;
    poll();

    // 不检查 document.visibilityState：窗口隐藏时更需要持续上报（通知与防休眠都依赖它）
    const timer = window.setInterval(poll, COMPANION_POLL_INTERVAL_MS);

    return () => {
      disposed = true;
      pollRef.current = () => undefined;
      window.clearInterval(timer);
      // 卸载（刷新/关闭页面）时归零，主进程据此释放防休眠 blocker
      void setDesktopTaskActivity(0);
    };
  }, []);

  useInvalidate(['inbox', 'tasks', 'workflow', 'approvals'], () => {
    pollRef.current();
  });

  return null;
}
