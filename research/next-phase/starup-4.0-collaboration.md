# StarUp 4.0：从「能交付」到「好协作」

> 结论先行：StarUp 已经不缺执行能力和流程护栏（计划、检查点、只读验证、成本账本、收件箱、夜航）。T3 Code、Orca、Multica、Antigravity 最值得补进来的不是再一套 Agent 运行时，而是**把人的判断低成本地送回 Agent，并把 Agent 的问题及时送到人面前**。4.0 只做两条闭环：**结构化提问（ask_user + 收件箱回答）** 与 **Diff 行内批注回传**。其余候选进入后续路线，不为了「像竞品」而堆功能。

## 一、四个参考产品到底强在哪

| 产品 | 最值得借鉴的机制 | 对 StarUp 的判断 |
| --- | --- | --- |
| [T3 Code](https://github.com/pingdotgg/t3code) | 本机 Agent 控制面；桌面 / Web / 手机共用线程；线程中途换模型和换 Agent 不丢上下文；每线程独立 worktree；审阅 diff 后直接 commit / push / PR | 独立 worktree、会话中途换模型、Git 提交与合并 StarUp 已有。**缺口**：移动端远程访问、一键 PR、跨 Agent 移交。远程访问涉及公网/鉴权，不放进本阶段；PR 依赖 `gh` 与远端托管平台，放 P1。 |
| [Orca](https://github.com/stablyai/orca) | 多 worktree 并行试跑与比较；**diff 行内批注直接回传 Agent**；Design Mode 把点击元素的 HTML/CSS/截图带进 prompt；Quick Open；Bot 接入 Slack / GitHub | 并行写代码与 StarUp「主控单线程 + 检查点」的可靠性优先路线冲突，暂不默认开放；行内批注是低风险高收益，直接补进任务「改动」页；Design Mode 需要桌面端浏览器桥，放 P1。 |
| [Multica](https://github.com/multica-ai/multica) | Agent 以 teammate 身份出现在 issue/看板与评论中；自动领取、报告阻塞；**Agent 提问进入 Inbox，回答后原地继续**；Skills 沉淀复用；本地 / 远程 Runtime 统一管理 | 看板、Agent 角色、Skills 启停与私有/公共分发 StarUp 已有。**缺口**：结构化提问 → 收件箱待回答 → 回答回传当前运行，这是本阶段另一条闭环。Runtime 分布式调度放 P2。 |
| [Google Antigravity 2.0](https://antigravity.google/blog/introducing-google-antigravity-2) | Artifacts、同步/异步 Agent、动态子代理、JSON Hooks、Cron、多文件夹 Project 与专属 Agent、语音 | Artifacts、只读子代理、夜航定时、浏览器验收证据、语音输入 StarUp 已有；JSON Hooks 与并发子代理调度收益大但侵入深，放 P1/P2，待有真实使用数据再定。 |

## 二、候选功能评估

评分 1–5：价值（对全栈开发日常交付）、契合（与 StarUp「可验证交付」路线一致）、成本（越高越省）。

| 候选 | 来源 | 价值 | 契合 | 成本 | 结论 |
| --- | --- | --- | --- | --- | --- |
| 结构化 Agent 提问 + 收件箱回答 + 原地继续 | Multica | 5 | 5 | 4 | **4.0 P0**：无需改执行架构，复用审批等待模型；直接减少「猜错需求后返工」 |
| Diff 行内批注 + 批量回传（补充说明 / 返工） | Orca | 5 | 5 | 5 | **4.0 P0**：复用 `addInstruction` / `rework`，把审阅意见变成 Agent 可执行输入 |
| 审阅后一键创建 PR | T3 Code | 4 | 4 | 3 | P1：依赖 `gh` 登录与远端仓库；先用「提交 / 合并」闭环 |
| 跨 Agent 会话移交（Claude → Codex） | T3 Code | 4 | 3 | 2 | P1：StarUp 按步骤绑定模型/Agent 已覆盖大部分场景；自由移交会带来上下文摘要失真 |
| 多 worktree 并行 fan-out 比较 | Orca / Antigravity | 4 | 2 | 1 | 暂缓：写代码并发会放大合并、验证与成本归因难度；等只读步骤并行先落地 |
| Design Mode（点选页面元素带进 prompt） | Orca | 4 | 3 | 1 | P1：需要本机浏览器桥，与现有浏览器验收证据可复用，但工程量大 |
| JSON Hooks 生命周期脚本 | Antigravity | 3 | 2 | 2 | P2：已有动作级自主权策略；脚本化钩子需要沙箱、超时与审计，不宜仓促开放 |
| PWA / 手机远程审批 | T3 Code | 4 | 4 | 1 | P1：依赖公网访问与鉴权模型，属于独立安全课题 |
| 命令面板 / Quick Open | Orca | 3 | 4 | 5 | 可作为 UI 小改进，但不构成 4.0 主线 |

## 三、4.0 两条闭环的设计

### 1. 结构化提问：`ask_user`

**体验**

- Agent 在执行、验证、规划或对话中遇到无法自行决定的问题时调用 `ask_user`，而不是停下来在正文里问一句（用户可能根本看不到，或看不到结构化选项）。
- 提问是一张持久化的问题卡：标题、补充说明、0–6 个选项、是否允许多选、是否允许自由回答（无选项时必须允许自由回答）。任务页与对话页显示待回答卡片；收件箱新增「待你回答」分组，可直接选择并提交。
- 提交后，当前运行在工具调用处原地恢复，答案作为工具结果返回给模型；任务不会重跑已完成步骤，也不需要重发整段上下文。问题与回答写入任务事件，供验收单/复盘查看。
- 问题生成时 Agent 若在任务中，事件与卡片归属该任务；对话中的问题归属当前会话并在收件箱可跳回对话。

**边界与安全**

- 只读子代理（`delegate`）不暴露、策略层硬拒绝 `ask_user`，避免子代理绕过主 Agent 等待用户。
- 问答不授权任何操作：回答文本只作为工具结果，权限策略仍然对后续工具调用逐次生效。
- 同一运行可以多次提问，但必须在前一个问题回答后才会产生下一个；不设自动默认答案，不因超时替用户作答。
- 用户停止运行、服务关闭或问题被取消时，等待中的问题标记为 `cancelled`，工具结果明确说明未回答；历史问题不会回到收件箱。
- 夜航/无人值守时也不替人作答：问题留在收件箱，由用户回答或取消后再继续。

**数据与接口**

- `agent_questions`：`id / task_id / session_id / run_id / agent_name / title / detail / options(JSON) / allow_multiple / allow_free_text / status(pending|answered|cancelled) / selected(JSON) / answer_text / created_at / answered_at`。
- 工具输入：`title`（必填，≤160）、`detail`（≤2000）、`options`（0–6 项，允许无选项的自由回答）、`allowMultiple`、`allowFreeText`（默认 true）。至少要有选项或允许自由回答。
- API：`GET /api/questions?taskId=&sessionId=&status=`、`POST /api/questions/:id/answer`、`POST /api/questions/:id/cancel`。
- 运行器维护内存等待者，持久化记录用于刷新/收件箱；重启后残留的 `pending` 由启动清理标记为 `cancelled`，与现有审批过期策略一致。

### 2. Diff 行内批注：从「看到问题」到「让 Agent 改」

**体验**

- 任务主页「改动」页的统一 diff 每一行都可点击行号添加批注：保存文件、行号、侧（新文件行/旧文件行/上下文）与批注正文。同一行可多条，批注随任务持久化。
- 改动区下方显示当前任务的全部待发送批注，标出文件与行号，可删除。点击批注定位对应文件；切换文件不会丢失批注。
- 「发送给 Agent」把所有未发送批注组成带文件路径、行号与相关代码行的 Markdown 反馈：
  - 任务执行中或等待确认计划时 → 走现有 `补充说明` 队列，当前步骤结束后生效；
  - 待验收 / 已交付 → 走现有 `返工` 流程，自动附带反馈重新进入规划；
  - 任务已取消或当前状态不可接收时，明确拒绝并保留未发送批注。
- 发送成功后批注标记为 `sent`、记录发送时间与批注内容，不再出现在待发送列表，但仍保留在本机数据库且不可删除；后续新批注可再次发送。

**边界**

- 批注只保存在本机数据库，不改工作区、不自动提交、不直接发送网络请求。
- 文件行号以生成 diff 时的快照为准；代码已变更时反馈仍标明「基于当时 diff」，不承诺行号永远有效。
- 二进制、无文本差异或已提交无 diff 的文件不能添加行内批注。

**数据与接口**

- `task_review_comments`：`id / task_id / file_path / line_no / side('new'|'old'|'context') / line_text / body / status('open'|'sent') / created_at / sent_at`。
- API：`GET /api/tasks/:id/review-comments`、`POST /api/tasks/:id/review-comments`、`DELETE /api/tasks/:id/review-comments/:commentId`、`POST /api/tasks/:id/review-comments/send`。
- 发送时由服务端重新读取任务阶段并决定调用 `addInstruction` 或 `rework`，前端不能伪造动作类型。

## 四、明确不做（本阶段）

- 不做多 Agent 同时写同一任务；继续保留独立 worktree 与单线程主控。
- 不做公网远程访问 / 手机端 / 新鉴权体系。
- 不做自动提交、自动合并、自动创建 PR；保留人工确认。
- 不引入新依赖、新进程或外部服务；全部复用现有 SQLite、Express、React 与 SSE/轮询机制。

## 五、验收标准

1. 任务运行中调用 `ask_user`：任务页与收件箱出现待回答问题；不阻塞浏览器刷新；回答后同一运行继续并拿到结构化答案；取消运行后问题变为已取消。
2. 普通对话中调用 `ask_user`：对话页出现问答卡，回答后继续；收件箱可跳回对话。
3. 只读子代理无法调用 `ask_user`，策略层硬拒绝；旧数据库自动迁移，不丢数据。
4. 在改动页为新增行、删除行与上下文行添加批注、删除批注；执行中发送后进入补充说明，待验收发送后触发返工并带上批注内容；发送失败不丢失批注。
5. 全量 `npm test`、`npm run build`、`npm run web:build` 通过；真实浏览器完成两条链路的验收；README、版本号与方案文档同步。

## 六、后续路线（有触发条件再做）

- **P1 一键 PR**：当用户已有 `gh` 登录与远端仓库时，在提交后提供「创建 PR」，失败保留本地提交并展示原始错误。
- **P1 跨 Agent 移交**：先解决「交接摘要 + 未完成步骤 + 当前 diff」的可靠性，再开放自由移交。
- **P1 只读步骤并行**：仅并发无写入权限的调研/验证步骤，写入仍串行，并用预算与 merge gate 限制风险。
- **P2 远程访问 / 手机审批 / Runtime 调度**：需要独立鉴权、传输加密与设备管理，不混入功能版本。

## 七、4.0 落地情况

两条闭环已全部落地，并完成自动化测试与真实浏览器验收（隔离数据目录 + 本地 Mock 模型 + 真实 Git 工作区）。

### 能力清单

- **结构化提问**：`ask_user` 内置工具（对话 / 规划 / 执行 / 验收）、参数校验、策略层自动放行与只读子代理硬拒绝、运行器挂起等待、回答后原地继续、取消与重启过期清理、问答持久化与任务事件记录。
- **三处回答入口**：任务主页顶部待回答区、对话页输入框上方问答卡、收件箱「待你回答」分组；三处共用同一问答卡，支持单选 / 多选 / 自由文本 / 纯文本。
- **Diff 行内批注**：改动页逐行批注（新文件行 / 旧文件行 / 上下文行）、同行多条、定位与高亮、二次确认删除、批注面板与数量提示。
- **批注回传**：执行中或待确认计划时进入补充说明队列、待验收或已交付时退回返工；已取消或不可接收时拒绝并保留草稿；发送成功的批注写入任务动态且不可删除。

### 验证证据

- 后端协作测试 `src/web/__tests__/collaboration.test.ts`：8 项通过，覆盖工具参数、策略、真实 `WebRunner` 挂起 / 回答 / 继续 / 取消 / 过期，以及批注校验、删除、发送与返工分支。
- 全量测试：21 个测试套件、192 项测试全部通过；`npm run build` 与 `npm run web:build` 通过。
- 浏览器验收实测：
  - 普通对话提问 → 对话页出现问答卡 → 选择选项并填写补充说明 → 卡片消失，Agent 在同一运行内继续并输出收到回答的回复。
  - 任务规划阶段提问 → 收件箱「待你回答」置顶显示 → 在收件箱回答 → Agent 继续生成计划并转入待确认；另建任务验证任务主页顶部问答卡提交后同样原地继续。
  - 改动页新增 / 修改真实文件 → 在新增行添加两条批注 → 删除其中一条 → 发送剩余一条 → 面板清空，后端任务动态记录 `instruction_added` 且包含 `app.js:2` 与批注全文。
  - 版本显示已改为读取后端版本号，页面标题与侧栏不再硬编码 3.0。

截图：

![对话页问答卡](assets/starup-4.0-chat-question.png)

![收件箱待你回答](assets/starup-4.0-inbox-question.png)

![任务页顶部问答卡](assets/starup-4.0-task-question.png)

![改动页行内批注](assets/starup-4.0-diff-comments.png)
