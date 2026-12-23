# StarUp 下阶段开源竞品调研：AI 编程与 Agent 工作台（2026-12）

> 调研日期：2026-12-23（Asia/Shanghai）。范围：主流开源 AI 编程 / Agent 工作台的公开文档、源码行为、发布说明与 GitHub 公开数据。目标：找出对 StarUp 而言「价值高、实现成本可控、风险可管理」的下阶段能力，以及应当避免的常见设计。
>
> 本文所有外部事实均来自调研日可访问的公开材料；GitHub star / 活跃度只是关注度指标，不等于用户满意度。StarUp 结论来自对当前工作区源码的只读检查，未改动任何产品代码。

---

## 0. 执行摘要

StarUp 在「受控交付」上其实已经有一组很强的组合：**计划确认 → 分步执行 → 独立验收会话 → 只读硬拒绝 → 自动检查点 → 用量账本**。与本次调研的大多数开源编程 Agent 相比，StarUp 在验收门禁、回滚和审计上更完整；下一代最值得补的不是再多接 100 个模型或再造一个内置浏览器，而是把**自治的成本边界、模型分工和并行隔离**做扎实。

最值得投入的 5 件事，按优先级：

1. **P0｜任务/子任务成本与时长预算护栏**：StarUp 已记录每次请求的 tokens / cost，但暂停条件只有 `maxRuns`（运行次数）。补上 `maxCostUsd`、`maxTokens`、`maxWallMinutes`，阈值预警、超限自动检查点并暂停。这是思考的「刹车」，也是夜班/无人值守的前置条件。
2. **P0（先改文案）→ P1（可选并行）｜让计划的并行承诺与执行器一致**：规划提示词写着「无依赖的步骤可以并行」，但 Web 编排器实际只取排序后的第一个就绪步骤 `ready[0]` 串行等待。短期立即修正文案/UI；中期只对只读步骤或隔离 worktree 的步骤开放可选的并发（默认仍为 1）。
3. **P1｜显式子代理委托（先只读研究/评审）**：复用现有 runner，新增同步阻塞默认的子代理调用；带并发上限、轮次/超时上限、预算继承与取消传播，并复用主运行时的成本归集。不要另起一套进程内/CLI 子代理架构。
4. **P1｜成本导向的模型分工**：StarUp 已有 `session > agent > global` 的模型解析和 63+ 供应商预设，底子很好。下一步是在**步骤/子代理级**允许覆盖，并提供「规划/评审用强推理模型、例行执行用便宜模型」的可解释预设，同时在卡片上显示生效模型与已耗成本。
5. **P1（低代码、高体验）｜以 MCP 方式接入浏览器验收证据**：不自研浏览器引擎；用 Playwright MCP / 外部采集器把截图、控制台错误、网络失败、trace 作为验收产物挂进验收单，让 Review Agent 有真证据可看。

另外两项低风险增强：**夜间/无头模式的权限卫生**（需要人工批准的 `ask` 动作应显式拒绝或快速失败，不能无人应答永久挂起）与**按步骤/Agent/模型的成本归因和一键脱敏导出**。真正的确定性回放（录制并重放每个模型/工具调用）成本高、收益有限，不建议在下一阶段投入。

---

## 1. 方法与证据边界

- **一手优先**：官方文档页面（已实际抓取全文/相关段落）、GitHub Pull Request / Release / CHANGELOG 原文、GitHub 仓库 API（star、license、archived、最近 push 时间）、StarUp 当前源码。
- **证据分级**：正文中 `[S#]` 可在第 8 节找到 URL；GitHub issue 是用户自述的个案，用于说明「真实痛点模式」，不当作普遍发生率；star 数仅作关注度参考。
- **访问限制**：
  - `kilo.ai/docs/...` 文档站本次直连超时/未能稳定取得正文，因此 Kilo Code 的结论只采信其 GitHub 仓库 README / Releases API（一手）。其更细的 Agent Manager、并行编排等说法本次**未独立核实**，矩阵中标为「？」。
  - Roo Code 文档站检索时发生重定向且未完整抓取；本报告改以 GitHub Release `v3.48.0` 正文、`CHANGELOG.md` 与仓库 API 为准。
  - GitHub Issues API 不带认证时返回 403；带本机凭据后核验了 issue 标题、状态、创建时间与正文片段。
  - 部分国际站点访问速度不稳定；所有「未核实」均显式注明，未用推测填充。
- **StarUp 审计范围**：主要检查了 `src/web/orchestrator.ts`（步骤调度、验收阶段、检查点调用）、`src/web/policy.ts`（权限分类与硬拒绝）、`src/web/runner.ts`（模型解析、审批）、`src/web/tools.ts`（内置工具清单）、`src/web/usage.ts` / `store.ts` 的成本字段、`src/web/skills.ts` / `memory.ts` / `checkpoints.ts`。未运行产品测试，不据此推断运行时缺陷。

### 1.1 GitHub 公开数据快照（2026-12-23，GitHub REST API）

| 项目 | 仓库 | License | Stars | Open issues（含 PR） | 最近 push | 存量状态 |
|---|---|---|---:|---:|---|---|
| OpenHands | `OpenHands/OpenHands` | MIT | 96,164 | 1,490 | 2026-12-23 | 活跃 |
| Aider | `Aider-AI/aider` | Apache-2.0 | 50,572 | 2,075 | 2026-05-22 | 活跃度明显低于其他样本；不能仅据此断言停止维护 |
| Cline | `cline/cline` | Apache-2.0 | 72,311 | 1,932 | 2026-12-21 | 活跃（Releases API 最新 v4.1.30，2026-12-16） |
| Roo Code | `RooCodeInc/Roo-Code` | Apache-2.0 | 24,219 | 1,024 | 2026-05-15 | 仓库 `archived=true`；CHANGELOG 3.53.0 提到原团队转向 Roomote、社区接手官方交接 |
| Continue | `continuedev/continue` | Apache-2.0 | 36,721 | 900 | 2026-12-20 | 活跃 |
| goose | `aaif-goose/goose` | Apache-2.0 | 58,095 | 643 | 2026-12-23 | 活跃，已归入 Agentic AI Foundation / Linux Foundation |
| OpenCode | `anomalyco/opencode` | MIT | 235,445 | 4,693 | 2026-12-23 | 活跃（最新 v2.6.7，2026-12-22） |
| Kilo Code | `Kilo-Org/kilocode` | MIT | 28,382 | 1,216 | 2026-12-23 | 活跃（最新 v7.11.2，2026-12-22） |
| Zed | `zed-industries/zed` | NOASSERTION（混合许可） | 97,450 | 2,866 | 2026-12-23 | 活跃 |
| **StarUp** | 本地仓库，未查 GitHub 统计 | — | — | — | — | 2.4.x；本报告仅做能力对照 |

