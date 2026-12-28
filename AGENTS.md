# AGENTS.md — StarUp 开发地图

StarUp 是面向开发者的本地 Harness Agent：在真实代码仓库里，让任意大模型安全地、可恢复地完成长程任务，并交付可复验的证据。一个看板任务由「主控规划 → 执行 → 只读验证 → 交付回执 → 人工验收」驱动；Electron 桌面端与独立 Web 控制台共用同一套后端（`src/web/`）和前端（`web/`）。

**设计取舍先读** [`research/positioning-2026-12/README.md`](research/positioning-2026-12/README.md)：会随模型变强而失效的壳功能少做；执行边界、可复验证据、运行韧性、上下文治理、可插拔扩展与自我迭代做深。新增能力先回答「模型再强一代，它是否仍然必要」，再动代码。

## 运行时与技术栈

- Node.js `>=24.0.0`（见 `package.json` `engines`），TypeScript 5.8（后端 `strict: true`，CommonJS，输出 `dist/`）。
- 后端：Express 4、Node 内置 `node:sqlite`（同步 API）。**不要**再引入 better-sqlite3、ORM 或新的 Web 框架。
- 前端：React 19 + Vite 7，手写 CSS（按页面/组件各自 `import './xxx.css'`），图标用 `lucide-react`。
- 桌面：Electron 43 + electron-builder 26。
- 测试：Jest 30 + ts-jest，无 ESLint/Prettier 脚本；风格跟随所在文件。

## 目录地图

| 路径 | 职责 |
| --- | --- |
| `src/web/app.ts` | 全部 HTTP 路由（`/api/*`）、SSE 通道、静态资源托管；按注释分节。只读热路径缓存与 gzip 协商也在这里（写版本 + 广播纪元 + 5s TTL，白名单见 `READ_CACHE_PATHS` / `READ_CACHE_PATTERNS`） |
| `src/shared/apiTypes.ts` | Web 后端与前端共用的纯 TypeScript API 类型（只有 `interface`/`type`，无 import、无运行时依赖）；`src/web/types.ts` 与 `web/src/types.ts` 从这里重导出 |
| `src/web/server.ts` | `startWebServer(options)`：装配 `WebStore` → `McpManager` → `WebRunner` → `WorkflowOrchestrator` → `createWebApp`，返回 `{ server, url, close, … }` |
| `src/web/cli.ts` | 独立 Web 服务入口：`--port`（默认 3200）、`--host`、`--data-dir` |
| `src/web/runner.ts` | 会话执行循环：组装提示词与工具、流式调用模型、执行工具、事件持久化与广播、审批、委派、上下文压缩、记忆注入 |
| `src/web/orchestrator.ts` | 看板任务状态机：规划（复杂任务强制动态分工）→ 计划确认 → DAG 并行执行（独立 worktree）→ 步骤完成自检 → 只读验证 → 自动返工（≤3 次）/降级门禁 → 交付回执 → 验收 / 人工打回 |
| `src/web/planPhases.ts` | 只读推导历史 `PlanPhase[]`（已归档计划版本 + 当前计划），供 `getWorkflow().phases` 与流程图展示当前阶段 + 可展开的历史规划 |
| `src/web/delivery.ts` / `repoLock.ts` | 验收后自动交付状态机（commit → 合并回基线分支 → push，失败可重试；表 `task_deliveries`）与按仓库目录的进程内串行锁 `withRepoLock` |
| `src/web/toolArgsRepair.ts` | 工具调用 JSON 参数容错修复（字符串内裸换行、尾逗号等），供 `submit_plan` 等工具失败自愈 |
| `src/web/store.ts` | `WebStore`：建表、迁移、CRUD、设置项；`delivery_receipts`、`evolution_*`、`exec_audit` 等都在此。`readVersion` / `readThrough(key, build)` 是按数据库写版本整体失效的派生读缓存，只缓存完全由数据库推导的只读结果 |
| `src/web/tools.ts` | 内置工具定义 `builtinToolDefs` / `workflowToolDefs` / `executeBuiltinTool` 与 `ToolRunContext`；核心工具规范名 `read` / `write` / `edit` / `glob` / `grep` / `bash`（旧名经 `LEGACY_TOOL_NAME_ALIASES` / `canonicalToolName` 过渡映射，旧参数键经 `normalizeToolArgs` 归一）；`read` / `write` / `edit` / `glob` / `grep` 限制在会话 cwd 内并拒绝符号链接逃逸，`bash` 的 `workdir` 必须是 cwd 内已存在子目录且经 `sandbox.runControlledExec` 执行并写 `exec_audit` |
| `src/web/sandbox.ts` | 受控命令执行：环境清洗、`local` / `docker` / `auto` 后端、超时与进程树清理、`probeDocker` |
| `src/web/secrets.ts` | Provider 密钥静态加密：AES-256-GCM，密文 `enc:v1:<iv>:<tag>:<ciphertext>` |
| `src/web/receipt.ts` | 交付回执：Git 事实、验证命令探测与执行、`payload_hash` 校验、JSON/JUnit 导出 |
| `src/web/verify.ts` / `src/cli/starup.ts` | 无头 CLI：`starup verify` 生成、校验、按原命令复验回执；`starup eval` 校验门禁包并在工作区无头复跑；退出码与 JSON/JUnit 输出；不启动服务、不调用模型 |
| `src/web/approvalGrants.ts` | 审批作用域授权纯逻辑：决定白名单、作用域 TTL（会话 12h / 任务 7d / 工作区 30d）、匹配与描述。Store 表 `approval_grants`，Runner 在策略评估后查有效授权 |
| `src/web/hooks.ts` | 工作区 Hooks v1：清单校验与指纹、信任、受控执行、审计。表 `hook_trust` / `hook_audit`，路由 `/api/workspaces/:id/hooks*`，前端 `web/src/pages/HooksPage.tsx` |
| `src/web/runGuard.ts` | 重复调用守卫：同一工具 + 规范化参数指纹，第 3 次拦截、第 5 次熔断（可配 `loop_guard`） |
| `src/core/llm/rateLimitGate.ts` | 429 长等待自愈的进程级闸门：`acquireRateLimitSlot`（返回幂等 release）、`noteRateLimit`、`noteRateLimitSuccess`、`getRateLimitGateSnapshot`、`resetRateLimitGates`；`run_waits` 表持久化等待区间 |
| `src/web/trace.ts` | 可观测性 v1：`buildTaskTrace`（任务 Trace + 当前根因 + 历史 failures）、`buildReliabilityOverview`（窗口聚合与失败分布）、`classifyFailureText`（失败文本 12 类归因）；只读推导既有表，不新增表；路由 `/api/traces/:taskId`、`/api/reliability/overview?limit=`，前端 `ReliabilityPage.tsx` |
| `src/web/otel.ts` | OTLP/HTTP 可观测性导出 v1：`traceIdForTask` / `traceSpanId` 确定性 ID、`buildOtlpTrace`（root → run → 子 span，默认脱敏、失败事件仅枚举与 run_id）、`resolveOtelConfig` / `getOtelExporterStatus`（环境变量解析、状态不回显地址或 headers）、`parseOtelHeaders`、`pushOtlpTrace`（单次 POST、1–30s 超时、`partialSuccess`、502 错误脱敏）；路由 `GET /api/otel/status`、`GET|POST /api/traces/:taskId/otlp`，前端 `ReliabilityPage.tsx` 的 OTLP 工具条 |
| `src/web/eval.ts` | 回归评测与升级回归门：`EvalService`、`buildEvalCandidates`（失败 Trace → 可复跑命令候选）、用例 CRUD、快照化受控执行、基线固定/自动选择、`evaluateEvalGate`、`buildEvalGateBundle`；表 `eval_cases` / `eval_runs` / `eval_run_items` / `eval_baselines`；路由 `/api/evals/*`（9 条，含 `GET /api/evals/gate-bundle`），前端 `EvalsPage.tsx` + `evals.css` |
| `src/web/evalCore.ts` / `evalGate.ts` | 可移植 CI 回归门：`evalCore.ts` 是不依赖 store / 服务的纯判定内核（cwd 解析、执行结果解释、delta、计数、门禁与通过率下限、JUnit 转义）；`evalGate.ts` 管 `EvalGateBundle` / `EvalGateReport` 契约、`payloadHash`、严格解析与校验、按包受控复跑和 JUnit 渲染。被 `eval.ts`、`app.ts`、`src/cli/starup.ts` 与评测页导出共用 |
| `src/web/evalWatch.ts` | 持续回归 v1：`EvalWatchService` 管理定时回归计划（间隔 / 5 字段 Cron，本机时区）与回归告警；默认 5 秒轮询到期计划、以 `trigger:'gate'` 调 `EvalService.startRun`、`finalize` 按结论维护告警（blocked → `regression`，失败 → `run_failed`，后续完成自动恢复）；连续 5 次运行失败自动暂停。表 `eval_schedules` / `eval_alerts`；路由 `/api/eval-schedules*`、`/api/eval-alerts*`；前端 `EvalsPage.tsx` 的告警与定时计划面板（`web/src/components/evals/Eval*Panel.tsx`、`EvalScheduleFormModal.tsx`、`evalWatchShared.ts`） |
| `src/web/agentDocs.ts` / `promptAssembly.ts` | 工作区 `AGENTS.md` 发现与按需注入；系统提示拼装（静态前缀在前，动态块在后） |
| `src/web/evolution.ts` | AI 自我迭代：偏好档案、证据驱动提案、版本快照与回滚、试用效果对比、事件轨迹。路由为 `/api/evolution/*`；前端 API 封装在 `web/src/evolutionApi.ts` |
| `src/web/policy.ts` | 动作级自主权策略、工具分类 `assessToolCall`、只读委派白名单、夜航/无人值守 ask 守卫 |
| `src/web/boards.ts` / `taskPhase.ts` / `taskEvents.ts` / `checkpoints.ts` / `inbox.ts` / `budget.ts` | 看板与阶段、对外阶段信号、任务事件流、步骤检查点与回滚、收件箱、预算 |
| `src/web/scheduler.ts` / `cron.ts` / `nightShift.ts` | 定时任务与 Cron 校验；夜航排期、早报、无人值守策略 |
| `src/web/providers.ts` / `providerCatalog.ts` | 模型配置 CRUD、连通性测试、厂商模型目录同步、全局默认 / 辅助模型解析；供应商预设 |
| `src/web/context.ts` / `memory.ts` / `usage.ts` / `costReport.ts` | 上下文压缩（`resolveModelContext` 走模型目录解析窗口）、长期记忆、用量账本（自动计价 + `pricingSource`）、成本归因导出 |
| `src/web/modelCatalog.ts` / `modelCatalogData.ts` / `scripts/build-model-catalog.cjs` | 内置模型目录（42 provider / 1746 模型快照，构建期从本机 DSH pi-ai 元数据与 dsh-cost-meter 价格生成，运行时零网络零依赖）：`resolveModelWindow`（上下文/最大输出，显式 > 目录 > 启发式）、`resolveModelPricing`（显式 > 目录峰谷/历史价 > 未定价，含 cacheRead/cacheWrite）；刷新厂商模型时合并目录并保留用户覆盖 |
| `src/web/codeIndex*.ts` | 本地代码索引（TS 编译器 API、worker_threads 后台索引）与 `code_search` 等工具；`CodeIndexService.impact()` 供 `code_impact` 使用 |
| `src/web/codeIntelligence.ts` | 只读静态分析：`code_diagnostics`（真实 TS 诊断）、`code_impact`（反向 import 闭包 + 测试建议），未注入持久索引时即时构图兜底 |
| `src/web/mcp.ts` | MCP stdio / Streamable HTTP / SSE 连接与工具桥接；stdio 子进程环境清洗 |
| `src/web/skills.ts` / `agents.ts` / `workspaces.ts` | Skills 扫描与启停覆盖层、Agent 模板（新装只有总控助手）、工作区与 Git worktree |
| `src/web/dynamicAgents.ts` | 约定式团队：`parseTaskSubagents`（主控内联 `subagents` / `reviewer` 的归一与校验）、`syncTaskDynamicAgents`（任务级动态专家物化/幂等/清理，id 由 taskId + key 确定性派生）、`ensureSessionDynamicAgent`（会话内 `delegate_task` 临时专家，同 label+提示词复用）、`cleanupSessionDynamicAgents`；表 `agents.origin='dynamic'` + `source_task_id`，id 前缀 `dyn-task-` / `dyn-session-` |
| `src/web/selfIteration.ts` | 「源码进化」标签页的后端：源码仓库绑定、就绪检查、建议转任务（与 `evolution.ts` 是两套功能，页面里并存） |
| `src/web/acceptanceReport.ts` / `browserEvidence.ts` | 验收单只读分享快照；无头 Chrome/Edge 截图与控制台证据 |
| `src/web/chatMedia.ts` / `speech.ts` / `preflight.ts` / `metrics.ts` / `seed.ts` / `roles.ts` | 图片附件、语音转写、环境预检、产品度量、首次启动种子（只播种总控助手；`purgeLegacyBuiltinAgents` 以幂等埋点 `migration_2_9_purge_legacy_roles` 一次性把旧内置角色从 `agents` 表硬删除，并把看板、会话、计划步骤、任务运行、用量归因、记忆、定时/夜航中的引用改指总控）、内置角色模板（仅总控） |
| `src/web/webSearch.ts` | 联网搜索与网页抓取：`WebSearchService`（配置校验、Key 加密与掩码、连通测试）、自动回退链（Tavily/Brave/Exa、SearXNG → Bing RSS → DuckDuckGo → 维基百科）与熔断、`safeFetchUrl`（仅公网 http/https、每跳 DNS/重定向校验、防 DNS rebinding、响应大小/类型/超时限制、正文提取）、`web_search` / `web_fetch` 运行时；设置键 `web_search_config`；路由 `/api/web-search/config`、`/api/web-search/test`；前端 `WebSearchPanel.tsx`（设置页）；调研与安全边界见 `research/websearch-2026-12/README.md` |
| `src/core/llm/LLMService.ts` + `requestPolicy.ts` + `reasoning.ts` | Web 与 CLI 共用的四协议流式模型调用；重试 / 超时策略；`reasoning.ts` 把思考强度（auto/off/low/medium/high）映射为 OpenAI 兼容 `reasoning_effort`、Anthropic 思考预算、Gemini `thinkingConfig`、Ollama `think`，不支持的模型回退为不带该参数的请求 |
| `src/index.ts` / `src/cli/` / `src/core/` | 交互式 CLI（`npm run chat`）与核心库：会话、记忆、提示词、工具、KAIROS 等。控制台流程不经过这里的 Agent Team 编排 |
| `web/src/` | 前端：`App.tsx` 路由、`router.ts`、`api.ts`、`pages/`（19 页，懒加载，含 `HooksPage.tsx`、`ReliabilityPage.tsx`、`EvalsPage.tsx`、`CapabilitiesPage.tsx`）、`components/`（按域分子目录）、`styles/`、`types/`、`lib/` |
| `desktop/` | Electron 主进程 `main.ts`、`preload.ts`（`contextBridge` 白名单）、自动更新 `updater/update-manager/update-install.ts` |
| `src/__tests__/`、`src/web/__tests__/`、`desktop/__tests__/` | Jest 用例；`src/web/__tests__/` 是控制台后端主战场 |
| `scripts/` | `version.cjs`（版本号计算/校验）与基准等开发脚本 |
| `research/`、`docs/` | 调研与方案取舍、截图与用户文档；`docs/prd/` 等是历史资料，可能滞后于代码 |

