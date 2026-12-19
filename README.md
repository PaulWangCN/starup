# 🤖 StarUp - AI 终端助手与自动化平台

<p align="center">
  <img src="https://img.shields.io/badge/version-2.0.0-blue.svg" alt="version">
  <img src="https://img.shields.io/badge/license-MIT-green.svg" alt="license">
  <img src="https://img.shields.io/badge/TypeScript-5.8-blue.svg" alt="typescript">
  <img src="https://img.shields.io/badge/node-%3E%3D18.0.0-brightgreen.svg" alt="node">
  <img src="https://img.shields.io/badge/tests-75%20passed-brightgreen.svg" alt="tests">
</p>

<p align="center">
  <b>智能 · 自主 · 记忆 · 协作 · 持续运行</b>
</p>

StarUp 是一个本地 AI 工作台与终端助手：以 **ReAct (Reasoning + Acting)** 架构驱动 AI 在真实项目目录中读写代码、执行命令并交付任务；2.0 新增本地 **Web 控制台**（独立 worktree 隔离、看板任务、模型 / Agent / Skills / MCP 管理），同时保留原有的 CLI、三层记忆系统与核心运行时。

---

## 🖥️ StarUp 2.0：本地 AI 工作台

Web 控制台基于 **React 19 + TypeScript + Vite**（手写设计系统）与 **Express REST + SSE** 后端，默认只监听 `127.0.0.1`，围绕「工作区 → 独立 worktree → 会话 → 看板任务」组织 AI 执行。CLI（`npm run chat`）与控制台共享默认模型配置。2.0 已移除旧版 Gateway 与 IM 通道集成。

### 页面一览

| 页面 | 你可以做什么 |
| --- | --- |
| **对话** | 按工作区分组管理会话；选择目录、Agent 与 Git 模式新建对话；流式 Markdown + 思考过程 + 可折叠工具卡片；停止生成；对话内切换模型；可收起的上下文面板展示模型来源、当前目录、分支、worktree 与执行模式；人工触发「提交更改 / 合并回基线 / 清理 worktree」。 |
| **看板** | 七列：讨论中、待执行、执行中、待测试、测试中、已完成、已取消。新建任务需选择 Agent 与工作区，可选填描述并设置 Git 模式；任务即工作区中的真实会话，卡片抽屉内可直接继续聊，也可跳到完整对话页。拖动卡片改状态并记录历史；状态只是人工标签，不会触发或停止 AI；已完成 / 已取消仍可对话。 |
| **Agent** | 创建与编辑可复用 Agent 模板：名称、描述、图标与颜色、系统提示词、模型（继承全局或指定）、Skills 多选、MCP 多选。Agent 无独立记忆，同一 Agent 在不同会话 / 工作区中的历史相互独立；被会话引用的 Agent 只能停用、不能硬删。 |
| **模型** | 配置厂家 API Key、测试连接、拉取可用模型、设为全局默认；同一个厂家可保存多份配置。已设为全局默认的配置以金色实心星标标识。首期适配 **DeepSeek** 与 **OpenCode Go 订阅**（`https://opencode.ai/inference/go`，走 OpenAI 兼容 Chat Completions）。首次启动会尝试导入 `.env` 中可识别的 DeepSeek / OpenCode Go 配置；会话 / Agent 可覆盖全局默认模型，也可手填模型 ID。 |
| **Skills** | 扫描 `.starup/skills/` 下的 `SKILL.md`（兼容目录形态），展示名称、描述、位置与完整正文；全局总闸一键启停，不改源文件；详情页可永久删除整个 Skill 目录（带二次确认，同时清理启停覆盖层与 Agent 引用）。只有「全局已启用且分配给当前 Agent」的 Skill 摘要会进入系统提示词，正文由内置 `load_skill` 工具按需读取；禁用 = 对模型不可见、不可调用。 |
| **MCP** | 管理 stdio（托管子进程）与 Streamable HTTP / SSE（URL 或 host:port、自定义 headers）服务；显示运行状态、地址 / 命令、工具数与最近日志；一键启动 / 停止 / 重启 / 编辑 / 删除；可从本机 `opencode.json` 导入已有 MCP 配置。只注入「已启用且分配给当前 Agent」的 MCP 工具（`mcp__<server>__<tool>`）。 |
| **设置** | 指定全局 worktree 根目录（默认在数据目录所在盘的 `<盘符>:\starup-worktrees`，建议改到空间充足的非系统盘）、浏览与管理受管 worktree（占用、干净 / 有未提交改动 / 已合并 / 未合并状态、清理）、切换深 / 浅主题。 |