> 解读 caution：star 主要反映历史积累与关注度，不反映留存、满意度或代码质量；Roo Code 的归档说明高 star 也不保证项目治理连续性。GitHub 「open issues」含大量 PR 与技术债，只能作粗略比较。

---

## 2. 九个产品定位与横向对比

### 2.1 定位一句话

- **OpenHands**：平台化开源通用软件工程 Agent；SDK 提供任务委派、动态工作流、OTel 可观测性与按部署选择的运行时隔离 [S16][S17][S18][S20]。
- **Aider**：终端里的 Git 原生结对程序员，用 architect/editor 双模型与自动 lint/test 把「改代码—验证—提交」压进一个紧凑循环 [S11][S12]。
- **Cline**：IDE/CLI/Desktop 多入口的编码 Agent；2026-02 将子代理从遗留 CLI 进程模式重构为进程内 `use_subagents`，2026 年还出现隔离 worktree 的 Kanban 研究预览 [S13][S21][S22]。
- **Roo Code**：曾以可定制模式、子任务树与内置浏览器著称；3.48.0 一次性移除内置浏览器、内置技能机制和文件式系统提示覆盖，随后项目进入社区交接与归档，是「功能膨胀—收缩—治理风险」的典型样本 [S14][S15]。
- **Continue**：可配置、可自托管的 IDE + CLI Agent；强调允许/询问/排除、只读 Plan、持久化权限规则与 headless 模式 [S9][S10][S25]。
- **goose**：通用 Agent 运行时 + 桌面/CLI；以 MCP 扩展一切、Recipe/Subrecipe 与子代理见长，并提供可复用 Rust 组件 oi-kit 与 ACP 后端定位 [S19]。
- **OpenCode**：多入口开源编码 Agent，代理/权限/工具/桌面浏览器自动化都很强；但 2.3.x 强制后台子代理、默认不设步数/时间/成本上限引发了明确的真实用户反弹 [S1][S2][S3][S4][S5][S6]。
- **Kilo Code**：覆盖 VS Code / JetBrains / CLI 的模型超市型 Agent，README 强调 500+ 模型、任务中途切模型、按供应商原价零加价 [S23]；本次仅核实到这一层。
- **Zed**：高性能编辑器 + 原生 Agent/外部 ACP Agent；把并行线程与 Git worktree 做成产品级一等公民，并以 OS 级 Sandbox 作为终端/fetch 工具的强制边界，同时公开承认沙箱覆盖有缺口 [S7][S8]。

### 2.2 七维横评（a 模型/成本，b 计划/审查/验证，c 并行/子代理，d 记忆/规则/技能）

图例：✓ 有较明确一手证据；◐ 部分具备/有条件/能力存在但未形成闭环；— 本次一手材料未见（不等于绝对没有）；？ 本次未核实。

| 项目 | (a) 按 Agent/子任务选模型与成本控制 | (b) 计划 / 执行 / 审查验证分离 | (c) 并行 worktree / 子代理 | (d) 记忆 / 规则 / 技能 |
|---|---|---|---|---|
| **OpenHands** | ◐ SDK TaskToolSet / WorkflowToolSet 可为子代理配置 LLM；未核实默认成本熔断 | ◐ 有审批 Hook、运行时安全分析；强制独立验收链未见一手证据 | ✓ TaskToolSet 委派；WorkflowToolSet `wf.map_agents` 并发 fan-out + reduce；[S16][S17] | ◐ SDK 有上下文 Skill、Hook、Agent 配置；深度未全部核实 |
| **Aider** | ✓ architect 主模型 + editor 模型；官方明言两次请求、更慢、更贵 | ◐ architect/editor 提案→编辑；自动 lint、`/test` 失败回喂修复；无独立 Reviewer 会话 | — 单终端结对循环；未见原生多子代理/隔离 worktree | ◐ 有 ask/code/architect/help 四种聊天模式；独立技能体系未核实 |
| **Cline** | ✓ 子代理 tool calls/tokens/cost 逐行可见并汇总到任务级；[S13] | ◐ Plan/Act、显式审批、检查点；验证主要依赖工具回读与测试 | ✓ `use_subagents` 一次审批最多 5 个并行、实时进度、可取消；Kanban 每卡片独立 worktree + diff 审查（研究预览）[S13][S22] | ◐ 子代理工具白名单含 `use_skill`；不是本次重点 |
| **Roo Code** | ◐ 3.48 加 API 配置锁定跨模式生效；无按子任务动态路由证据 | ◐ 自定义模式、嵌套子任务与检查点；无强制独立验收 | ◐ 递归子任务树；并发委派多次因共享状态发生竞态修复（3.48）；无每子代理 worktree 证据 | ◐ 3.48 移除内置技能机制，3.51 又加技能 slash 命令；技能机制反复，集成成本高 |
| **Continue** | ◐ 模型角色（chat 模型在未单设 edit/apply 时兼任）；CLI `--model` 覆盖；[S25] | ◐ Plan（`--readonly`）/auto、工具审批与权限优先序（mode > flags > personal > default）；[S10] | — 本次材料未见并发子代理/worktree；支持 MCP/可复用 Agent 配置 | ◐ `--rule`、规则/MCP/Agent 配置；技能未在一手页面确认 |
| **goose** | ✓ 子代理可用 `GOOSE_SUBAGENT_MODEL/PROVIDER` 或 recipe settings 覆盖；max turns / timeout 可设；[S19] | ◐ Research→Plan→Implement 教程、Recipe 可做审查；无强制只读验收角色 | ✓ 默认最多 5 个并行子代理；默认 5 分钟超时、1000 turns 上限；禁止递归再 spawn 与控制面扩展 [S19][S20] | ✓ goosehints、持久指令、Agent Skills、Recipes/Subrecipes、Memory MCP 扩展 |
| **OpenCode** | ✓ 每个 Agent 可配 provider/model/variant/steps；但默认主/子代理无 step/墙钟/成本上限（issue #64733）；[S1][S4] | ◐ Build/Plan 代理，Plan 由权限限制不可编辑项目文件；无强制独立 Reviewer | ✓ 后台子代理、默认嵌套深度 1、`worktree_create/list/remove` 工具；强制后台导致父会话被唤醒、上下文污染与并发放大投诉；[S3][S5][S6] | ✓ Markdown Agent 配置、skills 工具、按子代理的权限规则；[S1][S2] |
| **Zed** | ◐ 每个线程独立 Agent/上下文/模型配置；外部 ACP Agent 能力各异；未核实成本护栏 | ◐ 并行线程 + diff 审查 + 人工 Git 合并；无强制计划审批/独立验收角色 | ✓ 多线程独立 worktree，可从 detached HEAD 建分支、归档恢复工作树、人工 review diff 后合并；[S7] | ？ 本次一手页面未核实规则/技能体系 |
| **Kilo Code** | ✓ README：500+ 模型、任务中途切换、供应商原价零加价；成本上限未核实 [S23] | ？ 文档站未抓取 | ？ 文档站未抓取 | ？ 文档站未抓取 |
| **StarUp（对照）** | ✓ 已有 `session > agent > global` 模型解析（`runner.ts`）与逐请求 usage 账本；◐ 无预算金额/时长/Token 上限，`maxRuns` 只是运行次数 | ✓ 看板计划确认、分步执行、独立 Review 会话、Reviewer 只读 `hardDeny`、检查点；优势项 | ◐ 已有 worktree 与自动检查点；规划宣称可并行，但 `executeSteps` 只执行 `ready[0]` 并 `await`；无原生子代理工具 | ✓ 长期记忆作用域 user/project/reference/session + 自动提炼；Skills public/normal 可创建/编辑/删除/独立启停并按 Agent 下发；AGENTS.md |

