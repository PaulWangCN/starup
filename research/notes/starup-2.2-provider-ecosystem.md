# StarUp 2.2 模型接入中心：开源供应商生态、协议策略与供应商目录

> 调研日期：2026-12-22（Asia/Shanghai）  
> 目标：为 StarUp 2.2 模型接入中心提供可落地的供应商预设、协议适配与元数据方案。  
> 证据口径：优先采用厂商官方文档与项目官方仓库；模型 id、价格、上下文窗口取自 `models.dev/api.json` 在当日的实时快照，或官方文档明确示例。模型目录变化很快，所有模型名均应视为“示例快照”，不是永久契约。
> 读法：第 1–3 节是策略，第 4 节是可直接录库的目录，第 5 节是建议首版内置的 48 个 id，第 6 节是特殊适配，第 7 节列出未核实项，第 8 节是关键来源。

---

## 1. 结论摘要

1. **采用“三类主协议 + 特例处理器”即可覆盖绝大多数供应商**：`openai-compatible`、`anthropic-messages`、`google-gemini`。官方 OpenAI 与 Anthropic 分别优先使用各自原生协议；Gemini 建议原生优先，同时把 Google 官方 OpenAI 兼容端点作为备选 profile。
2. **供应商（Provider）与端点 profile（协议 + Base URL + 鉴权）分层**。同一个供应商可以有多种协议，例如 `deepseek` 同时有 OpenAI 与 Anthropic 入口，`google-vertex` 同时提供 Gemini、第三方模型与 Claude；同一供应商的国内站、国际站、Coding Plan、Token Plan 应是不同 profile，而不是复制成互不相关的概念。
3. **元数据是可刷新的目录数据，不是硬编码常量**。参照 `models.dev` 的 provider/model 结构，把上下文、最大输出、模态、工具调用、推理、价格等能力放进模型表；供应商层只放协议、地址、鉴权、路径拼接与兼容开关。
4. **最大的坑不在“适配 OpenAI 格式”，而在 URL 拼接、鉴权变体、促销/套餐端点与模型 id 规范**：
   - 官方 SDK 的 `base_url` 有的不含 `/v1`（Anthropic 系、Together 原生 SDK），有的必须带业务前缀（DeepInfra 的 `/v1/openai`、Cohere 的 `/compatibility/v1`、Cloudflare 的账户路径、Azure 的 `/openai/v1/`）；目录字段与官方示例可能相差一段路径。
   - Portkey 等网关卡不能用单一 Bearer 覆盖，需要多 header 或配置对象。
   - Azure、Vertex、Cloudflare 需要资源名 / 项目 / 区域 / 账户 id 占位符。
   - Perplexity 正在从 Sonar Chat Completions 迁往 Agent API；GitHub Models 已退役，不能作为可用预设。
5. **首版建议内置 48 个预设 id**（见第 5 节）：OpenAI-compatible 35、Anthropic-compatible 2、Gemini native 1、Azure/云特殊鉴权 3、本地/自托管 6、迁移特例 1。国际站、镜像站与更多本地网关作为可选扩展或同一供应商的 profile。
6. **本地模型必须支持“未知元数据”**：用户拉取的 GGUF/MLX 模型没有统一目录，ollama / LM Studio / vLLM / llama.cpp / LocalAI 的模型 id、上下文长度和工具调用能力取决于本地实例，必须支持动态拉取与逐模型手动覆盖。

---

## 2. 开源项目可借鉴之处

