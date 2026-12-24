# StarUp 5.1 Web 性能优化报告

## 摘要

本轮针对星标在反馈中提出的「提升性能 300%、精简代码 50%」做了一次面向真实瓶颈的优化：先用可复现基准与审计定位热点，再分别处理后端读路径、启动路径和前端首屏/渲染路径。

| 指标（400 任务合成数据集） | 优化前 | 优化后 | 变化 |
| --- | ---: | ---: | ---: |
| 12 个读端点平均延迟之和 | 338.28 ms | 59.96 ms | **5.64×** |
| 读接口吞吐（12 端点各 9 次） | 2.96 req/s | 16.68 req/s | **+463%** |
| 启动到健康检查 | 892.5 ms | 695 ms | **-22%** |
| `/api/workspaces` 平均延迟 | 219.07 ms | 1.26 ms | **173.9×** |
| `/api/inbox` 平均延迟 | 28.23 ms | 8.25 ms | **3.4×** |
| `/api/metrics` 平均延迟 | 27.53 ms | 10.31 ms | **2.7×** |
| 首屏全局 CSS（raw / gzip） | 333,820 B / 51,751 B | 43,279 B / 8,700 B | **-87% / -83%** |
| Markdown JS chunk（raw / gzip） | 348,206 B / 105,545 B | 297,060 B / 93,570 B | **-14.7% / -11.3%** |

关于「代码精简 50%」：本轮清理了经静态检索确认无引用的辅助导出、别名包装与死 CSS，后端源码净减约 110 行，前端把原本一次性加载的全量样式拆分为按路由加载，并删除了确认没有引用的规则（整个改动 +1136 / -1241，净减约 100 行）。要再减少 50% 总行数（约 3 万行）只能删除仍然承载产品功能的模块（看板、定时任务、代码图谱、自迭代、验收报告等），会直接破坏现有能力，因此没有为凑指标而强删。性能收益主要来自消除重复查询、重复 Git 进程与重复打包，而不是靠删功能换来的。

## 基准方法

- 脚本：`scripts/bench-web.cjs`，在独立数据目录生成 400 个任务、每任务 24 条消息 / 6 个步骤 / 80 条事件 / 4 次运行 / 2 个产物，并建立一个合成工作区。
- 每个端点预热 2 次后采样 9 次，报告 mean / p50 / min / max / rps / 响应字节；12 个端点覆盖 `/api/health`、`/api/tasks`、`/api/sessions`、`/api/boards`、`/api/inbox`、`/api/metrics`、任务 workflow、会话详情、事件增量、`/api/agents`、`/api/workspaces`、`/api/settings`。
- 运行命令：`node scripts/bench-web.cjs --label <label> --data .starup/perf-<n>-data --out .starup/perf-<n>.json --tasks 400 --port 3299`；原始结果见 `research/next-phase/perf-5.1/`（`baseline.json`、`opt1.json`、`opt2.json`），基准数据目录已被 `.gitignore` 排除。
- 环境：Windows、Node 24.22.3、本机回环；前后端同一台机器、同一数据规模，仅代码版本不同。数据集包含 400 个任务和 1 个合成工作区。每轮基准会新建数据目录，因此不同轮次的时间戳和少量数据字段长度可能不同；为确认没有靠删除字段换速度，另用同一份基线数据分别启动优化前后服务，`/api/tasks` 响应字节数（543,783 B）与 SHA-256 完全一致。绝对毫秒数会随机器负载浮动，重点看同一轮采集的相对变化与数据结构层面的根因。

## 后端：定位与优化

### 1. 工作区列表：`/api/workspaces` 219 ms → 1.26 ms（Git 缓存已命中）

