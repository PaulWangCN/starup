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
| `STARUP_UPDATE_DISABLE_AUTOCHECK=1`、`STARUP_UPDATE_AUTO_DOWNLOAD=0` | 冒烟期间不检查更新、不下载 |

脚本还会删除 `ELECTRON_RUN_AS_NODE`，避免继承到无关环境时把 Electron 当普通 Node 启动。**不读写** `%APPDATA%\StarUp` 或仓库内 `.starup`。测试结束删除整个临时目录（目录内所有内容均为本次运行产生的测试数据）。

## 自动化流程

1. **构建**（可跳过）：依次 `npm run build`、`npm run build:desktop`、`npm run web:build`，并校验 `dist/desktop/main.js`、`dist/web/server.js`、`web/dist/index.html` 存在且大小合理。
2. **准备隔离目录与端口**：创建临时 `userData` 与 `data`；用 `net.Server.listen(0)` 取随机空闲调试端口（不与固定 3200 冲突）。
3. **启动真实 Electron**：`spawn(electron.exe, ['.'])`，轮询 `http://127.0.0.1:<debugPort>/json/list` 等到本地页面 target；用 Node 24 内置 `WebSocket` 实现最小 CDP 客户端（无第三方依赖），启用 `Runtime`/`Log`/`Page`/`Network`（禁用缓存）并在 reload 前持续采集。
4. **首启引导**：全新数据目录会先出现桌面首次引导（`.onboarding`）。脚本通过 `POST /api/setup/complete` 完成引导（与「跳过」按钮同一 API），随后 `Page.reload` 进入正常 `app-shell`，并要求首次加载为 `对话 · StarUp`。同时校验一次性 `desktop_token` 已被 302 移除、最终地址栏是 `http://127.0.0.1:<port>/#/chat`；报告中的 URL 一律将 `desktop_token` 值替换为 `<redacted>`（不落盘明文）。
5. **首页与主题**：采样首屏（地址/标题/侧栏/强调色/背景/主区文案），截图浅色首页 → 点击 `.theme-toggle` 切深色（校验 `data-theme`、`localStorage['starup.theme']`、背景变化、按钮文案）→ 截图深色首页 → 再点一次切回浅色并校验还原。默认必须是 `light`。同时采样桌面标题条：Windows/Linux 必须渲染 40px 自绘标题条、`-webkit-app-region` 拖拽区、仅「文件」「帮助」两个菜单入口、侧栏旧品牌隐藏且主区从标题条下方开始；macOS 使用系统标题栏（不渲染自绘标题条）。
6. **紫色渐变与强调色扫描**：对每个页面同时扫描 (a) 所有可见元素的计算样式 `backgroundImage`，判断渐变中是否出现紫色区间（HSL：色相 235°–325°、饱和度 ≥ 0.30、亮度 0.12–0.90、alpha > 0.05）；(b) 页面可访问的样式表规则中 gradient 函数里的 `--purple` 引用或紫色字面量；(c) 实际 `--accent` 色值须为青/松石青（色相 150°–205°、饱和度 ≥ 0.15），`--purple` 令牌须为低饱和中性石墨而非紫色。浅色/深色首页与 16 条路由全部执行（Agent 管理页、Skills 页与夜航页等已移除页面不再巡检，ROUTES 为 16 条）。
7. **路由巡检**：经 `location.hash` 依次进入全部 16 个页面（直接触发懒加载与接口请求），等待 `document.title` 匹配、`.app-shell` 存在、无 `.page-loading`、`main.app-main` 有可见文本且页面根节点存在；静默网络后逐路由截图，其中 `capabilities` 保存为 `docs/screenshots/electron-capabilities.png`、`iteration` 保存为 `docs/screenshots/electron-self-iteration.png`、`reliability` 保存为 `docs/screenshots/electron-reliability.png`、`evals` 保存为 `docs/screenshots/electron-evals.png`（均为路由截图，首页另有浅/深两张），并采样计算样式与路由内的 console/网络异常。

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
   | iteration 自我迭代 | `#/iteration` | 自迭代 · StarUp（h1 自我迭代） | 是 |
   | hooks | `#/hooks` | Hooks · StarUp | 否（附加） |
   | reliability 可靠性 | `#/reliability` | 可靠性 · StarUp（h1 可靠性与 Trace） | 否（附加） |
   | evals 评测 | `#/evals` | 评测 · StarUp（h1 回归评测与升级门） | 是 |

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
- 首页与 16 条路由（含 `#/evals` 评测页、`#/tasks` 任务页与 `#/capabilities` 能力页）：标题、h1/正文可见文本（非空白、无加载占位）、根节点存在、浅/深色下背景无紫色渐变、强调色为松石青、单路由截图 > 12 KB 且为合法 PNG（宽高与视口一致）。
- 主题：默认 `light`；切换后 `data-theme=dark`、localStorage 持久化、`body` 背景由 `rgb(251,251,252)` 变 `rgb(26,26,30)`；切回浅色完全还原；深色强调色 `#8fc4be`。
- 全局：无未捕获 `Runtime.exceptionThrown`、无 `Runtime.consoleAPICalled(type=error)`、无 CSP 违规日志、无 `Network.loadingFailed`（本机）、无 `/api/*` 4xx/5xx、无外部主机请求、主进程日志无 crash 痕迹、Electron 优雅退出且无残留进程。

