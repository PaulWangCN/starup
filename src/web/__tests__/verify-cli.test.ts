/**
 * 无头回执命令行 `starup verify` 测试。
 *
 * 覆盖：
 * - 库函数：参数解析、帮助文本、超时钳制、完整性 / 结论自洽校验、复验判定与错误分类；
 * - CLI 端到端：fresh 生成、--receipt 防篡改、--rerun 复验、--json / --out / --junit、退出码；
 * - 真实子进程：优先使用构建产物 dist/cli/starup.js（npm run build 后）；若尚未构建（CI 测试先于
 *   build），真实子进程测试回退到 ts-node，其余用例走进程内 runStarupCli 以控制耗时。
 *
 * 全部使用临时目录与临时 Git 仓库；不读写真实 .starup，不访问网络，不调用模型。
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawnSync } from 'child_process';
import {
  computeReceiptPayloadHash,
  receiptToJunit,
  receiptToJson,
  verifyDeliveryReceipt,
  type RawReceiptCheck,
} from '../receipt';
import type { DeliveryReceipt } from '../types';
import {
  VERIFY_EXIT_CODES,
  clampVerifyTimeoutMs,
  generateFreshReceipt,
  parseReceiptJson,
  probeWorkspaceGit,
  rerunReceipt,
  verifyExitCodeForStatus,
  verifyReceipt,
  verifyReceiptIntegrity,
} from '../verify';
import {
  helpText,
  parseStarupArgs,
  readStarupVersion,
  runStarupCli,
  type CliIo,
  type VerifyCommandOptions,
} from '../../cli/starup';

jest.setTimeout(120_000);

const repoRoot = path.resolve(__dirname, '..', '..', '..');
const distEntry = path.join(repoRoot, 'dist', 'cli', 'starup.js');
const srcEntry = path.join(repoRoot, 'src', 'cli', 'starup.ts');
const tsNodeBin = path.join(repoRoot, 'node_modules', 'ts-node', 'dist', 'bin.js');

type Json = any;

interface CliResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

interface RunOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeout?: number;
}

function packageJson(scripts: Record<string, string>): string {
  return `${JSON.stringify({ name: 'starup-verify-cli-fixture', version: '1.0.0', private: true, scripts }, null, 2)}\n`;
}

function gitRun(cwd: string, args: string[]): { status: number | null; stdout: string; stderr: string } {
  const res = spawnSync('git', ['-c', 'commit.gpgsign=false', ...args], {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
  });
  if (res.error) throw res.error;
  return { status: res.status, stdout: String(res.stdout ?? ''), stderr: String(res.stderr ?? '') };
}

function writeFile(dir: string, rel: string, content: string): void {
  const file = path.join(dir, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, 'utf8');
}

/** 初始化一个带初始提交的临时 Git 仓库（显式身份参数，不依赖也不写入用户全局配置）。 */
function initGitRepo(dir: string, files: Record<string, string>): void {
  fs.mkdirSync(dir, { recursive: true });
  const init = gitRun(dir, ['init', '-q', '-b', 'main']);
  if (init.status !== 0) throw new Error(`git init 失败：${init.stderr || init.stdout}`);
  for (const [rel, content] of Object.entries(files)) writeFile(dir, rel, content);
  // 用 -c 一次性传入身份与换行/签名设置，避免每个仓库多起 4 次 git 配置进程。
  const add = gitRun(dir, ['-c', 'core.autocrlf=false', 'add', '-A']);
  if (add.status !== 0) throw new Error(`git add 失败：${add.stderr}`);
  const commit = gitRun(dir, [
    '-c',
    'user.name=StarUp Verify CLI Tester',
    '-c',
    'user.email=verify-cli@starup.local',
    '-c',
    'commit.gpgsign=false',
    '-c',
    'core.autocrlf=false',
    'commit',
    '-q',
    '-m',
    'init fixture',
  ]);
  if (commit.status !== 0) throw new Error(`git commit 失败：${commit.stderr || commit.stdout}`);
}

function readJsonFile<T = Json>(file: string): T {
  return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
}

function parseStdout(res: CliResult): Json {
  const text = res.stdout.trim();
  expect(text.length).toBeGreaterThan(0);
  expect(text.startsWith('{')).toBe(true);
  return JSON.parse(text);
}

/** 进程内调用 CLI：捕获 stdout / stderr 与退出码，与子进程入口共享同一套逻辑。 */
async function invokeCli(args: string[], cwd: string, env?: NodeJS.ProcessEnv): Promise<CliResult> {
  let stdout = '';
  let stderr = '';
  const io: CliIo = {
    stdout: (chunk) => {
      stdout += chunk;
    },
    stderr: (chunk) => {
      stderr += chunk;
    },
    cwd,
    env: env ?? process.env,
  };
  const status = await runStarupCli(args, io);
  return { status, stdout, stderr };
}

/** 真实子进程：dist 可用则 node dist/cli/starup.js；否则 ts-node 直接跑 TS 入口。 */
function spawnCli(args: string[], opts: RunOptions = {}): CliResult {
  const useDist = fs.existsSync(distEntry);
  const nodeArgs = useDist
    ? [distEntry, ...args]
    : fs.existsSync(tsNodeBin)
      ? [tsNodeBin, '--transpile-only', srcEntry, ...args]
      : ['-r', path.join(repoRoot, 'node_modules', 'ts-node', 'register', 'transpile-only'), srcEntry, ...args];
  const res = spawnSync(process.execPath, nodeArgs, {
    cwd: opts.cwd ?? tmpBase,
    env: opts.env ?? process.env,
    encoding: 'utf8',
    windowsHide: true,
    timeout: opts.timeout ?? 60_000,
  });
  return { status: res.status, stdout: String(res.stdout ?? ''), stderr: String(res.stderr ?? ''), };
}

/**
 * 常规用例走进程内调用（与子进程入口共享同一套 runStarupCli 逻辑，避免几十次 Node 启动拖慢测试）；
 * 真实子进程入口由「真实子进程入口」套件用 spawnCli 单独覆盖。
 */
async function runCli(args: string[], opts: RunOptions = {}): Promise<CliResult> {
  return invokeCli(args, opts.cwd ?? tmpBase, opts.env);
}

// ------------------------------------------------------------------ 共享临时工作区

jest.setTimeout(120_000);
let tmpBase = '';
let artifacts = '';
let repoPass = '';
let repoFail = '';
let repoXml = '';
let repoRerun = '';
let repoFlip = '';
let gitCopy = '';
let plainDir = '';
let pkgNoGit = '';
let syntheticRepo = '';
let synthetic: DeliveryReceipt;

const passTest = `node -e "console.log('fixture-test-pass')"`;
const failTest = `node -e "console.error('boom-marker'); process.exit(3)"`;
const xmlTest = `node -e "console.log('xmlescape <tag> & ' + String.fromCharCode(34) + 'quote' + String.fromCharCode(34) + ' >'); process.exit(2)"`;
const rerunTest = `node -e "process.exit(require('fs').existsSync('FAIL') ? 1 : 0)"`;

