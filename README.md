# StarUp

StarUp 是一个在本机运行的 AI 编程与任务工作台。Agent 在指定的工作区中读写文件、执行命令、按需加载 Skills 并调用 MCP 工具；你可以通过 Web 控制台管理对话、看板任务、Agent、模型、Skills 和 MCP，也可以在终端中使用交互式 CLI。

- **Web 控制台**：`http://127.0.0.1:3200`（默认）
- **交互式 CLI**：`npm run chat`
- **技术栈**：TypeScript、Node.js、Express、SQLite（better-sqlite3）、React、Vite

## 快速开始

环境要求：Node.js 20.19+ 或 22.12+（推荐 22/24 LTS）、npm；使用 worktree 与 Git 功能时需安装 Git。

```bash
npm install

# 可选：准备环境变量文件，也可以启动后直接在「模型」页配置
# 复制 .env.example 为 .env 并填入实际值

# 构建前后端并启动 Web 控制台
npm run web
```

启动后访问 `http://127.0.0.1:3200`，按以下顺序即可开始：

1. 在「模型」页添加 DeepSeek 或 OpenCode Go 配置，测试连接、获取模型并设为默认。
2. 在「对话」或「看板」中添加一个工作区目录。
3. 在「Agent」页选择性地创建 Agent，配置提示词、Skills 与 MCP。
4. 新建对话或看板任务，让 Agent 开始工作。

## Web 控制台

左侧导航包含：对话、看板、Agent、模型、Skills、MCP、设置。

### 对话

- 所有已登记的工作区都会显示在左侧目录列表中（包括暂无会话的空目录，显示「暂无会话」），每个目录下展开显示对应会话。看板任务会话也会出现在所属工作区下，并带有「任务」标识、看板状态与运行状态；对话页的普通会话与任务会话共用这里的目录分组，点击任意会话即可进入对话。可以新建、重命名、删除会话，并按标题搜索。
- 新建对话时选择工作区、Agent 与 Git 模式。工作区是 Git 仓库且已有提交时，默认创建独立 worktree；否则只能直接在工作区目录中运行。
- 主区域流式显示回复，支持 Markdown 与代码高亮、可折叠的思考过程和工具调用卡片（工具名、参数、结果或错误），生成过程中可随时停止。
- 对话顶部显示当前模型，可切换本会话使用的模型；右侧可展开上下文面板，查看模型来源、当前工作目录、分支、worktree 与隔离方式，并进行 Git 操作（见下文）。
- 会话消息持久化保存，刷新页面或重启服务后继续可用。同一会话同一时间只运行一轮，不同会话可以并行。

### 看板

看板把任务按七个状态分列：**讨论中、待执行、执行中、待测试、测试中、已完成、已取消**。

- 新建任务时填写标题、可选的描述、Agent 与工作区，并选择 Git 模式。新任务从「讨论中」开始。
- 任务本质上是一个绑定到工作区与 Agent 的会话。填写了描述时，创建后会把描述作为首条消息立即发给 Agent；描述留空则先创建一个空会话，稍后在任务抽屉里开始对话。
- 点击卡片在右侧抽屉中继续沟通，不会离开看板；也可以跳到完整的对话页。两者读写的是同一个会话。
- 拖动卡片可以调整状态和同列顺序，并记录状态变更历史。状态是人工标签，拖动本身不会启动或停止 AI，只有发送消息才会驱动 Agent 执行。
- 删除任务只删除卡片、会话与消息记录，不会删除工作区文件、worktree 目录或分支。

### 工作区、Worktree 与 Git