### 2.3 七维横评（e 沙箱/权限，f 自动化测试/浏览器验证，g 可观测性/回放）

| 项目 | (e) 沙箱与权限 | (f) 自动化测试 / 浏览器验证 | (g) 可观测性与回放 |
|---|---|---|---|
| **OpenHands** | ◐ 隔离强度取决于后端：本地进程后端直接在宿主机跑工具，Docker/K8s/Sandbox Server/Cloud/Enterprise 才提供更强隔离；官方 FAQ 明确提示 [S20] | ◐ 有运行时/企业架构，浏览器验证证据本次未一手核实 | ✓ SDK 内置 OpenTelemetry 追踪；可接 Laminar 查看 prompt、工具调用、嵌套 Agent、浏览器会话回放；企业 analytics 支持部分部署 [S18] |
| **Aider** | ◐ Git 自动提交构成事后可回滚点；无审批链或 OS 沙箱证据 | ✓ 改完自动 lint；测试失败自动尝试修复/回喂 [S12] | ◐ Git 提交历史 + 对话中的测试输出；无集中 trace/回放证据 |
| **Cline** | ◐ 显式审批、auto-approve、checkpoint；未见 OS 沙箱；子代理命令只做提示级 read-only 约束而非硬禁止；[S13] | ◐ 本次材料未核实独立浏览器验证；Kanban 支持 diff 审查 | ✓ 子代理实时流式进度、每子代理 token/cost、取消真正中止在途 API 流和命令、任务级汇总 [S13] |
| **Roo Code** | ◐ 指定 shell、`ROO_ACTIVE` 终端守卫环境变量、`disabledTools`；无 OS 沙箱证据 | — 3.48 明确移除内置 browser use；引导使用外部工具 [S14] | ◐ 递归子任务历史、检查点前后导航；3.48 同时修复多个委派并发状态/历史丢失竞态（说明并行状态是主要缺陷源） |
| **Continue** | ◐ 权限 allow/ask/exclude + 持久化规则 + headless 自动排除 ask 工具；未见 OS 隔离 | ？ | ◐ 会话续跑 `--resume`；追踪/回放未一手核实 |
| **goose** | ◐ 权限模式 autonomous / manual / smart；manual/smart 禁用子代理；无 OS 沙箱证据 | ◐ 非内置浏览器，通过 MCP 接 Playwright / Chrome DevTools / Selenium / Browserbase [S19] | ◐ 子代理工具调用可展开查看；有日志/用量文档；统一追踪未核实 |
| **OpenCode** | ◐ 有序规则 per-agent（最后匹配生效）、allow/ask/deny、once/always 审批、Bash/Zsh/sh/PowerShell 静态扫描器；无法安全解析的动态命令拒绝或需整条批准；**仍在主机权限运行**，无 OS 沙箱证据 [S2][S3] | ✓ 桌面应用浏览器 Code Mode：tab、导航、snapshot、点击填表、截图、console/network、性能追踪、heap、Lighthouse；可按权限整体隐藏 [S3] | ✓ 子会话独立日志可追踪、浏览器 console/network/perf；⚠ issue #64733 指出无默认 step/time/cost 上限与循环检测，需人工中止 [S4] |
| **Zed** | ✓ OS 级强制沙箱：macOS Seatbelt / Linux bubblewrap / Windows AppContainer；terminal/fetch 受控，默认只读大多文件、只可写项目目录与临时目录、禁写 `.git`、网络默认阻断；⚠ 不覆盖 Zed 自身/LSP/扩展/Tasks/普通终端/外部代理，文档自承 LSP、Makefile、git 子模块可能沙箱外执行，不能代替 diff 审查 [S8] | ◐ 终端/任务可跑测试但非专门验证器；未见内置浏览器验证 | ◐ 线程历史、worktree 状态保存/恢复、diff 审查；外部 Agent 的用量和回放取决于 ACP 集成 |
| **Kilo Code** | ？ README 未见；文档站超时 | ？ | ？ |
| **StarUp（对照）** | ◐ 动作分类级权限（read/write/exec/network/publish/secrets/delete → auto/ask/deny），Reviewer 只读硬拒绝，`approve_once` / `approve_session` / `deny`；命令分类是规则匹配，非 OS 级隔离，复杂脚本存在绕过/误判面 | ◐ 自动识别测试命令并投影为任务事件、验收报告/产物；无内置浏览器自动化；可经 MCP 外接但产物入验收单未验证 | ◐ 任务事件、用量账本（tokens、costUsd、priced、缓存 tokens）、验收单、Git 检查点回滚；无 OTel 标准追踪、无按步骤/Agent 一键成本视图、无完整模型/工具调用回放 |

---

## 3. 近期（2024–2026）新功能趋势

