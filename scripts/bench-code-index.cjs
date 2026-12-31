#!/usr/bin/env node
/* StarUp 代码索引查询基准：同步直调（阻塞主线程）vs CodeIndexQueryClient 常驻 worker（主线程不阻塞）。
 * 用法：先 npm run build，再 node scripts/bench-code-index.cjs [目标仓库路径]（默认当前工作目录）。
 * 只写入 os.tmpdir() 下的临时数据目录，结束清理；不触碰仓库真实数据目录。
 */
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { performance, monitorEventLoopDelay } = require('perf_hooks');

const ROOT = path.resolve(__dirname, '..');
const DIST_CODE_INDEX = path.join(ROOT, 'dist', 'web', 'codeIndex.js');
const DIST_QUERY_WORKER = path.join(ROOT, 'dist', 'web', 'codeIndexQueryWorker.js');
const TARGET = path.resolve(process.argv[2] || process.cwd());
const QUERY = 'CodeIndexService';
const SEARCH_OPTS = { mode: 'auto', record: false };
const RESOLUTION_MS = 10;

function ensureDist() {
  const missing = [DIST_CODE_INDEX, DIST_QUERY_WORKER].filter((p) => !fs.existsSync(p));
  if (missing.length) {
    console.error('[bench-code-index] 缺少编译产物：' + missing.map((p) => path.relative(ROOT, p)).join('、'));
    console.error('[bench-code-index] 请先运行 npm run build 后再执行基准。');
    process.exit(1);
  }
}

