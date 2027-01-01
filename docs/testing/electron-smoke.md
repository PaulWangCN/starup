# Electron 桌面端真实窗口冒烟（electron-smoke）

`scripts/electron-smoke.cjs` 用**真实 Electron 进程**（`node_modules/electron/dist/electron.exe .`，非 Chrome、非独立 Web 服务）启动 StarUp 桌面端，经 CDP 巡检首屏、主题与全部页面路由，并输出结构化 JSON 报告与截图。它不修改业务源码，也不接触真实用户数据。

## 运行

```powershell
# 全新构建 + 启动 + 巡检 + 清理（约 40 秒；Windows 实测完整运行 39.3 秒，其中构建 17.0 秒）
node scripts/electron-smoke.cjs

# 复用现有 dist/ 与 web/dist/，跳过构建（约 20 秒）
node scripts/electron-smoke.cjs --skip-build

# 保持窗口打开 10 秒供人工/CUA 复核真实桌面窗口，同时写 JSON 报告
node scripts/electron-smoke.cjs --skip-build --hold 10000 --report .tmp/electron-smoke.json
```

- 退出码：`0` 全部通过；`1` 存在失败项（见报告 `failures`）；`2` 参数错误。
- stdout 只输出 JSON 报告；日志（`[electron-smoke] ...`）写 stderr，不污染报告。
- 参数：`--skip-build` 跳过 `npm run build` / `build:desktop` / `web:build`；`--hold=<ms>` 巡检完成后保持窗口打开；`--timeout=<ms>` 等待 Electron 启动/首屏总超时（默认 90000）；`--report=<file>` 写入 JSON 报告；`--screenshot-dir=<dir>` 截图目录（默认 `docs/screenshots`）；`--help`。`--flag=value` 与 `--flag value` 均可。

## 隔离与启动方式（不改 `desktop/main.ts`）

`desktop/main.ts` 已有 E2E 钩子，脚本按以下环境变量启动 Electron（`cwd` 为仓库根、入口 `electron.exe .`，即 `app.isPackaged=false` 的开发态）：

| 变量 | 用途 |
| --- | --- |
| `STARUP_DESKTOP_E2E=1` | 绕过单实例锁、不写窗口状态、固定 1380×880 窗口，允许 DevTools |
| `STARUP_DESKTOP_USER_DATA` | 指向 `fs.mkdtemp(os.tmpdir()/starup-electron-smoke-*)`，隔离 `logs/main.log`、Electron 缓存与 sessionData |
| `STARUP_DESKTOP_DATA_DIR` | 指向临时目录下的 `data/`，隔离 `web.db`、记忆等业务数据 |
| `STARUP_DESKTOP_DEBUG_PORT` | 随机空闲端口，开发态追加 `--remote-debugging-port`（仅 127.0.0.1） |
| `STARUP_UPDATE_DISABLE_AUTOCHECK=1` | 冒烟期间不检查更新（发现新版本后也不会自动下载，需用户确认后才下载） |

脚本还会删除 `ELECTRON_RUN_AS_NODE`，避免继承到无关环境时把 Electron 当普通 Node 启动。**不读写** `%APPDATA%\StarUp` 或仓库内 `.starup`。测试结束删除整个临时目录（目录内所有内容均为本次运行产生的测试数据）。

## 自动化流程

