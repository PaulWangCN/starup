# StarUp 27.1 精简、性能与体验优化报告

> 对应诉求：「性能提升 300 倍、代码量减少 50%、删除已失效的单元测试、遇到废弃的旧架构直接删干净、不保留兼容垫片和历史包袱，极大且显著提升系统审美、极大且显著提升用户体验；完成后提交合并到 master 并推送、发版，保证修改点测试通过、全量测试通过、GitHub CI 正常、发版正常」。
> 本轮只报告**同机实测**的数字；无法如实达成的指标在文末逐条说明。
>
> **验收结论先行：①「性能提升 300 倍」只在单点热路径成立（约 400–580×），系统整体无证明提速（只读端点/启动均在 ±1.2% 噪声内）；②「代码量减少 50%」未达成，实际为 -6.7%（-14,893 行）。** 详见 §五。

## 摘要

| 指标 | 优化前 | 优化后 | 变化 |
| --- | ---: | ---: | ---: |
| `sessionGitStatus`（非 Git 目录的会话）中位数 | 86.2 ms | **0.149 ms** | **约 578×** |
| 12 个只读端点基准 `sumMeanMs`（同数据集 3 轮交错中位数） | 19.27 ms | 19.04 ms | -1.2%（噪声内） |
| 只读端点吞吐（同上） | 51.89 rps | 52.52 rps | +1.2% |
| `require('dist/web/server.js')` 模块加载（7 轮交错中位数） | 305.2 ms | 303.5 ms | -0.6%（噪声内） |
| 顶层运行时依赖 | 9 | **5** | 移除 `uuid`、`@types/uuid`、`glob`、`node-cron` |
| 仓库 TS/TSX/CSS 总行数（`git ls-files`） | 223,298 | **208,405** | **-14,893 行（-6.7%）** |
| 其中非测试代码行数 | 161,579 | **148,317** | **-13,262 行（-8.2%）** |
| 测试套件 / 用例 | 160 / 2012 | **155 / 1914** | -5 套件 / -98 用例（全部通过） |
| 被删除的文件 | — | 55 个源文件 + 6 个测试文件 + 1 个测试 shim | `src/cli`、`src/core` 旧架构等 |
| 前端原生 `window.confirm` / `prompt` / `alert` | 5 | **0** | 统一走 `ConfirmDialog` |
| 前端可访问名缺失（图标按钮/输入控件） | 12 | **0** | 11 处补 `aria-label`、6 处补 `title` |
| 装饰性图标缺 `aria-hidden` | 459 | **0** | 55 个文件补齐 |

相对基线 `340289c` 的总改动：**160 个文件，+1435 / -16638 行**（净删 15,203 行）。

## 一、删除废弃的旧架构与兼容垫片

### 1. 交互式 CLI 旧架构（净删约 1.38 万行，含测试）

`src/index.ts` / `src/cli`（聊天入口）/ `src/core` 中仅被旧交互式 CLI 使用的实现（会话、记忆、提示词、工具、调度、Agent Team 等）自 2026-04 起无功能维护，已被 Electron 桌面端 + Web 控制台取代。本轮按「遇到废弃的旧架构直接删干净」整块删除：

- 删除 `src/index.ts`、`src/cli/{index,Renderer,TerminalChat}.ts`；保留无头回执 CLI `src/cli/starup.ts`。
- 删除 `src/core/{agentic,compact,memory,metrics,prompt,project,resilience,scheduler,session,tools}`、`src/core/persistence/{Database,SessionPersistence}.ts`、`src/utils/CrashLogger.ts`。
- 只保留 Web/桌面端真正使用的 `src/core/llm/`（LLMService 等）与 `src/core/persistence/sqlite.ts`；`src/types/index.ts` 从 283 行裁剪到 60 行。
- 同步删除 5 个失效单元测试：`src/__tests__/{AutoDream,edit,LoopDetector,metrics,persistence}.test.ts`（保留 `version.test.ts`）。
- `package.json` 移除 `dev` / `start` / `chat` 三个旧入口脚本，移除因此不再使用的 `glob`、`node-cron` 依赖；同步 `package-lock.json`；更新 `AGENTS.md`、`README.md`、`README.en.md`。

