/**
 * 自我迭代（Evolution）前端取数封装。
 * 已收敛的纯类型来自 src/shared/apiTypes.ts（仅 import type / export type，编译期擦除）；
 * 本文件保留 fetch 封装与尚未收敛的前端独有响应类型。
 */

// 共享纯类型统一来自单一类型源；仅类型导入/导出，运行期零依赖、零代码生成。
import type {
  EvolutionEvaluation,
  EvolutionInsight,
  EvolutionMetrics,
  EvolutionPreference,
  EvolutionPreferenceCategory,
  EvolutionPreferenceEvidenceSample,
  EvolutionPreferenceStatus,
  EvolutionProposal,
  EvolutionSnapshot,
  EvolutionTrendPoint,
  EvolutionWhitelistSettingInfo,
} from '../../src/shared/apiTypes';
export type {
  EvolutionEvaluation,
  EvolutionInsight,
  EvolutionMetricDelta,
  EvolutionMetrics,
  EvolutionPatch,
  EvolutionPreference,
  EvolutionPreferenceCategory,
  EvolutionPreferenceEvidence,
  EvolutionPreferenceSource,
  EvolutionPreferenceStatus,
  EvolutionProposal,
  EvolutionProposalKind,
  EvolutionProposalStatus,
  EvolutionSnapshot,
  EvolutionTrendPoint,
  EvolutionWhitelistSettingInfo,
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

export interface EvolutionVersion {
  id: string;
  version: number;
  createdAt: number;
  note: string;
  proposalId: string | null;
  parentVersionId: string | null;
  kind: 'apply' | 'rollback';
  snapshot: EvolutionSnapshot;
  prevSnapshot: EvolutionSnapshot | null;
  status: 'active' | 'trial' | 'superseded' | 'rolled_back';
  trial: boolean;
  baseline: { capturedAt: number; sampleIds: string[]; metrics: EvolutionMetrics } | null;
  rolledBackAt: number | null;
  evaluation: EvolutionEvaluation | null;
}

export interface EvolutionEvent {
  id: string;
  type: string;
  summary: string;
  detail: unknown;
  createdAt: number;
}

export interface EvolutionOverview {
  generatedAt: number;
  version: { active: EvolutionVersion | null; history: EvolutionVersion[] };
  preferences: EvolutionPreference[];
  proposals: EvolutionProposal[];
  metrics: {
    overall: EvolutionMetrics;
    baseline: EvolutionMetrics | null;
    trial: EvolutionMetrics | null;
    trend: EvolutionTrendPoint[];
  };
  insights: EvolutionInsight[];
  learning: { autoLearn: boolean; lastLearnedAt: number | null };
  events: EvolutionEvent[];
  whitelist: {
    settings: EvolutionWhitelistSettingInfo[];
    promptAdditionsMaxChars: number;
    profilePromptMaxChars: number;
    minTrialSamples: number;
    regressionThresholds: { passRateDrop: number; failureRateRise: number; avgReworksRise: number; costRisePct: number };
    improvementThresholds: { passRateRise: number; failureRateDrop: number; avgReworksDrop: number; costDropPct: number };
  };
  settings: Record<string, string>;
  samples: { windowTasks: number; windowDays: number; inProgress: number; terminal: number };
}

export interface EvolutionLearnResponse {
  created: EvolutionPreference[];
  windowTasks: number;
  autoLearn: boolean;
  message: string;
  overview: EvolutionOverview;
}

export interface EvolutionGenerateResponse extends EvolutionOverview {
  createdPreferences: EvolutionPreference[];
  createdProposals: EvolutionProposal[];
  message: string;
}

export interface EvolutionApplyResponse {
  proposal: EvolutionProposal;
  version: EvolutionVersion;
  overview: EvolutionOverview;
  message?: string;
}

export interface EvolutionRollbackResponse {
  version: EvolutionVersion;
  rolledBackVersionId?: string;
  proposal?: EvolutionProposal | null;
  overview: EvolutionOverview;
  message?: string;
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

  generateProposals: () => request<EvolutionGenerateResponse>('POST', '/evolution/proposals/generate', {}),

  applyProposal: (id: string, mode: 'trial' | 'active') =>
    request<EvolutionApplyResponse>('POST', `/evolution/proposals/${encodeURIComponent(id)}/apply`, { mode }),

  rejectProposal: (id: string, reason?: string) =>
    request<{ proposal: EvolutionProposal; overview: EvolutionOverview; message?: string }>(
      'POST',
      `/evolution/proposals/${encodeURIComponent(id)}/reject`,
      reason ? { reason } : {}
    ),

  rollbackProposal: (id: string, reason?: string) =>
    request<EvolutionRollbackResponse>('POST', `/evolution/proposals/${encodeURIComponent(id)}/rollback`, reason ? { reason } : {}),

  rollbackVersion: (versionRef: string | number, reason?: string) =>
    request<EvolutionRollbackResponse>('POST', `/evolution/versions/${encodeURIComponent(String(versionRef))}/rollback`, reason ? { reason } : {}),
};
