# 面向全栈开发者的 AI 自动化开发工具调研

> 调研日期：2026-12-21。口径：优先采用官方文档、官方博客、GitHub 仓库与 REST API；星标、归档状态、最近 push 均为当日 `api.github.com/repos/<owner>/<repo>` 查询结果。商业产品未公开的细节写「未查证」，不把公开的 issue/文档仓库星标等同于产品热度。

## 一、概述表

| 项目 | 形态 / 公开仓库星标 | 默认配置负担 | 计划与批准 | 多 Agent 呈现 | 进度与介入 | 交付 |
|---|---|---|---|---|---|---|
| GitHub Agentic Workflows | OSS 5,872★ | 一个 Markdown + YAML | 不要求先审计划；审的是写操作产出 | 一次工作流一个引擎，不配角色池 | Actions 日志；safe outputs 审批 | PR 永不自合 |
| Copilot coding agent / Agent HQ | 商业 | 把 issue 交给 Copilot 即可 | 默认直接干；先看 PR 再决定 | 内置能力，自定义可选 | 实时日志、steer、VS Code/CLI 接管 | PR + review |
| OpenAI Codex Cloud | 商业；CLI 仓库 139,440★ | 一次配环境，之后选环境发任务 | 先看变更/测试结果再采用 | 任务隔离；Subagents 按需派生 | 任务内迭代，结果可保留 7 天 | 变更留在任务中供审阅 |
| Google Jules | 商业 | 授权仓库后直接发任务 | 先出计划，可改步骤，批准才写码 | 未突出角色编排 | 查看计划步骤、聊天提修改 | 代码任务；PR 细节未查证 |
| Devin | 商业 | 直接发任务；Playbook 可选 | Plan 模式先写计划文件 | 主 Devin 自动派生子 Devin | 子会话可指示/休眠，通知唤醒 | 可要求每个子会话开 PR |
| Cursor | 商业 | 选任务/仓库即可 | Plan Mode 可编辑后 build | Subagents 自动委派 | 后台代理、steer、Bugbot 评论 | PR 评论 + Fix in Cursor |
| Claude Code | 商业 CLI/SDK；仓库 159,951★ | 开箱即用；权限模式可选 | Plan Mode 先规划，可改后批准 | 内置 subagents 自动委派 | `/tasks`、transcript、后台通知 | 改本地工作区；隔离 worktree |
| OpenHands | OSS 95,979★ | 中；云/自建、模型配置 | 云版 Planning Mode 生成 PLAN.md | SDK 可编程任务/工作流 | 会话画布、事件流；headless 维护弱 | 工作区修改 |
| SWE-agent | OSS 21,011★ | 研究型配置 | 无产品化批准链 | 单 agent 为主 | 轨迹可观测 | patch |
| Aider | OSS 50,555★ | 低，终端直接聊 | 无强制计划/阶段 | 单 agent | 终端 diff | 自动 git commit |
| Goose | OSS 57,959★ | 低；默认自主，权限可调 | 模式与权限决定，无固定审批链 | Summon 扩展把任务交给 subagent | 权限弹窗、扩展工具执行 | 改本机文件 |
| Sourcegraph Amp | 商业；无公开同名仓库 | 建 Space/发任务即可 | 不由产品强制分阶段 | Task subagent 由主 agent 决定 | 活跃卡片显示状态与「需要人」 | Changes 面板点 Ship |
| Factory | 商业；公开仓库 137★ | 选交互模式 + 自治档 | Missions 需协作定计划并批准 | 编排层隐藏具体工人 | Mission Control 看谁在做什么 | 依赖项目工作流 |
| GitLab Duo Agent Platform | 商业，随 GitLab | 高：连接、权限、触发器、Runner | 由所选 Flow 决定 | Flows 编排多 agent；内置或自定义 | Issue/MR 事件、流水线、会话 | MR/CI 原生 |
| Linear / Jira Agents | 商业 | 管理员安装，之后像同事使用 | 由被委派 agent 决定 | 由外部 agent 自行编排 | issue 活动、指派、评论 | agent 自开 PR/回写 issue |
| GitHub Spec Kit | OSS 156,432★ | 中：初始化 + 四条斜杠命令 | 规格、计划、任务逐段确认 | 不编排多角色 | 生成物是进度载体 | 由 coding agent 实施 |
| OpenSpec | OSS 77,512★ | 中低：装 CLI 后三步主流程 | 提案、规格、任务可随时改 | 不编排多角色 | 状态命令列出完成度与下一步 | 完成后归档并入 specs |
| Kiro | 商业；仓库 4,560★ | 低：直接出 spec | 完整 spec 有审批，Quick Spec 无门 | 不强调角色池 | tasks.md 实时状态、波次并发 | 代码编辑 |
| Tessl | 商业；无同等星标仓库 | 中：安装插件/注册表 | 取决于所装工作流 | 未查证 | 取决于宿主 agent | 取决于宿主 agent |