## 关键数据流

### 启动

```text
desktop/main.ts ──(authToken、safeStorage 解出的 masterKey、随机端口)──▶ startWebServer
src/web/cli.ts ──(--port/--host/--data-dir)──────────────────────────────▶ startWebServer
startWebServer: new WebStore(dataDir) → new McpManager → new WebRunner → new WorkflowOrchestrator → createWebApp → listen
```

独立 Web 控制台默认 `http://127.0.0.1:3200`，无登录校验；桌面端监听 `127.0.0.1` 随机端口，每次启动生成令牌，首次以 `?desktop_token=` 换 `HttpOnly; SameSite=Strict` Cookie，之后所有请求都要通过校验（`server.ts` + `app.ts` 中间件）。渲染进程 `contextIsolation` + `sandbox`，通过 `window.starupDesktop` 暴露白名单能力。

### 会话执行（`runner.ts` `executeRun`）

```text
用户消息 → 选择 Agent / 模型（步骤覆盖 > Agent 绑定 > 全局默认）
  → buildToolset → buildSystemPrompt
  → composeSystemPrompt(静态提示, { agentDocs, profile, memory })   ← 静态前缀在前，动态块在后（profile 来自 evolution.ts）
  → ContextService.build（估算 token、按阈值滚动压缩）
  → LLMService 流式调用（每次尝试前向 rateLimitGate 申请并发槽并在本次尝试结束释放；5xx/网络错误/超时按常规预算退避重试，默认最多 3 次；流已输出则不重放；429 不消耗常规重试）
  → 事件 text_delta / reasoning_delta / tool_call_start 写入并在有订阅者时广播
  → 429（且尚未输出内容、非“账户额度/计费”类永久错误）：noteRateLimit 记录冷却并把该供应商并发额度 −1（不低于 1）→ 下一轮 acquireRateLimitSlot 在冷却窗口内睡眠（可被停止信号中止）→ onRateLimitWait 回调让 Runner 写 run_waits(open)、设置 run.rateLimit、广播事件并记任务事件 → 冷却结束恢复调用后 onRateLimitResumed 收口等待行与状态 → 从同一轮重试（此时尚未向界面输出任何内容）
       主对话/主任务调用不设累计等待上限，只受单次冷却上限（默认 5 分钟；Retry-After 可突破冷却上限，但封顶 1 小时）与用户停止约束；后台辅助调用可传 rateLimitMaxWaitMs（自动压缩传 60s），超限则放弃该次辅助调用。停机时仍在等待的运行由 recoverRateLimitedSessions 在重启后续跑
  → for each tool_call:
        RunGuard.inspect(canonical 工具名 + 规范化参数)        ← 第 3 次拦截并回提示，第 5 次熔断本轮
        hooks pre_tool_use（真实分派前；blocked 则返回错误并写审计/tool_call 事件，不执行工具）
        executeOneTool → executeBuiltinTool / MCP 工具 / 子代理
        tools.ts：read/write/edit/glob/grep 限制在会话 cwd 内（防符号链接逃逸；旧名经 canonicalToolName 归一，list_dir 仅过渡兼容）
        bash（兼容旧名 exec_command）→ workdir 限定在会话 cwd 内已存在子目录 → sandbox.runControlledExec → 写 exec_audit
        需要审批 → policy.assessToolCall → approval_grants 持久授权（ask→auto，写审计）→ 夜航守卫 → 审批（ask_user 结构化提问）
        hooks post_tool_use（追加检查反馈；失败只审计，不影响工具原结果）
        工具结果返回，进入下一轮
  → 无工具调用即结束；按设置触发记忆自动提炼
```

- **系统提示分块**：静态提示只以稳定前缀出现，`AGENTS.md`、个人习惯（`profile`）与长期记忆作为动态块追加；**代码图谱不再每轮自动注入仓库地图**，需要时由模型调用 `code_search` / `code_references` / `code_context`。
- **自我迭代注入**：每个 run 开始时由 `buildProfilePromptBlock(store)` 读取生效的偏好规则与提示词补充，作为 `profile` 动态块拼进系统提示。每个非委派 run 结束时调用 `maybeAutoLearn(store)`：默认 2 分钟冷却，只从近期任务推导并写入习惯候选与 `learning` 事件，不会生成提案、改设置或写提示词（提案只能由用户点「重新分析 / 学习」或显式调用 API 生成）。应用 / 回滚版本后 `profile` 块才会变化。
- **工作区 `AGENTS.md`**：根文档先注入；工具访问子目录时把嵌套 `AGENTS.md` 按「根 → 子目录」追加到该次工具结果。没有 `AGENTS.md` 时回退 `CLAUDE.md`；永不读取 `AGENTS.local.md`、工作区外路径。总预算 12000 字符、单文件 6000 字符。
- **委派与按需专家**：`delegate_task` 创建只读子代理（工具集白名单 `DELEGATE_READONLY_TOOL_NAMES` + 策略层双重限制），不是操作系统沙箱。普通对话允许主控传 `label` + `systemPrompt` + `task` 即时生成会话级临时专家（`ensureSessionDynamicAgent`，`source_task_id='session:<sessionId>'`、`origin='dynamic'`，同会话同 label+提示词复用），会话删除时清理；`delegate_task` 归入 `delegate` 策略类别，聊天/计划/评审/执行自动允许，超出委派深度硬拒绝。看板任务由主控在 `submit_plan` 内联 `subagents` / `reviewer`，`syncTaskDynamicAgents` 物化任务级专家（`source_task_id=taskId`），`getWorkflow` 把任务级动态专家并入 `pending.agents`（不进入默认 Agent 列表，`GET /api/agents?includeDynamic=1` 可供 Agent 页只读展示），删除任务或任务会话时一并清理。系统提示的「按需生成临时专家」段只对允许委派的工具集出现（看板步骤/评审/translator/无工具/只读委派子代理不出现）。
- **429 长等待自愈**：限流闸门是按 key 共享的进程内 Map（`rateLimitGate.ts`），Web 主控、只读子代理、辅助调用、并行会话只要传同一个 key 就共享冷却与并发额度；Runner 对主调用与辅助调用都传 `rateLimitKey: provider.id || \`${provider.provider}|${provider.baseUrl || ''}\``，未传时 `LLMService` 退化为按 provider + baseUrl + model 推导。429 时 `noteRateLimit` 记一次连续限流：冷却 = `min(上限, base × 2^(n-1)) × 抖动(0.9–1.1)`，与 `min(Retry-After, retryAfter上限)` 取较大值；同时并发额度 −1（不低于 1）。默认 `STARUP_LLM_RATE_LIMIT_BASE_MS=1000`、`STARUP_LLM_RATE_LIMIT_MAX_COOLDOWN_MS=300000`（5 分钟）、`STARUP_LLM_RATE_LIMIT_MAX_RETRY_AFTER_MS=3600000`（1 小时）、`STARUP_LLM_PROVIDER_CONCURRENCY=3`。冷却结束后的成功请求才累计恢复：连续稳定成功 4 次并发额度 +1，上限为 maxConcurrency；冷却期内到达的旧成功不重置计数。`acquireRateLimitSlot(key, signal, onWait)` 在冷却中分片睡眠、并发满时 120ms 轮询，只在因冷却进入等待时回调一次 `onWait`，返回幂等的 release；获取与释放都在 `LLMService` 的速率循环内，不在 Runner 或工具层。**永久限流**（`isPermanentRateLimitError`：账户额度不足/计费受限）直接报错不等待；已输出内容后出现的 429 不重试。限流闸门只在进程内共享，不跨进程持久化（重启后从零开始，open wait 由账本恢复）。
- **等待可视化与账本**：`RateLimitWaitEvent`（providerKey/reason/waitMs/resumeAt/attempt）经 `onRateLimitWait` 交给 Runner：`store.beginRateLimitWait` 写 `run_waits`（含 session_id/run_id/task_id/provider_key/started_at/resume_at/ended_at/reason/attempt），`run.rateLimit = { providerKey, startedAt, resumeAt, waitMs, attempt, waitId }`，向前端发 `rate_limit_wait` 事件并写任务事件；`onRateLimitResumed` 关等待行并清 `run.rateLimit`。会话接口的 `rateLimit` 为 `RateLimitWaitInfo | null`，`useChatSession` 合并进 `hook.rateLimit`；看板任务级 `workflow.rateLimit` 经 `tasks` 刷新。`RateLimitBanner` 只是**只读倒计时条**（无唤醒/停止按钮，停止请用现有“停止运行/暂停任务”）；`TaskPage` 在等待时保持“进行中”chip 并隐藏长耗时提示。预算 `budgetStatus` 用 `rateLimitWaitMs` 扣减等待时间（含未收口的等待段，按 `min(now, resumeAt) - startedAt` 计）。`recoverRateLimitedSessions()`：对停机时仍有 open `run_waits` 的普通会话，按最后一条用户消息重新 beginRun（**重跑该轮，不是从断点恢复**，因此已产生的工具副作用可能重放，属于已知边界）；`kind='step'` 或对应任务计划仍处于 planning/executing/review 的，由 `WorkflowOrchestrator.recoverInterrupted()` 启动/续推任务；不存在的会话只收口等待行；其他悬空运行仍按原逻辑标中断。
- **流式事件**：`GET /api/events` 全局失效通知 + `GET /api/sessions/:id/events` 会话事件流；`broadcast('tasks', id)` 等名目驱动前端刷新。

### 内置工具命名与兼容策略（`tools.ts`）

核心工具向 Claude Code / DSH 对齐：**规范名（canonical）是模型可见的唯一推荐名**，系统提示词与工具 description 只写规范名与新参数。

| 规范名 | 参数 schema（必填加粗） | 行为与边界 |
| --- | --- | --- |
| `read` | **`file_path`**、`offset`、`limit` | 读取会话 cwd 内文本文件，返回带行号内容；路径限制在 cwd 内并拒绝符号链接逃逸 |
| `write` | **`file_path`**、**`content`** | 创建或覆盖文件，自动创建父目录 |
| `edit` | **`file_path`**、**`old_string`**、**`new_string`**、`replace_all` | 精确替换；`old_string` 必须在文件中唯一出现 |
| `glob` | **`pattern`**、`path` | 按文件名模式发现文件（支持 `*` / `?` / `**` / `{a,b}`，最多 200 条）；取代 `list_dir` 的推荐位置 |
| `grep` | **`pattern`**、`path`、`include` | 按正则搜索内容；`include` 为单个 glob（兼容旧参数名 `glob`），保留 `ignore_case` 语义 |
| `bash` | `description`、**`command`**、`timeoutMs`、`workdir` | 经 `sandbox.runControlledExec` 执行并写 `exec_audit`；`description` 仅用于 UI/事件/审批展示；`workdir` 为相对会话 cwd 的已存在子目录，越界、符号链接逃逸或非目录均拒绝；不声明后台运行 |

