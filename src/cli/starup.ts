#!/usr/bin/env node
/**
 * StarUp 无头命令行入口（package.json `bin.starup` → dist/cli/starup.js）。
 *
 * 提供两类无头命令：
 *   starup verify [workspaceDir] [options]        生成新的交付回执
 *   starup verify --receipt <file> [options]      校验已有回执的 payloadHash 与结论一致性
 *   starup verify --receipt <file> --rerun [workspaceDir] [options]
 *                                                 在当前工作区重跑回执记录的检查并逐项对比
 *   starup eval [workspaceDir] --bundle <file> [--out <report.json>] [--junit <junit.xml>]
 *               [--min-pass-rate <0..1>] [--json]
 *                                                 校验可移植 CI 回归门禁包的 payloadHash，
 *                                                 再在工作区顺序复跑门禁包内的用例并给出回归结论
 *   starup --help | -h | help                     帮助
 *   starup --version | -V | version               版本
 *
 * 不启动 Web 服务、不调用大模型、不依赖 Electron / 前端；不读写用户数据目录（无 --data-dir）、
 * 不读取 .env。命令执行的环境清洗与 spawn 语义全部复用 src/web/receipt.ts 的 runShellCommand。
 *
 * verify 退出码（与 --help 和 src/web/verify.ts 的 VERIFY_EXIT_CODES 保持一致）：
 *   0  verified     检查全部通过 / 回执完整性有效且记录状态为 verified / 复验全部通过且一致
 *   1  failed       检查失败 / 完整性失败（payloadHash 不匹配或结论自相矛盾）/ 复验不一致或仍失败
 *   2  inconclusive 没有可运行的检查 / 回执无检查记录 / 检查无法执行 / 非 Git 等无法判定
 *   64 usage        未知命令或选项、缺少参数值、非法超时、工作区不存在、回执文件无法读取或结构非法
 *   70 internal     意外错误，或 --out / --junit 文件无法写入
 *
 * eval 退出码（与 --help 和 src/web/evalGate.ts 的 EVAL_GATE_EXIT_CODES 保持一致）：
 *   0  pass         有基线且无回归（既有未修复失败不阻断），满足最低通过率（如设置）
 *   1  blocked      基线通过而本次未通过（regression），或未达到最低通过率，或门禁包完整性校验失败
 *                   （完整性失败时不执行任何用例命令，也不写出 --out / --junit）
 *   2  inconclusive 无法判定（缺少可用基线 / 工作区在执行时失效等）
 *   64 usage        未知选项、缺少/非法参数、工作区不存在或不是目录、门禁包无法读取或结构非法、输出路径冲突
 *   70 internal     执行意外失败，或 --out / --junit 文件无法写入
 */
import * as fs from 'fs';
import * as path from 'path';
import { DEFAULT_RECEIPT_TIMEOUT_MS, MAX_RECEIPT_TIMEOUT_MS, MIN_RECEIPT_TIMEOUT_MS, receiptToJson, receiptToJunit } from '../web/receipt';
import {
  EVAL_GATE_EXIT_CODES,
  EVAL_GATE_REPORT_FORMAT,
  parseEvalGateBundle,
  renderEvalGateJUnit,
  runEvalGateBundle,
  verifyEvalGateBundle,
} from '../web/evalGate';
import {
  clampVerifyTimeoutMs,
  generateFreshReceipt,
  parseReceiptJson,
  rerunReceipt,
  verifyExitCodeForStatus,
  verifyReceipt,
  type RerunReceiptReport,
  type ReceiptVerifyReport,
  type VerifyExitCode,
  type VerifyVerdict,
} from '../web/verify';
import type { DeliveryReceipt, EvalGateReport } from '../web/types';

export const MAX_CLI_COMMANDS = 20;

export interface VerifyCommandOptions {
  /** 位置参数 [workspaceDir]；未提供时使用 cwd。 */
  workspaceDir?: string;
  /** 可重复的 --command；非空时作为显式验证命令（fresh 模式）。 */
  commands: string[];
  /** --receipt <file> */
  receiptFile?: string;
  /** --rerun（必须与 --receipt 一起使用） */
  rerun: boolean;
  /** --timeout-ms，已钳制到允许范围。 */
  timeoutMs?: number;
  /** --json */
  json: boolean;
  /** --out <file> */
  outFile?: string;
  /** --junit <file> */
  junitFile?: string;
}

/** `starup eval` 的解析结果（纯数据，不访问文件系统）。 */
export interface EvalCommandOptions {
  /** 位置参数 [workspaceDir]；未提供时使用 cwd（由执行层解析）。 */
  workspaceDir?: string;
  /** --bundle <file>（必填）：可移植 CI 回归门禁包 JSON。 */
  bundleFile: string;
  /** --out <file>：写出门禁报告 JSON。 */
  outFile?: string;
  /** --junit <file>：写出 JUnit XML。 */
  junitFile?: string;
  /** --min-pass-rate <0..1>；未提供时为 null（只判断相对基线是否回退）。 */
  minPassRate: number | null;
  /** --json：stdout 只输出一个 JSON 文档。 */
  json: boolean;
}

export type ParsedStarupArgs =
  | { kind: 'help' }
  | { kind: 'version' }
  | { kind: 'verify'; options: VerifyCommandOptions }
  | { kind: 'eval'; options: EvalCommandOptions }
  | { kind: 'error'; message: string; json: boolean };

export interface CliIo {
  stdout: (chunk: string) => void;
  stderr: (chunk: string) => void;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}

const USAGE_HINT = '运行 `starup --help` 查看用法。';

/** 从包根 package.json 读取版本号（dist/cli 与 src/cli 下 `../../package.json` 均成立）。 */
export function readStarupVersion(): string {
  try {
    const pkgPath = path.join(__dirname, '..', '..', 'package.json');
    const parsed = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    if (parsed && typeof parsed.version === 'string' && parsed.version.trim()) return parsed.version.trim();
  } catch {
    /* fall through */
  }
  return '0.0.0';
}

/**
 * 解析 argv（不含 node 与脚本路径）。纯函数，不访问文件系统、不执行命令。
 * 用法错误返回 { kind: 'error' }，由调用方映射为退出码 64。
 */