1. **构建**（可跳过）：依次 `npm run build`、`npm run build:desktop`、`npm run web:build`，并校验 `dist/desktop/main.js`、`dist/web/server.js`、`web/dist/index.html` 存在且大小合理。
2. **准备隔离目录与端口**：创建临时 `userData` 与 `data`；用 `net.Server.listen(0)` 取随机空闲调试端口（不与固定 3200 冲突）。
3. **启动真实 Electron**：`spawn(electron.exe, ['.'])`，轮询 `http://127.0.0.1:<debugPort>/json/list` 等到本地页面 target；用 Node 24 内置 `WebSocket` 实现最小 CDP 客户端（无第三方依赖），启用 `Runtime`/`Log`/`Page`/`Network`（禁用缓存）并在 reload 前持续采集。
4. **首启引导**：全新数据目录会先出现桌面首次引导（`.onboarding`）。脚本通过 `POST /api/setup/complete` 完成引导（与「跳过」按钮同一 API），随后 `Page.reload` 进入正常 `app-shell`，并要求首次加载为 `对话 · StarUp`。同时校验一次性 `desktop_token` 已被 302 移除、最终地址栏是 `http://127.0.0.1:<port>/#/chat`；报告中的 URL 一律将 `desktop_token` 值替换为 `<redacted>`（不落盘明文）。
5. **首页与主题**：采样首屏（地址/标题/侧栏/强调色/背景/主区文案），截图浅色首页 → 点击 `.theme-toggle` 切深色（校验 `data-theme`、`localStorage['starup.theme']`、背景变化、按钮文案）→ 截图深色首页 → 再点一次切回浅色并校验还原。默认必须是 `light`。同时采样桌面标题条：Windows/Linux 必须渲染 40px 自绘标题条、`-webkit-app-region` 拖拽区、仅「文件」「帮助」两个菜单入口、侧栏旧品牌隐藏且主区从标题条下方开始；macOS 使用系统标题栏（不渲染自绘标题条）。
6. **紫色渐变与强调色扫描**：对每个页面同时扫描 (a) 所有可见元素的计算样式 `backgroundImage`，判断渐变中是否出现紫色区间（HSL：色相 235°–325°、饱和度 ≥ 0.30、亮度 0.12–0.90、alpha > 0.05）；(b) 页面可访问的样式表规则中 gradient 函数里的 `--purple` 引用或紫色字面量；(c) 实际 `--accent` 色值须为青/松石青（色相 150°–205°、饱和度 ≥ 0.15），`--purple` 令牌须为低饱和中性石墨而非紫色。浅色/深色首页与 14 条路由全部执行（Agent 管理页、Skills 页、夜航页、评测页与自我迭代页等已移除页面不再巡检，ROUTES 为 14 条）。
7. **路由巡检**：经 `location.hash` 依次进入全部 14 个页面（直接触发懒加载与接口请求），等待 `document.title` 匹配、`.app-shell` 存在、无 `.page-loading`、`main.app-main` 有可见文本且页面根节点存在；静默网络后逐路由截图，其中 `capabilities` 保存为 `docs/screenshots/electron-capabilities.png`、`reliability` 保存为 `docs/screenshots/electron-reliability.png`（均为路由截图，首页另有浅/深两张），并采样计算样式与路由内的 console/网络异常。

   | 路由 | hash | 期望标题 | 必测 |
   | --- | --- | --- | --- |
    | chat（首页） | `#/chat` | 对话 · StarUp | 是 |
    | inbox | `#/inbox` | 收件箱 · StarUp | 否（附加） |
    | board 看板 | `#/board` | 看板 · StarUp | 是 |
    | tasks 任务 | `#/tasks` | 任务 · StarUp（h1 任务总览） | 是 |
    | schedules 定时任务 | `#/schedules` | 定时任务 · StarUp | 否（附加） |
    | capabilities 能力 | `#/capabilities` | 能力 · StarUp | 否（附加） |
   | models 模型 | `#/models` | 模型 · StarUp | 是 |
   | codegraph | `#/codegraph` | 代码图谱 · StarUp | 否（附加） |
   | mcp | `#/mcp` | MCP · StarUp | 否（附加） |
   | settings 设置 | `#/settings` | 设置 · StarUp | 是 |
   | memory | `#/memory` | 记忆 · StarUp | 否（附加） |
   | usage | `#/usage` | 用量 · StarUp | 否（附加） |
   | hooks | `#/hooks` | Hooks · StarUp | 否（附加） |
   | reliability 可靠性 | `#/reliability` | 可靠性 · StarUp（h1 可靠性与 Trace） | 否（附加） |

   「必测」路由失败记为 failure；附加路由同样执行断言，失败也计入（便于发现新页面回归）。