1. **同一套 Agent 核心向 CLI / IDE / Desktop 多端延伸，而不是复制多套运行时。** Continue CLI 与 IDE 共享同一 agent core；OpenCode 同时提供 CLI、桌面浏览器工具与 Agent 配置；goose 把核心抽成 oi-kit 并支持 ACP。反面案例：Cline PR #9208 明确把依赖外部 CLI 安装的 legacy subagents 换回进程内执行，因为「两套架构」导致进度可见性弱、取消不稳定、维护成本高 [S13]。
2. **按角色/子任务分配模型，但成本透明性落后于路由能力。** Aider 把强推理模型和编辑模型分工，并坦承双请求更慢更贵；Continue 以 chat/edit/apply 等模型角色配置；goose 允许子代理模型/Provider 与 recipe 覆盖；OpenCode Agent 自带 model/variant；Kilo 把 500+ 模型作为卖点。共同缺口：多数产品能选模型，却缺少默认的预算/时间硬护栏与执行前预估。
3. **隔离 worktree 成为并行任务的标准原语，但合并仍靠人。** Zed 的每个线程独立 worktree、归档恢复和人工分支合并；OpenCode 暴露 worktree 管理工具；Cline Kanban 让每张卡片拥有独立 worktree + terminal，并支持 diff 行内评论后 Ship（研究预览）。这说明「并行写代码」的正确形态不是多个 Agent 共用一个目录，而是 worktree 隔离 + 集成/审查点；也说明这类功能仍偏 preview，复杂度高 [S7][S22]。
4. **子代理从「有就好」转向「可控的同步/异步与并发边界」。** Goose 默认并发上限 5、单子代理 5 分钟超时与 turn 上限，禁止递归 spawn 和控制面扩展；Cline 一次审批 5 个、可全部取消并按子代理记成本；OpenHands 用工作流脚本做有界 fan-out + reduce；OpenCode 2.3.x 却把子代理改为**只能后台**，随即出现 #64096、#66555 等要求恢复阻塞调用的反馈，以及 #64733 的无界成本/步数抱怨 [S4][S5][S6][S19][S13][S18]。
5. **「内置大而全」退潮，可插拔与功能收缩同时发生。** Roo Code 3.48 一次删除内置浏览器、内置技能机制与文件式 system prompt 覆盖；goose 将浏览器/桌面/数据库等能力全部放到 MCP 扩展；Cline 的 Kanban 与并行子代理仍标明研究预览。这支持 StarUp 的判断：浏览器验证、技能市场类能力应做稳定协议和可选连接器，不宜全部自研进核心。
6. **权限从二元弹窗走向细粒度规则与模式组合，但 OS 沙箱仍是少数。** OpenCode 有序规则 + Shell 扫描器；Continue 权限持久化 + headless 排除 ask 工具；Zed 走 OS 级沙箱且坦承覆盖边界（LSP、Tasks、外部 Agent、git 子模块绕过）。StarUp 已有的动作分类审批是良好中层，但长期看需要诚实标注「非 OS 级隔离」并在无头模式处理 ask 死锁。
7. **可观测性从日志升级为「逐 Agent 成本 + 标准追踪 + 回放」，但默认硬上限仍罕见。** Cline 做子代理级 tokens/cost 实时归集；OpenHands SDK 默认 OTEL、可接 Laminar/Langfuse 做 trace 与浏览器会话回放；OpenCode 把浏览器 console/network/perf 纳入工具观测。多数项目能看成本却不能阻止超支，这恰好是 StarUp 可差异化的位置。
8. **记忆/技能/规则走向标准化，但不再是单个产品的护城河。** goose 有 goosehints、Agent Skills、Recipes/Subrecipes、Memory MCP；OpenCode 有 Markdown Agent + skills 工具；Continue 有 rules 与可复用 Agent；Roo 对内建技能先删后改。StarUp 的公共/普通技能与多作用域长期记忆已覆盖主流形态，继续叠概念收益递减，应转向「用得对、可观测、易整理」。

---

## 4. 用户明显喜欢/抱怨的点：公开信号与解读

> 没有本次亲自完成的大样本满意度调查，以下不编造百分比或评分。分为三类：**可验证的真实投诉**、**公开项目决策所反映的取舍**、**关注度信号（仅作方向参考）**。

### 4.1 真实抱怨（有具体 issue / PR 记录）

- **无界自治导致账单与人工看守**：OpenCode #64733（2026-11-18 创建，open）称默认主代理与子代理无 step、wall-clock、cost 限额，v2 也无循环检测；真实使用中长任务不断派生一波波子代理，直到用户手动中止，持续 2–3.5 小时、子代理花费约 `$35`。这不是单个死循环，而是每个子代理都正常 stop、但总运行无上界。（个案，具体版本 v2.3.0，核查到 v2.3.2）[S4]
- **强制后台子代理导致成本/上下文/并发放大**：OpenCode #64096（2026-11-15，closed，5 reactions）请求保留「阻塞式子代理调用」；#66555（2026-11-26，closed，2 reactions）称 2.3.0 移除前台执行后出现父代理过度唤醒、上下文污染、token 浪费、嵌套工作流并发推理请求高 3–4 倍、自托管/资源受限环境不可用、上下文压缩频繁。说明「所有子代理都后台异步」是糟糕默认；用户需要同步等待与后台并行二选一。[S5][S6]
- **多代理并行的真正高危区是共享状态一致性**：Roo Code 3.48.0 发布说明中，同一版本既加入 API config lock，也集中修复「编排委派导致父任务状态丢失」「new_task 委派丢失父历史竞态」「taskHistory 并发写」「委派状态覆盖竞态」「恢复时压缩摘要丢失」。[S14] 这直接说明：并行功能不是画几个并发线程就完事，持久化状态与回滚必须先经得起并发。

### 4.2 项目自己的设计取舍所印证的偏好

- **Cline 选择可靠性、可见性与成本归因**：PR #9208（3772 additions / 886 deletions / 119 files）将子代理重构为进程内原生工具，理由包括旧实现依赖外部 CLI、双架构、进度可见性弱、取消不稳定、provider/tool-call 差异维护成本高；新实现主打一次审批、并行流式进度、可取消、逐子代理成本。[S13]
- **Aider 证明「模型分工」有价值但必须承认成本**：architect/editor 分工写入主文档，同时明确每次请求两次模型调用、更慢、更贵；这比偷偷自动路由更诚实。[S11]
- **Goose 证明有界并发与隔离扩展是受欢迎的组合**：提供并发上限、超时、turn 上限、同步/并行两种模式、可限制子代理工具集、进程/上下文隔离；同时文档直说子代理失败/超时无输出、并行失败项不返回结果——透明暴露限制，避免用户误以为必定成功。[S19]
- **Zed 证明开发者要的是「并行探索 + 人工集成」**：每个线程独立 worktree 与上下文，完成后由人看 diff、自己建分支合并。这比承诺全自动无冲突合并更符合真实工程风险。[S7]

### 4.3 关注度信号（不等同于满意）

- OpenCode、Zed、Cline、OpenHands 的 star 高，说明分发能力与心智占位强；Kilo 以模型和价格透明作为卖点，Continue/goose 以开放配置和 MCP 生态见长。Star 高但 issue 量大（OpenCode 4,693）也可能只是用户基数大带来的绝对量。
- **StarUp 不应照搬任意单点**：Aider 的自动提交基于个人终端快速信任场景；StarUp 面向多角色、多步骤、无人值守交付，计划确认、独立验收、只读硬拒绝和检查点不可为了「像 Aider 一样快」而删掉。

---

## 5. StarUp 现状对照：已覆盖、半覆盖、明显缺口

### 5.1 已经做得好的（应保持，不要被竞品同质化）

