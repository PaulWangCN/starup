# 验收与自动 git 交付解耦（2026-12）

## 背景

旧实现把「验收通过」与一套项目专属的 git 习惯写死在状态机里：`orchestrator.accept()` 写 `acceptedAt` 后立刻 `delivery.start()`，
由 `delivery.ts` 自动执行 commit → 合并到基线（integration worktree + ff-only / update-ref CAS）→ push origin，最后顺带清理
任务 worktree 与分支。这套流程只适合「验收后自动提交、合并、推送」这一种团队习惯；对不想自动提交/合并/推送的用户，
验收成了一个不可撤销的副作用，并且衍生出 failed/retry、合并冲突自动追问、push 失败自动恢复等一大套只为「必须自动成功」服务的机制。

## 新约定

1. **验收只改状态**：`accept()` 仅写 `acceptedAt`、标记汇报已读、记录 `accepted` 事件、通知；不执行任何 git 写入，不记录
   `task_deliveries`，不清理 worktree / 任务分支。任务的代码保留在任务分支（worktree 模式）或当前分支（direct 模式）。
2. **成果事实包（outcome）**：验收后随任务页/接口展示代码当前所在位置与改动概况（分支、基线分支、worktree 路径、
   是否 dirty、改动文件数与增删行、领先基线提交数、是否有 origin、最近一次只读验证结论的命令摘要）、以及工作区 git 习惯。
3. **交付动作化**：git 写入拆成三个相互独立、按需触发的动作，复用 `delivery.ts` 既有安全机制（integration worktree 合并、
   ff-only / update-ref CAS、冲突探测、主仓进行中 git 操作检测、push 失败分类）：
   - `commit`：提交任务工作区改动到任务分支，保留 worktree 与分支（可逆，无需确认）。
   - `merge`：把任务分支合并到基线分支（本地，不推送）；已有未提交改动时先自动提交；不清理 worktree。
   - `push`：推送到 origin（已合并则推送基线分支，否则推送任务分支）。
4. **习惯来源**：工作区显式约定（工作区设置 `gitHabit` 文本）> 工作区根 `AGENTS.md` / `CLAUDE.md` 的 git 相关小节 >
   无约定（`source: 'none'`，回退为询问用户）。约定文本注入总控提示词；`allowsMerge` / `allowsPush` 从约定文本解析
   （保守解析：否定优先，如「不要推送」→ 未授权；只有显式授权词出现在动作词之前才算授权，如「可以推送」
   「直接合并到基线」→ 授权；条件/询问/前置约束句（如「推送前先问我」「推送前请先运行测试」「合并前需要先 rebase」）
   对相应动作构成**否决**（即使另一分句写了「可以推送」也不授权），不含动作词的询问/条件分句（如「动手前先问我」）否决全部动作；只陈述动作而无授权词的句子（如「分支保留，推送由我自己处理」）
   不授权；「合并后推送」只授权推送、不授权合并）。
5. **未授权时先询问**：`merge` / `push` 在未获工作区约定授权且未带 `confirmed` 时，`startAction` 返回
   `{ started: false, needsConfirmation: true, reason }`。界面按钮点击本身就是用户确认；对话工具 `git_deliver` 必须先用
   `ask_user` 征得同意，再带 `confirmed: true` 调用。默认档：只报告、不动手。

## 契约

### 共享类型（src/shared/apiTypes.ts；web/src/types.ts 与 src/web/types.ts 重导出）

```ts
export type DeliveryStatus = 'pending' | 'committing' | 'merging' | 'pushing' | 'done' | 'failed' | 'skipped';
export type DeliveryAction = 'commit' | 'merge' | 'push';

export interface TaskDeliveryView {
  status: DeliveryStatus;
  /** 最近一次执行的交付动作。 */
  action?: DeliveryAction | null;
  /** 任务分支上已提交的 commit。 */
  commit: string | null;
  /** 合并到基线分支后的提交 sha。 */
  mergeCommit?: string | null;
  mergedAt?: number | null;
  pushedAt: number | null;
  error: string | null;
  attempts: number;
  branch?: string | null;
  baseBranch?: string | null;
  updatedAt?: number | null;
}

export interface GitHabit {
  source: 'workspace' | 'agents_md' | 'none';
  text: string;
  allowsMerge: boolean;
  allowsPush: boolean;
}

export interface TaskOutcomeView {
  taskId: string;
  acceptedAt: number | null;
  git: {
    branch: string;
    baseBranch: string;
    worktreePath: string | null;
    workDir: string;
    workDirExists: boolean;
    dirty: boolean;
    filesChanged: number;
    insertions: number;
    deletions: number;
    commitsAhead: number;
    hasOrigin: boolean;
  } | null;
  verification: {
    passed: boolean;
    round: number;
    summary: string;
    verifiedAt: number | null;
    commands: Array<{ command: string; exitCode: number | null }>;
  } | null;
  habit: GitHabit;
  delivery: TaskDeliveryView | null;
}
```