8. **真实窗口可见性探测**（Windows）：调用 `user32` 的 `EnumWindows`/`IsWindowVisible`/`IsIconic`/`GetWindowTextW`/`GetWindowRect`/`GetForegroundWindow`/`SendMessageTimeout(WM_NULL)`，按 Electron 主进程 PID 找到顶层窗口，报告标题、矩形、是否可见/最小化/响应/前台。窗口不可见、无响应、尺寸异常记为 failure。非 Windows 记为 warning 并跳过。
9. **主进程日志与退出**：读取临时 `logs/main.log`，出现 `uncaughtException|unhandledRejection|渲染进程退出|启动失败|启动异常|本地服务启动失败|窗口无响应|创建窗口失败` 任一字样记为 failure；要求 Electron 退出码 `0` 且非强制结束。清理顺序：先发 CDP `Browser.close`（Electron 触发 `before-quit` 并正常关闭本地服务；不等待回包，连接断开即视为送达；注意桌面端点击窗口关闭按钮只隐藏到系统托盘，真正退出走 `app.quit()` / `before-quit`，因此脚本通过 CDP 退出仍会优雅结束进程）→ 等待退出最多 12 秒 → 仍未退出则 `taskkill /PID <pid> /T /F` 兜底（记 warning）→ 用 PowerShell `Win32_Process` 枚举残留 `electron.exe` 并清理 → 重试删除临时目录。任何 exit≠0 或进程残留都会体现在 `failures`。

## 报告字段（JSON）

顶层：`ok`、`durationMs`、`environment`、`build`（步骤与产物）、`temp`、`electron`（pid/调试端口/UA/退出码/`gracefulExit`/`forceKilled`）、`window`（CDP target 与 `desktopProbe`）、`startup`（首启引导、各阶段耗时、`tokenStrippedFromAddress`、`addressAfterBoot`）、`home`（首屏快照 + 样式扫描 + 截图信息）、`theme`（默认/切换/持久化/背景/强调色）、`routes[]`（每条路由 `ready`、`readyMs`、`blank`、`title`、`h1`、`mainTextLength`、`screenshot`、`gradientPurple`、`accentIsTeal`、`issues`）、`console`（`exceptions`/`errors`/`warnings`/`browserLogs` 带路由归属）、`network`（`apiResponses`、`api4xx`、`api5xx`、`failedRequests`、`externalHosts`）、`mainProcess`（日志路径/可疑行/退出）、`screenshots`、`cleanup`、`failures[]`、`warnings[]`。

失败码：`BUILD_FAILED`、`BUILD_ARTIFACT_MISSING`、`ELECTRON_LAUNCH_FAILED`、`CDP_TIMEOUT`、`PAGE_TARGET_MISSING`、`FIRST_SCREEN_TIMEOUT`、`RELOAD_SHELL_TIMEOUT`、`SETUP_COMPLETE_FAILED`、`TOKEN_IN_ADDRESS`、`PAGE_EXCEPTION`、`CONSOLE_ERROR`、`CSP_VIOLATION`、`API_5XX`、`REQUEST_FAILED`、`THEME_*`、`PURPLE_GRADIENT*`、`ACCENT_NOT_TEAL*`、`PURPLE_TOKEN*`、`TITLEBAR_*`、`SCREENSHOT_*`、`WINDOW_*`、`ROUTE_*`、`MAIN_LOG_CRASH`、`ELECTRON_BAD_EXIT`、`PROCESS_NOT_EXITED`、`SCRIPT_ERROR`。

## 断言范围