审计发现工作区列表为了展示 Git 状态，每次请求都启动 `git` 子进程（`getGitInfo` / 分支探测），单工作区的延迟就达到 219 ms，瓶颈是进程创建和磁盘 IO，而不是任务数量。优化为按规范化目录缓存 Git 状态与默认分支探测结果（TTL 10 秒），工作区增删改时主动失效，同一轮请求内相同目录只探测一次。因此上表的 1.26 ms 是缓存已命中时的均值；冷路径仍会执行一次 Git 探测，本机单工作区约 200 ms；外部手工改仓库状态最多延迟 10 秒反映到列表。工作区数量越多或目录越慢，冷路径节省越明显。

### 2. SQLite 预编译语句缓存：消除 200+ 处重复 prepare

`WebStore` 原先每个查询方法直接调用 `this.db.prepare(sql)`，读路径每次请求都重新编译 SQL。新增有界 LRU 预编译缓存（512 条，按 SQL 文本命中，超出淘汰最久未使用项），统一通过 `this.stmt(sql)` 取语句；写事务仍使用事务内的显式语句。覆盖 `src/web/store.ts` 中单行与链式多行共 200 余处 `prepare` 调用。

### 3. 请求内批量上下文：不再在循环里逐条查库

任务列表、看板、收件箱、产品度量原来各自在循环中读取会话、步骤、审批、模型配置与阶段输入，同一个任务在多个接口里被重复组装。抽出共享的 `loadTaskBatchContext`：一次请求内用 IN 查询批量读取任务、步骤摘要、审批、模型配置、看板与阶段输入，并在任务列表、看板、收件箱与 `/api/metrics` 间复用。

- 步骤摘要只读取 `task_id, seq, title, status`，不再把每个步骤的 `instruction`、`output` 等长文本 JSON 整行取出再解析（`listPlanStepSummaries`）。
- 模型配置与阶段输入按请求复用，避免每个任务重复读取设置与解析配置。
- `adoptOrphanTasks` 在 `GET /api/boards` 这类读路径上先做一次存在性检查，没有孤儿任务时不再进入写事务。
- `TaskEventLog.record` 的序号分配统一收口到 `WebStore.insertTaskEvent`，不再绕过 store 直接 `prepare`；序号本身仍由 `SELECT MAX(seq)` 计算，这一项属于封装整理，不计入性能收益。

### 4. 任务事件索引与聚合改写：指标与收件箱提速

`task_events` 是任务数增长后最先膨胀的表（400 任务 × 80 事件 = 32,000 行）。新增迁移索引：

- `idx_task_events_started(started_at DESC)`
- `idx_task_events_actor_type(actor_kind, type, task_id)`
- `idx_task_events_type_task(type, task_id)`
- `idx_task_events_type_started(type, started_at DESC)`

`getTaskEventEngagementStats` 由扫描全部事件并在 JS 中聚合，改为两条覆盖索引聚合查询（按 `actor_kind='user'` 统计人工参与任务数，按 `type='plan_edited'` 统计改过计划的任务数）后在 JS 合并；`listRecentTaskEvents` 由全表按时间排序扫描改为按事件类型各自利用 `(type, started_at DESC)` 索引取 Top-N 再归并。微基准：`loadTaskBatchContext` 9.01 → 4.08 ms，`engagementStats` 13.35 → 0.02 ms，`listRecentTaskEvents` 16.68 → 0.45 ms。

### 5. 会话列表的分支探测与启动时间

- `buildSessionListBatch` 增加分支缓存与目录存在性缓存：同一目录的会话只探测一次实际分支；目录不存在时不再为每个会话启动一次 `git`。
- 启动路径中按目录合并探测，重复的默认工作区与分支查询复用结果；实测启动到健康检查从 892 ms 降到 695 ms。
- 工作区列表的 Git 探测按目录缓存，外部状态最多延迟 10 秒，增删改工作区会立即失效。

### 6. 无引用代码清理（后端与共享类型）

