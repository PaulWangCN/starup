import { ProviderCatalogView, ProviderPreset, ProviderProtocol } from './types';

/**
 * 模型供应商目录（不涉及任何密钥）：覆盖国际主流、国内大模型、聚合路由、云平台与本地推理。
 * 所有预设都只是「协议 + 默认 Base URL + 参考模型列表」的快捷模板；
 * 实际可用模型以厂商 /models 接口的实时返回为准（接入页与模型页会自动拉取并持久化），
 * 未列出的供应商用「自定义（OpenAI 兼容）」即可接入。
 */

export const PROTOCOL_OPTIONS: ProviderCatalogView['protocols'] = [
  { id: 'openai', label: 'OpenAI 兼容', description: 'POST {baseUrl}/chat/completions（Bearer 鉴权）——覆盖绝大多数厂商与本地推理引擎' },
  { id: 'anthropic', label: 'Anthropic Messages', description: 'POST {baseUrl}/v1/messages（x-api-key + anthropic-version）——Claude 原生协议' },
  { id: 'gemini', label: 'Google Gemini', description: 'POST {baseUrl}/models/{model}:streamGenerateContent?alt=sse（x-goog-api-key）——Gemini 原生协议' },
  { id: 'ollama', label: 'Ollama 原生', description: 'POST {baseUrl}/api/chat（无需 API Key）——Ollama 本地模型' },
];

export const CATEGORY_LABELS: Record<ProviderPreset['category'], string> = {
  international: '国际主流',
  china: '国内大模型',
  aggregator: '聚合与路由',
  cloud: '云厂商与推理平台',
  local: '本地推理',
  gateway: '自建网关 / 私有部署',
};

export const CATEGORY_OPTIONS: ProviderCatalogView['categories'] = (Object.keys(CATEGORY_LABELS) as ProviderPreset['category'][]).map((id) => ({
  id,
  label: CATEGORY_LABELS[id],
}));

const P = (
  id: string,
  label: string,
  protocol: ProviderProtocol,
  baseUrl: string,
  category: ProviderPreset['category'],
  models: Array<string | [string, string, number, number?]>,
  extra: Partial<ProviderPreset> = {}
): ProviderPreset => ({
  id,
  label,
  protocol,
  baseUrl,
  category,
  requiresApiKey: !['ollama', 'lmstudio', 'vllm', 'llamacpp', 'sglang', 'jan', 'localai'].includes(id),
  models: models.map((m) =>
    typeof m === 'string'
      ? { id: m }
      : { id: m[0], name: m[1], contextWindow: m[2], ...(m[3] !== undefined ? { maxOutputTokens: m[3] } : {}) }
  ),
  ...extra,
});

const OPENAI_DOCS = 'https://platform.openai.com/docs/api-reference/chat';

