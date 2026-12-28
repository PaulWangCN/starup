# 模型上下文窗口与计费参考价（内置模型目录）

本文说明 StarUp 当前如何解析模型上下文窗口、压缩阈值与调用成本，以及内置模型目录快照的来源与边界。

## 为什么需要内置模型目录

很多供应商的 `/models` 接口只返回模型 ID、名称与能力标记，不给上下文窗口和价格（典型如 OpenCode Go：`deepseek-v4.1-flash` 只有 `{id,name,capabilities,source:'vendor-api'}`）。仅凭模型名启发式推断会把 `deepseek-v4.1-flash` 判成 128,000 上下文，导致对话上下文占用显示偏低、自动压缩过早触发，用量也会被记为未定价。

StarUp 现在随包携带一份**静态模型目录快照**（`src/web/modelCatalogData.ts`，生成于 `2026-12-27T00:00:00Z`），运行时只读本地模块，不读取 DSH 安装目录、不发起任何网络请求。快照覆盖 42 个目录 provider、1,746 个模型，以及用于识别自建/代理地址的 endpoint 线索（host + path 前缀）。

## 生成脚本与来源

生成脚本：`node scripts/build-model-catalog.cjs [--asar <app.asar>] [--cost-meter <provider-pricing.json>] [--out <file>] [--no-cost-meter]`

- 模型元数据（上下文窗口、最大输出、输入/输出/缓存读/缓存写参考价、展示名）来自本机安装的 DeepSeek Harness（pi-ai）模型目录数据：`<app.asar>/dsh/node_modules/@earendil-works/pi-ai/dist/providers/data/*.json`。脚本只读归档文件，不依赖网络。
- OpenCode Go 等模型的峰谷价与检查日期来自 `dsh-cost-meter` 插件的 `docs/provider-pricing.json`（只取 USD 计价条目）。OpenCode Go 的峰时为 **UTC 周一至周五 01:00–04:00 与 06:00–10:00**，其余时段（含周末）为谷时；`checkedAt` 记录该价目的人工核对日期。
- 重新生成会整体覆盖 `src/web/modelCatalogData.ts` 的 `MODEL_CATALOG`、`MODEL_CATALOG_ENDPOINTS` 与 `MODEL_CATALOG_GENERATED_AT`；找不到任何来源时脚本以非零退出，不覆盖现有快照。

## 上下文窗口解析

入口：`src/web/modelCatalog.ts` 的 `resolveModelWindow(modelId, modelRef, options)`，`options` 携带 `provider`（供应商种类）、`providerId`（模型配置 id）、`baseUrl`（用于 endpoint 线索）与 `fallbackMaxOutputTokens`。

优先级从高到低：

1. **显式值**：模型条目里的 `contextWindow` / `maxOutputTokens`（用户在模型配置弹窗里填写或厂商 `/models` 明确返回）。来源标记为 `explicit`。
2. **内置目录**：按 provider 线索（具体 endpoint host+path > 唯一 host > provider 种类/别名 > 配置 id）定位目录 provider，再按模型 ID 查找：原样 → 去掉尾部 `-YYYYMMDD` / `-YYYY-MM-DD` / `@日期` 后缀 → 去掉 `-latest`。来源标记为 `catalog`，并返回命中的 `catalogProvider` / `catalogModel`。
3. **启发式推断**：目录未命中时按模型名推断（`inferModelContextWindow`），保持旧有回退，来源标记为 `inferred`。

上下文窗口：`src/web/context.ts` 的 `resolveModelContext` 统一走 `resolveModelWindow`。以 OpenCode Go 的 `deepseek-v4.1-flash` 为例：目录给出 `contextWindow=1,000,000`、`maxTokens=384,000`，压缩阈值 `computeThreshold(1_000_000, 384_000) = 730,000`（窗口减去最大输出与缓冲后的值），会话上下文占用与自动压缩都使用这个阈值。

模型配置的读取视图（`web/src/lib/modelCatalog.ts` 包装）与模型页、配置弹窗展示均调用同一解析函数，且配置弹窗显示的是解析后的上下文窗口，并与已保存的显式覆盖保持一致。

| 情况 | 上下文窗口 | 压缩阈值 | 上下文来源 |
| --- | --- | --- | --- |
| OpenCode Go · `deepseek-v4.1-flash`（无 `contextWindow` 字段） | 1,000,000 | 730,000 | `catalog` |
| 同上但用户显式填 200,000 / 64,000 | 200,000 | 130,000（按 200k 输出 64k 计算） | `explicit` |
| 目录未收录、无显式值的 `deepseek-*` | 128,000 | 按启发式最大输出计算 | `inferred` |

### 厂商目录刷新

`src/web/providers.ts` 的 `fetchRemoteModels` / `refreshProviderModels`：

- 远程条目缺少上下文/最大输出字段时，用内置目录补全（`withCatalogWindow`）；远程给了值则以远程为准。
- 远端刷新结果与旧记录合并时（`mergeRefreshedModel`），旧记录里**不是目录回填得出**的 `contextWindow` / `maxOutputTokens` / 价格视为用户手工覆盖并保留；旧值等于目录价（即自动目录价）时允许被新远程值刷新。
- 手工添加的模型（`source='manual'`）刷新后仍在，并以 `overlayManualOverride` 覆盖同 id 的厂商条目（名称、上下文、价格优先）。
- 刷新成功后会回写配置并同步默认模型；旧值中用户明确填写且与目录不同的覆盖不会被清掉。