`git grep` 全仓确认无引用后删除：`git.ts` 中未再使用的分支 / worktree 辅助函数（`listBranches`、`listGitWorktrees`、`removeWorktree`、`createOrSwitchBranch`）、`agents.ts` 的 `isBuiltinRoleId`、`policy.ts` 的 `policyEffectLabel`、`orchestrator.ts` 的 `summarizePlanForRunner`、`providerCatalog.ts` 的 `defaultBaseUrlForPreset`、`providers.ts` 的 `chatCompletionsUrl` 与未使用解析函数、`codeIndex.ts` 的 `supportedLanguages` 与 `resultFiles` 别名、`codeIndexGraph.ts` 的 `isResolvedLocalImport`，以及 `types.ts` 中未被引用的常量数组。保留仍被类型或业务引用的导出。

## 前端：体积、渲染与流式体验

### 1. 路由级 CSS 拆分

原先入口 `styles/index.css` 将全部页面的 CSS 静态汇入，首屏必须下载 333,820 B CSS（其中大量是设置、模型、看板、任务等尚未打开页面的样式）。改为：

- 入口只保留主题令牌、基础排版、应用壳与通用组件（`tokens/base/layout/ui/board/toast`）。
- 每个页面在自己的模块内 `import` 对应 CSS（Vite 自动拆成异步 CSS chunk，随路由懒加载）；共享选择器归并到 `ui.css` / `chat.css` / `task.css`。
- `markdown.css` 不再由入口重复引入，只跟随 `Markdown` 组件按需加载。

首屏 CSS 降至 43,279 B（raw）/ 8.7 kB（gzip），其余 14 个 CSS 文件按路由或组件按需加载。

### 2. Markdown 高亮按需语言子集

对话里的 Markdown 与高亮原本作为独立 348 KB chunk，内部引入 highlight.js 全量 `common` 语言包。现在：

- 在 `components/markdownLanguages.ts` 仅注册 32 个常用语言语法（JS / TS / JSX / TSX / HTML / CSS / JSON / Bash / Shell / Python / Go / Rust / Java / Kotlin / C / C++ / C# / PHP / Ruby / SQL / YAML / INI / Markdown / Diff / Dockerfile / GraphQL / HTTP / Lua / Makefile / Nginx / PowerShell / properties / plaintext）。
- 用基于 `lowlight.createLowlight(...)` 的轻量 rehype 插件 `rehypeHighlightSelected.ts` 替换 `rehype-highlight`，保留 `hljs-*` 输出与常见别名（ts / tsx / js / jsx / html / sh / py 等）；未知语言回退纯文本不报错，`no-highlight` 跳过。
- Markdown chunk 从 348,206 B 降到 297,060 B，gzip 105.5 KB → 93.6 KB；`lowlight` 成为直接依赖，移除不再使用的 `rehype-highlight`。

### 3. 流式 delta 合批 + 节流 Markdown

`useChatSession` 对 `text_delta` / `reasoning_delta` 按 64 ms 定时器合批更新，`tool_call_start/end` 前先 flush 保持顺序，`run_start / assistant_message / run_end / resync / snapshot` 刷新或丢弃待处理增量，卸载时清理定时器。流式期间消息只渲染保留换行的纯文本，结束后再交给完整 Markdown 渲染，避免每个 token 触发一次 Markdown 解析与高亮。

### 4. 轮询快照比较与轻量 memo

- 新增 `lib/snapshot.ts` 的 `sameSnapshot` / `keepIfSame`：对话提问轮询、收件箱与问答、看板的 5 个并发请求、任务页的 6 个 GET 与问题轮询，在内容未变化时保留旧 state 引用，避免整页重渲染。
- 消息项、收件箱卡片、看板任务卡与列组件用 `memo` 包装，传入回调用 `useCallback` 稳定；看板空列表复用同一个常量。
- 保留原有轮询间隔与隐藏标签页暂停策略。

### 5. 前端死样式清理

删除不再被任何 TSX 使用的 `.task-step-title`、`.task-hint`、`.task-diff-*`、`.task-field > .task-field-label` 子选择器，以及设置页已移除元素的 `.about-action-copied`、`.wt-card-side .cleanup-error` 等规则。

