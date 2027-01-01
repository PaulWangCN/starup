# 应用更新不中断任务：执行面独立进程 + 版本化 runtime 滚动升级

## 问题

旧架构里 Electron 主进程（`desktop/main.ts`）直接 `startWebServer`：WebStore(sqlite) + McpManager +
WebRunner + WorkflowOrchestrator + Express API + SSE + 静态前端全部同进程。于是：

- 「安装新版本」= `app.quit()` = `server.close()` → `runner.shutdown()` 直接 `abort()` 所有在飞的 run；
- 重启后 `orchestrator.recoverInterrupted()` 把活跃计划写成 `paused / runtime_error / autoResume:false`，
  每个任务都要用户手动点「重试」；
- 更新中心对「有任务在跑」零感知，用户只能「等任务全结束」或「手动暂停全部 → 更新 → 手动全部继续」。

## 终态架构

```
┌──────────────────────────┐        ┌───────────────────────────────────────────┐
│ Electron 界面壳（可更新） │  HTTP  │ runtime 进程（按版本共存，长驻独立进程）      │
│ desktop/main.ts          │ ─────▶ │ src/web/runtimeMain.ts                     │
│  · RuntimeHost.ensure()  │        │  WebStore + Runner + Orchestrator + MCP    │
│  · 更新策略 / 更新中心    │        │  Express API + SSE + 静态前端              │
└──────────────────────────┘        └───────────────────────────────────────────┘
        │ spawn detach (ELECTRON_RUN_AS_NODE=1)
        ▼
<dataDir>/runtimes/instances/<runtimeId>.json   ← 实例登记 + 心跳（2s，15s 判死）
<dataDir>/runtimes/versions/<version>/           ← 版本化 runtime 快照（dist/ + web/dist/ + package.json + manifest.json）
web.db                                            ← WAL + busy_timeout=5000，新旧版本同时读写
  └─ runtime_claims(runtime_id, task_id, run_id, claimed_at)  ← 任务认领：哪一版 runtime 正在跑哪个任务
```

### 关键机制

1. **runtime 进程与实例登记**（`src/web/runtimeMain.ts` / `runtimeRegistry.ts`）
   - 独立进程启动 `startWebServer`，写实例记录（`starting → active → draining → stopped`），每 2s 刷新心跳。
   - `isInstanceLive` = 状态非 stopped && 心跳未过期 && 进程存活；宿主用 `liveInstances()` 找可复用/需排空的实例。

2. **版本化 runtime 快照**（`runtimeBundle.ts`）
   - 每个版本拷贝一份 `<dataDir>/runtimes/versions/<version>/`：`dist/`、`web/dist/`、`package.json`、`node_modules/`（依赖解引用后真实拷贝，快照自包含、脱离安装目录也能 require），
     临时目录写完后 rename，幂等，半成品自动清理；更新安装包替换安装目录时不打扰老版本 runtime 的运行。

3. **宿主编排**（`runtimeHost.ts`）
   - `ensureRuntime()`：有同版本 live 实例 → 复用其 url；否则就绪快照、spawn 新版本 runtime、轮询到 active（20s 超时）；
     若发现**旧版本** live 实例 → 向它们 `POST /api/runtime/drain {mode:'finish-tasks'}`，老实例跑完手上任务后自行退出。
   - 于是「滚动升级」= 新版本界面连新版本 runtime；老任务留在老版本进程跑完；新任务（新请求）落到新版本。

4. **任务认领与恢复隔离**（`store.runtime_claims` + `runner` + `orchestrator`）
   - run 开始认领 `claimTaskForRuntime(runtimeId, taskId, runId)`；`recoverInterrupted()` 遇到
     claim 属于**存活** runtime 的任务整任务跳过（绝不清状态）；只有死掉 runtime 的认领才按中断收尾。

5. **排空（drain）**（`runner.beginDrain`）
   - `finish-tasks`：不再接新任务（`beginRun` 门禁：只有本 runtime 已认领的任务可继续起 run），
     等活跃 run 归零（+80ms 安静窗口）后 resolve，收尾释放认领。
   - `pause-at-boundary`：不接新 run（含本 runtime 任务），运行中的 run 被中止；任务计划写
     `paused / pauseKind: 'interrupted_by_update'`；超时强杀会标「可能半成品，续跑前先检查工作区」。
   - 排空开始即冻结自动启动（autoFlow 自动开始入队，解冻后按序补启动）。

6. **更新中断 ≠ 失败**（`orchestrator`）
   - 新 pauseKind `interrupted_by_update`（非失败类，`taskPhase` / `trace` / `taskEvents` 一致归类，前端文案「更新中断」）。
   - 重启后的 `recoverInterrupted()` 对这类计划不覆盖，收尾后 `autoResumeInterrupted()` 自动续跑（等价 auto-retry，
     写「更新中断，已自动继续」事件；半成品时在 systemDirective 里要求先检查工作区）。其余真正的运行期崩溃仍按
     `runtime_error` 暂停等人工重试。

7. **更新时机策略**（`desktop/updateStrategy.ts`，持久化在桌面偏好）
   - `rolling`（默认）：直接安装；新版本启动时自动给旧 runtime 发 drain，不中断在跑任务。
   - `immediate`：安装前先 `POST /api/runtime/drain {mode:'pause-at-boundary'}`，装完新版本自动续跑。
   - `idle-window`：等到 `activeRuns === 0` 再装；等待期间 `POST /api/runtime/autostart {frozen:true}` 冻结自动启动。
   - `quiet-hours`：只在设定时段（可跨零点）内自动安装。