### 隔离与自动化

- **默认自动 worktree**：新建会话 / 任务时，若工作区是 Git 仓库且已有提交，StarUp 自动创建独立 worktree 与任务分支 `starup/session-<id>`，默认基线为当前分支；非 Git 仓库或空仓库自动回退为直接模式；也可显式选择「直接模式」或指定基线分支。多个会话可以同时指向同一工作区。
- **执行模式恒为全自动**：Web 控制台没有审批弹窗，也没有按命令配置的禁止清单，内置工具、MCP 工具与 Git 命令均立即执行；系统提示词约束 AI 谨慎评估影响、不要执行破坏整台电脑的操作。请在可信项目中使用，并自行备份重要数据。
- **提交、合并与清理由界面按钮触发**：AI 在 worktree 内读写文件、运行命令、验证结果；点击「提交更改」时系统先基于 diff 起草提交信息（可编辑）再提交；「合并回基线」使用 `--no-ff` 并可自动清理干净 worktree，冲突则中止并报告；`git push` 等命令不在工具层拦截，由 AI 在系统提示词约束下按任务需要执行。
- **会话与任务持久化**：会话、消息、Agent、模型配置、Skills 开关、MCP 配置、看板状态、worktree 记录保存在 `.starup/web.db`（可用 `STARUP_DATA_DIR` 改数据目录）；刷新或重启后恢复。删除任务只删除卡片、会话与消息，不会自动删除磁盘文件、worktree 或分支。
- **工作目录**：Agent 可读写绝对路径与 `../` 相对路径；`exec_command` 在会话 cwd 下非交互执行并受超时约束。Web 会话不参与 CLI 的自动 Agent Team，也不加载 `.starup/` 下的七层提示词模板或记忆，仅使用 Agent 系统提示词 + 运行时上下文块（cwd、分支、工具、Skills 摘要、MCP 工具、时间等）。
- **旧 Gateway 已移除**：`src/gateway/`、`src/channels/`、`gatewayServer.ts`、WebSocket / IM 适配与相关依赖不再存在；历史 `.starup/starup.db` 保持不动，CLI 的 KAIROS / 调度器等核心能力仍在。

---

## ✨ 核心特性

### 🧠 三层记忆系统

StarUp 实现了与 Claude Code 类似的**三层记忆架构**，实现真正的跨会话连续性：

| 层级 | 存储位置 | 特性 | 用途 |
|-----|---------|------|------|
| **L1 Session** | `.starup/session/memory.md` | 临时，10章节格式 | 当前会话上下文压缩 |
| **L2 文件记忆** | `.starup/memory/{type}/*.md` | 持久化，YAML frontmatter | AI 主动写入的记忆 |
| **L3 AutoDream** | `.starup/memory/autodream/` | **自动整合**，时间衰减 | 系统自动学习的事实 |

#### AutoDream 自动记忆整合

**核心理念**: 观察 → 洞察 → 事实

```
用户对话
    ↓
ConversationObserver 自动提取观察（"我喜欢...", "请不要..."）
    ↓
AutoDream 定期整合
    - 相似观察合并
    - 矛盾消解
    - 高置信度转为事实
    ↓
持久化存储 + 召回使用
```

