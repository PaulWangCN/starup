# 计划编排：动态分工、步骤自检、自动返工降级门禁与 DAG 并行（2026-12）

面向 `src/web/orchestrator.ts` 的看板任务编排增强。目标：计划步骤真正由动态子 Agent 执行、能并行就并行、验证失败自动打回并把反馈交给开发、超过 3 次自动返工后降级为「编译/构建通过 + 运行无异常」门禁，约定优于配置。

## 1. 真正的分工（动态子 Agent）

- **规划约定**（`buildPlanPrompt` / `submit_plan` 工具描述）：总控只做规划、统筹、集成与收尾；实现工作交给 `subagents` 中内联定义的动态专家（用 `agentKey` 引用，解析为 `dyn-task-*` id）。
- **复杂任务**（步骤数 ≥ 3）在 `submitPlan` 中强制校验：
  - 必须定义至少 1 个 `subagents` 专家和 1 个独立 `reviewer`（只读评审，不能承担实现步骤）；
  - 实质实现步骤（非「验证/评审/调研」类、也非「规划/集成/汇总/收尾」类）不得由总控执行，也不得交给 reviewer；
  - 必须至少有一个步骤分配给 `subagents` 中的专家。
- 校验不通过时 `submit_plan` 返回 `success:false` 与逐条可执行提示，模型可在同一轮修正后重新提交；同轮连续 3 次仍不合格则暂停规划（`plan_failed`），避免死循环。无效计划不会物化动态专家。
- 1–2 步的简单任务保持兼容：允许总控自己执行，不要求定义专家或 reviewer。
- 通过校验后才调用 `materializeTaskSubagents` / `materializeTaskReviewer` 落库；步骤的 `agentId` 直接指向 `dyn-task-*`，`runOneStep` 创建步骤会话时使用该 `agentId`，会话 `agentId/agentName` 即对应动态专家。
- 验收由 `resolveReviewerForTask` 解析：阶段指定 Agent > 本任务内联 reviewer 动态专家 > 总控自审。

## 2. 步骤完成自检

在 `runOneStep` 中，步骤运行 `completed` 后由 `verifyStepCompletion` 做确定性守卫（不依赖模型自述，也不依赖 runner 工具挂起）：

- **汇报措辞守卫**：最终回复明确承认未完成（如「只完成只读调研」「尚未完成」「仅完成部分改动」等）即判未通过。
- **工作树指纹守卫**：步骤数 ≥ 3 且非只读/集成类步骤时，对比步骤开始前与完成后的 `gitFingerprint`（HEAD + `status --porcelain` + `diff --binary` + 未跟踪文件内容）。声称完成但工作树零改动即判未通过。只读/验证/评审/调研类步骤与集成收尾步骤允许无文件改动。
- 首次未通过时写 `step_verification` 事件，并在**同一会话**追加一次纠正提示（`【系统自检未通过】…`）；纠正后仍不通过则把步骤标为 `failed`，错误信息包含明确反馈，进入自动返工流程（`source: 'step'`）。
- 非 Git 工作目录没有指纹（`fpBefore === null`），此时只做汇报措辞守卫。

## 3. 自动返工（上限 3 次）与降级门禁

- 三种失败来源统一走 `autoRework(rt, row, board, stage, { source: 'review' | 'receipt' | 'step', feedback })`：
  - 验收未通过（`reviewFlow` passed=false）；
  - 交付回执失败（`maybeGenerateTaskReceipt` → failed）；
  - 步骤执行失败（含自检未通过、并行合并冲突）。
- 自动返工不暂停等用户：归档当前计划（`archivePlanForReplan` 写 revision）、把任务退回开发阶段、写入带反馈的重规划占位计划，`drive` 继续下一轮循环重新规划 → 重新执行 → 重新验证。
- 次数与反馈持久化在 `task_plans` 新列（`auto_rework_count`、`feedback`、`degraded`、`scheduling_version`，经 `ensureColumn` 迁移），只计自动返工，用户打回仍用 `rework_count`。规划与步骤提示词都会带上最近一次反馈（重启后仍有效）。
- 自动返工达到上限 3 次后，不再重新规划，进入 `degradedGate`：
  - 复用 `receipt.ts` 的 `detectReceiptCommands` 探测 `typecheck / type-check / build / test` 脚本，**优先只跑编译类**（`typecheck`、`type-check`、`build`），跳过测试；探测不到编译类命令时退回执行全部已探测命令；两类都没有则暂停（绝不把未验证的东西交付）。
  - 通过 `sandbox.runControlledExec` 在任务 cwd 受控执行；全部退出码 0 → 写 `degraded_passed` 事件、`plan.degraded = true`，推进到 `done` 阶段（仍进入人工验收）；失败 → 写 `degraded_failed` 事件并 `pauseTask('review_failed')` 保留失败证据。
