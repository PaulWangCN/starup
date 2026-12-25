# 02 · 2026 编码 Agent / Harness 市场调研：什么在沉淀，什么在消融

> 调研日期：2026-12-26 ｜ 范围：编码 Agent / harness、IDE 与云端 Agent、相关开放协议 ｜ 方法：公开网页检索与抓取，优先 2026 年官方博客、文档与 changelog，第三方仅作交叉印证 ｜ 说明：本文只做市场调研，不改源码；StarUp 现状仅依据本仓库 README（2026-12-26）。

## 一、核心判断

1. **竞争焦点从"生成代码"转向"可控、可验证、可长期运行的交付"**：2026 年头部产品的发布重点几乎不在"更会写"，而在验证闭环、隔离环境、并行编排、权限审计与生态接入。
2. **Harness 正在平台化、协议化**：OpenAI 开源整套 Codex harness；Cursor 推出"Agent 即代码"的 Agent SDK 与 evals；GitHub Agent HQ 托管多家 Agent；Warp Oz 做跨 harness 控制面；Devin Desktop、OpenHands Agent Canvas 做"指挥中心"。模型可替换，harness 与工作流在沉淀。
3. **验证是第一性能力**：Anthropic 称若只采用一个做法，就是让 Agent 检查自己的输出；Devin 2.2 用电脑操作端到端自测；Factory 在每个里程碑设独立验证；Cursor 用风险评分、Bugbot、Rollouts 分层审查。模型自评会变强，但"独立、可复验的证据"不会过时。
4. **安全与治理同步升值**：Gartner 在 2026 年 5 月单列"Agentic Development Sandbox"市场；Claude Code 沙箱隔离文件与网络；Factory 以 Droid Shield、OTel、RBAC、SSO、审计和离线部署面向企业。模型越强，误操作与供应链风险越大。
5. **整合与淘汰同时发生**：Windsurf 更名 Devin Desktop，Cursor 被 SpaceX 收购后更名 Grok Build，Google 关停 Jules 并入 Antigravity 2.0，Roo Code 仓库 5 月归档、Aider 停更。被压缩的是独立薄壳、通用 IDE 助手与"内置一切"的重资产模式；活下来的是控制面、协议与垂直深度。
6. **持久性判据**：一项能力若让"约束更多、责任更清晰、证据要求更高"，就越做越深；若只是替弱模型补推理、规划、拆解与表达，就会被内化。提示词模板、关键词路由、规则式拆解与低门槛内容市场属于后者。

## 二、主流产品能力对比与动作解读

