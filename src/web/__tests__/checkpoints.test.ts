import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { saveWorktreeSnapshot, restoreWorktreeSnapshot, currentBranchName } from '../checkpoints';

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
};

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, env: GIT_ENV, encoding: 'utf8' }).trim();
}

describe('工作区检查点快照与回滚', () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'starup-ckpt-test-'));
    git(dir, 'init', '-b', 'feature/checkpoint');
    git(dir, 'config', 'core.autocrlf', 'false');
    fs.writeFileSync(path.join(dir, '.gitignore'), 'ignored.log\n');
    fs.writeFileSync(path.join(dir, 'a.txt'), 'v1\n');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-m', 'init');
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  test('快照包含未跟踪的非忽略文件，不改动 HEAD 和分支，回滚恢复文件并删除快照后新增文件', async () => {
    fs.writeFileSync(path.join(dir, 'a.txt'), 'v2\n');
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'new.ts'), 'export const one = 1;\n');
    fs.writeFileSync(path.join(dir, 'ignored.log'), 'should stay\n');
    const headBefore = git(dir, 'rev-parse', 'HEAD');
    const snap = await saveWorktreeSnapshot(dir, 'task-1', 'cp-1', 'checkpoint');
    expect(snap.files.sort()).toEqual(['a.txt', 'src/new.ts']);
    expect(snap.branch).toBe('feature/checkpoint');
    expect(snap.insertions + snap.deletions).toBeGreaterThan(0);
    expect(git(dir, 'rev-parse', 'HEAD')).toBe(headBefore);
    expect(await currentBranchName(dir)).toBe('feature/checkpoint');
    expect(git(dir, 'rev-parse', 'refs/starup/checkpoints/task-1/cp-1')).toBe(snap.commit);
    // 快照不把当前 HEAD 推进到快照提交
    expect(git(dir, 'rev-parse', 'HEAD')).not.toBe(snap.commit);

    // 继续修改：新增文件、改已有文件、删除快照中已存在的未跟踪文件
    fs.writeFileSync(path.join(dir, 'src', 'new.ts'), 'export const one = 2;\n');
    fs.writeFileSync(path.join(dir, 'src', 'later.ts'), 'export const later = true;\n');
    fs.writeFileSync(path.join(dir, 'a.txt'), 'v3\n');
    fs.writeFileSync(path.join(dir, 'ignored.log'), 'changed ignored\n');

    const restored = await restoreWorktreeSnapshot(dir, snap.commit);
    expect(restored.commit).toBe(snap.commit);
    expect(restored.removed).toEqual(['src/later.ts']);
    expect(fs.existsSync(path.join(dir, 'src', 'later.ts'))).toBe(false);
    expect(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8')).toBe('v2\n');
    expect(fs.readFileSync(path.join(dir, 'src', 'new.ts'), 'utf8')).toBe('export const one = 1;\n');
    expect(fs.readFileSync(path.join(dir, 'ignored.log'), 'utf8')).toBe('changed ignored\n');
    expect(git(dir, 'rev-parse', 'HEAD')).toBe(headBefore);
    expect(await currentBranchName(dir)).toBe('feature/checkpoint');
    expect(git(dir, 'status', '--porcelain')).toContain('src/new.ts');
  });

  test('回滚后快照之外删除的文件会被还原，空仓库也能创建检查点', async () => {
    const snap = await saveWorktreeSnapshot(dir, 'task-2', 'cp-a', 'manual');
    fs.rmSync(path.join(dir, 'a.txt'));
    fs.rmSync(path.join(dir, '.gitignore'));
    await restoreWorktreeSnapshot(dir, snap.commit);
    expect(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8')).toBe('v1\n');
    expect(fs.existsSync(path.join(dir, '.gitignore'))).toBe(true);

    const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'starup-ckpt-empty-'));
    try {
      git(empty, 'init', '-b', 'main');
      git(empty, 'config', 'core.autocrlf', 'false');
      fs.writeFileSync(path.join(empty, 'hello.txt'), 'hello\n');
      const emptySnap = await saveWorktreeSnapshot(empty, 'task-3', 'cp-0', 'empty repo');
      expect(emptySnap.base).toBeNull();
      expect(emptySnap.files).toEqual(['hello.txt']);
      fs.writeFileSync(path.join(empty, 'later.txt'), 'later\n');
      await restoreWorktreeSnapshot(empty, emptySnap.commit);
      expect(fs.existsSync(path.join(empty, 'later.txt'))).toBe(false);
      expect(fs.readFileSync(path.join(empty, 'hello.txt'), 'utf8')).toBe('hello\n');
      if (fs.existsSync(path.join(empty, '.git'))) fs.rmSync(path.join(empty, '.git'), { recursive: true, force: true });
    } finally {
      fs.rmSync(empty, { recursive: true, force: true, maxRetries: 5 });
    }
  });
});