export const PROVIDER_PRESETS: ProviderPreset[] = [
  // ------------------------------------------------------------------ 国际主流
  P('openai', 'OpenAI', 'openai', 'https://api.openai.com/v1', 'international', [
    ['gpt-4.1', 'GPT-4.1', 1_047_576],
    'gpt-4.1-mini',
    'gpt-4.1-nano',
    'gpt-4o',
    'gpt-4o-mini',
    'o3',
    'o4-mini',
  ], { docsUrl: OPENAI_DOCS, keyUrl: 'https://platform.openai.com/api-keys' }),
  P('anthropic', 'Anthropic Claude', 'anthropic', 'https://api.anthropic.com', 'international', [
    ['claude-sonnet-4-5', 'Claude Sonnet 4.5', 200_000],
    ['claude-opus-4-1', 'Claude Opus 4.1', 200_000],
    ['claude-sonnet-4-20250514', 'Claude Sonnet 4', 200_000],
    ['claude-3-7-sonnet-latest', 'Claude 3.7 Sonnet', 200_000],
    ['claude-3-5-haiku-latest', 'Claude 3.5 Haiku', 200_000],
  ], { docsUrl: 'https://docs.anthropic.com/en/api/messages', keyUrl: 'https://console.anthropic.com/settings/keys' }),
  P('google', 'Google Gemini', 'gemini', 'https://generativelanguage.googleapis.com/v1beta', 'international', [
    ['gemini-2.5-pro', 'Gemini 2.5 Pro', 1_048_576],
    ['gemini-2.5-flash', 'Gemini 2.5 Flash', 1_048_576],
    ['gemini-2.5-flash-lite', 'Gemini 2.5 Flash-Lite', 1_048_576],
    ['gemini-2.0-flash', 'Gemini 2.0 Flash', 1_048_576],
  ], { docsUrl: 'https://ai.google.dev/gemini-api/docs', keyUrl: 'https://aistudio.google.com/app/apikey' }),
  P('xai', 'xAI Grok', 'openai', 'https://api.x.ai/v1', 'international', ['grok-4', 'grok-3', 'grok-3-mini', 'grok-code-fast-1', 'grok-2-vision-1212'], {
    docsUrl: 'https://docs.x.ai/docs/overview', keyUrl: 'https://console.x.ai/',
  }),
  P('mistral', 'Mistral AI', 'openai', 'https://api.mistral.ai/v1', 'international', ['mistral-large-latest', 'mistral-medium-latest', 'mistral-small-latest', 'codestral-latest', 'devstral-medium-latest', 'magistral-medium-latest'], {
    docsUrl: 'https://docs.mistral.ai/', keyUrl: 'https://console.mistral.ai/api-keys',
  }),
  P('cohere', 'Cohere', 'openai', 'https://api.cohere.ai/compatibility/v1', 'international', ['command-a-03-2025', 'command-r-plus-08-2024', 'command-r-08-2024', 'command-r7b-12-2024'], {
    docsUrl: 'https://docs.cohere.com/docs/compatibility-api', keyUrl: 'https://dashboard.cohere.com/api-keys',
  }),
  P('perplexity', 'Perplexity（旧版 Sonar 接口）', 'openai', 'https://api.perplexity.ai', 'international', ['sonar-pro', 'sonar-reasoning-pro', 'sonar'], {
    docsUrl: 'https://docs.perplexity.ai/', keyUrl: 'https://www.perplexity.ai/settings/api',
    notes: 'Perplexity 已将 Sonar Chat Completions 迁往新的 Agent / Responses 接口，本预设仅作旧账号兼容；新账号建议使用 OpenRouter 等聚合路由。',
  }),
  P('togetherai', 'Together AI', 'openai', 'https://api.together.xyz/v1', 'international', ['meta-llama/Llama-3.3-70B-Instruct-Turbo', 'deepseek-ai/DeepSeek-V3', 'deepseek-ai/DeepSeek-R1', 'Qwen/Qwen2.5-Coder-32B-Instruct', 'Qwen/Qwen3-Coder-480B-A35B-Instruct-FP8'], {
    docsUrl: 'https://docs.together.ai/', keyUrl: 'https://api.together.ai/settings/api-keys',
  }),
  P('fireworks-ai', 'Fireworks AI', 'openai', 'https://api.fireworks.ai/inference/v1', 'international', ['accounts/fireworks/models/deepseek-v3', 'accounts/fireworks/models/deepseek-r1', 'accounts/fireworks/models/llama-v3p3-70b-instruct', 'accounts/fireworks/models/qwen3-coder-480b-a35b-instruct'], {
    docsUrl: 'https://docs.fireworks.ai/', keyUrl: 'https://fireworks.ai/account/api-keys',
  }),
  P('groq', 'Groq', 'openai', 'https://api.groq.com/openai/v1', 'international', ['llama-3.3-70b-versatile', 'llama-3.1-8b-instant', 'openai/gpt-oss-120b', 'openai/gpt-oss-20b', 'qwen/qwen3-32b', 'moonshotai/kimi-k2-instruct'], {
    docsUrl: 'https://console.groq.com/docs/openai', keyUrl: 'https://console.groq.com/keys',
  }),
  P('cerebras', 'Cerebras Inference', 'openai', 'https://api.cerebras.ai/v1', 'international', ['gpt-oss-120b', 'llama-3.3-70b', 'qwen-3-235b-a22b-instruct-2507', 'qwen-3-coder-480b'], {
    docsUrl: 'https://inference-docs.cerebras.ai/', keyUrl: 'https://cloud.cerebras.ai/',
  }),
  P('deepinfra', 'DeepInfra', 'openai', 'https://api.deepinfra.com/v1/openai', 'international', ['deepseek-ai/DeepSeek-V3', 'deepseek-ai/DeepSeek-R1', 'meta-llama/Llama-3.3-70B-Instruct', 'Qwen/Qwen2.5-Coder-32B-Instruct'], {
    docsUrl: 'https://deepinfra.com/docs/', keyUrl: 'https://deepinfra.com/dash/api_keys',
  }),
  P('sambanova', 'SambaNova', 'openai', 'https://api.sambanova.ai/v1', 'international', ['DeepSeek-R1', 'DeepSeek-V3-0324', 'Llama-3.3-70B-Instruct', 'Qwen3-32B', 'Meta-Llama-3.1-8B-Instruct'], {
    docsUrl: 'https://docs.sambanova.ai/', keyUrl: 'https://cloud.sambanova.ai/apis',
  }),
  P('nvidia', 'NVIDIA NIM', 'openai', 'https://integrate.api.nvidia.com/v1', 'international', ['deepseek-ai/deepseek-r1', 'deepseek-ai/deepseek-v3.1', 'meta/llama-3.3-70b-instruct', 'qwen/qwen3-coder-480b-a35b-instruct'], {
    docsUrl: 'https://docs.api.nvidia.com/', keyUrl: 'https://build.nvidia.com/',
  }),
  P('huggingface', 'Hugging Face Inference', 'openai', 'https://router.huggingface.co/v1', 'international', ['openai/gpt-oss-120b', 'Qwen/Qwen3-Coder-480B-A35B-Instruct', 'deepseek-ai/DeepSeek-V3.1', 'meta-llama/Llama-3.1-8B-Instruct'], {
    docsUrl: 'https://huggingface.co/docs/inference-providers', keyUrl: 'https://huggingface.co/settings/tokens',
  }),
  P('nebius', 'Nebius AI Studio', 'openai', 'https://api.studio.nebius.ai/v1', 'international', ['deepseek-ai/DeepSeek-V3', 'Qwen/Qwen3-Coder-480B-A35B-Instruct', 'meta-llama/Llama-3.3-70B-Instruct'], {
    docsUrl: 'https://docs.nebius.com/studio/inference', keyUrl: 'https://studio.nebius.com/settings/api-keys',
  }),
  P('hyperbolic', 'Hyperbolic', 'openai', 'https://api.hyperbolic.xyz/v1', 'international', ['deepseek-ai/DeepSeek-V3-0324', 'Qwen/Qwen3-Coder-480B-A35B-Instruct', 'meta-llama/Llama-3.3-70B-Instruct'], {
    docsUrl: 'https://www.hyperbolic.ai/docs/inference/overview', keyUrl: 'https://app.hyperbolic.xyz/settings',
  }),
  P('lambda', 'Lambda Inference', 'openai', 'https://api.lambda.ai/v1', 'international', ['deepseek-v3-0324', 'qwen3-coder-480b-a35b-instruct', 'llama-3.3-70b-instruct'], {
    docsUrl: 'https://docs.lambda.ai/', keyUrl: 'https://cloud.lambda.ai/api-keys',
    notes: 'Lambda 模型 ID 与可用性以控制台 /models 为准（beta）。',
  }),

  // ------------------------------------------------------------------ 聚合与路由
  P('openrouter', 'OpenRouter', 'openai', 'https://openrouter.ai/api/v1', 'aggregator', ['deepseek/deepseek-chat', 'deepseek/deepseek-r1', 'anthropic/claude-sonnet-4', 'openai/gpt-4.1', 'google/gemini-2.5-pro', 'qwen/qwen3-coder', 'z-ai/glm-4.5'], {
    docsUrl: 'https://openrouter.ai/docs', keyUrl: 'https://openrouter.ai/keys',
    notes: '一个 Key 调用数百个模型；模型 ID 形如 vendor/model，可在官网 Models 页复制。',
  }),
  P('vercel-ai-gateway', 'Vercel AI Gateway', 'openai', 'https://ai-gateway.vercel.sh/v1', 'aggregator', ['openai/gpt-4.1', 'anthropic/claude-sonnet-4', 'google/gemini-2.5-flash', 'deepseek/deepseek-r1', 'xai/grok-3'], {
    docsUrl: 'https://vercel.com/docs/ai-gateway', keyUrl: 'https://vercel.com/dashboard', notes: '支持统一模型 ID 与用量观测。',
  }),
  P('requesty', 'Requesty Router', 'openai', 'https://router.requesty.ai/v1', 'aggregator', ['openai/gpt-4.1', 'anthropic/claude-sonnet-4', 'google/gemini-2.5-pro', 'deepseek/deepseek-chat'], {
    docsUrl: 'https://docs.requesty.ai/', keyUrl: 'https://app.requesty.ai/api-keys',
  }),
  P('poe', 'Poe API', 'openai', 'https://api.poe.com/v1', 'aggregator', ['GPT-4.1', 'Claude-Sonnet-4', 'Gemini-2.5-Pro', 'DeepSeek-V3'], {
    docsUrl: 'https://creator.poe.com/docs/external-applications/openai-compatible-api', keyUrl: 'https://poe.com/api_key',
    notes: 'Poe 提供 OpenAI 兼容接口，模型名以 Poe 官网 /v1/models 或控制台为准。',
  }),
  P('helicone', 'Helicone AI Gateway', 'openai', 'https://ai-gateway.helicone.ai/v1', 'aggregator', ['gpt-4.1', 'claude-sonnet-4', 'gemini-2.5-flash', 'deepseek-chat'], {
    docsUrl: 'https://docs.helicone.ai/gateway/overview', keyUrl: 'https://us.helicone.ai/settings/api-keys',
  }),
  P('portkey', 'Portkey AI Gateway', 'openai', 'https://api.portkey.ai/v1', 'aggregator', ['gpt-4.1', 'claude-sonnet-4-20250514', 'gemini-2.5-pro'], {
    docsUrl: 'https://portkey.ai/docs', keyUrl: 'https://app.portkey.ai/', notes: '除 Portkey API Key 外通常还需要在模型配置头里提供虚拟 Key；可用自建网关模式。',
  }),
  P('cloudflare-ai-gateway', 'Cloudflare AI Gateway', 'openai', 'https://gateway.ai.cloudflare.com/v1/{account_id}/{gateway_name}/compat', 'aggregator', ['openai/gpt-4.1', 'anthropic/claude-sonnet-4', 'workers-ai/@cf/meta/llama-3.3-70b-instruct-fp8-fast'], {
    docsUrl: 'https://developers.cloudflare.com/ai-gateway/', keyUrl: 'https://dash.cloudflare.com/', notes: '把 Base URL 中的 {account_id} 与 {gateway_name} 替换为实际值；上游密钥在网关中配置。',
  }),
  P('cloudflare-workers-ai', 'Cloudflare Workers AI', 'openai', 'https://api.cloudflare.com/client/v4/accounts/{account_id}/ai/v1', 'cloud', ['@cf/meta/llama-3.3-70b-instruct-fp8-fast', '@cf/qwen/qwen3-30b-a3b-fp8', '@cf/deepseek-ai/deepseek-r1-distill-qwen-32b'], {
    docsUrl: 'https://developers.cloudflare.com/workers-ai/configuration/open-ai-compatibility/', keyUrl: 'https://dash.cloudflare.com/profile/api-tokens', notes: '替换 {account_id}；Key 为 Cloudflare API Token。',
  }),

  // ------------------------------------------------------------------ 国内大模型
  P('deepseek', 'DeepSeek', 'openai', 'https://api.deepseek.com/v1', 'china', [
    ['deepseek-flash', 'DeepSeek V4.1 Flash 1214', 1_048_576, 393_216],
    ['deepseek-v4-pro', 'DeepSeek V4 Pro 0813', 1_048_576, 393_216],
  ], {
    docsUrl: 'https://api-docs.deepseek.com/', keyUrl: 'https://platform.deepseek.com/api_keys',
    notes: '模型列表以 DeepSeek 官方 /models 接口的实时返回为准；旧版 deepseek-chat（V3）与 deepseek-reasoner（R1）已于 2026-07-24 停用。填写 API Key 后会自动拉取最新可用模型。',
  }),
  P('opencode-go', 'OpenCode Go', 'openai', 'https://opencode.ai/inference/go/openai/v1', 'china', ['deepseek-v4.1-flash', 'deepseek-v4.1', 'deepseek-v4'], {
    docsUrl: 'https://opencode.ai/docs/', notes: '本机已有配置沿用此预设；模型 ID 以 OpenCode Go 控制台为准。',
  }),
  P('alibaba-cn', '阿里云百炼 / 通义千问', 'openai', 'https://dashscope.aliyuncs.com/compatible-mode/v1', 'china', [['qwen-max', 'Qwen Max', 131_072], ['qwen-plus', 'Qwen Plus', 131_072], 'qwen-turbo', 'qwen3-coder-plus', 'qwen3-coder-480b-a35b-instruct', 'qwen-long'], {
    docsUrl: 'https://help.aliyun.com/zh/model-studio/compatibility-of-openai-with-dashscope', keyUrl: 'https://bailian.console.aliyun.com/',
  }),
  P('siliconflow-cn', '硅基流动 SiliconFlow', 'openai', 'https://api.siliconflow.cn/v1', 'china', ['deepseek-ai/DeepSeek-V3', 'deepseek-ai/DeepSeek-R1', 'Qwen/Qwen3-Coder-480B-A35B-Instruct', 'Qwen/Qwen2.5-Coder-32B-Instruct', 'THUDM/GLM-4.5'], {
    docsUrl: 'https://docs.siliconflow.cn/', keyUrl: 'https://cloud.siliconflow.cn/account/ak',
  }),
  P('moonshotai-cn', '月之暗面 Kimi', 'openai', 'https://api.moonshot.cn/v1', 'china', ['kimi-k2-0905-preview', 'kimi-k2-turbo-preview', 'kimi-latest', 'moonshot-v1-128k', 'moonshot-v1-32k', 'moonshot-v1-8k'], {
    docsUrl: 'https://platform.moonshot.cn/docs/', keyUrl: 'https://platform.moonshot.cn/console/api-keys',
  }),
  P('zhipuai', '智谱 BigModel', 'openai', 'https://open.bigmodel.cn/api/paas/v4', 'china', ['glm-4.5', 'glm-4.5-air', 'glm-4.5-flash', 'glm-4-plus', 'glm-4-flash'], {
    docsUrl: 'https://docs.bigmodel.cn/', keyUrl: 'https://open.bigmodel.cn/usercenter/apikeys',
  }),
  P('zai', 'Z.ai (GLM 国际)', 'openai', 'https://api.z.ai/api/paas/v4', 'china', ['glm-4.5', 'glm-4.5-air', 'glm-4.5-flash', 'glm-4.6'], {
    docsUrl: 'https://docs.z.ai/', keyUrl: 'https://z.ai/manage-apikey/apikey-list',
  }),
  P('minimax', 'MiniMax', 'openai', 'https://api.minimaxi.com/v1', 'china', ['MiniMax-M2', 'MiniMax-Text-01', 'abab6.5s-chat'], {
    docsUrl: 'https://platform.minimaxi.com/document', keyUrl: 'https://platform.minimaxi.com/user-center/basic-information/interface-key', notes: '国际站可改为 https://api.minimax.io/v1。',
  }),
  P('volcengine', '火山方舟（豆包）', 'openai', 'https://ark.cn-beijing.volces.com/api/v3', 'china', ['doubao-seed-1-6-250615', 'doubao-seed-code-preview-251028', 'doubao-1-5-pro-32k-250115', 'doubao-1-5-thinking-pro-250415'], {
    docsUrl: 'https://www.volcengine.com/docs/82379', keyUrl: 'https://console.volcengine.com/ark', notes: '模型 ID 可填官方模型名，或推理接入点 ID（ep-...）。',
  }),
  P('tencent-tokenhub', '腾讯云 TokenHub / 混元', 'openai', 'https://api.lkeap.cloud.tencent.com/v1', 'china', ['hunyuan-turbos-latest', 'hunyuan-t1-latest', 'hunyuan-large-latest', 'hunyuan-lite'], {
    docsUrl: 'https://cloud.tencent.com/document/product/1729', keyUrl: 'https://console.cloud.tencent.com/hunyuan/api-key',
    notes: '使用腾讯云 TokenHub（大模型知识引擎）的 OpenAI 兼容入口；若账号仍使用旧版混元域名，可改为 https://api.hunyuan.cloud.tencent.com/v1。',
  }),
  P('qianfan', '百度千帆文心', 'openai', 'https://qianfan.baidubce.com/v2', 'china', ['ernie-4.5-turbo-128k', 'ernie-4.5-8k-preview', 'ernie-x1-turbo-32k', 'ernie-4.0-8k'], {
    docsUrl: 'https://cloud.baidu.com/doc/qianfan-api/index.html', keyUrl: 'https://console.bce.baidu.com/qianfan/ais/console/applicationConsole/application',
  }),
  P('baichuan', '百川智能', 'openai', 'https://api.baichuan-ai.com/v1', 'china', ['Baichuan4-Turbo', 'Baichuan4', 'Baichuan3-Turbo', 'Baichuan3-Turbo-128k'], {
    docsUrl: 'https://platform.baichuan-ai.com/docs/api', keyUrl: 'https://platform.baichuan-ai.com/console/apikey',
  }),
  P('stepfun', '阶跃星辰 StepFun', 'openai', 'https://api.stepfun.com/v1', 'china', ['step-3', 'step-2-16k', 'step-2-mini', 'step-1v-8k', 'step-r1-v-mini'], {
    docsUrl: 'https://platform.stepfun.com/docs', keyUrl: 'https://platform.stepfun.com/interface-key',
  }),
  P('sensetime', '商汤日日新', 'openai', 'https://api.sensenova.cn/compatible-mode/v1', 'china', ['SenseNova-V6-Pro', 'SenseNova-V6-Turbo', 'SenseNova-V6-Reasoner'], {
    docsUrl: 'https://console.sensecore.cn/help/docs/model-as-a-service/nova/', keyUrl: 'https://console.sensecore.cn/',
  }),
  P('iflytek', '讯飞星火', 'openai', 'https://spark-api-open.xf-yun.com/v1', 'china', ['4.0Ultra', 'generalv3.5', 'max-32k', 'pro-128k', 'lite'], {
    docsUrl: 'https://www.xfyun.cn/doc/spark/HTTP调用文档.html', keyUrl: 'https://console.xfyun.cn/services/spark',
  }),
  P('lingyiwanwu', '零一万物 Yi', 'openai', 'https://api.lingyiwanwu.com/v1', 'china', ['yi-lightning', 'yi-large', 'yi-medium', 'yi-vision-v2'], {
    docsUrl: 'https://platform.lingyiwanwu.com/docs', keyUrl: 'https://platform.lingyiwanwu.com/apikeys',
  }),
  P('modelscope', '魔搭 ModelScope', 'openai', 'https://api-inference.modelscope.cn/v1', 'china', ['Qwen/Qwen3-Coder-480B-A35B-Instruct', 'deepseek-ai/DeepSeek-V3.1', 'Qwen/Qwen2.5-Coder-32B-Instruct'], {
    docsUrl: 'https://modelscope.cn/docs/model-service/API-Inference/intro', keyUrl: 'https://modelscope.cn/my/myaccesstoken',
  }),
  P('gitee-ai', 'Gitee AI', 'openai', 'https://ai.gitee.com/v1', 'china', ['Qwen3-Coder-480B-A35B-Instruct', 'DeepSeek-V3', 'DeepSeek-R1', 'Qwen2.5-Coder-32B-Instruct'], {
    docsUrl: 'https://ai.gitee.com/docs', keyUrl: 'https://ai.gitee.com/user-center/api-keys',
  }),
  P('ppio', 'PPIO 派欧云', 'openai', 'https://api.ppinfra.com/v3/openai', 'china', ['deepseek/deepseek-v3.1', 'deepseek/deepseek-r1-0528', 'qwen/qwen3-coder-480b-a35b-instruct', 'meta-llama/llama-3.3-70b-instruct'], {
    docsUrl: 'https://www.ppinfra.com/docs', keyUrl: 'https://app.ppinfra.com/cloud', notes: 'baseUrl 以控制台「OpenAI 兼容」示例为准，部分账号为 https://api.ppio.com/openai/v1。',
  }),
  P('novita-ai', 'Novita AI', 'openai', 'https://api.novita.ai/v3/openai', 'international', ['deepseek/deepseek-v3.1', 'deepseek/deepseek-r1-0528', 'qwen/qwen3-coder-480b-a35b-instruct', 'meta-llama/llama-3.3-70b-instruct'], {
    docsUrl: 'https://novita.ai/docs', keyUrl: 'https://novita.ai/settings/key-management',
  }),

  // ------------------------------------------------------------------ 云厂商与其他
  P('azure', 'Azure OpenAI（微软云）', 'openai', 'https://{resource}.openai.azure.com/openai/v1', 'cloud', [], {
    docsUrl: 'https://learn.microsoft.com/azure/ai-foundry/openai/how-to/switching-endpoints', keyUrl: 'https://portal.azure.com/',
    notes: '把 {resource} 换为资源名，模型 ID 填部署名（deployment）；StarUp 对 azure 预设自动使用 api-key 请求头。',
  }),
  P('azure-ai-foundry', 'Azure AI Foundry / Model Inference', 'openai', 'https://{resource}.services.ai.azure.com/models', 'cloud', [], {
    docsUrl: 'https://learn.microsoft.com/azure/ai-foundry/concepts/foundry-models-overview', keyUrl: 'https://ai.azure.com/',
    notes: '把 {resource} 换为 Foundry 资源名；部分模型需在部署时指定 api-version 查询参数，可直接写进 Base URL。',
  }),
  P('google-vertex', 'Google Vertex AI', 'openai', 'https://{location}-aiplatform.googleapis.com/v1/projects/{project}/locations/{location}/endpoints/openapi', 'cloud', ['google/gemini-2.5-pro', 'google/gemini-2.5-flash', 'anthropic/claude-sonnet-4@20250514'], {
    docsUrl: 'https://cloud.google.com/vertex-ai/generative-ai/docs/multimodal/call-vertex-using-openai-library',
    notes: '把 {location}、{project} 替换为实际区域与项目；API Key 一栏填 Google Cloud OAuth2 Access Token（gcloud auth print-access-token 获取，有效期约 1 小时）。需要长期凭据时建议经 LiteLLM 网关接入。',
  }),
  P('bedrock-via-litellm', 'AWS Bedrock（经 LiteLLM 网关）', 'openai', 'http://localhost:4000/v1', 'gateway', ['bedrock/anthropic.claude-sonnet-4-v1:0', 'bedrock/amazon.nova-pro-v1:0', 'bedrock/meta.llama3-3-70b-instruct-v1:0'], {
    docsUrl: 'https://docs.litellm.ai/docs/providers/bedrock', notes: 'Bedrock 使用 AWS SigV4 签名；用 LiteLLM 网关代理后以 OpenAI 兼容方式接入。',
  }),
  P('databricks', 'Databricks Foundation Models', 'openai', 'https://{workspace}.cloud.databricks.com/serving-endpoints', 'cloud', [], {
    docsUrl: 'https://docs.databricks.com/aws/en/machine-learning/foundation-model-apis/', notes: '替换 {workspace}；模型填 serving endpoint 名；Key 为 Databricks PAT。',
  }),

  // ------------------------------------------------------------------ 本地推理
  P('ollama', 'Ollama（本机）', 'ollama', 'http://localhost:11434', 'local', ['qwen2.5-coder:7b', 'qwen3:8b', 'deepseek-r1:7b', 'deepseek-r1:14b', 'llama3.2:3b', 'devstral:latest'], {
    docsUrl: 'https://github.com/ollama/ollama/blob/main/docs/api.md', requiresApiKey: false, notes: '无需 API Key；模型 ID 为 ollama list 中的 NAME。',
  }),
  P('lmstudio', 'LM Studio（本机）', 'openai', 'http://localhost:1234/v1', 'local', ['local-model'], {
    docsUrl: 'https://lmstudio.ai/docs/api/openai-compatible', requiresApiKey: false, notes: '在 LM Studio 中启动 Local Server；模型 ID 填加载的模型标识，Key 可留空或任意值。',
  }),
  P('vllm', 'vLLM', 'openai', 'http://localhost:8000/v1', 'local', ['Qwen/Qwen3-Coder-30B-A3B-Instruct', 'deepseek-ai/DeepSeek-V3'], {
    docsUrl: 'https://docs.vllm.ai/en/latest/serving/openai_compatible_server.html', requiresApiKey: false, notes: 'vLLM 的 OpenAI 兼容服务；启动时加 --served-model-name 可自定义模型 ID。',
  }),
  P('llamacpp', 'llama.cpp server', 'openai', 'http://localhost:8080/v1', 'local', ['gpt-oss-20b', 'qwen3-coder'], {
    docsUrl: 'https://github.com/ggml-org/llama.cpp/tree/master/tools/server', requiresApiKey: false, notes: 'llama-server 的 OpenAI 兼容端点。',
  }),
  P('sglang', 'SGLang', 'openai', 'http://localhost:30000/v1', 'local', ['Qwen/Qwen3-Coder-30B-A3B-Instruct'], {
    docsUrl: 'https://docs.sglang.ai/basic_usage/openai_api_completions.html', requiresApiKey: false,
  }),
  P('localai', 'LocalAI', 'openai', 'http://localhost:8080/v1', 'local', ['qwen2.5-coder'], {
    docsUrl: 'https://localai.io/features/openai-functions/', requiresApiKey: false, notes: '与 llama.cpp 默认端口相同；同时只运行一个。',
  }),
  P('jan', 'Jan', 'openai', 'http://localhost:1337/v1', 'local', ['janhq/Jan-v1-4B'], {
    docsUrl: 'https://jan.ai/docs/api', requiresApiKey: false,
  }),

  // ------------------------------------------------------------------ 自建网关
  P('litellm-proxy', 'LiteLLM Proxy（自建）', 'openai', 'http://localhost:4000/v1', 'gateway', ['gpt-4.1', 'claude-sonnet-4', 'gemini-2.5-pro', 'deepseek-chat', 'ollama/qwen2.5-coder:7b'], {
    docsUrl: 'https://docs.litellm.ai/docs/proxy/quick_start', requiresApiKey: false, notes: 'LiteLLM 把 100+ 供应商（含 Bedrock、Vertex、Azure、Ollama）统一成 OpenAI 兼容接口；本地默认无需 Key，开启 master key 后填入。',
  }),
  P('one-api', 'One API / New API（自建）', 'openai', 'http://localhost:3000/v1', 'gateway', ['gpt-4.1', 'claude-sonnet-4', 'gemini-2.5-pro', 'deepseek-chat'], {
    docsUrl: 'https://github.com/songquanpeng/one-api', requiresApiKey: false, notes: '把 Base URL 改成你的 One API / New API 地址；模型为渠道中配置的模型名。',
  }),
  P('github-copilot', 'GitHub Copilot（本地网关）', 'openai', 'http://localhost:4141/v1', 'gateway', ['gpt-4.1', 'claude-sonnet-4', 'o3-mini', 'gemini-2.5-pro'], {
    docsUrl: 'https://github.com/ericc-ch/copilot-api', requiresApiKey: false, notes: 'GitHub Copilot 没有官方 API Key 直连接口；部署 copilot-api 等本地 OpenAI 兼容网关并登录 GitHub 订阅账号后即可在此接入（网关负责登录与令牌刷新）。',
  }),
  P('openai-compatible', '自定义（OpenAI 兼容）', 'openai', 'http://localhost:8080/v1', 'gateway', [], {
    requiresApiKey: false, notes: '任何 OpenAI 兼容端点：填 Base URL 与模型 ID 即可；需要鉴权时再填 Key。',
  }),
  P('opencode', 'OpenCode Zen', 'openai', 'https://opencode.ai/zen/v1', 'aggregator', ['grok-code', 'kimi-k2', 'claude-sonnet-4-5', 'gpt-5-codex'], {
    docsUrl: 'https://opencode.ai/docs/zen/', notes: 'OpenCode Zen 按量模型入口；模型 ID 以 OpenCode 控制台为准。',
  }),
];