8. **控制接口**（`runtimeRoutes.ts`，仅在运行于 runtime 角色时暴露）
   - `GET /api/runtime/status` → `{ runtimeId, version, pid, state, draining, activeRuns, activeTaskIds, ... }`
   - `POST /api/runtime/drain { mode, timeoutMs? }`
   - `POST /api/runtime/autostart { frozen }` → `{ frozen, pending }`

9. **界面壳改动**（`desktop/main.ts`）
   - 不再 `startWebServer`；用 `RuntimeHost` + `nodeRuntimeLaunchSpec`（`ELECTRON_RUN_AS_NODE=1`）拉起 detached runtime，
     主密钥/桌面令牌走环境变量（令牌持久化在 `userData/desktop.token` 0600）。
   - 退出界面不再关闭 runtime；托盘新增「退出并停止全部任务」（先 drain(pause-at-boundary) 再退出，超时强杀）。
   - 更新中心显示运行中任务数与代价文案（「有 N 个任务正在运行：更新不会中断它们…」/「将中断 N 个运行中任务，更新后自动继续」），
     并提供策略选择、等待状态与取消。

## 删除的旧架构

- Electron 主进程内的 in-process `startWebServer` 路径与 `cleanup()` 里等待 `server.close()` 的阻塞逻辑；
- 「更新即退出 → 全部任务 runtime_error → 人工逐个重试」的旧恢复路径（更新中断改走 `interrupted_by_update` 自动续跑）。

## 验证

- `npx tsc --noEmit -p tsconfig.json` / `-p web/tsconfig.json` / `-p tsconfig.desktop.json --noEmit`
- `npx jest desktop/__tests__ --runInBand`
- 新增后端测试：`src/web/__tests__/runtime-{registry,bundle,store-claims,host,routes,drain-autostart}.test.ts`、`desktop/__tests__/{update-strategy,runtime-client}.test.ts`
- 全量 `npm test`
- 真实进程端到端：`npm run build && node scripts/verify-rolling-upgrade.cjs` —— 用 RuntimeHost 拉起 1.0.0 runtime、
  再拉 2.0.0（自动给旧版本发 drain）；断言旧 runtime 自行退出（exitCode=0）、实例登记 stopped、
  同版本再次 ensureRuntime 复用同一实例。

## 首次升级（从旧同进程版本上来）与平台差异

- **首次升级收敛**：`web.db` 的 `settings.last_runtime_version` 记录上次启动版本；版本变化（或首次写入）时
  `recoverInterrupted({ fromUpgrade: true })` 把上一版本（无 `runtime_claims`）遗留的活跃计划一次性收敛为
  `interrupted_by_update` 并自动续跑；同版本崩溃重启仍按 `runtime_error` 等人工重试。
- **控制面接线**：`runtimeMain` 在 `startWebServer` 之后把 `server.runner.getRuntimeControl()` 接入
  `/api/runtime/status` 与 `/api/runtime/drain`（status 报真实活跃 run，drain 走 `runner.beginDrain` 的排空语义）。
- **排空收尾栅栏**：run 的 `finally` 会登记 `settlePending`（`session_end` hooks、`onTaskRunSettled`、
  `pendingAutoFlow` 的 setImmediate 全部跑完才归零），drain 只在 `runs==0 && settlePending==0` 后才完成。
- **Windows 打包态引擎副本**：NSIS 安装器替换安装目录时会结束/占用同名 `StarUp.exe`，所以打包态先把 Electron 引擎
  （exe + dll/pak/bin/icudtl.dat…，排除 `resources`/`*.asar`）复制到 `<dataDir>/runtimes/engine/<electron 版本>/`
  并把副本可执行文件改名为 `starup-runtime.exe`（`desktop/runtimeEngine.ts`），runtime 从副本启动——
  安装目录被整体替换、安装器按映像名结束 `StarUp.exe` 都不再影响仍在跑的老 runtime，rolling 才成立。
  仅当引擎副本没建成、runtime 退回安装目录 exe 时，win32 打包态的 `rolling` 才降级为 `immediate`
  （`STARUP_UPDATE_ALLOW_ROLLING_ON_WIN=1` 可强制 rolling）。macOS 不需要副本（旧进程可从被替换的 .app 继续运行）。
- **滚动升级共存期间不收敛 + 退出后收尾**：启动时若 `liveInstances` 里还有别的存活 runtime（老版本在跑它的任务），
  先跳过 `recoverInterrupted` 与自动续跑，也不更新 `last_runtime_version`（避免把老 runtime 两轮之间的任务抢过来并发续跑）；
  `runtimeCoexistence.watchCoexistenceEnd` 轮询到其它 runtime 全部退出后再执行一次 `finishRecovery(false)`：
  旧 runtime 排空期间写成 `paused + interrupted_by_update` 的任务此时自动续跑，其余活跃计划按同版本崩溃语义落
  `runtime_error` 等人工重试，并消费掉版本信号。
- **引擎隔离以事实为准**：实例登记里带 `executablePath`（runtime 的 `process.execPath`）；宿主（`desktop/main.ts`）
  在 `ensureRuntime()` 之后用 `isRuntimeEngineExecutable(instance.executablePath, <DATA_DIR>/runtimes/engine)` 判定
  `runtimeEngineIsolated`——复用已存活同版本 runtime 时同样成立，不再依赖「本次界面进程是否亲自 launch」。

## 已知限制 / 后续

- Windows 引擎副本与 NSIS 安装器的交互（安装器是否仍会结束副本 exe）未在真实发版机上验证；副本 exe 不在安装目录、
  文件名与安装目录下的 `StarUp.exe` 不同目录，理论上安装器按安装目录/进程路径处理时不会命中，需发版验证。
- 版本快照与引擎副本都是一次性拷贝（开发环境各约百 MB 级），尚未做旧版本目录清理策略。