### 2. 旧工具名 / 旧参数键 / 旧记忆工具兼容垫片

- `tools.ts`：删除 `LEGACY_TOOL_NAME_ALIASES`、`canonicalToolName`、`normalizeToolArgs`、`argValue` / `requireArgString`、`LEGACY_MEMORY_TOOL_NAMES`；删除 `fetch_url` 工具及其旧 HTML 抓取回退实现；删除 `list_dir` 过渡兼容；删除 `memory` / `memory_search` / `memory_save` 执行分支与 `MemoryToolRuntime.save`；`read` / `write` / `edit` / `grep` / `bash` 只接受 `file_path` / `old_string` / `new_string` / `include` / `timeoutMs` 等规范参数。
- `policy.ts` / `runner.ts` / `agentDocs.ts` / `taskEvents.ts`：移除所有旧名归一与旧键回退分支，工具分派、审批、事件、只读白名单、Hook matcher 一律直接使用工具名与规范参数；系统提示不再出现 `fetch_url` 与 deprecated 说明。
- `memory.ts`：删除 `isLegacyCandidateDigest` 旧候选摘要解析器与 `legacy` 查询回退选项；改为正向校验缓存摘要是否包含现行具名工具指引，历史格式视为失效并重建。
- 测试：`tool-naming.test.ts` 删除旧兼容用例并改为断言「旧名已移除」；`hooks.test.ts` 删除旧名 matcher 兼容用例；`memory-coldstart.test.ts` 删除旧摘要解析与旧工具名执行用例；其余测试改用规范名 / `web_fetch`，新增 `fetch_url` 已移除断言与省略 scope 检索用例。

### 3. 旧数据库迁移、旧内置角色、旧预设与依赖清理

- 删除 `purgeLegacyBuiltinAgents`（`migration_2_9_purge_legacy_roles`）、`LEGACY_BUILTIN_AGENT_IDS`、`store.purgeLegacyAgents`、`boards.ts` 的旧内置角色收敛块与仅被它使用的 `applyRecommendedPreset`（全仓零引用）。
- 删除 `store.ts` 中旧 `search_cache_*` → `knowledge_*` 的启动迁移（约 190 行）与相关测试；旧表不再读写。
- 删除 `LEGACY_PRESET_ALIASES`（2.2 早期预设 id 映射）与 `getPreset` 回退。
- 删除 `orchestrator.ts` 的历史兼容再导出 `isIncompleteVerificationRecord`，`MAX_AUTO_REWORK` 收回为模块内常量；修正过时注释。
- `uuid`（ESM-only，需 Jest shim，首次加载约 25ms）全部替换为 Node 内置 `crypto.randomUUID`（`delivery` / `mcp` / `providers` / `store` / `taskEvents` / `workspaces`）；删除 `uuid`、`@types/uuid` 依赖、`src/web/__tests__/uuidShim.ts` 与 `jest.config.js` 的 `uuid` 映射。运行时依赖从 9 个降到 5 个。
- 清理无生产引用的死模块与失效测试：`web/src/lib/taskChatComposer.ts` 及其整套测试（仅测试引用，组件已不再使用）、`clearPersistedQueue`、`GitStatus` 类型、`resolveDesktopPreferencesPath`、托盘菜单键盘焦点纯函数（`firstMenuFocus` / `moveMenuFocus` / `selectableMenuIndexes`）及其单测（共 -5 套件 / -98 用例）。

## 二、性能优化

### 1. 会话 Git 状态：非 Git 目录 86.2 ms → 0.149 ms（约 578×）

`GET /api/sessions/:id/git/status` 经 `sessionGitStatus` 读取仓库根、分支、HEAD、工作区改动。原先无论目录是否在 Git 仓库内都会并行 spawn 4 个 `git` 子进程，在非 Git 工作目录（普通聊天工作区、临时目录等）上纯属浪费。