上述公开仓库均未归档：gh-aw、Spec Kit、OpenSpec、OpenAI Codex、Claude Code、OpenHands、Goose 等 2026-12 月仍有 push；Kiro 仓库与 Factory 仓库最近 push 分别为 12 月 8 日、12 月 16 日；Aider 为 2026-05-22，是其中明显较早的一个。

## 二、分项目要点

### 1. GitHub Agentic Workflows（gh-aw）
仓库 <https://github.com/github/gh-aw>，2026-12-21 为 5,872★、未归档、MIT。官方介绍 <https://github.blog/ai-and-ml/generative-ai/automate-repository-tasks-with-github-agentic-workflows/>：在 `.github/workflows/*.md` 的 frontmatter 写触发、权限、工具和产出；`gh aw compile` 生成 `.lock.yml` 交 Actions 执行。默认只读，写 issue/PR/评论要走 `safe-outputs`，PR 永不自动合并。它用自然语言写自动化，但没有面向用户的多阶段流水线或角色池。

### 2. GitHub Copilot coding agent 与 Agent HQ
官方步骤 <https://docs.github.com/en/copilot/how-tos/copilot-on-github/use-copilot-agents/kick-off-a-task>：把 issue 指派给 Copilot，或在 Agents 面板输入提示并选仓库、分支、可选环境即可，完成后总是请求 review 的 PR；上下文提示、模型、自定义 agent 是可选而非必填。管理文档 <https://docs.github.com/en/copilot/concepts/agent-capabilities/choosing-and-delegating-agent-work/agent-management> 提供统一会话列表、实时 session logs、运行中 steer、Open in VS Code 或 Continue in CLI 接管。Agent HQ 的 Mission Control 把跨仓库委派、计划、steer、重启与跳转 PR 放在一个界面（<https://github.blog/ai-and-ml/github-copilot/how-to-orchestrate-agents-using-mission-control/>）；第三方代理概念见 <https://docs.github.com/en/copilot/concepts/agent-capabilities/about-agents/about-third-party-coding-agents>。

### 3. OpenAI Codex（Cloud tasks）
官方帮助 <https://help.openai.com/en/articles/20001545-using-codex-cloud>：每个项目先准备并保存一次 environment，之后用户在桌面、Web 或移动端选环境写任务；每个 task 从准备快照启动隔离工作区，互不共享未提交改动，可并行；保存的 VM 状态可在最后 turn 后恢复最多 7 天，并需先审阅变更和测试结果再采用。开源的是 CLI 仓库 <https://github.com/openai/codex>（139,440★），不是云服务端。Subagents 官方搜索摘要 <https://developers.openai.com/codex/subagents> 称默认启用、按需派生并在 app/CLI 展示；该页本次返回 403，细部未完整查证。

### 4. Google Jules
官方 Plan Review <https://jules.google/docs/review-plan/>：任务先启动环境，再产出含步骤与假设的计划；用户可展开步骤，在聊天中要求改步骤、补遗漏或澄清，Jules 会修订；点 **Approve plan** 才进入写代码。离开时定时器到期会自动批准，产品同时提供「等待批准」与「不守着也能跑」两种节奏，这是很值得借鉴的默认值设计。

### 5. Devin
Devin Local 模式文档 <https://docs.devin.ai/desktop/devin-local/modes.md>：Plan 模式只读探索、澄清并产出仓库外的 Markdown 计划，文件存 `~/.devin/plans/`，用户点 **Implement** 或用其继续新会话。高级能力文档 <https://docs.devin.ai/work-with-devin/advanced-capabilities.md>：主 Devin 可自动或按要求派生 Managed Devins，每个在独立 VM，协调者可给孩子发消息、休眠或终止、看 ACU 消耗并可限每个孩子的 ACU；默认自动批准子会话，可关闭改为先审批次；复杂 fan-out/combine 可改用可恢复的动态工作流脚本。

