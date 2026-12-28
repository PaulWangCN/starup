// 前端访问内置模型目录（随包快照，运行时离线）的统一入口与展示文案。
// 解析逻辑与后端共用同一份纯 TS 模块 src/web/modelCatalog.ts，避免两侧口径漂移。

import type { ModelPricingSource, ModelWindowSource } from '../../../src/web/modelCatalog';

export {
  MODEL_CATALOG_GENERATED_AT,
  DEFAULT_CONTEXT_WINDOW,
  DEFAULT_MAX_OUTPUT_TOKENS,
  catalogProviderCandidates,
  resolveCatalogProvider,
  modelIdCandidates,
  findCatalogModel,
  inferModelContextWindow,
  resolveModelWindow,
  resolveModelPricing,
  isPeakAt,
  catalogModelDisplayName,
  type ModelCatalogQuery,
  type ModelRefLike,
  type ModelPricingSource,
  type ModelPricingPhase,
  type ModelWindowSource,
  type ResolvedModelWindow,
  type ResolvedModelPricing,
} from '../../../src/web/modelCatalog';

/** 计价来源中文标签（显式/目录/未定价；'mixed' 用于同一模型的混合历史调用）。 */
export function pricingSourceLabel(source: ModelPricingSource | 'mixed' | null | undefined): string {
  if (source === 'explicit') return '手动覆盖';
  if (source === 'catalog') return '自动目录';
  if (source === 'mixed') return '混合来源';
  return '未定价';
}

/** 上下文窗口来源中文标签。 */
export function windowSourceLabel(source: ModelWindowSource | null | undefined): string {
  if (source === 'explicit') return '手动设置';
  if (source === 'catalog') return '模型目录';
  return '启发式推断';
}

/** 上下文窗口紧凑展示：>=1M 显示 1M，其余按 K 取整。 */
export function formatContextWindow(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return '—';
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000;
    return `${Number.isInteger(m) ? m : m.toFixed(1)}M`;
  }
  return `${Math.round(tokens / 1000)}K`;
}

/** 价格展示（美元 / 百万 tokens）；null/undefined 显示 —。 */
export function formatPriceUsd(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  if (value === 0) return '$0';
  if (value < 0.001) return `$${value.toFixed(5).replace(/0+$/, '').replace(/\.$/, '')}`;
  return `$${Number(value.toFixed(4))}`;
}