| 能力 | StarUp 证据 | 对比判断 |
|---|---|---|
| 计划审批 + 独立验收 | 看板 `planApproval`、规划提示词要求提交 `submit_plan`、验收阶段新建独立 Reviewer 会话（`reviewFlow`）、Reviewer 只读 `hardDeny` | 多数 OSS 编程工具只做 Plan/Act 模式或人工审批，无强制独立验收阶段；这是 StarUp 的核心差异化 |
| 可回滚检查点 | `checkpoints.ts` 把含未跟踪文件的工作区做成 Git commit，存于 `refs/starup/checkpoints/<taskId>/<id>`；不移动 HEAD/分支；每步前自动 `autoCheckpoint('before_step')`、回滚前备份 | 与 Aider 自动 commit、Roo 检查点、Zed worktree 归档同类，且 StarUp 的「自动 + 手动 + 续跑」组合更完整 |
| 多供应商 + 模型层级 | 63 个供应商预设、4 种协议；Agent 可配 `modelConfigId/modelId`，会话可覆盖，`resolveEffectiveModel` 按 session → agent → global 解析 | 已不输大多数竞品；继续堆供应商数量边际收益很低，应做分工质量与成本透明 |
| 长期记忆 + 技能 | memory scope `user/project/reference/session`，支持自动提炼/注入（自动记忆且 confidence < 0.6 且未 pinned 会在注入阶段被过滤）；Skills 支持 public/normal、创建/编辑/删除/启停、按 Agent 动态分配 | 覆盖主流 memory/skills/rules 心智，比 Roo 的反复更稳；不要再增加第三类技能概念 |
| 本地审计与验收材料 | 任务事件、用量账本、验收单（含分享快照）、产物工具 `save_artifact`、用量按 `priced` 标记 | 已有可观测性基础；差距在聚合视图与标准导出，而非从零建设 |

### 5.2 明显缺口与优先级

| 缺口 | 证据 | 严重度 | 为什么现在补 |
|---|---|---|---|
| **成本/时长硬护栏缺失** | `orchestrator.ts` 的 `budget` 暂停只检查 `countTaskRuns >= board.maxRuns`；`maxAttempts/maxSteps` 也非金额；账本已有 `costUsd`/`priced` 却只做事后记录 | **P0** | 无人值守时一次失控可产生真实账单；补它成本低、风险低，且直接增强现有自主模式与夜班 |
| **计划语义与执行能力不一致** | 规划提示词：「无依赖的步骤可以并行」；`executeSteps` 实际在每轮取 `ready[0]` 并 `await runOneStep`，无并发调度；grep `Promise.all` 在 `web/*.ts` 仅用于 MCP 初始化、workspace 视图、runner 多处，不在步骤执行 | **P0（文案）/ P1（实现）** | 不修正会让计划者/用户误判耗时与并行安全；实现真并行要同时解决状态原子性、隔离、合并，不能贸然上线 |
| **无原生子代理委托** | Web 工具清单只有 read/write/edit/list/grep/exec/fetch/memory/skill 与工作流工具（submit_plan/report_review/save_artifact）；无 spawn/delegate；模型页/工作流只能按预设「步骤 Agent」间接分工 | **P1** | 缺少上下文隔离的子任务，调研/多文件审查会污染主会话或串行变慢；应先做只读研究/代码审查子代理，避免一上来做写代码并行 |
| **步骤/子代理级模型未分流** | 已有 Agent/会话级模型解析，但 `PlanStep` 未携带模型覆盖；使用同一 Agent 的研究、实现、测试步骤只能用同一模型；成本视图缺少按步骤拆解 | **P1** | 无需重做供应商层，只需把已存在的模型解析能力下沉到步骤并给出成本预设，就能显著提高性价比 |
| **浏览器验收证据空白** | 无 Playwright/Puppeteer 依赖；`isTestCommand()` 可识别 `playwright test` 等测试命令；无 snapshot/screenshot/console 采集入验收单的原生链路 | **P1（作为可选连接器）** | Cline/Roo 的教训说明自建浏览器引擎维护贵；MCP 扩展已支持，可低成本先把「证据回流」做通 |
| **权限只有动作分类，无 OS 级隔离；无头模式 ask 可能悬置** | `policy.ts` 用分类 + 命令规则（如检测 push、递归删除、`git reset --hard`）判定 publish/delete 等；Runner 审批有 once/session/deny；无 Sandbox 实现（grep `sandbox` 在 `src/web`、`src/core` 无运行时代码命中） | **P1/P2** | 夜班/自动流遇 `ask` 可能无人应答；规则分类无法替代隔离，但可在 UI 诚实披露并加无头策略 |
| **跨步骤成本/耗时报表与一键打包导出不足** | usage 账本按请求存储 session/run/task/agent 字段，但无按任务/步骤/Agent 的聚合接口与导出物；任务事件/验收单分离 | **P2** | 可见性投资低，能立刻回答「这个任务为何这么贵/慢」；优先于高成本完整回放 |

---

## 6. 高性价比建议（按优先级，含最小形态、成本/风险、证据）

### P0-1｜成本与时长预算护栏（强烈建议先做）

- **解决的真实痛点**：夜班/自动流程执行前不知道最多花多少；出现回环、不断重试、模型陷入长任务时，只能靠 user 在场中止（OpenCode #64733 的 2–3.5 小时/约 $35 子代理即实例）。StarUp 记了账却不能在花钱时刹车，等于只有仪表盘没有刹车。
- **最小形态**：
  1. 看板/任务增加三个可选上限：`maxCostUsd`、`maxTotalTokens`、`maxWallMinutes`（默认可不设或给宽松值，保留自主性；对「夜班/自动批准」模板给推荐默认）。
  2. **在每次 LLM 请求前或每次运行循环检查**任务累计消耗（包含 plan、execute、review、重试、子代理；以 `taskId` 或 `rootSessionId` 归集已有 usage 记录）。成本为 `priced=false` 的请求不能当零成本：以 token 上限为主兜底，并在 UI 标注「N 次请求未定价，成本护栏不完整」。
  3. 80% 时任务事件 + 收件箱/UI 黄色提示；100% 时自动创建 `before_budget` 检查点，将任务暂停为新的预算暂停原因（可复用现有 `pauseKind` 思路，不混同为 `maxRuns`），给出「调整上限后继续」而不是直接判失败。
  4. 超过墙钟时长由定时心跳或请求前检查中止；单次 LLM 调用本身若没有超时参数，无法保证即点即停，应在文案说明「在途请求完成后暂停」，避免虚假承诺。
- **价值 / 成本 / 风险**：价值 ★★★★★；实现成本 低–中（表字段 + usage 聚合查询 + orchestrator/runner 检查 + 1 个事件/暂停路径 + UI）；风险 中：供应商价格表不准、模型未定价、跨 run/子会话漏计。因此一定要加 token 兜底、标明不完整，并先写单测覆盖「重试、review、多步骤、未定价」四类计费来源。
- **证据**：OpenCode #64733 [S4]；Aider 明示 architect 双请求成本 [S11]；StarUp 账本 `cost_usd/priced/total_tokens` 与 `maxRuns` 实现。