### 6. Cursor
Plan Mode 文档 <https://cursor.com/docs/agent/plan-mode>：`Shift+Tab` 进入，先问澄清问题、研究代码库，再给可在聊天或 Markdown 文件中直接编辑的计划，点 build 才执行，计划默认存主目录、也可存入工作区。Cloud Agents 在隔离 VM 中并行运行（<https://cursor.com/docs/cloud-agent>），API 支持运行中 `delivery: "steer"` 或等结束后开新 run（<https://cursor.com/docs/cloud-agent/api/endpoints>）。Subagents 由 Agent 自行按任务派生、独立上下文并回传结果（<https://cursor.com/docs/subagents>）；Bugbot 自动审每次 PR 更新或由 `cursor review` 触发，读 diff 与既有评论去重，评论带修复建议（<https://cursor.com/docs/bugbot>）。

### 7. Claude Code
权限模式文档 <https://code.claude.com/docs/en/permission-modes>：可用 Manual、acceptEdits、plan、auto、dontAsk、bypassPermissions 等；计划模式先研究并给方案，批准后退出，**Ctrl+G** 可把方案放进默认编辑器直接改。Subagents 文档 <https://code.claude.com/docs/en/sub-agents>：内置 Explore、Plan、general-purpose，由主代理按各子代理 description 自动委派；子代理有独立上下文/工具，只回传摘要，界面以 Agent 工具行和子代理面板展示，`/tasks` 看运行/完成并进入记录；用户可完全不自建角色，高级时再用 `.claude/agents/*.md` 自定义，`isolation: worktree` 提供隔离。Headless 文档 <https://code.claude.com/docs/en/headless>：`claude -p` 配 `--json-schema`、`--output-format stream-json`、`--allowedTools`、`--resume`，适合脚本化任务与成本采集。任务跟踪文档 <https://code.claude.com/docs/en/agent-sdk/todo-tracking>：TaskCreate/TaskUpdate 等工具产生 pending→in_progress→completed 的结构化事件，UI 可据此画进度。Hooks 文档 <https://code.claude.com/docs/en/hooks> 提供生命周期检查点。仓库 <https://github.com/anthropics/claude-code> 159,951★。

### 8. OpenHands
仓库 <https://github.com/OpenHands/OpenHands> 95,979★、MIT，活跃。SDK 的 TaskToolSet 让父 agent 把工作委派给带独立工具集的子 agent（<https://docs.openhands.dev/sdk/guides/task-tool-set>）；云产品 2026-03 更新称 Planning Mode 生成结构化 `PLAN.md` 存工作区，再切 Code Mode 实施（<https://hub.openhands.dev/blog/openhands-product-update---march-2026）。旧 CLI headless 已不再积极维护，官方转向 Agent Canvas（<https://docs.openhands.dev/openhands/usage/cli/headless>）。

### 9. SWE-agent
仓库 <https://github.com/SWE-agent/SWE-agent> 21,011★、MIT；官方说明其为 maintenance-only，继任为 mini-swe-agent（<https://swe-agent.com/latest/usage/whats_next/>；<https://github.com/SWE-agent/mini-swe-agent> 10,726★）。它定位为 issue→补丁的研究/基准 agent，没有任务板、计划批准或角色池，值得借鉴的是可追踪的轨迹与补丁产物，而非流程。

### 10. Aider
仓库 <https://github.com/Aider-AI/aider> 50,555★、Apache-2.0，最近 push 2026-05-22；调研日未从 API 确认更晚活动。它是终端结对编程：读仓库 map、改文件、自动 git commit，默认没有计划确认或审批链。它反证了「全自动提交」适合个人终端快改，却不宜作为多角色自动交付的默认，否则缺少审阅点。

### 11. Block Goose
仓库 <https://github.com/aaif-goose/goose> 57,959★、Apache-2.0，活跃。官方扩展文档 <https://block.github.io/goose/docs/getting-started/using-extensions>：内置 Summon 扩展默认启用，可加载 skills/recipes 并把任务委派给 subagents；同一文档说明 Goose 默认自主执行，需要收紧时可配置 permission mode、工具权限与 `.gooseignore`。它把编排能力藏在内置扩展里，普通用户可直接聊，重度用户才写 recipe。

