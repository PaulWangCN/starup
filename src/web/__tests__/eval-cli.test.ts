/**
 * 无头 CI 回归门命令行 `starup eval` 测试。
 *
 * 覆盖：
 * - 参数解析（纯函数）：位置参数、--bundle/--out/--junit/--min-pass-rate/--json、`--opt=value`、`--`、
 *   重复单值选项拒绝、缺失/非法值、未知选项、帮助；
 * - 进程内集成（runStarupCli + 真实受控执行器，临时工作区）：全通过 / 回归阻断 / 既有失败不阻断 /
 *   修复 / --min-pass-rate 策略 / 门禁包完整性失败不执行任何命令 / schema 非法 / 输出路径冲突 /
 *   写出失败退出码 70；
 * - 真实子进程入口（优先 dist/cli/starup.js；若构建产物缺失或落后于源码则回退 ts-node）：
 *   --help / help eval / --version、pass(0) / blocked(1) / 既有失败(0) / 完整性失败(1) / 用法错误(64) / 写出失败(70)。
 *
 * 为什么不测 CLI 的 inconclusive(2)：门禁包 schema 只接受 baseline.source ∈ pinned|previous|explicit，
 * 且 CLI 在调用 runEvalGateBundle 之前已校验工作区存在且是目录，正常路径无法产生「无基线/根目录失效」；
 * runEvalGateBundle 的 inconclusive 分支由 eval-gate.test.ts 直接覆盖，这里不改后端语义。
 *
 * 全部使用临时目录；不读写真实 .starup，不访问网络，不调用大模型。
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawnSync } from 'child_process';
import {
  EVAL_GATE_BUNDLE_FORMAT,
  EVAL_GATE_EXIT_CODES,
  EVAL_GATE_REPORT_FORMAT,
  computeEvalGateBundleHash,
  parseEvalGateBundle,
  renderEvalGateJUnit,
  verifyEvalGateBundle,
} from '../evalGate';
import type { EvalGateBundle, EvalGateBundleBaseline, EvalGateBundleCase, EvalGateBundlePayload } from '../types';
import {
  helpText,
  parseStarupArgs,
  readStarupVersion,
  runStarupCli,
  type CliIo,
  type EvalCommandOptions,
} from '../../cli/starup';

jest.setTimeout(180_000);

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

const PASS_CMD = 'node -e "process.exit(0)"';
const FAIL_CMD = 'node -e "process.exit(3)"';
const MARKER_FILE = 'executed-marker.txt';
/** 若被真实执行会在用例 cwd（工作区根）写出标记文件。 */
const MARKER_CMD = 'node -e "require(\'fs\').writeFileSync(\'executed-marker.txt\',\'ran\')"';

let tmpBase = '';

function parseStdout(res: CliResult): Json {
  const text = res.stdout.trim();
  expect(text.length).toBeGreaterThan(0);
  expect(text.startsWith('{')).toBe(true);
  return JSON.parse(text);
}

/** 进程内调用 CLI：与子进程入口共享同一套 runStarupCli 逻辑。 */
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

async function runCli(args: string[], opts: RunOptions = {}): Promise<CliResult> {
  return invokeCli(args, opts.cwd ?? tmpBase, opts.env);
}

/** 优先使用构建产物，但构建产物必须不早于相关源码/包版本，否则回退 ts-node（避免测到旧的 dist）。 */
function distIsFresh(): boolean {
  if (!fs.existsSync(distEntry)) return false;
  const distMtime = fs.statSync(distEntry).mtimeMs;
  const sources = [
    path.join(repoRoot, 'package.json'),
    path.join(repoRoot, 'src', 'cli', 'starup.ts'),
    path.join(repoRoot, 'src', 'web', 'evalGate.ts'),
    path.join(repoRoot, 'src', 'web', 'evalCore.ts'),
    path.join(repoRoot, 'src', 'web', 'eval.ts'),
    path.join(repoRoot, 'src', 'web', 'receipt.ts'),
    path.join(repoRoot, 'src', 'web', 'verify.ts'),
    path.join(repoRoot, 'src', 'web', 'sandbox.ts'),
  ];
  for (const file of sources) {
    if (fs.existsSync(file) && fs.statSync(file).mtimeMs > distMtime) return false;
  }
  return true;
}

/** 真实子进程：dist 可用且新鲜则 node dist/cli/starup.js；否则 ts-node 直接跑 TS 入口。 */
function spawnCli(args: string[], opts: RunOptions = {}): CliResult {
  const useDist = distIsFresh();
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
  if (res.error && (res.error as NodeJS.ErrnoException).code === 'ETIMEDOUT') {
    throw new Error(`starup eval 子进程超时：${args.join(' ')}`);
  }
  return { status: res.status, stdout: String(res.stdout ?? ''), stderr: String(res.stderr ?? '') };
}

// ------------------------------------------------------------------ 夹具

beforeAll(() => {
  tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'starup-eval-cli-'));
});

afterAll(() => {
  if (tmpBase) fs.rmSync(tmpBase, { recursive: true, force: true });
});

