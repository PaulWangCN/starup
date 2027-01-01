/**
 * 交付回执（Delivery Receipt）测试（不访问外网、不调用真实大模型）。
 * 覆盖：命令规范化 / 自动探测 / 环境清洗 / 输出截断 / JUnit 导出等纯函数；
 *       临时 git 仓库上的 verified / failed / inconclusive / dirty / worktree 清理 / 超时；
 *       payload_hash 校验与篡改检测；Store 读写；HTTP API 生成/查询/校验/导出/参数校验。
 */
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { createHash } from 'crypto';
import { execFileSync } from 'child_process';
import { WebStore } from '../store';
import { McpManager } from '../mcp';
import { WebRunner } from '../runner';
import { createWebApp } from '../app';
import {
  DEFAULT_RECEIPT_TIMEOUT_MS,
  RECEIPT_OUTPUT_TAIL,
  buildReceiptEnv,
  computeReceiptPayloadHash,
  detectReceiptCommands,
  generateDeliveryReceipt,
  maybeGenerateTaskReceipt,
  normalizeReceiptCommands,
  receiptToJson,
  receiptToJunit,
  runShellCommand,
  tailReceiptOutput,
  verifyDeliveryReceipt,
  type ReceiptDeps,
} from '../receipt';
import type { DeliveryReceipt, ReceiptCheck } from '../types';

jest.setTimeout(120000);

let tmpBase = '';
let dataDir = '';
let repoAuto = '';
let repoFail = '';
let repoDirty = '';
let repoApi = '';
let repoEmpty = '';
let plainDir = '';
let pkgNoGitDir = '';
let store: WebStore;
let mcp: McpManager;
let runner: WebRunner;
let server: http.Server;
let port = 0;
let base = '';
let apiTaskId = '';
let apiWorkspaceId = '';
const ORIGINAL_DEFAULT_WORKSPACE_ROOT = process.env.STARUP_DEFAULT_WORKSPACE_ROOT;