**特性**:
- 🎯 **自动观察提取**: 从对话中自动识别用户偏好、重要信息、错误修正
- 🔄 **智能整合**: 每 5 分钟自动合并相似观察，生成高置信度事实
- 📉 **时间衰减**: 30 天半衰期，不常用的事实自动降级
- 💾 **持久化**: JSON 存储 + 自动备份，支持崩溃恢复
- 🔍 **双路召回**: 文件记忆 + AutoDream Facts 同时召回

---

### 🧠 多 LLM 提供商支持
- **Web 控制台**：首期适配 DeepSeek 与 OpenCode Go 订阅；填好 API Key 后可测试连接、拉取模型列表、设为默认，并在会话或 Agent 层级覆盖模型。
- **CLI / 核心运行时**：保留 DeepSeek、OpenAI 兼容端点与本地 Ollama 支持，并按意图路由模型；控制台保存的全局默认配置对 CLI 同样生效。

---

### 🤖 动态 Agent Team

基于任务复杂度自动组建 Agent Team：

| 角色 | 职责 |
|------|------|
| **planner** | 任务规划与分解 |
| **architect** | 架构设计 |
| **coder** | 代码编写 |
| **reviewer** | 代码审查 |
| **tester** | 测试验证 |
| **debugger** | 调试修复 |

**自动流程**：任务复杂度分析 → 动态生成 Agent → 并行协作 → 结果合并 → 自动销毁

---

### 🛠️ 工具库 (28 个)

#### 文件操作
- `read` / `write` / `edit` - 文件读写编辑
- `exec` - 执行 shell 命令
- `grep` - 代码搜索

#### Git 集成 (7 个)
- `git_status` / `git_log` / `git_diff`
- `git_branch` / `git_commit` / `git_blame` / `git_stash`

#### 项目理解 (4 个)
- `project_understand` - 项目结构分析
- `find_entry_points` - 查找入口文件
- `summarize_file` - 文件内容摘要
- `find_related_files` - 查找相关文件

#### 代码分析 (3 个)
- `analyze_complexity` - 圈复杂度分析
- `detect_code_smells` - 代码异味检测
- `analyze_dependencies` - 依赖分析

#### Web / API (4 个)
- `web_fetch` / `web_fetch2` - 网页抓取
- `api_request` - API 调用
- `check_url` - URL 可访问性检查
- `parse_html` - HTML 解析

#### 重构 (2 个)
- `suggest_refactoring` - 重构建议
- `extract_method` - 提取方法

#### 其他
- `fetch` - HTTP 请求
- `list_skills` - 技能列表

---

### 🔥 KAIROS 始终在线模式

```
┌─────────────────────────────────────────────┐
│  KAIROS Engine (希腊语: "恰好的时刻")        │
├─────────────────────────────────────────────┤
│  • 每 5 分钟 tick                           │
│  • 代码变更自动检测                         │
│  • 空闲时执行 AutoDream 记忆整合            │
│  • HEARTBEAT.md 任务自动执行                │
└─────────────────────────────────────────────┘
```

---

### 🛡️ 自我修复系统
- **会话持久化**: SQLite 数据库存储，崩溃后自动恢复
- **会话快照**: 定期创建恢复点
- **看门狗监控**: 内存、健康状态实时监控
- **权限系统**: 3 层权限控制 (default/bypass/strict)，危险命令检测

---

---

## 🚀 快速开始

### 环境要求
- Node.js >= 18.0.0
- npm 或 yarn

### 安装

```bash
# 克隆仓库
git clone <repository-url>
cd starup

# 安装依赖
npm install

# 配置环境变量
cp .env.example .env
# 编辑 .env，填入你的 API Key
```

### 配置 .env

