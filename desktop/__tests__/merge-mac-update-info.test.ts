const { mergeMacUpdateInfo } = require('../../scripts/merge-mac-update-info.cjs');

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
