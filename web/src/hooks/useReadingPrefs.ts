import { useCallback, useEffect, useState } from 'react';
import {
  READING_PREFS_EVENT,
  READING_PREFS_KEY,
  applyReadingPrefs,
  normalizeReadingPrefs,
  readReadingPrefs,
  saveReadingPrefs,
  type ReadingPrefs,
} from '../lib/readingPrefs';

/**
 * 读取并订阅阅读偏好（同页自定义事件 + 跨标签页 storage 事件）。
 * update(patch) 立即写入 localStorage、应用到 <html data-*> 并广播给同页其他组件。
 */
export function useReadingPrefs(): [ReadingPrefs, (patch: Partial<ReadingPrefs>) => void] {
  const [prefs, setPrefs] = useState<ReadingPrefs>(readReadingPrefs);

  useEffect(() => {
    const onLocal = (event: Event) => {
      const detail = (event as CustomEvent<ReadingPrefs | undefined>).detail;
      setPrefs(detail ? normalizeReadingPrefs(detail) : readReadingPrefs());
    };
    const onStorage = (event: StorageEvent) => {
      if (event.key === null || event.key === READING_PREFS_KEY) {
        setPrefs(applyReadingPrefs(readReadingPrefs()));
      }
    };
    window.addEventListener(READING_PREFS_EVENT, onLocal);
    window.addEventListener('storage', onStorage);
    return () => {
      window.removeEventListener(READING_PREFS_EVENT, onLocal);
      window.removeEventListener('storage', onStorage);
    };
  }, []);

  const update = useCallback((patch: Partial<ReadingPrefs>) => {
    setPrefs(saveReadingPrefs(patch));
  }, []);

  return [prefs, update];
}