beforeAll(async () => {
  tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'starup-verify-cli-'));
  artifacts = path.join(tmpBase, 'artifacts');
  fs.mkdirSync(artifacts, { recursive: true });

  repoPass = path.join(tmpBase, 'repo-pass');
  initGitRepo(repoPass, { 'package.json': packageJson({ test: passTest }), 'README.md': '# pass fixture\n' });

  repoFail = path.join(tmpBase, 'repo-fail');
  initGitRepo(repoFail, { 'package.json': packageJson({ test: failTest }), 'README.md': '# fail fixture\n' });

  repoXml = path.join(tmpBase, 'repo-xml');
  initGitRepo(repoXml, { 'package.json': packageJson({ test: xmlTest }), 'README.md': '# xml fixture\n' });

  repoRerun = path.join(tmpBase, 'repo-rerun');
  initGitRepo(repoRerun, { 'package.json': packageJson({ test: rerunTest }), 'README.md': '# rerun fixture\n' });

  repoFlip = path.join(tmpBase, 'repo-flip');
  initGitRepo(repoFlip, {
    'package.json': packageJson({ test: `node -e "process.exit(1)"` }),
    'README.md': '# flip fixture\n',
  });

  gitCopy = path.join(tmpBase, 'git-copy');
  initGitRepo(gitCopy, { 'package.json': packageJson({ test: rerunTest }), 'README.md': '# git copy fixture\n' });

  plainDir = path.join(tmpBase, 'plain-dir');
  fs.mkdirSync(plainDir, { recursive: true });

  pkgNoGit = path.join(tmpBase, 'pkg-no-git');
  fs.mkdirSync(pkgNoGit, { recursive: true });
  writeFile(pkgNoGit, 'package.json', packageJson({ test: `node -e "console.log('non-git-pass')"` }));

  // 纯函数用例共享的真实回执（用注入的 runCommand 快速生成，不启动子进程）。
  // 让该 Git 仓库带一个未跟踪文件：回执为 dirty 的 cwd 模式（clean=false, dirty=true, noRepo=false）。
  syntheticRepo = path.join(tmpBase, 'synthetic-repo');
  initGitRepo(syntheticRepo, { 'package.json': packageJson({ test: passTest }), 'README.md': '# synthetic\n' });
  writeFile(syntheticRepo, 'UNTRACKED_SYNTH.txt', 'dirty for synthetic receipt\n');
  synthetic = await generateFreshReceipt({
    workspaceDir: syntheticRepo,
    commands: ['echo synthetic-check'],
    runCommand: async (): Promise<RawReceiptCheck> => ({
      exitCode: 0,
      durationMs: 7,
      timedOut: false,
      output: 'synthetic-output',
    }),
  });
}, 90_000);

