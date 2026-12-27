# StarUp 2.1 迭代方向调研：从「配置流水线」到「对话即开工的 AI 开发工作台」

> 调研日期：2026-12-21。方法：先读 StarUp 2.0 现有代码与 README 做诊断，再由三个并行调研线程查阅官方文档、论文与标准（来源见文末）；细分笔记在 [01-oss-products.md](notes/01-oss-products.md)、[02-papers.md](notes/02-papers.md)、[03-ux-patterns.md](notes/03-ux-patterns.md)。本文是结论与改造建议，不是已实施变更。

---

## 0. 一页结论

**StarUp 的问题不是能力不够，而是把「内部执行结构」直接当成了「用户必须先配置的产品界面」。** 看板、阶段、角色池、总控、预算、计划步骤、子会话、worktree——这些本来都应该是系统内部的事，现在却被摊到了新用户的第一屏。

三个症状对应三个根因：

| 用户感受 | 真正的原因 | 迭代方向 |
|---|---|---|
| 流程太复杂，还要配流水线 | 默认看板 `autoFlow=false`，阶段、角色池、自动流转、预算全部外露 | **对话即开工**：在对话里说清需求就能开始，流水线/角色/预算退为默认模板与高级设置 |
| 上手难，不知道点哪里 | 自动化入口藏在「看板 → 新建任务 → 勾角色/阶段 → 点开始」，而用户天然从「对话」进入 | 从对话直接「开始开发」；默认一条主流程自动跑，计划可改一次即可 |
| 看不到进度和「谁在干什么」 | 同一份进度散落在看板列、抽屉头、工作流 4 个 tab、子会话流四处；状态一词有两种相反含义 | **单一任务主页**：一句话现状 + 步骤清单 + 证据 + 「需要你」收件箱；关系用面包屑与步骤下挂子会话表达 |

一句话定位建议：

> **StarUp 2.1 = 你说话，AI 主控工程师带队交付；平时不用管，只在需要你拍板时找你。**

五个抓手，按落地顺序：

1. **对话即开工**：需求聊清楚后点「开始开发」，自动建任务、选默认团队、在工作区隔离执行。
2. **默认一条主流程**：需求与计划 → 开发中 → 验证中 → 待你验收；阶段、角色池、预算默认隐藏，高级用户可改。
3. **单线程主控 + 干净上下文的评审者**：写操作只由主控一人做；测试/评审/安全/调研按需派生，结果回挂到步骤。
4. **默认自主推进，例外才找人**：只在计划待确认、高风险动作、规格变更、测试连续失败、预算/步数超限时打断；所有打断进全局「待你处理」收件箱。
5. **进度必须带证据**：每个步骤挂 diff、测试结果、审查意见；AI 说「完成」不算完成，通过验证并进入「待你验收」才算；合并/推送始终由人决定。

---

## 1. 现状诊断：StarUp 2.0 的复杂度从哪里来

### 1.1 同一「状态」有两种相反语义，UI 自己都在打架

- `src/web/runner.ts:694-740`：`updateTask` 一旦发现 `status` 变化，就回调 `onTaskStageChanged`。
- `src/web/orchestrator.ts:124-126` → `1173-1203`：`handleManualStageChanged` 会**暂停运行时、停掉当前会话**，把在途计划改为 `paused` / `completed` / `cancelled`。
- 但 `web/src/components/tasks/TaskDrawer.tsx:445` 的下拉提示写着：「状态是看板阶段（纯人工标签）：改状态不会触发也不会中止 AI 与自动流转的步骤执行」，`TaskDrawer.tsx:55` 注释也是同样说法；而 `README.md:48` 又说拖拽会同步给工作流。

同一个控件，代码行为是「控制信号」，界面文案说是「纯人工标签」，文档说是「同步」。开发人员不可能对「我现在拖这一下会发生什么」形成稳定预期。这正对应微软 HAI 指南的 G16（告知用户行为后果）与 Nielsen 的「系统状态可见性」。

### 1.2 自然的入口不触发自动化，自动化入口要求先配置

- 用户的自然动作是打开「对话」说需求。但 `README.md:60` 明确：对话页新建的普通会话**不会被卷进看板流程**。
- 要触发自动开发，得去「看板」新建任务（标题、描述、看板、Agent、工作区、Git 模式、自动流转开关），默认看板 `autoFlow=false`（`src/web/boards.ts:104`）；即使打开，默认阶段里 `discussion` 和 `review` 也是人工门控（`autoAdvance=false`，`boards.ts:35,62`）。于是用户还要再回任务抽屉点「开始」、到验收点「确认通过并继续」。
- 对比调研的 19 个产品：Copilot coding agent 只需把 issue 指派给它或写一句提示；Jules、Cursor、Devin 直接开任务；**没有一家成功产品要求普通用户先勾角色池再配阶段流水线**。显式编排（gh-aw、GitLab Flows、OpenHands SDK）都是平台能力或高级入口。

### 1.3 概念过载：用户要同时理解三套模型

| 层面 | StarUp 2.0 暴露的概念 |
|---|---|
| 组织 | Agent 池、总控助手、阶段负责 Agent、9 个内置角色、各角色可用技能/MCP/模型 |
| 流程 | 多看板、7 种阶段（讨论/规划/执行/验收/测试/完成/取消）、每阶段自动流转开关、三种预算（`maxSteps`/`maxAttempts`/`maxRuns`） |
| 执行 | 任务、计划、步骤、依赖、运行（run）、产出物、主会话、任务会话、流程子会话（`kind=step`，独立 worktree）、Git 直接/隔离模式、分支、产物 artifacts |

