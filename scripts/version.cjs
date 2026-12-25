#!/usr/bin/env node
/**
 * StarUp 版本号规则：{年份}.{月份}.{构建次数}
 *   - 年份取两位（例如 2026 → 26），月份与构建次数不补零（例如 26.12.1、26.12.2、27.1.1）。
 *   - 同一自然月内每次发版构建次数 +1；进入新的自然月后从 1 重新计数。
 *   - 月份按 Asia/Shanghai（UTC+8）计算，保证本机与 GitHub Actions（UTC）得到同一个版本号。
 *   - 26.12.1 仍是合法的 SemVer，因此 Electron / npm 生态可以正常读取与比较。
 *
 * CLI：
 *   node scripts/version.cjs                 显示当前版本与下一个版本
 *   node scripts/version.cjs --next          输出下一个版本（按 package.json 当前版本 +1）
 *   node scripts/version.cjs --ci-next       输出 CI 应发布的版本（结合 git 标签，不重复已发布版本）
 *   node scripts/version.cjs --apply         把下一个版本写入 package.json / package-lock.json
 *   node scripts/version.cjs --ci-apply      CI 自动发版：本月无标签时沿用当前版本，已发布过则递增并写入
 *   node scripts/version.cjs --check         校验 package.json、package-lock.json 的版本号格式与一致性
 *   可选：--date=YYYY-MM-DD / --date YYYY-MM-DD 或 --now=<ISO 时间> 覆盖当前时间（测试、补发时使用）
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const VERSION_RE = /^(\d{2})\.([1-9]|1[0-2])\.([1-9]\d*)$/;
const TAG_PREFIX = 'v';
const TIME_ZONE = 'Asia/Shanghai';

function parseVersion(raw) {
  if (typeof raw !== 'string') return null;
  const value = raw.trim().replace(/^v/i, '');
  const m = VERSION_RE.exec(value);
  if (!m) return null;
  const yy = Number(m[1]);
  const month = Number(m[2]);
  const build = Number(m[3]);
  if (!Number.isSafeInteger(build) || build < 1) return null;
  return { yy, month, build, raw: `${m[1]}.${m[2]}.${m[3]}` };
}

function isValidVersion(raw) {
  return parseVersion(raw) !== null;
}

function formatVersion(yy, month, build) {
  if (!Number.isInteger(yy) || yy < 0 || yy > 99) throw new RangeError('年份必须是 00–99 的两位数字');
  if (!Number.isInteger(month) || month < 1 || month > 12) throw new RangeError('月份必须在 1–12 之间');
  if (!Number.isSafeInteger(build) || build < 1) throw new RangeError('构建次数必须是大于 0 的整数');
  return `${String(yy).padStart(2, '0')}.${month}.${build}`;
}

function toDate(input) {
  if (input === undefined || input === null) return new Date();
  if (input instanceof Date) {
    if (Number.isNaN(input.getTime())) throw new RangeError('无效的时间');
    return input;
  }
  if (typeof input === 'string') {
    const s = input.trim();
    // 纯日期按上海时间中午处理，避免 UTC 跨日/跨月歧义
    const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
    const d = dateOnly ? new Date(`${s}T12:00:00+08:00`) : new Date(s);
    if (Number.isNaN(d.getTime())) throw new RangeError(`无效的时间：${input}`);
    return d;
  }
  throw new RangeError('无效的时间参数');
}

/** 发布时刻所在的年份（两位）与月份（1–12），按 Asia/Shanghai 计算。 */
function targetParts(input) {
  const date = toDate(input);
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: TIME_ZONE,
    year: 'numeric',
    month: 'numeric',
  });
  const parts = fmt.formatToParts(date);
  const year = Number(parts.find((p) => p.type === 'year')?.value);
  const month = Number(parts.find((p) => p.type === 'month')?.value);
  if (!Number.isFinite(year) || !Number.isFinite(month)) throw new RangeError('无法计算发布月份');
  return { yy: year % 100, month, fullYear: year };
}

function monthIndex(parts) {
  return parts.yy * 12 + (parts.month - 1);
}

function normalizePublished(published) {
  const list = Array.isArray(published) ? published : published ? [published] : [];
  const out = [];
  for (const item of list) {
    const parsed = parseVersion(typeof item === 'string' ? item : '');
    if (parsed) out.push(parsed);
  }
  return out;
}

