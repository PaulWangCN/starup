// 全局失效事件（GET /api/events，SSE）。按需建立单条连接，多个订阅者共享。
import { useEffect, useRef } from 'react';
import type { InvalidateEvent } from '../types';
import { api } from '../api';

type Listener = (evt: InvalidateEvent) => void;

const listeners = new Set<Listener>();
let source: EventSource | null = null;

function ensureSource(): void {
  if (source || typeof EventSource === 'undefined') return;
  try {
    source = new EventSource(api.globalEventsUrl());
    source.onmessage = (e) => {
      let evt: InvalidateEvent;
      try {
        evt = JSON.parse(e.data) as InvalidateEvent;
      } catch {
        return;
      }
      if (!evt || evt.type !== 'invalidate') return;
      for (const fn of Array.from(listeners)) {
        try {
          fn(evt);
        } catch {
          // 单个订阅者出错不影响其他订阅者
        }
      }
    };
    source.onerror = () => {
      // 浏览器会自动重连；连接关闭时由下层清理
    };
  } catch {
    source = null;
  }
}

function releaseIfIdle(): void {
  if (listeners.size === 0 && source) {
    source.close();
    source = null;
  }
}

/** 订阅全局失效事件：entity 命中时（经防抖）回调，并传入防抖窗口内最后一次事件 */
export function useInvalidate(entities: string[], callback: (evt: InvalidateEvent) => void, debounceMs = 220): void {
  const cbRef = useRef(callback);
  cbRef.current = callback;
  const key = entities.join(',');
  useEffect(() => {
    const wanted = new Set(key.split(','));
    let timer: number | null = null;
    let latest: InvalidateEvent | null = null;
    const listener: Listener = (evt) => {
      if (!wanted.has(evt.entity)) return;
      latest = evt;
      if (timer !== null) window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        timer = null;
        const pending = latest;
        latest = null;
        if (pending) cbRef.current(pending);
      }, debounceMs);
    };
    listeners.add(listener);
    ensureSource();
    return () => {
      listeners.delete(listener);
      if (timer !== null) window.clearTimeout(timer);
      // 延迟释放，避免 React 重挂载造成的连接抖动
      window.setTimeout(releaseIfIdle, 50);
    };
  }, [key, debounceMs]);
}
