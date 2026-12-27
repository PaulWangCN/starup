# 约定大于配置：一个总控，专家按需生成

本文记录 StarUp 在 2026-12 对「Agent 与菜单」的一次收敛：减少需要用户预先配置的东西，把「需要什么角色」交给主控在任务运行时自己决定。

## 问题

1. **菜单太多**：侧栏曾列出 18 个入口（对话、收件箱、看板、夜航、定时任务、Agent、模型、代码图谱、Skills、MCP、设置、记忆、用量、可靠性、评测、自迭代、Hooks 等），首次打开就要面对一整面配置项；对多数用户来说，模型和工作区之外的东西都是「可以以后再说」的。
2. **内置角色是写死的提示词**：旧版预置了总控、架构师、前端、后端、测试、评审六个内置 Agent，并让默认看板把每个阶段绑定到某个角色。这假设了「一支固定团队」的协作方式，用户需要理解并配置每个角色；而模型能力越强，越不需要把「专家」提前写死成模板——大量内置提示词反而会限制模型、增加维护成本，也与「不随模型变强而失效」的产品原则相悖。

## 设计：约定大于配置

参照 Spring Boot 相对 Spring 的思路：**开箱即用的默认值 + 运行时自动装配，配置只在用户确实想改的时候出现。**

### 1. 默认只播种一个总控助手

- `ensureSeeded` 只创建一个内置 Agent：`总控助手`（`builtin-assistant`，`origin='builtin'`）。
- 默认看板只包含总控，并作为 `agentId=assistant` 的协调者；看板各阶段不再预填角色。
- 内置角色模板（`roles.ts`）只保留总控模板；`listAgentTemplates` 只向用户暴露总控，其余模板不再预置。
- **旧内置角色彻底删除**（幂等埋点 `migration_2_9_purge_legacy_roles`）：`purgeLegacyBuiltinAgents` 把旧的内置角色（`builtin-qa`、`builtin-architect` 等 8 个旧角色，以及任何非总控的内置 Agent）从 `agents` 表硬删除，并同步清理所有引用——看板成员/阶段/协调者、会话 `agent_id`、计划步骤与任务运行、用量归因、记忆、定时与夜航计划、计划历史快照中的引用统一改指总控助手或清空；后端的 `purgeLegacyAgents` 在同一事务里完成改写与删除，Agent 页不再出现“已停用”的旧角色；用户自建的长期 Agent 原样保留。

### 2. 计划即团队：主控在 `submit_plan` 里内联声明专家

主控在规划阶段已经知道「这一步需要数据库专家、那一步需要前端专家」。与其让用户提前建好这些 Agent，不如让主控在计划里直接给出定义：

```json
{
  "summary": "…",
  "steps": [{ "title": "设计表结构", "description": "…", "agentKey": "db-expert" }],
  "subagents": [
    { "key": "db-expert", "name": "数据库架构师", "systemPrompt": "至少 20 字的职责与约束…", "model": "可选：provider::model" }
  ],
  "reviewer": { "name": "独立评审官", "systemPrompt": "至少 20 字的评审口径…" }
}
```

- `parseTaskSubagents` 归一并校验：key 仅允许小写字母/数字/`-`/`_`，最长 32；`main` 是保留字；`systemPrompt` 至少 20 字符、最长 12000；最多 8 个；重复 key、非法项逐条产出可读错误并回给主控，合法项照常生效。
- `syncTaskDynamicAgents` 把专家物化为任务级 `agents` 行：`origin='dynamic'`、`source_task_id=taskId`、`enabled=1`，id 由 `sha256('starup:dyn-task:' + taskId + ':' + key)` 前 12 位确定性派生（`dyn-task-xxxxxxxxxxxx`），同名计划重复提交幂等复用并更新定义。
- 计划步骤在 `submit_plan` 时把 `agentKey` 解析为动态专家 id（内联 reviewer 生成保留 key `reviewer` 的动态专家）；之后步骤执行、只读评审都按 id 解析。若专家被删除，runner 回退到会话创建者/总控。
- 这些专家只在任务内可见：默认 `/api/agents` 不返回；`GET /api/agents?includeDynamic=1` 供前端只读展示；`getWorkflow` 把它们并入 `pending.agents` 用于任务页展示；删除任务（或任务会话）时 `deleteDynamicAgentsBySource('task:' + taskId)` 一并清理。

### 3. 对话里的临时委托

`delegate_task` 在保留只读边界的前提下，从对话里按需生成专家：

```json
{
  "label": "代码考古专家",
  "systemPrompt": "至少 20 字的职责与阅读范围…",
  "task": "定位 xxx 的实现与历史原因，给出文件与行号"
}
```

- `ensureSessionDynamicAgent` 创建 `origin='dynamic'`、`source_task_id='session:<sessionId>'` 的会话级专家，id 由会话、label、提示词、模型确定性派生（`dyn-session-…`）；同一会话里同 label + 同提示词 + 同模型复用同一个专家，提示词变了则生成新的，不覆盖旧的。
- 子代理以该专家的系统提示词作为基础提示（再叠加只读隔离与工作区文档），工具集仍为只读白名单：读文件、列目录、grep、代码图谱、Skills、记忆检索、`web_search`、`web_fetch`、`fetch_url`。不能写文件、执行命令、改记忆或再次委派。
- 子会话记录 `parent_session_id` / `parent_tool_call_id`；删除父会话时清理其子会话和该会话的动态专家。
- 没有给 `systemPrompt` 的旧调用仍按「只读调研子代理」通用提示运行，向后兼容。