export function parseStarupArgs(argv: string[]): ParsedStarupArgs {
  const args = Array.isArray(argv) ? argv.slice() : [];
  const jsonRequested = args.includes('--json');
  if (args.length === 0) {
    return { kind: 'error', message: `缺少命令。当前支持 verify 与 eval。${USAGE_HINT}`, json: jsonRequested };
  }
  const command = args[0];
  if (command === '--help' || command === '-h' || command === 'help') return { kind: 'help' };
  if (command === '--version' || command === '-V' || command === 'version') return { kind: 'version' };
  if (command !== 'verify' && command !== 'eval') {
    const message = command.startsWith('-')
      ? `未知选项：${command}。${USAGE_HINT}`
      : `未知命令：${command}。当前支持 verify 与 eval。${USAGE_HINT}`;
    return { kind: 'error', message, json: jsonRequested };
  }

  const rest = args.slice(1);
  if (rest.includes('--help') || rest.includes('-h')) return { kind: 'help' };
  if (command === 'eval') return parseEvalArgs(rest, jsonRequested);

  const options: VerifyCommandOptions = { commands: [], rerun: false, json: false };
  const jsonMode = (): boolean => options.json || jsonRequested;
  let positional: string | undefined;
  let endOfOptions = false;

  for (let i = 0; i < rest.length; i++) {
    const token = rest[i];
    if (!endOfOptions && token === '--') {
      endOfOptions = true;
      continue;
    }
    if (!endOfOptions && token.startsWith('-') && token !== '-') {
      const eq = token.startsWith('--') ? token.indexOf('=') : -1;
      const name = eq > 0 ? token.slice(0, eq) : token;
      const inlineValue = eq > 0 ? token.slice(eq + 1) : undefined;
      const fail = (message: string): ParsedStarupArgs => ({ kind: 'error', message, json: jsonMode() });
      const readValue = (): { ok: true; value: string } | { ok: false; error: string } => {
        if (inlineValue !== undefined) {
          if (inlineValue.trim() === '') return { ok: false, error: `${name} 需要一个非空值` };
          return { ok: true, value: inlineValue };
        }
        const next = rest[i + 1];
        if (next === undefined || next.trim() === '' || next.startsWith('--')) {
          return { ok: false, error: `${name} 需要一个非空值` };
        }
        i++;
        return { ok: true, value: next };
      };

      switch (name) {
        case '--json':
          if (inlineValue !== undefined) return fail('--json 不接受参数值');
          options.json = true;
          break;
        case '--rerun':
          if (inlineValue !== undefined) return fail('--rerun 不接受参数值');
          options.rerun = true;
          break;
        case '--command': {
          const v = readValue();
          if (!v.ok) return fail(v.error);
          options.commands.push(v.value);
          if (options.commands.length > MAX_CLI_COMMANDS) return fail(`--command 最多重复 ${MAX_CLI_COMMANDS} 次`);
          break;
        }
        case '--receipt': {
          const v = readValue();
          if (!v.ok) return fail(v.error);
          options.receiptFile = v.value;
          break;
        }
        case '--timeout-ms': {
          const v = readValue();
          if (!v.ok) return fail(v.error);
          const raw = v.value.trim();
          if (!/^\d+$/.test(raw)) return fail(`--timeout-ms 必须是正整数（毫秒），收到：${v.value}`);
          const n = Number(raw);
          if (!Number.isFinite(n) || n <= 0) return fail(`--timeout-ms 必须是正整数（毫秒），收到：${v.value}`);
          options.timeoutMs = clampVerifyTimeoutMs(n);
          break;
        }
        case '--out': {
          const v = readValue();
          if (!v.ok) return fail(v.error);
          options.outFile = v.value;
          break;
        }
        case '--junit': {
          const v = readValue();
          if (!v.ok) return fail(v.error);
          options.junitFile = v.value;
          break;
        }
        default:
          return fail(`未知选项：${name}。${USAGE_HINT}`);
      }
      continue;
    }
    if (positional !== undefined) {
      return { kind: 'error', message: `只能指定一个工作区目录（多余参数：${token}）。${USAGE_HINT}`, json: jsonMode() };
    }
    positional = token;
  }

  if (positional !== undefined) options.workspaceDir = positional;
  const fail = (message: string): ParsedStarupArgs => ({ kind: 'error', message, json: jsonMode() });
  if (options.rerun && !options.receiptFile) return fail('--rerun 必须与 --receipt <file> 一起使用');
  if (options.receiptFile && options.commands.length > 0) return fail('--command 只能用于生成新回执，不能与 --receipt 同时使用');
  if (options.outFile && options.junitFile && path.resolve(options.outFile) === path.resolve(options.junitFile)) {
    return fail('--out 与 --junit 不能指向同一个文件');
  }
  return { kind: 'verify', options };
}

/** `--min-pass-rate` 只接受严格十进制写法：0、1、0.8、.5、1.0 等；拒绝符号、科学计数法、百分号与越界值。 */
const EVAL_MIN_PASS_RATE_RE = /^(?:0(?:\.\d+)?|1(?:\.0+)?|\.\d+)$/;

/**
 * 解析 `starup eval` 的选项。纯函数：不访问文件系统、不执行命令。
 * 重复给同名单值选项（--bundle / --out / --junit / --min-pass-rate）直接报错，避免静默覆盖造成歧义。
 */