- 真实 Electron 43.10.1 / Chromium 150 进程（`electron.exe .`）创建的窗口存在且标题为 `StarUp`，加载 `http://127.0.0.1:<随机端口>/?desktop_token=...`，随后 302 到 `#/chat` 且地址栏不再含令牌；UA 含 `StarUp/<版本号>` 与 `Electron/43.10.1`；`window.starupDesktop` 桥存在（侧栏显示 `v<版本号> · DESKTOP`）。
- 桌面标题条：非 macOS 平台必须存在 `.desktop-titlebar`（高 40px、位于顶部），菜单只有「文件」「帮助」，`.has-desktop-titlebar` 生效、侧栏旧品牌隐藏、主区顶部位于标题条之下；只有菜单模板、IPC 白名单与窗口控制行为由 `desktop/__tests__/menu.test.ts` 单测覆盖。
- 全新数据目录首屏出现首次引导；经 `/api/setup/complete` 后 reload 直接进入应用。
- 托盘右键菜单：Windows 走自绘菜单（`desktop/tray-menu.html` + `desktop/tray-menu-preload.ts`，经 `tray-menu:*` IPC 通信，不调用 `tray.setContextMenu`，创建/加载失败时降级回原生菜单）；macOS（原生 NSMenu）与 Linux（Electron Tray 不支持 `right-click` 事件，只能用 `setContextMenu` 的 AppIndicator/DBusMenu）保留原生菜单。页面无外链资源与构建复制接线由 `desktop/__tests__/tray-menu-page.test.ts`、定位与主题逻辑由 `desktop/__tests__/tray-menu.test.ts` 覆盖（本冒烟脚本不自动点开托盘）。
- 首页与 14 条路由（含 `#/tasks` 任务页与 `#/capabilities` 能力页）：标题、h1/正文可见文本（非空白、无加载占位）、根节点存在、浅/深色下背景无紫色渐变、强调色为松石青、单路由截图 > 12 KB 且为合法 PNG（宽高与视口一致）。
- 主题：默认 `light`；切换后 `data-theme=dark`、localStorage 持久化、`body` 背景由 `rgb(251,251,252)` 变 `rgb(26,26,30)`；切回浅色完全还原；深色强调色 `#8fc4be`。
- 全局：无未捕获 `Runtime.exceptionThrown`、无 `Runtime.consoleAPICalled(type=error)`、无 CSP 违规日志、无 `Network.loadingFailed`（本机）、无 `/api/*` 4xx/5xx、无外部主机请求、主进程日志无 crash 痕迹、Electron 优雅退出且无残留进程。

## 基线结果

> 以下两条基线均采集于 Agent 管理移除之前（当时含 Agent 管理页，共 19 条路由；表中已略去此后移除的旧页面条目）；当前脚本 `ROUTES` 为 14 条，不再巡检已删除的 Agent 管理页、Skills 页、夜航页、评测页与自我迭代页等旧页面。

2026-12-28，「26.12.11 计划编排可视化 / 自动计费 / 审批理由 / 自迭代页滚动」改动工作区，StarUp `26.12.10`（待发布 `26.12.11`），Electron `43.10.1`（Chromium 150.0.7871.250），Node `v24.22.3`，Windows x64。本轮为含构建的完整运行（`npm run build` + `build:desktop` + `web:build` 后启动 Electron）。

| 项目 | 结果 |
| --- | --- |
| 首屏/启动 | 引导页首次出现；CDP 连接 1.39s；reload 194ms；app-shell 2.42s（从启动算） |
| 真实窗口（user32 探测） | 找到 Electron 主窗口 pid，可见 `isVisible=true`、未最小化、响应 `WM_NULL`、前台；1380×880 @ (270,80)，标题「对话 · StarUp」 |
| 主题 | 默认 light → dark → light 还原；侧栏/背景/强调色令牌（`#2c5f63` / `#8fc4be`，`rgb(251,251,252)` / `rgb(26,26,30)`） |
| 样式 | 浅/深首页及 19 路由：计算样式紫色渐变 0、样式表紫色 gradient 规则 0、accent 全部为松石青、`--purple` 为中性石墨 |
| 路由（readyMs / 截图） | chat 4ms/52.2KB；inbox 369ms/47.0KB；board 369ms/59.4KB；tasks 10ms/59.4KB；night 362ms/79.6KB；schedules 353ms/88.9KB；capabilities 404ms/103.6KB；agents 403ms/97.7KB；models 328ms/49.7KB；codegraph 333ms/169.5KB；mcp 333ms/46.9KB；settings 323ms/111.2KB；memory 322ms/75.7KB；usage 339ms/56.8KB；iteration 340ms/94.6KB；hooks 335ms/104.2KB；reliability 334ms/40.5KB。全部 `ready=true`、`blank=false`（iteration 页切到三个 tab 后截图为 `electron-self-iteration.png`） |
| 错误清单 | 未捕获异常 0、console.error 0、浏览器日志 error 0、API 4xx 0、5xx 0、失败请求 0、外部主机 0；157 个请求中 64 个 API 响应均 2xx；主进程日志 2 行无可疑行（日志显示 `StarUp 26.12.10 本地服务已启动`） |
| 退出与清理 | Electron 退出码 0、`gracefulExit=true`、未强制结束、残留 Electron 进程 0、临时目录删除成功 |
| 耗时 | 含构建 + 启动 + 19 路由的完整运行 48.8s（`build` 12.1s、`build:desktop` 1.7s、`web:build` 6.8s） |