- **旧名过渡兼容**（`LEGACY_TOOL_NAME_ALIASES` / `canonicalToolName`）：`read_file→read`、`write_file→write`、`edit_file→edit`、`grep_search→grep`、`exec_command→bash`；`list_dir` 不再出现在工具定义、系统提示与推荐用法中，仅作为过渡兼容名保留分派。内部工具定义、权限分类（`policy.ts`）、只读子代理白名单（`DELEGATE_READONLY_TOOL_NAMES` 使用规范名 `read` / `glob` / `grep`，`list_dir` 仅兼容）、事件提取（`taskEvents.ts`）与审批展示统一使用规范名或经 `canonicalToolName` 归一后再判断，避免新名在权限、白名单、事件或审批中漏判。
- **旧参数键过渡兼容**（`normalizeToolArgs`）：`path→file_path`（read/write/edit）、`old_text/new_text→old_string/new_string`（edit）、`glob→include`（grep，`ignore_case` 语义保留）、`timeout_ms→timeoutMs`（bash）。对外 schema 与描述以规范参数为准，旧键映射后删除。
- **运行器（`runner.ts`）**：`executeOneTool` 保留模型原始工具名 `rawName` 仅用于 MCP 查找与 Hook matcher（旧 Hook 清单里的 `write_file` / `exec_command` / `read_file` 等 matcher 继续命中；Hook 的 `toolInput` 以归一后的 canonical 参数为主，仅在模型实际传入旧键时同时保留对应旧键；既有 Hook 脚本建议改读 canonical 键如 `file_path` / `old_string` / `include` / `timeoutMs`），随即归一为 canonical 名并用 `normalizeToolArgs` 归一参数；`isBuiltinToolName`、`assessToolCall`、`executeBuiltinTool`、审批、任务事件、重复调用守卫（RunGuard 指纹按 canonical 名）与系统提示（主提示词与只读子代理提示词只推荐 `read` / `glob` / `grep` / `write` / `edit` / `bash` 与 `timeoutMs` / `description` / `workdir`，不再推荐 `list_dir`）全部使用 canonical 名与 canonical 参数。`bash` 事件提取（`command_run` / `test_result`）、`payload.command` 均按 canonical 名 `bash` 判断（旧名 `exec_command` 归一后同样进入），标题在提供 `args.description` 时优先展示 description。
- **兼容期限与移除计划**：旧工具名与旧参数键在 v26.13 系列内过渡保留；**v26.13 系列结束后的下一个版本移除**旧名定义与旧参数映射，届时只接受规范名与规范参数。
- **`fetch_url` 兼容入口**：保留可用但标记 deprecated（已弃用），新调用优先 `web_fetch`；`web_search` / `web_fetch` 行为不变，`fetch_url` 仍与 `web_fetch` 共用受控抓取与网络策略。
- **不在对齐范围**：`code_search` / `code_references` / `code_context` / `code_diagnostics` / `code_impact`、`memory_search` / `memory_save`、`load_skill`、`ask_user`、`delegate_task`、`capture_browser_evidence`、`submit_plan` / `report_review` / `save_artifact` 的名称与语义保持不变；不引入 `apply_patch` / `update_plan` / `todo_write` / `view_image` 等工具，也不声明 `run_in_background`。

### 看板任务（`orchestrator.ts`）

```text
看板阶段（stages 带 kind：clarifying / plan / develop / review / done 等）
  → planFlow：主控 Agent 产出计划（submit_plan；可内联 `subagents` / `reviewer` 定义临时专家，syncTaskDynamicAgents 落库并记入 plan spec）；复杂任务（步骤数 ≥ 3）必须定义 ≥1 个 subagents 专家 + 1 个独立 reviewer，实现类步骤不得由总控或 reviewer 承担，否则返回 success:false 与逐条提示，模型可在同一轮修正（同轮 3 次仍不合格暂停 plan_failed），无效计划不物化动态专家；1–2 步简单任务允许总控执行 → 通过后步骤 `agentKey` 解析为 `dyn-task-*`、写入 dependsOn/acceptance 与 schedulingVersion=2 → 计划默认 auto 批准直接执行；plan_approval_default=always 或看板 planApproval=always 时停在计划待确认
  → executeSteps：按 `dependsOn` DAG 调度，同一时刻可并行多个 ready 步骤（上限：看板 `parallelLimit` > 设置 `plan_parallel_limit` > 默认 3，钳制 1..4）；并行写步骤各自独立 git worktree + 分支（基于任务 worktree 当前 HEAD，先自动提交未提交改动快照），完成后按 seq `git merge --no-ff` 回任务 worktree，冲突则该步 failed(merge_conflict)；非 Git/隔离关闭/创建失败自动回退串行（info 事件 parallelFallback）；只读/集成步骤等并行波次合并后在任务 worktree 执行
  → 步骤完成自检 verifyStepCompletion：最终回复承认未完成，或步骤数 ≥3 且非只读/集成类的实现步骤工作树零改动（gitFingerprint）→ 同会话追加一次纠正提示，仍不过则步骤 failed → 自动返工；每次写 step_verification 事件
  → reviewFlow：只读验证者（计划声明的 `reviewer` 动态专家 > 阶段指定 > 内置总控）运行测试并 submit_plan / report_review；passed=false → autoRework（不暂停等用户）
  → 验证通过、即将进入 awaiting_acceptance 前：maybeGenerateTaskReceipt
        receipt.status === 'failed' → 阻断验收并 autoRework
        verified / inconclusive → 正常进入待验收
  → autoRework（review / receipt / step 统一）：归档当前计划（archivePlanForReplan 写 revision）+ 带持久化 feedback 重规划并重跑（只计 plan.autoReworkCount，上限 3；重启后仍生效）；计数已达上限 → degradedGate：复用 detectReceiptCommands 探测并受控执行 typecheck/type-check/build（跳过 test；无编译类则跑全部探测命令；都没有则暂停），全部退出码 0 → plan.degraded=true + degraded_passed 事件 → done 进人工验收；失败 → degraded_failed + pauseTask(review_failed)
  → 人工验收：接受交付 / 继续修改 / 打回重做（rework_count 递增；人工打回与自动返工计数分开）
  → 服务重启：recoverRateLimitedSessions() 先处理 open wait：有 open wait 的会话/任务自动续跑（等待中的运行不标 failed）；其余 recoverInterrupted() 把悬空 running 运行标为 failed，活跃计划置为 paused(runtime_error)，可点重试
  → 步骤检查点：checkpoints.ts 自动/手动快照与回滚（先备份，仅 Git 工作区）
```

