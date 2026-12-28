# 只读验证报告：高性价比可靠性加固（步骤 3，5 项验收与质量门）

- 验证日期：2026-12-28
- 验证基线：`4576317..HEAD`（HEAD = `38c7979`）
- 验证性质：只读验收；本步骤唯一新增文件为本报告，未修改任何业务源码、测试或配置。

## 结论

**评审结论：不通过（FAIL）**。

- 第 1–4 项（结构化验收、Host/Origin 来源守卫、流式健康守卫、重启自动续跑与 10 分钟熔断）实现、单测、前端展示均落地，定向测试与完整质量门全部通过。
- **第 5 项「桌面顺手包」（有运行中任务时 `powerSaveBlocker` 防休眠 + 新收件箱项桌面通知）在 `4576317..HEAD` 中没有任何实现、接线或单测**，因此 5 项验收不满足，需返工。
- 上下文压缩（`src/web/context.ts`）与记忆模块（`src/web/memory.ts`）未被修改。

## 一、改动范围核对

`git log --oneline 4576317..HEAD`：

```
38c7979 StarUp: 合并步骤 1「实现重启自动续跑与 10 分钟熔断（含单测）」
c3575e1 StarUp: 步骤 1「实现重启自动续跑与 10 分钟熔断（含单测）」
f652577 StarUp: 合并步骤 2「流式健康守卫：工具参数退化检测与 SSE 重臂」
f6c68fa StarUp: 步骤 2「流式健康守卫：工具参数退化检测与 SSE 重臂」
0ae3eaf StarUp: 合并步骤 1「Web 控制台 Host/Origin 来源守卫」
18205eb StarUp: 步骤 1「Web 控制台 Host/Origin 来源守卫」
a9d5984 StarUp: 合并步骤 3「结构化验收与逐条结果」
7bbe4dc StarUp: 步骤 3「结构化验收与逐条结果」
```

`git diff 4576317..HEAD --name-only`（25 个文件）：

- 后端：`src/core/llm/LLMService.ts`、`src/core/llm/streamHealth.ts`、`src/web/acceptanceReport.ts`、`src/web/app.ts`、`src/web/cli.ts`、`src/web/evolution.ts`、`src/web/hostGuard.ts`、`src/web/orchestrator.ts`、`src/web/reviewCriteria.ts`、`src/web/runner.ts`、`src/web/server.ts`、`src/web/taskEvents.ts`、`src/web/tools.ts`
- 测试：`src/web/__tests__/delegation.test.ts`、`host-guard.test.ts`、`plan-orchestration.test.ts`、`rate-limit-resilience.test.ts`、`receipt.test.ts`、`restart-recovery.test.ts`、`review-criteria.test.ts`、`stream-health.test.ts`、`workflow.test.ts`
- 前端：`web/src/lib/reviewGrades.ts`、`web/src/pages/TaskPage.tsx`、`web/src/styles/task.css`

未修改核实：

- `git diff --name-only 4576317..HEAD -- src/web/context.ts src/web/memory.ts src/web/promptAssembly.ts` → 空输出。
- `git log --oneline 4576317..HEAD -- desktop web/src/lib/desktop.ts web/src/types/desktop.d.ts` → 空输出。
- 第 5 项相关标识全仓检索 `powerSaveBlocker` / `new Notification` / `desktop:task-activity` / `notify-inbox` / `inbox-notify` / `presence` → 0 条匹配。
- `desktop/__tests__` 仍只有既有 5 个 update 相关测试（`merge-mac-update-info`、`update-download`、`update-install`、`update-manager`、`updater`）。

## 二、逐项核对

