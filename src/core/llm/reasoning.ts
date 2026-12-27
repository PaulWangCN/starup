/**
 * 思考强度（reasoning effort）在各协议之间的纯映射逻辑。
 *
 * 约定：
 * - 'auto' 不发送任何参数，完全跟随供应商/模型默认行为；
 * - 'off' 明确关闭深度思考（对无法关闭的模型保持静默，不发送）；
 * - 'low' / 'medium' / 'high' 逐级增强，按协议映射为 reasoning_effort / thinking / thinkingConfig / think。
 */
import type { ThinkingEffort } from '../../shared/apiTypes';

export const THINKING_EFFORTS: readonly ThinkingEffort[] = ['auto', 'off', 'low', 'medium', 'high'];

export const THINKING_EFFORT_LABELS: Record<ThinkingEffort, string> = {
  auto: '自动',
  off: '关闭',
  low: '低',
  medium: '中',
  high: '高',
};

export function normalizeThinkingEffort(value: unknown): ThinkingEffort {
  return typeof value === 'string' && (THINKING_EFFORTS as readonly string[]).includes(value)
    ? (value as ThinkingEffort)
    : 'auto';
}

export interface ReasoningTarget {
  provider: string;
  model: string;
  baseUrl?: string | null;
}

/** OpenAI 官方推理模型（o 系列 / GPT-5 系列）。 */
export function isOpenAIReasoningModel(model: string): boolean {
  return /^(o[1-4](?:$|[-_.])|gpt-5)/i.test((model || '').trim());
}

/**
 * 为 OpenAI 兼容协议的请求体注入思考强度参数。
 * 返回本次实际写入的顶层字段名，供调用方在供应商因未知字段返回 400 时回退重试。
 */
export function applyOpenAIReasoning(
  payload: Record<string, any>,
  target: ReasoningTarget,
  effort: ThinkingEffort
): string[] {
  if (effort === 'auto') return [];
  const provider = (target.provider || '').toLowerCase();
  const baseUrl = (target.baseUrl || '').toLowerCase();
  const model = (target.model || '').trim();

  const isDeepSeek = provider === 'deepseek' || baseUrl.includes('api.deepseek.com');
  const isOpenRouter = provider === 'openrouter' || baseUrl.includes('openrouter.ai');
  const isDashScope =
    provider === 'alibaba-cn' || provider === 'dashscope' || baseUrl.includes('dashscope') || baseUrl.includes('aliyuncs.com');
  const isSiliconFlow = provider === 'siliconflow-cn' || provider === 'siliconflow' || baseUrl.includes('siliconflow');
  const isVolcengine = provider === 'volcengine' || baseUrl.includes('volces.com');

  if (isDeepSeek) {
    payload.thinking = { type: effort === 'off' ? 'disabled' : 'enabled' };
    return ['thinking'];
  }
  if (isOpenRouter) {
    // OpenRouter 统一 reasoning 对象：effort 取 low/medium/high，关闭用 enabled:false。
    payload.reasoning = effort === 'off' ? { enabled: false } : { effort };
    return ['reasoning'];
  }
  if (isVolcengine) {
    payload.thinking = { type: effort === 'off' ? 'disabled' : 'enabled' };
    return ['thinking'];
  }
  if (isDashScope || isSiliconFlow) {
    payload.enable_thinking = effort !== 'off';
    return ['enable_thinking'];
  }
  if (provider === 'openai' || provider.startsWith('azure') || baseUrl.includes('api.openai.com') || isOpenAIReasoningModel(model)) {
    if (effort === 'off') {
      // GPT-5 支持 minimal；o 系列没有可用的关闭档位，保持默认不发送。
      if (/^gpt-5/i.test(model)) {
        payload.reasoning_effort = 'minimal';
        return ['reasoning_effort'];
      }
      return [];
    }
    payload.reasoning_effort = effort;
    return ['reasoning_effort'];
  }
  // 通用 OpenAI 兼容网关：仅在明确选择低/中/高时透传 reasoning_effort；
  // 关闭档位不发送，避免严格校验未知字段的供应商返回 400。若供应商拒绝，LLMService 会去掉该字段自动重试。
  if (effort === 'off') return [];
  payload.reasoning_effort = effort;
  return ['reasoning_effort'];
}

/** Anthropic extended thinking 的预算档位（tokens）；high 取 6144 以兼容常见 8192 输出上限。 */
export const ANTHROPIC_THINKING_BUDGET = { low: 1024, medium: 3072, high: 6144 } as const;

/**
 * 为 Anthropic Messages 请求体注入 thinking 配置。
 * 启用 thinking 时 budget_tokens 必须小于 max_tokens，且不能自定义 temperature / top_p。
 */
export function applyAnthropicThinking(payload: Record<string, any>, effort: ThinkingEffort): void {
  if (effort === 'auto') return;
  if (effort === 'off') {
    payload.thinking = { type: 'disabled' };
    return;
  }
  const budget = ANTHROPIC_THINKING_BUDGET[effort];
  const current = Number(payload.max_tokens) || 4096;
  payload.max_tokens = Math.max(current, budget + 2048);
  payload.thinking = { type: 'enabled', budget_tokens: budget };
  delete payload.temperature;
  delete payload.top_p;
}

/** Gemini thinkingConfig 的预算档位（tokens）。 */
export const GEMINI_THINKING_BUDGET = { low: 1024, medium: 4096, high: 8192 } as const;

export function applyGeminiThinking(generationConfig: Record<string, any>, effort: ThinkingEffort): void {
  if (effort === 'auto') return;
  if (effort === 'off') {
    generationConfig.thinkingConfig = { thinkingBudget: 0 };
    return;
  }
  generationConfig.thinkingConfig = { thinkingBudget: GEMINI_THINKING_BUDGET[effort], includeThoughts: true };
}

/** Ollama 原生 think 参数：gpt-oss 支持 low/medium/high 字符串档位，其余模型只接受布尔值。 */
export function ollamaThinkValue(model: string, effort: ThinkingEffort): boolean | string | undefined {
  if (effort === 'auto') return undefined;
  if (effort === 'off') return false;
  return /gpt-oss/i.test(model || '') ? effort : true;
}

/** 统一模型结束原因：length 表示达到输出上限被截断；stop / tool_calls 等为正常结束。 */
export function mapAnthropicStopReason(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || !raw) return undefined;
  switch (raw) {
    case 'max_tokens':
      return 'length';
    case 'end_turn':
    case 'stop_sequence':
    case 'tool_use':
      return 'stop';
    case 'refusal':
      return 'content_filter';
    default:
      return raw;
  }
}

export function mapGeminiFinishReason(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || !raw) return undefined;
  const v = raw.toUpperCase();
  if (v === 'MAX_TOKENS') return 'length';
  if (v === 'STOP' || v === 'FINISH_REASON_UNSPECIFIED') return 'stop';
  if (['SAFETY', 'RECITATION', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'SPII', 'IMAGE_SAFETY'].includes(v)) return 'content_filter';
  return raw.toLowerCase();
}

export function mapOllamaDoneReason(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || !raw) return undefined;
  if (raw === 'length') return 'length';
  if (raw === 'stop') return 'stop';
  return raw;
}