- **审批默认值**：交互式新任务风险驱动、默认直接推进（`plan_approval_default=auto`，可显式改为 `always`）；**无人值守（定时任务 / 夜航）默认不自动批准计划**，必须显式打开 `autoApprovePlan`。夜航守卫对需要审批的动作默认 `deny`。
- **审批作用域授权**：`ApprovalDecision = approve_once | approve_session | approve_task | approve_workspace | deny`；后三种由 `resolveGrantForDecision` 生成 `approval_grants` 行（TTL 12h / 7d / 30d，绑定 `actionKey`、作用域与审批单），Runner 在 `assessToolCall` 后按 会话 > 任务 > 工作区 查有效授权，把 `ask` 降为 `auto` 并写 `autoAllowedByGrant` 审计事件；`hardDeny`、`effect='deny'`、只读隔离不受影响。只有 outcome === 'ask' 的工具才可能被授权；普通对话不能用 `approve_task`。API：`GET /api/approval-grants?all=1`、`DELETE /api/approval-grants/:id`。前端：收件箱/任务页审批按钮（一次性 / 本会话 / 本任务 / 本工作区 / 拒绝）；设置页「已记住的授权」列表 + 撤销。
- **Hooks v1**：清单固定为 `<workspace>/.starup/hooks.json`（version 1，最多 64 条，≤256KB）；事件 `pre_tool_use` / `post_tool_use` / `session_start` / `session_end`，默认不运行。SQLite `hook_trust` 存 `enabled + manifest_hash`，只有显式启用且当前清单原始字节 hash 一致才执行；清单任意变化即 stale，需重新确认（启用接口带 `expectedHash`，不匹配 409）。执行走 `sandbox.runControlledExec`（JSON 事件经 stdin，附 `STARUP_HOOK_*` env；超时默认 15s、钳制 1–60s）。`pre_tool_use` exit 0 允许（可带 `additionalContext`），exit 2 或 stdout `{"decision":"block","reason":"..."}` 阻止，其他非零/超时/未知输出 fail-open 并审计；`post_tool_use` 只能追加反馈（单 hook 4000、合计 8000 字符），不能回滚；`session_start` 动态块追加在静态提示后（≤12000 字符）；`session_end` 仅非委派主 run，在 `executeRun` 的 `finally` 尽力执行（总预算 15s）。hook 自身调用不递归触发 hook。审计表 `hook_audit`；API `GET /api/workspaces/:id/hooks?auditLimit=`、`PUT /api/workspaces/:id/hooks/trust`、`GET /api/workspaces/:id/hooks/audit?limit=`。
- **交付回执**（`receipt.ts`）：收集 Git 事实（分支、HEAD、dirty、改动文件、diff stat）；工作树干净时在干净临时 worktree（HEAD）中跑检查，dirty 时在真实工作目录跑并如实标记 `dirty`/`clean`；自动探测 `typecheck` / `type-check` / `build` / `test`（排除常驻脚本）；`payload_hash` 为规范化内容的 sha256，可 `verify` 防篡改；导出 JSON / JUnit XML；落库 `delivery_receipts`。
- **计划分工与步骤自检**（`orchestrator.ts`）：`MAX_INVALID_PLAN_ATTEMPTS=3` 防死循环；`editPlan` 重存保留 `dependsOn`。`runOneStep` 完成后 `verifyStepCompletion` 用「未完成措辞正则」与「gitFingerprint（HEAD + status --porcelain + diff --binary + 未跟踪文件内容）」拦截虚报完成：首次失败在同一会话追加一次 `【系统自检未通过】` 纠正轮，仍失败则步骤 failed 进入自动返工；只读/验证/评审/调研类与集成收尾步骤、<3 步计划豁免零改动守卫；非 Git 目录只做措辞守卫。详见 `research/plan-orchestration-2026-12/README.md`。
- **自动返工与降级门禁**（`orchestrator.ts`）：`autoRework(rt,row,board,stage,{source:'review'|'receipt'|'step',feedback})` 统一处理评审未通过、回执失败、步骤失败/自检失败/合并冲突；持久化列 `task_plans.auto_rework_count / feedback / degraded / scheduling_version`；`feedback` 进入规划与步骤提示词；达到 `MAX_AUTO_REWORK=3` 后 `degradedGate` 只要求编译/类型检查/构建通过 + 运行无异常（`degraded_passed` → done 待人工验收；`degraded_failed` → 暂停 review_failed 保留证据）；`rework_requested` 事件 payload 带 `auto/source/autoReworkCount/maxAutoRework/targetStageId`。`WorkflowView` 顶层带 `autoReworkCount/maxAutoRework/feedback/degraded/parallelLimit`，`TaskPlan` 带同名字段；Trace 映射 `step_verification` → step span、`degraded_passed/degraded_failed` → milestone span。
- **DAG 并行执行**（`orchestrator.ts`）：仅 `schedulingVersion===2` 计划并行；`Runtime.active` Map 跟踪全部在途运行（单槽字段指向最近登记项保持兼容；暂停/取消逐一停止在途步骤会话）；`prepareParallelWave`/`runParallelWave` 为并行写步骤建独立 worktree 与 `starup-step-*` 分支并按 seq 合并回任务 worktree，完成后清理；并行波次内有步骤失败时等其它在途步骤结束、清理隔离工作树后统一进入返工。测试见 `src/web/__tests__/plan-orchestration.test.ts`（A 分工 / B 自检 / C 自动返工与降级 / D 并行）。
- **重规划保留历史**：`archivePlanForReplan` 在重规划前把旧计划版本以 `kind='archived'` 写入 `plan_revisions`（含步骤快照）；`buildPlanPhases(store, taskId)` 只读推导多阶段 `phases`（历史阶段 `active=false`，当前阶段 `active=true`；当前 steps 为空时用同版本 revision 兜底），`getWorkflow` 同时返回 `phases`。前端 `PlanFlowGraph` 默认只展示当前阶段的工作流图，已归档阶段折叠进可点击展开的「历史规划」（原因连接线、归档降饱和、只读查看），`PlanActivity` 展示当前/历史规划 run 的实时摘要与耗时，并可打开只读规划过程抽屉（独立 sessionId 模式）；规划 run 由 `store.createWorkflowSession(taskId, {agentId, mode:'plan', title})` 建立，`session.mode==='plan'` 的 run 在 `runner.ts` 使用更高 `maxTokens`（按模型 `maxOutputTokens` 钳制，最高 32768）减少长计划被截断。
- **`submit_plan` 韧性**：`executeOneTool` 解析参数 JSON 失败时先用 `repairToolArguments` 尝试修复并在结果里附注；仍失败返回结构化错误（含原因/位置/修改建议）且不执行半截工具。`finish_reason==='length'` 且 `submit_plan` 参数被截断时不执行该调用并回错误。规划 run 的 `submit_plan` 失败经 `WorkflowHooks.notePlanSubmitFailure` 通知编排器：同一任务累计 3 次无效提交（`MAX_INVALID_PLAN_ATTEMPTS`）后暂停为 `plan_failed` 并保留可读原因；`rejectPlan` 统一累计与写 `plan_submit_failed` 类任务事件（tool_call/phase=plan）。规划提示词要求精简合法 JSON（summary ≤1500、steps ≤8、instruction ≤600、systemPrompt ≤600）。
- **验收后自动交付**（`delivery.ts`）：`accept()` 只做验收标记并触发 `DeliveryManager.start(taskId)`（幂等）；状态 `pending→committing→merging→pushing→done/failed/skipped` 落 `task_deliveries`（`DELETE FROM task_deliveries WHERE task_id=?` 由删除任务级联清理），步骤：在任务 worktree 提交全部改动（含未跟踪）→ 把任务分支合并回基线分支（base 优先任务创建时记录的基线，合并经临时 integration worktree 与 `withRepoLock` 串行，主仓脏也不覆盖用户改动）→ 有 `origin` 时 push 任务分支与基线分支，无远程则只本地合并并记 `done`、`pushedAt=null`。交付失败不阻塞人工验收，可在任务页「交付」卡片点重试（`POST /api/tasks/:id/deliver/retry`，仅 `acceptedAt` 存在且状态 `failed` 时允许，成功返回 202 `{started, delivery, workflow}`；冲突返回 409），事件流通过 `onChange` 广播 `tasks`/`sessions`。单测 `delivery.test.ts`、`repo-lock.test.ts`。
- **计划页展示归属**：动态专家（`origin='dynamic'`）只在任务页「本任务专家」折叠面板展示（来自 `getWorkflow().experts`，随任务结束清理）；`AgentsPage` 只列长期 Agent（`GET /api/agents` 不含动态专家），新建任务弹窗不再手选执行 Agent（由计划与流程自动决定）。
- **审批执行说明**：`approvals.rationale` 列（旧库 `ensureColumn` 补列）；`runner.ts` 的 `extractApprovalRationale(live)` 在 `awaitApproval` 写入本轮正文（≤2000 字符，优先）或思考内容结尾（≤1200 字符）说明；`ApprovalRequest.rationale` / `InboxItem.rationale` 下发；收件箱与任务页审批卡展示「为什么这样做」（空值显示「Agent 未附执行说明」）。测试 `src/web/__tests__/approval-rationale.test.ts`。
- **预算与次数**：成本 / Token / 时长预算（80% 预警、硬拦截）、`maxRuns`、重试上限都在 orchestrator；超限暂停而非静默继续。
- **可观测性与失败归因**（`trace.ts`，只读推导，不新增表/列）：`buildTaskTrace(store, taskId, opts?)` 从 `task_runs` / `task_events` / 用量账本 / `run_waits` / `approvals` / `delivery_receipts` / `task_plans` 推导 `TaskTrace`——`outcome` 为 `delivered | paused | failed | active | idle | unknown`；`failureKind / failureSummary` 只描述**此刻尚未解决**的根因（delivered 后归零），`failures[]` 保留发生过的失败信号（时间倒序、去重、最多 50 条、message ≤500 字符）；`spans[]` 按 `startedAt` 升序保留最近 400 条并标 `spansTruncated`。失败文本分类优先级：预算 > 循环守卫 > 账户额度 > 普通限流 > 审批拒绝 > Hook 拦截 > 回执失败 > 测试失败 > 验收失败 > 中断 > 模型错误 > 工具错误，无法归类为 `unknown`；`quota_exhausted` 必须先于 `rate_limited`（额度不足常伴随 429 但不可恢复），回执失败优先于测试/评审结论。手动/门禁/待验收暂停不算失败，`paused` 且 `failureKind` 非空计入 `failedTasks`。`buildReliabilityOverview(store, { limit, now })` 按 `updatedAt` 倒序取窗口（默认 50、钳制 1..200），`totalTasks` 始终是全部任务数；`failureBuckets` 每个失败任务只计一个根因（各桶之和 ≤ `failedTasks`）。API：`GET /api/traces/:taskId`（任务不存在或非任务会话 404 JSON）、`GET /api/reliability/overview?limit=`。改口径同步 `src/web/__tests__/trace.test.ts`、README 与定位提案 §7。
- **OTLP 可观测性导出**（`otel.ts`，只读导出，不新增表/列、不调用模型）：`buildOtlpTrace(trace, { serviceName?, version?, now? })` 输出 `resourceSpans[0].scopeSpans[0].spans`：根 span `starup.task` 排第一且无 `parentSpanId`，`traceId` = sha256(`starup:task:<taskId>`) 前 32 hex、spanId = sha256(`starup:span:<taskId>:<sourceSpanId>`) 前 16 hex（全零时末位改 1），同一任务重复导出完全确定；子 span 命名 `starup.<kind>.<name>`，`model` → kind 3，其余 1；run span 挂 root，其余有 `runId` 且命中首条 run span 的挂该 run，否则挂 root（不自指）；时间用 `BigInt(Math.round(ms)) * 1_000_000n` 十进制字符串，子 span `end = endedAt ?? start + durationMs ?? rootEnd` 并钳制 `end >= start`，`starup.span.open = endedAt == null`；根属性白名单固定 28 条以内（7 基础 + 19 统计 + `failures_total` + `in_progress`），`in_progress = outcome ∈ {active, paused, idle}`；失败事件最多 50 条且只含 `starup.failure.kind/source/run_id`（不导出 message）；**绝不导出**任务 title/description、span title/detail、计划 summary、命令、工具参数、模型输出或原始错误文本；resource 含 `service.name`、`service.version`、`telemetry.sdk.name=starup`、`telemetry.sdk.language=typescript`、`telemetry.sdk.version`、`starup.trace.schema=starup.trace/v1`；scope 为 `starup.trace` + version。环境变量：`OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`（完整 URL）优先于 `OTEL_EXPORTER_OTLP_ENDPOINT`（去尾斜杠追加 `/v1/traces`）；`OTEL_SERVICE_NAME` 非空优先于调用方；`OTEL_EXPORTER_OTLP_TIMEOUT` 毫秒整数、默认 10000、钳制 1000..30000；`OTEL_EXPORTER_OTLP_HEADERS` 逗号分隔 `key=value`（值可 percent-encode、拒绝 CR/LF、≤32 条）。非 http(s) 或含 userinfo 的端点视为配置无效（`configured=false` + 固定错误文案，不回显原值）；状态接口只返回 `configured/endpointHost/endpointSource/serviceName/timeoutMs/headersConfigured/error`。推送 `pushOtlpTrace(trace, opts?)`：每次调用当时读取 env；未配置或无效抛 `BadRequestError`（400）且不发请求；强制 `Content-Type/Accept: application/json`（自定义 headers 不能覆盖，且不落日志）；单次 POST、`AbortSignal.timeout`、不自动重试、无后台队列；非 2xx / 网络错误抛 `HttpError(502)`，Collector 响应回显的 endpoint、path/query、header 值及其片段在写入错误或 `partialSuccess.errorMessage` 前替换为 `***`；2xx 返回 `OtlpPushResult{ok, partial, httpStatus, endpointHost, traceId, spanCount, rejectedSpans, collectorMessage, pushedAt}`。路由：`GET /api/otel/status`（no-store）、`GET /api/traces/:taskId/otlp`（`Content-Disposition: attachment; filename="starup-otlp-<safe>.json"`，no-store，未知任务或非任务会话 404 JSON）、`POST /api/traces/:taskId/otlp`（成功 no-store）。前端 `ReliabilityPage.tsx` 选中任务的 OTLP 工具条：状态徽标（已配置/未配置/配置无效/读取中/状态未知）、导出（Blob 下载并 toast）、推送（仅已配置且无 error 可用，防重入、晚到响应不覆盖新任务、成功/部分拒绝/未收到/失败状态行）；配置读取一次（env 改动需重启）；类型双写 `Otel*` / `Otlp*`。改映射/脱敏/路由同步 `src/web/__tests__/otel.test.ts`、README/README.en、定位提案 §7。

### 回归评测与升级回归门（`eval.ts` / `evalGate.ts`）

把失败 Trace 里真实执行过的测试/命令沉淀为回归用例，用受控执行复跑并与基线比较，给「升级是否引入回退」一个可存档的结论。**不调用模型**，不是能力排行榜。

- **用例与候选**：用例按工作区存于 `eval_cases`（title / description / command / cwd / timeoutMs / source `trace|manual` / taskId / failureKind / enabled）。`buildEvalCandidates(store, workspaceId)` 扫描该工作区最近 60 个任务（最近更新优先），只取 `outcome=failed` 或 `paused 且 failureKind 非空` 的任务 Trace，从 `test_result` / `command_run` 事件的 `payload.command` 提取真实命令，排序 failed test > failed command > done test > done command > other，按 command 去重；每任务最多 6 条、总候选最多 8 个。候选只是预填草稿，不自动建用例。命令长度 ≤2000、title ≤120、description ≤2000；timeoutMs 钳制 5000..600000、缺省/非法为 120000；cwd 为工作区相对 POSIX 路径、默认 `.`，创建/修改时 realpath 校验不得逃出工作区（符号链接、`..`、绝对路径拒绝）。
- **运行与安全**：`EvalService.startRun` 校验工作区存在、`trigger` 仅 `manual|gate`、同工作区无 running/进行中运行（否则 409）、至少一条启用用例（否则 400）。开始时对启用用例与各自的 `timeout_ms` 做快照落库 `eval_run_items`（运行中改删用例不影响本轮）；**基线在插入本轮运行之前解析**：`eval_baselines` 中固定的 completed 运行优先，否则最近一次 completed 运行，否则 none。后台逐条经 `sandbox.runControlledExec` 执行，每条命令前用当前工作区 realpath 重新校验 cwd（工作区/目录被删或逃出工作区则不执行，记 error 且不写执行审计）；每次实际 exec 后写 `exec_audit`（taskId=null；审计写失败不影响结果）。退出码 0 且 success 为 `passed`；非零退出码为 `failed`；超时、无退出码、执行器异常为 `error`；单条异常只影响自身，不拖垮整轮。运行器级异常把 run 标 `failed`、`verdict=inconclusive`，已落库的结果保留，未执行的保持 `skipped`。同一工作区同时只允许一轮；`POST /api/evals/runs` 返回 202 并在后台执行。
- **逐条增量与门禁**：`delta` — 基线没有该用例为 `new`（尚无基线统一 `unknown`）；基线 `passed` 而本次非 `passed` 为 `regression`；基线非 `passed` 而本次 `passed` 为 `fixed`；其余为 `same`。`verdict` — 无基线或 `baselineRunId=null` 为 `inconclusive`；`regressions>0` 为 `blocked`；否则 `pass`。**既有未修复失败不阻断**，但 `passRate = passed / total`（total=0 为 null）如实显示；因此首跑只建立基线，不宣称通过。单条输出摘录 ≤4000 字符；`error` 字段说明失败原因。
- **API 与前端**：`GET /api/evals/overview?workspaceId=&runLimit=`（runLimit 缺省/非法为 20、钳制 1..50；`latestRun` 含 items）、`POST /api/evals/cases`（201 `{case}`）、`PATCH/DELETE /api/evals/cases/:id`、`POST /api/evals/runs`（202 `{runId, run}`）、`GET /api/evals/runs/:id`（`{run}`）、`POST /api/evals/baselines`（`{workspaceId, runId}`）、`DELETE /api/evals/baselines/:workspaceId`、`GET /api/evals/gate-bundle?workspaceId=&runId=`（`EvalGateBundle`，`Cache-Control: no-store`）。`EvalService` 构造 `(store, { exec?, now?, onChange? })`，`createWebApp` 支持注入 `evalService`（测试可传桩 exec），默认服务经 `setChangeListener` 接 `broadcast('evals', workspaceId)`。**避免基线误读**：`overview.effectiveBaselineRunId/baselineSource` 是「下一次运行将采用的基线」；某次运行实际对比的是该运行的 `baselineRunId/baselineSource`（`latestRun` 上即是 latestRun 自己的值）。前端 `EvalsPage.tsx`（`#/evals`，标题「评测」，导航 `FlaskConical`）：工作区选择、运行评测 / 运行回归门、门禁结论卡、KPI、失败样本沉淀、用例新增/编辑/启停/删除、运行历史、明细抽屉、固定/取消固定基线、导出 JSON/导出门禁包；运行中 800ms、空闲 2s 轮询 + focus 刷新 + requestId 防竞态；截图 `docs/screenshots/electron-evals.png`，smoke ROUTES 共 19 条（含 `#/tasks` 与 `#/capabilities`）。
- **可移植 CI 回归门**：依赖方向严格单向 `eval.ts` → `evalGate.ts` → `evalCore.ts`，后者不得 import store / eval / evalGate。门禁包 `EvalGateBundlePayload` 为 `{format:'starup.eval-gate/v1', exportedAt, harnessVersion, workspaceName, baseline, cases}` + `payloadHash`（对除 `payloadHash` 外的规范化 payload 做 SHA-256，`computeEvalGateBundleHash` / `verifyEvalGateBundle`）；`cases` 是导出时启用用例的**冻结快照**（`caseId/title/description/command/cwd/timeoutMs/baselineStatus`, 1..200 条），`baseline` 冻结 `runId/source/capturedAt/total/passed/failed/error/skipped`。`buildEvalGateBundle(store, workspaceId, {runId?, harnessVersion?, now?})` 要求已完成基线（否则 400），只读不写；`GET /api/evals/gate-bundle` 直接返回。`parseEvalGateBundle` 做严格 schema 校验（格式、版本、hash 形态、时长/数量边界、cwd 不得绝对/含 `..`/反斜杠等），**不**在此比对 hash；`runEvalGateBundle(bundle, {root, exec?, policy?:{minPassRate}, now?, cliVersion?})` 假定调用方已校验，经 `sandbox.runControlledExec`（固定 `local` 后端、`envPassthrough: []`、maxOutput 16000）逐条顺序执行，执行前对每条 cwd 做 `resolveEvalCwd` realpath 复核，失败记 `error` 不执行；判定以包内 `baselineStatus`（缺省为 `new`，不会因本地改绑基线而改变）。`minPassRate` 为 `null` 时只看回退；设定且有基线时，零回退但 `passRate < minPassRate` 为 `blocked`；无基线 / 运行器失败为 `inconclusive`。退出码常量 `EVAL_GATE_EXIT_CODES`：`pass 0 / blocked 1 / inconclusive 2 / usage 64 / internal 70`。`renderEvalGateJUnit(report)` 输出 JUnit XML（控制字符净化）。前端：无基线时「导出 CI 门禁包」按钮禁用；导出成功后 `CiGateCard` 显示可复制命令 `starup eval --bundle <starup-eval-gate-<safe(workspaceName|id)>.json> --out eval-report.json --junit junit.xml`、文件名与用例数；`getEvalGateBundle(workspaceId, runId?)` 在 `api.ts` / `api.evals` 均有。
- **`starup eval` CLI**：`starup eval [workspaceDir] --bundle <file> [--out <report.json>] [--junit <junit.xml>] [--min-pass-rate <0..1>] [--json]`，解析在 `src/cli/starup.ts`（导出 `parseStarupArgs` / `EvalCommandOptions` / `runEvalCommand`）。顺序：校验工作区目录 → 输出路径冲突（out 与 junit 相同，或与 bundle 同路径，含 Windows/macOS 大小写不敏感）→ 读包与严格 parse → `verifyEvalGateBundle` 校验 hash → 校验通过才 `runEvalGateBundle` 并写 out / junit（父目录自动建）；**任何完整性/格式/路径检查失败都不得执行包内命令或写 out/junit**（缺口统一 64，完整性失败 exit 1 并在 stderr 与 `--json` 中打印期望/实际 hash）。`--min-pass-rate` 仅接受严格十进制 `0..1`（`0`、`1`、`0.8`、`.5`、`1.0` 等，拒绝科学计数法/百分号/越界）；重复单值选项报用法错。`--json` 时 stdout **只**输出一个报告 JSON（与 `--out` 文件字节一致）；非 JSON 输出中文摘要。CLI 正常路径不会产生 `inconclusive`（schema 禁止无基线，且先校验工作区存在），`runEvalGateBundle` 对无效根目录返回 `inconclusive` 的路径由 `eval-gate.test.ts` 覆盖；写文件失败或意外异常 exit 70。