量级：`types.ts` 导出 47 个类型/接口；`store.ts` 建 14+ 张表；`PlanStatus` 7 种、`StepStatus` 7 种、`PauseKind` 8 种；`orchestrator.ts` 54 KB、`runner.ts` 70 KB、`store.ts` 51 KB；前端 `BoardManagerDrawer.tsx` 64 KB、`WorkflowPanel.tsx` 57 KB、`ChatPage.tsx` 41 KB、`BoardPage.tsx` 37 KB。这些数字本身不是罪——问题是它们全部反映在首屏。

### 1.4 进度与关系分散在四处，且没有「此刻与我何干」

「任务做到哪了」目前要拼四块信息：看板列、抽屉头部、工作流面板的 4 个 tab（计划/运行/产出/Agent 手臂）、对话流里的子会话。缺一个默认视图直接回答：

1. 现在在做什么？（一句人话，如「正在为订单导出补单元测试」）
2. 做到哪一步？（第 3/6 步，哪些已过、有没有被卡）
3. 卡在哪、为什么？（失败原因、已试过什么）
4. 需要我做什么、点哪里？（确认计划 / 批准动作 / 验收 / 不用管）

### 1.5 暂停与失败被「术语化」

暂停原因有 8 种 `PauseKind`，操作按钮有开始、暂停、继续、重试失败步骤、重新规划、确认通过并继续、取消流程。对编排引擎的开发者这是清晰的状态机；对只用 AI 写业务代码的工程师，这是一套需要培训的内部术语。产品应把它翻译成 4～5 类人话原因 + 每类一个主按钮。

---

## 2. 外部调研：做得好的产品与证据怎么说

### 2.1 开源与商业产品（19 个，详见 [01-oss-products.md](notes/01-oss-products.md)）

| 产品 | 默认路径 | 值得 StarUp 借鉴的 |
|---|---|---|
| GitHub Copilot coding agent / Agent HQ | 把 issue 指派给它，或 Agents 面板写一句提示、选仓库/分支（都是可选项） | 完成即以「请求 review 的 PR」交付；实时 session logs、运行中 steer、可在 VS Code/CLI 接管；Mission Control 统一看谁在做什么 |
| OpenAI Codex Cloud | 环境只需配一次，之后选环境发任务 | 每个任务隔离工作区；先看「变更和测试结果」再采用；同一任务可继续追问 |
| Google Jules | 授权仓库后直接发任务，先出计划，可改步骤，批准才写码 | 计划逐条可读可聊；同时提供「等我批准 / 不用守着（定时自动批准）」两种节奏 |
| Devin | 直接发任务；Plan 模式产出 Markdown 计划，点 Implement | 主 Devin 自动派生子 Devin，可发消息、休眠、终止、限 ACU；用户默认无需组队 |
| Cursor | 选仓库/任务即开工；Plan Mode 计划可改 | Checkpoint 只还原文件不改对话；运行中 steer；Bugbot 只读 diff 评审 |
| Claude Code | 开箱即用；Plan Mode 先规划可编辑；权限模式可选 | 内置子代理由主代理自动委派，用户可完全不自建角色；`/tasks` 看运行；`TaskCreate/TaskUpdate` 给出 pending→in_progress→completed 结构化事件 |
| Sourcegraph Amp | 在 Space 里说需求，Amp 开并行 thread | 每个 thread 是 live card，实时显示状态与「是否需要人」；进度以 shipped（合并/交付）为准 |
| GitHub Agentic Workflows | 一个 Markdown + YAML 定义自动化 | Agent 默认只读；写操作走 safe outputs，由独立的受限 job 执行；PR 永不自动合并 |
| OpenSpec / GitHub Spec Kit / Kiro | 用命令或直接对话生成 spec / design / tasks | 计划与规格是可版本化、可逐条改的工件；Kiro 的 Quick Spec 给小改动一条无门禁的快路径 |
| Linear / Jira Agent | Agent 是 assignee，像同事一样被指派、@提及 | 不新增控制台；Linear Inbox 只显示与「你」有关、需处理的事 |
| Factory / GitLab Duo | 自动化档位 / Flows 编排 | 把「工作形状」与「自治档」分开；编排能力面向平台工程师 |

**横向结论**：
- 默认路径都是「选仓库/写任务即开始」；模型、角色、权限、环境全是可选而非必填。
- 主流是两条短链路：任务 →（可选计划批准）→ 执行 → 审阅/PR；或规格驱动（复杂需求）；小改动有快速通道。
- 多 Agent 默认藏在单一入口后：由主代理自动派生，用户只在任务内看到嵌套执行。
- 介入手段是评论/追加指令 → 运行中 steer → 暂停/终止 → 批准 → 接管，而不是每步审批。
- 交付默认停在 diff / PR，人工 review 后合并；自动提交/直推主干只属于高信任个人策略（Aider、Amp Ship）。

### 2.2 论文与标准：为什么「更简单」往往更可靠（详见 [02-papers.md](notes/02-papers.md)）