### P0-2｜先让「并行步骤」文案与执行一致；再开可选安全并发

- **解决的真实痛点**：计划由大模型按「无依赖可并行」生成，但实际 `ready[0]` 串行，用户可能期待更快交付；更糟的是若未来只把 `for` 改成 `Promise.all` 而不处理状态、工作目录和合并，将重演 Roo Code 的竞态/历史丢失类问题。
- **最小形态（本周可做，几乎零风险）**：
  - 修改规划提示词、计划确认 UI 与任务说明：明确当前版本「所有步骤串行执行；`dependsOn` 只约束先后顺序，不代表运行时并行」，去掉「可以并行」承诺。
  - 对 `dependsOn` 明确已完成 skip 的依赖语义；继续把「可并行」仅当作可选未来配置。
- **中期安全并行（P1）**：
  - 默认 `maxParallelSteps=1`；仅当用户为任务开启且 `>1` 才并发；初期限定**只读步骤**（explore/review/test 只读命令）并行，它们不写同一工作区。
  - 写步骤并行必须每个步骤独立 worktree/branch + DB 原子领取（`UPDATE ... WHERE status='pending'` 或事务）防双跑；完成后的 merge/cherry-pick 进入显式集成点，冲突自动暂停由人处理，禁止后台强推覆盖。
  - 先做到上限 2 个写步骤的灰度，再做 3；每一步在 UI 展示 worktree、分支、合并状态。
- **价值 / 成本 / 风险**：文案修正价值 ★★★★（防止错误预期），成本 极低，风险 近零；真正调度器价值 ★★★★，成本 中–高，风险 高（SQLite 并发、checkpoint、合并、取消）。**拆分落地，不要把文案修正与调度器捆绑上线。**
- **证据**：StarUp `orchestrator.ts:1397-1421` 就绪列表后 `const step = ready[0]; await this.runOneStep(...)`，规划提示词 `:2109` 声称可并行；Roo v3.48.0 并发委派修复清单 [S14]；Zed 人工分支合并 [S7]；OpenHands `wf.map_agents` 有界并发 [S17]。

### P1-1｜显式子代理委托：先只读研究与审查，默认同步阻塞

- **解决的真实痛点**：主会话做多目录代码调研/日志排查很快被工具输出淹没；评审者与实现者共用一串上下文易被实现思路污染；StarUp 目前只能靠另建步骤/会话人工间接分工，没有「一个父任务按需派研究子任务并把压缩结论带回来」的原生能力。
- **最小形态**：
  - 新工具（如 `delegate_task`）每次调用生成独立子会话/上下文，独立 system prompt 与工具集；首版只开放**只读工具集**（read/list/grep，可选无网络/无写入），用于代码调研、日志归因、评审。
  - **默认同步阻塞**等待结果返回；后续可做后台模式但只是可选，并明确「默认等待」；拒绝默认每完成一轮就唤醒父代理。
  - 限制：单父任务最多 3 个并发子代理、最多嵌套 1 层（子代理不能再 delegate）、默认超时/最大轮次、可取消且取消传播到在途 LLM/命令；失败只返回失败摘要与原因，不静默丢结果。
  - 结果只把最终报告/引用文件带回主上下文，不把完整中间工具日志灌回；子代理 token/cost 计入父任务预算与分项报表；UI 显示子代理树和实时状态。
  - 实现上**必须复用现有 `runWorkflowTurn`/runner 循环与工具层**，不另起进程、不搞独立代理类。StarUp 的旧 CLI 路径已有 `DynamicAgentOrchestrator`/child session 概念，但 Web 应保持单一路径，避免 Cline 式双架构维护。
- **价值 / 成本 / 风险**：价值 ★★★★☆；成本 中–高（工具、子会话生命周期、事件聚合、取消/并发、成本归集）；风险 高（状态竞态、权限继承误用、token 放大）。因此放在预算护栏之后、只读场景先行；写代码子代理暂不做。
- **证据**：Cline PR #9208 [S13]；Goose 子代理上限、超时、禁止递归、模型覆盖 [S19]；OpenHands TaskToolSet / 工作流 [S16][S17]；OpenCode 强制后台的历史投诉 [S5][S6]。

### P1-2｜成本导向的模型分工预设 + 步骤级覆盖与透明展示

- **解决的真实痛点**：用户不知道「这个规划步骤该用贵模型还是便宜模型」，也不愿每个 Agent 手工配置；同一 Agent 的计划、实现、测试全用一个顶级模型，成本高且浪费；虽然账本有成本数据，计划确认时看不到预计模型分工。
- **最小形态**：
  - 保留现有 session → agent → global 解析；给 `PlanStep` 增加可选 `modelConfigId/modelId`，优先级 `step > session > agent > global`（或明确 `step > agent > session > global` 并与现有语义对齐，UI 要显示来源）。
  - 新增 2–3 个可读预设而非「黑盒 AI 路由」：「省钱优先」（调研/简单编辑用便宜快模型，规划/验收保留强模型）、「质量优先」（全用强模型）、「自定义」。不要吹嘘自动节省百分比，因为没实测。
  - 计划确认页每一步显示：生效 Agent、生效模型（及来源）、模型输入/输出价或「未定价」、当前任务已花 $X/token Y；若同时设预算，显示剩余额度。
- **价值 / 成本 / 风险**：价值 ★★★★；成本 中（DB/API/runner 解析、模型选择 UI）；风险 低–中（便宜模型做复杂步骤导致返工，反而更贵）。应对是保留人工覆盖、默认不强制省钱、用现有用量账本对比「按预设 vs 全强模型」的真实成本/通过率，后续用数据迭代，而不是先做复杂自动 router。
- **证据**：Aider architect/editor 双模型与成本提示 [S11]；goose 子代理模型与 recipe 覆盖 [S19]；OpenCode 按 Agent 配 model/variant [S1]；Continue model roles [S25]；Kilo 500+ 模型零加价（模型广度已商品化）[S23]。

### P1-3｜浏览器验收：以 MCP 扩展接入，产物回流验收单

- **解决的真实痛点**：Web/UI 任务里「测试全绿」不等于页面能用；用户需要看图、看控制台报错、看关键交互是否真的发生；当前 StarUp 的验收单只有测试事件/文本，Review Agent 无法直接核验浏览器证据。
- **最小形态**：
  - 不做内置浏览器引擎；提供「Web UI 验收」任务模板/技能，指导 Agent 通过 Playwright MCP（或用户已装的浏览器 MCP）操作运行中的页面；显式允许的 MCP 工具 + 审批策略。
  - 定义轻型证据产物：截图、失败 console/network 摘要、可选的 trace/视频路径；复用现有 `save_artifact` 绑定到步骤/验收单，验收单按步骤内嵌截图与错误，并注明采集 URL/时间/commit，避免拿旧图充数。
  - 安全默认：浏览器访问的域名与登录态凭据走审批/白名单，截图入库前做敏感信息遮盖或仅存本地引用；默认不自动开启，避免无头环境因浏览器依赖/网络波动误报。