### 持续回归与告警（`evalWatch.ts`）

定时回归计划让「升级回归门」在服务运行时自动按间隔或 Cron 复跑；结论异常时落到可确认、可自动恢复的告警。**不调用模型**，不新增第二套执行或判定逻辑，仍由 `EvalService` 以 `trigger: 'gate'` 运行。

- **计划与校验**：`EvalWatchService(store, evalService, onChange, opts)` 管 `eval_schedules` / `eval_alerts`；契约见 `types.ts` 的 `EvalSchedule`（`triggerType: interval|cron`、`cronExpr`、`intervalMinutes`、`nextRunAt`、`lastRunAt`、`lastRunId`、`lastVerdict`、`lastError`、`consecutiveFailures`、`autoPausedAt`、`running`）与 `EvalAlert`（`kind: regression|run_failed`、`status: open|acknowledged|resolved`、统计快照与 `resolvedRunId`）。间隔 1..525600 分钟（`normalizeIntervalMinutes`）；Cron 复用 `cron.ts` 的 `validateCron` / `parseCron` 与 `nextCronAfter`（5 字段、本机时区，`nextRunAt` 严格晚于 now）。名称 ≤80，创建可省略（用默认名），更新空串拒绝；创建校验工作区存在，默认 `enabled=true`。`updateSchedule` 只认白名单字段；停用清空 `nextRunAt` 与 `autoPausedAt`；手动重新启用清零连续失败与 `lastError` 并从 now 重排；改名同步该计划全部告警的 `scheduleName`。删除计划走 store 的 `deleteEvalScheduleWithAlertCleanup`，活跃告警置 `resolved`（`resolvedRunId=null`）、历史保留。
- **巡检与立即运行**：`start(autoStart=true)` 安装 `tickMs`（默认 5000，`EVAL_WATCH_DEFAULT_TICK_MS`）定时器并立即 `tick()` 一次；`app.ts` 创建实例后调用 `evalWatch.start(!process.env.JEST_WORKER_ID && process.env.STARUP_DISABLE_EVAL_WATCH !== '1')`，关闭服务时 `stop()`。`tick(nowMs?)` 用 `tickInFlight` 防重入，取 `listDueEvalScheduleRecords(now)`；同一计划 `running` / `starting` 中跳过；启动成功则把 `nextRunAt` 推进到下一次（从本次 now 算，不补跑错过的多次），写 `lastRunAt/lastRunId/lastError=null` 并 `finalize()` 等结果：`evalService.waitForRun(runId)`。同工作区已有别的评测在跑（`ConflictError` / status 409）不计数、不写库、不广播，下个 tick 重试；其他启动异常走 `recordStartFailure`：连续失败 +1、写 `lastError`（≤500）、推进原计划的合法 `nextRunAt` 或保持停用，连续 5 次（或 Cron 已无未来触发时刻）时自动暂停并清空排期；**启动失败不产生 `run_failed` 告警**（没有 runId 可指）。`runNow(id)` 走同一 `trigger:'gate'` 路径，返回 `{runId, run}`；计划自身运行中/启动中或工作区冲突为 409；停用计划可手动运行但保持停用/`nextRunAt=null`；到期计划被手动触发时把 `nextRunAt` 推到 now 之后，避免紧接着重复自动触发。
- **告警规则**（`finalize` → `applyFinalOutcome` / `commitRunFailure`）：`completed + pass` → 清零连续失败，把该计划全部活跃告警置 `resolved`（`resolvedRunId=runId`）；`completed + blocked` → 清零连续失败，只恢复 `run_failed`，再 `upsertAlert(kind='regression')`（复现时原地更新统计、原因与 `runId`，保留 `status` / `openedAt` / `acknowledgedAt`）；`completed + inconclusive` → 清零连续失败，只恢复 `run_failed`，不建 regression、不关闭既有 regression；`run.status==='failed'`、`waitForRun` 抛错/返回空/非终态 → `commitRunFailure`：连续失败 +1、`lastVerdict='inconclusive'`、upsert `run_failed`（保留 regression 告警），达到 `EVAL_SCHEDULE_AUTO_PAUSE_AFTER=5` 时 `enabled=false`、`nextRunAt=null`、`autoPausedAt=now`。同一计划同一类型同时只有一条活跃告警。`ackAlert`：`open → acknowledged`（写 `acknowledgedAt`），已确认幂等，已恢复 400，不存在 404；确认不关闭告警。所有计划/告警变更由构造时传入的 `onChange` 统一 `broadcast('evals', workspaceId)`，路由不重复广播。服务构造期间 `recoverInterruptedEvalRuns()` 已收口上次进程遗留的 running 评测。
- **路由与前端**：`GET /api/eval-schedules?workspaceId=`（`Cache-Control: no-store`，按 `nextRunAt` 升序、未排期在后，join 工作区名无 N+1）、`POST /api/eval-schedules`（201 `{schedule}`）、`PATCH /api/eval-schedules/:id`、`DELETE /api/eval-schedules/:id`、`POST /api/eval-schedules/:id/run`（202 `{runId, run}`）、`GET /api/eval-alerts?workspaceId=&limit=&activeOnly=1`（`{alerts, activeCount}`；limit 默认 50、钳制 1..100；`activeCount` 只按 workspaceId 统计，不受 `limit`/`activeOnly` 影响）、`POST /api/eval-alerts/:id/ack`。前端 `EvalsPage.tsx` 新增 `EvalAlertsPanel.tsx`（待确认/已确认/已恢复、历史折叠、确认）、`EvalSchedulesPanel.tsx`（新建/编辑/启停/立即运行/删除二次确认）、`EvalScheduleFormModal.tsx`（间隔/Cron 切换与本机时区提示）、`evalWatchShared.ts`（`shortRunId` 先去掉 `evalrun-` 前缀再取 8 位、调度格式化），类型双写 `EvalSchedule*` / `EvalAlert*`。smoke 路由共 19 条（含 `#/tasks` 与 `#/capabilities`；评测/告警面板未新增页面）。

### 前端 `web/`

- `web/src/main.tsx` → `App.tsx` → 布局与懒加载页面；`api.ts` 统一 fetch 封装；两侧 `types.ts` 只重导出 `src/shared/apiTypes.ts` 的共享类型（仅编译期类型，运行时只 `import type`），其余类型各自维护。
- 信息架构：侧栏固定 6 个一级入口（对话、任务、收件箱、自动化、能力、设置）。「能力」页 `#/capabilities`（`CapabilitiesPage.tsx` + `styles/capabilities.css`）分三组直达 Skills、MCP、Hooks、代码图谱、记忆、用量与成本、可靠性、评测与回归门、自迭代；设置页只保留基础配置并在顶部提供「模型与 Agent」入口卡片（模型、Agent 仍在 `#/models`、`#/agents`，其余页面原路由全部保留）。旧路由进入时 `AppShell.tsx` 的 `CAPABILITY_ROUTE_NAMES` / `TASK_ROUTE_NAMES` / `SETTINGS_ROUTE_NAMES` 决定高亮归属（看板归任务，Agent/模型归设置）；能力分组卡片的文案/描述集中在 `CapabilitiesPage.tsx` 的 `GROUPS`。改分组或页面路由时同步 `scripts/electron-smoke.cjs` 的 ROUTES 与 `web/src/router.ts`。
- 构建：`npm run web:build`（Vite，`root: web`，产物 `web/dist/`，由 Express 托管）。后端改动后要重新 `npm run build`；`node dist/web/cli.js` 不会热加载。
- 开发：`npm run web:dev` 起 Vite（5173，`/api` 代理到 3200），另开终端跑后端（`npm run web` 或先 `npm run build` 再 `node dist/web/cli.js`）。
- CSS 约定：全局入口只放令牌、布局与基础组件；页面/组件各自 `import` 自己的 CSS；流式回复按 64ms 合批、结束后才走 Markdown 渲染；轮询用内容快照复用未变 state。新增页面样式不要塞回入口。

### 桌面 `desktop/`

`main.ts` 内嵌 `startWebServer`（随机端口、`authToken`、`masterKey` 由 Electron `safeStorage` 解密或生成，见 `resolveDesktopMasterKey`），加载 `web/dist/index.html`。`preload.ts` 通过 `contextBridge.exposeInMainWorld('starupDesktop', …)` 暴露白名单 API；类型声明在 `web/src/types/desktop.d.ts`。更新走 GitHub Release 资产 `latest.yml` / `latest-mac.yml` 与 SHA-512 校验。安装包下载在 `desktop/updater.ts`：`>=4MB` 的文件走最多 8 连接 Range 分片并行（1–2MB 分片、每片最多重试 2 次、`Accept-Encoding: identity`），按偏移写入预分配的 `.part`，`<part>.json` 原子清单记录已完成分片，暂停/失败后保留清单只补下未完成分片；服务器忽略 Range 返回 200 时自动回退单流；`.part` 大小与进度统一用 `downloadedBytesForAsset` 计算（有有效清单按已完成分片求和，否则回退文件大小）；小文件保持单流。`desktop/update-manager.ts` 负责检查更新、暂停/续传与安装包文件清理。`npm run desktop:dev` 会重新编译前后端再启动 Electron。