- 工作区是你登记的本地项目目录。同一个目录可以关联多个会话或任务。
- 「独立 worktree」会从基线分支创建一个独立工作目录与分支（`starup/<任务名>-<后缀>`），会话的所有文件修改都隔离在该 worktree 中；基线默认为工作区当前分支，也可以在创建时另行指定。
- 「直接模式」直接在工作区目录中运行，不创建 worktree。此模式下同一目录可能有其他会话同时工作，不提供隔离保护。
- 所有 worktree 统一放在全局 worktree 根目录下，默认位于数据目录所在盘的 `starup-worktrees` 目录（例如 `D:\starup-worktrees`；非 Windows 系统默认在 `~/starup-worktrees`）。可在「设置」中修改根目录、查看受管 worktree 的路径、关联会话、分支与状态，并进行清理。
- 对话页或任务抽屉的上下文面板提供 Git 操作：
  - **提交更改**：打开时读取 Git 状态并由 AI 起草提交信息（不自动提交），确认后在当前分支提交。
  - **合并回基线**：要求当前 worktree 与目标基线分支均无未提交改动，使用 `--no-ff` 合并；成功后自动清理已变干净的 worktree（保留分支），冲突则中止并报告。
  - **清理 worktree**：默认只允许清理干净且已合并的 worktree；支持显式选择强制清理以及同时删除分支。设置页也可以清理受管 worktree。
- 仅 worktree 模式支持「合并回基线」；直接模式只支持在当前目录提交更改。

### Agent

Agent 是可复用的配置模板，决定一次会话的身份、行为与能力边界：

| 字段 | 说明 |
| --- | --- |
| 名称、描述、图标与颜色 | 在 Agent 列表、任务卡片和对话中标识该 Agent |
| 系统提示词 | 追加到该 Agent 每一次运行的系统提示词中 |
| 模型 | 继承全局默认模型，或指定某个厂家配置与模型；会话模型可覆盖 Agent 指定 |
| Skills | 从全局已启用的**私有 Skills**中多选；**公共 Skills** 自动下发到全部 Agent，无需勾选；未全局启用的私有 Skill 不可分配 |
| MCP 服务 | 多选该 Agent 可使用的 MCP 服务；实际可用工具还需服务已启用并正在运行 |

- 同一 Agent 可用于多个工作区与多个会话，每个会话有独立的对话历史；Agent 本身不保存记忆。
- 被已有会话引用的 Agent 只能停用，不能直接删除；停用后不能再用于新建会话。
- 新建 Agent 默认勾选全部全局已启用的私有 Skills；Agent 编辑页会单独展示公共 Skills 的自动下发状态（已下发 / 全局已停用）与「自动下发 N 个」的计数。
- 在系统提示词中，Skills 只提供名称、描述与 `skillId` 目录，模型需要时调用 `load_skill` 读取正文；MCP 工具以 `mcp__<服务>__<工具>` 的名称出现。

### 模型

- 当前支持两个模型厂家：**DeepSeek**（默认地址 `https://api.deepseek.com/v1`）与 **OpenCode Go 订阅**（默认地址 `https://opencode.ai/inference/go/openai/v1`，使用 OpenAI 兼容的 Chat Completions 接口）。
- 每个厂家可保存多份配置。配置项包括 API Key、Base URL、默认模型、采样温度与最大输出 Token；可以测试连接、获取厂家模型目录，并切换当前配置使用的模型。
- 可把某份配置设为**全局默认模型**（金色星标）。模型选择优先级为：会话指定 > Agent 指定 > 全局默认。也可以手动填写模型 ID。
- API Key 保存在本机数据目录的 `web.db` 中；接口返回给前端的 Key 始终是掩码，不返回明文。
- 首次启动且数据库尚无模型配置时，StarUp 会尝试导入 `.env` 中可识别的 DeepSeek 或 OpenCode Go 配置。之后以「模型」页管理的配置为准。

### Skills

