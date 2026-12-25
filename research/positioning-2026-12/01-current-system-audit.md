# StarUp 现状审计（只读）

> 范围：`README.md`、`src/web` 42 个非测试 .ts（约 2.92 万行）、`src/core`、`web/src` 页面/组件、`desktop/`、`tests/`。全仓 `src` 非测试 TS/TSX 约 4.26 万行。日期 2026-12-26。方法：读代码，未运行模型/测试，未改源码。

## 1. 能力盘点

### 1.1 执行循环（src/web/runner.ts）
- 每个 run 新建 LLM 调用链；`for iteration=1..24`（`MAX_ITERATIONS=24` L249，循环 L2862）；工具调用**串行**逐个 `await`；有 `tool_calls` 则结果写回再进下一轮，否则收尾。
- 每轮 `rebuildMessages()` 从 DB 全量重建（L2849-2854）；system prompt = 基础提示 + 仓库地图 + 记忆（L2827-2847）。
- 取消靠 `stopRequested/AbortSignal`；无重试/退避/内置超时（LLMService 全文无 retry）；Web 循环无循环检测（`LoopDetector` 仅存在于未被 Web 引用的 core 栈）。
- 并发：`sendMessage` 在 run 进行时返回 409（L1959）；无队列、无全局并发上限。

### 1.2 工具与权限
- 唯一工具名 19 个（16 内置 + `submit_plan/report_review/save_artifact`，`tools.ts:597/924`），另按需挂 MCP 工具 `mcp__slug__tool`。
- `exec_command` 用 `spawn shell:true` 直接在本机 Shell 执行（`tools.ts:297`），仅超时 120s + 输出截断；文件类工具仅做 cwd 越界检查（`:92`）。
- 权限是应用层策略：`classifyCommand` 正则识别 `git push`/`gh pr`/`npm publish`/`docker push` 等（`policy.ts:168`）→ `assessToolCall`（`:297`）→ `ask` 时挂起待审批，或夜间 `onAsk:'deny'`（`:68`）。无 OS 级沙箱（无 seccomp/AppContainer/sandbox-exec）。
- 只读子代理 `delegate_task`（`runner.ts:1718`）：仅 step/review 会话可调，隐藏子会话 + 只读白名单；**同步阻塞父会话**，120s 超时、10 轮、输出 8000 字截断，结果标注「仅供参考」。

### 1.3 上下文 / 记忆 / 索引 / 技能
- 压缩：token 估算（CJK 1.05、其他 ÷4，`context.ts:51`），阈值 `max(50%窗口, 窗口-输出-buffer)`（`:92`）；超阈值由「辅助模型」把较早消息压成 ≤1200 字中文滚动摘要，保留尾部（≤24k、至少 2 条），压后不降则回滚（`:329`）。无 micro-compact、无工具结果裁剪、无向量检索。
- 记忆：`memory.ts` 按 scope/category 过滤 + 子串/二元组打分取 top（≤6 条/3200 字，`memory.ts:90-96/209/226`）注入系统提示；每轮后 auxLlm（temp 0.1、500 tokens）提炼 ≤3 条事实（`:292`）。无向量、无冲突消解/遗忘。
- 代码图谱：worker_threads + SQLite 增量索引（`codeIndex.ts:432/873`），上限 20k 文件/512KB/96MB（`:42-53`），正则/词元级；`repoMapForPrompt` 注入仓库地图。
- Skills：扫描 `dataDir/skills/<id>/SKILL.md`（`skills.ts:98`），启停 + 创建（`:257`）；仅 `load_skill` 显式加载；无版本/评测/市场。

### 1.4 多 Agent / 任务流
- 看板 stages + `WorkflowOrchestrator`（`orchestrator.ts`，2429 行）：内存 `busy/runtimes` + DB 驱动 plan→执行步骤→review→下一阶段（`drive` L1128、`moveStage` L2080）。含计划审批/编辑/重生成、每步一轮 LLM 的模板提示（`orchestrator.ts:2363`）、评审 Agent 出 `report_review`（L1838，passed 才流转）、人工验收/返工、检查点/回滚、指令补充、接受。
- 自动流转即自动批准（L1077）；`autoAdvance:false` 的阶段需人工确认。预算三项（费用/token/墙钟，`budget.ts`），`budgetGate` 在驱动循环与模型调用前检查（`orchestrator.ts:2161`、`runner.ts:2867`），`maxRuns` 耗尽暂停。
- 可观测：`model_usage` 逐调用记账（含 utility），成本报表（`costReport.ts`）、`task_events` 事件流、验收报告可分享 HTML（`acceptanceReport.ts`）；`browserEvidence.ts:455` 经本机 CDP 抓截图/网络。
- 自主任务：schedules（5s 巡检 `scheduler.ts:136`；`autoApprovePlan` 默认 true `:288`；连续失败 5 次自动暂停）与夜航（`nightShift.ts:80/349`）。自我迭代 `selfIteration.ts` 只读诊断 + 8 项路线图 + 建议转任务（`:81/:480`），不改源码。
- StarUp 自身无 Agent Teams 运行时：仅 `boards.ts:91 recommendedTeamIds` 推荐角色组合；角色为内置模板（`roles.ts:7`），Agent = 模型 + 系统提示 + skills/mcp 授权。