| 产品（入口） | 2026 年关键动作 | 对"持久能力"的信号 |
|---|---|---|
| **Claude Code / Agent SDK**（CLI、桌面、Web、移动、IDE） | 五类并行（子代理、Agent 视图、团队、动态工作流、Projects）；开源文件+网络隔离沙箱；`/batch`、`/loop`、`/schedule`、远程控制、Chrome 扩展、verifier 钩子；Agent SDK 与插件市场 | 控制面、验证闭环与沙箱是主战场；模块化 harness 成为可售能力 |
| **Codex / OpenAI**（CLI、IDE、app、云、SDK） | 2 月发 app，3 月上 Windows；8 月以 Apache-2.0 开源 harness（`codex exec`、SDK、app-server）；AGENTS.md、skills、rules、MCP、worktrees、automations、云环境 | 开源 harness 换生态位，模型、云与企业策略留给自己；上下文工程方法论外溢 |
| **Cursor → Grok Build**（IDE、桌面、TUI、云） | 10 月 Agent SDK（Agent 即代码+evals+channels+回放）；11 月 Live Apps、Rollouts/Security Review、更名 Grok Build；12 月多人 steer、服务账号、按实际操作者计费 | 审查伸到发布后；"Agent 即代码+可评测+可回放"走向平台化；协作与归因计费是新战场 |
| **GitHub Copilot / Agent HQ** | 2 月 Claude、Codex 进入 GitHub/VS Code；Copilot CLI 1 月增强内置 agents、上下文管理，2 月 GA；PR 原生云端 Agent | 入口与治理归 GitHub，多厂商 Agent 被统一到 PR、权限与计费边界内 |
| **Devin / Devin Desktop**（桌面+云） | Devin 2.2 自带 Linux 桌面做电脑操作、自验证、自动修复、录屏；6 月 Windsurf 更名 Devin Desktop，成为本地+云 Agent 指挥中心，支持 ACP | 持久执行环境+可验证结果；桌面从 IDE 变成多 Agent 控制台 |
| **Factory**（CLI、IDE、桌面） | 2 月 Missions：orchestrator+里程碑+独立验证 workers+多模型分工；Droid Shield、OTel、SSO/SCIM/RBAC、审计、离线部署；4 月桌面与 Droid Computers | 验证、隔离、企业治理一体化；也坦承并行收益不确定、协调最好只有一层 |
| **Amp**（CLI、扩展、Web、Slack） | 自托管 Orbs、always-on Boxes、多 worktree、Puck 经 MCP 供其他 Agent 调用、Service Accounts、Spaces；"proof, not a diff" | 计算环境可托管；信任来自测试套件与证据，而非 Agent 人格 |
| **Warp**（终端 + Oz 控制面） | 5 月 Oz 统一管理多云 Agent：Claude Code、Codex、Warp Agent 可同台；跨 harness 记忆；本地会话交接云端 | 从编码工具转向"软件工厂"控制面；跨 harness 编排与记忆是差异化 |
| **Google Antigravity** | 5 月 Antigravity 2.0 独立桌面+CLI+SDK 预览：同步/异步 Agent、动态子代理、定时任务；Jules 关停并入 | 标准化任务状态、调度与 SDK；应用形态随模型能力重新设计 |
| **Cline**（IDE、CLI、桌面） | 10 月 Agent Teams 共享任务板，协调者分派；headless CI/SDK、定时 routines；开源 | 共享任务板+可恢复团队是编排的最小持久形态 |
| **Roo Code**（VS Code 扩展） | 3.48 移除内置浏览器自动化、内置 skills、9 个低使用率供应商，转 Playwright MCP 与外部技能目录；5 月 15 日仓库归档 | 反例：自带工具与内容的重资产模式难维持，长尾应交给协议生态 |
| **OpenHands**（SDK、Canvas、云、企业） | Agent Canvas 统一本地/云/企业；ACP 接入第三方 Agent；automations 定时/事件（PR 审查、issue 分诊、修 CI）；skills/plugins/MCP | 开源控制面+协议接入+自动化运行；Agent 可替换 |
| **Augment Code** | 2 月把 Context Engine 以 MCP 开放给任意 Agent；厂商基准称在 Claude Code、Cursor、Codex 上提升 70%+ | 私有上下文是独立于模型的可售资产，且可跨 harness 复用 |
| **生态组**：Zed、JetBrains Junie、Continue、OpenCode、Goose、Aider | ACP Registry 1 月上线；Junie 进入 Air 并共享 AGENTS.md/skills/MCP；Continue 做 AI checks 与 Mission Control；OpenCode v2 做桌面/插件/SDK；Goose 为 MCP 原生、AAIF 托管；Aider 停更 | 协议把 Agent 变成可插拔组件；不跟进协议的独立工具快速边缘化 |

读表可见三条主线：

**（1）从"单 Agent 体验"到"多 Agent 控制面"。** Claude Code 把并行拆成五类；Warp Oz、Devin Desktop、OpenHands Agent Canvas、Cline Agent Teams 都把"分配、跟踪、审阅多个 Agent"做成主界面；GitHub Agent HQ 直接托管 Claude 与 Codex。入口不再稀缺，可信的调度、隔离、合并、审阅与归因才稀缺。

**（2）开放协议成为接入层，价值上移到控制与治理。** MCP 从工具调用走向任务、事件订阅、身份与企业安全；Agent Skills 于 10 月捐给 Linux Foundation 下的 Agentic AI Foundation，70+ 平台接入；ACP Registry 让任意 Agent 接入任意编辑器。OpenAI 开源 harness，却把模型、云与企业策略留在手里。协议越开放，"会写代码"越商品化，证明"交付可信"越值钱。

**（3）验证与执行环境是分水岭。** Claude Code 把验证列为"第一提示"，并以 Chrome 扩展、Stop 钩子形成闭环；Factory 的验证阶段会启动应用、走查界面并回归；Cursor 用 Bugbot、风险评分、Rollouts 延伸到发布后。相反，Roo Code 删掉内置浏览器、技能与九个低使用率供应商后仍走向归档——"内置一切"是负担。

## 三、能力"持久性"矩阵