function sh(cmd: string, args: string[], cwd: string): string {
  return execFileSync(cmd, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function git(cwd: string, ...args: string[]): string {
  return sh('git', args, cwd);
}

function writeFiles(dir: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const p = path.join(dir, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content, 'utf8');
  }
}

function initRepo(dir: string, files: Record<string, string>): void {
  fs.mkdirSync(dir, { recursive: true });
  writeFiles(dir, files);
  git(dir, 'init', '-b', 'main');
  git(dir, 'config', 'user.name', 'StarUp Receipt Tester');
  git(dir, 'config', 'user.email', 'receipt@starup.local');
  git(dir, 'config', 'core.autocrlf', 'false');
  git(dir, 'add', '-A');
  git(dir, '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'init fixture');
}

function commitAll(dir: string, message: string): void {
  git(dir, 'add', '-A');
  git(dir, '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', message);
}

function pkg(scripts: Record<string, string>): string {
  return `${JSON.stringify({ name: 'starup-receipt-fixture', private: true, version: '1.0.0', scripts }, null, 2)}\n`;
}

function worktreeCount(dir: string): number {
  return git(dir, 'worktree', 'list', '--porcelain')
    .split(/\r?\n/)
    .filter((l) => l.startsWith('worktree ')).length;
}

function fakeReceipt(overrides: Partial<DeliveryReceipt> = {}): DeliveryReceipt {
  const baseReceipt: Omit<DeliveryReceipt, 'payloadHash'> = {
    id: 'rcpt_unit_1',
    taskId: 'task-unit',
    sessionId: 'task-unit',
    workspaceId: 'ws-unit',
    createdAt: 1_700_000_000_000,
    status: 'failed',
    clean: false,
    commit: 'abc123',
    branch: 'main',
    dirty: true,
    dirtyFiles: ['a.txt'],
    changedFiles: ['a.txt'],
    diffStat: ' a.txt | 1 +',
    mode: 'cwd',
    noRepo: false,
    checks: [
      {
        command: 'node -e "process.exit(1)"',
        label: '失败 <检查> & "引号"',
        exitCode: 1,
        durationMs: 1234,
        timedOut: false,
        output: 'line1 <fail> & "quoted"\nline2',
        outputSha256: 'x',
        status: 'failed',
      },
      {
        command: 'node -e "process.exit(0)"',
        label: '通过检查',
        exitCode: 0,
        durationMs: 50,
        timedOut: false,
        output: 'ok',
        outputSha256: 'y',
        status: 'passed',
      },
    ],
    summary: '1/2 项检查失败',
    reason: '失败检查：`失败 <检查>`（退出码 1）',
    cwd: '/tmp/fixture',
    durationMs: 1300,
    ...overrides,
  };
  return { ...baseReceipt, payloadHash: computeReceiptPayloadHash(baseReceipt) };
}

async function api(method: string, urlPath: string, body?: any): Promise<{ status: number; data: any }> {
  const res = await fetch(base + urlPath, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data: any = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  return { status: res.status, data };
}

beforeAll(async () => {
  const tmpRoot = process.env.STARUP_TEST_TMP || os.tmpdir();
  fs.mkdirSync(tmpRoot, { recursive: true });
  tmpBase = fs.mkdtempSync(path.join(tmpRoot, 'starup-receipt-'));
  process.env.STARUP_DEFAULT_WORKSPACE_ROOT = path.join(tmpBase, 'default-workspace-root');
  dataDir = path.join(tmpBase, 'data');

  // 1) 干净的仓库：typecheck / build / test 全部通过；node_modules 通过 junction 暴露给临时工作树
  repoAuto = path.join(tmpBase, 'repo-auto');
  initRepo(repoAuto, {
    'README.md': '# auto fixture\n',
    '.gitignore': 'node_modules\n',
    'package.json': pkg({
      typecheck: 'node -e "console.log(\'typecheck-ok\')"',
      build: 'node -e "console.log(process.cwd())"',
      test: 'node -e "console.log(require(\'fs\').readFileSync(\'node_modules/sentinel.txt\',\'utf8\').trim())"',
    }),
  });
  writeFiles(repoAuto, { 'node_modules/sentinel.txt': 'junction-ok\n' });

  // 2) build 通过、test 失败（退出码 3）
  repoFail = path.join(tmpBase, 'repo-fail');
  initRepo(repoFail, {
    'README.md': '# fail fixture\n',
    'package.json': pkg({
      build: 'node -e "console.log(\'build-ok\')"',
      test: 'node -e "console.error(\'boom-from-test\'); process.exit(3)"',
    }),
  });

  // 3) 有未提交改动的仓库：验证在真实工作目录执行并如实标记 dirty
  repoDirty = path.join(tmpBase, 'repo-dirty');
  initRepo(repoDirty, {
    'README.md': '# dirty fixture\n',
    'package.json': pkg({
      test: 'node -e "console.log(require(\'fs\').existsSync(\'dirty.txt\') ? \'dirty-present\' : \'dirty-missing\')"',
    }),
  });
  writeFiles(repoDirty, { 'dirty.txt': 'uncommitted change\n', 'new-file.txt': 'untracked\n' });
  fs.appendFileSync(path.join(repoDirty, 'README.md'), '\nmodified after commit\n', 'utf8');

  // 4) 提交过但还没有任何提交的空仓库
  repoEmpty = path.join(tmpBase, 'repo-empty');
  fs.mkdirSync(repoEmpty, { recursive: true });
  git(repoEmpty, 'init', '-b', 'main');
  git(repoEmpty, 'config', 'user.name', 'StarUp Receipt Tester');
  git(repoEmpty, 'config', 'user.email', 'receipt@starup.local');

  // 5) 普通目录（非 git、无 package.json）
  plainDir = path.join(tmpBase, 'plain-dir');
  fs.mkdirSync(plainDir, { recursive: true });

  // 6) 普通目录（非 git，但有可运行的 package.json 脚本）
  pkgNoGitDir = path.join(tmpBase, 'pkg-nogit');
  writeFiles(pkgNoGitDir, { 'package.json': pkg({ test: 'node -e "console.log(\'nogit-test-ok\')"' }) });

  // 7) API 测试用仓库（干净、有提交）
  repoApi = path.join(tmpBase, 'repo-api');
  initRepo(repoApi, {
    'README.md': '# api fixture\n',
    'package.json': `${JSON.stringify({ name: 'starup-receipt-api-fixture', private: true }, null, 2)}\n`,
  });

  store = new WebStore(path.join(tmpBase, 'data-api'));
  const noop = () => undefined;
  mcp = new McpManager(store, noop);
  runner = new WebRunner(store, mcp, noop);
  const ctx = createWebApp(store, mcp, runner, { apiOnly: true });
  server = http.createServer(ctx.app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as any;
  port = addr.port;
  base = `http://127.0.0.1:${port}/api`;

  const ws = await api('POST', '/workspaces', { path: repoApi, name: '回执 API 测试仓库' });
  expect([200, 201]).toContain(ws.status);
  apiWorkspaceId = ws.data?.id ?? ws.data?.workspace?.id;
  expect(apiWorkspaceId).toBeTruthy();
  const created = await api('POST', '/tasks', {
    title: '回执 API 测试任务',
    workspaceId: apiWorkspaceId,
    isolation: false,
    autoFlow: false,
  });
  expect([200, 201]).toContain(created.status);
  apiTaskId = created.data?.task?.id ?? created.data?.id;
  expect(apiTaskId).toBeTruthy();
});

afterAll(async () => {
  if (ORIGINAL_DEFAULT_WORKSPACE_ROOT === undefined) delete process.env.STARUP_DEFAULT_WORKSPACE_ROOT;
  else process.env.STARUP_DEFAULT_WORKSPACE_ROOT = ORIGINAL_DEFAULT_WORKSPACE_ROOT;
  try {
    await mcp.shutdown();
  } catch {
    /* ignore */
  }
  try {
    await runner.shutdown();
  } catch {
    /* ignore */
  }
  await new Promise<void>((resolve) => {
    try {
      server.close(() => resolve());
      (server as any).closeAllConnections?.();
    } catch {
      resolve();
    }
  });
  try {
    store.close();
  } catch {
    /* ignore */
  }
  try {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
});

// ------------------------------------------------------------------ 纯函数

describe('交付回执纯函数', () => {
  test('normalizeReceiptCommands：字符串 / 对象 / label 缺省 / 严格与宽松模式', () => {
    expect(normalizeReceiptCommands([])).toEqual([]);
    const specs = normalizeReceiptCommands([
      '  npm run build  ',
      { command: 'npm test', label: ' 单元测试 ' },
      { command: ' echo hi ' },
    ]);
    expect(specs).toEqual([
      { command: 'npm run build', label: 'npm run build' },
      { command: 'npm test', label: '单元测试' },
      { command: 'echo hi', label: 'echo hi' },
    ]);
    expect(() => normalizeReceiptCommands('npm test')).toThrow(/必须是数组/);
    expect(() => normalizeReceiptCommands([{ label: '没有命令' }])).toThrow(/第 1 项/);
    expect(() => normalizeReceiptCommands(['   '])).toThrow(/第 1 项/);
    expect(() => normalizeReceiptCommands(Array.from({ length: 21 }, (_, i) => `echo ${i}`))).toThrow(/最多 20 项/);
    // 宽松模式：跳过非法项，超长截断
    expect(normalizeReceiptCommands([{ label: 'x' }, 'npm run lint', 42], { strict: false })).toEqual([
      { command: 'npm run lint', label: 'npm run lint' },
    ]);
    const long = 'x'.repeat(2500);
    const [longSpec] = normalizeReceiptCommands([long]);
    expect(longSpec.command).toHaveLength(2000);
    expect(longSpec.label.length).toBeLessThanOrEqual(120);
  });

  test('tailReceiptOutput：超长输出仅保留末尾并带省略标记', () => {
    expect(tailReceiptOutput('short')).toBe('short');
    const long = 'a'.repeat(9000) + 'TAIL-MARK';
    const tail = tailReceiptOutput(long, 6000);
    expect(tail.length).toBeLessThanOrEqual(6000);
    expect(tail.endsWith('TAIL-MARK')).toBe(true);
    expect(tail.startsWith('…（输出过长')).toBe(true);
    // CRLF 归一化
    expect(tailReceiptOutput('a\r\nb\rc')).toBe('a\nb\nc');
  });

  test('buildReceiptEnv：剥离敏感变量，保留 PATH/SystemRoot，强制 CI 与非交互', () => {
    const baseEnv: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      OPENAI_API_KEY: 'sk-secret',
      github_token: 'ghp-secret',
      MY_SECRET: 'secret',
      DB_PASSWORD: 'pw',
      NORMAL_VAR: 'visible',
      EMPTY_VALUE: undefined,
    };
    const env = buildReceiptEnv(baseEnv);
    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(env.github_token).toBeUndefined();
    expect(env.MY_SECRET).toBeUndefined();
    expect(env.DB_PASSWORD).toBeUndefined();
    expect(env.EMPTY_VALUE).toBeUndefined();
    expect(env.NORMAL_VAR).toBe('visible');
    expect(env.PATH).toBe(process.env.PATH);
    if (process.env.SystemRoot !== undefined) expect(env.SystemRoot).toBe(process.env.SystemRoot);
    expect(env.CI).toBe('true');
    expect(env.NO_COLOR).toBe('1');
    expect(env.GIT_TERMINAL_PROMPT).toBe('0');
  });

  test('detectReceiptCommands：只取非常驻的 typecheck / type-check / build / test', () => {
    const dir = path.join(tmpBase, 'detect-scripts');
    writeFiles(dir, {
      'package.json': pkg({
        typecheck: 'tsc --noEmit',
        'type-check': 'vue-tsc --noEmit',
        build: 'vite build',
        test: 'jest',
        dev: 'vite',
        serve: 'vite preview',
        watch: 'tsc --watch',
        lint: 'eslint .',
      }),
    });
    expect(detectReceiptCommands(dir)).toEqual([
      { command: 'npm run typecheck', label: 'npm run typecheck' },
      { command: 'npm run type-check', label: 'npm run type-check' },
      { command: 'npm run build', label: 'npm run build' },
      { command: 'npm run test -- --maxWorkers=50%', label: 'npm run test' },
    ]);

    const dir2 = path.join(tmpBase, 'detect-scripts-2');
    writeFiles(dir2, {
      'package.json': pkg({
        test: 'jest --watch',
        build: 'vite build --watch',
        dev: 'vite',
        start: 'node server.js',
        typecheck: 'tsc -w',
      }),
    });
    expect(detectReceiptCommands(dir2)).toEqual([]);

    const dir3 = path.join(tmpBase, 'detect-scripts-3');
    writeFiles(dir3, {
      'package.json': pkg({
        test: 'vitest run',
        build: 'webpack --mode production',
        typecheck: '',
      }),
    });
    expect(detectReceiptCommands(dir3)).toEqual([
      { command: 'npm run build', label: 'npm run build' },
      { command: 'npm run test', label: 'npm run test' },
    ]);

    // 没有 package.json / 非法 package.json → []
    expect(detectReceiptCommands(plainDir)).toEqual([]);
    const dirBad = path.join(tmpBase, 'detect-bad');
    writeFiles(dirBad, { 'package.json': '{ not json' });
    expect(detectReceiptCommands(dirBad)).toEqual([]);
    expect(detectReceiptCommands(path.join(tmpBase, 'no-such-dir'))).toEqual([]);
  });

  test('payload_hash：规范化计算可复验，任何字段篡改都会破坏校验', () => {
    const receipt = fakeReceipt();
    expect(receipt.payloadHash).toMatch(/^[0-9a-f]{64}$/);
    expect(verifyDeliveryReceipt(receipt)).toEqual({
      valid: true,
      expected: receipt.payloadHash,
      actual: receipt.payloadHash,
    });

    // 继续篡改摘要、检查退出码、检查输出、提交、dirty 标记、检查列表顺序
    const tampers: Array<[string, (r: DeliveryReceipt) => void]> = [
      ['summary', (r) => (r.summary = '全部通过')],
      ['status', (r) => (r.status = 'verified')],
      ['commit', (r) => (r.commit = 'deadbeef')],
      ['dirty', (r) => (r.dirty = false)],
      ['dirtyFiles', (r) => (r.dirtyFiles = [])],
      ['check.exitCode', (r) => (r.checks[0].exitCode = 0)],
      ['check.output', (r) => (r.checks[0].output = '改过的输出')],
      ['check.status', (r) => (r.checks[0].status = 'passed')],
      ['checks 重排', (r) => r.checks.reverse()],
      ['删除检查', (r) => r.checks.splice(0, 1)],
      ['cwd', (r) => (r.cwd = '/elsewhere')],
    ];
    for (const [name, tamper] of tampers) {
      const copy: DeliveryReceipt = JSON.parse(JSON.stringify(receipt));
      tamper(copy);
      const verdict = verifyDeliveryReceipt(copy);
      expect({ name, valid: verdict.valid }).toEqual({ name, valid: false });
      expect(verdict.actual).toBe(receipt.payloadHash);
      expect(verdict.expected).toMatch(/^[0-9a-f]{64}$/);
      expect(verdict.expected).not.toBe(receipt.payloadHash);
    }

    // 重新计算哈希后，篡改过的内容「自洽」但不等于原始哈希
    const forged: DeliveryReceipt = { ...JSON.parse(JSON.stringify(receipt)), status: 'verified', summary: '伪造通过' };
    forged.payloadHash = computeReceiptPayloadHash(forged);
    expect(verifyDeliveryReceipt(forged).valid).toBe(true);
    expect(forged.payloadHash).not.toBe(receipt.payloadHash);

    // 缺失 / 空 payloadHash 一律无效
    expect(verifyDeliveryReceipt({ ...receipt, payloadHash: '' }).valid).toBe(false);
    expect(verifyDeliveryReceipt(null).valid).toBe(false);
  });

  test('JUnit 导出：结构、失败/错误节点、XML 转义与无检查时的 skipped', () => {
    const receipt = fakeReceipt({
      checks: [
        {
          command: 'node -e "process.exit(1)"',
          label: '失败 <检查> & "引号"',
          exitCode: 1,
          durationMs: 1234,
          timedOut: false,
          output: 'line1 <fail> & "quoted"\nline2',
          outputSha256: 'x',
          status: 'failed',
        },
        {
          command: 'node -e "process.exit(0)"',
          label: '通过检查',
          exitCode: 0,
          durationMs: 50,
          timedOut: false,
          output: 'ok',
          outputSha256: 'y',
          status: 'passed',
        },
        {
          command: 'missing-binary',
          label: '未能执行',
          exitCode: null,
          durationMs: 5,
          timedOut: false,
          output: 'spawn error',
          outputSha256: 'z',
          status: 'error',
        },
      ],
    });
    const xml = receiptToJunit(receipt);
    expect(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>')).toBe(true);
    expect(xml).toContain('<testsuites name="StarUp Delivery Receipt" tests="3" failures="1" errors="1" skipped="0"');
    expect(xml).toContain('tests="3" failures="1" errors="1"');
    expect(xml).toContain('name="1. 失败 &lt;检查&gt; &amp; &quot;引号&quot;"');
    expect(xml).toContain('<failure message="退出码 1" type="CommandFailed">');
    expect(xml).toContain('line1 &lt;fail&gt; &amp; &quot;quoted&quot;');
    expect(xml).toContain('<error message="检查无法执行" type="ExecutionError">spawn error</error>');
    expect(xml).toContain('name="2. 通过检查"');
    expect(xml).not.toContain('<system-out>');
    expect(xml).toContain('<property name="payloadHash" value="' + receipt.payloadHash + '"/>');

    const timeoutReceipt = fakeReceipt({
      checks: [{ ...(receipt.checks[0] as ReceiptCheck), timedOut: true, exitCode: null, status: 'failed', output: '' }],
      status: 'failed',
    });
    const timeoutXml = receiptToJunit(timeoutReceipt);
    expect(timeoutXml).toContain('<failure message="检查超时" type="Timeout">');

    const inconclusive = fakeReceipt({ checks: [], status: 'inconclusive', reason: '没有可运行检查 <none>' });
    const skippedXml = receiptToJunit(inconclusive);
    expect(skippedXml).toContain('tests="1" failures="0" errors="0" skipped="1"');
    expect(skippedXml).toContain('<skipped message="没有可运行检查 &lt;none&gt;"/>');

    const json = JSON.parse(receiptToJson(receipt));
    expect(json).toEqual(receipt);
  });

  test('runShellCommand：捕获合并输出与退出码；输出哈希与保存内容一致', async () => {
    const env = buildReceiptEnv(process.env);
    const ok = await runShellCommand('node -e "console.log(\'out-line\'); console.error(\'err-line\')"', plainDir, env, 15000);
    expect(ok.exitCode).toBe(0);
    expect(ok.timedOut).toBe(false);
    expect(ok.output).toContain('out-line');
    expect(ok.output).toContain('err-line');

    const failed = await runShellCommand('node -e "process.exit(7)"', plainDir, env, 15000);
    expect(failed.exitCode).toBe(7);
    expect(failed.timedOut).toBe(false);

    // 大输出只保留尾部
    const huge = 'x'.repeat(RECEIPT_OUTPUT_TAIL + 500) + 'TAIL-END';
    const tailed = tailReceiptOutput(huge);
    expect(tailed.length).toBeLessThanOrEqual(RECEIPT_OUTPUT_TAIL);
    expect(tailed.endsWith('TAIL-END')).toBe(true);
  });
});

// ------------------------------------------------------------------ 临时 git 仓库上的真实执行

describe('generateDeliveryReceipt（真实 git 仓库）', () => {
  test('干净仓库：自动探测脚本并在干净的 HEAD 临时工作树中验证，结束后清理工作树与 junction', async () => {
    const head = git(repoAuto, 'rev-parse', 'HEAD');
    const branch = git(repoAuto, 'rev-parse', '--abbrev-ref', 'HEAD');
    const receipt = await generateDeliveryReceipt({}, { cwd: repoAuto });

    expect(receipt.status).toBe('verified');
    expect(receipt.mode).toBe('worktree');
    expect(receipt.clean).toBe(true);
    expect(receipt.dirty).toBe(false);
    expect(receipt.noRepo).toBe(false);
    expect(receipt.commit).toBe(head);
    expect(receipt.branch).toBe(branch);
    expect(receipt.dirtyFiles).toEqual([]);
    expect(receipt.changedFiles).toEqual([]);
    expect(receipt.checks.map((c) => c.label)).toEqual(['npm run typecheck', 'npm run build', 'npm run test']);
    expect(receipt.checks.map((c) => c.command)).toEqual(['npm run typecheck', 'npm run build', 'npm run test']);
    expect(receipt.checks.map((c) => c.status)).toEqual(['passed', 'passed', 'passed']);
    expect(receipt.checks.map((c) => c.exitCode)).toEqual([0, 0, 0]);
    for (const c of receipt.checks) {
      expect(c.durationMs).toBeGreaterThanOrEqual(0);
      expect(c.outputSha256).toBe(createHash('sha256').update(c.output, 'utf8').digest('hex'));
    }
    expect(receipt.checks[0].output).toContain('typecheck-ok');
    // build 脚本打印 process.cwd()：必须位于临时工作树而非真实仓库
    const buildCwd = receipt.checks[1].output.trim().split(/\r?\n/).filter(Boolean).pop() || '';
    expect(buildCwd.toLowerCase()).not.toBe(repoAuto.toLowerCase());
    expect(buildCwd.toLowerCase()).toContain('starup-receipt-');
    // node_modules 通过 junction 暴露给临时工作树：test 读取 sentinel.txt 成功
    expect(receipt.checks[2].output).toContain('junction-ok');
    // 原始 node_modules 未被破坏；临时工作树已清理
    expect(fs.existsSync(path.join(repoAuto, 'node_modules', 'sentinel.txt'))).toBe(true);
    expect(fs.readFileSync(path.join(repoAuto, 'node_modules', 'sentinel.txt'), 'utf8')).toContain('junction-ok');
    expect(fs.existsSync(buildCwd)).toBe(false);
    expect(worktreeCount(repoAuto)).toBe(1);
    // 工作树未被污染
    expect(git(repoAuto, 'status', '--porcelain')).toBe('');

    expect(receipt.summary).toContain('3 项检查全部通过');
    expect(receipt.reason).toBe('');
    expect(receipt.payloadHash).toMatch(/^[0-9a-f]{64}$/);
    expect(verifyDeliveryReceipt(receipt).valid).toBe(true);
    expect(receipt.durationMs).toBeGreaterThanOrEqual(0);
    expect(receipt.taskId).toBeNull();
  });

  test('失败仓库：任一检查失败即 failed，保留退出码、输出与失败原因', async () => {
    const receipt = await generateDeliveryReceipt({}, { cwd: repoFail });
    expect(receipt.status).toBe('failed');
    expect(receipt.mode).toBe('worktree');
    expect(receipt.checks.map((c) => c.label)).toEqual(['npm run build', 'npm run test']);
    expect(receipt.checks[0].status).toBe('passed');
    expect(receipt.checks[0].output).toContain('build-ok');
    expect(receipt.checks[1].status).toBe('failed');
    expect(receipt.checks[1].exitCode).toBe(3);
    expect(receipt.checks[1].timedOut).toBe(false);
    expect(receipt.checks[1].output).toContain('boom-from-test');
    expect(receipt.checks[1].outputSha256).toBe(createHash('sha256').update(receipt.checks[1].output, 'utf8').digest('hex'));
    expect(receipt.summary).toContain('1/2 项检查失败');
    expect(receipt.summary).toContain('npm run test');
    expect(receipt.reason).toContain('失败检查');
    expect(receipt.reason).toContain('退出码 3');
    expect(receipt.reason).not.toContain('未提交');
    expect(verifyDeliveryReceipt(receipt).valid).toBe(true);
    expect(worktreeCount(repoFail)).toBe(1);
  });

  test('dirty 仓库（默认）：在真实工作目录执行，如实标记 dirty/clean 与改动文件，绝不用 HEAD 干净树冒充', async () => {
    const receipt = await generateDeliveryReceipt({}, { cwd: repoDirty });
    expect(receipt.dirty).toBe(true);
    expect(receipt.clean).toBe(false);
    expect(receipt.mode).toBe('cwd');
    // 测试脚本在真实 cwd 读取到了未提交的 dirty.txt
    expect(receipt.checks).toHaveLength(1);
    expect(receipt.checks[0].output).toContain('dirty-present');
    // 脚本通过了，但它验证的是「当前含未提交改动的工作目录」，不是干净的 HEAD
    expect(receipt.status).toBe('verified');
    expect(receipt.reason).toContain('未提交');
    expect(receipt.reason).toContain('真实工作目录');
    expect(receipt.summary).toContain('含未提交改动');
    for (const f of ['README.md', 'dirty.txt', 'new-file.txt']) {
      expect(receipt.dirtyFiles).toContain(f);
      expect(receipt.changedFiles).toContain(f);
    }
    // diff --stat 只覆盖已跟踪文件的改动（未跟踪文件由 dirtyFiles / changedFiles 如实列出）
    expect(receipt.diffStat).toContain('README.md');
    expect(receipt.diffStat).not.toContain('dirty.txt');
    expect(receipt.changedFiles).toContain('dirty.txt');
    expect(receipt.commit).toBe(git(repoDirty, 'rev-parse', 'HEAD'));
    // 没有创建临时工作树
    expect(worktreeCount(repoDirty)).toBe(1);
    expect(receipt.dirtyFiles).not.toContain('node_modules');
    expect(verifyDeliveryReceipt(receipt).valid).toBe(true);
  });

  test('dirty 仓库 + clean=true：不运行检查，inconclusive 并说明未提交改动无法用干净检出代表', async () => {
    const receipt = await generateDeliveryReceipt({}, { cwd: repoDirty, clean: true });
    expect(receipt.status).toBe('inconclusive');
    expect(receipt.checks).toEqual([]);
    expect(receipt.dirty).toBe(true);
    expect(receipt.clean).toBe(false);
    expect(receipt.mode).toBe('cwd');
    expect(receipt.reason).toContain('clean=true');
    expect(receipt.reason).toContain('未提交');
    expect(receipt.reason).not.toContain('未发现可自动运行');
    expect(receipt.summary).toContain('无法判定');
    expect(verifyDeliveryReceipt(receipt).valid).toBe(true);
  });

  test('dirty 仓库 + clean=false：与默认一致，在真实工作目录验证并标记 dirty', async () => {
    const receipt = await generateDeliveryReceipt({}, { cwd: repoDirty, clean: false });
    expect(receipt.mode).toBe('cwd');
    expect(receipt.dirty).toBe(true);
    expect(receipt.clean).toBe(false);
    expect(receipt.status).toBe('verified');
    expect(receipt.checks[0].output).toContain('dirty-present');
  });

  test('clean=false 的干净仓库：直接在真实工作目录执行（不建临时工作树）', async () => {
    const commands = [{ command: 'node -e "console.log(process.cwd())"', label: '打印工作目录' }];
    const receipt = await generateDeliveryReceipt({}, { cwd: repoAuto, commands, clean: false });
    expect(receipt.status).toBe('verified');
    expect(receipt.mode).toBe('cwd');
    expect(receipt.clean).toBe(true);
    expect(receipt.dirty).toBe(false);
    expect(receipt.checks).toHaveLength(1);
    expect(receipt.checks[0].label).toBe('打印工作目录');
    const printed = receipt.checks[0].output.trim().split(/\r?\n/).filter(Boolean).pop() || '';
    expect(printed.toLowerCase()).toBe(repoAuto.toLowerCase());
    expect(receipt.reason).toBe('');
  });

  test('显式 commands 优先于自动探测；commands: [] 为 inconclusive', async () => {
    const explicit = await generateDeliveryReceipt({}, { cwd: repoAuto, commands: ['node -e "console.log(\'explicit-only\')"'] });
    expect(explicit.status).toBe('verified');
    expect(explicit.checks).toHaveLength(1);
    expect(explicit.checks[0].command).toBe('node -e "console.log(\'explicit-only\')"');
    expect(explicit.checks[0].output).toContain('explicit-only');
    expect(explicit.mode).toBe('worktree');

    const none = await generateDeliveryReceipt({}, { cwd: repoAuto, commands: [] });
    expect(none.status).toBe('inconclusive');
    expect(none.checks).toEqual([]);
    expect(none.reason).toContain('commands 为空');
    expect(none.mode).toBe('worktree');
    expect(none.dirty).toBe(false);
    expect(worktreeCount(repoAuto)).toBe(1);

    await expect(generateDeliveryReceipt({}, { cwd: repoAuto, commands: 'npm test' })).rejects.toThrow(/必须是数组/);
  });

  test('非 git 目录：no_repo 优雅降级，不崩溃；有可运行脚本时在 cwd 验证', async () => {
    const empty = await generateDeliveryReceipt({}, { cwd: plainDir });
    expect(empty.status).toBe('inconclusive');
    expect(empty.noRepo).toBe(true);
    expect(empty.checks).toEqual([]);
    expect(empty.commit).toBeNull();
    expect(empty.branch).toBeNull();
    expect(empty.clean).toBe(false);
    expect(empty.dirty).toBe(false);
    expect(empty.dirtyFiles).toEqual([]);
    expect(empty.mode).toBe('cwd');
    expect(empty.reason).toContain('未发现可自动运行的验证命令');
    expect(empty.reason).toContain('package.json');
    expect(verifyDeliveryReceipt(empty).valid).toBe(true);

    const pkgReceipt = await generateDeliveryReceipt({}, { cwd: pkgNoGitDir });
    expect(pkgReceipt.status).toBe('verified');
    expect(pkgReceipt.noRepo).toBe(true);
    expect(pkgReceipt.dirty).toBe(false);
    expect(pkgReceipt.clean).toBe(false);
    expect(pkgReceipt.mode).toBe('cwd');
    expect(pkgReceipt.checks).toHaveLength(1);
    expect(pkgReceipt.checks[0].output).toContain('nogit-test-ok');

    // 不存在的目录：inconclusive，不抛错
    const missing = await generateDeliveryReceipt({}, { cwd: path.join(tmpBase, 'does-not-exist') });
    expect(missing.status).toBe('inconclusive');
    expect(missing.noRepo).toBe(true);
    expect(missing.checks).toEqual([]);
    expect(missing.reason).toContain('工作目录不存在');
  });

  test('尚无提交的 git 仓库：不创建临时工作树，按 HEAD 为空处理', async () => {
    const receipt = await generateDeliveryReceipt({}, { cwd: repoEmpty });
    expect(receipt.noRepo).toBe(false);
    expect(receipt.commit).toBeNull();
    expect(receipt.mode).toBe('cwd');
    expect(receipt.status).toBe('inconclusive');
    expect(receipt.reason).toContain('未发现可自动运行的验证命令');
    expect(worktreeCount(repoEmpty)).toBe(1);
  });

  test('settings：receipt_commands 生效；非法 JSON 告警并回退到自动探测；timeout 可配', async () => {
    const deps: ReceiptDeps = {
      getSetting: (key) => {
        if (key === 'receipt_commands') {
          return JSON.stringify([{ command: 'node -e "console.log(\'from-settings\')"', label: '设置里的检查' }]);
        }
        if (key === 'receipt_timeout_ms') return '45000';
        return null;
      },
    };
    const receipt = await generateDeliveryReceipt(deps, { cwd: repoAuto });
    expect(receipt.checks).toHaveLength(1);
    expect(receipt.checks[0].label).toBe('设置里的检查');
    expect(receipt.checks[0].output).toContain('from-settings');
    expect(receipt.status).toBe('verified');

    // 显式 commands 仍然优先于设置
    const explicit = await generateDeliveryReceipt(deps, { cwd: repoAuto, commands: ['node -e "console.log(\'explicit-wins\')"'] });
    expect(explicit.checks).toHaveLength(1);
    expect(explicit.checks[0].output).toContain('explicit-wins');

    // 空数组设置：不自动探测
    const emptySet = await generateDeliveryReceipt(
      { getSetting: (k) => (k === 'receipt_commands' ? '[]' : null) },
      { cwd: repoAuto }
    );
    expect(emptySet.status).toBe('inconclusive');
    expect(emptySet.checks).toEqual([]);
    expect(emptySet.reason).toContain('receipt_commands 为空数组');

    // 默认超时常量在合理范围
    expect(DEFAULT_RECEIPT_TIMEOUT_MS).toBe(600000);
  });

  test('settings 非法 JSON 时回退自动探测（真实运行 npm scripts）', async () => {
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const receipt = await generateDeliveryReceipt(
        { getSetting: (k) => (k === 'receipt_commands' ? 'not-json-at-all' : null) },
        { cwd: repoAuto }
      );
      expect(warnSpy).toHaveBeenCalled();
      expect(receipt.status).toBe('verified');
      expect(receipt.checks.map((c) => c.label)).toEqual(['npm run typecheck', 'npm run build', 'npm run test']);
    } finally {
      warnSpy.mockRestore();
    }
  });

  test('输出截断到 6000 字符并保留末尾；outputSha256 针对保存后的输出', async () => {
    const command = 'node -e "console.log(\'x\'.repeat(9000)); console.error(\'ERR-TAIL-MARK\')"';
    const receipt = await generateDeliveryReceipt({}, { cwd: plainDir, commands: [{ command, label: '大输出' }] });
    expect(receipt.status).toBe('verified');
    const c = receipt.checks[0];
    expect(c.output.length).toBeLessThanOrEqual(RECEIPT_OUTPUT_TAIL);
    expect(c.output).toContain('ERR-TAIL-MARK');
    expect(c.output.startsWith('…（输出过长')).toBe(true);
    expect(c.outputSha256).toBe(createHash('sha256').update(c.output, 'utf8').digest('hex'));
  });

  test('子进程环境清洗：*KEY* / *TOKEN* / *SECRET* / *PASSWORD* 不泄露，保留必要变量并设置 CI', async () => {
    const script =
      'console.log(JSON.stringify({k:process.env.MY_API_KEY||null,t:process.env.github_token||null,sec:process.env.DB_SECRET||null,pw:process.env.DB_PASSWORD||null,ci:process.env.CI,n:process.env.NORMAL_VAR}))';
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      MY_API_KEY: 'sk-should-not-leak',
      github_token: 'ghp_should_not_leak',
      DB_SECRET: 'top-secret',
      DB_PASSWORD: 'hunter2',
      NORMAL_VAR: 'visible',
    };
    const receipt = await generateDeliveryReceipt({ env }, { cwd: plainDir, commands: [`node -e "${script}"`] });
    expect(receipt.status).toBe('verified');
    const output = receipt.checks[0].output;
    expect(output).not.toContain('sk-should-not-leak');
    expect(output).not.toContain('ghp_should_not_leak');
    expect(output).not.toContain('top-secret');
    expect(output).not.toContain('hunter2');
    const jsonLine = output.split(/\r?\n/).map((l) => l.trim()).find((l) => l.startsWith('{') && l.endsWith('}')) || '{}';
    expect(JSON.parse(jsonLine)).toEqual({ k: null, t: null, sec: null, pw: null, ci: 'true', n: 'visible' });
  });

  test('单检查超时：终止进程树并判为 failed（timedOut，exitCode=null）', async () => {
    const startedAt = Date.now();
    const receipt = await generateDeliveryReceipt(
      {},
      { cwd: plainDir, commands: [{ command: 'node -e "setTimeout(function(){}, 30000)"', label: '挂起检查' }], timeoutMs: 1000 }
    );
    const elapsed = Date.now() - startedAt;
    expect(receipt.status).toBe('failed');
    expect(receipt.checks).toHaveLength(1);
    const c = receipt.checks[0];
    expect(c.timedOut).toBe(true);
    expect(c.exitCode).toBeNull();
    expect(c.status).toBe('failed');
    expect(c.durationMs).toBeGreaterThanOrEqual(900);
    expect(elapsed).toBeLessThan(15000);
    expect(c.output).toContain('已终止');
    expect(receipt.reason).toContain('超时');
    expect(receipt.summary).toContain('1/1 项检查失败');
    expect(verifyDeliveryReceipt(receipt).valid).toBe(true);
  });

  test('maybeGenerateTaskReceipt：遵循 receipt_enabled，异常只告警返回 null；Store 落库', async () => {
    const saved: DeliveryReceipt[] = [];
    const setting = (k: string): string | null => {
      if (k === 'receipt_commands') return JSON.stringify([{ command: 'node -e "console.log(1)"', label: '设置命令' }]);
      return null;
    };
    const deps: ReceiptDeps = {
      getSetting: setting,
      store: {
        createDeliveryReceipt: (r) => {
          saved.push(r);
        },
      },
    };
    const disabled = await maybeGenerateTaskReceipt(
      { ...deps, getSetting: (k) => (k === 'receipt_enabled' ? 'false' : setting(k)) },
      { taskId: 'task-disabled', cwd: repoAuto }
    );
    expect(disabled).toBeNull();
    expect(saved).toHaveLength(0);

    const ok = await maybeGenerateTaskReceipt(deps, { taskId: 'task-1', sessionId: 'task-1', workspaceId: 'ws-1', cwd: repoAuto });
    expect(ok?.status).toBe('verified');
    expect(ok?.taskId).toBe('task-1');
    expect(ok?.sessionId).toBe('task-1');
    expect(ok?.workspaceId).toBe('ws-1');
    expect(ok?.checks).toHaveLength(1);
    expect(ok?.checks[0].label).toBe('设置命令');
    expect(saved).toHaveLength(1);
    expect(saved[0].id).toBe(ok?.id);

    // receipt_enabled 缺省为 true
    const enabledByDefault = await maybeGenerateTaskReceipt(
      { ...deps, getSetting: (k) => (k === 'receipt_enabled' ? '' : setting(k)) },
      { taskId: 'task-2', cwd: plainDir }
    );
    expect(enabledByDefault?.status).toBe('verified');
    expect(enabledByDefault?.checks[0].label).toBe('设置命令');
    expect(enabledByDefault?.taskId).toBe('task-2');

    // 落库异常只警告，不抛出
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const bad = await maybeGenerateTaskReceipt(
        { ...deps, store: { createDeliveryReceipt: () => { throw new Error('db is locked'); } } },
        { taskId: 'task-3', cwd: repoAuto }
      );
      expect(bad).toBeNull();
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('db is locked'));
    } finally {
      warnSpy.mockRestore();
    }
  });
});

// ------------------------------------------------------------------ Store

describe('WebStore 交付回执读写', () => {
  test('createDeliveryReceipt / getDeliveryReceipt / getLatestDeliveryReceiptByTask / listDeliveryReceiptsByTask / deleteDeliveryReceipts', () => {
    const storeDir = path.join(tmpBase, 'data-store');
    const s = new WebStore(storeDir);
    try {
      const first = fakeReceipt({ id: 'rcpt_a', taskId: 'task-store', createdAt: 1000 });
      const second = fakeReceipt({
        id: 'rcpt_b',
        taskId: 'task-store',
        createdAt: 2000,
        status: 'verified',
        summary: '2 项检查全部通过',
        checks: [],
      });
      const other = fakeReceipt({ id: 'rcpt_c', taskId: 'task-other', createdAt: 3000 });
      s.createDeliveryReceipt(first);
      s.createDeliveryReceipt(second);
      s.createDeliveryReceipt(other);

      expect(s.getDeliveryReceipt('rcpt_a')).toEqual(first);
      expect(s.getDeliveryReceipt('rcpt_b')).toEqual(second);
      expect(s.getDeliveryReceipt('rcpt_missing')).toBeNull();
      expect(s.getLatestDeliveryReceiptByTask('task-store')).toEqual(second);
      expect(s.listLatestByTask('task-store')).toEqual(second);
      expect(s.getLatestDeliveryReceiptByTask('task-none')).toBeNull();
      expect(s.listDeliveryReceiptsByTask('task-store').map((r) => r.id)).toEqual(['rcpt_b', 'rcpt_a']);
      expect(s.listDeliveryReceiptsByTask('task-store', 1).map((r) => r.id)).toEqual(['rcpt_b']);

      // 持久化后结构（含嵌套 checks 与 payloadHash）逐字段往返一致
      for (const r of [s.getDeliveryReceipt('rcpt_a') as DeliveryReceipt, s.getDeliveryReceipt('rcpt_b') as DeliveryReceipt]) {
        expect(verifyDeliveryReceipt(r).valid).toBe(true);
      }

      s.deleteDeliveryReceipts('task-store');
      expect(s.getLatestDeliveryReceiptByTask('task-store')).toBeNull();
      expect(s.listDeliveryReceiptsByTask('task-store')).toEqual([]);
      expect(s.getDeliveryReceipt('rcpt_c')).toEqual(other);
    } finally {
      s.close();
    }
  });
});

// ------------------------------------------------------------------ HTTP API

describe('交付回执 HTTP API', () => {
  let verifiedReceipt: DeliveryReceipt;

  test('POST 生成（201，干净仓库走 worktree）→ GET 最新/详情 → verify → export json/junit → 参数与不存在校验', async () => {
    // 还没有回执 → 404 {error}
    const none = await api('GET', `/tasks/${apiTaskId}/receipt`);
    expect(none.status).toBe(404);
    expect(typeof none.data.error).toBe('string');

    const generated = await api('POST', `/tasks/${apiTaskId}/receipt`, {
      commands: [{ command: 'node -e "console.log(41+1)"', label: '加法检查' }, 'node -e "process.exit(0)"'],
    });
    expect(generated.status).toBe(201);
    const receipt = generated.data as DeliveryReceipt;
    verifiedReceipt = receipt;
    expect(receipt.id).toMatch(/^rcpt_/);
    expect(receipt.taskId).toBe(apiTaskId);
    expect(receipt.sessionId).toBe(apiTaskId);
    expect(receipt.workspaceId).toBe(apiWorkspaceId);
    expect(receipt.status).toBe('verified');
    expect(receipt.mode).toBe('worktree');
    expect(receipt.clean).toBe(true);
    expect(receipt.dirty).toBe(false);
    expect(receipt.noRepo).toBe(false);
    expect(receipt.commit).toBe(git(repoApi, 'rev-parse', 'HEAD'));
    expect(receipt.branch).toBe('main');
    expect(receipt.checks).toHaveLength(2);
    expect(receipt.checks[0].label).toBe('加法检查');
    expect(receipt.checks[0].exitCode).toBe(0);
    expect(receipt.checks[0].output).toContain('42');
    expect(receipt.checks[1].output).toBe(''); // 无输出
    expect(receipt.checks.map((c) => c.status)).toEqual(['passed', 'passed']);
    expect(receipt.cwd.toLowerCase()).toBe(repoApi.toLowerCase());
    expect(receipt.payloadHash).toMatch(/^[0-9a-f]{64}$/);
    expect(verifyDeliveryReceipt(receipt).valid).toBe(true);

    // GET 任务最新回执
    const latest = await api('GET', `/tasks/${apiTaskId}/receipt`);
    expect(latest.status).toBe(200);
    expect(latest.data).toEqual(receipt);

    // GET 回执详情
    const detail = await api('GET', `/receipts/${receipt.id}`);
    expect(detail.status).toBe(200);
    expect(detail.data.payloadHash).toBe(receipt.payloadHash);
    expect(detail.data.checks[0].label).toBe('加法检查');

    // POST 重算校验
    const verified = await api('POST', `/receipts/${receipt.id}/verify`, {});
    expect(verified.status).toBe(200);
    expect(verified.data).toEqual({ valid: true, expected: receipt.payloadHash, actual: receipt.payloadHash });

    // 导出 JSON（附件下载）
    const jsonRes = await fetch(`${base}/receipts/${receipt.id}/export?format=json`);
    expect(jsonRes.status).toBe(200);
    expect(String(jsonRes.headers.get('content-type') || '')).toContain('application/json');
    expect(String(jsonRes.headers.get('content-disposition') || '')).toContain('attachment');
    expect(String(jsonRes.headers.get('content-disposition') || '')).toContain('.json');
    const jsonText = await jsonRes.text();
    expect(JSON.parse(jsonText)).toEqual(receipt);

    // 导出 JUnit XML（附件下载）
    const junitRes = await fetch(`${base}/receipts/${receipt.id}/export?format=junit`);
    expect(junitRes.status).toBe(200);
    expect(String(junitRes.headers.get('content-type') || '')).toContain('xml');
    expect(String(junitRes.headers.get('content-disposition') || '')).toContain('attachment');
    expect(String(junitRes.headers.get('content-disposition') || '')).toContain('.junit.xml');
    const xml = await junitRes.text();
    expect(xml).toContain('<?xml version="1.0" encoding="UTF-8"?>');
    expect(xml).toContain('<testsuite ');
    expect(xml).toContain('tests="2" failures="0" errors="0"');
    expect(xml).toContain('name="1. 加法检查"');
    expect(xml).toContain(receipt.payloadHash);

    // 默认 format=json
    const defaultExport = await fetch(`${base}/receipts/${receipt.id}/export`);
    expect(defaultExport.status).toBe(200);
    expect(((await defaultExport.json()) as { id?: string }).id).toBe(receipt.id);

    // 未知 format → 400
    const badFormat = await api('GET', `/receipts/${receipt.id}/export?format=yaml`);
    expect(badFormat.status).toBe(400);
    expect(typeof badFormat.data.error).toBe('string');

    // 不存在的任务 / 回执 → 404
    expect((await api('GET', '/tasks/no-such-task/receipt')).status).toBe(404);
    expect((await api('POST', '/tasks/no-such-task/receipt', {})).status).toBe(404);
    expect((await api('GET', '/receipts/rcpt_missing')).status).toBe(404);
    expect((await api('POST', '/receipts/rcpt_missing/verify', {})).status).toBe(404);
    expect((await api('GET', '/receipts/rcpt_missing/export?format=json')).status).toBe(404);

    // 非法请求体 → 400，且不会落新回执
    for (const body of [
      { commands: 'npm test' },
      { commands: [{ label: '缺少命令' }] },
      { commands: [], clean: 'yes' },
      { clean: 'yes' },
      { timeoutMs: -5 },
      { timeoutMs: 'fast' },
    ]) {
      const bad = await api('POST', `/tasks/${apiTaskId}/receipt`, body);
      expect({ body, status: bad.status }).toEqual({ body, status: 400 });
    }
    const afterBad = await api('GET', `/tasks/${apiTaskId}/receipt`);
    expect(afterBad.data.id).toBe(receipt.id);
  });

  test('失败回执同样落库、可查询、可校验、可导出 JUnit（含 failure 与退出码）', async () => {
    const failed = await api('POST', `/tasks/${apiTaskId}/receipt`, {
      commands: [{ command: 'node -e "console.error(\'bad-from-api\'); process.exit(4)"', label: '失败检查' }],
    });
    expect(failed.status).toBe(201);
    const receipt = failed.data as DeliveryReceipt;
    expect(receipt.id).not.toBe(verifiedReceipt.id);
    expect(receipt.status).toBe('failed');
    expect(receipt.checks).toHaveLength(1);
    expect(receipt.checks[0].exitCode).toBe(4);
    expect(receipt.checks[0].status).toBe('failed');
    expect(receipt.checks[0].output).toContain('bad-from-api');
    expect(receipt.reason).toContain('退出码 4');
    expect(receipt.reason).toContain('失败检查');

    const latest = await api('GET', `/tasks/${apiTaskId}/receipt`);
    expect(latest.status).toBe(200);
    expect(latest.data.id).toBe(receipt.id);
    expect(latest.data.status).toBe('failed');

    const verified = await api('POST', `/receipts/${receipt.id}/verify`, {});
    expect(verified.data.valid).toBe(true);

    const xml = await (await fetch(`${base}/receipts/${receipt.id}/export?format=junit`)).text();
    expect(xml).toContain('<failure message="退出码 4" type="CommandFailed">');
    expect(xml).toContain('bad-from-api');
    expect(xml).toContain('tests="1" failures="1" errors="0"');
    // 工作树仍然干净（命令未写文件），临时工作树已清理
    expect(git(repoApi, 'status', '--porcelain')).toBe('');
    expect(worktreeCount(repoApi)).toBe(1);
  });

  test('回执设置：GET 默认值 / PUT 保存并规范化 / 校验失败 400 且不半保存 / 清空恢复自动探测', async () => {
    const def = await api('GET', '/receipts/settings');
    expect(def.status).toBe(200);
    expect(def.data).toMatchObject({ enabled: true, commands: null, timeoutMs: 600000, autoDetected: true });

    const saved = await api('PUT', '/receipts/settings', {
      enabled: true,
      commands: ['node -e "console.log(1)"', { command: 'npm run build', label: '构建' }],
      timeoutMs: 120000,
    });
    expect(saved.status).toBe(200);
    expect(saved.data.enabled).toBe(true);
    expect(saved.data.autoDetected).toBe(false);
    expect(saved.data.timeoutMs).toBe(120000);
    expect(saved.data.commands).toEqual([
      { command: 'node -e "console.log(1)"', label: 'node -e "console.log(1)"' },
      { command: 'npm run build', label: '构建' },
    ]);
    const persisted = await api('GET', '/receipts/settings');
    expect(persisted.data).toEqual(saved.data);

    // 只关自动生成，不动已保存的命令
    const off = await api('PUT', '/receipts/settings', { enabled: false });
    expect(off.status).toBe(200);
    expect(off.data.enabled).toBe(false);
    expect(off.data.commands).toEqual(saved.data.commands);
    expect(off.data.autoDetected).toBe(false);

    // 非法输入 → 400，且不产生半保存（enabled 与 timeoutMs 都不应被改动）
    for (const body of [
      { enabled: 'yes' },
      { commands: 'npm test', enabled: true },
      { commands: [{ label: '缺少命令' }], timeoutMs: 5000 },
      { timeoutMs: 10 },
      { timeoutMs: 'fast' },
      { commands: [], timeoutMs: 1 },
    ]) {
      const bad = await api('PUT', '/receipts/settings', body);
      expect({ body, status: bad.status }).toEqual({ body, status: 400 });
    }
    const still = await api('GET', '/receipts/settings');
    expect(still.data.enabled).toBe(false);
    expect(still.data.timeoutMs).toBe(120000);
    expect(still.data.commands).toEqual(saved.data.commands);

    // 清空命令与超时 → 恢复自动探测与默认超时
    const reset = await api('PUT', '/receipts/settings', { enabled: true, commands: null, timeoutMs: null });
    expect(reset.status).toBe(200);
    expect(reset.data).toMatchObject({ enabled: true, commands: null, timeoutMs: 600000, autoDetected: true });
  });
});

// ------------------------------------------------------------------ 编排器端到端（Mock LLM）

describe('交付回执 × 总控直驱任务（端到端，Mock LLM）', () => {
  let mockServer: http.Server;
  let workspaceDir = '';
  let taskId = '';
  let writeCalls = 0;
  const requests: any[] = [];
  const CHECK_LABEL = '产物内容检查';
  const CHECK_COMMAND =
    'node -e "const fs=require(\'fs\'); process.exit(fs.existsSync(\'DONE.md\') && fs.readFileSync(\'DONE.md\',\'utf8\').trim()===\'OK\' ? 0 : 1)"';

  function sseResponse(chunks: any[]): string {
    return chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n';
  }
  function toolResponse(name: string, args: Record<string, unknown>): string {
    return sseResponse([
      {
        choices: [
          {
            delta: {
              tool_calls: [
                { index: 0, id: `call_${name}`, type: 'function', function: { name, arguments: JSON.stringify(args) } },
              ],
            },
            finish_reason: 'tool_calls',
          },
        ],
      },
      { choices: [{ delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } },
    ]);
  }
  function textResponse(text: string): string {
    return sseResponse([
      { choices: [{ delta: { content: text }, finish_reason: null }] },
      { choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } },
    ]);
  }
  function decide(payload: any): string {
    const tools: string[] = (payload.tools || []).map((t: any) => t?.function?.name).filter(Boolean);
    const messages: any[] = payload.messages || [];
    // 只读验证子代理回合：提交一份通过的 record_verification 结论后结束本轮。
    if (tools.includes('record_verification')) {
      let lastUserIndex = -1;
      for (let i = messages.length - 1; i >= 0; i--) {
        if (messages[i]?.role === 'user') {
          lastUserIndex = i;
          break;
        }
      }
      let already = false;
      for (const m of messages.slice(lastUserIndex + 1)) {
        if (m?.role === 'assistant' && Array.isArray(m.tool_calls)) {
          for (const tc of m.tool_calls) {
            if (tc?.function?.name === 'record_verification') already = true;
          }
        }
      }
      if (!already) {
        return toolResponse('record_verification', {
          passed: true,
          summary: '只读验证通过：改动与任务目标一致，验证命令通过。',
          findings: [],
          commands: [{ command: CHECK_COMMAND, exitCode: 0, evidence: 'OK' }],
        });
      }
      return textResponse('验证完成，结论已提交。');
    }
    // 总控直驱：只有带 complete_task 的总控回合才推进交付；标题生成 / 记忆提炼等杂项调用一律回文本，
    // 避免把杂项回合误计为「交付写入」。
    if (tools.includes('complete_task')) {
      // 只统计最后一条 user 消息（开始任务 / 打回重做）之后本轮的调用，历次运行的对话历史不影响判断。
      let lastUserIndex = -1;
      for (let i = messages.length - 1; i >= 0; i--) {
        if (messages[i]?.role === 'user') {
          lastUserIndex = i;
          break;
        }
      }
      const called = new Set<string>();
      for (const m of messages.slice(lastUserIndex + 1)) {
        if (m?.role === 'assistant' && Array.isArray(m.tool_calls)) {
          for (const tc of m.tool_calls) {
            const name = tc?.function?.name;
            if (name) called.add(name);
          }
        }
      }
      if (!called.has('write')) {
        writeCalls++;
        // 第一次交付写坏内容（机器验证失败）；打回后写对内容（机器验证通过）。
        return toolResponse('write', { file_path: 'DONE.md', content: writeCalls >= 2 ? 'OK\n' : 'bad\n' });
      }
      if (!called.has('submit_verification')) {
        return toolResponse('submit_verification', {});
      }
      if (!called.has('complete_task')) {
        return toolResponse('complete_task', { summary: '已写入 DONE.md 并完成自检，等待用户验收。' });
      }
      return textResponse('任务已完成，等待验收。');
    }
    return textResponse('收到。');
  }
  const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
  async function waitFor<T>(fn: () => Promise<T | null | undefined | false>, timeoutMs = 60000): Promise<T> {
    const started = Date.now();
    let last: any = null;
    while (Date.now() - started < timeoutMs) {
      last = await fn();
      if (last) return last as T;
      await sleep(100);
    }
    throw new Error(`waitFor 超时，最后结果：${JSON.stringify(last)}`);
  }

  beforeAll(async () => {
    workspaceDir = path.join(tmpBase, 'ws-receipt-e2e');
    initRepo(workspaceDir, { 'README.md': '# receipt e2e workspace\n' });

    mockServer = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        if (!req.url || !req.url.includes('/chat/completions') || req.method !== 'POST') {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'not found' }));
          return;
        }
        let payload: any = {};
        try {
          payload = JSON.parse(raw || '{}');
        } catch {
          /* ignore */
        }
        requests.push(payload);
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
        res.end(decide(payload));
      });
    });
    await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', () => resolve()));
    const mockPort = (mockServer.address() as any).port;

    const createdProvider = await api('POST', '/providers', {
      name: 'Mock DeepSeek（回执端到端）',
      provider: 'deepseek',
      baseUrl: `http://127.0.0.1:${mockPort}/v1`,
      apiKey: 'sk-mock-receipt-e2e',
      models: [{ id: 'mock-chat', name: 'Mock Chat' }],
      defaultModel: 'mock-chat',
    });
    expect(createdProvider.status).toBe(201);
    const activated = await api('POST', `/providers/${createdProvider.data.provider.id}/activate`, { model: 'mock-chat' });
    expect(activated.status).toBe(200);

    // 通过设置页同一套 API 写入验证命令（仅这一条），覆盖自动探测。
    const settings = await api('PUT', '/receipts/settings', {
      enabled: true,
      commands: [{ command: CHECK_COMMAND, label: CHECK_LABEL }],
      timeoutMs: 60000,
    });
    expect(settings.status).toBe(200);

    const ws = await api('POST', '/workspaces', { path: workspaceDir, name: '回执端到端工作区' });
    expect([200, 201]).toContain(ws.status);
    const workspaceId = ws.data?.id ?? ws.data?.workspace?.id;
    expect(workspaceId).toBeTruthy();
    const created = await api('POST', '/tasks', {
      title: '回执与总控直驱端到端任务',
      description: '写入 DONE.md 并通过机器验证',
      agentId: 'builtin-assistant',
      workspaceId,
      boardId: 'board-default',
      isolation: false,
      autoFlow: true,
    });
    expect(created.status).toBe(201);
    taskId = created.data.task.id;
  });

  afterAll(async () => {
    try {
      await api('PUT', '/receipts/settings', { enabled: true, commands: null, timeoutMs: null });
    } catch {
      /* ignore */
    }
    await new Promise<void>((resolve) => {
      try {
        mockServer.close(() => resolve());
        (mockServer as any).closeAllConnections?.();
      } catch {
        resolve();
      }
    });
  });

  test('总控写入交付物并 complete_task 后进入待验收；回执按需生成，failed 不改写流程，打回修复后重新生成 verified', async () => {
    const w = await waitFor(async () => {
      const wf = (await api('GET', `/tasks/${taskId}/workflow`)).data?.workflow;
      return wf && wf.plan && wf.plan.status === 'completed' && wf.phase === 'awaiting_acceptance' && !wf.running ? wf : null;
    }, 90000);
    expect(w.phase).toBe('awaiting_acceptance');
    expect(w.acceptedAt).toBeNull();
    expect(w.plan.reworkCount).toBe(0);
    expect(w.steps).toEqual([]);
    expect(w.phases).toEqual([]);
    expect(writeCalls).toBe(1);
    expect(fs.readFileSync(path.join(workspaceDir, 'DONE.md'), 'utf8').trim()).toBe('bad');

    // 第一次按需生成回执：工作树 dirty（DONE.md 尚未提交），在真实工作目录执行检查并失败
    const first = await api('POST', `/tasks/${taskId}/receipt`, {});
    expect(first.status).toBe(201);
    const failed = first.data;
    expect(failed.status).toBe('failed');
    expect(failed.dirty).toBe(true);
    expect(failed.mode).toBe('cwd');
    expect(failed.noRepo).toBe(false);
    expect(failed.checks).toHaveLength(1);
    expect(failed.checks[0].label).toBe(CHECK_LABEL);
    expect(failed.checks[0].command).toBe(CHECK_COMMAND);
    expect(failed.checks[0].status).toBe('failed');
    expect(failed.checks[0].exitCode).toBe(1);
    expect(failed.summary).toContain('1/1');
    expect(verifyDeliveryReceipt(failed).valid).toBe(true);

    // 回执失败不改写新架构的任务流程：仍停留在待验收，不会自动返工
    const afterFailed = (await api('GET', `/tasks/${taskId}/workflow`)).data?.workflow;
    expect(afterFailed.phase).toBe('awaiting_acceptance');
    expect(afterFailed.plan.status).toBe('completed');
    expect(afterFailed.plan.reworkCount).toBe(0);
    const latestFailed = await api('GET', `/tasks/${taskId}/receipt`);
    expect(latestFailed.status).toBe(200);
    expect(latestFailed.data.id).toBe(failed.id);
    expect(latestFailed.data.status).toBe('failed');
    const failedDetail = await api('GET', `/receipts/${failed.id}`);
    expect(failedDetail.status).toBe(200);
    expect(failedDetail.data.status).toBe('failed');

    // 用户打回：把机器验证未通过的原因交给总控，由总控修正交付物并重新 complete_task
    const reworked = await api('POST', `/tasks/${taskId}/rework`, {
      reason: '机器验证未通过：DONE.md 内容应为 OK',
    });
    expect(reworked.status).toBe(200);
    expect(reworked.data.workflow.plan.reworkCount).toBe(1);
    const w2 = await waitFor(async () => {
      const wf = (await api('GET', `/tasks/${taskId}/workflow`)).data?.workflow;
      return wf &&
        writeCalls >= 2 &&
        wf.plan &&
        wf.plan.status === 'completed' &&
        wf.phase === 'awaiting_acceptance' &&
        !wf.running &&
        fs.readFileSync(path.join(workspaceDir, 'DONE.md'), 'utf8').trim() === 'OK'
        ? wf
        : null;
    }, 90000);
    expect(w2.plan.reworkCount).toBe(1);
    expect(w2.acceptedAt).toBeNull();
    expect(writeCalls).toBe(2);
    expect(fs.readFileSync(path.join(workspaceDir, 'DONE.md'), 'utf8').trim()).toBe('OK');

    // 提交修复后再生成回执：工作树干净，在临时 worktree（HEAD）中验证通过
    commitAll(workspaceDir, 'fix: DONE.md 内容改为 OK');
    const second = await api('POST', `/tasks/${taskId}/receipt`, {});
    expect(second.status).toBe(201);
    const verified = second.data;
    expect(verified.status).toBe('verified');
    expect(verified.clean).toBe(true);
    expect(verified.dirty).toBe(false);
    expect(verified.mode).toBe('worktree');
    expect(verified.noRepo).toBe(false);
    expect(verified.checks).toHaveLength(1);
    expect(verified.checks[0].label).toBe(CHECK_LABEL);
    expect(verified.checks[0].command).toBe(CHECK_COMMAND);
    expect(verified.checks[0].status).toBe('passed');
    expect(verified.checks[0].exitCode).toBe(0);
    expect(verified.commit).toBe(git(workspaceDir, 'rev-parse', 'HEAD'));
    expect(verifyDeliveryReceipt(verified).valid).toBe(true);

    // 回执历史：最新为 verified，之前是一次 failed（共 2 条，没有 inconclusive）
    const history = store.listDeliveryReceiptsByTask(taskId, 50);
    expect(history.map((r) => r.status)).toEqual(['verified', 'failed']);
    for (const r of history) {
      expect(r.taskId).toBe(taskId);
      expect(r.checks).toHaveLength(1);
      expect(r.checks[0].label).toBe(CHECK_LABEL);
      expect(r.checks[0].command).toBe(CHECK_COMMAND);
      expect(['worktree', 'cwd']).toContain(r.mode);
      expect(r.noRepo).toBe(false);
      expect(verifyDeliveryReceipt(r).valid).toBe(true);
    }

    // API：最新回执为 verified，且哈希可校验
    const latest = await api('GET', `/tasks/${taskId}/receipt`);
    expect(latest.status).toBe(200);
    expect(latest.data.id).toBe(verified.id);
    expect(latest.data.status).toBe('verified');
    const check = await api('POST', `/receipts/${verified.id}/verify`, {});
    expect(check.data.valid).toBe(true);

    // 统一事件流：总控两次确认完成 + 用户打回一次；回执失败不会伪造自动返工事件
    const evs = await api('GET', `/tasks/${taskId}/events`);
    expect(evs.status).toBe(200);
    const completedEvents = evs.data.events.filter((e: any) => e.type === 'info' && e.payload?.kind === 'task_completed');
    expect(completedEvents).toHaveLength(2);
    const reworks = evs.data.events.filter((e: any) => e.type === 'rework_requested');
    expect(reworks).toHaveLength(1);
    expect(reworks[0].actorName).toBe('你');
    expect(reworks[0].detail).toContain('机器验证未通过');
    expect(evs.data.events.filter((e: any) => e.type === 'rework_requested' && e.payload?.auto === true)).toHaveLength(0);

    // 工作区没有被回执验证破坏：临时工作树已清理，DONE.md 是最终提交内容
    expect(worktreeCount(workspaceDir)).toBe(1);
  });
});
