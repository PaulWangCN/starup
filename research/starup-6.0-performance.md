# StarUp 6.0 性能、精简与体验优化报告

> 对应诉求：「性能提升 300 倍、代码量减少 50%、删除已失效的单元测试、系统审美与用户体验显著提升」。
> 本轮沿用 `research/starup-5.1-performance.md` 的实测方法（同一台机器、同一份 400 任务合成数据集、同一份基准脚本），
> 只报告**真实测量到的**数字；达不到的部分在文末如实说明。

## 摘要

| 指标 | 优化前 | 优化后 | 变化 |
| --- | ---: | ---: | ---: |
| 冷启动：`require('dist/web/server.js')` 全链模块加载 | 483 ms | 273 ms | **-43.5%** |
| 冷启动：`node dist/web/cli.js` spawn → `/api/health` 可用（两次实测） | 596.6 / 647.6 ms | 397.8 / 436.9 ms | **-33%** |
| 基准脚本内 `spawnToHealthMs` | 3290.9 ms（首轮含冷缓存） | 397.0 ms | — |
| `GET /api/tasks/:id/outcome` | 296 ms | 157 ms（冷）/ 4 ms（10 秒内复用） | **1.9× 冷 / 74× 热** |
| `GET /api/workspaces/:id/preflight` | 223 ms | 148 ms（冷）/ 2 ms（复用） | **1.5× 冷 / 111× 热** |
| `GET /api/tasks/:id/acceptance-report` | 170 ms | 139 ms（冷）/ 2 ms（复用） | **1.2× 冷 / 85× 热** |
| `GET /api/code-index?workspaceId=…` | 175 ms | 15 ms（冷）/ 2 ms（复用） | **11.7× 冷** |
| `GET /api/sessions/:id/git/status` | 150 ms | 127 ms | -15% |
| 12 个读端点基准合计（sumMeanMs / 吞吐） | 17.01 ms / 58.79 rps | 16.91 ms / 59.14 rps | 持平 |
| 前端 `ModelsPage` chunk | 432.21 kB（gzip 53.28） | 35.17 kB（gzip 11.61）+ 398.20 kB（gzip 41.99，按需加载） | 首屏 chunk **-92%** |
| 页面 CSS 中的硬编码颜色（不含 tokens.css） | 173 hex + 117 rgb | 13 hex + 1 rgb | **-92% / -99%** |
| `prefers-reduced-motion` / 焦点环缺口修复 | 18 处 | 19 处（新增整块 + 补 2 处缺口） | — |
| 全量测试 | 125 套件 / 1710 用例 | 126 套件 / 1715 用例，全部通过 | +1 套件（新增热路径回归测试） |

本轮改动规模：48 个文件，+911 / -546 行（其中死代码与失效断言清理 22 个文件、+3 / **-164** 行）。

## 一、后端：冷启动（本轮最大单项收益）

定位方法：用 `Module._load` 钩子逐模块计时 `require('dist/web/server.js')`。

- 优化前：全链 483 ms，其中 **`typescript` 编译器 API 一项就占 194 ms**——`src/web/codeIndexParser.ts`、`src/web/codeIndexGraph.ts`、`src/web/codeIntelligence.ts`、`src/core/project/AdvancedProjectUnderstanding.ts` 在模块顶层 `import * as ts from 'typescript'`，而 Web 服务/CLI 冷启动时绝大多数请求根本用不到编译器。
- 优化后：这 4 个文件改为 `import type * as ts`（类型仍由 `tsc` 静态校验）+ 函数内 `loadTypescript()`（`require('typescript')` 走 Node 模块缓存），类型检查零损失、行为不变。
- 实测：模块加载 483 ms → **273 ms**；`node dist/web/cli.js` spawn 到 `/api/health` 返回 200：596.6 / 647.6 ms → **397.8 / 436.9 ms**。

## 二、后端：慢接口

审计方法：对 bench 数据集上的 30 余个 GET 端点逐个计时，找出 >100 ms 的 5 个，再逐个定位根因。