- **价值 / 成本 / 风险**：价值 ★★★★（对 StarUp 自迭代 Web 项目尤其直接）；成本 低–中（模板、产物类型、验收单渲染；若 MCP 结果需转存则加适配器）；风险 中（flaky、时好时坏、测试环境差异、外泄凭据/写到真实站点）。先做「只读、无破坏性、本地/测试环境 URL」的验收模板。
- **证据**：Roo 3.48 删除内置 browser use [S14]；goose 通过 Playwright/Chrome DevTools/Selenium MCP 扩展而非自研 [S19]；OpenCode 桌面提供丰富浏览器工具但依赖 deny 权限关闭 [S3]；OpenHands 用 Laminar 做浏览器会话回放属外部可观测性集成 [S18]。

### P2-1｜按步骤/Agent/模型的成本归因与一键脱敏导出

- **解决的真实痛点**：用户只看到任务总花费，无法知道钱花在哪个步骤、哪个模型、重试/缓存节省了多少；团队复盘或报账需要可分享材料而不是翻数据库。
- **最小形态**：
  - 任务页成本卡：总 tokens/cost（区分 priced/unpriced）、按阶段（plan/execute/review）、按步骤/Agent/模型拆分，标注运行次数、耗时、重试成本、缓存命中的 tokens（若已有缓存字段）。
  - 「导出运行包」：Markdown/JSON + 必要产物，包含任务需求、最终计划、每步生效模型/耗时/成本、工具执行摘要、测试结果、diff、检查点、验收结论。导出前自动剔除 API Key/token/环境变量值与隐私路径（可配置）。这比完整回放便宜得多，也足以人工复盘。
- **价值 / 成本 / 风险**：价值 ★★★☆；成本 低–中；风险 低（主要是脱敏遗漏）。不建议做确定性全回放：需要录制随机性、模型版本漂移、工具副作用，安全与维护成本远高于收益；已有检查点续跑已覆盖「重试/恢复执行」的主要需求。
- **证据**：Cline 子代理成本聚合 [S13]；OpenHands SDK OTEL / Laminar trace [S18]；OpenCode 浏览器/会话观测 [S3]；StarUp 已有 usage ledger 与任务事件。

### P2-2｜无人值守的权限卫生：无头模式不等待永远不会来的点击

- **解决的真实痛点**：夜间任务可能跑着跑着遇到一次 `ask` 审批，整晚挂起；或自动批准范围过宽，子代理用会话级批准越权。
- **最小形态**：
  - 为 `nightShift`/任何 headless 运行提供显式策略选择：`兼容模式`——遇到 `ask` 即拒绝并写入收件箱（快速失败，给用户次日看原因）；或 `严格只读/低风险自动` 预设，自动允许只读与测试，写文件/执行/网络按配置，publish/delete/secrets 默认拒绝。
  - 子代理**绝不隐式继承父会话的 `approve_session`**，只继承策略允许集且不可扩权；任何 `exec` 动态命令按现有审批语义需人批准时，在 headless 下按选择拒绝而不是挂起。
  - UI 清晰标注：「当前权限为应用层动作分类，不是 OS 级隔离；命中命令规则之外的能力不被强制阻断」。未来若要接入 OS sandbox，可作为可插拔运行时后端。
- **价值 / 成本 / 风险**：价值 ★★★☆；成本 低；风险 低–中（严格策略增加人工介入/failure，需要清晰的失败原因与重试入口）。注意不要让无头模式自动把 ask 当 allow，否则比挂起更危险。
- **证据**：Continue headless 下 ask 工具被排除、mode > flags > personal > default [S10]；OpenCode shell 扫描器无法解析的动态命令需批准或拒绝 [S2]；Zed OS 沙箱及覆盖边界 [S8]；Cline 子代理命令约束仅提示级、扩大审批映射范围 [S13]。

### 不建议在下一阶段做（低性价比 / 负收益）

- ❌ **自研内置浏览器引擎或把完整浏览器自动化塞进核心**：Roo 已删除内置 browser use；用 MCP / 外部工具更便宜、可替换。
- ❌ **无限制自动路由或自动并发子代理**：在预算护栏、可观测性、取消/状态一致性就绪前，这会放大成本与故障，不是“高级”。
- ❌ **追求供应商/模型预设数量**：StarUp 已有 63 个预设；Kilo 证明 500+ 模型不是护城河。重点是每个任务的模型选择是否清晰、便宜模型是否够用、成本是否可控。
- ❌ **第三类技能/记忆概念或技能市场大而全**：已有 public/normal 技能、多作用域记忆、MCP；先把现有用到位的反馈闭环做出来。
- ❌ **完整录制回放平台**：先做事件 + 成本 + diff + 产物的一键脱敏导出；等真有调试/合规大客户需求再考虑 OTEL 接入。

---

## 7. 常见但不合理的设计（给 StarUp 的避坑清单）

1. **「无界自治 + 事后看账单」**：可以任意轮次、任意派生、任意挂机，却没有默认的成本/墙钟/循环护栏；OpenCode #64733 说明这不是理论风险。仪表盘不能替代刹车。
2. **「所有子代理都必须后台」或反向「所有都必须同步阻塞」**：前者造成唤醒风暴、上下文污染、并发推理放大和资源受限环境失效（#66555/#64096）；正确默认应依场景可选，且默认同步等待、后台显式开启。
3. **为子代理再造一套运行时/依赖外部 CLI 进程**：Cline 的 legacy 路径已证明双架构造成可见性、取消、维护成本问题；StarUp 应让 Web 子代理先复用主 runner 与工具协议。
4. **核心功能无限膨胀**：Roo 的内置浏览器、内置技能机制、文件式系统提示覆盖先后被移除，Kilo 主分支也不再接新功能（新特性转 v2 分支）。核心应小、稳定、可审计；重能力放扩展/模板/研究预览。
5. **只靠提示词约束安全**：Cline 的子代理「read-only 命令」靠提示而非硬禁止；Zed 直接用 OS 限制并承认非全覆盖。StarUp 的 Reviewer 只读硬拒绝值得肯定，子代理也必须硬能力裁剪 + 审批隔离，不能只靠 system prompt。
6. **审批粒度太粗或继承范围过大**：会话级「始终允许」不能自动扩散给所有子代理/后台任务；否则一个批准变成无界授权。无头环境要显式定义 ask 行为，而不是默认等待。
7. **并行只看「谁跑得快」，不看共享状态、工作区和合并**：Roo 3.48 的多个竞态修复是血淋淋提醒；安全顺序是「状态原子化 → 只读并行 → worktree 隔离写入 → 显式人工合并」。
8. **把 sandbox 宣传成银弹**：Zed 文档自己列出 LSP、Makefile、tasks、外部代理、git 子模块等缺口；沙箱 + 动作权限 + 检查点 + diff/验收人工审查缺一不可。
9. **以 star 或模型数量做路线决策**：star 是关注度不是留存；Aider 活跃度下降、Roo 归档显示开源项目治理与个人使用场景差异很大。StarUp 的优势在受控交付闭环，不应被拉进「谁支持的模型多、谁更无约束」的军备竞赛。