afterAll(() => {
  if (tmpBase && fs.existsSync(tmpBase)) {
    try {
      fs.rmSync(tmpBase, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
    } catch {
      /* 临时目录清理失败不影响测试结论 */
    }
  }
});

function rehash(receipt: DeliveryReceipt): DeliveryReceipt {
  const copy: DeliveryReceipt = { ...receipt };
  delete (copy as Partial<DeliveryReceipt>).payloadHash;
  copy.payloadHash = computeReceiptPayloadHash(copy);
  return copy;
}

// ================================================================== 1. 解析 / 帮助 / 版本 / 纯函数

describe('参数解析、帮助、版本与退出码映射', () => {
  it('parseStarupArgs：帮助与版本', () => {
    expect(parseStarupArgs(['--help'])).toEqual({ kind: 'help' });
    expect(parseStarupArgs(['-h'])).toEqual({ kind: 'help' });
    expect(parseStarupArgs(['help'])).toEqual({ kind: 'help' });
    expect(parseStarupArgs(['verify', '--help'])).toEqual({ kind: 'help' });
    expect(parseStarupArgs(['verify', '/some/dir', '-h'])).toEqual({ kind: 'help' });
    expect(parseStarupArgs(['--version'])).toEqual({ kind: 'version' });
    expect(parseStarupArgs(['-V'])).toEqual({ kind: 'version' });
    expect(parseStarupArgs(['version'])).toEqual({ kind: 'version' });
  });

  it('parseStarupArgs：verify 选项、重复 --command、= 写法、-- 与超时钳制', () => {
    const parsed = parseStarupArgs([
      'verify',
      '--command',
      'npm test',
      '--command=node -e "process.exit(0)"',
      '--json',
      '--timeout-ms',
      '50',
      '--out',
      'out/r.json',
      '--junit=out/j.xml',
      'work dir',
    ]);
    expect(parsed.kind).toBe('verify');
    if (parsed.kind !== 'verify') return;
    const options: VerifyCommandOptions = parsed.options;
    expect(options.workspaceDir).toBe('work dir');
    expect(options.commands).toEqual(['npm test', 'node -e "process.exit(0)"']);
    expect(options.json).toBe(true);
    expect(options.rerun).toBe(false);
    expect(options.timeoutMs).toBe(1000);
    expect(options.outFile).toBe('out/r.json');
    expect(options.junitFile).toBe('out/j.xml');

    const end = parseStarupArgs(['verify', '--json', '--', '-dash-dir']);
    expect(end.kind).toBe('verify');
    if (end.kind === 'verify') {
      expect(end.options.workspaceDir).toBe('-dash-dir');
      expect(end.options.commands).toEqual([]);
    }

    const receiptMode = parseStarupArgs(['verify', '--receipt', 'r.json', '--rerun', 'repo', '--json', '--timeout-ms=99999999']);
    expect(receiptMode.kind).toBe('verify');
    if (receiptMode.kind === 'verify') {
      expect(receiptMode.options.receiptFile).toBe('r.json');
      expect(receiptMode.options.rerun).toBe(true);
      expect(receiptMode.options.workspaceDir).toBe('repo');
      expect(receiptMode.options.timeoutMs).toBe(3_600_000);
    }
  });

  it('parseStarupArgs：用法错误返回 error，并携带 --json 标记', () => {
    const cases: Array<{ argv: string[]; json?: boolean; message: RegExp }> = [
      { argv: [], message: /缺少命令/ },
      { argv: ['deploy'], message: /未知命令：deploy/ },
      { argv: ['--nope'], message: /未知选项：--nope/ },
      { argv: ['verify', '--bogus', '--json'], json: true, message: /未知选项：--bogus/ },
      { argv: ['verify', '--command', '--json'], json: true, message: /--command 需要一个非空值/ },
      { argv: ['verify', '--command'], message: /--command 需要一个非空值/ },
      { argv: ['verify', '--command='], message: /--command 需要一个非空值/ },
      { argv: ['verify', '--json=1'], message: /--json 不接受参数值/ },
      { argv: ['verify', '--rerun=true'], message: /--rerun 不接受参数值/ },
      { argv: ['verify', '--json', '--receipt'], json: true, message: /--receipt 需要一个非空值/ },
      { argv: ['verify', '--timeout-ms', 'abc'], message: /--timeout-ms 必须是正整数/ },
      { argv: ['verify', '--json', '--timeout-ms', '0'], json: true, message: /--timeout-ms 必须是正整数/ },
      { argv: ['verify', '--timeout-ms', '1.5'], message: /--timeout-ms 必须是正整数/ },
      { argv: ['verify', '--rerun'], message: /--rerun 必须与 --receipt/ },
      { argv: ['verify', '--rerun', 'repo'], message: /--rerun 必须与 --receipt/ },
      { argv: ['verify', '--receipt', 'r.json', '--command', 'npm test'], message: /--command 只能用于生成新回执/ },
      { argv: ['verify', 'a', 'b'], message: /只能指定一个工作区目录/ },
      { argv: ['verify', '--out', 'same.txt', '--junit', 'same.txt'], message: /不能指向同一个文件/ },
      { argv: ['verify', '--out=same.txt', '--junit', './same.txt', '--json'], json: true, message: /不能指向同一个文件/ },
    ];
    for (const c of cases) {
      const parsed = parseStarupArgs(c.argv);
      expect(parsed.kind).toBe('error');
      if (parsed.kind === 'error') {
        expect(parsed.message).toMatch(c.message);
        expect(parsed.json).toBe(!!c.json);
      }
    }

    const commands = ['verify'];
    for (let i = 0; i < 21; i++) commands.push('--command', `echo ${i}`);
    const tooMany = parseStarupArgs(commands);
    expect(tooMany.kind).toBe('error');
    if (tooMany.kind === 'error') expect(tooMany.message).toMatch(/最多重复 20 次/);
  });

  it('帮助文本写明用法、选项与退出码约定', () => {
    const help = helpText();
    for (const needle of [
      'starup verify [workspaceDir] [options]',
      'starup verify --receipt <file> [options]',
      'starup verify --receipt <file> --rerun [workspaceDir] [options]',
      '--command <cmd>',
      '--receipt <file>',
      '--rerun',
      '--timeout-ms <ms>',
      '--json',
      '--out <file>',
      '--junit <file>',
      '0   verified',
      '1   failed',
      '2   inconclusive',
      '64  用法错误',
      '70  内部错误',
    ]) {
      expect(help).toContain(needle);
    }
  });

  it('退出码映射与超时钳制', () => {
    expect(VERIFY_EXIT_CODES).toEqual({ verified: 0, failed: 1, inconclusive: 2, usage: 64, internal: 70 });
    expect(verifyExitCodeForStatus('verified')).toBe(0);
    expect(verifyExitCodeForStatus('failed')).toBe(1);
    expect(verifyExitCodeForStatus('inconclusive')).toBe(2);
    expect(clampVerifyTimeoutMs(50)).toBe(1000);
    expect(clampVerifyTimeoutMs(1200.4)).toBe(1200);
    expect(clampVerifyTimeoutMs(9_999_999)).toBe(3_600_000);
    expect(clampVerifyTimeoutMs(Number.NaN)).toBe(600_000);
    expect(clampVerifyTimeoutMs(Number.POSITIVE_INFINITY)).toBe(600_000);
  });

  it('解析回执 JSON：结构非法时给出清晰错误', () => {
    for (const bad of ['', '{not json', 'null', '[]', '"text"', '{}', '{"status":"unknown","checks":[]}']) {
      const parsed = parseReceiptJson(bad);
      expect(parsed.ok).toBe(false);
      if (!parsed.ok) expect(parsed.error.length).toBeGreaterThan(0);
    }
    const notCheck = parseReceiptJson(JSON.stringify({ status: 'verified', checks: [{ label: 'x' }] }));
    expect(notCheck.ok).toBe(false);
    if (!notCheck.ok) expect(notCheck.error).toMatch(/command/);
    const ok = parseReceiptJson(JSON.stringify(synthetic));
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(ok.receipt.id).toBe(synthetic.id);
  });

  it('verifyReceipt / verifyReceiptIntegrity：完整性、篡改与结论自洽', () => {
    expect(synthetic.status).toBe('verified');
    expect(synthetic.noRepo).toBe(false);
    expect(synthetic.mode).toBe('cwd');
    expect(synthetic.clean).toBe(false);
    expect(synthetic.dirty).toBe(true);
    const ok = verifyDeliveryReceipt(synthetic);
    expect(ok.valid).toBe(true);
    const validIntegrity = verifyReceiptIntegrity(synthetic);
    expect(validIntegrity).toMatchObject({ valid: true, actual: ok.actual, expected: ok.expected });
    expect(validIntegrity.problems).toEqual([]);
    const report = verifyReceipt(synthetic);
    expect(report).toMatchObject({ mode: 'verify', status: 'verified', exitCode: 0, integrityValid: true });

    // 任何影响结论的字段被改动（未重算哈希）→ 完整性失败、退出码 1。
    const check = synthetic.checks[0];
    const tampered: Array<[string, DeliveryReceipt]> = [
      ['status', { ...synthetic, status: 'failed' }],
      ['summary', { ...synthetic, summary: 'tampered summary' }],
      ['reason', { ...synthetic, reason: 'tampered reason' }],
      ['commit', { ...synthetic, commit: 'f'.repeat(40) }],
      ['branch', { ...synthetic, branch: 'evil-branch' }],
      ['dirty', { ...synthetic, dirty: false }],
      ['cwd', { ...synthetic, cwd: '/tmp/another-workspace' }],
      ['createdAt', { ...synthetic, createdAt: synthetic.createdAt + 1 }],
      ['checks[0].exitCode', { ...synthetic, checks: [{ ...check, exitCode: 9 }] }],
      ['checks[0].status', { ...synthetic, checks: [{ ...check, status: 'failed' }] }],
      ['checks[0].output', { ...synthetic, checks: [{ ...check, output: 'tampered output' }] }],
      ['checks[0].command', { ...synthetic, checks: [{ ...check, command: 'echo tampered' }] }],
      ['checks 顺序', { ...synthetic, checks: [...synthetic.checks, { ...check, command: 'echo injected' }] }],
      ['payloadHash 被替换', { ...synthetic, payloadHash: '0'.repeat(64) }],
    ];
    for (const [name, receipt] of tampered) {
      const hash = verifyDeliveryReceipt(receipt);
      expect(hash.valid).toBe(false);
      const integrity = verifyReceiptIntegrity(receipt);
      expect(integrity.valid).toBe(false);
      const rep = verifyReceipt(receipt);
      expect(rep.status).toBe('failed');
      expect(rep.exitCode).toBe(1);
      expect(rep.integrityValid).toBe(false);
      expect(rep.problems.length).toBeGreaterThan(0);
      if (name === 'payloadHash 被替换') expect(rep.problems.join('；')).toContain('payloadHash');
    }
    const missingHash: DeliveryReceipt = { ...synthetic };
    delete (missingHash as Partial<DeliveryReceipt>).payloadHash;
    expect(verifyReceipt(missingHash)).toMatchObject({ status: 'failed', exitCode: 1, integrityValid: false });
    expect(verifyReceiptIntegrity(missingHash).problems.join('；')).toContain('缺少 payloadHash');

    // 即使有人重算哈希，结论自相矛盾仍判无效。
    const contradiction1 = rehash({ ...synthetic, status: 'failed' });
    expect(verifyDeliveryReceipt(contradiction1).valid).toBe(true);
    const r1 = verifyReceipt(contradiction1);
    expect(r1).toMatchObject({ status: 'failed', exitCode: 1, integrityValid: false });
    expect(r1.problems.join('；')).toMatch(/没有任何失败检查/);

    const contradiction2 = rehash({ ...synthetic, checks: [{ ...check, status: 'failed', exitCode: 1 }], status: 'verified' });
    const r2 = verifyReceipt(contradiction2);
    expect(r2).toMatchObject({ status: 'failed', exitCode: 1, integrityValid: false });
    expect(r2.problems.join('；')).toMatch(/并非所有检查都是 passed/);

    const contradiction3 = rehash({ ...synthetic, status: 'inconclusive', checks: [{ ...check, status: 'failed', exitCode: 1 }] });
    const r3 = verifyReceipt(contradiction3);
    expect(r3.integrityValid).toBe(false);
    expect(r3.problems.join('；')).toMatch(/存在失败检查/);

    const contradiction4 = rehash({ ...synthetic, status: 'inconclusive', checks: [] });
    expect(verifyReceipt(contradiction4)).toMatchObject({ status: 'inconclusive', exitCode: 2, integrityValid: true });

    // clean 与 dirty 同时为 true / worktree 却非干净树：自相矛盾。
    expect(verifyReceipt(rehash({ ...synthetic, dirty: true })).integrityValid).toBe(true); // cwd 模式可 dirty
    expect(verifyReceipt(rehash({ ...synthetic, clean: true, dirty: true })).integrityValid).toBe(false);
    expect(verifyReceipt(rehash({ ...synthetic, mode: 'worktree' })).integrityValid).toBe(false);
    expect(verifyReceipt(rehash({ ...synthetic, mode: 'worktree', commit: null })).integrityValid).toBe(false);

    // 合法的 failed / inconclusive 回执按自身状态映射退出码。
    const failedReceipt = rehash({
      ...synthetic,
      status: 'failed',
      checks: [{ ...check, status: 'failed', exitCode: 1 }],
      summary: 'failed fixture',
    });
    expect(verifyReceipt(failedReceipt)).toMatchObject({ status: 'failed', exitCode: 1, integrityValid: true });
    const inconclusive = verifyReceipt(rehash({ ...synthetic, status: 'inconclusive', checks: [] }));
    expect(inconclusive).toMatchObject({ status: 'inconclusive', exitCode: 2, integrityValid: true });
  });

  it('rerunReceipt 库：检查无法执行 → inconclusive，并对超时做钳制', async () => {
    const seenTimeouts: number[] = [];
    const report = await rerunReceipt({
      receipt: synthetic,
      workspaceDir: tmpBase,
      timeoutMs: 50, // 钳制为 1000
      probeGit: async () => ({ isRepo: true, branch: 'main', commit: synthetic.commit, dirty: false, reason: '' }),
      runCommand: async (_command, _cwd, _env, timeoutMs) => {
        seenTimeouts.push(timeoutMs);
        return { exitCode: null, durationMs: 3, timedOut: false, output: 'spawn failed' };
      },
    });
    expect(seenTimeouts).toEqual([1000]);
    expect(report).toMatchObject({
      mode: 'rerun',
      status: 'inconclusive',
      exitCode: 2,
      integrityValid: true,
      timeoutMs: 1000,
      timeoutSource: 'option',
    });
    expect(report.checks[0]).toMatchObject({ recordedPassed: true, rerunPassed: false, matched: false, rerunStatus: 'error' });
    expect(report.summary).toContain('未能正常执行');

    // 默认超时：不传 timeoutMs 时使用 DEFAULT_RECEIPT_TIMEOUT_MS（600000）。
    const defaulted: number[] = [];
    const second = await rerunReceipt({
      receipt: synthetic,
      workspaceDir: tmpBase,
      env: {},
      probeGit: async () => ({ isRepo: true, branch: 'main', commit: synthetic.commit, dirty: true, reason: '' }),
      runCommand: async (_command, _cwd, _env, timeoutMs) => {
        defaulted.push(timeoutMs);
        return { exitCode: 0, durationMs: 1, timedOut: false, output: 'synthetic-output' };
      },
    });
    expect(defaulted).toEqual([600_000]);
    expect(second).toMatchObject({ status: 'verified', exitCode: 0, timeoutMs: 600_000, timeoutSource: 'default' });
  });
});

// ================================================================== 2. fresh 模式

describe('fresh 模式：生成新回执与真实检查', () => {
  it('有检查通过 → verified，退出码 0；--json / --out / --junit 内容一致', async () => {
    const outFile = path.join(artifacts, 'pass-receipt.json');
    const junitFile = path.join(artifacts, 'pass-junit.xml');
    const res = await runCli(['verify', repoPass, '--json', '--out', outFile, '--junit', junitFile]);

    expect(res.status).toBe(0);
    const parsed = parseStdout(res);
    expect(parsed.status).toBe('verified');
    expect(parsed.noRepo).toBe(false);
    expect(parsed.branch).toBe('main');
    expect(/^[0-9a-f]{40}$/.test(parsed.commit)).toBe(true);
    expect(parsed.clean).toBe(true);
    expect(parsed.dirty).toBe(false);
    expect(parsed.taskId).toBeNull();
    expect(parsed.checks).toHaveLength(1);
    expect(parsed.checks[0].command).toMatch(/npm (run )?test/);
    expect(parsed.checks[0].status).toBe('passed');
    expect(parsed.checks[0].exitCode).toBe(0);
    expect(parsed.checks[0].output).toContain('fixture-test-pass');
    expect(parsed.summary).toContain('1 项检查全部通过');
    expect(/^[0-9a-f]{64}$/.test(parsed.payloadHash)).toBe(true);
    expect(verifyDeliveryReceipt(parsed).valid).toBe(true);
    expect(verifyReceiptIntegrity(parsed)).toMatchObject({ valid: true, problems: [] });

    // --out 与 --json 输出同一份回执；stdout 只有一个 JSON 对象，可被 JSON.parse 直接消费。
    const outText = fs.readFileSync(outFile, 'utf8');
    expect(outText).toBe(res.stdout);
    expect(readJsonFile(outFile)).toEqual(parsed);

    // --junit 结构：1 个通过用例、无失败/跳过，带 payloadHash 与状态属性。
    const xml = fs.readFileSync(junitFile, 'utf8');
    expect(xml).toBe(receiptToJunit(parsed));
    expect(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>')).toBe(true);
    expect(xml).toContain('<testsuites name="StarUp Delivery Receipt" tests="1" failures="0" errors="0" skipped="0"');
    expect(xml).toContain('<testsuite ');
    expect(xml).toContain('<testcase name="1. ');
    expect(xml).toContain(`classname="${parsed.checks[0].command}"`);
    expect(xml).toContain(`<property name="payloadHash" value="${parsed.payloadHash}"/>`);
    expect(xml).toContain('<property name="status" value="verified"/>');
    expect(xml).not.toContain('<failure');
    expect(xml).not.toContain('<error');
    expect(xml.trimEnd().endsWith('</testsuites>')).toBe(true);
  });

  it('人类可读摘要（默认输出）不混入 JSON，退出码 0', async () => {
    // 非 Git 目录 + 显式命令：无需临时 worktree，快速覆盖 verified 的人类可读格式。
    const res = await invokeCli(['verify', plainDir, '--command', 'node -e "console.log(1)"'], tmpBase);
    expect(res.status).toBe(0);
    expect(res.stdout).toContain('StarUp 交付回执');
    expect(res.stdout).toContain('verified');
    expect(res.stdout).toContain('非 Git 仓库（noRepo=true）');
    expect(res.stdout).toContain('✓');
    expect(res.stdout).toContain('退出码:      0');
    expect(() => JSON.parse(res.stdout)).toThrow();
  });

  it('有检查失败 → failed，退出码 1；--junit 写出 failure 且含检查输出', async () => {
    const junitFile = path.join(artifacts, 'fail-junit.xml');
    const res = await runCli(['verify', repoFail, '--json', '--junit', junitFile]);
    expect(res.status).toBe(1);
    const parsed = parseStdout(res);
    expect(parsed.status).toBe('failed');
    expect(parsed.checks).toHaveLength(1);
    expect(parsed.checks[0].status).toBe('failed');
    expect(typeof parsed.checks[0].exitCode).toBe('number');
    expect(parsed.checks[0].exitCode).not.toBe(0);
    expect(parsed.checks[0].output).toContain('boom-marker');
    expect(verifyDeliveryReceipt(parsed).valid).toBe(true);
    expect(verifyReceiptIntegrity(parsed).valid).toBe(true);
    expect(verifyReceipt(parsed)).toMatchObject({ status: 'failed', exitCode: 1, integrityValid: true });
    const xml = fs.readFileSync(junitFile, 'utf8');
    expect(xml).toBe(receiptToJunit(parsed));
    expect(xml).toContain('failures="1" errors="0" skipped="0"');
    expect(xml).toContain('<failure ');
    expect(xml).toContain('type="CommandFailed"');
    expect(xml).toContain('boom-marker');
  });

  it('人类可读摘要：失败检查显示退出码与输出尾部，退出码 1', async () => {
    const res = await invokeCli(
      ['verify', plainDir, '--command', `node -e "console.error('boom-marker'); process.exit(3)"`],
      tmpBase
    );
    expect(res.status).toBe(1);
    expect(res.stdout).toContain('StarUp 交付回执');
    expect(res.stdout).toContain('failed（退出码');
    expect(res.stdout).toContain('boom-marker');
    expect(res.stdout).toContain('退出码:      1');
    expect(res.stdout).not.toContain('"checks"');
    expect(res.stderr).toBe('');
  });

  it('JUnit 输出对特殊字符做 XML 转义（< > & "）', async () => {
    const junitFile = path.join(artifacts, 'xml-junit.xml');
    const res = await runCli(['verify', repoXml, '--json', '--junit', junitFile]);
    expect(res.status).toBe(1);
    const parsed = parseStdout(res);
    expect(parsed.status).toBe('failed');
    expect(parsed.checks[0].output).toContain('xmlescape <tag> & "quote" >');
    const xml = fs.readFileSync(junitFile, 'utf8');
    expect(xml).toBe(receiptToJunit(parsed));
    expect(xml).toContain('xmlescape &lt;tag&gt; &amp; &quot;quote&quot; &gt;');
    expect(xml).not.toContain('<tag>');
    expect(xml).not.toContain('xmlescape <tag>');
    expect(xml).toContain('failures="1"');
    expect(xml).toContain('<failure ');
    expect(xml).toContain('type="CommandFailed"');
  });

  it('无可用检查（非 Git 空目录）→ inconclusive，退出码 2；不创建数据目录', async () => {
    const env: NodeJS.ProcessEnv = { ...process.env, STARUP_DATA_DIR: path.join(tmpBase, 'must-not-be-created') };
    const res = await runCli(['verify', plainDir, '--json'], { env });
    expect(res.status).toBe(2);
    const parsed = parseStdout(res);
    expect(parsed.status).toBe('inconclusive');
    expect(parsed.checks).toEqual([]);
    expect(parsed.noRepo).toBe(true);
    expect(parsed.summary).toContain('无法判定');
    expect(verifyReceipt(parsed)).toMatchObject({ status: 'inconclusive', exitCode: 2, integrityValid: true });
    expect(fs.existsSync(env.STARUP_DATA_DIR as string)).toBe(false);
    expect(fs.existsSync(path.join(plainDir, '.starup'))).toBe(false);
  });

  it('非 Git 目录但 package.json 有可运行检查 → 如实标记 noRepo 并执行真实检查', async () => {
    const res = await runCli(['verify', pkgNoGit, '--json']);
    expect(res.status).toBe(0);
    const parsed = parseStdout(res);
    expect(parsed.status).toBe('verified');
    expect(parsed.noRepo).toBe(true);
    expect(parsed.clean).toBe(false);
    expect(parsed.dirty).toBe(false);
    expect(parsed.checks[0].output).toContain('non-git-pass');
    expect(parsed.mode).toBe('cwd');
    expect(verifyReceiptIntegrity(parsed).valid).toBe(true);
  });

  it('--command 覆盖自动探测、可重复，且任一失败即 failed；输出不含敏感环境变量', async () => {
    const secret = 'starup-super-secret-token-xyz-9f3a';
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      MY_API_KEY: secret,
      STARUP_VERIFY_NORMAL: 'visible-normal',
    };
    const printEnv =
      `node -e "console.log('secret=[' + (process.env.MY_API_KEY || 'stripped') + '] normal=' + (process.env.STARUP_VERIFY_NORMAL || 'missing'))"`;
    const ok = await runCli(['verify', repoPass, '--json', '--command', printEnv], { env });
    expect(ok.status).toBe(0);
    expect(ok.stdout).not.toContain(secret);
    expect(ok.stderr).not.toContain(secret);
    const okParsed = parseStdout(ok);
    expect(okParsed.checks).toHaveLength(1);
    expect(okParsed.checks[0].command).toBe(printEnv);
    expect(okParsed.checks[0].output).toContain('secret=[stripped]');
    expect(okParsed.checks[0].output).toContain('normal=visible-normal');
    expect(JSON.stringify(okParsed)).not.toContain(secret);

    // 重复 --command：一个通过一个失败 → failed(1)，两项都真实执行。
    const mixed = await runCli([
      'verify',
      repoPass,
      '--json',
      '--command',
      `node -e "process.exit(0)"`,
      '--command',
      `node -e "console.log('second-check-output'); process.exit(5)"`,
    ]);
    expect(mixed.status).toBe(1);
    const mixedParsed = parseStdout(mixed);
    expect(mixedParsed.status).toBe('failed');
    expect(mixedParsed.checks.map((c: Json) => c.status)).toEqual(['passed', 'failed']);
    expect(mixedParsed.checks[1].output).toContain('second-check-output');
  });

  it('真实执行超时（1s 下限）→ failed 且 timedOut=true', async () => {
    const res = await runCli([
      'verify',
      plainDir,
      '--json',
      '--timeout-ms',
      '50',
      '--command',
      `node -e "setTimeout(() => {}, 4000)"`,
    ]);
    expect(res.status).toBe(1);
    const parsed = parseStdout(res);
    expect(parsed.status).toBe('failed');
    expect(parsed.checks[0].timedOut).toBe(true);
    expect(parsed.checks[0].status).toBe('failed');
    expect(parsed.checks[0].exitCode).toBeNull();
  });

  it('用法错误：未知选项 / 不存在的工作区 / 非法超时 / 非法组合 → 64，--json 仍为结构化 JSON', async () => {
    const cases: Array<{ args: string[]; json: boolean; pattern: RegExp }> = [
      { args: [], json: false, pattern: /缺少命令/ },
      { args: ['deploy'], json: false, pattern: /未知命令：deploy/ },
      { args: ['deploy', '--json'], json: true, pattern: /未知命令：deploy/ },
      { args: ['verify', '--bogus'], json: false, pattern: /未知选项：--bogus/ },
      { args: ['verify', '--json', '--bogus'], json: true, pattern: /未知选项：--bogus/ },
      { args: ['verify', '--data-dir', path.join(tmpBase, 'data')], json: false, pattern: /未知选项：--data-dir/ },
      { args: ['verify', '--json', '--data-dir', path.join(tmpBase, 'data')], json: true, pattern: /未知选项：--data-dir/ },
      { args: ['verify', '--json', '--receipt'], json: true, pattern: /--receipt 需要一个非空值/ },
      { args: ['verify', '--json', '--timeout-ms', 'abc'], json: true, pattern: /--timeout-ms 必须是正整数/ },
      { args: ['verify', '--json', '--timeout-ms', '0'], json: true, pattern: /--timeout-ms 必须是正整数/ },
      { args: ['verify', '--json', '--rerun'], json: true, pattern: /--rerun 必须与 --receipt/ },
      { args: ['verify', '--json', '--receipt', 'x.json', '--command', 'npm test'], json: true, pattern: /--command 只能用于生成新回执/ },
      { args: ['verify', '--json', '--out', 'same', '--junit', 'same'], json: true, pattern: /不能指向同一个文件/ },
      { args: ['verify', path.join(tmpBase, 'no-such-dir'), '--json'], json: true, pattern: /工作区目录不存在/ },
      { args: ['verify', path.join(tmpBase, 'no-such-dir'), '--rerun', '--receipt', 'x.json'], json: false, pattern: /工作区目录不存在/ },
      { args: ['verify', repoPass, plainDir, '--json'], json: true, pattern: /只能指定一个工作区目录/ },
    ];
    for (const c of cases) {
      const res = await runCli(c.args);
      expect(res.status).toBe(64);
      if (c.json) {
        const parsed = parseStdout(res);
        expect(parsed.exitCode).toBe(64);
        expect(parsed.error).toMatch(c.pattern);
        expect(res.stderr).toMatch(c.pattern);
      } else {
        expect(res.stdout).toBe('');
        expect(res.stderr).toMatch(c.pattern);
      }
    }
    expect(fs.existsSync(path.join(tmpBase, 'data'))).toBe(false);
  });
});

// ================================================================== 3. --receipt 完整性校验

describe('--receipt：完整性校验与防篡改', () => {
  let receiptFile = '';
  let receipt: DeliveryReceipt;

  beforeAll(async () => {
    receiptFile = path.join(artifacts, 'integrity-receipt.json');
    // 用注入 runCommand 生成一份格式/哈希完全真实的有效回执（免去启动 npm 的开销）。
    receipt = await generateFreshReceipt({
      workspaceDir: syntheticRepo,
      commands: ['echo integrity-check'],
      runCommand: async (): Promise<RawReceiptCheck> => ({
        exitCode: 0,
        durationMs: 5,
        timedOut: false,
        output: 'integrity-output',
      }),
    });
    fs.writeFileSync(receiptFile, receiptToJson(receipt), 'utf8');
    expect(receipt.status).toBe('verified');
  }, 60_000);

  it('有效回执：退出码 0，--json 报告完整，--out / --junit 落盘正确', async () => {
    const outFile = path.join(artifacts, 'verify-report.json');
    const junitFile = path.join(artifacts, 'verify-junit.xml');
    const res = await runCli([
      'verify',
      '--receipt',
      receiptFile,
      '--json',
      '--out',
      outFile,
      '--junit',
      junitFile,
    ]);
    expect(res.status).toBe(0);
    const report = parseStdout(res);
    expect(report).toMatchObject({
      mode: 'verify',
      status: 'verified',
      exitCode: 0,
      integrityValid: true,
      receiptId: receipt.id,
      receiptStatus: 'verified',
      payloadHash: receipt.payloadHash,
    });
    expect(report.problems).toEqual([]);
    expect(report.expected).toBe(receipt.payloadHash);
    expect(report.actual).toBe(receipt.payloadHash);
    expect(report.receipt).toEqual(receipt);
    expect(res.stderr).toBe('');

    const outText = fs.readFileSync(outFile, 'utf8');
    expect(outText).toBe(res.stdout);
    expect(readJsonFile(outFile)).toEqual(report);
    // --junit 写读入回执的检查（而不是校验报告）。
    expect(fs.readFileSync(junitFile, 'utf8')).toBe(receiptToJunit(receipt));
  });

  it('人类可读摘要：有效回执包含完整性与退出码', async () => {
    const res = await invokeCli(['verify', '--receipt', receiptFile], tmpBase);
    expect(res.status).toBe(0);
    expect(res.stdout).toContain('完整性');
    expect(res.stdout).toContain('有效');
    expect(res.stdout).toContain('verified');
    expect(res.stdout).toContain('退出码:      0');
    expect(res.stdout).toContain(receipt.payloadHash);
  });

  it('篡改任意结论字段（未重算哈希）→ 退出码 1，完整性失败；不写出 --junit', async () => {
    const tampered: DeliveryReceipt = { ...receipt, summary: `${receipt.summary}（被篡改）` };
    const tamperedFile = path.join(artifacts, 'tampered-receipt.json');
    fs.writeFileSync(tamperedFile, `${JSON.stringify(tampered, null, 2)}\n`, 'utf8');
    // 被篡改的回执与原始回执的期望哈希确实不同（防止误用旧回执）。
    expect(computeReceiptPayloadHash(tampered)).not.toBe(receipt.payloadHash);
    const outFile = path.join(artifacts, 'tampered-report.json');
    const junitFile = path.join(artifacts, 'tampered-junit.xml');
    const res = await runCli([
      'verify',
      '--receipt',
      tamperedFile,
      '--json',
      '--out',
      outFile,
      '--junit',
      junitFile,
    ]);
    expect(res.status).toBe(1);
    const report = parseStdout(res);
    expect(report).toMatchObject({
      mode: 'verify',
      status: 'failed',
      exitCode: 1,
      integrityValid: false,
      receiptId: receipt.id,
      payloadHash: receipt.payloadHash,
    });
    expect(report.problems.join('；')).toContain('payloadHash');
    expect(report.expected).toBe(computeReceiptPayloadHash(tampered));
    expect(report.actual).toBe(tampered.payloadHash);
    expect(readJsonFile(outFile)).toEqual(report);
    expect(res.stderr).toContain('未写出 --junit');
    expect(fs.existsSync(junitFile)).toBe(false);
  });

  it('CLI 校验多种篡改文件（status / checks / commit / 删除 payloadHash / 重算哈希后的矛盾结论）→ 全部退出码 1', async () => {
    const check = receipt.checks[0];
    const variants: Array<[string, DeliveryReceipt]> = [
      ['status 篡改', { ...receipt, status: 'inconclusive' }],
      ['exitCode 篡改', { ...receipt, checks: [{ ...check, exitCode: 7 }] }],
      ['output 篡改', { ...receipt, checks: [{ ...check, output: 'fake output' }] }],
      ['commit 篡改', { ...receipt, commit: '0'.repeat(40) }],
      ['dirty 篡改', { ...receipt, dirty: false }],
      ['summary 篡改', { ...receipt, summary: 'looks good' }],
      ['payloadHash 删除', (() => {
        const copy: DeliveryReceipt = { ...receipt };
        delete (copy as Partial<DeliveryReceipt>).payloadHash;
        return copy;
      })()],
      ['重算哈希但声明 failed', rehash({ ...receipt, status: 'failed' })],
      ['重算哈希但把检查改为 failed', rehash({ ...receipt, checks: [{ ...check, status: 'failed', exitCode: 1 }] })],
    ];
    for (let i = 0; i < variants.length; i++) {
      const [name, variant] = variants[i];
      const file = path.join(artifacts, `tamper-variant-${i}.json`);
      fs.writeFileSync(file, JSON.stringify(variant, null, 2), 'utf8');
      const res = await runCli(['verify', '--receipt', file, '--json']);
      expect({ name, status: res.status }).toEqual({ name, status: 1 });
      const report = parseStdout(res);
      expect(report.integrityValid).toBe(false);
      expect(report.status).toBe('failed');
      expect(report.exitCode).toBe(1);
      expect(report.problems.length).toBeGreaterThan(0);
    }
  });

  it('人类可读校验报告在篡改时明确提示无效与问题', async () => {
    const tampered = { ...receipt, summary: 'tampered human' };
    const file = path.join(artifacts, 'tampered-human.json');
    fs.writeFileSync(file, JSON.stringify(tampered, null, 2), 'utf8');
    const res = await invokeCli(['verify', '--receipt', file], tmpBase);
    expect(res.status).toBe(1);
    expect(res.stdout).toContain('无效');
    expect(res.stdout).toContain('payloadHash');
    expect(res.stdout).toContain('退出码:      1');
  });

  it('被篡改（尤其检查命令）的回执 --rerun 时绝不执行命令，退出码 1', async () => {
    const marker = path.join(repoRerun, 'VERIFY_PWNED');
    expect(fs.existsSync(marker)).toBe(false);
    const tampered: DeliveryReceipt = {
      ...receipt,
      checks: [
        {
          ...receipt.checks[0],
          command: `node -e "require('fs').writeFileSync('VERIFY_PWNED','pwned')"`,
        },
      ],
    };
    const file = path.join(artifacts, 'tampered-rerun.json');
    fs.writeFileSync(file, JSON.stringify(tampered, null, 2), 'utf8');
    const res = await runCli(['verify', '--receipt', file, '--rerun', repoRerun, '--json']);
    expect(res.status).toBe(1);
    const report = parseStdout(res);
    expect(report).toMatchObject({
      mode: 'rerun',
      status: 'failed',
      exitCode: 1,
      integrityValid: false,
      checks: [],
      mismatches: 0,
    });
    expect(report.git.reason).toContain('未执行任何命令');
    expect(report.summary).toContain('未执行复验');
    expect(fs.existsSync(marker)).toBe(false);
  });

  it('非法回执文件（缺失 / 非法 JSON / 结构非法 / 目录）→ 用法错误 64', async () => {
    const badJson = path.join(artifacts, 'bad.json');
    fs.writeFileSync(badJson, '{ not json', 'utf8');
    const badShape = path.join(artifacts, 'bad-shape.json');
    fs.writeFileSync(badShape, JSON.stringify({ status: 'verified' }), 'utf8');
    const missing = path.join(artifacts, 'does-not-exist.json');
    const cases: Array<[string[], RegExp]> = [
      [['verify', '--receipt', missing, '--json'], /无法读取回执文件/],
      [['verify', '--receipt', badJson, '--json'], /回执文件无效/],
      [['verify', '--receipt', badShape, '--json'], /回执文件无效/],
      [['verify', '--receipt', artifacts, '--json'], /回执路径不是文件/],
      [['verify', '--receipt', missing, '--rerun', repoRerun, '--json'], /无法读取回执文件/],
    ];
    for (const [args, pattern] of cases) {
      const res = await runCli(args);
      expect(res.status).toBe(64);
      const parsed = parseStdout(res);
      expect(parsed.exitCode).toBe(64);
      expect(parsed.error).toMatch(pattern);
    }
  });

  it('有效但记录为 failed / inconclusive 的回执按自身状态返回 1 / 2', async () => {
    const failedFile = path.join(artifacts, 'failed-receipt.json');
    const failedReceipt = await generateFreshReceipt({
      workspaceDir: syntheticRepo,
      commands: ['echo failing-integrity-check'],
      runCommand: async (): Promise<RawReceiptCheck> => ({
        exitCode: 9,
        durationMs: 5,
        timedOut: false,
        output: 'failed-output',
      }),
    });
    expect(failedReceipt.status).toBe('failed');
    fs.writeFileSync(failedFile, receiptToJson(failedReceipt), 'utf8');
    const failedRes = await runCli(['verify', '--receipt', failedFile, '--json']);
    expect(failedRes.status).toBe(1);
    const failedReport = parseStdout(failedRes);
    expect(failedReport).toMatchObject({ integrityValid: true, status: 'failed', exitCode: 1 });
    expect(failedReport.problems).toEqual([]);

    const inconclusiveFile = path.join(artifacts, 'inconclusive-receipt.json');
    const incGen = await invokeCli(['verify', plainDir, '--out', inconclusiveFile], tmpBase);
    expect(incGen.status).toBe(2);
    const incRes = await runCli(['verify', '--receipt', inconclusiveFile, '--json']);
    expect(incRes.status).toBe(2);
    const incReport = parseStdout(incRes);
    expect(incReport).toMatchObject({ integrityValid: true, status: 'inconclusive', exitCode: 2 });
    const humanInc = await invokeCli(['verify', '--receipt', inconclusiveFile], tmpBase);
    expect(humanInc.status).toBe(2);
    expect(humanInc.stdout).toContain('inconclusive');
  });
});

// ================================================================== 4. --rerun 复验

describe('--rerun：在当前工作区重跑回执记录的检查并逐项对比', () => {
  let rerunReceiptFile = '';
  let original: DeliveryReceipt;
  let nonGitReceiptFile = '';
  let nonGitReceipt: DeliveryReceipt;
  let emptyReceiptFile = '';
  let stayFailReceiptFile = '';
  let stayFailReceipt: DeliveryReceipt;

  beforeAll(async () => {
    rerunReceiptFile = path.join(artifacts, 'rerun-receipt.json');
    // 这些回执只作为「历史记录」输入；生成阶段注入 runCommand 以避免重复执行真实检查，
    // 真正的重跑由各用例通过 CLI 执行真实命令验证。
    original = await generateFreshReceipt({
      workspaceDir: repoRerun,
      commands: ['npm run test'],
      runCommand: async (): Promise<RawReceiptCheck> => ({
        exitCode: 0,
        durationMs: 4,
        timedOut: false,
        output: 'generated-pass',
      }),
    });
    fs.writeFileSync(rerunReceiptFile, receiptToJson(original), 'utf8');
    expect(original.status).toBe('verified');
    expect(original.dirty).toBe(false);

    nonGitReceiptFile = path.join(artifacts, 'rerun-nongit-receipt.json');
    nonGitReceipt = await generateFreshReceipt({
      workspaceDir: pkgNoGit,
      commands: ['npm run test'],
      runCommand: async (): Promise<RawReceiptCheck> => ({
        exitCode: 0,
        durationMs: 4,
        timedOut: false,
        output: 'non-git generated-pass',
      }),
    });
    fs.writeFileSync(nonGitReceiptFile, receiptToJson(nonGitReceipt), 'utf8');
    expect(nonGitReceipt.status).toBe('verified');
    expect(nonGitReceipt.noRepo).toBe(true);

    emptyReceiptFile = path.join(artifacts, 'rerun-empty-receipt.json');
    const empty = await generateFreshReceipt({ workspaceDir: plainDir });
    fs.writeFileSync(emptyReceiptFile, receiptToJson(empty), 'utf8');
    expect(empty.status).toBe('inconclusive');

    stayFailReceiptFile = path.join(artifacts, 'rerun-stayfail-receipt.json');
    stayFailReceipt = await generateFreshReceipt({
      workspaceDir: repoFail,
      commands: ['npm run test'],
      runCommand: async (): Promise<RawReceiptCheck> => ({
        exitCode: 3,
        durationMs: 4,
        timedOut: false,
        output: 'generated-fail',
      }),
    });
    fs.writeFileSync(stayFailReceiptFile, receiptToJson(stayFailReceipt), 'utf8');
    expect(stayFailReceipt.status).toBe('failed');
  }, 90_000);

  it('未改动工作区重跑全部通过 → verified，退出码 0；--out / --junit 正确', async () => {
    const outFile = path.join(artifacts, 'rerun-pass-report.json');
    const junitFile = path.join(artifacts, 'rerun-pass-junit.xml');
    const res = await runCli([
      'verify',
      '--receipt',
      rerunReceiptFile,
      '--rerun',
      repoRerun,
      '--json',
      '--out',
      outFile,
      '--junit',
      junitFile,
    ]);
    expect(res.status).toBe(0);
    const report = parseStdout(res);
    expect(report).toMatchObject({
      mode: 'rerun',
      status: 'verified',
      exitCode: 0,
      integrityValid: true,
      receiptId: original.id,
      receiptStatus: 'verified',
      mismatches: 0,
      timeoutSource: 'default',
      timeoutMs: 600_000,
    });
    expect(report.checks).toHaveLength(1);
    expect(report.checks[0]).toMatchObject({
      command: original.checks[0].command,
      recordedStatus: 'passed',
      recordedPassed: true,
      rerunStatus: 'passed',
      rerunPassed: true,
      matched: true,
    });
    expect(report.checks[0].check.exitCode).toBe(0);
    expect(report.summary).toContain('复验通过');
    expect(report.summary).toContain('与回执记录一致');
    expect(report.git).toMatchObject({ isRepo: true, dirty: false });
    expect(report.recordedGit).toMatchObject({ dirty: false, noRepo: false, commit: original.commit });
    expect(report.workspace).toBe(path.resolve(repoRerun));
    expect(res.stderr).toBe('');
    expect(readJsonFile(outFile)).toEqual(report);
    // rerun 的 --junit 输出的是原回执记录的检查（不是本次复验结果）。
    expect(fs.readFileSync(junitFile, 'utf8')).toBe(receiptToJunit(original));
  });

  it('人类可读复验摘要（通过）', async () => {
    const res = await invokeCli(['verify', '--receipt', rerunReceiptFile, '--rerun', repoRerun], tmpBase);
    expect(res.status).toBe(0);
    expect(res.stdout).toContain('StarUp 交付回执复验');
    expect(res.stdout).toContain('完整性');
    expect(res.stdout).toContain('一致');
    expect(res.stdout).toContain('verified');
    expect(res.stdout).toContain('退出码:      0');
  });

  it('工作区改动导致原通过检查失败 → 复验不一致，退出码 1；随后恢复 → 再次通过', async () => {
    const failFile = path.join(repoRerun, 'FAIL');
    fs.writeFileSync(failFile, 'make rerun fail\n', 'utf8');
    try {
      const outFile = path.join(artifacts, 'rerun-mismatch-report.json');
      const junitFile = path.join(artifacts, 'rerun-mismatch-junit.xml');
      const res = await runCli([
        'verify',
        '--receipt',
        rerunReceiptFile,
        '--rerun',
        repoRerun,
        '--json',
        '--out',
        outFile,
        '--junit',
        junitFile,
      ]);
      expect(res.status).toBe(1);
      const report = parseStdout(res);
      expect(report).toMatchObject({
        mode: 'rerun',
        status: 'failed',
        exitCode: 1,
        integrityValid: true,
        mismatches: 1,
      });
      expect(report.checks).toHaveLength(1);
      expect(report.checks[0]).toMatchObject({
        recordedStatus: 'passed',
        recordedPassed: true,
        rerunStatus: 'failed',
        rerunPassed: false,
        matched: false,
      });
      expect(report.checks[0].check.exitCode).not.toBe(0);
      expect(report.summary).toContain('复验不一致');
      expect(report.reason).toContain('回执记录 passed');
      expect(report.reason).toContain('复验结果 failed');
      expect(report.git.dirty).toBe(true);
      expect(report.recordedGit.dirty).toBe(false);
      expect(report.reason).toContain('工作树');
      expect(readJsonFile(outFile)).toEqual(report);
      // 即便复验不一致，--junit 仍只导出原回执记录的检查（已验证完整性）。
      expect(fs.readFileSync(junitFile, 'utf8')).toBe(receiptToJunit(original));

      const human = await invokeCli(['verify', '--receipt', rerunReceiptFile, '--rerun', repoRerun], tmpBase);
      expect(human.status).toBe(1);
      expect(human.stdout).toContain('不一致');
      expect(human.stdout).toContain('failed');
      expect(human.stdout).toContain('退出码:      1');
    } finally {
      if (fs.existsSync(failFile)) fs.unlinkSync(failFile);
    }
    const recovered = await invokeCli(['verify', '--receipt', rerunReceiptFile, '--rerun', repoRerun, '--json'], tmpBase);
    expect(recovered.status).toBe(0);
    expect(parseStdout(recovered)).toMatchObject({ status: 'verified', exitCode: 0, mismatches: 0 });
  });

  it('回执记录检查失败，复验时通过 → 仍判不一致 failed，退出码 1', async () => {
    const receiptFile = path.join(artifacts, 'flip-receipt.json');
    const gen = await runCli(['verify', repoFlip, '--out', receiptFile]);
    expect(gen.status).toBe(1);
    const flipReceipt = readJsonFile<DeliveryReceipt>(receiptFile);
    expect(flipReceipt.status).toBe('failed');
    expect(flipReceipt.checks[0].status).toBe('failed');

    fs.writeFileSync(path.join(repoFlip, 'package.json'), packageJson({ test: `node -e "process.exit(0)"` }), 'utf8');
    const res = await runCli(['verify', '--receipt', receiptFile, '--rerun', repoFlip, '--json']);
    expect(res.status).toBe(1);
    const report = parseStdout(res);
    expect(report).toMatchObject({
      mode: 'rerun',
      status: 'failed',
      exitCode: 1,
      integrityValid: true,
      receiptStatus: 'failed',
      mismatches: 1,
    });
    expect(report.checks[0]).toMatchObject({
      recordedStatus: 'failed',
      recordedPassed: false,
      rerunStatus: 'passed',
      rerunPassed: true,
      matched: false,
    });
    expect(report.summary).toContain('与回执记录不同');
    expect(report.reason).toContain('回执记录 failed');
    expect(report.reason).toContain('复验结果 passed');
  });

  it('回执记录失败且复验仍失败（一致）→ failed，退出码 1', async () => {
    const res = await runCli(['verify', '--receipt', stayFailReceiptFile, '--rerun', repoFail, '--json']);
    expect(res.status).toBe(1);
    const report = parseStdout(res);
    expect(report).toMatchObject({
      mode: 'rerun',
      status: 'failed',
      exitCode: 1,
      integrityValid: true,
      mismatches: 0,
    });
    expect(report.checks[0]).toMatchObject({
      recordedStatus: 'failed',
      recordedPassed: false,
      rerunStatus: 'failed',
      rerunPassed: false,
      matched: true,
    });
    expect(report.summary).toContain('仍然失败');
  });

  it('回执没有记录任何检查 → inconclusive，退出码 2（不伪造通过）', async () => {
    const res = await runCli(['verify', '--receipt', emptyReceiptFile, '--rerun', plainDir, '--json']);
    expect(res.status).toBe(2);
    const report = parseStdout(res);
    expect(report).toMatchObject({
      mode: 'rerun',
      status: 'inconclusive',
      exitCode: 2,
      integrityValid: true,
      checks: [],
      mismatches: 0,
    });
    expect(report.summary).toContain('没有记录任何检查命令');
    expect(report.reason).toContain('不会把空检查当作通过');
    expect(report.receiptStatus).toBe('inconclusive');
    void emptyReceiptFile;
  });

  it('在当前非 Git 工作区复验（即使检查通过）→ inconclusive，退出码 2', async () => {
    const res = await runCli(['verify', '--receipt', nonGitReceiptFile, '--rerun', pkgNoGit, '--json']);
    expect(res.status).toBe(2);
    const report = parseStdout(res);
    expect(report).toMatchObject({
      mode: 'rerun',
      status: 'inconclusive',
      exitCode: 2,
      integrityValid: true,
      mismatches: 0,
    });
    expect(report.git.isRepo).toBe(false);
    expect(report.git.reason).toContain('不是 Git 仓库');
    expect(report.checks[0]).toMatchObject({
      recordedStatus: 'passed',
      recordedPassed: true,
      rerunStatus: 'passed',
      rerunPassed: true,
      matched: true,
    });
    expect(report.summary).toContain('不是 Git 仓库');
    expect(report.summary).not.toContain('复验通过');
    expect(nonGitReceipt.noRepo).toBe(true);
    const human = await invokeCli(['verify', '--receipt', nonGitReceiptFile, '--rerun', pkgNoGit], tmpBase);
    expect(human.status).toBe(2);
    expect(human.stdout).toContain('inconclusive');
    expect(human.stdout).toContain('无法判定');
  });

  it('回执记录为非 Git 工作区，但当前在 Git 仓库复验 → inconclusive，退出码 2', async () => {
    const res = await runCli(['verify', '--receipt', nonGitReceiptFile, '--rerun', gitCopy, '--json']);
    expect(res.status).toBe(2);
    const report = parseStdout(res);
    expect(report).toMatchObject({
      mode: 'rerun',
      status: 'inconclusive',
      exitCode: 2,
      integrityValid: true,
      mismatches: 0,
    });
    expect(report.git.isRepo).toBe(true);
    expect(report.recordedGit.noRepo).toBe(true);
    expect(report.checks[0]).toMatchObject({ rerunStatus: 'passed', rerunPassed: true, matched: true });
    expect(report.summary).toContain('非 Git');
    expect(report.reason).toContain('noRepo=true');
  });

  it('复验命令无法执行 / 回执未记录检查 → inconclusive，退出码 2', async () => {
    const res = await runCli(['verify', '--receipt', stayFailReceiptFile, '--rerun', path.join(tmpBase, 'no-such-dir'), '--json']);
    // 工作区不存在属于用法错误（64），在参数校验阶段被拦截。
    expect(res.status).toBe(64);
    expect(parseStdout(res).exitCode).toBe(64);

    // 一个被清理掉的工作区目录（存在但 checks 无法运行）不会发生；用库函数注入模拟执行失败 → inconclusive。
    const report = await rerunReceipt({
      receipt: synthetic,
      workspaceDir: tmpBase,
      probeGit: async () => ({ isRepo: true, branch: 'main', commit: synthetic.commit, dirty: true, reason: '' }),
      runCommand: async () => {
        throw new Error('spawn ENOENT');
      },
    });
    expect(report).toMatchObject({ status: 'inconclusive', exitCode: 2 });
    expect(report.checks[0].rerunStatus).toBe('error');
    expect(report.checks[0].check.output).toContain('复验执行异常');
    expect(report.summary).toContain('未能正常执行');
  });

  it('probeWorkspaceGit：Git 仓库与非 Git 目录的事实探测', async () => {
    const repo = await probeWorkspaceGit(repoPass, process.env);
    expect(repo).toMatchObject({ isRepo: true, branch: 'main', dirty: false, reason: '' });
    expect(/^[0-9a-f]{40}$/.test(repo.commit ?? '')).toBe(true);
    writeFile(repoPass, 'UNTRACKED_NOTE.txt', 'temporary');
    try {
      const dirtyRepo = await probeWorkspaceGit(repoPass, process.env);
      expect(dirtyRepo.isRepo).toBe(true);
      expect(dirtyRepo.dirty).toBe(true);
    } finally {
      fs.unlinkSync(path.join(repoPass, 'UNTRACKED_NOTE.txt'));
    }
    const cleanAgain = await probeWorkspaceGit(repoPass, process.env);
    expect(cleanAgain.dirty).toBe(false);

    const nonRepo = await probeWorkspaceGit(plainDir, process.env);
    expect(nonRepo).toMatchObject({ isRepo: false, branch: null, commit: null, dirty: false });
    expect(nonRepo.reason).toContain('不是 Git 仓库');
    const missing = await probeWorkspaceGit(path.join(tmpBase, 'no-such-workspace'), process.env);
    expect(missing.isRepo).toBe(false);
    expect(missing.reason).toContain('不存在');
  });
});

// ================================================================== 5. 真实子进程入口

describe('真实子进程入口（node / ts-node）', () => {
  it('--help / --version 通过真实子进程输出且退出码 0', () => {
    const help = spawnCli(['--help'], { cwd: tmpBase });
    expect(help.status).toBe(0);
    expect(help.stdout).toContain('starup verify [workspaceDir] [options]');
    expect(help.stdout).toContain('64  用法错误');
    expect(help.stderr).toBe('');

    const verifyHelp = spawnCli(['verify', '--help'], { cwd: tmpBase });
    expect(verifyHelp.status).toBe(0);
    expect(verifyHelp.stdout).toBe(help.stdout);

    const version = spawnCli(['--version'], { cwd: tmpBase });
    expect(version.status).toBe(0);
    const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
    expect(version.stdout.trim()).toBe(pkg.version);
    expect(version.stdout.trim()).toBe(readStarupVersion());
    expect(version.stderr).toBe('');
  });

  it('真实子进程 fresh --json：stdout 可被 JSON.parse 直接消费且与 --out 一致，退出码 0', () => {
    const outFile = path.join(artifacts, 'subprocess-fresh.json');
    const res = spawnCli(['verify', repoPass, '--json', '--out', outFile], { cwd: tmpBase });
    expect(res.status).toBe(0);
    const parsed = parseStdout(res);
    expect(parsed.status).toBe('verified');
    expect(parsed.checks[0].status).toBe('passed');
    expect(verifyDeliveryReceipt(parsed).valid).toBe(true);
    expect(fs.readFileSync(outFile, 'utf8')).toBe(res.stdout);
    expect(res.stderr).toBe('');
  });

  it('真实子进程：用法错误退出码 64，且 stdout 只有 JSON（--json）', () => {
    const res = spawnCli(['verify', '--json', '--bogus'], { cwd: tmpBase });
    expect(res.status).toBe(64);
    const parsed = parseStdout(res);
    expect(parsed.exitCode).toBe(64);
    expect(parsed.error).toMatch(/未知选项/);
    expect(res.stderr).toContain('未知选项');
  });

  it('package.json bin / verify 脚本指向构建产物入口', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
    expect(pkg.bin).toEqual({ starup: 'dist/cli/starup.js' });
    expect(pkg.scripts.verify).toBe('node dist/cli/starup.js verify');
  });
});