评级：★★★★★ 越强越值钱，值得做深；★★★☆☆ 形态迁移，需换做法；★☆☆☆☆ 正被内化，不宜作为主投入。

| 能力 | 2026 年代表性证据 | 模型变强后的净效应 | 持久性 |
|---|---|---|---|
| 执行隔离与权限安全 | Gartner 单列沙箱市场；Claude Code 文件/网络沙箱；Factory Droid Shield、风险分级；npm 蠕虫藏于 Agent hooks | 行动半径越大，强制边界、最小权限、供应链信任越刚性 | ★★★★★ |
| 验证与独立证据 | Devin 2.2 自测；Factory 独立验证 workers；Cursor Rollouts；SWE-ABS：约 1/5"已解决"补丁语义错误 | 自测会变强，但独立证据、防作弊与可复验性不会过时 | ★★★★★ |
| 上下文供给（代码图谱/文档/记忆） | OpenAI 的 AGENTS.md 地图+docs 事实源；Augment Context Engine MCP；Amp 主张短线程 | 私有知识不在权重里；长上下文不消除检索、作用域与治理 | ★★★★★ |
| 编排与长时任务 | Factory 16 天 Mission、多模型分工；Amp Boxes；Warp 本地→云交接；Claude `/loop`、`/schedule` | 持久环境、恢复、隔离与里程碑更值钱；角色扮演式多 Agent 被内化 | ★★★★☆ |
| 可观测、成本与评测 | Factory：Mission token 约为普通会话 12 倍；Claude Code OTel 成本/Token/工具决策指标；Cursor Agent SDK evals | 运行越久越像财务与审计系统；关键词路由、简单模型对比页贬值 | ★★★★★ |
| 协作与治理 | Cursor 多人 steer、服务账号、按人计费；Factory SSO/SCIM/RBAC/审计；GitHub 多厂商 Agent 同边界 | 责任到人、数据不出域、权限最小化是采购硬条件 | ★★★★★ |
| 上下文压缩/记忆机制 | Claude Code PostCompact 重注入关键指令；ACL 2026《Context as a Tool》主张 Agent 主动维护上下文 | 从阈值触发的滚动摘要，转为可调用、可审计、可撤销的上下文工具 | ★★★☆☆ |
| Skills / 插件 / 市场 | Agent Skills 进入 AAIF；Roo Code 移除内置 skills；Amp/Claude 保留加载机制、内容交给生态 | 通用内容被模型商品化；组织私有、经评测、带权限的资产与分发治理仍值钱 | ★★★☆☆ |
| 任务拆解与计划 | Factory 称规划阶段贡献最大价值；Claude 把计划移入可重跑的 JS 工作流脚本 | 固定规则流水线变轻；作为人类审批、版本化契约的计划持久 | ★★★☆☆ |
| 聊天 / IDE 入口包装 | Cursor 更名、Windsurf 更名、Jules 关停；Agent 被嵌入 GitHub、Slack、终端与现有 IDE | 普通聊天/侧栏壳被吸收；收件箱、审阅、证据、账本等控制界面留存 | ★☆☆☆☆ |
| 提示词模板 / 弱模型脚手架 | 头部产品从"教模型想"转向"给模型边界与工具" | 手把手提示链、关键词路由、固定角色提示被内化 | ★☆☆☆☆ |

### 3.1 越强越值钱（应做深）

