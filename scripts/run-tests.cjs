#!/usr/bin/env node
/* StarUp 测试包装脚本：`npm test` 的入口。
 * 背景：交付回执按旧版探测规则会给 `test: "jest"` 追加 `--runInBand`，全量套件单进程串行
 * 会超过回执默认 300s 超时；把 test 脚本换成包装脚本后，回执自动探测只运行 `npm run test`。
 * 默认行为：未显式指定 `--runInBand` / `--maxWorkers`（含 `--max-workers` / `-w`）时追加
 * `--maxWorkers=<min(8, 逻辑核数 - 1)>` 做有界并行（测试多为 git 子进程 / 计时等待型，
 * 固定 50% 会长期只用到一半 CPU）；显式参数（如 CI 的 `npm test -- --runInBand`）原样透传。
 * 仅调用本地 node_modules/jest/bin/jest.js，透传退出码，兼容 Windows（直接 spawn node，不走 shell）。
 */
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const JEST_BIN = path.join(ROOT, 'node_modules', 'jest', 'bin', 'jest.js');
const args = process.argv.slice(2);

function hasValueFlag(argv, names) {
  return argv.some((arg) => {
    if (!arg.startsWith('-')) return false;
    const eq = arg.indexOf('=');
    const name = eq >= 0 ? arg.slice(0, eq) : arg;
    return names.includes(name);
  });
}

function defaultWorkers() {
  const cpus = typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length;
  // 留一个逻辑核给主进程与 git 子进程，上限 8 避免内存与磁盘争用失控。
  return Math.max(1, Math.min(8, cpus - 1));
}

// 显式指定并行策略时不覆盖：--runInBand 单进程、--maxWorkers / -w 自定义 worker 数。
const explicitParallel = hasValueFlag(args, ['--runInBand', '--runInBand=true', '--maxWorkers', '--max-workers', '-w']);
const jestArgs = explicitParallel ? args : [...args, `--maxWorkers=${defaultWorkers()}`];

if (!fs.existsSync(JEST_BIN)) {
  console.error(`run-tests: 找不到 Jest：${JEST_BIN}，请先执行 npm install`);
  process.exit(1);
}

const result = spawnSync(process.execPath, [JEST_BIN, ...jestArgs], {
  cwd: ROOT,
  stdio: 'inherit',
  env: process.env,
  windowsHide: true,
});

if (result.error) {
  console.error(`run-tests: 无法启动 Jest：${result.error.message}`);
  process.exit(1);
}
if (result.signal) {
  // 被信号终止：按 shell 约定返回 128 + signal 编号（无法解析时回退 1）。
  const signalCode = typeof result.signal === 'string' ? (require('os').constants.signals[result.signal] || 0) : 0;
  process.exit(signalCode ? 128 + signalCode : 1);
}
process.exit(typeof result.status === 'number' ? result.status : 1);