## 基线结果

> 以下两条基线均采集于 Agent 管理移除之前（当时含 Agent 管理页，共 19 条路由；表中已略去此后移除的旧页面条目）；当前脚本 `ROUTES` 为 16 条，不再巡检已删除的 Agent 管理页、Skills 页与夜航页等旧页面。

2026-12-28，「26.12.11 计划编排可视化 / 自动计费 / 审批理由 / 自迭代页滚动」改动工作区，StarUp `26.12.10`（待发布 `26.12.11`），Electron `43.10.1`（Chromium 150.0.7871.250），Node `v24.22.3`，Windows x64。本轮为含构建的完整运行（`npm run build` + `build:desktop` + `web:build` 后启动 Electron）。

| 项目 | 结果 |
| --- | --- |
| 首屏/启动 | 引导页首次出现；CDP 连接 1.39s；reload 194ms；app-shell 2.42s（从启动算） |
| 真实窗口（user32 探测） | 找到 Electron 主窗口 pid，可见 `isVisible=true`、未最小化、响应 `WM_NULL`、前台；1380×880 @ (270,80)，标题「对话 · StarUp」 |
| 主题 | 默认 light → dark → light 还原；侧栏/背景/强调色令牌（`#2c5f63` / `#8fc4be`，`rgb(251,251,252)` / `rgb(26,26,30)`） |
| 样式 | 浅/深首页及 19 路由：计算样式紫色渐变 0、样式表紫色 gradient 规则 0、accent 全部为松石青、`--purple` 为中性石墨 |
| 路由（readyMs / 截图） | chat 4ms/52.2KB；inbox 369ms/47.0KB；board 369ms/59.4KB；tasks 10ms/59.4KB；night 362ms/79.6KB；schedules 353ms/88.9KB；capabilities 404ms/103.6KB；agents 403ms/97.7KB；models 328ms/49.7KB；codegraph 333ms/169.5KB；mcp 333ms/46.9KB；settings 323ms/111.2KB；memory 322ms/75.7KB；usage 339ms/56.8KB；iteration 340ms/94.6KB；hooks 335ms/104.2KB；reliability 334ms/40.5KB；evals 325ms/108.9KB。全部 `ready=true`、`blank=false`（iteration 页切到三个 tab 后截图为 `electron-self-iteration.png`） |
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
| 路由（readyMs / 正文长度 / 截图） | chat 4ms/185B/50.9KB；inbox 364ms/156/45.8KB；board 331ms/259/58.0KB；tasks 11ms/259/58.0KB；night 369ms/440/77.7KB；schedules 358ms/373/86.8KB；capabilities 400ms/669/101.1KB；agents 355ms/552/95.2KB；models 342ms/222/48.5KB；codegraph 355ms/1236/165.5KB；mcp 341ms/237/45.7KB；settings 330ms/4244/108.5KB；memory 362ms/423/73.8KB；usage 336ms/297/51.3KB；iteration 356ms/628/90.8KB；hooks 335ms/1290/101.7KB；reliability 335ms/147/39.4KB；evals 343ms/914/106.3KB。全部 `ready=true`、`blank=false` |
| 错误清单 | 未捕获异常 0、console.error 0、浏览器日志 error 0、API 4xx 0、5xx 0、失败请求 0、外部主机 0；152 个请求中 63 个 API 响应均 2xx；主进程日志 2 行无可疑行 |
| 退出与清理 | Electron 退出码 0、`gracefulExit=true`、未强制结束、残留 Electron 进程 0、临时目录删除成功 |
| 耗时 | 含构建 + 启动 + 19 路由的完整运行 45.4s |

截图（CDP `Page.captureScreenshot`，来自真实 Electron 渲染进程，1364×841）：

- `docs/screenshots/electron-home-light.png`
- `docs/screenshots/electron-home-dark.png`
- `docs/screenshots/electron-capabilities.png`
- `docs/screenshots/electron-self-iteration.png`
- `docs/screenshots/electron-reliability.png`
- `docs/screenshots/electron-evals.png`

基线与最终产物（`--skip-build` 快速全量）均全部通过；若其他改动重编后出现页面回归，以 `failures` 为准。