`Workspace` 增加可选字段 `gitHabit?: string`。

### 存储（src/web/store.ts）

- `workspaces` 表新增列 `git_habit TEXT NOT NULL DEFAULT ''`（`ensureColumn`）；`getWorkspaceRow` 返回 `gitHabit`；
  `workspaces.ts` 的 `createWorkspace` / `updateWorkspace` 支持写入 `gitHabit`（字符串，trim，上限 4000 字符，非字符串忽略）。
- `task_deliveries` 表新增列 `merge_sha TEXT`、`merged_at INTEGER`、`last_action TEXT`（`ensureColumn`）；
  `TaskDeliveryRow` 增加 `mergeCommit: string | null`、`mergedAt: number | null`、`lastAction: DeliveryAction | null`；
  `upsertTaskDelivery` / `taskDeliveryRow` 同步；`toDeliveryView` 输出上述字段。

### 模块

- `src/web/gitHabit.ts`（新）：
  - `parseGitHabit(text: string, source: GitHabit['source']): GitHabit`
  - `resolveGitHabit(store: WebStore, workspaceId: string | null, workspacePath: string | null): Promise<GitHabit>`
    （工作区设置非空 → `workspace`；否则读工作区根 `AGENTS.md`（不存在则 `CLAUDE.md`）中标题含
    git / 提交 / 合并 / 推送 / 交付 / 分支 / commit / push / merge 的 markdown 小节 → `agents_md`；否则 `none`。）
- `src/web/outcome.ts`（新）：`buildTaskOutcome(store: WebStore, taskId: string): Promise<TaskOutcomeView>`。
  用 `execGit` 采集 `status --porcelain`、`rev-list --count <base>..HEAD`、`diff --numstat <base>`、`remote get-url origin`；
  验证结论取最新的验证 artifact（`verificationRecord.parseVerificationRecord`）。非 git 工作区 `git: null`，git 命令失败容错不抛错。
- `src/web/delivery.ts`：`DeliveryManager` 改为动作驱动：
  - `getDelivery(taskId)`、`isRunning(taskId)`、`waitForIdle(taskId?)` 保留。
  - 新增 `startAction(taskId, action: DeliveryAction, opts?: { confirmed?: boolean; commitMessage?: string }): Promise<DeliveryActionResult>`，
    `DeliveryActionResult = { started: boolean; delivery: TaskDeliveryView | null; reason?: string; needsConfirmation?: boolean }`。
  - 移除 `start()` / `retry()` 与自动交付后的 worktree/分支清理、自动冲突追问回调（`onMergeConflict`）。
  - 不修改 `deliver/retry` 之外的外部语义；不清理任务 worktree / 分支（由工作树管理页兜底）。
- `src/web/orchestrator.ts`：
  - `accept()` 不再调用 `delivery.start`；accepted 事件 detail 追加「验收只标记状态，不执行 git 操作；代码保留在任务分支/工作树」。
  - `async getOutcome(taskId): Promise<TaskOutcomeView>`（内部调 `buildTaskOutcome`）。
  - `workflowHooks` 注册 `gitDeliver(ctx, args)`（调用 `startAction` → `waitForIdle` → 返回结果）；清理自动交付冲突追问接线。
- `src/web/tools.ts` / `runner.ts`：新增总控工具 `git_deliver`（仅 coordinator 模式）：
  参数 `action: 'commit' | 'merge' | 'push'`、`confirmed?: boolean`、`commit_message?: string`。
  `ToolRunContext.workflow.gitDeliver` 与 `WorkflowHooks.gitDeliver` 同步接线。
  总控系统提示词（coordinator）注入「git 交付约定」动态块：约定文本 + 是否授权合并/推送；无约定时明确「git 操作需先询问用户」。
