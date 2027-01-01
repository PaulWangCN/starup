import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  ensureRuntimeEngine,
  isRuntimeEngineExecutable,
  isRuntimeEngineReady,
  runtimeEngineKey,
} from '../runtimeEngine';

const dirs: string[] = [];

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `starup-engine-${prefix}-`));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length) {
    try {
      fs.rmSync(dirs.pop()!, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

function makeInstallDir(): string {
  const dir = tempDir('install');
  fs.writeFileSync(path.join(dir, 'StarUp.exe'), 'exe-bytes');
  fs.writeFileSync(path.join(dir, 'icudtl.dat'), 'icu');
  fs.writeFileSync(path.join(dir, 'v8_context_snapshot.bin'), 'snap');
  fs.mkdirSync(path.join(dir, 'locales'));
  fs.writeFileSync(path.join(dir, 'locales', 'zh-CN.pak'), 'pak');
  fs.mkdirSync(path.join(dir, 'resources'));
  fs.writeFileSync(path.join(dir, 'resources', 'app.asar'), 'asar-bytes');
  return dir;
}

describe('runtimeEngine.ensureRuntimeEngine', () => {
  test('复制引擎到安装目录之外（排除 resources / *.asar）并写 manifest', () => {
    const sourceDir = makeInstallDir();
    const engineRoot = path.join(tempDir('root'), 'runtimes', 'engine');
    const engineKey = 'electron-43.10.1';

    const res = ensureRuntimeEngine({ sourceDir, engineRoot, engineKey, executableName: 'StarUp.exe' });
    expect(res.created).toBe(true);
    expect(res.dir).toBe(path.join(engineRoot, engineKey));
    // 副本可执行文件改名：安装器按映像名结束安装目录那份 StarUp.exe 时不会误杀副本进程。
    expect(res.executablePath).toBe(path.join(engineRoot, engineKey, 'starup-runtime.exe'));
    expect(fs.existsSync(path.join(res.dir, 'StarUp.exe'))).toBe(false);
    expect(fs.readFileSync(res.executablePath, 'utf8')).toBe('exe-bytes');
    expect(fs.existsSync(path.join(res.dir, 'icudtl.dat'))).toBe(true);
    expect(fs.existsSync(path.join(res.dir, 'locales', 'zh-CN.pak'))).toBe(true);
    expect(fs.existsSync(path.join(res.dir, 'resources'))).toBe(false);
    expect(fs.existsSync(path.join(res.dir, 'app.asar'))).toBe(false);
    expect(isRuntimeEngineReady(engineRoot, engineKey, 'StarUp.exe')).toBe(true);

    // 幂等：再次调用直接复用
    const again = ensureRuntimeEngine({ sourceDir, engineRoot, engineKey, executableName: 'StarUp.exe' });
    expect(again.created).toBe(false);
    expect(again.executablePath).toBe(res.executablePath);
  });

  test('安装目录缺少可执行文件时报错，留下可读提示', () => {
    const sourceDir = tempDir('empty');
    const engineRoot = path.join(tempDir('root2'), 'engine');
    expect(() =>
      ensureRuntimeEngine({ sourceDir, engineRoot, engineKey: 'electron-43.10.1', executableName: 'StarUp.exe' })
    ).toThrow(/缺少可执行文件/);
  });

  test('非法 engineKey / 可执行文件名被拒绝（防止目录穿越）', () => {
    const sourceDir = makeInstallDir();
    const engineRoot = tempDir('root3');
    expect(() =>
      ensureRuntimeEngine({ sourceDir, engineRoot, engineKey: '../evil', executableName: 'StarUp.exe' })
    ).toThrow(/非法的 runtime 引擎键/);
    expect(() =>
      ensureRuntimeEngine({ sourceDir, engineRoot, engineKey: 'electron-43.10.1', executableName: '../StarUp.exe' })
    ).toThrow(/非法的 runtime 可执行文件名/);
  });

  test('runtimeEngineKey 用 electron 版本生成稳定键', () => {
    expect(runtimeEngineKey('43.10.1')).toBe('electron-43.10.1');
  });

  test('isRuntimeEngineExecutable：只有引擎副本目录内的可执行文件才算隔离', () => {
    const engineRoot = path.join(tempDir('root4'), 'runtimes', 'engine');
    expect(isRuntimeEngineExecutable(path.join(engineRoot, 'electron-43.10.1', 'starup-runtime.exe'), engineRoot)).toBe(
      true
    );
    // 安装目录 / 开发态 node / 同前缀但不在目录内 / 空值 都不算
    expect(isRuntimeEngineExecutable('C:/Program Files/StarUp/StarUp.exe', engineRoot)).toBe(false);
    expect(isRuntimeEngineExecutable(path.join(engineRoot, '..', 'x', 'starup-runtime.exe'), engineRoot)).toBe(false);
    expect(isRuntimeEngineExecutable(`${engineRoot}-evil${path.sep}starup-runtime.exe`, engineRoot)).toBe(false);
    expect(isRuntimeEngineExecutable(undefined, engineRoot)).toBe(false);
  });
});