**上一轮基线（StarUp `26.12.8`，19 条路由，2026-12-28）**：

| 项目 | 结果 |
| --- | --- |
| 首屏/启动 | 引导页首次出现；CDP 连接 1.31s；reload 174ms；app-shell 2.82s（从启动算） |
| 真实窗口（user32 探测） | 找到 Electron 主窗口 pid，可见 `isVisible=true`、未最小化、响应 `WM_NULL`、前台；1380×880 @ (270,80)，标题「对话 · StarUp」 |
| 主题 | 默认 light → dark → light 还原；侧栏/背景/强调色令牌（`#2c5f63` / `#8fc4be`，`rgb(251,251,252)` / `rgb(26,26,30)`） |
| 样式 | 浅/深首页及 19 路由：计算样式紫色渐变 0、样式表紫色 gradient 规则 0、accent 全部为松石青、`--purple` 为中性石墨 |
| 路由（readyMs / 正文长度 / 截图） | chat 4ms/185B/50.9KB；inbox 364ms/156/45.8KB；board 331ms/259/58.0KB；tasks 11ms/259/58.0KB；night 369ms/440/77.7KB；schedules 358ms/373/86.8KB；capabilities 400ms/669/101.1KB；agents 355ms/552/95.2KB；models 342ms/222/48.5KB；codegraph 355ms/1236/165.5KB；mcp 341ms/237/45.7KB；settings 330ms/4244/108.5KB；memory 362ms/423/73.8KB；usage 336ms/297/51.3KB；iteration 356ms/628/90.8KB；hooks 335ms/1290/101.7KB；reliability 335ms/147/39.4KB。全部 `ready=true`、`blank=false` |
| 错误清单 | 未捕获异常 0、console.error 0、浏览器日志 error 0、API 4xx 0、5xx 0、失败请求 0、外部主机 0；152 个请求中 63 个 API 响应均 2xx；主进程日志 2 行无可疑行 |
| 退出与清理 | Electron 退出码 0、`gracefulExit=true`、未强制结束、残留 Electron 进程 0、临时目录删除成功 |
| 耗时 | 含构建 + 启动 + 19 路由的完整运行 45.4s |

截图（CDP `Page.captureScreenshot`，来自真实 Electron 渲染进程，1364×841）：

- `docs/screenshots/electron-home-light.png`
- `docs/screenshots/electron-home-dark.png`
- `docs/screenshots/electron-capabilities.png`
- `docs/screenshots/electron-reliability.png`

基线与最终产物（`--skip-build` 快速全量）均全部通过；若其他改动重编后出现页面回归，以 `failures` 为准。

空数据目录下的可靠性页只有「还没有看板任务」空态，不显示需要选中任务才出现的 OTLP 工具条；OTLP 工具条的三态徽标、导出下载、推送 Collector、部分拒绝与失败提示由 `src/web/__tests__/otel.test.ts` 的离线用例，以及阶段七真实服务 + 本地 mock Collector + 真实浏览器的端到端验证覆盖。真实 Electron 窗口本轮只验证页面能正常渲染、路由与全局错误无误。

## 首启引导 → 新建对话流程验收（electron-onboarding-check）

`scripts/electron-onboarding-check.cjs` 用**全新临时数据目录**启动真实 Electron 窗口，经 CDP 完整走一遍首次安装用户最容易卡住的路径：引导第 1 步「开始设置」→ 第 2 步「暂不配置模型」→ 第 3 步选工作区 → 「开始使用 StarUp」→ 进入桌面、自动弹出「新会话」弹窗 → 等待工作区列表加载（此时不预选任何工作区、「创建对话」保持禁用）→ 脚本手动选择第一个工作区后「创建对话」变为可用 → 点击创建、弹窗关闭进入会话；过程中任一步出现「请选择一个工作区 / Agent」类误报即失败。Agent 只有一个启用项（总控助手）时弹窗用选中态卡片展示，不再渲染第二个下拉框；脚本同时接受「Agent 下拉有值」或「固定选中卡片」。
默认工作区设定已移除：新会话必须由用户显式指定工作区，弹窗不再自动预选（只有当对话页停留在某个会话时才预选该会话所属工作区）。

```powershell
node scripts/electron-onboarding-check.cjs --skip-build --screenshot-dir=.tmp/onboarding-shots
```