- StarUp 扫描 `<数据目录>/skills/` 下的子目录：标准的 `<skill-id>/SKILL.md`（YAML frontmatter 含 `name`、`description`，可选 `version`）会被识别；也兼容 `manifest.yaml` 配合 `PROMPT.md` 的目录形态。
- 列表与详情展示名称、描述、分类、启停状态、文件位置与完整正文（含 frontmatter 的原文）。
- **新建与手动编辑**：点击「新建 Skill」填写 ID（小写字母、数字、`-`、`_`，创建后不可修改）、名称、描述、版本、分类与 Markdown 正文，保存后在 `<数据目录>/skills/<skill-id>/SKILL.md` 创建标准 Skill；点击行内铅笔按钮或详情抽屉中的「编辑」可手动修改名称、描述、版本、分类与正文，保存直接写回磁盘（保留已有 frontmatter 中的未知扩展字段），立即生效。也可以继续手动把包含 `SKILL.md` 的目录放入 `skills/` 后刷新扫描；页面不会修改 `manifest.yaml + PROMPT.md` 形态的 Skill。
- **两种分类**：页面顶部提供「全部 / 公共 Skills / 私有 Skills」标签页与数量、启用情况统计；新建或编辑时可选择分类，列表行与详情中都会显示「公共 / 私有」徽标。
  - **公共 Skill**：全局启用时自动下发到全部 Agent，无需在 Agent 中逐个勾选；全局停用后对所有 Agent 不可见、不可调用。
  - **私有 Skill**：在 Agent 中勾选且全局启用时才加载到该 Agent；新建 Agent 默认勾选全部全局已启用的私有 Skills。
  - 分类可随时在编辑弹窗中切换：私有改为公共后会从各 Agent 的单独勾选列表中移除并改为统一自动下发；公共改为私有后不再自动下发，需要到对应 Agent 中勾选并保持全局启用才会生效。
- 启停是保存在数据库中的覆盖层，不会修改源文件；公共与私有 Skill 都支持在列表行或详情抽屉中一键启用 / 停用。只有「全局启用，并且属于公共 Skill 或已分配给当前 Agent 的私有 Skill」才会出现在系统提示词的目录中并允许 `load_skill` 读取；停用后模型看不到、也无法调用。
- **调用次数统计**：Agent 在对话或看板任务中每次成功通过 `load_skill` 读取 Skill 正文，都会把该 Skill 的累计调用次数加 1 并记录最近调用时间。Skills 列表行、详情抽屉与顶部累计值会实时更新，方便判断哪些 Skill 真正被使用；失败的调用、禁用期间的请求不计入。
- 详情页支持永久删除整个 Skill 目录，需要二次确认；删除会同时移除该目录、启停记录以及各 Agent 对它的引用。此操作不可恢复。

### MCP

MCP 页面管理当前电脑上的 MCP 服务配置与运行状态：

- **stdio**：由 StarUp 作为子进程托管启动，配置命令、参数、工作目录与环境变量。
- **Streamable HTTP / SSE**：连接已有服务，配置 URL（或 `host:port`）与自定义请求头，由 StarUp 探测连通性并列出工具。
- 每个服务有启用开关与自动启动开关。页面显示运行状态、地址或启动命令、可用工具数量和最近日志，支持启动、停止、重启、编辑与删除。Web 服务启动时会自动启动已启用且开启自动启动的服务；异常退出后不会无限重启，需要手动重启。
- 「从 OpenCode 导入」会读取本机 `~/.config/opencode/opencode.json` 中的 MCP 配置并作为新服务导入。
- MCP 工具只对同时满足以下条件的 Agent 可用：服务已启用、正在运行、已分配给该 Agent。当前只使用 MCP 的 tools 能力，不接入 resources、prompts 或 sampling。

### 设置

- 查看与修改全局 worktree 根目录（需为绝对路径）。
- 查看受管 worktree 列表：位置、分支、所属会话、仓库根目录、是否干净、已合并状态等，并清理不再需要的 worktree（已删除的目录可从记录中销账）。
- 切换深色 / 浅色界面主题，查看运行版本等信息。

## 命令行

```bash
npm run chat
```

编译后端后也可以运行 `node dist/cli/index.js`。CLI 启动时优先使用 `web.db` 中的全局默认模型配置；没有可用配置时回退到 `.env`。