| 项目 | 做法与证据 | 对 StarUp 2.2 的可借鉴点 |
|---|---|---|
| **LiteLLM** | 用 `provider/model` 路由到 100+ 供应商；`openai/<model>` + `api_base` 可接任意 OpenAI-compatible 服务；对 hosted vLLM、llamafile、Ollama 等本地服务单独处理密钥占位；Proxy 提供统一 OpenAI 入口；OpenCode Go 文档明确按模型选择 OpenAI Responses / Anthropic Messages / Google 原生上游格式。来源：[Providers](https://docs.litellm.ai/docs/providers)、[OpenAI-compatible](https://docs.litellm.ai/docs/providers/openai_compatible)、[OpenCode Go](https://docs.litellm.ai/docs/providers/opencode_go)、[Proxy Quick Start](https://docs.litellm.ai/docs/proxy/quick_start) | ① 适配器与模型解耦，模型决定上游协议；② “OpenAI-compatible 兜底 + 原生协议提升体验”；③ 本地服务不必伪造真实密钥；④ 支持通过本地 LiteLLM Proxy 接入尚未原生支持的长尾协议。 |
| **models.dev** | 开源 provider/model 目录，实时 API 为 `https://models.dev/api.json`；provider 字段有 `id,name,api,npm,env,doc`，model 字段有 `id,name,family,attachment,reasoning,reasoning_options,tool_call,structured_output,temperature,modalities,open_weights,limit,cost,canonical_model_id` 等；README 在调研时仍标注 v2 为实验性。来源：[GitHub](https://github.com/anomalyco/models.dev)、[实时目录](https://models.dev/api.json) | 直接作为种子目录与字段蓝本：模型能力、上下文/输出上限、价格、开源权重、推理/工具调用、输入输出模态；把“规范模型 id”与供应商别名分开，避免同一模型在多家重复维护定价和能力。 |
| **One API** | 单二进制把多家模型统一为 OpenAI 风格接口，再分发 key/渠道；README 列有 OpenAI、Azure、Anthropic Claude、Google Gemini、DeepSeek、字节豆包、ChatGLM、文心一言、讯飞星火、通义千问、360 智脑、腾讯混元等；用渠道（channel）承载一个供应商账号/凭据。来源：[songquanpeng/one-api](https://github.com/songquanpeng/one-api) | “供应商账号（凭据）—模型—渠道映射”的分离适合 StarUp：一个凭据可暴露多个模型；也提示了自定义/代理渠道的必要性。 |
| **New API** | One API 的大模型网关分支，支持 OpenAI、Anthropic、Gemini、Azure、智谱、通义、豆包、DeepSeek、Ollama 等；支持不同分组、渠道优先级与模型重定向，且可一键部署。来源：[QuantumNous/new-api](https://github.com/QuantumNous/new-api) | 需要“渠道优先级/回退”和“模型别名重定向”的扩展位；对 StarUp 首版来说可先预留字段，不把路由逻辑写死进 UI。 |
| **Cherry Studio** | 桌面客户端同时维护内置厂商列表与 OpenAI-compatible 自定义入口，并支持多 key 轮询、代理、模型列表自动拉取；其文档/Wiki 列出了 OpenAI、Gemini、Anthropic、Azure、Vertex、Ollama、Groq、DeepSeek、Qwen、Moonshot 等。来源：[GitHub](https://github.com/CherryHQ/cherry-studio)、[官方文档](https://cherryai.com/docs/en/) | 模型接入中心应是“内置预设 + 自定义 OpenAI-compatible + 本地服务 + 自动发现模型”四合一；预设尽量预填，但模型列表必须可刷新/可手填。 |
| **Dify** | 插件化供应商；模型供应商文档区分 **predefined-model**（一套凭据，凭据类型内模型都可用）与 **customizable-model**（每个模型实例单独配置模型名称、base URL、部署参数），一个插件里可混用两种。来源：[创建新模型供应商](https://docs.dify.ai/en/develop-plugin/dev-guides-and-walkthroughs/creating-new-model-provider)、[模型供应商](https://docs.dify.ai/en/cloud/use-dify/workspace/model-providers) | Provider 层保存“凭据类型 + 统一凭据字段”；Model/Deployment 层保存模型名、上下文、输出上限与部署参数。StarUp 不必立即插件化，但数据模型应支持以后外挂供应商。 |
| **Open WebUI** | 同时直连 Ollama 与 OpenAI-compatible 服务，可用多组 base URL/密钥接入多个 OpenAI 端点；最新快速开始把本地与前缀式云服务并列；Completions/Responses 文档说明了 `/openai/chat/completions`、`/api/chat/completions` 与原生 Anthropic 消息接口的边界。来源：[快速开始](https://docs.openwebui.com/getting-started/quick-start/connect-a-provider)、[Completions API](https://docs.openwebui.com/reference/api/completions) | 同一工作区混用“本地模型 + 云 + 聚合器”是常态；本地模型发现（Ollama tags）与云端 `/models` 分开处理；对原生协议（如 Anthropic Messages）不要假设统一经过 OpenAI 转换层。 |
| **Cline** | 内置 OpenRouter、Anthropic、OpenAI、Google Gemini、AWS Bedrock、Azure、GCP Vertex、DeepSeek、Ollama、LM Studio 等，并允许任意 OpenAI-compatible 端点；支持为单个模型覆盖 Max Output Tokens、Context Window、图片输入、Computer Use、输入/输出价格。来源：[GitHub](https://github.com/cline/cline)、[OpenAI Compatible](https://docs.cline.bot/provider-config/openai-compatible) | 提供“按模型覆盖元数据”的 UI 范式：自动发现的上下文/价格若不准，用户可手工修正；上下文窗口与最大输出必须是可编辑字段，而不是写死在代码里。 |
| **Roo Code** | 文档将各家协议直接暴露（OpenAI、OpenAI-compatible、Anthropic、Gemini、OpenRouter、Ollama、LM Studio、Bedrock、Vertex、Azure 等）；官方说明只支持 native tool calling、没有 XML 回退，因此部分不完整兼容或工具能力有缺陷的模型不可用。来源：[Provider 文档](https://docs.roocode.com/providers)、[OpenAI Compatible](https://docs.roocode.com/providers/openai-compatible) | 不能只看“返回 200 就算兼容”：要检查流式、tool calls、reasoning 字段与多模态。StarUp 的模型配置应逐项记录兼容测试结果（chat / stream / tool_call / reasoning / vision / structured_output），并可标记“不推荐用于 Agent”。 |
| **Aider** | 对于 llama.cpp/Ollama 等本地服务，用 OpenAI-compatible base（如 `http://localhost:8080/v1`）；使用 `.aider.model.metadata.json` 记录 `max_tokens`、`max_input_tokens`、`max_output_tokens`、`input_cost_per_token`、`output_cost_per_token`、`litellm_provider`、`mode` 等。来源：[OpenAI-compatible](https://aider.chat/docs/llms/openai-compat.html)、[模型元数据](https://aider.chat/docs/config/adv-model-settings.html) | 上下文窗口常是本地模型接入的硬约束：需要把“输入上限 / 输出上限 / 计费输入输出”分开存；提供用户级 metadata 覆盖文件或表单覆盖，并给默认输出配额单独设上限。 |
| **Continue** | 配置用 `provider/model` 标识；模型角色（chat、edit、apply、embed、rerank、autocomplete）可指向不同模型；支持 OpenAI、Ollama、Anthropic 等 provider，也能按模型声明 capabilities。来源：[模型 Providers 总览](https://docs.continue.dev/customize/model-providers/overview)、[OpenAI Provider](https://docs.continue.dev/customize/model-providers/top-level/openai) | 同一个已配置模型可在 StarUp 内承担不同任务角色；元数据要能表达 `/v1/models` 返回不了的“用途”和“角色”，并允许用户为某工作区覆盖默认模型。 |

### 2.1 建议的 StarUp 数据模型（落地草案）

```text
ProviderProfile（接入实例 / 端点 profile）
  id                  稳定 slug，例如 "deepseek" / "siliconflow-cn"
  providerId          供应商家族，例如 "deepseek"
  displayName         中文显示名，例如 "DeepSeek（深度求索）"
  protocol            "openai-compatible" | "anthropic-messages" | "google-gemini" | 未来扩展
  sdkBaseUrl          展示/给 SDK 用的 base URL（保留官方口径）
  apiPrefix           规范化前缀，例如 OpenAI 侧必然包含 /v1、/api/v3、/api/paas/v4 等业务前缀
  endpointTemplate    可选，如 "https://{region}-aiplatform.googleapis.com/v1/projects/{project}/..."
  pathJoinRule        "append:/chat/completions" | "append:/messages" | "vertex:rawPredict" 等
  auth                { type: "bearer" | "x-api-key" | "api-key-header" | "oauth2" | "multi-header" | "none", ... }
  fixedHeaders        固定 header，例如 anthropic-version、x-portkey-provider
  placeholders        region / projectId / location / accountId 等变量及校验规则
  category            国内 | 国际 | 聚合 | 本地 | 云厂商 | 路由网关（可多选）
  regionScope         如 cn / global / eu / us / self-hosted
  docsUrl
  status              stable | beta | legacy | retired | 需核实
  discovery           { kind: "openai-models" | "ollama-tags" | "lmstudio-models" | "manual", url }
  extraBodyDefaults / compatibleFlags / timeouts / customHeaders

Model（能力与定价元数据，按 providerProfileId + modelId 唯一）
  modelId             实际请求时填的 id/部署名
  canonicalModelId    归一化模型，如 deepseek-ai/DeepSeek-V4.1-Flash-1214 → deepseek-v4.1-flash-1214
  displayName         可选，UI 可回退 modelId
  source              "models.dev" | "provider-api" | "manual" | "local"
  inputModalities / outputModalities
  contextWindow / maxOutputTokens
  capabilities         reasoning, toolCall, structuredOutput, temperature, attachment, stream, interleaved...
  pricing              input/output/cacheRead/cacheWrite/reasoning（每百万 token，标明币种与单位）
  openWeights
  releaseDate / lastUpdated
  metadataOverridden  用户是否覆盖过；是否被隐藏/收藏
```

- **归一化**：`canonicalModelId` 只用于统计与能力映射，不改变发送给供应商的 `model` 字符串。比如 Fireworks 要发送 `accounts/fireworks/routers/...`，ModelScope 要发送 `deepseek-ai/DeepSeek-V4.1-Flash-1214`，Azure 要发送部署名。
- **价格**：`models.dev` 的 `cost` 为目录数值快照（常见口径为每百万 token 的美元计费，但应按其字段说明与当前渠道核对）。界面应注明“参考目录价，实际以账单单为准”；Coding Plan / Token Plan / 订阅套餐不适用线性 token 价格。
- **来源标记**：UI 区分 `自动发现`、`目录快照`、`用户手填`；用户覆盖后刷新目录不应静默覆盖。

---

## 3. 协议适配策略

### 3.1 主协议矩阵

| 协议 | 典型请求 | 主要鉴权 | StarUp 内部消息映射 | 代表供应商 |
|---|---|---|---|---|
| `openai-compatible` | `POST {apiBase}/chat/completions`；部分新服务也支持 `/responses` | 通常 `Authorization: Bearer <key>`，少数用 `api-key` header 或网关专用 header | StarUp 内部消息 → `messages[{role,content}]`；流式解析 `choices[].delta`，合并 `content`、`reasoning_content`/`reasoning`、`tool_calls`、usage | OpenAI、DeepSeek、Ollama、OpenRouter、Groq、Together 等绝大多数 |
| `anthropic-messages` | `POST {anthropicBase}/v1/messages` | `x-api-key` + `anthropic-version`；网关可能改写为 Bearer | system 提取为顶层 `system`；`messages` 的 user/assistant content blocks；`max_tokens` 必填；tool_use/tool_result blocks；SSE `message_start`、`content_block_delta` 等 | Anthropic、DeepSeek Anthropic 入口、智谱/Z.AI Anthropic 入口、MiniMax、Ollama/LM Studio/vLLM 的兼容层、Vertex Claude |
| `google-gemini` | `POST {googleBase}/models/{model}:generateContent`；流式 `:streamGenerateContent?alt=sse` | `x-goog-api-key: <key>`（优于 query 里的 `?key=`）；Vertex 用 OAuth2 并替换为项目/区域端点 | `systemInstruction` + `contents[].parts`；角色 user/model；functionCall/functionResponse；流式 `candidates[].content.parts` | Google Gemini；Vertex Gemini 同族但鉴权与端点不同 |

选型建议：

- **OpenAI**：原生 Chat Completions 可先跑通，但官方文档已把 Responses 放在主推位置；若 StarUp 的 Agent 需要内置工具、computer use、状态化多轮等能力，应为 OpenAI 增加 `openai-responses` profile/适配器（或在 LiteLLM Proxy 后面统一），不要假设所有模型在 Chat Completions 上能力等价。
- **Anthropic**：务必原生支持 `anthropic-messages`（或至少一个可靠转换层）；仅用 OpenAI 兼容层会丢 thinking/tool blocks、缓存和版本语义。首版可以把其他供应商的 Anthropic 入口作为“同一供应商的第二协议”，而不是另起品牌。
- **Gemini**：原生协议适合长上下文、函数调用、thinking budget 等原生字段；Google 官方同时提供 OpenAI 兼容层，适合作为快速兜底：`https://generativelanguage.googleapis.com/v1beta/openai/` + `POST /chat/completions`。Vertex 不能直接用这个兼容层，需要项目/区域/OAuth2。

### 3.2 Base URL 与路径拼接规则

**建议在内部存“API 前缀 + 资源路径”而不是一个裸 URL 后到处 `+ "/v1"`。** 本笔记表格中的 Base URL 尽量沿用官方 SDK 示例或 `models.dev` 的 `api` 字段；两者口径不同处已在备注点明。适配器应有 `endpointTemplate` 或 `pathJoinRule`，并按供应商做显式配置：

| 类型 | 正确示例 | 常见错误 |
|---|---|---|
| OpenAI 兼容（含版本前缀） | `https://api.deepseek.com` + `/chat/completions`；`https://dashscope.aliyuncs.com/compatible-mode/v1` + `/chat/completions`；`https://api.fireworks.ai/inference/v1` + `/chat/completions` | 在 `.../api/paas/v4` 后再加 `/v1`；在 `.../compatible-mode/v1` 后重复加 `/v1` |
| OpenAI 兼容（特殊根） | DeepInfra：`https://api.deepinfra.com/v1/openai` + `/chat/completions`；Cohere：`https://api.cohere.ai/compatibility/v1` + `/chat/completions`；Perplexity 旧 Sonar：`https://api.perplexity.ai` + `/chat/completions`（**无 `/v1`**） | 统一按 `base + "/v1/chat/completions"` 拼，导致 DeepInfra 错、Cohere 错、Perplexity 错 |
| Anthropic 官方 SDK 口径 | `base_url="https://api.anthropic.com"`，SDK 追加 `/v1/messages`；DeepSeek `base_url="https://api.deepseek.com/anthropic"`，SDK 追加 `/v1/messages` | 把 `base_url` 当成最终 endpoint，或对已是 `/anthropic/v1` 的字段再追加 `/v1/messages` |
| MiniMax Anthropic（models.dev 口径） | `https://api.minimax.io/anthropic/v1` + `/messages` | 拼成 `.../anthropic/v1/v1/messages` |
| Gemini native | `https://generativelanguage.googleapis.com/v1beta` + `/models/{model}:generateContent` | 拼 `/v1beta/models/...` 时重复版本；把模型名塞进 JSON body 而不是 URL path |
| Vertex AI | `https://{LOCATION}-aiplatform.googleapis.com/v1/projects/{PROJECT_ID}/locations/{LOCATION}/publishers/{publisher}/models/{MODEL}:generateContent` 或 `:rawPredict` | 使用 `generativelanguage.googleapis.com` + Gemini API key；忽略 location/project 占位符 |
| Azure OpenAI | `https://{RESOURCE}.openai.azure.com/openai/v1/` + `/chat/completions`（v1 API） | 继续拼接旧式 `/openai/deployments/{deployment}/chat/completions?api-version=...` 而混用两套协议；把目录模型 id 当部署名 |
| Cloudflare Workers AI | `https://api.cloudflare.com/client/v4/accounts/{ACCOUNT_ID}/ai/v1` + `/chat/completions` | 漏 ACCOUNT_ID 或把账户 ID 写进 API Key |
| 网关/自托管 | Portkey `https://api.portkey.ai/v1` + `/chat/completions`；LiteLLM Proxy `http://localhost:4000/v1` + `/chat/completions` | 假设所有网关都只用一个 Bearer；忽略虚拟 key / provider header |

补充细则：

- **尾斜杠**：Fireworks 在 `models.dev` 的 `api` 为 `https://api.fireworks.ai/inference/v1/`（带尾斜杠），官方文档常用无尾斜杠形式；拼接前应 `rstrip('/')` 规范化。请求模型 id 可能是 `accounts/fireworks/models/...` 或 `accounts/fireworks/routers/...`，并不等同于基础模型 slug。
- **`models.dev` 的 `api` 不是统一可直拼的 endpoint**：OpenAI、Fireworks 等是完整版本前缀；Anthropic 官方为 `空`（走 SDK 默认）；MiniMax 是包含 `/v1` 的 `.../anthropic/v1`；Novita 的 `api` 为 `.../openai` 而官方示例用 `.../openai/v1`；Hugging Face 是 `.../v1`。种子导入时必须维护每个供应商的 join 规则并做连通性测试，不能对 `api` 字段盲拼。
- **推理字段**：OpenAI-compatible 世界里有 `reasoning_content`、`reasoning`、`reasoning_effort`、`thinking` 等差异；适配器需透传未知字段并把推理内容从展示正文中分离。对不能识别的扩展字段默认透传，不要丢弃。
- **流式与错误**：SSE 分片、`data: [DONE]`、Anthropic event 类型、Gemini SSE 格式不同；错误体也各不相同（401/403/429 含义、重试建议、配额类别）。供应商 profile 需要独立错误归一化与超时配置。
- **模型发现**：OpenAI 兼容服务通常 `GET {apiBase}/models`；Ollama 是 `GET /api/tags`；LM Studio 有 `/v1/models`；vLLM、llama.cpp 也提供 `/v1/models`。远端目录可能不返回上下文/价格，本地目录更可能完全缺失，必须允许手动补全与覆盖。

### 3.3 鉴权变体

| 鉴权形态 | 适用 | 实现要点 |
|---|---|---|
| `Authorization: Bearer` | OpenAI、DeepSeek、Groq、xAI、Together、OpenRouter、绝大多数国内 OpenAI-compatible | 最常见的 key 形态；不要把 `Bearer` 硬编码进存储的 key |
| `x-api-key` + `anthropic-version` | Anthropic Messages；部分 Anthropic 网关 | 官方 Anthropic 2026-10-21 迁移文档要求 REST header `anthropic-version: 2026-10-21`（旧 SDK 发 `2023-06-01`）；第三方 Anthropic-compatible 可能只认 `2023-06-01`。因此版本头应作为 profile 字段可配置。 |
| `x-goog-api-key` | Gemini Generative Language API | 官方 REST 示例；避免把 key 放进 URL query（会进日志）。 |
| `api-key` header 或 Entra ID Bearer | Azure OpenAI / Foundry | key 模式用 `api-key: <key>`；Entra 模式用 `Authorization: Bearer <token>`，token 需来自服务主体/托管身份并具备认知服务 OpenAI 角色。两种模式在 UI 上分开。 |
| OAuth2 / 服务账号（ADC） | Google Vertex（Gemini、Claude、第三方模型） | 需要项目、区域与 OAuth2 access token；不能直接复用 Gemini API key；需要凭据文件/环境变量/服务账号托管。 |
| 多 header / 配置对象 | Portkey、部分企业网关 | Portkey 需要 `x-portkey-api-key` + `x-portkey-provider` + 上游 `Authorization`，或 `x-portkey-virtual-key` / `x-portkey-config`；单 Bearer 表单无法表达。 |
| 无密钥或可选密钥 | Ollama、LM Studio、vLLM、llama.cpp、LocalAI | 默认可无 key；部分部署启用 `--api-key`，适配器应允许“空值”且不强行要求用户填假 key；Ollama Anthropic 兼容层要求非空 `ANTHROPIC_AUTH_TOKEN`，任意值均可。 |
| 占位符路径 / 账户级 token | Cloudflare、Azure、Vertex | Base URL 或模板中有 `{ACCOUNT_ID}`、`{RESOURCE}`、`{PROJECT_ID}`、`{LOCATION}`；表单先收集这些变量再拼 URL，并做前缀/字符校验。 |

### 3.4 Anthropic 版本头与多协议并存

- Anthropic 官方迁移文档（2026-12-02）：旧 API version `2023-06-01` 正被 `2026-10-21` 替换；原生 REST 需发送 `anthropic-version: 2026-10-21`。SDK 会发送与自己版本匹配的头，旧 SDK 仍可能发 `2023-06-01`。
- 对 **StarUp 自研 Anthropic 适配器**：默认使用 `2026-10-21` 访问官方 API；对第三方 Anthropic-compatible 通道把版本 header 做成字段，默认值可设为 `2023-06-01` 或由供应商 profile 指定，并提供“测试连接”验证。不要一个全局常量打天下。
- 对 **Coding Plan/Claude Code 兼容端点**（智谱、Z.AI 等）：其官方说明通常面向 Claude Code 配置，可能只对特定订阅开放、限模型；StarUp 应把它视为独立 profile（计费/配额不同），默认不混入标准按量模型列表。

### 3.5 多协议供应商的路由建议

- 普通用户选择的是“供应商 + 模型”；运行时从 `model.protocol`（或 `providerProfile.protocol`）取适配器。同一个供应商如配置了多个 profile，UI 按“国内/国际/标准/套餐/本地”分组。
- `opencode-go`、Portkey、部分聚合器存在“同一 base 下模型决定上游协议”的情况：最小可用版本可统一走其 OpenAI Chat 入口；若某个模型在 Chat 入口行为异常（缺 thinking/tool、流式格式不兼容），增加 `protocolByModel` 覆盖，优先用其 Responses / Anthropic / Google 原生入口，或建议用户经 LiteLLM Proxy 转发。不要把模型硬编码成永久例外表，规则要可由目录数据驱动。

---

## 4. 供应商目录（按协议分组）

### 4.0 说明与图例

- **稳定 id**：建议直接采用 `models.dev` 的 provider id 或常用 slug；同供应商多协议复用同一 id，以 profile 区分。
- **中文显示名**：用于界面；厂商更名（如 xAI 文档显示 SpaceXSI）以官方品牌/备注为准。
- **默认 Base URL**：沿用官方示例/SDK `base_url` 口径，**不一定**都能按同一方式追加路径；第 3 节给出拼接规则。标“需核实”的字段不要作为默认值上线，应先通过测试或让用户填写。
- **模型 id 示例**：优先取 `models.dev` 2026-12-22 快照，或厂商官方文档明确示例；`（扩展）` 行是可后续追加、不进入首版 48 个核心预设的项。
- **属性**：`国内` / `国际` / `聚合` / `本地` / `云` / `路由网关` 可组合。这里的“聚合”指一个账号聚合多家模型；“云”指由云厂商托管推理。
- 目录中的账号、模型可用性和价格以各供应商控制台为准；`models.dev` 并非厂商官方 SLA 来源。

### 4.1 OpenAI-compatible

#### A. 头部厂商、国内厂商与区域站

| 稳定 id | 中文显示名 | 默认 Base URL | 模型 id 示例（2–4 个） | 文档 URL | 属性 | 备注 |
|---|---|---|---|---|---|---|
| `openai` | OpenAI | `https://api.openai.com/v1` | `gpt-6.3-astra`、`gpt-6.2-sol`、`gpt-6.1-terra`、`gpt-6-luna` | [platform.openai.com/docs/models](https://platform.openai.com/docs/models) | 国际·云 | Bearer；Chat Completions 兼容入口 `/chat/completions`；官方主推 Responses，后续宜增加 `openai-responses` 适配。模型为目录快照，避开医疗特化变体做默认推荐。 |
| `deepseek` | DeepSeek（深度求索） | `https://api.deepseek.com` | `deepseek-flash`、`deepseek-v4-pro`、`deepseek-v4-flash` | [deepseek API 文档](https://api-docs.deepseek.com/quick_start/pricing) | 国内·云 | Bearer；`/chat/completions`；同时有 Anthropic 入口（见 4.2）。旧 `deepseek-chat`/`deepseek-reasoner` 已于 2026-07-24 停用（官方新闻），不要再作为默认；`deepseek-flash` 由 DeepSeek-V4.1-Flash-1214 提供，映射可能调整。 |
| `siliconflow-cn` | 硅基流动 SiliconFlow（中国站） | `https://api.siliconflow.cn/v1` | `deepseek-ai/DeepSeek-V4.1-Flash`、`zai-org/GLM-5.3-Flash`、`Qwen/Qwen3.8-27B`、`deepseek-ai/DeepSeek-V4-Pro` | [cloud.siliconflow.com/models](https://cloud.siliconflow.com/models) | 国内·聚合·云 | Bearer；模型 id 常带 `org/` 前缀，大小写敏感；有 `Pro/`、`:free` 等变体，以 `/v1/models` 为准。 |
| `siliconflow`（扩展） | 硅基流动 SiliconFlow（国际站） | `https://api.siliconflow.com/v1` | 同上（以国际站 `/v1/models` 为准） | [cloud.siliconflow.com/models](https://cloud.siliconflow.com/models) | 国际·聚合·云 | 与国内站账号/模型列表分开；不要假设两边 id 完全一致。 |
| `alibaba-cn` | 阿里云百炼 DashScope（中国站） | `https://dashscope.aliyuncs.com/compatible-mode/v1` | `qwen4-max`、`qwen3.8-max`、`qwen3.8-flash`、`qwen3.7-max` | [Model Studio 模型目录](https://www.alibabacloud.com/help/en/model-studio/models) | 国内·云 | OpenAI 兼容 Bearer；原生 DashScope 协议不同，适配成本轮不做；Coding Plan 等专用端点单独配置，别默认。 |
| `alibaba`（扩展） | 阿里云百炼 Model Studio（国际站） | `https://dashscope-intl.aliyuncs.com/compatible-mode/v1` | 同上（以国际站为准） | [Model Studio 模型目录](https://www.alibabacloud.com/help/en/model-studio/models) | 国际·云 | 国内/国际站账号、计费、可用模型不同，单独 profile。 |
| `zhipuai` | 智谱 BigModel / GLM（中国站） | `https://open.bigmodel.cn/api/paas/v4` | `glm-5.4`、`glm-5.3`、`glm-5.3-flash` | [docs.bigmodel.cn](https://docs.bigmodel.cn/) | 国内·云 | Bearer；标准按量路径 `/api/paas/v4`；Anthropic 兼容入口另见 4.2；`/api/coding/paas/v4` 为套餐/编程端点，不应作为默认。 |
| `zai` | Z.AI（国际站） | `https://api.z.ai/api/paas/v4` | `glm-5.4`、`glm-5.3`、`glm-5.3-flash` | [docs.z.ai](https://docs.z.ai/guides/overview/pricing) | 国际·云 | 标准按量在 `api/paas/v4`；Coding Plan 用 `api/coding/paas/v4`，Responses 用 `api/v1`，Anthropic 用 `api/anthropic`；四类路径不能混用。 |
| `moonshotai-cn` | 月之暗面 Kimi（中国站） | `https://api.moonshot.cn/v1` | `kimi-k3.1-pro`、`kimi-k3`、`kimi-k2.7-code`、`kimi-k2.7-code-highspeed` | [Kimi API 文档](https://platform.kimi.com/docs/api/chat) | 国内·云 | Bearer；`/chat/completions`；代码系列模型与思考/长上下文能力按目录元数据展示。 |
| `moonshotai`（扩展） | 月之暗面 Kimi（国际站） | `https://api.moonshot.ai/v1` | 同上（以国际站为准） | [Kimi API 文档](https://platform.kimi.ai/docs/api/chat) | 国际·云 | 与国内站 key 不通用；Anthropic 入口本轮未核实，不预设。 |
| `stepfun` | 阶跃星辰 StepFun（中国站） | `https://api.stepfun.com/v1` | `step-5`、`step-3.7-flash`、`step-5-preview`、`step-3.5-flash-2603` | [OpenAI 兼容文档](https://platform.stepfun.com/docs/zh/guides/developer/openai) | 国内·云 | Bearer；OpenAI SDK 兼容；step-5 为旗舰（官方称 1M 上下文），其余以目录为准。 |
| `stepfun-ai`（扩展） | 阶跃星辰 StepFun（国际站） | `https://api.stepfun.ai/v1` | 同上（以国际站为准） | [StepFun 平台](https://platform.stepfun.ai/) | 国际·云 | 国际站账号体系；API Base 取自 `models.dev`，具体文档路径以平台首页为准。 |
| `tencent-tokenhub` | 腾讯 TokenHub | `https://tokenhub.tencentmaas.com/v1` | `hy4`、`hy4-flash`、`deepseek-v4.1-flash`、`glm-5.4` | [腾讯云 TokenHub 文档](https://cloud.tencent.com/document/product/1823/130050) | 国内·聚合·云 | 一个 key 混合腾讯混元旗舰 Hy4 与第三方模型（DeepSeek、GLM、Kimi、MiniMax、MiMo 等）；模型可用性与计费按 TokenHub。`tencent-token-plan` 是另一套套餐端点/模型集，不混在标准 API 里。 |
| `hunyuan` | 腾讯混元 | `https://api.hunyuan.cloud.tencent.com/v1` | `hunyuan-turbos-latest`、`hunyuan-t1-latest`、`hunyuan-t1-vision-20250916` | [OpenAI 兼容接口文档](https://cloud.tencent.com/document/product/1729/111007) | 国内·云 | 官方示例：`Authorization: Bearer $HUNYUAN_API_KEY`，完整路径 `/v1/chat/completions`；请求示例含 `enable_enhancement` 等扩展，需支持额外字段透传。`hunyuan-turbos-latest` 为官方示例，其余来自官方产品动态，日期型 id 需以控制台为准。 |
| `volcengine` | 火山方舟 Volcengine Ark（豆包） | `https://ark.cn-beijing.volces.com/api/v3` | `doubao-seed-2-2-turbo-261215`、`doubao-seed-2-1-pro-260628`、`doubao-seed-2-0-pro-260215`、`deepseek-v4-1-flash-261214` | [方舟大模型 API 概览](https://www.volcengine.com/docs/82379/1330310) | 国内·云 | Bearer ARK API Key；`/chat/completions`；`model` 可以是控制台模型 ID，也可以是接入点 ID `ep-...`。主机名含地域 `cn-beijing`，其他地域需覆盖 Base URL；数据/模型上架以方舟控制台为准。 |
| `qianfan` | 百度千帆 | `https://qianfan.baidubce.com/v2` | `ernie-5.0`（已核实）；候选 `ernie-x1.1`、`ernie-4.5-turbo-128k`（需核实） | [千帆模型列表](https://intl.cloud.baidu.com/zh/doc/qianfan/s/7m95lyy43-intl)、[API 在线调试](https://cloud.baidu.com/doc/qianfan/s/rmh4stn9m) | 国内·云 | OpenAI 兼容 Bearer，key 形如 `bce-v3/ALTAK-...`，不是 CAM AK/SK；完整路径 `/v2/chat/completions`。官方文档确认 `ernie-5.0` 的 `model` 参数；其他 X1.1/4.5 系列只在版本说明中出现，具体 `model` 字符串截稿前未从可抓取官方页核实，不应默认写入。 |
| `iflytek` | 讯飞星火 Spark | `https://spark-api-open.xf-yun.com/v1` | `4.0Ultra`、`generalv3.5`、`max-32k`、`pro-128k` | [Spark HTTP 调用文档](https://www.xfyun.cn/doc/spark/HTTP%E8%B0%83%E7%94%A8%E6%96%87%E6%A1%A3.html) | 国内·云 | 服务端 HTTP API 用 Bearer `API_PASSWORD`（不是 WebSocket 的 APPID/APIKey/APISecret 组合签名）；`/v1/` 模型列表如上。Spark-X2 用 base `https://spark-api-open.xf-yun.com/x2/`、模型 `spark-x`；X1.5 用 `/v2/`、模型 `spark-x`；各代路径/model 不可混搭。官网营销的 Spark-X2.6（1M）与 API 文档型号可能不同步，需核实。 |
| `lingyiwanwu` | 零一万物 01.AI | `https://api.lingyiwanwu.com/v1` | `yi-lightning`、`yi-vision-v2` | [01.AI 开放平台](https://platform.lingyiwanwu.com/docs) | 国内·云（存量） | 官方模型表当前只列这两个（均为 16K 上下文），旧 `yi-large`、`yi-medium-200k` 不再列出；作为 `legacy-risk` 预设，默认不推荐，开放充值与可用性需在控制台核实。 |
| `baichuan` | 百川智能 Baichuan | `https://api.baichuan-ai.com/v1` | `Baichuan4-Turbo`、`Baichuan4-Air`、`Baichuan4`、`Baichuan3-Turbo` | [Baichuan 平台指南](https://platform.baichuan-ai.com/docs-v2/guide) | 国内·云（存量） | 官方 Chat Completions 文档可选模型含上述（大小写敏感）及旧版 Baichuan3-Turbo-128k/Baichuan2-Turbo；文档迭代可能滞后，标 `legacy-risk`，可用性/充值以控制台为准。 |

#### B. 国际推理平台、聚合器与路由网关

| 稳定 id | 中文显示名 | 默认 Base URL | 模型 id 示例（2–4 个） | 文档 URL | 属性 | 备注 |
|---|---|---|---|---|---|---|
| `openrouter` | OpenRouter | `https://openrouter.ai/api/v1` | `deepseek/deepseek-v4.1-flash`、`google/gemini-helium`、`meta/muse-glimmer-1.5`、`prime-intellect/intellect-4` | [openrouter.ai/docs](https://openrouter.ai/docs)、[模型列表](https://openrouter.ai/models) | 国际·聚合 | 模型 id 为 `vendor/model` 形式，且同一模型可能有 `:free` 等变体；Bearer；可选 `HTTP-Referer`、`X-Title` 用于应用归因；`:free` 变体有限流，以 `/api/v1/models` 为准。 |
| `opencode-go` | OpenCode Go | `https://opencode.ai/inference/go/openai/v1` | `deepseek-v4.1-flash`、`deepseek-v4.1-flash-fast`、`gpt-6-luna`、`claude-haiku-5-5` | [OpenCode Go 文档](https://opencode.ai/v2/docs/console/go/)、[LiteLLM 对接说明](https://docs.litellm.ai/docs/providers/opencode_go) | 国际·聚合·订阅 | OpenAI-compatible 入口 `/chat/completions`；同一推理平台还提供 Responses / Anthropic / Google 原生通道（不同路径）；模型额度随 Go / Go Plus 套餐与区域变化。LiteLLM 文档提到可用 `x-opencode-session` 保持会话；StarUp 简单 Chat 适配器先走 `/openai/v1`，逐模型验证工具/推理流。 |
| `opencode` | OpenCode Zen（按量模型） | `https://opencode.ai/inference/openai/v1` | `deepseek-v4.1-flash`、`gemini-helium`、`gpt-5.6-sol`、`claude-opus-5-5` | [OpenCode Models 文档](https://opencode.ai/v2/docs/console/models/) | 国际·聚合 | 与 OpenCode Go 套餐不同，是独立按量付费产品；官方说明免费档聊天模型只允许在 OpenCode 客户端内使用，外部客户端可能被 403 拒绝，所以 StarUp 不应把免费模型当卖点。 |
| `groq` | Groq | `https://api.groq.com/openai/v1` | `qwen/qwen3.8-27b`、`openai/gpt-oss-120b`、`openai/gpt-oss-20b` | [OpenAI 兼容](https://console.groq.com/docs/openai)、[模型](https://console.groq.com/docs/models) | 国际·云·推理 | Bearer GROQ_API_KEY；官方称 mostly compatible，不是每个 OpenAI 参数都支持；主打开源权重模型低延迟推理，模型上下架频繁。 |
| `cerebras` | Cerebras | `https://api.cerebras.ai/v1` | `gpt-oss-120b`、`qwen-3.8-27b`、`inkling-2-small` | [模型概览](https://inference-docs.cerebras.ai/models/overview) | 国际·云·推理 | Bearer；模型 id 为扁平命名、无 `org/` 前缀，与其他推理平台不同；模型下架/替换较快，以 `/v1/models` 为准。 |
| `mistral` | Mistral AI | `https://api.mistral.ai/v1` | `mistral-5-flash`、`mistral-5-nano`、`mistral-large-4`、`mistral-large-latest` | [Mistral 模型文档](https://docs.mistral.ai/getting-started/models/) | 国际（EU）·云 | Bearer；`/chat/completions`；`-latest` 是滚动别名，正式复现实验应锁定具体版本；新模型能力以文档为准。 |
| `cohere` | Cohere | `https://api.cohere.ai/compatibility/v1` | `command-a-plus-05-2026`、`command-a-reasoning-08-2025`、`command-a-vision-07-2025`、`command-a-03-2025` | [Compatibility API](https://docs.cohere.com/docs/compatibility-api)、[模型](https://docs.cohere.com/docs/models) | 国际·云 | OpenAI 兼容层必须用 `/compatibility/v1`，不是 `/v1`；Bearer；最新模型/能力是否全部经兼容层开放需逐项测试，否则使用 Cohere 原生 v2 适配。 |
| `xai` | xAI（Grok） | `https://api.x.ai/v1` | `grok-4.7`、`grok-4.6`、`grok-4.5`、`grok-4.3` | [xAI 模型](https://docs.x.ai/docs/models) | 国际·云 | Bearer XAI_API_KEY；官方文档示例同时有 Chat Completions 与 Responses；文档当前品牌显示 SpaceXSI（对应 models.dev 名称），搜索/展示名称可映射到 xAI。模型迭代快，以 `/v1/models` 为准。 |
| `togetherai` | Together AI | `https://api.together.ai/v1` | `deepseek-ai/DeepSeek-V4.1-Flash-1214`、`deepseek-ai/DeepSeek-V4.1-Flash-1214-fast`、`moonshotai/Kimi-K3.1-Pro`、`Qwen/Qwen3.5-397B-A17B` | [OpenAI 兼容](https://docs.together.ai/docs/inference/openai-compatibility)、[Serverless 模型](https://docs.together.ai/docs/serverless-models) | 国际·聚合·云 | OpenAI SDK 用 `.../v1`；新原生 Together SDK 用 `https://api-inference.together.ai`（不带 `/v1`）；专用部署是不同 endpoint；模型有 `org/model` 与地理/路由变体，需读目录。 |
| `fireworks-ai` | Fireworks AI | `https://api.fireworks.ai/inference/v1` | `accounts/fireworks/models/deepseek-v4p1-flash-1214`、`accounts/fireworks/routers/deepseek-v4p1-flash-1214-us`、`accounts/fireworks/routers/deepseek-v4p1-flash-1214-flex` | [Fireworks 文档](https://fireworks.ai/docs/) | 国际·聚合·云 | 官方支持 OpenAI、Anthropic、NIM/vLLM 多种格式；默认选 OpenAI-compatible。请求模型 id 可含账号/工作区与 `models/` 或 `routers/` 前缀；目录 `api` 带尾斜杠，规范化时注意。 |
| `deepinfra` | DeepInfra | `https://api.deepinfra.com/v1/openai` | `deepseek-ai/DeepSeek-V4.1-Flash-1214`、`Qwen/Qwen4-35B-A3B`、`meta-models/Muse-Glimmer-1.5-30B`、`thinkingmachines/Inkling-2-Mini` | [DeepInfra Quickstart](https://docs.deepinfra.com/quickstart) | 国际·聚合 | Bearer；官方 quickstart 明确 `base_url` 必须为 `https://api.deepinfra.com/v1/openai`，不是 `/v1`；模型为 `org/model`。 |
| `nebius` | Nebius Token Factory | `https://api.tokenfactory.nebius.com/v1` | `zai-org/GLM-5.4`、`moonshotai/Kimi-K3.1-Pro`、`deepseek-ai/DeepSeek-V4.1-Flash-1017`、`MiniMaxAI/MiniMax-M3.1-Flash` | [Token Factory 文档](https://docs.tokenfactory.nebius.com/) | 国际·云·聚合 | Bearer；当前目录使用 Token Factory 域名，旧 Nebius Studio 域名不再作为默认；模型有 `org/` 前缀，以 `/v1/models` 为准。 |
| `hyperbolic` | Hyperbolic | `https://api.hyperbolic.ai/inference/v1` | `glm-5.3-flash`、`glm-5.3`、`kimi-k3`、`deepseek-v4.1-flash` | [Inference 概览](https://www.hyperbolic.ai/docs/inference/overview.md) | 国际·聚合 | 新 API（官方文档 2026-10-22）；Bearer `sk_live_...`；`/chat/completions`。旧 `api.hyperbolic.xyz/v1` 会 404，旧 key 会 401；图像/音频/TTS 不在新推理 API。官方两处限流数字不一致（600 vs 300 RPM），以实时页为准；LiteLLM 文档仍可能是旧地址，不要照抄。 |
| `novita-ai` | Novita AI | `https://api.novita.ai/openai/v1` | `deepseek/deepseek-v4.1-flash-1214`、`qwen/qwen4-35b-a3b`、`zai-org/glm-5.4`、`stepfun/step-5` | [Novita API Overview](https://docs.novita.ai/api-reference/api-reference-overview) | 国际·聚合 | Bearer；官方 API 文档列 API root `https://api.novita.ai/openai`，OpenAI SDK 示例 `base_url="https://api.novita.ai/openai/v1"`；`models.dev` 的 `api` 少了 `/v1`，应按官方 SDK 版本并在适配器验证。 |
| `sambanova` | SambaNova | `https://api.sambanova.ai/v1` | `MiniMax-M3.1-Flash`、`GLM-5.3`、`gemma-4-31B-it`、`gpt-oss-120b` | [支持模型](https://docs.sambanova.ai/cloud/docs/get-started/supported-models) | 国际·云·推理 | Bearer；模型 id 大小写混合；部分模型可能受限流或 Preview 约束，以官方模型表为准。 |
| `lambda` | Lambda Inference API | `https://api.lambda.ai/v1` | LiteLLM 示例：`llama3.3-70b-instruct-fp8`、`deepseek-r1-0528`、`qwen3-32b-fp8`、`llama-4-maverick-17b-128e-instruct-fp8`（需核实） | [Lambda 文档](https://docs.lambda.ai/api)、[LiteLLM 对接](https://docs.litellm.ai/docs/providers/lambda_ai) | 国际·云·推理 | `models.dev` 无条目。Base URL 取自 LiteLLM 官方页（2026-11-18 更新）；截稿前未能从 Lambda 官方抓取到当前模型目录，因此模型 id 仅为旧示例，可能已下线/改名；标 `需核实`，首版仅作可选且必须支持 `/v1/models` 动态发现。 |
| `huggingface`（扩展） | Hugging Face Inference Providers | `https://router.huggingface.co/v1` | `deepseek-ai/DeepSeek-V4.1-Flash-1214`、`meta-models/Muse-Glimmer-1.5-30B`、`Qwen/Qwen4-35B-A3B`、`PrimeIntellect/INTELLECT-4` | [Inference Providers](https://huggingface.co/docs/inference-providers) | 国际·聚合 | HF token；Router 把请求转给一个或多个推理提供商，同一模型的实际上游、限流与支持参数可能不同；模型可用性以 HF 页面为准。 |
| `nvidia`（扩展） | NVIDIA NIM（build.nvidia.com） | `https://integrate.api.nvidia.com/v1` | `qwen/qwen4-35b-a3b`、`moonshotai/kimi-k3.1-pro`、`nvidia/nemotron-3.5-bolt-e4b` | [NVIDIA NIM API 文档](https://docs.api.nvidia.com/nim/) | 国际·云 | Bearer `NVIDIA_API_KEY`，来自 build.nvidia.com；模型与试用额度会变，生产需走合适的 NIM 部署或账户配额。 |
| `baseten`（扩展） | Baseten | `https://inference.baseten.co/v1` | `deepseek-ai/DeepSeek-V4.1-Flash-1214`、`zai-org/GLM-5.4`、`moonshotai/Kimi-K3.1-Pro`、`deepseek-ai/DeepSeek-V4.1-Flash-1017` | [Model APIs 概览](https://docs.baseten.co/inference/model-apis/overview) | 国际·云·聚合 | Bearer；Model APIs 端点；模型与工作区可用性绑定，取消/下架可能随时发生。 |
| `modelscope` | 魔搭社区 ModelScope 推理服务 | `https://api-inference.modelscope.cn/v1` | `deepseek-ai/DeepSeek-V4.1-Flash-1214`、`Qwen/Qwen4-35B-A3B`、`Qwen/Qwen3.8-27B`、`deepseek-ai/DeepSeek-V4-Pro-0813` | [ModelScope API-Inference](https://modelscope.cn/docs/model-service/API-Inference/intro) | 国内·聚合·云 | Bearer MODELSCOPE_API_KEY；模型 id 为 `org/Model` 大小写混合；模型列表/试用额度可能变化，以平台为准。 |
| `requesty` | Requesty | `https://router.requesty.ai/v1` | `deepseek-v4.1-flash-1214`、`gpt-6.3-astra`、`claude-sonnet-5@us`、`deepseek-v4.1-flash-1017@eu` | [Requesty 模型列表](https://requesty.ai/solution/llm-routing/models) | 国际·聚合·路由 | Bearer；模型可带 `@us`/`@eu` 区域路由后缀；目录混合了基础模型与路由变体，后端会再选上游；定价/可用性看 Requesty。 |
| `poe` | Poe（Quora） | `https://api.poe.com/v1` | `google/gemini-3.8-flash`、`google/gemini-3.7-flash`、`anthropic/claude-opus-4.8`、`xai/grok-4` | [Poe OpenAI 兼容 API](https://creator.poe.com/docs/external-applications/openai-compatible-api) | 国际·聚合 | OpenAI-compatible Chat API；模型 id 是 Poe bot 名称，背后厂商/版本可能随 Poe 更新；工具调用、附件、流式支持因 bot 而异。 |
| `portkey` | Portkey AI Gateway（云） | `https://api.portkey.ai/v1` | 透传任意上游模型名（示例：`gpt-6.3-astra`、`claude-sonnet-5-5`），不维护固定目录 | [Portkey 推理 headers](https://docs.portkey.ai/docs/api-reference/inference-api/headers) | 国际·聚合·路由网关 | **鉴权不是单一 Bearer**：`x-portkey-api-key` + `x-portkey-provider`（如 `openai`）+ 上游 `Authorization: Bearer <provider-key>`；或 `x-portkey-provider: @provider-slug` + `x-portkey-virtual-key`；或无 upstream key 而用 `x-portkey-config`。支持 `api_key`/`apiKey` 别名。StarUp 需要多 header 鉴权类型；模型目录主要由用户的 Portkey 配置决定。 |
| `perplexity` | Perplexity（Sonar → Agent API） | `https://api.perplexity.ai`（旧 Sonar：`/chat/completions`，无 `/v1`；Agent API：`/v1/agent` 或 `/v1/responses`） | `sonar-pro`、`sonar`、`sonar-reasoning-pro`、`sonar-deep-research`（Sonar 旧系列快照，迁移期需核实） | [API 参考](https://docs.perplexity.ai/api-reference/index)、[Sonar 迁移说明](https://docs.perplexity.ai/docs/agent-api/migrate-from-sonar/overview) | 国际·云·搜索 API（迁移中） | ⚠️ **legacy/迁移特例**：Sonar Chat Completions 支持已于 2026-09-27 结束；官方同步/流式兼容期仍在推进迁移（2026-12-16 文档），新项目建议 `/v1/agent` 或 `/v1/responses`。普通 Chat 适配器不应把它当稳定可用，首版只做说明卡或暂缓，除非新增 Agent/Responses 适配。 |

### 4.2 Anthropic-compatible（Messages API）

| 稳定 id | 中文显示名 | 默认 Base URL | 模型 id 示例（2–4 个） | 文档 URL | 属性 | 备注 |
|---|---|---|---|---|---|---|
| `anthropic` | Anthropic | `https://api.anthropic.com` | `claude-fable-5-2`、`claude-opus-5-5`、`claude-sonnet-5-5`、`claude-haiku-5-5` | [Messages API](https://docs.anthropic.com/en/api/messages)、[2026-10-21 迁移](https://platform.claude.com/docs/en/api/migration-2026-10-21.md) | 国际·云 | 官方 SDK `base_url=https://api.anthropic.com`，由 SDK 追加 `/v1/messages`；原始 REST 为 `POST https://api.anthropic.com/v1/messages`。Header：`x-api-key`、`anthropic-version`（新版本 `2026-10-21`，迁移文档 2026-12-02；旧 SDK 可能发 `2023-06-01`）。不是 OpenAI 格式：`max_tokens` 必填，system 在顶层字段，消息为 content blocks。 |
| `deepseek`（Anthropic profile） | DeepSeek Anthropic API | `https://api.deepseek.com/anthropic` | `deepseek-v4-pro`、`deepseek-v4-flash` | [Anthropic API 指南](https://api-docs.deepseek.com/guides/anthropic_api) | 国内·云 | 官方用 Anthropic SDK 时 `base_url="https://api.deepseek.com/anthropic"`，SDK 追加 `/v1/messages`；同一 DeepSeek API key；专门面向 Claude Code / Anthropic 风格 Agent，普通聊天仍优先走 OpenAI 入口。不要把 `deepseek-flash` 无条件当 Anthropic 模型名，按官方支持列表。 |
| `zhipuai`（Anthropic profile） | 智谱 BigModel Anthropic 兼容 | `https://open.bigmodel.cn/api/anthropic` | `glm-5.4`、`glm-5.3`、`glm-5.3-flash`（以 Anthropic 入口实际开放为准） | [BigModel 文档](https://docs.bigmodel.cn/) | 国内·云 | 官方文档将 `https://open.bigmodel.cn/api/anthropic` 列为 Anthropic Messages 通用 Base URL（文档表中与 Coding Plan 专用地址并列）；完整 Messages 路径按 Anthropic SDK 惯例为 `/v1/messages`，适配器需以官方 SDK 实测。套餐/订阅限制与普通 API Key 不同。 |
| `zai`（Anthropic profile） | Z.AI Anthropic 兼容 | `https://api.z.ai/api/anthropic` | `glm-5.4`、`glm-5.3`、`glm-5.3-flash` | [Z.AI 文档](https://docs.z.ai/devpack/tool/others) | 国际·云 | 官方 GLM Coding Plan 文档的 Anthropic 入口，主供 Claude Code 类工具；SDK 拼 `/v1/messages` 需实测。与标准按量 `api/paas/v4` 不同 profile，不能假设同一额度。 |
| `minimax` | MiniMax（国际站，Anthropic 入口） | `https://api.minimax.io/anthropic/v1` | `MiniMax-M4`、`MiniMax-M4-Highspeed`、`MiniMax-M3.1-Flash`、`MiniMax-M3` | [MiniMax 平台](https://platform.minimax.io/docs/guides/quickstart) | 国际·云 | `models.dev` 把 MiniMax 的 API 字段定为 `.../anthropic/v1`（AI SDK 口径再拼 `/messages`，完整即 `.../anthropic/v1/messages`）。官方 OpenAI SDK 文档的 base 是 `https://api.minimax.io/v1`；美国托管可用 `https://api-us.minimax.io/v1`（官方注明仅 M4/M4-Highspeed、按量 key）。两套协议需各自配置，不要拿 `/anthropic/v1` 去拼 `/chat/completions`。 |
| `minimax-cn`（扩展） | MiniMax（中国站，Anthropic 入口） | `https://api.minimax.cn/anthropic/v1` | `MiniMax-M4`、`MiniMax-M4-Highspeed`、`MiniMax-M3.1-Flash`、`MiniMax-M3` | [MiniMax 中国站平台](https://platform.minimax.cn/docs/guides/quickstart-preparation) | 国内·云 | `models.dev` 记录的中国站 Anthropic 基址；中国站 OpenAI 兼容默认地址本轮未核实，不自行推测；如需 OpenAI 协议请查控制台。 |
| `google-vertex`（Anthropic profile） | Vertex AI 上的 Claude | 端点模板（见备注） | `claude-fable-5-2@default`、`claude-sonnet-5-5@default`、`claude-opus-5-5@default`、`claude-haiku-5-5@default` | [Claude on Vertex](https://cloud.google.com/vertex-ai/generative-ai/docs/partner-models/claude) | 云（GCP）·特殊鉴权 | 非普通 Base URL：`POST https://{LOCATION}-aiplatform.googleapis.com/v1/projects/{PROJECT_ID}/locations/{LOCATION}/publishers/anthropic/models/{MODEL}:rawPredict`（流式 `:streamRawPredict`）。认证是 Google OAuth2 bearer（服务账号/ADC，角色合适）；请求体包含 `anthropic_version: "vertex-2023-10-16"`，而不是把版本放 header；模型在 URL。建议作为 `google-vertex` 的 Anthropic profile，而非独立 id。 |

### 4.3 Gemini native

| 稳定 id | 中文显示名 | 默认 Base URL | 模型 id 示例（2–4 个） | 文档 URL | 属性 | 备注 |
|---|---|---|---|---|---|---|
| `google` | Google Gemini（Generative Language API） | `https://generativelanguage.googleapis.com/v1beta` | `gemini-helium`、`gemini-4-neon`、`gemini-4-argon`、`gemini-3.5-flash` | [Gemini 模型](https://ai.google.dev/gemini-api/docs/models)、[REST API](https://ai.google.dev/api) | 国际·云 | 原生接口：`POST /models/{model}:generateContent`，流式 `:streamGenerateContent?alt=sse`；`x-goog-api-key: $GEMINI_API_KEY`。请求体是 `contents/systemInstruction` 而不是 OpenAI messages。Google 同时提供 OpenAI 兼容入口 `https://generativelanguage.googleapis.com/v1beta/openai/` + `/chat/completions`（[官方 OpenAI 兼容页](https://ai.google.dev/gemini-api/docs/openai)），可作为快速兜底或备用 profile；两种入口的字段支持不同。 |

### 4.4 Azure / 云厂商特殊鉴权

| 稳定 id | 中文显示名 | 默认 Base URL | 模型 id 示例（2–4 个） | 文档 URL | 属性 | 备注 |
|---|---|---|---|---|---|---|
| `azure` | Azure OpenAI / Microsoft Foundry Models | `https://{RESOURCE}.openai.azure.com/openai/v1/` | 请求填**部署名**（deployment name），而非固定模型 slug；常见部署对应 `gpt-6.3-astra`、`gpt-6.2-sol`、`gpt-6.1-terra`、`gpt-6.1-sol` | [Azure v1 API 生命周期](https://learn.microsoft.com/en-us/azure/foundry/openai/api-version-lifecycle) | 国际/国内 Azure 区域·云 | 新版 v1 API 使用 `/openai/v1/` 前缀，GA 不再需要日期型 `api-version`（预览特性可能需 `api-version=preview`）。鉴权二选一：`api-key: <key>` header，或 `Authorization: Bearer <Entra ID token>`（需相应认知服务 OpenAI 角色）。必须先在资源内创建 deployment，请求 `model` 填部署名。老式 `/openai/deployments/{deployment}/chat/completions?api-version=...` 是另一套协议，不要混用。Foundry 还可托管多家模型（目录快照含 Claude、Mistral、DeepSeek 等），需按实际部署逐个登记。 |
| `google-vertex` | Google Vertex AI（Gemini / 第三方模型） | `https://{LOCATION}-aiplatform.googleapis.com/v1/projects/{PROJECT_ID}/locations/{LOCATION}/publishers/google/models/{MODEL}:generateContent`（流式 `:streamGenerateContent?alt=sse`） | `gemini-4-neon`、`gemini-4-hydrogen`、`gemini-4-argon`、`gemini-3.8-flash` | [Vertex Gemini 模型](https://cloud.google.com/vertex-ai/generative-ai/docs/models) | 云（GCP）·特殊鉴权 | 需要 GCP 项目、location 和 OAuth2 access token（ADC/服务账号），不是 Gemini API key。目录还含 `deepseek-ai/deepseek-v4.1-flash-*-maas`、`xai/grok-4.7` 等 Model Garden 模型，需按发布方/模型类型选择端点；Claude 走 4.2 的 `rawPredict` profile。不同模型可用区域不同（有的仅 regional/global），global 端点不带区域前缀的情况需按官方模型卡核实。Vertex 还提供 OpenAI-compatible 入口，但同样需要项目/区域/OAuth2，本轮未列为默认。 |
| `cloudflare-workers-ai` | Cloudflare Workers AI | `https://api.cloudflare.com/client/v4/accounts/{ACCOUNT_ID}/ai/v1` | `@cf/deepseek-ai/deepseek-v4.1-flash-1214`、`@cf/qwen/qwen3.8-27b`、`@cf/openai/gpt-oss-120b` | [OpenAI 兼容配置](https://developers.cloudflare.com/workers-ai/configuration/open-ai-compatibility/) | 国际·云（边缘） | Bearer Cloudflare API token，**ACCOUNT_ID 在 URL path 中**，不是用个人全局 API key。兼容层支持 `/chat/completions` 等；Responses API 在兼容层仅对 GPT-OSS 且非流式可用（官方文档）；部分模型/能力需改走原生 `/ai/run/{model}` 或 AI Gateway，StarUp 应按模型选路。 |

**已退役：GitHub Models（记录但不作为可用预设）**

| 稳定 id | 中文显示名 | 状态 | 说明 | 文档 URL |
|---|---|---|---|---|
| `github` | GitHub Models（GitHub 模型市场） | 已退役（2026-07-30） | 原为 GitHub 提供的多厂商模型试用/推理入口，现已全面退役，原 API 与 playground 不可用；即使旧地址或目录页仍有响应，也不得作为 StarUp 可用供应商。替代方向：Azure AI Foundry 或 GitHub Copilot（后者是订阅服务 `https://api.githubcopilot.com`，需 Copilot 授权而非普通 API key，属于另一产品，首版不做预设、未来走 OAuth/设备码）。 | [GitHub Models 文档](https://docs.github.com/en/github-models) |

### 4.5 Ollama / 本地与自托管

| 稳定 id | 中文显示名 | 默认 Base URL | 模型 id 示例（2–4 个） | 文档 URL | 属性 | 备注 |
|---|---|---|---|---|---|---|
| `ollama` | Ollama（本地） | OpenAI：`http://localhost:11434/v1`；Anthropic SDK：`http://localhost:11434`（消息 `/v1/messages`） | `gemma4:31b`、`gpt-oss:20b`、`qwen3:8b`（必须本地已 `pull`，以 `/api/tags` 为准） | [OpenAI 兼容](https://docs.ollama.com/api/openai-compatibility)、[Anthropic 兼容](https://docs.ollama.com/api/anthropic-compatibility) | 本地 | 无需云端 key（本地服务可无鉴权）；OpenAI 兼容 + Anthropic Messages 兼容子集；Anthropic 环境变量示例 `ANTHROPIC_BASE_URL=http://localhost:11434`、`ANTHROPIC_AUTH_TOKEN=ollama`。原生 `/api/chat` 与 `/api/tags` 用于发现本地模型；模型 tag 的上下文/工具能力取决于 Modelfile 与 Ollama 版本。 |
| `ollama-cloud`（扩展） | Ollama Cloud | OpenAI：`https://ollama.com/v1`；Anthropic：`https://ollama.com/v1/messages` | `deepseek-v4.1-flash:1214`、`glm-5.4`、`kimi-k3.1-pro`、`gemma4:31b` | [Ollama Cloud](https://docs.ollama.com/cloud) | 国际·云·聚合 | Bearer `OLLAMA_API_KEY`；目录支持 OpenAI 兼容与 Anthropic 兼容，模型 tag 与本地 Ollama 相同格式但走云端大模型；上下文与价格以 Ollama Cloud 控制台为准。 |
| `lmstudio` | LM Studio（本地服务器） | `http://127.0.0.1:1234/v1` | `openai/gpt-oss-20b`、`qwen/qwen3-coder-30b`、`qwen/qwen3-30b-a3b-2507`（取决于本机已下载模型） | [LM Studio Developer](https://lmstudio.ai/docs/developer) | 本地 | 需在 LM Studio 启动本地服务器；默认端口 1234；模型 id 来自本机加载/下载目录，`/v1/models` 动态获取。0.4.1 起提供 Anthropic 兼容 `POST /v1/messages`；0.4.0 起有原生 REST `/api/v1/*` 与可选 auth token。不要把示例模型当固定目录，元数据全由本地实例决定。 |
| `vllm` | vLLM（自托管推理服务器） | `http://localhost:8000/v1` | 由启动参数 `--served-model-name` 决定，如 `Qwen/Qwen3.8-27B`、`deepseek-ai/DeepSeek-V4.1-Flash-1214`（示例，实际按部署） | [OpenAI-compatible Server](https://docs.vllm.ai/en/latest/serving/openai_compatible_server.html)、[Claude Code 集成](https://docs.vllm.ai/en/v0.14.1/serving/integrations/claude_code/) | 本地/自托管 | 默认端口 8000（`--port` 可改），`--api-key` 可选；OpenAI `/v1/chat/completions` 与 `/v1/models`。官方 Claude Code 集成页说明 vLLM 实现 Anthropic Messages API，供 Claude Code 指向 `ANTHROPIC_BASE_URL`；可据此提供 Anthropic profile，但要用实际部署验证工具调用/流式。上下文长度、vision/tool 能力取决于启动的模型与参数，需手工覆盖。 |
| `llamacpp` | llama.cpp Server（本地 GGUF） | `http://localhost:8080/v1` | 默认模型名是模型文件路径；用 `--alias` 可设为如 `gpt-oss-20b`、`qwen3.8-27b`（示例；实际为本地加载的 GGUF） | [llama.cpp server README](https://github.com/ggml-org/llama.cpp/blob/master/tools/server/README.md) | 本地 | 默认端口 8080（`LLAMA_ARG_PORT`）；`--api-key` 可选（默认无鉴权）；OpenAI-compatible `/v1/chat/completions`、`/v1/models`；默认 model id 是 `-m` 路径，`-a/--alias` 可改；上下文由 `-c` 等启动参数决定，工具调用/多模态能力取决于模型与 server 版本；本轮未确认 Anthropic 兼容端点。 |
| `localai` | LocalAI（本地/自托管） | `http://localhost:8080/v1` | `qwen3-4b`、`gemma-4-e2b-it-qat-q4_0`（官方示例，实际以已安装模型为准） | [LocalAI 文档](https://localai.io/docs/) | 本地/自托管 | 默认端口 8080；`/v1/chat/completions`、`/v1/models` 与 OpenAI 兼容；官方文档称同一 API 也支持 Anthropic 格式，但具体路径本轮未取得，标“需实测”。模型由本地 backend 安装/管理，名称来自配置，元数据需手填或读取模型配置。 |
| `litellm-proxy` | LiteLLM Proxy（自托管网关） | `http://localhost:4000/v1` | 由 `config.yaml` 的 `model_list[].model_name` 定义（如 `fast`、`reasoning`），无固定模型目录 | [Proxy Quick Start](https://docs.litellm.ai/docs/proxy/quick_start) | 本地/自托管·路由网关 | 默认端口 4000；Bearer master key 或 virtual key；统一 OpenAI Chat/Responses 入口；可把多种原生/国内协议、自定义 `openai/<model>` + `api_base` 封装在代理后。模型列表由代理配置决定，StarUp 只当 OpenAI-compatible 端点拉取即可；代理侧负责上游 key 与路由。 |

### 4.6 其他重要候选与不纳入原因

- **Perplexity**：保留为“迁移特例”而非稳定 OpenAI-compatible 预设，见 4.1 表与第 6 节。
- **GitHub Models**：退役，不再列预设；替代路径是 Azure AI Foundry 或 GitHub Copilot（需独立鉴权）。
- **OpenCode Go 与 OpenCode Zen**：已列；前者是订阅计划，后者是按量模型市场，用户容易混淆，UI 应明确标注计费类型。
- **Tencent TokenHub / Tencent Token Plan、智谱标准按量 / Coding Plan、Z.AI 标准 / Coding Plan**：都是同一品牌下的不同 profile；本轮只把标准按量放入默认预设，套餐端点留作用户可选或后续版本。
- **AWS Bedrock、GCP Vertex 第三方 Claude、Azure AI Foundry 多模型**：鉴权以 IAM/Entra/OAuth2 为主，不是静态 API key；若 StarUp 2.2 目标包含企业云，需要单独设计云凭据链，不能用“填一个 key”的简化表单硬塞。

---

## 5. 建议首版内置的 48 个供应商预设

### 5.1 按协议分类（稳定 id）

**OpenAI-compatible（35 个）**

`openai`、`deepseek`、`openrouter`、`opencode-go`、`opencode`、`siliconflow-cn`、`alibaba-cn`、`zhipuai`、`zai`、`moonshotai-cn`、`tencent-tokenhub`、`hunyuan`、`volcengine`、`qianfan`、`iflytek`、`stepfun`、`lingyiwanwu`、`baichuan`、`groq`、`cerebras`、`mistral`、`cohere`、`xai`、`togetherai`、`fireworks-ai`、`deepinfra`、`nebius`、`hyperbolic`、`novita-ai`、`sambanova`、`lambda`、`modelscope`、`requesty`、`poe`、`portkey`

**Anthropic-compatible（2 个）**

`anthropic`、`minimax`（默认用 Anthropic 入口；如需 OpenAI 兼容入口，可作为同一 id 的第二 profile）

**Gemini native（1 个）**

`google`

**Azure / 云厂商特殊鉴权（3 个）**

`azure`、`google-vertex`、`cloudflare-workers-ai`

**本地 / 自托管（6 个）**

`ollama`、`lmstudio`、`vllm`、`llamacpp`、`localai`、`litellm-proxy`

**迁移特例（1 个）**

`perplexity`（标 `legacy`，不默认推荐，不能当普通稳定 OpenAI-compatible 使用）

合计：35 + 2 + 1 + 3 + 6 + 1 = **48**。

### 5.2 推荐的上线状态

| 建议状态 | id |
|---|---|
| `featured`（默认展示，凭据填好即可用） | `openai`、`anthropic`、`google`、`azure`、`google-vertex`、`deepseek`、`openrouter`、`opencode-go`、`siliconflow-cn`、`alibaba-cn`、`zhipuai`、`moonshotai-cn`、`minimax`、`volcengine`、`hunyuan`、`qianfan`、`iflytek`、`stepfun`、`groq`、`cerebras`、`mistral`、`cohere`、`xai`、`togetherai`、`deepinfra`、`nebius`、`hyperbolic`、`novita-ai`、`sambanova`、`cloudflare-workers-ai`、`ollama`、`lmstudio`、`vllm`、`llamacpp`、`localai`、`litellm-proxy` |
| `standard`（可用，但定位/配置较专业或为区域站/网关） | `zai`、`tencent-tokenhub`、`fireworks-ai`、`modelscope`、`requesty`、`poe`、`portkey`、`opencode` |
| `beta` / `需核实` | `lambda`（Base 可用但模型目录需核实）、`perplexity`（迁移中） |
| `legacy-risk`（可列出但不默认推荐，随时可能下架） | `lingyiwanwu`、`baichuan` |

### 5.3 不进入 48 个核心预设、但可后续增加的扩展项

`siliconflow`（国际站）、`alibaba`（国际站）、`moonshotai`（国际站）、`stepfun-ai`（国际站）、`minimax-cn`（中国站 Anthropic）、`google-vertex` 的 Claude 子 profile 可独立成卡、`ollama-cloud`、`huggingface`、`nvidia`、`baseten`。

另有 `azure-cognitive-services`、`tencent-token-plan`、`github-copilot`（订阅/OAuth）等高阶或历史项，按后续目标决定是否开放；不要在首版把过时渠道和标准按量端点混在一起。

---

## 6. 特殊适配建议

1. **协议适配器与业务层解耦，模型级选择协议**  
   `OpenAICompatibleAdapter`、`AnthropicMessagesAdapter`、`GeminiNativeAdapter` 只负责鉴权、端点拼接、请求/响应转换与流式解析；业务层只调用统一 `ChatRequest`/`ChatChunk`。`protocolByModel` 用于 OpenCode Go、Portkey 等混合上游，默认走 OpenAI Chat，异常时按模型覆盖为 Responses/Anthropic/Gemini。

2. **端点用模板 + join 规则，不做盲拼接**  
   每个 profile 维护 `endpointTemplate`（或 `apiPrefix + pathJoinRule`）。对 Anthropic 系尤其注意官方 SDK 的 `base_url` 往往不含 `/v1`，而 `models.dev` 的 MiniMax 已含 `/anthropic/v1`；对 DeepInfra、Cohere、Perplexity、Cloudflare、Azure、Vertex 按各自规则生成请求。保存前将最终 URL 在“连接测试”里打印（脱敏 query）并校验。

3. **鉴权类型要可扩展**  
   首版至少实现：`bearer`、`x-api-key`（带可配置 `anthropic-version`）、`goog-api-key`、`api-key-header`（Azure）、`oauth2`（Vertex/Entra token，可先手填/由外部刷新）、`multi-header`（Portkey）、`none/optional`（本地）。在 UI 里不要只有一个“API Key”输入框然后偷偷换 header；不同 auth type 渲染不同字段与说明。

4. **Anthropic 版本头按 profile 配置**  
   官方默认 `2026-10-21`（StarUp 原生适配器，参考迁移文档）；第三方 Anthropic-compatible 端点可能只支持 `2023-06-01`，设成字段并提供“测试连接”。同时注意 Anthropic SSE event 类型与 `max_tokens` 必填约束。

5. **Azure 走 v1 API**  
   新代码按 `https://{resource}.openai.azure.com/openai/v1/` 设计；key 与 Entra ID 两种鉴权都支持。模型选择器不直接展示 Azure 目录模型名，而是展示资源内的部署（deployment）；若需要支持 Foundry 多厂商模型，部署记录要带 `publisher/model` 元信息。老 `api-version` 部署端点仅作为 legacy profile，不默认。

6. **Vertex 按项目/区域/OAuth2 三件套**  
   Vertex Gemini、Vertex Claude、Vertex 第三方模型端点模板不同：Gemini 用 `publishers/google/models/{model}:generateContent`；Claude 用 `publishers/anthropic/models/{model}:rawPredict`，body 里带 `anthropic_version`；Claude 版本不能放 header 了事。凭据尽量使用服务账号/ADC，不要要求用户把 JSON 粘贴成长期 API key 明文存储。

7. **本地模型的“发现 + 补齐 + 允许未知”**  
   Ollama 走 `/api/tags`，LM Studio/vLLM/llama.cpp 走 `/v1/models`；不存在的元数据不要猜：上下文默认留空并警示，工具调用/视觉标“未知/需测试”，允许用户填写上下文、输出上限、价格（通常为 0）和工具能力。llama.cpp 的模型 id 可能是本地路径，若用户用 `--alias` 才友好；UI 同时显示别名/路径。LM Studio 与 Ollama 自动打本地标签，避免与云端模型混淆。

8. **Cloudflare Workers AI 的模型级差异**  
   需要采集 Account ID；某些模型只走原生 `/ai/run/{model}`；OpenAI 兼容层的 Responses 仅部分模型可用。模型目录中 `@cf/...` 带发布方前缀，保持原样发送。大于一层的企业账号需注意 API token 权限范围。

9. **OpenCode Go / OpenCode Zen 不要合并**  
   两者域名相近但产品/额度不同；模型清单随套餐变化，`opencode-go` 的 OpenAI 入口只是其中一个 facade。可在 UI 标注“订阅套餐”“按量市场”“模型级上游协议”风险，提供按 key 拉取模型（或读取当前目录快照）与降级提示。Zen 免费档在第三方客户端可能 403，不要作为默认推荐。

10. **Perplexity 暂缓或专门做迁移适配**  
   现状：旧 Sonar `/chat/completions` 支持已于 2026-09-27 结束，官方正在把同步/流式请求改写到 Agent API（2026-12-16 文档），新项目推荐 `/v1/agent` 或 `/v1/responses`。StarUp 若不实现 Responses/Agent API，建议把 Perplexity 标为 `legacy/不可用`，仅保留卡片与官方说明，不用 Chat 适配器冒充稳定可用；若目标用户强需求，再实现专门适配。OpenAI、Anthropic、Google 三家升级后的模型也可经 Perplexity Orchestrator 调用，这是另一条产品线，不混入普通 provider。

11. **对目录数据落地缓存与版本**  
   在构建时打包 `models.dev` 的种子快照（并记录 `snapshotAt` 与来源），运行时允许刷新 `https://models.dev/api.json` 或从各供应商 `/models` 拉取。不要每次发消息实时请求 7 MB 的目录；更新失败时继续使用上次快照。展示“目录价格仅供参考”，并允许用户隐藏/覆盖。对已下架模型不要立刻删除历史会话中的引用，只禁止新选并保留显示名。

12. **以“连接测试矩阵”取代单一“测试连接”**  
   至少测：鉴权、模型列表、Chat 非流式、Chat 流式、tool_calls（若声明支持）、图片输入（若声明支持）、reasoning 字段（若声明支持）。结果写回模型配置作为 `compatibility` 状态，而不是要求用户猜测为什么 200 但 Agent 不动。Roo Code 的“只用 native tool calling”与 Open WebUI 不转换原生 Anthropic 的教训都说明：协议兼容是分能力的，不是布尔值。

---

## 7. 不确定项与后续核实清单

- **模型/价格/上下文**：第 4 节所有模型 id、能力与价格为 2026-12-22 的 `models.dev` 快照或官方示例；模型可能随时下架、改名或调整上下文。上线前用各供应商 `/v1/models` 与官方定价页二次核验，UI 标注快照时间。
- **需实机验证的路径/兼容性**：
  - 智谱 `open.bigmodel.cn/api/anthropic` 与 Z.AI `api.z.ai/api/anthropic`：SDK 最终请求路径是否确为 `/v1/messages`、Anthropic version 是否只接受特定值、哪些 GLM 模型开放给 Anthropic 入口；本轮只确认了官方列出的 Base URL。
  - 讯飞 Spark-X2/X2.6：营销页有 X2.6 1M，HTTP 文档只确认 X2（`spark-x`）和 X1.5；X2.6 的 API `model` 与端点未核实。
  - 百度千帆：除 `ernie-5.0` 外，X1.1 与 ERNIE-4.5 Turbo 的当前 `model` 字符串仅从版本名推断，需在千帆控制台或 `/v2/models` 核实。
  - Lambda：Base 来自 LiteLLM 官方页而不是 Lambda 官方当前页；模型示例可能已被新模型取代，需核实官方 `/v1/models`。标为 `beta`。
  - LocalAI 的 Anthropic 兼容端点具体路径、llama.cpp 是否计划支持 Anthropic 入口，本轮未取得。
  - `vllm` 的 Anthropic Messages 兼容能力来自 v0.14.1 的 Claude Code 集成文档，具体版本特性/工具调用支持需以部署版本实测。
  - Anthropic 版本从 `2023-06-01` 迁到 `2026-10-21` 的时间表和新 header 的完整要求，需以官方迁移文档后续更新为准；第三方可能长期停留在旧版本。
- **Perplexity**：迁移在 2026-12 仍在进行，`/chat/completions` 兼容期与最终下线时间存在变化；上线前再查官方迁移文档。暂定 `legacy`。
- **OpenCode Go / Zen**：套餐模型清单与使用政策可能随地区、账号计划变化；依赖官方 `/models` 或登录后控制台快照，不把示例清单写死。
- **Hyperbolic**：官方摘要写 600 RPM、正文写 300 RPM（不同资源/层级口径未明）；适配器不要把具体 RPM 写死，做 429 退避与可配置限流。
- **区域与域名**：Azure 中国区或非公有云由世纪互联运营，域名/鉴权/模型可用性与全球 Azure 不同，本轮只按 Microsoft Learn 公有云 v1 文档标注 `{RESOURCE}` 占位式；中国区需单独核验。阿里云百炼国际站、MiniMax 国内/国际站、Kimi 国内/国际、硅基流动国内/国际域名不同，切勿自动互填 key。
- **Vertex global / regional 端点与 Model Garden 第三方模型**：目录列出了模型，但各模型可用的 location、是否需 `maas` 端点或特定角色未逐项验证；上线前按模型卡确认，默认只开放 Gemini 的常见 regional 路径并让用户选择 location。
- **价格单位**：`models.dev` 的 cost 字段数值来自目录，币种/单位以目录文档为准；不同渠道（OpenRouter、Requesty、TokenHub、Poe、GitHub 等）加价或套餐计费不同，不能拿目录价当账单。Starter 版本建议只展示“参考输入/输出价”，并显示来源与快照日期。

---

## 8. 关键来源

### 开源项目

- [LiteLLM Providers 文档](https://docs.litellm.ai/docs/providers) · [OpenAI-compatible](https://docs.litellm.ai/docs/providers/openai_compatible) · [OpenCode Go](https://docs.litellm.ai/docs/providers/opencode_go) · [Lambda](https://docs.litellm.ai/docs/providers/lambda_ai) · [Proxy Quick Start](https://docs.litellm.ai/docs/proxy/quick_start)
- [models.dev GitHub](https://github.com/anomalyco/models.dev) · [models.dev 实时 API](https://models.dev/api.json)
- [One API GitHub](https://github.com/songquanpeng/one-api)
- [New API GitHub](https://github.com/QuantumNous/new-api)
- [Cherry Studio GitHub](https://github.com/CherryHQ/cherry-studio) · [Cherry Studio 文档](https://cherryai.com/docs/en/)
- [Dify 创建新模型供应商](https://docs.dify.ai/en/develop-plugin/dev-guides-and-walkthroughs/creating-new-model-provider) · [Dify 模型供应商](https://docs.dify.ai/en/cloud/use-dify/workspace/model-providers)
- [Open WebUI 连接供应商](https://docs.openwebui.com/getting-started/quick-start/connect-a-provider) · [Open WebUI Completions API](https://docs.openwebui.com/reference/api/completions)
- [Cline GitHub](https://github.com/cline/cline) · [Cline OpenAI Compatible](https://docs.cline.bot/provider-config/openai-compatible)
- [Roo Code Providers](https://docs.roocode.com/providers) · [Roo Code OpenAI Compatible](https://docs.roocode.com/providers/openai-compatible)
- [Aider OpenAI-compatible](https://aider.chat/docs/llms/openai-compat.html) · [Aider 高级模型设置](https://aider.chat/docs/config/adv-model-settings.html)
- [Continue Providers](https://docs.continue.dev/customize/model-providers/overview) · [Continue OpenAI](https://docs.continue.dev/customize/model-providers/top-level/openai)

### 厂商官方（关键核对项）

- OpenAI：[模型](https://platform.openai.com/docs/models) · [API 文档](https://platform.openai.com/docs)
- Anthropic：[Messages API](https://docs.anthropic.com/en/api/messages) · [API 版本迁移 2026-10-21](https://platform.claude.com/docs/en/api/migration-2026-10-21.md)
- Google：[Gemini API 模型](https://ai.google.dev/gemini-api/docs/models) · [Gemini OpenAI 兼容](https://ai.google.dev/gemini-api/docs/openai) · [Vertex AI 模型](https://cloud.google.com/vertex-ai/generative-ai/docs/models) · [Claude on Vertex](https://cloud.google.com/vertex-ai/generative-ai/docs/partner-models/claude)
- Azure：[Azure OpenAI v1 API 生命周期](https://learn.microsoft.com/en-us/azure/foundry/openai/api-version-lifecycle) · [Azure AI 模型目录](https://learn.microsoft.com/en-us/azure/ai-services/openai/concepts/models)
- DeepSeek：[Anthropic API 指南](https://api-docs.deepseek.com/guides/anthropic_api) · [价格与模型](https://api-docs.deepseek.com/quick_start/pricing)
- 阿里云百炼：[Model Studio 模型目录](https://www.alibabacloud.com/help/en/model-studio/models)
- 智谱 / Z.AI：[BigModel 文档](https://docs.bigmodel.cn/) · [Z.AI 文档](https://docs.z.ai/guides/overview/pricing) · [Z.AI Claude Code 配置](https://docs.z.ai/devpack/tool/others)
- 月之暗面 Kimi：[API 文档（中国站）](https://platform.kimi.com/docs/api/chat)
- 阶跃星辰：[OpenAI 兼容接口](https://platform.stepfun.com/docs/zh/guides/developer/openai)
- 腾讯云：[TokenHub 文档](https://cloud.tencent.com/document/product/1823/130050) · [混元 OpenAI 兼容](https://cloud.tencent.com/document/product/1729/111007)
- 火山引擎：[方舟大模型 API](https://www.volcengine.com/docs/82379/1330310)
- 百度智能云千帆：[模型列表](https://intl.cloud.baidu.com/zh/doc/qianfan/s/7m95lyy43-intl) · [API 在线调试](https://cloud.baidu.com/doc/qianfan/s/rmh4stn9m)
- 讯飞开放平台：[Spark HTTP 调用文档](https://www.xfyun.cn/doc/spark/HTTP%E8%B0%83%E7%94%A8%E6%96%87%E6%A1%A3.html)
- 零一万物：[开放平台](https://platform.lingyiwanwu.com/docs) · 百川：[文档](https://platform.baichuan-ai.com/docs-v2/guide)
- DeepInfra：[Quickstart](https://docs.deepinfra.com/quickstart) · Fireworks：[文档](https://fireworks.ai/docs/) · Together：[OpenAI 兼容](https://docs.together.ai/docs/inference/openai-compatibility)
- Cohere：[Compatibility API](https://docs.cohere.com/docs/compatibility-api) · Groq：[OpenAI 兼容](https://console.groq.com/docs/openai) · Cerebras：[模型总览](https://inference-docs.cerebras.ai/models/overview)
- Mistral：[模型](https://docs.mistral.ai/getting-started/models/) · xAI：[模型](https://docs.x.ai/docs/models) · Hyperbolic：[Inference 概览](https://www.hyperbolic.ai/docs/inference/overview.md)
- Novita：[API Overview](https://docs.novita.ai/api-reference/api-reference-overview) · Nebius：[Token Factory](https://docs.tokenfactory.nebius.com/) · SambaNova：[支持模型](https://docs.sambanova.ai/cloud/docs/get-started/supported-models)
- Lambda：[官方文档](https://docs.lambda.ai/api) · [LiteLLM 对接](https://docs.litellm.ai/docs/providers/lambda_ai)
- OpenCode：[Go 文档](https://opencode.ai/v2/docs/console/go/) · [Models 文档](https://opencode.ai/v2/docs/console/models/)
- OpenRouter：[文档](https://openrouter.ai/docs) · Hugging Face：[Inference Providers](https://huggingface.co/docs/inference-providers) · NVIDIA：[NIM 文档](https://docs.api.nvidia.com/nim/) · Baseten：[Model APIs](https://docs.baseten.co/inference/model-apis/overview) · ModelScope：[API-Inference](https://modelscope.cn/docs/model-service/API-Inference/intro)
- Requesty：[模型路由](https://requesty.ai/solution/llm-routing/models) · Poe：[OpenAI 兼容 API](https://creator.poe.com/docs/external-applications/openai-compatible-api) · Portkey：[推理 headers](https://docs.portkey.ai/docs/api-reference/inference-api/headers)
- Cloudflare：[Workers AI OpenAI 兼容](https://developers.cloudflare.com/workers-ai/configuration/open-ai-compatibility/) · GitHub Models：[退役文档](https://docs.github.com/en/github-models)
- Perplexity：[API 参考](https://docs.perplexity.ai/api-reference/index)
- 本地：[Ollama OpenAI 兼容](https://docs.ollama.com/api/openai-compatibility) · [Ollama Anthropic 兼容](https://docs.ollama.com/api/anthropic-compatibility) · [LM Studio Developer](https://lmstudio.ai/docs/developer) · [vLLM OpenAI 兼容](https://docs.vllm.ai/en/latest/serving/openai_compatible_server.html) · [llama.cpp server README](https://github.com/ggml-org/llama.cpp/blob/master/tools/server/README.md) · [LocalAI](https://localai.io/docs/) · [LiteLLM Proxy](https://docs.litellm.ai/docs/proxy/quick_start)

---

*笔记完。模型目录与厂商端点处于持续变化中；第 4 节中标注“需核实”的内容请在实现前先通过官方控制台/API 实测，再写入 StarUp 默认配置。*
