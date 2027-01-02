/**
 * Windows `$null` 空重定向归一测试：
 * 1) 纯函数 normalizeNullRedirects：常见重定向写法归一为 cmd 空设备 `nul`，不误伤比较/参数/fd 复制/引号内文本；
 * 2) 真实执行（仅 win32）：runControlledExec 本地后端执行 `> $null` / `2>$null` 后 cwd 不留下 `$null` 文件；
 * 3) 兜底清理：绕过归一仍生成 `$null` 文件时会被删除，执行前已存在的同名文件不动；
 * 4) 审计仍记录模型原始命令（未归一文本）。
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { DEFAULT_DOCKER_IMAGE, normalizeNullRedirects, runControlledExec } from '../sandbox';
import { executeBuiltinTool } from '../tools';

const IS_WIN = process.platform === 'win32';
const itWin = IS_WIN ? it : it.skip;

jest.setTimeout(60000);

const tmpDirs: string[] = [];

function mkTmp(prefix = 'starup-null-redirect-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function artifact(dir: string): string {
  return path.join(dir, '$null');
}

afterAll(() => {
  for (const dir of tmpDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

// ------------------------------------------------------------------ 纯函数

describe('normalizeNullRedirects：重定向目标 $null → nul', () => {
  it.each([
    ['echo hi > $null', 'echo hi >nul'],
    ['echo hi >$null', 'echo hi >nul'],
    ['cmd 2>$null', 'cmd 2>nul'],
    ['cmd 2> $null', 'cmd 2>nul'],
    ['cmd 1>$null', 'cmd 1>nul'],
    ['cmd >> $null', 'cmd >>nul'],
    ['cmd >>$null', 'cmd >>nul'],
    ['cmd 2>>$null', 'cmd 2>>nul'],
    ['cmd *>$null', 'cmd *>nul'],
    ['cmd > $null 2>&1', 'cmd >nul 2>&1'],
    ['cmd 2>$null&&echo ok', 'cmd 2>nul&&echo ok'],
    ['cmd > $null; echo ok', 'cmd >nul; echo ok'],
    ['cmd 2>$NULL', 'cmd 2>nul'],
    ['cmd 2>  $null', 'cmd 2>nul'],
  ])('%s → %s', (input, expected) => {
    expect(normalizeNullRedirects(input)).toBe(expected);
  });

  it.each([
    // 比较 / 作为参数：没有重定向前缀，不动
    ['if (x -eq $null) { echo 1 }', 'if (x -eq $null) { echo 1 }'],
    ['echo $null', 'echo $null'],
    ['cmd 2>&1', 'cmd 2>&1'],
    ['cmd >&2', 'cmd >&2'],
    ['cmd 2>&1 | findstr $null', 'cmd 2>&1 | findstr $null'],
    // 双引号内的文本在 cmd 中不参与重定向解析，不动
    ['echo "> $null"', 'echo "> $null"'],
    ['node -e "console.log(1 > $null)"', 'node -e "console.log(1 > $null)"'],
    ['powershell -Command "Get-ChildItem > $null"', 'powershell -Command "Get-ChildItem > $null"'],
    // 目标不是独立的 `$null` 变量，不动
    ['cmd > $null.txt', 'cmd > $null.txt'],
    ['cmd > $nullvalue', 'cmd > $nullvalue'],
    ['cmd > $null_x', 'cmd > $null_x'],
  ])('不误伤：%s', (input, expected) => {
    expect(normalizeNullRedirects(input)).toBe(expected);
  });

  it('空命令与不含 $null 的命令原样返回', () => {
    expect(normalizeNullRedirects('')).toBe('');
    expect(normalizeNullRedirects('echo hi > out.txt')).toBe('echo hi > out.txt');
  });

  it('多个重定向同时归一', () => {
    expect(normalizeNullRedirects('cmd > $null 2>$null')).toBe('cmd >nul 2>nul');
  });
});

// ------------------------------------------------------------------ 真实执行（仅 win32）

describe('Windows 本地执行：不生成 $null 文件', () => {
  itWin('runControlledExec 执行 `echo hi > $null` 后 cwd 不出现 $null 文件', async () => {
    const dir = mkTmp();
    const res = await runControlledExec({
      command: 'echo hi > $null',
      cwd: dir,
      timeoutMs: 15000,
      policy: { backend: 'local' },
    });
    expect(res.success).toBe(true);
    expect(res.metadata.backend).toBe('local');
    expect(fs.existsSync(artifact(dir))).toBe(false);
  });

  itWin('runControlledExec 执行 `node -e "..." 2>$null`：stderr 被丢弃且不生成 $null 文件', async () => {
    const dir = mkTmp();
    const res = await runControlledExec({
      command: 'node -e "console.error(\'boom\'); process.exit(3)" 2>$null',
      cwd: dir,
      timeoutMs: 30000,
      policy: { backend: 'local' },
    });
    expect(res.success).toBe(false);
    expect(res.metadata.exitCode).toBe(3);
    expect(String(res.stderr || '')).toBe('');
    expect(fs.existsSync(artifact(dir))).toBe(false);
  });

  itWin('兜底清理：命令绕过归一生成 $null 文件时，执行后仍被删除', async () => {
    const dir = mkTmp();
    // `$null` 在双引号内不归一，node 会真的写出名为 `$null` 的文件，再由兜底清理删掉。
    const res = await runControlledExec({
      command: 'node -e "require(\'fs\').writeFileSync(\'$null\', \'x\')"',
      cwd: dir,
      timeoutMs: 30000,
      policy: { backend: 'local' },
    });
    expect(res.success).toBe(true);
    expect(fs.existsSync(artifact(dir))).toBe(false);
  });

  itWin('兜底清理：执行前已存在的 $null 文件不会被删除', async () => {
    const dir = mkTmp();
    fs.writeFileSync(artifact(dir), 'keep', 'utf8');
    const res = await runControlledExec({
      command: 'node -e "require(\'fs\').writeFileSync(\'$null\', \'overwritten\')"',
      cwd: dir,
      timeoutMs: 30000,
      policy: { backend: 'local' },
    });
    expect(res.success).toBe(true);
    expect(fs.existsSync(artifact(dir))).toBe(true);
  });

  itWin('审计记录原始命令（未归一文本），执行后不生成 $null 文件', async () => {
    const dir = mkTmp();
    const events: any[] = [];
    const original = 'echo hi > $null';
    const res = await executeBuiltinTool(
      'bash',
      { command: original, timeoutMs: 15000 },
      {
        cwd: dir,
        signal: new AbortController().signal,
        exec: {
          policy: { backend: 'local', dockerImage: DEFAULT_DOCKER_IMAGE, envPassthrough: [] },
          onAudit: (e: any) => events.push(e),
        },
      } as any
    );
    expect(res.success).toBe(true);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ command: original, backend: 'local', exitCode: 0, timedOut: false });
    expect(fs.existsSync(artifact(dir))).toBe(false);
  });
});
