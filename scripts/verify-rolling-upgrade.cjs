#!/usr/bin/env node
/**
 * 滚动升级端到端验证（真实进程，不是单元测试）：
 *   1. 用 RuntimeHost 拉起版本 1.0.0 的 runtime 进程（node 运行 dist/web/runtimeMain.js）；
 *   2. 读取 /api/runtime/status 确认 active；
 *   3. 用 RuntimeHost 为版本 2.0.0 ensureRuntime()：应拉起新版本 runtime，并给旧版本 runtime 发 drain(finish-tasks)；
 *   4. 旧 runtime 在无活跃任务时应自行退出（退出码 0），实例登记为 stopped；
 *   5. 再次 ensureRuntime() 应复用同一个 2.0.0 runtime。
 *
 * 运行前需要：`npm run build`（生成 dist/）。
 * 用法：`node scripts/verify-rolling-upgrade.cjs`
 */
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const { RuntimeHost } = require(path.join(ROOT, 'dist', 'web', 'runtimeHost.js'));
const { readRuntimeInstances } = require(path.join(ROOT, 'dist', 'web', 'runtimeRegistry.js'));

const TOKEN = 'verify-rolling-upgrade-token';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function makeLaunch() {
  const children = new Map();
  const launch = (bundleDir, args) => {
    const entry = path.join(bundleDir, 'dist', 'web', 'runtimeMain.js');
    const child = spawn(process.execPath, [entry, ...args, '--desktop'], {
      cwd: bundleDir,
      env: { ...process.env, STARUP_DESKTOP_TOKEN: TOKEN },
      stdio: 'ignore',
      windowsHide: true,
    });
    children.set(child.pid, child);
    return child;
  };
  return { launch, children };
}

async function getStatus(url) {
  const res = await fetch(`${url}/api/runtime/status`, { headers: { 'x-starup-desktop-token': TOKEN } });
  if (!res.ok) throw new Error(`GET /api/runtime/status -> HTTP ${res.status}`);
  return res.json();
}

async function waitExit(child, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) return child.exitCode;
    await sleep(100);
  }
  return null;
}

async function main() {
  if (!fs.existsSync(path.join(ROOT, 'dist', 'web', 'runtimeMain.js'))) {
    console.error('缺少 dist/web/runtimeMain.js：请先执行 npm run build');
    process.exit(1);
  }
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'starup-rolling-'));
  const { launch, children } = makeLaunch();
  const cleanup = () => {
    for (const child of children.values()) {
      try {
        if (child.exitCode === null) child.kill();
      } catch {
        /* ignore */
      }
    }
    try {
      fs.rmSync(dataDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  };
  try {
    const base = { dataDir, sourceRoot: ROOT, launch, desktopToken: TOKEN, log: (m) => console.log('  ' + m) };
    const hostV1 = new RuntimeHost({ ...base, version: '1.0.0' });
    const r1 = await hostV1.ensureRuntime();
    console.log(`1) v1 runtime 启动：id=${r1.runtimeId} url=${r1.url} reused=${r1.reused}`);
    const s1 = await getStatus(r1.url);
    if (s1.version !== '1.0.0' || s1.activeRuns !== 0) throw new Error(`v1 状态异常：${JSON.stringify(s1)}`);

    const hostV2 = new RuntimeHost({ ...base, version: '2.0.0' });
    const r2 = await hostV2.ensureRuntime();
    console.log(`2) v2 runtime 启动：id=${r2.runtimeId} url=${r2.url} drained=${JSON.stringify(r2.drained)}`);
    if (r2.version !== '2.0.0') throw new Error(`v2 版本异常：${r2.version}`);
    if (!r2.drained.includes(r1.runtimeId)) throw new Error(`没有向旧 runtime 发 drain：${JSON.stringify(r2.drained)}`);
    const s2 = await getStatus(r2.url);
    if (s2.version !== '2.0.0') throw new Error(`v2 状态异常：${JSON.stringify(s2)}`);

    const v1Child = children.get(r1.instance.pid);
    const code = v1Child ? await waitExit(v1Child) : 'missing-child';
    console.log(`3) 旧 runtime 退出：exitCode=${code}`);
    if (code !== 0) throw new Error(`旧 runtime 未在 drain 后自行退出（exitCode=${code}）`);
    const instances = readRuntimeInstances(dataDir);
    const oldRecord = instances.find((i) => i.id === r1.runtimeId);
    console.log(`4) 实例登记：v1 state=${oldRecord ? oldRecord.state : '已移除'}，v2 state=${(instances.find((i) => i.id === r2.runtimeId) || {}).state}`);
    if (oldRecord && oldRecord.state !== 'stopped') throw new Error(`v1 实例状态应为 stopped，实际 ${oldRecord.state}`);

    const again = await hostV2.ensureRuntime();
    console.log(`5) 同版本再 ensureRuntime：reused=${again.reused} id=${again.runtimeId}`);
    if (!again.reused || again.runtimeId !== r2.runtimeId) throw new Error('同版本 runtime 未被复用');

    console.log('滚动升级端到端验证通过。');
  } finally {
    cleanup();
  }
}

main().catch((err) => {
  console.error('滚动升级端到端验证失败：', err && err.message ? err.message : err);
  process.exit(1);
});