```env
# LLM 提供商: deepseek / opencode-go / openai / ollama
LLM_PROVIDER=deepseek
LLM_API_KEY=your-api-key-here
LLM_MODEL=deepseek-chat

# OpenCode Go 订阅示例（也可启动后在 Web 的「模型」页配置）
# LLM_PROVIDER=opencode-go
# LLM_API_KEY=oc_sk-...
# LLM_MODEL=deepseek-v4.1-flash
# LLM_BASE_URL=https://opencode.ai/inference/go/openai/v1

# 可选：Web 控制台
# STARUP_WEB_PORT=3200
# STARUP_WEB_HOST=127.0.0.1
# STARUP_DATA_DIR=D:\starup-data
```

### 运行

```bash
# 启动本地 Web 控制台（自动构建前后端，默认 http://127.0.0.1:3200）
npm run web

# 仅构建后端 / 前端
npm run build
npm run web:build

# 仅启动已构建的控制台；支持 --port <n>、--host <addr>、--data-dir <dir>
npm run web:start
# 例：node dist/web/cli.js --port 3210 --data-dir D:\starup-data

# 前端开发模式（Vite :5173，/api 代理到 127.0.0.1:3200；需先在另一终端运行已构建的后端）
npm run web:dev

# 启动交互式 CLI
npm run chat

# 运行测试
npm test
```

---

## 🎨 交互式 CLI 界面

现代化的终端界面，提供类似 IM 的聊天体验：

```
┌─────────────────────────────────────────┐
│ StarUp AI Agent          Skills:13 Tools:28 │
├─────────────────────────────────────────┤
│                                         │
│  ┌────────────────────────┐             │
│  │ Hello!                 │ 14:32       │
│  └────────────────────────┘             │
│                                         │
│  ┌────────────────────────┐             │
│  │ AI Hi! How can I help?│             │
│  └────────────────────────┘             │
│                                         │
├─────────────────────────────────────────┤
│ > How to... ▌                   [ SEND ]│
└─────────────────────────────────────────┘
```

### 功能特点
- **对话气泡**: 用户(蓝色) / AI(绿色) 消息气泡
- **实时流式输出**: AI 回复逐字显示
- **工具调用展示**: 显示当前调用的工具
- **快捷键**: 
  - `Enter`: 发送消息
  - `Ctrl+C`: 退出程序
  - `/help`: 显示帮助

---

## 🏗️ 架构设计

```
┌─────────────────────────────── 用户界面层 ───────────────────────────────┐
│   Web 控制台（React + Vite）              CLI（终端交互）                 │
│   对话 / 看板 / Agent / 模型 / Skills / MCP / 设置                       │
└──────────────────────┬────────────────────────────────────┬─────────────┘
                       │ REST + SSE                         │ 终端输入输出
┌──────────────────────┴────────────────────────────────────┴─────────────┐
│                Express 本地服务（src/web，127.0.0.1）                     │
│  SessionRunner（ReAct 循环 · SSE · 内置工具 · load_skill · MCP 工具）    │
│  Workspaces / Worktree 管理 · Provider 适配 · Skills · MCP · WebStore    │
└──────────────────────┬────────────────────────────────────┬─────────────┘
                       │                                    │
              .starup/web.db（SQLite）              StarUpCore（CLI 核心）
              Agent / 模型 / 会话 / 看板            ReAct · AgentTeam · 三层记忆
              Skills 开关 / MCP / worktree 记录      KAIROS · 调度 · 自愈 / 权限
                       │
              各工作区目录与独立 git worktree（AI 工具直接读写、执行命令）
```

---

## 🧠 记忆系统详解

### 三层架构

```
┌─────────────────────────────────────────────────────────────┐
│  L1 Session Memory                                          │
│  .starup/session/memory.md                                  │
│  • 当前会话状态                                            │
│  • 10章节格式（任务/文件/错误/学习...）                      │
│  • 服务于上下文压缩                                        │
├─────────────────────────────────────────────────────────────┤
│  L2 文件记忆 (AI 主动写入)                                   │
│  .starup/memory/{user,feedback,project,reference}/*.md      │
│  • YAML frontmatter 格式                                    │
│  • 永久保存                                                │
│  • MEMORY.md 自动索引                                       │
├─────────────────────────────────────────────────────────────┤
│  L3 AutoDream (系统自动学习)                                 │
│  .starup/memory/autodream/memory.json                       │
│  • 观察 → 洞察 → 事实                                       │
│  • 时间衰减（30天半衰期）                                   │
│  • 自动备份与恢复                                          │
└─────────────────────────────────────────────────────────────┘
```