function round(n, digits = 1) {
  const f = Math.pow(10, digits);
  return Math.round(n * f) / f;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function delayStats(h) {
  const nsToMs = (v) => round(Number(v) / 1e6, 2);
  return {
    maxMs: nsToMs(h.max),
    p99Ms: nsToMs(h.percentile(99)),
    meanMs: nsToMs(h.mean),
  };
}

/**
 * 采样一段操作期间的事件循环延迟。
 * 注意：h.reset() 之后必须让出一个事件循环回合（≥2×resolution）让采样定时器重新武装，
 * 否则在同一回调回合内的同步阻塞不会被直方图记录（实测 Node 24 Windows）。
 * 操作结束后再短暂等待，让采样定时器记录本次阻塞造成的延迟。
 */
async function measure(h, label, fn) {
  h.reset();
  await sleep(RESOLUTION_MS * 2);
  const t0 = performance.now();
  const value = await fn();
  const elapsedMs = round(performance.now() - t0, 1);
  await sleep(60);
  const delay = delayStats(h);
  console.log(
    `[bench-code-index] ${label}: ${elapsedMs}ms · event-loop max=${delay.maxMs}ms p99=${delay.p99Ms}ms mean=${delay.meanMs}ms`
  );
  return { value, elapsedMs, delay };
}

function topFiles(result) {
  return (result && Array.isArray(result.results) ? result.results : []).slice(0, 10).map((r) => `${r.file}:${r.line}`);
}

async function main() {
  ensureDist();
  if (!fs.existsSync(TARGET) || !fs.statSync(TARGET).isDirectory()) {
    throw new Error(`目标仓库不存在或不是目录：${TARGET}`);
  }
  const { CodeIndexService, CodeIndexQueryClient } = require(DIST_CODE_INDEX);

  const tmpSync = fs.mkdtempSync(path.join(os.tmpdir(), 'starup-bench-ci-sync-'));
  const tmpAsync = fs.mkdtempSync(path.join(os.tmpdir(), 'starup-bench-ci-async-'));
  const h = monitorEventLoopDelay({ resolution: RESOLUTION_MS });
  h.enable();
  let syncService = null;
  let asyncService = null;
  let client = null;
  let exitCode = 0;
  const report = {
    node: process.version,
    root: TARGET,
    query: QUERY,
    workerScript: path.relative(ROOT, DIST_QUERY_WORKER),
    eventLoopResolutionMs: RESOLUTION_MS,
  };
  try {
    report.idleBaseline = (await measure(h, 'idle baseline (100ms)', () => sleep(100))).delay;

    // a) 同步基线：冷搜索（含首次全量建索引）与热搜索都直接跑在主线程。
    syncService = new CodeIndexService(tmpSync);
    const syncCold = await measure(h, 'sync baseline cold search', () => syncService.search(TARGET, QUERY, SEARCH_OPTS));
    const syncHot = await measure(h, 'sync baseline hot search', () => syncService.search(TARGET, QUERY, SEARCH_OPTS));
    report.syncBaseline = {
      coldSearchMs: syncCold.elapsedMs,
      coldEventLoop: syncCold.delay,
      hotSearchMs: syncHot.elapsedMs,
      hotEventLoop: syncHot.delay,
      resultTotal: syncCold.value.total,
      returned: syncCold.value.results.length,
    };
    const expectedTop = topFiles(syncCold.value);
    syncService.close();
    syncService = null;

    // b) 异步新路径：常驻 worker 线程持有独立 CodeIndexService；冷/热搜索均不阻塞主线程事件循环。
    asyncService = new CodeIndexService(tmpAsync);
    client = new CodeIndexQueryClient({ service: asyncService });
    const asyncCold = await measure(h, 'async worker cold search', () => client.search(TARGET, QUERY, SEARCH_OPTS));
    const asyncHot = await measure(h, 'async worker hot search', () => client.search(TARGET, QUERY, SEARCH_OPTS));
    const actualTop = topFiles(asyncCold.value);
    report.asyncWorker = {
      coldSearchMs: asyncCold.elapsedMs,
      coldEventLoop: asyncCold.delay,
      hotSearchMs: asyncHot.elapsedMs,
      hotEventLoop: asyncHot.delay,
      resultTotal: asyncCold.value.total,
      returned: asyncCold.value.results.length,
      sameTopResultsAsSync: JSON.stringify(actualTop) === JSON.stringify(expectedTop),
    };
    report.comparison = {
      coldSearchDeltaMs: round(asyncCold.elapsedMs - syncCold.elapsedMs, 1),
      hotSearchDeltaMs: round(asyncHot.elapsedMs - syncHot.elapsedMs, 1),
      mainThreadMaxBlockSyncColdMs: syncCold.delay.maxMs,
      mainThreadMaxBlockAsyncColdMs: asyncCold.delay.maxMs,
      mainThreadMaxBlockAsyncHotMs: asyncHot.delay.maxMs,
      mainThreadBlockReductionColdMs: round(syncCold.delay.maxMs - asyncCold.delay.maxMs, 2),
    };
  } catch (e) {
    exitCode = 1;
    report.error = String((e && e.stack) || e);
    console.error('[bench-code-index] 基准失败：', report.error);
  } finally {
    try {
      if (client) client.close();
    } catch {
      /* ignore */
    }
    try {
      if (asyncService) asyncService.close();
    } catch {
      /* ignore */
    }
    try {
      if (syncService) syncService.close();
    } catch {
      /* ignore */
    }
    h.disable();
    // 给被终止的查询线程一点收尾时间，再清理临时数据目录（Windows 文件锁用重试兜底）。
    await sleep(250);
    for (const dir of [tmpSync, tmpAsync]) {
      try {
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
      } catch (e) {
        console.error(`[bench-code-index] 清理临时目录失败（可手动删除）：${dir} · ${(e && e.message) || e}`);
      }
    }
  }
  console.log('\n[bench-code-index] 汇总 JSON:');
  console.log(JSON.stringify(report, null, 2));
  process.exitCode = exitCode;
}

const watchdog = setTimeout(() => {
  console.error('[bench-code-index] 超时（>170s），强制终止');
  process.exit(1);
}, 170000);
watchdog.unref();

main().catch((e) => {
  console.error('[bench-code-index] 未捕获异常：', (e && e.stack) || e);
  process.exitCode = 1;
});