CLI 提供与 Web 控制台独立的终端交互体验：

- 基于 ReAct 循环的对话与工具调用，复杂任务会自动组建 Agent Team 协作处理。
- 七层系统提示词：`AGENTS.md`、`SOUL.md`、`IDENTITY.md`、`USER.md`、工具清单、Skills 索引与运行时上下文，模板位于 `.starup/`。
- 三层记忆：会话记忆 `.starup/session/memory.md`、按 user / feedback / project / reference 分类的持久记忆 `.starup/memory/<type>/*.md`，以及由 AutoDream 自动整合的 `.starup/memory/autodream/memory.json`。
- 内置读写、搜索、命令执行、Git、项目理解、代码分析与重构、Web 请求、Skills 加载等工具（可通过 `/tools` 查看当前会话已注册的工具）。
- 定时任务（持久化于 `.starup/scheduler.json`）与 KAIROS 持续运行引擎。

常用斜杠命令：

| 命令 | 作用 |
| --- | --- |
| `/help` | 显示帮助 |
| `/status` | 显示系统状态 |
| `/skills`、`/tools` | 列出已加载的 Skills / 当前可用工具 |
| `/tasks` | 列出定时任务 |
| `/agents`、`/team` | 显示 Agent Team 状态 |
| `/analyze <任务>` | 分析任务复杂度 |
| `/history [n]` | 显示最近 n 条对话历史（默认 10） |
| `/metrics [days]` | 显示监控统计（默认 7 天） |
| `/prompt`、`/system` | 输出当前完整系统提示词 |
| `/m`、`/multi` | 进入多行输入模式（空行结束） |
| `/new` | 创建新会话，清空当前对话上下文 |
| `/clear` | 清空屏幕 |
| `/exit`、`/quit` | 退出程序 |

Web 会话与 CLI 的提示词和记忆是分开的：Web 会话由 `src/web/runner.ts` 执行，系统提示词由 Agent 系统提示词与运行时块（工作目录、分支、隔离方式、可用 Skills 摘要、MCP 工具、时间等）组成，不加载 CLI 的七层模板，也不接入 AutoDream 记忆或自动 Agent Team。

## 配置

### 环境变量

在运行目录放置 `.env` 即可生效；`.env.example` 是带注释的完整模板。环境变量不会覆盖已经保存的 Web 模型配置（首次启动导入除外）。

| 变量 | 说明 | 默认值 |
| --- | --- | --- |
| `STARUP_WEB_PORT`（或 `PORT`） | Web 控制台监听端口 | `3200` |
| `STARUP_WEB_HOST` | Web 控制台监听地址 | `127.0.0.1` |
| `STARUP_DATA_DIR` | 本机数据目录，`web.db` 与默认 Skills 目录位于其中 | `./.starup` |
| `LLM_PROVIDER` | CLI 模型厂家：`deepseek`、`opencode-go`、`openai`、`ollama` | `deepseek` |
| `LLM_API_KEY` | 厂家 API Key | 无 |
| `LLM_MODEL` | 默认模型 ID | `deepseek-chat`（Ollama 为 `llama3.2`） |
| `LLM_BASE_URL` | 自定义 OpenAI 兼容接口地址 | 按厂家默认值 |
| `LLM_TEMPERATURE` | 采样温度 | `0.7` |
| `LLM_MAX_TOKENS` | 最大输出 Token | `8192` |
| `LOG_LEVEL` | 日志级别：`debug`、`info`、`warn`、`error` | `info` |

Ollama 本地运行的配置项（`OLLAMA_BASE_URL`、`OLLAMA_MODEL`）以及 Web 监听与数据目录变量见 `.env.example`。模板只保留源码实际读取的变量。

运行已构建的 Web 控制台时，也可以用命令行参数覆盖监听与数据目录：

```bash
node dist/web/cli.js --port 3210 --host 127.0.0.1 --data-dir D:\starup-data
```

### 本机数据

