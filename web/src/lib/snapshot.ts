/**
 * 轮询/静默刷新时判断两份接口数据是否一致。
 * 接口返回的都是纯 JSON 值，序列化后比较即可；一致时调用方复用旧引用，
 * 让 React 跳过整页重渲染以及下游 memo 组件的无效更新。
 */
export function sameSnapshot(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}

/** 仅当接口数据确实变化时更新 state，否则保留旧数组/对象引用。 */
export function keepIfSame<T>(prev: T, next: T): T {
  return sameSnapshot(prev, next) ? prev : next;
}
