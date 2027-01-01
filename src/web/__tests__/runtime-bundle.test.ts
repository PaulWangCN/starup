/**
 * 版本化 runtime 快照目录测试：materializeRuntimeBundle 的复制内容、manifest、幂等、
 * 半成品恢复、旧版本替换、失败清理与注入 fs 故障路径。
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  DEFAULT_RUNTIME_BUNDLE_FS,
  isAsarArchivePath,
  isRuntimeBundleReady,
  materializeRuntimeBundle,
  readRuntimeBundleManifest,
  runtimeVersionDir,
  runtimeVersionsDir,
} from '../runtimeBundle';

let tmpBase = '';

beforeAll(() => {
  tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'starup-runtime-bundle-'));
});

afterAll(() => {
  try {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
});

let seq = 0;
function makeSource(opts: { webDist?: boolean } = {}): string {
  seq += 1;
  const root = path.join(tmpBase, `src-${seq}`);
  fs.mkdirSync(path.join(root, 'dist', 'web'), { recursive: true });
  fs.writeFileSync(path.join(root, 'dist', 'web', 'server.js'), '// server\n', 'utf8');
  fs.writeFileSync(path.join(root, 'dist', 'web', 'runtimeMain.js'), '// runtimeMain\n', 'utf8');
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'starup', version: '27.1.3' }), 'utf8');
  if (opts.webDist !== false) {
    fs.mkdirSync(path.join(root, 'web', 'dist'), { recursive: true });
    fs.writeFileSync(path.join(root, 'web', 'dist', 'index.html'), '<!doctype html>', 'utf8');
  }
  return root;
}

function makeDataDir(name: string): string {
  seq += 1;
  const dir = path.join(tmpBase, `${name}-${seq}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

describe('runtimeBundle 版本快照', () => {
  test('materialize 复制 dist / web/dist / package.json 并写 manifest，目录布局符合预期', () => {
    const dataDir = makeDataDir('basic');
    const sourceRoot = makeSource();
    const res = materializeRuntimeBundle({ dataDir, version: '27.1.3', sourceRoot, now: () => 111 });
    expect(res.created).toBe(true);
    expect(res.dir).toBe(runtimeVersionDir(dataDir, '27.1.3'));
    expect(res.manifest).toEqual({ version: '27.1.3', createdAt: 111 });
    expect(fs.existsSync(path.join(res.dir, 'dist', 'web', 'runtimeMain.js'))).toBe(true);
    expect(fs.existsSync(path.join(res.dir, 'web', 'dist', 'index.html'))).toBe(true);
    expect(JSON.parse(fs.readFileSync(path.join(res.dir, 'package.json'), 'utf8')).version).toBe('27.1.3');
    expect(JSON.parse(fs.readFileSync(path.join(res.dir, 'manifest.json'), 'utf8'))).toEqual({
      version: '27.1.3',
      createdAt: 111,
    });
    expect(isRuntimeBundleReady(dataDir, '27.1.3')).toBe(true);
    expect(readRuntimeBundleManifest(dataDir, '27.1.3')).toEqual({ version: '27.1.3', createdAt: 111 });
    // 没有遗留临时目录
    expect(fs.readdirSync(runtimeVersionsDir(dataDir))).toEqual(['27.1.3']);
  });

  test('幂等：已就绪再次 materialize 直接返回 created:false 且不覆盖已写入内容', () => {
    const dataDir = makeDataDir('idem');
    const sourceRoot = makeSource();
    const first = materializeRuntimeBundle({ dataDir, version: '27.1.3', sourceRoot, now: () => 100 });
    fs.writeFileSync(path.join(first.dir, 'dist', 'marker.txt'), 'keep-me', 'utf8');
    const second = materializeRuntimeBundle({ dataDir, version: '27.1.3', sourceRoot, now: () => 999 });
    expect(second.created).toBe(false);
    expect(second.manifest).toEqual(first.manifest);
    expect(fs.readFileSync(path.join(second.dir, 'dist', 'marker.txt'), 'utf8')).toBe('keep-me');
  });

  test('半成品恢复：目标目录残缺时重新固化并替换为完整快照', () => {
    const dataDir = makeDataDir('half');
    const sourceRoot = makeSource();
    const target = runtimeVersionDir(dataDir, '27.2.0');
    // 模拟上次中断留下的半成品：有目录与残留文件，但没有 manifest/dist
    fs.mkdirSync(path.join(target, 'dist'), { recursive: true });
    fs.writeFileSync(path.join(target, 'dist', 'stale.txt'), 'old', 'utf8');
    expect(isRuntimeBundleReady(dataDir, '27.2.0')).toBe(false);

    const res = materializeRuntimeBundle({ dataDir, version: '27.2.0', sourceRoot, now: () => 5 });
    expect(res.created).toBe(true);
    expect(isRuntimeBundleReady(dataDir, '27.2.0')).toBe(true);
    expect(fs.existsSync(path.join(res.dir, 'dist', 'stale.txt'))).toBe(false);
    expect(fs.existsSync(path.join(res.dir, 'dist', 'web', 'server.js'))).toBe(true);
  });

  test('manifest 版本不一致（同目录残留旧版本）时重建', () => {
    const dataDir = makeDataDir('mismatch');
    const sourceRoot = makeSource();
    const target = runtimeVersionDir(dataDir, '27.1.3');
    fs.mkdirSync(path.join(target, 'dist'), { recursive: true });
    fs.writeFileSync(path.join(target, 'dist', 'old.js'), 'old', 'utf8');
    fs.writeFileSync(path.join(target, 'package.json'), '{}', 'utf8');
    fs.writeFileSync(path.join(target, 'manifest.json'), JSON.stringify({ version: '1.0.0', createdAt: 1 }), 'utf8');
    expect(isRuntimeBundleReady(dataDir, '27.1.3')).toBe(false);
    const res = materializeRuntimeBundle({ dataDir, version: '27.1.3', sourceRoot, now: () => 7 });
    expect(res.created).toBe(true);
    expect(res.manifest.version).toBe('27.1.3');
    expect(fs.existsSync(path.join(res.dir, 'dist', 'old.js'))).toBe(false);
  });

  test('源目录没有 web/dist 也能就绪；不同版本互不覆盖', () => {
    const dataDir = makeDataDir('multi');
    const a = materializeRuntimeBundle({ dataDir, version: '27.1.3', sourceRoot: makeSource({ webDist: false }) });
    const b = materializeRuntimeBundle({ dataDir, version: '27.2.0', sourceRoot: makeSource() });
    expect(a.dir).not.toBe(b.dir);
    expect(isRuntimeBundleReady(dataDir, '27.1.3')).toBe(true);
    expect(isRuntimeBundleReady(dataDir, '27.2.0')).toBe(true);
    expect(fs.existsSync(path.join(a.dir, 'web', 'dist'))).toBe(false);
    expect(fs.readdirSync(runtimeVersionsDir(dataDir)).sort()).toEqual(['27.1.3', '27.2.0']);
  });

  test('源目录缺少 dist 或 package.json 时报错且不留下目标目录', () => {
    const dataDir = makeDataDir('missing');
    const noDist = path.join(tmpBase, 'src-nodist');
    fs.mkdirSync(noDist, { recursive: true });
    fs.writeFileSync(path.join(noDist, 'package.json'), '{}', 'utf8');
    expect(() => materializeRuntimeBundle({ dataDir, version: '27.1.3', sourceRoot: noDist })).toThrow(/dist/);
    expect(fs.existsSync(runtimeVersionDir(dataDir, '27.1.3'))).toBe(false);

    const noPkg = path.join(tmpBase, 'src-nopkg');
    fs.mkdirSync(path.join(noPkg, 'dist'), { recursive: true });
    expect(() => materializeRuntimeBundle({ dataDir, version: '27.1.3', sourceRoot: noPkg })).toThrow(/package\.json/);
  });

  test('复制中途失败：清掉临时目录并抛错，目标不存在；重试可成功', () => {
    const dataDir = makeDataDir('fail');
    const sourceRoot = makeSource();
    let failOnce = true;
    const flakyFs = {
      ...DEFAULT_RUNTIME_BUNDLE_FS,
      cpSync: (src: string, dest: string, options?: { recursive?: boolean; force?: boolean }) => {
        if (failOnce && String(src).endsWith(`${path.sep}dist`)) {
          failOnce = false;
          // 写出部分内容后模拟中断
          fs.mkdirSync(dest, { recursive: true });
          fs.writeFileSync(path.join(dest, 'partial.txt'), 'x', 'utf8');
          throw new Error('模拟复制失败');
        }
        DEFAULT_RUNTIME_BUNDLE_FS.cpSync(src, dest, options);
      },
    };
    expect(() => materializeRuntimeBundle({ dataDir, version: '27.1.3', sourceRoot, fs: flakyFs })).toThrow(/模拟复制失败/);
    expect(fs.existsSync(runtimeVersionDir(dataDir, '27.1.3'))).toBe(false);
    const leftovers = fs.existsSync(runtimeVersionsDir(dataDir)) ? fs.readdirSync(runtimeVersionsDir(dataDir)) : [];
    expect(leftovers).toEqual([]);

    const retry = materializeRuntimeBundle({ dataDir, version: '27.1.3', sourceRoot, fs: flakyFs });
    expect(retry.created).toBe(true);
    expect(isRuntimeBundleReady(dataDir, '27.1.3')).toBe(true);
  });

  test('非法版本号被拒绝（防止目录穿越）', () => {
    const dataDir = makeDataDir('badver');
    const sourceRoot = makeSource();
    for (const bad of ['', '../evil', 'a/b', '..', 'v 1']) {
      expect(() => runtimeVersionDir(dataDir, bad)).toThrow(/非法的 runtime 版本号/);
      expect(() => materializeRuntimeBundle({ dataDir, version: bad, sourceRoot })).toThrow(/非法的 runtime 版本号/);
      expect(isRuntimeBundleReady(dataDir, bad)).toBe(false);
    }
  });

  test('isAsarArchivePath 只识别 asar 归档段', () => {
    expect(isAsarArchivePath(path.join('D:', 'app', 'resources', 'app.asar'))).toBe(true);
    expect(isAsarArchivePath(path.join('D:', 'app', 'resources', 'app.asar', 'dist', 'web'))).toBe(true);
    expect(isAsarArchivePath('/Applications/StarUp.app/Contents/Resources/app.asar/dist')).toBe(true);
    expect(isAsarArchivePath(path.join('D:', 'workspace', 'starup', 'dist'))).toBe(false);
    expect(isAsarArchivePath(path.join('D:', 'workspace', 'asar', 'dist'))).toBe(false);
    expect(isAsarArchivePath(path.join('D:', 'app', 'app.asar.unpacked', 'dist'))).toBe(false);
  });

  test('负向自证钩子：STARUP_RUNTIME_FORCE_CP_SYNC=1 时 asar 路径不再识别（还原 v27.1.4 cpSync 行为）', () => {
    const prev = process.env.STARUP_RUNTIME_FORCE_CP_SYNC;
    try {
      process.env.STARUP_RUNTIME_FORCE_CP_SYNC = '1';
      expect(isAsarArchivePath(path.join('D:', 'app', 'resources', 'app.asar', 'dist'))).toBe(false);
      delete process.env.STARUP_RUNTIME_FORCE_CP_SYNC;
      expect(isAsarArchivePath(path.join('D:', 'app', 'resources', 'app.asar', 'dist'))).toBe(true);
      process.env.STARUP_RUNTIME_FORCE_CP_SYNC = '0';
      expect(isAsarArchivePath(path.join('D:', 'app', 'resources', 'app.asar', 'dist'))).toBe(true);
    } finally {
      if (prev === undefined) delete process.env.STARUP_RUNTIME_FORCE_CP_SYNC;
      else process.env.STARUP_RUNTIME_FORCE_CP_SYNC = prev;
    }
  });

  test('打包态：源在 app.asar 内时不走 cpSync，逐项复制 dist / web/dist / node_modules / package.json', () => {
    const dataDir = makeDataDir('asar');
    const asarRoot = path.join(tmpBase, `resources-${seq}`, 'app.asar');
    fs.mkdirSync(path.join(asarRoot, 'dist', 'web'), { recursive: true });
    fs.writeFileSync(path.join(asarRoot, 'dist', 'web', 'server.js'), '// server\n', 'utf8');
    fs.writeFileSync(path.join(asarRoot, 'dist', 'web', 'runtimeMain.js'), '// runtimeMain\n', 'utf8');
    fs.writeFileSync(path.join(asarRoot, 'package.json'), JSON.stringify({ name: 'starup', version: '27.1.4' }), 'utf8');
    fs.mkdirSync(path.join(asarRoot, 'web', 'dist', 'assets'), { recursive: true });
    fs.writeFileSync(path.join(asarRoot, 'web', 'dist', 'index.html'), '<!doctype html>', 'utf8');
    fs.writeFileSync(path.join(asarRoot, 'web', 'dist', 'assets', 'app.js'), '// app\n', 'utf8');
    fs.mkdirSync(path.join(asarRoot, 'node_modules', 'pkg', 'sub'), { recursive: true });
    fs.writeFileSync(path.join(asarRoot, 'node_modules', 'pkg', 'package.json'), '{"name":"pkg"}', 'utf8');
    fs.writeFileSync(path.join(asarRoot, 'node_modules', 'pkg', 'sub', 'index.js'), 'module.exports = 1;\n', 'utf8');
    expect(isAsarArchivePath(asarRoot)).toBe(true);

    // 模拟 Electron 主进程的 asar fs：cpSync 对 asar 内目录抛 ENOENT，其余 API 正常。
    const asarFs = {
      ...DEFAULT_RUNTIME_BUNDLE_FS,
      cpSync: () => {
        throw new Error(`ENOENT, dist not found in ${asarRoot}`);
      },
    };
    const res = materializeRuntimeBundle({
      dataDir,
      version: '27.1.4',
      sourceRoot: asarRoot,
      fs: asarFs,
      now: () => 42,
    });
    expect(res.created).toBe(true);
    expect(isRuntimeBundleReady(dataDir, '27.1.4')).toBe(true);
    expect(isRuntimeBundleReady(dataDir, '27.1.4', DEFAULT_RUNTIME_BUNDLE_FS, true)).toBe(true);
    expect(fs.readFileSync(path.join(res.dir, 'dist', 'web', 'runtimeMain.js'), 'utf8')).toBe('// runtimeMain\n');
    expect(fs.readFileSync(path.join(res.dir, 'web', 'dist', 'assets', 'app.js'), 'utf8')).toBe('// app\n');
    expect(fs.readFileSync(path.join(res.dir, 'node_modules', 'pkg', 'sub', 'index.js'), 'utf8')).toBe(
      'module.exports = 1;\n'
    );
    expect(JSON.parse(fs.readFileSync(path.join(res.dir, 'package.json'), 'utf8')).version).toBe('27.1.4');
    expect(fs.readdirSync(runtimeVersionsDir(dataDir))).toEqual(['27.1.4']);
  });

  test('打包态复制中途失败：清理临时目录且不留下目标，重试可成功', () => {
    const dataDir = makeDataDir('asar-fail');
    const asarRoot = path.join(tmpBase, `resources-${seq}`, 'app.asar');
    fs.mkdirSync(path.join(asarRoot, 'dist', 'web'), { recursive: true });
    fs.writeFileSync(path.join(asarRoot, 'dist', 'web', 'server.js'), '// server\n', 'utf8');
    fs.writeFileSync(path.join(asarRoot, 'dist', 'web', 'runtimeMain.js'), '// runtimeMain\n', 'utf8');
    fs.writeFileSync(path.join(asarRoot, 'package.json'), '{"version":"27.1.4"}', 'utf8');
    let failOnce = true;
    const flakyAsarFs = {
      ...DEFAULT_RUNTIME_BUNDLE_FS,
      cpSync: () => {
        throw new Error('asar 路径不应调用 cpSync');
      },
      copyFileSync: (src: string, dest: string) => {
        if (failOnce && src.endsWith(`${path.sep}server.js`)) {
          failOnce = false;
          fs.mkdirSync(path.dirname(dest), { recursive: true });
          fs.writeFileSync(dest, 'partial', 'utf8');
          throw new Error('模拟 asar 复制失败');
        }
        fs.copyFileSync(src, dest);
      },
    };
    expect(() =>
      materializeRuntimeBundle({ dataDir, version: '27.1.4', sourceRoot: asarRoot, fs: flakyAsarFs })
    ).toThrow(/模拟 asar 复制失败/);
    expect(fs.existsSync(runtimeVersionDir(dataDir, '27.1.4'))).toBe(false);
    expect(fs.existsSync(runtimeVersionsDir(dataDir)) ? fs.readdirSync(runtimeVersionsDir(dataDir)) : []).toEqual([]);

    const retry = materializeRuntimeBundle({ dataDir, version: '27.1.4', sourceRoot: asarRoot, fs: flakyAsarFs });
    expect(retry.created).toBe(true);
    expect(isRuntimeBundleReady(dataDir, '27.1.4')).toBe(true);
  });
});