## 基准明细

| 端点 | 优化前 mean (ms) | 优化后 mean (ms) | 倍数 | 响应字节（基线 → 优化） |
| --- | ---: | ---: | ---: | ---: |
| `/api/health` | 2.23 | 1.85 | 1.2× | 165 → 157 |
| `/api/tasks` | 27.59 | 15.55 | 1.8× | 543,783 → 540,583 |
| `/api/sessions` | 21.92 | 14.58 | 1.5× | 543,786 → 540,586 |
| `/api/boards` | 2.27 | 1.10 | 2.1× | 2,386 → 2,386 |
| `/api/inbox` | 28.23 | 8.25 | 3.4× | 57,157 → 57,157 |
| `/api/metrics` | 27.53 | 10.31 | 2.7× | 1,974 → 1,974 |
| `/api/tasks/:id/workflow` | 1.73 | 1.20 | 1.4× | 9,212 → 9,212 |
| `/api/sessions/:id` | 1.99 | 1.61 | 1.2× | 1,283 → 1,275 |
| `/api/tasks/:id/events?after=75` | 0.95 | 0.92 | 1.0× | 1,949 → 1,949 |
| `/api/agents` | 3.00 | 2.31 | 1.3× | 7,797 → 7,797 |
| `/api/workspaces` | 219.07 | 1.26 | 173.9× | 753 → 749 |
| `/api/settings` | 1.77 | 1.02 | 1.7× | 1,547 → 1,539 |

两轮基准各自新建数据目录，因此上表的字节数有少量差异；同数据对比已确认响应字段与内容一致，没有通过删字段或截断数据换取速度。`/api/tasks` 与 `/api/sessions` 仍受限于返回约 54 万字节 JSON 的序列化与传输，属于规模相关的必要成本；若未来单看板超过数千任务，可进一步引入游标分页与虚拟列表。

## 回归与验证

- 后端与前端类型检查：`npx tsc --noEmit`、`npx tsc -p web/tsconfig.json --noEmit` 均通过。
- 构建：`npm run build`、`npm run web:build` 通过；`web/dist/index.html` 首屏仅引用入口 JS 与入口 CSS。
- 全量测试：`npm test -- --runInBand` 共 22 个测试套件、219 个用例通过（含本轮新增/修改后的全部后端测试）。
- 真实 Chrome 浏览器走查（临时 3298 端口 + 独立基准数据，不动本机真实数据）：
  - 对话页冷加载：只引入入口 CSS、问答组件 CSS、对话页 CSS 与 Markdown CSS；Markdown 标题 / 表格 / 列表 / 引用正常，TS 与 Python 代码块输出 `hljs-*` 高亮，未知语言保持纯文本；页面无控制台错误，1440 px 下无横向溢出。
  - 依次切换并渲染看板、收件箱、任务详情、夜航、定时任务、Agent、模型、代码图谱、Skills、MCP、记忆、用量、自迭代、设置，所有页面主标题与内容正常、无 JS 错误、无横向溢出。
  - 定时任务页冷加载后打开「新建定时任务」弹窗，表单与预览区样式正常；收件箱冷加载渲染 200 张卡片。
  - 截图见 `research/next-phase/assets/starup-5.1-chat-performance.png` 与 `starup-5.1-schedule-modal.png`。

## 后续可选优化

1. **HTTP 条件请求与 gzip**：`/api/tasks`、`/api/sessions` 响应体积大，可加 ETag / If-None-Match 或压缩中间件，进一步降低轮询带宽与序列化成本（需处理 SSE 与已有流式响应）。
2. **大数据量分页与虚拟滚动**：任务/会话列表超过 2,000 条时提供分页或虚拟列表，降低首屏 JSON 与 DOM 节点数。
3. **服务端聚合指标持久化**：当前 `/api/metrics` 已降至约 10 ms，任务规模继续增长后可将按日统计预计算到汇总表。