function parseEvalArgs(rest: string[], jsonRequested: boolean): ParsedStarupArgs {
  let bundleFile: string | undefined;
  let outFile: string | undefined;
  let junitFile: string | undefined;
  let minPassRate: number | null = null;
  let json = false;
  let workspaceDir: string | undefined;
  let endOfOptions = false;
  const seen = new Set<string>();
  const jsonMode = (): boolean => json || jsonRequested;

  for (let i = 0; i < rest.length; i++) {
    const token = rest[i];
    if (!endOfOptions && token === '--') {
      endOfOptions = true;
      continue;
    }
    if (!endOfOptions && token.startsWith('-') && token !== '-') {
      const eq = token.startsWith('--') ? token.indexOf('=') : -1;
      const name = eq > 0 ? token.slice(0, eq) : token;
      const inlineValue = eq > 0 ? token.slice(eq + 1) : undefined;
      const fail = (message: string): ParsedStarupArgs => ({ kind: 'error', message, json: jsonMode() });
      const readValue = (): { ok: true; value: string } | { ok: false; error: string } => {
        if (inlineValue !== undefined) {
          if (inlineValue.trim() === '') return { ok: false, error: `${name} 需要一个非空值` };
          return { ok: true, value: inlineValue };
        }
        const next = rest[i + 1];
        if (next === undefined || next.trim() === '' || next.startsWith('--')) {
          return { ok: false, error: `${name} 需要一个非空值` };
        }
        i++;
        return { ok: true, value: next };
      };
      const rejectDuplicate = (): ParsedStarupArgs | null => {
        if (seen.has(name)) return fail(`重复选项：${name}（只能指定一次）`);
        seen.add(name);
        return null;
      };

      switch (name) {
        case '--json':
          if (inlineValue !== undefined) return fail('--json 不接受参数值');
          json = true;
          break;
        case '--bundle': {
          const v = readValue();
          if (!v.ok) return fail(v.error);
          const dup = rejectDuplicate();
          if (dup) return dup;
          bundleFile = v.value;
          break;
        }
        case '--out': {
          const v = readValue();
          if (!v.ok) return fail(v.error);
          const dup = rejectDuplicate();
          if (dup) return dup;
          outFile = v.value;
          break;
        }
        case '--junit': {
          const v = readValue();
          if (!v.ok) return fail(v.error);
          const dup = rejectDuplicate();
          if (dup) return dup;
          junitFile = v.value;
          break;
        }
        case '--min-pass-rate': {
          const v = readValue();
          if (!v.ok) return fail(v.error);
          const raw = v.value.trim();
          if (!EVAL_MIN_PASS_RATE_RE.test(raw)) {
            return fail(`--min-pass-rate 必须是 0 到 1 之间的十进制小数（如 0.8、.5、1.0），收到：${v.value}`);
          }
          const n = Number(raw);
          if (!Number.isFinite(n) || n < 0 || n > 1) {
            return fail(`--min-pass-rate 必须是 0 到 1 之间的十进制小数（如 0.8、.5、1.0），收到：${v.value}`);
          }
          const dup = rejectDuplicate();
          if (dup) return dup;
          minPassRate = n;
          break;
        }
        default:
          return fail(`未知选项：${name}。${USAGE_HINT}`);
      }
      continue;
    }
    if (workspaceDir !== undefined) {
      return {
        kind: 'error',
        message: `只能指定一个工作区目录（多余参数：${token}）。${USAGE_HINT}`,
        json: jsonMode(),
      };
    }
    workspaceDir = token;
  }

  if (bundleFile === undefined) {
    return { kind: 'error', message: `缺少必填选项 --bundle <file>。${USAGE_HINT}`, json: jsonMode() };
  }
  // 路径冲突（--out / --junit / --bundle 指向同一文件）依赖真实 cwd，由执行层解析后校验。
  const options: EvalCommandOptions = { bundleFile, minPassRate, json };
  if (workspaceDir !== undefined) options.workspaceDir = workspaceDir;
  if (outFile !== undefined) options.outFile = outFile;
  if (junitFile !== undefined) options.junitFile = junitFile;
  return { kind: 'eval', options };
}