---

## 8. 来源清单（均于 2026-12-23 访问 / 核验）

### A. 官方文档与 SPEC（抓取正文/相关段落）

- [S1] OpenCode — Agents：<https://opencode.ai/docs/agents/>（也核验 `.md` 版本：<https://opencode.ai/docs/agents.md>）
- [S2] OpenCode — Permissions：<https://opencode.ai/docs/permissions/>（`.md`：<https://opencode.ai/docs/permissions.md>）
- [S3] OpenCode — Tools：<https://opencode.ai/docs/tools/>
- [S7] Zed — Parallel Agents：<https://zed.dev/docs/ai/parallel-agents>
- [S8] Zed — Sandboxing：<https://zed.dev/docs/ai/sandboxing>
- [S9] Continue — CLI Quickstart：<https://docs.continue.dev/cli/quickstart>
- [S10] Continue — CLI Tool Permissions：<https://docs.continue.dev/cli/tool-permissions>
- [S11] Aider — Chat modes（architect/editor）：<https://aider.chat/docs/usage/modes.html>
- [S12] Aider — Lint and test：<https://aider.chat/docs/usage/lint-test.html>
- [S16] OpenHands — Task Tool Set（SDK 子代理委派）：<https://docs.openhands.dev/sdk/guides/task-tool-set>
- [S17] OpenHands — Dynamic Agent Workflows（有界 fan-out/reduce）：<https://docs.openhands.dev/sdk/guides/agent-dynamic-workflow>
- [S18] OpenHands — Observability & Tracing（OTEL / Laminar）：<https://docs.openhands.dev/sdk/guides/observability>
- [S20] OpenHands — FAQs / Architecture（运行时隔离取决于部署）：<https://docs.openhands.dev/overview/faqs>、<https://docs.openhands.dev/enterprise/architecture>
- [S19] goose — Subagents：<https://goose-docs.ai/docs/guides/context-engineering/subagents/>；Summon Extension：<https://goose-docs.ai/docs/mcp/summon-mcp/>；README：<https://github.com/aaif-goose/goose#readme>
- [S21] Cline — Subagents 文档：<https://docs.cline.bot/features/subagents>
- [S22] Cline — Kanban（研究预览，隔离 Git worktree）：<https://docs.cline.bot/usage/kanban>
- [S25] Continue — `config.yaml` / 模型角色参考：<https://docs.continue.dev/reference>、<https://docs.continue.dev/customize/model-roles/chat>

### B. GitHub 一手记录（PR / Release / CHANGELOG / 仓库 API）

- [S13] Cline PR #9208 “feat: replace legacy CLI subagents with native use_subagents tool”：<https://github.com/cline/cline/pull/9208>（2026-02-09 创建，2026-02-11 合并；3732 additions / 886 deletions / 119 files）
- [S14] Roo Code Release v3.48.0：<https://github.com/RooCodeInc/Roo-Code/releases/tag/v3.48.0>（2026-02-17；内含移除浏览器、内置技能、遗留修复清单等）
- [S15] Roo Code CHANGELOG（3.53.0 社区交接说明等）与归档仓库：<https://github.com/RooCodeInc/Roo-Code/blob/main/CHANGELOG.md>、<https://github.com/RooCodeInc/Roo-Code>
- [S23] Kilo Code 仓库 README（500+ 模型、任务中途切换、零加价、`main` 不再接新特性、新特性转向 `v2`）：<https://github.com/Kilo-Org/kilocode>
- [S24] GitHub REST API 仓库与 Release 元数据（star / license / archived / pushed_at / releases）：`https://api.github.com/repos/{owner}/{repo}` 及 `/releases`，用于 OpenHands、Aider、Cline、Roo Code、Continue、goose、OpenCode、Kilo Code、Zed；快照数值见 §1.1。
- [S26] Aider 仓库与前 3 条提交（最近 push 2026-05-22）：<https://github.com/Aider-AI/aider>；Roo 最新 release v3.54.0（2026-05-15）：<https://github.com/RooCodeInc/Roo-Code/releases/tag/v3.54.0>

### C. 用户反馈（GitHub Issues，具体个人体验/诉求）

- [S4] OpenCode Issue #64733 — “Sessions and subagents have no default step, time, or cost bound — real usage needed manual aborts after 2–3.5h (~$35 in subagents)”：<https://github.com/anomalyco/opencode/issues/64733>（open，2026-11-18）
- [S5] OpenCode Issue #66555 — “Critical Regression”（强制后台子代理带来的父唤醒/上下文污染/并发与资源问题）：<https://github.com/anomalyco/opencode/issues/66555>（closed，2026-11-26）
- [S6] OpenCode Issue #64096 — “[FEATURE]: Always-background subagents (2.3.0): please keep a way to run a subagent call as a blocking call”：<https://github.com/anomalyco/opencode/issues/64096>（closed，2026-11-15）

### D. StarUp 本地源码证据（只读）

- `src/web/orchestrator.ts:1397-1421`：`executeSteps` 计算就绪步骤后只取 `ready[0]` 顺序执行；`:1447-1450`、`:1659-1661` 的预算检查是 `countTaskRuns >= board.maxRuns`；`:2109` 规划提示词宣称无依赖步骤可并行；`:1705` 验收阶段独立会话；`:668`、`:1465` 自动检查点。
- `src/web/runner.ts:123-124,746-749,1139-1145`：模型解析与覆盖（session/agent/global）。
- `src/web/agents.ts:52-72`：Agent 绑定 `modelConfigId/modelId`；`src/web/policy.ts:6-19,78+`：动作类别策略与命令规则分类；`src/web/tools.ts:588-744`：Web 内置工具清单（无 delegate/spawn）。
- `src/web/skills.ts:178-384`：技能列表/启停/创建/编辑/删除与下发；`src/web/memory.ts:6,85-102,110+`：记忆作用域、自动提炼与注入；`src/web/checkpoints.ts:1-3,43-77,89+`：Git 对象检查点与回滚。