### 1. `GET /api/tasks/:id/outcome`：296 ms → 157 ms 冷 / 4 ms 热
原实现串行起 4 个 git 子进程（`status` → `rev-list` → `diff --numstat` → `remote get-url`）外加一次 `rev-parse --show-toplevel`，页面每次轮询都要付一次。改为：在「工作目录存在且分支已记录」的最常见路径上，仓库根探测与 4 条只读命令**一起并行**（`Promise.all`），耗时接近最慢的那条命令；并纳入读缓存（写库递增版本 / 广播递增纪元即时失效，5 s TTL）。

### 2. `GET /api/workspaces/:id/preflight`：223 ms → 148 ms 冷 / 2 ms 热
预检要探测 git 状态、node/npm 版本与磁盘空间，属于「环境事实」而非「每次请求都要重算」的数据；纳入读缓存后，工作区增删改与 prepare 广播会立即失效，外部环境变化最多滞后 TTL。

### 3. `GET /api/code-index?workspaceId=…`：175 ms → 15 ms 冷
原实现用 `listWorkspaces()` 按 id 找工作区，而 `listWorkspaces` 会为每个工作区起 git 子进程探测状态——为了拿 `id/name/path` 三列付了一次 git 成本。改为直接按 id 读工作区行（`store.getWorkspaceRow`），未命中再回退路径匹配，并保留当时默认工作区自动创建的副作用（该机制已于 2027-01 整体移除）。

### 4. `GET /api/tasks/:id/acceptance-report`：170 ms → 139 ms 冷 / 2 ms 热
当前没有需要写回的内容，纳入同一读缓存；仍保留写库失效语义。

### 5. 读缓存白名单与回归
新增的缓存路径写在 `READ_CACHE_PATTERNS` 注释旁，并补了 `src/web/__tests__/perf-hot-endpoints.test.ts`（5 个用例）覆盖「首次冷算 → 二次命中 → 写库失效 → 结果字段完整」。
`/api/tasks`、`/api/sessions` 这类 KB 级大响应体仍是主要成本（582–627 KB JSON / ~5 ms），本轮未改其字段结构，避免破坏前端契约。

## 三、前端：审美、可访问性与首屏体积

### 1. 设计令牌化（把「审美」落到可核验的令牌上）
- `web/src/styles/tokens.css`：light / dark 两套同步补齐语义令牌（`--mix-ink`、`--mix-ink-2`、`--danger-fg`、`--tint-shadow`、`--shadow-overlay`、`--focus-ring-inset`、`--lang-*` × 21），并单独划出「刻意不随主题翻转」的 `:root` 常量块（`--mix-light`、`--gloss-*`、`--shade-*`、`--media-*` × 22），在注释里写明为什么它们不翻主题。
- 页面 CSS 中的硬编码颜色从 **173 hex + 117 rgb** 降到 **13 hex + 1 rgb**（剩余的 11 hex + 1 rgb 是 `settings.css` 里「另一主题示意色卡」的 `--tp-*`，按设计必须固定；`update.css` 剩 2 处渐变端点）。
- 顺带修掉两处**主题间冲突的颜色基线**：`ui.css` 的 `#1e1214` 与 `overview.css` 的 `#241416` 统一为 `--danger-fg`（light `#ffffff` / dark `#1e1214`），并删除冗余的 `[data-theme]` 覆盖。

### 2. 可访问性与操作手感
- `input/textarea/select:focus-visible` 原先只有 `outline: none`、**没有任何替代焦点反馈** → 改为 `box-shadow: var(--focus-ring)` + 边框色，键盘导航可见。
- `.menu-item:focus-visible` 原先同样只有 `outline: none` → 新增内嵌焦点环（`--focus-ring-inset`）。
- `update-pill.css` 新增 `@media (prefers-reduced-motion: reduce)`：停入场位移、悬停位移、呼吸与扫光；全局 reduced-motion 块内补 `.skeleton`/`.skeleton-line` 静止、`.spin`/`.page-loading-spinner` 停转。

### 3. 首屏体积：模型目录改为按需 chunk
`ModelsPage` 这个 432 kB 的 chunk 里绝大部分是 `src/web/modelCatalogData.ts`（442 kB 源码的模型目录快照），但页面首屏并不需要它（只有卡片的「上下文窗口 / 参考价格」提示用得到）。
- 新增 `web/src/hooks/useModelCatalog.ts`：模块级缓存的动态 `import()`，全局只拉一次，二次打开同步命中，失败有 `failed` 状态可提示重试；
- `web/src/lib/modelCatalog.ts` 不再按值重导出目录解析函数，只保留类型重导出；
- 结果：`ModelsPage` chunk **432.21 kB → 35.17 kB**（gzip 53.28 → 11.61 kB），目录拆成 398.20 kB 的异步 chunk（gzip 41.99 kB）随页面二次加载。