### 1.5 扩展 / 模型 / 客户端
- 4 协议：OpenAI 兼容、Anthropic、Gemini、Ollama（`providerCatalog`）。`LLMService` 请求体仅 model/messages/temperature/max_tokens/tools（`LLMService.ts:332`），**无 prompt cache 标记、无重试**。
- MCP：三传输 + opencode 配置导入，启动 20s / 调用 60s 超时（`mcp.ts:157/350`）；无用户 hooks/插件 API。
- 桌面：Electron 单实例、contextIsolation+sandbox、更新下载/应用、目录选择（`desktop/main.ts:165/677/692/694/478`）；无托盘/通知/全局快捷键。Web 端 15 页（TaskPage 2943 行、SchedulesPage 1969 行）。

## 2. 按新原则的三类标注

判定：**A**=能力变强后需求仍在（人类授权、成本、事实核验、环境、记忆、并行），只是要求更高；**B**=替弱模型做本可由模型自行完成的决策/代偿，模型变强即弱化；**C**=已落地但表层/脆弱/半成品。

### A 类（不会消失、值得加深）
1. **执行环境 + 权限/审批/沙箱**（`policy.ts`、`tools.ts:297`）：授权与安全不来自模型智能；现状只到正则策略，需 OS 级隔离。
2. **成本与用量护栏**（`budget.ts`、`usage.ts`）：经济性与审计常在；应细到调用前硬停、按 Agent/任务的速率与配额。
3. **验收证据与可复现产物**（`acceptanceReport`、`browserEvidence`、`checkpoints`）：外部事实核验不因模型变强而免去；应从「评审结论」升级为独立执行、带 diff/命令输出的证据链。
4. **持久化任务状态、检查点、回滚、worktree 隔离**（`store.ts`、`checkpoints.ts`、`workspaces.ts:413`）：版本与恢复刚性需求。
5. **长期记忆与技能**（`memory.ts`、`skills.ts`）：跨会话/跨团队的偏好、知识、程序性经验。
6. **代码索引/图谱**（`codeIndex.ts`）：大仓库理解的基础设施，模型越强越放大检索价值。
7. **MCP 与多协议模型接入**：外部工具与模型生态地基。
8. **人机协作界面**：收件箱、结构化提问、Diff 批注、计划/权限审批、桌面封装（分发与本地执行）。
9. **定时/夜间自主批处理**：无人值守长周期调度的需求。
10. **用量账本/事件流**：已有，但缺 trace、回放、评测（见缺口）。

### B 类（会随模型变强被弱化，不宜再加深）
1. **角色预设模板**（`roles.ts:7`）：产品/架构/前端等角色话术；A 内核仅是每 Agent 的权限/模型/工具边界。
2. **步骤/计划/评审提示词模板**（`orchestrator.ts:2340/2363/2397`）：手把手规定流程与输出结构；强模型自带 plan→act→verify 闭环。保留工具与状态，不保留话术。
3. **强制分阶段、每步一轮的手动工作流**（`orchestrator.ts` drive/moveStage）：把「下一步做什么」交给编排器；A 残余是持久状态机 + 高风险节点人类闸门。
4. **只读 `delegate_task`**（`runner.ts:1718`）：替主模型补读上下文；A 内核是**并行隔离执行 + 可核验汇总**，而非只读代读。
5. **辅助模型代劳记忆提炼/摘要/自迭代**（`memory.ts:292`、core AutoDream）：模型可自行写记忆、管上下文；应改为模型主动调 `memory_save` 等工具，而非后台固定温度提炼。
6. **滚动摘要式自动压缩**（`context.ts:329`）：固定阈值+保留尾部是窗口受限时代的启发式；应转向模型/系统可调的上下文策展（工具结果剪枝、按需检索、prompt cache）。
7. **关键词/正则路由**：`isTestCommand`（`taskEvents.ts:57`）、`classifyCommand`（`policy.ts:168`）、按模型名推断窗口（`context.ts:76`）——随模型/工具演进易失效。
8. **「≤1200 字中文摘要」「输出 JSON」类要求**（`context.ts:203`）：应由结构化输出/工具 schema 承担。

