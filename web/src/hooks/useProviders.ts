import { useCallback, useEffect, useRef, useState } from 'react';
import { api, errMsg } from '../api';
import type { ProvidersResponse } from '../types';

export interface ProvidersState {
  data: ProvidersResponse | null;
  loading: boolean;
  error: string | null;
  reload: () => Promise<void>;
}

/** 读取全部模型配置与全局默认（供模型切换器 / 上下文面板 / Agent 编辑使用） */
export function useProviders(): ProvidersState {
  const [data, setData] = useState<ProvidersResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const reload = useCallback(async () => {
    try {
      const res = await api.getProviders();
      if (!mountedRef.current) return;
      setData(res);
      setError(null);
    } catch (e) {
      if (!mountedRef.current) return;
      setError(errMsg(e, '加载模型配置失败'));
    } finally {
      if (mountedRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  return { data, loading, error, reload };
}