- **隔离与权限**：Claude Code 补齐文件/网络隔离沙箱、自动模式分类器与分层权限；Factory 用 Droid Shield 扫描密钥并按风险分级命令；Gartner 把"Agentic Development Sandbox"列为独立市场，Hyperlight 微虚拟机进入 CNCF 视野。更关键的是供应链：2026 年 5 月 Mini Shai-Hulud npm 蠕虫藏在 AI 编码 Agent 的 session hooks 中，卸载后仍存活——**扩展点本身就是攻击面**，须有签名、最小权限、审计与沙箱；Agent 权限越大，约束越刚性。
- **验证与证据**：SWE-bench Verified 头部已近 79% 并趋于饱和，但 SWE-ABS 重评 Top-30 Agent 的"已解决"补丁发现约五分之一语义错误、只是被弱测试放过（ICML 2026）。模型会越来越会自测，但"独立证据、能否复验、是否防作弊"必须由 harness 负责；测试、截图、退出码、覆盖率、发布后监控都是持久层。
- **上下文供给**：即便长上下文与自压缩更强，Agent 仍不知道公司的架构决策、合规约束与历史事故。OpenAI 主张把 AGENTS.md 当"目录页"而非百科，让仓库内 docs 成为事实源；Augment 把 Context Engine 以 MCP 开放给任意 Agent，声称提升 70%+（厂商数据，需打折）。代码图谱、可检索的项目记忆、可维护文档与 Skills 持续增值；"塞满上下文"不会。
- **编排与长时任务**：Factory 披露 Mission 中位约 2 小时、14% 超过 24 小时、最长 16 天，需多模型分工；Amp 的 Boxes、Codex Cloud、Claude `/schedule`、Warp 本地到云交接，都在解决"跨天、可恢复"。持久的是执行环境、工作树隔离、恢复/检查点、预算护栏与可读的里程碑；易被内化的是角色扮演式多 Agent 与固定规则拆解。Factory 坦承并行收益不确定、协调一层最好——**并行不是默认解，验证与隔离先行**。
- **可观测、成本与评测**：Factory 称 Mission 的 token 消耗约为普通会话的 12 倍；Claude Code 通过 OpenTelemetry 暴露 `claude_code.cost.usage`、`token.usage`、`tool_decision` 等信号。模型越强、运行越久，成本归因、预算、traces、回归评测就越像财务与审计系统；关键词/规则路由让位于按任务与证据选模型，"模型对比页"失去价值。
- **协作与治理**：Cursor 12 月上线多人 steer、团队服务账号、按实际操作者归属鉴权与计费；Factory 强调 SSO/SCIM/RBAC/审计与本地、混合、离线部署；GitHub 把多厂商 Agent 放进同一治理边界。责任到人、权限最小化、数据不出域、跨端到人，是组织采购的硬条件。

### 3.2 形态迁移（不能放弃，也不能做旧）

- **上下文压缩/记忆**：从阈值触发的滚动摘要，变成 Agent 可主动调用的上下文工具（ACL 2026 的 Cat 等）；harness 要做的是可审计、可撤销、作用域正确、压缩后不丢关键约束（Claude Code 以 `PostCompact` 钩子重注入指令）。
- **Skills / 插件 / 市场**：内容层在商品化——Roo Code 删内置技能说明"打包内容"不是护城河；但组织私有、经评测、带脚本与权限清单的技能及治理、分发、版本、审计仍有价值。头部做法是保留协议与加载机制，内容交给生态。
- **任务拆解与计划**：模型可以自主规划，固定模板的"PM→架构→开发"流水线会变轻；但计划作为人类审批与版本化的契约仍重要（Factory 称规划贡献最大价值）。要做深的是计划的**可审查、可修改、可追溯、绑定验证**，而非写死步骤。
- **子代理/多 Agent**：只读研究、独立评审、专门验证带来的上下文隔离与独立视角仍有效；固定人格与提示词包装会贬值。Claude Code 的动态工作流用可重跑脚本把计划移入代码、把中间结果移出主上下文——这是编排层的持久创新。
- **UI / 入口**：纯聊天壳、IDE 侧边栏包装会被模型原生入口吞并；但"待决策收件箱、变更审阅、证据/验收单、成本账本、审批与回滚"这类控制与问责界面会增值。

### 3.3 正在被内化（不要作为主投入）

- 手把手提示链、超长提示词模板、面向弱模型的 ReAct/CoT 脚手架与关键词路由；
- 固定规则拆解、硬编码"专家角色"、通用提示词/技能内容市场、要用户手动搬运上下文的半自动流程；
- 仅靠模型自评/互评、没有外部工具证据的"已通过"结论；
- 自带浏览器、一堆低使用率供应商/工具的重资产集成——应交给 MCP/Playwright/ACP 等生态（Roo Code 的退守是反例）。

## 四、对 StarUp 的启示

（StarUp 现状依据 README 的能力清单；以下判断只针对方向，不把未实现能力当作已有。）

1. **守住"可信交付的控制面"定位，不做更强的聊天壳。** StarUp 已有计划确认、主控单线程、只读验证、检查点、验收单、浏览器证据、预算护栏与成本归因，与 Anthropic、Factory、Cursor 把验证制度化的方向一致。对外叙事应聚焦"本地优先、多模型、可审计、证据链完整、成本可控"，对标 Warp Oz 与 Devin Desktop 的控制面，但突出本机与私有部署。

