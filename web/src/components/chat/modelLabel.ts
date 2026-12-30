/**
 * 会话实际生效模型的显示名称解析（纯函数，无 React/DOM 依赖，可独立单测）。
 * 自定义最小结构类型，避免引入前端类型模块造成运行时/打包耦合。
 */

/** 模型条目所需的最小结构（与 ModelRef 兼容）。 */
export interface ModelLabelModel {
  id: string;
  name?: string;
}

/** 供应商配置所需的最小结构（与 ProviderConfig 兼容）。 */
export interface ModelLabelProvider {
  id: string;
  models?: ReadonlyArray<ModelLabelModel>;
}

/** 供应商列表所需的最小结构（与 ProvidersResponse 兼容）。 */
export interface ModelLabelProviders {
  providers?: ReadonlyArray<ModelLabelProvider> | null;
}

/** 会话实际生效模型所需的最小结构（与 SessionModelInfo 兼容）。 */
export interface ModelLabelEffective {
  configId: string;
  configName: string;
  model: string;
}

/** 没有可用模型时的占位文案。 */
export const NO_MODEL_LABEL = '无可用模型';

/**
 * 解析会话实际生效模型的显示名称：
 * 1) effective 为空 → '无可用模型'；
 * 2) 在 providers 里按 effective.configId → models 中 id === effective.model 找到模型时，
 *    name 存在且不同于 id 用 name，否则用 id；
 * 3) 找不到时回退 effective.model → effective.configName → '无可用模型'。
 */
export function resolveEffectiveModelLabel(
  providers: ModelLabelProviders | null | undefined,
  effective: ModelLabelEffective | null | undefined,
): string {
  if (!effective) return NO_MODEL_LABEL;
  const cfg = (providers?.providers ?? []).find((p) => p.id === effective.configId);
  const model = (cfg?.models ?? []).find((m) => m.id === effective.model);
  if (model) return model.name && model.name !== model.id ? model.name : model.id;
  return effective.model || effective.configName || NO_MODEL_LABEL;
}