**macOS 发布打包**：不要在 CI 里用单次 `electron-builder --mac` 同时打 x64 与 arm64——同一进程内两个 dmgbuild 并行挂载/卸载会偶发 `hdiutil: couldn't eject ... Resource busy`（26.12.6、26.12.8 均因此发布失败，仅给 DMG 卷名加架构后缀不能根治）。另外 `electron-builder --mac --x64` / `--arm64` 不会收窄 `electron-builder.yml` 中显式写了 arch 列表的 `mac.target`（两次调用都会各打一遍双架构）。因此发布与 `npm run dist:mac` 统一走 `scripts/build-mac-release.cjs`：为每个架构生成 `mac.target` 只含该架构的临时配置（`.tmp/electron-builder.mac-<arch>.yml`），串行调用 electron-builder，校验每个架构的 `latest-mac.yml` 没有混入另一架构产物，再用 `scripts/merge-mac-update-info.cjs` 合并成含两架构 zip+dmg 的完整清单（顺序：zip 先于 dmg，同类型 x64 在前，`path`/`sha512` 指向 x64 zip）。基础配置保持显式双架构，误用单次 `--mac` 会因清单合并重复而失败而不是静默漏架构；测试见 `desktop/__tests__/merge-mac-update-info.test.ts`。

## 常见改动落点

| 要改什么 | 改哪里 |
| --- | --- |
| 新增内置工具 | `tools.ts`：`builtinToolDefs` 加 schema，`executeBuiltinTool` 加分支，`ToolRunContext` 加所需运行时；`policy.ts` `assessToolCall` 补动作分类；需要审批的类别进 `POLICY_CATEGORIES`；只读委派可用性看 `DELEGATE_READONLY_TOOL_NAMES`；核心工具命名遵循「内置工具命名与兼容策略」，新增/改名须同步 `LEGACY_TOOL_NAME_ALIASES` / `canonicalToolName` / `normalizeToolArgs` 与提示词中的规范名 |
| 新增模型供应商 / 协议 | 预设：`providerCatalog.ts`；配置解析与默认模型：`providers.ts`；新协议实现：`src/core/llm/LLMService.ts`（四种协议：OpenAI 兼容、Anthropic、Gemini、Ollama）；重试策略在 `src/core/llm/requestPolicy.ts` |
| 模型上下文 / 自动计费 | 目录解析与价格峰谷窗口在 `src/web/modelCatalog.ts`，快照 `modelCatalogData.ts` 由 `node scripts/build-model-catalog.cjs` 重新生成（运行时不得读 DSH 目录或联网）；`context.ts` 的 `resolveModelContext` 与 `providers.ts` 的刷新合并（`mergeRefreshedModel` / `withCatalogWindow`）统一走 `resolveModelWindow`（显式覆盖 > 目录 > 启发式）；`usage.ts` 的 `resolveModelPricing` + `computeCost`（cacheRead/cacheWrite）+ `pricingSource`，`costReport.ts` 按来源分组；前端 `web/src/lib/modelCatalog.ts`、`ProviderModal.tsx`、`ModelsPage.tsx`、`UsagePage.tsx`；测试 `model-pricing.test.ts`；说明 `research/model-context-and-pricing-2026-12/README.md` |
| 新增设置项 | 读取 `store.getSetting(key)`；写入在 `app.ts` `PUT /api/settings` 做校验并 `broadcast('settings', key)`（不要直接信任 req.body）。若希望 AI 自我迭代能提案修改，还要加入 `evolution.ts` 的 `SETTING_RULES` 与 `EvolutionSettingKey`（现有白名单仅 `autoCompact`、`memoryAutoExtract`、`plan_approval_default`），并为校验补测试。策略类设置由 `policy.ts` 的 `loadPolicy` / `savePolicy` 管理 |
| 新增 HTTP 路由 | `app.ts` 分节内注册；用 `h()` 包裹异步处理、抛 `BadRequestError` / `NotFoundError`；变更后 `broadcast(scope, id)`；路由必须定义在末尾静态/SPA 回退之前 |
| 只读缓存 / 压缩 / 共享类型 | 只有纯数据库推导的只读视图才能加入 `READ_CACHE_PATHS` / `READ_CACHE_PATTERNS`（依赖文件系统、Git 实时状态或进程内运行态的接口不进）；共享类型单一来源在 `src/shared/apiTypes.ts`，两侧 `types.ts` 只重导出；`src/shared/` 只放编译期类型，不得引入运行时 import |
| 审批 / 授权 | 纯逻辑 `approvalGrants.ts`；表方法在 `store.ts`（`insertApproval` 含可选 `rationale`；`insertApprovalGrant` / `findActiveApprovalGrant` / `listApprovalGrants` / `revokeApprovalGrant` / `pruneApprovalGrants`）；执行说明提取在 `runner.ts` `extractApprovalRationale`（`awaitApproval` 写入）；决定入口 `runner.ts` `decideApproval`；执行前匹配在 `executeOneTool`。新增审批按钮或展示字段要同时覆盖 `InboxPage.tsx` 与 `TaskPage.tsx`，设置页列表在 `SettingsPage.tsx` |
| Hooks | 清单校验/执行/信任在 `hooks.ts`；Runner 接入点：`executeOneTool` 的真实分派前后、`executeRun` 的 `session_start` 与 `finally` 的 `session_end`；前端 `HooksPage.tsx` + `hooks.css` + 路由/侧栏/`electron-smoke.cjs` ROUTES |
| 可观测性 / Trace / 可靠性 | 推导在 `trace.ts`（只读事实层，不在此处写表）；新增事件类型时补 `taskEventToSpan` 的映射与失败分类；路由在 `app.ts` `/api/traces/:taskId`、`/api/reliability/overview`；前端 `ReliabilityPage.tsx` + `reliability.css` + `api.ts` 的 `getReliabilityOverview` / `getTaskTrace`；共享类型见 `apiTypes.ts` |
| OTLP 导出 / Collector 推送 | 映射、配置、推送、错误脱敏在 `otel.ts`；路由 `GET /api/otel/status`、`GET|POST /api/traces/:taskId/otlp` 在 `app.ts` 且必须在 `/api/traces/:taskId` 之前；前端 `ReliabilityPage.tsx` 的 `OtlpToolbar` + `reliability.css` + `api.ts` 的 `getOtelExporterStatus` / `getTaskOtlp` / `pushTaskOtlp`；共享类型见 `apiTypes.ts`；新增属性/事件必须过脱敏白名单测试并同步 README |
| 回归评测 / 升级回归门 | 纯判定内核 `evalCore.ts`；内核 `eval.ts`（`EvalService` / `buildEvalCandidates` / `evaluateEvalGate` / `buildEvalGateBundle`）；可移植门禁 `evalGate.ts`（包 schema、hash、校验、无头执行、JUnit）；CLI 在 `src/cli/starup.ts` 的 `eval` 分支；表与语句缓存方法在 `store.ts`（`eval_cases` / `eval_runs` / `eval_run_items` / `eval_baselines`，item 快照 `timeout_ms`）；路由在 `app.ts` `/api/evals/*`；前端 `EvalsPage.tsx` + `evals.css` + `api.ts` 的 eval 方法 + `router.ts` / `App.tsx` / `AppShell.tsx` + `electron-smoke.cjs` 的 ROUTES / SCREENSHOTS；共享类型见 `apiTypes.ts`。新增判定或事件来源时同步 `eval-gate.test.ts`、`evals.test.ts`、README 与定位提案 §7 |
| 定时回归 / 告警 | 服务 `evalWatch.ts`（`EvalWatchService`、`createSchedule` / `updateSchedule` / `tick` / `runNow` / `finalize` / `listAlerts` / `ackAlert`）；`EvalService.waitForRun` 供收口等待；表与语句缓存在 `store.ts`（`eval_schedules` / `eval_alerts`，删除收口 `deleteEvalScheduleWithAlertCleanup`）；`app.ts` 创建实例、`start(!JEST && STARUP_DISABLE_EVAL_WATCH!=='1')`、关闭时 `stop()`，路由 `/api/eval-schedules*` 与 `/api/eval-alerts*` 在 SPA 回退前；前端 `EvalsPage.tsx` 的 `EvalAlertsPanel` / `EvalSchedulesPanel` / `EvalScheduleFormModal` / `evalWatchShared`、`api.ts` 的 eval watch 方法、`evals.css`；共享类型见 `apiTypes.ts`。改调度或告警语义同步 `eval-watch.test.ts`、README 与定位提案 §7 |
| 联网搜索 / 网页抓取 | 搜索链、安全抓取、配置与密钥在 `webSearch.ts`；工具定义与分派在 `tools.ts`（`web_search` / `web_fetch`，`fetch_url` 为 deprecated 兼容入口、复用受控抓取），策略分类在 `policy.ts`（`network`，动作键 `network:web-search` / `network:web-fetch`），只读委派白名单与 Runner 提示在 `runner.ts`，路由在 `app.ts`（需在 SPA 回退前），设置界面 `web/src/components/settings/WebSearchPanel.tsx` + `settings-websearch.css`，共享类型 `WebSearch*` 在 `src/shared/apiTypes.ts`。改抓取边界或解析必须同步 `src/web/__tests__/web-search.test.ts`、`web-search-integration.test.ts` 与 `research/websearch-2026-12/README.md` |
| 对话思考强度 / 实时用量 / 推理轮次 | 思考强度映射在 `src/core/llm/reasoning.ts` 与 `LLMService.ts`（四协议捕获 `finish_reason`）；会话列 `thinking_effort` 经 `PATCH /api/sessions/:id` 或 `POST /api/sessions/:id/thinking` 保存，`ReadyRun` 在调用前即时读取；用量 SSE 事件 `usage` 与 `usage.run` 在 `runner.ts` / `usage.ts`，前端 `UsageStrip.tsx`、`ContextPanel.tsx`、`ThinkingSwitcher.tsx`、`useChatSession.ts`；单次运行轮数设置键 `max_iterations`（默认 120，范围 8–500），只思考或长度截断自动续写最多 3 次（`MAX_AUTO_CONTINUATIONS`）。改口径同步 `src/web/__tests__/chat-experience.test.ts` |
| 新增前端页面 | `web/src/pages/XxxPage.tsx` + `web/src/router.ts` 与导航入口 + 侧边栏/布局文件；类型同步两处 `types.ts` |
| 新增命令执行 | 一律走 `sandbox.runControlledExec`（工作目录、超时、输出截断、环境清洗、审计）；不要直接 `child_process.spawn`；MCP stdio 子进程用 `sanitizeHostEnv` |
| 新增 Agent / Skill | 长期 Agent：`agents.ts`（仅保留总控内置模板，其余由用户在设置→模型与 Agent→Agent 自建）+ `seed.ts`（`ensureSeeded` 只播种总控并清理旧内置角色）；任务/会话临时专家：`dynamicAgents.ts`（`parseTaskSubagents` / `syncTaskDynamicAgents` / `ensureSessionDynamicAgent`，由主控在计划或 `delegate_task` 里给出提示词，不要在后端写死角色模板）；Skill：`skills.ts` 扫描数据目录 `skills/`，`load_skill` 由模型按需加载 |
| MCP | `mcp.ts` 的 `McpManager`；stdio 默认托管，HTTP/SSE 连接；工具名 `mcp__<服务>__<工具>` |
| 定时 / 夜航 | `scheduler.ts`（5 秒巡检、错过只补一次、连续失败 5 次自动暂停）、`cron.ts`、`nightShift.ts` |
| 交付回执规则 | `receipt.ts`（命令探测、检查执行、哈希、导出）；设置键 `receipt_enabled`、`receipt_commands`、`receipt_timeout_ms`；流程挂点在 `orchestrator.ts` 评审通过后 |
| 计划执行 / 返工 / 并行 / 任务页可视化 | 编排在 `src/web/orchestrator.ts`（`submitPlan` 分工校验、`runOneStep` + `verifyStepCompletion`、`executeSteps`/`prepareParallelWave`/`runParallelWave`、`autoRework`/`degradedGate`）；列在 `task_plans`（`auto_rework_count/feedback/degraded/scheduling_version`）；提示词 `buildPlanPrompt`/`buildStepPrompt`/`buildReviewPrompt`；前端 `web/src/pages/TaskPage.tsx` + `web/src/components/task/`（`PlanFlowGraph.tsx`、`StepDetailDrawer.tsx`、`task-time.ts`）+ `web/src/styles/task-flow.css` / `task-drawer.css`（只依赖既有 `getWorkflow` 与 `getMessages`，步骤抽屉仅在打开/运行时每秒轮询，关闭即停）；改语义同步 `plan-orchestration.test.ts` 与 `research/plan-orchestration-2026-12/README.md` |
| 自我迭代 | `evolution.ts`（纯函数 + store 读写），路由在 `app.ts` `/api/evolution/*`；前端为 `web/src/pages/SelfIterationPage.tsx`（三个标签：我的习惯 / 自动调优 / 源码进化），组件在 `web/src/components/evolution/EvolutionHabits.tsx`、`EvolutionTuning.tsx`、`EvolutionSource.tsx`，请求封装 `web/src/evolutionApi.ts`，样式 `web/src/styles/evolution.css`。事件必须写 `evolution_events`；回归只提示、不自动回滚 |
| 数据库表 / 列 | `store.ts`：新表写 `CREATE TABLE IF NOT EXISTS`；给已有表加列用 `ensureColumn`（`migrate()` 末尾）；读取时对旧数据做兼容默认值 |
| 新增或修改共享 API 类型 | 共享声明先改 `src/shared/apiTypes.ts`；`src/web/types.ts` 与 `web/src/types.ts` 通过 `import type` + `export type` 重导出，导出名与路径保持不变；后端/前端的运行时模块只以 `import type` 引用共享模块。仅一侧使用的类型留在对应文件，同名异形类型不强行合并 |