## 计费参考价解析

单位统一为 **美元 / 百万 tokens**。解析入口：`resolveModelPricing(provider, modelId, modelRef, at, query)`，返回 `{ input, output, cacheRead, cacheWrite, source, billingMode, phase, catalogProvider, catalogModel, checkedAt, sourceUrl }`。

优先级：

1. **显式参考价（`explicit`）**：模型条目上的 `inputPrice` / `outputPrice` / `cacheReadPrice` / `cacheWritePrice`，或调用方在 `UsageContext.pricing` 传入的覆盖。显式字段逐个生效，未填写的字段可由目录补齐；只要任一显式字段生效即标记为 `explicit`。
2. **内置目录（`catalog`）**：目录记录的 `cost`（输入、输出、缓存读、缓存写）。若目录记录带有峰谷元数据（`billingMode: 'utc-peak'`），按调用时刻的 UTC 时间落在 `schedule.windows`（周一至周五、UTC 小时区间）与否选择 `peak` 或 `offPeak` 价目；`cacheWrite` 缺省为 0。OpenCode Go 的 `deepseek-v4.1-flash`：谷时 0.15 / 0.6 / 0.003 / 0，峰时 0.30 / 1.20 / 0.006 / 0。
3. **未知（`unknown`）**：目录未收录且没有完整显式输入/输出价 → 四项均为 `null`，调用记账 `priced=false`、`costUsd=0`，绝不猜价。

`computeCost(tokens, pricing)` 计算四项之和：`未缓存输入 × 输入价 + 缓存读 × 缓存读价 + 缓存写 × 缓存写价 + 输出 × 输出价`，再除以 1,000,000 并保留 8 位小数。输入价或输出价任一缺失/非法即视为未定价；缓存读/写价缺省时回退输入价。缓存写 token 来自 Anthropic `cache_creation_input_tokens` 或网关的 `cache_write_tokens`（`normalizeUsage` 保留并钳制到未缓存输入部分，`LLMService` 的用量归一化不丢弃该字段）。

### 记账与报表

- `UsageService.record`（`src/web/usage.ts`）：先取用量与配置里对应的模型条目，叠加调用方的 `pricing`，再调用 `resolveModelPricing`。结果写入用量行的 `pricingSource`（`explicit` / `catalog` / `unknown`）、`priced` 与 `costUsd`；`runner.ts` 的调用点不需要改动，未传 `pricing` 时自动使用配置模型字段或目录价。
- 用量汇总（`/api/usage` summary）：`byPricingSource` 按来源统计调用数与金额；`byModel[].pricingSource` 为单一来源，同一 provider+model 混用来源时为 `mixed`。
- 成本报告（`src/web/costReport.ts`）：`byPricingSource` 统计来源、调用数、token 与金额；`byModel` 增加 `cacheWriteTokens` 与来源标记（`catalog` / `explicit` / `unknown` / `mixed`）；Markdown 报告列出计价来源与未定价调用提示。

## 前端展示

- 模型页与模型配置弹窗：每个模型显示解析后的上下文窗口与价格来源徽标（自动目录 / 手动覆盖 / 未定价），`title` 提示目录 provider 与模型、峰谷阶段与检查日期；当前编辑的模型（默认模型）可填输入、输出、缓存读、缓存写参考价覆盖自动目录价。
- 用量页：成本卡与按模型表展示计价来源；未定价调用仍明确标为「未定价」，成本显示为未定价而非 0 元的误导金额；成本报告按来源汇总。
- 用量页的最近调用会显示缓存写 token 数（如「写 N」）。

## 已知限制

- 快照是静态的：价格与上下文窗口以生成日或 `checkedAt` 为准，不自动跟随厂家调价；用户在模型配置中手动覆盖即可纠正。重新生成需在有 DSH 安装或显式提供来源的机器上运行脚本。
- 峰谷时段只实现了 OpenCode Go 目录中的 UTC 工作日窗口规则，不处理节假日、临时调价或厂家历史价生效日期；未核对的价目不会写入快照。
- 模型 ID 匹配仅做大小写归一、日期后缀与 `-latest` 去尾，不做模糊匹配或跨 provider 借价；未命中即未定价。
- 目录仅含 USD 计价条目；其他币种或按次计费的产品不会写入价格，保持未定价。
- 成本为本地估算，不构成供应商账单；缓存写入按 `cacheWrite` 价或输入价回退估算，可能与实际账单的四舍五入/阶梯价存在差异。

## 测试

`src/web/__tests__/model-pricing.test.ts` 覆盖：OpenCode Go `deepseek-v4.1-flash` 无 `contextWindow` 时解析为 1,000,000 / 384,000 且压缩阈值为 730,000；显式覆盖优先；未知模型回退与未定价；峰谷价选择；`computeCost` 缓存写；`normalizeUsage` 缓存写字段；`UsageService.record` 的目录自动计价、显式覆盖与未知模型；`refreshProviderModels` 保留手工覆盖并补全目录上下文字段。全部使用临时目录与本地回环 mock，不联网、不调用真实模型。