/**
 * 本地下一个版本：以当前版本为已存在的最后一次构建，同月 +1，跨月归 1。
 * 若传入 published（已发布的版本或 git 标签），本月最大值取 current 与 published 的较大者再 +1。
 */
function nextVersion(current, options = {}) {
  const target = targetParts(options.date);
  const cur = parseVersion(current);
  const published = normalizePublished(options.published);
  if (cur && monthIndex(cur) > monthIndex(target)) {
    throw new RangeError(`当前版本 ${cur.raw} 晚于目标发布月份 ${formatVersion(target.yy, target.month, 1).replace(/\.1$/, '.x')}，请检查系统时间或 --date`);
  }
  const sameMonth = [cur, ...published].filter((p) => p && p.yy === target.yy && p.month === target.month);
  const lastBuild = sameMonth.reduce((max, p) => Math.max(max, p.build), 0);
  return formatVersion(target.yy, target.month, lastBuild + 1);
}

/**
 * CI 版本：已打标签的版本视为已发布；当前 package.json 的版本视为下一次候选。
 *   - 目标月份已有标签：取「标签最大构建号」与「当前版本（若同月）」的较大者 +1；
 *   - 目标月份没有任何标签：若当前版本就在目标月份，则直接使用它（它就是本月第一次构建），否则为 YY.M.1。
 */