- `DeliveryReceipt` 类型预留可选 `degraded?: boolean`（本路径不生成回执，仅作字段兼容）。

## 4. DAG 并行执行

- `submitPlan` 写入 `schedulingVersion = 2` 标记 DAG 调度；`executeSteps` 根据 `dependsOn` 计算就绪步骤，同一时刻派发多个（上限 `resolveParallelLimit`：看板 `parallelLimit` > 设置 `plan_parallel_limit` > 默认 3，钳制 1..4）。旧计划（`schedulingVersion < 2`）与串行上限（1）仍逐步执行。
- **隔离**：并行写步骤各自使用独立 git worktree + 分支（`starup-step-<task>-<seq>-<rand>`）；派发前若任务 worktree 有未提交改动会先自动提交快照，并从当前 HEAD 创建 worktree。步骤完成后各自提交，编排器按步骤顺序把分支 `git merge --no-ff` 回任务 worktree；合并冲突则中止合并、该步标记失败（`merge_conflict`）并进入自动返工。最后清理临时 worktree 与分支。
- **回退**：非 Git 仓库、任务隔离关闭、无法创建 worktree、无 HEAD 等情况自动回退为串行（`ready[0]`），并写 `info` 事件（`parallelFallback: true` + 原因）。
- 只读/集成步骤不分配隔离 worktree，在任务 worktree 执行；当既有并行波次结束并合并后再调度它们。
- 多槽运行态：`Runtime.active` 记录所有在途运行（规划/步骤/评审/返工），单槽字段 `currentSessionId/currentRunId/currentStepId` 指向最近登记项以保持兼容；暂停/取消/停止会逐一停止所有在途步骤会话。并行波次内步骤失败时等待其它在途步骤结束、清理隔离工作树后统一进入返工。
- 编辑计划（`editPlan`）保存时保留 `dependsOn`。

## 5. 数据与事件

- `task_plans` 新增列：`auto_rework_count`（默认 0）、`feedback`（TEXT）、`degraded`（0/1）、`scheduling_version`（默认 0）。
- `TaskPlan` 新增字段：`autoReworkCount`、`feedback`、`degraded`、`schedulingVersion`；`Board` 新增可选 `parallelLimit`。
- `WorkflowView` 顶层新增：`autoReworkCount`、`maxAutoRework`（3）、`feedback`、`degraded`、`parallelLimit`。
- 新任务事件类型：`step_verification`（自检通过/未通过）、`degraded_passed`、`degraded_failed`；`rework_requested` 现覆盖三种自动返工来源。
- Trace 映射：`step_verification` 归入步骤 span，`degraded_passed/degraded_failed` 归入 milestone，`rework_requested` 沿用既有映射。

## 6. 限制与边界

- 并行调度要求任务是 Git 仓库且有至少一次提交；非 Git 恢复串行。Windows 下路径与分支清理依赖 `git worktree remove --force` / `git branch -D`，若清理失败仅尽力 `git worktree prune`。
- 合并策略为按步骤顺序的 `--no-ff` 合并，不自动解决同文件冲突；冲突交给自动返工重规划处理。
- 自检的工作树零改动守卫只在步骤数 ≥ 3 时启用（避免 1–2 步简单任务误伤）；从未提交过任何内容的仓库不启用该守卫。
- 步骤自检的「未完成措辞」识别基于启发式正则，可能对特殊措辞漏判/误判；更强的语义判断留给验收评审。
- 降级门禁仅执行探测到的脚本命令，不做代码语义审查。
- 并行步骤的会话在独立 worktree 执行，收尾/清理后前端仍可通过会话 `branch` 字段看到其分支名；自动提交与合并提交均为本机 git 操作，不推送远端。
- 相关测试：`src/web/__tests__/plan-orchestration.test.ts`（A1–A3 / B1–B3 / C1–C2 / D1–D3）。