/** 帮助文本（用法与退出码约定）。 */
export function helpText(): string {
  const lines: string[] = [
    'StarUp 无头命令行：交付回执（verify）与 CI 回归门（eval）',
    '两类命令都不启动 Web 服务、不调用大模型、不依赖 Electron/前端，也不读写用户数据目录或 .env。',
    '',
    '用法:',
    '  starup verify [workspaceDir] [options]',
    '      对目标工作区（默认 cwd）生成一份新的交付回执并执行检查。',
    '  starup verify --receipt <file> [options]',
    '      读取已有回执，校验 payloadHash 与结论一致性；不执行回执里的命令。',
    '  starup verify --receipt <file> --rerun [workspaceDir] [options]',
    '      先校验回执完整性，再在当前工作区（workspaceDir 或 cwd）重跑回执记录的检查命令并逐项对比 passed。',
    '  starup eval [workspaceDir] --bundle <file> [--out <report.json>] [--junit <junit.xml>] [--min-pass-rate <0..1>] [--json]',
    '      读取网页端导出的可移植 CI 回归门禁包（starup.eval-gate/v1），先校验 payloadHash 完整性，',
    '      再在工作区顺序复跑门禁包内的用例命令并与基线比较，给出 pass / blocked / inconclusive 结论。',
    '  starup --help | -h | help       显示本帮助',
    '  starup help eval                显示本帮助（含 eval 用法）',
    '  starup --version | -V | version 显示版本',
    '',
    '选项（verify）:',
    '  --command <cmd>      显式验证命令（fresh 模式），可重复最多 20 个；不传时自动探测 package.json 的',
    '                       typecheck / type-check / build / test 脚本。不能与 --receipt 同时使用。',
    '  --receipt <file>     读取已有回执 JSON。',
    '  --rerun              与 --receipt 一起使用：复跑回执中每项检查的命令；完整性无效时不执行任何命令。',
    `  --timeout-ms <ms>    每项检查的超时（正整数毫秒）；钳制到 ${MIN_RECEIPT_TIMEOUT_MS}–${MAX_RECEIPT_TIMEOUT_MS}，默认 ${DEFAULT_RECEIPT_TIMEOUT_MS}。`,
    '                       复验使用该值或默认值（回执格式本身不保存超时）。',
    '  --json               stdout 只输出一个 JSON 对象；失败与用法错误时同样输出结构化 JSON（提示走 stderr）。',
    '  --out <file>         写 JSON（与 --json 的内容一致）：fresh 模式是生成的交付回执（可直接交给 --receipt）；',
    '                       --receipt / --rerun 模式是校验 / 复验报告。',
    '  --junit <file>       写 JUnit XML：fresh 写生成回执；--receipt 写读入回执的检查；',
    '                       --rerun 输出的是读入回执记录的检查（不是本次复验结果）。',
    '                       完整性校验失败时不写出 --junit。',
    '  --                   结束选项解析，其后只作为位置参数（工作区目录）。',
    '  --help, -h           显示本帮助（放在 verify 后亦可）。',
    '',
    '选项（eval）:',
    '  --bundle <file>      必填：门禁包 JSON 文件（路径相对 cwd 解析）；只能指定一次。',
    '  --out <file>         写出门禁报告 JSON（与 --json 的 stdout 内容一致）；只能指定一次。',
    '  --junit <file>       写出 JUnit XML（来自本次门禁报告）；只能指定一次。',
    '  --min-pass-rate <0..1>',
    '                       可选质量下限（严格十进制 0 到 1，如 0.8、.5、1.0）；只能指定一次。',
    '                       未设置时只判断相对基线是否回退；设置后未达到最低通过率则 verdict 为 blocked。',
    '  --json               stdout 只输出一个 JSON 文档（报告或错误对象）；提示与错误文本走 stderr。',
    '  --out 与 --junit 不能指向同一个文件；--out / --junit 也不能与 --bundle 指向同一个文件（保护门禁包）。',
    '  --                   结束选项解析，其后只作为位置参数（工作区目录）。',
    '  --help, -h           显示本帮助（放在 eval 后亦可）。',
    '',
    'JSON 输出形状:',
    '  fresh：DeliveryReceipt 对象本身（含 status / checks / payloadHash 等，与写入 --out 的 JSON 相同）。',
    '  --receipt：校验报告，含 mode="verify"、status、exitCode、integrityValid、expected、actual、problems、receipt。',
    '  --rerun：复验报告，含 mode="rerun"、status、exitCode、integrityValid、workspace、git、recordedGit、',
    '           checks（逐项 recordedStatus / recordedPassed / rerunStatus / rerunPassed / matched / check）、',
    '           mismatches、summary、reason。',
    '  eval：EvalGateReport（format="starup.eval-gate-report/v1"，含 bundlePayloadHash、verdict、verdictReason、',
    '        exitCode、error、baseline、policy、totals、items 等；与写入 --out 的 JSON 相同）。',
    '        eval 完整性失败（退出码 1）且带 --json：stdout 为',
    '          { "format": "starup.eval-gate-report/v1", "verdict": "blocked", "exitCode": 1, "integrityValid": false,',
    '            "error": "...", "expected": "<重算哈希>", "actual": "<门禁包声明哈希>" }。',
    '            stderr 同时给出期望/实际哈希；不执行任何用例命令，也不写出 --out / --junit。',
    '  用法错误（64）与内部错误（70）且带 --json：stdout 为 { "error": "...", "exitCode": 64|70 }。',
    '',
    '退出码:',
    '  0   verified：检查全部通过；或 --receipt 完整性有效且回执状态为 verified；或复验全部通过且与记录一致。',
    '  1   failed：检查失败；回执完整性校验失败（payloadHash 不匹配 / 结论自相矛盾）；复验不一致或仍失败。',
    '  2   inconclusive：没有可运行的检查、回执没有记录命令、检查无法正常执行、非 Git 工作区等无法判定。',
    '  64  用法错误：未知命令/选项、缺少参数值、非法超时、工作区目录不存在、回执文件无法读取或结构非法。',
    '  70  内部错误：生成/复验意外失败，或 --out / --junit 文件无法写入。',
    '',
    'eval 退出码:',
    '  0   通过（pass）：有可用基线且本次没有回退（regression），并满足最低通过率（如设置）。',
    '      既有未修复失败不阻断，但会如实计入通过率。',
    '  1   阻断（blocked）或完整性失败：基线通过而本次未通过（回归）；或未达到 --min-pass-rate；',
    '      或门禁包 payloadHash 与内容不匹配（被篡改/损坏）——完整性失败时绝不执行任何用例命令。',
    '  2   无法判定（inconclusive）：无法确定是否引入回归（如缺少可用基线、工作区执行时失效）。',
    '  64  用法错误：缺少/非法选项、非法 --min-pass-rate、工作区不存在或不是目录、门禁包无法读取或结构非法、',
    '      输出路径冲突（--out 与 --junit 相同，或与 --bundle 相同）。',
    '  70  内部错误：门禁执行意外失败，或 --out / --junit 文件无法写入。',
    '',
    '复验（--rerun）判定:',
    '  - 完整性无效 → 1，且不执行回执中的任何命令。',
    '  - 回执 checks 为空、工作区不存在 → 2。',
    '  - 逐项对比回执记录的 passed 与本次复跑的 passed：任一不一致 → 1。',
    '  - 复跑仍失败（与记录一致）→ 1；任一命令未能正常执行（error）→ 2。',
    '  - 当前工作区不是 Git 仓库，或回执记录为非 Git 而当前是 Git 仓库 → 2，绝不标 verified。',
    '  - 全部通过且逐项一致 → 0。HEAD / 工作树状态与回执记录不同会写入 reason 提示，不改变逐项对比结论。',
    '',
    'eval 说明:',
    '  - 不调用大模型：只复跑门禁包里的用例命令并做基线对比，不做模型调用或能力评分。',
    '  - 不读用户数据目录：不读取 web.db / 设置 / 技能 / 记忆，不写 .starup，也不依赖任何服务进程。',
    '  - 不经过服务：不启动也不请求本地 Web 服务或 Electron；每条命令经受控本地执行器（固定 local 后端、',
    '    环境清洗、超时、输出截断）在工作区内顺序执行。',
    '  - 完整性优先：先解析 schema，再校验 payloadHash；不匹配 → 退出码 1，且不执行任何用例、不写输出文件。',
    '  - 写出顺序：先 --out 再 --junit，最后才向 stdout 输出摘要或 JSON；任一写出失败 → 退出码 70，',
    '    stderr 指明失败的文件。',
    '',
    '示例:',
    '  starup verify',
    '  starup verify ./repo --command "npm test" --command "npm run build"',
    '  starup verify ./repo --json --out receipt.json',
    '  starup verify --receipt receipt.json --json',
    '  starup verify --receipt receipt.json --rerun ./repo --junit junit.xml --out rerun.json',
    '  starup eval . --bundle gate-bundle.json',
    '  starup eval ./repo --bundle gate-bundle.json --min-pass-rate 0.9 --json --out gate-report.json --junit junit.xml',
    '  starup eval --bundle gate-bundle.json --json',
    '',
    '环境: 检查命令仅收到清洗后的环境（KEY/TOKEN/SECRET/PASSWORD 等敏感变量不透传；CI=true、NO_COLOR=1）；',
    '     不读取 .env，不访问数据库或 --data-dir。',
  ];
  return `${lines.join('\n')}\n`;
}