**(1) 简单固定流程可以击败复杂多 Agent 编排。**
- Agentless 用「定位 → 修复 → 补丁验证」三段固定流程，在 SWE-bench Lite 达到 **32.00%（96 个正确修复）、单题约 $0.70**，超过当时所有开源软件 Agent（[Xia 等，arXiv:2407.01489](https://arxiv.org/abs/2407.01489)）。
- MAST 分析 7 个多 Agent 系统、1,642 条轨迹，归纳 3 大类 14 种失败模式；所分析的 7 个开源 MAS 失败率 **41%–86.7%**，多 Agent 相对单 Agent 增益常有限（[Cemri 等，arXiv:2503.13657](https://arxiv.org/abs/2503.13657)）。
- 对 StarUp 的含义：不是删掉多 Agent，而是**别让用户为每一步配置角色与阶段**；默认应短而确定，需要并行或不同权限时由系统自动派生。

**(2) 前沿模型在「需求含糊」的长任务上失败率仍很高，需求与验收标准比流程配置更值钱。**
- SWE-bench Pro（1,865 题、41 个仓库）上商业集最高仅 17.8%；补充 requirements 与 interface 后，GPT-5 high 从 **8.40% 升到 25.9%**，Opus 4.1 从 **8.20% 升到 22.7%**（[Deng 等，arXiv:2509.16941](https://arxiv.org/abs/2509.16941)）。
- 对 StarUp 的含义：把投资放在**需求澄清 + 可读的验收标准 + 测试证据**上，而不是更多流水线开关。Spec Kit / OpenSpec / Kiro 把 spec/plan/tasks 当一等工件，方向是对的；但小改动要允许跳过重审批（Kiro Quick Spec 思路）。

**(3) 开发者在监督 AI 上真正卡住的是「审批疲劳」与「虚假完成」。**
- 20,574 个 coding-agent 会话的观察：90.5% 的意图错位只造成返工和信任成本，91.49% 的解决需要用户显式纠正；「违反约束」和「不准确自我报告」占比在上升（[Tang 等，EMNLP 2026](https://aclanthology.org/2026.emnlp-main.1011/)）。
- 203 名开发者的调查：自称认真审代码的人里 **61%** 仍经常对某类动作没细看就批准；**63%** 认为至少一半监督活动很耗神；**41%** 常遇到 Agent 声称完成但残缺（[Wu 等，arXiv:2611.10058](https://arxiv.org/abs/2611.10058)）。106 名 agentic 用户中**无人**允许 Agent 完全自主 commit 或 deploy（[Vipparti 等，NeurIPS 2026 Workshop](https://neurips.cc/virtual/2026/loc/sydney/172948)）。
- 对 StarUp 的含义：审批要**少而准、给足上下文、可批量、可回滚**；「完成」必须绑定外部验证（测试、静态检查、diff），不能靠模型自报，也不能靠人肉眼兜底。

**(4) 监督理论给出了界面骨架。**
- SAT 三层：L1 当前状态/计划/进展；L2 行动背后的推理与依据；L3 未来预测、风险与不确定性（Chen 等，[DOI](https://doi.org/10.1080/1463922X.2017.1315750)）。→ 任务主页就按这三层组织。
- 微软 18 条 HAI 指南：G11 解释为何这样做、G16 告知行为后果、G17 提供全局控制、G18 通知变更（[Amershi 等，CHI 2019](https://doi.org/10.1145/3290605.3300233)）。→ 补上暂停一切、修改全局自主策略、状态变化的通知。
- 打断有代价（Mark 等，CHI 2008）；过度信任与不信任都该避免，目标是「适当依赖」（Lee & See, 2004）；自主程度应随用户注意力与不确定性动态决定（Horvitz, 1999）。

**(5) 安全边界要落到动作与权限，而不是靠用户盯着。**
- OWASP LLM06:2025 过度代理把根因归为过度功能、过度权限、过度自主；Agentic Top 10 的 ASI02/ASI08 建议权限最小化、配额与熔断（[OWASP LLM06](https://genai.owasp.org/llmrisk/llm062025-excessive-agency/)）。
- GitHub Agentic Workflows 用「只读 Agent + safe outputs + 独立写 job + 人工合并」把这条工程化，可直接借鉴到 StarUp 的隔离工作区与提交按钮。
- 无外部反馈的自我纠错会降分（[Huang 等，ICLR 2024](https://arxiv.org/abs/2310.01798)）→ 验证必须跑测试/检查，而不是让 Agent 自己说「我检查过了」。

**(6) 多 Agent 不是不能做，而是「写入保持单线程」。**
- Cognition 两篇实践总结：上下文要共享，并行子代理各自做隐含决策会 Fragile（[Don't Build Multi-Agents](https://cognition.com/blog/dont-build-multi-agents)）；真正有效的是「多个 Agent 贡献智能、写入单线程」——独立干净上下文的 review 平均每个 PR 发现约 2 个 bug、约 58% 为严重问题；管理者 Devin 可把跨约 10 个 PR 的工作拆给子 Devin（[Multi-Agents: What's Actually Working](https://cognition.com/blog/multi-agents-working)）。
- Anthropic 2026 的工程文章也主张把子代理折叠回主循环：单 agent + Skills 常优于多子代理设计，某客户单 agent loop 比多代理 harness 快约一倍；只有「上下文确实膨胀、真并行且用完即弃、工具/指令互相冲突」时才保留子代理（[Claude 文章](https://claude.com/resources/articles/building-agents-when-to-fold-subagents-into-your-main-agent-loop)）。
- Anthropic 内部大规模实践同时给出正反两面：清晰规格让「无明确规格」任务的占比从 5% 升到成功协作会话的 41%，Agent 撰写了超过 90% 合入主库的改动；但一个流程过度的 agent 团队反而更慢——每个简单命令都配脚本、版本号、规划备忘录和演练报告，一天内向另一个 agent 请求许可 **61,435 次**，又引入 11 个 agent 专门处理文书（[Evidence from scaling agents at Anthropic](https://www.anthropic.com/institute/scaling-agents)）。
- 对 StarUp 的含义非常直接：**保留多 Agent，但把它从「用户配置的组织架构」变成「主控按需调用的能力」；把审批从「每一步」变成「例外」。**

---

## 3. 目标产品模型：StarUp 2.1「对话即开工」

### 3.1 新的用户心智：四问

用户只需要面对四个问题，每个都有唯一、固定的答案位置：

1. **要做什么？** —— 对话里说；AI 复述成「目标 + 验收标准」卡片，确认一次。
2. **打算怎么做？** —— 可编辑的计划清单（步骤、负责角色、验收点），批准一次。
3. **现在做到哪？** —— 任务主页顶部一句话 + 步骤清单 + 证据。
4. **要不要我？** —— 全局「待你处理」收件箱；不需要时什么都不用做。

其余概念（看板、阶段模板、角色池、总控、预算、worktree、子会话、run）全部退到高级设置或后台。

### 3.2 用户可见的生命周期：7 个内部阶段收敛为 5 个

| 新状态（用户可见） | 一句话说明 | 对应现有 StageKind | 谁推进 |
|---|---|---|---|
| 1. 需求澄清 | 和 AI 把需求、范围、验收标准聊清楚 | `discussion` | 人 + 主控对话 |
| 2. 计划待确认 | AI 给出步骤清单与验收点；可改可批，小改动可一键「直接开干」 | `todo`（`planning`：生成计划与等待批准的部分） | 主控生成 → 人批准（可配置自动批准） |
| 3. 开发中 | 按计划逐项实现，实时显示第 n/m 步与当前动作 | `execution`（原 `todo` 的待执行部分并入） | 自动 |
| 4. 验证中 | 自动跑测试、静态检查与独立评审；不通过自动退回修复并限次 | `review` + `testing` | 自动 |
| 5. 待你验收 → 已交付 | 给出变更、测试结果、风险与成本；人接受后归档；可「继续修改 / 打回重做」 | `done` 拆成「待验收」与「已交付」；`cancelled` 作废状态单独显示 | 人 |

要点：
- **「待测试」不再是人去点一下的关卡**，而是验证 Agent 自动进入的步骤；不通过时带原因退回，超过次数才升级给人。
- **「已完成」改名为「待你验收」**；只有人点了「接受并归档」才进入「已交付」。这既符合 Copilot/Codex/gh-aw 的交付默认，也让「完成」可信。
- 看板列直接等于上面 5 个状态（+ 已取消），不再存在「人工标签」与「工作流状态」两套语义。

### 3.3 角色模型：一个前台主控 + 按需专家

- **前台只有一个名字**：主控工程师（现 `builtin-assistant`）。用户与它对话、看它汇报，不需要知道有 9 个角色。
- **默认团队**内置：主控 + 评审/测试 + 安全审查（需要时）+ 调研（只读）。用户不用勾选角色池。
- **写操作单线程**：代码修改由主控（或主控派给单个实现者）串行完成，避免 `kind=step` 子会话各自在独立 worktree 里做隐含决策后再冲突。
- **并行只给「只读、可独立、用完即弃」的工作**：搜索代码库、跑互不依赖的测试、调研资料。
- **独立评审者保留干净上下文**：评审只看 diff、需求与验收点、测试结果，不看实现过程；退回首轮意见回传主控；安全审查同理。
- **高级模式保留现状**：角色池、阶段负责 Agent、总控选择、自定义子代理仍可在高级/模板里配置，供平台型用户使用。

### 3.4 自主与权限：默认往前跑，例外才停

**默认自动**：
- 读文件、搜索、分析 → 自动
- 修改工作区文件（隔离 worktree 内可回滚） → 自动
- 运行测试、lint、类型检查、构建 → 自动
- 修复自己造成的测试失败（受 `maxAttempts` 限制） → 自动

**需要人批准（统一审批卡）**：
- `git push`、合并到基线/主干、发布/部署
- 删除数据、改 CI/CD 或生产配置、访问密钥/敏感信息
- 对外发请求、改超出绑定工作区的内容、调用会产生费用的外部服务
- 超出预算/步数/时长上限

**需要人介入（收件箱里的「待你处理」）**：
- 计划待确认（可关，或对低风险任务自动通过并告知）
- 规格含糊或有歧义、需要补充业务信息
- 同一错误连续失败 N 次 / 验证退回超过上限
- 预计成本或时长超阈值
- 规则冲突、需要新权限

**审批卡五要素**（借鉴 Claude Code 权限卡片）：① 谁在请求、关联哪一步；② 一句人话 + 可折叠的原始命令/目标路径；③ 为什么；④ 影响类别与是否可逆；⑤ 按作用域按钮：本次允许 / 本会话允许此类（展示将保存的规则）/ 拒绝并说明原因 / 停止任务。拒绝理由要回传给主控，让它调整后再来。

**全局控制**：顶栏常驻「暂停全部 / 恢复」；设置里能改全局自主策略（如「测试失败自动重试 2 次」「超 ¥X 先问我」）。

### 3.5 任务主页：一个页面回答全部问题

```
┌──────────────────────────────────────────────────────────────────────┐
│ 订单导出支持 CSV 与 Excel                        [待你验收]   ⋯      │
│ 工作区 › shop-web › fix/order-export · 本次运行 18:42 → 19:10        │
├──────────────────────────────────────────────────────────────────────┤
│ ⚠ 需要你：验收本次变更（3 个文件，测试全部通过，未改数据库）         │
│   [ 查看改动 ]  [ 接受并归档 ]  [ 继续修改 ]  [ 打回重做 ]            │
├──────────────────────────────────────────────────────────────────────┤
│ ①需求与计划 ──● ②开发中 ──● ③验证中 ──● ④待你验收 ──○ ⑤已交付       │
│                                                                      │
│ 此刻：测试已全部通过，评审无阻塞意见（已用时 28 分）                 │
│                                                                      │
│ 计划（5/5）                                           [编辑] [评论]   │
│  ✅ 1. 梳理导出入口与数据模型                    主控 · 3 个文件      │
│  ✅ 2. 实现 CSV 导出与字段转义                   主控 · diff 14 行    │
│  ✅ 3. 实现 Excel 导出                          主控 · diff 22 行    │
│  ✅ 4. 补单元测试并运行                          主控 · 12 passed    │
│  ✅ 5. 独立评审与安全复查                        评审 · 0 阻塞        │
│                                                                      │
│ 验证证据：  单测 12/12 ✅   lint ✅   构建 ✅   评审 0 阻塞           │
│ 已知风险：  Excel 仅支持 .xlsx；大文件（>5 万行）未压测               │
│ 改动文件：  src/export/csv.ts · xlsx.ts · tests/export.test.ts       │
│ 耗时/成本： 28 分 · ¥0.42                      [查看完整过程 ▾]      │
└──────────────────────────────────────────────────────────────────────┘
```

设计规则（对应 [03-ux-patterns.md](notes/03-ux-patterns.md) 的清单）：
- **首屏只放三件事**：状态头（一句话 + 是否等你）、计划步骤、证据摘要。原始日志、工具调用、reasoning 默认折叠，放在「过程」里。
- **进度用「第 n/m 步 + 当前动作（activeForm）」**，不用虚假百分比；还没计划时写「正在分析需求」，不显示 `0/0`。
- **步骤即关系**：每个步骤后面用小芯片挂上执行者（主控 / 评审 / 测试）与其会话；点芯片打开该步骤的会话抽屉。「谁在干什么、依赖谁、产出在哪」不用看大图。
- **关系用面包屑**：`工作区 › 仓库 · worktree/分支 › 任务 › 本次运行`，节点可点；溢出菜单里「查看关系」再弹简图，满足想看图的人。
- **改动与验证独立成区**（类似 PR 的 Files changed / Checks）：文件树 + diff、通过/失败数、耗时、可折叠日志、未覆盖项。
- **不重跑已完成的上游**：重试按钮写明范围；失败卡只给四件事——在哪失败、错误摘要、保留了哪些成果、下一步（重试此步 / 带说明重试 / 查看日志 / 回滚到检查点）。
- **运行中控制条**：常驻「追加指令」（注明当前步骤结束后生效）与「停止任务」（说明保留成果、进入已停止而非失败）；Pause 是给系统/审批用的，不再暴露给用户当复杂概念。

### 3.6 全局「待你处理」收件箱

- 侧边栏固定入口，带未处理计数；顶栏铃铛同步。
- 只收「真正需要人」的事项，按优先级分四组：**待确认计划 / 待批准动作 / 待验收 / 失败待处理**。
- 每行：任务名 + 一句话原因 + 已等待时长 + 主按钮（查看 / 批准 / 拒绝 / 重试 / 验收）；处理后自动移到「已处理」。
- 同一任务的多个待办合并成一行；低风险事项可批量处理。
- 桌面通知/声音可选，默认只在「必须你处理」时提醒一次，不刷屏。

### 3.7 对话页、看板、任务主页的新分工

| 页面 | 2.0 现状 | 2.1 定位 |
|---|---|---|
| 对话（首页） | 工作区树 + 普通会话/任务会话/步骤子会话混排 | **委托入口**：在哪个工作区说话，AI 判断是否开发任务；是则出现「开始开发」按钮，建任务后对话不跳走；默认只列「对话」与「任务」两类，**步骤子会话不再出现在目录里** |
| 看板 | 主入口，配置复杂，拖拽即控制 | **团队总览（可选）**：每卡只有三信号——当前阶段、进度（步骤 n/m 或当前动作）、是否等你；点开进任务主页。看板配置/阶段/角色池/预算全部收进「设置 → 高级 / 模板」 |
| 任务主页 | 抽屉 + 工作流面板 4 tab | **单一事实视图**（见 3.5） |
| Agent 页 | 9 个角色 + 技能/MCP 配置 | 保留在设置 → 模型与 Agent → Agent：自定义专家、模型、技能、MCP；新用户默认不需要来 |

### 3.8 第一次使用的新旅程（目标）

```
打开 StarUp → 对话页选一个工作区 → 输入「给订单列表加导出 Excel」→ 发消息
→ AI 复述目标与验收标准（3 条）→ 用户点「开始开发」
→ 30 秒后任务卡出现：「正在分析代码 · 第 0/5 步」→ 计划生成，可改，点「批准并执行」
→ 去忙别的；看板/收件箱里只有「待你验收」时才亮起
→ 打开任务主页看改动与测试 → 「接受并归档」或「继续修改」
```

全程用户没有打开过看板配置、没有选过 Agent、没有碰过预算和 worktree。

---

## 4. 改造清单（对应现有代码，按优先级）

### P0：一周内可做、立刻降低困惑

| # | 改造 | 涉及位置 | 验收标准 |
|---|---|---|---|
| P0-1 | **修复状态语义矛盾**：运行中禁用状态拖拽，或拖拽前明确提示「将停止当前 AI 执行并暂停流程」；把 `TaskDrawer.tsx:445` 的 title 改成真实后果 | `web/src/components/tasks/TaskDrawer.tsx:445`、`TaskDrawer.tsx:55`、`BoardPage.tsx` 拖拽 | 运行中拖动有确认/禁用；文案与 `handleManualStageChanged` 行为一致；HAI G16 |
| P0-2 | **默认自动流转**：默认看板 `autoFlow=true`；`review` 阶段 `autoAdvance=true`（由验证 Agent 自动判过/退回）；`discussion` 由「用户点开始开发」这一显式动作推进 | `src/web/boards.ts:26-107` | 新任务在用户确认计划后无需再点「继续/确认通过」即可跑到「待你验收」；已有看板不强制迁移，提供「恢复推荐设置」 |
| P0-3 | **看板卡片三信号**：阶段、进度（第 n/m 步或当前动作）、等待你徽标；去掉其余噪声 | `web/src/pages/BoardPage.tsx`、任务卡组件 | 卡片可一眼看出「在干嘛、到哪、要不要我」，无需进抽屉 |
| P0-4 | **PauseKind → 人话五类**：等你决定 / 需要补充信息 / 验证未通过 / 轮次或预算用完 / 系统中断；每类配 1 个主按钮 + 1 个次按钮 | 新建 `web/src/lib/taskStatusText.ts`；用于任务抽屉、`WorkflowPanel.tsx`、看板 | 界面上不再出现 `gate`、`review_failed`、`budget` 等内部词；8 种原因全部有映射 |
| P0-5 | **高级选项默认折叠**：新建任务只保留「做什么 + 在哪个工作区」，看板/Agent/Git 模式/自动流转折进「更多选项」；默认值随当前工作区继承 | `BoardPage.tsx` 新建任务表单、`TaskDrawer.tsx` | 新建一个自动开发任务 ≤ 3 个必填项、≤ 2 次点击 |
| P0-6 | **步骤子会话移出对话目录**：对话页仅列 chat/task 会话；`kind=step` 只从任务主页的步骤进入 | `ChatPage.tsx` 列表分组/过滤 | 对话目录不再出现「任务」徽标混排的步骤会话；从步骤芯片可打开同一会话 |

### P1：2–4 周，做出「单一任务主页 + 收件箱」

| # | 改造 | 说明 / 涉及位置 | 验收标准 |
|---|---|---|---|
| P1-1 | **任务主页重构** | 把 `WorkflowPanel.tsx` 的 4 个 tab 重排为：概览（此刻 + 计划 + 需要你）/ 过程（折叠时间线，支持按类型筛选）/ 改动（diff）/ 验证（测试与评审）/ 产出物；顶部状态头 + 阶段条 + 面包屑 | 90% 的日常查看只在「概览」完成；任意时刻能回答 3.5 的四问 |
| P1-2 | **计划逐条可编辑 + 版本** | `submit_plan` 产物渲染为可编辑清单；支持改标题/说明/顺序/验收点、整份 Markdown 编辑、评论；批准后成只读基线；`RunWorkflowTurnFn` 复用；修改后的计划版本存库（`task_plans` 增 `version`/`approvedAt`） | 用户可在不重新生成整份计划的情况下改 1 条并批准；改动有 diff |
| P1-3 | **「此刻」摘要头** | 由 `plan.steps` 当前 `running` 步 + `watchdog` 事件生成 activeForm 一句话、开始时间、最后事件时间；超过阈值无事件显示「已 N 分钟无新动态」 | 运行中的任务卡与详情头始终有一句人话；无事件超时有明确提示 |
| P1-4 | **全局收件箱** | 新增 `InboxDrawer`/页面 + 侧边栏计数；从 workflow 视图派生四类待办（待确认计划、待批准动作、待验收、失败待处理）；处理动作复用现有 workflow action 与审批 API；先做本地派生，不必新表 | 所有需要人的事项都在一处；清零后侧边栏无红点；处理完有「已处理」记录 |
| P1-5 | **验收态与验收摘要** | `done` 的语义改为「待验收」；任务主页给出变更文件、测试/检查结果、已知风险、耗时与 token/费用；按钮「接受并归档 / 继续修改 / 打回重做」；接受后才置「已交付」；不自动提交、不自动合并 | 没有人工接受不会出现「已交付」；验收摘要字段完整，缺失时显示「未验证」而非默认通过 |
| P1-6 | **运行中追加指令** | 执行会话下加 steering 输入；注明「当前步骤结束后生效」；走现有 `runWorkflowTurn` 续写，不改当前工具调用 | 运行中可追加要求且不重启任务；消息进入对应步骤时间线 |
| P1-7 | **失败卡与停止语义** | 失败卡四件事（位置/错误/保留成果/下一步）；「停止」后状态为「已停止」并保留已产出改动，可恢复；重试按钮标明范围 | 失败后用户不需要读日志就知道下一步；停止不被标成失败 |
| P1-8 | **关系面包屑 + 按需简图** | 顶部 `工作区 › 仓库·worktree/分支 › 任务 › 本次运行`；步骤芯片挂子会话；溢出菜单「查看关系」用现有 sessions/worktrees/artifacts 关系画只读图 | 主界面不出现依赖大图；任意节点可跳转 |

### P2：1–2 个月，结构性简化

| # | 改造 | 说明 |
|---|---|---|
| P2-1 | **对话即开工** | 对话中主控可调用一个「创建任务」工具（或由界面按钮触发）：从对话提取目标 + 验收标准，继承当前工作区，使用默认看板/团队，按设置决定是否自动批准计划。创建后原会话保留为任务主会话。 |
| P2-2 | **默认角色收敛** | 新看板默认只展示主控 + 验证者；内置 QA/安全角色作为主控的只读专家工具调用；角色池/阶段负责 Agent 收进高级模板。建议给现有 `Board.agentIds`/`Stage.agentId` 保留兼容，默认值由「全部 9 个角色」改为最小集合。 |
| P2-3 | **动作级权限策略** | 用一份 `autonomy policy` 取代散落的开关：按工具/命令/路径分类（读/写/执行/联网/发布/密钥/删除）设「自动 / 询问 / 禁止」；审批记录写入 `task_events`。默认见 3.4。 |
| P2-4 | **统一任务事件流** | 新增 `task_events`（id、taskId、parentId、type、actor、title、status、startedAt、endedAt、summary、artifactIds、usage、logRef）；消息、工具调用、审批、run、子会话由同一事件投影出时间线/运行树/收件箱/进度。先只投影已有数据，不改现有写路径。 |
| P2-5 | **阶段模型收敛** | 存储层可保留 7 种 `StageKind` 兼容旧看板，但新看板与界面只暴露 5 个可见状态（3.2 表）：原 `todo` 的规划部分归入「计划待确认」、执行部分并入「开发中」，`review`+`testing` 合并为「验证中」，`done` 拆为「待你验收 / 已交付」。 |
| P2-6 | **单线程主控调度** | 默认 `execution` 由主控串行实现或只派生一个实现者；验证阶段并行派生只读评审/测试。移除「默认每步一个独立 worktree 子会话」的硬编码，按需启用隔离。 |

### P3：用数据决定下一步删什么

上线后持续跟踪并公示（这些也是评估产品是否真的变好的唯一标准）：

- 北极星：**无人工干预的一次验收通过率**；每任务人工介入次数与总耗时。
- 信任：虚假完成率（自报完成但验收不通过）、回滚/打回率、审批真正拦下问题的比例、用户对同一任务的重复追问次数。
- 效率：首任务从打开到开工的耗时与点击数、新建任务必填项数、任务平均时长与成本。
- 配置：每月修改看板/阶段/角色池/预算的用户占比与配置项使用率——使用率接近零的高级项直接默认隐藏或删除。

建议每个版本做一次「删减评审」，默认值由数据决定，不靠惯性保留。

---

## 5. 路线图与取舍

| 阶段 | 主题 | 关键交付 | 建议指标 | 粗估 |
|---|---|---|---|---|
| 0（P0） | 止血与收口 | 语义修复、默认自动、三信号卡片、人话暂停原因、高级折叠、子会话移出目录 | 新任务必填项 ≤3；运行中拖拽零歧义；进入收件箱的项 100% 有主按钮 | ~1 周 |
| 1（P1） | 单一任务主页 + 收件箱 | 概览/过程/改动/验证/产出物、可编辑计划、验收态、steer、失败卡、面包屑 | 日常查看 90% 在概览完成；需你事项不遗漏；验收前不自动完成 | 2–4 周 |
| 2（P2） | 对话即开工与结构简化 | 对话建任务、默认角色收敛、动作级权限、统一事件、5 状态、单线程主控 | 首次使用 5 分钟内跑通首个任务；人工干预次数下降；一次通过率上升 | 1–2 个月 |
| 3（P3） | 数据驱动删减 | 遥测与月度删减评审 | 高级配置使用率；虚假完成率降到可接受水平 | 持续 |

### 先做哪三件事（如果只能做三件）

1. **把「开始开发」搬进对话 + 默认自动流转**（解决入口错位与默认关闭）。
2. **看板卡片三信号 + 任务主页「此刻」一句话 + 「需要你」收件箱**（解决进度与关系不直观）。
3. **把 8 种 pauseKind 翻成人话、状态拖拽文案改真实、验证结果挂到步骤上**（解决信任与困惑）。

### 风险与反面清单

- **不是功能越少越好**：GitLab Flows、Factory、gh-aw 都保留了复杂编排，只是放在平台管理员/高级入口。StarUp 的多 Agent、预算、worktree 隔离是资产，应保留为能力，而不是默认界面。
- **自动推进的前提是护栏**：隔离 worktree、测试门禁、动作级权限、预算熔断、可回滚缺一不可；否则自动 = 失控。
- **不要把所有打断都消灭，也不要处处审批**：61% 的批准未细看、63% 的监督耗神说明「审批数量」不是安全度；高风险动作必须停，低风险动作合并成摘要。
- **「可编辑计划提升监督效果」目前只有间接证据**（SAT 与需求增补实验），没有直接因果研究；建议做成可回退的默认路径并用 A/B 验证，不当作既定真理。
- **多 Agent 端到端时延/成本的统一对照，本轮未查到可靠数据**；Cognition 与 Anthropic 的 review 收益/折叠建议来自各自实践文章，落实时要用品内数据复核。
- **反面模式**：把 Job 依赖图当主视图；每步一个审批弹窗；保留手工阶段编排作为唯一入口；用虚假百分比显示进度；步骤子会话与普通对话混排；让 9 个角色同时出现在新用户首屏。

---

## 6. 证据边界

- 本轮可查证的产品细节以官方文档为准；商业产品未公开部分标注「未查证」。星标与活跃度为 2026-12-21 查询结果。
- 论文数字来自摘要与论文正文；部分 2026 年预印本/会议论文尚未经历长期复现，应以 StarUp 自己的指标做验证。
- 出版社页面因 403/超时无法直连的 SAT、部分微软指南细节，依据官方页面、摘要与后续引用转述；详见各笔记的「未查证」小节。
- 这是调研建议，**未改动任何产品代码**；实施前建议先在 StarUp 上做 5 名目标用户的首任务可用性测试（基线：开工所需点击数/时长、是否知道下一步）。调研产生的临时文件仅在 `research/` 下。

---

## 参考来源

**产品与官方文档**
- GitHub Copilot coding agent：<https://docs.github.com/en/copilot/how-tos/copilot-on-github/use-copilot-agents/kick-off-a-task>；会话管理 <https://docs.github.com/en/copilot/how-tos/copilot-on-github/use-copilot-agents/manage-and-track-agents>；Agent HQ Mission Control <https://github.blog/ai-and-ml/github-copilot/how-to-orchestrate-agents-using-mission-control/>；与调研笔记 <https://docs.github.com/en/copilot/concepts/agent-capabilities/choosing-and-delegating-agent-work/agent-management>
- OpenAI Codex Cloud：<https://help.openai.com/en/articles/20001545-using-codex-cloud>；CLI 仓库 <https://github.com/openai/codex>
- Google Jules 计划审阅：<https://jules.google/docs/review-plan/>
- Devin 计划与子 Devin：<https://docs.devin.ai/work-with-devin/advanced-capabilities>；<https://docs.devin.ai/work-with-devin/devin-session-tools>
- Cursor Plan Mode / Subagents / Cloud API：<https://cursor.com/docs/agent/plan-mode>；<https://cursor.com/docs/subagents>；<https://cursor.com/docs/cloud-agent/api/endpoints>；<https://docs.cursor.com/bugbot>
- Claude Code 权限、子代理、任务跟踪：<https://code.claude.com/docs/en/permission-modes>；<https://code.claude.com/docs/en/sub-agents>；<https://code.claude.com/docs/en/agent-sdk/todo-tracking>
- Sourcegraph Amp：<https://ampcode.com/docs/markdown/spaces>；<https://ampcode.com/docs/tools>
- GitHub Agentic Workflows：<https://github.com/github/gh-aw>；FAQ <https://github.com/github/gh-aw/blob/9b396ac87ef055de5a98a9b527b04cc1120508a1/docs/src/content/docs/reference/faq.md>
- GitHub Spec Kit：<https://github.com/github/spec-kit>；OpenSpec：<https://openspec.dev/docs/cli>；Kiro Specs：<https://kiro.dev/docs/specs/>
- Linear：<https://linear.app/docs/agents-in-linear>；<https://linear.app/docs/inbox>；<https://linear.app/developers/agent-best-practices>；Jira：<https://support.atlassian.com/jira-software-cloud/docs/generate-code-from-a-work-item-in-jira/>
- GitHub Actions 部署审批：<https://docs.github.com/en/actions/how-tos/deploy/configure-and-manage-deployments/review-deployments>
- LangSmith / Langfuse / AgentOps / OpenTelemetry GenAI：见 [03-ux-patterns.md](notes/03-ux-patterns.md) §1.5

**论文、行业报告与标准**
- Xia 等，Agentless，arXiv:2407.01489：<https://arxiv.org/abs/2407.01489>
- Cemri 等，Why Do Multi-Agent LLM Systems Fail?（MAST），arXiv:2503.13657：<https://arxiv.org/abs/2503.13657>
- Deng 等，SWE-Bench Pro，arXiv:2509.16941：<https://arxiv.org/abs/2509.16941>
- Tang 等，EMNLP 2026：<https://aclanthology.org/2026.emnlp-main.1011/>
- Wu 等，arXiv:2611.10058：<https://arxiv.org/abs/2611.10058>；Vipparti 等，NeurIPS 2026 Workshop：<https://neurips.cc/virtual/2026/loc/sydney/172948>；Ye 等，NeurIPS 2026：<https://arxiv.org/abs/2606.05647>
- Kumar 等，ASE 2025：<https://doi.org/10.1109/ASE63991.2025.00043>；Huang 等，ICLR 2024：<https://arxiv.org/abs/2310.01798>
- Chen 等，SAT：<https://doi.org/10.1080/1463922X.2017.1315750>；Amershi 等，HAI Guidelines，CHI 2019：<https://doi.org/10.1145/3290605.3300233>（官方页 <https://www.microsoft.com/en-us/haxtoolkit/ai-guidelines/>）；Google PAIR：<https://pair.withgoogle.com/guidebook/>
- Horvitz，CHI 1999：<https://doi.org/10.1145/302979.303030>；Parasuraman & Riley 1997：<https://doi.org/10.1518/001872097778543886>；Lee & See 2004：<https://doi.org/10.1518/hfes.46.1.50_30392>；Mark 等，CHI 2008：<https://doi.org/10.1145/1357054.1357072>
- OWASP LLM06:2025：<https://genai.owasp.org/llmrisk/llm062025-excessive-agency/>；ASI02：<https://genai.owasp.org/agentic-applications-2026/asi02-tool-misuse-and-exploitation/>；ASI08：<https://genai.owasp.org/agentic-applications-2026/asi08-cascading-failures/>；NIST AI 600-1：<https://www.nist.gov/publications/artificial-intelligence-risk-management-framework-generative-artificial-intelligence>
- Anthropic Institute，Evidence from scaling agents at Anthropic：<https://www.anthropic.com/institute/scaling-agents>
- Cognition，Don't Build Multi-Agents：<https://cognition.com/blog/dont-build-multi-agents>；Multi-Agents: What's Actually Working：<https://cognition.com/blog/multi-agents-working>
- Claude/Anthropic，Building agents: when to fold subagents into your main agent loop：<https://claude.com/resources/articles/building-agents-when-to-fold-subagents-into-your-main-agent-loop>；Building effective agents：<https://www.anthropic.com/engineering/building-effective-agents>
- Lin 等，CodeRabbit 审查观察研究，arXiv:2607.03316：<https://arxiv.org/abs/2607.03316>
- OpenAI，Why we no longer evaluate SWE-bench Verified：<https://openai.com/index/why-we-no-longer-evaluate-swe-bench-verified/>

> 更完整的产品细节、论文数据与逐条设计清单见同目录 `notes/01-oss-products.md`、`notes/02-papers.md`、`notes/03-ux-patterns.md`。