### 12. Sourcegraph Amp
文档 <https://ampcode.com/docs/markdown/spaces>：一个 Space 里聊天，Amp 为工作启动并行 thread；每个 thread 在聊天里是 live card，显示实时状态以及是否需要人，可点开继续迭代，支持 Slack `@Amp` 和多人 steer。进度图表按 thread 统计 shipped/archived/open，以提交进默认分支、PR 合并或显式归档为准。工具文档 <https://ampcode.com/docs/tools> 称 Task subagent 由 Amp 自主决定何时用。Shipping 文档 <https://ampcode.com/docs/markdown/orbs/shipping>：改动在 Changes 面板审阅，默认 Ship 会提交、rebase、跑测试并直接推主干，团队可改 Ship 行为。未查到公开核心仓库，星标不适用。

### 13. Factory
交互模式文档 <https://docs.factory.com/autonomy-and-safety/specification-mode> 将工作形状（Normal / Spec / Mission）与自治档（Off/Low/Medium/High，文档 <https://docs.factory.com/autonomy-and-safety/auto-run>）分开；自治档按工具风险决定是否自动执行。Missions 文档 <https://docs.factory.com/missions/overview>：先和 Droid 协作定 features、milestones、所需技能和成功标准，批准后进 Mission Control，按 CLI 说明可看哪个 agent 在做什么、解除阻塞、重定向编排（<https://docs.factory.com/missions/running-cli>）。注意同一文档搜索摘要显示 Missions 正被 workstreams 取代并已弃用标记，workstreams 细节本次未查证。公开仓库 <https://github.com/Factory-AI/factory> 仅 137★，非产品主体。

### 14. GitLab Duo Agent Platform
2026-01-15 随 GitLab 18.8 GA（<https://docs.gitlab.com/releases/18/gitlab-18-8-released/>）。官方博客解释 Flows 是运行在 GitLab 计算上的多 agent 工作流，事件触发、后台异步、从分析到实现，而 agent 偏交互（<https://about.gitlab.com/blog/understanding-flows-multi-agent-workflows/>）。内置基础 Flows 包括 Developer（issue 生成草稿 MR，<https://docs.gitlab.com/user/project/merge_requests/developer/>）、Code Review 等；Custom Flows 于 GitLab 19.2 GA（<https://about.gitlab.com/blog/multi-step-software-delivery-with-agentic-flows/>）。Automations 支持事件或定时触发（<https://docs.gitlab.com/user/duo_agent_platform/automations/>）。配置与治理最重，但「预置 flow、挂到原生 issue/MR/CI」的方向清楚。

### 15. Linear 与 Jira 的 Agent 集成
Linear 文档 <https://linear.app/docs/agents-in-linear>：管理员安装 agent 后，它出现在 assignee 中；把 issue 指派给它或 `@mention` 即触发。Linear Agent 可开编码会话（<https://linear.app/docs/linear-agent>），还能按 delegate 筛选自定义视图、在我的 issue 中看见已委派任务，并可写 workspace/team 级 Markdown guidance。Jira 官方公告 <https://jirareleases.atlassian.com/announcements/put-ai-teammates-to-work-right-inside-jira> 同样把 agent 放进 assignee 下拉、支持评论提及和自动化；Jira Coding Agent 可从 work item 的 Agent sessions 启动或直接指派，需连接 GitHub/Bitbucket 仓库（<https://support.atlassian.com/jira-software-cloud/docs/generate-code-from-a-work-item-in-jira/>）。共同点：不新增控制台，把 agent 变成一个可指派、可追踪的同事。

### 16. GitHub Spec Kit
仓库 <https://github.com/github/spec-kit> 156,432★、MIT、活跃。官方博客 <https://github.blog/ai-and-ml/generative-ai/spec-driven-development-with-ai-get-started-with-a-new-open-source-toolkit/> 介绍其四阶段与检查点；工作流由 `specify init` 初始化，随后在 coding agent 里执行 `/speckit.specify`（产 spec.md）、`/speckit.plan`（产 plan.md）、`/speckit.tasks`（产 tasks.md）、`/speckit.implement`（实施），中间可澄清与校验 checklist。它不管多 agent，价值是把需求、技术计划、任务清单变成可版本化、可逐段审查的文件。