function isDirectory(dir: string): boolean {
  try {
    return fs.existsSync(dir) && fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

function jsonPretty(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function failUsage(io: CliIo, json: boolean, message: string): VerifyExitCode {
  if (json) io.stdout(jsonPretty({ error: message, exitCode: 64 }));
  io.stderr(`starup: ${message}\n`);
  return 64;
}

function failInternal(io: CliIo, json: boolean, message: string): VerifyExitCode {
  if (json) io.stdout(jsonPretty({ error: message, exitCode: 70 }));
  io.stderr(`starup: ${message}\n`);
  return 70;
}

function writeOutputFile(file: string, content: string, cwd: string): string | null {
  const abs = path.resolve(cwd, file);
  try {
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
    return null;
  } catch (e) {
    return `无法写入输出文件 ${file}：${errorMessage(e)}`;
  }
}

function markForCheck(status: string): string {
  if (status === 'passed' || status === 'verified') return '✓';
  if (status === 'failed') return '✗';
  return '!';
}

function describeCheck(status: string, check: { exitCode?: number | null; timedOut?: boolean }): string {
  if (status === 'passed') return 'passed';
  if (status === 'failed') {
    if (check.timedOut) return 'failed（超时）';
    return `failed（退出码 ${check.exitCode !== null && check.exitCode !== undefined ? check.exitCode : 'null'}）`;
  }
  return 'error（未能正常执行）';
}

function statusText(status: VerifyVerdict | string): string {
  if (status === 'verified') return 'verified（已通过）';
  if (status === 'failed') return 'failed（未通过）';
  if (status === 'inconclusive') return 'inconclusive（无法判定）';
  return String(status);
}

/** 失败/异常检查的人类可读输出尾部（限制行数与单行长度，避免刷屏）。 */
function outputHintLines(output: unknown, indent = '      '): string[] {
  if (typeof output !== 'string') return [];
  let text = output.replace(/\r\n/g, '\n').replace(/\s+$/, '');
  if (!text.trim()) return [];
  const max = 1200;
  if (text.length > max) text = `…（仅显示末尾 ${max} 字符）\n${text.slice(-max)}`;
  return text
    .split('\n')
    .slice(-24)
    .map((line) => `${indent}│ ${line.length > 400 ? `${line.slice(0, 400)}…` : line}`);
}

function formatFreshHuman(r: DeliveryReceipt): string {
  const lines: string[] = [];
  lines.push('StarUp 交付回执');
  lines.push(`  状态:        ${statusText(r.status)}`);
  lines.push(`  回执 ID:     ${r.id}`);
  lines.push(`  工作区:      ${r.cwd}`);
  const gitLine = r.noRepo
    ? '非 Git 仓库（noRepo=true）'
    : `分支 ${r.branch ?? '(无)'} · 提交 ${r.commit ? r.commit.slice(0, 12) : '(无提交)'} · 工作树${
        r.dirty ? `有 ${r.dirtyFiles.length} 个未提交/未跟踪改动（dirty）` : '干净（clean）'
      }`;
  lines.push(`  Git:         ${gitLine}`);
  lines.push(
    `  验证位置:    ${
      r.mode === 'worktree' ? '干净 HEAD 临时工作树（worktree）' : `真实工作目录（cwd）${r.dirty ? '，含未提交改动' : ''}`
    }`
  );
  lines.push(`  检查 (${r.checks.length}):`);
  if (r.checks.length === 0) lines.push('    （没有执行任何检查）');
  for (const c of r.checks) {
    lines.push(`    ${markForCheck(c.status)} ${c.label || c.command} — ${describeCheck(c.status, c)} · ${c.durationMs} ms`);
    if (c.status !== 'passed') lines.push(...outputHintLines(c.output, '      '));
  }
  lines.push(`  摘要:        ${r.summary}`);
  if (r.reason) lines.push(`  原因:        ${r.reason}`);
  lines.push(`  payloadHash: ${r.payloadHash}`);
  lines.push(`  退出码:      ${verifyExitCodeForStatus(r.status)}（${r.status}）`);
  return `${lines.join('\n')}\n`;
}

function formatVerifyHuman(report: ReceiptVerifyReport, opts: VerifyCommandOptions): string {
  const lines: string[] = [];
  lines.push('StarUp 回执完整性校验（--receipt）');
  lines.push(`  回执文件:    ${opts.receiptFile ?? ''}`);
  lines.push(`  回执 ID:     ${report.receiptId ?? '(缺失)'}`);
  lines.push(`  完整性:      ${report.integrityValid ? '有效（payloadHash 与回执内容一致，结论自洽）' : '无效'}`);
  if (!report.integrityValid) {
    lines.push(`  期望哈希:    ${report.expected || '(无法计算)'}`);
    lines.push(`  实际哈希:    ${report.actual || '(缺失)'}`);
    for (const p of report.problems) lines.push(`  问题:        ${p}`);
    lines.push(`  回执声明:    ${report.receiptStatus ?? '(缺失)'}`);
  } else {
    lines.push(`  回执状态:    ${statusText(report.receiptStatus ?? '')}`);
    lines.push(`  payloadHash: ${report.payloadHash ?? ''}`);
    lines.push(`  摘要:        ${report.summary}`);
    if (report.reason) lines.push(`  原因:        ${report.reason}`);
  }
  lines.push(`  校验结论:    ${statusText(report.status)}`);
  lines.push(`  退出码:      ${report.exitCode}（${report.status}）`);
  return `${lines.join('\n')}\n`;
}

function formatRerunHuman(report: RerunReceiptReport, opts: VerifyCommandOptions): string {
  const lines: string[] = [];
  lines.push('StarUp 交付回执复验（--rerun）');
  lines.push(
    `  回执:        ${opts.receiptFile ?? ''}（ID ${report.receiptId ?? '(缺失)'}，记录状态 ${report.receiptStatus ?? '(缺失)'}）`
  );
  lines.push(`  工作区:      ${report.workspace}`);
  lines.push(`  超时:        ${report.timeoutMs} ms（${report.timeoutSource === 'option' ? '--timeout-ms' : '默认'}）`);
  lines.push(`  完整性:      ${report.integrityValid ? '有效' : '无效'}`);
  if (!report.integrityValid) {
    lines.push(`  期望哈希:    ${report.expected || '(无法计算)'}`);
    lines.push(`  实际哈希:    ${report.actual || '(缺失)'}`);
    for (const p of report.problems) lines.push(`  问题:        ${p}`);
    lines.push('  说明:        完整性校验失败，未执行回执中的任何命令');
  } else {
    const g = report.git;
    const gitLine = g.isRepo
      ? `分支 ${g.branch ?? '(无)'} · 提交 ${g.commit ? g.commit.slice(0, 12) : '(无提交)'} · 工作树${g.dirty ? '有未提交/未跟踪改动（dirty）' : '干净（clean）'}`
      : `非 Git 仓库${g.reason ? `（${g.reason}）` : ''}`;
    lines.push(`  当前 Git:    ${gitLine}`);
    const rg = report.recordedGit;
    lines.push(
      `  回执记录:    ${
        rg.noRepo
          ? '非 Git 工作区（noRepo=true）'
          : `分支 ${rg.branch ?? '(无)'} · 提交 ${rg.commit ? rg.commit.slice(0, 12) : '(无提交)'} · 工作树${rg.dirty ? 'dirty' : 'clean'}`
      }`
    );
    lines.push(`  复验检查 (${report.checks.length}):`);
    if (report.checks.length === 0) lines.push('    （回执没有记录任何检查命令）');
    for (const c of report.checks) {
      lines.push(
        `    ${c.matched ? '✓' : '✗'} [${c.matched ? '一致' : '不一致'}] ${c.label} — 回执 ${c.recordedStatus} → 复验 ${describeCheck(
          c.rerunStatus,
          c.check
        )} · ${c.check.durationMs} ms`
      );
      if (c.rerunStatus !== 'passed') lines.push(...outputHintLines(c.check.output, '      '));
    }
    lines.push(`  不一致项:    ${report.mismatches}/${report.checks.length}`);
    lines.push(`  摘要:        ${report.summary}`);
    if (report.reason) lines.push(`  原因:        ${report.reason}`);
    lines.push(`  回执哈希:    ${report.payloadHash ?? ''}（完整性有效）`);
    if (opts.junitFile) lines.push('  说明:        --junit 输出的是原回执记录的检查，不是本次复验结果');
  }
  lines.push(`  复验结论:    ${statusText(report.status)}`);
  lines.push(`  退出码:      ${report.exitCode}（${report.status}）`);
  return `${lines.join('\n')}\n`;
}

// ---------------------------------------------------------------- eval

/** 比较两个绝对路径是否指向同一文件；Windows / macOS 默认文件系统不区分大小写。 */
function sameFilePath(a: string, b: string): boolean {
  const na = path.resolve(a);
  const nb = path.resolve(b);
  if (process.platform === 'win32' || process.platform === 'darwin') return na.toLowerCase() === nb.toLowerCase();
  return na === nb;
}

function formatEvalRate(rate: number | null): string {
  if (rate === null || !Number.isFinite(rate)) return 'n/a';
  return `${(rate * 100).toFixed(1)}%`;
}

function evalVerdictText(verdict: string): string {
  if (verdict === 'pass') return 'pass（通过）';
  if (verdict === 'blocked') return 'blocked（阻断）';
  if (verdict === 'inconclusive') return 'inconclusive（无法判定）';
  return String(verdict);
}

function evalBaselineSourceText(source: string): string {
  if (source === 'pinned') return 'pinned（固定基线）';
  if (source === 'previous') return 'previous（上一次完成的运行）';
  if (source === 'explicit') return 'explicit（显式指定）';
  return String(source);
}

function describeEvalItem(it: EvalGateReport['items'][number]): string {
  if (it.status === 'passed') return 'passed';
  if (it.status === 'failed') return `failed（退出码 ${it.exitCode !== null && it.exitCode !== undefined ? it.exitCode : 'null'}）`;
  if (it.status === 'skipped') return 'skipped（未执行）';
  return 'error（未能正常执行）';
}

/** `starup eval` 的人类可读摘要（非 --json 时写到 stdout）。 */
function formatEvalHuman(report: EvalGateReport, opts: EvalCommandOptions, workspaceDir: string, bundlePath: string): string {
  const t = report.totals;
  const lines: string[] = [];
  lines.push('StarUp CI 回归门（starup eval）');
  lines.push(`  门禁包:      ${opts.bundleFile}${bundlePath !== opts.bundleFile ? `（${bundlePath}）` : ''}`);
  lines.push(`  工作区:      ${workspaceDir}`);
  lines.push('  完整性:      有效（payloadHash 已校验，与门禁包内容一致）');
  lines.push(`  payloadHash: ${report.bundlePayloadHash}`);
  lines.push(
    `  基线:        ${report.baseline.runId}（来源 ${evalBaselineSourceText(report.baseline.source)}；基线记录 通过 ${report.baseline.passed}/${report.baseline.total}）`
  );
  lines.push(`  结论:        ${evalVerdictText(report.verdict)}`);
  lines.push(`  原因:        ${report.verdictReason}`);
  if (report.error) lines.push(`  错误:        ${report.error}`);
  lines.push(`  用例:        通过 ${t.passed} / 总数 ${t.total}（失败 ${t.failed}，错误 ${t.error}，跳过 ${t.skipped}）`);
  lines.push(`  通过率:      ${formatEvalRate(t.passRate)}`);
  lines.push(`  增量:        回归 ${t.regressions} · 修复 ${t.fixed} · 新增 ${t.newCases} · 持平 ${t.same}`);
  if (report.policy.minPassRate !== null) {
    const met = t.minPassRateMet === null ? '无法判定' : t.minPassRateMet ? '达标' : '未达标';
    lines.push(`  最低通过率:  ${formatEvalRate(report.policy.minPassRate)}（${met}）`);
  } else {
    lines.push('  最低通过率:  未设置（只判断相对基线是否回退）');
  }
  lines.push(
    `  版本:        门禁包生成端 ${report.harnessVersion} · CLI ${report.cliVersion} · ${report.environment.platform}/${report.environment.arch} · ${report.environment.node}`
  );
  lines.push(`  耗时:        ${report.durationMs} ms`);
  lines.push(`  用例明细 (${report.items.length}):`);
  for (const it of report.items) {
    const baseline = it.baselineStatus === null ? '无基线记录' : `基线 ${it.baselineStatus}`;
    lines.push(
      `    ${markForCheck(it.status)} ${it.title} — ${describeEvalItem(it)} · ${baseline} → ${it.delta} · ${it.durationMs !== null ? `${it.durationMs} ms` : 'n/a'}`
    );
    if (it.status !== 'passed' && it.error) lines.push(...outputHintLines(it.error, '      '));
  }
  lines.push(`  退出码:      ${report.exitCode}（${report.verdict}）`);
  return `${lines.join('\n')}\n`;
}

function writeEvalOutputFile(label: '--out' | '--junit', file: string, content: string, cwd: string): string | null {
  const abs = path.resolve(cwd, file);
  try {
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
    return null;
  } catch (e) {
    return `无法写入 ${label} 文件 ${file}：${errorMessage(e)}`;
  }
}

/**
 * 执行 `starup eval`：工作区与输出路径校验 → 读取/解析门禁包 → 校验 payloadHash →
 * 复用 runEvalGateBundle 的默认受控执行器顺序复跑 → 先写 --out / --junit 再输出 stdout。
 * 任何未预期异常都映射为 70，绝不把未捕获异常留给 Node 变成退出码 1（会被误读为 blocked）。
 */
async function runEvalCommand(io: CliIo, opts: EvalCommandOptions): Promise<VerifyExitCode> {
  const cwd = io.cwd ?? process.cwd();
  const json = opts.json;
  try {
    // 1. 工作区必须存在且是目录
    const workspaceDir = path.resolve(cwd, opts.workspaceDir ?? '.');
    if (!isDirectory(workspaceDir)) {
      return failUsage(io, json, `工作区目录不存在或不是目录：${opts.workspaceDir ?? workspaceDir}。${USAGE_HINT}`);
    }

    // 2. 输出路径冲突：不得互相同路径，也不得覆盖输入门禁包
    const bundlePath = path.resolve(cwd, opts.bundleFile);
    const outPath = opts.outFile !== undefined ? path.resolve(cwd, opts.outFile) : undefined;
    const junitPath = opts.junitFile !== undefined ? path.resolve(cwd, opts.junitFile) : undefined;
    if (outPath !== undefined && junitPath !== undefined && sameFilePath(outPath, junitPath)) {
      return failUsage(io, json, '--out 与 --junit 不能指向同一个文件');
    }
    if (outPath !== undefined && sameFilePath(outPath, bundlePath)) {
      return failUsage(io, json, '--out 不能与 --bundle 指向同一个文件（会覆盖门禁包）');
    }
    if (junitPath !== undefined && sameFilePath(junitPath, bundlePath)) {
      return failUsage(io, json, '--junit 不能与 --bundle 指向同一个文件（会覆盖门禁包）');
    }

    // 3. 读取门禁包（路径相对 cwd 解析）
    let bundleText: string;
    try {
      const st = fs.statSync(bundlePath);
      if (!st.isFile()) {
        return failUsage(io, json, `无法读取门禁包文件 ${opts.bundleFile}：路径不是文件。${USAGE_HINT}`);
      }
      bundleText = fs.readFileSync(bundlePath, 'utf8');
    } catch (e) {
      return failUsage(io, json, `无法读取门禁包文件 ${opts.bundleFile}：${errorMessage(e)}`);
    }
    if (bundleText.trim() === '') {
      return failUsage(io, json, `无法读取门禁包文件 ${opts.bundleFile}：文件为空。${USAGE_HINT}`);
    }
    const parsedBundle = parseEvalGateBundle(bundleText);
    if (!parsedBundle.ok) {
      return failUsage(io, json, `门禁包无效：${parsedBundle.error}`);
    }
    const bundle = parsedBundle.bundle;

    // 4. 完整性校验：不匹配 → 退出码 1，绝不调用 runEvalGateBundle，也不写输出文件
    const integrity = verifyEvalGateBundle(bundle);
    if (!integrity.valid) {
      const message =
        '门禁包完整性校验失败：payloadHash 与门禁包内容不匹配（门禁包可能被篡改或损坏）；已拒绝执行任何用例命令。';
      io.stderr(`starup: ${message}\n  期望哈希: ${integrity.expected}\n  实际哈希: ${integrity.actual}\n`);
      if (json) {
        io.stdout(
          jsonPretty({
            format: EVAL_GATE_REPORT_FORMAT,
            verdict: 'blocked',
            exitCode: EVAL_GATE_EXIT_CODES.blocked,
            integrityValid: false,
            error: message,
            expected: integrity.expected,
            actual: integrity.actual,
          })
        );
      }
      return EVAL_GATE_EXIT_CODES.blocked;
    }

    // 5. 执行门禁：真实受控执行器 + 真实时钟；harnessVersion 沿用门禁包生成端版本
    let report: EvalGateReport;
    try {
      report = await runEvalGateBundle(bundle, {
        root: workspaceDir,
        policy: { minPassRate: opts.minPassRate },
        cliVersion: readStarupVersion(),
      });
    } catch (e) {
      return failInternal(io, json, `门禁评测执行失败：${errorMessage(e)}`);
    }

    // 6. 先写文件；任一写出失败按内部错误 70 处理，不输出摘要
    if (opts.outFile !== undefined) {
      const err = writeEvalOutputFile('--out', opts.outFile, jsonPretty(report), cwd);
      if (err) {
        return failInternal(io, json, `${err}（门禁结论为 ${report.verdict}，但输出文件写入失败，退出码按 70 处理）`);
      }
    }
    if (opts.junitFile !== undefined) {
      const err = writeEvalOutputFile('--junit', opts.junitFile, renderEvalGateJUnit(report), cwd);
      if (err) {
        return failInternal(io, json, `${err}（门禁结论为 ${report.verdict}，但输出文件写入失败，退出码按 70 处理）`);
      }
    }

    if (json) {
      io.stdout(jsonPretty(report));
    } else {
      io.stdout(formatEvalHuman(report, opts, workspaceDir, bundlePath));
    }
    return report.exitCode;
  } catch (e) {
    return failInternal(io, json, `门禁评测意外失败：${errorMessage(e)}`);
  }
}

/**
 * CLI 主入口：执行一条 starup 命令并返回退出码（不直接调用 process.exit，便于测试注入 IO）。
 * 所有 stdout 输出都经由 io.stdout；--json 时 stdout 永远只有一个 JSON 文档。
 */
export async function runStarupCli(argv: string[], io: CliIo): Promise<VerifyExitCode> {
  const parsed = parseStarupArgs(argv);
  if (parsed.kind === 'help') {
    io.stdout(helpText());
    return 0;
  }
  if (parsed.kind === 'version') {
    io.stdout(`${readStarupVersion()}\n`);
    return 0;
  }
  if (parsed.kind === 'error') {
    return failUsage(io, parsed.json, parsed.message);
  }
  if (parsed.kind === 'eval') {
    return runEvalCommand(io, parsed.options);
  }

  const opts = parsed.options;
  const cwd = io.cwd ?? process.cwd();
  const env = io.env ?? process.env;
  const workspaceDir = opts.workspaceDir !== undefined ? path.resolve(cwd, opts.workspaceDir) : cwd;

  // fresh 生成与 --rerun 需要真实可访问的工作区目录；仅校验回执时不使用工作区参数。
  if (!opts.receiptFile || opts.rerun) {
    if (!isDirectory(workspaceDir)) {
      return failUsage(
        io,
        opts.json,
        `工作区目录不存在或不是目录：${opts.workspaceDir ?? workspaceDir}。${USAGE_HINT}`
      );
    }
  }

  // ---------------------------------------------------------------- fresh
  if (!opts.receiptFile) {
    let receipt: DeliveryReceipt;
    try {
      receipt = await generateFreshReceipt({
        workspaceDir,
        commands: opts.commands.length > 0 ? opts.commands : undefined,
        timeoutMs: opts.timeoutMs,
        env,
      });
    } catch (e) {
      return failInternal(io, opts.json, `生成交付回执失败：${errorMessage(e)}`);
    }
    if (opts.outFile) {
      const err = writeOutputFile(opts.outFile, receiptToJson(receipt), cwd);
      if (err) return failInternal(io, opts.json, err);
    }
    if (opts.junitFile) {
      const err = writeOutputFile(opts.junitFile, receiptToJunit(receipt), cwd);
      if (err) return failInternal(io, opts.json, err);
    }
    if (opts.json) io.stdout(receiptToJson(receipt));
    else io.stdout(formatFreshHuman(receipt));
    return verifyExitCodeForStatus(receipt.status);
  }

  // ---------------------------------------------------------------- --receipt
  const receiptPath = path.resolve(cwd, opts.receiptFile);
  let receiptText: string;
  try {
    const st = fs.statSync(receiptPath);
    if (!st.isFile()) return failUsage(io, opts.json, `回执路径不是文件：${opts.receiptFile}`);
    receiptText = fs.readFileSync(receiptPath, 'utf8');
  } catch (e) {
    return failUsage(io, opts.json, `无法读取回执文件 ${opts.receiptFile}：${errorMessage(e)}`);
  }
  const parsedReceipt = parseReceiptJson(receiptText);
  if (!parsedReceipt.ok) {
    return failUsage(io, opts.json, `回执文件无效（${opts.receiptFile}）：${parsedReceipt.error}`);
  }
  const receipt = parsedReceipt.receipt;

  let report: ReceiptVerifyReport | RerunReceiptReport;
  if (opts.rerun) {
    try {
      report = await rerunReceipt({
        receipt,
        workspaceDir,
        timeoutMs: opts.timeoutMs,
        env,
      });
    } catch (e) {
      return failInternal(io, opts.json, `复验执行失败：${errorMessage(e)}`);
    }
  } else {
    report = verifyReceipt(receipt);
  }

  if (opts.outFile) {
    const err = writeOutputFile(opts.outFile, jsonPretty(report), cwd);
    if (err) return failInternal(io, opts.json, err);
  }
  if (opts.junitFile) {
    if (!report.integrityValid) {
      // 不导出被篡改或自相矛盾的回执，避免产生误导性的 JUnit 证据。
      io.stderr('starup: 回执完整性校验失败，未写出 --junit（避免导出被篡改的回执内容）\n');
    } else {
      const err = writeOutputFile(opts.junitFile, receiptToJunit(receipt), cwd);
      if (err) return failInternal(io, opts.json, err);
    }
  }
  if (opts.json) {
    io.stdout(jsonPretty(report));
  } else {
    io.stdout(report.mode === 'verify' ? formatVerifyHuman(report, opts) : formatRerunHuman(report, opts));
  }
  return report.exitCode;
}

if (require.main === module) {
  void runStarupCli(process.argv.slice(2), {
    stdout: (chunk) => process.stdout.write(chunk),
    stderr: (chunk) => process.stderr.write(chunk),
    cwd: process.cwd(),
    env: process.env,
  }).then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      process.stderr.write(`starup: 未捕获错误：${err instanceof Error ? err.stack || err.message : String(err)}\n`);
      process.exitCode = 70;
    }
  );
}
