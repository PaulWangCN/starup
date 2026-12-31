# 2026-12 编程 Agent 市场调研纪要：这一轮补了什么、为什么只补这些

> 日期：2026-12-31 ｜ 代码基线：`v26.12.22`（`c951414`）之后 — 含本轮 5 个实现子代理合并提交（a4bde9b / e061a8f / 98428c8 / 02f5597 / 3bc86be）
> 范围：桌面 / 终端 / Web 形态的编程 Agent 与 Agent 工作台，只看与 StarUp 本地单用户形态相关的能力。
> 调研方式：`web_search` / `web_fetch`（官方站点、文档页、changelog）+ GitHub REST API（仓库元数据）+ 中文分析文章与第三方评测 + 仓库内既有调研（`research/positioning-2026-12/`、`research/next-phase/`）。
> **证据标注**：`已复核` = 编写本文时重新抓取到官方页面 / GitHub API 原文；`调研记录` = 来自本轮调研过程或仓库内既有调研文档，本文未逐字复核；`未核实 / 第三方` = 来自厂商宣传、第三方评测或社区帖子，不当作官方事实。

---

## 0. 一页结论

这一轮刻意不做架构级大功能：远程控制、移动端、团队看板、分布式 Runtime 都不属于「本地单用户、交付可复核」的 StarUp。真正缺的是**多个产品已经形成共识的日常手感**——可搜索的命令面板与快捷键、能分支的对话、会提示待处理事项的标题与通知、不自动加载的外链图片、外观与阅读偏好、定时任务的前置检查、排队消息可编辑重排。

它们的共同点是：不动执行架构与验收/自主权口径，不引入新依赖，不新增难以回滚的数据表语义，改动集中在 `web/src/` 前端与 `app.ts` / `store.ts` / `scheduler.ts` 的少量既有接口，可以各自独立测试与合并。本轮按此拆成 5 个工作块由子代理并行实现，合并记录见 `git log --oneline`：

- `a4bde9b` 外观与阅读体验
- `e061a8f` 通知与待处理信号
- `98428c8` 定时任务前置检查
- `02f5597` 命令面板与全文搜索
- `3bc86be` 对话分叉与消息操作

---

## 1. 调研对象一览

