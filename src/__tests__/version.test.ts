/**
 * 版本号规则测试：{两位年份}.{月份}.{本月构建次数}（例如 26.12.1）。
 * 不依赖系统时钟，全部使用显式时间。
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const version = require('../../scripts/version.cjs');
const {
  parseVersion,
  isValidVersion,
  formatVersion,
  targetParts,
  nextVersion,
  ciNextVersion,
  ciApplyVersion,
  checkRepo,
} = version;

describe('StarUp 版本号规则 {年份}.{月份}.{构建次数}', () => {
  test('解析合法版本并拒绝不符合规则的版本', () => {
    expect(parseVersion('26.12.1')).toEqual({ yy: 26, month: 12, build: 1, raw: '26.12.1' });
    expect(parseVersion('v27.1.10')).toEqual({ yy: 27, month: 1, build: 10, raw: '27.1.10' });
    for (const bad of [
      '',
      '5.1.0',
      '26.01.1',
      '26.12.0',
      '26.12.01',
      '26.13.1',
      '26.12',
      '26.12.1-beta.1',
      '026.12.1',
      '2026.12.1',
      '26.12.1.1',
      'abc',
    ]) {
      expect(isValidVersion(bad)).toBe(false);
      expect(parseVersion(bad)).toBeNull();
    }
  });

  test('格式化不补零，并校验范围', () => {
    expect(formatVersion(26, 12, 1)).toBe('26.12.1');
    expect(formatVersion(27, 1, 12)).toBe('27.1.12');
    expect(formatVersion(0, 1, 1)).toBe('00.1.1');
    expect(() => formatVersion(26, 0, 1)).toThrow();
    expect(() => formatVersion(26, 13, 1)).toThrow();
    expect(() => formatVersion(26, 12, 0)).toThrow();
    expect(() => formatVersion(26, 12, 1.5)).toThrow();
  });

  test('发布月份按 Asia/Shanghai 计算，跨月自动重置构建次数', () => {
    const dec = new Date('2026-12-31T15:59:59Z'); // 上海 2026-12-31 23:59:59
    const jan = new Date('2026-12-31T16:00:00Z'); // 上海 2027-01-01 00:00:00
    expect(targetParts(dec)).toMatchObject({ yy: 26, month: 12 });
    expect(targetParts(jan)).toMatchObject({ yy: 27, month: 1 });
    expect(nextVersion('26.12.7', { date: dec })).toBe('26.12.8');
    expect(nextVersion('26.12.7', { date: jan })).toBe('27.1.1');
    expect(nextVersion('26.12.31', { date: '2026-12-31' })).toBe('26.12.32');
    expect(nextVersion('26.12.31', { date: '2027-01-01' })).toBe('27.1.1');
  });

  test('旧版本号首次迁移到新规则时，本月从 1 开始', () => {
    expect(nextVersion('5.1.0', { date: '2026-12-26' })).toBe('26.12.1');
    expect(nextVersion('26.12.1', { date: '2026-12-26' })).toBe('26.12.2');
    expect(nextVersion('26.12.1', { date: '2027-02-03' })).toBe('27.2.1');
  });

  test('本地下一个版本会跳过已发布标签中的构建号', () => {
    expect(nextVersion('26.12.1', { date: '2026-12-26', published: ['v26.12.1'] })).toBe('26.12.2');
    expect(nextVersion('26.12.1', { date: '2026-12-26', published: ['v26.12.1', 'v26.12.4'] })).toBe('26.12.5');
    // 上个月的标签不影响本月
    expect(nextVersion('26.12.9', { date: '2027-01-02', published: ['v26.12.9', 'v26.12.15'] })).toBe('27.1.1');
  });

  test('拒绝生成早于当前版本月份的版本号', () => {
    expect(() => nextVersion('27.1.1', { date: '2026-12-26' })).toThrow(/晚于目标发布月份/);
    expect(() => ciNextVersion('27.2.1', { date: '2026-12-26' })).toThrow(/晚于目标发布月份/);
  });

  test('CI 版本：未打标签的当前版本是本月第一次构建的候选', () => {
    const dec = '2026-12-26';
    const jan = '2027-01-05';
    expect(ciNextVersion('26.12.1', { date: dec, published: [] })).toBe('26.12.1');
    expect(ciNextVersion('26.12.1', { date: dec, published: ['v26.11.9'] })).toBe('26.12.1');
    expect(ciNextVersion('26.12.1', { date: dec, published: ['v26.12.1'] })).toBe('26.12.2');
    expect(ciNextVersion('26.12.1', { date: dec, published: ['v26.12.1', 'v26.12.4'] })).toBe('26.12.5');
    // 当前 package 仍停留在 26.12.1，但本月已发布过 → 下个版本继续递增
    expect(ciNextVersion('26.12.1', { date: dec, published: ['v26.12.1', 'v26.12.2'] })).toBe('26.12.3');
    expect(ciNextVersion('26.12.1', { date: jan, published: ['v26.12.1', 'v26.12.2'] })).toBe('27.1.1');
    expect(ciNextVersion('27.1.1', { date: jan, published: [] })).toBe('27.1.1');
    // 旧版 package（5.x）在规则生效后发版
    expect(ciNextVersion('5.1.0', { date: dec, published: [] })).toBe('26.12.1');
  });

  test('仓库的 package.json 与 package-lock.json 版本一致且符合新规则', () => {
    const root = path.resolve(__dirname, '..', '..');
    expect(checkRepo(root)).toEqual([]);
    expect(isValidVersion(JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version)).toBe(true);
  });

  test('CI 落盘：本月未发布不跳号，发布过按标签递增，跨月归 1', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'starup-version-ci-'));
    const write = (version: string) => {
      fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'demo', version }, null, 2));
      fs.writeFileSync(
        path.join(dir, 'package-lock.json'),
        JSON.stringify({ name: 'demo', version, packages: { '': { version } } }, null, 2)
      );
    };
    const readVersion = (file: string) => JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8')).version;
    try {
      write('26.12.1');
      expect(ciApplyVersion(dir, { date: '2026-12-26', published: [] })).toEqual({
        previous: '26.12.1',
        version: '26.12.1',
        changed: false,
      });
      expect(readVersion('package.json')).toBe('26.12.1');

      expect(ciApplyVersion(dir, { date: '2026-12-27', published: ['v26.12.1'] })).toEqual({
        previous: '26.12.1',
        version: '26.12.2',
        changed: true,
      });
      expect(readVersion('package.json')).toBe('26.12.2');
      expect(readVersion('package-lock.json')).toBe('26.12.2');
      expect(checkRepo(dir)).toEqual([]);

      expect(ciApplyVersion(dir, { date: '2027-01-01', published: ['v26.12.1', 'v26.12.2'] })).toMatchObject({
        version: '27.1.1',
        changed: true,
      });
      expect(readVersion('package.json')).toBe('27.1.1');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('checkRepo 能发现格式错误与锁文件版本不一致', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'starup-version-'));
    try {
      fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'demo', version: '5.1.0' }));
      fs.writeFileSync(path.join(dir, 'package-lock.json'), JSON.stringify({ version: '26.12.1', packages: { '': { version: '26.12.1' } } }));
      const errors = checkRepo(dir);
      expect(errors.join('\n')).toMatch(/package\.json/);
      expect(errors.join('\n')).toMatch(/不一致/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