- 退出码：`0` 通过；`1` 失败；`2` 参数错误。stdout 只输出 JSON 报告（`modalStates` 记录弹窗每次状态变化、`failures`、`consoleErrors`、截图路径），日志写 stderr；`--skip-build` 复用现有构建。
- 与 `electron-smoke.cjs` 一样使用 `STARUP_DESKTOP_E2E=1` 与独立的 `STARUP_DESKTOP_USER_DATA` / `STARUP_DESKTOP_DATA_DIR`（临时目录，结束删除），不触碰真实用户数据。
- 2026-12-27 实测（历史记录，默认工作区机制已于 2027-01 移除）：`--skip-build` 约 9 秒通过 8 个步骤；弹窗首次可交互即已选中当时的默认工作区与「总控助手」，创建后无任何「未配置工作区 / Agent」提示，console error 0。修复前 `CreateSessionModal` 只在打开瞬间读取 props，数据未到达时把选择置空且不回填，点击创建即误报。

## 打包态冒烟（electron-smoke-packaged）

`scripts/electron-smoke-packaged.cjs` 验证**打包后的真实产物**：以 `app.isPackaged=true` 真实启动 electron-builder 产出的 `release/win-unpacked/StarUp.exe`（`app.getAppPath()` 指向 `resources/app.asar`），隔离 `userData` 与 `dataDir`，确认运行期 runtime 已从 asar 物化到 `<dataDir>/runtimes/versions/<version>/dist` 与 `manifest.json`、runtime 实例为 `active`、本地服务 `/api/health` 返回 200，并输出 JSON 报告。它不修改业务源码，也不接触真实用户数据。

### 为什么必须（2027-01 · v27.1.4 事故）

v27.1.4 打包态启动直接崩溃，而 `jest` 与开发态 `electron-smoke.cjs` 全绿：

- 开发态 `electron.exe .` 的 `app.isPackaged=false`，`app.getAppPath()` 指向仓库目录（真实文件系统），主进程复制 `dist/` 到数据目录一切正常；
- 打包态 `app.getAppPath()` 是 `resources\app.asar`，主进程 `fs.cpSync` 对 asar 内目录报 `ENOENT`（`existsSync` 却返回 true），启动崩溃；
- 开发态冒烟（`app.isPackaged=false`）不覆盖 asar 分支，CI 只跑 `jest` + 编译，发布只打包不启动，故障因此直达用户。

v27.1.5（`12f6898`）修法是检测到 asar 路径后逐项 `stat`/`readdir`/`copyFile` 物化 runtime 快照。凡触及 `app.getAppPath()`、`process.resourcesPath`、asar 或 Electron 打包态 `fs` 行为的改动，必须跑本脚本（或 `release.yml` 的打包态冒烟步骤），开发态 `electron-smoke.cjs` 不能代替。

### 运行

```powershell
# 默认：构建 → 暂存目录打包 → 启动 win-unpacked → 断言 → 清理
node scripts/electron-smoke-packaged.cjs

# 只验证已有产物（发布门禁的用法：跳过构建与打包）
node scripts/electron-smoke-packaged.cjs --app-dir=release/win-unpacked --report=release/packaged-smoke-report.json

# 负向自证：还原 v27.1.4 的 cpSync 行为，脚本必须失败
node scripts/electron-smoke-packaged.cjs --self-test
```

也可用 `npm run smoke:packaged`（等价于直接运行脚本）。

- 退出码：`0` 全部通过；`1` 存在断言失败（见报告 `failures`）；`2` 参数或环境错误。
- stdout 只输出 JSON 报告；日志（`[electron-smoke-packaged] ...`）写 stderr，不污染报告。
- 参数：`--app-dir=<win-unpacked 目录>` 跳过构建与打包直接验证已有产物；`--report=<file>` 写 JSON 报告；`--timeout=<ms>` 启动与健康就绪总超时；`--skip-build` 跳过构建复用现有 `dist/` 与 `web/dist/`；`--keep` 保留临时目录与进程现场便于排查；`--self-test` 负向自证；`--help`。

### 本机 node_modules 为 junction 时的打包方式

