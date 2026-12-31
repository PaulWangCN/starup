/**
 * 「待你处理」感知计数（轻量共享模块）。
 *
 * 唯一轮询者是 AppShell：它把 `GET /api/inbox` 的 total 写入 `setAttentionCount`，
 * 标签页标题（App.tsx）通过 `useAttentionCount` 订阅同一个内存状态，不重复请求后端。
 * 纯浏览器内存状态，不落盘；非浏览器环境（SSR/测试）安全降级为 0。
 */
import { useSyncExternalStore } from 'react';

let attentionCount = 0;
const listeners = new Set<() => void>();

/** 归一化计数：非数字/负数/NaN 一律视为 0，取整数。 */
export function normalizeAttentionCount(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0;
  return Math.floor(value);
}

/** 读取当前待处理数。 */
export function getAttentionCount(): number {
  return attentionCount;
}

/** 写入待处理数并通知订阅者；值未变化时不分发。 */
export function setAttentionCount(next: unknown): void {
  const safe = normalizeAttentionCount(next);
  if (safe === attentionCount) return;
  attentionCount = safe;
  for (const listener of Array.from(listeners)) {
    try {
      listener();
    } catch {
      /* 单个订阅者异常不影响其它订阅者 */
    }
  }
}

/** 订阅计数变化，返回取消订阅函数。 */
export function subscribeAttentionCount(listener: () => void): () => void {
  if (typeof listener !== 'function') return () => undefined;
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** 重置计数（测试/卸载场景用）。 */
export function resetAttentionCount(): void {
  setAttentionCount(0);
}

/** React Hook：订阅待处理数。 */
export function useAttentionCount(): number {
  return useSyncExternalStore(subscribeAttentionCount, getAttentionCount, getAttentionCount);
}

/** 标签页标题前缀：0 → 空串；>0 → `(N) 待处理 · `，>99 显示 `99+`。 */
export function formatAttentionPrefix(count: unknown): string {
  const n = normalizeAttentionCount(count);
  if (n <= 0) return '';
  return `(${n > 99 ? '99+' : n}) 待处理 · `;
}

/** 按计数拼出完整标题：`(N) 待处理 · <页面名> · StarUp`，0 时为 `<页面名> · StarUp`。 */
export function formatDocumentTitle(pageTitle: string, count: unknown): string {
  return `${formatAttentionPrefix(count)}${pageTitle} · StarUp`;
}
