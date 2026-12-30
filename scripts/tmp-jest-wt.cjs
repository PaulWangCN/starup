'use strict';
// 临时测试运行器：jest-haste-map 会忽略含 \.git\ 的路径，把源码复制到真实临时目录运行。
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const target = process.cwd();
const dest = path.join(os.tmpdir(), 'starup-real-wt-706a52c7');
fs.mkdirSync(dest, { recursive: true });
for (const dir of ['src', 'desktop']) {
  const from = path.join(target, dir);
  if (!fs.existsSync(from)) continue;
  fs.rmSync(path.join(dest, dir), { recursive: true, force: true });
  fs.cpSync(from, path.join(dest, dir), { recursive: true });
}
for (const file of [
  'package.json',
  'jest.config.js',
  'tsconfig.json',
  'tsconfig.test.json',
  'tsconfig.desktop.json',
  'AGENTS.md',
]) {
  const from = path.join(target, file);
  if (fs.existsSync(from)) fs.copyFileSync(from, path.join(dest, file));
}
const nmLink = path.join(dest, 'node_modules');
try {
  const st = fs.lstatSync(nmLink);
  if (!st.isSymbolicLink()) fs.rmSync(nmLink, { recursive: true, force: true });
} catch {}
if (!fs.existsSync(nmLink)) fs.symlinkSync(path.join(target, 'node_modules'), nmLink, 'junction');
const jestBin = path.join(target, 'node_modules', 'jest', 'bin', 'jest.js');
const r = spawnSync(process.execPath, [jestBin, ...process.argv.slice(2)], {
  cwd: dest,
  stdio: 'inherit',
  env: process.env,
  windowsHide: true,
});
process.exit(r.status ?? 1);