### 4. 策略与提示

- 策略层新增 `delegate` 类别（动作键 `delegate:delegate_task`）：聊天、规划、评审、步骤执行默认自动允许；超出委派深度的调用硬拒绝；只读委派子代理的工具集里根本没有 `delegate_task`，双重限制不变。
- 总控的系统提示新增「按需生成临时专家」段：说明 `delegate_task` 的字段、什么时候该生成专长、以及专家只读、结论须自行核实；该段只注入实际拥有 `delegate_task` 的工具集（看板步骤/评审/只读子代理/无工具模式不出现），避免提示与能力不一致。

### 5. 信息架构：6 个一级入口 + 能力中心

- 主导航保留 6 项：**对话、任务（看板）、收件箱、自动化（定时任务 + 夜航二级切换）、能力、设置**。导航 badge 仍统计收件箱待处理数量；看板 `#/board` 高亮归入「任务」。
- 「能力」页（`#/capabilities`）是扩展与治理工具的一级入口，按「扩展（Skills、MCP、Hooks）」「代码与记忆（代码图谱、记忆）」「洞察与治理（用量与成本、可靠性、评测与回归门、自迭代）」三组卡片直达对应页面，避免把这些能力埋在设置里；原路由与页面全部保留、可从卡片或旧链接进入。
- 设置页只保留基础配置：模型与 Agent（顶部两张入口卡片，页面仍在 `#/models`、`#/agents`）、工作方式与自主权、产品度量、联网搜索、辅助模型、工作区与 Worktree、外观、关于、语音输入；不再分「常规 / 高级能力」页签。
- Agent 页分「长期 Agent」与「本次任务生成」：长期 Agent 可新建/编辑/启停/删除（默认只有总控，旧内置角色已彻底删除、不再展示）；动态专家只读，按来源任务/会话分组展示名称、key、提示词预览与来源，并提示「由主控按需生成，任务结束自动清理，无需配置」。
- 新建会话/看板任务不再强绑定 Agent 选择（默认总控，可展开选择），设置好模型和工作区即可开始。

## 与主流 Agent 的对照

| 产品 | 做法 | StarUp 的取舍 |
| --- | --- | --- |
| Codex / Claude Code | 一个主 Agent + 子代理（subagent）按任务临时派生，子代理只读取/隔离上下文 | 采用同样的「主控派生、临时存在」，并把它显式持久化为带提示词的动态专家，便于在任务页和 Agent 页审计来源 |
| DSH / OpenCode 等 | 以配置文件和 Skill 定义长期可复用 Agent，插件化扩展 | 长期 Agent 仍然保留（设置 → 模型与 Agent → Agent），但不再是首启必经之路 |
| Spring Boot vs Spring | 约定默认值 + 自动配置，用户只在偏离默认时写配置 | 默认播种、默认看板、默认提示词都开箱即用；所有旧能力仍可显式配置 |

## 数据与 API 契约

- `agents` 表：`origin` 增加 `'dynamic'`；新增列 `source_task_id TEXT`（`ensureColumn` 迁移）。`Agent` 类型新增 `origin?: 'builtin' | 'user' | 'dynamic'`、`sourceTaskId?: string | null`。
- `sessions` 表：新增列 `parent_session_id TEXT`、`parent_tool_call_id TEXT`（子代理会话可追溯到父会话）。
- `WebStore.listAgents(includeDynamic = false)`：默认隐藏动态专家；`GET /api/agents?includeDynamic=1` 返回全部。
- `submit_plan` 的 JSON schema 新增 `subagents`、`reviewer` 字段；执行结果返回被忽略/非法的条目说明。
- `delegate_task` 的 JSON schema 新增 `label`、`systemPrompt`。

## 边界与非目标

- 动态专家不是安全边界：它们仍只读、仍受 `DELEGATE_READONLY_TOOL_NAMES` 与策略层限制，不是操作系统 sandbox。
- 计划内联专家按「同一任务」隔离，不会跨任务复用；用户想要的长期复用仍通过长期 Agent 表达。
- 旧版本已删除的内置角色不能恢复；历史会话对它们的引用会回退到总控。
- 菜单收敛不删除任何后端路由或页面文件，`#/agents`、`#/evals` 等旧地址仍可直达。

## 验证

- `src/web/__tests__/dynamic-agents.test.ts`（6 项）：默认只播种总控与默认看板；旧内置角色硬删除后各表（会话/计划步骤/任务运行/计划快照/用量/记忆/定时与夜航计划）引用全部改指总控且迁移幂等；`parseTaskSubagents` 全部异常路径、`normalizeAgentKey`、任务级动态专家确定性 id/幂等/隔离/删除清理、会话级临时专家复用与清理。
- `src/web/__tests__/workflow.test.ts` 新增「约定式专家…」：计划内联专家在待确认阶段可见，批准后步骤使用 `dyn-task-*` 专家并写入正确产物，评审使用内联评审官提示词，删除任务后清理。
- `src/web/__tests__/delegation.test.ts` 新增「对话中按需生成临时专家」：主控在普通对话中调用 `delegate_task` 生成会话级专家，只读子代理返回结论，`/api/agents?includeDynamic=1` 能查到来源与提示词，删除会话后清理。
- 真实 Electron 冒烟：`node scripts/electron-smoke.cjs`，以及 `docs/testing/electron-smoke.md` 中记录的路由清单。