2. **把验收单升级为开放、可复验的"交付证据包"。** 目前验收单是内部不可变快照（步骤、验证、测试、改动、用量、截图）。建议补充命令、环境、退出码、测试报告、截图哈希与调用时间线；支持隔离环境重跑测试与机器可读导出（JSON/SARIF/JUnit），让 CI、人工审查与外部审计都能消费；明确区分"模型评审"与"机器证据"的权重。SWE-bench 的教训是"测试通过≠语义正确"，验收单应突出风险、未覆盖项与对抗测试证据。

3. **补齐真正的执行隔离与供应链安全，这是最大缺口。** README 明确只读子代理只是"流程层隔离，不是操作系统沙箱"，自主权仍是策略层而非内核强制。面对"hooks 内藏蠕虫"与沙箱市场化，建议先给命令执行加 OS 级沙箱（写白名单、网络出口策略、敏感路径只读），再给 MCP 子进程/插件加最小权限与资源限制；审批从"本次/本会话"扩展到作用域、过期时间、参数约束与二次确认；审计日志不可篡改、按任务导出。这既支撑无人值守，也是企业采购前提。

4. **上下文工程从"能用"做到"可治理"。** 已有自动压缩+回滚、作用域记忆、按需 Skills、代码图谱（符号/调用/引用与地图预算）、只读子代理，底盘比多数开源产品完整。建议代码图谱做深到调用链、变更影响面与所有权（谁常改这些文件）；记忆升级为带来源、置信度、过期与冲突标记、可撤销的知识库，明确"项目文档、记忆、Skill 各放什么"；只读子代理扩展到独立测试设计与评审，形成"主 Agent 写、隔离 Agent 证伪"的对抗闭环。

5. **并行只做"可验证的并行"，不做"为了多 Agent 而多 Agent"。** StarUp 的单线程执行+只读委派+worktree+检查点+夜航/定时，与 Factory"串行为主、局部并行"及既有调研"并行不是默认解"一致。建议优先把只读批量任务（仓库审计、迁移影响面、测试补齐、依赖风险扫描）做成可重跑的动态工作流脚本，借鉴"计划移入代码"；其次做"只读并行+单写者"或"多 worktree 写+合并前强制验证门禁"；暂缓无隔离的多写并发与深层子编排。恢复/断点续跑、跨设备远程继续比增加角色更值得投入。

6. **扩展协议与开放接口要补课，但不要重造内容市场。** StarUp 的 MCP 与公共/私有 Skills 是良好起点；仍缺生命周期 hooks（工具调用前/后、停止、压缩后、权限请求时）、插件与技能清单/签名、可被 CI 与其他程序调用的稳定 CLI/SDK、与 AGENTS.md/Agent Skills 生态兼容、ACP 或 GitHub/Slack/Linear 出入口。Roo Code 的教训是不要把易过时的工具与技能内置并自行维护，让 MCP/ACP/Playwright 等生态覆盖长尾；把"审核、隔离、审计、计费"留在手里，把"工具与内容"开放出去。

7. **可观测性与评测从"账本"升级为"学习系统"。** StarUp 已有逐调用用量、任务/步骤/Agent 归因、预算与未定价暂停、脱敏导出，已是头部产品才有的财务级能力。下一步：工具级/步骤级 trace 与失败分类（对齐 OpenTelemetry GenAI 语义）、按任务类型的通过率/返工率/人工介入时长/证据缺失率看板、可复跑的回归评测集（以真实任务与验收单沉淀失败案例）。不要追逐 SWE-bench 分数，而要用自己的任务分布证明可靠性。

8. **协作与治理先做"单机可扩展的架构"，再做团队产品。** 服务账号、RBAC/SSO、审计导出、共享工作区/技能/记忆、多人 steer 与按人计费是头部产品的共同下一步。StarUp 目前以本机 `web.db`、单用户只读分享为主，可先在数据模型预留 actor、attribution、workspace 边界；先用"可验证交付+本地数据主权"打动个人与小团队。

## 五、结论

2026 年的信号高度一致：模型能力提升没有让 harness 消失，而是把价值从"替模型思考"推向"为模型行动提供边界、证据与规模"。StarUp 最该做深的是**隔离与安全、可复验的证据链、可治理的上下文与记忆、可重跑的编排与恢复、成本/评测/审计的可观测性**；最该克制的是通用聊天壳、堆内置工具与内容、为弱模型写死规划。验收单、检查点、预算护栏与本地优先已让 StarUp 站在"可信交付"一侧；把它们做成开放协议与可审计资产，比增加更多 Agent 角色或供应商更接近持久优势。