## 命令与测试

脚本的唯一来源是 `package.json`，常用：

| 目的 | 命令 |
| --- | --- |
| 后端 + 桌面主进程编译 | `npm run build`、`npm run build:desktop` |
| 前端构建 / 开发服务器 | `npm run web:build`、`npm run web:dev` |
| 独立 Web 控制台（构建后启动，`http://127.0.0.1:3200`） | `npm run web`（或已构建后 `npm run web:start`） |
| 桌面端开发启动 / 打包 | `npm run desktop:dev`、`npm run pack`、`npm run dist`、`npm run dist:win`、`npm run dist:mac` |
| 交互式 CLI | `npm run chat` |
| 无头回执复验 | 先 `npm run build`；`npm run verify -- .`、`npm run verify -- --receipt receipt.json [--rerun] [--json] [--junit junit.xml]`；或 `node dist/cli/starup.js verify …` |
| 无头回归门复跑 | 先 `npm run build`；`node dist/cli/starup.js eval --bundle <gate.json> [--out report.json] [--junit junit.xml] [--min-pass-rate 0..1] [--json] [workspaceDir]`；帮助 `node dist/cli/starup.js help eval` |
| 全部测试 / 单文件 | `npm test` / `npm test -- src/web/__tests__/security.test.ts` |
| 真实 Electron 窗口验收（CDP） | `node scripts/electron-smoke.cjs`（默认先构建）、`node scripts/electron-smoke.cjs --skip-build`；说明见 `docs/testing/electron-smoke.md` |
| 只读 API 基准（需先 `npm run build`） | `npm run bench:web -- --data .tmp/bench-data --out .tmp/bench.json --tasks 400 --iterations 9`（脚本 `scripts/bench-web.cjs`：独立数据目录、合成 400 任务、真实 Web 进程、12 个只读端点；数据目录已有 `web.db` 时不再重建） |
| 版本号 | `npm run version:next`、`npm run version:check`、`npm run version:apply` |

**测试约定**：`jest.config.js` 只收 `**/__tests__/**/*.test.ts`（roots：`src`、`desktop`），单测超时 30s。Web 后端测试通过 `createWebApp` / `startWebServer`（临时 `dataDir`）与临时 Git 仓库运行，**不调用真实大模型**；新增测试沿用临时目录（`fs.mkdtemp`），不要读写真实 `.starup` 或用户数据目录。关键套件：

- `src/web/__tests__/security.test.ts`：环境清洗、Docker 参数与失败关闭、`auto` 回退、`SecretBox`、密钥迁移、MCP 环境、安全路由、审批默认值
- `src/web/__tests__/receipt.test.ts`：回执纯函数、真实 git 工作树（clean / dirty / 非 git）、哈希防篡改、HTTP 路由与导出
- `src/web/__tests__/runtime-resilience.test.ts`：LLM 重试/超时/中止/流中断、`runGuard`、`agentDocs`、`promptAssembly`
- `src/web/__tests__/read-cache.test.ts`：只读热路径缓存与写版本失效（`/api/tasks`、`/api/inbox`、`/api/metrics`、`/api/boards`、会话详情与工作流）、非 200 响应不缓存、>32KB 响应按 `Accept-Encoding` 返回 gzip 且内容一致、`gzip;q=0` 回退明文、`WebStore.readThrough` 在同一写版本复用（7 项）
- `src/web/__tests__/hooks.test.ts`：Hooks 清单校验、指纹/信任过期、pre 阻止与 fail-open、post 反馈、session_start/end、审计与 API（29 项）
- `src/web/__tests__/approval-grants.test.ts`：作用域授权纯函数、Store 优先级/撤销/清理、Runner 自动放行+审计+跨重启、HTTP 撤销 API（15 项）
- `src/web/__tests__/verify-cli.test.ts`：`starup verify` fresh / `--receipt` / 篡改检测 / `--rerun` 比对 / 退出码 / JSON 与 JUnit / 子进程与敏感 env 清洗（40 项）
- `src/web/__tests__/code-intelligence.test.ts`：TS 诊断、影响面（文件/符号/深度/测试建议/未注入索引兜底）、持久索引 impact 与工具接线（14 项）
- `src/web/__tests__/rate-limit-resilience.test.ts`：`rateLimitGate` 退避与并发槽、429 端到端等待/恢复/SSE、等待期停机后重启自动续跑、看板任务重启续跑、预算扣除等待、异常 open wait 收口
- `src/web/__tests__/trace.test.ts`：12 类失败文本识别与优先级、Trace span 映射/排序与 400 条截断、失败去重与 50 条上限/500 字符截断、delivered/非失败 paused/失败类 paused/failed 的归因优先级、历史失败与当前根因分离、多任务汇总互斥计数与 `failureBuckets`、limit 钳制、空库、HTTP 路由 404/与纯函数一致（27 项）
- `src/web/__tests__/otel.test.ts`：OTLP 导出（全部离线，本地 mock collector 或注入 fetch）：traceId/spanId 确定性；resource/scope/根 span 字段与纳秒时间戳；run → root → 工具/模型/审批/回执父子树；根属性上限与统计类型；默认脱敏（标题/详情/命令/错误原文/凭据不出现在 JSON 与推送体）；失败事件仅 kind/source/run_id、最多 50、时间钳制；env 解析（traces 优先于 base、无效 URL/userinfo、超时钳制、headers 解析与 32 条上限、状态不泄露）；推送（2xx、空/非 JSON 2xx、partialSuccess 数字/字符串、非 2xx 提取与错误脱敏、网络/超时 502、自定义 header 不能覆盖 JSON、未配置/无效配置 400 不发请求）；HTTP 集成（状态 200/no-store、导出 Content-Disposition/类型/脱敏、POST 推送成功/部分拒绝/错误映射、未知或非任务会话 404、原 Trace 路由无回归）（126 项）
- `src/web/__tests__/evals.test.ts`：常量与纯函数（timeout/runLimit 归一、输出截断、cwd 解析与逃逸拒绝）、Trace 命令候选提取与排序去重、用例 CRUD 校验（空/超长/路径/符号链接/工作区 404/trace 来源）、基线解析与门禁三态（无基线 inconclusive、回退 blocked、零回退 pass）、修复/持平/新增/回退增量与未修复失败不阻断、单条异常/超时/输出截断/审计失败、快照隔离、运行前目录失效不执行、409 并发、真实 `node -e` 受控执行与 HTTP 全链路（33 项）
- `src/web/__tests__/eval-gate.test.ts`：门禁包构建/冻结快照/`payloadHash`、严格 schema 与边界、篡改/格式/版本拒绝、`runEvalGateBundle` 受控执行与 cwd 逃逸保护、冻结基线判定、`minPassRate` 下限（含既有失败不阻断但未达标 blocked、零回退未达标 blocked、恰好达标 pass）、无效根目录 inconclusive、JUnit 渲染与转义、`GET /api/evals/gate-bundle` 全链路（26 项）
- `src/web/__tests__/eval-cli.test.ts`：`starup eval` 参数解析与冲突/重复选项、进程内与真实子进程、退出码 0/1/2/64/70、篡改包 exit 1 且不执行命令不写报告、修订用例/命令被改后的完整性保护、`--min-pass-rate`、越界 cwd 不执行、写失败 70、`--json` 与 `--out` 一致、out/junit 自动建目录（33 项）
- `src/web/__tests__/eval-watch.test.ts`：定时计划校验与默认值、白名单更新与改名传播、tick 到期触发/推进/防重入/同工作区冲突不计数、启动失败计数与第 5 次自动暂停（不产生告警）、Cron 下次时刻与不可再触发时停用、`runNow` 与运行中 409/停用计划保持停用/到期计划推后、finalize 对 pass/blocked/inconclusive/failed/等待异常的告警语义、告警原地更新保留确认态、`listAlerts` 排序/filter/`activeCount`、确认幂等与已恢复 400、删除计划关闭活跃告警保留历史、`recoverInterruptedEvalRuns` 启动恢复、HTTP 全链路与 no-store/广播（33 项）
- `src/web/__tests__/evolution.test.ts`：习惯档案与候选推导、`buildProfilePromptBlock`、提案白名单、版本化应用 / 试用评估 / 回滚、指标快照、`/api/evolution/*`
- `src/web/__tests__/workflow.test.ts`、`collaboration.test.ts`、`delegation.test.ts`、`schedules.test.ts`、`unattended-guard.test.ts`、`web-api.test.ts`、`codegraph.test.ts`、`multimodal.test.ts`、`provider-models.test.ts`、`cost-report.test.ts`、`budget.test.ts`、`checkpoints.test.ts`、`context.test.ts`、`workspace-tools.test.ts`、`browser-evidence*.test.ts`、`desktop-server.test.ts`、`utility.test.ts`
- `src/__tests__/`：`version.test.ts`（版本规则）、`LoopDetector.test.ts`、`AutoDream.test.ts`、`persistence.test.ts`、`edit.test.ts`、`metrics.test.ts`
- `desktop/__tests__/`：更新安装、更新管理与 updater；`update-download.test.ts` 覆盖 Range 分片并行、200 回退单流、清单续传、完整性失败清理与小文件单流

**合并前质量门**：`npm run build`、`npm run build:desktop`、`npm run web:build`、`npm test` 全部通过；提交前 `npm run version:check`。CI（`.github/workflows/ci.yml`）跑同样的版本检查、测试、编译与前端构建。不要为了让测试变绿而跳过失败用例或放宽断言；新增行为至少补一条针对该行为的测试（现有安全/回执/韧性套件就是模板）。桌面端改动还要跑一次 `node scripts/electron-smoke.cjs`（无显示器/CI 环境可按文档说明跳过，但 Windows 开发机必须实际跑真实窗口）。

**数据目录与端口**：独立 Web 默认 `./.starup`（`--data-dir` / `STARUP_DATA_DIR` 可改），桌面端用 `%APPDATA%\StarUp\data` 或 `~/Library/Application Support/StarUp/data`；`web.db` 存业务数据，`chat-attachments/`、`code-index/`、`evidence/`、`skills/`、`starup.db`、`memory/`、`snapshots/` 等同级。测试用临时目录，不碰这些路径。

## 约定与坑