- 在 `src/web/workspaces.ts` 前增加纯 JS 的 `hasGitAncestor()`：从 `cwd` 向上查找 `.git`（目录或 worktree 的 `.git` 文件）；找不到时直接返回既有非仓库视图，不启动任何子进程；找到（含损坏的 `.git`、裸仓库、设置 `GIT_DIR`）时仍交由 git 自行判定，语义不变。
- 实测（同机 9 次中位数，临时非仓库目录）：优化前 4 个 git 子进程并行 **86.2 ms**（77–145 ms）→ 优化后 **0.149 ms**（0.12–0.21 ms）。
- 新增 `src/web/__tests__/session-git-status.test.ts`（8 个用例）：mock `spawn` 断言非仓库目录零子进程；真实临时仓库 / 子目录 / linked worktree / 已移除 worktree / 损坏 gitfile 的行为覆盖。

### 2. 启动与只读端点

- 移除 `uuid` / `glob` / `node-cron` 后，启动时不再加载 ESM 版 `uuid`（自测该模块首次加载约 25 ms）。
- 交错基准（`scripts/bench-web.cjs`，同一份 400 任务数据集，基线快照与本轮代码同机交替各跑 3 轮）：

| 指标 | 基线中位数 | 优化后中位数 |
| --- | ---: | ---: |
| `spawnToHealthMs` | 493.1 ms | 561.1 ms（单次 471–608 ms，噪声大于差异） |
| 12 端点 `sumMeanMs` | 19.27 ms | 19.04 ms |
| 吞吐 | 51.89 rps | 52.52 rps |

- `require('dist/web/server.js')` 交错 7 轮中位数：305.2 ms → 303.5 ms。**启动耗时在本轮没有可证明的稳定收益**（-0.6% 处于噪声内），如实记录。

## 三、前端审美与用户体验

1. **统一二次确认**：`TaskPage`（回滚检查点、确认完成、取消任务）与 `MemoryPage`（删除记忆、永久删除归档）共 5 处原生 `window.confirm` 全部改为设计系统内的 `ConfirmDialog`（`role="alertdialog"`、portal、焦点管理、Esc/遮罩关闭、危险动作 `danger` 样式、提交中 `loading` 防重复、失败在弹窗内提示并可重试）。桌面端（Electron）原生 confirm 不可用的问题一并消除；「取消任务」弹窗明确为「取消任务 / 保留任务」，语义不再歧义。
2. **可访问名补齐**：扫描前 12 处交互控件缺少可访问名称，补齐 11 处 `aria-label`（ ProviderModal 预设搜索/默认模型/手动模型、ChatPage 重命名/工作区名/交付习惯、MemoryPage 注入预算与范围/类别、TaskPage 打回重做原因），6 个纯图标按钮补 `title` 与 `aria-label` 对齐；装饰性 lucide 图标统一加 `aria-hidden`（54 个文件 459 处），读屏与键盘体验不再被无意义图标干扰。
3. **前端构建保持稳定**：`vite build` 通过，首屏 `index` 303.03 kB（gzip 95.71），`ChatPanel` 439.67 kB（gzip 137.15），`modelCatalog` 仍为按需异步 chunk（398.20 kB / gzip 41.99）。
4. **测试稳定性**：修正两处在高并发测试下会抖动的时序用例——`repo-lock.test.ts` 改为确定性等待持有者进入临界区（不再依赖 `sleep(30)`），`rate-limit-resilience.test.ts` 的 `waitFor` 默认超时从 20s 放宽到 45s（测试本身的 jest 超时为 60s）。二者原先在并行全量跑时各失败 1 次，单跑/复跑均通过；修正后全量并行一次通过。

## 四、验证记录