## 六、来源清单

访问日期均为 **2026-12-26**。类型：官方＝厂商博客/文档/Changelog/仓库；第三方＝媒体、研究、社区。抓取失败或仅据搜索摘要者已标注置信度。

**官方来源**

1. OpenAI — Harness engineering，2026-02-11 — https://openai.com/index/harness-engineering/
2. OpenAI — Codex as a platform，2026-08-19 — https://developers.openai.com/blog/codex-as-a-platform （正文抓取 403，内容据搜索摘要与第三方拆解，置信中高）
3. OpenAI — Introducing the Codex app，2026-02-02 — https://openai.com/index/introducing-the-codex-app/
4. OpenAI — Unlocking the Codex harness: how we built the App Server，2026-02-04 — https://openai.com/zh-Hans-CN/index/unlocking-the-codex-harness/
5. Claude Code Docs — Run agents in parallel，更新 2026-12-24 — https://code.claude.com/docs/en/agents
6. Claude Code Docs — Dynamic workflows，2026-12-21 — https://code.claude.com/docs/zh-TW/workflows
7. Claude Code — Changelog — https://code.claude.com/docs/en/changelog
8. Anthropic Help Center — Claude Code 高级用户提示，抓取 2026-12-26 — https://support.claude.com/zh-TW/articles/14554000-claude-code-高級用戶提示
9. Anthropic — Donating Agent Skills to the Agentic AI Foundation，2026-10-22 — https://www.anthropic.com/news/donating-agent-skills-to-the-agentic-ai-foundation
10. Google Open Source Blog — Scaling AI agents: open standards (MCP & Agent Skills) at AAIF，2026-11-11 — https://opensource.googleblog.com/2026/11/scaling-ai-agents-open-standards-mcp-aaif.html
11. GitHub — Pick your agent: Use Claude and Codex on Agent HQ，2026-02-04 — https://github.blog/news-insights/company-news/pick-your-agent-use-claude-and-codex-on-agent-hq/
12. GitHub Changelog — Copilot CLI: enhanced agents, context management，2026-01-14 — https://github.blog/changelog/2026-01-14-github-copilot-cli-enhanced-agents-context-management-and-new-ways-to-install/
13. GitHub Changelog — GitHub Copilot CLI is now generally available，2026-02-25 — https://github.blog/changelog/2026-02-25-github-copilot-cli-is-now-generally-available/
14. Cursor — Changelog（Agent SDK 2026-10-20；Multiplayer Agents 2026-12-07；Rollouts & Security Review 2026-10-06；Live Apps 2026-11-05）— https://cursor.com/changelog
15. Grok Build — Cursor is now Grok Build，2026-11-30 — https://grok.com/news/cursor-is-now-grok-build
16. Cognition — Introducing Devin 2.2，2026-02-24 — https://cognition.com/blog/introducing-devin-2-2
17. Devin — Windsurf is now Devin Desktop — https://devin.ai/blog/windsurf-is-now-devin-desktop
18. Factory — Introducing Missions，2026-02-26 — https://factory.com/news/missions
19. Factory — The Factory Desktop App，2026-04-08 — https://factory.com/news/factory-desktop
20. Amp — Chronicle（Boxes 2026-11-10；Self-Hosted Orbs 2026-10-22；Fable 5.1 2026-09-01；Steer Don't Queue 2026-09-08 等）— https://ampcode.com/chronicle
21. Warp — A single pane of glass for managing all of your cloud agents，2026-05-19 — https://www.warp.dev/blog/multi-harness-cloud-agent-orchestration
22. Google Antigravity — Introducing Google Antigravity 2.0，2026-05-19 — https://antigravity.google/blog/introducing-google-antigravity-2
23. Google Developers Blog — All the news from the Google I/O 2026 developer keynote，2026-05-19 — https://developers.googleblog.com/all-the-news-from-the-google-io-2026-developer-keynote/
24. Cline — Agent Teams 文档，2026-10 — https://docs.cline.bot/cli/agent-teams
25. Roo Code — 3.48.0 release notes，2026-02-17 — https://docs.roocode.com/update-notes/v3.48.0 ；PR #11392 — https://github.com/RooCodeInc/Roo-Code/pull/11392
26. OpenHands — Introduction — https://docs.openhands.dev/overview/introduction ；OpenHands in August 2026 — https://www.openhands.dev/blog/new-in-agent-canvas-august-2026
27. Augment Code — Context Engine MCP Now Live，2026-02-06 — https://www.augmentcode.com/blog/context-engine-mcp-now-live
28. Zed — The ACP Registry is Live，2026-01-28 — https://zed.dev/blog/acp-registry
29. JetBrains — Junie in JetBrains Air，2026-12-09 — https://junie.jetbrains.com/docs/junie-in-air.html
30. OpenCode — v2.2.0 changelog，2026-10-27 — https://dev.opencode.ai/changelog/v2.2.0.md
31. Model Context Protocol — Roadmap，更新 2026-11-16 — https://modelcontextprotocol.io/development/roadmap