- **Windows 优先**：开发机、CI 与用户以 Windows 为主，同时支持 macOS。`.cmd` / `.bat`（如 `npm.cmd`）交给 `execFile` 会 `EINVAL` 或找不到，命令执行走 `cmd.exe` / `shell: true`，并注意参数数组 vs 字符串的引号规则（Docker 路径用参数数组防注入）。测试里创建符号链接/junction 失败时走平台兼容分支。路径比较注意大小写与分隔符。
- **命令执行边界**：`sandbox.ts` 默认 `local` 后端，它是**受控本地执行**（环境清洗 + 超时 + 进程树清理 + 审计），不是 OS 级沙箱；`docker` 后端显式选择但 Docker 不可用时**失败关闭**（不静默降级）；`auto` 探测后回退 `local` 并把实际后端写入结果 metadata 与审计。宿主环境变量默认只保留运行必需项，`exec_env_passthrough` 可加非敏感变量，敏感变量（`*KEY*`、`*TOKEN*`、`*SECRET*`、`*PASSWORD*`、连接串等）永不透传。调整时保持 `security.test.ts` 通过并补用例。
- **密钥**：Provider API Key 落盘前加密（`secrets.ts`，`enc:v1:` 前缀，AES-256-GCM）；主密钥优先 Electron `safeStorage`（Windows DPAPI / macOS Keychain），否则数据目录 `.secret.key`（0600 尽力）。解密失败返回空串并告警、密文原样保留，不崩服务。API 视图只返回掩码；日志、事件、错误信息里不要出现明文 Key。历史明文在启动时 `migrateProviderSecrets()` 幂等迁移。`.env` 不参与业务配置，StarUp 也不会自动加载 `.env`。
- **提示词缓存友好**：`composeSystemPrompt` 保证静态提示显著在前、动态块（AGENTS.md、个人习惯、记忆）在后；不要在静态提示里拼当前时间、随机数或用户消息，否则破坏前缀缓存。`AGENTS.md` 根文档进动态块，嵌套文档只在访问对应目录时追加到工具结果，不每轮重发。
- **审批授权边界**：一条授权只匹配 `actionKey + 作用域`（如 `write:write`、`write:edit`、`publish:git-push` 各自独立），会话授权绑定审批单当时的 `sessionId`；任务/工作区授权跨会话生效但绝不跨工作区。决定只接受 `approve_once / approve_session / approve_task / approve_workspace / deny`；`approve_task` 必须带任务 ID，`approve_workspace` 必须能解析工作区 ID，否则抛 `BadRequestError` 且不修改审批单。`hardDeny`、`effect='deny'` 与只读委派拒绝在授权判断之后仍然生效；新增策略类别时不要绕过这些闸门。
- **Hooks 信任与安全**：仓库里的 hooks.json 不是可信来源；只有 `hook_trust.enabled && manifest_hash === sha256(原始字节)` 才执行，禁止用仓库内字段声明信任。启用时 UI 必须展示命令并二次确认；`expectedHash` 不匹配返回 409。hook 输出会作为 `additionalContext` 进入模型上下文（pre/post/session_start）或工具结果，必须做长度限制与截断；pre 的 `block` 语义只在 exit 2 或显式 JSON block 时生效，其他失败 fail-open 并审计。hook 不经过工具审批（显式信任即授权），文档与 UI 必须明确这一点。
- **`starup verify` 语义**：退出码常量在 `verify.ts`（0 通过 / 1 失败或完整性错误 / 2 inconclusive / 64 用法错 / 70 内部错）；`--rerun` 先校验回执完整性，校验失败不得执行任何命令；fresh 不落库、不调用模型；CLI 只复用 `receipt.ts`/`verify.ts` 纯函数与沙箱受控执行，旁路启动服务或写用户数据目录都算 bug。
- **`starup eval` 与门禁包安全**：退出码在 `evalGate.ts` 的 `EVAL_GATE_EXIT_CODES`（0 通过 / 1 回退、未达下限或完整性失败 / 2 无法判定 / 64 用法或格式错 / 70 内部错）。顺序不可调换：**先严格 parse、再校验 `payloadHash`、全部通过才允许调用 `runEvalGateBundle` 与写 out/junit**；被篡改或损坏的包不得执行任何命令、不得写出报告（必补 `eval-cli.test.ts` 的篡改用例）。`evalGate.ts` / CLI 不得启动 Web 服务、读写用户数据目录或调用模型；命令执行必须走 `sandbox.runControlledExec`（`local` 受控执行不是 OS 沙箱，门禁包内命令视为不可信代码）。判定必须基于包内冻结的 `baselineStatus` 与 `policy.minPassRate`，不得偷看本地 `eval_baselines`；`inconclusive`、`blocked`、`pass` 不得互相冒充；新增 bundle/report 字段必须同步 `computeEvalGateBundleHash` / `parseEvalGateBundle` 与防篡改测试，并在 README 注明包不冻结依赖与运行环境、不含密钥。CLI 帮助与 README/AGENTS 同步维护。
- **LLM 重试语义**：`LLMService` 的 `runWithRateLimit` 循环自己实现重试（`requestPolicy.ts` 提供策略、错误分类、`retryDelayMs`、`parseRetryAfter`、`sleepAbortable`）：常规可重试错误（网络错误、5xx、超时）最多 3 次指数退避，其他 4xx、协议/格式错误不重试；调用方 `AbortSignal` 中止立即停止；**流已输出任何内容后不重试、不重放**。429 不占常规重试：未输出内容时调用 `noteRateLimit` 后 `continue`，下一轮在 `acquireRateLimitSlot` 里等冷却；**等待期间 run 仍是 running，不标 failed、不消耗常规重试、不新增步骤**；`acquireRateLimitSlot` 仅响应调用方 signal（停止运行/新消息/关停）。`rateLimitMaxWaitMs` 是可选的累计等待上限，只给后台辅助调用（自动压缩 60s），达到上限抛 `LLMRequestError`（标记为不自动重试），不回退到界面；主对话与主任务调用不传该上限。
- **Electron 真实窗口验收**：`scripts/electron-smoke.cjs` 零第三方依赖（内置 `WebSocket` 走 CDP），启动 `electron .` 时通过 `desktop/main.ts` 的 `STARUP_DESKTOP_E2E=1` / `STARUP_DESKTOP_DEBUG_PORT` / 独立 `STARUP_DESKTOP_USER_DATA` 与 `STARUP_DESKTOP_DATA_DIR` 钩子，不触碰真实用户数据；逐路由截图、切换明暗主题、收集 console/网络错误，报告在 `docs/testing/electron-smoke.md`。新增页面或全局样式改动后应把该页加入 smoke 路由清单并重跑；看不到窗口不算通过（必须验证窗口可见、页面 ready 且非空白、console error 为 0）。
- **可观测性口径**：Trace 只从既有持久事实推导，不新增埋点表、不在 `trace.ts` 写库；`failureKind` 是「当前未解决根因」、`failures[]` 是「发生过的失败信号」，已交付任务不得因历史失败被重新标失败；`failureBuckets` 每任务只归一个根因。`spans` 超 400、`failures` 超 50 必须显式截断标记，不得静默丢数据。新增事件或错误文案后，核对 `taskEventToSpan`、`classifyFailureText` 与优先级测试；前端可靠性页遵守 Alma 视觉（无紫渐变，使用语义令牌），并保留空态、错误态、加载旧数据防闪烁与请求序号防竞态。
- **OTLP 导出安全边界**：导出与推送**默认脱敏**，只允许标识、类型、时间、状态、计数与失败枚举；任务标题/描述、span 标题与详情、计划 summary、工具参数/命令、模型输出、原始错误文本绝不进入 OTLP JSON；失败事件只带 `kind/source/run_id`。新增导出属性或事件字段前先补「敏感原文不出现」的测试；`buildOtlpTrace` 不写库、不调用模型、不读用户数据目录之外的文件。`GET /api/otel/status` 与 400/502 错误不得回显完整 URL、query、header 值；Collector 响应回显的端点/路径/header 必须先经 `redactCollectorDetail` 替换再进入错误信息。`OTEL_EXPORTER_OTLP_HEADERS` 中可含凭据，只留给 `pushOtlpTrace` 发请求，不写日志、不进状态、不进测试或文档示例。推送为单次同步 POST、不自动重试；`partialSuccess.rejectedSpans > 0` 必须如实呈现为部分拒绝（`ok=false, partial=true`），不得显示「全部成功」。`Content-Type/Accept: application/json` 必须由代码强制写入，环境 headers 不能覆盖；超时用 `AbortSignal.timeout` 并钳制 1–30s。OTLP 是 OTLP/HTTP JSON 导出，不是独立 span 存储引擎，也不支持 gRPC/protobuf。
- **回归评测口径**：评测只读写自己的 4 张表与 `exec_audit`，不修改任务事实；命令必须经 `sandbox.runControlledExec`，测试注入桩只用于替换执行器。不要用绝对全绿代替回归门：只有「基线 passed → 本次非 passed」才是 regression，既有失败不阻断但必须计入 passRate；没有基线时结论必须是 inconclusive，不能因为零回退就 pass。纯判定（`resolveEvalCwd` / `interpretEvalExecResult` / `computeEvalDelta` / `tallyEvalItems` / `evaluateEvalGate`）统一在 `evalCore.ts`，`eval.ts` 从它导入并 re-export，Web 与无头门禁不得各写一套。改基线解析或 delta 规则要同步 `evalCore.ts`、`evals.test.ts`、`eval-gate.test.ts`、README/AGENTS/定位提案 §7。前端不得把 `effectiveBaselineRunId`（下一次基线）当成某次运行实际对比的基线；运行中抽屉展示进行中的 item 结果与「等待中」占位。
- **持续回归口径**：定时计划只调用 `EvalService.startRun({trigger:'gate'})` 并等待既有运行，不另写执行/判定；基线解析、快照与 delta 仍归 `eval.ts`。只有 `blocked` 建 regression，只有已启动运行的失败/等待异常建 run_failed；`inconclusive` 只恢复 run_failed，不能关闭既有 regression；启动失败（无 runId）不建告警但计数，第 5 次或 Cron 无未来触发时停用；同工作区并发冲突不计数。同一计划同一类型同时只有一条活跃告警，复现时原地更新并保留确认状态；确认不等于恢复，只有后续运行或删除计划能收口。`STARUP_DISABLE_EVAL_WATCH=1` 与 Jest 环境下不启用后台轮询；测试用注入时钟与 `tick(now)`，不依赖真实等待。新增告警字段或状态时同步 `eval-watch.test.ts`、README、定位提案 §7 与前端面板。
- **重复调用守卫**：指纹 = 工具名 + 规范化参数 JSON（对象键序无关，数组顺序有关）；单次 run 内累计，不受中间其他调用影响；默认第 3 次拦截、第 5 次熔断本轮。阈值来自设置 `loop_guard`，硬限制 `warnAt>=1`、`terminateAt` 2..50。改动 `runGuard.ts` 时保持快照/恢复语义与 `runtime-resilience.test.ts` 一致。
- **交付回执只认真实结果**：dirty 工作树不得用 HEAD 干净树冒充；没跑任何检查（`commands: []` 或 dirty + `clean=true`）应为 `inconclusive` 而非 `verified`；`payload_hash` 覆盖所有影响结论的字段，新增字段要参与规范化并补篡改测试。回执生成异常只告警返回 `null`，不能拖垮验收流程。
- **SQLite**：`node:sqlite` 是同步 API，所有方法同步；高频读路径有预编译语句缓存、请求内批量上下文和索引（见 `store.ts`），新增列表接口不要在循环里逐条查库或重复解析 JSON。`Database` 的 `version` 在每次 `stmt.run` 成功或 `exec` 后递增，`WebStore.readVersion` / `readThrough` 据此整体失效；新增写路径必须经 `stmt().run` / `exec` 才会让缓存立即失效，绕过封装的 raw 写只能等 TTL。`WebStore` 在构造时 `migrate()`，表结构变化要兼容已有 `web.db`（`CREATE TABLE IF NOT EXISTS` + `ensureColumn`），不要写一次性破坏性迁移。
- **只读热路径缓存与 gzip**：`app.ts` 对白名单 GET 接口按「`store.readVersion` + `readCacheEpoch`（每次 `broadcast()` 自增）+ 5000ms TTL」缓存 200 JSON 响应体与预压缩 gzip（容量 48，命中会移到队尾）；非 200、SSE、文件/进程诊断、技能目录等外部扫描不进缓存。命中响应带 `X-StarUp-Cache: hit`；`/api/tasks`、会话详情、任务工作流等由 `store.readThrough` 叠加派生模型缓存。新增写库或 `broadcast` 后必须立即看到新数据是回归测试的不变量（`read-cache.test.ts`）；依赖外部状态的数据源不得加入缓存，或必须接受 TTL 级滞后。gzip 阈值 32KB，带 `Vary: Accept-Encoding`，`gzip;q=0` 回退明文；缓存中间件不保存自定义响应头，若某缓存路由需要 `Cache-Control` 等头，应改由中间件统一处理或不要把该路由加入白名单。`src/web/__tests__/read-cache.test.ts` 覆盖失效与压缩。
- **类型单一来源**：共享 API 类型在 `src/shared/apiTypes.ts`（只有类型声明，不 import 运行时模块）；`src/web/types.ts` 与 `web/src/types.ts` 只做 `import type` + `export type` 重导出，导出名与路径不变。新增/修改前后端共用类型时改共享文件，别只改一侧；运行时代码用 `import type`，否则会被编译成对空模块的 `require`。仅内部使用的类型（如 store 行类型、依赖 Node 的类型）留在各自文件。
- **路由与广播**：`app.ts` 的 `/api/*` 必须在静态/SPA 回退之前；带鉴权的桌面模式由 `server.ts` 传 `authToken` 给 `createWebApp`。新增变更型接口要 `broadcast`，否则前端不会刷新。
- **前端构建产物**：`web/dist/`、`dist/` 不入库；改完前端必须 `npm run web:build`，改完后端必须 `npm run build`，再验证页面/接口。Vite dev 模式只代理 `/api` 到 3200，SSE 也在 `/api` 下。
- **默认值与安全姿态**：交互式新任务默认自动批准计划（`plan_approval_default=auto`），高风险动作（推送、发布、删除、访问密钥等）仍走审批；无人值守计划默认不自动批准（`autoApprovePlan` 默认 false）；夜航守卫 `onAsk` 默认 `deny`。改默认值属于产品决策，要同步测试与 README。
- **自我迭代的边界**：`evolution.ts` 只能提案并应用**白名单**内的设置变更、提示词补充与偏好激活；版本快照可回滚；试用对比只给建议，回归不自动回滚；每次学习/应用/回滚/试用评估都写 `evolution_events`。不要绕过白名单直接写任意 setting。`evolution.ts` 与旧的 `selfIteration.ts`（源码绑定/就绪检查/建议转任务）是并存的两套能力，别混用命名。
- **不做表面功夫**：README 只描述已接线并有测试/代码证据的能力；不要把提案里的路线图写成现状。新增「让模型更强后就没用」的功能前先对照定位原则。

## 延伸阅读

- 定位与取舍：[`research/positioning-2026-12/README.md`](research/positioning-2026-12/README.md)；现状审计 `01-current-system-audit.md`、市场调研 `02-market-harness-agents.md`、早期研究摘要 `03-prior-research-digest.md`。
- 用户向文档：[`README.md`](README.md)（中文，主文件）与 [`README.en.md`](README.en.md)。
- 历史 PRD 与 Skills 指南在 `docs/prd/`、`docs/skills/`、`docs/tips/`，仅供追溯，可能已与代码不一致——以代码与测试为准。