开发机与 worktree 的 `node_modules` 常是挂接（junction/symlink）到主仓目录的，electron-builder 直接从仓库打包可能跟随链接或受 Junction 影响。默认模式下脚本不直接对当前工作区打包，而是把打包所需源文件（`dist/`、`web/dist/`、`package.json`、`electron-builder.yml`、`build/` 等）复制到隔离的**暂存目录**（`.tmp` 下，无 junction），在暂存目录内先执行 `npm ci --omit=dev --ignore-scripts` 得到真实的生产 `node_modules`（junction 下 electron-builder 会收集不到传递依赖，打出的 app.asar 缺包），再执行 `electron-builder --win --dir -c.electronVersion=<electron 版本>`，最后从产出的 `win-unpacked` 启动验证；工作区的 `release/` 与 `node_modules` 链接本身不受影响。`--app-dir` 模式不做构建与打包，直接验证给定目录（CI 即用此模式验证 `release/win-unpacked`）。

### 断言内容与失败码

- 打包态身份：启动 `win-unpacked/StarUp.exe`（不带应用目录参数，非开发态 `electron.exe .`）且 `resources/app.asar` 存在；报告 `packaged` 记录 `appAsar`/`launchedExe`。
- 数据隔离：`os.tmpdir()` 下 `mkdtemp` 出临时 `userData` 与 `dataDir`，脚本启动前断言隔离 userData ≠ 真实 `%APPDATA%\StarUp`，不读仓库 `.starup`。
- Runtime 物化：`<dataDir>/runtimes/versions/<version>/dist`（含 `dist/web/server.js`、`dist/web/runtimeMain.js`）存在，且同目录 `manifest.json` 的 `version` 与 `createdAt` 有效（`bundle.ok`）。
- Runtime 实例：`<dataDir>/runtimes/instances/*.json` 中出现 `state=active`、心跳未过期（<15s）、pid 存活的实例（`runtime.activeInstance`）。
- 服务健康：带 `x-starup-desktop-token`（读临时 `<userData>/desktop.token`）请求 `<instance.url>/api/health`，要求 HTTP 200 且 `ok:true`（打包态 runtime 走桌面令牌鉴权，不带令牌会 401）。
- 主进程日志：`<userData>/logs/main.log` 出现「运行时启动失败」即判失败（`MAIN_LOG_START_FAILED`），并把该行记入 `mainLog.failureLine` 作为诊断证据。
- 退出与清理：脚本结束前 `taskkill /PID <pid> /T /F` 收掉主进程树与 runtime 实例，要求清理后无残留 pid（`CLEANUP_PROCESS_LEFT`），并删除临时目录（`--keep` 时保留）。

失败码（写入 `failures[].code`）：`PROCESS_EXITED_EARLY`、`BUNDLE_NOT_MATERIALIZED`、`RUNTIME_NOT_ACTIVE`、`RUNTIME_HEALTH_FAILED`、`MAIN_LOG_START_FAILED`、`SMOKE_TIMEOUT`、`CLEANUP_PROCESS_LEFT`、`SELF_TEST_NOT_DETECTED`、`ENVIRONMENT_ERROR`。任一项存在即 `ok:false`、退出码 1。

### 报告字段（JSON）

`ok`、`durationMs`、`startedAt`、`environment`（platform/node）、`version`、`appDir`、`staging`（`mode: 'staged' | 'app-dir'` 与 `stageDir`）、`isolation`（临时 userData/dataDir/realUserDataDir/tmpRoot）、`packaged`（`appAsar`、`appAsarExists`、`launchedExe`）、`bundle`（dist / manifest / runtimeMain / web dist 各校验字段）、`runtime`（instancesDir、instanceCount、activeInstance）、`health`（url/status/ok/tokenUsed）、`mainLog`（file/exists/runtimeStarted/failureLine）、`process`（pid/exitCode/signal/exitedBeforeReady/forcedKill）、`cleanup`（tmpRemoved/leftoverPids）、`failures[]`、`warnings[]`。

### 负向自证 `--self-test`

