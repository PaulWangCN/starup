import { assessToolCall, classifyCommand, hasWriteRedirect, DEFAULT_AUTONOMY_POLICY } from '../policy';

describe('classifyCommand：变更/凭据/网络/观察类命令分类', () => {
  const cases: Array<[string, string]> = [
    // 写重定向与写入命令
    ['echo x > a.ts', 'write'],
    ['echo x >> a.ts', 'write'],
    ['git log --oneline > log.txt', 'write'],
    ['tee out.txt', 'write'],
    ['cat a.txt | tee b.txt', 'write'],
    ['sed -i s/a/b/ a.ts', 'write'],
    ['Set-Content a.ts "x"', 'write'],
    ['Out-File -FilePath a.ts', 'write'],
    ['touch tmp.txt', 'write'],
    ['cp a.ts b.ts', 'write'],
    ['git commit -m x', 'write'],
    ['git checkout main', 'write'],
    ['git add a.ts', 'write'],
    ['git stash', 'write'],
    ['prettier --write src', 'write'],
    ['node -e "require(\'fs\').writeFileSync(\'a.ts\',\'x\')"', 'write'],
    ['powershell -Command "Set-Content a.ts x"', 'write'],
    // 删除类
    ['rm a.ts', 'delete'],
    ['rm -rf dist', 'delete'],
    ['Remove-Item a.ts', 'delete'],
    ['git rm a.ts', 'delete'],
    ['git reset --hard', 'delete'],
    ['git clean -fd', 'delete'],
    // 网络/安装
    ['git fetch origin', 'network'],
    ['git pull', 'network'],
    ['npm install', 'network'],
    ['npm ci', 'network'],
    ['yarn add lodash', 'network'],
    // 凭据
    ['git credential fill', 'secrets'],
    ['gh auth token', 'secrets'],
    ['printenv', 'secrets'],
    // 观察/查询类保持 exec
    ['node -v', 'exec'],
    ['npm ls --depth=0', 'exec'],
    ['npm run build', 'exec'],
    ['git status --short', 'exec'],
    ['git log --oneline -5', 'exec'],
    ['git show origin/master:desktop/main.ts', 'exec'],
    ['git diff --stat', 'exec'],
    ['gh run list --limit 5 --json databaseId,conclusion', 'exec'],
    ['ls -la', 'exec'],
    ['cat package.json', 'exec'],
  ];

  test.each(cases)('%s → %s', (cmd, category) => {
    expect(classifyCommand(cmd).category).toBe(category);
  });
});

describe('hasWriteRedirect：只识别真正写文件的输出重定向', () => {
  test.each([
    ['echo hi > out.txt', true],
    ['echo hi >> out.txt', true],
    ['ls >> log.txt', true],
    ['echo hi 2>&1', false],
    ['cmd >&2', false],
    ['ls > /dev/null', false],
    ['dir > NUL', false],
    ['node -e "console.log(1)" 2>&1', false],
    ['git log --format="%h -> %s"', false],
  ] as Array<[string, boolean]>)('%s → %s', (cmd, expected) => {
    expect(hasWriteRedirect(cmd)).toBe(expected);
  });
});

describe('assessToolCall：咨询轮受控命令门禁（consultExec）', () => {
  const policy = { ...DEFAULT_AUTONOMY_POLICY, exec: 'auto' as const };

  test('变更类命令硬拒绝并引导 start_task', () => {
    const a = assessToolCall('bash', { command: 'echo x > a.ts' }, 'chat', policy, { consultExec: true });
    expect(a.effect).toBe('deny');
    expect(a.hardDeny).toContain('start_task');
    expect(a.hardDeny).toContain('咨询轮');
    expect(a.category).toBe('write');
  });

  test.each([
    'git commit -m x',
    'npm install',
    'rm a.ts',
    'git credential fill',
    'git fetch origin',
    'powershell -Command "Get-ChildItem"',
  ])('写/删/发布/凭据/网络类命令硬拒绝：%s', (cmd) => {
    const a = assessToolCall('bash', { command: cmd }, 'chat', policy, { consultExec: true });
    expect(a.effect).toBe('deny');
    expect(a.hardDeny).toBeTruthy();
    expect(a.hardDeny).toContain('start_task');
  });

  test.each(['git status --short', 'node -v', 'npm ls --depth=0', 'gh run list --limit 5'])(
    '观察类命令强制逐条审批（即使 exec=auto）：%s',
    (cmd) => {
      const a = assessToolCall('bash', { command: cmd }, 'chat', policy, { consultExec: true });
      expect(a.category).toBe('exec');
      expect(a.effect).toBe('ask');
      expect(a.hardDeny).toBeUndefined();
      expect(a.actionKey).toBe('exec:command');
    }
  );

  test('exec=deny 时观察类命令 deny；未开启 consultExec 时保持原策略', () => {
    const denied = assessToolCall('bash', { command: 'node -v' }, 'chat', { ...policy, exec: 'deny' }, { consultExec: true });
    expect(denied.effect).toBe('deny');
    const normal = assessToolCall('bash', { command: 'node -v' }, 'chat', policy);
    expect(normal.effect).toBe('auto');
    const taskWrite = assessToolCall('bash', { command: 'echo x > a.ts' }, 'step', policy);
    expect(taskWrite.effect).toBe('auto');
    expect(taskWrite.category).toBe('write');
  });
});