function ciNextVersion(current, options = {}) {
  const target = targetParts(options.date);
  const cur = parseVersion(current);
  const published = normalizePublished(options.published).filter(
    (p) => p.yy === target.yy && p.month === target.month
  );
  if (published.length > 0) {
    const builds = published.map((p) => p.build);
    if (cur && cur.yy === target.yy && cur.month === target.month) builds.push(cur.build);
    return formatVersion(target.yy, target.month, Math.max(...builds) + 1);
  }
  if (cur) {
    if (monthIndex(cur) > monthIndex(target)) {
      throw new RangeError(`当前版本 ${cur.raw} 晚于目标发布月份，无法自动生成更早的版本号`);
    }
    if (cur.yy === target.yy && cur.month === target.month) return cur.raw;
  }
  return formatVersion(target.yy, target.month, 1);
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function writeJson(file, data) {
  fs.writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
}

function readGitTags(cwd = process.cwd()) {
  try {
    const out = execFileSync('git', ['tag', '--list', `${TAG_PREFIX}*`], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return out
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

/** 校验 package.json 与 package-lock.json（若存在）里的版本号。 */
function checkRepo(root) {
  const pkgPath = path.join(root, 'package.json');
  const lockPath = path.join(root, 'package-lock.json');
  const errors = [];
  if (!fs.existsSync(pkgPath)) errors.push('缺少 package.json');
  else {
    const pkg = readJson(pkgPath);
    if (!isValidVersion(pkg.version)) {
      errors.push(`package.json 的版本号 "${pkg.version}" 不符合 {年份}.{月份}.{构建次数} 规则（例如 26.12.1）`);
    }
  }
  if (fs.existsSync(lockPath)) {
    const lock = readJson(lockPath);
    const pkg = fs.existsSync(pkgPath) ? readJson(pkgPath) : {};
    if (!isValidVersion(lock.version)) errors.push(`package-lock.json 的 version "${lock.version}" 不符合版本规则`);
    if (lock.packages && lock.packages[''] && !isValidVersion(lock.packages[''].version)) {
      errors.push(`package-lock.json 的 packages[""].version "${lock.packages[''].version}" 不符合版本规则`);
    }
    if (lock.version && pkg.version && lock.version !== pkg.version) {
      errors.push(`package-lock.json（${lock.version}）与 package.json（${pkg.version}）版本不一致`);
    }
    if (lock.packages && lock.packages[''] && pkg.version && lock.packages[''].version !== pkg.version) {
      errors.push(`package-lock.json 的 packages[""]（${lock.packages[''].version}）与 package.json（${pkg.version}）版本不一致`);
    }
  }
  return errors;
}

function applyVersion(root, version) {
  const pkgPath = path.join(root, 'package.json');
  const lockPath = path.join(root, 'package-lock.json');
  const pkg = readJson(pkgPath);
  pkg.version = version;
  writeJson(pkgPath, pkg);
  if (fs.existsSync(lockPath)) {
    const lock = readJson(lockPath);
    lock.version = version;
    if (lock.packages && lock.packages['']) lock.packages[''].version = version;
    writeJson(lockPath, lock);
  }
}

/**
 * CI 发版版本落盘：本月没有已发布标签时沿用当前版本（首次构建不跳号），
 * 已有标签时在最大构建号上 +1，跨月自动归 1；仅版本变化时改写 package.json / package-lock.json。
 */
function ciApplyVersion(root, options = {}) {
  const pkgPath = path.join(root, 'package.json');
  const pkg = readJson(pkgPath);
  const current = String(pkg.version || '');
  const published = options.published !== undefined ? options.published : readGitTags(root);
  const next = ciNextVersion(current, { date: options.date, published });
  const changed = next !== current;
  if (changed) applyVersion(root, next);
  return { previous: current, version: next, changed };
}

function parseArgs(argv) {
  const flags = { mode: 'show', date: undefined };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--next' || a === '--ci-next' || a === '--apply' || a === '--ci-apply' || a === '--check') {
      flags.mode = a.slice(2);
    } else if (a === '--json') {
      flags.json = true;
    } else if (a.startsWith('--date=')) {
      flags.date = a.slice('--date='.length);
    } else if (a === '--date') {
      flags.date = argv[++i];
    } else if (a.startsWith('--now=')) {
      flags.date = a.slice('--now='.length);
    } else if (a === '--now') {
      flags.date = argv[++i];
    } else if (a === '--help' || a === '-h') {
      flags.help = true;
    } else {
      throw new Error(`未知参数：${a}`);
    }
  }
  return flags;
}

function main(argv = process.argv.slice(2), cwd = process.cwd()) {
  const flags = parseArgs(argv);
  if (flags.help) {
    process.stdout.write(
      [
        '用法：node scripts/version.cjs [--next|--ci-next|--apply|--ci-apply|--check] [--date=YYYY-MM-DD] [--json]',
        '版本规则：{两位年份}.{月份}.{本月构建次数}，例如 26.12.1；跨月后构建次数从 1 重新计数。',
        '',
      ].join('\n')
    );
    return 0;
  }
  const pkgPath = path.join(cwd, 'package.json');
  const pkg = readJson(pkgPath);
  const current = String(pkg.version || '');
  const published = readGitTags(cwd);
  if (flags.mode === 'check') {
    const errors = checkRepo(cwd);
    if (errors.length) {
      for (const e of errors) console.error(`[version] ${e}`);
      return 1;
    }
    console.log(`版本校验通过：${current}（规则：{年份}.{月份}.{构建次数}）`);
    return 0;
  }
  if (flags.mode === 'apply') {
    const next = nextVersion(current, { date: flags.date, published });
    applyVersion(cwd, next);
    console.log(`${current} → ${next}（已写入 package.json${fs.existsSync(path.join(cwd, 'package-lock.json')) ? '、package-lock.json' : ''}）`);
    return 0;
  }
  if (flags.mode === 'ci-apply') {
    const result = ciApplyVersion(cwd, { date: flags.date });
    if (flags.json) process.stdout.write(`${JSON.stringify({ ...result, date: flags.date || null })}\n`);
    else if (result.changed) console.log(`${result.previous} → ${result.version}（已写入 package.json、package-lock.json）`);
    else console.log(`版本保持 ${result.version}（当前版本尚未发布，无需递增）`);
    return 0;
  }
  if (flags.mode === 'ci-next') {
    const next = ciNextVersion(current, { date: flags.date, published });
    if (flags.json) process.stdout.write(`${JSON.stringify({ version: next, current, date: flags.date || null })}\n`);
    else console.log(next);
    return 0;
  }
  const next = nextVersion(current, { date: flags.date });
  if (flags.mode === 'next') {
    if (flags.json) process.stdout.write(`${JSON.stringify({ version: next, current, date: flags.date || null })}\n`);
    else console.log(next);
    return 0;
  }
  console.log(`当前版本：${current}`);
  try {
    console.log(`下一版本：${next}`);
  } catch (e) {
    console.log(`下一版本：无法计算（${e.message}）`);
  }
  return 0;
}

if (require.main === module) {
  try {
    process.exitCode = main();
  } catch (e) {
    console.error(`[version] ${e && e.message ? e.message : e}`);
    process.exitCode = 1;
  }
}

module.exports = {
  VERSION_RE,
  TIME_ZONE,
  parseVersion,
  isValidVersion,
  formatVersion,
  targetParts,
  nextVersion,
  ciNextVersion,
  readGitTags,
  checkRepo,
  applyVersion,
  ciApplyVersion,
  main,
};
