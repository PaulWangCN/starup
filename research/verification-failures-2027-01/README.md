# 验证未通过率治理（2027-01）：验收标准固定编号清单 + 验证口径

背景：产品度量建议「验证未通过率 25%」——近 30 天 111 次只读验证评审中 28 次未通过，提示「优先加强验证者规则或验收标准，而不是再增加更多角色」。

## 复盘（真实库只读统计，`%APPDATA%/StarUp/data/web.db`）

- `task_artifacts(type='review')` 111 条：通过 83、未通过 28（25.2%）。
- 28 条未通过里：27 条带真实结构化记录（32 个未解决 `important` finding、53 个 nit、1 个 pre-existing，其中 25 条附了实跑验证命令）；1 条是**系统侧无效记录**（`summary=验证子代理未调用 record_verification 提交结构化验证结论`、`findings=[]`），不是「AI 自报完成但验证未通过」，却被计入分子分母。
- 失败集中在显式验收标准条款未被逐条落实/自查（缺必做测试、缺迁移、功能项未实现、边界条件缺陷、修复轮只修一半），不是角色数量不足。

## 改动

1. `src/web/acceptanceCriteria.ts`（新，纯函数）：`extractAcceptanceCriteria` 把任务描述「验收标准：」小节解析成固定编号条款 `[C1]..[Cn]`（markdown 标题/粗体/中英文冒号/内联条款/序号或圆点/续行；上限 12 条、单条 200 字），`formatAcceptanceCriteriaList` 渲染 `- [C1] …`。
2. `src/web/runner.ts`：总控（coordinator）系统提示词新增「## 验收标准自查（交付前必做）」动态块，列同一份编号清单并要求 `complete_task` 前逐条自查、把「C1 通过：证据…」写进 summary；review 模式提示词同步强化逐条核对与严重度口径。
3. `src/web/orchestrator.ts`：`buildVerificationPrompt` 注入同一份编号清单（无清单时给回退提示），「验证要求」改为 6 条（逐条结论+证据、严重度口径、实跑命令、finding 三要素、`passed` 判定）；`formatVerificationFailure` 在未通过回传里附「验收标准清单（逐条对照修复）」。
4. `src/web/tools.ts`：`record_verification` / `complete_task` 描述写入同一套规则——清单任一条未满足必须记 `important`，不得以「基本满足」放过或用 `nit` 降级；纯风格偏好/超范围改进记 `nit` 不阻断。
5. `src/web/verificationRecord.ts` + `src/web/metrics.ts`：`isIncompleteVerificationRecord` 下沉共享；`computeProductMetrics` 统计验证评审样本时跳过系统侧未提交结论的无效记录（旧格式产物行为不变），`definitions.falseCompletionRate` 口径文案同步更新。

## 产品度量复核（如实记录：指标未实质改善）

- 改动只作用于**后续**任务的评审；历史评审样本不会被改写，因此「验证未通过率」不会立刻下降。
- 用当前构建对真实库副本重算（改动后）：系统侧无效记录剔除 1 条 → 27/110 = 24.5%（原 28/111 = 25.2%）；仍是 >20% 触发阈值，建议标题仍显示「验证未通过率 25%」。
- 没有向用户本机 `web.db` 写入任何忽略记录来制造「建议消失」；是否在「设置 → 产品度量」里点「忽略 30 天」由用户自己决定（可逆：`DELETE /api/metrics/suggestions/false-completion/dismiss`）。
- **后续观察**：看新窗口的 `falseCompletionRate` 是否随「验收标准清单 → 总控自查 → 验证者逐条核对」落地而下降；若 30 天后仍无改善，再考虑把反复出现的返工原因沉淀为验收标准模板。

复算方式（只读，基于构建产物 `dist/web/store.js` + `dist/web/metrics.js`）：

```js
const { WebStore } = require('./dist/web/store.js');
const { computeProductMetrics } = require('./dist/web/metrics.js');
// 对 web.db 副本（勿直接写真实库）调用 computeProductMetrics(store)，查看
// windowed.falseCompletionRate / quality.reviewFailed / suggestions。
```

## 验证

- `npx tsc --noEmit -p tsconfig.json`、`npx tsc --noEmit -p web/tsconfig.json`、`npm run build`、`npm run web:build` 通过。
- `npm test` 全量 146 suites / 1888 tests 通过；新增 `src/web/__tests__/acceptance-criteria.test.ts`，扩充 `verification-gate.test.ts`（工单/回传注入清单）与 `product-metrics.test.ts`（无效记录不计入样本）。