const PRESET_MAP = new Map(PROVIDER_PRESETS.map((p) => [p.id, p]));

/** 兼容 2.2 早期版本保存过的旧预设 id。 */
export const LEGACY_PRESET_ALIASES: Record<string, string> = {
  together: 'togetherai',
  fireworks: 'fireworks-ai',
  siliconflow: 'siliconflow-cn',
  zhipu: 'zhipuai',
  moonshot: 'moonshotai-cn',
  hunyuan: 'tencent-tokenhub',
  dashscope: 'alibaba-cn',
  spark: 'iflytek',
  lingyi: 'lingyiwanwu',
  novita: 'novita-ai',
  'azure-openai': 'azure',
  litellm: 'litellm-proxy',
  'vertex-via-litellm': 'litellm-proxy',
};

export function getPreset(id: string): ProviderPreset | undefined {
  return PRESET_MAP.get(LEGACY_PRESET_ALIASES[id] || id);
}

export function catalogView(): ProviderCatalogView {
  return { protocols: PROTOCOL_OPTIONS, categories: CATEGORY_OPTIONS, presets: PROVIDER_PRESETS };
}

/** 按厂家 id 推断默认协议（用于向后兼容旧的 provider 值）。 */
export function inferProtocol(provider: string): ProviderProtocol {
  if (provider === 'anthropic') return 'anthropic';
  if (provider === 'google' || provider === 'gemini') return 'gemini';
  if (provider === 'ollama') return 'ollama';
  return 'openai';
}

export function providerLabel(provider: string): string {
  return PRESET_MAP.get(provider)?.label || provider || '自定义';
}

/** Anthropic / Gemini / Ollama 原生协议下从模型列表解析的常用默认 Base URL。 */
export function defaultBaseUrlForPreset(provider: string): string {
  return PRESET_MAP.get(provider)?.baseUrl || `http://localhost:8080/v1`;
}