空数据目录下的可靠性页只有「还没有看板任务」空态，不显示需要选中任务才出现的 OTLP 工具条；OTLP 工具条的三态徽标、导出下载、推送 Collector、部分拒绝与失败提示由 `src/web/__tests__/otel.test.ts` 的离线用例，以及阶段七真实服务 + 本地 mock Collector + 真实浏览器的端到端验证覆盖。评测页本轮已验证渲染出真实的新面板——回归告警安静态、定时回归空态与 KPI；告警确认、自动恢复、Cron 计划新建/编辑/删除与回归注入由阶段八真实服务 + 真实 Chrome 的端到端验证覆盖（`src/web/__tests__/eval-watch.test.ts` 另以 33 项离线用例覆盖调度、告警、错误与恢复边界）。真实 Electron 窗口本轮只验证页面能正常渲染、路由与全局错误无误。

## 首启引导 → 新建对话流程验收（electron-onboarding-check）

`scripts/electron-onboarding-check.cjs` 用**全新临时数据目录**启动真实 Electron 窗口，经 CDP 完整走一遍首次安装用户最容易卡住的路径：引导第 1 步「开始设置」→ 第 2 步「暂不配置模型」→ 第 3 步选工作区 → 「开始使用 StarUp」→ 进入桌面、自动弹出「新建对话」→ 等待数据到达后「创建对话」可用且默认选中工作区 / Agent → 点击创建、弹窗关闭进入会话；过程中任一步出现「请选择一个工作区 / Agent」类误报即失败。Agent 只有一个启用项（总控助手）时弹窗用选中态卡片展示，不再渲染第二个下拉框；脚本同时接受「Agent 下拉有值」或「固定选中卡片」，并会等待默认工作区与 Agent 就绪。

```powershell
node scripts/electron-onboarding-check.cjs --skip-build --screenshot-dir=.tmp/onboarding-shots
```

- 退出码：`0` 通过；`1` 失败；`2` 参数错误。stdout 只输出 JSON 报告（`modalStates` 记录弹窗每次状态变化、`failures`、`consoleErrors`、截图路径），日志写 stderr；`--skip-build` 复用现有构建。
- 与 `electron-smoke.cjs` 一样使用 `STARUP_DESKTOP_E2E=1` 与独立的 `STARUP_DESKTOP_USER_DATA` / `STARUP_DESKTOP_DATA_DIR`（临时目录，结束删除），不触碰真实用户数据。
- 2026-12-27 实测：`--skip-build` 约 9 秒通过 8 个步骤；弹窗首次可交互即已选中「默认工作区（当前默认）— D:\starup-workspace」与「总控助手」，创建后无任何「未配置工作区 / Agent」提示，console error 0。修复前 `CreateSessionModal` 只在打开瞬间读取 props，数据未到达时把选择置空且不回填，点击创建即误报。

## 已知限制

- **不是浏览器自动化替代品**：仅验证真实窗口启动、渲染、路由、主题、样式与全局错误；不点按表单、不驱动聊天流式输出、不验证 MCP/模型真实调用（这些由 Jest 与各自页面测试覆盖）。
- **截图来源**：截图为 CDP 窗口内容截图（真实 Electron 渲染结果），不是桌面级截图。Windows 窗口的桌面级"可见"由脚本内 user32 探测（`IsWindowVisible`/`GetWindowRect`/前台窗口）证明；本次执行环境中 CUA `getApp` 需根会话批准（委派会话不可用），因此未附带 CUA 系统截图。可在根会话用 CUA 或在 `--hold` 期间人工看一眼桌面窗口复核。
- **`--hold` 只用于观察**：hold 时间不计入路由/构建耗时，报告会记录 `window.holdMs`。
- **仅 Windows 做窗口可见性探测**：macOS 跳过并记 warning（CDP 与页面断言仍执行）。
- **依赖内部 E2E 钩子**：使用 `desktop/main.ts` 中现有 `STARUP_DESKTOP_E2E` 等变量；若改动这些钩子名，需要同步脚本。固定 1380×880 窗口只在 E2E 模式生效，不影响正常用户窗口尺寸持久化。
- **首次启动快照的 URL**：CDP target 初始 URL 含 `desktop_token`（页面完成 302 前），报告仅保留脱敏值；真实令牌不写入报告。
- **网络空闲判断**：`settle()` 对 `/api/events` SSE 长连接与超过 8 秒的请求不做阻塞，但若某页面持续轮询短请求超过 3.5 秒会提前停止等待，然后以路由就绪断言为准。
- **不写入 npm scripts / CI**：按本次任务范围仅新增脚本、文档与截图；发布前可作为本地/发布门手动执行。
