const { mergeMacUpdateInfo } = require('../../scripts/merge-mac-update-info.cjs');
const { buildSingleArchConfig } = require('../../scripts/build-mac-release.cjs');
const fs = require('fs');
const path = require('path');
const yaml = require('js-yaml');

function info(version: string, arch: 'x64' | 'arm64') {
  const zip = `StarUp-${version}-mac-${arch}.zip`;
  const dmg = `StarUp-${version}-mac-${arch}.dmg`;
  return {
    version,
    files: [
      { url: zip, sha512: `${arch}-zip-hash`, size: arch === 'x64' ? 100 : 200 },
      { url: dmg, sha512: `${arch}-dmg-hash`, size: arch === 'x64' ? 300 : 400 },
    ],
    path: zip,
    sha512: `${arch}-zip-hash`,
    releaseDate: arch === 'x64' ? '2026-12-28T00:00:00.000Z' : '2026-12-28T00:01:00.000Z',
  };
}

describe('merge-mac-update-info', () => {
  it('合并双架构清单：先 zip 后 dmg，同类型 x64 在前，path/sha512 指向 x64 zip', () => {
    const merged = mergeMacUpdateInfo(info('26.12.9', 'x64'), info('26.12.9', 'arm64'));
    expect(merged.version).toBe('26.12.9');
    expect(merged.files.map((f: { url: string }) => f.url)).toEqual([
      'StarUp-26.12.9-mac-x64.zip',
      'StarUp-26.12.9-mac-arm64.zip',
      'StarUp-26.12.9-mac-x64.dmg',
      'StarUp-26.12.9-mac-arm64.dmg',
    ]);
    expect(merged.path).toBe('StarUp-26.12.9-mac-x64.zip');
    expect(merged.sha512).toBe('x64-zip-hash');
    expect(merged.releaseDate).toBe('2026-12-28T00:01:00.000Z');
    expect(merged.files[1]).toEqual({ url: 'StarUp-26.12.9-mac-arm64.zip', sha512: 'arm64-zip-hash', size: 200 });
  });

  it('与 electron-builder 原生生成的 26.12.7 清单顺序一致', () => {
    const merged = mergeMacUpdateInfo(info('26.12.7', 'x64'), info('26.12.7', 'arm64'));
    expect(merged.files.map((f: { url: string }) => f.url)).toEqual([
      'StarUp-26.12.7-mac-x64.zip',
      'StarUp-26.12.7-mac-arm64.zip',
      'StarUp-26.12.7-mac-x64.dmg',
      'StarUp-26.12.7-mac-arm64.dmg',
    ]);
  });

  it('拒绝版本不一致的清单', () => {
    expect(() => mergeMacUpdateInfo(info('26.12.9', 'x64'), info('26.12.8', 'arm64'))).toThrow(/版本不一致/);
  });

  it('拒绝缺少任一架构产物或重复条目的清单', () => {
    const missing = info('26.12.9', 'arm64');
    missing.files = missing.files.filter((f) => !f.url.endsWith('.dmg'));
    expect(() => mergeMacUpdateInfo(info('26.12.9', 'x64'), missing)).toThrow(/缺少 arm64 dmg/);

    const duplicated = info('26.12.9', 'arm64');
    duplicated.files = [duplicated.files[0], ...duplicated.files];
    expect(() => mergeMacUpdateInfo(info('26.12.9', 'x64'), duplicated)).toThrow(/重复/);
  });

  it('拒绝空清单', () => {
    expect(() => mergeMacUpdateInfo({ version: '26.12.9', files: [] }, info('26.12.9', 'arm64'))).toThrow(/缺少 files/);
  });
});

describe('build-mac-release 单架构配置', () => {
  const base = yaml.load(fs.readFileSync(path.join(__dirname, '..', '..', 'electron-builder.yml'), 'utf8'));

  it('基础配置保持显式双架构 zip + dmg（防止误改成宿主架构单打）', () => {
    const targets = base.mac.target as Array<{ target: string; arch: string[] }>;
    expect(targets.map((t) => t.target).sort()).toEqual(['dmg', 'zip']);
    for (const target of targets) expect([...target.arch].sort()).toEqual(['arm64', 'x64']);
  });

  it('x64 单架构配置只含 x64，其余打包配置原样保留且不修改入参', () => {
    const config = buildSingleArchConfig(base, 'x64');
    expect(config.mac.target).toEqual([
      { target: 'dmg', arch: ['x64'] },
      { target: 'zip', arch: ['x64'] },
    ]);
    expect(config.appId).toBe(base.appId);
    expect(config.mac.artifactName).toBe(base.mac.artifactName);
    expect(config.dmg.title).toBe(base.dmg.title);
    expect(config.win).toEqual(base.win);
    expect(base.mac.target).toEqual([
      { target: 'dmg', arch: ['x64', 'arm64'] },
      { target: 'zip', arch: ['x64', 'arm64'] },
    ]);
  });

  it('arm64 单架构配置只含 arm64', () => {
    const config = buildSingleArchConfig(base, 'arm64');
    expect(config.mac.target).toEqual([
      { target: 'dmg', arch: ['arm64'] },
      { target: 'zip', arch: ['arm64'] },
    ]);
  });

  it('拒绝未知架构', () => {
    expect(() => buildSingleArchConfig(base, 'ia32')).toThrow(/不支持的 macOS 架构/);
  });
});
