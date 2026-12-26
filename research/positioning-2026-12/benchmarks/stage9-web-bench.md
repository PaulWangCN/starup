# 阶段九只读 API 基准：优化前 vs 优化后

> 测量日期：2026-12-27（Asia/Shanghai）｜ 机器：本机 Windows x64 开发机 ｜ Node `v24.22.3` ｜ StarUp `26.12.2` ｜ 性质：本机、单进程、顺序请求的微基准，不是并发或长稳压测。

## 怎么测

1. `npm run build` 生成 `dist/`。
2. 基线（commit `e9caddc` 构建，报告标签 `baseline-e9caddc`）：`node scripts/bench-web.cjs --data .tmp/bench-data --out .tmp/bench-baseline.json --tasks 400 --iterations 9 --label baseline-e9caddc`。
3. 实施读写版本感知缓存、响应缓存与 gzip 后重新构建，在同一数据目录上用完全相同参数运行（报告标签为默认的 `run`）：`node scripts/bench-web.cjs --data .tmp/bench-data --out .tmp/bench-final.json --tasks 400 --iterations 9`。

两次运行通过 `dist/web/cli.js --port 3299 --data-dir .tmp/bench-data` 启动真实 Web 进程（`NODE_ENV=production`、`STARUP_DISABLE_NIGHT_SHIFT=1`），依次请求 12 个只读端点；每个端点先预热 2 次，再测 9 次，取平均耗时（ms）。`suite.sumMeanMs` 是 12 个端点平均耗时之和，`suite.requestsPerSecond = 1000 / sumMeanMs` 是由它换算的等效顺序吞吐，**不是**并发压测结果。原始 JSON 见 [`stage9-baseline.json`](./stage9-baseline.json) 与 [`stage9-final.json`](./stage9-final.json)。

合成数据集（两次一致）：400 个任务、每任务 24 条消息、80 个事件、1 个计划、6 个步骤、4 次运行、2 个 artifact、10 条审批；`/api/tasks` 与 `/api/sessions` 响应各约 535KB。测量期间没有别的测试或构建在跑。

## 总览

| 指标 | 基线 | 优化后 | 变化 |
| --- | --- | --- | --- |
| 12 端点平均耗时之和 `sumMeanMs` | 77.11 ms | 17.58 ms | 4.39× 降低（−77.2%） |
| 等效顺序吞吐 `requestsPerSecond` | 12.97 req/s | 56.88 req/s | 4.38×（+338.5%） |
| 端点变快数量 | — | 11 / 12 | `/api/workspaces` 由 1.02 → 1.21 ms 略慢 |
| 进程启动到健康检查可用 | 709.4 ms | 631.2 ms | 仅供参考，未做启动专项优化 |
| 版本 | 26.12.2 | 26.12.2 | 同一未发版工作区前后对比 |

## 逐端点（平均耗时 ms）

| 端点 | 基线 | 优化后 | 倍数（基线/优化后） |
| --- | ---: | ---: | ---: |
| `/api/health` | 2.00 | 1.61 | 1.24× |
| `/api/tasks` | 18.25 | 3.97 | 4.60× |
| `/api/sessions` | 18.81 | 4.42 | 4.26× |
| `/api/boards` | 1.84 | 0.70 | 2.63× |
| `/api/inbox` | 12.11 | 1.25 | 9.69× |
| `/api/metrics` | 15.39 | 1.24 | 12.41× |
| `/api/tasks/bench-task-0000/workflow` | 1.59 | 0.58 | 2.74× |
| `/api/sessions/bench-task-0000` | 1.55 | 0.69 | 2.25× |
| `/api/tasks/bench-task-0000/events?after=75` | 0.99 | 0.62 | 1.60× |
| `/api/agents` | 2.49 | 0.80 | 3.11× |
| `/api/workspaces` | 1.02 | 1.21 | 0.84×（略慢） |
| `/api/settings` | 1.07 | 0.49 | 2.18× |

## 口径与限制（别把这些数字读成更多）

- **热路径口径**：每个端点先预热 2 次，再测 9 次；响应缓存 TTL 为 5 秒、基于数据库写版本与广播纪元失效，因此这组数字主要反映「内容未变时的重复读取 / 轮询 / 页面多次并发请求」。缓存未命中的首次请求仍要计算派生视图，只是 `WebStore.readThrough` 让首次计算之后的重复派生复用结果；本报告没有单独测冷请求的改善幅度。
- **单机顺序**：客户端逐条 `fetch` 并读取完整响应体，不是并发负载测试；`requestsPerSecond` 是由延迟之和换算的等效值。gzip 虽在上述构建中启用，但该基准脚本没有显式设置 `Accept-Encoding` 或用压缩字节数计分，所以不把 gzip 的带宽收益算进 4.38×。
- **环境相关**：这是本机单次前后对照，不是跨机器、跨数据规模的保证。不同数据量、磁盘、CPU 负载或冷启动会得到不同结果；复测请用同一数据目录与相同脚本参数（数据目录已有 `web.db` 时脚本不会重建）。
- **可复现命令**：

```powershell
npm run build
npm run bench:web -- --data .tmp/bench-data --out .tmp/bench.json --tasks 400 --iterations 9
```

## 对照：代码量

按 `git ls-files` 的 291 个代码文件（`.ts/.tsx/.js/.cjs/.css`，排除 `dist/`、`web/dist/`）加 2 个新增代码文件统计物理行数：优化前 176,481 行 → 优化后 173,244 行，**净减 3,237 行（−1.83%）**。这包含删除旧 Session Memory、旧自迭代样式等死代码，也包含新增缓存、测试与从两个 `types.ts` 迁到 `src/shared/apiTypes.ts` 的类型行数。它离「代码量减少 50%」很远；进一步大削需要删除或重写并存的子系统，属于另行决定的产品取舍。