### 记忆类型

| 类型 | 用途 | 保存方式 | 示例 |
|-----|------|---------|------|
| **user** | 用户画像、偏好 | AI 主动写入 / AutoDream 自动提取 | "用户喜欢简洁回复" |
| **feedback** | 对工作方式的指导 | AI 主动写入 | "不要总结已做的事情" |
| **project** | 项目进展、目标 | AI 主动写入 | "发布日期是 2026-04-10" |
| **reference** | 外部系统指针 | AI 主动写入 | "文档地址: ..." |
| **autodream** | 自动学习的事实 | 系统自动生成 | "项目使用 TypeScript" |

### 观察提取规则

系统自动从对话中提取以下类型的观察：

| 规则 | 模式 | 置信度 |
|-----|------|--------|
| 用户偏好 | "我喜欢..." / "我希望..." | 85% |
| 错误修正 | "错了..." / "应该是..." | 90% |
| 重要信息 | "重要..." / "请注意..." | 80% |
| 项目信息 | "项目名称..." / "技术栈..." | 75% |
| 约束条件 | "限制..." / "不能超过..." | 80% |

---

## 📁 项目结构

```
starup/
├── src/
│   ├── index.ts                    # StarUpCore 核心入口
│   ├── cli/                        # CLI 界面
│   ├── web/                        # 🌐 Web 控制台后端（Express REST + SSE）
│   │   ├── cli.ts                  #   web:start 入口（--port / --host / --data-dir）
│   │   ├── app.ts                  #   路由层
│   │   ├── store.ts                #   WebStore：.starup/web.db（SQLite）
│   │   ├── runner.ts               #   SessionRunner：ReAct 循环、SSE 事件、上下文压缩
│   │   ├── providers.ts            #   DeepSeek / OpenCode Go 配置、连通性测试、模型列表
│   │   ├── workspaces.ts           #   工作区与 Git worktree 生命周期、提交 / 合并 / 清理
│   │   ├── agents.ts               #   Agent 模板与停用约束
│   │   ├── skills.ts               #   Skills 扫描、全局启停覆盖层与删除
│   │   ├── mcp.ts                  #   MCP 配置、stdio 托管 / HTTP/SSE 客户端、导入
│   │   ├── tools.ts                #   内置读写 / 搜索 / 命令 / Git / load_skill 工具
│   │   └── __tests__/              #   临时目录隔离的自动化测试
│   ├── core/                       # 核心功能
│   │   ├── llm/                    # LLM 服务 (多提供商)
│   │   ├── agentic/                # Agent Team 编排器
│   │   ├── tools/                  # 工具系统 (28 tools)
│   │   ├── session/                # 会话管理 + 上下文压缩
│   │   ├── memory/                 # 🧠 三层记忆系统
│   │   │   ├── AutoDream.ts        #   自动记忆整合引擎
│   │   │   ├── AutoDreamPersistence.ts  # 持久化层
│   │   │   ├── ConversationObserver.ts  # 对话观察器
│   │   │   └── MemoryManager.ts    #   记忆管理器
│   │   ├── persistence/            # 持久化 (SQLite)
│   │   ├── kairos/                 # KAIROS 引擎
│   │   ├── resilience/             # 自愈系统
│   │   └── security/               # 权限系统
│   └── utils/                      # 日志等通用工具
├── web/                            # 🌐 控制台前端（React 19 + Vite）
│   ├── index.html
│   ├── src/                        #   pages / components / hooks / 设计令牌 styles
│   └── dist/                       #   前端构建产物（由后端静态托管，不入库）
├── vite.config.ts                  # 前端构建与 /api 开发代理
├── .starup/                        # 运行时数据
│   ├── AGENTS.md                   # 工作区指南
│   ├── SOUL.md                     # 人格层
│   ├── IDENTITY.md                 # 身份层
│   ├── USER.md                     # 用户画像
│   ├── session/
│   │   └── memory.md               # L1 会话记忆
│   ├── memory/
│   │   ├── MEMORY.md               # 索引
│   │   ├── user/                   # 用户记忆
│   │   ├── feedback/               # 反馈记忆
│   │   ├── project/                # 项目记忆
│   │   └── autodream/              # L3 自动学习记忆
│   │       ├── memory.json         #   持久化数据
│   │       └── facts_export.md     #   导出的人类可读事实
│   ├── skills/                     # Skills（SKILL.md 目录）
│   ├── starup.db                   # CLI 会话与运行数据
│   └── web.db                      # Web 控制台数据（模型密钥仅存本机）
├── .env                            # 环境变量
└── package.json
```