只有正向通过不足以证明脚本真的覆盖 asar 分支。`--self-test` 以 `STARUP_RUNTIME_FORCE_CP_SYNC=1` 启动同一份打包产物：`src/web/runtimeBundle.ts` 的 `isAsarArchivePath()` 在该诊断变量下恒返回 false，还原 v27.1.4 对 asar 路径直接 `fs.cpSync` 的行为（不改任何源码或 asar 内容，只加环境变量）。真实打包态下它复现 `ENOENT, dist not found in ...resources\app.asar`，脚本必须判失败（`ok:false`；实测失败码 `BUNDLE_NOT_MATERIALIZED` + `RUNTIME_NOT_ACTIVE` + `MAIN_LOG_START_FAILED`）。自证通过时输出 `{ selfTest:true, ok:true, brokenRunOk:false, brokenRunFailureCodes:[...], brokenRun:{...} }` 并以 0 退出；若还原旧行为后冒烟仍然通过，自证以 `SELF_TEST_NOT_DETECTED` 失败（退出码 1）。改动本脚本、主进器物化逻辑或升级 Electron/electron-builder 后跑一次 `--self-test`，确认门禁仍然有效。

### 发布门禁位置

`.github/workflows/release.yml` 的 `build` job 在 Windows 矩阵（`matrix.platform != 'mac'`）的「打包桌面端（Windows）」之后、「上传安装包」之前运行：

```yaml
- name: 打包态冒烟（Windows）
  if: matrix.platform != 'mac'
  run: node scripts/electron-smoke-packaged.cjs --app-dir=release/win-unpacked --report=release/packaged-smoke-report.json
```

- 冒烟失败会让 `build` job 失败，而 `publish` 依赖 `build`（`needs: [prepare, build]`），因此天然阻止发布。
- 报告 `release/packaged-smoke-report.json` 由 `actions/upload-artifact`（`if: always()`）上传；成功时作为构建证据随 Release 附件发布，失败时可在 Actions artifacts 取到现场 JSON。
- macOS 不接入：本次事故路径是 win-unpacked 的 asar + 主进程 `fs` 物化，macOS 无同路径问题，且 CI 运行器没有可用的签名 GUI 环境来启动打包应用。
- 本地复现同样用法：先 `npm run dist:win`（或让脚本默认打包），再 `node scripts/electron-smoke-packaged.cjs --app-dir=release/win-unpacked`。

## 已知限制

- **打包态门禁是独立脚本**：`electron-smoke.cjs`（开发态 `electron .`，`app.isPackaged=false`）与 `electron-onboarding-check.cjs` 不进 CI；发布前必须通过的打包态验证由 `release.yml` 的 `electron-smoke-packaged.cjs` 步骤承担（见上一节）。
- **不是浏览器自动化替代品**：仅验证真实窗口启动、渲染、路由、主题、样式与全局错误；不点按表单、不驱动聊天流式输出、不验证 MCP/模型真实调用（这些由 Jest 与各自页面测试覆盖）。
- **截图来源**：截图为 CDP 窗口内容截图（真实 Electron 渲染结果），不是桌面级截图。Windows 窗口的桌面级"可见"由脚本内 user32 探测（`IsWindowVisible`/`GetWindowRect`/前台窗口）证明；本次执行环境中 CUA `getApp` 需根会话批准（委派会话不可用），因此未附带 CUA 系统截图。可在根会话用 CUA 或在 `--hold` 期间人工看一眼桌面窗口复核。
- **`--hold` 只用于观察**：hold 时间不计入路由/构建耗时，报告会记录 `window.holdMs`。
- **仅 Windows 做窗口可见性探测**：macOS 跳过并记 warning（CDP 与页面断言仍执行）。
- **依赖内部 E2E 钩子**：使用 `desktop/main.ts` 中现有 `STARUP_DESKTOP_E2E` 等变量；若改动这些钩子名，需要同步脚本。固定 1380×880 窗口只在 E2E 模式生效，不影响正常用户窗口尺寸持久化。
- **首次启动快照的 URL**：CDP target 初始 URL 含 `desktop_token`（页面完成 302 前），报告仅保留脱敏值；真实令牌不写入报告。
- **网络空闲判断**：`settle()` 对 `/api/events` SSE 长连接与超过 8 秒的请求不做阻塞，但若某页面持续轮询短请求超过 3.5 秒会提前停止等待，然后以路由就绪断言为准。
- **开发态 `electron-smoke.cjs` 不写入 npm scripts / CI**：发布前可作为本地验收手动执行；发布门禁由打包态冒烟 `electron-smoke-packaged.cjs` 承担（`npm run smoke:packaged` 与 `release.yml` 步骤，见上节）。
