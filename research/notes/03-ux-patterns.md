# StarUp 调研笔记 03：让人一眼看懂 AI 在做什么、做到哪、要不要介入

> 调研日期：2026-12-21。只记实际查证的官方文档/仓库；未直接核实的点标注「未查证」。每条按「模式 → 解决什么 → 怎么做 → 来源」整理，末尾是 StarUp 设计清单。

## 0. 结论

非编排专家只问三件事：**现在做什么？做到哪？要不要我、点哪里？** 成熟产品不让人读完整依赖图，而是分三层：**活动层**用一句人话说明当前动作，背后挂可展开的工具与日志；**进度层**用有名字的阶段、步骤或完成条件表示位置，不用虚假百分比；**介入层**把「需要你」抬到最前，审批卡给足上下文和选项，其余过程默认折叠。StarUp 当前把流程状态、计划步骤、Agent 手臂、运行记录、产出物同时摊在抽屉里，缺的是主次与「此刻与我何干」的收束。

## 1. 活动与进度呈现

### 1.1 Job 图：只表达依赖与卡点

- **解决**：长流程里哪些在跑、哪些通过、哪些被前置阻塞。
- **做法**：GitHub Actions 每次 run 生成实时图，job 为节点、状态看图标、连线表依赖，点节点看日志。GitLab pipeline 按 stage 或 `needs` 分列，悬停 job 高亮全部前置；手动 job 节点上直接给 Run，失败 job 可 Retry。部署审批时等待的 job 留在运行中，审批人点 **Review deployments**、选环境、可填评论，再选 **Approve and deploy** 或 **Reject**（拒绝令 workflow 失败）。
- **启发**：图只做「查看依赖」的第二视图；默认应是阶段条/步骤列表。来源：[GitHub Actions 图](https://docs.github.com/en/actions/how-tos/monitor-workflows/use-the-visualization-graph)、[GitLab Pipelines](https://docs.gitlab.com/ci/pipelines/)、[GitHub 审查部署](https://docs.github.com/en/actions/how-tos/deploy/configure-and-manage-deployments/review-deployments)。

### 1.2 计划与待办：先让 Agent 说清打算

- **解决**：用户怕的不是慢，而是不知它准备改什么、做到哪、会不会跑偏。
- **做法**：**Claude Code** Plan 模式先研究再给计划，用户可批准或退回修改；批准后可选自动进入自动模式、逐项手动批准编辑，或留在 Plan 模式；`Ctrl+G` 在文本编辑器打开计划，改完继续，计划本身存为文件。任务工具把事项走 `pending → in_progress → completed`，进行中用 `activeForm`（「正在做…」）显示；应用可从流式消息按 task id 实时渲染「已完成/总数」。官方提示不是所有模型/会话都默认写 todo，复杂多步或多项清单更适用。**Cursor Plan Mode** 用 `Shift+Tab` 切模式，先澄清、研究，再给计划；可在对话或 Markdown 文件里直接改，满意点 **Build**；计划默认存 home，可 **Save to workspace** 供共享留档。**Jules** 按「自然语言说明 + 逐步拆解 + 假设/环境步骤」给计划，步骤可点开逐条读，意见直接写进下方 chat（改第几步、漏了什么），满意点 **Approve plan** 才开始写代码；官方说明离开一段时间后计时器会**自动批准**。
- **启发**：计划要能逐条读、逐条改、逐条评论，并写清批准后的权限效果；自动批准必须显式可见。来源：[Claude Code 权限模式](https://code.claude.com/docs/en/permission-modes)、[todo tracking](https://code.claude.com/docs/en/agent-sdk/todo-tracking)、[Cursor Plan Mode](https://cursor.com/docs/agent/plan-mode)、[Jules 计划审阅](https://jules.google/docs/review-plan.md)。

### 1.3 会话轨迹与过程台账

- **解决**：平时扫一眼有无异常，出事能复盘。
- **做法**：**GitHub Copilot coding agent** 会话面板可常驻任意页、跨仓库列会话；点开同时见 session log 与概览，可看进度、token 用量、时长；session logs 含内部推理与工具。云 Agent 提交的 commit 带 session logs 链接，从代码可回溯过程。**Devin** 点会话任意步骤或 **Progress** 标签，把 Shell 命令、代码编辑、浏览器操作收进一个整合视图；命令历史列出全部命令和输出预览，点击可直接跳到会话中对应时间点。**OpenHands** 把 conversation（messages、events、agent state、usage metrics）与 sandbox（执行环境）分开；社区 PR 显示 Web 曾提供 feature flag 下的 trajectory replay，默认 UI 未完全核实。**OpenAI Codex Cloud** 每个任务在独立隔离工作区、从已发布环境开始；用户先看「变更和测试结果」再采用，要继续就在同一任务追问；桌面、Web、移动端可续接同一任务（帮助页未拆固定标签页，细节未查证）。
- **启发**：默认只给结论化执行摘要 + 当前动作；原始日志、推理、完整命令放可展开的过程层。来源：[GitHub Copilot 会话管理](https://docs.github.com/en/copilot/how-tos/copilot-on-github/use-copilot-agents/manage-and-track-agents)、[Devin Session Tools](https://docs.devin.ai/work-with-devin/devin-session-tools)、[OpenHands 会话与沙箱](https://docs.openhands.dev/enterprise/conversations-and-sandboxes)、[PR #6348](https://github.com/OpenHands/OpenHands/pull/6348)、[Codex Cloud](https://help.openai.com/en/articles/20001545-using-codex-cloud)。

### 1.4 Checkpoint：时间点锚定「能不能回去」

- **做法**：Cursor 在重大修改前自动生 checkpoint，快照所有被改文件；点聊天气泡时间线中的 checkpoint 可预览当时文件，点 **Restore Checkpoint** 恢复全部文件。官方明确：恢复只还原文件，不删对话消息；checkpoint 本地保存、独立于 Git，只用于撤销 Agent 修改。来源：[Cursor Agent 概览](https://cursor.com/docs/agent/overview)（经官方搜索索引摘要核实，未直接抓取正文）。
- **启发**：恢复、重试、回滚要分清作用对象——**文件、对话、任务状态**，按钮旁写清影响范围。

### 1.5 运行树、轨迹与瀑布：把执行过程变成结构化数据

- **做法**：**LangSmith** 每次模型/工具/检索调用记为一个 run；一组 run 是 trace；跨轮次用 `thread_id` 串成 thread（保留嵌套与耗时）；trajectory 则把 thread 去重扁平成按首次出现排列的消息。官方选型：查一次操作为何失败/慢看 trace 树；看跨轮次与嵌套耗时用 thread；只读交流用 trajectory。**OpenAI Agents SDK** 的 Trace 含 `workflow_name`、`trace_id`、`group_id`、`metadata` 与起止时间；Span 含 `trace_id`、`parent_id`、`span_data`。默认层级：Runner→task_span→turn_span→agent_span/generation_span/function_span/guardrail_span/handoff_span；task/turn 可关闭以紧凑展示，输入输出采集也可关闭。**Langfuse** 的统一 Trace/Session 抽屉提供 Messages、树、时间线、图，并可在二者间切换。**AgentOps** 用会话列表 + Drawer；**Session Waterfall** 左侧时间可视化 LLM 调用、Action、Tool call、Error，右侧显示选中事件的完整详情。**OpenTelemetry GenAI** 语义约定已迁移，属性注册表可见 `gen_ai.*` 字段；完整 agent span 定义本次未逐字段核实。
- **来源**：[LangSmith concepts](https://docs.langchain.com/langsmith/observability-concepts)、[Agents SDK Tracing](https://openai.github.io/openai-agents-python/tracing/)、[Langfuse 统一视图](https://langfuse.com/changelog/2026-12-01-unified-trace-session-view)、[AgentOps Dashboard](https://docs.agentops.ai/v2/usage/dashboard-info)、[OTel 属性注册表](https://opentelemetry.io/docs/specs/semconv/registry/attributes/gen-ai/)。
- **启发**：每个事件至少留 `id/parentId/type/actor/title/status/startedAt/endedAt/summary/artifactIds/usage/原始日志引用`，同一模型支撑任务时间线、子会话运行树、单步详情。

### 1.6 状态更新与部署时间线

- **做法**：Linear Initiative/Project Updates 由**一个 health 指示器**加一段富文本（状态、挑战、下一步）组成，可发 Slack（有些团队从周会改成在 issue 里异步写更新）。Vercel 把每个 deployment 当独立 URL 的版本：选中可看构建耗时、识别框架、日志、Resources，可从预览提升到生产或回滚旧生产。Stripe 事件是不可变快照（如 `charge.succeeded`），可作历史时间线建模；Dashboard 支付时间线 UI 未查证。
- **来源**：[Linear Updates](https://linear.app/docs/initiative-and-project-updates)、[Vercel Deployments](https://vercel.com/docs/deployments)、[Stripe Events](https://docs.stripe.com/api/events)。
- **启发**：详情顶部放「进展快照」：健康度（正常/有风险/卡住）+ 一句话现状 + 下一步 + 更新时间；产物沿用「独立查看、可提升、可回退」。

## 2. 介入与审批

### 2.1 权限审批卡：说清批准什么、影响多大、能否少问

- **做法**：Claude Code 先说明将做什么（如 `Bash command` + 人话「Run the test suite」+ 实际 `npm test`），再给分层选项：**Yes**；**Yes, and don't ask again for: `npm test *`**（展示将保存的规则）；**Yes, and switch to auto mode**（非每次出现）；**No**。只有能展示该规则允许的全部范围时才提供常驻/本会话允许；规则按 `deny → ask → allow` 匹配。按 `Tab` 可加评论：**批准时评论在动作完成后发给模型；拒绝时评论作为拒绝理由，Agent 可据此调整继续工作**。`/permissions` 可随时改规则，从下一次工具调用生效。
- **来源**：[Claude Code 权限系统](https://code.claude.com/docs/en/permissions)。
- **启发**：审批卡含五块：①请求者（主/子 Agent、关联步骤）；②人话摘要 + 可折叠原始命令/参数、目标路径/URL；③理由；④影响（只读/写文件/执行命令/联网/对外发布、是否可逆）；⑤按作用域分按钮：本次允许、本会话允许此类、本仓库始终允许（展示规则原文）、拒绝并说明原因、停止任务。只在真能保存该范围时才显示常驻选项。

### 2.2 计划审批与门禁：三种「确认」别混在一起

- **做法**：GitHub Agentic Workflows 的职责分离很干净：**Agent 步骤默认只读**，不能直接评论、开 PR、push 或改文件；需要写时产出结构化 **safe outputs**，经清洗后由拥有受限写权限的独立 job 应用；可加写入前威胁检测（拦截提示注入、密钥泄露、恶意补丁），PR 是否合并由人决定。GitHub Actions 环境部署审批是更重的门禁：可限指定审批人、禁止自审；批准后 job 才能访问环境 secret 继续；批准/拒绝留在运行记录，绕保护规则需显式确认并填理由。
- **来源**：[Agentic Workflows FAQ](https://github.com/github/gh-aw/blob/8320375318b28229673a6b518c5208d774f7f30c/docs/src/content/docs/reference/faq.md)、[环境部署审批](https://docs.github.com/en/actions/how-tos/deploy/configure-and-manage-deployments/review-deployments)。
- **启发**：区分 **计划批准（方向）**、**权限审批（这一步能否做）**、**成果验收（满不满意）**；审批记录进历史、Agent 不可改；拒绝理由交回 Agent 收敛。

### 2.3 追加指令、停止与接管

- **做法**：GitHub Copilot coding agent 在会话日志下方 prompt box 输入后续指令（steering），Enter 发送，会在**当前 tool call 完成后**落实；每条 steering 另耗 AI credits，第三方 coding agent 不支持。**Stop session** 结束其 Actions run，已 push 的 commit 保留；**Archive** 只从列表移除（云会话只能归档，本地可删）。Copilot 可从 Web、移动端、CLI、IDE 续同一云会话。GitHub 审批门禁是「暂停等人决策」而非直接接管；Claude Code/Codex 精确的 mid-turn 中断交互未核实。
- **来源**：[Copilot 管理会话](https://docs.github.com/en/copilot/how-tos/copilot-on-github/use-copilot-agents/manage-and-track-agents)、[Codex Cloud](https://help.openai.com/en/articles/20001545-using-codex-cloud)。
- **启发**：运行中始终露出**「追加指令」**（注明「当前步骤结束后生效」）与**「停止任务」**（说明保留什么、状态变「已停止」而非「失败」）；继续/重试/接管放在停止或失败后，别让按钮语义混淆。

### 2.4 失败与重试：保留现场，给下一步

- **做法**：GitLab 失败 job 可单独 Retry、整个 pipeline 可取消、手动 job 可 Run；Claude Code 流式事件有 `api_retry`（尝试次数、最大次数、延迟等），可展示重试进度而非静默转圈；Jules 的自动批准提示把无人值守时间策略显式告知。来源：[GitLab Pipelines](https://docs.gitlab.com/ci/pipelines/)、[Claude Code headless](https://code.claude.com/docs/en/headless)、[Jules 计划审阅](https://jules.google/docs/review-plan.md)。
- **启发**：失败卡只给四件事：在哪失败、错误摘要、保留的产出/现场、下一步（重试该步/补充说明重试/回滚到 checkpoint/停止）；重试不应重跑已完成上游，做不到就在按钮上写明范围。

## 3. 认知负担与关系呈现

- **渐进披露 + 状态可见 + 现实语言**：NN/g 建议首屏只给少数最重要选项，高级/少用功能放次级界面，兼顾强大功能与低学习成本。Nielsen 的 **Visibility of system status** 要求以恰当反馈及时告知发生了什么、下一步/还需用户做什么；**Match between system and the real world** 要求用用户熟悉的词和概念、按自然顺序呈现。GTD 的 Inbox 强调：先集中捕捉，再逐项判断它是什么、要不要做、下一步是什么，处理完才清空。来源：[NN/g 渐进披露](https://www.nngroup.com/articles/progressive-disclosure/)、[十大启发式](https://www.nngroup.com/articles/ten-usability-heuristics/)、[GTD Inbox](https://dev.gettingthingsdone.com/wp-content/uploads/2014/10/GettingYourInboxToZero.pdf)。**对 StarUp**：步骤、子会话、工具调用、token 数是逐层放深的细节；首层只留「阶段、当前动作、是否等你、主要产出」。文案用「计划、步骤、等待审批、改动、验证、产出物」，别让「手臂」「被派发」这类内部隐喻抢戏。
- **收件箱 / 优先级**：Linear Inbox 只显示与用户相关、需关注的通知，默认 **Priority** 标签把真正需要你的与一般更新分开；Linear Agent 规范要求收到 webhook 后 10 秒内发 thought activity（否则显示 unresponsive），至少每 30 分钟有动静；需用户行动用 **elicitation**，正常结束用 response、异常用 error；activities 是不可变时间点快照，可重建会话。来源：[Linear Inbox](https://linear.app/docs/inbox)、[Agent 最佳实践](https://linear.app/developers/agent-best-practices)。**对 StarUp**：加全局「待你处理」收件箱，分待审批/待审计划/待验收/失败待处理，每行给原因 + 主按钮，处理后自动归档进「已处理」。
- **列表-抽屉与多视角**：Langfuse 在表格点一行，右侧抽屉看该 trace/session，可切消息、树、时间线、图；AgentOps 用会话列表 + Drawer/Waterfall；LangSmith 把 trace（树）、thread（跨轮次）、trajectory（扁平消息）定义同一批 run 的不同投影；Vercel 把部署当独立对象在列表/详情/回滚间流转。来源：[Langfuse](https://langfuse.com/changelog/2026-12-01-unified-trace-session-view)、[AgentOps](https://docs.agentops.ai/v2/usage/dashboard-info)、[LangSmith](https://docs.langchain.com/langsmith/observability-concepts)。**对 StarUp**：看板/任务列表保持轻量，点任务进抽屉或详情；详情内默认时间线，运行树/依赖图切换同一事件模型。
- **用标签页、面包屑、父子列表拆关系网**：会话、任务、子会话、工作区、分支、产出物是多对多，一张大图会压垮用户，藏完又不知改动从哪来。GitHub PR 用 **Conversation / Commits / Checks / Files changed / Findings** 固定标签组织一次变更，merge status 另在标题与合并框突出缺什么；草稿 PR 可先共享、准备好再标 Ready for review。Linear 父 issue 用 `+ Add sub-issues` 批量建、显示子项进度，并可选 **Auto-close parent**（最后未完成子项完成时自动关父）与 **Sub-issue auto-close**（父完成时自动完成未完成子项），显示选项可隐藏已完成。Devin 用命令历史的时间点遍历会话，Copilot 用 session logs 深链把 commit 连回会话。来源：[GitHub PR](https://docs.github.com/en/pull-requests/reference/pull-requests)、[Linear 父子 issue](https://linear.app/docs/parent-and-sub-issues)、[Devin](https://docs.devin.ai/work-with-devin/devin-session-tools)。**对 StarUp**：默认用线性归属表达关系，按需弹简图。任务顶部放可点面包屑 `工作区 › 仓库·worktree 分支 › 任务 › 本次运行`；步骤下以缩进芯片挂子会话；产出物标所属分支/commit/步骤并反链工作区与会话。
- **完成不是终点，是待验收**：Linear Updates 把健康度与叙述分开，便于先扫信号再读原因；GitHub PR 把 Checks、Files changed 独立，merge status 单列阻塞；Codex Cloud 要用户先检查变更与测试再采用；Copilot 停止后保留已 push commit。来源：#1.6、[GitHub PR](https://docs.github.com/en/pull-requests/reference/pull-requests)、[Codex Cloud](https://help.openai.com/en/articles/20001545-using-codex-cloud)。**对 StarUp**：Agent 结束后进入「待验收」，展示改了什么、验证结果、风险、耗时/成本，用户「接受并归档」后才算完成。

## 4. 对 StarUp 的设计清单（编号，可直接拆任务）

1. **看板卡片只留三信号**：当前阶段（一个）、进度（步骤 n/m 或当前步骤名；无计划写「正在分析」而非 0%）、是否等你（审批/验收/失败时醒目色块 + 文案）。点卡片开任务抽屉。
2. **抽屉顶部「当前摘要」头图**：阶段条（准备→计划→执行→验证→交付，按实际启用裁剪）；节点带状态图标与名称，点击滚到对应区；无 git 隐藏分支/PR 节点。
3. **头图下「此刻」活动条**：一句人话写正在做什么（用 `activeForm`），旁边给已用时、最后事件时间、重试中/等待审批；超阈值无更新时显示「已 N 分钟没有新动态」，别一直转圈。
4. **全局「待你处理」收件箱**：侧边栏入口带计数；分待审计划、待审批、待验收、失败待处理，行内给原因 + 主按钮（查看/批准/拒绝/重试/验收），处理后自动进「已处理」；任务页顶部只显示本任务待办条。
5. **计划审阅可逐条改**：每步给标题、说明、依赖标签、验收点及「编辑」「评论」；整份计划可开 Markdown 编辑器；底部为「批准并执行」（主）、「修改后重新生成」、「继续讨论」。草稿保存，批准后成只读基线，改动以新版本展示差异。
6. **批准前亮明权限效果**：说明批准后自动执行到哪、哪些动作仍逐项询问，并给权限入口；若支持离开后自动批准，默认关闭，开启需显式并展示倒计时处理方式。
7. **统一审批卡**：含请求者与关联步骤、人话摘要 + 折叠的命令/目标、理由、影响类别与可逆性、按作用域按钮（本次/本会话此类/本仓库始终，展示规则原文；拒绝并填原因；停止任务）。标快捷键；从待办进入，处理完回原任务位置。
8. **运行中控制条**：固定「追加指令」输入（注明当前步骤结束后生效）与「停止任务」（二次确认，说明保留成果及进入已停止）；不展示后端不支持的暂停/恢复。
9. **失败卡**：给失败步骤/命令、错误摘要、已保留成果、下一步（重试此步并注明不重跑已完成上游/带说明重试/查看完整日志/回滚）。别只给一个红色「失败」。
10. **详情按 PR 语法收敛为五页签**：概览（摘要、计划、当前活动、待办）、过程（折叠时间线，按计划/工具/审批/子 Agent/错误筛选）、改动（文件树 + diff；无 git 隐藏）、验证（通过失败数、耗时、折叠日志、重跑）、产出物（分支、commit、预览、交付文档）。
11. **过程时间线默认压缩**：连续工具调用合并为「执行了 N 条命令/修改了 M 个文件」，只展开当前组；每条给时间、谁（主/子会话）、动作、状态、一句话结果；原始日志/JSON 放最深层；可「跳到最新」并切运行树/依赖图。
12. **子会话按步骤归组**：步骤后挂可折叠芯片（名称/角色、状态、当前动作、耗时），点击开该子会话时间线抽屉；头图只留总数与运行中数量，不抢主流程状态。
13. **关系面包屑与「查看关系」**：顶部可点 `工作区 › 仓库/worktree 分支 › 任务 › 本次运行`；溢出菜单放「查看关系」弹简图（工作区—任务—步骤—子会话—产出物），节点可跳转；不设成默认主视图。
14. **每次运行一条运行记录**：显示时间、耗时、结果、触发原因（发起/重试/审批后继续）、改动与验证摘要；旧运行可回看，不干扰当前进度。
15. **产物与工作区双向可达**：产物卡显示分支、commit、所属步骤、工作区，提供打开工作区/看 diff/看测试；遵守「用户点提交更改才提交」，Agent 完成后只进待验收并提议，不自动合并。
16. **待验收态**：结束后给验收摘要（变更、测试、已知风险、耗时、token/费用），按钮「接受并归档」「继续修改」「打回重做」；验收前不算完成。
17. **状态三通道与空态**：运行中/等待你/已通过/失败/已停止都配图标 + 文本；只有等待用户用最高强调色；新任务显示「正在准备环境/分析代码/生成计划」，不显示 0/0 进度环或空白步骤区。
18. **统一状态源与边界**：看板、收件箱、详情都从同一状态机派生待办（计划待批、工具待批、待验收、失败待处理）；运行树、瀑布、多会话对比、OTel 导出等高级可观测性暂缓，先落地最小事件模型。

### 未查证 / 仅有间接摘要

- Codex Cloud 是否固定 Logs/Diff/Tests 标签页未核实；只采用官方帮助页确认的「先审查变更与测试结果、可继续追问」。
- OpenHands 的 trajectory replay 是否默认开启及其完整 UI 未核实。
- Cursor 的 Restore Checkpoint 与逐条计划编辑细节来自官方搜索索引摘要，页面跳转未直接抓取正文。
- Stripe Dashboard 支付时间线 UI 未查证，仅查证 Events 快照模型。
- VS Code Timeline / Git graph 本次未取得官方正文，故未作依据。
