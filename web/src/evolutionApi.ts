/**
 * 自我迭代（Evolution）前端取数封装。
 * 刻意自含：类型与 fetch 封装都放在本文件，不改 api.ts / types.ts，避免与其它页面并发修改冲突。
 */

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

// ------------------------------------------------------------------ 类型（与 src/web/types.ts 的 Evolution* 对齐）

export type EvolutionPreferenceCategory = 'communication' | 'code_style' | 'workflow' | 'verification' | 'safety' | 'general';
export type EvolutionPreferenceSource = 'user' | 'learned' | 'proposal';
export type EvolutionPreferenceStatus = 'active' | 'candidate' | 'archived';

export interface EvolutionEvidenceSample {
  id: string;
  title: string;
  at: number | null;
  quote: string;
  kind: string;
}

export interface EvolutionPreferenceEvidence {
  count: number;
  summary: string;
  windowTasks?: number;
  distinctTasks?: number;
  patternKey?: string;
  sampleTasks?: EvolutionEvidenceSample[];
}

export interface EvolutionPreference {
  id: string;
  title: string;
  instruction: string;
  category: EvolutionPreferenceCategory;
  source: EvolutionPreferenceSource;
  status: EvolutionPreferenceStatus;
  evidence: EvolutionPreferenceEvidence;
  patternKey: string | null;
  createdAt: number;
  updatedAt: number;
  acceptedAt: number | null;
  appliedCount: number;
  lastAppliedAt: number | null;
}

export interface EvolutionMetrics {
  sampleCount: number;
  deliveredCount: number;
  failedCount: number;
  passRate: number | null;
  reworkRate: number | null;
  avgReworks: number | null;
  failureRate: number | null;
  avgCostPerDelivered: number | null;
  avgTokensPerDelivered: number | null;
  avgDurationMin: number | null;
  avgCompactionsPerDelivered: number | null;
}

export interface EvolutionMetricDelta {
  passRate: number | null;
  avgReworks: number | null;
  failureRate: number | null;
  avgCostPerDelivered: number | null;
  avgTokensPerDelivered: number | null;
  avgDurationMin: number | null;
}

export interface EvolutionEvaluation {
  status: 'inconclusive' | 'improving' | 'regressing' | 'neutral';
  recommendation: 'keep' | 'rollback' | 'observe';
  sampleSize: number;
  baselineSampleSize: number;
  minSamples: number;
  windowFrom: number | null;
  windowTo: number;
  trial: EvolutionMetrics;
  baseline: EvolutionMetrics | null;
  deltas: EvolutionMetricDelta;
  regressions: string[];
  improvements: string[];
  reasons: string[];
}

export interface EvolutionSnapshot {
  promptAdditions: string[];
  settings: Record<string, string>;
  preferenceIds: string[];
  preferenceStates: Record<string, EvolutionPreferenceStatus>;
}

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

export interface EvolutionPatch {
  promptAdditions?: string[];
  preferenceIds?: string[];
  settings?: Array<{ key: string; value: string }>;
}

export type EvolutionProposalKind = 'profile_prompt' | 'workflow' | 'verification' | 'autonomy' | 'model_route' | 'context';
export type EvolutionProposalStatus = 'draft' | 'trial' | 'active' | 'rejected' | 'rolled_back' | 'superseded';

export interface EvolutionProposal {
  id: string;
  kind: EvolutionProposalKind;
  title: string;
  rationale: string;
  evidence: {
    signals: Array<{ label: string; value: string | number; detail?: string }>;
    sampleTasks: EvolutionEvidenceSample[];
    metrics?: EvolutionMetrics;
    patternKey?: string;
    preferenceId?: string;
  };
  patch: EvolutionPatch;
  patchSummary: string[];
  status: EvolutionProposalStatus;
  mode: 'trial' | 'active' | null;
  dedupeKey: string;
  createdAt: number;
  appliedAt: number | null;
  rolledBackAt: number | null;
  versionId: string | null;
  versionNumber: number | null;
  beforeMetrics: EvolutionMetrics | null;
  afterMetrics: EvolutionMetrics | null;
  evaluation: EvolutionEvaluation | null;
  recommendation: 'keep' | 'rollback' | 'observe' | null;
}

export interface EvolutionEvent {
  id: string;
  type: string;
  summary: string;
  detail: unknown;
  createdAt: number;
}

export interface EvolutionTrendPoint {
  date: string;
  sampleCount: number;
  deliveredCount: number;
  failedCount: number;
  passRate: number | null;
  reworkRate: number | null;
  avgReworks: number | null;
  failureRate: number | null;
  avgCostPerDelivered: number | null;
  avgTokensPerDelivered: number | null;
}

export interface EvolutionInsight {
  id: string;
  level: 'good' | 'info' | 'warn';
  title: string;
  detail: string;
}

export interface EvolutionWhitelistSettingInfo {
  key: string;
  label: string;
  description: string;
  kind: 'boolean' | 'integer' | 'enum';
  values?: string[];
  valueLabels?: Record<string, string>;
  min?: number;
  max?: number;
  defaultValue: string;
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