**第三方来源**

32. Gartner（转印）— Market Guide for Agentic Development Sandbox Platforms，2026-05-27 — https://www.gartner.com/doc/reprints?ct=260917&id=00ThR00000GPRK8UAP&st=sb
33. CNCF — Run Linux applications in hypervisor-isolated micro-VMs with Hyperlight（含 Mini Shai-Hulud 蠕虫与 Agent hooks 分析），2026-11-09 — https://www.cncf.io/blog/2026/11/09/run-linux-applications-in-hypervisor-isolated-micro-vms-with-hyperlight/
34. CNCF — Filtering and reducing AI agent telemetry with the OpenTelemetry Collector，2026-10-22 — https://www.cncf.io/blog/2026/10/22/filtering-and-reducing-ai-agent-telemetry-with-the-opentelemetry-collector/
35. Yu et al. — SWE-ABS: Are "Solved" Issues Really Solved?（ICML 2026）— https://proceedings.mlr.press/v306/yu26b.html
36. arXiv 2611.13541 — Agent Benchmarks Stop Ranking, Start Measuring，2026-11-10 — https://arxiv.org/html/2611.13541v1
37. ACL Findings 2026 — Context as a Tool: Structured Context Workspace for Long-Horizon Agents — https://aclanthology.org/2026.findings-acl.1032/
38. Arize — Inside Cursor's Agent Factory: How It Verifies AI-Written Code，2026-07-20 — https://arize.com/blog/inside-cursors-agent-factory-how-it-verifies-ai-written-code/
39. Yahoo Tech — Google kills off Jules as it shifts agentic users to Antigravity，2026-11-02 — https://tech.yahoo.com/ai/gemini/articles/google-kills-off-jules-ai-140500817.html （置信中）
40. Morph — OpenCode vs Aider（称 Aider 休眠：最后版本 2026-02、最后提交 2026-05-22），2026 — https://www.morphllm.com/comparisons/opencode-vs-aider （置信中）
41. WalkingLabs — 拆解 Codex 的 harness 设计（Codex platform 一文的中文拆解），2026-11-21 — https://walkinglabs.github.io/learn-harness-engineering/zh/harness-designs/codex/
42. Paradev — Best AI Coding Agents in 2026，2026-10-13 — https://github.com/ParadevAI/Paradev/blob/73f38f8d3cd19d2d58e91fd2b4d4b2476907671a/apps/marketing/content/compare/best-coding-agents.mdx
43. arXiv 2612.30489 — Coding Factories，2026-12-18 — https://arxiv.org/html/2612.30489v1
44. StarUp 仓库 README（本地），读取 2026-12-26 — D:\workspace\starup\README.md

### 局限与置信度说明

- 本文基于公开网页在 2026-12-26 的快照；厂商发布节奏快，指标（用户数、性能提升、价格）来自官方或第三方转述，未做独立实测；Augment 的 70%+ 属厂商基准，需打折看待。
- 高置信：Claude Code/Codex/Cursor/GitHub/Devin/Factory/Warp/Amp/Antigravity/Roo Code/Cline/OpenHands 的官方公告与文档；中置信：Codex as a platform 正文（403，经搜索摘要与第三方拆解交叉）、Cline 文档细节、Aider 停更、Jules 关停与 Gemini CLI 子代理细节；低置信/未采用：社区传闻与无法交叉验证的日期（如 Cursor 收购金额、SpaceX 员工数）。