| # | 验收项 | 结论 | 证据 |
| --- | --- | --- | --- |
| 1 | 结构化验收 | 通过 | `src/web/reviewCriteria.ts`：`reviewCriteriaId`（L51-53，`step-<seq>-c<index>`）、`buildReviewCriteria`（L59-78，空验收标准回退 `c1` 默认条款）、`formatReviewCriteriaForPrompt`（L81-93）、`validateReviewGrades`（L107-189，拒绝缺失/重复/未知/非严格布尔/空 evidence，总体 `passed` 由逐条结果重算并校验一致）、`formatFailedCriteria`（L192-197）、`serializeReviewGradesBlock`/`splitReviewGradesBlock`（L209-254）。`src/web/orchestrator.ts`：L2320-2330 `reportReview` 接入逐条校验；L3761-3793 `buildReviewPrompt` 列出带稳定编号的各步骤验收标准；L2255-2306 评审产物/事件写入 `grades`，未过条款经 `formatFailedCriteria` 进入 `autoRework` feedback。`src/web/tools.ts` L998-1021 `report_review` schema 含 `grades`。前端：`web/src/lib/reviewGrades.ts` + `web/src/pages/TaskPage.tsx` L904-905、L3191-3269 展示逐条结果与通过计数。单测：`review-criteria.test.ts` 24 个 test（含后端结果块与前端解析互通）。 |
| 2 | Host/Origin 来源守卫 | 通过 | 新增 `src/web/hostGuard.ts`；`src/web/app.ts` L61 引入、L311 在桌面令牌校验之前挂载 `createHostOriginGuard({ allowedHosts, allowedOrigins })`；`WebAppOptions` / `StartWebServerOptions` 支持选项与环境变量 `STARUP_ALLOWED_HOSTS` / `STARUP_ALLOWED_ORIGINS`；`src/web/cli.ts` 支持 `--allowed-hosts` / `--allowed-origins`。单测 `host-guard.test.ts`：纯函数矩阵（Host 回环与端口、缺失/畸形、allowedHosts、Origin、Sec-Fetch-Site、仅 `/api/*` 与非 GET/HEAD 生效）+ HTTP 集成（默认 403、Vite 代理放行、allowedHosts/allowedOrigins/环境变量、桌面令牌模式 403/401/200）。 |
| 3 | 流式健康守卫 | 通过 | 新增 `src/core/llm/streamHealth.ts`：`STREAM_DEGENERATION_WINDOW_CHARS = 16384`、`STREAM_DEGENERATION_MAX_PERIOD = 256`、`detectRepetitiveDegeneration`（KMP 周期判定纯函数）、`StreamDegenerationGuard`（增量守卫）、`formatToolArgumentDegenerationError`、`classifySseLine` / `isRealSseDataLine`。`src/core/llm/LLMService.ts` 在流式工具参数增量上运行守卫，命中抛不可重试 `LLMRequestError` 并中止；SSE 仅真实 `data` 且产出有效增量时 `ctx.armIdle()`，keepalive/注释/空行/`ping` 不重臂。单测 `stream-health.test.ts` 5 组（纯函数、增量守卫、SSE 行分类、mock SSE 中止、空闲超时重臂）。 |
| 4 | 重启自动续跑 + 10 分钟熔断 | 通过 | `src/web/orchestrator.ts` L152-156 常量（续跑窗 24h、熔断窗 10min、阈值 2）与 `RecoverInterruptedOptions`；L3461-3607 `recoverInterrupted(opts)`：429 等待任务保留原路径；活跃任务窗内收尾 running run/步骤、记录 `resumed` 事件（`auto: true`、`reason: 'restart'`、`attempt`、`windowMs`、`lastActivityAt`）、`setImmediate` 调 `start()`；窗外置 `paused/runtime_error`；L3625-3660 `autoResumeBreakerState` 统计熔断窗内且晚于最近用户消息的自动恢复，达到阈值写 `paused` + 明确 `pauseReason` + `failure` 事件（`autoResumeCircuitBroken: true`），新用户消息后恢复。单测 `restart-recovery.test.ts` 6 个 test（窗内续跑、超窗、窗口注入、熔断、新用户消息恢复、已完成步骤不重跑）+ `rate-limit-resilience.test.ts` 429 等待路径回归通过。 |
| 5 | 桌面顺手包 | **不通过（缺失）** | 无 `desktop/presence.ts`、`desktop/inbox-notify.ts` 或对应单测；`desktop/main.ts` / `desktop/preload.ts` 未接入 `powerSaveBlocker` / `Notification` / IPC；`web/src/types/desktop.d.ts`、`web/src/lib/desktop.ts`、`web/src/components/AppShell.tsx`、`web/src/pages/SettingsPage.tsx` 均无改动；上述标识全仓 0 匹配。 |