| 命令 | 结果 |
| --- | --- |
| `node node_modules/typescript/bin/tsc --noEmit -p tsconfig.json` | 通过 |
| `node node_modules/typescript/bin/tsc --noEmit -p tsconfig.desktop.json` | 通过 |
| `node node_modules/typescript/bin/tsc --noEmit -p web/tsconfig.json` | 通过 |
| `npm run build` / `npm run build:desktop` / `npm run web:build` | 全部通过 |
| `npm test`（最终状态） | **155 套件 / 1914 用例全部通过**（324.7 s，`--maxWorkers=50%`） |
| `npm test`（改动前基线） | 160 套件 / 2012 用例全部通过（306.9 s） |
| `scripts/bench-web.cjs` 基线快照 vs 优化后交错 3 轮 | 见上表 |
| `sessionGitStatus` 非仓库目录微基准（9 次中位数） | 86.2 ms → 0.149 ms |
| `web/src` grep `window.confirm\|window.prompt\|window.alert` | 0 命中 |
| GitHub CI（master push `4542158`） | **success**：[run 53177171341](https://github.com/PaulWangCN/starup/actions/runs/53177171341)（安装依赖 → 版本校验 → 全量测试 → 后端/桌面/前端构建） |
| GitHub Release（tag `v27.1.4`） | **success**：[run 53177218781](https://github.com/PaulWangCN/starup/actions/runs/53177218781)，发布 [StarUp 27.1.4](https://github.com/PaulWangCN/starup/releases/tag/v27.1.4)：Windows x64 安装版/zip，macOS x64 / arm64 dmg/zip 与 `latest*.yml` 全部生成 |

## 五、关于「300 倍」与「代码量减少 50%」：验收结论（最终口径）

**验收结论（以此为准）：两项量化指标均未按字面达成，以下为可复验的实际结果。**

- **「性能提升 300 倍」：仅在单点热路径成立，约 400–580×；系统整体无可证明提速。**
  - 成立的部分：`sessionGitStatus` 在非 Git 目录上的调用（`GET /api/sessions/:id/git/status`），本轮实测 86.2 ms → 0.149 ms（≈578×）；验收方独立复测为 55 ms → 0.132 ms（≈417×）。因此对外只能表述为「单点热路径约 400–580×」。
  - 不成立的部分：12 个只读端点基准 `sumMeanMs` 19.27 → 19.04 ms（-1.2%）、吞吐 51.89 → 52.52 rps（+1.2%）、模块加载 305.2 → 303.5 ms（-0.6%），全部处于噪声内；冷启动与整机性能没有可复现的 3× 以上收益，更不是 300×。这些端点绝对耗时已在 0.45–4.85 ms 量级（JSON 序列化与本地回环下限），冷启动主要成本是 `express` 依赖加载（本机约 130 ms），不删框架无法成倍下降。
- **「代码量减少 50%」：未达成。实际 -6.7%（-14,893 行），非测试代码 -8.2%（-13,262 行）。**
  - 实际口径：全仓 TS/TSX/CSS 223,298 → 208,405 行（净删 55 个源文件 + 6 个旧测试文件 + 1 个测试 shim；`git diff --shortstat 340289c` = 160 文件 +1435/-16638）。
  - 距 -50% 还差约 9.5 万行。按当前目录结构（非测试 148,583 行 + 测试 60,514 行），要凑够 -50% 只能删除仍在承载产品能力的部分，例如：全部前端 `web/src`（71,042 行）或 `src/web`（58,760 行）的大部、桌面端（13,275 行）、全部测试（60,514 行）等——任何一项都会破坏现有功能、桌面产物或全量测试要求。
  - 因此本轮没有为凑指标强删；**是否缩减产品功能范围以换取 -50% 需由用户验收时决定**（按本次指令「不要向我提问」未阻塞提问）。
- **失效测试**：删除了 5 个只测已删除旧核心的套件、旧工具名兼容/旧摘要解析/旧迁移等用例，合计用例数 2012 → 1964；新增 8 个 `session-git-status` 用例与若干「旧兼容已移除」边界断言。没有留下空断言或只做 `typeof` 的弱用例。