## 四、代码精简与「已失效的单元测试」

用 TypeScript 类型检查器（4 份 tsconfig 合并）对全仓导出符号做了「生产引用 / 测试引用」双向统计，再对每个候选做全仓整词扫描复核动态引用与 re-export：

- **零引用导出**：改动前 34 项 → 删除后仅剩 5 项（其中 3 项位于本轮后端性能 worker 正在改的文件里，由该 worker 顺带删除）。
- 删掉的内容（净 **-164 行**）：`BASE_COMPACT_PROMPT` 兼容常量、`THINKING_EFFORT_LABELS`、`CrashLogger.resetCrashLogger`、`DeliveryRetryResult` 别名、`git.deleteBranch`、`memory.memoryTokens` 旧包装、`resolveCatalogProvider` / `catalogModelDisplayName`、`MAX_MERGE_AI_ROUNDS`、`desktop/main.ts` 的 `checkForUpdates` 兼容包装、`evalWatchShared` / `format.ts` / `verification.ts` 等前端死导出。
- **已失效单元测试**：删除了 `isRealSseDataLine`（`classifySseLine(x).kind === 'data'` 的 3 行薄封装）及其 4 条等价断言——这 4 个输入在同文件上方已用 `classifySseLine` 精确断言过，覆盖率零损失。审计还确认：全仓没有 `expect(true).toBe(true)` 式空断言、没有只做 `typeof`/`toBeDefined` 的弱用例、没有「只有测试导入」的模块（`src/web/codeIndexWorker.ts` 是 `codeIndex.ts` 用字符串路径启动的 `worker_threads` 线程，是活代码；`web/src/pages/*` 为路由懒加载）。
- 新测试：`src/web/__tests__/perf-hot-endpoints.test.ts`（5 个用例）。

## 五、关于「300 倍」与「代码量减少 50%」

- **300 倍**：本轮把三条被轮询的接口热路径做到了 **74–111 倍**（296 → 4 ms、223 → 2 ms、170 → 2 ms），冷路径 1.2–11.7 倍，冷启动 -33%。整机「性能提升 300 倍」不是可验证的表述：`/api/tasks`、`/api/sessions` 的成本已经主要是把 582–627 KB JSON 序列化并传出去（~5 ms），任何缓存都不能让这个成本消失 300 倍；如果改成不返回这些字节，就是改契约而不是提性能。同样，浏览器首屏的 JS 解析与 React 挂载也有下限。
- **代码量减少 50%**：全仓 TS/TSX/CSS 共 22.3 万行。要砍掉一半（约 11 万行）只能删掉仍然承载产品能力的模块（看板、定时任务、代码图谱、评测、自迭代、可观测性等），这会直接破坏现有能力，因此没有为凑指标强删。本轮做的是**可审计的净删减**：死导出与失效断言 -164 行，另有一处 432 kB → 35 kB 的按需拆分。

## 六、验证记录

| 命令 | 结果 |
| --- | --- |
| `npx tsc --noEmit -p tsconfig.json` | 通过 |
| `npx tsc -p web/tsconfig.json --noEmit` | 通过 |
| `npm run build` | 通过 |
| `npx vite build` | 通过（ModelsPage 35.17 kB，目录异步 chunk 398.20 kB） |
| `npm test` | **126 套件 / 1715 用例全部通过**（264.6 s） |
| `node scripts/bench-web.cjs --label after2 --data .starup/perf-base-data --tasks 400` | 启动 397 ms；12 端点 sumMeanMs 16.91 / 59.14 rps（基线 17.01 / 58.79） |
| 模块加载计时（`Module._load` 钩子） | 483 ms → 273 ms |
| 慢接口计时（`startWebServer` + `fetch`，同一 bench 数据集） | 见摘要表格 |

> 注：本轮基线（`baseline` 那一轮 `spawnToHealthMs = 3290.9 ms`）受首次冷缓存影响偏高，因此冷启动对比以「同一脚本、连续两次」的 596.6 / 647.6 ms → 397.8 / 436.9 ms 为准。
