/**
 * 自我迭代（Evolution）前端取数封装。
 * 已收敛的纯类型来自 src/shared/apiTypes.ts（仅 import type / export type，编译期擦除）；
 * 本文件保留 fetch 封装与尚未收敛的前端独有响应类型。
 */

// 共享纯类型统一来自单一类型源；仅类型导入/导出，运行期零依赖、零代码生成。
import type {
  EvolutionInsight,
  EvolutionMetrics,
  EvolutionPreference,
  EvolutionPreferenceCategory,
  EvolutionPreferenceEvidenceSample,
  EvolutionPreferenceStatus,
  EvolutionTrendPoint,
} from '../../src/shared/apiTypes';
export type {
  EvolutionInsight,
  EvolutionMetrics,
  EvolutionPreference,
  EvolutionPreferenceCategory,
  EvolutionPreferenceEvidence,
  EvolutionPreferenceSource,
  EvolutionPreferenceStatus,
  EvolutionTrendPoint,
} from '../../src/shared/apiTypes';

const BASE = '/api';

export class EvolutionApiError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = 'EvolutionApiError';
    this.status = status;
  }
}

export function evoErrMsg(e: unknown, fallback = '操作失败，请稍后重试'): string {
  if (e instanceof EvolutionApiError) return e.message || fallback;
  if (e instanceof Error) return e.message || fallback;
  if (typeof e === 'string' && e) return e;
  return fallback;
}

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(BASE + path, {
      method,
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new EvolutionApiError('无法连接到 StarUp 服务，请确认服务正在运行', 0);
  }
  const text = await res.text();
  let data: unknown = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
  }
  if (!res.ok) {
    const message =
      data && typeof data === 'object' && typeof (data as { error?: unknown }).error === 'string'
        ? (data as { error: string }).error
        : typeof data === 'string' && data
          ? data
          : `请求失败（HTTP ${res.status}）`;
    throw new EvolutionApiError(message, res.status);
  }
  return data as T;
}

// ------------------------------------------------------------------ 前端独有 / 尚未收敛的 Evolution 类型（共享类型见 src/shared/apiTypes.ts）

/** 与后端 EvolutionPreferenceEvidenceSample 同一形状；保留本文件既有导出名。 */
export type EvolutionEvidenceSample = EvolutionPreferenceEvidenceSample;

export interface EvolutionOverview {
  generatedAt: number;
  preferences: EvolutionPreference[];
  metrics: {
    overall: EvolutionMetrics;
    trend: EvolutionTrendPoint[];
  };
  insights: EvolutionInsight[];
  learning: { autoLearn: boolean; lastLearnedAt: number | null };
  samples: { windowTasks: number; windowDays: number; inProgress: number; terminal: number };
}

export interface EvolutionLearnResponse {
  created: EvolutionPreference[];
  windowTasks: number;
  autoLearn: boolean;
  message: string;
  overview: EvolutionOverview;
}

// ------------------------------------------------------------------ 接口

export const evolutionApi = {
  overview: () => request<EvolutionOverview>('GET', '/evolution/overview'),

  learn: () => request<EvolutionLearnResponse>('POST', '/evolution/learn', {}),

  setAutoLearn: (autoLearn: boolean) => request<EvolutionOverview>('PUT', '/evolution/settings', { autoLearn }),

  createPreference: (body: { title: string; instruction: string; category: EvolutionPreferenceCategory }) =>
    request<EvolutionPreference>('POST', '/evolution/preferences', body),

  updatePreference: (
    id: string,
    body: { title?: string; instruction?: string; category?: EvolutionPreferenceCategory; status?: EvolutionPreferenceStatus }
  ) => request<EvolutionPreference>('PATCH', `/evolution/preferences/${encodeURIComponent(id)}`, body),

  deletePreference: (id: string) => request<{ ok: true; id: string }>('DELETE', `/evolution/preferences/${encodeURIComponent(id)}`),

  acceptPreference: (id: string) => request<EvolutionPreference>('POST', `/evolution/preferences/${encodeURIComponent(id)}/accept`, {}),

  dismissPreference: (id: string) => request<EvolutionPreference>('POST', `/evolution/preferences/${encodeURIComponent(id)}/dismiss`, {}),
};