默认数据目录是项目下的 `.starup/`（已被 Git 忽略），可用 `STARUP_DATA_DIR` 或 `--data-dir` 改为其他位置。重新安装依赖或升级代码不会影响该目录。

| 路径 | 内容 |
| --- | --- |
| `<数据目录>/web.db` | Web 控制台 SQLite 数据库：模型配置、Agent、工作区、会话与消息、看板与状态历史、Skills 启停 / 分类与调用次数统计、MCP 服务配置、worktree 记录与全局 worktree 根目录等 |
| `<数据目录>/skills/` | Web 控制台读取的 Skills 目录 |
| `<数据目录>/starup.db` | CLI 会话与运行数据 |
| `<数据目录>/memory/`、`session/` | CLI 的分层记忆与 AutoDream 数据 |
| `<数据目录>/scheduler.json` | CLI 定时任务定义 |
| `<数据目录>/snapshots/` | 会话快照 |
| `.starup/AGENTS.md`、`SOUL.md`、`IDENTITY.md`、`USER.md` | CLI 七层提示词使用的本地模板（首次运行会自动生成） |

Worktree 根目录保存在 `web.db` 的设置中，不通过环境变量配置。

## 架构

StarUp 有两条相对独立的运行路径：Web 控制台使用 `src/web/` 中的服务端执行器，CLI 使用 `StarUpCore`。两者共享同一份模型配置（CLI 读取 `web.db` 的全局默认模型）。

- **Web 前端**：`web/` 下的 React 19 + TypeScript 单页应用，由 Vite 构建到 `web/dist`，生产模式下由 Express 后端直接托管。页面、组件、主题令牌与手写样式都在该目录内，前后端通过 REST 与 SSE 通信。七个页面按路由懒加载，首屏只下载当前页面所需的代码；Markdown 渲染与代码高亮等重依赖留在对话页自己的异步 chunk 中。
- **Web 后端**：`src/web/` 下的 Express 服务。`app.ts` 提供 REST 路由与 SSE 事件通道；`runner.ts` 负责会话执行循环、流式输出、工具调用、停止与重试、上下文压缩；`workspaces.ts` 管理 worktree 生命周期与 Git 操作；`providers.ts` 适配 DeepSeek 与 OpenCode Go；`mcp.ts` 管理 MCP 客户端；`store.ts` 用 better-sqlite3 持久化 `web.db`。
- **Web 内置工具**：`read_file`、`write_file`、`edit_file`、`list_dir`、`grep_search`、`exec_command`、`fetch_url`、`load_skill`。文件类工具解析到当前会话的工作目录内，并拒绝通过符号链接逃逸；`exec_command` 使用系统 shell 在会话工作目录中非交互执行命令；`fetch_url` 用于读取网页内容。除此之外，Agent 还可以调用分配给它的 MCP 工具。
- **CLI 核心**：`src/index.ts` 的 `StarUpCore` 串联 `LLMService`、`SessionManager`、`ToolRegistry`、`SkillRegistry`、`MemoryManager` / AutoDream、`TaskScheduler`、`KairosEngine` 与 `DynamicAgentOrchestrator`。`src/core/` 下还包含上下文压缩、循环检测、提示词组装、会话持久化、指标与韧性组件等模块。已移除不再被 Web 或 CLI 引用的旧多厂家 Provider、意图路由、Agent Team / Subagent、LSP、代码审查与独立权限子系统，减少安装体积与启动时的模块加载。
- **Git 与 worktree**：使用系统 `git` 命令。创建、合并与清理 worktree 通过 `git worktree`、`git merge --no-ff` 等命令完成；会话、消息与任务状态记录在 `web.db`，工作区文件与 Git 仓库本身不被复制进数据库。

## 目录结构

