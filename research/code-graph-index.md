# 大型代码库理解与检索：调研、方案取舍与落地

> 调研时间：2026-12-24。外部链接与数字均来自当时可访问的公开资料；厂商自报的收益不是 StarUp 的实测结果。
> 对应版本：StarUp 3.0.0（代码图谱 / CodeGraph）。

## 1. 问题与目标

大型仓库里，Agent 的主要浪费不是「模型不会写」，而是**找代码**：

- `grep_search` 命中大量同名符号，Agent 逐个 `read_file`，上下文被整文件占满；
- 只看当前文件会漏掉跨文件调用者、barrel 再导出、别名导入与测试；
- 每次请求重新从零浏览目录，仓库越大定位越慢、Token 线性增长。

目标是让 Agent **先看预算内的仓库地图，再按需查符号、追踪引用、取最小上下文**，把「整库浏览」变成「索引定位 → 精确读取」，同时明确静态索引的边界，不把猜测当精确结论。

## 2. 业界与论文做法

| 项目 / 论文 | 做法 | 可借鉴 | 局限 |
| --- | --- | --- | --- |
| [Aider repository map](https://aider.chat/docs/repomap.html) | tree-sitter 抽取类/函数签名，以文件为节点建立引用图并做图排序（PageRank），按 Token 预算裁剪；默认约 1k Token，随对话状态动态调整 | 仓库地图应是**有预算的摘要**而不是文件清单；按图重要性取核心符号 | 地图只是提示，不能替代精确引用查询；依赖 tree-sitter 语言包 |
| [Sourcegraph SCIP](https://sourcegraph.com/blog/announcing-scip)（[源码](https://github.com/sourcegraph/scip)） | 基于 Protobuf 的精确代码导航索引格式，以可读符号 ID 表达定义与引用；官方报告压缩后索引约为等价 LSIF 的 1/4，处理更快 | 精确导航需要稳定的符号身份与定义/引用数据模型；索引应可增量 | 需要语言专用 indexer（scip-typescript、scip-java 等）与类型/构建信息，接入成本远高于语法级索引；SCIP 本身是格式，不是开箱即用的 Agent 检索服务 |
| [Cursor 大型代码库安全索引](https://cursor.com/blog/secure-codebase-indexing) | Merkle tree 精确识别变化；文件切成语法块生成向量、按块内容缓存嵌入；团队索引复用配内容证明防越权 | 只同步变化路径；块级增量缓存；派生索引可重建 | 依赖云端向量索引与嵌入服务；StarUp 面向本机、不能假定有嵌入模型或允许源码外传 |
| [Serena](https://github.com/oraios/serena)（[包信息](https://pypi.org/project/serena-agent/)） | 通过语言服务器（LSP）提供符号级查找、引用、编辑与重构工具，通过 MCP 暴露给 Agent | 符号级工具比原始行号/正则更适合 Agent；可逐步接入 LSP 提升精度 | 需要为每种语言启动与维护 LSP；冷启动、内存与项目配置成本高 |
| [Claude Code 代码智能插件](https://code.claude.com/docs/en/plugins/code-intelligence) | 通过 LSP 语言服务器插件提供符号导航与编辑后诊断 | 精确导航与诊断应作为可选增强层 | 依赖各语言服务器可用性；非所有环境/会话都启动 |
| [LocAgent（ACL 2025）](https://aclanthology.org/2025.acl-long.426/)（[代码](https://github.com/gersteinlab/LocAgent)） | 把代码库解析为有向异构图（文件、类、函数、调用、导入等），Agent 沿图多跳定位；论文报告相对 SOTA 专有模型约降低 86% 成本并提升文件级定位 | 实体 + 关系图比纯文本块更能支撑多跳定位；定位是独立且值得优化的子问题 | 论文使用自有模型/框架与基准，收益不可直接外推到任意 LLM；构图需要语言解析 |
| [RepoGraph（arXiv:2410.14684）](https://arxiv.org/abs/2410.14684)（[代码](https://github.com/ozyyshr/RepoGraph)） | 仓库级代码图作为即插即用模块，为 SWE-bench 上四类 agent 方法提供仓库导航 | 仓库图是**增强现有 Agent** 的插件，而非要求替换 Agent 框架 | 研究设置与工程运行时不同；构图与查询仍有成本 |
| [cgraphy（Zenodo 预印本）](https://zenodo.org/records/21422935) | Token 预算化的代码知识图，研究哪些图信号真正值得花 Token；含按预算读取符号、改动影响面、diff-to-symbol 审查等 | 不是所有图关系都值得注入上下文；应按预算与用途筛选；影响面/审查是直接场景 | 预印本与新系统，生态与独立复现有限；StarUp 不采用其可选嵌入/外部协议 |
| [Repository Map Pattern](https://github.com/agentpatterns-ai/website/blob/main/context-engineering/repository-map-pattern.md) | 总结「解析 → 排序 → 适配预算」三段式模式 | 清晰的实现阶段划分与预算意识 | 模式文档，不是完整运行时 |
| [dekko](https://pypi.org/project/dekko/) | 离线 tree-sitter 扫描生成 MAP.md / map.json，含目录概览、中心性排序、函数签名与调用关系 | 静态索引可以不调用模型、可离线产出；Agent 可按需读地图 | 以 tree-sitter 与预生成文件为主；不覆盖本机 UI 与运行时工具治理 |
| [ast-grep](https://ast-grep.github.io/) / [Zoekt](https://github.com/sourcegraph/zoekt) | AST 结构搜索 / 基于 positional trigram 的代码全文索引 | 文本/词法检索与结构检索互补；后续可替换/增强 StarUp 的截断式词法索引 | 单独使用仍返回命中集合，需要 Agent 二次阅读；Zoekt 索引体积与接入复杂度不适合直接内嵌 |
| [CodeRAG-Bench](https://aclanthology.org/2025.findings-naacl.176/) / [RepoBench](https://arxiv.org/abs/2306.03091) | 代码检索与仓库级补全评测 | 评价索引要看真实仓库任务，而不只看命中速度 | 基准并非 StarUp 工具链；不能把其分数当成本产品指标 |

补充：[Augment Context Engine MCP](https://www.augmentcode.com/blog/context-engine-mcp-now-live) 将语义检索以 MCP 形式提供给 Claude Code、Cursor、Codex 等，厂商自报基准提升 70%+ 并提供本地/远程模式；该数字是厂商声明，StarUp 未复现。它说明「上下文引擎可作为独立层服务多个 Agent」，而 StarUp 的差异化在于**本机、无额外嵌入服务、与 Agent/只读子代理/预算直接集成**。

## 3. 关键结论

1. **仓库地图必须受 Token 预算约束。** 全库文件树或全量符号列表本身就会成为新的上下文负担；应先排序（中心性 + 生产代码优先）再裁剪。
2. **检索、引用、上下文是三种不同查询。** 一个 `grep` 工具无法同时做好「找名字」「找所有调用者」「给我修改所需的邻域」。
3. **「不漏引用」靠导入/再导出绑定，而非字符串匹配。** 别名导入、默认导出改名、barrel 文件是常见漏点；跨文件调用需要解析本地模块路径（含 tsconfig paths / package exports 支持）。
4. **增量优先，派生数据可丢弃。** 索引是缓存而不是事实来源；文件变化后只重解析变化文件，损坏时能重建。
5. **精度必须标注，不能伪装。** 语法级 / 词法级结果与编译器级 LSP 结果不是一回事；展示置信度与覆盖范围，让 Agent 自己决定是否精读验证。
6. **不要在首版引入重依赖。** 本地嵌入模型、LSP 全语言托管、外部图数据库都会提高部署成本与失败面；先把 AST/词法级图谱、预算化地图和紧致查询工具做好，再演进。

## 4. StarUp 的改造计划与落地状态

| 阶段 | 内容 | 状态 |
| --- | --- | --- |
| R1 调研与方案 | 阅读 Aider、SCIP、Cursor、Serena、LocAgent、RepoGraph 等资料，确定本机无外部服务的架构 | 已完成（本文） |
| R2 解析与存储 | TS/JS/TSX/Vue/Svelte 用 TypeScript 编译器 API 语法级抽取；其余支持语言用逐行词法启发式；SQLite 按工作区持久化，mtime/size 增量同步、原子更新 | 已完成 |
| R3 图与地图 | 本地导入解析、别名 / 默认导出 / 再导出、调用边、PageRank 核心度、按 Token 预算渲染仓库地图 | 已完成 |
| R4 Agent 工具 | `code_search`、`code_references`、`code_context`、`code_impact`；按需检索（仓库地图不再自动注入）；对话 / 任务 / 只读子代理可用，禁用时完全不暴露 | 已完成 |
| R5 API 与前端 | 6 个 `/api/code-index*` 接口；「编排 → 代码图谱」页面（依赖星图/全局图、聚焦、搜索、健康度、设置） | 已完成 |
| R6 验证与交付 | 后端单测 / 集成 / HTTP 测试、TypeScript 检查、前后端构建、Chrome 真实页面验收、README 与调研文档 | 已完成（命令与验收记录见最终交付说明） |
| R7 后台构建与写入性能 | 重建 / 同步迁入 `worker_threads`，接口立即返回任务快照；词项写入改为 TEMP 暂存表 + 全局排序合并；任务失败可在页面重试 | 已完成 |

当前未做、留作后续的增强：LSP/SCIP 精确层（逐步按语言接入，优先 TypeScript / Python）、全语言 tree-sitter 解析、基于嵌入的语义检索、大仓库分片并发解析、Merkle 级内容哈希与增量团队复用。它们在有明确需求与可用依赖时再引入，不阻塞当前版本。

## 5. 落地实现

### 5.1 存储与增量

- 每个工作区一个 SQLite：`<dataDir>/code-index/<sha1(realpath)> .db`；WAL 模式、最多保留 4 个打开句柄（LRU）。
- `meta` 保存 schema / revision / builtAt / updatedAt / 上次同步信息；`files` 保存每个文件的符号、导入、外部依赖、引用计数、调用计数与解析错误（JSON 列）；`terms WITHOUT ROWID` 作为词法倒排（term, path, line）。
- 增量基于文件 `mtime` + `bytes`：只对新增/变化的文件重新解析并替换其行；删除不存在的文件；未变化文件直接跳过。文件扫描默认跳过依赖、构建产物、虚拟环境、版本库元数据等，默认上限 20,000 文件、单文件 512 KiB、总量 96 MiB，超出在状态中标记 `truncated/skipped`。
- 索引是派生的：打开失败的只读路径按未索引处理，写路径尝试清理一次重建；全量重建只删除该工作区自己的索引文件。文件写回使用事务，对外 revision 只在同步完成后推进。
- 后台任务：编译运行时由 `codeIndexWorker.ts` 在独立 `worker_threads` 线程中执行重建 / 同步；`startBackgroundRebuild` / `startBackgroundSync` 立即返回 `syncing: true` 的状态快照（含 `jobMode`、`jobStartedAt`）并通过回调广播完成。同一工作区重复启动会复用进行中的任务，任务期间对图谱/搜索的查询会被明确拒绝，避免读到半成品；失败原因截断后保留在 `jobError`，下一次启动时清除。测试 / 未编译环境没有 worker 文件时退化为同步执行并保留旧契约。
- 词项写入：`terms(term, path, line) WITHOUT ROWID` 的主键决定了按源文件顺序直接写入会产生随机 B 树插入（批量无序直插甚至比逐行更慢）。现在先在无索引的 `TEMP` 暂存表批量写入，事务末尾用 `INSERT ... SELECT ... ORDER BY term, path, line` 一次并入主表；实测 232,500 行词项写入约 1.06s → 0.85s，整仓构建主要耗时仍是读取与语法解析，因此端到端收益有限，真正的体验改善来自主线程不再被阻塞。

### 5.2 解析与图

- 解析入口 `src/web/codeIndexParser.ts`：`parseSourceFile` 返回 `FileIndexData`（符号含名称/种类/行号/签名/parent/exported/isDefault）、导入绑定（named/default/namespace/reexport 与 local 别名）、外部模块、标识符引用行、调用行及摘要。
- `src/web/codeIndexGraph.ts`：`compileGraph` 解析相对导入、tsconfig `paths`/baseUrl 与常见扩展映射，生成：`importOut` / `importIn`、跨文件 `callEdges`（含 high/medium 置信度）、按导入/调用权重计算的 PageRank 核心度（测试文件降权）以及图谱边。
- 仓库地图 `renderRepoMap`：先写固定头部和使用说明，再按核心度列举文件与最多 7 个关键符号（签名压缩至 110 字符），逐行累加 `estimateTokens`，超出预算即停止并给出省略数量提示；极度紧凑预算回退为一行说明或空字符串。默认预算 800，可设置 200–4000（前端提供 400/800/1200/2000）。
- 解析器与图编译器都不执行项目代码、不联网、不做类型检查。非 TS 语言为词法级；因此界面与工具都标明置信度，不承诺编译器精度。

### 5.3 运行时与 Agent 集成

- `CodeIndexService`（`src/web/codeIndex.ts`）封装设置（仅 `enabled` 开关）、索引生命周期、同步、重建、状态/使用统计、`graph`、`search`、`references`、`codeContext`、`impact`；同步提供 `renderSearchResult` / `renderReferences` 的紧凑文本输出。仓库地图自动注入已移除，相关预算设置与统计字段不再保留。
- `src/web/tools.ts` 声明四个工具：`code_search`（auto / symbol / text / regex，可按路径过滤，最多 50 条；多词查询全词无命中时按相关性回退）、`code_references`（定义、引用、调用者、导入、再导出，含置信度，最多 100 条）、`code_context`（文件大纲、聚焦符号片段、邻接依赖与调用者，受上下文预算裁剪）、`code_impact`（反向依赖闭包与测试建议）。均为只读，不需要写权限或执行权限，代码分类为 search/read 类。
- `src/web/policy.ts` 将工具加入 `AUTO_TOOLS`，并加入只读委托工具集 `DELEGATE_READONLY_TOOL_NAMES`；`src/web/runner.ts` 在工具集构建时按全局「代码图谱启用」开关决定是否暴露代码工具，并在系统提示词注入行为提示；运行时把当前工作目录交给 `CodeIndexService`，以 TTL 轻量同步后执行查询；对话 / 任务 / 只读子代理中的每次 Agent 工具调用都记录到所属工作区的用量统计（次数、输出字符、按整文件读取估算的节省字符与 Token），UI 的 HTTP 搜索不冒算 Agent 用量。
- 统计归属与 worktree 复用：用量与活动按 `usageRoot` 写入所属工作区索引库，隔离 worktree 会话的调用会汇总到工作区页面；首次为 worktree 建索引时从工作区现有索引库播种，并用文件内容哈希跳过内容未变化的文件，只重解析真正变化的文件。
- 只读子代理：白名单加入代码工具后，子代理可在自身独立上下文中做代码定位，但依然不能写文件、执行命令或继续委派；对话、流程主控与验证会话按各自模式正常使用。

### 5.4 API 与页面

- `app.ts` 暴露：`GET /api/code-index?workspaceId=`（状态）、`POST /api/code-index/rebuild`、`POST /api/code-index/sync`（均立即返回后台任务快照，完成后 SSE 通知）、`POST /api/code-index/config`、`GET /api/code-index/graph`、`GET /api/code-index/search`。所有接口校验工作区存在与路径归属，错误转成明确 JSON 错误，不泄漏堆栈。
- 前端「编排 → 代码图谱」：`web/src/pages/CodeGraphPage.tsx` + `components/codegraph/{GraphCanvas,SearchPanel,SettingsPanel}.tsx` + `styles/codegraph.css`；路由 `/codegraph`，导航图标 `Network`。页面包含工作区选择、索引状态/健康度与语言分布、SVG 依赖图、符号检索、设置卡与使用量统计；无索引时只引导手动建立，不自动触发重建。
- 图谱为确定性布局：文件按顶层目录分簇，宽屏双簇并排/多簇椭圆环绕，簇内向日葵式散点 + 局部斥力消除重叠；最多展示 80 个核心文件，悬停/点击显示详情与邻接高亮，点击节点按一跳邻域聚焦（聚焦视图将中心节点置中、邻居均布在椭圆环上）。

## 6. 验证与局限

- 自动化覆盖（`src/web/__tests__/codegraph.test.ts` + 更新后的 `delegation.test.ts`）：状态只读、首次重建、忽略目录、增删改增量同步、原型属性名安全、符号/文本/路径/正则搜索、定义/导入/调用/再导出与调用者、别名与 barrel 链、上下文裁剪、地图预算与开关、图谱聚焦与自动建索引、设置持久化与校验、损坏库重建、工具声明与只读白名单、运行时查询和用量统计、HTTP API 契约，以及后台任务的运行中快照 / 查询保护 / 重复触发复用 / 完成回调 / 失败记录与重试 / 关闭后忽略迟到结果。
- 浏览器验收：在隔离数据目录和端口启动构建产物，用真实 Chrome 打开页面，验证图谱渲染、聚焦、搜索、设置、无控制台/页面错误；具体命令与结果记录在交付说明中。
- 明确局限：
  - 非 TS/JS 语言为词法启发式，可能漏掉复杂实例化调用、动态导入、运行时字符串调用与反射；引用结果标注置信度，关键改动仍需测试验证。
  - 不做类型检查/跨包编译分析；路径别名支持常见配置形态，不保证覆盖所有 Monorepo 工具约定。
  - 后台任务目前由单个 worker 串行执行（不并发解析），超大仓库首次索引仍需等待数秒到数十秒，只是不阻塞 Web 界面；超过文件/体积上限时明确提示截断，不保证未索引部分可查询。
  - 地图与工具节省量是按整文件读取的估算，不是厂商账单，也不代表实际模型计量；不要将其当作精确成本数据。
  - 本机索引包含源码符号与摘要，位于数据目录，不加密；与 `web.db` 一样应依赖本机账户与磁盘安全，不上传外部服务。

## 7. 参考链接

1. Aider Repository map — https://aider.chat/docs/repomap.html
2. Sourcegraph SCIP — https://sourcegraph.com/blog/announcing-scip ；https://github.com/sourcegraph/scip
3. Cursor Secure codebase indexing — https://cursor.com/blog/secure-codebase-indexing
4. Serena — https://github.com/oraios/serena ；https://pypi.org/project/serena-agent/
5. Claude Code code intelligence plugins — https://code.claude.com/docs/en/plugins/code-intelligence
6. LocAgent, ACL 2025 — https://aclanthology.org/2025.acl-long.426/ ；https://github.com/gersteinlab/LocAgent
7. RepoGraph — https://arxiv.org/abs/2410.14684 ；https://github.com/ozyyshr/RepoGraph
8. cgraphy — https://zenodo.org/records/21422935
9. Repository Map Pattern — https://github.com/agentpatterns-ai/website/blob/main/context-engineering/repository-map-pattern.md
10. dekko — https://pypi.org/project/dekko/
11. ast-grep — https://ast-grep.github.io/ ；Zoekt — https://github.com/sourcegraph/zoekt
12. CodeRAG-Bench — https://aclanthology.org/2025.findings-naacl.176/ ；RepoBench — https://arxiv.org/abs/2306.03091
13. Augment Context Engine MCP — https://www.augmentcode.com/blog/context-engine-mcp-now-live