### 17. OpenSpec
仓库 <https://github.com/Fission-AI/OpenSpec> 77,512★、MIT、活跃。官方 CLI 文档 <https://openspec.dev/docs/cli>：核心流程 `/opsx:propose` 一次生成 proposal、specs、design、tasks，随后 `/opsx:apply` 实施、可选 `sync`、最后 `archive` 把变更并入 `openspec/specs/`；`openspec status` 显示每个 artifact 的完成或阻塞及下一条命令。它强调「行动而非阶段」，规划物可随实现更新，适合全栈开发者按变更而不是按大流水线推进。

### 18. Kiro
官方 specs 文档 <https://kiro.dev/docs/specs/>：每个 spec 产生 requirements.md（或 bugfix.md）、design.md、tasks.md；任务界面实时标 in-progress/completed，执行全部任务时按 tasks.md 依赖构图分波次，波内并发、波间串行。Quick Spec 可一次生成三份文件且不设审批门，完整 spec 则有阶段审查。产品还有 checkpoints and rewind（<https://kiro.dev/docs/checkpoints/>）。公开仓库 <https://github.com/kirodotdev/Kiro> 4,560★，并非可核实的开源产品代码主体。

### 19. Tessl
官网 <https://tessl.io/> 定位「Software Factory」。文档 <https://docs.tessl.io/reference/mcp-tools> 说明其 MCP 提供插件/技能/规则的搜索、安装、发布、评审与定时运行；2026 年正从 tiles 迁移到 plugins（<https://docs.tessl.io/guides/use/tile-to-plugin-migration>）。注册表示例 <https://tessl.io/registry/tessl-labs/spec-driven-development> 是一个「先问需求、写 spec、等批准、再实现」的方法资产。它是 agent 能力的注册与分发层，不是完整任务工作台；无同等公开仓库星标。

## 三、横向对比

**配置负担。** 商业 coding agent 的主流做法是「选仓库/写任务即开始」：Copilot 指派 issue、Devin 直接下任务、Jules/Cursor 直接开任务；必填项只剩仓库与意图，环境、模型、角色、提示词都是可选。gh-aw 的 YAML 和 GitLab 的 Flow/Runner/触发器面向平台工程师；Kiro、OpenSpec、Spec Kit 需要学命令但不需配角色池。几乎没有成功产品要求普通用户先勾选一张角色池再建阶段流水线。

**流程链路。** 两条主流：一是「任务 →（可选）计划批准 → 执行 → 审阅/PR」，Plan Mode 通常要显式开启，Jules 默认先计划、Devin Plan 与 Factory Missions 明确批准门；二是规格驱动，Spec Kit 逐段命令，OpenSpec 流动少门，Kiro Quick Spec 直达。多数产品把「谁批准」落在交付物 PR/merge 上，而不是每步都审批。

**多 Agent 的组织。** 默认藏在单一入口后面：Copilot 从任务派生工作、Cursor/Claude/Amp 由主 agent 自动派 subagent、Devin 自动派生 Managed Devins、Goose 用 Summon；角色池只在高级配置出现。显式编排属于 gh-aw、GitLab Custom Flows、OpenHands SDK 这类平台能力，不是新手上手路径。

**进度与介入。** 好的呈现是任务/线程卡片 + 结构化计划清单 + 关键产物（diff、测试、PR），原始日志按需展开；并明确标「需要你」。介入依次是评论/追加要求、运行中 steer、暂停/终止、批准、接管本地、PR 评论。Amp 的 live card/是否需要人、Claude 的 `/tasks`、Copilot 的 Mission Control 与 Codex/Cursor 的隔离任务都体现了这一点。

**交付验收。** 默认停在可审阅 PR 的产品最多；Aider 自动 commit、Amp 默认 Ship 直达主干属高信任个人/团队策略。安全默认是隔离工作区、人工 review/merge，测试与 CI 结果附着在任务上。gh-aw 的 safe outputs、Copilot 人工 review、OpenAI 先审 diff/测试都坚持了这一层。

**取舍。** 这些产品并非功能越少越好：GitLab、Factory、gh-aw 都保留复杂编排能力，只是把它放在平台管理员或高级用户的入口；Claude、Cursor、Copilot 仍允许自定义角色、权限与模型，但默认路径无需触碰。对 StarUp 而言，问题不是删掉 `submit_plan`、步骤依赖或验收 Agent，而是把它们理解为「系统内部执行结构」，不再要求用户先手工配置一遍才能开工。