| 产品 | 仓库 / 站点 | 形态 | 2026-12 动态要点 |
| --- | --- | --- | --- |
| **Orca** | [stablyai/orca](https://github.com/stablyai/orca) · [orca.dev](https://orca.dev) | 开源（MIT，TypeScript） | GitHub API（`已复核`，2026-12-31）：22.7 万 stars、14,827 forks、15,298 个未关闭 issue（含 PR）、创建于 2026-03-17、最近 push 2026-12-31；描述为「用自己的订阅跑一队 bot（Claude Code / Grok / Agy / Codex），桌面、移动与远程运行时均可」。官方站点自述是开源 Agent 开发环境（ADE），可在隔离 git worktree 里并行跑 Claude Code、Codex、Gemini、Cursor CLI。`调研记录`：Automation 绑定 provider / 仓库 / worktree / 会话策略（daily / hourly / weekdays / 5 字段 cron、立即运行、禁用）、Quick Open、多 worktree 并行试跑比较。 |
| **T3 Code** | [pingdotgg/t3code](https://github.com/pingdotgg/t3code) · [t3.codes](https://t3.codes) | 开源客户端，本机 Agent 控制面（本轮未取 GitHub 元数据，`未核实`） | 官网（`已复核`）：自带订阅接入 Claude Code、Codex CLI、OpenCode、Grok Build、Muse Code、Antigravity 等 Agent；桌面 + iOS/Android，主打多台机器与手机共用一个收件箱、远程控制、以及 Agent 之间的交接（一个出方案、一个 review、一个实现）；站点自述获 MacStories Selects 2026 年度应用（厂商自述，`第三方`）。`调研记录`：每线程独立 worktree、会话中途换模型 / 换 Agent 不丢上下文、审阅 diff 后直接 commit / push / PR、Settings → Scheduled tasks（含额度重置后继续受阻回合）。 |
| **Herdr** | [herdrdev/herdr](https://github.com/herdrdev/herdr) · [herdr.dev](https://herdr.dev) | 开源（Apache-2.0，Rust）终端复用与 Agent 运行时 | GitHub API（`已复核`）：57,003 stars、4,571 forks、663 个未关闭 issue、最近 push 2026-12-05，描述「the runtime your coding agents live on」。官网（`已复核`）：agent 跑在本机 `herdr-core` 服务而非窗口里，退出应用 / 更新 / 崩溃后终端仍在；可用 SSH / Tailscale 把多台机器的 agent 收进同一侧栏，手机也能连进真实终端；一个 agent 可起别的 agent（`hc run --bg`）并把回报送回输入框；每个 agent 主动上报 working / done / waiting，侧栏和标签页标出「谁在等你」；另有 994 layouts / 1972 mods 的布局画廊、带 manifest 与事件钩子的插件、CLI + 本地套接字 API。状态上报的具体协议细节本轮未逐字核对。 |
| **Multica** | [multica-ai/multica](https://github.com/multica-ai/multica) · [multica.ai](https://multica.ai) | 开源核心，团队工作台（组织内自托管免费，对外提供需商业授权） | 官网（`已复核`）：把团队已在用的 Antigravity、Claude Code、Codex 等（站点称 31 款）接到同一张共享看板；收件箱、工作流按状态指定负责人并附交接说明、共享 skills、后台定时巡检（合上电脑也继续）；运行时统一管理本机 / 服务器 / 「即将推出」的云沙箱；另提供 Slack、飞书、钉钉、企业微信、Telegram、微信入口。站点更新日志显示 12 月 30 日 v0.19.1（只看到站点条目，release 正文未取）。GitHub 仓库描述同样强调共享看板、后台周期性检查与 diff 共同评审。 |
| **Alma** | [yetone/alma](https://github.com/yetone/alma) · [alma.now](https://alma.now) | 开源（仓库存在已由 GitHub API 确认，star 等统计本轮未取） | 官网（`已复核`）：自称「自己的完整 harness，也是最好的 herdr GUI」——自带所有模型、skills 与 MCP、可驱动的浏览器、artifacts 与属于你的记忆；同时作为 herdr 的 GUI 客户端，把 Claude Code / Codex / pi 的会话读成干净的对话：**需要你决定的排在最前并推送到手机**、可一键选项 / 批准、可排队下一条消息、可随时切回真实终端。iOS / Android 公测，支持经 Alma relay 的端到端加密或同 Wi‑Fi 直连，并带「Remote Screen」远程桌面。`调研记录`：StarUp 的可靠性 / Trace 页面在视觉与信息层级上参考过 Alma。 |
| **Mira** | [mira.pro](https://mira.pro)（闭源，无官方开源仓库） | 闭源商业产品；仅厂商站点与第三方实测，`未核实 / 第三方` | 官网中文页（`已复核`）：由 Mirasim 升级更名并迁到 mira.pro；定位是多人一起指挥 Claude Code、Codex 等 Agent 的协作空间——Mira Bot 模式把一串指令分派给多个助手，桌面 / 网页 / 手机同一对话续接，强调额度倍率与按官方 token 价对比（对照表标注 2026-11-12 核对，属厂商自述）。数据归属页声明会话、文档、产物留在用户自己机器上，模型请求只发往用户所选模型，私有化部署时不出内网。**功能与价格均未做独立验证**。 |
| **Claude Code** | [anthropics/claude-code](https://github.com/anthropics/claude-code)（CHANGELOG） | 闭源产品 + 公开 CHANGELOG 仓库 | **本轮 GitHub 抓取超时（10 秒），2026-12 的 CHANGELOG 条目未核实。** 仓库内既有调研记录只作背景：该仓库逐版本维护 CHANGELOG；远程控制（Remote Control）有官方文档且社区帖热度高（HN 544 分）；社区 issue（#105775，2026-10-28 创建、2026-12-12 以 not planned 关闭）集中反映「自动压缩不可见 / 压缩前原文一键取回」的诉求，属单用户自述，不代表官方承认。这些不构成本轮 2026-12 动态结论。 |
| **Codex** | [openai/codex](https://github.com/openai/codex) | 开源客户端 / CLI | **本轮 GitHub 抓取超时，未取到 2026-12 release 与提交正文，动态未核实。** 仓库内既有调研记录：社区 issue #17206 反映长计划逐轮「忘记上一版计划」的体感（个案，非普遍测量）；HN 上关于训练数据设置的争论（标题为主张，未独立核实）说明数据承诺一旦含糊、信任损失远大于功能收益。StarUp 与它的关系保持 README 的口径：不绑定模型，只补可验收交付。 |
| **DeepSeek Harness** | [deepseek-ai/deepseek-harness](https://github.com/deepseek-ai/deepseek-harness) · deepseek.com/harness | 开源（MIT，TypeScript） | GitHub API（`已复核`）：303,150 stars、38,226 forks、创建于 2026-08-13、最近 push 2026-12-29、描述「DeepSeek Harness: Everything is a Plugin.」，topics 含 `cordis` / `dsh` / `dsh-plugin`，仓库关闭了 issue 面板（`has_issues: false`）与 PR 入口（`has_pull_requests: false`）。StarUp 已在长期记忆对齐其 `icex-dsh-memory` 语义、在定时任务参考其 `schedule_create`（RFC 5545 子集、停机只补最近一次）等，见 `research/next-phase/starup-5.0-scheduled-automation.md`。 |
| **Antigravity** | [antigravity.google/changelog](https://antigravity.google/changelog) | 闭源（Google），App / CLI / SDK / IDE | changelog（`已复核`，跳转到 `/docs/changelog/`）：App v2.43.1（2026-12-24）修复外观里的语言菜单；v2.43.0（12-22）新增增强文件查看器、`/theme` 自定义主题插件、桌面与 Remote Agents 间插件同步、全部个人计划的 Remote Agents、workspace trust 与国际化、Marketplace 新插件（15 项改进 / 4 项修复）；12-18 Gemini Helium 发布，四档思考强度（Low / Medium / High 默认 / Extra）、并行子代理性能提升、支持 Orchestrator executor；v2.42.0（12-17）分区设置、内嵌浏览器 Add to Chat、图片双指缩放、对话内自动化卡片、16 个新合作插件。站点另有 Remote Agents 与 Remote Control 入口（云端跑 agent、从手机或网页接管）。 |

### 1.1 观察：这批产品在往哪里走

- **都从「一个 Agent」变成「一队 Agent 的控制面」**：Orca 的多 worktree、T3 Code 的多机多 Agent 交接、Herdr 的 `hc run --bg` 与统一侧栏、Multica 的看板与运行时管理，都在解决「谁来回答现在该看哪一个」。
- **「谁在等你」被提到最外层**：Herdr 让每个 agent 上报 working / done / waiting，Alma 把需要你决定的排在最前并推手机，Multica 用收件箱承接审批与提问。StarUp 已有收件箱与审批，缺的是把这件事显式化到标题与系统通知。
- **远程 / 多端是它们的主战场**：手机 App、远程桌面、SSH / Tailscale、云沙箱是这批产品 2026-12 的主要增量所在。对 StarUp 而言这是明确不做的方向（本地单机、数据留在本机），但「离开座位也能知道谁在等你」这个诉求可以用本地通知与标题低成本满足。
- **主题与可调外观开始常态化**：Antigravity 12 月加了 `/theme` 自定义主题插件与分区设置，Herdr 有布局 / 改装画廊，说明长会话工具必须给用户可调的阅读与视觉参数，而不是只有一个审美答案。
- **权限与审批正在被产品化**：Alma 的「一键批准 / 多选回答」、Multica 的审批列、Antigravity 的 workspace trust，都说明自主权不是「开或关」，而是要在 UI 里可回答、可追溯。StarUp 的动作级自主权 + 审批作用域已在这条线上，本轮只做入口优化，不改变策略语义。
- **桌面客户端的「标配动作」趋同**：命令面板 / Quick Open、全文搜索、外观与阅读偏好、对话分支、可调排队消息，这几件事在多个产品上反复出现——它们不解决新能力，但决定长会话用起来累不累，属于「模型再强一代也还是要用」的界面层。
- **成本可见性被当作一等公民**：Mira 直接按官方 token 价做对比、T3 Code 列出「你用哪个订阅」，说明「这笔钱花得值不值」已经从后台报表走到前台入口。StarUp 的用量与成本页 + 每次调用的记账在这条线上。
- **GitHub 抓取的不稳定是本次调研的实际限制**：四个仓库的元数据通过 GitHub REST API 取到，但网页正文、CHANGELOG 与 release 页多次 10 秒超时，因此 Claude Code 与 Codex 两项只作背景，不写成 2026-12 动态结论。

### 1.2 方法与边界

- **一手优先**：能抓官方站点 homepage / docs / changelog 就抓；仓库规模用 GitHub REST API 的 `stargazers_count` / `pushed_at` / `open_issues_count` / `license` 等字段，并在正文标注取数日期。
- **star 只是关注度指标**：不等于满意度，也不代表功能质量；未关闭 issue 数同理（Orca 的 1.5 万条包含 PR 与社区讨论）。
- **区分「产品事实」与「据此做的判断」**：第 1 节是外部事实（附证据标注），第 2、4 节是 StarUp 自己的取舍，判断理由以 StarUp 的定位（本地单用户、交付可复核、模型可替换）为准。
- **不把个例当普遍性**：社区 issue、HN 帖只用来解释「痛点的形状」，不用于推断发生率。

---

## 2. 高价值发现清单（按性价比排序）

以下是本轮从多家产品的**共识项**里筛出来的、对 StarUp 本地单用户形态收益最高的一批。出处一列主要来自本轮调研记录与各产品站点自述；单个产品是否已经做到同一形态，多为`调研记录`级，未逐条复核。

| # | 发现 | 出处（调研记录） | 为什么值 | 性价比 | 本次处理 |
| --- | --- | --- | --- | --- | --- |
| 1 | ⌘K 命令面板 + 全局快捷键总览 / 序列跳转 | Orca Quick Open 等多家共识 | 命令面板是「找不到页面 / 会话」这类摩擦的通用解，前端独立可测 | 高 | 已实现 |
| 2 | 全文搜索（任务与对话标题 / 描述、消息正文 / 思考 / 工具调用） | 多家共识 | 复用 SQLite `LIKE`，不建索引、不加表；`limit` 限流即可 | 高 | 已实现 |
| 3 | 对话分叉（从某条消息起复制为新对话） | 多家对话分支共识 | 复用消息表事务化复制，能让「换条路试试」不污染原对话 | 高 | 已实现 |
| 4 | 外链图片点击加载 + 追踪像素阻断 | Markdown 渲染层的隐私共识 | 默认隐私与安全姿态，改动只在渲染组件 | 高 | 已实现 |
| 5 | 待处理标题 + 通知点击直达 | Alma「Needs you, first」等 | 把「谁在等你」推到标签页标题与系统通知这一层 | 高 | 已实现 |
| 6 | 定时任务前置检查（gate 脚本） | 定时 / CI 自动化的通用模式 | 无人值守时先在工作区确认前提，不满足就跳过、不烧模型 | 高 | 已实现 |
| 7 | 外观 / 阅读偏好（跟随系统、宽度、字号、密度、动效） | 多家共识 | 纯 localStorage + 首屏预应用，避免闪烁 | 中高 | 已实现 |
| 8 | 排队消息编辑 / 重排 | 插话 / 排队机制共识 | 复用队列纯逻辑，改文字不必重发 | 中高 | 已实现 |
| 9 | 会话 / 收件箱 snooze（稍后提醒） | 部分产品 | 需要 DB 迁移与语义对齐（何时唤醒、错过怎么算、与通知去重如何互动） | 中 | **后置** |

---

## 3. 本次已合并实现（逐项对应到代码）

| 能力 | 主要文件 | 关键行为 | 新增 / 扩充测试 |
| --- | --- | --- | --- |
| 命令面板与全局快捷键 | `web/src/components/CommandPalette.tsx`（+ `.css`）、`web/src/components/layout/AppShell.tsx`、`web/src/App.tsx` | `Ctrl/⌘+K` 打开；搜索 + 跳转页面 + 新建对话 + 切换主题；底部「交给智能体」建新对话并写入服务端草稿后再跳转；`?` 快捷键总览；`G` 后接 `C/T/I/A/K/M/S`（2 秒超时）；单键快捷键忽略输入法组合态、输入框与其他已打开模态框 | — |
| 全文搜索后端 | `src/web/app.ts`（`GET /api/search`）、`src/web/store.ts`（`searchAll`）、`src/shared/apiTypes.ts`（`SearchHit` / `SearchResponse`） | `q` 为空或超过 200 字符返回 400；`limit` 规范到 1–50（默认 20）；`LIKE` 通配符转义；任务与未归档对话按标题 / 描述命中优先，剩余额度给消息（正文 / 思考 / 工具调用），步骤与子代理会话不参与 | `src/web/__tests__/search.test.ts` |
| 对话分叉与消息操作 | `src/web/store.ts`（`forkSession`）、`src/web/app.ts`（`POST /api/sessions/:id/fork`）、`web/src/api.ts`、`web/src/components/chat/MessageItem.tsx`、`web/src/components/chat/ChatPanel.tsx` | 可选 `{ messageId }`，缺省复制全部；标题加「（分支）」并截断；复制消息与附件文件到新会话附件目录；不继承任务状态 / 预算 / worktree；仅 `kind='chat'` 可分叉，其余 409；`messageId` 不属于该会话返回 400；消息操作条提供「从此处分叉对话」与「复制消息」 | `src/web/__tests__/session-fork.test.ts` |
| 排队消息编辑 / 重排 | `web/src/components/chat/QueuedMessages.tsx`、`web/src/lib/taskChatQueue.ts`、`web/src/components/chat/ChatPanel.tsx`、`web/src/pages/TaskPage.tsx` | 对话页与任务页共用一个列表组件：上移 / 下移、内联编辑（Enter 保存、Esc 取消）、移除；在途（插话中 / 自动发送中）的条目不可移动、编辑或移除 | `src/web/__tests__/task-chat-composer.test.ts`（扩充） |
| 外观与阅读体验 | `web/src/hooks/useTheme.tsx`、`web/src/hooks/useReadingPrefs.ts`、`web/src/lib/readingPrefs.ts`、`web/src/styles/reading.css`、`web/public/theme-init.js`、`web/src/pages/SettingsPage.tsx`、`web/src/components/Markdown.tsx`（+ `markdown.css`） | 主题 `light` / `dark` / `system`（监听 `prefers-color-scheme`）；阅读宽度（标准 760px / 宽屏 1040px / 铺满）、内容字号（小 / 标准 / 大）、信息密度（舒适 / 紧凑）、动效（跟随系统 / 减少动效）；偏好持久化到 `localStorage['starup.theme']` / `['starup.reading']`，首屏由 `/theme-init.js` 预应用避免闪烁；Markdown 中跨源 http/https 图片显示「外部图片 · 点击加载」与目标主机名，点击才请求，宽高均 ≤2px 的追踪像素直接阻止，同源 / 相对 / `data:` / `blob:` 图片照常渲染 | —（纯前端逻辑，Jest 根目录不含 `web/`，本轮未加前端测试） |
| 待处理信号与通知 | `web/src/lib/attention.ts`、`web/src/App.tsx`、`web/src/lib/browserNotify.ts`、`web/src/components/layout/AppShell.tsx`、`desktop/inbox-notify.ts`、`desktop/main.ts`、`desktop/preload.ts`、`web/src/lib/desktopCompanion.ts`、`web/src/types/desktop.d.ts` | 标签页标题 `(N) 待处理 · <页面> · StarUp`（>99 显示 `99+`，计数由 AppShell 轮询 `GET /api/inbox` 写入共享状态）；侧栏底部开关浏览器通知（`localStorage['starup.browserNotify']`，仅窗口 `hidden` 且权限 `granted` 时对新出现的收件箱事项发通知，点击跳 `/chat/:id` / `/tasks/:id` / 收件箱）；桌面端原生通知点击改为直达 `open-task:<id>` 或 `open-session:<id>`，没有可定位目标时回退收件箱 | `src/web/__tests__/attention.test.ts`、`src/web/__tests__/browser-notify.test.ts`、`desktop/__tests__/inbox-notify.test.ts` |
| 定时任务前置检查（gate） | `src/web/scheduler.ts`、`web/src/pages/SchedulesPage.tsx`、`src/web/types.ts`、`web/src/types.ts`、`src/shared/apiTypes.ts` | 新建 / 编辑调度时可填「前置检查脚本」（`gateCommand`，最长 2000 字符）；每次触发（含手动立即运行）先在工作区经 `runControlledExec` 执行，60 秒超时；退出码 0 才创建任务 / 发起对话，否则写一条 `skipped` 运行记录并跳过本次（不调用模型、不增加连续失败计数、不触发自动暂停）；执行出错 / 超时同样记为跳过并带上可读摘要 | `src/web/__tests__/schedule-gate.test.ts` |

---

## 4. 未采纳 / 后置项与理由

| 候选 | 出处（调研记录） | 结论 | 理由 |
| --- | --- | --- | --- |
| 会话 / 收件箱 snooze（稍后提醒） | 部分产品 | 后置 | 需要新增表或迁移，且「何时唤醒、错过怎么算、与通知去重如何互动」的语义要先定清楚，否则容易变成安静丢消息 |
| 跨模型自动兜底（失败自动换下一家模型） | 多家在推 | 不做（默认关闭） | 静默换模型会破坏成本归因与「同一步骤固定模型」的可复现性；限流已有等待自愈，其余失败应显式暴露给用户 |
| Skills / 快捷提示词 | Multica、Antigravity 等 | 不做 | StarUp 已主动下线 Skills 页；提示词属于「模型变强后贬值」的壳功能，长期记忆 + 习惯档案已覆盖同类需求 |
| 移动端 / 远程控制 / 团队看板 | T3 Code、Herdr、Alma、Multica、Antigravity | 不做 | 战略级投入，与「本地单机、数据在自己机器上」的定位冲突；涉及公网鉴权与账号体系 |
| Herdr 式终端复用与 OSC 状态协议 | Herdr | 不做 | 形态不同：StarUp 是桌面 / Web 看板 + 本地受控执行，不把终端会话当一等公民；只借用「谁在等你」这个信号，落到标题与通知 |
| MCP elicitation（服务端向用户补问） | 协议演进 | 后置 | 中等成本，需要 UI 与等待链路配套；当前已有 `ask_user` 与审批等待机制覆盖主要场景 |
| 轮级文件检查点 / rewind | Claude Code 等 | 后置 | 中高成本；StarUp 已有看板任务的步骤级检查点与 Git 回滚，轮级快照会放大磁盘与合并复杂度 |
| Web 未读归档 / 已读流 | Multica 收件箱 | 后置 | 先有「待处理计数 + 通知直达」，再做已读 / 归档，避免在缺少真实使用数据时定义一套状态机 |

判断口径统一为三条：**是否与「交付可复核」有关**、**是否会在模型变强后贬值**、**是否能在不改执行架构的前提下独立验证**。三条都成立的才进入本轮；只满足「别家也有」的，一律只记录、不动手。

---

## 5. 验证记录

实现阶段的验证（由实现 / 合并流程执行，引自任务记录；本文档子代理为纯文档改动，**未重跑构建与全量测试**）：

| 命令 | 结果 |
| --- | --- |
| `npm run build` | 通过（后端 TypeScript 编译 `dist/`） |
| `npx tsc -p web/tsconfig.json --noEmit` | 通过（前端类型检查无错误） |
| `npm run web:build` | 通过（Vite 生产构建） |
| `npm test` | 全量 **131 suites / 1771 tests** 通过；过程中一次全量运行曾出现 1 例偶发失败，重跑通过（未定位到确定性缺陷，记录在此备查） |

文档侧的核对（本文档子代理实际执行）：

- 逐项把第 3 节的「主要文件」与「关键行为」对照源码与 `git diff --stat c951414..HEAD` 复核（`app.ts` 的 `/api/search` 与 `POST /api/sessions/:id/fork`、`store.ts` 的 `searchAll` / `forkSession`、`scheduler.ts` 的 `gateCommand` / `SCHEDULE_GATE_TIMEOUT_MS = 60_000` / `MAX_GATE_COMMAND_CHARS = 2000`、`readingPrefs.ts` 的默认值、`Markdown.tsx` 的图片分类、`AppShell.tsx` 的浏览器通知开关、`desktop/main.ts` 的点击直达）。
- 第 3 节列出的 7 个新增 / 扩充测试文件均存在于工作树（`src/web/__tests__/{search,session-fork,schedule-gate,attention,browser-notify,task-chat-composer}.test.ts`、`desktop/__tests__/inbox-notify.test.ts`）。
- 本文档引用的仓库内文件路径均已核对存在。

---

## 6. 参考链接

官方站点 / 文档（`已复核` 者在本轮重新抓取过）：

- Orca — <https://orca.dev> ；<https://github.com/stablyai/orca> ；<https://orca.org.cn>（中文文档站，仅搜索摘要）
- T3 Code — <https://t3.codes> ；<https://github.com/pingdotgg/t3code>
- Herdr — <https://herdr.dev> ；<https://herdr.dev/zh-cn/docs/install/> ；<https://github.com/herdrdev/herdr>
- Multica — <https://multica.ai/zh> ；<https://github.com/multica-ai/multica>
- Alma — <https://alma.now> ；<https://github.com/yetone/alma>
- Mira（闭源，第三方 / 厂商站点）— <https://mira.pro/zh> ；<https://mira.pro/zh/download>
- Claude Code — <https://github.com/anthropics/claude-code>（本轮抓取超时，CHANGELOG 未核对）
- Codex — <https://github.com/openai/codex>（本轮抓取超时，release 未核对）
- DeepSeek Harness — <https://github.com/deepseek-ai/deepseek-harness>
- Antigravity — <https://antigravity.google/changelog>（跳转到 <https://antigravity.google/docs/changelog/>）

GitHub REST API（2026-12-31 取数）：`/repos/stablyai/orca`、`/repos/herdrdev/herdr`、`/repos/deepseek-ai/deepseek-harness`、`/repos/yetone/alma`。

仓库内既有调研（StarUp 自己的文档）：

- [research/positioning-2026-12/README.md](../positioning-2026-12/README.md) 与 [02-market-harness-agents.md](../positioning-2026-12/02-market-harness-agents.md)
- [research/next-phase/starup-4.0-collaboration.md](../next-phase/starup-4.0-collaboration.md)
- [research/next-phase/starup-5.0-scheduled-automation.md](../next-phase/starup-5.0-scheduled-automation.md)
- [research/next-phase/community-pains.md](../next-phase/community-pains.md)、[oss-products.md](../next-phase/oss-products.md)

说明：GitHub 网页正文、CHANGELOG 与 release 页面在本轮多次抓取超时（10 秒），因此 Claude Code、Codex 两项的 2026-12 动态标为`未核实`；Mira 为闭源产品，功能与价格描述全部来自厂商站点与第三方内容，标为`未核实 / 第三方`。其余产品的「调研记录」条目来自本轮调研过程与上述仓库内调研文档，未逐条重新抓取核对，引用时请保留此区分。