---

## ⚙️ 配置详解

### 按意图路由模型

```env
# 代码任务使用专门模型
LLM_MODEL_CODE=deepseek-coder

# 分析任务使用对话模型
LLM_MODEL_ANALYSIS=deepseek-chat

# 故障转移模型
LLM_FALLBACK_MODEL=deepseek-chat
```

### 记忆系统配置

AutoDream 默认配置：
- **整合间隔**: 5 分钟
- **半衰期**: 30 天
- **最低置信度**: 10%
- **最大观察数**: 1000
- **最大事实数**: 500
- **备份保留**: 最近 10 个

---

## 🧪 测试

```bash
# 运行所有测试
npm test

# 仅运行 AutoDream 测试
npm test -- AutoDream
```

**测试覆盖**:
```
Test Suites: 8 passed, 8 total
Tests:       76 passed, 76 total
```

- **Web 控制台集成测试**（使用临时数据目录与临时 Git 仓库，不触碰真实 `.starup/starup.db` 与项目仓库）：健康检查与 SSE 握手、模型配置校验 / 脱敏 / 启停、系统设置与目录浏览、工作区校验、Skills 扫描 / 启停覆盖层 / 删除（清理 Agent 引用与路径越界防护）、Agent 分配、worktree 隔离 / 写文件 / 提交 / 合并 / 自动清理、看板任务状态历史与排序、MCP 从 OpenCode 导入与 stdio 启停 / 工具发现 / 注入解绑、引用保护与资源删除。
- **核心运行时测试**：AutoDream 记忆整合与持久化、edit 工具、LoopDetector、metrics、ParallelToolExecutor、PermissionSystem、会话持久化。

---

## 🛠️ 开发

### 项目统计

| 指标 | 数值 |
|------|------|
| 源代码行数 | 约 37,000 行（后端约 26,200 行 + 前端约 11,000 行） |
| TypeScript / TSX 文件 | 133 个（后端 84 + 前端 49） |
| Web 控制台页面 | 7 个（对话 / 看板 / Agent / 模型 / Skills / MCP / 设置） |
| Web 内置工具 | 8 个（读写、编辑、列目录、搜索、执行命令、抓取网页、load_skill） |
| 测试 | 8 个测试套件，76 个用例，全部通过 |
| 模型厂家（Web 首期） | DeepSeek、OpenCode Go 订阅（CLI 另保留 OpenAI 兼容与 Ollama） |

---

## 📚 相关文档

- [AGENTS.md](.starup/AGENTS.md) - 工作区指南（自动加载）
- [SOUL.md](.starup/SOUL.md) - 人格层
- [IDENTITY.md](.starup/IDENTITY.md) - 身份标识

---

## 📄 许可证

[MIT](LICENSE) © 2024 StarUp Team

---

<p align="center">
  Made with ❤️ by StarUp Team
</p>