- `src/web/policy.ts`：`git_deliver` 的权限分类（动作内建确认门禁，策略层不额外拦截）。
- `src/web/app.ts` 路由：
  - `GET /api/tasks/:id/outcome` → `{ outcome: TaskOutcomeView }`
  - `POST /api/tasks/:id/deliver/:action`（action ∈ commit / merge / push；body `{ confirmed?: boolean }`）→
    完成后返回 `{ delivery, outcome }`；`started:false` → 409 + reason。**移除** `POST /api/tasks/:id/deliver/retry`。
  - `GET /api/workspaces/:id/git-habit` → `{ habit: GitHabit }`；`PUT /api/workspaces/:id/git-habit`（body `{ text }`）→ `{ habit: GitHabit }`。
- 前端（`web/src/`）：
  - `api.ts`：`taskOutcome(id)`、`deliverAction(id, action, confirmed?)`、`workspaceGitHabit(id)` / `saveWorkspaceGitHabit(id, text)`；移除 `retryDelivery`。
  - `components/task/DeliveryStatus.tsx` 改造为成果/交付面板：展示分支、基线、worktree 路径、dirty、改动统计、验证结论命令摘要、
    工作区习惯；按钮「提交并保留分支」「合并到基线」「推送到远端」（合并/推送未获习惯授权时先弹确认）。
  - `pages/TaskPage.tsx`：验收后/待验收展示成果面板并加载 outcome，去掉自动交付文案。

## 验收对照

- accept 后无任何 git 写入、无新的 `task_deliveries` 记录、worktree 与任务分支保留。
- `GET /outcome`（及任务页）可见成果事实包。
- 三个动作独立可调，成功/失败均有状态、事件与清晰错误；push 默认不会自动发生。
- 工作区 git 习惯可读可写（工作区设置与 AGENTS.md 两种来源），并注入总控提示词；为空回退询问。

## 后续回归与恢复（2027-01）

- 2026-12-31 的提交 `443228d`（子代理「后端：交付状态机与自动冲突闭环」）与 `69325a3`（子代理「前端实现」）曾把本方案整体回退：
  `orchestrator.accept()` 重新接回 `delivery.autoDeliverAfterAccept(taskId)`（`executeAutoDeliver`：commit → 工作区 git 习惯授权时自动 merge →
  约定要求推送时自动 push），并恢复 `resolving` 冲突自动处理与「交付待处理」状态；前端成果面板里的按需动作按钮同时被删掉。
  本文件、`AGENTS.md` 与 `README.md` 仍写「accept 后无任何 git 写入」，与实现矛盾。
- 2027-01 本次恢复：移除 `DeliveryManager.autoDeliverAfterAccept` / `executeAutoDeliver` 及 `accept()` 里的自动交付入口与自动交付事件文案，
  `accept()` 重新只写 `acceptedAt`、标记汇报已读、记 `accepted` 事件并通知；git 写入仍只由按需交付动作（`DeliveryManager.startAction`：
  commit / merge / push，前端成果面板或总控 `git_deliver`）显式触发，`task_deliveries` 只在这些动作里写入，worktree 与任务分支不清理。
- 保留自回退期间新增、且与按需交付相容的部分：手动 `merge` 遇到冲突时的自动处理闭环（`resolving` 状态、`conflictAttempts` /
  `conflictFiles`、`onMergeConflict` → `runner.runConflictResolveTurn`，仍受 `maxConflictAttempts` 限制），以及成果事实包
  （`GET /api/tasks/:id/outcome`）与任务页「成果与交付」面板（回退期间三个动作按钮被 `69325a3` 删除，只剩只读事实展示；
  按需动作按钮需随本次恢复补回，`web/src/api.ts` 的 `deliverAction` 已就位）。
- 回归防线：`plan-orchestration.test.ts` 保留「验收只写 acceptedAt 与 accepted 事件、不执行任何 git 写入、不产生交付记录」的用例；
  `AGENTS.md` 的「约定与坑」新增「验收不做 git 写入」条目。