### 第 5 项修复点（返工要求）

1. `desktop/presence.ts`：按运行中任务数启停 `powerSaveBlocker.start('prevent-app-suspension')`，任务归零 / 窗口关闭 / `before-quit` / 设置开关关闭时 `stop`。
2. `desktop/inbox-notify.ts`：通知入参清洗与截断、按稳定 key 去重、限流；仅在窗口隐藏或未聚焦且未静音时弹通知；点击通知恢复并聚焦窗口（可跳转收件箱）。
3. `desktop/main.ts`：注册 `desktop:task-activity`、`desktop:notify-inbox` 等 IPC handler，补齐白名单校验与生命周期释放。
4. `desktop/preload.ts`：增加具名白名单方法；同步 `web/src/types/desktop.d.ts` 与 `web/src/lib/desktop.ts` 安全降级封装。
5. 前端：`web/src/lib/` 增加偏好/运行任务计数/通知去重纯逻辑；`AppShell.tsx` 上报运行中任务数并轮询收件箱；`SettingsPage.tsx` 增加「任务运行时防止休眠」「桌面通知」两个 localStorage 持久化开关（默认开启）。
6. `desktop/__tests__/` 补防休眠与通知纯逻辑单测；完成后重跑 `npx jest desktop/__tests__`、`npm run build:desktop`、`npm run web:build`、`npm test`。

## 三、命令与真实结果

环境说明：该 worktree 初次验证时无 `node_modules`，先执行 `npm ci --no-audit --no-fund`（added 808 packages）；`node_modules/` 与构建产物均在 `.gitignore` 内。

| 命令 | 结果 |
| --- | --- |
| `npx jest src/web/__tests__/review-criteria.test.ts host-guard.test.ts stream-health.test.ts restart-recovery.test.ts rate-limit-resilience.test.ts desktop/__tests__` | 退出码 0；Test Suites 10 passed / 10 total；Tests 105 passed / 105 total；单套件均 PASS（review-criteria、host-guard、stream-health、restart-recovery、rate-limit-resilience、desktop 的 5 个既有 update 测试） |
| `npm run build`（`tsc`） | 退出码 0，无错误 |
| `npm run build:desktop`（`tsc -p tsconfig.desktop.json`） | 退出码 0，无错误 |
| `npm run web:build`（`vite build`） | 退出码 0，built in 15.59s |
| `npm test` | 退出码 0；Test Suites 57 passed / 57 total；Tests 988 passed / 988 total；Time 169.799 s |
| `npm run version:check` | 退出码 0；版本校验通过：26.12.11（规则：{年份}.{月份}.{构建次数}） |

说明：`build:desktop` 与既有 `desktop/__tests__` 通过只说明原桌面更新模块未回归，不代表第 5 项已实现。

## 四、遗留风险与备注

1. 第 5 项缺失是本次 FAIL 的唯一原因；补齐后需重新走本验证清单。
2. jest 全量与定向运行均出现「A worker process has failed to exit gracefully … Active timers」提示，为既有测试 teardown 噪音，不影响退出码与用例结果。
3. `npm ci` 时 npm 11 提示 `esbuild` / `unrs-resolver` / `electron-winstaller` 的 install script 未在 allowScripts 白名单；本次构建与测试均正常，严格环境下需留意。
4. 只读性：业务源码、测试、配置零改动；`git status` 仅显示本报告这一个新增文件。