## 四、对 StarUp 的具体启示

1. **一键开工，流水线变高级设置。** 新建任务时只问「交给谁做/做什么/仓库」，用默认团队自动推进；阶段、Agent 池、预算移入高级折叠或模板。来源：Copilot 只需指派 issue；Devin 自动派生 Managed Devins；GitLab 将预置 Flows 作为默认入口。
2. **计划作为默认第一交付物，可改可拒。** 总控 `submit_plan` 后先产出可读、可编辑的计划清单（步骤/目标/依赖/验收），用「批准执行 / 继续讨论 / 直接实施」收口；不要在未确认的配置页要求用户先拼流水线。来源：Jules 可改步骤并 Approve plan；Devin Plan 的 Markdown 文件与 Implement；Claude Ctrl+G 直接编辑方案。
3. **隐藏专业角色，按步骤自动委派。** 用户只看到总控/一个助手，子代理以任务内的嵌套行或卡片出现，不要求勾选角色池；自定义角色、工作树隔离等放高级选项。来源：Claude 内置 Explore/Plan/general-purpose 自动选择；Cursor Subagents；Amp Task。
4. **把「谁在干什么、谁卡住了」做成一级视图。** 任务卡片展示当前步骤、执行者、最近动作、耗时、是否等待批准/输入；总览用看板或活动流聚合，而不是只给原始会话。来源：Amp live cards 与「needs someone」；Copilot Mission Control；Devin 对子会话的监控与唤醒。
5. **运行中可 steer，不必重启任务。** 每条执行会话提供追加指示入口，目标写清楚由哪个子会话接收；允许暂停、重试该步、终止或转人工接管。来源：Cursor Cloud Agents 的 steer；Copilot mid-run steering/接管；Devin 给孩子发消息与休眠。
6. **进度以结构化计划为准，日志退居其次。** 将 `submit_plan` 的每个步骤映射成 pending/in_progress/completed/blocked 状态，测试、review、PR 结果挂到对应步骤；可借鉴 Claude TaskCreate/TaskUpdate 的结构化事件、Kiro tasks.md 波次依赖、Amp 以提交/合并定义 shipped。
7. **验收默认停在 diff/review，不自动合并。** 每个任务在分支/worktree 中产 diff 和测试结果，由用户查看后批准合并；自动流转仅限低风险步骤或显式开启。来源：Copilot 完成即请求 review 的 PR；gh-aw safe outputs；反面参照 Aider 自动 commit 与 Amp 默认 Ship。
8. **减少必填预算项，给任务级安全阀。** `maxSteps/maxAttempts/maxRuns` 给合理默认并在高级中改；更直观的是单任务步数/时间/子会话数量上限与「达到上限转人工」。来源：Devin 为每个 Managed Devin 限 ACU；Jules 的「等待批准 vs 超时自动继续」二选一。
9. **完整规格是可选能力，小改动走快速通道。** 对复杂需求生成 requirements/design/tasks 关联到看板任务，对小改动一键实施；不要把所有任务都塞进多阶段审批。来源：Spec Kit 四阶段与 OpenSpec 的 propose→apply→archive；Kiro Quick Spec 无审批门。
10. **让任务原生出现在开发者已经看的地方。** StarUp 的任务状态应能回写到 issue/PR（后续再接 Linear/Jira），并让每个任务像协作者一样有活动记录。来源：Copilot 的 issue→PR 闭环；Linear/Jira 把 agent 列为 assignee 并保留活动视图。

**落地顺序建议。** 先做第 1、2、4 条：一个默认团队的一键开工入口、可编辑并批准的 Markdown 计划、一眼能看懂的任务卡片，即可消除「先配流水线才能开始」与「不知道谁在干什么」两大抱怨；再做第 5、6、7 条补齐 steer、结构化步骤状态和 review 后合并的闭环；最后把高级角色池、规格导出、外部 issue/PR 同步作为进阶能力。这样既能保留 StarUp 多 Agent 与预算控制的底层优势，又能让普通全栈开发者按单任务心智使用它。

**开源活跃度小结：** 本次查询的仓库均未 archived；实际已停维或交接的信号是 SWE-agent（被 mini-swe-agent 取代）、OpenHands 旧 headless、Factory Missions（文档标弃用）。商业产品的路线与功能以调研日官方文档为准。