function workspace(name: string): string {
  const dir = path.join(tmpBase, name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** 写入门禁包文件；路径相对 tmpBase（测试 cwd）。返回绝对路径。 */
function writeBundleFile(file: string, bundle: EvalGateBundle | string): string {
  const abs = path.resolve(tmpBase, file);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, typeof bundle === 'string' ? bundle : `${JSON.stringify(bundle, null, 2)}\n`, 'utf8');
  return abs;
}

function baseline(over: Partial<EvalGateBundleBaseline> = {}): EvalGateBundleBaseline {
  return {
    runId: 'base-1',
    source: 'pinned',
    capturedAt: 1767225500000,
    total: 1,
    passed: 1,
    failed: 0,
    error: 0,
    skipped: 0,
    ...over,
  };
}

function makeCase(over: Partial<EvalGateBundleCase> = {}): EvalGateBundleCase {
  return {
    caseId: 'case-1',
    title: '退出码 0 的用例',
    description: '',
    command: PASS_CMD,
    cwd: '.',
    timeoutMs: 5000,
    baselineStatus: 'passed',
    ...over,
  };
}

function makeBundle(over: Partial<EvalGateBundlePayload> = {}): EvalGateBundle {
  const payload: EvalGateBundlePayload = {
    format: EVAL_GATE_BUNDLE_FORMAT,
    exportedAt: 1767225600000,
    harnessVersion: '26.12.1',
    workspaceName: 'eval-cli-fixture',
    baseline: baseline(),
    cases: [makeCase()],
    ...over,
  };
  return { ...payload, payloadHash: computeEvalGateBundleHash(payload) };
}

/** 剥离 payloadHash 后的规范化 payload，用来重算期望哈希（等价于 verifyEvalGateBundle 的 expected）。 */
function expectedHashOf(bundle: EvalGateBundle): string {
  return computeEvalGateBundleHash(bundle);
}

// ================================================================== 1. 参数解析（纯函数）

describe('starup eval：参数解析、帮助与纯函数', () => {
  it('导出 EvalCommandOptions 与预期形状；verify 解析与旧入口未被破坏', () => {
    const options: EvalCommandOptions = {
      workspaceDir: 'ws',
      bundleFile: 'b.json',
      outFile: 'o.json',
      junitFile: 'j.xml',
      minPassRate: 0.5,
      json: true,
    };
    expect(Object.keys(options).sort()).toEqual(['bundleFile', 'json', 'junitFile', 'minPassRate', 'outFile', 'workspaceDir']);
    expect(parseStarupArgs(['--help'])).toEqual({ kind: 'help' });
    expect(parseStarupArgs(['help', 'eval'])).toEqual({ kind: 'help' });
    expect(parseStarupArgs(['--version'])).toEqual({ kind: 'version' });
    expect(parseStarupArgs(['version'])).toEqual({ kind: 'version' });
    // verify 旧行为：最小解析与既有错误
    expect(parseStarupArgs(['verify', '--json', '--', '-dash-dir'])).toEqual({
      kind: 'verify',
      options: { workspaceDir: '-dash-dir', commands: [], rerun: false, json: true },
    });
    const vErr = parseStarupArgs(['verify', '--out', 'same.txt', '--junit', 'same.txt']);
    expect(vErr.kind).toBe('error');
    if (vErr.kind === 'error') expect(vErr.message).toMatch(/不能指向同一个文件/);
    const noCmd = parseStarupArgs([]);
    expect(noCmd.kind).toBe('error');
    if (noCmd.kind === 'error') expect(noCmd.message).toMatch(/缺少命令/);
    const unknown = parseStarupArgs(['deploy']);
    expect(unknown.kind).toBe('error');
    if (unknown.kind === 'error') expect(unknown.message).toMatch(/未知命令：deploy/);
    const evalNoBundleHelp = parseStarupArgs(['eval', '--bundle', '--help']);
    expect(evalNoBundleHelp).toEqual({ kind: 'help' });
  });

  it('eval 基本选项、位置参数与默认值', () => {
    const full = parseStarupArgs([
      'eval',
      'ws',
      '--bundle',
      'b.json',
      '--out',
      'out/r.json',
      '--junit',
      'out/j.xml',
      '--min-pass-rate',
      '0.8',
      '--json',
    ]);
    expect(full).toEqual({
      kind: 'eval',
      options: {
        workspaceDir: 'ws',
        bundleFile: 'b.json',
        outFile: 'out/r.json',
        junitFile: 'out/j.xml',
        minPassRate: 0.8,
        json: true,
      },
    });
    const minimal = parseStarupArgs(['eval', '--bundle', 'b.json']);
    expect(minimal).toEqual({ kind: 'eval', options: { bundleFile: 'b.json', minPassRate: null, json: false } });
    const positionalOnly = parseStarupArgs(['eval', 'some dir', '--bundle', 'b.json']);
    expect(positionalOnly.kind).toBe('eval');
    if (positionalOnly.kind === 'eval') {
      expect(positionalOnly.options.workspaceDir).toBe('some dir');
      expect(positionalOnly.options.outFile).toBeUndefined();
      expect(positionalOnly.options.junitFile).toBeUndefined();
    }
  });

  it('支持 --opt=value 写法', () => {
    const parsed = parseStarupArgs([
      'eval',
      '--bundle=b.json',
      '--out=out/r.json',
      '--junit=out/j.xml',
      '--min-pass-rate=.5',
      '--json',
      'ws',
    ]);
    expect(parsed).toEqual({
      kind: 'eval',
      options: {
        workspaceDir: 'ws',
        bundleFile: 'b.json',
        outFile: 'out/r.json',
        junitFile: 'out/j.xml',
        minPassRate: 0.5,
        json: true,
      },
    });
    const eqOne = parseStarupArgs(['eval', '--bundle=b.json', '--min-pass-rate=1.0']);
    expect(eqOne.kind).toBe('eval');
    if (eqOne.kind === 'eval') expect(eqOne.options.minPassRate).toBe(1);
    const eqZero = parseStarupArgs(['eval', '--bundle=b.json', '--min-pass-rate=0']);
    expect(eqZero.kind).toBe('eval');
    if (eqZero.kind === 'eval') expect(eqZero.options.minPassRate).toBe(0);
  });

  it('--min-pass-rate 合法十进制：0、1、0.8、.5、1.0 等（先 trim 再严格校验）', () => {
    const valid: Array<[string, number]> = [
      ['0', 0],
      ['1', 1],
      ['0.8', 0.8],
      ['.5', 0.5],
      ['1.0', 1],
      ['0.0', 0],
      ['0.75', 0.75],
      ['1.000', 1],
      [' 0.5 ', 0.5],
    ];
    for (const [raw, expected] of valid) {
      const parsed = parseStarupArgs(['eval', '--bundle', 'b.json', '--min-pass-rate', raw]);
      expect(parsed.kind).toBe('eval');
      if (parsed.kind === 'eval') expect(parsed.options.minPassRate).toBe(expected);
    }
  });

  it('--min-pass-rate 非法值：NaN/Infinity/负数/越界/百分号/科学计数法等一律报错', () => {
    const invalid = [
      'NaN',
      'Infinity',
      '-Infinity',
      '-0.1',
      '-1',
      '1.2',
      '1.01',
      '80%',
      'abc',
      '1e-1',
      '+0.5',
      '0x1',
      '1.',
      '.',
      '01',
      '-0',
      '0.8.1',
      '1,0',
    ];
    for (const raw of invalid) {
      const parsed = parseStarupArgs(['eval', '--bundle', 'b.json', '--min-pass-rate', raw]);
      expect(parsed.kind).toBe('error');
      if (parsed.kind === 'error') {
        expect(parsed.message).toMatch(/--min-pass-rate 必须是 0 到 1 之间的十进制小数/);
        expect(parsed.json).toBe(false);
      }
    }
    // 空值 / 缺值 / 值像选项
    const empties: Array<{ argv: string[]; json?: boolean }> = [
      { argv: ['eval', '--bundle', 'b.json', '--min-pass-rate'] },
      { argv: ['eval', '--bundle', 'b.json', '--min-pass-rate='] },
      { argv: ['eval', '--bundle', 'b.json', '--min-pass-rate', ''] },
      { argv: ['eval', '--bundle', 'b.json', '--min-pass-rate', '   '] },
      { argv: ['eval', '--bundle', 'b.json', '--min-pass-rate', '--json'], json: true },
    ];
    for (const c of empties) {
      const parsed = parseStarupArgs(c.argv);
      expect(parsed.kind).toBe('error');
      if (parsed.kind === 'error') {
        expect(parsed.message).toMatch(/--min-pass-rate 需要一个非空值/);
        expect(parsed.json).toBe(!!c.json);
      }
    }
  });

  it('缺少 --bundle、空值或没有值都报错（带 --json 时标记结构化错误）', () => {
    const cases: Array<{ argv: string[]; json?: boolean; pattern: RegExp }> = [
      { argv: ['eval'], pattern: /缺少必填选项 --bundle/ },
      { argv: ['eval', 'ws'], pattern: /缺少必填选项 --bundle/ },
      { argv: ['eval', 'ws', '--json'], json: true, pattern: /缺少必填选项 --bundle/ },
      { argv: ['eval', 'ws', '--out', 'r.json'], pattern: /缺少必填选项 --bundle/ },
      { argv: ['eval', '--bundle'], pattern: /--bundle 需要一个非空值/ },
      { argv: ['eval', '--bundle='], pattern: /--bundle 需要一个非空值/ },
      { argv: ['eval', '--bundle', ''], pattern: /--bundle 需要一个非空值/ },
      { argv: ['eval', '--bundle', '   '], pattern: /--bundle 需要一个非空值/ },
      { argv: ['eval', '--bundle', '--json'], json: true, pattern: /--bundle 需要一个非空值/ },
      { argv: ['eval', '--out', 'o.json', '--junit', 'j.xml'], pattern: /缺少必填选项 --bundle/ },
    ];
    for (const c of cases) {
      const parsed = parseStarupArgs(c.argv);
      expect(parsed.kind).toBe('error');
      if (parsed.kind === 'error') {
        expect(parsed.message).toMatch(c.pattern);
        expect(parsed.json).toBe(!!c.json);
      }
    }
  });

  it('--out / --junit 需要非空值；--json 不接受参数值；重复 --json 无害', () => {
    const bad: Array<{ argv: string[]; pattern: RegExp; json?: boolean }> = [
      { argv: ['eval', '--bundle', 'b.json', '--out'], pattern: /--out 需要一个非空值/ },
      { argv: ['eval', '--bundle', 'b.json', '--out='], pattern: /--out 需要一个非空值/ },
      { argv: ['eval', '--bundle', 'b.json', '--out', '  '], pattern: /--out 需要一个非空值/ },
      { argv: ['eval', '--bundle', 'b.json', '--junit'], pattern: /--junit 需要一个非空值/ },
      { argv: ['eval', '--bundle', 'b.json', '--junit='], pattern: /--junit 需要一个非空值/ },
      { argv: ['eval', '--bundle', 'b.json', '--junit', '--json'], pattern: /--junit 需要一个非空值/, json: true },
      { argv: ['eval', '--bundle', 'b.json', '--json=1'], pattern: /--json 不接受参数值/ },
      { argv: ['eval', '--bundle', 'b.json', '--json=true'], pattern: /--json 不接受参数值/ },
      { argv: ['eval', '--bundle', 'b.json', '--json', '--json=1'], pattern: /--json 不接受参数值/, json: true },
    ];
    for (const c of bad) {
      const parsed = parseStarupArgs(c.argv);
      expect(parsed.kind).toBe('error');
      if (parsed.kind === 'error') {
        expect(parsed.message).toMatch(c.pattern);
        expect(parsed.json).toBe(!!c.json);
      }
    }
    const twice = parseStarupArgs(['eval', '--bundle', 'b.json', '--json', '--json']);
    expect(twice.kind).toBe('eval');
    if (twice.kind === 'eval') expect(twice.options.json).toBe(true);
  });

  it('重复单值选项明确报「重复选项」，--bundle 不会被静默覆盖', () => {
    const dup: Array<{ argv: string[]; json?: boolean; pattern: RegExp }> = [
      { argv: ['eval', '--bundle', 'a.json', '--bundle', 'b.json'], pattern: /重复选项：--bundle/ },
      { argv: ['eval', '--bundle', 'a.json', '--bundle=b.json', '--json'], json: true, pattern: /重复选项：--bundle/ },
      { argv: ['eval', '--bundle=a.json', '--bundle=b.json', '--json'], json: true, pattern: /重复选项：--bundle/ },
      { argv: ['eval', '--bundle', 'a.json', '--out', 'o1.json', '--out=o2.json'], pattern: /重复选项：--out/ },
      { argv: ['eval', '--bundle', 'a.json', '--junit', 'j1.xml', '--junit', 'j2.xml'], pattern: /重复选项：--junit/ },
      {
        argv: ['eval', '--bundle', 'a.json', '--min-pass-rate', '0.5', '--min-pass-rate', '0.6'],
        pattern: /重复选项：--min-pass-rate/,
      },
    ];
    for (const c of dup) {
      const parsed = parseStarupArgs(c.argv);
      expect(parsed.kind).toBe('error');
      if (parsed.kind === 'error') {
        expect(parsed.message).toMatch(c.pattern);
        expect(parsed.json).toBe(!!c.json);
      }
    }
  });

  it('未知选项、多余位置参数、`--` 语义与 verify 一致', () => {
    const cases: Array<{ argv: string[]; json?: boolean; pattern: RegExp }> = [
      { argv: ['eval', '--bundle', 'b.json', '--bogus'], pattern: /未知选项：--bogus/ },
      { argv: ['eval', '--bogus', '--json'], json: true, pattern: /未知选项：--bogus/ },
      { argv: ['eval', '--bundle', 'b.json', '-x'], pattern: /未知选项：-x/ },
      { argv: ['eval', '--bundle', 'b.json', 'a', 'b'], pattern: /只能指定一个工作区目录（多余参数：b）/ },
      { argv: ['eval', '--bundle', 'b.json', '--json', 'a', 'b'], json: true, pattern: /只能指定一个工作区目录/ },
      { argv: ['eval', '--bundle', 'b.json', '--out='], pattern: /--out 需要一个非空值/ },
      { argv: ['eval', '--out', '--bundle', 'b.json'], pattern: /--out 需要一个非空值/ },
    ];
    for (const c of cases) {
      const parsed = parseStarupArgs(c.argv);
      expect(parsed.kind).toBe('error');
      if (parsed.kind === 'error') {
        expect(parsed.message).toMatch(c.pattern);
        expect(parsed.json).toBe(!!c.json);
      }
    }
    // `--` 之后只作为位置参数；`-` 本身是位置参数（按 verify 语义）
    const dashDir = parseStarupArgs(['eval', '--bundle', 'b.json', '--', '-dash-dir']);
    expect(dashDir.kind).toBe('eval');
    if (dashDir.kind === 'eval') {
      expect(dashDir.options.workspaceDir).toBe('-dash-dir');
      expect(dashDir.options.bundleFile).toBe('b.json');
    }
    const dashValue = parseStarupArgs(['eval', '--bundle', 'b.json', '--', '--json']);
    expect(dashValue.kind).toBe('eval');
    if (dashValue.kind === 'eval') {
      expect(dashValue.options.workspaceDir).toBe('--json');
      expect(dashValue.options.json).toBe(false);
    }
    const dashOnly = parseStarupArgs(['eval', '--bundle', 'b.json', '-']);
    expect(dashOnly.kind).toBe('eval');
    if (dashOnly.kind === 'eval') expect(dashOnly.options.workspaceDir).toBe('-');
  });

  it('helpText 包含 eval 用法、全部选项、退出码语义与隔离声明，且保留 verify 帮助', () => {
    const help = helpText();
    for (const needle of [
      'starup verify [workspaceDir] [options]',
      'starup verify --receipt <file> [options]',
      'starup verify --receipt <file> --rerun [workspaceDir] [options]',
      'starup eval [workspaceDir] --bundle <file>',
      '--bundle <file>',
      '--out <file>',
      '--junit <file>',
      '--min-pass-rate <0..1>',
      '--json',
      '--help, -h',
      'starup help eval',
      '0   通过',
      '1   阻断',
      '2   无法判定',
      '64  用法错误',
      '70  内部错误',
      '完整性',
      '不调用大模型',
      '不读用户数据目录',
      '不经过服务',
      'starup.eval-gate-report/v1',
      'integrityValid',
      '--out 与 --junit 不能指向同一个文件',
    ]) {
      expect(help).toContain(needle);
    }
    expect(help.endsWith('\n')).toBe(true);
  });

  it('eval --help / -h 通过 CLI 输出帮助且退出码 0；--version 输出不变', async () => {
    for (const args of [
      ['--help'],
      ['eval', '--help'],
      ['eval', '-h'],
      ['eval', '--bundle', '--help'],
      ['eval', 'ws', '-h'],
      ['help', 'eval'],
      ['verify', '--help'],
    ]) {
      const res = await runCli(args);
      expect(res.status).toBe(0);
      expect(res.stderr).toBe('');
      expect(res.stdout).toBe(helpText());
    }
    for (const args of [
      ['--version'],
      ['-V'],
      ['version'],
    ]) {
      const res = await runCli(args);
      expect(res.status).toBe(0);
      expect(res.stdout).toBe(`${readStarupVersion()}\n`);
      expect(res.stderr).toBe('');
    }
  });

  it('退出码常量与 evalGate 导出一致', () => {
    expect(EVAL_GATE_EXIT_CODES).toEqual({ pass: 0, blocked: 1, inconclusive: 2, usage: 64, internal: 70 });
  });
});

// ================================================================== 2. 进程内集成（真实受控执行）

describe('starup eval：进程内集成（真实受控执行）', () => {
  it('全通过：退出码 0，人类摘要、--out 报告与 --junit 落盘，不写工作区', async () => {
    const ws = workspace('ws-pass');
    const bundle = makeBundle();
    const bundlePath = writeBundleFile('bundles/pass.json', bundle);
    const bundleBefore = fs.readFileSync(bundlePath, 'utf8');
    const res = await runCli([
      'eval',
      'ws-pass',
      '--bundle',
      'bundles/pass.json',
      '--out',
      'out/pass-report.json',
      '--junit',
      'out/deep/nested/pass-junit.xml',
    ]);
    expect(res.status).toBe(0);
    expect(res.stderr).toBe('');
    // 非 --json 时 stdout 是人类可读中文摘要
    expect(res.stdout.trim().startsWith('{')).toBe(false);
    for (const needle of [
      'StarUp CI 回归门（starup eval）',
      'ws-pass',
      'pass（通过）',
      '基线:',
      'base-1',
      'pinned',
      'pinned（固定基线）',
      '完整性:      有效',
      '通过 1 / 总数 1',
      '通过率:      100.0%',
      '回归 0',
      '修复 0',
      '新增 0',
      '持平 1',
      '最低通过率:  未设置',
      '退出码:      0（pass）',
    ]) {
      expect(res.stdout).toContain(needle);
    }

    const reportPath = path.join(tmpBase, 'out', 'pass-report.json');
    const reportText = fs.readFileSync(reportPath, 'utf8');
    expect(reportText.endsWith('}\n')).toBe(true);
    const report = JSON.parse(reportText);
    expect(report.format).toBe(EVAL_GATE_REPORT_FORMAT);
    expect(report.bundleFormat).toBe(EVAL_GATE_BUNDLE_FORMAT);
    expect(report.bundlePayloadHash).toBe(bundle.payloadHash);
    expect(report.verdict).toBe('pass');
    expect(report.exitCode).toBe(0);
    expect(report.error).toBeNull();
    expect(typeof report.verdictReason).toBe('string');
    expect(report.verdictReason.length).toBeGreaterThan(0);
    expect(report.harnessVersion).toBe('26.12.1');
    expect(report.cliVersion).toBe(readStarupVersion());
    expect(report.environment).toEqual({ platform: process.platform, arch: process.arch, node: process.version });
    expect(report.baseline).toEqual(bundle.baseline);
    expect(report.policy).toEqual({ minPassRate: null });
    expect(report.totals).toEqual({
      total: 1,
      passed: 1,
      failed: 0,
      error: 0,
      skipped: 0,
      regressions: 0,
      fixed: 0,
      same: 1,
      newCases: 0,
      passRate: 1,
      minPassRateMet: null,
    });
    expect(report.items).toHaveLength(1);
    expect(report.items[0]).toMatchObject({
      caseId: 'case-1',
      title: '退出码 0 的用例',
      command: PASS_CMD,
      cwd: '.',
      timeoutMs: 5000,
      status: 'passed',
      exitCode: 0,
      baselineStatus: 'passed',
      delta: 'same',
      position: 0,
    });
    expect(typeof report.items[0].durationMs).toBe('number');

    const junitPath = path.join(tmpBase, 'out', 'deep', 'nested', 'pass-junit.xml');
    const junit = fs.readFileSync(junitPath, 'utf8');
    expect(junit).toContain('<?xml version="1.0" encoding="UTF-8"?>');
    expect(junit).toContain('<testsuite name="StarUp Eval Gate" tests="1" failures="0" errors="0" skipped="0"');
    expect(junit).toContain('退出码 0 的用例');
    expect(junit).toBe(renderEvalGateJUnit(report));

    // 不写工作区（无 .starup 等副作用），也不改门禁包
    expect(fs.readdirSync(ws)).toEqual([]);
    expect(fs.readFileSync(bundlePath, 'utf8')).toBe(bundleBefore);
  });

  it('--json：stdout 只有一个报告 JSON，与 --out 完全一致且可与 --junit 组合', async () => {
    const ws = workspace('ws-json');
    const bundle = makeBundle({ workspaceName: 'json-pure' });
    writeBundleFile('bundles/json.json', bundle);
    const res = await runCli([
      'eval',
      'ws-json',
      '--bundle',
      'bundles/json.json',
      '--json',
      '--out',
      'out/json-report.json',
      '--junit',
      'out/json-junit.xml',
    ]);
    expect(res.status).toBe(0);
    expect(res.stderr).toBe('');
    const outText = fs.readFileSync(path.join(tmpBase, 'out', 'json-report.json'), 'utf8');
    expect(res.stdout).toBe(outText);
    expect(res.stdout.startsWith('{\n')).toBe(true);
    expect(res.stdout.endsWith('}\n')).toBe(true);
    const report = JSON.parse(res.stdout);
    expect(report.format).toBe(EVAL_GATE_REPORT_FORMAT);
    expect(report.verdict).toBe('pass');
    expect(report.exitCode).toBe(0);
    expect(report.totals.passed).toBe(1);
    expect(report.items[0].status).toBe('passed');
    expect(fs.readFileSync(path.join(tmpBase, 'out', 'json-junit.xml'), 'utf8')).toBe(renderEvalGateJUnit(report));
    expect(fs.readdirSync(ws)).toEqual([]);
  });

  it('省略 workspaceDir 时使用 cwd，bundle 路径相对 cwd 解析', async () => {
    const ws = workspace('ws-cwd-default');
    const bundle = makeBundle({ workspaceName: 'cwd-workspace' });
    writeBundleFile('ws-cwd-default/gate.json', bundle);
    const res = await runCli(['eval', '--bundle', 'gate.json', '--json'], { cwd: ws });
    expect(res.status).toBe(0);
    expect(res.stderr).toBe('');
    const report = parseStdout(res);
    expect(report.verdict).toBe('pass');
    expect(report.workspaceName).toBeUndefined(); // 报告不含 workspaceName 字段（沿用契约）
    expect(report.totals).toMatchObject({ total: 1, passed: 1, passRate: 1 });
    expect(fs.readdirSync(ws)).toEqual(['gate.json']);
  });

  it('回归阻断：基线通过而本次非零退出 → 退出码 1、blocked、delta regression', async () => {
    const ws = workspace('ws-blocked');
    const bundle = makeBundle({
      baseline: baseline({ runId: 'base-reg', total: 1, passed: 1 }),
      cases: [makeCase({ caseId: 'case-reg', title: '曾通过、本次失败', command: FAIL_CMD, baselineStatus: 'passed' })],
    });
    writeBundleFile('bundles/regression.json', bundle);

    const human = await runCli(['eval', 'ws-blocked', '--bundle', 'bundles/regression.json']);
    expect(human.status).toBe(1);
    expect(human.stdout).toContain('blocked（阻断）');
    expect(human.stdout).toContain('回归 1');
    expect(human.stdout).toContain('通过率:      0.0%');
    expect(human.stdout).toContain('失败 1');
    expect(human.stdout).toContain('退出码:      1（blocked）');
    expect(fs.readdirSync(ws)).toEqual([]);

    const jsonRes = await runCli(['eval', 'ws-blocked', '--bundle', 'bundles/regression.json', '--json']);
    expect(jsonRes.status).toBe(1);
    expect(jsonRes.stderr).toBe('');
    const report = parseStdout(jsonRes);
    expect(report.format).toBe(EVAL_GATE_REPORT_FORMAT);
    expect(report.verdict).toBe('blocked');
    expect(report.exitCode).toBe(1);
    expect(report.error).toBeNull();
    expect(report.policy).toEqual({ minPassRate: null });
    expect(report.totals).toEqual({
      total: 1,
      passed: 0,
      failed: 1,
      error: 0,
      skipped: 0,
      regressions: 1,
      fixed: 0,
      same: 0,
      newCases: 0,
      passRate: 0,
      minPassRateMet: null,
    });
    expect(report.items[0]).toMatchObject({
      caseId: 'case-reg',
      status: 'failed',
      exitCode: 3,
      delta: 'regression',
      baselineStatus: 'passed',
    });
    expect(typeof report.verdictReason).toBe('string');
  });

  it('反直觉边界：既有失败（基线 failed + 本次仍失败）不阻断 → 退出码 0，通过率如实为 0%', async () => {
    const ws = workspace('ws-known-fail');
    const bundle = makeBundle({
      baseline: baseline({ runId: 'base-failed', source: 'previous', total: 1, passed: 0, failed: 1 }),
      cases: [makeCase({ caseId: 'case-known-fail', title: '已知失败', command: FAIL_CMD, baselineStatus: 'failed' })],
    });
    writeBundleFile('bundles/known-fail.json', bundle);

    const human = await runCli(['eval', 'ws-known-fail', '--bundle', 'bundles/known-fail.json']);
    expect(human.status).toBe(0);
    expect(human.stdout).toContain('pass（通过）');
    expect(human.stdout).toContain('基线:        base-failed（来源 previous');
    expect(human.stdout).toContain('通过 0 / 总数 1');
    expect(human.stdout).toContain('失败 1');
    expect(human.stdout).toContain('通过率:      0.0%');
    expect(human.stdout).toContain('回归 0');
    expect(human.stdout).toContain('持平 1');
    expect(human.stdout).toContain('退出码:      0（pass）');

    const jsonRes = await runCli(['eval', 'ws-known-fail', '--bundle', 'bundles/known-fail.json', '--json']);
    expect(jsonRes.status).toBe(0);
    const report = parseStdout(jsonRes);
    expect(report.verdict).toBe('pass');
    expect(report.exitCode).toBe(0);
    expect(report.baseline).toEqual(bundle.baseline);
    expect(report.totals).toEqual({
      total: 1,
      passed: 0,
      failed: 1,
      error: 0,
      skipped: 0,
      regressions: 0,
      fixed: 0,
      same: 1,
      newCases: 0,
      passRate: 0,
      minPassRateMet: null,
    });
    expect(report.items[0]).toMatchObject({
      caseId: 'case-known-fail',
      status: 'failed',
      exitCode: 3,
      delta: 'same',
      baselineStatus: 'failed',
    });
  });

  it('基线未通过而本次通过 → delta fixed、totals.fixed 1、verdict pass', async () => {
    const ws = workspace('ws-fixed');
    const bundle = makeBundle({
      baseline: baseline({ runId: 'base-fixed', total: 1, passed: 0, failed: 1 }),
      cases: [makeCase({ caseId: 'case-fixed', title: '已修复', command: PASS_CMD, baselineStatus: 'failed' })],
    });
    writeBundleFile('bundles/fixed.json', bundle);
    const res = await runCli(['eval', 'ws-fixed', '--bundle', 'bundles/fixed.json', '--json']);
    expect(res.status).toBe(0);
    const report = parseStdout(res);
    expect(report.verdict).toBe('pass');
    expect(report.totals).toMatchObject({
      total: 1,
      passed: 1,
      failed: 0,
      regressions: 0,
      fixed: 1,
      same: 0,
      newCases: 0,
      passRate: 1,
    });
    expect(report.items[0]).toMatchObject({ status: 'passed', delta: 'fixed', baselineStatus: 'failed' });
  });

  it('--min-pass-rate：无回归但 1/2 通过未达 0.9 → blocked(1)，0.5 恰好达标 → pass(0)', async () => {
    const ws = workspace('ws-policy');
    const bundle = makeBundle({
      baseline: baseline({ runId: 'base-policy', source: 'explicit', total: 2, passed: 1, failed: 1 }),
      cases: [
        makeCase({ caseId: 'pass-case', title: '保持通过', command: PASS_CMD, baselineStatus: 'passed' }),
        makeCase({ caseId: 'known-fail', title: '已知失败', command: FAIL_CMD, baselineStatus: 'failed' }),
      ],
    });
    writeBundleFile('bundles/policy.json', bundle);

    // 0.9 未达标：无回归、也无修复，仅策略触发 blocked
    const strict = await runCli(['eval', 'ws-policy', '--bundle', 'bundles/policy.json', '--min-pass-rate', '0.9', '--json']);
    expect(strict.status).toBe(1);
    const strictReport = parseStdout(strict);
    expect(strictReport.verdict).toBe('blocked');
    expect(strictReport.exitCode).toBe(1);
    expect(strictReport.policy).toEqual({ minPassRate: 0.9 });
    expect(strictReport.totals).toEqual({
      total: 2,
      passed: 1,
      failed: 1,
      error: 0,
      skipped: 0,
      regressions: 0,
      fixed: 0,
      same: 2,
      newCases: 0,
      passRate: 0.5,
      minPassRateMet: false,
    });
    expect(strictReport.verdictReason).toMatch(/最低通过率/);

    // 人类摘要显示策略与是否达标（= 写法）
    const strictHuman = await runCli(['eval', 'ws-policy', '--bundle', 'bundles/policy.json', '--min-pass-rate=0.9']);
    expect(strictHuman.status).toBe(1);
    expect(strictHuman.stdout).toContain('最低通过率:  90.0%（未达标）');
    expect(strictHuman.stdout).toContain('blocked（阻断）');
    expect(strictHuman.stdout).toContain('回归 0');
    expect(strictHuman.stdout).toContain('通过率:      50.0%');

    // 0.5 恰好达标且无回归 → pass(0)
    const relaxed = await runCli(['eval', 'ws-policy', '--bundle', 'bundles/policy.json', '--min-pass-rate=.5', '--json']);
    expect(relaxed.status).toBe(0);
    const relaxedReport = parseStdout(relaxed);
    expect(relaxedReport.verdict).toBe('pass');
    expect(relaxedReport.exitCode).toBe(0);
    expect(relaxedReport.policy).toEqual({ minPassRate: 0.5 });
    expect(relaxedReport.totals).toMatchObject({
      passed: 1,
      failed: 1,
      passRate: 0.5,
      minPassRateMet: true,
      regressions: 0,
    });

    // 1.0 在 1/2 下未达标 → blocked(1)；人类摘要显示 100.0%
    const perfect = await runCli(['eval', 'ws-policy', '--bundle', 'bundles/policy.json', '--min-pass-rate=1.0']);
    expect(perfect.status).toBe(1);
    expect(perfect.stdout).toContain('最低通过率:  100.0%（未达标）');
    expect(perfect.stdout).toContain('退出码:      1（blocked）');
  });

  it('门禁包内 cwd 不存在：单条 error 记入 delta regression（不执行命令，根目录仍有效）', async () => {
    const ws = workspace('ws-bad-cwd');
    const bundle = makeBundle({
      cases: [
        makeCase({ caseId: 'missing-cwd', title: 'cwd 不存在', command: MARKER_CMD, cwd: 'missing-dir', baselineStatus: 'passed' }),
      ],
    });
    writeBundleFile('bundles/bad-cwd.json', bundle);
    const res = await runCli(['eval', 'ws-bad-cwd', '--bundle', 'bundles/bad-cwd.json', '--json']);
    expect(res.status).toBe(1);
    const report = parseStdout(res);
    expect(report.verdict).toBe('blocked');
    expect(report.exitCode).toBe(1);
    expect(report.error).toBeNull();
    expect(report.totals).toMatchObject({
      total: 1,
      passed: 0,
      failed: 0,
      error: 1,
      skipped: 0,
      regressions: 1,
      passRate: 0,
    });
    expect(report.items[0]).toMatchObject({
      caseId: 'missing-cwd',
      cwd: 'missing-dir',
      status: 'error',
      exitCode: null,
      delta: 'regression',
    });
    expect(report.items[0].error).toMatch(/工作目录无效/);
    expect(fs.existsSync(path.join(ws, MARKER_FILE))).toBe(false);
  });

  it('完整性失败：篡改 case 命令但保留旧 payloadHash → 退出码 1、stderr 含期望/实际哈希、不执行命令、不写输出', async () => {
    const ws = workspace('ws-tamper');
    const original = makeBundle({
      cases: [makeCase({ caseId: 'tamper-case', title: '原始用例', command: PASS_CMD, baselineStatus: 'passed' })],
    });
    // 只在内存里替换命令、不重算 payloadHash——若完整性校验被绕过，标记命令就会被执行
    const tampered: EvalGateBundle = { ...original, cases: [{ ...original.cases[0], command: MARKER_CMD }] };
    expect(parseEvalGateBundle(JSON.stringify(tampered)).ok).toBe(true);
    const integrity = verifyEvalGateBundle(tampered);
    expect(integrity.valid).toBe(false);
    expect(integrity.actual).toBe(original.payloadHash);
    expect(integrity.expected).not.toBe(original.payloadHash);
    expect(integrity.expected).toBe(expectedHashOf(tampered));

    writeBundleFile('bundles/tampered.json', tampered);
    const marker = path.join(ws, MARKER_FILE);
    const outRel = 'out/tampered-report.json';
    const junitRel = 'out/tampered-junit.xml';
    expect(fs.existsSync(path.join(tmpBase, outRel))).toBe(false);
    expect(fs.existsSync(path.join(tmpBase, junitRel))).toBe(false);

    // --json：stdout 只有结构化错误 JSON；stderr 含期望/实际哈希；输出文件不写出
    const res = await runCli([
      'eval',
      'ws-tamper',
      '--bundle',
      'bundles/tampered.json',
      '--json',
      '--out',
      outRel,
      '--junit',
      junitRel,
    ]);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('完整性');
    expect(res.stderr).toContain('期望哈希');
    expect(res.stderr).toContain('实际哈希');
    expect(res.stderr).toContain(integrity.expected);
    expect(res.stderr).toContain(integrity.actual);
    const errorJson = parseStdout(res);
    expect(errorJson).toEqual({
      format: EVAL_GATE_REPORT_FORMAT,
      verdict: 'blocked',
      exitCode: EVAL_GATE_EXIT_CODES.blocked,
      integrityValid: false,
      error: expect.stringMatching(/完整性/),
      expected: integrity.expected,
      actual: integrity.actual,
    });
    expect(errorJson.totals).toBeUndefined();
    expect(errorJson.items).toBeUndefined();
    expect(fs.existsSync(marker)).toBe(false);
    expect(fs.existsSync(path.join(tmpBase, outRel))).toBe(false);
    expect(fs.existsSync(path.join(tmpBase, junitRel))).toBe(false);

    // 非 --json：stdout 为空，错误只在 stderr
    const humanRes = await runCli(['eval', 'ws-tamper', '--bundle', 'bundles/tampered.json']);
    expect(humanRes.status).toBe(1);
    expect(humanRes.stdout).toBe('');
    expect(humanRes.stderr).toContain('完整性');
    expect(humanRes.stderr).toContain(integrity.expected);
    expect(humanRes.stderr).toContain(integrity.actual);
    expect(humanRes.stderr).toContain('拒绝执行任何用例命令');
    expect(fs.existsSync(marker)).toBe(false);
    expect(fs.existsSync(path.join(tmpBase, outRel))).toBe(false);
    expect(fs.existsSync(path.join(tmpBase, junitRel))).toBe(false);
  });

  it('篡改 case 标题同样被完整性校验拦截，且不执行命令', async () => {
    const ws = workspace('ws-tamper-title');
    const original = makeBundle({
      cases: [makeCase({ caseId: 'title-case', title: '原始标题', command: MARKER_CMD, baselineStatus: 'passed' })],
    });
    const tampered: EvalGateBundle = { ...original, cases: [{ ...original.cases[0], title: '被篡改的标题' }] };
    writeBundleFile('bundles/tampered-title.json', tampered);
    const res = await runCli(['eval', 'ws-tamper-title', '--bundle', 'bundles/tampered-title.json', '--json']);
    expect(res.status).toBe(1);
    const errorJson = parseStdout(res);
    expect(errorJson).toMatchObject({ integrityValid: false, exitCode: 1, verdict: 'blocked' });
    expect(errorJson.actual).toBe(original.payloadHash);
    expect(errorJson.expected).not.toBe(original.payloadHash);
    expect(errorJson.error).toMatch(/完整性/);
    expect(res.stderr).toContain(errorJson.expected);
    expect(res.stderr).toContain(errorJson.actual);
    expect(fs.existsSync(path.join(ws, MARKER_FILE))).toBe(false);
  });

  it('schema 非法（大写 payloadHash、缺字段、非 JSON、空文件）→ 退出码 64，且不执行任何命令', async () => {
    const ws = workspace('ws-schema');
    const marker = path.join(ws, MARKER_FILE);
    const good = makeBundle({
      cases: [makeCase({ caseId: 'schema-case', title: '会被写标记的用例', command: MARKER_CMD, baselineStatus: 'passed' })],
    });

    // 大写 hash：JSON/schema 形状合法但解析阶段拒绝 → 64（不是完整性失败 1）
    const upper = { ...good, payloadHash: 'A'.repeat(64) };
    writeBundleFile('bundles/uppercase-hash.json', upper);
    const upperRes = await runCli(['eval', 'ws-schema', '--bundle', 'bundles/uppercase-hash.json', '--json']);
    expect(upperRes.status).toBe(64);
    const upperErr = parseStdout(upperRes);
    expect(upperErr.exitCode).toBe(64);
    expect(upperErr.error).toMatch(/^门禁包无效：/);
    expect(upperErr.error).toMatch(/payloadHash 必须是 64 位小写十六进制字符串/);
    expect(upperRes.stderr).toMatch(/门禁包无效：/);
    expect(fs.existsSync(marker)).toBe(false);

    // 缺字段（删除 workspaceName）
    const missing = { ...good } as Record<string, unknown>;
    delete missing.workspaceName;
    writeBundleFile('bundles/missing-field.json', missing as unknown as EvalGateBundle);
    const missingRes = await runCli(['eval', 'ws-schema', '--bundle', 'bundles/missing-field.json']);
    expect(missingRes.status).toBe(64);
    expect(missingRes.stdout).toBe('');
    expect(missingRes.stderr).toMatch(/门禁包无效：/);
    expect(missingRes.stderr).toMatch(/workspaceName/);
    expect(fs.existsSync(marker)).toBe(false);

    // 非 JSON 文本
    writeBundleFile('bundles/not-json.json', '{not json');
    const notJsonRes = await runCli(['eval', 'ws-schema', '--bundle', 'bundles/not-json.json', '--json']);
    expect(notJsonRes.status).toBe(64);
    const notJsonErr = parseStdout(notJsonRes);
    expect(notJsonErr.exitCode).toBe(64);
    expect(notJsonErr.error).toMatch(/^门禁包无效：门禁包不是有效的 JSON/);
    expect(fs.existsSync(marker)).toBe(false);

    // 空文件
    writeBundleFile('bundles/empty.json', '');
    const emptyRes = await runCli(['eval', 'ws-schema', '--bundle', 'bundles/empty.json']);
    expect(emptyRes.status).toBe(64);
    expect(emptyRes.stdout).toBe('');
    expect(emptyRes.stderr).toMatch(/无法读取门禁包文件 bundles[\\/]empty\.json/);
    expect(emptyRes.stderr).toMatch(/为空/);
    expect(fs.existsSync(marker)).toBe(false);
  });

  it('usage 错误（缺 --bundle、未知选项、非法 --min-pass-rate、bundle 不可读、工作区无效）→ 64', async () => {
    workspace('ws-usage');
    const bundle = makeBundle();
    writeBundleFile('bundles/usage.json', bundle);

    // 缺 --bundle
    const noBundle = await runCli(['eval', 'ws-usage']);
    expect(noBundle.status).toBe(64);
    expect(noBundle.stdout).toBe('');
    expect(noBundle.stderr).toMatch(/starup: .*缺少必填选项 --bundle/);
    const noBundleJson = await runCli(['eval', 'ws-usage', '--json']);
    expect(noBundleJson.status).toBe(64);
    expect(parseStdout(noBundleJson)).toEqual({
      error: expect.stringMatching(/缺少必填选项 --bundle/),
      exitCode: 64,
    });
    expect(noBundleJson.stderr).toMatch(/缺少必填选项 --bundle/);

    // 未知选项
    const unknown = await runCli(['eval', 'ws-usage', '--bundle', 'bundles/usage.json', '--bogus']);
    expect(unknown.status).toBe(64);
    expect(unknown.stdout).toBe('');
    expect(unknown.stderr).toMatch(/未知选项：--bogus/);
    const unknownJson = await runCli(['eval', '--bogus', '--json', '--bundle', 'bundles/usage.json']);
    expect(unknownJson.status).toBe(64);
    expect(parseStdout(unknownJson)).toEqual({ error: expect.stringMatching(/未知选项：--bogus/), exitCode: 64 });

    // 非法 --min-pass-rate（各种非法写法在解析阶段即 64，不读文件、不执行）
    for (const bad of ['abc', '1.2', '-0.1', 'NaN', 'Infinity', '80%']) {
      const r = await runCli(['eval', 'ws-usage', '--bundle', 'bundles/usage.json', '--min-pass-rate', bad]);
      expect(r.status).toBe(64);
      expect(r.stdout).toBe('');
      expect(r.stderr).toMatch(/--min-pass-rate 必须是 0 到 1 之间的十进制小数/);
      const rj = await runCli(['eval', 'ws-usage', '--bundle', 'bundles/usage.json', '--min-pass-rate', bad, '--json']);
      expect(rj.status).toBe(64);
      expect(parseStdout(rj).exitCode).toBe(64);
    }

    // bundle 文件不存在 → 64（--json 结构化）
    const missingFile = await runCli(['eval', 'ws-usage', '--bundle', 'bundles/no-such-bundle.json', '--json']);
    expect(missingFile.status).toBe(64);
    const missingErr = parseStdout(missingFile);
    expect(missingErr.exitCode).toBe(64);
    expect(missingErr.error).toMatch(/无法读取门禁包文件 bundles[\\/]no-such-bundle\.json/);
    expect(missingFile.stderr).toMatch(/无法读取门禁包文件/);

    // bundle 路径是目录 → 64
    fs.mkdirSync(path.join(tmpBase, 'bundle-dir'), { recursive: true });
    const dirBundle = await runCli(['eval', 'ws-usage', '--bundle', 'bundle-dir']);
    expect(dirBundle.status).toBe(64);
    expect(dirBundle.stdout).toBe('');
    expect(dirBundle.stderr).toMatch(/无法读取门禁包文件 bundle-dir/);

    // 工作区不存在 → 64
    const noWs = await runCli(['eval', 'ws-does-not-exist', '--bundle', 'bundles/usage.json']);
    expect(noWs.status).toBe(64);
    expect(noWs.stdout).toBe('');
    expect(noWs.stderr).toMatch(/工作区目录不存在或不是目录/);
    const noWsJson = await runCli(['eval', 'ws-does-not-exist', '--bundle', 'bundles/usage.json', '--json']);
    expect(noWsJson.status).toBe(64);
    expect(parseStdout(noWsJson)).toEqual({
      error: expect.stringMatching(/工作区目录不存在或不是目录/),
      exitCode: 64,
    });

    // 工作区是文件 → 64
    fs.writeFileSync(path.join(tmpBase, 'ws-file.txt'), 'x', 'utf8');
    const fileWs = await runCli(['eval', 'ws-file.txt', '--bundle', 'bundles/usage.json']);
    expect(fileWs.status).toBe(64);
    expect(fileWs.stderr).toMatch(/工作区目录不存在或不是目录/);

    // 未给 workspaceDir 且 cwd 不存在 → 默认工作区无效 → 64
    const missingCwd = await runCli(['eval', '--bundle', 'bundles/usage.json', '--json'], {
      cwd: path.join(tmpBase, 'cwd-does-not-exist'),
    });
    expect(missingCwd.status).toBe(64);
    expect(parseStdout(missingCwd).exitCode).toBe(64);
  });

  it('输出路径冲突：--out 与 --junit 同路径、--out/--junit 与 --bundle 同路径 → 64，原文件不被覆盖且不执行命令', async () => {
    const ws = workspace('ws-conflict');
    const bundle = makeBundle({
      cases: [makeCase({ caseId: 'conflict-case', title: '冲突时不应执行', command: MARKER_CMD, baselineStatus: 'passed' })],
    });
    const bundlePath = writeBundleFile('bundles/conflict.json', bundle);
    const marker = path.join(ws, MARKER_FILE);

    // --out 与 --junit 同路径：已有文件必须保持原样
    const samePath = path.join(tmpBase, 'same-output.txt');
    fs.writeFileSync(samePath, 'ORIGINAL', 'utf8');
    const same = await runCli([
      'eval',
      'ws-conflict',
      '--bundle',
      'bundles/conflict.json',
      '--out',
      'same-output.txt',
      '--junit',
      './same-output.txt',
    ]);
    expect(same.status).toBe(64);
    expect(same.stdout).toBe('');
    expect(same.stderr).toMatch(/--out 与 --junit 不能指向同一个文件/);
    expect(fs.readFileSync(samePath, 'utf8')).toBe('ORIGINAL');
    expect(fs.existsSync(marker)).toBe(false);

    const sameJson = await runCli([
      'eval',
      'ws-conflict',
      '--bundle',
      'bundles/conflict.json',
      '--out=same-output.txt',
      '--junit',
      'same-output.txt',
      '--json',
    ]);
    expect(sameJson.status).toBe(64);
    expect(parseStdout(sameJson)).toEqual({ error: '--out 与 --junit 不能指向同一个文件', exitCode: 64 });
    expect(fs.readFileSync(samePath, 'utf8')).toBe('ORIGINAL');

    if (process.platform === 'win32' || process.platform === 'darwin') {
      // Windows/macOS 默认文件系统不区分大小写：大小写不同仍视为同一个文件
      const caseOnly = await runCli([
        'eval',
        'ws-conflict',
        '--bundle',
        'bundles/conflict.json',
        '--out',
        'Same-Output.txt',
        '--junit',
        'same-output.txt',
      ]);
      expect(caseOnly.status).toBe(64);
      expect(caseOnly.stderr).toMatch(/--out 与 --junit 不能指向同一个文件/);
      expect(fs.readFileSync(samePath, 'utf8')).toBe('ORIGINAL');
    }

    // --out 与 --bundle 同路径（不同写法）→ 64，门禁包原样保留
    const bundleBefore = fs.readFileSync(bundlePath, 'utf8');
    const outBundle = await runCli([
      'eval',
      'ws-conflict',
      '--bundle',
      'bundles/conflict.json',
      '--out',
      './bundles/conflict.json',
    ]);
    expect(outBundle.status).toBe(64);
    expect(outBundle.stderr).toMatch(/--out 不能与 --bundle 指向同一个文件/);
    expect(fs.readFileSync(bundlePath, 'utf8')).toBe(bundleBefore);

    // --junit 与 --bundle 同路径（含 .. 规范化）→ 64，门禁包原样保留
    const junitBundle = await runCli([
      'eval',
      'ws-conflict',
      '--bundle',
      'bundles/conflict.json',
      '--junit',
      'bundles/../bundles/conflict.json',
      '--json',
    ]);
    expect(junitBundle.status).toBe(64);
    expect(parseStdout(junitBundle)).toEqual({
      error: '--junit 不能与 --bundle 指向同一个文件（会覆盖门禁包）',
      exitCode: 64,
    });
    expect(fs.readFileSync(bundlePath, 'utf8')).toBe(bundleBefore);

    // 冲突检查先于执行：标记命令从未跑过，也没生成输出文件
    expect(fs.existsSync(marker)).toBe(false);
    expect(fs.existsSync(path.join(tmpBase, 'out', 'conflict-report.json'))).toBe(false);
  });

  it('写出失败：--out 或 --junit 指向已存在目录 → 退出码 70（不是 blocked 1），stderr 指明失败文件', async () => {
    const ws = workspace('ws-write-fail');
    const bundle = makeBundle();
    writeBundleFile('bundles/write-fail.json', bundle);
    const outDir = path.join(tmpBase, 'dir-as-out');
    fs.mkdirSync(outDir, { recursive: true });

    // --out 是目录：--json 时 stdout 为结构化内部错误（exitCode 70），不含报告字段
    const outFailJson = await runCli(['eval', 'ws-write-fail', '--bundle', 'bundles/write-fail.json', '--out', 'dir-as-out', '--json']);
    expect(outFailJson.status).toBe(70);
    const errJson = parseStdout(outFailJson);
    expect(errJson.exitCode).toBe(70);
    expect(errJson.error).toMatch(/无法写入 --out 文件 dir-as-out/);
    expect(errJson.error).toContain('70');
    expect(errJson.format).toBeUndefined();
    expect(errJson.verdict).toBeUndefined();
    expect(errJson.totals).toBeUndefined();
    expect(outFailJson.stderr).toMatch(/starup: .*无法写入 --out 文件 dir-as-out/);
    expect(fs.statSync(outDir).isDirectory()).toBe(true);

    // --out 失败且非 --json：不向 stdout 打印摘要
    const outFailHuman = await runCli(['eval', 'ws-write-fail', '--bundle', 'bundles/write-fail.json', '--out', 'dir-as-out']);
    expect(outFailHuman.status).toBe(70);
    expect(outFailHuman.stdout).toBe('');
    expect(outFailHuman.stderr).toMatch(/无法写入 --out 文件 dir-as-out/);
    expect(outFailHuman.stderr).toContain('70');

    // --junit 是目录：先写 --out 成功，再 --junit 失败 → 仍是 70
    const junitDir = path.join(tmpBase, 'dir-as-junit');
    fs.mkdirSync(junitDir, { recursive: true });
    const junitFail = await runCli([
      'eval',
      'ws-write-fail',
      '--bundle',
      'bundles/write-fail.json',
      '--out',
      'out/before-junit-fail.json',
      '--junit',
      'dir-as-junit',
      '--json',
    ]);
    expect(junitFail.status).toBe(70);
    const junitErr = parseStdout(junitFail);
    expect(junitErr.exitCode).toBe(70);
    expect(junitErr.error).toMatch(/无法写入 --junit 文件 dir-as-junit/);
    expect(junitErr.error).toContain('pass');
    expect(junitFail.stderr).toMatch(/无法写入 --junit 文件 dir-as-junit/);
    // --out 在 --junit 之前写出，保留门禁结论；stdout 不输出报告摘要（只输出错误 JSON）
    const writtenOut = JSON.parse(fs.readFileSync(path.join(tmpBase, 'out', 'before-junit-fail.json'), 'utf8'));
    expect(writtenOut.verdict).toBe('pass');
    expect(junitErr.verdict).toBeUndefined();

    // --junit 单独失败且非 --json：stdout 为空
    const junitFailHuman = await runCli(['eval', 'ws-write-fail', '--bundle', 'bundles/write-fail.json', '--junit', 'dir-as-junit']);
    expect(junitFailHuman.status).toBe(70);
    expect(junitFailHuman.stdout).toBe('');
    expect(junitFailHuman.stderr).toMatch(/无法写入 --junit 文件 dir-as-junit/);

    // 阻断结论叠加写出失败仍是 70（内部错误优先于门禁退出码 1）
    const blockedBundle = makeBundle({
      cases: [makeCase({ caseId: 'blocked-write-fail', title: '阻断但写失败', command: FAIL_CMD, baselineStatus: 'passed' })],
    });
    writeBundleFile('bundles/blocked-write-fail.json', blockedBundle);
    const blockedWriteFail = await runCli([
      'eval',
      'ws-write-fail',
      '--bundle',
      'bundles/blocked-write-fail.json',
      '--out',
      'dir-as-out',
      '--json',
    ]);
    expect(blockedWriteFail.status).toBe(70);
    const blockedErr = parseStdout(blockedWriteFail);
    expect(blockedErr.exitCode).toBe(70);
    expect(blockedErr.error).toMatch(/无法写入 --out 文件 dir-as-out/);
    expect(blockedErr.error).toContain('blocked');
    expect(blockedErr.error).toContain('70');

    expect(fs.readdirSync(ws)).toEqual([]);
  });

  it('--out 父目录不存在时自动创建（与 verify 写出行为一致）', async () => {
    workspace('ws-mkdir-out');
    writeBundleFile('bundles/mkdir-out.json', makeBundle());
    const res = await runCli([
      'eval',
      'ws-mkdir-out',
      '--bundle',
      'bundles/mkdir-out.json',
      '--out',
      'fresh-parent/a/b/report.json',
      '--junit',
      'fresh-parent/c/junit.xml',
      '--json',
    ]);
    expect(res.status).toBe(0);
    expect(res.stderr).toBe('');
    const report = parseStdout(res);
    expect(report.verdict).toBe('pass');
    expect(fs.readFileSync(path.join(tmpBase, 'fresh-parent', 'a', 'b', 'report.json'), 'utf8')).toBe(res.stdout);
    expect(fs.readFileSync(path.join(tmpBase, 'fresh-parent', 'c', 'junit.xml'), 'utf8')).toBe(renderEvalGateJUnit(report));
  });
});

// ================================================================== 3. 真实子进程入口

describe('starup eval：真实子进程入口', () => {
  it('--help / eval --help / help eval / verify --help / --version 输出与退出码', () => {
    const help = spawnCli(['--help']);
    expect(help.status).toBe(0);
    expect(help.stderr).toBe('');
    expect(help.stdout).toContain('starup verify [workspaceDir] [options]');
    expect(help.stdout).toContain('starup eval [workspaceDir] --bundle <file>');

    const evalHelp = spawnCli(['eval', '--help']);
    expect(evalHelp.status).toBe(0);
    expect(evalHelp.stderr).toBe('');
    expect(evalHelp.stdout).toBe(help.stdout);
    expect(evalHelp.stdout).toBe(helpText());
    for (const needle of ['--bundle <file>', '--out <file>', '--junit <file>', '--min-pass-rate <0..1>', '--json']) {
      expect(evalHelp.stdout).toContain(needle);
    }
    expect(evalHelp.stdout).toContain('不调用大模型');
    expect(evalHelp.stdout).toContain('不读用户数据目录');
    expect(evalHelp.stdout).toContain('不经过服务');
    expect(evalHelp.stdout).toContain('64  用法错误');
    expect(evalHelp.stdout).toContain('70  内部错误');

    const helpEval = spawnCli(['help', 'eval']);
    expect(helpEval.status).toBe(0);
    expect(helpEval.stdout).toBe(help.stdout);

    const verifyHelp = spawnCli(['verify', '--help']);
    expect(verifyHelp.status).toBe(0);
    expect(verifyHelp.stdout).toBe(help.stdout);

    for (const args of [['--version'], ['-V'], ['version']]) {
      const version = spawnCli(args);
      expect(version.status).toBe(0);
      expect(version.stdout).toBe(`${readStarupVersion()}\n`);
      expect(version.stderr).toBe('');
    }
  });

  it('全通过：真实子进程退出码 0，--json 纯净、--out 与 --junit 落盘', () => {
    workspace('sub-ws-pass');
    const bundle = makeBundle({ workspaceName: 'subprocess-pass' });
    writeBundleFile('bundles/sub-pass.json', bundle);
    const res = spawnCli(
      [
        'eval',
        'sub-ws-pass',
        '--bundle',
        'bundles/../bundles/sub-pass.json',
        '--json',
        '--out',
        'out/sub-pass.json',
        '--junit',
        'out/sub-pass-junit.xml',
      ],
      { cwd: tmpBase, timeout: 30_000 }
    );
    expect(res.status).toBe(0);
    expect(res.stderr).toBe('');
    const report = parseStdout(res);
    expect(report.format).toBe(EVAL_GATE_REPORT_FORMAT);
    expect(report.verdict).toBe('pass');
    expect(report.exitCode).toBe(0);
    expect(report.totals).toMatchObject({ total: 1, passed: 1, failed: 0, regressions: 0, passRate: 1 });
    expect(report.harnessVersion).toBe('26.12.1');
    expect(report.cliVersion).toBe(readStarupVersion());
    expect(res.stdout).toBe(fs.readFileSync(path.join(tmpBase, 'out', 'sub-pass.json'), 'utf8'));
    const junit = fs.readFileSync(path.join(tmpBase, 'out', 'sub-pass-junit.xml'), 'utf8');
    expect(junit).toContain('<testsuite name="StarUp Eval Gate" tests="1" failures="0" errors="0" skipped="0"');
    expect(junit).toBe(renderEvalGateJUnit(report));
  });

  it('回归阻断：真实子进程退出码 1（报告 verdict blocked、regression 1）', () => {
    workspace('sub-ws-blocked');
    const bundle = makeBundle({
      baseline: baseline({ runId: 'sub-base', total: 1, passed: 1 }),
      cases: [makeCase({ caseId: 'sub-reg', title: '退化用例', command: FAIL_CMD, baselineStatus: 'passed' })],
    });
    writeBundleFile('bundles/sub-blocked.json', bundle);
    const res = spawnCli(['eval', 'sub-ws-blocked', '--bundle', 'bundles/sub-blocked.json', '--json'], {
      cwd: tmpBase,
      timeout: 30_000,
    });
    expect(res.status).toBe(1);
    expect(res.stderr).toBe('');
    const report = parseStdout(res);
    expect(report.verdict).toBe('blocked');
    expect(report.exitCode).toBe(1);
    expect(report.totals).toMatchObject({ total: 1, passed: 0, failed: 1, regressions: 1, passRate: 0 });
    expect(report.items[0]).toMatchObject({ caseId: 'sub-reg', status: 'failed', exitCode: 3, delta: 'regression' });
  });

  it('既有失败不阻断：真实子进程退出码 0，但通过率如实为 0%', () => {
    workspace('sub-ws-known-fail');
    const bundle = makeBundle({
      baseline: baseline({ runId: 'sub-base-failed', source: 'previous', total: 1, passed: 0, failed: 1 }),
      cases: [makeCase({ caseId: 'sub-known-fail', title: '已知失败', command: FAIL_CMD, baselineStatus: 'failed' })],
    });
    writeBundleFile('bundles/sub-known-fail.json', bundle);
    const res = spawnCli(['eval', 'sub-ws-known-fail', '--bundle', 'bundles/sub-known-fail.json', '--json'], {
      cwd: tmpBase,
      timeout: 30_000,
    });
    expect(res.status).toBe(0);
    expect(res.stderr).toBe('');
    const report = parseStdout(res);
    expect(report.verdict).toBe('pass');
    expect(report.exitCode).toBe(0);
    expect(report.totals).toMatchObject({
      total: 1,
      passed: 0,
      failed: 1,
      regressions: 0,
      same: 1,
      passRate: 0,
      minPassRateMet: null,
    });
    expect(report.items[0]).toMatchObject({ status: 'failed', exitCode: 3, delta: 'same', baselineStatus: 'failed' });
  });

  it('完整性失败：真实子进程退出码 1，篡改后的命令不执行（--json 输出完整性错误 JSON）', () => {
    const ws = workspace('sub-ws-tamper');
    const original = makeBundle({
      cases: [makeCase({ caseId: 'sub-tamper', title: '原始用例', command: PASS_CMD, baselineStatus: 'passed' })],
    });
    const tampered: EvalGateBundle = { ...original, cases: [{ ...original.cases[0], command: MARKER_CMD }] };
    writeBundleFile('bundles/sub-tampered.json', tampered);
    const res = spawnCli(['eval', 'sub-ws-tamper', '--bundle', 'bundles/sub-tampered.json', '--json'], {
      cwd: tmpBase,
      timeout: 30_000,
    });
    expect(res.status).toBe(1);
    const err = parseStdout(res);
    expect(err).toMatchObject({
      format: EVAL_GATE_REPORT_FORMAT,
      verdict: 'blocked',
      exitCode: 1,
      integrityValid: false,
    });
    expect(err.error).toMatch(/完整性/);
    expect(err.expected).toBe(computeEvalGateBundleHash(tampered));
    expect(err.actual).toBe(original.payloadHash);
    expect(res.stderr).toContain(err.expected);
    expect(res.stderr).toContain(err.actual);
    expect(res.stderr).toContain('期望哈希');
    expect(res.stderr).toContain('实际哈希');
    expect(fs.existsSync(path.join(ws, MARKER_FILE))).toBe(false);
  });

  it('用法错误(64)、写出失败(70) 与帮助(0) 在真实子进程中返回正确退出码', () => {
    const ws = workspace('sub-ws-usage');
    writeBundleFile('bundles/sub-usage.json', makeBundle());

    // 缺 --bundle → 64
    const missing = spawnCli(['eval', 'sub-ws-usage'], { cwd: tmpBase, timeout: 30_000 });
    expect(missing.status).toBe(64);
    expect(missing.stdout).toBe('');
    expect(missing.stderr).toMatch(/缺少必填选项 --bundle/);

    // 未知选项 → 64
    const unknown = spawnCli(['eval', '--bogus'], { cwd: tmpBase, timeout: 30_000 });
    expect(unknown.status).toBe(64);
    expect(unknown.stdout).toBe('');
    expect(unknown.stderr).toMatch(/未知选项：--bogus/);

    // 非法 --min-pass-rate → 64（--json 时 stdout 为错误 JSON）
    const badRate = spawnCli(['eval', 'sub-ws-usage', '--bundle', 'bundles/sub-usage.json', '--min-pass-rate', '1.2', '--json'], {
      cwd: tmpBase,
      timeout: 30_000,
    });
    expect(badRate.status).toBe(64);
    const badRateErr = parseStdout(badRate);
    expect(badRateErr.exitCode).toBe(64);
    expect(badRateErr.error).toMatch(/--min-pass-rate 必须是 0 到 1 之间的十进制小数/);
    expect(badRate.stderr).toMatch(/--min-pass-rate/);

    // 工作区不存在 → 64
    const noWs = spawnCli(['eval', 'sub-ws-missing', '--bundle', 'bundles/sub-usage.json'], { cwd: tmpBase, timeout: 30_000 });
    expect(noWs.status).toBe(64);
    expect(noWs.stderr).toMatch(/工作区目录不存在或不是目录/);

    // --out 指向已存在目录 → 70
    fs.mkdirSync(path.join(tmpBase, 'sub-dir-as-out'), { recursive: true });
    const writeFail = spawnCli(
      ['eval', 'sub-ws-usage', '--bundle', 'bundles/sub-usage.json', '--out', 'sub-dir-as-out', '--json'],
      { cwd: tmpBase, timeout: 30_000 }
    );
    expect(writeFail.status).toBe(70);
    const writeErr = parseStdout(writeFail);
    expect(writeErr.exitCode).toBe(70);
    expect(writeErr.error).toMatch(/无法写入 --out 文件 sub-dir-as-out/);
    expect(writeErr.error).toContain('70');
    expect(writeErr.format).toBeUndefined();
    expect(writeFail.stderr).toMatch(/无法写入 --out 文件 sub-dir-as-out/);

    // 帮助 → 0
    const help = spawnCli(['eval', '--help'], { cwd: tmpBase, timeout: 30_000 });
    expect(help.status).toBe(0);
    expect(help.stdout).toContain('starup eval [workspaceDir] --bundle <file>');
    expect(help.stdout).toContain('starup.eval-gate-report/v1');

    // 真实的 verify 入口未受影响（--help 仍可用；版本只走顶层 --version / -V / version）
    const verifyHelp = spawnCli(['verify', '--help'], { cwd: tmpBase, timeout: 30_000 });
    expect(verifyHelp.status).toBe(0);
    expect(verifyHelp.stderr).toBe('');
    expect(verifyHelp.stdout).toContain('starup verify [workspaceDir] [options]');

    expect(fs.existsSync(path.join(ws, '.starup'))).toBe(false);
    expect(fs.readdirSync(ws)).toEqual([]);
  });
});