```text
starup/
├── src/
│   ├── index.ts                StarUpCore 核心入口
│   ├── cli/                    交互式 CLI（入口、对话、终端渲染）
│   ├── web/                    Web 控制台后端
│   │   ├── cli.ts              服务入口（--port / --host / --data-dir）
│   │   ├── app.ts              REST 路由、SSE 与静态资源托管
│   │   ├── runner.ts           会话执行、工具循环、流式事件、上下文管理
│   │   ├── providers.ts        模型厂家配置、连通性测试、模型目录、默认模型解析
│   │   ├── workspaces.ts       工作区、Git worktree、提交 / 合并 / 清理
│   │   ├── agents.ts           Agent 模板校验与生命周期
│   │   ├── skills.ts           Skills 扫描、新建 / 编辑、分类、启停覆盖层与删除
│   │   ├── mcp.ts              MCP 配置、stdio 托管、HTTP/SSE 连接与导入
│   │   ├── tools.ts            Web 内置工具
│   │   ├── store.ts            WebStore（SQLite web.db）
│   │   ├── types.ts            后端类型与错误类型
│   │   └── __tests__/          Web 后端自动化测试
│   ├── core/                   CLI 核心：LLM、会话、记忆、提示词、工具、调度、KAIROS 等
│   ├── types/                  共享类型
│   ├── utils/                  日志与崩溃记录
│   └── __tests__/              核心单元测试
├── web/                        Web 前端（React + TypeScript + Vite）
│   ├── index.html
│   └── src/                    pages / components / hooks / lib / styles
├── docs/                       项目资料
├── .env.example                环境变量模板
├── vite.config.ts              前端构建与开发代理配置
├── tsconfig.json               后端 TypeScript 配置
├── jest.config.js              Jest 配置
└── package.json
```

`dist/`（后端构建产物）、`web/dist/`（前端构建产物）、`.starup/`（本机数据）、`.env` 与 `node_modules/` 均为本地生成内容，不纳入版本控制。

## 开发与测试

```bash
# 仅编译后端（src → dist）
npm run build

# 仅构建前端（web → web/dist）
npm run web:build

# 构建前后端并启动 Web 控制台
npm run web

# 仅启动已构建的 Web 控制台
node dist/web/cli.js

# 前端开发服务器（Vite，默认 http://127.0.0.1:5173，/api 代理到 127.0.0.1:3200）
# 先在另一终端运行后端（npm run web 或 node dist/web/cli.js）
npm run web:dev

# 启动交互式 CLI
npm run chat

# 运行 Jest 测试（核心 + Web 后端）
npm test
```

Web 后端测试使用临时数据目录与临时仓库，不调用真实大模型。修改代码后至少运行 `npm run build`、`npm run web:build` 与 `npm test`，确保两端构建和测试都通过。

## 安全说明

- **仅本机使用**：Web 控制台默认只监听 `127.0.0.1`，没有登录或权限校验，面向本机单用户。不要把它直接暴露到公网或不受信任的网络；如需远程访问，请自行在网络层增加认证与访问控制。
- **全自动执行**：Web 会话中的工具调用没有人工审批，也没有按命令配置的禁止清单。Git 命令对 Agent 完全开放：`push`、`reset --hard`、`clean -f`、`rebase`、`branch -D`、`merge`、`worktree` 等都可以由模型在任务需要时执行，没有工具层拦截。系统提示词只要求模型谨慎评估影响、不执行破坏整台电脑的操作，这不构成强制隔离。
- **信任边界**：文件类内置工具限制在当前会话工作目录内，但 `exec_command` 可以运行任意 shell 命令，`fetch_url` 与 MCP 工具可以访问网络或本机服务。请只在可信项目中使用，审慎选择 Agent 提示词、工作区与 MCP 服务，并自行备份重要数据。
- **密钥**：模型 API Key 保存在本机 `web.db`（若通过 `.env` 配置则也存在于 `.env`）。`.env` 与 `.starup/` 已被 Git 忽略，请勿提交或分享；界面会掩码显示 Key，但本机数据文件本身未做加密，请注意本机账户与磁盘安全。

## 许可证

MIT