### C 类（已实现，但表层/脆弱/半成品）
- **权限护栏脆弱**：正则可被参数、子 shell、脚本绕过；`exec_command` 跑在宿主 Shell；只读是工具白名单而非系统权限。
- **验收是单点结论**：`reviewFlow` 只看评审 Agent 是否返回 passed，不强制独立跑测试/构建、不比对 diff；评审与执行同模型栈。
- **自动批准风险**：定时任务 `autoApprovePlan` 默认 true（`scheduler.ts:288`），绕过计划确认；夜航仅靠 onAsk=deny 兜底。
- **Worktree 隔离不完整**：只 `git worktree add`（`workspaces.ts:413`），无端口/环境变量分配；非 Git 工作区直接报错。
- **并发与恢复**：`runs/busy` 全在内存；崩溃后 `recoverInterrupted`（`orchestrator.ts:2282`）粗恢复；无任务队列、无全局并发限制。
- **记忆浅**：子串打分、2000 上限、每轮 ≤3 条；core 的 MemoryManager/AutoDream/ConversationObserver 未接入 Web；无 embedding、无冲突消解/遗忘。
- **上下文工程缺件**：无 prompt cache（Anthropic cache_control 等）、无 micro-compact、无工具结果清理；每轮重建是长会话 O(n) 热点。
- **代码索引粗**：正则/词元级、20k 文件硬上限、无 LSP/语义。
- **LLM 传输层**：无重试/退避/超时；流式仅 onChunk/onReasoning/onUsage；无并行工具调用。
- **技能扩展浅**：无版本、无自动触发（只能 `load_skill`）、无评测/权限升级。
- **自我迭代半成品**：8 项 loop 中两项 `ready:false`（会话式安全调参路由、发布重启恢复），本质是路线图看板。
- **多 Agent 名不副实**：无写类子代理、无并行子代理、无子代理间通信。

## 3. 架构瓶颈
- **单进程、内存态编排**：Express + 同步 SQLite（node:sqlite，WAL）同进程；`busy/runtimes/runs` 在内存；无作业队列、无横向扩展；同步 DB 写在请求/循环线程上，大查询阻塞事件循环。
- **两套栈并存**：`src/core` 的 agentic/PromptAssembler/MemoryManager/AutoDream/LoopDetector/SelfHealing/Kairos 仅 CLI 使用，Web/桌面重造了 context/memory/orchestrator；核心能力（循环检测、AutoDream、记忆管理）在 Web 主产品缺失，逻辑漂移。
- **巨石文件**：`runner.ts` 3487、`store.ts` 3207、`orchestrator.ts` 2429、`app.ts` 2154、`codeIndex.ts` 2055、`tools.ts` 1066 行；`TaskPage.tsx` 2943、`SchedulesPage.tsx` 1969——单文件职责过多。
- **安全边界弱**：API Key 随 provider 记录直接落库（`providers.ts:247/303`），未见加密；exec 在宿主；Web 监听 127.0.0.1 + 桌面 Token（`app.ts:227-250`）。
- **性能**：每次模型调用前查 DB 重建消息 + token 估算；无 prompt cache；usage 同步写；长会话/大仓库热点。
- **可测试性**：24 个测试文件约 217 个 `it/test`，均为单测/mock（README 明确不调真实模型）；无 E2E、真实模型回归、评测集与回放。
- **桌面端边界**：更新、目录选择、外链已做；无托盘/通知/快捷键；Web 与桌面宿主能力未抽象统一。

## 4. 明显缺失（对照优秀 developer harness）
1. OS 级沙箱与文件/网络/命令策略（seccomp/AppContainer/sandbox-exec/目录白名单）——仅应用层正则。
2. 并行子代理 / Agent Teams：可写子代理、每子代理 worktree、消息通信、结果汇总与冲突合并。
3. 评测/回放：golden 任务集、模型/提示词 A/B、回归分数、轨迹回放——完全缺失，`selfIteration` 不能替代。
4. 项目约定文件：Web runner 不读 AGENTS.md/CLAUDE.md/rules（仅 CLI 栈 `PromptAssembler.ts:140` 读）。
5. 上下文工程深度：provider prompt cache、工具结果剪枝/替换、micro-compact、按需检索记忆。
6. 调用韧性：重试/退避/超时/限流、失败分类、循环检测（未接入 Web）、流式工具调用。
7. 密钥安全：safeStorage/系统钥匙串加密。
8. 扩展 hooks：用户级 pre/post hook、自定义工具/插件、MCP 健康检查与重连。
9. 结构化输出/严格工具 schema 与自动纠错。
10. 可观测性：OpenTelemetry trace、按步骤 token/延迟、失败归因。
11. 浏览器验收自动化：现仅 CDP 抓证，缺独立可重复的驱动与断言。
12. 代码理解升级：LSP/语义检索/调用图；20k 文件硬上限。
13. 通知与长任务托管：系统通知、托盘、断点续跑、后台服务化。
14. 多用户/远程协作：现为单用户本地，分享仅静态报告。
